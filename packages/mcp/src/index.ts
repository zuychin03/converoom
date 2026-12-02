import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { TOOL_DEFINITIONS, validateToolArgs } from './tools.js';
import { join } from 'node:path';
import { MANAGED_TOOLS, type ManagedScope } from './managed.js';
import { RuntimeUnavailable, runtimeCaller, type AutoStart } from './runtime.js';
import { SHARED_READS, SHARED_WRITES } from '../../core/src/membership.js';
import { mountReadServices } from './read-services.js';
import { readCredential } from '../../../apps/cli/src/credentials.js';
import {
  CHANNEL_INSTRUCTIONS, CURSOR_FIELD, CURSOR_FIELD_SCHEMA, CURSOR_INSTRUCTIONS, OPENCODE_INSTRUCTIONS, channelNotice, cursorHeaders, opencodeHeaders,
  watchWakes,
} from './wakes.js';
import { PANEL_TOOLS, PANEL_URI, supportsPanel } from './panel.js';
export async function serveMcp(
  dataDir: string,
  client: string,
  credentialFile?: string,
  autoStart?: AutoStart,
): Promise<void> {
  const credential = await readCredential<{ token: string; principalId: string; scope?: ManagedScope; remoteConnectionId?: string }>(
    credentialFile ?? join(dataDir, 'clients', client + '.json'));
  // FR-40: only an unscoped Claude Code connection offers the channel, and each MCP process is its own wake session.
  const local = !credential.scope && !credential.remoteConnectionId;
  const sessionId = client === 'claude' && local ? randomUUID() : undefined;
  // An OpenCode session is named per call instead, and only when Converoom's own OpenCode server started this process.
  const opencodeServer = client === 'opencode' && local ? process.env.CONVEROOM_OPENCODE_SERVER || undefined : undefined;
  // A Cursor chat is named per call too, by the field Converoom's Cursor hook adds; the daemon checks its proof.
  const cursor = client === 'cursor' && local;
  const instructions = opencodeServer ? OPENCODE_INSTRUCTIONS : cursor ? CURSOR_INSTRUCTIONS : undefined;
  const server = new Server(
    { name: 'converoom', version: '0.3.2' },
    sessionId
      ? { capabilities: { tools: {}, resources: {}, prompts: {}, experimental: { 'claude/channel': {} } }, instructions: CHANNEL_INSTRUCTIONS }
      : { capabilities: { tools: {}, resources: {}, prompts: {} }, ...(instructions ? { instructions } : {}) },
  );
  // FR-67: offered only to an unscoped local connection whose client declared MCP Apps; others keep the text result and room link.
  const panel = () => !credential.scope && !credential.remoteConnectionId && supportsPanel(server.getClientCapabilities());
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOL_DEFINITIONS.filter((t) => (!credential.scope || MANAGED_TOOLS.has(t.name)) &&
      (!(credential.remoteConnectionId || credential.scope?.remoteConnectionId) || SHARED_READS.has(t.name) || SHARED_WRITES.has(t.name) || t.name === 'runtime_capabilities')).map((t) => ({
      ...t,
      inputSchema: { ...t.inputSchema, type: 'object' as const,
        ...(cursor ? { properties: { ...t.inputSchema.properties, [CURSOR_FIELD]: CURSOR_FIELD_SCHEMA } } : {}) },
      ...(PANEL_TOOLS.has(t.name) && panel() ? { _meta: { ui: { resourceUri: PANEL_URI } } } : {}),
    })),
  }));
  const call = runtimeCaller({ dataDir, client, token: credential.token, autoStart, sessionId });
  const command = async (name: string, given: Record<string, unknown>, meta?: Record<string, unknown>) => {
    const { args, headers } = cursor ? cursorHeaders(given) : { args: given, headers: {} };
    validateToolArgs(name, args);
    return call(name, args, { ...opencodeHeaders(opencodeServer, meta), ...headers });
  };
  mountReadServices(server, async (name, args) => {
    const { response, value } = await command(name, args);
    if (!response.ok) throw new Error(value.error?.message ?? 'Room resource unavailable');
    return value.result;
  }, credential.scope?.roomId, panel);
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const args = request.params.arguments ?? {};
      const { response, value } = await command(request.params.name, args, request.params._meta);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(value) }],
        structuredContent: value,
        isError: !response.ok,
      };
    } catch (e) {
      const value = { error: e instanceof RuntimeUnavailable
        ? { code: e.code, message: e.message, committed: e.committed, retrySafe: e.retrySafe, startCommand: e.startCommand }
        : { message: e instanceof Error ? e.message : 'Bridge unavailable', committed: null, retrySafe: false } };
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(value),
          },
        ],
        structuredContent: value,
        isError: true,
      };
    }
  });
  await server.connect(new StdioServerTransport());
  if (!sessionId) return;
  // The wake stream would otherwise keep this process, and its session, alive after the client has gone.
  const stop = new AbortController(), end = () => stop.abort();
  process.stdin.once('end', end).once('close', end);
  server.onclose = end;
  void watchWakes({ dataDir, token: credential.token, sessionId, signal: stop.signal,
    onWake: (wake) => server.notification(channelNotice(wake)) });
}
