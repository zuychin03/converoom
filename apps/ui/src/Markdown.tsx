import { Fragment, Suspense, lazy, memo, useId, useMemo, type ReactNode } from 'react';
import { AlertTriangle, Info, Lightbulb, OctagonAlert, Square, SquareCheck } from 'lucide-react';
import { goalAfter } from '../../../packages/shared/src/title.js';
import { string, type RecordData } from './api.js';
import { Code } from './Code.js';
import { Chev, Scroller, openExternal } from './components.js';
import { Diagram } from './Diagram.js';
import { firstLine, plain, read, type AlertKind, type Block, type Inline } from './mdparse.js';
import { TipBox, tipProps } from './Tip.js';

// The formula library is loaded with the first formula. A page that is older than the files on the server shows the source.
const Formula = lazy(() => import('./Formula.js').catch(() => ({ default: ({ tex }: { tex: string; wide: boolean }) => <code>{tex}</code> })));
const formula = (tex: string, wide: boolean, key: number) => <Suspense key={key} fallback={<code>{tex}</code>}><Formula tex={tex} wide={wide} /></Suspense>;
const ALERTS: Record<AlertKind, [string, ReactNode]> = {
  note: ['Note', <Info size={14} aria-hidden="true" />], tip: ['Tip', <Lightbulb size={14} aria-hidden="true" />], important: ['Important', <Info size={14} aria-hidden="true" />],
  warning: ['Warning', <AlertTriangle size={14} aria-hidden="true" />], caution: ['Caution', <OctagonAlert size={14} aria-hidden="true" />],
};
// The start of each note, for the tooltip on its mark.
type Notes = string[];

function NoteMark({ n, about }: { n: number; about: string }) {
  const tip = useId();
  return <><sup><button type="button" className="tip md-ref" aria-label={`Note ${n}`} {...tipProps(tip, { up: true })}>{n}</button></sup><TipBox id={tip}>{about}</TipBox></>;
}
function spans(parts: Inline[], notes: Notes): ReactNode[] {
  return parts.map((p, i) => {
    if (p.t === 'text') return p.v;
    if (p.t === 'code') return <code key={i} className={p.v.length <= 20 ? 'whole' : undefined}>{p.v}</code>;
    if (p.t === 'math') return formula(p.v, p.wide, i);
    if (p.t === 'br') return <br key={i} />;
    if (p.t === 'link') return <a key={i} href={p.href} target="_blank" rel="noopener noreferrer" onClick={openExternal}>{spans(p.c, notes)}</a>;
    if (p.t === 'image') return <img key={i} src={p.src} alt={p.alt} />;
    if (p.t === 'note') return <NoteMark key={i} n={p.n} about={notes[p.n - 1] ?? ''} />;
    const Tag = p.t;
    return <Tag key={i}>{spans(p.c, notes)}</Tag>;
  });
}
// The page's own headings go down to the card titles, so an agent's headings sit below them.
function block(b: Block, key: number, notes: Notes): ReactNode {
  if (b.t === 'p') return <p key={key}>{spans(b.c, notes)}</p>;
  if (b.t === 'h') {
    const Tag = (['h3', 'h4', 'h5', 'h6'] as const)[Math.min(b.level, 4) - 1]!;
    return <Tag key={key} className="md-h">{spans(b.c, notes)}</Tag>;
  }
  if (b.t === 'ul' || b.t === 'ol') {
    const items = b.items.map((item, i) => (
      <li key={i} className={item.done === undefined ? undefined : 'task'}>
        {item.done !== undefined && <span className="task-box">{item.done ? <SquareCheck size={14} aria-hidden="true" /> : <Square size={14} aria-hidden="true" />}<span className="sr-only">{item.done ? 'Done: ' : 'To do: '}</span></span>}
        {item.done === undefined ? inside(item.c, b.loose, notes) : <div>{inside(item.c, b.loose, notes)}</div>}
      </li>
    ));
    const spaced = b.loose ? 'loose' : undefined;
    return b.t === 'ul' ? <ul key={key} className={spaced}>{items}</ul> : <ol key={key} className={spaced} start={b.start}>{items}</ol>;
  }
  if (b.t === 'code') return b.lang === 'mermaid' || b.lang === 'mmd' ? <Diagram key={key} code={b.v} /> : <Code key={key} lang={b.lang} text={b.v} />;
  if (b.t === 'math') return <Scroller key={key} className="md-math" label="Formula">{formula(b.v, true, 0)}</Scroller>;
  if (b.t === 'quote') return <blockquote key={key}>{b.c.map((c, i) => block(c, i, notes))}</blockquote>;
  if (b.t === 'alert') return (
    <div key={key} className={`md-alert ${b.kind}`} role="note">
      <p className="md-alert-head">{ALERTS[b.kind][1]}{ALERTS[b.kind][0]}</p>
      {b.c.map((c, i) => block(c, i, notes))}
    </div>
  );
  if (b.t === 'fold') return (
    <details key={key} className="md-fold" open={b.open}>
      <summary><Chev /><span>{b.title.length ? spans(b.title, notes) : 'Details'}</span></summary>
      <div className="md">{b.c.map((c, i) => block(c, i, notes))}</div>
    </details>
  );
  if (b.t === 'table') return (
    <Scroller key={key} className="md-table" label="Table">
      <table>
        <thead><tr>{b.head.map((cell, i) => <th key={i} scope="col" className={b.align[i] ?? undefined}>{spans(cell, notes)}</th>)}</tr></thead>
        <tbody>{b.rows.map((row, r) => <tr key={r}>{row.map((cell, i) => <td key={i} className={b.align[i] ?? undefined}>{spans(cell, notes)}</td>)}{row.length < b.head.length && <td colSpan={b.head.length - row.length} />}</tr>)}</tbody>
      </table>
    </Scroller>
  );
  return <hr key={key} />;
}
// The text of a list without blank lines stands in the item itself.
const inside = (list: Block[], loose: boolean, notes: Notes) => list.map((b, i) => (b.t === 'p' && !loose ? <Fragment key={i}>{spans(b.c, notes)}</Fragment> : block(b, i, notes)));

