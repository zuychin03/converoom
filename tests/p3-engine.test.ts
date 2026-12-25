import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import type { Actor, Conductor, Event, Plan, Preference, Room, RoomResult, Runtime, Seat, Team, ToolArgs, Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const other: Actor = { kind: 'human', principalId: 'other', ownerId: 'other' };
const TEAM = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }];
const ENDED = ['completed', 'failed', 'cancelled', 'uncertain'];
type Team3 = { lead: Seat; second: Seat; third: Seat };
let dir: string, donor: string, runtime: Runtime, room: Room, lead: Seat;
// The stand-in agents: the plan the lead submits, which turns wait until they are cancelled, and what a builder writes.
let plan: (s: Team3) => ToolArgs, hold: (task: string) => boolean, work: (cwd: string) => Promise<void>;
let tasks: { product: string; task: string }[], held: Set<() => void>;
// The stand-ins for the operating system's folder chooser and file manager.
let pick: () => Promise<string | undefined>, opened: string[];
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const turns = () => store().list<Turn>('turn', { roomId: room.id });
const events = (type?: string) => store().events(room.id, 0, 1000).filter((e: Event) => !type || e.type === type);
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const git = async (...args: string[]) => (await run('git', args, donor)).output.trim();
const node = (script: string) => ({ executable: process.execPath, args: ['-e', script], timeoutMs: 20000 });
const answerPlan = (s: Team3): ToolArgs => ({ type: 'answer', summary: 'Compare the two caches and recommend one.',
  parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id }] });
const buildPlan = (checks: ToolArgs[]) => (s: Team3): ToolArgs => ({ type: 'build', summary: 'Change one file.', checks,
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id, paths: ['a.txt'] }] });

beforeEach(async () => {
  plan = answerPlan; hold = () => false; work = (cwd) => writeFile(join(cwd, 'a.txt'), 'changed\n');
  tasks = []; held = new Set(); pick = async () => undefined; opened = [];
  dir = await mkdtemp(join(tmpdir(), 'converoom-p3-'));
  donor = join(dir, 'donor');
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10, pickFolder: () => pick(), openFolder: async (path) => { opened.push(path); },
    startSession: async (product, cwd) => {
      let release = () => {}, stopped = false;
      return { id: 'fixture-' + product, product, capabilities: [],
        prompt: async (text: string) => {
          const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
          tasks.push({ product, task });
          if (hold(task)) await new Promise<void>((resolve) => { release = resolve; held.add(resolve); });
          else await sleep(20);
          if (stopped) return 'Stopped.';
          if (task.includes('plan_submit')) {
            const seats = store().list<Seat>('seat', { roomId: seat.roomId }), rest = seats.filter((s) => s.role !== 'host');
            await call('plan_submit', { roomId: seat.roomId, ...plan({ lead: seat, second: rest[0]!, third: rest[1]! }) }, agentOf(seat));
            return 'The plan is submitted.';
          }
          if (task.includes('review_verdict')) {
            await call('review_verdict', { roomId: seat.roomId, manifestId: /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict: 'accept', reason: 'Sound.' }, agentOf(seat));
            return 'Accepted.';
          }
          if (/Change only these paths/.test(task)) {
            await work(cwd);
            return 'Built.';
          }
          return 'Answer from ' + product;
        },
        cancel: async () => { stopped = true; release(); }, close: async () => true };
    } });
});
afterEach(async () => {
  for (const release of held) release();
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function open(args: ToolArgs = {}) {
  room = await call<Room>('room_create', { goal: 'Decide which cache to use', seats: TEAM, ...args });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  lead = store().list<Seat>('seat', { roomId: room.id }).find((s) => s.role === 'host')!;
}
async function project() {
  await mkdir(donor, { recursive: true });
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
}
// A conducted room on the fixture project, taken to an approved build plan.
async function build(checks: ToolArgs[]) {
  plan = buildPlan(checks);
  const repo = await call('repo_register', { path: donor });
  await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id });
  await waiting();
  const proposed = proposal();
  await call('plan_approve', { roomId: room.id, planId: proposed.id, digest: proposed.digest });
}
const waiting = () => expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
const proposal = () => store().get<Plan>('plan', conductor().planId!)!;
const decide = () => ({ roomId: room.id, planId: proposal().id, digest: proposal().digest });
const finished = () => expect.poll(() => {
  const con = conductor();
  if (con.blocked || Object.values(con.parts).some((p) => p.status === 'waiting')) throw new Error('The room stopped: ' + JSON.stringify({ blocked: con.blocked, parts: con.parts }));
  return con.stage;
}, { timeout: 110000, interval: 100 }).toBe('done');
const settled = () => expect.poll(() => turns().every((t) => ENDED.includes(t.status)), { timeout: 30000 }).toBe(true);
// What must not appear once the owner has closed the room.
const afterClose = () => {
  const closed = events('room.lifecycle').at(-1)!.seq;
  return events().filter((e) => e.seq > closed).map((e) => e.type)
    .filter((type) => ['turn.queued', 'turn.started', 'discussion.round', 'part.status', 'conductor.blocked', 'plan.proposed', 'result.ready', 'candidate.exported'].includes(type));
};

