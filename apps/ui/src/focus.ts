import { useLayoutEffect, useRef, type MouseEvent } from 'react';

// The browser drops the focus to the page when the control that has it is disabled or removed: the next key press goes nowhere,
// and a screen reader starts again from the top. The three parts here keep a person's place.

// A control that is working, or that has nothing to do yet, stays focusable and ignores a press.
export const press = (off: boolean, run: (event: MouseEvent<HTMLButtonElement>) => void) => ({
  'aria-disabled': off || undefined,
  onClick: (event: MouseEvent<HTMLButtonElement>) => { if (!off) run(event); },
});

// A form that opens in place of its button takes the focus, and gives it back to the button when it closes. A layout effect,
// so it runs before keepFocus looks.
export function useInPlace<Field extends HTMLElement = HTMLInputElement>(open: boolean) {
  const field = useRef<Field>(null), opener = useRef<HTMLButtonElement>(null), was = useRef(false);
  useLayoutEffect(() => {
    if (open && !was.current) field.current?.focus();
    else if (!open && was.current && document.activeElement === document.body) opener.current?.focus();
    was.current = open;
  }, [open]);
  return { field, opener };
}

// When the focused control leaves the page, as a card does once it is answered, the focus goes to the next card's title, else to
// the nearest heading above, or to the fold it was in. Never to another button, so a second press cannot answer what was not read yet.
const PLACES = 'h1, h2, h3:not(.md-h), summary';
export function keepFocus() {
  let at: HTMLElement | null = null, card: Element | null = null, next: HTMLElement[] = [], above: HTMLElement[] = [];
  // Whether the person works with the keyboard, and whether they did when they came to the control. A text field matches
  // :focus-visible after a click as well, so that cannot say it.
  let keys = true, came = true;
  const look = (from: HTMLElement) => {
    const places = [...(from.closest('main, aside, dialog') ?? document).querySelectorAll<HTMLElement>(PLACES)]
      .filter((el) => el.localName !== 'summary' || el.parentElement!.contains(from));
    const after = places.findIndex((el) => from.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    next = after < 0 ? [] : places.slice(after).filter((el) => el.matches('.card-title'));
    above = (after < 0 ? places : places.slice(0, after)).reverse();
  };
  document.addEventListener('focusin', (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    at = event.target;
    card = at.closest('.card');
    came = keys;
    look(at);
  });
  document.addEventListener('keydown', (event) => {
    keys = true;
    // Enter held down presses a button again and again, and by then the button can mean something else.
    if (event.repeat && event.key === 'Enter' && event.target instanceof Element && event.target.closest('button')) event.preventDefault();
  }, true);
  // A press elsewhere is a choice to leave, so nothing is brought back after it.
  document.addEventListener('pointerdown', (event) => {
    keys = false;
    if (!(event.target instanceof Node && at?.contains(event.target))) at = null;
  }, true);
  document.addEventListener('wheel', () => { came = false; }, { capture: true, passive: true });
  new MutationObserver(() => {
    if (!at) return;
    // A card can come while the control still has the focus, so the places are looked up again.
    if (document.activeElement === at) return look(at);
    if (document.activeElement !== document.body || at.checkVisibility()) return;
    const here = (el: HTMLElement) => el.checkVisibility();
    const to = (card && !card.isConnected && next.find(here)) || above.find(here) || [...document.querySelectorAll<HTMLElement>('main h1')].find(here);
    // A page that is still loading has no title yet, so the next change looks again.
    if (!to) return;
    if (!to.matches('summary, [tabindex]')) {
      to.tabIndex = -1;
      to.addEventListener('blur', () => to.removeAttribute('tabindex'), { once: true });
    }
    // Someone who uses the mouse keeps the page where it is.
    to.focus({ preventScroll: !came });
  }).observe(document.body, { childList: true, subtree: true });
}
