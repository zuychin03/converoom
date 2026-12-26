import { isRecord, list, objects, string, type RecordData, type Snapshot } from './api.js';
import { OPEN_TURN, agentWaitEnds, data, discoveredModels, fmtBytes, num, pendingPermissions, roomEnded, roomEvents, roomSeats, type Kind } from './model.js';
import { connectedTool, reviewKindOf, type DiscussionRounds, type PartStatus, type ReviewKind } from '../../../packages/shared/src/contracts.js';
import { PRODUCT_PROFILES, isProduct, type Product } from '../../../packages/shared/src/products.js';
import { shownTitle } from '../../../packages/shared/src/title.js';

// V2: what the new screens show, worked out from a snapshot. Nothing here touches the page, so it is unit tested (tests/ui-conducted.test.ts).
// `idle` is for a closed room, and for someone else's: what waits there waits for its owner, not for the reader.
export type StageKind = 'live' | 'needs' | 'paused' | 'idle';
export const STAGES: readonly (readonly [string, string])[] = [
  ['Discuss', 'Every agent writes its view, then answers the others once.'],
  ['Plan', 'The lead turns the discussion into a plan.'],
  ['Your OK', 'Building starts when you approve the plan, or when an auto-approval timer you set runs out.'],
  ['Build', 'Each part is built in its own copy of the project.'],
  ['Check', 'The plan\'s checks run and another agent reviews each part.'],
  ['Result', 'The accepted work arrives as one new local branch.'],
];
// What a room delivers: a code change, a written answer from a plan, or a debate's summary with no plan.
export type RoomType = 'build' | 'answer' | 'debate';
// A room that ends with a written answer has five stages: each agent writes its part, then the lead reads them all and writes the answer.
const ANSWER: readonly (readonly [string, string])[] = [STAGES[0]!, STAGES[1]!,
  ['Your OK', 'The work starts when you approve the plan, or when an auto-approval timer you set runs out.'],
  ['Write', 'Each agent writes its part of the answer.'],
  ['Answer', 'The lead reads every part, may send one back once to fill a gap, and writes the answer.']];
const DEBATE: readonly (readonly [string, string])[] = [['Discuss', 'Every agent writes its own view first.'],
  ['Positions', 'Each agent answers the others and gives its position.'], ['Summary', 'The lead sums up the positions and where the agents disagree.'],
  ['Sign-off', 'Each other agent checks how the summary describes its view.'], ['Result', 'Advice for you to read. Nothing is planned or built.']];
export const stagesOf = (type: RoomType = 'build') => (type === 'debate' ? DEBATE : type === 'answer' ? ANSWER : STAGES);
// What the owner chose, or for a room made before the choice existed, what its plan or its project folder says.
export function roomType(room: RecordData, plan?: RecordData): RoomType {
  const chosen = string(room, 'resultType');
  if (chosen === 'debate' || chosen === 'answer' || chosen === 'build') return chosen;
  return plan ? (plan.kind === 'answer' ? 'answer' : 'build') : string(room, 'repoId') ? 'build' : 'answer';
}
// In someone else's room the third stage is its owner's to give. A debate room has no such stage.
const asType = (type: RoomType | boolean): RoomType => (type === true ? 'answer' : type === false ? 'build' : type);
export const stageName = (index: number, guest = false, type: RoomType = 'build') =>
  (guest && index === 2 && type !== 'debate' ? 'Owner\'s OK' : stagesOf(type)[index]![0]);
// The first two stages say how many rounds of discussion the room was started with.
const ROUNDS_ABOUT: Record<number, [string, string]> = { 0: ['Skipped: this room was started with no discussion.', 'The lead writes the plan on its own.'],
  1: ['Every agent writes its view once.', STAGES[1]![1]] };
export const stageAbout = (index: number, kind: RoomType | boolean, guest = false, rounds = 2) => {
  const type = asType(kind);
  if (type !== 'debate' && index < 2 && ROUNDS_ABOUT[rounds]) return ROUNDS_ABOUT[rounds]![index]!;
  return guest && index === 2 && type !== 'debate'
    ? (type === 'answer' ? 'The work' : 'Building') + ' starts when the room\'s owner approves the plan, or when its auto-approval timer runs out.' : stagesOf(type)[index]![1];
};

// The engine's room phase stands in for the stage of a room whose conductor record the snapshot does not carry.
const PHASE_STAGE: Record<string, string> = { deliberation: 'discuss1', decision_proposed: 'plan', owner_review: 'approval', execution: 'work',
  verification: 'check', handoff: 'done' };
const WORDS: [Kind, string][] = [['live', 'Discussing'], ['live', 'Planning'], ['needs', 'Needs you'], ['live', 'Building'], ['live', 'Checking'],
  ['live', 'Finishing'], ['ok', 'Ready to review']];
const WORDS_OF: Record<RoomType, [Kind, string][]> = { build: WORDS,
  answer: [WORDS[0]!, WORDS[1]!, WORDS[2]!, ['live', 'Writing'], ['live', 'Writing the answer'], ['ok', 'Ready to review']],
  debate: [['live', 'Discussing'], ['live', 'Giving positions'], ['live', 'Summing up'], ['live', 'Signing off'], ['live', 'Revising'], ['ok', 'Ready to review']] };
const BUILDING = ['pending', 'working', 'waiting'];
const record = (value: unknown): RecordData => (isRecord(value) ? value : {});
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
// Timers on the room page read as minutes and seconds, two digits each, with hours in front once there are any.
export function clock(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000)), two = (n: number) => String(n).padStart(2, '0');
  return (total >= 3600 ? Math.floor(total / 3600) + ':' : '') + two(Math.floor((total % 3600) / 60)) + ':' + two(total % 60);
}

export const conductedRooms = (state: Snapshot) =>
  state.rooms.filter((r) => r.flow === 2).sort((a, b) => (num(b, 'createdAt') ?? 0) - (num(a, 'createdAt') ?? 0));
export const conductorOf = (state: Snapshot, roomId: string) => state.conductors.find((c) => c.roomId === roomId);
export const planOf = (state: Snapshot, con: RecordData | undefined) => (con ? state.plans.find((p) => p.id === con.planId) : undefined);
export const resultOf = (state: Snapshot, roomId: string) =>
  state.results.filter((r) => r.roomId === roomId).sort((a, b) => (num(a, 'createdAt') ?? 0) - (num(b, 'createdAt') ?? 0)).at(-1);

// An agent's request to bring an excerpt of one of its conversations into a room, which waits for the owner like any other request.
const openContext = (r: RecordData, now: number) => r.status === 'pending' && (num(r, 'expiresAt') ?? 0) > now;
export const pendingContexts = (state: Snapshot, now: number, roomId: string) => state.contextRequests.filter((r) => openContext(r, now) && r.roomId === roomId);
export interface RoomState {
  kind: Kind;
  label: string;
  // What else waits for the owner, shown beside the room's state.
  requests: number;
  // 0 to 5 on the stage strip, 6 when all six are done. A debate room has five stages, so 5 is done there.
  stage: number;
  // How many stages the strip has, and what the room delivers.
  count: number;
  type: RoomType;
  // Rounds of discussion the room was started with. With none, the first stage is skipped.
  rounds: DiscussionRounds;
  stageKind: StageKind;
  ended: boolean;
  // Agents may be working, so the room can be paused and closing it stops them.
  running: boolean;
  needs: boolean;
}
// Someone who used an invitation waits until the owner confirms them, also while the room is paused or its result is ready.
const atTheDoor = (member: RecordData, now: number) => member.status === 'pending' && (num(member, 'pendingExpiresAt') ?? 0) > now;
// A turn whose agent was asked to stop ten seconds ago and gave no answer (`slow`), or that ended with its stop unproven: it still runs
// (`alive`), Converoom is finding out (`checking`) or cannot tell (`unknown`). All but `checking` wait for the owner.
const stopOf = (state: Snapshot, turn: RecordData) => (turn.status === 'uncertain' ? string(turn, 'stopState')
  : turn.status === 'cancelling' && state.seats.find((s) => s.id === turn.seatId)?.status === 'degraded' ? 'slow' : '');
const stopWaits = (state: Snapshot, turn: RecordData) => ['slow', 'alive', 'unknown'].includes(stopOf(state, turn));
const turnsOf = (part: unknown) => [record(part).turnId, record(part).reviewTurnId];
// 0 to 5 on the stage strip, 6 when all six are done. Building becomes checking once no part is still being built.
// A debate room: discussion, positions (and a follow-up round), summary, sign-off, revision, then 5 when it is done.
// An answer room: discussion, plan, approval, the parts being written, the lead writing the answer, then 5 when it is done.
const DEBATE_STAGE: Record<string, number> = { start: 0, discuss1: 0, discuss2: 1, more: 1, summary: 2, signoff: 3, revise: 4, done: 5, handoff: 5 };
const ANSWER_STAGE: Record<string, number> = { plan: 1, approval: 2, work: 3, check: 4, summary: 4, done: 5 };
const stageOf = (name: string, parts: string[], type: RoomType = 'build') => (type === 'debate' ? DEBATE_STAGE[name] ?? 0 : type === 'answer' ? ANSWER_STAGE[name] ?? 0
  : name === 'done' ? 6 : name === 'summary' ? 5 : name === 'check' ? 4 : name === 'approval' ? 2 : name === 'plan' ? 1
    : name === 'work' ? (!parts.length || parts.some((s) => BUILDING.includes(s)) ? 3 : 4) : 0);
