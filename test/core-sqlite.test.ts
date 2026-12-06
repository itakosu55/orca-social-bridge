import { DatabaseSync } from 'node:sqlite';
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

describe('core: parseSearchQuery (FTS5 trigram + bigram FTS5 + LIKE + OR / -除外)', () => {
  it('3文字以上を trigram、2文字英数・CJK を bigram、1文字・記号混在を LIKE へ振り分け、OR / -除外 / 構文記号を安全に扱うこと', () => {
    const q1 = parseSearchQuery('見積書 納期 "API-設計" OR 議事録 -下書き -"テスト 環境"');
    expect(q1.mode).toBe('hybrid');
    expect(q1.ftsTerms).toEqual(['見積書', 'API-設計', '議事録']);
    expect(q1.bigramTerms).toEqual(['納期']);
    expect(q1.likeTerms).toEqual([]);
    expect(q1.excludeTerms).toEqual(['下書き', 'テスト 環境']);
    expect(q1.orClauses).toHaveLength(2);
    expect(q1.orClauses[0]?.ftsMatchExpression).toBe('"見積書" AND "API-設計"');
    expect(q1.orClauses[0]?.bigramMatchExpression).toBe('"納期"');
    expect(q1.orClauses[1]?.ftsMatchExpression).toBe('"議事録"');

    const q2 = parseSearchQuery('火曜');
    expect(q2.mode).toBe('fts5_bigram');
    expect(q2.ftsMatchExpression).toBeNull();
    expect(q2.bigramMatchExpression).toBe('"火曜"');
    expect(q2.bigramTerms).toEqual(['火曜']);

    const q2Sym = parseSearchQuery('C# あ');
    expect(q2Sym.mode).toBe('like_fallback');
    expect(q2Sym.likeTerms).toEqual(['C#', 'あ']);
    expect(q2Sym.likePatterns).toEqual(['%C#%', '%あ%']);

    const q3 = parseSearchQuery('100%_test\\ok');
    expect(q3.mode).toBe('fts5_trigram');
    expect(q3.ftsMatchExpression).toBe('"100%_test\\ok"');

    // 大文字 OR のみ演算子扱い（"OR" や小文字 or はリテラル語）
    const qOrLiteral = parseSearchQuery('"OR" 会議');
    expect(qOrLiteral.orClauses).toHaveLength(1);
    expect(qOrLiteral.bigramTerms).toEqual(['OR', '会議']);

    const qOrLower = parseSearchQuery('or 会議');
    expect(qOrLower.orClauses).toHaveLength(1);
    expect(qOrLower.bigramTerms).toEqual(['or', '会議']);

    // 除外のみ・余分な OR・空入力のエッジケース
    const qExOnly = parseSearchQuery('-スパム');
    expect(qExOnly.mode).toBe('fts5_trigram');
    expect(qExOnly.orClauses).toHaveLength(0);
    expect(qExOnly.excludeFtsTerms).toEqual(['スパム']);

    const qDanglingOr = parseSearchQuery('OR 見積書 OR OR');
    expect(qDanglingOr.orClauses).toHaveLength(1);
    expect(qDanglingOr.ftsTerms).toEqual(['見積書']);

    const q4 = parseSearchQuery('   ');
    expect(q4.mode).toBe('filter_only');
    expect(q4.terms).toEqual([]);
    expect(q4.excludeTerms).toEqual([]);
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

      // 2文字 CJK bigram FTS5（"火曜"）
      const shortRes = store.searchMessages({ query: '火曜' });
      expect(shortRes.queryMeta.mode).toBe('fts5_bigram');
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

  it('P0-1/P0-2: effective_ts 範囲検索・2文字日本語 bigram FTS5 が EXPLAIN QUERY PLAN 上でフルスキャン(SCAN m)しないこと', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-eqp-test-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const store = new SqliteHistoryStore({ dbPath });
    try {
      const events: NormalizedMessageEvent[] = [];
      for (let i = 1; i <= 30; i++) {
        const day = String(i).padStart(2, '0');
        events.push(
          makeEvent({
            conversationKey: i % 2 === 0 ? 'discord:channel:ch-a' : 'discord:channel:ch-b',
            channel: { id: i % 2 === 0 ? 'ch-a' : 'ch-b', name: i % 2 === 0 ? 'a' : 'b', parentId: null },
            message: {
              id: `1310000000000001${String(i).padStart(3, '0')}`,
              content: i === 15 ? '来週の会議で精算を確認します' : `通常メッセージ ${i}`,
              timestamp: `2026-11-${day}T10:00:00+09:00`,
              capturedAt: `2026-11-${day}T10:00:01.000Z`,
            },
          }),
        );
      }
      store.ingestBatch({ events });

      // タイムゾーン付き after/before の正規化とヒット確認
      const rangeSearch = store.searchMessages({
        after: '2026-11-15T00:00:00.000Z',
        before: '2026-11-16T01:00:00.000Z',
      });
      expect(rangeSearch.results.map((r) => r.message.id)).toEqual([
        '1310000000000001016',
        '1310000000000001015',
      ]);

      // 2文字日本語検索（確認・会議・精算）が bigram FTS5 でヒットすること
      for (const word of ['確認', '会議', '精算']) {
        const res = store.searchMessages({ query: word });
        expect(res.queryMeta.mode).toBe('fts5_bigram');
        expect(res.results.map((r) => r.message.id)).toEqual(['1310000000000001015']);
      }

      // EXPLAIN QUERY PLAN を実ファイル DB で検証
      const rawDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rangePlan = rawDb
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT m.*, c.scope
             FROM messages m
             JOIN conversations c ON c.conversation_key = m.conversation_key
             WHERE m.is_deleted = 0 AND m.effective_ts >= '2026-11-15T00:00:00.000Z'
             ORDER BY m.effective_ts DESC, m.sort_key DESC
             LIMIT 21`,
          )
          .all() as Array<{ detail: string }>;
        const rangeDetails = rangePlan.map((p) => p.detail).join('\n');
        expect(rangeDetails).toContain('idx_messages_deleted_effective_sort');
        expect(rangeDetails).not.toMatch(/SCAN m\b/);
        expect(rangeDetails).not.toContain('TEMP B-TREE FOR ORDER BY');

        const bigramPlan = rawDb
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT m.*, c.scope
             FROM messages_bigram_fts
             JOIN messages m ON m.rowid = messages_bigram_fts.rowid
             JOIN conversations c ON c.conversation_key = m.conversation_key
             WHERE messages_bigram_fts MATCH '"確認"' AND m.is_deleted = 0
             ORDER BY m.effective_ts DESC, m.sort_key DESC
             LIMIT 21`,
          )
          .all() as Array<{ detail: string }>;
        const bigramDetails = bigramPlan.map((p) => p.detail).join('\n');
        expect(bigramDetails).toContain('messages_bigram_fts VIRTUAL TABLE');
        expect(bigramDetails).not.toMatch(/SCAN m\b/);

        const convRangePlan = rawDb
          .prepare(
            `EXPLAIN QUERY PLAN
             SELECT m.*
             FROM messages m
             WHERE m.conversation_key = 'discord:channel:ch-a'
               AND m.is_deleted = 0
               AND m.effective_ts >= '2026-11-10T00:00:00.000Z'
               AND m.effective_ts <= '2026-11-20T00:00:00.000Z'
             ORDER BY m.effective_ts ASC, m.sort_key ASC
             LIMIT 101`,
          )
          .all() as Array<{ detail: string }>;
        const convDetails = convRangePlan.map((p) => p.detail).join('\n');
        expect(convDetails).toMatch(/idx_messages_(conv_)?deleted_effective_sort/);
        expect(convDetails).not.toMatch(/SCAN m\b/);
        expect(convDetails).not.toContain('TEMP B-TREE FOR ORDER BY');
      } finally {
        rawDb.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0-3: LIMIT+1 による hasMore 判定と includeTotalCount 既定 false / true の挙動を検証すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      const events = Array.from({ length: 5 }, (_, i) =>
        makeEvent({
          message: {
            id: `131000000000000200${i + 1}`,
            content: `進捗報告 ${i + 1} 件目`,
            timestamp: `2026-12-01T10:0${i}:00.000Z`,
          },
        }),
      );
      store.ingestBatch({ events });

      const page1Default = store.searchMessages({ query: '進捗報告', limit: 2, offset: 0 });
      expect(page1Default.queryMeta.totalCount).toBeNull();
      expect(page1Default.queryMeta.totalMatched).toBeNull();
      expect(page1Default.queryMeta.returnedCount).toBe(2);
      expect(page1Default.queryMeta.hasMore).toBe(true);

      const page3Default = store.searchMessages({ query: '進捗報告', limit: 2, offset: 4 });
      expect(page3Default.queryMeta.totalCount).toBeNull();
      expect(page3Default.queryMeta.returnedCount).toBe(1);
      expect(page3Default.queryMeta.hasMore).toBe(false);

      const withTotal = store.searchMessages({
        query: '進捗報告',
        limit: 2,
        offset: 0,
        includeTotalCount: true,
      });
      expect(withTotal.queryMeta.totalCount).toBe(5);
      expect(withTotal.queryMeta.totalMatched).toBe(5);
      expect(withTotal.queryMeta.hasMore).toBe(true);
    } finally {
      store.close();
    }
  });

  it('P1-1/P1-2/P1-3: メンション・リプライ検索、マルチカラムスニペット、hybrid順位、新フィルタ、OR/-除外が動作すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    const guildSf = '200000000000000001';
    try {
      store.ingestBatch({
        directory: {
          platform: 'discord',
          source: 'browser-cdp',
          spaces: [{ id: guildSf, name: '開発サーバー' }],
          channels: [
            { id: 'ch-active', scope: 'guild', guildId: guildSf, name: 'general', parentId: null, isArchived: false },
            { id: 'ch-arch', scope: 'guild', guildId: guildSf, name: 'old-log', parentId: null, isArchived: true },
          ],
          roles: [{ id: '400000000000000001', guildId: guildSf, name: '運営コア' }],
        },
        events: [
          // 1) メンション付き（user + role）＋ URLあり ＋ 自分メンション
          makeEvent({
            conversationKey: 'discord:channel:ch-active',
            guild: { id: guildSf, name: '開発サーバー' },
            channel: { id: 'ch-active', name: 'general', parentId: null },
            message: {
              id: '1310000000000003001',
              authorId: 'u-alice',
              authorName: 'アリス',
              mentionsSelf: true,
              mentionedUserIds: ['u-bob'],
              mentionedRoleIds: ['400000000000000001'],
              mentionedUsers: [{ id: 'u-bob', displayName: 'ボブ太郎' }],
              content: '<@u-bob> <@&400000000000000001> 資料はこちら https://example.com/doc',
              timestamp: '2026-12-06T10:00:00.000Z',
            },
          }),
          // 2) 空本文＋添付のみ＋Bot送信者＋リプライプレビュー
          makeEvent({
            conversationKey: 'discord:channel:ch-active',
            guild: { id: guildSf, name: '開発サーバー' },
            channel: { id: 'ch-active', name: 'general', parentId: null },
            message: {
              id: '1310000000000003002',
              authorId: 'u-bot',
              authorName: 'CI Bot',
              authorIsBot: true,
              content: '',
              attachments: [
                {
                  id: 'att-9',
                  filename: 'build_artifact.zip',
                  contentType: 'application/zip',
                  size: 1024,
                  width: null,
                  height: null,
                  description: 'リリース成果物',
                },
              ],
              replyTo: {
                messageId: '1310000000000003001',
                channelId: 'ch-active',
                guildId: guildSf,
                authorId: 'u-alice',
                authorName: 'アリス先輩',
                contentPreview: 'デプロイ手順のチェックリスト',
                timestamp: '2026-12-06T09:50:00.000Z',
                jumpUrl: null,
              },
              timestamp: '2026-12-06T11:00:00.000Z',
            },
          }),
          // 3) アーカイブ済みチャンネル＋自己発言＋古い日時（hybrid 検証用）
          makeEvent({
            conversationKey: 'discord:channel:ch-arch',
            guild: { id: guildSf, name: '開発サーバー' },
            channel: { id: 'ch-arch', name: 'old-log', parentId: null },
            message: {
              id: '1310000000000003003',
              authorId: 'u-self',
              authorName: '自分',
              isSelf: true,
              content: '予算計画 予算計画 予算計画の古い議事録',
              timestamp: '2024-01-01T10:00:00.000Z',
            },
          }),
          // 4) 最近の予算計画（1回出現だが新しい → hybrid で上位になること）
          makeEvent({
            conversationKey: 'discord:channel:ch-active',
            guild: { id: guildSf, name: '開発サーバー' },
            channel: { id: 'ch-active', name: 'general', parentId: null },
            message: {
              id: '1310000000000003004',
              authorId: 'u-alice',
              authorName: 'アリス',
              content: '来期の予算計画を更新しました',
              timestamp: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
            },
          }),
        ],
      });

      store.setConversationCrawlPolicy('discord:channel:ch-arch', 'excluded');
      store.setConversationCrawlPolicy('discord:channel:ch-active', 'priority');

      // P1-1: 解決済みユーザーメンション・ロールメンション・リプライプレビュー検索 & スニペット非null
      const mentionHit = store.searchMessages({ query: 'ボブ太郎' });
      expect(mentionHit.results.map((r) => r.message.id)).toEqual(['1310000000000003001']);
      expect(mentionHit.results[0]?.message.snippet).toContain('【ボブ太郎】');

      const roleHit = store.searchMessages({ query: '運営コア' });
      expect(roleHit.results.map((r) => r.message.id)).toEqual(['1310000000000003001']);

      const replyAuthorHit = store.searchMessages({ query: 'アリス先輩' });
      expect(replyAuthorHit.results.map((r) => r.message.id)).toEqual(['1310000000000003002']);
      expect(replyAuthorHit.results[0]?.message.snippet).toContain('【アリス先輩】');

      const replyPreviewHit = store.searchMessages({ query: 'チェックリスト' });
      expect(replyPreviewHit.results.map((r) => r.message.id)).toEqual(['1310000000000003002']);
      expect(replyPreviewHit.results[0]?.message.snippet).toContain('【チェックリスト】');

      const emptyContentAttHit = store.searchMessages({ query: 'リリース成果物' });
      expect(emptyContentAttHit.results.map((r) => r.message.id)).toEqual(['1310000000000003002']);
      expect(emptyContentAttHit.results[0]?.message.snippet).toContain('【リリース成果物】');

      // P1-2: relevance vs hybrid
      const byRel = store.searchMessages({ query: '予算計画', sort: 'relevance' });
      expect(byRel.results[0]?.message.id).toBe('1310000000000003003');
      const byHybrid = store.searchMessages({ query: '予算計画', sort: 'hybrid' });
      expect(byHybrid.results[0]?.message.id).toBe('1310000000000003004');
      // bigram / LIKE / filter-only でも hybrid がエラーにならないこと
      expect(() => store.searchMessages({ query: '予算', sort: 'hybrid' })).not.toThrow();
      expect(() => store.searchMessages({ query: '期', sort: 'hybrid' })).not.toThrow();
      expect(() => store.searchMessages({ sort: 'hybrid' })).not.toThrow();

      // P1-3: 新フィルタ群
      expect(store.searchMessages({ isArchived: true }).results.map((r) => r.message.id)).toEqual([
        '1310000000000003003',
      ]);
      expect(store.searchMessages({ crawlPolicy: 'excluded' }).results.map((r) => r.message.id)).toEqual([
        '1310000000000003003',
      ]);
      expect(store.searchMessages({ crawlPolicy: 'priority' }).results).toHaveLength(3);
      expect(store.searchMessages({ isSelf: true }).results.map((r) => r.message.id)).toEqual([
        '1310000000000003003',
      ]);
      expect(store.searchMessages({ mentionsSelf: true }).results.map((r) => r.message.id)).toEqual([
        '1310000000000003001',
      ]);
      expect(store.searchMessages({ authorIsBot: true }).results.map((r) => r.message.id)).toEqual([
        '1310000000000003002',
      ]);
      expect(store.searchMessages({ hasUrl: true }).results.map((r) => r.message.id)).toEqual([
        '1310000000000003001',
      ]);

      // P1-3: OR / -exclude / 除外のみ / 混在エンジン OR
      const orMixed = store.searchMessages({ query: 'チェックリスト OR 予算' });
      expect(orMixed.results.map((r) => r.message.id)).toEqual([
        '1310000000000003004',
        '1310000000000003002',
        '1310000000000003003',
      ]);

      const withExclude = store.searchMessages({ query: '予算計画 -議事録' });
      expect(withExclude.results.map((r) => r.message.id)).toEqual(['1310000000000003004']);

      const excludePhrase = store.searchMessages({ query: '予算計画 -"古い議事録"' });
      expect(excludePhrase.results.map((r) => r.message.id)).toEqual(['1310000000000003004']);

      const excludeOnly = store.searchMessages({ query: '-議事録 -リリース成果物 -ボブ太郎' });
      expect(excludeOnly.results.map((r) => r.message.id)).toEqual(['1310000000000003004']);
    } finally {
      store.close();
    }
  });

  it('v1 DB からの冪等マイグレーション・FTS5整合性・unmigrated DB の readOnly 互換を検証すること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-v1-to-v2-'));
    const dbPath = join(dir, 'bridge-v1.sqlite');
    try {
      const raw = new DatabaseSync(dbPath);
      raw.exec(`
        CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE spaces (platform TEXT NOT NULL, space_id TEXT NOT NULL, name TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (platform, space_id));
        CREATE TABLE conversations (
          conversation_key TEXT PRIMARY KEY, platform TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
          space_id TEXT, space_name TEXT, channel_id TEXT NOT NULL, channel_name TEXT, parent_channel_id TEXT,
          id_ordering TEXT NOT NULL DEFAULT 'snowflake', reached_beginning INTEGER NOT NULL DEFAULT 0,
          earliest_message_id TEXT, latest_message_id TEXT, last_message_at TEXT, updated_at TEXT NOT NULL
        );
        CREATE TABLE messages (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, conversation_key TEXT NOT NULL,
          message_id TEXT NOT NULL, sort_key TEXT NOT NULL, is_snowflake INTEGER NOT NULL DEFAULT 1,
          source TEXT NOT NULL, capture_origin TEXT NOT NULL, author_id TEXT, author_name TEXT NOT NULL,
          author_is_bot INTEGER NOT NULL DEFAULT 0, is_self INTEGER NOT NULL DEFAULT 0,
          mentions_self INTEGER NOT NULL DEFAULT 0, mentioned_user_ids_json TEXT NOT NULL DEFAULT '[]',
          content TEXT NOT NULL DEFAULT '', content_known INTEGER NOT NULL DEFAULT 1,
          reference_type TEXT, reply_to_message_id TEXT, reply_to_channel_id TEXT, reply_to_guild_id TEXT,
          reply_to_author_id TEXT, reply_to_author_name TEXT, reply_to_content_preview TEXT,
          forwards_json TEXT NOT NULL DEFAULT '[]', forwards_text TEXT NOT NULL DEFAULT '',
          attachments_json TEXT NOT NULL DEFAULT '[]', attachments_text TEXT NOT NULL DEFAULT '',
          embed_count INTEGER NOT NULL DEFAULT 0, embeds_json TEXT NOT NULL DEFAULT '[]', embeds_text TEXT NOT NULL DEFAULT '',
          timestamp TEXT, edited_timestamp TEXT, edit_count INTEGER NOT NULL DEFAULT 0,
          is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, captured_at TEXT NOT NULL,
          updated_at TEXT NOT NULL, jump_url TEXT,
          UNIQUE(platform, conversation_key, message_id)
        );
        CREATE VIRTUAL TABLE messages_fts USING fts5(content, forwards_text, attachments_text, embeds_text, author_name, content='messages', content_rowid='rowid', tokenize='trigram');
        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, content, forwards_text, attachments_text, embeds_text, author_name)
          VALUES (new.rowid, new.content, new.forwards_text, new.attachments_text, new.embeds_text, new.author_name);
        END;
        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content, forwards_text, attachments_text, embeds_text, author_name)
          VALUES ('delete', old.rowid, old.content, old.forwards_text, old.attachments_text, old.embeds_text, old.author_name);
        END;
        CREATE TRIGGER messages_au AFTER UPDATE OF content, forwards_text, attachments_text, embeds_text, author_name ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, content, forwards_text, attachments_text, embeds_text, author_name)
          VALUES ('delete', old.rowid, old.content, old.forwards_text, old.attachments_text, old.embeds_text, old.author_name);
          INSERT INTO messages_fts(rowid, content, forwards_text, attachments_text, embeds_text, author_name)
          VALUES (new.rowid, new.content, new.forwards_text, new.attachments_text, new.embeds_text, new.author_name);
        END;
        CREATE TABLE coverage_intervals (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_key TEXT NOT NULL, start_sort_key TEXT NOT NULL, end_sort_key TEXT NOT NULL, start_message_id TEXT, end_message_id TEXT, includes_beginning INTEGER NOT NULL DEFAULT 0, source_kind TEXT NOT NULL, observed_at TEXT NOT NULL);
        CREATE TABLE online_sessions (session_id TEXT PRIMARY KEY, platform TEXT NOT NULL, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT, start_reason TEXT NOT NULL, end_reason TEXT, had_decode_gap INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE space_roles (platform TEXT NOT NULL, space_id TEXT NOT NULL, role_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (platform, space_id, role_id));
        CREATE TABLE user_directory (platform TEXT NOT NULL, user_id TEXT NOT NULL, display_name TEXT NOT NULL, is_self INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (platform, user_id));
        INSERT INTO conversations VALUES ('discord:channel:ch-v1', 'discord', 'browser-cdp', 'guild', 'g-v1', '旧サーバー', 'ch-v1', 'general', NULL, 'snowflake', 0, '100', '101', '2026-12-01T10:00:00Z', '2026-12-01T10:00:00Z');
        INSERT INTO user_directory VALUES ('discord', '222', 'タロウ', 0, '2026-12-01T10:00:00Z');
        INSERT INTO space_roles VALUES ('discord', 'g-v1', '333', '開発チーム', '2026-12-01T10:00:00Z');
        INSERT INTO messages(platform, conversation_key, message_id, sort_key, source, capture_origin, author_id, author_name, mentioned_user_ids_json, content, reply_to_author_name, reply_to_content_preview, timestamp, captured_at, updated_at)
        VALUES
          ('discord', 'discord:channel:ch-v1', '100', 'sf:00100', 'browser-cdp', 'ws_create', '111', 'ハナコ', '["222"]', '<@222> <@&333> 会議の確認をお願いします', 'タロウ', '日程調整の件', '2026-12-01T19:00:00+09:00', '2026-12-01T10:00:01Z', '2026-12-01T10:00:01Z');
      `);
      raw.close();

      // 1) 未マイグレーション DB を readOnly で開いても検索・アクティブ一覧・レンジ取得がクラッシュしないこと
      const roUnmigrated = new SqliteHistoryStore({ dbPath, readOnly: true });
      expect(roUnmigrated.searchMessages({ query: '会議', sort: 'hybrid' }).results).toHaveLength(1);
      expect(roUnmigrated.listActiveConversations({ after: '2026-12-01T00:00:00Z' }).count).toBe(1);
      expect(
        roUnmigrated.getMessagesInRange({ conversationKey: 'discord:channel:ch-v1', after: '2026-12-01T00:00:00Z' }).messages,
      ).toHaveLength(1);
      roUnmigrated.close(false);

      // 2) 書込オープンで v2 マイグレーション実行
      const rw = new SqliteHistoryStore({ dbPath });
      expect(rw.getMeta('effective_ts_backfilled_v1')).toBe('1');
      expect(rw.getMeta('mentions_text_backfilled_v1')).toBe('1');
      expect(rw.getMeta('messages_fts_schema_version')).toBe('2');
      expect(rw.getMeta('messages_bigram_fts_backfilled_v1')).toBe('1');

      // 解決済みメンション・リプライプレビュー・2文字 bigram がバックフィル済みでヒットすること
      expect(rw.searchMessages({ query: 'タロウ' }).results).toHaveLength(1);
      expect(rw.searchMessages({ query: '開発チーム' }).results).toHaveLength(1);
      expect(rw.searchMessages({ query: '日程調整' }).results).toHaveLength(1);
      expect(rw.searchMessages({ query: '会議' }).results).toHaveLength(1);
      expect(
        rw.searchMessages({ after: '2026-12-01T10:00:00.000Z', before: '2026-12-01T10:00:00.000Z' }).results,
      ).toHaveLength(1);
      rw.close(true);

      // 3) 2回目オープンも冪等で FTS5 integrity-check が通ること
      const rw2 = new SqliteHistoryStore({ dbPath });
      rw2.close(true);

      const checkDb = new DatabaseSync(dbPath);
      try {
        expect(() => checkDb.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')")).not.toThrow();
        const row = checkDb.prepare('SELECT effective_ts, mentions_text FROM messages WHERE message_id = ?').get('100') as {
          effective_ts: string;
          mentions_text: string;
        };
        expect(row.effective_ts).toBe('2026-12-01T10:00:00.000Z');
        expect(row.mentions_text).toContain('@タロウ');
        expect(row.mentions_text).toContain('@開発チーム');
      } finally {
        checkDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
