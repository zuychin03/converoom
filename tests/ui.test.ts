import { describe, expect, it, vi } from 'vitest';
import { createClient, ApiError, parseSnapshot } from '../apps/ui/src/api.js';
import { grantAction } from '../apps/ui/src/actions.js';
import { discoveredModels, fmtBytes, roomEvents, withEarlier } from '../apps/ui/src/model.js';
import { coalesce, shown } from '../apps/ui/src/refresh.js';
import { openExternal } from '../apps/ui/src/components.js';

const lost = () => { throw new TypeError('Failed to fetch'); }, done = () => Response.json({ result: 'done' });
const refused = (status: number, message = '') => () => Response.json(message ? { error: { code: 'fixture', message } } : {}, { status });
// A client whose commands get these answers in turn, and the key each command was sent with.
async function answering(...answers: Array<() => Response>) {
  const keys: string[] = [];
  const client = createClient(async (url, init) => {
    if (url === '/api/session') return Response.json({ csrf: 'fixture' });
    keys.push((JSON.parse(String(init?.body)) as { args: { clientKey: string } }).args.clientKey);
    return answers.shift()!();
  });
  await client.session();
  return { client, keys };
}

// What the browser shares between its screens: the client, the state it reads and a few helpers. What each screen shows is
// worked out in conduct.ts and tested in ui-conducted.test.ts.
describe('browser command boundary', () => {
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
  it('gives each caller the answer of the trailing load, and asks again until the page is up to date', async () => {
    const answers = [true, false, false, true], load = vi.fn(async () => answers.shift()!), refresh = coalesce(load);
    expect(await Promise.all([refresh(), refresh()])).toEqual([false, false]);
    await shown(refresh, 1);
    expect(load).toHaveBeenCalledTimes(4);
  });
  it('asks again with the same key after a lost answer, and with a new one after any answer', async () => {
    const proxy = () => new Response('Bad gateway', { status: 502 });
    const { client, keys } = await answering(lost, proxy, done, done, refused(409, 'No'), done, lost, done);
    const send = (text = 'Hello') => client.write('room_barge_in', { roomId: 'r', text });
    await expect(send()).rejects.toThrow('Converoom does not answer');
    await expect(send()).rejects.toThrow('Converoom does not answer');
    expect(await send()).toBe('done');
    expect(new Set(keys).size).toBe(1);
    await send();
    await expect(send()).rejects.toThrow('No.');
    await send();
    expect(new Set(keys).size).toBe(4);
    // Another message is another command.
    await expect(send()).rejects.toThrow('Converoom does not answer');
    await send('Something else');
    expect(new Set(keys).size).toBe(6);
  });
  it('keeps the key of a lost message through other commands and a refusal, but not the key of a switch', async () => {
    const { client, keys } = await answering(lost, done, refused(429, 'Too many requests'), done, lost, done, done);
    const send = () => client.write('room_barge_in', { roomId: 'r', text: 'Hello' }), pause = () => client.write('room_pause', { roomId: 'r' });
    await expect(send()).rejects.toThrow('Converoom does not answer');
    await pause();
    await expect(send()).rejects.toThrow('Too many requests.');
    await send();
    expect(new Set([keys[0], keys[2], keys[3]]).size).toBe(1);
    // The room was resumed in between, so another pause is not the one whose answer was lost.
    await expect(pause()).rejects.toThrow('Converoom does not answer');
    await client.write('room_resume', { roomId: 'r' });
    await pause();
    expect(keys[6]).not.toBe(keys[4]);
  });
  it('says what a failed command did not do, and only that it may not have, when its answer was lost', async () => {
    // An answer that broke off is a lost one: it does not say which room was started.
    const broken = () => new Response('{"result":{"id":"ro');
    const { client } = await answering(refused(409, 'The room is closed'), lost, refused(500), lost, refused(409, 'No'), refused(409, 'No'), broken);
    const said = (name: string, args = {}) => client.write(name, args).then(() => '', (cause: Error) => cause.message);
    expect(await said('room_open')).toBe('The room was not started. The room is closed.');
    expect(await said('room_open')).toBe('The room may not have been started. Converoom does not answer. Check that it is running.');
    expect(await said('policy_update')).toBe('The limits were not saved. Try again.');
    expect(await said('policy_update')).toBe('The limits may not have been saved. Converoom does not answer. Check that it is running.');
    expect(await said('conductor_retry', { leaveOut: true })).toBe('The part was not left out. No.');
    // The plan's card has its own words for the timer.
    expect(await said('plan_hold')).toBe('No.');
    expect(await said('room_open')).toBe('The room may not have been started. Converoom does not answer. Check that it is running.');
  });
  it('formats workspace sizes in binary units', () => {
    expect([0, 1023, 2048, 1572864, 5 * 1073741824].map(fmtBytes)).toEqual(['0 bytes', '1023 bytes', '2.0 KiB', '1.5 MiB', '5.0 GiB']);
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
  it('says in plain words that nothing answers, to the owner and to a guest', async () => {
    const gone = async () => { throw new TypeError('Failed to fetch'); };
    await expect(createClient(gone).state()).rejects.toThrow('Converoom does not answer. Check that it is running.');
    await expect(createClient(gone, true).session()).rejects.toThrow("The room does not answer. Its owner's computer may be off.");
  });
  it('ends what the server refuses with a full stop, except after an address', async () => {
    const said = (message: string) => createClient(async () => new Response(JSON.stringify({ error: { code: 'refused', message } }), { status: 409 })).state();
    await expect(said('The plan changed. Read the current one before deciding')).rejects.toThrow(/before deciding\.$/);
    await expect(said('This name is already used.')).rejects.toThrow(/already used\.$/);
    await expect(said('One looks like https://computer.network.ts.net')).rejects.toThrow(/ts\.net$/);
  });
  it('never treats malformed state as an empty successful room list', () => {
    expect(() => parseSnapshot(null)).toThrow('(state). Reload the page.');
    expect(() => parseSnapshot({ rooms: 'unexpected' })).toThrow('(rooms). Reload the page.');
    const state = parseSnapshot({ rooms: [{ id: 'room1' }], events: [] });
    expect(state.rooms).toEqual([{ id: 'room1' }]);
    expect(state.tasks).toEqual([]);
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
    await expect(broken.earlierEvents('room', 5)).rejects.toThrow('(history). Reload the page.');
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
  it('keeps the latest discovery in the browser state, with the models each agent reported', () => {
    const discovery = { at: 1, harnesses: [{ product: 'codex', status: 'ready_managed', installed: true, registered: false, models: ['gpt-fixture', 'gpt-mini'] },
      { product: 'claude', status: 'ready_polling', installed: true, registered: true }] };
    expect(parseSnapshot({ discovery }).discovery).toEqual(discovery);
    expect(parseSnapshot({}).discovery).toBeNull();
    expect([discoveredModels(discovery, 'codex'), discoveredModels(discovery, 'claude'), discoveredModels(null, 'codex')]).toEqual([['gpt-fixture', 'gpt-mini'], [], []]);
  });
  it('grants a request with its ID and the digest of the scope shown', () => {
    expect(grantAction({ id: 'q1', action: 'vendor_tool', scopeDigest: 'abc' })).toEqual({ command: 'permission_grant', args: { requestId: 'q1', scopeDigest: 'abc' } });
    expect(grantAction({ id: 'q2', action: 'seat_attach', scopeDigest: 'def' })).toEqual({ command: 'permission_grant', args: { requestId: 'q2', scopeDigest: 'def' } });
  });
});
