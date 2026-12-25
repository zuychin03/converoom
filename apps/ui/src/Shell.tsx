import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Diamond, Plus, Settings as SettingsIcon } from 'lucide-react';
import { string, type RecordData, type Snapshot } from './api.js';
import { ErrorNotice, State, useNow, useTold, useWide, type Run } from './components.js';
import {
  backLabel, conductedRooms, connectionViews, connectionsNeed, emptyDraft, listState, needingRooms, needsCount, needsLine, requestsLabel, roomState, roomTeam, sharedRoomOf, sharedRooms,
  type Draft, type TeamSeat,
} from './conduct.js';
import { GuestRoomPage } from './Guest.js';
import { roomEnded, shortId } from './model.js';
import { NewRoom } from './NewRoom.js';
import { RoomPage } from './RoomPage.js';
import { Settings } from './Settings.js';
import { useTips } from './Tip.js';
import type { ThemeChoice } from './theme.js';

// V2: the new interface. Rooms on the left, one page on the right; a narrow window shows the list or the page, never both.
export type NewView = 'room' | 'new' | 'settings';
export const NEW_VIEWS: readonly NewView[] = ['room', 'new', 'settings'];
export const NEW_TITLES: Record<NewView, string> = { room: '', new: 'New room', settings: 'Settings' };

