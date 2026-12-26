import type { ReactNode } from 'react';
import { CopyButton, Scroller } from './components.js';

const diffTone = (line: string) => (/^\+(?!\+\+)/.test(line) ? 'plus' : /^-(?!--)/.test(line) ? 'minus' : line.startsWith('@@') ? 'muted' : undefined);
// A long line wraps and its rest is set in, so all of it can be read. What is drawn with characters keeps its lines and scrolls, and on a narrow page all code does.
const DRAWN = /[\u2500-\u259f]|\+-{2,}|-{2,}\+/;
// `picture` stands in the place of the code, so the buttons beside it stay the same buttons and keep the focus.
export function Code({ lang, text, tools, copy = 'Copy', picture }: { lang: string; text: string; tools?: ReactNode; copy?: string; picture?: ReactNode }) {
  return (
    <div className={`md-code${!picture && DRAWN.test(text) ? ' drawn' : ''}`}>
      {picture || <Scroller key="code" as="pre" label="Code">
        <code>{text.split('\n').map((line, i) => <span key={i} className={`line ${lang === 'diff' || lang === 'patch' ? diffTone(line) ?? '' : ''}`.trim()}>{line + '\n'}</span>)}</code>
      </Scroller>}
      <div className="md-tools">{lang && !tools && <span className="md-lang">{lang}</span>}{tools}<CopyButton name={copy} text={text} /></div>
    </div>
  );
}
