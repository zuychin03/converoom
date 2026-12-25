import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { RefreshCw, Wifi, WifiOff } from 'lucide-react';
import { ApiError, createClient, isRecord, list, string, type RecordData, type Snapshot } from './api.js';
import { Brand } from './App.js';
import { ErrorNotice, State, Status, Who, useConfirm, useNews, useTold, useWide, type Run } from './components.js';
import { budgetLine, guestNews, guestState, publicMessages } from './conduct.js';
import { press } from './focus.js';
import { ConductedRead } from './Guest.js';
import { num } from './model.js';
import { Entries } from './RoomPage.js';
import { useTheme, type ThemeChoice } from './theme.js';
import { coalesce } from './refresh.js';
import { Hint, TipBox, tipProps, useTips } from './Tip.js';

// The browser of a person invited to someone else's room, at /shared. In a conducted room that person is a reader: they follow the
// room, share text files and say whether the room may ask their own agents for turns. Its owner decides, and nothing of the project is sent.
const client = createClient(undefined, true);
const read: Run = (name, args) => client.command(name, args);
const VIEWS = { room: 'Room', members: 'Members', artefacts: 'Artefacts' } as const;
type View = keyof typeof VIEWS;
const THEMES: [ThemeChoice, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];
const failure = (cause: unknown, fallback = 'That did not work. Try again.') => (cause instanceof Error ? cause.message : fallback);

function RoomView({ room, state, ownerId, me, wide }: { room: RecordData; state: Snapshot; ownerId: string; me: string; wide: boolean }) {
  const roomId = string(room, 'id'), s = guestState(room), title = string(room, 'title') || 'Untitled room', goal = string(room, 'objective');
  const entries = publicMessages(state, roomId, me), { tell, element: toldLine } = useTold();
  useNews(() => guestNews(room), tell);
  return (
    <div className="page-scroll">
      <div className="page-inner">
        <header className="rp-head">
          <div className="rp-top">
            <h1 className="rp-title" tabIndex={-1}>{title}</h1>
            <div className="rp-actions"><Status kind={s.kind}>{s.label}</Status>{toldLine}</div>
          </div>
          {goal && goal !== title && <p className="rp-goal">{goal}</p>}
        </header>
        {isRecord(room.conducted) && <ConductedRead room={room} mine={(seat) => !!ownerId && seat.ownerId === ownerId} wide={wide} />}
        {entries.length > 0 && (
          <section aria-label="Discussion">
            <div className="block-head"><h2 className="section-label">Discussion</h2><span className="fold-meta">{entries.length} {entries.length === 1 ? 'message' : 'messages'}</span></div>
            <Entries entries={entries} />
          </section>
        )}
      </div>
    </div>
  );
}

