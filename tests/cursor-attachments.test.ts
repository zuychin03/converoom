import { beforeEach, afterEach, it, expect } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { createStore } from '../packages/store/src/index.js';
import { createCore } from '../packages/core/src/index.js';
import {
  CURSOR_CONFIRM_MS, CURSOR_HOLD_MS, CURSOR_WAKE_CAP, WAKE_GIVE_UP_MS, cursorPrompt, cursorStop, planPushes, type Attachment,
} from '../packages/core/src/attachments.js';
import { createCursorHolds, cursorConversation, cursorProof } from '../apps/daemon/src/cursor.js';
import type { Actor, Core, Room, Seat, Store, ToolArgs } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const CHAT = '762e5425-155c-463b-881d-e03297f0b741', OTHER = '8e28e5ef-0558-43b3-bc11-5130c5513442';
let store: Store, core: Core, start: number;
const call = <T = ToolArgs>(name: string, args: ToolArgs, actor = owner) => core.dispatch(actor, name, args) as Promise<T>;
const tick = (at: number) => planPushes(store, at, { connected: () => false, lastSeen: () => undefined, since: start });
const attachment = (seat: Seat) => store.get<Attachment>('attachment', seat.id);
const wakeId = (text: string) => /^Converoom wake ([0-9a-f-]{36}):/.exec(text)?.[1];
beforeEach(() => { store = createStore(':memory:'); core = createCore(store); start = Date.now(); });
afterEach(() => store.close());

async function fixture() {
  const room = await call<Room>('room_create', { title: 'Cursor push', objective: 'Wake an attached Cursor chat' });
  const seat = await call<Seat>('seat_add', { roomId: room.id, product: 'cursor', mode: 'polling', name: 'Cursor' });
  const agent: Actor = { kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId, sessionId: CHAT, sessionBridge: 'cursor' };
  return { room, seat, agent };
}
type Attached = Awaited<ReturnType<typeof attached>>;
async function attached() {
  const f = await fixture();
  await call('push_bridge_enable', { bridge: 'cursor' });
  await call('permission_grant', { requestId: (await call<ToolArgs>('seat_attach', { roomId: f.room.id }, f.agent)).id });
  const check = cursorStop(store, CHAT, 0, start);
  expect(check).toMatchObject({ result: 'wake', text: expect.stringContaining('attachment check') });
  cursorPrompt(store, CHAT, wakeId((check as { text: string }).text), start + 1000);
  await call('room_inbox', { roomId: f.room.id }, f.agent);
  expect(attachment(f.seat)).toMatchObject({ status: 'attached', tested: true });
  expect(attachment(f.seat)?.wake).toBeUndefined();
  return f;
}
const mention = (f: Attached) => call('room_post', { roomId: f.room.id, text: 'Over to you', mentions: [{ seatId: f.seat.id, intent: 'question' }] });

it('attaches a polling Cursor seat only from a chat that Converoom\'s Cursor hook named', async () => {
  const { room, seat, agent } = await fixture();
  await expect(call('seat_attach', { roomId: room.id }, agent)).rejects.toThrow(/converoom bridge enable cursor/);
  await call('push_bridge_enable', { bridge: 'cursor' });
  expect(store.get('push_bridge', 'cursor')).toMatchObject({ enabled: true, holdMs: CURSOR_HOLD_MS });
  for (const session of [{ sessionId: undefined, sessionBridge: undefined }, { sessionId: CHAT, sessionBridge: 'claude' as const }])
    await expect(call('seat_attach', { roomId: room.id }, { ...agent, ...session })).rejects.toThrow(/which Cursor chat/);
  const request = await call<ToolArgs>('seat_attach', { roomId: room.id }, agent);
  expect(request).toMatchObject({ action: 'seat_attach', scope: { seatId: seat.id, bridge: 'cursor', sessionId: CHAT },
    summary: expect.stringContaining('Cursor session') });
});

