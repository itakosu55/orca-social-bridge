import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  buildDiscordJumpUrl,
  createSafeLogger,
  DEFAULT_FILTER_CONFIG,
  parseNormalizedMessageEvent,
  SCHEMA_VERSION,
  SqliteHistoryStore,
  timestampMsToSnowflake,
  validateDiscordAttachmentUrl,
  type NormalizedMessageEvent,
  type OrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  normalizeDiscordMessage,
  PassiveCdpSession,
  toNormalizedMessageEvent,
} from '@orca-social-bridge/adapter-discord-cdp';
import {
  AttachmentManager,
  createBridgeServer,
  loadBridgeConfig,
} from '@orca-social-bridge/bridge-daemon';
import {
  createHttpBridgeDataProvider,
  createSqliteDataProvider,
  McpHistoryServer,
} from '@orca-social-bridge/orca-sink';

const BASE_MS = Date.parse('2026-12-03T12:00:00.000Z');
const sf = (offsetSec: number) => timestampMsToSnowflake(BASE_MS + offsetSec * 1000);

describe('要件1: メンション表示名・ロール名・自己メンション解決（完全受動・原文非破壊）', () => {
  it('extractor が obj.mentions から PII を除いた安全な表示名のみ抽出し、SQLite が自動アップサートして各出力に resolvedContent / resolvedMentions を付与すること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-mention-test-'));
    const dbPath = join(dir, 'bridge.sqlite');

    try {
      const store = new SqliteHistoryStore({ dbPath });

      // 1) READY 相当の directory.selfUserId + ロールカタログを同期
      store.ingestBatch({
        directory: {
          platform: 'discord',
          source: 'browser-cdp',
          selfUserId: '100000000000000001',
          spaces: [{ id: '200000000000000001', name: 'GDGoC Osaka' }],
          channels: [
            {
              id: '300000000000000001',
              guildId: '200000000000000001',
              scope: 'guild',
              name: 'general',
              parentId: null,
            },
          ],
          roles: [
            { id: '400000000000000001', guildId: '200000000000000001', name: '運営コア' },
          ],
        },
      });

      // 2) 自分自身の過去メッセージ（authorId -> オーナー表示名を user_directory へ登録）
      const selfMsg = normalizeDiscordMessage(
        {
          id: sf(1),
          channel_id: '300000000000000001',
          guild_id: '200000000000000001',
          author: { id: '100000000000000001', username: 'itako', global_name: 'いたこ' },
          content: '過去の発言です <@100000000000000002> さんよろしくお願いします',
          mentions: [
            {
              id: '100000000000000002',
              username: 'bob',
              global_name: 'ボブ',
              email: 'bob@secret.example',
              phone: '+819000001111',
              nick: 'SECRET_NICK',
              avatar: 'SECRET_AVATAR',
            },
          ],
          timestamp: '2026-12-03T12:00:01.000Z',
        },
        { source: 'WS', eventType: 'MESSAGE_CREATE', selfUserId: '100000000000000001' },
      )!;
      expect(selfMsg.mentionedUsers).toEqual([{ id: '100000000000000002', displayName: 'ボブ (@bob)' }]);
      expect(JSON.stringify(selfMsg)).not.toContain('bob@secret.example');
      expect(JSON.stringify(selfMsg)).not.toContain('SECRET_NICK');
      expect(JSON.stringify(selfMsg)).not.toContain('SECRET_AVATAR');

      const selfEvent = toNormalizedMessageEvent(selfMsg);
      const parsedSelf = parseNormalizedMessageEvent(selfEvent);
      expect(parsedSelf.ok).toBe(true);
      if (!parsedSelf.ok) return;
      store.upsert(parsedSelf.value);

      // 3) 第三者からのメンション付きメッセージ（自己・既知ユーザー・ロール・未解決ID混在）
      const incoming = normalizeDiscordMessage(
        {
          id: sf(10),
          channel_id: '300000000000000001',
          guild_id: '200000000000000001',
          author: { id: '100000000000000003', username: 'alice', global_name: 'アリス' },
          content:
            '<@!100000000000000001> <@100000000000000002> <@&400000000000000001> <@999999999999999999> <@&888888888888888888> 確認お願いします',
          mentions: [
            { id: '100000000000000001', username: 'itako', global_name: 'いたこ' },
            { id: '100000000000000002', username: 'bob', global_name: 'ボブ' },
          ],
          mention_roles: ['400000000000000001', '888888888888888888'],
          timestamp: '2026-12-03T12:00:10.000Z',
        },
        { source: 'WS', eventType: 'MESSAGE_CREATE', selfUserId: '100000000000000001' },
      )!;
      const parsedIncoming = parseNormalizedMessageEvent(toNormalizedMessageEvent(incoming));
      expect(parsedIncoming.ok).toBe(true);
      if (!parsedIncoming.ok) return;
      store.upsert(parsedIncoming.value);

      // 4) 部分 MESSAGE_UPDATE（content 欠落）でも原文 content が破壊されないこと
      store.upsert({
        ...parsedIncoming.value,
        eventType: 'message_update',
        message: {
          ...parsedIncoming.value.message,
          content: '',
          partialUpdate: true,
          presentFields: { content: false, author: false, attachments: false, embeds: true, forwards: false },
          embeds: [{ title: 'リンク展開', description: '説明', url: 'https://example.com' }],
        },
      });

      // 5) 原文 content が保持され、FTS5 検索が元通り動作すること
      const searchRes = store.searchMessages({ query: '確認お願いします' });
      expect(searchRes.results).toHaveLength(1);
      const hitMsg = searchRes.results[0]!.message;
      expect(hitMsg.content).toBe(
        '<@!100000000000000001> <@100000000000000002> <@&400000000000000001> <@999999999999999999> <@&888888888888888888> 確認お願いします',
      );
      expect(hitMsg.resolvedContent).toBe(
        '@いたこ (@itako) (自分) @ボブ (@bob) @運営コア <@999999999999999999> <@&888888888888888888> 確認お願いします',
      );
      expect(hitMsg.resolvedMentions).toEqual({
        users: [
          { id: '100000000000000001', displayName: 'いたこ (@itako)', isSelf: true },
          { id: '100000000000000002', displayName: 'ボブ (@bob)', isSelf: false },
          { id: '999999999999999999', displayName: null, isSelf: false },
        ],
        roles: [
          { id: '400000000000000001', name: '運営コア' },
          { id: '888888888888888888', name: null },
        ],
      });

      // 6) get_recent_messages / get_message_context / recentContext でも同様に解決されること
      const recent = store.getRecentMessages('discord:channel:300000000000000001', 10);
      expect(recent[1]!.message.resolvedContent).toContain('@いたこ (@itako) (自分)');
      expect(recent[1]!.message.resolvedContent).toContain('@運営コア');

      const ctx = store.getMessageContext('discord:channel:300000000000000001', sf(10), { before: 1, after: 0 });
      expect(ctx.target?.message.resolvedContent).toContain('@ボブ (@bob)');
      expect(ctx.before[0]?.message.resolvedContent).toBe('過去の発言です @ボブ (@bob) さんよろしくお願いします');

      const recentCtx = store.buildRecentContext('discord:channel:300000000000000001', new Set([sf(10)]));
      expect(recentCtx[0]?.content).toBe('過去の発言です <@100000000000000002> さんよろしくお願いします');
      expect(recentCtx[0]?.resolvedContent).toBe('過去の発言です @ボブ (@bob) さんよろしくお願いします');

      store.close(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('user_directory テーブルを持たない既存 DB からの透過的マイグレーションおよび readOnly 互換フォールバックが動作すること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-legacy-migrate-'));
    const dbPath = join(dir, 'legacy.sqlite');

    try {
      // 旧スキーマ風の DB（user_directory なし・messages のみ）を作成
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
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
        CREATE TABLE coverage_intervals (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_key TEXT NOT NULL, start_sort_key TEXT NOT NULL, end_sort_key TEXT NOT NULL, start_message_id TEXT, end_message_id TEXT, includes_beginning INTEGER NOT NULL DEFAULT 0, source_kind TEXT NOT NULL, observed_at TEXT NOT NULL);
        CREATE TABLE online_sessions (session_id TEXT PRIMARY KEY, platform TEXT NOT NULL, started_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, ended_at TEXT, start_reason TEXT NOT NULL, end_reason TEXT, had_decode_gap INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE space_roles (platform TEXT NOT NULL, space_id TEXT NOT NULL, role_id TEXT NOT NULL, name TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (platform, space_id, role_id));
        INSERT INTO conversations VALUES ('discord:channel:ch-leg', 'discord', 'browser-cdp', 'dm', NULL, NULL, 'ch-leg', NULL, NULL, 'snowflake', 0, 'm1', 'm2', '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z');
        INSERT INTO messages(platform, conversation_key, message_id, sort_key, source, capture_origin, author_id, author_name, is_self, mentioned_user_ids_json, content, timestamp, captured_at, updated_at)
        VALUES
          ('discord', 'discord:channel:ch-leg', '${sf(1)}', 'sf:00${sf(1)}', 'browser-cdp', 'ws_create', '777777777777777777', 'オーナー', 1, '[]', 'hello', '2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.000Z', '2026-12-03T10:00:00.000Z'),
          ('discord', 'discord:channel:ch-leg', '${sf(2)}', 'sf:00${sf(2)}', 'browser-cdp', 'ws_create', '888888888888888888', 'ケンジ', 0, '["777777777777777777"]', '<@777777777777777777> こんにちは', '2026-12-03T10:01:00.000Z', '2026-12-03T10:01:00.000Z', '2026-12-03T10:01:00.000Z');
      `);
      rawDb.close();

      // 1) readOnly でも messages フォールバックで解決できること
      const roStore = new SqliteHistoryStore({ dbPath, readOnly: true });
      const roRecent = roStore.getRecentMessages('discord:channel:ch-leg', 10);
      expect(roRecent[1]?.message.resolvedContent).toBe('@オーナー (自分) こんにちは');
      roStore.close(false);

      // 2) 書込オープン時に user_directory が自動作成・バックフィルされること
      const rwStore = new SqliteHistoryStore({ dbPath });
      const resolved = rwStore.resolveUserDirectory('discord', ['777777777777777777', '888888888888888888']);
      expect(resolved.get('777777777777777777')).toEqual({ displayName: 'オーナー', isSelf: true });
      expect(resolved.get('888888888888888888')).toEqual({ displayName: 'ケンジ', isSelf: false });
      rwStore.close(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('要件2: DM・オプトインサーバー添付ファイル自動ローカル保存＆非永続セキュリティ', () => {
  it('URL ホワイトリスト・SSRF/リダイレクト遮断・サイズ上限打切り・パーミッション・TTL/総容量クリーンアップを検証すること', async () => {
    // 1) URL バリデータ検証
    expect(validateDiscordAttachmentUrl('https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&hm=2')).toBe(
      'https://cdn.discordapp.com/attachments/1/2/a.png?ex=1&hm=2',
    );
    expect(validateDiscordAttachmentUrl('https://media.discordapp.net/attachments/1/2/a.png')).toBe(
      'https://media.discordapp.net/attachments/1/2/a.png',
    );
    expect(validateDiscordAttachmentUrl('http://cdn.discordapp.com/attachments/1/2/a.png')).toBeNull();
    expect(validateDiscordAttachmentUrl('https://evil.example.com/a.png')).toBeNull();
    expect(validateDiscordAttachmentUrl('https://user:pass@cdn.discordapp.com/a.png')).toBeNull();
    expect(validateDiscordAttachmentUrl('https://cdn.discordapp.com:8443/a.png')).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'osb-attach-mgr-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const attDir = join(dir, 'attachments');
    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));

    try {
      let currentMs = Date.parse('2026-12-03T12:00:00.000Z');
      const store = new SqliteHistoryStore({ dbPath, logger });

      const SECRET_TOKEN_EX = 'SECRET_EX_QUERY_999';
      const SECRET_TOKEN_HM = 'SECRET_HM_QUERY_888';

      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        expect(headers.has('authorization')).toBe(false);
        expect(headers.has('cookie')).toBe(false);

        if (url.includes('evil-redirect.png')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/internal-secret' },
          });
        }
        if (url.includes('stream-too-large.bin')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(60));
              controller.enqueue(new Uint8Array(60));
              controller.close();
            },
          });
          return new Response(stream, { status: 200 });
        }
        if (url.includes('good1.txt')) {
          return new Response(Buffer.from('hello-attachment-1'), { status: 200 });
        }
        if (url.includes('good2.txt')) {
          return new Response(Buffer.from('hello-attachment-2-longer-payload'), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

      const mgr = new AttachmentManager({
        store,
        filter: { ...DEFAULT_FILTER_CONFIG, allowedGuildIds: ['g-optin'] },
        enabled: true,
        attachmentsDir: attDir,
        maxBytes: 100,
        retentionDays: 90,
        maxTotalBytes: 40, // good1 (18B) + good2 (33B) = 51B > 40B -> good1 が pruned になる想定
        fetch: mockFetch,
        now: () => currentMs,
        logger,
        cleanupIntervalMs: 0,
      });

      const makeAttachmentMsg = (opts: {
        msgId: string;
        channelId: string;
        scope: 'dm' | 'guild';
        guildId: string | null;
        attId: string;
        filename: string;
        size: number | null;
        url: string;
      }): NormalizedMessageEvent => ({
        schemaVersion: SCHEMA_VERSION,
        platform: 'discord',
        source: 'browser-cdp',
        eventType: 'message_create',
        deliveryMode: 'realtime',
        conversationKey: `discord:channel:${opts.channelId}`,
        scope: opts.scope,
        guild: opts.guildId ? { id: opts.guildId, name: 'Guild' } : null,
        channel: { id: opts.channelId, name: 'ch', parentId: null },
        message: {
          id: opts.msgId,
          authorId: 'u-1',
          authorName: '送信者',
          authorIsBot: false,
          isSelf: false,
          mentionsSelf: opts.scope === 'guild',
          mentionedUserIds: [],
          repliedToUserId: null,
          content: '添付ファイルテスト',
          forwards: [],
          attachments: [
            {
              id: opts.attId,
              filename: opts.filename,
              contentType: 'text/plain',
              size: opts.size,
              width: null,
              height: null,
              description: null,
              transientDownloadUrl: opts.url,
            },
          ],
          embedCount: 0,
          timestamp: new Date(currentMs).toISOString(),
          capturedAt: new Date(currentMs).toISOString(),
          jumpUrl: buildDiscordJumpUrl({ guildId: opts.guildId, scope: opts.scope, channelId: opts.channelId, messageId: opts.msgId }),
        },
      });

      const evGood1 = makeAttachmentMsg({
        msgId: sf(1),
        channelId: 'dm-1',
        scope: 'dm',
        guildId: null,
        attId: 'att-1',
        filename: '../../etc/good1.txt',
        size: 18,
        url: `https://cdn.discordapp.com/1/2/good1.txt?ex=${SECRET_TOKEN_EX}&hm=${SECRET_TOKEN_HM}`,
      });
      const evSkippedScope = makeAttachmentMsg({
        msgId: sf(2),
        channelId: 'ch-other-guild',
        scope: 'guild',
        guildId: 'g-not-opted-in',
        attId: 'att-skip-scope',
        filename: 'secret.pdf',
        size: 10,
        url: `https://cdn.discordapp.com/1/2/secret.pdf?ex=${SECRET_TOKEN_EX}`,
      });
      const evTooLargeDeclared = makeAttachmentMsg({
        msgId: sf(3),
        channelId: 'dm-1',
        scope: 'dm',
        guildId: null,
        attId: 'att-big-declared',
        filename: 'big.bin',
        size: 500,
        url: `https://cdn.discordapp.com/1/2/big.bin?ex=${SECRET_TOKEN_EX}`,
      });
      const evTooLargeStream = makeAttachmentMsg({
        msgId: sf(4),
        channelId: 'dm-1',
        scope: 'dm',
        guildId: null,
        attId: 'att-big-stream',
        filename: 'stream-too-large.bin',
        size: 50,
        url: `https://cdn.discordapp.com/1/2/stream-too-large.bin?ex=${SECRET_TOKEN_EX}`,
      });
      const evSsrfRedirect = makeAttachmentMsg({
        msgId: sf(5),
        channelId: 'ch-optin',
        scope: 'guild',
        guildId: 'g-optin',
        attId: 'att-ssrf',
        filename: 'evil-redirect.png',
        size: 20,
        url: `https://cdn.discordapp.com/1/2/evil-redirect.png?ex=${SECRET_TOKEN_EX}`,
      });

      store.ingestBatch({ events: [evGood1, evSkippedScope, evTooLargeDeclared, evTooLargeStream, evSsrfRedirect] });
      mgr.enqueueFromEvents([evGood1, evSkippedScope, evTooLargeDeclared, evTooLargeStream, evSsrfRedirect]);
      await mgr.whenIdle();

      // good1 が安全サニタイズ済みパス＋0o700/0o600 権限で保存されたこと
      const rec1 = store.getAttachmentRecord('discord', 'discord:channel:dm-1', sf(1), 'att-1');
      expect(rec1?.downloadStatus).toBe('downloaded');
      expect(rec1?.localPath).toBeTruthy();
      expect(rec1?.localPath?.startsWith(attDir)).toBe(true);
      expect(rec1?.localPath).not.toContain('..');
      expect(readFileSync(rec1!.localPath!, 'utf8')).toBe('hello-attachment-1');
      expect(rec1?.sha256).toBe(createHash('sha256').update('hello-attachment-1').digest('hex'));
      expect(statSync(attDir).mode & 0o777).toBe(0o700);
      expect(statSync(rec1!.localPath!).mode & 0o777).toBe(0o600);

      // オプトイン外・サイズ上限・SSRF リダイレクト遮断の各ステータス検証
      expect(store.getAttachmentRecord('discord', 'discord:channel:ch-other-guild', sf(2), 'att-skip-scope')?.downloadStatus).toBe(
        'skipped_scope',
      );
      expect(store.getAttachmentRecord('discord', 'discord:channel:dm-1', sf(3), 'att-big-declared')?.downloadStatus).toBe(
        'skipped_too_large',
      );
      expect(store.getAttachmentRecord('discord', 'discord:channel:dm-1', sf(4), 'att-big-stream')?.downloadStatus).toBe(
        'skipped_too_large',
      );
      expect(store.getAttachmentRecord('discord', 'discord:channel:ch-optin', sf(5), 'att-ssrf')?.downloadStatus).toBe(
        'failed',
      );

      // 総容量上限 (40B) を超える good2 (33B) を追加保存 → 古い good1 (18B) が自動削除され status='pruned', localPath=null になること
      currentMs += 10_000;
      const evGood2 = makeAttachmentMsg({
        msgId: sf(6),
        channelId: 'ch-optin',
        scope: 'guild',
        guildId: 'g-optin',
        attId: 'att-2',
        filename: 'good2.txt',
        size: 33,
        url: `https://media.discordapp.net/1/2/good2.txt?hm=${SECRET_TOKEN_HM}`,
      });
      store.ingestBatch({ events: [evGood2] });
      mgr.enqueueFromEvents([evGood2]);
      await mgr.whenIdle();

      const rec1AfterPrune = store.getAttachmentRecord('discord', 'discord:channel:dm-1', sf(1), 'att-1');
      expect(rec1AfterPrune?.downloadStatus).toBe('pruned');
      expect(rec1AfterPrune?.localPath).toBeNull();
      expect(existsSync(rec1!.localPath!)).toBe(false);

      const rec2 = store.getAttachmentRecord('discord', 'discord:channel:ch-optin', sf(6), 'att-2');
      expect(rec2?.downloadStatus).toBe('downloaded');
      expect(existsSync(rec2!.localPath!)).toBe(true);

      // TTL (90日) 超過クリーンアップで good2 も pruned になること
      currentMs += 91 * 24 * 60 * 60 * 1000;
      await mgr.cleanup(currentMs);
      const rec2AfterTtl = store.getAttachmentRecord('discord', 'discord:channel:ch-optin', sf(6), 'att-2');
      expect(rec2AfterTtl?.downloadStatus).toBe('pruned');
      expect(rec2AfterTtl?.localPath).toBeNull();
      expect(existsSync(rec2!.localPath!)).toBe(false);

      // 過去履歴の添付ファイル（retentionDays=90日超前）はダウンロードせず skipped_expired としてメタのみ保存すること
      const oldTs = new Date(currentMs - 95 * 24 * 60 * 60 * 1000).toISOString();
      const evOldHistory: NormalizedMessageEvent = {
        ...makeAttachmentMsg({
          msgId: sf(7),
          channelId: 'dm-1',
          scope: 'dm',
          guildId: null,
          attId: 'att-old',
          filename: 'good1.txt',
          size: 18,
          url: `https://cdn.discordapp.com/1/2/good1.txt?ex=${SECRET_TOKEN_EX}`,
        }),
        deliveryMode: 'backfill',
        eventType: 'history_message',
      };
      evOldHistory.message.timestamp = oldTs;
      store.ingestBatch({ events: [evOldHistory] });
      mgr.enqueueFromEvents([evOldHistory]);
      await mgr.whenIdle();
      const recOld = store.getAttachmentRecord('discord', 'discord:channel:dm-1', sf(7), 'att-old');
      expect(recOld?.downloadStatus).toBe('skipped_expired');
      expect(recOld?.localPath).toBeNull();
      expect(mgr.getStats().skippedExpired).toBeGreaterThanOrEqual(1);

      // retentionDays === 0 のときは過去履歴でも制限せずダウンロードすること
      mgr.updateConfig({ filter: { ...DEFAULT_FILTER_CONFIG, allowedGuildIds: ['g-optin'] }, retentionDays: 0 });
      const evOldAllowed: NormalizedMessageEvent = {
        ...makeAttachmentMsg({
          msgId: sf(8),
          channelId: 'dm-1',
          scope: 'dm',
          guildId: null,
          attId: 'att-old-ok',
          filename: 'good1.txt',
          size: 18,
          url: `https://cdn.discordapp.com/1/2/good1.txt?ex=${SECRET_TOKEN_EX}`,
        }),
        deliveryMode: 'backfill',
        eventType: 'history_message',
      };
      evOldAllowed.message.timestamp = oldTs;
      store.ingestBatch({ events: [evOldAllowed] });
      mgr.enqueueFromEvents([evOldAllowed]);
      await mgr.whenIdle();
      const recOldAllowed = store.getAttachmentRecord('discord', 'discord:channel:dm-1', sf(8), 'att-old-ok');
      expect(recOldAllowed?.downloadStatus).toBe('downloaded');
      expect(existsSync(recOldAllowed!.localPath!)).toBe(true);

      // ログおよび SQLite に署名付き URL / クエリトークンが一切含まれないこと
      store.close(true);
      const dbRaw = readFileSync(dbPath).toString('latin1');
      const allLogs = logs.join('\n');
      expect(dbRaw + allLogs).not.toContain(SECRET_TOKEN_EX);
      expect(dbRaw + allLogs).not.toContain(SECRET_TOKEN_HM);
      expect(dbRaw + allLogs).not.toContain('transientDownloadUrl');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('拡張→bridge-daemon→PendingTracker→Webhook→MCP の全経路で transientDownloadUrl が非永続・非出力であり、localPath / downloadStatus が連携されること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-e2e-attach-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const pendingPath = join(dir, 'pending.json');
    const attDir = join(dir, 'attachments');
    const delivered: OrcaWebhookPayload[] = [];
    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));

    try {
      const SECRET_EX = 'TOK_EX_LEAK_GUARD';
      const SECRET_IS = 'TOK_IS_LEAK_GUARD';
      const SECRET_HM = 'TOK_HM_LEAK_GUARD';

      const batches: unknown[] = [];
      const session = new PassiveCdpSession({
        getResponseBody: async () => ({}),
        onIngestBatch: (b) => batches.push(b),
        now: () => '2026-12-03T12:00:00.000Z',
      });
      session.setStatus('attached', {
        tab: { id: 1, title: 'Discord', url: 'https://discord.com/channels/@me/500000000000000001' },
      });

      await session.handleCdpEvent(1, 'Network.webSocketCreated', {
        requestId: 'ws-1',
        url: 'wss://gateway.discord.gg/?encoding=json&v=9',
      });

      await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
        requestId: 'ws-1',
        response: {
          opcode: 1,
          payloadData: JSON.stringify({
            op: 0,
            t: 'READY',
            s: 1,
            d: {
              user: { id: '100000000000000001', username: 'owner' },
              guilds: [],
              private_channels: [{ id: '500000000000000001', type: 1 }],
            },
          }),
        },
      });

      await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
        requestId: 'ws-1',
        response: {
          opcode: 1,
          payloadData: JSON.stringify({
            op: 0,
            t: 'MESSAGE_CREATE',
            s: 2,
            d: {
              id: sf(20),
              channel_id: '500000000000000001',
              author: { id: '100000000000000002', username: 'alice', global_name: 'アリス' },
              content: '<@100000000000000001> 資料を送りました！',
              mentions: [{ id: '100000000000000001', username: 'owner', global_name: 'オーナー' }],
              attachments: [
                {
                  id: 'att-dm-1',
                  filename: 'proposal.pdf',
                  content_type: 'application/pdf',
                  size: 16,
                  url: `https://cdn.discordapp.com/attachments/500/att/proposal.pdf?ex=${SECRET_EX}&is=${SECRET_IS}&hm=${SECRET_HM}`,
                },
              ],
              timestamp: '2026-12-03T12:00:20.000Z',
            },
          }),
        },
      });

      // 拡張スナップショットに transientDownloadUrl / トークンが一切残っていないこと
      const snapStr = JSON.stringify(session.getSnapshot());
      expect(snapStr).not.toContain('transientDownloadUrl');
      expect(snapStr).not.toContain(SECRET_EX);
      expect(snapStr).not.toContain(SECRET_IS);
      expect(snapStr).not.toContain(SECRET_HM);

      const config = loadBridgeConfig(
        {
          PORT: '0',
          BRIDGE_TOKEN: 'test-token-enrich',
          DB_FILE: dbPath,
          PENDING_FILE: pendingPath,
          ATTACHMENTS_DIR: attDir,
          UNREPLIED_DELAY_MS: '50',
          DRY_RUN: '1',
        },
        { cwd: dir, envFile: '__nonexistent__.env' },
      );

      const bridge = createBridgeServer({
        config,
        logger,
        attachmentFetch: async () => new Response(Buffer.from('%PDF-1.4-content'), { status: 200 }),
        deliver: async (payload) => {
          delivered.push(payload);
          return 'dry-run';
        },
      });
      await bridge.start();

      try {
        for (const batch of batches) {
          bridge.ingestRawBody(batch);
        }
        await bridge.attachmentManager.whenIdle();

        // pending.json 確認（まだ 50ms 発火前でも transientDownloadUrl が保存されていないこと）
        const pendingBeforeStr = existsSync(pendingPath) ? readFileSync(pendingPath, 'utf8') : '';
        expect(pendingBeforeStr).not.toContain('transientDownloadUrl');
        expect(pendingBeforeStr).not.toContain(SECRET_EX);

        // Webhook 発火待機
        await new Promise((r) => setTimeout(r, 120));
        await bridge.tracker.whenIdle();

        expect(delivered).toHaveLength(1);
        const hookMsg = delivered[0]!.messages[0]!;
        expect(hookMsg.resolvedContent).toBe('@オーナー (@owner) (自分) 資料を送りました！');
        expect(hookMsg.attachments[0]?.downloadStatus).toBe('downloaded');
        expect(hookMsg.attachments[0]?.localPath).toBeTruthy();
        expect(existsSync(hookMsg.attachments[0]!.localPath!)).toBe(true);
        expect((hookMsg.attachments[0] as unknown as Record<string, unknown>).transientDownloadUrl).toBeUndefined();

        // MCP 応答でも localPath / downloadStatus / resolvedContent が返り、署名 URL は一切出ないこと
        const roStore = new SqliteHistoryStore({ dbPath, readOnly: true });
        const mcp = new McpHistoryServer(createSqliteDataProvider(roStore));
        const recentRes = await mcp.handleMessage({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'get_recent_messages',
            arguments: { conversationKey: 'discord:channel:500000000000000001', limit: 10 },
          },
        });
        const recentText = (recentRes?.result as { content: Array<{ text: string }> }).content[0]!.text;
        const recentJson = JSON.parse(recentText) as { messages: NormalizedMessageEvent[] };
        expect(recentJson.messages[0]?.message.resolvedContent).toBe('@オーナー (@owner) (自分) 資料を送りました！');
        expect(recentJson.messages[0]?.message.attachments[0]?.downloadStatus).toBe('downloaded');
        expect(recentJson.messages[0]?.message.attachments[0]?.localPath).toBe(hookMsg.attachments[0]!.localPath);
        roStore.close(false);

        const combinedOutput = JSON.stringify({ delivered, recentText, logs });
        expect(combinedOutput).not.toContain('transientDownloadUrl');
        expect(combinedOutput).not.toContain(SECRET_EX);
        expect(combinedOutput).not.toContain(SECRET_IS);
        expect(combinedOutput).not.toContain(SECRET_HM);
      } finally {
        await bridge.stop();
      }

      const dbBytes = readFileSync(dbPath).toString('latin1');
      const walBytes = existsSync(`${dbPath}-wal`) ? readFileSync(`${dbPath}-wal`).toString('latin1') : '';
      expect(dbBytes + walBytes).not.toContain('transientDownloadUrl');
      expect(dbBytes + walBytes).not.toContain(SECRET_EX);
      expect(dbBytes + walBytes).not.toContain(SECRET_IS);
      expect(dbBytes + walBytes).not.toContain(SECRET_HM);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('要件3: 日次バッチ振り返り用 MCP ツール (list_active_conversations / get_messages_in_range)', () => {
  it('SQLite 直接読取および HTTP ブリッジプロバイダ経由で期間絞り込み・時系列順・ページネーション・メンション/添付解決が動作すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-daily-batch-'));
    const dbPath = join(dir, 'bridge.sqlite');

    try {
      const config = loadBridgeConfig(
        {
          PORT: '0',
          BRIDGE_TOKEN: 'batch-secret-token',
          DB_FILE: dbPath,
          PENDING_FILE: '',
          DRY_RUN: '1',
          ATTACHMENTS_DIR: join(dir, 'attachments'),
        },
        { cwd: dir, envFile: '__nonexistent__.env' },
      );

      const bridge = createBridgeServer({
        config,
        attachmentFetch: async () => new Response(Buffer.from('img-bytes'), { status: 200 }),
      });
      const info = await bridge.start();

      try {
        bridge.ingestRawBody({
          directory: {
            platform: 'discord',
            source: 'browser-cdp',
            selfUserId: '100000000000000001',
            spaces: [{ id: '200000000000000001', name: 'GDGoC Osaka' }],
            channels: [
              { id: '300000000000000001', guildId: '200000000000000001', scope: 'guild', name: 'event', parentId: null },
              { id: '500000000000000002', guildId: null, scope: 'dm', name: null, parentId: null },
              { id: '500000000000000003', guildId: null, scope: 'dm', name: null, parentId: null },
            ],
            roles: [{ id: '400000000000000002', guildId: '200000000000000001', name: 'LT登壇者' }],
          },
          events: [
            // 範囲外（2日前）
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'history_message',
              deliveryMode: 'backfill',
              conversationKey: 'discord:channel:300000000000000001',
              scope: 'guild',
              guild: { id: '200000000000000001', name: 'GDGoC Osaka' },
              channel: { id: '300000000000000001', name: 'event', parentId: null },
              message: {
                id: timestampMsToSnowflake(Date.parse('2026-12-01T10:00:00.000Z')),
                authorId: '100000000000000002',
                authorName: 'ボブ',
                authorIsBot: false,
                isSelf: false,
                mentionsSelf: false,
                mentionedUserIds: [],
                repliedToUserId: null,
                content: '一昨日のメッセージ',
                forwards: [],
                attachments: [],
                embedCount: 0,
                timestamp: '2026-12-01T10:00:00.000Z',
                capturedAt: '2026-12-01T10:00:00.000Z',
                jumpUrl: null,
              },
            },
            // 範囲内 Guild #event: 3件（うち自分1件・他人2件、1件削除予定）
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'message_create',
              deliveryMode: 'realtime',
              conversationKey: 'discord:channel:300000000000000001',
              scope: 'guild',
              guild: { id: '200000000000000001', name: 'GDGoC Osaka' },
              channel: { id: '300000000000000001', name: 'event', parentId: null },
              message: {
                id: timestampMsToSnowflake(Date.parse('2026-12-03T10:00:00.000Z')),
                authorId: '100000000000000002',
                authorName: 'ボブ',
                authorIsBot: false,
                isSelf: false,
                mentionsSelf: true,
                mentionedUserIds: ['100000000000000001'],
                mentionedUsers: [{ id: '100000000000000001', displayName: 'いたこ' }],
                mentionedRoleIds: ['400000000000000002'],
                repliedToUserId: null,
                content: '<@100000000000000001> <@&400000000000000002> スライド締切は明日です',
                forwards: [],
                attachments: [],
                embedCount: 0,
                timestamp: '2026-12-03T10:00:00.000Z',
                capturedAt: '2026-12-03T10:00:00.000Z',
                jumpUrl: null,
              },
            },
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'message_create',
              deliveryMode: 'realtime',
              conversationKey: 'discord:channel:300000000000000001',
              scope: 'guild',
              guild: { id: '200000000000000001', name: 'GDGoC Osaka' },
              channel: { id: '300000000000000001', name: 'event', parentId: null },
              message: {
                id: timestampMsToSnowflake(Date.parse('2026-12-03T11:00:00.000Z')),
                authorId: '100000000000000001',
                authorName: 'いたこ',
                authorIsBot: false,
                isSelf: true,
                mentionsSelf: false,
                mentionedUserIds: [],
                repliedToUserId: null,
                content: '承知しました！今夜提出します',
                forwards: [],
                attachments: [],
                embedCount: 0,
                timestamp: '2026-12-03T11:00:00.000Z',
                capturedAt: '2026-12-03T11:00:00.000Z',
                jumpUrl: null,
              },
            },
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'message_create',
              deliveryMode: 'realtime',
              conversationKey: 'discord:channel:300000000000000001',
              scope: 'guild',
              guild: { id: '200000000000000001', name: 'GDGoC Osaka' },
              channel: { id: '300000000000000001', name: 'event', parentId: null },
              message: {
                id: timestampMsToSnowflake(Date.parse('2026-12-03T12:00:00.000Z')),
                authorId: '100000000000000003',
                authorName: 'アリス',
                authorIsBot: false,
                isSelf: false,
                mentionsSelf: false,
                mentionedUserIds: [],
                repliedToUserId: null,
                content: '私も確認します',
                forwards: [],
                attachments: [],
                embedCount: 0,
                timestamp: '2026-12-03T12:00:00.000Z',
                capturedAt: '2026-12-03T12:00:00.000Z',
                jumpUrl: null,
              },
            },
            // 範囲内 DM (添付あり)
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'message_create',
              deliveryMode: 'realtime',
              conversationKey: 'discord:channel:500000000000000002',
              scope: 'dm',
              guild: null,
              channel: { id: '500000000000000002', name: null, parentId: null },
              message: {
                id: timestampMsToSnowflake(Date.parse('2026-12-03T13:00:00.000Z')),
                authorId: '100000000000000004',
                authorName: '花子',
                authorIsBot: false,
                isSelf: false,
                mentionsSelf: false,
                mentionedUserIds: [],
                repliedToUserId: null,
                content: '請求書をお送りします',
                forwards: [],
                attachments: [
                  {
                    id: 'att-dm-2',
                    filename: 'invoice.png',
                    contentType: 'image/png',
                    size: 9,
                    width: 100,
                    height: 100,
                    description: null,
                    transientDownloadUrl: 'https://cdn.discordapp.com/1/2/invoice.png?ex=ABC',
                  },
                ],
                embedCount: 0,
                timestamp: '2026-12-03T13:00:00.000Z',
                capturedAt: '2026-12-03T13:00:00.000Z',
                jumpUrl: null,
              },
            },
            // 範囲内だが削除されたメッセージのみの DM（アクティブ会話から除外されること）
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'message_create',
              deliveryMode: 'realtime',
              conversationKey: 'discord:channel:500000000000000003',
              scope: 'dm',
              guild: null,
              channel: { id: '500000000000000003', name: null, parentId: null },
              message: {
                id: timestampMsToSnowflake(Date.parse('2026-12-03T13:30:00.000Z')),
                authorId: '100000000000000005',
                authorName: '削除さん',
                authorIsBot: false,
                isSelf: false,
                mentionsSelf: false,
                mentionedUserIds: [],
                repliedToUserId: null,
                content: 'すぐ消すメッセージ',
                forwards: [],
                attachments: [],
                embedCount: 0,
                timestamp: '2026-12-03T13:30:00.000Z',
                capturedAt: '2026-12-03T13:30:00.000Z',
                jumpUrl: null,
              },
            },
          ],
          deletions: [
            {
              schemaVersion: SCHEMA_VERSION,
              platform: 'discord',
              source: 'browser-cdp',
              eventType: 'message_delete',
              conversationKey: 'discord:channel:500000000000000003',
              channelId: '500000000000000003',
              guildId: null,
              messageIds: [timestampMsToSnowflake(Date.parse('2026-12-03T13:30:00.000Z'))],
              deletedAt: '2026-12-03T13:31:00.000Z',
            },
          ],
        });

        await bridge.attachmentManager.whenIdle();

        // 1) SQLite readOnly MCP サーバーで検証
        const roStore = new SqliteHistoryStore({ dbPath, readOnly: true });
        const sqliteMcp = new McpHistoryServer(createSqliteDataProvider(roStore));

        const activeRes = await sqliteMcp.handleMessage({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'list_active_conversations',
            arguments: {
              after: '2026-12-03T09:00:00+09:00', // = 2026-12-03T00:00:00Z
              before: '2026-12-04T00:00:00+09:00', // = 2026-12-03T15:00:00Z
            },
          },
        });
        const activeData = JSON.parse(
          (activeRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as {
          count: number;
          conversations: Array<{
            conversationKey: string;
            messageCountInRange: number;
            selfMessageCountInRange: number;
            otherMessageCountInRange: number;
            hasAttachmentsInRange: boolean;
            participants: string[];
            firstMessageAt: string;
            lastMessageAt: string;
            channelJumpUrl: string | null;
          }>;
        };

        expect(activeData.count).toBe(2);
        expect(activeData.conversations[0]).toMatchObject({
          conversationKey: 'discord:channel:500000000000000002',
          messageCountInRange: 1,
          selfMessageCountInRange: 0,
          otherMessageCountInRange: 1,
          hasAttachmentsInRange: true,
          participants: ['花子'],
          channelJumpUrl: 'https://discord.com/channels/@me/500000000000000002',
        });
        expect(activeData.conversations[1]).toMatchObject({
          conversationKey: 'discord:channel:300000000000000001',
          messageCountInRange: 3,
          selfMessageCountInRange: 1,
          otherMessageCountInRange: 2,
          hasAttachmentsInRange: false,
          participants: ['ボブ', 'いたこ', 'アリス'],
          firstMessageAt: '2026-12-03T10:00:00.000Z',
          lastMessageAt: '2026-12-03T12:00:00.000Z',
          channelJumpUrl: 'https://discord.com/channels/200000000000000001/300000000000000001',
        });

        // guildName 絞り込み
        const guildFiltered = await sqliteMcp.handleMessage({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'list_active_conversations',
            arguments: { after: '2026-12-03T00:00:00Z', guildName: 'GDGoC' },
          },
        });
        const guildData = JSON.parse(
          (guildFiltered?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { count: number };
        expect(guildData.count).toBe(1);

        // 2) get_messages_in_range: 時系列順（古→新）＆ ページネーション（limit=2 -> hasMore=true -> nextAfterMessageId）
        const page1Res = await sqliteMcp.handleMessage({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'get_messages_in_range',
            arguments: {
              conversationKey: 'discord:channel:300000000000000001',
              after: '2026-12-03T00:00:00Z',
              before: '2026-12-03T15:00:00Z',
              limit: 2,
            },
          },
        });
        const page1 = JSON.parse(
          (page1Res?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as {
          messages: NormalizedMessageEvent[];
          hasMore: boolean;
          nextAfterMessageId: string | null;
          coverage: { conversationKey: string };
        };
        expect(page1.messages).toHaveLength(2);
        expect(page1.messages.map((m) => m.message.content)).toEqual([
          '<@100000000000000001> <@&400000000000000002> スライド締切は明日です',
          '承知しました！今夜提出します',
        ]);
        expect(page1.messages[0]?.message.resolvedContent).toBe(
          '@いたこ (自分) @LT登壇者 スライド締切は明日です',
        );
        expect(page1.hasMore).toBe(true);
        expect(page1.nextAfterMessageId).toBe(page1.messages[1]!.message.id);
        expect(page1.coverage.conversationKey).toBe('discord:channel:300000000000000001');

        const page2Res = await sqliteMcp.handleMessage({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'get_messages_in_range',
            arguments: {
              conversationKey: 'discord:channel:300000000000000001',
              after: '2026-12-03T00:00:00Z',
              before: '2026-12-03T15:00:00Z',
              afterMessageId: page1.nextAfterMessageId,
              limit: 2,
            },
          },
        });
        const page2 = JSON.parse(
          (page2Res?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { messages: NormalizedMessageEvent[]; hasMore: boolean; nextAfterMessageId: string | null };
        expect(page2.messages).toHaveLength(1);
        expect(page2.messages[0]?.message.content).toBe('私も確認します');
        expect(page2.hasMore).toBe(false);
        expect(page2.nextAfterMessageId).toBeNull();

        // DM の添付 localPath 返却確認
        const dmRangeRes = await sqliteMcp.handleMessage({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'get_messages_in_range',
            arguments: {
              conversationKey: 'discord:channel:500000000000000002',
              after: '2026-12-03T00:00:00Z',
            },
          },
        });
        const dmRange = JSON.parse(
          (dmRangeRes?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { messages: NormalizedMessageEvent[] };
        expect(dmRange.messages[0]?.message.attachments[0]?.downloadStatus).toBe('downloaded');
        expect(dmRange.messages[0]?.message.attachments[0]?.localPath).toBeTruthy();

        roStore.close(false);

        // 3) HTTP ブリッジプロバイダ経由でも両ツールが同じ結果を返すこと
        const httpMcp = new McpHistoryServer(
          createHttpBridgeDataProvider({ bridgeUrl: info.url, token: 'batch-secret-token' }),
        );
        const httpActive = await httpMcp.handleMessage({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: {
            name: 'list_active_conversations',
            arguments: { after: '2026-12-03T00:00:00Z', scope: 'dm' },
          },
        });
        const httpActiveData = JSON.parse(
          (httpActive?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { count: number; conversations: Array<{ conversationKey: string }> };
        expect(httpActiveData.count).toBe(1);
        expect(httpActiveData.conversations[0]?.conversationKey).toBe('discord:channel:500000000000000002');

        const httpRange = await httpMcp.handleMessage({
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'get_messages_in_range',
            arguments: {
              conversationKey: 'discord:channel:500000000000000002',
              after: '2026-12-03T00:00:00Z',
            },
          },
        });
        const httpRangeData = JSON.parse(
          (httpRange?.result as { content: Array<{ text: string }> }).content[0]!.text,
        ) as { messages: NormalizedMessageEvent[] };
        expect(httpRangeData.messages[0]?.message.attachments[0]?.downloadStatus).toBe('downloaded');
      } finally {
        await bridge.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PUT /v1/config/filters のホットリロード設定更新に添付ファイル自動保存スコープが即時追従し attachments 設定も保持されること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-hotreload-attach-'));
    const dbPath = join(dir, 'bridge.sqlite');
    const filtersPath = join(dir, 'filters.local.json');

    try {
      const config = loadBridgeConfig(
        {
          PORT: '0',
          BRIDGE_TOKEN: 'hotreload-attach-tok',
          DB_FILE: dbPath,
          PENDING_FILE: '',
          DRY_RUN: '1',
          ATTACHMENTS_DIR: join(dir, 'attachments'),
        },
        { cwd: dir, envFile: '__nonexistent__.env' },
      );
      config.filtersTargetPath = filtersPath;

      const bridge = createBridgeServer({
        config,
        attachmentFetch: async () => new Response(Buffer.from('hotreload-file'), { status: 200 }),
      });
      const info = await bridge.start();

      try {
        const postMessage = async (msgId: string, guildId: string, channelId: string, attId: string) => {
          const res = await fetch(`${info.url}/v1/events`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer hotreload-attach-tok',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              events: [
                {
                  schemaVersion: SCHEMA_VERSION,
                  platform: 'discord',
                  source: 'browser-cdp',
                  eventType: 'message_create',
                  deliveryMode: 'realtime',
                  conversationKey: `discord:channel:${channelId}`,
                  scope: 'guild',
                  guild: { id: guildId, name: 'Guild' },
                  channel: { id: channelId, name: 'ch', parentId: null },
                  message: {
                    id: msgId,
                    authorId: '100000000000000002',
                    authorName: 'alice',
                    authorIsBot: false,
                    isSelf: false,
                    mentionsSelf: true,
                    mentionedUserIds: [],
                    repliedToUserId: null,
                    content: '添付テスト',
                    forwards: [],
                    attachments: [
                      {
                        id: attId,
                        filename: 'spec.txt',
                        contentType: 'text/plain',
                        size: 14,
                        width: null,
                        height: null,
                        description: null,
                        transientDownloadUrl: `https://cdn.discordapp.com/1/2/${attId}.txt?ex=AAA`,
                      },
                    ],
                    embedCount: 0,
                    timestamp: new Date().toISOString(),
                    capturedAt: new Date().toISOString(),
                    jumpUrl: null,
                  },
                },
              ],
            }),
          });
          expect(res.status).toBe(202);
          await bridge.attachmentManager.whenIdle();
        };

        // 1) 初期状態: オプトイン外サーバーは skipped_scope
        await postMessage(sf(1), '200000000000000099', '300000000000000099', 'att-hr-1');
        expect(
          bridge.store.getAttachmentRecord('discord', 'discord:channel:300000000000000099', sf(1), 'att-hr-1')
            ?.downloadStatus,
        ).toBe('skipped_scope');

        // 2) PUT /v1/config/filters で guild & allowedChannel & attachments をホットリロード
        const putRes1 = await fetch(`${info.url}/v1/config/filters`, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer hotreload-attach-tok',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            version: 1,
            mentions: {
              enabled: true,
              guildMode: 'allowlist',
              allowedGuilds: [{ id: '200000000000000099', label: 'Opt-In Guild' }],
            },
            allowedChannels: [{ id: '300000000000000088', label: 'Allowed Ch' }],
            attachments: {
              autoDownload: true,
              maxBytes: 1024,
              retentionDays: 30,
              maxTotalBytes: 1048576,
            },
          }),
        });
        expect(putRes1.status).toBe(200);
        const savedFilters = JSON.parse(readFileSync(filtersPath, 'utf8')) as {
          attachments?: { maxBytes?: number; retentionDays?: number };
        };
        expect(savedFilters.attachments).toMatchObject({
          autoDownload: true,
          maxBytes: 1024,
          retentionDays: 30,
        });

        // 許可サーバーおよび許可チャンネルの新着添付が即時ダウンロード対象になること
        await postMessage(sf(2), '200000000000000099', '300000000000000099', 'att-hr-2');
        expect(
          bridge.store.getAttachmentRecord('discord', 'discord:channel:300000000000000099', sf(2), 'att-hr-2')
            ?.downloadStatus,
        ).toBe('downloaded');

        await postMessage(sf(3), '200000000000000077', '300000000000000088', 'att-hr-3');
        expect(
          bridge.store.getAttachmentRecord('discord', 'discord:channel:300000000000000088', sf(3), 'att-hr-3')
            ?.downloadStatus,
        ).toBe('downloaded');

        // 3) 許可サーバーを外すと再び skipped_scope に追従すること
        const putRes2 = await fetch(`${info.url}/v1/config/filters`, {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer hotreload-attach-tok',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            version: 1,
            mentions: {
              enabled: true,
              guildMode: 'allowlist',
              allowedGuilds: [],
            },
            allowedChannels: [],
          }),
        });
        expect(putRes2.status).toBe(200);

        await postMessage(sf(4), '200000000000000099', '300000000000000099', 'att-hr-4');
        expect(
          bridge.store.getAttachmentRecord('discord', 'discord:channel:300000000000000099', sf(4), 'att-hr-4')
            ?.downloadStatus,
        ).toBe('skipped_scope');
      } finally {
        await bridge.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