export function Shell({ state, roomId, view, opening, go, run, read, readRoom, loadEarlier, theme, error, clearError }: {
  state?: Snapshot;
  roomId: string;
  view: NewView;
  opening: boolean;
  go: (to: { room?: string; view?: NewView }, how?: 'push' | 'replace') => void;
  run: Run;
  read: Run;
  readRoom: (roomId: string) => Promise<Snapshot>;
  loadEarlier: () => Promise<void>;
  theme: { choice: ThemeChoice; setChoice: (choice: ThemeChoice) => void };
  error: string;
  clearError: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useTips(root);
  const now = useNow(5000), wide = useWide();
  // What the owner entered in the new-room form, kept through every way out until Start room or Cancel.
  const [draft, setDraft] = useState<Draft>();
  // Settings opened from the form offers the way back, and the focus returns to the control that opened it.
  const [origin, setOrigin] = useState<{ view: NewView; focus: string }>();
  const [closedOpen, setClosedOpen] = useState(false);
  const [last, setLast] = useState<{ roomId: string; team: TeamSeat[]; lead: number }>();
  // A move names where the focus goes; it lands once that element is on the page.
  const focusNext = useRef('');
  useEffect(() => {
    const target = focusNext.current && root.current?.querySelector<HTMLElement>(focusNext.current);
    if (!target) return;
    target.focus();
    focusNext.current = '';
  });
  const rooms = state ? conductedRooms(state) : [], open = rooms.filter((r) => !roomEnded(r)), closed = rooms.filter(roomEnded);
  // P5: rooms other people shared with this owner are a second group. Each is named by its connection, and nothing in it waits for him.
  const shared = state ? sharedRooms(state) : [], guest = state ? sharedRoomOf(state, roomId) : undefined;
  const first = rooms.length === 0 && shared.length === 0, room = rooms.find((r) => r.id === roomId), newest = rooms[0], pick = string(open[0] ?? {}, 'id');
  const loaded = !!state;
  // An address that names an old or unknown room shows the rooms list. A wide window always has a page, so it opens the newest open room.
  useEffect(() => {
    if (!loaded || view !== 'room') return;
    if (roomId && !room && !guest) go({ room: '' }, 'replace');
    else if (!roomId && wide && pick) go({ room: pick }, 'replace');
  }, [loaded, view, roomId, room, guest, wide, pick, go]);
  // The newest room's team is the "Last used team". Its seats come with that room's own state.
  const newestId = string(newest ?? {}, 'id'), known = last?.roomId === newestId;
  useEffect(() => {
    if (!state || !newest || known) return;
    let live = true;
    const keep = (from: Snapshot) => { if (live) setLast({ roomId: newestId, ...roomTeam(from, newest) }); };
    if (state.seats.some((s) => s.roomId === newestId)) keep(state);
    else readRoom(newestId).then(keep, () => {});
    return () => { live = false; };
  }, [state, newest, newestId, known, readRoom]);

  const formShown = view === 'new' || (view === 'room' && !room && !guest && (first || (wide && !pick)));
  const atList = view === 'room' && !room && !guest && !first;
  const openRoom = (id: string) => {
    setOrigin(undefined);
    focusNext.current = '.rp-title';
    go({ room: id, view: 'room' });
  };
  const toList = () => {
    setOrigin(undefined);
    focusNext.current = view === 'room' && roomId ? `.rail-row[data-room="${roomId}"]` : '.rail-new .button';
    go({ room: '', view: 'room' });
  };
  const toNew = () => {
    setOrigin(undefined);
    focusNext.current = '.page-title';
    go({ view: 'new' });
  };
  const toSettings = (returnTo: string) => {
    setOrigin(formShown ? { view, focus: returnTo } : undefined);
    focusNext.current = '.page-title';
    go({ view: 'settings' });
  };
  const toForm = () => {
    focusNext.current = origin?.focus ?? '.page-title';
    go({ view: origin?.view ?? 'room' });
    setOrigin(undefined);
  };
  const back = (inRoom: boolean) => {
    if (first) return undefined;
    const count = state ? needsCount(state, now, inRoom ? roomId : '') : 0;
    // The back arrow of a narrow window also says when another room needs the owner, because the list is out of sight there.
    return (
      <button type="button" className="icon-button rp-back" aria-label={backLabel(count, inRoom)} onClick={toList}>
        <ArrowLeft size={16} aria-hidden="true" />
        {count > 0 && <span className="back-need" aria-hidden="true"><Diamond size={9} fill="currentColor" strokeWidth={0} />{count}</span>}
      </button>
    );
  };
  const suggested = emptyDraft(state?.discovery ?? null);
  // A turn asked of one of the owner's agents in someone else's room waits in Settings, so its button says so.
  const asks = state ? connectionsNeed(connectionViews(state, now)) : 0, asksLine = asks ? `Settings. ${requestsLabel(asks)} ${asks === 1 ? 'needs' : 'need'} you` : '';
  // What starts to wait in another room or in Settings is said once. The open room says its own state.
  const { tell, element: toldLine } = useTold(), heard = useRef<{ rooms: string[]; asks: number }>(undefined);
  useEffect(() => {
    if (!state) return;
    const before = heard.current, waits = needingRooms(state, now), here = view === 'room' && room ? roomId : '';
    heard.current = { rooms: waits, asks };
    if (!before) return;
    const news = [waits.some((id) => id !== here && !before.rooms.includes(id)) ? needsLine(waits.filter((id) => id !== here).length, !!here) : '', asks > before.asks ? asksLine : ''];
    if (news.some(Boolean)) tell(news.filter(Boolean).join('. '));
  });
  const lastType = string(newest ?? {}, 'resultType'), remembered = lastType === 'debate' || lastType === 'build' ? { result: lastType as Draft['result'] } : {};
  const shown = draft ?? (!first && last && last.team.length >= 2 ? { ...suggested, ...remembered, team: last.team, lead: last.lead, preset: 'last' } : { ...suggested, ...remembered });
  // A debate's summary carried into a new room that plans and builds: the form opens filled in, and the owner adds the folder and starts it.
  const startBuild = (goal: string, team: { team: TeamSeat[]; lead: number }) => {
    setDraft({ ...suggested, goal, result: 'build', ...(team.team.length >= 2 ? team : {}), preset: '', changed: true });
    toNew();
  };
  const row = (r: RecordData) => {
    const id = string(r, 'id'), s = listState(roomState(state!, r, now));
    return (
      <li key={id}>
        <button type="button" className="rail-row" data-room={id} aria-current={view === 'room' && id === roomId ? 'page' : undefined} onClick={() => openRoom(id)}>
          <span className="rail-code">{shortId(id)}</span>
          <span className="rail-title">{string(r, 'title', 'Untitled room')}</span>
          <State kind={s.kind}>{s.label}</State>
        </button>
      </li>
    );
  };
  return (
    <div className={`shell ${atList ? 'at-list' : 'at-page'}`} ref={root}>
      <a className="skip-link" href="#main-content" onClick={(event) => { event.preventDefault(); document.getElementById('main-content')?.focus(); }}>
        Skip to content
      </a>
      {toldLine}
      <aside className="rail" aria-label="Rooms">
        <div className="rail-head"><span className="mark" aria-hidden="true"><i /></span><span className="wordmark">Converoom</span></div>
        {loaded && !first && (
          <div className="rail-new"><button type="button" className="button wide" onClick={toNew}><Plus size={14} aria-hidden="true" />New room</button></div>
        )}
        <ul className="rail-list">
          {open.map(row)}
          {closed.length > 0 && (
            <li>
              <button type="button" className="rail-closed" aria-expanded={closedOpen} onClick={() => setClosedOpen(!closedOpen)}>
                <span className="row-chev"><ChevronRight size={12} aria-hidden="true" /></span>Closed<span className="num">{closed.length}</span>
              </button>
            </li>
          )}
          {closedOpen && closed.map(row)}
          {loaded && rooms.length === 0 && <li className="rail-empty">Rooms you start appear here.</li>}
          {shared.length > 0 && <li className="rail-label">Shared with you</li>}
          {shared.map((r) => (
            <li key={r.id}>
              <button type="button" className="rail-row" data-room={r.id} aria-current={view === 'room' && r.id === roomId ? 'page' : undefined} onClick={() => openRoom(r.id)}>
                <span className="rail-code">{r.code}</span>
                <span className="rail-title">{r.title}</span>
                <State kind={r.kind}>{r.label}</State>
              </button>
            </li>
          ))}
        </ul>
        <div className="rail-foot">
          <button type="button" className="button ghost small" aria-current={view === 'settings' ? 'page' : undefined} onClick={() => toSettings('.rail-foot .button')}
            aria-label={asksLine || undefined}>
            <SettingsIcon size={14} aria-hidden="true" />Settings
            {asks > 0 && <span className="back-need" aria-hidden="true"><Diamond size={9} fill="currentColor" strokeWidth={0} />{asks}</span>}
          </button>
        </div>
      </aside>
      <main className="page" id="main-content" tabIndex={-1}>
        {error && <div className="global-error"><ErrorNotice dismiss={clearError}>{error} Content may be out of date until the server answers.</ErrorNotice></div>}
        {!state ? <div className="boot" role="status"><p>Reading the local workspace…</p></div>
          : view === 'settings' ? (
            <Settings state={state} run={run} read={read} theme={theme} back={origin && first ? undefined : back(false)}
              toForm={origin || first ? toForm : undefined} />
          ) : formShown ? (
            <NewRoom state={state} draft={shown} change={setDraft} first={first} back={back(false)} last={last} run={run} read={read} toSettings={toSettings}
              cancel={view === 'new' && !first ? () => { setDraft(undefined); focusNext.current = '.rp-title'; go({ view: 'room' }); } : undefined}
              opened={(id) => { setDraft(undefined); openRoom(id); }} />
          ) : guest ? <GuestRoomPage key={roomId} connection={guest} run={run} wide={wide} back={back(true)} />
            : !room ? null
              : opening ? <div className="boot" role="status"><p>Opening room…</p></div>
                : <RoomPage key={roomId} room={room} state={state} run={run} read={read} wide={wide} back={back(true)} loadEarlier={loadEarlier} startBuild={startBuild} />}
      </main>
    </div>
  );
}
