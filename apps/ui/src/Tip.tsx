import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

// V2: the one place an explanation lives. A tip's trigger is a button or a control outside any label, tied to its tip with
// aria-describedby. It opens on hover, keyboard focus and tap, closes on Escape, a second tap or a tap elsewhere, and stays inside the window.
const KEYS = 'Use the Left and Right arrow keys to move.';
type Side = { up?: boolean };

export function TipBox({ id, children, keys = false }: { id: string; children: ReactNode; keys?: boolean }) {
  return (
    <span className="tip-box" role="tooltip" id={id} hidden>
      {children}
      {keys && <span className="keys" hidden>{KEYS}</span>}
    </span>
  );
}
export const tipProps = (id: string, { up }: Side = {}) => ({ 'aria-describedby': id, ...(up ? { 'data-side': 'up' } : {}) });

// A word that explains itself.
export function Hint({ children, about, className = '', id, up }: { children: ReactNode; about: ReactNode; className?: string; id?: string } & Side) {
  const tip = useId();
  return (
    <>
      <button type="button" className={`tip hint ${className}`.trim()} id={id} {...tipProps(tip, { up })}>{children}</button>
      <TipBox id={tip}>{about}</TipBox>
    </>
  );
}
// The visible name of an icon-only button. Its aria-label already says it, so the tip is hidden from a screen reader.
export function Named({ name, children }: { name: string; children: (props: { 'data-name-tip': string; 'aria-label': string }) => ReactElement }) {
  const tip = useId();
  return (
    <>
      {children({ 'data-name-tip': tip, 'aria-label': name })}
      <span className="tip-box" aria-hidden="true" id={tip} hidden>{name}</span>
    </>
  );
}

// Team and stage strip: one tab stop each, and the arrow keys move inside.
export function useRoving(start: number) {
  const [at, setAt] = useState(start);
  useEffect(() => setAt(start), [start]);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const stops = [...event.currentTarget.querySelectorAll('button')], from = stops.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? stops.length - 1 : (from + (event.key === 'ArrowRight' ? 1 : -1) + stops.length) % stops.length;
    event.preventDefault();
    setAt(next);
    stops[next]?.focus();
  };
  return { at: (count: number) => Math.min(at, Math.max(0, count - 1)), group: { 'data-roving': '', onKeyDown } };
}

