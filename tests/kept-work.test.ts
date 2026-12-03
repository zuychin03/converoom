import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import { exportTranscript, type RoomExport } from '../packages/core/src/transcript.js';
import { ConveroomError, type Actor, type Event, type Runtime, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let root: string, donor: string, runtime: Runtime, room: ToolArgs, seat: ToolArgs;
// What the fixture agent does in a turn, how its turn ends, and whether its process stop is confirmed.
let work: (cwd: string) => Promise<void>, fail: boolean, stops: boolean, release: () => void;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) =>
  runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
const store = () => runtime.core.store;
const attemptOf = (id: unknown) => store().get<ToolArgs>('attempt', String(id))!;
const turnOf = (id: unknown) => store().get<Turn & { failure?: string; repair?: string }>('turn', String(id))!;
const checkpointsOf = (id: unknown) => store().list<ToolArgs>('checkpoint', { roomId: String(room.id) })
  .filter((c) => c.attemptId === id).sort((a, b) => Number(a.seq) - Number(b.seq));
const events = (type: string) => store().events(String(room.id), 0, 1000).filter((e: Event) => e.type === type);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// A turn that writes a file and then keeps working until the test lets it go.
const hang = (text: string) => {
  const gate = new Promise<void>((resolve) => { release = resolve; });
  work = async (cwd) => { await writeFile(join(cwd, 'README.md'), text); await gate; };
};

