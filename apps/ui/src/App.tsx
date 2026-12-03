import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Monitor, Moon, RefreshCw, Search, Sun, Wifi, WifiOff } from 'lucide-react';
import { ApiError, createClient, isRecord, string, type RecordData, type Snapshot } from './api.js';
import {
  archiveRoomAction,
  closeRoomAction,
  createRoomAction,
  joinRoomAction,
  peerWakeAction,
  autoModeAction,
  phaseAction,
  requestTurnAction,
  roundRobinAction,
  saveTemplateAction,
  stopRoundRobinAction,
  templateRoomAction,
} from './actions.js';
import { PHASE_STEPS, type RoomPhase } from '../../../packages/shared/src/contracts.js';
import { ApprovalQueue } from './Approvals.js';
import { CommandIndex, type IndexItem } from './CommandIndex.js';
import { ActionDialog, ErrorNotice, SavedNotice, Status, useNow, type Action } from './components.js';
import { useDrafts } from './Composer.js';
import { ACTIVE_TURN, data, liveRoomId, num, pad, pendingPermissions, roomEnded, roomEvents, shortId, turnTarget, withEarlier } from './model.js';
import { NoRoom, RoomIndex, RoomView } from './RoomView.js';
import { useTheme, type ThemeChoice } from './theme.js';
import { coalesce } from './refresh.js';
import { WorkspaceView } from './WorkspaceView.js';
import { ArtefactsView, ConnectionsView, MembersView } from './Collaboration.js';

const client = createClient();
type View = 'room' | 'work' | 'approvals' | 'members' | 'connections' | 'artefacts';
const VIEWS: Array<[View, string]> = [
  ['room', 'Room'],
  ['work', 'Work'],
  ['approvals', 'Approvals'],
  ['members', 'Members'], ['connections', 'Connections'], ['artefacts', 'Artefacts'],
];
const INDEXED = new Set(['message', 'agenda', 'decision', 'turn.queued', 'permission.requested']);
const read = (name: string, args: RecordData) => client.command(name, args);

// The room and view live in the URL, so a reload, a room panel link such as ?view=approvals (FR-67) and each history entry
// open the same place.
type Place = { room: string; view: View };
function readPlace(): Place {
  const params = new URL(window.location.href).searchParams;
  const asked = params.get('view');
  return { room: params.get('room') ?? '', view: VIEWS.find(([key]) => key === asked)?.[0] ?? 'room' };
}
function placeUrl({ room, view }: Place) {
  const url = new URL(window.location.href);
  if (room) url.searchParams.set('room', room);
  else url.searchParams.delete('room');
  if (view === 'room') url.searchParams.delete('view');
  else url.searchParams.set('view', view);
  return url;
}
// A desktop window has no browser buttons, so each entry records its position and the furthest entry, for the app's own
// Back and Forward. The current entry is rewritten on every visit, so a reload reads an up-to-date furthest entry.
type Step = { at: number; last: number };
const stepOf = (state: unknown): Step | undefined =>
  isRecord(state) && typeof state.at === 'number' && typeof state.last === 'number' ? { at: state.at, last: state.last } : undefined;
const roomRank = (room: RecordData) => (room.lifecycle === 'archived' ? 2 : roomEnded(room) ? 1 : 0);

