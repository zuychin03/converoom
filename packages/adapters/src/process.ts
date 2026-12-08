import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { access, readFile, realpath } from 'node:fs/promises';
import { delimiter, join, extname, relative } from 'node:path';
import { constants, existsSync } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConveroomError } from '../../shared/src/contracts.js';
import { redactPublic } from '../../store/src/index.js';
export interface ProcessResult {
  exitCode: number;
  output: string;
  durationMs: number;
  timedOut: boolean;
}
// npm's .ps1 shim pipes a redirected stdin through PowerShell, which holds it back until it ends, so a protocol over stdin never starts.
// Its target is run directly instead: the native program, or the script under the node the shim itself would pick.
async function shimTarget(shim: string): Promise<{ command: string; args: string[] } | undefined> {
  const text = await readFile(shim, 'utf8').catch(() => ''), base = dirname(shim);
  const target = /"\$basedir[\\/]+(node_modules[\\/][^"]+)"/.exec(text)?.[1];
  if (!target || !existsSync(join(base, target))) return undefined;
  if (extname(target).toLowerCase() === '.exe') return { command: join(base, target), args: [] };
  if (!/"(?:\$basedir[\\/]+)?node\$exe"/.test(text)) return undefined;
  const node = [base, ...(process.env.PATH ?? '').split(delimiter)].map((p) => join(p, 'node.exe')).find(existsSync);
  return node ? { command: node, args: [join(base, target)] } : undefined;
}
export async function executable(name: string): Promise<{ command: string; args: string[] }> {
  const candidates =
    name.includes('/') || name.includes('\\')
      ? [name]
      : (process.env.PATH ?? '')
          .split(delimiter)
          .flatMap((p) =>
            process.platform === 'win32'
              ? [
                  join(p, name + '.exe'),
                  join(p, name + '.cmd'),
                  join(p, name + '.ps1'),
                  join(p, name),
                ]
              : [join(p, name)],
          );
  for (const p of candidates)
    try {
      await access(p, constants.F_OK);
      const path = await realpath(p);
      if (process.platform === 'win32' && extname(path) === '.ps1')
        return await shimTarget(path) ?? {
          command: 'powershell.exe',
          args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path],
        };
      if (extname(path) === '.cmd') continue;
      return { command: path, args: [] };
    } catch {
      /* Try the next native entry point. */
    }
  throw new ConveroomError(
    'missing_executable',
    'Install ' + name + ' from its vendor; no compatible native executable found',
    409,
  );
}
export function supervisorPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const helper = [
    resolve(here, '../../../native/bin/win32-x64/converoom-supervisor.exe'),
    resolve(here, '../native/bin/win32-x64/converoom-supervisor.exe'),
  ].find(existsSync);
  if (!helper)
    throw new ConveroomError('supervisor_missing', 'Windows supervisor prebuild missing; repair the runtime installation');
  return helper;
}
// A process Converoom started, held through its own child handle, which a reused pid cannot stand in for. On Windows it is the
// supervisor: its job object ends every process under it when it exits. Elsewhere it leads a process group of its own.
// `exited` is true once nothing of it is left.
export interface Launched {
  pid: number;
  at: number;
  exited(): boolean;
  kill(): void;
}
const launches = new AsyncLocalStorage<(started: Launched) => void>();
// Runs `fn` so that every process launched inside it, also later from its callbacks, is reported to `seen` as it starts.
export const watchLaunches = <T>(seen: (started: Launched) => void, fn: () => T): T => launches.run(seen, fn);
const absent = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
};
// When the operating system says the process with this pid was created, or nothing when it cannot be read.
export function processStartedAt(pid: number): Promise<number | undefined> {
  const [command, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[DateTimeOffset]::new((Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`]] as const
    : ['ps', ['-o', 'lstart=', '-p', String(Math.trunc(pid))]] as const;
  return new Promise((resolve) => execFile(command, [...args], { timeout: 15000, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => {
    const text = String(stdout).trim(), at = error || !text ? NaN : process.platform === 'win32' ? Number(text) : Date.parse(text);
    resolve(Number.isFinite(at) ? at : undefined);
  }));
}
// A clock set back between the two readings must not turn a process of ours into a stranger.
const REUSE_SLACK_MS = 5000;
// Whether the process that had this pid at `at` is gone, with everything under it. A pid that is in use again does not fool it:
// the process holding it now is the old one only if it existed by then. "Not proved" is the answer in every doubt.
export async function processGone(pid: number, at: number, startedAt: (pid: number) => Promise<number | undefined> = processStartedAt): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (absent(pid)) return process.platform === 'win32' || absent(-pid);
  const created = await startedAt(pid);
  return created !== undefined && created > at + REUSE_SLACK_MS;
}
export function launch(
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = {},
): ChildProcessWithoutNullStreams {
  let target = command,
    argv = args;
  if (process.platform === 'win32') {
    const helper = supervisorPath();
    const native = isAbsolute(command)
      ? command
      : (process.env.PATH ?? '')
          .split(delimiter)
          .map((p) => join(p, command.endsWith('.exe') ? command : command + '.exe'))
          .find(existsSync);
    if (!native)
      throw new ConveroomError('missing_executable', 'Native executable not found: ' + command);
    target = helper;
    argv = ['--parent', String(process.pid), native, ...args];
  }
  const child = spawn(target, argv, {
    cwd,
    env: {
      ...process.env,
      ...env,
      OPENAI_API_KEY: undefined,
      ANTHROPIC_API_KEY: undefined,
      CURSOR_API_KEY: undefined,
      CURSOR_AUTH_TOKEN: undefined,
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      XAI_API_KEY: undefined,
      KIRO_API_KEY: undefined,
      QODER_PERSONAL_ACCESS_TOKEN: undefined,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false,
    detached: process.platform !== 'win32',
  });
  const seen = launches.getStore(), pid = child.pid;
  if (seen && pid) {
    const ended = () => child.exitCode !== null || child.signalCode !== null;
    seen({ pid, at: Date.now(), exited: () => ended() && (process.platform === 'win32' || absent(-pid)),
      kill: () => {
        if (process.platform === 'win32' || !ended()) child.kill('SIGKILL');
        // The group outlives its leader while any member runs, and its number is not given out again until then.
        if (process.platform !== 'win32' && !absent(-pid)) try { process.kill(-pid, 'SIGKILL'); } catch { /* It ended meanwhile. */ }
      } });
  }
  return child;
}
export async function run(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs = 30000,
  env: NodeJS.ProcessEnv = {},
): Promise<ProcessResult> {
  const at = Date.now(),
    child = launch(command, args, cwd, env);
  let output = '',
    timedOut = false;
  // Nothing is ever written to the command, so its input ends at once. A launcher script such as npm's waits for that end.
  child.stdin.end();
  return new Promise((resolve, reject) => {
    const collect = (b: Buffer) => {
      output = (output + b.toString()).slice(-262144);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        output: redactPublic(output),
        durationMs: Date.now() - at,
        timedOut,
      });
    });
  });
}
// The PowerShell line for a command the owner answers in person. Each word is a single-quoted literal, so nothing in a path is run.
export function consoleScript(title: string, command: string, args: string[]): string {
  const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  return `$Host.UI.RawUI.WindowTitle = ${quote(title)}; Write-Host ${quote(title + '. Close this window when you have finished.')}; & ${[command, ...args].map(quote).join(' ')}`;
}
// Opens that command in a console window of its own, which stays open for the owner. Windows only: `start` gives the new window,
// and the encoded command needs no quoting on the way through cmd.
export function openConsole(title: string, command: string, args: string[], cwd: string): void {
  if (process.platform !== 'win32')
    throw new ConveroomError('console_unsupported', 'Opening a sign-in window is available on Windows only. Run ' + [command, ...args].join(' ') + ' in a terminal', 409);
  const encoded = Buffer.from(consoleScript(title, command, args), 'utf16le').toString('base64');
  const child = spawn('cmd.exe', ['/d', '/c', 'start', '""', 'powershell.exe', '-NoExit', '-EncodedCommand', encoded],
    { cwd, stdio: 'ignore', windowsVerbatimArguments: true });
  child.on('error', () => {});
  child.unref();
}
export async function canonicalRoot(path: string): Promise<string> {
  const r = await realpath(path);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}
export function inside(base: string, target: string): boolean {
  const r = relative(base, target);
  return !r.startsWith('..') && !r.includes(':');
}
