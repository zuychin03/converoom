import { describe, expect, it, vi } from 'vitest';
import { createClient, ApiError, parseSnapshot } from '../apps/ui/src/api.js';
import { autoModeAction, createRoomAction, forgetToolAction, grantAction, limitsAction, projectFolderAction, roundRobinAction, scopeTitle, seatProfileAction, templateRoomAction } from '../apps/ui/src/actions.js';
import { attachmentState, capabilityLine, profileLabel, slotChoices, slotSeat, commandLabel, failureLabel, fmtBytes, interruptedFor, liveRoomId, readiness, requestDetails, roomEvents, rosterOptions, seatState, turnEvidence, turnKind, turnTarget, visibleTurn, withEarlier, workerSeat } from '../apps/ui/src/model.js';
import { coalesce } from '../apps/ui/src/refresh.js';
import { openExternal } from '../apps/ui/src/components.js';
import { roomStatus } from '../apps/ui/src/RoomView.js';

describe('browser command boundary', () => {
  it('offers turns and coding work only to seats the backend admits', () => {
    const managed = { mode: 'managed', product: 'codex', role: 'member', status: 'idle' };
    expect([turnTarget(managed), workerSeat(managed)]).toEqual([true, true]);
    expect([turnTarget({ ...managed, mode: 'polling' }), workerSeat({ ...managed, mode: 'polling' })]).toEqual([true, false]);
    for (const refused of [{ ...managed, role: 'observer' }, { ...managed, status: 'left' }, { ...managed, product: 'unlisted' }])
      expect([turnTarget(refused), workerSeat(refused)]).toEqual([false, false]);
    for (const product of ['claude', 'opencode']) {
      expect([turnTarget({ ...managed, product }), workerSeat({ ...managed, product })]).toEqual([true, true]);
      expect(turnTarget({ ...managed, product, mode: 'polling' })).toBe(true);
    }
    const label = (seat: Record<string, unknown>) => seatState({ id: 'seat', ...seat }, parseSnapshot({}), 0).label;
    expect([label(managed), label({ ...managed, role: 'observer' }), label({ ...managed, product: 'claude' }), label({ ...managed, product: 'unlisted' })])
      .toEqual(['Requests off', 'Observing', 'Requests off', 'Turns unavailable']);
  });
  it('stops flagging an uncertain turn once the owner records an inspection', () => {
    const seat = { id: 'seat', mode: 'managed', product: 'codex', role: 'member', consent: true };
    const turn = { id: 'turn', seatId: 'seat', status: 'uncertain', failure: 'turn_timeout', createdAt: 1 };
    const state = (t: Record<string, unknown>) => parseSnapshot({ seats: [seat], turns: [t] });
    expect(turnKind(turn, state(turn), 0)).toEqual({ kind: 'warn', label: 'Uncertain · timed out' });
    expect(seatState(seat, state(turn), 0)).toMatchObject({ kind: 'warn' });
    const inspected = { ...turn, inspection: { finding: 'not_acted', note: '', at: 2, by: 'owner' } };
    expect(turnKind(inspected, state(inspected), 0)).toEqual({ kind: 'closed', label: 'Uncertain · inspected, agent did not act' });
    expect(seatState(seat, state(inspected), 0)).toMatchObject({ kind: 'idle', label: 'Ready' });
  });
  it('says why a turn was cancelled when its approval was denied or expired', () => {
    const seat = { id: 'seat', mode: 'managed', product: 'codex', role: 'member', consent: true };
    const turn = { id: 'turn', seatId: 'seat', status: 'cancelled', createdAt: 1 };
    const cancelled = (reason: string) => parseSnapshot({ seats: [seat], turns: [turn],
      events: [{ id: 'cancel-event', roomId: 'room', seq: 3, type: 'turn.cancelled', data: { turnId: 'turn', reason } }] });
    expect(turnKind(turn, cancelled('permission_denied'), 0)).toEqual({ kind: 'closed', label: 'Cancelled · denied' });
    expect(turnKind(turn, cancelled('permission_expired'), 0)).toEqual({ kind: 'closed', label: 'Cancelled · approval expired' });
    expect(turnKind(turn, cancelled('room_completed'), 0)).toEqual({ kind: 'closed', label: 'Cancelled' });
    expect(turnKind(turn, parseSnapshot({ seats: [seat], turns: [turn] }), 0)).toEqual({ kind: 'closed', label: 'Cancelled' });
    expect(seatState(seat, cancelled('permission_denied'), 0)).toMatchObject({ kind: 'idle', label: 'Ready' });
  });
  it('lists the execution evidence an owner needs to inspect a turn', () => {
    const state = parseSnapshot({ seats: [{ id: 'managed', mode: 'managed' }, { id: 'polling', mode: 'polling' }],
      events: [{ id: 'answer-event', roomId: 'room', seq: 12, type: 'message', data: {} }] });
    const labels = (rows: [string, string][]) => Object.fromEntries(rows);
    const uncertain = labels(turnEvidence({ seatId: 'managed', status: 'uncertain', dispatchBoundaryAt: 1, sessionId: 'session-abcdef', failure: 'turn_timeout',
      cancelRequestedAt: 2 }, state));
    expect(uncertain.Dispatch).toMatch(/^Committed /);
    expect(uncertain['Native session']).toBe('session-abcd… · stop not confirmed');
    expect(uncertain).toMatchObject({ 'Outcome code': 'turn_timeout', Containment: 'Trusted local and advisory, not a sandbox' });
    expect(uncertain['Cancel requested']).toBeDefined();
    const done = labels(turnEvidence({ seatId: 'managed', status: 'completed', dispatchBoundaryAt: 1, sessionId: 'session-abcdef', sessionStoppedAt: 3,
      responseEventId: 'answer-event' }, state));
    expect(done['Native session']).toMatch(/^session-abcd… · stop confirmed /);
    expect(done['Posted answer']).toBe('Entry 012');
    expect(labels(turnEvidence({ seatId: 'managed', status: 'failed' }, state)).Dispatch).toBe('Never committed, so known not sent');
    expect(labels(turnEvidence({ seatId: 'managed', status: 'queued' }, state)).Dispatch).toBe('Not yet');
    const polling = labels(turnEvidence({ seatId: 'polling', status: 'uncertain' }, state));
    expect(polling).toEqual({ 'Native session': 'External conversation, outside runtime control' });
  });
  it('labels declared, probed and tested capabilities separately', () => {
    expect(capabilityLine({ capabilities: { declared: ['prompt', 'cancel'], probed: [], tested: [] } }))
      .toBe('Declared prompt, cancel · probed not yet · tested not yet');
    expect(capabilityLine({ capabilities: { declared: ['prompt', 'cancel'], probed: ['prompt'], tested: ['prompt'] } }))
      .toBe('Declared prompt, cancel · probed prompt · tested prompt');
    expect(capabilityLine({})).toBe('Declared none · probed not yet · tested not yet');
  });
  it('says in a host transfer that the new host’s turn requests for the owner’s own seats start without asking', () => {
    const request = { id: 'request', scopeDigest: 'digest', expiresAt: Date.UTC(2026, 9, 12) };
    const transfer = grantAction({ ...request, action: 'host_transfer', scope: { seatId: 'seat' } });
    expect(transfer).toMatchObject({ title: 'Confirm host transfer', command: 'host_transfer_confirm', label: 'Transfer host',
      args: { requestId: 'request', scopeDigest: 'digest' } });
    expect(transfer.confirm).toMatch(/requests for your own seats start without asking you.*set to ask for every turn, each still needs your grant/);
    expect(transfer.confirm).not.toContain('authorises local execution');
    const execution = grantAction({ ...request, action: 'turn_execute' });
    expect(execution).toMatchObject({ title: 'Grant this exact request', command: 'permission_grant', label: 'Grant permission' });
    expect(execution.confirm).toContain('This authorises local execution until');
  });
  it('shows the exact scope in each grant confirmation under the slip\'s own heading, and leaves remembering a tool unchecked', () => {
    const request = { id: 'request', scopeDigest: 'digest', expiresAt: 0 };
    const scope = { product: 'antigravity', request: { toolCall: { kind: 'other', name: 'mcp_mail_send' } } };
    const tool = grantAction({ ...request, action: 'vendor_tool', scope });
    expect(tool.scope).toEqual({ title: 'Exact execution scope', value: scope });
    expect(tool.fields).toEqual([expect.objectContaining({ key: 'remember', type: 'checkbox' })]);
    expect(tool.fields?.[0]?.value).toBeUndefined();
    expect(grantAction({ ...request, action: 'host_transfer', scope: { seatId: 'seat' } }).scope?.title).toBe('Exact transfer request');
    expect(grantAction({ ...request, action: 'round_robin', scope: { seats: [] } }).scope?.title).toBe('Exact round-robin plan');
    expect(grantAction({ ...request, action: 'seat_attach', scope: {} }).scope).toEqual({ title: 'Exact attach request', value: {} });
    expect(grantAction({ ...request, action: 'context_pin', scope: { text: 'Keep it' } }).scope?.title).toBe(scopeTitle({ action: 'context_pin' }));
    expect(grantAction({ ...request, action: 'turn_execute' })).not.toHaveProperty('scope');
  });
  it('uses public lifecycle evidence rather than presenting a historical request as still queued', () => {
    const queued = { id: 'turn', seatId: 'removed-seat', status: 'queued' };
    const state = parseSnapshot({ events: [{ roomId: 'room', seq: 10, type: 'turn.cancelled', data: { turnId: 'turn' } }] });
    expect(visibleTurn(state, 'room', queued)).toMatchObject({ status: 'cancelled' });
    expect(visibleTurn(parseSnapshot({}), 'room', queued)).toMatchObject({ status: 'unavailable' });
    expect(visibleTurn(parseSnapshot({ turns: [{ ...queued, roomId: 'room', status: 'running' }] }), 'room', queued)).toMatchObject({ status: 'running' });
  });
  it('shows interrupted commands for the open room plus room-less ones, with readable labels and identifiers', () => {
    const state = parseSnapshot({ interruptedCommands: [
      { id: 'a', command: 'task_submit', args: { roomId: 'room', attemptId: 'attempt-1' } },
      { id: 'b', command: 'repo_register', args: { path: 'C:/repo', name: 'repo' } },
      { id: 'c', command: 'task_claim', args: { roomId: 'other', taskId: 'task-2' } },
      { id: 'd', command: 'custom_step' },
    ] });
    expect(interruptedFor(state, 'room').map((entry) => entry.id)).toEqual(['a', 'b', 'd']);
    expect(interruptedFor(state, '').map((entry) => entry.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(commandLabel('task_submit')).toBe('Submit work');
    expect(commandLabel('custom_step')).toBe('custom step');
    expect(requestDetails({ roomId: 'room', attemptId: 'attempt-1', manifestIds: ['m1', 'm2'], confirm: true }, 'room'))
      .toBe('attemptId attempt-1 · manifestIds m1, m2 · confirm true');
    expect(requestDetails(undefined, 'room')).toBe('');
  });
  it('follows refreshes requested mid-load with exactly one trailing load', async () => {
    const releases: Array<() => void> = [];
    const refresh = coalesce(() => new Promise<void>((resolve) => { releases.push(resolve); }));
    const requests = [refresh(), refresh(), refresh()];
    expect(releases).toHaveLength(1);
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    let settled = false;
    void Promise.all(requests).then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toBe(false);
    releases[1]!();
    await Promise.all(requests);
    expect(releases).toHaveLength(2);
    void refresh();
    expect(releases).toHaveLength(3);
    releases[2]!();
  });
  it('names a room budget refusal instead of a generic failure', () => {
    expect(failureLabel({ status: 'failed', failure: 'budget' })).toBe('Failed · budget');
    expect(failureLabel({ status: 'failed', failure: 'budget_exhausted' })).toBe('Failed · budget');
  });
  it('formats workspace sizes in binary units', () => {
    expect([0, 1023, 2048, 1572864, 5 * 1073741824].map(fmtBytes)).toEqual(['0 bytes', '1023 bytes', '2.0 KiB', '1.5 MiB', '5.0 GiB']);
  });
  it('marks a room whose budget is used up, after its lifecycle', () => {
    const state = parseSnapshot({ turns: [{ id: 't', roomId: 'r', status: 'running' }] });
    expect(roomStatus({ id: 'r', lifecycle: 'active', exhaustedBudgets: ['message'] }, state)).toEqual({ kind: 'warn', label: 'Budget used up · 1 running' });
    expect(roomStatus({ id: 'other', lifecycle: 'active', exhaustedBudgets: ['turn'] }, state)).toEqual({ kind: 'warn', label: 'Budget used up' });
    expect(roomStatus({ id: 'r', lifecycle: 'paused', exhaustedBudgets: ['time'] }, state)).toEqual({ kind: 'paused', label: 'Paused' });
  });
  it('names every room lifecycle, and pausing until started turns end', () => {
    const state = parseSnapshot({ turns: [{ id: 't', roomId: 'r', status: 'cancelling' }] });
    expect(['draft', 'active', 'pausing', 'paused', 'completed', 'cancelled', 'archived'].map((lifecycle) => roomStatus({ id: 'other', lifecycle }, state).label))
      .toEqual(['Draft', 'Active', 'Pausing', 'Paused', 'Completed', 'Cancelled', 'Archived']);
    expect(roomStatus({ id: 'r', lifecycle: 'pausing' }, state)).toEqual({ kind: 'paused', label: 'Pausing · 1 still running' });
  });
  it('keeps the reason on uncertain turns', () => {
    const state = parseSnapshot({});
    expect(turnKind({ status: 'uncertain', failure: 'turn_timeout' }, state, 0)).toEqual({ kind: 'warn', label: 'Uncertain · timed out' });
    expect(turnKind({ status: 'uncertain' }, state, 0)).toEqual({ kind: 'warn', label: 'Uncertain' });
  });
  it('keeps shared browser commands on their scoped routes and freezes current authority', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const transport = async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const value = url.endsWith('/session') ? { csrf: 'shared-csrf', roomId: 'shared-room', generation: 7, membershipStatus: 'active' }
        : url.endsWith('/state') ? { room: { id: 'shared-room', policyVersion: 3 }, members: [{ ownerId: 'other' }], seats: [], events: [], turns: [], interactions: [{ id: 'receipt', status: 'read' }], artefacts: [], permissions: [{ private: true }] }
        : { result: { saved: true } };
      return new Response(JSON.stringify(value));
    };
    const client = createClient(transport, true);
    await client.join('shared-room', 'invitation-secret'); await client.session();
    const state = await client.state();
    expect(state.rooms[0]?.id).toBe('shared-room'); expect(state.permissions).toEqual([]);
    expect(state.interactions).toEqual([{ id: 'receipt', status: 'read' }]);
    await client.command('room_post', { roomId: 'shared-room', text: 'Public', clientKey: 'once', expectedGeneration: 999 });
    expect(calls.map((c) => c.url)).toEqual(['/shared/v1/join', '/shared/v1/session', '/shared/v1/browser/state', '/shared/v1/browser/commands']);
    expect(calls.every((c) => !c.url.includes('invitation-secret'))).toBe(true);
    expect(JSON.parse(String(calls[3]!.init!.body)).args).toMatchObject({ expectedGeneration: 7, expectedPolicyVersion: 3 });
    expect(calls[3]!.init!.headers).toMatchObject({ 'X-CSRF-Token': 'shared-csrf' });
  });

  it('reports ambiguous commits without retrying a consequential browser action', async () => {
    const transport = vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/session') ? { csrf: 'csrf' }
      : { error: { message: 'Delivery uncertain', code: 'uncertain', committed: null, retrySafe: false } }), { status: url.endsWith('/session') ? 200 : 500 }));
    const client = createClient(transport); await client.session();
    await expect(client.command('remote_turn_accept', { proposalId: 'p' })).rejects.toMatchObject({ committed: null, retrySafe: false });
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it('pairs through the body and uses the session CSRF token for commands', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const transport = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return new Response(
        JSON.stringify(
          url === '/api/session' ? { csrf: 'csrf-fixture' } : { result: { id: 'room1' } },
        ),
        { status: 200 },
      );
    });
    const client = createClient(transport);
    await client.pair('one-use-code');
    await client.session();
    expect(await client.command('room_create', { title: 'Review', clientKey: 'key1' })).toEqual({
      id: 'room1',
    });
    expect(calls.every((call) => !call.url.includes('one-use-code'))).toBe(true);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ code: 'one-use-code' });
    expect(calls[2]?.init?.headers).toMatchObject({ 'X-CSRF-Token': 'csrf-fixture' });
    expect(calls[2]?.init?.credentials).toBe('same-origin');
  });

  it('refuses mutation before authentication and propagates server rejection', async () => {
    const transport = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: 'Session expired', code: 'unauthorised' }), {
          status: 401,
        }),
    );
    const client = createClient(transport);
    await expect(client.command('permission_grant', { requestId: 'request1' })).rejects.toThrow(
      'Pair this browser',
    );
    expect(transport).not.toHaveBeenCalled();
    await expect(client.session()).rejects.toBeInstanceOf(ApiError);
  });

  it('never treats malformed state as an empty successful room list', () => {
    expect(() => parseSnapshot(null)).toThrow('Invalid state');
    expect(() => parseSnapshot({ rooms: 'unexpected' })).toThrow('Invalid rooms');
    const state = parseSnapshot({ rooms: [{ id: 'room1' }], events: [] });
    expect(state.rooms).toEqual([{ id: 'room1' }]);
    expect(state.tasks).toEqual([]);
  });
  it('opens the unclosed room with the latest activity from the server\'s last event times', () => {
    const state = parseSnapshot({ rooms: [
      { id: 'closed', lifecycle: 'completed', createdAt: 9, lastEventAt: 99 },
      { id: 'filed', lifecycle: 'archived', createdAt: 9, lastEventAt: 98 },
      { id: 'quiet', lifecycle: 'active', createdAt: 5, lastEventAt: 20 },
      { id: 'busy', lifecycle: 'paused', createdAt: 1, lastEventAt: 30 },
      { id: 'new', lifecycle: 'active', createdAt: 25 },
    ] });
    expect(liveRoomId(state)).toBe('busy');
    expect(liveRoomId(parseSnapshot({ rooms: [{ id: 'closed', lifecycle: 'cancelled' }] }))).toBeUndefined();
  });
  it('puts loaded earlier pages before the room\'s current window once and ignores another room\'s pages', () => {
    const state = parseSnapshot({ events: [{ id: 'e3', roomId: 'room', seq: 3 }, { id: 'e4', roomId: 'room', seq: 4 }] });
    const earlier = [{ id: 'e1', roomId: 'room', seq: 1 }, { id: 'e2', roomId: 'room', seq: 2 }, { id: 'e3', roomId: 'room', seq: 3 }];
    expect(roomEvents(withEarlier(state, { roomId: 'room', events: earlier }), 'room').map((e) => e.id)).toEqual(['e1', 'e2', 'e3', 'e4']);
    expect(withEarlier(state, { roomId: 'other', events: earlier })).toBe(state);
    expect(withEarlier(state, { roomId: 'room', events: earlier.slice(0, 1) })).toBe(state);
    expect(withEarlier(state, undefined)).toBe(state);
  });
  it('asks for the selected room\'s state and pages its earlier history', async () => {
    const urls: string[] = [];
    const client = createClient(async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(url.includes('/events') ? { events: [{ id: 'e1', seq: 1 }] } : { rooms: [] }), { status: 200 });
    });
    await client.state('room one/2');
    await client.state();
    expect(await client.earlierEvents('room one/2', 101)).toEqual([{ id: 'e1', seq: 1 }]);
    expect(urls).toEqual(['/api/state?room=room%20one%2F2', '/api/state', '/api/rooms/room%20one%2F2/events?before=101']);
    const broken = createClient(async () => new Response(JSON.stringify({ events: 'none' }), { status: 200 }));
    await expect(broken.earlierEvents('room', 5)).rejects.toThrow('Invalid room history');
  });
});
describe('agent discovery in the browser', () => {
  const discovery = { at: 1, harnesses: [
    { product: 'codex', status: 'ready_managed', installed: true, registered: false },
    { product: 'claude', status: 'ready_polling', installed: true, registered: true },
    { product: 'cursor', status: 'needs_login', installed: true, registered: false },
    { product: 'qoder', status: 'not_installed', installed: false, registered: false },
  ] };
  it('pairs every readiness with an icon kind and a word', () => {
    expect(['ready_managed', 'ready_polling', 'needs_login', 'needs_mcp_registration', 'not_installed'].map(readiness)).toEqual([
      { kind: 'ok', label: 'Ready, managed' }, { kind: 'ok', label: 'Ready, polling' }, { kind: 'needs', label: 'Sign-in needed' },
      { kind: 'needs', label: 'Not connected' }, { kind: 'idle', label: 'Not installed' }]);
  });
  it('keeps the latest discovery in the browser state', () => {
    expect(parseSnapshot({ discovery }).discovery).toEqual(discovery);
    expect(parseSnapshot({}).discovery).toBeNull();
  });
  it('prefills a new room with the ready agents and seats them with the room', () => {
    expect(rosterOptions(discovery)).toEqual([{ value: 'codex:managed', label: 'Codex · new managed session' },
      { value: 'claude:polling', label: 'Claude Code · existing MCP conversation' }]);
    const action = createRoomAction(() => {}, discovery);
    expect(action.fields?.find((f) => f.key === 'seats')).toMatchObject({ type: 'choices', value: 'codex:managed\nclaude:polling' });
    expect(action.prepare?.({ title: 'Roster', seats: ['claude:polling'] })).toEqual({ title: 'Roster', seats: [{ product: 'claude', mode: 'polling' }] });
    expect(createRoomAction(() => {}, null).fields?.some((f) => f.key === 'seats')).toBe(false);
  });
  it('preselects no more ready agents than a room can seat', () => {
    const many = { at: 1, harnesses: ['codex', 'cursor', 'antigravity', 'kiro', 'qoder', 'grok']
      .map((product) => ({ product, status: 'ready_managed', installed: true, registered: false })) };
    expect(createRoomAction(() => {}, many).fields?.find((f) => f.key === 'seats')?.value?.split('\n')).toHaveLength(5);
  });
});
describe('templates and seat profiles in the browser', () => {
  const discovery = { at: 1, harnesses: [
    { product: 'codex', status: 'ready_managed', installed: true, registered: true, models: ['gpt-fixture', 'gpt-mini'] },
    { product: 'cursor', status: 'ready_managed', installed: true, registered: true },
    { product: 'claude', status: 'ready_polling', installed: true, registered: true },
  ] };
  const saved = { id: 'saved', name: 'Storage review', description: 'Build and review.', slots: [
    { name: 'Builder', role: 'member', mode: 'managed', product: 'codex', profile: { model: 'gpt-fixture', effort: 'high' } },
    { name: 'Lead', role: 'host', mode: 'polling', product: 'claude' },
    { name: 'Reviewer', role: 'member', mode: 'managed', profile: { effort: 'max' } },
  ] };
  it('fills each role slot with its preferred ready product, else an unused ready agent in its mode', () => {
    expect(slotChoices(saved, discovery).map((c) => c.value)).toEqual(['codex:managed', 'claude:polling', 'cursor:managed']);
    expect(slotChoices(saved, { at: 1, harnesses: [discovery.harnesses[1]] }).map((c) => c.value)).toEqual(['cursor:managed', 'cursor:managed', 'cursor:managed']);
    expect(slotChoices(saved, null).map((c) => c.value)).toEqual(['', '', '']);
  });
  it('keeps a slot\'s model only on its own product and drops the profile for a polling agent', () => {
    expect(slotSeat(saved.slots[0]!, 'codex:managed')).toEqual({ product: 'codex', mode: 'managed', name: 'Builder', role: 'member',
      profile: { model: 'gpt-fixture', effort: 'high' } });
    expect(slotSeat(saved.slots[0]!, 'cursor:managed')).toEqual({ product: 'cursor', mode: 'managed', name: 'Builder', role: 'member', profile: { effort: 'high' } });
    expect(slotSeat(saved.slots[0]!, 'claude:polling')).toEqual({ product: 'claude', mode: 'polling', name: 'Builder', role: 'member' });
  });
  it('creates a room from a template with the chosen agents seated as its roles', () => {
    const action = templateRoomAction(saved, () => {}, discovery);
    expect(action.fields?.filter((f) => f.key.startsWith('slot')).map((f) => [f.label, f.value]))
      .toEqual([['Builder · member', 'codex:managed'], ['Lead · host', 'claude:polling'], ['Reviewer · member', 'cursor:managed']]);
    expect(action.prepare?.({ title: 'T', objective: 'O', slot0: 'codex:managed', slot1: '', slot2: 'cursor:managed' })).toEqual({
      title: 'T', objective: 'O', templateId: 'saved', seats: [
        { product: 'codex', mode: 'managed', name: 'Builder', role: 'member', profile: { model: 'gpt-fixture', effort: 'high' } },
        { product: 'cursor', mode: 'managed', name: 'Reviewer', role: 'member', profile: { effort: 'max' } },
      ] });
    expect(templateRoomAction(saved, () => {}, null).prepare?.({ title: 'T', objective: 'O' })).toEqual({ title: 'T', objective: 'O', templateId: 'saved' });
  });
  it('offers the discovered models for a seat and sends an empty profile to clear it', () => {
    const seat = { id: 's', roomId: 'r', product: 'codex', mode: 'managed', profile: { model: 'gpt-hidden', effort: 'high' } };
    const action = seatProfileAction(seat, discovery);
    expect(action.fields?.[0]).toMatchObject({ type: 'select', value: 'gpt-hidden', options: [{ value: 'gpt-fixture' }, { value: 'gpt-mini' }, { value: 'gpt-hidden' }] });
    expect(action.prepare?.({ roomId: 'r', seatId: 's', model: '', effort: '' })).toEqual({ roomId: 'r', seatId: 's', profile: {} });
    expect(seatProfileAction({ ...seat, product: 'cursor' }, discovery).fields?.[0]?.type).toBeUndefined();
    expect([profileLabel(seat.profile), profileLabel({ effort: 'max' }), profileLabel(undefined)]).toEqual(['gpt-hidden · high effort', 'max effort', '']);
  });
  it('shows the profile a turn asked for beside the values the agent ran with', () => {
    const state = parseSnapshot({ seats: [{ id: 's', mode: 'managed', product: 'codex' }] });
    const rows = Object.fromEntries(turnEvidence({ seatId: 's', status: 'completed', profile: { effort: 'max' }, applied: { model: 'gpt-fixture', effort: 'xhigh' } }, state));
    expect(rows['Model and effort']).toBe('Asked max effort · ran gpt-fixture · xhigh effort');
    expect(parseSnapshot({ templates: [saved] }).templates).toEqual([saved]);
  });
  it('fills a round robin from the template\'s suggested rounds with every speaker in seat order', () => {
    const seats = [{ id: 'a', name: 'A', role: 'member' }, { id: 'b', name: 'B', role: 'observer' }, { id: 'c', name: 'C', role: 'member' }];
    const fields = roundRobinAction('r', seats, 6, { id: 't', name: 'T', rounds: 2 }).fields!;
    expect(fields.map((f) => f.value)).toEqual(['a\nc', '2', undefined]);
    expect(roundRobinAction('r', seats, 6).fields!.map((f) => f.value)).toEqual([undefined, '1', undefined]);
  });
});
it('ends a saved template description with a full stop before the template note', () => {
  const note = 'The template sets the starter agenda, agent wakes and any limits you changed.';
  expect(templateRoomAction({ id: 't', name: 'T', description: 'Our cache review', slots: [] }, () => {}).description).toBe('Our cache review. ' + note);
  expect(templateRoomAction({ id: 't', name: 'T', description: '', slots: [] }, () => {}).description).toBe(note);
});
it('labels an attached seat by whether push wakes are reaching its session, and the attach approval', () => {
  expect(attachmentState(undefined)).toBeUndefined();
  const detail = 'Push wakes through its Claude Code channel';
  expect(attachmentState({ status: 'attached', tested: false })).toEqual({ kind: 'ok', label: 'Attached · wake untested', detail });
  expect(attachmentState({ status: 'attached', tested: true })).toEqual({ kind: 'ok', label: 'Attached · wake tested', detail });
  expect(attachmentState({ status: 'attached', tested: true, wake: { attempts: 1 } })).toEqual({ kind: 'live', label: 'Attached · wake sent', detail });
  expect(attachmentState({ status: 'attached', tested: true, wake: { attempts: 3 } })).toEqual({ kind: 'live', label: 'Attached · wake sent, attempt 3', detail });
  expect(attachmentState({ status: 'suspended', reason: 'No inbox read after 4 wake notices' }))
    .toEqual({ kind: 'warn', label: 'Push paused, polling', detail: 'No inbox read after 4 wake notices' });
  const opencode = "Push wakes through Converoom's OpenCode server";
  expect(attachmentState({ status: 'attached', bridge: 'opencode', tested: false })).toEqual({ kind: 'ok', label: 'Attached · wake untested', detail: opencode });
  expect(attachmentState({ status: 'attached', bridge: 'opencode', tested: false, wake: { attempts: 1 } }))
    .toEqual({ kind: 'live', label: 'Attached · wake sent', detail: opencode });
  expect(attachmentState({ status: 'attached', bridge: 'opencode', tested: true, wake: { attempts: 1, inboxId: 'msg_1' } }))
    .toEqual({ kind: 'live', label: 'Attached · wake queued in OpenCode', detail: opencode });
  expect(attachmentState({ status: 'attached', bridge: 'opencode', tested: true, wake: { attempts: 1, inboxId: 'msg_1', deliveredAt: 5 } }))
    .toEqual({ kind: 'live', label: 'Attached · wake delivered', detail: opencode });
  expect(grantAction({ id: 'p1', action: 'seat_attach', scopeDigest: 'd1', expiresAt: 1, scope: {} }))
    .toMatchObject({ command: 'permission_grant', label: 'Attach session', args: { requestId: 'p1', scopeDigest: 'd1' }, confirm: expect.stringContaining('Claude Code session') });
  expect(grantAction({ id: 'p2', action: 'seat_attach', scopeDigest: 'd2', expiresAt: 1, scope: { bridge: 'opencode' } }).confirm)
    .toMatch(/this OpenCode session.*no OpenCode window is open, with your usual OpenCode permissions/);
  const cursor = "Push wakes through Cursor's stop hook, as a turn ends or while it waits after one";
  expect(attachmentState({ status: 'attached', bridge: 'cursor', tested: true })).toEqual({ kind: 'ok', label: 'Attached · wake tested', detail: cursor });
  expect(attachmentState({ status: 'attached', bridge: 'cursor', tested: true, holdUntil: 9 }))
    .toEqual({ kind: 'live', label: 'Attached · waiting after its turn', detail: cursor });
  expect(attachmentState({ status: 'attached', bridge: 'cursor', tested: false, holdUntil: 9, wake: { attempts: 1 } }))
    .toEqual({ kind: 'live', label: 'Attached · wake sent', detail: cursor });
  expect(attachmentState({ status: 'attached', bridge: 'cursor', tested: false, wake: { attempts: 1, deliveredAt: 5 } }))
    .toEqual({ kind: 'live', label: 'Attached · wake delivered', detail: cursor });
  expect(grantAction({ id: 'p3', action: 'seat_attach', scopeDigest: 'd3', expiresAt: 1, scope: { bridge: 'cursor' } }).confirm)
    .toMatch(/this Cursor chat.*only as a turn ends.*message from you that names only the room/);
});

