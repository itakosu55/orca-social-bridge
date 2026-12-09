import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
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
  const dir = mkdtempSync(join(tmpdir(), 'osb-passkey-e2e-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'passkey-e2e-token-1234',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
      AUTH_STATE_FILE: join(dir, 'auth-state.json'),
    },
    { envFile: '__nonexistent__.env', cwd: dir },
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

describe('WebAuthn Passkey E2E (Playwright + Chromium CDP Virtual Authenticator)', () => {
  it('registers a passkey via UI on localhost, survives simulated 7-day cookie expiry with 1-tap passkey login, revokes passkey, and supports mobile 390x844 with zero overflow', async () => {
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

    const { port } = await handle.start();
    const localhostBaseUrl = `http://localhost:${port}`;
    const { ticket } = handle.v2.issueAuthTicket(60_000);

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    const browser = await chromium.launch({
      executablePath: browserPath!,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });

    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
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

      const cdp = await context.newCDPSession(page);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'internal',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      });

      // 1. Authenticate initially via one-time ?ticket= on http://localhost:<port>
      await page.goto(`${localhostBaseUrl}/?ticket=${encodeURIComponent(ticket)}`, {
        waitUntil: 'domcontentloaded',
      });

      await page.getByTestId('sse-status-badge').waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="sse-status-badge"]')?.textContent?.includes('Live'),
        undefined,
        { timeout: 10_000 },
      );

      // 2. Banner offers 1-click Passkey creation; click it and verify real WebAuthn registration
      await page.getByTestId('passkey-setup-banner').waitFor({ state: 'visible', timeout: 5_000 });
      await page.getByTestId('banner-create-passkey-btn').click();
      await page.getByTestId('passkey-setup-banner').waitFor({ state: 'hidden', timeout: 10_000 });

      // 3. Navigate to Screen 3 and verify registered passkey appears in list
      await page.getByRole('tab', { name: /3\. 設定・認証一元管理/ }).click();
      await page.getByTestId('passkey-settings-card').waitFor({ state: 'visible', timeout: 5_000 });
      await page.waitForFunction(
        () => {
          const list = document.querySelector('[data-testid="passkey-list"]');
          return Boolean(list && list.querySelector('[data-testid^="passkey-item-"]'));
        },
        undefined,
        { timeout: 5_000 },
      );

      // Verify auth-state.json exists with 0600 permissions and stores passkey + hashed session only
      const authStatePath = join(dir, 'auth-state.json');
      expect(existsSync(authStatePath)).toBe(true);
      expect(statSync(authStatePath).mode & 0o777).toBe(0o600);
      const authStateJson = JSON.parse(readFileSync(authStatePath, 'utf8')) as {
        passkeys: Array<{ id: string; rpId: string; publicKey: string }>;
        sessions: Array<{ tokenHash: string }>;
      };
      expect(authStateJson.passkeys).toHaveLength(1);
      expect(authStateJson.passkeys[0]!.rpId).toBe('localhost');
      expect(authStateJson.sessions.length).toBeGreaterThanOrEqual(1);

      // 4. Clear browser cookies to simulate 7-day session expiry, then reload
      await context.clearCookies();
      await page.goto(`${localhostBaseUrl}/`, { waitUntil: 'networkidle' });

      // Login Gate displays Passkey primary CTA with BRIDGE_TOKEN collapsed
      const passkeyLoginBtn = page.getByTestId('passkey-login-btn');
      await passkeyLoginBtn.waitFor({ state: 'visible', timeout: 10_000 });
      expect(
        await page.getByTestId('toggle-token-login-btn').getAttribute('aria-expanded'),
      ).toBe('false');

      // 5. Click Passkey login -> completes real WebAuthn assertion ceremony & restores console
      await passkeyLoginBtn.click();
      await page.getByTestId('sse-status-badge').waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        () => document.querySelector('[data-testid="sse-status-badge"]')?.textContent?.includes('Live'),
        undefined,
        { timeout: 10_000 },
      );

      // 6. Verify mobile viewport (390x844) layout & zero horizontal overflow on Screen 3 & Passkey Login Gate
      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByTestId('mobile-nav-config').click();
      await page.getByTestId('passkey-settings-card').waitFor({ state: 'visible', timeout: 5_000 });
      await assertNoHorizontalOverflow(page);

      // Verify Login Gate on 390x844 mobile viewport
      await context.clearCookies();
      await page.goto(`${localhostBaseUrl}/`, { waitUntil: 'networkidle' });
      await page.getByTestId('passkey-login-btn').waitFor({ state: 'visible', timeout: 10_000 });
      await assertNoHorizontalOverflow(page);

      // Re-login via Passkey on mobile & delete passkey in Screen 3 to verify revocation
      await page.getByTestId('passkey-login-btn').click();
      await page.getByTestId('mobile-nav-config').waitFor({ state: 'visible', timeout: 10_000 });
      await page.getByTestId('mobile-nav-config').click();
      const deleteBtn = page.locator('[data-testid^="delete-passkey-"]').first();
      await deleteBtn.waitFor({ state: 'visible', timeout: 5_000 });
      await deleteBtn.click();
      await page.waitForFunction(
        () => {
          const list = document.querySelector('[data-testid="passkey-list"]');
          return Boolean(list && !list.querySelector('[data-testid^="passkey-item-"]'));
        },
        undefined,
        { timeout: 5_000 },
      );

      // After deletion, clearing cookies shows BRIDGE_TOKEN login directly (passkeyAvailable: false)
      await context.clearCookies();
      await page.goto(`${localhostBaseUrl}/`, { waitUntil: 'networkidle' });
      await page.getByLabel('BRIDGE_TOKEN').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await page.getByTestId('passkey-login-btn').count()).toBe(0);

      expect(consoleErrors).toEqual([]);
      expect(pageErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 45_000);
});
