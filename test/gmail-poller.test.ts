import { createServer, type IncomingMessage } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSafeLogger,
  parseGmailFilterConfig,
  type Clock,
  type GmailOrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  createBridgeServer,
  GmailOAuthClient,
  GmailPoller,
  loadBridgeConfig,
  loadGmailOAuthClientCredentials,
  writeGoogleChatTokenFileAtomic,
  type BridgeServerHandle,
  type GoogleChatOAuthTokenData,
} from '@orca-social-bridge/bridge-daemon';
import { verifyStandardWebhookSignature } from '@orca-social-bridge/orca-sink';

const WHSEC_SECRET = `whsec_${Buffer.from('gmail-poller-test-secret-key-32b').toString('base64')}`;
const CLIENT_SECRET = 'GOCSPX-gmail-secret-client-999';
const ACCESS_TOKEN = 'ya29.gmail-secret-access-token-111';
const REFRESH_TOKEN = '1//0g-gmail-secret-refresh-token-333';
const OWNER_EMAIL = 'ita.kosu55@gmail.com';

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

function makeTempDir(tempDirs: string[], prefix = 'osb-gmail-poller-'): string {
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
    clientId: '123456-gmail.apps.googleusercontent.com',
    clientSecret: CLIENT_SECRET,
    tokenUri: 'https://oauth2.googleapis.com/token',
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    expiresAtMs: nowMs + 3_600_000_000,
    scope: 'https://www.googleapis.com/auth/gmail.readonly openid email',
    ownerUserId: 'users/100000000000000000001',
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

describe('Gmail ローカルポーラー: 設定・OAuth引き継ぎ・初回暴発防止・30分遅延/即時・Precheck・永続化・Webhook統合', () => {
  const pollers: GmailPoller[] = [];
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

  it('Gmail ポーラー環境変数の既定値・下限クランプ・ORCA_WEBHOOK_URL 非フォールバックを検証すること', () => {
    const dir = makeTempDir(tempDirs);
    const defCfg = loadBridgeConfig(
      { BRIDGE_TOKEN: 'tok' },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(defCfg.gmailPoller?.enabled).toBe(false);
    expect(defCfg.gmailPoller?.intervalMs).toBe(180_000);
    expect(defCfg.gmailPoller?.delayMinutes).toBe(30);
    expect(defCfg.gmailPoller?.maxWaitMs).toBe(5_400_000);
    expect(defCfg.gmailPoller?.deliverHandled).toBe(true);
    expect(defCfg.gmailPoller?.bodyMaxChars).toBe(4000);
    expect(defCfg.gmailPoller?.oauthTokenFile).toBe(join(dir, 'data', 'gmail-oauth.json'));
    expect(defCfg.gmailPoller?.stateFile).toBe(join(dir, 'data', 'gmail-poller-state.json'));
    expect(defCfg.gmailPoller?.filterConfigFile).toBe(join(dir, 'data', 'gmail-filter-config.json'));
    expect(defCfg.gmailPoller?.orcaWebhookUrl).toBeUndefined();

    // ORCA_WEBHOOK_URL が設定されていても ORCA_GMAIL_WEBHOOK_URL 未設定時は流用しない
    const customCfg = loadBridgeConfig(
      {
        BRIDGE_TOKEN: 'tok',
        ORCA_WEBHOOK_URL: 'https://example.invalid/discord',
        GMAIL_POLL_ENABLED: 'true',
        GMAIL_POLL_INTERVAL_MS: '500',
        GMAIL_DELAY_MINUTES: '15',
        GMAIL_OWNER_EMAIL: 'ITA.KOSU55@GMAIL.COM',
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );
    expect(customCfg.gmailPoller?.enabled).toBe(true);
    expect(customCfg.gmailPoller?.intervalMs).toBe(10_000);
    expect(customCfg.gmailPoller?.delayMinutes).toBe(15);
    expect(customCfg.gmailPoller?.ownerEmail).toBe('ita.kosu55@gmail.com');
    expect(customCfg.gmailPoller?.orcaWebhookUrl).toBeUndefined();

    expect(() =>
      loadBridgeConfig(
        { BRIDGE_TOKEN: 'tok', ORCA_GMAIL_WEBHOOK_URL: 'ftp://invalid.example' },
        { cwd: dir, envFile: '__nonexistent__.env' },
      ),
    ).toThrow(/ORCA_GMAIL_WEBHOOK_URL/);
  });

  it('既存 data/google-chat-oauth.json から client_id / client_secret を引き継ぎ、期限切れ時は自動リフレッシュして 0o600 保存すること', async () => {
    const dir = makeTempDir(tempDirs);
    const gchatTokenFile = join(dir, 'google-chat-oauth.json');
    const gmailTokenFile = join(dir, 'gmail-oauth.json');
    const clock = new FakeClock(Date.parse('2026-12-06T01:00:00.000Z'));

    writeTestTokenFile(gchatTokenFile, clock.now());
    const inherited = loadGmailOAuthClientCredentials({
      inheritTokenFilePath: gchatTokenFile,
      env: {},
    });
    expect(inherited.clientId).toBe('123456-gmail.apps.googleusercontent.com');
    expect(inherited.clientSecret).toBe(CLIENT_SECRET);

    // 期限切れ 10 秒前のトークンを作成して自動リフレッシュを検証
    writeTestTokenFile(gmailTokenFile, clock.now(), {
      expiresAtMs: clock.now() + 10_000,
    });

    const refreshedAccess = 'ya29.refreshed-gmail-token-999';
    const oauthClient = new GmailOAuthClient({
      tokenFilePath: gmailTokenFile,
      clock,
      fetch: async () =>
        jsonResponse({
          access_token: refreshedAccess,
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/gmail.readonly openid email',
        }),
    });

    const tokenRes = await oauthClient.getAccessToken();
    expect(tokenRes.accessToken).toBe(refreshedAccess);
    expect(tokenRes.ownerEmail).toBe(OWNER_EMAIL);
    const mode = statSync(gmailTokenFile).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('初回起動時は過去メールを遡及通知せず historyId カーソルのみ初期化して 0o600 永続化すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'gmail-oauth.json');
    const stateFile = join(dir, 'gmail-poller-state.json');
    const clock = new FakeClock(Date.parse('2026-12-06T01:00:00.000Z'));
    writeTestTokenFile(tokenFile, clock.now());

    const delivered: GmailOrcaWebhookPayload[] = [];
    const calledUrls: string[] = [];

    const poller = new GmailPoller({
      oauthClient: new GmailOAuthClient({ tokenFilePath: tokenFile, clock }),
      stateFilePath: stateFile,
      oauthTokenFilePath: tokenFile,
      deliverHandled: false,
      clock,
      deliver: async (payload) => {
        delivered.push(payload);
        return 'sent';
      },
      fetch: async (input) => {
        const url = String(input);
        calledUrls.push(url);
        if (url.endsWith('/users/me/profile')) {
          return jsonResponse({ emailAddress: OWNER_EMAIL, historyId: '90001' });
        }
        return jsonResponse({}, 404);
      },
    });
    pollers.push(poller);

    const res = await poller.pollOnce();
    expect(res.executed).toBe(true);
    expect(res.initializedCursor).toBe(true);
    expect(res.dispatchedBatches).toBe(0);
    expect(delivered).toHaveLength(0);
    expect(calledUrls).toHaveLength(1);
    expect(calledUrls[0]).toContain('/users/me/profile');

    expect(existsSync(stateFile)).toBe(true);
    expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(saved.historyId).toBe('90001');
    expect(saved.pendingThreads).toEqual({});
  });

  it('30分遅延・続報Sliding Window統合・即時ラベル発火・HTML抽出・ステート再起動引継を検証すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'gmail-oauth.json');
    const stateFile = join(dir, 'gmail-poller-state.json');
    const clock = new FakeClock(Date.parse('2026-12-06T01:00:00.000Z'));
    writeTestTokenFile(tokenFile, clock.now());

    // 初期カーソルを historyId=1000 として保存
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        historyId: '1000',
        lastCheckedAtMs: clock.now(),
        processedMessageIds: {},
        pendingThreads: {},
      }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const filterConfig = parseGmailFilterConfig({
      allowedDomains: ['osaka-u.ac.jp'],
      allowedLabels: ['Orca/Inbox'],
      immediateLabels: ['Orca/Urgent'],
    });

    const delivered: GmailOrcaWebhookPayload[] = [];
    let phase = 1;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/users/me/labels')) {
        return jsonResponse({
          labels: [
            { id: 'INBOX', name: 'INBOX' },
            { id: 'UNREAD', name: 'UNREAD' },
            { id: 'Label_Inbox', name: 'Orca/Inbox' },
            { id: 'Label_Urgent', name: 'Orca/Urgent' },
          ],
        });
      }
      if (url.includes('/users/me/history')) {
        if (phase === 1) {
          return jsonResponse({
            historyId: '1010',
            history: [
              {
                id: '1005',
                messagesAdded: [
                  // 対象1: 大学ドメイン（通常 30 分遅延）
                  { message: { id: 'm1', threadId: 't1' } },
                  // 対象2: ノイズ（noreply@ かつドメイン一致 -> 除外）
                  { message: { id: 'm_noise', threadId: 't_noise' } },
                  // 対象3: Orca/Urgent（即時発火 0 分）
                  { message: { id: 'm_urgent', threadId: 't_urgent' } },
                ],
              },
            ],
          });
        }
        if (phase === 2) {
          // 15 分後の続報（同一スレッド t1）
          return jsonResponse({
            historyId: '1020',
            history: [
              {
                id: '1015',
                messagesAdded: [{ message: { id: 'm2', threadId: 't1' } }],
              },
            ],
          });
        }
        return jsonResponse({ historyId: '1020', history: [] });
      }
      if (url.includes('/users/me/messages/m1')) {
        return jsonResponse({
          id: 'm1',
          threadId: 't1',
          labelIds: ['INBOX', 'UNREAD'],
          internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
          snippet: '最初のメールです',
          payload: {
            headers: [
              { name: 'From', value: '"Prof Sato" <sato@ist.osaka-u.ac.jp>' },
              { name: 'To', value: OWNER_EMAIL },
              { name: 'Subject', value: '研究ミーティングについて' },
            ],
          },
        });
      }
      if (url.includes('/users/me/messages/m_noise')) {
        return jsonResponse({
          id: 'm_noise',
          threadId: 't_noise',
          labelIds: ['INBOX', 'CATEGORY_PROMOTIONS'],
          internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
          payload: {
            headers: [
              { name: 'From', value: 'noreply@osaka-u.ac.jp' },
              { name: 'List-Unsubscribe', value: '<https://osaka-u.ac.jp/unsub>' },
            ],
          },
        });
      }
      if (url.includes('/users/me/messages/m_urgent')) {
        return jsonResponse({
          id: 'm_urgent',
          threadId: 't_urgent',
          labelIds: ['INBOX', 'UNREAD', 'Label_Urgent'],
          internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
          snippet: '緊急連絡 &amp; 対応願います',
          payload: {
            headers: [
              { name: 'From', value: 'Admin <admin@external.org>' },
              { name: 'To', value: OWNER_EMAIL },
              { name: 'Subject', value: '【緊急】提出期限の変更' },
            ],
          },
        });
      }
      if (url.includes('/users/me/messages/m2')) {
        return jsonResponse({
          id: 'm2',
          threadId: 't1',
          labelIds: ['INBOX', 'UNREAD'],
          internalDate: String(Date.parse('2026-12-06T01:15:00.000Z')),
          snippet: '追記です',
          payload: {
            headers: [
              { name: 'From', value: '"Prof Sato" <sato@ist.osaka-u.ac.jp>' },
              { name: 'To', value: OWNER_EMAIL },
              { name: 'Subject', value: 'Re: 研究ミーティングについて' },
            ],
          },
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
              internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
              snippet: '緊急連絡 &amp; 対応願います',
              payload: {
                mimeType: 'text/html',
                headers: [
                  { name: 'From', value: 'Admin <admin@external.org>' },
                  { name: 'To', value: OWNER_EMAIL },
                  { name: 'Cc', value: 'sub@external.org' },
                  { name: 'Subject', value: '【緊急】提出期限の変更' },
                ],
                body: {
                  data: Buffer.from(
                    '<script>evil()</script><p>至急ご確認ください。</p>',
                    'utf8',
                  ).toString('base64url'),
                },
              },
            },
          ],
        });
      }
      if (url.includes('/users/me/threads/t1')) {
        return jsonResponse({
          id: 't1',
          messages: [
            {
              id: 'm1',
              threadId: 't1',
              labelIds: ['INBOX', 'UNREAD'],
              internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
              snippet: '最初のメールです',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: '"Prof Sato" <sato@ist.osaka-u.ac.jp>' },
                  { name: 'To', value: OWNER_EMAIL },
                  { name: 'Subject', value: '研究ミーティングについて' },
                ],
                body: { data: Buffer.from('水曜 14 時でいかがでしょうか。', 'utf8').toString('base64url') },
              },
            },
            {
              id: 'm2',
              threadId: 't1',
              labelIds: ['INBOX', 'UNREAD'],
              internalDate: String(Date.parse('2026-12-06T01:15:00.000Z')),
              snippet: '追記です',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: '"Prof Sato" <sato@ist.osaka-u.ac.jp>' },
                  { name: 'To', value: OWNER_EMAIL },
                  { name: 'Subject', value: 'Re: 研究ミーティングについて' },
                ],
                body: { data: Buffer.from('資料を添付します。', 'utf8').toString('base64url') },
                parts: [
                  {
                    mimeType: 'application/pdf',
                    filename: 'agenda.pdf',
                    body: { attachmentId: 'att-9', size: 2048 },
                  },
                ],
              },
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    };

    const poller1 = new GmailPoller({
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
    pollers.push(poller1);

    // Cycle 1 (01:00): m_urgent は即時発火、m1 は保留、m_noise は除外
    const r1 = await poller1.pollOnce();
    expect(r1.messagesEvaluated).toBe(3);
    expect(r1.skippedByNoiseFilter).toBe(1);
    expect(r1.dispatchedBatches).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!).toMatchObject({
      platform: 'gmail',
      conversationKey: 'gmail:t_urgent',
      scope: 'email',
      reason: 'gmail_immediate',
      threadId: 't_urgent',
      subject: '【緊急】提出期限の変更',
      matchedRules: ['label:Orca/Urgent'],
      labels: ['INBOX', 'UNREAD', 'Orca/Urgent'],
      timing: {
        waitingMinutes: 0,
        immediate: true,
      },
      jumpUrl: 'https://mail.google.com/mail/u/0/#inbox/t_urgent',
    });
    expect(delivered[0]!.messages[0]!.bodyText).toBe('至急ご確認ください。');
    expect(delivered[0]!.messages[0]!.cc).toEqual(['sub@external.org']);

    // Cycle 2 (01:15): m2 続報で t1 の待機期限が 01:45 へ延長される
    phase = 2;
    clock.setNow(Date.parse('2026-12-06T01:15:00.000Z'));
    await poller1.pollOnce();
    expect(poller1.getStats().pendingCount).toBe(1);

    // 状態 JSON には本文・件名・送信者メールアドレスを一切保存しないこと
    const stateText = readFileSync(stateFile, 'utf8');
    expect(stateText).not.toContain('水曜 14 時');
    expect(stateText).not.toContain('研究ミーティング');
    expect(stateText).not.toContain('sato@ist.osaka-u.ac.jp');

    // デーモン再起動を模擬し、新インスタンスで stateFile を復元
    await poller1.stop();
    const poller2 = new GmailPoller({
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
    pollers.push(poller2);

    // 01:30 時点（m1 から 30 分だが m2 続報から 15 分）ではまだ発火しない
    phase = 3;
    clock.setNow(Date.parse('2026-12-06T01:30:00.000Z'));
    await poller2.pollOnce();
    expect(delivered).toHaveLength(1);
    expect(poller2.getStats().pendingCount).toBe(1);

    // 01:45 時点（m2 続報から 30 分）で 1 バッチ（2 通まとめ）発火
    clock.setNow(Date.parse('2026-12-06T01:45:00.000Z'));
    await poller2.pollOnce();
    expect(delivered).toHaveLength(2);
    expect(poller2.getStats().pendingCount).toBe(0);
    expect(delivered[1]!).toMatchObject({
      platform: 'gmail',
      conversationKey: 'gmail:t1',
      scope: 'email',
      reason: 'gmail_allowlist',
      threadId: 't1',
      subject: '研究ミーティングについて',
      matchedRules: ['domain:osaka-u.ac.jp'],
      timing: {
        waitingMinutes: 45,
        immediate: false,
      },
    });
    expect(delivered[1]!.messages).toHaveLength(2);
    expect(delivered[1]!.messages[0]!.bodyText).toBe('水曜 14 時でいかがでしょうか。');
    expect(delivered[1]!.messages[1]!.attachments).toEqual([
      { filename: 'agenda.pdf', mimeType: 'application/pdf', size: 2048 },
    ]);
  });

  it('レガシーモード (deliverHandled=false) で返信済み・アーカイブ済み・既読（cancelOnRead=true時）をキャンセルすること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'gmail-oauth.json');
    const stateFile = join(dir, 'gmail-poller-state.json');
    const clock = new FakeClock(Date.parse('2026-12-06T02:00:00.000Z'));
    writeTestTokenFile(tokenFile, clock.now());

    // 3 スレッドを保留済みとして準備
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        historyId: '2000',
        lastCheckedAtMs: clock.now(),
        processedMessageIds: {},
        pendingThreads: {
          t_replied: {
            threadId: 't_replied',
            firstReceivedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
            lastReceivedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
            dueAtMs: Date.parse('2026-12-06T01:30:00.000Z'),
            immediate: false,
            reason: 'gmail_allowlist',
            matchedRules: ['sender:a@example.com'],
            messageIds: ['m_rep_1'],
          },
          t_archived: {
            threadId: 't_archived',
            firstReceivedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
            lastReceivedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
            dueAtMs: Date.parse('2026-12-06T01:30:00.000Z'),
            immediate: false,
            reason: 'gmail_allowlist',
            matchedRules: ['sender:b@example.com'],
            messageIds: ['m_arc_1'],
          },
          t_read: {
            threadId: 't_read',
            firstReceivedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
            lastReceivedAtMs: Date.parse('2026-12-06T01:00:00.000Z'),
            dueAtMs: Date.parse('2026-12-06T01:30:00.000Z'),
            immediate: false,
            reason: 'gmail_allowlist',
            matchedRules: ['sender:c@example.com'],
            messageIds: ['m_read_1'],
          },
        },
      }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const delivered: GmailOrcaWebhookPayload[] = [];
    const poller = new GmailPoller({
      oauthClient: new GmailOAuthClient({ tokenFilePath: tokenFile, clock }),
      stateFilePath: stateFile,
      oauthTokenFilePath: tokenFile,
      deliverHandled: false,
      filterConfig: parseGmailFilterConfig({
        cancelOnArchive: true,
        cancelOnRead: true,
      }),
      clock,
      deliver: async (p) => {
        delivered.push(p);
        return 'sent';
      },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes('/users/me/labels')) {
          return jsonResponse({ labels: [] });
        }
        if (url.includes('/users/me/history')) {
          return jsonResponse({ historyId: '2000', history: [] });
        }
        if (url.includes('/users/me/threads/t_replied')) {
          return jsonResponse({
            id: 't_replied',
            messages: [
              {
                id: 'm_rep_1',
                labelIds: ['INBOX', 'UNREAD'],
                internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
                payload: { headers: [{ name: 'From', value: 'a@example.com' }] },
              },
              {
                id: 'm_owner_reply',
                labelIds: ['SENT'],
                internalDate: String(Date.parse('2026-12-06T01:10:00.000Z')),
                payload: { headers: [{ name: 'From', value: OWNER_EMAIL }] },
              },
            ],
          });
        }
        if (url.includes('/users/me/threads/t_archived')) {
          return jsonResponse({
            id: 't_archived',
            messages: [
              {
                id: 'm_arc_1',
                // INBOX ラベルが外れてアーカイブ済み
                labelIds: ['UNREAD'],
                internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
                payload: { headers: [{ name: 'From', value: 'b@example.com' }] },
              },
            ],
          });
        }
        if (url.includes('/users/me/threads/t_read')) {
          return jsonResponse({
            id: 't_read',
            messages: [
              {
                id: 'm_read_1',
                // INBOX には残っているが既読（UNREAD なし）
                labelIds: ['INBOX'],
                internalDate: String(Date.parse('2026-12-06T01:00:00.000Z')),
                payload: { headers: [{ name: 'From', value: 'c@example.com' }] },
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    });
    pollers.push(poller);

    const res = await poller.pollOnce();
    expect(res.dispatchedBatches).toBe(0);
    expect(res.skippedByOwnerReply).toBe(1);
    expect(res.skippedByArchive).toBe(1);
    expect(res.skippedByRead).toBe(1);
    expect(delivered).toHaveLength(0);
    expect(poller.getStats().pendingCount).toBe(0);
  });

  it('設定ファイルホットリロード・ラベル後付け (labelsAdded)・期限切れ historyId 404 再初期化を検証すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'gmail-oauth.json');
    const stateFile = join(dir, 'gmail-poller-state.json');
    const filterFile = join(dir, 'gmail-filter-config.json');
    const clock = new FakeClock(Date.parse('2026-12-06T03:00:00.000Z'));
    writeTestTokenFile(tokenFile, clock.now());

    writeFileSync(
      filterFile,
      JSON.stringify({ version: 1, allowedLabels: ['Orca/Inbox'], immediateLabels: ['Orca/Urgent'] }),
      'utf8',
    );
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        historyId: '3000',
        lastCheckedAtMs: clock.now(),
        processedMessageIds: {},
        pendingThreads: {},
      }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const delivered: GmailOrcaWebhookPayload[] = [];
    let scenario: 'initial_filter' | 'label_added' | 'expired_history' = 'initial_filter';

    const poller = new GmailPoller({
      oauthClient: new GmailOAuthClient({ tokenFilePath: tokenFile, clock }),
      stateFilePath: stateFile,
      filterConfigFilePath: filterFile,
      oauthTokenFilePath: tokenFile,
      clock,
      deliver: async (p) => {
        delivered.push(p);
        return 'sent';
      },
      fetch: async (input) => {
        const url = String(input);
        if (url.includes('/users/me/labels')) {
          return jsonResponse({
            labels: [
              { id: 'Label_Inbox', name: 'Orca/Inbox' },
              { id: 'Label_Urgent', name: 'Orca/Urgent' },
              { id: 'Label_Vip', name: 'Orca/Vip' },
            ],
          });
        }
        if (url.includes('/users/me/profile')) {
          return jsonResponse({ emailAddress: OWNER_EMAIL, historyId: '9999' });
        }
        if (url.includes('/users/me/history')) {
          if (scenario === 'initial_filter') {
            return jsonResponse({
              historyId: '3010',
              history: [{ messagesAdded: [{ message: { id: 'm_later_labeled', threadId: 't_lbl' } }] }],
            });
          }
          if (scenario === 'label_added') {
            return jsonResponse({
              historyId: '3020',
              history: [
                {
                  labelsAdded: [
                    {
                      message: { id: 'm_later_labeled', threadId: 't_lbl' },
                      labelIds: ['Label_Vip'],
                    },
                  ],
                },
              ],
            });
          }
          return jsonResponse({ error: { code: 404 } }, 404);
        }
        if (url.includes('/users/me/messages/m_later_labeled')) {
          const labels =
            scenario === 'initial_filter' ? ['INBOX', 'UNREAD'] : ['INBOX', 'UNREAD', 'Label_Vip'];
          return jsonResponse({
            id: 'm_later_labeled',
            threadId: 't_lbl',
            labelIds: labels,
            internalDate: String(clock.now()),
            payload: {
              headers: [
                { name: 'From', value: 'user@unknown.org' },
                { name: 'Subject', value: '後付けラベルテスト' },
              ],
            },
          });
        }
        if (url.includes('/users/me/threads/t_lbl')) {
          return jsonResponse({
            id: 't_lbl',
            messages: [
              {
                id: 'm_later_labeled',
                threadId: 't_lbl',
                labelIds: ['INBOX', 'UNREAD', 'Label_Vip'],
                internalDate: String(clock.now()),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'user@unknown.org' },
                    { name: 'Subject', value: '後付けラベルテスト' },
                  ],
                  body: { data: Buffer.from('VIPラベルを後から付けました', 'utf8').toString('base64url') },
                },
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    });
    pollers.push(poller);

    // 1. ラベル未付与のため除外
    await poller.pollOnce();
    expect(delivered).toHaveLength(0);

    // 2. ホットリロードで immediateLabels に Orca/Vip を追加 + labelsAdded 検知 -> 即時発火
    writeFileSync(
      filterFile,
      JSON.stringify({
        version: 1,
        allowedLabels: ['Orca/Inbox'],
        immediateLabels: ['Orca/Urgent', 'Orca/Vip'],
      }),
      'utf8',
    );
    scenario = 'label_added';
    clock.advanceBy(1000);
    await poller.pollOnce();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.reason).toBe('gmail_immediate');
    expect(delivered[0]!.matchedRules).toContain('label:Orca/Vip');

    // 3. historyId 期限切れ (404) 時は安全に最新カーソルへ再初期化（暴発ゼロ）
    scenario = 'expired_history';
    const expiredRes = await poller.pollOnce();
    expect(expiredRes.initializedCursor).toBe(true);
    expect(poller.getStats().historyId).toBe('9999');
  });

  it('bridge-daemon 統合: /v1/health ステータス・Standard Webhooks 署名配送・SQLite 非保存・シークレット非漏洩・URL未設定時安全スキップを検証すること', async () => {
    const dir = makeTempDir(tempDirs);
    const tokenFile = join(dir, 'data', 'gmail-oauth.json');
    const stateFile = join(dir, 'data', 'gmail-poller-state.json');
    const filterFile = join(dir, 'data', 'gmail-filter-config.json');
    const dbFile = join(dir, 'data', 'bridge.sqlite');
    const clock = new FakeClock(Date.parse('2026-12-06T04:00:00.000Z'));

    writeTestTokenFile(tokenFile, clock.now());
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        historyId: '5000',
        lastCheckedAtMs: clock.now(),
        processedMessageIds: {},
        pendingThreads: {},
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    writeFileSync(
      filterFile,
      JSON.stringify({
        version: 1,
        immediateLabels: ['Orca/Urgent'],
      }),
      'utf8',
    );

    const receivedRequests: Array<{ headers: Record<string, string | string[] | undefined>; body: string }> = [];
    const orcaMock = createServer((req, res) => {
      void (async () => {
        const body = await readReqBody(req);
        receivedRequests.push({ headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      })();
    });
    await new Promise<void>((resolve) => orcaMock.listen(0, '127.0.0.1', resolve));
    const orcaPort = (orcaMock.address() as { port: number }).port;
    const orcaGmailUrl = `http://127.0.0.1:${orcaPort}/orca-gmail`;

    const logs: string[] = [];
    const logger = createSafeLogger([], (line) => logs.push(line));

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: 'bridge-secret-token',
        DB_FILE: dbFile,
        GMAIL_POLL_ENABLED: 'true',
        GMAIL_POLL_INTERVAL_MS: '60000',
        GMAIL_OAUTH_TOKEN_FILE: tokenFile,
        GMAIL_POLLER_STATE_FILE: stateFile,
        GMAIL_FILTER_CONFIG_FILE: filterFile,
        ORCA_GMAIL_WEBHOOK_URL: orcaGmailUrl,
        ORCA_GMAIL_WEBHOOK_SECRET: WHSEC_SECRET,
      },
      { cwd: dir, envFile: '__nonexistent__.env' },
    );

    let polled = false;
    const handle = createBridgeServer({
      config,
      logger,
      clock,
      gmailFetch: async (input) => {
        const url = String(input);
        if (url.includes('/users/me/labels')) {
          return jsonResponse({ labels: [{ id: 'Label_Urg', name: 'Orca/Urgent' }] });
        }
        if (url.includes('/users/me/history')) {
          if (!polled) {
            polled = true;
            return jsonResponse({
              historyId: '5010',
              history: [{ messagesAdded: [{ message: { id: 'm_e2e', threadId: 't_e2e' } }] }],
            });
          }
          return jsonResponse({ historyId: '5010', history: [] });
        }
        if (url.includes('/users/me/messages/m_e2e')) {
          return jsonResponse({
            id: 'm_e2e',
            threadId: 't_e2e',
            labelIds: ['INBOX', 'UNREAD', 'Label_Urg'],
            internalDate: String(clock.now()),
            payload: {
              headers: [
                { name: 'From', value: 'Prof <prof@osaka-u.ac.jp>' },
                { name: 'To', value: OWNER_EMAIL },
                { name: 'Subject', value: '秘密の件名テスト' },
              ],
            },
          });
        }
        if (url.includes('/users/me/threads/t_e2e')) {
          return jsonResponse({
            id: 't_e2e',
            messages: [
              {
                id: 'm_e2e',
                threadId: 't_e2e',
                labelIds: ['INBOX', 'UNREAD', 'Label_Urg'],
                internalDate: String(clock.now()),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'Prof <prof@osaka-u.ac.jp>' },
                    { name: 'To', value: OWNER_EMAIL },
                    { name: 'Subject', value: '秘密の件名テスト' },
                  ],
                  body: { data: Buffer.from('秘密の本文ペイロード', 'utf8').toString('base64url') },
                },
              },
            ],
          });
        }
        return jsonResponse({}, 404);
      },
    });
    bridgeHandles.push(handle);

    const serverInfo = await handle.start();
    await handle.gmailPoller!.whenIdle();

    try {
      // Standard Webhooks 署名付きで Orca Mock に送信されたこと
      expect(receivedRequests).toHaveLength(1);
      const reqItem = receivedRequests[0]!;
      const verified = verifyStandardWebhookSignature({
        secret: WHSEC_SECRET,
        rawBody: reqItem.body,
        headers: reqItem.headers,
        nowSec: Math.floor(clock.now() / 1000),
      });
      expect(verified.ok).toBe(true);

      const payload = JSON.parse(reqItem.body) as GmailOrcaWebhookPayload;
      expect(payload.platform).toBe('gmail');
      expect(payload.conversationKey).toBe('gmail:t_e2e');
      expect(payload.messages[0]!.bodyText).toBe('秘密の本文ペイロード');

      // /v1/health に gmailPoller ステータスが出力されること
      const healthRes = await fetch(`${serverInfo.url}/v1/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        stats: {
          gmailPoller: {
            enabled: boolean;
            authenticated: boolean;
            lastPollAt: string | null;
            pendingCount: number;
            dispatchedBatches: number;
          };
        };
      };
      expect(healthJson.stats.gmailPoller.enabled).toBe(true);
      expect(healthJson.stats.gmailPoller.authenticated).toBe(true);
      expect(healthJson.stats.gmailPoller.lastPollAt).not.toBeNull();
      expect(healthJson.stats.gmailPoller.pendingCount).toBe(0);
      expect(healthJson.stats.gmailPoller.dispatchedBatches).toBe(1);

      // SQLite に Gmail データが一切保存されていないこと
      const db = new DatabaseSync(dbFile, { readOnly: true });
      const msgCount = (db.prepare("SELECT COUNT(*) AS cnt FROM messages WHERE platform = 'gmail'").get() as { cnt: number }).cnt;
      const convCount = (db.prepare("SELECT COUNT(*) AS cnt FROM conversations WHERE platform = 'gmail'").get() as { cnt: number }).cnt;
      db.close();
      expect(msgCount).toBe(0);
      expect(convCount).toBe(0);

      // ログにシークレットやメール本文が一切漏洩していないこと
      const joinedLogs = logs.join('\n');
      expect(joinedLogs).not.toContain(ACCESS_TOKEN);
      expect(joinedLogs).not.toContain(REFRESH_TOKEN);
      expect(joinedLogs).not.toContain(CLIENT_SECRET);
      expect(joinedLogs).not.toContain(WHSEC_SECRET);
      expect(joinedLogs).not.toContain(orcaGmailUrl);
      expect(joinedLogs).not.toContain('秘密の本文ペイロード');
      expect(joinedLogs).not.toContain('秘密の件名テスト');

      // ORCA_GMAIL_WEBHOOK_URL 未設定時は ORCA_WEBHOOK_URL へ誤送信せず安全にドライランスキップすること
      const skipFetchSpy = vi.fn(async () => jsonResponse({ ok: true }));
      const skipCfg = loadBridgeConfig(
        {
          HOST: '127.0.0.1',
          PORT: '0',
          BRIDGE_TOKEN: 'tok2',
          DB_FILE: ':memory:',
          ORCA_WEBHOOK_URL: 'https://discord-only.example.invalid/hook',
          GMAIL_POLL_ENABLED: 'true',
          GMAIL_OAUTH_TOKEN_FILE: tokenFile,
          GMAIL_POLLER_STATE_FILE: join(dir, 'data', 'skip-state.json'),
        },
        { cwd: dir, envFile: '__nonexistent__.env' },
      );
      const skipHandle = createBridgeServer({
        config: skipCfg,
        clock,
        gmailFetch: async (input) => {
          const u = String(input);
          if (u.includes('/users/me/profile')) {
            return jsonResponse({ emailAddress: OWNER_EMAIL, historyId: '7000' });
          }
          return jsonResponse({}, 404);
        },
        gmailWebhookFetch: skipFetchSpy as unknown as typeof fetch,
      });
      bridgeHandles.push(skipHandle);
      await skipHandle.start();
      await skipHandle.gmailPoller!.whenIdle();
      expect(skipFetchSpy).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => orcaMock.close(() => resolve()));
    }
  });
});
