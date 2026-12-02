import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ConveroomError } from '../../../packages/shared/src/contracts.js';

// FR-40: the Cursor bridge's hooks live in the user's own ~/.cursor/hooks.json beside their entries, which are kept as they are.
// Converoom's entries are the ones whose command runs cursor-hook.js for this data folder.
type Entry = Record<string, unknown> & { command?: unknown };
type Config = Record<string, unknown> & { version?: unknown; hooks?: Record<string, Entry[]> };
export const CURSOR_HOOK_EVENTS = ['preToolUse', 'stop', 'beforeSubmitPrompt'] as const;
export const cursorHooksFile = (home = homedir()) => join(home, '.cursor', 'hooks.json');
const MARK = 'cursor-hook.js';
const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'";
export const cursorHookCommand = (node: string, script: string, event: string, dataDir: string) =>
  `& ${quote(node)} ${quote(script)} ${event} --data-dir ${quote(dataDir)}`;
const ours = (entry: Entry, dataDir: string) => typeof entry.command === 'string' && entry.command.includes(MARK) &&
  entry.command.toLowerCase().includes('--data-dir ' + quote(dataDir).toLowerCase());

async function read(file: string): Promise<Config> {
  if (!existsSync(file)) return { version: 1, hooks: {} };
  let config: unknown;
  try {
    config = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new ConveroomError('cursor_hooks_invalid', `${file} is not valid JSON, so Converoom left it unchanged. Fix it, then try again.`, 409);
  }
  const hooks = (config as Config | null)?.hooks;
  if (!config || typeof config !== 'object' || Array.isArray(config) || (hooks !== undefined &&
    (!hooks || typeof hooks !== 'object' || Array.isArray(hooks) || Object.values(hooks).some((v) => !Array.isArray(v)))))
    throw new ConveroomError('cursor_hooks_invalid', `${file} does not have the layout Cursor documents, so Converoom left it unchanged.`, 409);
  return { ...(config as Config), hooks: { ...(hooks ?? {}) } };
}
async function write(file: string, config: Config) {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(config, null, 2) + '\n');
  await rename(temporary, file);
}
const without = (config: Config, dataDir: string) => {
  const hooks: Record<string, Entry[]> = {};
  for (const [event, entries] of Object.entries(config.hooks ?? {})) {
    const kept = entries.filter((e) => !ours(e, dataDir));
    if (kept.length) hooks[event] = kept;
  }
  return hooks;
};

export async function installCursorHooks(o: { file: string; node: string; script: string; dataDir: string; holdMs: number; tools: string[] }) {
  const config = await read(o.file), hooks = without(config, o.dataDir);
  const command = (event: string) => cursorHookCommand(o.node, o.script, event, o.dataDir);
  // Cursor's tool hooks name an MCP tool as MCP:<tool> without its server, so the matcher lists Converoom's tools.
  (hooks.preToolUse ??= []).push({ command: command('preToolUse'), matcher: `^MCP:(${o.tools.join('|')})$`, timeout: 10 });
  // Cursor skips a stop hook entirely at its loop_limit, so the cap lives in Converoom; the timeout outlasts the hold.
  (hooks.stop ??= []).push({ command: command('stop'), loop_limit: null, timeout: o.holdMs > 0 ? Math.ceil(o.holdMs / 1000) + 60 : 30 });
  (hooks.beforeSubmitPrompt ??= []).push({ command: command('beforeSubmitPrompt'), timeout: 10 });
  const backup = existsSync(o.file) ? o.file + '.converoom-backup' : undefined;
  if (backup) await copyFile(o.file, backup);
  await write(o.file, { ...config, version: config.version ?? 1, hooks });
  return { backup };
}
export async function removeCursorHooks(file: string, dataDir: string): Promise<boolean> {
  if (!existsSync(file)) return false;
  const config = await read(file), hooks = without(config, dataDir);
  if (JSON.stringify(hooks) === JSON.stringify(config.hooks)) return false;
  await write(file, { ...config, hooks });
  return true;
}
// The node and script an installed entry runs, so an upgrade or rollback can point it at another runtime.
export async function installedCursorHooks(file: string, dataDir: string) {
  if (!existsSync(file)) return undefined;
  const config = await read(file).catch(() => undefined);
  const stop = config?.hooks?.stop?.find((e) => ours(e, dataDir));
  const m = typeof stop?.command === 'string' ? /^& '((?:[^']|'')*)' '((?:[^']|'')*)'/.exec(stop.command) : null;
  if (!m) return undefined;
  const timeout = typeof stop?.timeout === 'number' ? stop.timeout : 30;
  return { node: m[1]!.replaceAll("''", "'"), script: m[2]!.replaceAll("''", "'"), holdMs: timeout > 60 ? (timeout - 60) * 1000 : 0 };
}