// A debate, and a room made before the choice, has two rounds.
const depthOf = (source: RecordData, type: RoomType): DiscussionRounds => {
  const n = num(source, 'discussionRounds');
  return type !== 'debate' && (n === 0 || n === 1) ? n : 2;
};
// A room with no discussion goes from its start to the plan, so it never stands on the first stage.
const startsAt = (stage: number, rounds: number) => (rounds === 0 && stage === 0 ? 1 : stage);
export function roomState(state: Snapshot, room: RecordData, now: number): RoomState {
  const id = string(room, 'id'), con = conductorOf(state, id), plan = planOf(state, con), type = roomType(room, plan), count = stagesOf(type).length;
  const name = con ? string(con, 'stage', 'start') : type === 'debate' && string(room, 'phase') === 'handoff' ? 'done' : PHASE_STAGE[string(room, 'phase')] ?? 'start';
  const parts = Object.values(record(con?.parts)).map((p) => string(record(p), 'status'));
  const rounds = depthOf(room, type), stage = startsAt(stageOf(name, parts, type), rounds);
  const ended = roomEnded(room), paused = ['paused', 'pausing'].includes(string(room, 'lifecycle'));
  // A held result waits for the owner like a stop, but its agents have finished.
  const blocked = isRecord(con?.blocked), held = isRecord(con?.hold);
  const waits = blocked || held || (type !== 'debate' && name === 'approval' && (!plan || plan.status === 'proposed')) || parts.includes('waiting');
  const [kind, label] = ended ? ['closed', 'Closed'] as const : paused ? ['paused', 'Paused'] as const : waits ? WORDS[2]! : WORDS_OF[type][stage]!;
  // An agent can still run after its room was closed. In an open room, the stop of a part that waits is told as the room's own state.
  const told = new Set(ended ? [] : Object.values(record(con?.parts)).filter((p) => record(p).status === 'waiting').flatMap(turnsOf));
  const stops = state.turns.filter((t) => t.roomId === id && !told.has(t.id) && stopWaits(state, t)).length;
  const people = state.members.filter((m) => m.roomId === id && m.ownerId !== room.ownerId && atTheDoor(m, now)).length;
  // A paused room reads Paused, so a step of it that waits is one of the requests.
  const step = paused && (blocked || held || parts.includes('waiting')) ? 1 : 0;
  const requests = stops + (ended ? 0 : step + people + pendingPermissions(state, now, id).length + pendingContexts(state, now, id).length);
  return { kind, label, stage, count, type, rounds, ended, requests, stageKind: ended ? 'idle' : paused ? 'paused' : waits ? 'needs' : 'live',
    running: !ended && !paused && !blocked && !held && stage < count && (type === 'debate' || stage !== 2), needs: kind === 'needs' || requests > 0 };
}
export const requestsLabel = (n: number) => plural(n, 'request');
// One phrase for the rooms list: a room with requests reads "Building · 1 request" in the needs colour.
export const listState = (s: RoomState): { kind: Kind; label: string } =>
  s.requests ? { kind: 'needs', label: `${s.label} · ${requestsLabel(s.requests)}` } : { kind: s.kind, label: s.label };
export const needingRooms = (state: Snapshot, now: number) => conductedRooms(state).filter((r) => roomState(state, r, now).needs).map((r) => string(r, 'id'));
export const needsCount = (state: Snapshot, now: number, except = '') => needingRooms(state, now).filter((id) => id !== except).length;
export const needsLine = (count: number, inRoom: boolean) =>
  `${count} ${inRoom ? (count === 1 ? 'other room needs' : 'other rooms need') : count === 1 ? 'room needs' : 'rooms need'} you`;
// A turn asked of one of the owner's agents in someone else's room waits in Settings.
export const asksLine = (asks: number) => `${requestsLabel(asks)} from other people's rooms ${asks === 1 ? 'needs' : 'need'} you`;
export const backLabel = (count: number, inRoom: boolean, asks = 0) =>
  ['All rooms', ...(count ? [needsLine(count, inRoom)] : []), ...(asks ? [asksLine(asks)] : [])].join('. ');
export function closeQuestion(s: RoomState, plan: RecordData | undefined, result: RecordData | undefined) {
  const lead = s.running ? 'Stop the agents and close this room?' : 'Close this room?';
  const branch = result ? string(result, 'branch') : '', stays = branch ? `The branch ${branch} stays in your project.` : 'The last result stays in this room.';
  if (result && s.stage < s.count) return `${lead} No new ${s.type === 'debate' ? 'summary will be written' : s.type === 'answer' ? 'answer will be written' : 'branch will be made'}. ${stays}`;
  if (s.type === 'debate') return s.stage < s.count ? lead + ' No summary will be written.' : lead;
  const after = s.stage < 2 ? 'No plan will be made.' : s.stage < s.count && plan?.kind === 'answer' ? 'No answer will be written.'
    : s.stage === 2 ? 'Nothing has been built.' : s.stage < s.count ? 'No branch will be made.' : branch ? 'The branch stays in your project.' : '';
  return after ? lead + ' ' + after : lead;
}

// `guest` names the other person a seat belongs to; `mine` marks the reader's own agent in someone else's room.
export interface Mate { id: string; name: string; lead: boolean; about: string; mark?: 'live' | 'needs'; guest?: string; mine?: boolean }
export const leadDoes = (type: RoomType) => (type === 'debate' ? 'writes the summary' : `writes the plan and the ${type === 'answer' ? 'answer' : 'result summary'}`);
// What a guest's agent does: in a room that ends with a written answer it takes part only in the discussion.
const guestDoes = (type: RoomType) => (type === 'answer' ? 'It takes part in the discussion only. It never writes a part.'
  : type === 'debate' ? 'It takes part in the discussion and checks the summary.' : 'It takes part in the discussion and may review a part. It never builds.');
// A paused room starts no turn that waits.
const atWork = (room: RecordData, turn: RecordData) => OPEN_TURN.includes(string(turn, 'status')) && !(turn.status === 'queued' && string(room, 'lifecycle').startsWith('paus'));
export function teamOf(state: Snapshot, room: RecordData, now: number): Mate[] {
  const id = string(room, 'id'), con = conductorOf(state, id), plan = planOf(state, con), states = record(con?.parts), type = roomType(room, plan);
  const asking = new Set(pendingPermissions(state, now, id).map((p) => string(state.turns.find((t) => t.id === record(p.scope).turnId) ?? {}, 'seatId')));
  for (const request of pendingContexts(state, now, id)) asking.add(string(request, 'seatId'));
  for (const turn of state.turns) if (turn.roomId === id && stopWaits(state, turn)) asking.add(string(turn, 'seatId'));
  // In a stopped room the room itself asks, not the agent of a part that waits.
  for (const part of plan && !isRecord(con?.blocked) ? objects(plan, 'parts') : []) {
    const s = record(states[string(part, 'id')]);
    if (s.status === 'waiting') asking.add(string(s, 'seatId', string(part, 'ownerSeatId')));
  }
  const busy = new Set(state.turns.filter((t) => t.roomId === id && atWork(room, t)).map((t) => string(t, 'seatId')));
  return roomSeats(state, id).filter((s) => s.role !== 'observer').map((s) => {
    const profile = record(s.profile), model = string(profile, 'model'), effort = string(profile, 'effort'), lead = s.id === room.hostSeatId;
    const about = model && effort ? `Model ${model}, effort ${effort}.` : model ? `Model ${model}, default effort.`
      : effort ? `Default model, effort ${effort}.` : 'Default model and effort.';
    const seatId = string(s, 'id'), guest = guestOf(state, room, seatId);
    return { id: seatId, name: string(s, 'name'), lead, about: guest ? `${guest}'s agent, a guest in this room. ${guestDoes(type)}` : lead ? `${about} Leads: ${leadDoes(type)}.` : about,
      ...(guest ? { guest } : {}),
      ...(roomEnded(room) ? {} : asking.has(seatId) ? { mark: 'needs' as const } : busy.has(seatId) ? { mark: 'live' as const } : {}) };
  });
}
// The chat a room was opened from sits in it as an observer. Its seat's name is the label, and only when the state has it.
export const openerOf = (state: Snapshot, roomId: string) =>
  string(state.seats.find((s) => s.roomId === roomId && s.id === record(conductorOf(state, roomId)?.opener).seatId) ?? {}, 'name');
export const seatName = (state: Snapshot, id: unknown, fallback = 'An agent') => string(state.seats.find((s) => s.id === id) ?? {}, 'name', fallback);

