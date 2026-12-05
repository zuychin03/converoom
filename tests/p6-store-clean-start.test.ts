import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, redact, snapshot } from '../apps/daemon/src/server.js';
import { main } from '../apps/cli/src/index.js';
import { readCredential } from '../apps/cli/src/credentials.js';
import { cleanStartLines, storeStatus } from '../apps/cli/src/lifecycle.js';
import { VERSION } from '../apps/cli/src/support.js';
import { createStore } from '../packages/store/src/index.js';
import { CARRIED_KINDS, OLD_STORE_FILE, STORE_FILE, openStore, snapshotDatabase, startClean } from '../packages/store/src/open.js';
import type { Actor, Room } from '../packages/shared/src/contracts.js';
import { LEFT_KINDS, agentCall, contents, leftovers, oldInstallation, sha, sideFiles } from './p6-store-fixture.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function folder() {
  const root = await mkdtemp(join(tmpdir(), 'cvr-p6-'));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return root;
}
async function start(dataDir: string) {
  const runtime = await createRuntime(dataDir, { noScheduler: true });
  const server = await createServer(runtime, { port: 0, controlToken: 'control', pairingCode: 'pair' });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await server.close(); await runtime.stop(); } };
  cleanup.push(stop);
  return { runtime, server, stop, store: runtime.core.store };
}
const staging = async (dataDir: string) => (await readdir(dataDir)).filter((name) => name.startsWith('.store-start-'));

it('starts 0.5.0 with no rooms on an old store, keeps the owner and the connected agent, and leaves the old store byte for byte', async () => {
  const f = await oldInstallation(await folder());
  const before = { hash: await sha(f.oldStore), modified: statSync(f.oldStore).mtimeMs, files: await leftovers(f.dataDir) };
  expect(contents(f.oldStore).kinds).toEqual([...new Set([...CARRIED_KINDS, ...LEFT_KINDS])].sort());
  // That look opened the old store through SQLite, which is what leaves side files; they are this test's own.
  expect(sideFiles(f.oldStore)).toEqual(['-wal', '-shm']);
  for (const suffix of sideFiles(f.oldStore)) await rm(f.oldStore + suffix);

  const { runtime, server, store } = await start(f.dataDir);
  expect([await sha(f.oldStore), statSync(f.oldStore).mtimeMs, sideFiles(f.oldStore), await staging(f.dataDir)]).toEqual([before.hash, before.modified, [], []]);
  // Beside what is carried, the store holds only what this start wrote itself: its audit records and an empty expiry mark.
  expect(contents(f.store)).toEqual({ kinds: ['authority_audit', 'result_marks', ...CARRIED_KINDS].sort(), events: 0, results: 0 });
  expect(store.list('result_marks')).toEqual([{ marks: [] }]);
  expect(store.list<{ type: string }>('authority_audit').map((r) => r.type).sort()).toEqual(['pairing.code_issued', 'store.started_clean']);
  expect(humanIdentity(runtime)).toEqual(f.owner);
  expect(store.list<Actor>('bridge').map((b) => b.principalId)).toEqual([f.codex.principalId]);
  expect(store.list('room')).toEqual([]);

  const state = snapshot(runtime, undefined, f.owner.ownerId);
  for (const key of ['rooms', 'profiles', 'repos', 'resources', 'remoteConnections', 'remoteProposals', 'contextRequests', 'seats', 'turns', 'attempts', 'tasks',
    'permissions', 'candidates', 'plans', 'conductors', 'results', 'events', 'invitations', 'sharedArtefacts']) expect([key, state[key]]).toEqual([key, []]);
  expect(state).not.toHaveProperty('templates');
  expect(state).toMatchObject({ pushBridges: [{ id: 'claude', enabled: true }], settings: [{ id: 'export_author', name: 'Old Owner', email: 'owner@example.com' }],
    preferences: [{ ownerId: f.owner.ownerId, maxReworks: 1 }], teams: [{ name: 'Usual team', seats: [{ product: 'codex', lead: true }, { product: 'claude' }] }] });
  expect(await runtime.core.dispatch(f.owner, 'interrupted_command_list', {})).toEqual([]);
  expect(store.list<{ type: string; actorId: string; data: unknown }>('authority_audit').filter((r) => r.type === 'store.started_clean')).toEqual([expect.objectContaining({
    actorId: f.owner.principalId, data: expect.objectContaining({ from: OLD_STORE_FILE, roomsLeft: 1,
      carried: { identity: 1, bridge: 1, push_bridge: 1, setting: 1, preference: 1, team: 1 } }) })]);

  // The saved credential is the one the product's MCP process reads; it reaches the new store over the real HTTP path.
  const { token } = await readCredential<{ token: string }>(f.clientFile);
  expect(token).toBe(f.codex.token);
  expect(await (await agentCall(server.url, token, 'room_list')).json()).toMatchObject({ result: [] });
  // The carried connection opens a room from its chat. Nothing starts: this runtime has no scheduler.
  const made = await agentCall(server.url, token, 'room_open', { goal: 'First room on 0.5.0', team: [{ product: 'claude' }], clientKey: 'p6-first-room' });
  expect(made.status).toBe(200);
  expect(await (await agentCall(server.url, token, 'room_list')).json()).toMatchObject({ result: [{ title: 'First room on 0.5.0' }] });
  for (const dead of [f.cursor.token, f.turnToken, f.remoteToken]) expect((await agentCall(server.url, dead, 'room_list')).status).toBe(401);
  const status = await fetch(server.url + '/local/credentials/status', { method: 'POST', body: JSON.stringify({ principalId: f.codex.principalId }),
    headers: { authorization: 'Bearer control', 'content-type': 'application/json' } });
  expect(await status.json()).toEqual({ active: true });

  // Folders of old rooms are not in this store, so cleanup lists them as unknown and removes none.
  const preview = await runtime.core.dispatch(f.owner, 'workspace_cleanup_preview', {}) as
    { code: string; entries: { name: string; kind: string; removable: boolean }[]; removable: { count: number } };
  expect(preview.entries.map((e) => [e.name, e.kind, e.removable])).toEqual([['attempt-1', 'unknown', false], ['candidate-candidate-1', 'unknown', false]]);
  expect(preview.removable.count).toBe(0);
  await expect(runtime.core.dispatch(f.owner, 'workspace_cleanup', { preview: preview.code, confirm: true })).rejects.toMatchObject({ code: 'cleanup_refused' });
  expect(await leftovers(f.dataDir)).toEqual(before.files);
  expect(await sha(f.oldStore)).toBe(before.hash);
}, 120000);

