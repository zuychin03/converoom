import { randomUUID } from 'node:crypto';
import { PRODUCT_PROFILES, isProduct } from '../../shared/src/products.js';
import { mountSharedArtefacts } from './shared-artefacts.js';
import {
  ConveroomError as E,
  requiredString as str,
  type Actor,
  type Core,
  type Store,
  type ToolArgs,
  type Room,
  type RoomResultType,
  type RoomBudget,
  type RoomLifecycle,
  type RoomPhase,
  type Review,
  type Seat,
  type Turn,
  type CommandHandler,
  type OwnerConsent,
  type DiscussionRounds,
  type Preference,
  type RemoteProposal,
  DISCUSSION_ROUNDS,
  ENDED_ROOMS,
} from '../../shared/src/contracts.js';
import { scopeDigest, redactPublic } from '../../store/src/index.js';
import { activeMembership, currentSeat, currentTurnAuthority, mountMembership, requireHumanParticipant, requireSeatOwner, shareable, SHARED_READS } from './membership.js';
import { authority } from './audit.js';
import { seatProfile } from './seat-profile.js';
import { reworkNotes } from './rework.js';
import { mountConductor } from './conductor.js';
import { DEFAULT_REWORKS, conductedLimits, mountPreferences } from './preferences.js';
import { mountContexts, resolveRefs } from './contexts.js';
import { contextLayers, mountThreads, openThread } from './threads.js';
import { DIRECTIVE_TOOLS, mountDirectives, withDirectives } from './directives.js';
import { takeoverNotes } from './takeover.js';
import { applyGrantedAttach, mountAttachments, noteInboxRead } from './attachments.js';
import { roomPanel } from './panel.js';
import { connectedTool, standingGrant, toolRuleId } from './auto.js';
// Reads rerun on retry, so their results are never stored under a client key.
export const READ_COMMANDS: ReadonlySet<string> = new Set([...SHARED_READS, 'runtime_capabilities', 'task_get', 'artefact_get',
  'adapter_discover', 'room_export', 'interrupted_command_list', 'workspace_cleanup_preview',
  'checkpoint_list', 'checkpoint_diff', 'artefact_diff', 'session_context_list', 'session_context_get', 'session_context_request_get', 'thread_list', 'room_panel',
  'project_check']);
const limits = {
  maxActiveTurns: 2,
  maxRounds: 20,
  maxMentionHops: 20,
  maxPending: 100,
  cooldownMs: 5000,
  maxTurnMs: 3600000,
  // How long an agent's tool request waits for its owner.
  maxRequestMs: 120000,
};
// Off unless the owner sets them. maxMessages is also the turn budget, and a shared room's local copy takes it from the participant's consent.
const OPTIONAL_LIMITS = ['maxMessages', 'maxDurationMs'];
// The highest value the owner may set. A limit missing here can only be lowered from its default.
const CEILINGS: Record<string, number> = { maxActiveTurns: 5, maxRounds: 1000, maxMentionHops: 1000, maxTurnMs: 86400000, maxRequestMs: 3600000,
  maxMessages: 1000000, maxDurationMs: 30 * 86400000 };
const clampLimit = (k: string, v: number) => Math.min(v, CEILINGS[k] ?? (limits as Record<string, number>)[k] ?? v);
// The local copy of someone else's room has no limits of its own to change, so its owner's saved request limit counts there.
const requestMs = (store: Store, r: Room) =>
  Number((r.remoteConnectionId ? store.get<Preference>('preference', r.ownerId) : r.policy)?.maxRequestMs ?? limits.maxRequestMs);
export const POLLING_CANCEL_ACK_MS = 60000;
// The host's claim clock starts before native startup. This leaves room for native close (up to 5 s), the 1 s tick and publication.
export const REMOTE_PUBLICATION_MARGIN_MS = 10000;
export const remoteTurnEnd = (p: RemoteProposal | undefined) =>
  p?.claimedAt === undefined ? undefined : p.claimedAt + p.maxTurnMs - REMOTE_PUBLICATION_MARGIN_MS;
