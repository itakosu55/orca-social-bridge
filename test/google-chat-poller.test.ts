import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
  GoogleChatOAuthClient,
  GoogleChatPoller,
  loadBridgeConfig,
  writeGoogleChatTokenFileAtomic,
  type BridgeServerHandle,
  type GoogleChatOAuthTokenData,
} from '@orca-social-bridge/bridge-daemon';
import { verifyStandardWebhookSignature } from '@orca-social-bridge/orca-sink';

const WHSEC_SECRET = `whsec_${Buffer.from('poller-test-webhook-secret-key-32').toString('base64')}`;
const CLIENT_SECRET = 'GOCSPX-poller-secret-client-999';
const ACCESS_TOKEN = 'ya29.poller-secret-access-token-111';
const REFRESH_TOKEN = '1//0g-poller-secret-refresh-token-333';
const OWNER_USER_ID = 'users/100000000000000000001';
const OWNER_EMAIL = 'owner@example.com';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();

  constructor(initialMs = Date.parse('2026-12-06T01:00:00.000Z')) {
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

  setNow(ms: number): void {
    this.currentMs = ms;
  }
}

function makeTempDir(tempDirs: string[], prefix = 'osb-gchat-poller-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestTokenFile(
  tokenFilePath: string,
  nowMs = Date.now(),
  overrides: Partial<GoogleChatOAuthTokenData> = {},
): GoogleChatOAuthTokenData {
  const data: GoogleChatOAuthTokenData = {
    clientId: '123456-poller.apps.googleusercontent.com',
    clientSecret: CLIENT_SECRET,
    tokenUri: 'https://oauth2.googleapis.com/token',
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAtMs: nowMs + 3_600_000_000,
    scope: 'https://www.googleapis.com/auth/chat.spaces.readonly openid email',
    ownerUserId: OWNER_USER_ID,
    ownerEmail: OWNER_EMAIL,
    updatedAt: new Date(nowMs).toISOString(),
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

async function readReqBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('Google Chat 定期ポーラー: 設定・30分判定・Sliding Window・キャンセル・状態永続化・独立稼働', () => {
  const pollers: GoogleChatPoller[] = [];
  const bridgeHandles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (pollers.length > 0) {
      await pollers.pop()!.stop();
    }
    while (bridgeHandles.length > 0) {
      await bridgeHandles.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('ポーラー関連環境変数の既定値・安全下限クランプ・フォールバックを検証すること', () => {
    const dir = makeTempDir(tempDirs);
    const defCfg = loadBridgeConfig(
      { BRIDGE_TOKEN: 'tok' },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(defCfg.googleChatWebhook?.enabled).toBe(false);
    expect(defCfg.googleChatPoller?.enabled).toBe(false);
    expect(defCfg.googleChatPoller?.intervalMs).toBe(180_000);
    expect(defCfg.googleChatPoller?.windowMs).toBe(7_200_000);
    expect(defCfg.googleChatPoller?.maxSpaces).toBe(20);
    expect(defCfg.googleChatPoller?.debounceMs).toBe(1_800_000);
    expect(defCfg.googleChatPoller?.maxWaitMs).toBe(5_400_000);
    expect(defCfg.googleChatPoller?.deliverHandled).toBe(true);
    expect(defCfg.googleChatPoller?.includeMentionAll).toBe(true);
    expect(defCfg.googleChatPoller?.stateFile).toBe(
      join(dir, 'data', 'google-chat-poller-state.json'),
    );

    const customCfg = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        ORCA_WEBHOOK_URL: 'https://example.invalid/main',
        ORCA_WEBHOOK_SECRET: WHSEC_SECRET,
        GOOGLE_CHAT_POLL_ENABLED: 'true',
        GOOGLE_CHAT_POLL_INTERVAL_MS: '3000', // 10000ms 下限にクランプ
        GOOGLE_CHAT_POLL_WINDOW_MS: '3600000',
        GOOGLE_CHAT_POLL_MAX_SPACES: '7',
        GOOGLE_CHAT_POLLER_STATE_FILE: './custom/poller-state.json',
        GOOGLE_CHAT_DEBOUNCE_MS: '600000',
        GOOGLE_CHAT_MAX_WAIT_MS: '1800000',
        GOOGLE_CHAT_INCLUDE_MENTION_ALL: 'false',
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(customCfg.googleChatPoller?.enabled).toBe(true);
    expect(customCfg.googleChatPoller?.intervalMs).toBe(10_000);
    expect(customCfg.googleChatPoller?.windowMs).toBe(3_600_000);
    expect(customCfg.googleChatPoller?.maxSpaces).toBe(7);
    expect(customCfg.googleChatPoller?.stateFile).toBe(join(dir, 'custom', 'poller-state.json'));
    expect(customCfg.googleChatPoller?.debounceMs).toBe(600_000);
    expect(customCfg.googleChatPoller?.maxWaitMs).toBe(1_800_000);
    expect(customCfg.googleChatPoller?.includeMentionAll).toBe(false);
    expect(customCfg.googleChatPoller?.orcaWebhookUrl).toBe('https://example.invalid/main');
    expect(customCfg.googleChatPoller?.orcaWebhookSecret).toBe(WHSEC_SECRET);
  });

  it('30分未満のメンションはスキップし、30分経過後のポーリングで1回だけ署名付き Orca Webhook へ配送すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const stateFile = join(dir, 'poller-state.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z'); // 10:00 JST
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    const orcaRequests: Array<{ headers: Record<string, string>; rawBody: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.toString();
      if (urlStr === 'https://orca.example.invalid/webhook') {
        const hdrs: Record<string, string> = {};
        new Headers(init?.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
        orcaRequests.push({
          headers: hdrs,
          rawBody: typeof init?.body === 'string' ? init.body : '',
        });
        return jsonResponse({ ok: true }, 200);
      }

      const url = new URL(urlStr);
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM1',
              displayName: '開発スペース',
              spaceType: 'SPACE',
              lastActiveTime: '2026-12-06T01:00:00.000Z',
              spaceUri: 'https://chat.google.com/room/ROOM1',
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM1/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM1/messages/m1',
              createTime: '2026-12-06T01:00:00.000Z',
              text: '@owner 進捗いかがでしょうか？',
              sender: {
                name: 'users/200',
                displayName: '佐藤',
                email: 'sato@example.com',
                type: 'HUMAN',
              },
              thread: { name: 'spaces/ROOM1/threads/th1' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM1/messages/m1/reactions') {
        return jsonResponse({ reactions: [] });
      }
      return jsonResponse({}, 404);
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller = new GoogleChatPoller({
      oauthClient,
      orcaWebhookUrl: 'https://orca.example.invalid/webhook',
      orcaWebhookSecret: WHSEC_SECRET,
      pollIntervalMs: 180_000,
      debounceMs: 1_800_000,
      maxWaitMs: 7_200_000,
      pollWindowMs: 7_200_000,
      stateFilePath: stateFile,
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller);

    // 10:15 -> 15分経過ではスキップ
    clock.setNow(t0 + 15 * 60_000);
    const res1 = await poller.pollOnce();
    expect(res1.dispatchedBatches).toBe(0);
    expect(orcaRequests).toHaveLength(0);

    // 10:30 -> 30分経過で1回だけ署名付き配送
    clock.setNow(t0 + 30 * 60_000);
    const res2 = await poller.pollOnce();
    expect(res2.dispatchedBatches).toBe(1);
    expect(orcaRequests).toHaveLength(1);

    const verified = verifyStandardWebhookSignature({
      secret: WHSEC_SECRET,
      headers: orcaRequests[0]!.headers,
      rawBody: orcaRequests[0]!.rawBody,
      nowSec: Math.floor(clock.now() / 1000),
    });
    expect(verified.ok).toBe(true);

    const payload = JSON.parse(orcaRequests[0]!.rawBody) as GoogleChatOrcaWebhookPayload;
    expect(payload.platform).toBe('google_chat');
    expect(payload.reason).toBe('mention');
    expect(payload.scope).toBe('mention');
    expect(payload.space).toEqual({ id: 'spaces/ROOM1', name: '開発スペース' });
    expect(payload.threadId).toBe('spaces/ROOM1/threads/th1');
    expect(payload.jumpUrl).toBe('https://chat.google.com/room/ROOM1');
    expect(payload.messages).toHaveLength(1);
    expect(payload.messages[0]!.eventId).toBe('spaces/ROOM1/messages/m1');
    expect(payload.messages[0]!.text).toBe('@owner 進捗いかがでしょうか？');
    expect(payload.timing.elapsedMs).toBe(1_800_000);

    // 10:33 -> 次回ポーリングでは重複配送しない
    clock.setNow(t0 + 33 * 60_000);
    const res3 = await poller.pollOnce();
    expect(res3.dispatchedBatches).toBe(0);
    expect(orcaRequests).toHaveLength(1);
  });

  it('同一スレッド連投時は Sliding Window で待機延長し 2 件まとめて 1 バッチ配送し、maxWaitMs 上限でも発火すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z'); // 10:00 JST
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    const burstMessages: Array<{ name: string; createTime: string; text: string }> = [
      {
        name: 'spaces/ROOM_SW/messages/m1',
        createTime: new Date(t0).toISOString(), // 10:00
        text: '@owner 連投1件目',
      },
      {
        name: 'spaces/ROOM_SW/messages/m2',
        createTime: new Date(t0 + 15 * 60_000).toISOString(), // 10:15
        text: '@owner 連投2件目',
      },
    ];

    const delivered: GoogleChatOrcaWebhookPayload[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_SW',
              displayName: 'SW部屋',
              spaceType: 'SPACE',
              lastActiveTime: new Date(clock.now()).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_SW/messages') {
        return jsonResponse({
          messages: burstMessages.map((m) => ({
            name: m.name,
            createTime: m.createTime,
            text: m.text,
            sender: { name: 'users/201', displayName: '田中', type: 'HUMAN' },
            thread: { name: 'spaces/ROOM_SW/threads/th_sw' },
            annotations: [
              { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
            ],
          })),
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      maxWaitMs: 7_200_000,
      pollWindowMs: 10_800_000,
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller);

    // 10:35 -> 1件目からは35分だが2件目から20分なので送らない
    clock.setNow(t0 + 35 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(0);

    // 10:45 -> 2件目から30分経過で2件まとめて1バッチ配送
    clock.setNow(t0 + 45 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.messages.map((m) => m.eventId)).toEqual([
      'spaces/ROOM_SW/messages/m1',
      'spaces/ROOM_SW/messages/m2',
    ]);

    // maxWaitMs 上限検証: 別スレッド・連投が続いても maxWaitMs(2h) 到達で強制発火
    const tMax0 = t0 + 3 * 3_600_000;
    const maxWaitMessages = [
      { name: 'spaces/ROOM_SW/messages/mw1', createTime: new Date(tMax0).toISOString(), text: '@owner mw1' },
      {
        name: 'spaces/ROOM_SW/messages/mw2',
        createTime: new Date(tMax0 + 25 * 60_000).toISOString(),
        text: '@owner mw2',
      },
      {
        name: 'spaces/ROOM_SW/messages/mw3',
        createTime: new Date(tMax0 + 50 * 60_000).toISOString(),
        text: '@owner mw3',
      },
      {
        name: 'spaces/ROOM_SW/messages/mw4',
        createTime: new Date(tMax0 + 75 * 60_000).toISOString(),
        text: '@owner mw4',
      },
      {
        name: 'spaces/ROOM_SW/messages/mw5',
        createTime: new Date(tMax0 + 100 * 60_000).toISOString(),
        text: '@owner mw5',
      },
      {
        name: 'spaces/ROOM_SW/messages/mw6',
        createTime: new Date(tMax0 + 115 * 60_000).toISOString(),
        text: '@owner mw6',
      },
    ];
    burstMessages.push(...maxWaitMessages);
    // thread を別にして判定させるため fetch を差し替えず、別スレッド用メッセージを追加すると同じ thread 扱いになるため別 poller で maxWait を確認
    const pollerMax = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      maxWaitMs: 7_200_000,
      pollWindowMs: 10_800_000,
      fetch: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.toString());
        if (url.pathname === '/v1/spaces') {
          return jsonResponse({
            spaces: [
              {
                name: 'spaces/ROOM_MAX',
                displayName: 'MAX部屋',
                spaceType: 'SPACE',
                lastActiveTime: new Date(clock.now()).toISOString(),
              },
            ],
          });
        }
        if (url.pathname === '/v1/spaces/ROOM_MAX/messages') {
          return jsonResponse({
            messages: maxWaitMessages.map((m) => ({
              name: m.name,
              createTime: m.createTime,
              text: m.text,
              sender: { name: 'users/201', displayName: '田中', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_MAX/threads/th_max' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            })),
          });
        }
        return jsonResponse({ reactions: [] });
      },
      clock,
    });
    pollers.push(pollerMax);

    // 119分時点: lastTargetMs(115分) から4分、firstTargetMs から119分 -> 未発火
    clock.setNow(tMax0 + 119 * 60_000);
    await pollerMax.pollOnce();
    expect(delivered).toHaveLength(1);

    // 120分時点: firstTargetMs から maxWaitMs(120分) 到達 -> 発火
    clock.setNow(tMax0 + 120 * 60_000);
    await pollerMax.pollOnce();
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.messages).toHaveLength(6);
  });

  it('メンション後のオーナー返信でスキップし、「メンション1 → オーナー返信 → 追加メンション2」と別スレッド返信を正しく分離判定すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    const delivered: GoogleChatOrcaWebhookPayload[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_R',
              displayName: '返信テスト部屋',
              spaceType: 'SPACE',
              lastActiveTime: new Date(clock.now()).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_R/messages') {
        return jsonResponse({
          messages: [
            // Thread 1: メンション1 -> オーナー返信 -> 追加メンション2
            {
              name: 'spaces/ROOM_R/messages/t1_m1',
              createTime: new Date(t0).toISOString(),
              text: '@owner 1件目の相談です',
              sender: { name: 'users/202', displayName: '高橋', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_R/threads/th_1' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
            {
              name: 'spaces/ROOM_R/messages/t1_owner',
              createTime: new Date(t0 + 5 * 60_000).toISOString(),
              text: '確認しました！',
              sender: {
                name: OWNER_USER_ID,
                displayName: 'Owner',
                email: OWNER_EMAIL,
                type: 'HUMAN',
              },
              thread: { name: 'spaces/ROOM_R/threads/th_1' },
            },
            {
              name: 'spaces/ROOM_R/messages/t1_m2',
              createTime: new Date(t0 + 10 * 60_000).toISOString(),
              text: '@owner 追加でこちらもお願いします',
              sender: { name: 'users/202', displayName: '高橋', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_R/threads/th_1' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
            // Thread 2: 全件オーナー返信済み -> Bot 未起動で完全スキップ
            {
              name: 'spaces/ROOM_R/messages/t2_m1',
              createTime: new Date(t0).toISOString(),
              text: '@owner 別件',
              sender: { name: 'users/203', displayName: '伊藤', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_R/threads/th_2' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
            {
              name: 'spaces/ROOM_R/messages/t2_owner',
              createTime: new Date(t0 + 2 * 60_000).toISOString(),
              text: '対応済みです',
              sender: { name: OWNER_USER_ID, type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_R/threads/th_2' },
            },
            // Thread 3: 別スレッドのオーナー返信ではキャンセルされない
            {
              name: 'spaces/ROOM_R/messages/t3_m1',
              createTime: new Date(t0).toISOString(),
              text: '@owner 別スレッドから失礼します',
              sender: { name: 'users/204', displayName: '渡辺', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_R/threads/th_3' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
          ],
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      pollWindowMs: 7_200_000,
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller);

    // 10:35: th_3 は unreplied で配送、th_2 は owner_replied（t2_owner 同梱）で配送、th_1 は t1_m2(10:10) から 25 分なので待機中
    clock.setNow(t0 + 35 * 60_000);
    const res1 = await poller.pollOnce();
    expect(res1.skippedByOwnerReply).toBe(0);
    expect(res1.handledByOwnerReply).toBe(1);
    expect(res1.dispatchedBatches).toBe(2);
    expect(delivered).toHaveLength(2);
    const th3Hook = delivered.find((p) => p.threadId === 'spaces/ROOM_R/threads/th_3')!;
    expect(th3Hook.handlingStatus).toBe('unreplied');
    expect(th3Hook.handling.requiresReplyDraft).toBe(true);
    const th2Hook = delivered.find((p) => p.threadId === 'spaces/ROOM_R/threads/th_2')!;
    expect(th2Hook.handlingStatus).toBe('owner_replied');
    expect(th2Hook.handling).toMatchObject({
      status: 'owner_replied',
      requiresReplyDraft: false,
      ownerReplied: true,
    });
    expect(th2Hook.messages.map((m) => ({ id: m.eventId, isSelf: m.isSelf }))).toEqual([
      { id: 'spaces/ROOM_R/messages/t2_m1', isSelf: false },
      { id: 'spaces/ROOM_R/messages/t2_owner', isSelf: true },
    ]);

    // 10:40: th_1 は t1_m2(10:10) が t1_owner(10:05) より後のため unreplied として全経緯 (t1_m1, t1_owner, t1_m2) を配送
    clock.setNow(t0 + 40 * 60_000);
    const res2 = await poller.pollOnce();
    expect(res2.dispatchedBatches).toBe(1);
    expect(delivered).toHaveLength(3);
    const th1Hook = delivered[2]!;
    expect(th1Hook.threadId).toBe('spaces/ROOM_R/threads/th_1');
    expect(th1Hook.handlingStatus).toBe('unreplied');
    expect(th1Hook.handling.requiresReplyDraft).toBe(true);
    expect(th1Hook.messages.map((m) => ({ id: m.eventId, isSelf: m.isSelf }))).toEqual([
      { id: 'spaces/ROOM_R/messages/t1_m1', isSelf: false },
      { id: 'spaces/ROOM_R/messages/t1_owner', isSelf: true },
      { id: 'spaces/ROOM_R/messages/t1_m2', isSelf: false },
    ]);
  });

  it('30分経過時の reactions.list でオーナーリアクションがあれば owner_reacted で配送し、API エラー時はフェイルオープン unreplied で配送すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));
    const reactionCalls: string[] = [];
    const delivered: GoogleChatOrcaWebhookPayload[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_RX',
              displayName: 'リアクション部屋',
              spaceType: 'SPACE',
              lastActiveTime: new Date(clock.now()).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_RX/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_RX/messages/rx_skip',
              createTime: new Date(t0).toISOString(),
              text: '@owner リアクションで対応済み',
              sender: { name: 'users/301', displayName: 'A', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_RX/threads/th_skip' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
            {
              name: 'spaces/ROOM_RX/messages/rx_err',
              createTime: new Date(t0).toISOString(),
              text: '@owner API障害フェイルオープン',
              sender: { name: 'users/302', displayName: 'B', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_RX/threads/th_err' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_RX/messages/rx_skip/reactions') {
        reactionCalls.push('rx_skip');
        return jsonResponse({
          reactions: [
            {
              name: 'spaces/ROOM_RX/messages/rx_skip/reactions/r1',
              user: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' },
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_RX/messages/rx_err/reactions') {
        reactionCalls.push('rx_err');
        return jsonResponse({ error: 'internal' }, 500);
      }
      return jsonResponse({}, 404);
    };

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenFile,
      clock,
      fetch: mockFetch,
      logger,
    });
    const poller = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      pollWindowMs: 7_200_000,
      fetch: mockFetch,
      clock,
      logger,
    });
    pollers.push(poller);

    // 30分未満は reactions.list を呼ばない
    clock.setNow(t0 + 10 * 60_000);
    await poller.pollOnce();
    expect(reactionCalls).toHaveLength(0);

    // 30分経過後: rx_skip は owner_reacted、rx_err は 500 エラーでもフェイルオープン unreplied で配送
    clock.setNow(t0 + 30 * 60_000);
    const res = await poller.pollOnce();
    expect(reactionCalls).toEqual(['rx_skip', 'rx_err']);
    expect(res.skippedByOwnerReaction).toBe(0);
    expect(res.handledByOwnerReaction).toBe(1);
    expect(res.dispatchedBatches).toBe(2);
    expect(delivered).toHaveLength(2);
    const reactedHook = delivered.find((p) => p.threadId === 'spaces/ROOM_RX/threads/th_skip')!;
    expect(reactedHook.handlingStatus).toBe('owner_reacted');
    expect(reactedHook.handling).toMatchObject({
      status: 'owner_reacted',
      requiresReplyDraft: false,
      ownerReacted: true,
    });
    const errHook = delivered.find((p) => p.threadId === 'spaces/ROOM_RX/threads/th_err')!;
    expect(errHook.handlingStatus).toBe('unreplied');
    expect(errHook.handling.requiresReplyDraft).toBe(true);

    // 次回ポーリングで配送済みメッセージが再判定されないこと
    clock.setNow(t0 + 33 * 60_000);
    const res2 = await poller.pollOnce();
    expect(res2.dispatchedBatches).toBe(0);
    expect(delivered).toHaveLength(2);
  });

  it('DM (DIRECT_MESSAGE) の他人発メッセージが30分後に reason="dm" で配送され、Bot・空本文・他者メンションは無視されること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    const delivered: GoogleChatOrcaWebhookPayload[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/DM_1',
              displayName: 'DM with Bob',
              spaceType: 'DIRECT_MESSAGE',
              lastActiveTime: new Date(t0).toISOString(),
              spaceUri: 'https://chat.google.com/dm/DM_1',
            },
            {
              name: 'spaces/ROOM_OTHER',
              displayName: '雑談',
              spaceType: 'SPACE',
              lastActiveTime: new Date(t0).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/DM_1/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/DM_1/messages/dm1',
              createTime: new Date(t0).toISOString(),
              text: 'お疲れさまです、少しご相談があります',
              sender: {
                name: 'users/401',
                displayName: 'Bob',
                email: 'bob@example.com',
                type: 'HUMAN',
              },
            },
            {
              name: 'spaces/DM_1/messages/dm_bot',
              createTime: new Date(t0).toISOString(),
              text: 'Bot notice',
              sender: { name: 'users/bot1', displayName: 'Bot', type: 'BOT' },
            },
            {
              name: 'spaces/DM_1/messages/dm_empty',
              createTime: new Date(t0).toISOString(),
              text: '   ',
              sender: { name: 'users/401', displayName: 'Bob', type: 'HUMAN' },
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_OTHER/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_OTHER/messages/other1',
              createTime: new Date(t0).toISOString(),
              text: '@charlie これ見て',
              sender: { name: 'users/402', displayName: 'Alice', type: 'HUMAN' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: 'users/999' } } },
              ],
            },
            {
              name: 'spaces/ROOM_OTHER/messages/all1',
              createTime: new Date(t0).toISOString(),
              text: '@all 全体連絡です',
              sender: { name: 'users/402', displayName: 'Alice', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_OTHER/threads/th_all' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'MENTION_ALL' } },
              ],
            },
          ],
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      pollWindowMs: 7_200_000,
      includeMentionAll: true,
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller);

    clock.setNow(t0 + 30 * 60_000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(2);

    const dmPayload = delivered.find((p) => p.space.id === 'spaces/DM_1');
    expect(dmPayload).toBeDefined();
    expect(dmPayload!.reason).toBe('dm');
    expect(dmPayload!.scope).toBe('dm');
    expect(dmPayload!.threadId).toBeNull();
    expect(dmPayload!.conversationKey).toBe('google_chat:spaces_DM_1:default');
    expect(dmPayload!.messages).toHaveLength(1);
    expect(dmPayload!.messages[0]!.senderName).toBe('Bob');

    const allPayload = delivered.find((p) => p.space.id === 'spaces/ROOM_OTHER');
    expect(allPayload).toBeDefined();
    expect(allPayload!.reason).toBe('mention');
    expect(allPayload!.messages).toHaveLength(1);
    expect(allPayload!.messages[0]!.eventId).toBe('spaces/ROOM_OTHER/messages/all1');
  });

  it('再起動後も状態ファイルから重複配送を抑止し、0o600 権限・本文非保存・配送失敗時リトライを守ること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const stateFile = join(dir, 'google-chat-poller-state.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    const secretMessageText = '@owner 極秘メッセージ本文_DO_NOT_PERSIST';
    let shouldFailDelivery = true;
    const delivered: GoogleChatOrcaWebhookPayload[] = [];

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_P',
              displayName: '秘密のスペース名_DO_NOT_PERSIST',
              spaceType: 'SPACE',
              lastActiveTime: new Date(t0).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_P/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_P/messages/m_persist',
              createTime: new Date(t0).toISOString(),
              text: secretMessageText,
              sender: {
                name: 'users/501',
                displayName: '秘密送信者_DO_NOT_PERSIST',
                email: 'secret-sender@example.com',
                type: 'HUMAN',
              },
              thread: { name: 'spaces/ROOM_P/threads/th_p' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
          ],
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller1 = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        if (shouldFailDelivery) {
          return 'failed';
        }
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      pollWindowMs: 7_200_000,
      stateFilePath: stateFile,
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller1);

    // 1. 配送失敗時は状態ファイルに保存されず次回再試行可能
    clock.setNow(t0 + 30 * 60_000);
    const failRes = await poller1.pollOnce();
    expect(failRes.errors).toBe(1);
    expect(failRes.dispatchedBatches).toBe(0);
    expect(existsSync(stateFile)).toBe(false);

    // 2. 次回ポーリングで配送成功し、状態ファイルが 0o600 で保存される
    shouldFailDelivery = false;
    clock.setNow(t0 + 33 * 60_000);
    const okRes = await poller1.pollOnce();
    expect(okRes.dispatchedBatches).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(existsSync(stateFile)).toBe(true);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);

    const stateContent = readFileSync(stateFile, 'utf8');
    expect(stateContent).toContain('spaces/ROOM_P/messages/m_persist');
    expect(stateContent).not.toContain(secretMessageText);
    expect(stateContent).not.toContain('秘密送信者_DO_NOT_PERSIST');
    expect(stateContent).not.toContain('secret-sender@example.com');
    expect(stateContent).not.toContain('秘密のスペース名_DO_NOT_PERSIST');

    await poller1.stop();
    pollers.pop();

    // 3. 別インスタンス再起動後も重複配送されない
    const poller2 = new GoogleChatPoller({
      oauthClient,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      debounceMs: 1_800_000,
      pollWindowMs: 7_200_000,
      stateFilePath: stateFile,
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller2);

    clock.setNow(t0 + 36 * 60_000);
    const restartRes = await poller2.pollOnce();
    expect(restartRes.dispatchedBatches).toBe(0);
    expect(delivered).toHaveLength(1);
  });

  it('多重実行防止（実行中スキップ）と start/stop 定期スケジュールが正しく動作すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'oauth.json');
    const t0 = Date.parse('2026-12-06T01:00:00.000Z');
    const clock = new FakeClock(t0);
    writeTestTokenFile(tokenFile, t0);

    let spacesCalls = 0;
    let releaseSpaces!: () => void;
    let blockSpaces = true;

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        spacesCalls += 1;
        if (blockSpaces) {
          await new Promise<void>((resolve) => {
            releaseSpaces = resolve;
          });
        }
        return jsonResponse({ spaces: [] });
      }
      return jsonResponse({}, 404);
    };

    const oauthClient = new GoogleChatOAuthClient({ tokenFilePath: tokenFile, clock, fetch: mockFetch });
    const poller = new GoogleChatPoller({
      oauthClient,
      pollIntervalMs: 100, // コンストラクタ DI でテスト時は小さくできる
      fetch: mockFetch,
      clock,
    });
    pollers.push(poller);

    const p1 = poller.pollOnce();
    await vi.waitFor(() => expect(spacesCalls).toBe(1));

    const p2 = await poller.pollOnce();
    expect(p2.executed).toBe(false);
    expect(p2.skippedBecauseBusy).toBe(true);
    expect(spacesCalls).toBe(1);

    releaseSpaces();
    const r1 = await p1;
    expect(r1.executed).toBe(true);

    // start/stop 定期スケジュール検証
    blockSpaces = false;
    poller.start();
    await poller.whenIdle();
    expect(spacesCalls).toBe(2);

    clock.advanceBy(100);
    await poller.whenIdle();
    expect(spacesCalls).toBe(3);

    await poller.stop();
    clock.advanceBy(500);
    await poller.whenIdle();
    expect(spacesCalls).toBe(3);
  });

  it('GOOGLE_CHAT_WEBHOOK_ENABLED=false かつ GOOGLE_CHAT_POLL_ENABLED=true で外部ポートを開かず稼働し、SQLite・pending.json 非書込と /v1/health 非機密統計を保つこと', async () => {
    const dir = makeTempDir(tempDirs);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');
    const tokenFile = join(dir, 'oauth.json');
    const stateFile = join(dir, 'poller-state.json');

    const nowMs = Date.now();
    writeTestTokenFile(tokenFile, nowMs);

    const deliveredRequests: Array<{
      headers: Record<string, string>;
      rawBody: string;
      body: GoogleChatOrcaWebhookPayload;
    }> = [];
    const mockOrca = createServer(async (req, res) => {
      const rawBody = await readReqBody(req);
      const hdrs: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') hdrs[k.toLowerCase()] = v;
      }
      deliveredRequests.push({
        headers: hdrs,
        rawBody,
        body: JSON.parse(rawBody) as GoogleChatOrcaWebhookPayload,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    await new Promise<void>((resolve) => mockOrca.listen(0, '127.0.0.1', () => resolve()));
    const orcaPort = (mockOrca.address() as { port: number }).port;

    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));
    const secretBodyText = '@owner 独立ポーリングE2E本文_SECRET';

    const apiFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname === '/v1/spaces') {
        return jsonResponse({
          spaces: [
            {
              name: 'spaces/ROOM_IND',
              displayName: '独立稼働テスト',
              spaceType: 'SPACE',
              lastActiveTime: new Date(nowMs - 35 * 60_000).toISOString(),
            },
          ],
        });
      }
      if (url.pathname === '/v1/spaces/ROOM_IND/messages') {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_IND/messages/ind1',
              createTime: new Date(nowMs - 35 * 60_000).toISOString(),
              text: secretBodyText,
              sender: { name: 'users/601', displayName: '中村', type: 'HUMAN' },
              thread: { name: 'spaces/ROOM_IND/threads/th_ind' },
              annotations: [
                { type: 'USER_MENTION', userMention: { type: 'ADD', user: { name: OWNER_USER_ID } } },
              ],
            },
          ],
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'bridge-poller-e2e-token',
        DB_FILE: dbFile,
        PENDING_FILE: pendingFile,
        ORCA_WEBHOOK_URL: `http://127.0.0.1:${orcaPort}/orca`,
        ORCA_WEBHOOK_SECRET: WHSEC_SECRET,
        GOOGLE_CHAT_WEBHOOK_ENABLED: 'false',
        GOOGLE_CHAT_POLL_ENABLED: 'true',
        GOOGLE_CHAT_POLL_INTERVAL_MS: '180000',
        GOOGLE_CHAT_POLL_WINDOW_MS: '7200000',
        GOOGLE_CHAT_POLL_MAX_SPACES: '20',
        GOOGLE_CHAT_POLLER_STATE_FILE: stateFile,
        GOOGLE_CHAT_DEBOUNCE_MS: '1800000',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: tokenFile,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );

    const handle = createBridgeServer({
      config,
      logger,
      googleChatPollerFetch: apiFetch,
    });
    bridgeHandles.push(handle);

    try {
      const mainInfo = await handle.start();
      expect(handle.googleChatWebhook).toBeNull();
      expect(handle.googleChatPoller).not.toBeNull();

      await vi.waitFor(() => {
        expect(deliveredRequests).toHaveLength(1);
      }, { timeout: 3000 });

      expect(deliveredRequests[0]!.body.platform).toBe('google_chat');
      expect(deliveredRequests[0]!.body.messages[0]!.text).toBe(secretBodyText);
      const sigOk = verifyStandardWebhookSignature({
        secret: WHSEC_SECRET,
        headers: deliveredRequests[0]!.headers,
        rawBody: deliveredRequests[0]!.rawBody,
      });
      expect(sigOk.ok).toBe(true);

      const healthRes = await fetch(`${mainInfo.url}/v1/health`, {
        headers: { authorization: 'Bearer bridge-poller-e2e-token' },
      });
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(healthText).not.toContain(ACCESS_TOKEN);
      expect(healthText).not.toContain(REFRESH_TOKEN);
      expect(healthText).not.toContain(CLIENT_SECRET);
      expect(healthText).not.toContain(WHSEC_SECRET);
      expect(healthText).not.toContain(secretBodyText);

      const healthJson = JSON.parse(healthText) as {
        stats: {
          googleChatWebhook: { enabled: boolean };
          googleChatPoller: {
            enabled: boolean;
            intervalMs: number;
            debounceMs: number;
            windowMs: number;
            pollCycles: number;
            activeSpacesScanned: number;
            dispatchedBatches: number;
            skippedByOwnerReply: number;
            skippedByOwnerReaction: number;
            errors: number;
            lastPollAt: string | null;
          };
        };
      };
      expect(healthJson.stats.googleChatWebhook.enabled).toBe(false);
      expect(healthJson.stats.googleChatPoller).toMatchObject({
        enabled: true,
        intervalMs: 180_000,
        debounceMs: 1_800_000,
        windowMs: 7_200_000,
        pollCycles: 1,
        activeSpacesScanned: 1,
        dispatchedBatches: 1,
        skippedByOwnerReply: 0,
        skippedByOwnerReaction: 0,
        errors: 0,
      });
      expect(typeof healthJson.stats.googleChatPoller.lastPollAt).toBe('string');

      const joinedLogs = logs.join('\n');
      expect(joinedLogs).not.toContain(secretBodyText);
      expect(joinedLogs).not.toContain(ACCESS_TOKEN);
      expect(joinedLogs).not.toContain(REFRESH_TOKEN);
      expect(joinedLogs).not.toContain(CLIENT_SECRET);
      expect(joinedLogs).not.toContain(WHSEC_SECRET);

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
        expect(pendingJson).not.toContain('ind1');
      }
    } finally {
      await new Promise<void>((resolve) => mockOrca.close(() => resolve()));
    }
  });

  it('GOOGLE_CHAT_POLL_ENABLED=true で OAuth トークンファイル未存在時もクラッシュせず警告ログとエラー計上で安全停止できること', async () => {
    const dir = makeTempDir(tempDirs);
    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));
    const missingTokenFile = join(dir, 'missing-oauth.json');

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'bridge-missing-oauth-token',
        DB_FILE: join(dir, 'bridge.sqlite'),
        PENDING_FILE: join(dir, 'pending.json'),
        GOOGLE_CHAT_WEBHOOK_ENABLED: 'false',
        GOOGLE_CHAT_POLL_ENABLED: 'true',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: missingTokenFile,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );

    const handle = createBridgeServer({ config, logger });
    bridgeHandles.push(handle);
    const mainInfo = await handle.start();

    await handle.googleChatPoller!.whenIdle();
    const stats = handle.googleChatPoller!.getStats();
    expect(stats.enabled).toBe(true);
    expect(stats.errors).toBeGreaterThanOrEqual(1);
    expect(logs.some((l) => l.includes('[WARN]') && l.includes('OAuth トークンファイル'))).toBe(true);

    const healthRes = await fetch(`${mainInfo.url}/v1/health`, {
      headers: { authorization: 'Bearer bridge-missing-oauth-token' },
    });
    expect(healthRes.status).toBe(200);
  });
});
