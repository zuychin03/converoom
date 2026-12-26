import { it, expect, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import type { Actor, ToolArgs, Turn, Seat } from '../packages/shared/src/contracts.js';
vi.mock('../packages/adapters/src/process.js', async (original) => ({
  ...await original<typeof import('../packages/adapters/src/process.js')>(),
  executable: async (name: string) => name === process.execPath ? { command: name, args: [] } : ({ command: process.execPath,
    args: [join(process.cwd(), 'tests', 'fixtures', 'managed-vendor.mjs'),
      ({ agent: 'cursor', 'kiro-cli': 'kiro', agy_acp_server: 'antigravity', agy: 'antigravity' } as Record<string, string>)[name] ?? name] }),
}));
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer } from '../apps/daemon/src/server.js';
import { authCheck, codexAnswer, startManaged } from '../packages/adapters/src/index.js';
import { ownRoomTool, signInWait } from '../packages/adapters/src/acp.js';
import { bounded } from '../packages/adapters/src/acp.js';
const acpProducts = ['cursor', 'opencode', 'antigravity', 'kiro', 'qoder', 'grok'] as const;
it('reports which managed adapters verify the native sign-in before inference', () => {
  expect(authCheck('codex')).toContain('ChatGPT sign-in');
  expect(authCheck('grok')).toContain('cached native token');
  expect(authCheck('antigravity')).toContain('Google account plan');
  expect(authCheck('cursor')).toContain('cursor_login');
  expect(authCheck('kiro')).toContain('--auth-method=cli');
  expect(authCheck('qoder')).toMatch(/^Not verified by Converoom/);
  expect(authCheck('claude')).toContain('Claude plan sign-in');
  expect(authCheck('opencode')).toMatch(/^Not verified by Converoom/);
});
it.each(acpProducts)('publishes only public output belonging to the %s session', async (product) => {
  const session = await startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'public' });
  try { expect(await session.prompt('Public response')).toBe('Public protocol fixture answer'); }
  finally { expect(await session.close()).toBe(true); }
});
it.each(acpProducts)('round-trips one-time approvals and denials for %s', async (product) => {
  for (const allowed of [true, false]) {
    let received: ToolArgs | undefined;
    const session = await startManaged(product, process.cwd(), async (scope) => { received = scope; return allowed; },
      { CONVEROOM_VENDOR_FIXTURE: 'permission' });
    try {
      expect(await session.prompt('Request one check')).toBe(allowed ? 'Permission allowed' : 'Permission denied');
      expect(received?.toolCall).toMatchObject({ toolCallId: 'tool-1' });
      if (product === 'kiro') expect(received?._meta).toMatchObject({ kiro: { consent: { capability: 'shell' } } });
    } finally { expect(await session.close()).toBe(true); }
  }
});
it.each(['codex', 'claude', ...acpProducts] as const)('settles %s cancellation from the native prompt response', async (product) => {
  const session = await startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'cancel' });
  try {
    const prompt = session.prompt('Wait');
    const rejected = expect(prompt).rejects.toMatchObject({ code: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.cancel(); await rejected;
  } finally { expect(await session.close()).toBe(true); }
});
it.each(acpProducts)('surfaces %s quota failure without another provider attempt', async (product) => {
  const session = await startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'quota' });
  try { await expect(session.prompt('Respond')).rejects.toThrow(/quota/i); }
  finally { expect(await session.close()).toBe(true); }
});
it('marks a Codex turn the vendor refuses to start as never started, but not one lost after starting', async () => {
  const refused = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'quota' });
  try { await expect(refused.prompt('Respond')).rejects.toMatchObject({ message: expect.stringMatching(/quota/i), notStarted: true }); }
  finally { expect(await refused.close()).toBe(true); }
  const dropped = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'drop' });
  try { expect((await dropped.prompt('Respond').catch((error: unknown) => error) as { notStarted?: boolean }).notStarted).toBeUndefined(); }
  finally { await dropped.close(); }
});
it.each([[-32000, true], [-32602, true], [-32603, false]])('marks an ACP prompt rejected with %i as never started: %s', async (code, unstarted) => {
  const session = await startManaged('qoder', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'prompt-error:' + code });
  try { expect((await session.prompt('Respond').catch((error: unknown) => error) as { notStarted?: boolean }).notStarted === true).toBe(unstarted); }
  finally { expect(await session.close()).toBe(true); }
});
it('treats an ACP prompt aborted with -32800 as a confirmed cancellation', async () => {
  const session = await startManaged('kiro', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'prompt-error:-32800' });
  try { await expect(session.prompt('Respond')).rejects.toMatchObject({ code: 'cancelled' }); }
  finally { expect(await session.close()).toBe(true); }
});
it.each(acpProducts)('refuses incompatible %s protocol versions', async (product) => {
  await expect(startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'wrong-protocol' }))
    .rejects.toMatchObject({ code: 'protocol_version' });
});
it.each(['grok', 'cursor'] as const)('refuses %s API-only authentication before creating a session', async (product) => {
  await expect(startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'api-only' }))
    .rejects.toMatchObject({ code: 'subscription_required' });
});
it.each(acpProducts)('surfaces missing %s native login without another provider attempt', async (product) => {
  await expect(startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'auth-required' }))
    .rejects.toThrow(/authentication/i);
});
it('requires an absolute Antigravity ACP override', async () => {
  await expect(startManaged('antigravity', process.cwd(), async () => false, { CONVEROOM_ANTIGRAVITY_ACP: 'relative.exe' }))
    .rejects.toMatchObject({ code: 'invalid_executable' });
});
it('refuses overlapping prompts on one ACP session', async () => {
  const session = await startManaged('kiro', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'cancel' });
  try {
    const pending = expect(session.prompt('Wait')).rejects.toMatchObject({ code: 'cancelled' });
    await expect(session.prompt('Overlap')).rejects.toMatchObject({ code: 'session_busy' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.cancel(); await pending;
  } finally { expect(await session.close()).toBe(true); }
});
it('stops an ACP process that exceeds the public-output limit', async () => {
  const session = await startManaged('qoder', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'output-limit' });
  try { await expect(session.prompt('Bounded output')).rejects.toThrow(/1 MiB/); }
  finally { expect(await session.close()).toBe(true); }
});
it.each(acpProducts)('provides approved workspace files and supervised terminals to coding %s', async (product) => {
  const cwd = await mkdtemp(join(tmpdir(), 'converoom-client-tools-'));
  const permissions: ToolArgs[] = [];
  const session = await startManaged(product, cwd, async (scope) => { permissions.push(scope); return true; },
    { CONVEROOM_VENDOR_FIXTURE: 'client-tools' }, false);
  try {
    expect(await session.prompt('Use assigned workspace')).toBe('Approved content|literal $() "quoted" trailing\\');
    expect(await readFile(join(cwd, 'approved.txt'), 'utf8')).toBe('Approved content');
    expect(permissions.map((p) => p.method)).toEqual(['fs/write_text_file', 'fs/read_text_file', 'terminal/create']);
  } finally { await session.close(); await rm(cwd, { recursive: true, force: true }); }
});
it.each(acpProducts)('preserves allocated resources in %s client terminals', async (product) => {
  const cwd = await mkdtemp(join(tmpdir(), 'converoom-terminal-resources-'));
  const allocated = { TEMP: join(cwd, 'temp'), TMP: join(cwd, 'temp'), TMPDIR: join(cwd, 'temp'),
    CONVEROOM_BUILD_DIR: join(cwd, 'build'), CONVEROOM_TEST_DATA: join(cwd, 'test-data'), CONVEROOM_FIXTURE_SAMPLE: 'allocated fixture' };
  const session = await startManaged(product, cwd, async () => true,
    { CONVEROOM_VENDOR_FIXTURE: 'terminal-resources', ...allocated }, false);
  try { expect(JSON.parse(await session.prompt('Check allocated terminal resources'))).toEqual({ ...allocated, CLIENT_SETTING: 'approved' }); }
  finally { await session.close(); await rm(cwd, { recursive: true, force: true }); }
});
it.each(['foreign-file', 'outside-file', 'outside-terminal'])('refuses %s client requests before asking for permission', async (scenario) => {
  const root = await mkdtemp(join(tmpdir(), 'converoom-client-scope-')), cwd = join(root, 'assigned');
  await mkdir(cwd); await writeFile(join(root, 'outside.txt'), 'Private outside content');
  const permission = vi.fn(async () => true);
  const session = await startManaged('qoder', cwd, permission, { CONVEROOM_VENDOR_FIXTURE: scenario }, false);
  try { expect(await session.prompt('Check scope')).toBe('Client request denied'); expect(permission).not.toHaveBeenCalled(); }
  finally { await session.close(); await rm(root, { recursive: true, force: true }); }
});
it('withholds filesystem and terminal callbacks from discussion sessions', async () => {
  const permission = vi.fn(async () => true);
  const session = await startManaged('qoder', process.cwd(), permission, { CONVEROOM_VENDOR_FIXTURE: 'discussion-tools' });
  try { expect(await session.prompt('Discuss only')).toBe('Client request denied'); expect(permission).not.toHaveBeenCalled(); }
  finally { await session.close(); }
});
it('denies file writes without changing the assigned workspace', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'converoom-client-denial-'));
  const session = await startManaged('qoder', cwd, async () => false, { CONVEROOM_VENDOR_FIXTURE: 'denied-write' }, false);
  try {
    expect(await session.prompt('Request a write')).toBe('Client request denied');
    await expect(readFile(join(cwd, 'approved.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await session.close(); await rm(cwd, { recursive: true, force: true }); }
});
it('refuses client reads through a junction outside the assigned workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'converoom-client-link-')), cwd = join(root, 'assigned');
  const outside = join(root, 'outside');
  await mkdir(cwd); await mkdir(outside); await writeFile(join(outside, 'approved.txt'), 'Private outside content');
  await symlink(outside, join(cwd, 'escape'), 'junction');
  const permission = vi.fn(async () => true);
  const session = await startManaged('qoder', cwd, permission, { CONVEROOM_VENDOR_FIXTURE: 'symlink-file' }, false);
  try { expect(await session.prompt('Check link')).toBe('Client request denied'); expect(permission).not.toHaveBeenCalled(); }
  finally { await session.close(); await rm(root, { recursive: true, force: true }); }
});
it('bounds terminal output at UTF-8 character boundaries', async () => {
  const session = await startManaged('qoder', process.cwd(), async () => true, { CONVEROOM_VENDOR_FIXTURE: 'terminal-output' }, false);
  try { expect(await session.prompt('Bound terminal output')).toBe('c中abc|truncated'); }
  finally { expect(await session.close()).toBe(true); }
});
it('cancels owned terminal descendants before confirming the session stop', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'converoom-client-cancel-'));
  const session = await startManaged('qoder', cwd, async () => true, { CONVEROOM_VENDOR_FIXTURE: 'live-terminal' }, false);
  try {
    const pending = expect(session.prompt('Wait for cancellation')).rejects.toMatchObject({ code: 'cancelled' });
    let pid = 0;
    await expect.poll(async () => { try { pid = Number(await readFile(join(cwd, 'descendant'), 'utf8')); return pid > 0; } catch { return false; } }).toBe(true);
    await session.cancel(); await pending;
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
  } finally { await session.close(); await rm(cwd, { recursive: true, force: true }); }
});

