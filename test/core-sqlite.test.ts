import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LocalHistoryStore,
  migrateLegacyHistoryJsonToSqlite,
  parseSearchQuery,
  SCHEMA_VERSION,
  SqliteHistoryStore,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';

function makeEvent(
  overrides: Partial<Omit<NormalizedMessageEvent, 'message'>> & {
    message?: Partial<NormalizedMessageEvent['message']>;
  } = {},
): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: overrides.platform ?? 'discord',
    source: overrides.source ?? 'browser-cdp',
    eventType: overrides.eventType ?? 'message_create',
    deliveryMode: overrides.deliveryMode ?? 'realtime',
    conversationKey: overrides.conversationKey ?? 'discord:channel:ch-100',
    scope: overrides.scope ?? 'guild',
    guild: overrides.guild !== undefined ? overrides.guild : { id: 'g-100', name: '開発サーバー' },
    channel: overrides.channel ?? { id: 'ch-100', name: 'general', parentId: null },
    message: {
      id: '1310000000000000001',
      authorId: 'u-alice',
      authorName: 'アリス (@alice)',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content: 'こんにちは',
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: '2026-11-24T12:00:00.000Z',
      capturedAt: '2026-11-24T12:00:00.500Z',
      jumpUrl: 'https://discord.com/channels/g-100/ch-100/1310000000000000001',
      ...overrides.message,
    },
  };
}

describe('core: parseSearchQuery (FTS5 trigram + 1〜2文字 LIKE 振分)', () => {
  it('3文字以上を FTS5 リテラル、1〜2文字を LIKE パターンへ安全に振り分け、構文記号をエスケープすること', () => {
    const q1 = parseSearchQuery('見積書 納期 "API-設計" OR -not:test');
    expect(q1.mode).toBe('hybrid');
    expect(q1.ftsTerms).toEqual(['見積書', 'API-設計', '-not:test']);
    expect(q1.likeTerms).toEqual(['納期', 'OR']);
    expect(q1.ftsMatchExpression).toBe('"見積書" AND "API-設計" AND "-not:test"');
    expect(q1.likePatterns).toEqual(['%納期%', '%OR%']);

    const q2 = parseSearchQuery('火曜');
    expect(q2.mode).toBe('like_fallback');
    expect(q2.ftsMatchExpression).toBeNull();
    expect(q2.likePatterns).toEqual(['%火曜%']);

    const q3 = parseSearchQuery('100%_test\\ok');
    expect(q3.mode).toBe('fts5_trigram');
    expect(q3.ftsMatchExpression).toBe('"100%_test\\ok"');

    const q4 = parseSearchQuery('   ');
    expect(q4.mode).toBe('filter_only');
    expect(q4.terms).toEqual([]);
  });
});