it('copies nothing on a second start, whatever changed in either store since the first', async () => {
  const f = await oldInstallation(await folder());
  const first = await start(f.dataDir);
  const room = await first.runtime.core.dispatch(f.owner, 'room_create', { title: 'Made on 0.5.0', objective: 'Stays after a restart' }) as Room;
  await first.runtime.core.dispatch(f.owner, 'push_bridge_disable', { bridge: 'claude' });
  await fetch(first.server.url + '/local/revoke', { method: 'POST', body: JSON.stringify({ principalId: f.codex.principalId }),
    headers: { authorization: 'Bearer control', 'content-type': 'application/json' } });
  await first.stop();
  // As after a rollback: 0.3.2 ran on its own store again.
  const old = createStore(f.oldStore);
  old.put('bridge', 'connected-after-rollback', { kind: 'agent', principalId: 'later-principal', ownerId: f.owner.ownerId, product: 'kiro' });
  old.put('team', 'later-team', { id: 'later-team', ownerId: f.owner.ownerId, name: 'Saved under 0.3.2', seats: [], createdAt: 1 });
  old.close();
  const before = await sha(f.oldStore);

  expect(startClean(f.dataDir)).toBeUndefined();
  const second = await start(f.dataDir);
  expect(second.store.list<Room>('room').map((r) => r.id)).toEqual([room.id]);
  expect(second.store.get('push_bridge', 'claude')).toMatchObject({ enabled: false });
  expect(second.store.get('revoked', f.codex.principalId)).toBe(true);
  expect((await agentCall(second.server.url, f.codex.token, 'room_list')).status).toBe(401);
  expect(second.store.list<Actor>('bridge').map((b) => b.principalId)).toEqual([f.codex.principalId]);
  expect(second.store.list<{ name: string }>('team').map((t) => t.name)).toEqual(['Usual team']);
  expect(second.store.list<{ type: string }>('authority_audit').filter((r) => r.type === 'store.started_clean')).toHaveLength(1);
  expect([await sha(f.oldStore), sideFiles(f.oldStore)]).toEqual([before, []]);
  expect(storeStatus(f.dataDir)).toEqual({ file: f.store, earlierRooms: expect.stringContaining(f.oldStore) });
}, 120000);