it.each(['codex', 'claude', 'cursor', 'opencode', 'antigravity', 'kiro', 'qoder', 'grok'])('injects the scoped MCP bridge through the %s native wire format', async (product) => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-protocol-'));
  const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
  const runtime = await createRuntime(dir, { tickMs: 10 });
  const server = await createServer(runtime, { port: 0 });
  const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, args) as Promise<ToolArgs>;
  try {
    await writeFile(join(dir, 'runtime.json'), JSON.stringify({ url: server.url }));
    const room = await call('room_create', { title: 'Native wire fixture', objective: 'Check room tools' });
    const seat = await call('seat_add', { roomId: room.id, product, mode: 'managed', name: 'Fixture' });
    await call('seat_consent', { roomId: room.id, seatId: seat.id, consent: true });
    const turn = await call('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Post with Converoom MCP' });
    await expect.poll(() => runtime.core.store.get<Turn>('turn', String(turn.id))?.status, { timeout: 15000 }).toBe('completed');
    await expect.poll(() => runtime.core.store.list('bridge').length).toBe(0);
    const events = runtime.core.store.events(String(room.id));
    expect(JSON.stringify(events)).toContain(product + ' protocol fixture MCP message');
    expect(runtime.core.store.get<Seat>('seat', String(seat.id))?.capabilities.probed).not.toContain('room-mcp');
    expect(events.find((event) => event.type === 'turn.started')?.data.mcpInjected).toBe(true);
  } finally {
    await server.close(); await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}, 30000);

