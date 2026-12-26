import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, issueBridgeCredential, snapshot } from '../apps/daemon/src/server.js';
import { launch, processGone, processStartedAt, run } from '../packages/adapters/src/process.js';
import { STORE_FILE } from '../packages/store/src/open.js';
import type { Attempt } from '../packages/workspace/src/index.js';
import { ConveroomError, type Actor, type Conductor, type Event, type Plan, type Room, type RoomResult, type Runtime, type Seat, type ToolArgs,
  type Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const TEAM = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }];
// The vendor program the adapter tests use. Its `hang` scenario starts, answers nothing and stays up, like an agent that has stopped answering.
const VENDOR = join(process.cwd(), 'tests', 'fixtures', 'managed-vendor.mjs');
type Seats = { lead: Seat; second: Seat; third: Seat };
// One turn stands in for an agent that does not end cleanly: its session never says its process has stopped, and ignores a cancel.
// `process` gives it a real supervised process, started the way an adapter starts one. A `deaf` session does not even notice
// that process ending. `drop` ends the turn the way a lost connection does.
interface Stuck { when: (task: string, product: string) => boolean; process: boolean; deaf?: boolean; used?: boolean; waiting?: boolean }
let dir: string, donor: string, runtime: Runtime, room: Room;
let stuck: Stuck | undefined, drop: () => void, vendors: ChildProcessWithoutNullStreams[], plan: (s: Seats) => ToolArgs;
let hold: (task: string, product: string) => boolean, gates: Set<() => void>, tasks: { product: string; task: string }[];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// A run's ending closes its session and settles its copy, which takes a moment on a busy machine.
const soon = { timeout: 30000 };
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner, on = runtime) =>
  on.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId });
const conductor = (id = room.id, on = runtime) => on.core.store.get<Conductor>('conductor', id)!;
const current = () => store().get<Room>('room', room.id)!;
const part = (id = room.id, on = runtime) => conductor(id, on).parts.p1!;
const turnOf = (id = room.id) => store().get<Turn>('turn', String(part(id).turnId))!;
const copy = (id = room.id) => store().get<Attempt>('attempt', String(part(id).attemptId))!;
const seatOf = (product: string) => store().list<Seat>('seat', { roomId: room.id }).find((s) => s.product === product)!;
const events = (type: string, id = room.id) => store().events(id, 0, 1000).filter((e: Event) => e.type === type);
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const asked = (product: string, text: string) => tasks.filter((t) => t.product === product && t.task.includes(text));
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
};
const onePart = (s: Seats): ToolArgs => ({ type: 'build', summary: 'Change one file.', checks: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 20000 }],
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id, paths: ['a.txt'] }] });
const twoParts = (s: Seats): ToolArgs => ({ ...onePart(s), summary: 'Change each file.', parts: [...(onePart(s).parts as ToolArgs[]),
  { id: 'p2', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: s.third.id, reviewerSeatId: s.second.id, paths: ['b.txt'] }] });
const answerPlan = (s: Seats): ToolArgs => ({ type: 'answer', summary: 'Compare the two caches and recommend one.',
  parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id }] });

// The stand-in agents of a runtime. `on` is read late, so a second runtime can have its own.
const agents = (on: () => Runtime) => async (product: string, cwd: string) => {
  let open = () => {}, ended = false, special = false;
  return { id: 'fixture-' + product, product: product as Seat['product'], capabilities: [],
    prompt: async (text: string) => {
      const task = taskOf(text), seat = on().core.store.get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
      const coding = /Change only these paths/.test(task);
      tasks.push({ product, task });
      if (stuck && !stuck.used && stuck.when(task, product)) {
        const now = stuck;
        now.used = special = true;
        if (coding) await writeFile(join(cwd, 'a.txt'), 'half done\n');
        const child = now.process ? launch(process.execPath, [VENDOR, 'codex'], cwd, { CONVEROOM_VENDOR_FIXTURE: 'hang' }) : undefined;
        if (child) vendors.push(child);
        return new Promise<string>((_, reject) => {
          drop = () => reject(new ConveroomError('vendor_disconnected', 'Native process disconnected'));
          if (!now.deaf) child?.once('close', drop);
          now.waiting = true;
        });
      }
      if (hold(task, product)) await new Promise<void>((resolve) => { open = resolve; gates.add(resolve); });
      else await sleep(20);
      if (ended) return 'Stopped.';
      if (task.includes('plan_submit')) {
        const rest = on().core.store.list<Seat>('seat', { roomId: seat.roomId }).filter((s) => s.role !== 'host');
        await call('plan_submit', { roomId: seat.roomId, ...plan({ lead: seat, second: rest[0]!, third: rest[1]! }) }, agentOf(seat), on());
        return 'The plan is submitted.';
      }
      if (task.includes('review_verdict')) {
        await call('review_verdict', { roomId: seat.roomId, manifestId: /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict: 'accept', reason: 'Sound.' }, agentOf(seat), on());
        return 'Accepted.';
      }
      if (coding) {
        await writeFile(join(cwd, task.includes('"Beta"') ? 'b.txt' : 'a.txt'), 'changed\n');
        return 'Built.';
      }
      return 'Answer from ' + product;
    },
    cancel: async () => {
      if (special) return;
      ended = true;
      open();
    },
    close: async () => !special };
};

