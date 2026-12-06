import { createServer } from 'node:http';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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
  buildGoogleChatAuthUrl,
  createBridgeServer,
  createPkcePair,
  exchangeGoogleChatAuthCode,
  GoogleChatOAuthClient,
  GoogleChatPendingQueue,
  GoogleChatReplyChecker,
  loadBridgeConfig,
  loadGoogleOAuthClientCredentials,
  normalizeGoogleChatPayload,
  parseGoogleOAuthClientCredentials,
  runGoogleChatInteractiveOAuth,
  writeGoogleChatTokenFileAtomic,
  type BridgeServerHandle,
  type GoogleChatOAuthTokenData,
} from '@orca-social-bridge/bridge-daemon';

const PATH_SECRET = 'gchat-precheck-path-secret-0123456789';
const BODY_TOKEN = 'gchat-precheck-body-token-fedcba987654';
const CLIENT_SECRET = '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9';
const ACCESS_TOKEN = 'ya29.super-secret-access-token-111';
const NEW_ACCESS_TOKEN = 'ya29.refreshed-access-token-222';
const REFRESH_TOKEN = '1//0g-super-secret-refresh-token-333';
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
}

function makeTempDir(tempDirs: string[], prefix = 'osb-gchat-precheck-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTestTokenFile(
  tokenFilePath: string,
  overrides: Partial<GoogleChatOAuthTokenData> = {},
): GoogleChatOAuthTokenData {
  const data: GoogleChatOAuthTokenData = {
    clientId: '123456-test.apps.googleusercontent.com',
    clientSecret: CLIENT_SECRET,
    tokenUri: 'https://oauth2.googleapis.com/token',
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAtMs: Date.now() + 3_600_000,
    scope: 'https://www.googleapis.com/auth/chat.spaces.readonly openid email',
    ownerUserId: OWNER_USER_ID,
    ownerEmail: OWNER_EMAIL,
    updatedAt: '2026-12-06T01:00:00.000Z',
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

describe('Google Chat Precheck: 環境変数設定と OAuth クライアント', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('GOOGLE_CHAT_PRECHECK_ENABLED の auto 判定（トークン存在）と明示上書きを検証すること', () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'google-chat-oauth.json');

    // トークン未存在 + 未設定 -> false
    const cfgNoToken = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: tokenFile,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(cfgNoToken.googleChatWebhook?.precheckEnabled).toBe(false);
    expect(cfgNoToken.googleChatWebhook?.oauthTokenFile).toBe(tokenFile);

    // トークン存在 + 未設定(auto) -> true
    writeTestTokenFile(tokenFile);
    const cfgWithToken = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: tokenFile,
        GOOGLE_CHAT_OWNER_USER_ID: OWNER_USER_ID,
        GOOGLE_CHAT_OWNER_EMAIL: OWNER_EMAIL,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(cfgWithToken.googleChatWebhook?.precheckEnabled).toBe(true);
    expect(cfgWithToken.googleChatWebhook?.ownerUserId).toBe(OWNER_USER_ID);
    expect(cfgWithToken.googleChatWebhook?.ownerEmail).toBe(OWNER_EMAIL);

    // トークン存在 + 明示 false -> false
    const cfgDisabled = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: tokenFile,
        GOOGLE_CHAT_PRECHECK_ENABLED: 'false',
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(cfgDisabled.googleChatWebhook?.precheckEnabled).toBe(false);
  });

  it('Desktop OAuth JSON 解析・PKCE URL 生成・トークン交換・期限切れ自動リフレッシュ・0o600 保存・同時呼び出し重複抑止を検証すること', async () => {
    const dir = makeTempDir(tempDirs);
    const clientFile = join(dir, 'client_secret.json');
    const tokenFile = join(dir, 'data', 'google-chat-oauth.json');

    writeFileSync(
      clientFile,
      JSON.stringify({
        installed: {
          client_id: '123456-desktop.apps.googleusercontent.com',
          client_secret: CLIENT_SECRET,
          auth_uri: 'https://accounts.google.com/o/oauth2/auth',
          token_uri: 'https://oauth2.googleapis.com/token',
        },
      }),
      'utf8',
    );

    const creds = loadGoogleOAuthClientCredentials({ clientFilePath: clientFile });
    expect(creds.clientId).toBe('123456-desktop.apps.googleusercontent.com');
    expect(creds.clientSecret).toBe(CLIENT_SECRET);

    // 不正クライアント JSON でも client_secret を漏洩しないこと
    expect(() => parseGoogleOAuthClientCredentials({ installed: { client_secret: CLIENT_SECRET } })).toThrow(
      /client_id/,
    );
    try {
      parseGoogleOAuthClientCredentials({ installed: { client_secret: CLIENT_SECRET } });
    } catch (err) {
      expect(err instanceof Error ? err.message : String(err)).not.toContain(CLIENT_SECRET);
    }

    const pkce = createPkcePair();
    const authUrl = new URL(
      buildGoogleChatAuthUrl({
        client: creds,
        redirectUri: 'http://127.0.0.1:49999/oauth2callback',
        state: 'state-xyz',
        codeChallenge: pkce.codeChallenge,
      }),
    );
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('access_type')).toBe('offline');
    expect(authUrl.searchParams.get('prompt')).toBe('consent');
    expect(authUrl.searchParams.get('scope')).toContain('chat.messages.readonly');
    expect(authUrl.searchParams.get('scope')).toContain('chat.messages.reactions.readonly');

    const clock = new FakeClock(Date.parse('2026-12-06T01:00:00.000Z'));
    const exchangedFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/token')) {
        return jsonResponse({
          access_token: ACCESS_TOKEN,
          refresh_token: REFRESH_TOKEN,
          expires_in: 3600,
          scope: 'openid email',
        });
      }
      return jsonResponse({
        sub: '100000000000000000001',
        email: OWNER_EMAIL,
      });
    };

    const exchanged = await exchangeGoogleChatAuthCode({
      client: creds,
      code: 'auth-code-123',
      redirectUri: 'http://127.0.0.1:49999/oauth2callback',
      codeVerifier: pkce.codeVerifier,
      fetch: exchangedFetch,
      clock,
    });
    expect(exchanged.ownerUserId).toBe(OWNER_USER_ID);
    expect(exchanged.ownerEmail).toBe(OWNER_EMAIL);
    expect(exchanged.expiresAtMs).toBe(clock.now() + 3600 * 1000);

    // 期限切れ 60 秒前に差し掛かったトークンを原子的に 0o600 で保存
    writeGoogleChatTokenFileAtomic(tokenFile, {
      ...exchanged,
      expiresAtMs: clock.now() + 30_000, // 残り 30 秒 (< 60 秒マージン)
    });
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);

    let refreshCallCount = 0;
    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));
    const refreshFetch: typeof fetch = async (_input, init) => {
      refreshCallCount += 1;
      const bodyStr = String(init?.body ?? '');
      expect(bodyStr).toContain('grant_type=refresh_token');
      // 少し遅延させて同時呼び出しが重複しないことを検証
      await new Promise((r) => setTimeout(r, 25));
      return jsonResponse({
        access_token: NEW_ACCESS_TOKEN,
        expires_in: 3600,
      });
    };

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenFile,
      fetch: refreshFetch,
      clock,
      logger,
    });

    const [r1, r2, r3] = await Promise.all([
      oauthClient.getAccessToken(),
      oauthClient.getAccessToken(),
      oauthClient.getAccessToken(),
    ]);
    expect(refreshCallCount).toBe(1);
    expect(r1.accessToken).toBe(NEW_ACCESS_TOKEN);
    expect(r2.accessToken).toBe(NEW_ACCESS_TOKEN);
    expect(r3.accessToken).toBe(NEW_ACCESS_TOKEN);

    // ファイルにも新トークンが 0o600 で書き戻されていること
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(tokenFile, 'utf8')) as GoogleChatOAuthTokenData;
    expect(saved.accessToken).toBe(NEW_ACCESS_TOKEN);
    expect(saved.refreshToken).toBe(REFRESH_TOKEN);
    expect(logs.join('\n')).not.toContain(NEW_ACCESS_TOKEN);
    expect(logs.join('\n')).not.toContain(REFRESH_TOKEN);
    expect(logs.join('\n')).not.toContain(CLIENT_SECRET);
  });

  it('runGoogleChatInteractiveOAuth で 127.0.0.1 コールバック・state 検証・0o600 保存が動作すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'interactive-oauth.json');

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/token')) {
        return jsonResponse({
          access_token: ACCESS_TOKEN,
          refresh_token: REFRESH_TOKEN,
          expires_in: 3600,
        });
      }
      return jsonResponse({
        sub: '100000000000000000001',
        email: OWNER_EMAIL,
      });
    };

    const creds = parseGoogleOAuthClientCredentials({
      installed: {
        client_id: 'interactive-client-id',
        client_secret: CLIENT_SECRET,
      },
    });

    const saved = await runGoogleChatInteractiveOAuth({
      client: creds,
      tokenFilePath: tokenFile,
      fetch: mockFetch,
      onAuthUrl: (authUrlStr) => {
        void (async () => {
          const authUrl = new URL(authUrlStr);
          const redirectUri = authUrl.searchParams.get('redirect_uri')!;
          const state = authUrl.searchParams.get('state')!;
          // 不正 state は 400 で拒否
          const badRes = await fetch(`${redirectUri}?code=abc&state=wrong-state`);
          expect(badRes.status).toBe(400);
          // 正規 state で成功
          const okRes = await fetch(`${redirectUri}?code=valid-code&state=${encodeURIComponent(state)}`);
          expect(okRes.status).toBe(200);
        })();
      },
    });

    expect(saved.ownerUserId).toBe(OWNER_USER_ID);
    expect(saved.ownerEmail).toBe(OWNER_EMAIL);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  });
});