// P5: a turn's running time and the tokens its vendor reported. The total is the vendor's own, or the sum of the counts it reported;
// nothing is estimated, and a turn whose vendor reported nothing shows its time alone.
const grouped = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const ran = (ms: number) => (ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`);
export function turnSpent(turn: RecordData | undefined): string {
  if (!turn) return '';
  const started = num(turn, 'startedAt'), ended = num(turn, 'completedAt'), usage = record(turn.usage);
  const count = (key: string) => (typeof usage[key] === 'number' ? usage[key] as number : undefined);
  const counts = ['input', 'cacheRead', 'cacheWrite', 'output'].map(count).filter((n): n is number => n !== undefined);
  const total = count('total') ?? (counts.length ? counts.reduce((a, b) => a + b, 0) : undefined);
  return [started && ended && ended >= started ? ran(ended - started) : '', total !== undefined ? `${grouped(total)} tokens` : ''].filter(Boolean).join(' · ');
}
export interface TalkEntry { seq: number; seatId: string; name: string; round: number; at: number; text: string; spent?: string }
// The agents' messages between the first round's start and the lead's plan turn.
export function discussion(state: Snapshot, roomId: string): { entries: TalkEntry[]; rounds: number } {
  const events = roomEvents(state, roomId), seq = (e?: RecordData) => (e ? num(e, 'seq') ?? 0 : 0);
  const rounds = events.filter((e) => e.type === 'discussion.round');
  const first = rounds.find((e) => data(e).round === 1), second = rounds.findLast((e) => data(e).round === 2);
  if (!first) return { entries: [], rounds: 0 };
  const end = events.find((e) => e.type === 'room.phase' && data(e).phase === 'decision_proposed' && seq(e) > seq(first));
  // An observer, such as the chat that opened the room, is not part of the discussion.
  const seats = new Map(state.seats.filter((s) => s.roomId === roomId && s.role !== 'observer').map((s) => [string(s, 'id'), string(s, 'name')]));
  const said = (e: RecordData) => e.type === 'message' && seats.has(string(data(e), 'senderId'));
  // The turn that posted a message, by the event it published.
  const spent = (e: RecordData) => { const text = turnSpent(state.turns.find((t) => t.roomId === roomId && t.responseEventId === e.id)); return text ? { spent: text } : {}; };
  const entries: TalkEntry[] = events.filter((e) => said(e) && seq(e) > seq(first) && (!end || seq(e) < seq(end)))
    .map((e) => ({ seq: seq(e), seatId: string(data(e), 'senderId'), name: seats.get(string(data(e), 'senderId'))!, round: second && seq(e) > seq(second) ? 2 : 1,
      at: num(e, 'at') ?? 0, text: string(data(e), 'text'), ...spent(e) }));
  // Each follow-up the owner asked of a debate is one more round, up to the summary it ends with.
  const more = events.filter((e) => e.type === 'debate.followup');
  more.forEach((ask, i) => {
    const stop = events.find((e) => e.type === 'room.phase' && data(e).phase === 'decision_proposed' && seq(e) > seq(ask));
    for (const e of events.filter((v) => said(v) && seq(v) > seq(ask) && (!stop || seq(v) < seq(stop))))
      entries.push({ seq: seq(e), seatId: string(data(e), 'senderId'), name: seats.get(string(data(e), 'senderId'))!, round: 3 + i, at: num(e, 'at') ?? 0, text: string(data(e), 'text'),
        ...spent(e) });
  });
  return { entries, rounds: (second ? 2 : 1) + more.length };
}
export const talkMeta = (talk: { entries: TalkEntry[]; rounds: number }) => `${plural(talk.entries.length, 'message')} · ${plural(talk.rounds, 'round')}`;
// Who is working now: one line each, with the time its turn started once it runs.
export function writing(state: Snapshot, roomId: string, what = 'is writing') {
  const room = state.rooms.find((r) => r.id === roomId) ?? {};
  return state.turns.filter((t) => t.roomId === roomId && t.status !== 'cancelling' && atWork(room, t))
    .map((t) => ({ id: string(t, 'id'), label: `${seatName(state, t.seatId)} ${t.status === 'running' ? what : 'is starting'}`,
      since: t.status === 'running' ? num(t, 'startedAt') : undefined }));
}
// A turn outside the parts, of the discussion, the plan or the result, whose agent has not confirmed its stop. The same two controls
// as on a part's row resolve it.
export interface StopLine { id: string; name: string; label: string; stop: boolean; confirm: boolean }
export function unstopped(state: Snapshot, roomId: string, con: RecordData | undefined): StopLine[] {
  const parts = new Set(Object.values(record(con?.parts)).flatMap(turnsOf));
  return state.turns.filter((t) => t.roomId === roomId && !parts.has(t.id)).flatMap((t) => {
    const stop = stopOf(state, t), name = seatName(state, t.seatId);
    if (!stop) return [];
    return [{ id: string(t, 'id'), name, label: stop === 'checking' ? `Converoom is checking whether ${name} has stopped`
      : stop === 'unknown' ? `Converoom cannot tell whether ${name} has stopped` : `${name} has not stopped yet`,
      stop: stop === 'slow' || stop === 'alive', confirm: stop === 'unknown' }];
  });
}
export const confirmQuestion = (name: string) =>
  `Confirm that ${name} has stopped? Check first that nothing of its turn still runs on this computer. Converoom records it as your statement.`;

export interface PartView {
  id: string;
  n: number;
  title: string;
  detail: string;
  paths: string[];
  after: string;
  builderId: string;
  reviewerId: string;
  kind: Kind;
  label: string;
  since?: number;
  // The part itself stopped and waits to be carried on or left out, as opposed to a request of its turn that waits.
  waiting: boolean;
  // Another part of the plan comes after this one, and is left out with it.
  followed?: boolean;
  note: string;
  review?: { seatId: string; line: string; text: string };
  // The turn whose agent was asked to stop and has not confirmed it, which stopping the agent's process ends.
  stop?: string;
  // The turn whose agent's stop Converoom cannot prove: only the owner's own statement ends it.
  confirm?: string;
  // Converoom is still finding out whether that turn's agent has stopped.
  checking?: boolean;
  // The seat whose stop is in question, for the words that ask about it.
  stopSeat?: string;
  // Its copy of the project, where that still reserves the part's paths and the engine would release it.
  release?: string;
  // Its copy stays reserved because the agent's stop is not confirmed.
  held: boolean;
  // P5: the time and reported tokens of the part's last turn by its builder or writer, once that turn has ended.
  spent?: string;
  // P5: the seat that reviews in place of the plan's reviewer, a guest that was left out.
  stoodIn?: string;
  // Accepted with no agent's verdict on it.
  unreviewed?: boolean;
  // How an accepted part of a build plan was reviewed, and that the plan has no checks that could have tested it.
  reviewKind?: ReviewKind;
  untested?: boolean;
  // The engine's sentences about a guest reviewer of this part that was left out.
  skips?: string[];
  // R41: the seat whose review is under way, which the owner may stop (review_skip).
  skipReview?: string;
  // The owner stopped this part's review.
  reviewSkipped?: boolean;
}
// The engine's own test of a copy (workerStopped in packages/workspace/src/index.ts): no turn in it can still be running, and
// its process stop was recorded after each time an agent was started in it. Only then does the engine release it.
const STARTED = ['running', 'dispatching', 'cancelling'];
function copyOf(state: Snapshot, attemptId: unknown) {
  const attempt = state.attempts.find((a) => a.id === attemptId);
  if (!attempt) return undefined;
  const stoppedAt = num(attempt, 'processStoppedAt');
  const running = state.turns.filter((t) => t.attemptId === attempt.id).some((t) => {
    const sent = num(t, 'dispatchBoundaryAt');
    return STARTED.includes(string(t, 'status')) || (t.status === 'uncertain' && !sent) || (!!sent && (!stoppedAt || stoppedAt < sent)) || (!!string(t, 'sessionId') && !stoppedAt);
  });
  // The states that both keep the paths (RESERVING_ATTEMPTS) and can be released (attempt_release).
  return { id: string(attempt, 'id'), reserving: ['ready', 'quarantined', 'uncertain'].includes(string(attempt, 'status')), stopped: !running };
}
const PART: Record<string, [Kind, string]> = { pending: ['idle', 'Waiting its turn'], working: ['live', 'Building'], submitted: ['live', 'Checking'],
  reviewing: ['live', 'In review'], accepted: ['ok', 'Accepted'], unresolved: ['fail', 'Left out'], waiting: ['needs', 'Needs you'] };
// An answer part is written once, or a second time when the lead sends it back. One reviewed before 0.6.0 reads as written too.
const answerWord = (status: string, reopened: boolean): [Kind, string] | undefined => (status === 'working' ? ['live', reopened ? 'Writing again' : 'Writing']
  : ['submitted', 'reviewing', 'accepted'].includes(status) ? ['ok', 'Written'] : undefined);
// R40: a pausing or paused room stands still, so a part under way reads Paused instead of the step it stopped in. A written answer part is done.
// A stopped room takes no further step, so there it reads Stopped, unless an agent is still at work on it to the end of its turn. So does a
// part that waits, since the room is carried on before the part can be. A closed room goes no further at all.
const standsStill = (room: RecordData, plan: RecordData | undefined, status: string, stopped: boolean): [Kind, string] | undefined => {
  const under = plan?.kind === 'answer' ? status === 'working' : ['working', 'submitted', 'reviewing'].includes(status);
  if (roomEnded(room)) return status === 'pending' ? ['idle', 'Not started'] : under || status === 'waiting' ? ['closed', 'Stopped'] : undefined;
  return stopped && status === 'waiting' ? ['closed', 'Stopped'] : !under ? undefined
    : ['paused', 'pausing'].includes(string(room, 'lifecycle')) ? ['paused', 'Paused'] : stopped ? ['closed', 'Stopped'] : undefined;
};
const KINDS: ReviewKind[] = ['diff', 'account', 'stand-in', 'none'];
const reviewOf = (s: RecordData) => reviewKindOf({ status: string(s, 'status') as PartStatus, ...(KINDS.includes(s.review as ReviewKind) ? { review: s.review as ReviewKind } : {}),
  ...(s.unreviewed === true ? { unreviewed: true } : {}), ...(typeof s.reviewSeatId === 'string' ? { reviewSeatId: s.reviewSeatId } : {}) });
const reviewed = (plan: RecordData | undefined, s: RecordData) => {
  const reviewKind = plan?.kind === 'build' ? reviewOf(s) : undefined;
  return reviewKind ? { reviewKind, ...(objects(plan!, 'checks').length ? {} : { untested: true }) } : {};
};
// The words beside an accepted part, and the sentence its row adds. A stand-in already has its own line there.
export const REVIEW_WORDS: Record<ReviewKind, string> = { diff: 'Change reviewed', account: 'Account reviewed', 'stand-in': 'Stand-in reviewed', none: 'Not reviewed' };
export function reviewLine(part: PartView) {
  if (part.reviewKind === 'account') return 'Its reviewer belongs to another person, so it judged the builder\'s account of the change, not the change itself.';
  if (part.reviewKind !== 'none') return '';
  if (part.untested) return part.reviewSkipped ? 'You stopped its review, and the plan has no checks, so the part is not tested.'
    : 'No agent reviewed this part, and the plan has no checks, so it is not tested.';
  return part.reviewSkipped ? 'You stopped its review, so it was accepted on its checks alone.' : 'No agent reviewed this part. It was accepted on its checks alone.';
}
export const skipQuestion = (name: string, n: number) => `Stop ${name}'s review of part ${n}? It will not be asked again, so the part counts as Not reviewed, ` +
  'and the room asks you before it makes the branch.';
export const leaveQuestion = (n: number, followed?: boolean) => `Leave part ${n} out of the result? The files in its copy stay on this computer.` +
  (followed ? ' A part that comes after it is left out too.' : '');
const afterParts = (numbers: number[]) => (!numbers.length ? '' : numbers.length === 1 ? `After part ${numbers[0]}`
  : `After parts ${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}`);
// Once the owner asks for changes, the room no longer holds how the parts of the last plan ended. They are left out until the next plan is there.
const partsGone = (plan: RecordData, states: unknown[]) => plan.status === 'approved' && !states.some(Boolean);
export function partViews(state: Snapshot, room: RecordData, plan: RecordData, con: RecordData | undefined, now: number): PartView[] {
  const roomId = string(room, 'id'), parts = objects(plan, 'parts'), states = record(con?.parts), max = num(record(room.policy), 'maxReworks') ?? 2;
  if (partsGone(plan, parts.map((part) => states[string(part, 'id')]))) return [];
  const ended = roomEnded(room), asking = ended ? [] : pendingPermissions(state, now, roomId).map((p) => record(p.scope).turnId);
  const left = skipLines(state.seatSkips.filter((k) => k.roomId === roomId), parts).parts;
  return parts.map((part, i) => {
    const id = string(part, 'id'), s = record(states[id]), status = string(s, 'status', 'pending'), reworks = num(s, 'reworks') ?? 0;
    const turn = state.turns.find((t) => t.id === s.turnId);
    const asks = [s.turnId, s.reviewTurnId].some((t) => typeof t === 'string' && asking.includes(t));
    const settled = ['waiting', 'unresolved'].includes(status), copy = settled ? copyOf(state, s.attemptId) : undefined;
    // The runtime marks a seat degraded once a stop it asked of that seat's agent has gone ten seconds without an answer.
    const own = [turn, state.turns.find((t) => t.id === s.reviewTurnId)];
    const slow = own.find((t) => t?.status === 'cancelling' && state.seats.find((seat) => seat.id === t.seatId)?.status === 'degraded');
    // A turn that ended without its stop confirmed says how far Converoom got: it still holds a process (`alive`), it is still
    // finding out (`checking`), or it cannot tell (`unknown`). A record from before that was written down counts as unknown.
    const lost = own.find((t) => t?.status === 'uncertain' && string(t, 'stopState')) ?? (turn?.status === 'uncertain' && copy && !copy.stopped && !turn.stopConfirmed ? turn : undefined);
    const stopState = lost ? string(lost, 'stopState', 'unknown') : '';
    const stop = slow ?? (stopState === 'alive' ? lost : undefined);
    const atWork = own.some((t) => t && OPEN_TURN.includes(string(t, 'status')));
    const rest = asks || slow ? undefined : ended && atWork ? ['live', 'Stopping'] as [Kind, string] : standsStill(room, plan, status, isRecord(con?.blocked) && !atWork);
    // An agent whose stop is not confirmed may still be at work, so its part is not shown at rest.
    const still = rest && lost && !atWork ? [stopState === 'checking' ? 'idle' : 'needs', 'Stop not confirmed'] as [Kind, string] : rest;
    const written = plan.kind === 'answer' && !asks && !slow && !still ? answerWord(status, s.reopened === true) : undefined;
    const [kind, word] = still ?? written ?? (asks ? PART.waiting! : slow ? ['needs', 'Stop not confirmed'] as [Kind, string] : PART[status] ?? PART.pending!);
    const label = !still && !written && status === 'working' && !asks && !slow ? (reworks ? 'Reworking' : 'Building') : word;
    const manifests = state.manifests.filter((m) => m.roomId === roomId && m.taskId === `v${String(plan.version)}-${id}`).map((m) => m.id);
    const rejected = state.reviews.filter((v) => manifests.includes(v.manifestId) && v.verdict === 'reject')
      .sort((a, b) => (num(a, 'createdAt') ?? 0) - (num(b, 'createdAt') ?? 0));
    const last = rejected.at(-1);
    return { id, n: i + 1, title: string(part, 'title'), detail: string(part, 'detail'), paths: list(part, 'paths'),
      after: afterParts(list(part, 'dependsOn').map((d) => parts.findIndex((p) => p.id === d) + 1).filter((n) => n > 0).sort((a, b) => a - b)),
      builderId: string(s, 'seatId', string(part, 'ownerSeatId')), reviewerId: string(part, 'reviewerSeatId'), kind, label,
      ...(status === 'working' && !asks && !still && turn?.status === 'running' && num(turn, 'startedAt') ? { since: num(turn, 'startedAt') } : {}),
      waiting: status === 'waiting', note: string(s, 'note'), ...(parts.some((p) => list(p, 'dependsOn').includes(id)) ? { followed: true } : {}),
      ...(stop ? { stop: string(stop, 'id') } : {}), ...(stopState === 'unknown' ? { confirm: string(lost!, 'id') } : {}), ...(stopState === 'checking' ? { checking: true } : {}),
      ...(slow ?? lost ? { stopSeat: string((slow ?? lost)!, 'seatId') } : {}),
      ...(copy?.reserving && copy.stopped ? { release: copy.id } : {}), held: !!copy && copy.reserving && !copy.stopped,
      ...(turn && !OPEN_TURN.includes(string(turn, 'status')) && turnSpent(turn) ? { spent: turnSpent(turn) } : {}),
      ...(typeof s.reviewSeatId === 'string' ? { stoodIn: s.reviewSeatId } : {}), ...(s.unreviewed === true ? { unreviewed: true } : {}), ...reviewed(plan, s),
      ...(left[id] ? { skips: left[id] } : {}),
      ...(status === 'reviewing' && !asks && !slow && !still && s.reviewSkipped !== true && own[1] && ['queued', 'dispatching', 'running'].includes(string(own[1], 'status'))
        ? { skipReview: string(own[1], 'seatId') } : {}),
      ...(s.reviewSkipped === true ? { reviewSkipped: true } : {}),
      ...(last && reworks ? { review: { seatId: string(state.seats.find((seat) => seat.roomId === roomId && seat.principalId === last.reviewerId) ?? {}, 'id'),
        line: `Review ${rejected.length} · rework ${reworks} of ${max}`, text: string(last, 'reason') } } : {}) };
  });
}
// An answer room's parts count once they are written: the lead reads them all when it writes the answer.
export const acceptedCount = (parts: PartView[]) => parts.filter((p) => p.label === 'Accepted' || p.label === 'Written').length;
export const notReviewed = (parts: PartView[]) => parts.filter((p) => p.reviewKind === 'none').length;
export function partsMeta(parts: PartView[], done: boolean, answer = false) {
  const accepted = acceptedCount(parts), left = parts.filter((p) => p.label === 'Left out').length, word = answer ? 'written' : 'accepted';
  const bare = notReviewed(parts) ? [`${notReviewed(parts)} not reviewed`] : [];
  return (done ? [`${accepted} ${word}`, ...bare, ...(left ? [`${left} left out`] : [])] : [`${accepted} of ${parts.length} ${word}`, ...bare]).join(' · ');
}
// The card that holds a result's branch for the owner, because no agent reviewed some of its parts.
export function holdText(parts: PartView[]) {
  const bare = parts.filter((p) => p.reviewKind === 'none'), named = bare.map((p) => `part ${p.n} (${p.title})`);
  const which = named.length > 1 ? named.slice(0, -1).join(', ') + ' and ' + named.at(-1) : named[0] ?? 'some parts';
  return (bare.some((p) => p.untested) ? 'The plan has no checks, so the result is not tested, and' : 'The combined checks passed, but') +
    ` no agent reviewed ${which}. Export anyway makes the branch as it is, and the room's record says you chose it. ` +
    'Request changes sends the room back to the lead for a new plan, which must do the unreviewed parts again.';
}
export const planMeta = (plan: RecordData) => `Version ${String(plan.version ?? 1)} · ${plural(objects(plan, 'parts').length, 'part')}`;
export const checkCommands = (plan: RecordData) => objects(plan, 'checks').map((c) => [string(c, 'executable'), ...list(c, 'args')].join(' '));
// What approving a plan allows: the builders' turns under the standing rule for their own folders, and for a build the checks.
export const approvalGrants = (plan: RecordData) => (plan.kind === 'answer'
  ? 'Approving starts the agents\' turns for the parts. A command an agent starts in its own folder runs without asking you; anything outside it still asks.'
  : 'Approving starts the builders. Each works in its own copy of the project, where any command it starts runs without asking you; anything outside its copy ' +
    'still asks. The checks run on this computer. Your folder stays as it is, and the result is a new branch.');
// Why a room's plan timer did not start for this plan.
export function timerOffText(plan: RecordData) {
  const fresh = list(plan, 'unapprovedChecks');
  if (!fresh.length) return '';
  const named = fresh.length > 1 ? fresh.slice(0, -1).join(', ') + ' and ' + fresh.at(-1) : fresh[0];
  return `The timer is off for this plan, because you have not approved ${named} for this folder before. ` +
    'Approve this plan yourself, and later plans with the same checks can approve themselves.';
}

const VERBS: Record<string, string> = { read: 'read', search: 'search', edit: 'change files', delete: 'delete files', move: 'move files',
  execute: 'run a command', fetch: 'fetch from the web' };
const fold = (path: string) => path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
const inside = (root: string, path: string) => fold(path) === fold(root) || fold(path).startsWith(fold(root) + '/');
export interface RequestView {
  id: string;
  title: string;
  // The exact path or command the request names.
  scope: string;
  why: string;
  from: string;
  until: number;
  // Words around the countdown: "If you do not answer in 04:32, part 2 continues without this file." Where the turn's own time
  // is up first: "part 2 reaches its turn limit."
  after: string;
  // The connected tool this request names, which the owner can allow for the rest of the room.
  remember?: string;
}
// A connected tool's exact name says its server and itself, as in mcp__docs__search.
const toolWords = (tool: string) => tool.replace(/^mcp__(.+?)__(.+)$/, (_, server: string, name: string) => `${server}: ${name.replaceAll('_', ' ')}`);
// `agent` names whose request it is where the room's seats are not at hand.
export function requestView(state: Snapshot, room: RecordData, p: RecordData, parts: PartView[], con: RecordData | undefined, agent = ''): RequestView {
  const scope = record(p.scope), request = record(scope.request), call = record(request.toolCall), states = record(con?.parts);
  const turn = state.turns.find((t) => t.id === scope.turnId), seat = agent || seatName(state, turn?.seatId ?? scope.seatId);
  const part = parts.find((v) => turn && [record(states[v.id]).turnId, record(states[v.id]).reviewTurnId].includes(turn.id));
  const paths = objects(call, 'locations').map((l) => string(l, 'path')).filter(Boolean);
  const raw = request.command ?? record(call.rawInput).command;
  const command = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : '';
  const kind = string(call, 'kind'), tool = string(call, 'name'), named = string(call, 'title');
  const folders = [string(room, 'projectDir'), string(state.attempts.find((a) => a.id === turn?.attemptId) ?? {}, 'path')].filter(Boolean);
  const outside = !!string(room, 'projectDir') && paths.some((path) => !folders.some((root) => inside(root, path)));
  // A chat that sits in the room asks to be woken when the room has news for it: the request names its session, not a file or a command.
  const vendor = p.action === 'vendor_tool', wake = p.action === 'seat_attach';
  const title = wake ? `${seat} asks to be woken` : !vendor ? string(p, 'summary') || string(p, 'action').replaceAll('_', ' ')
    : `${seat} asks to ${VERBS[kind] ?? (command ? VERBS.execute! : tool ? 'use ' + toolWords(tool) : 'use a tool')}${outside ? ' outside the project' : ''}`;
  const exact = wake ? [productLabel(string(scope, 'bridge')), 'session', string(scope, 'sessionId')].filter(Boolean).join(' ')
    : (kind === 'execute' ? command || paths.join('\n') : paths.join('\n') || command) || tool || named || JSON.stringify(vendor ? request : scope, null, 2);
  const who = part ? `part ${part.n}` : seat;
  // The engine keeps such an allowance only for a room on this computer, and only for a tool that names itself.
  const allowed = vendor && typeof room.remoteConnectionId !== 'string' ? connectedTool(scope) : undefined;
  return { id: string(p, 'id'), title, scope: exact, why: wake ? string(p, 'summary') : vendor && named !== exact ? named : '', from: part ? `${seat}, for part ${part.n}: ${part.title}` : '',
    until: agentWaitEnds(p) ?? num(p, 'expiresAt') ?? 0,
    after: !vendor ? 'the request ends.' : p.endsWithTurn === true ? `${who} reaches its turn limit.`
      : `${who} continues without ${paths.length === 1 ? 'this file' : paths.length > 1 ? 'these files' : 'it'}.`,
    ...(allowed ? { remember: allowed.tool } : {}) };
}
// The connected tools the owner allowed for the rest of a room, oldest first.
export const allowedTools = (state: Snapshot, roomId: string) => state.toolRules.filter((rule) => rule.roomId === roomId)
  .sort((a, b) => (num(a, 'createdAt') ?? 0) - (num(b, 'createdAt') ?? 0))
  .map((rule) => ({ id: string(rule, 'id'), product: string(rule, 'product'), tool: string(rule, 'tool'), agent: productLabel(string(rule, 'product')) }));
export const toolsMeta = (count: number) => plural(count, 'tool');
// The chats that Converoom wakes when this room has news for them: each one the owner allowed, until he stops it.
export const wokenChats = (state: Snapshot, roomId: string) => state.attachments.filter((a) => a.roomId === roomId)
  .map((a) => ({ seatId: string(a, 'seatId'), name: seatName(state, a.seatId, 'the chat') }));
// The limits the engine lets the owner change in a running conducted room: the turn and request limits in minutes and the room time limit.
export function roomLimits(room: RecordData) {
  const policy = record(room.policy), minutes = (key: 'maxTurnMs' | 'maxRequestMs') => Math.round((num(policy, key) ?? LIMIT_DEFAULTS[key]) / 60000);
  return { turn: minutes('maxTurnMs'), request: minutes('maxRequestMs'), maxDurationMs: num(policy, 'maxDurationMs') ?? null };
}
export const limitsPolicy = ({ turn, request, maxDurationMs }: { turn?: number; request?: number; maxDurationMs?: number | null }): RecordData =>
  ({ ...(turn ? { maxTurnMs: turn * 60000 } : {}), ...(request ? { maxRequestMs: request * 60000 } : {}), ...(maxDurationMs !== undefined ? { maxDurationMs } : {}) });

export interface ResultView { at: number; branch: string; kind: string; summary: string[]; text: string; leadId: string; tested: boolean;
  checks: { command: string; passed: boolean; time: string }[]; manifestIds: string[] }
const wasTested = (result: RecordData) => result.tested === true && (!!string(result, 'branch') || objects(result, 'checks').length > 0);
export function resultView(state: Snapshot, room: RecordData, result: RecordData, plan: RecordData | undefined, con: RecordData | undefined): ResultView {
  const turn = state.turns.find((t) => t.id === result.turnId), answer = state.events.find((e) => e.id === turn?.responseEventId);
  const text = string(data(answer ?? {}), 'text') || string(result, 'text');
  const states = record(con?.parts), carried = list(con ?? {}, 'carried');
  const tasks = [...carried, ...(plan ? objects(plan, 'parts').filter((p) => record(states[string(p, 'id')]).status === 'accepted')
    .map((p) => `v${String(plan.version)}-${string(p, 'id')}`) : [])];
  return { at: num(result, 'createdAt') ?? 0, branch: string(result, 'branch'), kind: string(result, 'kind'), tested: wasTested(result),
    leadId: string(turn ?? {}, 'seatId', string(room, 'hostSeatId')),
    summary: text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean), text,
    checks: objects(result, 'checks').map((c) => ({ command: string(c, 'command'), passed: c.status === 'passed',
      time: num(c, 'durationMs') === undefined ? '' : `${Math.max(1, Math.round(num(c, 'durationMs')! / 1000))} s` })),
    manifestIds: result.kind === 'build' ? tasks.map((id) => string(state.tasks.find((t) => t.roomId === room.id && t.id === id) ?? {}, 'manifestId')).filter(Boolean) : [] };
}
export interface PositionRow { seatId: string; name: string; lead: boolean; via: 'tool' | 'message' | ''; recommendation: string; reasons: string;
  checked: string; assumed: string; mark: { kind: Kind; label: string; note: string } }
