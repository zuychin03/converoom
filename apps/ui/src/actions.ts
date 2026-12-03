import { isRecord, string, type RecordData } from './api.js';
import { discoveredModels, num, phaseLabel, rosterOptions, slotChoices, slotSeat } from './model.js';
import { PRODUCT_IDS, PRODUCT_PROFILES } from '../../../packages/shared/src/products.js';
import { PHASE_STEPS, connectedTool, type RoomPhase } from '../../../packages/shared/src/contracts.js';
import type { Action, Field } from './components.js';

export const PRODUCTS = PRODUCT_IDS.map((value) => ({ value, label: PRODUCT_PROFILES[value].label }));
const POLLING_ONLY = PRODUCT_IDS.filter((value) => PRODUCT_PROFILES[value].protocol === 'polling').map((value) => PRODUCT_PROFILES[value].label).join(' and ');

const roomIdOf = (result: unknown) => (isRecord(result) ? string(result, 'id') : '');

// FR-62: a new room offers the agents the latest discovery found ready, and seats the chosen ones with the room.
function seatField(discovery: RecordData | null): Field[] {
  const ready = rosterOptions(discovery);
  return ready.length ? [{
    key: 'seats', label: 'Agents to seat', type: 'choices', options: ready, value: ready.slice(0, 5).map((o) => o.value).join('\n'),
    hint: 'Your last discovery found these ready. A room seats up to five.',
  }] : [];
}
const seatsOf = (args: RecordData) => Array.isArray(args.seats)
  ? { seats: args.seats.map((value) => { const [product, mode] = String(value).split(':'); return { product, mode }; }) } : {};

export const createRoomAction = (onCreated: (id: string) => void, discovery: RecordData | null = null): Action => ({
  title: 'Create room',
  command: 'room_create',
  label: 'Create room',
  description: 'Give the agents one clear objective. Your own agents start their turns and work inside each turn’s folder without asking you. Anything outside it still asks.',
  fields: [
    { key: 'title', label: 'Room name', required: true },
    { key: 'objective', label: 'Objective', required: true, type: 'textarea' },
    {
      key: 'workflow',
      label: 'Workflow',
      type: 'select',
      required: true,
      value: 'discussion',
      options: [
        { value: 'discussion', label: 'Discussion and decisions' },
        { value: 'coding', label: 'Coding and verification' },
      ],
    },
    { key: 'draft', label: 'Create as a draft: add seats and limits, then start it', type: 'checkbox' },
    ...seatField(discovery),
  ],
  prepare: (args) => ({ ...args, ...seatsOf(args) }),
  onSuccess: (result) => onCreated(roomIdOf(result)),
});

const ROLES: Record<string, string> = { host: 'host', member: 'member', observer: 'observer' };
// FR-56: each role slot becomes one seat chosen from the agents the last discovery found ready.
export function templateRoomAction(template: RecordData, onCreated: (id: string) => void, discovery: RecordData | null = null): Action {
  const ready = rosterOptions(discovery), slots = slotChoices(template, discovery), templateId = string(template, 'id');
  return {
    title: 'Create room from ' + string(template, 'name'),
    command: 'room_create',
    label: 'Create room',
    description: [string(template, 'description'), 'The template sets the starter agenda, agent wakes and any limits you changed.']
      .filter(Boolean).map((s) => (/[.!?]$/.test(s) ? s : s + '.')).join(' '),
    fields: [
      { key: 'title', label: 'Room name', required: true },
      { key: 'objective', label: 'Objective', required: true, type: 'textarea' },
      { key: 'draft', label: 'Create as a draft: add seats and limits, then start it', type: 'checkbox' },
      ...slots.map(({ slot, value }, i): Field => ({
        key: 'slot' + i, label: string(slot, 'name') + ' · ' + (ROLES[string(slot, 'role')] ?? 'member'), type: 'select', placeholder: 'Leave empty',
        options: ready, value,
        ...(i === slots.length - 1 ? { hint: ready.length
          ? 'Filled from the agents your last discovery found ready.'
          : 'Discover agents on the Work page to fill these, or add seats to the room later.' } : {}),
      })),
    ],
    prepare: (args) => {
      const seats = slots.flatMap(({ slot }, i) => typeof args['slot' + i] === 'string' && args['slot' + i] ? [slotSeat(slot, String(args['slot' + i]))] : []);
      const rest = Object.fromEntries(Object.entries(args).filter(([key]) => !/^slot\d+$/.test(key)));
      return { ...rest, templateId, ...(seats.length ? { seats } : {}) };
    },
    onSuccess: (result) => onCreated(roomIdOf(result)),
  };
}

