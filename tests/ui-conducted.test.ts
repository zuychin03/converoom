import { describe, expect, it } from 'vitest';
import { parseSnapshot } from '../apps/ui/src/api.js';
import {
  agentChoices, agentRows, allowedTools, awayWord, backLabel, budgetLine, canShare, clock, closeQuestion, conductedRooms, confirmQuestion, connectAbout, connectFailures, connectable, connectionViews, connectionsNeed,
  consentArgs, consentView, contextView, disconnectQuestion, earlierRooms, exportAuthor,
  guestNews, guestOf, guestState, guestView, openerOf, pendingContexts, peopleOf, publicMessages, removeQuestion, sharedAddress, sharedRoomOf, sharedRooms, skipLines, stageName, stagesOf, turnSpent,
  closedReason, lastBackup, requestPrompt, discussion, durationChoices, emptyDraft, limitsOf, listState, mergeDiffs, needsCount, openArgs,
  approvalGrants, holdText, limitsPolicy, partViews, partsMeta, planMeta, timerOffText, requestView, resultView, roomLimits, roomState, roomTeam, savedTeam, seatSummary, stageAbout, suggestedTeam, talkMeta, teamNote, teamOf,
  toolsMeta, unstopped, wokenChats, writing, leaveQuestion, reviewLine, skipQuestion,
} from '../apps/ui/src/conduct.js';

const NOW = 1_000_000;
const room = (over: Record<string, unknown> = {}) => ({ id: 'r1', flow: 2, title: 'Dark mode', goal: 'Add dark mode', lifecycle: 'active', phase: 'deliberation',
  hostSeatId: 's1', createdAt: 10, policy: { maxReworks: 2 }, ...over });
const seats = [
  { id: 's1', roomId: 'r1', name: 'Claude Code', product: 'claude', mode: 'managed', role: 'host', status: 'idle', principalId: 'p1', profile: { model: 'opus', effort: 'high' } },
  { id: 's2', roomId: 'r1', name: 'Codex', product: 'codex', mode: 'managed', role: 'member', status: 'idle', principalId: 'p2' },
  { id: 's3', roomId: 'r1', name: 'OpenCode', product: 'opencode', mode: 'managed', role: 'member', status: 'idle', principalId: 'p3' },
];
const plan = (over: Record<string, unknown> = {}) => ({ id: 'plan1', roomId: 'r1', version: 1, status: 'proposed', digest: 'd', kind: 'build', summary: 'Three parts.',
  createdBySeatId: 's1', checks: [{ executable: 'npm', args: ['test'], timeoutMs: 1000 }],
  parts: [
    { id: 'p1', title: 'Store', detail: 'A store.', ownerSeatId: 's2', reviewerSeatId: 's1', paths: ['src/theme/'], dependsOn: [] },
    { id: 'p2', title: 'Toggle', detail: 'A toggle.', ownerSeatId: 's3', reviewerSeatId: 's2', paths: ['app/settings/'], dependsOn: ['p1'] },
    { id: 'p3', title: 'Tests', detail: 'Tests.', ownerSeatId: 's2', reviewerSeatId: 's3', paths: ['tests/'], dependsOn: ['p1', 'p2'] },
  ], ...over });
const con = (stage: string, over: Record<string, unknown> = {}) => ({ id: 'r1', roomId: 'r1', stage, turnIds: [], planTries: 0, parts: {}, planId: 'plan1', ...over });
const ask = (over: Record<string, unknown> = {}) => ({ id: 'q1', roomId: 'r1', status: 'pending', action: 'vendor_tool', expiresAt: NOW + 60000, scopeDigest: 'x',
  summary: 'Native codex tool needs approval', scope: { turnId: 't1', product: 'codex', request: { toolCall: { kind: 'read', title: 'Read the colour tokens',
    locations: [{ path: 'C:\\Projects\\design-tokens\\colours.json' }] } } }, ...over });
