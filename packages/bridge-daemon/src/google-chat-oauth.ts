// Google Chat 読み取り専用 OAuth 2.0 (Desktop App + PKCE) 認可＆自動リフレッシュクライアント
// Antigravity MCP トークン（mcp_oauth_tokens.json）とは完全に独立し、専用トークンファイルを 0o600 で原子的管理する。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { systemClock, type Clock, type SafeLogger } from '@orca-social-bridge/core';

export const GOOGLE_CHAT_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/chat.spaces.readonly',
  'https://www.googleapis.com/auth/chat.messages.readonly',
  'https://www.googleapis.com/auth/chat.messages.reactions.readonly',
  'openid',
  'email',
] as const;

export const DEFAULT_GOOGLE_AUTH_URI = 'https://accounts.google.com/o/oauth2/v2/auth';
export const DEFAULT_GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
export const DEFAULT_GOOGLE_USERINFO_URI = 'https://openidconnect.googleapis.com/v1/userinfo';
const DEFAULT_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;

export type GoogleChatOAuthErrorCode =
  | 'token_file_missing'
  | 'invalid_token_file'
  | 'invalid_client_config'
  | 'refresh_failed'
  | 'auth_failed';

export class GoogleChatOAuthError extends Error {
  readonly code: GoogleChatOAuthErrorCode;

  constructor(code: GoogleChatOAuthErrorCode, message: string) {
    super(message);
    this.name = 'GoogleChatOAuthError';
    this.code = code;
  }
}

export interface GoogleOAuthClientCredentials {
  clientId: string;
  clientSecret?: string;
  authUri: string;
  tokenUri: string;
}

export interface GoogleChatOAuthTokenData {
  clientId: string;
  clientSecret?: string;
  tokenUri?: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  scope?: string;
  ownerUserId: string | null;
  ownerEmail: string | null;
  updatedAt: string;
}

export interface GoogleChatOAuthAccessResult {
  accessToken: string;
  ownerUserId: string | null;
  ownerEmail: string | null;
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function timingSafeStringEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  return timingSafeEqual(sha256Digest(a), sha256Digest(b));
}

function nonEmptyString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Google Cloud Console からダウンロードした OAuth クライアント JSON（`installed` / `web` / フラット形式）を解析する。
 * エラーメッセージへ `client_secret` を絶対に含めない。
 */
export function parseGoogleOAuthClientCredentials(rawJson: unknown): GoogleOAuthClientCredentials {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    throw new GoogleChatOAuthError(
      'invalid_client_config',
      'OAuth クライアント JSON の形式が不正です（オブジェクトが必要です）',
    );
  }
  const obj = rawJson as Record<string, unknown>;
  const section =
    (obj.installed && typeof obj.installed === 'object' && !Array.isArray(obj.installed)
      ? (obj.installed as Record<string, unknown>)
      : null) ??
    (obj.web && typeof obj.web === 'object' && !Array.isArray(obj.web)
      ? (obj.web as Record<string, unknown>)
      : null) ??
    obj;

  const clientId = nonEmptyString(section.client_id ?? section.clientId);
  if (!clientId) {
    throw new GoogleChatOAuthError(
      'invalid_client_config',
      'OAuth クライアント JSON に client_id が含まれていません',
    );
  }
  const clientSecret = nonEmptyString(section.client_secret ?? section.clientSecret);
  const rawAuthUri = nonEmptyString(section.auth_uri ?? section.authUri) ?? DEFAULT_GOOGLE_AUTH_URI;
  const rawTokenUri = nonEmptyString(section.token_uri ?? section.tokenUri) ?? DEFAULT_GOOGLE_TOKEN_URI;

  if (!isSafeHttpsUrl(rawAuthUri) || !isSafeHttpsUrl(rawTokenUri)) {
    throw new GoogleChatOAuthError(
      'invalid_client_config',
      'OAuth クライアントの auth_uri / token_uri は https:// URL である必要があります',
    );
  }

  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    authUri: rawAuthUri,
    tokenUri: rawTokenUri,
  };
}

/**
 * クライアント JSON ファイルまたは環境変数から Desktop OAuth クライアント情報を読み込む。
 */