describe('Google Chat Precheck: 返信・リアクション判定とフェイルオープン', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function setupQueueTest(opts: {
    apiHandler: (url: URL, init?: RequestInit) => Response | Promise<Response>;
    debounceMs?: number;
    maxWaitMs?: number;
    ownerUserId?: string;
    ownerEmail?: string;
    tokenMissing?: boolean;
  }) {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'google-chat-oauth.json');
    if (!opts.tokenMissing) {
      writeTestTokenFile(tokenFile, {
        ownerUserId: opts.ownerUserId ?? OWNER_USER_ID,
        ownerEmail: opts.ownerEmail ?? OWNER_EMAIL,
      });
    }

    const clock = new FakeClock(Date.parse('2026-12-06T01:00:00.000Z'));
    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));
    const fetchMock: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      return opts.apiHandler(url, init);
    };

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenFile,
      fetch: fetchMock,
      clock,
      logger,
    });
    const checker = new GoogleChatReplyChecker({
      oauthClient,
      fetch: fetchMock,
      clock,
      logger,
    });

    const dispatched: GoogleChatOrcaWebhookPayload[] = [];
    const queue = new GoogleChatPendingQueue({
      debounceMs: opts.debounceMs ?? 1_800_000,
      maxWaitMs: opts.maxWaitMs ?? 7_200_000,
      clock,
      logger,
      beforeDispatch: (payload) => checker.check(payload),
      onDispatch: (payload) => {
        dispatched.push(payload);
      },
    });
    queue.start();
    return { clock, logs, queue, dispatched, checker };
  }

  it('30 分後にオーナー返信あり（sender.name 一致 / sender.email 一致）で Orca Webhook を呼ばずにキャンセルすること', async () => {
    for (const matchMode of ['byName', 'byEmail'] as const) {
      const { clock, logs, queue, dispatched } = setupQueueTest({
        apiHandler: (url) => {
          if (url.pathname.endsWith('/messages')) {
            return jsonResponse({
              messages: [
                {
                  name: 'spaces/AAA/messages/reply-1',
                  createTime: '2026-12-06T01:05:00.000Z',
                  thread: { name: 'spaces/AAA/threads/T1' },
                  sender:
                    matchMode === 'byName'
                      ? { name: OWNER_USER_ID, displayName: 'Owner', type: 'HUMAN' }
                      : {
                          name: 'users/other-id',
                          email: 'OWNER@example.com',
                          displayName: 'Owner',
                          type: 'HUMAN',
                        },
                },
              ],
            });
          }
          return jsonResponse({ reactions: [] });
        },
      });

      const ev = normalizeGoogleChatPayload(
        {
          eventId: 'spaces/AAA/messages/msg-1',
          spaceId: 'spaces/AAA',
          spaceName: '開発',
          threadId: 'threads/T1',
          sender: '田中',
          message: '秘密の本文テキストXYZ',
          sentAt: '2026-12-06T01:00:00.000Z',
        },
        clock.now(),
      );
      expect(ev.ok).toBe(true);
      if (!ev.ok) return;
      queue.enqueue(ev.value);

      clock.advanceBy(1_800_000);
      await queue.whenIdle();

      expect(dispatched).toHaveLength(0);
      expect(queue.getStats()).toMatchObject({
        dispatchedBatches: 0,
        cancelledByOwnerReply: 1,
        cancelledByOwnerReaction: 0,
        precheckErrors: 0,
      });
      const joinedLogs = logs.join('\n');
      expect(joinedLogs).toContain('owner_reply');
      expect(joinedLogs).not.toContain('秘密の本文テキストXYZ');
      expect(joinedLogs).not.toContain(ACCESS_TOKEN);
      expect(joinedLogs).not.toContain(REFRESH_TOKEN);
      expect(joinedLogs).not.toContain(CLIENT_SECRET);
      queue.stop();
    }
  });

  it('「メンション1 → オーナー返信 → 追加メンション2」では 10:10 より後の返信がないためキャンセルせず配送すること', async () => {
    const { clock, queue, dispatched } = setupQueueTest({
      apiHandler: (url) => {
        if (url.pathname.endsWith('/messages')) {
          return jsonResponse({
            messages: [
              {
                name: 'spaces/AAA/messages/reply-1005',
                // 10:05 のオーナー返信（追加メンション 10:10 より前）
                createTime: '2026-12-06T01:05:00.000Z',
                thread: { name: 'spaces/AAA/threads/T1' },
                sender: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' },
              },
            ],
          });
        }
        return jsonResponse({ reactions: [] });
      },
    });

    const m1 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-1000',
        spaceId: 'spaces/AAA',
        threadId: 'T1',
        sender: '田中',
        message: 'メンション1',
        sentAt: '2026-12-06T01:00:00.000Z',
      },
      clock.now(),
    );
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    queue.enqueue(m1.value);

    // 10 分後に追加メンション 2
    clock.advanceBy(600_000);
    const m2 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-1010',
        spaceId: 'spaces/AAA',
        threadId: 'T1',
        sender: '田中',
        message: '追加メンション2',
        sentAt: '2026-12-06T01:10:00.000Z',
      },
      clock.now(),
    );
    expect(m2.ok).toBe(true);
    if (!m2.ok) return;
    queue.enqueue(m2.value);

    // さらに 30 分経過で発火
    clock.advanceBy(1_800_000);
    await queue.whenIdle();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.messages).toHaveLength(2);
    expect(queue.getStats()).toMatchObject({
      dispatchedBatches: 1,
      cancelledByOwnerReply: 0,
      cancelledByOwnerReaction: 0,
    });
    queue.stop();
  });

  it('別スレッドへのオーナー返信・他人返信・BOT返信ではキャンセルせず配送すること', async () => {
    const { clock, queue, dispatched } = setupQueueTest({
      apiHandler: (url) => {
        if (url.pathname.endsWith('/messages')) {
          return jsonResponse({
            messages: [
              // 別スレッドへのオーナー返信
              {
                name: 'spaces/AAA/messages/other-thread-reply',
                createTime: '2026-12-06T01:05:00.000Z',
                thread: { name: 'spaces/AAA/threads/T_OTHER' },
                sender: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' },
              },
              // 同スレッドの他人返信
              {
                name: 'spaces/AAA/messages/peer-reply',
                createTime: '2026-12-06T01:06:00.000Z',
                thread: { name: 'spaces/AAA/threads/T1' },
                sender: { name: 'users/999', email: 'other@example.com', type: 'HUMAN' },
              },
              // 同スレッドだが sender.type が BOT（たとえ同じ email でも除外）
              {
                name: 'spaces/AAA/messages/bot-reply',
                createTime: '2026-12-06T01:07:00.000Z',
                thread: { name: 'spaces/AAA/threads/T1' },
                sender: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'BOT' },
              },
            ],
          });
        }
        return jsonResponse({ reactions: [] });
      },
    });

    const ev = normalizeGoogleChatPayload(
      {
        eventId: 'msg-1',
        spaceId: 'spaces/AAA',
        threadId: 'spaces/AAA/threads/T1',
        sender: '佐藤',
        message: '確認依頼',
        sentAt: '2026-12-06T01:00:00.000Z',
      },
      clock.now(),
    );
    expect(ev.ok).toBe(true);
    if (!ev.ok) return;
    queue.enqueue(ev.value);

    clock.advanceBy(1_800_000);
    await queue.whenIdle();

    expect(dispatched).toHaveLength(1);
    expect(queue.getStats().cancelledByOwnerReply).toBe(0);
    queue.stop();
  });

  it('対象メッセージへのオーナーリアクションありでキャンセルし、404 は無視すること', async () => {
    const requestedUrls: string[] = [];
    const { clock, queue, dispatched } = setupQueueTest({
      apiHandler: (url) => {
        requestedUrls.push(url.pathname);
        if (url.pathname.endsWith('/messages')) {
          return jsonResponse({ messages: [] });
        }
        // 最新メッセージ (msg-2) のリアクション取得で 404 → 無視して msg-1 を確認
        if (url.pathname === '/v1/spaces/AAA/messages/msg-2/reactions') {
          return jsonResponse({ error: { code: 404 } }, 404);
        }
        if (url.pathname === '/v1/spaces/AAA/messages/msg-1/reactions') {
          return jsonResponse({
            reactions: [
              {
                name: 'spaces/AAA/messages/msg-1/reactions/r1',
                user: { name: OWNER_USER_ID, type: 'HUMAN' },
              },
            ],
          });
        }
        return jsonResponse({ reactions: [] });
      },
    });

    const m1 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-1',
        spaceId: 'spaces/AAA',
        sender: '田中',
        message: '1件目',
        sentAt: '2026-12-06T01:00:00.000Z',
      },
      clock.now(),
    );
    const m2 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-2',
        spaceId: 'spaces/AAA',
        sender: '田中',
        message: '2件目',
        sentAt: '2026-12-06T01:01:00.000Z',
      },
      clock.now() + 60_000,
    );
    expect(m1.ok && m2.ok).toBe(true);
    if (!m1.ok || !m2.ok) return;
    queue.enqueue(m1.value);
    clock.advanceBy(60_000);
    queue.enqueue(m2.value);

    clock.advanceBy(1_800_000);
    await queue.whenIdle();

    expect(dispatched).toHaveLength(0);
    expect(queue.getStats()).toMatchObject({
      dispatchedBatches: 0,
      cancelledByOwnerReaction: 1,
      precheckErrors: 0,
    });
    expect(requestedUrls).toContain('/v1/spaces/AAA/messages/msg-2/reactions');
    expect(requestedUrls).toContain('/v1/spaces/AAA/messages/msg-1/reactions');
    queue.stop();
  });

  it('spaceId なし・spaceName のみのペイロードでも spaces.list で解決してキャンセル判定でき、10 分キャッシュすること', async () => {
    let spacesListCalls = 0;
    const { clock, queue, dispatched } = setupQueueTest({
      apiHandler: (url) => {
        if (url.pathname === '/v1/spaces') {
          spacesListCalls += 1;
          return jsonResponse({
            spaces: [
              { name: 'spaces/ROOM_DEV', displayName: 'Project Alpha', spaceType: 'SPACE' },
              { name: 'spaces/ROOM_OTHER', displayName: 'General', spaceType: 'SPACE' },
            ],
          });
        }
        if (url.pathname === '/v1/spaces/ROOM_DEV/messages') {
          return jsonResponse({
            messages: [
              {
                name: 'spaces/ROOM_DEV/messages/r1',
                createTime: '2026-12-06T01:05:00.000Z',
                sender: { name: OWNER_USER_ID, type: 'HUMAN' },
              },
            ],
          });
        }
        return jsonResponse({ reactions: [] });
      },
    });

    const ev1 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-space-name-1',
        spaceName: 'project alpha', // 大文字小文字違いでも解決
        sender: '佐藤',
        message: '確認お願いします',
        sentAt: '2026-12-06T01:00:00.000Z',
      },
      clock.now(),
    );
    expect(ev1.ok).toBe(true);
    if (!ev1.ok) return;
    queue.enqueue(ev1.value);

    // 5 分後に別スレッドの通知も投入（30 分後の発火時刻も 5 分差＝10 分キャッシュ内）
    clock.advanceBy(300_000);
    const ev2 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-space-name-2',
        spaceName: 'Project Alpha',
        threadId: 'threads/T2',
        sender: '佐藤',
        message: '別スレッド確認',
        sentAt: new Date(clock.now()).toISOString(),
      },
      clock.now(),
    );
    expect(ev2.ok).toBe(true);
    if (!ev2.ok) return;
    queue.enqueue(ev2.value);

    // 残り 25 分経過（ev1 発火: 01:30、spaces.list 取得）
    clock.advanceBy(1_500_000);
    await queue.whenIdle();
    expect(dispatched).toHaveLength(0);
    expect(spacesListCalls).toBe(1);
    expect(queue.getStats().cancelledByOwnerReply).toBe(1);

    // さらに 5 分経過（ev2 発火: 01:35、10 分キャッシュ内のため spaces.list 再呼出なし）
    clock.advanceBy(300_000);
    await queue.whenIdle();
    expect(spacesListCalls).toBe(1);
    expect(dispatched).toHaveLength(1);

    // さらに 11 分後（10 分キャッシュ期限切れ後）は spaces.list を再取得すること
    clock.advanceBy(660_000);
    const ev3 = normalizeGoogleChatPayload(
      {
        eventId: 'msg-space-name-3',
        spaceName: 'Project Alpha',
        threadId: 'threads/T3',
        sender: '佐藤',
        message: 'キャッシュ期限切れ後',
        sentAt: new Date(clock.now()).toISOString(),
      },
      clock.now(),
    );
    expect(ev3.ok).toBe(true);
    if (!ev3.ok) return;
    queue.enqueue(ev3.value);
    clock.advanceBy(1_800_000);
    await queue.whenIdle();
    expect(spacesListCalls).toBe(2);
    expect(dispatched).toHaveLength(2);
    queue.stop();
  });

  it('API エラー / ネットワーク例外 / トークン未配置時はフェイルオープンで配送すること', async () => {
    // 1. HTTP 500
    {
      const { clock, queue, dispatched } = setupQueueTest({
        apiHandler: () => jsonResponse({ error: 'internal' }, 500),
      });
      const ev = normalizeGoogleChatPayload(
        { spaceId: 'spaces/AAA', sender: 'A', message: 'failopen 500' },
        clock.now(),
      );
      if (ev.ok) queue.enqueue(ev.value);
      clock.advanceBy(1_800_000);
      await queue.whenIdle();
      expect(dispatched).toHaveLength(1);
      expect(queue.getStats().precheckErrors).toBe(1);
      queue.stop();
    }

    // 2. ネットワーク例外
    {
      const { clock, queue, dispatched } = setupQueueTest({
        apiHandler: () => {
          throw new Error('ECONNREFUSED');
        },
      });
      const ev = normalizeGoogleChatPayload(
        { spaceId: 'spaces/AAA', sender: 'A', message: 'failopen network' },
        clock.now(),
      );
      if (ev.ok) queue.enqueue(ev.value);
      clock.advanceBy(1_800_000);
      await queue.whenIdle();
      expect(dispatched).toHaveLength(1);
      expect(queue.getStats().precheckErrors).toBe(1);
      queue.stop();
    }

    // 3. トークン未配置
    {
      const { clock, queue, dispatched } = setupQueueTest({
        tokenMissing: true,
        apiHandler: () => jsonResponse({ messages: [] }),
      });
      const ev = normalizeGoogleChatPayload(
        { spaceId: 'spaces/AAA', sender: 'A', message: 'failopen missing token' },
        clock.now(),
      );
      if (ev.ok) queue.enqueue(ev.value);
      clock.advanceBy(1_800_000);
      await queue.whenIdle();
      expect(dispatched).toHaveLength(1);
      expect(queue.getStats().precheckErrors).toBe(1);
      queue.stop();
    }

    // 4. HTTP 401 / 403 / 429
    for (const status of [401, 403, 429]) {
      const { clock, queue, dispatched } = setupQueueTest({
        apiHandler: () => jsonResponse({ error: 'api_error' }, status),
      });
      const ev = normalizeGoogleChatPayload(
        { spaceId: 'spaces/AAA', sender: 'A', message: `failopen ${status}` },
        clock.now(),
      );
      if (ev.ok) queue.enqueue(ev.value);
      clock.advanceBy(1_800_000);
      await queue.whenIdle();
      expect(dispatched).toHaveLength(1);
      expect(queue.getStats().precheckErrors).toBe(1);
      queue.stop();
    }

    // 5. spaceName が複数スペースと重複一致・未一致時はフェイルオープン配送
    {
      const { clock, queue, dispatched } = setupQueueTest({
        apiHandler: (url) => {
          if (url.pathname === '/v1/spaces') {
            return jsonResponse({
              spaces: [
                { name: 'spaces/R1', displayName: 'Duplicate Space' },
                { name: 'spaces/R2', displayName: 'Duplicate Space' },
              ],
            });
          }
          return jsonResponse({ messages: [] });
        },
      });
      const ev = normalizeGoogleChatPayload(
        { spaceName: 'Duplicate Space', sender: 'A', message: 'ambiguous space' },
        clock.now(),
      );
      if (ev.ok) queue.enqueue(ev.value);
      clock.advanceBy(1_800_000);
      await queue.whenIdle();
      expect(dispatched).toHaveLength(1);
      queue.stop();
    }
  });
});

