import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity } from '../apps/daemon/src/server.js';
import { hash } from '../apps/daemon/src/bridges.js';
import { SharedOAuth } from '../packages/mcp/src/shared-auth.js';
import type { Actor, Conductor, HumanMembership, Plan, Room, Seat, ToolArgs, Turn } from '../packages/shared/src/contracts.js';
import { sha } from './p6-store-fixture.js';

export const member: Actor = { kind: 'human', ownerId: 'owner-b', principalId: 'human-b' };
export const origin = 'https://room.example.ts.net';
export const client: OAuthClientInformationFull = { client_id: 'participant-bridge', client_name: 'Converoom participant bridge',
  redirect_uris: ['http://127.0.0.1:50181/oauth/callback'], token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };

// Every file of a folder with its digest, so a folder can be compared before and after.
export async function tree(dir: string): Promise<Record<string, string>> {
  if (!existsSync(dir)) return {};
  const files = (await readdir(dir, { withFileTypes: true, recursive: true })).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)).sort();
  return Object.fromEntries(await Promise.all(files.map(async (file) => [relative(dir, file).replaceAll('\\', '/'), await sha(file)] as const)));
}

// A data folder in use: a finished room, one its agents were still building in, one whose plan waits on a timer that has run out, one
// shared with another person, the local side of someone else's room, and the credentials and approvals a restore must leave behind.
export async function installationInUse(dataDir: string) {
  const runtime = await createRuntime(dataDir, { noScheduler: true }), server = await createServer(runtime, { port: 0, controlToken: 'control' });
  const store = runtime.core.store, owner = humanIdentity(runtime);
  const as = <T = ToolArgs>(name: string, args: ToolArgs = {}, actor = owner) => runtime.core.dispatch(actor, name, args) as Promise<T>;
  const local = async <T>(path: string, body: unknown) => (await fetch(server.url + path, { method: 'POST', body: JSON.stringify(body),
    headers: { authorization: 'Bearer control', 'content-type': 'application/json' } })).json() as Promise<T>;
  const conductor = (id: string) => store.get<Conductor>('conductor', id)!;
  const open = async (goal: string) => {
    const room = await as<Room>('room_open', { goal, resultType: 'answer', team: [{ product: 'codex', lead: true }, { product: 'claude' }] });
    const seats = store.list<Seat>('seat', { roomId: room.id });
    return { id: room.id, lead: seats.find((s) => s.product === 'codex')!, other: seats.find((s) => s.product === 'claude')! };
  };
  const plan = (roomId: string, seat: Seat, extra: Partial<Plan>): Plan => ({ id: 'plan-' + roomId, roomId, version: 1, status: 'approved', digest: 'fixture', kind: 'answer',
    summary: 'One part each', parts: [{ id: 'p1', title: 'Part', detail: 'Write it', ownerSeatId: seat.id, paths: [], dependsOn: [] }], checks: [],
    createdBySeatId: seat.id, createdAt: Date.now(), ...extra });
  const turn = (roomId: string, seat: Seat, status: Turn['status'], extra: Partial<Turn> = {}): Turn => ({ id: `turn-${status}-${roomId}`, roomId, seatId: seat.id, prompt: 'Do the part',
    requestedBy: owner.principalId, status, createdAt: Date.now(), policyVersion: 1, ...extra });

  const done = await open('Which cache should we use?');
  await as('room_post', { roomId: done.id, text: 'Prefer the one we already run' });
  store.put('turn', 'turn-completed-' + done.id, turn(done.id, done.lead, 'completed', { completedAt: Date.now(), usage: { input: 10, output: 5 } }));
  store.put('plan', 'plan-' + done.id, plan(done.id, done.lead, {}));
  store.put('result', 'result-' + done.id, { id: 'result-' + done.id, roomId: done.id, planId: 'plan-' + done.id, kind: 'answer', turnId: 'turn-completed-' + done.id,
    createdAt: Date.now(), unresolved: [], tested: false });
  store.put('conductor', done.id, { ...conductor(done.id), stage: 'done', turnIds: [], planId: 'plan-' + done.id, parts: { p1: { status: 'accepted', reworks: 0 } } });

  const going = await open('Rework the importer');
  const artefact = (name: string) => join(dataDir, 'artefacts', name);
  await mkdir(join(dataDir, 'artefacts'), { recursive: true });
  for (const name of ['foundation-repo-1.json', 'base-attempt-1.json', 'manifest-1.json', 'brief-export-1.md']) await writeFile(artefact(name), 'content of ' + name);
  store.put('repo', 'repo-1', { id: 'repo-1', name: 'importer', path: join(dataDir, '..', 'workspaces', 'importer'), ownerId: owner.ownerId, head: 'a', foundation: 'f',
    foundationPath: artefact('foundation-repo-1.json'), originalDigest: 'd' });
  store.put('profile', 'profile-1', { id: 'profile-1', name: 'Checks', ownerId: owner.ownerId, commands: [], scopePaths: ['src'], generatedPaths: [], digest: 'x', expiresAt: Date.now() + 86400000 });
  for (const [id, status] of [['attempt-1', 'running'], ['attempt-2', 'submitted'], ['attempt-3', 'quarantined'], ['attempt-4', 'completed']] as const)
    store.put('attempt', id, { id, roomId: going.id, taskId: 'v1-p1', repoId: 'repo-1', seatId: going.lead.id, status, path: join(dataDir, 'workspaces', id),
      basePath: artefact('base-attempt-1.json'), resourceId: id, leaseExpiresAt: Date.now() + 3600000 });
  store.put('resource', 'attempt-1', { id: 'attempt-1', roomId: going.id, status: 'active' });
  store.put('manifest', 'manifest-1', { id: 'manifest-1', roomId: going.id, taskId: 'v1-p1', attemptId: 'attempt-2', repoId: 'repo-1', dataPath: artefact('manifest-1.json') });
  store.put('candidate', 'candidate-1', { id: 'candidate-1', roomId: going.id, repoId: 'repo-1', status: 'accepted', path: join(dataDir, 'workspaces', 'candidate-candidate-1'),
    exports: [{ branch: 'converoom/one', briefPath: artefact('brief-export-1.md') }] });
  store.put('verification', 'verification-1', { id: 'verification-1', roomId: going.id, status: 'passing', workspace: join(dataDir, 'workspaces', 'verify-verification-1') });
  const running = turn(going.id, going.lead, 'running', { startedAt: Date.now(), boot: { pid: process.pid, id: 'other', at: 1 } });
  store.put('turn', running.id, running);
  const asked = await as<{ requestId?: string; id?: string }>('permission_request', { roomId: going.id, action: 'vendor_tool', summary: 'Native tool needs approval', scope: { product: 'codex', turnId: running.id } }, {
    kind: 'agent', principalId: going.lead.principalId, ownerId: owner.ownerId, seatId: going.lead.id });
  store.put('turn', running.id, { ...running, permissionRequestId: String(asked.requestId ?? asked.id) });
  store.put('turn', 'turn-queued-' + going.id, turn(going.id, going.other, 'queued'));
  store.put('seat', going.lead.id, { ...going.lead, status: 'busy' });
  store.put('plan', 'plan-' + going.id, plan(going.id, going.lead, { kind: 'build' }));
  store.put('conductor', going.id, { ...conductor(going.id), stage: 'work', turnIds: [], planId: 'plan-' + going.id, parts: { p1: { status: 'working', reworks: 0, attemptId: 'attempt-1' } } });

  const waiting = await open('Pick the colours');
  store.put('plan', 'plan-' + waiting.id, plan(waiting.id, waiting.lead, { status: 'proposed', autoApproveAt: Date.now() - 60000 }));
  store.put('conductor', waiting.id, { ...conductor(waiting.id), stage: 'approval', turnIds: [], planId: 'plan-' + waiting.id });
  store.put('room', waiting.id, { ...store.get<Room>('room', waiting.id)!, phase: 'owner_review', planTimerMs: 60000 });

  // Shared, finished, and with everything the other person was given still in force.
  const shared = await open('Agree the contract');
  const invitation = await as<{ code: string }>('membership_invite', { roomId: shared.id, displayName: 'Bea', role: 'participant', clientKey: 'bea' });
  const joined = await as<HumanMembership>('membership_redeem', { roomId: shared.id, code: invitation.code }, member);
  await as('membership_confirm', { roomId: shared.id, memberId: joined.id, expectedGeneration: joined.generation });
  const guest = await as<Seat>('seat_add', { roomId: shared.id, product: 'opencode', name: 'Bea agent', role: 'member' }, member);
  await as('owner_consent_update', { roomId: shared.id, seatId: guest.id, allowedSenderOwnerIds: [owner.ownerId], maxTurns: 5, maxTurnMs: 60000 }, member);
  const unused = await as<{ code: string }>('membership_invite', { roomId: shared.id, displayName: 'Cal', role: 'observer', clientKey: 'cal' });
  store.put('conductor', shared.id, { ...conductor(shared.id), stage: 'done', turnIds: [] });
  const auth = new SharedOAuth(runtime.core, origin, [client]), verifier = 'v'.repeat(64);
  const request = auth.begin(client.client_id, { state: 's'.repeat(32), scopes: ['room:' + shared.id], codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    redirectUri: client.redirect_uris[0]!, resource: new URL(origin + '/mcp') });
  const tokens = await auth.exchangeAuthorizationCode(client, new URL(auth.approve(request.id, member)).searchParams.get('code')!, verifier, client.redirect_uris[0]!, new URL(origin + '/mcp'));

  const mirrored = await as<Room>('room_create', { title: 'My remote agent', objective: 'Locally approved remote discussion only' });
  store.put('room', mirrored.id, { ...store.get<Room>('room', mirrored.id)!, remoteConnectionId: 'connection-1' });
  store.put('remote_connection', 'connection-1', { id: 'connection-1', localRoomId: mirrored.id, localOwnerId: owner.ownerId, status: 'disconnected', standing: true });
  store.put('remote_proposal', 'proposal-1', { id: 'proposal-1', connectionId: 'connection-1', status: 'pending' });

  type Issued = { token: string; principalId: string };
  const codex = await local<Issued>('/local/credentials', { product: 'codex' }), cursor = await local<Issued>('/local/credentials', { product: 'cursor' });
  await local('/local/revoke', { principalId: cursor.principalId });
  store.put('bridge', hash('turn-token'), { kind: 'agent', principalId: going.lead.principalId, ownerId: owner.ownerId, product: 'claude', scope: { roomId: going.id, seatId: going.lead.id, turnId: 'turn-1' } });
  await as('push_bridge_enable', { bridge: 'claude' });
  await as('export_author_update', { name: 'The Owner', email: 'owner@example.com' });
  await as('preferences_set', { maxReworks: 1 });
  await as('team_save', { name: 'Usual team', seats: [{ product: 'codex', lead: true }, { product: 'claude' }] });
  store.put('tool_rule', done.id + ':mcp__docs__search', { id: done.id + ':mcp__docs__search', roomId: done.id, tool: 'mcp__docs__search' });
  store.put('approved_checks', 'folder-1', { id: 'folder-1', checks: ['npm test'] });
  store.put('grant', 'grant-1', { id: 'grant-1', requestId: 'request-1', roomId: going.id });
  store.put('command', 'command-1', { status: 'working', startedAt: 1 });
  store.put('cleanup', 'attempt-3', { name: 'attempt-3' });
  store.put('exported', going.id, { at: Date.now() });
  store.put('context_request', 'context-1', { id: 'context-1', ownerId: owner.ownerId, status: 'pending', expiresAt: Date.now() + 3600000 });
  store.put('context_content', 'request:context-1', { id: 'request:context-1', content: 'Private until approved' });
  store.put('context_content', 'context:context-0', { id: 'context:context-0', content: 'Approved earlier' });
  store.put('round_robin', 'robin-1', { id: 'robin-1', roomId: going.id, status: 'running' });
  await as('room_post', { roomId: done.id, text: 'Once', clientKey: 'once' });

  const exported = async (roomId: string) => (await as<{ digest: string }>('room_export', { roomId })).digest;
  let stopped = false;
  return { runtime, server, store, owner, as, exported, done, going, waiting, shared, mirrored: mirrored.id, guest, joined, unused, tokens, codex, cursor,
    artefact, stop: async () => { if (!stopped) { stopped = true; await server.close(); await runtime.stop(); } } };
}
export const readJson = async <T = ToolArgs>(file: string) => JSON.parse(await readFile(file, 'utf8')) as T;