const snap = (value: Record<string, unknown>) => parseSnapshot({ rooms: [room()], seats, ...value });
const state = (stage: string, parts: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
  snap({ conductors: [con(stage, { parts })], plans: [plan({ status: stage === 'approval' ? 'proposed' : 'approved' })], ...over });
const word = (s: ReturnType<typeof parseSnapshot>, r: Record<string, unknown> = room()) => listState(roomState(s, r, NOW));

describe('the last backup and why a room was closed', () => {
  it('gives the day, the time, the place and the command, and nothing before the first backup', () => {
    const at = new Date(2026, 11, 24, 15, 3).getTime();
    expect(lastBackup(snap({ about: { version: '0.8.0' } }))).toBeUndefined();
    expect(lastBackup(snap({ about: { backup: { path: 'E:\\one', at, restore: 'converoom restore' } } }))).toEqual({ path: 'E:\\one', restore: 'converoom restore',
      when: expect.stringMatching(/^24\/12\/2026, 0?3:03\s?pm$/i) });
  });
  it('gives the reason of the event that closed the room, and only for a closed room', () => {
    const closing = (lifecycle: string, reason?: string, seq = 2) => ({ roomId: 'r1', seq, type: 'room.lifecycle', actorId: 'runtime', at: 1, data: { lifecycle, previous: 'active', ...(reason ? { reason } : {}) } });
    const why = (lifecycle: string, events: unknown[]) => closedReason(snap({ events }), room({ lifecycle }));
    expect(why('cancelled', [closing('paused', 'Lunch', 1), closing('cancelled', 'Restored from a backup')])).toBe('Restored from a backup');
    expect(why('cancelled', [{ ...closing('cancelled', 'Another room'), roomId: 'r2' }])).toBe('');
    expect(why('completed', [closing('paused', 'Lunch', 1), closing('completed')])).toBe('');
    expect(why('paused', [closing('paused', 'Lunch')])).toBe('');
  });
});
describe('the state of a conducted room', () => {
  it('names one state for each stage and marks the stage strip', () => {
    const at = (stage: string, parts: Record<string, unknown> = {}) => roomState(state(stage, parts), room(), NOW);
    expect(['start', 'discuss1', 'discuss2', 'plan', 'summary', 'done'].map((stage) => [at(stage).label, at(stage).kind, at(stage).stage])).toEqual([
      ['Discussing', 'live', 0], ['Discussing', 'live', 0], ['Discussing', 'live', 0], ['Planning', 'live', 1], ['Finishing', 'live', 5], ['Ready to review', 'ok', 6]]);
    expect(at('approval')).toMatchObject({ label: 'Needs you', kind: 'needs', stage: 2, stageKind: 'needs', running: false, needs: true });
    expect(at('work', { p1: { status: 'working' }, p2: { status: 'pending' } })).toMatchObject({ label: 'Building', stage: 3, running: true, needs: false });
    expect(at('work', { p1: { status: 'accepted' }, p2: { status: 'reviewing' }, p3: { status: 'submitted' } })).toMatchObject({ label: 'Checking', stage: 4 });
    expect(at('work', { p1: { status: 'accepted' }, p2: { status: 'waiting' } })).toMatchObject({ label: 'Needs you', kind: 'needs', stage: 3, running: true });
    expect(at('done')).toMatchObject({ running: false, ended: false });
  });
  it('reads Needs you when a step stopped, Paused when the owner paused it and Closed when it ended', () => {
    const blocked = snap({ conductors: [con('plan', { blocked: { reason: 'The lead ended two turns without submitting a plan.', at: 1 } })] });
    expect(roomState(blocked, room(), NOW)).toMatchObject({ label: 'Needs you', stage: 1, running: false });
    for (const lifecycle of ['paused', 'pausing'])
      expect(roomState(state('work', { p1: { status: 'working' } }), room({ lifecycle }), NOW)).toMatchObject({ label: 'Paused', kind: 'paused', stageKind: 'paused', running: false, needs: false });
    for (const lifecycle of ['completed', 'cancelled', 'archived'])
{
      expect(roomState(state('done'), room({ lifecycle }), NOW)).toMatchObject({ label: 'Closed', kind: 'closed', stageKind: 'idle', ended: true, requests: 0 });
      expect(roomState(state('work', { p1: { status: 'waiting', turnId: 't1' } }, { permissions: [ask()] }), room({ lifecycle }), NOW))
        .toMatchObject({ label: 'Closed', stage: 3, stageKind: 'idle', requests: 0, needs: false });
    }
  });
  it('adds pending requests to a working room in the needs colour, and leaves out expired ones', () => {
    const working = { p1: { status: 'working', turnId: 't1' } };
    expect(word(state('work', working, { permissions: [ask()] }))).toEqual({ kind: 'needs', label: 'Building · 1 request' });
    expect(word(state('work', working, { permissions: [ask(), ask({ id: 'q2' })] }))).toEqual({ kind: 'needs', label: 'Building · 2 requests' });
    expect(word(state('work', working, { permissions: [ask({ expiresAt: NOW - 1 }), ask({ id: 'q3', roomId: 'other' })] }))).toEqual({ kind: 'live', label: 'Building' });
    // A room that needs the owner, or that they paused, counts them as well. A closed room has none.
    expect(word(state('approval', {}, { permissions: [ask()] }))).toEqual({ kind: 'needs', label: 'Needs you · 1 request' });
    expect(word(state('work', working, { permissions: [ask()] }), room({ lifecycle: 'paused' }))).toEqual({ kind: 'needs', label: 'Paused · 1 request' });
    expect(roomState(state('discuss1', {}, { permissions: [ask()] }), room(), NOW)).toMatchObject({ label: 'Discussing', requests: 1, needs: true });
  });
  it('counts a person who waits to be let in as a request, also in a room that is paused or done', () => {
    const working = { p1: { status: 'working', turnId: 't1' } };
    const members = (over: Record<string, unknown> = {}) => [{ id: 'm1', roomId: 'r1', ownerId: 'mira', status: 'pending', pendingExpiresAt: NOW + 1, ...over }];
    expect(word(state('work', working, { members: members() }))).toEqual({ kind: 'needs', label: 'Building · 1 request' });
    expect(word(state('work', working, { members: members(), permissions: [ask()] }))).toEqual({ kind: 'needs', label: 'Building · 2 requests' });
    expect(word(state('work', working, { members: members() }), room({ lifecycle: 'paused' }))).toEqual({ kind: 'needs', label: 'Paused · 1 request' });
    expect(word(state('done', {}, { members: members() }))).toEqual({ kind: 'needs', label: 'Ready to review · 1 request' });
    expect(word(state('approval', {}, { members: members() }))).toEqual({ kind: 'needs', label: 'Needs you · 1 request' });
    // Nobody joins a closed room.
    expect(roomState(state('work', working, { members: members() }), room({ lifecycle: 'completed' }), NOW)).toMatchObject({ label: 'Closed', requests: 0, needs: false });
    for (const over of [{ pendingExpiresAt: NOW }, { status: 'active' }, { roomId: 'other' }]) expect(word(state('work', working, { members: members(over) }))).toEqual({ kind: 'live', label: 'Building' });
  });
  it('counts an agent whose stop waits for the owner, also in a closed room, and a step that waits in a paused one', () => {
    const turn = (over: Record<string, unknown>) => ({ id: 't9', roomId: 'r1', seatId: 's2', status: 'uncertain', ...over });
    const at = (turns: unknown[], stage = 'discuss1', parts = {}, lifecycle = 'active', over = {}) => word(state(stage, parts, { turns, ...over }), room({ lifecycle })).label;
    expect(['alive', 'unknown', 'checking', undefined].map((stopState) => at([turn({ stopState })]))).toEqual(['Discussing · 1 request', 'Discussing · 1 request', 'Discussing', 'Discussing']);
    const slow = [turn({ status: 'cancelling' })];
    expect([at(slow), at(slow, 'discuss1', {}, 'active', { seats: seats.map((s) => (s.id === 's2' ? { ...s, status: 'degraded' } : s)) })]).toEqual(['Discussing', 'Discussing · 1 request']);
    // A part that waits for its agent's stop is one thing, not two. In a paused room, which reads Paused, it is the request.
    const waits = { p1: { status: 'waiting', turnId: 't9' } }, unknown = [turn({ stopState: 'unknown' })];
    expect([at(unknown, 'work', waits), at(unknown, 'work', waits, 'paused'), at([], 'work', waits, 'paused')]).toEqual(['Needs you', 'Paused · 1 request', 'Paused · 1 request']);
    // The part is done and its agent is not: also once the room was closed, where nothing else waits.
    const left = { p1: { status: 'unresolved', turnId: 't9' } };
    expect([at(unknown, 'done', left), at(unknown, 'work', waits, 'cancelled'), at([], 'work', waits, 'cancelled')]).toEqual(['Ready to review · 1 request', 'Closed · 1 request', 'Closed']);
  });
  it('falls back to the room phase for a room whose conductor is not in the snapshot', () => {
    const phases = ['deliberation', 'decision_proposed', 'owner_review', 'execution', 'verification', 'handoff'];
    expect(phases.map((phase) => word(snap({}), room({ phase, repoId: 'repo1' })).label)).toEqual(['Discussing', 'Planning', 'Needs you', 'Building', 'Checking', 'Ready to review']);
    // With no repository and no plan to read, such a room ends with a written answer: its parts are written, then the lead writes the answer.
    expect(phases.map((phase) => word(snap({}), room({ phase })).label)).toEqual(['Discussing', 'Planning', 'Needs you', 'Writing', 'Writing the answer', 'Ready to review']);
    expect(roomState(snap({}), room({ phase: 'handoff' }), NOW)).toMatchObject({ stage: 5, count: 5 });
  });
  it('lists only conducted rooms, newest first, and counts the others that need the owner', () => {
    const rooms = [room(), room({ id: 'r2', createdAt: 30, phase: 'owner_review' }), room({ id: 'old', flow: undefined, createdAt: 40 }),
      room({ id: 'r3', createdAt: 20, phase: 'execution' }), room({ id: 'r4', createdAt: 5, phase: 'owner_review', lifecycle: 'completed' })];
    const s = parseSnapshot({ rooms, permissions: [ask({ roomId: 'r3' })] });
    expect(conductedRooms(s).map((r) => r.id)).toEqual(['r2', 'r3', 'r1', 'r4']);
    expect([needsCount(s, NOW), needsCount(s, NOW, 'r2'), needsCount(s, NOW, 'r1')]).toEqual([2, 1, 2]);
    expect([backLabel(0, true), backLabel(1, true), backLabel(2, true), backLabel(1, false), backLabel(2, false)]).toEqual([
      'All rooms', 'All rooms. 1 other room needs you', 'All rooms. 2 other rooms need you', 'All rooms. 1 room needs you', 'All rooms. 2 rooms need you']);
    expect([backLabel(0, false, 1), backLabel(1, true, 2)]).toEqual(['All rooms. 1 request from other people\'s rooms needs you',
      'All rooms. 1 other room needs you. 2 requests from other people\'s rooms need you']);
  });
  it('asks before closing in words that fit the stage', () => {
    const q = (stage: string, parts = {}, p = plan(), result?: Record<string, unknown>) => closeQuestion(roomState(state(stage, parts), room(), NOW), p, result);
    expect(q('discuss1')).toBe('Stop the agents and close this room? No plan will be made.');
    expect(q('approval')).toBe('Close this room? Nothing has been built.');
    expect(q('approval', {}, plan({ kind: 'answer' }))).toBe('Close this room? No answer will be written.');
    expect(q('work', { p1: { status: 'working' } })).toBe('Stop the agents and close this room? No branch will be made.');
    expect(q('work', { p1: { status: 'working' } }, plan({ kind: 'answer' }))).toBe('Stop the agents and close this room? No answer will be written.');
    expect(q('done', {}, plan(), { branch: 'converoom/x' })).toBe('Close this room? The branch stays in your project.');
    expect(q('done', {}, plan({ kind: 'answer' }), {})).toBe('Close this room?');
    // Changes asked for after a result are not made. The question says so, and that the last result stays.
    const again = (stage: string, kind: string, result: Record<string, unknown>) =>
      closeQuestion(roomState(state(stage, {}, { plans: [plan({ kind, status: 'approved' })] }), room(), NOW), plan({ kind }), result);
    expect(again('work', 'build', { branch: 'converoom/x' })).toBe('Stop the agents and close this room? No new branch will be made. The branch converoom/x stays in your project.');
    expect(again('plan', 'build', {})).toBe('Stop the agents and close this room? No new branch will be made. The last result stays in this room.');
    expect(again('work', 'answer', {})).toBe('Stop the agents and close this room? No new answer will be written. The last result stays in this room.');
  });
  it('writes a timer as minutes and seconds, with hours once there are any', () => {
    expect([clock(-5), clock(999), clock(72000), clock(761000), clock(3600000), clock(3725000)]).toEqual(['00:00', '00:00', '01:12', '12:41', '1:00:00', '1:02:05']);
  });
  it('skips the first stage of a room with no discussion and says how many rounds a room has; an older room has two', () => {
    const at = (stage: string, over: Record<string, unknown>) => roomState(state(stage), room(over), NOW);
    expect([at('start', { discussionRounds: 0 }), at('plan', { discussionRounds: 0 })].map((s) => [s.stage, s.label, s.rounds])).toEqual([[1, 'Planning', 0], [1, 'Planning', 0]]);
    expect([at('discuss1', { discussionRounds: 1 }), at('discuss1', {}), at('discuss1', { discussionRounds: 2 })].map((s) => [s.stage, s.label, s.rounds]))
      .toEqual([[0, 'Discussing', 1], [0, 'Discussing', 2], [0, 'Discussing', 2]]);
    expect(at('discuss1', { resultType: 'debate', discussionRounds: 0 }).rounds).toBe(2);
    expect([stageAbout(0, 'build', false, 0), stageAbout(1, 'answer', false, 0), stageAbout(0, 'build', false, 1), stageAbout(1, 'build', false, 1), stageAbout(0, 'build')])
      .toEqual(['Skipped: this room was started with no discussion.', 'The lead writes the plan on its own.', 'Every agent writes its view once.',
        'The lead turns the discussion into a plan.', 'Every agent writes its view, then answers the others once.']);
    expect(stageAbout(0, 'debate', false, 0)).toBe('Every agent writes its own view first.');
    expect(emptyDraft(null).rounds).toBe(2);
  });
  it('says what the last three stages do in a room with no project folder', () => {
    expect(stageAbout(5, false)).toBe('The accepted work arrives as one new local branch.');
    expect([stageAbout(2, true), stageAbout(4, true)]).toEqual(['The work starts when you approve the plan, or when an auto-approval timer you set runs out.',
      'The lead reads every part, may send one back once to fill a gap, and writes the answer.']);
    expect([stageName(3, false, 'answer'), stageName(4, false, 'answer'), stagesOf('answer').length]).toEqual(['Write', 'Answer', 5]);
  });
});

describe('the room page', () => {
  it('marks who works and who waits in the team, and says each seat\'s model in its tip', () => {
    const s = state('work', { p1: { status: 'working', turnId: 't1' }, p2: { status: 'waiting' } },
      { turns: [{ id: 't1', roomId: 'r1', seatId: 's2', status: 'running', startedAt: NOW - 5000 }] });
    expect(teamOf(s, room(), NOW)).toEqual([
      { id: 's1', name: 'Claude Code', lead: true, about: 'Model opus, effort high. Leads: writes the plan and the result summary.' },
      { id: 's2', name: 'Codex', lead: false, about: 'Default model and effort.', mark: 'live' },
      { id: 's3', name: 'OpenCode', lead: false, about: 'Default model and effort.', mark: 'needs' }]);
    const asking = state('work', { p1: { status: 'working', turnId: 't1' } }, { turns: [{ id: 't1', roomId: 'r1', seatId: 's2', status: 'running' }], permissions: [ask()] });
    expect(teamOf(asking, room(), NOW)[1]).toMatchObject({ mark: 'needs' });
    // An agent waits for the owner while its stop does. One that is queued in a paused room is not at work.
    const marks = (turn: Record<string, unknown>, lifecycle = 'active') => teamOf(state('discuss1', {}, { turns: [{ id: 't1', roomId: 'r1', seatId: 's2', ...turn }] }), room({ lifecycle }), NOW)[1]!.mark;
    expect([marks({ status: 'uncertain', stopState: 'unknown' }), marks({ status: 'queued' }), marks({ status: 'queued' }, 'paused'), marks({ status: 'running' }, 'paused')]).toEqual(['needs', 'live', undefined, 'live']);
    // The lead writes what the room delivers.
    expect(['build', 'answer', 'debate'].map((resultType) => teamOf(state('discuss1'), room({ resultType }), NOW)[0]!.about.replace('Model opus, effort high. ', '')))
      .toEqual(['Leads: writes the plan and the result summary.', 'Leads: writes the plan and the answer.', 'Leads: writes the summary.']);
    expect(writing(s, 'r1')).toEqual([{ id: 't1', label: 'Codex is writing', since: NOW - 5000 }]);
  });
  it('reads the discussion as the agents\' messages of both rounds, up to the plan', () => {
    const event = (seq: number, type: string, data: Record<string, unknown>) => ({ id: 'e' + seq, roomId: 'r1', seq, type, at: seq * 1000, data });
    const events = [event(1, 'message', { senderId: 's1', text: 'Before the discussion' }), event(2, 'discussion.round', { round: 1 }),
      event(3, 'message', { senderId: 's1', text: 'My view' }), event(4, 'message', { senderId: 's2', text: 'Mine' }), event(5, 'directive.issued', { text: 'Owner' }),
      event(6, 'discussion.round', { round: 2 }), event(7, 'message', { senderId: 's3', text: 'I agree' }), event(8, 'message', { senderId: 'owner', text: 'Not a seat' }),
      event(9, 'room.phase', { phase: 'decision_proposed' }), event(10, 'message', { senderId: 's1', text: 'The plan is submitted' })];
    const talk = discussion(snap({ events }), 'r1');
    expect(talk.entries.map((e) => [e.seq, e.name, e.round, e.text])).toEqual([[3, 'Claude Code', 1, 'My view'], [4, 'Codex', 1, 'Mine'], [7, 'OpenCode', 2, 'I agree']]);
    expect(talkMeta(talk)).toBe('3 messages · 2 rounds');
    expect(discussion(snap({ events: events.slice(0, 3) }), 'r1')).toMatchObject({ rounds: 1, entries: [{ seq: 3 }] });
    expect(discussion(snap({}), 'r1')).toEqual({ entries: [], rounds: 0 });
    // Under it, each agent at work or about to be. A paused room starts no turn that waits, so there only the one at work is named.
    const turns = [{ id: 't1', roomId: 'r1', seatId: 's1', status: 'running', startedAt: 5 }, { id: 't2', roomId: 'r1', seatId: 's2', status: 'queued' }];
    const named = (lifecycle: string) => writing(snap({ rooms: [room({ lifecycle })], turns }), 'r1').map((t) => t.label);
    expect([named('active'), named('pausing'), named('paused')]).toEqual([['Claude Code is writing', 'Codex is starting'], ['Claude Code is writing'], ['Claude Code is writing']]);
  });
  it('says beside each message and on each part how long its turn ran and the tokens its vendor reported, and estimates nothing', () => {
    const event = (seq: number, type: string, data: Record<string, unknown>) => ({ id: 'e' + seq, roomId: 'r1', seq, type, at: seq * 1000, data });
    const events = [event(2, 'discussion.round', { round: 1 }), event(3, 'message', { senderId: 's1', text: 'My view' }), event(4, 'message', { senderId: 's2', text: 'Mine' }),
      event(5, 'message', { senderId: 's3', text: 'Late' })];
    const turns = [
      // Claude Code reports no total, so the line adds up the counts it did report.
      { id: 't1', roomId: 'r1', seatId: 's1', status: 'completed', startedAt: NOW - 72000, completedAt: NOW, responseEventId: 'e3',
        usage: { input: 9, output: 612, cacheRead: 41210, cacheWrite: 5234 } },
      // Codex reports its own total, which is shown as it is.
      { id: 't2', roomId: 'r1', seatId: 's2', status: 'completed', startedAt: NOW - 9400, completedAt: NOW, responseEventId: 'e4', usage: { input: 25000, cacheRead: 20000, output: 900, total: 25900 } },
      // A vendor that reported nothing: the time alone.
      { id: 't3', roomId: 'r1', seatId: 's3', status: 'completed', startedAt: NOW - 200, completedAt: NOW, responseEventId: 'e5' }];
    expect(discussion(snap({ events, turns }), 'r1').entries.map((e) => e.spent)).toEqual(['1 min · 47,065 tokens', '9 s · 25,900 tokens', '1 s']);
    expect([turnSpent(undefined), turnSpent({ status: 'failed', usage: { thought: 40 } }), turnSpent({ status: 'failed', usage: { output: 12 } })]).toEqual(['', '', '12 tokens']);
    // A part shows its builder's last turn once that turn has ended, and nothing while it runs.
    const parts = { p1: { status: 'accepted', reworks: 0, turnId: 't1', seatId: 's1' }, p2: { status: 'working', reworks: 0, turnId: 't4', seatId: 's2' } };
    const s = state('work', parts, { turns: [turns[0], { id: 't4', roomId: 'r1', seatId: 's2', status: 'running', startedAt: NOW - 5000, usage: { total: 3 } }] });
    expect(partViews(s, room(), s.plans[0]!, s.conductors[0], NOW).map((p) => p.spent)).toEqual(['1 min · 47,065 tokens', undefined, undefined]);
  });
  it('gives each part one state, its order and the review it is reworking', () => {
    const parts = { p1: { status: 'accepted', reworks: 0 }, p2: { status: 'working', reworks: 1, turnId: 't2', seatId: 's1' }, p3: { status: 'pending', reworks: 0 } };
    const s = state('work', parts, { turns: [{ id: 't2', roomId: 'r1', seatId: 's1', status: 'running', startedAt: NOW - 9000 }],
      manifests: [{ id: 'm1', roomId: 'r1', taskId: 'v1-p2' }, { id: 'm0', roomId: 'r1', taskId: 'v1-p1' }],
      reviews: [{ manifestId: 'm1', verdict: 'reject', reason: 'Raise the contrast.', reviewerId: 'p2', createdAt: 5 }, { manifestId: 'm0', verdict: 'accept', reason: 'Fine', reviewerId: 'p1', createdAt: 4 }] });
    const views = partViews(s, room(), s.plans[0]!, s.conductors[0], NOW);
    expect(views.map((v) => [v.n, v.label, v.kind, v.after])).toEqual([[1, 'Accepted', 'ok', ''], [2, 'Reworking', 'live', 'After part 1'], [3, 'Waiting its turn', 'idle', 'After parts 1 and 2']]);
    expect(views[1]).toMatchObject({ builderId: 's1', reviewerId: 's2', since: NOW - 9000, waiting: false, review: { seatId: 's2', line: 'Review 1 · rework 1 of 2', text: 'Raise the contrast.' } });
    expect(views[0]!.review).toBeUndefined();
    expect([partsMeta(views, false), planMeta(s.plans[0]!)]).toEqual(['1 of 3 accepted', 'Version 1 · 3 parts']);
    // R40: while the room pauses or is paused, a part under way reads Paused with no clock; the others keep their words.
    for (const lifecycle of ['pausing', 'paused'])
      expect(partViews(s, room({ lifecycle }), s.plans[0]!, s.conductors[0], NOW).map((v) => [v.label, v.kind, v.since]))
        .toEqual([['Accepted', 'ok', undefined], ['Paused', 'paused', undefined], ['Waiting its turn', 'idle', undefined]]);
    const steps = state('work', { p1: { status: 'submitted' }, p2: { status: 'reviewing' }, p3: { status: 'working' } });
    expect(partViews(steps, room({ lifecycle: 'paused' }), steps.plans[0]!, steps.conductors[0], NOW).map((v) => v.label)).toEqual(['Paused', 'Paused', 'Paused']);
    // A stopped room takes no further step, so a part whose turn has ended reads Stopped. An agent still at work is shown at work.
    const cutOff = { p1: { status: 'submitted', turnId: 't1' }, p2: { status: 'reviewing', turnId: 't2', reviewTurnId: 't3' }, p3: { status: 'working', turnId: 't4' } };
    const rows = (review: string, build: string, lifecycle = 'active', stopState?: string) => {
      const s = state('work', cutOff, { conductors: [con('work', { parts: cutOff, blocked: { reason: 'A step failed.', at: 1 } })],
        turns: ['completed', 'completed', review, build].map((status, i) => ({ id: 't' + (i + 1), roomId: 'r1', seatId: 's1', status, startedAt: NOW - 1000,
          ...(status === 'uncertain' && stopState ? { stopState } : {}) })) });
      return partViews(s, room({ lifecycle }), s.plans[0]!, s.conductors[0], NOW).map((v) => [v.label, v.kind]);
    };
    expect(rows('completed', 'completed')).toEqual([['Stopped', 'closed'], ['Stopped', 'closed'], ['Stopped', 'closed']]);
    expect(rows('running', 'running')).toEqual([['Stopped', 'closed'], ['In review', 'live'], ['Building', 'live']]);
    expect(rows('completed', 'completed', 'paused')).toEqual([['Paused', 'paused'], ['Paused', 'paused'], ['Paused', 'paused']]);
    // An agent whose stop is not confirmed may still be at work, so its part says that. While Converoom finds out, nothing is asked of the owner.
    for (const lifecycle of ['active', 'paused']) for (const [stopState, kind] of [['alive', 'needs'], ['unknown', 'needs'], ['checking', 'idle']])
      expect(rows('uncertain', 'uncertain', lifecycle, stopState).slice(1), lifecycle + ' ' + stopState).toEqual([['Stop not confirmed', kind], ['Stop not confirmed', kind]]);
    expect(rows('uncertain', 'uncertain').slice(1)).toEqual([['Stopped', 'closed'], ['Stopped', 'closed']]);
    // A closed room goes no further. A part whose agent is still ending its turn says so until it has.
    expect(rows('completed', 'completed', 'completed')).toEqual([['Stopped', 'closed'], ['Stopped', 'closed'], ['Stopped', 'closed']]);
    expect(rows('cancelling', 'running', 'cancelled')).toEqual([['Stopped', 'closed'], ['Stopping', 'live'], ['Stopping', 'live']]);
    const shut = state('work', { p1: { status: 'accepted' }, p2: { status: 'waiting', turnId: 't1' }, p3: { status: 'pending' } }, { permissions: [ask()] });
    const atRest = partViews(shut, room({ lifecycle: 'completed' }), shut.plans[0]!, shut.conductors[0], NOW);
    expect(atRest.map((v) => [v.label, v.kind])).toEqual([['Accepted', 'ok'], ['Stopped', 'closed'], ['Not started', 'idle']]);
    expect(partsMeta(atRest, false)).toBe('1 of 3 accepted');
    // After a request for changes the room holds nothing about the last plan's parts. They are left out, not shown as not started.
    const again = state('plan', {}, { plans: [plan({ status: 'approved' })] });
    for (const lifecycle of ['active', 'cancelled']) expect(partViews(again, room({ lifecycle }), again.plans[0]!, again.conductors[0], NOW)).toEqual([]);
    expect(partViews(again, room({ lifecycle: 'cancelled' }), plan({ status: 'proposed' }), again.conductors[0], NOW).map((v) => v.label)).toEqual(['Not started', 'Not started', 'Not started']);
    // R41: the owner may stop a review under way, once, and not while the room is paused; a part whose review was stopped says so.
    const reviewing = state('work', { p1: { status: 'reviewing', reworks: 0, reviewTurnId: 't9' }, p2: { status: 'accepted', reworks: 0, review: 'none', unreviewed: true, reviewSkipped: true } },
      { turns: [{ id: 't9', roomId: 'r1', seatId: 's2', status: 'running', startedAt: NOW - 1000 }] });
    const [under, skipped] = partViews(reviewing, room(), reviewing.plans[0]!, reviewing.conductors[0], NOW);
    expect([under!.label, under!.skipReview, under!.reviewSkipped, skipped!.skipReview, skipped!.reviewSkipped, skipped!.reviewKind]).toEqual(['In review', 's2', undefined, undefined, true, 'none']);
    expect(partViews(reviewing, room({ lifecycle: 'paused' }), reviewing.plans[0]!, reviewing.conductors[0], NOW)[0]!.skipReview).toBeUndefined();
    expect([skipQuestion('Claude Code', 2), reviewLine(skipped!)]).toEqual(['Stop Claude Code\'s review of part 2? It will not be asked again, so the part counts as Not reviewed, ' +
      'and the room asks you before it makes the branch.', 'You stopped its review, so it was accepted on its checks alone.']);
    // A written answer part is done, so only the one still being written stands still.
    expect(partViews(steps, room({ lifecycle: 'paused' }), { ...steps.plans[0]!, kind: 'answer' }, steps.conductors[0], NOW).map((v) => v.label)).toEqual(['Written', 'Written', 'Paused']);
    // A part whose rewrite failed keeps its first version, so it stays written while that agent's stop is not confirmed.
    const rewrite = state('work', { p1: { status: 'submitted', reopened: true, turnId: 't1' }, p2: { status: 'working', turnId: 't1' }, p3: { status: 'pending' } },
      { turns: [{ id: 't1', roomId: 'r1', seatId: 's1', status: 'uncertain', stopState: 'alive' }] });
    expect(partViews(rewrite, room({ lifecycle: 'paused' }), { ...rewrite.plans[0]!, kind: 'answer' }, rewrite.conductors[0], NOW).map((v) => v.label)).toEqual(['Written', 'Stop not confirmed', 'Waiting its turn']);
    const ended = state('done', { p1: { status: 'accepted' }, p2: { status: 'unresolved', note: 'Left.' }, p3: { status: 'accepted' } });
    expect(partsMeta(partViews(ended, room(), ended.plans[0]!, ended.conductors[0], NOW), true)).toBe('2 accepted · 1 left out');
  });
  it('says on the plan card what approving allows, and why the room\'s timer did not start', () => {
    expect(approvalGrants(plan())).toBe('Approving starts the builders. Each works in its own copy of the project, where any command it starts runs without asking you; ' +
      'anything outside its copy still asks. The checks run on this computer. Your folder stays as it is, and the result is a new branch.');
    expect(approvalGrants(plan({ kind: 'answer' }))).toBe('Approving starts the agents\' turns for the parts. A command an agent starts in its own folder runs without asking you; ' +
      'anything outside it still asks.');
    expect(timerOffText(plan())).toBe('');
    expect(timerOffText(plan({ unapprovedChecks: ['npm test'] }))).toBe('The timer is off for this plan, because you have not approved npm test for this folder before. ' +
      'Approve this plan yourself, and later plans with the same checks can approve themselves.');
    expect(timerOffText(plan({ unapprovedChecks: ['npm ci', 'npm run lint', 'npm test'] }))).toContain('you have not approved npm ci, npm run lint and npm test for this folder before.');
  });
  it('reads Needs you while a result waits because a part was not reviewed, and names how each part was reviewed', () => {
    const parts = { p1: { status: 'accepted', unreviewed: true, review: 'none' }, p2: { status: 'accepted', review: 'account' }, p3: { status: 'accepted', reviewSeatId: 's3' } };
    const s = snap({ conductors: [con('work', { parts, hold: { parts: ['p1'], at: 1 } })], plans: [plan({ status: 'approved' })] });
    expect(roomState(s, room(), NOW)).toMatchObject({ label: 'Needs you', kind: 'needs', stage: 4, running: false, needs: true });
    const views = partViews(s, room(), s.plans[0]!, s.conductors[0], NOW);
    expect(views.map((v) => v.reviewKind)).toEqual(['none', 'account', 'stand-in']);
    expect([partsMeta(views, false), partsMeta(views, true)]).toEqual(['3 of 3 accepted · 1 not reviewed', '3 accepted · 1 not reviewed']);
    expect(holdText(views)).toBe('The combined checks passed, but no agent reviewed part 1 (Store). Export anyway makes the branch as it is, and the room\'s record says you chose it. ' +
      'Request changes sends the room back to the lead for a new plan, which must do the unreviewed parts again.');
    expect(holdText(views.map((v) => ({ ...v, reviewKind: 'none' as const })))).toContain('no agent reviewed part 1 (Store), part 2 (Toggle) and part 3 (Tests).');
    expect(views.map(reviewLine)).toEqual(['No agent reviewed this part. It was accepted on its checks alone.',
      'Its reviewer belongs to another person, so it judged the builder\'s account of the change, not the change itself.', '']);
    // A plan with no checks: nothing says that any passed.
    const bare = snap({ conductors: [con('work', { parts: { ...parts, p2: { ...parts.p1, reviewSkipped: true } }, hold: { parts: ['p1', 'p2'], at: 1 } })], plans: [plan({ status: 'approved', checks: [] })] });
    const untested = partViews(bare, room(), bare.plans[0]!, bare.conductors[0], NOW);
    expect(holdText(untested)).toBe('The plan has no checks, so the result is not tested, and no agent reviewed part 1 (Store) and part 2 (Toggle). ' +
      'Export anyway makes the branch as it is, and the room\'s record says you chose it. ' +
      'Request changes sends the room back to the lead for a new plan, which must do the unreviewed parts again.');
    expect(untested.map(reviewLine)).toEqual(['No agent reviewed this part, and the plan has no checks, so it is not tested.',
      'You stopped its review, and the plan has no checks, so the part is not tested.', '']);
    // A part accepted before 0.6.0 reads from what was recorded then. An answer room's parts carry no review kind.
    const old = state('done', { p1: { status: 'accepted', unreviewed: true }, p2: { status: 'accepted' }, p3: { status: 'unresolved' } });
    expect(partViews(old, room(), old.plans[0]!, old.conductors[0], NOW).map((v) => v.reviewKind)).toEqual(['none', 'diff', undefined]);
    const written = state('done', { p1: { status: 'accepted', unreviewed: true } }, { plans: [plan({ kind: 'answer', status: 'approved' })] });
    expect(partViews(written, room(), written.plans[0]!, written.conductors[0], NOW)[0]).not.toHaveProperty('reviewKind');
  });
  it('shows a part as needing the owner when it stopped or when a request of its turn waits', () => {
    const stopped = state('work', { p1: { status: 'waiting', note: 'Its turn was cancelled.' } });
    expect(partViews(stopped, room(), stopped.plans[0]!, stopped.conductors[0], NOW)[0]).toMatchObject({ label: 'Needs you', kind: 'needs', waiting: true, note: 'Its turn was cancelled.' });
    const asking = state('work', { p1: { status: 'working', turnId: 't1' } }, { permissions: [ask()] });
    expect(partViews(asking, room(), asking.plans[0]!, asking.conductors[0], NOW)[0]).toMatchObject({ label: 'Needs you', kind: 'needs', waiting: false });
    const written = state('work', { p1: { status: 'working' } }, { plans: [plan({ kind: 'answer', status: 'approved' })] });
    expect(partViews(written, room(), written.plans[0]!, written.conductors[0], NOW)[0]!.label).toBe('Writing');
  });
  it('shows a request with its exact path or command and only the reason it carries', () => {
    const parts = { p1: { status: 'working', turnId: 't1' } }, turns = [{ id: 't1', roomId: 'r1', seatId: 's2', status: 'running' }];
    const view = (p: Record<string, unknown>, r = room({ projectDir: 'C:\\Projects\\gallery' })) => {
      const s = state('work', parts, { turns, permissions: [p] });
      return requestView(s, r, p, partViews(s, r, s.plans[0]!, s.conductors[0], NOW), s.conductors[0]);
    };
    expect(view(ask())).toEqual({ id: 'q1', title: 'Codex asks to read outside the project', scope: 'C:\\Projects\\design-tokens\\colours.json', why: 'Read the colour tokens',
      from: 'Codex, for part 1: Store', until: NOW + 60000, after: 'part 1 continues without this file.' });
    // A request never waits past the end of its turn, so where that comes first, the card says it.
    expect(view(ask({ endsWithTurn: true })).after).toBe('part 1 reaches its turn limit.');
    const inside = ask({ scope: { turnId: 't1', product: 'codex', request: { toolCall: { kind: 'edit', locations: [{ path: 'c:/projects/gallery/src/a.ts' }, { path: 'C:\\Projects\\gallery\\b.ts' }] } } } });
    expect(view(inside)).toMatchObject({ title: 'Codex asks to change files', scope: 'c:/projects/gallery/src/a.ts\nC:\\Projects\\gallery\\b.ts', why: '', after: 'part 1 continues without these files.' });
    expect(view(ask(), room())).toMatchObject({ title: 'Codex asks to read' });
    const command = ask({ scope: { turnId: 't9', product: 'codex', request: { method: 'item/commandExecution/requestApproval', command: ['git', 'push'], cwd: 'C:\\x' } } });
    expect(view(command)).toMatchObject({ title: 'An agent asks to run a command', scope: 'git push', why: '', from: '', after: 'An agent continues without it.' });
    const tool = ask({ scope: { turnId: 't1', product: 'codex', request: { toolCall: { kind: 'other', name: 'mcp_mail_send', title: 'Send the release notes' } } } });
    expect(view(tool)).toMatchObject({ title: 'Codex asks to use mcp_mail_send', scope: 'mcp_mail_send', why: 'Send the release notes' });
    // A chat's request to be woken names its seat and session; the sentence it carries is its reason.
    const attach = ask({ action: 'seat_attach', summary: 'Let Converoom wake the session', scope: { seatId: 's2', bridge: 'claude', sessionId: 'sess-1' } });
    expect(view(attach)).toEqual({ id: 'q1', title: 'Codex asks to be woken', scope: 'Claude Code session sess-1', why: 'Let Converoom wake the session', from: '',
      until: NOW + 60000, after: 'the request ends.' });
    const pin = ask({ action: 'context_pin', summary: 'Pin the storage decision', scope: { text: 'Keep migrations reversible' } });
    expect(view(pin)).toMatchObject({ title: 'Pin the storage decision', why: '' });
    expect(view(pin).scope).toContain('"text": "Keep migrations reversible"');
  });
  it('reads a result with its lead\'s summary, its checks and the submissions its changes come from', () => {
    const parts = { p1: { status: 'accepted', manifestId: 'm1' }, p2: { status: 'unresolved' }, p3: { status: 'accepted', manifestId: 'm3' } };
    const s = state('done', parts, { conductors: [con('done', { parts, carried: ['v0-old'] })], plans: [plan({ status: 'approved' })],
      turns: [{ id: 'sum', roomId: 'r1', seatId: 's1', status: 'completed', responseEventId: 'answer' }],
      events: [{ id: 'answer', roomId: 'r1', seq: 20, type: 'message', data: { senderId: 's1', text: 'It has a theme setting.\n\nLeft out: the grid.' } }],
      tasks: [{ id: 'v1-p1', roomId: 'r1', manifestId: 'm1' }, { id: 'v1-p3', roomId: 'r1', manifestId: 'm3' }, { id: 'v0-old', roomId: 'r1', manifestId: 'm0' },
        { id: 'v1-p1', roomId: 'other', manifestId: 'no' }] });
    const result = { id: 'res', roomId: 'r1', kind: 'build', turnId: 'sum', createdAt: 99, branch: 'converoom/r1-dark', tested: true, unresolved: ['p2'],
      checks: [{ command: 'npm ci', status: 'passed', durationMs: 38400 }, { command: 'npm test', status: 'failed' }] };
    expect(resultView(s, room(), result, s.plans[0], s.conductors[0])).toEqual({ at: 99, branch: 'converoom/r1-dark', kind: 'build', tested: true, leadId: 's1',
      summary: ['It has a theme setting.', 'Left out: the grid.'], text: 'It has a theme setting.\n\nLeft out: the grid.', manifestIds: ['m0', 'm1', 'm3'],
      checks: [{ command: 'npm ci', passed: true, time: '38 s' }, { command: 'npm test', passed: false, time: '' }] });
    expect(resultView(s, room(), { ...result, kind: 'answer', branch: undefined, checks: undefined, tested: false }, s.plans[0], s.conductors[0]))
      .toMatchObject({ branch: '', checks: [], manifestIds: [], tested: false });
    // An answer older than the events the page is sent comes with its result.
    expect(resultView({ ...s, events: [] }, room(), { ...result, text: 'It has a theme setting.\n\nLeft out: the grid.' }, s.plans[0], s.conductors[0]))
      .toMatchObject({ summary: ['It has a theme setting.', 'Left out: the grid.'], text: 'It has a theme setting.\n\nLeft out: the grid.' });
    // No part was accepted, so nothing was put together to test. An older record still says it was.
    expect(resultView(s, room(), { ...result, branch: undefined, checks: undefined }, s.plans[0], s.conductors[0])).toMatchObject({ branch: '', checks: [], tested: false });
  });
  it('joins the parts\' changes into one list, keeping a shared file\'s first and last version', () => {
    const merged = mergeDiffs([
      { files: [{ path: 'a.ts', change: 'added', before: '', after: 'one\n' }, { path: 'b.ts', change: 'modified', before: 'x', after: 'y' }], omittedFiles: 1 },
      { files: [{ path: 'a.ts', change: 'modified', before: 'one\n', after: 'two\n' }, { path: 'b.ts', change: 'deleted', before: 'y', after: '' }] }]);
    expect(merged).toEqual({ omitted: 1, files: [{ path: 'a.ts', change: 'added', before: '', after: 'two\n' }, { path: 'b.ts', change: 'deleted', before: 'x', after: '' }] });
  });
});

describe('new room and settings', () => {
  const harness = (product: string, status: string, extra: Record<string, unknown> = {}) => ({ product, status, installed: status !== 'not_installed', ...extra });
  const discovery = { at: 1, harnesses: [harness('claude', 'ready_managed', { models: ['opus'], version: '2.4.1' }), harness('codex', 'ready_managed'),
    harness('cursor', 'needs_login', { version: '3.1.0' }), harness('grok', 'not_installed'), harness('kiro', 'needs_mcp_registration'), harness('word', 'ready_managed')] };
  it('offers only ready agents and says why the others cannot be picked', () => {
    expect(agentChoices(discovery)).toEqual([{ product: 'claude', ready: true, label: 'Claude Code' }, { product: 'codex', ready: true, label: 'Codex' },
      { product: 'cursor', ready: false, label: 'Cursor (sign in needed)' }, { product: 'grok', ready: false, label: 'Grok Build (not installed)' },
      { product: 'kiro', ready: false, label: 'Kiro (not connected)' }]);
    expect(suggestedTeam(discovery)).toEqual([{ product: 'claude', model: '', effort: '' }, { product: 'codex', model: '', effort: '' }]);
    // An agent that is not ready is named when it is in the team, or when a team cannot be made without it.
    const seat = (product: string) => ({ product, model: '', effort: '' });
    expect(teamNote(discovery, suggestedTeam(discovery))).toBe('');
    expect(teamNote(discovery, [seat('claude'), seat('cursor')])).toBe('Cursor needs a sign-in');
    expect(teamNote(discovery, [seat('claude'), seat('kiro')])).toBe('Kiro is not connected');
    expect(teamNote({ harnesses: [harness('cursor', 'needs_login'), harness('kiro', 'needs_login'), harness('grok', 'needs_login')] }, [])).toBe('Cursor, Kiro and Grok Build need a sign-in');
    expect(teamNote({ harnesses: [harness('claude', 'ready_managed')] }, [seat('claude')])).toBe('A room needs two ready agents');
    expect([teamNote(null, []), agentChoices(null), emptyDraft(null).team]).toEqual(['Agents are not checked yet', [], []]);
  });
  it('builds the room_open arguments from the form', () => {
    const draft = { ...emptyDraft(discovery), goal: '  Add dark mode  ', folder: ' C:\\Projects\\gallery ', lead: 1, timerMs: 900000,
      team: [{ product: 'claude', model: 'opus', effort: 'high' }, { product: 'codex', model: '', effort: '' }] };
    expect(openArgs(draft)).toEqual({ goal: 'Add dark mode', resultType: 'answer', projectDir: 'C:\\Projects\\gallery', planTimerMs: 900000,
      team: [{ product: 'claude', model: 'opus', effort: 'high' }, { product: 'codex', lead: true }], discussionRounds: 2 });
    expect(openArgs({ ...draft, folder: '', timerMs: 0, rounds: 0 })).toEqual({ goal: 'Add dark mode', resultType: 'answer',
      team: [{ product: 'claude', model: 'opus', effort: 'high' }, { product: 'codex', lead: true }], discussionRounds: 0 });
    // A debate room has no plan, so a timer chosen before the switch is not sent, and it always has two rounds, so neither is its depth.
    expect(openArgs({ ...draft, result: 'debate', rounds: 1 })).toEqual({ goal: 'Add dark mode', resultType: 'debate', projectDir: 'C:\\Projects\\gallery',
      team: [{ product: 'claude', model: 'opus', effort: 'high' }, { product: 'codex', lead: true }] });
    expect([seatSummary(draft.team[0]!), seatSummary(draft.team[1]!), seatSummary({ product: 'codex', model: '', effort: 'max' })]).toEqual(['opus · High', '', 'Default · Max']);
  });
  it('reads the last used team from a room and a saved team from its record', () => {
    const left = { id: 's4', roomId: 'r1', product: 'cursor', mode: 'managed', role: 'member', status: 'left' };
    expect(roomTeam(snap({ seats: [seats[1], seats[0], seats[2], left] }), room())).toEqual({ lead: 1,
      team: [{ product: 'codex', model: '', effort: '' }, { product: 'claude', model: 'opus', effort: 'high' }, { product: 'opencode', model: '', effort: '' }] });
    expect(savedTeam({ id: 't', name: 'Review heavy', seats: [{ product: 'codex' }, { product: 'claude', model: 'opus', lead: true }] })).toEqual({ lead: 1,
      team: [{ product: 'codex', model: '', effort: '' }, { product: 'claude', model: 'opus', effort: '' }] });
  });
  it('lists the agents with their readiness and the limits a new room starts with', () => {
    expect(agentRows(discovery).map((a) => [a.name, a.version, a.label, a.kind, a.signIn, a.update])).toEqual([
      ['Claude Code', '2.4.1', 'Ready', 'ok', false, true], ['Codex', '', 'Ready', 'ok', false, true], ['Cursor', '3.1.0', 'Sign in needed', 'warn', true, false],
      ['Grok Build', '', 'Not installed', 'idle', false, false], ['Kiro', '', 'Not connected', 'warn', false, false]]);
    // Antigravity has no command for it: its own program asks when it starts. Converoom knows none for Kiro.
    expect(agentRows({ harnesses: ['codex', 'antigravity', 'kiro'].map((product) => harness(product, 'needs_login')) }).map((a) => a.signIn)).toEqual([true, true, false]);
    expect(limitsOf(snap({}))).toEqual({ maxTurnMs: 3600000, maxRequestMs: 120000, maxReworks: 2, maxDurationMs: null });
    expect(limitsOf(snap({ preferences: [{ id: 'o', maxTurnMs: 1800000, maxRequestMs: 600000, maxReworks: 0, maxDurationMs: 7200000 }] })))
      .toEqual({ maxTurnMs: 1800000, maxRequestMs: 600000, maxReworks: 0, maxDurationMs: 7200000 });
    expect(durationChoices(null).map(([, label]) => label)).toEqual(['1 hour', '2 hours', '4 hours']);
    expect(durationChoices(5400000).map(([, label]) => label)).toEqual(['1 hour', '90 minutes', '2 hours', '4 hours']);
  });
  it('says whether an agent\'s chat is connected only where discovery says it, and names the agents one command would connect', () => {
    const found = { harnesses: [harness('claude', 'ready_managed', { registered: true }), harness('codex', 'ready_managed', { registered: false }), harness('cursor', 'needs_login'),
      harness('grok', 'not_installed', { registered: false }), harness('word', 'ready_managed', { registered: false })] };
    expect(agentRows(found).map((a) => [a.name, a.chat])).toEqual([['Claude Code', true], ['Codex', false], ['Cursor', undefined], ['Grok Build', undefined]]);
    // An installed agent that is not known to be connected can be connected; one that is, or that is not installed, cannot.
    expect([connectable(found), connectable({ harnesses: [harness('claude', 'ready_managed', { registered: true })] }), connectable(null)]).toEqual([['Codex', 'Cursor'], [], []]);
    expect(connectFailures({ connected: ['codex'], alreadyConnected: [], notInstalled: [], failed: [{ product: 'cursor', message: 'Its settings file could not be read' }] }))
      .toEqual(['Cursor (Its settings file could not be read)']);
    expect([connectFailures({ connected: ['codex'], failed: [] }), connectFailures(undefined)]).toEqual([[], []]);
    expect(connectAbout(['Cursor'])).toBe('Registers Converoom and its room skill with Cursor, so a room can be opened from its own chat. Its other settings stay as they are. Restart its connection afterwards.');
    expect(connectAbout(['Codex', 'Cursor', 'Kiro'])).toBe('Registers Converoom and its room skill with Codex, Cursor and Kiro, so a room can be opened from each agent\'s own chat. ' +
      'Their other settings stay as they are. Restart each agent\'s connection afterwards.');
  });
  it('reads the commit author of a result as the owner set it, or Converoom\'s own name until he does', () => {
    expect(exportAuthor(snap({}))).toEqual({ name: 'Converoom', email: 'converoom@localhost', own: false });
    expect(exportAuthor(snap({ settings: [{ id: 'other' }, { id: 'export_author', name: 'Duy Nguyen', email: 'duy@example.test' }] }))).toEqual({ name: 'Duy Nguyen', email: 'duy@example.test', own: true });
  });
  it('counts the rooms of an earlier version only when their file is there', () => {
    expect(earlierRooms(snap({ about: { version: '0.5.0', earlier: { file: 'converoom-v1.db', rooms: 12 } } }))).toEqual({ file: 'converoom-v1.db', rooms: '12 rooms' });
    expect(earlierRooms(snap({ about: { earlier: { file: 'converoom-v1.db', rooms: 1 } } }))).toEqual({ file: 'converoom-v1.db', rooms: '1 room' });
    expect([earlierRooms(snap({ about: { version: '0.5.0' } })), earlierRooms(snap({ about: { earlier: { rooms: 3 } } })), earlierRooms(snap({}))]).toEqual([undefined, undefined, undefined]);
  });
});

describe('sharing, the owner\'s side', () => {
  const shared = room({ ownerId: 'me', workflow: 'discussion' });
  const member = (id: string, over: Record<string, unknown> = {}) => ({ id, roomId: 'r1', ownerId: 'o-' + id, displayName: id, role: 'participant', status: 'active', generation: 1, ...over });
  it('shares every open conducted room, also one with a project folder, and says where an invited person goes', () => {
    expect([canShare(shared), canShare(room({ workflow: 'coding' })), canShare(room({ flow: undefined, workflow: 'coding' })), canShare(room({ workflow: 'discussion', lifecycle: 'completed' }))])
      .toEqual([true, true, false, false]);
    const about = (shared: unknown) => parseSnapshot({ about: { version: '1', shared } });
    expect([sharedAddress(about({ origin: 'https://room.example.ts.net:43319' })), sharedAddress(about({ origin: 'https://room.example.ts.net/' })), sharedAddress(about(null)), sharedAddress(parseSnapshot({}))])
      .toEqual(['https://room.example.ts.net:43319/shared', 'https://room.example.ts.net/shared', '', '']);
  });
  it('lists the people of a room with their state, their agents and the consent each gave', () => {
    const s = snap({
      members: [member('owner', { ownerId: 'me', displayName: 'Room owner' }), member('Mira'), member('Tomas', { role: 'observer', status: 'pending', pendingExpiresAt: NOW + 1000 }),
        member('Late', { status: 'pending', pendingExpiresAt: NOW - 1 }), member('Gone', { status: 'revoked', generation: 3 }), member('Elsewhere', { roomId: 'other' })],
      seats: [...seats, { id: 'x1', roomId: 'r1', ownerId: 'o-Mira', name: 'Mira\'s Codex', status: 'idle' }, { id: 'x2', roomId: 'r1', ownerId: 'o-Mira', name: 'Her Cursor', status: 'idle' },
        { id: 'x3', roomId: 'r1', ownerId: 'o-Mira', name: 'Left', status: 'left' }, { id: 'x4', roomId: 'r1', ownerId: 'o-Gone', name: 'Old seat', status: 'idle' }],
      ownerConsents: [{ id: 'x1', seatId: 'x1', ownerId: 'o-Mira', status: 'active', maxTurns: 3, maxTurnMs: 60000, allowedSenderOwnerIds: ['me', 'o-Tomas'] },
        { id: 'x2', seatId: 'x2', ownerId: 'o-Mira', status: 'active', maxTurns: 1, maxTurnMs: 90000, allowedSenderOwnerIds: [] },
        { id: 'x4', seatId: 'x4', ownerId: 'o-Gone', status: 'revoked', maxTurns: 3, maxTurnMs: 60000, allowedSenderOwnerIds: ['me'] }],
      invitations: [{ id: 'i1', roomId: 'r1', displayName: 'Lena', role: 'observer', status: 'available', expiresAt: NOW + 5000 },
        { id: 'i2', roomId: 'r1', displayName: 'Mira', role: 'participant', status: 'available', expiresAt: NOW + 5000, recoverMemberId: 'Mira', expectedGeneration: 1 },
        { id: 'i5', roomId: 'r1', displayName: 'Gone', role: 'participant', status: 'available', expiresAt: NOW + 5000, recoverMemberId: 'Gone', expectedGeneration: 2 },
        { id: 'i3', roomId: 'r1', displayName: 'Old', role: 'participant', status: 'available', expiresAt: NOW - 1 }, { id: 'i4', roomId: 'r1', displayName: 'Used', status: 'redeemed', expiresAt: NOW + 5000 }],
      sharedArtefacts: [{ id: 'a1', roomId: 'r1', ownerId: 'me', name: 'review.md', bytes: 44, digest: 'abc' }, { id: 'a2', roomId: 'r1', ownerId: 'o-Mira', name: 'notes.txt', bytes: 1, digest: 'def' }] });
    const view = peopleOf(s, shared, NOW);
    expect(view.people.map((p) => [p.name, p.role, p.kind, p.label, p.pending, p.lapsed, p.removed, p.generation])).toEqual([
      ['Mira', 'Participant', 'ok', 'Active', false, false, false, 1], ['Tomas', 'Observer', 'needs', 'Needs you', true, false, false, 1],
      ['Late', 'Participant', 'idle', 'Not confirmed in time', false, true, false, 1], ['Gone', 'Participant', 'closed', 'Removed', false, false, true, 3]]);
    expect(view.people[0]!.seats).toEqual([{ id: 'x1', name: 'Mira\'s Codex', consent: '3 turns · 60 s each · asked by you and Tomas' },
      { id: 'x2', name: 'Her Cursor', consent: '1 turn · 90 s each · asked by no one' }]);
    expect(view.people[3]!.seats).toEqual([{ id: 'x4', name: 'Old seat', consent: 'No standing consent' }]);
    expect(view.invitations).toEqual([{ id: 'i1', name: 'Lena', role: 'Observer', expiresAt: NOW + 5000, recovery: false },
      { id: 'i2', name: 'Mira', role: 'Participant', expiresAt: NOW + 5000, recovery: true }]);
    expect(view.artefacts.map(({ file, by }) => [file.id, file.name, by])).toEqual([['a1', 'review.md', 'You'], ['a2', 'notes.txt', 'Mira']]);
    expect([view.shared, view.waiting, view.meta]).toEqual([true, 1, '3 people · 2 invitations · 2 files']);
    // Nobody joins a closed room, so none of its codes works and nobody waits to be let in.
    const after = peopleOf(s, { ...shared, lifecycle: 'completed' }, NOW);
    expect(after.people.map((p) => [p.name, p.kind, p.label, p.pending])).toEqual([['Mira', 'ok', 'Active', false], ['Tomas', 'idle', 'Not confirmed', false],
      ['Late', 'idle', 'Not confirmed', false], ['Gone', 'closed', 'Removed', false]]);
    expect([after.invitations, after.waiting, after.meta]).toEqual([[], 0, '3 people · 2 files']);
    expect(removeQuestion('Mira')).toBe('Remove Mira from this room? Work their agents have running stays uncertain until their machine confirms it stopped.');
  });
  it('counts a room as shared once it has another member or any invitation, and not before', () => {
    expect(peopleOf(snap({ members: [member('owner', { ownerId: 'me' })] }), shared, NOW)).toMatchObject({ shared: false, meta: '', people: [], invitations: [] });
    expect(peopleOf(snap({ invitations: [{ id: 'i', roomId: 'r1', status: 'revoked', expiresAt: NOW + 1 }] }), shared, NOW)).toMatchObject({ shared: true, meta: '', invitations: [] });
    expect(peopleOf(snap({ members: [member('Mira', { status: 'revoked' })] }), shared, NOW)).toMatchObject({ shared: true, meta: '' });
  });
  it('lists this computer\'s connections with their state, budget and what waits on the owner', () => {
    const connection = (id: string, over: Record<string, unknown> = {}) => ({ id, origin: 'https://room.example', remoteRoomId: 'far-' + id, product: 'codex', mode: 'polling',
      status: 'connected', maxTurns: 3, maxTurnMs: 60000, ...over });
    const proposal = (id: string, status: string, over: Record<string, unknown> = {}) => ({ id, connectionId: 'b2c3-managed', status, digest: 'dig-' + id, prompt: 'Review ' + id,
      senderOwnerId: 'far-owner', maxTurnMs: 45000, deadline: NOW + 9000, publicContext: 'Context', ...over });
    const s = parseSnapshot({
      remoteConnections: [connection('a1b2-chat'), connection('b2c3-managed', { product: 'claude', mode: 'managed', maxTurns: 5, maxTurnMs: 120000, localRoomId: 'copy' }),
        connection('c3d4', { status: 'uncertain' }), connection('d4e5', { status: 'authorizing' }), connection('e5f6', { status: 'disconnected', product: 'word' }),
        connection('f6a7', { status: 'revoked' })],
      remoteProposals: [proposal('p1', 'pending'), proposal('p2', 'pending', { deadline: NOW - 1 }), proposal('p3', 'claimed'), proposal('p4', 'completed'),
        proposal('p5', 'uncertain'), proposal('p6', 'pending', { connectionId: 'a1b2-chat' })],
      permissions: [ask({ id: 'run', roomId: 'copy', action: 'turn_execute', scope: { turnId: 't', prompt: 'Compare the caches' } }), ask({ id: 'late', roomId: 'copy', expiresAt: NOW - 1 }),
        ask({ id: 'tool', roomId: 'copy' }), ask({ id: 'other', roomId: 'r1' })] });
    const views = connectionViews(s, NOW);
    expect(views.map((c) => [c.code, c.agent, c.label, c.kind, c.managed, c.budget, c.canEnable, c.canRefresh])).toEqual([
      ['A1B2', 'Codex', 'Connected', 'ok', false, '', true, true], ['B2C3', 'Claude Code', 'Connected', 'ok', true, '5 turns · 120 s each', false, true],
      ['C3D4', 'Codex', 'Interrupted', 'warn', false, '', false, false], ['D4E5', 'Codex', 'Not approved yet', 'warn', false, '', false, false],
      ['E5F6', 'word', 'Disconnected', 'warn', false, '', false, true]]);
    expect(views.map((c) => c.command)).toEqual(['converoom connect codex --remote-connection a1b2-chat', '', '', '', '']);
    expect(views[0]).toMatchObject({ origin: 'https://room.example', room: 'far-a1b2-chat', requests: [] });
    expect(views[1]!.proposals.map((p) => [p.id, p.label, p.kind, p.pending, p.budget, p.from])).toEqual([['p1', 'Needs you', 'needs', true, 'up to 45 s', 'far-owner'],
      ['p3', 'Running', 'live', false, 'up to 45 s', 'far-owner'], ['p5', 'Interrupted', 'warn', false, 'up to 45 s', 'far-owner']]);
    // The start of an accepted turn, and what the agent asks for while one runs, each with what it is about.
    expect(views[1]!.requests.map((p) => [p.id, p.subject, p.title, p.scope, p.why, p.after, p.permission.id])).toEqual([
      ['run', 'Turn', 'Claude Code asks to run this turn', 'Compare the caches', '', 'the request ends.', 'run'],
      ['tool', 'Request', 'Claude Code asks to read', 'C:\\Projects\\design-tokens\\colours.json', 'Read the colour tokens', 'Claude Code continues without this file.', 'tool']]);
    expect(views[1]!.requests[1]).not.toHaveProperty('remember');
    expect(requestPrompt({ action: 'seat_attach', summary: 'Wake the session', scope: {} })).toBe('Wake the session');
    expect([connectionsNeed(views), connectionsNeed([]), budgetLine(1, 1000)]).toEqual([4, 0, '1 turn · 1 s each']);
    expect(disconnectQuestion(views[1]!)).toMatch(/^Disconnect Claude Code from this room\? Its credentials are removed from this computer\./);
    // A room Converoom runs waits one minute for the turn to start, and longer only while it is paused. After that no time is named.
    const ends = (age: number, over: Record<string, unknown> = {}) => connectionViews(parseSnapshot({
      remoteConnections: [connection('b2c3-managed', { mode: 'managed', room: { lifecycle: 'active', conducted: { stage: 'work' }, ...over } })],
      remoteProposals: [proposal('p1', 'pending', { createdAt: NOW - age })] }), NOW)[0]!.proposals.map((p) => p.deadline - NOW);
    expect([ends(20000), ends(70000), ends(70000, { lifecycle: 'paused' }), ends(70000, { conducted: undefined })]).toEqual([[40000], [-NOW], [9000], [9000]]);
  });
});

describe('a room opened from an agent\'s chat', () => {
  // The chat sits in its room as an observer: it watches, is told when the plan and the result are ready, and is not part of the team.
  const watcher = { id: 'w1', roomId: 'r1', name: 'Claude Code chat', product: 'claude', mode: 'polling', role: 'observer', status: 'idle', principalId: 'chat' };
  const opened = (stage: string, over: Record<string, unknown> = {}) => snap({ seats: [...seats, watcher],
    conductors: [con(stage, { opener: { seatId: 'w1', principalId: 'chat', key: 'k', told: [] } })], plans: [plan()], ...over });
  it('names the chat from its seat and keeps it out of the team, the last used team and the discussion', () => {
    const event = (seq: number, type: string, data: Record<string, unknown>) => ({ id: 'e' + seq, roomId: 'r1', seq, type, at: seq, data });
    const s = opened('discuss2', { events: [event(1, 'discussion.round', { round: 1 }), event(2, 'message', { senderId: 's1', text: 'My view' }),
      event(3, 'room.notice', { seatId: 'w1', about: 'plan', text: 'The plan is ready.' }), event(4, 'message', { senderId: 'w1', text: 'From the chat' }),
      event(5, 'discussion.round', { round: 2 }), event(6, 'message', { senderId: 's2', text: 'I agree' })] });
    expect(openerOf(s, 'r1')).toBe('Claude Code chat');
    expect([openerOf(state('plan'), 'r1'), openerOf(snap({ conductors: [con('plan', { opener: { seatId: 'gone' } })] }), 'r1')]).toEqual(['', '']);
    expect(teamOf(s, room(), NOW).map((m) => m.name)).toEqual(['Claude Code', 'Codex', 'OpenCode']);
    expect(roomTeam(s, room()).team.map((t) => t.product)).toEqual(['claude', 'codex', 'opencode']);
    expect(discussion(s, 'r1').entries.map((e) => e.text)).toEqual(['My view', 'I agree']);
  });
  it('counts the chat\'s request to be woken as a request that waits, without marking a seat or a part', () => {
    const wake = ask({ action: 'seat_attach', summary: 'Let Converoom wake the chat', scope: { seatId: 'w1', bridge: 'claude', sessionId: 'sess-1' } });
    const s = opened('work', { conductors: [con('work', { opener: { seatId: 'w1' }, parts: { p1: { status: 'working', turnId: 't1' } } })], plans: [plan({ status: 'approved' })],
      permissions: [wake], turns: [{ id: 't1', roomId: 'r1', seatId: 's2', status: 'running', startedAt: NOW - 1000 }] });
    expect(word(s)).toEqual({ kind: 'needs', label: 'Building · 1 request' });
    expect(roomState(s, room(), NOW)).toMatchObject({ stage: 3, stageKind: 'live', running: true });
    expect(teamOf(s, room(), NOW).map((m) => m.mark)).toEqual([undefined, 'live', undefined]);
    const views = partViews(s, room(), s.plans[0]!, s.conductors[0], NOW);
    expect(views[0]).toMatchObject({ label: 'Building', kind: 'live', waiting: false });
    expect(requestView(s, room(), wake, views, s.conductors[0])).toMatchObject({ title: 'Claude Code chat asks to be woken', scope: 'Claude Code session sess-1',
      why: 'Let Converoom wake the chat', from: '' });
  });
});

describe('a context import that waits for the owner', () => {
  const request = (over: Record<string, unknown> = {}) => ({ id: 'c1', roomId: 'r1', seatId: 's2', status: 'pending', expiresAt: NOW + 60000, title: 'Agent notes',
    summary: 'Cache decisions', product: 'codex', bytes: 2048, digest: 'abcdef0123456789ffff', destination: 'Dark mode', shared: false, ...over });
  it('counts as a request of its room, in the room\'s state, the rooms list and the count of rooms that need the owner', () => {
    const working = { p1: { status: 'working', turnId: 't1' } };
    const s = state('work', working, { contextRequests: [request(), request({ id: 'late', expiresAt: NOW - 1 }), request({ id: 'done', status: 'approved' }),
      request({ id: 'other', roomId: 'elsewhere' }), request({ id: 'far', roomId: undefined, connectionId: 'conn' })] });
    expect(pendingContexts(s, NOW, 'r1').map((r) => r.id)).toEqual(['c1']);
    expect(word(s)).toEqual({ kind: 'needs', label: 'Building · 1 request' });
    expect(word(state('work', working, { contextRequests: [request()], permissions: [ask()] }))).toEqual({ kind: 'needs', label: 'Building · 2 requests' });
    expect(needsCount(s, NOW)).toBe(1);
    expect(needsCount(state('work', working), NOW)).toBe(0);
    // The seat whose agent asks is marked in the team, as for any other request.
    expect(teamOf(s, room(), NOW).map((m) => m.mark)).toEqual([undefined, 'needs', undefined]);
    // A room that is not in the snapshot's detail still shows it, since requests come for every room.
    const elsewhere = parseSnapshot({ rooms: [room(), room({ id: 'elsewhere', phase: 'execution', repoId: 'repo1' })], contextRequests: [request({ roomId: 'elsewhere' })] });
    expect(listState(roomState(elsewhere, room({ id: 'elsewhere', phase: 'execution', repoId: 'repo1' }), NOW))).toEqual({ kind: 'needs', label: 'Building · 1 request' });
    expect(needsCount(elsewhere, NOW, 'r1')).toBe(1);
  });
  it('shows who asks, what would be shared and who could read it, and is decided by the command the old Approvals view sent', () => {
    const s = snap({});
    expect(contextView(s, request())).toEqual({ id: 'c1', command: 'session_context_decide', title: 'Codex asks to share an earlier conversation', name: 'Agent notes', summary: 'Cache decisions',
      from: 'From Codex · 2.0 KiB', reach: 'Once approved, agents in this room can read the excerpt and attach it with @.', until: NOW + 60000 });
    expect(contextView(s, request({ shared: true, seatId: 'gone', bytes: 12 }))).toMatchObject({ title: 'An agent asks to share an earlier conversation', from: 'From Codex · 12 bytes',
      reach: 'This room is shared: once approved, everyone in it can read the excerpt and summary.' });
    const far = request({ roomId: undefined, connectionId: 'conn', destination: 'shared room at https://room.example', shared: true });
    expect(contextView(s, far, 'Claude Code')).toMatchObject({ command: 'remote_context_decide', title: 'Claude Code asks to share an earlier conversation',
      reach: 'Once approved, everyone in the shared room at https://room.example can read the excerpt and summary.' });
  });
  it('lists a connection\'s own context requests under it and counts them', () => {
    const s = parseSnapshot({ remoteConnections: [{ id: 'conn', product: 'codex', mode: 'polling', status: 'connected' }, { id: 'quiet', product: 'claude', mode: 'polling', status: 'connected' }],
      contextRequests: [request({ id: 'far', roomId: undefined, connectionId: 'conn' }), request({ id: 'late', roomId: undefined, connectionId: 'conn', expiresAt: NOW - 1 }), request()] });
    const views = connectionViews(s, NOW);
    expect(views.map((c) => c.contexts.map((r) => r.id))).toEqual([['far'], []]);
    expect(connectionsNeed(views)).toBe(1);
  });
});

describe('what the owner keeps when the old views go', () => {
  const view = (part: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const s = state('work', { p1: part }, over);
    return partViews(s, room(), s.plans[0]!, s.conductors[0], NOW)[0]!;
  };
  it('offers to allow a connected tool for the room only where the engine keeps such an allowance', () => {
    const parts = { p1: { status: 'working', turnId: 't1' } }, turns = [{ id: 't1', roomId: 'r1', seatId: 's2', status: 'running' }];
    const asked = (p: Record<string, unknown>, r = room()) => {
      const s = state('work', parts, { turns, permissions: [p] });
      return requestView(s, r, p, partViews(s, r, s.plans[0]!, s.conductors[0], NOW), s.conductors[0]);
    };
    const tool = ask({ scope: { turnId: 't1', product: 'codex', request: { toolCall: { kind: 'other', name: 'mcp_mail_send', title: 'Send the release notes' } } } });
    expect(asked(tool).remember).toBe('mcp_mail_send');
    // A file, a command and a chat's wake are asked each time; so is a tool in the local copy of someone else's room.
    expect(asked(ask()).remember).toBeUndefined();
    expect(asked(ask({ scope: { turnId: 't1', product: 'codex', request: { command: ['git', 'push'] } } })).remember).toBeUndefined();
    expect(asked(ask({ action: 'seat_attach', scope: { seatId: 's2', bridge: 'claude', sessionId: 'sess-1' } })).remember).toBeUndefined();
    expect(asked(tool, room({ remoteConnectionId: 'conn' })).remember).toBeUndefined();
    expect(asked(ask({ scope: { turnId: 't1', request: { toolCall: { kind: 'other', name: 'mcp_mail_send' } } } })).remember).toBeUndefined();
  });
  it('lists the tools allowed for a room, oldest first, each with the agent it is allowed for', () => {
    const s = snap({ toolRules: [{ id: 'b', roomId: 'r1', product: 'codex', tool: 'mcp_mail_send', createdAt: 2 }, { id: 'a', roomId: 'r1', product: 'claude', tool: 'mcp_docs_search', createdAt: 1 },
      { id: 'c', roomId: 'other', product: 'codex', tool: 'mcp_other', createdAt: 0 }] });
    expect(allowedTools(s, 'r1')).toEqual([{ id: 'a', product: 'claude', tool: 'mcp_docs_search', agent: 'Claude Code' }, { id: 'b', product: 'codex', tool: 'mcp_mail_send', agent: 'Codex' }]);
    expect([allowedTools(snap({}), 'r1'), toolsMeta(1), toolsMeta(2)]).toEqual([[], '1 tool', '2 tools']);
  });
  it('offers Stop agent on a part whose agent was asked to stop and has not answered for ten seconds', () => {
    const turn = (over: Record<string, unknown> = {}) => ({ id: 't1', roomId: 'r1', seatId: 's2', attemptId: 'a1', status: 'cancelling', dispatchBoundaryAt: 100, ...over });
    const degraded = (id: string) => seats.map((s) => (s.id === id ? { ...s, status: 'degraded' } : s));
    const building = { status: 'working', turnId: 't1', attemptId: 'a1' }, attempts = [{ id: 'a1', roomId: 'r1', status: 'running' }];
    expect(view(building, { seats: degraded('s2'), turns: [turn()], attempts })).toMatchObject({ label: 'Stop not confirmed', kind: 'needs', stop: 't1', waiting: false, held: false });
    // A stop that was just asked is not yet one that is not confirmed, and a turn that still runs is not one to stop here.
    expect(view(building, { turns: [turn()], attempts })).toMatchObject({ label: 'Building', kind: 'live', held: false });
    expect(view(building, { turns: [turn()], attempts }).stop).toBeUndefined();
    expect(view(building, { seats: degraded('s2'), turns: [turn({ status: 'running' })], attempts }).stop).toBeUndefined();
    // The same for a reviewer that does not stop.
    const reviewing = view({ status: 'reviewing', reviewTurnId: 't2' }, { seats: degraded('s1'), turns: [{ id: 't2', roomId: 'r1', seatId: 's1', status: 'cancelling' }] });
    expect(reviewing).toMatchObject({ label: 'Stop not confirmed', kind: 'needs', stop: 't2' });
  });
  it('offers to release a copy only once the engine would, and says when an unconfirmed stop keeps it reserved', () => {
    const turn = (over: Record<string, unknown> = {}) => ({ id: 't1', roomId: 'r1', seatId: 's2', attemptId: 'a1', status: 'failed', dispatchBoundaryAt: 100, ...over });
    const attempt = (over: Record<string, unknown> = {}) => ({ id: 'a1', roomId: 'r1', status: 'quarantined', ...over });
    const waits = { status: 'waiting', turnId: 't1', attemptId: 'a1', note: 'Converoom could not confirm that its agent has stopped' };
    // The turn ended and the stop was never confirmed: the copy stays reserved, and only the owner's own word ends it.
    const lost = view(waits, { turns: [turn({ status: 'uncertain' })], attempts: [attempt()] });
    expect(lost).toMatchObject({ label: 'Needs you', waiting: true, note: 'Converoom could not confirm that its agent has stopped', confirm: 't1', stopSeat: 's2', held: true });
    expect([lost.release, lost.stop, lost.checking]).toEqual([undefined, undefined, undefined]);
    // The stop was recorded after the agent was last started: the engine releases it.
    const stopped = view(waits, { turns: [turn()], attempts: [attempt({ processStoppedAt: 200 })] });
    expect(stopped).toMatchObject({ release: 'a1', held: false });
    expect(stopped.stop).toBeUndefined();
    // A stop recorded before the last start, a session with no stop recorded, and a turn still under way do not count.
    for (const turns of [[turn({ dispatchBoundaryAt: 300 })], [turn(), turn({ id: 't0', status: 'running' })]])
      expect(view(waits, { turns, attempts: [attempt({ processStoppedAt: 200 })] })).toMatchObject({ held: true });
    expect(view(waits, { turns: [turn({ dispatchBoundaryAt: undefined, sessionId: 'native' })], attempts: [attempt()] })).toMatchObject({ held: true });
    expect(view(waits, { turns: [turn({ status: 'uncertain', dispatchBoundaryAt: undefined })], attempts: [attempt({ processStoppedAt: 200 })] })).toMatchObject({ held: true, confirm: 't1' });
    // A part that was left out keeps the same controls for its copy.
    expect(view({ ...waits, status: 'unresolved' }, { turns: [turn()], attempts: [attempt({ processStoppedAt: 200 })] })).toMatchObject({ label: 'Left out', waiting: false, release: 'a1' });
    expect(view({ ...waits, status: 'unresolved' }, { turns: [turn({ status: 'uncertain' })], attempts: [attempt({ status: 'uncertain' })] })).toMatchObject({ confirm: 't1', held: true });
    // A copy no agent ran in can be released. One that is open, released or handed in reserves nothing.
    expect(view({ status: 'waiting', attemptId: 'a1', note: 'Its builder could not take the turn.' }, { attempts: [attempt({ status: 'ready' })] })).toMatchObject({ release: 'a1', held: false });
    for (const status of ['completed', 'released', 'superseded', 'submitted']) {
      const open = view(waits, { turns: [turn()], attempts: [attempt({ status, processStoppedAt: 200 })] });
      expect([open.release, open.held, open.stop]).toEqual([undefined, false, undefined]);
    }
    // Leaving it out leaves out the parts that come after it, so the question says so where there are any.
    const three = state('work', { p1: waits }), rows = partViews(three, room(), three.plans[0]!, three.conductors[0], NOW);
    expect(rows.map((p) => p.followed)).toEqual([true, true, undefined]);
    expect(rows.slice(1).map((p) => leaveQuestion(p.n, p.followed))).toEqual([
      'Leave part 2 out of the result? The files in its copy stay on this computer. A part that comes after it is left out too.',
      'Leave part 3 out of the result? The files in its copy stay on this computer.']);
    // A part without a copy, and one that is still being built, have nothing to release.
    expect(view({ status: 'waiting', note: 'Its turn was cancelled.' })).toMatchObject({ held: false, waiting: true });
    expect(view({ status: 'working', turnId: 't1', attemptId: 'a1' }, { turns: [turn({ status: 'running' })], attempts: [attempt({ status: 'running' })] }).release).toBeUndefined();
  });
  it('tells a stop Converoom can still make from one only the owner can confirm, by what the turn says of its stop', () => {
    const turn = (over: Record<string, unknown> = {}) => ({ id: 't1', roomId: 'r1', seatId: 's2', attemptId: 'a1', status: 'uncertain', dispatchBoundaryAt: 100, ...over });
    const waits = { status: 'waiting', turnId: 't1', attemptId: 'a1', note: 'Converoom could not confirm that its agent has stopped' }, attempts = [{ id: 'a1', roomId: 'r1', status: 'quarantined' }];
    const of = (stopState: string) => { const v = view(waits, { turns: [turn({ stopState })], attempts }); return [v.stop, v.confirm, v.checking, v.stopSeat, v.held]; };
    // Converoom still holds the process, is still finding out, or cannot tell.
    expect([of('alive'), of('checking'), of('unknown')]).toEqual([['t1', undefined, undefined, 's2', true], [undefined, undefined, true, 's2', true], [undefined, 't1', undefined, 's2', true]]);
    // Once the owner has confirmed it, or the engine has recorded the stop, nothing is asked.
    const confirmed = view(waits, { turns: [turn({ stopConfirmed: true })], attempts });
    expect([confirmed.stop, confirmed.confirm, confirmed.stopSeat]).toEqual([undefined, undefined, undefined]);
    const recorded = view(waits, { turns: [turn({ stopConfirmed: true })], attempts: [{ ...attempts[0]!, processStoppedAt: 200 }] });
    expect([recorded.confirm, recorded.release, recorded.held]).toEqual([undefined, 'a1', false]);
    // A reviewer's turn in the same state is asked about by its own seat, also on a part that is not waiting.
    const review = view({ status: 'reviewing', reviewTurnId: 't2' }, { turns: [{ id: 't2', roomId: 'r1', seatId: 's1', status: 'uncertain', stopState: 'unknown' }] });
    expect(review).toMatchObject({ label: 'In review', confirm: 't2', stopSeat: 's1', held: false });
    expect(confirmQuestion('Codex')).toBe('Confirm that Codex has stopped? Check first that nothing of its turn still runs on this computer. Converoom records it as your statement.');
  });
  it('lists the turns outside the parts whose agent has not confirmed its stop, each with what resolves it', () => {
    const turn = (id: string, seatId: string, over: Record<string, unknown> = {}) => ({ id, roomId: 'r1', seatId, status: 'uncertain', ...over });
    const degraded = seats.map((seat) => (seat.id === 's3' ? { ...seat, status: 'degraded' } : seat));
    const s = snap({ seats: degraded, turns: [turn('t1', 's2', { stopState: 'unknown' }), turn('t2', 's1', { stopState: 'alive' }), turn('t3', 's3', { status: 'cancelling' }),
      turn('t4', 's2', { stopState: 'checking' }), turn('t5', 's2'), turn('t6', 's2', { status: 'cancelling' }), turn('t7', 's1', { status: 'running' }),
      turn('t8', 's2', { stopState: 'unknown' }), turn('t9', 's1', { stopState: 'unknown' }), turn('t10', 's2', { roomId: 'other', stopState: 'unknown' })] });
    // A turn of a part, as its builder or its reviewer, is said on that part's row.
    const conductor = con('work', { parts: { p1: { status: 'waiting', turnId: 't8', reviewTurnId: 't9' } } });
    expect(unstopped(s, 'r1', conductor)).toEqual([
      { id: 't1', name: 'Codex', label: 'Converoom cannot tell whether Codex has stopped', stop: false, confirm: true },
      { id: 't2', name: 'Claude Code', label: 'Claude Code has not stopped yet', stop: true, confirm: false },
      { id: 't3', name: 'OpenCode', label: 'OpenCode has not stopped yet', stop: true, confirm: false },
      { id: 't4', name: 'Codex', label: 'Converoom is checking whether Codex has stopped', stop: false, confirm: false }]);
    expect(unstopped(s, 'r1', undefined).map((line) => line.id)).toEqual(['t1', 't2', 't3', 't4', 't8', 't9']);
    expect(unstopped(snap({}), 'r1', conductor)).toEqual([]);
  });
  it('lists the chats a room wakes, so each can be stopped', () => {
    const chat = { id: 's9', roomId: 'r1', name: 'Claude Code chat', product: 'claude', mode: 'polling', role: 'observer', status: 'idle' };
    const s = snap({ seats: [...seats, chat], attachments: [{ id: 's9', roomId: 'r1', seatId: 's9', bridge: 'claude', status: 'attached' }, { id: 'sx', roomId: 'other', seatId: 'sx' }] });
    expect(wokenChats(s, 'r1')).toEqual([{ seatId: 's9', name: 'Claude Code chat' }]);
    expect(wokenChats(snap({ attachments: [{ id: 'gone', roomId: 'r1', seatId: 'gone' }] }), 'r1')).toEqual([{ seatId: 'gone', name: 'the chat' }]);
    expect(wokenChats(snap({}), 'r1')).toEqual([]);
  });
  it('reads a running room\'s three limits and writes them as policy_update takes them', () => {
    expect(roomLimits(room({ policy: { maxTurnMs: 5400000, maxRequestMs: 600000, maxDurationMs: 7200000, maxReworks: 2 } }))).toEqual({ turn: 90, request: 10, maxDurationMs: 7200000 });
    expect(roomLimits(room())).toEqual({ turn: 60, request: 2, maxDurationMs: null });
    expect(limitsPolicy({ turn: 90, request: 5, maxDurationMs: 7200000 })).toEqual({ maxTurnMs: 5400000, maxRequestMs: 300000, maxDurationMs: 7200000 });
    // Only what was changed is sent.
    expect([limitsPolicy({ turn: 45 }), limitsPolicy({ maxDurationMs: null })]).toEqual([{ maxTurnMs: 2700000 }, { maxDurationMs: null }]);
  });
});

describe('guests and shared rooms', () => {
  const mine = room({ ownerId: 'me' });
  const own = seats.map((seat) => ({ ...seat, ownerId: 'me' })), guest = { id: 's4', roomId: 'r1', name: 'Mira\'s Codex', product: 'codex', mode: 'polling', role: 'member', status: 'idle', ownerId: 'o-mira' };
  const members = [{ id: 'm1', roomId: 'r1', ownerId: 'o-mira', displayName: 'Mira Okafor', role: 'participant', status: 'active', generation: 1 }];
  const round = 'Mira\'s Codex is left out of round one of the discussion: its owner has not given standing consent for turns the room owner asks.';
  const review = 'Mira\'s Codex is left out of the review of part "Toggle": its owner\'s Converoom is not connected to this room.';
  it('marks a seat of another owner as a guest, by the name its owner was invited under', () => {
    const s = state('work', {}, { seats: [...own, guest, { ...guest, id: 's5', ownerId: 'o-gone' }], members });
    expect([guestOf(s, mine, 's4'), guestOf(s, mine, 's5'), guestOf(s, mine, 's2'), guestOf(s, mine, 'none'), guestOf(s, room(), 's4')]).toEqual(['Mira Okafor', 'Another person', undefined, undefined, undefined]);
    const team = teamOf(s, mine, NOW);
    expect(team.map((mate) => [mate.name, mate.guest])).toEqual([['Claude Code', undefined], ['Codex', undefined], ['OpenCode', undefined], ['Mira\'s Codex', 'Mira Okafor'], ['Mira\'s Codex', 'Another person']]);
    expect(team[3]!.about).toBe('Mira Okafor\'s agent, a guest in this room. It takes part in the discussion and may review a part. It never builds.');
    expect(team[0]!.about).toBe('Model opus, effort high. Leads: writes the plan and the result summary.');
  });
  it('puts the sentence about a seat that was left out with the discussion, or with the part whose review it is', () => {
    const skips = [{ id: 's4', roomId: 'r1', seatId: 's4', reason: 'away', text: review, at: 20 }, { id: 's5', roomId: 'r1', seatId: 's5', reason: 'no_consent', text: round, at: 10 },
      { id: 's6', roomId: 'r1', seatId: 's6', reason: 'failed', text: '', at: 5 }];
    expect(skipLines(skips, plan().parts)).toEqual({ talk: [round], parts: { p2: [review] } });
    expect(skipLines(skips, [])).toEqual({ talk: [round, review], parts: {} });
    // A part's row says who reviews in the guest's place, and that a part was accepted with no verdict.
    const parts = { p1: { status: 'accepted', unreviewed: true }, p2: { status: 'reviewing', reviewSeatId: 's1' }, p3: { status: 'pending' } };
    const s = state('work', parts, { seats: [...own, guest], members, seatSkips: [...skips, { id: 'x', roomId: 'other', seatId: 'x', text: 'Elsewhere', at: 1 }] });
    const views = partViews(s, mine, s.plans[0]!, s.conductors[0], NOW);
    expect(views.map((v) => [v.unreviewed, v.stoodIn, v.skips])).toEqual([[true, undefined, undefined], [undefined, 's1', [review]], [undefined, undefined, undefined]]);
  });
  const part = (over: Record<string, unknown> = {}) => ({ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: 'a2', reviewerSeatId: 'g1', paths: [], dependsOn: [], ...over });
  const conducted = (over: Record<string, unknown> = {}) => ({ stage: 'work', stopped: false, skipped: [],
    seats: [{ id: 'a1', name: 'Codex', product: 'codex', role: 'host', ownerId: 'owner' }, { id: 'a2', name: 'Cursor', product: 'cursor', role: 'member', ownerId: 'owner' },
      { id: 'g1', name: 'Guest agent', product: 'claude', role: 'member', ownerId: 'guest' }, { id: 'c1', name: 'A chat', product: 'claude', role: 'observer', ownerId: 'owner' }], ...over });
  const theirs = (view?: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ title: 'Which cache', objective: 'Decide which cache to use', lifecycle: 'active', phase: 'execution', ownerId: 'owner',
    ...(view ? { conducted: view } : {}), ...over });
  it('gives someone else\'s room a state in the same words, where what waits there waits for its owner', () => {
    const word = (r: Record<string, unknown>) => { const s = guestState(r); return [s.label, s.kind, s.stage, s.stageKind]; };
    const planned = { status: 'approved', kind: 'answer', parts: [part({ status: 'working' })] };
    expect([conducted({ stage: 'discuss1' }), conducted({ stage: 'plan' }), conducted({ plan: planned }), conducted({ stage: 'summary' })]
      .map((view) => word(theirs(view)))).toEqual([['Discussing', 'live', 0, 'live'], ['Planning', 'live', 1, 'live'], ['Writing', 'live', 3, 'live'], ['Writing the answer', 'live', 4, 'live']]);
    // A plan that waits, a stop and a part that waits are the owner's to answer, so they read in the quiet colour.
    for (const view of [conducted({ stage: 'approval', plan: { status: 'proposed', parts: [part()] } }), conducted({ stopped: true }), conducted({ plan: { ...planned, parts: [part({ status: 'waiting' })] } })])
      expect(guestState(theirs(view))).toMatchObject({ label: 'Waiting for its owner', kind: 'idle', stageKind: 'idle', needs: false, requests: 0, running: false });
    expect(word(theirs(conducted({ stage: 'done' })))).toEqual(['Result ready', 'ok', 5, 'live']);
    expect(word(theirs(conducted(), { lifecycle: 'paused' }))).toEqual(['Paused', 'paused', 3, 'paused']);
    const pausedParts = guestView(theirs(conducted({ plan: { status: 'approved', kind: 'build', parts: [part({ status: 'working', reworks: 1 }), part({ id: 'p2', status: 'accepted' })] } }),
      { lifecycle: 'paused' }), () => false).parts;
    expect(pausedParts.map((p) => [p.label, p.kind])).toEqual([['Paused', 'paused'], ['Accepted', 'ok']]);
    // No check runs in a stopped room. Whether an agent is still at work there is not sent, so its part keeps its word.
    const stoppedParts = guestView(theirs(conducted({ stopped: true, plan: { status: 'approved', kind: 'build', parts: [part({ status: 'submitted' }), part({ id: 'p2', status: 'working' })] } })),
      () => false).parts;
    expect(stoppedParts.map((p) => [p.label, p.kind])).toEqual([['Stopped', 'closed'], ['Building', 'live']]);
    expect(guestState(theirs(conducted({ stage: 'done' }), { lifecycle: 'completed' }))).toMatchObject({ label: 'Closed', kind: 'closed', stageKind: 'idle', ended: true });
    // The owner asked for changes: how the last plan's parts ended is no longer known, so they are not listed until the next plan is there.
    for (const lifecycle of ['active', 'cancelled'])
      expect(guestView(theirs(conducted({ stage: 'plan', plan: { status: 'approved', kind: 'build', parts: [part(), part({ id: 'p2' })] } }), { lifecycle }), () => false).parts).toEqual([]);
    const closedParts = guestView(theirs(conducted({ plan: { status: 'approved', kind: 'build', parts: ['accepted', 'working', 'waiting', undefined].map((status, i) => part({ id: 'p' + i, status })) } }),
      { lifecycle: 'cancelled' }), () => false).parts;
    expect(closedParts.map((p) => [p.label, p.kind])).toEqual([['Accepted', 'ok'], ['Stopped', 'closed'], ['Stopped', 'closed'], ['Not started', 'idle']]);
    // A room no conductor runs is named from its phase.
    expect(word(theirs(undefined, { phase: 'deliberation' }))).toEqual(['Discussing', 'live', 0, 'live']);
    // The owner's Converoom says how many rounds the room has, so a room with none shows its first stage skipped.
    expect(guestState(theirs(conducted({ stage: 'start', discussionRounds: 0 })))).toMatchObject({ label: 'Planning', stage: 1, rounds: 0 });
    expect(guestState(theirs(conducted({ stage: 'discuss1' }))).rounds).toBe(2);
    expect([stageName(2), stageName(2, true), stageName(3, true)]).toEqual(['Your OK', 'Owner\'s OK', 'Build']);
    expect(stageAbout(2, false, true)).toBe('Building starts when the room\'s owner approves the plan, or when its auto-approval timer runs out.');
  });
  it('lists the rooms shared with this owner, one for each connection that knows its room', () => {
    const connection = (id: string, over: Record<string, unknown> = {}) => ({ id, product: 'claude', mode: 'managed', status: 'connected', origin: 'https://room.example.ts.net', remoteRoomId: 'rr', ...over });
    const s = parseSnapshot({ remoteConnections: [connection('a1b2c3d4-0000', { room: theirs(conducted({ stage: 'approval', plan: { status: 'proposed', parts: [] } })) }),
      connection('b2c3d4e5-0000', { room: theirs(conducted({ stage: 'done' }), { title: '' }) }), connection('c3', {}), connection('d4', { status: 'revoked', room: theirs(conducted()) })] });
    expect(sharedRooms(s)).toEqual([{ id: 'a1b2c3d4-0000', code: 'A1B2', title: 'Which cache', kind: 'idle', label: 'Waiting for its owner' },
      { id: 'b2c3d4e5-0000', code: 'B2C3', title: 'Untitled room', kind: 'ok', label: 'Result ready' }]);
    expect([sharedRoomOf(s, 'a1b2c3d4-0000')?.id, sharedRoomOf(s, 'c3'), sharedRoomOf(s, 'd4'), sharedRoomOf(s, '')]).toEqual(['a1b2c3d4-0000', undefined, undefined, undefined]);
    expect(connectionViews(s, NOW).map((c) => c.title)).toEqual(['Which cache', '', '']);
  });
  it('says the connection\'s own word for a room whose connection is not connected, in the list and on its page', () => {
    const connection = (status: string) => ({ id: status + '-0000', product: 'claude', mode: 'managed', status, origin: 'https://room.example.ts.net', remoteRoomId: 'rr',
      room: theirs(conducted({ plan: { status: 'approved', kind: 'build', parts: [part({ status: 'working' })] } })) });
    const all = ['connected', 'disconnected', 'uncertain', 'authorizing', 'odd'].map(connection);
    expect(all.map(awayWord)).toEqual([undefined, ['warn', 'Disconnected'], ['warn', 'Interrupted'], ['warn', 'Not approved yet'], ['warn', 'Unknown']]);
    expect(sharedRooms(parseSnapshot({ remoteConnections: all })).map((row) => [row.kind, row.label])).toEqual([['live', 'Building'], ['warn', 'Disconnected'], ['warn', 'Interrupted'],
      ['warn', 'Not approved yet'], ['warn', 'Unknown']]);
    // The page keeps what the room last looked like, with no stage marked as under way.
    const live = guestView(all[0]!.room, () => false), away = guestView(all[1]!.room, () => false, awayWord(all[1]!));
    expect([live.state.label, live.state.kind, live.state.stage, live.state.stageKind]).toEqual(['Building', 'live', 3, 'live']);
    expect([away.state.label, away.state.kind, away.state.stage, away.state.stageKind]).toEqual(['Disconnected', 'warn', 3, 'idle']);
    expect([live.parts, away.parts].map((parts) => parts.map((p) => [p.label, p.kind]))).toEqual([[['Building', 'live']], [['Building', 'idle']]]);
  });
  it('tells a participant what is new in the room: its state, and how many parts are done while they are worked on', () => {
    const parts = [part({ status: 'accepted' }), part({ id: 'p2', status: 'working' })], built = { status: 'approved', kind: 'build', parts };
    const news = (view: Record<string, unknown>, away?: ['warn', string]) => guestNews(theirs(conducted(view)), away);
    expect(news({ stage: 'discuss1' })).toEqual(['Discussing']);
    expect(news({ stage: 'approval', plan: { ...built, status: 'proposed' } })).toEqual(['Waiting for its owner']);
    expect(news({ plan: built })).toEqual(['Building', '1 of 2 accepted']);
    expect(news({ plan: { ...built, kind: 'answer' } })).toEqual(['Writing', '1 of 2 written']);
    expect(news({ plan: built }, ['warn', 'Disconnected'])).toEqual(['Disconnected', '1 of 2 accepted']);
    expect(news({ stage: 'done', plan: built })).toEqual(['Result ready']);
  });
  it('shows a participant the team, the plan, where each part stands and the result, read only', () => {
    const skipped = [{ seatId: 'g1', reason: 'away', text: 'Guest agent is left out of the review of part "Measure": its owner\'s Converoom is not connected to this room.', at: 2 },
      { seatId: 'g1', reason: 'failed', text: 'Guest agent is left out of round two of the discussion: its turn did not finish.', at: 1 }];
    const parts = [part({ status: 'accepted', reworks: 1, reviewSeatId: 'a1', unreviewed: true }), part({ id: 'p2', title: 'Recommend', ownerSeatId: 'a1', builderSeatId: 'a2', status: 'waiting', dependsOn: ['p1'], paths: ['docs/'] }),
      part({ id: 'p3', title: 'Write up', status: 'working', reworks: 1 })];
    const view = guestView(theirs(conducted({ skipped, plan: { id: 'pl', version: 2, status: 'approved', kind: 'build', summary: 'Compare, then recommend.', createdBySeatId: 'a1', parts,
      checks: [{ executable: 'npm', args: ['test'], timeoutMs: 1 }] } })), (seat) => seat.ownerId === 'guest');
    expect(view.team).toEqual([{ id: 'a1', name: 'Codex', lead: true, about: 'The room owner\'s agent. Leads: writes the plan and the result summary.' },
      { id: 'a2', name: 'Cursor', lead: false, about: 'The room owner\'s agent.' },
      { id: 'g1', name: 'Guest agent', lead: false, about: 'Your agent. It takes part in the discussion and may review a part. It never builds.', mine: true }]);
    expect([view.mine, view.answer, view.skips, view.names.c1, view.state.label]).toEqual([['g1'], false, ['Guest agent is left out of round two of the discussion: its turn did not finish.'], 'A chat', 'Waiting for its owner']);
    expect(view.parts.map((p) => [p.n, p.label, p.kind, p.builderId, p.reviewerId, p.stoodIn, p.unreviewed, p.after, p.waiting])).toEqual([
      [1, 'Accepted', 'ok', 'a2', 'g1', 'a1', true, '', false], [2, 'Waiting for its owner', 'idle', 'a2', 'g1', undefined, undefined, 'After part 1', false],
      [3, 'Reworking', 'live', 'a2', 'g1', undefined, undefined, '', false]]);
    expect(view.parts[0]!.skips).toEqual([skipped[0]!.text]);
    expect(view.plan).toMatchObject({ summary: 'Compare, then recommend.', version: 2 });
    expect(view.result).toBeUndefined();
    // A plan that is not approved yet has no part states, and a written answer has no branch or checks.
    const proposed = guestView(theirs(conducted({ stage: 'approval', plan: { id: 'pl', version: 1, status: 'proposed', kind: 'answer', summary: 'S', createdBySeatId: 'a1', parts: [part()], checks: [] } })), () => false);
    expect([proposed.answer, proposed.parts[0]!.label, proposed.mine, proposed.team[2]!.about]).toEqual([true, 'Waiting its turn', [], 'Another guest\'s agent. It takes part in the discussion only. It never writes a part.']);
    const done = guestView(theirs(conducted({ stage: 'done', plan: { id: 'pl', version: 1, status: 'approved', kind: 'build', summary: 'S', createdBySeatId: 'a1', parts: [part({ status: 'accepted' })], checks: [] },
      result: { id: 'r', planId: 'pl', kind: 'build', createdAt: 99, unresolved: [], tested: true, branch: 'converoom/ab12-cache', text: 'Use the write-through cache.\n\nLeft out: nothing.',
        checks: [{ command: 'npm test', status: 'passed', durationMs: 24400 }, { command: 'npm run lint', status: 'failed' }] } })), () => false);
    expect(done.result).toEqual({ at: 99, branch: 'converoom/ab12-cache', kind: 'build', tested: true, leadId: 'a1', summary: ['Use the write-through cache.', 'Left out: nothing.'],
      text: 'Use the write-through cache.\n\nLeft out: nothing.',
      checks: [{ command: 'npm test', passed: true, time: '24 s' }, { command: 'npm run lint', passed: false, time: '' }] });
    const untested = guestView(theirs(conducted({ stage: 'done', result: { id: 'r', planId: 'pl', kind: 'build', createdAt: 99, unresolved: ['p1'], tested: true, text: 'Nothing was accepted.' } })), () => false);
    expect(untested.result).toMatchObject({ branch: '', checks: [], tested: false });
    // A room no conductor runs has nothing to show here.
    expect(guestView(theirs(), () => false)).toMatchObject({ team: [], parts: [], skips: [] });
  });
  it('reads the participant\'s standing consent and what the room\'s owner holds, and writes it as remote_consent_update takes it', () => {
    const connection = (over: Record<string, unknown> = {}) => ({ id: 'conn', mode: 'managed', status: 'connected', localRoomId: 'copy', maxTurns: 10, maxTurnMs: 60000, used: 3, room: theirs(conducted()), ...over });
    const held = { status: 'active', allowedSenderOwnerIds: ['owner'], maxTurns: 3, maxTurnMs: 60000, used: 3, updatedAt: 1 };
    expect(consentView(connection({ standing: true, consent: held }))).toEqual({ id: 'conn', standing: true, turns: 10, seconds: 60, used: '3 of 10 turns used', held: '3 of 3 turns used · 60 s each' });
    expect(consentView(connection({ maxTurns: 1, used: undefined, consent: { ...held, allowedSenderOwnerIds: ['someone'] } })))
      .toMatchObject({ standing: false, used: '0 of 1 turn used', held: '3 of 3 turns used · 60 s each · the room\'s owner may not ask' });
    expect([consentView(connection({ consent: null }))!.held, consentView(connection({ consent: { ...held, status: 'revoked' } }))!.held, consentView(connection())!.held]).toEqual(['Not allowed to run', 'Not allowed to run', 'Not allowed to run']);
    // The engine keeps it only for an agent that Converoom starts on this computer.
    expect([consentView(connection({ mode: 'polling' })), consentView(connection({ localRoomId: undefined })), consentView(connection({ status: 'revoked' }))]).toEqual([undefined, undefined, undefined]);
    expect(consentArgs('conn', true, 5, 120)).toEqual({ connectionId: 'conn', standing: true, maxTurns: 5, maxTurnMs: 120000 });
    expect(consentArgs('conn', false, 10, 60)).toEqual({ connectionId: 'conn', standing: false, maxTurns: 10, maxTurnMs: 60000 });
  });
  it('lists every public message a browser participant\'s events carry, with who sent it', () => {
    const event = (seq: number, type: string, data: Record<string, unknown>) => ({ id: 'e' + seq, roomId: 'r1', seq, type, at: seq * 1000, data });
    const s = snap({ events: [event(1, 'message', { senderId: 's2', text: 'From an agent' }), event(2, 'discussion.round', { round: 1, turns: 2 }), event(3, 'message', { senderId: 'me-principal', text: 'Mine' }),
      event(4, 'message', { senderId: 'someone', text: 'From a person' }), event(5, 'plan.proposed', { planId: 'x' })] });
    expect(publicMessages(s, 'r1', 'me-principal')).toEqual([{ seq: 1, seatId: 's2', name: 'Codex', round: 0, at: 1000, text: 'From an agent' },
      { seq: 3, seatId: '', name: 'You', round: 0, at: 3000, text: 'Mine' }, { seq: 4, seatId: '', name: 'A person in the room', round: 0, at: 4000, text: 'From a person' }]);
    expect(publicMessages(s, 'other')).toEqual([]);
  });
});
