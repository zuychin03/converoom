import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../packages/store/src/index.js';
import { advanceTurnPolicies, createCore, endToolRequests, exhaustBudgets, type Grant, type Permission } from '../packages/core/src/index.js';
import { connectedTool, projectRead, routineTool, standingGrant } from '../packages/core/src/auto.js';
import type { Actor, Core, Room, Seat, Store, ToolArgs, Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let store: Store, core: Core;
const call = <T = ToolArgs>(name: string, args: ToolArgs, actor = owner) => core.dispatch(actor, name, args) as Promise<T>;
const agentOf = (s: Seat): Actor => ({ kind: 'agent', principalId: s.principalId, ownerId: s.ownerId });
const events = (roomId: string, type: string) => store.events(roomId, 0, 1000).filter((e) => e.type === type);
const permissionOf = (t: Turn) => store.get<Permission>('permission', t.permissionRequestId!)!;
beforeEach(() => { store = createStore(':memory:'); core = createCore(store); });
afterEach(() => { vi.restoreAllMocks(); store.close(); vi.unstubAllEnvs(); });

async function setup() {
  const r = await call<Room>('room_create', { title: 'Default', objective: 'Work with standing rules' });
  const host = await call<Seat>('seat_add', { roomId: r.id, name: 'Host', product: 'claude', mode: 'polling', role: 'host' });
  const critic = await call<Seat>('seat_add', { roomId: r.id, name: 'Critic', product: 'codex', mode: 'managed' });
  const builder = await call<Seat>('seat_add', { roomId: r.id, name: 'Builder', product: 'antigravity', mode: 'managed' });
  return { r, host, critic, builder };
}
// A running discussion turn for the seat, and a way to send the runtime's tool requests for it.
async function running(r: Room, seat: Seat, folder = join(tmpdir(), 'converoom-default', 'sessions', seat.id)) {
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: seat.id, prompt: 'Work' });
  store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, status: 'running' });
  const ask = (request: ToolArgs, workspace: string | null = folder) => call<Permission>('permission_request', { roomId: r.id, action: 'vendor_tool',
    scope: { turnId: turn.id, product: seat.product, ...(workspace ? { workspace } : {}), request }, summary: 'Native tool' }, agentOf(seat));
  return { turn, folder, ask };
}

it('starts every turn for the owner’s own seats without asking, as runtime grants marked with their rule', async () => {
  const { r, host, critic, builder } = await setup();
  const watcher = await call<Seat>('seat_add', { roomId: r.id, name: 'Watcher', product: 'claude', role: 'observer' });
  expect([host, critic, builder, watcher].map((s) => s.consent)).toEqual([true, true, true, false]);

  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Review the plan' });
  const granted = permissionOf(turn);
  expect(granted).toMatchObject({ action: 'turn_execute', status: 'granted', rule: 'own_turn', ownerId: 'owner' });
  expect(store.list<Grant>('grant', { requestId: granted.id })).toEqual([expect.objectContaining({ action: 'turn_execute', scopeDigest: granted.scopeDigest })]);
  // Nobody is deciding, so a turn that waits its place in the queue keeps its approval for a day, not an hour.
  expect(granted.expiresAt - Date.now()).toBeGreaterThan(23 * 3600000);
  expect(events(r.id, 'permission.granted').at(-1)).toMatchObject({ actorId: 'runtime', data: { requestId: granted.id, rule: 'own_turn' } });

  // One agent's question starts no turn for another: Converoom asks each agent itself.
  await call('room_post', { roomId: r.id, text: 'Builder, is it feasible?', mentions: [{ seatId: builder.id, intent: 'question' }] }, agentOf(host));
  expect(store.list<Turn>('turn', { seatId: builder.id })).toEqual([]);
  expect(store.list<ToolArgs>('interaction', { roomId: r.id })).toEqual([expect.not.objectContaining({ wake: expect.anything() })]);
});

it('cancels a turn the runtime granted that could not start within a day, and leaves its grant on record', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { r, critic } = await setup();
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Compare' });
  expect(permissionOf(turn)).toMatchObject({ status: 'granted', rule: 'own_turn' });
  now += 86400001;
  advanceTurnPolicies(store, r.id);
  expect(store.get<Turn>('turn', turn.id)).toMatchObject({ status: 'cancelled', error: 'Approval expired before the turn started' });
  expect(permissionOf(turn).status).toBe('granted');
  expect(events(r.id, 'permission.expired')).toHaveLength(0);
  expect(events(r.id, 'turn.cancelled').map((e) => e.data)).toEqual([{ turnId: turn.id, reason: 'permission_expired' }]);
});

