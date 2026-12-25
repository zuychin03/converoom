import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Folder, Plus, Settings as SettingsIcon, X } from 'lucide-react';
import { isRecord, string, type Snapshot } from './api.js';
import { Chev, ErrorNotice, State, useConfirm, useTold, type Run } from './components.js';
import {
  DEPTHS, EFFORT_LABELS, FOLDER_LINES, READ_LINES, RESULTS, TIMERS, agentChoices, badFolder as refused, modelChoices, openArgs, productLabel, readyProducts, savedTeam, seatSummary,
  teamArgs, teamNote, type Draft, type TeamSeat,
} from './conduct.js';
import { press, useInPlace } from './focus.js';
import { Hint } from './Tip.js';

const FOLDER_ABOUT = { build: 'The Git project the team builds in. The work arrives as a new local branch, and your working folder is not changed.',
  read: 'A folder the agents may read, such as the project under discussion. It need not be a Git project. Their turns start in read-only mode where the agent has one, but Converoom does not judge their shell commands.' };

const DEPTH_ABOUT = 'Rounds of talk before the lead writes the plan. Two rounds: each agent gives its view, then answers the others. One round: views only. ' +
  'None: the lead reads the project and plans on its own. It starts at two rounds for each new room.';

// V2: goal, result, folder, team and plan approval: the inputs to a running room. What is entered lives in the shell, so it
// survives every way out of the form until Start room or Cancel.
export function NewRoom({ state, draft, change, first, back, cancel, last, run, read, opened, toSettings }: {
  state: Snapshot;
  draft: Draft;
  change: (next: Draft) => void;
  first: boolean;
  back?: ReactNode;
  cancel?: () => void;
  // The team of the newest room, offered as "Last used team".
  last?: { team: TeamSeat[]; lead: number };
  run: Run;
  read: Run;
  opened: (roomId: string) => void;
  toSettings: (returnTo: string) => void;
}) {
  const path = draft.folder.trim(), discovery = state.discovery;
  const [check, setCheck] = useState<{ path: string; state: string; reason?: string }>();
  // The line under the folder label keeps its words until the answer for a new path arrives, so it is announced only when the outcome changes.
  const [outcome, setOutcome] = useState(path ? '' : 'empty');
  const [missing, setMissing] = useState<'' | 'goal' | 'folder' | 'team'>(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [naming, setNaming] = useState(false), [name, setName] = useState('');
  const confirm = useConfirm(), { tell, element: toldLine } = useTold(), { field: teamName, opener: saver } = useInPlace(naming);
  const goal = useRef<HTMLTextAreaElement>(null), folder = useRef<HTMLInputElement>(null), grid = useRef<HTMLDivElement>(null);
  const pick = useRef<HTMLSelectElement>(null), models = useRef<HTMLButtonElement>(null), adder = useRef<HTMLButtonElement>(null), moved = useRef<'' | 'added' | 'removed'>('');
  useEffect(() => {
    if (!path) return;
    let live = true;
    const timer = setTimeout(() => void read('project_check', { path }).then(
      (answer) => { if (live) { const found = isRecord(answer) ? string(answer, 'state') : ''; setCheck({ path, state: found, reason: isRecord(answer) ? string(answer, 'reason') : '' }); if (found) setOutcome(found); } },
      () => { if (live) setCheck({ path, state: '' }); }), 250);
    return () => { live = false; clearTimeout(timer); };
  }, [read, path]);
  // An agent that was added takes the focus. One that was removed gives it to Add agent: the next row's Remove would stand in its place.
  useLayoutEffect(() => {
    if (moved.current === 'added') [...(grid.current?.querySelectorAll<HTMLElement>('select.agent') ?? [])].at(-1)?.focus();
    if (moved.current === 'removed') adder.current?.focus();
    moved.current = '';
  }, [draft.team.length]);
  // Save team and Delete team leave once they are done, so the focus goes to the list of teams, or beside it while there is none.
  // Someone who went on to another field meanwhile stays there.
  const toTeams = () => {
    const at = document.activeElement;
    if (at === document.body || at?.closest('.team-set .label-row')) (pick.current ?? models.current)?.focus();
  };
  const set = (part: Partial<Draft>) => change({ ...draft, ...part });
  const team = (next: TeamSeat[], lead = draft.lead) => set({ team: next, lead: Math.min(lead, next.length - 1), changed: true });
  const seat = (i: number, part: Partial<TeamSeat>) => team(draft.team.map((s, k) => (k === i ? { ...s, ...part } : s)));
  const choices = agentChoices(discovery), ready = readyProducts(discovery), note = teamNote(discovery);
  const presets = [...(last ? [{ id: 'last', name: 'Last used team', ...last }] : []),
    ...state.teams.map((t) => ({ id: string(t, 'id'), name: string(t, 'name'), ...savedTeam(t) }))];
  const build = draft.result === 'build', badFolder = refused(draft.result, outcome, path);
  // An empty folder is only marked once Start room has asked for one.
  const warnFolder = path ? badFolder : badFolder && missing === 'folder';
  // A Git project can still be refused, for example for a tracked .env file. The engine's own reason says what to change.
  const reason = build && badFolder && check?.path === path ? check.reason ?? '' : '';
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
    read('folder_pick', {}).then((picked) => { if (isRecord(picked) && string(picked, 'path')) folderPath(string(picked, 'path')); },
      (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The folder chooser did not open. Type the path instead.'));
  };
  const saveTeam = () => {
    if (!name.trim()) return teamName.current?.focus();
    setError('');
    run('team_save', { name: name.trim(), seats: teamArgs(draft) }).then((saved) => {
      toTeams();
      tell('Team saved');
      setNaming(false);
      setName('');
      set({ changed: false, preset: isRecord(saved) ? string(saved, 'id') : draft.preset });
    }, (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The team was not saved. Try again.'));
  };
  // A saved team the owner picked can be deleted. Rooms that were started with it keep their own team.
  const picked = state.teams.find((t) => t.id === draft.preset);
  const deleteTeam = (by: HTMLElement) => picked && confirm.ask({ question: `Delete the saved team ${string(picked, 'name')}? Rooms started with it keep their team.`, label: 'Delete team',
    run: () => {
      setError('');
      run('team_delete', { teamId: picked.id }).then(() => {
        toTeams();
        tell('Team deleted');
        set({ preset: '', changed: true });
      },
        (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The team was not deleted. Try again.'));
    } }, by);
  async function start() {
    // A room needs a goal: the form says so beside the field and puts the focus there.
    if (!draft.goal.trim()) {
      setMissing('goal');
      return goal.current?.focus();
    }
    setBusy(true);
    setError('');
    try {
      let found = !path ? 'empty' : check?.path === path ? check.state : '';
      if (path && !found) {
        const answer = await read('project_check', { path }).catch(() => null);
        found = isRecord(answer) ? string(answer, 'state') : '';
        setCheck({ path, state: found, reason: isRecord(answer) ? string(answer, 'reason') : '' });
      }
      // A code change needs a Git project, and any room needs a folder that exists. The line above the field is the error.
      if (refused(draft.result, found, path)) {
        setOutcome(found);
        setMissing('folder');
        return folder.current?.focus();
      }
      const unready = draft.team.findIndex((s) => !ready.includes(s.product));
      if (draft.team.length < 2 || unready >= 0) {
        setMissing('team');
        return grid.current?.querySelectorAll<HTMLElement>('select.agent')[Math.max(0, unready)]?.focus();
      }
      const room = await run('room_open', openArgs(draft));
      opened(isRecord(room) ? string(room, 'id') : '');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The room did not start. Try again.');
    } finally {
      setBusy(false);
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
          <div className="field">
            <label className="field-label" htmlFor="goal">Goal</label>
            <textarea id="goal" ref={goal} rows={4} required placeholder="What should the team do?" value={draft.goal}
              aria-invalid={missing === 'goal' || undefined} aria-describedby={missing === 'goal' ? 'goal-error' : undefined}
              onChange={(event) => { set({ goal: event.target.value }); if (event.target.value.trim() && missing === 'goal') setMissing(''); }} />
            {missing === 'goal' && <p className="field-error" id="goal-error" role="alert"><State kind="fail">Enter a goal</State></p>}
          </div>
          <fieldset className="field result-set" aria-labelledby="l-result">
            <span className="label-row">
              <Hint className="field-label" id="l-result" about="What the room gives you at the end. Only a code change needs a Git project.">Result</Hint>
            </span>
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
              <Hint className="field-label" id="l-folder" about={build ? FOLDER_ABOUT.build : FOLDER_ABOUT.read}>
                {build ? 'Project folder' : 'Project folder (optional)'}
              </Hint>
              <span className={`fold-meta${warnFolder ? ' state-warn' : ''}`} id="folder-outcome" aria-live="polite">
                {reason ? 'This folder needs a change' : (build ? FOLDER_LINES : READ_LINES)[outcome] ?? ''}
              </span>
            </span>
            <div className="folder-row">
              <input className="code-input" id="folder" ref={folder} aria-labelledby="l-folder" placeholder="Folder path" autoComplete="off" spellCheck={false} value={draft.folder}
                aria-invalid={(missing === 'folder' && badFolder) || undefined} aria-describedby={missing === 'folder' && badFolder ? 'folder-outcome' + (reason ? ' folder-reason' : '') : reason ? 'folder-reason' : undefined}
                required={build}
                onChange={(event) => folderPath(event.target.value)} />
              <button type="button" className="button" onClick={choose}><Folder size={14} aria-hidden="true" />Choose folder</button>
            </div>
            {reason && <p className="field-error folder-reason" id="folder-reason">{reason}</p>}
          </div>
          <fieldset className={`team-set${draft.models ? ' open' : ''}`} aria-labelledby="l-team">
            <div className="label-row">
              <Hint className="field-label" id="l-team" about="Two to five agents. The lead writes the plan and the result summary.">Team</Hint>
              <button type="button" ref={models} className="fold-btn" aria-expanded={draft.models} aria-controls="team-grid" onClick={() => set({ models: !draft.models })}>
                <Chev />Model and effort
              </button>
              {first ? <span className="fold-meta">Suggested team</span> : presets.length > 0 && (
                <select ref={pick} className="mini-select end" aria-label="Saved teams" value={draft.preset}
                  onChange={(event) => { const picked = presets.find((p) => p.id === event.target.value); if (picked) set({ team: picked.team, lead: picked.lead, preset: picked.id, changed: false }); }}>
                  {!presets.some((p) => p.id === draft.preset) && <option value={draft.preset} disabled>Saved teams</option>}
                  {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              )}
              {/* Save team is offered only once the team differs from the saved one, and asks for its name in place. */}
              {draft.changed && !naming && <button type="button" ref={saver} className="button small" onClick={() => setNaming(true)}>Save team</button>}
              {picked && !draft.changed && !naming && <button type="button" className="text-button" onClick={(event) => deleteTeam(event.currentTarget)}>Delete team</button>}
              {naming && (
                <span className="save-team">
                  <input ref={teamName} className="mini-select" aria-label="Team name" placeholder="Team name" maxLength={60} value={name}
                    onChange={(event) => setName(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); saveTeam(); } if (event.key === 'Escape') setNaming(false); }} />
                  <button type="button" className="button small" onClick={saveTeam}>Save</button>
                  <button type="button" className="button small" onClick={() => setNaming(false)}>Cancel</button>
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
              {missing === 'team' && <p className="field-error" role="alert"><State kind="fail">Choose two to five ready agents</State></p>}
            </div>
            {note && (
              <p className="team-note">
                <State kind="warn">{note}</State>
                <button type="button" className="text-button" onClick={() => toSettings('.team-note .text-button')}>Settings</button>
              </p>
            )}
          </fieldset>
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
          {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
          <div className="form-actions">
            {cancel && <button type="button" className="button" {...press(busy, cancel)}>Cancel</button>}
            <button type="button" className="button primary" aria-busy={busy || undefined} {...press(busy, () => void start())}>Start room</button>
          </div>
          {toldLine}
        </form>
      </div>
      {confirm.element}
    </div>
  );
}
