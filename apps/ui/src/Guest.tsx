import { useEffect, useId, useState, type ReactNode } from 'react';
import { Clock, Globe } from 'lucide-react';
import { isRecord, string, type RecordData } from './api.js';
import { Chev, ErrorNotice, SeatCode, State, Status, TimeLeft, useNews, useTold, type Run } from './components.js';
import { acceptedCount, awayWord, consentArgs, consentView, guestNews, guestState, guestView, partsMeta, planMeta } from './conduct.js';
import { DebateResult } from './Debate.js';
import { Markdown } from './Markdown.js';
import { press } from './focus.js';
import type { Kind } from './model.js';
import { fmtClock, num } from './model.js';
import { Band, Checks, PartRows, type SeatBook } from './RoomPage.js';
import { Hint, TipBox, tipProps } from './Tip.js';

// P5: a conducted room in someone else's Converoom, as a participant is shown it. Everything here is read only: the plan has no
// decision, the parts no actions and the result no changes, because the room's owner decides and the project stays with them.
// `away` is the word of a connection that is not connected: what follows is then the room as it was last read, so nothing in it reads as live.
export function ConductedRead({ room, mine, wide, away }: { room: RecordData; mine: (seat: RecordData) => boolean; wide: boolean; away?: [Kind, string] }) {
  const view = guestView(room, mine, away), { state: s, plan, parts, result } = view;
  const seats: SeatBook = { name: (id) => view.names[id] ?? 'An agent', tag: (id) => (view.mine.includes(id) ? 'Yours' : '') };
  const waitingPlan = !s.ended && s.stage === 2 && !!plan, working = s.stage >= 3 && s.stage < s.count && !!plan, done = s.stage === s.count && !!result;
  const answer = s.type === 'answer';
  const timer = plan && num(plan, 'heldAt') === undefined ? num(plan, 'autoApproveAt') : undefined;
  const planBody = plan && <><p className="card-text">{string(plan, 'summary')}</p><Checks plan={plan} /></>;
  const accepted = acceptedCount(parts), leftOut = parts.filter((p) => p.label === 'Left out').length;
  const folds: [string, string, ReactNode][] = [
    ...(plan && parts.length && (done || (!waitingPlan && !working)) ? [['Parts', partsMeta(parts, done, answer), <PartRows parts={parts} seats={seats} mode={done ? 'done' : 'plan'} answer={answer} />] as [string, string, ReactNode]] : []),
    ...(plan && !waitingPlan ? [['Plan', planMeta(plan), planBody] as [string, string, ReactNode]] : [])];
  return (
    <>
      <Band team={view.team} s={s} wide={wide} guest />
      {view.skips.length > 0 && <div className="skips">{view.skips.map((text) => <p key={text} className="quiet-line">{text}</p>)}</div>}
      {waitingPlan && (
        <section className="card" aria-label="Plan">
          <div className="card-head">
            <Status kind="idle">Waiting for its owner</Status>
            <h2 className="card-title">Plan from {seats.name(string(plan, 'createdBySeatId'))}</h2>
            {timer !== undefined && <span className="card-end"><span className="clock"><Clock size={13} aria-hidden="true" />Approves itself in <TimeLeft until={timer} /></span></span>}
          </div>
          <p className="card-text">{string(plan, 'summary')}</p>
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
      {done && result.debate && <DebateResult view={result.debate} tag={(id) => (view.mine.includes(id) ? 'Yours' : '')} />}
      {done && !result.debate && (
        <section className={`card${result.checks.length ? ' checked' : ''}`} aria-label="Result">
          <div className="card-head"><h2 className="card-title">Result</h2><span className="card-end"><span className="num">{fmtClock(result.at)}</span></span></div>
          <dl className="facts">
            {result.branch && (
              <div>
                <dt><Hint about="A new local branch in the room owner's project. The project itself is not sent to you.">Branch</Hint></dt>
                <dd><code>{result.branch}</code></dd>
              </div>
            )}
            {parts.length > 0 && <div><dt>Parts</dt><dd>{accepted} {answer ? 'written' : 'accepted'}{leftOut > 0 && <State kind="fail">{leftOut} left out</State>}</dd></div>}
            {result.kind === 'build' && result.checks.length === 0 && <div><dt>Checks</dt><dd><State kind={result.tested ? 'ok' : 'warn'}>{result.tested ? 'Passed' : 'Not tested'}</State></dd></div>}
          </dl>
          {result.checks.length > 0 && (
            <ul className="check-list" aria-label="Checks run on the result">
              {result.checks.map((check, i) => (
                <li key={i}><code>{check.command}</code><State kind={check.passed ? 'ok' : 'fail'}>{check.passed ? 'Passed' : 'Failed'}</State>{check.time && <span className="timer">{check.time}</span>}</li>
              ))}
            </ul>
          )}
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
              <summary><Chev /><span className="section-label">{label}</span><span className="fold-meta">{meta}</span></summary>
              <div className="fold-body">{body}</div>
            </details>
          ))}
        </div>
      )}
    </>
  );
}

