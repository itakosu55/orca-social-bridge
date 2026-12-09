#!/usr/bin/env node
// Chrome MV3 拡張機能ビルドスクリプト（esbuild で純粋 ESM にバンドルし dist/ へ出力）

import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, '..');
const repoRoot = resolve(appRoot, '../..');
const distDir = resolve(appRoot, 'dist');

rmSync(distDir, { recursive: true, force: true });
mkdirSync(resolve(distDir, 'sidepanel'), { recursive: true });
mkdirSync(resolve(distDir, 'options'), { recursive: true });
mkdirSync(resolve(distDir, 'coverage'), { recursive: true });
mkdirSync(resolve(distDir, 'icons'), { recursive: true });

// ワークスペース内の TypeScript ソースへ直接解決することで、単体ビルドでも最新実装を取り込む
const workspaceAlias = {
  '@orca-social-bridge/core': resolve(repoRoot, 'packages/core/src/browser.ts'),
  '@orca-social-bridge/extension-core': resolve(repoRoot, 'packages/extension-core/src/index.ts'),
  '@orca-social-bridge/adapter-discord-cdp': resolve(repoRoot, 'packages/adapters/discord-cdp/src/index.ts'),
};

await Promise.all([
  build({
    entryPoints: [resolve(appRoot, 'src/service-worker.ts')],
    outfile: resolve(distDir, 'service-worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    alias: workspaceAlias,
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(appRoot, 'src/sidepanel/sidepanel.ts')],
    outfile: resolve(distDir, 'sidepanel/sidepanel.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    alias: workspaceAlias,
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(appRoot, 'src/options/options.ts')],
    outfile: resolve(distDir, 'options/options.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    alias: workspaceAlias,
    sourcemap: false,
  }),
  build({
    entryPoints: [resolve(appRoot, 'src/coverage/coverage.ts')],
    outfile: resolve(distDir, 'coverage/coverage.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    alias: workspaceAlias,
    sourcemap: false,
  }),
]);

copyFileSync(resolve(appRoot, 'manifest.json'), resolve(distDir, 'manifest.json'));
copyFileSync(resolve(appRoot, 'src/sidepanel/sidepanel.html'), resolve(distDir, 'sidepanel/sidepanel.html'));
copyFileSync(resolve(appRoot, 'src/sidepanel/sidepanel.css'), resolve(distDir, 'sidepanel/sidepanel.css'));
copyFileSync(resolve(appRoot, 'src/options/options.html'), resolve(distDir, 'options/options.html'));
copyFileSync(resolve(appRoot, 'src/options/options.css'), resolve(distDir, 'options/options.css'));
copyFileSync(resolve(appRoot, 'src/coverage/coverage.html'), resolve(distDir, 'coverage/coverage.html'));
copyFileSync(resolve(appRoot, 'src/coverage/coverage.css'), resolve(distDir, 'coverage/coverage.css'));
for (const iconFile of ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png', 'logo.svg']) {
  copyFileSync(resolve(appRoot, 'icons', iconFile), resolve(distDir, 'icons', iconFile));
}

console.log(`[browser-extension] ビルド完了: ${distDir}`);
