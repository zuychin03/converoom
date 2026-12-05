import { randomUUID } from 'node:crypto';
import {
  ConveroomError as E,
  ENDED_ROOMS,
  requiredString as str,
  type Actor,
  type Core,
  type Room,
  type Seat,
  type Store,
  type ToolArgs,
  type Turn,
} from '../../shared/src/contracts.js';
import { redactPublic } from '../../store/src/index.js';
import { authority } from './audit.js';
import { currentSeat } from './membership.js';

const DIRECTIVE_BYTES = 2000, ACTIVE_LIMIT = 20;
// Converoom tools whose results can carry directives to a seat in the middle of its turn.
export const DIRECTIVE_TOOLS = new Set(['room_read', 'room_wait', 'room_inbox', 'task_heartbeat']);
type Delivery = { state: 'queued' | 'delivered' | 'applied'; at?: number; turnId?: string; via?: string };
export interface Directive {
  id: string;
  roomId: string;
  text: string;
  mode: 'steer_next' | 'inject_mid_turn';
  threadId: string | null;
  seatIds: string[];
  createdBy: string;
  ownerId: string;
  createdAt: number;
  status: 'active' | 'done' | 'cleared';
  delivery: Record<string, Delivery>;
}
const pendingFor = (store: Store, roomId: string, seatId: string) =>
  store.list<Directive>('directive', { roomId, status: ['active'] })
    .filter((d) => d.delivery[seatId]?.state === 'queued').sort((p, q) => p.createdAt - q.createdAt);
// FR-65: each targeted seat receives a directive once; when every seat has it, it is done.
function deliver(store: Store, d: Directive, seatId: string, update: Delivery) {
  const delivery = { ...d.delivery, [seatId]: update };
  store.put('directive', d.id, { ...d, delivery,
    status: Object.values(delivery).some((v) => v.state === 'queued') ? d.status : 'done' });
  store.append(d.roomId, 'directive.delivered', 'runtime', { directiveId: d.id, seatId, state: update.state,
    ...(update.via ? { via: update.via } : {}), ...(update.turnId ? { turnId: update.turnId } : {}) });
}
const view = (d: Directive) => ({ id: d.id, text: d.text, mode: d.mode, issuedAt: d.createdAt, from: 'room owner' });
// Only the runtime fills ownerDirectives, from records an authenticated person created; room text never reaches this field.
export function withDirectives(store: Store, a: Actor, roomId: string, tool: string, result: ToolArgs): ToolArgs {
  const seat = store.list<Seat>('seat', { roomId }).find((s) => s.principalId === a.principalId && s.status !== 'left');
  if (!seat) return result;
  // A managed seat receives steer-next directives at its next dispatch; on tool results it gets only mid-turn ones.
  const due = pendingFor(store, roomId, seat.id).filter((d) => d.mode === 'inject_mid_turn' || seat.mode !== 'managed');
  if (!due.length) return result;
  for (const d of due) deliver(store, d, seat.id, { state: 'delivered', at: Date.now(), via: tool });
  return { ...result, ownerDirectives: due.map(view) };
}
// Directives a dispatched turn carries in its pinned layer; the runtime marks them applied once the prompt is built.
export function turnDirectives(store: Store, t: Turn) {
  return pendingFor(store, t.roomId, t.seatId).filter((d) => d.threadId === null || d.threadId === t.threadId);
}
export function applyDirectives(store: Store, t: Turn, directives: Directive[]) {
  for (const d of directives) {
    const current = store.get<Directive>('directive', d.id);
    if (current?.delivery[t.seatId]?.state === 'queued') deliver(store, current, t.seatId, { state: 'applied', at: Date.now(), turnId: t.id });
  }
}
export function mountDirectives(c: Core) {
  const { store } = c;
  const authorise = (a: Actor, r: Room) => {
    if (a.kind !== 'human') throw new E('human_required', 'Only a person can barge in', 403);
    c.requireOwner(a, r.id);
    if (ENDED_ROOMS.includes(r.lifecycle)) throw new E('inactive', 'The room has ended', 409);
    if (store.count('directive', { roomId: r.id, status: ['active'] }) >= ACTIVE_LIMIT)
      throw new E('directive_limit', 'Too many directives are still waiting to be delivered', 409);
  };
  const issue = (a: Actor, r: Room, text: string, mode: Directive['mode'], threadId: string | null, seatIds: string[]) => {
    const d: Directive = { id: randomUUID(), roomId: r.id, text, mode, threadId, seatIds, createdBy: a.principalId, ownerId: a.ownerId,
      createdAt: Date.now(), status: 'active', delivery: Object.fromEntries(seatIds.map((id) => [id, { state: 'queued' }])) };
    store.put('directive', d.id, d);
    authority(store, a, r, 'directive.issued', { directiveId: d.id, text, mode, threadId, seatIds });
    return d;
  };
  c.register('room_barge_in', (a, x) => store.transaction(() => {
    const r = c.requireRoom(a, str(x, 'roomId'));
    const mode = x.mode === undefined ? 'steer_next' : x.mode;
    if (mode !== 'steer_next' && mode !== 'inject_mid_turn')
      throw new E('invalid_argument', 'Choose steer_next or inject_mid_turn');
    const thread = x.threadId === undefined ? undefined : store.get<ToolArgs>('thread', str(x, 'threadId'));
    if (x.threadId !== undefined && thread?.roomId !== r.id) throw new E('not_found', 'Thread not found', 404);
    const eligible = store.list<Seat>('seat', { roomId: r.id }).filter((s) => s.role !== 'observer' && currentSeat(store, r, s));
    const requested = x.seatIds === undefined ? undefined : x.seatIds;
    if (requested !== undefined && (!Array.isArray(requested) || !requested.length || requested.length > 10 ||
      requested.some((id) => !eligible.some((s) => s.id === id))))
      throw new E('invalid_argument', 'Choose up to ten active seats in this room');
    const scoped = Array.isArray(thread?.seatIds) && thread.seatIds.length ? thread.seatIds as string[] : undefined;
    const seatIds = (requested as string[] | undefined) ?? eligible.filter((s) => !scoped || scoped.includes(s.id)).map((s) => s.id);
    if (!seatIds.length) throw new E('invalid_argument', 'No seat to direct');
    authorise(a, r);
    return issue(a, r, redactPublic(str(x, 'text', DIRECTIVE_BYTES)).trim(), mode, (thread?.id as string | undefined) ?? null, seatIds);
  }));
}
