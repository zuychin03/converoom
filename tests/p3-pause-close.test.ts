import { afterEach, beforeEach, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import type { Attempt } from '../packages/workspace/src/index.js';
import type { Actor, Conductor, Event, Plan, Room, RoomResult, Runtime, Seat, ToolArgs, Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const TEAM = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }];
type Team3 = { lead: Seat; second: Seat; third: Seat };
let dir: string, donor: string, runtime: Runtime, room: Room;
// The stand-in agents: the plan the lead submits, which turns wait until they are cancelled, what a builder writes before it waits and
// when it finishes, and whether a builder's agent fails to start.
let plan: (s: Team3) => ToolArgs, hold: (task: string) => boolean, before: (cwd: string) => Promise<void>, work: (cwd: string, task: string) => Promise<void>;
let failStart: (product: string) => boolean, tasks: { product: string; task: string }[], waiting: number, gates: Set<() => void>;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const current = () => store().get<Room>('room', room.id)!;
const turns = () => store().list<Turn>('turn', { roomId: room.id });
const attempts = () => store().list<Attempt>('attempt', { roomId: room.id });
const attempt = (id?: string) => store().get<Attempt>('attempt', String(id))!;
const events = (type: string) => store().events(room.id, 0, 1000).filter((e: Event) => e.type === type);
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const asked = (part: string) => tasks.filter((t) => t.task.includes(part));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const git = async (...args: string[]) => (await run('git', args, donor)).output.trim();
const node = (script: string) => ({ executable: process.execPath, args: ['-e', script], timeoutMs: 20000 });
const answerPlan = (s: Team3): ToolArgs => ({ type: 'answer', summary: 'Compare the two caches and recommend one.',
  parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id }] });
const buildPlan = (checks: ToolArgs[]) => (s: Team3): ToolArgs => ({ type: 'build', summary: 'Change one file.', checks,
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id, paths: ['a.txt'] }] });

