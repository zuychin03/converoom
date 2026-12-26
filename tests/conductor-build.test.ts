import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import { scopeDigest } from '../packages/store/src/index.js';
import { ConveroomError, type Actor, type Conductor, type Event, type Plan, type Room, type RoomResult, type Runtime, type Seat, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let dir: string, donor: string, runtime: Runtime, room: Room, lead: Seat, second: Seat, third: Seat;
// The stand-in agents: what each builder writes, what each reviewer decides, and which turns fail or hang.
type Work = (cwd: string, task: string, product: string) => Promise<void>;
let work: Work, verdicts: Record<string, ('accept' | 'reject')[]>, fail: (product: string, task: string) => string | undefined, hang: (product: string, task: string) => boolean;
// Reviewers that end their turn without a verdict.
let mute: (product: string) => boolean;
let plan: () => ToolArgs, tasks: { product: string; task: string }[], coding: number, most: number, release: () => void;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: 'owner' });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const events = (type: string) => store().events(room.id, 0, 2000).filter((e: Event) => e.type === type);
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const asked = (product: string, part: string) => tasks.filter((t) => t.product === product && t.task.includes(part));
const git = async (...args: string[]) => (await run('git', args, donor)).output.trim();
const passes = { executable: process.execPath, args: ['-e', 'process.exit(require("fs").readFileSync("a.txt","utf8").includes("BROKEN")?1:0)'], timeoutMs: 20000 };
const twoParts = (): ToolArgs => ({ type: 'build', summary: 'Change each file.', checks: [passes],
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['a.txt'] },
    { id: 'p2', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['b.txt'] }] });
const onePart = (): ToolArgs => ({ type: 'build', summary: 'Change one file.', checks: [passes],
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['a.txt'] }] });

beforeEach(async () => {
  work = async (cwd, task) => writeFile(join(cwd, task.includes('"Alpha"') ? 'a.txt' : 'b.txt'), 'changed\n');
  verdicts = {}; fail = () => undefined; hang = () => false; mute = () => false; plan = twoParts; tasks = []; coding = 0; most = 0; release = () => {};
  dir = await mkdtemp(join(tmpdir(), 'converoom-build-'));
  donor = join(dir, 'donor');
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await writeFile(join(donor, 'b.txt'), 'b\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  await boot();
});
// Starts Converoom on the test's data folder, again after a stop in a test that restarts it.
async function boot() {
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10,
    startSession: async (product, cwd) => ({ id: 'fixture-' + product, product, capabilities: [],
      prompt: async (text: string) => {
        const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
        tasks.push({ product, task });
        if (task.includes('plan_submit')) {
          await call('plan_submit', { roomId: room.id, ...plan() }, agentOf(seat));
          return 'The plan is submitted.';
        }
        if (task.includes('review_verdict')) {
          if (mute(product)) return 'I looked at it.';
          // A reviewer still at work until its turn is stopped, which then ends with no verdict.
          if (hang(product, task)) {
            await new Promise<void>((resolve) => { release = resolve; });
            return 'Stopped before a verdict.';
          }
          const manifestId = /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict = (verdicts[product] ?? []).shift() ?? 'accept';
          await call('review_verdict', { roomId: room.id, manifestId, verdict, reason: verdict === 'accept' ? 'Sound.' : 'Use upper case.' }, agentOf(seat));
          return 'Decided: ' + verdict;
        }
        if (/Change only these paths/.test(task)) {
          most = Math.max(most, ++coding);
          try {
            const reason = fail(product, task);
            if (reason !== 'before') await work(cwd, task, product);
            if (hang(product, task)) await new Promise<void>((resolve) => { release = resolve; });
            if (reason) throw reason === 'crash' ? new Error('The agent stopped') : new ConveroomError('vendor_turn_failed', 'Usage limit reached');
          } finally {
            coding--;
          }
          return 'Built.';
        }
        return 'Answer from ' + product;
      }, cancel: async () => release(), close: async () => true }) });
}
afterEach(async () => {
  vi.unstubAllEnvs();
  release();
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function open(policy: ToolArgs = {}, extra: ToolArgs = {}, approve = true) {
  const repo = await call('repo_register', { path: donor });
  room = await call<Room>('room_create', { goal: 'Change the files', workflow: 'coding', repoId: repo.id,
    seats: [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }], ...extra });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1, ...policy } });
  const seats = store().list<Seat>('seat', { roomId: room.id });
  lead = seats.find((s) => s.product === 'codex')!; second = seats.find((s) => s.product === 'cursor')!; third = seats.find((s) => s.product === 'claude')!;
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
  if (!approve) return;
  const [proposed] = store().list<Plan>('plan', { roomId: room.id }).filter((p) => p.status === 'proposed');
  await call('plan_approve', { roomId: room.id, planId: proposed!.id, digest: proposed!.digest });
}
// A stopped room reports where it stopped instead of only timing out.
const finished = () => expect.poll(() => {
  const con = conductor();
  if (con.blocked || Object.values(con.parts).some((p) => p.status === 'waiting')) throw new Error('The room stopped: ' + JSON.stringify({ blocked: con.blocked, parts: con.parts }));
  return con.stage;
}, { timeout: 110000, interval: 100 }).toBe('done');
const result = () => store().list<RoomResult>('result', { roomId: room.id }).sort((a, b) => a.createdAt - b.createdAt).at(-1)!;

