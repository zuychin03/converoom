import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import { openStore } from '../packages/store/src/open.js';
import type { Attempt } from '../packages/workspace/src/index.js';
import { ConveroomError, type Actor, type Conductor, type Plan, type Room, type RoomResult, type Runtime, type Seat, type ToolArgs,
  type Turn } from '../packages/shared/src/contracts.js';

// What a stop, a crash or a long wait leaves of a build, and how the room goes on from it. The agents are stand-ins, and the clock is
// moved on in place of waiting.
const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const TEAM = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }];
const MIN = 60000, LATE = 45 * MIN, soon = { timeout: 15000 }, built = { timeout: 45000 };
type Seats = { cursor: Seat; claude: Seat };
let dir: string, donor: string, head: string, runtime: Runtime, room: Room, ahead: number;
// The plan the lead submits, which turns wait until they are let go or stopped, and whose agent is slow to start or cannot start.
let plan: (s: Seats) => ToolArgs, hold: (task: string) => boolean, slowStart: boolean, failStart: (product: string) => boolean;
// How many reviews still reject. A builder changes its rejected work only when it is told what the review asked for.
let rejects: number;
// Whether a builder changes the other file as well, which it undoes only when it is told to.
let strays: boolean;
// What each builder found in its file, what each agent was asked, and how many now wait in a turn or in their start.
let found: string[], tasks: { product: string; task: string }[], waiting: number, starting: number, gates: Set<() => void>;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const part = (id = 'p1') => conductor().parts[id]!;
const attempt = (id?: string) => store().get<Attempt>('attempt', String(id))!;
const attempts = () => store().list<Attempt>('attempt', { roomId: room.id });
const turn = (id?: string) => store().get<Turn>('turn', String(id))!;
const open = (id?: string) => attempt(id).leaseExpiresAt > Date.now();
const asked = (text: string) => tasks.filter((t) => t.task.includes(text));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const git = async (...args: string[]) => (await run('git', args, donor)).output.trim();
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const building = (task: string) => /Change only these paths/.test(task);
const check = (script = 'process.exit(0)') => ({ executable: process.execPath, args: ['-e', script], timeoutMs: 20000 });
const alpha = (s: Seats) => ({ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: s.cursor.id, reviewerSeatId: s.claude.id, paths: ['a.txt'] });
const beta = (s: Seats, by: keyof Seats) => ({ id: 'p2', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: s[by].id,
  reviewerSeatId: s[by === 'claude' ? 'cursor' : 'claude'].id, paths: ['b.txt'] });
const onePart = (s: Seats): ToolArgs => ({ type: 'build', summary: 'Change one file.', checks: [check()], parts: [alpha(s)] });
const twoParts = (by: keyof Seats) => (s: Seats): ToolArgs => ({ type: 'build', summary: 'Change both files.', checks: [check()], parts: [alpha(s), beta(s, by)] });
const letGo = () => { hold = () => false; slowStart = false; for (const gate of gates) gate(); gates.clear(); };

