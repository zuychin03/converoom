import { afterEach, beforeEach, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../packages/store/src/index.js';
import { advanceTurnPolicies, createCore, type Grant, type Permission } from '../packages/core/src/index.js';
import { autoApproves, standingGrant, routineTool } from '../packages/core/src/auto.js';
import type { Actor, Core, Room, RoundRobinPlan, Seat, Store, ToolArgs, Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let store: Store, core: Core;
const call = <T = ToolArgs>(name: string, args: ToolArgs, actor = owner) => core.dispatch(actor, name, args) as Promise<T>;
const agentOf = (s: Seat): Actor => ({ kind: 'agent', principalId: s.principalId, ownerId: s.ownerId });
const events = (roomId: string, type: string) => store.events(roomId, 0, 1000).filter((e) => e.type === type);
const permissionOf = (t: Turn) => store.get<Permission>('permission', t.permissionRequestId!)!;
const auto = (roomId: string, on = true) => call<Room>('policy_update', { roomId, policy: { autoMode: on } });
beforeEach(() => { store = createStore(':memory:'); core = createCore(store); });
afterEach(() => store.close());

async function setup() {
  const r = await call<Room>('room_create', { title: 'Auto', objective: 'Run without the owner' });
  const host = await call<Seat>('seat_add', { roomId: r.id, name: 'Host', product: 'claude', mode: 'polling', role: 'host' });
  const critic = await call<Seat>('seat_add', { roomId: r.id, name: 'Critic', product: 'codex', mode: 'managed' });
  const builder = await call<Seat>('seat_add', { roomId: r.id, name: 'Builder', product: 'cursor', mode: 'managed' });
  return { r, host, critic, builder };
}

it('lets only the owner turn Auto mode on, which also allows turn requests for the owner’s seats', async () => {
  const { r, host, critic, builder } = await setup();
  const watcher = await call<Seat>('seat_add', { roomId: r.id, name: 'Watcher', product: 'claude', role: 'observer' });
  await expect(call('policy_update', { roomId: r.id, policy: { autoMode: true } }, agentOf(host))).rejects.toMatchObject({ code: 'human_required' });
  await expect(call('policy_update', { roomId: r.id, policy: { autoMode: 'yes' } })).rejects.toMatchObject({ code: 'policy' });
  expect(store.get<Room>('room', r.id)?.policy.autoMode).toBeUndefined();
  expect((await auto(r.id)).policy.autoMode).toBe(true);
  expect([host, critic, builder, watcher].map((s) => store.get<Seat>('seat', s.id)?.consent)).toEqual([true, true, true, false]);
  expect(events(r.id, 'policy.changed').at(-1)).toMatchObject({ actorId: 'owner', data: { autoMode: true } });
  expect(events(r.id, 'seat.consent').map((e) => e.data)).toEqual([host, critic, builder].map((s) => expect.objectContaining({ seatId: s.id, consent: true, autoMode: true })));
  const later = await call<Seat>('seat_add', { roomId: r.id, name: 'Later', product: 'opencode', mode: 'managed' });
  expect(later.consent).toBe(true);
  const joiner: Actor = { kind: 'agent', principalId: 'joiner', ownerId: 'owner' };
  store.put('bridge', 'joiner-key', { ...joiner, product: 'claude', createdAt: Date.now() });
  expect(await call<Seat>('room_join', { roomId: r.id, name: 'Joiner', product: 'claude' }, joiner)).toMatchObject({ mode: 'polling', consent: true });
  await call('policy_update', { roomId: r.id, policy: { maxRounds: 3 } });
  expect(events(r.id, 'policy.changed').at(-1)?.data).not.toHaveProperty('autoMode');
  expect((await auto(r.id, false)).policy.autoMode).toBe(false);
  expect(events(r.id, 'policy.changed').at(-1)?.data).toMatchObject({ autoMode: false });
  expect(store.get<Seat>('seat', critic.id)?.consent).toBe(true);
});

it('refuses Auto mode for the local copy of a shared room', async () => {
  const { r } = await setup();
  store.put('room', r.id, { ...store.get<Room>('room', r.id)!, remoteConnectionId: 'connection' });
  await expect(auto(r.id)).rejects.toMatchObject({ code: 'policy', message: expect.stringMatching(/this computer/) });
});

it('grants managed turns itself in Auto mode, as exact-scope runtime grants marked in the audit', async () => {
  const { r, host, critic, builder } = await setup();
  await call('seat_consent', { roomId: r.id, seatId: critic.id, consent: true });
  const before = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Before' });
  expect(permissionOf(before)).toMatchObject({ status: 'pending' });
  await call('turn_cancel', { roomId: r.id, turnId: before.id });

  await auto(r.id);
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Review the plan' });
  const granted = permissionOf(turn);
  expect(granted).toMatchObject({ action: 'turn_execute', status: 'granted', autoMode: true, ownerId: 'owner' });
  expect(store.list<Grant>('grant', { requestId: granted.id })).toEqual([expect.objectContaining({ action: 'turn_execute', scopeDigest: granted.scopeDigest })]);
  expect(events(r.id, 'permission.granted').at(-1)).toMatchObject({ actorId: 'runtime', data: { requestId: granted.id, autoMode: true } });

  await call('room_post', { roomId: r.id, text: 'Builder, is it feasible?', mentions: [{ seatId: builder.id, intent: 'question' }] }, agentOf(host));
  const woken = store.list<Turn>('turn', { seatId: builder.id })[0];
  expect(woken).toMatchObject({ status: 'queued', peerWake: true });
  expect(permissionOf(woken)).toMatchObject({ status: 'granted', autoMode: true });

  await call('turn_cancel', { roomId: r.id, turnId: turn.id });
  await auto(r.id, false);
  const after = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'After' });
  expect(permissionOf(after)).toMatchObject({ status: 'pending' });
  expect(permissionOf(after).autoMode).toBeUndefined();
  expect((await call<Seat>('seat_add', { roomId: r.id, name: 'After', product: 'grok', mode: 'managed' })).consent).toBe(false);
});

