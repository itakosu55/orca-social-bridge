import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  LocalHistoryStore,
  SCHEMA_VERSION,
  SqliteHistoryStore,
  timestampMsToSnowflake,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import {
  createSqliteDataProvider,
  createStoreDataProvider,
  McpHistoryServer,
  resolveBridgeTokenFromPaths,
  startStdioMcpServer,
} from '@orca-social-bridge/orca-sink';

function makeEvent(
  id: string,
  content: string,
  ts: string,
  conversationKey = 'discord:channel:dm-42',
  overrides: Partial<Omit<NormalizedMessageEvent, 'message'>> & {
    message?: Partial<NormalizedMessageEvent['message']>;
  } = {},
): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: 'discord',
    source: 'browser-cdp',
    eventType: overrides.eventType ?? 'message_create',
    deliveryMode: overrides.deliveryMode ?? 'realtime',
    conversationKey,
    scope: overrides.scope ?? 'dm',
    guild: overrides.guild !== undefined ? overrides.guild : null,
    channel: overrides.channel ?? { id: 'dm-42', name: null, parentId: null },
    message: {
      id,
      authorId: 'u-1',
      authorName: 'アリス',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content,
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: ts,
      capturedAt: ts,
      jumpUrl: `https://discord.com/channels/@me/dm-42/${id}`,
      ...overrides.message,
    },
  };
}

