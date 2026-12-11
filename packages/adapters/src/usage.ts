import type { TurnUsage } from '../../shared/src/contracts.js';

const KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'thought', 'total'] as const;
// P5: a vendor's own token counts for one turn. A count that is missing, or is not a whole number of tokens, is left out.
export function tokenUsage(counts: Partial<Record<keyof TurnUsage, unknown>>): TurnUsage | undefined {
  const usage: TurnUsage = {};
  for (const key of KEYS) {
    const n = counts[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) usage[key] = n;
  }
  return Object.keys(usage).length ? usage : undefined;
}
