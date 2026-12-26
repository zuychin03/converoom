import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConveroomError,
  type Actor,
  type Product,
  type Room,
  type RoomResult,
  type Runtime,
  type Seat,
  type Turn,
  type ToolArgs,
  ENDED_ROOMS,
} from '../../../packages/shared/src/contracts.js';
import { TOOL_DEFINITIONS, removedTool, validateToolArgs } from '../../../packages/mcp/src/tools.js';
import { redactTransport } from '../../../packages/store/src/index.js';
import { earlierStore } from '../../../packages/store/src/open.js';
import { lastBackup } from '../../../packages/store/src/backup.js';
import { MANAGED_TOOLS, type ManagedScope } from '../../../packages/mcp/src/managed.js';
import { SHARED_READS, SHARED_WRITES } from '../../../packages/core/src/membership.js';
import { READ_COMMANDS } from '../../../packages/core/src/index.js';
import { artefactMetadata } from '../../../packages/core/src/shared-artefacts.js';
import { installationAuthority } from '../../../packages/core/src/audit.js';
import type { SharedArtefact } from '../../../packages/shared/src/contracts.js';
import { hash, humanIdentity, issueBridgeCredential, revokeBridgeCredential, secret } from './bridges.js';
import { latestDiscovery } from '../../cli/src/discovery.js';
import { restoreCommand } from '../../cli/src/support.js';
import { preferencesFor, teamsFor } from '../../../packages/core/src/preferences.js';
import { pagePolicy } from './pages.js';
import { createWakeHub, SESSION_ID } from './wakes.js';
import { createOpenCodeServer } from './opencode.js';
import { createCursorHolds, cursorConversation } from './cursor.js';
import { OPENCODE_SESSION } from '../../../packages/core/src/attachments.js';
export { humanIdentity, issueBridgeCredential, ownerIdentity, revokeBridgeCredential } from './bridges.js';

export const VERSION = '0.7.2';
const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
// Each of these is refused before the command writes anything.
const UNCOMMITTED = ['invalid_argument', 'unknown_command', 'unauthorised', 'invalid_csrf', 'human_session_required', 'budget_exhausted',
  'wake_stream_unavailable'];
const outcome = (name: string, args: ToolArgs) => ({ committed: !READ_COMMANDS.has(name), retrySafe: READ_COMMANDS.has(name) ||
  (typeof args.clientKey === 'string' && TOOL_DEFINITIONS.some((t) => t.name === name) && name !== 'room_open') });