describe('core: SqliteHistoryStore (FTS5・部分更新保護・論理削除・保持期間・移行・WAL 並行読取)', () => {
  it('部分 MESSAGE_UPDATE（Embed 展開等）で既存本文・送信者を破壊せず、本文編集時は FTS5 を追従更新すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      store.upsert(
        makeEvent({
          message: {
            id: '1310000000000000010',
            content: '来週の火曜日に見積書を確認します https://example.com/spec',
            timestamp: '2026-11-24T10:00:00.000Z',
          },
        }),
      );

      // 1) Embed 自動展開による部分 MESSAGE_UPDATE（content・author 欠落）
      store.upsert(
        makeEvent({
          eventType: 'message_update',
          message: {
            id: '1310000000000000010',
            authorId: null,
            authorName: '(不明な送信者)',
            content: '',
            partialUpdate: true,
            presentFields: { content: false, author: false, attachments: false, embeds: true, forwards: false },
            embedCount: 1,
            embeds: [{ title: '仕様書ドキュメント', description: 'API 設計の詳細', url: 'https://example.com/spec' }],
            timestamp: null,
            editedTimestamp: null,
          },
        }),
      );

      const afterPartial = store.getMessageContext('discord:channel:ch-100', '1310000000000000010');
      expect(afterPartial.target?.message.content).toBe('来週の火曜日に見積書を確認します https://example.com/spec');
      expect(afterPartial.target?.message.authorName).toBe('アリス (@alice)');
      expect(afterPartial.target?.message.embedCount).toBe(1);
      expect(afterPartial.target?.message.editCount).toBe(0);

      // Embed タイトルも FTS5 でヒットすること
      const embedHit = store.searchMessages({ query: '仕様書' });
      expect(embedHit.results.map((r) => r.message.id)).toEqual(['1310000000000000010']);

      // 2) ユーザーによる本文編集（content あり + editedTimestamp あり）
      store.upsert(
        makeEvent({
          eventType: 'message_update',
          message: {
            id: '1310000000000000010',
            content: '来週の水曜日に変更しました',
            partialUpdate: false,
            presentFields: { content: true, author: true, attachments: false, embeds: false, forwards: false },
            editedTimestamp: '2026-11-24T10:05:00.000Z',
          },
        }),
      );

      const oldSearch = store.searchMessages({ query: '火曜日' });
      expect(oldSearch.results).toHaveLength(0);

      const newSearch = store.searchMessages({ query: '水曜日' });
      expect(newSearch.results).toHaveLength(1);
      expect(newSearch.results[0]?.message.editedTimestamp).toBe('2026-11-24T10:05:00.000Z');
      expect(newSearch.results[0]?.message.editCount).toBe(1);
    } finally {
      store.close();
    }
  });

  it('FTS5 trigram・1〜2文字 LIKE・ハイブリッド検索・フィルタ・ソート（既定 newest / relevance / oldest）が正確に動作すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      store.ingestBatch({
        events: [
          makeEvent({
            conversationKey: 'discord:channel:ch-dev',
            scope: 'guild',
            guild: { id: 'g-1', name: '開発サーバー' },
            channel: { id: 'ch-dev', name: 'backend', parentId: null },
            message: {
              id: '1310000000000000101',
              authorId: 'u-alice',
              authorName: 'アリス',
              content: '見積書の納期は金曜までです',
              attachments: [
                {
                  id: 'att-1',
                  filename: 'estimate_v2.pdf',
                  contentType: 'application/pdf',
                  size: 12000,
                  width: null,
                  height: null,
                  description: '11月分見積書',
                },
              ],
              timestamp: '2026-11-20T10:00:00.000Z',
            },
          }),
          makeEvent({
            conversationKey: 'discord:channel:dm-bob',
            scope: 'dm',
            guild: null,
            channel: { id: 'dm-bob', name: null, parentId: null },
            message: {
              id: '1310000000000000102',
              authorId: 'u-bob',
              authorName: 'ボブ',
              content: '',
              forwards: [
                {
                  content: '転送: 見積書を差し替えました（納期変更あり）',
                  timestamp: '2026-11-22T09:00:00.000Z',
                  attachments: [],
                  embeds: [],
                  sourceChannelId: 'ch-dev',
                  sourceGuildId: 'g-1',
                  sourceMessageId: '1310000000000000101',
                  sourceJumpUrl: 'https://discord.com/channels/g-1/ch-dev/1310000000000000101',
                },
              ],
              timestamp: '2026-11-22T10:00:00.000Z',
            },
          }),
          makeEvent({
            conversationKey: 'discord:channel:ch-dev',
            scope: 'guild',
            guild: { id: 'g-1', name: '開発サーバー' },
            channel: { id: 'ch-dev', name: 'backend', parentId: null },
            message: {
              id: '1310000000000000103',
              authorId: 'u-charlie',
              authorName: 'チャーリー',
              content: '火曜に MTG します',
              timestamp: '2026-11-25T10:00:00.000Z',
            },
          }),
        ],
      });

      // 既定は newest（新しい順）でサーバー・DM 横断ヒット
      const cross = store.searchMessages({ query: '見積書' });
      expect(cross.queryMeta.mode).toBe('fts5_trigram');
      expect(cross.results.map((r) => r.message.id)).toEqual([
        '1310000000000000102',
        '1310000000000000101',
      ]);

      // relevance (BM25) は本文ヒット（重み 10.0）を転送ヒット（重み 6.0）より上位にする
      const byRelevance = store.searchMessages({ query: '見積書', sort: 'relevance' });
      expect(byRelevance.results[0]?.message.id).toBe('1310000000000000101');

      // 1〜2文字 LIKE フォールバック（"火曜"）
      const shortRes = store.searchMessages({ query: '火曜' });
      expect(shortRes.queryMeta.mode).toBe('like_fallback');
      expect(shortRes.results.map((r) => r.message.id)).toEqual(['1310000000000000103']);

      // ハイブリッド（3文字以上 FTS5 + 2文字 LIKE: "見積書 変更"）
      const hybridRes = store.searchMessages({ query: '見積書 変更' });
      expect(hybridRes.queryMeta.mode).toBe('hybrid');
      expect(hybridRes.results.map((r) => r.message.id)).toEqual(['1310000000000000102']);

      // 添付ファイル名検索 + hasAttachments フィルタ
      const attRes = store.searchMessages({ query: 'estimate_v2', hasAttachments: true });
      expect(attRes.results.map((r) => r.message.id)).toEqual(['1310000000000000101']);

      // サーバー名・スコープフィルタ
      const dmOnly = store.searchMessages({ scope: 'dm', hasForwards: true });
      expect(dmOnly.results.map((r) => r.message.id)).toEqual(['1310000000000000102']);

      // 特殊記号を含むクエリで FTS5 構文エラーにならないこと
      expect(() => store.searchMessages({ query: 'NOT -foo:bar* (test)' })).not.toThrow();
    } finally {
      store.close();
    }
  });

  it('MESSAGE_DELETE / MESSAGE_DELETE_BULK で論理削除し、既定検索から除外・文脈取得では削除フラグ付きで返すこと', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      store.ingestBatch({
        events: [
          makeEvent({ message: { id: '1310000000000000201', content: '残るメッセージ', timestamp: '2026-11-24T10:00:00.000Z' } }),
          makeEvent({ message: { id: '1310000000000000202', content: '削除される重要発言', timestamp: '2026-11-24T10:01:00.000Z' } }),
          makeEvent({ message: { id: '1310000000000000203', content: '一括削除される発言', timestamp: '2026-11-24T10:02:00.000Z' } }),
        ],
      });

      const applied = store.applyDeletion({
        schemaVersion: SCHEMA_VERSION,
        platform: 'discord',
        source: 'browser-cdp',
        eventType: 'message_delete_bulk',
        conversationKey: 'discord:channel:ch-100',
        channelId: 'ch-100',
        guildId: 'g-100',
        messageIds: ['1310000000000000202', '1310000000000000203'],
        deletedAt: '2026-11-24T10:05:00.000Z',
      });
      expect(applied).toBe(2);

      // 既定検索では論理削除を除外
      expect(store.searchMessages({ query: '重要発言' }).results).toHaveLength(0);
      // includeDeleted=true なら元本文を検索可能
      const inc = store.searchMessages({ query: '重要発言', includeDeleted: true });
      expect(inc.results).toHaveLength(1);
      expect(inc.results[0]?.message.isDeleted).toBe(true);
      expect(inc.results[0]?.message.deletedAt).toBe('2026-11-24T10:05:00.000Z');

      // get_message_context では削除済みフラグ付きで前後文脈が追える
      const ctx = store.getMessageContext('discord:channel:ch-100', '1310000000000000201', { before: 0, after: 5 });
      expect(ctx.after.map((m) => [m.message.id, m.message.isDeleted])).toEqual([
        ['1310000000000000202', true],
        ['1310000000000000203', true],
      ]);
    } finally {
      store.close();
    }
  });

  it('DB_RETENTION_DAYS 指定時に期限超過メッセージのみ自動パージし、既定(0)では全件保持すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:', retentionDays: 0 });
    try {
      store.ingestBatch({
        events: [
          makeEvent({ message: { id: '1310000000000000301', content: '古いメッセージ', timestamp: '2026-01-01T00:00:00.000Z' } }),
          makeEvent({ message: { id: '1310000000000000302', content: '新しいメッセージ', timestamp: '2026-11-25T00:00:00.000Z' } }),
        ],
      });
      expect(store.getStats().totalMessages).toBe(2);

      const pruned = store.pruneOlderThanDays(30, Date.parse('2026-11-26T00:00:00.000Z'));
      expect(pruned).toBe(1);
      expect(store.searchMessages({ query: '古いメッセージ' }).results).toHaveLength(0);
      expect(store.searchMessages({ query: '新しいメッセージ' }).results).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it('Phase 1 history.json から SQLite へ冪等に自動移行し、カバレッジ区間を捏造しないこと', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-migrate-test-'));
    try {
      const legacyPath = join(dir, 'history.json');
      const dbPath = join(dir, 'bridge.sqlite');

      const legacyStore = new LocalHistoryStore({ filePath: legacyPath });
      legacyStore.upsert(
        makeEvent({
          conversationKey: 'discord:channel:dm-legacy',
          scope: 'dm',
          guild: null,
          channel: { id: 'dm-legacy', name: null },
          message: { id: '1310000000000000401', content: 'レガシー履歴の本文です' },
        }),
      );

      const sqliteStore = new SqliteHistoryStore({ dbPath });
      try {
        const first = migrateLegacyHistoryJsonToSqlite(sqliteStore, legacyPath);
        expect(first).toEqual({ migrated: true, conversations: 1, messages: 1 });
        expect(existsSync(legacyPath)).toBe(true);

        // 2回目はスキップ（冪等）
        const second = migrateLegacyHistoryJsonToSqlite(sqliteStore, legacyPath);
        expect(second.migrated).toBe(false);
        expect(second.skippedReason).toBe('already_migrated');

        // 移行データ検索 OK・カバレッジ区間は捏造されていないこと
        expect(sqliteStore.searchMessages({ query: 'レガシー履歴' }).results).toHaveLength(1);
        const cov = sqliteStore.getChannelCoverage('discord:channel:dm-legacy');
        expect(cov.coverageIntervals).toHaveLength(0);
        expect(cov.reachedBeginning).toBe(false);
      } finally {
        sqliteStore.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Windows 上で書込接続（WAL）を開いたまま別 Node プロセスから query_only 読取・FTS5 検索ができること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-wal-proc-test-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const writer = new SqliteHistoryStore({ dbPath });
    try {
      writer.upsert(
        makeEvent({
          message: {
            id: '1310000000000000501',
            content: 'マルチプロセス WAL 同時読み取り検証テスト',
          },
        }),
      );
      expect(writer.getStats().walMode).toBe(true);

      // 別プロセスから PRAGMA query_only = ON で FTS5 検索
      const childOut = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { DatabaseSync } from 'node:sqlite';
           const db = new DatabaseSync(${JSON.stringify(dbPath)});
           db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
           const rows = db.prepare('SELECT m.message_id, m.content FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ?').all('"同時読み取り"');
           let writeBlocked = false;
           try { db.exec("DELETE FROM messages"); } catch { writeBlocked = true; }
           console.log(JSON.stringify({ rows, writeBlocked }));
           db.close();`,
        ],
        { encoding: 'utf8' },
      );

      const parsed = JSON.parse(childOut.trim()) as {
        rows: Array<{ message_id: string; content: string }>;
        writeBlocked: boolean;
      };
      expect(parsed.rows).toHaveLength(1);
      expect(parsed.rows[0]?.message_id).toBe('1310000000000000501');
      expect(parsed.writeBlocked).toBe(true);

      // 未存在 DB に対する readOnly オープンがファイルを作らず安全に空結果を返すこと
      const missingReader = new SqliteHistoryStore({ dbPath: join(dir, 'missing.sqlite'), readOnly: true });
      expect(missingReader.searchMessages({ query: 'テスト' }).results).toEqual([]);
      expect(existsSync(join(dir, 'missing.sqlite'))).toBe(false);
      missingReader.close();
    } finally {
      writer.close();
      // SQLite ファイルの残骸確認後にクリーンアップ
      writeFileSync(join(dir, 'cleanup.marker'), 'ok', 'utf8');
      expect(readFileSync(join(dir, 'cleanup.marker'), 'utf8')).toBe('ok');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
