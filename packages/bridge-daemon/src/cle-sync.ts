// 大阪大学 CLE 統合同期サービス
// - 3 系統のトリガーのみ（常時定期ポーリングなし）:
//     1. Gmail 即時トリガー (do-not-reply@cle.osaka-u.ac.jp 受信時)
//     2. 深夜日次全量同期 (毎日 JST 03:45 既定, suppressWebhook: true)
//     3. オンデマンド同期 (POST /v1/cle/sync および MCP sync_cle_now)
// - 直列排他実行 + クールダウンレート制限 (全体 5 分 / コース単位 2 分)
// - コース単位 30 分静寂デバウンス (Max Wait 90 分) Webhook 配送
// - 30 日 MFA 切れ / パスワード誤り検知時のサーキットブレーカー + auth_required 即時 1 回通知

import {
  SCHEMA_VERSION,
  safeTruncate,
  systemClock,
  type CleAssignmentRecord,
  type CleAssignmentSubmissionStatus,
  type CleAuthState,
  type CleCourseRecord,
  type CleOrcaWebhookPayload,
  type CleWebhookChangeEventType,
  type CleWebhookChangeItem,
  type Clock,
  type NormalizedMessageEvent,
  type SafeLogger,
  type SqliteHistoryStore,
} from '@orca-social-bridge/core';
import {
  createWebhookDeliverer,
  extractSecretValuesForRedaction,
  UNTRUSTED_DATA_NOTE,
  type WebhookDeliverer,
} from '@orca-social-bridge/orca-sink';
import {
  CleApiClient,
  resolveSubmissionStatus,
  selectTargetUltraCourses,
  type CleAnnouncementItem,
  type CleCourseMembership,
  type CleGradebookGradeEntry,
  type CleParsedContentItem,
  type CleTodoStudentItem,
} from './cle-api.js';
import { cleanupExpiredCleAttachments, syncCleAttachment } from './cle-attachments.js';
import { PlaywrightCleSessionProvider, type CleSessionProvider } from './cle-browser.js';
import {
  DEFAULT_CLE_BASE_URL,
  loadClePollerState,
  loadCleUserConfig,
  saveClePollerStateAtomic,
  type ClePollerState,
} from './cle-state.js';

export type CleSyncTriggerKind = 'gmail' | 'daily' | 'manual' | 'mcp';

export interface CleSyncRequest {
  courseId?: string;
  force?: boolean;
  suppressWebhook?: boolean;
  trigger?: CleSyncTriggerKind;
}

export interface CleSyncCourseChangeItem extends CleWebhookChangeItem {
  contentId?: string;
  columnId?: string | null;
  modifiedAt?: string | null;
  previousSubmissionStatus?: CleAssignmentSubmissionStatus;
  previousDueDate?: string | null;
  previousTitle?: string;
}

export interface CleSyncCourseChanges {
  course: {
    courseId: string;
    courseCode: string | null;
    courseName: string;
    termId: string | null;
    termName: string | null;
    cleUrl: string | null;
  };
  suppressWebhook: boolean;
  changes: CleSyncCourseChangeItem[];
}

export interface CleSyncResult {
  ok: boolean;
  executed: boolean;
  rateLimited: boolean;
  retryAfterSec: number;
  authBlocked: boolean;
  authState: CleAuthState;
  coursesSynced: number;
  assignmentsUpserted: number;
  messagesUpserted: number;
  attachmentsDownloaded: number;
  attachmentsSkipped: number;
  changesDetected: number;
  webhooksQueued: number;
  detectedChanges?: CleSyncCourseChanges[];
  error?: string;
}

export interface CleStatusSummary {
  enabled: true;
  authState: CleAuthState;
  authStateUpdatedAt: string | null;
  authStateReason: string | null;
  lastReauthAt: string | null;
  lastSyncAt: string | null;
  lastDailySyncAt: string | null;
  lastDailySyncDateJst: string | null;
  dailySyncTimeJst: string;
  coursesCount: number;
  activeCoursesCount: number;
  assignmentsCount: number;
  unsubmittedAssignmentsCount: number;
  globalCooldownRemainingSec: number;
  courseCooldownsRemainingSec: Record<string, number>;
  syncing: boolean;
  queuedWebhookCourses: number;
  lastError: string | null;
}

interface PendingCourseWebhookBatch {
  courseId: string;
  courseCode: string | null;
  courseName: string | null;
  termId: string | null;
  termName: string | null;
  cleUrl: string | null;
  firstDetectedAtMs: number;
  lastDetectedAtMs: number;
  deadlineMs: number;
  maxDeadlineMs: number | null;
  itemsByKey: Map<string, CleWebhookChangeItem>;
}

