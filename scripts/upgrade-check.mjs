// Upgrades released versions to this one, as their owners would, and checks what the owner keeps. Each version runs side by side with the
// others, in a temporary folder with a home of its own: its published bundle is installed, two agents are connected, one of them opens a
// room that stand-in agents finish, and a team is saved. Then this version is installed over it. No vendor's agent runs.
//   node scripts/upgrade-check.mjs [--bundle ZIP|FOLDER] [--from VERSION]... [--report FILE]
import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from '@playwright/test';

// SHA-256 of each converoom-VERSION-windows-x64.zip on its GitHub release.
const RELEASES = {
  '0.5.0': 'a634f6398e23af06bfeb8f394e4ef5a103bba16f1c16caeb8519d062eabc30b2',
  '0.6.0': '286644d97530073dc94dde8f79f7498adf8c34f534aadd93161d7734de3a6427',
  '0.7.0': '96861c203345f6b3d342bc96d6b167b9c335fb5c4e2709f123389625f5462baf',
  '0.7.2': 'e4a7447284ad067cea243b8af95e2259de4408588cfb68dfbdf00ddacd99819e',
};
const { values: options } = parseArgs({ options: { bundle: { type: 'string' }, from: { type: 'string', multiple: true }, report: { type: 'string' } } });
// Four installers at a time each read and copy 12,000 files, with a virus scanner looking on.
const quiet = { windowsHide: true, timeout: 900000 }, PATIENCE = 300000;
const run = promisify(execFile), started = Date.now();
const assert = (value, message) => { if (!value) throw new Error(message); };
const pause = (ms = 100) => new Promise((done) => setTimeout(done, ms));
const seconds = () => Math.round((Date.now() - started) / 100) / 10;
const reportFile = resolve(options.report ?? '.artifacts/upgrade-check/report.json');
const TITLE = 'Add a greeting file', TEAM = { name: 'Upgrade check', seats: [{ product: 'opencode', lead: true }, { product: 'qoder' }] };

async function published(version) {
  const name = `converoom-${version}-windows-x64.zip`, file = resolve('.artifacts/published', name);
  if (!existsSync(file)) {
    const response = await fetch(`https://github.com/zuychin03/converoom/releases/download/v${version}/${name}`, { signal: globalThis.AbortSignal.timeout(600000) });
    assert(response.ok, `${name} was not downloaded: ${response.status}`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file + '.part', Buffer.from(await response.arrayBuffer()));
    await rename(file + '.part', file);
  }
  assert(createHash('sha256').update(await readFile(file)).digest('hex') === RELEASES[version], `${file} is not the bundle that was published. Delete it and run this again`);
  return file;
}
async function unpack(zip, folder) {
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:CONVEROOM_CHECK_ZIP, $env:CONVEROOM_CHECK_FOLDER)'],
  { ...quiet, env: { ...process.env, CONVEROOM_CHECK_ZIP: zip, CONVEROOM_CHECK_FOLDER: folder } });
  return folder;
}
const manifestOf = async (bundle) => JSON.parse(await readFile(join(bundle, 'bundle.json'), 'utf8'));