// The participant's standing consent for one room, given on his own computer and kept for an agent that Converoom starts here.
// What the room's owner holds for the same agent is shown beside it, read only: he gives that in the room itself.
export function StandingConsent({ c, run }: { c: RecordData; run: Run }) {
  const view = consentView(c), id = useId();
  const [standing, setStanding] = useState(view?.standing ?? false), [turns, setTurns] = useState(String(view?.turns ?? 3)), [seconds, setSeconds] = useState(String(view?.seconds ?? 60));
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(false);
  // What is saved can change from the other place this control is shown, so the fields follow it.
  const kept = view ? `${view.standing}|${view.turns}|${view.seconds}` : '';
  useEffect(() => {
    if (!view) return;
    setStanding(view.standing);
    setTurns(String(view.turns));
    setSeconds(String(view.seconds));
  }, [kept]);
  if (!view) return null;
  const whole = (text: string, max: number) => Number.isInteger(Number(text)) && Number(text) >= 1 && Number(text) <= max;
  const changed = standing !== view.standing || Number(turns) !== view.turns || Number(seconds) !== view.seconds;
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); setSaved(false); };
  const save = () => {
    setBusy(true);
    setError('');
    run('remote_consent_update', consentArgs(view.id, standing, Number(turns), Number(seconds)))
      .then(() => setSaved(true), (cause: unknown) => setError(cause instanceof Error ? cause.message : 'That did not work. Try again.')).finally(() => setBusy(false));
  };
  return (
    <div className="invite consent" role="group" aria-label="Standing consent">
      <label className="check-field wide">
        <input type="checkbox" checked={standing} disabled={busy} onChange={(event) => edit(setStanding)(event.target.checked)} {...tipProps(id + 'tip')} />
        <span>My agent takes its turns without asking</span>
      </label>
      <TipBox id={id + 'tip'}>
        With this on, the turns the room's owner asks of your agent start by themselves on this computer, inside the turns and the time set here. With it off, each turn waits for you to accept it and allow it to run.
      </TipBox>
      <div className="field">
        <Hint className="field-label" id={id + 'turns'} about="How many turns from this room your agent may take in all.">Turns</Hint>
        <input type="number" inputMode="numeric" min={1} max={60} value={turns} disabled={busy} aria-labelledby={id + 'turns'} onChange={(event) => edit(setTurns)(event.target.value)} />
      </div>
      <div className="field">
        <Hint className="field-label" id={id + 'each'} about="The longest one of those turns may run.">Seconds a turn</Hint>
        <input type="number" inputMode="numeric" min={1} max={600} value={seconds} disabled={busy} aria-labelledby={id + 'each'} onChange={(event) => edit(setSeconds)(event.target.value)} />
      </div>
      <p className="review-line wide"><span className="muted">{view.used}</span></p>
      <p className="review-line wide">
        <Hint about="What the room owner's Converoom holds for your agent. The room asks your agent only inside it. You give it in that room, in your browser.">Held by the room's owner</Hint>
        <span className="muted">{view.held}</span>
      </p>
      {error && <div className="wide"><ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice></div>}
      <div className="card-actions">
        <span role="status">{saved && !changed && <State kind="ok">Saved</State>}</span>
        <button type="button" className="button small" aria-busy={busy || undefined} {...press(busy || !changed || !whole(turns, 60) || !whole(seconds, 600), save)}>Save</button>
      </div>
    </div>
  );
}

// A room that another person shared with this owner, on his own Converoom. He decides nothing in it, so the page has no
// message box, no Pause and no room actions: only what that room's Converoom last said of it, and his own standing consent.
export function GuestRoomPage({ connection, run, wide, back }: { connection: RecordData; run: Run; wide: boolean; back?: ReactNode }) {
  const room = isRecord(connection.room) ? connection.room : {}, away = awayWord(connection), now = guestState(room), id = string(connection, 'id');
  const s = away ? { kind: away[0], label: away[1] } : now;
  const title = string(room, 'title') || 'Untitled room', goal = string(room, 'objective'), mine = (seat: RecordData) => seat.id === connection.remoteSeatId || (!!seat.ownerId && seat.ownerId === connection.remoteOwnerId);
  const consent = consentView(connection), { tell, element: toldLine } = useTold();
  useNews(() => guestNews(room, away), tell);
  return (
    <div className="page-scroll">
      <div className="page-inner">
        <header className="rp-head">
          <div className="rp-top">
            {back}
            <span className="rp-code num">{id.replace(/-/g, '').slice(0, 4).toUpperCase()}</span>
            <h1 className="rp-title" tabIndex={-1}>{title}</h1>
            <div className="rp-actions"><Status kind={s.kind}>{s.label}</Status>{toldLine}</div>
          </div>
          {goal && goal !== title && <p className="rp-goal">{goal}</p>}
          <p className="rp-folder"><Globe size={13} aria-hidden="true" /><span>Shared with you from <code>{string(connection, 'origin')}</code>{string(room, 'ownerId') && <> by owner <code>{string(room, 'ownerId')}</code></>}</span></p>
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
