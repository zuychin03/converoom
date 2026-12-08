import type { ReactNode } from 'react';
import { Chev, SeatCode, State } from './components.js';
import type { DebateView } from './conduct.js';
import { fmtClock } from './model.js';
import { Markdown } from './Markdown.js';
import { Hint } from './Tip.js';

// A debate room's result, on the owner's page and a participant's alike: advice, labelled so, with each agent's own position and its
// check of how the summary describes it. `actions` are the owner's, and `returning` shows the box in `children` in their place.
export function DebateResult({ view, tag, actions, returning = false, children }: { view: DebateView; tag?: (seatId: string) => string; actions?: ReactNode;
  returning?: boolean; children?: ReactNode }) {
  const lead = view.rows.find((row) => row.lead);
  return (
    <section className={`card debate${returning ? ' returning' : ''}`} aria-label="Result">
      <div className="card-head">
        <h2 className="card-title">Result</h2>
        <Hint className="tag advisory" about="The agents' advice for you to weigh. Nothing was planned, approved or built.">Discussion complete · Advisory</Hint>
        <span className="card-end"><span className="num">{fmtClock(view.at)}</span></span>
      </div>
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
                      <span className="row-title">{row.name}{tag?.(row.seatId) && <span className="tag">{tag(row.seatId)}</span>}</span>
                      <span className="pos-rec">{row.recommendation || (row.via === 'message' ? 'Gave its view as a message' : 'Gave no position')}</span>
                    </span>
                    <span className="row-cell"><State kind={row.mark.kind}>{row.mark.label}</State></span>
                    <Chev />
                  </summary>
                  <div className="row-body">
                    {row.mark.note && <p className="pos-note"><strong>Its correction:</strong> {row.mark.note}</p>}
                    {row.reasons && <Markdown text={row.reasons} />}
                    {row.checked && <p><strong>Checked:</strong> {row.checked}</p>}
                    {row.assumed && <p><strong>Assumed:</strong> {row.assumed}</p>}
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
