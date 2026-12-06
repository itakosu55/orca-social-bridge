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
import { verifyStandardWebhookSignature } from '@orca-social-bridge/orca-sink';
import {
  buildGoogleChatConversationKey,
  ConfigError,
  createBridgeServer,
  createGoogleChatWebhookServer,
  GoogleChatPendingQueue,
  loadBridgeConfig,
  normalizeGoogleChatPayload,
  sanitizeGoogleChatJumpUrl,
  type BridgeServerHandle,
  type GoogleChatWebhookServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const PATH_SECRET = 'gchat-path-secret-0123456789abcdef';
const BODY_TOKEN = 'gchat-body-token-fedcba9876543210';
const WHSEC_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();

  constructor(initialMs = Date.parse('2026-12-04T01:00:00.000Z')) {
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

describe('Google Chat Webhook: 設定ロードとセキュリティ制約', () => {
  it('既定 OFF・ループバック限定・メインポート重複拒否・パスシークレット長制限・URL/Secret フォールバックを検証すること', () => {
    const defaultCfg = loadBridgeConfig(
      { BRIDGE_TOKEN: 'tok' },
      { envFile: '__nonexistent__.env' },
    );
    expect(defaultCfg.googleChatWebhook?.enabled).toBe(false);
    expect(defaultCfg.googleChatWebhook?.host).toBe('127.0.0.1');
    expect(defaultCfg.googleChatWebhook?.port).toBe(48732);
    expect(defaultCfg.googleChatWebhook?.debounceMs).toBe(1_800_000);
    expect(defaultCfg.googleChatWebhook?.maxWaitMs).toBe(7_200_000);

    // ループバック以外のホストを拒否
    expect(() =>
      loadBridgeConfig(
        { BRIDGE_TOKEN: 'tok', GOOGLE_CHAT_WEBHOOK_HOST: '0.0.0.0' },
        { envFile: '__nonexistent__.env' },
      ),
    ).toThrow(ConfigError);
    expect(() =>
      loadBridgeConfig(
        { BRIDGE_TOKEN: 'tok', GOOGLE_CHAT_WEBHOOK_HOST: '192.168.1.10' },
        { envFile: '__nonexistent__.env' },
      ),
    ).toThrow(ConfigError);

    // メインポートとの重複を拒否
    expect(() =>
      loadBridgeConfig(
        {
          BRIDGE_TOKEN: 'tok',
          PORT: '48731',
          GOOGLE_CHAT_WEBHOOK_PORT: '48731',
        },
        { envFile: '__nonexistent__.env' },
      ),
    ).toThrow(ConfigError);

    // 有効時に PATH_SECRET 未設定または 16 文字未満を拒否（シークレット値非漏洩）
    expect(() =>
      loadBridgeConfig(
        {
          BRIDGE_TOKEN: 'tok',
          GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
          GOOGLE_CHAT_WEBHOOK_PATH_SECRET: '',
        },
        { envFile: '__nonexistent__.env' },
      ),
    ).toThrow(ConfigError);

    const shortSecret = 'too-short-123';
    let shortErr = '';
    try {
      loadBridgeConfig(
        {
          BRIDGE_TOKEN: 'tok',
          GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
          GOOGLE_CHAT_WEBHOOK_PATH_SECRET: shortSecret,
        },
        { envFile: '__nonexistent__.env' },
      );
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      shortErr = err instanceof Error ? err.message : String(err);
    }
    expect(shortErr).not.toContain(shortSecret);

    // ORCA_WEBHOOK_URL / ORCA_WEBHOOK_SECRET フォールバックと専用上書き
    const fallbackCfg = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
        GOOGLE_CHAT_WEBHOOK_PATH_SECRET: PATH_SECRET,
        ORCA_WEBHOOK_URL: 'https://example.invalid/main',
        ORCA_WEBHOOK_SECRET: WHSEC_SECRET,
      },
      { envFile: '__nonexistent__.env' },
    );
    expect(fallbackCfg.googleChatWebhook?.orcaWebhookUrl).toBe('https://example.invalid/main');
    expect(fallbackCfg.googleChatWebhook?.orcaWebhookSecret).toBe(WHSEC_SECRET);

    const overrideCfg = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        GOOGLE_CHAT_WEBHOOK_ENABLED: 'true',
        GOOGLE_CHAT_WEBHOOK_PATH_SECRET: PATH_SECRET,
        ORCA_WEBHOOK_URL: 'https://example.invalid/main',
        GOOGLE_CHAT_WEBHOOK_SECRET: WHSEC_SECRET,
        GOOGLE_CHAT_ORCA_WEBHOOK_URL: 'https://example.invalid/gchat',
        GOOGLE_CHAT_ORCA_WEBHOOK_SECRET: 'whsec_dGVzdC1vdGhlci13ZWJob29rLXNlY3JldC1rZXk=',
      },
      { envFile: '__nonexistent__.env' },
    );
    expect(overrideCfg.googleChatWebhook?.orcaWebhookUrl).toBe('https://example.invalid/gchat');
    expect(overrideCfg.googleChatWebhook?.orcaWebhookSecret).toBe(
      'whsec_dGVzdC1vdGhlci13ZWJob29rLXNlY3JldC1rZXk=',
    );
  });
});

