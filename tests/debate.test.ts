import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { exportTranscript } from '../packages/core/src/transcript.js';
import { ConveroomError, type Actor, type Conductor, type Event, type Plan, type Room, type RoomResult, type Runtime, type Seat, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let dir: string, runtime: Runtime, room: Room, lead: Seat, second: Seat, third: Seat;
// What each stand-in agent was asked, the tool calls it made that were refused, and how each one behaves.
let tasks: { product: string; task: string; text: string }[], refused: { product: string; tool: string; code: string }[];
let failWhen: (product: string, task: string) => boolean;
let failing: Set<string>, silent: Set<string>, unfair: Map<string, string>, hold: (task: string) => boolean, waiting: number;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: 'owner' });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const current = () => store().get<Room>('room', room.id)!;
const turns = () => store().list<Turn>('turn', { roomId: room.id });
const results = () => store().list<RoomResult>('result', { roomId: room.id }).sort((a, b) => a.createdAt - b.createdAt);
const events = (type: string) => store().events(room.id, 0, 4000).filter((e: Event) => e.type === type);
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const asked = (product: string, part: string) => tasks.filter((t) => t.product === product && t.task.includes(part));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tool = (product: string, name: string, args: ToolArgs, seat: Seat) =>
  call(name, { roomId: seat.roomId, ...args }, agentOf(seat)).catch((e: unknown) => { refused.push({ product, tool: name, code: (e as ConveroomError).code }); });

async function start() {
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10,
    startSession: async (product) => {
      let release = () => {}, stopped = false;
      return { id: 'fixture-' + product, product, capabilities: [],
        prompt: async (text: string) => {
          const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
          tasks.push({ product, task, text });
          if (hold(task)) {
            waiting++;
            await new Promise<void>((resolve) => { release = resolve; });
            waiting--;
          } else await sleep(30);
          if (stopped) return 'Stopped.';
          if (failing.has(product) || failWhen(product, task)) throw new ConveroomError('vendor_turn_failed', 'Usage limit reached');
          if (task.includes('position_submit') && !silent.has(product)) {
            await tool(product, 'position_submit', { recommendation: 'Yes from ' + product + '.', reasons: 'Reasons of ' + product + '.',
              checked: 'Checked by ' + product + '.', assumed: product === 'claude' ? '' : 'Assumed by ' + product + '.' }, seat);
            return 'View of ' + product + ', with its position.';
          }
          if (task.includes('summary_mark')) {
            const note = unfair.get(product);
            // A mark that says the summary is wrong needs a note; the first try without one is refused.
            if (note) await tool(product, 'summary_mark', { fair: false }, seat);
            await tool(product, 'summary_mark', note ? { fair: false, note } : { fair: true }, seat);
            return 'Checked.';
          }
          if (task.startsWith('Write the room\'s result')) return 'Summary by ' + product + ' (round ' + (conductor().rounds ?? 0) + ').';
          if (task.startsWith('These seats say')) return 'Revised summary by ' + product + '.';
          return 'Answer from ' + product + ' to: ' + task.slice(0, 24);
        },
        cancel: async () => { stopped = true; release(); }, close: async () => true };
    } });
}
async function open(args: ToolArgs = {}) {
  room = await call<Room>('room_create', { goal: 'Should we offer a debate room?\nThe second line is not the title.', resultType: 'debate',
    seats: [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }], ...args });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  const seats = store().list<Seat>('seat', { roomId: room.id });
  lead = seats.find((s) => s.product === 'codex')!; second = seats.find((s) => s.product === 'cursor')!; third = seats.find((s) => s.product === 'claude')!;
}
const stage = (want: Conductor['stage'] | 'blocked') => expect.poll(() => {
  const con = conductor();
  if (con.blocked && want !== 'done') return 'blocked';
  return con.stage;
}, { timeout: 30000, interval: 50 }).toBe(want);
const finished = () => expect.poll(() => {
  const con = conductor();
  if (con.blocked) throw new Error('The room stopped: ' + con.blocked.reason);
  return con.stage;
}, { timeout: 30000, interval: 50 }).toBe('done');

