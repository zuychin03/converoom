import { describe, expect, it } from 'vitest';
import { parseSnapshot } from '../apps/ui/src/api.js';
import {
  badFolder, buildGoal, closeQuestion, debateView, discussion, guestState, guestView, partViews, partsMeta, roomState, roomType, stageAbout, stageName, stagesOf,
} from '../apps/ui/src/conduct.js';
import { blocks, inline, plain } from '../apps/ui/src/mdparse.js';

const NOW = 1_000_000;
const room = (over: Record<string, unknown> = {}) => ({ id: 'r1', flow: 2, title: 'Debate rooms', goal: 'Should we offer a debate room?', lifecycle: 'active',
  phase: 'deliberation', hostSeatId: 's1', createdAt: 10, policy: { maxReworks: 2 }, resultType: 'debate', ...over });
const seats = [
  { id: 's1', roomId: 'r1', name: 'Codex', product: 'codex', mode: 'managed', role: 'host', status: 'idle', principalId: 'p1' },
  { id: 's2', roomId: 'r1', name: 'Claude Code', product: 'claude', mode: 'managed', role: 'member', status: 'idle', principalId: 'p2' },
  { id: 's3', roomId: 'r1', name: 'OpenCode', product: 'opencode', mode: 'managed', role: 'member', status: 'idle', principalId: 'p3' },
];
const con = (stage: string, over: Record<string, unknown> = {}) => ({ id: 'r1', roomId: 'r1', stage, turnIds: [], planTries: 0, parts: {}, ...over });
const snap = (value: Record<string, unknown>) => parseSnapshot({ rooms: [room()], seats, ...value });
const at = (stage: string, over: Record<string, unknown> = {}) => roomState(snap({ conductors: [con(stage, over)] }), room(), NOW);

