import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer as createHttpServer, request as proxyRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTlsServer, Agent, request as tlsRequest } from 'node:https';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, issueBridgeCredential } from '../apps/daemon/src/server.js';
import { createSharedServer } from '../apps/daemon/src/shared-server.js';
import { ENDED_ROOMS, type Actor, type Conductor, type Room, type Seat, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';
import { run } from '../packages/adapters/src/process.js';
import { approveChecks } from '../packages/core/src/conductor.js';
import type { Attempt } from '../packages/workspace/src/index.js';
// The real path: a CI runner spells its temp folder with an 8.3 short name, and Converoom stores a project folder by its real path.
const dir = await realpath(await mkdtemp(join(tmpdir(), 'converoom-browser-')));
// A UI built elsewhere can be served, so the flows can run without replacing the build a running Converoom serves.
const uiDir = process.env.CONVEROOM_E2E_UI_DIR ?? join(process.cwd(), 'dist', 'ui');
// A Git project and a plain folder for the new-room form. The folder chooser and the file manager are stood in for, so a
// flow never opens a window on the machine that runs it.
async function project(files: Record<string, string>) {
  const path = join(dir, 'project-' + crypto.randomUUID());
  // R42: a Git step that fails or times out stops here with its output, not later as a project with no commit.
  const git = async (...args: string[]) => {
    const done = await run('git', args, path);
    if (done.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed in ${path}${done.timedOut ? ' (timed out)' : ''}: ${done.output.trim()}`);
  };
  await mkdir(path);
  await git('init');
  await git('config', 'core.autocrlf', 'false');
  for (const [file, text] of Object.entries(files)) await writeFile(join(path, file), text);
  await git('add', '.');
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
  return path;
}
const picked = await project({ 'README.md': 'Picked project\n' }), plain = join(dir, 'plain-folder'), openedFolders: string[] = [];
// A Git project the engine refuses for another rule: it tracks a file that usually holds secrets.
const secret = await project({ 'README.md': 'Project with a tracked secret\n', '.env': 'TOKEN=fixture\n' });
await mkdir(plain);
// Outside the data folder, as another drive is, for a backup made there.
const elsewhere = dir + '-elsewhere';
await mkdir(elsewhere);
const runtime = await createRuntime(dir, { noScheduler: true, pickFolder: async () => picked, openFolder: async (path) => { openedFolders.push(path); } });
let terminalCode = '';
const server = await createServer(runtime, {
  port: 43317,
  pairingCode: 'browser-fixture-pair',
  controlToken: 'browser-fixture-control',
  onPairingCode: (code) => { terminalCode = code; },
  uiDir,
});
const origin = 'https://room.example.ts.net:43319';
const shared = await createSharedServer(runtime.core, { enabled: true, origin, roomTools: true, uiDir,
  clients: [{ client_id: 'participant-bridge', redirect_uris: ['http://127.0.0.1:50181/oauth/callback'], token_endpoint_auth_method: 'none' }] });
const cert = await readFile(new URL('./fixtures/shared-tls-cert.pem', import.meta.url));
const agent = new Agent({ ca: cert, lookup: (_hostname, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]) });
const tlsFetch = async (input: string | URL | Request, options: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
  const url = input instanceof Request ? new URL(input.url) : new URL(input);
  const request = tlsRequest(url, { agent, method: options.method ?? 'GET', headers: Object.fromEntries(new Headers(options.headers)) }, (response) => {
    const chunks: Buffer[] = []; response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', () => resolve(new Response(response.statusCode === 204 ? null : Buffer.concat(chunks), { status: response.statusCode, headers: response.headers as Record<string, string> })));
  });
  request.on('error', reject); request.setTimeout(10000, () => request.destroy(new Error('Fixture TLS timeout')));
  if (options.body) request.write(options.body instanceof URLSearchParams ? options.body.toString() : String(options.body)); request.end();
});
const proxy = createTlsServer({ cert, key: await readFile(new URL('./fixtures/shared-tls-key.pem', import.meta.url)) }, (request, response) => {
  const upstream = proxyRequest({ hostname: '127.0.0.1', port: new URL(shared!.url).port, path: request.url, method: request.method,
    headers: { ...request.headers, 'x-forwarded-host': request.headers.host, 'x-forwarded-proto': 'https' } }, (reply) => { response.writeHead(reply.statusCode!, reply.headers); reply.pipe(response); });
  upstream.on('error', () => response.destroy()); response.once('close', () => upstream.destroy()); request.pipe(upstream);
});
await new Promise<void>((resolve, reject) => { proxy.once('error', reject); proxy.listen(43319, '127.0.0.1', resolve); });
let nativeStarts = 0, participantCode = '';
const participant = await createRuntime(join(dir, 'participant'), { remoteFetch: tlsFetch,
  startSession: async (product) => { nativeStarts++; return { id: 'browser-native-fixture', product, capabilities: ['prompt', 'cancel'],
    prompt: async () => 'Public browser fixture answer', cancel: async () => {}, close: async () => true }; } });
const participantServer = await createServer(participant, { port: 43320, pairingCode: 'participant-fixture-pair', controlToken: 'participant-fixture-control',
  onPairingCode: (code) => { participantCode = code; }, uiDir });
async function body(request: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown : {};
}
async function control(request: IncomingMessage, response: ServerResponse) {
  const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (requestUrl.pathname === '/native-count') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ nativeStarts })); return; }
  // V2: the new interface starts clean. Every room is closed, earlier conducted rooms leave its list, and the owner's
  // saved limits, teams and discovery go.
  if (request.method === 'POST' && requestUrl.pathname === '/fresh') {
    const owner = humanIdentity(runtime), store = runtime.core.store;
    for (const room of store.list<Room>('room')) {
      if (!ENDED_ROOMS.includes(room.lifecycle)) await runtime.core.dispatch(owner, 'room_close', { roomId: room.id });
      const { flow: _flow, ...rest } = store.get<Room>('room', room.id)!;
      if (room.flow === 2) store.put('room', room.id, rest);
    }
    store.remove('preference', owner.ownerId);
    store.remove('setting', 'export_author');
    store.remove('setting', 'last_backup');
    await rm(join(dir, 'backups'), { recursive: true, force: true });
    for (const team of store.list<{ id: string }>('team')) store.remove('team', team.id);
    for (const kind of ['remote_connection', 'remote_proposal', 'context_request']) for (const row of store.list<{ id: string }>(kind)) store.remove(kind, row.id);
    await rm(join(dir, 'discovery.json'), { force: true });
    openedFolders.length = 0;
    response.writeHead(204).end();
    return;
  }
  // A room closed as a restore closes one that was still going: by the runtime, with the reason in the event.
  if (request.method === 'POST' && requestUrl.pathname === '/close') {
    const { roomId, reason } = await body(request) as { roomId: string; reason?: string };
    await runtime.core.dispatch(humanIdentity(runtime), 'room_close', { roomId, outcome: 'cancelled', ...(reason ? { reason } : {}) });
    response.writeHead(204).end();
    return;
  }
  if (requestUrl.pathname === '/folders') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ project: picked, plain, secret, elsewhere, opened: openedFolders }));
    return;
  }
  // A discovery with agents that can be picked and agents that cannot, each for its own reason.
  if (request.method === 'POST' && requestUrl.pathname === '/agents') {
    const needs = requestUrl.searchParams.get('needs');
    const harness = (product: string, ready: string, extra: ToolArgs = {}, status = product === needs ? 'needs_login' : ready) => ({ product, status,
      installed: status !== 'not_installed', registered: status === 'ready_managed',
      signIn: status === 'ready_managed' ? 'signed_in' : 'not_checked', detail: 'Fixture.', ...(status === 'not_installed' ? {} : { version: '1.0.' + product.length }), ...extra });
    await writeFile(join(dir, 'discovery.json'), JSON.stringify({ at: Date.now(), harnesses: [
      harness('claude', 'ready_managed', { models: ['opus', 'sonnet'] }), harness('codex', 'ready_managed', { models: ['gpt-fixture', 'gpt-mini'] }),
      harness('opencode', 'ready_managed'), harness('antigravity', 'ready_managed'), harness('cursor', 'needs_login'), harness('grok', 'not_installed')] }));
    response.writeHead(204).end();
    return;
  }
  // P5: this computer's connections to rooms in other people's Converoom, written as the participant client leaves them. One
  // joins from its own chat, one is started by Converoom and has a turn asked of it and an accepted turn waiting to run, one
  // stopped part way, one was never approved and one was removed.
  if (request.method === 'POST' && requestUrl.pathname === '/connections') {
    const owner = humanIdentity(runtime), store = runtime.core.store;
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    // The engine takes a connection ID only in the shape it gives one.
    const chat = 'a1b2c3d4-0000-4000-8000-000000000001', managed = 'b2c3d4e5-0000-4000-8000-000000000002';
    // The local copy is marked with its connection, as the participant client marks it. Only there is the owner asked before a turn of his own agent starts.
    const copy = await call('room_create', { title: 'Local copy of a shared room', objective: 'Take part in a shared discussion' });
    store.put('room', String(copy.id), { ...store.get<Room>('room', String(copy.id))!, remoteConnectionId: managed });
    const seat = await call('seat_add', { roomId: copy.id, name: 'My Claude Code', product: 'claude', mode: 'managed' });
    await call('seat_consent', { roomId: copy.id, seatId: seat.id, consent: true });
    await call('turn_request', { roomId: copy.id, seatId: seat.id, prompt: 'Compare the two cache designs in public' });
    const connection = (id: string, product: string, status: string, extra: ToolArgs = {}) => store.put('remote_connection', id, { id,
      origin: 'https://room.example.ts.net:43319', remoteRoomId: 'room-' + id.slice(0, 8), localOwnerId: owner.ownerId, remoteOwnerId: 'remote-owner', generation: 1, status,
      clientId: 'participant-bridge', product, mode: 'polling', credentialRef: id + '.json', maxTurns: 3, maxTurnMs: 60000, cursor: 0, updatedAt: Date.now(), ...extra });
    connection(chat, 'codex', 'connected');
    connection(managed, 'claude', 'connected', { mode: 'managed', maxTurns: 5, maxTurnMs: 120000, localRoomId: copy.id, localSeatId: seat.id });
    connection('c3d4e5f6-0000-4000-8000-000000000003', 'opencode', 'uncertain');
    connection('d4e5f6a7-0000-4000-8000-000000000004', 'cursor', 'authorizing');
    connection('e5f6a7b8-0000-4000-8000-000000000005', 'kiro', 'revoked');
    store.put('remote_proposal', 'proposal-1', { id: 'proposal-1', connectionId: managed, remoteTurnId: 'remote-turn-1', remoteSeatId: 'remote-seat-1',
      senderOwnerId: 'remote-owner', generation: 1, policyVersion: 1, prompt: 'Review the cache plan and say what you would change', publicContext: 'The room compares two caches.',
      maxTurnMs: 60000, deadline: Date.now() + 300000, digest: 'd'.repeat(64), status: 'pending', ownerConsentDigest: 'c'.repeat(64), authorityDigest: 'a'.repeat(64),
      createdAt: Date.now() });
    response.writeHead(200, { 'content-type': 'application/json' });
    // The owner's agent in the chat connection asks to share an excerpt with that room. It waits here for its own owner first.
    await runtime.core.dispatch({ kind: 'agent', principalId: issueBridgeCredential(runtime, 'codex').principalId, ownerId: owner.ownerId }, 'remote_polling_dispatch',
      { connectionId: chat, name: 'session_context_import', args: { title: 'Notes for the shared room', summary: 'What my chat decided about the cache', product: 'codex',
        excerpt: 'User: compare the caches\nAgent: write-through is simpler.' } });
    response.end(JSON.stringify({ roomId: copy.id, chat, managed }));
    return;
  }
  // A request for a connected tool, as the agent of that turn makes it with its next call. With `start` the turn begins here: this runtime runs none.
  if (request.method === 'POST' && requestUrl.pathname === '/tool-ask') {
    const { roomId, turnId, start } = await body(request) as { roomId: string; turnId: string; start?: boolean }, store = runtime.core.store;
    const turn = store.get<Turn>('turn', turnId)!, seat = store.get<Seat>('seat', turn.seatId)!;
    if (start) store.put('turn', turnId, { ...turn, status: 'running', startedAt: Date.now(), sessionId: 'browser-native-fixture' });
    const asked = await runtime.core.dispatch({ kind: 'agent', principalId: seat.principalId, ownerId: seat.ownerId }, 'permission_request', { roomId, action: 'vendor_tool',
      summary: `Native ${seat.product} tool needs approval`, clientKey: crypto.randomUUID(),
      scope: { turnId, product: seat.product, request: { toolCall: { kind: 'other', name: 'mcp__docs__search', title: 'Search the design docs again' } } } }) as ToolArgs;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: store.get<ToolArgs>('permission', String(asked.id))?.status }));
    return;
  }
  // P5, the participant's side: rooms other people shared with this owner, as his own Converoom holds them. Each connection row
  // carries what the room owner's Converoom last said of the room, written here as the participant client leaves it. The first is
  // an agent Converoom starts, with a real local copy room, so the real standing consent command can run on it.
  if (request.method === 'POST' && requestUrl.pathname === '/shared-rooms') {
    const owner = humanIdentity(runtime), store = runtime.core.store;
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const copy = await call('room_create', { title: 'My remote agent', objective: 'Take part in a shared room' });
    const seat = await call('seat_add', { roomId: copy.id, name: 'My Claude Code', product: 'claude', mode: 'managed' });
    const seats = (mine: string) => [{ id: 'their-lead', name: 'Codex', product: 'codex', role: 'host', ownerId: 'their-owner' },
      { id: 'their-second', name: 'Cursor', product: 'cursor', role: 'member', ownerId: 'their-owner' }, { id: mine, name: 'My Claude Code', product: 'claude', role: 'member', ownerId: 'me-there' }];
    const part = (mine: string, extra: ToolArgs = {}) => [
      { id: 'p1', title: 'Measure both caches', detail: 'Measure speed and memory on the sample set.', ownerSeatId: 'their-second', reviewerSeatId: mine, paths: ['bench/'], dependsOn: [], ...extra },
      { id: 'p2', title: 'Recommend one', detail: 'Write the recommendation from the numbers.', ownerSeatId: 'their-lead', reviewerSeatId: 'their-second', paths: ['docs/cache.md'], dependsOn: ['p1'] }];
    const plan = (mine: string, status: string, parts: ToolArgs[]) => ({ id: 'plan-' + mine, version: 1, status, kind: 'build', summary: 'Measure both caches, then recommend one.', createdAt: Date.now() - 600000,
      createdBySeatId: 'their-lead', parts, checks: [{ executable: 'npm', args: ['test'], timeoutMs: 600000 }] });
    const connection = (id: string, product: string, title: string, lifecycle: string, phase: string, conducted: ToolArgs | undefined, extra: ToolArgs = {}) => store.put('remote_connection', id, { id,
      origin: 'https://room.example.ts.net:43319', remoteRoomId: 'room-' + id.slice(0, 8), localOwnerId: owner.ownerId, remoteOwnerId: 'me-there', remoteSeatId: 'mine-' + id.slice(0, 4), generation: 1,
      status: 'connected', clientId: 'participant-bridge', product, mode: 'polling', credentialRef: id + '.json', maxTurns: 3, maxTurnMs: 60000, cursor: 0, updatedAt: Date.now(),
      room: { title, objective: 'Decide which cache the gallery uses', lifecycle, phase, ownerId: 'their-owner', ...(conducted ? { conducted } : {}) }, ...extra });
    const waiting = 'f1a2b3c4-0000-4000-8000-000000000001', building = 'f2b3c4d5-0000-4000-8000-000000000002', ready = 'f3c4d5e6-0000-4000-8000-000000000003',
      paused = 'f4d5e6f7-0000-4000-8000-000000000004', unknown = 'f5e6f7a8-0000-4000-8000-000000000005';
    const m = (id: string) => 'mine-' + id.slice(0, 4);
    connection(waiting, 'claude', 'Which cache for the gallery', 'active', 'owner_review',
      { stage: 'approval', stopped: false, seats: seats(m(waiting)), skipped: [], plan: { ...plan(m(waiting), 'proposed', part(m(waiting))), autoApproveAt: Date.now() + 600000 } },
      { mode: 'managed', maxTurns: 5, maxTurnMs: 120000, used: 1, localRoomId: copy.id, localSeatId: seat.id,
        consent: { status: 'active', allowedSenderOwnerIds: ['their-owner'], maxTurns: 3, maxTurnMs: 60000, used: 1, updatedAt: Date.now() } });
    connection(building, 'codex', 'Thumbnail pipeline', 'active', 'execution', { stage: 'work', stopped: false, seats: seats(m(building)),
      skipped: [{ seatId: m(building), reason: 'away', text: 'My Claude Code is left out of the review of part "Measure both caches": its owner\'s Converoom is not connected to this room.', at: Date.now() - 2000 },
        { seatId: m(building), reason: 'failed', text: 'My Claude Code is left out of round two of the discussion: its turn did not finish.', at: Date.now() - 4000 }],
      plan: { ...plan(m(building), 'approved', [{ ...part(m(building))[0]!, status: 'accepted', reworks: 0, reviewSeatId: 'their-lead', unreviewed: true }, { ...part(m(building))[1]!, status: 'working', reworks: 1 }]),
        approvedAt: Date.now() - 300000 } }, { consent: null });
    connection(ready, 'opencode', 'Search index', 'active', 'handoff', { stage: 'done', stopped: false, seats: seats(m(ready)), skipped: [],
      plan: { ...plan(m(ready), 'approved', [{ ...part(m(ready))[0]!, status: 'accepted', reworks: 0 }, { ...part(m(ready))[1]!, status: 'unresolved', reworks: 2 }]), approvedAt: Date.now() - 900000 },
      result: { id: 'result-1', planId: 'plan-' + m(ready), kind: 'build', createdAt: Date.now() - 60000, unresolved: ['p2'], tested: true, branch: 'converoom/9c1e-search-index',
        checks: [{ command: 'npm test', status: 'passed', durationMs: 24000 }], text: 'The index is built from the album table.\n\nLeft out: the recommendation.' } });
    connection(paused, 'cursor', 'Colour tokens', 'paused', 'deliberation', { stage: 'discuss2', stopped: false, seats: seats(m(paused)), skipped: [] });
    connection('f6a7b8c9-0000-4000-8000-000000000006', 'kiro', 'Upload limits', 'active', 'execution', { stage: 'work', stopped: false, seats: seats('mine-f6a7'), skipped: [],
      plan: { ...plan('mine-f6a7', 'approved', [{ ...part('mine-f6a7')[0]!, status: 'working', reworks: 0 }, { ...part('mine-f6a7')[1]!, status: 'pending', reworks: 0 }]), approvedAt: Date.now() - 300000 } },
      { status: 'disconnected' });
    // A connection whose room was never described has no row in the list.
    store.put('remote_connection', unknown, { id: unknown, origin: 'https://room.example.ts.net:43319', remoteRoomId: 'room-unknown', localOwnerId: owner.ownerId, remoteOwnerId: '', generation: 0,
      status: 'authorizing', clientId: 'participant-bridge', product: 'kiro', mode: 'polling', credentialRef: unknown + '.json', maxTurns: 3, maxTurnMs: 60000, cursor: 0, updatedAt: Date.now() });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ waiting, building, ready, paused, copyId: copy.id }));
    return;
  }
  // The owner of one of those rooms approved its plan, as the participant client then writes the room down.
  if (request.method === 'POST' && requestUrl.pathname === '/shared-approved') {
    const { id } = await body(request) as { id: string }, store = runtime.core.store, c = store.get<ToolArgs>('remote_connection', id)!;
    const room = c.room as ToolArgs, view = room.conducted as ToolArgs, { autoApproveAt: _timer, ...plan } = view.plan as ToolArgs;
    const parts = (plan.parts as ToolArgs[]).map((part, i) => ({ ...part, status: i ? 'pending' : 'working', reworks: 0 }));
    store.put('remote_connection', id, { ...c, room: { ...room, phase: 'execution', conducted: { ...view, stage: 'work', plan: { ...plan, status: 'approved', parts } } } });
    response.writeHead(204).end();
    return;
  }
  // P5, the browser participant: what the room's owner does for one person, through the real commands, so the page at /shared can
  // be opened against the real shared listener. `seat` puts an agent of that person in the room, as their connected Converoom would.
  if (request.method === 'POST' && requestUrl.pathname === '/member') {
    const o = await body(request) as { roomId: string; action: 'invite' | 'confirm' | 'seat' | 'remove' | 'approve'; name?: string }, owner = humanIdentity(runtime), store = runtime.core.store;
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { roomId: o.roomId, ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const member = () => store.list<ToolArgs>('human_membership', { roomId: o.roomId }).find((m) => m.displayName === o.name && m.status !== 'revoked')!;
    let out: ToolArgs = {};
    if (o.action === 'invite') out = { code: (await call('membership_invite', { displayName: o.name, role: 'participant' })).code };
    if (o.action === 'confirm') await call('membership_confirm', { memberId: member().id, expectedGeneration: member().generation });
    if (o.action === 'remove') await call('membership_revoke', { memberId: member().id, expectedGeneration: member().generation });
    if (o.action === 'approve') {
      const plan = store.get<ToolArgs>('plan', String(store.get<Conductor>('conductor', o.roomId)!.planId))!;
      await call('plan_approve', { planId: plan.id, digest: plan.digest });
    }
    if (o.action === 'seat') {
      const m = member(), seatId = crypto.randomUUID();
      store.put('seat', seatId, { id: seatId, roomId: o.roomId, principalId: 'fixture-agent-' + seatId, ownerId: m.ownerId, name: 'Guest Codex', product: 'codex', mode: 'polling', role: 'member', status: 'idle',
        consent: false, capabilities: { declared: [], probed: [], tested: [] }, membershipGeneration: m.generation });
      store.append(o.roomId, 'seat.joined', 'fixture', { id: seatId, ownerId: m.ownerId, name: 'Guest Codex', product: 'codex', mode: 'polling', role: 'member', status: 'idle' });
      out = { seatId, ownerId: m.ownerId };
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(out));
    return;
  }
  // A turn asked of a guest's agent in a room, as the conductor asks it in a round: this runtime has no scheduler to run one.
  if (request.method === 'POST' && requestUrl.pathname === '/ask-guest') {
    const { roomId, prompt } = await body(request) as { roomId: string; prompt: string }, owner = humanIdentity(runtime), store = runtime.core.store;
    const room = store.get<Room>('room', roomId)!, seat = store.list<Seat>('seat', { roomId }).find((v) => v.ownerId !== room.ownerId && v.status !== 'left')!;
    const asked = await (runtime.core.dispatch(owner, 'turn_request', { roomId, seatId: seat.id, prompt, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>)
      .then((turn) => ({ turnId: turn.id, seatId: seat.id }), (cause: unknown) => ({ refused: cause instanceof Error ? cause.message : 'Refused' }));
    response.writeHead('refused' in asked ? 409 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(asked));
    return;
  }
  // V2: a conducted room at the stage a flow needs. This runtime has no scheduler, so the records are written as the
  // conductor leaves them, through the real commands wherever one exists.
  if (request.method === 'POST' && requestUrl.pathname === '/conducted') {
    const o = await body(request) as { stage: string; goal?: string; timerMs?: number; waiting?: boolean; blocked?: string; ask?: boolean; later?: number;
      written?: boolean; people?: boolean; chat?: boolean; wake?: boolean; paused?: boolean; context?: boolean; tool?: boolean; woken?: boolean;
      stuck?: 'stopping' | 'unconfirmed' | 'stopped'; guest?: boolean; lost?: boolean; newChecks?: boolean; reviewing?: boolean; checking?: boolean; says?: string };
    const owner = humanIdentity(runtime), store = runtime.core.store, written = o.stage === 'answer' || o.written === true, debating = o.stage.startsWith('debate');
    const call = (name: string, args: ToolArgs, actor: Actor = owner) => runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const folder = written || debating ? undefined : await project({ 'README.md': 'Gallery\n', 'notes.txt': 'Notes\n' });
    // P4: with `chat`, an agent opens the room from its own chat, as the owner's connected Claude Code would, and then sits in it as an observer.
    const chat: Actor | undefined = o.chat ? { kind: 'agent', principalId: issueBridgeCredential(runtime, 'claude').principalId, ownerId: owner.ownerId } : undefined;
    const opened = await call('room_open', { goal: o.goal ?? 'Add a dark mode toggle', ...(folder ? { projectDir: folder } : {}), ...(o.timerMs ? { planTimerMs: o.timerMs } : {}),
      ...(debating ? { resultType: 'debate' } : {}),
      team: [{ product: 'claude', lead: true, model: 'opus', effort: 'high' }, { product: 'codex' }, { product: 'opencode' }] }, chat ?? owner);
    const roomId = String(chat ? opened.roomId : opened.id), room = store.get<Room>('room', roomId)!;
    const seats = store.list<Seat>('seat', { roomId }), seat = (product: string) => seats.find((s) => s.product === product && s.role !== 'observer')!;
    const lead = seat('claude'), codex = seat('codex'), opencode = seat('opencode');
    const agent = (s: Seat): Actor => ({ kind: 'agent', principalId: s.principalId, ownerId: s.ownerId });
    const con = () => store.get<Conductor>('conductor', roomId)!, now = () => store.get<Room>('room', roomId)!;
    const say = (s: Seat, text: string) => call('room_post', { roomId, text }, agent(s));
    const turn = (s: Seat, status: string, extra: ToolArgs = {}) => {
      const id = crypto.randomUUID();
      store.put('turn', id, { id, roomId, seatId: s.id, prompt: 'Fixture turn', requestedBy: owner.principalId, status, createdAt: Date.now() - 90000,
        startedAt: Date.now() - 72000, sessionId: 'browser-native-fixture', policyVersion: now().policyVersion, ...extra });
      return id;
    };
    const phase = (to: Room['phase']) => {
      const previous = now().phase;
      store.put('room', roomId, { ...now(), phase: to });
      store.append(roomId, 'room.phase', 'runtime', { phase: to, previous });
    };
    // P5: a shared room as its owner sees it. One person is in, with an agent and its standing consent; one has redeemed a
    // code and waits to be confirmed; one invitation is still open; and one file is shared.
    let guestSeat = '', isShared = false;
    const share = async () => {
      if (isShared) return;
      isShared = true;
      const other = (n: number): Actor => ({ kind: 'human', principalId: 'fixture-person-' + n + '-' + roomId, ownerId: 'fixture-owner-' + n + '-' + roomId });
      const join = async (n: number, displayName: string, role = 'participant') => {
        const invitation = await call('membership_invite', { roomId, displayName, role });
        return call('membership_redeem', { roomId, code: invitation.code }, other(n));
      };
      const mira = await join(1, 'Mira Okafor');
      await call('membership_confirm', { roomId, memberId: mira.id, expectedGeneration: mira.generation });
      const seatId = guestSeat = crypto.randomUUID();
      store.put('seat', seatId, { id: seatId, roomId, principalId: 'fixture-agent-1-' + roomId, ownerId: other(1).ownerId, name: 'Mira\'s Codex', product: 'codex',
        mode: 'polling', role: 'member', status: 'idle', consent: false, capabilities: { declared: [], probed: [], tested: [] }, membershipGeneration: mira.generation });
      await call('owner_consent_update', { roomId, seatId, allowedSenderOwnerIds: [owner.ownerId], maxTurns: 3, maxTurnMs: 60000 }, other(1));
      await join(2, 'Tomas Reyes', 'observer');
      await call('membership_invite', { roomId, displayName: 'Lena Fischer', role: 'participant' });
      const content = '# Review notes\nKeep the early script small.\n';
      await call('shared_artefact_publish', { roomId, name: 'review.md', mimeType: 'text/markdown', content, digest: createHash('sha256').update(content).digest('hex') });
    };
    const done = async (extra: ToolArgs = {}) => {
      if (o.blocked) store.put('conductor', roomId, { ...con(), blocked: { reason: o.blocked, at: Date.now() } });
      if (o.people) await share();
      // The chat asks to be woken when the room has news for it, which waits for the owner as a request.
      if (o.wake && chat) {
        await call('push_bridge_enable', { bridge: 'claude' });
        await call('seat_attach', { roomId }, { ...chat, sessionId: 'fixture-session', sessionBridge: 'claude' });
        // With `woken` the owner has allowed it, through the grant the request card sends.
        const asked = store.list<ToolArgs>('permission', { roomId }).find((p) => p.action === 'seat_attach')!;
        if (o.woken) await call('permission_grant', { requestId: asked.id, scopeDigest: asked.scopeDigest });
      }
      // One of the room's own agents asks to bring an excerpt of its chat into the room, which waits for the owner.
      if (o.context) await call('session_context_import', { roomId, title: 'Agent notes', summary: 'Cache decisions from my chat', product: 'codex',
        excerpt: 'User: plan the cache\nAgent: use write-through. api_key=sk-fixture-secret-12345' }, agent(codex));
      if (o.paused) await call('room_pause', { roomId });
      // Enough later events that the discussion is no longer among the ones the state carries.
      if (o.later) store.transaction(() => { for (let i = 0; i < o.later!; i++) store.append(roomId, 'fixture', 'fixture', { i }); });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ roomId, folder, ...extra }));
    };
    // P5: with `guest` the room is shared before its plan is written, so another owner's agent can be the reviewer the plan names.
    // The sentence about a seat the conductor left out is written as the conductor records it: this runtime has no scheduler to run one.
    const skip = (what: string, why: string) => store.put('seat_skip', guestSeat, { id: guestSeat, roomId, seatId: guestSeat, reason: 'no_consent',
      text: `Mira's Codex is left out of ${what}: ${why}.`, at: Date.now() });
    if (o.guest) await share();
    store.append(roomId, 'discussion.round', 'runtime', { round: 1, turns: 3 });
    // 0.6.0 P5: the lead's first view came from a turn that ran 72 seconds, with the tokens Claude Code reported for it.
    const view = await say(lead, 'One setting with three values: System, Light and Dark.') as { id: string };
    turn(lead, 'completed', { completedAt: Date.now(), responseEventId: view.id, usage: { input: 9, output: 612, cacheRead: 41210, cacheWrite: 5234 } });
    await say(codex, 'A dark set of the colour variables covers most screens.');
    await say(opencode, 'The early script must stay small.');
    // What the runtime tells the chat that opened the room is for that chat, not for the room page.
    if (chat) store.append(roomId, 'room.notice', 'runtime', { seatId: con().opener!.seatId, about: 'fixture', text: 'A notice for the chat that opened the room.' });
    store.append(roomId, 'discussion.round', 'runtime', { round: 2, turns: 3 });
    await say(lead, 'Agreed on the variables and the reused control.');
    if (o.says) await say(codex, o.says);
    // A debate room: round two ends in positions, the lead sums up, the others mark the summary and the lead revises it once.
    // Positions and marks go through the agents' own tools, which take them only during the seat's own turn of that round.
    if (debating) {
      const ended = (id: string, text?: string) => store.put('turn', id, { ...store.get<Turn>('turn', id)!, status: 'completed', completedAt: Date.now(),
        ...(text ? { responseEventId: text } : {}) });
      const two = [turn(lead, 'running'), turn(codex, 'running'), turn(opencode, 'running')];
      store.put('conductor', roomId, { ...con(), stage: 'discuss2', turnIds: two });
      await call('position_submit', { roomId, recommendation: 'Ship one theme setting with System as the default.',
        reasons: 'Most screens already read the **colour variables**, so a dark set covers them.\n\n- The settings page reuses its control.\n- No screen needs its own dark styles.',
        checked: 'The settings page reads the theme store.', assumed: 'Every supported browser reports the system theme.' }, agent(codex));
      if (o.stage === 'debate') return done();
      await call('position_submit', { roomId, recommendation: 'Ship it after the early script is measured.', reasons: 'A large early script delays the first paint.',
        assumed: 'The script stays under one kilobyte.' }, agent(opencode));
      ended(two[1]!); ended(two[2]!);
      // The lead answered round two without the tool, so its message stands in for its position.
      const view = 'Ship the setting; the early script is the only open point.';
      ended(two[0]!, String((await say(lead, view)).id));
      store.put('conductor', roomId, { ...con(), positions: { ...con().positions,
        [lead.id]: { recommendation: '', reasons: view, checked: '', assumed: '', via: 'message', round: 0, at: Date.now() } } });
      phase('decision_proposed');
      const summary = turn(lead, 'completed', { completedAt: Date.now() });
      ended(summary, String((await say(lead, '**Recommendation:** ship one theme setting with System as the default.\n\nStrongest objection: the early script.')).id));
      const marking = [turn(codex, 'running'), turn(opencode, 'running')];
      store.put('conductor', roomId, { ...con(), stage: 'signoff', turnIds: marking, summaryTurnId: summary, marks: {} });
      store.append(roomId, 'summary.written', 'runtime', { turnId: summary, revised: false });
      await call('summary_mark', { roomId, fair: true }, agent(codex));
      await call('summary_mark', { roomId, fair: false, note: 'I said measure the script first, not that it is fine.' }, agent(opencode));
      ended(marking[0]!); ended(marking[1]!);
      const revised = turn(lead, 'completed', { completedAt: Date.now() });
      const posted = await say(lead, '**Recommendation:** ship one theme setting with System as the default, after the early script is measured.\n\n' +
        'Strongest objection: a large early script delays the first paint.\n\n- Checked: the settings page reads the theme store.\n- Assumed: every browser reports the system theme.\n\n' +
        'Next step: measure the early script.');
      ended(revised, String(posted.id));
      const c = con(), resultId = 'result-' + roomId;
      store.put('result', resultId, { id: resultId, roomId, kind: 'debate', turnId: revised, createdAt: Date.now(), unresolved: [], tested: false,
        ...(typeof posted.seq === 'number' ? { answerSeq: posted.seq } : {}), positions: c.positions ?? {}, marks: c.marks ?? {}, revised: true });
      store.put('conductor', roomId, { ...c, stage: 'done', turnIds: [], summaryTurnId: revised, revised: true });
      store.append(roomId, 'summary.written', 'runtime', { turnId: revised, revised: true });
      store.append(roomId, 'result.ready', 'runtime', { resultId, kind: 'debate', unresolved: [] });
      phase('handoff');
      return done();
    }
    if (o.stage === 'discuss') {
      // With `lost`, one agent's turn ended and Converoom cannot tell whether its process has stopped.
      const ended = o.lost ? turn(codex, 'uncertain', { dispatchBoundaryAt: Date.now() - 72000, error: 'Converoom could not confirm that its agent has stopped', stopState: 'unknown' }) : undefined;
      store.put('conductor', roomId, { ...con(), stage: 'discuss2', turnIds: [ended ?? turn(codex, 'running'), turn(opencode, 'running')] });
      return done({ turnId: ended });
    }
    phase('decision_proposed');
    store.put('conductor', roomId, { ...con(), stage: 'plan', turnIds: [] });
    // A timer approves a build plan only when the owner approved its checks by hand for this folder before. With `newChecks` the owner has not.
    const checks = [{ executable: 'npm', args: ['ci'], timeoutMs: 600000 }, { executable: 'npm', args: ['test'], timeoutMs: 600000 }];
    if (o.timerMs && !written && !o.newChecks) approveChecks(store, store.get<{ path: string }>('repo', String(room.repoId))!.path, checks);
    const plan = await call('plan_submit', { roomId, type: written ? 'answer' : 'build', summary: 'A theme setting with System, Light and Dark, saved per browser.',
      parts: [{ id: 'p1', title: 'Theme store and early script', detail: 'A small store that reads and saves the choice.', ownerSeatId: codex.id, reviewerSeatId: lead.id,
        ...(written ? {} : { paths: ['README.md'] }) },
      { id: 'p2', title: 'Toggle on the settings page', detail: 'A three-way control wired to the store.', ownerSeatId: opencode.id, reviewerSeatId: o.guest ? guestSeat : codex.id,
        dependsOn: ['p1'], ...(written ? {} : { paths: ['notes.txt'] }) }],
      ...(written ? {} : { checks }) }, agent(lead));
    if (o.stage === 'plan') {
      if (o.guest) skip('round two of the discussion', 'its owner has not given standing consent for turns the room owner asks');
      return done({ planId: plan.id });
    }
    await call('plan_approve', { roomId, planId: plan.id, digest: plan.digest });
    // 0.6.0 P1: both parts were accepted and the combined checks passed, but no agent reviewed part 1, so the branch waits for the owner.
    if (o.stage === 'held') {
      store.put('conductor', roomId, { ...con(), parts: { p1: { status: 'accepted', reworks: 0, unreviewed: true, review: 'none' },
        p2: { status: 'accepted', reworks: 0, review: 'diff' } }, hold: { parts: ['p1'], at: Date.now() } });
      phase('verification');
      return done({ planId: plan.id });
    }
    // The guest reviewer of part 2 was left out, so the lead reviews in its place; part 1 was accepted with no verdict.
    if (o.stage === 'build' && o.guest) {
      skip('the review of part "Toggle on the settings page"', 'its owner\'s Converoom is not connected to this room');
      store.put('conductor', roomId, { ...con(), parts: { p1: { status: 'accepted', reworks: 0, unreviewed: true },
        p2: { status: 'reviewing', reworks: 0, reviewSeatId: lead.id, reviewTurnId: turn(lead, 'running') } } });
      return done({ planId: plan.id });
    }
    // R41: part 2's review is under way, for the owner to stop. This runtime runs no turns, so the stop stays asked.
    if (o.stage === 'build' && o.reviewing) {
      store.put('conductor', roomId, { ...con(), parts: { p1: { status: 'accepted', reworks: 0, review: 'diff' },
        p2: { status: 'reviewing', reworks: 0, reviewTurnId: turn(codex, 'running') } } });
      return done({ planId: plan.id });
    }
    // Part 2 is in its checks, which run in no turn.
    if (o.stage === 'build' && o.checking) {
      store.put('conductor', roomId, { ...con(), parts: { p1: { status: 'accepted', reworks: 0, review: 'diff' },
        p2: { status: 'submitted', reworks: 0, turnId: turn(opencode, 'completed', { completedAt: Date.now() }) } } });
      return done({ planId: plan.id });
    }
    if (o.stage === 'build') {
      const building = o.waiting || o.stuck ? undefined : turn(codex, 'running');
      let first: ToolArgs = o.waiting ? { status: 'waiting', reworks: 0, note: 'Its turn was cancelled.' } : { status: 'working', reworks: 0, turnId: building };
      let stuckTurn: string | undefined, attemptId: string | undefined;
      // A part whose builder did not stop cleanly, in a real clone made by the real claim. This runtime runs no turns, so the turn
      // and the clone's state are written as the runtime leaves them: `stopping` while a stop asked ten seconds ago has no answer,
      // `unconfirmed` once the turn ended without the process stop being confirmed, `stopped` when it was confirmed but the clone stayed locked.
      if (o.stuck) {
        const profile = await call('profile_register', { name: 'Fixture checks', scopePaths: ['README.md', 'notes.txt'], generatedPaths: [],
          commands: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }] });
        await call('task_plan', { roomId, repoId: room.repoId, tasks: [{ id: 'v1-p1', title: 'Theme store and early script', acceptance: 'Reviewed', scopePaths: ['README.md'],
          dependsOn: [], profileId: profile.id }] });
        const at = store.get<Attempt>('attempt', String((await call('task_claim', { roomId, taskId: 'v1-p1', seatId: codex.id })).id))!;
        attemptId = at.id;
        const error = o.stuck === 'stopped' ? 'The agent stopped answering.' : 'Converoom could not confirm that its agent has stopped';
        stuckTurn = turn(codex, o.stuck === 'stopping' ? 'cancelling' : o.stuck === 'unconfirmed' ? 'uncertain' : 'failed', { attemptId: at.id, dispatchBoundaryAt: Date.now() - 72000,
          ...(o.stuck === 'stopping' ? {} : { error }), ...(o.stuck === 'stopped' ? { failure: 'provider_error' } : {}),
          // The runtime marks a turn that ended with its stop unproved: here it cannot tell, so only the owner's word ends it.
          ...(o.stuck === 'unconfirmed' ? { stopState: 'unknown' } : {}) });
        store.put('attempt', at.id, { ...at, status: o.stuck === 'stopping' ? 'running' : 'quarantined', ...(o.stuck === 'stopped' ? { processStoppedAt: Date.now() } : {}) });
        if (o.stuck !== 'stopped') store.put('seat', codex.id, { ...store.get<Seat>('seat', codex.id)!, status: 'degraded' });
        first = o.stuck === 'stopping' ? { status: 'working', reworks: 0, attemptId: at.id, turnId: stuckTurn }
          : { status: 'waiting', reworks: 0, attemptId: at.id, turnId: stuckTurn, note: error };
      }
      store.put('conductor', roomId, { ...con(), parts: { p1: first, p2: { status: 'pending', reworks: 0 } } });
      // The request an agent's own tool makes when it reaches outside its folder, asked the way the runtime asks it. With `tool`
      // it is a connected tool that names itself, which the owner can allow for the rest of the room.
      if (o.ask && building) await call('permission_request', { roomId, action: 'vendor_tool', summary: 'Native codex tool needs approval',
        scope: { turnId: building, product: 'codex', request: { toolCall: o.tool ? { kind: 'other', name: 'mcp__docs__search', title: 'Search the design docs' }
          : { kind: 'read', title: 'Read the shared colour tokens', locations: [{ path: join(plain, 'colours.json') }] } } } }, agent(codex));
      return done({ turnId: building ?? stuckTurn, attemptId });
    }
    // A written answer's parts are written, and nobody reviews them: the lead reads them all when it writes the answer.
    let parts: Conductor['parts'] = { p1: { status: 'submitted', reworks: 0 }, p2: { status: 'submitted', reworks: 0 } };
    if (!written) {
      const profile = await call('profile_register', { name: 'Fixture checks', scopePaths: ['README.md', 'notes.txt'], generatedPaths: [],
        commands: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }] });
      await call('task_plan', { roomId, repoId: room.repoId, tasks: [{ id: 'v1-p1', title: 'Theme store and early script', acceptance: 'Reviewed', scopePaths: ['README.md'],
        dependsOn: [], profileId: profile.id }] });
      const attempt = await call('task_claim', { roomId, taskId: 'v1-p1', seatId: codex.id });
      await writeFile(join(String(attempt.path), 'README.md'), 'Gallery\nDark mode: System, Light and Dark\n');
      const manifest = await call('task_submit', { roomId, attemptId: attempt.id });
      await call('verification_request', { roomId, manifestId: manifest.id });
      await call('review_submit', { roomId, manifestId: manifest.id, verdict: 'accept', reason: 'Reads well' });
      parts = { p1: { status: 'accepted', reworks: 0, manifestId: String(manifest.id) },
        p2: { status: 'unresolved', reworks: 2, note: 'Still not accepted after 2 rework rounds.' } };
    }
    const writing = turn(lead, 'completed', { completedAt: Date.now() });
    const posted = await say(lead, 'The gallery has a theme setting with System, Light and Dark.\n\n' + (written ? 'Use the saved choice first.' : 'Left out: the toggle on the settings page.'));
    store.put('turn', writing, { ...store.get<Turn>('turn', writing)!, responseEventId: posted.id });
    const branch = written ? undefined : 'converoom/' + roomId.slice(0, 4) + '-dark-mode-toggle';
    store.put('result', 'result-' + roomId, { id: 'result-' + roomId, roomId, planId: plan.id, kind: written ? 'answer' : 'build', turnId: writing, createdAt: Date.now(),
      ...(typeof posted.seq === 'number' ? { answerSeq: posted.seq } : {}),
      unresolved: written ? [] : ['p2'], tested: !written, ...(branch ? { branch, commit: 'fixture',
        checks: [{ command: 'npm ci', status: 'passed', durationMs: 38000 }, { command: 'npm test', status: 'passed', durationMs: 24000 }] } : {}) });
    store.put('conductor', roomId, { ...con(), stage: 'done', turnIds: [], parts, ...(branch ? { branch } : {}) });
    phase('handoff');
    return done({ planId: plan.id });
  }
  if (request.method !== 'POST' || requestUrl.pathname !== '/pair') {
    response.writeHead(404).end();
    return;
  }
  const remote = requestUrl.searchParams.has('participant');
  const rotated = await fetch((remote ? participantServer : server).url + '/local/pair', {
    method: 'POST', headers: { authorization: 'Bearer ' + (remote ? 'participant-fixture-control' : 'browser-fixture-control') },
  });
  response.writeHead(rotated.status, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ code: remote ? participantCode : terminalCode }));
}
// R42: a request that fails answers 500 with its reason, so only its own flow fails and the fixture serves the rest.
const fixtureControl = createHttpServer((request, response) => {
  control(request, response).catch((cause: unknown) => {
    const reason = cause instanceof Error ? cause.message : String(cause);
    console.error(`Fixture ${request.method} ${request.url} failed: ${reason}`);
    if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: reason }));
  });
});
await new Promise<void>((resolve, reject) => {
  fixtureControl.once('error', reject);
  fixtureControl.listen(43318, '127.0.0.1', resolve);
});
console.log('Browser fixture ready: ' + server.url);
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await new Promise<void>((resolve) => fixtureControl.close(() => resolve()));
  await server.close();
  await participantServer.close(); await participant.stop();
  proxy.closeAllConnections(); await new Promise<void>((resolve) => proxy.close(() => resolve())); await shared?.close(); agent.destroy();
  await runtime.stop();
  await rm(dir, { recursive: true, force: true });
  await rm(elsewhere, { recursive: true, force: true });
};
process.once('SIGINT', () => void close());
process.once('SIGTERM', () => void close());
