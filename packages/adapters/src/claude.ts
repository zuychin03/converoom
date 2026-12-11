import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { launch, run } from './process.js';
import { notStarted, stopped } from './acp.js';
import { ConveroomError, type SeatProfile, type ToolArgs } from '../../shared/src/contracts.js';
import { redactPublic } from '../../store/src/index.js';
import { MANAGED_TOOLS, type ManagedMcp } from '../../mcp/src/managed.js';
import type { ManagedSession, PermissionHandler } from './index.js';
import { tokenUsage } from './usage.js';

type Entry = { command: string; args: string[] };
const INSTRUCTIONS = 'Participate in a Converoom room. Return only the public answer, preserve dissent, follow the assigned workspace and task scope. ' +
  'Use the supplied Converoom MCP tools for public room context and directed replies. Do not commit, push, deploy or use a separately billed API provider.';
const APPROVALS = 'converoom-approvals';
// Claude Code's built-in tools by ACP tool kind: file work, a command or a lookup. Any other tool, an MCP server's included, has no kind and keeps its name.
const TOOL_KINDS: Record<string, string> = { Read: 'read', NotebookRead: 'read', Glob: 'search', Grep: 'search', LS: 'search',
  Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit', Bash: 'execute', PowerShell: 'execute', WebFetch: 'fetch', WebSearch: 'fetch' };
// A server-sent-events comment line: it keeps the stream open and carries no message.
const WAITING = ': waiting for the owner\n\n';
// Sign-in methods `claude auth status` reports for a Claude plan; api_key, api_key_helper and third_party are refused.
const PLAN_SIGN_IN = new Set(['claude.ai', 'oauth_token']);
const KEEP_ENV = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_GIT_BASH_PATH']);

// A parent Claude Code session's variables (bare mode, a gateway URL, API keys) would change which sign-in the managed process uses.
export function claudeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scrubbed: NodeJS.ProcessEnv = { ...env };
  for (const name of Object.keys({ ...process.env, ...env }))
    if (/^(CLAUDE|ANTHROPIC)/i.test(name) && !KEEP_ENV.has(name.toUpperCase())) scrubbed[name] = undefined;
  return scrubbed;
}

// Reads only the sign-in method Claude Code reports about itself; no credential and no model call.
export async function claudeSignIn(entry: Entry, cwd: string, env: NodeJS.ProcessEnv, waitMs = 20000): Promise<'plan' | 'signed_out' | 'other'> {
  const status = await run(entry.command, [...entry.args, 'auth', 'status', '--json'], cwd, waitMs, claudeEnv(env));
  const method = /"authMethod"\s*:\s*"([^"]*)"/.exec(status.output)?.[1];
  if (method === undefined) throw new ConveroomError(status.timedOut ? 'vendor_timeout' : 'vendor_error',
    'Claude Code did not report its sign-in. Update Claude Code, then try again', 409);
  return method === 'none' ? 'signed_out' : PLAN_SIGN_IN.has(method) ? 'plan' : 'other';
}

