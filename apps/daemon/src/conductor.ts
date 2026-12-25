import { randomUUID } from 'node:crypto';
import {
  ConveroomError,
  ENDED_ROOMS,
  requiredString,
  reviewKindOf,
  type Actor,
  type Conductor,
  type Core,
  type PartState,
  type Plan,
  type PlanPart,
  type Review,
  type ReviewKind,
  type Room,
  type Seat,
  type ToolArgs,
  type Turn,
} from '../../../packages/shared/src/contracts.js';
import { authority } from '../../../packages/core/src/audit.js';
import { planOrder as order, planTaskId as taskId } from '../../../packages/core/src/conductor.js';
import { ignoredPaths } from '../../../packages/workspace/src/checkpoints.js';
import { RESERVING_ATTEMPTS, type Attempt } from '../../../packages/workspace/src/index.js';

// V2: the build half of the conductor. Once the owner has approved a build plan, this turns its parts into tasks and drives each
// through the existing coding commands: claim, coding turn, submit, checks, review, rework, then one candidate and one branch.
// It sends those commands as the room owner, whose approval of the plan covers them, and never shows them to the owner.
const ENDED = ['completed', 'failed', 'cancelled', 'uncertain'];
const SETTLED = ['accepted', 'unresolved', 'waiting'];
const RUNTIME = { principalId: 'runtime' };
// A profile needs one command; this one stands in when the plan has no checks, and the result then says "not tested".
const NO_CHECK = { executable: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 5000 };
// A clone starts without these, and an agent that installs or builds in it creates them; they are never part of a submission.
const GENERATED = ['node_modules', 'dist', 'build', 'out', '.next', 'coverage', 'target', '.venv', '__pycache__'];
const tail = (text: unknown, n = 1500) => String(text ?? '').trim().slice(-n);
// How often an open room's clones are looked at, how close to its end a lease is renewed, and for how long.
const HOLD_EVERY_MS = 5000, HOLD_BELOW_MS = 600000, HOLD_FOR_MS = 1800000;
const REWORK = 'Rework your part. This folder already holds the change that was rejected; change it as the review notes below ask.';
const UNCERTAIN = 'Converoom stopped while a build step was running, so it is not known whether that step finished. Try again runs it again.';
const CUT_SHORT = 'Converoom stopped while its agent was working on this part.', NOT_BEGUN = 'Converoom stopped before its agent had begun this part.';
const LOCKED = ['quarantined', 'uncertain'];
// A part accepted with no agent's verdict on it.
const NOT_REVIEWED = { status: 'accepted', unreviewed: true, review: 'none' } as const;
const KINDS: ReviewKind[] = ['diff', 'account', 'stand-in', 'none'];
const REVIEWED: Record<ReviewKind, string> = { diff: 'reviewed by reading the change', account: 'reviewed on the builder\'s account',
  'stand-in': 'reviewed by a stand-in', none: 'not reviewed' };
// The combined review's reason and the commit message are built from what each part's record says, not written by an agent.
function reviewFacts(plan: Plan, con: Conductor) {
  const kinds = plan.parts.map((p) => reviewKindOf(con.parts[p.id]!)).filter((k): k is ReviewKind => !!k);
  const left = plan.parts.filter((p) => con.parts[p.id]!.status === 'unresolved').length;
  return `${kinds.length} of ${plan.parts.length} ${plan.parts.length === 1 ? 'part' : 'parts'} accepted: ` + KINDS.filter((k) => kinds.includes(k))
    .map((k) => `${kinds.filter((v) => v === k).length} ${REVIEWED[k]}`).join(', ') + '.' + (left ? ` ${left} left out.` : '') +
    (con.exportAnyway ? ' The owner chose to make the branch without a review of every part.' : '') +
    (plan.checks.length ? ' The combined checks passed.' : ' The plan has no checks, so the result is not tested.');
}
function commitMessage(title: string, plan: Plan, con: Conductor) {
  return [title, '', 'Parts and how each was reviewed:', ...plan.parts.map((p) => {
    const kind = reviewKindOf(con.parts[p.id]!);
    return `- ${p.title}: ${kind ? REVIEWED[kind] : 'left out'}`;
  }), ...(con.exportAnyway ? ['', 'The owner made this branch without a review of every part.'] : [])].join('\n').slice(0, 4000);
}

