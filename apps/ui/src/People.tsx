import { useId, useState, type Ref } from 'react';
import { Plus } from 'lucide-react';
import { isRecord, string, type RecordData, type Snapshot } from './api.js';
import { CopyButton, FileFields, FileWait, Path, State, TimeLeft, Who, failure, fileFits, useNow, type Run } from './components.js';
import { canShare, codeShown, peopleOf, removeQuestion, sharedAddress, type Person } from './conduct.js';
import { press, useInPlace } from './focus.js';
import { useKept } from './kept.js';
import { FileText } from './Markdown.js';
import { fmtBytes, num } from './model.js';
import { Hint, TipBox, tipProps } from './Tip.js';

// P5: who is in a shared room, as its owner sees them. Inviting, confirming and withdrawing act in place; removing a person
// and publishing a file cannot be taken back, so they ask first.
type Ask = (next: { question: string; label: string; run: () => void }, by: HTMLElement | null) => void;

function TipButton({ label, about, primary = false, busy = false, off = busy, run, ref }: { label: string; about: string; primary?: boolean; busy?: boolean; off?: boolean; run: () => void; ref?: Ref<HTMLButtonElement> }) {
  const tip = useId();
  return (
    <>
      <button type="button" ref={ref} className={`button small${primary ? ' primary' : ''}`} aria-busy={busy || undefined} {...press(off, run)} {...tipProps(tip, { up: true })}>{label}</button>
      <TipBox id={tip}>{about}</TipBox>
    </>
  );
}
// A shared file. Its text is read when it is asked for.
export function SharedFile({ file, by, read, setError }: { file: RecordData; by: string; read: Run; setError: (error: string) => void }) {
  const name = string(file, 'name'), [text, setText] = useState<RecordData>(), [busy, setBusy] = useState(false);
  const open = () => {
    setBusy(true);
    setError('');
    read('shared_artefact_get', { roomId: file.roomId, artefactId: file.id }).then((result) => { if (isRecord(result)) setText(result); }, (cause: unknown) => setError(`${name} did not load. ${failure(cause)}`))
      .finally(() => setBusy(false));
  };
  return (
    <li className="person">
      <div className="person-head">
        <code className="row-title">{name}</code><span className="muted">{by}</span><Hint className="muted" about={'SHA-256 ' + string(file, 'digest')}>{fmtBytes(num(file, 'bytes') ?? 0)}</Hint>
        <span className="act" role="group" aria-label={name}>
          <button type="button" className="button small" aria-expanded={!!text} aria-busy={busy || undefined} {...press(busy, () => (text ? setText(undefined) : open()))}>{text ? 'Hide' : 'Read'}</button>
        </span>
      </div>
      {text && <FileText file={text} />}
    </li>
  );
}