it('approves the round-robin plans, pins and host changes that the owner’s agents propose in Auto mode', async () => {
  const { r, host, critic, builder } = await setup();
  await auto(r.id);
  const plan = await call<RoundRobinPlan>('round_robin_propose', { roomId: r.id, prompt: 'Compare', rounds: 1, seatIds: [critic.id, builder.id] }, agentOf(host));
  expect(plan).toMatchObject({ status: 'running', approvedBy: host.principalId, requestId: expect.any(String) });
  expect(store.get<Permission>('permission', plan.requestId!)).toMatchObject({ status: 'granted', autoMode: true });
  expect(events(r.id, 'round_robin.approved').at(-1)).toMatchObject({ actorId: 'runtime', data: { planId: plan.id, autoMode: true } });
  const [first] = store.list<Turn>('turn', { seatId: critic.id });
  expect(first).toMatchObject({ status: 'queued', roundRobinId: plan.id, requestedBy: host.principalId });
  expect(store.list<Grant>('grant', { requestId: first.permissionRequestId! })).toHaveLength(1);

  const pin = await call<Permission>('context_pin', { roomId: r.id, text: 'Keep the public API stable' }, agentOf(host));
  expect(pin).toMatchObject({ action: 'context_pin', status: 'granted', autoMode: true });
  expect(events(r.id, 'context.pinned').at(-1)?.data).toMatchObject({ text: 'Keep the public API stable', requestId: pin.id });

  const transfer = await call<Permission>('host_transfer_request', { roomId: r.id, seatId: critic.id }, agentOf(host));
  expect(transfer).toMatchObject({ action: 'host_transfer', status: 'granted', autoMode: true });
  expect(store.get<Room>('room', r.id)?.hostSeatId).toBe(critic.id);
  expect(events(r.id, 'host.transferred').at(-1)).toMatchObject({ actorId: 'runtime', data: { seatId: critic.id, autoMode: true } });
});

