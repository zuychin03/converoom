import { mkdir, cp, writeFile, realpath, stat } from 'node:fs/promises';
import { PRODUCT_IDS, PRODUCT_PROFILES, isProduct, type Product } from '../../../packages/shared/src/products.js';
import { openSignIn, updateProduct, type UpdateResult } from '../../../packages/adapters/src/update.js';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  createStore,
  allRoomEvents,
  scopeDigest,
  redactPublic,
  redactTransport,
} from '../../../packages/store/src/index.js';
import {
  advanceTurnPolicies,
  cancelTurn,
  createCore,
  exhaustBudgets,
  expirePollingTurns,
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
import { prepareImport, storeContext } from '../../../packages/core/src/contexts.js';
import { contextPacket } from '../../../packages/core/src/threads.js';
import { applyDirectives, holdAmendment, turnDirectives, type Directive } from '../../../packages/core/src/directives.js';
import { CODEX_THREAD_READ_VERIFIED, codexThreadExcerpt, codexThreads } from '../../../packages/adapters/src/codex-read.js';
import {
  startManaged,
  probeProduct,
  type ManagedSession,
} from '../../../packages/adapters/src/index.js';
import { canonicalRoot } from '../../../packages/adapters/src/process.js';
import { managedBridge } from '../../../packages/mcp/src/managed.js';
import { mountParticipant, type RemoteTransportFactory } from '../../../packages/remote/src/client.js';
import { currentTurnAuthority } from '../../../packages/core/src/membership.js';
import { authority, installationAuthority } from '../../../packages/core/src/audit.js';
import { isConnected, latestDiscovery, markConnected, runDiscovery } from '../../cli/src/discovery.js';
import { connectProduct } from '../../cli/src/connect.js';
import { issueBridgeCredential, revokeBridgeCredential } from './bridges.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  ConveroomError,
  requiredString,
  type Runtime,
  type Actor,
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
  // Test override for CODEX_THREAD_READ_VERIFIED.
  codexThreadRead?: boolean;
}
export async function createRuntime(
  dataDir: string,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const store = createStore(join(dataDir, 'converoom.sqlite')),
    core = createCore(store),
    workspace = mountWorkspace(core, dataDir, { checkpointBudget: options.checkpointBudget }),
    participant = mountParticipant(core, dataDir, options.remoteTransport, options.remoteFetch);
  const active = new Map<string, { session?: ManagedSession; turn: Turn; cancelAt?: number; deadline?: () => number; endedAt?: number }>(),
    executions = new Set<Promise<void>>();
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
  const execute = async (t: Turn, s: Seat) => {
    const entry = active.get(t.id)!;
    let attempt: Attempt | undefined;
    let bridge: Awaited<ReturnType<typeof managedBridge>> | undefined;
    let nativeStartupBegan = false, promptSent = false, startupStopped = false, attemptRan = false;
    let unpublished: string | undefined;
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
      const session = await (options.startSession ?? startManaged)(
        s.product,
        cwd,
        (scope) => permission(t, s, cwd, scope),
        attempt ? attemptEnvironment(attempt.id) : {},
        !attempt,
        bridge.server,
        t.profile,
        typeof store.get<Room>('room', t.roomId)?.projectDir === 'string' ? [store.get<Room>('room', t.roomId)!.projectDir!] : [],
      );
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
      promptSent = true;
      const answer = await Promise.race([
        session.prompt(prompt),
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
        store.put('turn', t.id, { ...current, status: 'cancelled' });
        emit(t, 'turn.cancelled', { turnId: t.id });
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
        store.put('turn', t.id, { ...current, status: 'completed', completedAt: Date.now(), responseEventId: response.id });
        emit(t, 'turn.completed', { turnId: t.id });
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
      });
      emit(t, 'turn.' + status, { turnId: t.id, error: message, failure, ...(unpublished ? { answerRetained: true } : {}) });
      // A turn refused before its agent started in the clone locks the attempt. One that ran is settled below, where its work
      // is kept once its process stop is confirmed, as an amended turn's attempt is kept for the continuation.
      if (attempt && !attemptRan && !(status === 'cancelled' && current.amendDirectiveId)) {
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
      if (entry.session && confirmed) store.put('turn', t.id, { ...store.get<Turn>('turn', t.id)!, sessionStoppedAt: Date.now() });
      const seat = store.get<Seat>('seat', s.id)!;
      store.put('seat', s.id, { ...seat, status: seat.status === 'left' ? 'left' : confirmed ? 'idle' : 'degraded' });
      if (attempt && confirmed) {
        const current = store.get<Attempt>('attempt', attempt.id)!;
        const ended = store.get<Turn>('turn', t.id);
        const completed = ended?.status === 'completed' || (ended?.status === 'cancelled' && !!ended.amendDirectiveId);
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
      }
      if (credentialCleanupFailed)
        emit(t, 'bridge.cleanup_needed', { turnId: t.id, repair: 'Inspect the inactive bridge credential file' });
      const amended = store.get<Turn>('turn', t.id)!;
      if (amended.amendDirectiveId) await continueAmendment(amended, confirmed && amended.status === 'cancelled');
      active.delete(t.id);
    }
  };
  // FR-65: an amendment rolls back and continues only after the vendor confirmed the cancel and the worker stop was recorded.
  const continueAmendment = async (t: Turn, confirmedStop: boolean) => {
    const d = store.get<Directive>('directive', t.amendDirectiveId!);
    if (!d || d.status !== 'active' || d.mode !== 'interrupt_and_amend') return;
    if (!confirmedStop) return holdAmendment(store, d.id, 'The interrupted turn did not confirm its stop; inspect it before anything runs');
    const owner: Actor = { kind: 'human', principalId: d.createdBy, ownerId: d.ownerId };
    try {
      if (d.rollback !== undefined && t.attemptId)
        await core.dispatch(owner, 'attempt_rollback', { roomId: t.roomId, attemptId: t.attemptId, checkpoint: d.rollback, confirm: true,
          reason: 'The owner amended the interrupted turn and rolled back what it changed', clientKey: 'amend-rollback:' + d.id });
      await core.dispatch(owner, 'turn_amend_continue', { directiveId: d.id, clientKey: 'amend:' + d.id });
    } catch (e) {
      holdAmendment(store, d.id, 'The continuation could not start: ' + redactPublic(e instanceof Error ? e.message : 'unknown error'));
    }
  };
  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      store.transaction(() => expirePollingTurns(store));
      for (const r of store.list<Room>('room')) {
        if (roomTimeExhausted(r) && !r.exhaustedBudgets?.includes('time')) exhaustBudgets(store, r.id);
        settlePause(store, r.id);
        advanceTurnPolicies(store, r.id);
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
        const polling = store.list<Turn>('turn', { status: ['running', 'cancelling'] }).filter((v) =>
          store.get<Seat>('seat', v.seatId)?.mode === 'polling');
        if (
          active.size + polling.length >= 2 ||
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
        store.put('turn', t.id, { ...t, status: 'dispatching', dispatchBoundaryAt: Date.now() });
        emit(t, 'turn.dispatching', { turnId: t.id });
        active.set(t.id, { turn: t });
        const execution = execute(t, seat);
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
  // FR-63: reading Codex history is on only while CODEX_THREAD_READ_VERIFIED records a passing live check.
  const codexReadDir = async () => {
    if (!(options.codexThreadRead ?? CODEX_THREAD_READ_VERIFIED))
      throw new ConveroomError('not_verified', 'Importing Codex threads stays off until a live check confirms Codex reads them without resuming the session', 409);
    const cwd = join(dataDir, 'sessions', 'codex-read');
    await mkdir(cwd, { recursive: true });
    return cwd;
  };
  core.register('session_context_codex_threads', async (a) => {
    humanOwner(a, 'read Codex threads');
    return { threads: await codexThreads(await codexReadDir()) };
  });
  core.register('session_context_import_codex', async (a, x) => {
    humanOwner(a, 'import Codex threads');
    const room = core.requireRoom(a, requiredString(x, 'roomId'));
    core.requireOwner(a, room.id);
    const thread = await codexThreadExcerpt(requiredString(x, 'threadId', 256), await codexReadDir());
    if (!thread.excerpt) throw new ConveroomError('context', 'That Codex thread has no messages to import');
    return storeContext(store, a, room, prepareImport({ title: x.title ?? thread.title, summary: x.summary, excerpt: thread.excerpt,
      product: 'codex', sessionRef: thread.threadId }), 'codex_thread');
  });
  core.register('adapter_discover', async (a, x) => {
    if (x.refresh === true) humanOwner(a, 'run discovery');
    return { discovery: x.refresh === true ? await runDiscovery(dataDir) : latestDiscovery(dataDir) };
  });
  // Each vendor's own updater, started only by the owner's click, one agent after another. An agent with a turn in progress is left alone:
  // replacing its program under a running session could break the turn.
  // The folder a room's agents may read, such as the project under discussion. Only the owner names it, for a room on this computer.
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
  core.register('adapter_status', async (a) => {
    core.requireOwner(a);
    return Promise.all(
      PRODUCT_IDS.map((p) => probeProduct(p, dataDir)),
    );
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
    const path = String(x.path);
    await mkdir(path, { recursive: false, mode: 0o700 });
    await store.backup(join(path, 'converoom.sqlite'));
    await cp(join(dataDir, 'artefacts'), join(path, 'artefacts'), { recursive: true }).catch(
      (e) => {
        if (e.code !== 'ENOENT') throw e;
      },
    );
    await writeFile(
      join(path, 'backup.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'private local backup',
        executionRestore: 'inspection only; no credential/session reactivation',
      }),
      { mode: 0o600 },
    );
    return { saved: true, privateContent: true, path };
  });
  core.register('managed_stop', async (a, x) => {
    const roomId = String(x.roomId);
    core.requireOwner(a, roomId);
    const entry = active.get(String(x.turnId));
    if (!entry)
      throw new ConveroomError(
        'outside_control',
        'No runtime-owned worker to stop. External polling agents are outside process control',
      );
    await entry.session?.cancel().catch(() => {});
    const confirmed = await entry.session?.close();
    const t = store.get<Turn>('turn', entry.turn.id)!;
    store.put('turn', t.id, { ...t, status: confirmed ? 'cancelled' : 'uncertain' });
    return { confirmed: !!confirmed, status: confirmed ? 'cancelled' : 'uncertain' };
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
