import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, createClient, isRecord, string, type RecordData, type Snapshot } from './api.js';
import { ErrorNotice, useNow } from './components.js';
import { num, roomEvents, withEarlier } from './model.js';
import { connectionViews, connectionsNeed, needsCount } from './conduct.js';
import { NEW_TITLES, NEW_VIEWS, Shell, type NewView } from './Shell.js';
import { useTheme } from './theme.js';
import { coalesce } from './refresh.js';

const client = createClient();
const read = (name: string, args: RecordData) => client.command(name, args);
const readRoom = (roomId: string) => client.state(roomId);

// The room and view live in the URL, so a reload, a link from a room panel (FR-67) and each history entry open the same place.
// A view this interface does not have, such as the old ?view=approvals, opens the room: its requests are on its own page.
type Place = { room: string; view: NewView };
function readPlace(): Place {
  const params = new URL(window.location.href).searchParams, asked = params.get('view');
  return { room: params.get('room') ?? '', view: NEW_VIEWS.find((key) => key === asked) ?? 'room' };
}
function placeUrl({ room, view }: Place) {
  const url = new URL(window.location.href);
  if (room) url.searchParams.set('room', room);
  else url.searchParams.delete('room');
  if (view === 'room') url.searchParams.delete('view');
  else url.searchParams.set('view', view);
  return url;
}

