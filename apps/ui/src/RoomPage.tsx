import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type Ref } from 'react';
import { ArrowUp, BellOff, Check, Circle, Clock, Copy, Diamond, Ellipsis, Folder, MessageSquare, Pause, Square, Timer, UserPlus } from 'lucide-react';
import { lineDiff } from '../../../packages/shared/src/diff.js';
import { isRecord, objects, string, unanswered, type RecordData, type Snapshot } from './api.js';
import { grantAction } from './actions.js';
import { Chev, CopyButton, ErrorBar, ErrorNotice, NotLoaded, Path, SeatCode, SeatCodes, Since, State, Status, TimeLeft, Who, copyText, counts, failure, sendKey, useConfirm, useNews, useNow, useOwnError, usePageError, useTold, useUnsay, type Run } from './components.js';
import { ContextCard } from './ContextCard.js';
import { DiffView } from './DiffView.js';
import { press, useInPlace } from './focus.js';
import { useKept } from './kept.js';
import { People } from './People.js';
import { fmtWhen, num, pendingPermissions, roomEvents, seatCodes, shortId } from './model.js';
import { DebateResult } from './Debate.js';
import { Goal, Markdown } from './Markdown.js';
import {
  acceptedCount, allowedTools, buildGoal, canShare, codeShown, sharedAddress, checkCommands, debateView, roomTeam, stagesOf, type TeamSeat, closeQuestion, closedReason, conductorOf, confirmQuestion, contextView, discussion, durationChoices, guestOf, limitsPolicy, mergeDiffs, openerOf, partViews, partsMeta, peopleOf,
  planMeta, unstopped, holdText, notReviewed, REVIEW_WORDS, reviewLine, skipQuestion, leaveQuestion, approvalGrants, timerOffText,
  planOf, pendingContexts, requestView, requestsLabel, resultOf, resultView, roomGoal, roomLimits, roomState, roomTitle, seatName, skipLines, stageAbout, stageName, talkMeta, teamOf, toolsMeta, wokenChats, writing,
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
      <button type="button" className="tip plain step-btn" tabIndex={stop ? 0 : -1} aria-current={now && !s.ended ? 'step' : undefined} {...tipProps(tip)}>
        {done ? TICK : now ? stageDot(s.stageKind) : skip ? <Circle size={8} strokeWidth={2.6} aria-hidden="true" /> : null}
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
  const all = s.stage > last, at = Math.min(s.stage, last), name = stageName(at, guest, s.type), skip = skippedStage(s, 0);
  return (
    <div className="band">
      <span className="sr-only" id={keys}>Use the Left and Right arrow keys to move.</span>
      <ul className="team" role="group" aria-label="Team" aria-describedby={keys} {...mates.group}>
        {team.map((mate, i) => <TeamMate key={mate.id} mate={mate} stop={i === mates.at(team.length)} />)}
      </ul>
      {/* On a narrow window the bars are only a picture: the line under them names the stage. */}
      <ol className={`steps of-${s.count}`} role="group" aria-label={all ? skip ? `${last} stages are done, 1 was skipped` : `All ${s.count === 5 ? 'five' : 'six'} stages are done` : `${s.ended ? 'Closed at stage' : 'Stage'} ${at + 1} of ${s.count}: ${name}`} aria-describedby={keys}
        aria-hidden={wide ? undefined : true} {...steps.group}>
        {stages.map((_, i) => <StageStep key={i} index={i} s={s} name={stageName(i, guest, s.type)} about={stageAbout(i, s.type, guest, s.rounds)} stop={i === steps.at(s.count)} />)}
      </ol>
      <details className={`step-list${all ? '' : ' ' + s.stageKind}`}>
        <summary>
          {all ? TICK : stageDot(s.stageKind)}
          <span>{name}</span>
          <span className="of">{all ? skip ? `${last} done, 1 skipped` : `All ${s.count} stages done` : `${s.ended ? 'Closed at stage' : 'Stage'} ${at + 1} of ${s.count}`}</span>
          <Chev />
        </summary>
        <ol>
          {stages.map(([stage], i) => (
            <li key={stage} className={skippedStage(s, i) ? 'skip' : s.stage > i ? 'done' : s.stage === i ? 'now' : ''}>
              {skippedStage(s, i) ? <Circle size={8} strokeWidth={2.6} aria-hidden="true" /> : s.stage > i ? TICK : s.stage === i ? stageDot(s.stageKind) : <Circle size={8} strokeWidth={2.6} aria-hidden="true" />}
              <span>{stageName(i, guest, s.type)}</span>
              <span className="of">{skippedStage(s, i) ? 'Skipped' : s.stage > i ? 'Done' : s.stage === i ? (s.ended ? 'Closed here' : 'Now') : s.ended ? 'Not reached' : 'Next'}</span>
              <p>{stageAbout(i, s.type, guest, s.rounds)}</p>
            </li>
          ))}
        </ol>
      </details>
    </div>
  );
}