beforeEach(async () => {
  plan = answerPlan; hold = () => false; before = async () => {}; work = (cwd) => writeFile(join(cwd, 'a.txt'), 'changed\n');
  failStart = () => false; tasks = []; waiting = 0; gates = new Set();
  dir = await mkdtemp(join(tmpdir(), 'converoom-p3-pause-'));
  donor = join(dir, 'donor');
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10,
    startSession: async (product, cwd, _approve, _env, discussion) => {
      // The adapter saw its process exit, so the stop is confirmed and the clone is locked with nothing in it.
      if (!discussion && failStart(product)) throw Object.assign(new Error('Native initialisation failed'), { stopped: true });
      let release = () => {}, stopped = false;
      return { id: 'fixture-' + product, product, capabilities: [],
        prompt: async (text: string) => {
          const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
          const coding = /Change only these paths/.test(task);
          tasks.push({ product, task });
          if (coding) await before(cwd);
          if (hold(task)) {
            waiting++;
            await new Promise<void>((resolve) => { release = resolve; gates.add(resolve); });
            waiting--;
          } else await sleep(20);
          if (stopped) return 'Stopped.';
          if (task.includes('plan_submit')) {
            const rest = store().list<Seat>('seat', { roomId: seat.roomId }).filter((s) => s.role !== 'host');
            await call('plan_submit', { roomId: seat.roomId, ...plan({ lead: seat, second: rest[0]!, third: rest[1]! }) }, agentOf(seat));
            return 'The plan is submitted.';
          }
          if (task.includes('review_verdict')) {
            await call('review_verdict', { roomId: seat.roomId, manifestId: /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict: 'accept', reason: 'Sound.' }, agentOf(seat));
            return 'Accepted.';
          }
          if (coding) {
            await work(cwd, task);
            return 'Built.';
          }
          return 'Answer from ' + product;
        },
        cancel: async () => { stopped = true; release(); }, close: async () => true };
    } });
});
afterEach(async () => {
  for (const release of gates) release();
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function open(args: ToolArgs = {}) {
  room = await call<Room>('room_create', { goal: 'Decide which cache to use', seats: TEAM, ...args });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
}
// Every step of a room waits until the disk has kept it: 275 times in the first test below, 65 of them in its last wait. That takes 2 to 4 ms
// each on a laptop, but on GitHub's machine the last wait once passed 30 s (R50), which is half a second each.
const WAIT = 120000;
const reaches = (stage: Conductor['stage']) => expect.poll(() => {
  const con = conductor();
  // Says what the room was doing when the wait runs out.
  return con.stage === stage ? stage : [con.stage, con.blocked?.reason, ...turns().slice(-3).map((t) => `${t.prompt.slice(0, 24)}: ${t.status}`)].filter(Boolean).join(' | ');
}, { timeout: WAIT }).toBe(stage);
const atPlan = () => reaches('approval');
const approve = () => {
  const proposed = store().get<Plan>('plan', conductor().planId!)!;
  return call('plan_approve', { roomId: room.id, planId: proposed.id, digest: proposed.digest });
};
// A conducted room on the fixture project, taken to an approved build plan.
async function build(checks: ToolArgs[] = [node('process.exit(0)')]) {
  plan = buildPlan(checks);
  const repo = await call('repo_register', { path: donor });
  await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id });
  await atPlan();
  await approve();
}
const finished = () => expect.poll(() => {
  const con = conductor();
  if (con.blocked || Object.values(con.parts).some((p) => p.status === 'waiting')) throw new Error('The room stopped: ' + JSON.stringify({ blocked: con.blocked, parts: con.parts }));
  return con.stage;
}, { timeout: 110000, interval: 100 }).toBe('done');
const part = () => conductor().parts.p1!;
const inFlight = (command: string) => store().entries('command', { status: ['working'] }).some((e) => e.id.includes(':' + command + ':'));
const pause = async () => {
  await call('room_pause', { roomId: room.id });
  await expect.poll(() => current().lifecycle, { timeout: WAIT }).toBe('paused');
};
// What a pause must never leave behind: a stop for the owner to clear, on the room or on a part.
const noStop = () => {
  expect(conductor().blocked).toBeUndefined();
  expect(events('conductor.blocked')).toEqual([]);
  expect(events('part.status').map((e) => e.data.status)).not.toContain('waiting');
};

it('asks a paused room\'s discussion, plan and answer turns again when it resumes, and leaves a turn the owner cancelled alone', async () => {
  hold = (task) => task.startsWith('Round one');
  await open();
  await expect.poll(() => waiting, { timeout: WAIT }).toBe(3);
  await pause();
  expect(turns().map((t) => [t.status, t.paused])).toEqual([['cancelled', true], ['cancelled', true], ['cancelled', true]]);
  // Nothing moves while the room is paused.
  await sleep(300);
  expect(turns()).toHaveLength(3);
  expect(conductor()).toMatchObject({ stage: 'discuss1' });
  hold = (task) => task.includes('plan_submit');
  await call('room_resume', { roomId: room.id });
  // Each agent gets its first-round turn again, with the same task and the same cut-off, and the discussion goes on to the plan.
  await expect.poll(() => waiting, { timeout: WAIT }).toBe(1);
  const first = turns().filter((t) => t.prompt.startsWith('Round one'));
  expect(first).toHaveLength(6);
  expect(new Set(first.map((t) => t.untilSeq)).size).toBe(1);
  expect(first.slice(3).map((t) => t.status)).toEqual(['completed', 'completed', 'completed']);
  expect(events('discussion.round').map((e) => e.data.round)).toEqual([1, 2]);

  // The lead is writing the plan.
  await pause();
  expect(conductor()).toMatchObject({ stage: 'plan', planTries: 0 });
  hold = (task) => task.startsWith('You are doing part');
  await call('room_resume', { roomId: room.id });
  await atPlan();
  expect(asked('plan_submit')).toHaveLength(2);
  expect(asked('Your last turn ended without a plan')).toEqual([]);
  expect(conductor().planTries).toBe(0);

  // A part's owner is writing its part of the answer.
  await approve();
  await expect.poll(() => waiting, { timeout: WAIT }).toBe(1);
  await pause();
  hold = () => false;
  await call('room_resume', { roomId: room.id });
  await reaches('done');
  expect(asked('You are doing part "Measure"')).toHaveLength(2);
  expect(store().list<RoomResult>('result', { roomId: room.id })[0]).toMatchObject({ kind: 'answer', unresolved: [] });
  noStop();

  // A turn the owner cancels is not asked again: the round goes on without that agent.
  hold = (task) => task.startsWith('Round one');
  await open();
  await expect.poll(() => waiting, { timeout: WAIT }).toBe(3);
  const [dropped] = turns();
  await call('turn_cancel', { roomId: room.id, turnId: dropped!.id });
  await expect.poll(() => store().get<Turn>('turn', dropped!.id)!.status, { timeout: WAIT }).toBe('cancelled');
  hold = () => false;
  for (const release of gates) release();
  await atPlan();
  expect(turns().filter((t) => t.prompt.startsWith('Round one'))).toHaveLength(3);
  expect(store().get<Turn>('turn', dropped!.id)).not.toHaveProperty('paused');
}, 300000);

