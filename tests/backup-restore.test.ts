import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createRuntime, type RuntimeOptions } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity } from '../apps/daemon/src/server.js';
import { main } from '../apps/cli/src/index.js';
import { upgrade } from '../apps/cli/src/lifecycle.js';
import { RESTORE_RULES, restore } from '../apps/cli/src/restore.js';
import { VERSION } from '../apps/cli/src/support.js';
import { SharedOAuth } from '../packages/mcp/src/shared-auth.js';
import { exportTranscript, type RoomExport } from '../packages/core/src/transcript.js';
import { createStore } from '../packages/store/src/index.js';
import { CARRIED_KINDS, OLD_STORE_FILE, STORE_FILE } from '../packages/store/src/open.js';
import type { Actor, Room, Seat, ToolArgs, Turn } from '../packages/shared/src/contracts.js';
import { client, installationInUse, member, origin, readJson, tree } from './backup-fixture.js';
import { LEFT_KINDS, agentCall, contents, sha } from './p6-store-fixture.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function folder() {
  const root = await mkdtemp(join(tmpdir(), 'cvr-restore-'));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return root;
}
async function start(dataDir: string, options: RuntimeOptions = { noScheduler: true }) {
  const runtime = await createRuntime(dataDir, options), server = await createServer(runtime, { port: 0, controlToken: 'control' });
  let stopped = false;
  const stop = async () => { if (!stopped) { stopped = true; await server.close(); await runtime.stop(); } };
  cleanup.push(stop);
  return { runtime, server, stop, store: runtime.core.store };
}
// A small store and one file beside it, for the rules that do not depend on what the rooms hold.
async function small(root: string, name = 'source') {
  const dataDir = join(root, name), app = await start(dataDir), owner = humanIdentity(app.runtime);
  const room = await app.runtime.core.dispatch(owner, 'room_create', { title: 'Kept room', objective: 'Come back' }) as Room;
  await mkdir(join(dataDir, 'artefacts'), { recursive: true });
  await writeFile(join(dataDir, 'artefacts', 'manifest-1.json'), 'the attached file');
  const backup = (await app.runtime.core.dispatch(owner, 'backup_request', {}) as { path: string }).path;
  await app.stop();
  return { dataDir, backup, room, owner };
}
// A backup as 0.5.0 to 0.7.2 made it, with no digests, version or schema.
const asVersion1 = (dir: string, value: ToolArgs = {}) => writeFile(join(dir, 'backup.json'), JSON.stringify({ schemaVersion: 1, kind: 'private local backup',
  executionRestore: 'inspection only; no credential/session reactivation', ...value }));
const staged = async (dataDir: string) => (existsSync(dataDir) ? await readdir(dataDir) : []).filter((name) => name.startsWith('.restore-') || name === 'runtime.lock');
const rooms = (dataDir: string) => {
  const store = createStore(join(dataDir, STORE_FILE));
  try { return store.list<Room>('room').map((r) => r.title); } finally { store.close(); }
};

it('writes the version, the time, the schema and a digest of each file into a backup, in the backups folder unless told otherwise', async () => {
  const root = await folder(), before = Date.now(), s = await small(root);
  expect(s.backup.startsWith(join(s.dataDir, 'backups', 'backup-'))).toBe(true);
  const info = await readJson<{ createdAt: number }>(join(s.backup, 'backup.json'));
  expect(info).toEqual({ schemaVersion: 2, kind: 'private local backup', version: VERSION, createdAt: expect.any(Number), storeSchema: 2, files: [
    { path: 'artefacts/manifest-1.json', bytes: 17, sha256: await sha(join(s.backup, 'artefacts', 'manifest-1.json')) },
    { path: STORE_FILE, bytes: (await readFile(join(s.backup, STORE_FILE))).length, sha256: await sha(join(s.backup, STORE_FILE)) }] });
  expect(info.createdAt).toBeGreaterThanOrEqual(before);
  expect((await readdir(s.backup)).sort()).toEqual(['artefacts', 'backup.json', STORE_FILE]);
  const app = await start(s.dataDir), chosen = join(root, 'elsewhere');
  await expect(app.runtime.core.dispatch(s.owner, 'backup_request', { path: chosen })).resolves.toMatchObject({ path: chosen });
  await expect(app.runtime.core.dispatch(s.owner, 'backup_request', { path: chosen })).rejects.toThrow(/already exists/);
});

