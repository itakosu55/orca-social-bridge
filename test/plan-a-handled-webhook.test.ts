import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryPendingStore,
  PendingTracker,
  parseGmailFilterConfig,
  resolveWebhookHandlingMeta,
  SCHEMA_VERSION,
  timestampMsToSnowflake,
  type Clock,
  type GmailOrcaWebhookPayload,
  type GoogleChatOrcaWebhookPayload,
  type NormalizedMessageEvent,
  type OrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  createBridgeServer,
  GmailOAuthClient,
  GmailPoller,
  GoogleChatOAuthClient,
  GoogleChatPoller,
  loadBridgeConfig,
  writeGoogleChatTokenFileAtomic,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const OWNER_USER_ID = 'users/100000000000000000001';
const OWNER_EMAIL = 'owner@example.com';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();

  constructor(initialMs = Date.parse('2026-12-07T01:00:00.000Z')) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.currentMs + Math.max(0, ms), cb });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advanceBy(ms: number): void {
    const target = this.currentMs + Math.max(0, ms);
    while (true) {
      let earliestId: number | null = null;
      let earliestFireAt = Infinity;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.fireAt <= target && entry.fireAt < earliestFireAt) {
          earliestFireAt = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = entry.fireAt;
      entry.cb();
    }
    this.currentMs = target;
  }

  setNow(ms: number): void {
    this.currentMs = ms;
  }
}

function makeTempDir(tempDirs: string[], prefix = 'osb-plan-a-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function writeOAuthToken(tokenFile: string, nowMs: number, scope: string): void {
  writeGoogleChatTokenFileAtomic(tokenFile, {
    clientId: 'client-id.apps.googleusercontent.com',
    clientSecret: 'GOCSPX-test-client-secret',
    tokenUri: 'https://oauth2.googleapis.com/token',
    accessToken: 'ya29.test-access-token',
    refreshToken: '1//test-refresh-token',
    expiresAtMs: nowMs + 3_600_000_000,
    scope,
    ownerUserId: OWNER_USER_ID,
    ownerEmail: OWNER_EMAIL,
    updatedAt: new Date(nowMs).toISOString(),
  });
}

function makeDiscordEvent(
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
    conversationKey: overrides.conversationKey ?? 'discord:channel:ch-1',
    scope: overrides.scope ?? 'guild',
    guild: overrides.guild !== undefined ? overrides.guild : { id: 'g-1', name: '開発サーバー' },
    channel: overrides.channel ?? { id: 'ch-1', name: 'general', parentId: null },
    message: {
      id: '1310000000000000001',
      authorId: 'u-alice',
      authorName: 'Alice',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content: '確認お願いします',
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: '2026-12-07T01:00:00.000Z',
      capturedAt: '2026-12-07T01:00:00.100Z',
      jumpUrl: 'https://discord.com/channels/g-1/ch-1/1310000000000000001',
      ...overrides.message,
    },
  };
}

