// 大阪大学 CLE Playwright ブラウザセッション・自動ログイン・30日 MFA 検知・サーキットブレーカー
// 観測済み SSO フロー（data/cle-probe-report.json）準拠:
//   1. https://www.cle.osaka-u.ac.jp/ultra でログイン済み確認
//   2. 未ログイン時は https://www.cle.osaka-u.ac.jp/ で #loginsaml クリック
//   3. https://ou-idp.auth.osaka-u.ac.jp/idp/... で #USER_ID / #USER_PASSWORD 入力 → input[name="cmdForm.Submit"] クリック
//   4. ou-idp.auth.osaka-u.ac.jp/idp/authnPwd または #OTP_CODE / #STORE_OTP_AUTH_RESULT 検知時は即中止し mfa_required 記録
//   5. パスワード誤り・想定外画面でも即中止し auth_failed 記録（連続試行による大学アカウントロック絶対防止）

import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type { CleAuthState, SafeLogger } from '@orca-social-bridge/core';
import {
  acquireCleProfileLock,
  DEFAULT_CLE_BASE_URL,
  ensurePrivateProfileDir,
  findCleBrowserExecutable,
  loadCleCredentials,
  type CleCredentials,
} from './cle-state.js';

export type CleDetectedPageKind =
  | 'cle_ultra'
  | 'cle_login_landing'
  | 'idp_credentials'
  | 'idp_mfa_required'
  | 'idp_auth_failed'
  | 'unknown';

export interface ClePageInspection {
  url: string;
  hasLoginSaml: boolean;
  hasIdpUserId: boolean;
  hasIdpPassword: boolean;
  hasOtpCode: boolean;
  hasStoreOtpCheckbox: boolean;
  hasIdpError?: boolean;
}

/**
 * 現在の URL と DOM 要素から CLE / 大阪大学 IdP の画面状態を判定する純粋関数。
 */
export function classifyClePageState(
  info: ClePageInspection,
  opts: { afterCredentialSubmit?: boolean } = {},
): CleDetectedPageKind {
  let host = '';
  let path = '';
  try {
    const u = new URL(info.url);
    host = u.hostname.toLowerCase();
    path = u.pathname.toLowerCase();
  } catch {
    return 'unknown';
  }

  // MFA フォーム要素が 1 つでも見つかれば最優先で MFA 要求扱い
  if (info.hasOtpCode || info.hasStoreOtpCheckbox) {
    return 'idp_mfa_required';
  }

  const isIdpHost = host === 'ou-idp.auth.osaka-u.ac.jp' || host.endsWith('.auth.osaka-u.ac.jp');
  if (isIdpHost) {
    if (path.includes('/idp/authn')) {
      // 資格情報送信後に再度ログインフォーム (#USER_ID / #USER_PASSWORD) が出た場合は認証失敗（パスワード誤り等）
      if (opts.afterCredentialSubmit && (info.hasIdpUserId || info.hasIdpPassword || info.hasIdpError)) {
        return 'idp_auth_failed';
      }
      // /idp/authnPwd は観測済み MFA 画面 URL
      return 'idp_mfa_required';
    }
    if (info.hasIdpUserId && info.hasIdpPassword) {
      return opts.afterCredentialSubmit ? 'idp_auth_failed' : 'idp_credentials';
    }
    if (info.hasIdpError) {
      return 'idp_auth_failed';
    }
    return 'unknown';
  }

  const isCleHost = host === 'cle.osaka-u.ac.jp' || host.endsWith('.cle.osaka-u.ac.jp');
  if (isCleHost) {
    if (info.hasLoginSaml) {
      return 'cle_login_landing';
    }
    if (path.startsWith('/ultra')) {
      return 'cle_ultra';
    }
  }

  return 'unknown';
}

export interface CleApiFetchResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  json: unknown;
  text: string;
}

export interface CleAttachmentDownloadResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: Buffer;
}

/**
 * 認証済み CLE セッションを使って API 呼び出し・添付ダウンロードを行う抽象セッション。
 * テスト時はモック実装に差し替え可能。
 */
export interface CleAuthenticatedSession {
  readonly baseUrl: string;
  readonly xsrfToken: string | null;
  fetchJson(pathOrUrl: string, init?: { method?: 'GET' | 'POST'; body?: unknown }): Promise<CleApiFetchResponse>;
  downloadBinary(pathOrUrl: string): Promise<CleAttachmentDownloadResponse>;
  close(): Promise<void>;
}

export type CleEnsureSessionResult =
  | {
      ok: true;
      session: CleAuthenticatedSession;
      loggedInViaAutoSso: boolean;
    }
  | {
      ok: false;
      authState: Exclude<CleAuthState, 'ok'>;
      reason: string;
    };

