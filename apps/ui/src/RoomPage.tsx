import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowUp, BellOff, Check, Circle, Clock, Copy, Diamond, Ellipsis, Folder, MessageSquare, Pause, Square, Timer, UserPlus } from 'lucide-react';
import { lineDiff } from '../../../packages/shared/src/diff.js';
import { isRecord, objects, string, type RecordData, type Snapshot } from './api.js';
import { grantAction } from './actions.js';
import { Chev, ErrorNotice, SeatCode, Since, State, Status, TimeLeft, Who, useConfirm, useNews, useNow, useTold, type Run } from './components.js';
import { ContextCard } from './ContextCard.js';
import { DiffView } from './DiffView.js';
import { press } from './focus.js';
import { People } from './People.js';
import { fmtClock, num, pendingPermissions, roomEvents, shortId } from './model.js';
import { DebateResult } from './Debate.js';
import { Markdown } from './Markdown.js';
import {
  acceptedCount, allowedTools, buildGoal, canShare, checkCommands, debateView, roomTeam, stagesOf, type TeamSeat, closeQuestion, closedReason, conductorOf, confirmQuestion, contextView, discussion, durationChoices, guestOf, limitsPolicy, mergeDiffs, openerOf, partViews, partsMeta, peopleOf,
  planMeta, unstopped, holdText, notReviewed, REVIEW_WORDS, reviewLine, skipQuestion, leaveQuestion, approvalGrants, timerOffText,
  planOf, pendingContexts, requestView, requestsLabel, resultOf, resultView, roomLimits, roomState, seatName, skipLines, stageAbout, stageName, talkMeta, teamOf, toolsMeta, wokenChats, writing,
  type Mate, type PartView, type RequestView, type RoomState, type TalkEntry,
} from './conduct.js';
import { Hint, Named, TipBox, tipProps, useRoving } from './Tip.js';

const TICK = <Check size={11} strokeWidth={2.75} aria-hidden="true" />;
const stageDot = (kind: RoomState['stageKind']) =>
  kind === 'needs' ? <Diamond size={9} fill="currentColor" strokeWidth={0} aria-hidden="true" />
    : kind === 'paused' ? <Pause size={10} strokeWidth={2.6} aria-hidden="true" />
      : kind === 'idle' ? <Circle size={8} strokeWidth={2.6} aria-hidden="true" />
        : <Circle size={8} fill="currentColor" strokeWidth={0} aria-hidden="true" className="live-dot" />;
// Who a seat is, for a row: its name, and the word that marks an agent that is another person's or the reader's own.
export interface SeatBook { name: (id: string) => string; tag: (id: string) => string }
const Seat = ({ id, seats }: { id: string; seats: SeatBook }) => (
  <>
    <Who id={id} name={seats.name(id)} quiet />
    {seats.tag(id) && <span className="tag">{seats.tag(id)}</span>}
  </>
);
const failure = (cause: unknown) => (cause instanceof Error ? cause.message : 'That did not work. Try again.');
const timerWords = (ms: number) => (ms % 3600000 === 0 ? `${ms / 3600000} hour` : `${Math.round(ms / 60000)} minute`);