it('names what a restore does with every record kind the source writes', async () => {
  const written = new Set<string>();
  for (const dir of ['apps/cli/src', 'apps/daemon/src', 'packages/adapters/src', 'packages/core/src', 'packages/mcp/src', 'packages/remote/src',
    'packages/store/src', 'packages/workspace/src'])
    for (const name of (await readdir(dir)).filter((n) => n.endsWith('.ts')))
      for (const match of (await readFile(join(dir, name), 'utf8')).matchAll(/\.put(?:<[^>()]*>)?\(\s*'([a-z_]+)'/g)) written.add(match[1]!);
  expect(written.size).toBeGreaterThan(50);
  expect([...written].filter((kind) => !(kind in RESTORE_RULES))).toEqual([]);
  expect(Object.keys(RESTORE_RULES).sort()).toEqual([...CARRIED_KINDS, ...LEFT_KINDS].sort());
  const dropped = Object.keys(RESTORE_RULES).filter((kind) => RESTORE_RULES[kind] === 'drop');
  // What gives an agent or a person access, or approves something without the owner.
  expect(dropped).toEqual(expect.arrayContaining(['bridge', 'push_bridge', 'grant', 'tool_rule', 'approved_checks', 'human_membership', 'owner_consent', 'invitation',
    'remote_connection', 'remote_proposal', 'shared_oauth_access', 'shared_oauth_refresh', 'shared_oauth_code', 'shared_browser_session']));
  expect(RESTORE_RULES.revoked).toBe('restore');
});

it('restores an installation in use: rooms and settings come back, unfinished rooms come back closed, and no access or standing approval does', async () => {
  const root = await folder(), source = join(root, 'source'), target = join(root, 'target'), f = await installationInUse(source);
  cleanup.push(f.stop);
  const digests = { done: await f.exported(f.done.id), going: await f.exported(f.going.id) };
  const seq = Object.fromEntries(f.store.list<Room>('room').map((r) => [r.id, r.seq]));
  const { path } = await f.as<{ path: string }>('backup_request', { path: join(root, 'saved') });
  // Both lose their access after the backup was made. The backup still holds it.
  await f.as('membership_revoke', { roomId: f.shared.id, memberId: f.joined.id, expectedGeneration: f.joined.generation });
  await fetch(f.server.url + '/local/revoke', { method: 'POST', body: JSON.stringify({ principalId: f.codex.principalId }), headers: { authorization: 'Bearer control', 'content-type': 'application/json' } });
  await f.stop();
  const inBackup = createStore(join(path, STORE_FILE));
  try { expect([inBackup.count('bridge'), inBackup.list<{ status: string }>('human_membership').map((m) => m.status)]).toEqual([3, ['active', 'active']]); } finally { inBackup.close(); }

  const text = (await restore(path, target, false)).join('\n');
  expect((await readdir(target)).sort()).toEqual(['artefacts', STORE_FILE]);
  expect(await tree(join(target, 'artefacts'))).toEqual(await tree(join(source, 'artefacts')));
  const kinds = contents(join(target, STORE_FILE));
  expect(kinds.kinds.filter((kind) => RESTORE_RULES[kind] === 'drop')).toEqual([]);
  expect(kinds.kinds).toEqual(expect.arrayContaining(['identity', 'preference', 'team', 'setting', 'room', 'seat', 'turn', 'plan', 'result', 'conductor', 'repo', 'manifest', 'revoked']));
  expect(kinds.results).toBe(0);
  for (const suffix of ['-wal', '-shm']) await rm(join(target, STORE_FILE + suffix), { force: true });

  // The scheduler runs as it does in use, so anything a restored room could still start would start here. Without the stand-in that is
  // the agent installed on this computer.
  const agents: string[] = [], startSession = async (product: string) => { agents.push(product); throw new Error('No agent runs here'); };
  const app = await start(target, { tickMs: 20, startSession }), { store } = app, core = app.runtime.core;
  await new Promise((r) => setTimeout(r, 400));
  expect(agents).toEqual([]);
  const room = (id: string) => store.get<Room>('room', id)!, exported = async (id: string) => (await core.dispatch(f.owner, 'room_export', { roomId: id }) as { digest: string }).digest;
  expect(humanIdentity(app.runtime)).toEqual(f.owner);
  expect(store.list('preference')).toMatchObject([{ maxReworks: 1 }]);
  expect(store.list('team')).toMatchObject([{ name: 'Usual team' }]);
  expect(store.get('setting', 'export_author')).toMatchObject({ name: 'The Owner', email: 'owner@example.com' });
  expect(store.list('setting').length).toBe(2);
  expect(store.get('setting', 'last_backup')).toEqual({ id: 'last_backup', path, at: expect.any(Number) });

  // The finished room is as it was, and its owner can still ask it for changes.
  expect(room(f.done.id)).toMatchObject({ lifecycle: 'active', seq: seq[f.done.id] });
  expect(await exported(f.done.id)).toBe(digests.done);
  expect(store.list<Seat>('seat', { roomId: f.done.id }).map((s) => s.consent)).toEqual([true, true]);
  await core.dispatch(f.owner, 'result_request_changes', { roomId: f.done.id, comment: 'Say why' });
  expect(store.get('conductor', f.done.id)).toMatchObject({ stage: 'plan' });
  await expect.poll(() => agents[0]).toBe('codex');

  // The two that were still going are closed, say why, and nothing in them waits or runs.
  for (const id of [f.going.id, f.waiting.id]) {
    const events = store.events(id, seq[id]!, 100);
    expect(room(id)).toMatchObject({ lifecycle: 'cancelled' });
    expect(events.at(-1)).toMatchObject({ type: 'room.lifecycle', actorId: 'runtime', data: { lifecycle: 'cancelled', previous: 'active', reason: expect.stringMatching(/restored from a backup.*working copies are not in a backup/i) } });
    expect(store.list<Seat>('seat', { roomId: id }).every((s) => !s.consent && s.status !== 'busy')).toBe(true);
    expect(store.count('turn', { roomId: id, status: ['queued', 'dispatching', 'running', 'cancelling'] })).toBe(0);
  }
  expect(await exported(f.going.id)).not.toBe(digests.going);
  expect(store.list<Turn>('turn', { roomId: f.going.id }).map((t) => [t.status, t.error])).toEqual([['cancelled', expect.stringMatching(/backup was made/)], ['cancelled', expect.stringMatching(/backup was made/)]]);
  expect(store.events(f.going.id, seq[f.going.id]!, 100).at(-1)!.data.handoff).toMatchObject({ stoppedTurnIds: [`turn-running-${f.going.id}`, `turn-queued-${f.going.id}`],
    attempts: expect.arrayContaining([expect.objectContaining({ id: 'attempt-1', status: 'running' })]) });
  expect(store.list<{ status: string }>('permission', { roomId: f.going.id }).map((p) => p.status)).toEqual(['cancelled']);
  expect(store.get('plan', 'plan-' + f.waiting.id)).toMatchObject({ status: 'proposed' });
  expect(store.list<{ id: string; status: string }>('attempt').map((a) => [a.id, a.status])).toEqual([['attempt-1', 'released'], ['attempt-2', 'submitted'], ['attempt-3', 'released'], ['attempt-4', 'released']]);
  expect(store.get('round_robin', 'robin-1')).toMatchObject({ status: 'stopped' });
  expect(store.get<{ expiresAt: number }>('profile', 'profile-1')!.expiresAt).toBeLessThanOrEqual(Date.now());
  expect(store.get('context_request', 'context-1')).toMatchObject({ status: 'expired' });
  expect(store.list<{ id: string }>('context_content').map((c) => c.id)).toEqual(['context:context-0']);
  expect(exportTranscript(await core.dispatch(f.owner, 'room_export', { roomId: f.waiting.id }) as RoomExport)).toMatch(/Reason: Restored from a backup/);

  // Content files are read from the new data folder, and the project's own folder is where it was.
  const at = (name: string) => join(target, 'artefacts', name);
  expect(store.get('repo', 'repo-1')).toMatchObject({ foundationPath: at('foundation-repo-1.json'), path: join(source, '..', 'workspaces', 'importer') });
  expect(store.get('manifest', 'manifest-1')).toMatchObject({ dataPath: at('manifest-1.json') });
  expect(store.get('attempt', 'attempt-2')).toMatchObject({ basePath: at('base-attempt-1.json'), path: join(target, 'workspaces', 'attempt-2') });
  expect(store.get('candidate', 'candidate-1')).toMatchObject({ path: join(target, 'workspaces', 'candidate-candidate-1'), exports: [{ briefPath: at('brief-export-1.md') }] });
  expect(store.get('verification', 'verification-1')).toMatchObject({ workspace: join(target, 'workspaces', 'verify-verification-1') });

  // A folder left by the store that was replaced is never taken for one that can be deleted.
  await mkdir(join(target, 'workspaces', 'attempt-1'), { recursive: true });
  await writeFile(join(target, 'workspaces', 'attempt-1', 'unsaved.ts'), 'work');
  const preview = await core.dispatch(f.owner, 'workspace_cleanup_preview', {}) as { entries: { name: string; removable: boolean }[] };
  expect(preview.entries.map((e) => [e.name, e.removable])).toEqual([['attempt-1', false]]);

  // No agent credential works, whether it was in force, revoked or a turn's own.
  for (const token of [f.codex.token, f.cursor.token, 'turn-token']) expect([token.slice(0, 4), (await agentCall(app.server.url, token, 'room_list')).status]).toEqual([token.slice(0, 4), 401]);
  // The removed person is out of the room, their agent has left it, and neither their sign-in nor an unused invitation opens it.
  expect(room(f.shared.id)).toMatchObject({ lifecycle: 'active' });
  await expect(core.dispatch(member, 'room_get', { roomId: f.shared.id })).rejects.toThrow();
  expect(await core.dispatch(member, 'room_list', {})).toEqual([]);
  expect(store.get('seat', f.guest.id)).toMatchObject({ status: 'left', consent: false });
  const auth = new SharedOAuth(core, origin, [client]);
  await expect(auth.verifyAccessToken(f.tokens.access_token)).rejects.toThrow();
  await expect(auth.exchangeRefreshToken(client, f.tokens.refresh_token!, undefined, new URL(origin + '/mcp'))).rejects.toThrow();
  const stranger: Actor = { kind: 'human', ownerId: 'owner-c', principalId: 'human-c' };
  await expect(core.dispatch(stranger, 'membership_redeem', { roomId: f.shared.id, code: f.unused.code })).rejects.toThrow();
  expect(store.events(f.shared.id, 0, 100).filter((e) => e.type.startsWith('membership.')).map((e) => e.type)).toContain('membership.confirmed');
  // The local side of someone else's room has no connection to run on.
  expect(room(f.mirrored)).toMatchObject({ lifecycle: 'cancelled' });
  expect(store.events(f.mirrored, seq[f.mirrored]!, 10).at(-1)!.data.reason).toMatch(/connection to the other person's room/);

  expect(store.list<{ type: string; actorId: string; data: ToolArgs }>('authority_audit').filter((r) => r.type === 'store.restored')).toEqual([expect.objectContaining({ actorId: f.owner.principalId,
    data: expect.objectContaining({ from: 'saved', kind: 'private local backup', version: VERSION, storeDigest: await sha(join(path, STORE_FILE)), rooms: 5, closed: 3 }) })]);
  expect(text).toContain('Restored 5 rooms');
  expect(text).toMatch(/3 rooms were still open[^\n]*"Rework the importer"; "Pick the colours"/);
  expect(text).toContain('converoom connect codex');
  expect(text).not.toMatch(/connect (cursor|claude)/);
  expect(text).not.toMatch(/\u2014/);
}, 120000);

it('restores into an installed Converoom that holds no store, from the command line, and says so when one is there', async () => {
  const root = await folder(), s = await small(root), target = join(root, 'installed'), log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    for (const name of ['runtime', 'bin', 'tools', 'clients']) await mkdir(join(target, name), { recursive: true });
    await writeFile(join(target, 'bin', 'converoom.ps1'), 'launcher');
    await writeFile(join(target, 'clients', 'opencode.json'), JSON.stringify({ principalId: 'from-this-installation' }));
    await main(['restore', '--input', s.backup, '--data-dir', target]);
    expect(rooms(target)).toEqual(['Kept room']);
    expect(await readFile(join(target, 'bin', 'converoom.ps1'), 'utf8')).toBe('launcher');
    expect(await readFile(join(target, 'artefacts', 'manifest-1.json'), 'utf8')).toBe('the attached file');
    // An agent registered here lost the credential it had with this folder's earlier store.
    expect(log.mock.calls.flat().join('\n')).toContain('converoom connect opencode');
    const before = await tree(target);
    await expect(main(['restore', '--input', s.backup, '--data-dir', target])).rejects.toThrow(/already holds rooms[\s\S]*--replace/);
    expect(await tree(target)).toEqual(before);
    await expect(main(['restore', '--data-dir', join(root, 'none')])).rejects.toThrow(/--input/);
    expect(await staged(target)).toEqual([]);
  } finally { log.mockRestore(); }
}, 60000);

it('moves the current store and its files aside with --replace, deletes nothing, and can go back to them', async () => {
  const root = await folder(), s = await small(root), current = await small(root, 'current');
  const old = join(current.dataDir, OLD_STORE_FILE);
  await writeFile(old, 'the store of a version before 0.5.0');
  await writeFile(join(current.dataDir, 'artefacts', 'only-here.json'), 'written after the backup');
  const open = createStore(join(current.dataDir, STORE_FILE));
  open.put('room', 'late', { id: 'late', seq: 0, title: 'Made later', ownerId: current.owner.ownerId, lifecycle: 'completed' });
  // The writer is still open, as after a crash: the room is in the -wal file only.
  const crashed = join(root, 'crashed');
  await cp(current.dataDir, crashed, { recursive: true });
  open.close();
  expect(existsSync(join(crashed, STORE_FILE + '-wal'))).toBe(true);
  const before = await tree(crashed);

  const text = (await restore(s.backup, crashed, true)).join('\n');
  expect(rooms(crashed)).toEqual(['Kept room']);
  expect(await readdir(join(crashed, 'artefacts'))).toEqual(['manifest-1.json']);
  expect(await readFile(old, 'utf8')).toBe('the store of a version before 0.5.0');
  const aside = (await readdir(join(crashed, 'backups'))).filter((name) => name.startsWith(`replaced-${VERSION}-`));
  expect(aside).toHaveLength(1);
  expect(text).toContain(join(crashed, 'backups', aside[0]!));
  const kept = await tree(join(crashed, 'backups', aside[0]!));
  for (const name of [STORE_FILE, STORE_FILE + '-wal', 'artefacts/manifest-1.json', 'artefacts/only-here.json']) expect([name, kept[name]]).toEqual([name, before[name]]);

  await restore(join(crashed, 'backups', aside[0]!), crashed, true);
  expect(rooms(crashed).sort()).toEqual(['Kept room', 'Made later']);
  expect((await readdir(join(crashed, 'artefacts'))).sort()).toEqual(['manifest-1.json', 'only-here.json']);
  expect((await readdir(join(crashed, 'backups'))).filter((name) => name.startsWith('replaced-'))).toHaveLength(2);
  expect(await staged(crashed)).toEqual([]);
}, 60000);

it('accepts the backups 0.5.0 to 0.7.2 made, by hand and by an upgrade, after checking the store itself', async () => {
  const root = await folder(), s = await small(root);
  for (const [name, info] of Object.entries({ byHand: {}, byUpgrade: { kind: 'pre-upgrade backup', from: '0.6.0', to: '0.7.0', createdAt: 1 } })) {
    await asVersion1(s.backup, info);
    const lines = await restore(s.backup, join(root, name), false);
    expect(rooms(join(root, name))).toEqual(['Kept room']);
    if (name === 'byUpgrade') expect(lines[0]).toContain('Converoom 0.6.0');
  }
}, 60000);

it.each<[string, RegExp, (backup: string, root: string) => Promise<unknown>]>([
  ['a changed attached file', /changed since the backup was made[\s\S]*artefacts\/manifest-1\.json/, (b) => writeFile(join(b, 'artefacts', 'manifest-1.json'), 'the attached fil3')],
  ['a missing file', /changed since the backup was made[\s\S]*artefacts\/manifest-1\.json/, (b) => rm(join(b, 'artefacts', 'manifest-1.json'))],
  ['a changed store', /changed since the backup was made[\s\S]*converoom2\.sqlite/, async (b) => {
    const db = new Database(join(b, STORE_FILE)); db.exec("UPDATE records SET json=json_set(json,'$.title','Altered') WHERE kind='room'"); db.close(); }],
  ['a newer schema', /newer version of Converoom[\s\S]*Install/, async (b) => {
    const db = new Database(join(b, STORE_FILE)); db.pragma('user_version = 3'); db.close(); await asVersion1(b); }],
  ['a newer backup format', /newer version of Converoom[\s\S]*Install/, (b) => writeFile(join(b, 'backup.json'), JSON.stringify({ schemaVersion: 3, kind: 'private local backup' }))],
  ['a store from before 0.5.0', /before 0\.5\.0/, async (b) => { await cp(join(b, STORE_FILE), join(b, OLD_STORE_FILE)); await rm(join(b, STORE_FILE)); await asVersion1(b, { kind: 'pre-upgrade backup', from: '0.3.2', to: '0.7.2' }); }],
  ['an upgrade backup that lists only the old store', /before 0\.5\.0/, (b) => writeFile(join(b, 'backup.json'), JSON.stringify({ schemaVersion: 2, kind: 'pre-upgrade backup', version: '0.3.2', to: VERSION,
    createdAt: 1, files: [{ path: OLD_STORE_FILE, bytes: 1, sha256: 'a'.repeat(64) }] }))],
  ['a damaged store without digests', /damaged/, async (b) => {
    const bytes = await readFile(join(b, STORE_FILE)); bytes.fill(0x5a, 4096, 4096 * 6); await writeFile(join(b, STORE_FILE), bytes); await asVersion1(b); }],
  ['a store that is no database', /damaged/, async (b) => { await writeFile(join(b, STORE_FILE), 'x'.repeat(5000)); await asVersion1(b); }],
  ['an unfinished backup', /backup\.json/, (b) => rm(join(b, 'backup.json'))],
  ['a list that is not a list', /backup\.json/, (b) => writeFile(join(b, 'backup.json'), '{"schemaVersion":2,"kind":"x","files":"all"}')],
  ['a path outside the backup', /backup\.json/, async (b, root) => {
    await writeFile(join(root, 'outside.txt'), 'x');
    const info = await readJson<{ files: ToolArgs[] }>(join(b, 'backup.json'));
    info.files.push({ path: 'artefacts/../../../../outside.txt', bytes: 1, sha256: await sha(join(root, 'outside.txt')) });
    await writeFile(join(b, 'backup.json'), JSON.stringify(info)); }],
])('refuses %s, says what to do and changes nothing', async (_name, message, change) => {
  const root = await folder(), s = await small(root), current = await small(root, 'current');
  await change(s.backup, root);
  const before = [await tree(s.backup), await tree(current.dataDir)];
  await expect(restore(s.backup, current.dataDir, true)).rejects.toThrow(message);
  expect(await tree(current.dataDir)).toEqual(before[1]);
  expect(await staged(current.dataDir)).toEqual([]);
  expect(await tree(s.backup)).toEqual(before[0]);
}, 60000);

it('refuses while Converoom runs and while another restore holds the folder, and clears the lock of one that died', async () => {
  const root = await folder(), s = await small(root), target = join(root, 'target');
  await mkdir(target);
  await writeFile(join(target, 'runtime.lock'), JSON.stringify({ pid: process.pid }));
  await expect(restore(s.backup, target, false)).rejects.toThrow(/converoom stop/);
  expect(await readdir(target)).toEqual(['runtime.lock']);
  await writeFile(join(target, 'runtime.lock'), JSON.stringify({ pid: 2 ** 30 }));
  await restore(s.backup, target, false);
  expect(await staged(target)).toEqual([]);
  await expect(restore(join(root, 'nowhere'), join(root, 'other'), false)).rejects.toThrow(/nowhere/);
}, 60000);

it('drops the records of a kind it does not know and says how many', async () => {
  const root = await folder(), s = await small(root), target = join(root, 'target');
  const store = createStore(join(s.backup, STORE_FILE));
  store.put('from_a_later_version', 'one', { id: 'one' });
  store.close();
  await asVersion1(s.backup);
  expect((await restore(s.backup, target, false)).join('\n')).toMatch(/1 record of a kind this version does not know[\s\S]*from_a_later_version/);
  expect(contents(join(target, STORE_FILE)).kinds).not.toContain('from_a_later_version');
}, 60000);

it('restores a room export into an installed Converoom too, and moves its store aside with --replace', async () => {
  const root = await folder(), app = await start(join(root, 'source')), owner = humanIdentity(app.runtime), input = join(root, 'room.json'), target = join(root, 'target');
  const room = await app.runtime.core.dispatch(owner, 'room_create', { title: 'Exported', objective: 'Read again later' }) as Room;
  await writeFile(input, JSON.stringify(await app.runtime.core.dispatch(owner, 'room_export', { roomId: room.id })));
  await app.stop();
  await mkdir(join(target, 'runtime'), { recursive: true });
  await restore(input, target, false);
  expect(rooms(target)).toEqual(['Exported']);
  await expect(restore(input, target, false)).rejects.toThrow(/--replace/);
  const lines = await restore(input, target, true);
  expect(lines.join('\n')).toContain(join(target, 'backups', `replaced-${VERSION}-`));
  const store = createStore(join(target, STORE_FILE));
  try {
    expect(store.get('room', room.id)).toMatchObject({ lifecycle: 'archived' });
    expect(store.list<{ type: string }>('authority_audit').map((r) => r.type)).toEqual(['store.restored']);
  } finally { store.close(); }
}, 60000);

it('makes the backup of an upgrade in the same format, and restores it', async () => {
  const root = await folder(), s = await small(root), earlier = join(s.dataDir, 'runtime', '0.6.0');
  await mkdir(join(earlier, 'dist'), { recursive: true });
  await writeFile(join(earlier, 'installation.json'), JSON.stringify({ version: '0.6.0' }));
  await writeFile(join(s.dataDir, 'runtime', 'active.json'), JSON.stringify({ version: '0.6.0', selectedAt: 1 }));
  await expect(restore(s.backup, s.dataDir, true)).rejects.toThrow(/converoom upgrade/);
  await upgrade(s.dataDir);
  const name = (await readdir(join(s.dataDir, 'backups'))).find((n) => n.startsWith('upgrade-0.6.0-'))!, made = join(s.dataDir, 'backups', name);
  expect(await readJson(join(made, 'backup.json'))).toMatchObject({ schemaVersion: 2, kind: 'pre-upgrade backup', version: '0.6.0', to: VERSION, storeSchema: 2,
    files: [{ path: 'artefacts/manifest-1.json' }, { path: STORE_FILE, sha256: await sha(join(made, STORE_FILE)) }] });
  const lines = await restore(made, join(root, 'target'), false);
  expect(rooms(join(root, 'target'))).toEqual(['Kept room']);
  expect(lines[0]).toContain(basename(made));
}, 120000);
