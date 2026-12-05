import { describe, expect, it, vi } from 'vitest';
import { createClient, ApiError, parseSnapshot } from '../apps/ui/src/api.js';
import { grantAction } from '../apps/ui/src/actions.js';
import { discoveredModels, fmtBytes, roomEvents, withEarlier } from '../apps/ui/src/model.js';
import { coalesce } from '../apps/ui/src/refresh.js';
import { openExternal } from '../apps/ui/src/components.js';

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
  it('never treats malformed state as an empty successful room list', () => {
    expect(() => parseSnapshot(null)).toThrow('Invalid state');
    expect(() => parseSnapshot({ rooms: 'unexpected' })).toThrow('Invalid rooms');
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
    await expect(broken.earlierEvents('room', 5)).rejects.toThrow('Invalid room history');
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