async function boot() {
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10, startSession: async (product, cwd, _approve, _env, discussion) => {
    if (!discussion && failStart(product)) throw Object.assign(new Error('Native initialisation failed'), { stopped: true });
    if (!discussion && slowStart) { starting++; await new Promise<void>((resolve) => gates.add(resolve)); starting--; }
    let release = () => {}, stopped = false;
    return { id: 'fixture-' + product, product, capabilities: [],
      prompt: async (text: string) => {
        const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
        const file = join(cwd, task.includes('"Beta"') ? 'b.txt' : 'a.txt');
        tasks.push({ product, task });
        if (building(task)) found.push(await readFile(file, 'utf8'));
        if (hold(task)) {
          if (building(task)) await writeFile(file, 'half done\n');
          waiting++;
          await new Promise<void>((resolve) => { release = resolve; gates.add(resolve); });
          waiting--;
        } else await sleep(20);
        if (stopped) throw new ConveroomError('cancelled', 'Stopped at the cancel request');
        if (task.includes('plan_submit')) {
          const seats = store().list<Seat>('seat', { roomId: seat.roomId }), of = (p: string) => seats.find((s) => s.product === p)!;
          await call('plan_submit', { roomId: seat.roomId, ...plan({ cursor: of('cursor'), claude: of('claude') }) }, agentOf(seat));
          return 'The plan is submitted.';
        }
        if (task.includes('review_verdict')) {
          const [verdict, reason] = rejects-- > 0 ? ['reject', 'Use upper case.'] : ['accept', 'Sound.'];
          await call('review_verdict', { roomId: seat.roomId, manifestId: /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict, reason }, agentOf(seat));
          return 'Decided.';
        }
        if (building(task)) {
          if (strays) await writeFile(join(cwd, 'b.txt'), task.includes('Undo every change outside them') ? 'b\n' : 'not mine\n');
          await writeFile(file, task.includes('Use upper case.') ? 'CHANGED\n' : 'changed\n');
          return 'Built.';
        }
        return 'Both files are changed.';
      },
      cancel: async () => { stopped = true; release(); }, close: async () => true };
  } });
}
beforeEach(async () => {
  const real = Date.now.bind(Date);
  ahead = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
  plan = onePart; hold = () => false; slowStart = false; failStart = () => false; rejects = 0; strays = false; found = []; tasks = []; waiting = 0; starting = 0; gates = new Set();
  dir = await mkdtemp(join(tmpdir(), 'converoom-recovery-'));
  donor = join(dir, 'donor');
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await writeFile(join(donor, 'b.txt'), 'b\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  head = await git('rev-parse', 'HEAD');
  await boot();
});
afterEach(async () => {
  letGo();
  await runtime?.stop();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function build(policy: ToolArgs = {}) {
  const repo = await call('repo_register', { path: donor });
  room = await call<Room>('room_create', { goal: 'Change the files', workflow: 'coding', repoId: repo.id, discussionRounds: 0, seats: TEAM });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1, ...policy } });
  await expect.poll(() => conductor().stage, built).toBe('approval');
  const proposed = store().get<Plan>('plan', conductor().planId!)!;
  await call('plan_approve', { roomId: room.id, planId: proposed.id, digest: proposed.digest });
}
// Converoom is stopped with Ctrl+C, or cut off as `change` leaves its records, and started again that much later.
async function restart(later: number, change?: () => Promise<void>) {
  await runtime.stop();
  letGo();
  await change?.();
  ahead += later;
  await boot();
}
const carryOn = (partId = 'p1', args: ToolArgs = {}) => call('conductor_retry', { roomId: room.id, partId, ...args });
const tryAgain = () => call('conductor_retry', { roomId: room.id });
const blocked = () => expect.poll(() => conductor().blocked?.reason, built);
// Looks until the room is done, and ends at once when it stops or a part waits for the owner.
async function finished() {
  const state = () => ({ stage: conductor().stage, blocked: conductor().blocked?.reason, waits: Object.values(conductor().parts).filter((p) => p.status === 'waiting').map((p) => p.note) });
  await expect.poll(() => { const now = state(); return now.stage === 'done' || !!now.blocked || now.waits.length > 0; }, built).toBe(true);
  expect(state()).toEqual({ stage: 'done', blocked: undefined, waits: [] });
}
// The room made one branch, which holds these files, and left the project folder as it was.
async function made(files: Record<string, string>) {
  expect((await git('branch', '--list', 'converoom/*', '--format=%(refname:short)')).split('\n')).toEqual([conductor().branch]);
  for (const [name, text] of Object.entries(files)) expect(await git('show', conductor().branch + ':' + name)).toBe(text);
  expect([await git('status', '--porcelain'), await git('rev-parse', 'HEAD'), await git('branch', '--show-current')]).toEqual(['', head, 'main']);
}