describe('orca-sink: 読み取り専用 MCP サーバー (JSON-RPC / stdio)', () => {
  it('initialize / tools/list (読み取り専用5ツール) / list_conversations / get_recent_messages / get_message_context が動作すること', async () => {
    const store = new LocalHistoryStore();
    store.upsert(makeEvent('m1', '最初のメッセージ', '2026-11-24T10:00:00.000Z'));
    store.upsert(makeEvent('m2', '2件目のメッセージ', '2026-11-24T10:01:00.000Z'));
    store.upsert(makeEvent('m3', '3件目のメッセージ', '2026-11-24T10:02:00.000Z'));

    const server = new McpHistoryServer(createStoreDataProvider(store));

    const initRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(initRes?.result).toMatchObject({
      protocolVersion: '2024-11-05',
      serverInfo: {
        name: 'orca-social-bridge-mcp',
        title: 'Orca Social Bridge',
        websiteUrl: 'https://github.com/itakosu55/orca-social-bridge',
        icons: [
          { mimeType: 'image/png', sizes: ['128x128'] },
          { mimeType: 'image/svg+xml', sizes: ['any'] },
        ],
      },
    });

    // tools/list: 読み取り専用 11 ツール公開（送信・削除系ツールが存在しないこと）
    const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      'list_conversations',
      'get_recent_messages',
      'get_message_context',
      'search_messages',
      'get_channel_coverage',
      'list_spaces',
      'list_active_conversations',
      'get_messages_in_range',
      'list_cle_courses',
      'list_cle_assignments',
      'sync_cle_now',
    ]);

    const convCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_conversations', arguments: { platform: 'discord', limit: 10 } },
    });
    const convText = (convCall?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const convData = JSON.parse(convText) as {
      count: number;
      conversations: Array<{ conversationKey: string }>;
      note: string;
    };
    expect(convData.count).toBe(1);
    expect(convData.conversations[0]?.conversationKey).toBe('discord:channel:dm-42');
    expect(convData.note).toContain('自動送信は禁止');

    const recentCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_recent_messages', arguments: { conversationKey: 'discord:channel:dm-42', limit: 2 } },
    });
    const recentData = JSON.parse(
      (recentCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { messages: NormalizedMessageEvent[] };
    expect(recentData.messages.map((m) => m.message.id)).toEqual(['m2', 'm3']);

    const ctxCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'get_message_context',
        arguments: { conversationKey: 'discord:channel:dm-42', messageId: 'm2', before: 1, after: 1 },
      },
    });
    const ctxData = JSON.parse(
      (ctxCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as {
      target: NormalizedMessageEvent | null;
      before: NormalizedMessageEvent[];
      after: NormalizedMessageEvent[];
    };
    expect(ctxData.target?.message.id).toBe('m2');
    expect(ctxData.before.map((m) => m.message.id)).toEqual(['m1']);
    expect(ctxData.after.map((m) => m.message.id)).toEqual(['m3']);
  });

  it('Phase 2: SqliteHistoryStore 直接読取プロバイダで search_messages・get_message_context(欠損→around補完/参照解決)・get_channel_coverage が動作すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-mcp-sqlite-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const writer = new SqliteHistoryStore({ dbPath });
    const reader = new SqliteHistoryStore({ dbPath, readOnly: true });

    try {
      const baseMs = Date.parse('2026-11-24T12:00:00.000Z');
      const sf1 = timestampMsToSnowflake(baseMs + 10_000);
      const sf2 = timestampMsToSnowflake(baseMs + 20_000);
      const sf3 = timestampMsToSnowflake(baseMs + 30_000);

      // 検索結果単発として sf2 を格納（前後未取得）
      writer.ingestBatch({
        events: [
          makeEvent(sf2, '重要案件の予算を確定しました', '2026-11-24T12:00:20.000Z', 'discord:channel:ch-biz', {
            scope: 'guild',
            guild: { id: 'g-biz', name: '経営サーバー' },
            channel: { id: 'ch-biz', name: '予算', parentId: null },
            deliveryMode: 'search',
            eventType: 'search_result',
            message: {
              captureOrigin: 'rest_search',
              jumpUrl: `https://discord.com/channels/g-biz/ch-biz/${sf2}`,
              referenceType: 'reply',
              replyTo: {
                messageId: sf1,
                channelId: 'ch-biz',
                guildId: 'g-biz',
                authorId: 'u-bob',
                authorName: 'ボブ',
                contentPreview: '予算どうなりましたか？',
                timestamp: '2026-11-24T12:00:10.000Z',
                jumpUrl: `https://discord.com/channels/g-biz/ch-biz/${sf1}`,
              },
            },
          }),
        ],
      });

      const server = new McpHistoryServer(createSqliteDataProvider(reader));

      // 1) search_messages (FTS5 + 既定 totalCount: null + includeTotalCount: true + bigram + hybrid)
      const searchCall = await server.handleMessage({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'search_messages', arguments: { query: '重要案件', guildName: '経営' } },
      });
      const searchData = JSON.parse(
        (searchCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as {
        note: string;
        queryMeta: { mode: string; totalCount: number | null; totalMatched: number | null; hasMore: boolean };
        results: Array<{ message: { id: string } }>;
        coverageNotice: { disclaimer: string };
      };
      expect(searchData.note).toContain('自動送信は禁止');
      expect(searchData.queryMeta.mode).toBe('fts5_trigram');
      expect(searchData.queryMeta.totalCount).toBeNull();
      expect(searchData.queryMeta.hasMore).toBe(false);
      expect(searchData.results.map((r) => r.message.id)).toEqual([sf2]);
      expect(searchData.coverageNotice.disclaimer).toContain('受動記録済み');

      const searchCountCall = await server.handleMessage({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: {
          name: 'search_messages',
          arguments: { query: '予算', sort: 'hybrid', includeTotalCount: true, isArchived: false },
        },
      });
      const searchCountData = JSON.parse(
        (searchCountCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as {
        queryMeta: { mode: string; totalCount: number | null };
        results: Array<{ message: { id: string } }>;
      };
      expect(searchCountData.queryMeta.mode).toBe('fts5_bigram');
      expect(searchCountData.queryMeta.totalCount).toBe(1);
      expect(searchCountData.results.map((r) => r.message.id)).toEqual([sf2]);

      // 2) get_message_context（検索単発なので前後ギャップあり＋suggestedJumpUrl 返却）
      const ctxBeforeCall = await server.handleMessage({
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: { name: 'get_message_context', arguments: { channelId: 'ch-biz', messageId: sf2, before: 1, after: 1 } },
      });
      const ctxBefore = JSON.parse(
        (ctxBeforeCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as {
        coverage: { hasBeforeGap: boolean; hasAfterGap: boolean; suggestedJumpUrl: string | null };
        resolvedReferences: { replyTarget: { foundInLocalDb: boolean; jumpUrl: string | null } };
      };
      expect(ctxBefore.coverage.hasBeforeGap).toBe(true);
      expect(ctxBefore.coverage.hasAfterGap).toBe(true);
      expect(ctxBefore.coverage.suggestedJumpUrl).toBe(`https://discord.com/channels/g-biz/ch-biz/${sf2}`);
      expect(ctxBefore.resolvedReferences.replyTarget.foundInLocalDb).toBe(false);

      // 3) around 取得を反映 → 再照会で欠損解消・リプライ元も DB 解決済みに変化
      writer.ingestBatch({
        events: [
          makeEvent(sf1, '予算どうなりましたか？', '2026-11-24T12:00:10.000Z', 'discord:channel:ch-biz', {
            scope: 'guild',
            guild: { id: 'g-biz', name: '経営サーバー' },
            channel: { id: 'ch-biz', name: '予算', parentId: null },
            deliveryMode: 'backfill',
            eventType: 'history_message',
            message: { jumpUrl: `https://discord.com/channels/g-biz/ch-biz/${sf1}` },
          }),
          makeEvent(sf3, '了解しました！', '2026-11-24T12:00:30.000Z', 'discord:channel:ch-biz', {
            scope: 'guild',
            guild: { id: 'g-biz', name: '経営サーバー' },
            channel: { id: 'ch-biz', name: '予算', parentId: null },
            deliveryMode: 'backfill',
            eventType: 'history_message',
            message: { jumpUrl: `https://discord.com/channels/g-biz/ch-biz/${sf3}` },
          }),
        ],
        coverageObservations: [
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            conversationKey: 'discord:channel:ch-biz',
            queryKind: 'around',
            anchorMessageId: sf2,
            requestedLimit: 50,
            returnedCount: 3,
            oldestMessageId: sf1,
            newestMessageId: sf3,
            observedAt: '2026-11-24T12:05:00.000Z',
          },
        ],
      });

      const ctxAfterCall = await server.handleMessage({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'get_message_context', arguments: { channelId: 'ch-biz', messageId: sf2, before: 1, after: 1 } },
      });
      const ctxAfter = JSON.parse(
        (ctxAfterCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as {
        before: NormalizedMessageEvent[];
        after: NormalizedMessageEvent[];
        coverage: { hasBeforeGap: boolean; hasAfterGap: boolean; suggestedJumpUrl: string | null };
        resolvedReferences: { replyTarget: { foundInLocalDb: boolean } };
      };
      expect(ctxAfter.before.map((m) => m.message.id)).toEqual([sf1]);
      expect(ctxAfter.after.map((m) => m.message.id)).toEqual([sf3]);
      expect(ctxAfter.coverage.hasBeforeGap).toBe(false);
      expect(ctxAfter.coverage.hasAfterGap).toBe(false);
      expect(ctxAfter.coverage.suggestedJumpUrl).toBeNull();
      expect(ctxAfter.resolvedReferences.replyTarget.foundInLocalDb).toBe(true);

      // 4) get_channel_coverage
      const covCall = await server.handleMessage({
        jsonrpc: '2.0',
        id: 23,
        method: 'tools/call',
        params: { name: 'get_channel_coverage', arguments: { channelId: 'ch-biz' } },
      });
      const covData = JSON.parse(
        (covCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { messageCount: number; coverageIntervals: unknown[]; channelJumpUrl: string };
      expect(covData.messageCount).toBe(3);
      expect(covData.coverageIntervals).toHaveLength(1);
      expect(covData.channelJumpUrl).toBe('https://discord.com/channels/g-biz/ch-biz');

      // 5) list_spaces（観測済みサーバー一覧取得）
      const spacesCall = await server.handleMessage({
        jsonrpc: '2.0',
        id: 24,
        method: 'tools/call',
        params: { name: 'list_spaces', arguments: { platform: 'discord' } },
      });
      const spacesData = JSON.parse(
        (spacesCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { count: number; spaces: Array<{ spaceId: string; name: string | null; messageCount: number }> };
      expect(spacesData.count).toBe(1);
      expect(spacesData.spaces[0]).toMatchObject({
        spaceId: 'g-biz',
        name: '経営サーバー',
        messageCount: 3,
      });
    } finally {
      reader.close(false);
      writer.close(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stdio ストリーム上で改行区切り JSON-RPC 2.0 応答を返せること', async () => {
    const store = new LocalHistoryStore();
    store.upsert(makeEvent('m1', 'stdioテスト', '2026-11-24T10:00:00.000Z'));
    const server = new McpHistoryServer(createStoreDataProvider(store));

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (chunk) => {
      lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    });

    const handle = startStdioMcpServer(server, input, output);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}\n`);

    await new Promise((r) => setTimeout(r, 50));
    handle.close();

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).id).toBe(10);
    expect(JSON.parse(lines[1]!).id).toBe(11);
  });

  it('resolveBridgeTokenFromPaths: Bot ホーム等別 CWD 起動時でも --db-file 配下の .env や bridge-token.local から BRIDGE_TOKEN を解決できること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-mcp-token-'));
    try {
      const botHome = join(dir, 'bot-home');
      const repoRoot = join(dir, 'repo');
      const dataDir = join(repoRoot, 'data');
      const dbPath = join(dataDir, 'bridge.sqlite');
      mkdirSync(botHome, { recursive: true });
      mkdirSync(dataDir, { recursive: true });

      // 1) data/bridge-token.local から解決
      writeFileSync(join(dataDir, 'bridge-token.local'), 'auto-local-token-123\n', 'utf8');
      expect(
        resolveBridgeTokenFromPaths({
          explicitToken: '',
          dbFilePath: dbPath,
          cwd: botHome,
        }),
      ).toBe('auto-local-token-123');

      // 2) repoRoot/.env の BRIDGE_TOKEN があればそちらを優先
      writeFileSync(join(repoRoot, '.env'), 'PORT=48731\nBRIDGE_TOKEN="env-repo-token-456"\n', 'utf8');
      expect(
        resolveBridgeTokenFromPaths({
          explicitToken: '',
          dbFilePath: dbPath,
          cwd: botHome,
        }),
      ).toBe('env-repo-token-456');

      // 3) explicitToken が最優先
      expect(
        resolveBridgeTokenFromPaths({
          explicitToken: 'explicit-env-token-789',
          dbFilePath: dbPath,
          cwd: botHome,
        }),
      ).toBe('explicit-env-token-789');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
