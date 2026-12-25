import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, Plus } from 'lucide-react';
import { isRecord, string, type RecordData, type Snapshot } from './api.js';
import { PRODUCTS, grantAction } from './actions.js';
import { Chev, ErrorNotice, State, Status, TimeLeft, openExternal, useConfirm, useNow, useTold, type Run } from './components.js';
import { ContextCard } from './ContextCard.js';
import { connectionViews, consentView, contextView, disconnectQuestion, type ConnectionView, type ProposalView } from './conduct.js';
import { press, useInPlace } from './focus.js';
import { StandingConsent } from './Guest.js';
import { Hint, Named, TipBox, tipProps } from './Tip.js';

// P5: this computer's connections to rooms in other people's Converoom, in Settings. Connecting, accepting a turn and allowing
// it to run act in place; disconnecting removes credentials, so it asks first.
const failure = (cause: unknown) => (cause instanceof Error ? cause.message : 'That did not work. Try again.');
// `said` is what a screen reader hears once the command is done.
type Send = (command: string, args: RecordData, said: string, then?: (result: unknown) => void) => void;

function Proposal({ p, busy, send }: { p: ProposalView; busy: boolean; send: Send }) {
  const tip = useId(), ids = { proposalId: p.id, digest: p.digest };
  return (
    <section className={`card${p.pending ? ' needs' : ''}`} aria-label="Turn request">
      <div className="card-head">
        <Status kind={p.kind}>{p.label}</Status><h3 className="card-title">Turn request</h3>
        {p.pending && <span className="card-end">Expires in <TimeLeft until={p.deadline} /></span>}
      </div>
      <p className="ask-scope">{p.prompt}</p>
      <p className="ask-why"><span className="muted">From owner {p.from} · {p.budget}</span></p>
      {p.context && (
        <details className="fold">
          <summary><Chev /><span className="section-label">Public context</span></summary>
          <pre tabIndex={0} aria-label="Public context">{p.context}</pre>
        </details>
      )}
      {p.pending && (
        <div className="card-actions">
          <button type="button" className="button" {...press(busy, () => send('remote_turn_decline', ids, 'Turn declined'))}>Decline</button>
          <button type="button" className="button primary" {...press(busy, () => send('remote_turn_accept', ids, 'Turn accepted'))} {...tipProps(tip, { up: true })}>Accept</button>
          <TipBox id={tip}>Accepting takes this exact prompt and budget. The turn runs only once you allow it, in the request that then appears here.</TipBox>
        </div>
      )}
    </section>
  );
}
function Connection({ c, state, busy, send, run, read, ask, fail, tell }: { c: ConnectionView; state: Snapshot; busy: boolean; run: Run; read: Run; send: Send;
  ask: ReturnType<typeof useConfirm>['ask']; fail: (cause: unknown) => void; tell: (text: string) => void }) {
  const [enabling, setEnabling] = useState(false), [turns, setTurns] = useState('3'), [each, setEach] = useState('60'), [copied, setCopied] = useState(false);
  const { field: first, opener: enabler } = useInPlace(enabling), id = useId();
  // P5: the owner's own standing consent for this room, where Converoom starts his agent for it.
  const record = state.remoteConnections.find((r) => r.id === c.id), consent = record && consentView(record);
  const bounded = (text: string, max: number) => Number.isInteger(Number(text)) && Number(text) >= 1 && Number(text) <= max;
  return (
    <li className="conn">
      <div className="person-head">
        <span className="who">{c.agent}</span><code className="ver">{c.code}</code>
        {c.label === 'Uncertain'
          ? <State kind="warn"><Hint about="The connection stopped part way. Look at any work it left, disconnect it and connect again. Nothing is retried by itself.">Uncertain</Hint></State>
          : <State kind={c.kind}>{c.label}</State>}
        <span className="act" role="group" aria-label={c.title ? `${c.agent}, ${c.title}` : c.agent}>
          {c.canEnable && !enabling && <button type="button" ref={enabler} className="button small" {...press(busy, () => setEnabling(true))}>Enable managed turns</button>}
          {c.canRefresh && <button type="button" className="button small" {...press(busy, () => send('remote_refresh', { connectionId: c.id }, 'Connection refreshed'))}>Refresh</button>}
          <button type="button" className="button small"
            {...press(busy, (event) => ask({ question: disconnectQuestion(c), label: 'Disconnect',
              run: () => send('remote_connection_disconnect', { connectionId: c.id }, `${c.agent} disconnected`) }, event.currentTarget))}>
            Disconnect
          </button>
        </span>
      </div>
      <p className="paths">{c.title && <span>{c.title}</span>}<span>{c.origin}</span><span>Room {c.room}</span></p>
      {c.canRefresh && (
        <p className="review-line">
          {c.managed
            ? <><Hint about="Converoom starts your agent for each turn you accept from this room, within this budget. Each turn still waits for you to allow it.">Started by Converoom</Hint><span className="muted">{c.budget}</span></>
            : <Hint about="Your agent takes part from its own chat. Connect it with the command shown here.">Joins from its own chat</Hint>}
        </p>
      )}
      {c.command && (
        <p className="record tight">
          <code>{c.command}</code>
          <Named name="Copy command">
            {(label) => (
              <button type="button" className="icon-button small" {...label}
                onClick={() => void navigator.clipboard.writeText(c.command).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, fail)}>
                {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              </button>
            )}
          </Named>
          <span className="sr-only" role="status">{copied ? 'Copied' : ''}</span>
        </p>
      )}
      {enabling && (
        <div className="invite" role="group" aria-label="Enable managed turns">
          <div className="field">
            <Hint className="field-label" id={id + '-l'} about="How many turns from this room your agent may take in all.">Turns</Hint>
            <input ref={first} type="number" inputMode="numeric" min={1} max={60} value={turns} aria-labelledby={id + '-l'} onChange={(event) => setTurns(event.target.value)} />
          </div>
          <div className="field">
            <Hint className="field-label" id={id + '-s'} about="The longest one of those turns may run.">Seconds a turn</Hint>
            <input type="number" inputMode="numeric" min={1} max={600} value={each} aria-labelledby={id + '-s'} onChange={(event) => setEach(event.target.value)} />
          </div>
          <div className="card-actions">
            <button type="button" className="button" {...press(busy, () => setEnabling(false))}>Cancel</button>
            <button type="button" className="button primary" {...press(busy || !bounded(turns, 60) || !bounded(each, 600),
              () => send('remote_connection_enable', { connectionId: c.id, maxTurns: Number(turns), maxTurnMs: Number(each) * 1000 }, 'Managed turns enabled', () => setEnabling(false)))}>
              Enable
            </button>
          </div>
        </div>
      )}
      {record && consent && <StandingConsent c={record} run={run} />}
      {c.proposals.map((p) => <Proposal key={p.id} p={p} busy={busy} send={send} />)}
      {c.contexts.map((request) => <ContextCard key={string(request, 'id')} level={3} view={contextView(state, request, c.agent)} run={run} read={read} fail={fail} tell={tell} />)}
      {c.requests.map((request) => {
        const grant = grantAction(request.permission);
        return (
          <section key={request.id} className="card needs" aria-label="Request waiting for you">
            <div className="card-head"><Status kind="needs">Needs you</Status><h3 className="card-title">{request.title}</h3></div>
            <p className="ask-scope">{request.scope}</p>
            {request.why && <p className="ask-why"><span>{request.why}</span></p>}
            <div className="card-actions">
              <p className="start">If you do not answer in <TimeLeft until={request.until} />, {request.after}</p>
              <button type="button" className="button" {...press(busy, () => send('permission_deny', { requestId: request.id }, `${request.subject} denied`))}>Deny</button>
              <button type="button" className="button primary" {...press(busy, () => send(grant.command, grant.args, `${request.subject} allowed`))}>Allow once</button>
            </div>
          </section>
        );
      })}
    </li>
  );
}