it('asks before turning Auto mode on, saying that commands are not judged, and turns it off through the same policy command', () => {
  const on = autoModeAction('room', false), off = autoModeAction('room', true);
  expect(on).toMatchObject({ command: 'policy_update', args: { roomId: 'room', policy: { autoMode: true } }, label: 'Turn on Auto mode', danger: true });
  expect(on.confirm).toMatch(/any command an agent starts in that workspace.*adds the round-robin plans, pins and host changes.*does not judge what a command does.*still asks before anything outside the workspace/);
  expect(off).toMatchObject({ args: { roomId: 'room', policy: { autoMode: false } }, label: 'Turn off Auto mode', danger: false });
  expect(off.confirm).toMatch(/wait for your approval again/);
  const limits = limitsAction('room', { maxTurnMs: 7200000, maxMentionHops: 30 });
  expect(limits.fields?.map((f) => [f.key, f.value])).toEqual([['roomMinutes', ''], ['turnMinutes', '120'], ['maxMentionHops', '30'], ['maxRounds', '20'], ['maxActiveTurns', '2']]);
  expect(limits.prepare?.({ roomId: 'room', roomMinutes: 0, turnMinutes: 90, maxMentionHops: 30, maxRounds: 20, maxActiveTurns: 3 }))
    .toEqual({ roomId: 'room', policy: { maxMessages: null, maxDurationMs: null, maxTurnMs: 5400000, maxMentionHops: 30, maxRounds: 20, maxActiveTurns: 3 } });
  // A room from an earlier version carries a message budget, which saving clears and the form says so; a shared room's copy keeps its own.
  expect(limitsAction('room', { maxMessages: 60 }).description).toMatch(/removes this room’s budget of 60 messages and turns/);
  const copy = limitsAction('room', { maxMessages: 12 }, true);
  expect(copy.description).not.toMatch(/removes/);
  expect(copy.prepare?.({ roomMinutes: 0, turnMinutes: 60, maxMentionHops: 20, maxRounds: 20, maxActiveTurns: 2 })).toEqual({ roomId: 'room', policy: { maxDurationMs: null, maxTurnMs: 3600000, maxMentionHops: 20, maxRounds: 20, maxActiveTurns: 2 } });
  expect(limits.prepare?.({ roomMinutes: 45, turnMinutes: 60, maxMentionHops: 20, maxRounds: 20, maxActiveTurns: 2 })).toMatchObject({ policy: { maxDurationMs: 2700000 } });
  const send = { id: 'request', action: 'vendor_tool', scopeDigest: 'digest', expiresAt: 0, scope: { product: 'antigravity', request: { toolCall: { kind: 'other', name: 'mcp_mail_send' } } } };
  expect(grantAction(send).fields).toEqual([expect.objectContaining({ key: 'remember', type: 'checkbox', label: 'Allow mcp_mail_send for the rest of this room' })]);
  expect(grantAction({ ...send, scope: { product: 'antigravity', request: { toolCall: { kind: 'execute', name: 'Bash' } } } }).fields).toBeUndefined();
  expect(forgetToolAction('room', { product: 'antigravity', tool: 'mcp_mail_send' })).toMatchObject({ command: 'tool_forget', args: { roomId: 'room', product: 'antigravity', tool: 'mcp_mail_send' } });
  expect(projectFolderAction('room', 'C:\\work\\app')).toMatchObject({ command: 'room_project_set', args: { roomId: 'room' },
    fields: [expect.objectContaining({ key: 'path', value: 'C:\\work\\app' })], description: expect.stringMatching(/read and search.*still asks you first/) });
});