it('carries a paused builder on in the same clone when the room resumes, and keeps that clone open however long the pause lasts', async () => {
  let turn = 0, found = '';
  before = async (cwd) => { if (!turn++) await writeFile(join(cwd, 'a.txt'), 'half done\n'); };
  work = async (cwd) => { found = await readFile(join(cwd, 'a.txt'), 'utf8'); await writeFile(join(cwd, 'a.txt'), 'changed\n'); };
  hold = (task) => /Change only these paths/.test(task);
  await build();
  await expect.poll(() => waiting, { timeout: 60000 }).toBe(1);
  await expect.poll(() => part().status, { timeout: 10000 }).toBe('working');
  const { attemptId, turnId } = part();
  await pause();
  expect(store().get<Turn>('turn', turnId!)).toMatchObject({ status: 'cancelled', paused: true });
  await expect.poll(() => attempt(attemptId).status, { timeout: 30000 }).toBe('completed');
  await sleep(300);
  expect(part()).toMatchObject({ status: 'working', attemptId, turnId });
  expect(turns().filter((t) => t.attemptId)).toHaveLength(1);
  noStop();

  // The clone's half hour to hand its work in does not run out while the room stands still.
  // One that had already run out before the pause is not brought back.
  const lapsing = Date.now() + 1500, stale = { ...attempt(attemptId), id: 'stale-attempt', leaseExpiresAt: 1, submissionDeadline: 1 };
  store().put('attempt', attemptId!, { ...attempt(attemptId), leaseExpiresAt: lapsing, submissionDeadline: lapsing });
  store().put('attempt', stale.id, stale);
  await expect.poll(() => attempt(attemptId).leaseExpiresAt, { timeout: 20000, interval: 200 }).toBeGreaterThan(Date.now() + 600000);
  expect(attempt(attemptId)).toMatchObject({ status: 'completed', submissionDeadline: attempt(attemptId).leaseExpiresAt });
  expect(attempt(stale.id).leaseExpiresAt).toBe(1);
  store().remove('attempt', stale.id);

  hold = () => false;
  await call('room_resume', { roomId: room.id });
  await finished();
  expect(asked('The room was paused while you worked on this part')).toHaveLength(1);
  expect(found).toBe('half done\n');
  expect(part()).toMatchObject({ status: 'accepted', attemptId, reworks: 0 });
  expect(attempts()).toHaveLength(1);
  const [result] = store().list<RoomResult>('result', { roomId: room.id });
  expect(await git('show', result!.branch + ':a.txt')).toBe('changed');
  noStop();
}, 240000);