export function Connections({ state, run, read }: { state: Snapshot; run: Run; read: Run }) {
  const now = useNow(5000), views = connectionViews(state, now), confirm = useConfirm(), { tell, element: toldLine } = useTold();
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [connecting, setConnecting] = useState(false), [origin, setOrigin] = useState(''), [room, setRoom] = useState(''), [product, setProduct] = useState('codex');
  const [missing, setMissing] = useState(false), [prepared, setPrepared] = useState<{ url: string; storage: string; note: string }>();
  const approval = useRef<HTMLAnchorElement>(null), id = useId(), connectTip = useId(), approveTip = useId();
  // Once a connection is prepared its approval comes next, so the link takes the focus the form had. Before useInPlace, which leaves it there.
  useLayoutEffect(() => { if (prepared && document.activeElement === document.body) approval.current?.focus(); }, [prepared]);
  const { field: first, opener: connector } = useInPlace(connecting);
  const fail = (cause: unknown) => setError(failure(cause));
  const send: Send = (command, args, said, then) => {
    setBusy(true);
    setError('');
    run(command, args).then((result) => {
      then?.(result);
      tell(said);
    }, fail).finally(() => setBusy(false));
  };
  const prepare = () => {
    if (!origin.trim() || !room.trim()) return setMissing(true);
    send('remote_connection_prepare', { origin: origin.trim(), remoteRoomId: room.trim(), product }, 'Connection prepared', (result) => {
      if (!isRecord(result)) return;
      setPrepared({ url: string(result, 'authorizationUrl'), storage: string(result, 'storage'), note: string(result, 'callbackNote') });
      setConnecting(false);
    });
  };
  return (
    <section aria-label="Connections">
      <div className="set-head">
        <h2 className="section-label">Connections</h2>
        {!connecting && (
          <>
            <button type="button" ref={connector} className="button small" onClick={() => { setConnecting(true); setPrepared(undefined); }} {...tipProps(connectTip, { up: true })}>
              <Plus size={12} aria-hidden="true" />Connect
            </button>
            <TipBox id={connectTip}>Join the room in its owner's Converoom first, with the invitation you were given. Then connect an agent here and approve the connection in that browser.</TipBox>
          </>
        )}
        {toldLine}
      </div>
      {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
      {connecting && (
        <div className="invite" role="group" aria-label="Connect to a room">
          <div className="field wide">
            <label className="field-label" htmlFor={id}>Private HTTPS origin</label>
            <input id={id} ref={first} className="code-input" placeholder="https://" autoComplete="off" spellCheck={false} value={origin}
              aria-invalid={(missing && !origin.trim()) || undefined} onChange={(event) => setOrigin(event.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={id + '-room'}>Shared room ID</label>
            <input id={id + '-room'} className="code-input" autoComplete="off" spellCheck={false} value={room}
              aria-invalid={(missing && !room.trim()) || undefined} onChange={(event) => setRoom(event.target.value)} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={id + '-agent'}>Agent</label>
            <select id={id + '-agent'} value={product} onChange={(event) => setProduct(event.target.value)}>
              {PRODUCTS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </div>
          {missing && (!origin.trim() || !room.trim()) && <p className="field-error wide" role="alert"><State kind="fail">Enter the origin and the room ID</State></p>}
          <div className="card-actions">
            <button type="button" className="button" {...press(busy, () => { setConnecting(false); setMissing(false); })}>Cancel</button>
            <button type="button" className="button primary" aria-busy={busy || undefined} {...press(busy, prepare)}>Prepare connection</button>
          </div>
        </div>
      )}
      {prepared && (
        <p className="record">
          <a ref={approval} className="button primary" href={prepared.url} target="_blank" rel="noreferrer" onClick={openExternal} {...tipProps(approveTip, { up: true })}>Approve room connection</a>
          <TipBox id={approveTip}>
            Opens the room owner's Converoom, where you allow this connection.{prepared.storage ? ` Its credentials are kept in ${prepared.storage} on this computer.` : ''}
          </TipBox>
          <button type="button" className="button small" onClick={() => setPrepared(undefined)}>Hide</button>
        </p>
      )}
      {prepared?.note && <p className="quiet-line" role="status">{prepared.note}</p>}
      <ul className="rows">
        {views.length === 0 && (
          <li className="set-row">
            <span className="set-name muted">
              <Hint up about="Connect one of your agents to a room in another person's Converoom, where it takes part in the discussion.">No one connected</Hint>
            </span>
            <span />
          </li>
        )}
        {views.map((c) => <Connection key={c.id} c={c} state={state} busy={busy} send={send} run={run} read={read} ask={confirm.ask} fail={fail} tell={tell} />)}
      </ul>
      {confirm.element}
    </section>
  );
}
