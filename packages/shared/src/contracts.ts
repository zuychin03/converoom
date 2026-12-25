import type { Product } from './products.js';
export type { Product } from './products.js';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ToolArgs = Record<string, unknown>;
export interface CommandResult<T = unknown> { result: T; committed: boolean | null; retrySafe: boolean }
export interface CommandFailure { error: { code?: string; message: string; committed: boolean | null; retrySafe: boolean } }
export interface Actor {
  kind: 'human' | 'agent';
  principalId: string;
  ownerId: string;
  seatId?: string;
  // The MCP process an agent call came through, supplied by the transport; push wakes are bound to one.
  sessionId?: string;
  // The push bridge whose transport vouched for sessionId.
  sessionBridge?: 'claude' | 'opencode' | 'cursor';
}
export interface Event {
  id: string;
  roomId: string;
  seq: number;
  type: string;
  actorId: string;
  at: number;
  data: ToolArgs;
}
export type RoomBudget = 'message' | 'turn' | 'time';
export type RoomLifecycle = 'draft' | 'active' | 'pausing' | 'paused' | 'completed' | 'cancelled' | 'archived';
export type RoomPhase = 'deliberation' | 'decision_proposed' | 'owner_review' | 'execution' | 'verification' | 'handoff';
export const ENDED_ROOMS: readonly RoomLifecycle[] = ['completed', 'cancelled', 'archived'];
export interface Room {
  id: string;
  title: string;
  objective: string;
  ownerId: string;
  hostSeatId: string | null;
  // FR-61: what the current host inherited at its transfer.
  lifecycle: RoomLifecycle;
  phase: RoomPhase;
  workflow: 'discussion' | 'coding';
  createdAt: number;
  startedAt?: number;
  policy: ToolArgs;
  policyVersion: number;
  seq: number;
  remoteConnectionId?: string;
  // A folder on this computer that the owner lets the room's agents read, such as the project under discussion.
  projectDir?: string;
  exhaustedBudgets?: RoomBudget[];
  // V2: the runtime conducts the room from its goal to a result; only the plan waits for the owner.
  flow?: 2;
  goal?: string;
  // The plan approves itself this long after it is proposed.
  planTimerMs?: number;
  repoId?: string;
  // What the owner chose the room to deliver. A room made before the choice existed has none, and its lead picks build or answer.
  resultType?: RoomResultType;
  // 0.7.0: rounds of discussion before the plan. A room made before the choice existed has none and had two.
  discussionRounds?: DiscussionRounds;
}
export type RoomResultType = 'debate' | 'answer' | 'build';
export type DiscussionRounds = 0 | 1 | 2;
export const DISCUSSION_ROUNDS: readonly DiscussionRounds[] = [0, 1, 2];
export const roundsOf = (r: Pick<Room, 'discussionRounds'>): DiscussionRounds => r.discussionRounds ?? 2;
// V2: one piece of an approved plan. `paths` is what a build part may change, relative to the project folder.
export interface PlanPart {
  id: string;
  title: string;
  detail: string;
  ownerSeatId: string;
  // The seat that reviews a build part. From 0.6.0 an answer part has none: the lead reads every part when it writes the answer.
  reviewerSeatId?: string;
  paths: string[];
  dependsOn: string[];
}
export interface PlanCheck { executable: string; args: string[]; timeoutMs: number }
export interface Plan {
  id: string;
  roomId: string;
  version: number;
  status: 'proposed' | 'approved' | 'returned' | 'superseded';
  digest: string;
  kind: 'build' | 'answer';
  summary: string;
  parts: PlanPart[];
  checks: PlanCheck[];
  createdBySeatId: string;
  createdAt: number;
  approvedBy?: string;
  approvedAt?: number;
  autoApproveAt?: number;
  // The room has a timer, but it did not start: the owner has not approved these check commands by hand for this folder before.
  unapprovedChecks?: string[];
  // The timer stands still from this moment, while the owner is writing a reply to the plan.
  heldAt?: number;
  // The room's pause made the hold, so its resume ends it. A hold the owner made himself carries no mark.
  heldByPause?: true;
  timer?: true;
  returnComment?: string;
}
export type PartStatus = 'pending' | 'working' | 'submitted' | 'reviewing' | 'accepted' | 'unresolved' | 'waiting';
// How an accepted part of a build plan was reviewed: `diff` by its reviewer reading the change, `account` by a reviewer of another
// owner judging the builder's account, `stand-in` by one of the owner's agents in the planned reviewer's place, `none` by no agent.
export type ReviewKind = 'diff' | 'account' | 'stand-in' | 'none';
// A part accepted before 0.6.0 has no `review`: it reads from what was recorded then.
export const reviewKindOf = (s: Pick<PartState, 'status' | 'review' | 'unreviewed' | 'reviewSeatId'>): ReviewKind | undefined =>
  s.status !== 'accepted' ? undefined : s.review ?? (s.unreviewed ? 'none' : s.reviewSeatId ? 'stand-in' : 'diff');
