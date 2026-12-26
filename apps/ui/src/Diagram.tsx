import { useEffect, useRef, useState } from 'react';
import { CodeXml, Workflow } from 'lucide-react';
import { Code } from './Code.js';
import { Scroller } from './components.js';
import type { DrawDiagram, Drawn, Look } from './diagram-page.js';
import { useDark } from './theme.js';
import { Named } from './Tip.js';

const TOKENS: Record<keyof Look['colour'], string> = { ground: '--ground', surface: '--surface', raised: '--raised', line: '--hairline', edge: '--control-line', ink: '--ink', ink2: '--ink-2',
  muted: '--muted', ok: '--ok', warn: '--warn', fail: '--fail' };
const SERIES = ['--series-1', '--series-2', '--series-3', '--series-4', '--series-5', '--series-6', '--series-7', '--series-8'];
// The colours as they are on the page now, since a picture cannot read the style sheet.
function lookNow(dark: boolean, room: number): Look {
  const probe = document.body.appendChild(document.createElement('i'));
  const read = (token: string) => {
    probe.style.color = `var(${token})`;
    return '#' + (getComputedStyle(probe).color.match(/\d+/g) ?? []).slice(0, 3).map((part) => Number(part).toString(16).padStart(2, '0')).join('');
  };
  const colour = Object.fromEntries(Object.entries(TOKENS).map(([name, token]) => [name, read(token)])) as Look['colour'], series = SERIES.map(read);
  probe.remove();
  return { dark, room, colour, series };
}

// One hidden document draws every diagram: see diagram-page.ts.
let page: Promise<DrawDiagram> | undefined;
const drawing = () => page ??= new Promise<DrawDiagram>((done, fail) => {
  const frame = document.createElement('iframe');
  frame.className = 'diagram-page';
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.src = '/diagram.html';
  frame.onload = () => {
    const draw = (frame.contentWindow as (Window & { drawDiagram?: DrawDiagram }) | null)?.drawDiagram;
    if (draw) return done(draw);
    // Not kept, so the next diagram tries again.
    frame.remove();
    page = undefined;
    fail(new Error('page'));
  };
  document.body.append(frame);
});
const drawn = new Map<string, Promise<Drawn>>();
function pictureOf(code: string, dark: boolean, room: number): Promise<Drawn> {
  const look = lookNow(dark, room), key = JSON.stringify([look, code]), kept = drawn.get(key);
  if (kept) return kept;
  const next = drawing().then((draw) => draw(code, look));
  drawn.set(key, next);
  next.catch(() => drawn.delete(key));
  if (drawn.size > 80) drawn.delete(drawn.keys().next().value!);
  return next;
}

// The error comes from the other document, so it is no Error of this one, and Mermaid's own text is written for its developers.
function reason(cause: unknown, lines: number): string {
  const said = String((cause as { message?: unknown } | undefined)?.message ?? cause), line = /\bline:? (\d+)/i.exec(said)?.[1];
  return line ? `This diagram could not be drawn, because of a mistake on line ${Math.min(Number(line), lines)}.` : said === 'page' ? 'This diagram could not be drawn. Reload the page to try again.' : 'This diagram could not be drawn.';
}

// A Mermaid diagram or chart, shown as a picture, so nothing an agent puts in it can act on the page. Its source is one press away, and
// stands in its place when it cannot be drawn.
export function Diagram({ code }: { code: string }) {
  const dark = useDark(), box = useRef<HTMLDivElement>(null), [room, setRoom] = useState(0), [picture, setPicture] = useState<Drawn>(), [error, setError] = useState(''), [source, setSource] = useState(false);
  // In steps, so a window that is being resized does not draw for each pixel. A closed fold has no width, and its diagram waits.
  useEffect(() => {
    if (!box.current) return;
    const seen = new ResizeObserver(([entry]) => { if (entry?.contentRect.width) setRoom(Math.max(240, Math.min(640, Math.floor((entry.contentRect.width - 26) / 20) * 20))); });
    seen.observe(box.current);
    return () => seen.disconnect();
  }, []);
  useEffect(() => {
    if (!room) return;
    let here = true;
    setError('');
    pictureOf(code, dark, room).then((next) => { if (here) setPicture(next); }, (cause: unknown) => { if (here) setError(reason(cause, code.trimEnd().split('\n').length)); });
    return () => { here = false; };
  }, [code, dark, room]);
  const turn = (
    <Named name={source ? 'Show the diagram' : 'Show the source'}>
      {(name) => <button type="button" className="icon-button small" onClick={() => setSource(!source)} {...name}>{source ? <Workflow size={13} aria-hidden="true" /> : <CodeXml size={13} aria-hidden="true" />}</button>}
    </Named>
  );
  return (
    <div ref={box} className="md-diagram" aria-busy={(!picture && !error) || undefined}>
      <Code lang="mermaid" text={code} tools={!error && turn} copy="Copy the source" picture={!error && !source && (
        <Scroller key="picture" className="md-picture" label="Diagram">
          {picture ? <img src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(picture.svg)} alt={picture.label} width={picture.width} height={picture.height} style={{ minWidth: Math.round(picture.width * 0.8) }} /> : <span className="muted">Drawing the diagram</span>}
        </Scroller>
      )} />
      {error && <p className="muted">{error}</p>}
    </div>
  );
}
