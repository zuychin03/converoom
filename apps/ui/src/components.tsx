import { Fragment, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { flushSync } from 'react-dom';
import { Copy, Check, ChevronRight, Circle, CircleHelp, CircleX, Diamond, Pause, Square, X } from 'lucide-react';
import type { RecordData } from './api.js';
import { Hint, Named } from './Tip.js';
import { seatCode, type Kind } from './model.js';
import { clock } from './conduct.js';
import { press } from './focus.js';
import { useKept } from './kept.js';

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
// focus starts on Cancel, and Escape or Cancel returns it to what opened the dialog. Its title is the question itself, and what
// follows the question mark is the text below.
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
  // What opened it can have left meanwhile, as when it was answered in another window.
  const back = () => {
    const by = opener.current;
    if (by) (by.isConnected ? by : document.querySelector<HTMLElement>('main h1'))?.focus();
  };
  const [, title = '', text = ''] = /^(.+?\?)\s*(.*)$/s.exec(asked?.question ?? '') ?? [];
  const element = (
    <dialog className="ask" ref={dialog} role="alertdialog" aria-modal="true" aria-labelledby={id} aria-describedby={text ? id + '-text' : undefined} onClose={back}>
      <h2 className="card-title" id={id}>{title}</h2>
      {text && <p id={id + '-text'}>{text}</p>}
      <div className="ask-actions">
        <button type="button" className="button" onClick={() => dialog.current?.close()}>Cancel</button>
        <button type="button" className="button danger" onClick={() => { dialog.current?.close(); asked?.run(); }}>{asked?.label}</button>
      </div>
    </dialog>
  );
  return { ask, element };
}

// What a command changed, said once to a screen reader, where the page itself only changes a word or loses a card. The element
// is on the page from the start, so its first words are heard, and the key makes the same words twice a change.
export function useTold() {
  const [told, setTold] = useState({ text: '', n: 0 }), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const waiting = useRef<string[]>([]);
  const say = useCallback(() => {
    const put = (next: string) => setTold((last) => ({ text: next, n: last.n + 1 }));
    clearTimeout(timer.current);
    put(waiting.current.splice(0).join('. '));
    timer.current = setTimeout(() => put(''), 4000);
  }, []);
  const tell = useCallback((text: string) => {
    waiting.current.push(text);
    // A modal dialog silences the page behind it, so what happens meanwhile is said once the dialog closes.
    const dialog = document.querySelector('dialog:modal');
    if (dialog) dialog.addEventListener('close', say, { once: true });
    else say();
  }, [say]);
  return { tell, element: <span className="sr-only" role="status"><span key={told.n}>{told.text}</span></span> };
}
// Tells each of a page's lines once when it is new. What the page opens with is read with the page, so it is not news.
export function useNews(read: () => string[], tell: (text: string) => void) {
  const heard = useRef<string[]>(undefined);
  useEffect(() => {
    const lines = read(), news = lines.filter((line) => !heard.current?.includes(line));
    if (heard.current && news.length) tell(news.join('. '));
    heard.current = lines;
  });
}

