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
  --roles <guildId>     指定サーバー ID の観測済みロールと自分所属／除外設定を表示
  --platform <name>     プラットフォーム指定（既定: discord）
  --query <keyword>     サーバー名・ID の部分一致絞り込み
  --db-file <path>      参照する SQLite DB パスを上書き
  --json                filters.local.json にそのまま貼れる { id, label } JSON 配列を出力`);
    return;
  }

  const jsonMode = argv.includes('--json');
  const guildIdForChannels = readArg(argv, '--channels');
  const guildIdForRoles = readArg(argv, '--roles');
  const platform = readArg(argv, '--platform') ?? 'discord';
  const query = readArg(argv, '--query');
  const explicitDb = readArg(argv, '--db-file');

  const config = loadBridgeConfig(process.env, { cwd: process.cwd() });
  const dbPath = explicitDb ? resolve(process.cwd(), explicitDb) : config.dbFile ?? resolve(process.cwd(), './data/bridge.sqlite');

  const store = new SqliteHistoryStore({ dbPath, readOnly: true });
  try {
    if (guildIdForRoles) {
      const observedSelfRoles = store.getSelfGuildRoles(platform, guildIdForRoles);
      const selfRoleIds = observedSelfRoles ?? [];
      const selfSet = new Set(selfRoleIds);
      const excludeSet = new Set(config.filter.excludeRoleIds);
      const noPeerCancelSet = new Set(config.filter.noPeerCancelRoleIds);
      const catalog = store.listSpaceRoles(platform, guildIdForRoles);
      const catalogMap = new Map(catalog.map((r) => [r.roleId, r.name]));

      if (jsonMode) {
        const out = selfRoleIds.map((id) => {
          const name = catalogMap.get(id);
          return { id, label: name ? `@${name}` : id };
        });
        console.log(JSON.stringify(out, null, 2));
        return;
      }

      console.log(`観測済みロール一覧 (guildId=${guildIdForRoles}, db=${dbPath}):`);
      if (observedSelfRoles === null) {
        console.log(
          '  ※ このサーバーの自己所属ロールはまだ未観測です（大規模サーバー等で READY に自分情報が含まれない場合は、該当サーバーで 1 回リアクションまたは発言すると即取得されます）。',
        );
      }

      const seen = new Set<string>();
      const rows: Array<{ id: string; name: string | null }> = [];
      for (const r of catalog) {
        seen.add(r.roleId);
        rows.push({ id: r.roleId, name: r.name });
      }
      for (const id of selfRoleIds) {
        if (!seen.has(id)) {
          rows.push({ id, name: null });
        }
      }

      if (rows.length === 0) {
        console.log('  (該当サーバーのロールはまだ記録されていません)');
        return;
      }

      for (const r of rows) {
        const isSelf = selfSet.has(r.id);
        const selfTag = isSelf ? '[SELF  ]' : '[OTHER ]';
        let statusTag = '            ';
        if (isSelf) {
          if (excludeSet.has(r.id)) {
            statusTag = '[EXCLUDED  ]';
          } else if (noPeerCancelSet.has(r.id)) {
            statusTag = '[NO-CANCEL ]';
          } else {
            statusTag = '[ACTIVE    ]';
          }
        }
        const label = r.name ? `@${r.name}` : '(ロール名未取得)';
        console.log(`  ${selfTag}${statusTag} ${r.id}  ${label}`);
      }
      return;
    }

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
    let hasUnobservedOptInGuild = false;
    for (const s of spaces) {
      const tag = s.mentionOptedIn ? '[OPT-IN]' : '[  OFF ]';
      const name = (s.name ?? '(名称未取得)').padEnd(18, ' ');
      const selfRoles = s.selfRoleCount ?? 0;
      if (s.mentionOptedIn && selfRoles === 0) {
        hasUnobservedOptInGuild = true;
      }
      console.log(
        `${tag} ${s.spaceId}  ${name}  (ch: ${s.channelCount}, selfRoles: ${selfRoles}, msgs: ${s.messageCount}, 最終: ${formatDateTime(s.lastMessageAt)})`,
      );
    }
    if (hasUnobservedOptInGuild) {
      console.log(
        '\n※ selfRoles: 0 のオプトイン済みサーバーについて: 大規模サーバー等で READY に自分情報が含まれない場合は、該当サーバーで 1 回リアクションまたは発言すると即座に自己ロールが取得されます（詳細は --roles <guildId> で確認可能）。',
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
