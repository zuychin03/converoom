import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Diamond, Plus, Settings as SettingsIcon } from 'lucide-react';
import { string, type RecordData, type Snapshot } from './api.js';
import { PageBar, State, useConfirm, useNow, useTold, useWide, type Run } from './components.js';
import {
  asksLine, backLabel, chosen, conductedRooms, connectionViews, connectionsNeed, emptyDraft, listState, needingRooms, needsCount, needsLine, requestsLabel, roomState, roomTeam, roomTitle, sharedRoomOf, sharedRooms,
  type Draft, type TeamSeat,
} from './conduct.js';
import { GuestRoomPage } from './Guest.js';
import { useKept } from './kept.js';
import { roomEnded, shortId } from './model.js';
import { NewRoom, type DraftChange, type Starting } from './NewRoom.js';
import { RoomPage, type StartBuild } from './RoomPage.js';
import { Settings } from './Settings.js';
import { Named, useTips } from './Tip.js';
import type { ThemeChoice } from './theme.js';

// V2: the new interface. Rooms on the left, one page on the right; a narrow window shows the list or the page, never both.
export type NewView = 'room' | 'new' | 'settings';
export const NEW_VIEWS: readonly NewView[] = ['room', 'new', 'settings'];
export const NEW_TITLES: Record<NewView, string> = { room: '', new: 'New room', settings: 'Settings' };

// Its count is of requests from other people's rooms, which wait under Connections, so its tip says what they are.
function SettingsButton({ current, asks, line, open }: { current: boolean; asks: number; line: string; open: () => void }) {
  const button = (name: object) => (
    <button type="button" className="button ghost small" aria-current={current ? 'page' : undefined} onClick={open} {...name}>
      <SettingsIcon size={14} aria-hidden="true" />Settings
      {asks > 0 && <span className="back-need" aria-hidden="true"><Diamond size={9} fill="currentColor" strokeWidth={0} />{asks}</span>}
    </button>
  );
  return asks ? <Named name={line}>{button}</Named> : button({});
}