describe('Plan A: 統一 handlingStatus・優先順位・Trailing Debounce・maxWait 上限', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('resolveWebhookHandlingMeta が 5 状態と優先順位 (owner_replied > owner_reacted > archived > peer_handled > unreplied) を厳密に解決すること', () => {
    const tHandled = Date.parse('2026-12-07T01:15:00.000Z');

    expect(resolveWebhookHandlingMeta()).toEqual({
      status: 'unreplied',
      requiresReplyDraft: true,
      ownerReplied: false,
      ownerReacted: false,
      peerHandled: false,
      archived: false,
      handledAt: null,
    });

    expect(
      resolveWebhookHandlingMeta({
        peerHandled: true,
        handledAt: tHandled,
        signals: ['peer_handled'],
      }),
    ).toEqual({
      status: 'peer_handled',
      requiresReplyDraft: false,
      ownerReplied: false,
      ownerReacted: false,
      peerHandled: true,
      archived: false,
      handledAt: '2026-12-07T01:15:00.000Z',
      signals: ['peer_handled'],
    });

    expect(
      resolveWebhookHandlingMeta({
        peerHandled: true,
        archived: true,
        handledAt: tHandled,
      }),
    ).toMatchObject({
      status: 'archived',
      requiresReplyDraft: false,
      peerHandled: true,
      archived: true,
    });

    expect(
      resolveWebhookHandlingMeta({
        peerHandled: true,
        archived: true,
        ownerReacted: true,
        handledAt: tHandled,
      }),
    ).toMatchObject({
      status: 'owner_reacted',
      requiresReplyDraft: false,
      ownerReacted: true,
      archived: true,
      peerHandled: true,
    });

    expect(
      resolveWebhookHandlingMeta({
        peerHandled: true,
        archived: true,
        ownerReacted: true,
        ownerReplied: true,
        handledAt: tHandled,
        signals: ['owner_reply', 'reaction_add'],
      }),
    ).toEqual({
      status: 'owner_replied',
      requiresReplyDraft: false,
      ownerReplied: true,
      ownerReacted: true,
      peerHandled: true,
      archived: true,
      handledAt: '2026-12-07T01:15:00.000Z',
      signals: ['owner_reply', 'reaction_add'],
    });
  });

  it('Discord PendingTracker + bridge-daemon: オーナー返信/リアクションによるデバウンス延長・maxWait 強制フラッシュ・状態リセット・従来モード切替を検証すること', async () => {
    const t0 = Date.parse('2026-12-07T01:00:00.000Z');
    const clock = new FakeClock(t0);
    const dispatched: Array<{ conv: string; status: string; requiresDraft: boolean; waitedMs: number }> = [];

    const tracker = new PendingTracker({
      unrepliedDelayMs: 30 * 60_000,
      maxWaitMs: 90 * 60_000,
      store: new MemoryPendingStore(),
      clock,
      onDue: ({ group, waitedMs }) => {
        const meta = resolveWebhookHandlingMeta(group.handling);
        dispatched.push({
          conv: group.conversationKey,
          status: meta.status,
          requiresDraft: meta.requiresReplyDraft,
          waitedMs,
        });
      },
    });
    tracker.start();

    // 1) t=0: DM 受信 -> t=20m: オーナー返信でタイマーリセット (t=50m 予定) -> t=40m: 相手から新規メッセージで unreplied へ戻る (t=70m) -> t=50m: オーナー再返信 (t=80m) -> t=75m: 相手再連投 (t=105m -> maxWait 90m で t=90m にキャップ)
    tracker.enqueue(
      makeDiscordEvent({
        conversationKey: 'discord:channel:dm-loop',
        scope: 'dm',
        guild: null,
        message: { id: timestampMsToSnowflake(t0) },
      }),
      'dm',
    );
    clock.advanceBy(20 * 60_000);
    expect(tracker.markOwnerReplied({ conversationKey: 'discord:channel:dm-loop' })).toBe(true);

    clock.advanceBy(20 * 60_000); // t=40m (前回のオーナー返信から 20m -> まだ発火しない)
    await tracker.whenIdle();
    expect(dispatched).toHaveLength(0);

    // t=40m に相手が追撃 -> unreplied に戻り、deadline は t=70m
    tracker.enqueue(
      makeDiscordEvent({
        conversationKey: 'discord:channel:dm-loop',
        scope: 'dm',
        guild: null,
        message: { id: timestampMsToSnowflake(t0 + 40 * 60_000) },
      }),
      'dm',
    );
    expect(tracker.snapshot()[0]?.handling?.ownerReplied).toBe(false);

    clock.advanceBy(10 * 60_000); // t=50m にオーナーが再返信 -> owner_replied, deadline=80m
    tracker.markOwnerReplied({ conversationKey: 'discord:channel:dm-loop' });
    clock.advanceBy(25 * 60_000); // t=75m に相手追撃 -> unreplied, nextDue=105m -> maxWait 90m で t=90m にキャップ
    tracker.enqueue(
      makeDiscordEvent({
        conversationKey: 'discord:channel:dm-loop',
        scope: 'dm',
        guild: null,
        message: { id: timestampMsToSnowflake(t0 + 75 * 60_000) },
      }),
      'dm',
    );

    clock.advanceBy(14 * 60_000); // t=89m -> まだ発火しない
    await tracker.whenIdle();
    expect(dispatched).toHaveLength(0);

    clock.advanceBy(1 * 60_000); // t=90m (maxWaitMs 到達) -> 強制フラッシュ
    await tracker.whenIdle();
    expect(dispatched).toEqual([
      {
        conv: 'discord:channel:dm-loop',
        status: 'unreplied',
        requiresDraft: true,
        waitedMs: 90 * 60_000,
      },
    ]);
    expect(tracker.getStats().flushedByMaxWait).toBe(1);
    tracker.stop();

    // 2) bridge-daemon 統合: owner_replied > owner_reacted 優先順位、recentContext 同梱、および DELIVER_HANDLED=0 従来モード
    const dir = mkdtempSync(join(tmpdir(), 'osb-plan-a-discord-'));
    tempDirs.push(dir);

    const hooksA: OrcaWebhookPayload[] = [];
    const clockA = new FakeClock(t0);
    const cfgA = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'tok-plan-a',
        DRY_RUN: '1',
        ALLOWED_GUILD_IDS: 'g-1',
        SELF_USER_IDS: 'owner-1',
        UNREPLIED_DELAY_MS: '60000',
        UNREPLIED_MAX_WAIT_MS: '180000',
        DB_FILE: join(dir, 'bridge-a.sqlite'),
        PENDING_FILE: '',
      },
      { envFile: '__nonexistent__.env' },
    );
    expect(cfgA.deliverHandled).toBe(true);
    expect(cfgA.unrepliedMaxWaitMs).toBe(180_000);

    const serverA = createBridgeServer({
      config: cfgA,
      clock: clockA,
      onWebhookPayload: (p) => hooksA.push(p),
    });
    handles.push(serverA);
    await serverA.start();

    const mMention = timestampMsToSnowflake(t0 + 1000);
    const mReactOnly = timestampMsToSnowflake(t0 + 2000);
    const mOwnerReply = timestampMsToSnowflake(t0 + 10_000);

    // ch-both: リアクション + オーナー返信の両方 -> owner_replied が owner_reacted より優先
    // ch-react: リアクションのみ -> owner_reacted
    serverA.ingestRawBody({
      events: [
        makeDiscordEvent({
          conversationKey: 'discord:channel:ch-both',
          channel: { id: 'ch-both', name: 'both', parentId: null },
          message: { id: mMention, mentionsSelf: true, content: 'タスク確認してください' },
        }),
        makeDiscordEvent({
          conversationKey: 'discord:channel:ch-react',
          channel: { id: 'ch-react', name: 'react', parentId: null },
          message: { id: mReactOnly, mentionsSelf: true, content: '確認済みならスタンプお願いします' },
        }),
      ],
      activities: [
        {
          schemaVersion: SCHEMA_VERSION,
          platform: 'discord',
          source: 'browser-cdp',
          activityType: 'reaction_add',
          conversationKey: 'discord:channel:ch-both',
          channelId: 'ch-both',
          guildId: 'g-1',
          targetMessageId: mMention,
          actorId: 'owner-1',
          isSelf: true,
          emojiName: '👍',
          occurredAt: new Date(t0 + 5000).toISOString(),
        },
        {
          schemaVersion: SCHEMA_VERSION,
          platform: 'discord',
          source: 'browser-cdp',
          activityType: 'reaction_add',
          conversationKey: 'discord:channel:ch-react',
          channelId: 'ch-react',
          guildId: 'g-1',
          targetMessageId: mReactOnly,
          actorId: 'owner-1',
          isSelf: true,
          emojiName: '✅',
          occurredAt: new Date(t0 + 6000).toISOString(),
        },
      ],
    });

    clockA.advanceBy(10_000);
    serverA.ingestRawBody({
      events: [
        makeDiscordEvent({
          conversationKey: 'discord:channel:ch-both',
          channel: { id: 'ch-both', name: 'both', parentId: null },
          message: {
            id: mOwnerReply,
            authorId: 'owner-1',
            authorName: 'Owner',
            isSelf: true,
            content: 'Linear 起票して対応完了しました',
            timestamp: new Date(t0 + 10_000).toISOString(),
          },
        }),
      ],
    });

    // ch-react は t=66s で発火済み（時刻ベース）、ch-both は t=10s のオーナー返信で t=70s へ延長
    clockA.advanceBy(58_000); // t=68s
    await serverA.tracker.whenIdle();
    expect(hooksA).toHaveLength(1);
    expect(hooksA[0]!.conversationKey).toBe('discord:channel:ch-react');
    expect(hooksA[0]!.handlingStatus).toBe('owner_reacted');
    expect(hooksA[0]!.handling.requiresReplyDraft).toBe(false);

    clockA.advanceBy(5_000); // t=73s
    await serverA.tracker.whenIdle();
    expect(hooksA).toHaveLength(2);
    const bothHook = hooksA.find((h) => h.conversationKey === 'discord:channel:ch-both')!;
    expect(bothHook.handlingStatus).toBe('owner_replied');
    expect(bothHook.handling).toMatchObject({
      status: 'owner_replied',
      requiresReplyDraft: false,
      ownerReplied: true,
      ownerReacted: true,
    });
    expect(bothHook.recentContext.some((c) => c.id === mOwnerReply && c.isSelf)).toBe(true);

    // 3) DELIVER_HANDLED=0 では従来どおりオーナー返信でキャンセルされること
    const hooksLegacy: OrcaWebhookPayload[] = [];
    const clockLegacy = new FakeClock(t0);
    const cfgLegacy = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'tok-legacy',
        DRY_RUN: '1',
        DELIVER_HANDLED: '0',
        SELF_USER_IDS: 'owner-1',
        UNREPLIED_DELAY_MS: '60000',
        DB_FILE: ':memory:',
        PENDING_FILE: '',
      },
      { envFile: '__nonexistent__.env' },
    );
    expect(cfgLegacy.deliverHandled).toBe(false);
    const serverLegacy = createBridgeServer({
      config: cfgLegacy,
      clock: clockLegacy,
      onWebhookPayload: (p) => hooksLegacy.push(p),
    });
    handles.push(serverLegacy);
    await serverLegacy.start();
    serverLegacy.ingestRawBody({
      events: [
        makeDiscordEvent({
          conversationKey: 'discord:channel:dm-legacy',
          scope: 'dm',
          guild: null,
          channel: { id: 'dm-legacy', name: null, parentId: null },
          message: { id: timestampMsToSnowflake(t0 + 1000) },
        }),
        makeDiscordEvent({
          conversationKey: 'discord:channel:dm-legacy',
          scope: 'dm',
          guild: null,
          channel: { id: 'dm-legacy', name: null, parentId: null },
          message: { id: timestampMsToSnowflake(t0 + 2000), authorId: 'owner-1', isSelf: true, content: '了解' },
        }),
      ],
    });
    clockLegacy.advanceBy(120_000);
    await serverLegacy.tracker.whenIdle();
    expect(hooksLegacy).toHaveLength(0);
  });

  it('Google Chat Poller: オーナー返信によるデバウンス延長・maxWait 強制フラッシュ・優先順位 (owner_replied > owner_reacted)・重複防止を検証すること', async () => {
    const dir = makeTempDir(tempDirs, 'osb-plan-a-gchat-');
    const tokenFile = join(dir, 'gchat-oauth.json');
    const stateFile = join(dir, 'gchat-state.json');
    const t0 = Date.parse('2026-12-07T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeOAuthToken(tokenFile, t0, 'https://www.googleapis.com/auth/chat.spaces.readonly');

    const threadMessages: Array<{
      name: string;
      createTime: string;
      text: string;
      isOwner?: boolean;
    }> = [
      {
        name: 'spaces/ROOM_PA/messages/m1',
        createTime: new Date(t0).toISOString(), // 0m
        text: '@owner 今週のタスク整理お願いします',
      },
      {
        name: 'spaces/ROOM_PA/messages/m_owner_1',
        createTime: new Date(t0 + 20 * 60_000).toISOString(), // 20m (オーナー返信 -> quiet は 50m まで延長)
        text: '承知しました、明日までに起票します',
        isOwner: true,
      },
    ];

    const delivered: GoogleChatOrcaWebhookPayload[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_PA',
              displayName: 'PlanA部屋',
              spaceType: 'SPACE',
              lastActiveTime: new Date(clock.now()).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_PA/messages') {
        return jsonResponse({
          messages: threadMessages.map((m) => ({
            name: m.name,
            createTime: m.createTime,
            text: m.text,
            sender: m.isOwner
              ? { name: OWNER_USER_ID, displayName: 'Owner', email: OWNER_EMAIL, type: 'HUMAN' }
              : { name: 'users/201', displayName: '佐藤', type: 'HUMAN' },
            thread: { name: 'spaces/ROOM_PA/threads/th_pa' },
            ...(m.isOwner
              ? {}
              : {
                  annotations: [
                    { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
                  ],
                }),
          })),
        });
      }
      // m1 にもオーナーリアクションを付けておき owner_replied > owner_reacted 優先順位を確認
      if (url.pathname === '/v1/spaces/ROOM_PA/messages/m1/reactions') {
        return jsonResponse({
          reactions: [{ user: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' } }],
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller = new GoogleChatPoller({
      oauthClient,
      stateFilePath: stateFile,
      debounceMs: 30 * 60_000,
      maxWaitMs: 90 * 60_000,
      pollWindowMs: 180 * 60_000,
      fetch: mockFetch,
      clock,
      deliver: async (p) => {
        delivered.push(p);
        return 'sent';
      },
    });

    // t=35m: m1 から 35 分だが m_owner_1(20m) から 15 分なのでまだ発火しない
    clock.setNow(t0 + 35 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(0);

    // t=45m にオーナーがさらに追記 -> quiet は 75m まで延長
    threadMessages.push({
      name: 'spaces/ROOM_PA/messages/m_owner_2',
      createTime: new Date(t0 + 45 * 60_000).toISOString(),
      text: 'あわせて Obsidian にも議事メモ残します',
      isOwner: true,
    });
    clock.setNow(t0 + 60 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(0);

    // t=70m にまた会話が続く (lastActivity=70m -> quiet=100m だが maxWait=90m で発火予定)
    threadMessages.push({
      name: 'spaces/ROOM_PA/messages/m_owner_3',
      createTime: new Date(t0 + 70 * 60_000).toISOString(),
      text: '完了しました！',
      isOwner: true,
    });
    clock.setNow(t0 + 89 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(0);

    // t=90m: maxWaitMs 到達で強制フラッシュ
    clock.setNow(t0 + 90 * 60_000);
    const resFlush = await poller.pollOnce();
    expect(resFlush.flushedByMaxWait).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.handlingStatus).toBe('owner_replied');
    expect(delivered[0]!.handling).toMatchObject({
      status: 'owner_replied',
      requiresReplyDraft: false,
      ownerReplied: true,
      ownerReacted: true,
      handledAt: new Date(t0 + 70 * 60_000).toISOString(),
    });
    expect(delivered[0]!.timing.flushedByMaxWait).toBe(true);
    expect(delivered[0]!.messages.map((m) => ({ id: m.eventId, isSelf: m.isSelf }))).toEqual([
      { id: 'spaces/ROOM_PA/messages/m1', isSelf: false },
      { id: 'spaces/ROOM_PA/messages/m_owner_1', isSelf: true },
      { id: 'spaces/ROOM_PA/messages/m_owner_2', isSelf: true },
      { id: 'spaces/ROOM_PA/messages/m_owner_3', isSelf: true },
    ]);

    // 配送後にオーナーのみが追加発言しても再送されない（重複防止）
    threadMessages.push({
      name: 'spaces/ROOM_PA/messages/m_owner_4',
      createTime: new Date(t0 + 95 * 60_000).toISOString(),
      text: '補足です',
      isOwner: true,
    });
    clock.setNow(t0 + 130 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(1);
  });

  it('Gmail Poller: archived / owner_replied / 優先順位 / TRASH・SPAM・Orca/Ignore 厳格除外 / オーナー返信での延長＋maxWait / 重複防止を検証すること', async () => {
    const dir = makeTempDir(tempDirs, 'osb-plan-a-gmail-');
    const tokenFile = join(dir, 'gmail-oauth.json');
    const stateFile = join(dir, 'gmail-state.json');
    const t0 = Date.parse('2026-12-07T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeOAuthToken(tokenFile, t0, 'https://www.googleapis.com/auth/gmail.readonly');

    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        historyId: '100',
        lastCheckedAtMs: t0,
        processedMessageIds: {},
        pendingThreads: {},
      }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const filterConfig = parseGmailFilterConfig({
      allowedSenders: ['alice@example.org', 'bob@example.org', 'carol@example.org'],
      blockedLabels: ['Orca/Ignore'],
      immediateLabels: ['Orca/Urgent'],
      delayMinutes: 30,
      maxWaitMinutes: 90,
      cancelOnArchive: true,
    });

    let phase = 1;
    const delivered: GmailOrcaWebhookPayload[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/users/me/labels')) {
        return jsonResponse({
          labels: [
            { id: 'INBOX', name: 'INBOX' },
            { id: 'SENT', name: 'SENT' },
            { id: 'UNREAD', name: 'UNREAD' },
            { id: 'TRASH', name: 'TRASH' },
            { id: 'SPAM', name: 'SPAM' },
            { id: 'Label_Ignore', name: 'Orca/Ignore' },
            { id: 'Label_Urgent', name: 'Orca/Urgent' },
          ],
        });
      }
      if (url.includes('/users/me/history')) {
        if (phase === 1) {
          return jsonResponse({
            historyId: '110',
            history: [
              {
                messagesAdded: [
                  { message: { id: 'm_arc', threadId: 't_arc' } },
                  { message: { id: 'm_both', threadId: 't_both' } },
                  { message: { id: 'm_trash', threadId: 't_trash' } },
                  { message: { id: 'm_ignore', threadId: 't_ignore' } },
                  { message: { id: 'm_urgent', threadId: 't_urgent' } },
                ],
              },
            ],
          });
        }
        if (phase === 2) {
          // t=20m: t_both にオーナーが返信 (SENT) -> デバウンスが 50m まで延長される
          return jsonResponse({
            historyId: '120',
            history: [{ messagesAdded: [{ message: { id: 'm_both_owner', threadId: 't_both' } }] }],
          });
        }
        if (phase === 3) {
          // t=45m: t_both にオーナーが更に追撃送信 -> デバウンス 75m 延長
          return jsonResponse({
            historyId: '130',
            history: [{ messagesAdded: [{ message: { id: 'm_both_owner_2', threadId: 't_both' } }] }],
          });
        }
        if (phase === 4) {
          // t=70m: t_both にオーナー追撃 -> quiet=100m だが maxWait=90m で 90m にキャップ
          return jsonResponse({
            historyId: '140',
            history: [{ messagesAdded: [{ message: { id: 'm_both_owner_3', threadId: 't_both' } }] }],
          });
        }
        if (phase === 5) {
          // 既に配送済みの t_arc に後からオーナー送信が来ても再配送しない
          return jsonResponse({
            historyId: '150',
            history: [{ messagesAdded: [{ message: { id: 'm_arc_later_owner', threadId: 't_arc' } }] }],
          });
        }
        return jsonResponse({ historyId: '150', history: [] });
      }

      if (url.includes('/users/me/messages/m_arc_later_owner')) {
        return jsonResponse({
          id: 'm_arc_later_owner',
          threadId: 't_arc',
          labelIds: ['SENT'],
          internalDate: String(t0 + 60 * 60_000),
          payload: { headers: [{ name: 'From', value: OWNER_EMAIL }] },
        });
      }
      if (url.includes('/users/me/messages/m_arc')) {
        return jsonResponse({
          id: 'm_arc',
          threadId: 't_arc',
          labelIds: ['INBOX', 'UNREAD'],
          internalDate: String(t0),
          payload: { headers: [{ name: 'From', value: 'alice@example.org' }, { name: 'Subject', value: 'アーカイブ案件' }] },
        });
      }
      if (url.includes('/users/me/messages/m_both_owner_3')) {
        return jsonResponse({
          id: 'm_both_owner_3',
          threadId: 't_both',
          labelIds: ['SENT'],
          internalDate: String(t0 + 70 * 60_000),
          payload: { headers: [{ name: 'From', value: OWNER_EMAIL }] },
        });
      }
      if (url.includes('/users/me/messages/m_both_owner_2')) {
        return jsonResponse({
          id: 'm_both_owner_2',
          threadId: 't_both',
          labelIds: ['SENT'],
          internalDate: String(t0 + 45 * 60_000),
          payload: { headers: [{ name: 'From', value: OWNER_EMAIL }] },
        });
      }
      if (url.includes('/users/me/messages/m_both_owner')) {
        return jsonResponse({
          id: 'm_both_owner',
          threadId: 't_both',
          labelIds: ['SENT'],
          internalDate: String(t0 + 20 * 60_000),
          payload: { headers: [{ name: 'From', value: OWNER_EMAIL }] },
        });
      }
      if (url.includes('/users/me/messages/m_both')) {
        return jsonResponse({
          id: 'm_both',
          threadId: 't_both',
          labelIds: ['INBOX', 'UNREAD'],
          internalDate: String(t0),
          payload: { headers: [{ name: 'From', value: 'bob@example.org' }, { name: 'Subject', value: '返信＋アーカイブ' }] },
        });
      }
      if (url.includes('/users/me/messages/m_trash')) {
        return jsonResponse({
          id: 'm_trash',
          threadId: 't_trash',
          labelIds: ['INBOX'],
          internalDate: String(t0),
          payload: { headers: [{ name: 'From', value: 'carol@example.org' }, { name: 'Subject', value: '後でゴミ箱' }] },
        });
      }
      if (url.includes('/users/me/messages/m_ignore')) {
        return jsonResponse({
          id: 'm_ignore',
          threadId: 't_ignore',
          labelIds: ['INBOX', 'Label_Ignore'],
          internalDate: String(t0),
          payload: { headers: [{ name: 'From', value: 'alice@example.org' }, { name: 'Subject', value: '除外ラベル' }] },
        });
      }
      if (url.includes('/users/me/messages/m_urgent')) {
        return jsonResponse({
          id: 'm_urgent',
          threadId: 't_urgent',
          labelIds: ['INBOX', 'UNREAD', 'Label_Urgent'],
          internalDate: String(t0),
          payload: { headers: [{ name: 'From', value: 'alice@example.org' }, { name: 'Subject', value: '緊急対応' }] },
        });
      }

      if (url.includes('/users/me/threads/t_urgent')) {
        return jsonResponse({
          id: 't_urgent',
          messages: [
            {
              id: 'm_urgent',
              threadId: 't_urgent',
              labelIds: ['INBOX', 'UNREAD', 'Label_Urgent'],
              internalDate: String(t0),
              payload: {
                mimeType: 'text/plain',
                headers: [{ name: 'From', value: 'alice@example.org' }, { name: 'Subject', value: '緊急対応' }],
                body: { data: Buffer.from('即時通知テスト', 'utf8').toString('base64url') },
              },
            },
          ],
        });
      }
      if (url.includes('/users/me/threads/t_arc')) {
        return jsonResponse({
          id: 't_arc',
          messages: [
            {
              id: 'm_arc',
              threadId: 't_arc',
              labelIds: ['UNREAD'], // INBOX からアーカイブ済み
              internalDate: String(t0),
              payload: {
                mimeType: 'text/plain',
                headers: [{ name: 'From', value: 'alice@example.org' }, { name: 'Subject', value: 'アーカイブ案件' }],
                body: { data: Buffer.from('あとで確認します', 'utf8').toString('base64url') },
              },
            },
          ],
        });
      }
      if (url.includes('/users/me/threads/t_trash')) {
        return jsonResponse({
          id: 't_trash',
          messages: [
            {
              id: 'm_trash',
              threadId: 't_trash',
              labelIds: ['TRASH'], // ゴミ箱へ移動済み -> 厳格除外
              internalDate: String(t0),
              payload: { headers: [{ name: 'From', value: 'carol@example.org' }] },
            },
          ],
        });
      }
      if (url.includes('/users/me/threads/t_both')) {
        return jsonResponse({
          id: 't_both',
          messages: [
            {
              id: 'm_both',
              threadId: 't_both',
              labelIds: [], // アーカイブ済み + オーナー返信あり -> owner_replied 優先
              internalDate: String(t0),
              payload: {
                mimeType: 'text/plain',
                headers: [{ name: 'From', value: 'bob@example.org' }, { name: 'Subject', value: '返信＋アーカイブ' }],
                body: { data: Buffer.from('見積りをお願いします', 'utf8').toString('base64url') },
              },
            },
            {
              id: 'm_both_owner',
              threadId: 't_both',
              labelIds: ['SENT'],
              internalDate: String(t0 + 20 * 60_000),
              payload: {
                mimeType: 'text/plain',
                headers: [{ name: 'From', value: OWNER_EMAIL }, { name: 'Subject', value: 'Re: 返信＋アーカイブ' }],
                body: { data: Buffer.from('送付します', 'utf8').toString('base64url') },
              },
            },
            {
              id: 'm_both_owner_2',
              threadId: 't_both',
              labelIds: ['SENT'],
              internalDate: String(t0 + 45 * 60_000),
              payload: {
                mimeType: 'text/plain',
                headers: [{ name: 'From', value: OWNER_EMAIL }, { name: 'Subject', value: 'Re: 返信＋アーカイブ' }],
                body: { data: Buffer.from('添付を更新しました', 'utf8').toString('base64url') },
              },
            },
            {
              id: 'm_both_owner_3',
              threadId: 't_both',
              labelIds: ['SENT'],
              internalDate: String(t0 + 70 * 60_000),
              payload: {
                mimeType: 'text/plain',
                headers: [{ name: 'From', value: OWNER_EMAIL }, { name: 'Subject', value: 'Re: 返信＋アーカイブ' }],
                body: { data: Buffer.from('完了しました', 'utf8').toString('base64url') },
              },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const poller = new GmailPoller({
      oauthClient: new GmailOAuthClient({ tokenFilePath: tokenFile, clock }),
      stateFilePath: stateFile,
      oauthTokenFilePath: tokenFile,
      filterConfig,
      clock,
      fetch: mockFetch,
      deliver: async (p) => {
        delivered.push(p);
        return 'sent';
      },
    });

    // Cycle 1 (0m): Orca/Urgent 即時発火 (unreplied), Orca/Ignore は即除外
    const r1 = await poller.pollOnce();
    expect(r1.skippedByNoiseFilter).toBe(1); // m_ignore
    expect(r1.dispatchedBatches).toBe(1);
    expect(delivered[0]!).toMatchObject({
      threadId: 't_urgent',
      handlingStatus: 'unreplied',
      handling: { status: 'unreplied', requiresReplyDraft: true },
      timing: { immediate: true, waitingMinutes: 0 },
    });

    // Cycle 2 (20m): t_both にオーナー返信 -> デバウンス延長
    phase = 2;
    clock.setNow(t0 + 20 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(1);

    // Cycle 3 (30m): t_arc は archived で発火、t_trash はゴミ箱移動のためドロップ、t_both はまだ延長中
    phase = 0;
    clock.setNow(t0 + 30 * 60_000);
    const r3 = await poller.pollOnce();
    expect(r3.handledByArchive).toBe(1);
    expect(r3.skippedByNoiseFilter).toBe(1); // t_trash
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!).toMatchObject({
      threadId: 't_arc',
      handlingStatus: 'archived',
      handling: { status: 'archived', requiresReplyDraft: false, archived: true, ownerReplied: false },
    });

    // Cycle 4 (45m) & Cycle 5 (70m): t_both にオーナー返信が続き 90m でキャップ
    phase = 3;
    clock.setNow(t0 + 45 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(2);

    phase = 4;
    clock.setNow(t0 + 70 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(2);

    // Cycle 6 (89m): まだ発火しない
    phase = 0;
    clock.setNow(t0 + 89 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(2);

    // Cycle 7 (90m): maxWaitMinutes 到達で発火し、owner_replied > archived 優先順位 + オーナー返信メッセージ群を同梱
    clock.setNow(t0 + 90 * 60_000);
    const rMax = await poller.pollOnce();
    expect(rMax.flushedByMaxWait).toBe(1);
    expect(delivered).toHaveLength(3);
    const bothHook = delivered[2]!;
    expect(bothHook.threadId).toBe('t_both');
    expect(bothHook.handlingStatus).toBe('owner_replied');
    expect(bothHook.handling).toMatchObject({
      status: 'owner_replied',
      requiresReplyDraft: false,
      ownerReplied: true,
      archived: true,
      handledAt: new Date(t0 + 70 * 60_000).toISOString(),
    });
    expect(bothHook.timing.flushedByMaxWait).toBe(true);
    expect(bothHook.messages.map((m) => ({ id: m.messageId, isSelf: m.isSelf }))).toEqual([
      { id: 'm_both', isSelf: false },
      { id: 'm_both_owner', isSelf: true },
      { id: 'm_both_owner_2', isSelf: true },
      { id: 'm_both_owner_3', isSelf: true },
    ]);

    // Cycle 8: 既に配送済みの t_arc へのオーナー追加返信でも再配送されない
    phase = 5;
    clock.setNow(t0 + 100 * 60_000);
    const rDedup = await poller.pollOnce();
    expect(rDedup.dispatchedBatches).toBe(0);
    expect(delivered).toHaveLength(3);
  });
});
