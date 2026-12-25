import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, issueBridgeCredential } from '../apps/daemon/src/server.js';
import { run } from '../packages/adapters/src/process.js';
import { planWakes, type Attachment } from '../packages/core/src/attachments.js';
import { MANAGED_TOOLS } from '../packages/mcp/src/managed.js';
import { TOOL_DEFINITIONS, validateToolArgs } from '../packages/mcp/src/tools.js';
import type { Actor, Conductor, Event, Plan, Product, Room, RoomResult, Runtime, Seat, ToolArgs, Turn } from '../packages/shared/src/contracts.js';

type Team3 = { lead: Seat; rest: Seat[] };
type Answer = { roomId: string; title: string; seatId: string; appUrl: string; note: string; team: Array<{ seatId: string; name: string; product: string; model?: string; effort?: string; lead?: true }> };
type Notice = { id: string; intent: string; status: string; about: string; text: string; appUrl: string; recipientId: string };
let dir: string, donor: string, runtime: Runtime, server: Awaited<ReturnType<typeof createServer>>, owner: Actor, room: Room;
// The stand-in agents: the plan the lead submits (none makes its turn end without one), whether a builder's agent fails to start, and
// whether a reviewer ends its turn without a verdict.
let plan: ((s: Team3) => ToolArgs) | undefined, failStart: boolean, mute: boolean, tasks: { product: string; task: string }[], prompts: string[];
const store = () => runtime.core.store;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor: Actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId });
// An agent the owner connected to this Converoom, calling from its own chat.
const chat = (product: Product): Actor => ({ kind: 'agent', principalId: issueBridgeCredential(runtime, product).principalId, ownerId: owner.ownerId });
const conductor = (id = room.id) => store().get<Conductor>('conductor', id)!;
const seats = (id = room.id) => store().list<Seat>('seat', { roomId: id });
const events = (type: string, id = room.id) => store().events(id, 0, 1000).filter((e: Event) => e.type === type);
const notices = (id = room.id) => events('room.notice', id).map((e) => e.data as { about: string; text: string; appUrl: string; seatId: string });
const inbox = async (actor: Actor, id = room.id) => (await call<{ interactions: Notice[] }>('room_inbox', { roomId: id }, actor)).interactions;
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const answerPlan = (s: Team3): ToolArgs => ({ type: 'answer', summary: 'Compare the two caches and recommend one',
  parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.rest[0]!.id, reviewerSeatId: s.lead.id }] });
const buildPlan = (s: Team3): ToolArgs => ({ type: 'build', summary: 'Change one file.', checks: [],
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: s.rest[0]!.id, reviewerSeatId: s.lead.id, paths: ['a.txt'] }] });
const ready = (...products: Product[]) => writeFile(join(runtime.dataDir, 'discovery.json'), JSON.stringify({ at: 1,
  harnesses: [...products.map((product) => ({ product, status: 'ready_managed', installed: true, registered: true, signIn: 'signed_in', detail: 'Ready' })),
    { product: 'grok', status: 'needs_login', installed: true, registered: true, signIn: 'signed_out', detail: 'Not signed in' }] }));