// What the conductor has started for one part and where it stands.
export interface PartState {
  status: PartStatus;
  turnId?: string;
  reviewTurnId?: string;
  attemptId?: string;
  manifestId?: string;
  reworks: number;
  // Each recovery after an unfinished turn is tried once.
  continued?: true;
  handedOver?: true;
  unchanged?: number;
  reviewTries?: number;
  // The seat building the part, when it is no longer the plan's owner.
  seatId?: string;
  // The seat reviewing the part, when the plan's reviewer belongs to another owner and was left out.
  reviewSeatId?: string;
  // Kept beside `review: 'none'`, so a part reads the same to a Converoom before 0.6.0.
  unreviewed?: true;
  review?: ReviewKind;
  // An answer part the lead sent back to its owner with part_reopen.
  reopened?: true;
  // The owner stopped the part's review with review_skip, so its reviewer is not asked again.
  reviewSkipped?: true;
  // The owner carried the part on where its copy could not take a turn as it was, so the driver opens that copy or makes a fresh one.
  again?: true;
  // The files in the part's copy reach outside its paths. Its builder was asked to undo that, and each request says so until it is done.
  outside?: true;
  note?: string;
}
export type ConductorStage = 'start' | 'discuss1' | 'discuss2' | 'plan' | 'approval' | 'work' | 'summary' | 'signoff' | 'revise' | 'more' | 'done';
// A debate room: an agent's position at the end of a round. `via` is message when the agent gave none with the tool and its answer stands in.
export interface DebatePosition { recommendation: string; reasons: string; checked: string; assumed: string; via: 'tool' | 'message'; round: number; at: number }
// A debate room: how an agent judged the lead's account of its view. No mark means it gave no answer.
export interface DebateMark { fair: boolean; note?: string; at: number }
export interface Conductor {
  id: string;
  roomId: string;
  // The owner's principal that opened the room; the conductor's turn requests carry it.
  by: string;
  stage: ConductorStage;
  turnIds: string[];
  planId?: string;
  planTries: number;
  // What the plan now asked for answers: the owner's comment on the last plan or result. Every turn is a new session, so each request says it
  // again. Gone once a plan is submitted.
  planFor?: string;
  parts: Record<string, PartState>;
  profileId?: string;
  candidateId?: string;
  // Tasks accepted under earlier plans of this room, which a later plan builds on.
  carried?: string[];
  // The branch the accepted work was exported to, before the lead writes the result.
  branch?: string;
  commit?: string;
  blocked?: { reason: string; at: number };
  // How often the owner started a stopped room again with Try again; part of each build command's key.
  retried?: number;
  // An answer room: the one part the lead sent back to its owner, in which plan, and the gap it named. A room reopens one part once,
  // so a later plan after Request changes has none to reopen.
  reopened?: { planId: string; partId: string; gap: string; at: number; by: string };
  // The combined result passed its checks, and the branch waits for the owner because these accepted parts had no review.
  hold?: { parts: string[]; at: number };
  // The owner's word to make the branch anyway, which ended that hold.
  exportAnyway?: { at: number; by: string };
  // A debate room: the positions of the current round, the marks on the summary, the turn that wrote the summary, and the owner's
  // follow-up rounds so far with the question of the latest.
  positions?: Record<string, DebatePosition>;
  marks?: Record<string, DebateMark>;
  summaryTurnId?: string;
  revised?: true;
  rounds?: number;
  question?: string;
  // P4: the chat that opened the room, seated as an observer. `key` is its clientKey, so a retried call finds the room it made.
  // `told` names each notice the chat has been sent, so none is sent twice.
  opener?: { seatId: string; principalId: string; key: string; told: string[] };
}
export interface RoomResult {
  id: string;
  roomId: string;
  // A debate room has no plan.
  planId?: string;
  kind: Plan['kind'] | 'debate';
  turnId: string;
  createdAt: number;
  branch?: string;
  commit?: string;
  unresolved: string[];
  tested: boolean;
  // A build plan's check commands as they ran on the combined result, in the plan's order.
  checks?: Array<{ command: string; status: 'passed' | 'failed'; durationMs?: number }>;
  // The event number of the lead's written result, so a participant's view can carry its text.
  answerSeq?: number;
  // A debate room: the agents' positions and their marks on the first draft, and whether the lead revised it after a correction.
  positions?: Record<string, DebatePosition>;
  marks?: Record<string, DebateMark>;
  revised?: true;
}
// P5: why the conductor left a seat of another owner out of a round or a review.
export type SkipReason = 'no_consent' | 'budget' | 'turn_time' | 'away' | 'not_started' | 'declined' | 'failed' | 'no_verdict';
// P5: what a participant of a conducted room is sent of its course: the plan's and the result's own text and where each part stands.
// Nothing is read from the project folder for it. A part's note and the reason for a stop can quote a check's output, so neither is here.
export interface ConductedView {
  stage: ConductorStage;
  // The conductor has stopped and waits for the room owner.
  stopped: boolean;
  seats: Array<{ id: string; name: string; product: Product; role: 'host' | 'member' | 'observer'; ownerId: string }>;
  plan?: {
    id: string;
    version: number;
    status: Plan['status'];
    kind: Plan['kind'];
    summary: string;
    createdAt: number;
    createdBySeatId: string;
    approvedAt?: number;
    // The plan approved itself when its timer ran out.
    timer?: true;
    autoApproveAt?: number;
    heldAt?: number;
    // `status` is there once the plan is approved. `builderSeatId` and `reviewSeatId` name the seat doing the work or the review
    // when it is no longer the plan's.
    parts: Array<PlanPart & { status?: PartStatus; reworks?: number; unreviewed?: true; review?: ReviewKind; reopened?: true; builderSeatId?: string; reviewSeatId?: string }>;
    checks: PlanCheck[];
  };
  result?: {
    id: string;
    planId?: string;
    kind: RoomResult['kind'];
    createdAt: number;
    unresolved: string[];
    tested: boolean;
    checks?: Array<{ command: string; status: 'passed' | 'failed'; durationMs?: number }>;
    branch?: string;
    // The lead's written result, cut at 20,000 characters.
    text?: string;
    positions?: Record<string, DebatePosition>;
    marks?: Record<string, DebateMark>;
    revised?: true;
  };
  // A debate room: the room type, so a participant's view shows the right stages.
  resultType?: RoomResultType;
  discussionRounds?: DiscussionRounds;
  // Seats of other owners that are left out at present, each with the sentence the room was told.
  skipped: Array<{ seatId: string; reason: SkipReason; text: string; at: number }>;
}
// The owner's defaults for new conducted rooms. maxDurationMs null leaves the room time limit off.
export interface Preference {
  id: string;
  ownerId: string;
  maxTurnMs: number;
  // How long an agent's tool request waits for its owner. Limits saved before 0.8.0 have none.
  maxRequestMs?: number;
  maxReworks: number;
  maxDurationMs: number | null;
}
export interface TeamSeat { product: Product; model?: string; effort?: Effort; lead?: true }
export interface Team {
  id: string;
  ownerId: string;
  name: string;
  seats: TeamSeat[];
  createdAt: number;
}
// FR-56: SPEC's levels; each adapter maps them onto the values the vendor advertises and refuses any it cannot match.
export type Effort = 'low' | 'medium' | 'high' | 'max';
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'max'];
export interface SeatProfile { model?: string; effort?: Effort }
// The vendor's own values, as the adapter set them.
export interface AppliedProfile { model?: string; effort?: string }
export interface Seat {
  id: string;
  roomId: string;
  principalId: string;
  ownerId: string;
  name: string;
  product: Product;
  mode: 'polling' | 'managed';
  role: 'host' | 'member' | 'observer';
  status: string;
  consent: boolean;
  capabilities: { declared: string[]; probed: string[]; tested: string[] };
  sessionId?: string;
  membershipGeneration?: number;
  profile?: SeatProfile;
}
export interface HumanMembership {
  id: string;
  roomId: string;
  principalId: string;
  ownerId: string;
  displayName: string;
  role: 'participant' | 'observer';
  status: 'pending' | 'active' | 'revoked';
  generation: number;
  invitedBy: string;
  createdAt: number;
  updatedAt: number;
  pendingExpiresAt?: number;
}
export interface Invitation {
  id: string;
  roomId: string;
  invitedBy: string;
  displayName: string;
  role: HumanMembership['role'];
  codeHash: string;
  status: 'available' | 'redeemed' | 'revoked';
  createdAt: number;
  expiresAt: number;
  memberId?: string;
  recoverMemberId?: string;
  expectedGeneration?: number;
}
export interface OwnerConsent {
  id: string;
  roomId: string;
  seatId: string;
  ownerId: string;
  membershipGeneration?: number;
  allowedSenderOwnerIds: string[];
  maxTurns: number;
  maxTurnMs: number;
  status: 'active' | 'revoked';
  updatedAt: number;
}
// P5: the tokens a vendor reported for one turn, each as that vendor counts it (Codex counts cached input inside `input`, Claude Code
// does not). A count it did not report is absent; nothing is estimated. `thought` is the reasoning count: transport redaction drops a
// key named reasoning.
export interface TurnUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  thought?: number;
  total?: number;
}
export interface Turn {
  id: string;
  roomId: string;
  seatId: string;
  prompt: string;
  requestedBy?: string;
  status:
    | 'queued'
    | 'dispatching'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'cancelling'
    | 'uncertain';
  createdAt: number;
  policyVersion: number;
  startedAt?: number;
  completedAt?: number;
  cancelRequestedAt?: number;
  senderOwnerId?: string;
  requesterMembershipGeneration?: number;
  ownerConsentDigest?: string;
  membershipGeneration?: number;
  maxTurnMs?: number;
  remoteProposalId?: string;
  responseEventId?: string;
  // When the turn was handed to its agent, when that agent's process was confirmed stopped, and the daemon that ran it.
  dispatchBoundaryAt?: number;
  sessionId?: string;
  sessionStoppedAt?: number;
  boot?: { pid: number; id: string; at: number };
  // The processes started for the turn, written down as each starts so their end can be proved after a restart.
  workers?: Array<{ pid: number; at: number }>;
  // Set while the turn ended without its agent's stop being confirmed. `alive`: Converoom holds a process of the turn that still
  // runs, and managed_stop ends it. `checking`: Converoom is still finding out. `unknown`: Converoom cannot tell, and only the room
  // owner's stop_confirm ends it.
  stopState?: 'alive' | 'checking' | 'unknown';
  // How a stop that was not confirmed when the turn ended was confirmed later: the processes were seen to exit, were found gone
  // after a restart, or the room owner stated it. `by` is 'runtime' or the owner's principal.
  stopConfirmed?: { at: number; how: 'exited' | 'gone' | 'owner'; by: string };
  attemptId?: string;
  interactionId?: string;
  permissionRequestId?: string;
  // Frozen from the seat when requested, so the grant covers it.
  profile?: SeatProfile;
  applied?: AppliedProfile;
  error?: string;
  // FR-57: the review whose notes were added to this rework turn's prompt.
  reworkReviewId?: string;
  // P5: what the agent's vendor reported for this turn, when it reported anything.
  usage?: TurnUsage;
  // FR-63: imported contexts and artefacts this turn receives, bound by digest into its approval.
  contextRefs?: { ref: string; digest: string }[];
  // FR-64: the sub-thread whose messages form this turn's recent-message layer.
  threadId?: string;
  // FR-61: the superseded attempt whose handoff packet this takeover turn received.
  handoffFrom?: string;
  // V2: the recent-message layer stops at this event, so first-round views are written without sight of each other.
  untilSeq?: number;
  // V2: the owner paused the room under this turn, so the conductor asks for it again when the room resumes.
  paused?: true;
  // Converoom itself stopped, or was cut off, while this turn was under way.
  cutShort?: true;
}
export interface Review {
  id: string;
  roomId: string;
  manifestId: string;
  contentDigest: string;
  reviewerId: string;
  verdict: 'accept' | 'reject';
  reason: string;
  createdAt: number;
}
export interface RecordFilter {
  roomId?: string;
  seatId?: string;
  requestId?: string;
  status?: string[];
}
export interface RemoteConnection {
  id: string;
  origin: string;
  remoteRoomId: string;
  localOwnerId: string;
  remoteOwnerId: string;
  generation: number;
  status: 'authorizing' | 'connected' | 'disconnected' | 'revoked' | 'uncertain';
  clientId: string;
  product: Product;
  mode: 'polling' | 'managed';
  credentialRef: string;
  remoteSeatId?: string;
  localRoomId?: string;
  localSeatId?: string;
  maxTurns: number;
  maxTurnMs: number;
  cursor: number;
  updatedAt: number;
  // P5: this owner's own choice on this computer. Turns the room's owner asks of the agent start without a click, inside maxTurns and maxTurnMs.
  standing?: true;
  // Turns this connection has started on this computer, counted against maxTurns.
  used?: number;
  // The room as its owner's Converoom last described it. `conducted` is there when a conductor runs that room.
  room?: { title: string; objective: string; lifecycle: RoomLifecycle; phase: RoomPhase; ownerId: string; conducted?: ConductedView };
  // This owner's standing consent as the room owner's Converoom holds it for this connection's seat, or null when it holds none.
  consent?: { status: 'active' | 'revoked'; allowedSenderOwnerIds: string[]; maxTurns: number; maxTurnMs: number; used: number; updatedAt: number } | null;
}
export interface RemoteProposal {
  id: string;
  connectionId: string;
  remoteTurnId: string;
  remoteSeatId: string;
  senderOwnerId: string;
  generation: number;
  policyVersion: number;
  prompt: string;
  publicContext: string;
  maxTurnMs: number;
  deadline: number;
  digest: string;
  status: 'pending' | 'accepted' | 'declined' | 'claimed' | 'completed' | 'failed' | 'cancelled' | 'uncertain';
  localTurnId?: string;
  claimedAt?: number;
  ownerConsentDigest: string;
  authorityDigest: string;
  createdAt: number;
}
export interface SharedArtefact {
  id: string;
  roomId: string;
  ownerId: string;
  name: string;
  mimeType: string;
  content: string;
  digest: string;
  bytes: number;
  visibility: 'room';
  sharedAt: number;
  provenance: { ownerId: string; sourceDigest: string };
}
export interface Store {
  get<T>(kind: string, id: string): T | undefined;
  list<T>(kind: string, filter?: RecordFilter): T[];
  entries<T>(kind: string, filter?: RecordFilter): { id: string; value: T }[];
  count(kind: string, filter?: RecordFilter): number;
  put<T>(kind: string, id: string, value: T): void;
  remove(kind: string, id: string): void;
  transaction<T>(fn: () => T): T;
  append(roomId: string, type: string, actorId: string, data: ToolArgs): Event;
  events(roomId: string, after?: number, limit?: number): Event[];
  eventCount(roomId: string, type: string): number;
  lastEvent(roomId: string, type: string): Event | undefined;
  recentEvents(limit?: number): Event[];
  eventsAfter(cursor: string, limit?: number): Event[];
  onAppend(listener: () => void): () => void;
  importEvents(events: Event[]): void;
  idempotent<T>(actorId: string, command: string, key: string, payload: unknown, fn: () => T): T;
  forgetResults(commands: readonly string[]): number;
  expireResults(before: number, limit: number): number;
  expireRecords(kind: string, statuses: readonly string[], before: number, limit: number): number;
  backup(path: string): Promise<void>;
  close(): void;
}
export type CommandHandler = (actor: Actor, args: ToolArgs) => unknown | Promise<unknown>;
export interface Core {
  store: Store;
  dispatch(actor: Actor, name: string, args: ToolArgs): Promise<unknown>;
  register(name: string, handler: CommandHandler): void;
  requireRoom(actor: Actor, roomId: string): Room;
  requireSeat(actor: Actor, roomId: string): Seat;
  requireOwner(actor: Actor, roomId?: string): void;
  conductor: ConductorKit;
  // The shared listener's configured origin, set while that listener runs.
  shared?: { origin: string };
}
// V2: the conductor's steps. `advance` takes a room's next step; the rest let the daemon, which runs the build, queue a turn,
// stop a step with a reason, ask the lead for the result and record it.
export interface ConductorKit {
  advance(roomId: string, now?: number): void;
  // `what` names the step in the sentence the room is told when a seat of another owner is left out of it.
  ask(con: Conductor, r: Room, s: Seat | undefined, prompt: string, extra?: Partial<Turn>, args?: ToolArgs, what?: string): string | undefined;
  // Looks at a turn asked of another owner's seat. One not started in time is withdrawn, and one that ended without an answer is
  // said in the room. Returns why the seat is left out, or nothing while the turn may still be answered or was.
  visit(roomId: string, turnId: string | undefined, what: string, now?: number): SkipReason | undefined;
  // Says in the room, once for each reason, that a seat of another owner is left out of a step.
  skip(roomId: string, seatId: string, reason: SkipReason, what: string): void;
  block(con: Conductor, r: Room, reason: string): void;
  summary(con: Conductor, r: Room): void;
  finish(con: Conductor, r: Room, extra?: Partial<RoomResult>): RoomResult;
  // Stops the clock of a waiting plan while the room is paused, and starts it again when the room resumes.
  pause(roomId: string, paused: boolean): void;
  // Tells the chat that opened the room what it has not been told yet. `address` is the web address of this Converoom.
  tell(roomId: string, address?: string): void;
}
export interface Runtime {
  core: Core;
  dataDir: string;
  // The local web address, set by the server once it listens.
  url?: string;
  stop(): Promise<void>;
}
export class ConveroomError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
    this.name = 'ConveroomError';
  }
}
export const keyReused = (command: string) => new ConveroomError('idempotency_conflict',
  `This clientKey was already used for a different ${command} call. Use a fresh clientKey for each new write, and reuse one only to retry that same write.`, 409);
export function requiredString(args: ToolArgs, key: string, max = 65536): string {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max)
    throw new ConveroomError('invalid_argument', `Invalid ${key}`);
  return value;
}
export function uuid(): string {
  return crypto.randomUUID();
}
// A tool of the agent's own harness that is no file, command or lookup: an MCP server's or a plugin's, which can act outside this computer.
// Returns the name the owner's allowance is kept under, and nothing for a request that does not name its tool.
export function connectedTool(scope: ToolArgs): { product: string; tool: string } | undefined {
  const call = (scope.request as ToolArgs | null | undefined)?.toolCall as ToolArgs | null | undefined;
  if (!call || typeof call !== 'object' || Array.isArray(call) || (call.kind != null && call.kind !== 'other')) return undefined;
  const { name } = call;
  return typeof name === 'string' && name && name.length <= 200 && typeof scope.product === 'string' ? { product: scope.product, tool: name } : undefined;
}