it('leaves a plan that Auto mode approved waiting for the owner once Auto mode is turned off', async () => {
  const { r, host, critic, builder } = await setup();
  await auto(r.id);
  const plan = await call<RoundRobinPlan>('round_robin_propose', { roomId: r.id, prompt: 'Compare', rounds: 1, seatIds: [critic.id, builder.id] }, agentOf(host));
  expect(plan).toMatchObject({ status: 'running', autoMode: true });
  const [first] = store.list<Turn>('turn', { seatId: critic.id });
  expect(permissionOf(first)).toMatchObject({ status: 'granted', autoMode: true });
  await auto(r.id, false);
  store.put('turn', first.id, { ...store.get<Turn>('turn', first.id)!, status: 'completed', completedAt: Date.now() });
  advanceTurnPolicies(store, r.id);
  const [second] = store.list<Turn>('turn', { seatId: builder.id });
  expect(second).toMatchObject({ status: 'queued', roundRobinId: plan.id });
  expect(permissionOf(second)).toMatchObject({ status: 'pending' });
  expect(store.list<Grant>('grant', { requestId: second.permissionRequestId! })).toEqual([]);
});

it('leaves other kinds of request with the owner in Auto mode', async () => {
  const { r, host } = await setup();
  await auto(r.id);
  const request = await call<Permission>('permission_request', { roomId: r.id, action: 'deploy', scope: { target: 'production' }, summary: 'Deploy' }, agentOf(host));
  expect(request).toMatchObject({ status: 'pending' });
  expect(request.autoMode).toBeUndefined();
});

it('approves a vendor’s file and command requests only inside a coding turn’s assigned workspace', async () => {
  const { r, critic } = await setup();
  await auto(r.id);
  const workspace = join(tmpdir(), 'converoom-auto', 'attempt'), outside = join(tmpdir(), 'converoom-auto', 'elsewhere', 'notes.txt');
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Build it' });
  const ask = (request: ToolArgs) => call<Permission>('permission_request',
    { roomId: r.id, action: 'vendor_tool', scope: { turnId: turn.id, product: 'codex', request }, summary: 'Native tool' }, agentOf(critic));
  store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, status: 'running' });
  expect(await ask({ method: 'fs/write_text_file', path: join(workspace, 'a.txt') })).toMatchObject({ status: 'pending' });

  store.put('attempt', 'attempt', { id: 'attempt', roomId: r.id, seatId: critic.id, path: workspace });
  store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, attemptId: 'attempt' });
  const write = await ask({ method: 'fs/write_text_file', path: join(workspace, 'a.txt') });
  expect(write).toMatchObject({ status: 'granted', autoMode: true });
  expect(events(r.id, 'permission.granted').at(-1)).toMatchObject({ actorId: 'runtime', data: { requestId: write.id, action: 'vendor_tool', autoMode: true } });
  expect(await ask({ toolCall: { kind: 'execute', title: 'npm test', rawInput: { command: 'npm test' } } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'edit', locations: [{ path: outside }] } })).toMatchObject({ status: 'pending' });
  expect(await ask({ toolCall: { kind: 'fetch', title: 'Fetch a page' } })).toMatchObject({ status: 'granted' });
  expect(await ask({ toolCall: { kind: 'other', name: 'mcp_mail_send' } })).toMatchObject({ status: 'pending' });
  await auto(r.id, false);
  expect(await ask({ method: 'fs/write_text_file', path: join(workspace, 'b.txt') })).toMatchObject({ status: 'pending' });
});

it('covers only the room owner’s own requests', async () => {
  const { r } = await setup();
  const room = { ...(await auto(r.id)) }, request = { ownerId: 'owner', action: 'turn_execute', scope: {} } as Permission;
  expect(standingGrant(store, room, { ownerId: 'owner' }, request)).toEqual({ autoMode: true });
  expect(standingGrant(store, room, { ownerId: 'guest' }, request)).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, ownerId: 'guest' })).toBeUndefined();
  expect(standingGrant(store, { ...room, remoteConnectionId: 'connection' }, { ownerId: 'owner' }, request)).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, action: 'seat_attach' })).toBeUndefined();
  const plan = { ...request, action: 'round_robin' };
  expect(autoApproves(room, { ownerId: 'owner' }, plan)).toBe(true);
  expect(autoApproves(room, { ownerId: 'guest' }, plan)).toBe(false);
  expect(autoApproves({ ...room, remoteConnectionId: 'connection' }, { ownerId: 'owner' }, plan)).toBe(false);
  expect(autoApproves(room, { ownerId: 'owner' }, request)).toBe(false);
});

const root = join(tmpdir(), 'converoom-auto', 'workspace'), inside = join(root, 'src', 'a.ts'), beyond = join(root, '..', 'other', 'a.ts');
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
