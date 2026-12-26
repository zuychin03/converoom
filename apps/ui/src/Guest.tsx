import { useId, useMemo, useState, type ReactNode } from 'react';
import { Clock, Globe } from 'lucide-react';
import { isRecord, objects, string, type RecordData } from './api.js';
import { BudgetFields, Chev, ErrorNotice, Path, SeatCode, SeatCodes, State, Status, TimeLeft, budgetFits, counts, failure, useAllowance, useNews, useOwnError, useTold, type Run } from './components.js';
import { acceptedCount, awayWord, consentArgs, consentView, guestNews, guestState, guestView, notReviewed, partsMeta, planMeta, productLabel, roomGoal, roomTitle } from './conduct.js';
import { DebateResult } from './Debate.js';
import { Goal, Markdown } from './Markdown.js';
import { press } from './focus.js';
import { useKept } from './kept.js';
import type { Kind } from './model.js';
import { fmtWhen, num, seatCodes, shortId } from './model.js';
import { Band, CheckList, Checks, ChecksFact, PartRows, type SeatBook } from './RoomPage.js';
import { Hint, TipBox, tipProps } from './Tip.js';

// P5: a conducted room in someone else's Converoom, as a participant is shown it. Everything here is read only: the plan has no
// decision, the parts no actions and the result no changes, because the room's owner decides and the project stays with them.
// `away` is the word of a connection that is not connected: what follows is then the room as it was last read, so nothing in it reads as live.
export function ConductedRead({ room, mine, wide, away }: { room: RecordData; mine: (seat: RecordData) => boolean; wide: boolean; away?: [Kind, string] }) {
  const view = guestView(room, mine, away), { state: s, plan, parts, result } = view, [checked, setChecked] = useState(false), checkList = useId();
  const seats: SeatBook = { name: (id) => view.names[id] ?? 'An agent', tag: () => '' };
  const waitingPlan = !s.ended && s.stage === 2 && !!plan, working = !s.ended && s.stage >= 3 && s.stage < s.count && !!plan;
  // A room that closed before the changes its owner asked for were made keeps its last result, and its plan and parts are then of the newer plan.
  const ready = s.stage === s.count, done = !!result && (ready || s.ended), earlier = done && !ready;
  const answer = s.type === 'answer';
  const timer = !away && plan ? num(plan, 'autoApproveAt') : undefined, stands = s.kind === 'paused' ? 'Timer paused' : num(plan ?? {}, 'heldAt') !== undefined ? 'Timer held' : '';
  const codes = useMemo(() => seatCodes(objects(isRecord(room.conducted) ? room.conducted : {}, 'seats')), [room.conducted]);
  const planBody = plan && <><Markdown text={string(plan, 'summary')} /><Checks plan={plan} /></>;
  const accepted = acceptedCount(parts), leftOut = parts.filter((p) => p.label === 'Left out').length, bare = notReviewed(parts);
  const folds: [string, string, ReactNode][] = [
    ...(plan && parts.length && !waitingPlan && !working ? [['Parts', partsMeta(parts, ready, answer), <PartRows parts={parts} seats={seats} mode={ready ? 'done' : s.ended ? 'work' : 'plan'} answer={answer} />] as [string, string, ReactNode]] : []),
    ...(plan && !waitingPlan ? [['Plan', planMeta(plan), planBody] as [string, string, ReactNode]] : [])];
  return (
    <SeatCodes.Provider value={codes}>
      <Band team={view.team} s={s} wide={wide} guest />
      {view.skips.length > 0 && <div className="skips">{view.skips.map((text) => <p key={text} className="quiet-line">{text}</p>)}</div>}
      {waitingPlan && (
        <section className="card" aria-label="Plan">
          <div className="card-head">
            <h2 className="card-title">Plan from {seats.name(string(plan, 'createdBySeatId'))}</h2>
            {timer !== undefined && <span className="card-end"><span className="clock"><Clock size={13} aria-hidden="true" /><span>{stands || <>Approves itself in <TimeLeft until={timer} /></>}</span></span></span>}
          </div>
          <Markdown text={string(plan, 'summary')} />
          <div><PartRows parts={parts} seats={seats} mode="plan" answer={answer} /></div>
          <Checks plan={plan} />
        </section>
      )}
      {working && (
        <section aria-label="Parts">
          <div className="block-head"><h2 className="section-label">Parts</h2><span className="fold-meta">{partsMeta(parts, false, answer)}</span></div>
          <PartRows parts={parts} seats={seats} mode="work" answer={answer} />
        </section>
      )}
      {done && result.debate && <DebateResult view={result.debate} tag={(id) => (view.mine.includes(id) ? 'Yours' : '')} note={earlier ? 'This is the last result. The round its owner asked for after it was not finished.' : ''} />}
      {done && !result.debate && (
        <section className={`card${checked ? ' checked' : ''}`} aria-label="Result">
          <div className="card-head"><h2 className="card-title">Result</h2><span className="card-end"><span>{fmtWhen(result.at)}</span></span></div>
          {earlier && <p className="card-text">This is the last result. The changes its owner asked for after it were not made.</p>}
          <dl className="facts">
            {result.branch && (
              <div className="wide">
                <dt><Hint about="A new local branch in the room owner's project. The project itself is not sent to you.">Branch</Hint></dt>
                <dd><code><Path>{result.branch}</Path></code></dd>
              </div>
            )}
            {!earlier && (parts.length > 1 || bare > 0 || leftOut > 0) && <div><dt>Parts</dt><dd>{accepted} {answer ? 'written' : 'accepted'}{bare > 0 && <State kind="warn">{bare} not reviewed</State>}{leftOut > 0 && <State kind="fail">{leftOut} left out</State>}</dd></div>}
            {result.kind === 'build' && <ChecksFact checks={result.checks} tested={result.tested} open={checked} toggle={() => setChecked(!checked)} list={checkList} />}
          </dl>
          <CheckList checks={result.checks} id={checkList} />
          {result.summary.length > 0 && (
            <div className="summary">
              <div className="entry-head">
                {result.leadId && <SeatCode id={result.leadId} />}<span className="entry-author">{seats.name(result.leadId)}</span><span className="tag">Lead</span>
              </div>
              <Markdown text={result.text} />
            </div>
          )}
        </section>
      )}
      {folds.length > 0 && (
        <div className="folds">
          {folds.map(([label, meta, body]) => (
            <details className="fold" key={label}>
              <summary><Chev /><span className="section-label">{label}</span><span className="fold-meta">{counts(meta)}</span></summary>
              <div className="fold-body">{body}</div>
            </details>
          ))}
        </div>
      )}
    </SeatCodes.Provider>
  );
}

