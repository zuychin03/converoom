import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from '../packages/store/src/index.js';
import { createCore } from '../packages/core/src/index.js';
import { goalAfter, shownTitle, titleFromGoal } from '../packages/shared/src/title.js';
import { TOOL_DEFINITIONS } from '../packages/mcp/src/tools.js';
import type {
  Actor,
  Core,
  Event,
  Room,
  Seat,
  Store,
  ToolArgs,
  Turn,
} from '../packages/shared/src/contracts.js';
import { asLocalCopy } from './local-copy.js';
const human: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
const agent: Actor = { kind: 'agent', principalId: 'agent-a', ownerId: 'owner' };
let store: Store;
let core: Core;
const call = <T>(name: string, args: ToolArgs = {}, actor = human) =>
  core.dispatch(actor, name, args) as Promise<T>;
// The owner makes the room. An agent is seated as its host through its connection, so the checks on a host seat can still be reached.
async function room(actor = agent) {
  const r = await call<Room>('room_create', { title: 'Room', objective: 'Review design', workflow: 'discussion', clientKey: crypto.randomUUID() });
  if (actor.kind !== 'agent') return r;
  store.put('bridge', 'fixture-' + actor.principalId, { ...actor, product: 'codex', createdAt: Date.now() });
  await call('room_join', { roomId: r.id, name: 'Host', role: 'host' }, actor);
  return call<Room>('room_get', { roomId: r.id });
}
async function seat(roomId: string, mode = 'managed', role = 'member') {
  return call<Seat>('seat_add', { roomId, product: 'codex', name: 'Reviewer', mode, role });
}
beforeEach(() => {
  store = createStore(':memory:');
  core = createCore(store);
});
afterEach(() => { vi.restoreAllMocks(); store?.close(); });
it('forgets stored read results at startup but keeps mutation results for safe retries', () => {
  const previous = createStore(':memory:');
  try {
    previous.idempotent('owner', 'room_export', 'export-key', { roomId: 'room' }, () => ({ events: ['Retained history copy'] }));
    previous.idempotent('owner', 'room_post', 'post-key', { roomId: 'room', text: 'Hello' }, () => ({ id: 'event' }));
    createCore(previous);
    expect(previous.idempotent('owner', 'room_export', 'export-key', { roomId: 'room', rerun: true }, () => 'rerun')).toBe('rerun');
    expect(() => previous.idempotent('owner', 'room_post', 'post-key', { roomId: 'room', text: 'Changed' }, () => 'duplicate'))
      .toThrow(/different room_post call/);
  } finally { previous.close(); }
});
it('removes stored mutation results a week after a later startup pass, so expired keys run again', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
  const create = () => call<Room>('room_create', { title: 'Room', objective: 'Retry later', clientKey: 'create-key' });
  const first = await create();
  now += 3600000; createCore(store);
  expect((await create()).id).toBe(first.id);
  now += 7 * 86400000; createCore(store);
  expect((await create()).id).not.toBe(first.id);
});
it('applies the discussion duration to ordinary rooms but not to a remote connection’s local room', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now);
  const ordinary = await room(human), local = await room(human);
  for (const r of [ordinary, local]) await call('policy_update', { roomId: r.id, policy: { maxDurationMs: 5400000 } });
  store.put('room', local.id, { ...store.get<Room>('room', local.id)!, remoteConnectionId: 'connection' });
  const first = await seat(ordinary.id, 'polling'), second = await seat(local.id, 'polling');
  now += 5400001;
  await expect(call('turn_request', { roomId: ordinary.id, seatId: first.id, prompt: 'Late' })).rejects.toThrow(/budget/i);
  await expect(call('room_post', { roomId: ordinary.id, text: 'Late' })).rejects.toThrow(/budget/i);
  const turn = await call<Turn>('turn_request', { roomId: local.id, seatId: second.id, prompt: 'Still bounded by turns' });
  expect(await call('turn_claim', { roomId: local.id, turnId: turn.id }, { kind: 'agent', principalId: second.principalId, ownerId: second.ownerId }))
    .toMatchObject({ status: 'running' });
  expect(await call('room_post', { roomId: local.id, text: 'Still bounded by messages' })).toMatchObject({ type: 'message' });
});