export interface DebateView { at: number; text: string; leadId: string; revised: boolean; round: number; rows: PositionRow[] }
const MARK_NONE = { kind: 'idle' as Kind, label: 'No answer', note: '' };
export function debateView(result: RecordData, text: string, leadId: string, seatIds: string[], name: (id: string) => string): DebateView {
  const positions = record(result.positions), marks = record(result.marks);
  const ids = [...new Set([leadId, ...seatIds].filter((id) => id && (id in positions || id in marks)))];
  const rows = ids.map((id): PositionRow => {
    const p = record(positions[id]), m = isRecord(marks[id]) ? marks[id] : undefined;
    const via = p.via === 'tool' || p.via === 'message' ? p.via : '';
    return { seatId: id, name: name(id), lead: id === leadId, via, recommendation: string(p, 'recommendation'), reasons: string(p, 'reasons'),
      checked: string(p, 'checked'), assumed: string(p, 'assumed'),
      mark: id === leadId ? { kind: 'ok', label: 'Wrote the summary', note: '' } : !m ? MARK_NONE
        : m.fair === true ? { kind: 'ok', label: 'Accurate summary', note: '' } : { kind: 'warn', label: 'Correction', note: string(m, 'note') } };
  });
  const round = Math.max(0, ...Object.values(positions).map((p) => num(record(p), 'round') ?? 0));
  return { at: num(result, 'createdAt') ?? 0, text, leadId, revised: result.revised === true, round, rows };
}
// The goal of a build room started from a debate: the debate's goal and its summary, cut at a sentence end to fit the goal limit.
export function buildGoal(goal: string, summary: string, max = 8000) {
  const whole = goal.trim() + '\n\nFrom the debate room\'s summary:\n' + summary.trim();
  if (whole.length <= max) return whole;
  const cut = whole.slice(0, max), end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'), cut.lastIndexOf('\n\n'));
  return (end > goal.length ? cut.slice(0, end + 1) : cut).trimEnd();
}