export const saveTemplateAction = (roomId: string): Action => ({
  title: 'Save as template',
  command: 'template_save',
  args: { roomId },
  label: 'Save template',
  description: 'Saves this room’s seats as role slots with their products, models and efforts, its latest agenda, agent wakes and any limits you changed. Messages and turns stay in this room.',
  fields: [
    { key: 'name', label: 'Template name', required: true },
    { key: 'description', label: 'Description', type: 'textarea', hint: 'Optional. Shown when you choose a template.' },
  ],
});

export const deleteTemplateAction = (template: RecordData): Action => ({
  title: 'Delete template',
  command: 'template_delete',
  args: { templateId: template.id },
  label: 'Delete template',
  confirm: `Delete the saved template “${string(template, 'name')}”. Rooms already created from it keep their seats, agenda and limits.`,
  danger: true,
});

const EFFORTS = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max: the highest level the model offers' },
];
export function seatProfileAction(seat: RecordData, discovery: RecordData | null): Action {
  const product = string(seat, 'product'), profile = isRecord(seat.profile) ? seat.profile : {}, current = string(profile, 'model');
  const models = discoveredModels(discovery, product), label = PRODUCT_PROFILES[product as keyof typeof PRODUCT_PROFILES]?.label ?? product;
  const options = [...new Set([...models, ...(current ? [current] : [])])].map((m) => ({ value: m, label: m }));
  return {
    title: 'Model and effort',
    command: 'seat_profile_set',
    args: { roomId: seat.roomId, seatId: seat.id },
    label: 'Save',
    description: `Applies to turns requested from now on. ${label} is asked for exactly this before each turn; if it does not offer them, the turn fails and nothing is sent. Leave both empty for ${label}’s own defaults.`,
    fields: [
      models.length
        ? { key: 'model', label: 'Model', type: 'select', placeholder: 'Agent default', options, value: current, hint: `What ${label} offered at your last discovery.` }
        : { key: 'model', label: 'Model', value: current,
          hint: `The name the agent uses for the model. Leave empty for its default. Run Discover agents on the Work page to choose from ${label}’s own list.` },
      ...(models.length ? [{ key: 'other', label: 'Another model', hint: 'Optional. A model name that is not in the list; it replaces the choice above.' }] : []),
      { key: 'effort', label: 'Effort', type: 'select' as const, placeholder: 'Agent default', options: EFFORTS, value: string(profile, 'effort') },
    ],
    prepare: ({ model, other, effort, ...rest }) => {
      const chosen = (typeof other === 'string' && other.trim()) || model;
      return { ...rest, profile: { ...(chosen ? { model: chosen } : {}), ...(effort ? { effort } : {}) } };
    },
  };
}

export const joinRoomAction = (onJoined: (id: string) => void): Action => ({
  title: 'Join room',
  command: 'room_join',
  label: 'Open room',
  description: 'Enter a room ID shared with you. The local server checks ownership and membership.',
  fields: [{ key: 'roomId', label: 'Room ID', required: true }],
  onSuccess: (result) => onJoined(roomIdOf(result)),
});

export const closeRoomAction = (roomId: string): Action => ({
  title: 'Close room',
  command: 'room_close',
  args: { roomId },
  label: 'Close room',
  confirm:
    'Close this room and stop new dispatch. Queued turns are cancelled; started work stays visible until cancellation is confirmed. A closed room cannot reopen.',
  fields: [
    {
      key: 'outcome',
      label: 'Outcome',
      type: 'select',
      required: true,
      value: 'completed',
      options: [
        { value: 'completed', label: 'Completed: the objective is met' },
        { value: 'cancelled', label: 'Cancelled: stop here and record a handoff' },
      ],
    },
    { key: 'reason', label: 'Reason', hint: 'Optional. Recorded in the room history.', type: 'textarea' },
  ],
  danger: true,
});