export function mountBuild(core: Core, workspace: { stopped(attemptId: string): boolean }) {
  const { store } = core, kit = core.conductor;
  // Rooms with a step under way, closed rooms with no clone left to release, releases that were refused, and when each open room's clones were last looked at.
  const working = new Set<string>(), swept = new Set<string>(), refused = new Set<string>(), held = new Map<string, number>();
  let stopped = false;
  const get = <T>(kind: string, id?: string) => (id ? store.get<T>(kind, id) : undefined);
  const save = (roomId: string, change: (con: Conductor) => Conductor) => store.transaction(() => {
    const con = store.get<Conductor>('conductor', roomId)!;
    store.put('conductor', roomId, change(con));
  });
  // Whatever is recorded for a part also answers the owner's Carry on.
  const setPart = (r: Room, part: PlanPart, next: Partial<PartState>) => {
    save(r.id, (con) => {
      const { again: _answered, ...state } = con.parts[part.id]!;
      return { ...con, parts: { ...con.parts, [part.id]: { ...state, ...next } } };
    });
    if (next.status) authority(store, RUNTIME, store.get<Room>('room', r.id)!, 'part.status', { partId: part.id, title: part.title, status: next.status,
      ...(next.note ? { note: next.note } : {}) });
  };

  async function step(roomId: string): Promise<void> {
    const r = store.get<Room>('room', roomId), con = get<Conductor>('conductor', roomId), plan = get<Plan>('plan', con?.planId);
    if (!r || r.flow !== 2 || r.lifecycle !== 'active' || !con || con.blocked || con.hold || con.stage !== 'work' || !plan || plan.kind !== 'build' || !r.repoId) return;
    const owner: Actor = { kind: 'human', principalId: con.by, ownerId: r.ownerId };
    // The owner can pause or close the room while a clone or a check run is under way. No command starts in a room that is not running,
    // and nothing is recorded after one in a room closed meanwhile. A command that ended while the room was paused is recorded, so the
    // step is whole up to there; drive() takes the refusal for a cut step, and the next step picks the part up where its record stands.
    const running = (starting: boolean) => {
      const lifecycle = store.get<Room>('room', r.id)!.lifecycle;
      if (ENDED_ROOMS.includes(lifecycle) || (starting && lifecycle !== 'active')) throw new ConveroomError('inactive', 'The room is not running', 409);
    };
    // P3: a command's key names the room, the plan version, the owner's restarts of a stopped step, and the step with the part and
    // attempt it is for. A step cut short by a restart sends the same key again and gets the result the command recorded, so nothing
    // is done twice. One still running when Converoom stopped answers uncertain_command, and the room stops for the owner. Try again
    // counts as a restart, so a command that failed runs again then instead of returning its failure.
    const call = async <T = ToolArgs>(name: string, args: ToolArgs, step: string) => {
      running(true);
      const out = await core.dispatch(owner, name, { roomId: r.id, ...args, clientKey: ['conductor', r.id, plan.version, con.retried ?? 0, step].join(':') }) as T;
      running(false);
      return out;
    };
    const seatOf = (part: PlanPart, state: PartState) => get<Seat>('seat', state.seatId ?? part.ownerSeatId);
    const others = plan.parts.length > 1 ? ' The other parts of the plan are built by other agents at the same time; leave their files alone.' : '';
    const code = (part: PlanPart, state: PartState, attemptId: string, lead: string) => kit.ask(store.get<Conductor>('conductor', r.id)!, r, seatOf(part, state),
      `${lead} Part "${part.title}" of the approved plan: ${part.detail}\nYou work in your own copy of the project, in this folder. ` +
      `Change only these paths: ${part.paths.join(', ')}.${others} When the part is done, answer with a short account of what you changed and how you checked it.`,
      {}, { attemptId });
    // P5: a reviewer of another owner is never sent the change. It judges the builder's account against the plan, and when it is left
    // out, one of the room owner's own agents that neither built the part nor reviews it stands in, once.
    const visiting = (s?: Seat) => !!s && s.ownerId !== r.ownerId;
    const reviewerOf = (part: PlanPart, state: PartState) => get<Seat>('seat', state.reviewSeatId ?? part.reviewerSeatId);
    const reviewing = (part: PlanPart) => `the review of part "${part.title}"`;
    const standIn = (part: PlanPart, state: PartState) => (state.reviewSeatId || !visiting(get<Seat>('seat', part.reviewerSeatId)) ? undefined
      : store.list<Seat>('seat', { roomId: r.id }).find((s) => s.ownerId === r.ownerId && s.mode === 'managed' && s.status !== 'left' && s.role !== 'observer' && s.consent &&
        ![part.ownerSeatId, part.reviewerSeatId, state.seatId].includes(s.id)));
    const review = (part: PlanPart, state: PartState) => {
      const reviewer = reviewerOf(part, state);
      return kit.ask(store.get<Conductor>('conductor', r.id)!, r, reviewer,
        `Review part "${part.title}" of the approved plan, built by ${seatOf(part, state)?.name ?? 'another agent'}. What it had to do: ${part.detail}\n` +
        (visiting(reviewer) ? 'The files stay on the room owner\'s computer, so you cannot read the change itself. Judge the builder\'s account of it in the recent messages ' +
          `against the plan. Its checks passed. The submission is manifestId ${state.manifestId}. `
          : `Read the change with the artefact_diff tool (roomId, manifestId ${state.manifestId}). Its checks passed. `) +
        'Then give your verdict with the review_verdict tool: roomId, that manifestId, verdict "accept" or "reject", and reason. ' +
        'Reject only for something that must change, and say exactly what. Answer with one line saying what you decided.', {}, {}, reviewing(part));
    };
    const verdictOn = (manifestId?: string) => store.list<Review>('review', { roomId: r.id }).filter((v) => v.manifestId === manifestId)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
    const ranIn = (attemptId: string) => store.list<Turn>('turn', { roomId: r.id }).some((t) => t.attemptId === attemptId && t.startedAt);
    // A clone made for the part that no turn has used yet is the one to build in. A claim that a stop cut short, or whose clone could not
    // be made, leaves that clone locked and the part claimed, so it is released before the part is claimed again.
    const claim = async (part: PlanPart, state: PartState, step: string, args: ToolArgs = {}) => {
      const id = taskId(plan, part.id), used = new Set(store.list<Turn>('turn', { roomId: r.id }).map((t) => t.attemptId));
      for (const at of store.list<Attempt>('attempt', { roomId: r.id, status: ['ready', ...LOCKED] }).filter((v) => v.taskId === id && !used.has(v.id))) {
        if (at.status === 'ready' && at.leaseExpiresAt > Date.now()) return at;
        await call('attempt_release', { attemptId: at.id, confirm: true, reason: 'No agent had begun in it' }, 'release-unused:' + at.id);
      }
      // A claim that finished before a stop answers with the clone it made then, which may have been released since.
      for (let key = step; ;) {
        const made = await call<Attempt>('task_claim', { taskId: id, seatId: seatOf(part, state)?.id, ...args }, key);
        if (get<Attempt>('attempt', made.id)?.status !== 'released') return made;
        key = `${step}:after:${made.id}`;
      }
    };
    // Opens the clone that this turn left locked again, with the work that is in it. False where it cannot be opened; a cut step is no such answer.
    const reopen = (at: Attempt, turnId?: string) => call('attempt_keep', { attemptId: at.id, confirm: true,
      reason: 'Its agent is confirmed stopped, so the work it had done is kept' }, `keep:${at.id}:${turnId}`).then(() => true, (e: unknown) => {
      if (e instanceof ConveroomError && ['inactive', 'uncertain_command'].includes(e.code)) throw e;
      return false;
    });

    if (!con.profileId) {
      const repo = store.get<{ path: string }>('repo', r.repoId)!;
      const ignored = await ignoredPaths(repo.path).catch(() => [] as string[]);
      const profile = await call<{ id: string }>('profile_register', { name: ('Plan ' + plan.version + ' · ' + r.title).slice(0, 120),
        scopePaths: [...new Set(plan.parts.flatMap((p) => p.paths))], generatedPaths: [...new Set([...GENERATED, ...ignored])].slice(0, 200),
        commands: plan.checks.length ? plan.checks : [NO_CHECK] }, 'profile');
      const carried = con.carried ?? [];
      await call('task_plan', { repoId: r.repoId, tasks: plan.parts.map((p) => ({ id: taskId(plan, p.id), title: p.title, acceptance: p.detail, scopePaths: p.paths,
        dependsOn: [...carried, ...p.dependsOn.map((d) => taskId(plan, d))], profileId: profile.id })) }, 'tasks');
      return save(r.id, (c) => ({ ...c, profileId: profile.id }));
    }

    for (const part of order(plan)) {
      const state = con.parts[part.id]!, reworks = Number(r.policy.maxReworks ?? 2);
      // A copy that stayed locked because its agent's stop was not confirmed is settled once that stop is, by the engine's proof
      // or the owner's word. It gets what a stop confirmed in time gives: the work of a part that waits is kept, so the part can
      // be carried on, and where that cannot be done, or the part was left out, the copy is released. Neither keeps its paths.
      if (state.status === 'waiting' || state.status === 'unresolved') {
        const copy = get<Attempt>('attempt', state.attemptId), last = get<Turn>('turn', state.turnId);
        if (!copy || !last?.stopConfirmed || refused.has(copy.id) || !LOCKED.includes(copy.status) || !workspace.stopped(copy.id)) continue;
        const begun = ranIn(copy.id), kept = state.status === 'waiting' && begun && await reopen(copy, last.id);
        const released = !kept && await call('attempt_release', { attemptId: copy.id, confirm: true,
          reason: state.status === 'waiting' ? 'Its agent is confirmed stopped, and its copy could not be opened again' : 'Its part was left out of the result' },
        'release:' + copy.id).then(() => true, (e: unknown) => {
            if (e instanceof ConveroomError && e.code === 'inactive') throw e;
            refused.add(copy.id);
            return false;
          });
        if (state.status === 'waiting' && (kept || released)) setPart(r, part, { note: !begun ? (last.cutShort ? NOT_BEGUN : 'Its agent is confirmed stopped before it had begun this part.')
          : (last.cutShort ? CUT_SHORT + ' ' : '') + (kept ? 'Its agent is confirmed stopped, and the work it had done is kept in its copy.'
            : 'Its agent is confirmed stopped. Its copy could not be opened again, so it was released.') });
        return;
      }
      // P3: a rework starts from the rejected submission, in a new clone that holds its files.
      const rework = async (reason: string) => {
        if (state.reworks >= reworks)
          return setPart(r, part, { status: 'unresolved', note: `Still not accepted after ${reworks} rework rounds. ${reason}`.slice(0, 600) });
        const attempt = await claim(part, state, `claim:${part.id}:rework${state.reworks + 1}`, { keepRejected: true });
        const turnId = code(part, state, attempt.id, REWORK);
        setPart(r, part, { attemptId: attempt.id, reworks: state.reworks + 1, unchanged: 0,
          ...(turnId ? { status: 'working', turnId } : { status: 'waiting', note: 'Its builder could not take the rework turn.' }) });
      };

      if (state.status === 'pending') {
        const deps = part.dependsOn.map((d) => con.parts[d]!.status);
        if (deps.some((s) => s === 'unresolved' || s === 'waiting')) {
          if (deps.some((s) => s === 'unresolved')) return setPart(r, part, { status: 'unresolved', note: 'A part it depends on was not finished.' });
          continue;
        }
        if (!deps.every((s) => s === 'accepted')) continue;
        // plan_submit refuses such a plan; nothing of the project is ever cloned for another owner's seat.
        if (visiting(seatOf(part, state))) return setPart(r, part, { status: 'unresolved', note: 'Its builder belongs to another person, and building stays on this computer.' });
        const attempt = await claim(part, state, 'claim:' + part.id);
        const turnId = code(part, state, attempt.id, 'Build your part.');
        return setPart(r, part, turnId ? { status: 'working', attemptId: attempt.id, turnId }
          : { status: 'waiting', attemptId: attempt.id, note: 'Its builder could not take the turn.' });
      }

      if (state.status === 'working') {
        const turn = get<Turn & { failure?: string }>('turn', state.turnId), attempt = get<Attempt>('attempt', state.attemptId);
        const rejected = state.manifestId !== undefined && verdictOn(state.manifestId)?.verdict === 'reject', reseed = rejected ? { keepRejected: true } : {};
        // The builder was stopped before its part was done: by the room's pause, or for a reason the owner answered with Carry on. It goes on in
        // the same clone, which holds what it had done; one locked after an agent had worked in it is opened again first. A clone no agent had
        // begun in, or that cannot be opened, is released, and the part starts in a fresh one.
        const resume = async (word: string) => {
          const start = rejected ? REWORK : 'Build your part.';
          let copy = attempt;
          if (copy && LOCKED.includes(copy.status)) {
            if (!workspace.stopped(copy.id)) return setPart(r, part, { status: 'waiting', note: 'Its agent is not confirmed stopped, so its copy is still locked.' });
            if (ranIn(copy.id) && await reopen(copy, state.turnId)) copy = get<Attempt>('attempt', copy.id);
          }
          if (copy && ['ready', 'completed'].includes(copy.status)) {
            // The builder had finished, and only its clone was left locked: the work is handed in as it is.
            if (state.again && turn?.status === 'completed' && turn.attemptId === copy.id) return setPart(r, part, {});
            const turnId = code(part, state, copy.id, copy.status === 'ready' ? start : word);
            return setPart(r, part, turnId ? { turnId } : { status: 'waiting', note: 'Its builder could not take another turn.' });
          }
          if (copy && LOCKED.includes(copy.status))
            await call('attempt_release', { attemptId: copy.id, confirm: true, reason: 'Its clone holds no work to go on from, so the part starts in a fresh one' }, 'release-locked:' + copy.id);
          const next = await claim(part, state, `claim:${part.id}:after:${copy?.id ?? 'none'}`, reseed);
          const turnId = code(part, state, next.id, start);
          return setPart(r, part, { attemptId: next.id, unchanged: 0, ...(turnId ? { turnId } : { status: 'waiting', note: 'Its builder could not take the turn.' }) });
        };
        if (state.again) return resume('Carry on with your part. The work done so far is in this folder.');
        if (!turn || !attempt || !ENDED.includes(turn.status) || ['running', 'checkpointing'].includes(attempt.status)) continue;
        if (turn.status === 'completed') {
          const submit = () => call<{ id: string }>('task_submit', { attemptId: attempt.id }, `submit:${attempt.id}:${state.turnId}`);
          // Handed in before a restart that came before the part recorded it: the same key returns the submission.
          if (attempt.status === 'submitted') return setPart(r, part, { status: 'submitted', manifestId: (await submit()).id });
          if (attempt.status !== 'completed') return setPart(r, part, { status: 'waiting', note: 'Its clone could not be read after the turn.' });
          // A clone that still matches its base has nothing to submit, and neither has a rework clone that still matches the rejected
          // submission it started from. One seeded from a handover's checkpoint does not match its base.
          const tree = attempt.treeDigest ?? attempt.effectiveBase;
          if (tree === attempt.effectiveBase || tree === attempt.reworkFrom?.treeDigest) {
            if ((state.unchanged ?? 0) >= 1) return setPart(r, part, { status: 'waiting', note: 'Its builder changed no files in two turns.' });
            const turnId = code(part, state, attempt.id, 'Your last turn changed no files.');
            return setPart(r, part, turnId ? { turnId, unchanged: 1 } : { status: 'waiting', note: 'Its builder could not take another turn.' });
          }
          try {
            const manifest = await submit();
            return setPart(r, part, { status: 'submitted', manifestId: manifest.id });
          } catch (e) {
            if (!(e instanceof ConveroomError) || e.code !== 'scope_violation') throw e;
            // The builder touched files outside its part: it puts that right in the same clone, as one rework round.
            if (state.reworks >= reworks) return setPart(r, part, { status: 'unresolved', note: 'Its builder kept changing files outside the part\'s paths.' });
            const turnId = code(part, state, attempt.id, 'Your changes reach outside this part\'s paths, so they cannot be submitted. Undo every change outside them.');
            return setPart(r, part, turnId ? { turnId, reworks: state.reworks + 1, unchanged: 0 }
              : { status: 'waiting', note: 'Its builder could not take another turn.' });
          }
        }
        if (turn.status === 'cancelled' && turn.paused)
          return resume('The room was paused while you worked on this part. What you had done is still in this folder; carry on from it.');
        const cut = turn.cutShort && (!ranIn(attempt.id) ? NOT_BEGUN : CUT_SHORT + (attempt.status === 'completed' ? ' The work it had done is kept in its copy.' : ''));
        if (turn.status === 'cancelled') return setPart(r, part, { status: 'waiting', note: cut || 'Its turn was cancelled.' });
        const open = attempt.status === 'completed' && attempt.leaseExpiresAt > Date.now();
        if (turn.failure === 'turn_timeout' && open && !state.continued) {
          const turnId = code(part, state, attempt.id, 'Your last turn was stopped at the turn limit. The work you had done is still in this folder; carry on from it.');
          if (turnId) return setPart(r, part, { turnId, continued: true });
        }
        const spare = store.list<Seat>('seat', { roomId: r.id }).find((s) => s.mode === 'managed' && s.status !== 'left' && s.role !== 'observer' && s.consent &&
          s.id !== part.reviewerSeatId && s.id !== part.ownerSeatId && s.id !== state.seatId);
        // A clone already superseded was handed over before a stop: the part goes on in the clone made for that, or in a fresh one where that was cut short.
        if (['quota_exhausted', 'authentication'].includes(String(turn.failure)) && !state.handedOver && spare &&
          ['completed', 'quarantined', 'superseded'].includes(attempt.status)) {
          const next = attempt.status === 'superseded' ? await claim(part, { ...state, seatId: spare.id }, `claim:${part.id}:after:${attempt.id}`, reseed)
            : await call<Attempt>('attempt_takeover', { attemptId: attempt.id, toSeatId: spare.id, checkpoint: attempt.checkpointSeq ?? 0,
              reason: 'The builder could not go on: ' + tail(turn.error, 200) }, 'takeover:' + attempt.id);
          const turnId = code(part, { ...state, seatId: next.seatId }, next.id, 'You are taking this part over from another agent.');
          return setPart(r, part, turnId ? { turnId, attemptId: next.id, seatId: next.seatId, handedOver: true, unchanged: 0 }
            : { status: 'waiting', attemptId: next.id, seatId: next.seatId, handedOver: true, note: 'The agent taking over could not start.' });
        }
        return setPart(r, part, { status: 'waiting', note: cut || tail(turn.error, 300) || 'Its turn did not finish.' });
      }

      if (state.status === 'submitted') {
        // A step cut after its checks ran or its verdict was recorded goes on from them, and runs neither again.
        const given = verdictOn(state.manifestId);
        if (given) return given.verdict === 'accept' ? setPart(r, part, NOT_REVIEWED) : rework(given.reason);
        type Checks = { manifestId?: string; status: string; checks?: { output?: string }[] };
        const checks = store.list<Checks>('verification', { roomId: r.id }).filter((v) => v.manifestId === state.manifestId && ['passing', 'failed'].includes(v.status)).at(-1)
          ?? await call<Checks>('verification_request', { manifestId: state.manifestId }, 'checks:' + state.manifestId);
        if (checks.status !== 'passing') {
          const reason = 'The checks did not pass:\n' + tail(checks.checks?.at(-1)?.output);
          await call('review_submit', { manifestId: state.manifestId, verdict: 'reject', reason }, 'verdict:' + state.manifestId);
          return rework(reason);
        }
        const turnId = review(part, state);
        if (turnId) return setPart(r, part, { status: 'reviewing', reviewTurnId: turnId });
        const other = standIn(part, state), stood = other ? review(part, { ...state, reviewSeatId: other.id }) : undefined;
        if (stood) return setPart(r, part, { status: 'reviewing', reviewTurnId: stood, reviewSeatId: other!.id });
        await call('review_submit', { manifestId: state.manifestId, verdict: 'accept', reason: 'Accepted without a review: the reviewer could not take the turn. The checks passed.' },
          'verdict:' + state.manifestId);
        return setPart(r, part, NOT_REVIEWED);
      }

      if (state.status === 'reviewing') {
        const given = verdictOn(state.manifestId);
        if (given) {
          if (given.verdict !== 'accept') return rework(given.reason);
          // A verdict recorded by the conductor itself, in a step cut before the part was marked, is no review.
          const by = reviewerOf(part, state);
          return setPart(r, part, given.reviewerId !== by?.principalId ? NOT_REVIEWED
            : { status: 'accepted', review: state.reviewSeatId ? 'stand-in' : visiting(by) ? 'account' : 'diff' });
        }
        // A turn that a reviewer of another owner did not start in time is withdrawn here.
        kit.visit(r.id, state.reviewTurnId, reviewing(part));
        const turn = get<Turn>('turn', state.reviewTurnId);
        if (turn && !ENDED.includes(turn.status)) continue;
        // R41: the owner stopped the review, so the reviewer is not asked again.
        if (state.reviewSkipped) {
          await call('review_submit', { manifestId: state.manifestId, verdict: 'accept', reason: 'Accepted without a review: the room owner stopped the review. The checks passed.' },
            'verdict:' + state.manifestId);
          return setPart(r, part, NOT_REVIEWED);
        }
        // A reviewer the room's pause stopped is asked again, and that is not counted against it.
        if (turn?.status === 'cancelled' && turn.paused) {
          const turnId = review(part, state);
          if (turnId) return setPart(r, part, { reviewTurnId: turnId });
        }
        const reviewer = reviewerOf(part, state);
        if (visiting(reviewer)) {
          // It is not asked twice: each turn counts against what its owner allows.
          if (turn?.status === 'completed') kit.skip(r.id, reviewer!.id, 'no_verdict', reviewing(part));
          const other = standIn(part, state), turnId = other ? review(part, { ...state, reviewSeatId: other.id }) : undefined;
          if (turnId) return setPart(r, part, { reviewTurnId: turnId, reviewSeatId: other!.id, reviewTries: 0 });
        } else if ((state.reviewTries ?? 0) < 1) {
          const turnId = kit.ask(store.get<Conductor>('conductor', r.id)!, r, reviewer,
            `Your last turn ended without a verdict on part "${part.title}". Read the change with artefact_diff (manifestId ${state.manifestId}) and give your verdict ` +
            'with review_verdict: roomId, that manifestId, verdict "accept" or "reject", and reason.');
          if (turnId) return setPart(r, part, { reviewTurnId: turnId, reviewTries: 1 });
        }
        await call('review_submit', { manifestId: state.manifestId, verdict: 'accept', reason: 'Accepted without a review: the reviewer ' +
          (visiting(reviewer) ? 'gave no verdict, and no other agent could review in its place' : 'gave no verdict in two turns') + '. The checks passed.' },
        'verdict:' + state.manifestId);
        return setPart(r, part, NOT_REVIEWED);
      }
    }

    const now = store.get<Conductor>('conductor', r.id)!;
    if (!plan.parts.every((p) => SETTLED.includes(now.parts[p.id]!.status)) || plan.parts.some((p) => now.parts[p.id]!.status === 'waiting')) return;
    const accepted = order(plan).filter((p) => now.parts[p.id]!.status === 'accepted').map((p) => taskId(plan, p.id));
    const manifests = [...(now.carried ?? []), ...accepted].map((id) => store.get<{ manifestId?: string }>('task', r.id + ':' + id)?.manifestId).filter((m): m is string => !!m);
    if (!accepted.length) return kit.summary(now, store.get<Room>('room', r.id)!);
    if (!now.candidateId) {
      const candidate = await call<{ id: string }>('integration_prepare', { repoId: r.repoId, manifestIds: manifests, profileId: now.profileId }, 'candidate');
      return save(r.id, (c) => ({ ...c, candidateId: candidate.id }));
    }
    const candidate = store.get<{ id: string; status: string; verificationId?: string }>('candidate', now.candidateId)!;
    if (candidate.status === 'failed') {
      const output = store.get<{ checks?: { output?: string }[] }>('verification', String(candidate.verificationId))?.checks?.at(-1)?.output;
      return kit.block(now, r, 'The parts passed their checks alone but not together, so no branch was made. ' + tail(output, 400));
    }
    if (candidate.status === 'verified') {
      // A part no agent reviewed holds the branch for the owner: Export anyway, Request changes or Close room.
      const bare = order(plan).filter((p) => reviewKindOf(now.parts[p.id]!) === 'none').map((p) => p.id);
      if (bare.length && !now.exportAnyway) {
        save(r.id, (c) => ({ ...c, hold: { parts: bare, at: Date.now() } }));
        return void authority(store, RUNTIME, store.get<Room>('room', r.id)!, 'result.held', { parts: bare });
      }
      return void await call('candidate_review', { candidateId: candidate.id, reason: reviewFacts(plan, now) }, 'accept:' + candidate.id);
    }
    if (candidate.status === 'accepted' && !now.branch) {
      // Cut at a word, as the title is (R39), unless the first word alone is longer.
      const words = r.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      const slug = (words.length > 32 && words.lastIndexOf('-', 32) > 0 ? words.slice(0, words.lastIndexOf('-', 32)) : words.slice(0, 32)) || 'result';
      const branch = 'converoom/' + r.id.slice(0, 4) + '-' + slug + (plan.version > 1 ? '-v' + plan.version : '');
      const exported = await call<{ branch: string; commit: string }>('candidate_export_branch', { candidateId: candidate.id, branch,
        message: commitMessage(r.title, plan, now) }, 'branch:' + candidate.id);
      save(r.id, (c) => ({ ...c, branch: exported.branch ?? branch, commit: exported.commit }));
      return kit.summary(store.get<Conductor>('conductor', r.id)!, store.get<Room>('room', r.id)!);
    }
  }

  // A part's clone stays open until the part is accepted or left out, however long it waits: for the owner, for its agent to be free, or
  // in a paused room. A lease that ran out while Converoom was off or the computer slept is renewed too, before the scheduler locks the clone.
  const keepOpen = (r: Room, parts: PartState[]) => {
    const now = Date.now();
    if (now - (held.get(r.id) ?? 0) < HOLD_EVERY_MS) return;
    held.set(r.id, now);
    for (const part of parts) {
      const at = part.status === 'unresolved' ? undefined : get<Attempt>('attempt', part.attemptId);
      if (at && ['ready', 'completed'].includes(at.status) && at.leaseExpiresAt < now + HOLD_BELOW_MS)
        store.put('attempt', at.id, { ...at, leaseExpiresAt: now + HOLD_FOR_MS,
          ...(at.status === 'ready' ? { approvalDeadline: now + HOLD_FOR_MS } : { submissionDeadline: now + HOLD_FOR_MS }) });
    }
  };

  // A closed room's clones, and a finished room's, must not keep their paths from the next room on the same folder. Each one that still
  // reserves them is released as the room's owner once its agent has stopped; the clone and what it holds stay on disk. A clone whose
  // builder stopped cleanly reserves nothing and keeps its work, and a submitted one is part of the room's record, so both are left as they are.
  // Only a closed room is done with for good: a finished one can be asked for changes and build again.
  // Not a build step: a release refused before is tried again after a restart, so its key is new each time.
  async function release(r: Room, closed: boolean): Promise<void> {
    const con = get<Conductor>('conductor', r.id), reserving = store.list<Attempt>('attempt', { roomId: r.id, status: RESERVING_ATTEMPTS });
    if (!con || !reserving.length) return void (closed && swept.add(r.id));
    for (const at of reserving) {
      // A clone still being made or handed in settles first. One whose agent is not confirmed stopped is the owner's to inspect.
      if (!['ready', 'quarantined', 'uncertain'].includes(at.status) || refused.has(at.id) || !workspace.stopped(at.id)) continue;
      await core.dispatch({ kind: 'human', principalId: con.by, ownerId: r.ownerId }, 'attempt_release', { roomId: r.id, attemptId: at.id, confirm: true,
        reason: 'The room was closed', clientKey: 'conductor:' + randomUUID() }).catch(() => { refused.add(at.id); });
    }
  }

  // One step at a time for each room, off the scheduler's tick: a clone or a check run can take minutes.
  const drive = (roomId: string) => {
    if (swept.has(roomId)) return;
    const r = store.get<Room>('room', roomId);
    if (r?.flow !== 2 || r.remoteConnectionId) return;
    const closed = ENDED_ROOMS.includes(r.lifecycle), course = closed ? undefined : store.get<Conductor>('conductor', roomId), finished = course?.stage === 'done';
    // While a step is under way as well: a check run can outlast what is left of a lease.
    if (course && !finished) keepOpen(r, Object.values(course.parts));
    if (working.has(roomId) || r.lifecycle === 'pausing' || r.lifecycle === 'paused') return;
    if (finished) {
      if (Date.now() - (held.get(roomId) ?? 0) < HOLD_EVERY_MS) return;
      held.set(roomId, Date.now());
    }
    working.add(roomId);
    void (closed || finished ? release(r, closed) : step(roomId)).catch((e: unknown) => {
      // The store closes under a step that is under way when Converoom stops. The next start finds what it left.
      if (stopped) return;
      const con = store.get<Conductor>('conductor', roomId), now = store.get<Room>('room', roomId);
      // A step cut short because the room was paused or closed is not a stop for the owner to clear: the next step repeats it.
      const cut = !now || ENDED_ROOMS.includes(now.lifecycle) || (now.lifecycle !== 'active' && e instanceof ConveroomError && e.code === 'inactive');
      if (!finished && con && now && !con.blocked && !cut) kit.block(con, now, e instanceof ConveroomError && e.code === 'uncertain_command' ? UNCERTAIN
        : e instanceof Error ? e.message : 'A build step failed.');
    }).finally(() => working.delete(roomId));
  };

  // The reviewer the plan names gives its verdict here; any other seat is refused.
  core.register('review_verdict', async (a, x) => {
    const r = core.requireRoom(a, requiredString(x, 'roomId'));
    if (a.kind !== 'agent') throw new ConveroomError('agent_required', 'The reviewing agent gives the verdict', 403);
    const seat = core.requireSeat(a, r.id), con = get<Conductor>('conductor', r.id), plan = get<Plan>('plan', con?.planId);
    const part = plan?.parts.find((p) => con!.parts[p.id]?.manifestId === x.manifestId && con!.parts[p.id]?.status === 'reviewing');
    if (!con || !part || (con.parts[part.id]!.reviewSeatId ?? part.reviewerSeatId) !== seat.id)
      throw new ConveroomError('reviewer', 'Only the reviewer the plan names can give a verdict on this submission', 403);
    return core.dispatch(a, 'review_submit', { roomId: r.id, manifestId: x.manifestId, verdict: x.verdict, reason: x.reason,
      clientKey: requiredString(x, 'clientKey', 256) });
  });
  return { drive, stop: () => { stopped = true; } };
}