// The parts of a result were built one after another where they share files, so a file keeps its first "before" and its last "after".
export function mergeDiffs(diffs: RecordData[]): { files: RecordData[]; omitted: number } {
  const files = new Map<string, RecordData>();
  for (const diff of diffs)
    for (const file of objects(diff, 'files')) {
      const path = string(file, 'path'), earlier = files.get(path);
      files.set(path, earlier ? { ...file, before: earlier.before, beforeDigest: earlier.beforeDigest, beforeMode: earlier.beforeMode,
        change: earlier.change === 'added' ? (file.change === 'deleted' ? 'deleted' : 'added') : file.change === 'added' ? 'modified' : file.change } : file);
    }
  return { files: [...files.values()], omitted: diffs.reduce((sum, d) => sum + (num(d, 'omittedFiles') ?? 0), 0) };
}

// New room: a team row, and what discovery lets the owner pick.
export interface TeamSeat { product: string; model: string; effort: string }
export interface Draft { goal: string; folder: string; team: TeamSeat[]; lead: number; models: boolean; timerMs: number; preset: string; changed: boolean; result: RoomType;
  rounds: DiscussionRounds;
  // The name a team is being saved under, while it is asked for.
  teamName?: string | undefined }
// What was entered and chosen, which tells a form that was filled in from one that was only opened.
export const chosen = (d: Draft) => JSON.stringify([d.goal.trim(), d.folder.trim(), d.result, d.rounds, d.timerMs, d.team, d.lead, (d.teamName ?? '').trim()]);
export const RESULTS: [RoomType, string, string][] = [
  ['debate', 'Debate summary', 'The agents discuss, and the lead sums up their positions. Nothing is built.'],
  ['answer', 'Written answer', 'You approve the plan, and the agents write the answer.'],
  ['build', 'Code change', 'You approve the plan, and the work arrives as a new branch of your Git project.']];
export const EFFORT_LABELS: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High', max: 'Max' };
export const TIMERS: [number, string][] = [[0, 'Wait for me'], [300000, 'Approve itself after 5 minutes'], [900000, 'Approve itself after 15 minutes'],
  [3600000, 'Approve itself after 1 hour']];
// 0.7.0: rounds of discussion before the plan. The form starts at two every time, so no remembered choice slips into a benchmark run.
export const DEPTHS: [DiscussionRounds, string][] = [[0, 'None'], [1, 'One round'], [2, 'Two rounds']];
export const productLabel = (product: string) => (isProduct(product) ? PRODUCT_PROFILES[product].label : product);
const NOT_READY: Record<string, string> = { needs_login: 'sign in needed', not_installed: 'not installed', needs_mcp_registration: 'not connected',
  ready_polling: 'joins from its own chat' };
