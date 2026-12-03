import { executable, openConsole, run } from './process.js';
import { claudeEnv } from './claude.js';
import { PRODUCT_PROFILES, type Product } from '../../shared/src/products.js';
import { ConveroomError } from '../../shared/src/contracts.js';

export interface UpdateResult {
  product: Product;
  ok: boolean;
  before?: string;
  after?: string;
  // The last of what the vendor's updater printed.
  output: string;
  // Set when the agent came back signed out: whether its sign-in window was opened, or the owner has to start it.
  signIn?: 'opened' | 'needed';
}

// Starts a vendor's own updater at the owner's request and reports what it printed. The updater decides what it downloads and installs;
// Converoom adds no source, version or flag of its own.
export async function updateProduct(product: Product, cwd: string,
  { env = {}, waitMs = 600000 }: { env?: NodeJS.ProcessEnv; waitMs?: number } = {}): Promise<UpdateResult> {
  const profile = PRODUCT_PROFILES[product];
  if (!profile.update)
    throw new ConveroomError('update_unsupported', `Converoom knows no update command for ${profile.label}. Update it with its own installer`, 409);
  const entry = await executable(profile.command).catch(() => undefined);
  const version = async () => {
    if (!entry) return undefined;
    const result = await run(entry.command, [...entry.args, '--version'], cwd, 20000, env).catch(() => undefined);
    return result?.exitCode === 0 ? result.output.trim().split('\n').at(-1) : undefined;
  };
  const before = await version();
  if (!entry || before === undefined) throw new ConveroomError('not_installed', `${profile.label} is not installed on this machine`, 409);
  // A parent Claude Code session's variables would point the updater at that session's install.
  const result = await run(entry.command, [...entry.args, ...profile.update], cwd, waitMs, product === 'claude' ? claudeEnv(env) : env);
  const output = (result.timedOut ? `The updater did not finish in ${Math.round(waitMs / 60000)} minutes and was stopped.\n` : '') + result.output.trim().slice(-4000);
  const after = await version();
  return { product, ok: result.exitCode === 0 && !result.timedOut, before, ...(after ? { after } : {}), output };
}

// Opens the vendor's own sign-in in a console window for the owner. The owner signs in with the vendor there, in its prompt or the
// browser page it opens; Converoom starts the command and sees nothing of the sign-in. Returns the command as the owner would type it.
export async function openSignIn(product: Product, cwd: string): Promise<string> {
  const profile = PRODUCT_PROFILES[product];
  if (!profile.signIn)
    throw new ConveroomError('sign_in_unsupported', `Converoom knows no sign-in command for ${profile.label}. Sign in through ${profile.label} itself`, 409);
  const entry = await executable(profile.command).catch(() => undefined);
  if (!entry) throw new ConveroomError('not_installed', `${profile.label} is not installed on this machine`, 409);
  openConsole('Sign in to ' + profile.label, entry.command, [...entry.args, ...profile.signIn], cwd);
  return [profile.command, ...profile.signIn].join(' ');
}
