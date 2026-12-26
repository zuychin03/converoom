import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, snapshot } from '../apps/daemon/src/server.js';
import { createSharedServer } from '../apps/daemon/src/shared-server.js';
import { run } from '../packages/adapters/src/process.js';
import { OUTSIDE_START_MS } from '../packages/core/src/conductor.js';
import { sharedCommand, sharedExport, sharedProjection } from '../packages/core/src/membership.js';
import type { Actor, ConductedView, Conductor, Event, HumanMembership, Plan, RemoteConnection, RemoteProposal, Review, Room, RoomResult, Runtime, Seat, ToolArgs,
  Turn } from '../packages/shared/src/contracts.js';

// The room owner on the host, the participant as the host knows them, and the same person on their own computer.
const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const guest: Actor = { kind: 'human', principalId: 'guest-human', ownerId: 'guest' };
const local: Actor = { kind: 'human', principalId: 'local-human', ownerId: 'local-owner' };
const TEAM = [{ product: 'codex', mode: 'managed', role: 'host' }, { product: 'cursor', mode: 'managed' }];
const ORIGIN = 'https://room.example.ts.net';
type Seats = { lead: Seat; second: Seat; guest?: Seat };
let dir: string, donor: string, host: Runtime, participant: Runtime | undefined, room: Room, member: HumanMembership, guestSeat: Seat, connection: RemoteConnection;
let guestServer: Awaited<ReturnType<typeof createServer>> | undefined;
// The stand-in agents. The lead tries each plan in turn until one is accepted; `hold` keeps a host agent's turn open until released;
// the guest's agent gives each verdict in turn, and none when the list is empty.
let plans: Array<(s: Seats) => ToolArgs>, refusals: string[], hold: (task: string, product: string) => boolean, gates: Set<() => void>;
let tasks: { product: string; task: string }[], guestTasks: string[], guestVerdicts: ('accept' | 'reject')[], guestStarted: number, wrote: number;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner, runtime = host) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => host.core.store;
const agentOf = (seat: Seat): Actor => ({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId });
const conductor = () => store().get<Conductor>('conductor', room.id)!;
const current = () => store().get<Room>('room', room.id)!;
const turnsOf = (seat: Seat) => store().list<Turn>('turn', { roomId: room.id }).filter((t) => t.seatId === seat.id);
const events = (type: string) => store().events(room.id, 0, 1000).filter((e: Event) => e.type === type);
const skips = () => events('conductor.skipped').map((e) => ({ reason: e.data.reason, text: e.data.text }));
const seatsOf = () => {
  const all = store().list<Seat>('seat', { roomId: room.id }).filter((s) => s.status !== 'left'), lead = all.find((s) => s.role === 'host')!;
  return { lead, second: all.find((s) => s.ownerId === lead.ownerId && s.role === 'member')!, guest: all.find((s) => s.ownerId !== lead.ownerId) };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const taskOf = (text: string) => text.split('Assigned host task:\n')[1] ?? '';
const asked = (product: string, part: string) => tasks.filter((t) => t.product === product && t.task.includes(part));
const release = () => { for (const open of [...gates]) open(); };
// What the participant's side sends: the guest in a browser, and the guest's agent through its room credential.
const shared = <T = ToolArgs>(actor: Actor, name: string, args: ToolArgs = {}) => sharedCommand(host.core, actor, room.id, member.generation, name, { roomId: room.id, ...args }) as Promise<T>;
const write = <T = ToolArgs>(actor: Actor, name: string, args: ToolArgs = {}) => shared<T>(actor, name,
  { ...args, clientKey: crypto.randomUUID(), expectedGeneration: member.generation, expectedPolicyVersion: current().policyVersion });
// An answer plan. The lead still names a reviewer, as a lead did before 0.6.0; an answer part has none, so Converoom leaves it out.
const answered = (s: Seats): ToolArgs => ({ type: 'answer', summary: 'Compare the two caches and recommend one.',
  parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.second.id, reviewerSeatId: (s.guest ?? s.lead).id }] });