function TeamMate({ mate, stop }: { mate: Mate; stop: boolean }) {
  const tip = useId();
  return (
    <li role="none">
      <button type="button" className="tip plain mate-btn" tabIndex={stop ? 0 : -1} {...tipProps(tip)}>
        <SeatCode id={mate.id} />
        <span className="who">{mate.name}</span>
        {mate.lead && <> <span className="tag">Lead</span></>}
        {mate.guest && <> <span className="tag">Guest</span></>}
        {mate.mine && <> <span className="tag">Yours</span></>}
        {mate.mark === 'needs' && <> <span className="need-mark"><Diamond size={9} fill="currentColor" strokeWidth={0} aria-hidden="true" /></span><span className="sr-only">, waits for you</span></>}
        {mate.mark === 'live' && <> <Circle size={7} fill="currentColor" strokeWidth={0} aria-hidden="true" className="live-dot" /><span className="sr-only">, working</span></>}
      </button>
      <TipBox id={tip} keys>{mate.about}</TipBox>
    </li>
  );
}
// A room started with no discussion skips the first stage.
const skippedStage = (s: RoomState, index: number) => index === 0 && s.rounds === 0 && s.type !== 'debate';
function StageStep({ index, s, name, about, stop }: { index: number; s: RoomState; name: string; about: string; stop: boolean }) {
  const tip = useId(), skip = skippedStage(s, index), done = s.stage > index && !skip, now = s.stage === index;
  return (
    <li role="none" className={`step${skip ? ' skip' : done ? ' done' : now ? ` now ${s.stageKind}` : ''}`}>
      <button type="button" className="tip plain step-btn" tabIndex={stop ? 0 : -1} aria-current={now ? 'step' : undefined} {...tipProps(tip)}>
        {done ? TICK : now ? stageDot(s.stageKind) : null}
        <span>{name}</span>
        {done && <span className="sr-only">, done</span>}
        {skip && <span className="sr-only">, skipped</span>}
      </button>
      <TipBox id={tip} keys>{about}</TipBox>
    </li>
  );
}
// `guest` is for someone else's room, where the third stage is its owner's to give. The room type sets the stages.
export function Band({ team, s, wide, guest = false }: { team: Mate[]; s: RoomState; wide: boolean; guest?: boolean }) {
  const stages = stagesOf(s.type), last = s.count - 1;
  const mates = useRoving(0), steps = useRoving(Math.min(s.stage, last)), keys = useId();
  const all = s.stage > last, at = Math.min(s.stage, last), name = stageName(at, guest, s.type);
  return (
    <div className="band">
      <span className="sr-only" id={keys}>Use the Left and Right arrow keys to move.</span>
      <ul className="team" role="group" aria-label="Team" aria-describedby={keys} {...mates.group}>
        {team.map((mate, i) => <TeamMate key={mate.id} mate={mate} stop={i === mates.at(team.length)} />)}
      </ul>
      {/* On a narrow window the bars are only a picture: the line under them names the stage. */}
      <ol className={`steps of-${s.count}`} role="group" aria-label={all ? `All ${s.count === 5 ? 'five' : 'six'} stages are done` : `Stage ${at + 1} of ${s.count}: ${name}`} aria-describedby={keys}
        aria-hidden={wide ? undefined : true} {...steps.group}>
        {stages.map((_, i) => <StageStep key={i} index={i} s={s} name={stageName(i, guest, s.type)} about={stageAbout(i, s.type, guest, s.rounds)} stop={i === steps.at(s.count)} />)}
      </ol>
      <details className={`step-list${all ? '' : ' ' + s.stageKind}`}>
        <summary>
          {all ? TICK : stageDot(s.stageKind)}
          <span>{name}</span>
          <span className="of">{all ? `All ${s.count} stages done` : `Stage ${at + 1} of ${s.count}`}</span>
          <Chev />
        </summary>
        <ol>
          {stages.map(([stage], i) => (
            <li key={stage} className={skippedStage(s, i) ? 'skip' : s.stage > i ? 'done' : s.stage === i ? 'now' : ''}>
              {skippedStage(s, i) ? <Circle size={8} strokeWidth={2.6} aria-hidden="true" /> : s.stage > i ? TICK : s.stage === i ? stageDot(s.stageKind) : <Circle size={8} strokeWidth={2.6} aria-hidden="true" />}
              <span>{stageName(i, guest, s.type)}</span>
              <span className="of">{skippedStage(s, i) ? 'Skipped' : s.stage > i ? 'Done' : s.stage === i ? 'Now' : 'Next'}</span>
              <p>{stageAbout(i, s.type, guest, s.rounds)}</p>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

// Room actions: a real menu, opened by its button, arrow keys inside, Escape back to the button.
type MenuItem = { label: string; icon: ReactNode; run: () => void };
function RoomMenu({ items }: { items: (MenuItem | null)[] }) {
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null), button = useRef<HTMLButtonElement>(null), id = useId();
  useEffect(() => {
    if (!open) return;
    host.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    const outside = (event: MouseEvent) => { if (!host.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('click', outside);
    return () => document.removeEventListener('click', outside);
  }, [open]);
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      setOpen(false);
      button.current?.focus();
    }
    if (event.key === 'Tab') setOpen(false);
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('[role=menuitem]')], at = all.indexOf(document.activeElement as HTMLElement);
    event.preventDefault();
    all[event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus();
  };
  return (
    <div className="menu-host" ref={host}>
      <Named name="Room actions">
        {(name) => (
          <button type="button" className="icon-button" ref={button} aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} {...name}>
            <Ellipsis size={16} aria-hidden="true" />
          </button>
        )}
      </Named>
      <div className="menu" role="menu" id={id} aria-label="Room actions" hidden={!open} onKeyDown={keys}>
        {items.map((item, i) => !item ? <div key={i} className="menu-rule" role="separator" /> : (
          <button key={item.label} type="button" role="menuitem" tabIndex={-1} onClick={() => { setOpen(false); button.current?.focus(); item.run(); }}>
            {item.icon}{item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function Checks({ plan }: { plan: RecordData }) {
  const commands = checkCommands(plan);
  if (plan.kind !== 'build') return null;
  return (
    <p className="checks">
      <Hint className="field-label" up about={commands.length ? 'Run on every part in a fresh copy of the project. Approving the plan approves these commands.'
        : 'The plan has no checks, so the result will say it is not tested.'}>Checks</Hint>
      {commands.length ? commands.map((command, i) => <code key={i}>{command}</code>) : <span className="muted">None</span>}
    </p>
  );
}
// A small action that waits for its command, with its explanation in a tip.
function RowAction({ label, about, run }: { label: string; about?: string; run: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false), tip = useId();
  return (
    <>
      <button type="button" className="button small" aria-busy={busy || undefined} {...(about ? tipProps(tip, { up: true }) : {})}
        {...press(busy, () => { setBusy(true); void run().finally(() => setBusy(false)); })}>{label}</button>
      {about && <TipBox id={tip}>{about}</TipBox>}
    </>
  );
}
// The engine asks for a reason with every release and keeps it in the room's record.
const RELEASED = 'Released by the owner from the room page';
// What a screen reader hears after an action on a part, where the row only loses a button.
const PART_DONE: Record<string, string> = { managed_stop: 'Stop requested', stop_confirm: 'Stop confirmed', attempt_release: 'Copy released', review_skip: 'Review stopped' };
type Ask = ReturnType<typeof useConfirm>['ask'];
// `act` gives a part's row the commands that resolve it: stop an agent that has not confirmed its stop, release a copy that
// still reserves the part's paths, and, with `carry`, carry on a part that waits or leave it out. `ask` puts leaving it out,
// and the owner's own statement that an agent has stopped where Converoom cannot prove it, behind the one confirmation.
export function PartRows({ parts, seats, mode, act, ask, carry = false, answer = false }: { parts: PartView[]; seats: SeatBook; mode: 'plan' | 'work' | 'done';
  act?: (command: string, args: RecordData) => Promise<unknown>; ask?: Ask; carry?: boolean; answer?: boolean }) {
  const does = answer ? 'Writes' : 'Builds', did = answer ? 'Written by' : 'Built by';
  return (
    <>
      {mode === 'plan' && (
        <div className="cols" aria-hidden="true">
          <span /><span className="field-label">Part</span><span className="field-label">{does}</span>{answer ? <span /> : <span className="field-label">Reviews</span>}<span />
        </div>
      )}
      <ol className="rows">
        {parts.map((part) => (
          <li key={part.id}>
            <details className="row" open={(mode === 'work' && part.waiting) || (mode !== 'plan' && (!!part.stop || !!part.confirm))}>
              <summary>
                <span className="row-num">{part.n}</span>
                <span className="row-title">{part.title}</span>
                <span className="row-cell"><span className="cell-label">{mode === 'done' ? did : does}</span><Seat id={part.builderId} seats={seats} /></span>
                <span className="row-cell">
                  {mode === 'plan' ? (answer || !part.reviewerId ? null : <><span className="cell-label">Reviews</span><Seat id={part.reviewerId} seats={seats} /></>)
                    : <State kind={part.kind} extra={part.since ? <Since since={part.since} /> : part.reviewKind || part.unreviewed
                      ? <span className={part.reviewKind && part.reviewKind !== 'none' ? 'aside quiet' : 'aside'}>{part.reviewKind ? REVIEW_WORDS[part.reviewKind] : 'Not reviewed'}</span>
                      : undefined}>{part.label}</State>}
                </span>
                <Chev />
              </summary>
              <div className="row-body">
                {/* What needs the owner comes before the brief, which a lead can write longer than the screen. */}
                {mode !== 'plan' && part.note && <p>{part.note}</p>}
                {mode !== 'plan' && part.held && <p>Its copy keeps these paths reserved until its agent is confirmed stopped.</p>}
                {mode !== 'plan' && part.checking && <p className="quiet-line">Converoom is checking whether its agent has stopped.</p>}
                {act && (part.stop || part.confirm || (carry && part.waiting) || part.release || (part.skipReview && ask)) && (
                  <div className="row-actions" role="group" aria-label={`Part ${part.n}: ${part.title}`}>
                    {part.skipReview && ask && (
                      <button type="button" className="button small" onClick={(event) => ask({ question: skipQuestion(seats.name(part.skipReview ?? part.reviewerId), part.n), label: 'Stop review',
                        run: () => void act('review_skip', { partId: part.id }) }, event.currentTarget)}>
                        Stop review
                      </button>
                    )}
                    {part.stop && <RowAction label="Stop agent" about="Ends this agent's process on this computer. The work it has done stays in its copy of the project."
                      run={() => act('managed_stop', { turnId: part.stop })} />}
                    {part.confirm && ask && (
                      <button type="button" className="button small" onClick={(event) => ask({ question: confirmQuestion(seats.name(part.stopSeat ?? part.builderId)), label: 'Confirm stopped',
                        run: () => void act('stop_confirm', { turnId: part.confirm, confirm: true }) }, event.currentTarget)}>
                        Confirm stopped
                      </button>
                    )}
                    {carry && part.waiting && !part.held && <RowAction label="Carry on" run={() => act('conductor_retry', { partId: part.id })} />}
                    {carry && part.waiting && ask && (
                      <button type="button" className="button small" onClick={(event) => ask({ question: leaveQuestion(part.n, part.followed), label: 'Leave out',
                        run: () => void act('conductor_retry', { partId: part.id, leaveOut: true }) }, event.currentTarget)}>
                        Leave out
                      </button>
                    )}
                    {part.release && <RowAction label="Release copy" about="Frees this part's paths for other work. The files in the copy stay on this computer."
                      run={() => act('attempt_release', { attemptId: part.release, confirm: true, reason: RELEASED })} />}
                  </div>
                )}
                <p>{part.detail}</p>
                {mode !== 'plan' && part.review && (
                  <>
                    <p className="review-line">
                      {part.review.seatId && <Seat id={part.review.seatId} seats={seats} />}
                      <span className="muted">{part.review.line}</span>
                    </p>
                    <p>{part.review.text}</p>
                  </>
                )}
                {/* P5: a guest reviewer that was left out, in the engine's sentence, and the agent that reviews in its place. */}
                {mode !== 'plan' && part.skips?.map((text) => <p key={text} className="quiet-line">{text}</p>)}
                {mode !== 'plan' && part.stoodIn && (
                  <p className="review-line"><Seat id={part.stoodIn} seats={seats} /><span className="muted">Reviews in place of {seats.name(part.reviewerId)}</span></p>
                )}
                {mode !== 'plan' && reviewLine(part) && <p className="quiet-line">{reviewLine(part)}</p>}
                {mode !== 'plan' && part.spent && <p className="spent-line">Last turn · {part.spent}</p>}
                {(part.paths.length > 0 || part.after) && (
                  <p className="paths">{part.paths.map((path) => <span key={path}>{path}</span>)}{part.after && <span>{part.after}</span>}</p>
                )}
              </div>
            </details>
          </li>
        ))}
      </ol>
    </>
  );
}
export function Entries({ entries }: { entries: TalkEntry[] }) {
  return (
    <ol className="entries">
      {entries.map((entry) => (
        <li key={entry.seq} className="entry">
          <span className="entry-num num">{String(entry.seq).padStart(4, '0')}</span>
          <div>
            <div className="entry-head">
              {entry.seatId && <SeatCode id={entry.seatId} />}<span className="entry-author">{entry.name}</span>{entry.round > 0 && <span className="entry-meta">Round {entry.round}</span>}{entry.spent && <span className="entry-meta spent">{entry.spent}</span>}
              <time dateTime={new Date(entry.at).toISOString()}>{fmtClock(entry.at)}</time>
            </div>
            <Markdown className="entry-text" text={entry.text} />
          </div>
        </li>
      ))}
    </ol>
  );
}
// The comment that goes with Send back and Request changes. The focus starts in it, and Cancel returns it to the button that opened it.
function CommentBox({ action, cancel, send, label = 'What should change', missing: missingText = 'Enter what should change' }: { action: string; cancel: () => void;
  send: (text: string) => Promise<void>; label?: string; missing?: string }) {
  const [text, setText] = useState(''), [missing, setMissing] = useState(false), [busy, setBusy] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null), id = useId();
  useEffect(() => field.current?.focus(), []);
  const submit = () => {
    if (!text.trim()) {
      setMissing(true);
      return field.current?.focus();
    }
    setBusy(true);
    void send(text.trim()).finally(() => setBusy(false));
  };
  return (
    <div className="return-box">
      <div className="field">
        <label className="field-label" htmlFor={id}>{label}</label>
        <textarea id={id} ref={field} rows={3} value={text} readOnly={busy} aria-invalid={missing || undefined} aria-describedby={missing ? id + '-error' : undefined}
          onChange={(event) => { setText(event.target.value); if (event.target.value.trim()) setMissing(false); }} />
        {missing && <p className="field-error" id={id + '-error'} role="alert"><State kind="fail">{missingText}</State></p>}
      </div>
      <div className="card-actions">
        <button type="button" className="button" {...press(busy, cancel)}>Cancel</button>
        <button type="button" className="button primary" aria-busy={busy || undefined} {...press(busy, submit)}>{action}</button>
      </div>
    </div>
  );
}

function PlanCard({ room, plan, parts, state, seats, paused, act, fail }: { room: RecordData; plan: RecordData; parts: PartView[]; state: Snapshot; seats: SeatBook; paused: boolean;
  act: (command: string, args?: RecordData) => Promise<unknown>; fail: (cause: unknown) => void }) {
  const timer = num(plan, 'autoApproveAt'), ids = { planId: plan.id, digest: plan.digest };
  // A plan the owner still holds, as after a reload, opens with its comment box, so Cancel can release it. A plan that a
  // pause holds is not his hold: its timer stands still until the room is resumed, and no decision is taken on it meanwhile.
  const [returning, setReturning] = useState(num(plan, 'heldAt') !== undefined && plan.heldByPause !== true), [waited, setWaited] = useState(false);
  const still = paused || plan.heldByPause === true, writing = returning && !still;
  const heading = useRef<HTMLHeadingElement>(null), sendBack = useRef<HTMLButtonElement>(null), left = useRef(false);
  useEffect(() => {
    if (!returning && left.current) sendBack.current?.focus();
    left.current = returning;
  }, [returning]);
  const waits = timer === undefined && (waited || num(room, 'planTimerMs') !== undefined);
  const hold = (on: boolean) => {
    setReturning(on);
    if (timer !== undefined) act('plan_hold', { ...ids, hold: on }).catch(fail);
  };
  return (
    <section className={`card${still ? '' : ' needs'}${writing ? ' returning' : ''}`} aria-label="Plan waiting for you">
      <div className="card-head">
        {still ? <Status kind="paused">Paused</Status> : <Status kind="needs">Needs you</Status>}
        <h2 className="card-title" tabIndex={-1} ref={heading}>Plan from {seatName(state, plan.createdBySeatId, 'the lead')}</h2>
        <span className="card-end">
          {timer !== undefined && (
            <span className="clock">
              <Clock size={13} aria-hidden="true" />
              {still ? <span>Timer paused</span> : returning ? <span>Timer held while you write</span> : (
                <Hint about={`At 00:00 the plan is approved and ${plan.kind === 'answer' ? 'the work' : 'building'} starts.` +
                  (num(room, 'planTimerMs') ? ` This room was started with a ${timerWords(num(room, 'planTimerMs')!)} timer.` : '')}>
                  Approves itself in <TimeLeft until={timer} />
                </Hint>
              )}
            </span>
          )}
          {timer !== undefined && !returning && !still && (
            // The focus goes to the card's heading, not to Approve plan, so a second press cannot approve what was just put on hold.
            <button type="button" className="text-button" onClick={() => act('plan_wait', ids).then(() => { setWaited(true); heading.current?.focus(); }, fail)}>
              Wait for me
            </button>
          )}
          {/* In the page from the start, so its first words are announced. */}
          <span className="clock clock-wait" role="status" aria-live="polite">
            {waits && <><Clock size={13} aria-hidden="true" /><span className="sr-only">Auto-approval is off. </span><span>Waits for you</span></>}
          </span>
        </span>
      </div>
      <p className="card-text">{string(plan, 'summary')}</p>
      <div><PartRows parts={parts} seats={seats} mode="plan" answer={plan.kind === 'answer'} /></div>
      <Checks plan={plan} />
      {timerOffText(plan) && <p className="quiet-line timer-off">{timerOffText(plan)}</p>}
      <p className="quiet-line grants">{approvalGrants(plan)}</p>
      {!still && (
        <div className="card-actions first">
          <button type="button" className="button" ref={sendBack} onClick={() => hold(true)}>Send back</button>
          <button type="button" className="button primary" onClick={() => act('plan_approve', ids).catch(fail)}>Approve plan</button>
        </div>
      )}
      {writing && <CommentBox action="Send back" cancel={() => hold(false)} send={(comment) => act('plan_return', { ...ids, comment }).then(() => undefined, fail)} />}
    </section>
  );
}
function RequestCard({ view, permission, run, fail }: { view: RequestView; permission: RecordData; run: Run; fail: (cause: unknown) => void }) {
  const [busy, setBusy] = useState(false), tip = useId();
  const answer = (command: string, args: RecordData) => {
    setBusy(true);
    run(command, args).catch(fail).finally(() => setBusy(false));
  };
  // The grant goes out exactly as the Approvals view sends it: the request and the digest of the scope shown here.
  const grant = grantAction(permission);
  return (
    <section className="card needs" aria-label="Request waiting for you">
      <div className="card-head"><Status kind="needs">Needs you</Status><h2 className="card-title">{view.title}</h2></div>
      <p className="ask-scope">{view.scope}</p>
      {(view.why || view.from) && <p className="ask-why">{view.why && <span>{view.why}</span>}{view.from && <span className="muted">{view.from}</span>}</p>}
      <div className="card-actions">
        <p className="start">If you do not answer in <TimeLeft until={view.until} />, {view.after}</p>
        <button type="button" className="button" {...press(busy, () => answer('permission_deny', { requestId: permission.id }))}>Deny</button>
        {/* The same grant with `remember`, as the old grant dialog's checkbox sent it: the engine then grants later requests for this tool itself. */}
        {view.remember && (
          <>
            <button type="button" className="button" {...press(busy, () => answer(grant.command, { ...grant.args, remember: true }))} {...tipProps(tip, { up: true })}>
              Allow in this room
            </button>
            <TipBox id={tip}>Later requests from this agent for {view.remember} run without asking in this room. You can take this back under Allowed tools.</TipBox>
          </>
        )}
        <button type="button" className="button primary" {...press(busy, () => answer(grant.command, grant.args))}>Allow once</button>
      </div>
    </section>
  );
}

// The combined result passed its checks, but no agent reviewed some of its parts, so no branch is made until the owner chooses.
function HoldCard({ parts, act, fail, close }: { parts: PartView[]; act: (command: string, args?: RecordData) => Promise<unknown>; fail: (cause: unknown) => void;
  close: (opener: HTMLElement) => void }) {
  const [asking, setAsking] = useState(false), request = useRef<HTMLButtonElement>(null), left = useRef(false);
  useEffect(() => {
    if (!asking && left.current) request.current?.focus();
    left.current = asking;
  }, [asking]);
  return (
    <section className={`card needs${asking ? ' returning' : ''}`} aria-label="Result waits for you">
      <div className="card-head"><Status kind="needs">Needs you</Status><h2 className="card-title">{notReviewed(parts) === 1 ? 'A part was not reviewed' : 'Parts were not reviewed'}</h2></div>
      <p className="card-text">{holdText(parts)}</p>
      <div className="card-actions first">
        <button type="button" className="button primary" onClick={() => void act('result_export_anyway').catch(fail)}>Export anyway</button>
        <button type="button" className="button" ref={request} onClick={() => setAsking(true)}>Request changes</button>
        <button type="button" className="button" onClick={(event) => close(event.currentTarget)}>Close room</button>
      </div>
      {asking && <CommentBox action="Request changes" cancel={() => setAsking(false)} send={(comment) => act('result_request_changes', { comment }).then(() => undefined, fail)} />}
    </section>
  );
}

function ResultCard({ room, state, result, plan, con, parts, read, act, fail, close, ended }: { room: RecordData; state: Snapshot; result: RecordData;
  plan?: RecordData; con?: RecordData; parts: PartView[]; read: Run; act: (command: string, args?: RecordData) => Promise<unknown>; fail: (cause: unknown) => void;
  close: (opener: HTMLElement) => void; ended: boolean }) {
  const view = resultView(state, room, result, plan, con), roomId = string(room, 'id'), wanted = view.manifestIds.join(',');
  const [diff, setDiff] = useState<{ files: RecordData[]; omitted: number }>();
  const [showing, setShowing] = useState(false), [checked, setChecked] = useState(false), [asking, setAsking] = useState(false), [copied, setCopied] = useState(false);
  const changes = useId(), checkList = useId(), request = useRef<HTMLButtonElement>(null), left = useRef(false);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    Promise.all(wanted.split(',').map((manifestId) => read('artefact_diff', { roomId, manifestId })))
      .then((all) => { if (live) setDiff(mergeDiffs(all.filter(isRecord))); }, () => {});
    return () => { live = false; };
  }, [read, roomId, wanted]);
  useEffect(() => {
    if (!asking && left.current) request.current?.focus();
    left.current = asking;
  }, [asking]);
  const lines = useMemo(() => {
    let added = 0, removed = 0;
    for (const file of diff?.files ?? [])
      if (!file.omitted) for (const line of lineDiff(string(file, 'before'), string(file, 'after'))) { if (line.kind === 'add') added++; else if (line.kind === 'del') removed++; }
    return { added, removed };
  }, [diff]);
  const accepted = acceptedCount(parts), leftOut = parts.filter((p) => p.label === 'Left out').length, bare = notReviewed(parts);
  const passed = view.checks.filter((c) => c.passed).length, failed = view.checks.length - passed, build = view.kind === 'build';
  const copy = () => void navigator.clipboard.writeText(view.branch).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, fail);
  return (
    <section className={`card${showing ? ' showing' : ''}${checked ? ' checked' : ''}${asking ? ' returning' : ''}`} aria-label="Result">
      <div className="card-head"><h2 className="card-title">Result</h2><span className="card-end"><span className="num">{fmtClock(view.at)}</span></span></div>
      <dl className="facts">
        {view.branch && (
          <div>
            <dt><Hint about="A new local branch in your project. Nothing was pushed and your working folder is unchanged.">Branch</Hint></dt>
            <dd>
              <code>{view.branch}</code>
              <Named name="Copy branch name">
                {(name) => (
                  <button type="button" className="icon-button small" onClick={copy} {...name}>
                    {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  </button>
                )}
              </Named>
              <span className="sr-only" role="status">{copied ? 'Branch name copied' : ''}</span>
            </dd>
          </div>
        )}
        {parts.length > 0 && <div><dt>Parts</dt><dd>{accepted} {build ? 'accepted' : 'written'}{bare > 0 && <State kind="warn">{bare} not reviewed</State>}{leftOut > 0 && <State kind="fail">{leftOut} left out</State>}</dd></div>}
        {build && (
          <div>
            <dt>Checks</dt>
            <dd>
              {view.checks.length ? (
                <button type="button" className="fact-btn" aria-expanded={checked} aria-controls={checkList} onClick={() => setChecked(!checked)}>
                  <State kind={failed ? 'fail' : 'ok'}>{failed ? `${failed} failed` : `${passed} passed`}</State><Chev />
                </button>
              ) : <State kind={view.tested ? 'ok' : 'warn'}>{view.tested ? 'Passed' : 'Not tested'}</State>}
            </dd>
          </div>
        )}
        {build && diff && (
          <div>
            <dt>Changes</dt>
            <dd>
              <span>{diff.files.length + diff.omitted} {diff.files.length + diff.omitted === 1 ? 'file' : 'files'}</span>
              <span className="num plus" aria-hidden="true">+{lines.added}</span><span className="num minus" aria-hidden="true">-{lines.removed}</span>
              <span className="sr-only">{lines.added} lines added, {lines.removed} removed</span>
            </dd>
          </div>
        )}
      </dl>
      <ul className="check-list" id={checkList} aria-label="Checks run on the result">
        {view.checks.map((check, i) => (
          <li key={i}><code>{check.command}</code><State kind={check.passed ? 'ok' : 'fail'}>{check.passed ? 'Passed' : 'Failed'}</State>{check.time && <span className="timer">{check.time}</span>}</li>
        ))}
      </ul>
      <div className="summary">
        <div className="entry-head"><SeatCode id={view.leadId} /><span className="entry-author">{seatName(state, view.leadId, 'Lead')}</span><span className="tag">Lead</span></div>
        <Markdown text={view.text} />
      </div>
      {(!ended || (build && diff)) && (
        <div className="card-actions first">
          {build && diff && (
            <button type="button" className={`button start${showing ? '' : ' primary'}`} aria-expanded={showing} aria-controls={changes} onClick={() => setShowing(!showing)}>
              {showing ? 'Hide changes' : 'View changes'}
            </button>
          )}
          {!ended && <button type="button" className="button" ref={request} onClick={() => setAsking(true)}>Request changes</button>}
          {!ended && <button type="button" className="button" onClick={(event) => close(event.currentTarget)}>Close room</button>}
        </div>
      )}
      {asking && <CommentBox action="Request changes" cancel={() => setAsking(false)} send={(comment) => act('result_request_changes', { comment }).then(() => undefined, fail)} />}
      <div className="changes" id={changes}>{showing && diff && <DiffView files={diff.files} omittedFiles={diff.omitted} />}</div>
    </section>
  );
}

// The owner can ask the debate one more round, or carry its summary into a new room that plans and builds.
function DebateCard({ room, state, result, act, fail, close, ended, startBuild }: { room: RecordData; state: Snapshot; result: RecordData;
  act: (command: string, args?: RecordData) => Promise<unknown>; fail: (cause: unknown) => void; close: (opener: HTMLElement) => void; ended: boolean;
  startBuild?: (goal: string, team: { team: TeamSeat[]; lead: number }) => void }) {
  const [asking, setAsking] = useState(false), more = useRef<HTMLButtonElement>(null), left = useRef(false);
  const roomId = string(room, 'id'), base = resultView(state, room, result, undefined, undefined);
  const seatIds = state.seats.filter((s) => s.roomId === roomId && s.role !== 'observer').map((s) => string(s, 'id'));
  const view = debateView(result, base.text, base.leadId, seatIds, (id) => seatName(state, id));
  useEffect(() => {
    if (!asking && left.current) more.current?.focus();
    left.current = asking;
  }, [asking]);
  const goal = string(room, 'goal', string(room, 'objective'));
  return (
    <DebateResult view={view} tag={(id) => (guestOf(state, room, id) ? 'Guest' : '')} returning={asking}
      actions={!ended && (
        <>
          <button type="button" className="button" ref={more} onClick={() => setAsking(true)}>One more round</button>
          {startBuild && <button type="button" className="button" onClick={() => startBuild(buildGoal(goal, view.text), roomTeam(state, room))}>Start a build room</button>}
          <button type="button" className="button" onClick={(event) => close(event.currentTarget)}>Close room</button>
        </>
      )}>
      {asking && <CommentBox action="Ask" label="Your follow-up question" missing="Enter your question" cancel={() => setAsking(false)}
        send={(question) => act('result_request_changes', { comment: question }).then(() => setAsking(false), fail)} />}
    </DebateResult>
  );
}

// Send turns red only once there is a message to send, so a room page has one red action at a time.
function Say({ send }: { send: (text: string) => Promise<void> }) {
  const [text, setText] = useState(''), [busy, setBusy] = useState(false), tip = useId(), field = useRef<HTMLTextAreaElement>(null);
  // The field grows with its message, up to a few lines.
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight + 2, 160) + 'px';
  }, [text]);
  // The box empties at once, so the next message can be typed while this one is sent. One that was not sent comes back.
  const submit = () => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setText('');
    send(message).catch(() => setText((since) => [message, since].filter(Boolean).join('\n'))).finally(() => setBusy(false));
  };
  return (
    <div className="say">
      <div className="say-inner">
        <textarea ref={field} rows={1} aria-label="Message the team" placeholder="Message the team" value={text} {...tipProps(tip, { up: true })}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); submit(); } }} />
        <TipBox id={tip}>The agents read it before their next step.</TipBox>
        <button type="button" className={`button${text.trim() ? ' primary' : ''}`} aria-busy={busy || undefined} {...press(busy, submit)}>
          <ArrowUp size={14} strokeWidth={2.4} aria-hidden="true" />Send
        </button>
      </div>
    </div>
  );
}

