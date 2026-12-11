import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity } from '../apps/daemon/src/server.js';
import { hash } from '../apps/daemon/src/bridges.js';
import { CLIENT_SECRETS, writeCredential } from '../apps/cli/src/credentials.js';
import { createStore } from '../packages/store/src/index.js';
import { OLD_STORE_FILE, STORE_FILE } from '../packages/store/src/open.js';
import type { Room, Seat } from '../packages/shared/src/contracts.js';

// Every record kind that stays in the old store. With CARRIED_KINDS these are all the kinds the source writes.
export const LEFT_KINDS = [
  'room', 'seat', 'turn', 'interaction', 'permission', 'grant', 'policy', 'tool_rule', 'round_robin', 'thread', 'thread_summary', 'pin', 'directive',
  'attachment', 'opencode_withdrawal', 'seat_seen', 'seat_skip', 'plan', 'conductor', 'result', 'session_context', 'context_request', 'context_content',
  'task', 'attempt', 'checkpoint', 'manifest', 'verification', 'review', 'candidate', 'repo', 'profile', 'resource', 'command', 'cleanup', 'exported',
  'human_membership', 'owner_consent', 'invitation', 'invitation_intent', 'shared_artefact', 'shared_oauth_request', 'shared_oauth_code',
  'shared_oauth_access', 'shared_oauth_refresh', 'shared_oauth_revoked', 'shared_browser_session', 'remote_connection', 'remote_proposal', 'template',
  'authority_audit', 'result_marks', 'revoked', 'approved_checks',
];
// What old rooms leave in the data folder beside the store.
const LEFTOVERS = [['workspaces', 'attempt-1', 'work.txt'], ['workspaces', 'candidate-candidate-1', 'result.txt'], ['checkpoints', 'attempt-1', 'blobs', 'blob'],
  ['resources', 'resource-1', 'logs', 'check.log'], ['artefacts', 'manifest-1.json'], ['remote', '6d0f6c1e-58a5-4b42-9c5e-0d7a51a4c001.json']];

export const sha = async (file: string) => createHash('sha256').update(await readFile(file)).digest('hex');
export const sideFiles = (file: string) => ['-wal', '-shm'].filter((suffix) => existsSync(file + suffix));
export async function leftovers(dataDir: string) {
  return Object.fromEntries(await Promise.all(LEFTOVERS.map(async (parts) => [parts.join('/'), await sha(join(dataDir, ...parts))] as const)));
}
// Read straight from the file, so the kinds are seen whatever the store interface offers.
export function contents(file: string) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return { kinds: db.prepare('SELECT DISTINCT kind FROM records ORDER BY kind').pluck().all() as string[],
      events: db.prepare('SELECT COUNT(*) FROM events').pluck().get() as number,
      results: db.prepare('SELECT COUNT(*) FROM idempotency').pluck().get() as number };
  } finally { db.close(); }
}
export const agentCall = (url: string, token: string, name: string, args: Record<string, unknown> = {}) =>
  fetch(url + '/agent/commands', { method: 'POST', body: JSON.stringify({ name, args }), headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });

// A data folder as 0.3.2 leaves it. The store is written by the engine itself, under the name 0.3.2 gives it: a room with a seat and
// messages, an agent the owner connected, one he disconnected, a push bridge, his settings, and a record of every kind that is left.
export async function oldInstallation(root: string, client: Record<string, unknown> = {}) {
  const made = join(root, 'made'), dataDir = join(root, 'data'), control = 'fixture-control';
  const runtime = await createRuntime(made, { noScheduler: true }), server = await createServer(runtime, { port: 0, controlToken: control });
  const local = async <T>(path: string, body: unknown) => (await fetch(server.url + path, { method: 'POST', body: JSON.stringify(body),
    headers: { authorization: 'Bearer ' + control, 'content-type': 'application/json' } })).json() as Promise<T>;
  type Issued = { token: string; principalId: string };
  const info = await (async () => {
    const owner = humanIdentity(runtime), store = runtime.core.store;
    const as = <T>(name: string, args: Record<string, unknown>) => runtime.core.dispatch(owner, name, args) as Promise<T>;
    const room = await as<Room>('room_create', { title: 'Old room', objective: 'Stays in the old store' });
    const seat = await as<Seat>('seat_add', { roomId: room.id, product: 'codex', mode: 'managed', name: 'Old worker' });
    await as('room_post', { roomId: room.id, text: 'A message from before 0.5.0' });
    await as('push_bridge_enable', { bridge: 'claude' });
    await as('export_author_update', { name: 'Old Owner', email: 'owner@example.com' });
    await as('preferences_set', { maxReworks: 1 });
    await as('team_save', { name: 'Usual team', seats: [{ product: 'codex', lead: true }, { product: 'claude' }] });
    const codex = await local<Issued>('/local/credentials', { product: 'codex' }), cursor = await local<Issued>('/local/credentials', { product: 'cursor' });
    await local('/local/revoke', { principalId: cursor.principalId });
    const turnToken = 'fixture-turn-token', remoteToken = 'fixture-remote-token';
    store.put('bridge', hash(turnToken), { kind: 'agent', principalId: seat.principalId, ownerId: owner.ownerId, scope: { roomId: room.id, seatId: seat.id, turnId: 'turn-1' } });
    store.put('bridge', hash(remoteToken), { kind: 'agent', principalId: 'remote-principal', ownerId: owner.ownerId, product: 'codex', remoteConnectionId: 'remote_connection-1' });
    await mkdir(dataDir, { recursive: true });
    for (const parts of LEFTOVERS) {
      await mkdir(dirname(join(dataDir, ...parts)), { recursive: true });
      await writeFile(join(dataDir, ...parts), 'left by an old room: ' + parts.join('/'));
    }
    const clientFile = join(dataDir, 'clients', 'codex.json');
    await writeCredential(clientFile, { ...codex, ...client }, CLIENT_SECRETS);
    return { dataDir, oldStore: join(dataDir, OLD_STORE_FILE), store: join(dataDir, STORE_FILE), owner, room, seat, codex, cursor, turnToken, remoteToken, clientFile };
  })().finally(async () => {
    await server.close();
    await runtime.stop();
  });
  // Written once the runtime has stopped, which would otherwise tidy some of these away.
  const store = createStore(join(made, STORE_FILE));
  for (const kind of LEFT_KINDS.filter((k) => k !== 'room'))
    store.put(kind, kind + '-1', { id: kind + '-1', roomId: info.room.id, seatId: info.seat.id, ownerId: info.owner.ownerId, status: 'retained' });
  store.idempotent(info.owner.principalId, 'room_post', 'old-key', { text: 'once' }, () => ({ stored: true }));
  store.close();
  await rename(join(made, STORE_FILE), info.oldStore);
  return info;
}
