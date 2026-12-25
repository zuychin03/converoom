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
// Runs in each stand-in turn before it answers.
let during: ((product: string, text: string) => Promise<void>) | undefined;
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
// The lead still names a reviewer for each part, as a lead used to before 0.6.0. An answer part has none, so Converoom leaves it out.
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
          await during?.(product, text);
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
  prompts = []; running = 0; most = 0; together = 0; during = undefined; failing = new Set(); plan = answerPlan; submitted = [];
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
    parts: [{ id: 'p1', ownerSeatId: second.id, paths: [], dependsOn: [] }, { id: 'p2', dependsOn: ['p1'] }], checks: [] });
  for (const part of proposed!.parts) expect(part).not.toHaveProperty('reviewerSeatId');
  expect(asked('codex', 'plan_submit')[0]!.text).toContain('An "answer" part has no reviewer');
  expect(current().phase).toBe('owner_review');
  expect(events('plan.proposed').map((e) => e.data)).toMatchObject([{ planId: proposed!.id, digest: proposed!.digest, kind: 'answer' }]);
  // Nothing more starts until the owner decides.
  const turns = store().list<Turn>('turn', { roomId: room.id }).length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(store().list<Turn>('turn', { roomId: room.id })).toHaveLength(turns);
  expect(store().list<ToolArgs>('permission', { roomId: room.id }).every((p) => p.status === 'granted')).toBe(true);
}, 30000);

