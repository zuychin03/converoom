// Follows the install guide from the first command to the last, as a person would, then compares what is left with what the guide says stays.
// The commands are read from the guide, so a wrong one fails here. With --new-user every terminal belongs to a new standard Windows
// account, on a GitHub machine only. Without it an empty home folder stands in. That does not hold back an installer that works for the
// whole computer, so such a run always adds -LocalOnly and finds a winget that installs nothing.
//   node scripts/clean-install.mjs --bundle ZIP | --npm TGZ [--new-user] [--local-only] [--guide FILE] [--report FILE]
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { chromium } from '@playwright/test';

const { values: options } = parseArgs({ options: { bundle: { type: 'string' }, npm: { type: 'string' }, 'new-user': { type: 'boolean' },
  'local-only': { type: 'boolean' }, guide: { type: 'string' }, report: { type: 'string' } } });
const fromBundle = !!options.bundle, newUser = !!options['new-user'], payload = resolve(options.bundle ?? options.npm ?? '');
let localOnly = !newUser || !!options['local-only'];
if (!options.bundle === !options.npm) throw new Error('Name one of --bundle ZIP and --npm TGZ');
const guideFile = options.guide ?? (fromBundle ? 'docs/WINDOWS_INSTALL.md' : 'README.md');
const reportFile = resolve(options.report ?? '.artifacts/clean-install/report.json');
const started = Date.now(), report = { from: basename(payload), account: newUser ? 'new standard Windows user' : 'empty home folder', steps: [] };
const assert = (value, message) => { if (!value) throw new Error(message); };
const pause = (ms = 100) => new Promise((done) => setTimeout(done, ms));
const seconds = () => Math.round((Date.now() - started) / 100) / 10;
const step = (name, detail = {}) => { report.steps.push({ name, at: seconds(), ...detail }); console.log(`[${seconds()} s] ${name}`); };

const guide = (await readFile(guideFile, 'utf8')).replaceAll('\r\n', '\n');
const block = (heading, language) => {
  const section = guide.split(/^## /m).find((part) => part.startsWith(heading + '\n'));
  const found = section?.match(new RegExp('^```' + language + '\\n([\\s\\S]*?)^```', 'm'))?.[1].trim();
  assert(found, `${guideFile} has no ${language} commands under "${heading}"`);
  return found.split('\n');
};
const says = (text) => { assert(guide.includes(text), `${guideFile} no longer says: ${text}`); return text; };
const command = (text) => { says('`' + text + '`'); return text; };

const user = 'cvclean', password = randomBytes(18).toString('base64') + 'aA1!';
const helper = (action, extra, env = {}) => ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
  resolve('scripts/clean-install-user.ps1'), '-Action', action, '-Name', user, ...extra], { windowsHide: true, env: { ...process.env, CONVEROOM_CLEAN_PASSWORD: password, ...env } }];
const windows = process.env.SystemRoot, node = dirname(process.execPath);
const machinePath = [join(windows, 'system32'), windows, join(windows, 'System32/Wbem'), join(windows, 'System32/WindowsPowerShell/v1.0'),
  join(process.env.ProgramFiles, 'Git/cmd'), join(process.env.ProgramFiles, 'Tailscale'), ...(fromBundle ? [] : [node])].map((path) => resolve(path)).join(';');
let root, home, data, lines, standIn, ownPath = '';

