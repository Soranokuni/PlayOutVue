import { defineConfig } from 'vitest/config'

// The graphics against the approved look, in a real browser. Apart from the
// unit tests because it needs Chrome: `npx vitest run --config vitest.graphics.config.ts`.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/graphics/**/*.test.ts'],
    testTimeout: 600_000,
  },
})
