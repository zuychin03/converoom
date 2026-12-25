import { afterEach, expect, it } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer, issueBridgeCredential, VERSION } from '../apps/daemon/src/server.js';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { run } from '../packages/adapters/src/process.js';
import type { Conductor, Runtime, Seat, ToolArgs } from '../packages/shared/src/contracts.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
// The real runtime behind the real HTTP server, with a paired browser. The agents are stand-ins; the lead submits a one-part answer plan.
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-p3-http-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const dataDir = join(dir, 'data'), donor = join(dir, 'donor'), opened: string[] = [];
  const runtime: Runtime = await createRuntime(dataDir, { tickMs: 10, pickFolder: async () => donor, openFolder: async (path) => { opened.push(path); },
    startSession: async (product) => ({ id: 'fixture-' + product, product, capabilities: [],
      prompt: async (text: string) => {
        if (!(text.split('Assigned host task:\n')[1] ?? '').includes('plan_submit')) return 'Answer from ' + product;
        const seat = store.get<Seat>('seat', /Your seat ID: ([0-9a-f-]+)\./.exec(text)![1]!)!;
        const peer = store.list<Seat>('seat', { roomId: seat.roomId }).find((s) => s.id !== seat.id)!;
        await runtime.core.dispatch({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId }, 'plan_submit', { roomId: seat.roomId, type: 'answer',
          summary: 'Answer the question.', parts: [{ id: 'p1', title: 'Answer', detail: 'Write the answer.', ownerSeatId: peer.id, reviewerSeatId: seat.id }],
          clientKey: crypto.randomUUID() });
        return 'The plan is submitted.';
      }, cancel: async () => {}, close: async () => true }) });
  cleanup.push(() => runtime.stop());
  const store = runtime.core.store;
  const server = await createServer(runtime, { port: 0, pairingCode: 'local-pair-code', controlToken: 'installation-fixture-token' });
  cleanup.push(() => server.close());
  const headers = { host: new URL(server.url).host, origin: server.url };
  const pair = await server.app.inject({ method: 'POST', url: '/api/pair', headers, payload: { code: 'local-pair-code' } });
  const cookie = String(pair.headers['set-cookie']).split(';')[0];
  const session = (await server.app.inject({ method: 'GET', url: '/api/session', headers: { ...headers, cookie } })).json();
  const human = async (name: string, args: ToolArgs = {}) => (await server.app.inject({ method: 'POST', url: '/api/commands',
    headers: { ...headers, cookie, 'x-csrf-token': session.csrf }, payload: { name, args: { ...args, clientKey: crypto.randomUUID() } } })).json();
  const state = async (room?: string) => (await server.app.inject({ method: 'GET', url: '/api/state' + (room ? '?room=' + room : ''), headers: { ...headers, cookie } })).json();
  await mkdir(donor);
  await run('git', ['init', '-b', 'main'], donor);
  await writeFile(join(donor, 'a.txt'), 'a\n');
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  return { dir, dataDir, donor, opened, runtime, store, server, headers, human, state, ownerId: session.actor.ownerId as string };
}

