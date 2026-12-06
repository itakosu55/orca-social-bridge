import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  buildDiscordJumpUrl,
  classifyChannelCoverage,
  deriveIntervalFromObservation,
  evaluateEffectiveCoverage,
  isSnowflakeId,
  mergeCoverageIntervals,
  SCHEMA_VERSION,
  snowflakeToSortKey,
  snowflakeToTimestampIso,
  SqliteHistoryStore,
  timestampMsToSnowflake,
  type CoverageObservation,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';

function makeSf(offsetSeconds: number): string {
  const baseMs = Date.parse('2026-11-24T12:00:00.000Z');
  return timestampMsToSnowflake(baseMs + offsetSeconds * 1000, false);
}

function makeMsg(id: string, content: string, offsetSeconds: number, origin: 'rest_history' | 'rest_search' = 'rest_history'): NormalizedMessageEvent {
  const ts = new Date(Date.parse('2026-11-24T12:00:00.000Z') + offsetSeconds * 1000).toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: 'discord',
    source: 'browser-cdp',
    eventType: origin === 'rest_search' ? 'search_result' : 'history_message',
    deliveryMode: origin === 'rest_search' ? 'search' : 'backfill',
    conversationKey: 'discord:channel:ch-cov',
    scope: 'guild',
    guild: { id: 'g-cov', name: 'カバレッジ検証サーバー' },
    channel: { id: 'ch-cov', name: 'history', parentId: null },
    message: {
      id,
      authorId: 'u-1',
      authorName: 'Alice',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content,
      forwards: [],
      attachments: [],
      embedCount: 0,
      captureOrigin: origin,
      timestamp: ts,
      capturedAt: ts,
      jumpUrl: `https://discord.com/channels/g-cov/ch-cov/${id}`,
    },
  };
}

describe('core: Snowflake 変換・ジャンプ URL 生成', () => {
  it('64bit Snowflake ID の精度を保ったまま 20桁ソートキーと時刻を往復変換できること', () => {
    const sf1 = makeSf(0);
    const sf2 = makeSf(60);
    expect(isSnowflakeId(sf1)).toBe(true);
    expect(isSnowflakeId('m-1')).toBe(false);
    expect(snowflakeToSortKey(sf1) < snowflakeToSortKey(sf2)).toBe(true);
    expect(snowflakeToTimestampIso(sf1)).toBe('2026-11-24T12:00:00.000Z');
  });

  it('Discord ジャンプ URL を Guild / DM / 不明スコープに応じて安全に生成すること', () => {
    expect(buildDiscordJumpUrl({ guildId: 'g-1', scope: 'guild', channelId: 'c-1', messageId: 'm-1' })).toBe(
      'https://discord.com/channels/g-1/c-1/m-1',
    );
    expect(buildDiscordJumpUrl({ guildId: null, scope: 'dm', channelId: 'dm-1', messageId: 'm-2' })).toBe(
      'https://discord.com/channels/@me/dm-1/m-2',
    );
    expect(buildDiscordJumpUrl({ guildId: null, scope: 'unknown', channelId: 'th-1', messageId: 'm-3' })).toBeNull();
  });
});

