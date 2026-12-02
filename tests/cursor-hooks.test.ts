import { afterEach, beforeEach, it, expect } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cursorHookCommand, installCursorHooks, installedCursorHooks, removeCursorHooks } from '../apps/cli/src/cursor-hooks.js';

let dir: string, file: string;
const DATA = "C:\\Users\\O'Neil\\AppData\\Local\\Converoom";
const NODE = 'C:\\Program Files\\nodejs\\node.exe', SCRIPT = 'C:\\Users\\O\'Neil\\AppData\\Local\\Converoom\\runtime\\0.3.2\\dist\\cursor-hook.js';
// The user's own entries, as the spike found them on the owner's machine: two preToolUse hooks of another tool.
const FOREIGN = { version: 1, hooks: { preToolUse: [{ command: 'node C:/tools/guard.js' }, { command: 'node C:/tools/audit.js', matcher: 'Shell' }] } };
const read = async () => JSON.parse(await readFile(file, 'utf8')) as { version: number; hooks: Record<string, Record<string, unknown>[]> };
const install = (holdMs = 600000, dataDir = DATA) => installCursorHooks({ file, node: NODE, script: SCRIPT, dataDir, holdMs, tools: ['room_inbox', 'seat_attach'] });
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'converoom-cursor-hooks-')); file = join(dir, '.cursor', 'hooks.json'); });
afterEach(() => rm(dir, { recursive: true, force: true }));

it('quotes paths for the PowerShell that Cursor runs hook commands in', () => {
  expect(cursorHookCommand(NODE, SCRIPT, 'stop', DATA)).toBe(
    "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\Users\\O''Neil\\AppData\\Local\\Converoom\\runtime\\0.3.2\\dist\\cursor-hook.js' stop " +
    "--data-dir 'C:\\Users\\O''Neil\\AppData\\Local\\Converoom'");
});

it('adds Converoom\'s three hooks beside the user\'s own, replaces them on reinstall, and removes only its own', async () => {
  await writeFile(join(dir, 'unused'), '');
  await install();
  expect(await read()).toEqual({ version: 1, hooks: {
    preToolUse: [{ command: cursorHookCommand(NODE, SCRIPT, 'preToolUse', DATA), matcher: '^MCP:(room_inbox|seat_attach)$', timeout: 10 }],
    stop: [{ command: cursorHookCommand(NODE, SCRIPT, 'stop', DATA), loop_limit: null, timeout: 660 }],
    beforeSubmitPrompt: [{ command: cursorHookCommand(NODE, SCRIPT, 'beforeSubmitPrompt', DATA), timeout: 10 }] } });
  expect(existsSync(file + '.converoom-backup')).toBe(false);

  await writeFile(file, JSON.stringify({ ...FOREIGN, note: 'kept' }, null, 2));
  const { backup } = await install(0);
  expect(JSON.parse(await readFile(backup!, 'utf8'))).toEqual({ ...FOREIGN, note: 'kept' });
  await install(0);
  await install(0, 'D:\\Other');
  const config = await read();
  expect(config).toMatchObject({ version: 1, note: 'kept' });
  expect(config.hooks.preToolUse!.slice(0, 2)).toEqual(FOREIGN.hooks.preToolUse);
  expect(config.hooks.preToolUse).toHaveLength(4);
  expect(config.hooks.stop!.map((e) => e.timeout)).toEqual([30, 30]);
  expect(await installedCursorHooks(file, DATA)).toEqual({ node: NODE, script: SCRIPT, holdMs: 0 });

  expect(await removeCursorHooks(file, DATA.toUpperCase())).toBe(true);
  expect(await removeCursorHooks(file, DATA)).toBe(false);
  expect(await installedCursorHooks(file, DATA)).toBeUndefined();
  await removeCursorHooks(file, 'D:\\Other');
  expect(await read()).toEqual({ ...FOREIGN, note: 'kept' });
});

it('leaves a hooks.json it cannot read exactly as it was', async () => {
  for (const text of ['{ "version": 1, "hooks": { ', '[]', '{ "hooks": { "stop": { "command": "x" } } }']) {
    await writeFile(join(dir, 'x'), '');
    await rm(join(dir, '.cursor'), { recursive: true, force: true });
    await install();
    await writeFile(file, text);
    await expect(install()).rejects.toThrow(/left it unchanged/);
    await expect(removeCursorHooks(file, DATA)).rejects.toThrow(/left it unchanged/);
    expect(await readFile(file, 'utf8')).toBe(text);
    expect(await installedCursorHooks(file, DATA)).toBeUndefined();
  }
});