it('gives the paired browser the app details, its own defaults and teams, and the folder check, and none of the commands to an agent', async () => {
  const { dir, dataDir, donor, runtime, store, server, headers, human, state, ownerId } = await fixture();
  const first = await state();
  // A folder with no store from before 0.5.0 has no `earlier` key; tests/p6-store-clean-start.test.ts has the folder that holds one.
  expect(first.about).toEqual({ version: VERSION, dataDir: resolve(dataDir), shared: null });
  expect(first.about).not.toHaveProperty('earlier');
  expect(first).toMatchObject({ preferences: [], teams: [], discovery: null });

  const preference = { id: ownerId, ownerId, maxTurnMs: 1200000, maxRequestMs: 120000, maxReworks: 1, maxDurationMs: null };
  expect(await human('preferences_set', { maxTurnMs: 1200000, maxReworks: 1, maxDurationMs: null })).toEqual({ result: preference, committed: true, retrySafe: false });
  expect((await human('preferences_set', { maxReworks: 9 })).error).toMatchObject({ code: 'invalid_argument' });
  const saved = await human('team_save', { name: 'Core', seats: [{ product: 'codex', lead: true, model: 'gpt-6.2-sol', effort: 'high' }, { product: 'cursor' }] });
  expect(saved.result).toEqual({ id: expect.any(String), ownerId, name: 'Core', createdAt: expect.any(Number),
    seats: [{ product: 'codex', lead: true, model: 'gpt-6.2-sol', effort: 'high' }, { product: 'cursor' }] });
  // Another owner's records in the same store stay out of this browser's state.
  store.put('preference', 'someone', { id: 'someone', ownerId: 'someone', maxTurnMs: 1, maxReworks: 0, maxDurationMs: 1 });
  store.put('team', 'theirs', { id: 'theirs', ownerId: 'someone', name: 'Theirs', seats: [], createdAt: 1 });
  const second = await state();
  expect(second.preferences).toEqual([preference]);
  expect(second.teams).toEqual([saved.result]);
  expect(await human('team_delete', { teamId: saved.result.id })).toMatchObject({ result: { deleted: true } });
  expect((await human('team_delete', { teamId: 'theirs' })).error).toMatchObject({ code: 'team_not_found' });
  expect((await state()).teams).toEqual([]);

  expect(await human('project_check', { path: '' })).toEqual({ result: { state: 'empty' }, committed: false, retrySafe: true });
  expect((await human('project_check', { path: join(dir, 'nowhere') })).result).toEqual({ state: 'missing' });
  expect((await human('project_check', { path: dir })).result).toEqual({ state: 'not_project' });
  expect((await human('project_check', { path: donor })).result).toEqual({ state: 'project' });
  // The reason for a repository that cannot be used reaches the browser whole.
  const secrets = join(dir, 'secrets');
  await mkdir(secrets);
  await run('git', ['init', '-b', 'main'], secrets);
  await writeFile(join(secrets, 'credentials.json'), '{}\n');
  await run('git', ['add', '.'], secrets);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], secrets);
  expect(await human('project_check', { path: secrets })).toStrictEqual({ committed: false, retrySafe: true, result: { state: 'not_project',
    reason: 'Git tracks credentials.json in this project, and a file with that name usually holds sensitive data. Take it out of Git, for example with git rm --cached, then try again' } });
  expect((await human('room_open', { goal: 'Answer the question', projectDir: secrets, team: [{ product: 'codex', lead: true }, { product: 'cursor' }] })).error)
    .toMatchObject({ code: 'sensitive_source', message: expect.stringMatching(/^Git tracks credentials\.json in this project/) });
  expect((await human('folder_pick')).result).toEqual({ path: donor });

  const credential = issueBridgeCredential(runtime, 'codex');
  for (const name of ['plan_wait', 'plan_hold', 'project_check', 'folder_pick', 'room_folder_open', 'preferences_set', 'team_save', 'team_delete']) {
    const refused = await server.app.inject({ method: 'POST', url: '/agent/commands', headers: { host: headers.host, authorization: 'Bearer ' + credential.token },
      payload: { name, args: { clientKey: name } } });
    expect([name, refused.statusCode, refused.json().error.code]).toEqual([name, 400, 'unknown_command']);
  }
}, 60000);

it('holds and turns off a plan\'s timer, opens the room\'s folder and stops the room, all from the paired browser', async () => {
  const { donor, opened, store, human, state } = await fixture();
  await human('preferences_set', { maxTurnMs: 1200000, maxReworks: 1, maxDurationMs: 7200000 });
  const room = (await human('room_open', { goal: 'Answer the question', projectDir: donor, planTimerMs: 60000,
    team: [{ product: 'codex', lead: true }, { product: 'cursor' }] })).result;
  expect(room).toMatchObject({ flow: 2, projectDir: await realpath(donor), policy: { maxTurnMs: 1200000, maxReworks: 1, maxDurationMs: 7200000 } });
  await human('policy_update', { roomId: room.id, policy: { cooldownMs: 1 } });
  await expect.poll(() => store.get<Conductor>('conductor', room.id)?.stage, { timeout: 30000 }).toBe('approval');

  const [plan] = (await state(room.id)).plans;
  expect(plan).toMatchObject({ status: 'proposed', kind: 'answer', autoApproveAt: expect.any(Number) });
  const decide = { roomId: room.id, planId: plan.id, digest: plan.digest };
  expect((await human('plan_hold', { ...decide, digest: 'other', hold: true })).error).toMatchObject({ code: 'plan_changed' });
  const held = await human('plan_hold', { ...decide, hold: true });
  expect(held).toEqual({ result: { ...plan, heldAt: expect.any(Number) }, committed: true, retrySafe: false });
  expect((await state(room.id)).plans).toEqual([held.result]);
  const kept = await human('plan_wait', decide);
  const { autoApproveAt: _timer, ...waits } = plan;
  expect(kept).toEqual({ result: waits, committed: true, retrySafe: false });
  expect((await state(room.id)).plans).toEqual([waits]);
  expect((await state(room.id)).events.filter((e: { type: string }) => e.type.startsWith('plan.')).map((e: { type: string }) => e.type))
    .toEqual(['plan.proposed', 'plan.timer', 'plan.waiting']);

  expect((await human('room_folder_open', { roomId: room.id })).result).toEqual({ opened: true });
  expect(opened).toEqual([await realpath(donor)]);

  // A result's checks reach the browser whole.
  const result = { id: 'fixture-result', roomId: room.id, planId: plan.id, kind: 'build', turnId: 'fixture-turn', createdAt: 1, unresolved: [], tested: true,
    branch: 'converoom/fixture', checks: [{ command: 'npm test', status: 'passed', durationMs: 1200 }, { command: 'npm run lint', status: 'failed' }] };
  store.put('result', result.id, result);
  expect((await state(room.id)).results).toEqual([result]);

  expect((await human('room_close', { roomId: room.id, outcome: 'cancelled', reason: 'Stop and close' })).result).toMatchObject({ lifecycle: 'cancelled' });
  expect((await human('plan_approve', decide)).error).toMatchObject({ code: 'stage' });
  expect((await human('room_folder_open', { roomId: room.id })).result).toEqual({ opened: true });
}, 60000);
