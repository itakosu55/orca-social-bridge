import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
      '@orca-social-bridge/domain': resolve(__dirname, '../../packages/domain/src/index.ts'),
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/v2': 'http://127.0.0.1:48731',
      '/v1': 'http://127.0.0.1:48731',
      '/mcp': 'http://127.0.0.1:48731',
    },
  },
});