export function agentChoices(discovery: RecordData | null) {
  return objects(discovery ?? {}, 'harnesses').filter((h) => isProduct(string(h, 'product'))).map((h) => {
    const product = string(h, 'product'), ready = h.status === 'ready_managed';
    return { product, ready, label: ready ? productLabel(product) : `${productLabel(product)} (${NOT_READY[string(h, 'status')] ?? 'not ready'})` };
  });
}
export const readyProducts = (discovery: RecordData | null) => agentChoices(discovery).filter((c) => c.ready).map((c) => c.product);
export const suggestedTeam = (discovery: RecordData | null): TeamSeat[] => readyProducts(discovery).slice(0, 4).map((product) => ({ product, model: '', effort: '' }));
// Names as a sentence lists them.
const listed = (all: string[]) => (all.length > 1 ? all.slice(0, -1).join(', ') + ' and ' + all.at(-1) : all[0] ?? '');
// The line under the team, for what keeps this team from starting: an agent in it that is not ready, or too few that are.
export function teamNote(discovery: RecordData | null, team: TeamSeat[]) {
  if (!discovery) return 'Agents are not checked yet';
  const short = readyProducts(discovery).length < 2;
  const names = (status: string) => objects(discovery, 'harnesses').filter((h) => h.status === status && (short || team.some((s) => s.product === h.product)))
    .map((h) => productLabel(string(h, 'product')));
  const signIn = names('needs_login'), unconnected = names('needs_mcp_registration');
  if (signIn.length) return `${listed(signIn)} ${signIn.length > 1 ? 'need' : 'needs'} a sign-in`;
  if (unconnected.length) return `${listed(unconnected)} ${unconnected.length > 1 ? 'are' : 'is'} not connected`;
  return short ? 'A room needs two ready agents' : '';
}
export const modelChoices = (discovery: RecordData | null, seat: TeamSeat) => [...new Set([...discoveredModels(discovery, seat.product), ...(seat.model ? [seat.model] : [])])];
export const seatSummary = (seat: TeamSeat) => (seat.model || seat.effort ? [seat.model || 'Default', EFFORT_LABELS[seat.effort] ?? 'Default'].join(' · ') : '');
// The team of a room as the form holds it, lead included, from that room's own records.
export function roomTeam(state: Snapshot, room: RecordData): { team: TeamSeat[]; lead: number } {
  const seats = state.seats.filter((s) => s.roomId === room.id && s.status !== 'left' && s.role !== 'observer' && s.mode === 'managed');
  return { team: seats.map((s) => ({ product: string(s, 'product'), model: string(record(s.profile), 'model'), effort: string(record(s.profile), 'effort') })),
    lead: Math.max(0, seats.findIndex((s) => s.id === room.hostSeatId)) };
}
export function savedTeam(team: RecordData): { team: TeamSeat[]; lead: number } {
  const seats = objects(team, 'seats');
  return { team: seats.map((s) => ({ product: string(s, 'product'), model: string(s, 'model'), effort: string(s, 'effort') })),
    lead: Math.max(0, seats.findIndex((s) => s.lead === true)) };
}
export const teamArgs = (draft: Pick<Draft, 'team' | 'lead'>) => draft.team.map((seat, i) => ({ product: seat.product,
  ...(seat.model ? { model: seat.model } : {}), ...(seat.effort ? { effort: seat.effort } : {}), ...(i === draft.lead ? { lead: true } : {}) }));
export const openArgs = (draft: Draft): RecordData => ({ goal: draft.goal.trim(), resultType: draft.result, ...(draft.folder.trim() ? { projectDir: draft.folder.trim() } : {}),
  team: teamArgs(draft), ...(draft.timerMs && draft.result !== 'debate' ? { planTimerMs: draft.timerMs } : {}),
  ...(draft.result !== 'debate' ? { discussionRounds: draft.rounds } : {}) });
export function emptyDraft(discovery: RecordData | null): Draft {
  return { goal: '', folder: '', team: suggestedTeam(discovery), lead: 0, models: false, timerMs: 0, preset: '', changed: false, result: 'answer', rounds: 2 };
}
// The line beside the folder field, for a code change and for a room whose agents only read the folder.
export const FOLDER_LINES: Record<string, string> = { empty: 'Required for a code change', project: 'Result: a local branch', not_project: 'Choose a Git project folder',
  missing: 'Choose a Git project folder' };
export const READ_LINES: Record<string, string> = { empty: '', project: 'Agents can read this folder', not_project: 'Agents can read this folder',
  missing: 'That folder does not exist' };
// The folder outcomes that stop the start: any but a Git project for a code change, and only a missing folder otherwise.
export const badFolder = (result: RoomType, outcome: string, path: string) =>
  result === 'build' ? !path || outcome === 'not_project' || outcome === 'missing' : !!path && outcome === 'missing';

// Settings: an agent row, and the limits a new room starts with.
const READY: Record<string, [Kind, string]> = { ready_managed: ['ok', 'Ready'], needs_login: ['warn', 'Sign in needed'], not_installed: ['idle', 'Not installed'],
  needs_mcp_registration: ['warn', 'Not connected'], ready_polling: ['idle', 'Joins from its own chat'] };
export function agentRows(discovery: RecordData | null) {
  return objects(discovery ?? {}, 'harnesses').filter((h) => isProduct(string(h, 'product'))).map((h) => {
    const product = string(h, 'product') as Product, profile = PRODUCT_PROFILES[product], [kind, label] = READY[string(h, 'status')] ?? ['warn', 'Unknown'] as [Kind, string];
    // Whether the agent's own chat is connected to Converoom is said only when discovery says it.
    return { product, name: profile.label, version: string(h, 'version'), kind, label, signIn: h.status === 'needs_login' && !!profile.signIn,
      update: h.installed === true && !!profile.update, ...(h.installed === true && typeof h.registered === 'boolean' ? { chat: h.registered } : {}) };
  });
}
// The installed agents whose own chat is not connected to Converoom yet, which one command connects.
export const connectable = (discovery: RecordData | null) => objects(discovery ?? {}, 'harnesses')
  .filter((h) => isProduct(string(h, 'product')) && h.installed === true && h.registered !== true).map((h) => productLabel(string(h, 'product')));
export const connectAbout = (names: string[]) => (names.length === 1
  ? `Registers Converoom and its room skill with ${names[0]}, so a room can be opened from its own chat. Its other settings stay as they are. Restart its connection afterwards.`
  : `Registers Converoom and its room skill with ${listed(names)}, so a room can be opened from each agent's own chat. Their other settings stay as they are. Restart each agent's connection afterwards.`);