it('holds a plan\'s timer while the owner replies and moves it later by the time held', async () => {
  await open({ planTimerMs: 60000 });
  await waiting();
  const first = proposal();
  expect(first.autoApproveAt).toBeGreaterThan(Date.now() + 50000);
  await expect(call('plan_hold', { ...decide(), hold: true }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await expect(call('plan_hold', { ...decide(), hold: true }, other)).rejects.toMatchObject({ code: 'membership' });
  await expect(call('plan_hold', { ...decide(), digest: 'other', hold: true })).rejects.toMatchObject({ code: 'plan_changed' });
  await expect(call('plan_hold', { ...decide(), hold: 'yes' })).rejects.toMatchObject({ code: 'invalid_argument' });
  // Releasing a timer that is not held changes nothing.
  expect(await call<Plan>('plan_hold', { ...decide(), hold: false })).toEqual(first);

  const heldPlan = await call<Plan>('plan_hold', { ...decide(), hold: true });
  expect(heldPlan).toMatchObject({ status: 'proposed', autoApproveAt: first.autoApproveAt, heldAt: expect.any(Number) });
  expect(await call<Plan>('plan_hold', { ...decide(), hold: true })).toEqual(heldPlan);
  // The timer does not approve a held plan, however late it is.
  runtime.core.conductor.advance(room.id, Date.now() + 3600000);
  expect(conductor().stage).toBe('approval');
  expect(proposal().status).toBe('proposed');

  await sleep(120);
  const released = await call<Plan>('plan_hold', { ...decide(), hold: false });
  expect(released).not.toHaveProperty('heldAt');
  expect(released.autoApproveAt! - first.autoApproveAt!).toBeGreaterThanOrEqual(100);
  expect(released.autoApproveAt! - first.autoApproveAt!).toBeLessThan(10000);
  expect(await call<Plan>('plan_hold', { ...decide(), hold: false })).toEqual(released);
  expect(events('plan.timer').map((e) => [e.actorId, e.data.held, e.data.autoApproveAt]))
    .toEqual([['owner', true, first.autoApproveAt], ['owner', false, released.autoApproveAt]]);

  // The moved timer still approves the plan when it ends.
  runtime.core.conductor.advance(room.id, released.autoApproveAt! - 50);
  expect(conductor().stage).toBe('approval');
  runtime.core.conductor.advance(room.id, released.autoApproveAt! + 1);
  expect(proposal()).toMatchObject({ status: 'approved', approvedBy: 'runtime', timer: true });
  await expect(call('plan_hold', { ...decide(), hold: true })).rejects.toMatchObject({ code: 'stage' });
}, 60000);

it('turns a plan\'s timer off so the plan waits for the owner', async () => {
  await open({ planTimerMs: 60000 });
  await waiting();
  await expect(call('plan_wait', decide(), agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await expect(call('plan_wait', { ...decide(), planId: 'other' })).rejects.toMatchObject({ code: 'plan_changed' });
  await call('plan_hold', { ...decide(), hold: true });
  const kept = await call<Plan>('plan_wait', decide());
  expect(kept).toMatchObject({ id: proposal().id, status: 'proposed' });
  expect(kept).not.toHaveProperty('autoApproveAt');
  expect(kept).not.toHaveProperty('heldAt');
  expect(proposal()).toEqual(kept);
  expect(events('plan.waiting').map((e) => [e.actorId, e.data.planId, e.data.digest])).toEqual([['owner', kept.id, kept.digest]]);
  runtime.core.conductor.advance(room.id, Date.now() + 2 * 86400000);
  expect(conductor().stage).toBe('approval');
  expect(proposal().status).toBe('proposed');
  // With no timer left, both commands leave the plan as it is.
  expect(await call<Plan>('plan_wait', decide())).toEqual(kept);
  expect(await call<Plan>('plan_hold', { ...decide(), hold: true })).toEqual(kept);
  expect(events('plan.waiting')).toHaveLength(1);
  expect(await call('plan_approve', decide())).toMatchObject({ status: 'approved', approvedBy: 'owner' });
  await expect(call('plan_wait', decide())).rejects.toMatchObject({ code: 'stage' });
}, 60000);

it('says whether a folder is a project that a room can use, and creates nothing', async () => {
  await project();
  const plain = join(dir, 'plain'), unborn = join(dir, 'unborn'), secrets = join(dir, 'secrets');
  await mkdir(join(donor, 'sub'));
  for (const path of [plain, unborn, secrets]) await mkdir(path);
  await run('git', ['init', '-b', 'main'], unborn);
  await run('git', ['init', '-b', 'main'], secrets);
  await writeFile(join(secrets, '.env'), 'FIXTURE=1\n');
  await run('git', ['add', '.'], secrets);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], secrets);
  const status = await git('status', '--porcelain', '--ignored');
  const check = async (path?: unknown) => (await call<{ state: string }>('project_check', path === undefined ? {} : { path })).state;
  expect(await check()).toBe('empty');
  expect(await check('')).toBe('empty');
  expect(await check('   ')).toBe('empty');
  expect(await check('donor')).toBe('missing');
  expect(await check(join(dir, 'nowhere'))).toBe('missing');
  expect(await check(join(donor, 'a.txt'))).toBe('missing');
  // A folder that is no repository root with a commit gets no reason: the state says it all.
  for (const path of [plain, unborn, join(donor, 'sub')]) expect(await call('project_check', { path })).toStrictEqual({ state: 'not_project' });
  // A repository root that repo_register refuses for another rule gets the refusal itself, word for word, so the owner can act on it.
  const refusal = (path: string) => call('repo_register', { path }).then(() => 'registered', (e: { code: string; message: string }) => e.code + ': ' + e.message);
  expect(await refusal(secrets)).toBe('sensitive_source: Git tracks .env in this project, and a file with that name usually holds sensitive data. ' +
    'Take it out of Git, for example with git rm --cached, then try again');
  expect(await call('project_check', { path: secrets })).toStrictEqual({ state: 'not_project', reason: (await refusal(secrets)).slice('sensitive_source: '.length) });
  await mkdir(join(secrets, 'config'));
  for (const name of ['.env.example', '.env.local', 'config/credentials.json', 'id_rsa']) await writeFile(join(secrets, name), 'FIXTURE=1\n');
  await run('git', ['add', '.'], secrets);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'More'], secrets);
  expect(await call('project_check', { path: secrets })).toStrictEqual({ state: 'not_project',
    reason: 'Git tracks .env, .env.local, config/credentials.json and 1 more in this project, and files with those names usually hold sensitive data. ' +
      'Take them out of Git, for example with git rm --cached, then try again' });
  // Source a snapshot cannot carry is refused the same way, and what Git ignores does not count.
  const big = join(dir, 'big');
  await mkdir(big);
  await run('git', ['init', '-b', 'main'], big);
  await writeFile(join(big, 'a.txt'), 'a\n');
  await run('git', ['add', '.'], big);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], big);
  await writeFile(join(big, 'data.bin'), Buffer.alloc(51 * 1024 * 1024));
  expect(await refusal(big)).toBe('artefact_limit: Source exceeds 50 MiB');
  expect(await call('project_check', { path: big })).toStrictEqual({ state: 'not_project', reason: 'Source exceeds 50 MiB' });
  await writeFile(join(big, '.gitignore'), 'data.bin\n');
  expect(await call('project_check', { path: big })).toStrictEqual({ state: 'project' });
  expect(await check(donor)).toBe('project');
  expect(await check('  ' + donor + '  ')).toBe('project');
  expect(await call('project_check', { path: donor })).toStrictEqual({ state: 'project' });
  await expect(call('project_check', { path: 7 })).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('project_check', { path: donor }, { kind: 'agent', principalId: 'agent', ownerId: 'owner' })).rejects.toMatchObject({ code: 'human_required' });
  expect(store().list('repo')).toEqual([]);
  expect(store().entries('command').filter((e) => e.id.includes('project_check'))).toEqual([]);
  expect(await git('status', '--porcelain', '--ignored')).toBe(status);
  // What it calls a project is what repo_register accepts.
  expect(await call('repo_register', { path: donor })).toMatchObject({ path: await realpath(donor) });
}, 60000);