it('builds an approved plan\'s parts at once, checks and reviews each, and delivers one new branch with no further step from the owner', async () => {
  // Each builder stays at work until the other has started, as two real agents overlap, however long a clone takes on this machine.
  // It gives up after 30 seconds, which parts built one after the other would reach.
  work = async (cwd, task) => {
    for (const until = Date.now() + 30000; most < 2 && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(cwd, task.includes('"Alpha"') ? 'a.txt' : 'b.txt'), 'changed\n');
  };
  await open();
  await finished();
  expect(most).toBe(2);
  expect(asked('cursor', 'Build your part. Part "Alpha"')).toHaveLength(1);
  expect(asked('claude', 'Build your part. Part "Beta"')).toHaveLength(1);
  expect(asked('claude', 'Review part "Alpha"')).toHaveLength(1);
  expect(asked('cursor', 'Review part "Beta"')).toHaveLength(1);
  expect(conductor().parts).toMatchObject({ p1: { status: 'accepted', reworks: 0, review: 'diff' }, p2: { status: 'accepted', reworks: 0, review: 'diff' } });
  expect(conductor()).not.toHaveProperty('hold');
  const delivered = result();
  expect(delivered).toMatchObject({ kind: 'build', branch: 'converoom/' + room.id.slice(0, 4) + '-change-the-files', unresolved: [], tested: true });
  // R46: the lead is told where the work is, so its result names the branch instead of guessing that nothing was committed.
  expect(asked('codex', 'Write the room\'s result')[0]!.task).toContain('Converoom has committed the accepted work as one commit on a new local branch, ' +
    delivered.branch + ', in the project folder. The owner\'s own working folder is unchanged. Name the branch, and do not say the work is uncommitted.' +
    ' Converoom itself ran the plan\'s checks on the combined parts, in its own copy: ' + delivered.checks![0]!.command + ' passed. Say so under how it was checked.');
  // The combined review's reason and the commit message are built from each part's record.
  expect(events('candidate.accepted').map((e) => e.data.reason)).toEqual(['2 of 2 parts accepted: 2 reviewed by reading the change. The combined checks passed.']);
  expect(await git('log', '-1', '--format=%B', String(delivered.branch)))
    .toBe('Change the files\n\nParts and how each was reviewed:\n- Alpha: reviewed by reading the change\n- Beta: reviewed by reading the change');
  expect(store().get<Turn>('turn', delivered.turnId)).toMatchObject({ seatId: lead.id, status: 'completed' });
  // The branch holds both parts as one commit on the owner's commit; the owner's folder and branch are as they were.
  expect(await git('show', delivered.branch + ':a.txt')).toBe('changed');
  expect(await git('show', delivered.branch + ':b.txt')).toBe('changed');
  expect(await git('rev-parse', String(delivered.branch))).toBe(delivered.commit);
  expect(await git('rev-parse', delivered.branch + '~1')).toBe(await git('rev-parse', 'main'));
  expect(await git('branch', '--show-current')).toBe('main');
  expect(await git('status', '--porcelain')).toBe('');
  expect(await readFile(join(donor, 'a.txt'), 'utf8')).toBe('a\n');
  expect(store().get<Room>('room', room.id)!.phase).toBe('handoff');
  // The owner was asked nothing after the plan: every turn and tool request was granted by a standing rule.
  expect(store().list<ToolArgs>('permission', { roomId: room.id }).every((p) => p.status === 'granted' && p.grantedBy !== 'owner')).toBe(true);
  expect(events('part.status').map((e) => e.data.status)).toEqual(expect.arrayContaining(['working', 'submitted', 'reviewing', 'accepted']));
  // Only the reviewer the plan names may give a verdict.
  const manifestId = conductor().parts.p1!.manifestId;
  await expect(call('review_verdict', { roomId: room.id, manifestId, verdict: 'accept', reason: 'Late.' }, agentOf(lead))).rejects.toMatchObject({ code: 'reviewer' });
  await expect(call('review_verdict', { roomId: room.id, manifestId, verdict: 'accept', reason: 'Mine.' }, owner)).rejects.toMatchObject({ code: 'agent_required' });
}, 120000);

