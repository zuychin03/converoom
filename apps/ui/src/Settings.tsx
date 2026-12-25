import { useEffect, useId, useState, type FocusEvent, type ReactNode } from 'react';
import { Check, Copy, Folder, Link2, RefreshCw } from 'lucide-react';
import { isRecord, objects, string, type Snapshot } from './api.js';
import { ErrorNotice, State, useTold, type Run } from './components.js';
import { DEFAULT_AUTHOR, agentRows, connectAbout, connectFailures, connectable, durationChoices, earlierRooms, exportAuthor, lastBackup, limitsOf } from './conduct.js';
import { Connections } from './Connections.js';
import { press } from './focus.js';
import { Hint, Named, TipBox, tipProps } from './Tip.js';
import type { ThemeChoice } from './theme.js';

const THEMES: [ThemeChoice, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];

// A limit is saved when its field is left or Enter is pressed, so there is no Save button to forget.
// A number outside its range stays in the field, unsaved, with what the field takes under it.
function LimitRow({ label, about, minutes = false, value, min, max, save }: { label: string; about: string; minutes?: boolean; value: number; min: number; max: number; save: (value: number) => void }) {
  const [text, setText] = useState(String(value)), [bad, setBad] = useState(false), id = useId();
  useEffect(() => {
    setText(String(value));
    setBad(false);
  }, [value]);
  const commit = () => {
    const next = Math.round(Number(text));
    if (!text.trim() || !Number.isFinite(next) || next < min || next > max) return setBad(true);
    setText(String(next));
    if (next !== value) save(next);
  };
  return (
    <li className="set-row limit">
      <span className="set-name"><Hint id={id} up about={about}>{label}</Hint></span>
      <span className="unit">
        <input type="number" inputMode="numeric" min={min} max={max} value={text} aria-labelledby={minutes ? `${id} ${id}unit` : id} aria-invalid={bad || undefined}
          aria-describedby={bad ? id + 'error' : undefined} onChange={(event) => { setText(event.target.value); setBad(false); }}
          onBlur={commit} onKeyDown={(event) => { if (event.key === 'Enter') commit(); }} />
        <span className={minutes ? undefined : 'unit-gap'} aria-hidden="true">min</span>{minutes && <span className="sr-only" id={id + 'unit'}>minutes</span>}
      </span>
      {bad && <p className="field-error" id={id + 'error'} role="alert"><State kind="fail">Enter {min} to {max}{minutes && ' minutes'}</State></p>}
    </li>
  );
}
// Who a result's branch is committed as. Both fields are saved together once the focus leaves the row or Enter is pressed;
// leaving both empty goes back to Converoom's own name.
function AuthorRow({ author, save }: { author: { name: string; email: string; own: boolean }; save: (args: Record<string, unknown>) => void }) {
  const kept = author.own ? `${author.name}|${author.email}` : '|';
  const [name, setName] = useState(author.own ? author.name : ''), [email, setEmail] = useState(author.own ? author.email : ''), [bad, setBad] = useState(false), id = useId();
  useEffect(() => {
    setName(author.own ? author.name : '');
    setEmail(author.own ? author.email : '');
  }, [kept]);
  const commit = () => {
    const n = name.trim(), e = email.trim();
    if (`${n}|${e}` === kept) return setBad(false);
    if (!n && !e) return save({});
    if (!n || /[<>]/.test(n) || !/^[^\s<>@]+@[^\s<>@]+$/.test(e)) return setBad(true);
    setBad(false);
    save({ name: n, email: e });
  };
  const left = (event: FocusEvent<HTMLLIElement>) => { if (!event.currentTarget.contains(event.relatedTarget)) commit(); };
  return (
    <li className="set-row author" onBlur={left} onKeyDown={(event) => { if (event.key === 'Enter') commit(); }}>
      <span className="set-name">
        <Hint id={id} up about={`A result's branch gets one commit, authored and committed as this person. Leave both empty to use ${DEFAULT_AUTHOR.name} <${DEFAULT_AUTHOR.email}>.`}>Commit author</Hint>
      </span>
      <span className="author-fields">
        <input value={name} maxLength={128} autoComplete="name" placeholder={DEFAULT_AUTHOR.name} aria-label="Commit author name" aria-invalid={bad || undefined}
          aria-describedby={bad ? id + 'error' : undefined} onChange={(event) => setName(event.target.value)} />
        <input value={email} maxLength={254} autoComplete="email" spellCheck={false} placeholder={DEFAULT_AUTHOR.email} aria-label="Commit author email" aria-invalid={bad || undefined}
          aria-describedby={bad ? id + 'error' : undefined} onChange={(event) => setEmail(event.target.value)} />
      </span>
      {bad && <p className="field-error" id={id + 'error'} role="alert"><State kind="fail">Enter a name and an email address, or leave both empty</State></p>}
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
function Backups({ state, run, read }: { state: Snapshot; run: Run; read: Run }) {
  const last = lastBackup(state), [busy, setBusy] = useState(''), [error, setError] = useState(''), [made, setMade] = useState(false), [copied, setCopied] = useState(false);
  const fail = (cause: unknown) => setError(cause instanceof Error ? cause.message : 'The backup was not made. Try again.');
  const work = (key: string, job: () => Promise<boolean>) => {
    setBusy(key);
    setError('');
    setMade(false);
    job().then(setMade, fail).finally(() => setBusy(''));
  };
  const save = (args: Record<string, unknown>) => run('backup_request', args).then(() => true);
  const choose = async () => {
    const picked = await read('folder_pick', {}), folder = isRecord(picked) ? string(picked, 'path') : '';
    return folder ? save({ folder }) : false;
  };
  const copy = () => void navigator.clipboard.writeText(last?.restore ?? '').then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, fail);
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
      {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
      <ul className="rows">
        {!last && <li className="set-row"><span className="set-name muted">No backup yet</span></li>}
        {last && (
          <>
            <li className="set-row backup">
              <span className="set-name">Last backup</span>
              <span className="backup-value"><span className="num">{last.when}</span><code>{last.path}</code></span>
            </li>
            <li className="set-row backup">
              <span className="set-name">
                <Hint up about="Stop Converoom with converoom stop, then run this in a terminal. Rooms that are here by then move to the backups folder first. Your agents need connecting again afterwards.">Restore</Hint>
              </span>
              <span className="backup-value command">
                <code>{last.restore}</code>
                <Named name="Copy restore command">
                  {(name) => (
                    <button type="button" className="icon-button small" onClick={copy} {...name}>
                      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                    </button>
                  )}
                </Named>
                <span className="sr-only" role="status">{copied ? 'Restore command copied' : ''}</span>
              </span>
            </li>
          </>
        )}
      </ul>
      <p className="quiet-line backup-note">A backup is private and not encrypted, and one on this disk does not help when the disk fails.</p>
    </section>
  );
}

export function Settings({ state, run, read, theme, back, toForm }: {
  state: Snapshot;
  run: Run;
  read: Run;
  theme: { choice: ThemeChoice; setChoice: (choice: ThemeChoice) => void };
  back?: ReactNode;
  // Set when Settings was opened from the new-room form, which keeps what was entered.
  toForm?: () => void;
}) {
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [updated, setUpdated] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(0), [authorSaved, setAuthorSaved] = useState(false);
  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(0), 4000);
    return () => clearTimeout(timer);
  }, [saved]);
  const agents = agentRows(state.discovery), limits = limitsOf(state), chats = connectable(state.discovery), earlier = earlierRooms(state);
  const about = state.about, connectTip = useId(), { tell, element: toldLine } = useTold();
  const work = (key: string, command: string, args: Record<string, unknown>, then?: (result: unknown) => void) => {
    setBusy(key);
    setError('');
    run(command, args).then(then, (cause: unknown) => setError(cause instanceof Error ? cause.message : 'That did not work. Try again.')).finally(() => setBusy(''));
  };
  const update = (product: string, name: string) => work('update:' + product, 'adapter_update', { product }, (result) => {
    const done = objects(isRecord(result) ? result : {}, 'results').find((r) => r.product === product);
    if (!done) return;
    if (done.ok !== true) return setError(`${name} was not updated. ${string(done, 'output').trim().split('\n').at(-1) ?? ''}`);
    const outcome = string(done, 'after') && done.after !== done.before ? 'Updated' : 'Up to date';
    setUpdated((all) => ({ ...all, [product]: outcome }));
    tell(`${name}: ${outcome}`);
  });
  const limit = (args: Record<string, unknown>) => work('limits', 'preferences_set', args, () => setSaved(Date.now()));
  // Registers Converoom with each installed agent's own program, so a room can be opened from that agent's chat.
  const connect = () => work('connect', 'adapter_autoconnect', {}, (result) => {
    const failed = connectFailures(result);
    if (failed.length) setError('Not connected: ' + failed.join('; '));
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
        {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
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
                      <State kind={agent.kind}>{agent.label}</State>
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
            <div className="set-head">
              <h2 className="section-label">Limits for new rooms</h2>
              <span role="status">{saved > 0 && <State kind="ok">Saved</State>}</span>
            </div>
            <ul className="rows">
              <LimitRow label="Turn limit" minutes value={Math.round(limits.maxTurnMs / 60000)} min={1} max={1440} save={(minutes) => limit({ maxTurnMs: minutes * 60000 })}
                about="The longest one agent may work without stopping. A turn that reaches it keeps its work and is continued once." />
              <LimitRow label="Request limit" minutes value={Math.round(limits.maxRequestMs / 60000)} min={1} max={60} save={(minutes) => limit({ maxRequestMs: minutes * 60000 })}
                about="How long an agent waits for your answer when it asks to use a tool. After that it goes on without the tool. The wait counts towards the turn limit." />
              <LimitRow label="Rework rounds" value={limits.maxReworks} min={0} max={5} save={(maxReworks) => limit({ maxReworks })}
                about="How many times a rejected part goes back to its builder before it is left out of the result." />
              <li className="set-row">
                <span className="set-name"><Hint id="l-room" up about="A room that runs this long stops and waits for you.">Room time limit</Hint></span>
                <select aria-labelledby="l-room" value={limits.maxDurationMs ?? 0} onChange={(event) => limit({ maxDurationMs: Number(event.target.value) || null })}>
                  <option value={0}>Off</option>
                  {durationChoices(limits.maxDurationMs).map(([ms, label]) => <option key={ms} value={ms}>{label}</option>)}
                </select>
              </li>
            </ul>
          </section>
          <section aria-label="Results">
            <div className="set-head">
              <h2 className="section-label">Results</h2>
              <span role="status">{busy === '' && authorSaved && <State kind="ok">Saved</State>}</span>
            </div>
            <ul className="rows">
              <AuthorRow author={exportAuthor(state)} save={(args) => { setAuthorSaved(false); work('author', 'export_author_update', args, () => setAuthorSaved(true)); }} />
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
          <Connections state={state} run={run} read={read} />
          <Backups state={state} run={run} read={read} />
          {about && (
            <section aria-label="About">
              <div className="set-head"><h2 className="section-label">About</h2></div>
              <ul className="rows">
                {string(about, 'version') && <li className="set-row"><span className="set-name">Version</span><code>{string(about, 'version')}</code></li>}
                {string(about, 'dataDir') && (
                  <li className="set-row">
                    <span className="set-name"><Hint up about="Rooms, plans and results are kept here on this computer.">Data folder</Hint></span>
                    <code>{string(about, 'dataDir')}</code>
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
