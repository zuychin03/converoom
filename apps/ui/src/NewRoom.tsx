import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Folder, Plus, Settings as SettingsIcon, X } from 'lucide-react';
import { isRecord, string, unanswered, type Snapshot } from './api.js';
import { Chev, ErrorNotice, State, failure, sendKey, useConfirm, useOwnError, useTold, type Run } from './components.js';
import {
  DEPTHS, EFFORT_LABELS, FOLDER_LINES, READ_LINES, RESULTS, TIMERS, agentChoices, badFolder as refused, leadDoes, modelChoices, openArgs, productLabel, readyProducts, savedTeam, seatSummary,
  teamArgs, teamNote, type Draft, type TeamSeat,
} from './conduct.js';
import { press, useInPlace } from './focus.js';
import { useKept } from './kept.js';
import { Hint } from './Tip.js';

const FOLDER_ABOUT = { build: 'The Git project the team builds in. The work arrives as a new local branch, and your working folder is not changed.',
  read: 'A folder the agents may read, such as the project under discussion. It need not be a Git project. Their turns start in read-only mode where the agent has one, but Converoom does not check the commands they run.' };

const DEPTH_ABOUT = 'Rounds of talk before the lead writes the plan. Two rounds: each agent gives its view, then answers the others. One round: views only. ' +
  'None: the lead plans on its own. It starts at two rounds for each new room.';

const TEAM_NEEDS = 'Choose two to five ready agents';

