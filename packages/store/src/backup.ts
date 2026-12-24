import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { cp, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ConveroomError, type Store } from '../../shared/src/contracts.js';
import { STORE_FILE } from './open.js';

export const BACKUP_FILE = 'backup.json';
export const ARTEFACTS = 'artefacts';
const FORMAT = 2;

export interface BackupFile { path: string; bytes: number; sha256: string }
// Version 1, made before 0.8.0, has no version, schema or files. A store that a restore moved aside has no files listed either.
export interface BackupInfo {
  schemaVersion: number;
  kind: string;
  // The Converoom that wrote the store.
  version?: string;
  createdAt?: number;
  storeSchema?: number;
  files?: BackupFile[];
  // An upgrade's backup, from version 1 on.
  from?: string;
  to?: string;
}

export async function fileDigest(path: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}
// Regular files only, as paths with forward slashes. A link is not followed or listed.
export async function filesIn(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return (await readdir(dir, { withFileTypes: true, recursive: true })).filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)).replaceAll('\\', '/')).sort();
}
// Read from the file's header: a SQLite connection, even a read-only one, leaves -wal and -shm files beside a store in WAL mode.
export async function storeSchema(path: string): Promise<number | undefined> {
  const file = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(100), 0, 100, 0);
    return bytesRead === 100 && buffer.toString('latin1', 0, 16) === 'SQLite format 3\0' ? buffer.readInt32BE(60) : undefined;
  } finally { await file.close(); }
}

// Written last, so a backup that was cut short has none and is not taken for a whole one.
export async function writeBackupInfo(dir: string, info: { kind: string; version: string; to?: string }): Promise<void> {
  const files: BackupFile[] = [];
  for (const path of await filesIn(dir)) files.push({ path, bytes: (await stat(join(dir, path))).size, sha256: await fileDigest(join(dir, path)) });
  const schema = existsSync(join(dir, STORE_FILE)) ? await storeSchema(join(dir, STORE_FILE)) : undefined;
  await writeFile(join(dir, BACKUP_FILE), JSON.stringify({ schemaVersion: FORMAT, ...info, createdAt: Date.now(),
    ...(schema === undefined ? {} : { storeSchema: schema }), files } satisfies BackupInfo) + '\n', { mode: 0o600 });
}

const BACKUPS = 'backups';
// The setting that names the last backup saved outside the backups folder, which cannot be found by looking there.
export const LAST_BACKUP = 'last_backup';
export interface LastBackup { path: string; at: number }
const within = (dir: string, path: string) => {
  const to = relative(dir, path);
  return to !== '..' && !to.startsWith('..' + sep) && !isAbsolute(to);
};

// The newest finished backup this version can restore: by name in the backups folder, or the one recorded as saved elsewhere, whose
// drive may be out. A folder that is gone from the data folder itself is not named.
export function lastBackup(store: Store, dataDir: string): LastBackup | undefined {
  const own = join(resolve(dataDir), BACKUPS), elsewhere = store.get<LastBackup>('setting', LAST_BACKUP);
  const found = (existsSync(own) ? readdirSync(own) : []).flatMap((name) => {
    const at = Number(/^(?:backup|upgrade-.+)-(\d+)$/.exec(name)?.[1]);
    return at ? [{ path: join(own, name), at }] : [];
  }).sort((a, b) => b.at - a.at).find(({ path }) => existsSync(join(path, BACKUP_FILE)) && existsSync(join(path, STORE_FILE)));
  if (!elsewhere || (found && found.at >= elsewhere.at) || (within(resolve(dataDir), elsewhere.path) && !existsSync(elsewhere.path))) return found;
  return { path: elsewhere.path, at: elsewhere.at };
}

