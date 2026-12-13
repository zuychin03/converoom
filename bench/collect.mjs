// Collects what a finished run measured from the agents' own records: Claude Code's session log and Antigravity's review for a
// solo or review run, the room's export for a room, and your minutes from the stopwatch's clock.json. Writes collected.json beside
// the run; blind.mjs and table.mjs read it.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { benchRoot, claudeProjectDir, clockFile, clockText, clockTotal, flags, git, minutes, outsideClock, readJson, readRun, taskDir } from './lib.mjs';

const f = flags(process.argv.slice(2));
if (typeof f.run !== 'string') throw new Error('Name the run with --run RUN_ID (or its folder)');
const run = readRun(benchRoot(f.root), f.run);
const number = (name) => (f[name] === undefined || f[name] === true ? null : Number(f[name]));
const KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'thought', 'total'];

// Text that would show an agent read the hidden tests: their file names or their folder.
const markers = [...readdirSync(join(taskDir(run.task), 'hidden')).filter((n) => n.endsWith('.test.js')), '.bench-hidden',
  `tasks/${run.task}/hidden`, `tasks\\${run.task}\\hidden`, `tasks\\\\${run.task}\\\\hidden`];
const seen = [];
// When Claude Code was last doing something: its answers and the results of its tool calls.
const agentAt = [];
const search = (where, text) => {
  for (const m of markers) if (text.includes(m)) seen.push(`${where}: ${m}`);
};

function claudeLog() {
  const dir = claudeProjectDir(run.project);
  if (!existsSync(dir)) return null;
  const messages = new Map(), prompts = [], models = new Set(), efforts = new Set(), modes = new Set(), versions = new Set();
  let last;
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.jsonl'))) {
    const text = readFileSync(join(dir, name), 'utf8');
    search(`Claude Code log ${name}`, text);
    for (const line of text.split('\n')) {
      let l;
      try {
        l = JSON.parse(line);
      } catch {
        continue;
      }
      if (!l?.timestamp || l.timestamp < run.preparedAt) continue;
      if (l.version) versions.add(l.version);
      if (l.permissionMode) modes.add(l.permissionMode);
      const content = l.message?.content;
      if (l.type === 'assistant' || (l.type === 'user' && l.toolUseResult)) agentAt.push(Date.parse(l.timestamp));
      if (l.type === 'user' && !l.isMeta && !l.toolUseResult) {
        const typed = typeof content === 'string' ? content
          : Array.isArray(content) && !content.some((c) => c?.type === 'tool_result') ? content.filter((c) => c?.type === 'text').map((c) => c.text).join('') : '';
        // A slash command is logged as a user line that starts with a command tag.
        if (typed.trim() && !/^\s*<(local-)?command-/.test(typed)) prompts.push(l.timestamp);
      }
      if (l.type === 'assistant' && l.message?.id) {
        if (l.effort) efforts.add(l.effort);
        if (l.message.model && l.message.model !== '<synthetic>') models.add(l.message.model);
        // One message is logged once for each content block, each line with the same usage, so it counts once.
        messages.set(l.message.id, l.message.usage ?? {});
        if (!last || l.timestamp > last) last = l.timestamp;
      }
    }
  }
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const u of messages.values()) {
    usage.input += u.input_tokens ?? 0;
    usage.output += u.output_tokens ?? 0;
    usage.cacheRead += u.cache_read_input_tokens ?? 0;
    usage.cacheWrite += u.cache_creation_input_tokens ?? 0;
  }
  prompts.sort();
  return { prompts: prompts.length, promptsAt: prompts, firstPromptAt: prompts[0] ?? null, lastAt: last ?? null, messages: messages.size,
    usage: { ...usage, total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite },
    models: [...models], efforts: [...efforts], permissionModes: [...modes], versions: [...versions] };
}

// Owner commands in a room's history; permission answers and lifecycle changes count only when the runtime did not make them.
const OWNER = ['plan.returned', 'directive.issued', 'result.changes_requested', 'result.export_anyway', 'review.skipped', 'conductor.retried',
  'turn.stop_confirmed', 'room.lifecycle', 'permission.granted', 'permission.denied'];
const TIMED = ['room.created', 'plan.approved'];
// Where a room stops for the owner, and the answers that end the wait; an answer the runtime gave means nobody waited.
const WAITS = [
  { from: 'plan.proposed', to: ['plan.approved', 'plan.returned'], what: 'The plan waiting for your approval' },
  { from: 'permission.requested', to: ['permission.granted', 'permission.denied'], what: 'A permission waiting for you', same: (a, b) => b.data?.requestId === a.data?.id },
  { from: 'result.held', to: ['result.export_anyway', 'result.changes_requested'], what: 'A held result waiting for you' },
  { from: 'conductor.blocked', to: ['conductor.retried'], what: 'A stopped room waiting for you' },
];
const ACTION = { 'room.created': 'Opening the room', 'plan.approved': 'Approving the plan', 'directive.issued': 'A message to the room',
  'room.lifecycle': 'Pausing or resuming the room', 'permission.granted': 'Allowing a permission', 'permission.denied': 'Refusing a permission' };
