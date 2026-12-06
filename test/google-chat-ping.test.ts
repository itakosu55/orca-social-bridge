import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSafeLogger,
  type Clock,
  type GoogleChatOrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  createBridgeServer,
  createGoogleChatWebhookServer,
  GoogleChatMentionFetcher,
  GoogleChatOAuthClient,
  GoogleChatPendingQueue,
  GoogleChatReplyChecker,
  loadBridgeConfig,
  writeGoogleChatTokenFileAtomic,
  type BridgeServerHandle,
  type GoogleChatOAuthTokenData,
  type GoogleChatWebhookServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const PATH_SECRET = 'gchat-ping-path-secret-0123456789abc';
const BODY_TOKEN = 'gchat-ping-body-token-fedcba98765432';
const CLIENT_SECRET = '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';
const ACCESS_TOKEN = 'ya29.ping-secret-access-token-111';
const REFRESH_TOKEN = '1//0g-ping-secret-refresh-token-333';
const OWNER_USER_ID = 'users/100000000000000000001';
const OWNER_EMAIL = 'owner@example.com';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();

  constructor(initialMs = Date.parse('2026-12-06T03:00:00.000Z')) {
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
      for (const [id, t] of this.timers.entries()) {
        if (t.fireAt <= target && t.fireAt < earliestFireAt) {
          earliestFireAt = t.fireAt;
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
}

function makeTempDir(tempDirs: string[], prefix = 'osb-gchat-ping-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestTokenFile(
  tokenFilePath: string,
  overrides: Partial<GoogleChatOAuthTokenData> = {},
): GoogleChatOAuthTokenData {
  const data: GoogleChatOAuthTokenData = {
    clientId: '123456-ping.apps.googleusercontent.com',
    clientSecret: CLIENT_SECRET,
    tokenUri: 'https://oauth2.googleapis.com/token',
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAtMs: Date.now() + 3_600_000,
    scope: 'https://www.googleapis.com/auth/chat.spaces.readonly openid email',
    ownerUserId: OWNER_USER_ID,
    ownerEmail: OWNER_EMAIL,
    updatedAt: '2026-12-06T03:00:00.000Z',
    ...overrides,
  };
  writeGoogleChatTokenFileAtomic(tokenFilePath, data);
  return data;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Google Chat Ping モード: 設定・抽出・フィルタリング・重複排除・E2Eキャンセル', () => {
  const gcHandles: GoogleChatWebhookServerHandle[] = [];
  const bridgeHandles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (gcHandles.length > 0) {
      await gcHandles.pop()!.stop();
    }
    while (bridgeHandles.length > 0) {
      await bridgeHandles.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('ping 関連環境変数の既定値と上書きを検証すること', () => {
    const defCfg = loadBridgeConfig(
      { BRIDGE_TOKEN: 'tok' },
      { envFile: '__nonexistent__.env' },
    );
    expect(defCfg.googleChatWebhook?.pingLookbackMs).toBe(300_000);
    expect(defCfg.googleChatWebhook?.pingMaxSpaces).toBe(20);
    expect(defCfg.googleChatWebhook?.includeMentionAll).toBe(true);

    const customCfg = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        GOOGLE_CHAT_PING_LOOKBACK_MS: '600000',
        GOOGLE_CHAT_PING_MAX_SPACES: '5',
        GOOGLE_CHAT_INCLUDE_MENTION_ALL: 'false',
      },
      { envFile: '__nonexistent__.env' },
    );
    expect(customCfg.googleChatWebhook?.pingLookbackMs).toBe(600_000);
    expect(customCfg.googleChatWebhook?.pingMaxSpaces).toBe(5);
    expect(customCfg.googleChatWebhook?.includeMentionAll).toBe(false);
  });

  it('OAuth 未設定時に mode=ping は 503、従来の空本文（mode なし）は 400 を返すこと', async () => {
    const gcServer = createGoogleChatWebhookServer({
      host: '127.0.0.1',
      port: 0,
      pathSecret: PATH_SECRET,
      bodyToken: BODY_TOKEN,
      debounceMs: 60_000,
    });
    gcHandles.push(gcServer);
    const info = await gcServer.start();
    const url = `${info.url}/webhooks/google-chat/${PATH_SECRET}`;

    const pingRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
    });
    expect(pingRes.status).toBe(503);
    expect(await pingRes.json()).toEqual({
      ok: false,
      error: 'google_chat_oauth_not_configured',
    });

    const emptyRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: BODY_TOKEN }),
    });
    expect(emptyRes.status).toBe(400);
    expect(await emptyRes.json()).toEqual({
      ok: false,
      error: 'message_text_required',
    });
  });

  it('{ mode: "ping" } と { token } の両方で 202 を返し、USER_MENTION / MENTION_ALL / DIRECT_MESSAGE のみ抽出・古いスペースや非対象メッセージ除外・重複排除すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'google-chat-oauth.json');
    writeTestTokenFile(tokenFile);

    const clock = new FakeClock(Date.parse('2026-12-06T03:00:00.000Z'));
    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));
    const scannedSpaces: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_ACTIVE',
              displayName: '開発チーム',
              spaceType: 'SPACE',
              lastActiveTime: '2026-12-06T02:59:50.000Z',
              spaceUri: 'https://chat.google.com/room/ROOM_ACTIVE?cls=11',
            },
            {
              name: 'spaces/DM_ACTIVE',
              displayName: '佐藤 健',
              spaceType: 'DIRECT_MESSAGE',
              lastActiveTime: '2026-12-06T02:59:50.000Z',
              spaceUri: 'https://chat.google.com/dm/DM_ACTIVE',
            },
            {
              name: 'spaces/ROOM_STALE',
              displayName: '古い部屋',
              spaceType: 'SPACE',
              lastActiveTime: '2026-12-06T01:00:00.000Z', // 2 時間前 -> lookback 5 分外
              spaceUri: 'https://chat.google.com/room/ROOM_STALE',
            },
          ],
        });
      }

      if (url.pathname === '/v1/spaces/ROOM_ACTIVE/messages') {
        scannedSpaces.push('spaces/ROOM_ACTIVE');
        return jsonResponse({
          messages: [
            // 1. 自分宛て USER_MENTION -> 対象
            {
              name: 'spaces/ROOM_ACTIVE/messages/m-owner',
              createTime: '2026-12-06T02:59:46.000Z',
              text: '@owner ping経由メンション本文_SECRET_1',
              sender: {
                name: 'users/200',
                displayName: '田中',
                email: 'tanaka@example.com',
                type: 'HUMAN',
              },
              thread: { name: 'spaces/ROOM_ACTIVE/threads/t1' },
              annotations: [
                {
                  type: 'USER_MENTION',
                  userMention: {
                    type: 'ADD',
                    user: { name: OWNER_USER_ID, type: 'HUMAN' },
                  },
                },
              ],
            },
            // 2. @all (MENTION_ALL) -> 対象
            {
              name: 'spaces/ROOM_ACTIVE/messages/m-all',
              createTime: '2026-12-06T02:59:47.000Z',
              text: '@all 全体連絡です',
              sender: {
                name: 'users/201',
                displayName: '鈴木',
                type: 'HUMAN',
              },
              thread: { name: 'spaces/ROOM_ACTIVE/threads/t2' },
              annotations: [
                {
                  type: 'USER_MENTION',
                  userMention: { type: 'MENTION_ALL' },
                },
              ],
            },
            // 3. 他人宛てメンション -> スキップ
            {
              name: 'spaces/ROOM_ACTIVE/messages/m-other',
              createTime: '2026-12-06T02:59:48.000Z',
              text: '@other 別ユーザー宛て',
              sender: { name: 'users/200', displayName: '田中', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_ACTIVE/threads/t3' },
              annotations: [
                {
                  type: 'USER_MENTION',
                  userMention: {
                    type: 'ADD',
                    user: { name: 'users/999', email: 'other@example.com', type: 'HUMAN' },
                  },
                },
              ],
            },
            // 4. オーナー自身の発言（@all 含む）-> スキップ
            {
              name: 'spaces/ROOM_ACTIVE/messages/m-self',
              createTime: '2026-12-06T02:59:49.000Z',
              text: '@all 自分の連絡',
              sender: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_ACTIVE/threads/t4' },
              annotations: [
                {
                  type: 'USER_MENTION',
                  userMention: { type: 'MENTION_ALL' },
                },
              ],
            },
            // 5. BOT 発言 -> スキップ
            {
              name: 'spaces/ROOM_ACTIVE/messages/m-bot',
              createTime: '2026-12-06T02:59:50.000Z',
              text: '@owner Bot通知',
              sender: { name: 'users/bot1', displayName: 'CI Bot', type: 'BOT' },
              thread: { name: 'spaces/ROOM_ACTIVE/threads/t5' },
              annotations: [
                {
                  type: 'USER_MENTION',
                  userMention: { type: 'ADD', user: { name: OWNER_USER_ID } },
                },
              ],
            },
          ],
        });
      }

      if (url.pathname === '/v1/spaces/DM_ACTIVE/messages') {
        scannedSpaces.push('spaces/DM_ACTIVE');
        return jsonResponse({
          messages: [
            // 他人からの DM -> 対象（annotations なしでも対象）
            {
              name: 'spaces/DM_ACTIVE/messages/dm-1',
              createTime: '2026-12-06T02:59:50.000Z',
              text: 'DMメッセージ本文_SECRET_2',
              sender: {
                name: 'users/300',
                displayName: '佐藤 健',
                email: 'sato@example.com',
                type: 'HUMAN',
              },
              thread: { name: 'spaces/DM_ACTIVE/threads/dm-t1' },
            },
            // DM 内のオーナー自身の発言 -> スキップ
            {
              name: 'spaces/DM_ACTIVE/messages/dm-self',
              createTime: '2026-12-06T02:59:51.000Z',
              text: '別スレッドの自分のDM',
              sender: { name: OWNER_USER_ID, type: 'HUMAN' },
              thread: { name: 'spaces/DM_ACTIVE/threads/dm-t-other' },
            },
          ],
        });
      }

      if (url.pathname === '/v1/spaces/ROOM_STALE/messages') {
        scannedSpaces.push('spaces/ROOM_STALE');
        return jsonResponse({ messages: [] });
      }

      return jsonResponse({ reactions: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenFile,
      fetch: mockFetch,
      clock,
      logger,
    });
    const mentionFetcher = new GoogleChatMentionFetcher({
      oauthClient,
      fetch: mockFetch,
      clock,
      logger,
      lookbackMs: 300_000,
      maxSpaces: 20,
      includeMentionAll: true,
    });

    const dispatched: GoogleChatOrcaWebhookPayload[] = [];
    const gcServer = createGoogleChatWebhookServer({
      host: '127.0.0.1',
      port: 0,
      pathSecret: PATH_SECRET,
      bodyToken: BODY_TOKEN,
      debounceMs: 1_800_000,
      maxWaitMs: 7_200_000,
      clock,
      logger,
      mentionFetcher,
      deliver: async (payload) => {
        dispatched.push(payload);
        return 'sent';
      },
    });
    gcHandles.push(gcServer);

    const info = await gcServer.start();
    const webhookUrl = `${info.url}/webhooks/google-chat/${PATH_SECRET}`;

    // 1 回目: 明示 { token, mode: "ping" }
    const res1 = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
    });
    expect(res1.status).toBe(202);
    expect(await res1.json()).toEqual({ ok: true, mode: 'ping', accepted: true });

    await gcServer.whenIdle();

    expect(scannedSpaces).toEqual(['spaces/ROOM_ACTIVE', 'spaces/DM_ACTIVE']);
    expect(scannedSpaces).not.toContain('spaces/ROOM_STALE');
    expect(gcServer.getStats()).toMatchObject({
      pingEnabled: true,
      pingRequests: 1,
      pingFetchedMessages: 3,
      pingEnqueuedMessages: 3,
      pendingConversations: 3,
      pendingCount: 3,
      deduplicated: 0,
    });

    // 2 回目: mode 省略の最小ボディ { token } のみ（10 秒後・同一メッセージが重複排除されること）
    clock.advanceBy(10_000);
    const res2 = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: BODY_TOKEN }),
    });
    expect(res2.status).toBe(202);
    expect(await res2.json()).toEqual({ ok: true, mode: 'ping', accepted: true });

    await gcServer.whenIdle();
    expect(gcServer.getStats()).toMatchObject({
      pingRequests: 2,
      pendingConversations: 3,
      pendingCount: 3,
      deduplicated: 3,
    });

    // 30 分経過後に 3 会話が正確なメタ情報付きで配送されること
    clock.advanceBy(1_800_000);
    await gcServer.whenIdle();

    expect(dispatched).toHaveLength(3);
    const ownerMentionPayload = dispatched.find(
      (p) => p.conversationKey === 'google_chat:spaces_ROOM_ACTIVE:spaces_ROOM_ACTIVE_threads_t1',
    );
    expect(ownerMentionPayload).toMatchObject({
      platform: 'google_chat',
      scope: 'mention',
      reason: 'mention',
      space: { id: 'spaces/ROOM_ACTIVE', name: '開発チーム' },
      threadId: 'spaces/ROOM_ACTIVE/threads/t1',
      jumpUrl: 'https://chat.google.com/room/ROOM_ACTIVE?cls=11',
    });
    expect(ownerMentionPayload?.messages[0]).toMatchObject({
      eventId: 'spaces/ROOM_ACTIVE/messages/m-owner',
      senderName: '田中',
      senderEmail: 'tanaka@example.com',
      text: '@owner ping経由メンション本文_SECRET_1',
    });

    const dmPayload = dispatched.find((p) => p.reason === 'dm');
    expect(dmPayload).toMatchObject({
      scope: 'dm',
      reason: 'dm',
      space: { id: 'spaces/DM_ACTIVE', name: '佐藤 健' },
      jumpUrl: 'https://chat.google.com/dm/DM_ACTIVE',
    });

    // ログに本文やトークンが漏洩していないこと
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).not.toContain('ping経由メンション本文_SECRET_1');
    expect(joinedLogs).not.toContain('DMメッセージ本文_SECRET_2');
    expect(joinedLogs).not.toContain(ACCESS_TOKEN);
    expect(joinedLogs).not.toContain(REFRESH_TOKEN);
    expect(joinedLogs).not.toContain(CLIENT_SECRET);
  });

  it('ping で取得した message.name / thread.name を使って 30 分後に reactions.list / messages.list でキャンセル（Bot未起動）＆ SQLite 非保存の E2E フロー', async () => {
    const dir = makeTempDir(tempDirs);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');
    const tokenFile = join(dir, 'google-chat-oauth.json');
    writeTestTokenFile(tokenFile);

    const deliveredPayloads: GoogleChatOrcaWebhookPayload[] = [];
    const mockOrca = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        deliveredPayloads.push(
          JSON.parse(Buffer.concat(chunks).toString('utf8')) as GoogleChatOrcaWebhookPayload,
        );
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => mockOrca.listen(0, '127.0.0.1', () => resolve()));
    const orcaPort = (mockOrca.address() as { port: number }).port;

    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));

    let ownerReactedAfterPing = false;
    let ownerRepliedAfterPing = false;
    const mentionMsgTimeIso = new Date(Date.now() - 10_000).toISOString();

    const apiFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_E2E',
              displayName: 'E2E Room',
              spaceType: 'SPACE',
              lastActiveTime: new Date().toISOString(),
              spaceUri: 'https://chat.google.com/room/ROOM_E2E',
            },
          ],
        });
      }

      if (url.pathname === '/v1/spaces/ROOM_E2E/messages') {
        const filter = url.searchParams.get('filter') ?? '';
        // 30 分後プレチェック（thread.name フィルタあり）
        if (filter.includes('thread.name')) {
          if (ownerRepliedAfterPing && filter.includes('spaces/ROOM_E2E/threads/TH_REPLY')) {
            return jsonResponse({
              messages: [
                {
                  name: 'spaces/ROOM_E2E/messages/owner-reply-e2e',
                  createTime: new Date(Date.now() + 60_000).toISOString(),
                  thread: { name: 'spaces/ROOM_E2E/threads/TH_REPLY' },
                  sender: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' },
                },
              ],
            });
          }
          return jsonResponse({ messages: [] });
        }

        // ping 取得フェーズ
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_E2E/messages/msg-react-cancel',
              createTime: mentionMsgTimeIso,
              text: '@owner リアクションでキャンセルされる本文_SECRET',
              sender: { name: 'users/200', displayName: '田中', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_E2E/threads/TH_REACT' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
            {
              name: 'spaces/ROOM_E2E/messages/msg-reply-cancel',
              createTime: mentionMsgTimeIso,
              text: '@owner 返信でキャンセルされる本文_SECRET',
              sender: { name: 'users/201', displayName: '鈴木', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_E2E/threads/TH_REPLY' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
          ],
        });
      }

      if (url.pathname === '/v1/spaces/ROOM_E2E/messages/msg-react-cancel/reactions') {
        return jsonResponse({
          reactions: ownerReactedAfterPing
            ? [
                {
                  name: 'spaces/ROOM_E2E/messages/msg-react-cancel/reactions/r1',
                  user: { name: OWNER_USER_ID, type: 'HUMAN' },
                },
              ]
            : [],
        });
      }

      return jsonResponse({ reactions: [] });
    };

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'bridge-ping-e2e-token',
        DB_FILE: dbFile,
        PENDING_FILE: pendingFile,
        ORCA_WEBHOOK_URL: `http://127.0.0.1:${orcaPort}/orca`,
        GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
        GOOGLE_CHAT_WEBHOOK_HOST: '127.0.0.1',
        GOOGLE_CHAT_WEBHOOK_PORT: '0',
        GOOGLE_CHAT_WEBHOOK_PATH_SECRET: PATH_SECRET,
        GOOGLE_CHAT_WEBHOOK_BODY_TOKEN: BODY_TOKEN,
        GOOGLE_CHAT_DEBOUNCE_MS: '80',
        GOOGLE_CHAT_MAX_WAIT_MS: '250',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: tokenFile,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );

    const handle = createBridgeServer({
      config,
      logger,
      googleChatPrecheckFetch: apiFetch,
      googleChatPingFetch: apiFetch,
    });
    bridgeHandles.push(handle);

    try {
      const mainInfo = await handle.start();
      const gcStatsInit = handle.googleChatWebhook!.getStats();
      expect(gcStatsInit.pingEnabled).toBe(true);
      expect(gcStatsInit.precheckEnabled).toBe(true);

      const gcUrl = `http://127.0.0.1:${gcStatsInit.port}/webhooks/google-chat/${PATH_SECRET}`;
      const pingRes = await fetch(gcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
      });
      expect(pingRes.status).toBe(202);

      // ping 完了直後にオーナーが片方にリアクション、もう片方に返信
      ownerReactedAfterPing = true;
      ownerRepliedAfterPing = true;

      await vi.waitFor(() => {
        const s = handle.googleChatWebhook!.getStats();
        expect(s.cancelledByOwnerReply).toBe(1);
        expect(s.cancelledByOwnerReaction).toBe(1);
      }, { timeout: 3000 });

      // Orca Webhook は 1 度も呼ばれないこと（Bot 未起動キャンセル）
      expect(deliveredPayloads).toHaveLength(0);

      // /v1/health に ping/precheck 統計のみ出て機密・本文は出ないこと
      const healthRes = await fetch(`${mainInfo.url}/v1/health`, {
        headers: { authorization: 'Bearer bridge-ping-e2e-token' },
      });
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(healthText).not.toContain(ACCESS_TOKEN);
      expect(healthText).not.toContain(REFRESH_TOKEN);
      expect(healthText).not.toContain(CLIENT_SECRET);
      expect(healthText).not.toContain('リアクションでキャンセルされる本文_SECRET');
      expect(healthText).not.toContain('返信でキャンセルされる本文_SECRET');

      const healthJson = JSON.parse(healthText) as {
        stats: {
          googleChatWebhook: {
            pingEnabled: boolean;
            pingRequests: number;
            pingEnqueuedMessages: number;
            cancelledByOwnerReply: number;
            cancelledByOwnerReaction: number;
            dispatchedBatches: number;
          };
        };
      };
      expect(healthJson.stats.googleChatWebhook).toMatchObject({
        pingEnabled: true,
        pingRequests: 1,
        pingEnqueuedMessages: 2,
        cancelledByOwnerReply: 1,
        cancelledByOwnerReaction: 1,
        dispatchedBatches: 0,
      });

      const joinedLogs = logs.join('\n');
      expect(joinedLogs).not.toContain('リアクションでキャンセルされる本文_SECRET');
      expect(joinedLogs).not.toContain('返信でキャンセルされる本文_SECRET');
      expect(joinedLogs).not.toContain(ACCESS_TOKEN);
      expect(joinedLogs).not.toContain(REFRESH_TOKEN);
      expect(joinedLogs).not.toContain(CLIENT_SECRET);

      await handle.stop();
      bridgeHandles.pop();

      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const countMessages = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number };
        const countConvs = db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get() as { cnt: number };
        const countSpaces = db.prepare('SELECT COUNT(*) AS cnt FROM spaces').get() as { cnt: number };
        expect(countMessages.cnt).toBe(0);
        expect(countConvs.cnt).toBe(0);
        expect(countSpaces.cnt).toBe(0);
      } finally {
        db.close();
      }

      if (existsSync(pendingFile)) {
        const pendingJson = readFileSync(pendingFile, 'utf8');
        expect(pendingJson).not.toContain('google_chat');
        expect(pendingJson).not.toContain('msg-react-cancel');
      }
    } finally {
      await new Promise<void>((resolve) => mockOrca.close(() => resolve()));
    }
  });

  it('同時 ping の直列化・includeMentionAll=false・maxSpaces 上限・本文付き互換モード共存を検証すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'google-chat-oauth.json');
    writeTestTokenFile(tokenFile);

    const clock = new FakeClock(Date.parse('2026-12-06T03:00:00.000Z'));
    let spacesListCalls = 0;
    const scannedRooms: string[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        spacesListCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/R1',
              displayName: 'Room 1',
              spaceType: 'SPACE',
              lastActiveTime: '2026-12-06T02:59:00.000Z',
            },
            {
              name: 'spaces/R2',
              displayName: 'Room 2',
              spaceType: 'SPACE',
              lastActiveTime: '2026-12-06T02:58:00.000Z',
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/R1/messages') {
        scannedRooms.push('spaces/R1');
        return jsonResponse({
          messages: [
            {
              name: 'spaces/R1/messages/m-all-ignored',
              createTime: '2026-12-06T02:59:00.000Z',
              text: '@all 除外されるメンション',
              sender: { name: 'users/200', type: 'HUMAN' },
              annotations: [{ type: 'USER_MENTION', userMention: { type: 'MENTION_ALL' } }],
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/R2/messages') {
        scannedRooms.push('spaces/R2');
      }
      return jsonResponse({ messages: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenFile,
      fetch: mockFetch,
      clock,
    });
    const mentionFetcher = new GoogleChatMentionFetcher({
      oauthClient,
      fetch: mockFetch,
      clock,
      maxSpaces: 1, // R1 のみ（R2 は上限で除外）
      includeMentionAll: false, // @all は除外
    });

    const dispatched: GoogleChatOrcaWebhookPayload[] = [];
    const gcServer = createGoogleChatWebhookServer({
      host: '127.0.0.1',
      port: 0,
      pathSecret: PATH_SECRET,
      bodyToken: BODY_TOKEN,
      debounceMs: 60_000,
      clock,
      mentionFetcher,
      deliver: async (payload) => {
        dispatched.push(payload);
        return 'sent';
      },
    });
    gcHandles.push(gcServer);

    const info = await gcServer.start();
    const url = `${info.url}/webhooks/google-chat/${PATH_SECRET}`;

    // 3 連続同時 ping → 直列化＋再スキャン予約で spaces.list は最大 2 回に収まる
    await Promise.all([
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
      }),
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
      }),
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
      }),
    ]);

    await gcServer.whenIdle();
    expect(spacesListCalls).toBe(2);
    expect(scannedRooms.every((r) => r === 'spaces/R1')).toBe(true);
    expect(gcServer.getStats().pingEnqueuedMessages).toBe(0);

    // OAuth 有効時でも従来の本文付き JSON 互換モードは通常通り受理されること
    const compatRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: BODY_TOKEN,
        eventId: 'compat-1',
        spaceId: 'spaces/COMPAT',
        spaceName: '互換スペース',
        sender: '高橋',
        message: '従来本文付きメッセージ',
      }),
    });
    expect(compatRes.status).toBe(202);
    expect(await compatRes.json()).toMatchObject({
      ok: true,
      queued: true,
      conversationKey: 'google_chat:spaces_COMPAT:default',
    });

    clock.advanceBy(60_000);
    await gcServer.whenIdle();
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.messages[0]?.text).toBe('従来本文付きメッセージ');
  });

  it('GWS Studio 仕様通り text/plain; charset=utf-8 および Content-Type 未指定で ping が 202 Accepted で受理されること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'google-chat-oauth.json');
    writeTestTokenFile(tokenFile);

    const clock = new FakeClock(Date.parse('2026-12-06T03:00:00.000Z'));
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_TP',
              displayName: 'GWS Studio Room',
              spaceType: 'SPACE',
              lastActiveTime: '2026-12-06T02:59:50.000Z',
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_TP/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_TP/messages/m-tp-1',
              createTime: '2026-12-06T02:59:45.000Z',
              text: '@owner GWS Studio text/plain ping テスト',
              sender: { name: 'users/200', displayName: '田中', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_TP/threads/t1' },
              annotations: [
                {
                  type: 'USER_MENTION',
                  userMention: { type: 'ADD', user: { name: OWNER_USER_ID, type: 'HUMAN' } },
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({ messages: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenFile,
      fetch: mockFetch,
      clock,
    });
    const mentionFetcher = new GoogleChatMentionFetcher({
      oauthClient,
      fetch: mockFetch,
      clock,
      lookbackMs: 300_000,
    });

    const gcServer = createGoogleChatWebhookServer({
      host: '127.0.0.1',
      port: 0,
      pathSecret: PATH_SECRET,
      bodyToken: BODY_TOKEN,
      debounceMs: 60_000,
      clock,
      mentionFetcher,
    });
    gcHandles.push(gcServer);

    const info = await gcServer.start();
    const webhookUrl = `${info.url}/webhooks/google-chat/${PATH_SECRET}`;

    // 1. text/plain; charset=utf-8 で ping 送信 -> 202 Accepted
    const tpPingRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: JSON.stringify({ token: BODY_TOKEN, mode: 'ping' }),
    });
    expect(tpPingRes.status).toBe(202);
    expect(await tpPingRes.json()).toEqual({ ok: true, mode: 'ping', accepted: true });

    await gcServer.whenIdle();
    expect(gcServer.getStats()).toMatchObject({
      pingRequests: 1,
      pingEnqueuedMessages: 1,
      pendingCount: 1,
    });

    // 2. Content-Type ヘッダー未指定で ping 送信 -> 202 Accepted
    const omittedCtRes = await new Promise<{ status: number; json: unknown }>((resolve, reject) => {
      const req = httpRequest(webhookUrl, { method: 'POST' }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ token: BODY_TOKEN }));
    });
    expect(omittedCtRes.status).toBe(202);
    expect(omittedCtRes.json).toEqual({ ok: true, mode: 'ping', accepted: true });

    await gcServer.whenIdle();
    expect(gcServer.getStats().pingRequests).toBe(2);
  });
});