// Retries arrive within minutes; a week also covers an agent session resumed after a weekend.
export const RESULT_RETENTION_MS = 7 * 86400000;
// About 20 ms for 1 KiB results, so expiring a large backlog never stalls the daemon for long.
export const RESULT_EXPIRY_BATCH = 1000;
// A draft's clock starts when it is started.
export const roomStart = (r: Room) => r.startedAt ?? r.createdAt;
export const TITLE_MAX = 80;
// R38, R39: the title and the commit subject made from it are the goal's first line of text without the Markdown marks that open
// it, cut at a word. The room page shows the whole goal under the title.
export function titleFromGoal(goal: string): string {
  const plain = (line: string) => line.replace(/^\s*(?:(?:#{1,6}(?=\s|$)|>|[-*+](?=\s)|\d{1,9}[.)](?=\s)|\[[ xX]\](?=\s))\s*)+/, '')
    .replace(/\s+#+\s*$/, (end) => /^\s*#/.test(line) ? '' : end).replace(/\s+/g, ' ').trim().replace(/^(\*\*|__)(.+)\1$/, '$2').trim();
  const line = goal.split('\n').map(plain).find(Boolean) ?? goal.replace(/\s+/g, ' ').trim();
  if (line.length <= TITLE_MAX) return line;
  const space = line.slice(0, TITLE_MAX).lastIndexOf(' ');
  return (space > TITLE_MAX / 2 ? line.slice(0, space) : line.slice(0, TITLE_MAX - 1)).replace(/[\s,;:(-]+$/, '') + '…';
}
// A remote connection's local room is bounded by its turn budget and per-turn time, not discussion duration.
export function roomTimeExhausted(r: Room, now = Date.now()): boolean {
  return r.lifecycle !== 'draft' && !r.remoteConnectionId && typeof r.policy.maxDurationMs === 'number' && now - roomStart(r) > r.policy.maxDurationMs;
}
const STARTED_TURNS = ['dispatching', 'running', 'cancelling'];
// FR-15: a pause stays pausing until the room's started turns end, then the runtime records it paused.
export function settlePause(store: Store, roomId: string): void {
  const r = store.get<Room>('room', roomId);
  if (r?.lifecycle !== 'pausing' || store.count('turn', { roomId, status: STARTED_TURNS })) return;
  store.transaction(() => {
    store.put('room', roomId, { ...r, lifecycle: 'paused' });
    authority(store, { principalId: 'runtime' }, r, 'room.lifecycle', { lifecycle: 'paused', previous: 'pausing' });
  });
}
type Principal = Pick<Actor, 'principalId'>;
function cancelPermission(store: Store, a: Principal, id: string | undefined) {
  const p = id ? store.get<Permission>('permission', id) : undefined;
  if (p?.status !== 'pending') return;
  store.put('permission', p.id, { ...p, status: 'cancelled' });
  authority(store, a, store.get<Room>('room', p.roomId)!, 'permission.cancelled', { requestId: p.id, action: p.action, scopeDigest: p.scopeDigest });
}
// P5: a turn the conductor asked of another owner's seat. It runs on that owner's computer, so it takes none of this one's turn capacity.
export function visitingTurn(store: Store, t: Pick<Turn, 'roomId' | 'seatId'>): boolean {
  const r = store.get<Room>('room', t.roomId), s = store.get<Seat>('seat', t.seatId);
  return r?.flow === 2 && !!s && s.ownerId !== r.ownerId;
}
export function cancelTurn(store: Store, a: Principal, t: Turn, error: string, reason: string) {
  store.put('turn', t.id, { ...t, status: 'cancelled', error });
  cancelPermission(store, a, t.permissionRequestId);
  store.append(t.roomId, 'turn.cancelled', 'runtime', { turnId: t.id, reason });
}
function cancelQueued(store: Store, a: Principal, roomId: string, error: string, reason: string): Turn[] {
  const stopped = store.list<Turn>('turn', { roomId, status: ['queued'] });
  for (const t of stopped) cancelTurn(store, a, t, error, reason);
  return stopped;
}
// A queued turn could never post its answer under these; turns accepted within the turn budget still run.
const DISPATCH_BUDGETS: readonly RoomBudget[] = ['message', 'time'];
const OPEN_ATTEMPTS = ['provisioning', 'ready', 'running', 'checkpointing', 'rolling_back', 'completed', 'quarantined', 'uncertain'];
export function usedBudgets(store: Store, r: Room, now = Date.now()): RoomBudget[] {
  const max = typeof r.policy.maxMessages === 'number' ? r.policy.maxMessages : Infinity;
  return (['message', 'turn', 'time'] as const).filter((b) => b === 'message' ? store.eventCount(r.id, 'message') >= max
    : b === 'turn' ? store.count('turn', { roomId: r.id }) >= max : roomTimeExhausted(r, now));
}
export function handoff(store: Store, r: Room, stopped: Turn[]): ToolArgs {
  const turns = store.list<Turn & { retainedAnswer?: unknown }>('turn', { roomId: r.id });
  return {
    agendaSeq: store.lastEvent(r.id, 'agenda')?.seq ?? null,
    decisionSeq: store.lastEvent(r.id, 'decision')?.seq ?? null,
    unresolved: store.list<I>('interaction', { roomId: r.id }).filter((i) => i.status !== 'resolved').map((i) =>
      ({ id: i.id, messageId: i.messageId, senderId: i.senderId, recipientId: i.recipientId, intent: i.intent, status: i.status })),
    stoppedTurnIds: stopped.map((t) => t.id),
    retainedTurnIds: turns.filter((t) => t.retainedAnswer).map((t) => t.id),
    uncertainTurnIds: turns.filter((t) => t.status === 'uncertain').map((t) => t.id),
    attempts: store.list<ToolArgs>('attempt', { roomId: r.id }).filter((a) => OPEN_ATTEMPTS.includes(String(a.status)))
      .map((a) => ({ id: a.id, taskId: a.taskId, seatId: a.seatId, status: a.status })),
  };
}
// FR-16: records each used-up budget once with a handoff. Returns whether new dispatch is blocked.
export function exhaustBudgets(store: Store, roomId: string, now = Date.now()): boolean {
  const r = store.get<Room>('room', roomId);
  if (!r || r.lifecycle === 'draft' || ENDED_ROOMS.includes(r.lifecycle)) return false;
  const used = usedBudgets(store, r, now), blocking = used.find((b) => DISPATCH_BUDGETS.includes(b));
  const fresh = used.filter((b) => !r.exhaustedBudgets?.includes(b));
  if (!fresh.length && !(blocking && store.count('turn', { roomId, status: ['queued'] }))) return !!blocking;
  store.transaction(() => {
    const stopped = blocking ? cancelQueued(store, { principalId: 'runtime' }, roomId, 'Room ' + blocking + ' budget used up before the turn started', 'budget_exhausted') : [];
    if (!fresh.length) return;
    store.put('room', roomId, { ...store.get<Room>('room', roomId)!, exhaustedBudgets: [...(r.exhaustedBudgets ?? []), ...fresh] });
    authority(store, { principalId: 'runtime' }, r, 'room.budget_exhausted', { budgets: fresh,
      usage: { messages: store.eventCount(roomId, 'message'), turns: store.count('turn', { roomId }), elapsedMs: now - roomStart(r) },
      limits: { maxMessages: r.policy.maxMessages, maxDurationMs: r.policy.maxDurationMs }, handoff: handoff(store, r, stopped) });
  });
  return !!blocking;
}
function turnEnd(store: Store, t: Turn): number {
  // A room limit raised since the turn was requested reaches it; a shared room's turn keeps the budget its owner accepted.
  const accepted = t.remoteProposalId ? remoteTurnEnd(store.get<RemoteProposal>('remote_proposal', t.remoteProposalId)) : undefined;
  if (accepted !== undefined) return accepted;
  const frozen = store.get<{ policy: ToolArgs }>('policy', t.roomId + ':' + t.policyVersion)?.policy;
  const raised = t.remoteProposalId ? 0 : Number(store.get<Room>('room', t.roomId)?.policy.maxTurnMs ?? 0);
  return Number(t.startedAt ?? t.createdAt) + (t.maxTurnMs ?? Math.max(Number(frozen?.maxTurnMs ?? limits.maxTurnMs), raised));
}
function pollingDeadline(store: Store, t: Turn): number {
  const end = turnEnd(store, t);
  return t.status === 'cancelling' && t.cancelRequestedAt ? Math.min(end, t.cancelRequestedAt + POLLING_CANCEL_ACK_MS) : end;
}
// External agents cannot be stopped, so an expired claim becomes uncertain instead of cancelled.
export function expirePollingTurns(store: Store, now = Date.now()): void {
  for (const t of store.list<Turn>('turn', { status: ['running', 'cancelling'] })) {
    if (store.get<Seat>('seat', t.seatId)?.mode !== 'polling' || now < pollingDeadline(store, t)) continue;
    store.put('turn', t.id, { ...t, status: 'uncertain', error: (t.status === 'cancelling'
      ? 'Cancellation was not acknowledged' : 'Claim expired without completion') + '; the external agent is outside process control' });
    store.append(t.roomId, 'turn.uncertain', 'runtime', { turnId: t.id, externalPolling: true });
  }
}
export interface Permission {
  id: string;
  roomId: string;
  ownerId: string;
  action: string;
  scope: ToolArgs;
  scopeDigest: string;
  summary: string;
  status: string;
  expiresAt: number;
  // Of an agent's tool request: when it was made, and whether its turn's time runs out before its own.
  requestedAt?: number;
  endsWithTurn?: boolean;
  // The standing rule the runtime granted it under, when the owner was not asked.
  rule?: string;
}
// An agent's tool request waits as long as its room allows from when it was made, and never past the end of its turn.
// `held` is the end it had already, which a lowered limit does not bring forward.
function toolWait(store: Store, r: Room, turnId: unknown, requestedAt: number, held = 0) {
  const t = store.get<Turn>('turn', String(turnId)), turn = t ? turnEnd(store, t) : Infinity;
  const own = Math.max(held, requestedAt + requestMs(store, r));
  return { requestedAt, expiresAt: Math.min(own, turn), endsWithTurn: turn <= own };
}
// Nobody can use the answer once the turn has ended, so its request ends with it.
export function endToolRequests(store: Store): void {
  for (const p of store.list<Permission>('permission', { status: ['pending'] }))
    if (p.action === 'vendor_tool' && store.get<Turn>('turn', String(p.scope.turnId))?.status !== 'running') cancelPermission(store, RUNTIME, p.id);
}
export interface Grant {
  id: string;
  requestId: string;
  roomId: string;
  ownerId: string;
  action: string;
  scopeDigest: string;
  expiresAt: number;
}
type I = ToolArgs & {
  id: string;
  roomId: string;
  recipientId: string;
  senderId: string;
  messageId: string;
  status: string;
  hop: number;
};
export function turnExecutionScope(t: Turn, store: Store): ToolArgs {
  const attempt = t.attemptId ? store.get<ToolArgs>('attempt', t.attemptId) : undefined;
  const profile = attempt ? store.get<ToolArgs>('profile', String(attempt.profileId)) : undefined;
  return {
    turnId: t.id,
    seatId: t.seatId,
    prompt: t.prompt,
    requestedBy: (t as Turn & { requestedBy: string }).requestedBy,
    policyVersion: t.policyVersion,
    interactionId: t.interactionId ?? null,
    ...(t.profile ? { profile: t.profile } : {}),
    ...(t.contextRefs ? { contextRefs: t.contextRefs } : {}),
    ...(t.threadId ? { threadId: t.threadId } : {}),
    ...(t.remoteProposalId ? { remoteProposalId: t.remoteProposalId,
      remoteProposalDigest: store.get<ToolArgs>('remote_proposal', t.remoteProposalId)?.digest, maxTurnMs: t.maxTurnMs } : {}),
    attempt: t.attemptId
      ? {
          id: t.attemptId,
          roomId: attempt?.roomId,
          seatId: attempt?.seatId,
          generation: attempt?.generation,
          effectiveBase: attempt?.effectiveBase,
          profileId: attempt?.profileId,
          profileDigest: profile ? scopeDigest({ ...profile, digest: undefined }) : null,
          path: attempt?.path,
        }
      : null,
  };
}
function refuseUsed(store: Store, r: Room, budgets: RoomBudget[]) {
  const used = usedBudgets(store, r).find((b) => budgets.includes(b));
  if (used) throw new E('budget_exhausted', 'Room ' + used + ' budget is used up; the handoff is in the room history', 409);
}
function requestPermission(store: Store, a: Actor, r: Room, action: string, scope: ToolArgs, summary: string): Permission {
  let ownerId = a.ownerId;
  if (action === 'turn_execute' || action === 'vendor_tool') {
    const turn = store.get<Turn>('turn', String(scope.turnId));
    const target = store.get<Seat>('seat', String(turn?.seatId ?? scope.seatId));
    if (!target || target.roomId !== r.id || !currentSeat(store, r, target))
      throw new E('seat', 'Current permission target required', 403);
    ownerId = target.ownerId;
  }
  const p: Permission = {
    id: randomUUID(),
    roomId: r.id,
    ownerId,
    action,
    scope,
    scopeDigest: scopeDigest(scope),
    summary,
    status: 'pending',
    ...(action === 'vendor_tool' ? toolWait(store, r, scope.turnId, Date.now()) : { expiresAt: Date.now() + 3600000 }),
  };
  const standing = action === 'turn_execute' || action === 'vendor_tool' ? standingGrant(store, r, a, p) : undefined;
  // A turn the runtime approves has nobody deciding within the hour, and may wait its place behind turns that run that long.
  if (standing && action === 'turn_execute') p.expiresAt = Date.now() + 86400000;
  store.put('permission', p.id, p);
  authority(store, a, r, 'permission.requested', { ...p });
  if (standing) grantPermission(store, RUNTIME, p, standing);
  return store.get<Permission>('permission', p.id)!;
}
function grantPermission(store: Store, a: Pick<Actor, 'principalId'>, p: Permission, extra: ToolArgs = {}): Grant {
  const g: Grant = {
    id: randomUUID(),
    requestId: p.id,
    roomId: p.roomId,
    ownerId: p.ownerId,
    action: p.action,
    scopeDigest: p.scopeDigest,
    expiresAt: p.expiresAt,
  };
  store.put('grant', g.id, g);
  store.put('permission', p.id, { ...p, status: 'granted', ...(typeof extra.rule === 'string' ? { rule: extra.rule } : {}) });
  authority(store, a, store.get<Room>('room', p.roomId)!, 'permission.granted', {
    requestId: p.id,
    action: p.action,
    scope: p.scope,
    scopeDigest: p.scopeDigest,
    expiresAt: p.expiresAt,
    ...extra,
  });
  return g;
}
function queueTurn(store: Store, a: Actor, r: Room, s: Seat | undefined, x: ToolArgs, extra: Partial<Turn> = {}): Turn {
  if (!s || s.roomId !== r.id || s.status === 'left' || s.role === 'observer')
    throw new E('seat', 'Invalid target');
  if (!currentSeat(store, r, s)) throw new E('membership', 'Target membership is no longer active', 403);
  const consent = store.get<OwnerConsent>('owner_consent', s.id);
  if (s.ownerId !== a.ownerId) {
    if (!consent || consent.status !== 'active' || consent.membershipGeneration !== s.membershipGeneration ||
      !consent.allowedSenderOwnerIds.includes(a.ownerId))
      throw new E('consent', 'Target owner sender consent required', 403);
    const owned = new Set(store.list<Seat>('seat', { roomId: r.id }).filter((v) => v.ownerId === s.ownerId).map((v) => v.id));
    if (store.list<Turn>('turn', { roomId: r.id }).filter((v) => owned.has(v.seatId)).length >= consent.maxTurns)
      throw new E('budget_exhausted', 'Target owner turn budget exhausted', 409);
  }
  if (s.mode === 'managed' && !s.consent)
    throw new E('consent', 'Target owner consent required', 403);
  refuseUsed(store, r, ['message', 'turn', 'time']);
  const interaction = x.interactionId
    ? store.get<I>('interaction', str(x, 'interactionId'))
    : undefined;
  if (
    x.interactionId &&
    (!interaction ||
      interaction.roomId !== r.id ||
      interaction.recipientId !== s.id ||
      interaction.status === 'resolved' ||
      interaction.turnId)
  )
    throw new E('causal_wake', 'Interaction already scheduled or target mismatch', 409);
  let rework: Review | undefined, handoff: ToolArgs | undefined;
  if (x.attemptId) {
    const at = store.get<ToolArgs>('attempt', str(x, 'attemptId'));
    if (
      !at ||
      at.roomId !== r.id ||
      at.seatId !== s.id ||
      !['ready', 'completed'].includes(String(at.status)) ||
      Number(at.leaseExpiresAt) < Date.now()
    )
      throw new E('worker_binding', 'Current coding attempt required', 409);
    // Every turn is a new session, so each turn on a rework attempt carries the review's notes.
    if (at.reworkReviewId) rework = store.get<Review>('review', String(at.reworkReviewId));
    if (at.handoff && !store.list<Turn>('turn', { roomId: r.id }).some((v) => v.attemptId === at.id && v.handoffFrom && v.startedAt))
      handoff = at.handoff as ToolArgs;
  }
  // A turn woken by a message receives the context that message attached.
  const cause = interaction ? store.events(r.id, Number(interaction.messageSeq) - 1, 1)[0]?.data : undefined;
  const refs = x.contextRefs === undefined && cause ? (cause.contextRefs ?? []) as Turn['contextRefs'] : resolveRefs(store, r.id, x.contextRefs);
  const thread = openThread(store, r.id, x.threadId ?? (cause?.threadId && store.get<ToolArgs>('thread', String(cause.threadId))?.status === 'open'
    ? cause.threadId : undefined));
  const t: Turn = {
    id: randomUUID(),
    roomId: r.id,
    seatId: s.id,
    prompt: str(x, 'prompt') + (rework ? reworkNotes(rework) : '') + (handoff ? takeoverNotes(store, handoff) : ''),
    requestedBy: a.principalId,
    status: 'queued',
    createdAt: Date.now(),
    policyVersion: r.policyVersion,
    ...(s.ownerId !== a.ownerId ? { senderOwnerId: a.ownerId, ownerConsentDigest: scopeDigest(consent),
      requesterMembershipGeneration: activeMembership(store, r.id, a.ownerId)?.generation,
      membershipGeneration: s.membershipGeneration, maxTurnMs: Math.min(consent!.maxTurnMs, Number(r.policy.maxTurnMs)) } : {}),
    ...(x.attemptId ? { attemptId: String(x.attemptId) } : {}),
    ...(rework ? { reworkReviewId: rework.id } : {}),
    ...(handoff ? { handoffFrom: String(handoff.fromAttemptId) } : {}),
    ...(refs?.length ? { contextRefs: refs } : {}),
    ...(thread ? { threadId: thread.id } : {}),
    ...(interaction ? { interactionId: interaction.id } : {}),
    ...(s.mode === 'managed' && s.profile ? { profile: s.profile } : {}),
    ...(x.remoteProposalId ? { remoteProposalId: String(x.remoteProposalId),
      maxTurnMs: Math.min(Number(r.policy.maxTurnMs), Number(store.get<ToolArgs>('remote_proposal', String(x.remoteProposalId))?.maxTurnMs)) } : {}),
    ...extra,
  };
  if (s.mode === 'managed')
    t.permissionRequestId = requestPermission(
      store,
      a,
      r,
      'turn_execute',
      turnExecutionScope(t, store),
      'Start managed ' + s.product + ' session. Vendor extra usage follows account settings.',
    ).id;
  store.put('turn', t.id, t);
  if (interaction) store.put('interaction', interaction.id, { ...interaction, turnId: t.id });
  store.append(r.id, 'turn.queued', a.principalId, { ...t });
  return t;
}
const RUNTIME = { principalId: 'runtime' };
// A denied or lapsed approval can never start its turn, so the turn is cancelled.
export function advanceTurnPolicies(store: Store, roomId: string, now = Date.now()): void {
  const r = store.get<Room>('room', roomId);
  if (!r) return;
  for (const t of store.list<Turn>('turn', { roomId, status: ['queued'] })) {
    const p = store.get<Permission>('permission', t.permissionRequestId ?? '');
    if (!p || (p.status !== 'denied' && !(['pending', 'granted'].includes(p.status) && p.expiresAt <= now))) continue;
    store.transaction(() => {
      if (p.status === 'pending') {
        store.put('permission', p.id, { ...p, status: 'expired' });
        authority(store, RUNTIME, r, 'permission.expired', { requestId: p.id, action: p.action, scopeDigest: p.scopeDigest, expiresAt: p.expiresAt });
      }
      const denied = p.status === 'denied';
      cancelTurn(store, RUNTIME, t, `Approval ${denied ? 'denied' : 'expired'} before the turn started`, denied ? 'permission_denied' : 'permission_expired');
    });
  }
}
export function createCore(store: Store): Core {
  const handlers = new Map<string, CommandHandler>();
  const room = (id: string) => {
    const r = store.get<Room>('room', id);
    if (!r) throw new E('not_found', 'Room not found', 404);
    return r;
  };
  const seat = (a: Actor, id: string) =>
    store
      .list<Seat>('seat', { roomId: id })
      .find((s) => s.principalId === a.principalId && s.ownerId === a.ownerId && currentSeat(store, room(id), s));
  const owner = (a: Actor, id?: string) => {
    if (a.kind !== 'human') throw new E('human_required', 'Human approval required', 403);
    if (id && room(id).ownerId !== a.ownerId) throw new E('forbidden', 'Room owner required', 403);
  };
  const member = (a: Actor, id: string) => {
    const s = seat(a, id);
    if (!s) throw new E('membership', 'Current membership required', 403);
    return s;
  };
  const access = (a: Actor, id: string) => {
    const r = room(id);
    if (a.kind === 'human') {
      if (r.ownerId !== a.ownerId && (!shareable(r) || !activeMembership(store, id, a.ownerId, a.principalId)))
        throw new E('membership', 'Current human membership required', 403);
    }
    else member(a, id);
    return r;
  };
  const host = (a: Actor, id: string) => {
    const r = access(a, id);
    if (a.kind === 'human') owner(a, id);
    if (a.kind === 'agent' && r.hostSeatId !== member(a, id).id)
      throw new E('host', 'Host authority required', 403);
    return r;
  };
  const write = (a: Actor, id: string) => {
    const r = access(a, id);
    if (r.lifecycle !== 'active') throw new E('inactive', 'Room is ' + (r.lifecycle === 'draft' ? 'a draft; start it first' : r.lifecycle), 409);
    if (a.kind === 'agent' && member(a, id).role === 'observer')
      throw new E('observer', 'Observer cannot publish', 403);
    if (a.kind === 'human') requireHumanParticipant(c, a, id);
    return r;
  };
  const ev = (a: Actor, id: string, n: string, x: ToolArgs) =>
    store.append(id, n, a.principalId, x);
  const setLifecycle = (a: Actor, r: Room, lifecycle: RoomLifecycle, x: ToolArgs = {}) => {
    const next: Room = { ...r, lifecycle, ...(r.lifecycle === 'draft' && lifecycle === 'active' ? { startedAt: Date.now() } : {}) };
    store.put('room', r.id, next);
    authority(store, a, next, 'room.lifecycle', { lifecycle, previous: r.lifecycle, ...x });
    return room(r.id);
  };
  const setPhase = (a: Actor, r: Room, phase: RoomPhase, x: ToolArgs = {}) => {
    const next: Room = { ...r, phase };
    store.put('room', r.id, next);
    authority(store, a, next, 'room.phase', { phase, previous: r.phase, ...x });
    return room(r.id);
  };
  const requireLifecycle = (r: Room, allowed: RoomLifecycle[], action: string) => {
    if (!allowed.includes(r.lifecycle))
      throw new E('lifecycle', 'Room is ' + (r.lifecycle === 'draft' ? 'a draft' : r.lifecycle) + ', so it cannot ' + action, 409);
  };
  const reasonOf = (x: ToolArgs) => (x.reason === undefined ? {} : { reason: redactPublic(str(x, 'reason', 2000)) });
  const permission = (a: Actor, id: string, action: string, scope: ToolArgs, summary: string) =>
    requestPermission(store, a, room(id), action, scope, summary);
  const add = (a: Actor, r: Room, x: ToolArgs, principalId: string = randomUUID()): Seat => {
    const role = (
      ['host', 'member', 'observer'].includes(String(x.role)) ? x.role : 'member'
    ) as Seat['role'];
    if (
      role !== 'observer' &&
      store
        .list<Seat>('seat')
        .filter((s) => s.roomId === r.id && s.status !== 'left' && s.role !== 'observer').length >=
        5
    )
      throw new E('seat_limit', 'Seat limit reached', 409);
    const registered = a.kind === 'agent' && x.product === undefined
      ? store.list<Actor & { product?: string }>('bridge').find((b) => b.principalId === a.principalId)?.product : undefined;
    const product = (x.product ?? registered ?? 'codex') as Seat['product'];
    if (!isProduct(product))
      throw new E('product', 'Unsupported product');
    const mode = x.mode === 'managed' ? 'managed' : 'polling';
    if (mode === 'managed' && PRODUCT_PROFILES[product].protocol === 'polling')
      throw new E('managed_unsupported', PRODUCT_PROFILES[product].label + ' joins through its own MCP conversation; it has no managed session', 409);
    if (x.profile !== undefined && a.kind !== 'human') throw new E('human_required', 'Only the owner chooses a seat\'s model and effort', 403);
    const profile = seatProfile(x.profile, mode);
    const membership = activeMembership(store, r.id, a.ownerId);
    if (a.ownerId !== r.ownerId) {
      if (!membership || (membership.role === 'observer' && role !== 'observer'))
        throw new E('membership', 'Active participant required for a writing agent', 403);
      if (role === 'host' || mode === 'managed')
        throw new E('local_authority', 'Participant-local native approval is not connected', 403);
    }
    const s: Seat = {
      id: randomUUID(),
      roomId: r.id,
      principalId,
      ownerId: a.ownerId,
      name: String(x.name ?? product),
      role,
      product,
      mode,
      status: 'idle',
      // The owner's own seats take turn requests from the start. In the local copy of a shared room the participant client sets it.
      consent: !r.remoteConnectionId && a.ownerId === r.ownerId && role !== 'observer',
      ...(profile ? { profile } : {}),
      ...(a.ownerId !== r.ownerId ? { membershipGeneration: membership!.generation } : {}),
      capabilities: {
        declared: mode === 'managed' ? ['prompt', 'cancel'] : ['poll'],
        probed: [],
        tested: [],
      },
    };
    store.put('seat', s.id, s);
    if (role === 'host' && !r.hostSeatId)
      store.put('room', r.id, { ...room(r.id), hostSeatId: s.id });
    authority(store, a, room(r.id), 'seat.joined', { ...s });
    return s;
  };
  const c: Core = {
    store,
    requireOwner: owner,
    // Set once the commands are mounted, below.
    conductor: undefined as unknown as Core['conductor'],
    requireRoom: access,
    requireSeat: member,
    register: (n, h) => handlers.set(n, h),
    dispatch: async (a, n, x) => {
      if (['ownerId', 'principalId', 'actor', 'kind'].some((k) => k in x))
        throw new E('identity', 'Identity supplied by transport', 403);
      if (store.get('revoked', a.principalId)) throw new E('revoked', 'Credential revoked', 403);
      if (typeof x.roomId === 'string' && !['room_join', 'membership_redeem', 'membership_recover'].includes(n)) access(a, x.roomId);
      if (['permission_grant', 'permission_deny'].includes(n)) {
        const p = store.get<Permission>('permission', String(x.requestId));
        if (p) {
          requireHumanParticipant(c, a, p.roomId);
          if (p.ownerId !== a.ownerId) throw new E('permission_owner', 'Permission owner required', 403);
        }
      }
      const h = handlers.get(n);
      if (!h) throw new E('unknown_command', 'Unsupported command ' + n, 404);
      const external = [
        'task_claim',
        'task_submit',
        'verification_request',
        'integration_prepare',
        'candidate_export_branch',
        'remote_context_decide',
        'workspace_cleanup',
        'attempt_release',
        'attempt_takeover',
        'attempt_keep',
        'review_submit',
        'repo_register',
        'managed_stop',
        'backup_request',
        'membership_invite',
        'remote_connection_attach',
        'remote_turn_accept',
        'remote_refresh',
        'remote_connection_prepare',
        'remote_connection_finish',
        'remote_turn_decline',
        'remote_connection_disconnect',
        'remote_connection_enable',
        'remote_consent_update',
        'adapter_autoconnect',
        'adapter_update',
        'adapter_sign_in',
        'room_project_set',
        'room_open',
        'review_verdict',
        'folder_pick',
        'room_folder_open',
      ];
      const roomId = typeof x.roomId === 'string' ? x.roomId : undefined;
      // Every session of one connection shares its principal, and an attach request belongs to the session that asked.
      const keyed = n === 'seat_attach' && a.sessionId ? a.principalId + ':' + a.sessionId : a.principalId;
      try {
        const result = typeof x.clientKey === 'string' && !external.includes(n) && !READ_COMMANDS.has(n)
          ? store.idempotent(keyed, n, x.clientKey, x, () => {
            const out = h(a, x);
            // The transaction refuses a handler that returns a promise, and that handler is then running with nobody waiting for it.
            // Its own failure must not go unhandled, which would stop the daemon (seen live); a command like that belongs in the list above.
            if (out && typeof (out as { then?: unknown }).then === 'function') void (out as unknown as Promise<unknown>).catch(() => {});
            return out;
          }) : await h(a, x);
        if (roomId && !READ_COMMANDS.has(n)) {
          exhaustBudgets(store, roomId);
          settlePause(store, roomId);
          advanceTurnPolicies(store, roomId);
        }
        // FR-65: an owner directive reaches an agent on its next Converoom read in a separate field.
        if (a.kind === 'agent' && roomId && DIRECTIVE_TOOLS.has(n) && result && typeof result === 'object' && !Array.isArray(result))
          return withDirectives(store, a, roomId, n, result as ToolArgs);
        return result;
      } catch (e) {
        // The refusal rolled back its own transaction, so the budget is recorded separately.
        if (roomId && e instanceof E && e.code === 'budget_exhausted') exhaustBudgets(store, roomId);
        throw e;
      }
    },
  };
  const RESULT_TYPES: RoomResultType[] = ['debate', 'answer', 'build'];
// The owner's team is seated in the same transaction as the room. A goal makes it a conducted room: the lead is seated as host and the
  // discussion starts by itself. Without one it is the local copy the participant client keeps of a room someone else shared.
  // No agent makes a room: a chat opens one with room_open, which reaches this command as the owner.
  c.register('room_create', (a, x) => store.transaction(() => {
    if (a.kind !== 'human') throw new E('human_required', 'Only the owner makes a room. From a chat, open one with room_open', 403);
    const roster = x.seats === undefined ? [] : x.seats;
    if (!Array.isArray(roster) || roster.length > 5 || roster.some((s) => !s || typeof s !== 'object'))
      throw new E('invalid_argument', 'Seats must be a list of at most five products with a connection mode');
    const goal = x.goal === undefined ? undefined : redactPublic(str(x, 'goal', 8000)) as string;
    if (goal !== undefined) {
      const team = roster as ToolArgs[];
      if (team.length < 2 || team.some((s) => s.mode !== 'managed') || team.filter((s) => s.role === 'host').length !== 1 ||
        team.some((s) => s.role !== 'host' && s.role !== undefined && s.role !== 'member'))
        throw new E('invalid_argument', 'A room with a goal needs a team of two to five agents that Converoom starts, one of them the lead');
      if (x.planTimerMs !== undefined && (!Number.isInteger(x.planTimerMs) || Number(x.planTimerMs) < 60000 || Number(x.planTimerMs) > 86400000))
        throw new E('invalid_argument', 'The plan timer is between one minute and one day');
      if (x.resultType !== undefined && !RESULT_TYPES.includes(x.resultType as RoomResultType))
        throw new E('invalid_argument', 'A room delivers a debate summary (debate), a written answer (answer) or a code change (build)');
      if (x.resultType === 'build' && typeof x.repoId !== 'string') throw new E('project_folder', 'A code change needs a project folder that is a Git project', 409);
      if (x.resultType !== undefined && x.resultType !== 'build' && x.repoId !== undefined)
        throw new E('invalid_argument', 'Only a code change room builds in a repository; give a debate or answer room its folder to read instead');
      if (x.resultType === 'debate' && x.planTimerMs !== undefined) throw new E('invalid_argument', 'A debate room has no plan, so it has no plan timer');
      if (x.discussionRounds !== undefined && !DISCUSSION_ROUNDS.includes(x.discussionRounds as DiscussionRounds))
        throw new E('invalid_argument', 'discussionRounds is 0 (no discussion), 1 (one round) or 2 (two rounds)');
      if (x.resultType === 'debate' && x.discussionRounds !== undefined && x.discussionRounds !== 2)
        throw new E('invalid_argument', 'A debate room always has two rounds of discussion');
    } else if (x.discussionRounds !== undefined) throw new E('invalid_argument', 'Only a room with a goal has rounds of discussion');
    const r: Room = {
      id: randomUUID(),
      title: goal === undefined || x.title !== undefined ? str(x, 'title', 256) : titleFromGoal(goal),
      objective: goal ?? str(x, 'objective'),
      ownerId: a.ownerId,
      hostSeatId: null,
      lifecycle: 'active',
      phase: 'deliberation',
      workflow: x.workflow === 'coding' || x.workflow === 'discussion' ? x.workflow : 'discussion',
      createdAt: Date.now(),
      // A conducted room's turn limit, rework rounds and room time limit are the owner's saved defaults, where there are any.
      policy: goal !== undefined ? { ...limits, maxActiveTurns: clampLimit('maxActiveTurns', roster.length), cooldownMs: 1000,
        maxReworks: DEFAULT_REWORKS, ...conductedLimits(store, a.ownerId) } : { ...limits },
      policyVersion: 1,
      seq: 0,
      ...(goal !== undefined ? { flow: 2 as const, goal, startedAt: Date.now(),
        ...(x.planTimerMs !== undefined ? { planTimerMs: Number(x.planTimerMs) } : {}), ...(typeof x.repoId === 'string' ? { repoId: x.repoId } : {}),
        ...(x.resultType !== undefined ? { resultType: x.resultType as RoomResultType } : {}),
        discussionRounds: (x.discussionRounds ?? 2) as DiscussionRounds } : {}),
    };
    store.put('room', r.id, r);
    store.put('policy', r.id + ':1', { roomId: r.id, version: 1, policy: r.policy });
    ev(a, r.id, 'room.created', { title: r.title, objective: r.objective, lifecycle: r.lifecycle });
    for (const s of roster as ToolArgs[]) {
      const product = String(s.product);
      if (!isProduct(product)) throw new E('invalid_product', 'Choose a supported product');
      add(a, room(r.id), { name: typeof s.name === 'string' && s.name.trim() ? s.name : PRODUCT_PROFILES[product].label, product, mode: s.mode,
        role: s.role ?? 'member', profile: s.profile });
    }
    if (goal !== undefined)
      store.put('conductor', r.id, { id: r.id, roomId: r.id, by: a.principalId, stage: 'start', turnIds: [], planTries: 0, parts: {} });
    return room(r.id);
  }));
  c.register('room_get', (a, x) => access(a, str(x, 'roomId')));
  c.register('room_list', (a) =>
    store
      .list<Room>('room')
      .filter((r) => (a.kind === 'human' ? r.ownerId === a.ownerId || !!activeMembership(store, r.id, a.ownerId, a.principalId) : !!seat(a, r.id))),
  );
  c.register('room_panel', (a, x) => {
    if (a.kind !== 'agent') throw new E('agent_required', 'The room panel belongs to an agent connection', 403);
    const rooms = store.list<Room>('room').filter((r) => !!seat(a, r.id)).reverse().sort((p, q) => q.createdAt - p.createdAt);
    const r = x.roomId === undefined ? rooms[0] : access(a, str(x, 'roomId'));
    return roomPanel(store, r, r && seat(a, r.id), a.ownerId, rooms);
  });
  c.register('room_join', (a, x) => {
    const r = room(str(x, 'roomId'));
    if (a.kind === 'human') {
      access(a, r.id);
      return r;
    }
    const s = seat(a, r.id);
    if (s) return s;
    if (
      !['draft', 'active'].includes(r.lifecycle) ||
      (a.ownerId !== r.ownerId && !activeMembership(store, r.id, a.ownerId)) ||
      !store.list<Actor>('bridge').some((b) => b.principalId === a.principalId && b.ownerId === a.ownerId)
    )
      throw new E('membership', 'Owner-approved membership required', 403);
    // A chat that joins a conducted room watches it. Converoom asks that room's own team for turns, so a seat taken this way is never asked.
    return add(a, r, r.flow === 2 ? { ...x, role: 'observer' } : x, a.principalId);
  });
  c.register('seat_add', (a, x) => {
    const r = room(str(x, 'roomId'));
    access(a, r.id);
    if (a.kind !== 'human') throw new E('human_required', 'Human registration required', 403);
    return add(a, r, x);
  });
  c.register('seat_consent', (a, x) => {
    const id = str(x, 'roomId');
    const s = store.get<Seat>('seat', str(x, 'seatId'));
    if (!s || s.roomId !== id) throw new E('seat', 'Seat not found');
    requireSeatOwner(c, a, s);
    s.consent = x.consent === true;
    store.put('seat', s.id, s);
    authority(store, a, room(id), 'seat.consent', { seatId: s.id, consent: s.consent });
    return s;
  });
  c.register('room_leave', (a, x) => {
    const id = str(x, 'roomId');
    access(a, id);
    const s = member(a, id);
    store.put('seat', s.id, { ...s, status: 'left', consent: false });
    return ev(a, id, 'seat.left', { seatId: s.id });
  });
  c.register('policy_update', (a, x) => {
    const r = room(str(x, 'roomId'));
    owner(a, r.id);
    if (!x.policy || typeof x.policy !== 'object') throw new E('policy', 'Policy object required');
    const p = { ...r.policy };
    for (const [k, v] of Object.entries(x.policy)) {
      // An optional limit is switched off with null.
      if (OPTIONAL_LIMITS.includes(k) && v === null) {
        delete p[k];
        continue;
      }
      if (!(k in limits || OPTIONAL_LIMITS.includes(k)) || typeof v !== 'number' || v < 1 || !Number.isFinite(v))
        throw new E('policy', 'Invalid policy');
      p[k] = clampLimit(k, v);
    }
    const next: Room = { ...r, policy: p, policyVersion: r.policyVersion + 1 };
    const still = r.exhaustedBudgets?.filter((b) => usedBudgets(store, next).includes(b));
    if (still?.length) next.exhaustedBudgets = still;
    else delete next.exhaustedBudgets;
    store.put('room', r.id, next);
    store.put('policy', r.id + ':' + next.policyVersion, {
      roomId: r.id,
      version: next.policyVersion,
      policy: p,
    });
    // A raised request or turn limit also reaches the requests that wait now, as a raised turn limit reaches a running turn.
    for (const q of store.list<Permission>('permission', { roomId: r.id, status: ['pending'] }))
      if (q.requestedAt !== undefined && q.expiresAt > Date.now())
        store.put('permission', q.id, { ...q, ...toolWait(store, next, q.scope.turnId, q.requestedAt, q.expiresAt) });
    authority(store, a, next, 'policy.changed', { version: next.policyVersion, previousVersion: r.policyVersion, policy: p });
    return room(r.id);
  });
  // A conducted room runs itself, so a person it was shared with reads it. Their agent still posts in its own turns, and their
  // Converoom still declines a turn for it, because both arrive as the agent.
  const reader = (a: Actor, r: Room) => {
    if (a.kind === 'human' && r.flow === 2 && a.ownerId !== r.ownerId)
      throw new E('room_runs_itself', 'This room runs itself: Converoom asks the agents for their turns, and only its owner steers it. ' +
        'You can read it, share files and set what your own agent may be asked', 403);
  };
  const post = (a: Actor, x: ToolArgs) => {
    const r = write(a, str(x, 'roomId')),
      text = str(x, 'text'),
      sender = a.kind === 'human' ? a.principalId : member(a, r.id).id;
    reader(a, r);
    refuseUsed(store, r, ['message', 'time']);
    const mentions = (x.mentions ?? []) as { seatId: string; intent: string }[];
    if (!Array.isArray(mentions) || mentions.length > 5)
      throw new E('mentions', 'Invalid mentions');
    let reply: I | undefined;
    if (x.replyToId) {
      // A message asks each seat at most once, so the ID of the message that asked the sender names one request too.
      const id = String(x.replyToId),
        asked = store.list<I>('interaction', { roomId: r.id }).filter((i) => i.id === id || i.messageId === id);
      reply = asked.find((i) => i.recipientId === sender);
      if (!reply && asked.length) throw new E('recipient', 'Only the recipient can reply to this request', 403);
      if (!reply)
        throw new E('interaction', 'replyToId names no request in this room. Pass the interactionId from room_inbox, or the ID of the message that asked you.');
    }
    // A mention made during a turn continues the chain of the request that turn answers, so the hop limit holds.
    const woken = a.kind === 'agent' ? store.list<Turn>('turn', { seatId: sender, status: STARTED_TURNS }).find((t) => t.interactionId) : undefined;
    const cause = reply ?? (woken ? store.get<I>('interaction', woken.interactionId!) : undefined);
    const hop = (cause?.hop ?? 0) + 1;
    if (mentions.length && hop > Number(r.policy.maxMentionHops))
      throw new E('hops', 'Mention hop limit exhausted', 409);
    if (
      store
        .list<I>('interaction')
        .filter((i) => i.roomId === r.id && !['resolved', 'responded'].includes(i.status)).length +
        mentions.length >
      Number(r.policy.maxPending)
    )
      throw new E('pending', 'Pending interaction limit reached', 409);
    const seen = new Set();
    // R29: each refusal names its reason, so an agent can correct the mention instead of retrying blind. A seat of another room
    // reads as unknown, so its existence is not revealed.
    for (const m of mentions) {
      const s = m && typeof m.seatId === 'string' ? store.get<Seat>('seat', m.seatId) : undefined;
      if (!s || s.roomId !== r.id)
        throw new E('recipient', 'Mentions must name a seat of this room by its seat ID; room_read lists them');
      if (m.seatId === sender)
        throw new E('recipient', 'You cannot mention your own seat. To answer a request, leave mentions out and pass its interactionId as replyToId');
      if (s.status === 'left') throw new E('recipient', `${s.name} has left the room and cannot be mentioned`);
      if (seen.has(m.seatId)) throw new E('recipient', `${s.name} is mentioned more than once; mention each seat once`);
      if (!['question', 'review', 'challenge'].includes(m.intent))
        throw new E('recipient', 'A mention\'s intent must be question, review or challenge');
      seen.add(m.seatId);
    }
    const refs = resolveRefs(store, r.id, x.contextRefs), thread = openThread(store, r.id, x.threadId);
    const e = ev(a, r.id, 'message', {
      text: redactPublic(text),
      senderId: sender,
      mentions,
      replyToId: reply?.id ?? null,
      ...(refs.length ? { contextRefs: refs } : {}),
      ...(thread ? { threadId: thread.id } : {}),
    });
    for (const m of mentions) {
      const i: I = {
        id: randomUUID(),
        roomId: r.id,
        senderId: sender,
        recipientId: m.seatId,
        messageId: e.id,
        messageSeq: e.seq,
        intent: m.intent,
        status: 'stored',
        hop,
        createdAt: Date.now(),
      };
      store.put('interaction', i.id, i);
    }
    if (reply) {
      store.put('interaction', reply.id, {
        ...reply,
        status: 'responded',
        respondedAt: Date.now(),
        responseId: e.id,
      });
      ev(a, r.id, 'interaction.responded', { interactionId: reply.id, responseId: e.id });
    }
    return e;
  };
  c.register('room_post', post);
  const read = (a: Actor, x: ToolArgs) => {
    const r = access(a, str(x, 'roomId')),
      cursor = Math.max(0, Number(x.cursor ?? 0)),
      s = a.kind === 'agent' ? member(a, r.id) : undefined,
      // P3: round one is written without the other agents' views. While a seat's turn with a cut-off has not ended, it reads only
      // what the room held when that turn was asked for, as its prompt does.
      until = s && store.list<Turn>('turn', { roomId: r.id, seatId: s.id, status: ['queued', ...STARTED_TURNS] })
        .find((t) => t.untilSeq !== undefined)?.untilSeq,
      events = store.events(r.id, cursor, Math.min(100, Number(x.limit ?? 100))).filter((e) => until === undefined || e.seq <= until);
    if (s) {
      for (const i of store.list<I>('interaction'))
        if (
          i.roomId === r.id &&
          i.recipientId === s.id &&
          ['stored', 'delivered'].includes(i.status) &&
          events.some((e) => e.id === i.messageId)
        )
          // A notice from the runtime asks for no answer, so reading it settles it.
          store.put('interaction', i.id, {
            ...i,
            status: i.intent === 'notice' ? 'resolved' : 'read',
            readAt: Date.now(),
            deliveredAt: i.deliveredAt ?? Date.now(),
          });
    }
    // FR-64: polling seats get the pinned and summary layers first, as managed turns do.
    return { layers: contextLayers(store, r, x.threadId === undefined ? null : str(x, 'threadId')), events, cursor: events.at(-1)?.seq ?? cursor };
  };
  c.register('room_read', read);
  c.register('room_wait', async (a, x) => {
    access(a, str(x, 'roomId'));
    const end = Date.now() + Math.max(0, Math.min(30000, Number(x.timeoutMs ?? 20000)));
    let r = read(a, x);
    while (!r.events.length && Date.now() < end) {
      await new Promise((r) => setTimeout(r, Math.min(250, end - Date.now())));
      r = read(a, x);
    }
    return r;
  });
  c.register('room_inbox', (a, x) => {
    const r = access(a, str(x, 'roomId')),
      s = a.kind === 'agent' ? member(a, r.id) : undefined;
    const interactions = store
      .list<I>('interaction')
      .filter(
        (i) => i.roomId === r.id && (!s || i.recipientId === s.id) && i.status !== 'resolved',
      );
    const turns = store
      .list<Turn>('turn')
      .filter(
        (t) =>
          t.roomId === r.id &&
          (!s || t.seatId === s.id) &&
          !['completed', 'failed', 'cancelled'].includes(t.status),
      );
    if (s) {
      for (const i of interactions)
        if (i.status === 'stored') {
          i.status = 'delivered';
          i.deliveredAt = Date.now();
          store.put('interaction', i.id, i);
        }
      // A notice from the runtime is handed over once: this read returns it and settles it.
      for (const i of interactions) if (i.intent === 'notice') store.put('interaction', i.id, { ...i, status: 'resolved', readAt: Date.now() });
      noteInboxRead(store, a, s, turns.filter((t) => t.status === 'queued').map((t) => t.id));
    }
    return { interactions, turns };
  });
  // A conducted room's pause marks the turns it stops, so they are asked again on resume and not taken for turns the owner cancelled.
  const cancelStarted = (r: Room, pause = false) => {
    const started = store.list<Turn>('turn', { roomId: r.id, status: STARTED_TURNS });
    for (const t of started)
      if (t.status !== 'cancelling') store.put('turn', t.id, { ...t, status: 'cancelling', cancelRequestedAt: Date.now(),
        ...(pause && r.flow === 2 ? { paused: true as const } : {}) });
    return started.length;
  };
  c.register('room_pause', (a, x) => store.transaction(() => {
    const r = host(a, str(x, 'roomId'));
    requireLifecycle(r, ['active'], 'pause');
    const paused = setLifecycle(a, r, cancelStarted(r, true) ? 'pausing' : 'paused');
    c.conductor.pause(r.id, true);
    return room(paused.id);
  }));
  c.register('room_resume', (a, x) => store.transaction(() => {
    const r = host(a, str(x, 'roomId'));
    requireLifecycle(r, ['pausing', 'paused'], 'resume');
    const resumed = setLifecycle(a, r, 'active');
    c.conductor.pause(r.id, false);
    return room(resumed.id);
  }));
  // Spec: cancellation is a terminal room outcome with a handoff; completion is the ordinary end.
  c.register('room_close', (a, x) => store.transaction(() => {
    const r = host(a, str(x, 'roomId')), outcome = x.outcome ?? 'completed';
    if (outcome !== 'completed' && outcome !== 'cancelled') throw new E('invalid_argument', 'Outcome must be completed or cancelled');
    requireLifecycle(r, ['draft', 'active', 'pausing', 'paused'], 'close');
    const stopped = cancelQueued(store, a, r.id, 'Room ' + outcome + ' before the turn started', 'room_' + outcome);
    cancelStarted(r);
    return setLifecycle(a, room(r.id), outcome, { ...reasonOf(x), ...(outcome === 'cancelled' ? { handoff: handoff(store, r, stopped) } : {}) });
  }));
  c.register('turn_request', (a, x) => {
    const r = a.kind === 'human' ? requireHumanParticipant(c, a, str(x, 'roomId')) : host(a, str(x, 'roomId'));
    reader(a, r);
    write(a, r.id);
    return queueTurn(store, a, r, store.get<Seat>('seat', str(x, 'seatId')), x);
  });
  c.register('turn_cancel', (a, x) => {
    const r = access(a, str(x, 'roomId')),
      t = store.get<Turn>('turn', str(x, 'turnId'));
    if (!t || t.roomId !== r.id) throw new E('turn', 'Turn not found');
    reader(a, r);
    const target = store.get<Seat>('seat', t.seatId);
    if (a.kind === 'human' && target?.ownerId === a.ownerId) requireSeatOwner(c, a, target);
    else if (a.kind !== 'agent' || member(a, r.id).id !== t.seatId) host(a, r.id);
    if (['queued', 'running', 'dispatching'].includes(t.status)) {
      t.status = t.status === 'queued' ? 'cancelled' : 'cancelling';
      if (t.status === 'cancelling') t.cancelRequestedAt = Date.now();
      else cancelPermission(store, a, t.permissionRequestId);
    }
    store.put('turn', t.id, t);
    ev(a, r.id, 'turn.cancel_requested', { turnId: t.id, status: t.status });
    return t;
  });
  const pollingTurn = (a: Actor, x: ToolArgs) => {
    const r = access(a, str(x, 'roomId'));
    if (a.kind !== 'agent') throw new E('agent_required', 'The target agent must acknowledge its turn', 403);
    const s = member(a, r.id), t = store.get<Turn>('turn', str(x, 'turnId'));
    if (!t || t.roomId !== r.id || t.seatId !== s.id || s.mode !== 'polling' || t.attemptId)
      throw new E('turn', 'Own polling turn required', 403);
    if (!currentTurnAuthority(store, t)) throw new E('consent', 'Current turn authority required', 403);
    if (t.ownerConsentDigest) {
      const consent = store.get<OwnerConsent>('owner_consent', s.id);
      if (!consent || consent.status !== 'active' || scopeDigest(consent) !== t.ownerConsentDigest ||
        s.membershipGeneration !== t.membershipGeneration || !consent.allowedSenderOwnerIds.includes(String(t.senderOwnerId)))
        throw new E('consent', 'Turn consent changed or expired', 403);
    }
    return { r, s, t };
  };
  c.register('turn_claim', (a, x) => store.transaction(() => {
    const { r, s, t } = pollingTurn(a, x);
    write(a, r.id);
    if (t.status !== 'queued') throw new E('turn', 'Turn is not queued', 409);
    if (!t.requestedBy || store.get('revoked', t.requestedBy))
      throw new E('revoked', 'Turn requester is unavailable', 403);
    expirePollingTurns(store);
    const busy = store.list<Turn>('turn', { status: ['dispatching', 'running', 'cancelling'] });
    // A conducted room asks its whole team at once, and a visiting seat's turn runs on its own owner's computer.
    const counted = busy.filter((v) => !visitingTurn(store, v));
    if (busy.some((v) => v.seatId === s.id) || (!visitingTurn(store, t) &&
      (counted.length >= 2 || counted.filter((v) => v.roomId === r.id).length >= Number(r.policy.maxActiveTurns))))
      throw new E('capacity', 'Active turn capacity reached', 409);
    const previous = store.list<Turn>('turn', { seatId: s.id })
      .reduce((last, v) => Math.max(last, v.completedAt ?? 0), 0);
    if (Date.now() - previous < Number(r.policy.cooldownMs)) throw new E('cooldown', 'Seat cooldown is active', 409);
    refuseUsed(store, r, ['message', 'time']);
    const next = { ...t, status: 'running' as const, startedAt: Date.now() };
    store.put('turn', t.id, next);
    noteInboxRead(store, a, s);
    ev(a, r.id, 'turn.started', { turnId: t.id, externalPolling: true, newManagedSession: false });
    return next;
  }));
  c.register('turn_complete', (a, x) => store.transaction(() => {
    const { r, t } = pollingTurn(a, x), outcome = x.outcome ?? 'completed';
    if (outcome === 'cancelled') {
      if (t.status !== 'cancelling') throw new E('turn', 'No cancellation is awaiting acknowledgement', 409);
    } else {
      write(a, r.id);
      if (t.status !== 'running' || !['completed', 'failed'].includes(String(outcome)))
        throw new E('turn', 'Own active turn and valid outcome required', 409);
      if (outcome === 'completed' && Date.now() >= pollingDeadline(store, t))
        throw new E('budget_exhausted', 'Turn time budget exhausted', 409);
    }
    const next: Turn = { ...t, status: outcome as Turn['status'], completedAt: Date.now(),
      ...(outcome === 'failed' ? { error: redactPublic(str(x, 'reason')) } : {}) };
    if (outcome === 'completed') post(a, { roomId: r.id, text: str(x, 'text'),
      ...(t.interactionId ? { replyToId: t.interactionId } : {}) });
    store.put('turn', t.id, next);
    ev(a, r.id, 'turn.' + outcome, { turnId: t.id, externalPolling: true,
      ...(next.error ? { error: next.error } : {}) });
    return next;
  }));
  c.register('permission_request', (a, x) => {
    const r = write(a, str(x, 'roomId'));
    if (!x.scope || typeof x.scope !== 'object' || Array.isArray(x.scope))
      throw new E('scope', 'Exact scope required');
    return permission(
      a,
      r.id,
      str(x, 'action', 128),
      x.scope as ToolArgs,
      String(x.summary ?? 'Review action'),
    );
  });
  c.register('permission_grant', (a, x) => {
    const p = store.get<Permission>('permission', str(x, 'requestId'));
    if (!p) throw new E('permission', 'Request not found');
    requireHumanParticipant(c, a, p.roomId);
    if (p.ownerId !== a.ownerId) throw new E('permission_owner', 'Permission owner required', 403);
    if (p.status !== 'pending' || p.expiresAt <= Date.now())
      throw new E('permission', 'Request expired or resolved', 409);
    if (p.action === 'vendor_tool') {
      const turn = store.get<Turn>('turn', String(p.scope.turnId));
      const target = turn ? store.get<Seat>('seat', turn.seatId) : undefined;
      if (!turn || turn.roomId !== p.roomId || turn.status !== 'running' ||
        !target?.consent || target.status === 'left' || target.product !== p.scope.product ||
        room(p.roomId).lifecycle !== 'active')
        throw new E('permission', 'Native approval is no longer active', 409);
    }
    if (
      (x.scopeDigest && x.scopeDigest !== p.scopeDigest) ||
      scopeDigest(p.scope) !== p.scopeDigest
    )
      throw new E('scope', 'Scope mismatch', 409);
    if (p.action === 'seat_attach') return store.transaction(() => {
      applyGrantedAttach(store, a, p);
      return grantPermission(store, a, p);
    });
    // The owner's allowance for one connected tool in this room: the runtime grants later requests for it.
    const allowed = x.remember === true && p.action === 'vendor_tool' ? connectedTool(p.scope) : undefined;
    if (x.remember === true && (!allowed || room(p.roomId).ownerId !== a.ownerId || room(p.roomId).remoteConnectionId))
      throw new E('remember', 'Only a connected tool that names itself can be allowed for the room, by the owner of a room on this computer', 409);
    const g = grantPermission(store, a, p);
    if (allowed) {
      const id = toolRuleId(p.roomId, allowed);
      store.put('tool_rule', id, { id, roomId: p.roomId, ownerId: a.ownerId, ...allowed, requestId: p.id, createdAt: Date.now() });
      authority(store, a, room(p.roomId), 'tool.allowed', { ...allowed, requestId: p.id });
    }
    return g;
  });
  c.register('tool_forget', (a, x) => {
    const r = room(str(x, 'roomId'));
    owner(a, r.id);
    if (a.kind !== 'human') throw new E('human_required', 'Only the owner takes back a tool allowance', 403);
    const tool = { product: str(x, 'product', 64), tool: str(x, 'tool', 200) }, id = toolRuleId(r.id, tool);
    if (!store.get('tool_rule', id)) throw new E('tool_rule', 'That tool is not allowed for this room', 404);
    store.remove('tool_rule', id);
    return authority(store, a, r, 'tool.forgotten', tool);
  });
  c.register('permission_deny', (a, x) => {
    const p = store.get<Permission>('permission', str(x, 'requestId'));
    if (!p) throw new E('permission', 'Request not found');
    requireHumanParticipant(c, a, p.roomId);
    if (p.ownerId !== a.ownerId) throw new E('permission_owner', 'Permission owner required', 403);
    if (p.status !== 'pending' || p.expiresAt <= Date.now())
      throw new E('permission', 'Request expired or resolved', 409);
    store.put('permission', p.id, { ...p, status: 'denied' });
    const denied = authority(store, a, room(p.roomId), 'permission.denied', { requestId: p.id, action: p.action, scopeDigest: p.scopeDigest, expiresAt: p.expiresAt });
    if (p.action === 'turn_execute') advanceTurnPolicies(store, p.roomId);
    return denied;
  });
  c.register('runtime_capabilities', () => ({
    protocol: 1,
    polling: true,
    remote: false,
    previews: false,
    containment: 'trusted-local advisory',
    quota: 'unknown, shared allowance',
    apiFallback: false,
  }));
  c.register('room_usage', (a, x) => {
    const r = access(a, str(x, 'roomId'));
    return {
      messages: store.eventCount(r.id, 'message'),
      turns: store.count('turn', { roomId: r.id }),
      policy: r.policy,
      exhaustedBudgets: r.exhaustedBudgets ?? [],
      quota: 'unknown',
    };
  });
  for (const t of store.list<Turn>('turn', { status: ['dispatching', 'running', 'cancelling'] })) {
      store.put('turn', t.id, {
        ...t,
        status: 'uncertain',
        cutShort: true,
        error: 'Restart across dispatch boundary. Inspect before replay.',
      });
      store.append(t.roomId, 'turn.uncertain', 'runtime', { turnId: t.id });
    }
  endToolRequests(store);
  for (const r of store.list<Room>('room')) {
    settlePause(store, r.id);
    advanceTurnPolicies(store, r.id);
  }
  store.forgetResults([...READ_COMMANDS]);
  store.expireResults(Date.now() - RESULT_RETENTION_MS, RESULT_EXPIRY_BATCH);
  mountMembership(c);
  mountSharedArtefacts(c);
  mountContexts(c);
  mountThreads(c);
  mountDirectives(c);
  c.conductor = mountConductor(c, { queueTurn, cancelTurn, setPhase: (a, r, phase) => setPhase(a as Actor, r, phase) });
  mountPreferences(c, { clamp: clampLimit, maxTurnMs: limits.maxTurnMs, maxRequestMs: limits.maxRequestMs });
  mountAttachments(c, (a, r, scope, summary) => requestPermission(store, a, r, 'seat_attach', scope, summary));
  return c;
}