it('goes on when a pause left a part\'s clone locked, in a fresh one where its agent had not begun, and waits for the owner only on a turn the owner cancelled', async () => {
  const locked = async (begun: boolean) => {
    hold = (task) => /Change only these paths/.test(task);
    await build();
    await expect.poll(() => waiting, { timeout: 60000 }).toBe(1);
    const { attemptId, turnId } = part(), id = attemptId!;
    await pause();
    await expect.poll(() => attempt(id).status, { timeout: 30000 }).toBe('completed');
    // The lock a pause leaves when it comes as the builder's agent is starting, or before its stop is confirmed.
    store().put('attempt', id, { ...attempt(id), status: 'quarantined' });
    if (!begun) store().put('turn', turnId!, { ...store().get<Turn>('turn', turnId!)!, startedAt: undefined });
    hold = () => false;
    await call('room_resume', { roomId: room.id });
    await finished();
    noStop();
    return id;
  };
  const empty = await locked(false);
  expect(attempt(empty).status).toBe('released');
  expect(part()).toMatchObject({ status: 'accepted' });
  expect(part().attemptId).not.toBe(empty);
  expect(asked('Build your part.')).toHaveLength(2);
  // What the agent had done in a locked clone is not thrown away: the clone is opened again and the part goes on in it.
  expect(await locked(true)).toBe(part().attemptId);
  expect(part()).toMatchObject({ status: 'accepted' });
  expect(asked('What you had done is still in this folder; carry on from it.')).toHaveLength(1);

  hold = (task) => /Change only these paths/.test(task);
  await build();
  await expect.poll(() => waiting, { timeout: 60000 }).toBe(1);
  await call('turn_cancel', { roomId: room.id, turnId: part().turnId });
  await expect.poll(() => part().status, { timeout: 30000 }).toBe('waiting');
  expect(part().note).toBe('Its turn was cancelled.');
}, 240000);

it('records a claim that ends while the room is paused, and starts its builder when the room resumes', async () => {
  await build();
  await expect.poll(() => attempts().some((at) => at.status === 'provisioning'), { timeout: 60000, interval: 5 }).toBe(true);
  expect(await call('room_pause', { roomId: room.id })).toMatchObject({ lifecycle: 'paused' });
  expect(attempts().map((at) => at.status)).toEqual(['provisioning']);
  await expect.poll(() => attempts()[0]!.status, { timeout: 30000 }).toBe('ready');
  await expect.poll(() => part().status, { timeout: 10000 }).toBe('working');
  await sleep(300);
  // The clone is recorded with its builder's turn, which waits for the room to run again.
  expect(part()).toMatchObject({ status: 'working', attemptId: attempts()[0]!.id });
  expect(store().get<Turn>('turn', part().turnId!)!.status).toBe('queued');
  expect(asked('Build your part.')).toEqual([]);
  noStop();
  await call('room_resume', { roomId: room.id });
  await finished();
  expect(asked('Build your part.')).toHaveLength(1);
  expect(attempts()).toHaveLength(1);
  expect(part()).toMatchObject({ status: 'accepted', reworks: 0 });
  noStop();
}, 240000);

it('repeats nothing and records no stop when the room is paused during a part\'s checks', async () => {
  // The first submission fails its checks, which take three seconds; the pause comes while they run.
  let turn = 0;
  work = (cwd) => writeFile(join(cwd, 'a.txt'), turn++ ? 'changed\n' : 'BROKEN\n');
  await build([node('setTimeout(() => process.exit(require("fs").readFileSync("a.txt", "utf8").includes("BROKEN") ? 1 : 0), 3000)')]);
  await expect.poll(() => inFlight('verification_request'), { timeout: 60000, interval: 20 }).toBe(true);
  const manifestId = part().manifestId!;
  await pause();
  expect(inFlight('verification_request')).toBe(true);
  const verifications = () => store().list<{ manifestId?: string; status: string }>('verification', { roomId: room.id }).filter((v) => v.manifestId);
  await expect.poll(() => verifications().length, { timeout: 60000 }).toBe(1);
  await sleep(500);
  // The checks finished while the room was paused. The rejection and the rework wait for the room to run again.
  expect(verifications()).toMatchObject([{ manifestId, status: 'failed' }]);
  expect(part()).toMatchObject({ status: 'submitted', manifestId, reworks: 0 });
  expect(store().list('review', { roomId: room.id })).toEqual([]);
  expect(attempts()).toHaveLength(1);
  noStop();

  await call('room_resume', { roomId: room.id });
  await finished();
  // The failed run was used as it stood: one run for the first submission and one for the rework.
  expect(verifications().map((v) => [v.manifestId === manifestId, v.status])).toEqual([[true, 'failed'], [false, 'passing']]);
  expect(store().list<{ manifestId: string; verdict: string }>('review', { roomId: room.id }).map((v) => [v.manifestId === manifestId, v.verdict]))
    .toEqual([[true, 'reject'], [false, 'accept']]);
  expect(part()).toMatchObject({ status: 'accepted', reworks: 1 });
  expect(asked('Rework your part')[0]!.task).toContain('The checks did not pass');
  noStop();
}, 240000);

