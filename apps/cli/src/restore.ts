import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { authority, installationAuthority } from '../../../packages/core/src/audit.js';
import { cancelTurn, handoff, type Permission } from '../../../packages/core/src/index.js';
import { ConveroomError, ENDED_ROOMS, type Actor, type Conductor, type Room, type Seat, type Store, type ToolArgs, type Turn } from '../../../packages/shared/src/contracts.js';
import { isProduct } from '../../../packages/shared/src/products.js';
import { ARTEFACTS, LAST_BACKUP, STAGING, checkStore, fileDigest, filesIn, placeStore, pruneStore, readBackupInfo, undoRestore } from '../../../packages/store/src/backup.js';
import { createStore } from '../../../packages/store/src/index.js';
import { OLD_STORE_FILE, STORE_FILE, snapshotDatabase } from '../../../packages/store/src/open.js';
import { importHistory } from './history.js';
import { assertCurrent, requireStopped } from './lifecycle.js';
import { VERSION } from './support.js';

// What a restore of a backup does with every kind of record. `restore`: comes back as it was, with the paths of Converoom's own files
// moved to this data folder. `settle`: comes back changed by settle() below. `drop`: does not come back, because it gives an agent or a
// person access, approves something without the owner, or describes files and processes that a backup does not hold.
// A kind that is not here is dropped too. tests/backup-restore.test.ts fails when the source writes a kind this does not name.
export const RESTORE_RULES: Record<string, 'restore' | 'settle' | 'drop'> = {
  identity: 'restore', setting: 'restore', preference: 'restore', team: 'restore', authority_audit: 'restore',
  // A credential that was revoked stays revoked.
  revoked: 'restore',
  interaction: 'restore', policy: 'restore', thread: 'restore', thread_summary: 'restore', pin: 'restore', directive: 'restore', plan: 'restore',
  conductor: 'restore', result: 'restore', session_context: 'restore', shared_artefact: 'restore', task: 'restore', manifest: 'restore',
  verification: 'restore', review: 'restore', candidate: 'restore', repo: 'restore',
  room: 'settle', seat: 'settle', turn: 'settle', permission: 'settle', round_robin: 'settle', attempt: 'settle', profile: 'settle',
  context_request: 'settle', context_content: 'settle',
  bridge: 'drop', push_bridge: 'drop', attachment: 'drop', opencode_withdrawal: 'drop', grant: 'drop', tool_rule: 'drop', approved_checks: 'drop',
  human_membership: 'drop', owner_consent: 'drop', invitation: 'drop', invitation_intent: 'drop', seat_seen: 'drop', seat_skip: 'drop',
  shared_oauth_request: 'drop', shared_oauth_code: 'drop', shared_oauth_access: 'drop', shared_oauth_refresh: 'drop', shared_oauth_revoked: 'drop',
  shared_browser_session: 'drop', remote_connection: 'drop', remote_proposal: 'drop',
  resource: 'drop', checkpoint: 'drop', command: 'drop', cleanup: 'drop', result_marks: 'drop', template: 'drop',
  // Without these, cleanup keeps every working copy until its room is exported again.
  exported: 'drop',
};
const KEPT = new Set(Object.keys(RESTORE_RULES).filter((kind) => RESTORE_RULES[kind] !== 'drop'));

const RUNTIME = { principalId: 'runtime' };
const UNFINISHED: Turn['status'][] = ['queued', 'dispatching', 'running', 'cancelling'];
// An attempt in one of these states says no more than the record of what was made: nothing runs in it and it keeps no paths from other work.
const SETTLED_ATTEMPTS = ['submitted', 'retained', 'released', 'superseded', 'removed'];
const CUT_TURN = 'The backup was made before this turn finished, so its answer is not in it';
const ASIDE = 'moved aside by a restore';
const CLOSED = 'Restored from a backup that was made while this room was still open. The agents\' working copies are not in a backup, so the room could not go on';
const MIRRORED = 'Restored from a backup. This is the local side of another person\'s room, and the connection to the other person\'s room is not restored';

// Records that name a file or folder Converoom made, by the fields that do. A project's own folder is never moved.
const PATHS: Record<string, string[]> = { repo: ['foundationPath'], manifest: ['dataPath'], attempt: ['path', 'basePath'], candidate: ['path'], verification: ['workspace'] };
function rebase(store: Store, dataDir: string) {
  const moved = (value: unknown) => {
    const kind = typeof value === 'string' ? basename(dirname(value)) : '';
    return kind === ARTEFACTS || kind === 'workspaces' ? join(dataDir, kind, basename(value as string)) : value;
  };
  for (const [kind, fields] of Object.entries(PATHS))
    for (const { id, value } of store.entries<ToolArgs>(kind)) {
      const next = { ...value, ...Object.fromEntries(fields.filter((f) => f in value).map((f) => [f, moved(value[f])])) };
      if (Array.isArray(next.exports)) next.exports = (next.exports as ToolArgs[]).map((e) => ({ ...e, briefPath: moved(e.briefPath) }));
      store.put(kind, id, next);
    }
}

