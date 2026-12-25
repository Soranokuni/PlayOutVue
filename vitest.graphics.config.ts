import { defineConfig } from 'vitest/config'

// The graphics against the approved look, in a real browser. Apart from the
// unit tests because it needs Chrome: `npx vitest run --config vitest.graphics.config.ts`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/graphics/**/*.test.ts'],
    globalSetup: ['tests/graphics/harness.mjs'],
    testTimeout: 600_000,
    // The first load of the pages can be slow on a busy runner.
    hookTimeout: 60_000,
  },
})
