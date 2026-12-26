import { useEffect, useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { Plus } from 'lucide-react';
import { isRecord, string, type RecordData, type Snapshot } from './api.js';
import { PRODUCTS, grantAction } from './actions.js';
import { BudgetFields, Chev, CopyButton, Path, State, Status, TimeLeft, budgetFits, failure, openExternal, useConfirm, useNow, useTold, useWide, type Run } from './components.js';
import { ContextCard } from './ContextCard.js';
import { connectionViews, consentView, contextView, disconnectQuestion, type ConnectionView, type ProposalView } from './conduct.js';
import { press, useInPlace } from './focus.js';
import { StandingConsent } from './Guest.js';
import { useKept } from './kept.js';
import { Hint, TipBox, tipProps } from './Tip.js';

// P5: this computer's connections to rooms in other people's Converoom, in Settings. Connecting, accepting a turn and allowing
// it to run act in place; disconnecting removes credentials, so it asks first.
// `said` is what a screen reader hears once the command is done. `taken` has the answer at once, and `done` comes when the page shows
// what was done, so a form stays until then with its working button.
type Then = { taken?: (result: unknown) => void; done?: (result: unknown) => void };
type Send = (command: string, args: RecordData, said: string, then?: Then) => void;
// One command runs at a time, and only its own button shows that it works.
const keyOf = (command: string, args: RecordData) => [command, args.proposalId ?? args.requestId ?? args.connectionId ?? ''].join(' ');
const sends = (busy: string, send: Send, command: string, args: RecordData, said: string, then?: Then) =>
  ({ 'aria-busy': busy === keyOf(command, args) || undefined, ...press(!!busy, () => send(command, args, said, then)) });

function Proposal({ p, agent, managed, busy, send }: { p: ProposalView; agent: string; managed: boolean; busy: string; send: Send }) {
  const ids = { proposalId: p.id, digest: p.digest };
  return (
    <section className={`card${p.pending ? ' needs' : ''}`} aria-label="Turn request">
      <div className="card-head">
        {!p.pending && <Status kind={p.kind}>{p.label}</Status>}<h3 className="card-title" tabIndex={-1}>Turn request for {agent}</h3>
        {p.pending && p.deadline > 0 && <span className="card-end"><span>Expires in <TimeLeft until={p.deadline} /></span></span>}
      </div>
      <p className="ask-scope words">{p.prompt}</p>
      <p className="ask-why"><span className="muted">From <Hint about={`ID ${p.from}`}>{p.by}</Hint> · {p.budget}</span></p>
      {p.context && (
        <details className="fold">
          <summary><Chev /><span className="section-label">Context from the room</span></summary>
          <pre tabIndex={0} aria-label="Context from the room">{p.context}</pre>
        </details>
      )}
      {p.pending && (
        <div className="card-actions">
          <p className="start">{managed ? 'Once you approve it, the turn still waits for you to allow it.' : `${agent} takes this turn itself, in its own chat.`}</p>
          <button type="button" className="button" {...sends(busy, send, 'remote_turn_decline', ids, 'Turn declined')}>Decline</button>
          {managed && <button type="button" className="button primary" {...sends(busy, send, 'remote_turn_accept', ids, 'Prompt approved. The turn still needs your permission')}>Approve prompt</button>}
        </div>
      )}
    </section>
  );
}
// A room that cannot be reached is no failed command, only a connection that stays disconnected.
const answered = (result: unknown) => {
  if (isRecord(result) && ['disconnected', 'uncertain'].includes(string(result, 'status'))) throw new Error('The connection was not refreshed. The room does not answer. Its computer may be off, or you are no longer in the room.');
};
function Connection({ c, state, busy, wide, send, run, read, ask, setError, tell }: { c: ConnectionView; state: Snapshot; busy: string; wide: boolean; run: Run; read: Run; send: Send;
  ask: ReturnType<typeof useConfirm>['ask']; setError: (error: string) => void; tell: (text: string) => void }) {
  // The numbers of the form that lets Converoom start this agent, while it is open.
  const [budget, setBudget] = useKept<{ turns: string; seconds: string } | undefined>('enable:' + c.id, undefined), enabling = c.canEnable && !!budget;
  const { field: first, opener: enabler } = useInPlace(enabling), saving = busy === keyOf('remote_connection_enable', { connectionId: c.id });
  const enable = () => {
    if (busy || !budget || !budgetFits(budget.turns, budget.seconds)) return;
    send('remote_connection_enable', { connectionId: c.id, maxTurns: Number(budget.turns), maxTurnMs: Number(budget.seconds) * 1000 }, `Converoom starts ${c.agent} for this room`, { done: () => setBudget(undefined) });
  };
  const decide: Run = (...asked) => { setError(''); return run(...asked); };
  // P5: the owner's own standing consent for this room, where Converoom starts his agent for it.
  const record = state.remoteConnections.find((r) => r.id === c.id), consent = record && consentView(record);
  // Beside the name in a wide window and last in a narrow one, so the Tab key reaches them where they stand.
  const acts = (
    <span className="act" role="group" aria-label={c.title ? `${c.agent}, ${c.title}` : c.agent}>
      {c.canEnable && !enabling && <button type="button" ref={enabler} className="button small" onClick={() => setBudget({ turns: '3', seconds: '60' })}>Let Converoom start it</button>}
      {c.canRefresh && <button type="button" className="button small" {...sends(busy, send, 'remote_refresh', { connectionId: c.id }, 'Connected', { done: answered })}>Refresh</button>}
      <button type="button" className="button small" aria-busy={busy === keyOf('remote_connection_disconnect', { connectionId: c.id }) || undefined}
        {...press(!!busy, (event) => ask({ question: disconnectQuestion(c), label: 'Disconnect',
          run: () => send('remote_connection_disconnect', { connectionId: c.id }, `${c.agent} disconnected`) }, event.currentTarget))}>
        Disconnect
      </button>
    </span>
  );
  return (
    <li className="conn">
      <div className="person-head">
        <span className="who">{c.agent}</span><code className="ver">{c.code}</code>
        {c.label === 'Interrupted'
          ? <State kind="warn"><Hint about="The connection stopped part way. Look at any work it left, disconnect it and connect again. Nothing is retried by itself.">Interrupted</Hint></State>
          : <State kind={c.kind}>{c.label}</State>}
      </div>
      {wide && acts}
      <p className="paths">{c.title && <span className="words name">{c.title}</span>}<span><Path>{c.origin}</Path></span><span><span className="words">Room</span> {c.room}</span></p>
      {c.canRefresh && (
        <p className="review-line">
          {c.managed
            ? <><Hint about="Converoom starts your agent for each turn you accept from this room, within this budget. Each turn still waits for you to allow it.">Started by Converoom</Hint><span className="muted">{c.budget}</span></>
            : <Hint about="Your agent takes part from its own chat. Connect it with the command shown here.">Joins from its own chat</Hint>}
        </p>
      )}
      {c.command && (
        <p className="record tight">
          <code><Path>{c.command}</Path></code>
          <CopyButton name="Copy command" text={c.command} setError={setError} />
        </p>
      )}
      {!wide && acts}
      {enabling && budget && (
        <div className="invite consent" role="group" aria-label="Let Converoom start it">
          <BudgetFields {...budget} setTurns={(turns) => setBudget({ ...budget, turns })} setSeconds={(seconds) => setBudget({ ...budget, seconds })} field={first} busy={saving} save={enable} />
          <div className="card-actions">
            <button type="button" className="button" {...press(saving, () => setBudget(undefined))}>Cancel</button>
            <button type="button" className="button primary" aria-busy={saving || undefined} {...press(!!busy || !budgetFits(budget.turns, budget.seconds), enable)}>
              Save
            </button>
          </div>
        </div>
      )}
      {record && consent && <StandingConsent c={record} run={run} />}
      {c.proposals.map((p) => <Proposal key={p.id} p={p} agent={c.agent} managed={c.managed} busy={busy} send={send} />)}
      {c.contexts.map((request) => <ContextCard key={string(request, 'id')} level={3} view={contextView(state, request, c.agent)} run={decide} read={read}
        fail={(cause) => setError(failure(cause))} tell={tell} />)}
      {c.requests.map((request) => {
        const grant = grantAction(request.permission);
        return (
          <section key={request.id} className="card needs" aria-label="Request waiting for you">
            <div className="card-head"><h3 className="card-title" tabIndex={-1}>{request.title}</h3></div>
            {request.why && <p className="ask-why"><span>{request.why}</span></p>}
            <p className={`ask-scope${request.subject === 'Turn' ? ' words' : ''}`}>{request.scope}</p>
            <div className="card-actions">
              <p className="start">If you do not answer in <TimeLeft until={request.until} />, {request.after}</p>
              <button type="button" className="button" {...sends(busy, send, 'permission_deny', { requestId: request.id }, `${request.subject} denied`)}>Deny</button>
              <button type="button" className="button primary" {...sends(busy, send, grant.command, grant.args, `${request.subject} allowed`)}>Allow once</button>
            </div>
          </section>
        );
      })}
    </li>
  );
}

// The address the room's owner copies ends in /shared. The connection needs its origin alone.
const originOf = (address: string) => {
  try {
    const url = new URL(address);
    return url.protocol === 'https:' ? url.origin : address;
  } catch {
    return address;
  }
};

// Only Converoom's answer to Prepare connection holds the approval link, so it stays until it is used, hidden or replaced.
type Prepared = { id: string; url: string; storage: string; note: string };

export function Connections({ state, run, read, setError }: { state: Snapshot; run: Run; read: Run; setError: (error: string) => void }) {
  const now = useNow(5000), views = connectionViews(state, now), confirm = useConfirm(), { tell, element: toldLine } = useTold(), wide = useWide();
  const [busy, setBusy] = useKept('connections', ''), preparing = busy === keyOf('remote_connection_prepare', {});
  const [connecting, setConnecting] = useKept('connecting', false), [origin, setOrigin] = useKept('connect-address', ''), [room, setRoom] = useKept('connect-room', ''), [product, setProduct] = useKept('connect-agent', 'codex');
  const [prepared, setPrepared] = useKept<Prepared | undefined>('connect-link', undefined), fresh = useRef(false);
  const approval = useRef<HTMLAnchorElement>(null), id = useId(), connectTip = useId(), approveTip = useId();
  // Once a connection is prepared its approval comes next, so the link takes the focus the form had. Before useInPlace, which leaves it there.
  useLayoutEffect(() => {
    if (connecting || !fresh.current) return;
    fresh.current = false;
    if (document.activeElement === document.body) approval.current?.focus();
  }, [connecting, prepared]);
  const { field: first, opener: connector } = useInPlace(connecting);
  // The link serves one approval, so it leaves once that was given or the connection was removed.
  const made = state.remoteConnections.find((c) => c.id === prepared?.id), approve = made && made.status !== 'authorizing' ? undefined : prepared, whose = views.find((c) => c.id === approve?.id);
  useEffect(() => { if (prepared && !approve) setPrepared(undefined); }, [prepared, approve]);
  // Several connections can be listed, so what was not done says to which.
  const named = (connection: unknown, text: string) => {
    const c = views.find((v) => v.id === connection);
    return c ? text.replace(/^The connection /, `The ${c.agent} ${c.code} connection `).replace(/^The agent /, `${c.agent} ${c.code} `) : text;
  };
  const send: Send = (command, args, said, then) => {
    setBusy(keyOf(command, args));
    setError('');
    run(command, args, (result) => {
      then?.taken?.(result);
      // The approval link leaves with its connection.
      if (command === 'remote_connection_disconnect') setPrepared((now) => (now?.id === args.connectionId ? undefined : now));
    }).then((result) => {
      then?.done?.(result);
      tell(said);
    }).catch((cause: unknown) => setError(named(args.connectionId, failure(cause)))).finally(() => setBusy(''));
  };
  const close = () => {
    setOrigin('');
    setRoom('');
    setProduct('codex');
    setConnecting(false);
  };
  const prepare = () => {
    if (busy || !origin.trim() || !room.trim()) return;
    send('remote_connection_prepare', { origin: originOf(origin.trim()), remoteRoomId: room.trim(), product }, 'Connection prepared', {
      taken: (result) => {
        if (!isRecord(result)) return;
        fresh.current = true;
        setPrepared({ id: string(result, 'connectionId'), url: string(result, 'authorizationUrl'), storage: string(result, 'storage'), note: string(result, 'callbackNote') });
      },
      done: close,
    });
  };
  const enter = (event: KeyboardEvent) => { if (event.key === 'Enter') prepare(); };
  return (
    <section aria-label="Connections">
      <div className="set-head">
        <h2 className="section-label">Connections</h2>
        {!connecting && (
          <>
            <button type="button" ref={connector} className="button small" onClick={() => setConnecting(true)} {...tipProps(connectTip, { up: true })}>
              <Plus size={12} aria-hidden="true" />Connect
            </button>
            <TipBox id={connectTip}>Join the room in its owner's Converoom first, with the invitation you were given. Then connect an agent here and approve the connection in that browser.</TipBox>
          </>
        )}
        {toldLine}
      </div>
      {connecting && (
        <div className="invite" role="group" aria-label="Connect to a room">
          <div className="field wide">
            <label className="field-label" htmlFor={id}>Address</label>
            <input id={id} ref={first} className="code-input" placeholder="https://" autoComplete="off" spellCheck={false} value={origin} readOnly={preparing}
              onChange={(event) => setOrigin(event.target.value)} onKeyDown={enter} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={id + '-room'}>Room ID</label>
            <input id={id + '-room'} className="code-input" autoComplete="off" spellCheck={false} value={room} readOnly={preparing}
              onChange={(event) => setRoom(event.target.value)} onKeyDown={enter} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={id + '-agent'}>Agent</label>
            <select id={id + '-agent'} value={product} disabled={preparing} onChange={(event) => setProduct(event.target.value)}>
              {PRODUCTS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </div>
          <div className="card-actions">
            <button type="button" className="button" {...press(preparing, close)}>Cancel</button>
            <button type="button" className="button primary" aria-busy={preparing || undefined} {...press(!!busy || !origin.trim() || !room.trim(), prepare)}>Prepare connection</button>
          </div>
        </div>
      )}
      {approve && (
        <p className="record">
          <a ref={approval} className="button primary" href={approve.url} target="_blank" rel="noreferrer" onClick={openExternal} {...tipProps(approveTip, { up: true })}>Approve room connection</a>
          <TipBox id={approveTip}>
            Opens the room owner's Converoom, where you allow this connection.{approve.storage ? ` Its credentials are kept in ${approve.storage} on this computer.` : ''}
          </TipBox>
          {whose && <span className="muted">For {whose.agent} <code className="ver">{whose.code}</code></span>}
          <button type="button" className="button small" onClick={() => setPrepared(undefined)}>Hide</button>
        </p>
      )}
      {approve?.note && <p className="quiet-line" role="status">{approve.note}</p>}
      <ul className="rows">
        {views.length === 0 && (
          <li className="set-row">
            <span className="set-name muted">
              <Hint up about="Connect one of your agents to a room in another person's Converoom, where it takes part in the discussion.">No one connected</Hint>
            </span>
            <span />
          </li>
        )}
        {views.map((c) => <Connection key={c.id} c={c} state={state} busy={busy} wide={wide} send={send} run={run} read={read} ask={confirm.ask} setError={setError} tell={tell} />)}
      </ul>
      {confirm.element}
    </section>
  );
}