const builtBy = (who: (s: Seats) => Seat, by: (s: Seats) => Seat = (s) => s.guest!) => (s: Seats): ToolArgs => ({ type: 'build', summary: 'Change one file.',
  checks: [{ executable: process.execPath, args: ['-e', 'console.log("CHECK-" + "OUTPUT")'], timeoutMs: 20000 }],
  parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', ownerSeatId: who(s).id, reviewerSeatId: by(s).id, paths: ['a.txt'] }] });

beforeEach(async () => {
  plans = [answered]; refusals = []; hold = () => false; gates = new Set(); tasks = []; guestTasks = []; guestVerdicts = ['accept']; guestStarted = 0; wrote = 0;
  participant = undefined; guestServer = undefined;
  dir = await mkdtemp(join(tmpdir(), 'converoom-p5-'));
  donor = join(dir, 'donor-project-folder');
  host = await createRuntime(join(dir, 'host-data-folder'), { tickMs: 10,
    startSession: async (product, cwd) => {
      let open = () => {}, stopped = false;
      return { id: 'fixture-' + product, product, capabilities: [],
        prompt: async (text: string) => {
          const task = taskOf(text), seat = store().get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
          tasks.push({ product, task });
          if (hold(task, product)) await new Promise<void>((resolve) => { open = resolve; gates.add(resolve); });
          else await sleep(20);
          if (stopped) return 'Stopped.';
          if (task.includes('plan_submit')) {
            for (const make of plans) {
              try {
                await call('plan_submit', { roomId: seat.roomId, ...make(seatsOf()) }, agentOf(seat));
                return 'The plan is submitted.';
              } catch (e) {
                refusals.push((e as Error).message);
              }
            }
            return 'No plan.';
          }
          if (task.includes('review_verdict')) {
            await call('review_verdict', { roomId: seat.roomId, manifestId: /manifestId ([0-9a-f-]+)/.exec(task)![1]!, verdict: 'accept', reason: 'Sound.' }, agentOf(seat));
            return 'Accepted.';
          }
          if (/Change only these paths/.test(task)) {
            await writeFile(join(cwd, 'a.txt'), 'BUILDER-WROTE-MARKER ' + ++wrote + '\n');
            return 'Built.';
          }
          return 'Answer from ' + product;
        },
        cancel: async () => { stopped = true; open(); }, close: async () => true };
    } });
});
afterEach(async () => {
  release();
  await guestServer?.close();
  await participant?.stop();
  await host?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// A conducted room, paused before its first step unless told otherwise, so a participant can be there from round one.
async function open(args: ToolArgs = {}, paused = true) {
  room = await call<Room>('room_create', { goal: 'Decide which cache to use', seats: TEAM, ...args });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  if (paused) await call('room_pause', { roomId: room.id });
}
// The owner invites, the guest joins in a browser, adds their agent's seat and, with `consent`, gives the room owner standing consent.
async function share(consent: { maxTurns: number; maxTurnMs?: number } | null = { maxTurns: 10 }) {
  const invitation = await call<{ code: string }>('membership_invite', { roomId: room.id, displayName: 'Guest', role: 'participant' });
  member = await call<HumanMembership>('membership_redeem', { roomId: room.id, code: invitation.code }, guest);
  await call('membership_confirm', { roomId: room.id, memberId: member.id, expectedGeneration: member.generation });
  guestSeat = await call<Seat>('seat_add', { roomId: room.id, product: 'claude', name: 'Guest agent' }, guest);
  if (consent) await call('owner_consent_update', { roomId: room.id, seatId: guestSeat.id, allowedSenderOwnerIds: [owner.ownerId], maxTurns: consent.maxTurns,
    maxTurnMs: consent.maxTurnMs ?? 60000 }, guest);
}
// The guest's own Converoom, connected to the room with an agent it starts itself.
async function attach(standing = true) {
  const there = participant = await createRuntime(join(dir, 'participant'), { tickMs: 10, remoteTickMs: 20,
    remoteTransport: async () => ({
      identity: async () => ({ actor: { ...agentOf(guestSeat), seatId: guestSeat.id }, roomId: room.id, generation: member.generation }),
      command: (name, args) => sharedCommand(host.core, agentOf(guestSeat), room.id, member.generation, name, args),
      close: async () => {},
    }),
    startSession: async (product, _cwd, _approve, _env, _discussion, mcp) => ({ id: 'guest-fixture', product, capabilities: ['prompt', 'cancel'],
      prompt: async (text: string) => {
        guestStarted++; guestTasks.push(text);
        // As a real agent does: with the tool its own Converoom offers for this turn, and the room ID its prompt names.
        const send = async (name: string, args: ToolArgs) => {
          const credential = JSON.parse(await readFile(mcp!.args[mcp!.args.indexOf('--credential-file') + 1]!, 'utf8')) as { token: string };
          const sent = await fetch(guestServer!.url + '/agent/commands', { method: 'POST', headers: { authorization: 'Bearer ' + credential.token, 'content-type': 'application/json' },
            body: JSON.stringify({ name, args: { roomId: /Room ID for your Converoom tools: ([0-9a-f-]+)/.exec(text)![1]!, ...args, clientKey: crypto.randomUUID() } }) });
          if (sent.status !== 200) throw new Error('The ' + name + ' call was refused: ' + await sent.text());
        };
        const verdict = text.includes('review_verdict') ? guestVerdicts.shift() : undefined;
        if (verdict) {
          await send('review_verdict', { manifestId: /manifestId ([0-9a-f-]+)/.exec(text)![1]!, verdict,
            reason: verdict === 'accept' ? 'The account matches the plan.' : 'Say what was checked.' });
          return 'Decided: ' + verdict;
        }
        if (text.includes('position_submit')) {
          await send('position_submit', { recommendation: 'Guest says yes.', reasons: 'The guest has its reasons.', checked: '', assumed: 'Nothing checked.' });
          return 'Position from the guest agent';
        }
        if (text.includes('summary_mark')) {
          await send('summary_mark', { fair: false, note: 'The guest said yes, not maybe.' });
          return 'Checked by the guest agent';
        }
        return 'View from the guest agent';
      }, cancel: async () => {}, close: async () => true }) });
  there.core.store.put('identity', 'human', local);
  guestServer = await createServer(there, { port: 0 });
  connection = await call<RemoteConnection>('remote_connection_attach', { origin: ORIGIN, remoteRoomId: room.id, clientId: 'participant-bridge',
    accessToken: 'fixture-agent-token', product: 'claude', mode: 'managed', maxTurns: 10, maxTurnMs: 60000 }, local, there);
  await call('policy_update', { roomId: connection.localRoomId, policy: { cooldownMs: 1 } }, local, there);
  if (standing) connection = await call<RemoteConnection>('remote_consent_update', { connectionId: connection.id, standing: true }, local, there);
  // Its Converoom has asked the host for the room at least once, as a connected one does every second.
  await expect.poll(() => store().get('seat_seen', guestSeat.id)).toBeTruthy();
}
// Waits for the conductor to reach a stage, and fails at once with the reason if the room stops on the way.
async function stage(to: Conductor['stage']) {
  for (const until = Date.now() + 45000; ;) {
    const con = conductor();
    if (con.stage === to) return;
    if (con.blocked) throw new Error('The room stopped at ' + con.stage + ': ' + con.blocked.reason);
    if (Date.now() > until) throw new Error('Still at ' + con.stage + ' while waiting for ' + to);
    await sleep(20);
  }
}
// The owner's agents that `hold` keeps open have all reached their turn.
const held = (count: number) => expect.poll(() => gates.size, { timeout: 30000 }).toBe(count);
const approve = () => {
  const proposed = store().get<Plan>('plan', conductor().planId!)!;
  return call('plan_approve', { roomId: room.id, planId: proposed.id, digest: proposed.digest });
};
const proposals = () => participant!.core.store.list<RemoteProposal>('remote_proposal');
// A Git project with one file the plan names and one it does not.
// A Git step that fails or times out stops here with its output, not later as a project with no commit.
const git = async (...args: string[]) => {
  const done = await run('git', args, donor);
  if (done.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed in ${donor}${done.timedOut ? ' (timed out)' : ''}: ${done.output.trim()}`);
};
async function project() {
  await mkdir(donor);
  await git('init', '-b', 'main');
  await git('config', 'core.autocrlf', 'false');
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await writeFile(join(donor, 'secret.txt'), 'DONOR-FILE-CONTENT-MARKER\n');
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
  return call<{ id: string }>('repo_register', { path: donor });
}

it('lets a participant\'s agent inside its owner\'s standing consent take part in both rounds, with no click, and asks it nothing more in an answer room', async () => {
  hold = (task) => task.includes('Round one');
  await open();
  await share();
  await attach();
  await call('room_resume', { roomId: room.id });
  // Its turn runs on its owner's computer, so it starts and ends while both of the room owner's agents are still at work.
  await held(2);
  await expect.poll(() => turnsOf(guestSeat).map((t) => t.status), { timeout: 30000 }).toEqual(['completed']);
  expect(store().list<Turn>('turn', { roomId: room.id, status: ['running'] })).toHaveLength(2);
  release();
  await stage('approval');
  // Both rounds asked all three seats, and the guest's agent answered each on its owner's computer.
  expect(events('discussion.round').map((e) => e.data.turns)).toEqual([3, 3]);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed', 'completed']);
  expect(store().events(room.id, 0, 1000).filter((e) => e.type === 'message' && e.data.senderId === guestSeat.id).map((e) => e.data.text))
    .toEqual(['View from the guest agent', 'View from the guest agent']);
  expect(skips()).toEqual([]);
  // The lead was told which seat takes part only in the discussion.
  expect(asked('codex', 'plan_submit')[0]!.task).toContain(`These seats belong to other people in the room and take part only in the discussion: Guest agent (${guestSeat.id}). Never name one as an ownerSeatId.`);
  await approve();
  await stage('done');
  // The part was written by the owner's agent, and nobody reviewed it: the lead read it when it wrote the result.
  expect(conductor().parts.p1).toEqual({ status: 'submitted', reworks: 0, turnId: expect.any(String) });
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed', 'completed']);
  expect(skips()).toEqual([]);
  // Nobody clicked on the guest's computer: each proposal was accepted and its turn started under the standing consent given there.
  const there = participant!.core.store;
  expect(proposals().map((p) => p.status)).toEqual(['completed', 'completed']);
  expect(guestStarted).toBe(2);
  expect(there.list<{ status: string; rule?: string; action: string }>('permission').filter((p) => p.action === 'turn_execute').map((p) => [p.status, p.rule]))
    .toEqual([['granted', 'shared_consent'], ['granted', 'shared_consent']]);
  expect(there.events(connection.localRoomId!, 0, 1000).filter((e) => e.type === 'remote.proposal_accepted').every((e) => e.data.standing === true)).toBe(true);
});

it('lets a participant\'s agent give its position and check the summary in a debate room, and shows the participant the result', async () => {
  await open({ resultType: 'debate' });
  await share();
  await attach();
  await call('room_resume', { roomId: room.id });
  await stage('done');
  const { lead, second } = seatsOf(), result = store().list<RoomResult>('result', { roomId: room.id })[0]!;
  // The guest's agent took both rounds and the check on its owner's computer, and its tool calls reached the room through its credential.
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed', 'completed', 'completed']);
  expect(skips()).toEqual([]);
  expect(result).toMatchObject({ kind: 'debate', revised: true,
    positions: { [guestSeat.id]: { via: 'tool', recommendation: 'Guest says yes.', assumed: 'Nothing checked.' }, [lead.id]: { via: 'message' }, [second.id]: { via: 'message' } },
    marks: { [guestSeat.id]: { fair: false, note: 'The guest said yes, not maybe.' } } });
  expect(asked('codex', 'These seats say')[0]!.task).toContain('Guest agent: The guest said yes, not maybe.');
  // The participant sees the room type, the summary and the positions, and there is no plan to see.
  const view = (sharedProjection(host.core, guest, room.id).room as { conducted: ConductedView }).conducted;
  expect(view).toMatchObject({ stage: 'done', resultType: 'debate', result: { id: result.id, kind: 'debate', revised: true, text: 'Answer from codex',
    positions: { [guestSeat.id]: { recommendation: 'Guest says yes.' } }, marks: { [guestSeat.id]: { fair: false } } } });
  expect(view).not.toHaveProperty('plan');
  expect(view.result).not.toHaveProperty('planId');
});

it('skips a participant\'s agent that has no standing consent, says so once, and delivers the answer without it', async () => {
  await open();
  await share(null);
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  expect(events('discussion.round').map((e) => e.data.turns)).toEqual([2, 2]);
  expect(turnsOf(guestSeat)).toEqual([]);
  const text = 'Guest agent is left out of round one of the discussion: its owner has not given standing consent for turns the room owner asks.';
  expect(skips()).toEqual([{ reason: 'no_consent', text }]);
  // The owner's interface and each participant's are sent who is left out at present.
  expect(snapshot(host, room.id, owner.ownerId).seatSkips).toEqual([{ id: guestSeat.id, roomId: room.id, seatId: guestSeat.id, reason: 'no_consent', text, at: expect.any(Number) }]);
  expect((sharedProjection(host.core, guest, room.id).room as { conducted: ConductedView }).conducted.skipped)
    .toEqual([{ seatId: guestSeat.id, reason: 'no_consent', text, at: expect.any(Number) }]);
  // The plan names it as reviewer, which an answer part does not have, so it is asked nothing more.
  await approve();
  await stage('done');
  expect(store().get<Plan>('plan', conductor().planId!)!.parts[0]).not.toHaveProperty('reviewerSeatId');
  expect(conductor().parts.p1).toMatchObject({ status: 'submitted' });
  expect(tasks.filter((x) => x.task.startsWith('Review part'))).toEqual([]);
  expect(turnsOf(guestSeat)).toEqual([]);
  expect(skips()).toHaveLength(1);
});

it('says why a seat is left out when the reason changes: turn time, away, not started in time, declined', async () => {
  hold = (task) => task.includes('Round one') || task.includes('Round two');
  // A debate room asks every seat again after the discussion, for the check of the summary and in a follow-up round.
  await open({ resultType: 'debate' });
  await share({ maxTurns: 10, maxTurnMs: 30000 });
  await call('room_resume', { roomId: room.id });
  await held(2);
  expect(conductor().stage).toBe('discuss1');
  expect(skips()).toEqual([{ reason: 'turn_time', text: 'Guest agent is left out of round one of the discussion: its owner allows less than one minute for a turn.' }]);
  // A minute is allowed now, but its agent has never asked this Converoom for anything.
  await call('owner_consent_update', { roomId: room.id, seatId: guestSeat.id, allowedSenderOwnerIds: [owner.ownerId], maxTurns: 10, maxTurnMs: 60000 }, guest);
  release(); gates.clear();
  await held(2);
  expect(conductor().stage).toBe('discuss2');
  expect(skips().at(-1)).toEqual({ reason: 'away', text: 'Guest agent is left out of round two of the discussion: its owner\'s Converoom is not connected to this room.' });
  // Its agent is heard from, so the check of the summary is asked of it. Nobody starts that turn: after a minute it is withdrawn and the room goes on.
  await shared(agentOf(guestSeat), 'room_inbox');
  release();
  await expect.poll(() => turnsOf(guestSeat).map((t) => t.status), { timeout: 30000 }).toEqual(['queued']);
  expect(conductor().stage).toBe('signoff');
  host.core.conductor.advance(room.id, Date.now() + OUTSIDE_START_MS + 1000);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['cancelled']);
  expect(skips().at(-1)).toEqual({ reason: 'not_started',
    text: 'Guest agent is left out of the check of the summary: it did not start its turn within one minute, so its owner may still have to accept it.' });
  await stage('done');
  expect(skips().map((s) => s.reason)).toEqual(['turn_time', 'away', 'not_started']);

  // The owner asks a follow-up question, and this time the guest's owner declines the turn.
  await call('result_request_changes', { roomId: room.id, comment: 'What about the third cache?' });
  await expect.poll(() => turnsOf(guestSeat).map((t) => t.status), { timeout: 30000 }).toEqual(['cancelled', 'queued']);
  await write(agentOf(guestSeat), 'turn_cancel', { turnId: turnsOf(guestSeat)[1]!.id });
  await expect.poll(() => skips().at(-1), { timeout: 30000 }).toEqual({ reason: 'declined', text: 'Guest agent is left out of the follow-up round: its turn was declined or cancelled.' });
  // It declines the check of the new summary too. That is the same reason, so the room is not told again.
  await expect.poll(() => turnsOf(guestSeat).map((t) => t.status), { timeout: 30000 }).toEqual(['cancelled', 'cancelled', 'queued']);
  await write(agentOf(guestSeat), 'turn_cancel', { turnId: turnsOf(guestSeat)[2]!.id });
  await stage('done');
  expect(skips()).toHaveLength(4);
}, 120000);

it('leaves the participant\'s agent out once its owner\'s turn budget is used up part way, with one note', async () => {
  await open();
  await share({ maxTurns: 1 });
  await attach();
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  expect(events('discussion.round').map((e) => e.data.turns)).toEqual([3, 2]);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed']);
  expect(skips()).toEqual([{ reason: 'budget', text: 'Guest agent is left out of round two of the discussion: the turns its owner allows in this room are used up.' }]);
  expect(conductor().blocked).toBeUndefined();
  await approve();
  await stage('done');
  expect(conductor().parts.p1).toMatchObject({ status: 'submitted' });
  expect(skips()).toHaveLength(1);
  expect(guestStarted).toBe(1);
});

it('waits one minute, and no longer, for a participant who has not given standing consent on their own computer', async () => {
  hold = (task) => task.includes('Round one');
  await open();
  await share();
  await attach(false);
  await call('room_resume', { roomId: room.id });
  await held(2);
  await expect.poll(() => proposals().map((p) => p.status)).toEqual(['pending']);
  expect(guestStarted).toBe(0);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['queued']);
  host.core.conductor.advance(room.id, Date.now() + OUTSIDE_START_MS + 1000);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['cancelled']);
  expect(skips()).toEqual([{ reason: 'not_started',
    text: 'Guest agent is left out of round one of the discussion: it did not start its turn within one minute, so its owner may still have to accept it.' }]);
  release();
  await expect.poll(() => conductor().stage).not.toBe('discuss1');
  expect(guestStarted).toBe(0);
  // Only the person at that computer gives or withdraws this consent, and only for an agent Converoom starts there.
  const there = participant!;
  await expect(call('remote_consent_update', { connectionId: connection.id, standing: true }, owner, there)).rejects.toMatchObject({ code: 'local_human' });
  await expect(call('remote_consent_update', { connectionId: connection.id, standing: true }, agentOf(there.core.store.get<Seat>('seat', connection.localSeatId!)!), there))
    .rejects.toMatchObject({ code: 'local_human' });
  await expect(call('remote_consent_update', { connectionId: connection.id, standing: 'yes' }, local, there)).rejects.toMatchObject({ code: 'invalid_argument' });
  await expect(call('remote_consent_update', { connectionId: connection.id, standing: true, maxTurns: 61 }, local, there)).rejects.toMatchObject({ code: 'remote_profile' });
  expect(await call('remote_consent_update', { connectionId: connection.id, standing: true, maxTurns: 4, maxTurnMs: 120000 }, local, there))
    .toMatchObject({ standing: true, maxTurns: 4, maxTurnMs: 120000 });
  expect(await call('remote_consent_update', { connectionId: connection.id, standing: false }, local, there)).not.toHaveProperty('standing');
  const polling = await call<RemoteConnection>('remote_connection_attach', { origin: ORIGIN, remoteRoomId: room.id, clientId: 'participant-bridge',
    accessToken: 'fixture-agent-token', product: 'claude', mode: 'polling', maxTurns: 3, maxTurnMs: 60000 }, local, there);
  await expect(call('remote_consent_update', { connectionId: polling.id, standing: true }, local, there)).rejects.toMatchObject({ code: 'remote_profile', status: 409 });
});

it('counts a participant reviewer\'s verdict on a built part, and sends it nothing of the project', async () => {
  // The lead first gives the part to the guest's agent to build. That is refused, and it gives it to the owner's second agent.
  plans = [builtBy((s) => s.guest!), builtBy((s) => s.second)];
  guestVerdicts = ['reject', 'accept'];
  const repo = await project();
  // The room has a project folder. It can be shared; a hand-run coding room cannot.
  await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id });
  const coding = await call<Room>('room_create', { title: 'Hand-run coding', objective: 'Local only', workflow: 'coding' });
  await expect(call('membership_invite', { roomId: coding.id, displayName: 'Guest', role: 'participant' })).rejects.toMatchObject({ code: 'sharing' });
  await share();
  await attach();
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  expect(refusals).toEqual([expect.stringMatching(/^Part p1: Guest agent belongs to another person in this room, so it can review a part but not do one\. Give the part to one of these seats: /)]);
  await approve();
  await stage('done');

  // Building stayed with the owner's agents: no clone was ever made for the guest's seat.
  expect(store().list<{ seatId: string }>('attempt', { roomId: room.id }).map((at) => at.seatId)).toEqual([seatsOf().second.id, seatsOf().second.id]);
  // Its first verdict sent the part back, its second accepted it. Both are on record under its own name.
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', reworks: 1, review: 'account' });
  expect(conductor().parts.p1).not.toHaveProperty('unreviewed');
  expect(conductor().parts.p1).not.toHaveProperty('reviewSeatId');
  expect(store().list<Review>('review', { roomId: room.id }).filter((v) => v.reviewerId === guestSeat.principalId).sort((a, b) => a.createdAt - b.createdAt)
    .map((v) => [v.verdict, v.reason])).toEqual([['reject', 'Say what was checked.'], ['accept', 'The account matches the plan.']]);
  expect(asked('cursor', 'Rework your part')[0]!.task).toContain('Say what was checked.');
  const result = store().list<RoomResult>('result', { roomId: room.id })[0]!;
  expect(result.branch).toMatch(/^converoom\//);
  expect((await run('git', ['log', '-1', '--format=%B', result.branch!], donor)).output.trim())
    .toBe('Change the file\n\nParts and how each was reviewed:\n- Alpha: reviewed on the builder\'s account');
  // It was asked to judge the builder's account, never to read the change, and it cannot fetch the change or comment on its lines.
  const reviews = guestTasks.filter((t) => t.includes('review_verdict'));
  expect(reviews).toHaveLength(2);
  for (const text of reviews) {
    expect(text).toContain('The files stay on the room owner\'s computer, so you cannot read the change itself.');
    expect(text).not.toContain('artefact_diff');
  }
  const manifestId = conductor().parts.p1!.manifestId!;
  for (const name of ['artefact_diff', 'artefact_get', 'checkpoint_diff', 'task_get', 'task_claim', 'review_submit', 'candidate_export_branch'])
    await expect(write(agentOf(guestSeat), name, { manifestId }), name).rejects.toMatchObject({ code: 'shared_tool', status: 403 });
  await expect(call('review_verdict', { roomId: room.id, manifestId, verdict: 'accept', reason: 'Line by line.' }, agentOf(guestSeat)))
    .rejects.toMatchObject({ code: 'reviewer' });

  // Everything either kind of participant can read, and everything the guest's own Converoom holds.
  const agent = agentOf(guestSeat), read: unknown[] = [sharedProjection(host.core, guest, room.id), sharedProjection(host.core, agent, room.id)];
  const types = new Set<string>();
  for (const who of [guest, agent]) {
    for (let cursor = 0, more = true; more;) {
      const page = await shared<{ events: Event[]; cursor: number; hasMore: boolean }>(who, 'room_read', { cursor, limit: 100 });
      for (const e of page.events) types.add(e.type);
      read.push(page);
      ({ cursor, hasMore: more } = page);
    }
    for (const name of ['room_get', 'room_list', 'room_members', 'room_usage', 'thread_list', 'session_context_list', 'shared_artefact_list']) read.push(await shared(who, name));
  }
  read.push(await shared(agent, 'room_inbox'));
  for (let cursor = 0, more = true; more;) {
    const page = await sharedExport(host.core, guest, room.id, member.generation, cursor) as { markdown: string; cursor: number; hasMore: boolean };
    read.push(page);
    ({ cursor, hasMore: more } = page);
  }
  const there = participant!.core.store;
  read.push(there.list('remote_connection'), there.list('remote_proposal'), there.events(connection.localRoomId!, 0, 1000), there.list('turn'));
  const sent = JSON.stringify(read);
  // No file contents, no check output, no diff, no path of the owner's project or data folder, and no path the plan does not name.
  for (const kept of ['DONOR-FILE-CONTENT-MARKER', 'BUILDER-WROTE-MARKER', 'CHECK-OUTPUT', 'diff --git', 'donor-project-folder', 'host-data-folder', 'secret.txt', 'Hand-run coding'])
    expect(sent.includes(kept), kept + ' at ' + sent.slice(Math.max(0, sent.indexOf(kept) - 200), sent.indexOf(kept) + 100)).toBe(false);
  expect([...types].filter((t) => /^(task|attempt|manifest|verification|candidate|review|checkpoint|profile|repo|permission|integration|workspace)\b/.test(t))).toEqual([]);
  expect([...types]).toEqual(expect.arrayContaining(['discussion.round', 'plan.proposed', 'plan.approved', 'part.status', 'result.ready', 'message', 'room.phase']));
  // A part's progress is its name and state, without the note that can quote a check.
  const progress = (await shared<{ events: Event[] }>(guest, 'room_read', { cursor: 0, limit: 100 })).events.filter((e) => e.type === 'part.status');
  expect(progress.map((e) => e.data.status)).toEqual(expect.arrayContaining(['working', 'submitted', 'reviewing', 'accepted']));
  expect(progress.every((e) => Object.keys(e.data).sort().join() === 'partId,status,title')).toBe(true);
  // What it is sent instead: the plan as written, where its part stands, and the result with the branch name.
  const view = (sharedProjection(host.core, guest, room.id).room as { conducted: ConductedView }).conducted;
  expect(view.plan).toMatchObject({ kind: 'build', status: 'approved', summary: 'Change one file.',
    parts: [{ id: 'p1', title: 'Alpha', detail: 'Change a.txt.', paths: ['a.txt'], status: 'accepted', reworks: 1, reviewerSeatId: guestSeat.id, review: 'account' }],
    checks: [{ executable: process.execPath, timeoutMs: 20000 }] });
  expect(view.result).toEqual({ id: result.id, planId: result.planId, kind: 'build', createdAt: result.createdAt, unresolved: [], tested: true,
    checks: [{ command: expect.any(String), status: 'passed', durationMs: expect.any(Number) }], branch: result.branch, text: 'Answer from codex' });
  expect(JSON.stringify(view)).not.toContain(result.commit!);
}, 180000);

it('records a built part reviewed by a stand-in when the participant reviewer is left out', async () => {
  // The lead builds, so the owner's second agent is the one that can review in place of the guest's.
  plans = [builtBy((s) => s.lead)];
  const repo = await project();
  await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id });
  await share(null);
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  await approve();
  await stage('done');
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', review: 'stand-in', reviewSeatId: seatsOf().second.id });
  expect(conductor().parts.p1).not.toHaveProperty('unreviewed');
  expect(conductor()).not.toHaveProperty('hold');
  const result = store().list<RoomResult>('result', { roomId: room.id })[0]!;
  expect((await run('git', ['log', '-1', '--format=%B', result.branch!], donor)).output.trim())
    .toBe('Change the file\n\nParts and how each was reviewed:\n- Alpha: reviewed by a stand-in');
  expect(asked('codex', 'These parts were reviewed by a stand-in instead of the reviewer the plan named, so say so: Alpha.')).toHaveLength(1);
  // A participant is told how the part was reviewed, and nothing more of it.
  expect((sharedProjection(host.core, guest, room.id).room as { conducted: ConductedView }).conducted.plan!.parts[0]).toMatchObject({ review: 'stand-in' });
}, 180000);

it('records a part as unreviewed when the participant reviewer is left out and no other agent can stand in, and holds the branch for its owner', async () => {
  // The lead builds, so the only other agent of the owner is the second seat, and its owner has switched it off.
  plans = [builtBy((s) => s.lead)];
  const repo = await project();
  await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id });
  await share(null);
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  await call('seat_consent', { roomId: room.id, seatId: seatsOf().second.id, consent: false });
  await approve();
  await expect.poll(() => conductor().hold, { timeout: 60000 }).toMatchObject({ parts: ['p1'] });
  // A participant sees that the room waits for its owner.
  expect((sharedProjection(host.core, guest, room.id).room as { conducted: ConductedView }).conducted).toMatchObject({ stage: 'work', stopped: true });
  await call('result_export_anyway', { roomId: room.id });
  await stage('done');
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', unreviewed: true, review: 'none', reworks: 0 });
  expect(conductor().parts.p1).not.toHaveProperty('reviewSeatId');
  expect(store().list<Review>('review', { roomId: room.id }).map((v) => v.reason)).toEqual(['Accepted without a review: the reviewer could not take the turn. The checks passed.']);
  expect(skips()).toHaveLength(1);
}, 180000);

it('refuses a participant\'s seat as the builder of a part and as the lead', async () => {
  // The lead first names the guest's agent as a part's owner, in each kind of plan, then corrects the plan.
  plans = [(s) => ({ ...answered(s), parts: [{ id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: s.guest!.id }] }), answered];
  hold = (task) => task.includes('Round one');
  await open();
  await share();
  const { lead, second } = seatsOf();
  // Leading: not by joining as host, and a new room's team is always the owner's own. Nothing moves the lead once a room is open.
  await call('room_resume', { roomId: room.id });
  await expect(call('seat_add', { roomId: room.id, product: 'opencode', name: 'Guest lead', role: 'host' }, guest)).rejects.toMatchObject({ code: 'local_authority' });
  await expect(call('room_create', { goal: 'Led by a guest', seats: [{ product: 'claude', mode: 'polling', role: 'host' }, { product: 'cursor', mode: 'managed' }] }))
    .rejects.toMatchObject({ code: 'invalid_argument' });
  // No tick comes between these calls, so the other room is closed before it takes a step.
  const other = await call<Room>('room_create', { goal: 'Another room', seats: [{ product: 'codex', mode: 'managed', role: 'host', seatId: guestSeat.id }, { product: 'cursor', mode: 'managed' }] });
  const seated = store().list<Seat>('seat', { roomId: other.id });
  await call('room_close', { roomId: other.id, outcome: 'cancelled' });
  expect(seated.every((s) => s.ownerId === owner.ownerId && s.id !== guestSeat.id)).toBe(true);
  expect(current().hostSeatId).toBe(lead.id);
  await expect(call('plan_submit', { roomId: room.id, ...answered(seatsOf()) }, agentOf(guestSeat))).rejects.toMatchObject({ code: 'host', status: 403 });
  await held(2);
  release();
  await stage('approval');
  expect(refusals).toEqual([`Part p1: Guest agent belongs to another person in this room, so it takes part in the discussion but does not write a part. ` +
    `Give the part to one of these seats: ${lead.name} (${lead.id}), ${second.name} (${second.id})`]);
  const proposed = store().get<Plan>('plan', conductor().planId!)!;
  expect(proposed.parts[0]).toMatchObject({ ownerSeatId: second.id });
  expect(proposed.parts[0]).not.toHaveProperty('reviewerSeatId');
  // Should the lead's seat ever come to belong to someone else, the conductor stops instead of asking it.
  store().put('room', room.id, { ...current(), hostSeatId: guestSeat.id });
  await call('plan_return', { roomId: room.id, planId: proposed.id, digest: proposed.digest, comment: 'Once more' });
  expect(conductor().blocked?.reason).toBe('The lead cannot take a turn. Check the lead, then try again.');
  expect(turnsOf(guestSeat)).toEqual([]);
  // A participant is told that the room stopped, and not why: the reason can quote what a check printed.
  const told = JSON.stringify([sharedProjection(host.core, guest, room.id), await shared(guest, 'room_read', { cursor: 0, limit: 100 })]);
  expect(told).toContain('"stopped":true');
  expect(told).toContain('"conductor.blocked"');
  expect(told).not.toContain('The lead cannot take a turn');
  expect(told).not.toContain('Once more');
});

it('lets only the room owner decide: a participant, person or agent, is refused every owner command', async () => {
  await open();
  await share();
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  const proposed = store().get<Plan>('plan', conductor().planId!)!, waiting = { planId: proposed.id, digest: proposed.digest };
  const commands: Array<[string, ToolArgs]> = [['plan_approve', waiting], ['plan_return', { ...waiting, comment: 'Mine now' }], ['plan_wait', waiting],
    ['plan_hold', { ...waiting, hold: true }], ['result_request_changes', { comment: 'Change it' }], ['conductor_retry', {}], ['room_close', {}],
    ['room_close', { outcome: 'cancelled' }], ['room_pause', {}], ['room_resume', {}], ['policy_update', { policy: { maxTurnMs: 1000 } }],
    ['membership_invite', { displayName: 'Friend', role: 'participant' }], ['membership_revoke', { memberId: member.id, expectedGeneration: member.generation }],
    ['room_project_set', { path: dir }], ['room_folder_open', {}]];
  for (const who of [guest, agentOf(guestSeat)])
    for (const [name, args] of commands) {
      // As the command itself answers, and as the shared listener answers the browser and the room credential.
      await expect(call(name, { roomId: room.id, ...args }, who), who.kind + ' ' + name).rejects.toMatchObject({ status: 403 });
      await expect(write(who, name, args), who.kind + ' ' + name + ' (shared)').rejects.toMatchObject({ status: 403 });
    }
  await expect(call('plan_approve', { roomId: room.id, ...waiting }, guest)).rejects.toMatchObject({ code: 'forbidden', message: 'Room owner required' });
  await expect(call('plan_approve', { roomId: room.id, ...waiting }, agentOf(guestSeat))).rejects.toMatchObject({ code: 'human_required', message: 'Only the room owner decides on the plan' });
  await expect(write(guest, 'plan_approve', waiting)).rejects.toMatchObject({ code: 'shared_tool' });
  // Pausing and closing are not on the shared path at all.
  await expect(write(guest, 'room_close')).rejects.toMatchObject({ code: 'shared_tool' });
  await expect(write(agentOf(guestSeat), 'room_pause')).rejects.toMatchObject({ code: 'shared_tool' });
  // Nothing moved.
  expect(store().get<Plan>('plan', proposed.id)).toEqual(proposed);
  expect(current()).toMatchObject({ lifecycle: 'active', phase: 'owner_review', policyVersion: 2 });
  expect(conductor().stage).toBe('approval');
  expect(store().list('human_membership', { roomId: room.id, status: ['active'] })).toHaveLength(2);
  // The owner's own approval goes through.
  expect(await approve()).toMatchObject({ status: 'approved', approvedBy: owner.principalId });
  expect(conductor().stage).toBe('work');
});

it('makes a person the room was shared with a reader, while their agent still declines its own turn', async () => {
  // Round one stays open, so the guest agent's turn is still waiting to be taken.
  hold = (task) => task.includes('Round one');
  await open();
  await share();
  // The guest's agent has been heard from, so the room asks it in round one.
  await shared(agentOf(guestSeat), 'room_inbox');
  await call('room_resume', { roomId: room.id });
  await held(2);
  await expect.poll(() => turnsOf(guestSeat).length, { timeout: 15000 }).toBe(1);
  const [turn] = turnsOf(guestSeat), refusal = { code: 'room_runs_itself', status: 403, message: expect.stringMatching(/^This room runs itself: /) };
  const attempts: Array<[string, ToolArgs]> = [['room_post', { text: 'A word from the guest' }], ['turn_request', { seatId: guestSeat.id, prompt: 'Go on' }],
    ['turn_request', { seatId: seatsOf().second.id, prompt: 'Go on' }], ['turn_cancel', { turnId: turn!.id }]];
  for (const [name, args] of attempts) {
    // As the command itself answers, and as the shared listener answers the participant's page.
    await expect(call(name, { roomId: room.id, ...args }, guest), name).rejects.toMatchObject(refusal);
    await expect(write(guest, name, args), name + ' (shared)').rejects.toMatchObject(refusal);
  }
  expect(events('message').filter((e) => e.actorId === guest.principalId)).toEqual([]);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['queued']);
  // What stays the participant's: reading, and what their own agent may be asked.
  expect(await shared(guest, 'room_read', { cursor: 0, limit: 5 })).toHaveProperty('events');
  await call('owner_consent_update', { roomId: room.id, seatId: guestSeat.id, allowedSenderOwnerIds: [owner.ownerId], maxTurns: 5, maxTurnMs: 60000 }, guest);
  // Their Converoom declines a turn with the agent's own credential, and the owner still writes to his room.
  expect(await write(agentOf(guestSeat), 'turn_cancel', { turnId: turn!.id })).toMatchObject({ id: turn!.id, status: 'cancelled' });
  expect(await call('room_post', { roomId: room.id, text: 'A word from the owner' })).toMatchObject({ type: 'message' });
}, 60000);

it('can be shared in the middle of a stage: the agent that joins takes part from the next round', async () => {
  hold = (task) => task.includes('Round one');
  await open({}, false);
  await held(2);
  expect(conductor().stage).toBe('discuss1');
  await share();
  await attach();
  release();
  await stage('approval');
  expect(events('discussion.round').map((e) => e.data.turns)).toEqual([2, 3]);
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed']);
  expect(guestTasks[0]).toContain('Round two of the discussion');
  expect(skips()).toEqual([]);
  // The invitation commands work while the plan waits, while the work runs and after the result.
  const invite = () => call<{ id: string; code: string }>('membership_invite', { roomId: room.id, displayName: 'Friend', role: 'observer' });
  const waiting = await invite();
  await call('invitation_revoke', { roomId: room.id, invitationId: waiting.id });
  await approve();
  expect(await invite()).toMatchObject({ codeAvailable: true });
  await stage('done');
  const friend: Actor = { kind: 'human', principalId: 'friend-human', ownerId: 'friend' };
  const pending = await call<HumanMembership>('membership_redeem', { roomId: room.id, code: (await invite()).code }, friend);
  // The rooms list shows who waits to be let in, also while another room or none is open.
  const atDoors = () => (snapshot(host, undefined, owner.ownerId).members as HumanMembership[]).map((m) => [m.roomId, m.id, m.status]);
  expect(atDoors()).toEqual([[room.id, pending.id, 'pending']]);
  expect(await call('membership_confirm', { roomId: room.id, memberId: pending.id, expectedGeneration: pending.generation })).toMatchObject({ status: 'active', role: 'observer' });
  expect(atDoors()).toEqual([]);
  expect((sharedProjection(host.core, friend, room.id).room as { conducted: ConductedView }).conducted.stage).toBe('done');
  await call('membership_revoke', { roomId: room.id, memberId: pending.id, expectedGeneration: pending.generation });
  await expect(async () => sharedProjection(host.core, friend, room.id)).rejects.toMatchObject({ code: 'membership' });
});

it('lets an agent that joins after the result review a part of a later plan', async () => {
  plans = [builtBy((s) => s.second, (s) => s.lead)];
  const repo = await project();
  await open({ goal: 'Change the file', workflow: 'coding', repoId: repo.id }, false);
  await stage('approval');
  await approve();
  await stage('done');
  await share();
  await attach();
  plans = [builtBy((s) => s.second)];
  await call('result_request_changes', { roomId: room.id, comment: 'Change it again' });
  await stage('approval');
  expect(asked('codex', 'The owner read the result and asks for changes')[0]!.task).toContain(`can only review: Guest agent (${guestSeat.id})`);
  expect(store().get<Plan>('plan', conductor().planId!)).toMatchObject({ version: 2, parts: [{ reviewerSeatId: guestSeat.id }] });
  await approve();
  await stage('done');
  expect(conductor().parts.p1).toMatchObject({ status: 'accepted', review: 'account' });
  expect(conductor().parts.p1).not.toHaveProperty('reviewSeatId');
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed']);
  expect(guestTasks[0]).toContain('review_verdict');
}, 180000);

it('shows each kind of participant the stage, the plan, its parts and the result, and marks the local copy as someone else\'s room', async () => {
  await open();
  await share({ maxTurns: 3 });
  await attach();
  await call('room_resume', { roomId: room.id });
  await stage('approval');
  const { lead, second } = seatsOf(), proposed = store().get<Plan>('plan', conductor().planId!)!;
  const seats = [{ id: lead.id, name: lead.name, product: 'codex', role: 'host', ownerId: 'owner' }, { id: second.id, name: second.name, product: 'cursor', role: 'member', ownerId: 'owner' },
    { id: guestSeat.id, name: 'Guest agent', product: 'claude', role: 'member', ownerId: 'guest' }];
  const part = { id: 'p1', title: 'Measure', detail: 'Measure both caches.', ownerSeatId: second.id, paths: [], dependsOn: [] };
  const browser = () => (sharedProjection(host.core, guest, room.id).room as { conducted: ConductedView }).conducted;
  // While the plan waits: its text, who writes each part, and that it is not approved yet. The depth sets the guest's stage strip.
  expect(browser()).toEqual({ stage: 'approval', stopped: false, seats, skipped: [], discussionRounds: 2,
    plan: { id: proposed.id, version: 1, status: 'proposed', kind: 'answer', summary: 'Compare the two caches and recommend one.', createdAt: proposed.createdAt,
      createdBySeatId: lead.id, parts: [part], checks: [] } });
  await approve();
  await stage('done');
  const result = store().list<RoomResult>('result', { roomId: room.id })[0]!, approved = store().get<Plan>('plan', proposed.id)!;
  const done = { stage: 'done', stopped: false, seats, skipped: [], discussionRounds: 2,
    plan: { id: proposed.id, version: 1, status: 'approved', kind: 'answer', summary: 'Compare the two caches and recommend one.', createdAt: proposed.createdAt,
      createdBySeatId: lead.id, approvedAt: approved.approvedAt, parts: [{ ...part, status: 'submitted', reworks: 0 }], checks: [] },
    result: { id: result.id, planId: proposed.id, kind: 'answer', createdAt: result.createdAt, unresolved: [], tested: false, text: 'Answer from codex' } };
  // The guest in a browser.
  const projection = sharedProjection(host.core, guest, room.id);
  expect(browser()).toEqual(done);
  // An older participant reads the keys it always read; the new one is beside them.
  expect(Object.keys(projection).sort()).toEqual(['artefacts', 'cursor', 'events', 'interactions', 'members', 'omitted', 'room', 'seats', 'turns']);
  expect(Object.keys(projection.room as object).sort()).toEqual(['conducted', 'createdAt', 'hostSeatId', 'id', 'lifecycle', 'objective', 'ownerId', 'phase', 'policy', 'policyVersion', 'seq',
    'title', 'workflow']);
  // The events it follows the room by carry the same and no more.
  const page = await shared<{ events: Event[] }>(guest, 'room_read', { cursor: 0, limit: 100 });
  const data = (type: string) => page.events.filter((e) => e.type === type).map((e) => e.data);
  expect(data('discussion.round')).toEqual([{ round: 1, turns: 3 }, { round: 2, turns: 3 }]);
  expect(data('plan.proposed')).toEqual([{ planId: proposed.id, version: 1, kind: 'answer', summary: proposed.summary, checks: 0,
    parts: [{ id: 'p1', title: 'Measure', ownerSeatId: second.id }] }]);
  expect(data('plan.approved')).toEqual([{ planId: proposed.id, version: 1 }]);
  expect(data('result.ready')).toEqual([{ resultId: result.id, planId: proposed.id, kind: 'answer', unresolved: [] }]);
  // The guest's agent, through its room credential: the same view, and its owner's consent with the turns asked under it.
  const agent = agentOf(guestSeat);
  expect((await shared<{ conducted: ConductedView }>(agent, 'room_get')).conducted).toEqual(done);
  const inbox = await shared<{ room: { conducted: ConductedView }; consents: ToolArgs[] }>(agent, 'room_inbox');
  expect(inbox.room.conducted).toEqual(done);
  expect(inbox.consents).toEqual([{ seatId: guestSeat.id, status: 'active', allowedSenderOwnerIds: ['owner'], maxTurns: 3, maxTurnMs: 60000, updatedAt: expect.any(Number), used: 2 }]);

  // The guest's own Converoom. The local copy of the room is marked by remoteConnectionId; it has no conductor and is never conducted there.
  const there = participant!.core.store;
  await expect.poll(() => there.get<RemoteConnection>('remote_connection', connection.id)?.room?.conducted?.stage).toBe('done');
  const held = there.get<RemoteConnection>('remote_connection', connection.id)!;
  expect(held).toMatchObject({ mode: 'managed', status: 'connected', standing: true, maxTurns: 10, maxTurnMs: 60000, used: 2,
    room: { title: room.title, objective: 'Decide which cache to use', lifecycle: 'active', phase: 'handoff', ownerId: 'owner', conducted: done },
    consent: { status: 'active', allowedSenderOwnerIds: ['owner'], maxTurns: 3, maxTurnMs: 60000, used: 2, updatedAt: expect.any(Number) } });
  const copy = there.get<Room>('room', held.localRoomId!)!;
  expect(copy).toMatchObject({ remoteConnectionId: connection.id, ownerId: local.ownerId });
  expect(copy).not.toHaveProperty('flow');
  expect(there.list('conductor')).toEqual([]);
  expect(there.list('plan')).toEqual([]);
  // Even with a conductor's records forced onto it, nothing there conducts it.
  there.put('room', copy.id, { ...copy, flow: 2, goal: 'Forced' });
  there.put('conductor', copy.id, { id: copy.id, roomId: copy.id, by: local.principalId, stage: 'start', turnIds: [], planTries: 0, parts: {} });
  const before = there.list<Turn>('turn', { roomId: copy.id }).length;
  participant!.core.conductor.advance(copy.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(there.get<Conductor>('conductor', copy.id)).toMatchObject({ stage: 'start', turnIds: [] });
  expect(there.list<Turn>('turn', { roomId: copy.id })).toHaveLength(before);
  // The owner asks for changes, then closes the room before they are made. While they are under way no result is sent. Then the last one is.
  hold = () => true;
  await call('result_request_changes', { roomId: room.id, comment: 'Compare a third cache' });
  await expect.poll(() => gates.size).toBe(1);
  expect(browser()).not.toHaveProperty('result');
  await call('room_close', { roomId: room.id, outcome: 'cancelled' });
  expect(browser()).toMatchObject({ result: done.result });
  expect(browser().stage).not.toBe('done');
  // The owner's page is sent the latest 1000 events. An answer older than those comes with its result.
  const results = () => (snapshot(host, room.id, owner.ownerId).results as Array<{ text?: string }>).at(-1)!;
  expect(results()).not.toHaveProperty('text');
  host.core.store.transaction(() => { for (let i = 0; i < 1000; i++) host.core.store.append(room.id, 'fixture', 'fixture', { i }); });
  expect(results().text).toBe(done.result.text);
});

it('asks a participant\'s agent that answers from its own chat, and goes on when a turn it took never ends', async () => {
  hold = (task) => task.includes('Round one') || task.includes('Round two');
  await open();
  await share();
  const agent = agentOf(guestSeat);
  const inbox = () => shared<{ turns: Turn[] }>(agent, 'room_inbox');
  await inbox();
  await call('room_resume', { roomId: room.id });
  await held(2);
  // It finds the turn in its inbox, takes it while both of the owner's agents are at work, and answers.
  const [first] = (await inbox()).turns;
  expect(first).toMatchObject({ seatId: guestSeat.id, status: 'queued', senderOwnerId: 'owner', maxTurnMs: 60000 });
  expect(first!.prompt).toContain('Round one of this room\'s discussion');
  await write(agent, 'turn_claim', { turnId: first!.id });
  await write(agent, 'turn_complete', { turnId: first!.id, text: 'View from the guest\'s own chat' });
  expect(turnsOf(guestSeat).map((t) => t.status)).toEqual(['completed']);
  release(); gates.clear();
  await held(2);
  // In round two it takes the turn and never answers. The time its owner allows runs out, and the room goes on without it.
  const second = (await inbox()).turns.find((t) => t.status === 'queued')!;
  await write(agent, 'turn_claim', { turnId: second.id });
  const taken = store().get<Turn>('turn', second.id)!;
  store().put('turn', taken.id, { ...taken, startedAt: taken.startedAt! - 61000 });
  await expect.poll(() => store().get<Turn>('turn', second.id)?.status).toBe('uncertain');
  release();
  await stage('approval');
  expect(events('discussion.round').map((e) => e.data.turns)).toEqual([3, 3]);
  expect(skips()).toEqual([{ reason: 'failed', text: 'Guest agent is left out of round two of the discussion: its turn did not finish.' }]);
});

it('answers a browser participant over the shared listener with the conducted view, and tells the owner\'s interface where that listener is', async () => {
  const local = await createServer(host, { port: 0, pairingCode: 'local-pair-code', controlToken: 'installation-fixture-token' });
  const headers = { host: new URL(local.url).host, origin: local.url };
  const paired = await local.app.inject({ method: 'POST', url: '/api/pair', headers, payload: { code: 'local-pair-code' } });
  const cookie = String(paired.headers['set-cookie']).split(';')[0]!;
  const session = (await local.app.inject({ method: 'GET', url: '/api/session', headers: { ...headers, cookie } })).json();
  const about = async () => (await local.app.inject({ method: 'GET', url: '/api/state', headers: { ...headers, cookie } })).json().about;
  const human = async (name: string, args: ToolArgs) => (await local.app.inject({ method: 'POST', url: '/api/commands',
    headers: { ...headers, cookie, 'x-csrf-token': session.csrf }, payload: { name, args: { ...args, clientKey: crypto.randomUUID() } } })).json();
  try {
    // No shared listener yet, so an invitation has nowhere to send the other person.
    expect(await about()).toMatchObject({ shared: null });
    const listener = (await createSharedServer(host.core, { enabled: true, origin: ORIGIN, port: 0, roomTools: true,
      clients: [{ client_id: 'participant-bridge', redirect_uris: ['http://127.0.0.1:50181/oauth/callback'], token_endpoint_auth_method: 'none' }] }))!;
    try {
      expect((await about()).shared).toEqual({ origin: ORIGIN });
      // The owner opens a room with a goal and invites from the paired browser. The guest joins in theirs.
      const created = await human('room_open', { goal: 'Decide which cache to use', team: [{ product: 'codex', lead: true }, { product: 'cursor' }] });
      expect(created.error).toBeUndefined();
      room = created.result as Room;
      await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } }, session.actor as Actor);
      const invitation = (await human('membership_invite', { roomId: room.id, displayName: 'Guest', role: 'participant' })).result as { code: string };
      const there = { host: new URL(ORIGIN).host, origin: ORIGIN };
      const joined = await listener.app.inject({ method: 'POST', url: '/shared/v1/join', headers: there, payload: { roomId: room.id, code: invitation.code } });
      expect(joined.statusCode).toBe(200);
      const pass = String(joined.headers['set-cookie']).split(';')[0]!, { member: pending, csrf } = joined.json() as { member: HumanMembership; csrf: string };
      await human('membership_confirm', { roomId: room.id, memberId: pending.id, expectedGeneration: pending.generation });
      const ownerId = session.actor.ownerId as string;
      await stage('approval');
      const state = (await listener.app.inject({ method: 'GET', url: '/shared/v1/browser/state', headers: { ...there, cookie: pass } })).json();
      expect(state.room).toMatchObject({ id: room.id, ownerId, conducted: { stage: 'approval', stopped: false, plan: { status: 'proposed', kind: 'answer' } } });
      expect(state).toMatchObject({ generation: pending.generation, actor: { kind: 'human', ownerId: pending.ownerId }, ownerConsents: [] });
      // The browser participant decides nothing.
      const proposed = store().get<Plan>('plan', conductor().planId!)!;
      const send = (name: string, args: ToolArgs) => listener.app.inject({ method: 'POST', url: '/shared/v1/browser/commands', headers: { ...there, cookie: pass, 'x-csrf-token': csrf },
        payload: { name, args: { roomId: room.id, ...args, clientKey: crypto.randomUUID(), expectedGeneration: pending.generation, expectedPolicyVersion: current().policyVersion } } });
      expect((await send('plan_approve', { planId: proposed.id, digest: proposed.digest })).json().error).toMatchObject({ code: 'shared_command' });
      for (const name of ['room_pause', 'room_close']) {
        const refused = await send(name, {});
        expect(refused.statusCode, name).toBe(403);
        expect(refused.json().error, name).toMatchObject({ code: 'shared_command' });
      }
      expect(conductor().stage).toBe('approval');
      expect(current().lifecycle).toBe('active');
      await call('room_close', { roomId: room.id, outcome: 'cancelled' }, session.actor as Actor);
    } finally {
      await listener.close();
    }
    expect(await about()).toMatchObject({ shared: null });
  } finally {
    await local.close();
  }
});
