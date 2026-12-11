import Database from 'better-sqlite3';
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ConveroomError, type Store, type ToolArgs } from '../../shared/src/contracts.js';
import { createStore, scopeDigest } from './index.js';

// V2 decision 12: 0.5.0 starts with no rooms, in its own file. Versions before it keep reading and writing the old file.
export const STORE_FILE = 'converoom2.sqlite';
export const OLD_STORE_FILE = 'converoom.sqlite';
const STAGING = '.store-start-';
// The record of a clean start, under one fixed ID so it is read without a search.
const CLEAN_START = 'store.started_clean';
// What belongs to the installation and not to a room. Every other kind, the events and the stored command results stay behind.
// tests/p6-store-clean-start.test.ts lists the kinds left, and fails when the source writes a kind that neither list names.
export const CARRIED_KINDS = ['identity', 'bridge', 'push_bridge', 'setting', 'preference', 'team'];

export interface CleanStart {
  // Rooms left in the old store.
  rooms: number;
  identity: boolean;
  agents: number;
  carried: Record<string, number>;
}

// A copy of a store that no process has open, made without opening the original: a SQLite connection, even a read-only one,
// leaves -wal and -shm files beside a store in WAL mode. A -wal left by a crash holds committed changes, so it is folded into the copy.
export function snapshotDatabase(source: string, destination: string): void {
  copyFileSync(source, destination, constants.COPYFILE_EXCL);
  const wal = source + '-wal';
  if (!existsSync(wal) || !statSync(wal).size) return;
  copyFileSync(wal, destination + '-wal', constants.COPYFILE_EXCL);
  const db = new Database(destination, { fileMustExist: true });
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
}

const unreadable = (path: string, why: string) => new ConveroomError('old_store',
  `The room store from before 0.5.0 could not be read (${why}): ${path}. Nothing was changed. From 0.5.0, Converoom starts with no rooms and takes ` +
  'your identity and agent connections from that file. Open it with the version that wrote it, or move it out of the data folder to start ' +
  'without them; connected agents then need converoom connect again.');

function carriedRows(old: string, copy: string) {
  try {
    snapshotDatabase(old, copy);
    const db = new Database(copy, { fileMustExist: true });
    try {
      const version = db.pragma('user_version', { simple: true });
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[];
      if (version === 0 && !tables.length) return { rows: [], rooms: 0 };
      if ((version !== 1 && version !== 2) || !tables.includes('records'))
        throw unreadable(old, 'it is not a room store this version knows, schema ' + String(version));
      const of = (kind: string) => (db.prepare('SELECT id,json FROM records WHERE kind=? ORDER BY rowid').all(kind) as { id: string; json: string }[])
        .map((row) => ({ kind, id: row.id, value: JSON.parse(row.json) as unknown }));
      const revoked = new Set(of('revoked').map((row) => row.id));
      // A managed turn's credential and one issued for a shared-room connection belong to rooms that stay behind, and a revoked one stays dead.
      const connected = (value: unknown) => {
        const b = value as ToolArgs | null;
        return !!b && b.kind === 'agent' && !b.scope && !b.remoteConnectionId && !revoked.has(String(b.principalId));
      };
      return { rows: CARRIED_KINDS.flatMap(of).filter((row) => row.kind !== 'bridge' || connected(row.value)),
        rooms: (db.prepare("SELECT COUNT(*) FROM records WHERE kind='room'").pluck().get() as number) };
    } finally { db.close(); }
  } catch (error) {
    if (error instanceof ConveroomError) throw error;
    throw unreadable(old, error instanceof Error ? error.message : 'unknown error');
  }
}

// Creates this version's store on its first start beside an old one, holding only what CARRIED_KINDS names. The old store is read from a
// private copy and is never opened, changed or removed. A store that already exists is left as it is, so nothing is carried twice.
export function startClean(dataDir: string): CleanStart | undefined {
  const target = join(dataDir, STORE_FILE), old = join(dataDir, OLD_STORE_FILE);
  if (!existsSync(old)) return undefined;
  // A staging folder holds a copy of the old store. One that a cut-short start or a held file left behind is removed by the next start.
  const discard = (path: string) => { try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* Next start. */ } };
  for (const name of readdirSync(dataDir)) if (name.startsWith(STAGING)) discard(join(dataDir, name));
  if (existsSync(target)) return undefined;
  const staging = mkdtempSync(join(dataDir, STAGING));
  try {
    const { rows, rooms } = carriedRows(old, join(staging, OLD_STORE_FILE));
    const carried: Record<string, number> = {};
    for (const row of rows) carried[row.kind] = (carried[row.kind] ?? 0) + 1;
    const owner = rows.find((row) => row.kind === 'identity' && row.id === 'human')?.value as { principalId?: string } | undefined;
    const store = createStore(join(staging, STORE_FILE));
    try {
      store.transaction(() => {
        for (const row of rows) store.put(row.kind, row.id, row.value);
        // The same shape as an installation authority record, so the new store says where its identity and credentials came from.
        const data = { from: OLD_STORE_FILE, carried, roomsLeft: rooms };
        store.put('authority_audit', CLEAN_START, { id: CLEAN_START, type: CLEAN_START, actorId: owner?.principalId ?? 'runtime', at: Date.now(),
          data: { ...data, actionDigest: scopeDigest(data) } });
      });
    } finally { store.close(); }
    try {
      // A link fails when the store exists, so a second start that got here at the same time cannot replace the first one's store.
      linkSync(join(staging, STORE_FILE), target);
    } catch {
      if (existsSync(target)) return undefined;
      // A volume without hard links, such as exFAT.
      renameSync(join(staging, STORE_FILE), target);
    }
    return { rooms, identity: !!owner, agents: carried.bridge ?? 0, carried };
  } finally {
    discard(staging);
  }
}

// What the interface may say of the old store while its file is in the data folder: the file's name and the rooms left in it when this
// store was started. Taken from the record of that start, so the old store is not opened; rooms a rolled-back version adds later are not counted.
export function earlierStore(store: Store, dataDir: string): { file: string; rooms: number } | undefined {
  if (!existsSync(join(dataDir, OLD_STORE_FILE))) return undefined;
  const rooms = store.get<{ data?: { roomsLeft?: unknown } }>('authority_audit', CLEAN_START)?.data?.roomsLeft;
  return typeof rooms === 'number' ? { file: OLD_STORE_FILE, rooms } : undefined;
}

export function openStore(dataDir: string): Store {
  mkdirSync(dataDir, { recursive: true });
  startClean(dataDir);
  return createStore(join(dataDir, STORE_FILE));
}
