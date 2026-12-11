import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { exportTranscript, type RoomExport } from '../packages/core/src/transcript.js';
import { ConveroomError, type Actor, type Room, type Runtime, type Seat, type ToolArgs, type Turn, type TurnUsage } from '../packages/shared/src/contracts.js';

// P5: what each stand-in vendor reports for its turn. OpenCode reports nothing, and Cursor's turn fails after reporting.
const REPORTED: Record<string, TurnUsage | undefined> = {
  claude: { input: 9, output: 612, cacheRead: 41210, cacheWrite: 5234 },
  codex: { input: 25000, cacheRead: 20000, cacheWrite: 0, output: 900, thought: 300, total: 25900 },
  cursor: { input: 300, output: 12, total: 312 },
};
const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
let dir: string, runtime: Runtime;
const call = <T = ToolArgs>(name: string, args: ToolArgs = {}) => runtime.core.dispatch(owner, name, { ...args, clientKey: crypto.randomUUID() }) as Promise<T>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'converoom-usage-'));
  runtime = await createRuntime(join(dir, 'data'), { tickMs: 10,
    startSession: async (product) => ({ id: 'fixture-' + product, product, capabilities: [],
      prompt: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (product === 'cursor') throw new ConveroomError('vendor_turn_failed', 'The model is at capacity');
        return 'Answer from ' + product;
      },
      usage: () => REPORTED[product], cancel: async () => {}, close: async () => true }) });
});
afterEach(async () => {
  await runtime?.stop();
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

it('keeps the tokens a vendor reported on the turn and on the event that ends it, and puts them in both exports', async () => {
  const room = await call<Room>('room_create', { title: 'Usage', objective: 'Count what each turn reports' });
  const turns: Record<string, Turn> = {};
  for (const product of ['claude', 'codex', 'cursor', 'opencode']) {
    const seat = await call<Seat>('seat_add', { roomId: room.id, product, mode: 'managed', name: product });
    await call('seat_consent', { roomId: room.id, seatId: seat.id, consent: true });
    turns[product] = await call<Turn>('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Answer briefly' });
  }
  const turn = (product: string) => runtime.core.store.get<Turn>('turn', turns[product]!.id)!;
  await expect.poll(() => Object.keys(turns).map((p) => turn(p).status), { timeout: 30000 }).toEqual(['completed', 'completed', 'failed', 'completed']);
  for (const product of ['claude', 'codex', 'cursor']) expect(turn(product).usage).toEqual(REPORTED[product]);
  expect(turn('opencode')).not.toHaveProperty('usage');
  // The event that ends a turn carries how long it ran and the same tokens.
  const ended = runtime.core.store.events(room.id, 0, 1000).filter((e) => ['turn.completed', 'turn.failed'].includes(e.type));
  const of = (product: string) => ended.find((e) => e.data.turnId === turns[product]!.id)!.data;
  expect(of('codex')).toMatchObject({ durationMs: expect.any(Number), usage: REPORTED.codex });
  expect(of('cursor')).toMatchObject({ error: expect.stringContaining('capacity'), durationMs: expect.any(Number), usage: REPORTED.cursor });
  expect(of('opencode')).not.toHaveProperty('usage');
  // The JSON export holds the turn records, and the Markdown export says it in words.
  const exported = await call<RoomExport>('room_export', { roomId: room.id });
  expect(exported.records.find((r) => r.kind === 'turn' && r.id === turns.codex!.id)?.value).toMatchObject({ usage: REPORTED.codex });
  const markdown = exportTranscript(exported);
  expect(markdown).toMatch(/completed after \d+ s\. The agent reported 9 input, 41,210 cache read, 5,234 cache write and 612 output tokens\./);
  expect(markdown).toMatch(/completed after \d+ s\. The agent reported 25,900 tokens: 25,000 input, 20,000 cache read, 0 cache write, 900 output and 300 reasoning\./);
  expect(markdown).toMatch(/failed after \d+ s: The model is at capacity\. The agent reported 312 tokens: 300 input and 12 output\./);
  expect(markdown.match(/The agent reported/g)).toHaveLength(3);
});
