import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BENCH = dirname(fileURLToPath(import.meta.url));
export const REPO = dirname(BENCH);
export const ARMS = ['solo', 'review', 'room'];
export const DEPTHS = ['None', 'One round', 'Two rounds'];

export function flags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (!name.startsWith('--')) throw new Error(`Unexpected argument: ${name}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) out[name.slice(2)] = true;
    else {
      out[name.slice(2)] = value;
      i++;
    }
  }
  return out;
}

export function benchRoot(given) {
  const root = resolve(given ?? process.env.CONVEROOM_BENCH_ROOT ?? join(homedir(), 'converoom-bench'));
  // A run inside this repository would sit next to the hidden tests and inside another Git project.
  const inside = relative(REPO, root);
  if (!inside.startsWith('..') && !isAbsolute(inside)) throw new Error(`Choose a bench root outside the Converoom repository: ${root}`);
  return root;
}

export function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return r.stdout.trim();
}

// PowerShell 5.1 writes UTF-8 with a byte order mark.
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export function readRun(root, run) {
  const file = existsSync(join(run, 'run.json')) ? join(run, 'run.json') : join(root, run, 'run.json');
  if (!existsSync(file)) throw new Error(`No run.json for run ${run} under ${root}`);
  return { ...readJson(file), dir: dirname(file) };
}

export function runsOf(root, task) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'run.json')))
    .map((d) => readRun(root, d.name))
    .filter((r) => !task || r.task === task);
}

// Node's TAP reporter prints each top-level test as "ok N - name" or "not ok N - name", then "# pass N" and "# fail N".
export function parseTap(text) {
  const failed = [], passed = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(not )?ok \d+ - (.*?)(?: # (?:SKIP|TODO)\b.*)?$/.exec(line);
    // TAP escapes a backslash or a hash in a name with a backslash.
    if (m) (m[1] ? failed : passed).push(m[2].replace(/\\([\\#])/g, '$1'));
  }
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(text)?.[1] ?? NaN);
  const pass = count('pass'), fail = count('fail');
  return { pass: Number.isNaN(pass) ? passed.length : pass, fail: Number.isNaN(fail) ? failed.length : fail, failed, passed };
}

export function nodeTest(cwd, files) {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return { ...parseTap(r.stdout ?? ''), timedOut: r.error?.code === 'ETIMEDOUT' };
}

export const taskDir = (task) => join(BENCH, 'tasks', task);
export const hiddenManifest = (task) => readJson(join(taskDir(task), 'hidden', 'manifest.json'));

export function hiddenHashes(task) {
  const dir = join(taskDir(task), 'hidden');
  return Object.fromEntries(readdirSync(dir).sort().map((name) => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));
}

export const frozenFile = () => process.env.CONVEROOM_BENCH_FROZEN ?? join(BENCH, 'FROZEN.json');
export const readFrozen = () => (existsSync(frozenFile()) ? readJson(frozenFile()) : { tasks: {} });

// Whether a task's hidden tests are frozen, and a refusal when they changed after it.
export function frozenState(task) {
  const entry = readFrozen().tasks[task];
  if (!entry) return false;
  const now = hiddenHashes(task), names = new Set([...Object.keys(now), ...Object.keys(entry.files)]);
  if ([...names].some((name) => now[name] !== entry.files[name])) {
    throw new Error(`The hidden tests of ${task} changed after they were frozen on ${entry.frozenAt}. ` +
      'Freeze them again with a reason (node bench/freeze.mjs --task TASK --reason TEXT), then score every run of the task again.');
  }
  return true;
}

// Copies a run's result out of its project: the working tree, a branch or commit, or "none" for the starting commit.
// With plain, the copy has no Git metadata.
export function copyResult(run, source, target, plain = false) {
  if (source === 'working tree') {
    // An agent's own settings folder, such as the one Claude Code writes for an always-allowed command, is not part of the work.
    const skip = plain ? /[\\/](\.git|node_modules|\.claude|\.gemini|\.agents?|\.cursor|\.codex|\.opencode)$/ : /[\\/](\.git|node_modules)$/;
    cpSync(run.project, target, { recursive: true, filter: (path) => !skip.test(path) });
    return;
  }
  const ref = source === 'none' ? run.baseCommit : source;
  try {
    git(run.project, ['rev-parse', '--verify', '--quiet', ref + '^{commit}']);
  } catch {
    throw new Error(`The project has no branch or commit named ${ref}`);
  }
  git(dirname(target), ['clone', '-q', '--no-hardlinks', run.project, basename(target)]);
  git(target, ['checkout', '-q', ref]);
  if (plain) rmSync(join(target, '.git'), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

export function changesOf(run, source) {
  let diff = '';
  if (source === 'working tree') {
    const untracked = git(run.project, ['ls-files', '--others', '--exclude-standard']);
    diff = [git(run.project, ['diff', '--numstat', run.baseCommit]), ...untracked.split('\n').filter(Boolean).map((p) => `+\t0\t${p}`)].join('\n');
  } else if (source !== 'none') diff = git(run.project, ['diff', '--numstat', run.baseCommit, source]);
  const rows = diff.split('\n').filter(Boolean).map((line) => line.split('\t'));
  return {
    files: rows.length,
    insertions: rows.reduce((n, r) => n + (Number(r[0]) || 0), 0),
    deletions: rows.reduce((n, r) => n + (Number(r[1]) || 0), 0),
  };
}

// Claude Code keeps a project's sessions in a folder named by its path, with every character that is not a letter or digit as '-'.
export const claudeProjects = () => process.env.CONVEROOM_BENCH_CLAUDE_DIR ?? join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
export const claudeProjectDir = (project) => join(claudeProjects(), project.replace(/[^A-Za-z0-9]/g, '-'));

export function versionOf(command) {
  const r = spawnSync(command, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
  return r.status === 0 ? (r.stdout || '').trim().split(/\r?\n/)[0] : null;
}

export const minutes = (ms) => Math.round(ms / 6000) / 10;

// The owner's stopwatch for a run (clock.mjs): every start and pause, each saved at once in clock.json in the run folder.
export const clockFile = (run) => join(run.dir, 'clock.json');

export function clockTotal(clock, now = Date.now()) {
  let ms = 0, running = false;
  for (const i of clock.intervals) {
    if (i.end) ms += Date.parse(i.end) - Date.parse(i.start);
    else {
      running = true;
      ms += now - Date.parse(i.start);
    }
  }
  return { ms, running };
}

// The recorded owner actions that fell while the stopwatch was paused; grace allows for a log line written just after the pause.
export function outsideClock(clock, actions, graceMs = 10000, now = Date.now()) {
  return actions.filter(({ at }) => !clock.intervals.some((i) => {
    const t = Date.parse(at);
    return t >= Date.parse(i.start) - graceMs && t <= (i.end ? Date.parse(i.end) : now) + graceMs;
  }));
}

export const clockText = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

export function toClipboard(file) {
  const script = `Set-Clipboard -Value ([IO.File]::ReadAllText('${file.replace(/'/g, "''")}'))`;
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20000 }).status === 0;
}