// Room actions: a real menu, opened by its button, arrow keys inside, Escape back to the button.
type MenuItem = { label: string; icon: ReactNode; run: () => void; off?: boolean };
function RoomMenu({ items, busy }: { items: (MenuItem | null)[]; busy: boolean }) {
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
          <button type="button" className="icon-button" ref={button} aria-busy={busy || undefined} aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} {...name}>
            <Ellipsis size={16} aria-hidden="true" />
          </button>
        )}
      </Named>
      <div className="menu" role="menu" id={id} aria-label="Room actions" hidden={!open} onKeyDown={keys}>
        {items.map((item, i) => !item ? <div key={i} className="menu-rule" role="separator" /> : (
          <button key={item.label} type="button" role="menuitem" tabIndex={-1} {...press(!!item.off, () => { setOpen(false); button.current?.focus(); item.run(); })}>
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
// The checks on a result: how many passed, and the list that opens under it.
type CheckRun = { command: string; passed: boolean; time: string };
export function ChecksFact({ checks, tested, open, toggle, list }: { checks: CheckRun[]; tested: boolean; open: boolean; toggle: () => void; list: string }) {
  const passed = checks.filter((c) => c.passed).length, failed = checks.length - passed;
  return (
    <div>
      <dt>Checks</dt>
      <dd>
        {checks.length ? (
          <button type="button" className="fact-btn" aria-expanded={open} aria-controls={list} onClick={toggle}>
            <State kind={failed ? 'fail' : 'ok'}>{failed ? `${failed} failed` : `${passed} passed`}</State><Chev />
          </button>
        ) : <State kind={tested ? 'ok' : 'warn'}>{tested ? 'Passed' : 'Not tested'}</State>}
      </dd>
    </div>
  );
}
export function CheckList({ checks, id }: { checks: CheckRun[]; id: string }) {
  return (
    <ul className="check-list" id={id} aria-label="Checks run on the result">
      {checks.map((check, i) => (
        <li key={i}><code>{check.command}</code><State kind={check.passed ? 'ok' : 'fail'}>{check.passed ? 'Passed' : 'Failed'}</State>{check.time && <span className="timer">{check.time}</span>}</li>
      ))}
    </ul>
  );
}
// A small action that waits for its command, with its explanation in a tip. `on` is what it acts on: one action at a time works on it,
// and still shows that it does after its page was left and opened again.
function RowAction({ on, label, about, primary = false, run }: { on: string; label: string; about?: string; primary?: boolean; run: () => Promise<unknown> }) {
  const [doing, setDoing] = useKept('acting:' + on, ''), tip = useId();
  return (
    <>
      <button type="button" className={`button small${primary ? ' primary' : ''}`} aria-busy={doing === label || undefined} {...(about ? tipProps(tip, { up: true }) : {})}
        {...press(!!doing, () => { setDoing(label); void run().finally(() => setDoing('')); })}>{label}</button>
      {about && <TipBox id={tip}>{about}</TipBox>}
    </>
  );
}
// The same for an action that asks first.
function AskAction({ on, label, question, primary = false, ask, run }: { on: string; label: string; question: string; primary?: boolean; ask: Ask; run: () => Promise<unknown> }) {
  const [doing, setDoing] = useKept('acting:' + on, '');
  const sure = () => {
    setDoing(label);
    void run().finally(() => setDoing(''));
  };
  return (
    <button type="button" className={`button small${primary ? ' primary' : ''}`} aria-busy={doing === label || undefined} {...press(!!doing, (event) => ask({ question, label, run: sure }, event.currentTarget))}>{label}</button>
  );
}
// The engine asks for a reason with every release and keeps it in the room's record.
const RELEASED = 'Released by the owner from the room page';
// What a screen reader hears after an action on a part, where the row only loses a button.
const PART_DONE: Record<string, string> = { managed_stop: 'Stop requested', stop_confirm: 'Stop confirmed', attempt_release: 'Copy released', review_skip: 'Stop requested' };
type Ask = ReturnType<typeof useConfirm>['ask'];
// `act` gives a part's row the commands that resolve it: stop an agent that has not confirmed its stop, release a copy that
// still reserves the part's paths, and, with `carry`, carry on a part that waits or leave it out. `ask` puts leaving it out,
// and the owner's own statement that an agent has stopped where Converoom cannot prove it, behind the one confirmation.
// `room` tells its parts from those of another room, whose plan can use the same ids.
export function PartRows({ parts, seats, mode, act, ask, carry = false, answer = false, room = '' }: { parts: PartView[]; seats: SeatBook; mode: 'plan' | 'work' | 'done';
  act?: (command: string, args: RecordData) => Promise<unknown>; ask?: Ask; carry?: boolean; answer?: boolean; room?: string }) {
  const on = (part: PartView) => room + ':' + part.id;
  const does = answer ? 'Writes' : 'Builds', did = answer ? 'Written by' : 'Built by', solo = mode === 'plan' && answer;
  const acts = (part: PartView) => !!(part.stop || part.confirm || (carry && part.waiting) || part.release || (part.skipReview && ask));
  return (
    <>
      {mode === 'plan' && (
        <div className={`cols${solo ? ' solo' : ''}`} aria-hidden="true">
          <span /><span className="field-label">Part</span><span className="field-label">{does}</span>{!solo && <span className="field-label">Reviews</span>}<span />
        </div>
      )}
      <ol className={`rows${solo ? ' solo' : ''}`}>
        {parts.map((part) => (
          <li key={part.id}>
            <details className="row" open={(mode === 'work' && part.waiting) || (mode !== 'plan' && (!!part.stop || !!part.confirm))}>
              <summary>
                <span className="row-num">{part.n}</span>
                <span className="row-title">{part.title}</span>
                <span className="row-cell"><span className="cell-label">{mode === 'done' ? did : does}</span><Seat id={part.builderId} seats={seats} /></span>
                {!solo && <span className="row-cell">
                  {mode === 'plan' ? part.reviewerId && <><span className="cell-label">Reviews</span><Seat id={part.reviewerId} seats={seats} /></>
                    : <State kind={part.kind} extra={part.since ? <Since since={part.since} /> : part.reviewKind || part.unreviewed
                      ? part.reviewKind && part.reviewKind !== 'none' ? <span className="aside quiet">{REVIEW_WORDS[part.reviewKind]}</span> : <State kind="warn">Not reviewed</State>
                      : undefined}>{part.label}</State>}
                </span>}
                <Chev />
              </summary>
              <div className="row-body">
                {/* What needs the owner comes before the brief, which a lead can write longer than the screen. */}
                {mode !== 'plan' && (part.note || part.held || part.checking || (act && acts(part))) && (
                  <div className="row-ask">
                    <div>
                      {part.note && <p>{part.note.replace(/[^.!?]$/, '$&.')}</p>}
                      {part.held && <p>{part.confirm ? 'Check that it has stopped, then confirm it here. Its files stay locked until then.' : 'Its files stay locked until its agent is confirmed stopped.'}</p>}
                      {part.checking && <p className="quiet-line">Converoom is checking whether its agent has stopped.</p>}
                    </div>
                    {act && acts(part) && (
                      <div className="row-actions" role="group" aria-label={`Part ${part.n}: ${part.title}`}>
                        {part.skipReview && ask && <AskAction on={on(part)} label="Stop review" question={skipQuestion(seats.name(part.skipReview), part.n)} ask={ask}
                          run={() => act('review_skip', { partId: part.id })} />}
                        {part.stop && <RowAction on={on(part)} label="Stop agent" about="Ends this agent's process on this computer. The work it has done stays in its copy of the project."
                          run={() => act('managed_stop', { turnId: part.stop })} />}
                        {part.release && <RowAction on={on(part)} label="Release copy" about="Frees this part's files for other work. The copy itself stays on this computer."
                          run={() => act('attempt_release', { attemptId: part.release, confirm: true, reason: RELEASED })} />}
                        {carry && part.waiting && ask && <AskAction on={on(part)} label="Leave out" question={leaveQuestion(part.n, part.followed)} ask={ask}
                          run={() => act('conductor_retry', { partId: part.id, leaveOut: true })} />}
                        {part.confirm && ask && <AskAction on={on(part)} label="Confirm stopped" primary question={confirmQuestion(seats.name(part.stopSeat ?? part.builderId))} ask={ask}
                          run={() => act('stop_confirm', { turnId: part.confirm, confirm: true })} />}
                        {carry && part.waiting && !part.held && <RowAction on={on(part)} label="Carry on" primary about="Its agent goes on from the work it has kept." run={() => act('conductor_retry', { partId: part.id })} />}
                      </div>
                    )}
                  </div>
                )}
                <Markdown text={part.detail} />
                {mode !== 'plan' && part.review && (
                  <>
                    <p className="review-line">
                      {part.review.seatId && <Seat id={part.review.seatId} seats={seats} />}
                      <span className="muted">{part.review.line}</span>
                    </p>
                    <Markdown text={part.review.text} />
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
                  <p className="paths">{part.paths.map((path) => <span key={path}><Path>{path}</Path></span>)}{part.after && <span className="words">{part.after}</span>}</p>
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
              {entry.seatId && <SeatCode id={entry.seatId} />}<span className="entry-author">{entry.name}</span>
              {(entry.round > 0 || entry.spent) && <span className="entry-meta">{[entry.round > 0 && `Round ${entry.round}`, entry.spent].filter(Boolean).join(' · ')}</span>}
              <time dateTime={new Date(entry.at).toISOString()}>{fmtWhen(entry.at)}</time>
            </div>
            <Markdown className="entry-text" text={entry.text} />
          </div>
        </li>
      ))}
    </ol>
  );
}
// The comment that goes with Send back and Request changes. The card gives `field` the focus, and Cancel returns it to the button that
// opened the box. Its text stays under `draft` until it is sent or cancelled, and the card keeps the box open for as long.
function CommentBox({ action, draft, field, cancel, send, fail, off, label = 'What should change' }: { action: string; draft: string; field: Ref<HTMLTextAreaElement>; cancel: () => void;
  send: (text: string) => Promise<unknown>; fail: (cause: unknown) => void; off: boolean; label?: string }) {
  const [text, setText] = useKept(draft, ''), [busy, setBusy] = useKept('sending:' + draft, false), id = useId();
  const submit = () => {
    if (busy || off || !text.trim()) return;
    setBusy(true);
    send(text.trim()).then(() => setText(''), fail).finally(() => setBusy(false));
  };
  return (
    <div className="return-box">
      <div className="field">
        <label className="field-label" htmlFor={id}>{label}</label>
        <textarea id={id} ref={field} rows={3} value={text} readOnly={busy} onChange={(event) => setText(event.target.value)} onKeyDown={sendKey(submit)} />
      </div>
      <div className="card-actions">
        <button type="button" className="button" {...press(busy, () => { setText(''); cancel(); })}>Cancel</button>
        <button type="button" className="button primary" aria-busy={busy || undefined} {...press(busy || off || !text.trim(), submit)}>{action}</button>
      </div>
    </div>
  );
}

type Act = (command: string, args?: RecordData, taken?: () => void) => Promise<unknown>;
const RUNS = 'The timer still runs, so the plan can approve itself.', MAY_RUN = 'The timer may still run, so the plan can approve itself.';
function PlanCard({ room, plan, parts, state, seats, paused, act, setError }: { room: RecordData; plan: RecordData; parts: PartView[]; state: Snapshot; seats: SeatBook; paused: boolean;
  act: Act; setError: (error: string) => void }) {
  // Once Converoom has turned the timer off it is gone here as well, also while the page cannot be brought up to date.
  const [waited, setWaited] = useKept('waits:' + string(plan, 'id'), false), timer = waited ? undefined : num(plan, 'autoApproveAt');
  const held = num(plan, 'heldAt') !== undefined, ids = { planId: plan.id, digest: plan.digest }, fail = (cause: unknown) => setError(failure(cause));
  // A plan the owner still holds, as after a reload, opens with its comment box, so Cancel can release it. A plan that a
  // pause holds is not his hold: its timer stands still until the room is resumed, and no decision is taken on it meanwhile.
  const [opened] = useState(held && plan.heldByPause !== true), [returning, setReturning] = useKept('returning:' + string(plan, 'id'), opened);
  const [busy, setBusy] = useKept('plan:' + string(plan, 'id'), ''), still = paused || plan.heldByPause === true, writing = returning && !still;
  // Nothing is decided on it while its room is being paused or closed.
  const [switching] = useKept('room:' + string(room, 'id'), ''), off = !!busy || !!switching;
  const heading = useRef<HTMLHeadingElement>(null), { field, opener: sendBack } = useInPlace<HTMLTextAreaElement>(returning);
  const waits = waited || (timer === undefined && num(room, 'planTimerMs') !== undefined);
  // Send back holds the timer while the owner writes, and Cancel lets it go on. What the bar says of the timer leaves once the page
  // shows otherwise: only an answer was lost, or the plan has approved itself. Its first sentence is the one about the timer.
  const taking = useRef<Promise<boolean>>(undefined), said = useRef<{ held: boolean; words: string[] }>(undefined), unsay = useUnsay();
  // Whether the timer runs, for a comment that comes back later.
  const running = timer !== undefined && !held && !still, runs = useRef(running);
  const hold = (on: boolean) => new Promise<boolean>((done) => {
    said.current = undefined;
    act('plan_hold', { ...ids, hold: on }, () => {
      runs.current = !on;
      done(true);
    }).catch((cause: unknown) => {
      const unsure = unanswered(cause), words = [on ? (unsure ? MAY_RUN : RUNS) : `The timer ${unsure ? 'may still be' : 'is still'} held.`, failure(cause)];
      said.current = { held: !on, words };
      setError(words.join(' '));
      done(false);
    });
  });
  // A comment that was refused does not hide that the timer runs.
  const unsent = (cause: unknown) => {
    const words = runs.current ? [said.current?.held === false ? said.current.words[0]! : RUNS] : [];
    said.current = words.length ? { held: false, words } : undefined;
    setError([failure(cause), ...words].join(' '));
  };
  const takeBack = () => {
    said.current?.words.forEach(unsay);
    said.current = undefined;
  };
  useEffect(() => {
    runs.current = running;
    if (said.current && !(said.current.held ? held : running)) takeBack();
  }, [held, running]);
  useEffect(() => takeBack, []);
  const write = () => {
    setReturning(true);
    if (timer !== undefined) taking.current = hold(true);
  };
  // A hold that was refused leaves nothing to let go of.
  const cancel = async () => {
    setReturning(false);
    setError('');
    if (timer !== undefined && ((await taking.current) || held)) await hold(false);
    taking.current = undefined;
  };
  const decide = (command: string, taken?: () => void) => {
    setBusy(command);
    act(command, ids, taken).catch(fail).finally(() => setBusy(''));
  };
  return (
    <section className={`card${still ? '' : ' needs'}${writing ? ' returning' : ''}`} aria-label="Plan waiting for you">
      <div className="card-head">
        <h2 className="card-title" tabIndex={-1} ref={heading}>Plan from {seatName(state, plan.createdBySeatId, 'the lead')}</h2>
        <span className="card-end">
          {timer !== undefined && (
            <span className="clock">
              <Clock size={13} aria-hidden="true" />
              {/* What the plan says, not what was pressed: a hold that failed leaves the timer running. */}
              {still ? <span>Timer paused</span> : held ? <span>{returning ? 'Timer held while you write' : 'Timer held'}</span> : (
                <Hint about={`At 00:00 the plan is approved and ${plan.kind === 'answer' ? 'the work' : 'building'} starts.` +
                  (num(room, 'planTimerMs') ? ` This room was started with a ${timerWords(num(room, 'planTimerMs')!)} timer.` : '')}>
                  Approves itself in <TimeLeft until={timer} />
                </Hint>
              )}
            </span>
          )}
          {timer !== undefined && !held && !still && (
            // The focus goes to the card's heading, not to Approve plan, so a second press cannot approve what was just put on hold.
            <button type="button" className="text-button" aria-busy={busy === 'plan_wait' || undefined} {...press(off, () => decide('plan_wait', () => { setWaited(true); heading.current?.focus(); }))}>
              Wait for me
            </button>
          )}
          {/* In the page from the start, so its first words are announced. */}
          <span className="clock clock-wait" role="status" aria-live="polite">
            {waits && <><Clock size={13} aria-hidden="true" /><span className="sr-only">Auto-approval is off. </span><span>Waits for you</span></>}
          </span>
        </span>
      </div>
      <Markdown text={string(plan, 'summary')} />
      <div><PartRows parts={parts} seats={seats} mode="plan" answer={plan.kind === 'answer'} /></div>
      <Checks plan={plan} />
      {timerOffText(plan) && <p className="quiet-line timer-off">{timerOffText(plan)}</p>}
      <p className="quiet-line grants">{approvalGrants(plan)}</p>
      {!still && (
        <div className="card-actions first">
          <button type="button" className="button" ref={sendBack} {...press(off, write)}>Send back</button>
          <button type="button" className="button primary" aria-busy={busy === 'plan_approve' || undefined} {...press(off, () => decide('plan_approve'))}>Approve plan</button>
        </div>
      )}
      {writing && <CommentBox action="Send back" off={!!switching} draft={'back:' + string(plan, 'id')} field={field} cancel={() => void cancel()}
        send={(comment) => act('plan_return', { ...ids, comment }).then(() => setReturning(false))} fail={unsent} />}
    </section>
  );
}
function RequestCard({ view, permission, run, fail }: { view: RequestView; permission: RecordData; run: Run; fail: (cause: unknown) => void }) {
  const [busy, setBusy] = useKept('request:' + string(permission, 'id'), ''), tip = useId();
  const answer = (which: string, command: string, args: RecordData) => ({
    'aria-busy': busy === which || undefined,
    ...press(!!busy, () => {
      setBusy(which);
      run(command, args).catch(fail).finally(() => setBusy(''));
    }),
  });
  // The grant goes out exactly as the Approvals view sends it: the request and the digest of the scope shown here.
  const grant = grantAction(permission);
  return (
    <section className="card needs" aria-label="Request waiting for you">
      <div className="card-head"><h2 className="card-title">{view.title}</h2></div>
      {(view.why || view.from) && <p className="ask-why">{view.why && <span>{view.why}</span>}{view.from && <span className="muted">{view.from}</span>}</p>}
      <p className="ask-scope">{view.scope}</p>
      <div className="card-actions">
        <p className="start">If you do not answer in <TimeLeft until={view.until} />, {view.after}</p>
        {/* The same grant with `remember`, as the old grant dialog's checkbox sent it: the engine then grants later requests for this tool itself. */}
        {view.remember && (
          <>
            <button type="button" className="button always" {...answer('always', grant.command, { ...grant.args, remember: true })} {...tipProps(tip, { up: true })}>
              Always allow in this room
            </button>
            <TipBox id={tip}>Later requests from this agent for {view.remember} run without asking in this room. You can take this back under Allowed tools.</TipBox>
          </>
        )}
        <button type="button" className="button" {...answer('deny', 'permission_deny', { requestId: permission.id })}>Deny</button>
        <button type="button" className="button primary" {...answer('once', grant.command, grant.args)}>Allow once</button>
      </div>
    </section>
  );
}

// The combined result passed its checks, but no agent reviewed some of its parts, so no branch is made until the owner chooses.
function HoldCard({ roomId, planId, parts, act, fail, close }: { roomId: string; planId: string; parts: PartView[]; act: Act; fail: (cause: unknown) => void; close: ReactNode }) {
  const [asking, setAsking] = useKept('asking:' + planId, false), [busy, setBusy] = useKept('export:' + roomId, false);
  // No branch is made while the room is being closed, nor is it closed meanwhile.
  const [switching] = useKept('room:' + roomId, ''), off = busy || !!switching;
  const { field, opener: request } = useInPlace<HTMLTextAreaElement>(asking);
  const exportAnyway = () => {
    setBusy(true);
    act('result_export_anyway').catch(fail).finally(() => setBusy(false));
  };
  return (
    <section className={`card needs${asking ? ' returning' : ''}`} aria-label="Result waits for you">
      <div className="card-head"><h2 className="card-title">{notReviewed(parts) === 1 ? 'A part was not reviewed' : 'Parts were not reviewed'}</h2></div>
      <p className="card-text">{holdText(parts)}</p>
      <div className="card-actions first">
        {close}
        <button type="button" className="button" aria-busy={busy || undefined} {...press(off, exportAnyway)}>Export anyway</button>
        <button type="button" className="button primary" ref={request} {...press(off, () => setAsking(true))}>Request changes</button>
      </div>
      {asking && <CommentBox action="Request changes" off={!!switching} draft={'hold:' + planId} field={field} cancel={() => setAsking(false)}
        send={(comment) => act('result_request_changes', { comment }).then(() => setAsking(false))} fail={fail} />}
    </section>
  );
}

// `earlier` is the last result of a room that closed before the changes asked for after it were made. The plan and the parts are then of the newer plan, so they are not given.
function ResultCard({ room, state, result, plan, con, parts, read, act, setError, close, ended, earlier }: { room: RecordData; state: Snapshot; result: RecordData;
  plan?: RecordData; con?: RecordData; parts: PartView[]; earlier: boolean; read: Run; act: Act; setError: (error: string) => void; close: ReactNode; ended: boolean }) {
  const view = resultView(state, room, result, plan, con), roomId = string(room, 'id'), wanted = view.manifestIds.join(',');
  const [diff, setDiff] = useState<{ files: RecordData[]; omitted: number }>(), [lost, setLost] = useState(false);
  const [showing, setShowing] = useState(false), [checked, setChecked] = useState(false), [writing, setAsking] = useKept('asking:' + string(result, 'id'), false), asking = writing && !ended;
  // Nothing is asked of a room that is being closed.
  const [switching] = useKept('room:' + roomId, '');
  const changes = useId(), checkList = useId(), { field, opener: request } = useInPlace<HTMLTextAreaElement>(asking);
  const load = useCallback(() => Promise.all(wanted.split(',').map((manifestId) => read('artefact_diff', { roomId, manifestId })))
    .then((all) => { setDiff(mergeDiffs(all.filter(isRecord))); setLost(false); }, () => setLost(true)), [read, roomId, wanted]);
  useEffect(() => { if (wanted) void load(); }, [wanted, load]);
  const lines = useMemo(() => {
    let added = 0, removed = 0;
    for (const file of diff?.files ?? [])
      if (!file.omitted) for (const line of lineDiff(string(file, 'before'), string(file, 'after'))) { if (line.kind === 'add') added++; else if (line.kind === 'del') removed++; }
    return { added, removed };
  }, [diff]);
  const accepted = acceptedCount(parts), leftOut = parts.filter((p) => p.label === 'Left out').length, bare = notReviewed(parts);
  const build = view.kind === 'build';
  return (
    <section className={`card${showing ? ' showing' : ''}${checked ? ' checked' : ''}${asking ? ' returning' : ''}`} aria-label="Result">
      <div className="card-head"><h2 className="card-title">Result</h2><span className="card-end"><span>{fmtWhen(view.at)}</span></span></div>
      {earlier && <p className="card-text">This is the last result. The changes you asked for after it were not made.</p>}
      <dl className="facts">
        {view.branch && (
          <div className="wide">
            <dt><Hint about="A new local branch in your project. Nothing was pushed and your working folder is unchanged.">Branch</Hint></dt>
            <dd>
              <code><Path>{view.branch}</Path></code>
              <CopyButton name="Copy branch name" text={view.branch} said="Branch name copied" setError={setError} />
            </dd>
          </div>
        )}
        {(parts.length > 1 || bare > 0 || leftOut > 0) && <div><dt>Parts</dt><dd>{accepted} {build ? 'accepted' : 'written'}{bare > 0 && <State kind="warn">{bare} not reviewed</State>}{leftOut > 0 && <State kind="fail">{leftOut} left out</State>}</dd></div>}
        {build && <ChecksFact checks={view.checks} tested={view.tested} open={checked} toggle={() => setChecked(!checked)} list={checkList} />}
        {build && lost && <div><dt>Changes</dt><dd><NotLoaded again={load}>Not loaded</NotLoaded></dd></div>}
        {build && diff && (
          <div>
            <dt>Changes</dt>
            <dd>
              <span>{diff.files.length + diff.omitted} {diff.files.length + diff.omitted === 1 ? 'file' : 'files'}</span>
              {lines.added > 0 && <span className="num plus" aria-hidden="true">+{lines.added}</span>}{lines.removed > 0 && <span className="num minus" aria-hidden="true">-{lines.removed}</span>}
              <span className="sr-only">{lines.added} {lines.added === 1 ? 'line' : 'lines'} added, {lines.removed} removed</span>
            </dd>
          </div>
        )}
      </dl>
      <CheckList checks={view.checks} id={checkList} />
      <div className="summary">
        <div className="entry-head"><SeatCode id={view.leadId} /><span className="entry-author">{seatName(state, view.leadId, 'Lead')}</span><span className="tag">Lead</span></div>
        <Markdown text={view.text} />
      </div>
      {(!ended || (build && diff)) && (
        <div className="card-actions first">
          {!ended && close}
          {!ended && <button type="button" className="button" ref={request} {...press(!!switching, () => setAsking(true))}>Request changes</button>}
          {build && diff && (
            <button type="button" className={`button${showing ? '' : ' primary'}`} aria-expanded={showing} aria-controls={changes} onClick={() => setShowing(!showing)}>
              {showing ? 'Hide changes' : 'View changes'}
            </button>
          )}
        </div>
      )}
      {asking && <CommentBox action="Request changes" off={!!switching} draft={'changes:' + string(result, 'id')} field={field} cancel={() => setAsking(false)}
        send={(comment) => act('result_request_changes', { comment }).then(() => setAsking(false))} fail={(cause) => setError(failure(cause))} />}
      <div className="changes" id={changes}>{showing && diff && <DiffView files={diff.files} omittedFiles={diff.omitted} />}</div>
    </section>
  );
}

// Fills the new-room form. `by` is the button that was pressed.
export type StartBuild = (goal: string, team: { team: TeamSeat[]; lead: number }, by: HTMLElement) => void;
// The owner can ask the debate one more round, or carry its summary into a new room that plans and builds.
function DebateCard({ room, state, result, act, fail, close, ended, earlier, startBuild }: { room: RecordData; state: Snapshot; result: RecordData;
  act: Act; fail: (cause: unknown) => void; close: ReactNode; ended: boolean; earlier: boolean;
  startBuild?: StartBuild }) {
  const [writing, setAsking] = useKept('asking:' + string(result, 'id'), false), asking = writing && !ended, { field, opener: more } = useInPlace<HTMLTextAreaElement>(asking);
  const roomId = string(room, 'id'), base = resultView(state, room, result, undefined, undefined), [switching] = useKept('room:' + roomId, '');
  const seatIds = state.seats.filter((s) => s.roomId === roomId && s.role !== 'observer').map((s) => string(s, 'id'));
  const view = debateView(result, base.text, base.leadId, seatIds, (id) => seatName(state, id));
  const goal = roomGoal(room);
  return (
    <DebateResult view={view} tag={(id) => (guestOf(state, room, id) ? 'Guest' : '')} returning={asking} note={earlier ? 'This is the last result. The round you asked for after it was not finished.' : ''}
      actions={!ended && (
        <>
          {close}
          {startBuild && <button type="button" className="button" onClick={(event) => startBuild(buildGoal(goal, view.text), roomTeam(state, room), event.currentTarget)}>Start a build room</button>}
          <button type="button" className="button" ref={more} {...press(!!switching, () => setAsking(true))}>One more round</button>
        </>
      )}>
      {asking && <CommentBox action="Ask" label="Your follow-up question" off={!!switching} draft={'changes:' + string(result, 'id')} field={field} cancel={() => setAsking(false)}
        send={(question) => act('result_request_changes', { comment: question }).then(() => setAsking(false))} fail={fail} />}
    </DebateResult>
  );
}

// Send turns red only once there is a message to send, so a room page has one red action at a time.
function Say({ roomId, from, send }: { roomId: string; from: string; send: (text: string) => Promise<void> }) {
  const [text, setText] = useKept('say:' + roomId, ''), [busy, setBusy] = useKept('saying:' + roomId, false), [error, setError] = useOwnError(from), tip = useId(), field = useRef<HTMLTextAreaElement>(null);
  // The field grows with its message, up to a few lines.
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight + 2, 160) + 'px';
  }, [text]);
  // The box empties at once, so the next message can be typed while this one is sent. One that was not sent comes back, with the reason.
  const submit = () => {
    const message = text.trim();
    if (!message || busy) return;
    setBusy(true);
    setError('');
    setText('');
    send(message).catch((cause: unknown) => {
      setText((since) => [message, since].filter(Boolean).join('\n'));
      setError(failure(cause));
    }).finally(() => setBusy(false));
  };
  return (
    <div className="say">
      {error && <ErrorBar dismiss={() => setError('')}>{error}</ErrorBar>}
      <div className="say-inner">
        <textarea ref={field} rows={1} aria-label="Message the team" placeholder="Message the team" value={text} {...tipProps(tip, { up: true })}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={sendKey(submit)} />
        <TipBox id={tip}>The agents read it before their next step.</TipBox>
        <button type="button" className={`button${text.trim() ? ' primary' : ''}`} aria-busy={busy || undefined} {...press(busy || !text.trim(), submit)}>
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
function LimitsDialog({ room, save, close }: { room: RecordData; save: (policy: RecordData, taken: () => void) => Promise<unknown>; close: () => void }) {
  // Only what is changed here is kept and sent, so a limit that is changed in another window meanwhile stays as it is there.
  const limits = roomLimits(room), longest = limits.maxDurationMs ?? 0, [typed, setTyped] = useState<{ turn?: string; request?: string; duration?: number }>({});
  const minutes = { turn: typed.turn ?? String(limits.turn), request: typed.request ?? String(limits.request) }, duration = typed.duration ?? longest;
  const [bad, setBad] = useState<string[]>([]), [error, setError] = useOwnError(pageName(room), true), [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null), fields = useRef<Record<string, HTMLInputElement | null>>({}), id = useId();
  useEffect(() => {
    dialog.current?.showModal();
    fields.current.turn?.focus();
    fields.current.turn?.select();
  }, []);
  const edited = MINUTE_LIMITS.filter(({ key }) => Number(minutes[key]) !== limits[key]), changed = edited.length > 0 || duration !== longest;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy || !changed) return;
    const wrong = edited.filter(({ key, max }) => {
      const value = Number(minutes[key]);
      return !minutes[key].trim() || !Number.isInteger(value) || value < 1 || value > max;
    }).map(({ key }) => key);
    setBad(wrong);
    if (wrong.length) return fields.current[wrong[0]!]?.focus();
    setBusy(true);
    setError('');
    // It closes as soon as they are saved, because it covers the bar that says when the page is out of date.
    save(limitsPolicy({ ...Object.fromEntries(edited.map(({ key }) => [key, Number(minutes[key])])), ...(duration !== longest ? { maxDurationMs: duration || null } : {}) }), () => dialog.current?.close())
      .catch((cause: unknown) => setError(failure(cause))).finally(() => setBusy(false));
  };
  return (
    // While they are saved it stays open, as Cancel rests: a second Escape comes without a `cancel` to refuse, so the key itself is held back.
    <dialog className="ask limits" ref={dialog} aria-labelledby={id} onClose={close} onCancel={(event) => { if (busy) event.preventDefault(); }}
      onKeyDown={(event) => { if (busy && event.key === 'Escape') event.preventDefault(); }}>
      <form onSubmit={submit} noValidate>
        <h2 className="card-title" id={id}>Limits</h2>
        <ul className="rows">
          {MINUTE_LIMITS.map(({ key, label, max, about }) => (
            <li className="set-row" key={key}>
              <span className="set-name"><Hint id={id + key} up about={about}>{label}</Hint></span>
              <span className="unit">
                <input ref={(node) => { fields.current[key] = node; }} type="number" inputMode="numeric" min={1} max={max} value={minutes[key]} readOnly={busy}
                  aria-labelledby={`${id}${key} ${id}${key}unit`} aria-invalid={bad.includes(key) || undefined} aria-describedby={bad.includes(key) ? id + key + 'error' : undefined}
                  onChange={(event) => { setTyped({ ...typed, [key]: event.target.value }); setBad(bad.filter((k) => k !== key)); }} />
                <span aria-hidden="true">min</span><span className="sr-only" id={id + key + 'unit'}>minutes</span>
              </span>
              {bad.includes(key) && <p className="field-error" id={id + key + 'error'} role="alert"><State kind="fail">Enter 1 to {max} minutes</State></p>}
            </li>
          ))}
          <li className="set-row">
            <span className="set-name">
              <Hint id={id + 'room'} up about="A room that runs this long stops and waits for you. The time counts from when the room started.">Room time limit</Hint>
            </span>
            <select aria-labelledby={id + 'room'} value={duration} disabled={busy} onChange={(event) => setTyped({ ...typed, duration: Number(event.target.value) })}>
              <option value={0}>Off</option>
              {durationChoices(limits.maxDurationMs).map(([ms, label]) => <option key={ms} value={ms}>{label}</option>)}
            </select>
          </li>
        </ul>
        {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
        <div className="ask-actions">
          <button type="button" className="button" {...press(busy, () => dialog.current?.close())}>Cancel</button>
          <button type="submit" className="button primary" aria-disabled={busy || !changed || undefined} aria-busy={busy || undefined}>Save</button>
        </div>
      </form>
    </dialog>
  );
}

// A section that is folded away: its label, what it says while it is closed, what it holds, and how much of that waits for the owner.
type Fold = [string, string, ReactNode, number?];
// How an error that comes after its page was left names the room.
const pageName = (room: RecordData) => 'Room ' + shortId(string(room, 'id'));

export function RoomPage({ room, state, run, read, wide, back, loadEarlier, startBuild }: { room: RecordData; state: Snapshot; run: Run; read: Run; wide: boolean; back?: ReactNode;
  loadEarlier: () => Promise<void>; startBuild?: StartBuild }) {
  const now = useNow(5000), roomId = string(room, 'id');
  // The command that starts, stops or closes the whole room. One runs at a time.
  const [limiting, setLimiting] = useState(false), [switching, setSwitching] = useKept('room:' + roomId, ''), setError = usePageError(pageName(room));
  const [exporting] = useKept('export:' + roomId, false), off = !!switching || exporting;
  const { tell, element: toldLine } = useTold(), confirm = useConfirm(), page = useRef<HTMLDivElement>(null);
  // People shows once the room is shared. Share room opens it, with the invite form, for a room that is not shared yet. While sharing
  // is off, and in a room that has ended, there is no such form.
  const invites = canShare(room) && !!sharedAddress(state), [wanted, setInviting] = useKept('inviting:' + roomId, false), inviting = wanted && invites;
  const [sharing, setSharing] = useState(0), peopleFold = useRef<HTMLDetailsElement>(null);
  // Each press counts, so it opens again a fold that was closed with the form in it.
  useEffect(() => {
    if (!sharing || !peopleFold.current) return;
    // The fold opens first: a field in a closed fold cannot take the focus. With no form it goes to the words that say why.
    peopleFold.current.open = true;
    (peopleFold.current.querySelector<HTMLElement>('.invite input') ?? peopleFold.current.querySelector<HTMLElement>('.people-top .hint'))?.focus();
  }, [sharing]);
  // A form that was left open there, or a code that is shown only once, is in sight when its page is opened again, without the focus.
  const [adding] = useKept('sharing:' + roomId, false), [code] = useKept<RecordData | undefined>('code:' + roomId, undefined);
  useEffect(() => {
    if (peopleFold.current && (inviting || adding || codeShown(state, room, code, now))) peopleFold.current.open = true;
  }, []);
  const con = conductorOf(state, roomId), plan = planOf(state, con), result = resultOf(state, roomId);
  const s = roomState(state, room, now), stage = string(con ?? {}, 'stage', 'start');
  const parts = plan ? partViews(state, room, plan, con, now) : [];
  const team = teamOf(state, room, now);
  const seats: SeatBook = { name: (id) => seatName(state, id), tag: (id) => (guestOf(state, room, id) ? 'Guest' : '') };
  // The state carries a room's latest events only. A long build moves the discussion out of them, so it is kept once read,
  // and a room opened later reads back to it, one page at a time.
  const inState = discussion(state, roomId), firstSeq = num(roomEvents(state, roomId)[0] ?? {}, 'seq') ?? 1, found = inState.rounds;
  const [kept, setKept] = useState(inState), [lost, setLost] = useState(false), asked = useRef(new Set<number>());
  const readBack = () => loadEarlier().then(() => setLost(false), () => setLost(true));
  const talk = found ? inState : kept, count = inState.entries.length;
  useEffect(() => {
    if (found) setKept(discussion(state, roomId));
    else if (!kept.rounds && firstSeq > 1 && !asked.current.has(firstSeq)) {
      asked.current.add(firstSeq);
      void readBack();
    }
    // The discussion is read again only when its own events change, not on every refresh of the room.
  }, [found, count, firstSeq, kept.rounds, roomId]);
  const requests = s.ended ? [] : pendingPermissions(state, now, roomId), contexts = s.ended ? [] : pendingContexts(state, now, roomId);
  const blocked = string(isRecord(con?.blocked) ? con.blocked : {}, 'reason'), held = isRecord(con?.hold);
  const goal = roomGoal(room), title = roomTitle(room), folder = string(room, 'projectDir');
  const codes = useMemo(() => seatCodes(state.seats.filter((seat) => seat.roomId === roomId)), [state.seats, roomId]);
  const answer = s.type === 'answer', debate = s.type === 'debate', opener = openerOf(state, roomId), why = closedReason(state, room);
  const fail = (cause: unknown) => setError(failure(cause));
  const act: Act = (command, args = {}, taken) => { setError(''); return run(command, { roomId, ...args }, taken); };
  // An answer to a request goes out as it is, without the room.
  const decide: Run = (...asked) => { setError(''); return run(...asked); };
  const lifecycle = (command: string) => {
    setSwitching(command);
    void act(command).catch(fail).finally(() => setSwitching(''));
  };
  const last = s.running ? 'Stop and close' : 'Close room';
  // Closing a room asks in one modal dialog. The focus returns to what opened it.
  const ask = (by: HTMLElement | null) => confirm.ask({ question: closeQuestion(s, plan, result), label: last, run: () => lifecycle('room_close') }, by ?? menuButton());
  const close = <button type="button" className="button" aria-busy={switching === 'room_close' || undefined} {...press(off, (event) => ask(event.currentTarget))}>Close room</button>;
  const share = peopleOf(state, room, now), showPeople = share.shared || sharing > 0 || inviting;
  const copyLink = () => {
    const url = new URL(window.location.href);
    url.search = '?room=' + encodeURIComponent(roomId);
    setError('');
    void copyText(url.toString(), 'The link was not copied. You can copy it from the address bar.').then(() => tell('Room link copied'), fail);
  };
  const menuButton = () => document.querySelector<HTMLElement>('.menu-host > .icon-button');
  const woken = wokenChats(state, roomId), tools = s.ended ? [] : allowedTools(state, roomId);
  // A discussion, plan or result turn whose agent has not confirmed its stop gets the same two controls as a part's row.
  const stops = unstopped(state, roomId, con);
  const partAct = (command: string, args: RecordData) => act(command, args).then(() => { if (PART_DONE[command]) tell(PART_DONE[command]); }, fail);
  const waitingPlan = !s.ended && stage === 'approval' && plan?.status === 'proposed';
  const ready = stage === 'done', done = !!result && (ready || s.ended), earlier = done && !ready, working = ['work', 'summary'].includes(stage) && !!plan;
  const lines = s.ended ? [] : writing(state, roomId, stage === 'plan' ? 'is writing the plan' : stage === 'summary' ? (debate ? 'is writing the summary' : 'is writing the result')
    : stage === 'signoff' ? 'is checking the summary' : stage === 'revise' ? 'is revising the summary' : 'is writing');
  const planFold: Fold | undefined = plan && [
    'Plan', planMeta(plan), <><Markdown text={string(plan, 'summary')} /><Checks plan={plan} /></>];
  // P5: a guest's agent that was left out of a round is said once, as a quiet line with the discussion. The room goes on without it.
  const leftOut = skipLines(state.seatSkips.filter((k) => k.roomId === roomId), plan ? objects(plan, 'parts') : []).talk;
  const skipped = leftOut.length > 0 && <div className="skips">{leftOut.map((text) => <p key={text} className="quiet-line">{text}</p>)}</div>;
  const unread = lost && !talk.rounds && <NotLoaded again={readBack}>The discussion did not load</NotLoaded>;
  const talkFold: Fold | undefined = talk.entries.length || leftOut.length || unread
    ? ['Discussion', unread ? 'Not loaded' : talkMeta(talk), <>{unread || <Entries entries={talk.entries} />}{skipped}</>] : undefined;
  // An agent of a part can still have to be stopped once the part is done.
  const partsFold: Fold | undefined = plan && parts.length
    ? ['Parts', partsMeta(parts, ready, answer), <PartRows parts={parts} seats={seats} mode={ready ? 'done' : 'work'} act={partAct} ask={confirm.ask} answer={answer} room={roomId} />,
      parts.filter((part) => part.stop || part.confirm).length] : undefined;
  const focal = done ? 'result' : s.ended ? (plan ? 'folds' : 'talk') : working ? 'parts' : waitingPlan ? 'plan' : 'talk';
  const folds = (focal === 'result' ? [partsFold, planFold, talkFold] : focal === 'parts' ? [planFold, talkFold] : focal === 'plan' ? [talkFold]
    : focal === 'folds' ? [partsFold, planFold, talkFold] : []).filter((f): f is Fold => !!f);
  const speaks = !s.ended && string(room, 'lifecycle') === 'active' && ['start', 'discuss1', 'discuss2', 'more', 'plan', 'work'].includes(stage);
  // The room's state, the cards and the people that wait for the owner, and the parts that are done.
  useNews(() => [s.requests > 0 ? `${s.label}, ${requestsLabel(s.requests)}` : s.label,
    ...[...(page.current?.querySelectorAll('.card.needs .card-title') ?? [])].map((title) => title.textContent ?? ''),
    ...share.people.filter((p) => p.pending).map((p) => p.name + ' needs you'), ...(focal === 'parts' ? [partsMeta(parts, false, answer)] : [])], tell);
  return (
    <SeatCodes.Provider value={codes}>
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
                  <button type="button" className="button small" aria-busy={['room_pause', 'room_resume'].includes(switching) || undefined} {...press(!!switching, () => lifecycle(s.running ? 'room_pause' : 'room_resume'))}>
                    {s.running ? <><Pause size={12} strokeWidth={2.2} aria-hidden="true" />Pause</> : 'Resume'}
                  </button>
                )}
                <RoomMenu busy={switching === 'room_close'} items={[
                  ...(folder ? [{ label: 'Open folder', icon: <Folder size={14} aria-hidden="true" />, run: () => { setError(''); void read('room_folder_open', { roomId }).catch((cause: unknown) => setError('The folder did not open. ' + failure(cause))); } }] : []),
                  { label: 'Copy room link', icon: <Copy size={14} aria-hidden="true" />, run: copyLink },
                  ...(canShare(room) ? [{ label: 'Share room', icon: <UserPlus size={14} aria-hidden="true" />, run: () => { setSharing((n) => n + 1); if (invites) setInviting(true); } }] : []),
                  ...(s.ended ? [] : [{ label: 'Limits', icon: <Timer size={14} aria-hidden="true" />, run: () => setLimiting(true) }]),
                  // Shown only while a chat is woken by this room: the owner allowed it in a request, and this takes it back.
                  ...woken.map((chat) => ({ label: `Stop waking ${chat.name}`, icon: <BellOff size={14} aria-hidden="true" />,
                    run: () => void act('seat_detach', { seatId: chat.seatId }).then(() => tell(`${chat.name} is no longer woken`), fail) })),
                  ...(s.ended ? [] : [null, { label: last, icon: <Square size={14} aria-hidden="true" />, off, run: () => ask(null) }]),
                ]} />
                {toldLine}
              </div>
            </div>
            <Goal title={title} goal={goal} />
            {folder && <p className="rp-folder"><Folder size={13} aria-hidden="true" /><code><Path>{folder}</Path></code></p>}
            {why && <p className="quiet-line closed-why">{why}</p>}
            {opener && <p className="rp-folder"><MessageSquare size={13} aria-hidden="true" /><span>Opened from {opener}</span></p>}
          </header>
          <Band team={team} s={s} wide={wide} />
          {stops.length > 0 && (
            <section className="stops" aria-label="Agents that have not confirmed a stop">
              {stops.map((line) => (
                <div key={line.id} className="stop-line" role="group" aria-label={line.name}>
                  <State kind="warn">{line.label}</State>
                  {line.stop && <RowAction on={line.id} label="Stop agent" about="Ends this agent's process on this computer." run={() => partAct('managed_stop', { turnId: line.id })} />}
                  {line.confirm && <AskAction on={line.id} label="Confirm stopped" primary question={confirmQuestion(line.name)} ask={confirm.ask}
                    run={() => partAct('stop_confirm', { turnId: line.id, confirm: true })} />}
                </div>
              ))}
            </section>
          )}
          {blocked && !s.ended && (
            <section className="card needs" aria-label="Room stopped">
              <div className="card-head"><h2 className="card-title">Room stopped</h2></div>
              <div className="card-actions">
                <p className="card-text start">{blocked}</p>
                <button type="button" className="button primary" aria-busy={switching === 'conductor_retry' || undefined} {...press(!!switching, () => { tell('Trying again'); lifecycle('conductor_retry'); })}>Try again</button>
              </div>
            </section>
          )}
          {held && !s.ended && <HoldCard roomId={roomId} planId={string(plan ?? {}, 'id')} parts={parts} act={act} fail={fail} close={close} />}
          {waitingPlan && <PlanCard key={string(plan, 'id')} room={room} plan={plan} parts={parts} state={state} seats={seats} paused={s.kind === 'paused'} act={act} setError={setError} />}
          {requests.map((p) => <RequestCard key={string(p, 'id')} permission={p} view={requestView(state, room, p, parts, con)} run={decide} fail={fail} />)}
          {contexts.map((request) => <ContextCard key={string(request, 'id')} view={contextView(state, request)} run={decide} read={read} fail={fail} />)}
          {focal === 'talk' && (
            <section aria-label="Discussion">
              <div className="block-head">
                <h2 className="section-label">Discussion</h2>
                <span className="fold-meta">{stage === 'discuss1' ? `Round 1 of ${s.rounds}` : stage === 'discuss2' ? 'Round 2 of 2' : stage === 'more' ? 'Follow-up round'
                  : talk.entries.length ? talkMeta(talk) : s.rounds === 0 ? 'No discussion' : ''}</span>
              </div>
              {unread || <Entries entries={talk.entries} />}
              {skipped}
              {lines.length > 0 && (
                <div className="round">{lines.map((line) => <State key={line.id} kind="live" extra={line.since ? <Since since={line.since} /> : undefined}>{line.label}</State>)}</div>
              )}
            </section>
          )}
          {focal === 'parts' && (
            <section aria-label="Parts">
              <div className="block-head"><h2 className="section-label">Parts</h2><span className="fold-meta">{partsMeta(parts, false, answer)}</span></div>
              <PartRows parts={parts} seats={seats} mode="work" act={partAct} ask={confirm.ask} carry={!blocked} answer={answer} room={roomId} />
              {stage === 'summary' && lines.length > 0 && (
                <div className="round">{lines.map((line) => <State key={line.id} kind="live" extra={line.since ? <Since since={line.since} /> : undefined}>{line.label}</State>)}</div>
              )}
            </section>
          )}
          {focal === 'result' && debate && (
            <DebateCard key={string(result!, 'id')} room={room} state={state} result={result!} act={act} fail={fail} close={close} ended={s.ended} earlier={earlier} startBuild={startBuild} />
          )}
          {focal === 'result' && !debate && (
            <ResultCard key={string(result!, 'id')} room={room} state={state} result={result!} plan={earlier ? undefined : plan} con={con} parts={earlier ? [] : parts} read={read} act={act} setError={setError}
              close={close} ended={s.ended} earlier={earlier} />
          )}
          {(folds.length > 0 || showPeople || tools.length > 0) && (
            <div className="folds">
              {folds.map(([label, meta, body, waits = 0]) => (
                <details className="fold" key={label}>
                  <summary><Chev /><span className="section-label">{label}</span>{waits > 0 && <State kind="needs">{requestsLabel(waits)}</State>}<span className="fold-meta">{counts(meta)}</span></summary>
                  <div className="fold-body">{body}</div>
                </details>
              ))}
              {showPeople && (
                <details className="fold" ref={peopleFold}>
                  <summary><Chev /><span className="section-label">People</span>{share.waiting > 0 && <State kind="needs">{requestsLabel(share.waiting)}</State>}<span className="fold-meta">{counts(share.meta)}</span></summary>
                  <div className="fold-body"><People room={room} state={state} run={run} read={read} inviting={inviting} setInviting={setInviting} ask={confirm.ask} tell={tell} setError={setError} /></div>
                </details>
              )}
              {/* What "Always allow in this room" allowed: the engine grants these itself until the owner forgets one. */}
              {tools.length > 0 && (
                <details className="fold">
                  <summary><Chev /><span className="section-label">Allowed tools</span><span className="fold-meta">{toolsMeta(tools.length)}</span></summary>
                  <div className="fold-body">
                    <ul className="rows">
                      {tools.map((tool) => (
                        <li key={tool.id} className="set-row tool-row">
                          <span className="set-name"><code>{tool.tool}</code><span className="muted">{tool.agent}</span></span>
                          <span className="act" role="group" aria-label={`${tool.tool}, ${tool.agent}`}>
                            <RowAction on={tool.id} label="Forget" about="The next request for this tool waits for you again."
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
      {speaks && <Say roomId={roomId} from={pageName(room)} send={(text) => run('room_barge_in', { roomId, text }).then(() => tell('Message sent'))} />}
      {limiting && (
        <LimitsDialog room={room} save={(policy, taken) => act('policy_update', { policy }, taken).then(() => tell('Limits saved'))}
          close={() => { setLimiting(false); menuButton()?.focus(); }} />
      )}
      {confirm.element}
    </SeatCodes.Provider>
  );
}
