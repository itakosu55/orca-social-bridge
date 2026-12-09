#!/usr/bin/env node
/**
 * Deterministic SVG -> PNG brand icon generator using Chromium via playwright-core.
 * Renders canonical SVGs from `assets/brand/` at exact pixel dimensions into:
 *   - `apps/browser-extension/icons/`
 *   - `apps/web-console/public/`
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function findBrowserExecutable() {
  const envOverride =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim() ||
    process.env.CHROME_PATH?.trim() ||
    process.env.CLE_BROWSER_PATH?.trim();
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }

  const msPwRoot = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(msPwRoot)) {
    const dirs = readdirSync(msPwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const candidate = join(msPwRoot, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }

  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function readPngDimensions(buf) {
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(pngMagic)) {
    throw new Error('Output is not a valid PNG file');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

const TARGETS = [
  // Chrome Extension icons
  {
    src: 'assets/brand/logo-compact.svg',
    out: 'apps/browser-extension/icons/icon-16.png',
    size: 16,
    transparent: true,
  },
  {
    src: 'assets/brand/logo-compact.svg',
    out: 'apps/browser-extension/icons/icon-32.png',
    size: 32,
    transparent: true,
  },
  {
    src: 'assets/brand/logo.svg',
    out: 'apps/browser-extension/icons/icon-48.png',
    size: 48,
    transparent: true,
  },
  {
    src: 'assets/brand/logo.svg',
    out: 'apps/browser-extension/icons/icon-128.png',
    size: 128,
    transparent: true,
  },
  // iOS & PWA icons
  {
    src: 'assets/brand/logo-maskable.svg',
    out: 'apps/web-console/public/apple-touch-icon.png',
    size: 180,
    transparent: false,
  },
  {
    src: 'assets/brand/logo.svg',
    out: 'apps/web-console/public/icons/icon-192.png',
    size: 192,
    transparent: true,
  },
  {
    src: 'assets/brand/logo.svg',
    out: 'apps/web-console/public/icons/icon-512.png',
    size: 512,
    transparent: true,
  },
  {
    src: 'assets/brand/logo-maskable.svg',
    out: 'apps/web-console/public/icons/icon-maskable-192.png',
    size: 192,
    transparent: false,
  },
  {
    src: 'assets/brand/logo-maskable.svg',
    out: 'apps/web-console/public/icons/icon-maskable-512.png',
    size: 512,
    transparent: false,
  },
];

async function main() {
  const executablePath = findBrowserExecutable();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    for (const target of TARGETS) {
      const svgRaw = readFileSync(resolve(repoRoot, target.src), 'utf8');
      const outPath = resolve(repoRoot, target.out);
      mkdirSync(dirname(outPath), { recursive: true });

      const context = await browser.newContext({
        viewport: { width: target.size, height: target.size },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();

      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: ${target.size}px;
    height: ${target.size}px;
    overflow: hidden;
    background: ${target.transparent ? 'transparent' : '#0B1120'};
  }
  svg {
    display: block;
    width: ${target.size}px;
    height: ${target.size}px;
  }
</style>
</head>
<body>${svgRaw}</body>
</html>`;

      await page.setContent(html, { waitUntil: 'load' });
      const pngBuffer = await page.screenshot({
        type: 'png',
        omitBackground: target.transparent,
        clip: { x: 0, y: 0, width: target.size, height: target.size },
      });
      await context.close();

      const { width, height } = readPngDimensions(pngBuffer);
      if (width !== target.size || height !== target.size) {
        throw new Error(
          `Dimension mismatch for ${target.out}: expected ${target.size}x${target.size}, got ${width}x${height}`,
        );
      }
      writeFileSync(outPath, pngBuffer);
      console.log(`Generated ${target.out} (${width}x${height}, ${pngBuffer.byteLength} bytes)`);
    }
  } finally {
    await browser.close();
  }
}

await main();
