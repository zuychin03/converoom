import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { TOOL_DEFINITIONS } from '../../../packages/mcp/src/tools.js';
import { CURSOR_HOLD_MS } from '../../../packages/core/src/attachments.js';
import type { ToolArgs } from '../../../packages/shared/src/contracts.js';
import { defaultConfig } from './connect.js';
import { cursorHooksFile, installCursorHooks, removeCursorHooks } from './cursor-hooks.js';
import { json, registeredEntry, samePath } from './support.js';

// `converoom bridge enable|disable cursor [--hold MINUTES]`: the owner's switch plus Converoom's entries in ~/.cursor/hooks.json.
// The hook runs beside the Cursor MCP registration's own runtime copy, so an upgrade moves both together.
export async function cursorBridge(dataDir: string, action: 'enable' | 'disable', hold: string | undefined,
  call: (name: string, args: ToolArgs) => Promise<unknown>, file = cursorHooksFile()) {
  if (action === 'disable') {
    await call('push_bridge_disable', { bridge: 'cursor' });
    const removed = await removeCursorHooks(file, dataDir);
    console.log('The Cursor push bridge is off' + (removed ? ` and Converoom's hooks are gone from ${file}` : '') +
      '. Attached Cursor seats are back to polling their inbox.');
    return;
  }
  const minutes = hold === undefined ? undefined : Number(hold);
  if (minutes !== undefined && !(Number.isInteger(minutes) && minutes >= 0 && minutes <= 30))
    throw new Error('--hold takes whole minutes from 0 to 30');
  const client = await json<{ config?: string }>(join(dataDir, 'clients', 'cursor.json')).catch(() => undefined);
  const entry = await registeredEntry('cursor', client?.config ?? defaultConfig('cursor')).catch(() => undefined);
  const at = entry?.args.indexOf('--data-dir') ?? -1;
  if (!entry?.args[0] || at < 0 || !samePath(entry.args[at + 1] ?? '', dataDir))
    throw new Error('Converoom is not registered in Cursor for this data folder. Run converoom connect cursor first.');
  const script = join(dirname(entry.args[0]), 'cursor-hook.js');
  if (!existsSync(script))
    throw new Error(`The Converoom runtime Cursor uses has no Cursor hook (${script}). Stop Converoom, run converoom connect cursor, ` +
      'start Converoom again, then run this command again.');
  const record = await call('push_bridge_enable', { bridge: 'cursor', ...(minutes === undefined ? {} : { holdMinutes: minutes }) }) as ToolArgs;
  const holdMs = typeof record?.holdMs === 'number' ? record.holdMs : CURSOR_HOLD_MS;
  const { backup } = await installCursorHooks({ file, node: entry.command && existsSync(entry.command) ? entry.command : process.execPath,
    script, dataDir, holdMs, tools: TOOL_DEFINITIONS.map((t) => t.name) });
  console.log(`The Cursor push bridge is on, and Converoom's hooks are in ${file}` + (backup ? ` (your previous file is saved as ${backup})` : '') + '. ' +
    'In a Cursor chat, let the agent ask to attach with seat_attach and approve it in the room. Cursor can only be woken when a turn ends: ' +
    (holdMs > 0 ? `each completed turn waits up to ${Math.round(holdMs / 60000)} minutes for a wake, and the chat looks idle meanwhile.`
      : 'the hook does not wait, so a wake goes out only if it is already due when a turn ends.'));
}
