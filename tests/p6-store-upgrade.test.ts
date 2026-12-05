import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../apps/cli/src/index.js';
import { readCredential, useCredentialStore } from '../apps/cli/src/credentials.js';
import { editConfig, mcpArgs, registeredEntry, VERSION } from '../apps/cli/src/support.js';
import { hash } from '../apps/daemon/src/bridges.js';
import { createStore } from '../packages/store/src/index.js';
import { OLD_STORE_FILE, STORE_FILE } from '../packages/store/src/open.js';
import type { Actor, Room } from '../packages/shared/src/contracts.js';
import { agentCall, leftovers, oldInstallation, sha, sideFiles } from './p6-store-fixture.js';

const OLD = '0.3.2';
// The files setup leaves for a release, small enough to stand in for 0.3.2.
async function payload(dataDir: string, version: string) {
  const dir = join(dataDir, 'runtime', version), cli = join(dir, 'dist', 'cli.js'), text = '// ' + version;
  await mkdir(join(dir, 'dist'), { recursive: true });
  await writeFile(cli, text);
  await writeFile(join(dir, 'RELEASE_MANIFEST.json'), JSON.stringify({ assets: [{ path: 'dist/cli.js', sha256: createHash('sha256').update(text).digest('hex') }] }));
  await writeFile(join(dir, 'installation.json'), JSON.stringify({ version }));
  return cli;
}
const output = (log: ReturnType<typeof vi.spyOn>) => log.mock.calls.flat().join('\n');

