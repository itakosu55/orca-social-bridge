import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_GDG_BOT_ID,
  DEFAULT_INBOX_ROUTER_BOT_ID,
  DEFAULT_OSAKA_UNIV_BOT_ID,
} from '@orca-social-bridge/domain';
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
  const dir = mkdtempSync(join(tmpdir(), 'osb-review-e2e-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'review-e2e-token-9999',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
    },
    { envFile: '__nonexistent__.env', cwd: dir },
  );
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Daily Review Web Console E2E (Desktop + Mobile 390x844)', () => {
  it('renders review status cards, temporary JST unlock, crawl policy selector, batch audit items, and zero overflow on desktop and 390x844 mobile', async () => {
    const browserPath = findCleBrowserExecutable();
    expect(browserPath).not.toBeNull();

    const distDir = resolve(process.cwd(), 'apps/web-console/dist');
    expect(existsSync(join(distDir, 'index.html'))).toBe(true);

    const dir = makeTempDir();
    // Use 04:10 JST so seeding a committed batch is inside window
    const nowMs = Date.parse('2026-12-11T19:10:00Z');
    const handle = createBridgeServer({
      config: makeConfig(dir),
      webConsoleDistDir: distDir,
      outboxFlushIntervalMs: 60_000,
      clock: {
        now: () => nowMs,
        setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
        clearTimeout: (id) => globalThis.clearTimeout(id as ReturnType<typeof setTimeout>),
      },
      topologyInspectorOptions: {
        execRunner: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
      },
    });
    handles.push(handle);

    await handle.v2.manageConfigUseCase.updateConfig({
      summary: 'Seed bot directory and review config',
      patch: {
        'orca.bot_directory': {
          version: 1,
          updatedAt: '2026-12-11T19:00:00Z',
          bots: {
            [DEFAULT_GDG_BOT_ID]: {
              botId: DEFAULT_GDG_BOT_ID,
              currentName: 'Google Developer Groups',
              lastKnownName: 'Google Developer Groups',
              status: 'active',
              aliases: [],
              updatedAt: '2026-12-11T19:00:00Z',
            },
            [DEFAULT_OSAKA_UNIV_BOT_ID]: {
              botId: DEFAULT_OSAKA_UNIV_BOT_ID,
              currentName: '大阪大学',
              lastKnownName: '大阪大学',
              status: 'active',
              aliases: [],
              updatedAt: '2026-12-11T19:00:00Z',
            },
            [DEFAULT_INBOX_ROUTER_BOT_ID]: {
              botId: DEFAULT_INBOX_ROUTER_BOT_ID,
              currentName: 'Inbox Router',
              lastKnownName: 'Inbox Router',
              status: 'active',
              aliases: [],
              updatedAt: '2026-12-11T19:00:00Z',
            },
          },
        },
        'review.config': {
          version: 1,
          enabled: true,
          allowedBotIds: [DEFAULT_GDG_BOT_ID, DEFAULT_OSAKA_UNIV_BOT_ID, DEFAULT_INBOX_ROUTER_BOT_ID],
          scheduleWindowJst: {
            enabled: true,
            startMinutesJst: 210,
            endMinutesJst: 390,
            temporaryUnlockUntil: null,
          },
          botScopes: {
            [DEFAULT_INBOX_ROUTER_BOT_ID]: {
              role: 'inbox_catchall',
              platforms: ['discord', 'gmail', 'google_chat'],
              includeDms: true,
            },
          },
        },
      },
    });

    const { url } = await handle.start();

    handle.store.ingestBatch({
      events: [
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:dm:dm-ui-1',
          scope: 'dm',
          guild: { id: 'dm', name: 'DM' },
          channel: { id: 'dm-ui-1', name: 'UI Review DM', parentId: null },
          message: {
            id: 'msg-ui-1',
            authorId: 'u-1',
            authorName: 'Student',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: true,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'Need reply check',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-11T19:05:00Z',
            capturedAt: '2026-12-11T19:05:02Z',
            jumpUrl: null,
          },
        },
      ],
    });

    const batch = await handle.v2.dailyReviewService.beginBatch({ botId: DEFAULT_INBOX_ROUTER_BOT_ID });
    await handle.v2.dailyReviewService.commitBatch({
      botId: DEFAULT_INBOX_ROUTER_BOT_ID,
      batchId: batch.batchId,
      note: 'E2E committed batch',
    });

    const browser = await chromium.launch({
      executablePath: browserPath!,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    try {
      // Desktop verification
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const { ticket } = handle.v2.issueAuthTicket();
      await page.goto(`${url}/?ticket=${encodeURIComponent(ticket)}`, { waitUntil: 'domcontentloaded' });
      await page.getByTestId('review-status-summary').waitFor({ timeout: 10_000 });
      expect(await page.getByTestId('review-status-summary').textContent()).toContain('Inbox Router');

      // Screen 3: Daily Review Config + Crawl Policy
      await page.getByRole('tab', { name: /3\. 設定・認証一元管理/ }).click();
      await page.getByTestId('daily-review-config-card').waitFor({ timeout: 5_000 });
      await page.getByTestId('review-crawl-policy-card').waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: '今だけ 60 分ロック解除' }).click();
      await page.getByLabel('Policy for conversation discord:dm:dm-ui-1').selectOption('priority');

      // Screen 4: Review Batches & Audit Detail
      await page.getByRole('tab', { name: /4\. 統計・監査ログ/ }).click();
      await page.getByTestId('review-batches-card').waitFor({ timeout: 5_000 });
      await page.getByRole('button', { name: '監査明細' }).first().click();
      await page.getByText('UI Review DM').first().waitFor({ timeout: 5_000 });

      expect(pageErrors).toEqual([]);
      await context.close();

      // Mobile (390x844) verification: zero horizontal overflow across tabs
      const mobileContext = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      const mPage = await mobileContext.newPage();
      const mPageErrors: string[] = [];
      mPage.on('pageerror', (err) => mPageErrors.push(err.message));

      const { ticket: mTicket } = handle.v2.issueAuthTicket();
      await mPage.goto(`${url}/?ticket=${encodeURIComponent(mTicket)}`, { waitUntil: 'domcontentloaded' });
      await mPage.getByTestId('review-status-summary').waitFor({ timeout: 10_000 });
      await assertNoHorizontalOverflow(mPage);

      await mPage.getByTestId('mobile-nav-config').click();
      await mPage.getByTestId('daily-review-config-card').waitFor({ timeout: 5_000 });
      await mPage.getByTestId('review-crawl-policy-card').waitFor({ timeout: 5_000 });
      await assertNoHorizontalOverflow(mPage);

      await mPage.getByTestId('mobile-nav-metrics').click();
      await mPage.getByTestId('review-batches-card').waitFor({ timeout: 5_000 });
      await assertNoHorizontalOverflow(mPage);

      expect(mPageErrors).toEqual([]);
      await mobileContext.close();
    } finally {
      await browser.close();
    }
  }, 30_000);
});