export interface CleSyncServiceOptions {
  store: SqliteHistoryStore;
  attachmentsDir: string;
  profileDir: string;
  credentialsFile: string;
  configFile: string;
  pollerStateFile: string;
  dailySyncTimeJst?: string;
  orcaWebhookUrl?: string;
  orcaWebhookSecret?: string;
  dryRun?: boolean;
  webhookMaxAttempts?: number;
  debounceMs?: number;
  maxWaitMs?: number;
  globalCooldownMs?: number;
  courseCooldownMs?: number;
  attachmentRetentionDays?: number;
  requestIntervalMs?: number;
  browserPath?: string;
  baseUrl?: string;
  sessionProvider?: CleSessionProvider;
  deliver?: WebhookDeliverer<CleOrcaWebhookPayload>;
  webhookFetch?: typeof fetch;
  clock?: Clock;
  sleep?: (ms: number) => Promise<void>;
  logger?: SafeLogger;
  onWebhookPayload?: (payload: CleOrcaWebhookPayload) => void;
}

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function parseDailySyncTimeJst(raw: string | undefined): { hour: number; minute: number; normalized: string } {
  const val = (raw ?? '03:45').trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(val);
  if (!match) {
    throw new Error(`CLE_DAILY_SYNC_TIME は HH:MM 形式で指定してください: ${val}`);
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`CLE_DAILY_SYNC_TIME の時刻が範囲外です: ${val}`);
  }
  return {
    hour,
    minute,
    normalized: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

export function getJstDateParts(nowMs: number): {
  dateStr: string;
  hour: number;
  minute: number;
} {
  const jstDate = new Date(nowMs + JST_OFFSET_MS);
  const y = jstDate.getUTCFullYear();
  const m = String(jstDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(jstDate.getUTCDate()).padStart(2, '0');
  return {
    dateStr: `${y}-${m}-${d}`,
    hour: jstDate.getUTCHours(),
    minute: jstDate.getUTCMinutes(),
  };
}

export function computeNextDailySyncMs(nowMs: number, hour: number, minute: number): number {
  const jstNow = new Date(nowMs + JST_OFFSET_MS);
  const y = jstNow.getUTCFullYear();
  const m = jstNow.getUTCMonth();
  const d = jstNow.getUTCDate();
  const candidateToday = Date.UTC(y, m, d, hour, minute, 0, 0) - JST_OFFSET_MS;
  if (candidateToday > nowMs) {
    return candidateToday;
  }
  return Date.UTC(y, m, d + 1, hour, minute, 0, 0) - JST_OFFSET_MS;
}

export class CleSyncService {
  private readonly store: SqliteHistoryStore;
  private readonly attachmentsDir: string;
  private readonly configFile: string;
  private readonly pollerStateFile: string;
  private readonly dailyTime: { hour: number; minute: number; normalized: string };
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly globalCooldownMs: number;
  private readonly courseCooldownMs: number;
  private readonly attachmentRetentionDays: number;
  private readonly requestIntervalMs: number;
  private readonly baseUrl: string;
  private readonly sessionProvider: CleSessionProvider;
  private readonly deliver: WebhookDeliverer<CleOrcaWebhookPayload>;
  private readonly clock: Clock;
  private readonly sleepFn?: (ms: number) => Promise<void>;
  private readonly logger?: SafeLogger;
  private readonly onWebhookPayload?: (payload: CleOrcaWebhookPayload) => void;

  private state: ClePollerState;
  private syncChain: Promise<unknown> = Promise.resolve();
  private activeSyncCount = 0;

  private readonly pendingWebhooks = new Map<string, PendingCourseWebhookBatch>();
  private webhookTimer: unknown = undefined;
  private webhookDispatchChain: Promise<void> = Promise.resolve();

  private dailyTimer: unknown = undefined;
  private nextDailyTargetMs = 0;
  private started = false;

  constructor(opts: CleSyncServiceOptions) {
    this.store = opts.store;
    this.attachmentsDir = opts.attachmentsDir;
    this.configFile = opts.configFile;
    this.pollerStateFile = opts.pollerStateFile;
    this.dailyTime = parseDailySyncTimeJst(opts.dailySyncTimeJst);
    this.debounceMs = Math.max(0, opts.debounceMs ?? 1_800_000);
    this.maxWaitMs = Math.max(0, opts.maxWaitMs ?? 5_400_000);
    this.globalCooldownMs = Math.max(0, opts.globalCooldownMs ?? 300_000);
    this.courseCooldownMs = Math.max(0, opts.courseCooldownMs ?? 120_000);
    this.attachmentRetentionDays = Math.max(0, opts.attachmentRetentionDays ?? 90);
    this.requestIntervalMs = Math.max(0, opts.requestIntervalMs ?? 400);
    this.baseUrl = (opts.baseUrl ?? DEFAULT_CLE_BASE_URL).replace(/\/+$/, '');
    this.clock = opts.clock ?? systemClock;
    this.sleepFn = opts.sleep;
    this.logger = opts.logger;
    this.onWebhookPayload = opts.onWebhookPayload;

    this.sessionProvider =
      opts.sessionProvider ??
      new PlaywrightCleSessionProvider({
        profileDir: opts.profileDir,
        credentialsFile: opts.credentialsFile,
        browserPath: opts.browserPath,
        baseUrl: this.baseUrl,
      });

    const orcaUrl = opts.orcaWebhookUrl?.trim() ?? '';
    const orcaSecret = opts.orcaWebhookSecret?.trim() ?? '';
    if (this.logger) {
      if (orcaUrl) this.logger.registerSecret(orcaUrl);
      for (const s of extractSecretValuesForRedaction(orcaSecret)) {
        this.logger.registerSecret(s);
      }
    }

    this.deliver =
      opts.deliver ??
      createWebhookDeliverer<CleOrcaWebhookPayload>({
        url: orcaUrl,
        secret: orcaSecret,
        dryRun: Boolean(opts.dryRun) || orcaUrl.length === 0,
        maxAttempts: opts.webhookMaxAttempts,
        logger: this.logger,
        fetch: opts.webhookFetch,
        now: opts.clock ? () => opts.clock!.now() : undefined,
      });

    this.state = loadClePollerState(this.pollerStateFile, this.logger);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const now = this.clock.now();
    this.nextDailyTargetMs = computeNextDailySyncMs(now, this.dailyTime.hour, this.dailyTime.minute);
    this.scheduleNextDailyCheck();
    this.rescheduleWebhookTimer();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.dailyTimer !== undefined) {
      this.clock.clearTimeout(this.dailyTimer);
      this.dailyTimer = undefined;
    }
    if (this.webhookTimer !== undefined) {
      this.clock.clearTimeout(this.webhookTimer);
      this.webhookTimer = undefined;
    }
    await this.whenIdle();
  }

  async whenIdle(): Promise<void> {
    await this.syncChain.catch(() => {});
    await this.webhookDispatchChain.catch(() => {});
  }

  reloadStateFromDisk(): void {
    this.state = loadClePollerState(this.pollerStateFile, this.logger);
  }

  private persistState(): void {
    try {
      saveClePollerStateAtomic(this.pollerStateFile, this.state);
    } catch (err) {
      this.logger?.warn(
        `CLE 状態ファイル保存に失敗しました (${this.pollerStateFile}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  getStatus(): CleStatusSummary {
    const now = this.clock.now();
    this.reloadStateFromDisk();
    const dbStats = this.store.getCleStats(now);

    const globalRemaining =
      this.state.lastGlobalSyncAtMs !== null
        ? Math.max(0, Math.ceil((this.state.lastGlobalSyncAtMs + this.globalCooldownMs - now) / 1000))
        : 0;

    const courseCooldowns: Record<string, number> = {};
    for (const [cid, ts] of Object.entries(this.state.lastCourseSyncAtMs)) {
      const rem = Math.max(0, Math.ceil((ts + this.courseCooldownMs - now) / 1000));
      if (rem > 0) courseCooldowns[cid] = rem;
    }

    return {
      enabled: true,
      authState: this.state.authState,
      authStateUpdatedAt: this.state.authStateUpdatedAt,
      authStateReason: this.state.authStateReason,
      lastReauthAt: this.state.lastReauthAt,
      lastSyncAt: this.state.lastSyncAt,
      lastDailySyncAt: this.state.lastDailySyncAt,
      lastDailySyncDateJst: this.state.lastDailySyncDateJst,
      dailySyncTimeJst: this.dailyTime.normalized,
      coursesCount: dbStats.coursesCount,
      activeCoursesCount: dbStats.activeCoursesCount,
      assignmentsCount: dbStats.assignmentsCount,
      unsubmittedAssignmentsCount: dbStats.unsubmittedAssignmentsCount,
      globalCooldownRemainingSec: globalRemaining,
      courseCooldownsRemainingSec: courseCooldowns,
      syncing: this.activeSyncCount > 0,
      queuedWebhookCourses: this.pendingWebhooks.size,
      lastError: this.state.lastError,
    };
  }

  private scheduleNextDailyCheck(): void {
    if (!this.started) return;
    if (this.dailyTimer !== undefined) {
      this.clock.clearTimeout(this.dailyTimer);
      this.dailyTimer = undefined;
    }
    const now = this.clock.now();
    const remaining = Math.max(1000, this.nextDailyTargetMs - now);
    // 長時間スリープ時の時刻ズレにも追従できるよう最大 15 分ごとに再評価する
    const stepMs = Math.min(remaining, 15 * 60_000);
    this.dailyTimer = this.clock.setTimeout(() => {
      this.dailyTimer = undefined;
      if (!this.started) return;
      void this.checkDailySyncDue();
    }, stepMs);
  }

  private async checkDailySyncDue(): Promise<void> {
    const now = this.clock.now();
    if (now >= this.nextDailyTargetMs) {
      const todayJst = getJstDateParts(now).dateStr;
      if (this.state.lastDailySyncDateJst !== todayJst) {
        await this.sync({
          force: true,
          suppressWebhook: true,
          trigger: 'daily',
        });
      }
      this.nextDailyTargetMs = computeNextDailySyncMs(
        this.clock.now() + 1000,
        this.dailyTime.hour,
        this.dailyTime.minute,
      );
    }
    if (this.started) {
      this.scheduleNextDailyCheck();
    }
  }

  /**
   * Gmail ポーラーが `do-not-reply@cle.osaka-u.ac.jp` を検知した際の即時同期キック。
   */
  async triggerFromGmail(opts: {
    courseCodes?: readonly string[];
    messageId?: string;
    subject?: string;
  }): Promise<CleSyncResult[]> {
    const codes = (opts.courseCodes ?? []).map((c) => c.trim()).filter(Boolean);
    const resolvedCourseIds: string[] = [];
    for (const code of codes) {
      const course = this.store.getCleCourse(code);
      if (course && !resolvedCourseIds.includes(course.courseId)) {
        resolvedCourseIds.push(course.courseId);
      }
    }

    if (resolvedCourseIds.length > 0) {
      const results: CleSyncResult[] = [];
      for (const cid of resolvedCourseIds) {
        results.push(
          await this.sync({
            courseId: cid,
            force: false,
            suppressWebhook: false,
            trigger: 'gmail',
          }),
        );
      }
      return results;
    }

    return [
      await this.sync({
        force: false,
        suppressWebhook: false,
        trigger: 'gmail',
      }),
    ];
  }

  /**
   * 単一実行キュー上で CLE 同期を実行する。
   */
  sync(request: CleSyncRequest = {}): Promise<CleSyncResult> {
    const run = this.syncChain.then(async () => {
      this.activeSyncCount += 1;
      try {
        return await this.executeSync(request);
      } finally {
        this.activeSyncCount -= 1;
      }
    });
    this.syncChain = run.catch(() => {});
    return run;
  }

  private resolveTargetCourseId(rawCourseId: string | undefined): string | undefined {
    const trimmed = rawCourseId?.trim();
    if (!trimmed) return undefined;
    const found = this.store.getCleCourse(trimmed);
    return found ? found.courseId : trimmed;
  }

  private async executeSync(request: CleSyncRequest): Promise<CleSyncResult> {
    const startMs = Date.now();
    const now = this.clock.now();
    const nowIso = new Date(now).toISOString();
    const triggerKind = request.trigger ?? 'manual';
    const suppressWebhook = Boolean(request.suppressWebhook);
    const force = Boolean(request.force);
    const targetCourseId = this.resolveTargetCourseId(request.courseId);

    this.reloadStateFromDisk();

    // 1. サーキットブレーカー: mfa_required / auth_failed 中は絶対にヘッドレスログインを行わない
    if (this.state.authState !== 'ok') {
      this.logger?.warn(
        `CLE 同期をスキップしました (trigger=${triggerKind}, authState=${this.state.authState})`,
      );
      return {
        ok: false,
        executed: false,
        rateLimited: false,
        retryAfterSec: 0,
        authBlocked: true,
        authState: this.state.authState,
        coursesSynced: 0,
        assignmentsUpserted: 0,
        messagesUpserted: 0,
        attachmentsDownloaded: 0,
        attachmentsSkipped: 0,
        changesDetected: 0,
        webhooksQueued: 0,
        error: `CLE 認証状態が ${this.state.authState} のため同期を停止中です。pnpm cle:auth で再認証してください。`,
      };
    }

    // 2. レート制限チェック
    if (!force) {
      if (targetCourseId) {
        const lastCourse = this.state.lastCourseSyncAtMs[targetCourseId] ?? 0;
        const lastGlobal = this.state.lastGlobalSyncAtMs ?? 0;
        const effectiveLast = Math.max(lastCourse, lastGlobal);
        const cooldownWindow = lastCourse >= lastGlobal ? this.courseCooldownMs : this.courseCooldownMs;
        if (effectiveLast > 0 && now - effectiveLast < cooldownWindow) {
          const retryAfterSec = Math.max(1, Math.ceil((effectiveLast + cooldownWindow - now) / 1000));
          this.logger?.info(
            `CLE 同期はクールダウン中のためスキップしました (trigger=${triggerKind}, courseId=${targetCourseId}, retryAfterSec=${retryAfterSec})`,
          );
          return {
            ok: false,
            executed: false,
            rateLimited: true,
            retryAfterSec,
            authBlocked: false,
            authState: this.state.authState,
            coursesSynced: 0,
            assignmentsUpserted: 0,
            messagesUpserted: 0,
            attachmentsDownloaded: 0,
            attachmentsSkipped: 0,
            changesDetected: 0,
            webhooksQueued: 0,
          };
        }
      } else {
        const lastGlobal = this.state.lastGlobalSyncAtMs ?? 0;
        if (lastGlobal > 0 && now - lastGlobal < this.globalCooldownMs) {
          const retryAfterSec = Math.max(1, Math.ceil((lastGlobal + this.globalCooldownMs - now) / 1000));
          this.logger?.info(
            `CLE 同期は全体クールダウン中のためスキップしました (trigger=${triggerKind}, retryAfterSec=${retryAfterSec})`,
          );
          return {
            ok: false,
            executed: false,
            rateLimited: true,
            retryAfterSec,
            authBlocked: false,
            authState: this.state.authState,
            coursesSynced: 0,
            assignmentsUpserted: 0,
            messagesUpserted: 0,
            attachmentsDownloaded: 0,
            attachmentsSkipped: 0,
            changesDetected: 0,
            webhooksQueued: 0,
          };
        }
      }
    }

    this.logger?.info(
      `CLE 同期を開始します (trigger=${triggerKind}, targetCourseId=${targetCourseId ?? 'all'}, force=${force}, suppressWebhook=${suppressWebhook})`,
    );

    // 3. 認証済みブラウザセッション確立
    const sessionRes = await this.sessionProvider.openAuthenticatedSession({
      baseUrl: this.baseUrl,
      logger: this.logger,
    });

    if (!sessionRes.ok) {
      await this.handleAuthFailureTransition(sessionRes.authState, sessionRes.reason, now);
      return {
        ok: false,
        executed: false,
        rateLimited: false,
        retryAfterSec: 0,
        authBlocked: true,
        authState: sessionRes.authState,
        coursesSynced: 0,
        assignmentsUpserted: 0,
        messagesUpserted: 0,
        attachmentsDownloaded: 0,
        attachmentsSkipped: 0,
        changesDetected: 0,
        webhooksQueued: 0,
        error: `CLE 認証失敗 (${sessionRes.authState}): ${sessionRes.reason}`,
      };
    }

    const session = sessionRes.session;
    let coursesSynced = 0;
    let assignmentsUpserted = 0;
    let messagesUpserted = 0;
    let attachmentsDownloaded = 0;
    let attachmentsSkipped = 0;
    let changesDetected = 0;
    let webhooksQueued = 0;
    const detectedChanges: CleSyncCourseChanges[] = [];

    try {
      const api = new CleApiClient({
        session,
        requestIntervalMs: this.requestIntervalMs,
        sleep: this.sleepFn,
      });
      const userConfig = loadCleUserConfig(this.configFile, this.logger);

      const me = await api.fetchMe();
      const terms = await api.fetchTerms();
      const memberships = await api.fetchMemberships();
      const todoItems = await api.fetchTodoStudentItems();

      let targetMemberships: CleCourseMembership[];
      if (targetCourseId) {
        targetMemberships = memberships.filter(
          (m) =>
            m.course &&
            m.course.isAvailable === true &&
            m.course.ultraStatus === 'ULTRA' &&
            !m.course.isClosed &&
            !m.course.isOrganization &&
            (m.course.id === targetCourseId ||
              m.course.courseId === targetCourseId ||
              m.course.displayId === targetCourseId),
        );
      } else {
        targetMemberships = selectTargetUltraCourses(memberships, terms, userConfig, now);
      }

      const termLookup = new Map(terms.map((t) => [t.id, t]));
      let streamCachePromise: Promise<CleAnnouncementItem[]> | null = null;
      const getStreamCache = () => {
        if (!streamCachePromise) {
          streamCachePromise = api.fetchUltraStreamAnnouncements();
        }
        return streamCachePromise;
      };

      for (const membership of targetMemberships) {
        const c = membership.course;
        const termMeta = c.term ?? (c.termId ? termLookup.get(c.termId) : undefined) ?? null;
        const termId = c.termId ?? termMeta?.id ?? null;
        const termName = termMeta?.name ?? null;
        const courseCode = (c.courseId || c.displayId || c.id).trim();
        const courseName = (c.displayName || c.name || courseCode).trim();
        const courseUrl =
          c.externalAccessUrl?.trim() ||
          `${this.baseUrl}/ultra/courses/${encodeURIComponent(c.id)}/outline`;
        const conversationKey = `cle:course:${c.id}`;
        const termSlug = termName ?? termId ?? 'current-term';
        const courseSlug = `${courseCode}_${c.id}`;

        const courseRecord: CleCourseRecord = {
          courseId: c.id,
          courseCode,
          courseName,
          termId,
          termName,
          termStartDate: termMeta?.startDate ?? null,
          termEndDate: termMeta?.endDate ?? null,
          ultraStatus: c.ultraStatus,
          isAvailable: c.isAvailable,
          isClosed: Boolean(c.isClosed),
          cleUrl: courseUrl,
          lastSyncedAt: nowIso,
          updatedAt: nowIso,
        };
        this.store.upsertCleCourse(courseRecord);

        const contents = await api.fetchCourseContentsTree(c.id);
        const gradeEntries = await api.fetchCourseGradebookGrades(c.id, me.id);
        const courseMessages = await api.fetchCourseMessages(c.id);
        const announcements = await api.fetchCourseAnnouncements(c.id, getStreamCache);

        // 課題の詳細・説明が不足している項目のみ /contents/{contentId} で補完
        const enrichedContents: CleParsedContentItem[] = [];
        for (const item of contents) {
          if (
            item.isAssignment &&
            (!item.columnId || !item.descriptionText) &&
            (item.contentHandler === 'resource/x-bb-asmt-test-link' ||
              item.contentHandler === 'resource/x-bb-asmt-survey-link' ||
              item.contentHandler === 'resource/x-bb-assignment')
          ) {
            const existingAsmt = this.store.getCleAssignment(c.id, item.contentId);
            if (!existingAsmt || existingAsmt.modifiedAt !== item.modifiedAt) {
              const detailed = await api.fetchContentDetail(c.id, item.contentId);
              if (detailed) {
                enrichedContents.push(detailed);
                continue;
              }
            }
          }
          enrichedContents.push(item);
        }

        // Gradebook ステータス索引（contentId -> gradeEntry, columnId -> gradeEntry）
        const gradeByContentId = new Map<string, CleGradebookGradeEntry>();
        const gradeByColumnId = new Map<string, CleGradebookGradeEntry>();
        for (const g of gradeEntries) {
          if (g.columnId) gradeByColumnId.set(g.columnId, g);
          if (g.column?.contentId) gradeByContentId.set(g.column.contentId, g);
        }

        const courseTodoByContentId = new Map<string, CleTodoStudentItem>();
        const courseTodoByColumnId = new Map<string, CleTodoStudentItem>();
        for (const t of todoItems) {
          if (t.courseId && t.courseId !== c.id) continue;
          if (t.contentId) courseTodoByContentId.set(t.contentId, t);
          if (t.columnId) courseTodoByColumnId.set(t.columnId, t);
        }

        const courseChanges: CleSyncCourseChangeItem[] = [];
        const eventsToIngest: NormalizedMessageEvent[] = [];

        const candidateMsgIds = [
          ...enrichedContents.filter((x) => !x.isFolder).map((x) => `cle:content:${x.contentId}`),
          ...courseMessages.map((m) => `cle:msg:${m.id}`),
          ...announcements.map((a) => `cle:ann:${a.id}`),
        ];
        const existingContentMsgs = new Set<string>();
        for (let i = 0; i < candidateMsgIds.length; i += 400) {
          const chunk = candidateMsgIds.slice(i, i + 400);
          const statusMap = this.store.getMessagesStatus(conversationKey, chunk);
          for (const msgId of statusMap.keys()) {
            existingContentMsgs.add(msgId);
          }
        }

        const seenAssignmentContentIds = new Set<string>();

        // 1) コンテンツツリー処理（資料＋課題）
        for (const item of enrichedContents) {
          if (item.isFolder) continue;

          const messageId = `cle:content:${item.contentId}`;
          const isNewMessage = !existingContentMsgs.has(messageId);
          const downloadedAtts: Array<{
            id: string;
            filename: string;
            mimeType: string | null;
            size: number | null;
            localPath: string | null;
          }> = [];

          // 添付ダウンロード
          for (const attRef of item.attachments) {
            const dl = await syncCleAttachment({
              store: this.store,
              session,
              attachmentsDir: this.attachmentsDir,
              courseId: c.id,
              termSlug,
              courseSlug,
              contentId: item.contentId,
              messageId,
              conversationKey,
              ref: attRef,
              nowMs: now,
              logger: this.logger,
            });
            if (dl.status === 'downloaded') attachmentsDownloaded += 1;
            else if (dl.status === 'skipped_existing' || dl.status === 'skipped_purged') attachmentsSkipped += 1;
            downloadedAtts.push({
              id: dl.attachmentKey,
              filename: dl.filename,
              mimeType: dl.mimeType,
              size: dl.downloadedBytes ?? attRef.fileSize,
              localPath: dl.localPath,
            });
          }

          if (item.isAssignment) {
            seenAssignmentContentIds.add(item.contentId);
            const grade =
              gradeByContentId.get(item.contentId) ??
              (item.columnId ? gradeByColumnId.get(item.columnId) : undefined);
            const todo =
              courseTodoByContentId.get(item.contentId) ??
              (item.columnId ? courseTodoByColumnId.get(item.columnId) : undefined);

            const subInfo = grade
              ? resolveSubmissionStatus(grade)
              : {
                  status: (todo ? 'unsubmitted' : 'unknown') as CleAssignmentSubmissionStatus,
                  submittedAt: null,
                  score: null,
                  possiblePoints: item.possiblePoints ?? todo?.possiblePoints ?? null,
                };

            const prevAsmt = this.store.getCleAssignment(c.id, item.contentId);
            const nextDueDate = item.dueDate ?? todo?.dueDate ?? grade?.column?.dueDate ?? null;

            const record: CleAssignmentRecord = {
              courseId: c.id,
              contentId: item.contentId,
              columnId: item.columnId ?? grade?.columnId ?? todo?.columnId ?? null,
              title: item.title,
              description: item.descriptionText,
              contentHandler: item.contentHandler,
              dueDate: nextDueDate,
              submissionStatus: subInfo.status,
              submittedAt: subInfo.submittedAt,
              score: subInfo.score,
              possiblePoints: subInfo.possiblePoints ?? item.possiblePoints ?? todo?.possiblePoints ?? null,
              cleUrl: item.cleUrl,
              modifiedAt: item.modifiedAt,
              updatedAt: nowIso,
            };
            this.store.upsertCleAssignment(record);
            assignmentsUpserted += 1;

            let changeType: CleWebhookChangeEventType | null = null;
            if (!prevAsmt) {
              changeType = 'assignment_added';
            } else if (
              (prevAsmt.submissionStatus === 'unsubmitted' || prevAsmt.submissionStatus === 'unknown') &&
              (record.submissionStatus === 'submitted' || record.submissionStatus === 'graded')
            ) {
              changeType = 'assignment_submitted';
            } else if (
              prevAsmt.dueDate !== record.dueDate ||
              prevAsmt.title !== record.title ||
              prevAsmt.modifiedAt !== record.modifiedAt ||
              prevAsmt.submissionStatus !== record.submissionStatus
            ) {
              changeType = 'assignment_updated';
            }

            if (changeType) {
              const changeOccurredAt =
                changeType === 'assignment_submitted'
                  ? (record.submittedAt ?? nowIso)
                  : changeType === 'assignment_updated'
                    ? nowIso
                    : (item.modifiedAt ?? nowIso);
              courseChanges.push({
                id: item.contentId,
                contentId: item.contentId,
                columnId: record.columnId,
                modifiedAt: item.modifiedAt,
                eventType: changeType,
                title: record.title,
                content: safeTruncate(
                  [
                    record.description,
                    record.dueDate ? `締切: ${record.dueDate}` : '',
                    `提出状態: ${record.submissionStatus}`,
                  ]
                    .filter(Boolean)
                    .join('\n'),
                  1200,
                ),
                dueDate: record.dueDate,
                submissionStatus: record.submissionStatus,
                submittedAt: record.submittedAt,
                previousSubmissionStatus: prevAsmt?.submissionStatus,
                previousDueDate: prevAsmt?.dueDate ?? null,
                previousTitle: prevAsmt?.title,
                cleUrl: record.cleUrl,
                ...(downloadedAtts.length > 0
                  ? {
                      attachments: downloadedAtts.map((a) => ({
                        filename: a.filename,
                        mimeType: a.mimeType,
                        localPath: a.localPath,
                      })),
                    }
                  : {}),
                occurredAt: changeOccurredAt,
              });
            }
          } else if (item.isMaterial && isNewMessage) {
            courseChanges.push({
              id: item.contentId,
              contentId: item.contentId,
              modifiedAt: item.modifiedAt,
              eventType: 'material_added',
              title: item.title,
              content: safeTruncate(item.descriptionText || item.title, 1200),
              cleUrl: item.cleUrl,
              ...(downloadedAtts.length > 0
                ? {
                    attachments: downloadedAtts.map((a) => ({
                      filename: a.filename,
                      mimeType: a.mimeType,
                      localPath: a.localPath,
                    })),
                  }
                : {}),
              occurredAt: item.modifiedAt ?? nowIso,
            });
          }

          // SQLite 統一メッセージ格納（FTS5/検索・振り返り対応）
          const contentLines = [
            item.isAssignment ? `[課題] ${item.title}` : `[資料] ${item.title}`,
            item.descriptionText,
            item.dueDate ? `締切: ${item.dueDate}` : '',
            downloadedAtts.length > 0
              ? `添付: ${downloadedAtts.map((a) => a.filename).join(', ')}`
              : '',
          ].filter(Boolean);

          eventsToIngest.push({
            schemaVersion: SCHEMA_VERSION,
            platform: 'cle',
            source: 'cle-sync',
            eventType: 'history_message',
            deliveryMode: 'backfill',
            conversationKey,
            scope: 'guild',
            guild: { id: termId ?? 'cle', name: termName ?? 'Osaka Univ CLE' },
            channel: { id: c.id, name: `${courseCode} : ${courseName}` },
            message: {
              id: messageId,
              authorId: `cle:course:${c.id}`,
              authorName: courseName,
              authorIsBot: false,
              isSelf: false,
              mentionsSelf: false,
              mentionedUserIds: [],
              repliedToUserId: null,
              content: safeTruncate(contentLines.join('\n'), 2000),
              forwards: [],
              attachments: downloadedAtts.map((a) => ({
                id: a.id,
                filename: a.filename,
                contentType: a.mimeType,
                size: a.size,
                width: null,
                height: null,
                description: null,
                localPath: a.localPath,
                downloadStatus: a.localPath ? 'downloaded' : 'failed',
              })),
              embedCount: 0,
              timestamp: item.modifiedAt ?? nowIso,
              capturedAt: nowIso,
              jumpUrl: item.cleUrl,
              captureOrigin: 'rest_history',
            },
          });
        }

        // 2) コンテンツツリーに未出現の Gradebook / ToDo 課題も取り込む（計算列・合計列は除外）
        for (const grade of gradeEntries) {
          if (!grade.column || grade.column.deleted) continue;
          if (grade.column.calculationType && grade.column.calculationType !== 'NON_CALCULATED') {
            continue;
          }
          const colContentId = grade.column.contentId?.trim() || `column:${grade.columnId}`;
          if (seenAssignmentContentIds.has(colContentId)) continue;
          seenAssignmentContentIds.add(colContentId);

          const subInfo = resolveSubmissionStatus(grade);
          const todo = courseTodoByColumnId.get(grade.columnId);
          const title =
            grade.column.effectiveColumnName?.trim() ||
            grade.column.columnName?.trim() ||
            todo?.title ||
            colContentId;
          const dueDateRaw = grade.column.dueDate ?? todo?.dueDate ?? null;
          const dueDate =
            typeof dueDateRaw === 'string' && Number.isFinite(Date.parse(dueDateRaw))
              ? new Date(dueDateRaw).toISOString()
              : null;

          const prevAsmt = this.store.getCleAssignment(c.id, colContentId);
          const record: CleAssignmentRecord = {
            courseId: c.id,
            contentId: colContentId,
            columnId: grade.columnId,
            title,
            description: '',
            contentHandler: grade.column.scoreProviderHandle ?? null,
            dueDate,
            submissionStatus: subInfo.status,
            submittedAt: subInfo.submittedAt,
            score: subInfo.score,
            possiblePoints: subInfo.possiblePoints,
            cleUrl: courseUrl,
            modifiedAt: grade.lastAttempt?.modifiedDate ?? nowIso,
            updatedAt: nowIso,
          };
          this.store.upsertCleAssignment(record);
          assignmentsUpserted += 1;

          let changeType: CleWebhookChangeEventType | null = null;
          if (!prevAsmt) {
            changeType = 'assignment_added';
          } else if (
            (prevAsmt.submissionStatus === 'unsubmitted' || prevAsmt.submissionStatus === 'unknown') &&
            (record.submissionStatus === 'submitted' || record.submissionStatus === 'graded')
          ) {
            changeType = 'assignment_submitted';
          } else if (
            prevAsmt.dueDate !== record.dueDate ||
            prevAsmt.title !== record.title ||
            prevAsmt.submissionStatus !== record.submissionStatus
          ) {
            changeType = 'assignment_updated';
          }
          if (changeType) {
            courseChanges.push({
              id: colContentId,
              contentId: colContentId,
              columnId: record.columnId,
              modifiedAt: record.modifiedAt,
              eventType: changeType,
              title: record.title,
              content: safeTruncate(
                [record.dueDate ? `締切: ${record.dueDate}` : '', `提出状態: ${record.submissionStatus}`]
                  .filter(Boolean)
                  .join('\n'),
                1200,
              ),
              dueDate: record.dueDate,
              submissionStatus: record.submissionStatus,
              submittedAt: record.submittedAt,
              previousSubmissionStatus: prevAsmt?.submissionStatus,
              previousDueDate: prevAsmt?.dueDate ?? null,
              previousTitle: prevAsmt?.title,
              cleUrl: record.cleUrl,
              occurredAt:
                changeType === 'assignment_submitted' ? (record.submittedAt ?? nowIso) : nowIso,
            });
          }
        }

        // 2b) gradebook/grades に未掲載だが todo/studentItems に載っている課題を unsubmitted として取り込む
        for (const todo of todoItems) {
          if (todo.courseId !== c.id) continue;
          const todoContentId = todo.contentId?.trim() || (todo.columnId ? `column:${todo.columnId}` : '');
          if (!todoContentId || seenAssignmentContentIds.has(todoContentId)) continue;
          seenAssignmentContentIds.add(todoContentId);

          const prevAsmt = this.store.getCleAssignment(c.id, todoContentId);
          const record: CleAssignmentRecord = {
            courseId: c.id,
            contentId: todoContentId,
            columnId: todo.columnId,
            title: todo.title,
            description: '',
            contentHandler: todo.scoreProviderHandle,
            dueDate: todo.dueDate,
            submissionStatus: 'unsubmitted',
            submittedAt: null,
            score: null,
            possiblePoints: todo.possiblePoints,
            cleUrl: courseUrl,
            modifiedAt: nowIso,
            updatedAt: nowIso,
          };
          this.store.upsertCleAssignment(record);
          assignmentsUpserted += 1;

          let todoChangeType: CleWebhookChangeEventType | null = null;
          if (!prevAsmt) {
            todoChangeType = 'assignment_added';
          } else if (
            prevAsmt.dueDate !== record.dueDate ||
            prevAsmt.title !== record.title ||
            prevAsmt.submissionStatus !== record.submissionStatus
          ) {
            todoChangeType = 'assignment_updated';
          }
          if (todoChangeType) {
            courseChanges.push({
              id: todoContentId,
              contentId: todoContentId,
              columnId: record.columnId,
              modifiedAt: record.modifiedAt,
              eventType: todoChangeType,
              title: record.title,
              content: safeTruncate(
                [record.dueDate ? `締切: ${record.dueDate}` : '', `提出状態: ${record.submissionStatus}`]
                  .filter(Boolean)
                  .join('\n'),
                1200,
              ),
              dueDate: record.dueDate,
              submissionStatus: record.submissionStatus,
              submittedAt: null,
              previousSubmissionStatus: prevAsmt?.submissionStatus,
              previousDueDate: prevAsmt?.dueDate ?? null,
              previousTitle: prevAsmt?.title,
              cleUrl: record.cleUrl,
              occurredAt: nowIso,
            });
          }
        }

        // 3) コースメッセージ格納
        for (const msg of courseMessages) {
          const messageId = `cle:msg:${msg.id}`;
          const isNew = !existingContentMsgs.has(messageId);
          const isSelf = Boolean(msg.senderId && msg.senderId === me.id);
          if (isNew && !isSelf) {
            courseChanges.push({
              id: msg.id,
              eventType: 'message_added',
              title: `メッセージ (${msg.senderName})`,
              content: safeTruncate(msg.bodyText, 1200),
              cleUrl: msg.cleUrl,
              occurredAt: msg.postDate ?? nowIso,
            });
          }

          eventsToIngest.push({
            schemaVersion: SCHEMA_VERSION,
            platform: 'cle',
            source: 'cle-sync',
            eventType: 'history_message',
            deliveryMode: 'backfill',
            conversationKey,
            scope: 'guild',
            guild: { id: termId ?? 'cle', name: termName ?? 'Osaka Univ CLE' },
            channel: { id: c.id, name: `${courseCode} : ${courseName}` },
            message: {
              id: messageId,
              authorId: msg.senderId,
              authorName: msg.senderName,
              authorIsBot: false,
              isSelf,
              mentionsSelf: false,
              mentionedUserIds: [],
              repliedToUserId: null,
              content: safeTruncate(`[コースメッセージ] ${msg.bodyText}`, 2000),
              forwards: [],
              attachments: [],
              embedCount: 0,
              timestamp: msg.postDate ?? nowIso,
              capturedAt: nowIso,
              jumpUrl: msg.cleUrl,
              captureOrigin: 'rest_history',
            },
          });
        }

        // 4) コースアナウンス格納
        for (const ann of announcements) {
          const messageId = `cle:ann:${ann.id}`;
          const isNew = !existingContentMsgs.has(messageId);
          const annAtts: Array<{
            id: string;
            filename: string;
            mimeType: string | null;
            size: number | null;
            localPath: string | null;
          }> = [];
          for (const attRef of ann.attachments) {
            const dl = await syncCleAttachment({
              store: this.store,
              session,
              attachmentsDir: this.attachmentsDir,
              courseId: c.id,
              termSlug,
              courseSlug,
              contentId: ann.id,
              messageId,
              conversationKey,
              ref: attRef,
              nowMs: now,
              logger: this.logger,
            });
            if (dl.status === 'downloaded') attachmentsDownloaded += 1;
            else if (dl.status === 'skipped_existing' || dl.status === 'skipped_purged') attachmentsSkipped += 1;
            annAtts.push({
              id: dl.attachmentKey,
              filename: dl.filename,
              mimeType: dl.mimeType,
              size: dl.downloadedBytes ?? attRef.fileSize,
              localPath: dl.localPath,
            });
          }

          if (isNew) {
            courseChanges.push({
              id: ann.id,
              eventType: 'announcement_added',
              title: ann.title,
              content: safeTruncate(ann.bodyText || ann.title, 1200),
              cleUrl: ann.cleUrl,
              ...(annAtts.length > 0
                ? {
                    attachments: annAtts.map((a) => ({
                      filename: a.filename,
                      mimeType: a.mimeType,
                      localPath: a.localPath,
                    })),
                  }
                : {}),
              occurredAt: ann.postedAt ?? nowIso,
            });
          }

          eventsToIngest.push({
            schemaVersion: SCHEMA_VERSION,
            platform: 'cle',
            source: 'cle-sync',
            eventType: 'history_message',
            deliveryMode: 'backfill',
            conversationKey,
            scope: 'guild',
            guild: { id: termId ?? 'cle', name: termName ?? 'Osaka Univ CLE' },
            channel: { id: c.id, name: `${courseCode} : ${courseName}` },
            message: {
              id: messageId,
              authorId: `cle:course:${c.id}`,
              authorName: ann.authorName,
              authorIsBot: false,
              isSelf: false,
              mentionsSelf: false,
              mentionedUserIds: [],
              repliedToUserId: null,
              content: safeTruncate(`[アナウンス] ${ann.title}\n${ann.bodyText}`, 2000),
              forwards: [],
              attachments: annAtts.map((a) => ({
                id: a.id,
                filename: a.filename,
                contentType: a.mimeType,
                size: a.size,
                width: null,
                height: null,
                description: null,
                localPath: a.localPath,
                downloadStatus: a.localPath ? 'downloaded' : 'failed',
              })),
              embedCount: 0,
              timestamp: ann.postedAt ?? nowIso,
              capturedAt: nowIso,
              jumpUrl: ann.cleUrl,
              captureOrigin: 'rest_history',
            },
          });
        }

        if (eventsToIngest.length > 0) {
          const ingestRes = this.store.ingestBatch({ events: eventsToIngest });
          messagesUpserted += ingestRes.messagesUpserted;
          // 既にダウンロード済みの添付パスを message_attachments に反映
          for (const ev of eventsToIngest) {
            for (const att of ev.message.attachments) {
              if (att.localPath) {
                this.store.updateAttachmentDownloadState({
                  platform: 'cle',
                  conversationKey: ev.conversationKey,
                  messageId: ev.message.id,
                  attachmentId: att.id,
                  filename: att.filename,
                  contentType: att.contentType,
                  declaredSize: att.size,
                  downloadStatus: 'downloaded',
                  localPath: att.localPath,
                  downloadedBytes: att.size,
                  downloadedAt: nowIso,
                  updatedAt: nowIso,
                });
              }
            }
          }
        }

        coursesSynced += 1;
        this.state.lastCourseSyncAtMs[c.id] = now;

        if (courseChanges.length > 0) {
          changesDetected += courseChanges.length;
          detectedChanges.push({
            course: {
              courseId: courseRecord.courseId,
              courseCode: courseRecord.courseCode,
              courseName: courseRecord.courseName,
              termId: courseRecord.termId,
              termName: courseRecord.termName,
              cleUrl: courseRecord.cleUrl,
            },
            suppressWebhook,
            changes: courseChanges,
          });
          if (!suppressWebhook) {
            const webhookItems: CleWebhookChangeItem[] = courseChanges.map((ch) => ({
              id: ch.id,
              eventType: ch.eventType,
              title: ch.title,
              content: ch.content,
              ...(ch.dueDate !== undefined ? { dueDate: ch.dueDate } : {}),
              ...(ch.submissionStatus !== undefined ? { submissionStatus: ch.submissionStatus } : {}),
              ...(ch.submittedAt !== undefined ? { submittedAt: ch.submittedAt } : {}),
              ...(ch.cleUrl !== undefined ? { cleUrl: ch.cleUrl } : {}),
              ...(ch.attachments ? { attachments: ch.attachments } : {}),
              occurredAt: ch.occurredAt,
            }));
            this.enqueueCourseWebhookChanges(courseRecord, webhookItems, now);
            webhooksQueued += 1;
          }
        }
      }

      if (!targetCourseId) {
        this.state.lastGlobalSyncAtMs = now;
      }
      this.state.lastSyncAt = nowIso;
      this.state.lastError = null;
      if (request.trigger === 'daily') {
        this.state.lastDailySyncAt = nowIso;
        this.state.lastDailySyncDateJst = getJstDateParts(now).dateStr;
      }

      // 90 日キャッシュクリーンアップ（日次同期または全量同期時に実行）
      if (request.trigger === 'daily' || !targetCourseId) {
        const purgedCount = await cleanupExpiredCleAttachments({
          store: this.store,
          attachmentsDir: this.attachmentsDir,
          retentionDays: this.attachmentRetentionDays,
          nowMs: now,
          logger: this.logger,
        });
        if (purgedCount > 0) {
          this.logger?.info(`CLE 90日キャッシュクリーンアップで ${purgedCount} 件の古い添付ファイルをパージしました`);
        }
      }

      this.persistState();

      this.logger?.info(
        `CLE 同期完了 (trigger=${triggerKind}, courses=${coursesSynced}, changes=${changesDetected}, assignments=${assignmentsUpserted}, messages=${messagesUpserted}, suppressWebhook=${suppressWebhook}, durationMs=${Math.max(0, Date.now() - startMs)})`,
      );

      return {
        ok: true,
        executed: true,
        rateLimited: false,
        retryAfterSec: 0,
        authBlocked: false,
        authState: this.state.authState,
        coursesSynced,
        assignmentsUpserted,
        messagesUpserted,
        attachmentsDownloaded,
        attachmentsSkipped,
        changesDetected,
        webhooksQueued,
        detectedChanges,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.state.lastError = safeTruncate(msg, 300);
      this.persistState();
      this.logger?.warn(`CLE 同期中にエラーが発生しました: ${msg}`);
      return {
        ok: false,
        executed: true,
        rateLimited: false,
        retryAfterSec: 0,
        authBlocked: false,
        authState: this.state.authState,
        coursesSynced,
        assignmentsUpserted,
        messagesUpserted,
        attachmentsDownloaded,
        attachmentsSkipped,
        changesDetected,
        webhooksQueued,
        detectedChanges,
        error: msg,
      };
    } finally {
      await session.close().catch(() => {});
    }
  }

  private async handleAuthFailureTransition(
    nextAuthState: Exclude<CleAuthState, 'ok'>,
    reason: string,
    nowMs: number,
  ): Promise<void> {
    const prevAuthState = this.state.authState;
    const nowIso = new Date(nowMs).toISOString();
    this.state.authState = nextAuthState;
    this.state.authStateUpdatedAt = nowIso;
    this.state.authStateReason = reason;
    this.state.lastError = `auth_state=${nextAuthState}:${reason}`;

    const shouldNotify =
      prevAuthState === 'ok' && this.state.notifiedAuthState !== nextAuthState;

    if (shouldNotify) {
      this.state.notifiedAuthState = nextAuthState;
      this.persistState();

      const payload: CleOrcaWebhookPayload = {
        schemaVersion: SCHEMA_VERSION,
        platform: 'cle',
        conversationKey: 'cle:system',
        scope: 'system',
        reason: 'cle_auth_required',
        eventType: 'auth_required',
        course: null,
        authState: nextAuthState,
        actionRequired:
          nextAuthState === 'mfa_required'
            ? '大阪大学 CLE の 30 日 MFA が期限切れです。ローカル環境で `pnpm cle:auth` を実行して再認証してください。'
            : '大阪大学 CLE の自動ログインに失敗しました（アカウントロック防止のため自動試行を停止中）。認証情報とセッションを確認し `pnpm cle:auth` を実行してください。',
        eventTypes: ['auth_required'],
        messages: [
          {
            id: `auth_required:${nextAuthState}:${nowIso}`,
            eventType: 'announcement_added',
            title:
              nextAuthState === 'mfa_required'
                ? 'CLE 再認証が必要（30日 MFA 期限切れ）'
                : 'CLE 自動認証停止（認証失敗検知）',
            content:
              nextAuthState === 'mfa_required'
                ? '30日 MFA 期限切れのためヘッドレス同期を停止しました。pnpm cle:auth を実行してください。'
                : `CLE ログイン失敗を検知したためアカウントロック防止のため停止しました (${reason})。`,
            occurredAt: nowIso,
          },
        ],
        note: UNTRUSTED_DATA_NOTE,
      };

      try {
        this.onWebhookPayload?.(payload);
        await this.deliver(payload);
      } catch (err) {
        this.logger?.error('CLE auth_required Webhook 配送でエラーが発生しました', err);
      }
    } else {
      this.persistState();
    }
  }

  private enqueueCourseWebhookChanges(
    course: CleCourseRecord,
    changes: readonly CleWebhookChangeItem[],
    nowMs: number,
  ): void {
    let batch = this.pendingWebhooks.get(course.courseId);
    if (!batch) {
      const deadlineMs =
        this.maxWaitMs > 0
          ? Math.min(nowMs + this.debounceMs, nowMs + this.maxWaitMs)
          : nowMs + this.debounceMs;
      batch = {
        courseId: course.courseId,
        courseCode: course.courseCode,
        courseName: course.courseName,
        termId: course.termId,
        termName: course.termName,
        cleUrl: course.cleUrl,
        firstDetectedAtMs: nowMs,
        lastDetectedAtMs: nowMs,
        deadlineMs,
        maxDeadlineMs: this.maxWaitMs > 0 ? nowMs + this.maxWaitMs : null,
        itemsByKey: new Map(),
      };
      this.pendingWebhooks.set(course.courseId, batch);
    } else {
      batch.lastDetectedAtMs = Math.max(batch.lastDetectedAtMs, nowMs);
      const nextDue = batch.lastDetectedAtMs + this.debounceMs;
      batch.deadlineMs =
        batch.maxDeadlineMs !== null ? Math.min(nextDue, batch.maxDeadlineMs) : nextDue;
    }

    for (const ch of changes) {
      const dedupeKey = `${ch.eventType}:${ch.id}`;
      batch.itemsByKey.set(dedupeKey, ch);
    }

    this.rescheduleWebhookTimer();
  }

  private rescheduleWebhookTimer(): void {
    if (this.webhookTimer !== undefined) {
      this.clock.clearTimeout(this.webhookTimer);
      this.webhookTimer = undefined;
    }
    if (this.pendingWebhooks.size === 0) return;

    let earliestDeadline = Number.POSITIVE_INFINITY;
    for (const batch of this.pendingWebhooks.values()) {
      if (batch.deadlineMs < earliestDeadline) {
        earliestDeadline = batch.deadlineMs;
      }
    }
    if (!Number.isFinite(earliestDeadline)) return;

    const delay = Math.max(0, earliestDeadline - this.clock.now());
    this.webhookTimer = this.clock.setTimeout(() => {
      this.webhookTimer = undefined;
      void this.flushDueWebhooks();
    }, delay);
  }

  async flushDueWebhooks(): Promise<number> {
    const p = this.webhookDispatchChain.then(() => this.executeFlushDueWebhooks());
    this.webhookDispatchChain = p.then(() => undefined, () => undefined);
    return p;
  }

  private async executeFlushDueWebhooks(): Promise<number> {
    const now = this.clock.now();
    const dueBatches = [...this.pendingWebhooks.values()]
      .filter((b) => b.deadlineMs <= now)
      .sort((a, b) => a.deadlineMs - b.deadlineMs);

    let sentCount = 0;
    for (const batch of dueBatches) {
      this.pendingWebhooks.delete(batch.courseId);
      const items = [...batch.itemsByKey.values()];
      if (items.length === 0) continue;

      const eventTypes = [...new Set(items.map((it) => it.eventType))];
      const quietMinutes = Math.round((Math.max(0, now - batch.lastDetectedAtMs) / 60_000) * 10) / 10;
      const elapsedMinutes = Math.round((Math.max(0, now - batch.firstDetectedAtMs) / 60_000) * 10) / 10;
      const flushedByMaxWait =
        batch.maxDeadlineMs !== null &&
        now >= batch.maxDeadlineMs &&
        now - batch.lastDetectedAtMs < this.debounceMs;

      const payload: CleOrcaWebhookPayload = {
        schemaVersion: SCHEMA_VERSION,
        platform: 'cle',
        conversationKey: `cle:course:${batch.courseId}`,
        scope: 'course',
        reason: 'cle_course_update',
        eventType: 'course_updates',
        course: {
          id: batch.courseId,
          code: batch.courseCode,
          name: batch.courseName,
          termId: batch.termId,
          termName: batch.termName,
          cleUrl: batch.cleUrl,
        },
        eventTypes,
        messages: items,
        timing: {
          firstDetectedAt: new Date(batch.firstDetectedAtMs).toISOString(),
          lastDetectedAt: new Date(batch.lastDetectedAtMs).toISOString(),
          dispatchedAt: new Date(now).toISOString(),
          quietMinutes,
          elapsedMinutes,
          debounceMs: this.debounceMs,
          maxWaitMs: this.maxWaitMs,
          flushedByMaxWait,
        },
        note: UNTRUSTED_DATA_NOTE,
      };

      try {
        this.onWebhookPayload?.(payload);
        const res = await this.deliver(payload);
        if (res === 'sent' || res === 'dry-run') {
          sentCount += 1;
        }
      } catch (err) {
        this.logger?.error(
          `CLE コース更新 Webhook 配送に失敗しました (course=${batch.courseId})`,
          err,
        );
      }
    }

    if (this.pendingWebhooks.size > 0) {
      this.rescheduleWebhookTimer();
    }
    return sentCount;
  }
}