describe('core: coverage_intervals 導出・マージ・検索結果除外・around 補完', () => {
  it('latest + before=B + after=A の隣接ページが重複・境界一致で 1 つの連続区間へ自動マージされること', () => {
    const sf10 = makeSf(10);
    const sf20 = makeSf(20);
    const sf30 = makeSf(30);
    const sf40 = makeSf(40);
    const sf50 = makeSf(50);

    const obsLatest: CoverageObservation = {
      schemaVersion: SCHEMA_VERSION,
      platform: 'discord',
      conversationKey: 'discord:channel:ch-cov',
      queryKind: 'latest',
      anchorMessageId: null,
      requestedLimit: 50,
      returnedCount: 50,
      oldestMessageId: sf30,
      newestMessageId: sf40,
      observedAt: '2026-11-24T12:00:42.000Z',
    };
    const obsBefore: CoverageObservation = {
      schemaVersion: SCHEMA_VERSION,
      platform: 'discord',
      conversationKey: 'discord:channel:ch-cov',
      queryKind: 'before',
      anchorMessageId: sf30,
      requestedLimit: 50,
      returnedCount: 12, // < 50 なので reached_beginning = true
      oldestMessageId: sf10,
      newestMessageId: sf20,
      observedAt: '2026-11-24T12:00:45.000Z',
    };
    const obsAfter: CoverageObservation = {
      schemaVersion: SCHEMA_VERSION,
      platform: 'discord',
      conversationKey: 'discord:channel:ch-cov',
      queryKind: 'after',
      anchorMessageId: sf40,
      requestedLimit: 50,
      returnedCount: 5,
      oldestMessageId: sf40,
      newestMessageId: sf50,
      observedAt: '2026-11-24T12:00:55.000Z',
    };

    const i1 = deriveIntervalFromObservation(obsLatest)!;
    const i2 = deriveIntervalFromObservation(obsBefore)!;
    const i3 = deriveIntervalFromObservation(obsAfter)!;
    expect(i1.includesBeginning).toBe(false);
    expect(i2.includesBeginning).toBe(true);

    const merged = mergeCoverageIntervals([i1, i2, i3]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.includesBeginning).toBe(true);
    expect(merged[0]?.startMessageId).toBe(sf10);
    expect(merged[0]?.endMessageId).toBe(sf50);
  });

  it('検索結果単発のメッセージは前後ギャップあり＋suggestedJumpUrl を返し、around=C 取得後に連続補完済みへ変化すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      const sf100 = makeSf(100);
      const sf110 = makeSf(110);
      const sf120 = makeSf(120);
      const sf130 = makeSf(130);
      const sf140 = makeSf(140);

      // 1) 検索 API からの受動取込（coverageObservation なし）
      store.ingestBatch({
        events: [makeMsg(sf120, '検索ヒットした重要メッセージ', 120, 'rest_search')],
      });

      const beforeAround = store.getMessageContext('discord:channel:ch-cov', sf120, { before: 2, after: 2 });
      expect(beforeAround.target?.message.id).toBe(sf120);
      expect(beforeAround.coverage?.hasBeforeGap).toBe(true);
      expect(beforeAround.coverage?.hasAfterGap).toBe(true);
      expect(beforeAround.coverage?.suggestedJumpUrl).toBe(`https://discord.com/channels/g-cov/ch-cov/${sf120}`);

      // 2) オーナーがジャンプ URL を開き GET /messages?around=sf120&limit=50 が受動捕捉される
      store.ingestBatch({
        events: [
          makeMsg(sf100, '前2', 100),
          makeMsg(sf110, '前1', 110),
          makeMsg(sf120, '検索ヒットした重要メッセージ', 120),
          makeMsg(sf130, '後1', 130),
          makeMsg(sf140, '後2', 140),
        ],
        coverageObservations: [
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            conversationKey: 'discord:channel:ch-cov',
            queryKind: 'around',
            anchorMessageId: sf120,
            requestedLimit: 50,
            returnedCount: 5,
            oldestMessageId: sf100,
            newestMessageId: sf140,
            observedAt: '2026-11-24T12:10:00.000Z',
          },
        ],
      });

      const afterAround = store.getMessageContext('discord:channel:ch-cov', sf120, { before: 2, after: 2 });
      expect(afterAround.before.map((m) => m.message.id)).toEqual([sf100, sf110]);
      expect(afterAround.after.map((m) => m.message.id)).toEqual([sf130, sf140]);
      expect(afterAround.coverage?.beforeComplete).toBe(true);
      expect(afterAround.coverage?.afterComplete).toBe(true);
      expect(afterAround.coverage?.hasBeforeGap).toBe(false);
      expect(afterAround.coverage?.hasAfterGap).toBe(false);
      expect(afterAround.coverage?.suggestedJumpUrl).toBeNull();
    } finally {
      store.close();
    }
  });

  it('オンラインセッションと decode_gap が getChannelCoverage の possibleGaps に反映されること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      store.recordSessionEvent({
        schemaVersion: SCHEMA_VERSION,
        platform: 'discord',
        sessionId: 'local-uuid-1',
        action: 'start',
        reason: 'ready',
        at: '2026-11-24T12:00:00.000Z',
      });
      store.recordSessionEvent({
        schemaVersion: SCHEMA_VERSION,
        platform: 'discord',
        sessionId: 'local-uuid-1',
        action: 'heartbeat',
        at: '2026-11-24T12:05:00.000Z',
        hadDecodeGap: true,
      });

      const report = store.getChannelCoverage('discord:channel:ch-cov');
      expect(report.onlineSessions).toHaveLength(1);
      expect(report.onlineSessions[0]?.hadDecodeGap).toBe(true);
      expect(report.possibleGaps.some((g) => g.reason === 'decode_gap' || g.reason === 'no_coverage')).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe('core: 6状態カバレッジ判定・オフライン偽ギャップ抑止・SQLite マイグレーション・一括集計', () => {
  it('evaluateEffectiveCoverage が remoteLastMessageId 到達済みなら ws_offline 偽ギャップを抑止し、未達なら behind_remote_head を検出すること', () => {
    const sf10 = makeSf(10);
    const sf50 = makeSf(50);
    const sf90 = makeSf(90);

    const interval = deriveIntervalFromObservation({
      schemaVersion: SCHEMA_VERSION,
      platform: 'discord',
      conversationKey: 'discord:channel:ch-head',
      queryKind: 'before',
      anchorMessageId: sf50,
      requestedLimit: 50,
      returnedCount: 10,
      oldestMessageId: sf10,
      newestMessageId: sf50,
      observedAt: '2026-11-24T12:01:00.000Z',
    })!;

    // remoteLastMessageId === sf50 で既に最後端到達済み → 1日後でも ws_offline 偽ギャップを出さない
    const covered = evaluateEffectiveCoverage({
      channelIntervals: [interval],
      onlineSessions: [],
      reachedBeginning: true,
      remoteLastMessageId: sf50,
      nowIso: '2026-11-25T12:00:00.000Z',
    });
    expect(covered.possibleGaps).toHaveLength(0);

    // remoteLastMessageId === sf90（新着あり）かつオフライン → behind_remote_head を検出
    const behind = evaluateEffectiveCoverage({
      channelIntervals: [interval],
      onlineSessions: [],
      reachedBeginning: true,
      remoteLastMessageId: sf90,
      nowIso: '2026-11-25T12:00:00.000Z',
    });
    expect(behind.possibleGaps.some((g) => g.reason === 'behind_remote_head')).toBe(true);
  });

  it('classifyChannelCoverage が 6 状態（complete / empty / gapped / partial / unstarted / excluded）を厳密分類すること', () => {
    const sf10 = makeSf(10);
    const sf20 = makeSf(20);
    const intervalPartial = deriveIntervalFromObservation({
      schemaVersion: SCHEMA_VERSION,
      platform: 'discord',
      conversationKey: 'discord:channel:1',
      queryKind: 'latest',
      anchorMessageId: null,
      requestedLimit: 50,
      returnedCount: 50,
      oldestMessageId: sf10,
      newestMessageId: sf20,
      observedAt: '2026-11-24T12:00:25.000Z',
    })!;
    const intervalBeg = { ...intervalPartial, includesBeginning: true };

    // excluded: ポリシー除外 / カテゴリ(4) / フォーラム(15) / 空ボイス(2)
    expect(
      classifyChannelCoverage({
        channelType: 0,
        channelPolicy: 'excluded',
        spacePolicy: 'default',
        reachedBeginning: true,
        messageCount: 10,
        channelIntervals: [intervalBeg],
        possibleGaps: [],
        remoteLastMessageId: sf20,
      }).status,
    ).toBe('excluded');
    expect(
      classifyChannelCoverage({
        channelType: 4,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 0,
        channelIntervals: [],
        possibleGaps: [],
        remoteLastMessageId: null,
      }).status,
    ).toBe('excluded');
    expect(
      classifyChannelCoverage({
        channelType: 15,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 0,
        channelIntervals: [],
        possibleGaps: [],
        remoteLastMessageId: null,
      }).status,
    ).toBe('excluded');
    expect(
      classifyChannelCoverage({
        channelType: 2,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 0,
        channelIntervals: [],
        possibleGaps: [],
        remoteLastMessageId: null,
      }).status,
    ).toBe('excluded');
    // Voice でもテキストチャット履歴 (remoteLastMessageId あり) なら対象外にしない
    expect(
      classifyChannelCoverage({
        channelType: 2,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 0,
        channelIntervals: [],
        possibleGaps: [],
        remoteLastMessageId: sf20,
      }).status,
    ).toBe('unstarted');

    // empty: channelType 確定かつ remoteLastMessageId === null / legacy (channelType === null) は unstarted
    expect(
      classifyChannelCoverage({
        channelType: 0,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 0,
        channelIntervals: [],
        possibleGaps: [],
        remoteLastMessageId: null,
      }).status,
    ).toBe('empty');
    expect(
      classifyChannelCoverage({
        channelType: null,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 0,
        channelIntervals: [],
        possibleGaps: [],
        remoteLastMessageId: null,
      }).status,
    ).toBe('unstarted');

    // complete / partial / gapped
    expect(
      classifyChannelCoverage({
        channelType: 0,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: true,
        messageCount: 5,
        channelIntervals: [intervalBeg],
        possibleGaps: [],
        remoteLastMessageId: sf20,
      }).status,
    ).toBe('complete');

    expect(
      classifyChannelCoverage({
        channelType: 0,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 50,
        channelIntervals: [intervalPartial],
        possibleGaps: [{ from: null, to: '2026-11-24T12:00:10.000Z', reason: 'before_earliest_capture' }],
        remoteLastMessageId: sf20,
      }).status,
    ).toBe('partial');

    expect(
      classifyChannelCoverage({
        channelType: 0,
        channelPolicy: 'default',
        spacePolicy: 'default',
        reachedBeginning: false,
        messageCount: 50,
        channelIntervals: [intervalPartial],
        possibleGaps: [{ from: '2026-11-24T12:00:20.000Z', to: '2026-11-24T12:00:40.000Z', reason: 'between_intervals' }],
        remoteLastMessageId: sf20,
      }).status,
    ).toBe('gapped');
  });

  it('既存旧スキーマ DB に対して冪等に ALTER TABLE マイグレーションでき、readOnly モードでも安全に読めること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-cov-mig-'));
    try {
      const dbPath = join(dir, 'legacy.sqlite');
      // 新カラムが存在しない旧テーブルを作成
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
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
          source TEXT NOT NULL, capture_origin TEXT NOT NULL, author_id TEXT, author_name TEXT NOT NULL DEFAULT '',
          author_is_bot INTEGER NOT NULL DEFAULT 0, is_self INTEGER NOT NULL DEFAULT 0, mentions_self INTEGER NOT NULL DEFAULT 0,
          mentioned_user_ids_json TEXT NOT NULL DEFAULT '[]', content TEXT NOT NULL DEFAULT '', content_known INTEGER NOT NULL DEFAULT 1,
          reference_type TEXT, reply_to_message_id TEXT, reply_to_channel_id TEXT, reply_to_guild_id TEXT,
          reply_to_author_id TEXT, reply_to_author_name TEXT, reply_to_content_preview TEXT,
          forwards_json TEXT NOT NULL DEFAULT '[]', forwards_text TEXT NOT NULL DEFAULT '',
          attachments_json TEXT NOT NULL DEFAULT '[]', attachments_text TEXT NOT NULL DEFAULT '',
          embed_count INTEGER NOT NULL DEFAULT 0, embeds_json TEXT NOT NULL DEFAULT '[]', embeds_text TEXT NOT NULL DEFAULT '',
          timestamp TEXT, edited_timestamp TEXT, edit_count INTEGER NOT NULL DEFAULT 0,
          is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, captured_at TEXT NOT NULL, updated_at TEXT NOT NULL, jump_url TEXT,
          UNIQUE(platform, conversation_key, message_id)
        );
        CREATE TABLE coverage_intervals (
          id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_key TEXT NOT NULL, start_sort_key TEXT NOT NULL,
          end_sort_key TEXT NOT NULL, start_message_id TEXT, end_message_id TEXT,
          includes_beginning INTEGER NOT NULL DEFAULT 0, source_kind TEXT NOT NULL, observed_at TEXT NOT NULL
        );
        CREATE TABLE online_sessions (
          session_id TEXT PRIMARY KEY, platform TEXT NOT NULL, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
          ended_at TEXT, start_reason TEXT NOT NULL, end_reason TEXT, had_decode_gap INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO spaces(platform, space_id, name, updated_at) VALUES ('discord', '100000000000000001', '旧サーバー', '2026-11-01T00:00:00.000Z');
        INSERT INTO conversations(conversation_key, platform, source, scope, space_id, space_name, channel_id, channel_name, updated_at)
        VALUES ('discord:channel:200000000000000001', 'discord', 'browser-cdp', 'guild', '100000000000000001', '旧サーバー', '200000000000000001', 'legacy-ch', '2026-11-01T00:00:00.000Z');
      `);
      rawDb.close();

      // 1) readOnly モードは ALTER TABLE を走らせず安全に読めること（legacy ch は unstarted）
      const roStore = new SqliteHistoryStore({ dbPath, readOnly: true });
      try {
        const roSum = roStore.getCoverageSummary({ platform: 'discord' });
        expect(roSum.totals.unstartedCount).toBe(1);
        expect(roSum.spaces[0]?.crawlPolicy).toBe('default');
      } finally {
        roStore.close();
      }

      // 2) writable モードで開くと不足カラムが追加され、再オープンしても冪等であること
      const rw1 = new SqliteHistoryStore({ dbPath });
      rw1.setSpaceCrawlPolicy('discord', '100000000000000001', 'priority');
      rw1.close();

      const rw2 = new SqliteHistoryStore({ dbPath });
      try {
        const sum = rw2.getCoverageSummary({ platform: 'discord' });
        expect(sum.spaces[0]?.crawlPolicy).toBe('priority');
      } finally {
        rw2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('getCoverageSummary / getSpaceCoverage / crawlPolicy 更新・DM(@me)・閲覧不可除外・4000ch超集計性能を検証すること', () => {
    const store = new SqliteHistoryStore({ dbPath: ':memory:' });
    try {
      const guildId = '100000000000000055';
      const catId = '200000000000000010';
      const chComplete = '200000000000000011';
      const chPartial = '200000000000000012';
      const chInaccessible = '200000000000000013';
      const chEmpty = '200000000000000014';
      const chThread = '200000000000000015';
      const dmId = '200000000000000099';

      const sf1 = makeSf(10);
      const sf2 = makeSf(20);
      const sf3 = makeSf(30);

      store.ingestBatch({
        directory: {
          platform: 'discord',
          source: 'browser-cdp',
          spaces: [{ id: guildId, name: 'テストギルド' }],
          channels: [
            { id: catId, guildId, scope: 'guild', name: 'テキストチャンネル', parentId: null, channelType: 4, position: 0 },
            { id: chComplete, guildId, scope: 'guild', name: 'done-ch', parentId: catId, channelType: 0, position: 1, lastMessageId: sf2, inferredReadable: true },
            { id: chPartial, guildId, scope: 'guild', name: 'partial-ch', parentId: catId, channelType: 0, position: 2, lastMessageId: sf3, inferredReadable: true },
            { id: chInaccessible, guildId, scope: 'guild', name: 'admin-only', parentId: catId, channelType: 0, position: 3, lastMessageId: sf3, inferredReadable: false },
            { id: chEmpty, guildId, scope: 'guild', name: 'empty-ch', parentId: catId, channelType: 0, position: 4, lastMessageId: null, inferredReadable: true },
            { id: chThread, guildId, scope: 'guild', name: 'sub-thread', parentId: chComplete, channelType: 11, position: 5, isArchived: true, lastMessageId: sf2, inferredReadable: true },
            { id: dmId, guildId: null, scope: 'dm', name: 'Alice DM', parentId: null, channelType: 1, lastMessageId: sf1, inferredReadable: true },
          ],
        },
        events: [
          {
            ...makeMsg(sf1, 'first', 10),
            conversationKey: `discord:channel:${chComplete}`,
            guild: { id: guildId, name: 'テストギルド' },
            channel: { id: chComplete, name: 'done-ch', parentId: catId },
          },
          {
            ...makeMsg(sf2, 'second', 20),
            conversationKey: `discord:channel:${chComplete}`,
            guild: { id: guildId, name: 'テストギルド' },
            channel: { id: chComplete, name: 'done-ch', parentId: catId },
          },
          {
            ...makeMsg(sf3, 'latest-only', 30),
            conversationKey: `discord:channel:${chPartial}`,
            guild: { id: guildId, name: 'テストギルド' },
            channel: { id: chPartial, name: 'partial-ch', parentId: catId },
          },
        ],
        coverageObservations: [
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            conversationKey: `discord:channel:${chComplete}`,
            queryKind: 'latest',
            anchorMessageId: null,
            requestedLimit: 50,
            returnedCount: 2,
            oldestMessageId: sf1,
            newestMessageId: sf2,
            observedAt: '2026-11-24T12:00:22.000Z',
          },
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            conversationKey: `discord:channel:${chPartial}`,
            queryKind: 'latest',
            anchorMessageId: null,
            requestedLimit: 50,
            returnedCount: 50,
            oldestMessageId: sf3,
            newestMessageId: sf3,
            observedAt: '2026-11-24T12:00:32.000Z',
          },
        ],
      });

      // lastMessageId 省略ディレクトリ更新で既存 remote_last_message_id が上書きされないこと
      store.upsertDirectory({
        platform: 'discord',
        source: 'browser-cdp',
        channels: [{ id: chComplete, guildId, scope: 'guild', name: 'done-ch-renamed', parentId: catId }],
      });
      const covComplete = store.getChannelCoverage(`discord:channel:${chComplete}`);
      expect(covComplete.status).toBe('complete');
      expect(covComplete.remoteLastMessageId).toBe(sf2);
      expect(covComplete.oldestJumpUrl).toBe(`https://discord.com/channels/${guildId}/${chComplete}/${sf1}`);

      const sum = store.getCoverageSummary({
        platform: 'discord',
        allowedGuildIds: [guildId],
        mentionGuildMode: 'allowlist',
      });
      expect(sum.spaces.map((s) => s.spaceId)).toContain('@me');
      const guildSum = sum.spaces.find((s) => s.spaceId === guildId)!;
      expect(guildSum.mentionOptedIn).toBe(true);
      expect(guildSum.completeCount).toBe(1);
      expect(guildSum.emptyCount).toBe(1);
      expect(guildSum.partialCount).toBe(1);
      expect(guildSum.unstartedCount).toBe(1); // chThread
      expect(guildSum.inaccessibleCount).toBe(1); // chInaccessible は対象母数外！
      expect(guildSum.nonTextCount).toBe(1); // catId
      expect(guildSum.targetChannels).toBe(4);

      const spCov = store.getSpaceCoverage({ spaceId: guildId, platform: 'discord' });
      expect(spCov.categories).toHaveLength(1);
      expect(spCov.channels.find((c) => c.channelId === chThread)?.parentId).toBe(chComplete);
      expect(spCov.channels.find((c) => c.channelId === chInaccessible)?.inferredReadable).toBe(false);

      const dmCov = store.getSpaceCoverage({ spaceId: '@me', platform: 'discord' });
      expect(dmCov.isDmSpace).toBe(true);
      expect(dmCov.channels).toHaveLength(1);
      expect(dmCov.channels[0]?.channelJumpUrl).toBe(`https://discord.com/channels/@me/${dmId}`);

      // crawlPolicy 更新
      expect(store.setConversationCrawlPolicy(`discord:channel:${chPartial}`, 'excluded')).toBe(true);
      const afterExcl = store.getSpaceCoverage({ spaceId: guildId, platform: 'discord' });
      expect(afterExcl.summary.excludedCount).toBe(1);
      expect(afterExcl.summary.partialCount).toBe(0);

      // 4,200 チャンネルの一括集計が高速であること
      const bulkChannels = [];
      for (let i = 0; i < 4200; i += 1) {
        bulkChannels.push({
          id: String(300000000000000000n + BigInt(i)),
          guildId: String(900000000000000000n + BigInt(i % 20)),
          scope: 'guild' as const,
          name: `bulk-${i}`,
          parentId: null,
          channelType: 0,
          position: i,
          lastMessageId: sf1,
          inferredReadable: true,
        });
      }
      store.upsertDirectory({ platform: 'discord', source: 'browser-cdp', channels: bulkChannels });
      const t0 = performance.now();
      const bulkSummary = store.getCoverageSummary({ platform: 'discord' });
      const elapsedMs = performance.now() - t0;
      expect(bulkSummary.totals.targetChannels).toBeGreaterThan(4200);
      expect(elapsedMs).toBeLessThan(1500);
    } finally {
      store.close();
    }
  });
});
