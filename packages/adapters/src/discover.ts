import * as acp from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { executable, launch, run } from './process.js';
import { RpcPeer } from './rpc.js';
import { NATIVE_AUTH, SESSION_SIGN_IN, accountPlan, bounded, choices, cursorSettings, optionFor } from './acp.js';
import { managedEntry } from './index.js';
import { claudeEnv, claudeSignIn } from './claude.js';
import { PRODUCT_IDS, PRODUCT_PROFILES, isManagedProduct, type Product } from '../../shared/src/products.js';
import { ConveroomError, type ToolArgs } from '../../shared/src/contracts.js';

export type Readiness = 'ready_managed' | 'ready_polling' | 'needs_login' | 'needs_mcp_registration' | 'not_installed';
export type SignIn = 'signed_in' | 'signed_out' | 'not_checked' | 'not_applicable';
export interface Harness {
  product: Product;
  status: Readiness;
  installed: boolean;
  version?: string;
  signIn: SignIn;
  registered: boolean;
  models?: string[];
  // Why a managed-capable product can only join by polling.
  managedIssue?: string;
  detail: string;
}
export interface Discovery { at: number; harnesses: Harness[] }
type Handshake = { signIn: SignIn; models?: string[]; blocked?: string } | { failed: string };
const CLIENT = { name: 'converoom', version: '0.7.2' };