async function upgradeFrom(version, next, work, browser, step) {
  const root = join(work, version), home = join(root, 'home'), data = join(root, 'data'), project = join(root, 'project'), agents = join(root, 'agents');
  const system = join(process.env.SystemRoot, 'System32'), temp = join(home, 'AppData/Local/Temp');
  for (const folder of [temp, join(home, 'AppData/Roaming'), project, join(agents, 'node_modules/stand-in')]) await mkdir(folder, { recursive: true });
  const own = Object.fromEntries(['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramData', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'].map((name) => [name, process.env[name]]));
  const env = { ...own, windir: process.env.SystemRoot, USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, 'AppData/Local'), APPDATA: join(home, 'AppData/Roaming'), TEMP: temp, TMP: temp,
    CONVEROOM_DATA_DIR: data, CONVEROOM_CREDENTIAL_STORE: 'file',
    PATH: [join(data, 'bin'), agents, system, join(system, 'WindowsPowerShell/v1.0'), join(process.env.ProgramFiles, 'Git/cmd')].join(';') };
  // As npm installs an agent: a launcher that names a script under node_modules.
  for (const { product } of TEAM.seats) {
    await writeFile(join(agents, product + '.ps1'), `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "node$exe"  "$basedir/node_modules/stand-in/${product}.mjs" $args\nexit $LASTEXITCODE\n`);
    await writeFile(join(agents, 'node_modules/stand-in', product + '.mjs'), `process.argv.splice(2, 0, '${product}');\nawait import('${pathToFileURL(resolve('tests/fixtures/upgrade-agent.mjs'))}');\n`);
  }
  const git = async (...args) => (await run(join(process.env.ProgramFiles, 'Git/cmd/git.exe'), args, { ...quiet, cwd: project, env })).stdout.trim();
  const install = async (bundle) => (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', resolve('tests/fixtures/windows-bundle-install.ps1'),
    '-Bundle', bundle, '-DataDirectory', data], { ...quiet, env })).stdout;

  // A line typed in a new terminal.
  const terminal = (line) => ['cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd: home, env, windowsHide: true, windowsVerbatimArguments: true }];
  const type = async (line) => {
    const [file, args, settings] = terminal(line);
    return run(file, args, { ...settings, timeout: PATIENCE }).then(({ stdout }) => ({ code: 0, output: stdout.trim() }), (error) => ({ code: error.code ?? 1, output: `${error.stdout}${error.stderr}`.trim() }));
  };
  const typed = async (line) => {
    const { code, output } = await type(line);
    assert(code === 0, `"${line}" ended with ${code}:\n${output}`);
    return output;
  };
  let running;
  async function start(line, folder = data) {
    const [file, args, settings] = terminal(line), child = spawn(file, args, { ...settings, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { output += text; });
    const ended = new Promise((done) => child.once('exit', done));
    running = { child, ended };
    // Onboarding starts Converoom first and registers the agents after that.
    const ready = line.includes('onboard') ? 'Ctrl+C stops this local runtime.' : 'Ctrl+C stops the runtime.';
    for (const limit = Date.now() + PATIENCE; !output.includes(ready); await pause())
      assert(child.exitCode === null && Date.now() < limit, `"${line}" did not start Converoom:\n${output.slice(-1500)}`);
    const { url } = JSON.parse(await readFile(join(folder, 'runtime.json'), 'utf8')), code = /Browser pairing code: (\S+)/.exec(output)?.[1];
    const paired = await fetch(url + '/api/pair', { method: 'POST', headers: { origin: url, 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    assert(paired.ok, `The pairing code was refused: ${paired.status}`);
    const cookie = String(paired.headers.get('set-cookie')).split(';')[0], headers = { origin: url, cookie };
    const { csrf } = await (await fetch(url + '/api/session', { headers })).json();
    return {
      url, version: (await (await fetch(url + '/health')).json()).version,
      command: async (name, words) => {
        const response = await fetch(url + '/api/commands', { method: 'POST', headers: { ...headers, 'x-csrf-token': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ name, args: words }) });
        const answer = await response.json();
        assert(response.ok, `${name} was refused: ${JSON.stringify(answer.error)}`);
        return answer.result;
      },
      state: async (room) => (await fetch(`${url}/api/state${room ? '?room=' + room : ''}`, { headers })).json(),
      page: async (path, look) => {
        const context = await browser.newContext({ viewport: { width: 1280, height: 800 } }), errors = [];
        try {
          await context.addCookies([{ name: cookie.split('=')[0], value: cookie.slice(cookie.indexOf('=') + 1), url }]);
          const page = await context.newPage();
          page.on('pageerror', (error) => errors.push(error.message));
          await page.goto(url + path);
          await look(page);
          assert(!errors.length, `The page has errors: ${errors.join('; ')}`);
        } finally { await context.close(); }
      },
      stop: async () => {
        await typed(`converoom stop --data-dir "${folder}"`);
        const code = await Promise.race([ended, pause(20000).then(() => 'still open')]);
        assert(code === 0, `The terminal running Converoom ended with ${code}:\n${output.slice(-1500)}`);
        assert(!existsSync(join(folder, 'runtime.lock')), 'The runtime lock is still there after converoom stop');
        running = undefined;
      },
    };
  }

  // The agents keep the command that onboarding registered, so what is asked here is asked as their own chats would.
  async function connections() {
    const toml = await readFile(join(home, '.codex/config.toml'), 'utf8'), value = (key) => JSON.parse(new RegExp(`^${key} = (.*)$`, 'm').exec(toml)[1]);
    const { command, args } = JSON.parse(await readFile(join(home, '.claude.json'), 'utf8')).mcpServers.converoom;
    return { codex: { command: value('command'), args: value('args') }, claude: { command, args } };
  }
  async function ask({ command, args }, name, words) {
    const client = new Client({ name: 'upgrade-check', version: '1' }, { capabilities: {} });
    await client.connect(new StdioClientTransport({ command, args, env, stderr: 'ignore' }));
    try {
      const answer = await client.callTool({ name, arguments: words });
      assert(!answer.isError, `${name} was refused: ${answer.content[0].text}`);
      return JSON.parse(answer.content[0].text).result;
    } finally { await client.close(); }
  }
  const bound = async (to, node) => {
    for (const [product, { command, args }] of Object.entries(await connections()))
      assert(resolve(command) === join(data, 'tools', 'node-v' + node, 'node.exe') && resolve(args[0]) === join(data, 'runtime', to, 'dist/cli.js'),
        `${product} is connected with ${command} ${args[0]}, not with ${to} on Node ${node}`);
  };

  try {
    const old = await unpack(await published(version), join(root, 'bundle')), oldNode = (await manifestOf(old)).nodeVersion, { version: to, nodeVersion: node } = await manifestOf(next);
    await install(old);
    await rm(old, { recursive: true, force: true });
    let app = await start('converoom onboard --products codex,claude --no-open');
    assert(app.version === version, `This is ${app.version}`);
    await bound(version, oldNode);
    step(`installed, two agents connected`);

    await git('init', '-q', '-b', 'main');
    for (const [key, value] of [['core.autocrlf', 'false'], ['user.name', 'Upgrade check'], ['user.email', 'check@example.invalid']]) await git('config', key, value);
    await writeFile(join(project, 'README.md'), 'A project\n');
    await git('add', '.');
    await git('commit', '-q', '-m', 'Start');
    const { roomId } = await ask((await connections()).codex, 'room_open', { goal: TITLE, team: TEAM.seats, resultType: 'build', projectDir: project, clientKey: randomUUID() });
    await app.command('policy_update', { roomId, policy: { cooldownMs: 1 } });
    const reaches = async (stage) => {
      for (const limit = Date.now() + PATIENCE; ; await pause(400)) {
        const state = await app.state(roomId), room = state.conductors.find((row) => row.roomId === roomId);
        if (room.stage === stage) return state;
        assert(!room.blocked && Date.now() < limit, `The room did not reach ${stage}: ${JSON.stringify({ room, turns: state.turns.map(({ status, reason }) => ({ status, reason })) })}`);
      }
    };
    const plan = (await reaches('approval')).plans.find((row) => row.status === 'proposed');
    await app.command('plan_approve', { roomId, planId: plan.id, digest: plan.digest });
    const { branch } = (await reaches('done')).results[0];
    assert(await git('show', branch + ':greeting.txt') === 'Hello', 'The room did not make its branch');
    const { id: _id, createdAt: _at, ...team } = await app.command('team_save', TEAM);
    const earlier = join(root, 'backup by ' + version);
    await app.command('backup_request', { path: earlier });
    const kept = { read: await ask((await connections()).codex, 'room_read', { roomId }), exported: await app.command('room_export', { roomId }) };
    await app.stop();
    step(`made ${branch}, saved a team and backed up`);

    // What the owner has, in a Converoom that has just started.
    const check = async (whole = true) => {
      const state = await app.state(roomId), exported = await app.command('room_export', { roomId });
      assert(state.rooms.some((room) => room.id === roomId && room.title === TITLE) && state.conductors.some((room) => room.roomId === roomId && room.stage === 'done')
        && state.results.some((result) => result.branch === branch), 'The finished room is not in the list with its result');
      assert(state.teams.some((saved) => saved.name === team.name && isDeepStrictEqual(saved.seats, team.seats)), 'The saved team is not there: ' + JSON.stringify(state.teams));
      assert(isDeepStrictEqual(exported.events, kept.exported.events) && (!whole || exported.digest === kept.exported.digest), 'The room exports differently');
      await app.page('/?room=' + roomId, async (page) => {
        await page.getByRole('heading', { name: TITLE }).first().waitFor({ timeout: 30000 });
        await page.getByText(branch).first().waitFor({ timeout: 30000 });
      });
      if (!whole) return;
      const both = await connections();
      assert(isDeepStrictEqual(await ask(both.codex, 'room_read', { roomId }), kept.read), "The connected agent reads something else in the room");
      assert(Array.isArray(await ask(both.claude, 'room_list', {})), 'The other connected agent is not answered');
    };

    const said = await install(next);
    assert(said.includes(`Upgraded Converoom from ${version} to ${to}.`), 'The installer did not upgrade:\n' + said);
    await bound(to, node);
    // As the guide says of the earlier Node, once no agent runs from it.
    if (oldNode !== node) await rm(join(data, 'tools', 'node-v' + oldNode), { recursive: true });
    app = await start('converoom start');
    assert(app.version === to, `After the upgrade this is ${app.version}`);
    await check();
    const { path: later } = await app.command('backup_request', {});
    await app.stop();
    step(`upgraded to ${to}: the room, its export, the team and both agents are as they were`);

    for (const backup of [earlier, later]) {
      const folder = join(root, 'restored-' + (backup === earlier ? version : to));
      const told = await typed(`converoom restore --input "${backup}" --data-dir "${folder}"`);
      assert(told.startsWith('Restored 1 room from'), told);
      app = await start(`converoom start --data-dir "${folder}"`, folder);
      await check(false);
      await app.stop();
    }
    step(`restored the backup made by ${version} and the one made by ${to}`);

    const back = await typed('converoom recover --rollback');
    assert(back.startsWith(`Rolled back to Converoom ${version}.`), back);
    await bound(version, node);
    app = await start('converoom start');
    assert(app.version === version, `After the rollback this is ${app.version}`);
    await check();
    await app.stop();
    step(`rolled back to ${version}: all of it is there again`);
    return { oldNode, node, branch };
  } finally {
    if (running) {
      await type('converoom stop');
      await Promise.race([running.ended, pause(5000)]);
      if (running.child.exitCode === null) await run('taskkill.exe', ['/PID', String(running.child.pid), '/T', '/F'], quiet).catch(() => {});
    }
  }
}

// The real path: a CI runner spells its temp folder with an 8.3 short name, and Converoom registers the agents with the real one.
const work = await realpath(await mkdtemp(join(tmpdir(), 'cvv-upgrade-'))), results = [];
let browser;
try {
  const given = resolve(options.bundle ?? JSON.parse(await readFile('.artifacts/windows-bundle/latest.json', 'utf8')).archive);
  const next = (await stat(given)).isDirectory() ? given : await unpack(given, join(work, 'next')), { version: to } = await manifestOf(next);
  browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  for (const version of options.from ?? []) assert(RELEASES[version], `This knows the bundles of ${Object.keys(RELEASES).join(', ')}, not of ${version}`);
  await Promise.all((options.from ?? Object.keys(RELEASES)).map(async (version) => {
    const result = { from: version, to, steps: [] }, step = (text) => { result.steps.push({ text, at: seconds() }); console.log(`[${seconds()} s] ${version}: ${text}`); };
    results.push(result);
    if (version === to) { result.outcome = 'skipped'; step('is this version, so there is nothing to upgrade'); return; }
    try {
      Object.assign(result, await upgradeFrom(version, next, work, browser, step), { outcome: 'passed' });
      await rm(join(work, version), { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (error) { Object.assign(result, { outcome: 'failed', error: error.message }); step('FAILED: ' + error.message); }
  }));
} finally {
  await browser?.close();
  const failed = !results.length || results.some((result) => result.outcome === 'failed');
  await mkdir(dirname(reportFile), { recursive: true });
  await writeFile(reportFile, JSON.stringify({ seconds: seconds(), results }, null, 2) + '\n');
  if (failed) { process.exitCode = 1; console.log(`What is left is in ${work}`); }
  else await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
