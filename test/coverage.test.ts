import { describe, expect, it } from 'vitest';
import {
  buildDiscordJumpUrl,
  deriveIntervalFromObservation,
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
