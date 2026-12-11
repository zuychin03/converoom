import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Git-heavy tests take up to 13 seconds alone on a developer machine and have taken 21 on a slow CI runner.
    testTimeout: 60000,
    hookTimeout: 20000,
    // Polls wait on runtime ticks, which a loaded CI runner can delay past the 1 second default.
    expect: { poll: { timeout: 10000 } },
    // 6 workers took the suite from 13 to 6 minutes on a 16-thread laptop. The 4-core CI runner stays at 2.
    maxWorkers: process.env.CI ? 2 : 6,
    isolate: true,
    // Fixture data folders must not write to the developer's Windows Credential Manager; tests/credentials.test.ts covers it.
    env: { CONVEROOM_CREDENTIAL_STORE: 'file' },
  },
});
