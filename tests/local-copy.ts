import { randomUUID } from 'node:crypto';
import type { Room, Store } from '../packages/shared/src/contracts.js';

// The owner is asked before a turn of his own agent starts in one kind of room only: the local copy of a room someone else shared,
// while he has given that room no standing consent. This marks a room the way the participant client marks that copy, with no
// connection behind it, so a test of an approval that waits has one to wait for.
export function asLocalCopy(store: Store, room: { id?: unknown }): Room {
  const id = String(room.id);
  store.put('room', id, { ...store.get<Room>('room', id)!, remoteConnectionId: randomUUID() });
  return store.get<Room>('room', id)!;
}
