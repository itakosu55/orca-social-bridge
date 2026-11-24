import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { constants as zlibConstants, createDeflate, deflateSync, zstdCompressSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { NormalizedMessageEvent } from '@orca-social-bridge/core';
import {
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
    expect(manifest.icons).toBeUndefined();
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

  it('message_snapshots（転送文・添付・Embed）と attachments メタ情報を安全に抽出し、署名 URL を除外すること', () => {
    const msg = normalizeDiscordMessage(
      {
        id: 'msg-fwd-1',
        channel_id: 'ch-100',
        guild_id: 'g-100',
        author: { id: 'other-1', username: 'bob', global_name: 'ボブ' },
        content: '<@self-user-777> こちら転送します',
        mentions: [{ id: 'self-user-777', username: 'owner' }],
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
    expect(msg.attachments).toEqual([
      {
        id: 'att-main-1',
        filename: 'report.pdf',
        contentType: 'application/pdf',
        size: 51200,
        width: null,
        height: null,
        description: '月次レポート',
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
    expect(dumped).not.toContain('SECRET_EX');
    expect(dumped).not.toContain('SECRET_HM');
    expect(dumped).not.toContain('SECRET_PROXY');
    expect(dumped).not.toContain('SECRET_FWD_URL');
    expect(dumped).not.toContain('SECRET_EMBED_TOK');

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
});
