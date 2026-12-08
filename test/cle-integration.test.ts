import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSafeLogger,
  SqliteHistoryStore,
  type CleOrcaWebhookPayload,
  type Clock,
} from '@orca-social-bridge/core';
import {
  buildSafeCleAttachmentPath,
  classifyClePageState,
  cleanupExpiredCleAttachments,
  CleApiClient,
  CleSyncService,
  createBridgeServer,
  extractCourseCodesFromText,
  GmailPoller,
  GoogleChatOAuthClient,
  loadBridgeConfig,
  loadCleCredentials,
  loadClePollerState,
  parseCleContentItem,
  parseContentDispositionFilename,
  resolveSubmissionStatus,
  saveClePollerStateAtomic,
  selectTargetUltraCourses,
  writeGoogleChatTokenFileAtomic,
  type BridgeServerHandle,
  type CleAuthenticatedSession,
  type CleCourseMembership,
  type CleSessionProvider,
  type CleTerm,
  type GoogleChatOAuthTokenData,
} from '@orca-social-bridge/bridge-daemon';
import {
  createSqliteDataProvider,
  McpHistoryServer,
  verifyStandardWebhookSignature,
} from '@orca-social-bridge/orca-sink';

const WHSEC_SECRET = `whsec_${Buffer.from('cle-test-webhook-secret-key-32by').toString('base64')}`;

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; cb: () => void }>();

  constructor(initialMs = Date.parse('2026-12-08T01:00:00.000Z')) {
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

  async advanceBy(ms: number): Promise<void> {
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
      await Promise.resolve();
      await Promise.resolve();
    }
    this.currentMs = target;
  }
}

interface MockCleScenario {
  terms: CleTerm[];
  memberships: CleCourseMembership[];
  contentsByCourse: Record<string, unknown[]>;
  contentDetails?: Record<string, unknown>;
  gradesByCourse: Record<string, unknown[]>;
  todoItems: { overdueItems: unknown[]; dueTodayItems: unknown[]; futureDueItems: unknown[] };
  conversationsByCourse: Record<string, unknown[]>;
  conversationMessages?: Record<string, unknown[]>;
  announcementsByCourse?: Record<string, { status: number; results?: unknown[] }>;
  streamEntries?: unknown[];
  filesByPath: Record<string, { body: Buffer; contentDisposition?: string; contentType?: string }>;
}

function createMockCleSessionProvider(getScenario: () => MockCleScenario): CleSessionProvider & { openCalls: number } {
  const provider = {
    openCalls: 0,
    async openAuthenticatedSession() {
      provider.openCalls += 1;
      const sc = getScenario();
      const session: CleAuthenticatedSession = {
        baseUrl: 'https://www.cle.osaka-u.ac.jp',
        xsrfToken: 'mock-xsrf-token',
        async fetchJson(pathOrUrl: string, init?: { method?: 'GET' | 'POST'; body?: unknown }) {
          const url = new URL(pathOrUrl, 'https://www.cle.osaka-u.ac.jp');
          const p = url.pathname;
          const okJson = (data: unknown, status = 200) => ({
            status,
            ok: status >= 200 && status < 300,
            headers: { 'content-type': 'application/json' },
            json: data,
            text: JSON.stringify(data),
          });

          if (p === '/learn/api/v1/users/me') {
            return okJson({ id: '_208372_1', uuid: 'user-uuid-1' });
          }
          if (p === '/learn/api/v1/terms') {
            return okJson({ results: sc.terms, paging: { nextPage: '' } });
          }
          if (p === '/learn/api/v1/users/me/memberships') {
            return okJson({ results: sc.memberships, paging: { nextPage: '' } });
          }
          if (p === '/learn/api/v1/calendars/todo/studentItems') {
            return okJson(sc.todoItems);
          }
          if (p === '/learn/api/v1/streams/ultra' && init?.method === 'POST') {
            return okJson({ sv_streamEntries: sc.streamEntries ?? [] });
          }

          const rootMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/contents\/([^/]+)\/children$/.exec(p);
          if (rootMatch) {
            const cid = decodeURIComponent(rootMatch[1]!);
            const parent = decodeURIComponent(rootMatch[2]!);
            if (parent === 'ROOT') {
              return okJson({ results: sc.contentsByCourse[cid] ?? [], paging: { nextPage: '' } });
            }
            return okJson({
              results: sc.contentsByCourse[`${cid}:${parent}`] ?? [],
              paging: { nextPage: '' },
            });
          }

          const detailMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/contents\/([^/]+)$/.exec(p);
          if (detailMatch) {
            const key = `${decodeURIComponent(detailMatch[1]!)}:${decodeURIComponent(detailMatch[2]!)}`;
            const det = sc.contentDetails?.[key];
            return det ? okJson(det) : okJson({}, 404);
          }

          const gradeMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/gradebook\/grades$/.exec(p);
          if (gradeMatch) {
            const cid = decodeURIComponent(gradeMatch[1]!);
            return okJson({ results: sc.gradesByCourse[cid] ?? [], paging: { nextPage: '' } });
          }

          const convMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/conversations$/.exec(p);
          if (convMatch) {
            const cid = decodeURIComponent(convMatch[1]!);
            return okJson({ results: sc.conversationsByCourse[cid] ?? [], paging: { nextPage: '' } });
          }

          const convMsgMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/conversations\/([^/]+)\/messages$/.exec(p);
          if (convMsgMatch) {
            const convId = decodeURIComponent(convMsgMatch[2]!);
            return okJson({ results: sc.conversationMessages?.[convId] ?? [], paging: { nextPage: '' } });
          }

          const annMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/announcements$/.exec(p);
          if (annMatch) {
            const cid = decodeURIComponent(annMatch[1]!);
            const entry = sc.announcementsByCourse?.[cid];
            if (!entry) return okJson({}, 404);
            return okJson({ results: entry.results ?? [] }, entry.status);
          }

          const annCntMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/announcements\/counts$/.exec(p);
          if (annCntMatch) {
            return okJson({ total: 0 });
          }

          return okJson({}, 404);
        },
        async downloadBinary(pathOrUrl: string) {
          const url = new URL(pathOrUrl, 'https://www.cle.osaka-u.ac.jp');
          const file = sc.filesByPath[url.pathname];
          if (!file) {
            return { status: 404, ok: false, headers: {}, body: Buffer.alloc(0) };
          }
          const headers: Record<string, string> = {};
          if (file.contentDisposition) headers['content-disposition'] = file.contentDisposition;
          if (file.contentType) headers['content-type'] = file.contentType;
          return { status: 200, ok: true, headers, body: file.body };
        },
        async close() {},
      };
      return { ok: true as const, session, loggedInViaAutoSso: false };
    },
  };
  return provider;
}

const tempDirs: string[] = [];
const handlesToStop: BridgeServerHandle[] = [];