export function Shell({ state, roomId, view, opening, go, run, read, readRoom, loadEarlier, theme, error, clearError }: {
  state?: Snapshot;
  roomId: string;
  view: NewView;
  opening: boolean;
  go: (to: { room?: string; view?: NewView }, how?: 'push' | 'replace') => boolean;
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
  const now = useNow(5000), wide = useWide(), confirm = useConfirm();
  // What the owner entered in the new-room form, kept through every way out until Start room or Cancel.
  const [draft, setDraft] = useState<Draft>();
  // Settings opened from the form offers the way back, and the focus returns to the control that opened it.
  const [origin, setOrigin] = useState<{ view: NewView; focus: string }>();
  const [closedOpen, setClosedOpen] = useState(false);
  const [last, setLast] = useState<{ roomId: string; team: TeamSeat[]; lead: number }>();
  // A move names where the focus goes. It lands once that element is on the page, unless the person went on to something else by then.
  const focusNext = useRef<{ to: string; from: Element | null }>(undefined);
  const land = () => {
    const next = focusNext.current, at = document.activeElement;
    if (!next) return;
    const target = root.current?.querySelector<HTMLElement>(next.to), stayed = at === document.body || at === next.from;
    if (target && stayed) target.focus();
    if (target || !stayed) focusNext.current = undefined;
  };
  useEffect(land);
  const move = (focus: string, to: { room?: string; view?: NewView }) => {
    focusNext.current = { to: focus, from: document.activeElement };
    if (!go(to)) land();
  };
  const rooms = state ? conductedRooms(state) : [], open = rooms.filter((r) => !roomEnded(r)), closed = rooms.filter(roomEnded);
  // P5: rooms other people shared with this owner are a second group. Each is named by its connection, and nothing in it waits for him.
  const shared = state ? sharedRooms(state) : [], guest = state ? sharedRoomOf(state, roomId) : undefined;
  // A room can be in the list before the answer to its start. The form that is the page stays until then, and then opens it.
  const [starting] = useKept<Starting>('new-room', ''), first = starting === 'first' || (rooms.length === 0 && shared.length === 0);
  const room = rooms.find((r) => r.id === roomId), newest = rooms[0], pick = string(open[0] ?? {}, 'id'), loaded = !!state;
  const formShown = view === 'new' || (view === 'room' && !room && !guest && (first || starting === 'page' || (wide && !pick)));
  // An address that names an old or unknown room shows the rooms list. A wide window always has a page, so it opens the newest open room.
  useEffect(() => {
    if (!loaded || view !== 'room') return;
    if (roomId && !room && !guest) go({ room: '' }, 'replace');
    else if (!roomId && wide && pick && !formShown) go({ room: pick }, 'replace');
  }, [loaded, view, roomId, room, guest, wide, pick, formShown, go]);
  // The list shows the room that is open, also when a link or a new room opened it.
  useEffect(() => { document.querySelector('.rail-list [aria-current]')?.scrollIntoView({ block: 'nearest' }); }, [loaded, view, roomId]);
  // The newest room's team is the "Last used team". Its seats come with that room's own state.
  const newestId = string(newest ?? {}, 'id'), known = last?.roomId === newestId;
  useEffect(() => {
    if (!state || !newest || known) return;
    let live = true;
    const keep = (from: Snapshot) => { if (live) setLast({ roomId: newestId, ...roomTeam(from, newest) }); };
    if (roomId === newestId && !opening) keep(state);
    else readRoom(newestId).then(keep, () => {});
    return () => { live = false; };
  }, [state, newest, newestId, known, roomId, opening, readRoom]);

  const atList = view === 'room' && !room && !guest && !first;
  // The open room can be one of the closed ones, whose rows are folded away. The fold is marked in place of the row then.
  const folded = view === 'room' && !closedOpen && closed.some((r) => r.id === roomId);
  const openRoom = (id: string) => {
    setOrigin(undefined);
    move('.rp-title', { room: id, view: 'room' });
  };
  const toList = () => {
    setOrigin(undefined);
    move(view !== 'room' || !roomId ? '.rail-new .button' : folded ? '.rail-closed' : `.rail-row[data-room="${roomId}"]`, { room: '', view: 'room' });
  };
  const toNew = () => {
    setOrigin(undefined);
    move('.page-title', { view: 'new' });
  };
  // From the list, Settings opens at the first request that waits there.
  const toSettings = (returnTo: string, waiting = false) => {
    if (view !== 'settings') setOrigin(formShown ? { view, focus: returnTo } : undefined);
    move(waiting ? '.conn .card.needs .card-title' : '.page-title', { view: 'settings' });
  };
  // The answer to Start room can come after its form was left or filled in for another room, and then the room only joins the list.
  const formOpen = useRef<Draft>(undefined);
  useLayoutEffect(() => { formOpen.current = formShown ? shown : undefined; });
  const started = (id: string, sent: Draft) => {
    setDraft((now) => (now === sent ? undefined : now));
    if (formOpen.current === sent) openRoom(id);
  };
  const toForm = () => {
    move(origin?.focus ?? '.page-title', { view: origin?.view ?? 'room' });
    setOrigin(undefined);
  };
  // A turn asked of one of the owner's agents in someone else's room waits in Settings, so its button says so.
  const asks = state ? connectionsNeed(connectionViews(state, now)) : 0, asksSaid = asks ? 'Settings. ' + asksLine(asks) : '';
  const back = (inRoom: boolean) => {
    if (first) return undefined;
    // The back arrow of a narrow window also says what waits elsewhere, because the list and the Settings button are out of sight there.
    const others = state ? needsCount(state, now, inRoom ? roomId : '') : 0, away = view === 'settings' ? 0 : asks, count = others + away;
    return (
      <button type="button" className="icon-button rp-back" aria-label={backLabel(others, inRoom, away)} onClick={toList}>
        <ArrowLeft size={16} aria-hidden="true" />
        {count > 0 && <span className="back-need" aria-hidden="true"><Diamond size={9} fill="currentColor" strokeWidth={0} />{count}</span>}
      </button>
    );
  };
  const suggested = emptyDraft(state?.discovery ?? null);
  // What starts to wait in another room or in Settings is said once. The open room says its own state.
  const { tell, element: toldLine } = useTold(), heard = useRef<{ rooms: string[]; asks: number }>(undefined);
  useEffect(() => {
    if (!state) return;
    const before = heard.current, waits = needingRooms(state, now), here = view === 'room' && room ? roomId : '';
    heard.current = { rooms: waits, asks };
    if (!before) return;
    const news = [waits.some((id) => id !== here && !before.rooms.includes(id)) ? needsLine(waits.filter((id) => id !== here).length, !!here) : '', asks > before.asks ? asksSaid : ''];
    if (news.some(Boolean)) tell(news.filter(Boolean).join('. '));
  });
  const lastType = string(newest ?? {}, 'resultType'), remembered = lastType === 'debate' || lastType === 'build' ? { result: lastType as Draft['result'] } : {};
  const untouched: Draft = !first && last && last.team.length >= 2 ? { ...suggested, ...remembered, team: last.team, lead: last.lead, preset: 'last' } : { ...suggested, ...remembered };
  const shown = draft ?? untouched;
  // A debate's summary carried into a new room that plans and builds: the form opens filled in, and the owner adds the folder and starts it.
  // It asks before it replaces a room that was entered there and not started. The same summary's own form opens as it was left.
  const startBuild: StartBuild = (goal, team, by) => {
    const fill = () => {
      setDraft({ ...suggested, goal, result: 'build', ...(team.team.length >= 2 ? team : {}), preset: '', changed: true });
      toNew();
    };
    if (draft?.goal === goal) toNew();
    else if (draft && chosen(draft) !== chosen(untouched))
      confirm.ask({ question: 'Replace your unfinished new room? What you entered in New room will be lost.', label: 'Replace', run: fill }, by);
    else fill();
  };
  const change = (part: DraftChange) => setDraft((now) => {
    const from = now ?? shown, next = typeof part === 'function' ? part(from) : part;
    return next ? { ...from, ...next } : now;
  });
  // An agent can still have to be stopped in a room that was closed.
  const late = state ? closed.reduce((sum, r) => sum + roomState(state, r, now).requests, 0) : 0;
  const bar = <PageBar away={error} clear={clearError} slim={view === 'settings' || formShown} />;
  const row = (r: RecordData) => {
    const id = string(r, 'id'), s = listState(roomState(state!, r, now));
    return (
      <li key={id}>
        <button type="button" className="rail-row" data-room={id} aria-current={view === 'room' && id === roomId ? 'page' : undefined} onClick={() => openRoom(id)}>
          <span className="rail-code">{shortId(id)}</span>
          <span className="rail-title">{roomTitle(r)}</span>
          <State kind={s.kind}>{s.label}</State>
        </button>
      </li>
    );
  };
  return (
    <div className={`shell ${atList ? 'at-list' : 'at-page'}`} ref={root}>
      {/* On the rooms list of a narrow window there is no page to skip to. */}
      {(wide || !atList) && <a className="skip-link" href="#main-content" onClick={(event) => { event.preventDefault(); document.getElementById('main-content')?.focus(); }}>
        Skip to content
      </a>}
      {toldLine}
      <aside className="rail" aria-label="Rooms">
        <div className="rail-head"><span className="mark" aria-hidden="true"><i /></span><span className="wordmark">Converoom</span></div>
        {atList && !wide && bar}
        {loaded && !first && (
          <div className="rail-new"><button type="button" className="button wide" aria-current={formShown ? 'page' : undefined} onClick={toNew}><Plus size={14} aria-hidden="true" />New room</button></div>
        )}
        <ul className="rail-list">
          {open.map(row)}
          {closed.length > 0 && (
            <li>
              <button type="button" className="rail-closed" aria-expanded={closedOpen} aria-current={folded ? 'true' : undefined} onClick={() => setClosedOpen(!closedOpen)}>
                <span className="row-chev"><ChevronRight size={12} aria-hidden="true" /></span>Closed{late > 0 && !closedOpen && <State kind="needs">{requestsLabel(late)}</State>}<span className="num">{closed.length}</span>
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
          <SettingsButton current={view === 'settings'} asks={asks} line={asksSaid} open={() => toSettings('.page-title', asks > 0)} />
        </div>
      </aside>
      <main className="page" id="main-content" tabIndex={-1}>
        {!(atList && !wide) && bar}
        {!state ? <div className="page-inner boot" role="status"><p>Opening Converoom…</p></div>
          : view === 'settings' ? (
            <Settings state={state} run={run} read={read} theme={theme} back={origin && first ? undefined : back(false)}
              toForm={origin || first ? toForm : undefined} />
          ) : formShown ? (
            <NewRoom state={state} draft={shown} change={change} first={first} back={back(false)} last={last} run={run} read={read} toSettings={toSettings}
              cancel={view === 'new' && !first && (roomId || !wide || pick) ? () => { setDraft(undefined); move(roomId || wide ? '.rp-title' : '.rail-new .button', { view: 'room' }); } : undefined}
              started={started} />
          ) : guest ? <GuestRoomPage key={roomId} connection={guest} run={run} wide={wide} back={back(true)} />
            : !room ? null
              : opening ? <div className="page-inner boot" role="status"><p>Opening the room…</p></div>
                : <RoomPage key={roomId} room={room} state={state} run={run} read={read} wide={wide} back={back(true)} loadEarlier={loadEarlier} startBuild={startBuild} />}
      </main>
      {confirm.element}
    </div>
  );
}
