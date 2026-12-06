// Gmail 読み取り専用 OAuth 2.0 (Desktop App + PKCE) 認可＆自動リフレッシュヘルパー
// 既存の Google Chat OAuth クライアント設定・data/google-chat-oauth.json からの client_id / client_secret 引き継ぎに対応し、
// Gmail 専用トークンファイル（既定: ./data/gmail-oauth.json, 権限 0o600）を独立管理する。

import { existsSync, readFileSync } from 'node:fs';
import { type Clock, type SafeLogger } from '@orca-social-bridge/core';
import {
  DEFAULT_GOOGLE_AUTH_URI,
  DEFAULT_GOOGLE_TOKEN_URI,
  GoogleChatOAuthClient,
  GoogleChatOAuthError,
  loadGoogleOAuthClientCredentials,
  parseGoogleOAuthClientCredentials,
  readGoogleChatTokenFile,
  runGoogleChatInteractiveOAuth,
  type GoogleChatOAuthAccessResult,
  type GoogleChatOAuthTokenData,
  type GoogleOAuthClientCredentials,
} from './google-chat-oauth.js';

export const GMAIL_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'openid',
  'email',
] as const;

export type GmailOAuthTokenData = GoogleChatOAuthTokenData;
export type GmailOAuthAccessResult = GoogleChatOAuthAccessResult;

function nonEmptyString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Gmail OAuth 認可用の Desktop OAuth クライアント情報を解決する。
 * 優先順位:
 * 1. 明示指定 `clientFilePath` (`--client-file` / `GMAIL_OAUTH_CLIENT_FILE`)
 * 2. 環境変数 `GMAIL_OAUTH_CLIENT_ID` (+ `GMAIL_OAUTH_CLIENT_SECRET`)
 * 3. 既存 Google Chat トークンファイル (`data/google-chat-oauth.json` 等) からの `clientId` / `clientSecret` 引き継ぎ
 * 4. Google Chat 互換環境変数 (`GOOGLE_CHAT_OAUTH_CLIENT_FILE` / `GOOGLE_CHAT_OAUTH_CLIENT_ID`)
 */
export function loadGmailOAuthClientCredentials(opts: {
  clientFilePath?: string;
  inheritTokenFilePath?: string;
  env?: Record<string, string | undefined>;
} = {}): GoogleOAuthClientCredentials {
  const env = opts.env ?? process.env;

  if (opts.clientFilePath) {
    return loadGoogleOAuthClientCredentials({ clientFilePath: opts.clientFilePath, env });
  }

  const gmailEnvClientFile = nonEmptyString(env.GMAIL_OAUTH_CLIENT_FILE);
  if (gmailEnvClientFile) {
    return loadGoogleOAuthClientCredentials({ clientFilePath: gmailEnvClientFile, env });
  }

  const gmailEnvClientId = nonEmptyString(env.GMAIL_OAUTH_CLIENT_ID);
  if (gmailEnvClientId) {
    return parseGoogleOAuthClientCredentials({
      client_id: gmailEnvClientId,
      client_secret: nonEmptyString(env.GMAIL_OAUTH_CLIENT_SECRET),
      auth_uri: nonEmptyString(env.GMAIL_OAUTH_AUTH_URI) ?? DEFAULT_GOOGLE_AUTH_URI,
      token_uri: nonEmptyString(env.GMAIL_OAUTH_TOKEN_URI) ?? DEFAULT_GOOGLE_TOKEN_URI,
    });
  }

  if (opts.inheritTokenFilePath && existsSync(opts.inheritTokenFilePath)) {
    const raw = JSON.parse(readFileSync(opts.inheritTokenFilePath, 'utf8')) as Record<string, unknown>;
    // 引き継ぎ元の既存トークンが有効であれば clientId / clientSecret / tokenUri を引き継ぐ
    const tokenData = readGoogleChatTokenFile(opts.inheritTokenFilePath);
    return parseGoogleOAuthClientCredentials({
      client_id: tokenData.clientId,
      ...(tokenData.clientSecret ? { client_secret: tokenData.clientSecret } : {}),
      auth_uri: nonEmptyString(raw.authUri) ?? DEFAULT_GOOGLE_AUTH_URI,
      token_uri: tokenData.tokenUri ?? DEFAULT_GOOGLE_TOKEN_URI,
    });
  }

  const gchatClientFile = nonEmptyString(env.GOOGLE_CHAT_OAUTH_CLIENT_FILE);
  if (gchatClientFile) {
    return loadGoogleOAuthClientCredentials({ clientFilePath: gchatClientFile, env });
  }

  const gchatClientId = nonEmptyString(env.GOOGLE_CHAT_OAUTH_CLIENT_ID);
  if (gchatClientId) {
    return loadGoogleOAuthClientCredentials({ env });
  }

  throw new GoogleChatOAuthError(
    'invalid_client_config',
    'Gmail OAuth クライアント設定が見つかりません（--client-file、GMAIL_OAUTH_CLIENT_FILE、GMAIL_OAUTH_CLIENT_ID、または既存の data/google-chat-oauth.json を用意してください）',
  );
}

/**
 * 127.0.0.1 の一時 HTTP コールバックサーバーを起動して Gmail (`gmail.readonly`) の PKCE 認可フローを実行し、
 * トークンを `0o600` で原子的保存する。
 */
export async function runGmailInteractiveOAuth(opts: {
  client: GoogleOAuthClientCredentials;
  tokenFilePath: string;
  scopes?: readonly string[];
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  timeoutMs?: number;
  userinfoUri?: string;
  onAuthUrl?: (authUrl: string) => void;
}): Promise<GmailOAuthTokenData> {
  return runGoogleChatInteractiveOAuth({
    ...opts,
    scopes: opts.scopes ?? GMAIL_OAUTH_SCOPES,
    serviceLabel: 'Gmail',
  });
}

/**
 * ランタイム用の Gmail OAuth トークン管理＆自動リフレッシュクライアント。
 */
export class GmailOAuthClient extends GoogleChatOAuthClient {}
