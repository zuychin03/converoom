import { useId, useState } from 'react';
import { isRecord, string } from './api.js';
import { Chev, ErrorNotice, Status, TimeLeft, type Run } from './components.js';
import type { ContextView } from './conduct.js';
import { press } from './focus.js';
import { TipBox, tipProps } from './Tip.js';

// An agent asks to bring an excerpt of one of its conversations into a room. Nothing reaches the room until its owner
// approves, so the card shows what the old Approvals view showed: who asks, the title, the summary, the size and digest,
// the redacted excerpt on request, and who can read it afterwards.
export function ContextCard({ view, run, read, fail, tell, level = 2 }: { view: ContextView; run: Run; read: Run; fail: (cause: unknown) => void;
  tell?: (text: string) => void; level?: 2 | 3 }) {
  const [busy, setBusy] = useState(false), [excerpt, setExcerpt] = useState<string>(), [error, setError] = useState(''), tip = useId();
  const Heading = level === 3 ? 'h3' : 'h2';
  const decide = (approve: boolean) => {
    setBusy(true);
    run(view.command, { requestId: view.id, approve }).then(() => tell?.(approve ? 'Context approved' : 'Context declined'), fail).finally(() => setBusy(false));
  };
  const load = () => {
    if (excerpt !== undefined) return;
    setError('');
    read('session_context_request_get', { requestId: view.id }).then((result) => setExcerpt(string(isRecord(result) ? result : {}, 'excerpt')),
      (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The excerpt did not load. Try again.'));
  };
  return (
    <section className="card needs" aria-label="Context import waiting for you">
      <div className="card-head">
        <Status kind="needs">Needs you</Status><Heading className="card-title">{view.title}</Heading>
        <span className="card-end">Expires in <TimeLeft until={view.until} /></span>
      </div>
      <p className="ask-scope">{view.name}</p>
      <p className="ask-why"><span>{view.summary}</span><span className="muted">{view.from}</span></p>
      <details className="fold" onToggle={(event) => { if (event.currentTarget.open) load(); }}>
        <summary><Chev /><span className="section-label">Redacted excerpt</span></summary>
        {error ? <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice> : <pre tabIndex={0} aria-label={'Excerpt of ' + view.name}>{excerpt ?? 'Loading…'}</pre>}
      </details>
      <div className="card-actions">
        <p className="start">{view.reach}</p>
        <button type="button" className="button" {...press(busy, () => decide(false))} {...tipProps(tip, { up: true })}>Decline</button>
        <TipBox id={tip}>Nothing from this request reaches the room, and its excerpt is deleted from this computer.</TipBox>
        <button type="button" className="button primary" {...press(busy, () => decide(true))}>Approve</button>
      </div>
    </section>
  );
}
