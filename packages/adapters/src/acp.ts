import * as acp from '@agentclientprotocol/sdk';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { launch } from './process.js';
import { ConveroomError, type AppliedProfile, type Product, type SeatProfile } from '../../shared/src/contracts.js';
import { PRODUCT_PROFILES } from '../../shared/src/products.js';
import { redactPublic } from '../../store/src/index.js';
import { MANAGED_TOOLS, type ManagedMcp } from '../../mcp/src/managed.js';
import type { ManagedSession, PermissionHandler } from './index.js';
import { tokenUsage } from './usage.js';
import { mountAcpWorkspace } from './acp-workspace.js';
import { hasLevels, offers, resolveEffort, unsupported, type Offered } from './profile.js';

// Positive evidence that a prompt never began executing; any other failure after sending leaves its outcome unknown.
export const notStarted = <T extends Error>(error: T) => Object.assign(error, { notStarted: true as const });
// Evidence that a session refused at startup left no native process running.
export const stopped = (error: unknown, confirmed: boolean) => confirmed && error instanceof Error ? Object.assign(error, { stopped: true as const }) : error;
// JSON-RPC refusals of the request itself; -32000 is ACP's authentication-required code.
const REFUSED = new Set([-32700, -32600, -32601, -32602, -32000]);
// -32800 is an agent aborting the request, which some agents send instead of a cancelled stop reason.
function promptFailure(error: unknown): never {
  const code = (error as { code?: unknown }).code;
  if (code === -32800) throw new ConveroomError('cancelled', 'Vendor confirmed cancellation');
  throw typeof code === 'number' && REFUSED.has(code) ? notStarted(error as Error) : error;
}

export async function bounded<T>(request: Promise<T>, ms: number, what?: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([request, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConveroomError('protocol_timeout', 'Native protocol request timed out' + (what ? ': ' + what : ''))), ms);
    })]);
  } finally { clearTimeout(timer); }
}
// Names the startup request a vendor refused or left unanswered; the vendor's own message alone rarely says.
async function step<T>(what: string, request: Promise<T>, ms: number): Promise<T> {
  try { return await bounded(request, ms, what); }
  catch (error) {
    if (error instanceof Error && !(error instanceof ConveroomError)) error.message = what + ': ' + error.message;
    throw error;
  }
}

// Native login method IDs these vendors document; selecting one refuses API-key authentication.
export const NATIVE_AUTH: Partial<Record<Product, string>> = { grok: 'cached_token', antigravity: 'oauth-personal', cursor: 'cursor_login' };
// Antigravity starts a session on the sign-in its CLI already has, and its authenticate call opens a browser sign-in even then
// (seen live with agy 1.5.22). So no authenticate call is made, and the session must report a Google account plan instead.
export const SESSION_SIGN_IN: ReadonlySet<Product> = new Set(['antigravity']);
// Cursor's cursor_login opens a browser sign-in when its CLI has none, which takes a person more than the usual 30 seconds (seen live, R44).
export const signInWait = (product: Product) => (product === 'cursor' ? 300000 : 30000);
export const signInUnfinished = (product: Product, ms: number) => new ConveroomError('authentication',
  `${PRODUCT_PROFILES[product].label} did not finish its sign-in (authenticate) within ${ms >= 60000 ? ms / 60000 + ' minutes' : ms / 1000 + ' seconds'}. ` +
  'If a sign-in opened in your browser, finish it there, or sign in with its own CLI, then try again.');
