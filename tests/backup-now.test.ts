import { afterEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, snapshot } from '../apps/daemon/src/server.js';
import { humanCommand } from '../apps/cli/src/human.js';
import { restore } from '../apps/cli/src/restore.js';
import { defaultDataDirectory, restoreCommand } from '../apps/cli/src/support.js';
import { lastBackup } from '../packages/store/src/backup.js';
import { createStore } from '../packages/store/src/index.js';
import { OLD_STORE_FILE, STORE_FILE } from '../packages/store/src/open.js';
import type { Room, ToolArgs } from '../packages/shared/src/contracts.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function installation() {
  const root = await mkdtemp(join(tmpdir(), 'cvr-backup-now-')), dataDir = join(root, 'data');
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const runtime = await createRuntime(dataDir, { noScheduler: true });
  cleanup.push(() => runtime.stop());
  const owner = humanIdentity(runtime);
  await runtime.core.dispatch(owner, 'room_create', { title: 'Kept room', objective: 'Come back' });
  await mkdir(join(dataDir, 'artefacts'), { recursive: true });
  await writeFile(join(dataDir, 'artefacts', 'manifest-1.json'), 'the attached file');
  const last = () => (snapshot(runtime, undefined, owner.ownerId).about as { backup?: { path: string; at: number; restore: string } }).backup;
  return { root, dataDir, runtime, owner, last, own: join(dataDir, 'backups'),
    backup: (args: ToolArgs = {}) => runtime.core.dispatch(owner, 'backup_request', args) as Promise<{ path: string }> };
}

it('says when the last backup was made and where it is, for one in the backups folder and one elsewhere', async () => {
  const { root, dataDir, last, own, backup } = await installation(), before = Date.now();
  expect(last()).toBeUndefined();
  const first = await backup();
  expect(last()).toEqual({ path: first.path, at: expect.any(Number), restore: `converoom restore --input "${first.path}" --replace --data-dir "${dataDir}"` });
  expect(last()!.at).toBeGreaterThanOrEqual(before);

  const usb = join(root, 'usb');
  await mkdir(usb);
  const away = await backup({ folder: usb });
  expect(away.path).toMatch(/[\\/]usb[\\/]converoom-backup-\d{4}-\d\d-\d\d-\d{6}$/);
  expect((await readdir(away.path)).sort()).toEqual(['artefacts', 'backup.json', STORE_FILE]);
  expect(last()).toMatchObject({ path: away.path });
  // The drive is taken out. The page still says what was saved there and when.
  await rename(usb, join(root, 'taken-out'));
  expect(last()).toMatchObject({ path: away.path });

  const newest = await backup();
  expect(last()).toMatchObject({ path: newest.path });
  // One that is gone from the backups folder is not offered, and neither is one that was cut short.
  await rm(newest.path, { recursive: true });
  await mkdir(join(own, 'backup-' + (Date.now() + 1000)));
  // Nor is an upgrade's backup of a version before 0.5.0, which this version cannot restore.
  const old = join(own, 'upgrade-0.3.2-0.5.0-' + (Date.now() + 2000));
  await mkdir(old);
  for (const name of [OLD_STORE_FILE, 'backup.json']) await writeFile(join(old, name), '{}');
  expect(last()).toMatchObject({ path: away.path });
}, 60000);

it('takes a data folder given as a relative path, and still names it in full', async () => {
  // Under the working directory's drive, or no relative path leads there.
  await mkdir('.artifacts', { recursive: true });
  const root = await mkdtemp(join(process.cwd(), '.artifacts', 'backup-now-')), dataDir = relative(process.cwd(), join(root, 'data'));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const runtime = await createRuntime(dataDir, { noScheduler: true });
  cleanup.push(() => runtime.stop());
  const owner = humanIdentity(runtime);
  await runtime.core.dispatch(owner, 'backup_request', {});
  expect(snapshot(runtime, undefined, owner.ownerId).about).toMatchObject({ backup: { path: expect.stringContaining(join(root, 'data', 'backups', 'backup-')),
    restore: expect.stringContaining(`--data-dir "${join(root, 'data')}"`) } });
}, 60000);