// An answer that comes later looks at the form as it is by then, and can leave it alone.
export type DraftChange = Partial<Draft> | ((now: Draft) => Partial<Draft> | undefined);
// Which form is starting a room: the one of a Converoom without rooms, one that is the page because no room is open, or one that was asked for.
export type Starting = '' | 'first' | 'page' | 'new';
// V2: goal, result, folder, team and plan approval: the inputs to a running room. What is entered lives in the shell, so it
// survives every way out of the form until Start room or Cancel.
export function NewRoom({ state, draft, change: set, first, back, cancel, last, run, read, started, toSettings }: {
  state: Snapshot;
  draft: Draft;
  change: (part: DraftChange) => void;
  first: boolean;
  back?: ReactNode;
  cancel?: () => void;
  // The team of the newest room, offered as "Last used team".
  last?: { team: TeamSeat[]; lead: number };
  run: Run;
  read: Run;
  started: (roomId: string, sent: Draft) => void;
  toSettings: (returnTo: string) => void;
}) {
  const path = draft.folder.trim(), discovery = state.discovery;
  const [check, setCheck] = useState<{ path: string; state: string; reason?: string }>();
  // The line under the folder label keeps its words until the answer for a new path arrives, so it is announced only when the outcome changes.
  const [outcome, setOutcome] = useState(path ? '' : 'empty');
  const [missing, setMissing] = useState<'' | 'folder' | 'team'>(''), [error, setError] = useOwnError('New room');
  const [starting, setStarting] = useKept<Starting>('new-room', ''), [sent, setSent] = useKept<Draft | undefined>('new-room-sent', undefined);
  // Only the form that starts a room is locked. One that was filled in meanwhile, from a debate, waits with its button.
  const busy = !!starting && sent === draft;
  const [saving, setSaving] = useKept('team-saving', false), [deleting, setDeleting] = useKept('team-deleting', ''), [picking, setPicking] = useKept('folder-picking', false);
  const naming = draft.teamName !== undefined, name = draft.teamName ?? '';
  const confirm = useConfirm(), { tell, element: toldLine } = useTold(), { field: teamName, opener: saver } = useInPlace(naming);
  const goal = useRef<HTMLTextAreaElement>(null), folder = useRef<HTMLInputElement>(null), grid = useRef<HTMLDivElement>(null);
  const pick = useRef<HTMLSelectElement>(null), models = useRef<HTMLButtonElement>(null), adder = useRef<HTMLButtonElement>(null), starter = useRef<HTMLButtonElement>(null), moved = useRef<'' | 'added' | 'removed'>('');
  useEffect(() => {
    if (!path) return;
    let live = true;
    const timer = setTimeout(() => void read('project_check', { path }).then(
      (answer) => { if (live) { const found = isRecord(answer) ? string(answer, 'state') : ''; setCheck({ path, state: found, reason: isRecord(answer) ? string(answer, 'reason') : '' }); if (found) setOutcome(found); } },
      () => { if (live) { setCheck({ path, state: '' }); setOutcome(''); } }), 250);
    return () => { live = false; clearTimeout(timer); };
  }, [read, path]);
  // An agent that was added takes the focus. One that was removed gives it to Add agent: the next row's Remove would stand in its place.
  useLayoutEffect(() => {
    if (moved.current === 'added') [...(grid.current?.querySelectorAll<HTMLElement>('select.agent') ?? [])].at(-1)?.focus();
    if (moved.current === 'removed') adder.current?.focus();
    moved.current = '';
  }, [draft.team.length]);
  // Save team and Delete team leave once they are done, so the focus goes to the list of teams, or beside it while there is none.
  // The button can leave before the answer comes, and then the focus is on the page's title. Someone who went on to another field stays there.
  const toTeams = () => {
    const at = document.activeElement;
    if (at === document.body || at?.matches('.page-title') || at?.closest('.team-set .label-row')) (pick.current ?? models.current)?.focus();
  };
  const team = (next: TeamSeat[], lead = draft.lead) => set({ team: next, lead: Math.min(lead, next.length - 1), preset: '', changed: true });
  const seat = (i: number, part: Partial<TeamSeat>) => team(draft.team.map((s, k) => (k === i ? { ...s, ...part } : s)));
  const choices = agentChoices(discovery), ready = readyProducts(discovery), note = teamNote(discovery, draft.team);
  const presets = [...(last ? [{ id: 'last', name: 'Last used team', ...last }] : []),
    ...state.teams.map((t) => ({ id: string(t, 'id'), name: string(t, 'name'), ...savedTeam(t) }))];
  const build = draft.result === 'build', badFolder = refused(draft.result, outcome, path);
  // An empty folder is only marked once Start room has asked for one.
  const warnFolder = path ? badFolder : badFolder && missing === 'folder';
  // A Git project can still be refused, for example for a tracked .env file. The engine's own reason says what to change.
  const reason = build && badFolder && check?.path === path ? check.reason ?? '' : '';
  const badTeam = draft.team.length < 2 || draft.team.some((s) => !ready.includes(s.product));
  const label = (i: number) => {
    const product = draft.team[i]!.product, same = draft.team.filter((s) => s.product === product).length > 1;
    return product ? productLabel(product) + (same ? ' ' + (draft.team.slice(0, i).filter((s) => s.product === product).length + 1) : '') : `Agent ${i + 1}`;
  };
  const folderPath = (value: string) => {
    set({ folder: value });
    if (!value.trim()) setOutcome('empty');
  };
  const choose = () => {
    setError('');
    setPicking(true);
    read('folder_pick', {}).then((picked) => { if (isRecord(picked) && string(picked, 'path')) folderPath(string(picked, 'path')); },
      (cause: unknown) => setError('No folder was chosen. ' + failure(cause))).finally(() => setPicking(false));
  };
  const unname = () => set({ teamName: undefined });
  const saveTeam = () => {
    if (saving || !name.trim()) return;
    setSaving(true);
    setError('');
    const sent = draft;
    run('team_save', { name: name.trim(), seats: teamArgs(sent) }).then((saved) => {
      toTeams();
      tell('Team saved');
      // A team that changed in the meantime is not the one that was saved.
      set((now) => ({ teamName: undefined, ...(now.team === sent.team && now.lead === sent.lead ? { changed: false, preset: isRecord(saved) ? string(saved, 'id') : sent.preset } : {}) }));
    }, (cause: unknown) => setError(failure(cause))).finally(() => setSaving(false));
  };
  // A saved team the owner picked can be deleted. Rooms that were started with it keep their own team.
  const picked = state.teams.find((t) => t.id === draft.preset);
  const deleteTeam = (by: HTMLElement) => picked && confirm.ask({ question: `Delete the saved team ${string(picked, 'name')}? Rooms started with it keep their team.`, label: 'Delete team',
    run: () => {
      setError('');
      setDeleting(string(picked, 'id'));
      run('team_delete', { teamId: picked.id }).then(() => {
        toTeams();
        tell('Team deleted');
        set((now) => (now.preset === picked.id ? { preset: '', changed: true } : undefined));
      }, (cause: unknown) => setError(failure(cause))).finally(() => setDeleting(''));
    } }, by);
  // What still runs fills in the form once it is done, so the form is neither sent nor dropped before that.
  const filling = saving || picking || !!deleting, fits = !starting && !filling && !!draft.goal.trim();
  // What is wrong takes the focus once the form can be used again.
  const stop = (at?: HTMLElement | null) => {
    flushSync(() => setStarting(''));
    at?.focus();
  };
  // What stops a start is said in the form, or in the bar when the form was left by then.
  const refuse = (what: 'folder' | 'team', why: string, at?: () => HTMLElement | null | undefined) => {
    if (!starter.current) return setError('The room was not started. ' + why);
    setMissing(what);
    stop(at?.());
  };
  async function start() {
    // The fields keep still while it starts, so the focus waits on the button that shows it.
    if (document.activeElement?.closest('.form-body')) starter.current?.focus();
    setSent(draft);
    setStarting(first ? 'first' : cancel ? 'new' : 'page');
    setError('');
    try {
      // A refused folder is checked again: its owner may have put it right since.
      const kept = check?.path === path ? check.state : '';
      let found = !path ? 'empty' : kept && !refused(draft.result, kept, path) ? kept : '';
      if (path && !found) {
        const answer = await read('project_check', { path }).catch(() => null);
        found = isRecord(answer) ? string(answer, 'state') : '';
        setCheck({ path, state: found, reason: isRecord(answer) ? string(answer, 'reason') : '' });
        if (found) setOutcome(found);
      }
      // A code change needs a Git project, and any room needs a folder that exists. The line above the field is the error.
      if (refused(draft.result, found, path)) {
        setOutcome(found);
        return refuse('folder', (build ? 'Choose a Git project folder.' : READ_LINES[found] + '.'), () => folder.current);
      }
      if (badTeam)
        return refuse('team', TEAM_NEEDS + '.', () => grid.current?.querySelectorAll<HTMLElement>('select.agent')[Math.max(0, draft.team.findIndex((s) => !ready.includes(s.product)))]);
      const room = await run('room_open', openArgs(draft));
      started(isRecord(room) ? string(room, 'id') : '', draft);
    } catch (cause) {
      // Another try could start a second room beside one whose answer was lost.
      setError(failure(cause) + (unanswered(cause) ? ' Look in the rooms list before you try again.' : ''));
    } finally {
      setStarting('');
      setSent(undefined);
    }
  }
  return (
    <div className="page-scroll">
      <div className="page-inner slim">
        <div className="page-top">
          {back}
          <h1 className="page-title" tabIndex={-1}>New room</h1>
          {first && (
            <button type="button" className="button ghost small end narrow-only" onClick={() => toSettings('.page-top .narrow-only')}>
              <SettingsIcon size={14} aria-hidden="true" />Settings
            </button>
          )}
        </div>
        {first && <p className="first-line">Enter a goal, choose what the room gives you, and start it. For an answer or a code change the team writes a plan for your approval first.</p>}
        <form className="form" noValidate onSubmit={(event) => event.preventDefault()}>
          {/* What the room is started with cannot change while it starts. */}
          <div className="form-body" inert={busy}>
            <div className="field">
              <label className="field-label" htmlFor="goal">Goal</label>
              <textarea id="goal" ref={goal} rows={3} required placeholder="What should the team do?" value={draft.goal}
                onChange={(event) => set({ goal: event.target.value })} onKeyDown={sendKey(() => { if (fits) void start(); })} />
            </div>
            <fieldset className="field result-set" aria-labelledby="l-result">
              <span className="field-label" id="l-result">Result</span>
              <div className="result-pick">
                {RESULTS.map(([value, label, about]) => (
                  <label key={value} className={`result-opt${draft.result === value ? ' on' : ''}`}>
                    <input type="radio" name="result" value={value} checked={draft.result === value} aria-describedby={`result-${value}`}
                      onChange={() => { set({ result: value }); if (missing === 'folder') setMissing(''); }} />
                    <span className="result-name">{label}</span>
                    <span className="result-about" id={`result-${value}`}>{about}</span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="field">
              <span className="label-row">
                <Hint className="field-label" id="l-folder" up about={build ? FOLDER_ABOUT.build : FOLDER_ABOUT.read}>
                  {build ? 'Project folder' : 'Project folder (optional)'}
                </Hint>
                <span className={`fold-meta${warnFolder ? ' state-warn' : ''}`} id="folder-outcome" aria-live="polite">
                  {reason ? 'This folder needs a change' : path && outcome === 'empty' ? '' : (build ? FOLDER_LINES : READ_LINES)[outcome] ?? ''}
                </span>
              </span>
              <div className="folder-row">
                <input className="code-input" id="folder" ref={folder} aria-labelledby="l-folder" placeholder="Folder path" autoComplete="off" spellCheck={false} value={draft.folder}
                  aria-invalid={(missing === 'folder' && badFolder) || undefined} aria-describedby={missing === 'folder' && badFolder ? 'folder-outcome' + (reason ? ' folder-reason' : '') : reason ? 'folder-reason' : undefined}
                  required={build}
                  onChange={(event) => folderPath(event.target.value)} />
                <button type="button" className="button" aria-busy={picking || undefined} {...press(picking, choose)}><Folder size={14} aria-hidden="true" />Choose folder</button>
              </div>
              {reason && <p className="field-error folder-reason" id="folder-reason">{reason}</p>}
            </div>
            {/* A debate room has no plan, so nothing waits for an approval, and it always has two rounds. */}
            {draft.result !== 'debate' && (
              <div className="field-pair">
                <div className="field">
                  <span className="label-row">
                    <Hint className="field-label" id="l-rounds" up about={DEPTH_ABOUT}>Discussion</Hint>
                  </span>
                  <select aria-labelledby="l-rounds" value={draft.rounds} onChange={(event) => set({ rounds: Number(event.target.value) as Draft['rounds'] })}>
                    {DEPTHS.map(([rounds, text]) => <option key={rounds} value={rounds}>{text}</option>)}
                  </select>
                </div>
                <div className="field">
                  <span className="label-row">
                    <Hint className="field-label" id="l-approval" up about="The plan always stops for you. With a timer it approves itself if you have not answered in time.">Plan approval</Hint>
                  </span>
                  <select aria-labelledby="l-approval" value={draft.timerMs} onChange={(event) => set({ timerMs: Number(event.target.value) })}>
                    {TIMERS.map(([ms, text]) => <option key={ms} value={ms}>{text}</option>)}
                  </select>
                </div>
              </div>
            )}
            <fieldset className={`team-set${draft.models ? ' open' : ''}`} aria-labelledby="l-team">
              <div className="label-row">
                <Hint className="field-label" id="l-team" up about={`Two to five agents. The lead ${leadDoes(draft.result)}.`}>Team</Hint>
                <button type="button" ref={models} className="fold-btn" aria-expanded={draft.models} aria-controls="team-grid" onClick={() => set({ models: !draft.models })}>
                  <Chev />Model and effort
                </button>
                {first && !presets.length ? !draft.changed && <span className="fold-meta">Suggested team</span> : presets.length > 0 && (
                  <select ref={pick} className="mini-select end" aria-label="Saved teams" value={draft.preset}
                    onChange={(event) => { const picked = presets.find((p) => p.id === event.target.value); if (picked) set({ team: picked.team, lead: picked.lead, preset: picked.id, changed: false, ...(saving ? {} : { teamName: undefined }) }); }}>
                    {!presets.some((p) => p.id === draft.preset) && <option value={draft.preset} disabled>Saved teams</option>}
                    {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                )}
                {/* Save team is offered only once the team differs from the saved one, and asks for its name in place. */}
                {draft.changed && !naming && <button type="button" ref={saver} className="button small" onClick={() => set({ teamName: '' })}>Save team</button>}
                {picked && !draft.changed && !naming && <button type="button" className="text-button" aria-busy={deleting === picked.id || undefined} {...press(!!deleting, (event) => deleteTeam(event.currentTarget))}>Delete team</button>}
                {naming && (
                  <span className="save-team">
                    <input ref={teamName} className="mini-select" aria-label="Team name" placeholder="Team name" maxLength={60} value={name} readOnly={saving}
                      onChange={(event) => set({ teamName: event.target.value })}
                      onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); saveTeam(); } if (event.key === 'Escape' && !saving) unname(); }} />
                    <button type="button" className="button small" {...press(saving, unname)}>Cancel</button>
                    <button type="button" className="button small" aria-busy={saving || undefined} {...press(saving || !name.trim(), saveTeam)}>Save</button>
                  </span>
                )}
              </div>
              <div className="team-grid" id="team-grid" ref={grid}>
                <div className="team-heads" aria-hidden="true">
                  <span className="field-label">Lead</span><span className="field-label">Agent</span>
                  <span className="field-label wide-only">Model</span><span className="field-label wide-only">Effort</span><span />
                </div>
                {draft.team.map((s, i) => (
                  <div className="team-row" key={i}>
                    <label className="lead-pick"><input type="radio" name="lead" checked={i === draft.lead} aria-label={`${label(i)} leads`} onChange={() => team(draft.team, i)} /></label>
                    <select className="agent" aria-label={`Agent ${i + 1}`} value={s.product} aria-invalid={(missing === 'team' && !ready.includes(s.product)) || undefined}
                      onChange={(event) => { seat(i, { product: event.target.value, model: '', effort: s.effort }); if (missing === 'team') setMissing(''); }}>
                      {!choices.some((c) => c.product === s.product) && <option value={s.product} disabled>{s.product ? productLabel(s.product) : 'Choose an agent'}</option>}
                      {choices.map((c) => <option key={c.product} value={c.product} disabled={!c.ready}>{c.label}</option>)}
                    </select>
                    <span className="row-sum">{seatSummary(s)}</span>
                    <label className="opt model">
                      <span className="field-label">Model</span>
                      <select aria-label={`${label(i)} model`} value={s.model} onChange={(event) => seat(i, { model: event.target.value })}>
                        <option value="">Default</option>
                        {modelChoices(discovery, s).map((model) => <option key={model} value={model}>{model}</option>)}
                      </select>
                    </label>
                    <label className="opt effort">
                      <span className="field-label">Effort</span>
                      <select aria-label={`${label(i)} effort`} value={s.effort} onChange={(event) => seat(i, { effort: event.target.value })}>
                        <option value="">Default</option>
                        {Object.entries(EFFORT_LABELS).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
                      </select>
                    </label>
                    <button type="button" className="icon-button" aria-label={`Remove ${label(i)}`} disabled={draft.team.length <= 2}
                      onClick={() => {
                        moved.current = 'removed';
                        tell(`${label(i)} removed`);
                        team(draft.team.filter((_, k) => k !== i), draft.lead > i ? draft.lead - 1 : draft.lead === i ? 0 : draft.lead);
                      }}>
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
              <div className="team-foot">
                <button type="button" ref={adder} className="button small" disabled={draft.team.length >= 5}
                  onClick={() => {
                    moved.current = 'added';
                    team([...draft.team, { product: ready.find((p) => !draft.team.some((s) => s.product === p)) ?? ready[0] ?? '', model: '', effort: '' }]);
                  }}>
                  <Plus size={12} aria-hidden="true" />Add agent
                </button>
                {missing === 'team' && badTeam && <p className="field-error" role="alert"><State kind="fail">{TEAM_NEEDS}</State></p>}
                {note && (
                  <p className="team-note">
                    <State kind="warn">{note}</State>
                    <button type="button" className="text-button" onClick={() => toSettings('.team-note .text-button')}>Settings</button>
                  </p>
                )}
              </div>
            </fieldset>
          </div>
          <div className="form-actions">
            {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
            {cancel && <button type="button" className="button" {...press(busy || filling, cancel)}>Cancel</button>}
            <button type="button" ref={starter} className="button primary" aria-busy={busy || undefined} {...press(!fits, () => void start())}>Start room</button>
          </div>
          {toldLine}
        </form>
      </div>
      {confirm.element}
    </div>
  );
}