export function redact(value: unknown): unknown {
  return redactTransport(value);
}
const installation = {
  profiles: 'profile',
  repos: 'repo',
  resources: 'resource',
  settings: 'setting',
  contextRequests: 'context_request',
  remoteConnections: 'remote_connection',
  remoteProposals: 'remote_proposal',
  pushBridges: 'push_bridge',
};
const roomScoped = {
  seats: 'seat',
  interactions: 'interaction',
  turns: 'turn',
  permissions: 'permission',
  toolRules: 'tool_rule',
  tasks: 'task',
  attempts: 'attempt',
  manifests: 'manifest',
  verifications: 'verification',
  reviews: 'review',
  candidates: 'candidate',
  members: 'human_membership',
  ownerConsents: 'owner_consent',
  roundRobins: 'round_robin',
  checkpoints: 'checkpoint',
  contexts: 'session_context',
  threads: 'thread',
  pins: 'pin',
  threadSummaries: 'thread_summary',
  directives: 'directive',
  attachments: 'attachment',
  plans: 'plan',
  conductors: 'conductor',
  results: 'result',
  // P5: the seats of other owners that the conductor leaves out at present, each with the sentence the room was told.
  seatSkips: 'seat_skip',
};
const ACTIVE_TURNS = ['dispatching', 'running', 'cancelling'];
// The store reads at most 1,000 events per call.
export const ROOM_EVENT_PAGE = 1000;
// Turn, permission and interaction records are never pruned, so only the selected room's are sent; other rooms add the
// approvals waiting and the turns in flight that the shell shows across rooms.
export function snapshot(runtime: Runtime, roomId?: string, ownerId?: string): Record<string, unknown> {
  const store = runtime.core.store, room = roomId ? store.get<Room>('room', roomId) : undefined;
  const now = Date.now(), elsewhere = (row: { roomId: string }) => row.roomId !== room?.id;
  const state: Record<string, unknown> = {};
  for (const [key, kind] of Object.entries(installation)) state[key] = redact(store.list(kind));
  const scoped: Record<string, Array<{ roomId: string }>> = {};
  for (const [key, kind] of Object.entries(roomScoped)) scoped[key] = room ? store.list(kind, { roomId: room.id }) : [];
  scoped.permissions!.push(...store.list<{ roomId: string; expiresAt: number }>('permission', { status: ['pending'] })
    .filter((p) => elsewhere(p) && p.expiresAt > now));
  scoped.turns!.push(...store.list<Turn>('turn', { status: ACTIVE_TURNS }).filter(elsewhere));
  // The rooms list names the state of every conducted room, so each open room's conductor is sent, not only the selected one's.
  const open = new Set(store.list<Room>('room').filter((r) => !ENDED_ROOMS.includes(r.lifecycle)).map((r) => r.id));
  scoped.conductors!.push(...store.list<{ roomId: string }>('conductor').filter((c) => elsewhere(c) && open.has(c.roomId)));
  // What waits for the owner in the other rooms, for the rooms list: people to let in, and agents that have not confirmed a stop.
  scoped.members!.push(...store.list<{ roomId: string }>('human_membership', { status: ['pending'] }).filter((m) => elsewhere(m) && open.has(m.roomId)));
  scoped.turns!.push(...store.list<Turn>('turn', { status: ['uncertain'] }).filter((t) => elsewhere(t) && !!t.stopState));
  scoped.seats!.push(...store.list<{ roomId: string }>('seat', { status: ['degraded'] }).filter(elsewhere));
  // A room can run on for long after its result. An answer older than the page of events comes with the result itself.
  const from = room ? Math.max(0, room.seq - ROOM_EVENT_PAGE) : 0;
  scoped.results = (scoped.results as RoomResult[]).map((r) => (r.answerSeq && r.answerSeq <= from ? { ...r, text: store.events(r.roomId, r.answerSeq - 1, 1)[0]?.data.text } : r));
  for (const [key, rows] of Object.entries(scoped)) state[key] = redact(rows);
  const lastEventAt = (r: Room) => store.events(r.id, r.seq - 1, 1)[0]?.at;
  state.rooms = redact(store.list<Room>('room').map((r) => r.id === room?.id
    ? { ...r, lastEventAt: lastEventAt(r), messageCount: store.eventCount(r.id, 'message') }
    : ENDED_ROOMS.includes(r.lifecycle) ? r : { ...r, lastEventAt: lastEventAt(r) }));
  state.events = room ? redact(store.events(room.id, from, ROOM_EVENT_PAGE)) : [];
  state.discovery = latestDiscovery(runtime.dataDir);
  // `shared` is where an invitation sends the other person: the shared listener's configured origin, or null while it is off.
  // `earlier` is there while the store of a version before 0.5.0 sits in the data folder: its file name and the rooms left in it.
  // `backup` is the last backup, with the command that restores it.
  const earlier = earlierStore(store, runtime.dataDir), backup = lastBackup(store, runtime.dataDir);
  state.about = { version: VERSION, dataDir: resolve(runtime.dataDir), shared: runtime.core.shared ? { origin: runtime.core.shared.origin } : null,
    ...(earlier ? { earlier } : {}), ...(backup ? { backup: { ...backup, restore: restoreCommand(runtime.dataDir, backup.path) } } : {}) };
  // The caller's own defaults for new rooms and saved teams.
  state.preferences = ownerId ? redact(preferencesFor(store, ownerId)) : [];
  state.teams = ownerId ? redact(teamsFor(store, ownerId)) : [];
  state.sharedArtefacts = room ? store.list<SharedArtefact>('shared_artefact', { roomId: room.id }).map(artefactMetadata) : [];
  state.invitations = room ? store.list<Record<string, unknown>>('invitation', { roomId: room.id }).map((row) => {
    const { codeHash: _hash, ...metadata } = row; return metadata;
  }) : [];
  return state;
}
export interface ServerOptions {
  port?: number;
  pairingCode?: string;
  pairingExpiresAt?: number;
  controlToken?: string;
  onPairingCode?: (code: string, expiresAt: number) => void;
  uiDir?: string;
  onStop?: () => Promise<void>;
  // Test override for the wake hub's tick; 0 stops its timer.
  wakeTickMs?: number;
  opencodeReadyMs?: number;
}
export async function createServer(
  runtime: Runtime,
  options: ServerOptions = {},
): Promise<{ app: FastifyInstance; url: string; close(): Promise<void> }> {
  const app = Fastify({ logger: false, bodyLimit: 65536, requestTimeout: 35000 });
  const human = humanIdentity(runtime);
  let pairing = options.pairingCode ?? secret();
  let pairingExpiresAt = options.pairingExpiresAt ?? Date.now() + 300000;
  let pairingUsed = false;
  let url = '';
  const sessions = new Map<string, { csrf: string; expiresAt: number }>();
  const rates = new Map<string, { at: number; count: number }>();
  const streams = new Set<() => void>();
  const opencode = createOpenCodeServer(runtime.core.store, runtime.dataDir, { readyMs: options.opencodeReadyMs });
  const cursor = createCursorHolds(runtime.core.store);
  const wakes = createWakeHub(runtime.core.store, options.wakeTickMs, opencode, cursor);
  const browserOrigin = (request: FastifyRequest, required: boolean) => {
    if (
      (required && !request.headers.origin) ||
      (request.headers.origin && request.headers.origin !== url)
    )
      throw new ConveroomError('invalid_origin', 'Browser origin rejected', 403);
    if (
      request.headers['sec-fetch-site'] &&
      !['same-origin', 'none'].includes(String(request.headers['sec-fetch-site']))
    )
      throw new ConveroomError('invalid_origin', 'Browser origin rejected', 403);
  };
  const sessionCookie = (request: FastifyRequest) => String(request.headers.cookie ?? '')
    .split(';')
    .map((s) => s.trim())
    .find((s) => s.startsWith('converoom_session='))
    ?.slice(18);
  // Every local client is loopback, so buckets key on the agent credential or browser session, not the address.
  const requester = (request: FastifyRequest) => {
    const auth = String(request.headers.authorization ?? ''), cookie = sessionCookie(request);
    const bridge = auth.startsWith('Bearer ') ? runtime.core.store.get<Actor>('bridge', hash(auth.slice(7))) : undefined;
    if (bridge?.principalId) return 'agent:' + bridge.principalId;
    return cookie && sessions.has(hash(cookie)) ? 'browser:' + hash(cookie) : 'anonymous';
  };
  const humanSession = (request: FastifyRequest, mutation = false) => {
    browserOrigin(request, mutation);
    const cookie = sessionCookie(request);
    const session = cookie ? sessions.get(hash(cookie)) : undefined;
    if (!session || session.expiresAt <= Date.now())
      throw new ConveroomError(
        'unauthorised',
        'Your session has ended. Pair this browser again',
        401,
      );
    if (mutation && !equal(String(request.headers['x-csrf-token'] ?? ''), session.csrf))
      throw new ConveroomError('invalid_csrf', 'Reload this page, then try again', 403);
    return session;
  };
  const localAuth = (request: FastifyRequest) => {
    browserOrigin(request, false);
    if (
      !options.controlToken ||
      !equal(String(request.headers.authorization ?? ''), `Bearer ${options.controlToken}`)
    )
      throw new ConveroomError('unauthorised', 'Local control credential required', 401);
  };
  app.addHook('onRequest', async (request, reply) => {
    reply
      .header('content-security-policy', pagePolicy(request.url))
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'no-store');
    if (request.headers.host !== new URL(url).host)
      throw new ConveroomError('invalid_host', 'Host rejected', 403);
    const rateKey = `${requester(request)}:${request.url.split('?')[0]}`;
    const prior = rates.get(rateKey);
    const rate = prior && prior.at > Date.now() - 60000 ? prior : { at: Date.now(), count: 0 };
    rates.set(rateKey, rate);
    if (++rate.count > (request.url.startsWith('/api/pair') ? 10 : 240))
      throw new ConveroomError('rate_limited', 'Too many requests. Try again in one minute.', 429);
    if (rates.size > 1000)
      for (const [key, value] of rates) if (value.at < Date.now() - 60000) rates.delete(key);
  });
  app.setErrorHandler((error: Error & { statusCode?: number; committed?: boolean | null; retrySafe?: boolean }, _request, reply) => {
    const known = error instanceof ConveroomError;
    const status = known
      ? error.status
      : error.statusCode === 413
        ? 413
        : error.statusCode === 400
          ? 400
          : 500;
    reply
      .code(status)
      .send({
        error: {
          code: known
            ? error.code
            : status === 413
              ? 'payload_too_large'
              : status === 400
                ? 'invalid_argument'
                : 'internal_error',
          message: known
            ? error.message
            : status === 500
              ? 'Something went wrong inside Converoom. Try again, and if it comes back, run converoom doctor.'
              : 'Invalid request',
          committed: error.committed ?? (known && UNCOMMITTED.includes(error.code) ? false : null),
          retrySafe: error.retrySafe ?? (status === 413 || (known && UNCOMMITTED.includes(error.code))),
        },
      });
  });
  app.get('/health', async () => ({ name: 'converoom', version: VERSION, pid: process.pid }));
  app.post<{ Body: { code?: unknown } }>('/api/pair', async (request, reply) => {
    browserOrigin(request, true);
    if (
      pairingUsed ||
      Date.now() >= pairingExpiresAt ||
      typeof request.body?.code !== 'string' ||
      !equal(request.body.code, pairing)
    )
      throw new ConveroomError('invalid_pairing', 'This pairing code is wrong or has expired', 401);
    pairingUsed = true;
    const cookie = secret();
    const csrf = secret();
    const expiresAt = Date.now() + 86400000;
    sessions.set(hash(cookie), { csrf, expiresAt });
    installationAuthority(runtime.core.store, human, 'pairing.session_issued', { expiresAt });
    reply.header(
      'set-cookie',
      `converoom_session=${cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
    );
    return { paired: true };
  });
  app.get('/api/session', async (request) => ({ csrf: humanSession(request).csrf, actor: human }));
  app.get<{ Querystring: { room?: unknown } }>('/api/state', async (request) => {
    humanSession(request);
    const room = typeof request.query.room === 'string' ? request.query.room : undefined;
    return { ...snapshot(runtime, room, human.ownerId), interruptedCommands: redact(await runtime.core.dispatch(human, 'interrupted_command_list', {})) };
  });
  app.get<{ Params: { id: string }; Querystring: { before?: unknown } }>('/api/rooms/:id/events', async (request) => {
    humanSession(request);
    const room = runtime.core.store.get<Room>('room', request.params.id);
    if (!room) throw new ConveroomError('room_not_found', 'Room not found', 404);
    const before = Number(request.query.before);
    if (!Number.isInteger(before) || before < 1) throw new ConveroomError('invalid_argument', 'Expected a positive event number', 400);
    const end = Math.min(before - 1, room.seq), start = Math.max(0, end - ROOM_EVENT_PAGE);
    return { events: end > start ? redact(runtime.core.store.events(room.id, start, end - start)) : [] };
  });
  // What a person may send beside the tools. Everything else the engine dispatches itself.
  const humanCommands = new Set([
    'adapter_discover', 'adapter_update', 'adapter_sign_in', 'adapter_autoconnect',
    'room_open', 'room_pause', 'room_resume', 'room_close', 'room_barge_in', 'room_folder_open', 'room_export',
    'plan_approve', 'plan_return', 'plan_wait', 'plan_hold', 'conductor_retry', 'result_request_changes', 'result_export_anyway', 'review_skip',
    'project_check', 'folder_pick', 'preferences_set', 'team_save', 'team_delete', 'policy_update', 'export_author_update',
    'permission_grant', 'permission_deny', 'tool_forget', 'managed_stop', 'stop_confirm', 'attempt_release',
    'session_context_request_get', 'session_context_decide', 'remote_context_decide',
    'push_bridge_enable', 'push_bridge_disable', 'backup_request',
    'workspace_cleanup', 'workspace_cleanup_preview', 'interrupted_command_list', 'interrupted_command_clear',
    'remote_connection_prepare', 'remote_connection_disconnect', 'remote_connection_enable',
    'remote_refresh', 'remote_turn_accept', 'remote_turn_decline', 'remote_consent_update',
    'membership_invite', 'membership_confirm', 'membership_revoke', 'invitation_revoke', 'shared_artefact_publish',
  ]);
  const dispatch = async (request: FastifyRequest, actor: Actor) => {
    const body = request.body as { name?: unknown; args?: unknown };
    if (
      !body ||
      typeof body.name !== 'string' ||
      !body.args ||
      typeof body.args !== 'object' ||
      Array.isArray(body.args) ||
      Object.keys(body).some((k) => !['name', 'args'].includes(k))
    )
      throw new ConveroomError('invalid_argument', 'Expected a command name and arguments');
    const args = body.args as Record<string, unknown>;
    if (['principalId', 'ownerId', 'actor', 'kind'].some((k) => k in args))
      throw new ConveroomError('invalid_argument', 'Identity is supplied by the transport');
    const tool = TOOL_DEFINITIONS.find((t) => t.name === body.name);
    if (tool) validateToolArgs(body.name, args, actor.kind === 'human');
    else if (actor.kind !== 'human' || !humanCommands.has(body.name))
      throw new ConveroomError('unknown_command', removedTool(body.name) ?? 'Unsupported command');
    const result = await runtime.core.dispatch(actor, body.name, args);
    if (actor.kind === 'human' && body.name === 'remote_connection_prepare') {
      const prepared = result as ToolArgs;
      return { result: { ...redact(prepared) as ToolArgs, authorizationUrl: prepared.authorizationUrl }, committed: true, retrySafe: false };
    }
    if ((body.name === 'room_join' || body.name === 'room_panel') && result && typeof result === 'object') {
      const value = result as ToolArgs, room = body.name === 'room_panel' ? value.room as ToolArgs | null : value;
      const id = room && (room.roomId ?? room.id);
      if (typeof id === 'string') {
        const appUrl = url + '/?room=' + encodeURIComponent(id);
        // The room's own page shows what waits for the owner, so the panel's approvals link is the room link.
        return { result: redact({ ...value, appUrl, ...(body.name === 'room_panel' ? { approvalsUrl: appUrl } : {}) }),
          ...outcome(body.name, args) };
      }
    }
    return { result: redact(result), ...outcome(body.name, args) };
  };
  app.post('/api/commands', async (request) => {
    humanSession(request, true);
    return dispatch(request, human);
  });
  app.post('/api/artefacts', { bodyLimit: 3145728, onRequest: async (request) => { humanSession(request, true); } }, async (request) => {
    if ((request.body as { name?: string })?.name !== 'shared_artefact_publish') throw new ConveroomError('invalid_argument', 'Artefact publication required');
    return dispatch(request, human);
  });
  const agentPrincipal = (request: FastifyRequest) => {
    browserOrigin(request, false);
    const auth = String(request.headers.authorization ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const principal = token ? runtime.core.store.get<Actor & { scope?: ManagedScope; remoteConnectionId?: string; product?: string }>('bridge', hash(token)) : undefined;
    if (
      !principal ||
      principal.kind !== 'agent' ||
      runtime.core.store.get('revoked', principal.principalId)
    )
      throw new ConveroomError('unauthorised', 'Agent bridge credential required', 401);
    return principal;
  };
  app.post('/agent/commands', async (request) => {
    const principal = agentPrincipal(request);
    if (principal.remoteConnectionId) {
      const body = request.body as { name?: string; args?: ToolArgs };
      const result = await runtime.core.dispatch({ kind: 'agent', ownerId: principal.ownerId, principalId: principal.principalId },
        'remote_polling_dispatch', { connectionId: principal.remoteConnectionId, name: body?.name, args: body?.args ?? {} });
      return { result: redact(result), committed: SHARED_WRITES.has(String(body.name)), retrySafe: SHARED_READS.has(String(body.name)) || typeof body.args?.clientKey === 'string' };
    }
    if (principal.scope) {
      const scope = principal.scope;
      const body = request.body as { name?: string; args?: ToolArgs };
      const turn = runtime.core.store.get<Turn>('turn', scope.turnId);
      const seat = runtime.core.store.get<Seat>('seat', scope.seatId);
      const attempt = scope.attemptId ? runtime.core.store.get<ToolArgs>('attempt', scope.attemptId) : undefined;
      if (!turn || !['dispatching', 'running'].includes(turn.status) ||
        turn.roomId !== scope.roomId || turn.seatId !== scope.seatId || turn.attemptId !== scope.attemptId ||
        !seat?.consent || seat.status === 'left' || seat.principalId !== principal.principalId ||
        (scope.attemptId && (!attempt || attempt.generation !== scope.generation ||
          !['ready', 'running'].includes(String(attempt.status)) || !(Number(attempt.leaseExpiresAt) > Date.now()) ||
          runtime.core.store.get<ToolArgs>('task', scope.roomId + ':' + attempt.taskId)?.generation !== scope.generation)))
        throw new ConveroomError('unauthorised', 'Managed turn credential expired or fenced', 401);
      if (!body || !MANAGED_TOOLS.has(String(body.name)) ||
        (body.name !== 'runtime_capabilities' && body.args?.roomId !== scope.roomId) ||
        (body.args?.attemptId && body.args.attemptId !== scope.attemptId) ||
        (body.args?.seatId && body.args.seatId !== scope.seatId))
        throw new ConveroomError('managed_scope', 'Managed tools are limited to this seat and room', 403);
      if (scope.remoteConnectionId) {
        const result = await runtime.core.dispatch({ kind: 'agent', principalId: principal.principalId, ownerId: principal.ownerId },
          'remote_agent_dispatch', { connectionId: scope.remoteConnectionId, localTurnId: scope.turnId, name: body.name, args: body.args ?? {} });
        return { result: redact(result), committed: SHARED_WRITES.has(String(body.name)), retrySafe: SHARED_READS.has(String(body.name)) || typeof body.args?.clientKey === 'string' };
      }
    }
    const session = String(request.headers['x-converoom-session'] ?? '');
    const conversation = String(request.headers['x-converoom-cursor-conversation'] ?? '');
    // An OpenCode session ID counts only from an MCP process that Converoom's current OpenCode server started, and a Cursor
    // conversation only with the proof Converoom's Cursor hook adds.
    const claude = SESSION_ID.test(session) && principal.product !== 'cursor' && wakes.belongs(session, principal.principalId) ? session : undefined;
    const open = OPENCODE_SESSION.test(session) && !principal.scope && opencode.accepts(String(request.headers['x-converoom-opencode-server'] ?? ''))
      ? session : undefined;
    const chat = conversation && !principal.scope && principal.product === 'cursor'
      ? cursorConversation(options.controlToken, conversation, String(request.headers['x-converoom-cursor-proof'] ?? '')) : undefined;
    const sessionId = chat ?? claude ?? open, sessionBridge = chat ? 'cursor' as const : claude ? 'claude' as const : open ? 'opencode' as const : undefined;
    if ((request.body as { name?: unknown } | undefined)?.name === 'seat_attach' && SESSION_ID.test(session) &&
      !(claude && wakes.owns(claude, principal.principalId)))
      throw new ConveroomError('wake_stream_unavailable',
        'This session has no open Converoom wake stream. Ask again in a few seconds, or restart Claude Code if it persists', 409);
    return dispatch(request, {
      kind: 'agent',
      principalId: principal.principalId,
      ownerId: principal.ownerId,
      ...(sessionId ? { sessionId, sessionBridge } : {}),
    });
  });
  app.get('/agent/wakes', async (request, reply) => {
    const principal = agentPrincipal(request), sessionId = String(request.headers['x-converoom-session'] ?? '');
    if (principal.scope || principal.remoteConnectionId)
      throw new ConveroomError('wake_scope', 'Only a local agent connection receives wakes', 403);
    if (!SESSION_ID.test(sessionId)) throw new ConveroomError('invalid_argument', 'Wake session ID required');
    const finish = wakes.open(sessionId, principal.principalId, { write: (text) => reply.raw.write(text), close: () => reply.raw.end() });
    if (!finish) throw new ConveroomError('session_conflict', 'That wake session belongs to another connection', 409);
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-content-type-options': 'nosniff' });
    reply.raw.write(': open\n\n');
    const heartbeat = setInterval(() => reply.raw.write(': keepalive\n\n'), 15000);
    const done = () => {
      clearInterval(heartbeat);
      finish();
      streams.delete(done);
      reply.raw.end();
    };
    streams.add(done);
    request.raw.on('close', done);
  });
  app.post('/local/commands', async (request) => {
    localAuth(request);
    throw new ConveroomError('human_session_required', 'Pair a human session to issue commands', 403);
  });
  app.post<{ Body: { product: Product; remoteConnectionId?: string } }>('/local/credentials', async (request) => {
    localAuth(request);
    const issued = issueBridgeCredential(runtime, request.body.product, request.body.remoteConnectionId);
    installationAuthority(runtime.core.store, human, 'bridge.credential_issued', { principalId: issued.principalId, product: request.body.product,
      ...(issued.remoteConnectionId ? { remoteConnectionId: issued.remoteConnectionId } : {}) });
    return issued;
  });
  // The launcher's access to Converoom's OpenCode server: control token only, never a browser.
  app.post('/local/opencode', async (request) => {
    localAuth(request);
    const access = await opencode.ensure();
    return { url: access.url, key: access.key, version: access.version };
  });
  app.post('/local/opencode/status', async (request) => {
    localAuth(request);
    return opencode.status();
  });
  // Converoom's Cursor hook, which runs as the owner and reads the control token from runtime.json.
  app.post('/local/cursor/stop', async (request, reply) => {
    localAuth(request);
    const gone = new AbortController();
    reply.raw.once('close', () => gone.abort());
    return cursor.stop((request.body ?? {}) as ToolArgs, gone.signal);
  });
  app.post('/local/cursor/prompt', async (request) => {
    localAuth(request);
    return cursor.prompt((request.body ?? {}) as ToolArgs);
  });
  app.post('/local/pair', async (request) => {
    localAuth(request);
    if (!options.onPairingCode)
      throw new ConveroomError('pairing_unavailable', 'Use the code in the original start terminal', 409);
    pairing = secret().slice(0, 12);
    pairingExpiresAt = Date.now() + 300000;
    pairingUsed = false;
    installationAuthority(runtime.core.store, human, 'pairing.code_issued', { reason: 'rotation', expiresAt: pairingExpiresAt });
    options.onPairingCode(pairing, pairingExpiresAt);
    return { issued: true, expiresAt: pairingExpiresAt };
  });
  app.post('/local/stop', async (request) => {
    localAuth(request);
    setTimeout(() => void options.onStop?.(), 100);
    return { stopping: true };
  });
  app.post<{ Body: { principalId: string } }>('/local/revoke', async (request) => {
    localAuth(request);
    revokeBridgeCredential(runtime.core.store, request.body.principalId);
    return { revoked: true };
  });
  app.post<{ Body: { principalId?: unknown } }>('/local/credentials/status', async (request) => {
    localAuth(request);
    const principalId = String(request.body?.principalId ?? '');
    const issued = runtime.core.store.list<Actor>('bridge').some((credential) => credential.principalId === principalId);
    return { active: issued && !runtime.core.store.get('revoked', principalId) };
  });
  app.get('/api/events', async (request, reply) => {
    humanSession(request);
    const cursor = String(request.headers['last-event-id'] ?? '');
    let known = true;
    try {
      runtime.core.store.eventsAfter(cursor, 1);
    } catch (e) {
      if (!(e instanceof ConveroomError && e.code === 'cursor_expired')) throw e;
      known = false;
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    });
    reply.raw.flushHeaders();
    // EventSource gives up on a refused connection, so a cursor from another store gets the same resync as one lost mid-stream.
    if (!known) {
      reply.raw.end('event: resync\ndata: {"reason":"cursor_expired"}\n\n');
      return;
    }
    let lastId = cursor;
    let busy = false;
    let blocked = false;
    const emit = () => {
      if (busy || blocked || reply.raw.writableEnded || reply.raw.destroyed) return;
      busy = true;
      try {
        const page = runtime.core.store.eventsAfter(lastId, 1000);
        for (const event of page) {
          const accepted = reply.raw.write(
              `id: ${event.id}\nevent: room\ndata: ${JSON.stringify(redact(event))}\n\n`,
            );
          lastId = event.id;
          if (!accepted) {
            blocked = true;
            reply.raw.once('drain', () => { blocked = false; emit(); });
            break;
          }
        }
        if (!blocked && page.length === 1000) setImmediate(emit);
      } catch {
        reply.raw.end('event: resync\ndata: {"reason":"cursor_expired"}\n\n');
      } finally {
        busy = false;
      }
    };
    const unsubscribe = runtime.core.store.onAppend(emit);
    const heartbeat = setInterval(() => reply.raw.write(': keepalive\n\n'), 15000);
    const finish = () => {
      unsubscribe();
      clearInterval(heartbeat);
      streams.delete(finish);
      reply.raw.end();
    };
    streams.add(finish);
    request.raw.on('close', finish);
    emit();
  });
  const uiDir = options.uiDir ?? resolve(dirname(fileURLToPath(import.meta.url)), 'ui');
  if (existsSync(resolve(uiDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: uiDir,
      prefix: '/',
      index: 'index.html',
      dotfiles: 'deny',
    });
    app.setNotFoundHandler((request, reply) =>
      request.url.startsWith('/api/') ||
      request.url.startsWith('/agent/') ||
      request.url.startsWith('/local/') ||
      request.method !== 'GET'
        ? reply.code(404).send({ error: { code: 'not_found', message: 'Unknown route' } })
        : reply.sendFile('index.html'),
    );
  }
  app.addHook('onClose', async () => {
    wakes.close();
    cursor.close();
    await opencode.stop();
    for (const finish of streams) finish();
    sessions.clear();
  });
  url = await app.listen({ host: '127.0.0.1', port: options.port ?? 43123 });
  // The runtime gives this address to a chat that opened a room, in its answer and in each notice.
  runtime.url = url;
  installationAuthority(runtime.core.store, human, 'pairing.code_issued', { reason: 'startup', expiresAt: pairingExpiresAt });
  return {
    app,
    url,
    close: async () => {
      wakes.close();
      cursor.close();
      await opencode.stop();
      for (const finish of streams) finish();
      await app.close();
    },
  };
}