export interface CleSessionProvider {
  openAuthenticatedSession(opts: {
    baseUrl?: string;
    logger?: SafeLogger;
  }): Promise<CleEnsureSessionResult>;
}

async function inspectPageDom(page: Page): Promise<ClePageInspection> {
  const url = page.url();
  try {
    const flags = await page.evaluate(() => {
      const q = (sel: string) => Boolean(document.querySelector(sel));
      const bodyText = (document.body?.innerText ?? '').slice(0, 1000);
      const hasErrorText = /認証に失敗|ログインできません|パスワードが正しくありません|account.*lock|authentication failed|invalid.*credentials/i.test(
        bodyText,
      );
      return {
        hasLoginSaml: q('#loginsaml'),
        hasIdpUserId: q('#USER_ID'),
        hasIdpPassword: q('#USER_PASSWORD'),
        hasOtpCode: q('#OTP_CODE'),
        hasStoreOtpCheckbox: q('#STORE_OTP_AUTH_RESULT'),
        hasIdpError: hasErrorText || q('.error, .errormsg, #error, [role="alert"]'),
      };
    });
    return { url, ...flags };
  } catch {
    return {
      url,
      hasLoginSaml: false,
      hasIdpUserId: false,
      hasIdpPassword: false,
      hasOtpCode: false,
      hasStoreOtpCheckbox: false,
      hasIdpError: false,
    };
  }
}

async function verifyCleSessionOnPage(
  page: Page,
  baseUrl: string,
  capturedXsrf: { value: string | null },
): Promise<{ valid: boolean; xsrfToken: string | null }> {
  try {
    const result = await page.evaluate(async (targetBase) => {
      const headers: Record<string, string> = { accept: 'application/json' };
      const res1 = await fetch(`${targetBase}/learn/api/v1/utilities/timeUntilBbSessionInactive`, {
        method: 'GET',
        credentials: 'include',
        headers,
      });
      if (!res1.ok) return { valid: false, timeout: 0 };
      const data1 = (await res1.json().catch(() => null)) as { timeBeforeTimeout?: number } | null;
      if (!data1 || typeof data1.timeBeforeTimeout !== 'number' || data1.timeBeforeTimeout <= 0) {
        return { valid: false, timeout: 0 };
      }
      const res2 = await fetch(`${targetBase}/learn/api/v1/users/me`, {
        method: 'GET',
        credentials: 'include',
        headers,
      });
      if (!res2.ok) return { valid: false, timeout: 0 };
      const me = (await res2.json().catch(() => null)) as { id?: string } | null;
      return { valid: Boolean(me?.id), timeout: data1.timeBeforeTimeout };
    }, baseUrl);

    if (!result.valid) {
      return { valid: false, xsrfToken: capturedXsrf.value };
    }

    // Ultra JS が XSRF ヘッダを送るまで少し待つ（未捕捉時）
    if (!capturedXsrf.value) {
      await page.waitForTimeout(800).catch(() => {});
    }

    return { valid: true, xsrfToken: capturedXsrf.value };
  } catch {
    return { valid: false, xsrfToken: capturedXsrf.value };
  }
}

export interface PlaywrightCleSessionProviderOptions {
  profileDir: string;
  credentialsFile: string;
  browserPath?: string;
  baseUrl?: string;
  navigationTimeoutMs?: number;
  apiTimeoutMs?: number;
}

/**
 * Playwright 永続プロファイルを用いた実ブラウザセッションプロバイダ。
 * - セッション確認 → 未ログイン時のみヘッドレス自動 SSO ログイン
 * - 30日 MFA 切れ / パスワード誤り検知時は即座に中止してサーキットブレーカー発火
 */
export class PlaywrightCleSessionProvider implements CleSessionProvider {
  private readonly profileDir: string;
  private readonly credentialsFile: string;
  private readonly browserPath?: string;
  private readonly baseUrl: string;
  private readonly navigationTimeoutMs: number;
  private readonly apiTimeoutMs: number;