export function ErrorNotice({ children, dismiss }: { children: ReactNode; dismiss?: () => void }) {
  // Dismissing goes back to what had the focus when the error came: as a rule the control that failed.
  const from = useRef<Element | null>(null), box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    from.current = document.activeElement;
    // A section shows its error at its top, which can be out of sight.
    box.current?.scrollIntoView({ block: 'nearest' });
  }, []);
  const close = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (from.current instanceof HTMLElement && from.current !== document.body) from.current.focus({ preventScroll: !event.currentTarget.matches(':focus-visible') });
    dismiss?.();
  };
  return (
    <div className="notice-error" role="alert" ref={box}>
      <CircleX size={16} aria-hidden="true" />
      <span>{children}</span>
      {dismiss && (
        <button type="button" className="icon-button" aria-label="Dismiss error" onClick={close}>
          <X size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
// What did not load, where it would stand, with the button that loads it again.
export function NotLoaded({ children, again }: { children: ReactNode; again: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <span className="not-loaded" role="alert">
      <State kind="warn">{children}</State>
      <button type="button" className="text-button" aria-busy={busy || undefined} {...press(busy, () => { setBusy(true); void again().finally(() => setBusy(false)); })}>Try again</button>
    </span>
  );
}
export function ErrorBar({ children, dismiss, slim = false }: { children: ReactNode; dismiss: () => void; slim?: boolean }) {
  return <div className={`error-bar${slim ? ' slim' : ''}`}><ErrorNotice dismiss={dismiss}>{children}</ErrorNotice></div>;
}
export const failure = (cause: unknown) => (cause instanceof Error ? cause.message : 'That did not work. Try again.');

// What went wrong on a page stands in the one bar above it and leaves with the page. An answer can come after its page has gone.
// It then says where it is from, and stays until it is dismissed or something is tried again on that page.
type Wrong = { text: string; from: string; late: boolean };
const useWrong = () => useKept<Wrong | undefined>('wrong', undefined);
const without = (from: string) => (wrong?: Wrong) => (wrong?.late && wrong.from !== from ? wrong : undefined);
export function usePageError(from: string) {
  const [, put] = useWrong(), here = useRef(false);
  useLayoutEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
      put((wrong) => (wrong?.late ? wrong : undefined));
    };
  }, []);
  return (text: string) => {
    if (text) put({ text, from, late: !here.current });
    else if (here.current) put(without(from));
  };
}
// Takes back what no longer holds, whichever page the bar said it for.
export function useUnsay() {
  const [, put] = useWrong();
  return (text: string) => put((wrong) => {
    if (!text || !wrong?.text.includes(text)) return wrong;
    const rest = unsaid(wrong.text, text);
    return rest ? { ...wrong, text: rest } : undefined;
  });
}
// What the bar says is about the session it happened in.
export function useForget() {
  const [, put] = useWrong();
  return () => put(undefined);
}
// Why the page could not be brought up to date. The bar says it once, and only for as long as it is so.
export const useAway = () => useKept('away', '');
export const unsaid = (text: string, away: string) => text.replace(away, '').replace('  ', ' ').trim();
// For a form that shows its error itself: only one that comes after the form has gone goes to the bar. The form leaves out what the
// bar says already, unless it is a dialog, which covers the bar.
export function useOwnError(from: string, dialog = false) {
  const [error, setError] = useState(''), [, put] = useWrong(), [away] = useAway(), here = useRef(false);
  useLayoutEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  useLayoutEffect(() => { if (away && !dialog) setError(unsaid(error, away)); }, [away, error]);
  return [error, (text: string) => {
    if (!here.current) return void (text && put({ text, from, late: true }));
    setError(text);
    if (!text) put(without(from));
  }] as const;
}
// `away` is why the page could not be brought up to date. It joins what the page says, which can be the more pressing of the two.
export function PageBar({ away, clear, slim }: { away: string; clear: () => void; slim: boolean }) {
  const [wrong, put] = useWrong(), said = wrong ? (wrong.late ? wrong.from + ': ' : '') + wrong.text : '';
  useLayoutEffect(() => {
    if (!away || !wrong?.text.includes(away)) return;
    const text = unsaid(wrong.text, away);
    put(text ? { ...wrong, text } : undefined);
  }, [away, wrong]);
  if (!said && !away) return null;
  return (
    <ErrorBar slim={slim} dismiss={() => { put(undefined); clear(); }}>
      {[said, away, away && 'This page may be out of date.'].filter(Boolean).join(' ')}
    </ErrorBar>
  );
}