export const connectFailures = (result: unknown) => objects(record(result), 'failed').map((f) => `${productLabel(string(f, 'product'))} (${string(f, 'message')})`);
// Who a result's branch is committed as: the owner's own choice, or Converoom's own name until he makes one.
export const DEFAULT_AUTHOR = { name: 'Converoom', email: 'converoom@localhost' };
export function exportAuthor(state: Snapshot) {
  const set = state.settings.find((s) => s.id === 'export_author');
  return set ? { name: string(set, 'name'), email: string(set, 'email'), own: true } : { ...DEFAULT_AUTHOR, own: false };
}
// The rooms of a version before 0.5.0, kept untouched in their own file beside the data.
export function earlierRooms(state: Snapshot) {
  const earlier = record(record(state.about).earlier), rooms = num(earlier, 'rooms');
  return string(earlier, 'file') && rooms !== undefined ? { file: string(earlier, 'file'), rooms: plural(rooms, 'room') } : undefined;
}
export function lastBackup(state: Snapshot) {
  const backup = record(record(state.about).backup), at = num(backup, 'at');
  return string(backup, 'path') && at !== undefined ? { path: string(backup, 'path'), restore: string(backup, 'restore'),
    when: new Date(at).toLocaleString('en-AU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) } : undefined;
}
// Why a closed room was closed, when what closed it gave a reason: a restore does, the owner's own Close room does not.
export function closedReason(state: Snapshot, room: RecordData) {
  const closing = roomEvents(state, string(room, 'id')).filter((e) => e.type === 'room.lifecycle' && ['completed', 'cancelled'].includes(string(data(e), 'lifecycle'))).at(-1);
  return closing ? string(data(closing), 'reason') : '';
}
export const LIMIT_DEFAULTS = { maxTurnMs: 3600000, maxRequestMs: 120000, maxReworks: 2, maxDurationMs: null as number | null };
export function limitsOf(state: Snapshot) {
  const saved = state.preferences[0] ?? {};
  return { maxTurnMs: num(saved, 'maxTurnMs') ?? LIMIT_DEFAULTS.maxTurnMs, maxRequestMs: num(saved, 'maxRequestMs') ?? LIMIT_DEFAULTS.maxRequestMs,
    maxReworks: num(saved, 'maxReworks') ?? LIMIT_DEFAULTS.maxReworks, maxDurationMs: num(saved, 'maxDurationMs') ?? LIMIT_DEFAULTS.maxDurationMs };
}
export function durationChoices(current: number | null): [number, string][] {
  const hours: [number, string][] = [[3600000, '1 hour'], [7200000, '2 hours'], [14400000, '4 hours']];
  return current && !hours.some(([ms]) => ms === current) ? [...hours, [current, `${Math.round(current / 60000)} minutes`] as [number, string]].sort((a, b) => a[0] - b[0]) : hours;
}

// P5, the owner's side of sharing: the people of a room, and this computer's connections to other people's rooms.
const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;
const headcount = (n: number) => (n === 1 ? '1 person' : `${n} people`);
export const budgetLine = (turns: number, ms: number) => `${plural(turns, 'turn')} · ${seconds(ms)} each`;
// The engine shares every conducted room, also one with a project folder: nothing of the project is sent to the people in it.
export const canShare = (room: RecordData) => (room.flow === 2 || room.workflow === 'discussion') && !roomEnded(room);
// Where an invited person goes: the shared listener's address, or nothing while that listener is off.
export const sharedAddress = (state: Snapshot) => {
  const origin = string(record(record(state.about).shared), 'origin');
  return origin ? origin.replace(/\/+$/, '') + '/shared' : '';
};
// A seat of another owner is a guest in the room, named as the room's owner named its owner when inviting them.
export function guestOf(state: Snapshot, room: RecordData, seatId: unknown): string | undefined {
  const seat = state.seats.find((s) => s.id === seatId);
  if (!seat || typeof seat.ownerId !== 'string' || typeof room.ownerId !== 'string' || seat.ownerId === room.ownerId) return undefined;
  return string(state.members.find((m) => m.roomId === room.id && m.ownerId === seat.ownerId) ?? {}, 'displayName', 'Another person');
}
// A guest seat the conductor left out, in the engine's own sentence. A review's sentence belongs to its part, a round's to the discussion.
export function skipLines(skips: RecordData[], parts: RecordData[]): { talk: string[]; parts: Record<string, string[]> } {
  const out = { talk: [] as string[], parts: {} as Record<string, string[]> };
  for (const skip of [...skips].sort((a, b) => (num(a, 'at') ?? 0) - (num(b, 'at') ?? 0))) {
    const text = string(skip, 'text'), part = parts.find((p) => text.includes(`the review of part "${string(p, 'title')}"`));
    if (!text) continue;
    if (part) (out.parts[string(part, 'id')] ??= []).push(text);
    else out.talk.push(text);
  }
  return out;
}
export interface PersonSeat { id: string; name: string; consent: string }
export interface Person {
  id: string;
  name: string;
  role: string;
  kind: Kind;
  label: string;
  ownerId: string;
  generation: number;
  // Redeemed an invitation and waits for the owner to confirm who they are.
  pending: boolean;
  // Was not confirmed within the invitation's time, so they need a new invitation.
  lapsed: boolean;
  removed: boolean;
  seats: PersonSeat[];
}
export interface PeopleView {
  people: Person[];
  invitations: { id: string; name: string; role: string; expiresAt: number; recovery: boolean }[];
  artefacts: { file: RecordData; by: string }[];
  // The room has a member other than its owner, or an invitation was made for it.
  shared: boolean;
  // How many wait to be let in.
  waiting: number;
  meta: string;
}
// A code lets someone in until its time is up, it was used or withdrawn, or the room closes. A recovery code also ends with the access it was made for.
export function codeWorks(state: Snapshot, room: RecordData, invitation: RecordData, now: number) {
  const member = typeof invitation.recoverMemberId === 'string' ? state.members.find((m) => m.id === invitation.recoverMemberId) : undefined;
  return !roomEnded(room) && invitation.status === 'available' && (num(invitation, 'expiresAt') ?? 0) > now && (!member || member.generation === invitation.expectedGeneration);
}
// A code that was just made is shown until it is used, withdrawn or too old. The page's copy of the room can be older than the code.
export const codeShown = (state: Snapshot, room: RecordData, code: RecordData | undefined, now: number) =>
  !!code && canShare(room) && codeWorks(state, room, state.invitations.find((i) => i.id === code.id) ?? { ...code, status: 'available' }, now);
export function peopleOf(state: Snapshot, room: RecordData, now: number): PeopleView {
  const id = string(room, 'id'), ended = roomEnded(room), members = state.members.filter((m) => m.roomId === id), others = members.filter((m) => m.ownerId !== room.ownerId);
  const named = (ownerId: unknown) => (ownerId === room.ownerId ? 'you' : string(members.find((m) => m.ownerId === ownerId) ?? {}, 'displayName', 'someone who left'));
  const joined = (names: string[]) => (names.length > 1 ? names.slice(0, -1).join(', ') + ' and ' + names.at(-1) : names[0] ?? '');
  const found = others.map((m): Person => {
    const waiting = !ended && atTheDoor(m, now);
    const [kind, label]: [Kind, string] = waiting ? ['needs', 'Needs you'] : m.status === 'pending' ? ['idle', ended ? 'Not confirmed' : 'Not confirmed in time']
      : m.status === 'active' ? ['ok', 'Active'] : ['closed', 'Removed'];
    return { id: string(m, 'id'), name: string(m, 'displayName'), role: m.role === 'observer' ? 'Observer' : 'Participant', kind, label, ownerId: string(m, 'ownerId'),
      generation: num(m, 'generation') ?? 0, pending: waiting, lapsed: m.status === 'pending' && !waiting, removed: m.status === 'revoked',
      seats: state.seats.filter((s) => s.roomId === id && s.ownerId === m.ownerId && s.status !== 'left').map((s) => {
        const consent = state.ownerConsents.find((c) => c.seatId === s.id && c.status === 'active'), asked = list(consent ?? {}, 'allowedSenderOwnerIds').map(named);
        return { id: string(s, 'id'), name: string(s, 'name'), consent: consent
          ? budgetLine(num(consent, 'maxTurns') ?? 0, num(consent, 'maxTurnMs') ?? 0) + (asked.length ? ` · asked by ${joined(asked)}` : ' · asked by no one') : 'No standing consent' };
      }) };
  });
  const invitations = state.invitations.filter((i) => i.roomId === id && codeWorks(state, room, i, now))
    .map((i) => ({ id: string(i, 'id'), name: string(i, 'displayName'), role: i.role === 'observer' ? 'Observer' : 'Participant', expiresAt: num(i, 'expiresAt') ?? 0,
      recovery: typeof i.recoverMemberId === 'string' }));
  const artefacts = state.sharedArtefacts.filter((a) => a.roomId === id).map((file) => ({ file,
    by: file.ownerId === room.ownerId ? 'You' : string(members.find((m) => m.ownerId === file.ownerId) ?? {}, 'displayName', 'Someone who left') }));
  const present = found.filter((p) => !p.removed).length;
  return { people: found, invitations, artefacts, shared: others.length > 0 || state.invitations.some((i) => i.roomId === id), waiting: found.filter((p) => p.pending).length,
    meta: [present ? headcount(present) : '', invitations.length ? plural(invitations.length, 'invitation') : '', artefacts.length ? plural(artefacts.length, 'file') : '']
      .filter(Boolean).join(' · ') };
}
export const removeQuestion = (name: string) => `Remove ${name} from this room? Work their agents have running stays uncertain until their machine confirms it stopped.`;

// Who asks is said by their part in that room, and `from` is their ID there. `deadline` is 0 where no time is known.
export interface ProposalView { id: string; digest: string; prompt: string; from: string; by: string; budget: string; deadline: number; context: string; kind: Kind; label: string; pending: boolean }
export interface LocalRequest extends RequestView { permission: RecordData; subject: 'Turn' | 'Request' }
export interface ConnectionView {
  id: string;
  code: string;
  product: string;
  agent: string;
  origin: string;
  room: string;
  // The room's title, once its owner's Converoom has said it.
  title: string;
  kind: Kind;
  label: string;
  // Converoom starts the agent for each accepted turn; otherwise the agent joins from its own chat with the command below.
  managed: boolean;
  budget: string;
  command: string;
  canEnable: boolean;
  canRefresh: boolean;
  proposals: ProposalView[];
  // Execution requests of the turns accepted on this connection, which run only once allowed here.
  requests: LocalRequest[];
  // Context that the owner's own agent asks to share with that room, which nothing sends until he approves.
  contexts: RecordData[];
}
const CONNECTION: Record<string, [Kind, string]> = { connected: ['ok', 'Connected'], authorizing: ['warn', 'Not approved yet'], disconnected: ['warn', 'Disconnected'],
  uncertain: ['warn', 'Interrupted'] };
const PROPOSAL: Record<string, [Kind, string]> = { pending: ['needs', 'Needs you'], accepted: ['live', 'Approved'], claimed: ['live', 'Running'], uncertain: ['warn', 'Interrupted'] };
// A room that Converoom runs gives a turn one minute to start, and longer only while it is paused. Once the minute is over it withdraws the turn,
// so until that is known here no time is named.
function proposalEnds(connection: RecordData, p: RecordData, now: number) {
  const room = record(connection.room), start = (num(p, 'createdAt') ?? 0) + 60000;
  return !isRecord(room.conducted) || string(room, 'lifecycle').startsWith('paus') ? num(p, 'deadline') ?? 0 : start > now ? start : 0;
}
// A request in the local copy of a shared room: the start of a turn its owner accepted, or what the agent asks for while that turn runs.
function localRequest(state: Snapshot, p: RecordData, connectionId: string, agent: string): LocalRequest {
  const view = requestView(state, { remoteConnectionId: connectionId }, p, [], undefined, agent);
  return p.action === 'turn_execute' ? { ...view, permission: p, subject: 'Turn', title: `${agent} asks to run this turn`, scope: requestPrompt(p) } : { ...view, permission: p, subject: 'Request' };
}
// A removed connection can do nothing more, so it is not listed.
export function connectionViews(state: Snapshot, now: number): ConnectionView[] {
  return state.remoteConnections.filter((c) => c.status !== 'revoked').map((c) => {
    const id = string(c, 'id'), product = string(c, 'product'), status = string(c, 'status'), managed = c.mode === 'managed', [kind, label] = CONNECTION[status] ?? ['warn', 'Unknown'] as [Kind, string];
    return { id, code: id.replace(/-/g, '').slice(0, 4).toUpperCase(), product, agent: productLabel(product), origin: string(c, 'origin'), room: string(c, 'remoteRoomId'), title: string(record(c.room), 'title'), kind, label, managed,
      budget: managed ? budgetLine(num(c, 'maxTurns') ?? 0, num(c, 'maxTurnMs') ?? 0) : '',
      command: !managed && status === 'connected' ? `converoom connect ${product} --remote-connection ${id}` : '',
      canEnable: status === 'connected' && !managed && isProduct(product) && PRODUCT_PROFILES[product].protocol !== 'polling',
      canRefresh: ['connected', 'disconnected'].includes(status),
      proposals: state.remoteProposals.filter((p) => p.connectionId === id && PROPOSAL[string(p, 'status')] && (p.status !== 'pending' || (num(p, 'deadline') ?? 0) > now))
        .map((p) => ({ id: string(p, 'id'), digest: string(p, 'digest'), prompt: string(p, 'prompt'), from: string(p, 'senderOwnerId'), by: p.senderOwnerId === c.remoteOwnerId ? "the room's owner" : 'another participant', budget: 'up to ' + seconds(num(p, 'maxTurnMs') ?? 0),
          deadline: proposalEnds(c, p, now), context: string(p, 'publicContext'), kind: PROPOSAL[string(p, 'status')]![0], label: PROPOSAL[string(p, 'status')]![1], pending: p.status === 'pending' })),
      requests: typeof c.localRoomId === 'string' ? pendingPermissions(state, now, c.localRoomId).map((p) => localRequest(state, p, id, productLabel(product))) : [],
      contexts: state.contextRequests.filter((r) => openContext(r, now) && r.connectionId === id) };
  });
}
export const connectionsNeed = (views: ConnectionView[]) =>
  views.reduce((sum, c) => sum + c.proposals.filter((p) => p.pending).length + c.requests.length + c.contexts.length, 0);
export const disconnectQuestion = (c: ConnectionView) =>
  `Disconnect ${c.agent} from this room? Its credentials are removed from this computer. The room's owner still has to remove you there, and work that is running is not confirmed stopped.`;
// What an execution request of an accepted turn asks to run: its prompt when it names one.
export function requestPrompt(permission: RecordData) {
  const scope = record(permission.scope);
  return string(scope, 'prompt') || string(permission, 'summary') || string(permission, 'action').replaceAll('_', ' ');
}

// What a context import request shows before it is decided, and the command that decides it: a room's own request is
// decided locally, and one made through a connection is decided on that connection, as the old Approvals view did.
export interface ContextView { id: string; command: 'session_context_decide' | 'remote_context_decide'; title: string; name: string; summary: string; from: string; reach: string;
  until: number }
export function contextView(state: Snapshot, request: RecordData, asker?: string): ContextView {
  const remote = typeof request.connectionId === 'string';
  return { id: string(request, 'id'), command: remote ? 'remote_context_decide' : 'session_context_decide',
    title: `${asker ?? seatName(state, request.seatId)} asks to share an earlier conversation`, name: string(request, 'title'), summary: string(request, 'summary'),
    from: [`From ${productLabel(string(request, 'product'))}`, fmtBytes(num(request, 'bytes') ?? 0)].join(' · '),
    reach: remote ? `Once approved, everyone in the ${string(request, 'destination')} can read the excerpt and summary.`
      : request.shared === true ? 'This room is shared: once approved, everyone in it can read the excerpt and summary.'
        : 'Once approved, agents in this room can read the excerpt and attach it with @.',
    until: num(request, 'expiresAt') ?? 0 };
}

// P5, the participant's side: a room in someone else's Converoom, as that Converoom describes it. `conducted` on the room is
// the engine's ConductedView. Nothing in it waits for the reader: what waits there waits for its owner, in the quiet colour.
export function guestState(room: RecordData): RoomState {
  const view = isRecord(room.conducted) ? room.conducted : undefined, plan = record(view?.plan);
  const type = roomType({ resultType: view?.resultType }, isRecord(view?.plan) ? view.plan : undefined), count = stagesOf(type).length;
  const name = view ? string(view, 'stage', 'start') : PHASE_STAGE[string(room, 'phase')] ?? 'start';
  const rounds = depthOf(record(view), type);
  const parts = objects(plan, 'parts').map((part) => string(part, 'status')).filter(Boolean), stage = startsAt(stageOf(name, parts, type), rounds);
  const ended = roomEnded(room), paused = ['paused', 'pausing'].includes(string(room, 'lifecycle'));
  const waits = (type !== 'debate' && stage === 2) || view?.stopped === true || parts.includes('waiting');
  const [kind, label] = ended ? ['closed', 'Closed'] as const : paused ? ['paused', 'Paused'] as const : waits ? ['idle', 'Waiting for its owner'] as const
    : stage === count ? ['ok', 'Result ready'] as const : WORDS_OF[type][stage]!;
  return { kind, label, stage, count, type, rounds, ended, requests: 0, stageKind: ended ? 'idle' : paused ? 'paused' : waits ? 'idle' : 'live', running: false, needs: false };
}
// The rooms other people shared with this owner: one for each connection that knows its room.
export interface SharedRoomRow { id: string; code: string; title: string; kind: Kind; label: string }
// A connection that is not connected says so in its own word: what its room last looked like may no longer be true.
export const awayWord = (c: RecordData): [Kind, string] | undefined => (c.status === 'connected' ? undefined : CONNECTION[string(c, 'status')] ?? ['warn', 'Unknown']);
export const roomGoal = (room: RecordData) => string(room, 'goal', string(room, 'objective'));
export const roomTitle = (room: RecordData) => shownTitle(string(room, 'title') || 'Untitled room', roomGoal(room));
export const sharedRooms = (state: Snapshot): SharedRoomRow[] => state.remoteConnections.filter((c) => c.status !== 'revoked' && isRecord(c.room)).map((c) => {
  const id = string(c, 'id'), s = guestState(record(c.room)), away = awayWord(c);
  return { id, code: id.replace(/-/g, '').slice(0, 4).toUpperCase(), title: roomTitle(record(c.room)), kind: away ? away[0] : s.kind, label: away ? away[1] : s.label };
});
export const sharedRoomOf = (state: Snapshot, id: string) => state.remoteConnections.find((c) => c.id === id && c.status !== 'revoked' && isRecord(c.room));

export interface GuestResult { at: number; branch: string; kind: string; summary: string[]; text: string; leadId: string; tested: boolean; checks: { command: string; passed: boolean; time: string }[];
  debate?: DebateView }
export interface GuestView {
  state: RoomState;
  // The room ends with a written answer, so its last three stages say so.
  answer: boolean;
  team: Mate[];
  names: Record<string, string>;
  // The reader's own seats, which the page marks.
  mine: string[];
  plan?: RecordData;
  parts: PartView[];
  result?: GuestResult;
  // The engine's sentences about seats left out of a round.
  skips: string[];
}
// What a participant's page tells when it changes: the room's state and, while its parts are built, how many are done.
export function guestNews(room: RecordData, away?: [Kind, string]): string[] {
  const { state: s, parts, answer } = guestView(room, () => false, away);
  return [s.label, ...(parts.length && s.stage >= 3 && s.stage < s.count ? [partsMeta(parts, false, answer)] : [])];
}
const GUEST_PART: Record<string, [Kind, string]> = { ...PART, waiting: ['idle', 'Waiting for its owner'] };
// What a participant is shown of a conducted room, read only: the team, the plan, where each part stands and the result.
// `mine` tells the reader's own seats from the rest; whose the others are is not sent, beyond the room owner's.
export function guestView(room: RecordData, mine: (seat: RecordData) => boolean, away?: [Kind, string]): GuestView {
  const view = record(room.conducted), plan = isRecord(view.plan) ? view.plan : undefined, raw = plan ? objects(plan, 'parts') : [];
  const seats = objects(view, 'seats'), names = Object.fromEntries(seats.map((s) => [string(s, 'id'), string(s, 'name')]));
  const left = skipLines(objects(view, 'skipped'), raw), result = isRecord(view.result) ? view.result : undefined;
  const type = roomType({ resultType: view.resultType }, plan);
  const team = seats.filter((s) => s.role !== 'observer').map((s): Mate => {
    const own = mine(s), lead = s.role === 'host';
    const whose = own ? 'Your agent.' : s.ownerId === room.ownerId ? 'The room owner\'s agent.' : 'Another guest\'s agent.';
    return { id: string(s, 'id'), name: string(s, 'name'), lead, about: lead ? `${whose} Leads: ${leadDoes(type)}.` : s.ownerId === room.ownerId ? whose : `${whose} ${guestDoes(type)}`,
      ...(own ? { mine: true } : {}) };
  });
  const parts = (plan && partsGone(plan, raw.map((part) => part.status)) ? [] : raw).map((part, i): PartView => {
    const id = string(part, 'id'), status = string(part, 'status', 'pending'), reworks = num(part, 'reworks') ?? 0;
    // No check runs in a stopped room. Whether an agent is still at work there is not sent.
    const still = standsStill(room, plan, status, view.stopped === true && status === 'submitted');
    const [kind, word] = still ?? (plan?.kind === 'answer' ? answerWord(status, part.reopened === true) : undefined) ?? GUEST_PART[status] ?? GUEST_PART.pending!;
    return { id, n: i + 1, title: string(part, 'title'), detail: string(part, 'detail'), paths: list(part, 'paths'),
      after: afterParts(list(part, 'dependsOn').map((d) => raw.findIndex((p) => p.id === d) + 1).filter((n) => n > 0).sort((a, b) => a - b)),
      builderId: string(part, 'builderSeatId', string(part, 'ownerSeatId')), reviewerId: string(part, 'reviewerSeatId'), kind,
      label: !still && status === 'working' && plan?.kind !== 'answer' ? (reworks ? 'Reworking' : 'Building') : word, waiting: false, note: '', held: false,
      ...(typeof part.reviewSeatId === 'string' ? { stoodIn: part.reviewSeatId } : {}), ...(part.unreviewed === true ? { unreviewed: true } : {}),
      ...reviewed(plan, part), ...(left.parts[id] ? { skips: left.parts[id] } : {}) };
  });
  const now = guestState(room);
  return { state: away ? { ...now, kind: away[0], label: away[1], stageKind: 'idle' } : now, answer: plan ? plan.kind === 'answer' : false, team, names, mine: seats.filter(mine).map((s) => string(s, 'id')), ...(plan ? { plan } : {}),
    parts: away ? parts.map((part) => (part.kind === 'live' ? { ...part, kind: 'idle' } : part)) : parts,
    ...(result ? { result: { at: num(result, 'createdAt') ?? 0, branch: string(result, 'branch'), kind: string(result, 'kind'), tested: wasTested(result),
      leadId: string(plan ?? {}, 'createdBySeatId', string(seats.find((s) => s.role === 'host') ?? {}, 'id')),
      summary: string(result, 'text').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean), text: string(result, 'text'),
      checks: objects(result, 'checks').map((c) => ({ command: string(c, 'command'), passed: c.status === 'passed',
        time: num(c, 'durationMs') === undefined ? '' : `${Math.max(1, Math.round(num(c, 'durationMs')! / 1000))} s` })),
      ...(result.kind === 'debate' ? { debate: debateView(result, string(result, 'text'), string(seats.find((s) => s.role === 'host') ?? {}, 'id'),
        seats.filter((s) => s.role !== 'observer').map((s) => string(s, 'id')), (id) => names[id] ?? 'An agent') } : {}) } } : {}),
    skips: left.talk };
}

// The participant's standing consent for one room, given on his own computer: with it his agent takes the turns that room's
// owner asks without a click, inside the turns and the time he sets. The engine keeps it for an agent that Converoom starts.
export interface ConsentView { id: string; standing: boolean; turns: number; seconds: number; used: string; held: string }
export function consentView(c: RecordData): ConsentView | undefined {
  if (c.mode !== 'managed' || typeof c.localRoomId !== 'string' || c.status === 'revoked') return undefined;
  const turns = num(c, 'maxTurns') ?? 0, held = isRecord(c.consent) ? c.consent : undefined, owner = string(record(c.room), 'ownerId');
  const spent = (r: RecordData) => `${num(r, 'used') ?? 0} of ${plural(num(r, 'maxTurns') ?? 0, 'turn')} used`;
  return { id: string(c, 'id'), standing: c.standing === true, turns, seconds: Math.round((num(c, 'maxTurnMs') ?? 0) / 1000), used: spent(c),
    held: !held || held.status !== 'active' ? 'Not allowed to run'
      : [spent(held), `${seconds(num(held, 'maxTurnMs') ?? 0)} each`,
        ...(owner && !list(held, 'allowedSenderOwnerIds').includes(owner) ? ['the room\'s owner may not ask'] : [])].join(' · ') };
}
export const consentArgs = (id: string, standing: boolean, turns: number, seconds: number): RecordData => ({ connectionId: id, standing, maxTurns: turns, maxTurnMs: seconds * 1000 });

// The browser participant's page: every public message its events carry, oldest first, with who sent it.
export function publicMessages(state: Snapshot, roomId: string, me = ''): TalkEntry[] {
  const seats = new Map(state.seats.filter((s) => s.roomId === roomId).map((s) => [string(s, 'id'), string(s, 'name')]));
  const people = new Map(state.members.filter((m) => m.roomId === roomId).map((m) => [string(m, 'principalId', string(m, 'ownerId')), string(m, 'displayName')]));
  return roomEvents(state, roomId).filter((e) => e.type === 'message').map((e) => {
    const sender = string(data(e), 'senderId');
    return { seq: num(e, 'seq') ?? 0, seatId: seats.has(sender) ? sender : '', name: seats.get(sender) ?? (sender && sender === me ? 'You' : people.get(sender) ?? 'A person in the room'), round: 0,
      at: num(e, 'at') ?? 0, text: string(data(e), 'text') };
  });
}