it('lets the owner set the hold from 0 to 30 whole minutes, and keeps it when the bridge is switched on again', async () => {
  for (const holdMinutes of [-1, 31, 2.5, '10'])
    await expect(call('push_bridge_enable', { bridge: 'cursor', holdMinutes })).rejects.toThrow(/0 to 30/);
  await expect(call('push_bridge_enable', { bridge: 'claude', holdMinutes: 5 })).rejects.toThrow(/Cursor bridge only/);
  await call('push_bridge_enable', { bridge: 'cursor', holdMinutes: 0 });
  expect(store.get('push_bridge', 'cursor')).toMatchObject({ holdMs: 0 });
  await call('push_bridge_disable', { bridge: 'cursor' });
  await call('push_bridge_enable', { bridge: 'cursor' });
  expect(store.get('push_bridge', 'cursor')).toMatchObject({ enabled: true, holdMs: 0 });
});

it('hands the test wake to the next stop hook, confirms it from beforeSubmitPrompt, and counts the chat\'s own inbox read', async () => {
  const { room, seat, agent } = await fixture();
  expect(cursorStop(store, CHAT, 0, start)).toEqual({ result: 'none' });
  await call('push_bridge_enable', { bridge: 'cursor' });
  await call('permission_grant', { requestId: (await call<ToolArgs>('seat_attach', { roomId: room.id }, agent)).id });
  expect(cursorStop(store, OTHER, 0, start)).toEqual({ result: 'none' });
  const check = cursorStop(store, CHAT, 0, start) as { result: 'wake'; text: string };
  expect(check.text).toMatch(new RegExp(`^Converoom wake [0-9a-f-]{36}: attachment check for your seat in room ${room.id}\\.`));
  expect(check.text).not.toContain('Cursor push');
  // Handed out and not yet confirmed: the next stop holds instead of handing out another.
  expect(cursorStop(store, CHAT, 1, start + 1000)).toEqual({ result: 'hold' });
  expect(cursorPrompt(store, CHAT, 'some-other-wake', start + 1500)).toEqual({ delivered: false });
  expect(cursorPrompt(store, CHAT, wakeId(check.text), start + 2000)).toEqual({ delivered: true });
  expect(attachment(seat)?.wake).toMatchObject({ kind: 'check', deliveredAt: start + 2000 });
  // A read from another chat makes the wake moot without testing this one, so the next completed turn gets another check.
  await call('room_inbox', { roomId: room.id }, { ...agent, sessionId: OTHER });
  expect(attachment(seat)).toMatchObject({ tested: false, check: true });
  expect(attachment(seat)?.wake).toBeUndefined();
  const again = cursorStop(store, CHAT, 0, start + 8000) as { result: 'wake'; text: string };
  expect(again.text).toContain('attachment check');
  cursorPrompt(store, CHAT, wakeId(again.text), start + 8500);
  await call('room_inbox', { roomId: room.id }, agent);
  expect(attachment(seat)).toMatchObject({ status: 'attached', tested: true });
  expect(attachment(seat)?.check).toBeUndefined();
  expect(cursorStop(store, CHAT, 0, start + 20000)).toEqual({ result: 'hold' });
});

it('wakes for a mention, a queued turn or a directive, after the room cooldown, and never past the run of ten', async () => {
  const f = await attached();
  expect(cursorStop(store, CHAT, 0, start + 2000)).toEqual({ result: 'hold' });
  await mention(f);
  expect(cursorStop(store, CHAT, 0, start + 3000)).toEqual({ result: 'hold' });
  expect(cursorStop(store, CHAT, CURSOR_WAKE_CAP, start + 6000)).toEqual({ result: 'none' });
  const wake = cursorStop(store, CHAT, CURSOR_WAKE_CAP - 1, start + 6000) as { result: 'wake'; text: string };
  expect(wake.text).toContain('has something new');
  expect(attachment(f.seat)?.wake).toMatchObject({ kind: 'room', lastAt: start + 6000 });
});

