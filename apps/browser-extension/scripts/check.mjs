#!/usr/bin/env node
// ビルド済み Chrome MV3 拡張機能 (dist/) の整合性・マニフェスト参照ファイル実在チェック

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, '..');
const distDir = resolve(appRoot, 'dist');

function assert(condition, message) {
  if (!condition) {
    throw new Error(`[check:extension] ${message}`);
  }
}

function resolveInsideDist(relPath, label) {
  assert(typeof relPath === 'string' && relPath.trim().length > 0, `${label} が空または文字列ではありません`);
  assert(!isAbsolute(relPath), `${label} は相対パスである必要があります: ${relPath}`);
  const normalizedRel = relPath.split('#')[0].split('?')[0];
  const fullPath = resolve(distDir, normalizedRel);
  const relFromDist = relative(distDir, fullPath);
  assert(
    relFromDist.length > 0 && !relFromDist.startsWith('..') && !isAbsolute(relFromDist),
    `${label} が dist ディレクトリ外を参照しています: ${relPath}`,
  );
  assert(existsSync(fullPath) && statSync(fullPath).isFile(), `${label} の実ファイルが存在しません: ${fullPath}`);
  return fullPath;
}

function verifyHtmlLocalAssets(htmlPath, label) {
  const html = readFileSync(htmlPath, 'utf8');
  assert(html.trim().length > 0, `${label} が空です: ${htmlPath}`);
  const baseDir = dirname(htmlPath);
  const attrRegex = /<(?:script|link|img)\b[^>]*(?:src|href)=["']([^"']+)["'][^>]*>/gi;
  for (const match of html.matchAll(attrRegex)) {
    const rawRef = match[1]?.trim() ?? '';
    if (
      !rawRef ||
      rawRef.startsWith('#') ||
      rawRef.startsWith('http://') ||
      rawRef.startsWith('https://') ||
      rawRef.startsWith('data:')
    ) {
      continue;
    }
    const cleanRef = rawRef.split('#')[0].split('?')[0];
    const assetPath = resolve(baseDir, cleanRef);
    const relFromDist = relative(distDir, assetPath);
    assert(
      relFromDist.length > 0 && !relFromDist.startsWith('..') && !isAbsolute(relFromDist),
      `${label} 内のアセット参照が dist 外です: ${rawRef}`,
    );
    assert(
      existsSync(assetPath) && statSync(assetPath).isFile(),
      `${label} が参照する実ファイルが存在しません: ${rawRef} -> ${assetPath}`,
    );
  }
}

const manifestPath = resolve(distDir, 'manifest.json');
assert(existsSync(manifestPath), `dist/manifest.json が存在しません: ${manifestPath}`);

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
assert(manifest.manifest_version === 3, `manifest_version は 3 である必要があります: ${manifest.manifest_version}`);

// Service Worker 実在確認
resolveInsideDist(manifest.background?.service_worker, 'manifest.background.service_worker');

// Icons 実在 & PNG マジックバイト確認
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
for (const size of ['16', '32', '48', '128']) {
  const iconPath = resolveInsideDist(manifest.icons?.[size], `manifest.icons["${size}"]`);
  assert(readFileSync(iconPath).subarray(0, 8).equals(PNG_MAGIC), `manifest.icons["${size}"] が有効な PNG ではありません`);
  const actionIconPath = resolveInsideDist(
    manifest.action?.default_icon?.[size],
    `manifest.action.default_icon["${size}"]`,
  );
  assert(
    readFileSync(actionIconPath).subarray(0, 8).equals(PNG_MAGIC),
    `manifest.action.default_icon["${size}"] が有効な PNG ではありません`,
  );
}
resolveInsideDist('icons/logo.svg', 'icons/logo.svg');

// Side Panel 実在 & ローカルアセット確認
const sidepanelHtmlPath = resolveInsideDist(
  manifest.side_panel?.default_path,
  'manifest.side_panel.default_path',
);
verifyHtmlLocalAssets(sidepanelHtmlPath, 'sidepanel HTML');

// Options ページ (options_ui.page または options_page) 実在 & ローカルアセット確認
const optionsPageRel = manifest.options_ui?.page ?? manifest.options_page;
assert(
  typeof optionsPageRel === 'string' && optionsPageRel.trim().length > 0,
  'dist/manifest.json に options_ui.page または options_page が定義されていません',
);
const optionsPageLabel = manifest.options_ui?.page ? 'manifest.options_ui.page' : 'manifest.options_page';
const optionsHtmlPath = resolveInsideDist(optionsPageRel, optionsPageLabel);
verifyHtmlLocalAssets(optionsHtmlPath, 'options HTML');

// Coverage ダッシュボード実在 & ローカルアセット確認
const coverageHtmlPath = resolveInsideDist('coverage/coverage.html', 'coverage.html');
verifyHtmlLocalAssets(coverageHtmlPath, 'coverage HTML');
resolveInsideDist('coverage/coverage.js', 'coverage.js');
resolveInsideDist('coverage/coverage.css', 'coverage.css');

console.log(
  `[check:extension] OK: manifest.json (${optionsPageLabel}=${optionsPageRel}, side_panel=${manifest.side_panel.default_path}, sw=${manifest.background.service_worker}, coverage=coverage/coverage.html)`,
);