it('opens one folder chooser at a time and returns the chosen path or a cancellation', async () => {
  pick = async () => 'C:\\Projects\\converoom';
  expect(await call('folder_pick')).toEqual({ path: 'C:\\Projects\\converoom' });
  pick = async () => undefined;
  expect(await call('folder_pick')).toEqual({ cancelled: true });
  await expect(call('folder_pick', {}, { kind: 'agent', principalId: 'agent', ownerId: 'owner' })).rejects.toMatchObject({ code: 'human_required' });
  let choose: (path: string | undefined) => void = () => {};
  pick = () => new Promise((resolve) => { choose = resolve; });
  const first = call('folder_pick');
  await expect(call('folder_pick')).rejects.toMatchObject({ code: 'chooser_open', status: 409 });
  choose('D:\\work');
  expect(await first).toEqual({ path: 'D:\\work' });
  // A chooser that fails leaves the next one free to open.
  pick = async () => { throw new Error('No display'); };
  await expect(call('folder_pick')).rejects.toThrow('No display');
  pick = async () => 'E:\\next';
  expect(await call('folder_pick')).toEqual({ path: 'E:\\next' });
});

it('closes a folder chooser left open for five minutes, and one still open when the runtime stops', async () => {
  const limited = await createRuntime(join(dir, 'limited'), { noScheduler: true, pickFolder: () => new Promise(() => {}) });
  const pickAgain = () => limited.core.dispatch(owner, 'folder_pick', { clientKey: crypto.randomUUID() });
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const left = pickAgain();
    await vi.advanceTimersByTimeAsync(299000);
    await expect(pickAgain()).rejects.toMatchObject({ code: 'chooser_open' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await left).toEqual({ cancelled: true });
    vi.useRealTimers();
    const open = pickAgain();
    await limited.stop();
    expect(await open).toEqual({ cancelled: true });
  } finally {
    vi.useRealTimers();
    await limited.stop();
  }
});

