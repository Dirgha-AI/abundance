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
