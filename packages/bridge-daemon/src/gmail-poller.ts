// Gmail REST API ローカル定期ポーラー（3層ノイズ対策・30分未返信/未アーカイブ遅延・即時発火・Precheck）
// メール本文・件名・送信者は SQLite や状態 JSON に一切保存せず、カーソル (historyId / 処理済み ID / 保留スレッド ID) のみ
// 権限 0o600 のローカル JSON ファイルへ原子的に永続化する。

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  createDefaultGmailFilterConfig,
  decodeRfc2047Header,
  evaluateGmailMessage,
  parseEmailAddresses,
  parseGmailFilterConfig,
  safeTruncate,
  systemClock,
  type Clock,
  type GmailFilterConfig,
  type GmailForwardReason,
  type GmailHeaderEntry,
  type GmailOrcaWebhookMessageItem,
  type GmailOrcaWebhookPayload,
  type SafeLogger,
} from '@orca-social-bridge/core';
import {
  createWebhookDeliverer,
  extractSecretValuesForRedaction,
  type WebhookDeliverer,
} from '@orca-social-bridge/orca-sink';
import {
  decodeHtmlEntities,
  DEFAULT_GMAIL_BODY_MAX_CHARS,
  extractGmailAttachments,
  extractGmailBodyText,
  getGmailHeaderValue,
  type GmailMessagePart,
} from './gmail-mime.js';
import { GoogleChatOAuthError } from './google-chat-oauth.js';
import type { GoogleChatTokenProvider } from './google-chat-reply-checker.js';

const DEFAULT_GMAIL_API_BASE_URL = 'https://gmail.googleapis.com/gmail/v1';
const DEFAULT_POLL_INTERVAL_MS = 180_000; // 3 分
const DEFAULT_DELAY_MINUTES = 30;
const DEFAULT_MAX_WAIT_MS = 7_200_000; // 2 時間
const DEFAULT_MAX_MESSAGES_PER_BATCH = 20;
const DEFAULT_MAX_HISTORY_PAGES = 10;
const DEFAULT_MAX_PROCESSED_ENTRIES = 10_000;
const DEFAULT_PROCESSED_TTL_MS = 7 * 86_400_000; // 7 日
const DEFAULT_LABEL_CACHE_TTL_MS = 600_000; // 10 分
const DEFAULT_LABEL_MIN_REFRESH_MS = 60_000; // 1 分
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

const SYSTEM_LABEL_IDS = new Set([
  'INBOX',
  'SENT',
  'TRASH',
  'SPAM',
  'DRAFT',
  'UNREAD',
  'STARRED',
  'IMPORTANT',
  'CHAT',
  'CATEGORY_PERSONAL',
  'CATEGORY_SOCIAL',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_UPDATES',
  'CATEGORY_FORUMS',
]);

const REASON_PRIORITY: Record<GmailForwardReason, number> = {
  gmail_personal: 1,
  gmail_allowlist: 2,
  gmail_label: 3,
  gmail_immediate: 4,
};

const METADATA_HEADERS_QUERY = [
  'From',
  'To',
  'Cc',
  'Subject',
  'Date',
  'Delivered-To',
  'X-Forwarded-To',
  'X-Forwarded-For',
  'Resent-From',
  'X-Original-To',
  'List-Unsubscribe',
  'Auto-Submitted',
  'Precedence',
];

interface GmailProfileResponse {
  emailAddress?: string;
  historyId?: string;
}

interface GmailLabelItem {
  id?: string;
  name?: string;
  type?: string;
}

interface GmailHistoryMessageRef {
  id?: string;
  threadId?: string;
  labelIds?: string[];
}

interface GmailHistoryRecord {
  id?: string;
  messagesAdded?: Array<{ message?: GmailHistoryMessageRef }>;
  labelsAdded?: Array<{ message?: GmailHistoryMessageRef; labelIds?: string[] }>;
}

interface GmailHistoryListResponse {
  history?: GmailHistoryRecord[];
  nextPageToken?: string;
  historyId?: string;
}

interface GmailMessageResource {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailMessagePart & { headers?: GmailHeaderEntry[] };
}

interface GmailThreadResource {
  id?: string;
  historyId?: string;
  messages?: GmailMessageResource[];
}

export interface GmailPendingThreadState {
  threadId: string;
  firstReceivedAtMs: number;
  lastReceivedAtMs: number;
  dueAtMs: number;
  immediate: boolean;
  reason: GmailForwardReason;
  matchedRules: string[];
  messageIds: string[];
}

interface GmailPollerStateFileSchema {
  version: 1;
  historyId: string | null;
  lastCheckedAtMs: number | null;
  processedMessageIds: Record<string, number>;
  pendingThreads: Record<string, GmailPendingThreadState>;
}

class GmailPollerHttpError extends Error {
  readonly status: number;

  constructor(status: number, endpoint: string) {
    super(`Gmail API エラー (HTTP ${status}, endpoint=${endpoint})`);
    this.name = 'GmailPollerHttpError';
    this.status = status;
  }
}

export interface GmailPollerOptions {
  oauthClient: GoogleChatTokenProvider;
  deliver?: WebhookDeliverer<GmailOrcaWebhookPayload>;
  orcaWebhookUrl?: string;
  orcaWebhookSecret?: string;
  dryRun?: boolean;
  webhookMaxAttempts?: number;
  pollIntervalMs?: number;
  delayMinutes?: number;
  maxWaitMs?: number;
  maxMessagesPerBatch?: number;
  maxBodyChars?: number;
  maxHistoryPages?: number;
  maxProcessedEntries?: number;
  processedTtlMs?: number;
  labelCacheTtlMs?: number;
  ownerEmail?: string;
  oauthTokenFilePath?: string;
  stateFilePath?: string | null;
  filterConfigFilePath?: string | null;
  filterConfig?: GmailFilterConfig;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  initialDelayMs?: number;
  fetch?: typeof fetch;
  webhookFetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  onWebhookPayload?: (payload: GmailOrcaWebhookPayload) => void;
}