it('opens a room\'s project folder in the file manager', async () => {
  const folder = join(dir, 'folder');
  await mkdir(folder);
  room = await call<Room>('room_create', { title: 'Folder', objective: 'Read the project' });
  await expect(call('room_folder_open', { roomId: room.id })).rejects.toMatchObject({ code: 'project_folder', message: 'This room has no project folder' });
  await call('room_project_set', { roomId: room.id, path: folder });
  await expect(call('room_folder_open', { roomId: room.id }, { kind: 'agent', principalId: 'agent', ownerId: 'owner' })).rejects.toMatchObject({ code: 'membership' });
  await expect(call('room_folder_open', { roomId: room.id }, other)).rejects.toMatchObject({ code: 'membership' });
  expect(opened).toEqual([]);
  expect(await call('room_folder_open', { roomId: room.id })).toEqual({ opened: true });
  expect(opened).toEqual([await realpath(folder)]);
  // A closed room's folder can still be opened; one that has gone is said so.
  await call('room_close', { roomId: room.id });
  expect(await call('room_folder_open', { roomId: room.id })).toEqual({ opened: true });
  await rm(folder, { recursive: true });
  await expect(call('room_folder_open', { roomId: room.id })).rejects.toMatchObject({ code: 'project_folder', status: 404 });
  expect(opened).toHaveLength(2);
});