it('builds a code change with no discussion, the lead planning from the project, and plans one after a single round', async () => {
  await open({}, { discussionRounds: 0 });
  await finished();
  expect(tasks.filter((t) => /^Round (one|two)/.test(t.task))).toHaveLength(0);
  expect(asked('codex', 'plan_submit')[0]!.task).toMatch(/^This room has no discussion: .* If the room has a project folder, read it first/);
  expect(events('discussion.round')).toHaveLength(0);
  expect(result()).toMatchObject({ kind: 'build', branch: 'converoom/' + room.id.slice(0, 4) + '-change-the-files', tested: true });
  expect(conductor().parts).toMatchObject({ p1: { status: 'accepted' }, p2: { status: 'accepted' } });

  tasks = [];
  await open({}, { discussionRounds: 1 }, false);
  expect(tasks.filter((t) => /^Round one/.test(t.task))).toHaveLength(3);
  expect(tasks.filter((t) => /^Round two/.test(t.task))).toHaveLength(0);
  expect(asked('codex', 'plan_submit')).toHaveLength(1);
}, 120000);

it('names the branch and its commit from a long Markdown goal by whole words', async () => {
  plan = onePart;
  await open({}, { goal: '## Add two independent helpers to wordtools, as two parts, each in its own files: countSentences(text) and more\n\nThe rest.' });
  expect(room.title).toBe('Add two independent helpers to wordtools, as two parts, each in its own files');
  await finished();
  const delivered = result();
  expect(delivered.branch).toBe('converoom/' + room.id.slice(0, 4) + '-add-two-independent-helpers-to');
  expect(await git('log', '-1', '--format=%s', String(delivered.branch))).toBe(room.title);
}, 120000);

it('sends a rejected part and a part with failing checks back to its builder in a copy of the rejected work, and leaves out a part still rejected after two rounds', async () => {
  plan = onePart;
  verdicts = { claude: ['reject', 'accept'] };
  // What each turn found in a.txt before it wrote. The second rework first leaves the rejected file as it was.
  const seen: string[] = [];
  let turn = 0;
  work = async (cwd) => {
    seen.push(await readFile(join(cwd, 'a.txt'), 'utf8'));
    await writeFile(join(cwd, 'a.txt'), ['BROKEN\n', 'lower\n', 'lower\n', 'UPPER\n'][turn++] ?? 'UPPER\n');
  };
  await open();
  await finished();
  // First the checks failed, then the reviewer rejected, then it was accepted: two rework rounds. Each rework started from the
  // rejected file, and a turn that left the rejected change as it was changed no files.
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', reworks: 2 });
  expect(seen).toEqual(['a\n', 'BROKEN\n', 'lower\n', 'lower\n']);
  expect(asked('cursor', 'Rework your part')).toHaveLength(2);
  expect(asked('cursor', 'Rework your part')[0]!.task).toContain('This folder already holds the change that was rejected');
  expect(asked('cursor', 'Rework your part')[0]!.task).toContain('The checks did not pass');
  expect(asked('cursor', 'Rework your part')[1]!.task).toContain('Use upper case.');
  // Every turn is a new session, so the one after a turn that changed nothing is told again what the review asked for.
  expect(asked('cursor', 'Your last turn changed no files.').map((t) => t.task.endsWith('\nReason: Use upper case.'))).toEqual([true]);
  expect(await git('show', result().branch + ':a.txt')).toBe('UPPER');
  // Only a task whose last submission was rejected can start from it.
  const [accepted] = store().list<{ id: string }>('task', { roomId: room.id });
  await expect(call('task_claim', { roomId: room.id, taskId: accepted!.id, seatId: second.id, keepRejected: true }))
    .rejects.toMatchObject({ code: 'invalid_argument' });

  verdicts = { claude: ['reject', 'reject', 'reject'] };
  work = async (cwd) => writeFile(join(cwd, 'a.txt'), 'try ' + turn++ + '\n');
  await open();
  await finished();
  expect(conductor().parts.p1).toMatchObject({ status: 'unresolved', reworks: 2 });
  expect(conductor().parts.p1!.note).toMatch(/Still not accepted after 2 rework rounds/);
  // With no accepted part there is nothing to test, and the lead is told so.
  expect(result()).toMatchObject({ unresolved: ['p1'], tested: false });
  expect(result().branch).toBeUndefined();
  expect(asked('codex', 'These parts were not finished, so say so plainly: Alpha.')).toHaveLength(1);
  expect(asked('codex', 'No part was accepted, so there is no branch and Converoom ran no checks on a combined result.')).toHaveLength(1);
}, 240000);