async function prepare() {
  if (newUser) {
    await promisify(execFile)(...helper('create', ['-MachinePath', machinePath]));
    home = join(process.env.SystemDrive + '\\', 'Users', user);
    await mkdir(lines = join(process.env.ProgramData, 'converoom-clean-install'), { recursive: true });
    // The folder of the new account does not exist until its first terminal.
    await type('Set-ExecutionPolicy Restricted -Scope CurrentUser -Force', { directory: windows, minutes: 4 });
    // Installing for the whole computer needs an administrator's approval, which the new user cannot give. So the runner, which is one, installs
    // Tailscale first, with the installer's own words. Git is on GitHub's machines already.
    if (fromBundle && !localOnly) {
      const done = await promisify(execFile)('winget.exe', ['install', '--id', 'Tailscale.Tailscale', '--exact', '--source', 'winget', '--silent', '--accept-source-agreements',
        '--accept-package-agreements', '--disable-interactivity'], { windowsHide: true, timeout: 300000 }).then(() => 'worked', (error) => `failed (${error.code}): ${(error.stdout || error.message).trim().slice(-600)}`);
      report.wingetAsAdministrator = done;
      if (done !== 'worked') { localOnly = true; console.log('::warning::winget could not install Tailscale here, so the guide is followed with -LocalOnly. ' + done.replace(/\s+/g, ' ')); }
    }
    // Node's own Windows installer sets this prefix and puts it on the user PATH; the zip that GitHub's machines use does neither.
    if (!fromBundle) {
      await writeFile(join(node, 'node_modules/npm/npmrc'), 'prefix=${APPDATA}\\npm\n');
      await type(`Set-ItemProperty 'HKCU:\\Environment' Path -Type ExpandString -Value (([string](Get-Item 'HKCU:\\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')).TrimEnd(';') + ';' + $env:APPDATA + '\\npm').TrimStart(';')`);
    }
  } else {
    root = await mkdtemp(join(tmpdir(), 'converoom-clean-install-'));
    home = join(root, 'home');
    await mkdir(lines = join(root, 'lines'));
    for (const folder of ['AppData/Local/Temp', 'AppData/Roaming/npm', 'Downloads', 'stand-ins']) await mkdir(join(home, folder), { recursive: true });
    // Onboarding opens the page through explorer.exe, which would be the browser of the person running this. where.exe does nothing with either's words.
    for (const name of ['explorer.exe', 'winget.exe']) await copyFile(join(windows, 'System32/where.exe'), join(home, 'stand-ins', name));
    const keep = ['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'PUBLIC', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'OS'];
    standIn = { ...Object.fromEntries(keep.map((name) => [name, process.env[name]])), windir: windows, USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, 'AppData/Local'),
      APPDATA: join(home, 'AppData/Roaming'), TEMP: join(home, 'AppData/Local/Temp'), TMP: join(home, 'AppData/Local/Temp'), npm_config_prefix: join(home, 'AppData/Roaming/npm'),
      CONVEROOM_CREDENTIAL_STORE: 'file', PSExecutionPolicyPreference: 'Restricted' };
    // The installer reads the user PATH from the registry, so it finds the agents of the person running this, and so must a new terminal.
    ownPath = (await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Console]::Out.Write([Environment]::GetEnvironmentVariable('Path', 'User'))"], { windowsHide: true })).stdout;
  }
  data = join(home, 'AppData/Local/Converoom');
}