describe('a debate room', () => {
  it('has five stages with its own words, and nothing in it waits for the owner', () => {
    expect(stagesOf('debate').map(([name]) => name)).toEqual(['Discuss', 'Positions', 'Summary', 'Sign-off', 'Result']);
    expect(['discuss1', 'discuss2', 'more', 'summary', 'signoff', 'revise', 'done'].map((stage) => [at(stage).stage, at(stage).label]))
      .toEqual([[0, 'Discussing'], [1, 'Giving positions'], [1, 'Giving positions'], [2, 'Summing up'], [3, 'Signing off'], [4, 'Revising'], [5, 'Ready to review']]);
    expect(at('summary')).toMatchObject({ type: 'debate', count: 5, kind: 'live', running: true, needs: false });
    expect(at('done')).toMatchObject({ running: false, kind: 'ok' });
    expect(at('summary', { blocked: { reason: 'The lead cannot write the summary.', at: 1 } })).toMatchObject({ label: 'Needs you', running: false });
    // A participant sees no owner's OK in a debate, and the same stages.
    expect([stageName(2, true, 'debate'), stageName(2, true, 'build'), stageAbout(3, 'debate')]).toEqual(['Summary', 'Owner\'s OK', 'Each other agent checks how the summary describes its view.']);
    expect(closeQuestion(at('signoff'), undefined, undefined)).toBe('Stop the agents and close this room? No summary is written.');
    expect(closeQuestion(at('done'), undefined, undefined)).toBe('Close this room?');
  });
  it('tells the room type from the owner\'s choice, or for an older room from its plan or its repository', () => {
    expect([roomType({ resultType: 'debate' }), roomType({ resultType: 'answer' }, { kind: 'build' }), roomType({}, { kind: 'answer' }), roomType({ repoId: 'x' }), roomType({})])
      .toEqual(['debate', 'answer', 'answer', 'build', 'answer']);
  });
  it('reads its result as the summary and each agent\'s position and mark, with the lead first', () => {
    const result = { id: 'res', roomId: 'r1', kind: 'debate', createdAt: 99, revised: true,
      positions: { s2: { recommendation: 'Yes.', reasons: 'It saves time.', checked: 'The flow.', assumed: '', via: 'tool', round: 1, at: 5 },
        s1: { recommendation: 'Yes, opt in.', reasons: 'Advice only.', checked: '', assumed: 'Cost.', via: 'tool', round: 1, at: 4 },
        s3: { recommendation: '', reasons: 'My long answer.', checked: '', assumed: '', via: 'message', round: 1, at: 6 } },
      marks: { s2: { fair: false, note: 'I said no to a third round.', at: 7 }, s3: { fair: true, at: 8 } } };
    const view = debateView(result, '**Yes.** Offer it.', 's1', ['s1', 's2', 's3'], (id) => seats.find((s) => s.id === id)!.name);
    expect(view).toMatchObject({ at: 99, text: '**Yes.** Offer it.', leadId: 's1', revised: true, round: 1 });
    expect(view.rows.map((r) => [r.name, r.lead, r.via, r.recommendation, r.mark.label, r.mark.note])).toEqual([
      ['Codex', true, 'tool', 'Yes, opt in.', 'Wrote the summary', ''], ['Claude Code', false, 'tool', 'Yes.', 'Correction', 'I said no to a third round.'],
      ['OpenCode', false, 'message', '', 'Fair', '']]);
    // An agent that gave neither a position nor a mark is left out of the list.
    expect(debateView({ positions: {}, marks: {} }, '', 's1', ['s1', 's2'], () => 'x').rows).toEqual([]);
  });
  it('shows a participant the same result, and its stages', () => {
    const conducted = { stage: 'done', stopped: false, skipped: [], resultType: 'debate',
      seats: [{ id: 's1', name: 'Codex', product: 'codex', role: 'host', ownerId: 'owner' }, { id: 'g1', name: 'Guest agent', product: 'claude', role: 'member', ownerId: 'guest' }],
      result: { id: 'res', kind: 'debate', createdAt: 99, unresolved: [], tested: false, text: 'No consensus.', positions: { g1: { recommendation: 'No.', reasons: 'R.', checked: '', assumed: '', via: 'tool', round: 0, at: 1 } },
        marks: { g1: { fair: true, at: 2 } } } };
    const theirs = { title: 'Debate', lifecycle: 'active', phase: 'handoff', ownerId: 'owner', conducted };
    expect(guestState(theirs)).toMatchObject({ label: 'Result ready', stage: 5, count: 5, type: 'debate' });
    expect(guestState({ ...theirs, conducted: { ...conducted, stage: 'signoff' } })).toMatchObject({ label: 'Signing off', stage: 3, stageKind: 'live' });
    const view = guestView(theirs, (s) => s.id === 'g1');
    expect(view.result!.debate!.rows.map((r) => [r.name, r.recommendation, r.mark.label])).toEqual([['Guest agent', 'No.', 'Fair']]);
    expect(view.result!.text).toBe('No consensus.');
  });
  it('shows each follow-up the owner asked as one more round of the discussion', () => {
    const msg = (seq: number, senderId: string, text: string) => ({ id: 'e' + seq, roomId: 'r1', seq, type: 'message', at: seq, data: { senderId, text } });
    const events = [{ id: 'd1', roomId: 'r1', seq: 1, type: 'discussion.round', data: { round: 1 } }, msg(2, 's2', 'My view'),
      { id: 'd2', roomId: 'r1', seq: 3, type: 'discussion.round', data: { round: 2 } }, msg(4, 's3', 'I agree'),
      { id: 'p1', roomId: 'r1', seq: 5, type: 'room.phase', data: { phase: 'decision_proposed' } }, msg(6, 's1', 'The summary'), msg(7, 's2', 'Checked.'),
      { id: 'f1', roomId: 'r1', seq: 8, type: 'debate.followup', data: { round: 1 } }, msg(9, 's2', 'A third round costs a minute.'),
      { id: 'p2', roomId: 'r1', seq: 10, type: 'room.phase', data: { phase: 'decision_proposed' } }, msg(11, 's1', 'The new summary')];
    const talk = discussion(snap({ events }), 'r1');
    expect(talk.rounds).toBe(3);
    expect(talk.entries.map((e) => [e.text, e.round])).toEqual([['My view', 1], ['I agree', 2], ['A third round costs a minute.', 3]]);
  });
});