export interface GmailPollerStats {
  enabled: true;
  authenticated: boolean;
  lastPollAt: string | null;
  pendingCount: number;
  intervalMs: number;
  delayMinutes: number;
  pollCycles: number;
  messagesEvaluated: number;
  dispatchedBatches: number;
  skippedByNoiseFilter: number;
  skippedByOwnerReply: number;
  skippedByArchive: number;
  skippedByRead: number;
  errors: number;
  historyId: string | null;
}

export interface GmailPollOnceResult {
  executed: boolean;
  skippedBecauseBusy: boolean;
  initializedCursor: boolean;
  messagesEvaluated: number;
  dispatchedBatches: number;
  skippedByNoiseFilter: number;
  skippedByOwnerReply: number;
  skippedByArchive: number;
  skippedByRead: number;
  errors: number;
}

function writeGmailStateAtomic(
  filePath: string,
  data: GmailPollerStateFileSchema,
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function parseMessageTimestampMs(msg: GmailMessageResource, fallbackMs: number): number {
  if (typeof msg.internalDate === 'string' && msg.internalDate.trim().length > 0) {
    const ms = Number(msg.internalDate.trim());
    if (Number.isFinite(ms) && ms > 0) {
      return ms;
    }
  }
  const dateHeader = getGmailHeaderValue(msg.payload?.headers, 'Date');
  if (dateHeader) {
    const parsed = Date.parse(dateHeader);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallbackMs;
}

function isValidPendingThread(raw: unknown): raw is GmailPendingThreadState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.threadId !== 'string' || obj.threadId.trim().length === 0) return false;
  if (typeof obj.firstReceivedAtMs !== 'number' || !Number.isFinite(obj.firstReceivedAtMs)) return false;
  if (typeof obj.lastReceivedAtMs !== 'number' || !Number.isFinite(obj.lastReceivedAtMs)) return false;
  if (typeof obj.dueAtMs !== 'number' || !Number.isFinite(obj.dueAtMs)) return false;
  if (typeof obj.immediate !== 'boolean') return false;
  if (
    obj.reason !== 'gmail_allowlist' &&
    obj.reason !== 'gmail_label' &&
    obj.reason !== 'gmail_immediate' &&
    obj.reason !== 'gmail_personal'
  ) {
    return false;
  }
  if (!Array.isArray(obj.matchedRules) || !obj.matchedRules.every((r) => typeof r === 'string')) return false;
  if (!Array.isArray(obj.messageIds) || obj.messageIds.length === 0 || !obj.messageIds.every((m) => typeof m === 'string')) {
    return false;
  }
  return true;
}

/**
 * Gmail REST API を定期ポーリングし、3 層ノイズ対策＋未返信/未アーカイブ遅延判定のうえ
 * 対象メールのみを Orca Webhook (`platform="gmail"`) へ配送する（SQLite 非保存）。
 */
export class GmailPoller {
  private readonly oauthClient: GoogleChatTokenProvider;
  private readonly deliver: WebhookDeliverer<GmailOrcaWebhookPayload>;
  private readonly pollIntervalMs: number;
  private readonly defaultDelayMinutes: number;
  private readonly maxWaitMs: number;
  private readonly maxMessagesPerBatch: number;
  private readonly maxBodyChars: number;
  private readonly maxHistoryPages: number;
  private readonly maxProcessedEntries: number;
  private readonly processedTtlMs: number;
  private readonly labelCacheTtlMs: number;
  private readonly configuredOwnerEmail: string | null;
  private readonly oauthTokenFilePath: string | null;
  private readonly stateFilePath: string | null;
  private readonly filterConfigFilePath: string | null;
  private readonly baseFilterConfig: GmailFilterConfig;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly initialDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;
  private readonly onWebhookPayload?: (payload: GmailOrcaWebhookPayload) => void;

  private activeFilterConfig: GmailFilterConfig;
  private filterConfigMtimeMs: number | null = null;
  private filterConfigSize: number | null = null;

  private historyId: string | null = null;
  private lastCheckedAtMs: number | null = null;
  private readonly processedMessageIds = new Map<string, number>();
  private readonly pendingThreads = new Map<string, GmailPendingThreadState>();

  private labelIdToName = new Map<string, string>();
  private labelCacheFetchedAtMs = 0;
  private profileEmail: string | null = null;
  private authenticated: boolean;

  private activePollPromise: Promise<GmailPollOnceResult> | null = null;
  private timer: unknown = undefined;
  private started = false;

  private stats = {
    pollCycles: 0,
    messagesEvaluated: 0,
    dispatchedBatches: 0,
    skippedByNoiseFilter: 0,
    skippedByOwnerReply: 0,
    skippedByArchive: 0,
    skippedByRead: 0,
    errors: 0,
    lastPollAt: null as string | null,
  };