// The limits of a room that is running: the three the engine lets its owner change. A modal dialog, as the confirmation is:
// the focus starts in the first field, and Escape or Cancel closes it without saving.
const MINUTE_LIMITS = [
  { key: 'turn', label: 'Turn limit', max: 1440,
    about: 'The longest one agent may work without stopping. A turn that reaches it keeps its work and is continued once. Raising it also gives a turn that is running now more time.' },
  { key: 'request', label: 'Request limit', max: 60,
    about: 'How long an agent waits for your answer when it asks to use a tool. After that it goes on without the tool. The wait counts towards the turn limit. Raising it also gives a request that waits now more time.' },
] as const;
function LimitsDialog({ room, save, close }: { room: RecordData; save: (policy: RecordData) => Promise<unknown>; close: () => void }) {
  const limits = roomLimits(room);
  const [minutes, setMinutes] = useState({ turn: String(limits.turn), request: String(limits.request) }), [duration, setDuration] = useState(limits.maxDurationMs ?? 0);
  const [bad, setBad] = useState<string[]>([]), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null), fields = useRef<Record<string, HTMLInputElement | null>>({}), id = useId();
  useEffect(() => {
    dialog.current?.showModal();
    fields.current.turn?.focus();
    fields.current.turn?.select();
  }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const wrong = MINUTE_LIMITS.filter(({ key, max }) => {
      const value = Number(minutes[key]);
      return !minutes[key].trim() || !Number.isInteger(value) || value < 1 || value > max;
    }).map(({ key }) => key);
    setBad(wrong);
    if (wrong.length) return fields.current[wrong[0]!]?.focus();
    setBusy(true);
    setError('');
    save(limitsPolicy({ turn: Number(minutes.turn), request: Number(minutes.request) }, duration || null)).then(() => dialog.current?.close(), (cause: unknown) => setError(failure(cause))).finally(() => setBusy(false));
  };
  return (
    <dialog className="ask limits" ref={dialog} aria-labelledby={id} onClose={close}>
      <form onSubmit={submit} noValidate>
        <h2 className="section-label" id={id}>Limits</h2>
        <ul className="rows">
          {MINUTE_LIMITS.map(({ key, label, max, about }) => (
            <li className="set-row" key={key}>
              <span className="set-name"><Hint id={id + key} up about={about}>{label}</Hint></span>
              <span className="unit">
                <input ref={(node) => { fields.current[key] = node; }} type="number" inputMode="numeric" min={1} max={max} value={minutes[key]} readOnly={busy}
                  aria-labelledby={`${id}${key} ${id}${key}unit`} aria-invalid={bad.includes(key) || undefined} aria-describedby={bad.includes(key) ? id + key + 'error' : undefined}
                  onChange={(event) => { setMinutes({ ...minutes, [key]: event.target.value }); setBad(bad.filter((k) => k !== key)); }} />
                <span aria-hidden="true">min</span><span className="sr-only" id={id + key + 'unit'}>minutes</span>
              </span>
              {bad.includes(key) && <p className="field-error" id={id + key + 'error'} role="alert"><State kind="fail">Enter 1 to {max} minutes</State></p>}
            </li>
          ))}
          <li className="set-row">
            <span className="set-name">
              <Hint id={id + 'room'} up about="A room that runs this long stops and waits for you. The time counts from when the room started.">Room time limit</Hint>
            </span>
            <select aria-labelledby={id + 'room'} value={duration} disabled={busy} onChange={(event) => setDuration(Number(event.target.value))}>
              <option value={0}>Off</option>
              {durationChoices(limits.maxDurationMs).map(([ms, label]) => <option key={ms} value={ms}>{label}</option>)}
            </select>
          </li>
        </ul>
        {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
        <div className="ask-actions">
          <button type="button" className="button small" {...press(busy, () => dialog.current?.close())}>Cancel</button>
          <button type="submit" className="button small primary" aria-disabled={busy || undefined} aria-busy={busy || undefined}>Save</button>
        </div>
      </form>
    </dialog>
  );
}