it('goes on to the branch when the room is paused during the combined step, and asks a paused reviewer again', async () => {
  // The reviewer is at work.
  hold = (task) => task.includes('review_verdict');
  await build([node('setTimeout(() => process.exit(0), 2500)')]);
  await expect.poll(() => waiting, { timeout: 60000 }).toBe(1);
  await pause();
  expect(part()).toMatchObject({ status: 'reviewing' });
  hold = () => false;
  await call('room_resume', { roomId: room.id });
  // The combined result's checks are running.
  await expect.poll(() => inFlight('integration_prepare'), { timeout: 60000, interval: 20 }).toBe(true);
  expect(asked('review_verdict')).toHaveLength(2);
  expect(part()).toMatchObject({ status: 'accepted' });
  expect(part()).not.toHaveProperty('reviewTries');
  expect(part()).not.toHaveProperty('unreviewed');
  await pause();
  expect(inFlight('integration_prepare')).toBe(true);
  await expect.poll(() => store().list('candidate', { roomId: room.id }).length, { timeout: 60000 }).toBe(1);
  await expect.poll(() => conductor().candidateId, { timeout: 30000 }).toBeTruthy();
  await sleep(500);
  expect(store().list<{ status: string }>('candidate', { roomId: room.id })).toMatchObject([{ status: 'verified' }]);
  expect(conductor().branch).toBeUndefined();
  expect(await git('branch', '--format=%(refname:short)')).toBe('main');
  noStop();

  await call('room_resume', { roomId: room.id });
  // The branch is being made.
  await expect.poll(() => inFlight('candidate_export_branch'), { timeout: 60000, interval: 5 }).toBe(true);
  expect(await call('room_pause', { roomId: room.id })).toMatchObject({ lifecycle: 'paused' });
  expect(inFlight('candidate_export_branch')).toBe(true);
  await expect.poll(() => conductor().branch, { timeout: 30000 }).toBeTruthy();
  await sleep(300);
  // It is recorded with the lead's turn for the result, which waits for the room to run again.
  expect(conductor()).toMatchObject({ stage: 'summary' });
  expect(store().get<Turn>('turn', conductor().turnIds[0]!)!.status).toBe('queued');
  noStop();

  await call('room_resume', { roomId: room.id });
  await finished();
  expect((await git('branch', '--format=%(refname:short)')).split('\n').filter((name) => name.startsWith('converoom/'))).toHaveLength(1);
  expect(store().list('candidate', { roomId: room.id })).toHaveLength(1);
  const [result] = store().list<RoomResult>('result', { roomId: room.id });
  expect(result).toMatchObject({ kind: 'build', unresolved: [], checks: [{ status: 'passed' }] });
  expect(await git('show', result!.branch + ':a.txt')).toBe('changed');
  noStop();
}, 240000);