// Claude Code's permission prompt tool, as just enough MCP over loopback HTTP: it asks before each call that needs approval, and the owner decides.
// Claude Code drops a request that has no response within about 60 seconds (seen live with 2.1.319), and the owner has longer than that,
// so a tool call is answered at once as an event stream and the decision follows on it.
async function approvals(onPermission: PermissionHandler, sessionId: string, cwd: string, live: () => boolean) {
  const secret = randomBytes(32).toString('base64url');
  const tool = { name: 'approve', description: 'Asks the room owner to approve a tool call. Claude Code calls this itself; do not call it.',
    inputSchema: { type: 'object', additionalProperties: true } };
  const decide = async (args: ToolArgs) => {
    // The same name, kind and location fields an ACP agent sends, so one rule can tell work in the turn's folder from anything else.
    const title = String(args.tool_name ?? 'tool'), input = (args.input && typeof args.input === 'object' ? args.input : {}) as ToolArgs;
    const path = input.file_path ?? input.path ?? input.notebook_path;
    const toolCall = { title, name: title, ...(TOOL_KINDS[title] ? { kind: TOOL_KINDS[title] } : {}),
      ...(typeof path === 'string' && path ? { locations: [{ path: isAbsolute(path) ? path : resolve(cwd, path) }] } : {}), rawInput: args.input };
    const allowed = live() && await onPermission(redactPublic({ sessionId, toolCall })).catch(() => false);
    return JSON.stringify(allowed && live() ? { behavior: 'allow', updatedInput: args.input ?? {} }
      : { behavior: 'deny', message: 'The room owner did not approve this.' });
  };
  const http = createServer((request, response) => void (async () => {
    if (request.method !== 'POST' || request.headers.authorization !== 'Bearer ' + secret) {
      response.writeHead(request.method === 'POST' ? 401 : 405).end();
      return;
    }
    let raw = '';
    for await (const chunk of request) {
      raw += String(chunk);
      if (raw.length > 1048576) { response.writeHead(413).end(); return; }
    }
    const message = JSON.parse(raw) as { id?: unknown; method?: string; params?: ToolArgs };
    if (Array.isArray(message)) { response.writeHead(400).end(); return; }
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    const reply = (body: ToolArgs) => JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body });
    const json = (body: ToolArgs) => { response.writeHead(200, { 'content-type': 'application/json' }).end(reply(body)); };
    if (message.method === 'initialize') json({ result: { protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: APPROVALS, version: '0.6.0' } } });
    else if (message.method === 'ping') json({ result: {} });
    else if (message.method === 'tools/list') json({ result: { tools: [tool] } });
    else if (message.method !== 'tools/call' || message.params?.name !== tool.name) json({ error: { code: -32601, message: 'Method not found' } });
    else {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.flushHeaders();
      response.write(WAITING);
      const beat = setInterval(() => response.write(WAITING), 15000);
      try {
        const text = await decide((message.params.arguments ?? {}) as ToolArgs);
        response.end('event: message\ndata: ' + reply({ result: { content: [{ type: 'text', text }] } }) + '\n\n');
      } finally { clearInterval(beat); }
    }
  })().catch(() => { if (!response.headersSent) response.writeHead(400); response.end(); }));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  return {
    config: { type: 'http', url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/mcp`, headers: { Authorization: 'Bearer ' + secret } },
    stop: () => new Promise<void>((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }),
  };
}

const sameModel = (wanted: string, started: string) => started === wanted || started.includes(wanted) || wanted.includes(started);
const exited = (child: ChildProcessWithoutNullStreams) => new Promise<boolean>((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => resolve(false), 5000);
  child.once('close', () => { clearTimeout(timer); resolve(true); });
});

// One `claude -p` process per prompt, on the owner's own Claude plan sign-in and with the owner's own Claude Code setup.
export async function startClaude(entry: Entry, cwd: string, onPermission: PermissionHandler, env: NodeJS.ProcessEnv,
  readOnly: boolean, mcp?: ManagedMcp, profile?: SeatProfile, readDirs: string[] = []): Promise<ManagedSession> {
  const scrubbed = claudeEnv(env), id = randomUUID();
  let child: ChildProcessWithoutNullStreams | undefined, closed = false, cancelled = false, running = false, usage: ReturnType<typeof tokenUsage>;
  let gate: Awaited<ReturnType<typeof approvals>> | undefined, folder: string | undefined;
  const cleanup = async () => {
    await gate?.stop();
    if (folder) await rm(folder, { recursive: true, force: true }).catch(() => {});
  };
  try {
    const signIn = await claudeSignIn(entry, cwd, env);
    if (signIn !== 'plan') throw new ConveroomError('subscription_required', signIn === 'signed_out'
      ? 'Sign in to Claude Code with your Claude plan using claude auth login'
      : 'Claude Code is signed in with an API key or another provider. Managed sessions use a Claude plan sign-in only', 403);
    gate = await approvals(onPermission, id, cwd, () => running && !closed && !cancelled);
    folder = await mkdtemp(join(tmpdir(), 'converoom-claude-'));
    const config = join(folder, 'mcp.json');
    await writeFile(config, JSON.stringify({ mcpServers: {
      ...(mcp ? { [mcp.name]: { command: mcp.command, args: mcp.args, env: Object.fromEntries(mcp.env.map((e) => [e.name, e.value])) } } : {}),
      ...(gate ? { [APPROVALS]: gate.config } : {}),
    } }), { mode: 0o600 });
    const args = [...entry.args, '-p', '--output-format', 'stream-json', '--verbose', '--mcp-config', config,
      // The room keeps the record of a turn, so Claude Code saves no transcript of its own under the owner's projects folder.
      '--no-session-persistence', '--session-id', id, '--append-system-prompt', INSTRUCTIONS,
      // The owner's settings, plugins, skills and MCP servers load as in their own sessions. Manual mode sends whatever those settings
      // do not already allow to the permission prompt tool, whichever default mode the settings name (flag names from 2.1.319's help).
      '--permission-mode', 'manual', '--permission-prompt-tool', `mcp__${APPROVALS}__approve`,
      ...(mcp ? ['--allowedTools', [...MANAGED_TOOLS].map((tool) => `mcp__${mcp.name}__${tool}`).join(',')] : []),
      // Claude Code keeps its file tools to its working folders. Naming the folder lets it read there; a change there still comes to the owner.
      ...(readDirs.length ? ['--add-dir', ...readDirs] : []),
      ...(profile?.model ? ['--model', profile.model] : []), ...(profile?.effort ? ['--effort', profile.effort] : [])];
    const applied = { ...(profile?.model ? { model: profile.model } : {}), ...(profile?.effort ? { effort: profile.effort } : {}) };
    return {
      id, product: 'claude', ...(profile?.model || profile?.effort ? { profile: applied } : {}),
      capabilities: ['prompt', 'cancel', ...(!readOnly ? ['owner-approved-edits'] : [])],
      prompt: (text) => {
        if (closed) return Promise.reject(notStarted(new ConveroomError('vendor_disconnected', 'Native session is closed')));
        if (child) return Promise.reject(notStarted(new ConveroomError('session_busy', 'A Claude Code session takes one prompt')));
        const native = child = launch(entry.command, args, cwd, scrubbed);
        running = true;
        usage = undefined;
        return new Promise<string>((resolve, reject) => {
          let settled = false, errors = '';
          const finish = (error?: Error, answer = '') => {
            if (settled) return;
            settled = true; running = false;
            if (error) { native.kill(); reject(error); } else resolve(answer);
          };
          native.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000); });
          native.once('error', (error) => finish(error));
          native.once('close', () => finish(cancelled ? new ConveroomError('cancelled', 'Claude Code stopped at the cancel request')
            : new ConveroomError('vendor_disconnected', ('Claude Code exited before answering. ' + redactPublic(errors.trim()).slice(-300)).trim())));
          createInterface({ input: native.stdout }).on('line', (line) => {
            let event: ToolArgs;
            try { event = JSON.parse(line) as ToolArgs; } catch { return; }
            if (event.type === 'system' && event.subtype === 'init') {
              const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers as ToolArgs[] : [];
              if (mcp && servers.find((s) => s.name === mcp.name)?.status === 'failed')
                finish(new ConveroomError('vendor_turn_failed', 'Claude Code could not start Converoom\'s room tools'));
              else if (typeof event.apiKeySource === 'string' && event.apiKeySource !== 'none')
                finish(new ConveroomError('subscription_required', 'Claude Code started with an API key. Managed sessions use a Claude plan sign-in only', 403));
              else if (profile?.model && typeof event.model === 'string' && !sameModel(profile.model, event.model))
                finish(new ConveroomError('profile_unsupported', `Claude Code started ${event.model} instead of ${profile.model}`, 409));
            } else if (event.type === 'result') {
              const answer = typeof event.result === 'string' ? event.result : '';
              // The result event carries the whole process's tokens, and a process runs one turn. An error result reports them too.
              const counts = (event.usage ?? {}) as ToolArgs;
              usage = tokenUsage({ input: counts.input_tokens, output: counts.output_tokens, cacheRead: counts.cache_read_input_tokens,
                cacheWrite: counts.cache_creation_input_tokens });
              // An unknown model fails before any model call, with this marker on stderr and this sentence as the result (seen live with 2.1.319).
              if (profile?.model && event.is_error === true && (errors.includes('unrecognized_model') || /issue with the selected model/i.test(answer)))
                finish(notStarted(new ConveroomError('profile_unsupported', `Claude Code does not offer the model ${profile.model}`, 409)));
              else if (event.subtype !== 'success' || event.is_error === true)
                finish(new ConveroomError('vendor_turn_failed', ('Claude Code ' + (event.subtype === 'success' ? 'reported an error' : 'turn ' + String(event.subtype ?? 'failed'))
                  + '. ' + redactPublic(answer).slice(0, 300)).trim()));
              else if (Buffer.byteLength(answer, 'utf8') > 1048576) finish(new ConveroomError('output_limit', 'Native public response exceeded 1 MiB'));
              else finish(undefined, redactPublic(answer));
            }
          });
          native.stdin.on('error', () => {});
          native.stdin.end(text);
        });
      },
      usage: () => usage,
      cancel: async () => { cancelled = true; child?.kill(); },
      close: async () => {
        closed = true; running = false;
        child?.kill();
        const done = child ? await exited(child) : true;
        await cleanup();
        return done;
      },
    };
  } catch (error) {
    await cleanup();
    throw stopped(error, true);
  }
}
