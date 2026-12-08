import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import { ConveroomError, type Actor, type Conductor, type Event, type Plan, type Room, type RoomResult, type Runtime, type Seat, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let dir: string, donor: string, runtime: Runtime, room: Room, lead: Seat, second: Seat, third: Seat;
// The stand-in agents: what each builder writes, what each reviewer decides, and which turns fail or hang.
type Work = (cwd: string, task: string, product: string) => Promise<void>;
let work: Work, verdicts: Record<string, ('accept' | 'reject')[]>, fail: (product: string, task: string) => string | undefined, hang: (product: string, task: string) => boolean;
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
  verdicts = {}; fail = () => undefined; hang = () => false; plan = twoParts; tasks = []; coding = 0; most = 0; release = () => {};
  dir = await mkdtemp(join(tmpdir(), 'converoom-build-'));
  donor = join(dir, 'donor');
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await writeFile(join(donor, 'b.txt'), 'b\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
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
});
afterEach(async () => {
  vi.unstubAllEnvs();
  release();
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function open(policy: ToolArgs = {}) {
  const repo = await call('repo_register', { path: donor });
  room = await call<Room>('room_create', { goal: 'Change the files', workflow: 'coding', repoId: repo.id,
    seats: [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }] });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1, ...policy } });
  const seats = store().list<Seat>('seat', { roomId: room.id });
  lead = seats.find((s) => s.product === 'codex')!; second = seats.find((s) => s.product === 'cursor')!; third = seats.find((s) => s.product === 'claude')!;
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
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
  expect(conductor().parts).toMatchObject({ p1: { status: 'accepted', reworks: 0 }, p2: { status: 'accepted', reworks: 0 } });
  const delivered = result();
  expect(delivered).toMatchObject({ kind: 'build', branch: 'converoom/' + room.id.slice(0, 4) + '-change-the-files', unresolved: [], tested: true });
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

it('sends a rejected part and a part with failing checks back to its builder, and leaves out a part still rejected after two rounds', async () => {
  plan = onePart;
  verdicts = { claude: ['reject', 'accept'] };
  let turn = 0;
  work = async (cwd) => writeFile(join(cwd, 'a.txt'), ['BROKEN\n', 'lower\n', 'UPPER\n'][turn++] ?? 'UPPER\n');
  await open();
  await finished();
  // First the checks failed, then the reviewer rejected, then it was accepted: two rework rounds.
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', reworks: 2 });
  expect(asked('cursor', 'Rework your part')).toHaveLength(2);
  expect(asked('cursor', 'Rework your part')[0]!.task).toContain('The checks did not pass');
  expect(asked('cursor', 'Rework your part')[1]!.task).toContain('Use upper case.');
  expect(await git('show', result().branch + ':a.txt')).toBe('UPPER');

  verdicts = { claude: ['reject', 'reject', 'reject'] };
  turn = 1;
  await open();
  await finished();
  expect(conductor().parts.p1).toMatchObject({ status: 'unresolved', reworks: 2 });
  expect(conductor().parts.p1!.note).toMatch(/Still not accepted after 2 rework rounds/);
  expect(result()).toMatchObject({ unresolved: ['p1'] });
  expect(result().branch).toBeUndefined();
  expect(asked('codex', 'These parts were not finished, so say so plainly: Alpha.')).toHaveLength(1);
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
  expect(asked('cursor', 'Carry on with part "Alpha"')).toHaveLength(1);
}, 240000);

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
  tasks = [];
  plan = () => ({ type: 'build', summary: 'Change the other file.', checks: [passes],
    parts: [{ id: 'p1', title: 'Beta', detail: 'Change b.txt.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['b.txt'] }] });
  let seen = '';
  work = async (cwd) => {
    seen = await readFile(join(cwd, 'a.txt'), 'utf8');
    await writeFile(join(cwd, 'b.txt'), 'second change\n');
  };
  await expect(call('result_request_changes', { roomId: room.id, comment: 'Change b.txt too' }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await call('result_request_changes', { roomId: room.id, comment: 'Change b.txt too' });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('approval');
  expect(tasks.filter((t) => /^Round (one|two)/.test(t.task))).toHaveLength(0);
  expect(asked('codex', 'asks for changes: "Change b.txt too"')).toHaveLength(1);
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
