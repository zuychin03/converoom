// Scores benchmark results: runs a result's own tests and then the task's hidden tests on a copy, never on the project.
// --run scores one run and appends a line to results.jsonl beside the runs (the smoke run's way).
// --blind CODE (or all) --task TASK scores the coded copies blind.mjs made and appends to scores.jsonl beside them.
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { benchRoot, changesOf, copyResult, flags, frozenState, hiddenManifest, minutes, nodeTest, readRun, taskDir } from './lib.mjs';

const f = flags(process.argv.slice(2));
const root = benchRoot(f.root);

function test(copy, task) {
  // The project's own tests run before the hidden tests are copied in, so default discovery cannot find them.
  const visible = nodeTest(copy, []);
  const hiddenDir = join(taskDir(task), 'hidden'), target = join(copy, '.bench-hidden');
  mkdirSync(target);
  const files = readdirSync(hiddenDir).filter((name) => name.endsWith('.test.js'));
  for (const name of files) copyFileSync(join(hiddenDir, name), join(target, name));
  const manifest = hiddenManifest(task), expected = manifest.tests;
  const hidden = nodeTest(copy, files.map((name) => join('.bench-hidden', name)));
  // A test file that fails to load reports one failure for all its tests, so the shortfall counts as failed too.
  const missing = Math.max(0, expected - hidden.pass - hidden.fail);
  return {
    visible: { pass: visible.pass, fail: visible.fail, timedOut: visible.timedOut },
    hidden: { expected, pass: hidden.pass, fail: hidden.fail, missing, defects: hidden.fail + missing, failed: hidden.failed, timedOut: hidden.timedOut },
    // The tests that catch the task's planted trap, when it has one.
    trap: manifest.trap ? { tests: manifest.trap.length, passed: manifest.trap.filter((name) => hidden.passed.includes(name)).length } : null,
  };
}

const summary = (label, s) => [
  `${label}`, `Own      ${s.visible.pass} passed, ${s.visible.fail} failed${s.visible.timedOut ? ', timed out' : ''}`,
  `Hidden   ${s.hidden.pass} of ${s.hidden.expected} passed, ${s.hidden.defects} defects${s.hidden.timedOut ? ', timed out' : ''}`,
  ...(s.trap ? [`Trap     ${s.trap.passed} of ${s.trap.tests} trap tests passed`] : []),
  ...s.hidden.failed.map((name) => `  failed: ${name}`),
].join('\n');

if (typeof f.blind === 'string') {
  if (typeof f.task !== 'string') throw new Error('Name the task with --task TASK');
  const dir = join(root, 'blind', f.task), scoresFile = join(dir, 'scores.jsonl');
  if (!existsSync(join(dir, 'codes.txt'))) throw new Error(`No coded copies for ${f.task}: run node bench/blind.mjs --task ${f.task} first`);
  const frozen = frozenState(f.task);
  const scored = new Set(existsSync(scoresFile) ? readFileSync(scoresFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).code) : []);
  const codes = f.blind === 'all' ? readFileSync(join(dir, 'codes.txt'), 'utf8').split('\n').filter((c) => c && !scored.has(c)) : [f.blind];
  for (const code of codes) {
    if (!existsSync(join(dir, code))) throw new Error(`No coded copy ${code} for ${f.task}`);
    const work = mkdtempSync(join(tmpdir(), 'converoom-score-'));
    try {
      cpSync(join(dir, code), join(work, 'copy'), { recursive: true });
      const s = test(join(work, 'copy'), f.task);
      appendFileSync(scoresFile, JSON.stringify({ code, task: f.task, scoredAt: new Date().toISOString(), frozen, ...s, node: process.version }) + '\n');
      console.log(summary(`Code     ${code}${frozen ? '' : ' (hidden tests not frozen)'}`, s) + '\n');
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
  if (!codes.length) console.log(`Every code of ${f.task} is already scored.`);
} else {
  if (typeof f.run !== 'string') throw new Error('Name the run with --run RUN_ID (or its folder), or score coded copies with --blind');
  const run = readRun(root, f.run), source = typeof f.ref === 'string' ? f.ref : 'working tree';
  const number = (name) => (f[name] === undefined ? null : Number(f[name]));
  const copy = join(run.dir, `score-${Date.now()}`);
  try {
    copyResult(run, source, copy);
    const changes = changesOf(run, source), frozen = frozenState(run.task), s = test(copy, run.task), scoredAt = new Date();
    const record = {
      runId: run.runId, task: run.task, arm: run.arm, label: run.label, source,
      preparedAt: run.preparedAt, scoredAt: scoredAt.toISOString(),
      elapsedMinutes: number('elapsed-minutes') ?? minutes(scoredAt.getTime() - Date.parse(run.preparedAt)),
      ownerMinutes: number('owner-minutes'), interventions: number('interventions'), turns: number('turns'),
      usage: typeof f.usage === 'string' ? f.usage : null,
      note: typeof f.note === 'string' ? f.note : '',
      changes, frozen, ...s, node: process.version,
    };
    appendFileSync(join(dirname(run.dir), 'results.jsonl'), JSON.stringify(record) + '\n');
    console.log([summary(`Run      ${run.runId} (${run.arm}, ${source})`, s), `Changes  ${changes.files} files, +${changes.insertions} -${changes.deletions}`,
      `Saved to ${join(dirname(run.dir), 'results.jsonl')}`].join('\n'));
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