// FR-62: no prompt is sent, no sign-in is opened, and no account detail is kept. Codex starts no thread; an ACP agent opens one empty session,
// which is how it says which models a seat can be given.
async function codexHandshake(entry: { command: string; args: string[] }, cwd: string, env: NodeJS.ProcessEnv, waitMs: number): Promise<Handshake> {
  const child = launch(entry.command, [...entry.args, 'app-server', '--stdio'], cwd, env), rpc = new RpcPeer(child);
  child.stderr.resume();
  rpc.requestHandler = async () => { throw new ConveroomError('unsupported_request', 'Discovery answers no vendor requests'); };
  try {
    await rpc.request('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: false } }, waitMs);
    rpc.notify('initialized');
    const account = (await rpc.request('account/read', { refreshToken: false }, waitMs)).account as ToolArgs | null;
    const list = await rpc.request('model/list', {}, waitMs).catch(() => undefined);
    const models = Array.isArray(list?.data)
      ? list.data.map((m) => (m as ToolArgs).id).filter((id): id is string => typeof id === 'string').slice(0, 50) : undefined;
    return { signIn: account?.type === 'chatgpt' ? 'signed_in' : 'signed_out', ...(models ? { models } : {}) };
  } finally { child.kill(); }
}

async function acpHandshake(product: Product, entry: { command: string; args: string[] }, cwd: string, env: NodeJS.ProcessEnv,
  waitMs: number): Promise<Handshake> {
  // Cursor cannot delete a session, so its empty one is kept in a folder that goes with the check.
  const settings = product === 'cursor' ? await cursorSettings(env) : undefined;
  const child = launch(entry.command, entry.args, cwd, settings?.env ?? env);
  child.stderr.resume();
  const connection = acp.client({ name: 'converoom' }).connect(acp.ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>, Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
  child.once('error', (error) => connection.close(error));
  try {
    const params: acp.InitializeRequest = { protocolVersion: acp.PROTOCOL_VERSION, clientInfo: CLIENT, clientCapabilities: {} };
    const init = await bounded(connection.agent.request(acp.methods.agent.initialize, params), waitMs) as acp.InitializeResponse;
    if (init.protocolVersion !== acp.PROTOCOL_VERSION) return { failed: 'it negotiated an incompatible ACP version' };
    const method = NATIVE_AUTH[product];
    if (method && !init.authMethods?.some((m) => m.id === method && !('type' in m && m.type === 'terminal')))
      return { signIn: 'not_checked', blocked: `does not offer its native ${method} sign-in, and managed sessions do not use API keys` };
    const folder = join(cwd, 'sessions', 'discovery');
    await mkdir(folder, { recursive: true });
    let session: acp.NewSessionResponse;
    try {
      // Grok wants this call before a session, and its cached_token only uses the sign-in its CLI already has. Cursor's and Antigravity's methods
      // can open a browser, so a check never calls them: signed in, both start a session without (seen live with Cursor 2026.12.23).
      if (product === 'grok') await bounded(connection.agent.request(acp.methods.agent.authenticate, { methodId: method!, _meta: { headless: true } }), waitMs);
      session = await bounded(connection.agent.request(acp.methods.agent.session.new, { cwd: folder, mcpServers: [] }), waitMs);
    } catch (error) {
      // ACP's authentication-required code: the agent has no sign-in of its own to start a session on.
      if ((error as { code?: unknown }).code === -32000) return { signIn: 'signed_out' };
      if (SESSION_SIGN_IN.has(product)) throw error;
      return { signIn: 'not_checked' };
    }
    const offered = optionFor(session.configOptions ?? [], 'model');
    // Cursor's values carry its settings for a model, as in grok-4.5[effort=high,fast=true], and a turn takes the plain name as well.
    const models = offered ? choices(offered).map((o) => (o.name && /\[.*\]$/.test(o.value) ? o.name : o.value)).slice(0, 100) : [];
    const sessions = init.agentCapabilities?.sessionCapabilities;
    const tidy = sessions?.delete ? acp.methods.agent.session.delete : sessions?.close ? acp.methods.agent.session.close : undefined;
    if (tidy) await bounded(connection.agent.request(tidy, { sessionId: session.sessionId }), 5000).catch(() => {});
    if (SESSION_SIGN_IN.has(product) && !accountPlan(session))
      return { signIn: 'not_checked', blocked: 'reports no Google account plan for a session, and managed sessions do not use API keys' };
    return { signIn: method ? 'signed_in' : 'not_checked', ...(models.length ? { models } : {}) };
  } finally { connection.close(); child.kill(); await settings?.remove(); }
}

// Asked to initialise, Claude Code lists its models before any prompt (seen live with 2.1.346). The owner's settings and MCP servers are left out,
// so none of their hooks runs for a check. The full names are taken, because an alias such as opus does not say which version it is.
async function claudeModels(entry: { command: string; args: string[] }, cwd: string, env: NodeJS.ProcessEnv, waitMs: number): Promise<string[]> {
  const child = launch(entry.command, [...entry.args, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'], cwd, claudeEnv(env));
  child.stderr.resume();
  child.stdin.on('error', () => {});
  try {
    const answer = await bounded(new Promise<ToolArgs>((resolve) => {
      child.once('error', () => resolve({}));
      child.once('close', () => resolve({}));
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const event = JSON.parse(line) as { type?: unknown; response?: { response?: ToolArgs } };
          if (event.type === 'control_response') resolve(event.response?.response ?? {});
        } catch { /* Not a message. */ }
      });
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n');
    }), waitMs);
    const names = (Array.isArray(answer.models) ? answer.models as ToolArgs[] : []).filter((m) => m.value !== 'default').map((m) => m.resolvedModel ?? m.value);
    return [...new Set(names.filter((name): name is string => typeof name === 'string'))].slice(0, 50);
  } catch { return []; } finally { child.kill(); }
}

// Reads only the sign-in method Claude Code reports about itself, and its models.
async function claudeHandshake(entry: { command: string; args: string[] }, cwd: string, env: NodeJS.ProcessEnv, waitMs: number): Promise<Handshake> {
  const signIn = await claudeSignIn(entry, cwd, env, waitMs);
  let models = signIn === 'plan' ? await claudeModels(entry, cwd, env, waitMs) : [];
  if (signIn === 'plan' && !models.length) {
    // A version that does not list them still names some of the aliases that --model takes in its help.
    const help = (await run(entry.command, [...entry.args, '--help'], cwd, waitMs, claudeEnv(env)).catch(() => undefined))?.output ?? '';
    const named = /alias(?:es)? for the latest model \(e\.g\.([^)]*)\)/.exec(help.replace(/\s+/g, ' '))?.[1] ?? '';
    models = [...named.matchAll(/'([a-z0-9][a-z0-9.-]*)'/g)].map((m) => m[1]!).slice(0, 20);
  }
  return signIn === 'plan' ? { signIn: 'signed_in', ...(models.length ? { models } : {}) } : signIn === 'signed_out' ? { signIn: 'signed_out' }
    : { signIn: 'not_checked', blocked: 'is signed in with an API key or another provider, and managed sessions use a Claude plan sign-in only' };
}

