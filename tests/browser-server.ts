import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer as createHttpServer, request as proxyRequest } from 'node:http';
import { createServer as createTlsServer, Agent, request as tlsRequest } from 'node:https';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity } from '../apps/daemon/src/server.js';
import { createSharedServer } from '../apps/daemon/src/shared-server.js';
import { ENDED_ROOMS, type Actor, type Room, type Seat, type ToolArgs, type Turn } from '../packages/shared/src/contracts.js';
import { run } from '../packages/adapters/src/process.js';
import { attemptTree, checkpointStore } from '../packages/workspace/src/checkpoints.js';
import type { Snapshot } from '../packages/workspace/src/content.js';
import type { Attempt } from '../packages/workspace/src/index.js';
// The browser flows click through each approval, so their rooms ask for every turn and tool.
process.env.CONVEROOM_APPROVALS = 'ask';
const dir = await mkdtemp(join(tmpdir(), 'converoom-browser-'));
// A UI built elsewhere can be served, so the flows can run without replacing the build a running Converoom serves.
const uiDir = process.env.CONVEROOM_E2E_UI_DIR ?? join(process.cwd(), 'dist', 'ui');
const runtime = await createRuntime(dir, { noScheduler: true });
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
// A coding room with one task claimed on a fresh repository holding these files.
async function claimedAttempt(title: string, files: Record<string, string>, extraScope: string[]) {
  const owner = humanIdentity(runtime);
  const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
  const donor = join(dir, 'donor-' + crypto.randomUUID()), scopePaths = [...Object.keys(files), ...extraScope];
  await mkdir(donor);
  await run('git', ['init'], donor);
  await run('git', ['config', 'core.autocrlf', 'false'], donor);
  for (const [path, text] of Object.entries(files)) await writeFile(join(donor, path), text);
  await run('git', ['add', '.'], donor);
  await run('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture'], donor);
  const room = await call('room_create', { title, objective: 'Iterate on one attempt', workflow: 'coding' });
  const seat = await call('seat_add', { roomId: room.id, name: 'Worker', product: 'codex', mode: 'managed' });
  const repo = await call('repo_register', { path: donor });
  const profile = await call('profile_register', { name: 'Fixture checks', scopePaths, generatedPaths: [],
    commands: [{ executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 }] });
  await call('task_plan', { roomId: room.id, repoId: repo.id, tasks: [{ id: 'iterate', title: 'Iterate on the readme', acceptance: 'Reviewed',
    scopePaths, dependsOn: [], profileId: profile.id }] });
  return { room, call, attempt: await call('task_claim', { roomId: room.id, taskId: 'iterate', seatId: seat.id }) };
}
async function body(request: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown : {};
}
const fixtureControl = createHttpServer(async (request, response) => {
  const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (requestUrl.pathname === '/native-count') { response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ nativeStarts })); return; }
  // The UI opens the latest unclosed room on load, so a room left by a failed flow would change the next flow's first screen.
  if (request.method === 'POST' && requestUrl.pathname === '/reset') {
    for (const room of runtime.core.store.list<Room>('room').filter((r) => !ENDED_ROOMS.includes(r.lifecycle)))
      await runtime.core.dispatch(humanIdentity(runtime), 'room_close', { roomId: room.id });
    await rm(join(dir, 'discovery.json'), { force: true });
    runtime.core.store.remove('setting', 'export_author');
    response.writeHead(204).end();
    return;
  }
  // A recorded result, so the flow never launches real vendor programs.
  if (request.method === 'POST' && requestUrl.pathname === '/discovery') {
    const harness = (product: string, status: string, registered: boolean, detail: string, signIn = 'not_checked') =>
      ({ product, status, installed: status !== 'not_installed', registered, signIn, detail, ...(status === 'not_installed' ? {} : { version: product + ' 1.0.0' }) });
    await writeFile(join(dir, 'discovery.json'), JSON.stringify({ at: Date.now(), harnesses: [
      { ...harness('codex', 'ready_managed', true, 'Codex can start managed sessions with its own sign-in.', 'signed_in'), models: ['gpt-fixture', 'gpt-mini'] },
      harness('cursor', 'needs_login', false, 'Cursor does not offer its native cursor_login sign-in, and managed sessions do not use API keys. Sign in through Cursor, then discover again.'),
      harness('claude', 'needs_mcp_registration', false, 'Claude Code is installed but not connected to Converoom. Connect it to join rooms.', 'not_applicable'),
      harness('qoder', 'not_installed', false, 'Qoder is not installed on this machine.', 'not_applicable'),
    ] }));
    response.writeHead(204).end();
    return;
  }
  if (request.method === 'POST' && requestUrl.pathname === '/uncertain') {
    const roomId = requestUrl.searchParams.get('roomId') ?? '';
    const turn = runtime.core.store.list<Turn>('turn', { roomId }).sort((a, b) => a.createdAt - b.createdAt).at(-1);
    if (!turn) { response.writeHead(400).end(); return; }
    runtime.core.store.put('turn', turn.id, { ...turn, status: 'uncertain', dispatchBoundaryAt: Date.now() - 60000, startedAt: Date.now() - 55000,
      sessionId: 'browser-native-fixture', failure: 'turn_timeout', error: 'Turn exceeded its wall time',
      repair: 'The agent may have acted before this stopped. Inspect the room and workspace before requesting it again; nothing is rerun automatically.' });
    runtime.core.store.append(roomId, 'turn.uncertain', 'runtime', { turnId: turn.id, failure: 'turn_timeout' });
    response.writeHead(204).end();
    return;
  }
  // Enough newer events elsewhere that no window of recent events across rooms reaches the flow's own room.
  if (request.method === 'POST' && requestUrl.pathname === '/busy') {
    const owner = humanIdentity(runtime);
    const room = await runtime.core.dispatch(owner, 'room_create', { title: 'Busy fixture room', objective: 'Newer events elsewhere' }) as Room;
    runtime.core.store.transaction(() => { for (let i = 0; i < 1100; i++) runtime.core.store.append(room.id, 'fixture', 'fixture', { i }); });
    await runtime.core.dispatch(owner, 'room_close', { roomId: room.id });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id }));
    return;
  }
  if (request.method === 'POST' && requestUrl.pathname === '/workspace') {
    const roomId = requestUrl.searchParams.get('roomId') ?? '';
    const room = runtime.core.store.get<Room>('room', roomId);
    const seat = runtime.core.store.list<Seat>('seat').find((s) => s.roomId === roomId && s.mode === 'managed');
    if (!room || !seat) { response.writeHead(400).end(); return; }
    const id = crypto.randomUUID(), path = join(dir, 'workspaces', id);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'README.md'), 'Preserved browser fixture work\n');
    runtime.core.store.put('task', roomId + ':browser-task', { id: 'browser-task', roomId,
      title: 'Recover retained work', acceptance: 'Inspect before release', status: 'claimed', generation: 1,
      scopePaths: ['README.md'], dependsOn: [], profileId: 'fixture-profile' });
    runtime.core.store.put('attempt', id, { id, roomId, taskId: 'browser-task', seatId: seat.id,
      status: 'quarantined', generation: 1, leaseExpiresAt: 0, wallDeadline: 0, resourceId: id, path, dependencies: [] });
    runtime.core.store.put('resource', id, { id, roomId, status: 'quarantined' });
    runtime.core.store.append(roomId, 'attempt.quarantined', 'fixture', { attemptId: id });
    const human = runtime.core.store.get<{ principalId: string }>('identity', 'human')!;
    runtime.core.store.put('command', human.principalId + ':task_submit:browser-' + id, { hash: 'browser-fixture', status: 'working',
      startedAt: Date.now() - 90000, args: { roomId, attemptId: id } });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ attemptId: id }));
    return;
  }
  // This runtime runs no turns, so two checkpoints are recorded on a real claimed attempt the way completed turns record them.
  if (request.method === 'POST' && requestUrl.pathname === '/checkpoints') {
    const store = runtime.core.store;
    const { room, attempt } = await claimedAttempt(requestUrl.searchParams.get('title') ?? 'Checkpoint room', { 'README.md': 'Foundation\n' }, ['notes.txt']);
    const checkpoints = checkpointStore(store, dir), base = JSON.parse(await readFile(String(attempt.basePath), 'utf8')) as Snapshot;
    for (const [file, text] of [['README.md', 'First turn\n'], ['notes.txt', 'Second turn\n']]) {
      await writeFile(join(String(attempt.path), file), text);
      const at = store.get<Attempt>('attempt', String(attempt.id))!, current = await attemptTree(at.path, []), turnId = crypto.randomUUID();
      const { record } = await checkpoints.prepare(at, turnId, current, base);
      store.put('checkpoint', record.id, record);
      store.put('attempt', at.id, { ...at, status: 'completed', treeDigest: current.digest, checkpointSeq: record.seq, leaseExpiresAt: Date.now() + 1800000 });
      store.append(String(room.id), 'checkpoint.recorded', 'runtime', { attemptId: at.id, turnId, checkpoint: record.seq, treeDigest: current.digest,
        newBytes: record.newBytes, pruned: [] });
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id, attemptId: attempt.id }));
    return;
  }
  // A submission with passing checks, ready for the owner's review.
  if (request.method === 'POST' && requestUrl.pathname === '/review') {
    const { room, attempt, call } = await claimedAttempt(requestUrl.searchParams.get('title') ?? 'Review room',
      { 'README.md': 'one\ntwo\nthree\n', 'old.txt': 'gone\n' }, []);
    await writeFile(join(String(attempt.path), 'README.md'), 'one\nTWO\nthree\nfour\n');
    await rm(join(String(attempt.path), 'old.txt'));
    const manifest = await call('task_submit', { roomId: room.id, attemptId: attempt.id });
    await call('verification_request', { roomId: room.id, manifestId: manifest.id });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id, manifestId: manifest.id }));
    return;
  }
  // The review room's submission is sent back and a second one made, so the task shows a newer manifest.
  if (request.method === 'POST' && requestUrl.pathname === '/resubmit') {
    const owner = humanIdentity(runtime), roomId = String(requestUrl.searchParams.get('roomId'));
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    await call('review_submit', { roomId, manifestId: requestUrl.searchParams.get('manifestId'), verdict: 'reject', reason: 'Fixture rework' });
    const worker = runtime.core.store.list<Seat>('seat', { roomId }).find((s) => s.name === 'Worker')!;
    const attempt = await call('task_claim', { roomId, taskId: 'iterate', seatId: worker.id });
    await writeFile(join(String(attempt.path), 'README.md'), 'one\ntwo\nthree\nRESUBMITTED\n');
    const manifest = await call('task_submit', { roomId, attemptId: attempt.id });
    await call('verification_request', { roomId, manifestId: manifest.id });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ manifestId: manifest.id, resultDigest: manifest.resultDigest }));
    return;
  }
  // A reviewed combined candidate, ready to export.
  if (request.method === 'POST' && requestUrl.pathname === '/export') {
    const { room, attempt, call } = await claimedAttempt(requestUrl.searchParams.get('title') ?? 'Export room', { 'README.md': 'one\n' }, []);
    await writeFile(join(String(attempt.path), 'README.md'), 'two\n');
    const manifest = await call('task_submit', { roomId: room.id, attemptId: attempt.id });
    await call('verification_request', { roomId: room.id, manifestId: manifest.id });
    await call('review_submit', { roomId: room.id, manifestId: manifest.id, verdict: 'accept', reason: 'Reviewed exact change' });
    const candidate = await call('integration_prepare', { roomId: room.id, repoId: attempt.repoId, manifestIds: [manifest.id],
      profileId: attempt.profileId });
    await call('candidate_review', { roomId: room.id, candidateId: candidate.id, reason: 'Reviewed combined checks' });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id, candidateId: candidate.id }));
    return;
  }
  // A room whose managed agent has asked to import a conversation excerpt, waiting for the owner.
  if (request.method === 'POST' && requestUrl.pathname === '/context-request') {
    const owner = humanIdentity(runtime);
    const call = (actor: Actor, name: string, args: ToolArgs) => runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const room = await call(owner, 'room_create', { title: requestUrl.searchParams.get('title') ?? 'Context room', objective: 'Use imported context' });
    const seat = await call(owner, 'seat_add', { roomId: room.id, name: 'Planner', product: 'codex', mode: 'managed' });
    await call({ kind: 'agent', principalId: String(seat.principalId), ownerId: owner.ownerId }, 'session_context_import', { roomId: room.id,
      title: 'Agent notes', summary: 'Cache decisions from my chat', product: 'codex',
      excerpt: 'User: plan the cache\nAgent: use write-through. api_key=sk-fixture-secret-12345' });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id }));
    return;
  }
  // A room whose host has proposed a pin, waiting for the owner.
  if (request.method === 'POST' && requestUrl.pathname === '/pin-proposal') {
    const owner = humanIdentity(runtime);
    const call = (actor: Actor, name: string, args: ToolArgs) => runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const room = await call(owner, 'room_create', { title: requestUrl.searchParams.get('title') ?? 'Thread room', objective: 'Design the storage layer' });
    const host = await call(owner, 'seat_add', { roomId: room.id, name: 'Host', product: 'claude', mode: 'polling', role: 'host' });
    await call({ kind: 'agent', principalId: String(host.principalId), ownerId: owner.ownerId }, 'context_pin',
      { roomId: room.id, text: 'Keep migrations reversible' });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id }));
    return;
  }
  // A room with a polling host and a managed worker whose turn is running, recorded directly since this runtime runs no turns.
  if (request.method === 'POST' && requestUrl.pathname === '/barge') {
    const owner = humanIdentity(runtime), store = runtime.core.store;
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const room = await call('room_create', { title: requestUrl.searchParams.get('title') ?? 'Barge room', objective: 'Steer the work' });
    const host = await call('seat_add', { roomId: room.id, name: 'Host', product: 'claude', mode: 'polling', role: 'host' });
    const worker = await call('seat_add', { roomId: room.id, name: 'Worker', product: 'codex', mode: 'managed' });
    await call('seat_consent', { roomId: room.id, seatId: worker.id, consent: true });
    const turn = { id: crypto.randomUUID(), roomId: String(room.id), seatId: String(worker.id), prompt: 'Build the store', requestedBy: owner.principalId,
      status: 'running', createdAt: Date.now(), startedAt: Date.now(), sessionId: 'browser-native-fixture',
      policyVersion: Number(store.get<Room>('room', String(room.id))!.policyVersion) };
    store.put('turn', turn.id, turn);
    store.append(String(room.id), 'turn.queued', owner.principalId, { ...turn, status: 'queued' });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id, hostPrincipal: host.principalId }));
    return;
  }
  if (request.method === 'POST' && requestUrl.pathname === '/inbox') {
    const roomId = requestUrl.searchParams.get('roomId') ?? '', principalId = requestUrl.searchParams.get('principal') ?? '';
    const result = await runtime.core.dispatch({ kind: 'agent', principalId, ownerId: humanIdentity(runtime).ownerId }, 'room_inbox', { roomId });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(result));
    return;
  }
  // A stalled coding attempt with one checkpoint, a second managed seat to hand it to, and an unanswered request.
  if (request.method === 'POST' && requestUrl.pathname === '/handover') {
    const store = runtime.core.store;
    const { room, attempt, call } = await claimedAttempt(requestUrl.searchParams.get('title') ?? 'Handover room', { 'README.md': 'Foundation\n' }, []);
    const replacement = await call('seat_add', { roomId: room.id, name: 'Replacement', product: 'cursor', mode: 'managed' });
    await call('seat_consent', { roomId: room.id, seatId: replacement.id, consent: true });
    await writeFile(join(String(attempt.path), 'README.md'), 'Turn one\n');
    const at = store.get<Attempt>('attempt', String(attempt.id))!, current = await attemptTree(at.path, []);
    const base = JSON.parse(await readFile(String(attempt.basePath), 'utf8')) as Snapshot;
    const { record } = await checkpointStore(store, dir).prepare(at, crypto.randomUUID(), current, base);
    store.put('checkpoint', record.id, record);
    store.put('attempt', at.id, { ...at, status: 'quarantined', treeDigest: current.digest, checkpointSeq: record.seq, processStoppedAt: Date.now() });
    const worker = store.list<Seat>('seat', { roomId: String(room.id) }).find((s) => s.name === 'Worker')!;
    // The turn that left the attempt locked: it ran, failed, and its process stop was confirmed afterwards.
    const turnId = crypto.randomUUID(), began = Date.now() - 60000;
    store.put('turn', turnId, { id: turnId, roomId: room.id, seatId: worker.id, attemptId: at.id, prompt: 'Change the readme', status: 'failed',
      failure: 'quota_exhausted', error: 'Usage limit reached', createdAt: began, startedAt: began, dispatchBoundaryAt: began, sessionId: 'fixture',
      policyVersion: room.policyVersion });
    await call('room_post', { roomId: room.id, text: 'Which index should we add?', mentions: [{ seatId: worker.id, intent: 'question' }] });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id }));
    return;
  }
  // Discussion rooms in the order given, the first holding enough messages to scroll its catalogue.
  if (request.method === 'POST' && requestUrl.pathname === '/rooms') {
    const owner = humanIdentity(runtime), { titles = [], messages = 0 } = await body(request) as { titles?: string[]; messages?: number };
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const ids: string[] = [];
    for (const title of titles) ids.push(String((await call('room_create', { title, objective: 'Fixture room' })).id));
    for (let i = 1; i <= messages; i++) await call('room_post', { roomId: ids[0], text: 'Filler message ' + i });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ids }));
    return;
  }
  // A message the open browser did not send, so it reaches the page only through the event stream or a refresh.
  if (request.method === 'POST' && requestUrl.pathname === '/post') {
    const { roomId, text } = await body(request) as { roomId: string; text: string };
    await runtime.core.dispatch(humanIdentity(runtime), 'room_post', { roomId, text, clientKey: crypto.randomUUID() });
    response.writeHead(204).end();
    return;
  }
  // Two threads, a question in Thread B, its answer in Thread A, and an unthreaded note far enough up to need scrolling.
  if (request.method === 'POST' && requestUrl.pathname === '/jumps') {
    const owner = humanIdentity(runtime);
    const call = (actor: Actor, name: string, args: ToolArgs) => runtime.core.dispatch(actor, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<ToolArgs>;
    const room = await call(owner, 'room_create', { title: requestUrl.searchParams.get('title') ?? 'Jump room', objective: 'Move between threads' });
    const worker = await call(owner, 'seat_add', { roomId: room.id, name: 'Worker', product: 'claude', mode: 'polling' });
    const a = await call(owner, 'thread_create', { roomId: room.id, title: 'Thread A' });
    const b = await call(owner, 'thread_create', { roomId: room.id, title: 'Thread B' });
    const question = await call(owner, 'room_post', { roomId: room.id, threadId: b.id, text: 'Which table owns the index?',
      mentions: [{ seatId: worker.id, intent: 'question' }] });
    await call(owner, 'room_post', { roomId: room.id, text: 'Unthreaded fixture note' });
    for (let i = 1; i <= 24; i++) await call(owner, 'room_post', { roomId: room.id, text: 'Filler message ' + i });
    await call({ kind: 'agent', principalId: String(worker.principalId), ownerId: owner.ownerId }, 'room_post',
      { roomId: room.id, threadId: a.id, text: 'The rooms table owns it', replyToId: question.id });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ roomId: room.id }));
    return;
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
};
process.once('SIGINT', () => void close());
process.once('SIGTERM', () => void close());
