import * as acp from '@agentclientprotocol/sdk';
import { Readable, Writable } from 'node:stream';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { executable, launch, run } from './process.js';
import { RpcPeer } from './rpc.js';
import { NATIVE_AUTH, SESSION_SIGN_IN, accountPlan, bounded, choices, optionFor } from './acp.js';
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
const CLIENT = { name: 'converoom', version: '0.3.2' };

// FR-62: no prompt is sent, nothing is authenticated or refreshed, and no account detail is kept. Codex starts no thread; an ACP agent that
// needs no sign-in call opens one empty session, which is how it says which models a seat can be given.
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
  const child = launch(entry.command, entry.args, cwd, env);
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
    // Cursor and Grok would need an authenticate call first, and discovery never signs in, so their models are not listed.
    if (method && !SESSION_SIGN_IN.has(product)) return { signIn: 'not_checked' };
    const folder = join(cwd, 'sessions', 'discovery');
    await mkdir(folder, { recursive: true });
    let session: acp.NewSessionResponse;
    try { session = await bounded(connection.agent.request(acp.methods.agent.session.new, { cwd: folder, mcpServers: [] }), waitMs); }
    catch (error) {
      // ACP's authentication-required code: the agent has no sign-in of its own to start a session on.
      if (SESSION_SIGN_IN.has(product) && (error as { code?: unknown }).code === -32000) return { signIn: 'signed_out' };
      if (SESSION_SIGN_IN.has(product)) throw error;
      return { signIn: 'not_checked' };
    }
    const offered = optionFor(session.configOptions ?? [], 'model');
    const models = offered ? choices(offered).map((o) => o.value).slice(0, 100) : [];
    const sessions = init.agentCapabilities?.sessionCapabilities;
    const tidy = sessions?.delete ? acp.methods.agent.session.delete : sessions?.close ? acp.methods.agent.session.close : undefined;
    if (tidy) await bounded(connection.agent.request(tidy, { sessionId: session.sessionId }), 5000).catch(() => {});
    if (SESSION_SIGN_IN.has(product) && !accountPlan(session))
      return { signIn: 'not_checked', blocked: 'reports no Google account plan for a session, and managed sessions do not use API keys' };
    return { signIn: SESSION_SIGN_IN.has(product) ? 'signed_in' : 'not_checked', ...(models.length ? { models } : {}) };
  } finally { connection.close(); child.kill(); }
}

// Reads only the sign-in method Claude Code reports about itself.
async function claudeHandshake(entry: { command: string; args: string[] }, cwd: string, env: NodeJS.ProcessEnv, waitMs: number): Promise<Handshake> {
  const signIn = await claudeSignIn(entry, cwd, env, waitMs);
  // Claude Code has no model list to ask for; its help names the aliases that --model takes.
  const help = signIn === 'plan' ? (await run(entry.command, [...entry.args, '--help'], cwd, waitMs, claudeEnv(env)).catch(() => undefined))?.output ?? '' : '';
  const named = /alias(?:es)? for the latest model \(e\.g\.([^)]*)\)/.exec(help.replace(/\s+/g, ' '))?.[1] ?? '';
  const models = [...named.matchAll(/'([a-z0-9][a-z0-9.-]*)'/g)].map((m) => m[1]!).slice(0, 20);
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
