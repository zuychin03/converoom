import { useEffect, useId, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { Folder, Link2, RefreshCw } from 'lucide-react';
import { finished, isRecord, objects, string, type Snapshot } from './api.js';
import { CopyButton, Path, State, failure, usePageError, useTold, type Run } from './components.js';
import { DEFAULT_AUTHOR, agentRows, connectAbout, connectFailures, connectable, durationChoices, earlierRooms, exportAuthor, lastBackup, limitsOf } from './conduct.js';
import { Connections } from './Connections.js';
import { press } from './focus.js';
import { useKept } from './kept.js';
import { Hint, TipBox, tipProps } from './Tip.js';
import type { ThemeChoice } from './theme.js';

const THEMES: [ThemeChoice, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];

// Saved leaves by itself, or with the next change.
function useSaved() {
  const [at, setAt] = useState(0);
  useEffect(() => {
    if (!at) return;
    const timer = setTimeout(() => setAt(0), 4000);
    return () => clearTimeout(timer);
  }, [at]);
  return { mark: <span role="status">{at > 0 && <State kind="ok">Saved</State>}</span>, show: () => setAt(Date.now()), clear: () => setAt(0) };
}
// A setting saves itself. What was typed stays until it is saved, and what is typed while that happens stays as well, so Saved
// is only said of what the row still shows. `save` answers whether it was saved. A refused one stays and reads Not saved until it is
// changed, Enter tries it again or it turns out to be saved (`same`), or it goes `back`. What was sent is kept, so the row still shows it when Settings opens again.
type Setting<T> = { value: T; sent?: T; failed?: boolean };
function useSetting<T>(key: string, same?: (value: T) => boolean) {
  const [now, put] = useKept<Setting<T> | undefined>('setting:' + key, undefined), { mark, show, clear } = useSaved(), id = useId();
  useEffect(() => () => put((last) => (!last || last.failed ? last : last.sent === undefined ? undefined : { value: last.sent, sent: last.sent })), []);
  const found = !!now?.failed && !!same?.(now.value);
  useEffect(() => { if (found) put(undefined); }, [found]);
  const set = (value: T) => {
    put((last) => ({ value, sent: last?.sent }));
    clear();
  };
  const send = (value: T, save: () => Promise<boolean>, back = false) => {
    put({ value, sent: value });
    clear();
    void save().then((saved) => put((last) => {
      // Another one was sent since.
      if (!last || last.sent !== value) return last;
      if (last.value !== value) return { value: last.value };
      if (saved) show();
      return saved || back ? undefined : { value, failed: true };
    }));
  };
  // Leaving a field follows the Enter that sent it. It does not ask again for what was refused.
  const commit = (same: boolean, save: () => Promise<boolean>, again: boolean) => {
    if (!now || now.value === now.sent || (now.failed && !again)) return;
    if (same && now.sent === undefined) put(undefined);
    else send(now.value, save);
  };
  return { typed: now?.value, set, send, commit, busy: now?.sent !== undefined || undefined, why: now?.failed ? id : undefined,
    mark: <>{mark}{now?.failed && <span id={id}><State kind="fail">Not saved</State></span>}</> };
}
// A limit is saved when its field is left or Enter is pressed, so there is no Save button to forget.
// A number outside its range stays in the field, unsaved, with what the field takes under it.
function LimitRow({ name, label, about, minutes = false, value, min, max, save }: { name: string; label: string; about: string; minutes?: boolean; value: number; min: number; max: number; save: (value: number) => Promise<boolean> }) {
  const { typed, set, commit: keep, busy, why, mark } = useSetting<string>(name, (typed) => Number(typed) === value), text = typed ?? String(value), [bad, setBad] = useState(false), id = useId();
  const commit = (again: boolean) => {
    const next = Number(text);
    if (!text.trim() || !Number.isInteger(next) || next < min || next > max) return setBad(true);
    keep(next === value, () => save(next), again);
  };
  return (
    <li className="set-row limit">
      <span className="set-name"><Hint id={id} up about={about}>{label}</Hint>{mark}</span>
      <span className="unit">
        <input type="number" inputMode="numeric" min={min} max={max} value={text} aria-labelledby={minutes ? `${id} ${id}unit` : id} aria-invalid={bad || undefined} aria-busy={busy}
          aria-describedby={bad ? id + 'error' : why} onChange={(event) => { set(event.target.value); setBad(false); }}
          onBlur={() => commit(false)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.repeat) commit(true); }} />
        {minutes && <><span aria-hidden="true">min</span><span className="sr-only" id={id + 'unit'}>minutes</span></>}
      </span>
      {bad && <p className="field-error" id={id + 'error'} role="alert"><State kind="fail">Enter {min} to {max}{minutes && ' minutes'}</State></p>}
    </li>
  );
}
// Who a result's branch is committed as. Both fields are saved together once the focus leaves the row or Enter is pressed;
// leaving both empty goes back to Converoom's own name.
function AuthorRow({ author, save }: { author: { name: string; email: string; own: boolean }; save: (args: Record<string, unknown>) => Promise<boolean> }) {
  const own = author.own ? { name: author.name, email: author.email } : { name: '', email: '' };
  const { typed, set, commit: keep, busy, why, mark } = useSetting<{ name: string; email: string }>('author', (typed) => typed.name.trim() === own.name && typed.email.trim() === own.email), { name, email } = typed ?? own, [bad, setBad] = useState(false), id = useId();
  const commit = (again: boolean) => {
    const n = name.trim(), e = email.trim();
    const none = !n && !e, wrong = !none && (!n || /[<>]/.test(n) || !/^[^\s<>@]+@[^\s<>@]+$/.test(e));
    setBad(wrong);
    if (!wrong) keep(n === own.name && e === own.email, () => save(none ? {} : { name: n, email: e }), again);
  };
  const left = (event: FocusEvent<HTMLLIElement>) => { if (!event.currentTarget.contains(event.relatedTarget)) commit(false); };
  const field = { 'aria-invalid': bad || undefined, 'aria-busy': busy, 'aria-describedby': bad ? id + 'error' : why, onKeyDown: (event: KeyboardEvent) => { if (event.key === 'Enter' && !event.repeat) commit(true); } };
  return (
    <li className="set-row author" onBlur={left}>
      <span className="set-name">
        <Hint id={id} up about={`A result's branch gets one commit, authored and committed as this person. Leave both empty to use ${DEFAULT_AUTHOR.name} <${DEFAULT_AUTHOR.email}>.`}>Commit author</Hint>{mark}
      </span>
      <span className="author-fields">
        <input value={name} maxLength={128} autoComplete="name" placeholder={DEFAULT_AUTHOR.name} aria-label="Commit author name" {...field}
          onChange={(event) => { set({ name: event.target.value, email }); setBad(false); }} />
        <input value={email} maxLength={254} autoComplete="email" spellCheck={false} placeholder={DEFAULT_AUTHOR.email} aria-label="Commit author email" {...field}
          onChange={(event) => { set({ name, email: event.target.value }); setBad(false); }} />
      </span>
      {bad && <p className="field-error" id={id + 'error'} role="alert"><State kind="fail">Enter a name and an email address, or leave both empty</State></p>}
    </li>
  );
}
// The list shows the choice at once. One that was refused goes back to what is saved, with the reason in the page's bar.
function RoomLimitRow({ value, save }: { value: number; save: (value: number) => Promise<boolean> }) {
  const { typed, send, busy, mark } = useSetting<number>('room');
  return (
    <li className="set-row">
      <span className="set-name"><Hint id="l-room" up about="A room that runs this long stops and waits for you.">Room time limit</Hint>{mark}</span>
      <select aria-labelledby="l-room" value={typed ?? value} aria-busy={busy} onChange={(event) => { const next = Number(event.target.value); send(next, () => save(next), true); }}>
        <option value={0}>Off</option>
        {durationChoices(value).map(([ms, label]) => <option key={ms} value={ms}>{label}</option>)}
      </select>
    </li>
  );
}
function AgentAction({ label, about, primary = false, busy, off, run }: { label: string; about: string; primary?: boolean; busy: boolean; off: boolean; run: () => void }) {
  const tip = useId();
  return (
    <>
      <button type="button" className={`button small${primary ? ' primary' : ''}`} aria-busy={busy || undefined} {...press(off, run)} {...tipProps(tip, { up: true })}>{label}</button>
      <TipBox id={tip}>{about}</TipBox>
    </>
  );
}
// Restoring stays on the command line, because Converoom must be stopped for it.
function Backups({ state, run, read, setError }: { state: Snapshot; run: Run; read: Run; setError: (error: string) => void }) {
  const last = lastBackup(state), [busy, setBusy] = useKept('backups', ''), [made, setMade] = useKept('backup-made', false);
  useEffect(() => () => setMade(false), []);
  const work = (key: string, job: () => Promise<boolean>) => {
    setBusy(key);
    setError('');
    setMade(false);
    job().then(setMade, (cause: unknown) => setError(failure(cause))).finally(() => setBusy(''));
  };
  const save = (args: Record<string, unknown>) => run('backup_request', args).then(() => true);
  const choose = async () => {
    const picked = await read('folder_pick', {}).catch((cause: unknown) => { throw new Error('The backup was not made. ' + failure(cause)); }), folder = isRecord(picked) ? string(picked, 'path') : '';
    return folder ? save({ folder }) : false;
  };
  return (
    <section aria-label="Backups">
      <div className="set-head">
        <h2 className="section-label">Backups</h2>
        <span className="act">
          <span role="status">{made && <State kind="ok">Backed up</State>}</span>
          <button type="button" className="button small" aria-busy={busy === 'folder' || undefined} {...press(!!busy, () => work('folder', choose))}>
            <Folder size={12} aria-hidden="true" />Back up to a folder
          </button>
          <button type="button" className="button small" aria-busy={busy === 'now' || undefined} {...press(!!busy, () => work('now', () => save({})))}>Back up now</button>
        </span>
      </div>
      <ul className="rows">
        {!last && <li className="set-row"><span className="set-name muted">No backup yet</span></li>}
        {last && (
          <>
            <li className="set-row backup">
              <span className="set-name">Last backup</span>
              <span className="backup-value"><span className="num">{last.when}</span><code><Path>{last.path}</Path></code></span>
            </li>
            <li className="set-row backup">
              <span className="set-name">
                <Hint up about="Stop Converoom with converoom stop, then run this in a terminal. Rooms that are here by then move to the backups folder first. Your agents need connecting again afterwards.">Restore</Hint>
              </span>
              <span className="backup-value command">
                <code><Path>{last.restore}</Path></code>
                <CopyButton name="Copy restore command" text={last.restore} said="Restore command copied" setError={setError} />
              </span>
            </li>
          </>
        )}
      </ul>
      <p className="quiet-line backup-note">A backup is private and not encrypted, and one on this disk does not help when the disk fails.</p>
    </section>
  );
}

