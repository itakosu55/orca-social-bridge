import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@orca-social-bridge/core': resolve(__dirname, 'packages/core/src/index.ts'),
      '@orca-social-bridge/orca-sink': resolve(__dirname, 'packages/orca-sink/src/index.ts'),
      '@orca-social-bridge/bridge-daemon': resolve(__dirname, 'packages/bridge-daemon/src/index.ts'),
      '@orca-social-bridge/extension-core': resolve(__dirname, 'packages/extension-core/src/index.ts'),
      '@orca-social-bridge/adapter-discord-cdp': resolve(__dirname, 'packages/adapters/discord-cdp/src/index.ts'),
      '@orca-social-bridge/domain': resolve(__dirname, 'packages/domain/src/index.ts'),
      '@orca-social-bridge/application': resolve(__dirname, 'packages/application/src/index.ts'),
      '@orca-social-bridge/infra-sqlite': resolve(__dirname, 'packages/infra-sqlite/src/index.ts'),
      '@': resolve(__dirname, 'apps/web-console/src'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'test/**/*.test.ts',
      'apps/web-console/src/**/*.test.tsx',
    ],
    testTimeout: 15_000,
  },
});
