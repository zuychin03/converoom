import { useId, useLayoutEffect, useState } from 'react';
import { isRecord, string } from './api.js';
import { Chev, NotLoaded, TimeLeft, failure, unsaid, useAway, type Run } from './components.js';
import type { ContextView } from './conduct.js';
import { press } from './focus.js';
import { useKept } from './kept.js';
import { TipBox, tipProps } from './Tip.js';

// An agent asks to bring an excerpt of one of its conversations into a room. Nothing reaches the room until its owner
// approves, so the card shows who asks, the title, the summary, the size, the redacted excerpt on request, and who can read it
// afterwards. `level` 3 is a card in Settings, below the agent it belongs to.
export function ContextCard({ view, run, read, fail, tell, level = 2 }: { view: ContextView; run: Run; read: Run; fail: (cause: unknown) => void;
  tell?: (text: string) => void; level?: 2 | 3 }) {
  const [busy, setBusy] = useKept('context:' + view.id, ''), [excerpt, setExcerpt] = useState<string>(), [error, setError] = useState(''), [away] = useAway(), tip = useId();
  const Heading = level === 3 ? 'h3' : 'h2';
  // Once the bar says why, the reason is not said here as well, nor does it come back when Converoom answers.
  useLayoutEffect(() => { if (away) setError((text) => unsaid(text, away)); }, [away, error]);
  const decide = (approve: boolean) => {
    setBusy(approve ? 'approve' : 'decline');
    run(view.command, { requestId: view.id, approve }).then(() => tell?.(approve ? 'Context approved' : 'Context declined'), fail).finally(() => setBusy(''));
  };
  const load = () => read('session_context_request_get', { requestId: view.id }).then((result) => { setExcerpt(string(isRecord(result) ? result : {}, 'excerpt')); setError(''); },
    (cause: unknown) => setError('The excerpt did not load. ' + failure(cause)));
  return (
    <section className="card needs" aria-label="Context import waiting for you">
      <div className="card-head">
        <Heading className="card-title" tabIndex={-1}>{view.title}</Heading>
        <span className="card-end"><span>Expires in <TimeLeft until={view.until} /></span></span>
      </div>
      <div className="ask-what"><strong>{view.name}</strong><p>{view.summary}</p><p className="muted">{view.from}</p></div>
      <details className="fold" onToggle={(event) => { if (event.currentTarget.open && excerpt === undefined) void load(); }}>
        <summary><Chev /><span className="section-label">What will be shared</span></summary>
        {error ? <NotLoaded again={load}>{error}</NotLoaded> : <pre tabIndex={0} aria-label={'Excerpt of ' + view.name}>{excerpt ?? 'Loading…'}</pre>}
      </details>
      <div className="card-actions">
        <p className="start">{view.reach}</p>
        <button type="button" className="button" aria-busy={busy === 'decline' || undefined} {...press(!!busy, () => decide(false))} {...tipProps(tip, { up: true })}>Decline</button>
        <TipBox id={tip}>Nothing from this request reaches the room, and its excerpt is deleted from this computer.</TipBox>
        <button type="button" className="button primary" aria-busy={busy === 'approve' || undefined} {...press(!!busy, () => decide(true))}>Approve</button>
      </div>
    </section>
  );
}
