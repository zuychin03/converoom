import { useEffect, useMemo, useRef, useState } from 'react';
import { Wifi, WifiOff } from 'lucide-react';
import { ApiError, createClient, isRecord, string, type RecordData, type Snapshot } from './api.js';
import { Brand, ThemeSwitch } from './App.js';
import { ArtefactsView, MembersView } from './Collaboration.js';
import { ActionDialog, ErrorNotice, SavedNotice, type Action } from './components.js';
import { useDrafts } from './Composer.js';
import { RoomView } from './RoomView.js';
import { useTheme } from './theme.js';
import { coalesce } from './refresh.js';

const client = createClient(undefined, true);
const read = (name: string, args: RecordData) => client.command(name, args);
const VIEWS = { room: 'Room', members: 'Members', artefacts: 'Artefacts' } as const;
export function SharedApp() {
  const [session, setSession] = useState<RecordData>(), [snapshot, setSnapshot] = useState<Snapshot>();
  const [phase, setPhase] = useState<'checking' | 'join' | 'pending' | 'ready'>('checking');
  const [roomId, setRoomId] = useState(''), [code, setCode] = useState('');
  const [recovery, setRecovery] = useState(false);
  const [error, setError] = useState(''), [bootError, setBootError] = useState(''), [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ id: number; text: string }>(), saves = useRef(0);
  const [view, setView] = useState<keyof typeof VIEWS>('room'), [action, setAction] = useState<Action>();
  const [focusSeq, setFocusSeq] = useState<number | null>(null), [connected, setConnected] = useState(false);
  const stream = useRef<EventSource | null>(null), [streamEpoch, setStreamEpoch] = useState(0);
  const drafts = useDrafts();
  const theme = useTheme();
  const refresh = useMemo(() => coalesce(async () => {
    try {
      const current = await client.session(); setSession(current); setRoomId(string(current, 'roomId')); setBootError('');
      if (current.membershipStatus !== 'active') { setPhase('pending'); setSnapshot(undefined); return; }
      setSnapshot(await client.state()); setPhase('ready'); setError('');
      if (stream.current?.readyState === EventSource.OPEN) setConnected(true);
    } catch (e) {
      const refused = e instanceof ApiError && (e.status === 401 || e.status === 403);
      if (refused) { setSnapshot(undefined); setSession(undefined); setAction(undefined); setView('room'); setPhase('join'); }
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
  async function run(name: string, args: RecordData) {
    try { const result = await client.command(name, { ...args, clientKey: crypto.randomUUID() }); await refresh(); setNotice({ id: ++saves.current, text: 'Change saved.' }); return result; }
    catch (e) { await refresh(); throw e; }
  }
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
        : <form className="pair-form" onSubmit={(e) => { e.preventDefault(); setBusy(true); setError(''); void client.join(roomId.trim(), code.trim(), recovery).then(async () => { setCode(''); await refresh(); }).catch((e: unknown) => setError(e instanceof Error ? e.message : 'Join failed')).finally(() => setBusy(false)); }}>
          <label className="field"><span className="field-label">Shared room ID</span><input required value={roomId} onChange={(e) => setRoomId(e.target.value)} /></label>
          <label className="field"><span className="field-label">Invitation code</span><input required autoComplete="off" spellCheck={false} value={code} onChange={(e) => setCode(e.target.value)} /></label>
          <label className="check-field"><input type="checkbox" checked={recovery} onChange={(e) => setRecovery(e.target.checked)} /><span>Recover my existing identity</span></label>
          <p>Returning after session expiry? Ask the room owner for a recovery code. Your identity and history stay intact; reconnect agents and approve fresh consent after confirmation.</p>
          <button className="button primary" disabled={busy}>Redeem invitation</button>
        </form>}{error && <ErrorNotice>{error}</ErrorNotice>}</main></div>;
  return <div className={'app app-' + view}><a className="skip-link" href="#main-content" onClick={(e) => { e.preventDefault(); document.getElementById('main-content')?.focus(); }}>Skip to content</a><header className="topbar"><Brand />
    <nav className="nav" aria-label="Shared room">{(['room', 'members', 'artefacts'] as const).map((v) => <button key={v} type="button" className={view === v ? 'active' : ''} aria-current={view === v ? 'page' : undefined} onClick={() => setView(v)}>{VIEWS[v]}</button>)}</nav>
    <div className="topbar-end"><span className={'connection connection-' + (connected ? 'live' : 'reconnecting')}>{connected ? <Wifi size={14} aria-hidden="true" /> : <WifiOff size={14} aria-hidden="true" />}<span className="connection-text">{connected ? 'Connected' : 'Reconnecting'}</span></span>
      <ThemeSwitch choice={theme.choice} setChoice={theme.setChoice} /><button className="button small" onClick={recover}>Refresh</button></div>
    <SavedNotice notice={notice} /></header>
    {error && <div className="global-error"><ErrorNotice>{error}</ErrorNotice></div>}
    {authorizationRequest && <p className="panel"><a className="button" href={'/shared/authorize?request=' + encodeURIComponent(authorizationRequest)}>Review bridge access</a></p>}
    <main id="main-content" tabIndex={-1} className={'main main-' + view}>{snapshot && room && (view === 'members'
      ? <MembersView state={snapshot} room={room} ownerId={string(actor, 'ownerId')} run={run} openAction={setAction} shared />
      : view === 'artefacts' ? <ArtefactsView state={snapshot} room={room} read={read} openAction={setAction} exportPage={() => client.exportPage()} />
      : <div className="room-layout shared-room-layout"><RoomView room={room} state={snapshot} humanId={string(actor, 'principalId')} run={run} openAction={setAction} focusSeq={focusSeq} setFocusSeq={setFocusSeq} onAllRooms={() => setView('members')} shared drafts={drafts} /></div>)}</main>
    {action && <ActionDialog key={action.command} action={action} close={() => setAction(undefined)} run={run} />}
  </div>;
}