export function People({ room, state, run, read, inviting, setInviting, ask, tell, setError }: {
  room: RecordData;
  state: Snapshot;
  run: Run;
  read: Run;
  // The page shows it, in the bar that stays in sight.
  setError: (error: string) => void;
  // The invite control is open: Share room in the room's menu opens it.
  inviting: boolean;
  setInviting: (on: boolean) => void;
  ask: Ask;
  // Says to a screen reader what a command did.
  tell: (text: string) => void;
}) {
  const now = useNow(5000), roomId = string(room, 'id'), view = peopleOf(state, room, now), open = canShare(room);
  // Where an invited person goes. While the shared listener is off there is nowhere to send them, so no invitation is made.
  const address = sharedAddress(state);
  // The command that runs, and whom it is about. One runs at a time, and only its own button shows that it works.
  const [busy, setBusy] = useKept('people:' + roomId, ''), working = (command: string, id = '') => busy === command + ' ' + id;
  const [name, setName] = useKept('invite:' + roomId, ''), [role, setRole] = useKept('invite-role:' + roomId, 'participant');
  // Only the answer that made a code has it, so it stays here until it is hidden or its time is up.
  const [invitation, setInvitation] = useKept<RecordData | undefined>('code:' + roomId, undefined);
  const [adding, setAdding] = useKept('sharing:' + roomId, false), [file, setFile] = useKept('file-name:' + roomId, 'notes.md'), [content, setContent] = useKept('file:' + roomId, '');
  const { field: person, opener: inviter } = useInPlace(inviting), { field: fileName, opener: adder } = useInPlace(adding), invite = useId();
  const fail = (cause: unknown) => setError(failure(cause));
  // `taken` has the answer at once. `done` comes when the page shows what was done, so a form stays until then with its working button.
  const act = (command: string, args: RecordData, said: string, then: { taken?: (result: unknown) => void; done?: () => void } = {}) => {
    setBusy(command + ' ' + String(args.memberId ?? args.recoverMemberId ?? args.invitationId ?? ''));
    setError('');
    run(command, { roomId, ...args }, then.taken).then(() => {
      then.done?.();
      tell(said);
    }, fail).finally(() => setBusy(''));
  };
  // The answer does not name the person, so the name that was sent goes with it.
  const code = (displayName: string) => (result: unknown) => { if (isRecord(result)) setInvitation({ ...result, displayName }); };
  const clear = () => {
    setName('');
    setRole('participant');
    setInviting(false);
  };
  const create = () => {
    if (busy || !name.trim()) return;
    act('membership_invite', { displayName: name.trim(), role }, 'Invitation created', { taken: code(name.trim()), done: clear });
  };
  const member = (p: Person) => ({ memberId: p.id, expectedGeneration: p.generation });
  const inviteBusy = working('membership_invite'), fileBusy = working('shared_artefact_publish');
  const unadd = () => {
    setFile('notes.md');
    setContent('');
    setAdding(false);
  };
  const fits = !busy && fileFits(file, content, string(room, 'lifecycle'));
  async function publish(by: HTMLElement) {
    setError('');
    try {
      const bytes = new TextEncoder().encode(content);
      if (bytes.length > 1048576) throw new Error('The file was not shared. A file can have 1 MiB at most.');
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
      ask({ question: `Share ${file.trim()} (${fmtBytes(bytes.length)}) with everyone in this room? It cannot be changed afterwards.`, label: 'Share',
        run: () => act('shared_artefact_publish', { name: file.trim(), content, digest, mimeType: file.trim().endsWith('.md') ? 'text/markdown' : 'text/plain' },
          'File shared', { done: unadd }) }, by);
    } catch (cause) {
      fail(cause);
    }
  }
  const shown = string(invitation ?? {}, 'code');
  return (
    <div className="people">
      <div className="people-top">
        <dl className="records">
          {address && <div><dt>Address</dt><dd><code><Path>{address}</Path></code><CopyButton name="Copy address" text={address} setError={setError} /></dd></div>}
          <div><dt>Room ID</dt><dd><code>{roomId}</code><CopyButton name="Copy room ID" text={roomId} setError={setError} /></dd></div>
        </dl>
        {open && address && !inviting && (
          <TipButton label="Invite someone" ref={inviter} run={() => setInviting(true)}
            about="Give the person the address, this room ID and the one-use code. Check who they are before you confirm them." />
        )}
        {open && !address && (
          <State kind="warn">
            <Hint about="Shared access is off by default and needs a private HTTPS address of its own. The Windows pilot guide, linked in Converoom's README, says how to set it up.">
              Sharing is off
            </Hint>
          </State>
        )}
      </div>
      {open && address && inviting && (
        <div className="invite" role="group" aria-label="Invite someone">
          <div className="field">
            <label className="field-label" htmlFor={invite}>Name</label>
            <input id={invite} ref={person} value={name} maxLength={256} readOnly={inviteBusy} autoComplete="off" onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') create(); }} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={invite + '-role'}>Role</label>
            <select id={invite + '-role'} value={role} disabled={inviteBusy} onChange={(event) => setRole(event.target.value)}>
              <option value="participant">Participant</option>
              <option value="observer">Observer</option>
            </select>
          </div>
          <div className="card-actions">
            <button type="button" className="button" {...press(inviteBusy, clear)}>Cancel</button>
            <button type="button" className="button primary" aria-busy={inviteBusy || undefined} {...press(!!busy || !name.trim(), create)}>Create invitation</button>
          </div>
        </div>
      )}
      {invitation && codeShown(state, room, invitation, now) && (
        <div className="invite-code" role="group" aria-label="New invitation">
          <Hint className="field-label" about="Shown once. It stops working after ten minutes, when it is used, or when you withdraw it.">One-use code</Hint>
          {invitation.codeAvailable === true ? <><code data-testid="invitation-code">{shown}</code><CopyButton name="Copy code" text={shown} setError={setError} /></>
            : <State kind="warn">Already shown</State>}
          <span className="muted code-for">For {string(invitation, 'displayName')} · Expires in <TimeLeft until={Number(invitation.expiresAt)} /></span>
          <button type="button" className="button small" onClick={() => setInvitation(undefined)}>Hide</button>
        </div>
      )}
      {(view.people.length > 0 || view.invitations.length > 0) && (
        <ul className="rows" aria-label="People">
          {view.people.map((p) => {
            const acts = open && (
              <span className="act" role="group" aria-label={p.name}>
                {!p.pending && !p.lapsed && (
                  <TipButton label="Recovery code" busy={working('membership_invite', p.id)} off={!!busy}
                    run={() => act('membership_invite', { displayName: p.name, role: p.role.toLowerCase(), recoverMemberId: p.id, expectedGeneration: p.generation }, 'Recovery code created', { taken: code(p.name) })}
                    about="For someone who lost their session. Using the code ends their old sessions and agent registrations, and you confirm them again." />
                )}
                {!p.removed && (
                  <button type="button" className="button small" aria-busy={working('membership_revoke', p.id) || undefined}
                    {...press(!!busy, (event) => ask({ question: removeQuestion(p.name), label: 'Remove', run: () => act('membership_revoke', member(p), `${p.name} removed`) }, event.currentTarget))}>
                    Remove
                  </button>
                )}
                {p.pending && (
                  <TipButton label="Confirm" primary busy={working('membership_confirm', p.id)} off={!!busy} run={() => act('membership_confirm', member(p), `${p.name} confirmed`)}
                    about="Lets them into the room. It does not let their agents run." />
                )}
              </span>
            );
            return (
              <li key={p.id} className="person">
                <div className="person-head">
                  <span className="row-title">{p.name}</span>
                  {p.pending ? <span className="tag">{p.role}</span> : <Hint className="tag" about={`ID ${p.ownerId}, join number ${p.generation}`}>{p.role}</Hint>}
                  <State kind={p.kind}>{p.label}</State>
                </div>
                {/* Someone else could have used the code, so what they must match is on the page and not in a tip, and comes before Confirm. */}
                {p.pending && (
                  <>
                    <p className="person-check">Check that this is what they see before you confirm them.</p>
                    <p className="paths"><span><span className="words">ID</span> {p.ownerId}</span><span><span className="words">Join number</span> {p.generation}</span></p>
                  </>
                )}
                {p.seats.map((seat) => <p key={seat.id} className="review-line"><Who id={seat.id} name={seat.name} quiet /><span className="muted">{seat.consent}</span></p>)}
                {acts}
              </li>
            );
          })}
          {view.invitations.map((i) => (
            <li key={i.id} className="person">
              <div className="person-head">
                <span className="row-title">{i.name}</span><span className="tag">{i.role}</span>
                <State kind="idle" extra={<span className="aside quiet">Expires in <TimeLeft until={i.expiresAt} /></span>}>{i.recovery ? 'Recovery code' : 'Invited'}</State>
                {open && <span className="act" role="group" aria-label={i.name}><button type="button" className="button small" aria-busy={working('invitation_revoke', i.id) || undefined}
                  {...press(!!busy, () => act('invitation_revoke', { invitationId: i.id }, 'Invitation withdrawn'))}>Withdraw</button></span>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {(view.artefacts.length > 0 || adding || (view.shared && open && string(room, 'lifecycle') === 'active')) && (
        <div className="people-top">
          <Hint className="section-label" about="Text or Markdown that everyone in the room can read. 1 MiB each at most, and a shared file cannot be changed.">Shared files</Hint>
          {open && string(room, 'lifecycle') === 'active' && !adding && <button type="button" ref={adder} className="button small" onClick={() => setAdding(true)}><Plus size={12} aria-hidden="true" />Share a file</button>}
        </div>
      )}
      {adding && (
        <div className="invite" role="group" aria-label="Share a file">
          <FileFields off={fileBusy} field={fileName} name={file} content={content} setName={setFile} setContent={setContent} enter={(by) => { if (fits) void publish(by); }} />
          <div className="card-actions">
            <FileWait lifecycle={string(room, 'lifecycle')} />
            <button type="button" className="button" {...press(fileBusy, unadd)}>Cancel</button>
            <button type="button" className="button primary" aria-busy={fileBusy || undefined} {...press(!fits, (event) => void publish(event.currentTarget))}>Share</button>
          </div>
        </div>
      )}
      {view.artefacts.length > 0 && (
        <ul className="rows" aria-label="Shared files">
          {view.artefacts.map(({ file: shared, by }) => <SharedFile key={string(shared, 'id')} file={shared} by={by} read={read} setError={setError} />)}
        </ul>
      )}
    </div>
  );
}