const words = (list: Block[]): string => list.map((b) => ('items' in b ? b.items.map((item) => words(item.c)).join('; ') : b.t === 'p' || b.t === 'h' ? plain(b.c) : 'v' in b ? b.v
  : b.t === 'quote' || b.t === 'alert' || b.t === 'fold' ? words(b.c) : '')).filter(Boolean).join(' ');
// What an agent wrote, formatted. The text is never read as HTML.
export const Markdown = memo(function Markdown({ text, className = '' }: { text: string; className?: string }) {
  const doc = useMemo(() => read(text), [text]), notes = doc.notes.map((note) => words(note).replace(/^([^]{300})[^]+$/, '$1…'));
  return (
    <div className={('md ' + className).trim()}>
      {doc.body.map((b, i) => block(b, i, notes))}
      {doc.notes.length > 0 && <ol className="md-notes" aria-label="Notes">{doc.notes.map((note, i) => <li key={i}>{inside(note, false, notes)}</li>)}</ol>}
    </div>
  );
});
// A shared file: Markdown is drawn, and any other text is shown as it was written.
export const FileText = ({ file }: { file: RecordData }) => (string(file, 'mimeType') === 'text/markdown' ? <Markdown className="file-text" text={string(file, 'content')} />
  : <pre tabIndex={0} aria-label={'Content of ' + string(file, 'name')}>{string(file, 'content')}</pre>);
// What the goal says after the room's title. A long one waits in a fold, so the page starts with what the room has to show.
export function Goal({ title, goal }: { title: string; goal: string }) {
  const rest = goalAfter(title, goal);
  if (!rest) return null;
  const line = !rest.includes('\n'), two = line && rest.length > 80 && rest.length <= 120;
  if (line && rest.length <= 80) return <Markdown className="rp-goal" text={rest} />;
  const fold = (
    <details className={'fold goal' + (two ? ' goal-narrow' : '')}>
      <summary><Chev /><span className="section-label">Goal</span><span className="goal-start">{firstLine(rest.replace(/\s+/g, ' ').slice(0, 400))}</span></summary>
      <div className="fold-body"><Markdown text={goal} /></div>
    </details>
  );
  return two ? <><Markdown className="rp-goal goal-wide" text={rest} />{fold}</> : fold;
}