describe('Google Chat Precheck: bridge-daemon 結合・SQLite 非保存・秘密/本文非漏洩', () => {
  const bridgeHandles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (bridgeHandles.length > 0) {
      await bridgeHandles.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('オーナー返信あり時は Orca Webhook を一切呼ばずキャンセルし、SQLite 非書込・/v1/health 非機密統計を保つこと', async () => {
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

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'bridge-precheck-token',
        DB_FILE: dbFile,
        PENDING_FILE: pendingFile,
        ORCA_WEBHOOK_URL: `http://127.0.0.1:${orcaPort}/orca`,
        GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
        GOOGLE_CHAT_WEBHOOK_HOST: '127.0.0.1',
        GOOGLE_CHAT_WEBHOOK_PORT: '0',
        GOOGLE_CHAT_WEBHOOK_PATH_SECRET: PATH_SECRET,
        GOOGLE_CHAT_WEBHOOK_BODY_TOKEN: BODY_TOKEN,
        GOOGLE_CHAT_DEBOUNCE_MS: '60',
        GOOGLE_CHAT_MAX_WAIT_MS: '200',
        GOOGLE_CHAT_OAUTH_TOKEN_FILE: tokenFile,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );

    const precheckFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString());
      if (url.pathname.endsWith('/messages')) {
        return jsonResponse({
          messages: [
            {
              name: 'spaces/ROOM_CANCEL/messages/owner-reply-1',
              createTime: new Date(Date.now() + 60_000).toISOString(),
              thread: { name: 'spaces/ROOM_CANCEL/threads/T1' },
              sender: { name: OWNER_USER_ID, email: OWNER_EMAIL, type: 'HUMAN' },
            },
          ],
        });
      }
      return jsonResponse({ reactions: [] });
    };

    const handle = createBridgeServer({
      config,
      logger,
      googleChatPrecheckFetch: precheckFetch,
    });
    bridgeHandles.push(handle);

    try {
      const mainInfo = await handle.start();
      const gcStatsInit = handle.googleChatWebhook!.getStats();
      expect(gcStatsInit.precheckEnabled).toBe(true);

      const gcUrl = `http://127.0.0.1:${gcStatsInit.port}/webhooks/google-chat/${PATH_SECRET}`;
      const postRes = await fetch(gcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: BODY_TOKEN,
          eventId: 'evt-cancel-integration-1',
          spaceId: 'spaces/ROOM_CANCEL',
          spaceName: 'プロジェクト相談',
          threadId: 'threads/T1',
          sender: '鈴木',
          message: '非漏洩メッセージ本文_987654',
          reason: 'mention',
        }),
      });
      expect(postRes.status).toBe(202);

      // キャンセル完了まで待機
      await vi.waitFor(() => {
        expect(handle.googleChatWebhook!.getStats().cancelledByOwnerReply).toBe(1);
      }, { timeout: 2000 });

      // Orca Webhook は一度も呼ばれないこと（Bot 未起動）
      expect(deliveredPayloads).toHaveLength(0);

      // /v1/health に非機密統計のみ返り、シークレット・メール・本文が一切露出しないこと
      const healthRes = await fetch(`${mainInfo.url}/v1/health`, {
        headers: { authorization: 'Bearer bridge-precheck-token' },
      });
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(healthText).not.toContain(PATH_SECRET);
      expect(healthText).not.toContain(BODY_TOKEN);
      expect(healthText).not.toContain(ACCESS_TOKEN);
      expect(healthText).not.toContain(REFRESH_TOKEN);
      expect(healthText).not.toContain(CLIENT_SECRET);
      expect(healthText).not.toContain(OWNER_EMAIL);
      expect(healthText).not.toContain(OWNER_USER_ID);
      expect(healthText).not.toContain('非漏洩メッセージ本文_987654');

      const healthJson = JSON.parse(healthText) as {
        stats: {
          googleChatWebhook: {
            precheckEnabled: boolean;
            cancelledByOwnerReply: number;
            cancelledByOwnerReaction: number;
            precheckErrors: number;
            dispatchedBatches: number;
          };
        };
      };
      expect(healthJson.stats.googleChatWebhook).toMatchObject({
        precheckEnabled: true,
        cancelledByOwnerReply: 1,
        cancelledByOwnerReaction: 0,
        precheckErrors: 0,
        dispatchedBatches: 0,
      });

      const joinedLogs = logs.join('\n');
      expect(joinedLogs).not.toContain(ACCESS_TOKEN);
      expect(joinedLogs).not.toContain(REFRESH_TOKEN);
      expect(joinedLogs).not.toContain(CLIENT_SECRET);
      expect(joinedLogs).not.toContain('非漏洩メッセージ本文_987654');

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
        expect(pendingJson).not.toContain('evt-cancel-integration-1');
      }
    } finally {
      await new Promise<void>((resolve) => mockOrca.close(() => resolve()));
    }
  });
});