const NONE: Record<string, string> = {};
export function Settings({ state, run, read, theme, back, toForm }: {
  state: Snapshot;
  run: Run;
  read: Run;
  theme: { choice: ThemeChoice; setChoice: (choice: ThemeChoice) => void };
  back?: ReactNode;
  // Set when Settings was opened from the new-room form, which keeps what was entered.
  toForm?: () => void;
}) {
  const [busy, setBusy] = useKept('settings', ''), [updated, setUpdated] = useKept('agent-updated', NONE), setError = usePageError('Settings');
  // What was done while another page was open is still said here, until this page is left.
  useEffect(() => () => setUpdated(NONE), []);
  const agents = agentRows(state.discovery), limits = limitsOf(state), chats = connectable(state.discovery), earlier = earlierRooms(state);
  const about = state.about, connectTip = useId(), { tell, element: toldLine } = useTold();
  const work = (key: string, command: string, args: Record<string, unknown>, then?: (result: unknown) => void) => {
    setBusy(key);
    setError('');
    run(command, args).then(then, (cause: unknown) => setError(failure(cause))).finally(() => setBusy(''));
  };
  // A setting saves itself while an agent may still be updating, so it does not touch what is busy.
  const save = (command: string, args: Record<string, unknown>) => {
    setError('');
    return run(command, args).then(() => true, (cause: unknown) => {
      setError(failure(cause));
      return false;
    });
  };
  const mark = (product: string, outcome: string) => setUpdated((all) => ({ ...all, [product]: outcome }));
  const update = (product: string, name: string) => {
    // What the last update said does not stand beside a new one's error.
    mark(product, '');
    work('update:' + product, 'adapter_update', { product }, (result) => {
      const done = objects(isRecord(result) ? result : {}, 'results').find((r) => r.product === product);
      if (!done) return;
      if (done.ok !== true) return setError(`${name} was not updated. ${finished(string(done, 'output').trim().split('\n').at(-1) ?? '')}`.trim());
      const outcome = string(done, 'after') && done.after !== done.before ? 'Updated' : 'Up to date';
      mark(product, outcome);
      tell(`${name}: ${outcome}`);
    });
  };
  const limit = (args: Record<string, unknown>) => save('preferences_set', args);
  // Registers Converoom with each installed agent's own program, so a room can be opened from that agent's chat.
  const connect = () => work('connect', 'adapter_autoconnect', {}, (result) => {
    const failed = connectFailures(result);
    if (failed.length) setError(finished('Chats not connected: ' + failed.join('; ')));
    else tell('Chats connected');
  });
  return (
    <div className="page-scroll">
      <div className="page-inner slim">
        <div className="page-top">
          {back}
          <h1 className="page-title" tabIndex={-1}>Settings</h1>
          {toForm && <button type="button" className="button small end" onClick={toForm}>Back to new room</button>}
        </div>
        <div className="settings">
          <section aria-label="Agents">
            <div className="set-head">
              <h2 className="section-label">Agents</h2>
              <span className="act">
                {chats.length > 0 && (
                  <>
                    <button type="button" className="button small" aria-busy={busy === 'connect' || undefined} {...press(!!busy, connect)} {...tipProps(connectTip, { up: true })}>
                      <Link2 size={12} aria-hidden="true" />Connect chats
                    </button>
                    <TipBox id={connectTip}>{connectAbout(chats)}</TipBox>
                  </>
                )}
                <button type="button" className="button small" aria-busy={busy === 'check' || undefined}
                  {...press(!!busy, () => work('check', 'adapter_discover', { refresh: true }, () => tell('Agents checked')))}>
                  <RefreshCw size={12} aria-hidden="true" />Check again
                </button>
              </span>
              {toldLine}
            </div>
            {agents.length > 0 && (
              <ul className="rows">
                {agents.map((agent) => (
                  <li key={agent.product} className="set-row agent">
                    <span className="who">{agent.name}</span>
                    <code className="ver">{agent.version}</code>
                    <span className="agent-states">
                      <State kind={agent.kind}>{agent.label === 'Sign in needed' && !agent.signIn ? <Hint about={`Converoom cannot open ${agent.name}'s sign-in. Sign in with ${agent.name} itself, then choose Check again.`}>{agent.label}</Hint> : agent.label}</State>
                      {agent.chat !== undefined && agent.label !== 'Not connected' && <State kind={agent.chat ? 'ok' : 'idle'}>{agent.chat ? 'Chat connected' : 'Chat not connected'}</State>}
                    </span>
                    <span className="act" {...((agent.signIn || agent.update) && { role: 'group', 'aria-label': agent.name })}>
                      {updated[agent.product] && <State kind="ok">{updated[agent.product]}</State>}
                      {agent.signIn && (
                        <AgentAction label="Sign in" primary busy={busy === 'sign:' + agent.product} off={!!busy}
                          about={`Opens a console window that runs ${agent.name}'s own sign-in. Choose Check again when you have finished.`}
                          run={() => work('sign:' + agent.product, 'adapter_sign_in', { product: agent.product })} />
                      )}
                      {agent.update && (
                        <AgentAction label="Update" busy={busy === 'update:' + agent.product} off={!!busy}
                          about={`Runs ${agent.name}'s own update command. It can take a few minutes, and an agent with a turn in progress is skipped.`}
                          run={() => update(agent.product, agent.name)} />
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="Limits">
            <div className="set-head"><h2 className="section-label">Limits for new rooms</h2></div>
            <ul className="rows">
              <LimitRow name="turn" label="Turn limit" minutes value={Math.round(limits.maxTurnMs / 60000)} min={1} max={1440} save={(minutes) => limit({ maxTurnMs: minutes * 60000 })}
                about="The longest one agent may work without stopping. A turn that reaches it keeps its work and is continued once." />
              <LimitRow name="request" label="Request limit" minutes value={Math.round(limits.maxRequestMs / 60000)} min={1} max={60} save={(minutes) => limit({ maxRequestMs: minutes * 60000 })}
                about="How long an agent waits for your answer when it asks to use a tool. After that it goes on without the tool. The wait counts towards the turn limit." />
              <LimitRow name="reworks" label="Rework rounds" value={limits.maxReworks} min={0} max={5} save={(maxReworks) => limit({ maxReworks })}
                about="How many times a rejected part goes back to its builder before it is left out of the result." />
              <RoomLimitRow value={limits.maxDurationMs ?? 0} save={(ms) => limit({ maxDurationMs: ms || null })} />
            </ul>
          </section>
          <section aria-label="Results">
            <div className="set-head"><h2 className="section-label">Results</h2></div>
            <ul className="rows">
              <AuthorRow author={exportAuthor(state)} save={(args) => save('export_author_update', args)} />
            </ul>
          </section>
          <section aria-label="Appearance">
            <div className="set-head"><h2 className="section-label">Appearance</h2></div>
            <ul className="rows">
              <li className="set-row">
                <span className="set-name" id="l-theme">Theme</span>
                <span className="seg" role="group" aria-labelledby="l-theme">
                  {THEMES.map(([choice, label]) => (
                    <button key={choice} type="button" aria-pressed={theme.choice === choice} onClick={() => theme.setChoice(choice)}>{label}</button>
                  ))}
                </span>
              </li>
            </ul>
          </section>
          <Connections state={state} run={run} read={read} setError={setError} />
          <Backups state={state} run={run} read={read} setError={setError} />
          {about && (
            <section aria-label="About">
              <div className="set-head"><h2 className="section-label">About</h2></div>
              <ul className="rows">
                {string(about, 'version') && <li className="set-row"><span className="set-name">Version</span><code>{string(about, 'version')}</code></li>}
                {string(about, 'dataDir') && (
                  <li className="set-row">
                    <span className="set-name"><Hint up about="Rooms, plans and results are kept here on this computer.">Data folder</Hint></span>
                    <code><Path>{string(about, 'dataDir')}</Path></code>
                  </li>
                )}
                {earlier && (
                  <li className="set-row">
                    <span className="set-name">
                      <Hint up about="Rooms from a version before 0.5.0. They are untouched in this file in the data folder, and the README says how to read them.">Earlier rooms</Hint>
                    </span>
                    <code>{earlier.rooms} in {earlier.file}</code>
                  </li>
                )}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