const vendorLog = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-profile-log-')), path = join(dir, 'vendor.log');
  const read = async () => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params: ToolArgs; args?: string[]; settings?: string });
  return { path, read, remove: () => rm(dir, { recursive: true, force: true }) };
};
it('checks a Codex model and effort against model/list and starts the thread and turn with them', async () => {
  const log = await vendorLog();
  const session = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'profile', CONVEROOM_VENDOR_LOG: log.path },
    true, undefined, { model: 'gpt-fixture', effort: 'max' });
  try {
    expect(session.profile).toEqual({ model: 'gpt-fixture', effort: 'xhigh' });
    expect(await session.prompt('Answer')).toBe('Public protocol fixture answer');
    const calls = await log.read();
    expect(calls.find((c) => c.method === 'thread/start')?.params.model).toBe('gpt-fixture');
    expect(calls.find((c) => c.method === 'turn/start')?.params.effort).toBe('xhigh');
  } finally { expect(await session.close()).toBe(true); await log.remove(); }
});
// A named model is checked before any thread starts; an effort alone is checked against the model the thread reports, before any turn.
it.each([
  [{ model: 'gpt-fixture', effort: 'low' }, /gpt-fixture does not offer low effort\. It offers: minimal, medium, high, xhigh/, 'model/list'],
  [{ model: 'gpt-missing' }, /Codex does not offer the model gpt-missing\. It offers: gpt-fixture/, 'model/list'],
  [{ effort: 'low' }, /gpt-fixture does not offer low effort/, 'thread/start'],
] as const)('refuses an unsupported Codex profile %j before the prompt', async (profile, message, last) => {
  const log = await vendorLog();
  try {
    await expect(startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'profile', CONVEROOM_VENDOR_LOG: log.path },
      true, undefined, profile)).rejects.toMatchObject({ code: 'profile_unsupported', message: expect.stringMatching(message), notStarted: true, stopped: true });
    expect((await log.read()).map((c) => c.method).at(-1)).toBe(last);
  } finally { await log.remove(); }
});
it('refuses a Codex thread that started on another model instead of the one asked for', async () => {
  await expect(startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'other-model' }, true, undefined, { model: 'gpt-fixture' }))
    .rejects.toMatchObject({ code: 'profile_unsupported', message: expect.stringMatching(/started gpt-other instead of gpt-fixture/), stopped: true });
});
it('reports that Codex stopped when it refuses a signed-out account', async () => {
  await expect(startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'signed-out' }))
    .rejects.toMatchObject({ code: 'subscription_required', stopped: true });
});
it.each(acpProducts.filter((p) => p !== 'cursor'))('sets the %s model and effort through ACP session config options before the prompt', async (product) => {
  const log = await vendorLog();
  const session = await startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path },
    true, undefined, { model: 'fixture-deep', effort: 'max' });
  try {
    expect(session.profile).toEqual({ model: 'fixture-deep', effort: 'high' });
    expect(await session.prompt('Answer')).toBe('Public protocol fixture answer');
    const methods = (await log.read()).map((c) => c.method + (c.params?.configId ? ':' + String(c.params.configId) + '=' + String(c.params.value) : ''));
    expect(methods.slice(methods.indexOf('session/new') + 1).filter((m) => m !== 'session/set_mode' && m !== 'session/set_config_option:mode=plan'))
      .toEqual(['session/set_config_option:model=fixture-deep', 'session/set_config_option:thought=high', 'session/prompt']);
  } finally { expect(await session.close()).toBe(true); await log.remove(); }
});
// Cursor saves a model chosen over ACP as its own default (seen live with 2026.12.23), so a room's choice is made in a copy of its settings.
it('gives Cursor the chosen model by its plain name and leaves the owner\'s own Cursor settings as they are', async () => {
  const log = await vendorLog(), own = await mkdtemp(join(tmpdir(), 'converoom-own-cursor-'));
  const files = { 'cli-config.json': '{"model":{"modelId":"own-choice"}}', 'permissions.json': '{"deny":["Shell(rm)"]}' };
  for (const [name, text] of Object.entries(files)) await writeFile(join(own, name), text);
  const env = { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path, CURSOR_CONFIG_DIR: own };
  const folder = async () => String((await log.read()).filter((c) => c.method === 'initialize').at(-1)?.settings);
  try {
    const session = await startManaged('cursor', process.cwd(), async () => false, env, true, undefined, { model: 'fixture-deep' });
    const copy = await folder();
    try {
      expect(session.profile).toEqual({ model: 'fixture-deep[effort=high,fast=true]' });
      expect(copy).not.toBe(own);
      expect(await readFile(join(copy, 'permissions.json'), 'utf8')).toBe(files['permissions.json']);
      expect(await readFile(join(copy, 'cli-config.json'), 'utf8')).toContain('fixture-deep');
      expect(await session.prompt('Answer')).toBe('Public protocol fixture answer');
      // A model alone does not depend on the finer choice, which Cursor does not document.
      expect((await log.read())[0]?.params?.clientCapabilities).not.toHaveProperty('_meta');
    } finally { expect(await session.close()).toBe(true); }
    expect(existsSync(copy)).toBe(false);
    await expect(startManaged('cursor', process.cwd(), async () => false, env, true, undefined, { model: 'fixture-huge' }))
      .rejects.toMatchObject({ code: 'profile_unsupported', notStarted: true, stopped: true });
    expect(await folder()).not.toBe(copy);
    expect(existsSync(await folder())).toBe(false);
    for (const [name, text] of Object.entries(files)) expect(await readFile(join(own, name), 'utf8')).toBe(text);
    // With no model chosen, Cursor runs on the owner's own settings.
    const plain = await startManaged('cursor', process.cwd(), async () => false, env);
    try { expect(await folder()).toBe(own); } finally { expect(await plain.close()).toBe(true); }
  } finally { await log.remove(); await rm(own, { recursive: true, force: true }); }
});
it('gives Cursor the chosen effort, with a model or on the owner\'s own one, and names a model that has no effort', async () => {
  const log = await vendorLog(), own = await mkdtemp(join(tmpdir(), 'converoom-own-cursor-')), settings = '{"model":{"modelId":"own-choice"}}';
  await writeFile(join(own, 'cli-config.json'), settings);
  const env = { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path, CURSOR_CONFIG_DIR: own };
  const turn = async (profile: Parameters<typeof startManaged>[6]) => {
    const session = await startManaged('cursor', process.cwd(), async () => false, env, true, undefined, profile);
    try { expect(await session.prompt('Answer')).toBe('Public protocol fixture answer'); return session.profile; } finally { expect(await session.close()).toBe(true); }
  };
  try {
    expect(await turn({ model: 'fixture-deep', effort: 'max' })).toEqual({ model: 'fixture-deep', effort: 'extra-high' });
    expect(await turn({ effort: 'low' })).toEqual({ model: 'fixture-fast', effort: 'low' });
    expect((await log.read()).filter((c) => c.method === 'session/set_config_option').map((c) => String(c.params?.configId) + '=' + String(c.params?.value)))
      .toEqual(['model=fixture-deep', 'reasoning=extra-high', 'effort=low']);
    for (const model of ['Auto', 'fixture-switch']) await expect(turn({ model, effort: 'high' })).rejects
      .toMatchObject({ code: 'profile_unsupported', message: 'Cursor offers no effort choice for ' + model, notStarted: true, stopped: true });
    const started = (await log.read()).filter((c) => c.method === 'initialize').map((c) => String(c.settings));
    expect(started).toHaveLength(4);
    for (const copy of started) { expect(copy).not.toBe(own); expect(existsSync(copy)).toBe(false); }
    expect(await readFile(join(own, 'cli-config.json'), 'utf8')).toBe(settings);
  } finally { await log.remove(); await rm(own, { recursive: true, force: true }); }
});
it.each([
  ['no-config', { effort: 'high' }, /Qoder offers no effort choice to Converoom/],
  ['public', { model: 'fixture-huge' }, /Qoder does not offer the model fixture-huge\. It offers: fixture-fast, fixture-deep/],
  ['config-ignored', { effort: 'medium' }, /Qoder kept effort low instead of medium/],
] as const)('refuses an unsupported ACP profile (%s) before any prompt', async (scenario, profile, message) => {
  const log = await vendorLog();
  try {
    await expect(startManaged('qoder', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: scenario, CONVEROOM_VENDOR_LOG: log.path },
      true, undefined, profile)).rejects.toMatchObject({ code: 'profile_unsupported', message: expect.stringMatching(message), notStarted: true, stopped: true });
    expect((await log.read()).map((c) => c.method)).not.toContain('session/prompt');
  } finally { await log.remove(); }
});
it('runs a Claude Code turn in print mode with the owner\'s own setup, asks through its approval tool and removes the variables of a parent session', async () => {
  const log = await vendorLog();
  vi.stubEnv('CLAUDE_CODE_SIMPLE', '1');
  vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:9');
  const session = await startManaged('claude', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path },
    true, undefined, { model: 'sonnet', effort: 'high' }, [join(tmpdir(), 'converoom-project')]);
  try {
    expect(session.profile).toEqual({ model: 'sonnet', effort: 'high' });
    expect(await session.prompt('Answer the room')).toBe('Public protocol fixture answer');
    await expect(session.prompt('Again')).rejects.toMatchObject({ code: 'session_busy', notStarted: true });
    const calls = await log.read(), print = calls.find((c) => c.method === 'print')?.params as { args: string[]; leaked: string[]; prompt: string };
    expect(calls.map((c) => c.method)).toEqual(['auth/status', 'print']);
    expect(print).toMatchObject({ leaked: [], prompt: 'Answer the room' });
    expect(print.args.slice(print.args.indexOf('--permission-mode'), print.args.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'manual']);
    for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--tools']) expect(print.args).not.toContain(flag);
    // The room's project folder is named to Claude Code, whose file tools otherwise stay in its working folder.
    expect(print.args.slice(print.args.indexOf('--add-dir'), print.args.indexOf('--add-dir') + 3)).toEqual(['--add-dir', join(tmpdir(), 'converoom-project'), '--model']);
    expect(print.args.join(' ')).toContain('--model sonnet --effort high');
    expect(print.args).toContain(session.id);
  } finally { vi.unstubAllEnvs(); expect(await session.close()).toBe(true); await log.remove(); }
});
it('asks the owner before a Claude Code coding write and passes the decision back', async () => {
  for (const allowed of [true, false]) {
    let received: ToolArgs | undefined;
    const session = await startManaged('claude', process.cwd(), async (scope) => { received = scope; return allowed; },
      { CONVEROOM_VENDOR_FIXTURE: 'permission' }, false);
    try {
      expect(session.capabilities).toContain('owner-approved-edits');
      expect(await session.prompt('Write one file')).toBe(allowed ? 'Permission allowed' : 'Permission denied');
      expect(received).toMatchObject({ sessionId: session.id, toolCall: { title: 'Write', rawInput: { content: 'Approved content' } } });
    } finally { expect(await session.close()).toBe(true); }
  }
});
it.each(['signed-out', 'api-only'])('refuses a %s Claude Code before starting a run', async (scenario) => {
  const log = await vendorLog();
  try {
    await expect(startManaged('claude', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: scenario, CONVEROOM_VENDOR_LOG: log.path }))
      .rejects.toMatchObject({ code: 'subscription_required', stopped: true });
    expect((await log.read()).map((c) => c.method)).toEqual(['auth/status']);
  } finally { await log.remove(); }
});
it.each([
  ['quota', {}, { code: 'vendor_turn_failed', message: expect.stringMatching(/quota/i) }],
  ['drop', {}, { code: 'vendor_disconnected' }],
  ['key-source', {}, { code: 'subscription_required' }],
  ['other-model', { model: 'opus' }, { code: 'profile_unsupported', message: expect.stringMatching(/started claude-other instead of opus/) }],
  ['bad-model', { model: 'not-a-model' }, { code: 'profile_unsupported', notStarted: true, message: expect.stringMatching(/does not offer the model not-a-model/) }],
  ['output-limit', {}, { code: 'output_limit' }],
])('fails a Claude Code turn on %s without another attempt', async (scenario, profile, error) => {
  const session = await startManaged('claude', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: scenario }, true, undefined, profile);
  try { await expect(session.prompt('Respond')).rejects.toMatchObject(error); }
  finally { expect(await session.close()).toBe(true); }
});
it('fails a Claude Code turn whose room tools did not start', async () => {
  const session = await startManaged('claude', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'mcp-failed' }, true,
    { name: 'converoom', command: process.execPath, args: ['missing-bridge.js'], env: [] });
  try { await expect(session.prompt('Respond')).rejects.toMatchObject({ code: 'vendor_turn_failed', message: expect.stringMatching(/room tools/) }); }
  finally { expect(await session.close()).toBe(true); }
});
it('puts a discussion OpenCode session in plan mode through its config option and records the model it started with', async () => {
  const log = await vendorLog(), env = { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path };
  const modes = async () => (await log.read()).filter((c) => c.method === 'session/set_config_option').map((c) => [c.params.configId, c.params.value]);
  const discussion = await startManaged('opencode', process.cwd(), async () => false, env);
  try {
    expect(discussion.profile).toEqual({ model: 'fixture-fast', effort: 'low' });
    const calls = await log.read();
    expect(calls.find((c) => c.method === 'initialize')?.args).toEqual(['acp']);
    expect(calls.map((c) => c.method)).not.toContain('authenticate');
    expect(await modes()).toEqual([['mode', 'plan']]);
  } finally { expect(await discussion.close()).toBe(true); }
  const coding = await startManaged('opencode', process.cwd(), async () => false, env, false);
  try { expect(await modes()).toEqual([['mode', 'plan']]); }
  finally { expect(await coding.close()).toBe(true); await log.remove(); }
});
it.each([['public', ['acp']], ['no-acp', []]])('starts Antigravity through agy acp, or agy_acp_server when the CLI has no acp command (%s)', async (scenario, args) => {
  const log = await vendorLog();
  const session = await startManaged('antigravity', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: scenario, CONVEROOM_VENDOR_LOG: log.path });
  try {
    expect((await log.read()).find((c) => c.method === 'initialize')?.args).toEqual(args);
    expect(await session.prompt('Answer')).toBe('Public protocol fixture answer');
  } finally { expect(await session.close()).toBe(true); await log.remove(); }
});
// R82: a discussion runs in a folder of Converoom's and a part in a copy of the project, both new to Cursor.
it('starts Cursor with its folder trusted, for a discussion and for a part of a code change', async () => {
  for (const discussion of [true, false]) {
    const log = await vendorLog();
    const session = await startManaged('cursor', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path }, discussion);
    try {
      expect((await log.read()).find((c) => c.method === 'initialize')?.args).toEqual(['acp', '--trust']);
      expect(await session.prompt('Answer')).toBe('Public protocol fixture answer');
    } finally { expect(await session.close()).toBe(true); await log.remove(); }
  }
});
// R48: Cursor's note before a tool call ran straight into its answer in a live room ("...the room discussion.Approach: ...").
it('starts a new paragraph where an agent\'s text resumes after a tool call, and joins text chunks without one as they are', async () => {
  const session = await startManaged('cursor', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'narrated' });
  try { expect(await session.prompt('Respond')).toBe('I will read the files first.\n\nApproach: one module.'); }
  finally { expect(await session.close()).toBe(true); }
});
// R44: Cursor's first live seat opened a browser sign-in that the owner could not finish in 30 seconds, and the turn failed with a bare timeout.
it('gives Cursor five minutes to finish its sign-in, and says what to do when a sign-in does not finish', async () => {
  expect([signInWait('cursor'), signInWait('grok'), signInWait('codex')]).toEqual([300000, 30000, 30000]);
  const session = startManaged('grok', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'auth-hang' });
  await expect(session).rejects.toMatchObject({ code: 'authentication',
    message: 'Grok Build did not finish its sign-in (authenticate) within 30 seconds. If a sign-in opened in your browser, finish it there, or sign in with its own CLI, then try again.' });
}, 60000);
it('starts Antigravity on the sign-in it already has, with no sign-in call, and refuses a session that reports no Google account plan', async () => {
  const log = await vendorLog();
  const session = await startManaged('antigravity', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'public', CONVEROOM_VENDOR_LOG: log.path });
  try {
    expect((await log.read()).map((c) => c.method)).not.toContain('authenticate');
    expect(await session.prompt('Answer')).toBe('Public protocol fixture answer');
  } finally { expect(await session.close()).toBe(true); await log.remove(); }
  await expect(startManaged('antigravity', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'api-only' }))
    .rejects.toMatchObject({ code: 'subscription_required', message: expect.stringMatching(/did not report a Google account plan/), stopped: true });
});
it('names the request a vendor refused or left unanswered', async () => {
  await expect(bounded(new Promise(() => {}), 10, 'session/new')).rejects.toMatchObject({ code: 'protocol_timeout', message: 'Native protocol request timed out: session/new' });
  await expect(startManaged('qoder', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'auth-required' }))
    .rejects.toThrow(/^session\/new: Native authentication required/);
  const codex = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'quota' });
  try { await expect(codex.prompt('Respond')).rejects.toThrow(/^Vendor request turn\/start failed: Quota exhausted/); }
  finally { expect(await codex.close()).toBe(true); }
});
it('reports the reason Codex gives for a failed turn, ignores plain text on its output and names a line that is not JSON', async () => {
  const failed = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'error-notice' });
  try { await expect(failed.prompt('Respond')).rejects.toMatchObject({ code: 'vendor_turn_failed', message: 'Codex turn failed: The model is at capacity' }); }
  finally { expect(await failed.close()).toBe(true); }
  const noisy = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'noise' });
  try { expect(await noisy.prompt('Respond')).toBe('Public protocol fixture answer'); }
  finally { expect(await noisy.close()).toBe(true); }
  const broken = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'broken' });
  try { await expect(broken.prompt('Respond')).rejects.toMatchObject({ code: 'protocol_error', message: expect.stringMatching(/^Malformed vendor JSON-RPC response: \{"jsonrpc": broken/) }); }
  finally { await broken.close(); }
});
it('lets a managed ACP seat use its own room tools without asking the owner, and still asks for any other tool', async () => {
  const mcp = { name: 'converoom', command: process.execPath, args: ['--version'], env: [] };
  for (const [name, asked] of [['mcp_converoom_room_post', false], ['mcp__converoom__room_get', false],
    ['mcp_converoom_room_archive', true], ['mcp_other_room_post', true]] as const) {
    const seen: ToolArgs[] = [];
    const session = await startManaged('antigravity', process.cwd(), async (scope) => { seen.push(scope); return false; },
      { CONVEROOM_VENDOR_FIXTURE: 'mcp-tool:' + name }, true, mcp);
    try {
      expect(await session.prompt('Use a tool')).toBe(asked ? 'Permission denied' : 'Permission allowed');
      expect(seen).toHaveLength(asked ? 1 : 0);
    } finally { expect(await session.close()).toBe(true); }
  }
  // A session that was given no room bridge has no server of Converoom's to recognise.
  const bare = await startManaged('antigravity', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'mcp-tool:mcp_converoom_room_post' });
  try { expect(await bare.prompt('Use a tool')).toBe('Permission denied'); }
  finally { expect(await bare.close()).toBe(true); }
  // Cursor's own form, which named six room tool calls in a live room (R45); each then waited for the owner.
  for (const [title, asked] of [['converoom-room_post: room_post', false], ['converoom-review_verdict: review_verdict', false],
    ['converoom-room_archive: room_archive', true], ['other-room_post: room_post', true]] as const) {
    const seen: ToolArgs[] = [];
    const session = await startManaged('cursor', process.cwd(), async (scope) => { seen.push(scope); return false; },
      { CONVEROOM_VENDOR_FIXTURE: 'mcp-title:' + title }, true, mcp);
    try {
      expect(await session.prompt('Use a tool'), title).toBe(asked ? 'Permission denied' : 'Permission allowed');
      expect(seen).toHaveLength(asked ? 1 : 0);
    } finally { expect(await session.close()).toBe(true); }
  }
  expect([ownRoomTool({ title: 'converoom-room_inbox' }, 'converoom'), ownRoomTool({ title: 'converoom-room_post: room_inbox' }, 'converoom'),
    ownRoomTool({ title: 'converoom-room_post: room_post', kind: 'execute' }, 'converoom'),
    ownRoomTool({ title: 'converoom-room_post: room_post: room_post' }, 'converoom')]).toEqual([true, false, false, false]);
  expect(ownRoomTool({ title: 'mcp_converoom_room_inbox' }, 'converoom')).toBe(true);
  expect(ownRoomTool({ name: 'mcp_converoom_room_post', kind: 'execute' }, 'converoom')).toBe(false);
  expect(ownRoomTool({ name: 'mcp_converoom_room_post', kind: 'other', locations: [{ path: 'notes.txt' }] }, 'converoom')).toBe(false);
  expect(ownRoomTool({ name: 'Run mcp_converoom_room_post' }, 'converoom')).toBe(false);
  expect(ownRoomTool(undefined, 'converoom')).toBe(false);
});
it('posts Codex\'s answer without its working notes, and everything when nothing is marked as an answer', async () => {
  const session = await startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'phases' });
  try { expect(await session.prompt('Respond')).toBe('The name is fixture.\n\nThe version is 1.0.0.'); }
  finally { expect(await session.close()).toBe(true); }
  expect(codexAnswer([{ text: 'Looking.', phase: 'commentary' }, { text: 'Done.', phase: 'final_answer' }])).toBe('Done.');
  // A model that marks nothing, as Codex's own types warn: all of it is the answer, as before.
  expect(codexAnswer([{ text: 'First part. ' }, { text: 'Second part.', phase: null }])).toBe('First part.\n\nSecond part.');
  expect(codexAnswer([{ text: 'Looking.', phase: 'commentary' }, { text: 'Unmarked answer.' }])).toBe('Unmarked answer.');
  expect(codexAnswer([{ text: 'Only a note.', phase: 'commentary' }])).toBe('Only a note.');
  expect(codexAnswer([])).toBe('');
});
it('reads the tokens each vendor reports for a turn, and records nothing a vendor did not report', async () => {
  const run = async (product: Parameters<typeof startManaged>[0], scenario: string, prompts: number) => {
    const session = await startManaged(product, process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: scenario });
    const seen: unknown[] = [];
    try {
      expect(session.usage?.()).toBeUndefined();
      for (let i = 0; i < prompts; i++) {
        expect(await session.prompt('Respond')).toBe('Public protocol fixture answer');
        seen.push(session.usage?.());
      }
    } finally { expect(await session.close()).toBe(true); }
    return seen;
  };
  // Claude Code: the tokens on its result line. Its own cost and per-model figures are not read.
  expect(await run('claude', 'usage', 1)).toEqual([{ input: 9, output: 612, cacheRead: 41210, cacheWrite: 5234 }]);
  // Codex: the thread's running total at the end of each turn, less the total before it. Another thread's total is ignored.
  expect(await run('codex', 'usage', 2)).toEqual([{ input: 25000, cacheRead: 20000, cacheWrite: 0, output: 900, thought: 300, total: 25900 },
    { input: 15000, cacheRead: 13000, cacheWrite: 0, output: 400, thought: 110, total: 15400 }]);
  // An ACP agent: the prompt response's usage, as OpenCode sends it, read the same way for every ACP product.
  for (const product of ['opencode', 'cursor'] as const)
    expect(await run(product, 'usage', 1)).toEqual([{ input: 1830, output: 412, total: 48722, thought: 96, cacheRead: 46100, cacheWrite: 284 }]);
  // A count that is not a whole number of tokens is left out, and a vendor that reports nothing gives no usage at all.
  expect(await run('qoder', 'usage-odd', 1)).toEqual([{ total: 700 }]);
  for (const product of ['claude', 'codex', 'kiro'] as const) expect(await run(product, 'public', 1)).toEqual([undefined]);
});
it('refuses a Codex thread that its own config starts on a model the account is not offered, before the prompt', async () => {
  const log = await vendorLog();
  try {
    await expect(startManaged('codex', process.cwd(), async () => false, { CONVEROOM_VENDOR_FIXTURE: 'other-model', CONVEROOM_VENDOR_LOG: log.path }))
      .rejects.toMatchObject({ code: 'profile_unsupported', notStarted: true, stopped: true,
        message: "Codex is set to start gpt-other, which it does not offer this account. It offers: gpt-fixture. Choose one in the seat's Model and effort" });
    expect((await log.read()).map((c) => c.method).at(-1)).toBe('model/list');
  } finally { await log.remove(); }
});