export function loadGoogleOAuthClientCredentials(opts: {
  clientFilePath?: string;
  env?: Record<string, string | undefined>;
}): GoogleOAuthClientCredentials {
  const env = opts.env ?? process.env;
  if (opts.clientFilePath) {
    if (!existsSync(opts.clientFilePath)) {
      throw new GoogleChatOAuthError(
        'invalid_client_config',
        `OAuth クライアント JSON ファイルが見つかりません: ${opts.clientFilePath}`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(opts.clientFilePath, 'utf8'));
    } catch (err) {
      throw new GoogleChatOAuthError(
        'invalid_client_config',
        `OAuth クライアント JSON のパースに失敗しました: ${(err as Error).message}`,
      );
    }
    return parseGoogleOAuthClientCredentials(parsed);
  }

  const envClientId = nonEmptyString(env.GOOGLE_CHAT_OAUTH_CLIENT_ID);
  if (envClientId) {
    return parseGoogleOAuthClientCredentials({
      client_id: envClientId,
      client_secret: nonEmptyString(env.GOOGLE_CHAT_OAUTH_CLIENT_SECRET),
      auth_uri: nonEmptyString(env.GOOGLE_CHAT_OAUTH_AUTH_URI) ?? DEFAULT_GOOGLE_AUTH_URI,
      token_uri: nonEmptyString(env.GOOGLE_CHAT_OAUTH_TOKEN_URI) ?? DEFAULT_GOOGLE_TOKEN_URI,
    });
  }

  throw new GoogleChatOAuthError(
    'invalid_client_config',
    'OAuth クライアント設定が指定されていません（--client-file、GOOGLE_CHAT_OAUTH_CLIENT_FILE、または GOOGLE_CHAT_OAUTH_CLIENT_ID を指定してください）',
  );
}

/**
 * OAuth トークンファイルを一時ファイル経由で `0o600` 原子的保存する。
 */
