import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../apps/cli/src/index.js';
import { requireStopped } from '../apps/cli/src/lifecycle.js';
import { restore } from '../apps/cli/src/restore.js';
import { createStore } from '../packages/store/src/index.js';
import { STORE_FILE } from '../packages/store/src/open.js';
import type { Room } from '../packages/shared/src/contracts.js';
import { readJson, tree } from './backup-fixture.js';

// Stands in for a process that dies: from the chosen change to a file or folder on, none is made, in the restore or in its own clean-up.
const disk = vi.hoisted(() => ({ left: Infinity, made: 0, log: [] as string[], halfway: false }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const counted = Object.fromEntries((['rename', 'rm', 'rmdir', 'mkdir', 'mkdtemp', 'writeFile', 'copyFile', 'cp', 'link', 'unlink'] as const).map((name) => [name, async (...args: never[]) => {
    if (disk.left <= 0) throw new Error('The process died');
    if (name === 'rm' && disk.halfway && /[\\/]\.restore-[^\\/]+$/.test(String(args[0]))) {
      await real.rm(String(args[0]) + '/artefacts', { recursive: true, force: true });
      throw new Error('The process died');
    }
    disk.left--; disk.made++; disk.log.push(name + ' ' + String(args[0]).split(/[\\/]/).at(-1));
    return (real[name] as (...a: never[]) => Promise<unknown>)(...args);
  }]));
  return { ...real, ...counted };
});

let root: string, current: string, backup: string;
const DEAD = 2 ** 30;
const store = (dir: string, title: string, file: string) => {
  const s = createStore(join(dir, STORE_FILE));
  s.put('identity', 'human', { kind: 'human', principalId: 'owner', ownerId: 'owner' });
  s.put('room', title, { id: title, seq: 0, title, ownerId: 'owner', lifecycle: 'completed', policy: {} });
  s.close();
  return writeFile(join(dir, 'artefacts', file), 'content of ' + file);
};
const titles = (dir: string) => {
  const s = createStore(join(dir, STORE_FILE));
  try { return s.list<Room>('room').map((r) => r.title); } finally { s.close(); }
};
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cvr-cut-'));
  current = join(root, 'current'); backup = join(root, 'backup');
  for (const dir of [current, backup]) await mkdir(join(dir, 'artefacts'), { recursive: true });
  await store(current, 'Current', 'current.json');
  await writeFile(join(current, STORE_FILE + '-wal'), '');
  await store(backup, 'Saved', 'saved.json');
  await writeFile(join(backup, 'backup.json'), JSON.stringify({ schemaVersion: 1, kind: 'private local backup' }));
});
afterAll(async () => { disk.left = Infinity; await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
async function cutShort(dir: string, at: number) {
  await cp(current, dir, { recursive: true });
  disk.left = at; disk.made = 0; disk.log = [];
  const died = await restore(backup, dir, true).then(() => false, () => true);
  disk.left = Infinity;
  // The lock of a process that is gone.
  if (existsSync(join(dir, 'runtime.lock'))) await writeFile(join(dir, 'runtime.lock'), JSON.stringify({ pid: DEAD }));
  return died;
}

it('leaves the folder as it was, or restored in full, wherever a restore is cut short', async () => {
  const before = await tree(current), whole = join(root, 'whole');
  expect(await cutShort(whole, Infinity)).toBe(false);
  const steps = disk.made, log = disk.log.slice();
  expect(titles(whole)).toEqual(['Saved']);
  expect(log.filter((l) => l.startsWith('rename')).length).toBeGreaterThanOrEqual(5);
  let restored = 0;
  for (let at = 0; at < steps; at++) {
    const dir = join(root, 'cut-' + at);
    await cutShort(dir, at);
    await requireStopped(dir);
    const left = (await readdir(dir)).filter((name) => name.startsWith('.restore-') || name === 'runtime.lock');
    const aside = existsSync(join(dir, 'backups')) ? await readdir(join(dir, 'backups')) : [];
    if (existsSync(join(dir, 'artefacts', 'saved.json'))) {
      restored++;
      expect([at, log[at], left, titles(dir), aside.length]).toEqual([at, log[at], [], ['Saved'], 1]);
      expect(await tree(join(dir, 'backups', aside[0]!))).toMatchObject(before);
    } else expect([at, log[at], left, aside, await tree(dir)]).toEqual([at, log[at], [], [], before]);
  }
  // Only what follows the last move can be cut with the restore already done.
  expect(restored).toBeGreaterThan(0);
  expect(restored).toBeLessThan(steps / 2);
}, 120000);

it('puts everything back when the undo of a cut-short restore is itself cut short', async () => {
  const before = await tree(current), probe = join(root, 'probe');
  await cutShort(probe, Infinity);
  const last = disk.log.findLastIndex((l) => l === 'rename ' + STORE_FILE);
  let whole = false, at = 0;
  for (; !whole; at++) {
    const dir = join(root, 'undo-' + at);
    await cutShort(dir, last);
    disk.left = at;
    await requireStopped(dir).then(() => { whole = true; }, () => undefined);
    disk.left = Infinity;
    await requireStopped(dir);
    expect([at, await tree(dir)]).toEqual([at, before]);
  }
  expect(at).toBeGreaterThan(6);
}, 120000);

it('keeps the files that were put back when it dies halfway through deleting its own folder', async () => {
  const before = await tree(current), dir = join(root, 'halfway');
  await cutShort(join(root, 'probe-halfway'), Infinity);
  await cutShort(dir, disk.log.findLastIndex((l) => l === 'rename ' + STORE_FILE));
  disk.halfway = true;
  await expect(requireStopped(dir)).rejects.toThrow('The process died');
  disk.halfway = false;
  await requireStopped(dir);
  expect(await tree(dir)).toEqual(before);
}, 60000);

it('starts on the rooms that were there after a restore was cut short between its moves', async () => {
  const dir = join(root, 'started'), probe = join(root, 'probe-start');
  await cutShort(probe, Infinity);
  await cutShort(dir, disk.log.findLastIndex((l) => l === 'rename ' + STORE_FILE));
  expect(existsSync(join(dir, STORE_FILE))).toBe(false);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await main(['start', '--port', '0', '--data-dir', dir]);
    const meta = await readJson<{ url: string; controlToken: string }>(join(dir, 'runtime.json'));
    await fetch(meta.url + '/local/stop', { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + meta.controlToken, 'content-type': 'application/json' } });
    await expect.poll(() => existsSync(join(dir, 'runtime.json')) || existsSync(join(dir, 'runtime.lock')), { timeout: 20000 }).toBe(false);
    expect(titles(dir)).toEqual(['Current']);
  } finally { log.mockRestore(); }
}, 60000);
