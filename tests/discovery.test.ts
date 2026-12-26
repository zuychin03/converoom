import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Actor, Seat, Turn } from '../packages/shared/src/contracts.js';
const vendors = vi.hoisted(() => ({ missing: new Set<string>(), opened: [] as { title: string; args: string[] }[] }));
vi.mock('../packages/adapters/src/process.js', async (original) => ({
  ...await original<typeof import('../packages/adapters/src/process.js')>(),
  executable: async (name: string) => {
    if (vendors.missing.has(name)) throw new Error(name + ' is not installed');
    return name === process.execPath ? { command: name, args: [] } : { command: process.execPath,
      args: [join(process.cwd(), 'tests', 'fixtures', 'managed-vendor.mjs'),
        ({ agent: 'cursor', 'kiro-cli': 'kiro', agy_acp_server: 'antigravity', agy: 'antigravity' } as Record<string, string>)[name] ?? name] };
  },
  // No real window opens in a test; what would have run in it is kept, without the fixture's own path.
  openConsole: (title: string, _command: string, args: string[]) => { vendors.opened.push({ title, args: args.slice(1) }); },
}));
import { discover, type Discovery } from '../packages/adapters/src/discover.js';
import { openSignIn, updateProduct, type UpdateResult } from '../packages/adapters/src/update.js';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, issueBridgeCredential } from '../apps/daemon/src/server.js';
import { main } from '../apps/cli/src/index.js';
import { autoConnectable, discoveryFile } from '../apps/cli/src/discovery.js';
import { editConfig, mcpArgs, privateJson, registeredEntry, VERSION } from '../apps/cli/src/support.js';
import { TOOL_DEFINITIONS } from '../packages/mcp/src/tools.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'converoom-discovery-')); vendors.missing = new Set(); vendors.opened = [];
  // Not the real settings of whoever runs the tests.
  vi.stubEnv('CURSOR_CONFIG_DIR', join(dir, 'own-cursor')); });
afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
const log = () => join(dir, 'vendor.log');
const calls = async () => existsSync(log())
  ? (await readFile(log(), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { product: string; method: string; params?: unknown; settings?: string }) : [];
const statuses = (d: Discovery) => Object.fromEntries(d.harnesses.map((h) => [h.product, h.status]));

it('classifies every product from bounded handshakes without a prompt, opening a sign-in or keeping account details, and lists the models to choose from', async () => {
  vendors.missing = new Set(['qoder']);
  const result = await discover(dir, async (product) => product === 'claude', { env: { CONVEROOM_VENDOR_LOG: log() } });
  expect(statuses(result)).toEqual({ codex: 'ready_managed', cursor: 'ready_managed', claude: 'ready_managed', opencode: 'ready_managed',
    antigravity: 'ready_managed', kiro: 'ready_managed', qoder: 'not_installed', grok: 'ready_managed' });
  const codex = result.harnesses.find((h) => h.product === 'codex');
  expect(codex).toMatchObject({ installed: true, version: 'codex fixture 1.0.0', signIn: 'signed_in', models: ['gpt-fixture'], registered: false });
  expect(result.harnesses.find((h) => h.product === 'kiro')).toMatchObject({ signIn: 'not_checked' });
  // Claude Code is asked for its models as it names them in full, so the version is in sight.
  expect(result.harnesses.find((h) => h.product === 'claude')).toMatchObject({ signIn: 'signed_in', registered: true,
    models: ['claude-opus-fixture-2', 'claude-haiku-fixture-1', 'claude-opus-fixture-1'] });
  const models = Object.fromEntries(result.harnesses.map((h) => [h.product, h.models]));
  expect(models).toMatchObject({ opencode: ['fixture-fast', 'fixture-deep'], antigravity: ['fixture-fast', 'fixture-deep'], kiro: ['fixture-fast', 'fixture-deep'] });
  // R81: Cursor's own names, without the settings its values carry. A session that opened shows that Cursor and Grok are signed in.
  expect(models).toMatchObject({ cursor: ['Auto', 'fixture-fast', 'fixture-deep', 'fixture-switch'], grok: ['fixture-fast', 'fixture-deep'] });
  for (const product of ['cursor', 'grok']) expect(result.harnesses.find((h) => h.product === product)).toMatchObject({ signIn: 'signed_in' });
  expect(result.harnesses.find((h) => h.product === 'antigravity')).toMatchObject({ signIn: 'signed_in', status: 'ready_managed' });
  expect(result.harnesses.find((h) => h.product === 'opencode')).toMatchObject({ signIn: 'not_checked', registered: false });
  const seen = await calls();
  expect(new Set(seen.map((c) => c.method))).toEqual(new Set(['initialize', 'initialized', 'account/read', 'model/list', 'auth/status', 'authenticate', 'session/new', 'session/delete', 'session/close']));
  expect(seen.filter((c) => c.method === 'session/new').map((c) => c.product).sort()).toEqual(['antigravity', 'cursor', 'grok', 'kiro', 'opencode']);
  // Only Grok gets an authenticate call: its cached_token is the sign-in it already has. Cursor's and Antigravity's can open a browser.
  expect(seen.filter((c) => c.method === 'authenticate')).toMatchObject([{ product: 'grok', params: { methodId: 'cached_token', _meta: { headless: true } } }]);
  // Claude Code is asked without the owner's settings and MCP servers, so no hook of theirs runs for a check.
  const asked = (seen.find((c) => c.product === 'claude' && c.method === 'initialize')?.params as { args: string[] }).args;
  expect(asked).toEqual(expect.arrayContaining(['--no-session-persistence', '--strict-mcp-config']));
  expect(asked[asked.indexOf('--setting-sources') + 1]).toBe('');
  // Cursor cannot delete a session, so its empty one is kept in a folder that goes with the check.
  const settings = seen.find((c) => c.product === 'cursor' && c.method === 'initialize')?.settings;
  expect(settings).toContain('converoom-cursor-');
  expect(existsSync(settings!)).toBe(false);
  expect(seen.filter((c) => c.method === 'session/delete').map((c) => c.product)).toEqual(['opencode']);
  expect(seen.filter((c) => c.method === 'session/close').map((c) => c.product)).toEqual(['antigravity']);
  expect(seen.find((c) => c.method === 'account/read')?.params).toEqual({ refreshToken: false });
  expect(JSON.stringify(result)).not.toContain('owner@example.com');
});

it.each([['signed-out', 'codex'], ['signed-out', 'claude'], ['api-only', 'claude'], ['api-only', 'cursor'], ['api-only', 'grok'], ['api-only', 'antigravity'],
  ['auth-required', 'antigravity'], ['signed-out', 'cursor'], ['signed-out', 'grok'], ['signed-out', 'kiro']])(
  'reports needs_login when the %s handshake shows %s cannot use its native sign-in', async (scenario, product) => {
    const result = await discover(dir, async () => false, { env: { CONVEROOM_VENDOR_FIXTURE: scenario } });
    expect(result.harnesses.find((h) => h.product === product)).toMatchObject({ status: 'needs_login', detail: expect.any(String) });
  });

it('reads the names in Claude Code\'s help when an older version does not list its models', async () => {
  const result = await discover(dir, async () => false, { env: { CONVEROOM_VENDOR_FIXTURE: 'older-cli' } });
  expect(result.harnesses.find((h) => h.product === 'claude')).toMatchObject({ status: 'ready_managed', models: ['fable', 'opus', 'sonnet'] });
});

it('says why an Antigravity CLI with no acp command and no separate server can only join by polling', async () => {
  vendors.missing = new Set(['agy_acp_server']);
  const result = await discover(dir, async () => false, { env: { CONVEROOM_VENDOR_FIXTURE: 'no-acp' } });
  expect(result.harnesses.find((h) => h.product === 'antigravity')).toMatchObject({ status: 'needs_mcp_registration', installed: true,
    managedIssue: 'its CLI has no acp command yet; update it with agy update', detail: expect.stringMatching(/^Antigravity's managed route is unavailable: its CLI has no acp command/) });
});

it('bounds a vendor that never answers and scans the products in parallel', async () => {
  const started = Date.now();
  const result = await discover(dir, async () => false, { env: { CONVEROOM_VENDOR_FIXTURE: 'hang' }, waitMs: 1000 });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(result.harnesses.find((h) => h.product === 'codex')).toMatchObject({ status: 'needs_mcp_registration', detail: expect.stringMatching(/did not answer/) });
});

it('scans only when the owner asks, never at startup or in a health check, and lets agents read the latest result', async () => {
  vi.stubEnv('CONVEROOM_VENDOR_LOG', log());
  const runtime = await createRuntime(dir, { noScheduler: true }), server = await createServer(runtime, { port: 0 });
  try {
    await fetch(server.url + '/health');
    const owner = humanIdentity(runtime), { principalId } = issueBridgeCredential(runtime, 'codex');
    const agent: Actor = { kind: 'agent', principalId, ownerId: owner.ownerId };
    expect(await runtime.core.dispatch(agent, 'adapter_discover', {})).toEqual({ discovery: null });
    expect(existsSync(discoveryFile(dir))).toBe(false);
    expect(await calls()).toEqual([]);
    const fresh = await runtime.core.dispatch(owner, 'adapter_discover', { refresh: true }) as { discovery: Discovery };
    expect(fresh.discovery.harnesses).toHaveLength(8);
    expect(JSON.parse(await readFile(discoveryFile(dir), 'utf8'))).toEqual(fresh.discovery);
    expect(await runtime.core.dispatch(agent, 'adapter_discover', {})).toEqual(fresh);
    await expect(runtime.core.dispatch(agent, 'adapter_discover', { refresh: true })).rejects.toMatchObject({ code: 'human_required' });
    await expect(runtime.core.dispatch(agent, 'adapter_autoconnect', {})).rejects.toMatchObject({ code: 'human_required' });
  } finally { await server.close(); await runtime.stop(); }
});

it('connects installed agents that are not yet connected, keeping existing connections and other settings', async () => {
  const home = join(dir, 'home');
  vi.stubEnv('USERPROFILE', home);
  vendors.missing = new Set(['qoder', 'opencode', 'agy', 'agy_acp_server', 'kiro-cli', 'grok']);
  const runtime = await createRuntime(join(dir, 'data'), { noScheduler: true });
  try {
    const dataDir = join(dir, 'data'), cursorConfig = join(home, '.cursor', 'mcp.json'), codexConfig = join(home, '.codex', 'config.toml');
    await mkdir(join(home, '.cursor'), { recursive: true });
    await writeFile(cursorConfig, JSON.stringify({ setting: 'preserve', mcpServers: { other: { command: 'other' } } }));
    const existing = issueBridgeCredential(runtime, 'codex');
    await privateJson(join(dataDir, 'clients', 'codex.json'), { ...existing, config: codexConfig });
    await editConfig(codexConfig, 'codex', { command: process.execPath, args: mcpArgs('stable/cli.js', 'codex', dataDir, false) });
    // With the retry key every browser command carries, as the Connect button sends it.
    const result = await runtime.core.dispatch(humanIdentity(runtime), 'adapter_autoconnect', { clientKey: 'connect-1' });
    expect(result).toMatchObject({ connected: ['cursor', 'claude'], alreadyConnected: ['codex'], failed: [] });
    expect((result as { notInstalled: string[] }).notInstalled.sort()).toEqual(['antigravity', 'grok', 'kiro', 'opencode', 'qoder']);
    expect(JSON.parse(await readFile(cursorConfig, 'utf8'))).toMatchObject({ setting: 'preserve', mcpServers: { other: { command: 'other' } } });
    expect((await registeredEntry('cursor', cursorConfig))?.args).toEqual(mcpArgs(join(dataDir, 'runtime', VERSION, 'dist', 'cli.js'), 'cursor', dataDir, false));
    expect(existsSync(join(home, '.claude', 'skills', 'converoom-room', 'SKILL.md'))).toBe(true);
    expect(JSON.parse(await readFile(join(dataDir, 'clients', 'codex.json'), 'utf8'))).toMatchObject({ principalId: existing.principalId });
    const latest = JSON.parse(await readFile(discoveryFile(dataDir), 'utf8')) as Discovery;
    expect(latest.harnesses.find((h) => h.product === 'cursor')).toMatchObject({ registered: true });
    expect(runtime.core.store.list<{ type: string }>('authority_audit').filter((r) => r.type === 'bridge.credential_issued')).toHaveLength(2);
  } finally { await runtime.stop(); }
}, 180000);

it('picks installed agents that are not yet connected for one-step connection', () => {
  const harness = (product: string, status: string, registered: boolean) => ({ product, status, registered, installed: status !== 'not_installed' });
  expect(autoConnectable({ at: 1, harnesses: [harness('codex', 'ready_managed', true), harness('cursor', 'needs_login', false),
    harness('qoder', 'not_installed', false), harness('claude', 'needs_mcp_registration', false), harness('kiro', 'ready_managed', false)] } as Discovery))
    .toEqual(['cursor', 'claude', 'kiro']);
});

it('runs discovery from doctor only when asked, and refuses mixing onboard --auto with a product list', async () => {
  vi.stubEnv('CONVEROOM_VENDOR_LOG', log());
  const out = vi.spyOn(console, 'log').mockImplementation(() => {});
  await main(['doctor', '--data-dir', dir]);
  expect(existsSync(discoveryFile(dir))).toBe(false);
  expect((await calls()).filter((c) => c.method === 'initialize')).toEqual([]);
  // The setting that made a room ask before each turn is gone, and doctor says so only where it is still set.
  const plain = JSON.parse(String(out.mock.calls.at(-1)?.[0])) as { approvals?: string; smoke: string };
  expect(plain).not.toHaveProperty('approvals');
  expect(plain.smoke).toBe('Open a room with a small goal in Converoom and approve its plan; doctor never starts inference');
  vi.stubEnv('CONVEROOM_APPROVALS', 'ask');
  await main(['doctor', '--data-dir', dir]);
  expect((JSON.parse(String(out.mock.calls.at(-1)?.[0])) as { approvals?: string }).approvals).toMatch(/^CONVEROOM_APPROVALS is set and has no effect\. Remove it/);
  await main(['doctor', '--discover', '--data-dir', dir]);
  const printed = JSON.parse(String(out.mock.calls.at(-1)?.[0])) as { discovery: Discovery };
  expect(printed.discovery.harnesses).toHaveLength(8);
  expect(JSON.parse(await readFile(discoveryFile(dir), 'utf8'))).toEqual(printed.discovery);
  await expect(main(['onboard', '--auto', '--products', 'codex', '--data-dir', dir])).rejects.toThrow(/--auto or --products/);
});

it('runs a vendor’s own update command and reports what it printed, with nothing secret kept', async () => {
  const env = { CONVEROOM_VENDOR_LOG: log() };
  expect(await updateProduct('codex', dir, { env })).toEqual({ product: 'codex', ok: true, before: 'codex fixture 1.0.0', after: 'codex fixture 1.0.0', output: 'codex is up to date' });
  expect(await updateProduct('opencode', dir, { env })).toMatchObject({ product: 'opencode', ok: true });
  expect((await calls()).filter((c) => c.method === 'update')).toEqual([
    { product: 'codex', method: 'update', params: { args: ['update'] } }, { product: 'opencode', method: 'update', params: { args: ['upgrade'] } }]);
  const failed = await updateProduct('claude', dir, { env: { CONVEROOM_VENDOR_FIXTURE: 'update-fails' } });
  expect(failed).toMatchObject({ product: 'claude', ok: false, output: expect.stringMatching(/Could not reach the update server/) });
  expect(failed.output).not.toContain('sk-fixture-secret');
  await expect(updateProduct('cursor', dir)).rejects.toMatchObject({ code: 'update_unsupported' });
  vendors.missing = new Set(['agy']);
  await expect(updateProduct('antigravity', dir)).rejects.toMatchObject({ code: 'not_installed' });
});

it('updates the installed agents one after another only for the owner, leaves an agent with a running turn alone and discovers again', async () => {
  vi.stubEnv('CONVEROOM_VENDOR_LOG', log());
  const runtime = await createRuntime(dir, { noScheduler: true });
  try {
    const owner = humanIdentity(runtime), { principalId } = issueBridgeCredential(runtime, 'codex'), store = runtime.core.store;
    const run = <T>(name: string, args: Record<string, unknown>) => runtime.core.dispatch(owner, name, args) as Promise<T>;
    await expect(runtime.core.dispatch({ kind: 'agent', principalId, ownerId: owner.ownerId }, 'adapter_update', {})).rejects.toMatchObject({ code: 'human_required' });
    await expect(run('adapter_update', { product: 'word' })).rejects.toMatchObject({ code: 'product' });
    const room = await run<{ id: string }>('room_create', { title: 'Busy', objective: 'A turn is running', seats: [{ product: 'codex', mode: 'managed' }] });
    const seat = store.list<Seat>('seat', { roomId: room.id })[0]!;
    await run('seat_consent', { roomId: room.id, seatId: seat.id, consent: true });
    const turn = await run<Turn>('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Work' });
    store.put('turn', turn.id, { ...store.get<Turn>('turn', turn.id)!, status: 'running' });

    const all = await run<{ results: UpdateResult[]; discovery: Discovery }>('adapter_update', {});
    expect(all.results.map((r) => [r.product, r.ok])).toEqual([['codex', false], ['claude', true], ['opencode', true], ['antigravity', true]]);
    expect(all.results[0]!.output).toMatch(/turn for this agent is running/);
    expect(all.discovery.harnesses).toHaveLength(8);
    expect(JSON.parse(await readFile(discoveryFile(dir), 'utf8'))).toEqual(all.discovery);
    expect((await calls()).filter((c) => c.method === 'update').map((c) => c.product)).toEqual(['claude', 'opencode', 'antigravity']);
    const one = await run<{ results: UpdateResult[] }>('adapter_update', { product: 'cursor' });
    expect(one.results).toEqual([{ product: 'cursor', ok: false, output: expect.stringMatching(/knows no update command for Cursor/) }]);
    expect(vendors.opened).toEqual([]);
  } finally { await runtime.stop(); }
}, 180000);

it('opens an agent’s own sign-in for the owner, by itself when an update leaves the agent signed out', async () => {
  expect(await openSignIn('codex', dir)).toBe('codex login');
  expect(await openSignIn('claude', dir)).toBe('claude auth login');
  expect(await openSignIn('opencode', dir)).toBe('opencode auth login');
  expect(await openSignIn('antigravity', dir)).toBe('agy');
  expect(await openSignIn('cursor', dir)).toBe('agent login');
  expect(vendors.opened).toEqual([{ title: 'Sign in to Codex', args: ['codex', 'login'] }, { title: 'Sign in to Claude Code', args: ['claude', 'auth', 'login'] },
    { title: 'Sign in to OpenCode', args: ['opencode', 'auth', 'login'] }, { title: 'Sign in to Antigravity', args: ['antigravity'] },
    { title: 'Sign in to Cursor', args: ['cursor', 'login'] }]);
  await expect(openSignIn('kiro', dir)).rejects.toMatchObject({ code: 'sign_in_unsupported' });
  vendors.missing = new Set(['codex']);
  await expect(openSignIn('codex', dir)).rejects.toMatchObject({ code: 'not_installed' });
  vendors.missing = new Set();
  vendors.opened = [];

  const runtime = await createRuntime(dir, { noScheduler: true });
  try {
    const owner = humanIdentity(runtime), { principalId } = issueBridgeCredential(runtime, 'codex');
    await expect(runtime.core.dispatch({ kind: 'agent', principalId, ownerId: owner.ownerId }, 'adapter_sign_in', { product: 'codex' })).rejects.toMatchObject({ code: 'human_required' });
    await expect(runtime.core.dispatch(owner, 'adapter_sign_in', {})).rejects.toMatchObject({ code: 'product' });
    // Both commands are sent with the retry key every browser command carries.
    expect(await runtime.core.dispatch(owner, 'adapter_sign_in', { product: 'claude', clientKey: 'sign-in-1' })).toEqual({ product: 'claude', opened: true, command: 'claude auth login' });
    // Signed in before and after: an update opens nothing. A second press while it runs is refused and the first carries on.
    const first = runtime.core.dispatch(owner, 'adapter_update', { product: 'codex', clientKey: 'update-1' }) as Promise<{ results: UpdateResult[] }>;
    await expect(runtime.core.dispatch(owner, 'adapter_update', { product: 'codex', clientKey: 'update-2' })).rejects.toMatchObject({ code: 'update_running' });
    const kept = await first;
    expect(kept.results[0]).toMatchObject({ product: 'codex', ok: true });
    expect(kept.results[0]).not.toHaveProperty('signIn');
    expect(vendors.opened).toEqual([{ title: 'Sign in to Claude Code', args: ['claude', 'auth', 'login'] }]);
    // The updated agent comes back signed out, so its sign-in opens in the same step.
    vi.stubEnv('CONVEROOM_VENDOR_FIXTURE', 'signed-out');
    const out = await runtime.core.dispatch(owner, 'adapter_update', { product: 'codex' }) as { results: UpdateResult[]; discovery: Discovery };
    expect(out.discovery.harnesses.find((h) => h.product === 'codex')).toMatchObject({ status: 'needs_login', signIn: 'signed_out' });
    expect(out.results).toEqual([expect.objectContaining({ product: 'codex', ok: true, signIn: 'opened' })]);
    expect(vendors.opened.at(-1)).toEqual({ title: 'Sign in to Codex', args: ['codex', 'login'] });
  } finally { await runtime.stop(); }
}, 180000);

it('offers agents a read-only discovery tool and keeps connecting to the owner', () => {
  const discoverTool = TOOL_DEFINITIONS.find((t) => t.name === 'adapter_discover');
  expect(discoverTool?.inputSchema).toMatchObject({ required: [], additionalProperties: false });
  expect(discoverTool?.inputSchema.properties).not.toHaveProperty('refresh');
  expect(TOOL_DEFINITIONS.some((t) => t.name === 'adapter_autoconnect')).toBe(false);
});
