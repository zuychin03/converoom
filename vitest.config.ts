import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Git-heavy tests take up to 13 seconds alone on a developer machine and have taken 21 on a slow CI runner.
    testTimeout: 60000,
    hookTimeout: 20000,
    // Polls wait on runtime ticks, which a loaded CI runner can delay past the 1 second default.
    expect: { poll: { timeout: 10000 } },
    maxWorkers: 2,
    isolate: true,
    // Fixture data folders must not write to the developer's Windows Credential Manager; tests/credentials.test.ts covers it.
    // Rooms in these tests ask for every turn and tool, so each approval step can be driven by hand; tests/default-mode.test.ts covers the standing rules.
    env: { CONVEROOM_CREDENTIAL_STORE: 'file', CONVEROOM_APPROVALS: 'ask' },
  },
});
