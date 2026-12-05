import { expect, it, vi } from 'vitest';
import { linkSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../packages/store/src/index.js';
import { OLD_STORE_FILE, STORE_FILE, openStore, startClean } from '../packages/store/src/open.js';
import { sha } from './p6-store-fixture.js';

// A data folder on a volume without hard links, such as exFAT.
vi.mock('node:fs', async (original) => ({ ...(await original<typeof import('node:fs')>()),
  linkSync: () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); } }));

it('creates the new store where hard links are not supported, and still never replaces one that exists', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cvr-p6-nolink-'));
  try {
    const old = createStore(join(dataDir, OLD_STORE_FILE));
    old.put('identity', 'human', { kind: 'human', principalId: 'owner', ownerId: 'owner' });
    old.put('room', 'r', { id: 'r', seq: 0 });
    old.close();
    const before = await sha(join(dataDir, OLD_STORE_FILE));
    expect(() => linkSync(join(dataDir, OLD_STORE_FILE), join(dataDir, 'linked'))).toThrow(/EPERM/);
    expect(startClean(dataDir)).toMatchObject({ rooms: 1, identity: true, agents: 0 });
    expect((await readdir(dataDir)).sort()).toEqual([OLD_STORE_FILE, STORE_FILE]);
    const store = openStore(dataDir);
    store.put('room', 'made-here', { id: 'made-here', seq: 0 });
    store.close();
    expect(startClean(dataDir)).toBeUndefined();
    const again = openStore(dataDir);
    try { expect([again.get('identity', 'human'), again.list('room')]).toEqual([{ kind: 'human', principalId: 'owner', ownerId: 'owner' }, [{ id: 'made-here', seq: 0 }]]); } finally { again.close(); }
    expect(await sha(join(dataDir, OLD_STORE_FILE))).toBe(before);
  } finally { await rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
});