// Whether the room may ask one of the participant's own agents for turns, and how many. In a conducted room only its owner asks,
// through the conductor. The room's owner holds this consent; each turn Converoom starts for it still waits for the participant
// on their own computer, unless they gave standing consent there.
function ConsentEditor({ seat, consent, roomOwnerId, run }: { seat: RecordData; consent?: RecordData; roomOwnerId: string; run: Run }) {
  // A consent that names no one lets no one ask, so it reads as none.
  const given = consent?.status === 'active' && list(consent, 'allowedSenderOwnerIds').includes(roomOwnerId);
  const [allowed, setAllowed] = useState(given);
  const [turns, setTurns] = useState(String(num(consent ?? {}, 'maxTurns') ?? 3)), [seconds, setSeconds] = useState(String(Math.round((num(consent ?? {}, 'maxTurnMs') ?? 60000) / 1000)));
  const [error, setError] = useState(''), [saved, setSaved] = useState(false), [busy, setBusy] = useState(false), id = useId();
  const whole = (text: string, max: number) => Number.isInteger(Number(text)) && Number(text) >= 1 && Number(text) <= max;
  const save = () => {
    setBusy(true);
    setError('');
    setSaved(false);
    run('owner_consent_update', { roomId: seat.roomId, seatId: seat.id, allowedSenderOwnerIds: allowed ? [roomOwnerId] : [], maxTurns: Number(turns), maxTurnMs: Number(seconds) * 1000 })
      .then(() => setSaved(true), (cause: unknown) => setError(failure(cause))).finally(() => setBusy(false));
  };
  return (
    <li className="person">
      <div className="person-head">
        <Who id={string(seat, 'id')} name={string(seat, 'name')} />
        <span className="muted">{given ? budgetLine(num(consent, 'maxTurns') ?? 0, num(consent, 'maxTurnMs') ?? 0) : 'No consent'}</span>
      </div>
      <div className="invite consent" role="group" aria-label={`Room consent for ${string(seat, 'name')}`}>
        <label className="check-field wide">
          <input type="checkbox" checked={allowed} disabled={busy} onChange={(event) => { setSaved(false); setAllowed(event.target.checked); }} {...tipProps(id + 'tip')} />
          <span>The room's owner may ask this agent for turns</span>
        </label>
        <TipBox id={id + 'tip'}>
          The room asks your agent only while this is on, inside the turns and the time set here. A turn that Converoom starts for it still waits for you on your own computer, unless you gave standing consent there.
        </TipBox>
        <div className="field">
          <Hint className="field-label" id={id + 'turns'} about="How many turns in this room your agent may be asked for in all.">Turns</Hint>
          <input type="number" inputMode="numeric" min={1} max={60} value={turns} disabled={busy} aria-labelledby={id + 'turns'} onChange={(event) => { setSaved(false); setTurns(event.target.value); }} />
        </div>
        <div className="field">
          <Hint className="field-label" id={id + 'each'} about="The longest one of those turns may run.">Seconds a turn</Hint>
          <input type="number" inputMode="numeric" min={1} max={600} value={seconds} disabled={busy} aria-labelledby={id + 'each'} onChange={(event) => { setSaved(false); setSeconds(event.target.value); }} />
        </div>
        {error && <div className="wide"><ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice></div>}
        <div className="card-actions">
          <span role="status">{saved && <State kind="ok">Saved</State>}</span>
          <button type="button" className="button small" aria-busy={busy || undefined} {...press(busy || !whole(turns, 60) || !whole(seconds, 600), save)}>Save room consent</button>
        </div>
      </div>
    </li>
  );
}

