import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  evaluateMessageEvent,
  isLoopbackUrl,
  LocalHistoryStore,
  maskSecretsInText,
  MemoryPendingStore,
  parseNormalizedMessageEvent,
  PendingTracker,
  safeTruncate,
  sanitizeUrl,
  SCHEMA_VERSION,
  type Clock,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import {
  checkBridgeHealth,
  normalizeBridgeSettings,
  postEventsToBridge,
} from '@orca-social-bridge/extension-core';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { at: number; cb: () => void }>();

  constructor(startMs = 1_700_000_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.currentMs + Math.max(0, ms), cb });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = entry.at;
      entry.cb();
    }
    this.currentMs = target;
  }
}

function makeEvent(overrides: Partial<Omit<NormalizedMessageEvent, 'message'>> & {
  message?: Partial<NormalizedMessageEvent['message']>;
} = {}): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: overrides.platform ?? 'discord',
    source: overrides.source ?? 'browser-cdp',
    eventType: overrides.eventType ?? 'message_create',
    deliveryMode: overrides.deliveryMode ?? 'realtime',
    conversationKey: overrides.conversationKey ?? 'discord:channel:ch-1',
    scope: overrides.scope ?? 'guild',
    guild: overrides.guild !== undefined ? overrides.guild : { id: 'g-1', name: '開発サーバー' },
    channel: overrides.channel ?? { id: 'ch-1', name: 'general', parentId: null },
    message: {
      id: 'm-1',
      authorId: 'u-other',
      authorName: 'Alice',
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
      jumpUrl: 'https://discord.com/channels/g-1/ch-1/m-1',
      ...overrides.message,
    },
  };
}

