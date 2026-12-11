import { it, expect } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, issueBridgeCredential, VERSION } from '../apps/daemon/src/server.js';
import { cursorHookCommand, installCursorHooks } from '../apps/cli/src/cursor-hooks.js';
import { FIRST_BYTE_MS } from '../apps/cli/src/cursor-hook.js';
import type { Attachment } from '../packages/core/src/attachments.js';
import type { Seat, ToolArgs } from '../packages/shared/src/contracts.js';

const HOOK = join(process.cwd(), 'dist', 'cursor-hook.js');
const CHAT = '762e5425-155c-463b-881d-e03297f0b741', OTHER = '8e28e5ef-0558-43b3-bc11-5130c5513442';
const run = promisify(execFile);

async function until<T>(read: () => T | undefined | false | Promise<T | undefined | false>, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting');
    await sleep(50);
  }
}

// R37: the first PowerShell on a loaded machine starts slowly, which is what Cursor's own pipe meets, but the first hook call need not.
let warmed: Promise<unknown> | undefined;
async function fixture() {
  await (warmed ??= run('powershell.exe', ['-NoProfile', '-Command', 'exit'], { timeout: 60000, windowsHide: true }));
  const dir = await mkdtemp(join(tmpdir(), 'converoom-cursor-'));
  const runtime = await createRuntime(dir, { noScheduler: true });
  const server = await createServer(runtime, { port: 0, wakeTickMs: 50, controlToken: 'control' });
  await writeFile(join(dir, 'runtime.json'), JSON.stringify({ url: server.url, pid: process.pid, controlToken: 'control', version: VERSION, startedAt: Date.now() }));
  await mkdir(join(dir, 'clients'));
  await writeFile(join(dir, 'clients', 'cursor.json'), JSON.stringify(issueBridgeCredential(runtime, 'cursor')));
  const human = humanIdentity(runtime), clients: Client[] = [];
  // Exactly as Cursor runs a hook on Windows: the input JSON in a temp file, piped through PowerShell into the command.
  const hook = async (event: string, input: ToolArgs, dataDir = dir) => {
    const temp = join(dir, `hook-${Date.now()}-${Math.random()}.json`);
    await writeFile(temp, JSON.stringify({ hook_event_name: event, cursor_version: '3.29.15', ...input }));
    const command = cursorHookCommand(process.execPath, HOOK, event, dataDir);
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', `Get-Content '${temp}' -Raw -Encoding UTF8 | & { $input | ${command} }`],
      { timeout: 60000, windowsHide: true });
    return JSON.parse(stdout) as ToolArgs;
  };
  const mcp = async () => {
    const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
    const c = new Client({ name: 'cursor-vscode', version: '1.0.0' }, { capabilities: {} });
    await c.connect(new StdioClientTransport({ command: process.execPath, stderr: 'pipe',
      args: [join(process.cwd(), 'dist', 'cli.js'), 'mcp', '--client', 'cursor', '--data-dir', dir], env }));
    clients.push(c);
    // A tool call the way Cursor makes it: the model's arguments, then whatever the preToolUse hook put in their place.
    const call = async (name: string, args: ToolArgs, conversation = CHAT, hooked = true) => {
      const input = hooked ? (await hook('preToolUse', { conversation_id: conversation, tool_name: 'MCP:' + name, tool_input: args })).updated_input as ToolArgs : args;
      const r = await c.request({ method: 'tools/call', params: { name, arguments: input, _meta: { progressToken: 1 } } }, CallToolResultSchema);
      return { ok: r.isError !== true, value: JSON.parse((r.content as { text: string }[])[0]!.text) as ToolArgs };
    };
    return { c, call };
  };
  const close = async () => {
    for (const c of clients) await c.close();
    await server.close();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  return { dir, runtime, human, hook, mcp, close };
}

