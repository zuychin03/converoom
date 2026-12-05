import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { AlertTriangle, Check, ChevronRight, Circle, CircleHelp, Diamond, Pause, Square, X } from 'lucide-react';
import type { RecordData } from './api.js';
import { seatCode, type Kind } from './model.js';
import { clock } from './conduct.js';

const ICONS: Record<Kind, ReactNode> = {
  live: <Circle size={8} fill="currentColor" strokeWidth={0} aria-hidden="true" className="dot" />,
  needs: <Diamond size={9} fill="currentColor" strokeWidth={0} aria-hidden="true" />,
  ok: <Check size={12} strokeWidth={2.75} aria-hidden="true" />,
  warn: <CircleHelp size={12} strokeWidth={2.4} aria-hidden="true" />,
  fail: <X size={12} strokeWidth={2.75} aria-hidden="true" />,
  idle: <Circle size={8} strokeWidth={2.6} aria-hidden="true" />,
  paused: <Pause size={10} strokeWidth={2.6} aria-hidden="true" />,
  closed: <Square size={9} strokeWidth={2.6} aria-hidden="true" />,
};

export function Status({ kind, children }: { kind: Kind; children: ReactNode }) {
  return (
    <span className={`status status-${kind}`}>
      {ICONS[kind]}
      <span>{children}</span>
    </span>
  );
}

// V2: a state as icon and word with no frame. The framed Status stays for the state a page is about.
export function State({ kind, children, extra }: { kind: Kind; children: ReactNode; extra?: ReactNode }) {
  return (
    <span className={`state state-${kind}`}>
      {ICONS[kind]}
      <span>{children}</span>
      {extra}
    </span>
  );
}
// V2 timers: minutes and seconds, two digits each. The countdown turns amber in its last half minute.
export function Since({ since }: { since: number }) {
  return <span className="num">{clock(useNow() - since)}</span>;
}
export function TimeLeft({ until }: { until: number }) {
  const left = until - useNow();
  return <span className={`num countdown${left < 30000 ? ' urgent' : ''}`}>{clock(left)}</span>;
}
export const Chev = () => (
  <span className="row-chev">
    <ChevronRight size={14} aria-hidden="true" />
  </span>
);
export function Who({ id, name, quiet = false }: { id: string; name: string; quiet?: boolean }) {
  return (
    <span className="mate">
      <SeatCode id={id} />
      <span className={`who${quiet ? ' quiet' : ''}`}>{name}</span>
    </span>
  );
}

// V2: a wide window shows the rooms beside the page and the six stages as a strip; a narrow one shows one at a time.
const NARROW = '(max-width: 859px)';
export function useWide() {
  const [wide, setWide] = useState(() => !window.matchMedia(NARROW).matches);
  useEffect(() => {
    const media = window.matchMedia(NARROW), sync = () => setWide(!media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);
  return wide;
}

// V2: the one confirmation, for what cannot be taken back. A modal dialog over the scrim: the page behind it is inert, the
// focus starts on Cancel, and Escape or Cancel returns it to what opened the dialog.
export function useConfirm() {
  const dialog = useRef<HTMLDialogElement>(null), opener = useRef<HTMLElement | null>(null), id = useId();
  const [asked, setAsked] = useState<{ question: string; label: string; run: () => void }>();
  const ask = (next: { question: string; label: string; run: () => void }, by: HTMLElement | null) => {
    opener.current = by;
    // The question is in the dialog before it opens, so a screen reader announces it.
    flushSync(() => setAsked(next));
    dialog.current?.showModal();
    dialog.current?.querySelector<HTMLElement>('button')?.focus();
  };
  const element = (
    <dialog className="ask" ref={dialog} role="alertdialog" aria-modal="true" aria-labelledby={id} onClose={() => opener.current?.focus()}>
      <p id={id}>{asked?.question}</p>
      <div className="ask-actions">
        <button type="button" className="button small" onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" className="button small danger" onClick={() => { dialog.current?.close(); asked?.run(); }}>{asked?.label}</button>
      </div>
    </dialog>
  );
  return { ask, element };
}

export function ErrorNotice({ children, dismiss }: { children: ReactNode; dismiss?: () => void }) {
  return (
    <div className="notice-error" role="alert">
      <AlertTriangle size={16} aria-hidden="true" />
      <span>{children}</span>
      {dismiss && (
        <button type="button" className="icon-button" aria-label="Dismiss error" onClick={dismiss}>
          <X size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

// A desktop wrapper has no browser tabs, so it can hand links to the system browser through window.converoomHost.openExternal.
export function openExternal(event: React.MouseEvent<HTMLAnchorElement>) {
  const host = (window as Window & { converoomHost?: { openExternal?: (url: string) => unknown } }).converoomHost;
  if (typeof host?.openExternal !== 'function') return;
  event.preventDefault();
  void host.openExternal(event.currentTarget.href);
}

export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function SeatCode({ id }: { id: string }) {
  return (
    <span className="code" aria-hidden="true">
      {seatCode(id).map((tone, i) => (
        <i key={i} className={`code-${tone}`} />
      ))}
    </span>
  );
}

export type Run = (name: string, args: RecordData) => Promise<unknown>;
