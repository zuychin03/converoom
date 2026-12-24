import { mkdir, cp, realpath, stat } from 'node:fs/promises';
import { PRODUCT_IDS, PRODUCT_PROFILES, isProduct, type Product } from '../../../packages/shared/src/products.js';
import { openSignIn, updateProduct, type UpdateResult } from '../../../packages/adapters/src/update.js';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  allRoomEvents,
  scopeDigest,
  redactPublic,
  redactTransport,
} from '../../../packages/store/src/index.js';
import { STORE_FILE, openStore } from '../../../packages/store/src/open.js';
import { writeBackupInfo } from '../../../packages/store/src/backup.js';
import {
  advanceTurnPolicies,
  cancelTurn,
  createCore,
  exhaustBudgets,
  expirePollingTurns,
  visitingTurn,
  RESULT_EXPIRY_BATCH,
  RESULT_RETENTION_MS,
  roomTimeExhausted,
  settlePause,
  turnExecutionScope,
  type Permission,
  type Grant,
} from '../../../packages/core/src/index.js';
import {
  mountWorkspace,
  attemptEnvironment,
  type Attempt,
} from '../../../packages/workspace/src/index.js';
import { attemptTree } from '../../../packages/workspace/src/checkpoints.js';
import { contextPacket } from '../../../packages/core/src/threads.js';
import { applyDirectives, turnDirectives } from '../../../packages/core/src/directives.js';
import { startManaged, type ManagedSession } from '../../../packages/adapters/src/index.js';
import { canonicalRoot, processGone, watchLaunches, type Launched } from '../../../packages/adapters/src/process.js';
import { managedBridge } from '../../../packages/mcp/src/managed.js';
import { PLAN_TIMER_IS_THE_OWNERS } from '../../../packages/mcp/src/tools.js';
import { mountBuild } from './conductor.js';
import { openSystemFolder, pickSystemFolder } from './folders.js';
import { mountParticipant, type RemoteTransportFactory } from '../../../packages/remote/src/client.js';
import { currentTurnAuthority } from '../../../packages/core/src/membership.js';
import { authority, installationAuthority } from '../../../packages/core/src/audit.js';
import { isConnected, latestDiscovery, markConnected, runDiscovery } from '../../cli/src/discovery.js';
import { connectProduct } from '../../cli/src/connect.js';
import { VERSION } from '../../cli/src/support.js';
import { issueBridgeCredential, ownerIdentity, revokeBridgeCredential } from './bridges.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ConveroomError,
  ENDED_ROOMS,
  requiredString,
  type Runtime,
  type Actor,
  type Conductor,
  type Seat,
  type Turn,
  type Room,
  type ToolArgs,
} from '../../../packages/shared/src/contracts.js';
// Matches the ACP public output bound; Codex output is otherwise unbounded.
const RETAINED_ANSWER_BYTES = 1048576;
function retainAnswer(answer: string) {
  const bytes = Buffer.from(redactPublic(answer));
  let end = Math.min(bytes.length, RETAINED_ANSWER_BYTES);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString('utf8'), bytes: bytes.length, truncated: end < bytes.length };
}
export interface RuntimeOptions {
  tickMs?: number;
  startSession?: typeof startManaged;
  noScheduler?: boolean;
  remoteTickMs?: number;
  remoteTransport?: RemoteTransportFactory;
  remoteFetch?: FetchLike;
  checkpointBudget?: number;
  // The operating system's folder chooser and file manager. A test supplies its own, so no window opens.
  pickFolder?: () => Promise<string | undefined>;
  openFolder?: (path: string) => Promise<void>;
}
// A chooser the owner walked away from is closed, so the next one can open.
const PICK_LIMIT_MS = 300000;
// This run of the daemon. A turn carries it from its dispatch, so a later run can tell whether the daemon that started the turn's
// processes is gone. On Windows each of those processes sits under a supervisor that ends it when its daemon does.
const BOOT = { pid: process.pid, id: randomUUID(), at: Date.now() };
// How often turns without a confirmed stop are looked for, how soon one left by an earlier run is checked again (each time twice as
// long after, up to the limit, since a check can start a system command), and how long an adapter has to settle its prompt once every
// process of the turn has ended.
const STOP_SCAN_MS = 2000, STOP_RECHECK_MS = 5000, STOP_RECHECK_LIMIT_MS = 300000, SETTLE_MS = 2000;
type Held = { session?: ManagedSession; launched: Launched[] };
// P4: how many rooms that agents opened may be open at once. Each starts agents on the owner's plans without his click.
const CHAT_ROOMS = 3;
export async function createRuntime(
  dataDir: string,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const store = openStore(dataDir),
    core = createCore(store),
    workspace = mountWorkspace(core, dataDir, { checkpointBudget: options.checkpointBudget }),
    participant = mountParticipant(core, dataDir, options.remoteTransport, options.remoteFetch),
    build = mountBuild(core, workspace);
  const active = new Map<string, Held & { turn: Turn; cancelAt?: number; deadline?: () => number; endedAt?: number;
      // Ends the run where it waits for its agent, the run itself, whether its prompt was sent, whether its ending confirmed
      // the stop, and since when every process of the turn has been gone while the run had not returned.
      abort?: (e: Error) => void; run?: Promise<void>; promptSent?: boolean; confirmed?: boolean; goneAt?: number }>(),
    executions = new Set<Promise<void>>();
  // Turns that ended in this run of the daemon without their agent's stop being confirmed, with the processes started for each.
  const lingering = new Map<string, Held>();
  // Turns an earlier run of the daemon left that way, with when each was last checked and how long until the next check.
  const leftovers = new Map<string, { at: number; wait: number }>(), examining = new Set<string>();
  let stopsScannedAt = 0;
  let stopped = false,
    ticking = false,
    resultsExpiredAt = Date.now(),
    stopping: Promise<void> | undefined;
  const emit = (turn: Turn, type: string, data: ToolArgs) =>
    store.append(turn.roomId, type, 'runtime', data);
  const grant = (t: Turn) => {
    const current = store.get<Turn>('turn', t.id);
    if (!current || !currentTurnAuthority(store, current)) return false;
    const p = store.get<Permission>('permission', current.permissionRequestId ?? '');
    const g = store
      .list<Grant>('grant', { requestId: p?.id ?? '' })
      .find(
        (g) =>
          g.requestId === p?.id &&
          g.action === 'turn_execute' &&
          g.scopeDigest === p.scopeDigest &&
          g.expiresAt > Date.now(),
      );
    return (
      p &&
      g &&
      p.status === 'granted' &&
      p.expiresAt > Date.now() &&
      scopeDigest(p.scope) === p.scopeDigest &&
      scopeDigest(turnExecutionScope(current, store)) === p.scopeDigest
    );
  };
  // The longest a turn may run under the policy version it was queued with.
  // A room limit raised after the turn was requested reaches it, also while it runs; a lowered one applies from the next turn.
  // A shared room's turn keeps the budget its owner accepted.
  const turnMs = (t: Turn) => {
    const frozen = Number(store.get<{ policy: ToolArgs }>('policy', t.roomId + ':' + t.policyVersion)?.policy.maxTurnMs ?? 3600000);
    return t.remoteProposalId || t.maxTurnMs !== undefined ? frozen
      : Math.max(frozen, Number(store.get<Room>('room', t.roomId)?.policy.maxTurnMs ?? 0));
  };
  const permission = async (t: Turn, s: Seat, cwd: string, scope: ToolArgs) => {
    const actor: Actor = { kind: 'agent', principalId: s.principalId, ownerId: s.ownerId };
    const request = (await core.dispatch(actor, 'permission_request', {
      roomId: t.roomId,
      action: 'vendor_tool',
      // A discussion turn has no coding attempt to name its folder, so the request names it.
      scope: { turnId: t.id, product: s.product, ...(t.attemptId ? {} : { workspace: cwd }), request: redactPublic(scope) },
      summary: 'Native ' + s.product + ' tool needs approval',
      clientKey: randomUUID(),
    })) as Permission;
    const until = request.expiresAt;
    while (!stopped && Date.now() < until && store.get<Turn>('turn', t.id)?.status === 'running') {
      const p = store.get<Permission>('permission', request.id)!;
      if (!['pending', 'granted'].includes(p.status) || p.expiresAt <= Date.now()) break;
      if (
        p.status === 'granted' && store
          .list<Grant>('grant', { requestId: p.id })
          .some(
            (g) =>
              g.requestId === p.id &&
              g.scopeDigest === request.scopeDigest &&
              g.expiresAt > Date.now(),
          )
      )
        return true;
      await new Promise((r) => setTimeout(r, 250));
    }
    store.transaction(() => {
      const current = store.get<Permission>('permission', request.id);
      if (current?.status !== 'pending') return;
      const expired = current.expiresAt <= Date.now();
      store.put('permission', current.id, { ...current, status: expired ? 'expired' : 'cancelled' });
      const covered = { requestId: current.id, action: current.action, scopeDigest: current.scopeDigest };
      authority(store, { principalId: 'runtime' }, store.get<Room>('room', t.roomId)!, expired ? 'permission.expired' : 'permission.cancelled',
        expired ? { ...covered, expiresAt: current.expiresAt } : covered);
    });
    return false;
  };
  // A turn that passed its dispatch and ended uncertain, with nothing on record that its agent has stopped.
  const unconfirmed = (t: Turn) => t.status === 'uncertain' && !!t.dispatchBoundaryAt && !t.sessionStoppedAt && !t.stopConfirmed &&
    store.get<Seat>('seat', t.seatId)?.mode === 'managed' && (!t.attemptId || !workspace.stopped(t.attemptId));
  const setStopState = (turnId: string, state: NonNullable<Turn['stopState']>) => {
    const t = store.get<Turn>('turn', turnId);
    if (t && t.stopState !== state && !t.stopConfirmed) store.put('turn', t.id, { ...t, stopState: state });
  };
  // Records a stop that was not confirmed when the turn ended. From here the copy can be kept or released and the room can go on,
  // as after a stop confirmed in time. `by` is the runtime for what it proved, and the room owner for what he states.
  const confirmStop = (turnId: string, how: 'exited' | 'gone' | 'owner', by: Pick<Actor, 'principalId'> = { principalId: 'runtime' }) => store.transaction(() => {
    const t = store.get<Turn>('turn', turnId);
    if (!t || !(t.stopState || unconfirmed(t))) return undefined;
    const now = Date.now(), { stopState: _state, ...rest } = t;
    const next: Turn = { ...rest, sessionStoppedAt: now, stopConfirmed: { at: now, how, by: by.principalId } };
    store.put('turn', t.id, next);
    const at = t.attemptId ? store.get<Attempt>('attempt', t.attemptId) : undefined;
    if (at && !store.list<Turn>('turn', { roomId: t.roomId, status: ['uncertain'] }).some((v) => v.id !== t.id && v.attemptId === at.id && v.stopState))
      store.put('attempt', at.id, { ...at, processStoppedAt: now });
    const seat = store.get<Seat>('seat', t.seatId);
    if (seat && ['degraded', 'busy'].includes(seat.status) && ![...active.values()].some((v) => v.turn.seatId === seat.id))
      store.put('seat', seat.id, { ...seat, status: 'idle' });
    authority(store, by, store.get<Room>('room', t.roomId)!, 'turn.stop_confirmed', { turnId: t.id, seatId: t.seatId,
      ...(t.attemptId ? { attemptId: t.attemptId } : {}), how, ...(how === 'owner' ? { statement: true } : {}) });
    lingering.delete(t.id);
    leftovers.delete(t.id);
    settlePause(store, t.roomId);
    return next;
  });
  // Whether the daemon that ran a turn is gone. It is when this process has its pid under another identity, or when no process
  // has that pid, or the one that has it was created after that daemon wrote its identity down.
  const daemonGone = async (boot: NonNullable<Turn['boot']>) => boot.id !== BOOT.id && (boot.pid === process.pid || await processGone(boot.pid, boot.at));
  // A turn from an earlier run. On Windows the end of its daemon ended its processes. Otherwise each process written down for it
  // must be gone; with none written down, nothing is proved.
  const examine = async (turnId: string) => {
    examining.add(turnId);
    try {
      const t = store.get<Turn>('turn', turnId), workers = t?.workers ?? [];
      if (!t?.stopState || !t.boot) return void leftovers.delete(turnId);
      const gone = (process.platform === 'win32' && await daemonGone(t.boot)) ||
        (workers.length > 0 && (await Promise.all(workers.map((w) => processGone(w.pid, w.at)))).every(Boolean));
      if (stopped) return;
      if (gone) confirmStop(turnId, 'gone');
      else setStopState(turnId, 'unknown');
    } catch {
      setStopState(turnId, 'unknown');
    } finally {
      examining.delete(turnId);
      const checked = leftovers.get(turnId);
      if (checked) leftovers.set(turnId, { at: Date.now(), wait: checked.at ? Math.min(checked.wait * 2, STOP_RECHECK_LIMIT_MS) : STOP_RECHECK_MS });
    }
  };
  const watchStops = () => {
    const now = Date.now();
    for (const [turnId, held] of lingering) {
      if (held.launched.length && held.launched.every((p) => p.exited())) confirmStop(turnId, 'exited');
      else setStopState(turnId, held.launched.some((p) => !p.exited()) ? 'alive' : 'unknown');
    }
    // An adapter settles its prompt when its agent's process ends. One that has not, with every process of the turn gone, is ended
    // here, so the run records what it finds and a paused room is not left waiting for it.
    for (const entry of active.values()) {
      if (!entry.promptSent || !entry.launched.length || !entry.launched.every((p) => p.exited())) delete entry.goneAt;
      else if (now - (entry.goneAt ??= now) > SETTLE_MS) entry.abort?.(new ConveroomError('vendor_disconnected', 'Native process disconnected'));
    }
    if (now - stopsScannedAt >= STOP_SCAN_MS) {
      stopsScannedAt = now;
      // Open rooms, and any room with a copy that is still locked: its paths stay reserved whatever became of the room.
      const rooms = new Set([...store.list<Room>('room').filter((r) => !ENDED_ROOMS.includes(r.lifecycle)).map((r) => r.id),
        ...store.list<Attempt>('attempt', { status: ['quarantined', 'uncertain'] }).map((at) => at.roomId)]);
      for (const roomId of rooms)
        for (const t of store.list<Turn>('turn', { roomId, status: ['uncertain'] })) {
          if (active.has(t.id) || lingering.has(t.id)) continue;
          if (!t.stopState) {
            if (!unconfirmed(t)) continue;
            // A record with no daemon written on it is from before these were kept, and only its owner's word can settle it.
            store.put('turn', t.id, { ...t, stopState: t.boot ? 'checking' : 'unknown' });
          }
          if (t.boot && !leftovers.has(t.id)) leftovers.set(t.id, { at: 0, wait: 0 });
        }
    }
    for (const [turnId, checked] of leftovers) if (!examining.has(turnId) && now - checked.at >= checked.wait) void examine(turnId);
  };
  const execute = async (t: Turn, s: Seat) => {
    const entry = active.get(t.id)!;
    const halted = new Promise<never>((_, reject) => { entry.abort = reject; });
    halted.catch(() => {});
    // Each process an adapter starts for the turn is known here as it starts, and written on the turn.
    const seen = (started: Launched) => {
      entry.launched.push(started);
      try {
        const current = store.get<Turn>('turn', t.id);
        if (current) store.put('turn', t.id, { ...current, workers: entry.launched.filter((p) => !p.exited()).slice(-32).map(({ pid, at }) => ({ pid, at })) });
      } catch { /* The store closes when the daemon stops, which ends the process too. */ }
    };
    let attempt: Attempt | undefined;
    let bridge: Awaited<ReturnType<typeof managedBridge>> | undefined;
    let nativeStartupBegan = false, promptSent = false, startupStopped = false, attemptRan = false;
    let unpublished: string | undefined;
    // P5: the tokens the vendor reported for the turn go on its record, and with how long it ran on the event that ends it.
    const reported = () => { const usage = entry.session?.usage?.(); return usage ? { usage } : {}; };
    const spent = (current: Turn) => ({ ...(current.startedAt ? { durationMs: Date.now() - current.startedAt } : {}), ...reported() });
    try {
      let cwd = join(dataDir, 'sessions', s.id);
      await mkdir(cwd, { recursive: true });
      if (t.remoteProposalId) await participant.admit(t);
      if (t.attemptId) {
        attempt = store.get<Attempt>('attempt', t.attemptId);
        if (
          !attempt ||
          attempt.roomId !== t.roomId ||
          attempt.seatId !== s.id ||
          !['ready', 'completed'].includes(attempt.status) ||
          attempt.leaseExpiresAt < Date.now() ||
          store.get<ToolArgs>('task', attempt.roomId + ':' + attempt.taskId)?.generation !==
            attempt.generation ||
          (await canonicalRoot(attempt.path)) !==
            (await canonicalRoot(join(dataDir, 'workspaces', attempt.id)))
        )
          throw new ConveroomError('worker_binding', 'Managed worker attempt binding is invalid');
        const p = store.get<{ generatedPaths: string[] }>('profile', attempt.profileId)!;
        if ((await attemptTree(attempt.path, p.generatedPaths)).digest !== (attempt.treeDigest ?? attempt.effectiveBase))
          throw new ConveroomError('worker_binding', 'Workspace changed since its last checkpoint');
        cwd = attempt.path;
        const attemptId = attempt.id;
        store.transaction(() => {
          const current = store.get<Attempt>('attempt', attemptId);
          if (!current || !['ready', 'completed'].includes(current.status) || current.leaseExpiresAt < Date.now() ||
            current.generation !== attempt!.generation ||
            store.get<ToolArgs>('task', current.roomId + ':' + current.taskId)?.generation !== current.generation)
            throw new ConveroomError('worker_binding', 'Attempt changed while checking its source');
          attempt = current;
          store.put('attempt', attemptId, { ...current, processStoppedAt: undefined });
        });
      }
      const here = dirname(fileURLToPath(import.meta.url));
      const cli = [join(here, 'cli.js'), resolve(here, '../../../dist/cli.js')].find(existsSync);
      if (!cli) throw new ConveroomError('runtime_missing', 'Build or repair the compiled room bridge');
      bridge = await managedBridge(core, dataDir, cli, s, t, attempt?.generation);
      if (stopped || !grant(t) || store.get<Room>('room', t.roomId)?.lifecycle !== 'active' ||
        !store.get<Seat>('seat', s.id)?.consent || store.get<Turn>('turn', t.id)?.status !== 'dispatching' ||
        (t.requestedBy && store.get('revoked', t.requestedBy)))
        throw new ConveroomError('local_admission', 'Local execution approval changed before native startup', 409);
      nativeStartupBegan = true;
      const server = bridge.server, env = attempt ? attemptEnvironment(attempt.id) : {};
      const starting = watchLaunches(seen, () => (options.startSession ?? startManaged)(
        s.product,
        cwd,
        (scope) => permission(t, s, cwd, scope),
        env,
        !attempt,
        server,
        t.profile,
        typeof store.get<Room>('room', t.roomId)?.projectDir === 'string' ? [store.get<Room>('room', t.roomId)!.projectDir!] : [],
      ));
      const session = await Promise.race([starting, halted]).catch((e: unknown) => {
        // A session that arrives after the turn was stopped is closed at once.
        void starting.then((late) => late.close().catch(() => false), () => {});
        throw e;
      });
      entry.session = session;
      const admittedAttempt = attempt ? store.get<Attempt>('attempt', attempt.id) : undefined;
      if (
        stopped ||
        !t.requestedBy ||
        store.get('revoked', t.requestedBy) ||
        !grant(t) ||
        store.get<Room>('room', t.roomId)?.lifecycle !== 'active' ||
        !store.get<Seat>('seat', s.id)?.consent ||
        store.get<Turn>('turn', t.id)?.status !== 'dispatching' ||
        (attempt && (!admittedAttempt || !['ready', 'completed'].includes(admittedAttempt.status) ||
          admittedAttempt.leaseExpiresAt < Date.now() ||
          admittedAttempt.generation !== attempt.generation ||
          store.get<ToolArgs>('task', attempt.roomId + ':' + attempt.taskId)?.generation !== attempt.generation))
      ) {
        const current = store.get<Turn>('turn', t.id)!;
        if (['dispatching', 'cancelling'].includes(current.status)) store.put('turn', t.id, { ...current, status: 'cancelled' });
        return;
      }
      store.put('seat', s.id, {
        ...s,
        sessionId: session.id,
        status: 'busy',
        capabilities: { ...s.capabilities, probed: session.capabilities },
      });
      store.put('turn', t.id, {
        ...store.get<Turn>('turn', t.id)!,
        status: 'running',
        sessionId: session.id,
        startedAt: Date.now(),
        ...(session.profile ? { applied: session.profile } : {}),
      });
      if (attempt) {
        attempt = { ...admittedAttempt!, status: 'running', sessionId: session.id,
          wallDeadline: Date.now() + turnMs(t), leaseExpiresAt: Date.now() + 60000 };
        store.put('attempt', attempt.id, attempt);
        attemptRan = true;
      }
      emit(t, 'turn.started', {
        turnId: t.id,
        sessionId: session.id,
        newManagedSession: true,
        workspace: cwd,
        containment: 'trusted-local advisory',
        mcpInjected: true,
        ...(t.profile ? { profile: t.profile } : {}),
        ...(session.profile ? { applied: session.profile } : {}),
      });
      const room = store.get<Room>('room', t.roomId)!;
      // A remote proposal already carries the shared room's objective and context; the local proxy room has neither.
      const directives = t.remoteProposalId ? [] : turnDirectives(store, t);
      const prompt = t.remoteProposalId ? t.prompt : contextPacket(store, room, t, directives);
      applyDirectives(store, t, directives);
      const frozen = store.get<{ policy: ToolArgs }>(
        'policy',
        room.id + ':' + t.policyVersion,
      )!.policy;
      const remoteDeadline = t.remoteProposalId ? participant.deadline(t.remoteProposalId) : undefined;
      const max = attempt
        ? attempt.wallDeadline - Date.now()
        : Math.min(Number(frozen.maxTurnMs), t.maxTurnMs ?? Number(frozen.maxTurnMs),
          remoteDeadline === undefined ? Infinity : Math.max(0, remoteDeadline - Date.now()));
      const begun = Date.now(), first = begun + max;
      entry.deadline = () => t.remoteProposalId || t.maxTurnMs !== undefined ? first : Math.max(first, begun + turnMs(t));
      let timer: NodeJS.Timeout | undefined;
      promptSent = entry.promptSent = true;
      const answer = await Promise.race([
        watchLaunches(seen, () => session.prompt(prompt)),
        halted,
        new Promise<never>((_, reject) => {
          // Read again when it is reached: the owner may have raised the room's turn limit meanwhile.
          const arm = () => {
            const left = entry.deadline!() - Date.now();
            if (left > 0) timer = setTimeout(arm, left);
            else reject(new ConveroomError('turn_timeout', 'Turn wall-time exceeded'));
          };
          arm();
        }),
      ]).finally(() => clearTimeout(timer));
      const current = store.get<Turn>('turn', t.id)!;
      if (current.status === 'cancelling') {
        store.put('turn', t.id, { ...current, status: 'cancelled', ...reported() });
        emit(t, 'turn.cancelled', { turnId: t.id, ...spent(current) });
      } else if (current.status === 'running' && currentTurnAuthority(store, current) && store.get<Room>('room', t.roomId)?.lifecycle === 'active') {
        unpublished = answer;
        const response = await core.dispatch(
          { kind: 'agent', principalId: s.principalId, ownerId: s.ownerId },
          'room_post',
          {
            roomId: t.roomId,
            text: answer || '[Agent returned no public answer]',
            ...(t.interactionId ? { replyToId: t.interactionId } : {}),
            clientKey: 'turn-reply:' + t.id,
          },
        ) as { id: string };
        unpublished = undefined;
        store.put('turn', t.id, { ...current, status: 'completed', completedAt: Date.now(), responseEventId: response.id, ...reported() });
        emit(t, 'turn.completed', { turnId: t.id, ...spent(current) });
      } else if (current.status === 'running') {
        store.put('turn', t.id, { ...current, status: 'uncertain', error: 'Turn authority withdrawn before publication' });
        emit(t, 'turn.uncertain', { turnId: t.id });
      }
    } catch (e) {
      // An adapter that refused at startup and saw its process exit leaves nothing running.
      if (!entry.session && (e as { stopped?: unknown }).stopped === true) startupStopped = true;
      const current = store.get<Turn>('turn', t.id)!;
      const message = redactPublic(e instanceof Error ? e.message : 'Vendor failure');
      const code = e instanceof ConveroomError ? e.code : undefined;
      // Past the dispatch boundary only a confirmed cancellation, the vendor's final outcome or the adapter's proof that
      // the prompt never started is known; a timeout or disconnect after sending may have executed.
      const known = !promptSent || unpublished !== undefined || code === 'cancelled' || code === 'vendor_turn_failed' ||
        (e as { notStarted?: unknown }).notStarted === true;
      const status =
        current.status === 'uncertain' ? 'uncertain'
          : current.status === 'cancelled' || (current.status === 'cancelling' && (!promptSent || code === 'cancelled')) ? 'cancelled'
            : known ? 'failed' : 'uncertain';
      const failure = unpublished
        ? e instanceof ConveroomError ? e.code : 'publication_failed'
        : /quota|rate.limit|usage.limit/i.test(message)
          ? 'quota_exhausted'
          : /auth|login|subscription/i.test(message)
            ? 'authentication'
            : e instanceof ConveroomError
              ? e.code
              : 'provider_error';
      store.put('turn', t.id, {
        ...current,
        status,
        error: unpublished ? 'Answer retained, not posted: ' + message : message,
        failure,
        repair: unpublished
          ? 'The answer is kept in this turn record and was not posted. Include it in the handoff.'
          : status === 'uncertain'
            ? 'The agent may have acted before this stopped. Inspect the room and workspace before requesting it again; nothing is rerun automatically.'
            : failure === 'profile_unsupported'
              ? 'Nothing was sent to the agent. Change or clear the seat\'s model and effort, then request the turn again.'
              : 'Work preserved. Wait, sign in natively or explicitly reassign. No API/provider fallback.',
        ...(unpublished ? { retainedAnswer: retainAnswer(unpublished) } : {}),
        ...reported(),
      });
      emit(t, 'turn.' + status, { turnId: t.id, error: message, failure, ...(unpublished ? { answerRetained: true } : {}), ...spent(current) });
      // A turn refused before its agent started in the clone locks the attempt. One that ran is settled below, where its work
      // is kept once its process stop is confirmed.
      if (attempt && !attemptRan) {
        store.put('attempt', attempt.id, {
          ...store.get<Attempt>('attempt', attempt.id)!,
          status: 'quarantined',
        });
        await workspace.revoke(attempt.id);
      }
    } finally {
      let credentialCleanupFailed = false;
      try { await bridge?.revoke(); } catch { credentialCleanupFailed = true; }
      const confirmed = entry.session ? await entry.session.close().catch(() => false) : !nativeStartupBegan || startupStopped;
      entry.confirmed = confirmed;
      // A turn that ended uncertain before any agent was started has nothing left running either.
      if (confirmed && (entry.session || store.get<Turn>('turn', t.id)?.status === 'uncertain'))
        store.put('turn', t.id, { ...store.get<Turn>('turn', t.id)!, sessionStoppedAt: Date.now() });
      const seat = store.get<Seat>('seat', s.id)!;
      store.put('seat', s.id, { ...seat, status: seat.status === 'left' ? 'left' : confirmed ? 'idle' : 'degraded' });
      if (attempt && confirmed) {
        const current = store.get<Attempt>('attempt', attempt.id)!;
        const ended = store.get<Turn>('turn', t.id);
        const completed = ended?.status === 'completed';
        // A turn that ran and then failed, was cancelled or reached its limit keeps what it changed. Its process has stopped,
        // so nothing else writes to the clone: the work is saved as a checkpoint and the attempt stays open.
        const kept = !completed && attemptRan && current.status === 'running';
        const submissionDeadline = Date.now() + 1800000;
        store.put('attempt', attempt.id, { ...current, processStoppedAt: Date.now(),
          ...(completed || kept ? { status: 'checkpointing', submissionDeadline,
            leaseExpiresAt: submissionDeadline } : {}) });
        if (completed || kept) await workspace.checkpoint(attempt.id, t.id);
        const last = store.get<Turn & { failure?: string }>('turn', t.id)!;
        if (kept && ['failed', 'uncertain'].includes(last.status)) {
          const saved = store.get<Attempt>('attempt', attempt.id)!;
          const seq = saved.checkpointSeq && store.get<{ status: string }>('checkpoint', saved.id + ':' + saved.checkpointSeq)?.status === 'kept'
            ? saved.checkpointSeq : 0;
          store.put('turn', t.id, { ...last, repair: saved.treeDigest === ''
            ? 'Its work is still in the clone but could not be saved as a checkpoint. Submit it or release the reservation.'
            : 'Its work so far is kept in the clone' + (seq ? ' as checkpoint ' + seq : '') + '. Continue coding, submit it or hand it over.' +
              (last.failure === 'turn_timeout' ? ' Raise the turn limit under Change limits first if it needs longer.' : '') });
        }
      }
      if (!confirmed) {
        const current = store.get<Turn>('turn', t.id)!;
        store.put('turn', t.id, {
          ...current,
          status: 'uncertain',
          error: 'Managed process stop not confirmed',
        });
        if (attempt) {
          store.put('attempt', attempt.id, {
            ...store.get<Attempt>('attempt', attempt.id)!,
            status: 'quarantined',
          });
          await workspace.revoke(attempt.id);
        }
        // The run has returned, so every process it started is known. The tick asks them again until all have ended.
        lingering.set(t.id, { session: entry.session, launched: entry.launched });
        setStopState(t.id, entry.launched.some((p) => !p.exited()) ? 'alive' : entry.launched.length ? 'checking' : 'unknown');
      }
      if (credentialCleanupFailed)
        emit(t, 'bridge.cleanup_needed', { turnId: t.id, repair: 'Inspect the inactive bridge credential file' });
      active.delete(t.id);
    }
  };
  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      store.transaction(() => expirePollingTurns(store));
      watchStops();
      for (const r of store.list<Room>('room')) {
        if (roomTimeExhausted(r) && !r.exhaustedBudgets?.includes('time')) exhaustBudgets(store, r.id);
        settlePause(store, r.id);
        advanceTurnPolicies(store, r.id);
        core.conductor.advance(r.id);
        core.conductor.tell(r.id, runtime.url);
        build.drive(r.id);
      }
      if (Date.now() - resultsExpiredAt >= 3600000) {
        resultsExpiredAt = Date.now();
        const before = resultsExpiredAt - RESULT_RETENTION_MS;
        const results = store.expireResults(before, RESULT_EXPIRY_BATCH), journal = workspace.expireJournal(before, RESULT_EXPIRY_BATCH);
        // A full batch may leave more expired entries, so the next tick continues.
        if (results === RESULT_EXPIRY_BATCH || journal === RESULT_EXPIRY_BATCH) resultsExpiredAt = 0;
      }
      for (const at of store.list<Attempt>('attempt', { status: ['quarantined', 'uncertain'] }))
        if (['quarantined', 'uncertain'].includes(at.status)) await workspace.revoke(at.id);
      for (const at of store.list<Attempt>('attempt', { status: ['ready', 'running'] }))
        if (['ready', 'running'].includes(at.status)) {
          const running = [...active.values()].find((v) => v.turn.attemptId === at.id);
          const wallDeadline = Math.max(at.wallDeadline, running?.deadline?.() ?? 0);
          const live = running && ['dispatching', 'running', 'cancelling'].includes(String(store.get<Turn>('turn', running.turn.id)?.status));
          if (running && !live) running.endedAt ??= Date.now();
          if (running && live && wallDeadline > Date.now())
            store.put('attempt', at.id, {
              ...at,
              wallDeadline,
              leaseExpiresAt: Math.min(Date.now() + 60000, wallDeadline),
            });
          // A turn that has just ended or reached its limit is settled where it ran, which keeps its work once its process
          // has stopped. One whose process is still not confirmed stopped a minute later is locked here instead.
          else if (at.leaseExpiresAt < Date.now() && !(running && Date.now() < (running.endedAt ?? at.wallDeadline) + 60000)) {
            store.put('attempt', at.id, { ...at, status: 'quarantined' });
            store.put('resource', at.resourceId, {
              ...(store.get('resource', at.resourceId) as ToolArgs),
              status: 'quarantined',
            });
            await workspace.revoke(at.id);
          }
        }
      for (const entry of active.values()) {
        const current = store.get<Turn>('turn', entry.turn.id);
        if (current && !currentTurnAuthority(store, current) && ['dispatching', 'running'].includes(current.status)) {
          store.put('turn', current.id, { ...current, status: 'uncertain', error: 'Turn authority withdrawn; process stop unconfirmed' });
          emit(current, 'turn.uncertain', { turnId: current.id });
        }
        if (current && (['cancelling', 'uncertain', 'cancelled'].includes(current.status) || !currentTurnAuthority(store, current)) && entry.session) {
          if (!entry.cancelAt) {
            entry.cancelAt = Date.now();
            void entry.session.cancel().catch(() => {});
          } else if (Date.now() - entry.cancelAt > 10000)
            store.put('seat', entry.turn.seatId, {
              ...store.get<Seat>('seat', entry.turn.seatId)!,
              status: 'degraded',
            });
        }
      }
      for (const t of store.list<Turn>('turn', { status: ['queued'] })) {
        if (!currentTurnAuthority(store, t)) {
          store.transaction(() =>
            cancelTurn(store, { principalId: 'runtime' }, t, 'Requester revoked or unknown', 'requester_revoked'),
          );
          continue;
        }
        if (exhaustBudgets(store, t.roomId)) continue;
        const room = store.get<Room>('room', t.roomId),
          seat = store.get<Seat>('seat', t.seatId);
        if (
          !room ||
          !seat ||
          room.lifecycle !== 'active' ||
          seat.status === 'left' ||
          seat.mode !== 'managed' ||
          !seat.consent ||
          !grant(t)
        )
          continue;
        if (t.attemptId) {
          const attempt = store.get<Attempt>('attempt', t.attemptId);
          if (!attempt || !['ready', 'completed'].includes(attempt.status) || attempt.leaseExpiresAt < Date.now() ||
            store.get<ToolArgs>('task', t.roomId + ':' + attempt.taskId)?.generation !== attempt.generation)
            continue;
        }
        // A turn a conducted room asked of another owner's seat runs on that owner's computer, and takes none of this one's capacity.
        const polling = store.list<Turn>('turn', { status: ['running', 'cancelling'] }).filter((v) =>
          store.get<Seat>('seat', v.seatId)?.mode === 'polling' && !visitingTurn(store, v));
        if (
          // A conducted room runs its whole team at once in a discussion round; other rooms keep two turns across the runtime.
          active.size + polling.length >= (room.flow === 2 ? 5 : 2) ||
          [...active.values()].filter((v) => v.turn.roomId === room.id).length +
            polling.filter((v) => v.roomId === room.id).length >= Number(room.policy.maxActiveTurns) ||
          [...active.values()].some((v) => v.turn.seatId === seat.id)
        )
          continue;
        const previous = store
          .list<ToolArgs>('turn', { seatId: seat.id })
          .filter((v) => v.completedAt)
          .reduce((last, v) => Math.max(last, Number(v.completedAt)), 0);
        if (Date.now() - previous < Number(room.policy.cooldownMs)) continue;
        if (stopped) break;
        store.put('turn', t.id, { ...t, status: 'dispatching', dispatchBoundaryAt: Date.now(), boot: BOOT });
        emit(t, 'turn.dispatching', { turnId: t.id });
        const entry: NonNullable<ReturnType<typeof active.get>> = { turn: t, launched: [] };
        active.set(t.id, entry);
        const execution = entry.run = execute(t, seat);
        executions.add(execution);
        void execution.finally(() => executions.delete(execution));
      }
    } finally {
      ticking = false;
    }
  };
  const humanOwner = (a: Actor, what: string) => {
    if (a.kind !== 'human') throw new ConveroomError('human_required', 'Only the owner can ' + what, 403);
    core.requireOwner(a);
  };
  // FR-62: a scan launches each installed vendor briefly, so it runs only when the owner asks; agents read the latest result.
  core.register('adapter_discover', async (a, x) => {
    if (x.refresh === true) humanOwner(a, 'run discovery');
    return { discovery: x.refresh === true ? await runDiscovery(dataDir) : latestDiscovery(dataDir) };
  });
  // Each vendor's own updater, started only by the owner's click, one agent after another. An agent with a turn in progress is left alone:
  // replacing its program under a running session could break the turn.
  // The folder a room's agents may read, such as the project under discussion. Only the owner names it, for a room on this computer.
  // V2: one command opens a conducted room. The folder is registered first, so one that cannot be used is refused before any agent starts.
  type Member = { product?: unknown; name?: unknown; model?: unknown; effort?: unknown; lead?: unknown };
  const teamSeats = (team: unknown) => {
    if (!Array.isArray(team) || team.some((m) => !m || typeof m !== 'object'))
      throw new ConveroomError('invalid_argument', 'Choose the agents for the team');
    return (team as Member[]).map((m) => ({ product: m.product, mode: 'managed', role: m.lead === true ? 'host' : 'member',
      ...(typeof m.name === 'string' && m.name.trim() ? { name: m.name } : {}),
      ...(m.model || m.effort ? { profile: { ...(m.model ? { model: m.model } : {}), ...(m.effort ? { effort: m.effort } : {}) } } : {}) }));
  };
  const projectFolder = (x: ToolArgs) => {
    const folder = typeof x.projectDir === 'string' && x.projectDir.trim() ? x.projectDir.trim() : undefined;
    if (folder && !isAbsolute(folder)) throw new ConveroomError('project_folder', 'Give the full path of the project folder');
    return folder;
  };
  // The room is created in one go once its folder is registered: `before` runs with nothing awaited between it and the room's creation,
  // and `seated` right after, before the runtime's next tick can start the discussion.
  const openRoom = async (by: Actor, x: ToolArgs, seats: ToolArgs[], folder: string | undefined, before = () => {}, seated: (room: Room) => Promise<void> = async () => {}) => {
    const goal = requiredString(x, 'goal', 8000);
    const type = x.resultType ?? undefined;
    if (type !== undefined && type !== 'debate' && type !== 'answer' && type !== 'build')
      throw new ConveroomError('invalid_argument', 'A room delivers a debate summary (debate), a written answer (answer) or a code change (build)');
    if (type === 'build' && !folder) throw new ConveroomError('project_folder', 'A code change needs a project folder. Choose the Git project the team builds in', 409);
    // A debate or answer room only reads its folder, so the folder need not be a Git project and is not registered as one.
    const repo = folder && type !== 'debate' && type !== 'answer'
      ? await core.dispatch(by, 'repo_register', { path: folder, clientKey: 'room-open:' + randomUUID() }) as { id: string } : undefined;
    before();
    const room = await core.dispatch(by, 'room_create', { goal, seats, workflow: repo ? 'coding' : 'discussion', ...(type ? { resultType: type } : {}),
      ...(typeof x.title === 'string' && x.title.trim() ? { title: x.title } : {}),
      ...(x.planTimerMs === undefined || x.planTimerMs === null ? {} : { planTimerMs: x.planTimerMs }),
      ...(x.discussionRounds === undefined || x.discussionRounds === null ? {} : { discussionRounds: x.discussionRounds }), ...(repo ? { repoId: repo.id } : {}) }) as Room;
    await seated(room);
    if (folder) await core.dispatch(by, 'room_project_set', { roomId: room.id, path: folder });
    return store.get<Room>('room', room.id)!;
  };
  // P4: an agent in the owner's own chat opens a conducted room. Converoom starts every agent of the team itself, the lead included, and
  // the chat takes an observer's seat: it reads, hears when the owner is needed, and can approve nothing. The room is created as the
  // installation's owner, whose identity the store keeps, so its conductor acts as him exactly as in a room he opened himself.
  const chatAnswer = (room: Room, con: Conductor) => ({
    roomId: room.id, title: room.title, seatId: con.opener!.seatId,
    ...(runtime.url ? { appUrl: runtime.url + '/?room=' + encodeURIComponent(room.id) } : {}),
    team: store.list<Seat>('seat', { roomId: room.id }).filter((s) => s.mode === 'managed' && s.role !== 'observer' && s.status !== 'left')
      .map((s) => ({ seatId: s.id, name: s.name, product: s.product, ...s.profile, ...(s.id === room.hostSeatId ? { lead: true } : {}) })),
    note: room.resultType === 'debate'
      ? 'The agents now discuss the goal, the lead writes a summary and the other agents check how it describes them. A debate room has no plan, so nothing waits for the owner\'s approval.'
      : 'The agents now discuss the goal and the lead writes a plan. The plan then waits for the owner\'s approval in Converoom, which only the owner can give.',
  });
  const openFromChat = async (a: Actor, x: ToolArgs) => {
    const me = ownerIdentity(store);
    const lines = store.list<Actor & { product?: string; scope?: unknown; remoteConnectionId?: string }>('bridge').filter((b) => b.principalId === a.principalId);
    const product = lines[0]?.product;
    if (!product || !isProduct(product) || a.ownerId !== me.ownerId ||
      lines.some((b) => b.kind !== 'agent' || b.ownerId !== me.ownerId || b.scope || b.remoteConnectionId))
      throw new ConveroomError('forbidden', 'Only an agent the owner connected to this Converoom can open a room, and only from its own chat', 403);
    requiredString(x, 'goal', 8000);
    // A room opened from a chat always waits for the owner: a timer would let the agent that opened it approve its own room's plan.
    if (x.planTimerMs !== undefined) throw new ConveroomError('human_required', PLAN_TIMER_IS_THE_OWNERS, 403);
    const key = requiredString(x, 'clientKey', 256), opened = () => store.list<Conductor>('conductor').filter((c) => c.opener);
    const again = opened().find((c) => c.opener!.principalId === a.principalId && c.opener!.key === key);
    if (again) return chatAnswer(store.get<Room>('room', again.roomId)!, again);
    const guard = () => {
      if (opened().filter((c) => !ENDED_ROOMS.includes(store.get<Room>('room', c.roomId)?.lifecycle ?? 'completed')).length >= CHAT_ROOMS)
        throw new ConveroomError('room_limit', `${CHAT_ROOMS} rooms that agents opened are still open. Ask the owner to close one in Converoom, then open this room again`, 409);
    };
    guard();
    // With no team named: the team of the owner's newest room, or else the agents the last check found ready.
    let members: Member[];
    if (x.team !== undefined) {
      if (!Array.isArray(x.team) || x.team.some((m) => !m || typeof m !== 'object'))
        throw new ConveroomError('invalid_argument', 'team is a list of two to five agents, each with a product');
      members = (x.team as Member[]).map((m) => ({ ...m, lead: m.lead === true }));
    } else {
      const last = store.list<Room>('room').filter((r) => r.flow === 2 && r.ownerId === me.ownerId).sort((p, q) => q.createdAt - p.createdAt)[0];
      const seats = last ? store.list<Seat>('seat', { roomId: last.id })
        .filter((s) => s.ownerId === me.ownerId && s.mode === 'managed' && s.role !== 'observer' && s.status !== 'left') : [];
      members = seats.length ? seats.map((s) => ({ product: s.product, ...s.profile }))
        : (latestDiscovery(dataDir)?.harnesses ?? []).filter((h) => h.status === 'ready_managed').map((h) => ({ product: h.product }));
    }
    // Converoom starts the lead itself, as an agent of the chat's own product, unless the chat names another lead.
    if (!members.some((m) => m.lead)) {
      const mine = members.find((m) => m.product === product);
      if (mine) mine.lead = true;
      else members = [{ product, lead: true }, ...members];
      if (x.team === undefined) members = [members.find((m) => m.lead)!, ...members.filter((m) => !m.lead)].slice(0, 5);
    }
    if (members.length < 2 || members.length > 5)
      throw new ConveroomError('invalid_argument', x.team === undefined
        ? 'A room needs two to five agents, and Converoom knows of no second agent that is ready. Name a team, or ask the owner to check the agents in Converoom\'s Settings'
        : 'A room needs two to five agents, counting the lead that Converoom adds for your chat when the team names none');
    const room = await openRoom(me, x, teamSeats(members), projectFolder(x), guard, async (made) => {
      const seat = await core.dispatch(a, 'room_join', { roomId: made.id, role: 'observer', name: PRODUCT_PROFILES[product].label + ' chat' }) as Seat;
      store.put<Conductor>('conductor', made.id, { ...store.get<Conductor>('conductor', made.id)!, opener: { seatId: seat.id, principalId: a.principalId, key, told: [] } });
      authority(store, a, store.get<Room>('room', made.id)!, 'room.opened_from_chat', { seatId: seat.id, product, team: members.map((m) => m.product) });
    });
    return chatAnswer(room, store.get<Conductor>('conductor', room.id)!);
  };
  core.register('room_open', async (a, x) => {
    if (a.kind === 'agent') return openFromChat(a, x);
    humanOwner(a, 'open a room');
    requiredString(x, 'goal', 8000);
    return openRoom(a, x, teamSeats(x.team), projectFolder(x));
  });
  core.register('room_project_set', async (a, x) => {
    if (a.kind !== 'human') throw new ConveroomError('human_required', 'Only the owner can set a room\'s project folder', 403);
    const room = core.requireRoom(a, requiredString(x, 'roomId'));
    core.requireOwner(a, room.id);
    if (room.remoteConnectionId) throw new ConveroomError('project_folder', 'A project folder is for a room on this computer, not the local copy of a shared room', 409);
    let projectDir: string | undefined;
    if (x.path !== undefined && x.path !== null && x.path !== '') {
      const path = requiredString(x, 'path', 1024);
      if (!isAbsolute(path)) throw new ConveroomError('project_folder', 'Give the full path of the folder');
      projectDir = await realpath(path).catch(() => undefined);
      if (!projectDir || !(await stat(projectDir)).isDirectory()) throw new ConveroomError('project_folder', 'That folder does not exist on this computer', 404);
    }
    const next = { ...store.get<Room>('room', room.id)! };
    if (projectDir) next.projectDir = projectDir;
    else delete next.projectDir;
    store.put('room', room.id, next);
    authority(store, a, next, 'room.project', projectDir ? { path: projectDir } : { cleared: true });
    return next;
  });
  // The new-room form's Choose folder: the chooser opens on this computer, where the owner is. One at a time.
  let chooser: AbortController | undefined;
  core.register('folder_pick', async (a) => {
    humanOwner(a, 'choose a folder');
    if (chooser) throw new ConveroomError('chooser_open', 'A folder chooser is already open on this computer. Choose or cancel there first', 409);
    const open = chooser = new AbortController(), timer = setTimeout(() => open.abort(), PICK_LIMIT_MS);
    try {
      const pick: (signal: AbortSignal) => Promise<string | undefined> = options.pickFolder ?? pickSystemFolder;
      const path = await Promise.race([pick(open.signal),
        new Promise<undefined>((done) => open.signal.addEventListener('abort', () => done(undefined), { once: true }))]);
      return path ? { path } : { cancelled: true };
    } finally {
      clearTimeout(timer);
      chooser = undefined;
    }
  });
  core.register('room_folder_open', async (a, x) => {
    if (a.kind !== 'human') throw new ConveroomError('human_required', 'Only the owner can open a room\'s project folder', 403);
    const room = core.requireRoom(a, requiredString(x, 'roomId'));
    core.requireOwner(a, room.id);
    if (!room.projectDir) throw new ConveroomError('project_folder', 'This room has no project folder', 409);
    if (!(await stat(room.projectDir).then((entry) => entry.isDirectory(), () => false)))
      throw new ConveroomError('project_folder', 'The project folder is no longer at ' + room.projectDir, 404);
    await (options.openFolder ?? openSystemFolder)(room.projectDir);
    return { opened: true };
  });
  let updating = false;
  core.register('adapter_update', async (a, x) => {
    humanOwner(a, 'update agents');
    if (x.product !== undefined && (typeof x.product !== 'string' || !isProduct(x.product))) throw new ConveroomError('product', 'Unsupported product');
    if (updating) throw new ConveroomError('update_running', 'An update is already running. Wait for it to finish', 409);
    updating = true;
    try {
      const known = latestDiscovery(dataDir) ?? await runDiscovery(dataDir);
      const products = x.product !== undefined ? [x.product as Product]
        : PRODUCT_IDS.filter((p) => PRODUCT_PROFILES[p].update && known.harnesses.some((h) => h.product === p && h.installed));
      const results: UpdateResult[] = [];
      for (const product of products) {
        const busy = store.list<Turn>('turn', { status: ['dispatching', 'running', 'cancelling'] })
          .some((t) => { const s = store.get<Seat>('seat', t.seatId); return s?.mode === 'managed' && s.product === product; });
        const result = busy ? { product, ok: false, output: 'A turn for this agent is running. Update it when the turn has ended.' }
          : await updateProduct(product, dataDir).catch((e: unknown) => ({ product, ok: false, output: redactPublic(e instanceof Error ? e.message : 'The update failed') }));
        results.push(result);
        installationAuthority(store, a, 'adapter.updated', { product, ok: result.ok, ...(result.before ? { before: result.before } : {}), ...(result.after ? { after: result.after } : {}) });
      }
      // The versions and model lists the owner sees come from discovery, so it runs again.
      const discovery = await runDiscovery(dataDir);
      // An update can sign an agent out. Its own sign-in then opens for the owner, who finishes it with the vendor.
      for (const result of results) {
        if (discovery.harnesses.find((h) => h.product === result.product)?.status !== 'needs_login') continue;
        result.signIn = await openSignIn(result.product, dataDir).then(() => 'opened' as const, () => 'needed' as const);
        if (result.signIn === 'opened') installationAuthority(store, a, 'adapter.sign_in_opened', { product: result.product });
      }
      return { results, discovery };
    } finally { updating = false; }
  });
  core.register('adapter_sign_in', async (a, x) => {
    humanOwner(a, 'open an agent\'s sign-in');
    if (typeof x.product !== 'string' || !isProduct(x.product)) throw new ConveroomError('product', 'Unsupported product');
    const command = await openSignIn(x.product, dataDir);
    installationAuthority(store, a, 'adapter.sign_in_opened', { product: x.product });
    return { product: x.product, opened: true, command };
  });
  core.register('adapter_autoconnect', async (a) => {
    humanOwner(a, 'connect agents');
    const discovery = latestDiscovery(dataDir) ?? await runDiscovery(dataDir);
    const result = { connected: [] as Product[], alreadyConnected: [] as Product[], notInstalled: [] as Product[],
      failed: [] as { product: Product; message: string }[] };
    const bridges = {
      issue: async (product: Product) => {
        const issued = issueBridgeCredential(runtime, product);
        installationAuthority(store, a, 'bridge.credential_issued', { principalId: issued.principalId, product });
        return issued;
      },
      revoke: async (principalId: string) => revokeBridgeCredential(store, principalId),
    };
    for (const h of discovery.harnesses) {
      if (!h.installed) result.notInstalled.push(h.product);
      else if (await isConnected(dataDir, h.product)) result.alreadyConnected.push(h.product);
      else {
        try {
          await connectProduct(dataDir, h.product, bridges);
          result.connected.push(h.product);
        } catch (e) {
          result.failed.push({ product: h.product, message: redactPublic(e instanceof Error ? e.message : 'Connection failed') });
        }
      }
    }
    await markConnected(dataDir, discovery, [...result.connected, ...result.alreadyConnected]);
    return result;
  });
  core.register('room_export', (a, x) => {
    const roomId = String(x.roomId);
    core.requireOwner(a, roomId);
    const kinds = [
      'room',
      'seat',
      'interaction',
      'turn',
      'policy',
      'permission',
      'manifest',
      'verification',
      'review',
      'candidate',
      'task',
      'round_robin',
    ];
    // Hash the transport-redacted form: the HTTP layer redacts the response again, which must leave the digest valid.
    const records = kinds.flatMap((kind) =>
      store
        .list<ToolArgs>(kind)
        .filter((r) => (kind === 'room' ? r.id === roomId : r.roomId === roomId))
        .map((r) => ({
          kind,
          id:
            kind === 'task'
              ? roomId + ':' + r.id
              : kind === 'policy'
                ? roomId + ':' + r.version
                : String(r.id),
          value: redactTransport(r),
        })),
    );
    store.put('exported', roomId, { at: Date.now() });
    const events = redactTransport(allRoomEvents(store, roomId));
    return { schemaVersion: 2, digest: scopeDigest({ records, events }), records, events };
  });
  core.register('backup_request', async (a, x) => {
    core.requireOwner(a);
    const own = join(dataDir, 'backups'), chosen = typeof x.path === 'string' && x.path ? x.path : undefined;
    if (!chosen) await mkdir(own, { recursive: true, mode: 0o700 });
    const path = chosen ?? join(own, 'backup-' + Date.now());
    await mkdir(path, { recursive: false, mode: 0o700 });
    await store.backup(join(path, STORE_FILE));
    await cp(join(dataDir, 'artefacts'), join(path, 'artefacts'), { recursive: true }).catch(
      (e) => {
        if (e.code !== 'ENOENT') throw e;
      },
    );
    await writeBackupInfo(path, { kind: 'private local backup', version: VERSION });
    return { saved: true, privateContent: true, path };
  });
  core.register('managed_stop', async (a, x) => {
    const roomId = String(x.roomId), turnId = String(x.turnId);
    core.requireOwner(a, roomId);
    const t = store.get<Turn>('turn', turnId), entry = t?.roomId === roomId ? active.get(turnId) : undefined, held = t?.roomId === roomId ? lingering.get(turnId) : undefined;
    if (entry) {
      // The run ends here even if its agent never answers. Its own ending closes the session and records whether the stop is confirmed.
      const current = store.get<Turn>('turn', turnId)!;
      if (['dispatching', 'running'].includes(current.status)) store.put('turn', turnId, { ...current, status: 'cancelling', cancelRequestedAt: Date.now() });
      await entry.session?.cancel().catch(() => {});
      entry.abort?.(new ConveroomError('cancelled', 'Stopped by the owner'));
      await entry.run?.catch(() => {});
      return { confirmed: entry.confirmed === true, status: store.get<Turn>('turn', turnId)!.status };
    }
    // A started turn that no run of this daemon holds cannot arise from the runs themselves. Should a record say so anyway, there is
    // no agent to stop or to wait for: the turn ends uncertain, and its stop is proved or confirmed like any other.
    if (t?.roomId === roomId && ['dispatching', 'running', 'cancelling'].includes(t.status) && store.get<Seat>('seat', t.seatId)?.mode === 'managed') {
      store.put('turn', t.id, { ...t, status: 'uncertain', stopState: t.boot ? 'checking' : 'unknown',
        error: 'No agent of this Converoom runs the turn, and its stop was not confirmed' });
      emit(t, 'turn.uncertain', { turnId: t.id });
      return { confirmed: false, status: 'uncertain' };
    }
    // The turn ended without a confirmed stop, and a process Converoom started for it still runs. It is ended through its own
    // handle, so nothing else that has taken its pid can be hit.
    if (!held?.launched.some((p) => !p.exited()))
      throw new ConveroomError('outside_control', 'No runtime-owned worker to stop. ' + (t?.roomId === roomId && (t.stopState || unconfirmed(t))
        ? 'Converoom holds no process of this turn. If nothing of it still runs on this computer, confirm that it has stopped'
        : 'External polling agents are outside process control'));
    await held.session?.close().catch(() => false);
    for (const p of held.launched) if (!p.exited()) p.kill();
    for (const until = Date.now() + 5000; Date.now() < until && !held.launched.every((p) => p.exited());) await new Promise((r) => setTimeout(r, 50));
    const confirmed = held.launched.every((p) => p.exited());
    if (confirmed) confirmStop(turnId, 'exited');
    return { confirmed, status: store.get<Turn>('turn', turnId)!.status };
  });
  // The room owner states that he checked and nothing of the turn still runs. It is his word, recorded as such, for what Converoom
  // cannot prove. While Converoom holds the turn's agent, managed_stop is the way.
  core.register('stop_confirm', (a, x) => {
    if (a.kind !== 'human') throw new ConveroomError('human_required', 'Only the room owner confirms that an agent has stopped', 403);
    const roomId = requiredString(x, 'roomId', 256), turnId = requiredString(x, 'turnId', 256);
    core.requireOwner(a, roomId);
    if (x.confirm !== true) throw new ConveroomError('invalid_argument', 'Confirm that you checked: nothing of this turn still runs on this computer');
    const t = store.get<Turn>('turn', turnId);
    if (!t || t.roomId !== roomId) throw new ConveroomError('turn', 'Turn not found', 404);
    if (active.has(turnId) || ['dispatching', 'running', 'cancelling'].includes(t.status))
      throw new ConveroomError('worker_active', 'Converoom still holds this turn\'s agent. Stop the agent first', 409);
    if (lingering.get(turnId)?.launched.some((p) => !p.exited()))
      throw new ConveroomError('worker_active', 'Converoom can see this turn\'s agent still running. Stop the agent; if that fails, end its process yourself and Converoom will record it', 409);
    const confirmed = confirmStop(turnId, 'owner', a);
    if (!confirmed) throw new ConveroomError('stop_confirmed', 'Nothing of this turn waits for a confirmation', 409);
    return confirmed;
  });
  const timer = options.noScheduler
    ? undefined
    : setInterval(() => void tick(), options.tickMs ?? 250);
  let remoteTicking = false;
  const remoteTimer = options.noScheduler || options.remoteTickMs === 0 ? undefined : setInterval(() => {
    if (remoteTicking || stopped) return;
    remoteTicking = true; void participant.tick().finally(() => { remoteTicking = false; });
  }, options.remoteTickMs ?? 1000);
  const runtime: Runtime = {
    core,
    dataDir,
    stop: () =>
      (stopping ??= (async () => {
        stopped = true;
        clearInterval(timer);
        clearInterval(remoteTimer);
        chooser?.abort();
        // What is still running of a turn that ended without a confirmed stop ends with the daemon.
        for (const held of lingering.values()) for (const p of held.launched) if (!p.exited()) p.kill();
        await participant.close();
        for (const e of active.values()) {
          const t = store.get<Turn>('turn', e.turn.id)!;
          if (['dispatching', 'running', 'cancelling'].includes(t.status)) {
            store.put('turn', t.id, { ...t, status: 'cancelling' });
            await e.session?.cancel().catch(() => {});
          }
          await e.session?.close();
        }
        while (ticking) await new Promise((r) => setTimeout(r, 10));
        await Promise.allSettled([...executions]);
        await workspace.close();
        store.close();
      })()),
  };
  return runtime;
}