it('names the Cursor chat to Converoom only through its own hook, and never blocks Cursor when it cannot', async () => {
  const f = await fixture();
  try {
    const before = await f.hook('preToolUse', { conversation_id: CHAT, tool_name: 'MCP:room_list', tool_input: { clientKey: 'k' } });
    expect(before).toEqual({ updated_input: { clientKey: 'k', _converoomCursor: { conversationId: CHAT, proof: expect.stringMatching(/^[0-9a-f]{64}$/) } } });
    expect(Object.keys(before)).not.toContain('permission');
    const { c, call } = await f.mcp();
    expect(c.getInstructions()).toContain('Converoom wake');
    const tools = (await c.listTools()).tools;
    expect(tools.find((t) => t.name === 'seat_attach')?.inputSchema.properties).toHaveProperty('_converoomCursor');
    expect((await call('room_list', {})).ok).toBe(true);
    // Somewhere else, or with Converoom stopped, the hook answers at once with nothing.
    const missing = join(f.dir, 'missing');
    expect(await f.hook('stop', { conversation_id: CHAT, status: 'completed', loop_count: 0 }, missing)).toEqual({});
    expect(await f.hook('beforeSubmitPrompt', { conversation_id: CHAT, prompt: 'hi' }, missing)).toEqual({ continue: true });
    expect(await f.hook('preToolUse', { conversation_id: CHAT, tool_name: 'MCP:room_list', tool_input: {} }, missing)).toEqual({});
    expect(await f.hook('stop', { conversation_id: CHAT, status: 'completed', loop_count: 0 })).toEqual({});
  } finally {
    await f.close();
  }
}, 120000);

it('attaches a chat, wakes it as a turn ends or while its stop hook waits, and leaves a stopped turn alone', async () => {
  const f = await fixture();
  try {
    await f.runtime.core.dispatch(f.human, 'push_bridge_enable', { bridge: 'cursor' });
    const { call } = await f.mcp();
    // The owner's room, which the chat joins.
    const room = await f.runtime.core.dispatch(f.human, 'room_create', { title: 'Cursor room', objective: 'Wake the chat' }) as ToolArgs;
    const seatId = String(((await call('room_join', { roomId: room.id, clientKey: 'join' })).value.result as ToolArgs).id);
    expect(f.runtime.core.store.get<Seat>('seat', seatId)).toMatchObject({ product: 'cursor', mode: 'polling' });
    // The model filling the field itself, or a call with no hook, names no chat.
    const forged = await call('seat_attach', { roomId: room.id, clientKey: 'forged', _converoomCursor: { conversationId: CHAT, proof: '0'.repeat(64) } }, CHAT, false);
    expect(forged).toMatchObject({ ok: false, value: { error: { code: 'session_required' } } });
    expect((await call('seat_attach', { roomId: room.id, clientKey: 'bare' }, CHAT, false)).value).toMatchObject({ error: { code: 'session_required' } });
    const request = (await call('seat_attach', { roomId: room.id, clientKey: 'attach' })).value.result as ToolArgs;
    expect(request).toMatchObject({ status: 'pending', scope: { seatId, bridge: 'cursor', sessionId: CHAT } });
    await f.runtime.core.dispatch(f.human, 'permission_grant', { requestId: request.id });
    const attachment = () => f.runtime.core.store.get<Attachment>('attachment', seatId);

    expect(await f.hook('stop', { conversation_id: OTHER, status: 'completed', loop_count: 0 })).toEqual({});
    const check = await f.hook('stop', { conversation_id: CHAT, generation_id: 'g1', status: 'completed', loop_count: 0 });
    expect(check.followup_message).toMatch(new RegExp(`^Converoom wake [0-9a-f-]{36}: attachment check for your seat in room ${String(room.id)}\\.`));
    expect(await f.hook('beforeSubmitPrompt', { conversation_id: CHAT, prompt: check.followup_message })).toEqual({ continue: true });
    expect(attachment()?.wake?.deliveredAt).toBeGreaterThan(0);
    await call('room_inbox', { roomId: room.id });
    expect(attachment()).toMatchObject({ status: 'attached', tested: true });

    // Nothing due: the hook waits, the chat looks idle, and a mention wakes it.
    const held = f.hook('stop', { conversation_id: CHAT, status: 'completed', loop_count: 0 });
    await until(() => attachment()?.holdUntil);
    await f.runtime.core.dispatch(f.human, 'room_post', { roomId: room.id, text: 'Still there?', mentions: [{ seatId, intent: 'question' }] });
    const wake = await held;
    expect(wake.followup_message).toMatch(/^Converoom wake [0-9a-f-]{36}: your seat in room .* has something new\./);
    expect(JSON.stringify(wake)).not.toContain('Still there?');
    await f.hook('beforeSubmitPrompt', { conversation_id: CHAT, prompt: wake.followup_message });
    await call('room_inbox', { roomId: room.id });
    expect(attachment()?.wake).toBeUndefined();

    // The user typing during the wait ends it, and a stopped or failed turn is never followed up.
    const typed = f.hook('stop', { conversation_id: CHAT, status: 'completed', loop_count: 0 });
    await until(() => attachment()?.holdUntil);
    await f.hook('beforeSubmitPrompt', { conversation_id: CHAT, prompt: 'What is 2 plus 2?' });
    expect(await typed).toEqual({});
    await f.runtime.core.dispatch(f.human, 'room_post', { roomId: room.id, text: 'Another', mentions: [{ seatId, intent: 'question' }] });
    await sleep(5200);
    for (const status of ['aborted', 'error'])
      expect(await f.hook('stop', { conversation_id: CHAT, status, loop_count: 0 })).toEqual({});
    expect(await f.hook('stop', { conversation_id: CHAT, status: 'completed', loop_count: 10 })).toEqual({});
    expect((await f.hook('stop', { conversation_id: CHAT, status: 'completed', loop_count: 9 })).followup_message).toMatch(/has something new/);
  } finally {
    await f.close();
  }
}, 120000);