// Whether an agent may take turns and within what, as it is typed. What was changed and not saved stays when its page is left, also
// while it is being saved, and is gone once it is what is saved.
type Allowance = { on: boolean; turns: string; seconds: string };
export function useAllowance(key: string, saved: Allowance) {
  const [typed, put] = useKept<Allowance | undefined>(key, undefined), now = typed ?? saved;
  const changed = now.on !== saved.on || (now.on && (Number(now.turns) !== Number(saved.turns) || Number(now.seconds) !== Number(saved.seconds)));
  useEffect(() => { if (typed && !changed) put(undefined); }, [typed, changed]);
  return { ...now, changed, set: (part: Partial<Allowance>) => put({ ...now, ...part }) };
}
// How many turns an agent may take, and for how long: the same two fields wherever that is allowed. Save waits while a number is
// out of its range, so the field says what it takes. An empty one says it once it is left.
const MOST_TURNS = 60, MOST_SECONDS = 600;
const whole = (text: string, max: number) => Number.isInteger(Number(text)) && Number(text) >= 1 && Number(text) <= max;
export const budgetFits = (turns: string, seconds: string) => whole(turns, MOST_TURNS) && whole(seconds, MOST_SECONDS);
function BudgetField({ label, about, max, value, set, off, busy, save, field }: { label: string; about: string; max: number; value: string; set: (text: string) => void; off: boolean; busy: boolean;
  save: () => void; field?: Ref<HTMLInputElement> }) {
  // One that was left empty still says it when its page is opened again.
  const id = useId(), [left, setLeft] = useState(value === ''), bad = !off && (value === '' ? left : !whole(value, max));
  return (
    <div className="field">
      <Hint className="field-label" id={id} about={about}>{label}</Hint>
      <input ref={field} type="number" inputMode="numeric" min={1} max={max} value={value} disabled={off} readOnly={busy} aria-labelledby={id} aria-invalid={bad || undefined}
        aria-describedby={bad ? id + 'error' : undefined} onChange={(event) => { setLeft(false); set(event.target.value); }}
        onBlur={() => setLeft(true)} onKeyDown={(event) => { if (event.key !== 'Enter' || event.repeat) return; setLeft(true); save(); }} />
      {bad && <p className="field-error" id={id + 'error'} role="alert"><State kind="fail">Enter 1 to {max}</State></p>}
    </div>
  );
}
// They are `off` while no turn is allowed and locked while they are sent. Enter saves them, as the button does.
export function BudgetFields({ turns, seconds, setTurns, setSeconds, off = false, busy, save, about = 'How many turns from this room your agent may take in all.', field }: { turns: string; seconds: string;
  setTurns: (text: string) => void; setSeconds: (text: string) => void; off?: boolean; busy: boolean; save: () => void; about?: string; field?: Ref<HTMLInputElement> }) {
  return (
    <>
      <BudgetField label="Turns" about={about} max={MOST_TURNS} value={turns} set={setTurns} off={off} busy={busy} save={save} field={field} />
      <BudgetField label="Seconds a turn" about="The longest one of those turns may run." max={MOST_SECONDS} value={seconds} set={setSeconds} off={off} busy={busy} save={save} />
    </>
  );
}

// Counts in a line that can break: each number stays with its word.
export const counts = (text: string) => text.replace(/(\d) (?=\p{L})/gu, '$1\u00a0');

// Ctrl and Enter, or Command and Enter, do in a box of several lines what the form's own button does.
export const sendKey = (send: (by: HTMLElement) => void) => (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
  if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
  // The rest of this key press would go to a question that opens, and answer it.
  event.preventDefault();
  if (!event.repeat) send(event.currentTarget);
};

