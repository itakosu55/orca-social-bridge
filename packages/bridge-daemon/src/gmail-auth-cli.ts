#!/usr/bin/env node
// Gmail 読み取り専用 OAuth 認可 CLI (`pnpm run gmail:auth` / `pnpm run gmail-oauth`)
// 既存の data/google-chat-oauth.json または Desktop OAuth クライアント JSON から client_id / client_secret を読み込み、
// PKCE + 127.0.0.1 コールバックで Gmail トークンを取得・0o600 保存する。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadBridgeConfig } from './config.js';
import {
  GMAIL_OAUTH_SCOPES,
  loadGmailOAuthClientCredentials,
  runGmailInteractiveOAuth,
} from './gmail-oauth.js';

function readArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

export async function runGmailAuthCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`使い方:
  pnpm run gmail:auth -- [--client-file /path/to/client_secret.json] [オプション]

オプション:
  --client-file <path>   GCP デスクトップアプリ用 OAuth クライアント JSON パス
                         （省略時は GMAIL_OAUTH_CLIENT_FILE / 既存 data/google-chat-oauth.json から引き継ぎ）
  --inherit-from <path>  clientId / clientSecret を引き継ぐ既存 OAuth トークンファイル
                         （既定: GOOGLE_CHAT_OAUTH_TOKEN_FILE または ./data/google-chat-oauth.json）
  --token-file <path>    保存先 Gmail トークン JSON パス（既定: ./data/gmail-oauth.json）
  --help, -h             このヘルプを表示`);
    return;
  }

  const config = loadBridgeConfig(process.env, { cwd: process.cwd() });
  const explicitClientFile = readArg(argv, '--client-file');
  const explicitTokenFile = readArg(argv, '--token-file');
  const explicitInheritFrom = readArg(argv, '--inherit-from');

  const clientFilePath = explicitClientFile
    ? resolve(process.cwd(), explicitClientFile)
    : config.gmailPoller?.oauthClientFile;
  const inheritTokenFilePath = explicitInheritFrom
    ? resolve(process.cwd(), explicitInheritFrom)
    : config.googleChatWebhook?.oauthTokenFile ?? resolve(process.cwd(), './data/google-chat-oauth.json');
  const tokenFilePath = explicitTokenFile
    ? resolve(process.cwd(), explicitTokenFile)
    : config.gmailPoller?.oauthTokenFile ?? resolve(process.cwd(), './data/gmail-oauth.json');

  const client = loadGmailOAuthClientCredentials({
    clientFilePath,
    inheritTokenFilePath,
    env: process.env,
  });

  console.log('Gmail 読み取り専用 OAuth 認可を開始します。');
  console.log(`要求スコープ: ${GMAIL_OAUTH_SCOPES.join(', ')}`);
  console.log(`トークン保存先: ${tokenFilePath} (0600)`);

  const tokenData = await runGmailInteractiveOAuth({
    client,
    tokenFilePath,
    onAuthUrl: (authUrl) => {
      console.log('\nブラウザで以下の URL を開いて Google アカウントで認可してください:\n');
      console.log(authUrl);
      console.log('\nローカルコールバック待機中...');
    },
  });

  console.log('\nGmail OAuth 認可が完了し、トークンを 0600 で保存しました。');
  console.log(`  保存先     : ${tokenFilePath}`);
  console.log(`  ownerEmail : ${tokenData.ownerEmail ?? '(未取得)'}`);
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  void runGmailAuthCli().catch((err) => {
    process.stderr.write(`エラー: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