const failure = (e: unknown, waitMs: number) => e instanceof ConveroomError && ['protocol_timeout', 'vendor_timeout'].includes(e.code)
  ? `it did not answer within ${Math.ceil(waitMs / 1000)} s` : 'its handshake failed: ' + (e instanceof Error ? e.message : 'unknown error');

export function polling(h: Omit<Harness, 'status' | 'detail'>): Harness {
  const label = PRODUCT_PROFILES[h.product].label, why = h.managedIssue ? `${label}'s managed route is unavailable: ${h.managedIssue}. ` : '';
  return h.registered
    ? { ...h, status: 'ready_polling', detail: why + `${label} can join rooms through its own MCP conversation.` }
    : { ...h, status: 'needs_mcp_registration', detail: why + `${label} is installed but not connected to Converoom. Connect it to join rooms.` };
}

function classify(product: Product, installed: boolean, version: string | undefined, registered: boolean, handshake?: Handshake): Harness {
  const label = PRODUCT_PROFILES[product].label, base = { product, installed, ...(version ? { version } : {}), registered };
  if (!installed) return { ...base, status: 'not_installed', signIn: 'not_applicable', detail: `${label} is not installed on this machine.` };
  if (handshake && !('failed' in handshake)) {
    const known = { ...base, signIn: handshake.signIn, ...(handshake.models ? { models: handshake.models } : {}) };
    if (handshake.signIn === 'signed_out')
      return { ...known, status: 'needs_login', detail: `${label} is not signed in. Sign in through ${label}, then discover again.` };
    if (handshake.blocked)
      return { ...known, status: 'needs_login', detail: `${label} ${handshake.blocked}. Sign in through ${label}, then discover again.` };
    return { ...known, status: 'ready_managed', detail: handshake.signIn === 'signed_in'
      ? `${label} can start managed sessions with its own sign-in.`
      : `${label} can start managed sessions. Its sign-in is checked when a managed turn starts.` };
  }
  return polling({ ...base, signIn: isManagedProduct(product) ? 'not_checked' : 'not_applicable',
    ...(handshake ? { managedIssue: handshake.failed } : {}) });
}

async function discoverProduct(product: Product, cwd: string, registered: (product: Product) => Promise<boolean>,
  env: NodeJS.ProcessEnv, waitMs: number): Promise<Harness> {
  const profile = PRODUCT_PROFILES[product];
  let cli = false, version: string | undefined, handshake: Handshake | undefined;
  try {
    const entry = await executable(profile.command);
    const result = await run(entry.command, [...entry.args, '--version'], cwd, waitMs, env);
    cli = result.exitCode === 0;
    if (cli) version = result.output.trim().split('\n').at(-1);
  } catch { /* Not installed. */ }
  if (isManagedProduct(product)) {
    const entry = await managedEntry(product, env).catch(() => undefined);
    if (entry) handshake = await (product === 'codex' ? codexHandshake(entry, cwd, env, waitMs)
      : product === 'claude' ? claudeHandshake(entry, cwd, env, waitMs) : acpHandshake(product, entry, cwd, env, waitMs))
      .catch((e: unknown) => ({ failed: failure(e, waitMs) }));
    else if (cli && product === 'antigravity') handshake = { failed: 'its CLI has no acp command yet; update it with agy update' };
  }
  return classify(product, cli || !!handshake, version, await registered(product), handshake);
}

// Runs only on an explicit owner request; each product's probes are bounded and all products run at once.
export async function discover(cwd: string, registered: (product: Product) => Promise<boolean>,
  { env = {}, waitMs = 20000 }: { env?: NodeJS.ProcessEnv; waitMs?: number } = {}): Promise<Discovery> {
  return { at: Date.now(), harnesses: await Promise.all(PRODUCT_IDS.map((p) => discoverProduct(p, cwd, registered, env, waitMs))) };
}