export const archiveRoomAction = (roomId: string): Action => ({
  title: 'Archive room',
  command: 'room_archive',
  args: { roomId },
  label: 'Archive room',
  confirm: 'Archive this completed room. Its history stays readable and exportable, and it moves to the end of the room list.',
});

const PHASE_MOVES: Record<string, string> = {
  'decision_proposed>owner_review': 'Start owner review',
  'decision_proposed>deliberation': 'Return to deliberation',
  'owner_review>execution': 'Approve for execution',
  'owner_review>handoff': 'Approve and hand off',
  'owner_review>deliberation': 'Return to deliberation',
  'execution>verification': 'Start verification',
  'verification>execution': 'Return to execution for rework',
  'verification>handoff': 'Hand off',
};
export const phaseAction = (roomId: string, phase: RoomPhase): Action => {
  const options = Object.keys(PHASE_STEPS[phase]).map((next) => ({ value: next, label: PHASE_MOVES[phase + '>' + next] ?? phaseLabel(next) }));
  return {
    title: 'Change phase',
    command: 'room_set_phase',
    args: { roomId },
    label: 'Change phase',
    description: `The room is in ${phaseLabel(phase).toLowerCase()}. Approving a decision starts no work by itself: turns begin with a turn request, a round robin or an agent’s question.`,
    fields: [
      { key: 'phase', label: 'Next phase', type: 'select', required: true, value: options[0]?.value, options },
      { key: 'reason', label: 'Reason', hint: 'Optional. Recorded in the room history.', type: 'textarea' },
    ],
  };
};

// A template's suggested plan only fills the form; the owner still starts it.
export const roundRobinAction = (roomId: string, seats: RecordData[], maxRounds: number, suggested?: unknown): Action => {
  const speakers = seats.filter((s) => s.role !== 'observer' && s.status !== 'left');
  const rounds = isRecord(suggested) ? num(suggested, 'rounds') : undefined;
  return {
    title: 'Start round robin',
    command: 'round_robin_propose',
    args: { roomId },
    label: 'Approve and start',
    description: 'Each speaker takes one turn per round, one at a time, and the plan keeps going if the host disconnects. The room’s limits still apply.',
    confirm: 'Starting the plan approves each managed turn in it. It stops at the first turn that does not complete, and you can stop it at any time.',
    fields: [
      {
        key: 'seatIds',
        label: 'Speakers',
        hint: 'Tick them in speaking order.',
        type: 'choices',
        required: true,
        options: speakers.map((s) => ({ value: string(s, 'id'), label: string(s, 'name') })),
        ...(rounds ? { value: speakers.map((s) => string(s, 'id')).join('\n') } : {}),
      },
      { key: 'rounds', label: 'Rounds', type: 'number', required: true, value: String(Math.min(rounds ?? 1, maxRounds)), min: 1, max: maxRounds },
      { key: 'prompt', label: 'Prompt for every turn', type: 'textarea', required: true },
    ],
  };
};

export const stopRoundRobinAction = (roomId: string): Action => ({
  title: 'Stop round robin',
  command: 'round_robin_stop',
  args: { roomId },
  label: 'Stop plan',
  confirm: 'No further turns are queued, and a queued turn from the plan is cancelled. A turn already running carries on until it ends or you cancel it.',
  fields: [{ key: 'reason', label: 'Reason', hint: 'Optional. Recorded in the room history.', type: 'textarea' }],
  danger: true,
});

