// Phase 1 の JSON 履歴ファイル（data/history.json）から Phase 2 SQLite ストアへの冪等な自動移行処理
// Node 専用モジュール。元の history.json は自動削除せず安全に残置する。

import { existsSync, readFileSync } from 'node:fs';
import type { SafeLogger } from './sanitize.js';
import { parseNormalizedMessageEvent, type NormalizedMessageEvent } from './schema.js';
import type { SqliteHistoryStore } from './sqlite-store.js';

const MIGRATION_META_KEY = 'migrated_from_history_json_at';

export interface HistoryMigrationResult {
  migrated: boolean;
  conversations: number;
  messages: number;
  skippedReason?: 'already_migrated' | 'file_not_found' | 'invalid_format' | 'empty';
}

interface LegacyHistoryFile {
  version?: number;
  conversations?: Array<{
    conversationKey?: string;
    messages?: unknown[];
  }>;
}

/**
 * 既存の Phase 1 `history.json` が存在し未移行であれば、単一トランザクションで SQLite へ取り込む。
 * Phase 1 履歴は連続性情報を持たないため、coverage_intervals は一切捏造しない。
 */
export function migrateLegacyHistoryJsonToSqlite(
  store: SqliteHistoryStore,
  historyFilePath: string | null | undefined,
  logger?: SafeLogger,
): HistoryMigrationResult {
  if (!historyFilePath || !existsSync(historyFilePath)) {
    return { migrated: false, conversations: 0, messages: 0, skippedReason: 'file_not_found' };
  }

  if (store.getMeta(MIGRATION_META_KEY)) {
    return { migrated: false, conversations: 0, messages: 0, skippedReason: 'already_migrated' };
  }

  let parsed: LegacyHistoryFile;
  try {
    parsed = JSON.parse(readFileSync(historyFilePath, 'utf8')) as LegacyHistoryFile;
  } catch (err) {
    logger?.warn(`Phase 1 履歴 JSON のパースに失敗したため移行をスキップします: ${(err as Error).message}`);
    return { migrated: false, conversations: 0, messages: 0, skippedReason: 'invalid_format' };
  }

  if (parsed.version !== 1 || !Array.isArray(parsed.conversations)) {
    return { migrated: false, conversations: 0, messages: 0, skippedReason: 'invalid_format' };
  }

  const eventsToImport: NormalizedMessageEvent[] = [];
  const convKeys = new Set<string>();

  for (const bucket of parsed.conversations) {
    if (!bucket || !Array.isArray(bucket.messages)) continue;
    for (const rawMsg of bucket.messages) {
      const validated = parseNormalizedMessageEvent(rawMsg);
      if (!validated.ok) continue;
      const ev = validated.value;
      ev.message.captureOrigin = 'migration_v1';
      eventsToImport.push(ev);
      convKeys.add(ev.conversationKey);
    }
  }

  const nowIso = new Date().toISOString();
  if (eventsToImport.length === 0) {
    store.setMeta(MIGRATION_META_KEY, nowIso, nowIso);
    return { migrated: false, conversations: 0, messages: 0, skippedReason: 'empty' };
  }

  store.ingestBatch({ events: eventsToImport });
  store.setMeta(MIGRATION_META_KEY, nowIso, nowIso);

  logger?.info(
    `Phase 1 履歴ファイルから SQLite へ自動移行しました (conversations=${convKeys.size}, messages=${eventsToImport.length})`,
  );

  return {
    migrated: true,
    conversations: convKeys.size,
    messages: eventsToImport.length,
  };
}
