import { it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { createServer, humanIdentity, issueBridgeCredential } from '../apps/daemon/src/server.js';
import type { ToolArgs } from '../packages/shared/src/contracts.js';
it('runs the same stdio room corpus for all eight vendor bridge identities', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-mcp-')),
    runtime = await createRuntime(dir, { noScheduler: true }),
    server = await createServer(runtime, { port: 0 });
  const clients: Client[] = [];
  const call = async (c: Client, name: string, args: ToolArgs) => {
    const r = await c.callTool({ name, arguments: args });
    expect(r.isError).not.toBe(true);
    return JSON.parse((r.content as { text: string }[])[0].text).result as ToolArgs;
  };
  const owner = humanIdentity(runtime), own = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, args) as Promise<ToolArgs>;
  try {
    await writeFile(join(dir, 'runtime.json'), JSON.stringify({ url: server.url }));
    await mkdir(join(dir, 'clients'));
    // The owner's room. Each connected chat joins it, posts, reads, and answers one turn the owner asks for.
    const room = await own('room_create', { title: 'Common contract', objective: 'One corpus for every bridge' });
    for (const product of ['codex', 'cursor', 'claude', 'opencode', 'antigravity', 'kiro', 'qoder', 'grok'] as const) {
      const credential = issueBridgeCredential(runtime, product);
      await writeFile(join(dir, 'clients', product + '.json'), JSON.stringify(credential));
      const c = new Client({ name: 'fixture-' + product, version: '1.0' }, { capabilities: {} });
      await c.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [
            join(process.cwd(), 'dist', 'cli.js'),
            'mcp',
            '--client',
            product,
            '--data-dir',
            dir,
          ],
          stderr: 'pipe',
        }),
      );
      clients.push(c);
      const tools = (await c.listTools()).tools.map((t) => t.name);
      expect([tools.includes('room_open'), tools.includes('room_create')]).toEqual([true, false]);
      const seat = await call(c, 'room_join', { roomId: room.id, name: product, clientKey: 'join' });
      expect(seat).toMatchObject({ product, mode: 'polling', role: 'member' });
      expect(seat.appUrl).toContain('/?room=');
      await call(c, 'room_post', { roomId: room.id, text: product + ' public position', clientKey: 'post' });
      const read = await call(c, 'room_read', { roomId: room.id, cursor: 0 });
      expect(JSON.stringify(read)).toContain(product + ' public position');
      const turn = await own('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Public polling response' });
      await call(c, 'turn_claim', { roomId: room.id, turnId: turn.id, clientKey: 'claim' });
      expect(await call(c, 'turn_complete', { roomId: room.id, turnId: turn.id,
        text: product + ' completed polling turn', clientKey: 'complete' })).toMatchObject({ status: 'completed' });
      await call(c, 'room_leave', { roomId: room.id, clientKey: 'leave' });
    }
    // One chat opens a room of its own. Nothing starts: this runtime has no scheduler.
    const opened = await call(clients[0], 'room_open', { goal: 'Agree the contract', team: [{ product: 'claude' }], clientKey: 'open' });
    expect(opened.appUrl).toContain('/?room=');
    expect((opened.team as ToolArgs[]).map((m) => [m.product, m.lead])).toEqual([['codex', true], ['claude', undefined]]);
    await own('room_close', { roomId: room.id });
  } finally {
    for (const c of clients) await c.close();
    await server.close();
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
it('answers runtime_unavailable through the stdio bridge, and starts nothing, when the runtime is not running and auto-start is off', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-mcp-'));
  const c = new Client({ name: 'fixture-unavailable', version: '1.0' }, { capabilities: {} });
  try {
    await mkdir(join(dir, 'clients'));
    await writeFile(join(dir, 'clients', 'codex.json'), JSON.stringify({ token: 'fixture-token', principalId: 'fixture' }));
    await c.connect(new StdioClientTransport({ command: process.execPath,
      args: [join(process.cwd(), 'dist', 'cli.js'), 'mcp', '--client', 'codex', '--data-dir', dir], stderr: 'pipe' }));
    const r = await c.callTool({ name: 'runtime_capabilities', arguments: {} });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toEqual({ error: { code: 'runtime_unavailable', message: expect.stringContaining('converoom start'),
      committed: false, retrySafe: true, startCommand: 'converoom start --data-dir "' + dir + '"' } });
    for (const file of ['runtime.json', 'runtime.lock', 'autostart.lock']) expect(existsSync(join(dir, file))).toBe(false);
  } finally {
    await c.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);