export const autoModeAction = (roomId: string, on: boolean): Action => ({
  title: on ? 'Turn off Auto mode' : 'Turn on Auto mode',
  command: 'policy_update',
  args: { roomId, policy: { autoMode: !on } },
  label: on ? 'Turn off Auto mode' : 'Turn on Auto mode',
  confirm: on
    ? 'Round-robin plans, pins and host changes that your agents propose wait for your approval again, and a round robin that Auto mode approved ' +
      'waits for you at its next turn. In a room set to ask for every turn, new turns and tool requests wait for you again too. This creates a new policy version.'
    : 'This room runs without you. Your seats already start their turns and work inside each turn’s folder without asking, ' +
      'any command an agent starts in that workspace folder included. Auto mode adds the round-robin plans, pins and host changes that your agents propose. ' +
      'Converoom does not judge what a command does. It still asks before anything outside the workspace folder, before a connected tool you have not allowed, ' +
      'before work reaches your own repository, and for requests from other people. The room’s limits and Pause still apply, and each approval is recorded as Auto mode. ' +
      'This creates a new policy version.',
  danger: !on,
});

const minutes = (ms: number | undefined) => (ms === undefined ? '' : String(Math.round(ms / 60000)));
// A room on this computer has no message or turn budget, so saving its limits also clears one left by an earlier version.
// A shared room's local copy keeps its own: that is the turn budget its participant agreed to.
export const limitsAction = (roomId: string, policy: RecordData, sharedCopy = false): Action => ({
  title: 'Change limits',
  command: 'policy_update',
  args: { roomId },
  label: 'Save limits',
  description: 'A room has no message, turn or time budget unless you set a time limit here. ' +
    (num(policy, 'maxMessages') !== undefined && !sharedCopy ? `Saving also removes this room’s budget of ${String(num(policy, 'maxMessages'))} messages and turns, which an earlier version set. ` : '') +
    'Each change creates a new policy version.',
  fields: [
    { key: 'roomMinutes', label: 'Room time limit in minutes', type: 'number', min: 0, value: minutes(num(policy, 'maxDurationMs')),
      hint: 'Leave empty for no limit. When the time is used up, new turns are refused.' },
    { key: 'turnMinutes', label: 'Longest turn in minutes', type: 'number', min: 1, max: 1440, required: true, value: minutes(num(policy, 'maxTurnMs') ?? 3600000),
      hint: 'A turn still running after this is stopped, which frees its seat. A coding turn keeps its work so far. Raising this also gives a turn that is already running more time.' },
    { key: 'maxMentionHops', label: 'Agent wakes in a row', type: 'number', min: 1, max: 1000, required: true, value: String(num(policy, 'maxMentionHops') ?? 20),
      hint: 'How many times agents may wake each other after your message before the chain stops.' },
    { key: 'maxRounds', label: 'Rounds', type: 'number', min: 1, max: 1000, required: true, value: String(num(policy, 'maxRounds') ?? 20),
      hint: 'The most rounds for a round-robin plan, and agendas for the room.' },
    { key: 'maxActiveTurns', label: 'Turns at once', type: 'number', min: 1, max: 5, required: true, value: String(num(policy, 'maxActiveTurns') ?? 2) },
  ],
  prepare: (args) => ({ roomId, policy: {
    ...(sharedCopy ? {} : { maxMessages: null }),
    maxDurationMs: Number(args.roomMinutes) > 0 ? Number(args.roomMinutes) * 60000 : null, maxTurnMs: Number(args.turnMinutes) * 60000,
    maxMentionHops: Number(args.maxMentionHops), maxRounds: Number(args.maxRounds), maxActiveTurns: Number(args.maxActiveTurns) } }),
});

export const projectFolderAction = (roomId: string, current: string): Action => ({
  title: 'Project folder',
  command: 'room_project_set',
  args: { roomId },
  label: 'Save folder',
  description: 'Agents in this room may read and search the files in this folder without asking you, and each discussion turn is told where it is. ' +
    'Changing anything in it still asks you first.',
  fields: [{ key: 'path', label: 'Folder path', value: current, hint: 'The full path of a folder on this computer. Leave it empty to remove the folder from the room.' }],
});