describe('core: sanitize & loopback validation', () => {
  it('URL の認証情報・トークン・Discord CDN 署名パラメータを伏せ字化すること', () => {
    const raw =
      'https://alice:pw123@cdn.discordapp.com/attachments/1/2/file.png?ex=abc123&is=def456&hm=ghi789&token=TOPSECRET&v=9';
    const sanitized = sanitizeUrl(raw);
    expect(sanitized).not.toContain('pw123');
    expect(sanitized).not.toContain('TOPSECRET');
    expect(sanitized).not.toContain('abc123');
    expect(sanitized).not.toContain('ghi789');
    expect(sanitized).toContain('v=9');
    expect(sanitized).toContain('token=%5BREDACTED%5D');
  });

  it('テキスト中の登録機密や Bearer トークン、Standard Webhooks シークレット／署名をマスクし、絵文字を壊さず切り詰めること', () => {
    const masked = maskSecretsInText(
      'Authorization: Bearer secret_token_123456 url=https://hook.test/xyz secret=whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw sig=v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
      ['https://hook.test/xyz'],
    );
    expect(masked).not.toContain('secret_token_123456');
    expect(masked).not.toContain('https://hook.test/xyz');
    expect(masked).not.toContain('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    expect(masked).not.toContain('g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
    expect(masked).toContain('Bearer [REDACTED]');
    expect(masked).toContain('whsec_[REDACTED]');
    expect(masked).toContain('v1,[REDACTED]');

    expect(safeTruncate('😀😁😂😃', 2)).toBe('😀😁…');
  });

  it('ループバック URL のみ許可すること', () => {
    expect(isLoopbackUrl('http://127.0.0.1:48731')).toBe(true);
    expect(isLoopbackUrl('http://localhost:48731')).toBe(true);
    expect(isLoopbackUrl('http://0.0.0.0:48731')).toBe(false);
    expect(isLoopbackUrl('https://evil.example.com')).toBe(false);
    expect(isLoopbackUrl('file:///etc/passwd')).toBe(false);
  });
});

describe('core: schema validation', () => {
  it('正常イベントを受け入れ、未知の機密フィールドや添付 URL をホワイトリストで破棄すること', () => {
    const raw = {
      ...makeEvent(),
      authorization: 'Bearer SHOULD_BE_DROPPED',
      message: {
        ...makeEvent().message,
        email: 'user@secret.test',
        attachments: [
          {
            id: 'att-1',
            filename: 'doc.pdf',
            contentType: 'application/pdf',
            size: 2048,
            url: 'https://cdn.discordapp.com/secret?token=DROP_ME',
            proxy_url: 'https://media.discordapp.net/secret',
          },
        ],
      },
    };

    const res = parseNormalizedMessageEvent(raw);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const dumped = JSON.stringify(res.value);
    expect(dumped).not.toContain('SHOULD_BE_DROPPED');
    expect(dumped).not.toContain('user@secret.test');
    expect(dumped).not.toContain('DROP_ME');
    expect(dumped).not.toContain('proxy_url');
    expect(res.value.message.attachments).toEqual([
      {
        id: 'att-1',
        filename: 'doc.pdf',
        contentType: 'application/pdf',
        size: 2048,
        width: null,
        height: null,
        description: null,
      },
    ]);
  });

  it('不正な schemaVersion や必須項目欠落を拒否すること', () => {
    expect(parseNormalizedMessageEvent({ schemaVersion: '99' }).ok).toBe(false);
    expect(parseNormalizedMessageEvent(null).ok).toBe(false);
  });
});

describe('core: filter 判定', () => {
  it('DM・自分宛てメンション・明示許可チャンネルのみ forward 判定し、通常チャンネルと履歴を除外すること', () => {
    const dm = makeEvent({ scope: 'dm', guild: null, channel: { id: 'dm-1', name: null } });
    expect(evaluateMessageEvent(dm)).toMatchObject({ action: 'forward', reason: 'dm' });

    const mention = makeEvent({ message: { mentionsSelf: true } });
    // Phase 3 既定: サーバーメンションはオプトイン制のため、allowedGuildIds 未指定時は履歴保存のみ
    expect(evaluateMessageEvent(mention)).toMatchObject({ action: 'store_only', reason: null });
    expect(evaluateMessageEvent(mention, { allowedGuildIds: ['g-1'] })).toMatchObject({
      action: 'forward',
      reason: 'mention',
    });

    const allowed = makeEvent({ channel: { id: 'ch-vip', name: 'vip' } });
    expect(evaluateMessageEvent(allowed, { allowedChannelIds: ['ch-vip'] })).toMatchObject({
      action: 'forward',
      reason: 'allowed_channel',
    });

    // スレッドは親チャンネル ID でも許可される
    const threadInAllowed = makeEvent({ channel: { id: 'th-9', name: 'thread', parentId: 'ch-vip' } });
    expect(evaluateMessageEvent(threadInAllowed, { allowedChannelIds: ['ch-vip'] })).toMatchObject({
      action: 'forward',
      reason: 'allowed_channel',
    });

    // 通常のサーバーメッセージは履歴保存のみ
    const normal = makeEvent();
    expect(evaluateMessageEvent(normal)).toMatchObject({ action: 'store_only', reason: null });

    // REST 履歴（backfill）や更新イベントは DM でも通知しない
    const restDm = makeEvent({ scope: 'dm', guild: null, deliveryMode: 'backfill', eventType: 'history_message' });
    expect(evaluateMessageEvent(restDm)).toMatchObject({ action: 'store_only', reason: null });

    // Bot 発言は既定で通知除外
    const botDm = makeEvent({ scope: 'dm', guild: null, message: { authorIsBot: true } });
    expect(evaluateMessageEvent(botDm)).toMatchObject({ action: 'store_only', reason: null });
  });

  it('自分自身のリアルタイム送信を cancel_pending として判定すること', () => {
    const selfMsg = makeEvent({ scope: 'dm', guild: null, message: { isSelf: true, authorId: 'me' } });
    expect(evaluateMessageEvent(selfMsg)).toMatchObject({ action: 'cancel_pending', reason: null });

    // selfUserIds フォールバックでも自分送信・自分メンションを補完できること
    const selfByConfig = makeEvent({ message: { isSelf: false, authorId: 'owner-99' } });
    expect(evaluateMessageEvent(selfByConfig, { selfUserIds: ['owner-99'] })).toMatchObject({
      action: 'cancel_pending',
    });

    const replyToSelf = makeEvent({ message: { mentionsSelf: false, repliedToUserId: 'owner-99' } });
    expect(
      evaluateMessageEvent(replyToSelf, { selfUserIds: ['owner-99'], allowedGuildIds: ['g-1'] }),
    ).toMatchObject({
      action: 'forward',
      reason: 'mention',
    });
  });
});

describe('core: PendingTracker（重複排除・連投デバウンス・オーナー返信キャンセル）', () => {
  it('短時間の連投を 1 バッチへデバウンス集約し、重複メッセージ ID を排除すること', async () => {
    const clock = new FakeClock();
    const batches: Array<{ key: string; ids: string[]; reason: string }> = [];
    const tracker = new PendingTracker({
      debounceMs: 5000,
      maxWaitMs: 12000,
      clock,
      store: new MemoryPendingStore(),
      onDue: ({ group }) => {
        batches.push({
          key: group.conversationKey,
          ids: group.messages.map((m) => m.message.id),
          reason: group.reason,
        });
      },
    });
    tracker.start();

    expect(tracker.enqueue(makeEvent({ message: { id: 'm1', content: '1通目' } }), 'allowed_channel')).toBe('added');
    // 同一 ID は重複排除
    expect(tracker.enqueue(makeEvent({ message: { id: 'm1', content: '1通目' } }), 'allowed_channel')).toBe('duplicate');

    clock.advance(3000);
    expect(batches).toHaveLength(0);

    // 連投 2 通目（mention に優先度昇格 & デバウンス延長）
    expect(tracker.enqueue(makeEvent({ message: { id: 'm2', content: '2通目' } }), 'mention')).toBe('added');

    clock.advance(4000); // t=7000ms (deadline は t=8000ms)
    expect(batches).toHaveLength(0);

    clock.advance(1000); // t=8000ms 到達
    await tracker.whenIdle();

    expect(batches).toEqual([{ key: 'discord:channel:ch-1', ids: ['m1', 'm2'], reason: 'mention' }]);
    tracker.stop();
  });

  it('連投が連続しても maxWaitMs を上限に必ずフラッシュされること', async () => {
    const clock = new FakeClock();
    const batches: number[] = [];
    const tracker = new PendingTracker({
      debounceMs: 5000,
      maxWaitMs: 10000,
      clock,
      onDue: ({ group }) => {
        batches.push(group.messages.length);
      },
    });
    tracker.start();

    tracker.enqueue(makeEvent({ message: { id: 'a1' } }), 'dm');
    clock.advance(4000);
    tracker.enqueue(makeEvent({ message: { id: 'a2' } }), 'dm');
    clock.advance(4000);
    tracker.enqueue(makeEvent({ message: { id: 'a3' } }), 'dm');
    clock.advance(2000); // t=10000ms (maxWaitMs 到達)
    await tracker.whenIdle();

    expect(batches).toEqual([3]);
    tracker.stop();
  });

  it('待機中にオーナーが返信した場合は保留を自動キャンセルし通知しないこと', async () => {
    const clock = new FakeClock();
    const onDue = vi.fn();
    const tracker = new PendingTracker({
      debounceMs: 5000,
      clock,
      onDue,
    });
    tracker.start();

    tracker.enqueue(makeEvent({ conversationKey: 'discord:channel:dm-9', message: { id: 'd1' } }), 'dm');
    clock.advance(2000);
    const canceled = tracker.cancel('discord:channel:dm-9');
    expect(canceled).toBe(1);

    clock.advance(10_000);
    await tracker.whenIdle();
    expect(onDue).not.toHaveBeenCalled();
    tracker.stop();
  });
});

describe('core: LocalHistoryStore', () => {
  it('リングバッファ・JSON 永続化・前後文脈取得・文字数上限付き recentContext 構築ができること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-store-test-'));
    try {
      const filePath = join(dir, 'history.json');
      const store = new LocalHistoryStore({
        filePath,
        maxMessagesPerConversation: 5,
      });

      for (let i = 1; i <= 6; i += 1) {
        store.upsert(
          makeEvent({
            conversationKey: 'discord:channel:c-10',
            scope: 'dm',
            guild: null,
            channel: { id: 'c-10', name: null },
            message: {
              id: `m-${i}`,
              content: `メッセージ ${i}`,
              timestamp: `2026-11-24T12:00:0${i}.000Z`,
            },
          }),
        );
      }

      // maxMessagesPerConversation=5 のため m-1 は押し出され m-2..m-6 が残る
      const recent = store.getRecentMessages('discord:channel:c-10', 10);
      expect(recent.map((m) => m.message.id)).toEqual(['m-2', 'm-3', 'm-4', 'm-5', 'm-6']);

      // 別インスタンスで JSON ファイルから復元できること
      const reloaded = new LocalHistoryStore({ filePath, maxMessagesPerConversation: 5 });
      expect(reloaded.listConversations()).toHaveLength(1);
      const ctx = reloaded.getMessageContext('discord:channel:c-10', 'm-4', { before: 1, after: 1 });
      expect(ctx.target?.message.id).toBe('m-4');
      expect(ctx.before.map((m) => m.message.id)).toEqual(['m-3']);
      expect(ctx.after.map((m) => m.message.id)).toEqual(['m-5']);

      // m-6 を除外した recentContext の取得
      const webhookCtx = reloaded.buildRecentContext('discord:channel:c-10', new Set(['m-6']), {
        maxMessages: 2,
        maxChars: 500,
      });
      expect(webhookCtx.map((c) => c.id)).toEqual(['m-4', 'm-5']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('extension-core: 設定検証とクライアント動作', () => {
  it('非ループバック URL を拒否すること', () => {
    expect(normalizeBridgeSettings({ bridgeUrl: 'https://example.com', enabled: true, token: 't' }).ok).toBe(false);
    expect(normalizeBridgeSettings({ bridgeUrl: 'http://127.0.0.1:48731/', enabled: true, token: 'tok' })).toEqual({
      ok: true,
      settings: {
        enabled: true,
        bridgeUrl: 'http://127.0.0.1:48731',
        token: 'tok',
      },
    });
  });

  it('checkBridgeHealth と postEventsToBridge がトークン認証結果を適切に扱うこと', async () => {
    const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (target.endsWith('/v1/health')) {
        if (auth === 'Bearer valid-tok') {
          return new Response(JSON.stringify({ ok: true, version: '0.1.0', auth: 'ok' }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true, accepted: 1 }), { status: 202 });
    }) as unknown as typeof fetch;

    const okHealth = await checkBridgeHealth(
      { enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: 'valid-tok' },
      { fetch: mockFetch },
    );
    expect(okHealth.ok).toBe(true);
    expect(okHealth.status).toBe('ok');

    const badHealth = await checkBridgeHealth(
      { enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: 'wrong-tok' },
      { fetch: mockFetch },
    );
    expect(badHealth.ok).toBe(false);
    expect(badHealth.status).toBe('unauthorized');

    const postRes = await postEventsToBridge(
      { enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: 'valid-tok' },
      [makeEvent()],
      { fetch: mockFetch },
    );
    expect(postRes.ok).toBe(true);
    expect(postRes.accepted).toBe(1);
  });
});
