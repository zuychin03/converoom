import { useId, useState, type Ref } from 'react';
import { Check, Copy, Plus } from 'lucide-react';
import { isRecord, string, type RecordData, type Snapshot } from './api.js';
import { ErrorNotice, State, TimeLeft, Who, useNow, type Run } from './components.js';
import { canShare, peopleOf, removeQuestion, sharedAddress, type Person } from './conduct.js';
import { press, useInPlace } from './focus.js';
import { Hint, Named, TipBox, tipProps } from './Tip.js';

// P5: who is in a shared room, as its owner sees them. Inviting, confirming and withdrawing act in place; removing a person
// and publishing a file cannot be taken back, so they ask first.
type Ask = (next: { question: string; label: string; run: () => void }, by: HTMLElement | null) => void;
const failure = (cause: unknown) => (cause instanceof Error ? cause.message : 'That did not work. Try again.');

function CopyButton({ name, text, fail }: { name: string; text: string; fail: (cause: unknown) => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <>
      <Named name={name}>
        {(label) => (
          <button type="button" className="icon-button small" {...label}
            onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, fail)}>
            {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
          </button>
        )}
      </Named>
      <span className="sr-only" role="status">{copied ? 'Copied' : ''}</span>
    </>
  );
}
function TipButton({ label, about, primary = false, off = false, run, ref }: { label: string; about: string; primary?: boolean; off?: boolean; run: () => void; ref?: Ref<HTMLButtonElement> }) {
  const tip = useId();
  return (
    <>
      <button type="button" ref={ref} className={`button small${primary ? ' primary' : ''}`} {...press(off, run)} {...tipProps(tip, { up: true })}>{label}</button>
      <TipBox id={tip}>{about}</TipBox>
    </>
  );
}