function makeTempDir(prefix = 'osb-cle-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handlesToStop.length > 0) {
    const h = handlesToStop.pop()!;
    await h.stop().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('CLE 認証状態遷移・MFA検知・サーキットブレーカー', () => {
  it('SSO 画面遷移・30日 MFA 切れ・パスワード誤りを正確に分類すること', () => {
    expect(
      classifyClePageState({
        url: 'https://www.cle.osaka-u.ac.jp/',
        hasLoginSaml: true,
        hasIdpUserId: false,
        hasIdpPassword: false,
        hasOtpCode: false,
        hasStoreOtpCheckbox: false,
      }),
    ).toBe('cle_login_landing');

    expect(
      classifyClePageState({
        url: 'https://ou-idp.auth.osaka-u.ac.jp/idp/sso_redirect?SAMLRequest=abc',
        hasLoginSaml: false,
        hasIdpUserId: true,
        hasIdpPassword: true,
        hasOtpCode: false,
        hasStoreOtpCheckbox: false,
      }),
    ).toBe('idp_credentials');

    expect(
      classifyClePageState(
        {
          url: 'https://ou-idp.auth.osaka-u.ac.jp/idp/authnPwd',
          hasLoginSaml: false,
          hasIdpUserId: false,
          hasIdpPassword: false,
          hasOtpCode: true,
          hasStoreOtpCheckbox: true,
        },
        { afterCredentialSubmit: true },
      ),
    ).toBe('idp_mfa_required');

    // 資格情報送信後に #USER_ID が残っていればパスワード誤り等で auth_failed
    expect(
      classifyClePageState(
        {
          url: 'https://ou-idp.auth.osaka-u.ac.jp/idp/authnPwd',
          hasLoginSaml: false,
          hasIdpUserId: true,
          hasIdpPassword: true,
          hasOtpCode: false,
          hasStoreOtpCheckbox: false,
        },
        { afterCredentialSubmit: true },
      ),
    ).toBe('idp_auth_failed');

    expect(
      classifyClePageState({
        url: 'https://www.cle.osaka-u.ac.jp/ultra/course',
        hasLoginSaml: false,
        hasIdpUserId: false,
        hasIdpPassword: false,
        hasOtpCode: false,
        hasStoreOtpCheckbox: false,
      }),
    ).toBe('cle_ultra');
  });

  it('mfa_required / auth_failed 検知時にサーキットブレーカーが発動し、auth_required Webhook を1回だけ送信すること', async () => {
    const dir = makeTempDir();
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    const stateFile = join(dir, 'cle-poller-state.json');
    const clock = new FakeClock();
    const sentPayloads: CleOrcaWebhookPayload[] = [];
    let openAttempts = 0;

    const sessionProvider: CleSessionProvider = {
      async openAuthenticatedSession() {
        openAttempts += 1;
        return {
          ok: false,
          authState: 'mfa_required',
          reason: 'mfa_required_after_password_submit',
        };
      },
    };

    const service = new CleSyncService({
      store,
      attachmentsDir: join(dir, 'attachments'),
      profileDir: join(dir, 'cle-profile'),
      credentialsFile: join(dir, 'cle-credentials.json'),
      configFile: join(dir, 'cle-config.json'),
      pollerStateFile: stateFile,
      sessionProvider,
      deliver: async (payload) => {
        sentPayloads.push(payload);
        return 'sent';
      },
      clock,
    });

    const res1 = await service.sync({ force: true });
    expect(res1.ok).toBe(false);
    expect(res1.authBlocked).toBe(true);
    expect(res1.authState).toBe('mfa_required');
    expect(openAttempts).toBe(1);
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.eventType).toBe('auth_required');
    expect(sentPayloads[0]?.authState).toBe('mfa_required');

    // 状態ファイル永続化確認
    const saved = loadClePollerState(stateFile);
    expect(saved.authState).toBe('mfa_required');
    expect(saved.notifiedAuthState).toBe('mfa_required');

    // 2回目以降はセッションオープンすら呼ばずブロックし、Webhook も重複送信しない
    const res2 = await service.sync({ force: true });
    expect(res2.authBlocked).toBe(true);
    expect(res2.authState).toBe('mfa_required');
    expect(openAttempts).toBe(1);
    expect(sentPayloads).toHaveLength(1);

    // authState が ok にリセットされた後、auth_failed になったら再度 1 回通知しブロックする
    saveClePollerStateAtomic(stateFile, {
      ...saved,
      authState: 'ok',
      notifiedAuthState: null,
    });

    const failedProvider: CleSessionProvider = {
      async openAuthenticatedSession() {
        openAttempts += 1;
        return { ok: false, authState: 'auth_failed', reason: 'idp_rejected_credentials_or_error' };
      },
    };
    const service2 = new CleSyncService({
      store,
      attachmentsDir: join(dir, 'attachments'),
      profileDir: join(dir, 'cle-profile'),
      credentialsFile: join(dir, 'cle-credentials.json'),
      configFile: join(dir, 'cle-config.json'),
      pollerStateFile: stateFile,
      sessionProvider: failedProvider,
      deliver: async (payload) => {
        sentPayloads.push(payload);
        return 'sent';
      },
      clock,
    });

    const res3 = await service2.sync({ force: true });
    expect(res3.authBlocked).toBe(true);
    expect(res3.authState).toBe('auth_failed');
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[1]?.eventType).toBe('auth_required');
    expect(sentPayloads[1]?.authState).toBe('auth_failed');

    const res4 = await service2.sync({ force: true });
    expect(res4.authBlocked).toBe(true);
    expect(openAttempts).toBe(2);
    expect(sentPayloads).toHaveLength(2);

    store.close(false);
  });

  it('cle-credentials.json 読み込み時に秘密情報を SafeLogger へ登録しログへ出力しないこと', () => {
    const dir = makeTempDir();
    const credsPath = join(dir, 'cle-credentials.json');
    writeFileSync(
      credsPath,
      JSON.stringify({ username: 'u999999z', password: 'SuperSecretClePassword!123' }),
      { mode: 0o600 },
    );
    const lines: string[] = [];
    const logger = createSafeLogger([], (l) => lines.push(l));
    const res = loadCleCredentials(credsPath, logger);
    expect(res.ok).toBe(true);
    logger.info('ログイン失敗: u999999z / SuperSecretClePassword!123');
    expect(lines[0]).not.toContain('u999999z');
    expect(lines[0]).not.toContain('SuperSecretClePassword!123');
    expect(lines[0]).toContain('[REDACTED]');
  });
});

