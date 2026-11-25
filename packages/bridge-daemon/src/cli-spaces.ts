#!/usr/bin/env node
// 観測済み Discord サーバー（スペース）およびチャンネル ID の読み取り専用確認 CLI (`pnpm run spaces`)
// bridge-daemon 停止中でも SQLite (PRAGMA query_only = ON) を直接読み取り、
// filters.local.json / .env と突合してオプトイン状態を表示する。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SqliteHistoryStore } from '@orca-social-bridge/core';
import { loadBridgeConfig } from './config.js';

function readArg(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function runSpacesCli(argv: string[] = process.argv.slice(2)): void {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`使い方:
  pnpm run spaces [オプション]

オプション:
  --channels <guildId>  指定サーバー ID 配下の観測済みチャンネル一覧を表示
  --platform <name>     プラットフォーム指定（既定: discord）
  --query <keyword>     サーバー名・ID の部分一致絞り込み
  --db-file <path>      参照する SQLite DB パスを上書き
  --json                filters.local.json にそのまま貼れる { id, label } JSON 配列を出力`);
    return;
  }

  const jsonMode = argv.includes('--json');
  const guildIdForChannels = readArg(argv, '--channels');
  const platform = readArg(argv, '--platform') ?? 'discord';
  const query = readArg(argv, '--query');
  const explicitDb = readArg(argv, '--db-file');

  const config = loadBridgeConfig(process.env, { cwd: process.cwd() });
  const dbPath = explicitDb ? resolve(process.cwd(), explicitDb) : config.dbFile ?? resolve(process.cwd(), './data/bridge.sqlite');

  const store = new SqliteHistoryStore({ dbPath, readOnly: true });
  try {
    if (guildIdForChannels) {
      const convs = store
        .listConversations({ platform, limit: 200 })
        .filter((c) => c.guild?.id === guildIdForChannels);

      if (jsonMode) {
        console.log(
          JSON.stringify(
            convs.map((c) => ({ id: c.channel.id, label: c.channel.name ?? c.channel.id })),
            null,
            2,
          ),
        );
        return;
      }

      console.log(`観測済みチャンネル一覧 (guildId=${guildIdForChannels}, db=${dbPath}):`);
      if (convs.length === 0) {
        console.log('  (該当サーバーのチャンネルはまだ記録されていません)');
        return;
      }
      for (const c of convs) {
        const chName = c.channel.name ? `#${c.channel.name}` : '(名称未取得)';
        console.log(`  ${c.channel.id}  ${chName}  (msgs: ${c.messageCount}, 最終: ${formatDateTime(c.lastMessageAt)})`);
      }
      return;
    }

    const spaces = store.listSpaces({
      platform,
      query,
      allowedGuildIds: config.filter.allowedGuildIds,
      mentionGuildMode: config.filter.mentionGuildMode,
    });

    if (jsonMode) {
      console.log(
        JSON.stringify(
          spaces.map((s) => ({ id: s.spaceId, label: s.name ?? s.spaceId })),
          null,
          2,
        ),
      );
      return;
    }

    console.log(`観測済み Discord サーバー一覧 (${dbPath}):`);
    if (spaces.length === 0) {
      console.log('  (まだサーバー情報は記録されていません。Chrome 拡張をアタッチして Discord タブを監視してください)');
      return;
    }
    for (const s of spaces) {
      const tag = s.mentionOptedIn ? '[OPT-IN]' : '[  OFF ]';
      const name = (s.name ?? '(名称未取得)').padEnd(18, ' ');
      console.log(
        `${tag} ${s.spaceId}  ${name}  (ch: ${s.channelCount}, msgs: ${s.messageCount}, 最終: ${formatDateTime(s.lastMessageAt)})`,
      );
    }
  } finally {
    store.close(false);
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  try {
    runSpacesCli();
  } catch (err) {
    console.error(`エラー: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
