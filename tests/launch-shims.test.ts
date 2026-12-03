import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import { consoleScript, executable } from '../packages/adapters/src/process.js';

// The two shapes npm writes for a global command on Windows: a native program, and a script run by node.
const nativeShim = `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent
if ($MyInvocation.ExpectingInput) {
  $input | & "$basedir/node_modules/@vendor/cli/bin/vendor.exe"   $args
} else {
  & "$basedir/node_modules/@vendor/cli/bin/vendor.exe"   $args
}
exit $LASTEXITCODE
`;
const scriptShim = `#!/usr/bin/env pwsh
$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent
$exe=""
if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) { $exe=".exe" }
if (Test-Path "$basedir/node$exe") {
  if ($MyInvocation.ExpectingInput) {
    $input | & "$basedir/node$exe"  "$basedir/node_modules/@vendor/tool/bin/tool.js" $args
  } else {
    & "$basedir/node$exe"  "$basedir/node_modules/@vendor/tool/bin/tool.js" $args
  }
} else {
  & "node$exe"  "$basedir/node_modules/@vendor/tool/bin/tool.js" $args
}
exit $LASTEXITCODE
`;

let dir: string;
// executable() answers with real paths, and a temp folder can be spelled with 8.3 short names, as on a CI runner (RUNNER~1).
beforeEach(async () => { dir = await realpath(await mkdtemp(join(tmpdir(), 'converoom-shims-'))); vi.stubEnv('PATH', dir + delimiter + (process.env.PATH ?? '')); });
afterEach(async () => { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });
const file = async (path: string, text = '') => { await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, text); return path; };

it.skipIf(process.platform !== 'win32')('runs the native program behind an npm shim, so its stdin stays a live pipe', async () => {
  const native = await file(join(dir, 'node_modules', '@vendor', 'cli', 'bin', 'vendor.exe'));
  await file(join(dir, 'vendor.ps1'), nativeShim);
  expect(await executable('vendor')).toEqual({ command: native, args: [] });
});
it.skipIf(process.platform !== 'win32')('runs the script behind an npm shim with the node beside the shim', async () => {
  const script = await file(join(dir, 'node_modules', '@vendor', 'tool', 'bin', 'tool.js')), node = await file(join(dir, 'node.exe'));
  await file(join(dir, 'tool.ps1'), scriptShim);
  expect(await executable('tool')).toEqual({ command: node, args: [script] });
});
it.skipIf(process.platform !== 'win32')('keeps the PowerShell route for a script that is not an npm shim or whose target is missing', async () => {
  const own = await file(join(dir, 'own.ps1'), '& "$PSScriptRoot\\\\real.exe" $args\n'), gone = await file(join(dir, 'gone.ps1'), nativeShim.replaceAll('vendor.exe', 'gone.exe'));
  for (const [name, path] of [['own', own], ['gone', gone]])
    expect(await executable(name)).toEqual({ command: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path] });
});

it('writes the line for a console window so that every word is a quoted literal', () => {
  expect(consoleScript('Sign in to Codex', 'C:\\Program Files\\Dan\'s tools\\codex.exe', ['login', '$(calc) & more']))
    .toBe("$Host.UI.RawUI.WindowTitle = 'Sign in to Codex'; Write-Host 'Sign in to Codex. Close this window when you have finished.'; " +
      "& 'C:\\Program Files\\Dan''s tools\\codex.exe' 'login' '$(calc) & more'");
});