it('repeats no build step when Converoom restarts after a command and before the room recorded it, and makes one branch', async () => {
  plan = onePart;
  await open({}, {}, false);
  // Converoom stops once after each of these commands, before the room records what the command returned. verification_request
  // stops while it runs instead: its entry is left as started, as a crash in the middle of the checks leaves it.
  const left = ['profile_register', 'task_plan', 'task_claim', 'task_submit', 'verification_request', 'integration_prepare', 'candidate_review',
    'candidate_export_branch'];
  const stops: string[] = [];
  let stopped: (name: string) => void = () => {};
  const watch = () => {
    const real = runtime.core.dispatch;
    runtime.core.dispatch = async (a, n, x) => {
      if (!String(x.clientKey).startsWith('conductor:') || n !== left[0]) return real(a, n, x);
      left.shift();
      if (n === 'verification_request')
        store().put('command', a.principalId + ':' + n + ':' + String(x.clientKey), { hash: scopeDigest(x), status: 'working', startedAt: Date.now() });
      else await real(a, n, x);
      stopped(n);
      return new Promise<never>(() => {});
    };
    return new Promise<string>((resolve) => { stopped = resolve; });
  };
  // The next stop, or the reason the room stopped instead.
  const next = async (stop: Promise<string>) => {
    for (const end = Date.now() + 90000; Date.now() < end;) {
      const name = await Promise.race([stop, new Promise<undefined>((resolve) => setTimeout(resolve, 100))]);
      if (name) return name;
      const con = conductor();
      if (con.blocked || Object.values(con.parts).some((p) => p.status === 'waiting')) throw new Error('The room stopped: ' + JSON.stringify(con.blocked ?? con.parts));
    }
    throw new Error('Converoom did not reach ' + left[0]);
  };
  let stop = watch();
  const [proposed] = store().list<Plan>('plan', { roomId: room.id }).filter((p) => p.status === 'proposed');
  await call('plan_approve', { roomId: room.id, planId: proposed!.id, digest: proposed!.digest });
  while (left.length) {
    stops.push(await next(stop));
    await runtime.stop();
    await boot();
    stop = watch();
    // A command that was running when Converoom stopped may or may not have finished, so the room stops for the owner. Try again
    // runs it again.
    if (stops.at(-1) === 'verification_request') {
      await expect.poll(() => conductor().blocked?.reason, { timeout: 30000 })
        .toBe('Converoom stopped while a build step was running, so it is not known whether that step finished. Try again runs it again.');
      await call('conductor_retry', { roomId: room.id });
    }
  }
  await finished();
  expect(stops).toEqual(['profile_register', 'task_plan', 'task_claim', 'task_submit', 'verification_request', 'integration_prepare', 'candidate_review',
    'candidate_export_branch']);
  // Each step was done once: one profile, one task, one clone, one submission and one run of its checks, one combined candidate
  // accepted once, and one branch with one commit.
  const [manifest, ...more] = store().list<{ id: string }>('manifest', { roomId: room.id });
  expect([store().list('profile').length, store().list('task', { roomId: room.id }).length, store().list('attempt', { roomId: room.id }).length, more.length])
    .toEqual([1, 1, 1, 0]);
  expect(store().list<{ manifestId?: string }>('verification', { roomId: room.id }).filter((v) => v.manifestId === manifest!.id)).toHaveLength(1);
  expect(store().list('candidate', { roomId: room.id })).toHaveLength(1);
  expect([events('candidate.accepted').length, events('candidate.exported').length]).toEqual([1, 1]);
  expect(asked('cursor', 'Build your part.')).toHaveLength(1);
  expect(asked('claude', 'Review part "Alpha"')).toHaveLength(1);
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', reworks: 0, review: 'diff' });
  const branch = result().branch!;
  expect(await git('branch', '--list', 'converoom/*')).toBe(branch);
  expect(await git('rev-list', '--count', 'main..' + branch)).toBe('1');
  // The checks left as started are named for the owner to clear.
  expect((await call<{ command: string }[]>('interrupted_command_list')).map((e) => e.command)).toEqual(['verification_request']);
}, 240000);