// An approval that waits for the owner is tested in the one room where he is still asked before his agent's turn starts.
describe('room authority and interactions', () => {
  it('deduplicates 100 create retries', async () => {
    const args = {
      title: 'Room',
      objective: 'Review',
      workflow: 'discussion',
      clientKey: 'create',
    };
    const rooms = await Promise.all(
      Array.from({ length: 100 }, () => call<Room>('room_create', args)),
    );
    expect(new Set(rooms.map((r) => r.id)).size).toBe(1);
    expect(store.list('room')).toHaveLength(1);
    await expect(call('room_create', { ...args, title: 'Different' })).rejects.toThrow(
      /different room_create call/,
    );
  });
  it('rejects forged identity, nonmembers, observers and agent owner grants', async () => {
    const r = await room();
    await expect(
      call('room_post', { roomId: r.id, text: 'x', ownerId: 'owner' }, agent),
    ).rejects.toThrow(/identity/i);
    await expect(
      call('room_get', { roomId: r.id }, { ...agent, principalId: 'outsider' }),
    ).rejects.toThrow(/member/i);
    await expect(
      call('room_join', { roomId: r.id }, { ...agent, principalId: 'outsider' }),
    ).rejects.toThrow(/member/i);
    const observer = await seat(r.id, 'polling', 'observer');
    await expect(
      call(
        'room_post',
        { roomId: r.id, text: 'x' },
        { ...agent, principalId: observer.principalId },
      ),
    ).rejects.toThrow(/observer/i);
    await expect(
      call('seat_consent', { roomId: r.id, seatId: observer.id, consent: true }, agent),
    ).rejects.toThrow(/human/i);
  });
  it('stores directed receipts separately and only lets recipient answer', async () => {
    const r = await room();
    const target = await seat(r.id, 'polling');
    const reader = { ...agent, principalId: target.principalId };
    await call(
      'room_post',
      { roomId: r.id, text: '@Reviewer text alone', clientKey: 'raw' },
      agent,
    );
    expect(store.list('interaction')).toHaveLength(0);
    const post = await call<Event>(
      'room_post',
      {
        roomId: r.id,
        text: 'Review?',
        mentions: [{ seatId: target.id, intent: 'review' }],
        clientKey: 'q',
      },
      agent,
    );
    let interaction = store.list<ToolArgs>('interaction')[0];
    expect(interaction.status).toBe('stored');
    await call('room_inbox', { roomId: r.id }, reader);
    interaction = store.list<ToolArgs>('interaction')[0];
    expect(interaction.status).toBe('delivered');
    await call('room_read', { roomId: r.id, cursor: 0 }, reader);
    expect(store.list<ToolArgs>('interaction')[0].status).toBe('read');
    await expect(
      call('room_post', { roomId: r.id, text: 'wrong reply', replyToId: interaction.id }, agent),
    ).rejects.toThrow(/recipient/i);
    const response = await call<Event>(
      'room_post',
      { roomId: r.id, text: 'Reviewed', replyToId: interaction.id },
      reader,
    );
    expect(store.list<ToolArgs>('interaction')[0]).toMatchObject({
      status: 'responded',
      messageId: post.id,
      responseId: response.id,
    });
  });
  it('takes the ID of the message that asked a seat as its reply target, and says what replyToId takes when it names no request', async () => {
    const r = await room();
    const first = await seat(r.id, 'polling');
    const second = await call<Seat>('seat_add', { roomId: r.id, product: 'codex', name: 'Second', mode: 'polling', role: 'member' });
    const reader = { ...agent, principalId: first.principalId };
    const asked = await call<Event>('room_post', { roomId: r.id, text: 'Which option?', clientKey: 'ask',
      mentions: [{ seatId: first.id, intent: 'question' }, { seatId: second.id, intent: 'question' }] }, agent);
    const mine = store.list<ToolArgs>('interaction').find((i) => i.recipientId === first.id)!;
    const answer = await call<Event>('room_post', { roomId: r.id, text: 'Option B', replyToId: asked.id, clientKey: 'answer' }, reader);
    expect((answer.data as ToolArgs).replyToId).toBe(mine.id);
    expect(store.get<ToolArgs>('interaction', String(mine.id))).toMatchObject({ status: 'responded', responseId: answer.id });
    expect(store.list<ToolArgs>('interaction').find((i) => i.recipientId === second.id)?.status).toBe('stored');
    await expect(call('room_post', { roomId: r.id, text: 'Not asked', replyToId: asked.id, clientKey: 'host' }, agent))
      .rejects.toMatchObject({ code: 'recipient', status: 403 });
    const plain = await call<Event>('room_post', { roomId: r.id, text: 'No question here', clientKey: 'plain' }, agent);
    for (const [replyToId, clientKey] of [['no-such-id', 'unknown'], [plain.id, 'plain-reply']])
      await expect(call('room_post', { roomId: r.id, text: 'Reply', replyToId, clientKey }, reader))
        .rejects.toMatchObject({ code: 'interaction', message: expect.stringMatching(/interactionId from room_inbox/) });
  });
  it('says why it refuses a mention: an unknown or foreign seat, the sender\'s own, one that left, a repeat or an unknown intent', async () => {
    const r = await room(), other = await room();
    const reviewer = await seat(r.id, 'polling'), gone = await seat(r.id, 'polling'), elsewhere = await seat(other.id, 'polling');
    store.put('seat', gone.id, { ...store.get<Seat>('seat', gone.id)!, name: 'Gone', status: 'left' });
    const host = store.list<Seat>('seat').find((s) => s.roomId === r.id && s.principalId === agent.principalId)!;
    const refused = (mentions: ToolArgs[]) => call('room_post', { roomId: r.id, text: 'Look', mentions, clientKey: crypto.randomUUID() }, agent)
      .then(() => 'posted', (error: { code: string; message: string }) => error.code + ': ' + error.message);
    const unknown = 'recipient: Mentions must name a seat of this room by its seat ID; room_read lists them';
    expect(await refused([{ seatId: 'no-such-seat', intent: 'question' }])).toBe(unknown);
    expect(await refused([{ seatId: elsewhere.id, intent: 'question' }])).toBe(unknown);
    expect(await refused([{ seatId: host.id, intent: 'question' }])).toMatch(/^recipient: You cannot mention your own seat\. .*interactionId as replyToId$/);
    expect(await refused([{ seatId: gone.id, intent: 'question' }])).toBe('recipient: Gone has left the room and cannot be mentioned');
    expect(await refused([{ seatId: reviewer.id, intent: 'question' }, { seatId: reviewer.id, intent: 'review' }]))
      .toBe('recipient: Reviewer is mentioned more than once; mention each seat once');
    expect(await refused([{ seatId: reviewer.id, intent: 'praise' }])).toBe('recipient: A mention\'s intent must be question, review or challenge');
    expect(await refused([{ seatId: reviewer.id, intent: 'question' }])).toBe('posted');
  });
  it('tells an agent that reused a clientKey for a different write to use a fresh one', async () => {
    const r = await room();
    await call('room_post', { roomId: r.id, text: 'First point', clientKey: 'reused' }, agent);
    await expect(call('room_post', { roomId: r.id, text: 'Second point', clientKey: 'reused' }, agent)).rejects.toMatchObject({
      code: 'idempotency_conflict', status: 409, message: expect.stringMatching(/different room_post call.*fresh clientKey/),
    });
    const schema = TOOL_DEFINITIONS.find((t) => t.name === 'room_post')!.inputSchema.properties as Record<string, { description?: string }>;
    expect(schema.clientKey.description).toMatch(/fresh/i);
    expect(schema.replyToId.description).toMatch(/interactionId.*message/i);
  });
  it('bounds seats, pending obligations, payloads and immutable policies', async () => {
    const r = await room();
    const target = await seat(r.id, 'polling');
    await call('policy_update', {
      roomId: r.id,
      policy: { maxPending: 1, maxMessages: 2, maxActiveTurns: 999 },
    });
    await call(
      'room_post',
      { roomId: r.id, text: 'Question', mentions: [{ seatId: target.id, intent: 'question' }] },
      agent,
    );
    await expect(
      call(
        'room_post',
        { roomId: r.id, text: 'Second', mentions: [{ seatId: target.id, intent: 'question' }] },
        agent,
      ),
    ).rejects.toThrow(/pending/i);
    await expect(
      call('room_post', { roomId: r.id, text: 'x'.repeat(65537) }, agent),
    ).rejects.toThrow(/payload|text/i);
    expect(store.list<ToolArgs>('policy')).toHaveLength(2);
    expect(
      (await call<Room>('room_get', { roomId: r.id })).policy.maxActiveTurns,
    ).toBeLessThanOrEqual(5);
    await seat(r.id);
    await seat(r.id);
    await seat(r.id);
    await expect(seat(r.id)).rejects.toThrow(/seat/i);
    await expect(seat(r.id, 'polling', 'observer')).resolves.toMatchObject({ role: 'observer' });
  });
  it.each(['claude', 'opencode'])('seats %s as a managed or a polling seat', async (product) => {
    const r = await room(human);
    await expect(call<Seat>('seat_add', { roomId: r.id, product, mode: 'managed', name: 'Managed' })).resolves.toMatchObject({ product, mode: 'managed' });
    await expect(call<Seat>('seat_add', { roomId: r.id, product, mode: 'polling', name: 'Polling' })).resolves.toMatchObject({ product, mode: 'polling' });
  });
  it('requires consent and human grant bound to exact turn scope', async () => {
    const r = asLocalCopy(store, await room());
    const target = await seat(r.id);
    await expect(
      call('turn_request', { roomId: r.id, seatId: target.id, prompt: 'Review' }, agent),
    ).rejects.toThrow(/consent/i);
    await call('seat_consent', { roomId: r.id, seatId: target.id, consent: true });
    const turn = await call<Turn & { permissionRequestId: string }>(
      'turn_request',
      { roomId: r.id, seatId: target.id, prompt: 'Review' },
      agent,
    );
    const request = store.get<ToolArgs>('permission', turn.permissionRequestId)!;
    expect(request).toMatchObject({
      action: 'turn_execute',
      ownerId: 'owner',
      status: 'pending',
      scope: { turnId: turn.id, seatId: target.id, prompt: 'Review', policyVersion: 1 },
    });
    await expect(
      call('permission_grant', { roomId: r.id, requestId: request.id }, agent),
    ).rejects.toThrow(/human/i);
    await expect(
      call('permission_grant', { roomId: r.id, requestId: request.id, scopeDigest: 'forged' }),
    ).rejects.toThrow(/scope/i);
    const grant = await call<ToolArgs>('permission_grant', { roomId: r.id, requestId: request.id });
    expect(grant).toMatchObject({
      requestId: request.id,
      scopeDigest: request.scopeDigest,
      action: 'turn_execute',
      ownerId: 'owner',
    });
  });
  it('recovers interrupted turns as uncertain without replay and retains unsent work', async () => {
    const r = await room();
    const s = await seat(r.id);
    await call('seat_consent', { roomId: r.id, seatId: s.id, consent: true });
    const t = await call<Turn>(
      'turn_request',
      { roomId: r.id, seatId: s.id, prompt: 'Run' },
      agent,
    );
    store.put('turn', 'interrupted', { ...t, id: 'interrupted', status: 'running' });
    core = createCore(store);
    expect(store.get<Turn>('turn', t.id)?.status).toBe('queued');
    expect(store.get<Turn>('turn', 'interrupted')?.status).toBe('uncertain');
  });
  it('pauses new turns and keeps cancellation honest until supervisor confirmation', async () => {
    const r = await room();
    const s = await seat(r.id);
    await call('seat_consent', { roomId: r.id, seatId: s.id, consent: true });
    const t = await call<Turn>(
      'turn_request',
      { roomId: r.id, seatId: s.id, prompt: 'Run' },
      agent,
    );
    store.put('turn', t.id, { ...t, status: 'running' });
    await call('turn_cancel', { roomId: r.id, turnId: t.id });
    expect(store.get<ToolArgs>('turn', t.id)?.status).toBe('cancelling');
    await call('room_pause', { roomId: r.id });
    expect(store.get<Room>('room', r.id)?.lifecycle).toBe('pausing');
    await expect(
      call('turn_request', { roomId: r.id, seatId: s.id, prompt: 'Run' }, agent),
    ).rejects.toThrow(/pausing/i);
  });
  it('withdraws the approval request of a queued turn when it is cancelled', async () => {
    const r = asLocalCopy(store, await room());
    const s = await seat(r.id);
    await call('seat_consent', { roomId: r.id, seatId: s.id, consent: true });
    const t = await call<Turn>('turn_request', { roomId: r.id, seatId: s.id, prompt: 'Run' }, agent);
    await call('turn_cancel', { roomId: r.id, turnId: t.id });
    expect(store.get<Turn>('turn', t.id)?.status).toBe('cancelled');
    expect(store.get<ToolArgs>('permission', t.permissionRequestId!)?.status).toBe('cancelled');
    expect(store.events(r.id, 0, 100).filter((e) => e.type === 'permission.cancelled')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ requestId: t.permissionRequestId }) }),
    ]);
    await expect(call('permission_grant', { requestId: t.permissionRequestId })).rejects.toThrow();
  });
  it('cancels a queued turn when its owner denies the approval', async () => {
    const r = asLocalCopy(store, await room());
    const s = await seat(r.id);
    await call('seat_consent', { roomId: r.id, seatId: s.id, consent: true });
    const t = await call<Turn>('turn_request', { roomId: r.id, seatId: s.id, prompt: 'Run' }, agent);
    await call('permission_deny', { requestId: t.permissionRequestId });
    expect(store.get<Turn>('turn', t.id)).toMatchObject({ status: 'cancelled', error: 'Approval denied before the turn started' });
    expect(store.get<ToolArgs>('permission', t.permissionRequestId!)?.status).toBe('denied');
    expect(store.events(r.id, 0, 100).filter((e) => e.type === 'permission.cancelled')).toEqual([]);
    await expect(call('permission_grant', { requestId: t.permissionRequestId })).rejects.toThrow(/already answered, or it has expired/);
    expect(store.events(r.id, 0, 100).filter((e) => e.type === 'turn.cancelled').map((e) => e.data)).toEqual([{ turnId: t.id, reason: 'permission_denied' }]);
  });
  it.each<[string, (t: Turn) => Promise<unknown>, string, string]>([
    ['granted', (t) => call('permission_grant', { requestId: t.permissionRequestId }), 'queued', 'granted'],
    ['denied', (t) => call('permission_deny', { requestId: t.permissionRequestId }), 'cancelled', 'denied'],
    ['withdrawn', (t) => call('turn_cancel', { roomId: t.roomId, turnId: t.id }), 'cancelled', 'cancelled'],
    ['expired', async () => vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001), 'queued', 'pending'],
  ])('refuses to deny an approval once it is %s, leaving the turn, the request and the audit as they were', async (_, resolve, turnStatus, requestStatus) => {
    const r = asLocalCopy(store, await room());
    const s = await seat(r.id);
    await call('seat_consent', { roomId: r.id, seatId: s.id, consent: true });
    const t = await call<Turn>('turn_request', { roomId: r.id, seatId: s.id, prompt: 'Run' }, agent);
    await resolve(t);
    const recorded = store.events(r.id, 0, 100).length;
    await expect(call('permission_deny', { requestId: t.permissionRequestId })).rejects.toThrow(/already answered, or it has expired/);
    expect([store.get<Turn>('turn', t.id)?.status, store.get<ToolArgs>('permission', t.permissionRequestId!)?.status])
      .toEqual([turnStatus, requestStatus]);
    expect(store.events(r.id, 0, 100)).toHaveLength(recorded);
  });
  it('preserves queued turns and approvals across pause and resume', async () => {
    const r = asLocalCopy(store, await room());
    const target = await seat(r.id);
    await call('seat_consent', { roomId: r.id, seatId: target.id, consent: true });
    const turn = await call<Turn>('turn_request', { roomId: r.id, seatId: target.id, prompt: 'Retain this work' });
    const permission = store.get<ToolArgs>('permission', turn.permissionRequestId!)!;
    await call('room_pause', { roomId: r.id });
    expect(store.get<Turn>('turn', turn.id)).toEqual(turn);
    expect(store.get('permission', String(permission.id))).toEqual(permission);
    await call('room_resume', { roomId: r.id });
    expect(store.get<Turn>('turn', turn.id)).toEqual(turn);
    await call('permission_grant', { requestId: permission.id });
    expect(store.get<Turn>('turn', turn.id)?.status).toBe('queued');
    await call('room_close', { roomId: r.id });
    expect(store.get<Turn>('turn', turn.id)?.status).toBe('cancelled');
  });
});
it('creates a room with the owner\'s chosen roster in one step, and refuses a room from an agent or a roster that cannot be seated', async () => {
  const r = await call<Room>('room_create', { title: 'Roster', objective: 'Pick a storage engine',
    seats: [{ product: 'codex', mode: 'managed' }, { product: 'claude', mode: 'polling' }] });
  expect(store.list<Seat>('seat', { roomId: r.id }).map((s) => [s.name, s.product, s.mode, s.role])).toEqual([
    ['Codex', 'codex', 'managed', 'member'], ['Claude Code', 'claude', 'polling', 'member']]);
  // No agent makes a room, with a roster or without one.
  for (const args of [{ seats: [{ product: 'codex', mode: 'managed' }] }, { goal: 'Decide it' }, {}])
    await expect(call('room_create', { title: 'Agent room', objective: 'Made by an agent', ...args }, agent))
      .rejects.toMatchObject({ code: 'human_required', message: 'Only the owner makes a room. From a chat, open one with room_open' });
  await expect(call('room_create', { title: 'Unseatable', objective: 'Unknown product', seats: [{ product: 'codex', mode: 'managed' }, { product: 'copilot', mode: 'managed' }] }))
    .rejects.toMatchObject({ code: 'invalid_product' });
  expect(store.list<Room>('room').map((room) => room.title)).toEqual(['Roster']);
});

