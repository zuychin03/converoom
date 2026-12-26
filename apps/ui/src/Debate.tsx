import type { ReactNode } from 'react';
import { Chev, SeatCode, State } from './components.js';
import type { DebateView } from './conduct.js';
import { fmtWhen } from './model.js';
import { Markdown } from './Markdown.js';
import { Hint } from './Tip.js';

// A label before an agent's text: in its first line, or above a list, a table or a heading.
const led = (label: string, text: string) => `**${label}${/^\s*([-*+>#|`]|\d+[.)]\s)/.test(text) ? '**\n\n' : ':** '}${text}`;

// A debate room's result, on the owner's page and a participant's alike: advice, labelled so, with each agent's own position and its
// check of how the summary describes it. `actions` are the owner's, and `returning` shows the box in `children` in their place. `note` says what the reader must know of the result as a whole.
export function DebateResult({ view, tag, actions, returning = false, note = '', children }: { view: DebateView; tag?: (seatId: string) => string; actions?: ReactNode;
  returning?: boolean; note?: string; children?: ReactNode }) {
  const lead = view.rows.find((row) => row.lead);
  return (
    <section className={`card debate${returning ? ' returning' : ''}`} aria-label="Result">
      <div className="card-head">
        <h2 className="card-title">Result</h2>
        <Hint className="tag advisory" about="The agents' advice for you to weigh. Nothing was planned, approved or built.">Advisory</Hint>
        <span className="card-end"><span>{fmtWhen(view.at)}</span></span>
      </div>
      {note && <p className="card-text">{note}</p>}
      <div className="summary">
        <div className="entry-head">
          {view.leadId && <SeatCode id={view.leadId} />}<span className="entry-author">{lead?.name ?? 'Lead'}</span><span className="tag">Lead</span>
          {view.round > 0 && <span className="entry-meta">After follow-up {view.round}</span>}
          {view.revised && <span className="entry-meta">Revised after corrections</span>}
        </div>
        <Markdown text={view.text} />
      </div>
      {view.rows.length > 0 && (
        <div className="positions">
          <h3 className="section-label">Positions</h3>
          <ol className="rows">
            {view.rows.map((row) => (
              <li key={row.seatId}>
                <details className="row position" open={!!row.mark.note}>
                  <summary>
                    <SeatCode id={row.seatId} />
                    <span className="pos-head">
                      <span><span className="who">{row.name}</span>{tag?.(row.seatId) && <span className="tag">{tag(row.seatId)}</span>}</span>
                      <span className="pos-rec">{row.recommendation || (row.via === 'message' ? 'Gave its view as a message' : 'Gave no position')}</span>
                    </span>
                    <span className="row-cell"><State kind={row.mark.kind}>{row.mark.label}</State></span>
                    <Chev />
                  </summary>
                  <div className="row-body">
                    {row.mark.note && <Markdown className="pos-note" text={led('Its correction', row.mark.note)} />}
                    {row.reasons && <Markdown text={row.reasons} />}
                    {row.checked && <Markdown text={led('Checked', row.checked)} />}
                    {row.assumed && <Markdown text={led('Assumed', row.assumed)} />}
                  </div>
                </details>
              </li>
            ))}
          </ol>
        </div>
      )}
      {actions && <div className="card-actions first">{actions}</div>}
      {children}
    </section>
  );
}