describe('CLE API パース・学期絞り込み・添付DL・90日キャッシュ', () => {
  it('Ultra コースのみ抽出し、10年先 endDate の旧学期や「その他」を除いて今学期（最新開始学期）を選ぶこと', () => {
    const nowMs = Date.parse('2026-12-08T06:00:00.000Z');
    const terms: CleTerm[] = [
      { id: '_224_1', name: 'その他', startDate: '2009-03-31T15:00:00.000Z', endDate: '2040-03-31T14:59:00.000Z', isAvailable: true },
      { id: '_420_1', name: '2026年度 春～夏学期', startDate: '2026-04-01T00:00:00.000Z', endDate: '2036-03-31T14:59:59.000Z', isAvailable: true },
      { id: '_422_1', name: '2026年度 秋～冬学期', startDate: '2026-09-09T15:00:00.000Z', endDate: '2036-03-31T14:59:59.000Z', isAvailable: true },
    ];
    const memberships: CleCourseMembership[] = [
      {
        role: 'S',
        isAvailable: true,
        course: {
          id: '_238215_1',
          courseId: '2026-08-082257-B',
          name: 'ディジタル画像処理',
          ultraStatus: 'ULTRA',
          isAvailable: true,
          isClosed: false,
          isOrganization: false,
          termId: '_422_1',
          term: terms[2],
        },
      },
      {
        role: 'S',
        isAvailable: true,
        course: {
          id: '_238100_1',
          courseId: '2026-08-081111-A',
          name: '春学期 Ultra',
          ultraStatus: 'ULTRA',
          isAvailable: true,
          isClosed: false,
          isOrganization: false,
          termId: '_420_1',
          term: terms[1],
        },
      },
      {
        role: 'S',
        isAvailable: true,
        course: {
          id: '_238999_1',
          courseId: '2026-CLASSIC-1',
          name: 'Original コース',
          ultraStatus: 'CLASSIC',
          isAvailable: true,
          isClosed: false,
          isOrganization: false,
          termId: '_422_1',
          term: terms[2],
        },
      },
      {
        role: 'S',
        isAvailable: true,
        course: {
          id: '_232855_1',
          courseId: 'lc-2025-0011',
          name: 'その他 Ultra',
          ultraStatus: 'ULTRA',
          isAvailable: true,
          isClosed: false,
          isOrganization: false,
          termId: '_224_1',
          term: terms[0],
        },
      },
    ];

    const selected = selectTargetUltraCourses(
      memberships,
      terms,
      { termIds: [], courseIds: [], excludedCourseIds: [], includePastTerms: false },
      nowMs,
    );
    expect(selected.map((m) => m.course.id)).toEqual(['_238215_1']);

    // excludedCourseIds / courseIds の上書き確認
    const overridden = selectTargetUltraCourses(
      memberships,
      terms,
      {
        termIds: [],
        courseIds: ['2026-08-081111-A'],
        excludedCourseIds: ['_238215_1'],
        includePastTerms: false,
      },
      nowMs,
    );
    expect(overridden.map((m) => m.course.id)).toEqual(['_238100_1']);
  });

  it('Content-Disposition ファイル名復元・パストラバーサル防止・提出状態判定・コースコード抽出が動作すること', () => {
    expect(
      parseContentDispositionFilename("attachment; filename*=UTF-8''%E7%AC%AC1%E5%9B%9E%E8%AC%9B%E7%BE%A9.pdf"),
    ).toBe('第1回講義.pdf');
    expect(parseContentDispositionFilename('inline; filename="../../etc/passwd"')).toBe('____etc_passwd');

    const dir = makeTempDir();
    const safePath = buildSafeCleAttachmentPath(join(dir, 'attachments'), {
      termSlug: '2026年度 秋～冬学期',
      courseSlug: '2026-08-082257-B__238215_1',
      contentId: '_3033615_1',
      filename: '../../dip_02.pdf',
    });
    expect(safePath).toContain(join('attachments', 'cle'));
    expect(safePath).not.toContain('..');

    expect(
      resolveSubmissionStatus({
        columnId: '_1_1',
        submissionStatus: { status: 'GRADED' },
        effectiveScore: 95,
        pointsPossible: 100,
        lastAttempt: { attemptDate: '2026-12-01T10:00:00.000Z', status: 'COMPLETED' },
        column: { id: '_1_1', deleted: false },
      }),
    ).toMatchObject({ status: 'graded', score: 95, possiblePoints: 100 });

    expect(
      resolveSubmissionStatus({
        columnId: '_2_1',
        submissionStatus: { status: 'NEEDS_GRADING' },
        lastAttempt: { attemptDate: '2026-12-02T10:00:00.000Z', status: 'COMPLETED' },
        column: { id: '_2_1', deleted: false },
      }).status,
    ).toBe('submitted');

    expect(
      resolveSubmissionStatus({
        columnId: '_3_1',
        column: { id: '_3_1', deleted: false },
      }).status,
    ).toBe('unsubmitted');

    // 未提出 0 点ダミー (effectiveScore=0, NO_STATUS, attempt なし) は graded ではなく unsubmitted
    expect(
      resolveSubmissionStatus({
        columnId: '_4_1',
        effectiveScore: 0,
        displayGrade: { score: 0 },
        submissionStatus: { status: 'NO_STATUS' },
        column: { id: '_4_1', deleted: false, scorable: false },
      }),
    ).toEqual({
      status: 'unsubmitted',
      submittedAt: null,
      score: null,
      possiblePoints: null,
    });

    // トップレベル status='NEEDS_GRADING' + lastAttemptId あり → submitted
    expect(
      resolveSubmissionStatus({
        columnId: '_5_1',
        status: 'NEEDS_GRADING',
        lastAttemptId: '_att_5_1',
        lastAttempt: { attemptDate: '2026-12-08T05:46:00.000Z', status: 'COMPLETED' },
      }),
    ).toEqual({
      status: 'submitted',
      submittedAt: '2026-12-08T05:46:00.000Z',
      score: null,
      possiblePoints: null,
    });

    // 下書き保存中 (IN_PROGRESS) のみ → unsubmitted
    expect(
      resolveSubmissionStatus({
        columnId: '_6_1',
        status: 'IN_PROGRESS',
        lastAttemptId: '_att_6_1',
        lastAttempt: { status: 'IN_PROGRESS' },
      }).status,
    ).toBe('unsubmitted');

    // gradebook/grades エントリがあるが attempt 無し（column 未展開でも）→ unsubmitted
    expect(
      resolveSubmissionStatus({
        columnId: '_7_1',
      }).status,
    ).toBe('unsubmitted');

    expect(extractCourseCodesFromText('提出完了: [2026-08-082229-B] 第7回レポート')).toEqual([
      '2026-08-082229-B',
    ]);

    const parsedFile = parseCleContentItem(
      '_238215_1',
      {
        id: '_3033615_1',
        title: '第2回（2026/10/13）',
        contentHandler: 'resource/x-bb-file',
        modifiedDate: 1791254268063,
        contentDetail: {
          'resource/x-bb-file': {
            file: {
              permanentUrl: '/bbcswebdav/pid-3033615-dt-content-rid-76724400_1/xid-76724400_1',
              fileName: 'dip_02.pdf',
              mimeType: 'application/pdf',
              fileSize: 7429719,
              xid: 'xid-76724400_1',
            },
          },
        },
      },
      'https://www.cle.osaka-u.ac.jp',
    );
    expect(parsedFile?.isMaterial).toBe(true);
    expect(parsedFile?.attachments).toHaveLength(1);
    expect(parsedFile?.attachments[0]?.filename).toBe('dip_02.pdf');
  });

  it('添付ダウンロード重複防止・90日パージ＆再DL防止・ファイル更新時の再取得・提出状態変化検知・FTS5検索が動作すること', async () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'bridge.sqlite');

    // 既存 DB（CLE テーブルなし）を作成して冪等マイグレーションを検証
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE spaces (platform TEXT NOT NULL, space_id TEXT NOT NULL, name TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (platform, space_id));
      CREATE TABLE conversations (
        conversation_key TEXT PRIMARY KEY, platform TEXT NOT NULL, source TEXT NOT NULL, scope TEXT NOT NULL,
        space_id TEXT, space_name TEXT, channel_id TEXT NOT NULL, channel_name TEXT, parent_channel_id TEXT,
        id_ordering TEXT NOT NULL DEFAULT 'snowflake', reached_beginning INTEGER NOT NULL DEFAULT 0,
        earliest_message_id TEXT, latest_message_id TEXT, last_message_at TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, conversation_key TEXT NOT NULL,
        message_id TEXT NOT NULL, sort_key TEXT NOT NULL, is_snowflake INTEGER NOT NULL DEFAULT 1,
        source TEXT NOT NULL, capture_origin TEXT NOT NULL, author_id TEXT, author_name TEXT NOT NULL DEFAULT '',
        author_is_bot INTEGER NOT NULL DEFAULT 0, is_self INTEGER NOT NULL DEFAULT 0, mentions_self INTEGER NOT NULL DEFAULT 0,
        mentioned_user_ids_json TEXT NOT NULL DEFAULT '[]', content TEXT NOT NULL DEFAULT '', content_known INTEGER NOT NULL DEFAULT 1,
        reference_type TEXT, reply_to_message_id TEXT, reply_to_channel_id TEXT, reply_to_guild_id TEXT,
        reply_to_author_id TEXT, reply_to_author_name TEXT, reply_to_content_preview TEXT,
        forwards_json TEXT NOT NULL DEFAULT '[]', forwards_text TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]', attachments_text TEXT NOT NULL DEFAULT '',
        embed_count INTEGER NOT NULL DEFAULT 0, embeds_json TEXT NOT NULL DEFAULT '[]', embeds_text TEXT NOT NULL DEFAULT '',
        timestamp TEXT, edited_timestamp TEXT, edit_count INTEGER NOT NULL DEFAULT 0, is_deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT, captured_at TEXT NOT NULL, updated_at TEXT NOT NULL, jump_url TEXT,
        UNIQUE(platform, conversation_key, message_id)
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(content, forwards_text, attachments_text, embeds_text, author_name, content='messages', content_rowid='rowid', tokenize='trigram');
    `);
    legacyDb.close();

    const store = new SqliteHistoryStore({ dbPath });
    const clock = new FakeClock(Date.parse('2026-12-08T01:00:00.000Z'));

    let scenario: MockCleScenario = {
      terms: [
        { id: '_422_1', name: '2026年度 秋～冬学期', startDate: '2026-09-09T15:00:00.000Z', endDate: '2036-03-31T14:59:59.000Z', isAvailable: true },
      ],
      memberships: [
        {
          role: 'S',
          isAvailable: true,
          course: {
            id: '_238215_1',
            courseId: '2026-08-082257-B',
            name: 'ディジタル画像処理',
            displayName: '23 ディジタル画像処理 火3',
            ultraStatus: 'ULTRA',
            isAvailable: true,
            isClosed: false,
            isOrganization: false,
            termId: '_422_1',
          },
        },
      ],
      contentsByCourse: {
        _238215_1: [
          {
            id: '_2994940_1',
            title: '講義資料',
            contentHandler: 'resource/x-bb-folder',
            contentDetail: { 'resource/x-bb-folder': { isFolder: true } },
          },
          {
            id: '_2994974_1',
            parentId: '_2719670_1',
            title: 'ミニ課題：雑草検出システム',
            contentHandler: 'resource/x-bb-asmt-test-link',
            modifiedDate: 1794284500448,
            genericReadOnlyData: { dueDate: '2026-12-15T14:59:00.000Z', hasGradeColumn: true },
            body: { rawText: '<p>画像フィルタを実装して提出してください。</p>' },
          },
        ],
        '_238215_1:_2994940_1': [
          {
            id: '_3033615_1',
            parentId: '_2994940_1',
            title: '第2回スライド',
            contentHandler: 'resource/x-bb-file',
            modifiedDate: 1791254268063,
            contentDetail: {
              'resource/x-bb-file': {
                file: {
                  permanentUrl: '/bbcswebdav/pid-3033615-dt-content-rid-76724400_1/xid-76724400_1',
                  fileName: 'dip_02.pdf',
                  mimeType: 'application/pdf',
                  fileSize: 2048,
                  xid: 'xid-76724400_1',
                },
              },
            },
          },
        ],
      },
      contentDetails: {
        '_238215_1:_2994974_1': {
          id: '_2994974_1',
          title: 'ミニ課題：雑草検出システム',
          contentHandler: 'resource/x-bb-asmt-test-link',
          modifiedDate: 1794284500448,
          genericReadOnlyData: { dueDate: '2026-12-15T14:59:00.000Z', hasGradeColumn: true },
          body: { rawText: '<p>画像フィルタを実装して提出してください。</p>' },
          contentDetail: {
            'resource/x-bb-asmt-test-link': {
              test: { gradingColumn: { id: '_1428834_1', dueDate: '2026-12-15T14:59:00.000Z', possible: 100 } },
            },
          },
        },
      },
      gradesByCourse: {
        _238215_1: [
          {
            columnId: '_1428834_1',
            pointsPossible: 100,
            column: { id: '_1428834_1', contentId: '_2994974_1', columnName: 'ミニ課題：雑草検出システム', deleted: false },
          },
        ],
      },
      todoItems: {
        overdueItems: [],
        dueTodayItems: [],
        futureDueItems: [],
      },
      conversationsByCourse: {
        _238215_1: [
          { id: '_conv_1', messages: [] },
        ],
      },
      conversationMessages: {
        _conv_1: [
          {
            id: '_msg_1',
            conversationId: '_conv_1',
            senderId: '_5323_1',
            sender: { familyName: '山田', givenName: '教授' },
            postDate: '2026-12-07T05:00:00.000Z',
            body: { rawText: '<p>来週の演習室を変更します。</p>' },
            isRead: true,
          },
        ],
      },
      // announcements が 404 → streams/ultra フォールバック検証
      announcementsByCourse: {},
      streamEntries: [
        {
          se_id: 'bb-announcement-1',
          se_courseId: '_238215_1',
          se_timestamp: Date.parse('2026-12-07T08:00:00.000Z'),
          providerId: 'bb-announcement',
          itemSpecificData: {
            notificationDetails: {
              sourceType: 'AN',
              courseId: '_238215_1',
              announcementTitle: '休講のお知らせ',
              announcementBody: '<p>12/15 は休講です。</p>',
              announcementFirstName: '太郎',
              announcementLastName: '大阪',
            },
          },
        },
      ],
      filesByPath: {
        '/bbcswebdav/pid-3033615-dt-content-rid-76724400_1/xid-76724400_1': {
          body: Buffer.from('%PDF-1.4 dummy-slide-content'),
          contentDisposition: "attachment; filename*=UTF-8''%E7%AC%AC2%E5%9B%9E%E3%82%B9%E3%83%A9%E3%82%A4%E3%83%89.pdf",
          contentType: 'application/pdf',
        },
      },
    };

    const provider = createMockCleSessionProvider(() => scenario);
    const webhookPayloads: CleOrcaWebhookPayload[] = [];

    const service = new CleSyncService({
      store,
      attachmentsDir: join(dir, 'attachments'),
      profileDir: join(dir, 'cle-profile'),
      credentialsFile: join(dir, 'cle-credentials.json'),
      configFile: join(dir, 'cle-config.json'),
      pollerStateFile: join(dir, 'cle-poller-state.json'),
      sessionProvider: provider,
      requestIntervalMs: 0,
      debounceMs: 1_800_000,
      maxWaitMs: 5_400_000,
      attachmentRetentionDays: 90,
      deliver: async (p) => {
        webhookPayloads.push(p);
        return 'sent';
      },
      clock,
    });

    const sync1 = await service.sync({ force: true, suppressWebhook: false });
    expect(sync1.ok).toBe(true);
    expect(sync1.coursesSynced).toBe(1);
    expect(sync1.attachmentsDownloaded).toBe(1);
    expect(sync1.changesDetected).toBe(4); // assignment_added + material_added + message_added + announcement_added

    // 添付ファイル実在確認 & SQLite 統一検索確認
    const attSync = store.getCleAttachmentSync('_238215_1:_3033615_1:xid-76724400_1');
    expect(attSync?.downloadStatus).toBe('downloaded');
    expect(attSync?.filename).toBe('第2回スライド.pdf');
    expect(attSync?.localPath).toBeTruthy();
    expect(existsSync(attSync!.localPath!)).toBe(true);

    const searchRes = store.searchMessages({ query: '雑草', platform: 'cle' });
    expect(searchRes.results).toHaveLength(1);
    expect(searchRes.results[0]?.conversationKey).toBe('cle:course:_238215_1');

    const annSearch = store.searchMessages({ query: '休講', platform: 'cle' });
    expect(annSearch.results).toHaveLength(1);

    // 2回目同期: 同一ファイルは再 DL されない
    const sync2 = await service.sync({ force: true, suppressWebhook: false });
    expect(sync2.attachmentsDownloaded).toBe(0);
    expect(sync2.attachmentsSkipped).toBe(1);

    // 課題提出ステータス変化検知 (unsubmitted -> submitted)
    scenario = {
      ...scenario,
      gradesByCourse: {
        _238215_1: [
          {
            columnId: '_1428834_1',
            pointsPossible: 100,
            submissionStatus: { status: 'NEEDS_GRADING' },
            lastAttempt: {
              id: '_att_1',
              status: 'COMPLETED',
              attemptDate: '2026-12-08T01:10:00.000Z',
            },
            column: { id: '_1428834_1', contentId: '_2994974_1', columnName: 'ミニ課題：雑草検出システム', deleted: false },
          },
        ],
      },
    };
    await clock.advanceBy(600_000); // +10分
    const sync3 = await service.sync({ force: true, suppressWebhook: false });
    expect(sync3.changesDetected).toBe(1);
    const updatedAsmt = store.getCleAssignment('_238215_1', '_2994974_1');
    expect(updatedAsmt?.submissionStatus).toBe('submitted');

    // 30分静寂デバウンス確認（t+10m + 30m = t+40m で発火）
    expect(webhookPayloads).toHaveLength(0);
    await clock.advanceBy(29 * 60_000);
    expect(webhookPayloads).toHaveLength(0);
    await clock.advanceBy(1 * 60_000);
    await service.whenIdle();
    expect(webhookPayloads).toHaveLength(1);
    expect(webhookPayloads[0]?.eventTypes).toContain('assignment_submitted');
    expect(webhookPayloads[0]?.eventTypes).toContain('assignment_added');
    expect(webhookPayloads[0]?.eventTypes).toContain('material_added');

    // 90日経過後にパージ実行 → ローカルファイル削除・purged_at 記録・同一 modifiedKey では再DLしない
    const after91Days = clock.now() + 91 * 86_400_000;
    const purged = await cleanupExpiredCleAttachments({
      store,
      attachmentsDir: join(dir, 'attachments'),
      retentionDays: 90,
      nowMs: after91Days,
    });
    expect(purged).toBe(1);
    expect(existsSync(attSync!.localPath!)).toBe(false);
    const afterPurge = store.getCleAttachmentSync('_238215_1:_3033615_1:xid-76724400_1');
    expect(afterPurge?.downloadStatus).toBe('pruned');
    expect(afterPurge?.purgedAt).not.toBeNull();

    const sync4 = await service.sync({ force: true, suppressWebhook: true });
    expect(sync4.attachmentsDownloaded).toBe(0);
    expect(sync4.attachmentsSkipped).toBe(1);

    // ファイルが更新された（modifiedDate 変更）場合は再ダウンロードされる
    scenario.contentsByCourse['_238215_1:_2994940_1'] = [
      {
        id: '_3033615_1',
        parentId: '_2994940_1',
        title: '第2回スライド改訂版',
        contentHandler: 'resource/x-bb-file',
        modifiedDate: 1799999999999,
        contentDetail: {
          'resource/x-bb-file': {
            file: {
              permanentUrl: '/bbcswebdav/pid-3033615-dt-content-rid-76724400_1/xid-76724400_1',
              fileName: 'dip_02_v2.pdf',
              mimeType: 'application/pdf',
              fileSize: 4096,
              xid: 'xid-76724400_1',
            },
          },
        },
      },
    ];
    const sync5 = await service.sync({ force: true, suppressWebhook: true });
    expect(sync5.attachmentsDownloaded).toBe(1);

    store.close(false);
  });

  it('深夜 03:45 JST 日次同期は suppressWebhook: true で静かに実行され、MaxWait 90分上限も機能すること', async () => {
    const dir = makeTempDir();
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    // 2026-12-08 03:40 JST = 2026-12-07T18:40:00.000Z
    const clock = new FakeClock(Date.parse('2026-12-07T18:40:00.000Z'));

    let msgSeq = 1;
    const scenario: MockCleScenario = {
      terms: [
        { id: '_422_1', name: '2026年度 秋～冬学期', startDate: '2026-09-09T15:00:00.000Z', endDate: '2036-03-31T14:59:59.000Z', isAvailable: true },
      ],
      memberships: [
        {
          role: 'S',
          isAvailable: true,
          course: {
            id: '_238215_1',
            courseId: '2026-08-082257-B',
            name: 'ディジタル画像処理',
            ultraStatus: 'ULTRA',
            isAvailable: true,
            isClosed: false,
            isOrganization: false,
            termId: '_422_1',
          },
        },
      ],
      contentsByCourse: { _238215_1: [] },
      gradesByCourse: { _238215_1: [] },
      todoItems: { overdueItems: [], dueTodayItems: [], futureDueItems: [] },
      conversationsByCourse: { _238215_1: [{ id: '_c1', messages: [] }] },
      conversationMessages: {
        _c1: [
          {
            id: `_m_${msgSeq}`,
            conversationId: '_c1',
            senderId: '_5323_1',
            sender: { familyName: '教員', givenName: 'A' },
            postDate: '2026-12-07T18:00:00.000Z',
            body: { rawText: '深夜テスト' },
            isRead: false,
          },
        ],
      },
      filesByPath: {},
    };

    const webhookPayloads: CleOrcaWebhookPayload[] = [];
    const service = new CleSyncService({
      store,
      attachmentsDir: join(dir, 'attachments'),
      profileDir: join(dir, 'cle-profile'),
      credentialsFile: join(dir, 'cle-credentials.json'),
      configFile: join(dir, 'cle-config.json'),
      pollerStateFile: join(dir, 'cle-poller-state.json'),
      dailySyncTimeJst: '03:45',
      sessionProvider: createMockCleSessionProvider(() => scenario),
      requestIntervalMs: 0,
      debounceMs: 1_800_000,
      maxWaitMs: 5_400_000,
      deliver: async (p) => {
        webhookPayloads.push(p);
        return 'sent';
      },
      clock,
    });

    service.start();
    // 5分進めて 03:45 JST 日次同期発火
    await clock.advanceBy(5 * 60_000);
    await service.whenIdle();

    expect(service.getStatus().lastDailySyncDateJst).toBe('2026-12-08');
    expect(service.getStatus().coursesCount).toBe(1);
    // suppressWebhook: true なので Webhook キューにも入らず送信もされない
    expect(service.getStatus().queuedWebhookCourses).toBe(0);
    expect(webhookPayloads).toHaveLength(0);

    // ここから 25分おきに連続更新し、90分 MaxWait 強制フラッシュを検証
    const pushMessage = async () => {
      msgSeq += 1;
      scenario.conversationMessages!._c1 = [
        ...(scenario.conversationMessages!._c1 ?? []),
        {
          id: `_m_${msgSeq}`,
          conversationId: '_c1',
          senderId: '_5323_1',
          sender: { familyName: '教員', givenName: 'A' },
          postDate: new Date(clock.now()).toISOString(),
          body: { rawText: `続報 ${msgSeq}` },
          isRead: false,
        },
      ];
      await service.sync({ force: true, suppressWebhook: false });
    };

    await pushMessage(); // t=0
    await clock.advanceBy(25 * 60_000);
    await pushMessage(); // t=25
    await clock.advanceBy(25 * 60_000);
    await pushMessage(); // t=50
    await clock.advanceBy(25 * 60_000);
    await pushMessage(); // t=75 (trailing なら t=105 だが maxWait で t=90 に強制発火)
    expect(webhookPayloads).toHaveLength(0);
    await clock.advanceBy(15 * 60_000); // t=90
    await service.whenIdle();
    expect(webhookPayloads).toHaveLength(1);
    expect(webhookPayloads[0]?.timing?.flushedByMaxWait).toBe(true);

    await service.stop();
    store.close(false);
  });
});

describe('bridge-daemon HTTP API・レート制限・MCP ツール・Gmail→CLE 即時トリガー結合テスト', () => {
  it('POST /v1/cle/sync レート制限・GET /v1/cle/status・GET /v1/health・MCP 3ツール・Standard Webhooks 署名が動作すること', async () => {
    const dir = makeTempDir();
    const clock = new FakeClock(Date.parse('2026-12-08T02:00:00.000Z'));

    const receivedWebhooks: Array<{ headers: IncomingMessage['headers']; rawBody: string; payload: CleOrcaWebhookPayload }> = [];
    const webhookServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        receivedWebhooks.push({
          headers: req.headers,
          rawBody,
          payload: JSON.parse(rawBody) as CleOrcaWebhookPayload,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => webhookServer.listen(0, '127.0.0.1', () => r()));
    const webhookAddr = webhookServer.address();
    const webhookPort = typeof webhookAddr === 'object' && webhookAddr ? webhookAddr.port : 0;

    try {
      const scenario: MockCleScenario = {
        terms: [
          { id: '_422_1', name: '2026年度 秋～冬学期', startDate: '2026-09-09T15:00:00.000Z', endDate: '2036-03-31T14:59:59.000Z', isAvailable: true },
        ],
        memberships: [
          {
            role: 'S',
            isAvailable: true,
            course: {
              id: '_238215_1',
              courseId: '2026-08-082257-B',
              name: 'ディジタル画像処理',
              ultraStatus: 'ULTRA',
              isAvailable: true,
              isClosed: false,
              isOrganization: false,
              termId: '_422_1',
            },
          },
        ],
        contentsByCourse: {
          _238215_1: [
            {
              id: '_2994974_1',
              title: '課題1',
              contentHandler: 'resource/x-bb-asmt-test-link',
              modifiedDate: 1794284500448,
              genericReadOnlyData: { dueDate: '2026-12-20T14:59:00.000Z', hasGradeColumn: true },
              body: { rawText: 'レポート提出' },
            },
          ],
        },
        gradesByCourse: {
          _238215_1: [
            {
              columnId: '_1428834_1',
              pointsPossible: 100,
              column: { id: '_1428834_1', contentId: '_2994974_1', columnName: '課題1', deleted: false },
            },
          ],
        },
        todoItems: { overdueItems: [], dueTodayItems: [], futureDueItems: [] },
        conversationsByCourse: { _238215_1: [] },
        filesByPath: {},
      };

      const config = loadBridgeConfig(
        {
          HOST: '127.0.0.1',
          PORT: '0',
          BRIDGE_TOKEN: 'cle-bridge-secret-token',
          DB_FILE: join(dir, 'bridge.sqlite'),
          PENDING_FILE: join(dir, 'pending.json'),
          ATTACHMENTS_DIR: join(dir, 'attachments'),
          CLE_ENABLED: 'true',
          CLE_PROFILE_DIR: join(dir, 'cle-profile'),
          CLE_CREDENTIALS_FILE: join(dir, 'cle-credentials.json'),
          CLE_CONFIG_FILE: join(dir, 'cle-config.json'),
          CLE_POLLER_STATE_FILE: join(dir, 'cle-poller-state.json'),
          ORCA_CLE_WEBHOOK_URL: `http://127.0.0.1:${webhookPort}/hook`,
          ORCA_CLE_WEBHOOK_SECRET: WHSEC_SECRET,
          CLE_DEBOUNCE_MS: '60000',
          CLE_MAX_WAIT_MS: '180000',
          CLE_GLOBAL_COOLDOWN_MS: '300000',
          CLE_COURSE_COOLDOWN_MS: '120000',
          CLE_REQUEST_INTERVAL_MS: '0',
        },
        { cwd: dir, envFile: '__nonexistent__.env' },
      );

      const handle = createBridgeServer({
        config,
        clock,
        cleSessionProvider: createMockCleSessionProvider(() => scenario),
      });
      handlesToStop.push(handle);
      const info = await handle.start();

      // 1) POST /v1/cle/sync 初回実行
      const res1 = await fetch(`${info.url}/v1/cle/sync`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer cle-bridge-secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      expect(res1.status).toBe(200);
      const body1 = (await res1.json()) as { ok: boolean; executed: boolean; coursesSynced: number };
      expect(body1.ok).toBe(true);
      expect(body1.executed).toBe(true);
      expect(body1.coursesSynced).toBe(1);

      // 2) クールダウン中の 2 回目は HTTP 429 + rateLimited: true + retryAfterSec
      const res2 = await fetch(`${info.url}/v1/cle/sync`, {
        method: 'POST',
        headers: { Authorization: 'Bearer cle-bridge-secret-token' },
      });
      expect(res2.status).toBe(429);
      const body2 = (await res2.json()) as { rateLimited: boolean; retryAfterSec: number };
      expect(body2.rateLimited).toBe(true);
      expect(body2.retryAfterSec).toBeGreaterThan(200);

      // 3) GET /v1/cle/status と GET /v1/health
      const statusRes = await fetch(`${info.url}/v1/cle/status`, {
        headers: { Authorization: 'Bearer cle-bridge-secret-token' },
      });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { enabled: boolean; unsubmittedAssignmentsCount: number };
      expect(statusJson.enabled).toBe(true);
      expect(statusJson.unsubmittedAssignmentsCount).toBe(1);

      const healthRes = await fetch(`${info.url}/v1/health`, {
        headers: { Authorization: 'Bearer cle-bridge-secret-token' },
      });
      const healthJson = (await healthRes.json()) as { stats: { cle: { enabled: boolean; coursesCount: number } } };
      expect(healthJson.stats.cle.enabled).toBe(true);
      expect(healthJson.stats.cle.coursesCount).toBe(1);

      // 4) MCP サーバー: list_cle_courses / list_cle_assignments / sync_cle_now
      const reader = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite'), readOnly: true });
      const mcp = new McpHistoryServer(
        createSqliteDataProvider(reader, {
          bridgeDaemonUrl: info.url,
          bridgeToken: 'cle-bridge-secret-token',
        }),
      );

      const coursesCall = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_cle_courses', arguments: { currentTermOnly: true } },
      });
      const coursesData = JSON.parse(
        (coursesCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { count: number; courses: Array<{ courseId: string; courseCode: string }> };
      expect(coursesData.count).toBe(1);
      expect(coursesData.courses[0]?.courseCode).toBe('2026-08-082257-B');

      const asmtCall = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'list_cle_assignments', arguments: { status: 'unsubmitted', includePast: false } },
      });
      const asmtData = JSON.parse(
        (asmtCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { count: number; assignments: Array<{ title: string; submissionStatus: string }> };
      expect(asmtData.count).toBe(1);
      expect(asmtData.assignments[0]?.title).toBe('課題1');
      expect(asmtData.assignments[0]?.submissionStatus).toBe('unsubmitted');

      // sync_cle_now がレート制限中の 429 を綺麗に返却すること
      const syncRateLimitedCall = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'sync_cle_now', arguments: {} },
      });
      const syncRateLimitedData = JSON.parse(
        (syncRateLimitedCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { rateLimited: boolean; retryAfterSec: number };
      expect(syncRateLimitedData.rateLimited).toBe(true);
      expect(syncRateLimitedData.retryAfterSec).toBeGreaterThan(0);

      // force: true 指定時は実行されること
      const syncForcedCall = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'sync_cle_now', arguments: { courseId: '2026-08-082257-B', force: true } },
      });
      const syncForcedData = JSON.parse(
        (syncForcedCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { ok: boolean; executed: boolean; coursesSynced: number };
      expect(syncForcedData.ok).toBe(true);
      expect(syncForcedData.executed).toBe(true);
      expect(syncForcedData.coursesSynced).toBe(1);

      // デバウンス満了後に Standard Webhooks 署名付きで配送されること
      await clock.advanceBy(65_000);
      await handle.cleSync!.whenIdle();
      expect(receivedWebhooks).toHaveLength(1);
      const wh = receivedWebhooks[0]!;
      expect(wh.payload.platform).toBe('cle');
      expect(wh.payload.conversationKey).toBe('cle:course:_238215_1');
      expect(
        verifyStandardWebhookSignature({
          secret: WHSEC_SECRET,
          rawBody: wh.rawBody,
          headers: wh.headers as Record<string, string | string[] | undefined>,
          nowSec: Math.floor(clock.now() / 1000),
        }).ok,
      ).toBe(true);

      reader.close(false);
    } finally {
      await new Promise<void>((r) => webhookServer.close(() => r()));
    }
  });

  it('Gmail ポーラーが do-not-reply@cle.osaka-u.ac.jp を検知したら Gmail Webhook は抑止しつつ CLE 同期を即時キックすること', async () => {
    const dir = makeTempDir();
    const tokenPath = join(dir, 'gmail-oauth.json');
    const tokenData: GoogleChatOAuthTokenData = {
      clientId: 'cid',
      clientSecret: 'csec',
      tokenUri: 'https://oauth2.googleapis.com/token',
      refreshToken: 'rtok',
      accessToken: 'atok',
      expiresAtMs: Date.now() + 3_600_000,
      scope: 'https://www.googleapis.com/auth/gmail.readonly',
      ownerUserId: null,
      ownerEmail: 'student@example.com',
      updatedAt: new Date().toISOString(),
    };
    writeGoogleChatTokenFileAtomic(tokenPath, tokenData);

    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    store.upsertCleCourse({
      courseId: '_238205_1',
      courseCode: '2026-08-082229-B',
      courseName: '24 ディジタル信号処理 火4',
      termId: '_422_1',
      termName: '2026年度 秋～冬学期',
      termStartDate: '2026-09-09T15:00:00.000Z',
      termEndDate: '2036-03-31T14:59:59.000Z',
      ultraStatus: 'ULTRA',
      isAvailable: true,
      isClosed: false,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_238205_1/outline',
      lastSyncedAt: null,
      updatedAt: '2026-12-08T00:00:00.000Z',
    });

    const syncedCourseIds: string[] = [];
    const mockCleService = {
      async triggerFromGmail(opts: { courseCodes?: string[] }) {
        for (const code of opts.courseCodes ?? []) {
          const found = store.getCleCourse(code);
          if (found) syncedCourseIds.push(found.courseId);
        }
        return [];
      },
    };

    const gmailWebhooks: unknown[] = [];
    const mockGmailFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/users/me/labels')) {
        return new Response(JSON.stringify({ labels: [] }), { status: 200 });
      }
      if (url.includes('/users/me/history')) {
        return new Response(
          JSON.stringify({
            historyId: '200',
            history: [
              {
                id: '150',
                messagesAdded: [{ message: { id: 'gm-cle-1', threadId: 'th-cle-1' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/users/me/messages/gm-cle-1')) {
        return new Response(
          JSON.stringify({
            id: 'gm-cle-1',
            threadId: 'th-cle-1',
            labelIds: ['INBOX', 'UNREAD'],
            internalDate: String(Date.parse('2026-12-08T02:00:00.000Z')),
            payload: {
              headers: [
                { name: 'From', value: 'CLE <do-not-reply@cle.osaka-u.ac.jp>' },
                { name: 'To', value: 'student@example.com' },
                { name: 'Subject', value: '[2026-08-082229-B] 課題提出レシート' },
                { name: 'Date', value: 'Tue, 08 Dec 2026 02:00:00 +0000' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const stateFile = join(dir, 'gmail-state.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        historyId: '100',
        lastCheckedAtMs: null,
        processedMessageIds: {},
        pendingThreads: {},
      }),
      { mode: 0o600 },
    );

    const oauthClient = new GoogleChatOAuthClient({
      tokenFilePath: tokenPath,
      fetch: mockGmailFetch,
    });
    const gmailPoller = new GmailPoller({
      oauthClient,
      orcaWebhookUrl: 'http://127.0.0.1:9/unused',
      dryRun: false,
      stateFilePath: stateFile,
      fetch: mockGmailFetch,
      deliver: async (p) => {
        gmailWebhooks.push(p);
        return 'sent';
      },
      onCleNotification: (info) => mockCleService.triggerFromGmail(info).then(() => undefined),
    });

    await gmailPoller.pollOnce();
    expect(syncedCourseIds).toEqual(['_238205_1']);
    // do-not-reply は通常の Gmail フィルタで除外されるため Gmail Webhook は飛ばない
    expect(gmailWebhooks).toHaveLength(0);

    await gmailPoller.stop();
    store.close(false);
  });

  it('gradebook/grades の expand=lastAttempt,column 送信・attempt詳細フォールバック・計算列除外・todo未提出取り込みが動作すること', async () => {
    const dir = makeTempDir();
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    const clock = new FakeClock(Date.parse('2026-12-08T07:00:00.000Z'));

    const seenGradeUrls: string[] = [];
    const seenAttemptUrls: string[] = [];

    const mockSession: CleAuthenticatedSession = {
      baseUrl: 'https://www.cle.osaka-u.ac.jp',
      xsrfToken: 'xsrf-1',
      async fetchJson(pathOrUrl: string) {
        const u = new URL(pathOrUrl, 'https://www.cle.osaka-u.ac.jp');
        const okJson = (data: unknown) => ({
          status: 200,
          ok: true,
          headers: { 'content-type': 'application/json' },
          json: data,
          text: JSON.stringify(data),
        });
        if (u.pathname === '/learn/api/v1/users/me') return okJson({ id: '_208372_1' });
        if (u.pathname === '/learn/api/v1/terms') {
          return okJson({
            results: [
              { id: '_422_1', name: '2026年度 秋～冬学期', startDate: '2026-09-09T15:00:00.000Z', endDate: '2036-03-31T14:59:59.000Z', isAvailable: true },
            ],
          });
        }
        if (u.pathname === '/learn/api/v1/users/me/memberships') {
          return okJson({
            results: [
              {
                role: 'S',
                isAvailable: true,
                course: {
                  id: '_238205_1',
                  courseId: '2026-08-082229-B',
                  name: '24 ディジタル信号処理 火4',
                  ultraStatus: 'ULTRA',
                  isAvailable: true,
                  isClosed: false,
                  isOrganization: false,
                  termId: '_422_1',
                },
              },
            ],
          });
        }
        if (u.pathname === '/learn/api/v1/calendars/todo/studentItems') {
          return okJson({
            overdueItems: [],
            dueTodayItems: [],
            futureDueItems: [
              {
                title: 'ToDo限定課題',
                dueDate: '2026-12-20T14:59:00.000Z',
                column: {
                  id: '_999999_1',
                  courseId: '_238205_1',
                  contentId: '_888888_1',
                  columnName: 'ToDo限定課題',
                  possible: 50,
                  scoreProviderHandle: 'resource/x-bb-assessment',
                },
              },
            ],
          });
        }
        if (u.pathname === '/learn/api/v1/courses/_238205_1/contents/ROOT/children') {
          return okJson({
            results: [
              {
                id: '_3100001_1',
                title: '6. 11/24 課題',
                contentHandler: 'resource/x-bb-asmt-test-link',
                modifiedDate: 1794284500448,
                genericReadOnlyData: { dueDate: '2026-12-08T03:00:00.000Z', hasGradeColumn: true },
              },
              {
                id: '_3100002_1',
                title: '0. 10/6 講義感想',
                contentHandler: 'resource/x-bb-asmt-survey-link',
                modifiedDate: 1791254268063,
                genericReadOnlyData: { dueDate: '2026-10-06T14:59:00.000Z', hasGradeColumn: true },
              },
            ],
          });
        }
        if (u.pathname === '/learn/api/v1/courses/_238205_1/contents/_3100001_1') {
          return okJson({
            id: '_3100001_1',
            title: '6. 11/24 課題',
            contentHandler: 'resource/x-bb-asmt-test-link',
            contentDetail: {
              'resource/x-bb-asmt-test-link': {
                test: { gradingColumn: { id: '_1432374_1', dueDate: '2026-12-08T03:00:00.000Z', possible: 100 } },
              },
            },
          });
        }
        if (u.pathname === '/learn/api/v1/courses/_238205_1/contents/_3100002_1') {
          return okJson({
            id: '_3100002_1',
            title: '0. 10/6 講義感想',
            contentHandler: 'resource/x-bb-asmt-survey-link',
            contentDetail: {
              'resource/x-bb-asmt-survey-link': {
                survey: { gradingColumn: { id: '_1400001_1', dueDate: '2026-10-06T14:59:00.000Z', possible: 100 } },
              },
            },
          });
        }
        if (u.pathname === '/learn/api/v1/courses/_238205_1/gradebook/grades') {
          seenGradeUrls.push(u.toString());
          return okJson({
            results: [
              // 合計計算列（除外されるべき）
              {
                columnId: '_1428833_1',
                effectiveScore: 100,
                submissionStatus: { status: 'NO_STATUS' },
                column: { id: '_1428833_1', columnName: '合計', calculationType: 'CUSTOM', deleted: false },
              },
              // 提出済み（lastAttemptId のみで lastAttempt 未展開 → attempts フォールバックで attemptDate 補完）
              {
                columnId: '_1432374_1',
                status: 'NEEDS_GRADING',
                lastAttemptId: '_17927040_1',
                firstAttemptId: '_17927040_1',
                column: {
                  id: '_1432374_1',
                  contentId: '_3100001_1',
                  columnName: '6. 11/24 課題',
                  calculationType: 'NON_CALCULATED',
                  deleted: false,
                },
              },
              // 未提出 0 点ダミー
              {
                columnId: '_1400001_1',
                effectiveScore: 0,
                displayGrade: { score: 0 },
                submissionStatus: { status: 'NO_STATUS' },
                column: {
                  id: '_1400001_1',
                  contentId: '_3100002_1',
                  columnName: '0. 10/6 講義感想',
                  calculationType: 'NON_CALCULATED',
                  deleted: false,
                },
              },
            ],
          });
        }
        if (u.pathname === '/learn/api/v1/courses/_238205_1/gradebook/attempts/_17927040_1') {
          seenAttemptUrls.push(u.pathname);
          return okJson({
            id: '_17927040_1',
            status: 'COMPLETED',
            attemptDate: '2026-12-07T20:46:14.687Z',
          });
        }
        if (u.pathname === '/learn/api/v1/courses/_238205_1/conversations') return okJson({ results: [] });
        if (u.pathname === '/learn/api/v1/streams/ultra') return okJson({ sv_streamEntries: [] });
        return { status: 404, ok: false, headers: {}, json: {}, text: '{}' };
      },
      async downloadBinary() {
        return { status: 404, ok: false, headers: {}, body: Buffer.alloc(0) };
      },
      async close() {},
    };

    // CleApiClient 単体でも expand=lastAttempt,column を検証
    const apiClient = new CleApiClient({ session: mockSession, requestIntervalMs: 0 });
    const fetchedGrades = await apiClient.fetchCourseGradebookGrades('_238205_1', '_208372_1');
    expect(seenGradeUrls[0]).toContain('expand=lastAttempt,column');
    expect(seenAttemptUrls).toEqual(['/learn/api/v1/courses/_238205_1/gradebook/attempts/_17927040_1']);
    expect(fetchedGrades.find((g) => g.columnId === '_1432374_1')?.lastAttempt?.attemptDate).toBe(
      '2026-12-07T20:46:14.687Z',
    );

    const service = new CleSyncService({
      store,
      attachmentsDir: join(dir, 'attachments'),
      profileDir: join(dir, 'cle-profile'),
      credentialsFile: join(dir, 'cle-credentials.json'),
      configFile: join(dir, 'cle-config.json'),
      pollerStateFile: join(dir, 'cle-poller-state.json'),
      sessionProvider: {
        async openAuthenticatedSession() {
          return { ok: true, session: mockSession, loggedInViaAutoSso: false };
        },
      },
      requestIntervalMs: 0,
      clock,
    });

    const syncRes = await service.sync({ force: true, suppressWebhook: true });
    expect(syncRes.ok).toBe(true);

    const assignments = store.listCleAssignments({ status: 'all' });
    // 合計列 (_1428833_1) は除外され、3件のみ登録される
    expect(assignments).toHaveLength(3);

    const submittedAsmt = store.getCleAssignment('_238205_1', '_3100001_1');
    expect(submittedAsmt?.submissionStatus).toBe('submitted');
    expect(submittedAsmt?.submittedAt).toBe('2026-12-07T20:46:14.687Z');

    const dummyZeroAsmt = store.getCleAssignment('_238205_1', '_3100002_1');
    expect(dummyZeroAsmt?.submissionStatus).toBe('unsubmitted');
    expect(dummyZeroAsmt?.submittedAt).toBeNull();

    const todoOnlyAsmt = store.getCleAssignment('_238205_1', '_888888_1');
    expect(todoOnlyAsmt?.submissionStatus).toBe('unsubmitted');
    expect(todoOnlyAsmt?.title).toBe('ToDo限定課題');

    store.close(false);
  });
});