beforeEach(async () => {
  work = async () => {}; fail = false; stops = true; release = () => {};
  root = await mkdtemp(join(tmpdir(), 'converoom-kept-work-'));
  donor = join(root, 'donor');
  await mkdir(donor);
  await run('git', ['init'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  await writeFile(join(donor, 'README.md'), 'Foundation\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  runtime = await createRuntime(join(root, 'data'), { tickMs: 10,
    startSession: async (product, cwd) => ({ id: 'fixture', product, capabilities: [],
      prompt: async () => {
        await work(cwd);
        if (fail) throw new ConveroomError('vendor_turn_failed', 'Usage limit reached');
        return 'Done';
      }, cancel: async () => release(), close: async () => stops }) });
});
afterEach(async () => {
  release();
  await runtime?.stop();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
async function claim(maxTurnMs = 60000) {
  room = await call('room_create', { title: 'Kept work', objective: 'Keep what a stopped turn changed', workflow: 'coding' });
  seat = await call('seat_add', { roomId: room.id, name: 'Worker', product: 'codex', mode: 'managed' });
  await call('seat_consent', { roomId: room.id, seatId: seat.id, consent: true });
  await call('policy_update', { roomId: room.id, policy: { cooldownMs: 1, maxTurnMs } });
  const repo = await call('repo_register', { path: donor });
  const profile = await call('profile_register', { name: 'Checks', scopePaths: ['README.md'], generatedPaths: [],
    commands: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }] });
  await call('task_plan', { roomId: room.id, repoId: repo.id, tasks: [{ id: 'change', title: 'Change', acceptance: 'Reviewed',
    scopePaths: ['README.md'], dependsOn: [], profileId: profile.id }] });
  return call('task_claim', { roomId: room.id, taskId: 'change', seatId: seat.id });
}
async function request(attempt: ToolArgs) {
  const t = await call<Turn>('turn_request', { roomId: room.id, seatId: seat.id, attemptId: attempt.id, prompt: 'Next step' });
  await call('permission_grant', { requestId: t.permissionRequestId });
  return t;
}
async function ended(attempt: ToolArgs, status: string) {
  const t = await request(attempt);
  await expect.poll(() => turnOf(t.id).status).toBe(status);
  return t;
}

it('keeps the work of a coding turn stopped at its limit, and the same seat continues from it', async () => {
  const attempt = await claim(400);
  hang('Half done\n');
  const stopped = await ended(attempt, 'uncertain');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');
  expect(turnOf(stopped.id)).toMatchObject({ failure: 'turn_timeout', error: 'Turn wall-time exceeded',
    repair: 'Its work so far is kept in the clone as checkpoint 1. Continue coding, submit it or hand it over. ' +
      'Raise the turn limit under Change limits first if it needs longer.' });
  const [kept] = checkpointsOf(attempt.id);
  expect(kept).toMatchObject({ seq: 1, status: 'kept', turnIds: [stopped.id], changed: { added: 0, modified: 1, deleted: 0 } });
  expect(attemptOf(attempt.id)).toMatchObject({ checkpointSeq: 1, treeDigest: kept.treeDigest });
  expect(attemptOf(attempt.id).leaseExpiresAt).toBeGreaterThan(Date.now() + 60000);
  expect(store().get<ToolArgs>('resource', String(attempt.id))?.status).toBe('active');
  expect(events('checkpoint.recorded').map((e) => e.data)).toMatchObject([{ attemptId: attempt.id, turnId: stopped.id, checkpoint: 1 }]);

  await call('policy_update', { roomId: room.id, policy: { maxTurnMs: 60000 } });
  work = async (cwd) => writeFile(join(cwd, 'README.md'), await readFile(join(cwd, 'README.md'), 'utf8') + 'Finished\n');
  await ended(attempt, 'completed');
  await expect.poll(() => attemptOf(attempt.id).checkpointSeq).toBe(2);
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');
  expect(await readFile(join(String(attempt.path), 'README.md'), 'utf8')).toBe('Half done\nFinished\n');
  expect(await call('task_submit', { roomId: room.id, attemptId: attempt.id })).toMatchObject({ implementerSeatId: seat.id });
});

it('keeps the work of a coding turn that failed or was cancelled, and locks the attempt only when the stop is not confirmed', async () => {
  const attempt = await claim();
  fail = true;
  work = async (cwd) => writeFile(join(cwd, 'README.md'), 'Before the failure\n');
  const failed = await ended(attempt, 'failed');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');
  expect(turnOf(failed.id).repair).toBe('Its work so far is kept in the clone as checkpoint 1. Continue coding, submit it or hand it over.');
  expect(checkpointsOf(attempt.id).map((c) => [c.seq, c.status])).toEqual([[1, 'kept']]);

  fail = false;
  hang('Before the cancel\n');
  const live = await request(attempt);
  await expect.poll(() => attemptOf(attempt.id).status).toBe('running');
  await call('turn_cancel', { roomId: room.id, turnId: live.id });
  await expect.poll(() => turnOf(live.id).status).toBe('cancelled');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');
  expect(checkpointsOf(attempt.id).map((c) => [c.seq, c.status, c.turnIds])).toEqual([[1, 'kept', [failed.id]], [2, 'kept', [live.id]]]);

  // A turn that changes nothing adds no checkpoint, and the attempt stays open at the last one.
  fail = true; work = async () => {};
  await ended(attempt, 'failed');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');
  expect(attemptOf(attempt.id).checkpointSeq).toBe(2);

  stops = false;
  work = async (cwd) => writeFile(join(cwd, 'README.md'), 'Stop not confirmed\n');
  await ended(attempt, 'uncertain');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('quarantined');
  expect(checkpointsOf(attempt.id)).toHaveLength(2);
});

it('gives a running turn more time when the room limit is raised, and no less when it is lowered', async () => {
  const attempt = await claim(800);
  hang('Raised\n');
  const raised = await request(attempt);
  await expect.poll(() => attemptOf(attempt.id).status).toBe('running');
  const first = Number(attemptOf(attempt.id).wallDeadline);
  await call('policy_update', { roomId: room.id, policy: { maxTurnMs: 20000 } });
  await expect.poll(() => Number(attemptOf(attempt.id).wallDeadline)).toBeGreaterThan(first + 15000);
  await pause(first + 400 - Date.now());
  expect(turnOf(raised.id).status).toBe('running');
  release();
  await expect.poll(() => turnOf(raised.id).status).toBe('completed');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');

  hang('Lowered\n');
  const lowered = await request(attempt);
  await expect.poll(() => attemptOf(attempt.id).status).toBe('running');
  await call('policy_update', { roomId: room.id, policy: { maxTurnMs: 200 } });
  await pause(700);
  expect(turnOf(lowered.id).status).toBe('running');
  release();
  await expect.poll(() => turnOf(lowered.id).status).toBe('completed');

  // The lowered limit holds for the next turn.
  await expect.poll(() => attemptOf(attempt.id).status).toBe('completed');
  hang('Next\n');
  const next = await ended(attempt, 'uncertain');
  expect(turnOf(next.id).failure).toBe('turn_timeout');
});

it('lets the owner reopen a locked attempt from the files in its clone, once its worker has stopped', async () => {
  const attempt = await claim();
  const keep = (args: ToolArgs = {}, actor = owner) => call('attempt_keep',
    { roomId: room.id, attemptId: attempt.id, confirm: true, reason: 'Stopped by an earlier build; the clone was inspected', ...args }, actor);
  await expect(keep()).rejects.toMatchObject({ code: 'keep_refused' });

  stops = false;
  work = async (cwd) => writeFile(join(cwd, 'README.md'), 'Left in the clone\n');
  const stopped = await ended(attempt, 'uncertain');
  await expect.poll(() => attemptOf(attempt.id).status).toBe('quarantined');
  await expect(keep()).rejects.toMatchObject({ code: 'active_worker' });

  // An earlier build recorded the stop and still left the attempt locked.
  store().put('attempt', String(attempt.id), { ...attemptOf(attempt.id), processStoppedAt: Date.now() });
  await expect(keep({ confirm: false })).rejects.toMatchObject({ code: 'keep_refused' });
  const agent: Actor = { kind: 'agent', principalId: String(seat.principalId), ownerId: 'owner' };
  await expect(keep({}, agent)).rejects.toBeInstanceOf(ConveroomError);
  expect(attemptOf(attempt.id).status).toBe('quarantined');

  const kept = await keep();
  expect(kept).toMatchObject({ status: 'completed', checkpointSeq: 1 });
  expect(checkpointsOf(attempt.id)).toMatchObject([{ seq: 1, status: 'kept', turnIds: [stopped.id] }]);
  expect(store().get<ToolArgs>('resource', String(attempt.id))?.status).toBe('active');
  expect(events('attempt.kept')).toMatchObject([{ actorId: 'owner', data: { attemptId: attempt.id, taskId: 'change', checkpoint: 1,
    reason: 'Stopped by an earlier build; the clone was inspected', actionDigest: expect.any(String) } }]);
  await expect(keep()).rejects.toMatchObject({ code: 'keep_refused' });
  expect(exportTranscript(await call<RoomExport>('room_export', { roomId: room.id })))
    .toContain('reopened by the owner; its work is kept as checkpoint 1');

  stops = true;
  work = async (cwd) => writeFile(join(cwd, 'README.md'), await readFile(join(cwd, 'README.md'), 'utf8') + 'Continued\n');
  await ended(attempt, 'completed');
  await expect.poll(() => attemptOf(attempt.id).checkpointSeq).toBe(2);
  expect(await readFile(join(String(attempt.path), 'README.md'), 'utf8')).toBe('Left in the clone\nContinued\n');
});