  constructor(opts: GmailPollerOptions) {
    this.oauthClient = opts.oauthClient;
    this.pollIntervalMs = Math.max(1, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.defaultDelayMinutes = Math.max(0, opts.delayMinutes ?? DEFAULT_DELAY_MINUTES);
    this.maxWaitMs = Math.max(0, opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    this.maxMessagesPerBatch = Math.max(1, opts.maxMessagesPerBatch ?? DEFAULT_MAX_MESSAGES_PER_BATCH);
    this.maxBodyChars = Math.max(100, opts.maxBodyChars ?? DEFAULT_GMAIL_BODY_MAX_CHARS);
    this.maxHistoryPages = Math.max(1, opts.maxHistoryPages ?? DEFAULT_MAX_HISTORY_PAGES);
    this.maxProcessedEntries = Math.max(100, opts.maxProcessedEntries ?? DEFAULT_MAX_PROCESSED_ENTRIES);
    this.processedTtlMs = Math.max(60_000, opts.processedTtlMs ?? DEFAULT_PROCESSED_TTL_MS);
    this.labelCacheTtlMs = Math.max(10_000, opts.labelCacheTtlMs ?? DEFAULT_LABEL_CACHE_TTL_MS);
    this.configuredOwnerEmail = opts.ownerEmail?.trim().toLowerCase() || null;
    this.oauthTokenFilePath = opts.oauthTokenFilePath ?? null;
    this.authenticated = this.oauthTokenFilePath ? existsSync(this.oauthTokenFilePath) : false;
    this.stateFilePath = opts.stateFilePath ?? null;
    this.filterConfigFilePath = opts.filterConfigFilePath ?? null;
    this.baseFilterConfig = opts.filterConfig
      ? structuredClone(opts.filterConfig)
      : createDefaultGmailFilterConfig();
    this.activeFilterConfig = structuredClone(this.baseFilterConfig);
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_GMAIL_API_BASE_URL).replace(/\/+$/, '');
    this.requestTimeoutMs = Math.max(1000, opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.initialDelayMs = Math.max(0, opts.initialDelayMs ?? 0);
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
    this.onWebhookPayload = opts.onWebhookPayload;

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
      createWebhookDeliverer<GmailOrcaWebhookPayload>({
        url: orcaUrl,
        secret: orcaSecret,
        dryRun: Boolean(opts.dryRun),
        maxAttempts: opts.webhookMaxAttempts,
        logger: this.logger,
        fetch: opts.webhookFetch,
        now: opts.clock ? () => opts.clock!.now() : undefined,
      });

    this.reloadFilterConfig();
    this.loadStateFromFile();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.initialDelayMs > 0) {
      this.scheduleNext(this.initialDelayMs);
    } else {
      void this.runScheduledCycle();
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    await this.whenIdle();
  }

  isIdle(): boolean {
    return this.activePollPromise === null;
  }

  async whenIdle(): Promise<void> {
    while (this.activePollPromise !== null) {
      await this.activePollPromise;
    }
  }

  getFilterConfig(): GmailFilterConfig {
    return structuredClone(this.activeFilterConfig);
  }

  reloadFilterConfig(): boolean {
    if (!this.filterConfigFilePath) return false;
    if (!existsSync(this.filterConfigFilePath)) {
      if (this.filterConfigMtimeMs !== null) {
        this.filterConfigMtimeMs = null;
        this.filterConfigSize = null;
        this.activeFilterConfig = structuredClone(this.baseFilterConfig);
        return true;
      }
      return false;
    }

    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(this.filterConfigFilePath);
    } catch {
      return false;
    }

    if (this.filterConfigMtimeMs === st.mtimeMs && this.filterConfigSize === st.size) {
      return false;
    }

    try {
      const parsedJson = JSON.parse(readFileSync(this.filterConfigFilePath, 'utf8'));
      this.activeFilterConfig = parseGmailFilterConfig(parsedJson);
      this.filterConfigMtimeMs = st.mtimeMs;
      this.filterConfigSize = st.size;
      this.logger?.info(`Gmail フィルタ設定を読み込みました (${this.filterConfigFilePath})`);
      return true;
    } catch (err) {
      this.logger?.warn(
        `Gmail フィルタ設定の読み込みに失敗したため直前の設定を維持します (${this.filterConfigFilePath})`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  getStats(): GmailPollerStats {
    const effectiveDelayMinutes =
      this.activeFilterConfig.delayMinutes !== undefined
        ? this.activeFilterConfig.delayMinutes
        : this.defaultDelayMinutes;
    return {
      enabled: true,
      authenticated: this.authenticated,
      lastPollAt: this.stats.lastPollAt,
      pendingCount: this.pendingThreads.size,
      intervalMs: this.pollIntervalMs,
      delayMinutes: effectiveDelayMinutes,
      pollCycles: this.stats.pollCycles,
      messagesEvaluated: this.stats.messagesEvaluated,
      dispatchedBatches: this.stats.dispatchedBatches,
      skippedByNoiseFilter: this.stats.skippedByNoiseFilter,
      skippedByOwnerReply: this.stats.skippedByOwnerReply,
      skippedByArchive: this.stats.skippedByArchive,
      skippedByRead: this.stats.skippedByRead,
      errors: this.stats.errors,
      historyId: this.historyId,
    };
  }

  pollOnce(): Promise<GmailPollOnceResult> {
    if (this.activePollPromise !== null) {
      return Promise.resolve({
        executed: false,
        skippedBecauseBusy: true,
        initializedCursor: false,
        messagesEvaluated: 0,
        dispatchedBatches: 0,
        skippedByNoiseFilter: 0,
        skippedByOwnerReply: 0,
        skippedByArchive: 0,
        skippedByRead: 0,
        errors: 0,
      });
    }

    const p = this.executePollOnce().finally(() => {
      if (this.activePollPromise === p) {
        this.activePollPromise = null;
      }
    });
    this.activePollPromise = p;
    return p;
  }

  private async runScheduledCycle(): Promise<void> {
    try {
      await this.pollOnce();
    } finally {
      if (this.started) {
        this.scheduleNext(this.pollIntervalMs);
      }
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.started) return;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      if (!this.started) return;
      void this.runScheduledCycle();
    }, delayMs);
  }

  private loadStateFromFile(): void {
    if (!this.stateFilePath || !existsSync(this.stateFilePath)) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.stateFilePath, 'utf8'));
    } catch (err) {
      this.logger?.warn(
        `Gmail ポーラー状態ファイルの読み込みに失敗したため空状態から開始します (${this.stateFilePath})`,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }

    const obj = parsed as Record<string, unknown>;
    if (typeof obj.historyId === 'string' && obj.historyId.trim().length > 0) {
      this.historyId = obj.historyId.trim();
    }
    if (typeof obj.lastCheckedAtMs === 'number' && Number.isFinite(obj.lastCheckedAtMs)) {
      this.lastCheckedAtMs = obj.lastCheckedAtMs;
    }

    const now = this.clock.now();
    if (obj.processedMessageIds && typeof obj.processedMessageIds === 'object' && !Array.isArray(obj.processedMessageIds)) {
      for (const [msgId, expiresAt] of Object.entries(obj.processedMessageIds as Record<string, unknown>)) {
        if (
          typeof msgId === 'string' &&
          msgId.length > 0 &&
          typeof expiresAt === 'number' &&
          Number.isFinite(expiresAt) &&
          expiresAt > now
        ) {
          this.processedMessageIds.set(msgId, expiresAt);
        }
      }
    }

    if (obj.pendingThreads && typeof obj.pendingThreads === 'object' && !Array.isArray(obj.pendingThreads)) {
      for (const [threadId, entry] of Object.entries(obj.pendingThreads as Record<string, unknown>)) {
        if (isValidPendingThread(entry) && entry.threadId === threadId) {
          this.pendingThreads.set(threadId, {
            ...entry,
            matchedRules: [...entry.matchedRules],
            messageIds: [...entry.messageIds],
          });
        }
      }
    }
  }