// Makes the copied records true of a Converoom that has no agent running, no working copy and nobody else in its rooms.
function settle(store: Store): string[] {
  const closed: string[] = [], now = Date.now();
  for (const r of store.list<Room>('room')) {
    const turns = store.list<Turn>('turn', { roomId: r.id, status: UNFINISHED });
    // A room with its result stays open for the owner to ask for changes. Any other open room had agents at work or a step ahead.
    const finished = ENDED_ROOMS.includes(r.lifecycle) || (!r.remoteConnectionId && r.flow === 2 && r.lifecycle !== 'pausing' && !turns.length &&
      store.get<Conductor>('conductor', r.id)?.stage === 'done');
    for (const t of turns) cancelTurn(store, RUNTIME, t, CUT_TURN, 'restored_from_backup');
    for (const p of store.list<Permission>('permission', { roomId: r.id, status: ['pending'] })) {
      store.put('permission', p.id, { ...p, status: 'cancelled' });
      authority(store, RUNTIME, r, 'permission.cancelled', { requestId: p.id, action: p.action, scopeDigest: p.scopeDigest });
    }
    const seats = store.list<Seat>('seat', { roomId: r.id }), guests = seats.filter((s) => s.ownerId !== r.ownerId).map((s) => s.id);
    for (const s of seats)
      store.put('seat', s.id, { ...s, status: guests.includes(s.id) ? 'left' : s.status === 'busy' ? 'idle' : s.status,
        consent: s.consent && finished && !guests.includes(s.id) });
    if (r.hostSeatId && guests.includes(r.hostSeatId)) store.put('room', r.id, { ...store.get<Room>('room', r.id)!, hostSeatId: null });
    if (finished) continue;
    closed.push(r.title);
    store.put('room', r.id, { ...store.get<Room>('room', r.id)!, lifecycle: 'cancelled' });
    authority(store, RUNTIME, r, 'room.lifecycle', { lifecycle: 'cancelled', previous: r.lifecycle, reason: r.remoteConnectionId ? MIRRORED : CLOSED,
      handoff: handoff(store, r, turns) });
  }
  for (const { id, value } of store.entries<ToolArgs>('attempt'))
    if (!SETTLED_ATTEMPTS.includes(String(value.status))) store.put('attempt', id, { ...value, status: 'released', leaseExpiresAt: 0 });
  for (const { id, value } of store.entries<ToolArgs>('round_robin'))
    if (['proposed', 'running'].includes(String(value.status))) store.put('round_robin', id, { ...value, status: 'stopped' });
  // Approved check commands run only while their profile lasts, a day at most. A new plan registers its own.
  for (const { id, value } of store.entries<ToolArgs>('profile')) store.put('profile', id, { ...value, expiresAt: Math.min(Number(value.expiresAt), now) });
  for (const { id, value } of store.entries<ToolArgs>('context_request', { status: ['pending'] })) {
    store.put('context_request', id, { ...value, status: 'expired', decidedAt: now });
    store.remove('context_content', 'request:' + id);
  }
  return closed;
}

// The products whose own chats were connected, by the backup and by the registrations in this data folder. Neither can sign in now.
async function toConnect(store: Store, dataDir: string): Promise<string[]> {
  const connected = store.list<Actor & { product?: string; scope?: unknown; remoteConnectionId?: string }>('bridge')
    .filter((b) => b.product && !b.scope && !b.remoteConnectionId && !store.get('revoked', b.principalId)).map((b) => b.product!);
  const registered = (await readdir(join(dataDir, 'clients')).catch(() => [] as string[])).filter((name) => name.endsWith('.json')).map((name) => basename(name, '.json'));
  return [...new Set([...connected, ...registered])].filter(isProduct).sort();
}