it('releases what a closed conducted room still reserves, so the next room on the same folder can build on the same paths', async () => {
  // A builder at work when the room is closed.
  hold = (task) => /Change only these paths/.test(task);
  await build();
  await expect.poll(() => waiting, { timeout: 60000 }).toBe(1);
  const atWork = part().attemptId!;
  await call('room_close', { roomId: room.id, outcome: 'cancelled' });
  await expect.poll(() => attempt(atWork).status, { timeout: 30000 }).toBe('completed');

  // A clone made, with its builder's turn not yet started.
  await build();
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 600000 } });
  await expect.poll(() => part().status, { timeout: 60000 }).toBe('working');
  const notStarted = part().attemptId!;
  expect(attempt(notStarted).status).toBe('ready');
  expect(store().get<Turn>('turn', part().turnId!)!.status).toBe('queued');
  await call('room_close', { roomId: room.id, outcome: 'cancelled' });
  await expect.poll(() => attempt(notStarted).status, { timeout: 30000 }).toBe('released');
  expect(store().get<Turn>('turn', part().turnId!)!.status).toBe('cancelled');

  // A clone locked because its builder's agent could not start.
  hold = () => false;
  failStart = () => true;
  await build();
  await expect.poll(() => part().status, { timeout: 60000 }).toBe('waiting');
  const locked = part().attemptId!;
  expect(attempt(locked).status).toBe('quarantined');
  failStart = () => false;
  await call('room_close', { roomId: room.id, outcome: 'cancelled' });
  await expect.poll(() => attempt(locked).status, { timeout: 30000 }).toBe('released');

  // Released clones stay on disk, and the builder's kept work is left as it was.
  expect(attempt(atWork).status).toBe('completed');
  for (const id of [atWork, notStarted, locked]) expect(existsSync(attempt(id).path)).toBe(true);
  expect(store().get<{ status: string; releasedAt: number }>('resource', notStarted)).toMatchObject({ status: 'released', releasedAt: expect.any(Number) });

  // The next room on the same folder builds the same path through to a branch.
  await build();
  await finished();
  expect(part()).toMatchObject({ status: 'accepted', reworks: 0 });
  const [result] = store().list<RoomResult>('result', { roomId: room.id });
  expect(await git('show', result!.branch + ':a.txt')).toBe('changed');
  // Closing a room that finished leaves its submitted work alone.
  await call('room_close', { roomId: room.id });
  await sleep(500);
  expect(attempts().map((at) => at.status)).toEqual(['submitted']);
}, 240000);

it('stops a waiting plan\'s timer for as long as the room is paused, and leaves a hold the owner made himself alone', async () => {
  await open({ planTimerMs: 60000 });
  await atPlan();
  const waits = () => store().get<Plan>('plan', conductor().planId!)!, ids = () => ({ roomId: room.id, planId: waits().id, digest: waits().digest });
  const first = waits();
  expect(first.autoApproveAt).toBeGreaterThan(Date.now() + 50000);
  await pause();
  expect(waits()).toMatchObject({ status: 'proposed', autoApproveAt: first.autoApproveAt, heldAt: expect.any(Number), heldByPause: true });
  await sleep(250);
  await call('room_resume', { roomId: room.id });
  // The plan has the time left that it had when the room was paused, and the pause's hold is gone.
  const resumed = waits();
  expect(resumed).not.toHaveProperty('heldAt');
  expect(resumed).not.toHaveProperty('heldByPause');
  expect(resumed.autoApproveAt! - first.autoApproveAt!).toBeGreaterThanOrEqual(240);
  expect(resumed.autoApproveAt! - first.autoApproveAt!).toBeLessThan(10000);
  runtime.core.conductor.advance(room.id, first.autoApproveAt! + 100);
  expect(waits().status).toBe('proposed');

  // A hold the owner made is not the pause's to end: it is still there after a resume, and ends when he ends it.
  const held = await call<Plan>('plan_hold', { ...ids(), hold: true });
  await pause();
  expect(waits()).toEqual(held);
  await sleep(250);
  await call('room_resume', { roomId: room.id });
  expect(waits()).toEqual(held);
  runtime.core.conductor.advance(room.id, Date.now() + 3600000);
  expect(waits().status).toBe('proposed');
  const released = await call<Plan>('plan_hold', { ...ids(), hold: false });
  expect(released).not.toHaveProperty('heldAt');
  expect(released.autoApproveAt! - resumed.autoApproveAt!).toBeGreaterThanOrEqual(240);
  expect(events('plan.timer').map((e) => [e.actorId, e.data.held, e.data.pause === true]))
    .toEqual([['runtime', true, true], ['runtime', false, true], ['owner', true, false], ['owner', false, false]]);
  runtime.core.conductor.advance(room.id, released.autoApproveAt! + 1);
  expect(waits()).toMatchObject({ status: 'approved', timer: true });

  // A plan with no timer is left as it is by a pause.
  await open();
  await atPlan();
  const plain = waits();
  await pause();
  await call('room_resume', { roomId: room.id });
  expect(waits()).toEqual(plain);
  expect(events('plan.timer')).toEqual([]);
}, 60000);

