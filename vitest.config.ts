import { defineConfig } from 'vitest/config';

/*
 * The tests share one database (.env.test), so the files run one after the other. Every request of a file comes from one
 * address: the per-address request limits are lifted (the tests of the account's own limits do not depend on them).
 */
export default defineConfig({
  test: {
    environment: 'node',
    env: { NODE_ENV: 'test', RATE_LIMIT_MAX: '1000000', AUTH_RATE_LIMIT_MAX: '1000000' },
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/helpers/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