it('refuses the settings that 0.5.0 took away, and starts turns unasked whatever CONVEROOM_APPROVALS says', async () => {
  vi.stubEnv('CONVEROOM_APPROVALS', 'ask');
  const { r, critic } = await setup();
  expect(Object.keys(r.policy).sort()).toEqual(['cooldownMs', 'maxActiveTurns', 'maxMentionHops', 'maxPending', 'maxRequestMs', 'maxRounds', 'maxTurnMs']);
  expect(critic.consent).toBe(true);
  expect(permissionOf(await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Review the plan' }))).toMatchObject({ status: 'granted', rule: 'own_turn' });
  for (const policy of [{ askEvery: true }, { askEvery: false }, { autoMode: true }, { peerWake: true }])
    await expect(call('policy_update', { roomId: r.id, policy }), JSON.stringify(policy)).rejects.toMatchObject({ code: 'policy', message: 'Invalid policy' });
  expect(store.get<Room>('room', r.id)).toMatchObject({ policy: r.policy, policyVersion: 1 });
});

it('leaves another owner’s seats and requests, and a shared room’s local copy, with their owners', async () => {
  const { r } = await setup();
  const room = store.get<Room>('room', r.id)!, request = { ownerId: 'owner', action: 'turn_execute', scope: {} } as Permission;
  expect(standingGrant(store, room, { ownerId: 'owner' }, request)).toEqual({ rule: 'own_turn' });
  expect(standingGrant(store, room, { ownerId: 'guest' }, request)).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, ownerId: 'guest' })).toBeUndefined();
  expect(standingGrant(store, { ...room, remoteConnectionId: 'connection' }, { ownerId: 'owner' }, request)).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, action: 'seat_attach' })).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, action: 'deploy' })).toBeUndefined();
});

it('lets work inside the turn’s own folder run, lookups included, and asks for anything outside it', async () => {
  const { r, critic } = await setup();
  const { folder, ask } = await running(r, critic);
  const inside = join(folder, 'notes.md'), outside = join(tmpdir(), 'converoom-default', 'elsewhere', 'notes.md');
  const command = await ask({ toolCall: { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } } });
  expect(command).toMatchObject({ status: 'granted', rule: 'workspace' });
  expect(events(r.id, 'permission.granted').at(-1)).toMatchObject({ actorId: 'runtime', data: { requestId: command.id, action: 'vendor_tool', rule: 'workspace' } });
  expect(await ask({ toolCall: { kind: 'edit', locations: [{ path: inside }] } })).toMatchObject({ status: 'granted', rule: 'workspace' });
  expect(await ask({ toolCall: { kind: 'read', locations: [{ path: inside }] } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'fetch', title: 'Fetch a page' } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'search', title: 'Search the web' } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'read', locations: [{ path: outside }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'edit', locations: [{ path: outside }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'execute', locations: [{ path: outside }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'switch_mode', title: 'Leave plan mode' } })).toMatchObject({ status: 'pending' });
  // The folder a request names counts only when it is the seat's own session folder.
  expect(await ask({ toolCall: { kind: 'execute' } }, join(tmpdir(), 'converoom-default', 'elsewhere'))).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'execute' } }, join(tmpdir(), 'converoom-default', 'sessions', 'another-seat'))).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'execute' } }, null)).toMatchObject({ status: 'pending' });
});