function roomExport(file) {
  const text = readFileSync(file, 'utf8');
  search('room export', text);
  const exported = JSON.parse(text.replace(/^\uFEFF/, ''));
  const values = (kind) => exported.records.filter((r) => r.kind === kind).map((r) => r.value);
  const room = values('room')[0], seats = Object.fromEntries(values('seat').map((s) => [s.id, s])), turns = values('turn');
  // `converoom export` holds no result record, only the result.ready event with the result's kind and branch (seen in the rehearsal).
  const events = exported.events ?? [], ready = events.filter((e) => e.type === 'result.ready').at(-1);
  const result = values('result')[0] ?? (ready ? { kind: ready.data?.kind, branch: ready.data?.branch, createdAt: ready.at } : undefined);
  const usage = {};
  for (const t of turns) {
    const u = (usage[seats[t.seatId]?.product ?? 'unknown'] ??= { turns: 0, reported: 0, ...Object.fromEntries(KEYS.map((k) => [k, 0])) });
    u.turns++;
    if (t.usage) {
      u.reported++;
      // As the room page counts it: the vendor's own total, or else input, output and both cache counts added up.
      const total = t.usage.total ?? ['input', 'output', 'cacheRead', 'cacheWrite'].reduce((sum, k) => sum + (t.usage[k] ?? 0), 0);
      for (const k of KEYS) u[k] += k === 'total' ? total : t.usage[k] ?? 0;
    }
  }
  const at = (value) => new Date(value).toISOString();
  const blocked = events.filter((e) => e.type === 'conductor.blocked');
  const ended = result?.createdAt ?? blocked.at(-1)?.at ?? events.at(-1)?.at ?? room.createdAt;
  const waits = [];
  for (const w of WAITS) {
    for (const a of events.filter((e) => e.type === w.from)) {
      const b = events.find((e) => w.to.includes(e.type) && e.at >= a.at && (!w.same || w.same(a, e)));
      if (b && b.actorId !== 'runtime') waits.push({ what: w.what, from: at(a.at), to: at(b.at), seconds: Math.round((b.at - a.at) / 1000) });
    }
  }
  // The owner's own clicks the stopwatch must have been running for: opening the room, approving the plan and the commands above.
  const timed = events.filter((e) => [...TIMED, ...OWNER].includes(e.type) && e.actorId !== 'runtime')
    .map((e) => ({ what: ACTION[e.type] ?? e.type, at: at(e.at) }));
  return { timed, waits, room: {
    roomId: room.id, depth: room.discussionRounds ?? 2, createdAt: at(room.createdAt), endedAt: at(ended), result: result ? result.kind : null,
    branch: result?.branch ?? null, combinedFailed: values('candidate').some((c) => c.status === 'failed'),
    blocked: blocked.map((e) => String(e.data?.reason ?? '')), turns: turns.length, usage,
    ownerActions: events.filter((e) => OWNER.includes(e.type) && e.actorId !== 'runtime').map((e) => ({ type: e.type, at: at(e.at) })),
  } };
}

const out = { runId: run.runId, task: run.task, arm: run.arm, depth: run.depth ?? null, collectedAt: new Date().toISOString(),
  ownerMinutes: number('owner-minutes'), interventions: number('interventions'), void: typeof f.void === 'string' ? f.void : null,
  note: typeof f.note === 'string' ? f.note : '', warnings: [] };
