import { expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// The real adapters, started on the vendor program the adapter tests use.
vi.mock('../packages/adapters/src/process.js', async (original) => ({
  ...await original<typeof import('../packages/adapters/src/process.js')>(),
  executable: async (name: string) => name === process.execPath ? { command: name, args: [] } : ({ command: process.execPath,
    args: [join(process.cwd(), 'tests', 'fixtures', 'managed-vendor.mjs'), ({ agent: 'cursor' } as Record<string, string>)[name] ?? name] }),
}));
import { startManaged } from '../packages/adapters/src/index.js';
import { watchLaunches, type Launched } from '../packages/adapters/src/process.js';

const alive = (seen: Launched[]) => seen.filter((p) => !p.exited()).length;

// The runtime proves a stop by the processes of a turn. Each adapter starts its processes in its own way: Codex and the ACP agents
// one for the session, Claude Code one for each prompt.
it.each(['codex', 'cursor', 'claude'] as const)('is told of the process the %s adapter starts for a turn, and sees it end', async (product) => {
  const seen: Launched[] = [], note = (p: Launched) => { seen.push(p); };
  const session = await watchLaunches(note, () => startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'cancel' }));
  try {
    const waiting = watchLaunches(note, () => session.prompt('Wait'));
    waiting.catch(() => {});
    await expect.poll(() => alive(seen)).toBe(1);
    expect(seen.every((p) => Number.isSafeInteger(p.pid) && p.pid > 0 && p.at <= Date.now())).toBe(true);
    await session.cancel();
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
  } finally {
    expect(await session.close()).toBe(true);
  }
  expect(seen.length).toBeGreaterThan(0);
  expect(alive(seen)).toBe(0);
});

it('is told of a process an agent asks for later, from inside the session, and sees that one end too', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'converoom-stop-launch-'));
  const seen: Launched[] = [], note = (p: Launched) => { seen.push(p); };
  const session = await watchLaunches(note, () => startManaged('qoder', cwd, async () => true, { CONVEROOM_VENDOR_FIXTURE: 'live-terminal' }, false));
  try {
    expect(alive(seen)).toBe(1);
    const waiting = watchLaunches(note, () => session.prompt('Wait for cancellation'));
    waiting.catch(() => {});
    // The agent opens a terminal, which starts a process of its own.
    await expect.poll(async () => Number(await readFile(join(cwd, 'descendant'), 'utf8').catch(() => '0')) > 0).toBe(true);
    expect(alive(seen)).toBe(2);
    await session.cancel();
    await expect(waiting).rejects.toMatchObject({ code: 'cancelled' });
  } finally {
    expect(await session.close()).toBe(true);
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  expect(alive(seen)).toBe(0);
});
