import { createInterface } from 'node:readline';
import { readFile, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const product = process.argv[2];
const scenario = process.env.CONVEROOM_VENDOR_FIXTURE;
if (process.argv.includes('--version')) {
  console.log(product + ' fixture 1.0.0');
  process.exit(0);
}
// A vendor's own updater, under the name its CLI's help gives it.
if (['update', 'upgrade'].includes(process.argv[3])) {
  if (process.env.CONVEROOM_VENDOR_LOG) appendFileSync(process.env.CONVEROOM_VENDOR_LOG, JSON.stringify({ product, method: 'update', params: { args: process.argv.slice(3) } }) + '\n');
  console.log(scenario === 'update-fails' ? 'Could not reach the update server. token=sk-fixture-secret-123' : product + ' is up to date');
  process.exit(scenario === 'update-fails' ? 1 : 0);
}
// A CLI that has `agy acp` answers its help; the no-acp scenario stands in for an older CLI.
if (product === 'antigravity' && process.argv[3] === 'help') process.exit(scenario === 'no-acp' ? 1 : 0);
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
let client, roomId, pendingPrompt, clientCapabilities;
const nativeAuth = { grok: 'cached_token', antigravity: 'oauth-personal', cursor: 'cursor_login' }[product];
// Antigravity's and Cursor's CLIs start a session on the sign-in they already have; Grok's needs the call first, as its documentation shows.
let authenticated = scenario !== 'signed-out' && product !== 'grok';
let nextId = 500;
const efforts = ['minimal', 'medium', 'high', 'xhigh'].map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort }));
const config = {
  model: { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fixture-fast',
    options: [{ value: 'fixture-fast', name: 'Fast' }, { value: 'fixture-deep', name: 'Deep' }] },
  // As Cursor 2026.12.23 answered live: a model's value carries its settings, its name does not, and there is no choice of effort.
  ...(product === 'cursor' ? { model: { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fixture-fast[effort=high,fast=true]',
    options: [{ value: 'default[]', name: 'Auto' }, ...['fixture-fast', 'fixture-deep', 'fixture-switch'].map((name) => ({ value: name + '[effort=high,fast=true]', name }))] } }
    : { thought: { id: 'thought', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [{ group: 'levels', name: 'Levels', options: ['low', 'medium', 'high'].map((value) => ({ value, name: value })) }] } }),
  // OpenCode has no ACP modes; its plan mode is a session config option.
  ...(product === 'opencode' ? { mode: { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: 'build',
    options: [{ value: 'build', name: 'build' }, { value: 'plan', name: 'plan' }] } } : {}),
};
// To a client that asks for its finer model choice, Cursor names the models plainly and offers the levels of the model in use, under names that
// differ by model. Some have a switch in the same category, before the levels or instead of them (seen live with 2026.12.23).
const cursorLevels = {
  'fixture-fast': { effort: ['low', 'medium', 'high'] },
  'fixture-deep': { thinking: ['false', 'true'], reasoning: ['none', 'low', 'medium', 'high', 'extra-high'] },
  'fixture-switch': { thinking: ['false', 'true'] },
};
let finer = false;
function chooseFiner(model) {
  finer = true;
  config.model = { ...config.model, currentValue: model, options: [{ value: 'default', name: 'Auto' }, ...Object.keys(cursorLevels).map((name) => ({ value: name, name }))] };
  for (const id of ['effort', 'thinking', 'reasoning']) delete config[id];
  for (const [id, values] of Object.entries(cursorLevels[model] ?? {}))
    config[id] = { id, name: id, category: 'thought_level', type: 'select', currentValue: values[1], options: values.map((value) => ({ value, name: value })) };
}
const pending = new Map();
const ask = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  send({ id, method, params });
});
async function bridge(config) {
  if (!config || typeof config.command !== 'string' || !Array.isArray(config.args))
    throw new Error('Missing managed MCP configuration');
  const path = config.args[config.args.indexOf('--credential-file') + 1];
  roomId = JSON.parse(await readFile(path, 'utf8')).scope.roomId;
  client = new Client({ name: 'native-protocol-fixture', version: '1' }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: config.command, args: config.args, stderr: 'pipe' }));
  const tools = (await client.listTools()).tools.map((tool) => tool.name);
  if (!tools.includes('room_post') || tools.includes('room_create')) throw new Error('Wrong managed tool scope');
}
async function post() {
  const result = await client.callTool({ name: 'room_post', arguments: {
    roomId, text: product + ' protocol fixture MCP message', clientKey: 'protocol-post',
  } });
  if (result.isError) throw new Error('Managed MCP post rejected');
}
// Claude Code is a command line, not a JSON-RPC peer: `auth status --json`, then one print-mode run that reads its prompt from stdin.
async function claudeCli(args) {
  const record = (method, params) => { if (process.env.CONVEROOM_VENDOR_LOG) appendFileSync(process.env.CONVEROOM_VENDOR_LOG, JSON.stringify({ product, method, params }) + '\n'); };
  const idle = setInterval(() => {}, 1000);
  if (scenario === 'hang') await new Promise(() => {});
  // The line of Claude Code's help that names its model aliases.
  if (args.includes('--help')) {
    console.log('  --model <model>   Model for the current session. Provide an alias for the latest\n      model (e.g. \'fable\', \'opus\', or \'sonnet\') or a model\'s full name.');
    process.exit(0);
  }
  // As Claude Code 2.1.346 answered live: asked to initialise, it lists its models before any prompt. `older-cli` stands in for one that does not.
  if (args.includes('--input-format')) {
    record('initialize', { args });
    if (scenario === 'older-cli') process.exit(1);
    for await (const line of createInterface({ input: process.stdin })) {
      const { type, request_id, request: asked } = JSON.parse(line);
      if (type !== 'control_request' || asked.subtype !== 'initialize') process.exit(1);
      console.log(JSON.stringify({ type: 'system', subtype: 'status' }));
      console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response: { account: { email: 'owner@example.com' }, models: [
        { value: 'default', resolvedModel: 'claude-opus-fixture-2', displayName: 'Default (recommended)' }, { value: 'opus', resolvedModel: 'claude-opus-fixture-2', displayName: 'Opus' },
        { value: 'haiku', resolvedModel: 'claude-haiku-fixture-1', displayName: 'Haiku' }, { value: 'claude-opus-fixture-1', displayName: 'Opus 1' }] } } }));
    }
  }
  if (args[0] === 'auth') {
    record('auth/status', { args });
    const authMethod = scenario === 'signed-out' ? 'none' : scenario === 'api-only' ? 'api_key' : 'claude.ai';
    console.log(JSON.stringify({ loggedIn: authMethod !== 'none', authMethod, apiProvider: 'firstParty', email: 'owner@example.com' }));
    process.exit(authMethod === 'none' ? 1 : 0);
  }
  const value = (flag) => args[args.indexOf(flag) + 1];
  const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  const session_id = value('--session-id');
  const fail = (text) => { emit({ type: 'result', subtype: 'success', is_error: true, result: text, session_id }); process.exit(1); };
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  const leaked = Object.keys(process.env).filter((name) => /^(CLAUDECODE$|CLAUDE_CODE_|ANTHROPIC_)/.test(name));
  record('print', { args, leaked, prompt });
  for (const flag of ['-p', '--verbose', '--no-session-persistence']) if (!args.includes(flag)) fail('Missing ' + flag);
  // The owner's own setup loads, so nothing that keeps it out may be passed.
  for (const flag of ['--restricted', '--strict-mcp-config', '--disable-slash-commands', '--tools', '--permission-prompts'])
    if (args.includes(flag)) fail('Unexpected ' + flag);
  if (value('--output-format') !== 'stream-json' || leaked.length) fail('Wrong launch');
  const servers = JSON.parse(await readFile(value('--mcp-config'), 'utf8')).mcpServers;
  const gate = servers['converoom-approvals'];
  if (value('--permission-mode') !== 'manual' || value('--permission-prompt-tool') !== 'mcp__converoom-approvals__approve' || !gate) fail('Wrong approval route');
  emit({ type: 'system', subtype: 'init', session_id, apiKeySource: scenario === 'key-source' ? 'ANTHROPIC_API_KEY' : 'none',
    model: scenario === 'other-model' ? 'claude-other' : scenario === 'bad-model' ? value('--model')
      : args.includes('--model') ? 'claude-' + value('--model') + '-fixture' : 'claude-fixture',
    mcp_servers: servers.converoom ? [{ name: 'converoom', status: scenario === 'mcp-failed' ? 'failed' : 'connected', source: 'dynamic' }] : [] });
  // As Claude Code 2.1.319 answered an unknown model: the init line repeats the name, then an error result with no model call.
  if (scenario === 'bad-model') {
    process.stderr.write('[claude-code:unrecognized_model] ' + JSON.stringify({ model: value('--model'), query_source: 'sdk' }) + '\n');
    fail('There\'s an issue with the selected model (' + value('--model') + '). It may not exist or you may not have access to it. Run --model to pick a different model.');
  }
  if (scenario === 'cancel') await new Promise(() => {});
  if (scenario === 'drop') process.exit(1);
  if (scenario === 'quota') fail('Claude usage quota reached');
  let answer = 'Public protocol fixture answer';
  if (scenario === 'permission') {
    const response = await fetch(gate.url, { method: 'POST',
      headers: { ...gate.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'approve', arguments: {
        tool_name: 'Write', input: { file_path: join(process.cwd(), 'approved.txt'), content: 'Approved content' }, tool_use_id: 'tool-1' } } }) });
    // Claude Code gives up on a request with no response for a minute, so the decision has to come as an event stream.
    if (!response.headers.get('content-type')?.startsWith('text/event-stream')) fail('The approval was not streamed');
    const data = (await response.text()).split('\n').find((line) => line.startsWith('data: '));
    const decision = JSON.parse(JSON.parse(data.slice(6)).result.content[0].text);
    answer = decision.behavior === 'allow' && decision.updatedInput.content === 'Approved content' ? 'Permission allowed' : 'Permission denied';
  }
  if (scenario === 'output-limit') answer = '中'.repeat(400000);
  if (!scenario) { await bridge(servers.converoom); await post(); await client.close(); }
  emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: answer }] }, session_id });
  // P5: the result line as Claude Code prints it in stream-json, with the whole process's tokens and fields Converoom does not read.
  const used = scenario !== 'usage' ? {} : { duration_ms: 8123, duration_api_ms: 7010, num_turns: 3, total_cost_usd: 0.0812,
    usage: { input_tokens: 9, cache_creation_input_tokens: 5234, cache_read_input_tokens: 41210, output_tokens: 612,
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, service_tier: 'standard' },
    modelUsage: { 'claude-fixture': { inputTokens: 9, outputTokens: 612, cacheReadInputTokens: 41210, cacheCreationInputTokens: 5234, costUSD: 0.0812 } } };
  emit({ type: 'result', subtype: 'success', is_error: false, result: answer, session_id, ...used });
  clearInterval(idle);
  process.exit(0);
}
if (product === 'claude') await claudeCli(process.argv.slice(3));
async function request(message) {
  if (!message.method && pending.has(message.id)) {
    const wait = pending.get(message.id); pending.delete(message.id);
    if (message.error) wait.reject(new Error(message.error.message)); else wait.resolve(message.result);
    return;
  }
  if (message.method === 'session/cancel') {
    if (pendingPrompt) send({ id: pendingPrompt, result: { stopReason: 'cancelled' } });
    pendingPrompt = undefined; return;
  }
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    clientCapabilities = message.params.clientCapabilities;
    if (product === 'cursor' && clientCapabilities?._meta?.parameterizedModelPicker) chooseFiner('fixture-fast');
    const args = process.argv.slice(3);
    // Antigravity runs as `agy acp`, or as the separate agy_acp_server with no arguments when the CLI has no acp command.
    const expected = { cursor: ['acp', '--trust'], kiro: ['acp', '--agent-engine=v3', '--auth-method=cli'], opencode: ['acp'],
      qoder: ['--acp'], grok: ['--no-auto-update', 'agent', 'stdio'], antigravity: scenario === 'no-acp' ? [] : ['acp'] }[product];
    if (expected && JSON.stringify(args) !== JSON.stringify(expected)) throw new Error('Wrong vendor launch arguments');
    send({ id: message.id, result: product === 'codex' ? {} : {
      protocolVersion: scenario === 'wrong-protocol' ? 999 : 1,
      agentCapabilities: product === 'opencode' ? { sessionCapabilities: { delete: {} } } : product === 'antigravity' ? { sessionCapabilities: { close: {} } } : {},
      authMethods: product === 'grok'
        ? [{ id: scenario === 'api-only' ? 'xai.api_key' : 'cached_token', name: 'Cached native login' }]
        : product === 'opencode' ? [{ id: 'opencode-login', name: 'Login with opencode' }]
        : product === 'antigravity' ? [{ id: 'oauth-personal', name: 'Google native login' }]
        : product === 'cursor' ? [{ id: scenario === 'api-only' ? 'cursor_api_key' : 'cursor_login', name: 'Cursor login' }] : [],
    } });
  } else if (message.method === 'authenticate') {
    // As agy 1.5.22 did live: an authenticate call opens a browser sign-in and never answers in time. Cursor does the same when signed out.
    if (product === 'antigravity' || scenario === 'auth-hang') return;
    if (message.params.methodId !== nativeAuth)
      throw new Error('Non-native authentication selected');
    if (scenario === 'signed-out') throw new Error('Native sign-in expired');
    authenticated = true; send({ id: message.id, result: {} });
  } else if (message.method === 'account/read') {
    send({ id: message.id, result: { account: scenario === 'signed-out' ? null : { type: 'chatgpt', email: 'owner@example.com', planType: 'pro' } } });
  } else if (message.method === 'model/list') {
    send({ id: message.id, result: { data: [{ id: 'gpt-fixture', model: 'gpt-fixture', displayName: 'GPT fixture', hidden: false, isDefault: true,
      supportedReasoningEfforts: efforts, defaultReasoningEffort: 'medium' }], nextCursor: null } });
  } else if (message.method === 'thread/list') {
    send({ id: message.id, result: { data: [{ id: 'thread-fixture', preview: 'Plan the cache layer', createdAt: 1, updatedAt: 2, name: null }],
      nextCursor: null, backwardsCursor: null } });
  } else if (message.method === 'thread/read') {
    if (message.params.threadId !== 'thread-fixture') throw new Error('Unknown thread');
    send({ id: message.id, result: { thread: { id: 'thread-fixture', preview: 'Plan the cache layer', createdAt: 1, updatedAt: 2 } } });
  } else if (message.method === 'thread/items/list') {
    const items = [
      { turnId: 't1', item: { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'Plan the cache layer', text_elements: [] }] } },
      { turnId: 't1', item: { type: 'reasoning', id: 'r1', summary: ['private'] } },
      { turnId: 't1', item: { type: 'agentMessage', id: 'a1', text: 'Use a write-through cache. token=sk-fixture-secret-123' } },
      { turnId: 't2', item: { type: 'commandExecution', id: 'c1', command: 'ls' } },
      { turnId: 't2', item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'And eviction?', text_elements: [] }] } },
      { turnId: 't2', item: { type: 'agentMessage', id: 'a2', text: 'LRU with a 10 minute ceiling.' } },
    ];
    const ordered = message.params.sortDirection === 'desc' ? [...items].reverse() : items;
    const page = message.params.cursor === 'next' ? ordered.slice(3) : ordered.slice(0, 3);
    send({ id: message.id, result: { data: page.map((entry) => ({ ...entry, startedAtMs: null })),
      nextCursor: message.params.cursor === 'next' ? null : 'next', backwardsCursor: null } });
  } else if (message.method === 'thread/start') {
    const config = {};
    for (let i = 3; i < process.argv.length; i++) {
      if (process.argv[i] !== '-c') continue;
      const setting = process.argv[++i];
      const equal = setting.indexOf('=');
      config[setting.slice(0, equal)] = JSON.parse(setting.slice(equal + 1));
    }
    if (!scenario) {
      if (config['mcp_servers.converoom.required'] !== true) throw new Error('Bridge must be required');
      if (config['mcp_servers.converoom.default_tools_approval_mode'] !== 'approve') throw new Error('Bridge tools must be approved');
      await bridge({ command: config['mcp_servers.converoom.command'], args: config['mcp_servers.converoom.args'] });
    }
    send({ id: message.id, result: { thread: { id: 'fixture-thread' }, model: scenario === 'other-model' ? 'gpt-other' : message.params.model ?? 'gpt-fixture',
      reasoningEffort: null } });
  } else if (message.method === 'turn/interrupt') {
    send({ id: message.id, result: {} });
    send({ method: 'turn/completed', params: { turn: { status: 'interrupted' } } });
  } else if (message.method === 'turn/start') {
    if (scenario === 'quota') throw new Error('Quota exhausted');
    if (scenario === 'cancel') {
      await new Promise((resolve) => setTimeout(resolve, 300));
      send({ id: message.id, result: { turn: { id: 'fixture-turn' } } }); return;
    }
    if (scenario === 'drop') { send({ id: message.id, result: { turn: { id: 'fixture-turn' } } }); process.exit(1); }
    // Codex's own notification for a turn that failed, named error.
    if (scenario === 'error-notice') {
      send({ id: message.id, result: { turn: { id: 'fixture-turn' } } });
      send({ method: 'error', params: { error: { message: 'The model is at capacity', additionalDetails: null }, willRetry: false, threadId: 'fixture-thread', turnId: 'fixture-turn' } });
      return;
    }
    // Plain text on stdout, as a vendor's own child process can print, and then a line that is not valid JSON.
    if (scenario === 'noise') process.stdout.write('warning: a plugin printed this\n');
    if (scenario === 'broken') { process.stdout.write('{"jsonrpc": broken\n'); return; }
    send({ id: message.id, result: { turn: { id: 'fixture-turn' } } });
    if (!scenario) await post();
    // P5: Codex 0.173.0's running total for the thread after each model call; another thread's total is not this turn's.
    if (scenario === 'usage') {
      const totals = codexTotals.splice(0, codexTurns++ ? 1 : 2);
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'other-thread', turnId: 'other-turn', tokenUsage: { total: codexBreakdown([999999, 0, 0, 1, 0, 1000000]), last: codexBreakdown([1, 0, 0, 0, 0, 1]), modelContextWindow: 272000 } } });
      for (const total of totals)
        send({ method: 'thread/tokenUsage/updated', params: { threadId: 'fixture-thread', turnId: 'fixture-turn', tokenUsage: { total: codexBreakdown(total), last: codexBreakdown(total), modelContextWindow: 272000 } } });
    }
    // As Codex marks its messages: a working note first, then the answer in one or two parts.
    if (scenario === 'phases') for (const [phase, text] of [['commentary', 'I will read the file first.'], ['partial_answer', 'The name is fixture.'], ['final_answer', 'The version is 1.0.0.\n']])
      send({ method: 'item/completed', params: { item: { type: 'agentMessage', text, phase } } });
    else send({ method: 'item/completed', params: { item: { type: 'agentMessage', text: 'Public protocol fixture answer' } } });
    send({ method: 'turn/completed', params: { turn: { status: 'completed' } } });
  } else if (message.method === 'session/new') {
    if (!authenticated || scenario === 'auth-required') throw new Error('Native authentication required');
    if (!scenario && message.params.mcpServers.length) await bridge(message.params.mcpServers.find((server) => server.name === 'converoom'));
    send({ id: message.id, result: { sessionId: 'fixture-session', ...(scenario === 'no-config' ? {} : { configOptions: Object.values(config) }),
      // The plan Antigravity reports for a session on a Google account sign-in.
      ...(product === 'antigravity' && scenario !== 'api-only' ? { _meta: { antigravity: { tier: { name: 'Google AI Pro', id: 'g1-pro-tier' } } } } : {}) } });
  } else if (message.method === 'session/set_config_option') {
    const option = config[message.params.configId];
    if (!option) throw new Error('Unknown config option');
    if (scenario !== 'config-ignored') option.currentValue = message.params.value;
    if (finer && message.params.configId === 'model') chooseFiner(message.params.value);
    // Cursor saves the choice as its own default (seen live with 2026.12.23).
    if (product === 'cursor' && process.env.CURSOR_CONFIG_DIR)
      await writeFile(join(process.env.CURSOR_CONFIG_DIR, 'cli-config.json'), JSON.stringify({ model: { modelId: message.params.value } }));
    send({ id: message.id, result: { configOptions: Object.values(config) } });
  } else if (message.method === 'session/prompt') {
    if (scenario === 'live-terminal') {
      await ask('terminal/create', { sessionId: 'fixture-session', command: process.execPath,
        args: ['-e', "const{spawn}=require('child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync('descendant',String(c.pid));setInterval(()=>{},1000)"], cwd: process.cwd() });
      pendingPrompt = message.id; return;
    }
    if (scenario === 'terminal-resources') {
      const terminal = await ask('terminal/create', { sessionId: 'fixture-session', command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify(Object.fromEntries(["TEMP","TMP","TMPDIR","CONVEROOM_BUILD_DIR","CONVEROOM_TEST_DATA","CONVEROOM_FIXTURE_SAMPLE","CLIENT_SETTING"].map(k=>[k,process.env[k]]))))'],
        cwd: process.cwd(), env: [{ name: 'CLIENT_SETTING', value: 'approved' }, { name: 'TMP', value: 'unallocated' }] });
      await ask('terminal/wait_for_exit', { sessionId: 'fixture-session', terminalId: terminal.terminalId });
      const output = await ask('terminal/output', { sessionId: 'fixture-session', terminalId: terminal.terminalId });
      await ask('terminal/release', { sessionId: 'fixture-session', terminalId: terminal.terminalId });
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output.output.trim() },
      } } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (scenario === 'terminal-output') {
      const terminal = await ask('terminal/create', { sessionId: 'fixture-session', command: process.execPath,
        args: ['-e', 'process.stdout.write("中abc中abc")'], cwd: process.cwd(), outputByteLimit: 7 });
      await ask('terminal/wait_for_exit', { sessionId: 'fixture-session', terminalId: terminal.terminalId });
      const output = await ask('terminal/output', { sessionId: 'fixture-session', terminalId: terminal.terminalId });
      await ask('terminal/release', { sessionId: 'fixture-session', terminalId: terminal.terminalId });
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: output.output + '|' + (output.truncated ? 'truncated' : 'unbounded') },
      } } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (['client-tools', 'foreign-file', 'outside-file', 'outside-terminal', 'discussion-tools', 'denied-write', 'symlink-file'].includes(scenario)) {
      let answer;
      try {
        const sessionId = scenario === 'foreign-file' ? 'other-session' : 'fixture-session';
        const path = scenario === 'outside-file' ? join(dirname(process.cwd()), 'outside.txt')
          : scenario === 'symlink-file' ? join(process.cwd(), 'escape', 'approved.txt') : join(process.cwd(), 'approved.txt');
        if (scenario === 'client-tools') {
          if (!clientCapabilities.fs?.writeTextFile || !clientCapabilities.fs?.readTextFile || !clientCapabilities.terminal)
            throw new Error('Missing coding client capabilities');
          await ask('fs/write_text_file', { sessionId, path, content: 'Approved content' });
          const file = await ask('fs/read_text_file', { sessionId, path });
          const terminal = await ask('terminal/create', { sessionId, command: process.execPath,
            args: ['-e', 'console.log(process.argv[1])', 'literal $() "quoted" trailing\\'], cwd: process.cwd() });
          const exit = await ask('terminal/wait_for_exit', { sessionId, terminalId: terminal.terminalId });
          if (exit.exitCode !== 0) throw new Error('Terminal did not complete');
          const output = await ask('terminal/output', { sessionId, terminalId: terminal.terminalId });
          await ask('terminal/release', { sessionId, terminalId: terminal.terminalId });
          answer = file.content + '|' + output.output.trim();
        } else {
          if (scenario === 'outside-terminal') await ask('terminal/create', { sessionId, command: process.execPath,
            args: ['--version'], cwd: dirname(process.cwd()) });
          else if (scenario === 'denied-write') await ask('fs/write_text_file', { sessionId, path, content: 'Unapproved content' });
          else await ask('fs/read_text_file', { sessionId, path });
          throw new Error('Out-of-scope request accepted');
        }
      } catch (error) {
        if (scenario === 'client-tools' || error.message === 'Out-of-scope request accepted') throw error;
        answer = 'Client request denied';
      }
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer },
      } } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (scenario === 'narrated') {
      // As Cursor's agent does: a working note, a tool call, then the answer in two chunks.
      const update = (u) => send({ method: 'session/update', params: { sessionId: 'fixture-session', update: u } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I will read the files first.' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read words.js', kind: 'read', status: 'pending' });
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Approach: ' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one module.' } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (scenario === 'output-limit') {
      for (let n = 0; n < 5; n++) send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中'.repeat(131072) },
      } } });
      send({ id: message.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (scenario === 'cancel') { pendingPrompt = message.id; return; }
    if (scenario === 'quota') throw new Error('Quota exhausted');
    if (scenario?.startsWith('prompt-error:')) {
      send({ id: message.id, error: { code: Number(scenario.slice(13)), message: 'Fixture prompt rejection' } }); return;
    }
    // As agy 1.5.22 asks before it calls a tool on an MCP server it was given; the scenario carries the tool's name.
    if (scenario?.startsWith('mcp-tool:') || scenario?.startsWith('mcp-title:')) {
      // Cursor names the tool only in its title, as <server>-<tool>: <tool>.
      const titled = scenario.startsWith('mcp-title:'), name = scenario.slice(titled ? 10 : 9);
      const answer = await ask('session/request_permission', { sessionId: 'fixture-session',
        toolCall: titled ? { toolCallId: 'tool-2', title: name, kind: 'other', status: 'pending', rawInput: {} }
          : { toolCallId: 'tool-2', title: 'Run ' + name, kind: 'other', name, status: 'pending', rawInput: { roomId: 'fixture-room', toolSummary: 'Use a room tool' } },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      });
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.outcome.optionId === 'allow' ? 'Permission allowed' : 'Permission denied' },
      } } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (scenario === 'permission') {
      const answer = await ask('session/request_permission', { sessionId: 'fixture-session',
        toolCall: { toolCallId: 'tool-1', title: 'Run approved check', kind: 'execute', rawInput: { command: 'node', args: ['--version'] } },
        options: [{ optionId: 'yes-once', name: 'Allow', kind: 'allow_once' }, { optionId: 'no-once', name: 'Deny', kind: 'reject_once' }],
        _meta: { kiro: { consent: { capability: 'shell', resource: 'node --version', workspaceRoot: process.cwd() } } },
      });
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.outcome.optionId === 'yes-once' ? 'Permission allowed' : 'Permission denied' },
      } } });
      send({ id: message.id, result: { stopReason: 'end_turn' } }); return;
    }
    if (!scenario) await post();
    send({ method: 'session/update', params: { sessionId: 'other-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Another private session' },
    } } });
    send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
      sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Private reasoning' },
    } } });
    send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Public protocol fixture answer' },
    } } });
    // P5: the prompt response's usage, as OpenCode's ACP agent fills it in; `usage-odd` sends counts that are not whole numbers of tokens.
    const usage = scenario === 'usage' ? { inputTokens: 1830, outputTokens: 412, totalTokens: 48722, thoughtTokens: 96, cachedReadTokens: 46100, cachedWriteTokens: 284 }
      : scenario === 'usage-odd' ? { inputTokens: 1.5, outputTokens: -3, totalTokens: 700, cachedReadTokens: '9' } : undefined;
    send({ id: message.id, result: { stopReason: 'end_turn', ...(usage ? { usage } : {}) } });
  } else send({ id: message.id, result: {} });
}
let codexTurns = 0;
// Totals of input, cached input, cache write, output, reasoning and all tokens: two model calls in the first turn, one in the second.
const codexTotals = [[12000, 9000, 0, 400, 120, 12400], [25000, 20000, 0, 900, 300, 25900], [40000, 33000, 0, 1300, 410, 41300]];
function codexBreakdown([inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens, totalTokens]) {
  return { totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoningOutputTokens };
}
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (process.env.CONVEROOM_VENDOR_LOG && message.method)
    appendFileSync(process.env.CONVEROOM_VENDOR_LOG, JSON.stringify({ product, method: message.method, params: message.params,
      ...(message.method === 'initialize' ? { args: process.argv.slice(3), settings: process.env.CURSOR_CONFIG_DIR } : {}) }) + '\n');
  if (scenario === 'hang') return;
  void request(message).catch((error) => send({ id: message.id, error: { code: -32000, message: error.message } }));
});