it('keeps a stopped builder\'s work open to carry on, however long Converoom is off and however long the owner takes', async () => {
  hold = building;
  await build();
  await expect.poll(() => waiting, built).toBe(1);
  const { attemptId } = part();
  await restart(LATE);
  await expect.poll(() => part().status, soon).toBe('waiting');
  expect(part().note).toBe('Converoom stopped while its agent was working on this part. The work it had done is kept in its copy.');
  expect(turn(part().turnId)).toMatchObject({ status: 'cancelled', cutShort: true });
  await expect.poll(() => open(attemptId), soon).toBe(true);
  // Converoom runs on, and the owner comes back later still.
  ahead += LATE;
  await expect.poll(() => open(attemptId), soon).toBe(true);
  // An agent that cannot start again costs the work nothing.
  failStart = () => true;
  await carryOn();
  await expect.poll(() => part().note, soon).toBe('Native initialisation failed');
  failStart = () => false;
  await carryOn();
  await finished();
  expect(asked('Carry on with your part.')).toHaveLength(1);
  expect(found).toEqual(['a\n', 'half done\n']);
  expect(part()).toMatchObject({ status: 'accepted', attemptId });
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

it('tells a builder again to undo what it changed outside its part, when a stop cut short the turn that was to undo it', async () => {
  strays = true;
  hold = (task) => task.includes('Undo every change outside them');
  await build();
  await expect.poll(() => waiting, built).toBe(1);
  await restart(LATE);
  await expect.poll(() => part().status, soon).toBe('waiting');
  await carryOn();
  await finished();
  const [again] = asked('Carry on with your part.');
  expect(again!.task).toContain('The changes so far reach outside this part\'s paths, so they cannot be submitted. Undo every change outside them.');
  // It cost one rework round and not a second, and the word is gone with the work that was handed in.
  expect(part()).toMatchObject({ status: 'accepted', reworks: 1 });
  expect(part()).not.toHaveProperty('outside');
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

// Another room reserves Beta's path at the moment that part is claimed, which stops the room, and Alpha's builder finishes after that.
async function builtWhileStopped() {
  const dispatch = runtime.core.dispatch;
  let refused = false;
  runtime.core.dispatch = async (actor, name, args) => {
    if (name === 'task_claim' && String(args.taskId).endsWith('p2') && !refused) {
      refused = true;
      throw new ConveroomError('resource_conflict', 'Source scopes reserved by another attempt', 409);
    }
    return dispatch(actor, name, args);
  };
  await build();
  await blocked().toBe('Source scopes reserved by another attempt');
  await expect.poll(() => waiting, soon).toBe(1);
  letGo();
  await expect.poll(() => attempt(part().attemptId).status, soon).toBe('completed');
  return part().attemptId!;
}

it('goes on from a stop on one part with the work another part had finished, however late Try again comes', async () => {
  plan = twoParts('claude');
  hold = (task) => building(task) && task.includes('"Alpha"');
  const first = await builtWhileStopped();
  ahead += LATE;
  await expect.poll(() => open(first), soon).toBe(true);
  await tryAgain();
  await finished();
  expect(part()).toMatchObject({ status: 'accepted', attemptId: first });
  expect(asked('Build your part. Part "Alpha"')).toHaveLength(1);
  await made({ 'a.txt': 'changed', 'b.txt': 'changed' });
}, 120000);

it('starts a part in the copy made for it once its agent is free, though the agent\'s other part took over an hour', async () => {
  plan = twoParts('cursor');
  hold = (task) => building(task) && task.includes('"Alpha"');
  await build({ maxTurnMs: 180 * MIN });
  await expect.poll(() => waiting, built).toBe(1);
  await expect.poll(() => part('p2').status, built).toBe('working');
  const second = part('p2').attemptId;
  ahead += 61 * MIN;
  await expect.poll(() => open(second), soon).toBe(true);
  letGo();
  await finished();
  expect(part('p2')).toMatchObject({ status: 'accepted', attemptId: second });
  await made({ 'a.txt': 'changed', 'b.txt': 'changed' });
}, 120000);

it('starts a part again in a fresh copy when Converoom stopped before its agent had begun', async () => {
  slowStart = true;
  await build();
  await expect.poll(() => starting, built).toBe(1);
  const first = part().attemptId;
  // The stop waits for the start it cuts short.
  const stopping = runtime.stop();
  await sleep(50);
  letGo();
  await stopping;
  await restart(LATE);
  await expect.poll(() => part().status, soon).toBe('waiting');
  expect(part().note).toBe('Converoom stopped before its agent had begun this part.');
  await carryOn();
  await finished();
  expect(attempt(first).status).toBe('released');
  expect(part().attemptId).not.toBe(first);
  expect(found).toEqual(['a\n']);
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

it('tries a part again each time the owner carries it on after its agent could not start, and leaves it out only when told to', async () => {
  plan = twoParts('claude');
  failStart = (product) => product === 'claude';
  await build();
  const failed = async (not?: string) => {
    await expect.poll(() => (part('p2').attemptId === not ? '' : part('p2').status), built).toBe('waiting');
    expect(part('p2').note).toBe('Native initialisation failed');
    return part('p2').attemptId!;
  };
  const first = await failed();
  await carryOn('p2');
  const second = await failed(first);
  expect([attempt(first).status, attempt(second).status]).toEqual(['released', 'quarantined']);
  // The owner signs the agent in, and the part is built.
  failStart = () => false;
  await carryOn('p2');
  await finished();
  expect(attempts().map((at) => at.status).sort()).toEqual(['released', 'released', 'submitted', 'submitted']);
  await made({ 'a.txt': 'changed', 'b.txt': 'changed' });

  // In another room the owner leaves such a part out, and the room ends with the other part's work.
  await call('room_close', { roomId: room.id });
  await run('git', ['branch', '-D', conductor().branch!], donor);
  failStart = (product) => product === 'claude';
  await build();
  await failed();
  await expect.poll(() => part().status, built).toBe('accepted');
  await carryOn('p2', { leaveOut: true });
  expect(part('p2')).toMatchObject({ status: 'unresolved', note: 'Native initialisation failed. The owner left it out of the result.' });
  await expect(carryOn('p2', { leaveOut: true })).rejects.toMatchObject({ code: 'stage' });
  await finished();
  expect(store().list<RoomResult>('result', { roomId: room.id })[0]).toMatchObject({ unresolved: ['p2'] });
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 180000);

it('claims a part again when Converoom stopped while its copy was being made', async () => {
  await build();
  await expect.poll(() => attempts()[0]?.status, { timeout: 45000, interval: 2 }).toBe('provisioning');
  await restart(MIN);
  await blocked().toMatch(/Try again runs it again\.$/);
  const cut = attempts()[0]!.id;
  await tryAgain();
  await finished();
  expect(attempt(cut).status).toBe('released');
  expect(attempts()).toHaveLength(2);
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

it('builds a part in a fresh copy when Converoom was cut off just after making one and came back over an hour later', async () => {
  const dispatch = runtime.core.dispatch;
  let claimed = 0;
  runtime.core.dispatch = async (actor, name, args) => {
    const out = await dispatch(actor, name, args);
    if (name === 'task_claim') { claimed++; await new Promise(() => {}); }
    return out;
  };
  await build();
  await expect.poll(() => claimed, built).toBe(1);
  expect(part().status).toBe('pending');
  await restart(61 * MIN);
  await finished();
  expect(attempts().map((at) => at.status).sort()).toEqual(['released', 'submitted']);
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

// The records as they stand now, for a Converoom that ends without a stop: put back after the stop, as an earlier daemon left them.
async function crashAs(change: (at: Attempt, t: Turn) => [Attempt, Turn], id = 'p1') {
  const at = attempt(part(id).attemptId), t = turn(part(id).turnId), gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => gone.once('exit', resolve));
  const boot = { pid: gone.pid!, id: 'an-earlier-daemon', at: Date.now() - MIN };
  return async () => {
    const [nextAttempt, nextTurn] = change(at, t), records = openStore(join(dir, 'data'));
    records.put('attempt', at.id, nextAttempt);
    records.put('turn', t.id, { ...nextTurn, boot, workers: [{ pid: boot.pid, at: boot.at }] });
    records.close();
  };
}

it('keeps the work of a builder that a crash cut off, and carries it on once its agent is known to have stopped', async () => {
  hold = building;
  await build();
  const cutOff = async () => {
    await expect.poll(() => waiting, built).toBe(1);
    await expect.poll(() => part().status, soon).toBe('working');
    const { attemptId, turnId } = part();
    await restart(LATE, await crashAs((at, t) => [at, t]));
    await expect.poll(() => turn(turnId).stopConfirmed?.how, soon).toBe('gone');
    await expect.poll(() => part().note, soon)
      .toBe('Converoom stopped while its agent was working on this part. Its agent is confirmed stopped, and the work it had done is kept in its copy.');
    expect(turn(turnId)).toMatchObject({ status: 'uncertain', cutShort: true });
    ahead += LATE;
    await expect.poll(() => open(attemptId), soon).toBe(true);
    return attemptId;
  };
  // Twice, in the same copy.
  const attemptId = await cutOff();
  hold = building;
  await carryOn();
  expect(await cutOff()).toBe(attemptId);
  await carryOn();
  await finished();
  expect(found).toEqual(['a\n', 'half done\n', 'half done\n']);
  // Every turn is a new session, so each request says all that the first one did.
  const [first, ...later] = asked('Part "Alpha"').filter((t) => building(t.task)).map((t) => t.task);
  expect(first).toContain('answer with a short account of what you changed');
  const again = first!.replace('Build your part.', 'Carry on with your part. The work done so far is in this folder.');
  expect(later).toEqual([again, again]);
  expect(part()).toMatchObject({ status: 'accepted', attemptId });
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

it('tells a builder again what the review asked for when a stop cut its rework off', async () => {
  rejects = 1;
  hold = (task) => task.startsWith('Rework your part.');
  await build();
  await expect.poll(() => waiting, built).toBe(1);
  await restart(LATE);
  await expect.poll(() => part().status, soon).toBe('waiting');
  await carryOn();
  await finished();
  const [first, rework, next, ...more] = tasks.filter((t) => building(t.task)).map((t) => t.task);
  const notes = rework!.slice(rework!.indexOf('\n\nRework requested by review'));
  expect(notes).toMatch(/\nReason: Use upper case\.$/);
  expect(next).toBe(first!.replace('Build your part.', 'Carry on with your part. The work done so far is in this folder.') + notes);
  expect(more).toEqual([]);
  expect(part()).toMatchObject({ status: 'accepted', reworks: 1 });
  await made({ 'a.txt': 'CHANGED', 'b.txt': 'b' });
}, 120000);

it('hands in the work of a builder that had finished when a crash cut off the saving of its copy', async () => {
  plan = twoParts('claude');
  hold = (task) => building(task) && task.includes('"Alpha"');
  const first = await builtWhileStopped();
  await restart(LATE, await crashAs((at, t) => [{ ...at, status: 'checkpointing' }, t]));
  await tryAgain();
  await expect.poll(() => part().status, soon).toBe('waiting');
  expect(part().note).toBe('Its clone could not be read after the turn.');
  await carryOn();
  await finished();
  expect(part()).toMatchObject({ status: 'accepted', attemptId: first });
  expect(tasks.filter((t) => building(t.task) && t.task.includes('"Alpha"'))).toHaveLength(1);
  await made({ 'a.txt': 'changed', 'b.txt': 'changed' });
}, 120000);

it('runs the checks again and asks a review again after a stop in either, however late', async () => {
  plan = (s) => ({ ...onePart(s), checks: [check('setTimeout(() => process.exit(0), 1500)')] });
  await build();
  await expect.poll(() => part().status, built).toBe('submitted');
  await sleep(700);
  await restart(LATE);
  await blocked().toMatch(/Try again runs it again\.$/);
  hold = (task) => task.includes('review_verdict');
  await tryAgain();
  await expect.poll(() => waiting, built).toBe(1);
  await restart(LATE);
  await finished();
  const reviews = tasks.filter((t) => t.task.includes('review_verdict'));
  expect(reviews.map((t) => t.product)).toEqual(['claude', 'claude']);
  // Every turn is a new session, so the second request says again what the part had to do and when to reject it.
  expect(reviews[1]!.task).toBe('Your last turn ended without a verdict on part "Alpha". ' + reviews[0]!.task);
  expect(reviews[0]!.task).toContain('What it had to do: Change a.txt.');
  expect(part()).toMatchObject({ status: 'accepted', review: 'diff' });
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);

it('ends the check that runs when Converoom stops, starts no other, and does not take it for a failed one', async () => {
  // Each check writes down its process, and the first ones would run for longer than this test waits.
  const log = join(dir, 'checks.txt'), quick = join(dir, 'quick');
  const slow = check(`const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(log)}, process.pid + '\\n'); if (!fs.existsSync(${JSON.stringify(quick)})) setTimeout(() => {}, 15000);`);
  const ran = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(Number);
  const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
  plan = (s) => ({ ...onePart(s), checks: [slow, slow] });
  await build();
  await expect.poll(ran, built).toHaveLength(1);
  await runtime.stop();
  const [first] = await ran();
  await expect.poll(() => alive(first!), { timeout: 5000 }).toBe(false);
  await writeFile(quick, '');
  await sleep(500);
  expect(await ran()).toEqual([first]);
  await boot();
  await blocked().toMatch(/Try again runs it again\.$/);
  await tryAgain();
  await finished();
  expect(store().list<{ status: string }>('verification').map((v) => v.status)).not.toContain('failed');
  expect(part()).toMatchObject({ status: 'accepted', reworks: 0 });
  await made({ 'a.txt': 'changed', 'b.txt': 'b' });
}, 120000);
