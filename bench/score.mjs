// Scores one benchmark run: copies the result out of the project, runs its own tests and then the task's hidden tests on the copy,
// and appends one line to results.jsonl beside the runs. Scoring never changes the project.
import { appendFileSync, copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { BENCH, benchRoot, flags, git, nodeTest, readRun } from './lib.mjs';

const f = flags(process.argv.slice(2));
if (typeof f.run !== 'string') throw new Error('Name the run with --run RUN_ID (or its folder)');
const run = readRun(benchRoot(f.root), f.run), project = run.project, ref = typeof f.ref === 'string' ? f.ref : undefined;
const number = (name) => (f[name] === undefined ? null : Number(f[name]));

const copy = join(run.dir, `score-${Date.now()}`);
try {
  let diff;
  if (ref) {
    try {
      git(project, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']);
    } catch {
      throw new Error(`The project has no branch or commit named ${ref}`);
    }
    git(dirname(copy), ['clone', '-q', '--no-hardlinks', project, basename(copy)]);
    git(copy, ['checkout', '-q', ref]);
    diff = git(project, ['diff', '--numstat', run.baseCommit, ref]);
  } else {
    cpSync(project, copy, { recursive: true, filter: (path) => !/[\\/](\.git|node_modules)$/.test(path) });
    const untracked = git(project, ['ls-files', '--others', '--exclude-standard']);
    diff = [git(project, ['diff', '--numstat', run.baseCommit]), ...untracked.split('\n').filter(Boolean).map((p) => `+\t0\t${p}`)].join('\n');
  }
  const rows = diff.split('\n').filter(Boolean).map((line) => line.split('\t'));
  const changes = {
    files: rows.length,
    insertions: rows.reduce((n, r) => n + (Number(r[0]) || 0), 0),
    deletions: rows.reduce((n, r) => n + (Number(r[1]) || 0), 0),
  };

  // The project's own tests run before the hidden tests are copied in, so default discovery cannot find them.
  const visible = nodeTest(copy, []);
  const hiddenDir = join(BENCH, 'tasks', run.task, 'hidden'), target = join(copy, '.bench-hidden');
  mkdirSync(target);
  const files = readdirSync(hiddenDir).filter((name) => name.endsWith('.test.js'));
  for (const name of files) copyFileSync(join(hiddenDir, name), join(target, name));
  const expected = JSON.parse(readFileSync(join(hiddenDir, 'manifest.json'), 'utf8')).tests;
  const hidden = nodeTest(copy, files.map((name) => join('.bench-hidden', name)));
  // A test file that fails to load reports one failure for all its tests, so the shortfall counts as failed too.
  const missing = Math.max(0, expected - hidden.pass - hidden.fail);

  const scoredAt = new Date();
  const record = {
    runId: run.runId, task: run.task, arm: run.arm, label: run.label, source: ref ?? 'working tree',
    preparedAt: run.preparedAt, scoredAt: scoredAt.toISOString(),
    elapsedMinutes: number('elapsed-minutes') ?? Math.round((scoredAt.getTime() - Date.parse(run.preparedAt)) / 6000) / 10,
    ownerMinutes: number('owner-minutes'), interventions: number('interventions'), turns: number('turns'),
    // Converoom records no vendor usage before 0.6.0; give what a vendor showed with --usage, or leave it empty.
    usage: typeof f.usage === 'string' ? f.usage : null,
    note: typeof f.note === 'string' ? f.note : '',
    changes,
    visible: { pass: visible.pass, fail: visible.fail, timedOut: visible.timedOut },
    hidden: { expected, pass: hidden.pass, fail: hidden.fail, missing, defects: hidden.fail + missing, failed: hidden.failed, timedOut: hidden.timedOut },
    node: process.version,
  };
  appendFileSync(join(dirname(run.dir), 'results.jsonl'), JSON.stringify(record) + '\n');
  console.log([
    `Run      ${run.runId} (${run.arm}, ${record.source})`,
    `Changes  ${changes.files} files, +${changes.insertions} -${changes.deletions}`,
    `Own      ${visible.pass} passed, ${visible.fail} failed${visible.timedOut ? ', timed out' : ''}`,
    `Hidden   ${hidden.pass} of ${expected} passed, ${record.hidden.defects} defects${hidden.timedOut ? ', timed out' : ''}`,
    ...hidden.failed.map((name) => `  failed: ${name}`),
    `Saved to ${join(dirname(run.dir), 'results.jsonl')}`,
  ].join('\n'));
} finally {
  rmSync(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