it('keeps the owner\'s limits for new conducted rooms and applies them when a room is opened with a goal', async () => {
  const set = (args: ToolArgs, actor = owner) => call<Preference>('preferences_set', args, actor);
  await expect(set({ maxReworks: 1 }, { kind: 'agent', principalId: 'agent', ownerId: 'owner' })).rejects.toMatchObject({ code: 'human_required' });
  for (const args of [{ maxReworks: 6 }, { maxReworks: -1 }, { maxReworks: 1.5 }, { maxReworks: '2' }, { maxTurnMs: 0 }, { maxTurnMs: '60000' },
    { maxTurnMs: null }, { maxRequestMs: 0 }, { maxRequestMs: '60000' }, { maxRequestMs: null }, { maxDurationMs: 0 }, { maxDurationMs: Number.NaN }] as ToolArgs[])
    await expect(set(args), JSON.stringify(args)).rejects.toMatchObject({ code: 'invalid_argument' });
  expect(store().get('preference', 'owner')).toBeUndefined();
  // With nothing saved a room takes the built-in limits.
  await open();
  expect(room.policy).toMatchObject({ maxTurnMs: 3600000, maxRequestMs: 120000, maxReworks: 2 });
  expect(room.policy).not.toHaveProperty('maxDurationMs');

  expect(await set({ maxReworks: 0 })).toEqual({ id: 'owner', ownerId: 'owner', maxTurnMs: 3600000, maxRequestMs: 120000, maxReworks: 0, maxDurationMs: null });
  expect(await set({ maxTurnMs: 1200000, maxRequestMs: 600000, maxReworks: 5, maxDurationMs: 7200000 }))
    .toEqual({ id: 'owner', ownerId: 'owner', maxTurnMs: 1200000, maxRequestMs: 600000, maxReworks: 5, maxDurationMs: 7200000 });
  await open();
  expect(room.policy).toMatchObject({ maxTurnMs: 1200000, maxRequestMs: 600000, maxReworks: 5, maxDurationMs: 7200000, maxActiveTurns: 3 });
  expect(store().get<{ policy: ToolArgs }>('policy', room.id + ':1')!.policy).toEqual(room.policy);

  // A limit above the ceiling the room policy allows is brought down to it; null switches the room time limit off and keeps the rest.
  expect(await set({ maxTurnMs: 10 * 86400000, maxRequestMs: 86400000, maxDurationMs: 365 * 86400000 }))
    .toMatchObject({ maxTurnMs: 86400000, maxRequestMs: 3600000, maxReworks: 5, maxDurationMs: 30 * 86400000 });
  expect(await set({ maxDurationMs: null })).toEqual({ id: 'owner', ownerId: 'owner', maxTurnMs: 86400000, maxRequestMs: 3600000, maxReworks: 5, maxDurationMs: null });
  await open();
  expect(room.policy).toMatchObject({ maxTurnMs: 86400000, maxRequestMs: 3600000, maxReworks: 5 });
  expect(room.policy).not.toHaveProperty('maxDurationMs');
  // Limits saved before 0.8.0 have no request limit, and a room opened with them gets the built-in one.
  store().put('preference', 'owner', { id: 'owner', ownerId: 'owner', maxTurnMs: 1200000, maxReworks: 1, maxDurationMs: null });
  await open();
  expect(room.policy).toMatchObject({ maxTurnMs: 1200000, maxRequestMs: 120000, maxReworks: 1 });

  // They are one owner's, and only for rooms opened with a goal.
  const theirs = await call<Room>('room_create', { goal: 'Another owner', seats: TEAM }, other);
  expect(theirs.policy).toMatchObject({ maxTurnMs: 3600000, maxReworks: 2 });
  const plain = await call<Room>('room_create', { title: 'Plain', objective: 'No goal' });
  expect(plain.policy).toMatchObject({ maxTurnMs: 3600000 });
  expect(plain.policy).not.toHaveProperty('maxReworks');
  expect(store().list<{ type: string }>('authority_audit').filter((r) => r.type === 'preferences.changed')).toHaveLength(4);
}, 60000);