it('waits for an event that reaches the hook late, and answers a hook whose input never ends before the timeout Cursor is given', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-cursor-late-'));
  try {
    await writeFile(join(dir, 'runtime.json'), JSON.stringify({ url: 'http://127.0.0.1:9', controlToken: 'control' }));
    // The timeout Converoom writes for the hook, which must outlast the wait for the event's first byte.
    const file = join(dir, 'hooks.json');
    await installCursorHooks({ file, node: process.execPath, script: HOOK, dataDir: dir, holdMs: 0, tools: ['room_list'] });
    const timeout = (JSON.parse(await readFile(file, 'utf8')) as { hooks: { preToolUse: { timeout: number }[] } }).hooks.preToolUse[0]!.timeout;
    expect(FIRST_BYTE_MS + 1000).toBeLessThan(timeout * 1000);
    const hook = (input?: { text: string; after: number }) => new Promise<{ out: ToolArgs; ms: number }>((resolve, reject) => {
      const started = Date.now(), child = spawn(process.execPath, [HOOK, 'preToolUse', '--data-dir', dir], { windowsHide: true });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
      child.once('error', reject).once('close', () => resolve({ out: JSON.parse(out) as ToolArgs, ms: Date.now() - started }));
      if (input) setTimeout(() => child.stdin.end(input.text), input.after);
    });
    const event = JSON.stringify({ hook_event_name: 'preToolUse', conversation_id: CHAT, tool_name: 'MCP:room_list', tool_input: { clientKey: 'late' } });
    // Six seconds late, past the five the hook used to wait; and an input that stays open with nothing on it.
    const [late, open] = await Promise.all([hook({ text: event, after: 6000 }), hook()]);
    expect(late.out).toMatchObject({ updated_input: { clientKey: 'late', _converoomCursor: { conversationId: CHAT } } });
    expect(open.out).toEqual({});
    expect(open.ms).toBeGreaterThanOrEqual(FIRST_BYTE_MS - 100);
    expect(open.ms).toBeLessThan(timeout * 1000);
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}, 60000);
