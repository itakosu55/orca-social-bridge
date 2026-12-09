import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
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
    });
    handles.push(handle);

    // Seed routing rule, sample message & masked webhook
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
});