// A screen's root with the handlers of its tips, for a screen that is not on the page from the start.
export function TipRoot({ className, children }: { className: string; children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useTips(root);
  return <div className={className} ref={root}>{children}</div>;
}
// One tip is open at a time. The handlers sit on the screens' root, so every trigger under it works without wiring of its own.
export function useTips(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const host = root.current;
    if (!host) return;
    let shown: HTMLElement | null = null, pinned: HTMLElement | null = null, quiet: Element | null = null, tabbed = false;
    let leaving: ReturnType<typeof setTimeout> | undefined, shownAt = 0;
    const boxOf = (t: HTMLElement) => document.getElementById(t.getAttribute('aria-describedby') ?? t.dataset.nameTip ?? '');
    const trigger = (el: EventTarget | null) => {
      const t = el instanceof Element ? el.closest<HTMLElement>('[aria-describedby], [data-name-tip]') : null;
      return t && boxOf(t)?.classList.contains('tip-box') ? t : null;
    };
    const hide = () => {
      clearTimeout(leaving);
      const box = shown && boxOf(shown);
      if (box) {
        box.hidden = true;
        const keys = box.querySelector<HTMLElement>('.keys');
        if (keys) keys.hidden = true;
      }
      shown = pinned = null;
    };
    const place = (t: HTMLElement, box: HTMLElement) => {
      const r = t.getBoundingClientRect(), w = box.offsetWidth, h = box.offsetHeight;
      // Above its trigger when asked, or when it would run past the bottom of the window. A window too low for either keeps it inside.
      const up = (t.dataset.side === 'up' || r.bottom + 6 + h > window.innerHeight - 8) && r.top - h - 6 > 8;
      box.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
      box.style.top = (up ? r.top - h - 6 : Math.max(8, Math.min(r.bottom + 6, window.innerHeight - h - 8))) + 'px';
    };
    const show = (t: HTMLElement) => {
      clearTimeout(leaving);
      if (shown && shown !== t) hide();
      const box = boxOf(t);
      if (!box) return;
      box.hidden = false;
      place(t, box);
      if (shown !== t) shownAt = Date.now();
      shown = t;
    };
    // A hover tip stays open while the pointer is on its trigger or on the tip itself, and closes shortly after it leaves both.
    const over = (e: MouseEvent) => {
      if (e.target instanceof Element && e.target.closest('.tip-box')) return void clearTimeout(leaving);
      const t = trigger(e.target);
      if (t && t !== quiet) {
        clearTimeout(leaving);
        if (t !== shown) show(t);
      }
    };
    const out = (e: MouseEvent) => {
      if (!shown || shown === pinned || shown.matches(':focus-visible')) return;
      const to = e.relatedTarget;
      if (to instanceof Element && (shown.contains(to) || to.closest('.tip-box'))) return;
      if (trigger(e.target) === shown || (e.target instanceof Element && e.target.closest('.tip-box'))) {
        clearTimeout(leaving);
        leaving = setTimeout(hide, 160);
      }
    };
    const focusIn = (e: FocusEvent) => {
      const t = trigger(e.target);
      // A focus that a form gives back after a click is not one the person moved, so it opens no tip.
      if (!t || t === quiet || !t.matches(':focus-visible')) return;
      // Entering the team or the stage strip with Tab says once, in the tip, how to move inside it.
      const group = t.closest<HTMLElement>('[data-roving]'), keys = boxOf(t)?.querySelector<HTMLElement>('.keys');
      if (group && keys && tabbed && !group.dataset.told && !(e.relatedTarget instanceof Node && group.contains(e.relatedTarget))) {
        group.dataset.told = '1';
        keys.hidden = false;
      }
      show(t);
    };
    const focusOut = (e: FocusEvent) => {
      // One that was tapped leaves when the focus goes on to something else, not when its own text is pressed or the window is left.
      const on = e.relatedTarget instanceof Node && !e.relatedTarget.contains(shown);
      if (shown && trigger(e.target) === shown && (shown !== pinned || on)) hide();
      if (e.target === quiet) quiet = null;
    };
    const click = (e: MouseEvent) => {
      // A tap on a word with a tip opens it, and a second tap closes it.
      const tipped = e.target instanceof Element ? e.target.closest<HTMLElement>('.tip') : null;
      if (tipped && trigger(tipped)) {
        if (pinned === tipped) hide();
        else {
          show(tipped);
          pinned = tipped;
        }
        return;
      }
      if (shown && !trigger(e.target) && !(e.target instanceof Element && e.target.closest('.tip-box'))) hide();
    };
    // A field's tip leaves at the first keystroke and stays away until the field is left and entered again.
    const input = (e: Event) => {
      if (shown && e.target === shown) {
        hide();
        quiet = e.target as Element;
      }
    };
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Tab') tabbed = true;
      // Escape closes a tip and leaves the focus where it is; an open tip takes the key before a menu or a dialog does.
      if (e.key === 'Escape' && shown) {
        // A trigger that has left the page took its tip along, so the key is meant for something else.
        const gone = !shown.isConnected;
        hide();
        if (gone) return;
        e.stopPropagation();
        e.preventDefault();
      }
    };
    const down = () => { tabbed = false; };
    // A scroll closes a tip, which would otherwise stay where its trigger was. The scroll that brings a just focused or
    // tapped trigger into view is the exception: the tip follows it.
    const scroll = () => {
      const box = shown && boxOf(shown);
      if (shown && box && Date.now() - shownAt < 300) place(shown, box);
      else if (shown) hide();
    };
    host.addEventListener('mouseover', over);
    host.addEventListener('mouseout', out);
    host.addEventListener('focusin', focusIn);
    host.addEventListener('focusout', focusOut);
    host.addEventListener('click', click);
    host.addEventListener('input', input);
    host.addEventListener('scroll', scroll, true);
    document.addEventListener('keydown', key, true);
    document.addEventListener('mousedown', down);
    return () => {
      hide();
      host.removeEventListener('mouseover', over);
      host.removeEventListener('mouseout', out);
      host.removeEventListener('focusin', focusIn);
      host.removeEventListener('focusout', focusOut);
      host.removeEventListener('click', click);
      host.removeEventListener('input', input);
      host.removeEventListener('scroll', scroll, true);
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('mousedown', down);
    };
  }, [root]);
}