export function App() {
  const [phase, setPhase] = useState<'checking' | 'pair' | 'ready'>('checking');
  const ready = useRef(false);
  useEffect(() => {
    ready.current = phase === 'ready';
  }, [phase]);
  const [bootError, setBootError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const [humanId, setHumanId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [fetched, setSnapshot] = useState<Snapshot>();
  const [initial] = useState(readPlace);
  const place = useRef(initial);
  const [roomId, setRoomId] = useState(initial.room);
  const [view, setView] = useState<View>(initial.view);
  const [step, setStep] = useState<Step>(() => stepOf(window.history.state) ?? { at: 0, last: 0 });
  const furthest = useRef(step.last);
  const [loadedRoom, setLoadedRoom] = useState<string>();
  const [earlier, setEarlier] = useState<{ roomId: string; events: RecordData[] }>();
  const snapshot = useMemo(() => fetched && withEarlier(fetched, earlier), [fetched, earlier]);
  const selected = useRef(initial.room);
  const [connection, setConnection] = useState<'connecting' | 'live' | 'reconnecting' | 'offline'>('connecting');
  const [error, setError] = useState('');
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState<{ id: number; text: string }>();
  const saves = useRef(0);
  const [action, setAction] = useState<Action>();
  const [indexOpen, setIndexOpen] = useState(false);
  const [focusSeq, setFocusSeq] = useState<number | null>(null);
  // The room list can open over a narrow room without leaving it, so the room, its thread and its drafts are kept.
  const [choosing, setChoosing] = useState(false);
  const [threads, setThreads] = useState<Record<string, string>>({});
  const drafts = useDrafts();
  const [code, setCode] = useState('');
  const [pairing, setPairing] = useState(false);
  const autoPicked = useRef(false);
  const stream = useRef<EventSource | null>(null);
  const reopen = useRef<() => void>(() => {});
  const theme = useTheme();
  const now = useNow(5000);

  const resetSession = useCallback(() => {
    setSnapshot(undefined);
    setAction(undefined);
    setPhase('pair');
  }, []);
  // The state carries one room's records and events, so it is fetched for the room selected when the request starts.
  const refresh = useMemo(() => coalesce(async () => {
    const requested = selected.current;
    try {
      setSnapshot(await client.state(requested || undefined));
      setLoadedRoom(requested);
      setError('');
      // The server answers again, so a closed event stream is opened again and the bar stops saying Offline.
      reopen.current();
      const events = stream.current;
      if (events) setConnection((current) => (events.readyState === EventSource.OPEN ? 'live' : current === 'offline' ? 'reconnecting' : current));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) resetSession();
      setError(cause instanceof Error ? cause.message : 'Cannot reach Converoom. Check that the local server is running.');
      setConnection('offline');
    }
  }), [resetSession]);
  const applyPlace = useCallback((next: Place) => {
    const moved = next.room !== place.current.room, left = place.current.view === 'room' && next.view !== 'room';
    place.current = next;
    setChoosing(false);
    setView(next.view);
    // An open entry belongs to the room view it was opened in, so coming back never pulls focus into the catalogue.
    if (moved || left) setFocusSeq(null);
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
    if (next.room === place.current.room && next.view === place.current.view) {
      setChoosing(false);
      return;
    }
    const here = stepOf(window.history.state) ?? { at: 0, last: 0 };
    const entry = how === 'push' ? { at: here.at + 1, last: here.at + 1 } : { at: here.at, last: furthest.current };
    if (how === 'push') window.history.pushState(entry, '', placeUrl(next));
    else window.history.replaceState(entry, '', placeUrl(next));
    furthest.current = entry.last;
    setStep(entry);
    applyPlace(next);
  }, [applyPlace]);
  useEffect(() => {
    if (!stepOf(window.history.state)) window.history.replaceState({ at: 0, last: 0 }, '', window.location.href);
    const pop = (event: PopStateEvent) => {
      const at = stepOf(event.state)?.at ?? 0;
      const entry = { at, last: Math.max(furthest.current, at) };
      furthest.current = entry.last;
      window.history.replaceState(entry, '', window.location.href);
      setStep(entry);
      applyPlace(readPlace());
    };
    window.addEventListener('popstate', pop);
    return () => window.removeEventListener('popstate', pop);
  }, [applyPlace]);
  const setThread = useCallback((id: string) => setThreads((all) => (all[roomId] === id ? all : { ...all, [roomId]: id })), [roomId]);
  const loadEarlier = async () => {
    const id = roomId, first = num(roomEvents(snapshot!, id)[0] ?? {}, 'seq') ?? 1;
    const events = await client.earlierEvents(id, first);
    setEarlier((current) => ({ roomId: id, events: [...events, ...(current?.roomId === id ? current.events : [])] }));
  };
  const adoptSession = (value: unknown) => {
    const actor = isRecord(value) && isRecord(value.actor) ? value.actor : {};
    setHumanId(string(actor, 'principalId'));
    setOwnerId(string(actor, 'ownerId'));
    setPhase('ready');
  };
  // Only a refused session asks for pairing again. A server that is starting or briefly away keeps this screen, with Retry.
  // The notice and Retry stay on screen while a retry runs, so keyboard focus stays on the button.
  const checkSession = useCallback(() => {
    let active = true;
    setRetrying(true);
    client.session().then(
      (value) => {
        if (active) adoptSession(value);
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
      events.onopen = () => {
        setConnection('live');
        void refresh();
      };
      events.onerror = () => setConnection('reconnecting');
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
    const offline = () => setConnection('offline');
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('offline', offline);
    return () => {
      stopped = true;
      reopen.current = () => {};
      stream.current?.close();
      stream.current = null;
      clearInterval(poll);
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('offline', offline);
    };
  }, [phase, refresh]);
  useEffect(() => {
    if (!snapshot || autoPicked.current) return;
    autoPicked.current = true;
    if (roomId && snapshot.rooms.some((room) => room.id === roomId)) return;
    const live = liveRoomId(snapshot);
    if (live) go({ room: live }, 'replace');
  }, [snapshot, roomId, go]);
  useEffect(() => {
    if (phase !== 'ready') return;
    const key = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setIndexOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [phase]);
  // Opening the room list moves focus into it at the open room, and leaving it returns focus to All rooms.
  const chose = useRef(false);
  useEffect(() => {
    if (choosing)
      (document.querySelector<HTMLElement>('.room-index .room-item.on') ?? document.querySelector<HTMLElement>('.room-index input'))?.focus();
    else if (chose.current) document.querySelector<HTMLElement>('.rooms-back')?.focus();
    chose.current = choosing;
  }, [choosing]);

  const run = async (name: string, args: Record<string, unknown>) => {
    try {
      const result = await client.command(name, { ...args, clientKey: crypto.randomUUID() });
      await refresh();
      setNotice({ id: ++saves.current, text: 'Change saved.' });
      return result;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) resetSession();
      throw cause;
    }
  };
  const lifecycle = (command: 'room_start' | 'room_pause' | 'room_resume', roomId: string, label: string) => () => {
    setFailure('');
    run(command, { roomId }).catch((cause: unknown) =>
      setFailure(`${label} failed: ${cause instanceof Error ? cause.message : 'the room did not change.'}`),
    );
  };
  const openRoom = (id: string) => go({ room: id, view: 'room' });
  const createRoom = () => setAction(createRoomAction(openRoom, snapshot?.discovery ?? null));
  const fromTemplate = (template: RecordData) => setAction(templateRoomAction(template, openRoom, snapshot?.discovery ?? null));
  const joinRoom = () => setAction(joinRoomAction(openRoom));
  const refreshNow = () => {
    reopen.current();
    void refresh();
  };
  async function pair(event: React.FormEvent) {
    event.preventDefault();
    setPairing(true);
    setError('');
    try {
      await client.pair(code.trim());
      setCode('');
      adoptSession(await client.session());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Pairing failed. Generate another code and try again.');
    } finally {
      setPairing(false);
    }
  }

  const room = snapshot?.rooms.find((item) => item.id === roomId);
  const opening = !!room && loadedRoom !== roomId;
  const pending = snapshot ? pendingPermissions(snapshot, now) : [];
  const contextRequests = snapshot ? snapshot.contextRequests.filter((r) => r.status === 'pending' && Number(r.expiresAt) > now) : [];
  const waiting = pending.length + contextRequests.length;
  const running = snapshot ? snapshot.turns.filter((t) => ACTIVE_TURN.includes(string(t, 'status'))).length : 0;
  const roomTitle = room ? string(room, 'title', 'Untitled room') : '';
  // Each window names its room, view and waiting count, so two open windows can be told apart.
  useEffect(() => {
    const label = phase === 'ready' && view !== 'room' ? VIEWS.find(([key]) => key === view)?.[1] : '';
    const parts = phase === 'ready' ? [label, roomTitle, 'Converoom'] : ['Converoom'];
    document.title = (phase === 'ready' && waiting > 0 ? `(${waiting}) ` : '') + parts.filter(Boolean).join(' · ');
  }, [phase, view, roomTitle, waiting]);
  const items = useMemo<IndexItem[]>(() => {
    if (!snapshot) return [];
    const list = VIEWS.map(([key, label]): IndexItem => ({
      id: `go-${key}`,
      group: 'Actions',
      label: `Go to ${label}`,
      ...(key === 'approvals' ? { hint: `${waiting} waiting` } : {}),
      run: () => go({ view: key }),
    }));
    list.push(
      { id: 'create-room', group: 'Actions', label: 'Create room…', run: createRoom },
      { id: 'join-room', group: 'Actions', label: 'Join room…', run: joinRoom },
    );
    // Open rooms come first, newest first, as in the room list.
    const rooms = [...snapshot.rooms].sort((a, b) => roomRank(a) - roomRank(b) || (num(b, 'createdAt') ?? 0) - (num(a, 'createdAt') ?? 0));
    for (const r of rooms)
      list.push({
        id: `room-${string(r, 'id')}`,
        group: 'Rooms',
        label: string(r, 'title', 'Untitled room'),
        hint: `${shortId(string(r, 'id'))} · ${string(r, 'lifecycle')}`,
        keywords: `${string(r, 'objective')} ${string(r, 'id')}`,
        run: () => go({ room: string(r, 'id'), view: 'room' }),
      });
    for (const t of snapshot.templates)
      list.push({ id: `template-${string(t, 'id')}`, group: 'Actions', label: `Create room from ${string(t, 'name')}…`,
        keywords: string(t, 'description'), run: () => fromTemplate(t) });
    for (const [choice, label] of [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']] as const)
      list.push({ id: `theme-${choice}`, group: 'Actions', label: `Theme: ${label}`, run: () => theme.setChoice(choice) });
    if (room) {
      const id = string(room, 'id');
      const current = string(room, 'lifecycle'), phase = string(room, 'phase', 'deliberation') as RoomPhase, hint = string(room, 'title');
      if (current === 'draft')
        list.push({ id: 'start', group: 'Actions', label: 'Start room', hint, run: lifecycle('room_start', id, 'Start room') });
      if (current === 'active')
        list.push({ id: 'pause', group: 'Actions', label: 'Pause room', hint, run: lifecycle('room_pause', id, 'Pause room') });
      if (current === 'pausing' || current === 'paused')
        list.push({ id: 'resume', group: 'Actions', label: 'Resume room', hint, run: lifecycle('room_resume', id, 'Resume room') });
      if (!roomEnded(room) && current !== 'draft' && Object.keys(PHASE_STEPS[phase] ?? {}).length)
        list.push({ id: 'phase', group: 'Actions', label: 'Change phase…', hint, run: () => setAction(phaseAction(id, phase)) });
      if (!roomEnded(room))
        list.push({ id: 'close', group: 'Actions', label: 'Close room…', hint, run: () => setAction(closeRoomAction(id)) });
      if (current === 'completed')
        list.push({ id: 'archive', group: 'Actions', label: 'Archive room…', hint, run: () => setAction(archiveRoomAction(id)) });
      if (!roomEnded(room)) {
        const seats = snapshot.seats.filter((s) => s.roomId === id);
        const peerWake = isRecord(room.policy) && room.policy.peerWake === true;
        if (snapshot.roundRobins.some((p) => p.roomId === id && ['proposed', 'running'].includes(string(p, 'status'))))
          list.push({ id: 'round-robin-stop', group: 'Actions', label: 'Stop round robin…', hint, run: () => setAction(stopRoundRobinAction(id)) });
        else if (seats.some((s) => s.role !== 'observer'))
          list.push({ id: 'round-robin', group: 'Actions', label: 'Start round robin…', hint,
            run: () => setAction(roundRobinAction(id, seats, isRecord(room.policy) ? num(room.policy, 'maxRounds') ?? 20 : 20, room.template)) });
        list.push({ id: 'peer-wake', group: 'Actions', label: peerWake ? 'Stop agent wakes…' : 'Allow agent wakes…', hint,
          run: () => setAction(peerWakeAction(id, peerWake)) });
        if (typeof room.remoteConnectionId !== 'string') {
          const autoMode = isRecord(room.policy) && room.policy.autoMode === true;
          list.push({ id: 'auto-mode', group: 'Actions', label: autoMode ? 'Turn off Auto mode…' : 'Turn on Auto mode…', hint,
            run: () => setAction(autoModeAction(id, autoMode)) });
        }
      }
      list.push({ id: 'save-template', group: 'Actions', label: 'Save as template…', hint, run: () => setAction(saveTemplateAction(id)) });
      for (const seat of snapshot.seats.filter((s) => s.roomId === id && s.mode === 'managed' && s.consent === true && turnTarget(s)))
        list.push({
          id: `turn-${string(seat, 'id')}`,
          group: 'Actions',
          label: `Request turn · ${string(seat, 'name')}…`,
          run: () => setAction(requestTurnAction(id, seat.id)),
        });
      for (const event of roomEvents(snapshot, id).filter((e) => INDEXED.has(string(e, 'type')))) {
        const seq = num(event, 'seq') ?? 0;
        const d = data(event);
        const text = string(d, 'text', string(d, 'agenda', string(d, 'decision', string(d, 'prompt', string(d, 'summary')))));
        list.push({
          id: `entry-${seq}`,
          group: 'Entries',
          label: `${pad(seq)} · ${text.slice(0, 72) || string(event, 'type')}`,
          keywords: `${seq} ${string(event, 'type')}`,
          run: () => {
            go({ view: 'room' });
            setFocusSeq(seq);
          },
        });
      }
    }
    return list;
  }, [snapshot, room, waiting, go]);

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
                disabled={pairing}
              />
            </label>
            {error && <ErrorNotice>{error}</ErrorNotice>}
            <button className="button primary wide" disabled={pairing || !code.trim()} aria-busy={pairing || undefined}>
              {pairing ? 'Pairing…' : 'Connect to Converoom'}
            </button>
            <p className="rail-note">The code goes straight to this local server and is never stored in the browser.</p>
          </form>
        </main>
      </div>
    );

  return (
    <div className={`app app-${view}`}>
      {/* Focusing directly keeps the skip link out of the history, which the app's Back and Forward walk. */}
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main-content')?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="topbar topbar-full">
        <Brand />
        <nav className="nav" aria-label="Application">
          <div className="history-nav">
            {/* aria-disabled, not disabled: a button that reaches the end while focused keeps the keyboard focus. */}
            <button type="button" className="icon-button" aria-label="Back" aria-disabled={step.at <= 0}
              onClick={() => { if (step.at > 0) window.history.back(); }}>
              <ArrowLeft size={16} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button" aria-label="Forward" aria-disabled={step.at >= step.last}
              onClick={() => { if (step.at < step.last) window.history.forward(); }}>
              <ArrowRight size={16} aria-hidden="true" />
            </button>
          </div>
          {VIEWS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={view === key ? 'active' : ''}
              aria-current={view === key ? 'page' : undefined}
              onClick={() => go({ view: key })}
            >
              {label}
              {key === 'approvals' && waiting > 0 && (
                <span className="count" aria-label={`, ${waiting} pending`}>
                  {waiting}
                </span>
              )}
            </button>
          ))}
        </nav>
        <div className="topbar-end">
          {running > 0 && view !== 'room' && (
            <span className="topbar-live">
              <Status kind="live">{running} running</Status>
            </span>
          )}
          <span
            className={`connection connection-${connection}`}
            title={connection === 'live' ? 'Receiving local server events' : 'Reconnecting automatically; snapshots refresh every 12 seconds'}
          >
            {connection === 'live' ? <Wifi size={14} aria-hidden="true" /> : <WifiOff size={14} aria-hidden="true" />}
            <span className="connection-text">
              {connection === 'live' ? 'Connected' : connection === 'reconnecting' ? 'Reconnecting' : connection === 'offline' ? 'Offline' : 'Connecting'}
            </span>
          </span>
          <button
            type="button"
            className="index-button"
            aria-label="Open index"
            aria-keyshortcuts="Control+K Meta+K"
            onClick={() => setIndexOpen(true)}
          >
            <Search size={14} aria-hidden="true" />
            <span className="index-label">Index</span>
            <kbd>Ctrl K</kbd>
          </button>
          <ThemeSwitch choice={theme.choice} setChoice={theme.setChoice} />
          <button type="button" className="icon-button" aria-label="Refresh state" onClick={refreshNow}>
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>
        <SavedNotice notice={notice} />
      </header>
      {error && (
        <div className="global-error">
          <ErrorNotice dismiss={() => setError('')}>
            {error} Content may be out of date until the server answers.
          </ErrorNotice>
        </div>
      )}
      {failure && (
        <div className="global-error">
          <ErrorNotice dismiss={() => setFailure('')}>{failure}</ErrorNotice>
        </div>
      )}
      <main id="main-content" tabIndex={-1} className={`main main-${view}`}>
        {!snapshot ? (
          <div className="boot" role="status">
            <p>Reading the local workspace…</p>
          </div>
        ) : view === 'room' ? (
          <div className={`room-layout${room ? ' has-room' : ''}${room && choosing ? ' choosing' : ''}`}>
            <RoomIndex state={snapshot} roomId={roomId} setRoomId={(id) => go({ room: id })} createRoom={createRoom} joinRoom={joinRoom}
              onClose={choosing ? () => setChoosing(false) : undefined} />
            {opening ? (
              <div className="boot" role="status">
                <p>Opening room…</p>
              </div>
            ) : room ? (
              <RoomView
                key={roomId}
                room={room}
                state={snapshot}
                humanId={humanId}
                run={run}
                openAction={setAction}
                focusSeq={focusSeq}
                setFocusSeq={setFocusSeq}
                onAllRooms={() => setChoosing(true)}
                loadEarlier={loadEarlier}
                read={read}
                drafts={drafts}
                thread={threads[roomId] ?? ''}
                setThread={setThread}
                onApprovals={() => go({ view: 'approvals' })}
              />
            ) : (
              <NoRoom hasRooms={snapshot.rooms.length > 0} createRoom={createRoom} />
            )}
          </div>
        ) : opening && view !== 'connections' && view !== 'approvals' ? (
          <div className="boot" role="status">
            <p>Opening room…</p>
          </div>
        ) : view === 'members' ? <MembersView key={roomId} room={room} state={snapshot} ownerId={ownerId} run={run} openAction={setAction}
            onPickRoom={(id) => go({ room: id })} />
          : view === 'connections' ? <ConnectionsView state={snapshot} run={run} openAction={setAction} />
          : view === 'artefacts' ? <ArtefactsView key={roomId} room={room} state={snapshot} read={read} openAction={setAction}
            onPickRoom={(id) => go({ room: id })} />
          : view === 'work' ? (
          <WorkspaceView
            state={snapshot}
            room={room}
            run={run}
            read={read}
            openAction={setAction}
            onPickRoom={(id) => go({ room: id })}
            onTemplate={fromTemplate}
          />
        ) : (
          <ApprovalQueue permissions={pending} rooms={snapshot.rooms} openAction={setAction} contextRequests={contextRequests}
            seats={snapshot.seats} read={read} openRoom={openRoom} />
        )}
      </main>
      <CommandIndex open={indexOpen} onClose={() => setIndexOpen(false)} items={items} />
      {action && (
        <ActionDialog
          key={`${action.command}-${string(action.args ?? {}, 'requestId')}`}
          action={action}
          close={() => setAction(undefined)}
          run={run}
        />
      )}
    </div>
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

const THEMES: Array<[ThemeChoice, string, React.ReactNode]> = [
  ['dark', 'Dark', <Moon key="d" size={14} aria-hidden="true" />],
  ['light', 'Light', <Sun key="l" size={14} aria-hidden="true" />],
  ['system', 'System', <Monitor key="s" size={14} aria-hidden="true" />],
];

export function ThemeSwitch({ choice, setChoice }: { choice: ThemeChoice; setChoice: (c: ThemeChoice) => void }) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const index = THEMES.findIndex(([value]) => value === choice);
  function key(event: React.KeyboardEvent) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
    const next = (index + step + THEMES.length) % THEMES.length;
    setChoice(THEMES[next][0]);
    refs.current[next]?.focus();
  }
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Theme" onKeyDown={key}>
      {THEMES.map(([value, label, icon], i) => (
        <button
          key={value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={choice === value}
          aria-label={`${label} theme`}
          tabIndex={choice === value ? 0 : -1}
          className={choice === value ? 'on' : ''}
          onClick={() => setChoice(value)}
        >
          {icon}
        </button>
      ))}
    </div>
  );
}