// A new terminal, with one line typed in it. Its PATH is what a terminal opened at that moment gets.
const terminals = new Set();
let typedLines = 0;
function terminal(line, { directory = home, prompt = 'powershell' } = {}) {
  // Windows takes at most 1024 characters when it starts a program as another user, so the line is read from a file. It is not run as a
  // script file, which is refused here.
  const text = join(lines, `${++typedLines}.txt`);
  writeFileSync(text, `$ProgressPreference='SilentlyContinue'\n${line}\n$ok=$?; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (!$ok) { exit 1 }`);
  const [program, words] = prompt === 'cmd' ? ['cmd.exe', `/d /s /c "${line}"`]
    : ['powershell.exe', `-NoLogo -NoProfile -NonInteractive -OutputFormat Text -Command "& ([scriptblock]::Create([System.IO.File]::ReadAllText('${text}')))"`];
  let child;
  if (newUser) {
    const [file, args, settings] = helper('run', ['-Directory', directory], { CONVEROOM_CLEAN_PROGRAM: join(windows, prompt === 'cmd' ? 'System32' : 'System32/WindowsPowerShell/v1.0', program),
      CONVEROOM_CLEAN_ARGUMENTS: words });
    child = spawn(file, args, { ...settings, stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    const installed = existsSync(join(data, 'bin')) ? [join(data, 'bin')] : [];
    const PATH = [join(home, 'stand-ins'), machinePath, ...installed, join(home, 'AppData/Roaming/npm'), ownPath].join(';');
    child = spawn(program, [words], { cwd: directory, windowsHide: true, windowsVerbatimArguments: true, env: { ...standIn, PATH }, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  const open = { line: line.split('\n')[0].slice(0, 200), output: '', code: undefined };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text) => { open.output += text; });
  open.ended = new Promise((done) => { child.once('error', (error) => { open.output += error.message; done(1); }); child.once('exit', done); })
    .then(async (code) => { await pause(200); terminals.delete(open); return open.code = code ?? 1; });
  terminals.add(open);
  return open;
}
const shown = (open) => open.output.trim().split(/\r?\n/).slice(-25).join('\n').replace(/(pairing code: )\S+/gi, '$1(hidden)');
async function type(line, settings = {}) {
  const open = terminal(line, settings), limit = settings.minutes ?? 2;
  const code = await Promise.race([open.ended, pause(limit * 60000).then(() => 'late')]);
  assert(code !== 'late', `"${open.line}" did not end within ${limit} minutes:\n${shown(open)}`);
  assert(code === 0, `"${open.line}" ended with ${code}:\n${shown(open)}`);
  return open.output.trim();
}
async function shows(open, text, minutes) {
  for (const end = Date.now() + minutes * 60000; !open.output.includes(text); await pause()) {
    assert(open.code === undefined, `"${open.line}" ended with ${open.code} before it said "${text}":\n${shown(open)}`);
    assert(Date.now() < end, `"${open.line}" did not say "${text}" within ${minutes} minutes:\n${shown(open)}`);
  }
}

const running = async () => JSON.parse(await readFile(join(data, 'runtime.json'), 'utf8'));
async function pair(open) {
  const code = open.output.match(/Browser pairing code: (\S+)/)?.[1], { url } = await running();
  assert(code, `No pairing code in the terminal:\n${shown(open)}`);
  const browser = await chromium.launch({ channel: 'msedge', args: ['--no-proxy-server'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(url);
    await page.getByLabel('Pairing code').fill(code);
    await page.getByRole('button', { name: 'Connect to Converoom' }).click();
    await page.getByRole('heading', { level: 1, name: 'New room' }).waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: 'Start room' }).waitFor({ timeout: 20000 });
    return { page, browser, version: browser.version() };
  } catch (error) { await browser.close(); throw error; }
}
async function stop(open) {
  await type(command('converoom stop'), shell);
  const code = await Promise.race([open.ended, pause(20000).then(() => 'still open')]);
  assert(code === 0, `The terminal running Converoom ended with ${code} after converoom stop:\n${shown(open)}`);
  assert(!existsSync(join(data, 'runtime.lock')), 'The runtime lock is still there after converoom stop');
}

// npm's own PowerShell launcher is a script file too, which a default Windows 11 does not run, so npm's steps are typed in Command Prompt.
const shell = fromBundle ? {} : { prompt: 'cmd' };
const facts = async () => JSON.parse(await type(`$groups = [Security.Principal.WindowsIdentity]::GetCurrent().Groups.Value
$where = @{}; foreach ($name in 'git','node','npm.cmd','tailscale','winget','codex','converoom') { $found = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1; $where[$name] = if ($found) { [string]$found.Source } else { $null } }
$version = if ($where['winget']) { try { [string](& winget --version) } catch { 'does not start: ' + $_.Exception.Message } } else { $null }
$system = Get-CimInstance Win32_OperatingSystem
$credentials = @(${newUser ? "cmdkey.exe /list | Select-String 'Converoom/' | ForEach-Object { $_.Line.Trim() }" : ''})
[Console]::Out.Write((ConvertTo-Json -Compress -Depth 4 @{ user = [Environment]::UserName; administrator = ($groups -contains 'S-1-5-32-544'); profile = $env:USERPROFILE; policy = [string](Get-ExecutionPolicy)
  windows = $system.Caption + ' ' + $system.BuildNumber; commands = $where; winget = $version; credentials = $credentials
  path = @(([string](Get-Item 'HKCU:\\Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')).Split(';') | Where-Object { $_ })
  running = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($env:LOCALAPPDATA + '\\Converoom', 'OrdinalIgnoreCase') } | ForEach-Object { $_.Path }) }))
$global:LASTEXITCODE = 0`));
// Everything in the home folder but what Windows, the browser and npm keep there for themselves. An npm package and a folder two levels below the
// data folder count as one entry.
async function files(folder = home, inside = '') {
  const found = [];
  for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
    const path = inside + entry.name, own = path.startsWith('AppData/Local/Converoom');
    if (/^(ntuser|(Contacts|Favorites|Links|Saved Games|Searches)\/|Desktop\/Microsoft Edge\.lnk$|(.*\/)?desktop\.ini$)/i.test(path) || /^AppData\/(LocalLow|Roaming\/(Microsoft|npm-cache)|Local\/(Microsoft|Packages|Temp|npm-cache|ConnectedDevicesPlatform|D3DSCache|PlaceholderTileLogoFolder|Comms|VirtualStore|Publishers))/.test(path)) continue;
    if (entry.isDirectory() && !(own && path.split('/').length > 4) && !/\/node_modules\/(@[^/]+\/)?[^@/][^/]*$/.test(path)) found.push(...await files(join(folder, entry.name), path + '/'));
    else if (!entry.isSymbolicLink()) found.push(path + (entry.isDirectory() ? '/' : ''));
  }
  return found;
}

let opened;
try {
  await prepare();
  const before = await facts();
  report.machine = { windows: before.windows, administrator: before.administrator, policy: before.policy, commands: before.commands, winget: before.winget };
  assert(before.policy === 'Restricted', `Scripts are not off, as they are on a default Windows 11: ${before.policy}`);
  if (newUser) {
    assert(!before.administrator && before.user === user && before.profile.toLowerCase() === home.toLowerCase(), 'The terminal does not belong to the new standard user');
    assert(!before.commands.codex && !before.commands.converoom && !!before.commands.node === !fromBundle, 'The new user does not start clean: ' + JSON.stringify(before.commands));
  }
  else assert(before.commands.git && before.commands.winget?.startsWith(join(home, 'stand-ins')), 'This run could install Git on this computer: ' + JSON.stringify(before.commands));
  step('The account is ready');

  const place = join(home, 'Downloads'), zone = '[ZoneTransfer]\r\nZoneId=3\r\n';
  if (newUser) await type(`New-Item -ItemType Directory -Force '${place}' | Out-Null`);
  const download = join(place, basename(payload));
  await copyFile(payload, download);
  await writeFile(download + ':Zone.Identifier', zone);
  const found = await files();

  if (fromBundle) {
    const folder = download.replace(/\.zip$/, '');
    await type(`Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${download}', '${folder}')`, { minutes: 4 });
    // Extract All in Explorer passes the mark of a downloaded zip on to every file.
    const marked = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    for (let i = 0; i < marked.length; i += 64) await Promise.all(marked.slice(i, i + 64).map((entry) => writeFile(join(entry.parentPath, entry.name) + ':Zone.Identifier', zone)));
    if (!options.guide) assert((await readFile(join(folder, 'INSTALL.md'), 'utf8')).replaceAll('\r\n', '\n') === (await readFile('docs/WINDOWS_INSTALL.md', 'utf8')).replaceAll('\r\n', '\n'),
      "The bundle's guide is not this one");
    step('Extracted, every file marked as downloaded', { files: marked.length });
    assert(!/^\.\\\S+\.ps1/m.test(guide), 'The guide runs a script file directly, which a default Windows 11 refuses');
    const [line, ...more] = block('Install in one run', 'powershell');
    assert(!more.length, 'The guide no longer installs with one command');
    report.tailscale = localOnly ? 'left out with -LocalOnly' : 'as the guide says';
    opened = terminal(line + (localOnly ? ' -LocalOnly' : '') + (newUser ? '' : ' -NoPath'), { directory: folder });
    await shows(opened, 'Ctrl+C stops this local runtime.', 8);
  } else {
    const lines = block('Local npm / npx installation', 'sh'), last = lines.pop();
    says('On a default Windows 11, type these in Command Prompt.');
    assert(last === 'converoom start', 'The README no longer ends the npm steps with converoom start');
    assert(lines[0]?.includes('@converoom/cli@preview'), 'The README no longer installs @converoom/cli@preview');
    for (const line of lines) await type(line.replace('@converoom/cli@preview', `"${download}"`), { ...shell, minutes: 5 });
    opened = terminal(last, shell);
    await shows(opened, 'Ctrl+C stops the runtime.', 1);
  }
  step('Installed and running');
  let session = await pair(opened);
  await session.browser.close();
  step('Paired in Edge, New room is open', { edge: session.version });

  const { commands } = await facts();
  assert(commands.converoom?.toLowerCase().startsWith(home.toLowerCase()), 'A new terminal does not find the installed converoom: ' + commands.converoom);
  const doctor = JSON.parse(await type(command('converoom doctor'), shell));
  assert(doctor.dataDir.toLowerCase() === resolve(data).toLowerCase(), 'Room data is not in the usual folder: ' + doctor.dataDir);
  if (newUser) assert(doctor.credentialStorage.store === 'Windows Credential Manager', 'Credentials are not in Credential Manager: ' + JSON.stringify(doctor.credentialStorage));
  const codex = doctor.products.find((product) => product.product === 'codex');
  if (fromBundle) assert(codex.installed && codex.credentialStored !== 'none saved', 'Codex is not installed and connected: ' + JSON.stringify(codex));
  step('converoom doctor answers in a new terminal', { node: doctor.node, credentials: doctor.credentialStorage.store, codex: codex.version ?? codex.installed });
  await stop(opened);
  opened = terminal(command('converoom start'), shell);
  await shows(opened, 'Ctrl+C stops the runtime.', 1);
  session = await pair(opened);
  step('Stopped, started again from a new terminal and paired');

  try {
    await session.page.goto(new URL('/?view=settings', session.page.url()).href);
    const backups = session.page.getByRole('region', { name: 'Backups' });
    await backups.getByRole('button', { name: 'Back up now' }).click();
    await backups.getByText('Backed up', { exact: true }).waitFor({ timeout: 20000 });
  } finally { await session.browser.close(); }
  const [own] = (await readdir(join(data, 'backups'))).filter((name) => name.startsWith('backup-'));
  await access(join(data, 'backups', own, 'backup.json'));
  await stop(opened);
  opened = undefined;
  // Not converoom backup: it asks a person at a real terminal for a code, so that no program can run it.
  step('Backed up from Settings, then stopped');

  const installed = await files(), after = await facts();
  report.installed = { files: installed.filter((path) => !found.includes(path) && !path.startsWith('Downloads/')), path: after.path.filter((entry) => !before.path.includes(entry)), credentials: after.credentials };
  if (newUser && fromBundle) assert(after.credentials.length === 1, 'One agent is connected, so one credential was expected: ' + after.credentials.join(', '));
  await type(command('converoom uninstall'), shell);
  assert(JSON.stringify(await files()) === JSON.stringify(installed), 'converoom uninstall changed files before it was confirmed');
  const said = await type(command('converoom uninstall --confirm'), shell);
  if (!fromBundle) await type(command('npm uninstall --global @converoom/cli'), { ...shell, minutes: 4 });
  step('Uninstalled');

  if (fromBundle) says('Git, Tailscale, the bundled Node and the agent CLIs under `tools` with their PATH entries, and room data remain.');
  else says("Room data, backups, the bundle's Node and agent CLIs, and your other settings stay.");
  const last = await facts(), left = (await files()).filter((path) => !found.includes(path) && !path.startsWith('Downloads/'));
  const stays = [/^AppData\/Local\/Converoom\/(converoom2\.sqlite(-wal|-shm)?|backups\/.*|artefacts\/.*|tools\/(node-v[\d.]+|agents)\/)$/, /^\.codex\//];
  report.left = { files: left, path: last.path.filter((entry) => !before.path.includes(entry)), credentials: last.credentials, running: last.running };
  // Asking for their version makes the agents of the person running this write a few files of their own.
  if (!newUser) stays.push(/^(\.cursor|\.local\/share\/opencode|AppData\/Local\/cursor-compile-cache)\//);
  const extra = left.filter((path) => !stays.some((rule) => rule.test(path)));
  assert(!extra.length, 'Left behind, and the guide does not say so: ' + extra.join(', '));
  assert(!last.credentials.length, 'Left in Credential Manager: ' + last.credentials.join(', '));
  assert(!last.running.length, 'Still running: ' + last.running.join(', '));
  const changed = before.path.filter((entry) => !last.path.includes(entry));
  assert(!changed.length, 'Taken off the user PATH, or changed: ' + changed.join(', '));
  const paths = report.left.path.filter((entry) => !/\\Converoom\\tools\\(node-v[\d.]+|agents)$/i.test(entry));
  assert(!paths.length, 'Left on the user PATH: ' + paths.join(', '));
  const config = await readFile(join(home, '.codex/config.toml'), 'utf8').catch(() => '');
  assert(!/converoom/i.test(config), "Converoom is still in Codex's settings:\n" + config);
  assert(existsSync(join(data, 'converoom2.sqlite')) && existsSync(join(data, 'backups', own, 'backup.json')), 'Room data or the backup is gone after the uninstall');
  assert(said.includes(resolve(data)), 'The uninstall did not say where room data stays');
  step('Only what the guide names is left');
  report.outcome = 'passed';
} catch (error) { report.outcome = 'failed'; report.error = error.message; process.exitCode = 1; }
finally {
  report.seconds = seconds();
  if (terminals.size) {
    const meta = await running().catch(() => undefined);
    if (meta) await fetch(meta.url + '/local/stop', { method: 'POST', headers: { Authorization: 'Bearer ' + meta.controlToken, 'content-type': 'application/json' }, body: '{}',
      signal: globalThis.AbortSignal.timeout(5000) }).catch(() => {});
    await Promise.race([Promise.all([...terminals].map((open) => open.ended)), pause(10000)]);
  }
  await mkdir(dirname(reportFile), { recursive: true });
  await writeFile(reportFile, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
  if (report.outcome === 'passed' && root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  else if (root) console.log('Kept for a look: ' + root);
  process.exit();
}