it('tells the paired browser the file name of the old store and the rooms left in it, from what the first start recorded, and nothing where there is none', async () => {
  const root = await folder(), f = await oldInstallation(root), before = await sha(f.oldStore);
  // What the browser gets from /api/state after pairing, on a start of its own.
  const about = async (dataDir: string) => {
    const { server, stop } = await start(dataDir), headers = { host: new URL(server.url).host, origin: server.url };
    const pair = await server.app.inject({ method: 'POST', url: '/api/pair', headers, payload: { code: 'pair' } });
    const state = (await server.app.inject({ method: 'GET', url: '/api/state', headers: { ...headers, cookie: String(pair.headers['set-cookie']).split(';')[0] } })).json();
    await stop();
    return state.about as Record<string, unknown>;
  };
  const plain = { version: VERSION, dataDir: resolve(f.dataDir), shared: null }, shown = await about(f.dataDir);
  expect(shown).toEqual({ ...plain, earlier: { file: OLD_STORE_FILE, rooms: 1 } });
  expect(redact(shown)).toEqual(shown);
  // Answering did not open the old store.
  expect([await sha(f.oldStore), sideFiles(f.oldStore)]).toEqual([before, []]);
  // The number is the one recorded at the first start: a room that 0.3.2 adds after a rollback is not counted.
  const old = createStore(f.oldStore);
  old.put('room', 'made-after-rollback', { id: 'made-after-rollback', seq: 0 });
  old.close();
  expect((await about(f.dataDir)).earlier).toEqual({ file: OLD_STORE_FILE, rooms: 1 });
  await rename(f.oldStore, join(root, 'moved-away.sqlite'));
  for (const dataDir of [f.dataDir, join(root, 'fresh')]) {
    const none = await about(dataDir);
    expect(none).toEqual({ ...plain, dataDir: resolve(dataDir) });
    expect(none).not.toHaveProperty('earlier');
  }
}, 120000);

it('starts a fresh installation on the new store alone', async () => {
  const dataDir = join(await folder(), 'data');
  const { runtime, store } = await start(dataDir);
  const owner = humanIdentity(runtime);
  await runtime.core.dispatch(owner, 'room_create', { title: 'First room', objective: 'A fresh installation' });
  expect((await readdir(dataDir)).filter((name) => name.includes('.sqlite') && !name.startsWith(STORE_FILE))).toEqual([]);
  expect(existsSync(join(dataDir, STORE_FILE))).toBe(true);
  expect(store.list<{ type: string }>('authority_audit').filter((r) => r.type === 'store.started_clean')).toEqual([]);
  expect(startClean(dataDir)).toBeUndefined();
  expect(storeStatus(dataDir)).toEqual({ file: join(dataDir, STORE_FILE) });
});

it('reads changes that a crash left in the old store\'s WAL from a copy, and leaves the store and its WAL as they were', async () => {
  const root = await folder(), dataDir = join(root, 'data'), source = join(root, 'source.sqlite'), oldStore = join(dataDir, OLD_STORE_FILE);
  await mkdir(dataDir);
  const made = createStore(source);
  made.put('identity', 'human', { kind: 'human', principalId: 'owner', ownerId: 'owner' });
  made.put('bridge', 'checkpointed', { kind: 'agent', principalId: 'first', ownerId: 'owner', product: 'codex' });
  made.put('room', 'r', { id: 'r', seq: 0 });
  made.close();
  // A runtime that is killed leaves its last commits in the WAL: the files are copied while a writer still holds them.
  const writer = new Database(source);
  writer.pragma('wal_autocheckpoint = 0');
  writer.prepare('INSERT INTO records(kind,id,json) VALUES(?,?,?)').run('bridge', 'in-wal', JSON.stringify({ kind: 'agent', principalId: 'second', ownerId: 'owner', product: 'cursor' }));
  await copyFile(source, oldStore);
  await copyFile(source + '-wal', oldStore + '-wal');
  writer.close();
  const before = [await sha(oldStore), await sha(oldStore + '-wal')];
  expect(statSync(oldStore + '-wal').size).toBeGreaterThan(0);

  const clean = startClean(dataDir);
  expect(clean).toEqual({ rooms: 1, identity: true, agents: 2, carried: { identity: 1, bridge: 2 } });
  expect(cleanStartLines(dataDir, clean!)).toEqual([`Converoom ${VERSION} starts with no rooms. Carried over: your identity as owner, 2 agent connections.`,
    `Earlier rooms (1) and their history stay unchanged in ${oldStore}, which only a version before 0.5.0 reads.`]);
  expect([await sha(oldStore), await sha(oldStore + '-wal'), existsSync(oldStore + '-shm'), await staging(dataDir)]).toEqual([...before, false, []]);
  const store = openStore(dataDir);
  try { expect(store.list<Actor>('bridge').map((b) => b.principalId)).toEqual(['first', 'second']); } finally { store.close(); }

  // The upgrade's backup is made the same way: one file holding the WAL's changes, with the original untouched.
  const backup = join(root, 'backup.sqlite');
  snapshotDatabase(oldStore, backup);
  expect([sideFiles(backup), await sha(oldStore), await sha(oldStore + '-wal'), existsSync(oldStore + '-shm')]).toEqual([[], ...before, false]);
  const copy = createStore(backup);
  try { expect(copy.list('bridge')).toHaveLength(2); } finally { copy.close(); }
});

