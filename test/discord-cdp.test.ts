import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { constants as zlibConstants, createDeflate, deflateSync, zstdCompressSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { IngestBatchPayload, NormalizedMessageEvent } from '@orca-social-bridge/core';
import {
  extractChannelMetadataFromRestBody,
  extractFromGatewayPayload,
  extractMessagesFromRestBody,
  hasZlibHeader,
  hasZlibSyncFlushSuffix,
  hasZstdHeader,
  matchDiscordMessageRestUrl,
  matchDiscordMetaRestUrl,
  normalizeDiscordMessage,
  parseDiscordChannelRouteUrl,
  PassiveCdpSession,
  toNormalizedMessageEvent,
  WsConnectionDecoder,
} from '@orca-social-bridge/adapter-discord-cdp';

const EXT_SRC_DIR = resolve(process.cwd(), 'apps/browser-extension');

function createZlibStreamProducer() {
  const deflate = createDeflate();
  const chunks: Buffer[] = [];
  deflate.on('data', (c: Buffer) => chunks.push(c));
  return {
    async pushJson(obj: unknown): Promise<Buffer> {
      chunks.length = 0;
      await new Promise<void>((res, rej) => {
        deflate.write(JSON.stringify(obj), (err) => {
          if (err) return rej(err);
          deflate.flush(zlibConstants.Z_SYNC_FLUSH, () => res());
        });
      });
      return Buffer.concat(chunks);
    },
    close() {
      deflate.end();
    },
  };
}

describe('browser-extension: MV3 静的セキュリティチェック', () => {
  it('manifest.json が MV3 規約を満たし、host_permissions がループバックのみであること', () => {
    const manifest = JSON.parse(readFileSync(resolve(EXT_SRC_DIR, 'manifest.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.icons).toEqual({
      '16': 'icons/icon-16.png',
      '32': 'icons/icon-32.png',
      '48': 'icons/icon-48.png',
      '128': 'icons/icon-128.png',
    });
    expect(manifest.action?.default_popup).toBeUndefined();
    expect(manifest.permissions).toEqual(expect.arrayContaining(['debugger', 'tabs', 'sidePanel', 'storage']));
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*', 'http://localhost/*']);
    expect(manifest.background?.service_worker).toBe('service-worker.js');
    expect(manifest.side_panel?.default_path).toBe('sidepanel/sidepanel.html');
  });

  it('ソースコードに危険な DOM シンクや能動 CDP コマンドが含まれないこと', () => {
    const html = readFileSync(resolve(EXT_SRC_DIR, 'src/sidepanel/sidepanel.html'), 'utf8');
    const panelTs = readFileSync(resolve(EXT_SRC_DIR, 'src/sidepanel/sidepanel.ts'), 'utf8');
    const swTs = readFileSync(resolve(EXT_SRC_DIR, 'src/service-worker.ts'), 'utf8');

    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    expect(panelTs).not.toContain('innerHTML');
    expect(panelTs).not.toContain('outerHTML');
    expect(panelTs).not.toContain('document.write');
    expect(panelTs).not.toMatch(/\beval\s*\(/);

    expect(swTs).toContain('openPanelOnActionClick');
    expect(swTs).not.toContain('openPanelOnActionIconClick');
    expect(swTs).not.toContain('Runtime.evaluate');
    expect(swTs).not.toContain('Fetch.enable');
    expect(swTs).not.toContain('Page.navigate');
    expect(existsSync(resolve(EXT_SRC_DIR, 'scripts/build.mjs'))).toBe(true);
  });
});

describe('discord-cdp: WsConnectionDecoder', () => {
  it('テキスト JSON・持続 zlib-stream（分割含む）・単発 zlib・zstd-stream を正しく処理すること', async () => {
    const producer = createZlibStreamProducer();
    const decoder = new WsConnectionDecoder('wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream');

    const f1 = await producer.pushJson({ op: 10, d: { heartbeat_interval: 41250 } });
    const f2 = await producer.pushJson({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 1,
      d: { id: 'm1', channel_id: 'c1', content: '分割テスト'.repeat(30) },
    });

    expect(hasZlibHeader(f1)).toBe(true);
    expect(hasZlibSyncFlushSuffix(f1)).toBe(true);

    const r1 = await decoder.decodeFrame({ opcode: 2, payloadData: f1.toString('base64') });
    expect(r1.status).toBe('decoded');

    const mid = Math.floor(f2.length / 2);
    const r2a = await decoder.decodeFrame({ opcode: 2, payloadData: f2.subarray(0, mid).toString('base64') });
    expect(r2a.status).toBe('buffered');
    const r2b = await decoder.decodeFrame({ opcode: 2, payloadData: f2.subarray(mid).toString('base64') });
    expect(r2b.status).toBe('decoded');
    expect((r2b.payload as { d: { id: string } }).d.id).toBe('m1');
    await decoder.close();
    producer.close();

    // 単発 zlib
    const singleBuf = deflateSync(Buffer.from(JSON.stringify({ op: 10, d: {} }), 'utf8'));
    const singleDec = new WsConnectionDecoder('wss://gateway.discord.gg/?encoding=json&v=9');
    const singleRes = await singleDec.decodeFrame({ opcode: 2, payloadData: singleBuf.toString('base64') });
    expect(singleRes.status).toBe('decoded');
    expect(singleRes.compression).toBe('zlib');
    await singleDec.close();

    // zstd-stream
    const zstdBuf = zstdCompressSync(Buffer.from(JSON.stringify({ op: 10, d: {} }), 'utf8'));
    expect(hasZstdHeader(zstdBuf)).toBe(true);
    const zstdDec = new WsConnectionDecoder('wss://gateway.discord.gg/?encoding=json&v=9&compress=zstd-stream');
    const zstdRes = await zstdDec.decodeFrame({ opcode: 2, payloadData: zstdBuf.toString('base64') });
    expect(zstdRes.status).toBe('unsupported');
    expect(zstdRes.compression).toBe('zstd-stream');
    await zstdDec.close();
  });
});

describe('discord-cdp: READY selfUserId・mentionsSelf・転送・添付メタ・非漏洩', () => {
  it('READY から d.user.id のみを selfUserId として抽出し、email/phone/session_id/token を一切含まないこと', () => {
    const extracted = extractFromGatewayPayload({
      op: 0,
      t: 'READY',
      s: 1,
      d: {
        session_id: 'SECRET_SESS_999',
        resume_gateway_url: 'wss://gateway.discord.gg/?token=SECRET_WS_TOKEN',
        user: {
          id: 'self-user-777',
          username: 'owner',
          email: 'owner@secret.example.com',
          phone: '+819012345678',
        },
        guilds: [
          {
            id: 'g-100',
            properties: { name: 'テストサーバー' },
            channels: [{ id: 'ch-100', type: 0, name: 'general' }],
          },
        ],
        private_channels: [{ id: 'dm-100', type: 1, recipients: [{ email: 'friend@secret.example.com' }] }],
      },
    });

    expect(extracted.selfUserId).toBe('self-user-777');
    const dumped = JSON.stringify(extracted);
    expect(dumped).not.toContain('SECRET_SESS_999');
    expect(dumped).not.toContain('SECRET_WS_TOKEN');
    expect(dumped).not.toContain('owner@secret.example.com');
    expect(dumped).not.toContain('+819012345678');
    expect(dumped).not.toContain('friend@secret.example.com');
  });

  it('message_snapshots（転送文・添付・Embed）と attachments メタ情報を安全に抽出し、一過性URLのみ保持してスナップショットから除外すること', () => {
    const msg = normalizeDiscordMessage(
      {
        id: 'msg-fwd-1',
        channel_id: 'ch-100',
        guild_id: 'g-100',
        author: { id: 'other-1', username: 'bob', global_name: 'ボブ' },
        content: '<@self-user-777> こちら転送します',
        mentions: [
          {
            id: 'self-user-777',
            username: 'owner',
            global_name: 'オーナー',
            email: 'SECRET_MENTION_EMAIL',
            phone: '+819099998888',
          },
        ],
        attachments: [
          {
            id: 'att-main-1',
            filename: 'report.pdf',
            content_type: 'application/pdf',
            size: 51200,
            description: '月次レポート',
            url: 'https://cdn.discordapp.com/attachments/1/2/report.pdf?ex=SECRET_EX&hm=SECRET_HM',
            proxy_url: 'https://media.discordapp.net/attachments/1/2/report.pdf?hm=SECRET_PROXY',
          },
        ],
        message_reference: {
          type: 1,
          channel_id: 'origin-ch-1',
          guild_id: 'origin-g-1',
          message_id: 'origin-m-1',
        },
        message_snapshots: [
          {
            message: {
              content: '転送された本文です。明日15時に開始します。',
              timestamp: '2026-11-24T10:00:00.000Z',
              attachments: [
                {
                  id: 'att-fwd-1',
                  filename: 'slide.png',
                  content_type: 'image/png',
                  size: 12000,
                  width: 1280,
                  height: 720,
                  url: 'https://cdn.discordapp.com/secret-fwd?token=SECRET_FWD_URL',
                },
              ],
              embeds: [
                {
                  title: '議題メモ',
                  description: 'アジェンダ一覧',
                  url: 'https://docs.example.com/agenda?token=SECRET_EMBED_TOK&page=1',
                },
              ],
            },
          },
        ],
        timestamp: '2026-11-24T11:00:00.000Z',
      },
      {
        source: 'WS',
        eventType: 'MESSAGE_CREATE',
        selfUserId: 'self-user-777',
      },
    );

    expect(msg).not.toBeNull();
    if (!msg) return;

    expect(msg.isSelf).toBe(false);
    expect(msg.mentionsSelf).toBe(true);
    expect(msg.mentionedUsers).toEqual([{ id: 'self-user-777', displayName: 'オーナー (@owner)' }]);
    expect(msg.attachments).toEqual([
      {
        id: 'att-main-1',
        filename: 'report.pdf',
        contentType: 'application/pdf',
        size: 51200,
        width: null,
        height: null,
        description: '月次レポート',
        transientDownloadUrl: 'https://cdn.discordapp.com/attachments/1/2/report.pdf?ex=SECRET_EX&hm=SECRET_HM',
      },
    ]);
    expect(msg.forwards).toHaveLength(1);
    expect(msg.forwards[0]?.content).toBe('転送された本文です。明日15時に開始します。');
    expect(msg.forwards[0]?.sourceChannelId).toBe('origin-ch-1');
    expect(msg.forwards[0]?.attachments[0]).toMatchObject({
      id: 'att-fwd-1',
      filename: 'slide.png',
      width: 1280,
      height: 720,
    });
    expect(msg.forwards[0]?.embeds[0]?.url).toContain('token=%5BREDACTED%5D');

    const dumped = JSON.stringify(msg);
    expect(dumped).not.toContain('SECRET_PROXY');
    expect(dumped).not.toContain('SECRET_FWD_URL');
    expect(dumped).not.toContain('SECRET_EMBED_TOK');
    expect(dumped).not.toContain('SECRET_MENTION_EMAIL');
    expect(dumped).not.toContain('+819099998888');

    // NormalizedMessageEvent へ変換できること
    const normalized = toNormalizedMessageEvent(msg);
    expect(normalized.conversationKey).toBe('discord:channel:ch-100');
    expect(normalized.deliveryMode).toBe('realtime');
    expect(normalized.eventType).toBe('message_create');
    expect(normalized.message.mentionsSelf).toBe(true);
    expect(normalized.message.forwards).toHaveLength(1);
    expect(normalized.message.attachments).toHaveLength(1);
  });

  it('PassiveCdpSession が Guild/DM 解決・遡及バックフィル・selfUserId 永続化・NormalizedMessageEvent コールバックを行うこと', async () => {
    const producer = createZlibStreamProducer();
    const emitted: NormalizedMessageEvent[] = [];

    const getResponseBody = vi.fn(async (_tabId: number, requestId: string) => {
      if (requestId === 'rest-late') {
        return {
          body: JSON.stringify([
            {
              id: 'm-rest-1',
              channel_id: 'th-late-1',
              author: { id: 'u-1', username: 'ken' },
              content: '最初は Guild 未特定',
              timestamp: '2026-11-24T10:00:00.000Z',
            },
          ]),
          base64Encoded: false,
        };
      }
      if (requestId === 'rest-meta') {
        return {
          body: JSON.stringify({
            id: 'th-late-1',
            type: 11,
            guild_id: 'g-v9',
            parent_id: 'ch-v9',
            name: '後追いスレッド',
          }),
          base64Encoded: false,
        };
      }
      return { body: '[]', base64Encoded: false };
    });

    const session = new PassiveCdpSession({
      getResponseBody,
      onNormalizedMessage: (ev) => emitted.push(ev),
      now: () => '2026-11-24T10:10:00.000Z',
    });

    session.setStatus('attached', {
      tab: { id: 1, title: 'Discord', url: 'https://discord.com/channels/@me?token=TAB_TOK' },
    });

    // 1) 未知スレッドの REST メッセージを先に捕捉
    await session.handleCdpEvent(1, 'Network.responseReceived', {
      requestId: 'rest-late',
      response: { url: 'https://discord.com/api/v9/channels/th-late-1/messages?limit=10', status: 200 },
    });
    await session.handleCdpEvent(1, 'Network.loadingFinished', { requestId: 'rest-late' });
    expect(session.getSnapshot().messages[0]?.scope).toBe('unknown');

    // 2) WS READY (zlib-stream) で selfUserId + Guild 名を取得
    await session.handleCdpEvent(1, 'Network.webSocketCreated', {
      requestId: 'ws-1',
      url: 'wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream&token=WS_TOK',
    });
    const readyBuf = await producer.pushJson({
      op: 0,
      t: 'READY',
      s: 1,
      d: {
        session_id: 'SESS_SECRET',
        user: { id: 'me-123', email: 'me@secret.test' },
        guilds: [{ id: 'g-v9', properties: { name: 'V9サーバー' }, channels: [{ id: 'ch-v9', type: 0, name: '一般' }] }],
        private_channels: [{ id: 'dm-500', type: 1 }],
      },
    });
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-1',
      response: { opcode: 2, payloadData: readyBuf.toString('base64') },
    });

    // 3) メタ REST でスレッドの Guild が判明 → 既存メッセージが遡及バックフィルされる
    await session.handleCdpEvent(1, 'Network.responseReceived', {
      requestId: 'rest-meta',
      response: { url: 'https://discord.com/api/v9/channels/th-late-1', status: 200 },
    });
    await session.handleCdpEvent(1, 'Network.loadingFinished', { requestId: 'rest-meta' });

    const snap = session.getSnapshot();
    expect(snap.selfUserId).toBe('me-123');
    const retroMsg = snap.messages.find((m) => m.id === 'm-rest-1');
    expect(retroMsg?.scope).toBe('guild');
    expect(retroMsg?.guildId).toBe('g-v9');
    expect(retroMsg?.guildName).toBe('V9サーバー');
    expect(retroMsg?.channelName).toBe('後追いスレッド');

    // 4) hydrate 復元後も selfUserId が維持され、自分自身の送信とメンションが正しく判定されること
    const restored = new PassiveCdpSession({ getResponseBody, onNormalizedMessage: (ev) => emitted.push(ev) });
    restored.hydrate(snap);
    expect(restored.getSnapshot().selfUserId).toBe('me-123');

    // 自分自身の WS 発言
    const selfBuf = await producer.pushJson({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 2,
      d: {
        id: 'm-self-1',
        channel_id: 'dm-500',
        author: { id: 'me-123', username: 'owner' },
        content: '了解です！',
        timestamp: '2026-11-24T10:11:00.000Z',
      },
    });
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-1',
      response: { opcode: 2, payloadData: selfBuf.toString('base64') },
    });

    const selfEv = emitted.find((e) => e.message.id === 'm-self-1');
    expect(selfEv?.message.isSelf).toBe(true);
    expect(selfEv?.scope).toBe('dm');
    expect(selfEv?.deliveryMode).toBe('realtime');

    // 機密が一切漏れていないこと
    const dumped = JSON.stringify({ snap, emitted });
    expect(dumped).not.toContain('TAB_TOK');
    expect(dumped).not.toContain('WS_TOK');
    expect(dumped).not.toContain('SESS_SECRET');
    expect(dumped).not.toContain('me@secret.test');

    // 補助パーサの正常系確認
    expect(matchDiscordMessageRestUrl('https://discord.com/api/v9/channels/123/messages').matched).toBe(true);
    expect(matchDiscordMetaRestUrl('https://discord.com/api/v9/channels/123').matched).toBe(true);
    expect(parseDiscordChannelRouteUrl('https://discord.com/channels/10/20/threads/30')?.threadId).toBe('30');
    expect(extractMessagesFromRestBody('[]')).toEqual([]);

    producer.close();
  });

  it('Phase 2: 削除・RESUMED・部分 MESSAGE_UPDATE・リプライ・DM検索・REST GET/POST 判別・d.session_id 非漏洩を正しく処理すること', async () => {
    const producer = createZlibStreamProducer();
    const batches: IngestBatchPayload[] = [];

    // 1) URL パーサ（DM 検索・クエリパラメータ）
    const dmSearchMatch = matchDiscordMessageRestUrl(
      'https://discord.com/api/v9/channels/dm-777/messages/search?content=test',
    );
    expect(dmSearchMatch.matched).toBe(true);
    expect(dmSearchMatch.kind).toBe('channel_search');
    expect(dmSearchMatch.channelIdFromUrl).toBe('dm-777');

    const histQueryMatch = matchDiscordMessageRestUrl(
      'https://discord.com/api/v9/channels/ch-10/messages?before=1310000000000000050&limit=30',
    );
    expect(histQueryMatch.kind).toBe('channel_messages');
    expect(histQueryMatch.queryParams).toEqual({
      before: '1310000000000000050',
      after: null,
      around: null,
      limit: 30,
    });

    // 2) 部分 MESSAGE_UPDATE（Embed 展開で content 欠落）とテキスト編集の判別
    const partialUpd = normalizeDiscordMessage(
      {
        id: '1310000000000000010',
        channel_id: 'ch-10',
        guild_id: 'g-10',
        embeds: [{ title: '展開されたリンク', url: 'https://example.com/?token=SECRET_EMB' }],
      },
      { source: 'WS', eventType: 'MESSAGE_UPDATE' },
    );
    expect(partialUpd?.partialUpdate).toBe(true);
    expect(partialUpd?.presentFields.content).toBe(false);
    expect(partialUpd?.presentFields.embeds).toBe(true);
    expect(partialUpd?.content).toBe('');
    expect(partialUpd?.embeds[0]?.url).toContain('token=%5BREDACTED%5D');

    // 3) リプライ構造化抽出 + 転送 sourceJumpUrl
    const replyMsg = normalizeDiscordMessage(
      {
        id: '1310000000000000020',
        channel_id: 'ch-10',
        guild_id: 'g-10',
        author: { id: 'u-bob', username: 'bob', global_name: 'ボブ' },
        content: 'それ賛成です',
        message_reference: {
          type: 0,
          message_id: '1310000000000000010',
          channel_id: 'ch-10',
          guild_id: 'g-10',
        },
        referenced_message: {
          id: '1310000000000000010',
          channel_id: 'ch-10',
          author: { id: 'u-alice', username: 'alice', global_name: 'アリス' },
          content: '明日の案で進めますか？',
          timestamp: '2026-11-24T10:00:00.000Z',
        },
        timestamp: '2026-11-24T10:01:00.000Z',
      },
      { source: 'WS', eventType: 'MESSAGE_CREATE' },
    );
    expect(replyMsg?.referenceType).toBe('reply');
    expect(replyMsg?.replyTo).toMatchObject({
      messageId: '1310000000000000010',
      authorName: 'アリス (@alice)',
      contentPreview: '明日の案で進めますか？',
      jumpUrl: 'https://discord.com/channels/g-10/ch-10/1310000000000000010',
    });

    // 4) PassiveCdpSession での GET/POST 判別・検索結果非カバレッジ・DELETE/RESUMED・d.session_id 非漏洩
    const getResponseBody = vi.fn(async (_tabId: number, requestId: string) => {
      if (requestId === 'req-get-hist') {
        return {
          body: JSON.stringify([
            {
              id: '1310000000000000040',
              channel_id: 'ch-10',
              guild_id: 'g-10',
              author: { id: 'u-1', username: 'a' },
              content: 'GET履歴メッセージ',
              timestamp: '2026-11-24T10:00:00.000Z',
            },
          ]),
        };
      }
      if (requestId === 'req-post-send') {
        return {
          body: JSON.stringify({
            id: '1310000000000000045',
            channel_id: 'ch-10',
            guild_id: 'g-10',
            author: { id: 'me-1', username: 'owner' },
            content: 'POST送信応答',
            timestamp: '2026-11-24T10:02:00.000Z',
          }),
        };
      }
      if (requestId === 'req-dm-search') {
        return {
          body: JSON.stringify({
            total_results: 1,
            messages: [
              [
                {
                  id: '1310000000000000099',
                  channel_id: 'dm-777',
                  author: { id: 'u-2', username: 'bob' },
                  content: 'DM検索ヒット本文',
                  hit: true,
                  timestamp: '2026-11-20T10:00:00.000Z',
                },
              ],
            ],
          }),
        };
      }
      return { body: '[]' };
    });

    const session = new PassiveCdpSession({
      getResponseBody,
      onIngestBatch: (b) => batches.push(b),
      now: () => '2026-11-24T12:00:00.000Z',
      generateSessionId: () => 'local-uuid-safe-001',
    });
    session.setStatus('attached', { tab: { id: 1, title: 'Discord', url: 'https://discord.com/channels/g-10/ch-10' } });

    // WS READY (d.session_id は絶対漏洩しないこと) + MESSAGE_DELETE + MESSAGE_DELETE_BULK + RESUMED
    await session.handleCdpEvent(1, 'Network.webSocketCreated', {
      requestId: 'ws-p2',
      url: 'wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream',
    });
    for (const payload of [
      {
        op: 0,
        t: 'READY',
        s: 1,
        d: {
          session_id: 'DISCORD_SECRET_SESSION_DO_NOT_STORE',
          user: { id: 'me-1' },
          guilds: [{ id: 'g-10', properties: { name: '開発サーバー' }, channels: [{ id: 'ch-10', type: 0, name: 'dev' }] }],
          private_channels: [{ id: 'dm-777', type: 1 }],
        },
      },
      { op: 0, t: 'RESUMED', s: 2, d: {} },
      { op: 0, t: 'MESSAGE_DELETE', s: 3, d: { id: '1310000000000000040', channel_id: 'ch-10', guild_id: 'g-10' } },
      {
        op: 0,
        t: 'MESSAGE_DELETE_BULK',
        s: 4,
        d: { ids: ['1310000000000000041', '1310000000000000042'], channel_id: 'ch-10', guild_id: 'g-10' },
      },
    ]) {
      const buf = await producer.pushJson(payload);
      await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
        requestId: 'ws-p2',
        response: { opcode: 2, payloadData: buf.toString('base64') },
      });
    }

    // REST GET /messages -> カバレッジ観測あり
    await session.handleCdpEvent(1, 'Network.requestWillBeSent', {
      requestId: 'req-get-hist',
      request: { url: 'https://discord.com/api/v9/channels/ch-10/messages?before=1310000000000000050&limit=50', method: 'GET' },
    });
    await session.handleCdpEvent(1, 'Network.responseReceived', {
      requestId: 'req-get-hist',
      response: { url: 'https://discord.com/api/v9/channels/ch-10/messages?before=1310000000000000050&limit=50', status: 200 },
    });
    await session.handleCdpEvent(1, 'Network.loadingFinished', { requestId: 'req-get-hist' });

    // REST POST /messages -> カバレッジ観測なし！
    await session.handleCdpEvent(1, 'Network.requestWillBeSent', {
      requestId: 'req-post-send',
      request: { url: 'https://discord.com/api/v9/channels/ch-10/messages', method: 'POST' },
    });
    await session.handleCdpEvent(1, 'Network.responseReceived', {
      requestId: 'req-post-send',
      response: { url: 'https://discord.com/api/v9/channels/ch-10/messages', status: 200 },
    });
    await session.handleCdpEvent(1, 'Network.loadingFinished', { requestId: 'req-post-send' });

    // REST DM 検索 -> deliveryMode='search' かつ カバレッジ観測なし！
    await session.handleCdpEvent(1, 'Network.requestWillBeSent', {
      requestId: 'req-dm-search',
      request: { url: 'https://discord.com/api/v9/channels/dm-777/messages/search?content=test', method: 'GET' },
    });
    await session.handleCdpEvent(1, 'Network.responseReceived', {
      requestId: 'req-dm-search',
      response: { url: 'https://discord.com/api/v9/channels/dm-777/messages/search?content=test', status: 200 },
    });
    await session.handleCdpEvent(1, 'Network.loadingFinished', { requestId: 'req-dm-search' });

    const allCoverage = batches.flatMap((b) => b.coverageObservations ?? []);
    expect(allCoverage).toHaveLength(1);
    expect(allCoverage[0]).toMatchObject({
      conversationKey: 'discord:channel:ch-10',
      queryKind: 'before',
      anchorMessageId: '1310000000000000050',
      requestedLimit: 50,
      returnedCount: 1,
    });

    const allDeletions = batches.flatMap((b) => b.deletions ?? []);
    expect(allDeletions).toHaveLength(2);
    expect(allDeletions[0]?.messageIds).toEqual(['1310000000000000040']);
    expect(allDeletions[1]?.messageIds).toEqual(['1310000000000000041', '1310000000000000042']);

    const searchEv = batches.flatMap((b) => b.events ?? []).find((e) => e.message.id === '1310000000000000099');
    expect(searchEv?.deliveryMode).toBe('search');
    expect(searchEv?.eventType).toBe('search_result');

    const sessEvents = batches.flatMap((b) => b.sessionEvents ?? []);
    expect(sessEvents[0]?.sessionId).toBe('local-uuid-safe-001');
    expect(sessEvents[0]?.action).toBe('start');
    expect(JSON.stringify(batches)).not.toContain('DISCORD_SECRET_SESSION_DO_NOT_STORE');

    producer.close();
  });
});

