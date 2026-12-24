// A stand-in agent for scripts/upgrade-check.mjs. It speaks ACP to any released Converoom, as OpenCode and Qoder do, and does each task
// a code change room gives: a view, a plan with one part, the part itself, a review and the closing words.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const product = process.argv[2];
if (process.argv.includes('--version')) {
  console.log('1.0.0');
  process.exit(0);
}
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n');
const model = { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'stand-in/one', options: [{ value: 'stand-in/one', name: 'One' }] };
let cwd, bridge;

async function tool(name, args) {
  const client = new Client({ name: 'upgrade-agent', version: '1' }, { capabilities: {} });
  await client.connect(new StdioClientTransport({ command: bridge.command, args: bridge.args, env: process.env, stderr: 'ignore' }));
  try {
    const result = await client.callTool({ name, arguments: { ...args, clientKey: randomUUID() } });
    if (result.isError) throw new Error(`${name} was refused: ${result.content[0].text}`);
  } finally {
    await client.close();
  }
}

async function work(prompt) {
  const task = prompt.split('Assigned host task:\n')[1] ?? '';
  const roomId = /Converoom room ID: ([0-9a-f-]{36})/.exec(prompt)[1], me = /Your seat ID: ([0-9a-f-]{36})/.exec(prompt)[1];
  const team = [...prompt.matchAll(/\((opencode|qoder), [^)]*\) ([0-9a-f-]{36})/g)].map((found) => found[2]);
  if (task.includes('plan_submit')) {
    await tool('plan_submit', { roomId, type: 'build', summary: 'Add a greeting file.',
      checks: [{ executable: 'node', args: ['-e', "process.exit(require('node:fs').readFileSync('greeting.txt', 'utf8') === 'Hello\\n' ? 0 : 1)"], timeoutMs: 60000 }],
      parts: [{ id: 'p1', title: 'Greeting', detail: 'Write greeting.txt.', ownerSeatId: team.find((id) => id !== me), reviewerSeatId: me, paths: ['greeting.txt'] }] });
    return 'The plan adds one file.';
  }
  if (task.includes('review_verdict')) {
    await tool('review_verdict', { roomId, manifestId: /manifestId ([0-9a-f-]{36})/.exec(task)[1], verdict: 'accept', reason: 'The file says Hello.' });
    return 'Accepted.';
  }
  if (task.includes('Change only these paths')) {
    await writeFile(join(cwd, 'greeting.txt'), 'Hello\n');
    return 'The greeting is written.';
  }
  return `One greeting file is enough, says ${product}.`;
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion, agentCapabilities: {}, authMethods: [] } });
  else if (method === 'session/new') {
    cwd = params.cwd;
    bridge = params.mcpServers[0];
    send({ id, result: { sessionId: 'stand-in', configOptions: [model] } });
  } else if (method === 'session/prompt') {
    work(params.prompt[0].text).then((text) => {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } });
    }, (error) => send({ id, error: { code: -32000, message: error.message } }));
  } else if (id !== undefined) send({ id, error: { code: -32601, message: 'The stand-in has no ' + method } });
}
