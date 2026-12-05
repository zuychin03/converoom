import { spawn } from 'node:child_process';
import { ConveroomError } from '../../../packages/shared/src/contracts.js';

// The operating system's own folder chooser and file manager, for the owner sitting at this computer.
const unavailable = (what: string) => new ConveroomError('capability_unavailable', what, 409);
const NO_CHOOSER = 'The folder chooser could not open on this computer. Type the folder\'s full path instead';
// The chosen path leaves PowerShell as Base64, so a name outside the console's code page arrives whole.
const WINDOWS_CHOOSER = [
  '$ProgressPreference = \'SilentlyContinue\'',
  'Add-Type -AssemblyName System.Windows.Forms',
  // A dialog owned by a topmost window opens above the browser instead of behind it.
  '$top = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
  '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
  '$dialog.Description = \'Choose the project folder\'',
  'if ($dialog.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) {',
  '  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath)))',
  '}',
].join('\n');

// Runs the chooser to its end. Nothing comes back when the signal closed it.
function ask(command: string, args: string[], signal: AbortSignal): Promise<{ code: number; out: string; err: string } | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (b: Buffer) => { out = (out + b.toString()).slice(-65536); });
    child.stderr.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-4096); });
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('error', () => { signal.removeEventListener('abort', stop); reject(unavailable(NO_CHOOSER)); });
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      resolve(signal.aborted ? undefined : { code: code ?? -1, out, err });
    });
  });
}

export async function pickSystemFolder(signal: AbortSignal): Promise<string | undefined> {
  if (process.platform === 'win32') {
    const done = await ask('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
      Buffer.from(WINDOWS_CHOOSER, 'utf16le').toString('base64')], signal);
    if (done && done.code !== 0) throw unavailable(NO_CHOOSER);
    return (done && Buffer.from(done.out.trim(), 'base64').toString('utf8')) || undefined;
  }
  if (process.platform === 'darwin') {
    const done = await ask('osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose the project folder")'], signal);
    // osascript ends with error -128 when the owner cancels.
    if (!done || (done.code !== 0 && /-128|cancel/i.test(done.err))) return undefined;
    if (done.code !== 0) throw unavailable(NO_CHOOSER);
    return done.out.trim().replace(/(.)\/$/, '$1') || undefined;
  }
  throw unavailable('Choosing a folder in a window works on Windows and macOS. Type the folder\'s full path instead');
}

export function openSystemFolder(path: string): Promise<void> {
  // Explorer reads its own command line and splits an unquoted path at a comma. A drive root must stay unquoted: its last backslash would escape the quote.
  const windows = process.platform === 'win32';
  const command = windows ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const target = windows && !/^[a-zA-Z]:\\$/.test(path) ? '"' + path.replace(/\\+$/, '') + '"' : path;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [target], { detached: true, stdio: 'ignore', windowsVerbatimArguments: windows });
    child.once('error', () => reject(unavailable('The file manager could not be started on this computer. The folder is ' + path)));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}
