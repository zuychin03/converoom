import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { ConveroomError, type Actor, type Conductor, type Event, type Plan, type Room, type RoomResult, type Runtime, type Seat, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let dir: string, runtime: Runtime, room: Room, lead: Seat, second: Seat, third: Seat;
// What each stand-in agent was asked, how many ran at once, and what the lead does when asked for a plan.
let prompts: { product: string; text: string }[], running: number, most: number, together: number;
let failing: Set<string>, plan: ((seats: { lead: Seat; second: Seat; third: Seat }) => ToolArgs) | undefined, submitted: unknown[];
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: 'owner' });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const current = () => store().get<Room>('room', room.id)!;
const plans = () => store().list<Plan>('plan', { roomId: room.id }).sort((a, b) => a.version - b.version);
const events = (type: string) => store().events(room.id, 0, 2000).filter((e: Event) => e.type === type);
// The task an agent was given, without the room messages shown above it.
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const asked = (product: string, part: string) => prompts.filter((p) => p.product === product && taskOf(p.text).includes(part));
const answerPlan = (s: { lead: Seat; second: Seat; third: Seat }): ToolArgs => ({ type: 'answer', summary: 'Compare the two caches and recommend one.',
  parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.second.id, reviewerSeatId: s.third.id },
    { id: 'p2', title: 'Recommend', detail: 'Recommend one cache.', ownerSeatId: s.third.id, reviewerSeatId: s.second.id, dependsOn: ['p1'] }] });

