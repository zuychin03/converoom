import { createHmac, timingSafeEqual } from 'node:crypto';
import { CURSOR_CONVERSATION, cursorHoldMs, cursorPrompt, cursorStop, markCursorHold } from '../../../packages/core/src/attachments.js';
import { ConveroomError, type Store, type ToolArgs } from '../../../packages/shared/src/contracts.js';

// FR-40: Converoom's Cursor hook adds the conversation ID to Converoom tool calls with this proof, keyed by the runtime's control
// token, which only the owner's own processes can read. A proof only ever vouches for the conversation it was made for.
export const cursorProof = (key: string, conversationId: string) => createHmac('sha256', key).update(conversationId).digest('hex');
export const cursorConversation = (key: string | undefined, conversationId: string, proof: string) => {
  if (!key || !CURSOR_CONVERSATION.test(conversationId) || !/^[0-9a-f]{64}$/.test(proof)) return undefined;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(cursorProof(key, conversationId))) ? conversationId : undefined;
};

interface Hold { until: number; loopCount: number; done(answer: { followup_message?: string }): void }

// Each stop hook that finds nothing to deliver waits here, re-asked on every wake tick, until a wake is due, the hold window ends,
// the conversation starts another turn, or the hook's request goes away.
export function createCursorHolds(store: Store) {
  const holds = new Map<string, Hold>();
  const finish = (conversationId: string, hold: Hold, answer: { followup_message?: string } = {}) => {
    if (holds.get(conversationId) !== hold) return;
    holds.delete(conversationId);
    store.transaction(() => markCursorHold(store, conversationId));
    hold.done(answer);
  };
  const ask = (conversationId: string, loopCount: number) => store.transaction(() => cursorStop(store, conversationId, loopCount));
  const conversation = (body: ToolArgs) => {
    const id = String(body.conversationId ?? '');
    if (!CURSOR_CONVERSATION.test(id)) throw new ConveroomError('invalid_argument', 'Cursor conversation ID required');
    return id;
  };
  return {
    stop(body: ToolArgs, gone: AbortSignal): Promise<{ followup_message?: string }> {
      const id = conversation(body), loopCount = Number.isInteger(body.loopCount) ? Number(body.loopCount) : 0;
      const previous = holds.get(id);
      if (previous) finish(id, previous);
      const first = ask(id, loopCount), holdMs = cursorHoldMs(store);
      if (first.result === 'wake') return Promise.resolve({ followup_message: first.text });
      if (first.result === 'none' || holdMs <= 0 || gone.aborted) return Promise.resolve({});
      return new Promise((done) => {
        const hold: Hold = { until: Date.now() + holdMs, loopCount, done };
        holds.set(id, hold);
        store.transaction(() => markCursorHold(store, id, hold.until));
        gone.addEventListener('abort', () => finish(id, hold), { once: true });
      });
    },
    prompt(body: ToolArgs) {
      const id = conversation(body), wakeId = typeof body.wakeId === 'string' ? body.wakeId : undefined;
      const hold = holds.get(id);
      if (hold) finish(id, hold);
      return store.transaction(() => cursorPrompt(store, id, wakeId));
    },
    tick() {
      for (const [id, hold] of [...holds]) {
        if (Date.now() >= hold.until) {
          finish(id, hold);
          continue;
        }
        const next = ask(id, hold.loopCount);
        if (next.result === 'wake') finish(id, hold, { followup_message: next.text });
        else if (next.result === 'none') finish(id, hold);
      }
    },
    close() {
      for (const [id, hold] of [...holds]) finish(id, hold);
    },
  };
}
export type CursorHolds = ReturnType<typeof createCursorHolds>;
