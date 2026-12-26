import { useEffect, useState, useSyncExternalStore } from 'react';

export type ThemeChoice = 'dark' | 'light' | 'system';
const KEY = 'converoom.theme';

function stored(): ThemeChoice {
  try {
    const value = window.localStorage.getItem(KEY);
    return value === 'light' || value === 'system' ? value : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(choice: ThemeChoice) {
  document.documentElement.dataset.theme = choice;
  const dark =
    choice === 'dark' ||
    (choice === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', dark ? '#0a0a0a' : '#f4f4f4');
}

export const initTheme = () => applyTheme(stored());

// For what the style sheet cannot colour: a diagram is drawn again when the theme changes.
const isDark = () => {
  const choice = document.documentElement.dataset.theme;
  return choice === 'dark' || (choice !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
};
const onTheme = (changed: () => void) => {
  const seen = new MutationObserver(changed), media = window.matchMedia('(prefers-color-scheme: dark)');
  seen.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  media.addEventListener('change', changed);
  return () => { seen.disconnect(); media.removeEventListener('change', changed); };
};
export const useDark = () => useSyncExternalStore(onTheme, isDark, () => true);

export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(stored);
  useEffect(() => {
    applyTheme(choice);
    try {
      window.localStorage.setItem(KEY, choice);
    } catch {
      /* Private windows can refuse storage; the choice still applies for this visit. */
    }
    if (choice !== 'system') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => applyTheme('system');
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, [choice]);
  return { choice, setChoice };
}