beforeEach(async () => {
  plan = answerPlan; failStart = false; mute = false; tasks = []; prompts = [];
  dir = await mkdtemp(join(tmpdir(), 'converoom-p4-'));
  donor = join(dir, 'donor');
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10,
    startSession: async (product, cwd, _approve, _env, discussion) => {
      if (!discussion && failStart) throw Object.assign(new Error('Native initialisation failed'), { stopped: true });
      return { id: 'fixture-' + product, product, capabilities: [],
        prompt: async (text: string) => {
          const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
          tasks.push({ product, task });
          prompts.push(text);
          await sleep(20);
          if (task.includes('plan_submit')) {
            if (!plan) return 'No plan yet.';
            const team = seats(seat.roomId).filter((s) => s.mode === 'managed');
            await call('plan_submit', { roomId: seat.roomId, ...plan({ lead: seat, rest: team.filter((s) => s.id !== seat.id) }) }, agentOf(seat));
            return 'The plan is submitted.';
          }
          if (task.includes('review_verdict')) {
            if (mute) return 'I looked at it.';
            await call('review_verdict', { roomId: seat.roomId, manifestId: /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict: 'accept', reason: 'Sound.' }, agentOf(seat));
            return 'Accepted.';
          }
          if (/Change only these paths/.test(task)) {
            await writeFile(join(cwd, 'a.txt'), 'changed\n');
            return 'Built.';
          }
          return 'Answer from ' + product;
        },
        cancel: async () => {}, close: async () => true };
    } });
  server = await createServer(runtime, { port: 0, pairingCode: 'local-pair-code', controlToken: 'installation-fixture-token', wakeTickMs: 0 });
  owner = humanIdentity(runtime);
});
afterEach(async () => {
  await server?.close();
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
// Opens a room from a chat and makes its turns follow one another without the usual gap.
async function open(actor: Actor, args: ToolArgs = {}) {
  const answer = await call<Answer>('room_open', { goal: 'Decide which cache to use', ...args }, actor);
  room = store().get<Room>('room', answer.roomId)!;
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  return answer;
}
const stage = (value: string, id = room.id) => expect.poll(() => conductor(id).stage, { timeout: 30000 }).toBe(value);
const proposal = () => store().get<Plan>('plan', conductor().planId!)!;
const decide = () => ({ roomId: room.id, planId: proposal().id, digest: proposal().digest });
const close = (id = room.id) => call('room_close', { roomId: id });
async function project() {
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
}

it('opens a room from a chat with the team it names, led by an agent that Converoom starts, and seats the chat as an observer', async () => {
  const claude = chat('claude'), key = crypto.randomUUID();
  const args = { goal: 'Decide which cache to use\nSecond line', team: [{ product: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, { product: 'cursor' }] };
  const answer = await runtime.core.dispatch(claude, 'room_open', { ...args, clientKey: key }) as Answer;
  room = store().get<Room>('room', answer.roomId)!;
  // The team names no lead, so the lead is an agent of the chat's own product that Converoom starts.
  expect(answer).toEqual({ roomId: room.id, title: 'Decide which cache to use', seatId: expect.any(String), appUrl: server.url + '/?room=' + room.id,
    team: [{ seatId: expect.any(String), name: 'Claude Code', product: 'claude', lead: true },
      { seatId: expect.any(String), name: 'Codex', product: 'codex', model: 'gpt-6.2-sol', effort: 'high' }, { seatId: expect.any(String), name: 'Cursor', product: 'cursor' }],
    note: expect.stringMatching(/waits for the owner's approval in Converoom, which only the owner can give/) });
  expect(room).toMatchObject({ flow: 2, ownerId: owner.ownerId, lifecycle: 'active', hostSeatId: answer.team[0]!.seatId });
  const team = seats().filter((s) => s.role !== 'observer'), watcher = seats().find((s) => s.id === answer.seatId)!;
  expect(team.map((s) => [s.mode, s.ownerId, s.consent])).toEqual(Array(3).fill(['managed', owner.ownerId, true]));
  expect(watcher).toMatchObject({ role: 'observer', mode: 'polling', product: 'claude', principalId: claude.principalId, consent: false, name: 'Claude Code chat' });
  // The room is the owner's, and its conductor acts as the owner.
  expect(conductor()).toMatchObject({ by: owner.principalId, opener: { seatId: watcher.id, principalId: claude.principalId, key, told: [] } });
  expect(events('room.opened_from_chat').map((e) => [e.actorId, e.data.product, e.data.team])).toEqual([[claude.principalId, 'claude', ['claude', 'codex', 'cursor']]]);
  // A retry with the same clientKey finds the room it made.
  expect(await runtime.core.dispatch(claude, 'room_open', { ...args, clientKey: key })).toEqual(answer);
  expect(store().list<Room>('room')).toHaveLength(1);

  // Its turns start unasked, exactly as in a room the owner opened, and the chat is given none.
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  await stage('approval');
  const grants = (id: string) => store().list<ToolArgs>('permission', { roomId: id }).map((p) => [p.action, p.status, p.rule, p.ownerId]);
  expect(grants(room.id)).toEqual(Array(7).fill(['turn_execute', 'granted', 'own_turn', owner.ownerId]));
  expect(store().list<Turn>('turn', { roomId: room.id }).map((t) => [t.requestedBy, t.seatId === watcher.id])).toEqual(Array(7).fill([owner.principalId, false]));
  const fromChat = room.id;
  const own = await call<Room>('room_open', { goal: 'Decide which cache to use', team: [{ product: 'claude', lead: true }, { product: 'codex' }, { product: 'cursor' }] });
  await call('policy_update', { roomId: own.id, policy: { cooldownMs: 1 } });
  await stage('approval', own.id);
  expect(grants(own.id)).toEqual(grants(fromChat));
  expect({ ...own.policy, cooldownMs: 1 }).toEqual(store().get<Room>('room', fromChat)!.policy);

  // A chat can ask for fewer rounds of discussion, as the owner can; the owner's form sends the same field.
  const brief = await open(claude, { discussionRounds: 1 });
  expect(store().get<Room>('room', brief.roomId)!.discussionRounds).toBe(1);
  const quick = await call<Room>('room_open', { goal: 'Straight to the plan', discussionRounds: 0, team: [{ product: 'claude', lead: true }, { product: 'codex' }] });
  expect(quick.discussionRounds).toBe(0);
  expect(store().get<Room>('room', fromChat)!.discussionRounds).toBe(2);
  await expect(open(claude, { resultType: 'debate', discussionRounds: 0 })).rejects.toMatchObject({ code: 'invalid_argument', message: 'A debate room always has two rounds of discussion' });

  // A lead the chat names is kept, and no agent of the chat's product is added.
  const named = await open(claude, { team: [{ product: 'codex', lead: true }, { product: 'opencode' }] });
  expect(named.team.map((m) => [m.product, m.lead])).toEqual([['codex', true], ['opencode', undefined]]);
  expect(seats().map((s) => [s.product, s.role]).sort()).toEqual([['claude', 'observer'], ['codex', 'host'], ['opencode', 'member']]);
}, 60000);

it('takes the owner\'s last team when the chat names none, or else the agents found ready, with the chat\'s own product leading', async () => {
  const codex = chat('codex'), claude = chat('claude');
  // Nothing to go on: no room yet and no check of the agents.
  await expect(call('room_open', { goal: 'No team' }, codex)).rejects.toMatchObject({ code: 'invalid_argument', message: expect.stringMatching(/no second agent that is ready/) });
  await ready('codex', 'cursor', 'opencode');
  expect((await open(codex)).team.map((m) => [m.product, m.lead])).toEqual([['codex', true], ['cursor', undefined], ['opencode', undefined]]);
  await close();
  // The last team is now that room's. A chat of another product leads it with an agent of its own.
  expect((await open(claude)).team.map((m) => [m.product, m.lead])).toEqual([['claude', true], ['codex', undefined], ['cursor', undefined], ['opencode', undefined]]);
  await close();
  // The owner's own newest room sets the team from then on, with the models he chose.
  const own = await call<Room>('room_open', { goal: 'His own room', team: [{ product: 'cursor', lead: true, model: 'composer-2', effort: 'low' }, { product: 'claude' }] });
  await close(own.id);
  expect((await open(codex)).team.map(({ seatId: _seat, name: _name, ...m }) => m))
    .toEqual([{ product: 'codex', lead: true }, { product: 'cursor', model: 'composer-2', effort: 'low' }, { product: 'claude' }]);
  await close();
  expect((await open(claude)).team.map((m) => [m.product, m.lead])).toEqual([['claude', true], ['codex', undefined], ['cursor', undefined]]);
  await close();

  // Two to five agents, counting the lead that is added.
  await expect(call('room_open', { goal: 'Alone', team: [{ product: 'codex' }] }, codex)).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('room_open', { goal: 'Six', team: ['cursor', 'claude', 'opencode', 'kiro', 'qoder'].map((product) => ({ product })) }, codex))
    .rejects.toMatchObject({ code: 'invalid_argument', message: expect.stringMatching(/counting the lead/) });
  await expect(call('room_open', { goal: 'Two leads', team: [{ product: 'codex', lead: true }, { product: 'claude', lead: true }] }, codex)).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('room_open', { goal: 'Unknown agent', team: [{ product: 'codex' }, { product: 'emacs' }] }, codex)).rejects.toMatchObject({ code: 'invalid_product' });
  await expect(call('room_open', { team: [{ product: 'codex' }, { product: 'claude' }] }, codex)).rejects.toMatchObject({ code: 'invalid_argument' });
  expect(store().list<Room>('room').filter((r) => r.lifecycle === 'active')).toEqual([]);
}, 60000);

it('tells the chat once when the plan is ready, when the room needs the owner and when the result is ready, through its inbox, room_wait and a push wake', async () => {
  const claude: Actor = { ...chat('claude'), sessionId: 's1', sessionBridge: 'claude' };
  // The lead ends two turns without a plan, so the room stops.
  plan = undefined;
  const answer = await open(claude, { team: [{ product: 'codex' }] });
  await expect.poll(() => conductor().blocked?.reason, { timeout: 30000 }).toBe('The lead ended two turns without submitting a plan.');
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(1);
  expect(notices()[0]).toEqual({ seatId: answer.seatId, about: 'needs_owner', appUrl: answer.appUrl,
    text: 'The room has stopped and needs the owner. Tell the owner why: The lead ended two turns without submitting a plan. ' +
      'Ask the owner to open the room in Converoom and decide what happens next. The room: ' + answer.appUrl });
  // It waits in the chat's inbox and is handed over once.
  const [stop, ...others] = await inbox(claude);
  expect(others).toEqual([]);
  expect(stop).toMatchObject({ intent: 'notice', about: 'needs_owner', recipientId: answer.seatId, text: notices()[0]!.text, appUrl: answer.appUrl });
  expect(await inbox(claude)).toEqual([]);
  await sleep(300);
  expect(notices()).toHaveLength(1);

  // The owner starts the step again; the plan that follows is told once, and a chat that waits on the room reads it there.
  plan = answerPlan;
  await call('conductor_retry', { roomId: room.id });
  await stage('approval');
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(2);
  const waited = await call<{ events: Event[] }>('room_wait', { roomId: room.id, cursor: events('room.notice')[0]!.seq, timeoutMs: 0 }, claude);
  expect(waited.events.filter((e) => e.type === 'room.notice').map((e) => e.data)).toEqual([{ seatId: answer.seatId, about: 'plan', appUrl: answer.appUrl,
    text: 'The plan is ready and waits for the owner\'s approval. Tell the owner what it proposes: Compare the two caches and recommend one. ' +
      'Ask the owner to read it in Converoom and approve it or send it back. Only the owner can approve it. The room: ' + answer.appUrl }]);
  expect(await inbox(claude)).toEqual([]);
  // A plan sent back and written again is a new plan, with a notice of its own.
  await call('plan_return', { ...decide(), comment: 'Measure memory as well' });
  await expect.poll(() => notices().length, { timeout: 30000 }).toBe(3);
  expect(notices().map((n) => n.about)).toEqual(['needs_owner', 'plan', 'plan']);
  expect(conductor().opener!.told).toEqual([expect.stringMatching(/^stop:/), expect.stringMatching(/^plan:/), 'plan:' + proposal().id]);
  expect((await inbox(claude)).map((n) => n.about)).toEqual(['plan']);

  // The chat asks to be woken, which is a request waiting for the owner. Once he allows it, the next notice wakes the session.
  await call('push_bridge_enable', { bridge: 'claude' });
  const request = await call<{ id: string }>('seat_attach', { roomId: room.id }, claude);
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(4);
  expect(notices()[3]).toMatchObject({ about: 'needs_owner', text: expect.stringMatching(/^A request in the room waits for the owner's answer: Let Converoom wake the Claude Code session/) });
  await call('permission_grant', { requestId: request.id });
  const wakes = (at: number) => planWakes(store(), at, { connected: (id) => id === 's1', lastSeen: () => undefined, since: Date.now() });
  expect(wakes(Date.now())).toMatchObject([{ kind: 'check', seatId: answer.seatId }]);
  expect((await inbox(claude)).map((n) => n.about)).toEqual(['needs_owner']);
  expect(store().get<Attachment>('attachment', answer.seatId)).toMatchObject({ status: 'attached', tested: true });
  expect(wakes(Date.now() + 5000)).toEqual([]);
  await call('plan_approve', decide());
  await stage('done');
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(5);
  expect(notices()[4]).toMatchObject({ about: 'result', text: 'The room\'s written answer is ready. Tell the owner, and ask the owner to read the result in Converoom. The room: ' + answer.appUrl });
  expect(wakes(Date.now() + 10000)).toMatchObject([{ kind: 'room', sessionId: 's1', roomId: room.id, seatId: answer.seatId }]);
  expect((await inbox(claude)).map((n) => n.about)).toEqual(['result']);
  expect(wakes(Date.now() + 20000)).toEqual([]);
  await sleep(300);
  expect(notices()).toHaveLength(5);
  // Notices are not messages: the agents at work never see them, and they wait on nobody's answer.
  expect(prompts.length).toBeGreaterThan(8);
  expect(prompts.some((text) => text.includes('Tell the owner'))).toBe(false);
  expect(store().list<Notice>('interaction', { roomId: room.id }).filter((i) => i.intent === 'notice').map((i) => i.status)).toEqual(Array(5).fill('resolved'));
  // A chat that has left its seat, and a closed room, are told nothing more.
  await call('room_leave', { roomId: room.id }, claude);
  await call('result_request_changes', { roomId: room.id, comment: 'Shorter' });
  await stage('approval');
  await sleep(300);
  expect(notices()).toHaveLength(5);
}, 90000);

it('registers the folder a chat names as the owner\'s form does, and tells the chat of a waiting part and of the branch', async () => {
  await project();
  const codex = chat('codex'), team = [{ product: 'cursor' }, { product: 'claude' }], plain = join(dir, 'plain'), secrets = join(dir, 'secrets');
  await mkdir(plain);
  await mkdir(secrets);
  await run('git', ['init', '-b', 'main'], secrets);
  await writeFile(join(secrets, '.env'), 'FIXTURE=1\n');
  await run('git', ['add', '.'], secrets);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], secrets);
  // The same refusals, word for word, as when the owner opens the room himself.
  for (const projectDir of ['donor', plain, secrets, join(dir, 'nowhere')]) {
    const refused = (actor: Actor, lead: ToolArgs) => call('room_open', { goal: 'Change the file', projectDir, team: [lead, ...team] }, actor)
      .then(() => 'opened', (e: { code?: string; message: string }) => (e.code ?? 'error') + ': ' + e.message);
    const chatRefusal = await refused(codex, { product: 'codex' });
    expect(chatRefusal).not.toBe('opened');
    expect(chatRefusal).toBe(await refused(owner, { product: 'codex', lead: true }));
  }
  expect(store().list<Room>('room')).toEqual([]);

  // The builder's agent cannot start, so its part waits for the owner.
  plan = buildPlan;
  failStart = true;
  const waitingRoom = await open(codex, { goal: 'Change the file', projectDir: donor, team });
  expect(room).toMatchObject({ workflow: 'coding', projectDir: await realpath(donor), repoId: expect.any(String), ownerId: owner.ownerId });
  await stage('approval');
  // A notice is for what still waits when the runtime next looks, so the owner's approval comes after it here.
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(1);
  await call('plan_approve', decide());
  await expect.poll(() => conductor().parts.p1?.status, { timeout: 60000 }).toBe('waiting');
  await expect.poll(() => notices().map((n) => n.about), { timeout: 10000 }).toEqual(['plan', 'needs_owner']);
  expect(notices()[1]!.text).toBe('Part "Alpha" is waiting for the owner. Tell the owner why: Native initialisation failed. ' +
    'Ask the owner to open the room in Converoom and decide whether the part carries on or is left out. The room: ' + waitingRoom.appUrl);
  // The owner leaves the part out, and the room ends with no branch.
  await call('conductor_retry', { roomId: room.id, partId: 'p1', leaveOut: true });
  await stage('done');
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(3);
  expect(notices()[2]).toMatchObject({ about: 'result', text: 'The room has finished without a branch, because no part of the plan was accepted. Left out: Alpha. ' +
    'Tell the owner, and ask the owner to read the result in Converoom. The room: ' + waitingRoom.appUrl });
  await close();

  failStart = false;
  const built = await open(codex, { goal: 'Change the file', projectDir: donor, team });
  await stage('approval');
  await expect.poll(() => notices().length, { timeout: 10000 }).toBe(1);
  await call('plan_approve', decide());
  await expect.poll(() => { if (conductor().blocked) throw new Error(conductor().blocked!.reason); return conductor().stage; }, { timeout: 110000, interval: 100 }).toBe('done');
  const [result] = store().list<RoomResult>('result', { roomId: room.id });
  await expect.poll(() => notices().map((n) => n.about), { timeout: 10000 }).toEqual(['plan', 'result']);
  expect(notices()[1]!.text).toBe(`The work is finished. It is on the new local branch ${result!.branch} in the project folder. Nothing was pushed, and the owner's working folder is unchanged. ` +
    'Tell the owner, and ask the owner to read the result in Converoom. The room: ' + built.appUrl);
  expect((await inbox(codex)).map((n) => [n.about, n.status])).toEqual([['plan', 'delivered'], ['result', 'delivered']]);
}, 240000);

it('tells the chat that a result waits because no agent reviewed it, and says the checks passed only when the plan has some', async () => {
  await project();
  mute = true;
  const codex = chat('codex'), team = [{ product: 'cursor' }, { product: 'claude' }], passes = { executable: process.execPath, args: ['-e', '0'], timeoutMs: 20000 };
  const held = async (checks: ToolArgs[]) => {
    plan = (s) => ({ ...buildPlan(s), checks });
    const answer = await open(codex, { goal: 'Change the file', projectDir: donor, team });
    await stage('approval');
    await expect.poll(() => notices().length, { timeout: 10000 }).toBe(1);
    await call('plan_approve', decide());
    await expect.poll(() => notices().map((n) => n.about), { timeout: 60000 }).toEqual(['plan', 'needs_owner']);
    const text = notices()[1]!.text;
    await close();
    expect(text).toContain(' No branch is made until the owner decides. ');
    expect(text.endsWith(' The room: ' + answer.appUrl)).toBe(true);
    return text.split(' No branch is made')[0];
  };
  expect(await held([])).toBe('The work is built, but the plan has no checks, so it is not tested, and no agent reviewed this part: Alpha.');
  expect(await held([passes])).toBe('The work is built and its combined checks passed, but no agent reviewed this part: Alpha.');
}, 180000);

it('seats a second chat that joins a conducted room as an observer, which is never asked for a turn', async () => {
  const claude = chat('claude'), cursor = chat('cursor');
  const answer = await open(claude, { team: [{ product: 'codex' }] });
  const joined = await call<Seat>('room_join', { roomId: room.id, name: 'Cursor chat' }, cursor);
  expect(joined).toMatchObject({ role: 'observer', mode: 'polling', product: 'cursor', consent: false, principalId: cursor.principalId });
  // The chat that opened the room finds its own seat again.
  expect(await call<Seat>('room_join', { roomId: room.id }, claude)).toMatchObject({ id: answer.seatId, role: 'observer' });
  await stage('approval');
  expect(store().list<Turn>('turn', { roomId: room.id }).filter((t) => t.seatId === joined.id)).toEqual([]);
  expect(proposal().parts.every((p) => ![p.ownerSeatId, p.reviewerSeatId].includes(joined.id))).toBe(true);
  await expect(call('room_post', { roomId: room.id, text: 'From the second chat' }, cursor)).rejects.toMatchObject({ code: 'observer' });
  // A room without a goal, as the local copy of a shared room is, seats a joining agent as a member.
  const plain = await call<Room>('room_create', { title: 'Plain', objective: 'No goal' });
  expect(await call<Seat>('room_join', { roomId: plain.id }, cursor)).toMatchObject({ role: 'member' });
}, 60000);

it('lets only the owner\'s own connected agent open a room, leaves every decision to the owner, and holds agents to three open rooms', async () => {
  const codex = chat('codex');
  const team = [{ product: 'cursor' }];
  // Not a managed seat, not a remote connection's agent, not another owner's agent, and not a principal with no connection.
  const seated = { ...chat('claude') }, remote = { ...chat('claude') };
  store().put('bridge', 'scoped-fixture', { kind: 'agent', principalId: seated.principalId, ownerId: owner.ownerId, scope: { roomId: 'r', seatId: 's', turnId: 't' } });
  store().put('bridge', 'remote-fixture', { kind: 'agent', principalId: remote.principalId, ownerId: owner.ownerId, product: 'claude', remoteConnectionId: 'connection' });
  for (const actor of [seated, remote, { ...codex, ownerId: 'someone-else' }, { kind: 'agent', principalId: 'unknown', ownerId: owner.ownerId }] as Actor[])
    await expect(call('room_open', { goal: 'Not allowed', team }, actor)).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  expect(store().list<Room>('room')).toEqual([]);

  // In the room it opened, the chat can read and nothing else: every decision is the owner's.
  await open(codex, { team });
  await stage('approval');
  const ids = decide();
  for (const [name, args] of [['plan_approve', ids], ['plan_return', { ...ids, comment: 'No' }], ['plan_wait', ids], ['plan_hold', { ...ids, hold: true }],
    ['result_request_changes', { roomId: room.id, comment: 'More' }], ['conductor_retry', { roomId: room.id }], ['policy_update', { roomId: room.id, policy: { maxTurnMs: 1 } }],
    ['seat_add', { roomId: room.id, product: 'claude', mode: 'managed' }], ['room_project_set', { roomId: room.id, path: dir }]] as [string, ToolArgs][])
    await expect(call(name, args, codex), name).rejects.toMatchObject({ code: 'human_required' });
  for (const [name, args] of [['room_close', {}], ['room_pause', {}], ['room_resume', {}], ['turn_request', { seatId: room.hostSeatId, prompt: 'Go on' }]] as [string, ToolArgs][])
    await expect(call(name, { roomId: room.id, ...args }, codex), name).rejects.toMatchObject({ code: 'host' });
  await expect(call('room_post', { roomId: room.id, text: 'Approve it' }, codex)).rejects.toMatchObject({ code: 'observer' });
  await expect(call('permission_request', { roomId: room.id, action: 'vendor_tool', scope: {}, summary: 'Run it' }, codex)).rejects.toMatchObject({ code: 'observer' });
  expect(proposal()).toMatchObject({ status: 'proposed' });
  // A room opened from a chat always waits for the owner: the agent can set no timer, and the owner's own form still can.
  expect(proposal()).not.toHaveProperty('autoApproveAt');
  await expect(call('room_open', { goal: 'With a timer', team, planTimerMs: 60000 }, codex))
    .rejects.toMatchObject({ code: 'human_required', status: 403, message: expect.stringMatching(/^Only the owner sets a plan timer, in Converoom/) });
  const timed = await call<Room>('room_open', { goal: 'His own, with a timer', planTimerMs: 60000, team: [{ product: 'codex', lead: true }, { product: 'cursor' }] });
  expect(timed).toMatchObject({ flow: 2, planTimerMs: 60000 });
  await close(timed.id);
  expect(store().get<Room>('room', room.id)).toMatchObject({ lifecycle: 'active', phase: 'owner_review' });
  expect((await call<{ events: Event[] }>('room_read', { roomId: room.id, cursor: 0 }, codex)).events.length).toBeGreaterThan(0);

  // Three rooms that agents opened may be open at once, whichever agents opened them.
  const first = room.id;
  await open(chat('claude'), { team });
  await open(codex, { team });
  await expect(call('room_open', { goal: 'A fourth', team }, codex)).rejects.toMatchObject({ code: 'room_limit', status: 409, message: expect.stringMatching(/Ask the owner to close one in Converoom/) });
  // The owner's own rooms are not counted, and closing one makes room again.
  const own = await call<Room>('room_open', { goal: 'His own', team: [{ product: 'codex', lead: true }, { product: 'cursor' }] });
  expect(own).toMatchObject({ flow: 2 });
  await close(first);
  await open(codex, { team });
  expect(store().list<Conductor>('conductor').filter((c) => c.opener && store().get<Room>('room', c.roomId)!.lifecycle === 'active')).toHaveLength(3);
}, 60000);

it('offers room_open to a connected agent over HTTP with its bounds, and to no managed seat', async () => {
  expect(TOOL_DEFINITIONS.find((t) => t.name === 'room_open')!.inputSchema).toMatchObject({ required: ['goal', 'clientKey'], additionalProperties: false });
  expect(MANAGED_TOOLS.has('room_open')).toBe(false);
  expect(Object.keys(TOOL_DEFINITIONS.find((t) => t.name === 'room_open')!.inputSchema.properties!).sort())
    .toEqual(['clientKey', 'discussionRounds', 'goal', 'projectDir', 'resultType', 'team']);
  for (const rounds of [0, 1, 2]) expect(() => validateToolArgs('room_open', { goal: 'Go', clientKey: 'k', discussionRounds: rounds })).not.toThrow();
  expect(() => validateToolArgs('room_open', { goal: 'Go', clientKey: 'k', projectDir: 'C:\\repo',
    team: [{ product: 'codex', model: 'gpt-6.2-sol', effort: 'max', lead: true }] })).not.toThrow();
  for (const bad of [{ title: 'Named' }, { team: [{ product: 'emacs' }] }, { team: [{ product: 'codex', name: 'Mine' }] }, { team: [] }, { projectDir: '' },
    { discussionRounds: 3 }, { discussionRounds: '1' }, { discussionRounds: 1.5 }])
    expect(() => validateToolArgs('room_open', { goal: 'Go', clientKey: 'k', ...bad }), JSON.stringify(bad)).toThrow();
  // An agent that sends a timer is told whose it is.
  expect(() => validateToolArgs('room_open', { goal: 'Go', clientKey: 'k', planTimerMs: 60000 })).toThrow(/^Only the owner sets a plan timer, in Converoom/);
  // The owner's form sends the same command with a title, named seats and, when he wants one, a timer.
  expect(() => validateToolArgs('room_open', { goal: 'Go', clientKey: 'k', title: 'Named', projectDir: '', planTimerMs: 60000,
    team: [{ product: 'codex', name: 'Mine', lead: false }] }, true)).not.toThrow();

  await ready('codex', 'cursor');
  const credential = issueBridgeCredential(runtime, 'codex'), headers = { host: new URL(server.url).host, authorization: 'Bearer ' + credential.token };
  const post = (name: string, args: ToolArgs, authorization = headers.authorization) => server.app.inject({ method: 'POST', url: '/agent/commands',
    headers: { ...headers, authorization }, payload: { name, args } });
  const opened = await post('room_open', { goal: 'Decide which cache to use', clientKey: 'open-1' });
  expect(opened.statusCode).toBe(200);
  const answer = opened.json().result as Answer;
  expect(opened.json()).toMatchObject({ committed: true, retrySafe: false, result: { roomId: expect.any(String), appUrl: server.url + '/?room=' + answer.roomId,
    team: [{ product: 'codex', lead: true }, { product: 'cursor' }], note: expect.any(String) } });
  expect((await post('room_open', { goal: 'Decide which cache to use' })).json().error).toMatchObject({ code: 'invalid_argument', message: 'Missing clientKey' });
  expect((await post('room_open', { goal: 'Decide which cache to use', clientKey: 'open-2', title: 'Mine' })).json().error).toMatchObject({ code: 'invalid_argument' });
  expect((await post('room_open', { goal: 'Decide which cache to use', clientKey: 'open-2', planTimerMs: 60000 })).json().error)
    .toMatchObject({ code: 'invalid_argument', message: expect.stringMatching(/^Only the owner sets a plan timer, in Converoom/) });
  for (const name of ['plan_approve', 'plan_return', 'plan_wait', 'plan_hold', 'result_request_changes', 'conductor_retry'])
    expect([name, (await post(name, { roomId: answer.roomId, clientKey: name })).json().error.code]).toEqual([name, 'unknown_command']);

  // A managed seat's credential, which lives for one turn in one room, cannot open a room.
  const lead = seats(answer.roomId).find((s) => s.role === 'host')!, scoped = issueBridgeCredential(runtime, 'codex');
  const record = store().entries<Actor>('bridge').find((e) => e.value.principalId === scoped.principalId)!;
  store().put('bridge', record.id, { kind: 'agent', principalId: lead.principalId, ownerId: lead.ownerId, scope: { roomId: answer.roomId, seatId: lead.id, turnId: 'scoped-turn' } });
  store().put('turn', 'scoped-turn', { id: 'scoped-turn', roomId: answer.roomId, seatId: lead.id, status: 'running' });
  expect((await post('room_read', { roomId: answer.roomId, cursor: 0 }, 'Bearer ' + scoped.token)).statusCode).toBe(200);
  const refused = await post('room_open', { goal: 'From inside a room', roomId: answer.roomId, clientKey: 'open-3' }, 'Bearer ' + scoped.token);
  expect([refused.statusCode, refused.json().error.code]).toEqual([403, 'managed_scope']);
  expect(store().list<Conductor>('conductor').filter((c) => c.opener)).toHaveLength(1);
}, 60000);
