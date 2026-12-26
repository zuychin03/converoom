import { useSyncExternalStore } from 'react';

// A box leaves when the room pauses, a plan arrives or another page opens. What was typed in it and not sent, and whether its
// command still runs, stays here, so the box comes back as it was.
const kept = new Map<string, unknown>(), boxes = new Set<() => void>();
const watch = (box: () => void) => {
  boxes.add(box);
  return () => { boxes.delete(box); };
};
export function useKept<T>(key: string, first: T) {
  const now = () => (kept.has(key) ? kept.get(key) as T : first);
  const set = (next: T | ((now: T) => T)) => {
    const value = typeof next === 'function' ? (next as (now: T) => T)(now()) : next;
    if (value === first) kept.delete(key);
    else kept.set(key, value);
    for (const box of boxes) box();
  };
  return [useSyncExternalStore(watch, now), set] as const;
}