it('reissues a wake Cursor dropped, and pauses push when a delivered wake goes unread', async () => {
  const f = await attached();
  await mention(f);
  const first = cursorStop(store, CHAT, 0, start + 10000) as { text: string };
  // The user typed first or the hook timed out, so the follow-up never reached beforeSubmitPrompt.
  tick(start + 10000 + CURSOR_CONFIRM_MS - 1);
  expect(attachment(f.seat)?.wake).toBeDefined();
  tick(start + 10000 + CURSOR_CONFIRM_MS);
  expect(attachment(f.seat)?.wake).toBeUndefined();
  const second = cursorStop(store, CHAT, 0, start + 50000) as { text: string };
  expect(wakeId(second.text)).not.toBe(wakeId(first.text));
  cursorPrompt(store, CHAT, wakeId(second.text), start + 51000);
  tick(start + 51000 + WAKE_GIVE_UP_MS - 1);
  expect(attachment(f.seat)?.status).toBe('attached');
  tick(start + 51000 + WAKE_GIVE_UP_MS);
  expect(attachment(f.seat)).toMatchObject({ status: 'suspended', reason: expect.stringMatching(/did not read its inbox/) });
  expect(cursorStop(store, CHAT, 0, start + 400000)).toEqual({ result: 'none' });
  await call('room_inbox', { roomId: f.room.id }, f.agent);
  expect(attachment(f.seat)?.status).toBe('attached');
});

it('stops waking once the room closes, the seat is detached or the bridge is off', async () => {
  const f = await attached();
  await mention(f);
  await call('seat_detach', { roomId: f.room.id, seatId: f.seat.id });
  expect(cursorStop(store, CHAT, 0, start + 10000)).toEqual({ result: 'none' });
  const g = await attached();
  await call('push_bridge_disable', { bridge: 'cursor' });
  expect(cursorStop(store, CHAT, 0, start + 10000)).toEqual({ result: 'none' });
  expect(attachment(g.seat)).toBeUndefined();
});

it('accepts a chat ID only with the proof made for that chat', () => {
  const proof = cursorProof('control', CHAT);
  expect(cursorConversation('control', CHAT, proof)).toBe(CHAT);
  expect(cursorConversation('control', OTHER, proof)).toBeUndefined();
  expect(cursorConversation('another', CHAT, proof)).toBeUndefined();
  expect(cursorConversation(undefined, CHAT, proof)).toBeUndefined();
  expect(cursorConversation('control', 'not-a-chat', cursorProof('control', 'not-a-chat'))).toBeUndefined();
});

it('holds a stop hook until a wake is due, the user starts a turn, its window ends or its request goes away', async () => {
  const f = await attached();
  const holds = createCursorHolds(store);
  const stop = (gone = new AbortController().signal) => holds.stop({ conversationId: CHAT, loopCount: 0 }, gone);
  expect(await holds.stop({ conversationId: OTHER }, new AbortController().signal)).toEqual({});
  expect(() => holds.stop({ conversationId: 'nope' }, new AbortController().signal)).toThrow(/conversation ID/);

  const held = stop();
  expect(attachment(f.seat)?.holdUntil).toBeGreaterThan(Date.now());
  holds.tick();
  await mention(f);
  await sleep(5100);
  holds.tick();
  expect(await held).toEqual({ followup_message: expect.stringMatching(/^Converoom wake .*has something new/) });
  expect(attachment(f.seat)?.holdUntil).toBeUndefined();
  cursorPrompt(store, CHAT, wakeId((await held).followup_message!));
  await call('room_inbox', { roomId: f.room.id }, f.agent);

  const typed = stop();
  holds.prompt({ conversationId: CHAT });
  expect(await typed).toEqual({});
  const gone = new AbortController(), dropped = stop(gone.signal);
  gone.abort();
  expect(await dropped).toEqual({});
  const replaced = stop(), latest = stop();
  expect(await replaced).toEqual({});
  holds.prompt({ conversationId: CHAT });
  expect(await latest).toEqual({});
  store.put('push_bridge', 'cursor', { ...store.get<ToolArgs>('push_bridge', 'cursor'), holdMs: 50 });
  const short = stop();
  await sleep(60);
  holds.tick();
  expect(await short).toEqual({});
  const closing = stop();
  holds.close();
  expect(await closing).toEqual({});
  expect(attachment(f.seat)?.holdUntil).toBeUndefined();
}, 20000);