// The participant's standing consent for one room, given on his own computer and kept for an agent that Converoom starts here.
// What the room's owner holds for the same agent is shown beside it, read only: he gives that in the room itself.
export function StandingConsent({ c, run }: { c: RecordData; run: Run }) {
  const view = consentView(c), id = useId(), label = `Standing consent for ${productLabel(string(c, 'product'))} ${shortId(string(c, 'id'))}`;
  // What is saved can change from the other place this control is shown, and the fields follow it while nothing is changed here.
  const held = { on: view?.standing ?? false, turns: String(view?.turns ?? 3), seconds: String(view?.seconds ?? 60) };
  const { on: standing, turns, seconds, changed, set } = useAllowance('standing-edit:' + string(c, 'id'), held);
  const [busy, setBusy] = useKept('standing:' + string(c, 'id'), false), [error, setError] = useOwnError(label), [saved, setSaved] = useState('');
  if (!view) return null;
  const edit = (part: Partial<typeof held>) => {
    setSaved('');
    set(part);
  };
  const ready = !busy && changed && budgetFits(turns, seconds);
  const save = () => {
    if (!ready) return;
    const sent = [standing, Number(turns), Number(seconds)].join('|');
    setBusy(true);
    setError('');
    run('remote_consent_update', consentArgs(view.id, standing, Number(turns), Number(seconds)))
      .then(() => setSaved(sent), (cause: unknown) => setError(failure(cause))).finally(() => setBusy(false));
  };
  return (
    <div className="invite consent" role="group" aria-label={label}>
      <label className="check-field wide">
        <input type="checkbox" checked={standing} disabled={busy} onChange={(event) => edit({ ...held, on: event.target.checked })} {...tipProps(id + 'tip')} />
        <span>My agent takes its turns without asking</span>
      </label>
      <TipBox id={id + 'tip'}>
        With this on, the turns the room's owner asks of your agent start by themselves on this computer, inside the turns and the time set here. With it off, each turn waits for you to accept it and allow it to run.
      </TipBox>
      <BudgetFields turns={turns} seconds={seconds} setTurns={(text) => edit({ turns: text })} setSeconds={(text) => edit({ seconds: text })} off={!standing} busy={busy} save={save} />
      <dl className="records wide">
        <div><dt>On this computer</dt><dd>{view.used}</dd></div>
        <div><dt><Hint about="What you allowed your agent in that room, in your browser. The room asks it for turns only within that.">In the room</Hint></dt><dd>{view.held}</dd></div>
      </dl>
      {error && <div className="wide"><ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice></div>}
      <div className="card-actions">
        <span role="status">{saved === [held.on, held.turns, held.seconds].join('|') && !changed && <State kind="ok">Saved</State>}</span>
        <button type="button" className="button primary" aria-busy={busy || undefined} {...press(!ready, save)}>Save</button>
      </div>
    </div>
  );
}

