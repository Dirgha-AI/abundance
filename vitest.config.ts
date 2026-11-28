import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.ts'],
    exclude: ['node_modules', 'dist'],
    testTimeout: 30000,
    hookTimeout: 30000,
    // Two workers, not one per core. Every file that builds an engine opens its own
    // PostgreSQL pool, and with one worker per file the pools pile up until the server
    // answers "sorry, too many clients already". The connection budget is the binding
    // constraint for this suite, not CPU.
    maxWorkers: 2,
    // Code coverage thresholds — ensure SOTA test coverage for security-critical code
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/bank/**', 'src/routes/**', 'src/compliance/**', 'src/security/**', 'src/custody/**'],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 75,
        statements: 85,
      },
    },
  },
  resolve: {
    alias: {
      '@': './src',
    },
  },
});