function MembersView({ room, state, ownerId, run }: { room: RecordData; state: Snapshot; ownerId: string; run: Run }) {
  const roomId = string(room, 'id'), roomOwnerId = string(room, 'ownerId'), members = state.members.filter((m) => m.roomId === roomId);
  const own = state.seats.filter((s) => s.roomId === roomId && s.status !== 'left' && s.ownerId === ownerId);
  return (
    <div className="page-scroll">
      <div className="page-inner slim">
        <div className="page-top"><h1 className="page-title" tabIndex={-1}>Members</h1></div>
        <div className="settings">
          <section aria-label="People">
            <div className="set-head"><h2 className="section-label">People</h2></div>
            <ul className="rows">
              {members.map((m) => (
                <li key={string(m, 'id')} className="person">
                  <div className="person-head">
                    <span className="row-title">{string(m, 'displayName')}</span>
                    <span className="tag">{m.ownerId === roomOwnerId ? 'Owner' : m.role === 'observer' ? 'Observer' : 'Participant'}</span>
                    {m.ownerId === ownerId && <span className="tag">You</span>}
                  </div>
                  <p className="paths"><span>Owner {string(m, 'ownerId')}</span><span>Generation {String(m.generation ?? '')}</span></p>
                </li>
              ))}
            </ul>
          </section>
          <section aria-label="My agents">
            <div className="set-head">
              <h2 className="section-label">My agents</h2>
            </div>
            {own.length === 0 && (
              <p className="quiet-line">
                <Hint about="Connect one of your agents to this room from your own Converoom, under Settings, Connections. It then appears here.">No agent of yours is in this room</Hint>
              </p>
            )}
            <ul className="rows">
              {own.map((seat) => <ConsentEditor key={string(seat, 'id')} seat={seat} consent={state.ownerConsents.find((c) => c.seatId === seat.id)} roomOwnerId={roomOwnerId} run={run} />)}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

function ArtefactsView({ room, state, run, ask }: { room: RecordData; state: Snapshot; run: Run; ask: ReturnType<typeof useConfirm>['ask'] }) {
  const roomId = string(room, 'id'), members = state.members.filter((m) => m.roomId === roomId), id = useId();
  const [name, setName] = useState('review.md'), [content, setContent] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [shown, setShown] = useState<{ id: string; name: string; content: string }>(), { tell, element: toldLine } = useTold();
  const fail = (cause: unknown) => setError(failure(cause));
  const by = (ownerId: unknown) => (ownerId === room.ownerId ? 'Room owner' : string(members.find((m) => m.ownerId === ownerId) ?? {}, 'displayName', 'Someone who left'));
  async function review(opener: HTMLElement) {
    setError('');
    try {
      const bytes = new TextEncoder().encode(content);
      if (!name.trim() || !content) throw new Error('Enter a name and the text to share.');
      if (bytes.length > 1048576) throw new Error('A file is 1 MiB at most.');
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
      ask({ question: `Publish ${name.trim()} (${bytes.length} bytes, digest ${digest.slice(0, 16)}) to everyone in this room? It cannot be changed afterwards.`, label: 'Publish to room',
        run: () => {
          setBusy(true);
          run('shared_artefact_publish', { roomId, name: name.trim(), content, digest, mimeType: name.trim().endsWith('.md') ? 'text/markdown' : 'text/plain' })
            .then(() => {
              setContent('');
              tell('File published');
            }, fail).finally(() => setBusy(false));
        } }, opener);
    } catch (cause) {
      fail(cause);
    }
  }
  const open = (artefactId: string) => read('shared_artefact_get', { roomId, artefactId }).then((result) => {
    if (isRecord(result)) setShown({ id: artefactId, name: string(result, 'name'), content: string(result, 'content') });
  }, fail);
  const history = () => client.exportPage().then((page) => {
    if (isRecord(page)) setShown({ id: 'history', name: 'Bounded Markdown history page', content: string(page, 'markdown') });
  }, fail);
  const artefacts = state.sharedArtefacts.filter((a) => a.roomId === roomId);
  return (
    <div className="page-scroll">
      <div className="page-inner slim">
        <div className="page-top"><h1 className="page-title" tabIndex={-1}>Artefacts</h1>{toldLine}</div>
        {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
        <div className="settings">
          <section aria-label="Share a file">
            <div className="set-head">
              <h2 className="section-label"><Hint about="Text or Markdown that everyone in the room can read. 1 MiB each at most, and a published file cannot be changed.">Share a file</Hint></h2>
            </div>
            <div className="invite" role="group" aria-label="Share a file">
              <div className="field wide">
                <label className="field-label" htmlFor={id}>Artefact name</label>
                <input id={id} className="code-input" value={name} maxLength={256} autoComplete="off" spellCheck={false} onChange={(event) => setName(event.target.value)} />
              </div>
              <div className="field wide">
                <label className="field-label" htmlFor={id + 'text'}>Reviewed public content</label>
                <textarea id={id + 'text'} rows={6} value={content} onChange={(event) => setContent(event.target.value)} />
              </div>
              <div className="card-actions">
                <button type="button" className="button" {...press(busy || string(room, 'lifecycle') !== 'active', (event) => void review(event.currentTarget))}>Review publication</button>
              </div>
            </div>
          </section>
          <section aria-label="Files">
            <div className="set-head">
              <h2 className="section-label">Files</h2>
              <button type="button" className="button small" onClick={() => void history()}>Review Markdown history page</button>
            </div>
            <ul className="rows">
              {artefacts.map((a) => (
                <li key={string(a, 'id')} className="person">
                  <div className="person-head">
                    <code className="row-title">{string(a, 'name')}</code><span className="muted">{by(a.ownerId)}</span><span className="muted">{String(a.bytes ?? 0)} bytes</span>
                    <span className="act"><button type="button" className="button small" onClick={() => void open(string(a, 'id'))}>Read {string(a, 'name')}</button></span>
                  </div>
                  <p className="paths"><span>Digest {string(a, 'digest')}</span></p>
                </li>
              ))}
            </ul>
          </section>
          {shown && (
            <section aria-label="Artefact content">
              <div className="set-head"><h2 className="section-label">{shown.name}</h2><button type="button" className="button small" onClick={() => setShown(undefined)}>Hide</button></div>
              <pre tabIndex={0} aria-label={'Content of ' + shown.name}>{shown.content}</pre>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

// The tips' handlers sit on the page's root, which is on the page only once the person is in the room.
function Frame({ children }: { children: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  useTips(root);
  return <div className="shell at-page shared-shell" ref={root}>{children}</div>;
}

export function SharedApp() {
  const [session, setSession] = useState<RecordData>(), [snapshot, setSnapshot] = useState<Snapshot>();
  const [phase, setPhase] = useState<'checking' | 'join' | 'pending' | 'ready'>('checking');
  const [roomId, setRoomId] = useState(''), [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState(''), [bootError, setBootError] = useState(''), [busy, setBusy] = useState(false);
  const [view, setView] = useState<View>('room'), [connected, setConnected] = useState(false);
  const stream = useRef<EventSource | null>(null), [streamEpoch, setStreamEpoch] = useState(0);
  const theme = useTheme(), wide = useWide(), confirm = useConfirm();
  const refresh = useMemo(() => coalesce(async () => {
    try {
      const current = await client.session(); setSession(current); setRoomId(string(current, 'roomId')); setBootError('');
      if (current.membershipStatus !== 'active') { setPhase('pending'); setSnapshot(undefined); return; }
      setSnapshot(await client.state()); setPhase('ready'); setError('');
      if (stream.current?.readyState === EventSource.OPEN) setConnected(true);
    } catch (e) {
      const refused = e instanceof ApiError && (e.status === 401 || e.status === 403);
      if (refused) { setSnapshot(undefined); setSession(undefined); setView('room'); setPhase('join'); }
      // Only a refused session goes to Join. While checking, anything else keeps the check on screen with Retry.
      if (!refused && phase === 'checking') setBootError(e instanceof Error ? e.message : 'Private room unavailable');
      else if (!(e instanceof ApiError && e.status === 401 && phase === 'checking')) setError(e instanceof Error ? e.message : 'Private room unavailable');
      setConnected(false);
    }
  }), [phase]);
  // A stream refused by the server, such as with a 503, stays closed, so recovery opens it again, one stream at a time.
  const recover = () => {
    if (stream.current?.readyState === EventSource.CLOSED) setStreamEpoch((n) => n + 1);
    void refresh();
  };
  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    if (phase === 'checking' ? !bootError : phase !== 'pending' && phase !== 'ready') return;
    const timer = phase === 'checking' ? undefined : setInterval(recover, phase === 'pending' ? 2000 : 12000);
    window.addEventListener('focus', recover); window.addEventListener('online', recover);
    return () => { clearInterval(timer); window.removeEventListener('focus', recover); window.removeEventListener('online', recover); };
  }, [phase, refresh, bootError]);
  useEffect(() => {
    if (phase !== 'ready') return;
    const events = new EventSource(client.eventsPath);
    stream.current = events;
    events.onopen = () => setConnected(true); events.onerror = () => { setConnected(false); void refresh(); };
    events.addEventListener('room', () => void refresh());
    return () => { events.close(); if (stream.current === events) stream.current = null; };
  }, [phase, refresh, streamEpoch]);
  const run: Run = async (name, args) => {
    try { const result = await client.command(name, { ...args, clientKey: crypto.randomUUID() }); await refresh(); return result; }
    catch (e) { await refresh(); throw e; }
  };
  const actor = session && isRecord(session.actor) ? session.actor : {};
  const room = snapshot?.rooms[0];
  const roomTitle = room ? string(room, 'title') : '';
  useEffect(() => {
    document.title = phase === 'ready' ? [view === 'room' ? '' : VIEWS[view], roomTitle, 'Converoom'].filter(Boolean).join(' · ') : 'Converoom';
  }, [phase, view, roomTitle]);
  const authorizationRequest = new URL(window.location.href).searchParams.get('authorization_request');
  if (phase === 'checking') return <main className="boot"><Brand /><p role="status">Checking private room membership…</p>
    {bootError && <><ErrorNotice>{bootError}</ErrorNotice><button type="button" className="button" onClick={() => void refresh()}>Retry</button></>}</main>;
  if (phase === 'join' || phase === 'pending') return <div className="pair"><header className="pair-head"><Brand /><span>Private shared discussion</span></header>
    <main className="pair-body"><div className="pair-copy"><h1>{phase === 'pending' ? 'Waiting for your inviter' : 'Join your private room'}</h1>
      <p>Use the one-use invitation from the room owner. Membership allows public room access. Native execution requires approval on your own machine.</p></div>
      {phase === 'pending' ? <section className="panel"><h2>Confirmation pending</h2><p>{string(session ?? {}, 'displayName')} · generation {String(session?.generation)}</p>
        <p className="record-id">Your owner identity: {string(actor, 'ownerId')}</p><p>Confirm this identity with the inviter before they activate membership.</p><button className="button" onClick={() => void refresh()}>Check confirmation</button></section>
        : <form className="pair-form" onSubmit={(e) => { e.preventDefault(); if (busy) return; setBusy(true); setError(''); void client.join(roomId.trim(), code.trim(), recovery).then(async () => { setCode(''); await refresh(); }).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Join failed')).finally(() => setBusy(false)); }}>
          <label className="field"><span className="field-label">Shared room ID</span><input required value={roomId} onChange={(e) => setRoomId(e.target.value)} /></label>
          <label className="field"><span className="field-label">Invitation code</span><input required autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} /></label>
          <label className="check-field"><input type="checkbox" checked={recovery} onChange={(e) => setRecovery(e.target.checked)} /><span>Recover my existing identity</span></label>
          <p>Returning after session expiry? Ask the room owner for a recovery code. Your identity and history stay intact; reconnect agents and approve fresh consent after confirmation.</p>
          <button className="button primary" aria-disabled={busy || undefined} aria-busy={busy || undefined}>Redeem invitation</button>
        </form>}{error && <ErrorNotice>{error}</ErrorNotice>}</main></div>;
  const ownerId = string(actor, 'ownerId'), me = string(actor, 'principalId');
  return (
    <Frame>
      <a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById('main-content')?.focus(); }}>Skip to content</a>
      <header className="shared-top">
        <Brand />
        <nav className="shared-nav" aria-label="Shared room">
          {(Object.keys(VIEWS) as View[]).map((v) => <button key={v} type="button" aria-current={view === v ? 'page' : undefined} onClick={() => setView(v)}>{VIEWS[v]}</button>)}
        </nav>
        <div className="shared-end">
          <span className={`state state-${connected ? 'ok' : 'warn'}`}>
            {connected ? <Wifi size={14} aria-hidden="true" /> : <WifiOff size={14} aria-hidden="true" />}<span className="connection-text">{connected ? 'Connected' : 'Reconnecting'}</span>
          </span>
          <select aria-label="Theme" value={theme.choice} onChange={(event) => theme.setChoice(event.target.value as ThemeChoice)}>
            {THEMES.map(([choice, label]) => <option key={choice} value={choice}>{label}</option>)}
          </select>
          <button type="button" className="button small" onClick={recover}><RefreshCw size={12} aria-hidden="true" />Refresh</button>
        </div>
      </header>
      <main className="page" id="main-content" tabIndex={-1}>
        {error && <div className="global-error"><ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice></div>}
        {authorizationRequest && <p className="shared-approve"><a className="button primary" href={'/shared/authorize?request=' + encodeURIComponent(authorizationRequest)}>Review bridge access</a></p>}
        {snapshot && room && (view === 'members' ? <MembersView room={room} state={snapshot} ownerId={ownerId} run={run} />
          : view === 'artefacts' ? <ArtefactsView room={room} state={snapshot} run={run} ask={confirm.ask} />
            : <RoomView room={room} state={snapshot} ownerId={ownerId} me={me} wide={wide} />)}
      </main>
      {confirm.element}
    </Frame>
  );
}