  private pruneExpiredProcessed(now: number): boolean {
    let removed = false;
    for (const [msgId, expiresAt] of this.processedMessageIds.entries()) {
      if (expiresAt <= now) {
        this.processedMessageIds.delete(msgId);
        removed = true;
      }
    }
    return removed;
  }

  private isProcessed(msgId: string, now: number): boolean {
    const expiresAt = this.processedMessageIds.get(msgId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.processedMessageIds.delete(msgId);
      return false;
    }
    return true;
  }

  private markProcessed(msgId: string, msgTimeMs: number, now: number): void {
    const expiresAtMs = Math.max(now, msgTimeMs) + this.processedTtlMs;
    this.processedMessageIds.set(msgId, expiresAtMs);
    while (this.processedMessageIds.size > this.maxProcessedEntries) {
      const oldestKey = this.processedMessageIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.processedMessageIds.delete(oldestKey);
    }
  }

  private isMessagePending(threadId: string, messageId: string): boolean {
    const existing = this.pendingThreads.get(threadId);
    if (existing && existing.messageIds.includes(messageId)) {
      return true;
    }
    for (const entry of this.pendingThreads.values()) {
      if (entry.messageIds.includes(messageId)) return true;
    }
    return false;
  }

  private findPendingByMessageId(messageId: string): GmailPendingThreadState | undefined {
    for (const entry of this.pendingThreads.values()) {
      if (entry.messageIds.includes(messageId)) return entry;
    }
    return undefined;
  }

