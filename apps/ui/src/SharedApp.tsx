import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Wifi, WifiOff } from 'lucide-react';
import { ApiError, createClient, isRecord, list, objects, string, type RecordData, type Snapshot } from './api.js';
import { Brand } from './App.js';
import { BudgetFields, CopyButton, ErrorNotice, FileFields, FileWait, PageBar, SeatCodes, State, Status, Who, budgetFits, failure, fileFits, useAllowance, useAway, useConfirm, useForget, useNews, useOwnError, usePageError, useTold, useWide, type Run } from './components.js';
import { budgetLine, guestNews, guestState, publicMessages, roomGoal, roomTitle } from './conduct.js';
import { press } from './focus.js';
import { ConductedRead } from './Guest.js';
import { useKept } from './kept.js';
import { Goal, Markdown } from './Markdown.js';
import { fmtBytes, num, roomEnded, seatCodes } from './model.js';
import { SharedFile } from './People.js';
import { Entries } from './RoomPage.js';
import { useTheme, type ThemeChoice } from './theme.js';
import { coalesce, shown } from './refresh.js';
import { Hint, TipBox, TipRoot, tipProps } from './Tip.js';

// The browser of a person invited to someone else's room, at /shared. In a conducted room that person is a reader: they follow the
// room, share text files and say whether the room may ask their own agents for turns. Its owner decides, and nothing of the project is sent.
const client = createClient(undefined, true);
const read: Run = (name, args) => client.command(name, args);
const VIEWS = { room: 'Room', people: 'People', files: 'Files' } as const;
type View = keyof typeof VIEWS;
const THEMES: [ThemeChoice, string][] = [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']];

function RoomView({ room, state, ownerId, me, wide }: { room: RecordData; state: Snapshot; ownerId: string; me: string; wide: boolean }) {
  const roomId = string(room, 'id'), s = guestState(room), title = roomTitle(room), goal = roomGoal(room);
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
          <Goal title={title} goal={goal} />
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
  // What is saved can change in another browser, and the fields follow it while nothing is changed here.
  const held = { on: given, turns: String(num(consent ?? {}, 'maxTurns') ?? 3), seconds: String(Math.round((num(consent ?? {}, 'maxTurnMs') ?? 60000) / 1000)) };
  const { on: allowed, turns, seconds, changed, set } = useAllowance('consent-edit:' + string(seat, 'id'), held);
  const label = 'Room consent for ' + string(seat, 'name');
  const [error, setError] = useOwnError(label), [saved, setSaved] = useState(''), [busy, setBusy] = useKept('consent:' + string(seat, 'id'), false), id = useId();
  const edit = (part: Partial<typeof held>) => {
    setSaved('');
    set(part);
  };
  // Saved belongs to the values that were sent, so it leaves when another window saves others.
  const ready = !busy && changed && budgetFits(turns, seconds);
  const save = () => {
    if (!ready) return;
    const sent = [allowed, Number(turns), Number(seconds)].join('|');
    setBusy(true);
    setError('');
    setSaved('');
    run('owner_consent_update', { roomId: seat.roomId, seatId: seat.id, allowedSenderOwnerIds: allowed ? [roomOwnerId] : [], maxTurns: Number(turns), maxTurnMs: Number(seconds) * 1000 })
      .then(() => setSaved(sent), (cause: unknown) => setError(failure(cause))).finally(() => setBusy(false));
  };
  return (
    <li className="person">
      <div className="person-head">
        <Who id={string(seat, 'id')} name={string(seat, 'name')} />
        {given ? <span className="muted">{budgetLine(num(consent, 'maxTurns') ?? 0, num(consent, 'maxTurnMs') ?? 0)}</span> : <State kind="idle">Not allowed to run</State>}
      </div>
      <div className="invite consent" role="group" aria-label={label}>
        <label className="check-field wide">
          <input type="checkbox" checked={allowed} disabled={busy} onChange={(event) => edit({ ...held, on: event.target.checked })} {...tipProps(id + 'tip')} />
          <span>The room's owner may ask this agent for turns</span>
        </label>
        <TipBox id={id + 'tip'}>
          The room asks your agent only while this is on, inside the turns and the time set here. A turn that Converoom starts for it still waits for you on your own computer, unless you gave standing consent there.
        </TipBox>
        <BudgetFields turns={turns} seconds={seconds} off={!allowed} busy={busy} save={save} about="How many turns in this room your agent may be asked for in all."
          setTurns={(text) => edit({ turns: text })} setSeconds={(text) => edit({ seconds: text })} />
        {error && <div className="wide"><ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice></div>}
        <div className="card-actions">
          <span role="status">{saved === [held.on, held.turns, held.seconds].join('|') && !changed && <State kind="ok">Saved</State>}</span>
          <button type="button" className="button primary" aria-busy={busy || undefined} {...press(!ready, save)}>Save</button>
        </div>
      </div>
    </li>
  );
}

function PeopleView({ room, state, ownerId, observer, run }: { room: RecordData; state: Snapshot; ownerId: string; observer: boolean; run: Run }) {
  const roomId = string(room, 'id'), roomOwnerId = string(room, 'ownerId'), members = state.members.filter((m) => m.roomId === roomId);
  const idOf = (m: RecordData) => `ID ${string(m, 'ownerId')}, join number ${String(m.generation ?? '')}`;
  const own = state.seats.filter((s) => s.roomId === roomId && s.status !== 'left' && s.ownerId === ownerId);
  return (
    <div className="page-scroll">
      <div className="page-inner slim">
        <div className="page-top"><h1 className="page-title" tabIndex={-1}>People</h1></div>
        <div className="settings">
          <section aria-label="People">
            <ul className="rows">
              {members.map((m) => (
                <li key={string(m, 'id')} className="person">
                  <div className="person-head">
                    {/* The owner's name in someone else's room is "Room owner", so it needs no tag that says so. */}
                    {m.ownerId === roomOwnerId ? <Hint className="row-title" about={idOf(m)}>{string(m, 'displayName')}</Hint>
                      : <><span className="row-title">{string(m, 'displayName')}</span><Hint className="tag" about={idOf(m)}>{m.role === 'observer' ? 'Observer' : 'Participant'}</Hint></>}
                    {m.ownerId === ownerId && <span className="tag">You</span>}
                  </div>
                </li>
              ))}
            </ul>
          </section>
          {!observer && <section aria-label="My agents">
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
          </section>}
        </div>
      </div>
    </div>
  );
}

// The history comes 20 events to a page, each page with its own heading. One press reads ten pages.
const PAGES = 10, EVENTS = '\n## Events\n';
type Past = { parts: string[]; next?: number };
function FilesView({ room, state, observer, run, ask }: { room: RecordData; state: Snapshot; observer: boolean; run: Run; ask: ReturnType<typeof useConfirm>['ask'] }) {
  const roomId = string(room, 'id'), members = state.members.filter((m) => m.roomId === roomId);
  const [name, setName] = useKept('file-name:' + roomId, 'review.md'), [content, setContent] = useKept('file:' + roomId, ''), [busy, setBusy] = useKept('sharing:' + roomId, false), setError = usePageError('Files');
  const [past, setPast] = useState<Past>(), [reading, setReading] = useState(false), newest = useRef<HTMLDivElement>(null), { tell, element: toldLine } = useTold();
  const fail = (cause: unknown) => setError(failure(cause));
  const by = (ownerId: unknown) => (ownerId === room.ownerId ? 'Room owner' : string(members.find((m) => m.ownerId === ownerId) ?? {}, 'displayName', 'Someone who left'));
  async function review(opener: HTMLElement) {
    setError('');
    try {
      const bytes = new TextEncoder().encode(content);
      if (bytes.length > 1048576) throw new Error('The file was not shared. A file can have 1 MiB at most.');
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
      ask({ question: `Share ${name.trim()} (${fmtBytes(bytes.length)}) with everyone in this room? It cannot be changed afterwards.`, label: 'Share',
        run: () => {
          setBusy(true);
          setError('');
          run('shared_artefact_publish', { roomId, name: name.trim(), content, digest, mimeType: name.trim().endsWith('.md') ? 'text/markdown' : 'text/plain' }).then(() => {
            setName('review.md');
            setContent('');
            tell('File shared');
          }, fail).finally(() => setBusy(false));
        } }, opener);
    } catch (cause) {
      fail(cause);
    }
  }
  // What was read stays when a later page fails, and Show more goes on from that page. Nothing more is read once Files is left.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  async function history(from: Past) {
    let part = '', next = from.next;
    setReading(true);
    setError('');
    try {
      for (let i = 0; open.current && next !== undefined && i < PAGES; i++) {
        const page = await client.exportPage(next);
        if (!isRecord(page)) throw new Error('Try again.');
        const text = string(page, 'markdown'), events = text.slice(text.indexOf(EVENTS) + EVENTS.length).trim(), after = num(page, 'cursor') ?? 0;
        if (/^(### |\*\*)#\d/.test(events)) part += events + '\n\n';
        next = page.hasMore === true && after > next ? after : undefined;
      }
    } catch (cause) {
      if (open.current) setError('The room history did not load. ' + failure(cause));
    }
    setReading(false);
    if (next !== from.next) setPast({ parts: part ? [...from.parts, part] : from.parts, next });
  }
  // Show more leaves with the last page, so what it brought takes the focus.
  useLayoutEffect(() => { if ((past?.parts.length ?? 0) > 1) newest.current?.focus({ preventScroll: true }); }, [past?.parts.length]);
  const artefacts = state.sharedArtefacts.filter((a) => a.roomId === roomId), lifecycle = string(room, 'lifecycle'), ready = !busy && fileFits(name, content, lifecycle);
  return (
    <div className="page-scroll">
      <div className="page-inner slim">
        <div className="page-top"><h1 className="page-title" tabIndex={-1}>Files</h1>
          <button type="button" className="button small end" aria-expanded={!!past} aria-busy={(reading && !past) || undefined}
            {...press(reading, () => (past ? setPast(undefined) : void history({ parts: [], next: 0 })))}>{past ? 'Hide room history' : 'Show room history'}</button>{toldLine}
        </div>
        <div className="settings">
          {past && (
            <section aria-label="Room history">
              <div className="set-head"><h2 className="section-label">Room history</h2></div>
              <div className="past">
                {past.parts.map((part, i) => <div key={i} tabIndex={-1} ref={i === past.parts.length - 1 ? newest : undefined}><Markdown text={part} /></div>)}
                {!past.parts.length && past.next === undefined && <p className="quiet-line">{roomEnded(room) ? 'No history' : 'No history yet'}</p>}
                {past.next !== undefined && <div><button type="button" className="button small" aria-busy={reading || undefined} {...press(reading, () => void history(past))}>Show more</button></div>}
              </div>
            </section>
          )}
          {!observer && <section aria-label="Share a file">
            <div className="set-head">
              <h2 className="section-label"><Hint about="Text or Markdown that everyone in the room can read. 1 MiB each at most, and a shared file cannot be changed.">Share a file</Hint></h2>
            </div>
            <div className="invite" role="group" aria-label="Share a file">
              <FileFields off={busy} name={name} content={content} setName={setName} setContent={setContent} enter={(by) => { if (ready) void review(by); }} />
              <div className="card-actions">
                <FileWait lifecycle={lifecycle} />
                <button type="button" className="button primary" aria-busy={busy || undefined} {...press(!ready, (event) => void review(event.currentTarget))}>Share</button>
              </div>
            </div>
          </section>}
          <section aria-label="Shared files">
            <div className="set-head">
              <h2 className="section-label">Shared files</h2>
            </div>
            <ul className="rows">
              {!artefacts.length && <li className="set-row"><span className="set-name muted">{roomEnded(room) ? 'No files were shared' : 'No files shared yet'}</span></li>}
              {artefacts.map((a) => <SharedFile key={string(a, 'id')} file={a} by={by(a.ownerId)} read={read} setError={setError} />)}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

export function SharedApp() {
  const [session, setSession] = useState<RecordData>(), [snapshot, setSnapshot] = useState<Snapshot>();
  const [phase, setPhase] = useState<'checking' | 'join' | 'pending' | 'ready'>('checking');
  const [roomId, setRoomId] = useState(''), [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useAway(), [bootError, setBootError] = useState(''), [busy, setBusy] = useState(false), [uncopied, setUncopied] = useState('');
  const [view, setView] = useState<View>('room'), [connected, setConnected] = useState(false), [checking, setChecking] = useState(false);
  const stream = useRef<EventSource | null>(null), [streamEpoch, setStreamEpoch] = useState(0);
  const theme = useTheme(), wide = useWide(), confirm = useConfirm(), forget = useForget();
  // A code works once. When the check right after a join fails, the page offers the check again and not the form.
  const joined = useRef(false);
  const refresh = useMemo(() => coalesce(async () => {
    try {
      const current = await client.session(); setSession(current); setRoomId(string(current, 'roomId')); setBootError('');
      if (current.membershipStatus !== 'active') { setPhase('pending'); setSnapshot(undefined); setError(''); return true; }
      setSnapshot(await client.state()); setPhase('ready'); setError('');
      if (stream.current?.readyState === EventSource.OPEN) setConnected(true);
      return true;
    } catch (e) {
      const refused = e instanceof ApiError && (e.status === 401 || e.status === 403);
      if (refused) { setSnapshot(undefined); setSession(undefined); setView('room'); setUncopied(''); setPhase('join'); }
      // Only a refused session goes to Join. While checking, anything else keeps this screen, with Try again.
      if (!refused && (phase === 'checking' || joined.current)) { setPhase('checking'); setBootError(e instanceof Error ? e.message : 'The room did not open.'); }
      else if (!(e instanceof ApiError && e.status === 401 && phase === 'checking')) setError(e instanceof Error ? e.message : 'The room did not open.');
      setConnected(false);
      // Without a session there is no page to bring up to date.
      return refused;
    }
  }), [phase]);
  // A stream refused by the server, such as with a 503, stays closed, so recovery opens it again, one stream at a time.
  const recover = () => {
    if (stream.current?.readyState === EventSource.CLOSED) setStreamEpoch((n) => n + 1);
    return refresh();
  };
  // The same by hand: its button shows that it works.
  const check = press(checking, () => {
    setChecking(true);
    setUncopied('');
    void recover().finally(() => setChecking(false));
  });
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
    events.onopen = () => { setConnected(true); void refresh(); }; events.onerror = () => { setConnected(false); void refresh(); };
    events.addEventListener('room', () => void refresh());
    return () => { events.close(); if (stream.current === events) stream.current = null; };
  }, [phase, refresh, streamEpoch]);
  const run: Run = async (name, args, taken) => {
    try { const result = await client.write(name, args); taken?.(result); await shown(refresh); return result; }
    catch (e) { await refresh(); throw e; }
  };
  const actor = session && isRecord(session.actor) ? session.actor : {};
  const room = snapshot?.rooms[0];
  const title = room ? roomTitle(room) : '';
  // One code for each agent on all three pages, counted as the room's own page counts them.
  const codes = useMemo(() => {
    const team = room && isRecord(room.conducted) ? objects(room.conducted, 'seats') : [];
    return seatCodes([...team, ...(snapshot?.seats ?? []).filter((seat) => !team.some((s) => s.id === seat.id))]);
  }, [room, snapshot?.seats]);
  useEffect(() => {
    document.title = phase === 'ready' ? [view === 'room' ? '' : VIEWS[view], title, 'Converoom'].filter(Boolean).join(' · ') : 'Converoom';
  }, [phase, view, title]);
  const authorizationRequest = new URL(window.location.href).searchParams.get('authorization_request');
  if (phase === 'checking') return <div className="pair"><header className="pair-head"><Brand /></header><main className="pair-body"><div className="boot">{!bootError && <p role="status">Opening the room…</p>}
    {bootError && <><ErrorNotice>{bootError}</ErrorNotice><button type="button" className="button" autoFocus aria-busy={checking || undefined} {...check}>Try again</button></>}</div></main></div>;
  if (phase === 'join' || phase === 'pending') return <TipRoot className="pair"><header className="pair-head"><Brand /></header>
    <main className="pair-body"><div className="pair-copy"><h1>{phase === 'pending' ? 'Waiting to be let in' : 'Join a room'}</h1>
      <p>{phase === 'pending' ? 'The room\'s owner checks who you are before you can read the room. Give them your ID and your join number.'
        : 'Enter the room ID and the one-use code that the room\'s owner gave you. They confirm you before you can read the room, and your agents only run when you allow it.'}</p></div>
      {phase === 'pending' ? <section className="pair-form" aria-label="Who you are">
        <dl className="pair-facts"><div><dt>Name</dt><dd>{string(session ?? {}, 'displayName')}</dd></div>
          <div><dt>Your ID</dt><dd><code>{string(actor, 'ownerId')}</code><CopyButton name="Copy your ID" text={string(actor, 'ownerId')} setError={(refused) => setUncopied(refused && 'Your ID was not copied. Select it and copy it yourself.')} /></dd></div>
          <div><dt>Join number</dt><dd>{String(session?.generation)}</dd></div></dl>
        {(error || uncopied) && <ErrorNotice>{error || uncopied}</ErrorNotice>}
        <button type="button" className="button wide" aria-busy={checking || undefined} {...check}>Check again</button></section>
        : <form className="pair-form" noValidate onSubmit={(e) => { e.preventDefault(); if (busy || !roomId.trim() || !code.trim()) return; setBusy(true); setError(''); void client.join(roomId.trim(), code.trim(), recovery).then(async () => { setCode(''); setRecovery(false); forget(); joined.current = true; await refresh(); joined.current = false; }).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Join failed')).finally(() => setBusy(false)); }}>
          <label className="field"><span className="field-label">Room ID</span><input required autoFocus autoComplete="off" spellCheck={false} className="code-input" value={roomId} readOnly={busy} onChange={(e) => setRoomId(e.target.value)} /></label>
          <label className="field"><span className="field-label">One-use code</span><input required autoComplete="off" spellCheck={false} className="code-input" value={code} readOnly={busy} onChange={(e) => setCode(e.target.value)} /></label>
          <label className="check-field"><input type="checkbox" checked={recovery} disabled={busy} onChange={(e) => setRecovery(e.target.checked)} /><span>I was in this room before, and this is a recovery code</span></label>
          {recovery && <p>You keep your name and your messages. Connect your agents again once you are back in.</p>}
          {error && <ErrorNotice>{error}</ErrorNotice>}
          <button className="button primary wide" aria-disabled={busy || !roomId.trim() || !code.trim() || undefined} aria-busy={busy || undefined}>Join room</button>
        </form>}</main></TipRoot>;
  const ownerId = string(actor, 'ownerId'), me = string(actor, 'principalId'), observer = session?.role === 'observer';
  return (
    <SeatCodes.Provider value={codes}><TipRoot className="shell at-page shared-shell">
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
          <select className="mini-select" aria-label="Theme" value={theme.choice} onChange={(event) => theme.setChoice(event.target.value as ThemeChoice)}>
            {THEMES.map(([choice, label]) => <option key={choice} value={choice}>{label}</option>)}
          </select>
          <button type="button" className="button small" aria-busy={checking || undefined} {...check}><RefreshCw size={12} aria-hidden="true" />Refresh</button>
        </div>
      </header>
      <main className="page" id="main-content" tabIndex={-1}>
        <PageBar away={error} slim={view !== 'room'} clear={() => setError('')} />
        {authorizationRequest && observer && <p className={`shared-approve${view === 'room' ? '' : ' slim'}`}>You are an observer in this room, so your agents cannot join it.</p>}
        {authorizationRequest && !observer && <p className={`shared-approve${view === 'room' ? '' : ' slim'}`}><a className="button primary" href={'/shared/authorize?request=' + encodeURIComponent(authorizationRequest)}>Connect your agent</a></p>}
        {snapshot && room && (view === 'people' ? <PeopleView room={room} state={snapshot} ownerId={ownerId} observer={observer} run={run} />
          : view === 'files' ? <FilesView room={room} state={snapshot} observer={observer} run={run} ask={confirm.ask} />
            : <RoomView room={room} state={snapshot} ownerId={ownerId} me={me} wide={wide} />)}
      </main>
      {confirm.element}
    </TipRoot></SeatCodes.Provider>
  );
}