it('titles a room from its goal\'s first line of text, without the Markdown marks that open it, cut at a phrase or else at a word', () => {
  expect(titleFromGoal('# Add percentage discounts\n\nMore detail.')).toBe('Add percentage discounts');
  expect(titleFromGoal('### Fix the parser ###')).toBe('Fix the parser');
  expect(titleFromGoal('\n#\n- **Rename the CLI**')).toBe('Rename the CLI');
  expect(titleFromGoal('> 1. Write the docs')).toBe('Write the docs');
  expect(titleFromGoal('- [ ] Write  the\ttests')).toBe('Write the tests');
  for (const kept of ['#hashtag goal', '**Bold** part of a goal', '-5 degrees is cold', 'Close issue #']) expect(titleFromGoal(kept)).toBe(kept);
  const exact = 'A'.repeat(71) + ' ninechar';
  expect(titleFromGoal(exact)).toBe(exact);
  expect(titleFromGoal('Add two independent helpers to wordtools, as two parts, each in its own files: countSentences(text) and more'))
    .toBe('Add two independent helpers to wordtools, as two parts, each in its own files');
  expect(titleFromGoal('Should thumbnails be made on upload? Decide it for the gallery, where most albums are opened once and never again.')).toBe('Should thumbnails be made on upload?');
  // Too short to be a title, a dot inside a name, and no phrase in reach: cut at a word.
  expect(titleFromGoal('Note: the gallery keeps every photo twice, once as it came and once made smaller for the album page')).toBe('Note: the gallery keeps every photo twice…');
  expect(titleFromGoal('Move everything that src/words.js exports into files of their own and keep the old names working')).toBe('Move everything that src/words.js exports into files of their own and keep the…');
  expect(titleFromGoal('x'.repeat(100))).toBe('x'.repeat(79) + '…');
  expect(titleFromGoal('#')).toBe('#');
});
it('makes a title that an earlier version cut from its goal again, and leaves one that somebody wrote', () => {
  const goal = 'Add two independent helpers to wordtools, as two parts, each in its own files: countSentences(text) and more';
  expect(shownTitle(goal.slice(0, 80), goal)).toBe('Add two independent helpers to wordtools, as two parts, each in its own files');
  expect(shownTitle('Add two independent helpers to wordtools, as two parts, each in its own…', goal)).toBe('Add two independent helpers to wordtools, as two parts, each in its own files');
  expect(shownTitle('# Add percentage discounts', '# Add percentage discounts\n\nAmounts are whole cents.')).toBe('Add percentage discounts');
  for (const kept of ['Add two independent helpers', 'Wordtools helpers', 'Untitled room']) expect(shownTitle(kept, goal)).toBe(kept);
  expect(shownTitle('Add two independent helpers', '')).toBe('Add two independent helpers');
});
it('gives what a goal says after its title, once, and the whole goal under a title of its own', () => {
  const after = (goal: string) => goalAfter(titleFromGoal(goal), goal);
  expect(after('Fix the parser')).toBe('');
  expect(after('# Add percentage discounts\n\nAmounts are whole cents.')).toBe('Amounts are whole cents.');
  expect(after('Should thumbnails be made on upload? Decide it for the gallery, where most albums are opened once and never again.'))
    .toBe('Decide it for the gallery, where most albums are opened once and never again.');
  expect(after('Add two independent helpers to wordtools, as two parts, each in its own files: countSentences(text) and more')).toBe('countSentences(text) and more');
  expect(after('Note: the gallery keeps every photo twice, once as it came and once made smaller for the album page')).toBe('…once as it came and once made smaller for the album page');
  expect(goalAfter('Thumbnails', 'Should thumbnails be made on upload?')).toBe('Should thumbnails be made on upload?');
  // It starts a sentence of its own, and a name or a command keeps its small letter.
  expect(goalAfter('Add a dark theme', 'Add a dark theme: a setting with three values')).toBe('A setting with three values');
  expect(goalAfter('Fix the release', 'Fix the release: npm publish fails')).toBe('npm publish fails');
});
