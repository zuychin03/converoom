import { randomBytes, createHash } from 'node:crypto';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Core, Seat, Turn } from '../../shared/src/contracts.js';

export const MANAGED_TOOLS = new Set([
  'room_get', 'room_read', 'room_wait', 'room_inbox', 'room_post', 'room_usage',
  'task_get', 'task_heartbeat', 'artefact_get', 'checkpoint_list', 'checkpoint_diff', 'permission_request', 'runtime_capabilities',
  'session_context_import', 'session_context_list', 'session_context_get', 'thread_list',
  'shared_artefact_get', 'shared_artefact_list',
  // V2: the core accepts the plan only from the room's lead.
  'plan_submit',
  // The daemon accepts a verdict only from the reviewer the plan names for that submission.
  'review_verdict', 'artefact_diff',
  // A debate room takes these only from a seat in its own turn of the round that asks for them.
  'position_submit', 'summary_mark',
  // The core takes it only from the lead of an answer room, in its turn writing the result.
  'part_reopen',
]);
export interface ManagedScope {
  roomId: string;
  seatId: string;
  turnId: string;
  attemptId?: string;
  generation?: number;
  remoteConnectionId?: string;
}
export interface ManagedMcp {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}
export async function managedBridge(core: Core, dataDir: string, cli: string, seat: Seat,
  turn: Turn, generation?: number): Promise<{ server: ManagedMcp; revoke(): Promise<void> }> {
  const token = randomBytes(32).toString('base64url');
  const key = createHash('sha256').update(token).digest('hex');
  const scope: ManagedScope = { roomId: turn.roomId, seatId: seat.id, turnId: turn.id,
    ...(turn.attemptId ? { attemptId: turn.attemptId, generation } : {}) };
  if (turn.remoteProposalId) {
    const proposal = core.store.get<{ connectionId: string }>('remote_proposal', turn.remoteProposalId);
    if (!proposal) throw new Error('Remote proposal binding missing');
    scope.remoteConnectionId = proposal.connectionId;
  }
  const path = join(dataDir, 'bridges', turn.id + '.json');
  await mkdir(join(dataDir, 'bridges'), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ token, principalId: seat.principalId, scope }), { mode: 0o600, flag: 'wx' });
  core.store.put('bridge', key, { kind: 'agent', principalId: seat.principalId,
    ownerId: seat.ownerId, scope, createdAt: Date.now() });
  return {
    server: { name: 'converoom', command: process.execPath,
      args: [cli, 'mcp', '--client', seat.product, '--data-dir', dataDir, '--credential-file', path], env: [] },
    revoke: async () => {
      core.store.remove('bridge', key);
      await unlink(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
    },
  };
}