it('saves, replaces and deletes the owner\'s teams', async () => {
  const seats = [{ product: 'codex', lead: true, model: 'gpt-6.2-sol', effort: 'high' }, { product: 'claude' }];
  const save = (args: ToolArgs, actor = owner) => call<Team>('team_save', args, actor);
  await expect(save({ name: 'Core', seats }, { kind: 'agent', principalId: 'agent', ownerId: 'owner' })).rejects.toMatchObject({ code: 'human_required' });
  for (const [args, message] of [
    [{ name: '', seats }, /Invalid name/],
    [{ name: 'x'.repeat(61), seats }, /1 to 60 characters/],
    [{ name: 'Core', seats: [seats[0]] }, /two to five agents/],
    [{ name: 'Core', seats: Array(6).fill({ product: 'claude' }) }, /two to five agents/],
    [{ name: 'Core', seats: [{ product: 'codex' }, { product: 'claude' }] }, /exactly one lead/],
    [{ name: 'Core', seats: [{ product: 'codex', lead: true }, { product: 'claude', lead: true }] }, /exactly one lead/],
    [{ name: 'Core', seats: [{ product: 'codex', lead: true }, { product: 'emacs' }] }, /Agent 2: choose an agent/],
    [{ name: 'Core', seats: [{ product: 'codex', lead: true }, { product: 'claude', effort: 'extreme' }] }, /Effort is low, medium, high or max/],
    [{ name: 'Core', seats: [{ product: 'codex', lead: true }, { product: 'claude', role: 'host' }] }, /Agent 2 takes only/],
    [{ name: 'Core', seats: [{ product: 'codex', lead: 'yes' }, { product: 'claude' }] }, /lead is true/],
  ] as [ToolArgs, RegExp][])
    await expect(save(args), String(message)).rejects.toMatchObject({ message: expect.stringMatching(message) });
  expect(store().list('team')).toEqual([]);

  const core = await save({ name: '  Core  ', seats: [...seats, { product: 'cursor', model: '', lead: false }] });
  expect(core).toEqual({ id: expect.any(String), ownerId: 'owner', name: 'Core', createdAt: expect.any(Number),
    seats: [{ product: 'codex', model: 'gpt-6.2-sol', effort: 'high', lead: true }, { product: 'claude' }, { product: 'cursor' }] });
  const pair = await save({ name: 'x'.repeat(60), seats: [{ product: 'claude', lead: true }, { product: 'codex' }] });
  // The same name replaces the team and keeps its place.
  const replaced = await save({ name: 'Core', seats: [{ product: 'claude', lead: true, effort: 'max' }, { product: 'opencode' }] });
  expect(replaced).toEqual({ ...core, seats: [{ product: 'claude', effort: 'max', lead: true }, { product: 'opencode' }] });
  expect(store().list<Team>('team').map((t) => t.id).sort()).toEqual([core.id, pair.id].sort());
  // Another owner's team of the same name is their own.
  const theirs = await save({ name: 'Core', seats }, other);
  expect(theirs.id).not.toBe(core.id);

  await expect(call('team_delete', { teamId: theirs.id })).rejects.toMatchObject({ code: 'team_not_found', status: 404 });
  await expect(call('team_delete', { teamId: core.id }, { kind: 'agent', principalId: 'agent', ownerId: 'owner' })).rejects.toMatchObject({ code: 'human_required' });
  expect(await call('team_delete', { teamId: core.id })).toEqual({ deleted: true });
  await expect(call('team_delete', { teamId: core.id })).rejects.toMatchObject({ code: 'team_not_found' });
  expect(store().list<Team>('team').map((t) => t.id).sort()).toEqual([pair.id, theirs.id].sort());
});

