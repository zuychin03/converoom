import { it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../apps/daemon/src/runtime.js';
import { scopeDigest } from '../packages/store/src/index.js';
import type { Permission } from '../packages/core/src/index.js';
import type { Actor, ToolArgs, Turn } from '../packages/shared/src/contracts.js';
import { pendingPermissions, agentWaitEnds } from '../apps/ui/src/model.js';
import { parseSnapshot } from '../apps/ui/src/api.js';

const owner: Actor = { kind: 'human', principalId: 'owner', ownerId: 'owner' };
it('gives a tool request the time its room allows, and a raised limit also reaches the request that waits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-permission-'));
  const asked = 1000000;
  let now = asked, approved: boolean | undefined;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const runtime = await createRuntime(dir, { tickMs: 10, startSession: async (product, _cwd, approve) => ({
    id: 'permission-fixture', product, capabilities: ['prompt', 'cancel'],
    prompt: async () => { approved = await approve({ tool: 'fixture' }); return 'Public reply'; },
    cancel: async () => {}, close: async () => true,
  }) });
  const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, args) as Promise<ToolArgs>;
  const request = () => runtime.core.store.list<Permission>('permission').find((p) => p.action === 'vendor_tool');
  try {
    const room = await call('room_create', { title: 'Request limit', objective: 'Read a request without a hurry' });
    const allow = (minutes: number) => call('policy_update', { roomId: room.id, policy: { maxRequestMs: minutes * 60000 } });
    const seat = await call('seat_add', { roomId: room.id, product: 'codex', mode: 'managed', name: 'Fixture' });
    await call('seat_consent', { roomId: room.id, seatId: seat.id, consent: true });
    await allow(10);
    const turn = await call('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Request a fixture tool' });
    await expect.poll(request).toMatchObject({ status: 'pending', expiresAt: asked + 600000 });
    now = asked + 590000;
    await allow(30);
    expect(request()!.expiresAt).toBe(asked + 1800000);
    // Past the end it had at first the agent still waits. A lowered limit is for the next request.
    now = asked + 1200000;
    await allow(1);
    await new Promise((done) => setTimeout(done, 600));
    expect(request()).toMatchObject({ status: 'pending', expiresAt: asked + 1800000 });
    // The limit counts from when the agent asked, so raising it again adds only what goes past the longest one.
    await allow(20);
    expect(request()!.expiresAt).toBe(asked + 1800000);
    await allow(40);
    expect(request()!.expiresAt).toBe(asked + 2400000);
    expect(approved).toBeUndefined();
    await call('permission_grant', { requestId: request()!.id });
    await expect.poll(() => approved).toBe(true);
    await expect.poll(() => runtime.core.store.get<Turn>('turn', String(turn.id))?.status).toBe('completed');
  } finally {
    await runtime.stop(); clock.mockRestore(); await rm(dir, { recursive: true, force: true });
  }
});
it('lets no tool request outlast its turn, and moves its end when the turn limit is raised', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'converoom-permission-')), began = 1000000;
  let now = began, ask = () => {}, approved: boolean | undefined;
  const asking = new Promise<void>((done) => { ask = done; }), clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const runtime = await createRuntime(dir, { tickMs: 10, startSession: async (product, _cwd, approve) => ({
    id: 'permission-fixture', product, capabilities: ['prompt', 'cancel'],
    prompt: async () => { await asking; approved = await approve({ tool: 'fixture' }); return 'Public reply'; },
    cancel: async () => {}, close: async () => true,
  }) });
  const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, args) as Promise<ToolArgs>;
  const request = () => runtime.core.store.list<Permission>('permission').find((p) => p.action === 'vendor_tool');
  try {
    const room = await call('room_create', { title: 'Turn end', objective: 'Say what really ends the wait' });
    const limit = (minutes: { maxTurnMs?: number; maxRequestMs?: number }) => call('policy_update', { roomId: room.id,
      policy: Object.fromEntries(Object.entries(minutes).map(([key, value]) => [key, value * 60000])) });
    const seat = await call('seat_add', { roomId: room.id, product: 'codex', mode: 'managed', name: 'Fixture' });
    await limit({ maxTurnMs: 5, maxRequestMs: 10 });
    const turn = await call('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Request a fixture tool' });
    const status = () => runtime.core.store.get<Turn>('turn', String(turn.id))?.status;
    await expect.poll(status).toBe('running');
    // The agent asks a minute after it started, so its turn ends before the ten minutes are over.
    now = began + 60000;
    ask();
    await expect.poll(request).toMatchObject({ status: 'pending', expiresAt: began + 300000, endsWithTurn: true });
    await limit({ maxTurnMs: 8 });
    expect(request()).toMatchObject({ expiresAt: began + 480000, endsWithTurn: true });
    await limit({ maxTurnMs: 60 });
    expect(request()).toMatchObject({ status: 'pending', expiresAt: began + 660000, endsWithTurn: false });
    await call('permission_deny', { requestId: request()!.id });
    await expect.poll(() => approved).toBe(false);
    await expect.poll(status).toBe('completed');
  } finally {
    await runtime.stop(); clock.mockRestore(); await rm(dir, { recursive: true, force: true });
  }
});
it.each(['timeout', 'cancel', 'grant', 'deny'] as const)(
  'resolves a vendor approval when its native callback ends: %s', async (outcome) => {
    const dir = await mkdtemp(join(tmpdir(), 'converoom-permission-'));
    let now = 1000000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    let approved: boolean | undefined;
    const runtime = await createRuntime(dir, { tickMs: 10, startSession: async (product, _cwd, approve) => ({
      id: 'permission-fixture', product, capabilities: ['prompt', 'cancel'],
      prompt: async () => { approved = await approve({ tool: 'fixture' }); return 'Public reply'; },
      cancel: async () => {}, close: async () => true,
    }) });
    const call = (name: string, args: ToolArgs) => runtime.core.dispatch(owner, name, args) as Promise<ToolArgs>;
    try {
      const room = await call('room_create', { title: 'Permission lifecycle', objective: 'Resolve native approval' });
      const seat = await call('seat_add', { roomId: room.id, product: 'codex', mode: 'managed', name: 'Fixture' });
      await call('seat_consent', { roomId: room.id, seatId: seat.id, consent: true });
      const turn = await call('turn_request', { roomId: room.id, seatId: seat.id, prompt: 'Request a fixture tool' });
      await expect.poll(() => runtime.core.store.list<Permission>('permission').find((p) => p.action === 'vendor_tool')).toBeDefined();
      const request = runtime.core.store.list<Permission>('permission').find((p) => p.action === 'vendor_tool')!;
      expect(request.expiresAt).toBe(now + 120000);
      expect(agentWaitEnds({ ...request })).toBe(request.expiresAt);
      if (outcome === 'timeout') now = request.expiresAt;
      else if (outcome === 'cancel') {
        await call('turn_cancel', { roomId: room.id, turnId: turn.id });
        await expect(call('permission_grant', { requestId: request.id })).rejects.toThrow();
      } else await call(outcome === 'grant' ? 'permission_grant' : 'permission_deny', { requestId: request.id });
      await expect.poll(() => approved).toBe(outcome === 'grant');
      const expected = { timeout: 'expired', cancel: 'cancelled', grant: 'granted', deny: 'denied' }[outcome];
      await expect.poll(() => runtime.core.store.get<Permission>('permission', request.id)?.status).toBe(expected);
      const state = parseSnapshot({ permissions: runtime.core.store.list('permission') });
      expect(pendingPermissions(state, now)).toHaveLength(0);
      await expect(call('permission_grant', { requestId: request.id })).rejects.toThrow();
      if (outcome === 'timeout' || outcome === 'cancel') {
        const ended = runtime.core.store.events(String(room.id)).filter((e) => e.type === 'permission.' + expected);
        expect(ended).toHaveLength(1);
        expect(ended[0].actorId).toBe('runtime');
        const { actionDigest, policyVersion, ...content } = ended[0].data as ToolArgs;
        expect(content).toEqual({ requestId: request.id, action: 'vendor_tool', scopeDigest: request.scopeDigest,
          ...(outcome === 'timeout' ? { expiresAt: request.expiresAt } : {}) });
        expect(actionDigest).toBe(scopeDigest(content));
        expect(policyVersion).toEqual(expect.any(Number));
        expect(runtime.core.store.list<ToolArgs>('grant').some((g) => g.requestId === request.id)).toBe(false);
      }
      await expect.poll(() => runtime.core.store.get<Turn>('turn', String(turn.id))?.status).toBe(
        outcome === 'cancel' ? 'cancelled' : 'completed',
      );
    } finally {
      await runtime.stop(); clock.mockRestore(); await rm(dir, { recursive: true, force: true });
    }
  },
);