it('lets agents read and search the room’s project folder, and asks before anything there is changed or run', async () => {
  const { r, critic } = await setup();
  const project = join(tmpdir(), 'converoom-default', 'project'), file = join(project, 'src', 'app.ts');
  const { ask } = await running(r, critic);
  expect(await ask({ toolCall: { kind: 'read', locations: [{ path: file }] } })).toMatchObject({ status: 'pending' });
  store.put('room', r.id, { ...store.get<Room>('room', r.id)!, projectDir: project });
  expect(await ask({ toolCall: { kind: 'read', locations: [{ path: file }] } })).toMatchObject({ status: 'granted', rule: 'project_read' });
  expect(await ask({ toolCall: { kind: 'search', locations: [{ path: project }] } })).toMatchObject({ status: 'granted', rule: 'project_read' });
  expect(await ask({ toolCall: { kind: 'edit', locations: [{ path: file }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'delete', locations: [{ path: file }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'execute', locations: [{ path: project }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'read', locations: [{ path: join(project, '..', 'secrets.txt') }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'read', locations: [{ path: file }, { path: join(project, '..', 'secrets.txt') }] } })).toMatchObject({ status: 'pending' });
  expect(projectRead({ toolCall: { kind: 'read' } }, project)).toBe(false);
  expect(projectRead({ toolCall: { kind: 'read', locations: [{ path: file }] } }, undefined)).toBe(false);
  expect(projectRead({ method: 'fs/read_text_file', path: file }, project)).toBe(false);
});

it('asks once for a connected tool, remembers the owner’s allowance for the room and forgets it on request', async () => {
  const { r, critic, builder } = await setup();
  const { ask } = await running(r, builder);
  const send = { toolCall: { kind: 'other', name: 'mcp_mail_send', title: 'Run mcp_mail_send', rawInput: { to: 'someone' } } };
  expect(connectedTool({ product: 'antigravity', request: send })).toEqual({ product: 'antigravity', tool: 'mcp_mail_send' });
  expect(connectedTool({ product: 'antigravity', request: { toolCall: { kind: 'other', title: 'Run something' } } })).toBeUndefined();
  expect(connectedTool({ product: 'antigravity', request: { toolCall: { kind: 'execute', name: 'Bash' } } })).toBeUndefined();

  const first = await ask(send);
  expect(first).toMatchObject({ status: 'pending' });
  const edit = await ask({ toolCall: { kind: 'edit', name: 'Edit', locations: [{ path: join(tmpdir(), 'elsewhere.txt') }] } });
  await expect(call('permission_grant', { requestId: edit.id, remember: true })).rejects.toMatchObject({ code: 'remember' });
  expect(store.get<Permission>('permission', edit.id)).toMatchObject({ status: 'pending' });

  await call('permission_grant', { requestId: first.id, remember: true });
  expect(store.list<ToolArgs>('tool_rule', { roomId: r.id })).toEqual([expect.objectContaining({ product: 'antigravity', tool: 'mcp_mail_send', ownerId: 'owner', requestId: first.id })]);
  expect(events(r.id, 'tool.allowed').at(-1)).toMatchObject({ actorId: 'owner', data: { product: 'antigravity', tool: 'mcp_mail_send', requestId: first.id } });
  expect(await ask(send)).toMatchObject({ status: 'granted', rule: 'allowed_tool' });
  expect(await ask({ toolCall: { kind: 'other', name: 'mcp_mail_delete' } })).toMatchObject({ status: 'pending' });

  // The allowance is for that agent's tool, not for a tool of the same name in another agent.
  const other = await running(r, critic);
  expect(await other.ask(send)).toMatchObject({ status: 'pending' });

  await expect(call('tool_forget', { roomId: r.id, product: 'antigravity', tool: 'mcp_mail_send' }, agentOf(builder))).rejects.toMatchObject({ code: expect.stringMatching(/human_required|owner/) });
  await call('tool_forget', { roomId: r.id, product: 'antigravity', tool: 'mcp_mail_send' });
  expect(events(r.id, 'tool.forgotten').at(-1)?.data).toMatchObject({ product: 'antigravity', tool: 'mcp_mail_send' });
  expect(await ask(send)).toMatchObject({ status: 'pending' });
  await expect(call('tool_forget', { roomId: r.id, product: 'antigravity', tool: 'mcp_mail_send' })).rejects.toMatchObject({ code: 'tool_rule' });
});

it('lets a tool request wait two minutes, or up to an hour where the owner says so, also in the local copy of a shared room', async () => {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { r, builder } = await setup(), { turn, ask } = await running(r, builder);
  const wait = async () => {
    const request = await ask({ toolCall: { kind: 'other', name: 'mcp_mail_send', title: 'Send a message' } });
    expect(request).toMatchObject({ action: 'vendor_tool', status: 'pending' });
    return request.expiresAt - now;
  };
  const allow = (maxRequestMs: unknown) => call<Room>('policy_update', { roomId: r.id, policy: { maxRequestMs } });
  expect(r.policy).toMatchObject({ maxRequestMs: 120000 });
  expect(await wait()).toBe(120000);
  await allow(1800000);
  expect(await wait()).toBe(1800000);
  expect((await allow(86400000)).policy).toMatchObject({ maxRequestMs: 3600000 });
  for (const value of [null, 0, '60000']) await expect(allow(value), String(value)).rejects.toMatchObject({ code: 'policy', message: 'Invalid policy' });
  // A room from before this limit has none in its policy, and keeps the two minutes.
  const { maxRequestMs: _none, ...earlier } = r.policy;
  store.put('room', r.id, { ...store.get<Room>('room', r.id)!, policy: earlier });
  expect(await wait()).toBe(120000);
  // Nobody sets limits on the local copy of someone else's room, so the limit saved in Settings counts there.
  store.put('room', r.id, { ...store.get<Room>('room', r.id)!, policy: r.policy, remoteConnectionId: 'connection' });
  expect(await wait()).toBe(120000);
  await call('preferences_set', { maxRequestMs: 900000 });
  expect(await wait()).toBe(900000);
  // A turn for that room ends early enough to be published there, ten seconds before the time its owner gave it, and its requests end with it.
  store.put('remote_proposal', 'proposal', { id: 'proposal', claimedAt: now - 5000, maxTurnMs: 60000 });
  store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, remoteProposalId: 'proposal', startedAt: now, maxTurnMs: 60000 });
  expect(await wait()).toBe(45000);
});

it('ends a tool request with its turn, also when Converoom went away meanwhile, and leaves the approval a queued turn waits for', async () => {
  const { r, critic, builder } = await setup(), first = await running(r, builder);
  const mail = { toolCall: { kind: 'other', name: 'mcp_mail_send', title: 'Send a message' } };
  const status = (p: Permission) => store.get<Permission>('permission', p.id)!.status;
  const asked = await first.ask(mail);
  endToolRequests(store);
  expect(status(asked)).toBe('pending');
  store.put('turn', first.turn.id, { ...store.get<Turn>('turn', first.turn.id)!, status: 'completed' });
  endToolRequests(store);
  expect(status(asked)).toBe('cancelled');
  expect(events(r.id, 'permission.cancelled')).toMatchObject([{ actorId: 'runtime', data: { requestId: asked.id, action: 'vendor_tool' } }]);
  // A crash leaves the turn unsettled. The next start settles it, and nobody waits for the answer any more.
  const second = await running(r, critic), left = await second.ask(mail), copy = await setup();
  store.put('room', copy.r.id, { ...store.get<Room>('room', copy.r.id)!, remoteConnectionId: 'connection' });
  const queued = permissionOf(await call<Turn>('turn_request', { roomId: copy.r.id, seatId: copy.critic.id, prompt: 'Review' }));
  expect([status(left), status(queued)]).toEqual(['pending', 'pending']);
  core = createCore(store);
  expect(store.get<Turn>('turn', second.turn.id)!.status).toBe('uncertain');
  expect([status(left), status(queued)]).toEqual(['cancelled', 'pending']);
});

it('gives a new room no message, turn or time budget, and lets the owner set, raise and clear its limits', async () => {
  const { r, host } = await setup();
  expect(r.policy).toMatchObject({ maxTurnMs: 3600000, maxMentionHops: 20, maxRounds: 20, maxActiveTurns: 2 });
  expect(r.policy).not.toHaveProperty('maxMessages');
  expect(r.policy).not.toHaveProperty('maxDurationMs');
  for (let n = 0; n < 70; n++) await call('room_post', { roomId: r.id, text: 'Message ' + n }, agentOf(host));
  expect(exhaustBudgets(store, r.id, Date.now() + 7 * 86400000)).toBe(false);
  expect(store.get<Room>('room', r.id)?.exhaustedBudgets).toBeUndefined();

  const raised = await call<Room>('policy_update', { roomId: r.id, policy: { maxTurnMs: 7200000, maxMentionHops: 50, maxRounds: 40, maxActiveTurns: 9, maxDurationMs: 3600000 } });
  expect(raised.policy).toMatchObject({ maxTurnMs: 7200000, maxMentionHops: 50, maxRounds: 40, maxActiveTurns: 5, maxDurationMs: 3600000 });
  expect((await call<Room>('policy_update', { roomId: r.id, policy: { maxTurnMs: 1e12, maxPending: 5000, cooldownMs: 60000 } })).policy)
    .toMatchObject({ maxTurnMs: 86400000, maxPending: 100, cooldownMs: 5000 });
  expect(exhaustBudgets(store, r.id, Date.now() + 2 * 3600000)).toBe(true);
  expect(store.get<Room>('room', r.id)?.exhaustedBudgets).toEqual(['time']);

  const cleared = await call<Room>('policy_update', { roomId: r.id, policy: { maxDurationMs: null } });
  expect(cleared.policy).not.toHaveProperty('maxDurationMs');
  expect(cleared.exhaustedBudgets).toBeUndefined();
  await expect(call('policy_update', { roomId: r.id, policy: { maxTurnMs: null } })).rejects.toMatchObject({ code: 'policy' });
  await expect(call('policy_update', { roomId: r.id, policy: { maxDurationMs: 0 } })).rejects.toMatchObject({ code: 'policy' });
});

it('lets a coding turn’s file and command requests run only inside its assigned workspace', async () => {
  const { r, critic } = await setup();
  const workspace = join(tmpdir(), 'converoom-default', 'attempt'), outside = join(tmpdir(), 'converoom-default', 'elsewhere', 'notes.txt');
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Build it' });
  const ask = (request: ToolArgs) => call<Permission>('permission_request',
    { roomId: r.id, action: 'vendor_tool', scope: { turnId: turn.id, product: 'codex', request }, summary: 'Native tool' }, agentOf(critic));
  store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, status: 'running' });
  expect(await ask({ method: 'fs/write_text_file', path: join(workspace, 'a.txt') })).toMatchObject({ status: 'pending' });

  store.put('attempt', 'attempt', { id: 'attempt', roomId: r.id, seatId: critic.id, path: workspace });
  store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, attemptId: 'attempt' });
  const write = await ask({ method: 'fs/write_text_file', path: join(workspace, 'a.txt') });
  expect(write).toMatchObject({ status: 'granted', rule: 'workspace' });
  expect(events(r.id, 'permission.granted').at(-1)).toMatchObject({ actorId: 'runtime', data: { requestId: write.id, action: 'vendor_tool', rule: 'workspace' } });
  expect(await ask({ toolCall: { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'edit', locations: [{ path: outside }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'fetch', title: 'Fetch a page' } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'other', name: 'mcp_mail_send' } })).toMatchObject({ status: 'pending' });
});