it('records each check command of a build plan with its outcome on the combined result', async () => {
  await project();
  await build([node('process.exit(require("fs").readFileSync("a.txt","utf8").includes("BROKEN")?1:0)'), node('process.exit(0)')]);
  await finished();
  const [tested] = store().list<RoomResult>('result', { roomId: room.id });
  expect(tested).toMatchObject({ kind: 'build', tested: true, unresolved: [], branch: expect.stringMatching(/^converoom\//) });
  expect(tested!.checks).toEqual([
    { command: expect.stringContaining('readFileSync'), status: 'passed', durationMs: expect.any(Number) },
    { command: expect.stringMatching(/ -e process\.exit\(0\)$/), status: 'passed', durationMs: expect.any(Number) },
  ]);
  // They are the commands as the combined result's verification ran them.
  const candidate = store().get<{ verificationId: string }>('candidate', conductor().candidateId!)!;
  const verification = store().get<{ status: string; checks: ToolArgs[] }>('verification', candidate.verificationId)!;
  expect(verification.status).toBe('passing');
  expect(tested!.checks!.map((c) => c.durationMs)).toEqual(verification.checks.map((c) => c.durationMs));

  // A build plan without checks has none to list, and a written answer has no list at all.
  await build([]);
  await finished();
  expect(store().list<RoomResult>('result', { roomId: room.id })[0]).toMatchObject({ kind: 'build', tested: false, checks: [] });
  plan = answerPlan;
  await open();
  await waiting();
  await call('plan_approve', decide());
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('done');
  expect(store().list<RoomResult>('result', { roomId: room.id })[0]).not.toHaveProperty('checks');
}, 240000);

it('stops the agents of a conducted room that is closed in its discussion, and starts nothing more', async () => {
  hold = (task) => task.startsWith('Round one');
  // Every agent is in its first turn.
  await open();
  await expect.poll(() => held.size, { timeout: 30000 }).toBe(3);
  expect(turns().map((t) => t.status)).toEqual(['running', 'running', 'running']);
  expect(await call('room_close', { roomId: room.id, outcome: 'cancelled', reason: 'Wrong goal' })).toMatchObject({ lifecycle: 'cancelled' });
  await settled();
  expect(turns().map((t) => t.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  const stopped = conductor(), asked = tasks.length;
  expect(stopped).toMatchObject({ stage: 'discuss1' });
  expect(stopped.blocked).toBeUndefined();
  await sleep(400);
  runtime.core.conductor.advance(room.id);
  expect(conductor()).toEqual(stopped);
  expect(turns()).toHaveLength(3);
  expect(tasks).toHaveLength(asked);
  expect(afterClose()).toEqual([]);
  expect(store().list('result', { roomId: room.id })).toEqual([]);
  await expect(call('conductor_retry', { roomId: room.id })).rejects.toMatchObject({ code: 'inactive' });

  // Closed the moment its first turns are requested, before they have all started.
  room = await call<Room>('room_create', { goal: 'Close at once', seats: TEAM });
  while (conductor().stage !== 'discuss1') await sleep(2);
  expect(await call('room_close', { roomId: room.id })).toMatchObject({ lifecycle: 'completed' });
  await settled();
  expect(turns().map((t) => t.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  await sleep(300);
  expect(conductor()).toMatchObject({ stage: 'discuss1' });
  expect(afterClose()).toEqual([]);

  // A plan left waiting in a closed room can no longer be approved.
  hold = () => false;
  await open({ planTimerMs: 60000 });
  await waiting();
  const left = decide();
  await call('room_close', { roomId: room.id });
  runtime.core.conductor.advance(room.id, Date.now() + 3600000);
  expect(proposal().status).toBe('proposed');
  await expect(call('plan_approve', left)).rejects.toMatchObject({ code: 'stage' });
  await expect(call('plan_wait', left)).rejects.toMatchObject({ code: 'stage' });
}, 90000);

it('stops a conducted room that is closed while it builds, with no branch and no further step', async () => {
  await project();
  // Closed while a builder is at work in its clone.
  hold = (task) => /Change only these paths/.test(task);
  await build([node('process.exit(0)')]);
  await expect.poll(() => held.size, { timeout: 60000 }).toBe(1);
  await expect.poll(() => conductor().parts.p1?.status, { timeout: 10000 }).toBe('working');
  expect(await call('room_close', { roomId: room.id, outcome: 'cancelled' })).toMatchObject({ lifecycle: 'cancelled' });
  await settled();
  expect(store().get<Turn>('turn', conductor().parts.p1!.turnId!)!.status).toBe('cancelled');
  // Its work is kept as a checkpoint in the clone, which no longer reserves the part's paths.
  const attemptId = conductor().parts.p1!.attemptId!;
  await expect.poll(() => store().get<{ status: string }>('attempt', attemptId)!.status, { timeout: 30000 }).toBe('completed');
  const stopped = conductor();
  await sleep(500);
  expect(conductor()).toEqual(stopped);
  expect(stopped).toMatchObject({ stage: 'work', parts: { p1: { status: 'working' } } });
  expect(stopped.blocked).toBeUndefined();
  expect(afterClose()).toEqual([]);
  expect(store().list('result', { roomId: room.id })).toEqual([]);
  expect(store().list('candidate', { roomId: room.id })).toEqual([]);
  expect(await git('branch', '--format=%(refname:short)')).toBe('main');
  await expect(call('conductor_retry', { roomId: room.id, partId: 'p1' })).rejects.toMatchObject({ code: 'inactive' });

  // Closed while the runtime is running a part's checks: the step under way ends there, and no reviewer is asked.
  hold = () => false;
  await build([node('setTimeout(() => process.exit(0), 3000)')]);
  const checking = () => store().entries('command', { status: ['working'] }).some((e) => e.id.includes(':verification_request:'));
  await expect.poll(checking, { timeout: 60000, interval: 20 }).toBe(true);
  await call('room_close', { roomId: room.id });
  expect(checking()).toBe(true);
  await expect.poll(() => store().list('verification', { roomId: room.id }).length, { timeout: 60000 }).toBe(1);
  await sleep(500);
  expect(conductor()).toMatchObject({ stage: 'work', parts: { p1: { status: 'submitted' } } });
  expect(conductor().blocked).toBeUndefined();
  expect(tasks.filter((t) => t.task.includes('review_verdict') && t.task.includes(conductor().parts.p1!.manifestId!))).toEqual([]);
  expect(turns().every((t) => ENDED.includes(t.status))).toBe(true);
  expect(afterClose()).toEqual([]);
  expect(await git('branch', '--format=%(refname:short)')).toBe('main');
}, 240000);
