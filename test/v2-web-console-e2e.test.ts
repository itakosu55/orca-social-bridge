import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCanonicalEnvelope, parseRoutingTable } from '@orca-social-bridge/domain';
import {
  createBridgeServer,
  findCleBrowserExecutable,
  loadBridgeConfig,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v3-e2e-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'e2e-smoke-token-1234',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
    },
    { envFile: '__nonexistent__.env', cwd: dir },
  );
}

async function seedE2eDaemon(handle: BridgeServerHandle): Promise<void> {
  await handle.v2.manageConfigUseCase.updateConfig({
    patch: {
      'routing.table': parseRoutingTable({
        version: 1,
        defaultAction: { type: 'store_only', reason: 'default' },
        rules: [
          {
            id: 'e2e-gmail-rule',
            name: 'E2E Gmail Rule',
            priority: 100,
            enabled: true,
            when: { op: 'eq', field: 'source', value: 'gmail' },
            action: {
              type: 'deliver',
              targetBotId: 'community-bot',
              webhookRef: 'community-bot',
              debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
              deliverHandled: true,
            },
          },
        ],
      }),
    },
    summary: 'Seed E2E routing rule',
  });

  await handle.v2.ingestUseCase.execute(
    parseCanonicalEnvelope({
      source: 'gmail',
      itemKey: 'e2e-item-1',
      conversationKey: 'gmail:thread:e2e-t1',
      scope: 'direct',
      containers: [{ kind: 'mailbox', id: 'INBOX', name: 'Inbox' }],
      sender: { id: 'bob@example.org', displayName: 'Bob', domain: 'example.org', kind: 'human' },
      tags: ['Orca/Inbox'],
      signals: ['direct_message'],
      content: { rawText: 'E2E smoke check message', normalizedText: 'E2E smoke check message', attachments: [] },
      traits: { category: 'primary', isArchived: false },
      timestamps: { occurredAt: '2026-12-09T09:00:00.000Z', capturedAt: '2026-12-09T09:00:01.000Z' },
    }),
  );
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(innerWidth);
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 3 Headless Browser Smoke E2E (Playwright + Ephemeral Daemon)', () => {
  it('completes ticket login, SSE Live sync, and navigates all 4 console screens with zero console/page errors', async () => {
    const browserPath = findCleBrowserExecutable();
    expect(browserPath).not.toBeNull();

    const distDir = resolve(process.cwd(), 'apps/web-console/dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const dir = makeTempDir();
    const handle = createBridgeServer({
      config: makeConfig(dir),
      webConsoleDistDir: distDir,
      outboxFlushIntervalMs: 60_000,
      topologyInspectorOptions: {
        execRunner: async (_file, args) => {
          const joined = args.join(' ');
          if (joined.startsWith('bot list')) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify([
                { name: 'community-bot', status: 'active' },
                { name: 'Unrelated Bot', status: 'active' },
              ]),
            };
          }
          if (joined.startsWith('automations list')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
          }
          if (joined.startsWith('webhooks list')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
          }
          if (joined.startsWith('bot tools')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify({ own: [], inherited: [], problems: [] }) };
          }
          return { exitCode: 1, stderr: '', stdout: '' };
        },
      },
    });
    handles.push(handle);
    await seedE2eDaemon(handle);

    const { port, url } = await handle.start();
    expect(port).not.toBe(48731);

    const { ticket } = handle.v2.issueAuthTicket(60_000);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    const browser = await chromium.launch({
      executablePath: browserPath!,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    try {
      const context = await browser.newContext();
      const page = await context.newPage();

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });

      await page.goto(`${url}/?ticket=${encodeURIComponent(ticket)}`, { waitUntil: 'domcontentloaded' });

      // Wait for SSE Live badge & verify ?ticket= was stripped from URL
      await page.getByTestId('sse-status-badge').waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="sse-status-badge"]')?.textContent?.includes('Live'),
        undefined,
        { timeout: 10_000 },
      );

      expect(new URL(page.url()).search).toBe('');

      const cookies = await context.cookies();
      const sessionCookie = cookies.find((c) => c.name === 'osb_session');
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie?.httpOnly).toBe(true);
      expect(sessionCookie?.sameSite).toBe('Strict');

      // Screen 1: Topology & Pending Outbox batch visible
      await page.getByText('gmail:thread:e2e-t1').waitFor({ timeout: 5_000 });

      // Screen 2: Smart Routing & Dry-Run execution against live daemon
      await page.getByRole('tab', { name: /2\. スマートルーティング/ }).click();
      await page.getByLabel('Rule name e2e-gmail-rule').waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: 'Dry-Run を実行' }).click();
      await page.getByTestId('digest-char-meter').waitFor({ timeout: 5_000 });

      // Screen 3: Settings & Auth Lifecycle
      await page.getByRole('tab', { name: /3\. 設定・認証一元管理/ }).click();
      await page.getByText('SQLite FTS5 保持ポリシー & メンテナンス').waitFor({ timeout: 5_000 });

      // Screen 4: Metrics, Audit Log & DLQ
      await page.getByRole('tab', { name: /4\. 統計・監査ログ/ }).click();
      await page.getByRole('heading', { name: /Dead-Letter Queue/ }).waitFor({ timeout: 5_000 });
      await page.getByRole('heading', { name: /Audit Log/ }).waitFor({ timeout: 5_000 });

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);

  it('supports mobile viewport (390x844), Login Gate brand logo, bottom tab navigation, Topology Card/Graph toggle, and zero horizontal overflow across all screens', async () => {
    const browserPath = findCleBrowserExecutable();
    expect(browserPath).not.toBeNull();

    const distDir = resolve(process.cwd(), 'apps/web-console/dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const dir = makeTempDir();
    const handle = createBridgeServer({
      config: makeConfig(dir),
      webConsoleDistDir: distDir,
      outboxFlushIntervalMs: 60_000,
      topologyInspectorOptions: {
        execRunner: async (_file, args) => {
          const joined = args.join(' ');
          if (joined.startsWith('bot list')) {
            return {
              exitCode: 0,
              stderr: '',
              stdout: JSON.stringify([
                { name: 'community-bot', status: 'active' },
                { name: 'Unrelated Bot', status: 'active' },
              ]),
            };
          }
          if (joined.startsWith('automations list')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
          }
          if (joined.startsWith('webhooks list')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
          }
          if (joined.startsWith('bot tools')) {
            return { exitCode: 0, stderr: '', stdout: JSON.stringify({ own: [], inherited: [], problems: [] }) };
          }
          return { exitCode: 1, stderr: '', stdout: '' };
        },
      },
    });
    handles.push(handle);
    await seedE2eDaemon(handle);

    const { url } = await handle.start();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    const browser = await chromium.launch({
      executablePath: browserPath!,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    try {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      const page = await context.newPage();

      page.on('console', (msg) => {
        if (msg.type() === 'error') {
          consoleErrors.push(msg.text());
        }
      });
      page.on('pageerror', (err) => {
        pageErrors.push(err.message);
      });

      // 1. Login Gate on mobile viewport: verify /logo.svg loads cleanly & zero horizontal overflow
      await page.goto(url, { waitUntil: 'networkidle' });
      await page.getByLabel('BRIDGE_TOKEN').waitFor({ timeout: 10_000 });

      const loginLogoState = await page.evaluate(() => {
        const img = document.querySelector('img[src="/logo.svg"]') as HTMLImageElement | null;
        return img ? { complete: img.complete, naturalWidth: img.naturalWidth } : null;
      });
      expect(loginLogoState).not.toBeNull();
      expect(loginLogoState!.complete).toBe(true);
      expect(loginLogoState!.naturalWidth).toBeGreaterThan(0);
      await assertNoHorizontalOverflow(page);

      // Sign in via BRIDGE_TOKEN
      await page.getByLabel('BRIDGE_TOKEN').fill('e2e-smoke-token-1234');
      await page.getByRole('button', { name: 'セッションを開始する' }).click();

      await page.getByTestId('sse-status-badge').waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="sse-status-badge"]')?.textContent?.includes('Live'),
        undefined,
        { timeout: 10_000 },
      );

      // Mobile bottom tab bar visible
      await page.getByTestId('mobile-bottom-nav').waitFor({ state: 'visible', timeout: 5_000 });

      // 2. Screen 1 (Topology): Card List View active by default on mobile; unrelated bot hidden until toggled
      await page.getByTestId('topology-card-list').waitFor({ state: 'visible', timeout: 5_000 });
      expect(await page.getByTestId('topology-graph-view').count()).toBe(0);
      await page.getByText('gmail:thread:e2e-t1').waitFor({ timeout: 5_000 });
      expect(await page.getByTestId('topology-card-bot:Unrelated Bot').count()).toBe(0);
      await page.getByTestId('toggle-excluded-bots').click();
      await page.getByTestId('topology-card-bot:Unrelated Bot').waitFor({ state: 'visible', timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      // Tap a topology card -> opens bottom sheet -> close it
      await page.getByTestId('topology-card-source:discord').click();
      await page.getByTestId('topology-detail-sheet').waitFor({ state: 'visible', timeout: 5_000 });
      await assertNoHorizontalOverflow(page);
      await page.getByRole('button', { name: 'Close drawer' }).click();
      await page.getByTestId('topology-detail-sheet').waitFor({ state: 'hidden', timeout: 5_000 });

      // Toggle to Graph View & back to Card List View
      await page.getByTestId('topology-mode-graph').click();
      await page.getByTestId('topology-graph-view').waitFor({ state: 'visible', timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      await page.getByTestId('topology-mode-cards').click();
      await page.getByTestId('topology-card-list').waitFor({ state: 'visible', timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      // 3. Screen 2 (Routing) via mobile bottom nav
      await page.getByTestId('mobile-nav-routing').click();
      await page.getByLabel('Rule name e2e-gmail-rule').waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: 'Dry-Run を実行' }).click();
      await page.getByTestId('digest-char-meter').waitFor({ timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      // 4. Screen 3 (Config) via mobile bottom nav
      await page.getByTestId('mobile-nav-config').click();
      await page.getByText('SQLite FTS5 保持ポリシー & メンテナンス').waitFor({ timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      // 5. Screen 4 (Metrics & Audit) via mobile bottom nav
      await page.getByTestId('mobile-nav-metrics').click();
      await page.getByRole('heading', { name: /Dead-Letter Queue/ }).waitFor({ timeout: 5_000 });
      await page.getByRole('heading', { name: /Audit Log/ }).waitFor({ timeout: 5_000 });
      await page.getByTestId('mobile-audit-cards').waitFor({ state: 'visible', timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