describe('Google Chat Webhook: ペイロード正規化と待機キュー（Sliding Window）', () => {
  it('柔軟なフィールド正規化・安全な jumpUrl フィルタ・conversationKey 生成を行うこと', () => {
    expect(buildGoogleChatConversationKey('spaces/AAA', 'threads/TTT')).toBe(
      'google_chat:spaces_AAA:threads_TTT',
    );
    expect(buildGoogleChatConversationKey('開発チーム', null)).toBe(
      'google_chat:開発チーム:default',
    );

    expect(sanitizeGoogleChatJumpUrl('https://chat.google.com/room/AAA/TTT')).toBe(
      'https://chat.google.com/room/AAA/TTT',
    );
    expect(sanitizeGoogleChatJumpUrl('https://mail.google.com/chat/u/0/#chat/space/AAA')).toBe(
      'https://mail.google.com/chat/u/0/#chat/space/AAA',
    );
    expect(sanitizeGoogleChatJumpUrl('http://chat.google.com/room/AAA')).toBeNull();
    expect(sanitizeGoogleChatJumpUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeGoogleChatJumpUrl('https://evil.example.com/phish')).toBeNull();

    const parsed = normalizeGoogleChatPayload(
      {
        token: BODY_TOKEN,
        secret: 'another-secret',
        text: '確認をお願いします',
        author: '',
        senderName: '佐藤',
        space: '',
        spaceName: 'プロジェクトA',
        messageUrl: 'javascript:alert(1)',
        sentAt: 'not-a-date',
      },
      Date.parse('2026-12-04T01:00:00.000Z'),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.senderName).toBe('佐藤');
    expect(parsed.value.space).toEqual({ id: 'プロジェクトA', name: 'プロジェクトA' });
    expect(parsed.value.conversationKey).toBe('google_chat:プロジェクトA:default');
    expect(parsed.value.jumpUrl).toBeNull();
    expect(parsed.value.sentAt).toBe('2026-12-04T01:00:00.000Z');
    expect(JSON.stringify(parsed.value)).not.toContain(BODY_TOKEN);
    expect(JSON.stringify(parsed.value)).not.toContain('another-secret');

    const emptyText = normalizeGoogleChatPayload({ message: '   ', text: '' });
    expect(emptyText.ok).toBe(false);
  });

  it('Sliding Window バッチ統合・30 分発火・maxWaitMs 上限・重複 eventId 除外が動作すること', async () => {
    const clock = new FakeClock(Date.parse('2026-12-04T01:00:00.000Z'));
    const dispatched: GoogleChatOrcaWebhookPayload[] = [];
    const queue = new GoogleChatPendingQueue({
      debounceMs: 1_800_000, // 30 分
      maxWaitMs: 3_000_000, // 50 分
      clock,
      onDispatch: (payload) => {
        dispatched.push(payload);
      },
    });
    queue.start();

    const ev1 = normalizeGoogleChatPayload(
      {
        eventId: 'evt-1',
        spaceId: 'spaces/AAA',
        spaceName: '開発',
        threadId: 'threads/T1',
        sender: '田中',
        senderEmail: 'tanaka@example.com',
        message: '1件目です',
        jumpUrl: 'https://chat.google.com/room/AAA/1',
      },
      clock.now(),
    );
    expect(ev1.ok).toBe(true);
    if (!ev1.ok) return;

    expect(queue.enqueue(ev1.value)).toBe('added');
    // 重複 eventId は除外
    expect(queue.enqueue(ev1.value)).toBe('duplicate');
    expect(queue.pendingCount()).toBe(1);

    // 25 分経過時点ではまだ発火しない
    clock.advanceBy(1_500_000);
    expect(dispatched).toHaveLength(0);

    // 2 件目到着で Sliding Window 延長（25 + 30 = 55 分 -> maxWaitMs 50 分でキャップ）
    const ev2 = normalizeGoogleChatPayload(
      {
        eventId: 'evt-2',
        spaceId: 'spaces/AAA',
        spaceName: '開発',
        threadId: 'threads/T1',
        sender: '鈴木',
        message: '2件目です',
        jumpUrl: 'https://chat.google.com/room/AAA/2',
      },
      clock.now(),
    );
    expect(ev2.ok).toBe(true);
    if (!ev2.ok) return;
    expect(queue.enqueue(ev2.value)).toBe('added');
    expect(queue.pendingCount()).toBe(2);

    // さらに 20 分（合計 45 分）ではまだ発火しない
    clock.advanceBy(1_200_000);
    expect(dispatched).toHaveLength(0);

    // さらに 5 分（合計 50 分 = maxWaitMs 到達）で発火
    clock.advanceBy(300_000);
    await queue.whenIdle();

    expect(queue.pendingCount()).toBe(0);
    expect(dispatched).toHaveLength(1);
    const payload = dispatched[0]!;
    expect(payload.platform).toBe('google_chat');
    expect(payload.scope).toBe('mention');
    expect(payload.reason).toBe('mention');
    expect(payload.conversationKey).toBe('google_chat:spaces_AAA:threads_T1');
    expect(payload.space).toEqual({ id: 'spaces/AAA', name: '開発' });
    expect(payload.threadId).toBe('threads/T1');
    expect(payload.messages).toHaveLength(2);
    expect(payload.messages[0]?.text).toBe('1件目です');
    expect(payload.messages[1]?.text).toBe('2件目です');
    expect(payload.timing.elapsedMs).toBe(3_000_000);
    expect(payload.jumpUrl).toBe('https://chat.google.com/room/AAA/2');

    queue.stop();
  });
});