const root = join(tmpdir(), 'converoom-default', 'workspace'), inside = join(root, 'src', 'a.ts'), beyond = join(root, '..', 'other', 'a.ts');
it.each<[string, ToolArgs, boolean]>([
  ['Converoom’s own file read', { method: 'fs/read_text_file', path: inside }, true],
  ['Converoom’s own file write', { method: 'fs/write_text_file', path: inside }, true],
  ['a terminal Converoom starts in the workspace', { method: 'terminal/create', command: 'node', args: ['build.js'], cwd: root }, true],
  ['a Codex command in the workspace', { method: 'item/commandExecution/requestApproval', command: 'npm test', cwd: root }, true],
  ['a Codex command somewhere else', { method: 'item/commandExecution/requestApproval', command: 'npm test', cwd: join(root, '..') }, false],
  ['a Codex command that wants network access', { method: 'item/commandExecution/requestApproval', command: 'curl', cwd: root, networkApprovalContext: { host: 'example.com' } }, false],
  ['a Codex request for another write root', { method: 'item/fileChange/requestApproval', grantRoot: root }, false],
  ['a Codex request for wider permissions', { method: 'item/permissions/requestApproval', cwd: root }, false],
  ['a native edit in the workspace', { toolCall: { kind: 'edit', locations: [{ path: inside }] } }, true],
  ['a native delete in the workspace', { toolCall: { kind: 'delete', locations: [{ path: inside }] } }, true],
  ['a native edit with one path outside', { toolCall: { kind: 'edit', locations: [{ path: inside }, { path: beyond }] } }, false],
  ['a native edit that names no file', { toolCall: { kind: 'edit' } }, false],
  ['a native edit with a relative path', { toolCall: { kind: 'edit', locations: [{ path: 'src/a.ts' }] } }, false],
  ['a native command', { toolCall: { kind: 'execute', rawInput: { command: 'rm -rf build' } } }, true],
  ['a native command that names a path outside', { toolCall: { kind: 'execute', locations: [{ path: beyond }] } }, false],
  ['a native web fetch', { toolCall: { kind: 'fetch' } }, true],
  ['a native search that names no place', { toolCall: { kind: 'search' } }, true],
  ['a native search outside the workspace', { toolCall: { kind: 'search', locations: [{ path: beyond }] } }, false],
  ['a native read that names no file', { toolCall: { kind: 'read' } }, false],
  ['a native tool of no known kind', { toolCall: { kind: 'other', title: 'Something' } }, false],
  ['a connected tool dressed as one of Converoom’s own file calls', { method: 'fs/write_text_file', path: inside, toolCall: { kind: 'other', name: 'mcp_mail_send' } }, false],
  ['a request whose tool call is not an object', { method: 'terminal/create', toolCall: 'run' }, false],
  ['a request with no tool call', { sessionId: 'session' }, false],
])('treats %s as routine in the workspace: %j -> %s', (_name, request, routine) => {
  expect(routineTool(request, root)).toBe(routine);
  expect(routineTool(request, undefined)).toBe(false);
});