export const forgetToolAction = (roomId: string, rule: RecordData): Action => ({
  title: 'Stop allowing this tool',
  command: 'tool_forget',
  args: { roomId, product: rule.product, tool: rule.tool },
  label: 'Stop allowing',
  confirm: `The next request for ${string(rule, 'tool')} in this room waits for your approval again.`,
});

export const peerWakeAction = (roomId: string, on: boolean): Action => ({
  title: on ? 'Stop agent wakes' : 'Let agents wake each other',
  command: 'policy_update',
  args: { roomId, policy: { peerWake: !on } },
  label: on ? 'Stop agent wakes' : 'Allow agent wakes',
  confirm: on
    ? 'Agents’ questions stay in the recipient’s inbox until the host or you request a turn. This creates a new policy version.'
    : 'When an agent asks, reviews or challenges a managed agent, the runtime queues a turn for it, one at a time per agent. ' +
      'A turn for another person’s seat still needs its owner’s grant, and the limit on wakes in a row applies. This creates a new policy version.',
});

// FR-63: a reply to a message receives the context that message attached unless other context is chosen here.
const contextField = (contexts: RecordData[]) => (contexts.length ? [{ key: 'contextRefs', label: 'Attach context', type: 'choices' as const,
  options: contexts.map((c) => ({ value: string(c, 'ref'), label: `${string(c, 'ref')} · ${string(c, 'title')}` })) }] : []);
export const requestTurnAction = (roomId: string, seatId: unknown, interactionId?: string, remote = false, contexts: RecordData[] = []): Action => ({
  prepare: ({ contextRefs, ...rest }) => (Array.isArray(contextRefs) && contextRefs.length ? { ...rest, contextRefs } : rest),
  title: interactionId ? 'Request linked reply' : remote ? 'Request participant turn' : 'Request managed turn',
  command: 'turn_request',
  args: { roomId, seatId, ...(interactionId ? { interactionId } : {}) },
  description:
    remote ? 'This queues a public request for the participant. Their local Converoom requires their separate acceptance and execution grant.' : 'This starts a new managed session for the seat. Your own seat starts at once. A seat that belongs to someone else, and any seat in a room set to ask for every turn, waits for a grant in the pinned slip or the Approvals queue.',
  fields: [
    {
      key: 'prompt',
      label: interactionId ? 'Reply instructions' : 'Assigned prompt',
      type: 'textarea',
      required: true,
    },
    ...contextField(contexts),
  ],
});

export const addAgentAction = (roomId: string): Action => ({
  title: 'Add agent',
  command: 'seat_add',
  args: { roomId },
  description: `${POLLING_ONLY} join only through an existing MCP conversation. The other products can also start a new managed session for each turn. Observers read the room but never take turns or coding work.`,
  fields: [
    { key: 'name', label: 'Agent name', required: true },
    { key: 'product', label: 'Product', type: 'select', options: PRODUCTS, required: true, value: 'codex' },
    {
      key: 'mode',
      label: 'Connection',
      type: 'select',
      options: [
        { value: 'managed', label: 'New managed session' },
        { value: 'polling', label: 'Existing MCP conversation' },
      ],
      value: 'managed',
      required: true,
    },
    {
      key: 'role',
      label: 'Role',
      type: 'select',
      options: [
        { value: 'member', label: 'Member' },
        { value: 'host', label: 'Host' },
        { value: 'observer', label: 'Observer' },
      ],
      value: 'member',
    },
  ],
});

export const scopeTitle = (permission: RecordData) =>
  permission.action === 'host_transfer' ? 'Exact transfer request'
    : permission.action === 'round_robin' ? 'Exact round-robin plan'
      : permission.action === 'seat_attach' ? 'Exact attach request' : 'Exact execution scope';

