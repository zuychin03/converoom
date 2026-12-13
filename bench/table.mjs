// Builds the benchmark table. Without --unblind it shows a task's scores by code only, for writing notes against the codes.
// With --unblind it opens the task's key once every code is scored and notes.md exists, records when, joins each code to its run,
// rewrites results-0.7.0.jsonl in the bench root from every opened task, and prints the Markdown table.
// --markdown FILE also writes the table; --publish FILE writes the result lines with local paths removed.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEPTHS, benchRoot, flags, readJson, runsOf } from './lib.mjs';

const f = flags(process.argv.slice(2));
const root = benchRoot(f.root), blind = join(root, 'blind');
const TASKS = ['wordtools', 'parcel-rates', 'ledger-currency'];
const ARM = { solo: 'Claude Code alone', review: 'Claude Code + Antigravity review', room: 'Room' };
const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
// The last score of each code counts, so a task scored again after a frozen fix uses the new scores.
const scoresOf = (task) => Object.fromEntries(lines(join(blind, task, 'scores.jsonl')).map((s) => [s.code, s]));

function open(task) {
  const dir = join(blind, task), key = readJson(join(dir, 'key.json')), scores = scoresOf(task);
  const unscored = Object.keys(key).filter((code) => !scores[code]);
  if (unscored.length) throw new Error(`${unscored.length} code(s) of ${task} are not scored yet: node bench/score.mjs --blind all --task ${task}`);
  if (!existsSync(join(dir, 'notes.md'))) throw new Error(`Write your notes against the codes in ${join(dir, 'notes.md')} first (write "No notes" if there are none)`);
  const opened = existsSync(join(dir, 'opened.json')) ? readJson(join(dir, 'opened.json')) : { openings: [] };
  opened.openings.push({ at: new Date().toISOString(), codes: Object.keys(key).length });
  writeFileSync(join(dir, 'opened.json'), JSON.stringify(opened, null, 2) + '\n');
}

function rows(task) {
  const dir = join(blind, task), key = readJson(join(dir, 'key.json')), scores = scoresOf(task);
  const codeOf = Object.fromEntries(Object.entries(key).map(([code, k]) => [k.runId, code]));
  return runsOf(root, task).filter((run) => existsSync(join(run.dir, 'collected.json'))).map((run) => {
    const c = readJson(join(run.dir, 'collected.json')), code = codeOf[run.runId] ?? null, s = code ? scores[code] : null;
    return {
      task, arm: run.arm, depth: run.depth ?? null, runId: run.runId, code, label: run.label, preparedAt: run.preparedAt,
      converoom: run.converoom ?? null, agents: run.agents ?? null, settings: run.settings ?? null, void: c.void ?? null,
      source: code ? key[code].source : c.source, changes: code ? key[code].changes : null,
      defects: s?.hidden.defects ?? null, hiddenTests: s?.hidden.expected ?? null, failed: s?.hidden.failed ?? [], trap: s?.trap ?? null,
      combinedFailed: c.room ? c.room.combinedFailed : null, elapsedMinutes: c.elapsedMinutes ?? null, waitingMinutes: c.waitingMinutes ?? null,
      ownerMinutes: c.ownerMinutes,
      ownerTime: c.ownerTime?.by ?? (c.ownerMinutes == null ? null : 'typed in'),
      interventions: c.interventions, turns: c.turns ?? null, tokens: c.tokens ?? null, ownerActions: c.room?.ownerActions ?? null,
      visible: s?.visible ?? null, frozen: s?.frozen ?? null, leaks: c.leaks ?? [], warnings: c.warnings ?? [], note: c.note ?? '',
    };
  }).filter((r) => r.code || r.void);
}

const order = (r) => [TASKS.indexOf(r.task), ['solo', 'review', 'room'].indexOf(r.arm), r.depth ?? 0, r.preparedAt];
const compare = (a, b) => {
  const x = order(a), y = order(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
};
const tokens = (u) => (u ? u.total.toLocaleString('en-AU') : 'not reported');
const markdown = (all) => [
  '| Task | Arm | Discussion | Defects | Trap tests passed | Combined checks | Elapsed (min) | Of it waiting for you (min) | Your minutes | Interventions | Turns | Claude Code tokens | Antigravity tokens | Note |',
  '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ...all.map((r) => '| ' + [
    r.task, ARM[r.arm], r.arm === 'room' ? DEPTHS[r.depth ?? 2] : '-',
    r.void ? 'void' : `${r.defects} of ${r.hiddenTests}`, r.trap ? `${r.trap.passed} of ${r.trap.tests}` : '-',
    r.combinedFailed === null ? '-' : r.combinedFailed ? 'failed' : 'passed', r.elapsedMinutes ?? '?', r.waitingMinutes ?? '?',
    r.ownerMinutes == null ? '?' : r.ownerTime === 'stopwatch' ? r.ownerMinutes : `${r.ownerMinutes} (${r.ownerTime})`, r.interventions ?? '?',
    r.turns ?? '?', tokens(r.tokens?.claude), r.arm === 'solo' ? '-' : tokens(r.tokens?.antigravity),
    [r.void ? `void: ${r.void}` : '', r.leaks.length ? 'hidden tests named in a log' : '', r.note].filter(Boolean).join('; ').replace(/\|/g, '/'),
  ].join(' | ') + ' |'),
].join('\n');

const tasks = typeof f.task === 'string' ? [f.task] : existsSync(blind) ? readdirSync(blind).filter((t) => existsSync(join(blind, t, 'key.json'))) : [];
if (!f.unblind) {
  for (const task of tasks) {
    const scores = scoresOf(task), codes = readFileSync(join(blind, task, 'codes.txt'), 'utf8').split('\n').filter(Boolean);
    console.log([`${task}, by code (the arms stay hidden)`, '| Code | Defects | Trap tests passed | Own tests | Failed hidden tests |', '|---|---|---|---|---|',
      ...codes.map((code) => {
        const s = scores[code];
        return s ? `| ${code} | ${s.hidden.defects} of ${s.hidden.expected} | ${s.trap ? `${s.trap.passed} of ${s.trap.tests}` : '-'} | ` +
          `${s.visible.pass} passed, ${s.visible.fail} failed | ${s.hidden.failed.join('; ') || 'none'} |` : `| ${code} | not scored | | | |`;
      }), ''].join('\n'));
  }
} else {
  for (const task of tasks) open(task);
  const opened = readdirSync(blind).filter((t) => existsSync(join(blind, t, 'opened.json')));
  const all = opened.flatMap(rows).sort(compare);
  writeFileSync(join(root, 'results-0.7.0.jsonl'), all.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const table = markdown(all);
  if (typeof f.markdown === 'string') writeFileSync(f.markdown, table + '\n');
  if (typeof f.publish === 'string') {
    // Local paths name the owner's user folder; the published lines keep the run, not where it ran.
    const home = homedir(), escaped = JSON.stringify(home).slice(1, -1);
    writeFileSync(f.publish, all.map((r) => JSON.stringify(r).split(escaped).join('~')).join('\n') + '\n');
  }
  console.log(table + `\n\n${all.length} run(s) from ${opened.join(', ')}; lines in ${join(root, 'results-0.7.0.jsonl')}`);
}