const refuseFolder = (message: string) => new ConveroomError('backup_folder', message);
const noFolder = (folder: string) => refuseFolder(`There is no folder at ${folder}. Choose another folder.`);
const stamp = (now = new Date()) => {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
};
function notMade(error: unknown, path: string, made: boolean): ConveroomError {
  const code = String((error as NodeJS.ErrnoException | null)?.code ?? '');
  if (!made && code === 'EEXIST') return new ConveroomError('backup_exists', `${path} already exists. Give a folder that does not exist yet.`);
  if (!made && code === 'ENOENT') return noFolder(dirname(path));
  if (['ENOSPC', 'SQLITE_FULL'].includes(code))
    return new ConveroomError('backup_failed', 'The disk is full, so the backup was not made. Free some space, or choose a folder on another disk.');
  if (['EACCES', 'EPERM', 'EROFS', 'SQLITE_READONLY', 'SQLITE_CANTOPEN'].includes(code))
    return new ConveroomError('backup_failed', `Converoom cannot write to ${dirname(path)}, so the backup was not made. Choose another folder.`);
  return new ConveroomError('backup_failed', `The backup was not made: ${error instanceof Error ? error.message : 'unknown error'}`);
}
// Saves to the backups folder, to a new folder inside `folder`, or as `path`, which must not exist yet. A failed one is removed again.
export async function saveBackup(store: Store, dataDir: string, version: string, to: { path?: string; folder?: string }): Promise<string> {
  const { path: chosen, folder } = to, own = join(resolve(dataDir), BACKUPS);
  if (chosen && folder) throw new ConveroomError('invalid_argument', 'Give a folder or a path for the backup, not both');
  if (!isAbsolute(chosen ?? folder ?? own)) throw refuseFolder(`Give the full path of the folder, not ${chosen ?? folder}.`);
  if (folder) {
    if (!(await stat(folder).then((entry) => entry.isDirectory(), () => false))) throw noFolder(folder);
    // Some virtual drives have no real path to give.
    if (within(await realpath(dataDir), await realpath(folder).catch(() => resolve(folder))))
      throw refuseFolder(`${folder} is in Converoom's own data folder. Choose another folder, or use Back up now, which saves to the backups folder there.`);
  }
  const path = chosen ?? (folder ? join(folder, 'converoom-backup-' + stamp()) : join(own, 'backup-' + Date.now()));
  let made = false;
  try {
    if (!chosen && !folder) await mkdir(own, { recursive: true, mode: 0o700 });
    await mkdir(path, { mode: 0o700 });
    made = true;
    await store.backup(join(path, STORE_FILE));
    if (existsSync(join(dataDir, ARTEFACTS))) await cp(join(dataDir, ARTEFACTS), join(path, ARTEFACTS), { recursive: true });
    await writeBackupInfo(path, { kind: 'private local backup', version });
  } catch (error) {
    if (made) await rm(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    throw notMade(error, path, made);
  }
  if (chosen || folder) store.put('setting', LAST_BACKUP, { id: LAST_BACKUP, path: resolve(path), at: Date.now() });
  return path;
}

const newer = () => new ConveroomError('backup_newer', 'This backup was made by a newer version of Converoom. Install that version or a later one, then restore it there.');
const inside = (path: string) => !path.includes('\\') && !path.includes(':') && path.split('/').every((part) => part && part !== '.' && part !== '..');
const isFile = (f: unknown): f is BackupFile => {
  const file = f as Partial<BackupFile> | null;
  return typeof file?.path === 'string' && inside(file.path) && typeof file.sha256 === 'string' && /^[0-9a-f]{64}$/.test(file.sha256);
};
export async function readBackupInfo(dir: string): Promise<BackupInfo> {
  const invalid = (why: string) => new ConveroomError('backup_invalid', `${dir} is not a finished Converoom backup: ${why}. Choose a folder that converoom backup or an upgrade made.`);
  const text = await readFile(join(dir, BACKUP_FILE), 'utf8').catch(() => { throw invalid(`it has no ${BACKUP_FILE}`); });
  let info: BackupInfo | null;
  try { info = JSON.parse(text) as BackupInfo | null; } catch { throw invalid(`its ${BACKUP_FILE} cannot be read`); }
  if (!info || !Number.isInteger(info.schemaVersion) || typeof info.kind !== 'string') throw invalid(`its ${BACKUP_FILE} cannot be read`);
  if (info.schemaVersion > FORMAT || (info.storeSchema ?? 0) > 2) throw newer();
  if (info.files !== undefined && !(Array.isArray(info.files) && info.files.every(isFile))) throw invalid(`the file list in its ${BACKUP_FILE} cannot be read`);
  return info;
}

const damaged = (why: string) => new ConveroomError('backup_damaged', `The room store in this backup is damaged (${why}), so it was not restored. Use an earlier backup.`);
// The schema, then SQLite's own check of the whole file. Only for a copy: the check opens it.
export async function checkStore(path: string): Promise<void> {
  const schema = await storeSchema(path);
  if (schema === undefined) throw damaged('it is not a SQLite database');
  if (schema > 2) throw newer();
  if (schema !== 2) throw new ConveroomError('backup_invalid', `The room store in this backup has schema ${schema}, which this version does not read.`);
  let found: unknown;
  try {
    const db = new Database(path, { fileMustExist: true });
    try { found = db.pragma('integrity_check', { simple: true }); } finally { db.close(); }
  } catch (error) { found = error instanceof Error ? error.message : 'unknown error'; }
  if (found !== 'ok') throw damaged(String(found).split('\n').slice(0, 2).join(' ').trim());
}
// Removes every record of a kind that is not kept, with the stored command results, which only answer a retry of a command sent to the
// store the backup was made from. Returns how many records of each kind went.
export function pruneStore(path: string, keep: ReadonlySet<string>): Record<string, number> {
  const db = new Database(path, { fileMustExist: true });
  try {
    const counts = db.prepare('SELECT kind, COUNT(*) AS count FROM records GROUP BY kind').all() as { kind: string; count: number }[];
    const gone = counts.filter((row) => !keep.has(row.kind)), remove = db.prepare('DELETE FROM records WHERE kind=?');
    db.transaction(() => {
      for (const row of gone) remove.run(row.kind);
      db.exec('DELETE FROM idempotency');
    })();
    return Object.fromEntries(gone.map((row) => [row.kind, row.count]));
  } finally { db.close(); }
}

// Putting a prepared store in place. Its staging folder is inside the data folder, so each move is a rename on one volume, and
// moves.json is on disk before the first change. The new store is moved last: while it is still in the staging folder the restore
// has not happened, and undoRestore puts back whatever was moved.
export const STAGING = '.restore-';
const MOVES = 'moves.json';
interface Moves { aside?: string; old: string[]; fresh: string[] }
const isMoves = (value: unknown): value is Moves => Array.isArray((value as Moves | null)?.old) && Array.isArray((value as Moves).fresh);

export async function placeStore(dataDir: string, staging: string, aside: string, info: { kind: string; version: string }): Promise<string | undefined> {
  const there = (dir: string, names: string[]) => names.filter((name) => existsSync(join(dir, name)));
  const old = there(dataDir, [STORE_FILE + '-wal', STORE_FILE + '-shm', ARTEFACTS, STORE_FILE]), fresh = there(staging, [ARTEFACTS, STORE_FILE]);
  await writeFile(join(staging, MOVES), JSON.stringify({ ...(old.length ? { aside } : {}), old, fresh } satisfies Moves), { mode: 0o600, flush: true });
  if (old.length) {
    await mkdir(aside, { recursive: true, mode: 0o700 });
    await writeFile(join(aside, BACKUP_FILE), JSON.stringify({ schemaVersion: FORMAT, ...info, createdAt: Date.now() } satisfies BackupInfo) + '\n', { mode: 0o600 });
  }
  for (const name of old) await rename(join(dataDir, name), join(aside, name));
  for (const name of fresh) await rename(join(staging, name), join(dataDir, name));
  return old.length ? aside : undefined;
}

// Clears what a restore left behind, putting the data folder back as it was unless the new store was already in place. Only for a
// caller that knows no other process uses the data folder. Each step can be repeated, so an undo that was cut short is finished here.
export async function undoRestore(dataDir: string): Promise<void> {
  for (const name of (await readdir(dataDir).catch(() => [] as string[])).filter((n) => n.startsWith(STAGING))) {
    const staging = join(dataDir, name);
    const moves = await readFile(join(staging, MOVES), 'utf8').then((text) => JSON.parse(text) as unknown).catch(() => undefined);
    if (isMoves(moves) && existsSync(join(staging, STORE_FILE))) {
      for (const n of moves.fresh)
        if (!existsSync(join(staging, n)) && existsSync(join(dataDir, n))) await rename(join(dataDir, n), join(staging, n));
      if (moves.aside) {
        for (const n of moves.old) if (existsSync(join(moves.aside, n))) await rename(join(moves.aside, n), join(dataDir, n));
        await rm(join(moves.aside, BACKUP_FILE), { force: true });
        await rmdir(moves.aside).catch(() => undefined);
      }
      // Gone before the folder is: with half the folder deleted, the list would take the data folder's own files for the new ones.
      await rm(join(staging, MOVES));
    }
    await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