describe('discord-cdp: チャンネルメタ拡充・閲覧権限非 PII 推定・403 ヒント', () => {
  it('READY / THREAD_CREATE / REST メタから channelType, position, lastMessageId(明示null vs 省略), isArchived を抽出すること', () => {
    const extracted = extractFromGatewayPayload({
      op: 0,
      t: 'READY',
      s: 1,
      d: {
        user: { id: 'self-1' },
        guilds: [
          {
            id: '100000000000000001',
            properties: { name: 'メタ検証サーバー', owner_id: 'self-1' },
            channels: [
              { id: '200000000000000001', type: 4, name: 'カテゴリ', position: 0 },
              {
                id: '200000000000000002',
                type: 0,
                name: 'general',
                parent_id: '200000000000000001',
                position: 1,
                last_message_id: '300000000000000001',
              },
              {
                id: '200000000000000003',
                type: 0,
                name: 'empty-ch',
                position: 2,
                last_message_id: null,
              },
            ],
            threads: [
              {
                id: '200000000000000004',
                type: 11,
                name: 'old-thread',
                parent_id: '200000000000000002',
                thread_metadata: { archived: true },
              },
            ],
          },
        ],
      },
    });

    const cat = extracted.channels.find((c) => c.id === '200000000000000001');
    const gen = extracted.channels.find((c) => c.id === '200000000000000002');
    const emp = extracted.channels.find((c) => c.id === '200000000000000003');
    const th = extracted.channels.find((c) => c.id === '200000000000000004');

    expect(cat?.channelType).toBe(4);
    expect('lastMessageId' in (cat ?? {})).toBe(false);
    expect(gen).toMatchObject({
      channelType: 0,
      position: 1,
      lastMessageId: '300000000000000001',
      inferredReadable: true,
    });
    expect(emp).toMatchObject({
      channelType: 0,
      position: 2,
      lastMessageId: null,
      inferredReadable: true,
    });
    expect('lastMessageId' in (emp ?? {})).toBe(true);
    expect(th).toMatchObject({
      channelType: 11,
      isArchived: true,
      parentId: '200000000000000002',
      inferredReadable: true,
    });

    const restMeta = extractChannelMetadataFromRestBody(
      JSON.stringify([
        { id: '200000000000000005', type: 2, name: 'Voice', position: 3, last_message_id: null },
      ]),
      { kind: 'guild_channels', guildIdFromUrl: '100000000000000001' },
    );
    expect(restMeta.channels[0]).toMatchObject({
      id: '200000000000000005',
      channelType: 2,
      position: 3,
      lastMessageId: null,
    });
  });

  it('権限オーバーライト計算（owner / admin / @everyone deny + role allow / self overwrite / 不明時 null）と第三者 PII 非保持を検証すること', () => {
    const guildId = '100000000000000010';
    const selfId = '900000000000000001';
    const thirdPartyUserId = '999999999999999999';
    const roleMember = '800000000000000001';
    const roleAdmin = '800000000000000002';

    const VIEW_AND_HIST = (1n << 10n) | (1n << 16n);
    const VIEW_ONLY = 1n << 10n;
    const ADMIN = 1n << 3n;

    // 1) 非オーナー: @everyone で VIEW+HIST 付与、ch-denied は @everyone deny だが自ロール無しで false、ch-role-allow は自ロールで true、ch-no-hist は READ_MESSAGE_HISTORY 欠落で false
    const extracted = extractFromGatewayPayload({
      op: 0,
      t: 'READY',
      s: 1,
      d: {
        user: { id: selfId },
        guilds: [
          {
            id: guildId,
            owner_id: '777777777777777777',
            roles: [
              { id: guildId, name: '@everyone', permissions: VIEW_AND_HIST.toString() },
              { id: roleMember, name: 'Member', permissions: '0' },
              { id: roleAdmin, name: 'Admin', permissions: ADMIN.toString() },
            ],
            channels: [
              {
                id: '300000000000000001',
                type: 0,
                name: 'public',
                permission_overwrites: [
                  { id: thirdPartyUserId, type: 1, allow: VIEW_AND_HIST.toString(), deny: '0' },
                ],
              },
              {
                id: '300000000000000002',
                type: 0,
                name: 'secret-no-role',
                permission_overwrites: [
                  { id: guildId, type: 0, allow: '0', deny: VIEW_AND_HIST.toString() },
                  { id: roleAdmin, type: 0, allow: VIEW_AND_HIST.toString(), deny: '0' },
                ],
              },
              {
                id: '300000000000000003',
                type: 0,
                name: 'member-only',
                permission_overwrites: [
                  { id: guildId, type: 0, allow: '0', deny: VIEW_AND_HIST.toString() },
                  { id: roleMember, type: 0, allow: VIEW_AND_HIST.toString(), deny: '0' },
                ],
              },
              {
                id: '300000000000000004',
                type: 0,
                name: 'view-no-history',
                permission_overwrites: [
                  { id: guildId, type: 0, allow: '0', deny: VIEW_AND_HIST.toString() },
                  { id: roleMember, type: 0, allow: VIEW_ONLY.toString(), deny: '0' },
                ],
              },
              {
                id: '300000000000000005',
                type: 0,
                name: 'self-override-allow',
                permission_overwrites: [
                  { id: guildId, type: 0, allow: '0', deny: VIEW_AND_HIST.toString() },
                  { id: selfId, type: 1, allow: VIEW_AND_HIST.toString(), deny: '0' },
                ],
              },
            ],
          },
        ],
        merged_members: [[{ user_id: selfId, roles: [roleMember] }]],
      },
    });

    expect(extracted.channels.find((c) => c.id === '300000000000000001')?.inferredReadable).toBe(true);
    expect(extracted.channels.find((c) => c.id === '300000000000000002')?.inferredReadable).toBe(false);
    expect(extracted.channels.find((c) => c.id === '300000000000000003')?.inferredReadable).toBe(true);
    expect(extracted.channels.find((c) => c.id === '300000000000000004')?.inferredReadable).toBe(false);
    expect(extracted.channels.find((c) => c.id === '300000000000000005')?.inferredReadable).toBe(true);

    // 第三者の permission_overwrites (userId) や overwrite 生データが絶対に結果に含まれないこと
    const dumped = JSON.stringify(extracted);
    expect(dumped).not.toContain(thirdPartyUserId);
    expect(dumped).not.toContain('permission_overwrites');

    // 2) selfRoles 未確定・roles 欠如時はフェイルセーフで undefined/null（false に誤判定しない）
    const unknownExt = extractFromGatewayPayload({
      op: 0,
      t: 'READY',
      s: 2,
      d: {
        user: { id: selfId },
        guilds: [
          {
            id: guildId,
            owner_id: '777777777777777777',
            roles: [{ id: guildId, name: '@everyone', permissions: '0' }],
            channels: [{ id: '300000000000000009', type: 0, name: 'pending-supp' }],
          },
        ],
      },
    });
    expect(unknownExt.channels[0]?.inferredReadable ?? null).toBeNull();

    // 3) ADMINISTRATOR ロール保持時は @everyone deny があっても true
    const adminExt = extractFromGatewayPayload({
      op: 0,
      t: 'READY',
      s: 3,
      d: {
        user: { id: selfId },
        guilds: [
          {
            id: guildId,
            owner_id: '777777777777777777',
            roles: [
              { id: guildId, name: '@everyone', permissions: '0' },
              { id: roleAdmin, name: 'Admin', permissions: ADMIN.toString() },
            ],
            channels: [
              {
                id: '300000000000000010',
                type: 0,
                name: 'admin-ch',
                permission_overwrites: [{ id: guildId, type: 0, allow: '0', deny: VIEW_AND_HIST.toString() }],
              },
            ],
          },
        ],
        merged_members: [[{ user_id: selfId, roles: [roleAdmin] }]],
      },
    });
    expect(adminExt.channels[0]?.inferredReadable).toBe(true);
  });

  it('PassiveCdpSession が READY_SUPPLEMENTAL 遅延解決と REST 403 ヒントを DirectoryUpdatePayload で送出すること', async () => {
    const batches: IngestBatchPayload[] = [];
    const session = new PassiveCdpSession({
      getResponseBody: async () => ({ body: '' }),
      onIngestBatch: (b) => batches.push(b),
    });
    session.setStatus('attached', { tab: { id: 1, title: 'Discord', url: 'https://discord.com/channels/100000000000000020/400000000000000001' } });

    const guildId = '100000000000000020';
    const selfId = '900000000000000002';
    const roleVip = '800000000000000010';
    const VIEW_AND_HIST = ((1n << 10n) | (1n << 16n)).toString();

    await session.handleCdpEvent(1, 'Network.webSocketCreated', {
      requestId: 'ws-perm',
      url: 'wss://gateway.discord.gg/?encoding=json&v=9',
    });

    // 1) READY（merged_members なし → まだ不明）
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-perm',
      response: {
        opcode: 1,
        payloadData: JSON.stringify({
          op: 0,
          t: 'READY',
          s: 1,
          d: {
            user: { id: selfId },
            guilds: [
              {
                id: guildId,
                owner_id: '777777777777777777',
                roles: [
                  { id: guildId, name: '@everyone', permissions: '0' },
                  { id: roleVip, name: 'VIP', permissions: '0' },
                ],
                channels: [
                  {
                    id: '400000000000000001',
                    type: 0,
                    name: 'vip-room',
                    permission_overwrites: [
                      { id: roleVip, type: 0, allow: VIEW_AND_HIST, deny: '0' },
                      { id: '999000000000000001', type: 1, allow: VIEW_AND_HIST, deny: '0' },
                    ],
                  },
                ],
              },
            ],
          },
        }),
      },
    });
    expect(session.state.channels['400000000000000001']?.inferredReadable).toBeUndefined();

    // 2) READY_SUPPLEMENTAL で selfRoles が確定 → 再計算されて inferredReadable=true が送出される
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-perm',
      response: {
        opcode: 1,
        payloadData: JSON.stringify({
          op: 0,
          t: 'READY_SUPPLEMENTAL',
          s: 2,
          d: {
            guilds: [],
            merged_members: [[{ user_id: selfId, roles: [roleVip] }]],
          },
        }),
      },
    });

    expect(session.state.channels['400000000000000001']?.inferredReadable).toBe(true);
    const snapDump = JSON.stringify(session.getSnapshot());
    expect(snapDump).not.toContain('999000000000000001');
    expect(snapDump).not.toContain('permission_overwrites');

    // 3) GET /channels/{id}/messages の HTTP 403 検知で inferredReadable = false を送出
    await session.handleCdpEvent(1, 'Network.requestWillBeSent', {
      requestId: 'req-403',
      request: { url: 'https://discord.com/api/v9/channels/400000000000000002/messages?limit=50', method: 'GET' },
    });
    await session.handleCdpEvent(1, 'Network.responseReceived', {
      requestId: 'req-403',
      response: {
        url: 'https://discord.com/api/v9/channels/400000000000000002/messages?limit=50',
        status: 403,
        requestHeaders: { Referer: `https://discord.com/channels/${guildId}/400000000000000002` },
      },
    });

    expect(session.state.channels['400000000000000002']?.inferredReadable).toBe(false);
    const lastDirChannels = batches.flatMap((b) => b.directory?.channels ?? []);
    expect(lastDirChannels.some((c) => c.id === '400000000000000002' && c.inferredReadable === false)).toBe(true);
  });
});
