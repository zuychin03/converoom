#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, writeFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { humanCommand } from './human.js';
import { onboard, parseOnboardProducts } from './onboard.js';
import { createRuntime } from '../../daemon/src/runtime.js';
import { createServer } from '../../daemon/src/server.js';
import { createSharedServer } from '../../daemon/src/shared-server.js';
import { sharedStartOptions } from './shared.js';
import { assertCurrent, cleanStartLines, ensureInstalled, installationStatus, recover, revokeConnections, storeStatus, uninstall, upgrade } from './lifecycle.js';
import { restore } from './restore.js';
import { cleanupPreviewLines, cleanupResultLines } from './cleanup.js';
import { credentialLocation, credentialStorage, migrateCredentials, removeCredential } from './credentials.js';
import { serveMcp } from '../../../packages/mcp/src/index.js';
import { launchConsole } from '../../../packages/mcp/src/runtime.js';
import { connectProduct, defaultConfig, defaultSkills } from './connect.js';
import { cursorBridge } from './cursor-bridge.js';
import { cursorHooksFile, installedCursorHooks } from './cursor-hooks.js';
import { autoConnectable, discoveryLines, runDiscovery } from './discovery.js';
import {
  dataDirectory,
  privateDirectory,
  privateJson,
  json,
  secret,
  editConfig,
  connectionReport,
  registeredEntry,
  removeSkill,
  VERSION,
  MIN_NODE,
  supportedNode,
} from './support.js';
import { probeProduct } from '../../../packages/adapters/src/index.js';
import { executable } from '../../../packages/adapters/src/process.js';
import { OPENCODE_TESTED } from '../../daemon/src/opencode.js';
import { PRODUCT_IDS, isProduct } from '../../../packages/shared/src/products.js';
import { redactPublic } from '../../../packages/store/src/index.js';
import { undoRestore } from '../../../packages/store/src/backup.js';
import { startClean } from '../../../packages/store/src/open.js';
import { PUSH_BRIDGES } from '../../../packages/core/src/attachments.js';
import { exportTranscript, type RoomExport } from '../../../packages/core/src/transcript.js';
import type { Product, ToolArgs } from '../../../packages/shared/src/contracts.js';
interface Metadata {
  url: string;
  pid: number;
  controlToken: string;
  version: string;
  startedAt: number;
  sharedOrigin?: string;
  sharedPort?: number;
}
export async function main(argv = process.argv.slice(2)): Promise<void> {
  const command = argv[0] ?? 'help',
    flag = (n: string) => {
      const i = argv.indexOf(n);
      return i >= 0 ? argv[i + 1] : undefined;
    };
  if (!supportedNode())
    throw new Error(`Converoom needs Node ${MIN_NODE} or later. Install the current Node LTS.`);
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error(
      'This preview is accepted only for Windows x64. Other platforms remain unverified.',
    );
  const dataDir = resolve(flag('--data-dir') ?? dataDirectory());
  await privateDirectory(dataDir);
  const metaPath = join(dataDir, 'runtime.json'),
    products = PRODUCT_IDS;
  const metadata = () => json<Metadata>(metaPath);
  const local = async (path: string, body?: unknown) => {
    // A runtime that stopped without cleaning up leaves runtime.json pointing at a closed port.
    const down = () => new Error(`Converoom is not running for the data folder ${dataDir}. Start it with converoom start, then try again.`);
    const m = await metadata().catch(() => { throw down(); });
    const r = await fetch(m.url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + m.controlToken, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(35000),
    }).catch((e: unknown) => { throw e instanceof TypeError ? down() : e; });
    const v = (await r.json()) as ToolArgs;
    if (!r.ok)
      throw new Error(String((v.error as ToolArgs)?.message ?? 'Runtime operation failed'));
    return v;
  };
  const call = async (name: string, args: ToolArgs = {}) => {
    if (!process.stdin.isTTY)
      throw new Error('Human commands require an interactive terminal. Use the paired room UI.');
    await local('/local/pair', {});
    console.log('A one-use code was printed in the terminal running converoom start.');
    const input = createInterface({ input: process.stdin, output: process.stdout });
    let code: string;
    try {
      code = (await input.question('Enter that code to authorise this command: ')).trim();
    } finally {
      input.close();
    }
    return humanCommand((await metadata()).url, code, name, args);
  };
  if (command === 'version') {
    console.log(VERSION);
    return;
  }
  if (command === 'help' || command === '--help') {
    console.log(
      'Converoom ' +
        VERSION +
        '\nProducts: ' + products.join(', ') +
        '\nstart [--port 0] [--data-dir PATH] [--shared-origin HTTPS_ORIGIN --shared-port PORT]\npair | status | stop\nsetup | doctor [--discover] | upgrade | recover [--rollback [--confirm]] | uninstall [--confirm [--delete-data DATA_DIR]]\nonboard --products codex,cursor | onboard --auto [--no-open]\nconnect PRODUCT [--config PATH] [--remote-connection ID] [--auto-start] | disconnect PRODUCT\nremote-connect --origin HTTPS_ORIGIN --room ID --product PRODUCT\nremote-disconnect ID | remote-enable ID --max-turns N --max-turn-ms N\nbridge enable|disable claude|opencode|cursor [--hold MINUTES]\nopencode [DIR] [-s SESSION]\nmcp --client PRODUCT\nexport ROOM_ID --output PATH | backup [--output PATH]\nrestore --input BACKUP_FOLDER_OR_ROOM_EXPORT [--replace]\ncleanup [--confirm CODE] | cleanup --attempt ID --confirm\ninterrupted | interrupted-clear ID\n\nShared access is disabled by default. Tailscale Serve setup is explicit and separate. Never expose the local control listener. Native subscription sign-in remains with vendors. No model API fallback.',
    );
    return;
  }
  if (command === 'mcp') {
    await serveMcp(dataDir, flag('--client') ?? 'codex', flag('--credential-file'),
      argv.includes('--auto-start') ? { launch: launchConsole(fileURLToPath(import.meta.url), dataDir) } : undefined);
    return;
  }
  if (command === 'doctor') {
    // FR-62: only this explicit request launches vendor protocol servers; ordinary doctor does not.
    if (argv.includes('--discover')) {
      console.log(JSON.stringify({ discovery: await runDiscovery(dataDir) }, null, 2));
      return;
    }
    let running = false;
    try {
      const m = await metadata();
      const health = (await (await fetch(m.url + '/health', { signal: AbortSignal.timeout(1500) })).json()) as ToolArgs;
      running = health.name === 'converoom' && health.pid === m.pid;
    } catch {
      /* Credential activity is reported as unchecked. */
    }
    const active = running
      ? async (principalId: string) => {
          try {
            return (await local('/local/credentials/status', { principalId })).active === true;
          } catch {
            return undefined;
          }
        }
      : undefined;
    console.log(
      JSON.stringify(
        {
          node: process.version,
          platform: process.platform,
          arch: process.arch,
          dataDir,
          installation: await installationStatus(dataDir),
          store: storeStatus(dataDir),
          credentialStorage: await credentialStorage(),
          products: await Promise.all(products.map(async (p) => ({
            ...(await probeProduct(p, dataDir)),
            ...(await connectionReport(p, dataDir, defaultConfig(p), active)),
            credentialStored: await credentialLocation(join(dataDir, 'clients', p + '.json')) ?? 'none saved',
          }))),
          ...(running ? { opencodeBridge: await local('/local/opencode/status', {}).catch(() => 'not checked') } : {}),
          cursorHooks: await installedCursorHooks(cursorHooksFile(), dataDir).catch(() => undefined) ?? 'not installed',
          // 0.5.0 took the setting away: every room runs its own agents' turns, and the owner approves the plan.
          ...(process.env.CONVEROOM_APPROVALS !== undefined
            ? { approvals: 'CONVEROOM_APPROVALS is set and has no effect. Remove it: a room no longer asks before each turn, only for its plan' } : {}),
          smoke: 'Open a room with a small goal in Converoom and approve its plan; doctor never starts inference',
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === 'start') {
    await assertCurrent(dataDir);
    const sharedOptions = sharedStartOptions(argv);
    let running: Metadata | undefined;
    if (existsSync(metaPath))
      try {
        const m = await metadata();
        const health = (await (
          await fetch(m.url + '/health', { signal: AbortSignal.timeout(1500) })
        ).json()) as ToolArgs;
        if (health.name === 'converoom' && health.pid === m.pid) {
          running = m;
        }
      } catch {
        /* Never terminate a PID from stale metadata. */
      }
    if (running) {
      if (sharedOptions && (running.sharedOrigin !== sharedOptions.origin || running.sharedPort !== sharedOptions.port))
        throw new Error('Stop the existing runtime before changing shared listener configuration.');
      console.log('Converoom running at ' + running.url);
      return;
    }
    const lockPath = join(dataDir, 'runtime.lock');
    if (existsSync(lockPath)) {
      const previous = await json<{ pid: number }>(lockPath).catch(() => undefined);
      if (previous && Number.isInteger(previous.pid) && previous.pid > 0) {
        let dead = false;
        try {
          process.kill(previous.pid, 0);
        } catch (e) {
          dead = (e as NodeJS.ErrnoException).code === 'ESRCH';
        }
        if (dead) await unlink(lockPath);
      }
    }
    const lock = await open(lockPath, 'wx', 0o600).catch(() => {
      throw new Error(
        'An active or unidentifiable runtime lock exists. No process was killed. Inspect: ' +
          lockPath,
      );
    });
    // A restore that was cut short is undone before anything opens the store, and under the lock, so not while one runs.
    await undoRestore(dataDir).catch(async (e) => {
      await lock.close();
      await unlink(lockPath).catch(() => {});
      throw e;
    });
    const storage = await credentialStorage(), moved = await migrateCredentials(dataDir);
    // A folder that was never set up has no upgrade step, so its first start on this version creates the store. Done here, under the
    // runtime lock, to say what was carried over.
    const [clean, runtime] = await (async () => [startClean(dataDir), await createRuntime(dataDir)] as const)().catch(async (e) => {
        await lock.close();
        await unlink(lockPath).catch(() => {});
        throw e;
      }),
      controlToken = secret(),
      pairingCode = secret().slice(0, 12);
    let server: Awaited<ReturnType<typeof createServer>> | undefined,
      sharedServer: Awaited<ReturnType<typeof createSharedServer>>,
      closing = false;
    const close = async () => {
      if (closing) return;
      closing = true;
      await sharedServer?.close();
      await server?.close();
      await runtime.stop();
      await lock.close();
      await unlink(lockPath).catch(() => {});
      await unlink(metaPath).catch(() => {});
    };
    try {
      server = await createServer(runtime, {
        port: Number(flag('--port') ?? 0),
        pairingCode,
        controlToken,
        onPairingCode: (code) => console.log('Browser or CLI pairing code: ' + code),
        onStop: close,
      });
      if (sharedOptions) sharedServer = await createSharedServer(runtime.core, { ...sharedOptions,
        uiDir: resolve(fileURLToPath(new URL('./ui', import.meta.url))) });
      await privateJson(metaPath, {
        url: server.url,
        pid: process.pid,
        controlToken,
        version: VERSION,
        startedAt: Date.now(),
        ...(sharedOptions ? { sharedOrigin: sharedOptions.origin, sharedPort: sharedOptions.port } : {}),
      });
      await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      console.log(
        'Converoom ' +
          VERSION +
          ' at ' +
          server.url +
          '\nBrowser pairing code: ' +
          pairingCode +
          '\nCredential storage: ' + storage.store + (storage.reason ? ' (' + storage.reason + ')' : '') + '. ' + storage.limits +
          (moved ? '\nMoved ' + moved + ' saved credential' + (moved === 1 ? '' : 's') + ' into Windows Credential Manager.' : '') +
          (clean ? '\n' + cleanStartLines(dataDir, clean).join('\n') : '') +
          '\nCtrl+C stops the runtime.',
      );
      if (sharedOptions) console.log('Shared listener at ' + sharedServer!.url + '\nExpected private origin: ' + sharedOptions.origin +
        '\nConfigure Tailscale Serve explicitly for this shared listener only. No Tailscale, firewall or public exposure was changed. Shared room UI: ' + sharedOptions.origin + '/shared');
      process.once('SIGINT', () => void close());
      process.once('SIGTERM', () => void close());
    } catch (e) {
      await close();
      throw e;
    }
    return;
  }
  if (command === 'pair') {
    await local('/local/pair', {});
    console.log('A new one-use pairing code was printed in the terminal running converoom start.');
    return;
  }
  if (command === 'status') {
    const m = await metadata();
    console.log(
      JSON.stringify(
        {
          url: m.url,
          ...((await (
            await fetch(m.url + '/health', { signal: AbortSignal.timeout(1500) })
          ).json()) as ToolArgs),
        },
        null,
        2,
      ),
    );
    return;
  }
  if (command === 'stop') {
    await local('/local/stop', {});
    console.log('Runtime stop requested.');
    return;
  }
  if (command === 'setup') {
    console.log(
      'Installed stable runtime: ' +
        (await ensureInstalled(dataDir)) +
        '\nRun doctor; sign in through your native agent client; start the runtime; connect a product; pair the browser; open a room with a small goal, then close it. Agent setup: docs/AGENT_SUPPORT.md',
    );
    return;
  }
  if (command === 'onboard') {
    const auto = argv.includes('--auto');
    if (auto && flag('--products')) throw new Error('Choose --auto or --products, not both.');
    const stable = await ensureInstalled(dataDir);
    let selected: Product[];
    if (auto) {
      const discovery = await runDiscovery(dataDir);
      console.log(discoveryLines(discovery).join('\n'));
      selected = autoConnectable(discovery);
    } else selected = parseOnboardProducts(flag('--products') ?? 'codex');
    await onboard(stable, dataDir, selected, !argv.includes('--no-open'));
    return;
  }
  if (command === 'connect' || command === 'disconnect') {
    const product = argv[1] as Product;
    if (!isProduct(product)) throw new Error('Choose ' + products.join(', '));
    const path = resolve(flag('--config') ?? defaultConfig(product)),
      clientFile = join(dataDir, 'clients', product + '.json');
    if (command === 'disconnect') {
      let kept: string | undefined;
      if (existsSync(clientFile)) {
        await local('/local/revoke', {
          principalId: (await json<{ principalId: string }>(clientFile)).principalId,
        });
        const saved = await json<{ skill?: { path: string; digest: string } }>(clientFile);
        if (saved.skill) kept = await removeSkill(saved.skill);
        await removeCredential(clientFile);
      }
      await editConfig(path, product, {}, true);
      console.log('Removed only Converoom registration for ' + product);
      if (kept) console.log('Kept your edited room skill: ' + kept);
      return;
    }
    const skills = resolve(flag('--skills-dir') ?? (flag('--config') ? join(resolve(path, '..'), 'skills', 'converoom-room') : defaultSkills(product)));
    const autoStart = argv.includes('--auto-start');
    const stored = await connectProduct(dataDir, product, {
      issue: (p) => local('/local/credentials', { product: p, ...(flag('--remote-connection') ? { remoteConnectionId: flag('--remote-connection') } : {}) }),
      revoke: (principalId) => local('/local/revoke', { principalId }),
    }, { config: path, skills, autoStart });
    console.log('Connected ' + product + '. Restart its MCP connection.\n' + (stored === 'credential-manager'
      ? 'Its credential is in Windows Credential Manager.' : 'Windows Credential Manager is unavailable here, so its credential is in a private file.'));
    if (autoStart) console.log('Auto-start is on: when Converoom is not running, a ' + product + ' tool call starts it in a new window, ' +
      'which shows the pairing code. Connect again without --auto-start to turn it off.');
    return;
  }
  // The part of uninstall that opens the store.
  if (command === 'revoke-connections') {
    await revokeConnections(dataDir);
    return;
  }
  if (command === 'upgrade' || command === 'recover' || command === 'uninstall') {
    const lines = command === 'upgrade' ? await upgrade(dataDir)
      : command === 'recover' ? await recover(dataDir, { rollback: argv.includes('--rollback'), confirm: argv.includes('--confirm') })
        : await uninstall(dataDir, { confirm: argv.includes('--confirm'), deleteData: argv.includes('--delete-data') ? flag('--delete-data') ?? '' : undefined });
    console.log(lines.join('\n'));
    return;
  }
  if (command === 'remote-connect') {
    const result = await call('remote_connection_prepare', { origin: flag('--origin'), remoteRoomId: flag('--room'), product: flag('--product') }) as ToolArgs;
    console.log('Open this private authorisation URL in your browser:\n' + result.authorizationUrl + '\nConnection: ' + result.connectionId +
      (result.callbackNote ? '\n' + result.callbackNote : ''));
    console.log('After approval, use connect PRODUCT --remote-connection ID. Native execution requires separate local approval.');
    return;
  }
  if (command === 'bridge') {
    const action = argv[1], bridge = argv[2] ?? '';
    if ((action !== 'enable' && action !== 'disable') || !(bridge in PUSH_BRIDGES))
      throw new Error('Use converoom bridge enable claude, opencode or cursor, or disable in place of enable');
    if (bridge === 'cursor') {
      await cursorBridge(dataDir, action, flag('--hold'), call);
      return;
    }
    await call(action === 'enable' ? 'push_bridge_enable' : 'push_bridge_disable', { bridge });
    console.log(bridge === 'opencode'
      ? action === 'enable'
        ? 'The OpenCode push bridge is on. Open a session with converoom opencode [DIR], let the agent ask to attach with seat_attach ' +
          'and approve it in the room. Wakes run whether or not the OpenCode window is open, with your usual OpenCode permissions.'
        : 'The OpenCode push bridge is off and Converoom\'s OpenCode server has stopped. Attached OpenCode seats are back to polling their inbox.'
      : action === 'enable'
        ? 'The Claude Code push bridge is on. Start Claude Code with claude --dangerously-load-development-channels server:converoom ' +
          'and accept its warning, then let the agent ask to attach with seat_attach and approve it in the room.'
        : 'The Claude Code push bridge is off. Attached Claude Code seats are back to polling their inbox.');
    return;
  }
  if (command === 'opencode') {
    let dir: string | undefined, session: string | undefined;
    for (let i = 1; i < argv.length; i++) {
      if (['-s', '--session'].includes(argv[i]!)) session = argv[++i];
      else if (argv[i] === '--data-dir') i++;
      else if (!argv[i]!.startsWith('-')) dir ??= argv[i];
    }
    const access = await local('/local/opencode', {}) as { url: string; key: string; version: string };
    const client = await json<{ config?: string }>(join(dataDir, 'clients', 'opencode.json')).catch(() => undefined);
    if (!await registeredEntry('opencode', client?.config ?? defaultConfig('opencode')).catch(() => undefined))
      console.error('Converoom is not registered in OpenCode, so this session cannot reach a room. Run converoom connect opencode first.');
    console.log(`Opening OpenCode ${access.version} on Converoom's OpenCode server` +
      (access.version === OPENCODE_TESTED ? '.' : ` (the bridge was tested on ${OPENCODE_TESTED}).`));
    const opencode = await executable('opencode');
    const child = spawn(opencode.command, [...opencode.args, '--server', access.url, ...(session ? ['-s', session] : []), resolve(dir ?? '.')],
      { stdio: 'inherit', env: { ...process.env, OPENCODE_PASSWORD: access.key, OPENCODE_SERVER_PASSWORD: access.key } });
    process.exitCode = await new Promise<number>((done, fail) => { child.once('error', fail); child.once('exit', (code) => done(code ?? 1)); });
    return;
  }
  if (command === 'remote-disconnect' || command === 'remote-enable') {
    console.log(JSON.stringify(await call(command === 'remote-disconnect' ? 'remote_connection_disconnect' : 'remote_connection_enable', {
      connectionId: argv[1], ...(command === 'remote-enable' ? { maxTurns: Number(flag('--max-turns')), maxTurnMs: Number(flag('--max-turn-ms')) } : {}),
    }))); return;
  }
  if (command === 'export') {
    if (!argv[1]) throw new Error('Room ID required');
    const output = resolve(flag('--output') ?? 'converoom-' + argv[1] + '.json');
    const exported = (await call('room_export', { roomId: argv[1] })) as RoomExport;
    const text = output.endsWith('.md') ? exportTranscript(exported) : JSON.stringify(exported, null, 2) + '\n';
    await writeFile(output, text, { mode: 0o600 });
    console.log('Export: ' + output);
    return;
  }
  if (command === 'backup') {
    const output = flag('--output');
    const { path } = (await call('backup_request', output ? { path: resolve(output) } : {})) as { path: string };
    console.log('Backup: ' + path);
    return;
  }
  if (command === 'restore') {
    const input = flag('--input');
    if (!input) throw new Error('Give what to restore: converoom restore --input PATH, where PATH is the folder of a backup or the file of a room export.');
    console.log((await restore(resolve(input), dataDir, argv.includes('--replace'))).join('\n'));
    return;
  }
  if (command === 'cleanup') {
    if (flag('--attempt')) {
      console.log(JSON.stringify(await call('workspace_cleanup', { attemptId: flag('--attempt'), confirm: argv.includes('--confirm') })));
      return;
    }
    const token = flag('--confirm');
    if (argv.includes('--confirm') && (!token || token.startsWith('--')))
      throw new Error('Repeat the code from the preview: converoom cleanup --confirm CODE');
    console.log((argv.includes('--confirm')
      ? cleanupResultLines(await call('workspace_cleanup', { preview: token, confirm: true }) as Parameters<typeof cleanupResultLines>[0])
      : cleanupPreviewLines(await call('workspace_cleanup_preview') as Parameters<typeof cleanupPreviewLines>[0])).join('\n'));
    return;
  }
  if (command === 'interrupted') {
    console.log(JSON.stringify(await call('interrupted_command_list')));
    return;
  }
  if (command === 'interrupted-clear') {
    if (!argv[1]) throw new Error('Interrupted command ID required');
    console.log(JSON.stringify(await call('interrupted_command_clear', { entryId: argv[1] })));
    return;
  }
  throw new Error('Unknown command. Run converoom help.');
}
const entry = process.argv[1] && resolve(process.argv[1]);
if (entry === fileURLToPath(import.meta.url) || entry?.endsWith('cli.js'))
  void main().catch((e) => {
    console.error(redactPublic(e instanceof Error ? e.message : 'Converoom failed'));
    process.exitCode = 1;
  });