const when = (at: number) => new Date(at).toLocaleString('en-AU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const listed = (names: string[]) => names.slice(0, 10).join('; ') + (names.length > 10 ? `; and ${names.length - 10} more` : '');

async function fromBackup(input: string, dataDir: string, staging: string): Promise<string[]> {
  const info = await readBackupInfo(input), source = join(input, STORE_FILE), file = join(staging, STORE_FILE);
  if (info.files ? !info.files.some((f) => f.path === STORE_FILE) : !existsSync(source))
    throw existsSync(join(input, OLD_STORE_FILE)) || info.files?.some((f) => f.path === OLD_STORE_FILE)
      ? new ConveroomError('backup_too_old', `This backup holds rooms from before 0.5.0, which this version does not read. To read them, install Converoom ${info.from ?? 'from before 0.5.0'} and put ${OLD_STORE_FILE} from the backup in its data folder.`)
      : new ConveroomError('backup_invalid', `${input} holds no room store.`);
  // Copied first and checked as copied, so what was checked is what is put in place.
  await mkdir(join(staging, ARTEFACTS));
  const files = info.files ? info.files.filter((f) => f.path === STORE_FILE || f.path.startsWith(ARTEFACTS + '/'))
    : (await filesIn(join(input, ARTEFACTS))).map((path) => ({ path: ARTEFACTS + '/' + path, sha256: undefined }));
  const wrong: string[] = [];
  for (const { path, sha256 } of files) {
    const from = join(input, path), to = join(staging, path);
    if (!(await lstat(from).catch(() => undefined))?.isFile()) { wrong.push(path); continue; }
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
    if (sha256 && await fileDigest(to) !== sha256) wrong.push(path);
  }
  if (wrong.length) throw new ConveroomError('backup_changed', `These files are missing or have changed since the backup was made: ${listed(wrong)}. It was not restored. Use another copy of this backup, or an earlier one.`);
  if (!info.files) snapshotDatabase(source, file);
  const storeDigest = await fileDigest(file);
  await checkStore(file);

  // Read before the credentials are dropped.
  const whole = createStore(file), agents = await toConnect(whole, dataDir).finally(() => whole.close());
  const dropped = pruneStore(file, KEPT), unknown = Object.keys(dropped).filter((kind) => !(kind in RESTORE_RULES));
  const store = createStore(file);
  try {
    const version = info.version ?? info.from, rooms = store.count('room');
    const closed = store.transaction(() => {
      rebase(store, dataDir);
      const titles = settle(store);
      // The store names the backup before this one, perhaps on another computer. The last one known now is the one being restored.
      if (info.createdAt && info.kind !== ASIDE) store.put('setting', LAST_BACKUP, { id: LAST_BACKUP, path: input, at: info.createdAt });
      else store.remove('setting', LAST_BACKUP);
      installationAuthority(store, store.get<Actor>('identity', 'human') ?? { kind: 'human', principalId: 'runtime', ownerId: 'runtime' }, 'store.restored', {
        from: basename(input), kind: info.kind, ...(version ? { version } : {}), ...(info.createdAt ? { madeAt: info.createdAt } : {}), storeDigest, rooms, closed: titles.length });
      return titles;
    });
    return [`Restored ${count(rooms, 'room')} from ${input}${version ? `, made by Converoom ${version}` : ''}${info.createdAt ? ' on ' + when(info.createdAt) : ''}.`,
      ...(closed.length ? [`${count(closed.length, 'room')} ${closed.length === 1 ? 'was' : 'were'} still open when the backup was made and came back closed, because agents' working copies are not in a backup: ${listed(closed.map((title) => `"${title}"`))}.`] : []),
      ...(unknown.length ? [`Left out ${count(unknown.reduce((n, kind) => n + dropped[kind]!, 0), 'record')} of a kind this version does not know: ${listed(unknown)}.`] : []),
      'Not restored, on purpose: agent connections, the people and invitations of shared rooms, connections to other people\'s rooms, and approvals that stand without you.',
      ...(agents.length ? [`Once Converoom runs, connect your agents again: ${agents.map((p) => 'converoom connect ' + p).join(', ')}.`] : [])];
  } finally { store.close(); }
}

async function fromExport(input: string, staging: string): Promise<string[]> {
  const file = join(staging, STORE_FILE);
  await importHistory(input, file);
  const store = createStore(file);
  try {
    const rooms = store.count('room');
    installationAuthority(store, store.get<Actor>('identity', 'human')!, 'store.restored', { from: basename(input), kind: 'room export', exportDigest: await fileDigest(input), rooms });
    return [`Restored ${count(rooms, 'room')} from ${input} as read-only history.`];
  } finally { store.close(); }
}

// Restores a backup folder or a room export into a data folder. Everything is prepared in a staging folder inside it, and the lock a
// running Converoom holds is held meanwhile, so an agent that starts Converoom on demand cannot make a store halfway.
export async function restore(input: string, dataDir: string, replace: boolean): Promise<string[]> {
  const kind = await stat(input).catch(() => { throw new ConveroomError('restore_input', `There is nothing to restore at ${input}. Give the folder of a backup or the file of a room export.`); });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await assertCurrent(dataDir);
  await requireStopped(dataDir);
  if (!replace && [STORE_FILE, OLD_STORE_FILE, ARTEFACTS].some((name) => existsSync(join(dataDir, name))))
    throw new ConveroomError('restore_target', `${dataDir} already holds rooms or their files. Add --replace to move them to its backups folder first, or give another folder with --data-dir. Nothing was changed.`);
  const lockPath = join(dataDir, 'runtime.lock'), lock = await open(lockPath, 'wx', 0o600);
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
    let lines: string[], aside: string | undefined;
    try {
      const staging = await mkdtemp(join(dataDir, STAGING));
      lines = kind.isDirectory() ? await fromBackup(input, dataDir, staging) : await fromExport(input, staging);
      aside = await placeStore(dataDir, staging, join(dataDir, 'backups', `replaced-${VERSION}-${Date.now()}`), { kind: ASIDE, version: VERSION });
    } catch (error) {
      // What this cannot put back now, the next start, restore, upgrade or recover does.
      await undoRestore(dataDir).catch(() => undefined);
      throw error;
    }
    await undoRestore(dataDir).catch(() => undefined);
    return [...lines, ...(aside ? [`The rooms and files that were here are in ${aside}. Nothing was deleted.`] : [])];
  } finally {
    await lock.close();
    await unlink(lockPath).catch(() => undefined);
  }
}