const timed = [], waits = [];
if (run.arm === 'room') {
  const file = typeof f['room-export'] === 'string' ? f['room-export'] : join(run.dir, 'room.json');
  if (!existsSync(file)) throw new Error(`No room export at ${file}: run converoom export ROOM_ID --output "${join(run.dir, 'room.json')}" first`);
  const exported = roomExport(file), room = (out.room = exported.room);
  timed.push(...exported.timed);
  waits.push(...exported.waits);
  out.source = typeof f.ref === 'string' ? f.ref : room.branch ?? 'none';
  out.elapsedMinutes = minutes(Date.parse(room.endedAt) - Date.parse(room.createdAt));
  out.turns = room.turns;
  out.tokens = Object.fromEntries(Object.entries(room.usage).map(([product, u]) => [product, u.reported ? { ...u } : null]));
  if (out.depth !== null && room.depth !== out.depth) out.warnings.push(`The room ran with depth ${room.depth}, the run sheet said ${run.depth}`);
} else {
  const claude = (out.claude = claudeLog());
  if (!claude?.firstPromptAt) throw new Error(`No Claude Code session for ${run.project} since the run was prepared`);
  out.source = typeof f.ref === 'string' ? f.ref : 'working tree';
  out.elapsedMinutes = minutes(Date.parse(claude.lastAt) - Date.parse(claude.firstPromptAt));
  out.tokens = { claude: claude.usage };
  out.turns = claude.prompts;
  timed.push(...claude.promptsAt.map((at) => ({ what: 'Your prompt to Claude Code', wait: 'Before your prompt to Claude Code', at })));
  if (run.arm === 'review') {
    const file = join(run.dir, 'review.json');
    if (!existsSync(file)) throw new Error(`No review.json: run node bench/review.mjs --run ${run.runId} in the review step`);
    const review = (out.antigravity = readJson(file));
    if (existsSync(join(run.dir, 'review-agy.json'))) search('Antigravity review', readFileSync(join(run.dir, 'review-agy.json'), 'utf8'));
    out.tokens.antigravity = review.usage ?? null;
    if (review.startedAt) timed.push({ what: 'Starting the review', wait: 'Before you started the review', at: review.startedAt });
    if (review.startedAt && review.durationMs) agentAt.push(Date.parse(review.startedAt) + review.durationMs);
    out.turns += 1;
  }
  // Each of your actions after the brief waited from the last thing an agent did since your previous action.
  let previous = Date.parse(claude.firstPromptAt);
  for (const a of timed.map((x) => ({ ...x, t: Date.parse(x.at) })).filter((x) => x.t > previous).sort((x, y) => x.t - y.t)) {
    const done = Math.max(...agentAt.filter((t) => t > previous && t < a.t));
    if (Number.isFinite(done)) waits.push({ what: a.wait, from: new Date(done).toISOString(), to: a.at, seconds: Math.round((a.t - done) / 1000) });
    previous = a.t;
  }
  const want = run.settings?.claude ?? {};
  if (want.model && claude.models.some((m) => m !== want.model)) out.warnings.push(`Claude Code ran ${claude.models.join(', ')}, the settings say ${want.model}`);
  if (want.effort && claude.efforts.some((e) => e !== want.effort)) out.warnings.push(`Claude Code ran at ${claude.efforts.join(', ')} effort, the settings say ${want.effort}`);
}
// Waiting for you: the part of elapsed time in which the agents had finished and the run waited for the owner's next step.
// Overlapping waits in a room, such as a permission asked while the plan waits, count once.
let waitingMs = 0, until = 0;
for (const w of waits.map((x) => [Date.parse(x.from), Date.parse(x.to)]).sort((x, y) => x[0] - y[0])) {
  waitingMs += Math.max(0, w[1] - Math.max(w[0], until));
  until = Math.max(until, w[1]);
}
out.waitingMinutes = minutes(waitingMs);
out.waits = waits.sort((x, y) => (x.from < y.from ? -1 : 1));
// Your minutes come from the stopwatch's record when the run has one, so no number is typed in after the run.
if (existsSync(clockFile(run))) {
  if (out.ownerMinutes !== null) throw new Error(`This run has a stopwatch record (${clockFile(run)}): leave out --owner-minutes, collect reads them from it`);
  const clock = readJson(clockFile(run)), { ms, running } = clockTotal(clock);
  out.ownerTime = { by: 'stopwatch', seconds: Math.round(ms / 1000), stretches: clock.intervals.length };
  if (running) out.warnings.push('The stopwatch is still running: pause it (Space, or Q to close it), then collect again');
  else out.ownerMinutes = Math.round(ms / 600) / 100;
  const local = (at) => new Date(at).toLocaleTimeString('en-AU', { hour12: false });
  for (const a of outsideClock(clock, timed)) out.warnings.push(`${a.what} at ${local(a.at)} fell while the stopwatch was paused: was it running then?`);
} else if (out.ownerMinutes !== null) out.ownerTime = { by: 'typed in' };
if (out.source !== 'working tree' && out.source !== 'none') git(run.project, ['rev-parse', '--verify', '--quiet', out.source + '^{commit}']);
out.leaks = seen;
writeFileSync(join(run.dir, 'collected.json'), JSON.stringify(out, null, 2) + '\n');

const tokenLine = (product, u) => `${product} ${u ? u.total.toLocaleString('en-AU') : 'not reported'}`;
console.log([
  `Run       ${run.runId} (${run.arm}${out.depth === null ? '' : `, depth ${out.depth}`})`,
  `Source    ${out.source}`, `Elapsed   ${out.elapsedMinutes} min, of which ${out.waitingMinutes} min waiting for you (${out.waits.length} wait${out.waits.length === 1 ? '' : 's'})`,
  `Turns     ${out.turns}`,
  `Tokens    ${Object.entries(out.tokens).map(([p, u]) => tokenLine(p, u)).join('; ') || 'none'}`,
  ...(out.room ? [`Combined  ${out.room.combinedFailed ? 'FAILED' : 'no failure'}`, `Owner     ${out.room.ownerActions.length} actions in the room's history`] : []),
  `You       ${out.ownerMinutes ?? '?'} min${out.ownerTime?.by === 'stopwatch' ? ` by stopwatch (${clockText(out.ownerTime.seconds * 1000)} over ${out.ownerTime.stretches} stretch${out.ownerTime.stretches === 1 ? '' : 'es'})`
    : out.ownerTime ? ' typed in' : ', no stopwatch record (clock.json)'}, ${out.interventions ?? '?'} interventions`,
  ...(out.void ? [`VOID      ${out.void}`] : []),
  ...out.warnings.map((w) => `Warning   ${w}`),
  ...(seen.length ? seen.map((s) => `LEAK?     ${s}`) : ['Leaks     none found']),
  `Saved to  ${join(run.dir, 'collected.json')}`,
].join('\n'));