// A file for everyone in a room, for its owner and for a guest. Share waits for a name the room takes and for a room that runs, and both say so.
const FILE_NAME = /^(?!.*\.\.)[\p{L}\p{N} _.-]+\.(?:md|txt)$/u;
export const fileFits = (name: string, content: string, lifecycle: string) => FILE_NAME.test(name.trim()) && content !== '' && lifecycle === 'active';
export function FileFields({ name, content, setName, setContent, field, off, enter }: { name: string; content: string; setName: (text: string) => void; setContent: (text: string) => void; field?: Ref<HTMLInputElement>; off: boolean;
  enter: (by: HTMLElement) => void }) {
  const id = useId(), bad = name.trim() !== '' && !FILE_NAME.test(name.trim());
  return (
    <>
      <div className="field wide">
        <label className="field-label" htmlFor={id}>File name</label>
        <input id={id} ref={field} className="code-input" value={name} maxLength={256} readOnly={off} autoComplete="off" spellCheck={false} aria-invalid={bad || undefined}
          aria-describedby={bad ? id + 'error' : undefined} onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.repeat) return;
            event.preventDefault();
            enter(event.currentTarget);
          }} />
        {bad && <p className="field-error" id={id + 'error'} role="alert"><State kind="fail">Use letters, digits and spaces, and end it in .md or .txt</State></p>}
      </div>
      <div className="field wide">
        <label className="field-label" htmlFor={id + 'text'}>Text</label>
        <textarea id={id + 'text'} rows={6} value={content} readOnly={off} onChange={(event) => setContent(event.target.value)} onKeyDown={sendKey(enter)} />
      </div>
    </>
  );
}
export const FileWait = ({ lifecycle }: { lifecycle: string }) => (lifecycle === 'active' ? null
  : <p className="start">{['paused', 'pausing'].includes(lifecycle) ? 'The room is paused, so nothing can be shared now.' : 'The room has ended, so nothing more can be shared.'}</p>);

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

// The codes of the seats a page shows, by seat.
export const SeatCodes = createContext<Map<string, number[]>>(new Map());
export function SeatCode({ id }: { id: string }) {
  const code = useContext(SeatCodes).get(id) ?? seatCode(id);
  return (
    <span className="code" aria-hidden="true">
      {code.map((tone, i) => (
        <i key={i} className={`code-${tone}`} />
      ))}
    </span>
  );
}

// `taken` runs as soon as Converoom has done the command, before the page is brought up to date.
export type Run = (name: string, args: RecordData, taken?: (result: unknown) => void) => Promise<unknown>;

// A path or an address breaks after its slashes, not in the middle of a name.
export const Path = ({ children }: { children: string }) => <>{children.split(/(?<=[\\/])(?=[^\\/])/).map((step, i) => <Fragment key={i}>{i > 0 && <wbr />}{step}</Fragment>)}</>;

// A browser says why it refused a copy in its own, technical words.
export async function copyText(text: string, refused = 'Nothing was copied. Select the text and copy it yourself.') {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    throw new Error(refused);
  }
}
export function CopyButton({ name, text, said = 'Copied', setError }: { name: string; text: string; said?: string; setError?: (error: string) => void }) {
  const [state, setState] = useState(''), timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const show = (what: string) => {
    clearTimeout(timer.current);
    setState(what);
    timer.current = setTimeout(() => setState(''), 2000);
  };
  const copy = () => {
    setError?.('');
    void copyText(text).then(() => show(said), (cause: unknown) => {
      show('Not copied');
      setError?.(failure(cause));
    });
  };
  return (
    <>
      <Named name={name}>
        {(label) => (
          <button type="button" className="icon-button small" onClick={copy} {...label}>
            {!state ? <Copy size={13} aria-hidden="true" /> : state === said ? <Check size={13} aria-hidden="true" /> : <X size={13} aria-hidden="true" />}
          </button>
        )}
      </Named>
      <span className="sr-only" role="status">{state}</span>
    </>
  );
}
// Content that can be wider than its place. It is a stop for the keyboard only while it scrolls.
export function Scroller({ as: Tag = 'div', label, className, children }: { as?: 'div' | 'pre'; label: string; className?: string; children: ReactNode }) {
  const box = useRef<HTMLDivElement & HTMLPreElement>(null), [scrolls, setScrolls] = useState(false);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const seen = new ResizeObserver(() => setScrolls(el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1));
    for (const each of [el, ...el.children]) seen.observe(each);
    return () => seen.disconnect();
  }, []);
  return <Tag ref={box} className={className} {...(scrolls ? { role: 'region', 'aria-label': label, tabIndex: 0 } : {})}>{children}</Tag>;
}