// Cursor saves a model or effort chosen over ACP as the owner's own default, in its settings folder (seen live with 2026.12.23). A session that is
// given one gets a copy of the files it keeps there; the owner's MCP servers, hooks and plugins are read from their home folder either way.
const CURSOR_SETTINGS = ['cli-config.json', 'acp-config.json', 'permissions.json'];
export async function cursorSettings(env: NodeJS.ProcessEnv) {
  const { CURSOR_CONFIG_DIR: named, XDG_CONFIG_HOME: xdg } = { ...process.env, ...env };
  const own = named?.trim() || (xdg?.trim() ? join(xdg, 'cursor') : join(homedir(), '.cursor')), copy = await mkdtemp(join(tmpdir(), 'converoom-cursor-'));
  const remove = () => rm(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
  try {
    // A file that is there and cannot be copied stops the session: the owner's permission rules are among them.
    for (const name of CURSOR_SETTINGS) await copyFile(join(own, name), join(copy, name)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  } catch (error) { await remove(); throw stopped(notStarted(error as Error), true); }
  return { env: { ...env, CURSOR_CONFIG_DIR: copy }, remove };
}
// The plan such a session reports. An API key session has no account plan to report.
export const accountPlan = (session: { _meta?: unknown }) => {
  const plan = (session._meta as { antigravity?: { tier?: unknown } } | null | undefined)?.antigravity?.tier;
  return !!plan && typeof plan === 'object';
};

// An agent can ask before it calls a tool on the MCP server Converoom gave it. Those are the seat's own room tools: the owner's
// approval of the turn covers them and the daemon holds the bridge to this turn's room, so the answer is yes without asking.
// Only the name mcp_<server>_<tool>, with one or two underscores, is recognised (toolCall.name, seen live from agy 1.5.22), and
// Cursor's title <server>-<tool>: <tool>, which comes with no name (seen live from Cursor's agent 2026.07.23).
export function ownRoomTool(toolCall: unknown, server: string): boolean {
  const call = (toolCall ?? {}) as { name?: unknown; title?: unknown; kind?: unknown; locations?: unknown };
  const named = typeof call.name === 'string' ? call.name : typeof call.title === 'string' ? call.title : '';
  const prefix = ['mcp__' + server + '__', 'mcp_' + server + '_'].find((p) => named.startsWith(p));
  const [tool, again, ...more] = named.startsWith(server + '-') ? named.slice(server.length + 1).split(': ') : [];
  const own = prefix ? named.slice(prefix.length) : tool !== undefined && !more.length && (again === undefined || again === tool) ? tool : undefined;
  return own !== undefined && MANAGED_TOOLS.has(own) && (call.kind == null || call.kind === 'other')
    && !(Array.isArray(call.locations) && call.locations.length);
}

const READ_ONLY_MODES = ['ask', 'plan', 'planner', 'read-only'];
const KINDS = { model: { category: 'model', ids: ['model'] }, effort: { category: 'thought_level', ids: ['thought_level', 'reasoning_effort', 'effort'] } };
// Some of Cursor's models have a thinking switch in the same category as the effort, so an effort must have levels.
export const optionFor = (options: acp.SessionConfigOption[], kind: keyof typeof KINDS) =>
  options.find((o) => o.type === 'select' && (o.category === KINDS[kind].category || KINDS[kind].ids.includes(o.id)) && (kind === 'model' || hasLevels(choices(o))));
export const choices = (o: acp.SessionConfigOption): Offered[] => o.type !== 'select' ? [] : (o.options as Array<acp.SessionConfigSelectOption | acp.SessionConfigSelectGroup>)
  .flatMap((v) => 'group' in v ? v.options : [v]).map((v) => ({ value: v.value, name: v.name }));

// FR-56: the agent's advertised session config options are the only source; a choice it does not offer or does not keep is refused.
async function applyProfile(connection: acp.ClientConnection, sessionId: string, product: Product, profile: SeatProfile,
  initial: acp.SessionConfigOption[]): Promise<AppliedProfile> {
  const label = PRODUCT_PROFILES[product].label;
  let options = initial;
  const choose = async (kind: keyof typeof KINDS, wanted: string, pick: (offered: Offered[]) => string | undefined) => {
    const option = optionFor(options, kind);
    if (!option) throw unsupported(`${label} offers no ${kind} choice ${kind === 'effort' && profile.model ? 'for ' + profile.model : 'to Converoom'}`);
    const offered = choices(option), value = pick(offered);
    if (!value) throw unsupported(kind === 'model'
      ? `${label} does not offer the model ${wanted}. It offers: ${offers(offered.map((o) => o.value))}`
      : `${label} does not offer ${wanted} effort. It offers: ${offers(offered.map((o) => o.value))}`);
    if (option.currentValue !== value)
      options = (await bounded(connection.agent.request(acp.methods.agent.session.setConfigOption, { sessionId, configId: option.id, value }), 30000)).configOptions;
    const kept = optionFor(options, kind)?.currentValue;
    if (kept !== value) throw unsupported(`${label} kept ${kind} ${String(kept)} instead of ${value}`);
  };
  if (profile.model) await choose('model', profile.model, (offered) => offered.find((o) => o.value === profile.model || o.name === profile.model)?.value);
  if (profile.effort) await choose('effort', profile.effort, (offered) => resolveEffort(profile.effort!, offered));
  const model = optionFor(options, 'model')?.currentValue, effort = optionFor(options, 'effort')?.currentValue;
  return { ...(typeof model === 'string' ? { model } : {}), ...(typeof effort === 'string' ? { effort } : {}) };
}

export async function startAcp(
  product: Product, entry: { command: string; args: string[] }, cwd: string,
  onPermission: PermissionHandler, env: NodeJS.ProcessEnv, readOnly: boolean, mcp?: ManagedMcp, profile?: SeatProfile,
): Promise<ManagedSession> {
  let id = '', reply = '', replyBytes = 0, active = false, closed = false, cancelled = false, usage: ReturnType<typeof tokenUsage>;
  // Text an agent writes before a tool call and after it are separate paragraphs; Cursor's ran together live (R48).
  let toolSinceText = false;
  const client = acp.client({ name: 'converoom' })
    .onRequest(acp.methods.client.session.requestPermission, async (ctx) => {
      if (!active || ctx.params.sessionId !== id || closed || cancelled)
        return { outcome: { outcome: 'cancelled' as const } };
      const allowed = (!!mcp && ownRoomTool(ctx.params.toolCall, mcp.name)) || await onPermission(redactPublic({ ...ctx.params }));
      if (!active || closed || cancelled) return { outcome: { outcome: 'cancelled' as const } };
      const option = ctx.params.options.find((o) => o.kind === (allowed ? 'allow_once' : 'reject_once'));
      return option ? { outcome: { outcome: 'selected' as const, optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' as const } };
    })
    .onNotification(acp.methods.client.session.update, (ctx) => {
      const u = ctx.params.update;
      if (active && ctx.params.sessionId === id && u.sessionUpdate === 'tool_call') toolSinceText = true;
      if (active && ctx.params.sessionId === id && u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text') {
        const text = toolSinceText && reply.trim() && !/\n\s*$/.test(reply) ? '\n\n' + u.content.text : u.content.text;
        toolSinceText = false;
        replyBytes += Buffer.byteLength(text, 'utf8');
        if (replyBytes > 1048576) {
          connection.close(new ConveroomError('output_limit', 'Native public response exceeded 1 MiB'));
          child.kill();
        } else reply += text;
      }
    });
  const workspace = await mountAcpWorkspace(client, cwd, !readOnly, async (sessionId, scope) => {
    const current = () => active && !closed && !cancelled && sessionId === id;
    if (!current()) throw new ConveroomError('client_scope', 'Client request does not belong to an active coding prompt');
    if (scope && !await onPermission(redactPublic({ sessionId, ...scope })))
      throw new ConveroomError('permission_denied', 'Workspace client request was denied');
    if (!current()) throw new ConveroomError('client_scope', 'Client request approval is no longer active');
  }, env);
  const settings = product === 'cursor' && (profile?.model || profile?.effort) ? await cursorSettings(env) : undefined;
  const child = launch(entry.command, entry.args, cwd, settings?.env ?? env);
  child.stderr.resume();
  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );
  const connection = client.connect(stream);
  child.once('error', (error) => connection.close(error));
  child.once('close', () => connection.close(new ConveroomError('vendor_disconnected', 'Native process disconnected')));
  const close = async () => {
    closed = true; active = false; connection.close(); child.kill();
    const agentStopped = await new Promise<boolean>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      const timer = setTimeout(() => resolve(false), 5000);
      child.once('close', () => { clearTimeout(timer); resolve(true); });
    });
    await settings?.remove();
    return await workspace.stop() && agentStopped;
  };
  try {
    const initParams: acp.InitializeRequest = {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientInfo: { name: 'converoom', version: '0.7.2' }, clientCapabilities: { ...workspace.capabilities,
        // Without this Cursor offers no effort (seen live with 2026.12.23). Its documentation does not name it, so a model alone goes without.
        ...(product === 'cursor' && profile?.effort ? { _meta: { parameterizedModelPicker: true } } : {}) },
    };
    const init = await step('initialize', connection.agent.request(acp.methods.agent.initialize, initParams), 60000);
    if (init.protocolVersion !== acp.PROTOCOL_VERSION)
      throw new ConveroomError('protocol_version', 'Native agent negotiated an incompatible ACP version');
    const methodId = NATIVE_AUTH[product];
    if (methodId) {
      const method = init.authMethods?.find((m) => m.id === methodId && !('type' in m && m.type === 'terminal'));
      if (!method) throw new ConveroomError('subscription_required', 'Native ' + methodId + ' authentication is required; API authentication is disabled', 403);
      if (!SESSION_SIGN_IN.has(product)) await step('authenticate', connection.agent.request(acp.methods.agent.authenticate, {
        methodId, ...(product === 'grok' ? { _meta: { headless: true } } : {}),
      }), signInWait(product)).catch((error: unknown) => {
        throw error instanceof ConveroomError && error.code === 'protocol_timeout' ? signInUnfinished(product, signInWait(product)) : error;
      });
    }
    const sessionParams: acp.NewSessionRequest = {
      cwd, mcpServers: mcp ? [{ name: mcp.name, command: mcp.command, args: mcp.args, env: mcp.env }] : [],
    };
    const session = await step('session/new', connection.agent.request(acp.methods.agent.session.new, sessionParams), 30000);
    id = session.sessionId;
    if (SESSION_SIGN_IN.has(product) && !accountPlan(session))
      throw new ConveroomError('subscription_required', PRODUCT_PROFILES[product].label + ' did not report a Google account plan for this session. ' +
        'Sign in with your Google account in its own CLI; managed sessions do not use API keys', 403);
    const mode = session.modes?.availableModes.find((m) => READ_ONLY_MODES.includes(m.id));
    if (readOnly && mode) await step('session/set_mode', connection.agent.request(acp.methods.agent.session.setMode, {
      sessionId: id, modeId: mode.id,
    }), 30000);
    let options = session.configOptions ?? [];
    // OpenCode offers its plan mode as a session config option instead of an ACP mode.
    const modeOption = readOnly && !mode ? options.find((o) => o.type === 'select' && (o.category === 'mode' || o.id === 'mode')) : undefined;
    const readOnlyValue = modeOption && choices(modeOption).find((c) => READ_ONLY_MODES.includes(c.value))?.value;
    if (modeOption && readOnlyValue && modeOption.currentValue !== readOnlyValue)
      options = (await step('session/set_config_option', connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: id, configId: modeOption.id, value: readOnlyValue,
      }), 30000)).configOptions;
    // OpenCode can be signed in to any provider, so its turn always records the provider and model it started with.
    const applied = profile || product === 'opencode' ? await applyProfile(connection, id, product, profile ?? {}, options) : undefined;
    return {
      id, product, ...(applied ? { profile: applied } : {}), capabilities: ['prompt', 'cancel', ...(!readOnly ? ['client-files', 'client-terminal'] : [])],
      prompt: async (text) => {
        if (closed) throw notStarted(new ConveroomError('vendor_disconnected', 'Native session is closed'));
        if (active) throw notStarted(new ConveroomError('session_busy', 'A native prompt is already running'));
        reply = ''; replyBytes = 0; active = true; cancelled = false; usage = undefined; toolSinceText = false;
        try {
          const result = await bounded(connection.agent.request(acp.methods.agent.session.prompt, {
            sessionId: id, prompt: [{ type: 'text', text }],
          // The runtime stops a turn at the room's own limit; this only bounds a prompt that nothing else is timing.
          }).catch(promptFailure), 86400000);
          // ACP's prompt response may carry the turn's tokens (unstable in ACP 1.7). The runtime starts a session for each turn, so they are that turn's.
          const counts = result.usage;
          if (counts) usage = tokenUsage({ input: counts.inputTokens, output: counts.outputTokens, total: counts.totalTokens, thought: counts.thoughtTokens,
            cacheRead: counts.cachedReadTokens, cacheWrite: counts.cachedWriteTokens });
          if (result.stopReason === 'cancelled') throw new ConveroomError('cancelled', 'Vendor confirmed cancellation');
          if (result.stopReason !== 'end_turn')
            throw new ConveroomError('vendor_turn_failed', 'Native turn stopped: ' + result.stopReason);
          return redactPublic(reply);
        } finally { active = false; await workspace.stop(); }
      },
      usage: () => usage,
      cancel: async () => {
        if (active && !closed) { cancelled = true; await connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: id }); }
        await workspace.stop();
      },
      close,
    };
  } catch (error) { throw stopped(error, await close()); }
}
