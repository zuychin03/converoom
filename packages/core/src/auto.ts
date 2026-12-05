import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { connectedTool, type Actor, type RemoteConnection, type RemoteProposal, type Room, type Store, type ToolArgs, type Turn } from '../../shared/src/contracts.js';
export { connectedTool };
import type { Permission } from './index.js';

// What the runtime approves for the room owner without asking. Fixed rules decide it, not a model: Converoom cannot judge what a command does.
// In every room on this computer the owner's own seats start their turns, work inside the turn's folder runs, and a connected tool
// the owner allowed for the room runs again. A runtime grant is an ordinary exact-scope grant, marked in the authority audit with its rule.
// ACP tool kinds that read or change files, which a location list can confine to the folder.
const FILE_KINDS = new Set(['read', 'edit', 'delete', 'move']);
// Kinds that need name no file: a search, a command, a web lookup. They run unless they name a place outside the folder.
const OPEN_KINDS = new Set(['search', 'think', 'execute', 'fetch']);
const CLIENT_CALLS = ['fs/read_text_file', 'fs/write_text_file', 'terminal/create'];
export type StandingRule = 'own_turn' | 'workspace' | 'project_read' | 'allowed_tool' | 'shared_consent';

// A lexical check: a vendor's own tool does the work, so a junction inside the folder is not followed here.
function within(root: string, target: unknown): boolean {
  if (typeof target !== 'string' || !isAbsolute(target)) return false;
  const fold = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  const rest = relative(fold(root), fold(target));
  return !rest.startsWith('..') && !isAbsolute(rest);
}

// Whether a vendor's approval request is routine work inside the turn's folder.
export function routineTool(request: ToolArgs, workspace: string | undefined): boolean {
  if (!workspace) return false;
  const call = request.toolCall;
  // A vendor's own tool call is judged by what it says about itself, whatever else its request carries.
  if (call === undefined) {
    // Converoom's own file and terminal callbacks reach here only after the adapter has confined them to the workspace.
    if (CLIENT_CALLS.includes(String(request.method))) return true;
    // Codex asks before a command its sandbox would not run; its requests for network access, wider permissions or another write root stay with the owner.
    return request.method === 'item/commandExecution/requestApproval' && within(workspace, request.cwd) && !request.networkApprovalContext;
  }
  if (!call || typeof call !== 'object' || Array.isArray(call)) return false;
  const { kind, locations } = call as ToolArgs;
  const paths = Array.isArray(locations) ? locations.map((location) => (location as ToolArgs | null)?.path) : [];
  if (!paths.every((path) => within(workspace, path))) return false;
  // The owner's choice: any command an agent starts in its folder runs, and the command itself is not judged.
  if (OPEN_KINDS.has(String(kind))) return true;
  return FILE_KINDS.has(String(kind)) && paths.length > 0;
}

export const toolRuleId = (roomId: string, t: { product: string; tool: string }) => roomId + ':' + t.product + ':' + t.tool;

// Reading and searching in the room's project folder, which the owner named for the agents to look at.
// Nothing in it is changed, and no request that names a place outside it passes.
export function projectRead(request: ToolArgs, project: unknown): boolean {
  const call = request.toolCall;
  if (typeof project !== 'string' || !project || !call || typeof call !== 'object' || Array.isArray(call)) return false;
  const { kind, locations } = call as ToolArgs;
  const paths = Array.isArray(locations) ? locations.map((location) => (location as ToolArgs | null)?.path) : [];
  return (kind === 'read' || kind === 'search') && paths.length > 0 && paths.every((path) => within(project, path));
}

// The folder a turn works in: its coding attempt's clone, or for a discussion turn the seat's own folder, which the runtime names in the request.
function turnFolder(store: Store, p: Permission): string | undefined {
  const turn = store.get<Turn>('turn', String(p.scope.turnId));
  const attempt = turn?.attemptId ? store.get<ToolArgs>('attempt', turn.attemptId) : undefined;
  if (typeof attempt?.path === 'string') return attempt.path;
  const folder = p.scope.workspace;
  return turn && !turn.attemptId && typeof folder === 'string' && basename(folder) === turn.seatId && basename(dirname(folder)) === 'sessions'
    ? folder : undefined;
}

// Only the room owner's own seats and requests in a room on this computer, never another owner's or a shared room's local copy.
const own = (r: Room, a: Pick<Actor, 'ownerId'>, p: Permission) => !r.remoteConnectionId && p.ownerId === r.ownerId && a.ownerId === r.ownerId;

// P5: in the local copy of a shared room, its owner's standing consent on the connection starts the turns that room asks of their
// agent. It covers the start of an accepted proposal's turn and nothing else: a tool request there still asks.
function sharedConsent(store: Store, r: Room, a: Pick<Actor, 'ownerId'>, p: Permission): boolean {
  const c = store.get<RemoteConnection>('remote_connection', String(r.remoteConnectionId));
  const proposal = typeof p.scope.remoteProposalId === 'string' ? store.get<RemoteProposal>('remote_proposal', p.scope.remoteProposalId) : undefined;
  return p.action === 'turn_execute' && c?.standing === true && c.mode === 'managed' && c.status === 'connected' && c.localRoomId === r.id &&
    p.ownerId === r.ownerId && a.ownerId === r.ownerId && proposal?.connectionId === c.id && proposal.status === 'accepted';
}

// The mark for a turn start or tool request the runtime grants itself, or nothing when the owner is asked.
export function standingGrant(store: Store, r: Room, a: Pick<Actor, 'ownerId'>, p: Permission): { rule: StandingRule } | undefined {
  if (r.remoteConnectionId) return sharedConsent(store, r, a, p) ? { rule: 'shared_consent' } : undefined;
  if (!own(r, a, p)) return undefined;
  let rule: StandingRule | undefined;
  if (p.action === 'turn_execute') rule = 'own_turn';
  else if (p.action === 'vendor_tool') {
    const request = p.scope.request;
    if (!request || typeof request !== 'object' || Array.isArray(request)) return undefined;
    const tool = connectedTool(p.scope);
    if (routineTool(request as ToolArgs, turnFolder(store, p))) rule = 'workspace';
    else if (projectRead(request as ToolArgs, r.projectDir)) rule = 'project_read';
    else if (tool && store.get('tool_rule', toolRuleId(r.id, tool))) rule = 'allowed_tool';
  }
  return rule ? { rule } : undefined;
}
