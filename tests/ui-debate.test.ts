import { describe, expect, it } from 'vitest';
import { parseSnapshot } from '../apps/ui/src/api.js';
import {
  badFolder, buildGoal, closeQuestion, debateView, discussion, guestState, guestView, partViews, partsMeta, roomState, roomType, stageAbout, stageName, stagesOf,
} from '../apps/ui/src/conduct.js';
import { firstLine, plain, read, type Block } from '../apps/ui/src/mdparse.js';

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
    expect(closeQuestion(at('signoff'), undefined, undefined)).toBe('Stop the agents and close this room? No summary will be written.');
    expect(closeQuestion(at('done'), undefined, undefined)).toBe('Close this room?');
    // One more round after a summary: that summary stays.
    expect([closeQuestion(at('more'), undefined, {}), closeQuestion(at('done'), undefined, {})])
      .toEqual(['Stop the agents and close this room? No new summary will be written. The last result stays in this room.', 'Close this room?']);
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
      ['OpenCode', false, 'message', '', 'Accurate summary', '']]);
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
    expect(view.result!.debate!.rows.map((r) => [r.name, r.recommendation, r.mark.label])).toEqual([['Guest agent', 'No.', 'Accurate summary']]);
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
  const body = (text: string) => read(text).body, words = (b?: Block) => (b && 'c' in b && b.t !== 'quote' && b.t !== 'alert' && b.t !== 'fold' ? plain(b.c) : '');
  const line = (text: string) => { const b = body(text)[0]; return b?.t === 'p' ? b.c : []; };
  const t = (v: string) => ({ t: 'text', v });
  it('reads paragraphs, headings, lists, quotes, code and rules', () => {
    const text = '**Recommendation: yes.** Offer it.\n\n### What the owner sees\n\n1. The question\n2. The recommendation\n   with a reason\n\n- A risk\n- Another\n\n> A quote\n\n```ts\nnpm test\n```\n\n---\n\nTitle\n===';
    const all = body(text);
    expect(all.map((b) => b.t)).toEqual(['p', 'h', 'ol', 'ul', 'quote', 'code', 'hr', 'h']);
    expect(all[0]).toEqual({ t: 'p', c: [{ t: 'strong', c: [t('Recommendation: yes.')] }, t(' Offer it.')] });
    expect([all[1], all[7]]).toMatchObject([{ level: 3 }, { level: 1 }]);
    expect(all[2]!.t === 'ol' && all[2].items.map((item) => words(item.c[0]))).toEqual(['The question', 'The recommendation with a reason']);
    expect(all[5]).toEqual({ t: 'code', lang: 'ts', v: 'npm test' });
    expect(body('')).toEqual([]);
  });
  it('keeps a list inside another, the number a list starts at, and the boxes of a task list', () => {
    const [list] = body('3. First\n   - Detail\n     1. Deeper\n4. Second');
    if (list?.t !== 'ol') throw new Error('no list');
    expect([list.start, list.items.length, list.items[0]!.c.map((b) => b.t)]).toEqual([3, 2, ['p', 'ul']]);
    expect(list.items[0]!.c[1]).toMatchObject({ t: 'ul', items: [{ c: [{ t: 'p' }, { t: 'ol' }] }] });
    const [tasks] = body('- [x] Measured\n- [ ] Not tried\n- Plain');
    expect(tasks?.t === 'ul' && tasks.items.map((item) => item.done)).toEqual([true, false, undefined]);
  });
  // An agent ends a line where it means one to end. Text wrapped by hand at one width is a paragraph.
  it('ends a line where the agent did, unless the text was wrapped by hand', () => {
    expect(line('Line one\r\nline two')).toEqual([t('Line one'), { t: 'br' }, t('line two')]);
    const wrapped = 'The first load takes most of the time, and the thumbnail step is what\nmost of that goes into, so it is the part that I would change before the\nothers.';
    expect(line(wrapped)).toEqual([t(wrapped.replaceAll('\n', ' '))]);
  });
  it('draws only web links as links, and keeps HTML and anything else it does not know as text', () => {
    expect(line('See [the **docs**](https://example.com/a), https://example.com/b and [this](javascript:alert(1)).')).toEqual([t('See '),
      { t: 'link', href: 'https://example.com/a', c: [t('the '), { t: 'strong', c: [t('docs')] }] }, t(', '),
      { t: 'link', href: 'https://example.com/b', c: [t('https://example.com/b')] }, t(' and this.')]);
    expect(line('See <img src=x onerror=alert(1)> *soft* ' + '`code`' + ' snake_case_name 2 * 3 * 4')).toEqual([t('See <img src=x onerror=alert(1)> '), { t: 'em', c: [t('soft')] }, t(' '),
      { t: 'code', v: 'code' }, t(' snake_case_name 2 * 3 * 4')]);
    expect(body('<script>alert(1)</script>')).toEqual([{ t: 'code', lang: 'html', v: '<script>alert(1)</script>' }]);
    expect(line('H<sub>2</sub>O and <kbd>Ctrl</kbd> but <b onclick="x">not this</b>')).toEqual([t('H'), { t: 'sub', c: [t('2')] }, t('O and '), { t: 'kbd', c: [t('Ctrl')] },
      t(' but <b onclick="x">not this</b>')]);
  });
  it('loads no picture from the web: it names it with a link, and draws only one that is in the text itself', () => {
    expect(line('![A chart](https://example.com/a.png)')).toEqual([{ t: 'link', href: 'https://example.com/a.png', c: [t('A chart')] }]);
    expect(line('![Dot](data:image/png;base64,AAAA)')).toEqual([{ t: 'image', src: 'data:image/png;base64,AAAA', alt: 'Dot' }]);
    expect(line('![Page](data:text/html;base64,AAAA)')).toEqual([t('Page')]);
  });
  // Seen in a live room: Antigravity links every file it names.
  it('draws a link to a file as the file\'s name, since the address opens nothing on the page', () => {
    expect(line('In [src/words.js](file:///C:/work/src/words.js) and [the test](test/words.test.js#L4).')).toEqual([t('In '), { t: 'code', v: 'src/words.js' }, t(' and the test.')]);
    expect(line('[`words.js`](file:///C:/work/words.js#L12)')).toEqual([{ t: 'code', v: 'words.js:12' }]);
    expect(line('rows[0](a.b) and [1] (note)')).toEqual([t('rows0 and [1] (note)')]);
  });
  it('reads a table, with the side each column keeps to, and the text around it', () => {
    const [p, table, end] = body('Ratings:\n\n| Category | Rating | |\n|:--|--:|:-:|\n| Type | **8** | a |\n| `a \\| b` | 9 | b | more |\n| Words |\n\nDone');
    expect([p!.t, table!.t, end!.t]).toEqual(['p', 'table', 'p']);
    if (table!.t !== 'table') throw new Error('no table');
    expect(table.head.map(plain)).toEqual(['Category', 'Rating', '']);
    expect(table.align).toEqual(['left', 'right', 'center']);
    expect(table.rows.map((row) => row.map(plain))).toEqual([['Type', '8', 'a'], ['a | b', '9', 'b'], ['Words']]);
    // A line above the table with no blank line between them is still text.
    expect(body('Ratings:\n| A | B |\n|--|--|\n| 1 | 2 |').map((b) => b.t)).toEqual(['p', 'table']);
    expect(body('a | b\nc | d').map((b) => b.t)).toEqual(['p']);
  });
  it('stays quick, and never fails, with text that is nested without end, never closed, or a table of short rows', () => {
    const size = 60000, fill = (piece: string) => piece.repeat(Math.floor(size / piece.length));
    const depth = (list: Block[]): number => Math.max(0, ...list.map((b) => 1 + ('items' in b ? Math.max(0, ...b.items.map((item) => depth(item.c))) : b.t === 'quote' || b.t === 'fold' ? depth(b.c) : 0)));
    const start = performance.now();
    for (const mark of ['>', '> ', '- ', '1. ', '> - ']) expect(depth(body(fill(mark) + 'end')), mark).toBeLessThan(40);
    for (const gap of ['', '\n\n']) expect(depth(body(fill('<details>' + gap) + fill('</details>' + gap)))).toBeLessThan(40);
    expect(words(body(fill('x <b>'))[0])).toBe(fill('x <b>'));
    expect(body(fill('<details>\n\n')).every((b) => b.t === 'code')).toBe(true);
    const cells = Array.from({ length: 1000 }, () => 'a').join('|'), table = body(`${cells}\n${cells.replaceAll('a', '-')}\n` + fill('|a\n'))[0]!;
    expect(table.t === 'table' && table.rows.length > 10000 && table.rows.every((row) => row.length === 1)).toBe(true);
    // Before this, one of these took ten seconds and another stopped the page.
    expect(performance.now() - start).toBeLessThan(8000);
  });
  it('reads alerts, folds and notes', () => {
    const [alert, quote] = body('> [!WARNING]\n> Back it up first.\n>\n> - Twice\n\ntext\n\n> [!OTHER]\n> A quote').filter((b) => b.t !== 'p');
    expect(alert).toMatchObject({ t: 'alert', kind: 'warning', c: [{ t: 'p', c: [t('Back it up first.')] }, { t: 'ul' }] });
    expect(quote!.t).toBe('quote');
    const [fold, after] = body('<details>\n<summary>The <b>log</b></summary>\n\n- One\n\n<details><summary>Inner</summary>\n\nDeep\n\n</details>\n\n</details>\n\nAfter');
    expect(fold).toMatchObject({ t: 'fold', open: false, title: [t('The '), { t: 'strong' }], c: [{ t: 'ul' }, { t: 'fold', title: [t('Inner')] }] });
    expect(words(after)).toBe('After');
    const doc = read('First[^b], second[^a], first again[^b], and none[^c].\n\n[^a]: Note a\n[^b]: Note b, see[^d]\n[^d]: Note d\n[^z]: Never named');
    expect(doc.body[0]).toMatchObject({ c: [t('First'), { t: 'note', n: 1 }, t(', second'), { t: 'note', n: 2 }, t(', first again'), { t: 'note', n: 1 }, t(', and none[^c].')] });
    expect(doc.notes.map((note) => words(note[0]))).toEqual(['Note b, see', 'Note a', 'Note d']);
  });
  it('reads a formula in each way agents write one, and no price, path or shell variable as one', () => {
    expect(line('So $a^2$ and \\(b_1\\) hold')).toEqual([t('So '), { t: 'math', v: 'a^2', wide: false }, t(' and '), { t: 'math', v: 'b_1', wide: false }, t(' hold')]);
    for (const text of ['$$\nx = 1\n$$', '$$x = 1$$', '\\[x = 1\\]', '```math\nx = 1\n```']) expect(body(text)).toEqual([{ t: 'math', v: 'x = 1' }]);
    for (const text of ['It costs $5 to $10 a month', 'Set $HOME and $PATH first', 'US$20 or A$30', 'A lone $ sign', '$100k and $1.5m', '`$a$` stays code'])
      expect([text, line(text).some((p) => p.t === 'math'), plain(line(text))]).toEqual([text, false, text.replaceAll('`', '')]);
    expect(body('```sh\necho $a $b$\n```')).toEqual([{ t: 'code', lang: 'sh', v: 'echo $a $b$' }]);
  });
  it('gives a line without room for formatting the words alone', () => {
    expect(firstLine('## **Ship** it\n\nafter `npm test` [passes](https://example.com)')).toBe('Ship it after npm test passes'.replace('it after', 'itafter'));
  });
});