beforeEach(async () => {
  tasks = []; refused = []; failWhen = () => false; failing = new Set(); silent = new Set(); unfair = new Map(); hold = () => false; waiting = 0;
  dir = await mkdtemp(join(tmpdir(), 'converoom-debate-'));
  await start();
});
afterEach(async () => {
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

it('runs a debate room from its goal to an advisory summary that every other agent checked, with no plan', async () => {
  await open();
  expect(room).toMatchObject({ flow: 2, resultType: 'debate', hostSeatId: lead.id });
  await finished();
  // Two rounds of three, the lead's summary, and a check by each of the two others: nine turns, all finished.
  expect(turns()).toHaveLength(9);
  expect(turns().every((t) => t.status === 'completed')).toBe(true);
  expect(store().list<Plan>('plan', { roomId: room.id })).toEqual([]);
  for (const product of ['codex', 'cursor', 'claude']) expect(asked(product, 'position_submit')).toHaveLength(1);
  // The summary is written from the positions, and only the two others check it, each with the summary in its task.
  const [summary] = asked('codex', 'Write the room\'s result');
  expect(summary!.task).toContain('Yes from cursor.');
  expect(summary!.task).toContain('Assumed by codex.');
  expect(asked('codex', 'summary_mark')).toEqual([]);
  for (const product of ['cursor', 'claude']) expect(asked(product, 'summary_mark')[0]!.task).toContain('Summary by codex (round 0).');
  const [result] = results();
  expect(result).toMatchObject({ kind: 'debate', unresolved: [], tested: false });
  expect(result).not.toHaveProperty('planId');
  expect(result).not.toHaveProperty('revised');
  expect(Object.keys(result!.positions!).sort()).toEqual([lead.id, second.id, third.id].sort());
  expect(result!.positions![third.id]).toMatchObject({ via: 'tool', recommendation: 'Yes from claude.', checked: 'Checked by claude.', assumed: '', round: 0 });
  expect(result!.marks).toMatchObject({ [second.id]: { fair: true }, [third.id]: { fair: true } });
  expect(store().events(room.id, result!.answerSeq! - 1, 1)[0]!.data.text).toBe('Summary by codex (round 0).');
  expect(current().phase).toBe('handoff');
  expect(events('result.ready').map((e) => e.data)).toMatchObject([{ kind: 'debate' }]);
  expect(events('position.submitted')).toHaveLength(3);
  expect(events('summary.marked')).toHaveLength(2);
  expect(refused).toEqual([]);
  // A debate room never takes a plan, and its tools are refused outside an agent's own turn.
  await expect(call('plan_submit', { roomId: room.id, type: 'answer', summary: 'x', parts: [] }, agentOf(lead))).rejects.toMatchObject({ code: 'stage' });
  await expect(call('position_submit', { roomId: room.id, recommendation: 'Late.', reasons: 'Late.' }, agentOf(second))).rejects.toMatchObject({ code: 'stage' });
  await expect(call('summary_mark', { roomId: room.id, fair: true }, agentOf(second))).rejects.toMatchObject({ code: 'stage' });
  await expect(call('position_submit', { roomId: room.id, recommendation: 'Owner.', reasons: 'Owner.' })).rejects.toMatchObject({ code: 'agent_required' });
}, 60000);

it('gives the lead one revision when an agent says the summary gets its view wrong, and keeps the marks', async () => {
  unfair.set('claude', 'I said no to a third round.');
  await open();
  await finished();
  expect(turns()).toHaveLength(10);
  // The first mark without a note was refused; the one with a note counts.
  expect(refused).toEqual([{ product: 'claude', tool: 'summary_mark', code: 'invalid_argument' }]);
  const [revision] = asked('codex', 'These seats say');
  expect(revision!.task).toContain('I said no to a third round.');
  // One revision only: nobody checks the revised summary again.
  expect(asked('claude', 'summary_mark')).toHaveLength(1);
  const [result] = results();
  expect(result).toMatchObject({ kind: 'debate', revised: true, marks: { [second.id]: { fair: true }, [third.id]: { fair: false, note: 'I said no to a third round.' } } });
  expect(store().events(room.id, result!.answerSeq! - 1, 1)[0]!.data.text).toBe('Revised summary by codex.');
  expect(events('summary.written').map((e) => e.data.revised)).toEqual([false, true]);
}, 60000);

it('lets an agent\'s answer stand in for a position it never gave, and leaves out an agent that cannot take its turns', async () => {
  silent.add('cursor');
  failing.add('claude');
  await open();
  await finished();
  const [result] = results();
  expect(Object.keys(result!.positions!).sort()).toEqual([lead.id, second.id].sort());
  expect(result!.positions![second.id]).toMatchObject({ via: 'message', recommendation: '', reasons: expect.stringContaining('Answer from cursor'), round: 0 });
  expect(asked('codex', 'Write the room\'s result')[0]!.task).toContain('gave no position with the tool');
  // Claude failed each of its turns, so it has neither a position nor a mark, and the room went on without it.
  expect(result!.marks).toEqual({ [second.id]: { fair: true, at: expect.any(Number) } });
  expect(turns().filter((t) => t.seatId === third.id).every((t) => t.status === 'failed')).toBe(true);
}, 60000);

it('answers the owner\'s follow-up with one more round, a new summary and a new check', async () => {
  await open();
  await finished();
  await expect(call('result_request_changes', { roomId: room.id, comment: 'What would a third round cost?' }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await call('result_request_changes', { roomId: room.id, comment: 'What would a third round cost?' });
  expect(conductor()).toMatchObject({ stage: 'more', rounds: 1, question: 'What would a third round cost?' });
  expect(conductor()).not.toHaveProperty('positions');
  await finished();
  for (const product of ['codex', 'cursor', 'claude']) expect(asked(product, 'asks a follow-up: "What would a third round cost?"')).toHaveLength(1);
  expect(asked('codex', 'Write the room\'s result')[1]!.task).toContain('This round answered the owner\'s follow-up question: "What would a third round cost?"');
  const [first, second2] = results();
  expect(first!.positions![lead.id]!.round).toBe(0);
  expect(second2).toMatchObject({ kind: 'debate', positions: { [lead.id]: { round: 1 } }, marks: { [second.id]: { fair: true }, [third.id]: { fair: true } } });
  expect(store().events(room.id, second2!.answerSeq! - 1, 1)[0]!.data.text).toBe('Summary by codex (round 1).');
  expect(events('debate.followup').map((e) => e.data)).toMatchObject([{ round: 1, question: 'What would a third round cost?' }]);
  expect(turns()).toHaveLength(9 + 3 + 1 + 2);
  // The owner's transcript names each step of the debate.
  const markdown = exportTranscript(await call('room_export', { roomId: room.id }) as never);
  for (const line of ['gave its position.', 'gave its position in follow-up round 1.', 'The lead wrote the summary.', 'marked the summary fair to its view.',
    'Follow-up round 1 asked: What would a third round cost?']) expect(markdown).toContain(line);
}, 60000);

it('stops when the lead cannot write the summary twice, and goes on when the owner tries again', async () => {
  failWhen = (product, task) => product === 'codex' && task.startsWith('Write the room\'s result');
  await open();
  await stage('blocked');
  expect(conductor().blocked!.reason).toBe('The lead ended two turns without writing the summary.');
  expect(asked('codex', 'Write the room\'s result')).toHaveLength(2);
  failWhen = () => false;
  await call('conductor_retry', { roomId: room.id });
  await finished();
  expect(results()).toHaveLength(1);
}, 60000);

it('asks a paused room\'s sign-off again when it resumes', async () => {
  hold = (task) => task.includes('summary_mark');
  await open();
  await expect.poll(() => waiting, { timeout: 30000 }).toBe(2);
  await call('room_pause', { roomId: room.id });
  await expect.poll(() => current().lifecycle, { timeout: 30000 }).toBe('paused');
  expect(conductor().stage).toBe('signoff');
  hold = () => false;
  await call('room_resume', { roomId: room.id });
  await finished();
  expect(results()[0]!.marks).toMatchObject({ [second.id]: { fair: true }, [third.id]: { fair: true } });
  expect(turns().filter((t) => t.prompt.includes('summary_mark') && t.status === 'cancelled' && t.paused)).toHaveLength(2);
}, 60000);

it('checks the room type when a room is made, and keeps an answer room\'s plan to a written answer', async () => {
  const seats = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }];
  await expect(call('room_create', { goal: 'Odd type', seats, resultType: 'poem' })).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('room_create', { goal: 'Build with no project', seats, resultType: 'build' })).rejects.toMatchObject({ code: 'project_folder' });
  await expect(call('room_create', { goal: 'Debate in a repository', seats, resultType: 'debate', repoId: 'r1' })).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('room_create', { goal: 'Debate with a timer', seats, resultType: 'debate', planTimerMs: 300000 })).rejects.toMatchObject({ code: 'invalid_argument' });
  // The owner chose a written answer, so a build plan is refused with what to send instead.
  room = await call<Room>('room_create', { goal: 'Answer only', seats, resultType: 'answer' });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('plan');
  const leadSeat = store().list<Seat>('seat', { roomId: room.id }).find((s) => s.role === 'host')!;
  await expect.poll(() => tasks.some((t) => t.task.includes('so type must be "answer"')), { timeout: 30000 }).toBe(true);
  await expect(call('plan_submit', { roomId: room.id, type: 'build', summary: 'Build it.', parts: [] }, agentOf(leadSeat)))
    .rejects.toMatchObject({ code: 'invalid_plan', message: 'The owner chose a written answer for this room, so type must be "answer".' });
}, 60000);

it('opens a debate room on a folder that is not a Git project, which the agents only read', async () => {
  const folder = join(dir, 'notes');
  await (await import('node:fs/promises')).mkdir(folder);
  const team = [{ product: 'codex', lead: true }, { product: 'cursor' }];
  await expect(call('room_open', { goal: 'Code change with no folder', team, resultType: 'build' })).rejects.toMatchObject({ code: 'project_folder' });
  room = await call<Room>('room_open', { goal: 'Weigh these notes', team, resultType: 'debate', projectDir: folder });
  expect(room).toMatchObject({ resultType: 'debate', workflow: 'discussion', projectDir: await realpath(folder) });
  expect(room).not.toHaveProperty('repoId');
  await expect.poll(() => tasks.length, { timeout: 30000 }).toBeGreaterThan(0);
  expect(tasks[0]!.text).toContain('Project folder for this room, for you to read: ' + await realpath(folder));
  await call('room_close', { roomId: room.id }).catch(() => {});
}, 60000);