it('stops a review at the owner\'s word, asks that reviewer no more and holds the branch for the owner', async () => {
  plan = onePart;
  hang = (product, task) => product === 'claude' && task.includes('Review part "Alpha"');
  await open();
  await expect.poll(() => conductor().parts.p1?.status, { timeout: 60000, interval: 100 }).toBe('reviewing');
  const turnId = conductor().parts.p1!.reviewTurnId!;
  await expect.poll(() => store().get<Turn>('turn', turnId)?.status, { timeout: 30000, interval: 50 }).toBe('running');
  // Only the room owner stops a review, and only one under way.
  await expect(call('review_skip', { roomId: room.id, partId: 'p1' }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await expect(call('review_skip', { roomId: room.id, partId: 'p9' })).rejects.toMatchObject({ code: 'stage' });
  await call('review_skip', { roomId: room.id, partId: 'p1' });
  await expect(call('review_skip', { roomId: room.id, partId: 'p1' })).rejects.toMatchObject({ code: 'stage' });
  await expect.poll(() => conductor().hold, { timeout: 60000, interval: 100 }).toMatchObject({ parts: ['p1'] });
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', review: 'none', unreviewed: true, reviewSkipped: true });
  expect(store().get<Turn>('turn', turnId)?.status).toBe('cancelled');
  expect(asked('claude', 'Review part "Alpha"')).toHaveLength(1);
  expect(asked('claude', 'ended without a verdict')).toHaveLength(0);
  expect(events('review.skipped')).toMatchObject([{ data: { partId: 'p1', turnId } }]);
  expect(events('review.submitted').map((e) => e.data.reason)).toEqual(['Accepted without a review: the room owner stopped the review. The checks passed.']);
}, 120000);

it('says that nothing was tested when the plan has no checks, to the reviewer, in the record and to the lead', async () => {
  plan = () => ({ ...onePart(), checks: [] });
  mute = (product) => product === 'claude';
  await open();
  await expect.poll(() => conductor().hold, { timeout: 60000, interval: 100 }).toMatchObject({ parts: ['p1'] });
  const reviews = asked('claude', 'review_verdict').map((t) => t.task);
  expect(reviews).toHaveLength(2);
  for (const task of reviews) {
    expect(task).toContain('The plan has no checks, so the part is not tested.');
    expect(task).not.toContain('checks passed');
  }
  expect(events('review.submitted').map((e) => e.data.reason))
    .toEqual(['Accepted without a review: the reviewer gave no verdict in two turns. The plan has no checks, so the part is not tested.']);
  await call('result_export_anyway', { roomId: room.id });
  await finished();
  expect(result()).toMatchObject({ tested: false });
  const untested = 'The plan has no checks, so Converoom itself tested nothing. Say so plainly, and if an agent ran tests of its own, say which agent ran them.';
  const [bare] = asked('codex', 'Write the room\'s result');
  expect(bare!.task).toContain(untested);
  expect(bare!.task).toContain('No agent reviewed these parts, so say so plainly: Alpha.');
  // The lead is told the same when the part was reviewed.
  mute = () => false; tasks = [];
  await open();
  await finished();
  const [reviewed] = asked('codex', 'Write the room\'s result');
  expect(reviewed!.task).toContain(untested);
  expect(reviewed!.task).not.toContain('No agent reviewed');
}, 120000);

it('holds the branch when no agent reviewed a part, makes it only at the owner\'s word, and drops that part\'s work on a request for changes', async () => {
  // The reviewer of Alpha ends both of its turns without a verdict, so Alpha is accepted on its checks alone.
  mute = (product) => product === 'claude';
  const held = async () => {
    await expect.poll(() => conductor().hold, { timeout: 110000, interval: 100 }).toMatchObject({ parts: ['p1'] });
    expect(conductor()).toMatchObject({ stage: 'work', parts: { p1: { status: 'accepted', review: 'none', unreviewed: true }, p2: { status: 'accepted', review: 'diff' } } });
    expect(asked('claude', 'Your last turn ended without a verdict on part "Alpha"')).toHaveLength(1);
  };
  await open();
  await held();
  // Nothing goes on while it waits: no branch, no result, no review of the combined result.
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(conductor().stage).toBe('work');
  expect(await git('branch', '--list', 'converoom/*')).toBe('');
  expect(store().list<RoomResult>('result', { roomId: room.id })).toEqual([]);
  expect(events('candidate.accepted')).toEqual([]);
  expect(events('result.held').map((e) => e.data.parts)).toEqual([['p1']]);
  // Only the room owner makes the branch anyway, and only while a result waits.
  await expect(call('result_export_anyway', { roomId: room.id }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await call('result_export_anyway', { roomId: room.id });
  await expect(call('result_export_anyway', { roomId: room.id })).rejects.toMatchObject({ code: 'stage' });
  await finished();
  expect(conductor()).toMatchObject({ exportAnyway: { by: owner.principalId } });
  expect(events('result.export_anyway')).toMatchObject([{ data: { parts: ['p1'] } }]);
  expect(events('candidate.accepted').map((e) => e.data.reason)).toEqual(['2 of 2 parts accepted: 1 reviewed by reading the change, 1 not reviewed. ' +
    'The owner chose to make the branch without a review of every part. The combined checks passed.']);
  expect(await git('log', '-1', '--format=%B', String(result().branch))).toBe('Change the files\n\nParts and how each was reviewed:\n' +
    '- Alpha: not reviewed\n- Beta: reviewed by reading the change\n\nThe owner made this branch without a review of every part.');
  expect(asked('codex', 'No agent reviewed these parts; they were accepted on their checks alone, so say so plainly: Alpha.')).toHaveLength(1);

  // Asked for changes instead, the lead plans again. Beta's reviewed work is carried over and Alpha's is not.
  tasks = [];
  await open();
  await held();
  await call('result_request_changes', { roomId: room.id, comment: 'Review Alpha properly' });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
  expect(conductor()).not.toHaveProperty('hold');
  expect(conductor().carried).toEqual(['v1-p2']);
  expect(asked('codex', 'No agent reviewed these parts of the last plan, so their work was dropped and the new plan must do them again: Alpha.')).toHaveLength(1);
  expect(await git('branch', '--list', 'converoom/' + room.id.slice(0, 4) + '*')).toBe('');

  // A reviewed part built on top of the unreviewed one is dropped with it, since its work starts from that work.
  tasks = [];
  plan = () => {
    const both = twoParts();
    return { ...both, parts: (both.parts as ToolArgs[]).map((p) => (p.id === 'p2' ? { ...p, dependsOn: ['p1'] } : p)) };
  };
  await open();
  await held();
  await call('result_request_changes', { roomId: room.id, comment: 'Review Alpha properly' });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
  expect(conductor().carried).toEqual([]);
  expect(asked('codex', 'No agent reviewed these parts of the last plan, or they build on one that no agent reviewed, so their work was dropped ' +
    'and the new plan must do them again: Alpha; Beta.')).toHaveLength(1);
}, 300000);

it('lets a plan timer approve a build plan only when the owner approved each of its checks by hand for this folder before', async () => {
  plan = onePart;
  const proposed = () => store().get<Plan>('plan', conductor().planId!)!, command = [process.execPath, ...passes.args].join(' ');
  // Nothing was approved here yet, so the timer does not start and the plan says which checks kept it off.
  await open({}, { planTimerMs: 60000 }, false);
  expect(proposed()).not.toHaveProperty('autoApproveAt');
  expect(proposed().unapprovedChecks).toEqual([command]);
  runtime.core.conductor.advance(room.id, Date.now() + 120000);
  expect(conductor().stage).toBe('approval');
  await call('plan_approve', { roomId: room.id, planId: proposed().id, digest: proposed().digest });
  await finished();
  // The owner approved that check by hand, so the next room on this folder with the same check approves itself when its timer ends.
  await open({}, { planTimerMs: 60000 }, false);
  expect(proposed().autoApproveAt).toBeGreaterThan(Date.now() + 50000);
  expect(proposed()).not.toHaveProperty('unapprovedChecks');
  runtime.core.conductor.advance(room.id, Date.now() + 61000);
  expect(proposed()).toMatchObject({ status: 'approved', approvedBy: 'runtime', timer: true });
  await finished();
  // A plan with one more check, never approved here, waits again and names only that check.
  const extra = { executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 20000 };
  plan = () => ({ ...onePart(), checks: [passes, extra] });
  await open({}, { planTimerMs: 60000 }, false);
  expect(proposed()).not.toHaveProperty('autoApproveAt');
  expect(proposed().unapprovedChecks).toEqual([process.execPath + ' -e process.exit(0)']);
}, 240000);

it('continues a turn stopped at the limit, hands over when the builder runs out of usage, and waits for the owner on anything else', async () => {
  plan = onePart;
  // Stopped at the turn limit: the work is kept, and the same builder gets one more turn in the same clone.
  let hung = false;
  hang = () => !hung && (hung = true);
  await open({ maxTurnMs: 1500 });
  await finished();
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', continued: true });
  expect(asked('cursor', 'Your last turn was stopped at the turn limit')).toHaveLength(1);

  // Out of usage: another agent that is neither the builder nor the reviewer takes the part over.
  tasks = [];
  fail = (product) => (product === 'cursor' ? 'quota' : undefined);
  await open();
  await finished();
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', handedOver: true, seatId: lead.id });
  expect(asked('codex', 'You are taking this part over from another agent.')).toHaveLength(1);
  expect(events('attempt.taken_over')).toHaveLength(1);

  // Out of usage in a rework turn before it changed anything: the agent taking over starts from the rejected work as well.
  tasks = [];
  verdicts = { claude: ['reject'] };
  const held: string[] = [];
  work = async (cwd, _task, product) => {
    held.push(product + ': ' + await readFile(join(cwd, 'a.txt'), 'utf8'));
    await writeFile(join(cwd, 'a.txt'), product === 'cursor' ? 'first\n' : 'second\n');
  };
  fail = (product, task) => (product === 'cursor' && task.includes('Rework your part') ? 'before' : undefined);
  await open();
  await finished();
  expect(held).toEqual(['cursor: a\n', 'codex: first\n']);
  expect(asked('codex', 'You are taking this part over from another agent.').map((t) => t.task.includes('\nReason: Use upper case.'))).toEqual([true]);
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', handedOver: true, reworks: 1 });
  expect(await git('show', result().branch + ':a.txt')).toBe('second');
  work = async (cwd, task) => writeFile(join(cwd, task.includes('"Alpha"') ? 'a.txt' : 'b.txt'), 'changed\n');

  // Any other failure waits for the owner on that part; the owner lets it carry on.
  tasks = [];
  let crashed = false;
  fail = () => (!crashed && (crashed = true) ? 'crash' : undefined);
  await open();
  await expect.poll(() => conductor().parts.p1?.status, { timeout: 60000 }).toBe('waiting');
  expect(conductor().parts.p1!.note).toBe('The agent stopped');
  await expect(call('conductor_retry', { roomId: room.id, partId: 'p9' })).rejects.toMatchObject({ code: 'stage' });
  await call('conductor_retry', { roomId: room.id, partId: 'p1' });
  await finished();
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted' });
  expect(asked('cursor', 'Carry on with your part. The work done so far is in this folder. Part "Alpha"')).toHaveLength(1);
}, 300000);

it('stops a builder that changes nothing or reaches outside its part, and builds a requested change on top of the accepted work', async () => {
  plan = onePart;
  // No files changed in two turns: the part waits for the owner.
  work = async () => {};
  await open();
  await expect.poll(() => conductor().parts.p1?.status, { timeout: 60000 }).toBe('waiting');
  expect(conductor().parts.p1!.note).toBe('Its builder changed no files in two turns.');
  expect(asked('cursor', 'Your last turn changed no files.')).toHaveLength(1);

  // A change outside the part's paths cannot be submitted: the builder undoes it in the same clone.
  tasks = [];
  let first = true;
  work = async (cwd) => {
    await writeFile(join(cwd, 'a.txt'), 'changed\n');
    await writeFile(join(cwd, 'b.txt'), first ? 'not mine\n' : 'b\n');
    first = false;
  };
  await open();
  await finished();
  expect(asked('cursor', 'Your changes reach outside this part\'s paths')).toHaveLength(1);
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', reworks: 1 });
  const before = result();
  expect(await git('show', before.branch + ':b.txt')).toBe('b');

  // The owner asks for a change: no new discussion, a new plan, and its builder starts from the accepted work.
  // The lead's first turn for that plan fails, and the second is told the same.
  tasks = [];
  let failed = false;
  plan = () => {
    if (!failed) { failed = true; throw new Error('The agent stopped'); }
    return { type: 'build', summary: 'Change the other file.', checks: [passes],
      parts: [{ id: 'p1', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['b.txt'] }] };
  };
  let seen = '';
  work = async (cwd) => {
    seen = await readFile(join(cwd, 'a.txt'), 'utf8');
    await writeFile(join(cwd, 'b.txt'), 'second change\n');
  };
  await expect(call('result_request_changes', { roomId: room.id, comment: 'Change b.txt too' }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await call('result_request_changes', { roomId: room.id, comment: 'Change b.txt too' });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
  expect(tasks.filter((t) => /^Round (one|two)/.test(t.task))).toHaveLength(0);
  const replans = asked('codex', 'asks for changes: "Change b.txt too"').map((t) => t.task);
  expect(replans.map((task) => task.startsWith('Your last turn ended without a plan. '))).toEqual([false, true]);
  for (const task of replans) expect(task).toContain('The work accepted under the last plan is already in the copy of the project each builder gets, so plan only what must change.');
  const [next] = store().list<Plan>('plan', { roomId: room.id }).filter((p) => p.status === 'proposed');
  expect(next).toMatchObject({ version: 2 });
  await call('plan_approve', { roomId: room.id, planId: next!.id, digest: next!.digest });
  await finished();
  expect(seen).toBe('changed\n');
  const after = result();
  expect(after.branch).toBe(before.branch + '-v2');
  expect(await git('show', after.branch + ':a.txt')).toBe('changed');
  expect(await git('show', after.branch + ':b.txt')).toBe('second change');
  expect(await git('status', '--porcelain')).toBe('');
}, 240000);

// Most projects name their check as npm test, and on Windows npm is two launcher scripts and no program of its own.
it.skipIf(process.platform !== 'win32')('runs a check whose command is a launcher script on Windows, as npm is', async () => {
  const bin = join(dir, 'bin');
  await mkdir(bin);
  // The pair npm puts beside a tool. The .cmd is never run, so it fails on purpose; the .ps1 is the check. Like npm's own
  // launcher it reads its input to the end first, so it only finishes when the runner closes that input.
  await writeFile(join(bin, 'roomcheck.cmd'), '@exit /b 1' + String.fromCharCode(10));
  await writeFile(join(bin, 'roomcheck.ps1'), '$input | Out-Null; if ((Get-Content a.txt -Raw) -match "BROKEN") { exit 1 } else { exit 0 }' + String.fromCharCode(10));
  vi.stubEnv('PATH', bin + delimiter + (process.env.PATH ?? ''));
  plan = () => ({ ...onePart(), checks: [{ executable: 'roomcheck', args: [], timeoutMs: 30000 }] });
  await open();
  await finished();
  expect(conductor().parts).toMatchObject({ p1: { status: 'accepted' } });
  expect(result()).toMatchObject({ branch: expect.stringMatching(/^converoom\//) });
}, 180000);