it('lets an agent read nothing newer than the start of round one while its round-one turn runs, and everything in round two', async () => {
  const reads: Record<string, { answers: string[]; newest: number; cut?: number }> = {};
  during = async (product, text) => {
    const round = /^Round (one|two)/.exec(taskOf(text))?.[1];
    if (product !== 'claude' || !round) return;
    const seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
    // In round one it reads once the other two agents' answers are in the room.
    const others = () => store().events(room.id, 0, 2000).filter((e: Event) => /^Answer from (codex|cursor) to: Round one/.test(String(e.data.text))).length;
    if (round === 'one') await expect.poll(others, { timeout: 10000 }).toBe(2);
    const read = await call<{ events: Event[] }>('room_read', { roomId: room.id }, agentOf(seat));
    reads[round] = { answers: read.events.map((e) => String(e.data.text ?? '')).filter((t) => t.startsWith('Answer from')),
      newest: Math.max(0, ...read.events.map((e) => e.seq)),
      cut: store().list<Turn>('turn', { roomId: room.id, seatId: seat.id }).find((t) => t.untilSeq !== undefined && t.status === 'running')?.untilSeq };
  };
  await open();
  await waiting();
  expect(reads.one!.answers).toEqual([]);
  expect(reads.one!.cut).toBeDefined();
  expect(reads.one!.newest).toBeLessThanOrEqual(reads.one!.cut!);
  expect(reads.two!.answers.filter((t) => / to: Round one/.test(t)).map((t) => t.split(' to:')[0]).sort())
    .toEqual(['Answer from claude', 'Answer from codex', 'Answer from cursor']);
  expect(reads.two!.cut).toBeUndefined();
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

it('builds nothing until the owner approves the exact plan, then has each part written and the lead write the result, with no review turns', async () => {
  await open();
  await waiting();
  const [proposed] = plans();
  const decide = { roomId: room.id, planId: proposed!.id, digest: proposed!.digest };
  await expect(call('plan_approve', decide, agentOf(lead))).rejects.toMatchObject({ code: 'human_required' });
  await expect(call('plan_approve', { ...decide, digest: 'other' })).rejects.toMatchObject({ code: 'plan_changed' });
  expect(await call('plan_approve', decide)).toMatchObject({ status: 'approved', approvedBy: 'owner' });
  await expect(call('plan_approve', decide)).rejects.toMatchObject({ code: 'stage' });
  await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('done');
  // p2 waits for p1; each part is written by its owner, nobody reviews it, and the lead writes the result last.
  const order = prompts.map((p) => p.product + ':' + (/part "(\w+)"/.exec(taskOf(p.text))?.[1] ?? '')).filter((p) => !p.endsWith(':'));
  expect(order).toEqual(['cursor:Measure', 'claude:Recommend']);
  expect(prompts.filter((p) => /^Review part/.test(taskOf(p.text)))).toEqual([]);
  const [summary] = asked('codex', 'Write the room\'s result');
  expect(asked('codex', 'Write the room\'s result')).toHaveLength(1);
  expect(taskOf(summary!.text)).toContain('name that disagreement plainly; if none is left open, say so in one sentence.');
  expect(taskOf(summary!.text)).toContain('you may instead call the part_reopen tool once');
  const [result] = store().list<RoomResult>('result', { roomId: room.id });
  expect(result).toMatchObject({ planId: proposed!.id, kind: 'answer', unresolved: [], tested: false });
  expect(store().get<Turn>('turn', result!.turnId)).toMatchObject({ seatId: lead.id, status: 'completed' });
  expect(current().phase).toBe('handoff');
  expect(conductor().parts).toMatchObject({ p1: { status: 'submitted' }, p2: { status: 'submitted' } });
  expect(conductor()).not.toHaveProperty('reopened');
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

it('gives the lead the owner\'s comment and its last plan again each time a plan that was sent back does not come', async () => {
  await open({ discussionRounds: 0 });
  await waiting();
  const [first] = plans();
  plan = undefined;
  await call('plan_return', { roomId: room.id, planId: first!.id, digest: first!.digest, comment: 'Measure memory as well' });
  await expect.poll(() => conductor().blocked?.reason, { timeout: 15000 }).toBe('The lead ended two turns without submitting a plan.');
  plan = answerPlan;
  await call('conductor_retry', { roomId: room.id });
  await waiting();
  // Every turn is a new session: its first request, the one after a turn without a plan, and the one after Try again.
  const again = asked('codex', 'plan_submit').slice(1).map((p) => taskOf(p.text));
  expect(again).toHaveLength(3);
  for (const task of again) {
    expect(task).toContain('The owner sent your plan back with this comment: "Measure memory as well". Revise it. ');
    expect(task).toContain('"summary":"Compare the two caches and recommend one."');
    expect(task).toContain('"detail":"Measure both caches."');
  }
  expect(again.map((task) => task.startsWith('Your last turn ended without a plan. '))).toEqual([false, true, false]);
  expect(asked('codex', 'plan_submit')[0]!.text).not.toContain('The last plan');
  expect(plans().map((p) => p.status)).toEqual(['superseded', 'proposed']);
  expect(conductor()).not.toHaveProperty('planFor');
}, 40000);

it('asks for the new plan once the lead is back, when it could not take the turn that the owner\'s comment called for', async () => {
  const leadIs = (status: Seat['status']) => store().put('seat', lead.id, { ...store().get<Seat>('seat', lead.id)!, status });
  const away = async (send: () => Promise<unknown>, comment: string) => {
    leadIs('left');
    await send();
    expect(conductor().blocked?.reason).toBe('The lead cannot take a turn. Check the lead, then try again.');
    leadIs('idle');
    const before = plans().length;
    await call('conductor_retry', { roomId: room.id });
    await expect.poll(() => plans().length, { timeout: 15000 }).toBe(before + 1);
    expect(asked('codex', comment)).toHaveLength(1);
    const [next] = plans().slice(-1);
    await call('plan_approve', { roomId: room.id, planId: next!.id, digest: next!.digest });
    await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('done');
  };
  await open({ discussionRounds: 0 });
  await waiting();
  const [first] = plans();
  await away(() => call('plan_return', { roomId: room.id, planId: first!.id, digest: first!.digest, comment: 'Measure memory as well' }), 'back with this comment: "Measure memory as well"');
  await away(() => call('result_request_changes', { roomId: room.id, comment: 'Name the cheaper one' }), 'asks for changes: "Name the cheaper one"');
}, 60000);

it('refuses a reviewer of the builder\'s own product when the room has another product, and allows it when the room has one product', async () => {
  plan = undefined;
  const team = (products: string[]) => products.map((product, i) => ({ product, mode: 'managed', ...(i ? {} : { role: 'host' }) }));
  const ready = async (products: string[]) => {
    room = await call<Room>('room_create', { goal: 'Change the cache', seats: team(products), repoId: 'fixture-repo' });
    await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
    await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('plan');
    const all = store().list<Seat>('seat', { roomId: room.id });
    return { host: all.find((s) => s.role === 'host')!, claudes: all.filter((s) => s.role !== 'host' && s.product === 'claude') };
  };
  const submit = (host: Seat, ownerSeatId: string, reviewerSeatId: string, type = 'build') => call('plan_submit', { roomId: room.id, type, summary: 'One part.', checks: [],
    parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId, reviewerSeatId, ...(type === 'build' ? { paths: ['src/cache'] } : {}) }] }, agentOf(host));
  const mixed = await ready(['codex', 'claude', 'claude']);
  await expect(submit(mixed.host, mixed.claudes[0]!.id, mixed.claudes[1]!.id)).rejects.toMatchObject({ code: 'invalid_plan',
    message: `Part p1: ${mixed.claudes[1]!.name} is the same product as ${mixed.claudes[0]!.name}, which does the part, and this room has agents of other products. ` +
      `Give the review to one of these seats: ${mixed.host.name} (${mixed.host.id})` });
  expect(await submit(mixed.host, mixed.claudes[0]!.id, mixed.host.id)).toMatchObject({ status: 'proposed' });
  // An answer part has no reviewer, so the same pair is no reason to refuse one.
  await call('plan_return', { roomId: room.id, planId: conductor().planId!, digest: plans().at(-1)!.digest, comment: 'Answer it instead' });
  await expect.poll(() => conductor().stage, { timeout: 15000 }).toBe('plan');
  expect((await submit(mixed.host, mixed.claudes[0]!.id, mixed.claudes[1]!.id, 'answer') as unknown as Plan).parts[0]).not.toHaveProperty('reviewerSeatId');
  const same = await ready(['claude', 'claude', 'claude']);
  expect(await submit(same.host, same.claudes[0]!.id, same.claudes[1]!.id)).toMatchObject({ status: 'proposed' });
}, 40000);

// P4: the lead of an answer room, in its turn writing the result, may send one written part back once.
const reopenFromLead = (attempts: unknown[], gap = 'the cost of each cache', before?: () => void) => async (product: string, text: string) => {
  if (product !== 'codex' || !taskOf(text).includes('Write the room\'s result')) return;
  const reopen = (args: ToolArgs, actor = agentOf(lead)) => call('part_reopen', { roomId: room.id, ...args }, actor).then((r) => attempts.push(r), (e: unknown) => attempts.push(e));
  if (!attempts.length) {
    await reopen({ partId: 'p9', gap });
    await reopen({ partId: 'p1', gap }, agentOf(second));
    await reopen({ partId: 'p1', gap }, owner);
    before?.();
  }
  await reopen({ partId: 'p1', gap });
};

it('lets the lead send one written part back to its owner, naming the gap, and refuses a second', async () => {
  const attempts: unknown[] = [];
  await open();
  await waiting();
  // Before the parts are written there is nothing to reopen.
  await expect(call('part_reopen', { roomId: room.id, partId: 'p1', gap: 'Early' }, agentOf(lead))).rejects.toMatchObject({ code: 'stage' });
  during = reopenFromLead(attempts);
  const [proposed] = plans();
  await call('plan_approve', { roomId: room.id, planId: proposed!.id, digest: proposed!.digest });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('done');
  // In its first turn: a part that does not exist, another seat and the owner are refused; the reopen is taken. In its second, a second reopen is refused.
  expect(attempts).toMatchObject([{ code: 'invalid_argument', message: 'partId must name a written part: p1 (Measure), p2 (Recommend)' }, { code: 'host' }, { code: 'agent_required' },
    { reopened: 'p1', turnId: expect.any(String) }, { code: 'reopened', message: 'Part p1 was reopened already, and a room reopens one part once. Write the result now' }]);
  expect(conductor()).toMatchObject({ reopened: { planId: proposed!.id, partId: 'p1', gap: 'the cost of each cache', by: lead.id, at: expect.any(Number) },
    parts: { p1: { status: 'submitted', reopened: true, note: 'The lead asked for this part again: the cost of each cache' }, p2: { status: 'submitted' } } });
  // Its owner wrote it again with the gap named, and nothing else was written again.
  const again = asked('cursor', 'asks you to write part "Measure" again, because this is missing: the cost of each cache');
  expect(again).toHaveLength(1);
  expect(taskOf(again[0]!.text)).toContain('Write the whole part again as your answer, with that filled in.');
  expect(asked('claude', 'part "Recommend"')).toHaveLength(1);
  // The lead was asked for the result twice; the second time it was told what was filled in and offered no second reopen.
  const results = asked('codex', 'Write the room\'s result');
  expect(results).toHaveLength(2);
  expect(taskOf(results[1]!.text)).toContain('Part "Measure" was written again to fill the gap you named: the cost of each cache');
  expect(taskOf(results[1]!.text)).not.toContain('part_reopen');
  expect(store().list<RoomResult>('result', { roomId: room.id })).toHaveLength(1);
  expect(events('part.reopened').map((e) => [e.actorId, e.data])).toMatchObject([[lead.principalId, { planId: proposed!.id, partId: 'p1', gap: 'the cost of each cache' }]]);
  // A room reopens one part once: after Request changes, the next plan's result names no part as written again and offers no reopen.
  await call('result_request_changes', { roomId: room.id, comment: 'Add a third cache' });
  await waiting();
  const [, next] = plans();
  await call('plan_approve', { roomId: room.id, planId: next!.id, digest: next!.digest });
  await expect.poll(() => store().list<RoomResult>('result', { roomId: room.id }).length, { timeout: 30000 }).toBe(2);
  const last = taskOf(asked('codex', 'Write the room\'s result').at(-1)!.text);
  expect(last).not.toContain('was written again');
  expect(last).not.toContain('part_reopen');
  expect(attempts.at(-1)).toMatchObject({ code: 'reopened' });
}, 60000);

it('keeps the first version of a reopened part whose owner cannot write it again, and writes the result with it', async () => {
  const attempts: unknown[] = [];
  await open();
  await waiting();
  during = reopenFromLead(attempts, 'the cost', () => failing.add('cursor'));
  const [proposed] = plans();
  await call('plan_approve', { roomId: room.id, planId: proposed!.id, digest: proposed!.digest });
  await expect.poll(() => conductor().stage, { timeout: 30000 }).toBe('done');
  expect(conductor().parts.p1).toMatchObject({ status: 'submitted', reopened: true, note: 'It could not be written again, so its first version stands.' });
  expect(store().list<RoomResult>('result', { roomId: room.id })[0]).toMatchObject({ kind: 'answer', unresolved: [] });
  expect(attempts.at(-1)).toMatchObject({ code: 'reopened' });
}, 60000);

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

it('goes straight to the lead\'s plan with no discussion, or plans after one round, as the owner chose; an older room has two rounds', async () => {
  const rounds = () => prompts.filter((p) => /^Round (one|two)/.test(taskOf(p.text)));
  await open({ discussionRounds: 0 });
  expect(current().discussionRounds).toBe(0);
  await waiting();
  expect(rounds()).toHaveLength(0);
  expect(events('discussion.round')).toHaveLength(0);
  const alone = taskOf(asked('codex', 'plan_submit')[0]!.text);
  expect(alone).toMatch(/^This room has no discussion: the owner chose to go straight to the plan, so no other agent has given a view\. If the room has a project folder, read it first/);
  expect(alone).toContain('Write the plan for this room\'s goal, and submit it with the plan_submit tool.');
  expect(alone).not.toContain('from the discussion');
  expect(plans()[0]).toMatchObject({ status: 'proposed', kind: 'answer' });

  prompts = [];
  await open({ discussionRounds: 1 });
  await waiting();
  expect(rounds().map((p) => p.product).sort()).toEqual(['claude', 'codex', 'cursor']);
  for (const p of rounds()) {
    expect(taskOf(p.text)).toMatch(/^Round one/);
    expect(taskOf(p.text)).toContain('so do not read the room first. This is the only round: the lead plans from these views.');
    expect(taskOf(p.text)).not.toContain('next round');
  }
  expect(events('discussion.round').map((e) => e.data)).toMatchObject([{ round: 1, turns: 3 }]);
  expect(events('discussion.round')).toHaveLength(1);
  expect(taskOf(asked('codex', 'plan_submit')[0]!.text)).toMatch(/^Write the plan for this room's goal from the discussion/);

  // A room made before 0.7.0 has no depth on its record, and runs two rounds as it always did.
  prompts = [];
  await open();
  expect(current().discussionRounds).toBe(2);
  const { discussionRounds: _older, ...older } = current();
  store().put('room', room.id, older);
  await waiting();
  expect(current()).not.toHaveProperty('discussionRounds');
  expect(events('discussion.round').map((e) => e.data)).toMatchObject([{ round: 1, turns: 3 }, { round: 2, turns: 3 }]);
  expect(events('discussion.round')).toHaveLength(2);
  expect(taskOf(asked('codex', 'Round one')[0]!.text)).toContain('you answer them in the next round.');

  // The depth is 0, 1 or 2, a debate always has two rounds, and only a room with a goal has any.
  const team = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }];
  for (const [args, message] of [[{ goal: 'Pick one', discussionRounds: 3 }, /0 \(no discussion\), 1 \(one round\) or 2/],
    [{ goal: 'Pick one', discussionRounds: '1' }, /0 \(no discussion\)/], [{ goal: 'Pick one', resultType: 'debate', discussionRounds: 1 }, /A debate room always has two rounds/],
    [{ title: 'Old style', objective: 'Talk', discussionRounds: 1 }, /Only a room with a goal/]] as const)
    await expect(call('room_create', { seats: 'goal' in args ? team : [], ...args })).rejects.toMatchObject({ code: 'invalid_argument', message: expect.stringMatching(message) });
  const debate = await call<Room>('room_create', { goal: 'Pick one', resultType: 'debate', discussionRounds: 2, seats: team });
  expect(debate.discussionRounds).toBe(2);
}, 60000);

it('asks a one-round room\'s lead for its plan again after a stop, keeping the round\'s views', async () => {
  // The lead leaves once its own view is in, so its plan turn cannot start and the room stops.
  during = async (product, text) => {
    if (product !== 'cursor' || !taskOf(text).startsWith('Round one')) return;
    for (const until = Date.now() + 10000; Date.now() < until; await new Promise((resolve) => setTimeout(resolve, 5)))
      if (store().list<Turn>('turn', { roomId: room.id }).some((t) => t.seatId === lead.id && t.status === 'completed')) break;
    store().put('seat', lead.id, { ...store().get<Seat>('seat', lead.id)!, status: 'left' });
  };
  await open({ discussionRounds: 1 });
  await expect.poll(() => conductor().blocked?.reason, { timeout: 15000 }).toBe('The lead cannot take a turn. Check the lead, then try again.');
  expect(conductor().stage).toBe('discuss1');
  during = undefined;
  store().put('seat', lead.id, { ...store().get<Seat>('seat', lead.id)!, status: 'idle' });
  await call('conductor_retry', { roomId: room.id });
  await waiting();
  expect(asked('codex', 'Round one')).toHaveLength(1);
  expect(events('discussion.round')).toHaveLength(1);
  expect(asked('codex', 'plan_submit')).toHaveLength(1);
}, 30000);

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