it('counts the backup an upgrade made, and not the rooms a restore moved aside', async () => {
  const { last, own, backup } = await installation(), at = Date.now() + 5000;
  const made = await backup(), upgrade = join(own, 'upgrade-0.7.2-0.8.0-' + at);
  await cp(made.path, upgrade, { recursive: true });
  await cp(made.path, join(own, 'replaced-0.8.0-' + (at + 1)), { recursive: true });
  await cp(made.path, join(own, 'a folder of my own'), { recursive: true });
  expect(last()).toMatchObject({ path: upgrade, at });
}, 60000);

it('makes a backup in a chosen folder that the restore brings back', async () => {
  const { root, backup } = await installation(), usb = join(root, 'usb'), target = join(root, 'target');
  await mkdir(usb);
  await backup();
  const { path } = await backup({ folder: usb });
  expect(dirname(path)).toBe(usb);
  expect((await restore(path, target, false))[0]).toContain('Restored 1 room from ' + path);
  const store = createStore(join(target, STORE_FILE));
  try { expect(store.list<Room>('room').map((r) => r.title)).toEqual(['Kept room']);
    // The page of the restored rooms names the backup they came from, not one the store remembers from before.
    expect(lastBackup(store, target)).toMatchObject({ path }); } finally { store.close(); }
}, 60000);

it('says why a backup was not made, over HTTP too, and leaves nothing half made', async () => {
  const { root, dataDir, runtime, last, own, backup } = await installation(), usb = join(root, 'usb'), file = join(root, 'notes.txt');
  await mkdir(usb);
  await writeFile(file, 'a file, not a folder');
  const refused = async (args: ToolArgs, code: string, message: RegExp) => {
    await expect(backup(args)).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
  };
  await refused({ folder: join(root, 'unplugged') }, 'backup_folder', /There is no folder at .*unplugged\. Choose another folder/);
  await refused({ folder: file }, 'backup_folder', /There is no folder at .*notes\.txt/);
  await refused({ folder: 'relative' }, 'backup_folder', /full path/);
  await refused({ folder: dataDir }, 'backup_folder', /Converoom's own data folder/);
  await refused({ folder: join(dataDir, 'artefacts') }, 'backup_folder', /Converoom's own data folder/);
  await refused({ folder: usb, path: join(root, 'both') }, 'invalid_argument', /folder or a path/);
  await refused({ path: usb }, 'backup_exists', /usb already exists/);
  expect(await readdir(usb)).toEqual([]);

  const failing = (code: string) => vi.spyOn(runtime.core.store, 'backup').mockImplementation(async (path) => {
    await writeFile(path, 'half');
    throw Object.assign(new Error(code + ': write'), { code });
  });
  failing('ENOSPC');
  await refused({ folder: usb }, 'backup_failed', /The disk is full, so the backup was not made/);
  await refused({}, 'backup_failed', /The disk is full/);
  failing('EACCES');
  await refused({ folder: usb }, 'backup_failed', /Converoom cannot write to .*usb.*Choose another folder/);
  failing('EIO');
  await refused({ folder: usb }, 'backup_failed', /EIO: write/);
  expect([await readdir(usb), await readdir(own), last()]).toEqual([[], [], undefined]);
  vi.restoreAllMocks();
  if (process.platform === 'win32') {
    // A folder this account may read but not write to, as Windows itself refuses it.
    execFileSync('icacls', [usb, '/deny', '*S-1-1-0:(WD,AD)']);
    try { await refused({ folder: usb }, 'backup_failed', /Converoom cannot write to .*usb, so the backup was not made/); }
    finally { execFileSync('icacls', [usb, '/remove:d', '*S-1-1-0']); }
    expect(await readdir(usb)).toEqual([]);
  }

  const server = await createServer(runtime, { port: 0, pairingCode: 'backup-fixture' });
  cleanup.push(() => server.close());
  await expect(humanCommand(server.url, 'backup-fixture', 'backup_request', { folder: join(root, 'unplugged') })).rejects.toThrow(/There is no folder at/);
}, 60000);

it('names the data folder in the restore command only when it is not the usual one', () => {
  const backup = join(tmpdir(), 'converoom-backup-1');
  expect(restoreCommand(defaultDataDirectory(), backup)).toBe(`converoom restore --input "${backup}" --replace`);
  expect(restoreCommand(join(tmpdir(), 'other'), backup)).toBe(`converoom restore --input "${backup}" --replace --data-dir "${join(tmpdir(), 'other')}"`);
});