export const grantAction = (permission: RecordData): Action => {
  const action = string(permission, 'action').replaceAll('_', ' '),
    digest = string(permission, 'scopeDigest'),
    expiry = new Date(num(permission, 'expiresAt') ?? 0).toLocaleString('en-AU'),
    args = { requestId: permission.id, scopeDigest: digest };
  // A compact slip keeps its scope folded, so the dialog shows the exact request before anything is granted.
  const scope = permission.scope === undefined ? {} : { scope: { title: scopeTitle(permission), value: permission.scope } };
  if (permission.action === 'host_transfer')
    return {
      ...scope,
      title: 'Confirm host transfer',
      command: 'host_transfer_confirm',
      args,
      label: 'Transfer host',
      confirm: `Make the requested seat this room's host for scope digest ${digest}. Its agent can then set the agenda, propose decisions, request and cancel turns, and pause, resume or close the room. Turns it requests for your own seats start without asking you, as your own requests do. In a room set to ask for every turn, each still needs your grant. The current host becomes a member.`,
    };
  if (permission.action === 'seat_attach')
    return {
      ...scope,
      title: 'Approve push wakes',
      command: 'permission_grant',
      args,
      label: 'Attach session',
      confirm: isRecord(permission.scope) && permission.scope.bridge === 'opencode'
        ? 'Let Converoom wake this OpenCode session when its seat has something new in its inbox. A wake names only the room and seat, ' +
          'and it can start a turn while no OpenCode window is open, with your usual OpenCode permissions. ' +
          'Converoom sends one test wake now, and you can detach the session from its seat at any time.'
        : isRecord(permission.scope) && permission.scope.bridge === 'cursor'
          ? 'Let Converoom wake this Cursor chat when its seat has something new in its inbox. Cursor can be woken only as a turn ends, ' +
            'or while its stop hook waits after one; the wake appears as a message from you that names only the room. ' +
            'Converoom sends one test wake at the chat\'s next chance, and you can detach the chat from its seat at any time.'
          : 'Let Converoom wake this Claude Code session when its seat has something new in its inbox. A wake names only the room and seat, ' +
            'and the agent reads its inbox as usual. Converoom sends one test wake now, and you can detach the session from its seat at any time.',
    };
  if (permission.action === 'context_pin')
    return {
      ...scope,
      title: 'Approve pin',
      command: 'permission_grant',
      args,
      label: 'Approve pin',
      confirm: `Pin "${string(isRecord(permission.scope) ? permission.scope : {}, 'text')}" as a room invariant. It will come first in every later turn's context until you unpin it.`,
    };
  if (permission.action === 'round_robin')
    return {
      ...scope,
      title: 'Approve round robin',
      command: 'permission_grant',
      args,
      label: 'Approve plan',
      confirm: `Approve the round-robin plan with scope digest ${digest}. This approves each managed turn in the plan, one at a time in the listed order. The room’s limits still apply, the plan stops at the first turn that does not complete, and you can stop it at any time.`,
    };
  // A connected tool that names itself can be allowed for the rest of the room, so the same question is not asked again.
  const tool = permission.action === 'vendor_tool' && isRecord(permission.scope) ? connectedTool(permission.scope) : undefined;
  return {
    ...scope,
    title: 'Grant this exact request',
    command: 'permission_grant',
    args,
    label: 'Grant permission',
    ...(tool ? { fields: [{ key: 'remember', label: `Allow ${tool.tool} for the rest of this room`, type: 'checkbox' as const,
      hint: 'Later requests from this agent for the same tool then run without asking. You can take this back in Room controls.' }] } : {}),
    confirm: `Grant “${action}” only for scope digest ${digest}. This authorises local execution until ${expiry}. Review any commands and paths in the scope first.`,
  };
};

export const inspectTurnAction = (roomId: string, turnId: unknown): Action => ({
  title: 'Record inspection',
  command: 'turn_inspect',
  args: { roomId, turnId },
  label: 'Record inspection',
  description:
    'Check the room, the workspace and the native session first. Recording a finding changes nothing else and reruns nothing; request the work again yourself if it is still needed.',
  fields: [
    {
      key: 'finding',
      label: 'Finding',
      type: 'select',
      required: true,
      value: 'unclear',
      options: [
        { value: 'acted', label: 'The agent acted' },
        { value: 'not_acted', label: 'The agent did not act' },
        { value: 'unclear', label: 'Still unclear' },
      ],
    },
    { key: 'note', label: 'Note for the record', type: 'textarea' },
  ],
});