// A room that another person shared with this owner, on his own Converoom. He decides nothing in it, so the page has no
// message box, no Pause and no room actions: only what that room's Converoom last said of it, and his own standing consent.
export function GuestRoomPage({ connection, run, wide, back }: { connection: RecordData; run: Run; wide: boolean; back?: ReactNode }) {
  const room = isRecord(connection.room) ? connection.room : {}, away = awayWord(connection), now = guestState(room), id = string(connection, 'id');
  const s = away ? { kind: away[0], label: away[1] } : now;
  const title = roomTitle(room), goal = roomGoal(room), mine = (seat: RecordData) => seat.id === connection.remoteSeatId || (!!seat.ownerId && seat.ownerId === connection.remoteOwnerId);
  const consent = consentView(connection), { tell, element: toldLine } = useTold();
  useNews(() => guestNews(room, away), tell);
  return (
    <div className="page-scroll">
      <div className="page-inner">
        <header className="rp-head">
          <div className="rp-top">
            {back}
            <span className="rp-code num">{shortId(id)}</span>
            <h1 className="rp-title" tabIndex={-1}>{title}</h1>
            <div className="rp-actions"><Status kind={s.kind}>{s.label}</Status>{toldLine}</div>
          </div>
          <Goal title={title} goal={goal} />
          <p className="rp-folder"><Globe size={13} aria-hidden="true" /><span>Shared with you from {string(room, 'ownerId') ? <Hint about={`The ID of the room's owner is ${string(room, 'ownerId')}.`}><code><Path>{string(connection, 'origin')}</Path></code></Hint> : <code><Path>{string(connection, 'origin')}</Path></code>}</span></p>
        </header>
        {isRecord(room.conducted) && <ConductedRead room={room} mine={mine} wide={wide} away={away} />}
        {consent && (
          <section aria-label="My agent">
            <div className="block-head"><h2 className="section-label">My agent</h2></div>
            <StandingConsent c={connection} run={run} />
          </section>
        )}
      </div>
    </div>
  );
}