beforeEach(async () => {
  stuck = undefined; drop = () => {}; vendors = []; plan = onePart; hold = () => false; gates = new Set(); tasks = [];
  dir = await mkdtemp(join(tmpdir(), 'converoom-stop-'));
  donor = join(dir, 'donor');
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await writeFile(join(donor, 'b.txt'), 'b\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10, startSession: agents(() => runtime) });
});
afterEach(async () => {
  drop();
  for (const release of gates) release();
  for (const child of vendors) child.kill();
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function open(args: ToolArgs = {}, on = runtime) {
  const made = await call<Room>('room_create', { goal: 'Decide which cache to use', seats: TEAM, ...args }, owner, on);
  await call('policy_update', { roomId: made.id, policy: { cooldownMs: 1 } }, owner, on);
  return made;
}
// Waits for a room's conductor to reach a stage, and fails at once with the reason if the room stops or a part waits on the way.
async function stage(to: Conductor['stage'], id = room.id, on = runtime) {
  for (const until = Date.now() + 100000; ;) {
    const con = conductor(id, on);
    if (con.stage === to) return;
    if (con.blocked) throw new Error('The room stopped at ' + con.stage + ': ' + con.blocked.reason);
    if (Object.values(con.parts).some((p) => p.status === 'waiting')) throw new Error('A part waits: ' + JSON.stringify(con.parts));
    if (Date.now() > until) throw new Error('Still at ' + con.stage + ' while waiting for ' + to);
    await sleep(50);
  }
}
async function approve(id = room.id, on = runtime) {
  await expect.poll(() => conductor(id, on).stage, { timeout: 60000 }).toBe('approval');
  const proposed = on.core.store.get<Plan>('plan', conductor(id, on).planId!)!;
  await call('plan_approve', { roomId: id, planId: proposed.id, digest: proposed.digest }, owner, on);
}
// A conducted room on the fixture project, taken to an approved build plan.
async function build(on = runtime) {
  const repo = on.core.store.list<{ id: string }>('repo')[0] ?? await call<{ id: string }>('repo_register', { path: donor }, owner, on);
  const made = await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id }, on);
  await approve(made.id, on);
  return made;
}
// The builder's turn is under way, with the process started for it written on the turn. If not, the failure shows how far the part came.
async function building(processes: number) {
  const now = () => ({ part: part()?.status, turn: turnOf()?.status, processes: turnOf()?.workers?.length ?? 0, waiting: stuck?.waiting === true,
    note: part()?.note, error: turnOf()?.error, blocked: conductor().blocked?.reason });
  await expect.poll(now, { timeout: 60000 }).toEqual({ part: 'working', turn: 'running', processes, waiting: true });
  return { turnId: turnOf().id, attemptId: copy().id, worker: turnOf().workers?.[0] };
}
const result = (id = room.id, on = runtime) => on.core.store.list<RoomResult>('result', { roomId: id })[0]!;
const builder = (task: string, product: string) => product === 'cursor' && /Change only these paths/.test(task);

it('records by itself the stop of a turn left uncertain once its process is gone, and the paths are free for a second room', async () => {
  stuck = { when: builder, process: true };
  room = await build();
  const { turnId, attemptId, worker } = await building(1);
  expect(worker).toEqual({ pid: vendors[0]!.pid, at: expect.any(Number) });
  expect(turnOf().boot).toEqual({ pid: process.pid, id: expect.any(String), at: expect.any(Number) });
  // The turn ends as a lost connection does, and its session cannot say that its process has stopped. It has not.
  drop();
  await expect.poll(() => turnOf().stopState, soon).toBe('alive');
  expect(turnOf()).toMatchObject({ status: 'uncertain', error: 'Converoom could not confirm that its agent has stopped' });
  expect(turnOf()).not.toHaveProperty('sessionStoppedAt');
  expect(copy()).toMatchObject({ status: 'quarantined' });
  expect(copy()).not.toHaveProperty('processStoppedAt');
  await expect.poll(() => part().status, soon).toBe('waiting');
  expect(part().note).toBe('Converoom could not confirm that its agent has stopped');
  await expect(call('attempt_release', { roomId: room.id, attemptId, confirm: true, reason: 'Free the paths' })).rejects.toMatchObject({ code: 'release_refused' });
  // A second room on the same folder is stopped by the paths that copy still reserves.
  const first = room.id, second = await build();
  await expect.poll(() => conductor(second.id).blocked?.reason, { timeout: 60000 }).toBe('Source scopes reserved by another attempt');
  expect(gone(worker!.pid)).toBe(false);

  // The process ends, here from outside. Nothing is asked of the owner: the engine sees it and records the stop.
  process.kill(worker!.pid);
  await expect.poll(() => store().get<Turn>('turn', turnId)?.stopConfirmed, { timeout: 20000 }).toEqual({ at: expect.any(Number), how: 'exited', by: 'runtime' });
  expect(store().get<Turn>('turn', turnId)).toMatchObject({ status: 'uncertain', sessionStoppedAt: expect.any(Number) });
  expect(store().get<Turn>('turn', turnId)).not.toHaveProperty('stopState');
  expect(events('turn.stop_confirmed', first).map((e) => [e.actorId, e.data.turnId, e.data.attemptId, e.data.how, e.data.statement]))
    .toEqual([['runtime', turnId, attemptId, 'exited', undefined]]);
  expect(seatOf('cursor').status).toBe('idle');
  // The conductor gives the copy what a stop confirmed in time gives it: the work is kept, and it reserves nothing.
  await expect.poll(() => store().get<Attempt>('attempt', attemptId)?.status, { timeout: 30000 }).toBe('completed');
  expect(store().get<Attempt>('attempt', attemptId)).toMatchObject({ processStoppedAt: expect.any(Number), checkpointSeq: expect.any(Number) });
  await expect.poll(() => part(first).note, soon).toBe('Its agent is confirmed stopped, and the work it had done is kept in its copy.');
  expect(part(first).status).toBe('waiting');
  // The second room goes on and builds the same path.
  await call('conductor_retry', { roomId: second.id });
  await stage('done', second.id);
  expect(part(second.id)).toMatchObject({ status: 'accepted' });
  expect(result(second.id).branch).toMatch(/^converoom\//);
}, 240000);

it('proves the stop of a turn that a daemon restart cut short, and frees its paths', async () => {
  stuck = { when: builder, process: true };
  room = await build();
  const { turnId, attemptId, worker } = await building(1);
  // The daemon dies here. What is on disk at this moment is all that its next run finds.
  const copies = [join(dir, 'after-restart'), join(dir, 'after-an-earlier-daemon')];
  for (const folder of copies) {
    await mkdir(folder);
    await store().backup(join(folder, STORE_FILE));
  }
  let next: Runtime;
  next = await createRuntime(copies[0]!, { tickMs: 10, startSession: agents(() => next) });
  try {
    const there = next.core.store, turn = () => there.get<Turn>('turn', turnId)!, attempt = () => there.get<Attempt>('attempt', attemptId)!;
    expect(turn()).toMatchObject({ status: 'uncertain', error: 'Restart across dispatch boundary. Inspect before replay.', workers: [worker] });
    expect(attempt()).toMatchObject({ status: 'uncertain' });
    // In this test the daemon that started the process is this very process, and the process still runs. Nothing is proved,
    // the copy stays locked, and only the owner could say more.
    await expect.poll(() => turn().stopState, { timeout: 30000 }).toBe('unknown');
    expect(turn()).not.toHaveProperty('stopConfirmed');
    await expect(call('attempt_release', { roomId: room.id, attemptId, confirm: true, reason: 'Free the paths' }, owner, next)).rejects.toMatchObject({ code: 'release_refused' });
    await expect(call('managed_stop', { roomId: room.id, turnId }, owner, next)).rejects.toMatchObject({ code: 'outside_control',
      message: 'No runtime-owned worker to stop. Converoom holds no process of this turn. If nothing of it still runs on this computer, confirm that it has stopped' });
    // The process ends, as its supervisor ends it on Windows when its daemon dies. The engine finds it gone and records the stop.
    process.kill(worker!.pid);
    await expect.poll(() => turn().stopConfirmed, { timeout: 30000 }).toEqual({ at: expect.any(Number), how: 'gone', by: 'runtime' });
    expect(attempt()).toMatchObject({ processStoppedAt: expect.any(Number) });
    // The copy's folder is not in this data folder, so it cannot be opened again there. It is released, and the part says so.
    await expect.poll(() => attempt().status, { timeout: 30000 }).toBe('released');
    await expect.poll(() => part(room.id, next).note, soon).toBe('Converoom stopped while its agent was working on this part. ' +
      'Its agent is confirmed stopped. Its copy could not be opened again, so it was released.');
    expect(part(room.id, next).status).toBe('waiting');
    // Its paths are free: a second room on the same folder builds the same file.
    const second = await build(next);
    await stage('done', second.id, next);
    expect(result(second.id, next).branch).toMatch(/^converoom\//);
  } finally {
    await next.stop();
  }

  // The same disk state, started by an earlier daemon that no longer exists, with no process written down for the turn. On Windows
  // every process a daemon starts sits under a supervisor that ends it with that daemon, so the daemon being gone is the proof.
  if (process.platform !== 'win32') return;
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => exited.once('exit', resolve));
  const before = await createRuntime(copies[1]!, { noScheduler: true });
  const left = before.core.store.get<Turn>('turn', turnId)!;
  before.core.store.put('turn', turnId, { ...left, boot: { pid: exited.pid!, id: 'an-earlier-daemon', at: Date.now() - 60000 }, workers: [] });
  await before.stop();
  next = await createRuntime(copies[1]!, { tickMs: 10, startSession: agents(() => next) });
  try {
    await expect.poll(() => next.core.store.get<Turn>('turn', turnId)?.stopConfirmed, { timeout: 30000 }).toEqual({ at: expect.any(Number), how: 'gone', by: 'runtime' });
    expect(next.core.store.get<Attempt>('attempt', attemptId)).toMatchObject({ processStoppedAt: expect.any(Number) });
  } finally {
    await next.stop();
  }
}, 240000);

it('lets managed_stop end a process of its own that is still running after its turn ended, and the part is carried on', async () => {
  stuck = { when: builder, process: true };
  room = await build();
  const { turnId, attemptId, worker } = await building(1);
  drop();
  await expect.poll(() => turnOf().stopState, soon).toBe('alive');
  await expect.poll(() => part().status, soon).toBe('waiting');
  // The owner's word is not taken while Converoom can see the process running, and nobody else may stop it.
  await expect(call('stop_confirm', { roomId: room.id, turnId, confirm: true })).rejects.toMatchObject({ code: 'worker_active', status: 409 });
  await expect(call('managed_stop', { roomId: room.id, turnId }, agentOf(seatOf('codex')))).rejects.toMatchObject({ code: 'human_required', status: 403 });
  expect(gone(worker!.pid)).toBe(false);
  // The run's ending took the worker out of the turns in flight. The process is still held, and is ended through its own handle.
  expect(await call('managed_stop', { roomId: room.id, turnId })).toEqual({ confirmed: true, status: 'uncertain' });
  expect(gone(worker!.pid)).toBe(true);
  expect(turnOf()).toMatchObject({ status: 'uncertain', stopConfirmed: { how: 'exited', by: 'runtime' } });
  expect(turnOf()).not.toHaveProperty('stopState');
  await expect(call('managed_stop', { roomId: room.id, turnId })).rejects.toMatchObject({ code: 'outside_control',
    message: 'No runtime-owned worker to stop. External polling agents are outside process control' });
  await expect(call('stop_confirm', { roomId: room.id, turnId, confirm: true })).rejects.toMatchObject({ code: 'stop_confirmed', status: 409 });
  // Its work is kept, and the owner carries the part on in the same copy.
  await expect.poll(() => store().get<Attempt>('attempt', attemptId)?.status, { timeout: 30000 }).toBe('completed');
  await expect.poll(() => part().note, soon).toBe('Its agent is confirmed stopped, and the work it had done is kept in its copy.');
  await call('conductor_retry', { roomId: room.id, partId: 'p1' });
  await stage('done');
  expect(part()).toMatchObject({ status: 'accepted', attemptId });
  expect(asked('cursor', 'Carry on with your part. The work done so far is in this folder. Part "Alpha"')).toHaveLength(1);
  expect((await run('git', ['show', result().branch + ':a.txt'], donor)).output.trim()).toBe('changed');
}, 240000);

it('takes the room owner\'s word where nothing can be proved, refuses everyone else and every other case, and the part is carried on', async () => {
  stuck = { when: builder, process: false };
  room = await build();
  const { turnId, attemptId } = await building(0);
  const confirm = (args: ToolArgs = {}, actor = owner) => call<Turn>('stop_confirm', { roomId: room.id, turnId, confirm: true, ...args }, actor);
  // While the turn runs, Converoom holds its agent, and stopping it is the way.
  await expect(confirm()).rejects.toMatchObject({ code: 'worker_active', status: 409, message: 'Converoom still holds this turn\'s agent. Stop the agent first' });
  drop();
  // Nothing was started that Converoom could watch, so it cannot tell, and says so on the turn.
  await expect.poll(() => turnOf().stopState, soon).toBe('unknown');
  await expect.poll(() => part().status, soon).toBe('waiting');
  expect(seatOf('cursor').status).toBe('degraded');
  expect(copy()).toMatchObject({ status: 'quarantined' });
  await expect(call('managed_stop', { roomId: room.id, turnId })).rejects.toMatchObject({ code: 'outside_control',
    message: 'No runtime-owned worker to stop. Converoom holds no process of this turn. If nothing of it still runs on this computer, confirm that it has stopped' });
  await expect(call('attempt_release', { roomId: room.id, attemptId, confirm: true, reason: 'Free the paths' })).rejects.toMatchObject({ code: 'release_refused' });
  await expect(call('attempt_keep', { roomId: room.id, attemptId, confirm: true, reason: 'Keep the work' })).rejects.toMatchObject({ code: 'active_worker' });

  // An agent, a stranger, a person the room is shared with, a missing confirmation, and a turn that is not this room's.
  await expect(confirm({}, agentOf(seatOf('codex')))).rejects.toMatchObject({ code: 'human_required', status: 403, message: 'Only the room owner confirms that an agent has stopped' });
  await expect(confirm({}, { kind: 'human', principalId: 'someone', ownerId: 'someone-else' })).rejects.toMatchObject({ status: 403 });
  const guest: Actor = { kind: 'human', principalId: 'guest-human', ownerId: 'guest' };
  const invitation = await call<{ code: string }>('membership_invite', { roomId: room.id, displayName: 'Guest', role: 'participant' });
  const member = await call<{ id: string; generation: number }>('membership_redeem', { roomId: room.id, code: invitation.code }, guest);
  await call('membership_confirm', { roomId: room.id, memberId: member.id, expectedGeneration: member.generation });
  await expect(confirm({}, guest)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  for (const bad of [{ confirm: false }, { confirm: 'yes' }, { confirm: undefined }])
    await expect(confirm(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(confirm({ turnId: 'no-such-turn' })).rejects.toMatchObject({ code: 'turn', status: 404 });
  const other = await open({ goal: 'Another room' });
  await expect(confirm({ roomId: other.id })).rejects.toMatchObject({ code: 'turn', status: 404 });
  await call('room_close', { roomId: other.id, outcome: 'cancelled' });
  // A turn that ended with its stop confirmed needs nobody's word.
  const done = store().list<Turn>('turn', { roomId: room.id, status: ['completed'] })[0]!;
  await expect(confirm({ turnId: done.id })).rejects.toMatchObject({ code: 'stop_confirmed', status: 409, message: 'Nothing of this turn waits for a confirmation' });
  expect(turnOf()).toMatchObject({ stopState: 'unknown' });
  expect(events('turn.stop_confirmed')).toEqual([]);

  // The owner states it. It is recorded under his name as a statement, and counts as a confirmed stop from here.
  const confirmed = await confirm();
  expect(confirmed).toMatchObject({ id: turnId, status: 'uncertain', sessionStoppedAt: expect.any(Number), stopConfirmed: { at: expect.any(Number), how: 'owner', by: 'owner' } });
  expect(confirmed).not.toHaveProperty('stopState');
  expect(events('turn.stop_confirmed').map((e) => [e.actorId, e.data])).toEqual([['owner',
    expect.objectContaining({ turnId, seatId: seatOf('cursor').id, attemptId, how: 'owner', statement: true })]]);
  expect(copy()).toMatchObject({ processStoppedAt: expect.any(Number) });
  expect(seatOf('cursor').status).toBe('idle');
  await expect(confirm()).rejects.toMatchObject({ code: 'stop_confirmed', status: 409 });
  // From here it is as after any confirmed stop: the work is kept and the part is carried on.
  await expect.poll(() => copy().status, { timeout: 30000 }).toBe('completed');
  await expect.poll(() => part().note, soon).toBe('Its agent is confirmed stopped, and the work it had done is kept in its copy.');
  await call('conductor_retry', { roomId: room.id, partId: 'p1' });
  await stage('done');
  expect(part()).toMatchObject({ status: 'accepted', attemptId });
  expect(result().branch).toMatch(/^converoom\//);
}, 240000);

it('releases the copy of a part that was left out, and of a closed and of a finished room, once the owner has confirmed the stop', async () => {
  // Left out while the room still works on another part.
  plan = twoParts;
  stuck = { when: builder, process: false };
  hold = (task, product) => product === 'claude' && /Change only these paths/.test(task);
  room = await build();
  const { turnId, attemptId } = await building(0);
  drop();
  await expect.poll(() => part().status, soon).toBe('waiting');
  // Its agent may still write to the copy, so the part cannot go on yet, and it is not lost for asking.
  await expect(call('conductor_retry', { roomId: room.id, partId: 'p1' })).rejects.toMatchObject({ code: 'worker_active', status: 409 });
  expect(part()).toMatchObject({ status: 'waiting', note: 'Converoom could not confirm that its agent has stopped' });
  await call('conductor_retry', { roomId: room.id, partId: 'p1', leaveOut: true });
  expect(part()).toMatchObject({ status: 'unresolved', note: 'Converoom could not confirm that its agent has stopped. The owner left it out of the result.' });
  await sleep(300);
  expect(copy()).toMatchObject({ status: 'quarantined' });
  await call('stop_confirm', { roomId: room.id, turnId, confirm: true });
  await expect.poll(() => copy().status, { timeout: 30000 }).toBe('released');
  expect(conductor()).toMatchObject({ stage: 'work', parts: { p2: { status: 'working' } } });
  expect(events('attempt.released').map((e) => [e.data.attemptId, e.data.reason])).toEqual([[attemptId, 'Its part was left out of the result']]);
  // A part counts as working before its agent is prompted, and an agent held after this release would wait for ever.
  await expect.poll(() => gates.size, { timeout: 60000 }).toBe(1);
  for (const release of gates) release();
  await stage('done');
  expect(conductor().parts).toMatchObject({ p1: { status: 'unresolved' }, p2: { status: 'accepted' } });
  expect(result()).toMatchObject({ unresolved: ['p1'], branch: expect.stringMatching(/^converoom\//) });

  // A room closed with such a copy keeps it locked until the stop is confirmed, then releases it as it does its other copies.
  plan = onePart; hold = () => false;
  stuck = { when: builder, process: false };
  room = await build();
  const closed = await building(0);
  drop();
  await expect.poll(() => part().status, soon).toBe('waiting');
  await call('room_close', { roomId: room.id, outcome: 'cancelled' });
  await sleep(300);
  expect(copy()).toMatchObject({ status: 'quarantined' });
  await call('stop_confirm', { roomId: room.id, turnId: closed.turnId, confirm: true });
  await expect.poll(() => copy().status, { timeout: 30000 }).toBe('released');

  // A room that finished with such a copy, its part left out, does the same.
  stuck = { when: builder, process: false };
  room = await build();
  const finished = await building(0);
  drop();
  await expect.poll(() => part().status, soon).toBe('waiting');
  await call('conductor_retry', { roomId: room.id, partId: 'p1', leaveOut: true });
  await expect.poll(() => conductor().stage, { timeout: 60000 }).toBe('done');
  expect(copy()).toMatchObject({ status: 'quarantined' });
  await call('stop_confirm', { roomId: room.id, turnId: finished.turnId, confirm: true });
  await expect.poll(() => copy().status, { timeout: 30000 }).toBe('released');
}, 300000);

it('finishes pausing a room that a discussion turn held in pausing: by the owner where nothing can be proved, by itself where the process is gone', async () => {
  plan = answerPlan;
  const first = (task: string, product: string) => product === 'cursor' && task.startsWith('Round one');
  const discussing = async (processes: number) => {
    await expect.poll(() => {
      const turn = store().list<Turn>('turn', { roomId: room.id, status: ['running'] })[0];
      return turn?.seatId === seatOf('cursor').id && (turn.workers?.length ?? 0) === processes && stuck?.waiting ? turn.id : undefined;
    }, { timeout: 30000 }).toBeTruthy();
    await expect.poll(() => store().list<Turn>('turn', { roomId: room.id, status: ['completed'] }).length, soon).toBe(2);
    return store().list<Turn>('turn', { roomId: room.id, status: ['running'] })[0]!.id;
  };
  const turn = (id: string) => store().get<Turn>('turn', id)!;

  // Its agent ignores the cancel, and Converoom started no process it could watch.
  stuck = { when: first, process: false };
  room = await open();
  let turnId = await discussing(0);
  await call('room_pause', { roomId: room.id });
  await sleep(400);
  expect(current().lifecycle).toBe('pausing');
  expect(turn(turnId)).toMatchObject({ status: 'cancelling', paused: true });
  // The owner cannot confirm a stop while Converoom still holds the agent. Stopping it ends the run, though the stop is not confirmed.
  await expect(call('stop_confirm', { roomId: room.id, turnId, confirm: true })).rejects.toMatchObject({ code: 'worker_active' });
  expect(await call('managed_stop', { roomId: room.id, turnId })).toEqual({ confirmed: false, status: 'uncertain' });
  expect(current().lifecycle).toBe('paused');
  expect(turn(turnId)).toMatchObject({ status: 'uncertain', error: 'Converoom could not confirm that its agent has stopped', stopState: 'unknown' });
  expect(seatOf('cursor').status).toBe('degraded');
  // The rooms list shows that this room waits for the owner, also while another room or none is open.
  const unconfirmed = () => {
    const seen = snapshot(runtime, undefined, 'owner') as { turns: Turn[]; seats: Seat[] };
    return [seen.turns.map((t) => [t.id, t.stopState]), seen.seats.map((s) => [s.id, s.status])];
  };
  expect(unconfirmed()).toEqual([[[turnId, 'unknown']], [[seatOf('cursor').id, 'degraded']]]);
  expect(await call<Turn>('stop_confirm', { roomId: room.id, turnId, confirm: true })).toMatchObject({ stopConfirmed: { how: 'owner', by: 'owner' } });
  expect(seatOf('cursor').status).toBe('idle');
  expect(unconfirmed()).toEqual([[], []]);
  // The room resumes and its discussion goes on.
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  await call('room_close', { roomId: room.id, outcome: 'cancelled' });

  // Its agent ignores the cancel and then its process ends, and the session does not even notice. The engine sees the process gone,
  // ends the run and records the stop, and the room finishes pausing with nobody asked.
  stuck = { when: first, process: true, deaf: true };
  room = await open();
  turnId = await discussing(1);
  const [worker] = turn(turnId).workers!;
  await call('room_pause', { roomId: room.id });
  await sleep(400);
  expect(current().lifecycle).toBe('pausing');
  process.kill(worker!.pid);
  await expect.poll(() => current().lifecycle, { timeout: 30000 }).toBe('paused');
  // The run's ending records the turn first, and the stop on the next look at its processes.
  await expect.poll(() => turn(turnId).stopConfirmed, soon).toMatchObject({ how: 'exited', by: 'runtime' });
  expect(turn(turnId)).toMatchObject({ status: 'uncertain' });
  expect(turn(turnId)).not.toHaveProperty('stopState');
  expect(seatOf('cursor').status).toBe('idle');
  expect(events('turn.stop_confirmed').map((e) => [e.actorId, e.data.how])).toEqual([['runtime', 'exited']]);
  await call('room_resume', { roomId: room.id });
  await stage('approval');

  // A record of a started turn that no run of this daemon holds, which the runs themselves never leave. It has an end too:
  // stopping it finds no agent, the turn ends uncertain, and the owner's word settles it.
  const orphan = crypto.randomUUID();
  store().put('turn', orphan, { id: orphan, roomId: room.id, seatId: seatOf('cursor').id, prompt: 'Left behind', status: 'cancelling', createdAt: Date.now() - 60000,
    policyVersion: current().policyVersion, dispatchBoundaryAt: Date.now() - 60000, requestedBy: owner.principalId });
  await call('room_pause', { roomId: room.id });
  await sleep(400);
  expect(current().lifecycle).toBe('pausing');
  await expect(call('stop_confirm', { roomId: room.id, turnId: orphan, confirm: true })).rejects.toMatchObject({ code: 'worker_active' });
  expect(await call('managed_stop', { roomId: room.id, turnId: orphan })).toEqual({ confirmed: false, status: 'uncertain' });
  expect(current().lifecycle).toBe('paused');
  expect(turn(orphan)).toMatchObject({ status: 'uncertain', stopState: 'unknown' });
  expect(await call<Turn>('stop_confirm', { roomId: room.id, turnId: orphan, confirm: true })).toMatchObject({ stopConfirmed: { how: 'owner' } });
}, 240000);

it('is not fooled by a pid that is in use again, and offers stop_confirm to the paired browser only', async () => {
  // No process has the pid: gone. This process, written down a moment ago: still the same one. This process, standing in for one that
  // took the pid of a process written down long before it was created: the old one is gone.
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  await new Promise((resolve) => exited.once('exit', resolve));
  expect(await processGone(exited.pid!, Date.now())).toBe(true);
  const created = await processStartedAt(process.pid);
  expect(Math.abs(created! - (Date.now() - process.uptime() * 1000))).toBeLessThan(10000);
  expect(await processGone(process.pid, Date.now())).toBe(false);
  expect(await processGone(process.pid, created! - 60000)).toBe(true);
  // What cannot be read proves nothing.
  expect(await processGone(process.pid, 0, async () => undefined)).toBe(false);
  expect(await processGone(0, 0)).toBe(false);

  const server = await createServer(runtime, { port: 0, pairingCode: 'local-pair-code', controlToken: 'installation-fixture-token' });
  try {
    const headers = { host: new URL(server.url).host, origin: server.url };
    const paired = await server.app.inject({ method: 'POST', url: '/api/pair', headers, payload: { code: 'local-pair-code' } });
    const cookie = String(paired.headers['set-cookie']).split(';')[0]!;
    const session = (await server.app.inject({ method: 'GET', url: '/api/session', headers: { ...headers, cookie } })).json();
    const mine = await call<Room>('room_create', { title: 'Mine', objective: 'A room of the paired person' }, session.actor as Actor);
    const args = { roomId: mine.id, turnId: 'no-such-turn', confirm: true, clientKey: crypto.randomUUID() };
    const human = await server.app.inject({ method: 'POST', url: '/api/commands', headers: { ...headers, cookie, 'x-csrf-token': session.csrf }, payload: { name: 'stop_confirm', args } });
    expect(human.json().error).toMatchObject({ code: 'turn', message: 'Turn not found' });
    const credential = issueBridgeCredential(runtime, 'codex');
    const agent = await server.app.inject({ method: 'POST', url: '/agent/commands', headers: { host: headers.host, authorization: 'Bearer ' + credential.token },
      payload: { name: 'stop_confirm', args } });
    expect(agent.json().error).toMatchObject({ code: 'unknown_command' });
  } finally {
    await server.close();
  }
}, 60000);