export function RoomPage({ room, state, run, read, wide, back, loadEarlier, startBuild }: { room: RecordData; state: Snapshot; run: Run; read: Run; wide: boolean; back?: ReactNode;
  loadEarlier: () => Promise<void>; startBuild?: (goal: string, team: { team: TeamSeat[]; lead: number }) => void }) {
  const now = useNow(5000), roomId = string(room, 'id');
  const [error, setError] = useState(''), [limiting, setLimiting] = useState(false), [switching, setSwitching] = useState(false);
  const { tell, element: toldLine } = useTold(), confirm = useConfirm(), page = useRef<HTMLDivElement>(null);
  // People shows once the room is shared. Share room opens it, with the invite control, for a room that is not shared yet.
  const [sharing, setSharing] = useState(false), [inviting, setInviting] = useState(false), peopleFold = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!inviting || !peopleFold.current) return;
    // The fold opens first: a field in a closed fold cannot take the focus.
    peopleFold.current.open = true;
    // While sharing is off there is no invite form, and the focus goes to the words that say so.
    (peopleFold.current.querySelector<HTMLElement>('.invite input') ?? peopleFold.current.querySelector<HTMLElement>('.people-top .hint'))?.focus();
  }, [inviting]);
  const con = conductorOf(state, roomId), plan = planOf(state, con), result = resultOf(state, roomId);
  const s = roomState(state, room, now), stage = string(con ?? {}, 'stage', 'start');
  const parts = plan ? partViews(state, room, plan, con, now) : [];
  const team = teamOf(state, room, now);
  const seats: SeatBook = { name: (id) => seatName(state, id), tag: (id) => (guestOf(state, room, id) ? 'Guest' : '') };
  // The state carries a room's latest events only. A long build moves the discussion out of them, so it is kept once read,
  // and a room opened later reads back to it, one page at a time.
  const inState = discussion(state, roomId), firstSeq = num(roomEvents(state, roomId)[0] ?? {}, 'seq') ?? 1, found = inState.rounds;
  const [kept, setKept] = useState(inState), asked = useRef(new Set<number>());
  const talk = found ? inState : kept, count = inState.entries.length;
  useEffect(() => {
    if (found) setKept(discussion(state, roomId));
    else if (!kept.rounds && firstSeq > 1 && !asked.current.has(firstSeq)) {
      asked.current.add(firstSeq);
      void loadEarlier().catch(() => {});
    }
    // The discussion is read again only when its own events change, not on every refresh of the room.
  }, [found, count, firstSeq, kept.rounds, roomId]);
  const requests = s.ended ? [] : pendingPermissions(state, now, roomId), contexts = s.ended ? [] : pendingContexts(state, now, roomId);
  const blocked = string(isRecord(con?.blocked) ? con.blocked : {}, 'reason'), held = isRecord(con?.hold);
  const title = string(room, 'title', 'Untitled room'), goal = string(room, 'goal', string(room, 'objective')), folder = string(room, 'projectDir');
  const answer = s.type === 'answer', debate = s.type === 'debate', opener = openerOf(state, roomId), why = closedReason(state, room);
  const fail = (cause: unknown) => setError(failure(cause));
  const act = (command: string, args: RecordData = {}) => { setError(''); return run(command, { roomId, ...args }); };
  const lifecycle = (command: string) => () => {
    setSwitching(true);
    void act(command).catch(fail).finally(() => setSwitching(false));
  };
  const last = s.running ? 'Stop and close' : 'Close room';
  // Closing a room asks in one modal dialog. The focus returns to what opened it.
  const ask = (by: HTMLElement | null) => confirm.ask({ question: closeQuestion(s, plan, result), label: last, run: () => void act('room_close').catch(fail) },
    by ?? menuButton());
  const share = peopleOf(state, room, now), showPeople = share.shared || sharing;
  const copyLink = () => {
    const url = new URL(window.location.href);
    url.search = '?room=' + encodeURIComponent(roomId);
    void navigator.clipboard.writeText(url.toString()).then(() => tell('Room link copied'), fail);
  };
  const menuButton = () => document.querySelector<HTMLElement>('.menu-host > .icon-button');
  const woken = wokenChats(state, roomId), tools = s.ended ? [] : allowedTools(state, roomId);
  // A discussion, plan or result turn whose agent has not confirmed its stop gets the same two controls as a part's row.
  const stops = unstopped(state, roomId, con);
  const partAct = (command: string, args: RecordData) => act(command, args).then(() => { if (PART_DONE[command]) tell(PART_DONE[command]); }, fail);
  const waitingPlan = !s.ended && stage === 'approval' && plan?.status === 'proposed';
  const done = stage === 'done' && !!result, working = ['work', 'summary'].includes(stage) && !!plan;
  const lines = s.ended ? [] : writing(state, roomId, stage === 'plan' ? 'is writing the plan' : stage === 'summary' ? (debate ? 'is writing the summary' : 'is writing the result')
    : stage === 'signoff' ? 'is checking the summary' : stage === 'revise' ? 'is revising the summary' : 'is writing');
  const planFold: [string, string, ReactNode] | undefined = plan && [
    'Plan', planMeta(plan), <><p className="card-text">{string(plan, 'summary')}</p><Checks plan={plan} /></>];
  // P5: a guest's agent that was left out of a round is said once, as a quiet line with the discussion. The room goes on without it.
  const leftOut = skipLines(state.seatSkips.filter((k) => k.roomId === roomId), plan ? objects(plan, 'parts') : []).talk;
  const skipped = leftOut.length > 0 && <div className="skips">{leftOut.map((text) => <p key={text} className="quiet-line">{text}</p>)}</div>;
  const talkFold: [string, string, ReactNode] | undefined = talk.entries.length || leftOut.length ? ['Discussion', talkMeta(talk), <><Entries entries={talk.entries} />{skipped}</>] : undefined;
  const partsFold: [string, string, ReactNode] | undefined = plan && parts.length
    ? ['Parts', partsMeta(parts, true, answer), <PartRows parts={parts} seats={seats} mode="done" act={partAct} ask={confirm.ask} answer={answer} />] : undefined;
  const focal = done ? 'result' : s.ended ? (plan ? 'folds' : 'talk') : working ? 'parts' : waitingPlan ? 'plan' : 'talk';
  const folds = (focal === 'result' ? [partsFold, planFold, talkFold] : focal === 'parts' ? [planFold, talkFold] : focal === 'plan' ? [talkFold]
    : focal === 'folds' ? [partsFold, planFold, talkFold] : []).filter((f): f is [string, string, ReactNode] => !!f);
  const speaks = !s.ended && string(room, 'lifecycle') === 'active' && ['start', 'discuss1', 'discuss2', 'more', 'plan', 'work'].includes(stage);
  // The room's state, the cards that wait for the owner and the parts that are done.
  useNews(() => [s.requests > 0 ? `${s.label}, ${requestsLabel(s.requests)}` : s.label,
    ...[...(page.current?.querySelectorAll('.card.needs .card-title') ?? [])].map((title) => title.textContent ?? ''),
    ...(focal === 'parts' ? [partsMeta(parts, false, answer)] : [])], tell);
  return (
    <>
      <div className="page-scroll" ref={page}>
        <div className="page-inner">
          <header className="rp-head">
            <div className="rp-top">
              {back}
              <span className="rp-code num">{shortId(roomId)}</span>
              <h1 className="rp-title" tabIndex={-1}>{title}</h1>
              <div className="rp-actions">
                <Status kind={s.kind}>{s.label}</Status>
                {s.requests > 0 && <Status kind="needs">{requestsLabel(s.requests)}</Status>}
                {/* One control with two names, so the focus stays on it, and a second press waits until the first is done. */}
                {(s.running || s.kind === 'paused') && (
                  <button type="button" className="button small" {...press(switching, lifecycle(s.running ? 'room_pause' : 'room_resume'))}>
                    {s.running ? <><Pause size={12} strokeWidth={2.2} aria-hidden="true" />Pause</> : 'Resume'}
                  </button>
                )}
                <RoomMenu items={[
                  ...(folder ? [{ label: 'Open folder', icon: <Folder size={14} aria-hidden="true" />, run: () => void read('room_folder_open', { roomId }).catch(fail) }] : []),
                  { label: 'Copy room link', icon: <Copy size={14} aria-hidden="true" />, run: copyLink },
                  ...(canShare(room) ? [{ label: 'Share room', icon: <UserPlus size={14} aria-hidden="true" />, run: () => { setSharing(true); setInviting(true); } }] : []),
                  ...(s.ended ? [] : [{ label: 'Limits', icon: <Timer size={14} aria-hidden="true" />, run: () => setLimiting(true) }]),
                  // Shown only while a chat is woken by this room: the owner allowed it in a request, and this takes it back.
                  ...woken.map((chat) => ({ label: `Stop waking ${chat.name}`, icon: <BellOff size={14} aria-hidden="true" />,
                    run: () => void act('seat_detach', { seatId: chat.seatId }).then(() => tell(`${chat.name} is no longer woken`), fail) })),
                  ...(s.ended ? [] : [null, { label: last, icon: <Square size={12} strokeWidth={2.6} aria-hidden="true" />, run: () => ask(null) }]),
                ]} />
                {toldLine}
              </div>
            </div>
            {goal && goal !== title && <p className="rp-goal">{goal}</p>}
            {folder && <p className="rp-folder"><Folder size={13} aria-hidden="true" /><code>{folder}</code></p>}
            {why && <p className="quiet-line closed-why">{why}</p>}
            {opener && <p className="rp-folder"><MessageSquare size={13} aria-hidden="true" /><span>Opened from {opener}</span></p>}
          </header>
          <Band team={team} s={s} wide={wide} />
          {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
          {stops.length > 0 && (
            <section className="stops" aria-label="Agents that have not confirmed a stop">
              {stops.map((line) => (
                <div key={line.id} className="stop-line" role="group" aria-label={line.name}>
                  <State kind="warn">{line.label}</State>
                  {line.stop && <RowAction label="Stop agent" about="Ends this agent's process on this computer." run={() => partAct('managed_stop', { turnId: line.id })} />}
                  {line.confirm && (
                    <button type="button" className="button small" onClick={(event) => confirm.ask({ question: confirmQuestion(line.name), label: 'Confirm stopped',
                      run: () => void partAct('stop_confirm', { turnId: line.id, confirm: true }) }, event.currentTarget)}>
                      Confirm stopped
                    </button>
                  )}
                </div>
              ))}
            </section>
          )}
          {blocked && !s.ended && (
            <section className="card needs" aria-label="Room stopped">
              <div className="card-head"><Status kind="needs">Needs you</Status><h2 className="card-title">Room stopped</h2></div>
              <p className="card-text">{blocked}</p>
              <div className="card-actions">
                <button type="button" className="button primary" {...press(switching, () => { tell('Trying again'); lifecycle('conductor_retry')(); })}>Try again</button>
              </div>
            </section>
          )}
          {held && !s.ended && <HoldCard parts={parts} act={act} fail={fail} close={ask} />}
          {waitingPlan && <PlanCard key={string(plan, 'id')} room={room} plan={plan} parts={parts} state={state} seats={seats} paused={s.kind === 'paused'} act={act} fail={fail} />}
          {requests.map((p) => <RequestCard key={string(p, 'id')} permission={p} view={requestView(state, room, p, parts, con)} run={run} fail={fail} />)}
          {contexts.map((request) => <ContextCard key={string(request, 'id')} view={contextView(state, request)} run={run} read={read} fail={fail} />)}
          {focal === 'talk' && (
            <section aria-label="Discussion">
              <div className="block-head">
                <h2 className="section-label">Discussion</h2>
                <span className="fold-meta">{stage === 'discuss1' ? `Round 1 of ${s.rounds}` : stage === 'discuss2' ? 'Round 2 of 2' : stage === 'more' ? 'Follow-up round'
                  : talk.entries.length ? talkMeta(talk) : s.rounds === 0 ? 'No discussion' : ''}</span>
              </div>
              <Entries entries={talk.entries} />
              {skipped}
              {lines.length > 0 && (
                <div className="round">{lines.map((line) => <State key={line.id} kind="live" extra={line.since ? <Since since={line.since} /> : undefined}>{line.label}</State>)}</div>
              )}
            </section>
          )}
          {focal === 'parts' && (
            <section aria-label="Parts">
              <div className="block-head"><h2 className="section-label">Parts</h2><span className="fold-meta">{partsMeta(parts, false, answer)}</span></div>
              <PartRows parts={parts} seats={seats} mode="work" act={partAct} ask={confirm.ask} carry answer={answer} />
              {stage === 'summary' && lines.length > 0 && (
                <div className="round">{lines.map((line) => <State key={line.id} kind="live" extra={line.since ? <Since since={line.since} /> : undefined}>{line.label}</State>)}</div>
              )}
            </section>
          )}
          {focal === 'result' && debate && (
            <DebateCard key={string(result!, 'id')} room={room} state={state} result={result!} act={act} fail={fail} close={ask} ended={s.ended} startBuild={startBuild} />
          )}
          {focal === 'result' && !debate && (
            <ResultCard key={string(result!, 'id')} room={room} state={state} result={result!} plan={plan} con={con} parts={parts} read={read} act={act} fail={fail}
              close={ask} ended={s.ended} />
          )}
          {(folds.length > 0 || showPeople || tools.length > 0) && (
            <div className="folds">
              {folds.map(([label, meta, body]) => (
                <details className="fold" key={label}>
                  <summary><Chev /><span className="section-label">{label}</span><span className="fold-meta">{meta}</span></summary>
                  <div className="fold-body">{body}</div>
                </details>
              ))}
              {showPeople && (
                <details className="fold" ref={peopleFold}>
                  <summary><Chev /><span className="section-label">People</span><span className="fold-meta">{share.meta}</span></summary>
                  <div className="fold-body"><People room={room} state={state} run={run} read={read} inviting={inviting} setInviting={setInviting} ask={confirm.ask} tell={tell} /></div>
                </details>
              )}
              {/* What "Allow in this room" allowed: the engine grants these itself until the owner forgets one. */}
              {tools.length > 0 && (
                <details className="fold">
                  <summary><Chev /><span className="section-label">Allowed tools</span><span className="fold-meta">{toolsMeta(tools.length)}</span></summary>
                  <div className="fold-body">
                    <ul className="rows">
                      {tools.map((tool) => (
                        <li key={tool.id} className="set-row tool-row">
                          <span className="set-name"><code>{tool.tool}</code><span className="muted">{tool.agent}</span></span>
                          <span className="act" role="group" aria-label={`${tool.tool}, ${tool.agent}`}>
                            <RowAction label="Forget" about="The next request for this tool waits for you again."
                              run={() => act('tool_forget', { product: tool.product, tool: tool.tool }).then(() => tell(`${tool.tool} is no longer allowed`), fail)} />
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </details>
              )}
            </div>
          )}
        </div>
      </div>
      {speaks && <Say send={(text) => act('room_barge_in', { text }).then(() => tell('Message sent'), (cause) => { fail(cause); throw cause; })} />}
      {limiting && (
        <LimitsDialog room={room} save={(policy) => act('policy_update', { policy }).then(() => tell('Limits saved'))}
          close={() => { setLimiting(false); menuButton()?.focus(); }} />
      )}
      {confirm.element}
    </>
  );
}
