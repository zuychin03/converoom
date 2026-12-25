import { useMemo, type ReactNode } from 'react';
import { openExternal } from './components.js';
import { blocks, type Block, type Inline } from './mdparse.js';

function spans(parts: Inline[]): ReactNode[] {
  return parts.map((p, i) => p.t === 'text' ? p.v
    : p.t === 'code' ? <code key={i}>{p.v}</code>
      : p.t === 'strong' ? <strong key={i}>{spans(p.c)}</strong>
        : p.t === 'em' ? <em key={i}>{spans(p.c)}</em>
          : <a key={i} href={p.href} target="_blank" rel="noopener noreferrer" onClick={openExternal}>{p.v}</a>);
}
// The page's own headings go down to the card titles, so an agent's headings sit below them.
function block(b: Block, i: number): ReactNode {
  if (b.t === 'p') return <p key={i}>{spans(b.c)}</p>;
  if (b.t === 'h') return b.level === 1 ? <h3 key={i} className="md-h">{spans(b.c)}</h3> : b.level === 2 ? <h4 key={i} className="md-h">{spans(b.c)}</h4>
    : <h5 key={i} className="md-h">{spans(b.c)}</h5>;
  if (b.t === 'ul') return <ul key={i}>{b.items.map((item, k) => <li key={k}>{spans(item)}</li>)}</ul>;
  if (b.t === 'ol') return <ol key={i} start={b.start}>{b.items.map((item, k) => <li key={k}>{spans(item)}</li>)}</ol>;
  if (b.t === 'code') return <pre key={i}><code>{b.v}</code></pre>;
  if (b.t === 'quote') return <blockquote key={i}>{spans(b.c)}</blockquote>;
  return <hr key={i} />;
}
// What an agent wrote, formatted. The text is never read as HTML.
export function Markdown({ text, className = '' }: { text: string; className?: string }) {
  const parsed = useMemo(() => blocks(text), [text]);
  return <div className={('md ' + className).trim()}>{parsed.map(block)}</div>;
}
