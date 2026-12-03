import { useEffect, useRef, useState, type ReactNode } from 'react';
import { isRecord, list, objects, string, type RecordData, type Snapshot } from './api.js';
import {
  Countdown,
  Elapsed,
  Empty,
  ErrorNotice,
  JsonDetails,
  RoomPicker,
  SeatCode,
  Status,
  useNow,
  type Action,
  type Run,
} from './components.js';
import { STAGES, acceptedOrder, commandLabel, fmtBytes, interruptedFor, num, readiness, requestDetails, shortId, taskProgress, workerSeat, type Kind } from './model.js';
import { PRODUCT_PROFILES, type Product } from '../../../packages/shared/src/products.js';
import { deleteTemplateAction } from './actions.js';
import { DiffView, type LineComment } from './DiffView.js';

export function WorkspaceView({
  state,
  room,
  run,
  read,
  openAction,
  onPickRoom,
  onTemplate,
}: {
  state: Snapshot;
  room?: RecordData;
  run: Run;
  read: Run;
  openAction: (action: Action) => void;
  onPickRoom: (id: string) => void;
  onTemplate: (template: RecordData) => void;
}) {
  const now = useNow(5000);
  const roomId = room ? string(room, 'id') : '';
  const tasks = state.tasks.filter((t) => t.roomId === roomId);
  const workers = state.seats.filter((s) => s.roomId === roomId && workerSeat(s));
  const candidates = state.candidates.filter((c) => c.roomId === roomId);
  const repoOptions = state.repos.map((r) => ({ value: string(r, 'id'), label: string(r, 'name') }));
  const profileOptions = state.profiles.map((p) => ({ value: string(p, 'id'), label: string(p, 'name') }));
  const authorSetting = state.settings.find((s) => s.id === 'export_author');
  const author = authorSetting ? `${string(authorSetting, 'name')} <${string(authorSetting, 'email')}>` : DEFAULT_AUTHOR;
  return (
    <div className="work">
      <div className="page-head">
        <h1>Work</h1>
        <p>
          {room ? (
            <>
              Coding pipeline for <strong>{string(room, 'title')}</strong>. Every attempt gets its own
              clone, every submission is exact content, and every check runs fresh. Execution is trusted
              local; source scopes are advisory, not a sandbox.
            </>
          ) : (
            'Choose a room to see its coding pipeline.'
          )}
        </p>
      </div>
      {!room && <RoomPicker rooms={state.rooms} onPick={onPickRoom} />}
      <InterruptedCommands entries={interruptedFor(state, roomId)} roomId={roomId} openAction={openAction} />
      {room && (
        <>
          <section className="work-section" aria-labelledby="tasks-title">
            <div className="section-head">
              <h2 id="tasks-title" className="section-label">
                Tasks
              </h2>
              <button
                type="button"
                className="button small"
                disabled={!state.repos.length || !state.profiles.length || room.lifecycle !== 'active'}
                onClick={() =>
                  openAction({
                    title: 'Plan task graph',
                    command: 'task_plan',
                    args: { roomId },
                    fields: [
                      { key: 'repoId', label: 'Repository', type: 'select', required: true, options: repoOptions },
                      {
                        key: 'tasks',
                        label: 'Tasks with IDs, scopePaths, acceptance, dependsOn and profileId',
                        type: 'json',
                        required: true,
                        value: JSON.stringify(
                          [
                            {
                              id: 'task-1',
                              title: 'Describe the change',
                              scopePaths: ['src'],
                              acceptance: 'Relevant checks pass',
                              dependsOn: [],
                              profileId: string(state.profiles[0] ?? {}, 'id'),
                            },
                          ],
                          null,
                          2,
                        ),
                      },
                    ],
                  })
                }
              >
                Plan tasks
              </button>
            </div>
            {tasks.length === 0 ? (
              <Empty title="No coding tasks yet">
                Register a repository and approve a check profile below, then plan tasks with source
                scopes and prerequisites.
              </Empty>
            ) : (
              <ol className="pipeline">
                {tasks.map((task) => (
                  <TaskRow
                    key={string(task, 'id')}
                    task={task}
                    state={state}
                    now={now}
                    workers={workers}
                    roomOpen={room.lifecycle === 'active'}
                    run={run}
                    read={read}
                    openAction={openAction}
                  />
                ))}
              </ol>
            )}
          </section>
          <section className="work-section" aria-labelledby="candidates-title">
            <div className="section-head">
              <h2 id="candidates-title" className="section-label">
                Combined candidates
              </h2>
              <div className="row-actions">
              <button
                type="button"
                className="button small"
                onClick={() =>
                  openAction({
                    title: 'Commit author for exported branches',
                    command: 'export_author_update',
                    args: {},
                    label: 'Save author',
                    description: `Exported branches get one commit authored and committed as this person. Leave both empty to use ${DEFAULT_AUTHOR}.`,
                    fields: [
                      { key: 'name', label: 'Name', value: authorSetting ? string(authorSetting, 'name') : '' },
                      { key: 'email', label: 'Email', value: authorSetting ? string(authorSetting, 'email') : '' },
                    ],
                    prepare: ({ name, email, ...rest }) =>
                      String(name ?? '').trim() || String(email ?? '').trim() ? { ...rest, name, email } : rest,
                  })
                }
              >
                Commit author
              </button>
              <button
                type="button"
                className="button small"
                disabled={!acceptedOrder(state, roomId).length || room.lifecycle !== 'active'}
                onClick={() =>
                  openAction({
                    title: 'Prepare combined candidate',
                    command: 'integration_prepare',
                    args: { roomId },
                    fields: [
                      {
                        key: 'repoId',
                        label: 'Repository',
                        type: 'select',
                        required: true,
                        options: repoOptions,
                        value: string(tasks.find((t) => t.status === 'accepted') ?? {}, 'repoId'),
                      },
                      {
                        key: 'manifestIds',
                        label: 'Accepted submission IDs in dependency order, one per line',
                        type: 'paths',
                        required: true,
                        value: acceptedOrder(state, roomId).join('\n'),
                      },
                      { key: 'profileId', label: 'Full integration check profile', type: 'select', required: true, options: profileOptions },
                    ],
                    confirm:
                      'Compose accepted submissions once, in order, then run the full profile in a fresh verification environment. This creates no commit.',
                  })
                }
              >
                Prepare candidate
              </button>
              </div>
            </div>
            <p className="rail-note">
              Exported branches are committed as <strong>{author}</strong>.
            </p>
            {candidates.length === 0 ? (
              <p className="rail-note">
                Accepted submissions combine into one candidate here, checked fresh before you apply it.
              </p>
            ) : (
              <ul className="candidates">
                {candidates.map((c) => (
                  <CandidateRow key={string(c, 'id')} candidate={c} state={state} roomOpen={room.lifecycle === 'active'} author={author}
                    openAction={openAction} />
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      <AgentDiscovery discovery={state.discovery} run={run} openAction={openAction} />
      <RoomTemplates templates={state.templates} openAction={openAction} onTemplate={onTemplate} />
      <section className="work-section" aria-labelledby="sources-title">
        <div className="section-head">
          <h2 id="sources-title" className="section-label">
            Repositories and check profiles
          </h2>
          <div className="row-actions">
            <button
              type="button"
              className="button small"
              onClick={() =>
                openAction({
                  title: 'Register local repository',
                  command: 'repo_register',
                  description:
                    'Choose a Git repository root with a committed foundation. Dirty files in your checkout stay untouched. Private environment files are not copied.',
                  fields: [
                    { key: 'name', label: 'Repository name', required: true },
                    { key: 'path', label: 'Absolute Git root', required: true },
                  ],
                })
              }
            >
              Register repository
            </button>
            <button
              type="button"
              className="button small"
              onClick={() =>
                openAction({
                  title: 'Approve local check profile',
                  command: 'profile_register',
                  description:
                    'These commands run local repository code. Review every argument. There is no OS sandbox. Hosted credentials and shared services are disabled.',
                  fields: [
                    { key: 'name', label: 'Profile name', required: true },
                    { key: 'scopePaths', label: 'Source scopes, one relative path per line', type: 'paths', required: true },
                    {
                      key: 'commands',
                      label: 'Check commands (JSON argv arrays)',
                      type: 'json',
                      required: true,
                      value: '[{"executable":"node","args":["--test"],"timeoutMs":120000}]',
                    },
                    { key: 'generatedPaths', label: 'Permitted generated directories, one per line', type: 'paths', value: 'node_modules\ndist\nbuild' },
                  ],
                  confirm: 'Approve this exact check profile for 24 hours. These commands may run on submitted or combined content.',
                })
              }
            >
              Approve check profile
            </button>
          </div>
        </div>
        {state.repos.length === 0 && state.profiles.length === 0 && (
          <p className="rail-note">No repositories or profiles yet. Both are needed before planning tasks.</p>
        )}
        <ul className="sources">
          {state.repos.map((repo) => (
            <li key={string(repo, 'id')} className="source">
              <span className="source-kind">Repository</span>
              <span className="source-name">{string(repo, 'name')}</span>
              <code className="source-path">{string(repo, 'path')}</code>
              <span className="source-meta num">foundation {string(repo, 'foundation').slice(0, 12)}</span>
            </li>
          ))}
          {state.profiles.map((profile) => {
            const expires = num(profile, 'expiresAt') ?? 0;
            return (
              <li key={string(profile, 'id')} className="source">
                <span className="source-kind">Profile</span>
                <span className="source-name">{string(profile, 'name')}</span>
                <code className="source-path">{list(profile, 'scopePaths').join(', ')}</code>
                <span className="source-meta">
                  {expires > now ? (
                    <>
                      expires in <Countdown until={expires} urgentBelow={3600000} />
                    </>
                  ) : (
                    <Status kind="closed">Expired</Status>
                  )}{' '}
                  · {string(profile, 'containment')}
                </span>
              </li>
            );
          })}
        </ul>
      </section>
      <WorkspaceCleanup read={read} openAction={openAction} />
      <details className="work-section resources">
        <summary>Resource lifetimes ({state.resources.filter((r) => !roomId || r.roomId === roomId).length})</summary>
        <p className="rail-note">
          Unknown or expired execution stays quarantined until inspected. Interactive previews and hosted
          service profiles are disabled.
        </p>
        <ul className="sources">
          {state.resources
            .filter((r) => !roomId || r.roomId === roomId)
            .map((r) => (
              <li key={string(r, 'id')} className="source">
                <span className="source-kind num">{shortId(string(r, 'id'), 8)}</span>
                <Status kind={r.status === 'quarantined' ? 'warn' : r.status === 'active' ? 'live' : 'idle'}>
                  {string(r, 'status')}
                </Status>
                <span className="source-meta">{string(r, 'containment')}</span>
              </li>
            ))}
        </ul>
      </details>
    </div>
  );
}

const CLEANUP_KINDS: Record<string, string> = { attempt: 'Attempt', candidate: 'Candidate', verification: 'Check', foundation: 'Foundation', unknown: 'Unknown' };
const KEEP_REASONS: Record<string, string> = { active: 'In use', uncertain: 'Uncertain', unexported: 'Not exported', changed: 'Edited',
  dirty: 'Unsubmitted changes', retention: 'Released recently', unknown: 'Unrecognised' };

function WorkspaceCleanup({ read, openAction }: { read: Run; openAction: (action: Action) => void }) {
  const [preview, setPreview] = useState<RecordData>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    setBusy(true);
    setError('');
    try {
      const result = await read('workspace_cleanup_preview', {});
      setPreview(isRecord(result) ? result : undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The preview did not load. Try again.');
    } finally {
      setBusy(false);
    }
  }
  const entries = preview ? objects(preview, 'entries') : [];
  const removable = entries.filter((e) => e.removable === true);
  const groups: [string, RecordData[]][] = [['Can be removed', removable], ['Kept', entries.filter((e) => e.removable !== true)]];
  const total = fmtBytes(preview && isRecord(preview.removable) ? (num(preview.removable, 'bytes') ?? 0) : 0);
  const count = `${removable.length} ${removable.length === 1 ? 'workspace' : 'workspaces'}`;
  return (
    <section className="work-section" aria-labelledby="cleanup-title">
      <div className="section-head">
        <h2 id="cleanup-title" className="section-label">
          Workspace cleanup
        </h2>
        <div className="row-actions">
          <button type="button" className="button small" disabled={busy} onClick={() => void load()}>
            {preview ? 'Preview again' : 'Preview cleanup'}
          </button>
          {removable.length > 0 && (
            <button
              type="button"
              className="button small"
              onClick={() =>
                openAction({
                  title: 'Remove workspaces',
                  command: 'workspace_cleanup',
                  args: { preview: string(preview!, 'code'), confirm: true },
                  label: 'Remove',
                  danger: true,
                  description: `Removes the ${count} listed under Can be removed (${total}) with their temporary build and test folders. Kept workspaces stay. If anything changed since this preview, nothing is removed.`,
                  confirm: `Permanently delete these ${count} from this computer.`,
                  onSuccess: () => void load(),
                })
              }
            >
              Remove {count}
            </button>
          )}
        </div>
      </div>
      <p className="rail-note">
        Each attempt, combined candidate and check runs in its own clone. Cleanup removes a clone only once its work is
        submitted or recorded and the room has been exported since. Dirty, unexported and uncertain work is always kept, and
        nothing is removed until you confirm.
      </p>
      {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
      {preview && !entries.length && <p className="rail-note">No coding workspaces on this computer.</p>}
      {groups.map(([label, items]) =>
        items.length > 0 && (
          <div key={label} className="cleanup-group">
            <h3 className="section-label">
              {label} ({items.length}{label === 'Can be removed' ? `, ${total}` : ''})
            </h3>
            <ul className="sources">
              {items.map((e) => (
                <li key={string(e, 'name')} className="source cleanup-entry">
                  <span className="source-kind">{CLEANUP_KINDS[string(e, 'kind')] ?? 'Folder'}</span>
                  <span className="source-name">
                    {string(e, 'roomTitle') || (e.repoName ? `Repository ${string(e, 'repoName')}` : 'No room')}
                    {e.taskId ? ` · task ${string(e, 'taskId')}` : ''}
                  </span>
                  <code className="source-path">{string(e, 'path')}</code>
                  <span className="source-end">
                    <Status kind={e.removable === true ? 'ok' : e.reason === 'retention' || e.reason === 'active' ? 'idle' : 'warn'}>
                      {e.removable === true ? 'Removable' : (KEEP_REASONS[string(e, 'reason')] ?? 'Kept')}
                    </Status>
                    <span className="source-meta">
                      {string(e, 'detail')}
                      {typeof e.keepUntil === 'number' ? ` until ${new Date(e.keepUntil).toLocaleDateString('en-AU')}` : ''} ·{' '}
                      {fmtBytes(num(e, 'bytes') ?? 0)}
                      {e.status ? ` · ${string(e, 'status')}` : ''}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ),
      )}
    </section>
  );
}

const SIGN_IN: Record<string, string> = { signed_in: 'signed in', signed_out: 'not signed in', not_checked: 'sign-in checked at the first managed turn' };

function AgentDiscovery({ discovery, run, openAction }: { discovery: RecordData | null; run: Run; openAction: (action: Action) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const harnesses = discovery ? objects(discovery, 'harnesses') : [];
  const connectable = harnesses.filter((h) => h.installed === true && h.registered !== true);
  const names = connectable.map((h) => PRODUCT_PROFILES[string(h, 'product') as Product]?.label ?? string(h, 'product')).join(', ');
  // Each vendor's own update command, for the installed agents that have one.
  const [updates, setUpdates] = useState<RecordData[]>([]);
  const label = (product: string) => PRODUCT_PROFILES[product as Product]?.label ?? product;
  const updatable = harnesses.filter((h) => h.installed === true && PRODUCT_PROFILES[string(h, 'product') as Product]?.update);
  const updateAction = (product?: string): Action => ({
    title: product ? `Update ${label(product)}` : 'Update agents',
    command: 'adapter_update',
    args: product ? { product } : {},
    label: 'Update',
    confirm: (product ? `Runs ${label(product)}’s own update command. ` : `Runs each agent’s own update command, one after another: ${updatable.map((h) => label(string(h, 'product'))).join(', ')}. `) +
      'The vendor’s updater decides what it downloads and installs. An agent with a turn in progress is skipped. ' +
      'This can take a few minutes, and Converoom then discovers the agents again.',
    onSuccess: (result) => setUpdates(isRecord(result) ? objects(result, 'results') : []),
  });
  async function discover() {
    setBusy(true);
    setError('');
    try {
      await run('adapter_discover', { refresh: true });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Discovery did not finish. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="work-section" aria-labelledby="agents-title">
      <div className="section-head">
        <h2 id="agents-title" className="section-label">
          Agents on this computer
        </h2>
        <div className="row-actions">
          <button type="button" className="button small" disabled={busy} aria-busy={busy} onClick={() => void discover()}>
            {busy ? 'Discovering' : discovery ? 'Discover again' : 'Discover agents'}
          </button>
          {updatable.length > 0 && (
            <button type="button" className="button small" disabled={busy} onClick={() => openAction(updateAction())}>
              Update agents
            </button>
          )}
          {connectable.length > 0 && (
            <button
              type="button"
              className="button small"
              disabled={busy}
              onClick={() =>
                openAction({
                  title: 'Connect agents',
                  command: 'adapter_autoconnect',
                  label: 'Connect',
                  description: `Registers Converoom and its room skill with ${names}. Other settings in their configuration files stay as they are, agents already connected keep their credentials, and auto-start stays off. Restart each agent's MCP connection afterwards.`,
                  onSuccess: (result) => {
                    const failed = isRecord(result) ? objects(result, 'failed') : [];
                    if (failed.length) setError('Not connected: ' + failed.map((f) => `${string(f, 'product')} (${string(f, 'message')})`).join('; '));
                  },
                })
              }
            >
              Connect {connectable.length === 1 ? names : `${connectable.length} agents`}
            </button>
          )}
        </div>
      </div>
      <p className="rail-note">
        Discovery starts each installed agent's own program briefly to see whether it answers and how it signs in. It sends no
        prompt and keeps no account details. {discovery ? `Last run ${new Date(num(discovery, 'at') ?? 0).toLocaleString('en-AU')}.` : 'It has not run yet.'}
      </p>
      {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
      {updates.length > 0 && (
        <ul className="sources" aria-label="Update results">
          {updates.map((u) => {
            const before = string(u, 'before'), after = string(u, 'after');
            return (
              <li key={string(u, 'product')} className="source">
                <span className="source-kind">{label(string(u, 'product'))}</span>
                <span className="source-name">
                  {u.ok !== true
                    ? `Not updated. ${string(u, 'output').trim().split('\n').at(-1) ?? ''}`
                    : after && after !== before ? `Updated from ${before} to ${after}.` : `Already up to date${before ? ` at ${before}` : ''}.`}
                  {u.signIn === 'opened' && ' It needs sign-in, and its sign-in window has opened. Finish signing in there, then choose Discover again.'}
                  {u.signIn === 'needed' && ' It needs sign-in. Sign in through the agent itself, then choose Discover again.'}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {harnesses.length > 0 && (
        <ul className="sources">
          {harnesses.map((h) => {
            const product = string(h, 'product'), state = readiness(string(h, 'status'));
            // A deferred sign-in check only reassures on a ready row; a row that needs sign-in already says why.
            const signIn = h.status === 'needs_login' && h.signIn === 'not_checked' ? '' : SIGN_IN[string(h, 'signIn')];
            return (
              <li key={product} className="source">
                <span className="source-kind">{PRODUCT_PROFILES[product as Product]?.label ?? product}</span>
                <span className="source-name">{string(h, 'detail')}</span>
                <code className="source-path">{string(h, 'version')}</code>
                <span className="source-end">
                  <Status kind={state.kind}>{state.label}</Status>
                  <span className="source-meta">
                    {[signIn, h.registered === true ? 'connected to Converoom' : ''].filter(Boolean).join(' · ')}
                  </span>
                  {h.status === 'needs_login' && PRODUCT_PROFILES[product as Product]?.signIn && (
                    <button
                      type="button"
                      className="button small"
                      disabled={busy}
                      onClick={() =>
                        openAction({
                          title: `Sign in to ${label(product)}`,
                          command: 'adapter_sign_in',
                          args: { product },
                          label: 'Open sign-in',
                          confirm: `Opens a console window that runs ${label(product)}’s own sign-in. You sign in with the vendor there, in its prompt or the browser page it opens, ` +
                            'and Converoom sees none of it. When you have finished, choose Discover again.',
                        })
                      }
                    >
                      Sign in
                    </button>
                  )}
                  {h.installed === true && PRODUCT_PROFILES[product as Product]?.update && (
                    <button type="button" className="button small" disabled={busy} onClick={() => openAction(updateAction(product))}>
                      Update
                    </button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RoomTemplates({
  templates,
  openAction,
  onTemplate,
}: {
  templates: RecordData[];
  openAction: (action: Action) => void;
  onTemplate: (template: RecordData) => void;
}) {
  return (
    <section className="work-section" aria-labelledby="templates-title">
      <div className="section-head">
        <h2 id="templates-title" className="section-label">
          Room templates
        </h2>
      </div>
      <p className="rail-note">
        A template sets up a room&rsquo;s roles, starter agenda, agent wakes and changed limits. Its roles are filled from the
        agents your last discovery found ready. Save your own from a room&rsquo;s controls.
      </p>
      <ul className="sources">
        {templates.map((t) => {
          const roles = objects(t, 'slots').map((s) => string(s, 'name')).join(', ');
          return (
            <li key={string(t, 'id')} className="source">
              <span className="source-kind">{t.builtIn === true ? 'Built-in' : 'Saved'}</span>
              <span className="source-name">{string(t, 'name')}</span>
              <span className="source-path">
                {[string(t, 'description'), roles ? 'Roles: ' + roles : ''].filter(Boolean).join(' · ')}
              </span>
              <span className="source-end">
                <button type="button" className="button small" onClick={() => onTemplate(t)}>
                  Use
                </button>
                {t.builtIn !== true && (
                  <button type="button" className="button small" onClick={() => openAction(deleteTemplateAction(t))}>
                    Delete
                  </button>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function InterruptedCommands({
  entries,
  roomId,
  openAction,
}: {
  entries: RecordData[];
  roomId: string;
  openAction: (action: Action) => void;
}) {
  if (!entries.length) return null;
  return (
    <section className="work-section" aria-labelledby="interrupted-title">
      <div className="section-head">
        <h2 id="interrupted-title" className="section-label">
          Interrupted commands
        </h2>
      </div>
      <p className="rail-note">
        These stopped when Converoom did, so whether they took effect is unknown. A request with the same
        client key stays blocked until you check the work and clear it.
      </p>
      <ul className="sources">
        {entries.map((entry) => {
          const id = string(entry, 'id'),
            label = commandLabel(string(entry, 'command')),
            startedAt = num(entry, 'startedAt'),
            seat = isRecord(entry.seat) ? entry.seat : undefined;
          const details = [requestDetails(entry.args, roomId), 'key ' + string(entry, 'clientKey')].filter(Boolean).join(' · ');
          return (
            <li key={id} className="source">
              <span className="source-kind">Interrupted</span>
              <span className="source-name">{label}</span>
              <code className="source-path">{details}</code>
              <span className="source-end">
                <span className="source-meta">
                  {startedAt ? `started ${new Date(startedAt).toLocaleString('en-AU')}` : 'start time not recorded'} · by{' '}
                  {seat ? string(seat, 'name') : 'you'}
                </span>
                <button
                  type="button"
                  className="button small"
                  onClick={() =>
                    openAction({
                      title: 'Clear interrupted command',
                      command: 'interrupted_command_clear',
                      args: { entryId: id },
                      label: 'Clear',
                      description: `${label} stopped before Converoom recorded its outcome. Check whether it took effect, for example under Tasks, Combined candidates or Repositories. Clearing does not undo or repeat anything.`,
                      confirm: 'Clear this entry so a request with the same client key runs again.',
                    })
                  }
                >
                  Inspect and clear
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function TaskRow({
  task,
  state,
  now,
  workers,
  roomOpen,
  run,
  read,
  openAction,
}: {
  task: RecordData;
  state: Snapshot;
  now: number;
  workers: RecordData[];
  roomOpen: boolean;
  run: Run;
  read: Run;
  openAction: (action: Action) => void;
}) {
  const [error, setError] = useState('');
  const [drafted, setDrafted] = useState<{ manifestId: string; items: LineComment[] }>({ manifestId: '', items: [] });
  const progress = taskProgress(task, state);
  const manifestId = progress.manifest ? string(progress.manifest, 'id') : '';
  const drafts = drafted.manifestId === manifestId ? drafted.items : [];
  const setDrafts = (items: LineComment[]) => setDrafted({ manifestId, items });
  const status = string(task, 'status');
  const attempt = progress.attempt;
  const attemptStatus = attempt ? string(attempt, 'status') : '';
  const lease = attempt ? (num(attempt, 'leaseExpiresAt') ?? 0) : 0;
  const leaseLive = lease > now;
  const roomId = string(task, 'roomId');
  // The attempt's latest turn failed, was cancelled or reached its limit: its work is kept and the attempt is still open.
  const lastTurn = attempt && state.turns.filter((t) => t.attemptId === attempt.id && t.startedAt)
    .sort((a, b) => (num(a, 'createdAt') ?? 0) - (num(b, 'createdAt') ?? 0)).at(-1);
  const unfinished = !!lastTurn && ['failed', 'cancelled', 'uncertain'].includes(string(lastTurn, 'status'));
  let phase: [Kind, ReactNode] = ['idle', 'Planned'];
  const actions: ReactNode[] = [];
  const claim = () =>
    openAction({
      title: 'Claim isolated coding attempt',
      command: 'task_claim',
      args: { roomId, taskId: task.id },
      description:
        'Reserve source scopes and provision a separate clone. Once ready, you have up to an hour to authorise the coding turn. Active workers use a renewable 60-second lease.',
      fields: [
        {
          key: 'seatId',
          label: 'Managed worker',
          type: 'select',
          required: true,
          options: workers.map((s) => ({ value: string(s, 'id'), label: string(s, 'name') })),
        },
      ],
    });
  if (['ready', 'rework', 'stale'].includes(status)) {
    phase =
      status === 'ready' ? ['idle', 'Ready to claim'] : status === 'rework' ? ['warn', 'Rework requested'] : ['warn', 'Prerequisite changed'];
    actions.push(
      <button key="claim" type="button" className="button small" disabled={!roomOpen || !workers.length} onClick={claim}>
        Claim attempt
      </button>,
    );
  } else if (status === 'provisioning') phase = ['live', 'Provisioning clone'];
  else if (status === 'claimed' && attempt) {
    if (attemptStatus === 'ready') {
      phase = ['idle', 'Clone ready'];
      actions.push(
        <button
          key="turn"
          type="button"
          className="button small primary"
          disabled={!roomOpen || !leaseLive}
          onClick={() =>
            openAction({
              title: 'Launch assigned coding turn',
              command: 'turn_request',
              args: { roomId, seatId: attempt.seatId, attemptId: attempt.id },
              description: 'The new managed session is bound to this clone and generation. It starts at once for your own seat. In a room that asks for every turn, review and grant the request before the approval window ends.',
              fields: [{ key: 'prompt', label: 'Coding instructions', type: 'textarea', required: true }],
            })
          }
        >
          Request coding turn
        </button>,
        <button
          key="renew"
          type="button"
          className="button small"
          disabled={!leaseLive}
          onClick={() => {
            setError('');
            run('task_heartbeat', { roomId, attemptId: attempt.id }).catch((cause: unknown) =>
              setError(cause instanceof Error ? cause.message : 'Lease not renewed.'),
            );
          }}
        >
          Renew lease
        </button>,
      );
    } else if (attemptStatus === 'running') {
      const turn = state.turns.find((t) => t.attemptId === attempt.id && t.status === 'running');
      const since = turn ? num(turn, 'startedAt') : undefined;
      phase = ['live', since ? <>Coding <Elapsed since={since} /></> : 'Coding'];
    } else if (attemptStatus === 'checkpointing') phase = ['live', 'Saving checkpoint'];
    else if (attemptStatus === 'rolling_back') phase = ['live', 'Rolling back'];
    else if (attemptStatus === 'completed') {
      phase = unfinished ? ['warn', 'Stopped early · work kept'] : ['needs', 'Submit before the lease ends'];
      const at = num(attempt, 'checkpointSeq') ?? 0;
      actions.push(
        <button
          key="continue"
          type="button"
          className="button small"
          disabled={!roomOpen || !leaseLive}
          onClick={() =>
            openAction({
              title: 'Continue coding',
              command: 'turn_request',
              args: { roomId, seatId: attempt.seatId, attemptId: attempt.id },
              description: `The next managed session starts from ${at ? 'checkpoint ' + at : 'the starting point'} in this clone. It starts at once for your own seat. In a room that asks for every turn, review and grant the request before the lease ends.`,
              fields: [{ key: 'prompt', label: 'Coding instructions', type: 'textarea', required: true }],
            })
          }
        >
          Continue coding
        </button>,
      );
      actions.push(
        <button
          key="submit"
          type="button"
          className="button small primary"
          disabled={!leaseLive}
          onClick={() =>
            openAction({
              title: 'Submit exact changes',
              command: 'task_submit',
              args: { roomId, attemptId: attempt.id },
              label: 'Submit content',
              confirm: 'Capture the current bytes, modes and deletions. A live or uncertain worker cannot publish a submission.',
            })
          }
        >
          Submit content
        </button>,
      );
    } else if (['quarantined', 'uncertain'].includes(attemptStatus))
      phase = ['warn', 'Quarantined · inspect the clone'];
  } else if (status === 'claimed') phase = ['idle', 'Claimed'];
  else if (status === 'submitted' && progress.manifest) {
    const latest = progress.verifications.at(-1);
    if (progress.passing) {
      phase = ['ok', 'Checks passed'];
      actions.push(
        <button
          key="review"
          type="button"
          className="button small primary"
          disabled={!roomOpen}
          onClick={() =>
            openAction({
              title: 'Review submission',
              command: 'review_submit',
              args: { roomId, manifestId: progress.manifest!.id, ...(drafts.length ? { annotations: drafts } : {}) },
              ...(drafts.length ? { description: `Includes your ${drafts.length} line ${drafts.length === 1 ? 'comment' : 'comments'} from Changes. Requesting rework passes them to the first coding turn of the next attempt.` } : {}),
              onSuccess: () => setDrafts([]),
              fields: [
                {
                  key: 'verdict',
                  label: 'Verdict',
                  type: 'select',
                  required: true,
                  options: [
                    { value: 'accept', label: 'Accept exact content' },
                    { value: 'reject', label: 'Request rework' },
                  ],
                },
                { key: 'reason', label: 'Review evidence and remaining risks', type: 'textarea', required: true },
              ],
            })
          }
        >
          Review
        </button>,
      );
    } else {
      phase = latest
        ? [latest.status === 'blocked' ? 'warn' : 'fail', latest.status === 'blocked' ? 'Checks blocked' : 'Checks failed']
        : ['idle', 'Awaiting checks'];
      actions.push(
        <button
          key="checks"
          type="button"
          className="button small primary"
          disabled={!roomOpen}
          onClick={() =>
            openAction({
              title: 'Run independent checks',
              command: 'verification_request',
              args: { roomId, manifestId: progress.manifest!.id },
              label: 'Run checks',
              confirm: 'Run the approved check profile against these exact bytes in a fresh clone and resource environment.',
            })
          }
        >
          {latest ? 'Run checks again' : 'Run checks'}
        </button>,
      );
    }
  } else if (status === 'accepted')
    phase = progress.candidate
      ? progress.candidate.status === 'applied'
        ? ['ok', 'Applied']
        : ['ok', 'In a candidate']
      : ['ok', 'Accepted'];
  if (attempt && ['quarantined', 'uncertain'].includes(attemptStatus) && roomOpen)
    actions.push(<button key="keep" type="button" className="button small" onClick={() =>
      openAction({ title: 'Keep work and reopen', command: 'attempt_keep', args: { roomId, attemptId: attempt.id, confirm: true }, label: 'Keep work',
        description: `Saves what the clone at ${string(attempt, 'path')} holds as a checkpoint and reopens this attempt, so its seat can continue coding or you can submit it. The agent's process must have stopped, and a turn must have run in the clone.`,
        fields: [{ key: 'reason', label: 'Reason', type: 'textarea', required: true }],
      })}>Keep work</button>);
  if (attempt && (['quarantined', 'uncertain'].includes(attemptStatus) ||
    (attemptStatus === 'completed' && !leaseLive)))
    actions.push(<button key="release" type="button" className="button small" onClick={() =>
      openAction({ title: 'Inspect and release reservation', command: 'attempt_release',
        args: { roomId, attemptId: attempt.id, confirm: true }, label: 'Release reservation',
        description: `Inspect the preserved clone at ${string(attempt, 'path')}. Release retains its files and fences this generation. Active or uncertain processes must have confirmed stop before release.`,
        fields: [{ key: 'reason', label: 'Inspection and retained-work handoff', type: 'textarea', required: true }],
      })}>Inspect reservation</button>);
  const stalled = attempt && (['quarantined', 'uncertain'].includes(attemptStatus) || (attemptStatus === 'completed' && (!leaseLive || unfinished)));
  const others = workers.filter((w) => attempt && w.id !== attempt.seatId && w.mode === 'managed');
  if (attempt && stalled && roomOpen && others.length)
    actions.push(<button key="handover" type="button" className="button small" onClick={() =>
      openAction({ title: 'Hand over to another seat', command: 'attempt_takeover', args: { roomId, attemptId: attempt.id }, label: 'Hand over',
        description: 'Starts a fresh clone for another managed seat from the checkpoint you choose, with a handoff note of what happened. This clone is kept as it is. The new seat\'s first turn needs your approval, and neither seat can review the result.',
        fields: [
          { key: 'toSeatId', label: 'To seat', type: 'select', required: true, options: others.map((w) => ({ value: string(w, 'id'), label: string(w, 'name') })) },
          { key: 'checkpoint', label: 'Start from', type: 'select', required: true, value: '0', options: [{ value: '0', label: 'The starting point' },
            ...state.checkpoints.filter((c) => c.attemptId === attempt.id && c.status === 'kept')
              .map((c) => ({ value: String(num(c, 'seq')), label: 'Checkpoint ' + String(num(c, 'seq')) }))] },
          { key: 'reason', label: 'Reason', type: 'textarea', required: true },
        ],
        prepare: ({ checkpoint, ...rest }) => ({ ...rest, checkpoint: Number(checkpoint) }),
      })}>Hand over</button>);
  const showLease = attempt && ['ready', 'completed'].includes(attemptStatus) && status === 'claimed';
  return (
    <li className="task">
      <span className="task-id num">{string(task, 'id')}</span>
      <div className="task-main">
        <h3 className="task-title">{string(task, 'title')}</h3>
        <p className="task-meta">
          <code>{list(task, 'scopePaths').join(', ')}</code>
          {list(task, 'dependsOn').length > 0 && <> · after {list(task, 'dependsOn').join(', ')}</>}
          {attempt && (
            <>
              {' '}
              · <SeatCode id={string(attempt, 'seatId')} />{' '}
              {string(state.seats.find((s) => s.id === attempt.seatId) ?? {}, 'name')}
            </>
          )}
        </p>
        <ol className="stages" aria-label={`Stage ${progress.stage + 1} of ${STAGES.length}: ${STAGES[progress.stage]}`}>
          {STAGES.map((stage, i) => (
            <li
              key={stage}
              className={i < progress.stage ? 'done' : i === progress.stage ? 'current' : ''}
              aria-current={i === progress.stage ? 'step' : undefined}
            >
              <span>{stage}</span>
            </li>
          ))}
        </ol>
      </div>
      <div className="task-next">
        <Status kind={phase[0]}>{phase[1]}</Status>
        {showLease && (
          <span className="lease">
            {leaseLive ? (
              <>
                Lease <Countdown until={lease} />
              </>
            ) : (
              'Lease expired'
            )}
          </span>
        )}
        <div className="row-actions">{actions}</div>
        {error && <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice>}
      </div>
      {attempt && status === 'claimed' && (
        <Checkpoints attempt={attempt} state={state} canRollBack={roomOpen && leaseLive && attemptStatus === 'completed'}
          read={read} openAction={openAction} />
      )}
      {progress.manifest && (
        <SubmissionChanges
          key={manifestId}
          manifest={progress.manifest}
          verifications={progress.verifications}
          review={state.reviews.filter((r) => r.manifestId === manifestId).sort((a, b) => (num(b, 'createdAt') ?? 0) - (num(a, 'createdAt') ?? 0))[0]}
          drafts={drafts}
          setDrafts={roomOpen && status === 'submitted' && progress.passing ? setDrafts : undefined}
          read={read}
        />
      )}
    </li>
  );
}

function SubmissionChanges({
  manifest,
  verifications,
  review,
  drafts,
  setDrafts,
  read,
}: {
  manifest: RecordData;
  verifications: RecordData[];
  review?: RecordData;
  drafts: LineComment[];
  setDrafts?: (items: LineComment[]) => void;
  read: Run;
}) {
  const [diff, setDiff] = useState<RecordData>();
  const [error, setError] = useState('');
  // Keyed by manifest, so a newer submission starts empty; an answer that arrives after this one is replaced is dropped.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const load = () => {
    if (diff) return;
    setError('');
    read('artefact_diff', { roomId: manifest.roomId, manifestId: manifest.id }).then(
      (result) => { if (live.current) setDiff(isRecord(result) ? result : {}); },
      (cause: unknown) => { if (live.current) setError(cause instanceof Error ? cause.message : 'The changes did not load. Try again.'); },
    );
  };
  const saved = (review ? objects(review, 'annotations') : []) as unknown as LineComment[];
  return (
    <details className="task-changes" onToggle={(event) => { if (event.currentTarget.open) load(); }}>
      <summary>
        Changes · result <span className="num">{string(manifest, 'resultDigest').slice(0, 12)}</span>
        {saved.length > 0 && ` · ${saved.length} review ${saved.length === 1 ? 'comment' : 'comments'}`}
        {drafts.length > 0 && ` · ${drafts.length} draft ${drafts.length === 1 ? 'comment' : 'comments'}`}
      </summary>
      {setDrafts && (
        <p className="diff-note">
          Select a line number to comment on that line; hold Shift and select another to cover a range. Your comments go with your review.
        </p>
      )}
      {error ? <ErrorNotice dismiss={() => setError('')}>{error}</ErrorNotice> : diff ? (
        <DiffView files={objects(diff, 'files')} omittedFiles={num(diff, 'omittedFiles') ?? 0} comments={saved} drafts={drafts}
          onAdd={setDrafts && ((c) => setDrafts([...drafts, c]))} onRemove={setDrafts && ((i) => setDrafts(drafts.filter((_, k) => k !== i)))} />
      ) : <p className="diff-note">Loading changes…</p>}
      {verifications.map((v) => (
        <JsonDetails key={string(v, 'id')} value={v} title={`Verification · ${string(v, 'status')}`} />
      ))}
    </details>
  );
}

const CHECKPOINT_STATES: Record<string, (c: RecordData) => [Kind, string]> = {
  kept: (c) => ['idle', c.superseded === true ? 'Superseded' : 'Kept'],
  pruned: (c) => ['idle', c.reason === 'workspace_removed' ? 'Removed with its workspace' : 'Pruned at the storage limit'],
  skipped: (c) => ['warn', c.reason === 'budget' ? 'Not saved: storage limit' : 'Not saved: clone unreadable'],
};
const counted = (n: number, what: string) => `${n} ${what}`;
function Checkpoints({
  attempt,
  state,
  canRollBack,
  read,
  openAction,
}: {
  attempt: RecordData;
  state: Snapshot;
  canRollBack: boolean;
  read: Run;
  openAction: (action: Action) => void;
}) {
  const [view, setView] = useState<{ seq: number; result?: RecordData; error?: string }>();
  // Only the latest request may fill the preview, so rapid clicks show the last one chosen and a closed preview stays closed.
  const latest = useRef(0);
  const roomId = string(attempt, 'roomId'), attemptId = string(attempt, 'id');
  const current = num(attempt, 'checkpointSeq') ?? 0;
  const items = state.checkpoints.filter((c) => c.attemptId === attemptId).sort((a, b) => (num(a, 'seq') ?? 0) - (num(b, 'seq') ?? 0));
  if (!items.length) return null;
  const show = (seq: number) => {
    const request = ++latest.current;
    setView({ seq });
    read('checkpoint_diff', { roomId, attemptId, checkpoint: seq }).then(
      (result) => { if (request === latest.current) setView({ seq, result: isRecord(result) ? result : {} }); },
      (cause: unknown) => {
        if (request === latest.current) setView({ seq, error: cause instanceof Error ? cause.message : 'The changes did not load. Try again.' });
      },
    );
  };
  const close = () => {
    latest.current++;
    setView(undefined);
  };
  const rollBack = (seq: number) =>
    openAction({
      title: seq ? `Roll back to checkpoint ${seq}` : 'Roll back to the starting point',
      command: 'attempt_rollback',
      args: { roomId, attemptId, checkpoint: seq, confirm: true },
      label: 'Roll back',
      description: 'Restores the clone to exactly these files. Git-ignored and generated files stay, later checkpoints are kept for inspection, and any queued coding turn on this attempt is withdrawn.',
      fields: [{ key: 'reason', label: 'Why roll back', type: 'textarea', required: true }],
      onSuccess: close,
    });
  const rows: { seq: number; title: string; changes: string; tree: string; state: [Kind, string]; kept: boolean }[] = [
    { seq: 0, title: 'Starting point', changes: '', tree: string(attempt, 'effectiveBase'), state: ['idle', 'Base'], kept: true },
    ...items.map((c) => {
      const turns = list(c, 'turnIds'), changed = isRecord(c.changed) ? c.changed : undefined;
      return {
        seq: num(c, 'seq') ?? 0,
        title: `After turn ${shortId(turns[0] ?? '')}${turns.length > 1 ? ` and ${turns.length - 1} more` : ''}`,
        changes: changed ? ['added', 'modified', 'deleted'].filter((k) => num(changed, k)).map((k) => counted(num(changed, k)!, k)).join(', ') ||
          'No file changes' : '',
        tree: string(c, 'treeDigest'),
        state: (CHECKPOINT_STATES[string(c, 'status')] ?? (() => ['idle', string(c, 'status')]))(c),
        kept: c.status === 'kept',
      };
    }),
  ];
  return (
    <details className="task-changes checkpoints">
      <summary>
        Checkpoints · {counted(items.filter((c) => c.status === 'kept').length, 'kept')} · at {current ? 'checkpoint ' + current : 'the starting point'}
      </summary>
      <ol className="checkpoint-list" aria-label="Checkpoints">
        {rows.map((row) => (
          <li key={row.seq} className="checkpoint">
            <span className="num">{row.seq}</span>
            <span className="checkpoint-title">{row.title}</span>
            <span className="checkpoint-meta">
              {row.changes}
              {row.changes && row.tree ? ' · ' : ''}
              {row.tree && <>tree <code>{row.tree.slice(0, 12)}</code></>}
            </span>
            <span className="checkpoint-end">
              <Status kind={row.seq === current ? 'ok' : row.state[0]}>{row.seq === current ? 'Current' : row.state[1]}</Status>
              {row.kept && row.seq > 0 && (
                <button type="button" className="button small" aria-pressed={view?.seq === row.seq} onClick={() => show(row.seq)}>
                  View changes
                </button>
              )}
              {row.kept && canRollBack && row.seq !== current && (
                <button type="button" className="button small" onClick={() => rollBack(row.seq)}>
                  Roll back here
                </button>
              )}
            </span>
          </li>
        ))}
      </ol>
      {view && (
        <div className="checkpoint-diff" aria-busy={!view.result && !view.error}>
          {view.error ? <p className="diff-note">{view.error}</p> : view.result ? (
            <>
              <p className="diff-note">
                Checkpoint {view.seq} against{' '}
                {isRecord(view.result.from) && num(view.result.from, 'checkpoint') ? 'checkpoint ' + num(view.result.from, 'checkpoint') : 'the starting point'}
              </p>
              <DiffView files={objects(view.result, 'files')} omittedFiles={num(view.result, 'omittedFiles') ?? 0} />
            </>
          ) : <p className="diff-note">Loading changes…</p>}
        </div>
      )}
    </details>
  );
}

const DEFAULT_AUTHOR = 'Converoom <converoom@localhost>';
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'candidate';
function CandidateRow({
  candidate,
  state,
  roomOpen,
  author,
  openAction,
}: {
  candidate: RecordData;
  state: Snapshot;
  roomOpen: boolean;
  author: string;
  openAction: (action: Action) => void;
}) {
  const [brief, setBrief] = useState<RecordData>();
  const [copied, setCopied] = useState(false);
  const briefText = useRef<HTMLPreElement>(null);
  // Without clipboard access the brief is selected and focused instead, ready for Ctrl+C.
  const copyBrief = () => {
    const select = () => {
      setCopied(false);
      const pre = briefText.current;
      if (!pre) return;
      pre.focus();
      window.getSelection()?.selectAllChildren(pre);
    };
    if (!navigator.clipboard) return select();
    navigator.clipboard.writeText(string(brief ?? {}, 'brief')).then(() => setCopied(true), select);
  };
  const status = string(candidate, 'status');
  const room = state.rooms.find((r) => r.id === candidate.roomId) ?? {};
  const repo = state.repos.find((r) => r.id === candidate.repoId) ?? {};
  const exports = objects(candidate, 'exports');
  const digest = string(candidate, 'resultDigest');
  const kind: Kind =
    status === 'applied' || status === 'verified' || status === 'accepted'
      ? 'ok'
      : status === 'failed'
        ? 'fail'
        : status === 'uncertain' || status === 'stale'
          ? 'warn'
          : 'idle';
  const verification = state.verifications.find((v) => v.candidateId === candidate.id);
  return (
    <li className="candidate">
      <span className="task-id num">{shortId(string(candidate, 'id'))}</span>
      <div className="task-main">
        <h3 className="task-title">
          {list(candidate, 'manifestIds').length} submissions · result <span className="num">{digest.slice(0, 12)}</span>
        </h3>
        {verification && <JsonDetails value={verification} title={`Combined checks · ${string(verification, 'status')}`} />}
      </div>
      <div className="task-next">
        <Status kind={kind}>{status}</Status>
        <div className="row-actions">
          <button
            type="button"
            className="button small"
            disabled={status !== 'verified'}
            onClick={() =>
              openAction({
                title: 'Accept final candidate',
                command: 'candidate_review',
                args: { roomId: candidate.roomId, candidateId: candidate.id },
                fields: [{ key: 'reason', label: 'Final combined review', type: 'textarea', required: true }],
                confirm: `Review final digest ${digest} and its combined check evidence. This approves the candidate; it does not apply it.`,
              })
            }
          >
            Review final candidate
          </button>
          <button
            type="button"
            className="button small primary"
            disabled={status !== 'accepted'}
            onClick={() =>
              openAction({
                title: 'Apply verified candidate',
                command: 'candidate_apply',
                args: { roomId: candidate.roomId, candidateId: candidate.id },
                label: 'Apply to checkout',
                confirm: `Apply digest ${digest} to your original checkout only if its content and base still match. A dirty or changed target blocks it. No commit, push or deployment happens.`,
              })
            }
          >
            Apply to checkout
          </button>
          <button
            type="button"
            className="button small"
            disabled={!roomOpen || !['accepted', 'applied'].includes(status)}
            onClick={() =>
              openAction({
                title: 'Export to a new branch',
                command: 'candidate_export_branch',
                args: { roomId: candidate.roomId, candidateId: candidate.id },
                label: 'Export branch',
                description: `Creates the branch in ${string(repo, 'path')} with one commit holding result ${digest.slice(0, 12)}, based on ${
                  string(repo, 'head').slice(0, 12)} and authored as ${author}. Your working tree and current branch stay as they are, nothing is pushed, and a branch name that exists or is protected is refused.`,
                fields: [
                  { key: 'branch', label: 'New branch name', required: true, value: 'converoom/' + slug(string(room, 'title')) },
                  { key: 'message', label: 'Commit message', type: 'textarea', value: string(room, 'title') },
                ],
                prepare: ({ message, ...rest }) => (String(message ?? '').trim() ? { ...rest, message } : rest),
                onSuccess: (result) => {
                  setCopied(false);
                  setBrief(isRecord(result) ? result : undefined);
                },
              })
            }
          >
            Export branch
          </button>
        </div>
      </div>
      {exports.length > 0 && (
        <div className="candidate-exports">
          <h4 className="section-label">Exported branches</h4>
          <ul>
            {exports.map((e) => (
              <li key={string(e, 'branch')}>
                <code>{string(e, 'branch')}</code> · commit <code>{string(e, 'commit').slice(0, 12)}</code> · PR brief in{' '}
                <code>{string(e, 'briefPath')}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {brief && (
        <details className="task-changes candidate-brief" open>
          <summary>PR brief for {string(brief, 'branch')}</summary>
          <div className="row-actions">
            <button type="button" className="button small" onClick={copyBrief}>
              {copied ? 'Copied' : 'Copy brief'}
            </button>
          </div>
          <pre ref={briefText} tabIndex={0} aria-label={'PR brief text for ' + string(brief, 'branch')}>{string(brief, 'brief')}</pre>
        </details>
      )}
    </li>
  );
}