it('releases what a finished room still reserves while it stays open, and leaves its accepted work alone', async () => {
  // Two parts: the first is built and accepted, the second's agent cannot start, so the owner leaves it out.
  plan = (s) => ({ type: 'build', summary: 'Change both files.', checks: [node('process.exit(0)')],
    parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id, paths: ['a.txt'] },
      { id: 'p2', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: s.third.id, reviewerSeatId: s.second.id, paths: ['b.txt'] }] });
  work = (cwd, task) => writeFile(join(cwd, task.includes('"Beta"') ? 'b.txt' : 'a.txt'), 'changed\n');
  failStart = (product) => product === 'claude';
  const repo = await call('repo_register', { path: donor });
  await open({ goal: 'Change both files', workflow: 'coding', repoId: repo.id });
  await atPlan();
  await approve();
  await expect.poll(() => conductor().parts.p2?.status, { timeout: 60000 }).toBe('waiting');
  const locked = conductor().parts.p2!.attemptId!;
  expect(attempt(locked).status).toBe('quarantined');
  await call('conductor_retry', { roomId: room.id, partId: 'p2', leaveOut: true });
  await expect.poll(() => conductor().stage, { timeout: 110000, interval: 100 }).toBe('done');
  const firstRoom = room.id, accepted = conductor().parts.p1!.attemptId!;
  expect(conductor().parts).toMatchObject({ p1: { status: 'accepted' }, p2: { status: 'unresolved' } });
  expect(store().list<RoomResult>('result', { roomId: firstRoom })[0]).toMatchObject({ unresolved: ['p2'], branch: expect.stringMatching(/^converoom\//) });
  // The room is finished and still open. Its locked clone is released; the accepted part's submission is not touched.
  await expect.poll(() => attempt(locked).status, { timeout: 30000 }).toBe('released');
  expect(existsSync(attempt(locked).path)).toBe(true);
  expect(attempt(accepted).status).toBe('submitted');
  expect(current()).toMatchObject({ lifecycle: 'active' });

  // Another room on the same folder builds the path that clone held.
  failStart = () => false;
  plan = (s) => ({ type: 'build', summary: 'Change the other file.', checks: [node('process.exit(0)')],
    parts: [{ id: 'p1', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: s.third.id, reviewerSeatId: s.second.id, paths: ['b.txt'] }] });
  const again = await call('repo_register', { path: donor });
  await open({ goal: 'Change the other file', workflow: 'coding', repoId: again.id });
  await atPlan();
  await approve();
  await finished();
  expect(part()).toMatchObject({ status: 'accepted', reworks: 0 });
  expect(store().get<Room>('room', firstRoom)).toMatchObject({ lifecycle: 'active' });
  expect(attempt(accepted).status).toBe('submitted');
  // A finished room that is asked for changes builds again, so it is not set aside for good.
  room = store().get<Room>('room', firstRoom)!;
  plan = (s) => ({ type: 'build', summary: 'Change the first file again.', checks: [node('process.exit(0)')],
    parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt again.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id, paths: ['a.txt'] }] });
  work = (cwd) => writeFile(join(cwd, 'a.txt'), 'changed again\n');
  await call('result_request_changes', { roomId: room.id, comment: 'Change a.txt again' });
  await atPlan();
  await approve();
  await finished();
  expect(await git('show', store().list<RoomResult>('result', { roomId: room.id }).sort((a, b) => b.createdAt - a.createdAt)[0]!.branch + ':a.txt')).toBe('changed again');
}, 240000);
