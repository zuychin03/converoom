import { ConveroomError, EFFORTS } from '../../shared/src/contracts.js';
import { PRODUCT_IDS } from '../../shared/src/products.js';
type Schema = {
  type: string;
  properties?: Record<string, unknown>;
  required?: string[];
  additionalProperties?: boolean;
  items?: unknown;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
};
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Schema;
}
const string = { type: 'string', minLength: 1, maxLength: 65536 },
  small = { ...string, maxLength: 256 },
  checkpoint = { type: 'integer', minimum: 0, maximum: 1000000 },
  refs = { type: 'array', items: { ...small, maxLength: 300 }, maxItems: 10 };
const common: Record<string, unknown> = {
  roomId: small,
  clientKey: { ...small, description: 'Fresh for each new write. Reuse one only to retry that same write.' },
  seatId: small,
  turnId: small,
  taskId: small,
  attemptId: small,
  manifestId: small,
  interactionId: small,
  threadId: small,
};
const mutationNames = new Set([
  'room_join',
  'room_leave',
  'room_post',
  'turn_request',
  'turn_claim',
  'turn_complete',
  'turn_cancel',
  'task_heartbeat',
  'permission_request',
  'session_context_import',
  'seat_attach',
  'seat_detach',
  'plan_submit',
  'review_verdict',
  'position_submit',
  'summary_mark',
  'part_reopen',
  'room_open',
]);
const corpus: Record<string, { required: string[]; fields?: Record<string, unknown> }> = {
  room_get: { required: ['roomId'] },
  room_list: { required: [] },
  room_join: { required: ['roomId'], fields: { name: small, product: small } },
  room_leave: { required: ['roomId'] },
  seat_attach: { required: ['roomId'] },
  seat_detach: { required: ['roomId'], fields: { seatId: small } },
  room_post: {
    required: ['roomId', 'text'],
    fields: {
      text: { ...string, description: 'Markdown. The owner sees tables, LaTeX formulas, and Mermaid diagrams and charts (in ```mermaid blocks) drawn.' },
      replyToId: { ...small, description: 'The interactionId from room_inbox, or the ID of the message that asked you.' },
      contextRefs: refs,
      threadId: small,
      mentions: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['seatId', 'intent'],
          properties: {
            seatId: small,
            intent: { type: 'string', enum: ['question', 'review', 'challenge'] },
          },
        },
      },
    },
  },
  room_read: {
    required: ['roomId'],
    fields: {
      threadId: small,
      cursor: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
  },
  room_wait: {
    required: ['roomId'],
    fields: {
      cursor: { type: 'integer', minimum: 0 },
      timeoutMs: { type: 'integer', minimum: 0, maximum: 30000 },
    },
  },
  room_inbox: { required: ['roomId'] },
  room_panel: { required: [], fields: { roomId: small } },
  room_members: { required: ['roomId'] },
  // No agent may ask for a turn: only a room's host seat could, and no agent hosts. It stays here because the participant's page sends it and that route checks its arguments against this table.
  turn_request: {
    required: ['roomId', 'seatId', 'prompt'],
    fields: { prompt: string, attemptId: small, interactionId: small, contextRefs: refs, threadId: small },
  },
  turn_claim: { required: ['roomId', 'turnId'] },
  turn_complete: { required: ['roomId', 'turnId'], fields: {
    text: string, reason: string, outcome: { type: 'string', enum: ['completed', 'failed', 'cancelled'] },
  } },
  turn_cancel: { required: ['roomId', 'turnId'] },
  task_get: { required: ['roomId', 'taskId'] },
  task_heartbeat: { required: ['roomId', 'attemptId'] },
  checkpoint_list: { required: ['roomId', 'attemptId'] },
  checkpoint_diff: { required: ['roomId', 'attemptId', 'checkpoint'], fields: { checkpoint: checkpoint, against: checkpoint } },
  artefact_get: { required: ['roomId', 'manifestId'] },
  artefact_diff: { required: ['roomId', 'manifestId'] },
  session_context_import: {
    required: ['roomId', 'title', 'summary', 'excerpt'],
    fields: { title: { ...small, maxLength: 120 }, summary: { ...string, maxLength: 4096 }, excerpt: { ...string, maxLength: 2097152 },
      product: { ...small, maxLength: 64 }, sessionRef: small },
  },
  session_context_list: { required: ['roomId'] },
  thread_list: { required: ['roomId'], fields: { threadId: small } },
  session_context_get: { required: ['roomId', 'slug'], fields: { slug: { ...small, maxLength: 128 } } },
  shared_artefact_get: { required: ['roomId', 'artefactId'] },
  shared_artefact_list: { required: ['roomId'] },
  // A debate room: an agent's position at the end of a round, and its mark on the lead's summary of its view.
  position_submit: {
    required: ['roomId', 'recommendation', 'reasons'],
    fields: { recommendation: { ...string, maxLength: 500 }, reasons: { ...string, maxLength: 1500 },
      checked: { type: 'string', maxLength: 1000, description: 'What you verified, in the folder or the discussion.' },
      assumed: { type: 'string', maxLength: 1000, description: 'What you did not verify.' } },
  },
  summary_mark: {
    required: ['roomId', 'fair'],
    fields: { fair: { type: 'boolean' }, note: { type: 'string', maxLength: 600, description: 'Required when fair is false: what the summary gets wrong about your view.' } },
  },
  // P4: the lead of an answer room, in its turn writing the result, sends one written part back to its owner once.
  part_reopen: {
    required: ['roomId', 'partId', 'gap'],
    fields: { partId: small, gap: { type: 'string', maxLength: 1000, description: 'What the part is missing, which its owner fills in.' } },
  },
  review_verdict: {
    required: ['roomId', 'manifestId', 'verdict', 'reason'],
    fields: { verdict: { type: 'string', enum: ['accept', 'reject'] }, reason: string },
  },
  permission_request: {
    required: ['roomId', 'action', 'scope', 'summary'],
    fields: { action: small, scope: { type: 'object' }, summary: string },
  },
  plan_submit: {
    required: ['roomId', 'type', 'summary', 'parts'],
    fields: {
      type: { type: 'string', enum: ['build', 'answer'] },
      summary: { ...string, maxLength: 2000 },
      parts: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false,
        required: ['id', 'title', 'detail', 'ownerSeatId'],
        properties: { id: small, title: small, detail: { ...string, maxLength: 4000 }, ownerSeatId: small, reviewerSeatId: small,
          paths: { type: 'array', items: { ...string, maxLength: 512 }, maxItems: 50 }, dependsOn: { type: 'array', items: small, maxItems: 8 } } } },
      checks: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['executable', 'args'],
        properties: { executable: small, args: { type: 'array', items: { ...string, maxLength: 4096 }, maxItems: 100 },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 1800000 } } } },
    },
  },
  // P4: an agent in its own chat opens a conducted room. Converoom starts the team, and the chat takes an observer's seat.
  room_open: {
    required: ['goal'],
    fields: {
      goal: { ...string, maxLength: 8000, description: 'What the room should achieve, in the owner\'s words.' },
      team: { type: 'array', minItems: 1, maxItems: 5, description: 'Optional: two to five agents. Leave it out for the owner\'s last team.',
        items: { type: 'object', additionalProperties: false, required: ['product'],
        properties: { product: { type: 'string', enum: [...PRODUCT_IDS] }, model: { ...small, maxLength: 128 }, effort: { type: 'string', enum: [...EFFORTS] },
          lead: { type: 'boolean' } } } },
      resultType: { type: 'string', enum: ['debate', 'answer', 'build'], description: 'Optional: what the room delivers. debate: the agents discuss and the lead writes a summary they check, ' +
        'with no plan and no approval; answer: a written answer from an approved plan; build: a code change on a new local branch of projectDir.' },
      projectDir: { ...string, maxLength: 1024, description: 'Optional: the full path of a folder. For build it is the Git project the team changes; for debate and answer the agents only read it. ' +
        'With no resultType, a folder lets the lead plan a build and no folder ends with a written answer.' },
      discussionRounds: { type: 'integer', enum: [0, 1, 2], description: 'Optional: rounds of discussion before the lead plans. 0: none, the lead reads the project and plans; ' +
        '1: each agent gives its view once; 2, the default: each agent then answers the others. A debate always has 2.' },
    },
  },
  runtime_capabilities: { required: [] },
  adapter_discover: { required: [] },
  room_usage: { required: ['roomId'] },
};
export const TOOL_DEFINITIONS: ToolDefinition[] = Object.entries(corpus).map(([name, def]) => {
  const keys = [...def.required, 'clientKey', ...Object.keys(def.fields ?? {})],
    properties = Object.fromEntries(keys.map((k) => [k, def.fields?.[k] ?? common[k] ?? small]));
  return {
    name,
    description:
      name.replaceAll('_', ' ') +
      '. Connection identity is authoritative. Public answers only. Human grants are required for execution.',
    inputSchema: {
      type: 'object',
      properties,
      required: [...def.required, ...(mutationNames.has(name) ? ['clientKey'] : [])],
      additionalProperties: false,
    },
  };
});
// Arguments only the paired owner may add to these tools; agent schemas never list them, and the core refuses them from agents too.
const OWNER_FIELDS: Record<string, Record<string, unknown>> = {
  adapter_discover: { refresh: { type: 'boolean' } },
  // The owner's own form sends the same command. Its fields are bounded here and judged by the core, which names what is wrong.
  room_open: { title: small, projectDir: { type: 'string', maxLength: 1024 }, planTimerMs: {},
    team: { type: 'array', maxItems: 5, items: { type: 'object', additionalProperties: false, required: ['product'],
      properties: { product: small, name: small, model: { type: 'string', maxLength: 128 }, effort: { type: 'string', maxLength: 16 }, lead: { type: 'boolean' } } } } },
};
// A field an agent is told why it cannot send, where "Unexpected" would leave it guessing.
export const PLAN_TIMER_IS_THE_OWNERS = 'Only the owner sets a plan timer, in Converoom. Open the room without planTimerMs: its plan waits for the owner';
const OWNER_ONLY: Record<string, Record<string, string>> = { room_open: { planTimerMs: PLAN_TIMER_IS_THE_OWNERS } };
// Tools that 0.5.0 took away. An agent with an older skill or habit still calls them, so each refusal says what to do now.
const ITSELF = 'Converoom runs the build from the approved plan itself';
const PLAN = 'The lead writes the room\'s plan with plan_submit, and the owner approves it in Converoom';
const OWNERS = 'Only the owner pauses, resumes or closes a room, in Converoom';
const REMOVED_TOOLS: Record<string, string> = {
  room_create: 'Open a room with room_open: give its goal, and Converoom starts the team',
  template_list: 'Rooms no longer start from templates. Open a room with room_open',
  room_start: 'A room is active as soon as it is opened',
  room_set_phase: 'Converoom moves a room through its stages itself',
  room_set_agenda: PLAN,
  room_propose_decision: PLAN,
  context_pin: PLAN,
  host_transfer_request: 'A room\'s lead is fixed when the room opens',
  interaction_resolve: 'A request is settled by its answer: reply with room_post and replyToId',
  interaction_reassign: 'A request is settled by its answer: reply with room_post and replyToId',
  round_robin_propose: 'Converoom asks each agent for its turn itself',
  round_robin_stop: 'Converoom asks each agent for its turn itself',
  thread_create: 'A room has one discussion',
  thread_archive: 'A room has one discussion',
  thread_summarize: 'A room has one discussion',
  attempt_rollback: 'Converoom keeps or sets aside a builder\'s work itself, and the owner decides in Converoom',
  task_plan: ITSELF,
  task_claim: ITSELF,
  task_submit: ITSELF,
  verification_request: ITSELF,
  integration_prepare: ITSELF,
  review_submit: 'Give your verdict with review_verdict when Converoom asks you to review',
  room_pause: OWNERS,
  room_resume: OWNERS,
  room_close: OWNERS,
};
export const removedTool = (name: string) => REMOVED_TOOLS[name] ? `${name} was removed in 0.5.0. ${REMOVED_TOOLS[name]}` : undefined;
export function validateToolArgs(name: string, args: Record<string, unknown>, owner = false): void {
  const tool = TOOL_DEFINITIONS.find((t) => t.name === name)?.inputSchema;
  if (!tool) throw new ConveroomError('unknown_command', removedTool(name) ?? 'Unknown room tool');
  if (!owner) for (const [field, why] of Object.entries(OWNER_ONLY[name] ?? {})) if (field in args) throw new ConveroomError('invalid_argument', why);
  const schema = owner && OWNER_FIELDS[name] ? { ...tool, properties: { ...tool.properties, ...OWNER_FIELDS[name] } } : tool;
  const validate = (s: Record<string, unknown>, value: unknown, path: string): void => {
    if (s.enum && !(s.enum as unknown[]).includes(value))
      throw new ConveroomError('invalid_argument', 'Invalid ' + path);
    if (
      s.type === 'string' &&
      (typeof value !== 'string' ||
        value.length < Number(s.minLength ?? 0) ||
        Buffer.byteLength(value) > Number(s.maxLength ?? 65536))
    )
      throw new ConveroomError('invalid_argument', 'Invalid ' + path);
    if (s.type === 'boolean' && typeof value !== 'boolean') throw new ConveroomError('invalid_argument', 'Invalid ' + path);
    if (
      s.type === 'integer' &&
      (typeof value !== 'number' ||
        !Number.isInteger(value) ||
        value < Number(s.minimum ?? 0) ||
        value > Number(s.maximum ?? Number.MAX_SAFE_INTEGER))
    )
      throw new ConveroomError('invalid_argument', 'Invalid ' + path);
    if (s.type === 'array') {
      if (
        !Array.isArray(value) ||
        value.length < Number(s.minItems ?? 0) ||
        value.length > Number(s.maxItems ?? 100)
      )
        throw new ConveroomError('invalid_argument', 'Invalid ' + path);
      if (s.items)
        for (const item of value) validate(s.items as Record<string, unknown>, item, path + '[]');
    }
    if (s.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new ConveroomError('invalid_argument', 'Invalid ' + path);
      const o = value as Record<string, unknown>;
      for (const k of (s.required as string[]) ?? [])
        if (!(k in o)) throw new ConveroomError('invalid_argument', 'Missing ' + k);
      for (const [k, v] of Object.entries(o)) {
        const p = (s.properties as Record<string, Record<string, unknown>> | undefined)?.[k];
        if (p) validate(p, v, path + '.' + k);
        else if (s.additionalProperties === false)
          throw new ConveroomError('invalid_argument', 'Unexpected ' + k);
      }
    }
  };
  validate(schema as unknown as Record<string, unknown>, args, name);
}