describe('Google Chat Webhook: HTTP 受信・認証・防御・署名付き Orca 配送・SQLite 非保存結合テスト', () => {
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

  it('パスシークレット/メソッド/ボディトークン/サイズ上限/Content-Type/レート制限・秘密非漏洩・署名付き配送を検証すること', async () => {
    const receivedRequests: Array<{
      headers: Record<string, string | string[] | undefined>;
      rawBody: string;
      parsed: GoogleChatOrcaWebhookPayload;
    }> = [];

    const mockOrca = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedRequests.push({
          headers: req.headers,
          rawBody,
          parsed: JSON.parse(rawBody) as GoogleChatOrcaWebhookPayload,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });

    await new Promise<void>((resolve) => mockOrca.listen(0, '127.0.0.1', () => resolve()));
    const orcaPort = (mockOrca.address() as { port: number }).port;
    const orcaUrl = `http://127.0.0.1:${orcaPort}/orca-webhook`;

    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));

    const gcServer = createGoogleChatWebhookServer({
      host: '127.0.0.1',
      port: 0,
      pathSecret: PATH_SECRET,
      bodyToken: BODY_TOKEN,
      debounceMs: 60,
      maxWaitMs: 250,
      orcaWebhookUrl: orcaUrl,
      orcaWebhookSecret: WHSEC_SECRET,
      rateLimitMaxRequests: 5,
      rateLimitWindowMs: 60_000,
      logger,
    });
    gcHandles.push(gcServer);

    try {
      const info = await gcServer.start();
      const validUrl = `${info.url}/webhooks/google-chat/${PATH_SECRET}`;

      // 1. /health や存在しないパスは 404
      const healthRes = await fetch(`${info.url}/health`);
      expect(healthRes.status).toBe(404);

      const unknownPathRes = await fetch(`${info.url}/v1/config/filters`, { method: 'PUT' });
      expect(unknownPathRes.status).toBe(404);

      // 2. パスシークレット不一致は 404
      const badPathRes = await fetch(`${info.url}/webhooks/google-chat/wrong-secret-012345`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: BODY_TOKEN, message: 'hello' }),
      });
      expect(badPathRes.status).toBe(404);

      // 3. GET メソッド拒否（405）
      const getRes = await fetch(validUrl, { method: 'GET' });
      expect(getRes.status).toBe(405);
      expect(getRes.headers.get('allow')).toBe('POST');

      // 4. Content-Type 不正（415）
      const ctRes = await fetch(validUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: JSON.stringify({ token: BODY_TOKEN, message: 'hello' }),
      });
      expect(ctRes.status).toBe(415);

      // 5. ボディトークン欠落 / 不一致は 401
      const missingTokenRes = await fetch(validUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hello' }),
      });
      expect(missingTokenRes.status).toBe(401);

      const wrongTokenRes = await fetch(validUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-body-token', message: 'hello' }),
      });
      expect(wrongTokenRes.status).toBe(401);

      // 6. ボディ上限超過（64KB 超）は 413
      const oversizedRes = await fetch(validUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: BODY_TOKEN,
          message: 'a'.repeat(70 * 1024),
        }),
      });
      expect(oversizedRes.status).toBe(413);

      // 7. 正常受信（`secret` フィールド経由の第 2 認証も許可し、202 でキュー投入）
      const okRes = await fetch(validUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          secret: BODY_TOKEN,
          eventId: 'evt-http-1',
          spaceId: 'spaces/ROOM1',
          spaceName: '重要連絡',
          threadId: 'threads/TH1',
          sender: '高橋',
          senderEmail: 'takahashi@example.com',
          message: '@owner ご確認ください',
          messageUrl: 'https://chat.google.com/room/ROOM1/TH1',
          reason: 'mention',
        }),
      });
      expect(okRes.status).toBe(202);
      const okJson = (await okRes.json()) as Record<string, unknown>;
      expect(okJson.ok).toBe(true);
      expect(okJson.queued).toBe(true);
      expect(okJson.conversationKey).toBe('google_chat:spaces_ROOM1:threads_TH1');
      expect(JSON.stringify(okJson)).not.toContain(PATH_SECRET);
      expect(JSON.stringify(okJson)).not.toContain(BODY_TOKEN);

      // 8. レート制限超過（rateLimitMaxRequests=5 を超えると 429）
      const rlRes = await fetch(validUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: BODY_TOKEN, message: 'rate limit hit' }),
      });
      expect(rlRes.status).toBe(429);
      expect(Number(rlRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      // 9. デバウンス満了後に Orca Webhook へ Standard Webhooks 署名付き配送
      await vi.waitFor(() => {
        expect(receivedRequests).toHaveLength(1);
      }, { timeout: 2000 });

      const delivered = receivedRequests[0]!;
      const sigCheck = verifyStandardWebhookSignature({
        secret: WHSEC_SECRET,
        headers: delivered.headers,
        rawBody: delivered.rawBody,
      });
      expect(sigCheck.ok).toBe(true);

      // token / secret / pathSecret が配送ペイロードやログに一切含まれないこと
      expect(delivered.rawBody).not.toContain(PATH_SECRET);
      expect(delivered.rawBody).not.toContain(BODY_TOKEN);
      expect(delivered.rawBody).not.toContain(WHSEC_SECRET);
      expect('token' in (delivered.parsed as unknown as Record<string, unknown>)).toBe(false);
      expect('secret' in (delivered.parsed as unknown as Record<string, unknown>)).toBe(false);
      expect(delivered.parsed).toMatchObject({
        schemaVersion: '1',
        platform: 'google_chat',
        scope: 'mention',
        reason: 'mention',
        conversationKey: 'google_chat:spaces_ROOM1:threads_TH1',
        space: { id: 'spaces/ROOM1', name: '重要連絡' },
        threadId: 'threads/TH1',
        jumpUrl: 'https://chat.google.com/room/ROOM1/TH1',
      });
      expect(delivered.parsed.messages).toHaveLength(1);
      expect(delivered.parsed.messages[0]).toMatchObject({
        eventId: 'evt-http-1',
        senderName: '高橋',
        senderEmail: 'takahashi@example.com',
        text: '@owner ご確認ください',
        jumpUrl: 'https://chat.google.com/room/ROOM1/TH1',
      });

      const joinedLogs = logs.join('\n');
      expect(joinedLogs).not.toContain(PATH_SECRET);
      expect(joinedLogs).not.toContain(BODY_TOKEN);
      expect(joinedLogs).not.toContain(WHSEC_SECRET);
      expect(joinedLogs).not.toContain(orcaUrl);
    } finally {
      await new Promise<void>((resolve) => mockOrca.close(() => resolve()));
    }
  });

  it('bridge-daemon 統合時に SQLite データベースと pending.json へ一切書き込まず、/v1/health に非機密稼働情報のみ返すこと', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-gchat-sqlite-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');

    const deliveredPayloads: GoogleChatOrcaWebhookPayload[] = [];
    const mockOrca = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        deliveredPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as GoogleChatOrcaWebhookPayload);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => mockOrca.listen(0, '127.0.0.1', () => resolve()));
    const orcaPort = (mockOrca.address() as { port: number }).port;

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'bridge-test-token',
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
      },
      { envFile: '__nonexistent__.env' },
    );

    const handle = createBridgeServer({ config });
    bridgeHandles.push(handle);

    try {
      const mainInfo = await handle.start();
      const gcStatsBefore = handle.googleChatWebhook!.getStats();
      const gcUrl = `http://127.0.0.1:${gcStatsBefore.port}/webhooks/google-chat/${PATH_SECRET}`;

      // メイン管理ポートと別ポートで起動していること
      expect(gcStatsBefore.port).not.toBe(mainInfo.port);

      // Google Chat Webhook 送信
      const postRes = await fetch(gcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: BODY_TOKEN,
          eventId: 'evt-sqlite-check-1',
          spaceId: 'spaces/DM1',
          spaceName: 'DM 佐藤',
          sender: '佐藤',
          message: 'SQLite に書かれないことの確認',
          reason: 'dm',
        }),
      });
      expect(postRes.status).toBe(202);

      // 待機中の /v1/health に非機密稼働情報が反映され、シークレットが露出しないこと
      const healthRes = await fetch(`${mainInfo.url}/v1/health`, {
        headers: { authorization: 'Bearer bridge-test-token' },
      });
      expect(healthRes.status).toBe(200);
      const healthText = await healthRes.text();
      expect(healthText).not.toContain(PATH_SECRET);
      expect(healthText).not.toContain(BODY_TOKEN);
      const healthJson = JSON.parse(healthText) as {
        stats: {
          googleChatWebhook: {
            enabled: boolean;
            host: string;
            port: number;
            pendingCount: number;
          };
        };
      };
      expect(healthJson.stats.googleChatWebhook).toMatchObject({
        enabled: true,
        host: '127.0.0.1',
        port: gcStatsBefore.port,
        pendingCount: 1,
      });

      await vi.waitFor(() => {
        expect(deliveredPayloads).toHaveLength(1);
      }, { timeout: 2000 });
      expect(deliveredPayloads[0]?.scope).toBe('dm');
      expect(deliveredPayloads[0]?.reason).toBe('dm');

      // bridge-daemon 停止後に SQLite と pending.json を検証
      await handle.stop();
      bridgeHandles.pop();

      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const countMessages = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get() as { cnt: number };
        const countConvs = db.prepare('SELECT COUNT(*) AS cnt FROM conversations').get() as { cnt: number };
        const countSpaces = db.prepare('SELECT COUNT(*) AS cnt FROM spaces').get() as { cnt: number };
        const countActivities = db.prepare('SELECT COUNT(*) AS cnt FROM owner_activities').get() as { cnt: number };
        expect(countMessages.cnt).toBe(0);
        expect(countConvs.cnt).toBe(0);
        expect(countSpaces.cnt).toBe(0);
        expect(countActivities.cnt).toBe(0);
      } finally {
        db.close();
      }

      if (existsSync(pendingFile)) {
        const pendingJson = readFileSync(pendingFile, 'utf8');
        expect(pendingJson).not.toContain('google_chat');
        expect(pendingJson).not.toContain('evt-sqlite-check-1');
      }
    } finally {
      await new Promise<void>((resolve) => mockOrca.close(() => resolve()));
    }
  });

  it('text/plain / Content-Type 未指定・空文字 / application/*+json を受理し、不正 JSON(400)・トークン不一致(401)・非対応 Content-Type(415) を維持すること', async () => {
    const gcServer = createGoogleChatWebhookServer({
      host: '127.0.0.1',
      port: 0,
      pathSecret: PATH_SECRET,
      bodyToken: BODY_TOKEN,
      debounceMs: 60_000,
      rateLimitMaxRequests: 30,
    });
    gcHandles.push(gcServer);

    const info = await gcServer.start();
    const validUrl = `${info.url}/webhooks/google-chat/${PATH_SECRET}`;

    const postRaw = (
      body: string,
      headers: Record<string, string> = {},
    ): Promise<{ status: number; json: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          validUrl,
          { method: 'POST', headers },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.from(c)));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
              });
            });
          },
        );
        req.on('error', reject);
        req.end(body);
      });

    // 1. Content-Type: text/plain; charset=utf-8（GWS Studio 互換・本文付き JSON）-> 202
    const textPlainRes = await fetch(validUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: JSON.stringify({
        token: BODY_TOKEN,
        eventId: 'evt-text-plain-1',
        spaceId: 'spaces/TP1',
        spaceName: 'TextPlain Room',
        sender: '山田',
        message: 'text/plain 経由のメンション',
      }),
    });
    expect(textPlainRes.status).toBe(202);
    expect(await textPlainRes.json()).toMatchObject({
      ok: true,
      queued: true,
      conversationKey: 'google_chat:spaces_TP1:default',
    });

    // 2. 大文字・パラメータ付き TEXT/PLAIN; CHARSET=UTF-8 -> 202
    const upperTextPlainRes = await postRaw(
      JSON.stringify({
        token: BODY_TOKEN,
        eventId: 'evt-text-plain-upper',
        spaceId: 'spaces/TP2',
        message: 'uppercase content-type',
      }),
      { 'Content-Type': 'TEXT/PLAIN; CHARSET=UTF-8' },
    );
    expect(upperTextPlainRes.status).toBe(202);
    expect(upperTextPlainRes.json).toMatchObject({ ok: true, queued: true });

    // 3. application/*+json -> 202
    const plusJsonRes = await fetch(validUrl, {
      method: 'POST',
      headers: { 'content-type': 'Application/CloudEvents+JSON; charset=utf-8' },
      body: JSON.stringify({
        token: BODY_TOKEN,
        eventId: 'evt-plus-json',
        spaceId: 'spaces/TP3',
        message: 'cloudevents json',
      }),
    });
    expect(plusJsonRes.status).toBe(202);
    expect(await plusJsonRes.json()).toMatchObject({ ok: true, queued: true });

    // 4. Content-Type ヘッダー未指定（node:http でヘッダー無し送信）-> 202
    const omittedCtRes = await postRaw(
      JSON.stringify({
        token: BODY_TOKEN,
        eventId: 'evt-no-ct',
        spaceId: 'spaces/TP4',
        message: 'no content-type header',
      }),
    );
    expect(omittedCtRes.status).toBe(202);
    expect(omittedCtRes.json).toMatchObject({ ok: true, queued: true });

    // 5. Content-Type 空文字 -> 202
    const emptyCtRes = await postRaw(
      JSON.stringify({
        token: BODY_TOKEN,
        eventId: 'evt-empty-ct',
        spaceId: 'spaces/TP5',
        message: 'empty content-type header',
      }),
      { 'content-type': '' },
    );
    expect(emptyCtRes.status).toBe(202);
    expect(emptyCtRes.json).toMatchObject({ ok: true, queued: true });

    // 6. text/plain でも JSON 構文不正なら 400
    const badJsonRes = await fetch(validUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: '{not valid json',
    });
    expect(badJsonRes.status).toBe(400);
    expect(await badJsonRes.json()).toEqual({ ok: false, error: 'invalid_json' });

    // 7. text/plain でも JSON オブジェクトでなければ 400
    const arrayJsonRes = await fetch(validUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '[1, 2, 3]',
    });
    expect(arrayJsonRes.status).toBe(400);
    expect(await arrayJsonRes.json()).toEqual({ ok: false, error: 'invalid_json_object' });

    // 8. text/plain でもトークン不一致なら 401
    const badTokenRes = await fetch(validUrl, {
      method: 'POST',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: JSON.stringify({ token: 'wrong-token', message: 'hello' }),
    });
    expect(badTokenRes.status).toBe(401);
    expect(await badTokenRes.json()).toEqual({ ok: false, error: 'unauthorized' });

    // 9. 明示的な非対応メディアタイプは引き続き 415
    for (const unsupportedCt of [
      'application/octet-stream',
      'text/html',
      'text/html; charset=utf-8',
      'multipart/form-data; boundary=---boundary',
      'application/x-www-form-urlencoded',
    ]) {
      const res415 = await postRaw(
        JSON.stringify({ token: BODY_TOKEN, message: 'hello' }),
        { 'content-type': unsupportedCt },
      );
      expect(res415.status).toBe(415);
      expect(res415.json).toEqual({ ok: false, error: 'unsupported_media_type' });
    }
  });
});