async function start() {
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10,
    startSession: async (product) => ({ id: 'fixture-' + product, product, capabilities: [],
      prompt: async (text: string) => {
        prompts.push({ product, text });
        most = Math.max(most, ++running);
        try {
          // A test that counts the turns at work together holds each one until the others have started, so the count does not
          // depend on how fast the machine starts them. It gives up after 10 seconds, which a real limit on turns would reach.
          for (const until = Date.now() + 10000; most < together && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 5));
          await new Promise((resolve) => setTimeout(resolve, 40));
          if (failing.has(product)) throw new ConveroomError('vendor_turn_failed', 'Usage limit reached');
          if (taskOf(text).includes('plan_submit') && plan) {
            const seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
            await call('plan_submit', { roomId: room.id, ...plan({ lead, second, third }) }, agentOf(seat)).then((p) => submitted.push(p), (e: unknown) => submitted.push(e));
            return 'The plan is submitted.';
          }
          return 'Answer from ' + product + ' to: ' + taskOf(text).slice(0, 24);
        } finally {
          running--;
        }
      }, cancel: async () => {}, close: async () => true }) });
}
async function open(args: ToolArgs = {}) {
  room = await call<Room>('room_create', { goal: 'Decide which cache to use\nThe second line is not the title.',
    seats: [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }, { product: 'claude', mode: 'managed' }], ...args });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  const seats = store().list<Seat>('seat', { roomId: room.id });
  lead = seats.find((s) => s.product === 'codex')!; second = seats.find((s) => s.product === 'cursor')!; third = seats.find((s) => s.product === 'claude')!;
}
beforeEach(async () => {
  prompts = []; running = 0; most = 0; together = 0; failing = new Set(); plan = answerPlan; submitted = [];
  dir = await mkdtemp(join(tmpdir(), 'converoom-conductor-'));
  await start();
});
afterEach(async () => {
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const waiting = () => expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('approval');

it('opens a room from a goal, runs two discussion rounds at once and stops at the lead\'s plan for the owner', async () => {
  together = 3;
  await open();
  expect(room).toMatchObject({ flow: 2, title: 'Decide which cache to use', lifecycle: 'active', hostSeatId: lead.id,
    policy: { maxActiveTurns: 3, maxReworks: 2 } });
  for (const gone of ['askEvery', 'autoMode', 'peerWake']) expect(room.policy).not.toHaveProperty(gone);
  await waiting();
  // Round one: every agent at the same time, none shown another's view. Round two: each sees the others.
  expect(most).toBe(3);
  for (const product of ['codex', 'cursor', 'claude']) {
    const [one] = asked(product, 'Round one'), [two] = asked(product, 'Round two');
    expect(one!.text).not.toContain('Answer from');
    for (const other of ['codex', 'cursor', 'claude'].filter((p) => p !== product)) expect(two!.text).toContain('Answer from ' + other);
  }
  expect(prompts.filter((p) => /^Round (one|two)/.test(taskOf(p.text)))).toHaveLength(6);
  expect(asked('codex', 'plan_submit')).toHaveLength(1);
  expect(events('discussion.round').map((e) => e.data)).toMatchObject([{ round: 1, turns: 3 }, { round: 2, turns: 3 }]);
  const [proposed] = plans();
  expect(proposed).toMatchObject({ version: 1, status: 'proposed', kind: 'answer', createdBySeatId: lead.id,
    parts: [{ id: 'p1', ownerSeatId: second.id, reviewerSeatId: third.id, paths: [], dependsOn: [] }, { id: 'p2', dependsOn: ['p1'] }], checks: [] });
  expect(current().phase).toBe('owner_review');
  expect(events('plan.proposed').map((e) => e.data)).toMatchObject([{ planId: proposed!.id, digest: proposed!.digest, kind: 'answer' }]);
  // Nothing more starts until the owner decides.
  const turns = store().list<Turn>('turn', { roomId: room.id }).length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(store().list<Turn>('turn', { roomId: room.id })).toHaveLength(turns);
  expect(store().list<ToolArgs>('permission', { roomId: room.id }).every((p) => p.status === 'granted')).toBe(true);
}, 30000);

it('refuses a team without one lead, and a plan that breaks a rule, with a reason the lead can act on', async () => {
  const seats = [{ product: 'codex', mode: 'managed' }, { product: 'cursor', mode: 'managed' }];
  await expect(call('room_create', { goal: 'No lead', seats })).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('room_create', { goal: 'One agent', seats: [{ product: 'codex', mode: 'managed', role: 'host' }] })).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('room_create', { goal: 'Polling', seats: [{ ...seats[0], role: 'host' }, { product: 'cursor', mode: 'polling' }] }))
    .rejects.toMatchObject({ code: 'invalid_argument' });
  plan = undefined;
  await open({ repoId: 'fixture-repo' });
  await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('plan');
  const submit = (changes: ToolArgs, actor = agentOf(lead)) => call('plan_submit', { roomId: room.id, type: 'build', summary: 'Two parts.', checks: [],
    parts: [{ id: 'p1', title: 'One', detail: 'First.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['src/a'] },
      { id: 'p2', title: 'Two', detail: 'Second.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['src/b'] }], ...changes }, actor);
  const part = (changes: ToolArgs) => ({ parts: [{ id: 'p1', title: 'One', detail: 'First.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['src/a'], ...changes }] });
  await expect(submit({}, agentOf(second))).rejects.toMatchObject({ code: 'host' });
  await expect(submit({}, owner)).rejects.toMatchObject({ code: 'agent_required' });
  for (const [changes, message] of [
    [{ type: 'essay' }, /type must be/],
    [{ parts: [] }, /1 to 8 parts/],
    [part({ reviewerSeatId: second.id }), /different seat/],
    [part({ ownerSeatId: 'nobody' }), /seat of this room/],
    [part({ paths: ['../outside'] }), /relative to the project folder/],
    [part({ paths: [] }), /at least one path/],
    [part({ dependsOn: ['p9'] }), /not another part/],
    [{ parts: [{ id: 'p1', title: 'One', detail: 'First.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['src'] },
      { id: 'p2', title: 'Two', detail: 'Second.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['src/b'] }] }, /change the same path/],
    [{ parts: [{ id: 'p1', title: 'One', detail: 'First.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['a'], dependsOn: ['p2'] },
      { id: 'p2', title: 'Two', detail: 'Second.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['b'], dependsOn: ['p1'] }] }, /depends on itself/],
    [{ checks: [{ executable: 'npm', args: 'test' }] }, /Check 1 must be/],
    [{ type: 'answer' }, /an answer part has no paths/],
  ] as [ToolArgs, RegExp][])
    await expect(submit(changes), String(message)).rejects.toMatchObject({ code: 'invalid_plan', message: expect.stringMatching(message) });
  expect(plans()).toHaveLength(0);
  const accepted = await submit({ parts: [{ id: 'p1', title: 'One', detail: 'First.', ownerSeatId: second.id, reviewerSeatId: third.id, paths: ['src'] },
    { id: 'p2', title: 'Two', detail: 'Second.', ownerSeatId: third.id, reviewerSeatId: second.id, paths: ['src/b'], dependsOn: ['p1'] }],
    checks: [{ executable: 'npm', args: ['test'] }] });
  expect(accepted).toMatchObject({ kind: 'build', status: 'proposed', checks: [{ executable: 'npm', args: ['test'], timeoutMs: 600000 }] });
  await expect(submit({})).rejects.toMatchObject({ code: 'stage' });
}, 30000);

it('builds nothing until the owner approves the exact plan, then writes, reviews and delivers a written result', async () => {
  await open();
  await waiting();
  const [proposed] = plans();
  const decide = { roomId: room.id, planId: proposed!.id, digest: proposed!.digest };
  await expect(call('plan_approve', decide, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await expect(call('plan_approve', { ...decide, digest: 'other' })).rejects.toMatchObject({ code: 'plan_changed' });
  expect(await call('plan_approve', decide)).toMatchObject({ status: 'approved', approvedBy: 'owner' });
  await expect(call('plan_approve', decide)).rejects.toMatchObject({ code: 'stage' });
  await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('done');
  // p2 waits for p1; each part is written by its owner and answered by its reviewer; the lead writes the result last.
  const order = prompts.map((p) => p.product + ':' + (/part "(\w+)"/.exec(taskOf(p.text))?.[1] ?? '')).filter((p) => !p.endsWith(':'));
  expect(order.indexOf('cursor:Measure')).toBeLessThan(order.indexOf('claude:Recommend'));
  expect(order.sort()).toEqual(['claude:Measure', 'claude:Recommend', 'cursor:Measure', 'cursor:Recommend']);
  expect(asked('codex', 'Write the room\'s result')).toHaveLength(1);
  const [result] = store().list<RoomResult>('result', { roomId: room.id });
  expect(result).toMatchObject({ planId: proposed!.id, kind: 'answer', unresolved: [], tested: false });
  expect(store().get<Turn>('turn', result!.turnId)).toMatchObject({ seatId: lead.id, status: 'completed' });
  expect(current().phase).toBe('handoff');
  expect(conductor().parts).toMatchObject({ p1: { status: 'accepted' }, p2: { status: 'accepted' } });
  expect(events('room.phase').map((e) => e.data.phase)).toEqual(['decision_proposed', 'owner_review', 'execution', 'verification', 'handoff']);
  expect(events('plan.approved').map((e) => [e.actorId, e.data.digest])).toEqual([['owner', proposed!.digest]]);
}, 40000);

it('sends a plan back to the lead with the owner\'s comment, and approves a plan by itself when the room has a timer', async () => {
  await open({ planTimerMs: 60000 });
  await waiting();
  const [first] = plans();
  expect(first!.autoApproveAt).toBeGreaterThan(Date.now() + 50000);
  await call('plan_return', { roomId: room.id, planId: first!.id, digest: first!.digest, comment: 'Measure memory as well' });
  await expect.poll(() => plans().length, { timeout: 15000 }).toBe(2);
  expect(asked('codex', 'Measure memory as well')).toHaveLength(1);
  expect(plans().map((p) => [p.version, p.status])).toEqual([[1, 'superseded'], [2, 'proposed']]);
  expect(store().get<Plan>('plan', first!.id)!.returnComment).toBe('Measure memory as well');
  // Before the timer ends nothing is approved; when it ends the runtime approves and marks it.
  runtime.core.conductor.advance(room.id, Date.now() + 30000);
  expect(conductor().stage).toBe('approval');
  runtime.core.conductor.advance(room.id, Date.now() + 61000);
  expect(plans()[1]).toMatchObject({ status: 'approved', approvedBy: 'runtime', timer: true });
  expect(events('plan.approved').at(-1)).toMatchObject({ actorId: 'runtime', data: { timer: true } });
  await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('done');
}, 40000);

it('skips an agent that fails in the discussion, and stops with a reason the owner can clear', async () => {
  failing = new Set(['cursor']);
  await open();
  await waiting();
  expect(asked('claude', 'Round two')[0]!.text).not.toContain('Answer from cursor');
  expect(events('conductor.blocked')).toHaveLength(0);

  // A lead that ends two turns without a plan stops the room; the owner starts the step again.
  await runtime.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  prompts = []; failing = new Set(); plan = undefined;
  await start();
  await open();
  await expect.poll(() => conductor().blocked?.reason, { timeout: 15000 }).toBe('The lead ended two turns without submitting a plan.');
  expect(asked('codex', 'plan_submit')).toHaveLength(2);
  expect(asked('codex', 'Your last turn ended without a plan')).toHaveLength(1);
  plan = answerPlan;
  await expect(call('conductor_retry', { roomId: room.id }, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await call('conductor_retry', { roomId: room.id });
  await waiting();
  expect(conductor().blocked).toBeUndefined();
  await expect(call('conductor_retry', { roomId: room.id })).rejects.toMatchObject({ code: 'stage' });

  // With every agent failing, the discussion cannot start.
  failing = new Set(['codex', 'cursor', 'claude']);
  await open();
  await expect.poll(() => conductor().blocked?.reason, { timeout: 15000 }).toMatch(/No agent finished its first view/);
}, 60000);

it('carries a waiting plan over a restart', async () => {
  await open();
  await waiting();
  await runtime.stop();
  await start();
  const [proposed] = plans();
  expect(conductor()).toMatchObject({ stage: 'approval', planId: proposed!.id });
  await call('plan_approve', { roomId: room.id, planId: proposed!.id, digest: proposed!.digest });
  await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('done');
}, 40000);
