// FR-40: Converoom's Cursor hook. Cursor runs `node cursor-hook.js <event> --data-dir DIR` for preToolUse, stop and
// beforeSubmitPrompt with the event's JSON on stdin. It always prints an answer and exits 0, so a failure here never blocks Cursor.
// Kept free of Converoom's other modules: Cursor starts it at every turn end and every Converoom tool call.
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';

type Json = Record<string, unknown>;
export const CURSOR_FIELD = '_converoomCursor';
export const CURSOR_WAKE = /^Converoom wake ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/;
// Must match the daemon's cursorProof.
const proof = (key: string, conversationId: string) => createHmac('sha256', key).update(conversationId).digest('hex');
const FALLBACK: Record<string, Json> = { beforeSubmitPrompt: { continue: true } };

// R37: Cursor closes stdin after the event, and that ends the wait. A slow start (a loaded machine, a cold PowerShell in Cursor's
// pipe) can deliver the event late, so the wait for its first byte is 8 s, under the 10 s timeout Converoom writes into hooks.json,
// and after that the wait starts over at each chunk. A stdin that never closes still gets the fallback before Cursor gives up.
export const FIRST_BYTE_MS = 8000;
const BETWEEN_CHUNKS_MS = 2000;
function stdin(limit = 4 * 1024 * 1024): Promise<string> {
  return new Promise((done) => {
    let text = '';
    const finish = () => done(text);
    let timer = setTimeout(finish, FIRST_BYTE_MS).unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      if (text.length < limit) text += chunk;
      clearTimeout(timer);
      timer = setTimeout(finish, BETWEEN_CHUNKS_MS).unref();
    });
    process.stdin.once('end', finish).once('error', finish);
  });
}
// node:http rather than fetch: fetch gives up on response headers after five minutes, and a stop hook may hold for longer.
function post(url: string, token: string, path: string, body: Json, ms: number): Promise<Json> {
  return new Promise((done, fail) => {
    const data = JSON.stringify(body);
    const r = request(url + path, { method: 'POST', timeout: ms,
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (chunk: string) => { text += chunk; }).once('end', () => {
        try {
          const value = JSON.parse(text) as Json;
          if ((res.statusCode ?? 500) >= 400) fail(new Error(String((value.error as Json | undefined)?.message ?? res.statusCode)));
          else done(value);
        } catch (e) { fail(e as Error); }
      });
    });
    r.once('timeout', () => r.destroy(new Error('timed out'))).once('error', fail);
    r.end(data);
  });
}

export async function answer(event: string, input: Json, dataDir: string): Promise<Json> {
  const conversationId = typeof input.conversation_id === 'string' ? input.conversation_id : '';
  if (!conversationId) return FALLBACK[event] ?? {};
  const runtime = JSON.parse(await readFile(join(dataDir, 'runtime.json'), 'utf8')) as { url?: unknown; controlToken?: unknown };
  const url = String(runtime.url ?? ''), token = String(runtime.controlToken ?? '');
  if (!url || !token) return FALLBACK[event] ?? {};
  if (event === 'preToolUse') {
    const given = typeof input.tool_input === 'string' ? JSON.parse(input.tool_input) as unknown : input.tool_input;
    const args = given && typeof given === 'object' && !Array.isArray(given) ? given as Json : {};
    return { updated_input: { ...args, [CURSOR_FIELD]: { conversationId, proof: proof(token, conversationId) } } };
  }
  if (event === 'stop') {
    // A turn the user stopped stays stopped, and one that failed is left to the user.
    if (input.status !== 'completed') return {};
    const r = await post(url, token, '/local/cursor/stop', { conversationId, generationId: input.generation_id,
      loopCount: typeof input.loop_count === 'number' ? input.loop_count : 0 }, 31 * 60000);
    return typeof r.followup_message === 'string' && r.followup_message ? { followup_message: r.followup_message } : {};
  }
  if (event === 'beforeSubmitPrompt') {
    const wakeId = CURSOR_WAKE.exec(typeof input.prompt === 'string' ? input.prompt : '')?.[1];
    await post(url, token, '/local/cursor/prompt', { conversationId, ...(wakeId ? { wakeId } : {}) }, 5000);
    return { continue: true };
  }
  return {};
}

async function main(argv: string[]) {
  const event = argv[0] ?? '', at = argv.indexOf('--data-dir'), dataDir = at >= 0 ? argv[at + 1] ?? '' : '';
  let out: Json = FALLBACK[event] ?? {};
  try {
    out = await answer(event, JSON.parse(await stdin() || '{}') as Json, dataDir);
  } catch {
    // Converoom not running, a stale runtime.json or unexpected input: Cursor carries on as if no hook ran.
  }
  process.stdout.write(JSON.stringify(out) + '\n');
  // An input that was never closed would keep the process running after its answer, until Cursor's timeout ends it.
  process.stdin.destroy();
}
if (process.argv[1] && /cursor-hook\.(js|ts)$/.test(process.argv[1])) void main(process.argv.slice(2));