export function People({ room, state, run, read, inviting, setInviting, ask, tell }: {
  room: RecordData;
  state: Snapshot;
  run: Run;
  read: Run;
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
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [name, setName] = useState(''), [role, setRole] = useState('participant'), [missing, setMissing] = useState(false);
  // A new code is shown once, here, until it is hidden or its time is up.
  const [invitation, setInvitation] = useState<RecordData>();
  const [reading, setReading] = useState<RecordData>(), [adding, setAdding] = useState(false), [file, setFile] = useState('notes.md'), [content, setContent] = useState('');
  const { field: person, opener: inviter } = useInPlace(inviting), { field: fileName, opener: adder } = useInPlace(adding), invite = useId(), add = useId();
  const fail = (cause: unknown) => setError(failure(cause));
  const act = (command: string, args: RecordData, said: string, then?: (result: unknown) => void) => {
    setBusy(true);
    setError('');
    run(command, { roomId, ...args }).then((result) => {
      then?.(result);
      tell(said);
    }, fail).finally(() => setBusy(false));
  };
  const code = (result: unknown) => { if (isRecord(result)) setInvitation(result); };
  const create = () => {
    if (busy) return;
    if (!name.trim()) {
      setMissing(true);
      return person.current?.focus();
    }
    act('membership_invite', { displayName: name.trim(), role }, 'Invitation created', (result) => {
      code(result);
      setName('');
      setInviting(false);
    });
  };
  const member = (p: Person) => ({ memberId: p.id, expectedGeneration: p.generation });
  async function publish(by: HTMLElement) {
    setError('');
    try {
      const bytes = new TextEncoder().encode(content);
      if (!file.trim() || !content) throw new Error('Enter a name and the text to share.');
      if (bytes.length > 1048576) throw new Error('A file is 1 MiB at most.');
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
      ask({ question: `Publish ${file.trim()} (${bytes.length} bytes) to everyone in this room? It cannot be changed afterwards.`, label: 'Publish',
        run: () => act('shared_artefact_publish', { name: file.trim(), content, digest, mimeType: file.trim().endsWith('.md') ? 'text/markdown' : 'text/plain' },
          'File published', () => { setContent(''); setAdding(false); }) }, by);
    } catch (cause) {
      fail(cause);
    }
  }
  const shown = string(invitation ?? {}, 'code'), live = invitation && (Number(invitation.expiresAt) || 0) > now;
  return (
    <div className="people">
      {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
      <div className="people-top">
        {open && address && !inviting && (
          <TipButton label="Invite someone" ref={inviter} run={() => setInviting(true)}
            about="Give the person the address, this room ID and the one-use code. Check who they are before you confirm them." />
        )}
        {open && !address && (
          <State kind="warn">
            <Hint about="Shared access is off by default and needs a private HTTPS address of its own. The Windows pilot guide, docs/WINDOWS_SHARED_PILOT.md, has the setup for the shared listener.">
              Sharing is off
            </Hint>
          </State>
        )}
        {address && (
          <span className="record"><span className="field-label">Address</span><span className="record tight"><code>{address}</code><CopyButton name="Copy address" text={address} fail={fail} /></span></span>
        )}
        <span className="record"><span className="field-label">Room ID</span><span className="record tight"><code>{roomId}</code><CopyButton name="Copy room ID" text={roomId} fail={fail} /></span></span>
      </div>
      {open && address && inviting && (
        <div className="invite" role="group" aria-label="Invite someone">
          <div className="field">
            <label className="field-label" htmlFor={invite}>Name</label>
            <input id={invite} ref={person} value={name} maxLength={256} autoComplete="off" aria-invalid={missing || undefined}
              aria-describedby={missing ? invite + '-error' : undefined}
              onChange={(event) => { setName(event.target.value); if (event.target.value.trim()) setMissing(false); }}
              onKeyDown={(event) => { if (event.key === 'Enter') create(); }} />
            {missing && <p className="field-error" id={invite + '-error'} role="alert"><State kind="fail">Enter a name</State></p>}
          </div>
          <div className="field">
            <label className="field-label" htmlFor={invite + '-role'}>Role</label>
            <select id={invite + '-role'} value={role} onChange={(event) => setRole(event.target.value)}>
              <option value="participant">Participant</option>
              <option value="observer">Observer</option>
            </select>
          </div>
          <div className="card-actions">
            <button type="button" className="button" {...press(busy, () => { setInviting(false); setMissing(false); })}>Cancel</button>
            <button type="button" className="button primary" {...press(busy, create)}>Create invitation</button>
          </div>
        </div>
      )}
      {live && (
        <div className="invite-code" role="group" aria-label="New invitation">
          <Hint className="field-label" about="Shown once. It stops working after ten minutes, when it is used, or when you withdraw it.">One-use code</Hint>
          {invitation.codeAvailable === true ? <><code data-testid="invitation-code">{shown}</code><CopyButton name="Copy code" text={shown} fail={fail} /></>
            : <State kind="warn">Already shown</State>}
          <span className="muted">Expires in <TimeLeft until={Number(invitation.expiresAt)} /></span>
          <button type="button" className="button small" onClick={() => setInvitation(undefined)}>Hide</button>
        </div>
      )}
      {(view.people.length > 0 || view.invitations.length > 0) && (
        <ul className="rows" aria-label="People">
          {view.people.map((p) => (
            <li key={p.id} className="person">
              <div className="person-head">
                <span className="row-title">{p.name}</span><span className="tag">{p.role}</span>
                <State kind={p.kind}>{p.label}</State>
                {open && (
                  <span className="act" role="group" aria-label={p.name}>
                    {p.pending && (
                      <TipButton label="Confirm" primary off={busy} run={() => act('membership_confirm', member(p), `${p.name} confirmed`)}
                        about="Check their owner ID and generation with them first. Confirming lets them into the room. It does not let their agents run." />
                    )}
                    {!p.pending && !p.lapsed && (
                      <TipButton label="Recovery code" off={busy}
                        run={() => act('membership_invite', { displayName: p.name, role: p.role.toLowerCase(), recoverMemberId: p.id, expectedGeneration: p.generation }, 'Recovery code created', code)}
                        about="For someone who lost their session. Using the code ends their old sessions and agent registrations, and you confirm them again." />
                    )}
                    {!p.removed && (
                      <button type="button" className="button small"
                        {...press(busy, (event) => ask({ question: removeQuestion(p.name), label: 'Remove', run: () => act('membership_revoke', member(p), `${p.name} removed`) }, event.currentTarget))}>
                        Remove
                      </button>
                    )}
                  </span>
                )}
              </div>
              <p className="paths"><span>Owner {p.ownerId}</span><span>Generation {p.generation}</span></p>
              {p.seats.map((seat) => <p key={seat.id} className="review-line"><Who id={seat.id} name={seat.name} quiet /><span className="muted">{seat.consent}</span></p>)}
            </li>
          ))}
          {view.invitations.map((i) => (
            <li key={i.id} className="person">
              <div className="person-head">
                <span className="row-title">{i.name}</span><span className="tag">{i.role}</span>
                <State kind="idle" extra={<TimeLeft until={i.expiresAt} />}>{i.recovery ? 'Recovery code' : 'Invited'}</State>
                {open && <span className="act" role="group" aria-label={i.name}><button type="button" className="button small" {...press(busy, () => act('invitation_revoke', { invitationId: i.id }, 'Invitation withdrawn'))}>Withdraw</button></span>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {(view.artefacts.length > 0 || view.shared) && (
        <div className="people-top">
          <Hint className="section-label" about="Text or Markdown that everyone in the room can read. 1 MiB each at most, and a published file cannot be changed.">Artefacts</Hint>
          {open && string(room, 'lifecycle') === 'active' && !adding && <button type="button" ref={adder} className="button small" onClick={() => setAdding(true)}><Plus size={12} aria-hidden="true" />Add a file</button>}
        </div>
      )}
      {adding && (
        <div className="invite" role="group" aria-label="Add a file">
          <div className="field wide">
            <label className="field-label" htmlFor={add}>File name</label>
            <input id={add} ref={fileName} className="code-input" value={file} maxLength={256} autoComplete="off" spellCheck={false} onChange={(event) => setFile(event.target.value)} />
          </div>
          <div className="field wide">
            <label className="field-label" htmlFor={add + '-text'}>Text</label>
            <textarea id={add + '-text'} rows={5} value={content} onChange={(event) => setContent(event.target.value)} />
          </div>
          <div className="card-actions">
            <button type="button" className="button" {...press(busy, () => setAdding(false))}>Cancel</button>
            <button type="button" className="button" {...press(busy, (event) => void publish(event.currentTarget))}>Publish</button>
          </div>
        </div>
      )}
      {view.artefacts.length > 0 && (
        <ul className="rows" aria-label="Artefacts">
          {view.artefacts.map((a) => {
            const shownHere = reading?.id === a.id;
            return (
              <li key={a.id} className="person">
                <div className="person-head">
                  <code className="row-title">{a.name}</code><span className="muted">{a.by}</span><span className="muted">{a.size}</span>
                  <span className="act" role="group" aria-label={a.name}>
                    <button type="button" className="button small" aria-expanded={shownHere}
                      onClick={() => (shownHere ? setReading(undefined)
                        : void read('shared_artefact_get', { roomId, artefactId: a.id }).then((result) => { if (isRecord(result)) setReading(result); }, fail))}>
                      {shownHere ? 'Hide' : 'Read'}
                    </button>
                  </span>
                </div>
                <p className="paths"><span>Digest {a.digest}</span></p>
                {shownHere && <pre tabIndex={0} aria-label={'Content of ' + a.name}>{string(reading, 'content')}</pre>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
