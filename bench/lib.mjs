import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BENCH = dirname(fileURLToPath(import.meta.url));
export const REPO = dirname(BENCH);
export const ARMS = ['solo', 'review', 'room'];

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

export function readRun(root, run) {
  const file = existsSync(join(run, 'run.json')) ? join(run, 'run.json') : join(root, run, 'run.json');
  if (!existsSync(file)) throw new Error(`No run.json for run ${run} under ${root}`);
  return { ...JSON.parse(readFileSync(file, 'utf8')), dir: dirname(file) };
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
  return { pass: Number.isNaN(pass) ? passed.length : pass, fail: Number.isNaN(fail) ? failed.length : fail, failed };
}

export function nodeTest(cwd, files) {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return { ...parseTap(r.stdout ?? ''), timedOut: r.error?.code === 'ETIMEDOUT' };
}
