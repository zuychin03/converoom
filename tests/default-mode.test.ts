import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../packages/store/src/index.js';
import { createCore, exhaustBudgets, type Grant, type Permission } from '../packages/core/src/index.js';
import { connectedTool, projectRead, standingGrant } from '../packages/core/src/auto.js';
import type { Actor, Core, Room, Seat, Store, ToolArgs, Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let store: Store, core: Core;
const call = <T = ToolArgs>(name: string, args: ToolArgs, actor = owner) => core.dispatch(actor, name, args) as Promise<T>;
const agentOf = (s: Seat): Actor => ({ kind: 'agent', principalId: s.principalId, ownerId: s.ownerId });
const events = (roomId: string, type: string) => store.events(roomId, 0, 1000).filter((e) => e.type === type);
const permissionOf = (t: Turn) => store.get<Permission>('permission', t.permissionRequestId!)!;
// The suite's other rooms ask for every turn; these are created as a new install creates them.
beforeEach(() => { vi.stubEnv('CONVEROOM_APPROVALS', ''); store = createStore(':memory:'); core = createCore(store); });
afterEach(() => { store.close(); vi.unstubAllEnvs(); });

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
  expect(r.policy).not.toHaveProperty('askEvery');
  const watcher = await call<Seat>('seat_add', { roomId: r.id, name: 'Watcher', product: 'claude', role: 'observer' });
  expect([host, critic, builder, watcher].map((s) => s.consent)).toEqual([true, true, true, false]);

  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Review the plan' });
  const granted = permissionOf(turn);
  expect(granted).toMatchObject({ action: 'turn_execute', status: 'granted', rule: 'own_turn', ownerId: 'owner' });
  expect(granted.autoMode).toBeUndefined();
  expect(store.list<Grant>('grant', { requestId: granted.id })).toEqual([expect.objectContaining({ action: 'turn_execute', scopeDigest: granted.scopeDigest })]);
  // Nobody is deciding, so a turn that waits its place in the queue keeps its approval for a day, not an hour.
  expect(granted.expiresAt - Date.now()).toBeGreaterThan(23 * 3600000);
  expect(events(r.id, 'permission.granted').at(-1)).toMatchObject({ actorId: 'runtime', data: { requestId: granted.id, rule: 'own_turn' } });

  // One agent's question starts another's turn the same way.
  await call('room_post', { roomId: r.id, text: 'Builder, is it feasible?', mentions: [{ seatId: builder.id, intent: 'question' }] }, agentOf(host));
  const woken = store.list<Turn>('turn', { seatId: builder.id })[0];
  expect(woken).toMatchObject({ status: 'queued', peerWake: true });
  expect(permissionOf(woken)).toMatchObject({ status: 'granted', rule: 'own_turn' });
});

it('keeps asking in a room set to ask for every turn, and stops when the owner switches that off', async () => {
  vi.stubEnv('CONVEROOM_APPROVALS', 'ask');
  const { r, host, critic } = await setup();
  expect(store.get<Room>('room', r.id)?.policy.askEvery).toBe(true);
  expect(critic.consent).toBe(false);
  await call('seat_consent', { roomId: r.id, seatId: critic.id, consent: true });
  const asked = await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'Before' });
  expect(permissionOf(asked)).toMatchObject({ status: 'pending' });
  await call('turn_cancel', { roomId: r.id, turnId: asked.id });

  await expect(call('policy_update', { roomId: r.id, policy: { askEvery: false } }, agentOf(host))).rejects.toMatchObject({ code: 'human_required' });
  expect((await call<Room>('policy_update', { roomId: r.id, policy: { askEvery: false } })).policy.askEvery).toBe(false);
  expect(events(r.id, 'policy.changed').at(-1)?.data).toMatchObject({ askEvery: false });
  expect(store.get<Seat>('seat', host.id)?.consent).toBe(true);
  expect(permissionOf(await call<Turn>('turn_request', { roomId: r.id, seatId: critic.id, prompt: 'After' }))).toMatchObject({ status: 'granted', rule: 'own_turn' });
});

it('leaves another owner’s seats and requests, and a shared room’s local copy, with their owners', async () => {
  const { r } = await setup();
  const room = store.get<Room>('room', r.id)!, request = { ownerId: 'owner', action: 'turn_execute', scope: {} } as Permission;
  expect(standingGrant(store, room, { ownerId: 'owner' }, request)).toEqual({ rule: 'own_turn' });
  expect(standingGrant(store, room, { ownerId: 'guest' }, request)).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, ownerId: 'guest' })).toBeUndefined();
  expect(standingGrant(store, { ...room, remoteConnectionId: 'connection' }, { ownerId: 'owner' }, request)).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, action: 'seat_attach' })).toBeUndefined();
  expect(standingGrant(store, room, { ownerId: 'owner' }, { ...request, action: 'round_robin' })).toBeUndefined();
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