export function writeGoogleChatTokenFileAtomic(
  filePath: string,
  data: GoogleChatOAuthTokenData,
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * OAuth トークンファイルを読み込み、必須フィールドを検証する。
 */
export function readGoogleChatTokenFile(filePath: string): GoogleChatOAuthTokenData {
  if (!existsSync(filePath)) {
    throw new GoogleChatOAuthError(
      'token_file_missing',
      `Google Chat OAuth トークンファイルが存在しません: ${filePath}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new GoogleChatOAuthError(
      'invalid_token_file',
      `Google Chat OAuth トークンファイルの JSON 解析に失敗しました: ${(err as Error).message}`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GoogleChatOAuthError(
      'invalid_token_file',
      'Google Chat OAuth トークンファイルの形式が不正です',
    );
  }

  const obj = parsed as Record<string, unknown>;
  const clientId = nonEmptyString(obj.clientId);
  const accessToken = nonEmptyString(obj.accessToken);
  const refreshToken = nonEmptyString(obj.refreshToken);
  const expiresAtMs = typeof obj.expiresAtMs === 'number' ? obj.expiresAtMs : Number(obj.expiresAtMs);

  if (!clientId || !refreshToken || !Number.isFinite(expiresAtMs)) {
    throw new GoogleChatOAuthError(
      'invalid_token_file',
      'Google Chat OAuth トークンファイルに必須項目（clientId / refreshToken / expiresAtMs）が不足しています',
    );
  }

  const clientSecret = nonEmptyString(obj.clientSecret);
  const tokenUri = nonEmptyString(obj.tokenUri);
  const scope = nonEmptyString(obj.scope);
  const ownerUserId = nonEmptyString(obj.ownerUserId) ?? null;
  const ownerEmail = nonEmptyString(obj.ownerEmail) ?? null;
  const updatedAt = nonEmptyString(obj.updatedAt) ?? new Date(0).toISOString();

  return {
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(tokenUri ? { tokenUri } : {}),
    accessToken: accessToken ?? '',
    refreshToken,
    expiresAtMs,
    ...(scope ? { scope } : {}),
    ownerUserId,
    ownerEmail,
    updatedAt,
  };
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function buildGoogleChatAuthUrl(params: {
  client: GoogleOAuthClientCredentials;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scopes?: readonly string[];
}): string {
  const url = new URL(params.client.authUri);
  url.searchParams.set('client_id', params.client.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', (params.scopes ?? GOOGLE_CHAT_OAUTH_SCOPES).join(' '));
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', params.state);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  return url.toString();
}

function registerTokenSecrets(
  logger: SafeLogger | undefined,
  secrets: { clientSecret?: string; accessToken?: string; refreshToken?: string },
): void {
  if (!logger) return;
  if (secrets.clientSecret) logger.registerSecret(secrets.clientSecret);
  if (secrets.accessToken) logger.registerSecret(secrets.accessToken);
  if (secrets.refreshToken) logger.registerSecret(secrets.refreshToken);
}

function extractSafeOAuthErrorCode(rawText: string): string | undefined {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    return nonEmptyString(parsed.error);
  } catch {
    return undefined;
  }
}

export async function fetchGoogleUserInfo(params: {
  accessToken: string;
  fetch?: typeof fetch;
  userinfoUri?: string;
}): Promise<{ ownerUserId: string | null; ownerEmail: string | null }> {
  const fetchFn = params.fetch ?? globalThis.fetch;
  const res = await fetchFn(params.userinfoUri ?? DEFAULT_GOOGLE_USERINFO_URI, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${params.accessToken}`,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new GoogleChatOAuthError(
      'auth_failed',
      `Google userinfo 取得に失敗しました (HTTP ${res.status})`,
    );
  }
  const data = (await res.json()) as Record<string, unknown>;
  const sub = nonEmptyString(data.sub);
  const email = nonEmptyString(data.email) ?? null;
  const ownerUserId = sub ? (sub.startsWith('users/') ? sub : `users/${sub}`) : null;
  return { ownerUserId, ownerEmail: email };
}

export async function exchangeGoogleChatAuthCode(params: {
  client: GoogleOAuthClientCredentials;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  userinfoUri?: string;
}): Promise<GoogleChatOAuthTokenData> {
  const fetchFn = params.fetch ?? globalThis.fetch;
  const clock = params.clock ?? systemClock;
  registerTokenSecrets(params.logger, { clientSecret: params.client.clientSecret });

  const form = new URLSearchParams({
    code: params.code,
    client_id: params.client.clientId,
    redirect_uri: params.redirectUri,
    grant_type: 'authorization_code',
    code_verifier: params.codeVerifier,
  });
  if (params.client.clientSecret) {
    form.set('client_secret', params.client.clientSecret);
  }

  const res = await fetchFn(params.client.tokenUri, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: form.toString(),
    signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
  });

  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const errCode = extractSafeOAuthErrorCode(bodyText);
    throw new GoogleChatOAuthError(
      'auth_failed',
      `OAuth トークン交換に失敗しました (HTTP ${res.status}${errCode ? `, error=${errCode}` : ''})`,
    );
  }

  const json = (await res.json()) as Record<string, unknown>;
  const accessToken = nonEmptyString(json.access_token);
  const refreshToken = nonEmptyString(json.refresh_token);
  const expiresInSec =
    typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in
      : 3600;
  const scope = nonEmptyString(json.scope);

  if (!accessToken) {
    throw new GoogleChatOAuthError(
      'auth_failed',
      'OAuth トークン交換レスポンスに access_token が含まれていません',
    );
  }
  if (!refreshToken) {
    throw new GoogleChatOAuthError(
      'auth_failed',
      'OAuth トークン交換レスポンスに refresh_token が含まれていません（Google アカウントの既存許可を取り消して再認可してください）',
    );
  }

  registerTokenSecrets(params.logger, { accessToken, refreshToken });

  const userInfo = await fetchGoogleUserInfo({
    accessToken,
    fetch: fetchFn,
    userinfoUri: params.userinfoUri,
  });

  const nowMs = clock.now();
  return {
    clientId: params.client.clientId,
    ...(params.client.clientSecret ? { clientSecret: params.client.clientSecret } : {}),
    tokenUri: params.client.tokenUri,
    accessToken,
    refreshToken,
    expiresAtMs: nowMs + expiresInSec * 1000,
    ...(scope ? { scope } : {}),
    ownerUserId: userInfo.ownerUserId,
    ownerEmail: userInfo.ownerEmail,
    updatedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * 127.0.0.1 の一時 HTTP コールバックサーバーを起動して PKCE + state 付き対話 OAuth 認可フローを実行する。
 */
export async function runGoogleChatInteractiveOAuth(opts: {
  client: GoogleOAuthClientCredentials;
  tokenFilePath: string;
  scopes?: readonly string[];
  serviceLabel?: string;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  timeoutMs?: number;
  userinfoUri?: string;
  onAuthUrl?: (authUrl: string) => void;
}): Promise<GoogleChatOAuthTokenData> {
  const serviceLabel = opts.serviceLabel ?? 'Google Chat';
  const { codeVerifier, codeChallenge } = createPkcePair();
  const state = randomBytes(24).toString('base64url');
  const timeoutMs = Math.max(5_000, opts.timeoutMs ?? 5 * 60 * 1000);

  let settled = false;
  let resolveCallback!: (val: { code: string }) => void;
  let rejectCallback!: (err: Error) => void;
  const callbackPromise = new Promise<{ code: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const server = createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (parsedUrl.pathname !== '/oauth2callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const oauthError = parsedUrl.searchParams.get('error');
    const returnedState = parsedUrl.searchParams.get('state') ?? '';
    const code = parsedUrl.searchParams.get('code') ?? '';

    if (oauthError) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><h2>${serviceLabel} 認可がキャンセルまたは拒否されました</h2></body></html>`);
      if (!settled) {
        settled = true;
        rejectCallback(new GoogleChatOAuthError('auth_failed', `OAuth 認可エラー: ${oauthError}`));
      }
      return;
    }

    if (!timingSafeStringEqual(returnedState, state)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h2>OAuth state 検証に失敗しました</h2></body></html>');
      return;
    }

    if (!code) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h2>認可コードが取得できませんでした</h2></body></html>');
      if (!settled) {
        settled = true;
        rejectCallback(new GoogleChatOAuthError('auth_failed', 'OAuth コールバックに code が含まれていません'));
      }
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<html><body><h2>${serviceLabel} 読み取り専用 OAuth 認可が完了しました</h2><p>このタブを閉じてターミナルに戻ってください。</p></body></html>`,
    );
    if (!settled) {
      settled = true;
      resolveCallback({ code });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
  const authUrl = buildGoogleChatAuthUrl({
    client: opts.client,
    redirectUri,
    state,
    codeChallenge,
    scopes: opts.scopes,
  });

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectCallback(new GoogleChatOAuthError('auth_failed', 'OAuth 認可コールバックがタイムアウトしました'));
    }
  }, timeoutMs);

  try {
    opts.onAuthUrl?.(authUrl);
    const { code } = await callbackPromise;
    const tokenData = await exchangeGoogleChatAuthCode({
      client: opts.client,
      code,
      redirectUri,
      codeVerifier,
      fetch: opts.fetch,
      clock: opts.clock,
      logger: opts.logger,
      userinfoUri: opts.userinfoUri,
    });
    writeGoogleChatTokenFileAtomic(opts.tokenFilePath, tokenData);
    return tokenData;
  } finally {
    clearTimeout(timer);
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface GoogleChatOAuthClientOptions {
  tokenFilePath: string;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  refreshMarginMs?: number;
}

/**
 * ランタイム用の Google Chat OAuth トークン管理＆自動リフレッシュクライアント。
 * 期限切れ 60 秒前に refresh_token で自動更新し、同時呼び出し時は単一フライトで重複リフレッシュを抑止する。
 */
export class GoogleChatOAuthClient {
  private readonly tokenFilePath: string;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;
  private readonly refreshMarginMs: number;

  private cachedToken: GoogleChatOAuthTokenData | null = null;
  private cachedMtimeMs: number | null = null;
  private refreshPromise: Promise<GoogleChatOAuthTokenData> | null = null;

  constructor(opts: GoogleChatOAuthClientOptions) {
    this.tokenFilePath = opts.tokenFilePath;
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
    this.refreshMarginMs = Math.max(0, opts.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS);
  }

  private loadTokenIfNeeded(): GoogleChatOAuthTokenData {
    if (!existsSync(this.tokenFilePath)) {
      this.cachedToken = null;
      this.cachedMtimeMs = null;
      throw new GoogleChatOAuthError(
        'token_file_missing',
        `Google Chat OAuth トークンファイルが見つかりません: ${this.tokenFilePath}`,
      );
    }

    const st = statSync(this.tokenFilePath);
    if (this.cachedToken !== null && this.cachedMtimeMs === st.mtimeMs) {
      return this.cachedToken;
    }

    const loaded = readGoogleChatTokenFile(this.tokenFilePath);
    registerTokenSecrets(this.logger, {
      clientSecret: loaded.clientSecret,
      accessToken: loaded.accessToken,
      refreshToken: loaded.refreshToken,
    });
    this.cachedToken = loaded;
    this.cachedMtimeMs = st.mtimeMs;
    return loaded;
  }

  async getAccessToken(opts: { forceRefresh?: boolean } = {}): Promise<GoogleChatOAuthAccessResult> {
    if (this.refreshPromise) {
      const refreshed = await this.refreshPromise;
      return {
        accessToken: refreshed.accessToken,
        ownerUserId: refreshed.ownerUserId,
        ownerEmail: refreshed.ownerEmail,
      };
    }

    const current = this.loadTokenIfNeeded();
    const nowMs = this.clock.now();
    const needsRefresh =
      Boolean(opts.forceRefresh) ||
      !current.accessToken ||
      nowMs + this.refreshMarginMs >= current.expiresAtMs;

    if (!needsRefresh) {
      return {
        accessToken: current.accessToken,
        ownerUserId: current.ownerUserId,
        ownerEmail: current.ownerEmail,
      };
    }

    if (!this.refreshPromise) {
      this.refreshPromise = this.performRefresh(current).finally(() => {
        this.refreshPromise = null;
      });
    }

    const updated = await this.refreshPromise;
    return {
      accessToken: updated.accessToken,
      ownerUserId: updated.ownerUserId,
      ownerEmail: updated.ownerEmail,
    };
  }

  private async performRefresh(current: GoogleChatOAuthTokenData): Promise<GoogleChatOAuthTokenData> {
    const tokenUri = current.tokenUri ?? DEFAULT_GOOGLE_TOKEN_URI;
    if (!isSafeHttpsUrl(tokenUri)) {
      throw new GoogleChatOAuthError(
        'invalid_token_file',
        'OAuth トークンファイルの tokenUri が安全ではありません',
      );
    }

    registerTokenSecrets(this.logger, {
      clientSecret: current.clientSecret,
      accessToken: current.accessToken,
      refreshToken: current.refreshToken,
    });

    const form = new URLSearchParams({
      client_id: current.clientId,
      refresh_token: current.refreshToken,
      grant_type: 'refresh_token',
    });
    if (current.clientSecret) {
      form.set('client_secret', current.clientSecret);
    }

    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(DEFAULT_HTTP_TIMEOUT_MS),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const errCode = extractSafeOAuthErrorCode(bodyText);
      throw new GoogleChatOAuthError(
        'refresh_failed',
        `Google Chat OAuth トークンのリフレッシュに失敗しました (HTTP ${res.status}${errCode ? `, error=${errCode}` : ''})`,
      );
    }

    const json = (await res.json()) as Record<string, unknown>;
    const newAccessToken = nonEmptyString(json.access_token);
    if (!newAccessToken) {
      throw new GoogleChatOAuthError(
        'refresh_failed',
        'Google Chat OAuth リフレッシュレスポンスに access_token が含まれていません',
      );
    }
    const newRefreshToken = nonEmptyString(json.refresh_token) ?? current.refreshToken;
    const expiresInSec =
      typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
        ? json.expires_in
        : 3600;
    const newScope = nonEmptyString(json.scope) ?? current.scope;
    const nowMs = this.clock.now();

    const updated: GoogleChatOAuthTokenData = {
      clientId: current.clientId,
      ...(current.clientSecret ? { clientSecret: current.clientSecret } : {}),
      tokenUri,
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      expiresAtMs: nowMs + expiresInSec * 1000,
      ...(newScope ? { scope: newScope } : {}),
      ownerUserId: current.ownerUserId,
      ownerEmail: current.ownerEmail,
      updatedAt: new Date(nowMs).toISOString(),
    };

    registerTokenSecrets(this.logger, {
      accessToken: updated.accessToken,
      refreshToken: updated.refreshToken,
    });

    writeGoogleChatTokenFileAtomic(this.tokenFilePath, updated);
    try {
      this.cachedMtimeMs = statSync(this.tokenFilePath).mtimeMs;
    } catch {
      this.cachedMtimeMs = null;
    }
    this.cachedToken = updated;
    return updated;
  }
}