it('refuses to start beside an old store it cannot read, changing nothing and saying what to do', async () => {
  const root = await folder(), dataDir = join(root, 'data'), oldStore = join(dataDir, OLD_STORE_FILE);
  await mkdir(dataDir);
  await writeFile(oldStore, 'not a database, but the owner\'s file all the same');
  await expect(createRuntime(dataDir, { noScheduler: true })).rejects.toMatchObject({ code: 'old_store',
    message: expect.stringMatching(/could not be read[\s\S]*Nothing was changed[\s\S]*move it out of the data folder[\s\S]*converoom connect/) });
  expect(await readFile(oldStore, 'utf8')).toBe('not a database, but the owner\'s file all the same');
  expect(await readdir(dataDir)).toEqual([OLD_STORE_FILE]);

  await rm(oldStore);
  createStore(oldStore).close();
  const later = new Database(oldStore);
  later.pragma('user_version = 3');
  later.close();
  const before = await sha(oldStore);
  expect(() => startClean(dataDir)).toThrow(/schema 3/);
  expect([await sha(oldStore), await readdir(dataDir)]).toEqual([before, [OLD_STORE_FILE]]);
});

it('restores exported history into this version\'s store, and only into a folder that holds neither store', async () => {
  const root = await folder(), source = await start(join(root, 'source')), owner = humanIdentity(source.runtime);
  const room = await source.runtime.core.dispatch(owner, 'room_create', { title: 'Exported', objective: 'Read again later' }) as Room;
  const input = join(root, 'export.json'), target = join(root, 'target'), holding = join(root, 'holding');
  await writeFile(input, JSON.stringify(await source.runtime.core.dispatch(owner, 'room_export', { roomId: room.id })));
  await source.stop();
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['restore', '--input', input, '--data-dir', target]);
    expect(await readdir(target)).toEqual([STORE_FILE]);
    const restored = await start(target);
    expect(restored.store.get<Room>('room', room.id)).toMatchObject({ title: 'Exported', lifecycle: 'archived' });
    await restored.stop();
    await expect(main(['restore', '--input', input, '--data-dir', target])).rejects.toThrow(/empty data directory/);
    await mkdir(holding);
    createStore(join(holding, OLD_STORE_FILE)).close();
    await expect(main(['restore', '--input', input, '--data-dir', holding])).rejects.toThrow(/empty data directory/);
    expect(await readdir(holding)).toEqual([OLD_STORE_FILE]);
  } finally { log.mockRestore(); }
}, 60000);

it('decides for every record kind the source writes whether it is carried or left', async () => {
  const written = new Set<string>();
  for (const dir of ['apps/cli/src', 'apps/daemon/src', 'packages/adapters/src', 'packages/core/src', 'packages/mcp/src', 'packages/remote/src',
    'packages/store/src', 'packages/workspace/src'])
    for (const name of (await readdir(dir)).filter((n) => n.endsWith('.ts')))
      for (const match of (await readFile(join(dir, name), 'utf8')).matchAll(/\.put(?:<[^>()]*>)?\(\s*'([a-z_]+)'/g)) written.add(match[1]!);
  expect(written.size).toBeGreaterThan(50);
  expect([...written].filter((kind) => !CARRIED_KINDS.includes(kind) && !LEFT_KINDS.includes(kind))).toEqual([]);
  expect(CARRIED_KINDS.filter((kind) => LEFT_KINDS.includes(kind))).toEqual([]);
});