export function App() {
  const [phase, setPhase] = useState<'checking' | 'pair' | 'ready'>('checking');
  const ready = useRef(false);
  useEffect(() => {
    ready.current = phase === 'ready';
  }, [phase]);
  const [bootError, setBootError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [fetched, setSnapshot] = useState<Snapshot>();
  const [initial] = useState(readPlace);
  const place = useRef(initial);
  const [roomId, setRoomId] = useState(initial.room);
  const [view, setView] = useState<NewView>(initial.view);
  const [loadedRoom, setLoadedRoom] = useState<string>();
  const [earlier, setEarlier] = useState<{ roomId: string; events: RecordData[] }>();
  const snapshot = useMemo(() => fetched && withEarlier(fetched, earlier), [fetched, earlier]);
  const selected = useRef(initial.room);
  const [error, setError] = useState('');
  const [code, setCode] = useState('');
  const [pairing, setPairing] = useState(false);
  const stream = useRef<EventSource | null>(null);
  const reopen = useRef<() => void>(() => {});
  const theme = useTheme();
  const now = useNow(5000);

  const resetSession = useCallback(() => {
    setSnapshot(undefined);
    setPhase('pair');
  }, []);
  // The state carries one room's records and events, so it is fetched for the room selected when the request starts.
  const refresh = useMemo(() => coalesce(async () => {
    const requested = selected.current;
    try {
      setSnapshot(await client.state(requested || undefined));
      setLoadedRoom(requested);
      setError('');
      // The server answers again, so a closed event stream is opened again.
      reopen.current();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) resetSession();
      setError(cause instanceof Error ? cause.message : 'Cannot reach Converoom. Check that the local server is running.');
    }
  }), [resetSession]);
  const applyPlace = useCallback((next: Place) => {
    const moved = next.room !== place.current.room;
    place.current = next;
    setView(next.view);
    if (!moved) return;
    selected.current = next.room;
    setRoomId(next.room);
    setEarlier(undefined);
    // Before pairing there is no session to read state with; the room is read once the browser is paired.
    if (ready.current) void refresh();
  }, [refresh]);
  // A deliberate move adds one history entry; choosing the room to open at start replaces the current one.
  const go = useCallback((to: Partial<Place>, how: 'push' | 'replace' = 'push') => {
    const next = { ...place.current, ...to };
    if (next.room === place.current.room && next.view === place.current.view) return;
    if (how === 'push') window.history.pushState(null, '', placeUrl(next));
    else window.history.replaceState(null, '', placeUrl(next));
    applyPlace(next);
  }, [applyPlace]);
  useEffect(() => {
    const pop = () => applyPlace(readPlace());
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [applyPlace]);
  const loadEarlier = async () => {
    const id = roomId, first = num(roomEvents(snapshot!, id)[0] ?? {}, 'seq') ?? 1;
    const events = await client.earlierEvents(id, first);
    setEarlier((current) => ({ roomId: id, events: [...events, ...(current?.roomId === id ? current.events : [])] }));
  };
  // Only a refused session asks for pairing again. A server that is starting or briefly away keeps this screen, with Retry.
  // The notice and Retry stay on screen while a retry runs, so keyboard focus stays on the button.
  const checkSession = useCallback(() => {
    let active = true;
    setRetrying(true);
    client.session().then(
      () => {
        if (active) setPhase('ready');
      },
      (cause: unknown) => {
        if (!active) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
          setPhase('pair');
          if (cause.status !== 401) setError(cause.message);
        } else setBootError(cause instanceof Error ? cause.message : 'Cannot reach the local server.');
      },
    ).finally(() => {
      if (active) setRetrying(false);
    });
    return () => {
      active = false;
    };
  }, []);
  useEffect(() => checkSession(), [checkSession]);
  useEffect(() => {
    if (phase !== 'checking' || !bootError) return;
    const retry = () => void checkSession();
    window.addEventListener('focus', retry);
    window.addEventListener('online', retry);
    return () => {
      window.removeEventListener('focus', retry);
      window.removeEventListener('online', retry);
    };
  }, [phase, bootError, checkSession]);
  useEffect(() => {
    if (phase !== 'ready') return;
    let stopped = false;
    // An event stream refused by the server, such as a 503, stays closed, so it is opened again on recovery; one stream at a time.
    const open = () => {
      const current = stream.current;
      if (stopped || (current && current.readyState !== EventSource.CLOSED)) return;
      current?.close();
      const events = new EventSource('/api/events');
      stream.current = events;
      events.onopen = () => void refresh();
      events.addEventListener('room', () => void refresh());
      events.addEventListener('resync', () => {
        events.close();
        void refresh();
        open();
      });
    };
    reopen.current = open;
    open();
    void refresh();
    const poll = setInterval(() => void refresh(), 12000);
    const wake = () => {
      open();
      void refresh();
    };
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    return () => {
      stopped = true;
      reopen.current = () => {};
      stream.current?.close();
      stream.current = null;
      clearInterval(poll);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
    };
  }, [phase, refresh]);

  const run = async (name: string, args: Record<string, unknown>) => {
    try {
      const result = await client.command(name, { ...args, clientKey: crypto.randomUUID() });
      await refresh();
      return result;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) resetSession();
      throw cause;
    }
  };
  async function pair(event: React.FormEvent) {
    event.preventDefault();
    if (pairing) return;
    setPairing(true);
    setError('');
    try {
      await client.pair(code.trim());
      setCode('');
      await client.session();
      setPhase('ready');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Pairing failed. Generate another code and try again.');
    } finally {
      setPairing(false);
    }
  }

  const room = snapshot?.rooms.find((item) => item.id === roomId);
  const opening = !!room && loadedRoom !== roomId;
  // The rooms that need the owner, and the requests that wait under a connection: what the list and the back arrow show.
  const waiting = snapshot ? needsCount(snapshot, now) + connectionsNeed(connectionViews(snapshot, now)) : 0;
  // A room another person shared is named by its connection, which carries what their Converoom says of it.
  const sharedRoom = room ? undefined : snapshot?.remoteConnections.find((c) => c.id === roomId && isRecord(c.room))?.room;
  const roomTitle = room ? string(room, 'title', 'Untitled room') : isRecord(sharedRoom) ? string(sharedRoom, 'title') || 'Untitled room' : '';
  // Each window names its place and waiting count, so two open windows can be told apart.
  useEffect(() => {
    const label = phase === 'ready' ? NEW_TITLES[view] : '';
    const parts = phase === 'ready' ? [label, label ? '' : roomTitle, 'Converoom'] : ['Converoom'];
    document.title = (phase === 'ready' && waiting > 0 ? `(${waiting}) ` : '') + parts.filter(Boolean).join(' · ');
  }, [phase, view, roomTitle, waiting]);

  if (phase === 'checking')
    return (
      <div className="boot">
        <Brand />
        <p role="status">Checking this browser’s local session…</p>
        {bootError && (
          <>
            <ErrorNotice>{bootError}</ErrorNotice>
            <button type="button" className="button" aria-busy={retrying || undefined} onClick={() => { if (!retrying) void checkSession(); }}>
              Retry
            </button>
          </>
        )}
      </div>
    );
  if (phase === 'pair')
    return (
      <div className="pair">
        <header className="pair-head">
          <Brand />
          <span>Local agent collaboration</span>
        </header>
        <main className="pair-body">
          <div className="pair-copy">
            <h1>Your agents. One numbered room.</h1>
            <p>
              Connect this browser to the Converoom server running on this computer. Rooms, approvals
              and evidence stay local.
            </p>
            <ol className="pair-steps">
              <li>
                <span>Start the server in a terminal</span>
                <code>converoom start</code>
              </li>
              <li>
                <span>Generate a one-use browser code</span>
                <code>converoom pair</code>
              </li>
              <li>
                <span>Type that code here</span>
              </li>
            </ol>
            <p className="rail-note">
              Need the CLI? Install the local package described in the README, then run{' '}
              <code>converoom doctor</code> to check the setup.
            </p>
          </div>
          <form className="pair-form" onSubmit={(event) => void pair(event)}>
            <h2>Pair this browser</h2>
            <p>The code is single use and expires after five minutes.</p>
            <label className="field">
              <span className="field-label">Pairing code</span>
              <input
                autoFocus
                autoComplete="off"
                spellCheck={false}
                className="num"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                required
                readOnly={pairing}
              />
            </label>
            {error && <ErrorNotice>{error}</ErrorNotice>}
            <button className="button primary wide" disabled={!pairing && !code.trim()} aria-disabled={pairing || undefined} aria-busy={pairing || undefined}>
              {pairing ? 'Pairing…' : 'Connect to Converoom'}
            </button>
            <p className="rail-note">The code goes straight to this local server and is never stored in the browser.</p>
          </form>
        </main>
      </div>
    );

  return (
    <Shell state={snapshot} roomId={roomId} view={view} opening={opening} go={go} run={run} read={read} readRoom={readRoom} loadEarlier={loadEarlier} theme={theme}
      error={error} clearError={() => setError('')} />
  );
}

export function Brand() {
  return (
    <div className="brand">
      <span className="mark" aria-hidden="true">
        <i />
      </span>
      <span className="wordmark">Converoom</span>
    </div>
  );
}
