#!/usr/bin/env node
// Google Chat 読み取り専用 OAuth 認可 CLI (`pnpm run gchat:auth`)
// Desktop App OAuth クライアント JSON を読み込み、PKCE + 127.0.0.1 コールバックでトークンを取得・0o600 保存する。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadBridgeConfig } from './config.js';
import {
  GOOGLE_CHAT_OAUTH_SCOPES,
  loadGoogleOAuthClientCredentials,
  runGoogleChatInteractiveOAuth,
} from './google-chat-oauth.js';

function readArg(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

export async function runGoogleChatAuthCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`使い方:
  pnpm run gchat:auth -- --client-file /path/to/client_secret.json [オプション]

オプション:
  --client-file <path>  GCP デスクトップアプリ用 OAuth クライアント JSON パス
                        （省略時は GOOGLE_CHAT_OAUTH_CLIENT_FILE または環境変数を使用）
  --token-file <path>   保存先トークン JSON パス（既定: ./data/google-chat-oauth.json）
  --help, -h            このヘルプを表示`);
    return;
  }

  const config = loadBridgeConfig(process.env, { cwd: process.cwd() });
  const explicitClientFile = readArg(argv, '--client-file');
  const explicitTokenFile = readArg(argv, '--token-file');

  const clientFilePath = explicitClientFile
    ? resolve(process.cwd(), explicitClientFile)
    : config.googleChatWebhook?.oauthClientFile;
  const tokenFilePath = explicitTokenFile
    ? resolve(process.cwd(), explicitTokenFile)
    : config.googleChatWebhook?.oauthTokenFile ?? resolve(process.cwd(), './data/google-chat-oauth.json');

  const client = loadGoogleOAuthClientCredentials({
    clientFilePath,
    env: process.env,
  });

  console.log('Google Chat 読み取り専用 OAuth 認可を開始します。');
  console.log(`要求スコープ: ${GOOGLE_CHAT_OAUTH_SCOPES.join(', ')}`);
  console.log(`トークン保存先: ${tokenFilePath} (0600)`);

  const tokenData = await runGoogleChatInteractiveOAuth({
    client,
    tokenFilePath,
    onAuthUrl: (authUrl) => {
      console.log('\nブラウザで以下の URL を開いて Google アカウントで認可してください:\n');
      console.log(authUrl);
      console.log('\nローカルコールバック待機中...');
    },
  });

  console.log('\nGoogle Chat OAuth 認可が完了し、トークンを 0600 で保存しました。');
  console.log(`  保存先     : ${tokenFilePath}`);
  console.log(`  ownerUserId: ${tokenData.ownerUserId ?? '(未取得)'}`);
  console.log(`  ownerEmail : ${tokenData.ownerEmail ?? '(未取得)'}`);
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  void runGoogleChatAuthCli().catch((err) => {
    process.stderr.write(`エラー: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