it('offers the models an agent reported at discovery as a list, with a field for a name that is not on it', () => {
  const seat = { id: 'seat', roomId: 'room', product: 'claude', profile: { model: 'opus' } };
  const listed = seatProfileAction(seat, { harnesses: [{ product: 'claude', models: ['fable', 'opus', 'sonnet'] }] });
  expect(listed.fields?.map((f) => [f.key, f.type ?? 'text'])).toEqual([['model', 'select'], ['other', 'text'], ['effort', 'select']]);
  expect(listed.fields?.[0]).toMatchObject({ value: 'opus', options: ['fable', 'opus', 'sonnet'].map((m) => ({ value: m, label: m })) });
  expect(listed.prepare?.({ roomId: 'room', seatId: 'seat', model: 'fable', other: '', effort: 'high' }))
    .toEqual({ roomId: 'room', seatId: 'seat', profile: { model: 'fable', effort: 'high' } });
  expect(listed.prepare?.({ roomId: 'room', seatId: 'seat', model: 'fable', other: ' claude-opus-5-5 ', effort: '' }))
    .toEqual({ roomId: 'room', seatId: 'seat', profile: { model: 'claude-opus-5-5' } });
  const typed = seatProfileAction(seat, null);
  expect(typed.fields?.map((f) => [f.key, f.type ?? 'text'])).toEqual([['model', 'text'], ['effort', 'select']]);
  expect(typed.fields?.[0]?.hint).toMatch(/Run Discover agents on the Work page/);
});

it('hands an external link to a desktop host when there is one, and leaves it to the browser otherwise', () => {
  const click = () => ({ preventDefault: vi.fn(), currentTarget: { href: 'https://room.example.ts.net/shared/authorize?request=one' } });
  try {
    vi.stubGlobal('window', {});
    const plain = click();
    openExternal(plain as never);
    expect(plain.preventDefault).not.toHaveBeenCalled();
    const opened = vi.fn();
    vi.stubGlobal('window', { converoomHost: { openExternal: opened } });
    const hosted = click();
    openExternal(hosted as never);
    expect(hosted.preventDefault).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledWith('https://room.example.ts.net/shared/authorize?request=one');
  } finally {
    vi.unstubAllGlobals();
  }
});
