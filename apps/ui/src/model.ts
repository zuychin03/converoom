import { isRecord, list, objects, string, type RecordData, type Snapshot } from './api.js';
import { ENDED_ROOMS, type RoomLifecycle } from '../../../packages/shared/src/contracts.js';

export type Kind = 'live' | 'needs' | 'ok' | 'warn' | 'fail' | 'idle' | 'paused' | 'closed';

export const num = (record: RecordData, key: string) =>
  typeof record[key] === 'number' ? (record[key] as number) : undefined;
export const data = (record: RecordData): RecordData =>
  isRecord(record.data) ? record.data : {};
export const roomEnded = (room: RecordData) => ENDED_ROOMS.includes(string(room, 'lifecycle') as RoomLifecycle);
export const shortId = (id: string, length = 4) =>
  id.replace(/-/g, '').slice(0, length).toUpperCase();

export function fmtBytes(bytes: number) {
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes, unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return unit < 0 ? `${bytes} bytes` : `${value.toFixed(1)} ${units[unit]}`;
}
export const fmtClock = (at: number) =>
  new Date(at).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit' });

// FNV-1a keeps a seat's code stable across sessions without storing it.
export function seatCode(id: string): number[] {
  let hash = 2166136261;
  for (const char of id) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return [0, 1, 2, 3].map((i) => ((hash >>> (i * 5)) & 3) + 1);
}

// A turn that is waiting to start, starting, running or being stopped.
export const OPEN_TURN = ['queued', 'dispatching', 'running', 'cancelling'];

export const roomEvents = (state: Snapshot, roomId: string) =>
  state.events
    .filter((event) => event.roomId === roomId)
    .sort((a, b) => (num(a, 'seq') ?? 0) - (num(b, 'seq') ?? 0));

// The server sends one page of the selected room's events; pages loaded earlier go before it. Once new events move that
// page past them they would leave a gap, so they are dropped until loaded again.
export function withEarlier(state: Snapshot, earlier?: { roomId: string; events: RecordData[] }): Snapshot {
  const first = earlier ? num(roomEvents(state, earlier.roomId)[0] ?? {}, 'seq') : undefined;
  if (!earlier || first === undefined) return state;
  const kept = earlier.events.filter((event) => (num(event, 'seq') ?? 0) < first);
  if (!kept.length || Math.max(...kept.map((event) => num(event, 'seq') ?? 0)) < first - 1) return state;
  return { ...state, events: [...kept, ...state.events] };
}

export const roomSeats = (state: Snapshot, roomId: string) =>
  state.seats.filter((seat) => seat.roomId === roomId && seat.status !== 'left');

export const pendingPermissions = (state: Snapshot, now: number, roomId?: string) =>
  state.permissions.filter(
    (p) =>
      p.status === 'pending' &&
      (num(p, 'expiresAt') ?? 0) > now &&
      (!roomId || p.roomId === roomId),
  );

// An agent's own tool waits only until the request expires, so its card says what happens then.
export const agentWaitEnds = (permission: RecordData) => {
  const expires = num(permission, 'expiresAt');
  return permission.action === 'vendor_tool' ? expires : undefined;
};
export const discoveredModels = (discovery: RecordData | null, product: string) =>
  list(objects(discovery ?? {}, 'harnesses').find((h) => h.product === product) ?? {}, 'models').map(String);