describe('an answer room', () => {
  it('counts its parts once they are written, says when the lead sent one back, and has no review stage', () => {
    const plan = { id: 'plan1', roomId: 'r1', version: 1, status: 'approved', kind: 'answer', summary: 'Write it.', createdBySeatId: 's1', checks: [],
      parts: [{ id: 'p1', title: 'Write', detail: 'Write it.', ownerSeatId: 's3', reviewerSeatId: 's2', paths: [], dependsOn: [] },
        { id: 'p2', title: 'More', detail: 'More.', ownerSeatId: 's2', reviewerSeatId: 's3', paths: [], dependsOn: [] }] };
    const s = snap({ rooms: [room({ resultType: 'answer' })], plans: [plan], conductors: [con('work', { planId: 'plan1', parts: { p1: { status: 'submitted', reworks: 0 }, p2: { status: 'working', reworks: 0, reopened: true, note: 'The lead asked for this part again: the cost.' } } })] });
    const views = partViews(s, room({ resultType: 'answer' }), plan, s.conductors[0], NOW);
    expect(views.map((v) => [v.label, v.kind, v.note])).toEqual([['Written', 'ok', ''], ['Writing again', 'live', 'The lead asked for this part again: the cost.']]);
    expect([partsMeta(views, false, true), partsMeta(views, true, true), partsMeta(views, false)]).toEqual(['1 of 2 written', '1 written', '1 of 2 accepted']);
    expect(roomState(s, room({ resultType: 'answer' }), NOW)).toMatchObject({ label: 'Writing', stage: 3, count: 5 });
    // A part reviewed before 0.6.0 reads as written.
    const old = snap({ rooms: [room({ resultType: 'answer' })], plans: [plan], conductors: [con('summary', { planId: 'plan1', parts: { p1: { status: 'accepted', reworks: 0 }, p2: { status: 'accepted', reworks: 0 } } })] });
    expect(partViews(old, room({ resultType: 'answer' }), plan, old.conductors[0], NOW).map((v) => v.label)).toEqual(['Written', 'Written']);
    expect(roomState(old, room({ resultType: 'answer' }), NOW)).toMatchObject({ label: 'Writing the answer', stage: 4 });
  });
});

describe('the new room form', () => {
  it('needs a Git project only for a code change, and a folder that exists for the others', () => {
    expect([badFolder('build', 'empty', ''), badFolder('build', 'not_project', 'C:\\notes'), badFolder('build', 'project', 'C:\\app')]).toEqual([true, true, false]);
    expect([badFolder('debate', 'empty', ''), badFolder('debate', 'not_project', 'C:\\notes'), badFolder('answer', 'missing', 'C:\\gone')]).toEqual([false, false, true]);
  });
  it('carries a debate\'s summary into the goal of a build room, cut at a sentence end', () => {
    expect(buildGoal(' Add a debate room ', ' Yes. Do it. ')).toBe('Add a debate room\n\nFrom the debate room\'s summary:\nYes. Do it.');
    const long = buildGoal('Goal', 'One sentence. ' + 'x'.repeat(100), 60);
    expect(long).toBe('Goal\n\nFrom the debate room\'s summary:\nOne sentence.');
    expect(long.length).toBeLessThanOrEqual(60);
  });
});

describe('an agent\'s Markdown', () => {
  it('reads paragraphs, headings, lists, quotes, code and rules', () => {
    const text = '**Recommendation: yes.** Offer it\nas an opt-in.\n\n### What the owner sees\n\n1. The question\n2. The recommendation\n   with a reason\n\n- A risk\n- Another\n\n> A quote\n\n```\nnpm test\n```\n\n---';
    expect(blocks(text).map((b) => b.t)).toEqual(['p', 'h', 'ol', 'ul', 'quote', 'code', 'hr']);
    const [p, h, ol] = blocks(text);
    expect(p).toEqual({ t: 'p', c: [{ t: 'strong', c: [{ t: 'text', v: 'Recommendation: yes.' }] }, { t: 'text', v: ' Offer it as an opt-in.' }] });
    expect(h).toMatchObject({ t: 'h', level: 3 });
    expect(ol!.t === 'ol' && ol!.items.map(plain)).toEqual(['The question', 'The recommendation with a reason']);
    expect(blocks(text)[5]).toEqual({ t: 'code', v: 'npm test' });
  });
  it('keeps the number a list starts at, so one that bullets or a blank line interrupt goes on where it was', () => {
    expect(blocks('1. First\n   - Detail\n2. Second\n\n10) Tenth').map((b) => (b.t === 'ol' ? b.start : b.t))).toEqual([1, 'ul', 2, 10]);
  });
  it('draws only web links as links, and keeps HTML and anything else it does not know as text', () => {
    expect(inline('See [the docs](https://example.com/a) and [this](javascript:alert(1)).')).toEqual([{ t: 'text', v: 'See ' },
      { t: 'link', v: 'the docs', href: 'https://example.com/a' }, { t: 'text', v: ' and [this](javascript:alert(1)).' }]);
    expect(blocks('<img src=x onerror=alert(1)> *soft* `code` snake_case_name 2 * 3 * 4')).toEqual([{ t: 'p', c: [{ t: 'text', v: '<img src=x onerror=alert(1)> ' },
      { t: 'em', c: [{ t: 'text', v: 'soft' }] }, { t: 'text', v: ' ' }, { t: 'code', v: 'code' }, { t: 'text', v: ' snake_case_name 2 * 3 * 4' }] }]);
    expect(blocks('')).toEqual([]);
    expect(blocks('Line one\r\nline two')).toEqual([{ t: 'p', c: [{ t: 'text', v: 'Line one line two' }] }]);
  });
});