  private persistStateIfNeeded(dirty: boolean): void {
    if (!dirty || !this.stateFilePath) return;
    try {
      const processedObj: Record<string, number> = {};
      for (const [msgId, expiresAt] of this.processedMessageIds.entries()) {
        processedObj[msgId] = expiresAt;
      }
      const pendingObj: Record<string, GmailPendingThreadState> = {};
      for (const [threadId, entry] of this.pendingThreads.entries()) {
        pendingObj[threadId] = entry;
      }
      writeGmailStateAtomic(this.stateFilePath, {
        version: 1,
        historyId: this.historyId,
        lastCheckedAtMs: this.lastCheckedAtMs,
        processedMessageIds: processedObj,
        pendingThreads: pendingObj,
      });
    } catch (err) {
      this.stats.errors += 1;
      this.logger?.warn(
        `Gmail ポーラー状態ファイルの保存に失敗しました (${this.stateFilePath})`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  private async fetchJson<T>(
    url: string,
    accessToken: string,
    endpointLabel: string,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number }> {
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (res.status === 404) {
      return { ok: false, status: 404 };
    }
    if (!res.ok) {
      throw new GmailPollerHttpError(res.status, endpointLabel);
    }
    return { ok: true, data: (await res.json()) as T };
  }

  private async fetchProfile(accessToken: string): Promise<GmailProfileResponse> {
    const url = `${this.apiBaseUrl}/users/me/profile`;
    const res = await this.fetchJson<GmailProfileResponse>(url, accessToken, 'users.getProfile');
    if (!res.ok) {
      throw new GmailPollerHttpError(res.status, 'users.getProfile');
    }
    if (typeof res.data.emailAddress === 'string' && res.data.emailAddress.trim().length > 0) {
      this.profileEmail = res.data.emailAddress.trim().toLowerCase();
    }
    return res.data;
  }

  private async ensureLabelCache(accessToken: string, now: number, force = false): Promise<void> {
    const isStale = this.labelCacheFetchedAtMs === 0 || now - this.labelCacheFetchedAtMs >= this.labelCacheTtlMs;
    if (!force && !isStale) return;

    const url = `${this.apiBaseUrl}/users/me/labels`;
    const res = await this.fetchJson<{ labels?: GmailLabelItem[] }>(url, accessToken, 'users.labels.list');
    if (!res.ok) return;

    const nextMap = new Map<string, string>();
    if (Array.isArray(res.data.labels)) {
      for (const lbl of res.data.labels) {
        if (typeof lbl.id === 'string' && lbl.id.length > 0 && typeof lbl.name === 'string' && lbl.name.length > 0) {
          nextMap.set(lbl.id, lbl.name);
        }
      }
    }
    this.labelIdToName = nextMap;
    this.labelCacheFetchedAtMs = now;
  }

  private async refreshLabelCacheIfUnknown(
    accessToken: string,
    labelIds: readonly string[],
    now: number,
  ): Promise<void> {
    if (now - this.labelCacheFetchedAtMs < DEFAULT_LABEL_MIN_REFRESH_MS && this.labelCacheFetchedAtMs > 0) {
      return;
    }
    const hasUnknown = labelIds.some((id) => !SYSTEM_LABEL_IDS.has(id) && !this.labelIdToName.has(id));
    if (hasUnknown) {
      await this.ensureLabelCache(accessToken, now, true);
    }
  }

  private resolveLabelNames(labelIds: readonly string[]): string[] {
    const out: string[] = [];
    for (const id of labelIds) {
      const resolved = this.labelIdToName.get(id) ?? id;
      if (!out.includes(resolved)) out.push(resolved);
    }
    return out;
  }

  private buildOwnerEmails(tokenOwnerEmail: string | null): string[] {
    const set = new Set<string>();
    if (this.configuredOwnerEmail) set.add(this.configuredOwnerEmail);
    if (tokenOwnerEmail) set.add(tokenOwnerEmail.trim().toLowerCase());
    if (this.profileEmail) set.add(this.profileEmail);
    for (const e of this.activeFilterConfig.ownerEmails) {
      const norm = e.trim().toLowerCase();
      if (norm) set.add(norm);
    }
    return [...set];
  }

  private async fetchMessageMetadata(
    accessToken: string,
    messageId: string,
  ): Promise<GmailMessageResource | null> {
    const url = new URL(`${this.apiBaseUrl}/users/me/messages/${encodeURIComponent(messageId)}`);
    url.searchParams.set('format', 'metadata');
    for (const h of METADATA_HEADERS_QUERY) {
      url.searchParams.append('metadataHeaders', h);
    }
    const res = await this.fetchJson<GmailMessageResource>(url.toString(), accessToken, 'users.messages.get');
    return res.ok ? res.data : null;
  }

  private async fetchThreadFull(
    accessToken: string,
    threadId: string,
  ): Promise<GmailThreadResource | null> {
    const url = new URL(`${this.apiBaseUrl}/users/me/threads/${encodeURIComponent(threadId)}`);
    url.searchParams.set('format', 'full');
    const res = await this.fetchJson<GmailThreadResource>(url.toString(), accessToken, 'users.threads.get');
    return res.ok ? res.data : null;
  }

  private async listHistorySince(
    accessToken: string,
    startHistoryId: string,
  ): Promise<{ expired: boolean; latestHistoryId: string | null; records: GmailHistoryRecord[] }> {
    const records: GmailHistoryRecord[] = [];
    let latestHistoryId: string | null = null;
    let pageToken: string | undefined;

    for (let page = 0; page < this.maxHistoryPages; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/users/me/history`);
      url.searchParams.set('startHistoryId', startHistoryId);
      url.searchParams.append('historyTypes', 'messageAdded');
      url.searchParams.append('historyTypes', 'labelAdded');
      url.searchParams.set('maxResults', '500');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const res = await this.fetchJson<GmailHistoryListResponse>(url.toString(), accessToken, 'users.history.list');
      if (!res.ok) {
        return { expired: true, latestHistoryId: null, records: [] };
      }
      if (typeof res.data.historyId === 'string' && res.data.historyId.trim().length > 0) {
        latestHistoryId = res.data.historyId.trim();
      }
      if (Array.isArray(res.data.history)) {
        records.push(...res.data.history);
      }
      if (!res.data.nextPageToken) break;
      pageToken = res.data.nextPageToken;
    }

    return { expired: false, latestHistoryId, records };
  }

  private async executePollOnce(): Promise<GmailPollOnceResult> {
    const now = this.clock.now();
    this.reloadFilterConfig();

    this.stats.pollCycles += 1;
    this.stats.lastPollAt = new Date(now).toISOString();

    let stateDirty = this.pruneExpiredProcessed(now);
    let cycleInitializedCursor = false;
    let cycleMessagesEvaluated = 0;
    let cycleDispatchedBatches = 0;
    let cycleSkippedByNoiseFilter = 0;
    let cycleSkippedByOwnerReply = 0;
    let cycleSkippedByArchive = 0;
    let cycleSkippedByRead = 0;
    let cycleErrors = 0;

    try {
      let accessToken: string;
      let tokenOwnerEmail: string | null;
      try {
        const tokenResult = await this.oauthClient.getAccessToken();
        accessToken = tokenResult.accessToken;
        tokenOwnerEmail = tokenResult.ownerEmail;
        this.authenticated = true;
      } catch (err) {
        this.authenticated = false;
        cycleErrors += 1;
        this.stats.errors += 1;
        if (err instanceof GoogleChatOAuthError && err.code === 'token_file_missing') {
          this.logger?.warn(
            'Gmail ポーリング用の OAuth トークンファイルが見つからないためスキップします（pnpm run gmail:auth を実行してください）',
          );
        } else {
          this.logger?.warn(
            'Gmail ポーリングの OAuth トークン取得に失敗しました',
            err instanceof Error ? err.message : String(err),
          );
        }
        return {
          executed: true,
          skippedBecauseBusy: false,
          initializedCursor: false,
          messagesEvaluated: 0,
          dispatchedBatches: 0,
          skippedByNoiseFilter: 0,
          skippedByOwnerReply: 0,
          skippedByArchive: 0,
          skippedByRead: 0,
          errors: cycleErrors,
        };
      }

      // 初回起動時（historyId 未初期化）は過去メールを遡及通知せず、現在時点の historyId でカーソル初期化する
      if (!this.historyId) {
        try {
          const profile = await this.fetchProfile(accessToken);
          if (typeof profile.historyId === 'string' && profile.historyId.trim().length > 0) {
            this.historyId = profile.historyId.trim();
            this.lastCheckedAtMs = now;
            stateDirty = true;
            cycleInitializedCursor = true;
            this.logger?.info(
              `Gmail ポーラーの初回カーソルを初期化しました (historyId=${this.historyId}, 過去メールの遡及通知は行いません)`,
            );
          } else {
            cycleErrors += 1;
            this.stats.errors += 1;
            this.logger?.warn('Gmail users.getProfile のレスポンスに historyId が含まれていません');
          }
        } catch (err) {
          cycleErrors += 1;
          this.stats.errors += 1;
          this.logger?.warn(
            'Gmail 初回カーソル初期化 (users.getProfile) に失敗しました',
            err instanceof Error ? err.message : String(err),
          );
        }
        return {
          executed: true,
          skippedBecauseBusy: false,
          initializedCursor: cycleInitializedCursor,
          messagesEvaluated: 0,
          dispatchedBatches: 0,
          skippedByNoiseFilter: 0,
          skippedByOwnerReply: 0,
          skippedByArchive: 0,
          skippedByRead: 0,
          errors: cycleErrors,
        };
      }

      if (
        !this.configuredOwnerEmail &&
        !tokenOwnerEmail &&
        this.activeFilterConfig.ownerEmails.length === 0 &&
        !this.profileEmail
      ) {
        try {
          await this.fetchProfile(accessToken);
        } catch (err) {
          this.logger?.warn(
            'Gmail オーナーメールアドレス取得 (users.getProfile) に失敗しました',
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      const ownerEmails = this.buildOwnerEmails(tokenOwnerEmail);
      const delayMinutes =
        this.activeFilterConfig.delayMinutes !== undefined
          ? this.activeFilterConfig.delayMinutes
          : this.defaultDelayMinutes;
      const delayMs = Math.max(0, Math.round(delayMinutes * 60_000));

      // 1. history.list で差分取得
      try {
        const historyRes = await this.listHistorySince(accessToken, this.historyId);
        if (historyRes.expired) {
          this.logger?.warn(
            `Gmail historyId (${this.historyId}) が期限切れのため最新カーソルへ再初期化します（過去メールの遡及通知は行いません）`,
          );
          const profile = await this.fetchProfile(accessToken);
          if (typeof profile.historyId === 'string' && profile.historyId.trim().length > 0) {
            this.historyId = profile.historyId.trim();
            this.lastCheckedAtMs = now;
            stateDirty = true;
            cycleInitializedCursor = true;
          }
        } else {
          // 候補メッセージ収集（messagesAdded + labelsAdded）
          const candidateMap = new Map<
            string,
            { messageId: string; threadId?: string; fromLabelAdded: boolean; addedLabelIds: string[] }
          >();
          for (const rec of historyRes.records) {
            if (Array.isArray(rec.messagesAdded)) {
              for (const item of rec.messagesAdded) {
                const msgId = item.message?.id;
                if (!msgId) continue;
                if (!candidateMap.has(msgId)) {
                  candidateMap.set(msgId, {
                    messageId: msgId,
                    threadId: item.message?.threadId,
                    fromLabelAdded: false,
                    addedLabelIds: [],
                  });
                }
              }
            }
            if (Array.isArray(rec.labelsAdded)) {
              for (const item of rec.labelsAdded) {
                const msgId = item.message?.id;
                if (!msgId) continue;
                const added = Array.isArray(item.labelIds) ? item.labelIds : [];
                const prev = candidateMap.get(msgId);
                if (!prev) {
                  candidateMap.set(msgId, {
                    messageId: msgId,
                    threadId: item.message?.threadId,
                    fromLabelAdded: true,
                    addedLabelIds: [...added],
                  });
                } else {
                  prev.fromLabelAdded = true;
                  for (const lid of added) {
                    if (!prev.addedLabelIds.includes(lid)) prev.addedLabelIds.push(lid);
                  }
                }
              }
            }
          }

          if (candidateMap.size > 0) {
            await this.ensureLabelCache(accessToken, now);
          }

          const watchedLabelSet = new Set(
            [...this.activeFilterConfig.allowedLabels, ...this.activeFilterConfig.immediateLabels].map((l) =>
              l.trim().toLowerCase(),
            ),
          );
          const immediateLabelSet = new Set(
            this.activeFilterConfig.immediateLabels.map((l) => l.trim().toLowerCase()),
          );

          for (const cand of candidateMap.values()) {
            const existingPending = this.findPendingByMessageId(cand.messageId);
            if (existingPending) {
              if (cand.fromLabelAdded && cand.addedLabelIds.length > 0) {
                await this.refreshLabelCacheIfUnknown(accessToken, cand.addedLabelIds, now);
                const addedNames = this.resolveLabelNames(cand.addedLabelIds);
                for (const name of addedNames) {
                  if (immediateLabelSet.has(name.toLowerCase())) {
                    existingPending.immediate = true;
                    existingPending.reason = 'gmail_immediate';
                    existingPending.dueAtMs = now;
                    const rule = `label:${name}`;
                    if (!existingPending.matchedRules.includes(rule)) {
                      existingPending.matchedRules.push(rule);
                    }
                    stateDirty = true;
                  }
                }
              }
              continue;
            }

            if (this.isProcessed(cand.messageId, now)) {
              if (!cand.fromLabelAdded || cand.addedLabelIds.length === 0) {
                continue;
              }
              await this.refreshLabelCacheIfUnknown(accessToken, cand.addedLabelIds, now);
              const addedNames = this.resolveLabelNames(cand.addedLabelIds);
              const hasWatchedLabel = addedNames.some((n) => watchedLabelSet.has(n.toLowerCase()));
              if (!hasWatchedLabel) {
                continue;
              }
            }

            const msg = await this.fetchMessageMetadata(accessToken, cand.messageId);
            if (!msg || !msg.id || !msg.threadId) {
              this.markProcessed(cand.messageId, now, now);
              stateDirty = true;
              continue;
            }

            const labelIds = Array.isArray(msg.labelIds) ? msg.labelIds : [];
            await this.refreshLabelCacheIfUnknown(accessToken, labelIds, now);
            const labelNames = this.resolveLabelNames(labelIds);
            const msgTimeMs = parseMessageTimestampMs(msg, now);

            const decision = evaluateGmailMessage(
              {
                messageId: msg.id,
                threadId: msg.threadId,
                labelIds,
                labelNames,
                headers: msg.payload?.headers ?? [],
              },
              this.activeFilterConfig,
              { ownerEmails },
            );

            this.stats.messagesEvaluated += 1;
            cycleMessagesEvaluated += 1;

            if (!decision.matched || !decision.reason) {
              this.markProcessed(msg.id, msgTimeMs, now);
              this.stats.skippedByNoiseFilter += 1;
              cycleSkippedByNoiseFilter += 1;
              stateDirty = true;
              continue;
            }

            const effectiveDelayMs = decision.immediate ? 0 : delayMs;
            const existingThread = this.pendingThreads.get(msg.threadId);
            if (!existingThread) {
              const rawDue = decision.immediate ? now : msgTimeMs + effectiveDelayMs;
              const maxDue =
                !decision.immediate && this.maxWaitMs > 0
                  ? msgTimeMs + Math.max(effectiveDelayMs, this.maxWaitMs)
                  : null;
              this.pendingThreads.set(msg.threadId, {
                threadId: msg.threadId,
                firstReceivedAtMs: msgTimeMs,
                lastReceivedAtMs: msgTimeMs,
                dueAtMs: maxDue !== null ? Math.min(rawDue, maxDue) : rawDue,
                immediate: decision.immediate,
                reason: decision.reason,
                matchedRules: [...decision.matchedRules],
                messageIds: [msg.id],
              });
            } else {
              if (!existingThread.messageIds.includes(msg.id)) {
                existingThread.messageIds.push(msg.id);
              }
              existingThread.lastReceivedAtMs = Math.max(existingThread.lastReceivedAtMs, msgTimeMs);
              for (const rule of decision.matchedRules) {
                if (!existingThread.matchedRules.includes(rule)) {
                  existingThread.matchedRules.push(rule);
                }
              }
              if (REASON_PRIORITY[decision.reason] > REASON_PRIORITY[existingThread.reason]) {
                existingThread.reason = decision.reason;
              }
              if (decision.immediate) {
                existingThread.immediate = true;
                existingThread.dueAtMs = now;
              } else if (!existingThread.immediate) {
                const nextDue = existingThread.lastReceivedAtMs + effectiveDelayMs;
                const maxDue =
                  this.maxWaitMs > 0
                    ? existingThread.firstReceivedAtMs + Math.max(effectiveDelayMs, this.maxWaitMs)
                    : null;
                existingThread.dueAtMs = maxDue !== null ? Math.min(nextDue, maxDue) : nextDue;
              }
            }
            stateDirty = true;
          }

          if (historyRes.latestHistoryId && historyRes.latestHistoryId !== this.historyId) {
            this.historyId = historyRes.latestHistoryId;
            stateDirty = true;
          }
          this.lastCheckedAtMs = now;
        }
      } catch (err) {
        cycleErrors += 1;
        this.stats.errors += 1;
        this.logger?.warn(
          'Gmail 差分履歴取得 (users.history.list) に失敗しました',
          err instanceof Error ? err.message : String(err),
        );
      }

      // 2. 遅延満了（または即時）スレッドの Precheck & Webhook 配送
      const dueEntries = [...this.pendingThreads.values()]
        .filter((entry) => entry.dueAtMs <= now)
        .sort((a, b) => a.dueAtMs - b.dueAtMs);

      if (dueEntries.length > 0) {
        try {
          await this.ensureLabelCache(accessToken, now);
        } catch {
          // ラベル取得失敗時は ID フォールバックで続行
        }
      }

      for (const entry of dueEntries) {
        let thread: GmailThreadResource | null;
        try {
          thread = await this.fetchThreadFull(accessToken, entry.threadId);
        } catch (err) {
          cycleErrors += 1;
          this.stats.errors += 1;
          this.logger?.warn(
            `Gmail スレッド取得 (users.threads.get) に失敗したため次回再試行します (threadId=${entry.threadId})`,
            err instanceof Error ? err.message : String(err),
          );
          continue;
        }

        if (!thread || !Array.isArray(thread.messages) || thread.messages.length === 0) {
          this.pendingThreads.delete(entry.threadId);
          for (const mid of entry.messageIds) {
            this.markProcessed(mid, entry.lastReceivedAtMs, now);
          }
          stateDirty = true;
          continue;
        }

        const ownerEmailSet = new Set(ownerEmails);
        const threadMsgs = thread.messages
          .map((m, idx) => ({ msg: m, timeMs: parseMessageTimestampMs(m, now), idx }))
          .sort((a, b) => a.timeMs - b.timeMs || a.idx - b.idx);

        // Precheck 1: 保留中の最初の受信時刻以降に、オーナー自身からの送信メッセージ（SENT ラベルまたはオーナー From）が存在するか
        const hasOwnerReply = threadMsgs.some(({ msg, timeMs }) => {
          if (!msg.id || entry.messageIds.includes(msg.id)) return false;
          if (timeMs < entry.firstReceivedAtMs) return false;
          const labels = new Set((msg.labelIds ?? []).map((l) => l.toUpperCase()));
          if (labels.has('SENT')) return true;
          const fromParsed = parseEmailAddresses(getGmailHeaderValue(msg.payload?.headers, 'From'));
          const fromEmail = fromParsed[0]?.email ?? '';
          return fromEmail.length > 0 && ownerEmailSet.has(fromEmail);
        });

        if (hasOwnerReply) {
          this.pendingThreads.delete(entry.threadId);
          for (const mid of entry.messageIds) {
            this.markProcessed(mid, entry.lastReceivedAtMs, now);
          }
          this.stats.skippedByOwnerReply += 1;
          cycleSkippedByOwnerReply += 1;
          stateDirty = true;
          this.logger?.info(
            `Gmail オーナー返信済みを検知し Orca Webhook 配送をキャンセルしました (threadId=${entry.threadId})`,
          );
          continue;
        }

        // 対象メッセージ抽出
        const pendingIdSet = new Set(entry.messageIds);
        const targetEntries = threadMsgs.filter(({ msg }) => msg.id && pendingIdSet.has(msg.id));

        if (targetEntries.length === 0) {
          this.pendingThreads.delete(entry.threadId);
          for (const mid of entry.messageIds) {
            this.markProcessed(mid, entry.lastReceivedAtMs, now);
          }
          stateDirty = true;
          continue;
        }

        // Precheck 2: cancelOnArchive（INBOX ラベルなし、または TRASH / SPAM 移動済み）
        if (this.activeFilterConfig.cancelOnArchive) {
          const anyActiveInInbox = targetEntries.some(({ msg }) => {
            const labels = new Set((msg.labelIds ?? []).map((l) => l.toUpperCase()));
            return labels.has('INBOX') && !labels.has('TRASH') && !labels.has('SPAM');
          });
          if (!anyActiveInInbox) {
            this.pendingThreads.delete(entry.threadId);
            for (const mid of entry.messageIds) {
              this.markProcessed(mid, entry.lastReceivedAtMs, now);
            }
            this.stats.skippedByArchive += 1;
            cycleSkippedByArchive += 1;
            stateDirty = true;
            this.logger?.info(
              `Gmail アーカイブ/ゴミ箱/迷惑メール移動済みを検知し Orca Webhook 配送をキャンセルしました (threadId=${entry.threadId})`,
            );
            continue;
          }
        }

        // Precheck 3: cancelOnRead（対象メッセージがすべて既読 = UNREAD なし）
        if (this.activeFilterConfig.cancelOnRead) {
          const anyUnread = targetEntries.some(({ msg }) =>
            (msg.labelIds ?? []).some((l) => l.toUpperCase() === 'UNREAD'),
          );
          if (!anyUnread) {
            this.pendingThreads.delete(entry.threadId);
            for (const mid of entry.messageIds) {
              this.markProcessed(mid, entry.lastReceivedAtMs, now);
            }
            this.stats.skippedByRead += 1;
            cycleSkippedByRead += 1;
            stateDirty = true;
            this.logger?.info(
              `Gmail 既読化を検知し Orca Webhook 配送をキャンセルしました (threadId=${entry.threadId})`,
            );
            continue;
          }
        }

        // Webhook ペイロード構築
        const batchEntries = targetEntries.slice(0, this.maxMessagesPerBatch);
        const aggregatedLabelIds = new Set<string>();
        for (const { msg } of batchEntries) {
          for (const lid of msg.labelIds ?? []) {
            aggregatedLabelIds.add(lid);
          }
        }
        await this.refreshLabelCacheIfUnknown(accessToken, [...aggregatedLabelIds], now);
        const resolvedLabels = this.resolveLabelNames([...aggregatedLabelIds]);

        const rawSubject =
          getGmailHeaderValue(batchEntries[0]!.msg.payload?.headers, 'Subject') ??
          getGmailHeaderValue(threadMsgs[0]!.msg.payload?.headers, 'Subject') ??
          '';
        const subject = safeTruncate(decodeRfc2047Header(rawSubject), 500) || '(no subject)';

        const payloadMessages: GmailOrcaWebhookMessageItem[] = batchEntries.map(({ msg, timeMs }) => {
          const headers = msg.payload?.headers;
          const fromParsed = parseEmailAddresses(getGmailHeaderValue(headers, 'From'));
          const fromEntry = fromParsed[0];
          const toList = parseEmailAddresses(getGmailHeaderValue(headers, 'To')).map((a) => a.email);
          const ccList = parseEmailAddresses(getGmailHeaderValue(headers, 'Cc')).map((a) => a.email);

          return {
            messageId: msg.id!,
            from: {
              name: fromEntry?.name ?? fromEntry?.email ?? 'Unknown',
              email: fromEntry?.email ?? '',
            },
            to: toList,
            cc: ccList,
            date: new Date(timeMs).toISOString(),
            snippet: safeTruncate(decodeHtmlEntities(msg.snippet ?? ''), 500),
            bodyText: extractGmailBodyText(msg.payload, msg.snippet, this.maxBodyChars),
            attachments: extractGmailAttachments(msg.payload),
          };
        });

        const waitingMinutes = entry.immediate
          ? 0
          : Math.round((Math.max(0, now - entry.firstReceivedAtMs) / 60_000) * 10) / 10;

        const payload: GmailOrcaWebhookPayload = {
          platform: 'gmail',
          conversationKey: `gmail:${entry.threadId}`,
          scope: 'email',
          reason: entry.reason,
          threadId: entry.threadId,
          subject,
          matchedRules: [...entry.matchedRules],
          labels: resolvedLabels,
          messages: payloadMessages,
          timing: {
            firstReceivedAt: new Date(entry.firstReceivedAtMs).toISOString(),
            triggeredAt: new Date(now).toISOString(),
            waitingMinutes,
            immediate: entry.immediate,
          },
          jumpUrl: `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(entry.threadId)}`,
        };

        try {
          this.onWebhookPayload?.(payload);
          const result = await this.deliver(payload);
          if (result === 'sent' || result === 'dry-run') {
            this.pendingThreads.delete(entry.threadId);
            for (const mid of entry.messageIds) {
              this.markProcessed(mid, entry.lastReceivedAtMs, now);
            }
            this.stats.dispatchedBatches += 1;
            cycleDispatchedBatches += 1;
            stateDirty = true;
          } else if (result === 'dropped') {
            this.pendingThreads.delete(entry.threadId);
            for (const mid of entry.messageIds) {
              this.markProcessed(mid, entry.lastReceivedAtMs, now);
            }
            cycleErrors += 1;
            this.stats.errors += 1;
            stateDirty = true;
          } else {
            cycleErrors += 1;
            this.stats.errors += 1;
          }
        } catch (err) {
          cycleErrors += 1;
          this.stats.errors += 1;
          this.logger?.error(
            `Gmail ポーラーの Orca Webhook 配送で例外が発生しました (threadId=${entry.threadId})`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      return {
        executed: true,
        skippedBecauseBusy: false,
        initializedCursor: cycleInitializedCursor,
        messagesEvaluated: cycleMessagesEvaluated,
        dispatchedBatches: cycleDispatchedBatches,
        skippedByNoiseFilter: cycleSkippedByNoiseFilter,
        skippedByOwnerReply: cycleSkippedByOwnerReply,
        skippedByArchive: cycleSkippedByArchive,
        skippedByRead: cycleSkippedByRead,
        errors: cycleErrors,
      };
    } finally {
      this.persistStateIfNeeded(stateDirty);
    }
  }
}
