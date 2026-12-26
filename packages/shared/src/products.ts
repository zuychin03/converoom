export const PRODUCT_IDS = ['codex', 'cursor', 'claude', 'opencode', 'antigravity', 'kiro', 'qoder', 'grok'] as const;
export type Product = typeof PRODUCT_IDS[number];
interface ProductProfile {
  label: string;
  command: string;
  protocol: 'app-server' | 'acp' | 'cli' | 'polling';
  managedArgs: readonly string[];
  // The CLI's own update command, as its help lists it (codex 0.164.0, claude 2.1.319, opencode 2.1.4 and agy 1.5.22, read 03/12/2026).
  // A product without one is updated with its own installer.
  update?: readonly string[];
  // The CLI's own sign-in command, from the same help (Cursor's from agent 2026.12.23). Antigravity has none: its CLI asks for sign-in when it is started.
  signIn?: readonly string[];
  config: readonly string[];
  skills: readonly string[];
}
export const PRODUCT_PROFILES: Record<Product, ProductProfile> = {
  codex: { label: 'Codex', command: 'codex', protocol: 'app-server', managedArgs: [], update: ['update'], signIn: ['login'],
    config: ['.codex', 'config.toml'], skills: ['.codex', 'skills', 'converoom-room'] },
  // Cursor 2026.12.23 refuses a session in a folder it was not told to trust, and a room's folders are new to it.
  cursor: { label: 'Cursor', command: 'agent', protocol: 'acp', managedArgs: ['acp', '--trust'], signIn: ['login'],
    config: ['.cursor', 'mcp.json'], skills: ['.cursor', 'skills', 'converoom-room'] },
  claude: { label: 'Claude Code', command: 'claude', protocol: 'cli', managedArgs: [], update: ['update'], signIn: ['auth', 'login'],
    config: ['.claude.json'], skills: ['.claude', 'skills', 'converoom-room'] },
  opencode: { label: 'OpenCode', command: 'opencode', protocol: 'acp', managedArgs: ['acp'], update: ['upgrade'], signIn: ['auth', 'login'],
    config: ['.config', 'opencode', 'opencode.json'], skills: ['.config', 'opencode', 'skills', 'converoom-room'] },
  antigravity: { label: 'Antigravity', command: 'agy', protocol: 'acp', managedArgs: ['acp'], update: ['update'], signIn: [],
    config: ['.gemini', 'config', 'mcp_config.json'], skills: ['.gemini', 'antigravity-cli', 'skills', 'converoom-room'] },
  kiro: { label: 'Kiro', command: 'kiro-cli', protocol: 'acp', managedArgs: ['acp', '--agent-engine=v3', '--auth-method=cli'],
    config: ['.kiro', 'settings', 'mcp.json'], skills: ['.kiro', 'skills', 'converoom-room'] },
  qoder: { label: 'Qoder', command: 'qoder', protocol: 'acp', managedArgs: ['--acp'],
    config: ['.qoder', 'settings.json'], skills: ['.qoder', 'skills', 'converoom-room'] },
  grok: { label: 'Grok Build', command: 'grok', protocol: 'acp', managedArgs: ['--no-auto-update', 'agent', 'stdio'],
    config: ['.grok', 'config.toml'], skills: ['.grok', 'skills', 'converoom-room'] },
};
export function isProduct(value: string): value is Product {
  return (PRODUCT_IDS as readonly string[]).includes(value);
}
export function isManagedProduct(value: string): value is Product {
  return isProduct(value) && PRODUCT_PROFILES[value].protocol !== 'polling';
}