it('upgrades 0.3.2 to this version with no rooms, runs with the saved agent credential, rolls back to an untouched 0.3.2 store and goes forward again without a second copy', async () => {
  // Stands in for Windows Credential Manager, where the saved agent credential lives; its file keeps only a reference.
  const vault = new Map<string, string>();
  const previous = useCredentialStore({ read: async (t) => vault.get(t), write: async (t, v) => { vault.set(t, v); }, remove: async (t) => { vault.delete(t); } });
  const root = await mkdtemp(join(tmpdir(), 'cvr-p6-up-'));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  let dataDir: string | undefined;
  try {
    const config = join(root, 'codex.toml'), f = await oldInstallation(root, { config });
    dataDir = f.dataDir;
    const oldCli = await payload(f.dataDir, OLD), activeFile = join(f.dataDir, 'runtime', 'active.json'), stable = join(f.dataDir, 'runtime', VERSION, 'dist', 'cli.js');
    await writeFile(activeFile, JSON.stringify({ version: OLD, selectedAt: 1 }));
    await editConfig(config, 'codex', { command: process.execPath, args: mcpArgs(oldCli, 'codex', f.dataDir, false) });
    expect(vault.size).toBe(1);
    expect(await readFile(f.clientFile, 'utf8')).not.toContain(f.codex.token);
    const before = await sha(f.oldStore), files = await leftovers(f.dataDir);
    const untouched = async (expected = before) => expect([await sha(f.oldStore), sideFiles(f.oldStore), await leftovers(f.dataDir)]).toEqual([expected, [], files]);
    const active = async () => JSON.parse(await readFile(activeFile, 'utf8')) as Record<string, unknown>;
    const upgrades = async () => (await readdir(join(f.dataDir, 'backups'))).filter((name) => name.startsWith(`upgrade-${OLD}-${VERSION}-`)).sort();

    await main(['upgrade', '--data-dir', f.dataDir]);
    expect(output(log)).toContain(`Upgraded Converoom from ${OLD} to ${VERSION}.`);
    expect(output(log)).toContain(`Converoom ${VERSION} starts with no rooms. Carried over: your identity as owner, 1 agent connection, your settings.`);
    expect(output(log)).toContain(`Earlier rooms (1) and their history stay unchanged in ${f.oldStore}`);
    await untouched();
    expect(await active()).toMatchObject({ version: VERSION, previous: OLD, schema: 2 });
    expect(await active()).not.toHaveProperty('previousSchema');
    expect((await registeredEntry('codex', config))?.args[0]).toBe(stable);
    const [first] = await upgrades();
    expect(await readdir(join(f.dataDir, 'backups', first!))).toEqual(expect.arrayContaining([OLD_STORE_FILE, 'artefacts', 'backup.json']));
    expect(existsSync(join(f.dataDir, 'backups', first!, STORE_FILE))).toBe(false);
    expect(await sha(join(f.dataDir, 'backups', first!, OLD_STORE_FILE))).toBe(before);

    // The real start path, then the real HTTP path with the credential as the product's MCP process reads it.
    log.mockClear();
    await main(['start', '--port', '0', '--data-dir', f.dataDir]);
    const meta = JSON.parse(await readFile(join(f.dataDir, 'runtime.json'), 'utf8')) as { url: string; controlToken: string; version: string };
    expect(meta.version).toBe(VERSION);
    expect(output(log)).toContain(`Converoom ${VERSION} at ${meta.url}`);
    expect(output(log)).not.toContain('starts with no rooms');
    const { token } = await readCredential<{ token: string }>(f.clientFile);
    expect(await (await agentCall(meta.url, token, 'room_list')).json()).toMatchObject({ result: [] });
    await fetch(meta.url + '/local/stop', { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + meta.controlToken, 'content-type': 'application/json' } });
    await expect.poll(() => existsSync(join(f.dataDir, 'runtime.json')) || existsSync(join(f.dataDir, 'runtime.lock')), { timeout: 20000 }).toBe(false);
    // A record of this version's own, to follow through the rollback. An agent could only make one by opening a room, and this real start would run its team.
    const made = createStore(f.store);
    try { made.put('room', 'made-on-new', { id: 'made-on-new', seq: 0, title: 'Made on the new store' }); } finally { made.close(); }
    await untouched();

    log.mockClear();
    await main(['recover', '--rollback', '--data-dir', f.dataDir]);
    expect(output(log)).toContain(`Rolled back to Converoom ${OLD}.`);
    expect(output(log)).toContain(`${OLD} reads its own store, ${f.oldStore}, which ${VERSION} never changed.`);
    expect(await active()).toMatchObject({ version: OLD });
    expect((await registeredEntry('codex', config))?.args[0]).toBe(oldCli);
    await untouched();
    await expect(main(['start', '--data-dir', f.dataDir])).rejects.toThrow(/converoom upgrade/);
    // 0.3.2 opens its store with this same call. It finds its rooms and the agent's saved credential, and goes on writing.
    const old = createStore(f.oldStore);
    try {
      expect(old.get<Room>('room', f.room.id)).toMatchObject({ title: 'Old room' });
      expect(old.list<Room>('room')).toHaveLength(1);
      expect(old.events(f.room.id).map((e) => e.type)).toEqual(expect.arrayContaining(['room.created', 'message']));
      expect(old.get('seat', f.seat.id)).toMatchObject({ name: 'Old worker' });
      expect(old.get('attempt', 'attempt-1')).toBeTruthy();
      expect(old.get<Actor>('bridge', hash(token))).toMatchObject({ principalId: f.codex.principalId });
      expect(old.get('revoked', f.codex.principalId)).toBeUndefined();
      old.put('room', 'made-after-rollback', { id: 'made-after-rollback', seq: 0, title: 'Made on 0.3.2 again' });
    } finally { old.close(); }
    const later = await sha(f.oldStore);
    expect(later).not.toBe(before);

    log.mockClear();
    await main(['upgrade', '--data-dir', f.dataDir]);
    expect(output(log)).toContain(`Upgraded Converoom from ${OLD} to ${VERSION}.`);
    expect(output(log)).not.toContain('starts with no rooms');
    await untouched(later);
    expect(await active()).toMatchObject({ version: VERSION, previous: OLD });
    const current = createStore(f.store);
    try {
      expect(current.list<Room>('room').map((r) => r.title)).toEqual(['Made on the new store']);
      expect(current.list<Actor>('bridge').map((b) => b.principalId)).toEqual([f.codex.principalId]);
      expect(current.list<{ type: string }>('authority_audit').filter((r) => r.type === 'store.started_clean')).toHaveLength(1);
    } finally { current.close(); }
    const second = (await upgrades()).at(-1)!;
    expect(second).not.toBe(first);
    expect(await readdir(join(f.dataDir, 'backups', second))).toEqual(expect.arrayContaining([OLD_STORE_FILE, STORE_FILE]));
    expect(await sha(join(f.dataDir, 'backups', second, OLD_STORE_FILE))).toBe(later);
    const saved = createStore(join(f.dataDir, 'backups', second, STORE_FILE));
    try { expect(saved.list<Room>('room').map((r) => r.title)).toEqual(['Made on the new store']); } finally { saved.close(); }
  } finally {
    // A start that an assertion cut short must not outlive the test.
    const meta = dataDir && await readFile(join(dataDir, 'runtime.json'), 'utf8').then((text) => JSON.parse(text) as { url: string; controlToken: string }, () => undefined);
    if (meta) {
      await fetch(meta.url + '/local/stop', { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + meta.controlToken, 'content-type': 'application/json' } }).catch(() => {});
      await new Promise((done) => setTimeout(done, 2000));
    }
    useCredentialStore(previous);
    log.mockRestore();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
}, 400000);