  constructor(opts: PlaywrightCleSessionProviderOptions) {
    this.profileDir = opts.profileDir;
    this.credentialsFile = opts.credentialsFile;
    this.browserPath = opts.browserPath;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_CLE_BASE_URL).replace(/\/+$/, '');
    this.navigationTimeoutMs = opts.navigationTimeoutMs ?? 30_000;
    this.apiTimeoutMs = opts.apiTimeoutMs ?? 30_000;
  }

  async openAuthenticatedSession(opts: {
    baseUrl?: string;
    logger?: SafeLogger;
  }): Promise<CleEnsureSessionResult> {
    const baseUrl = (opts.baseUrl ?? this.baseUrl).replace(/\/+$/, '');
    const logger = opts.logger;

    const browserExecutable = findCleBrowserExecutable(this.browserPath);
    if (!browserExecutable) {
      return {
        ok: false,
        authState: 'auth_failed',
        reason: 'browser_executable_not_found',
      };
    }

    const safeProfileDir = ensurePrivateProfileDir(this.profileDir);
    let releaseLock: (() => void) | null = null;
    let context: BrowserContext | null = null;

    const cleanupOnFailure = async () => {
      if (context) {
        await context.close().catch(() => {});
        context = null;
      }
      releaseLock?.();
      releaseLock = null;
    };

    try {
      releaseLock = acquireCleProfileLock(safeProfileDir);
      context = await chromium.launchPersistentContext(safeProfileDir, {
        executablePath: browserExecutable,
        headless: true,
        acceptDownloads: true,
      });

      const page = context.pages()[0] ?? (await context.newPage());
      page.setDefaultTimeout(this.navigationTimeoutMs);

      const capturedXsrf = { value: null as string | null };
      page.on('request', (req) => {
        const token = req.headers()['x-blackboard-xsrf'];
        if (token) {
          capturedXsrf.value = token;
        }
      });

      // 1. まず /ultra で既存セッションを確認
      await page.goto(`${baseUrl}/ultra`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});

      const initialKind = classifyClePageState(await inspectPageDom(page));
      if (initialKind === 'idp_mfa_required') {
        await cleanupOnFailure();
        return {
          ok: false,
          authState: 'mfa_required',
          reason: 'mfa_prompt_detected_on_session_check',
        };
      }

      if (initialKind === 'cle_ultra') {
        const verified = await verifyCleSessionOnPage(page, baseUrl, capturedXsrf);
        if (verified.valid) {
          return {
            ok: true,
            loggedInViaAutoSso: false,
            session: this.createSessionWrapper(context, page, baseUrl, verified.xsrfToken ?? capturedXsrf.value, releaseLock),
          };
        }
      }

      // 2. 未ログイン / セッション切れ → クレデンシャルを読み込んでヘッドレス自動 SSO ログインを 1 回だけ試行
      const credsRes = loadCleCredentials(this.credentialsFile, logger);
      if (!credsRes.ok) {
        await cleanupOnFailure();
        return {
          ok: false,
          authState: 'auth_failed',
          reason: credsRes.reason,
        };
      }

      const loginResult = await this.performSingleAutoLogin(page, baseUrl, credsRes.credentials, capturedXsrf);
      if (!loginResult.ok) {
        await cleanupOnFailure();
        return loginResult;
      }

      return {
        ok: true,
        loggedInViaAutoSso: true,
        session: this.createSessionWrapper(context, page, baseUrl, capturedXsrf.value, releaseLock),
      };
    } catch (err) {
      await cleanupOnFailure();
      const msg = err instanceof Error ? err.name : 'Error';
      logger?.warn(`CLE セッション確立中にエラーが発生しました (${msg})`);
      return {
        ok: false,
        authState: 'auth_failed',
        reason: `session_error:${msg}`,
      };
    }
  }

  private async performSingleAutoLogin(
    page: Page,
    baseUrl: string,
    credentials: CleCredentials,
    capturedXsrf: { value: string | null },
  ): Promise<{ ok: true } | { ok: false; authState: Exclude<CleAuthState, 'ok'>; reason: string }> {
    // 観測フロー Step 1: / で #loginsaml をクリック（既に IdP 画面にいる場合はスキップ）
    let currentKind = classifyClePageState(await inspectPageDom(page));
    if (currentKind !== 'idp_credentials' && currentKind !== 'idp_mfa_required') {
      await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#loginsaml, #USER_ID, #OTP_CODE', { timeout: 15_000 }).catch(() => {});
      currentKind = classifyClePageState(await inspectPageDom(page));
      if (currentKind === 'cle_login_landing') {
        await Promise.all([
          page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {}),
          page.click('#loginsaml'),
        ]);
        await page.waitForSelector('#USER_ID, #OTP_CODE, #STORE_OTP_AUTH_RESULT', { timeout: 15_000 }).catch(() => {});
        currentKind = classifyClePageState(await inspectPageDom(page));
      }
    }

    if (currentKind === 'idp_mfa_required') {
      return { ok: false, authState: 'mfa_required', reason: 'mfa_prompt_detected_before_login' };
    }
    if (currentKind === 'cle_ultra') {
      const verified = await verifyCleSessionOnPage(page, baseUrl, capturedXsrf);
      if (verified.valid) return { ok: true };
    }
    if (currentKind !== 'idp_credentials') {
      return { ok: false, authState: 'auth_failed', reason: `unexpected_login_page:${currentKind}` };
    }

    // 観測フロー Step 2: #USER_ID / #USER_PASSWORD 入力 → input[name="cmdForm.Submit"] クリック（1回限り）
    await page.fill('#USER_ID', credentials.username);
    await page.fill('#USER_PASSWORD', credentials.password);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {}),
      page.click('input[name="cmdForm.Submit"]'),
    ]);

    // SAML POST リダイレクトまたは MFA 画面遷移を少し待機
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});

    // もし /idp/roleselect 等の中間ページを経由している場合は最大数秒待つ
    for (let i = 0; i < 6; i += 1) {
      const inspection = await inspectPageDom(page);
      const nextKind = classifyClePageState(inspection, { afterCredentialSubmit: true });
      if (nextKind === 'idp_mfa_required') {
        return { ok: false, authState: 'mfa_required', reason: 'mfa_required_after_password_submit' };
      }
      if (nextKind === 'idp_auth_failed') {
        return { ok: false, authState: 'auth_failed', reason: 'idp_rejected_credentials_or_error' };
      }
      if (nextKind === 'cle_ultra') {
        const verified = await verifyCleSessionOnPage(page, baseUrl, capturedXsrf);
        if (verified.valid) {
          return { ok: true };
        }
      }
      await page.waitForTimeout(1000).catch(() => {});
    }

    const finalKind = classifyClePageState(await inspectPageDom(page), { afterCredentialSubmit: true });
    if (finalKind === 'idp_mfa_required') {
      return { ok: false, authState: 'mfa_required', reason: 'mfa_required_after_password_submit' };
    }
    return {
      ok: false,
      authState: 'auth_failed',
      reason: `unexpected_post_login_state:${finalKind}`,
    };
  }

  private createSessionWrapper(
    context: BrowserContext,
    page: Page,
    baseUrl: string,
    initialXsrf: string | null,
    releaseLock: () => void,
  ): CleAuthenticatedSession {
    let xsrfToken = initialXsrf;
    let closed = false;

    const apiTimeoutMs = this.apiTimeoutMs;
    const resolveTarget = (pathOrUrl: string): string => {
      if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
      return `${baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    };

    return {
      baseUrl,
      get xsrfToken() {
        return xsrfToken;
      },
      async fetchJson(pathOrUrl, init) {
        const targetUrl = resolveTarget(pathOrUrl);
        const method = init?.method ?? 'GET';
        const bodyJson = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
        const headers: Record<string, string> = {
          accept: 'application/json',
        };
        if (xsrfToken) {
          headers['x-blackboard-xsrf'] = xsrfToken;
        }
        if (bodyJson !== undefined) {
          headers['content-type'] = 'application/json';
        }

        const evalRes = await page.evaluate(
          async (args) => {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), args.timeoutMs);
            try {
              const res = await fetch(args.url, {
                method: args.method,
                credentials: 'include',
                headers: args.headers,
                body: args.body,
                signal: controller.signal,
              });
              const outHeaders: Record<string, string> = {};
              res.headers.forEach((v, k) => {
                outHeaders[k.toLowerCase()] = v;
              });
              const text = await res.text();
              return { status: res.status, ok: res.ok, headers: outHeaders, text };
            } finally {
              clearTimeout(timer);
            }
          },
          { url: targetUrl, method, headers, body: bodyJson, timeoutMs: apiTimeoutMs },
        );

        let parsedJson: unknown = null;
        if (evalRes.text) {
          try {
            parsedJson = JSON.parse(evalRes.text) as unknown;
          } catch {
            parsedJson = null;
          }
        }
        return {
          status: evalRes.status,
          ok: evalRes.ok,
          headers: evalRes.headers,
          json: parsedJson,
          text: evalRes.text,
        };
      },
      async downloadBinary(pathOrUrl) {
        const targetUrl = resolveTarget(pathOrUrl);
        const headers: Record<string, string> = {};
        if (xsrfToken) {
          headers['x-blackboard-xsrf'] = xsrfToken;
        }
        const res = await context.request.get(targetUrl, {
          headers,
          maxRedirects: 10,
          timeout: Math.max(apiTimeoutMs, 120_000),
        });
        const body = await res.body();
        const rawHeaders = res.headers();
        const normalizedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawHeaders)) {
          normalizedHeaders[k.toLowerCase()] = v;
        }
        return {
          status: res.status(),
          ok: res.ok(),
          headers: normalizedHeaders,
          body,
        };
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          await context.close();
        } finally {
          releaseLock();
        }
      },
    };
  }
}
