import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStore } from '../packages/store/src/index.js';
import { createCore } from '../packages/core/src/index.js';
import type { Actor, Core, Event, Room, Seat, Store, ToolArgs, Turn } from '../packages/shared/src/contracts.js';
import { asLocalCopy } from './local-copy.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let store: Store, core: Core;
const call = <T = ToolArgs>(name: string, args: ToolArgs, actor = owner) => core.dispatch(actor, name, args) as Promise<T>;
const agentOf = (s: Seat): Actor => ({ kind: 'agent', principalId: s.principalId, ownerId: s.ownerId });
const room = (id: string) => store.get<Room>('room', id)!;
const changes = (roomId: string, type: 'room.lifecycle' | 'room.phase') =>
  store.events(roomId, 0, 1000).filter((e: Event) => e.type === type).map((e) => e.data);
beforeEach(() => { store = createStore(':memory:'); core = createCore(store); });
afterEach(() => { vi.restoreAllMocks(); store.close(); });

async function setup(args: ToolArgs = {}) {
  const r = await call<Room>('room_create', { title: 'States', objective: 'Pick a storage engine', ...args });
  const host = await call<Seat>('seat_add', { roomId: r.id, name: 'Host', product: 'claude', mode: 'polling', role: 'host' });
  const worker = await call<Seat>('seat_add', { roomId: r.id, name: 'Worker', product: 'claude', mode: 'polling' });
  return { r, host: agentOf(host), worker, workerAgent: agentOf(worker) };
}

it('starts a room active in deliberation, and its time budget runs from when it was made', async () => {
  let now = 1_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const { r } = await setup();
  expect(room(r.id)).toMatchObject({ lifecycle: 'active', phase: 'deliberation', createdAt: now });
  expect(room(r.id)).not.toHaveProperty('status');
  await call('policy_update', { roomId: r.id, policy: { maxDurationMs: 60000 } });
  await call('room_post', { roomId: r.id, text: 'Inside the time budget' });
  now += 61000;
  await expect(call('room_post', { roomId: r.id, text: 'Out of time' })).rejects.toThrow(/time budget/i);
  expect(changes(r.id, 'room.lifecycle')).toEqual([]);
});

it('reports pausing until active turns drain, then paused', async () => {
  const { r, host, worker, workerAgent } = await setup();
  await call('room_pause', { roomId: r.id }, host);
  expect(room(r.id).lifecycle).toBe('paused');
  await expect(call('room_pause', { roomId: r.id })).rejects.toThrow(/paused/i);
  await call('room_resume', { roomId: r.id });
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: worker.id, prompt: 'Compare engines' }, host);
  await call('turn_claim', { roomId: r.id, turnId: turn.id }, workerAgent);
  await call('room_pause', { roomId: r.id });
  expect(room(r.id).lifecycle).toBe('pausing');
  expect(store.get<Turn>('turn', turn.id)?.status).toBe('cancelling');
  await expect(call('room_post', { roomId: r.id, text: 'Still pausing' })).rejects.toThrow(/pausing/i);
  await call('turn_complete', { roomId: r.id, turnId: turn.id, outcome: 'cancelled' }, workerAgent);
  expect(room(r.id).lifecycle).toBe('paused');
  expect(changes(r.id, 'room.lifecycle').map((d) => [d.previous, d.lifecycle])).toEqual([
    ['active', 'paused'], ['paused', 'active'], ['active', 'pausing'], ['pausing', 'paused']]);
  expect(store.events(r.id, 0, 1000).find((e) => e.data.lifecycle === 'paused' && e.data.previous === 'pausing')?.actorId).toBe('runtime');
  await call('room_resume', { roomId: r.id });
  expect(room(r.id).lifecycle).toBe('active');
});

it('settles a pausing room on restart once interrupted turns become uncertain', async () => {
  const { r, host, worker, workerAgent } = await setup();
  const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: worker.id, prompt: 'Compare engines' }, host);
  await call('turn_claim', { roomId: r.id, turnId: turn.id }, workerAgent);
  await call('room_pause', { roomId: r.id });
  expect(room(r.id).lifecycle).toBe('pausing');
  core = createCore(store);
  expect(store.get<Turn>('turn', turn.id)?.status).toBe('uncertain');
  expect(room(r.id).lifecycle).toBe('paused');
});

it('completes or cancels a room, and only a cancellation carries a handoff', async () => {
  const done = await setup();
  const queued = await call<Turn>('turn_request', { roomId: done.r.id, seatId: done.worker.id, prompt: 'Later' }, done.host);
  await call('room_close', { roomId: done.r.id });
  expect(room(done.r.id).lifecycle).toBe('completed');
  expect(store.get<Turn>('turn', queued.id)?.status).toBe('cancelled');
  expect(changes(done.r.id, 'room.lifecycle')).toEqual([expect.not.objectContaining({ handoff: expect.anything() })]);
  await expect(call('room_close', { roomId: done.r.id })).rejects.toThrow(/completed/i);
  await expect(call('room_resume', { roomId: done.r.id })).rejects.toThrow(/completed/i);

  const stopped = await setup();
  // The local copy of a shared room, so the managed turn below has an approval waiting when the room is cancelled.
  asLocalCopy(store, stopped.r);
  const managed = await call<Seat>('seat_add', { roomId: stopped.r.id, name: 'Managed', product: 'codex', mode: 'managed' });
  await call('seat_consent', { roomId: stopped.r.id, seatId: managed.id, consent: true });
  const pending = await call<Turn>('turn_request', { roomId: stopped.r.id, seatId: managed.id, prompt: 'Compare' });
  await expect(call('room_close', { roomId: stopped.r.id, outcome: 'abandoned' })).rejects.toThrow(/outcome/i);
  await call('room_close', { roomId: stopped.r.id, outcome: 'cancelled', reason: 'Requirements changed' }, stopped.host);
  expect(room(stopped.r.id).lifecycle).toBe('cancelled');
  expect(store.get<ToolArgs>('permission', String(pending.permissionRequestId))?.status).toBe('cancelled');
  const [event] = changes(stopped.r.id, 'room.lifecycle');
  expect(event).toMatchObject({ lifecycle: 'cancelled', previous: 'active', reason: 'Requirements changed', actionDigest: expect.any(String),
    handoff: { agendaSeq: null, decisionSeq: null, stoppedTurnIds: [pending.id] } });
});

