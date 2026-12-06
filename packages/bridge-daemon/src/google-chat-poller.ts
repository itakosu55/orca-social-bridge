// Google Chat REST API 定期ポーラー（既定 3 分間隔・createTime 基準 30 分未返信判定）
// SQLite（bridge.sqlite）・pending.json には一切保存せず、重複防止用の最小メッセージ ID カーソルのみ
// 権限 0o600 の軽量 JSON ファイルへ原子的保存する（本文・送信者・スペース名等の内容データは非保存）。

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  SCHEMA_VERSION,
  systemClock,
  type Clock,
  type GoogleChatOrcaWebhookMessageItem,
  type GoogleChatOrcaWebhookPayload,
  type SafeLogger,
} from '@orca-social-bridge/core';
import {
  createWebhookDeliverer,
  extractSecretValuesForRedaction,
  type WebhookDeliverer,
} from '@orca-social-bridge/orca-sink';
import { GoogleChatOAuthError } from './google-chat-oauth.js';
import {
  buildGoogleChatConversationKey,
  firstNonEmptyString,
  sanitizeGoogleChatJumpUrl,
} from './google-chat-pending-queue.js';
import {
  isOwnerPrincipal,
  normalizeOwnerEmail,
  normalizeOwnerUserId,
  SPACE_RESOURCE_PATTERN,
  type GoogleChatTokenProvider,
} from './google-chat-reply-checker.js';

const DEFAULT_CHAT_API_BASE_URL = 'https://chat.googleapis.com/v1';
const DEFAULT_POLL_INTERVAL_MS = 180_000; // 3 分
const DEFAULT_POLL_WINDOW_MS = 7_200_000; // 2 時間
const DEFAULT_POLL_MAX_SPACES = 20;
const DEFAULT_DEBOUNCE_MS = 1_800_000; // 30 分
const DEFAULT_MAX_WAIT_MS = 7_200_000; // 2 時間
const DEFAULT_MAX_MESSAGES_PER_BATCH = 20;
const DEFAULT_MAX_SPACES_PAGES = 5;
const DEFAULT_MAX_MESSAGES_PAGES = 3;
const DEFAULT_MAX_REACTION_CHECKS = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CURSOR_EXTRA_TTL_MS = 600_000; // 10 分
const DEFAULT_MAX_HANDLED_ENTRIES = 10_000;

const FULL_MESSAGE_PATTERN = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9._-]+$/;

interface GoogleChatSpaceItem {
  name?: string;
  displayName?: string;
  spaceType?: string;
  type?: string;
  lastActiveTime?: string;
  spaceUri?: string;
}

interface GoogleChatAnnotation {
  type?: string;
  userMention?: {
    type?: string;
    user?: {
      name?: string;
      displayName?: string;
      email?: string;
      type?: string;
    };
  };
}

interface GoogleChatMessageItem {
  name?: string;
  createTime?: string;
  text?: string;
  formattedText?: string;
  sender?: {
    name?: string;
    displayName?: string;
    email?: string;
    type?: string;
  };
  thread?: {
    name?: string;
  };
  annotations?: GoogleChatAnnotation[];
}

interface GoogleChatReactionItem {
  name?: string;
  user?: {
    name?: string;
    displayName?: string;
    email?: string;
    type?: string;
  };
}

interface PollerStateFileSchema {
  version: 1;
  handled: Record<string, number>;
}

interface UnrepliedTarget {
  messageName: string;
  createTimeMs: number;
  senderName: string;
  senderEmail: string | null;
  text: string;
  jumpUrl: string | null;
  reason: 'dm' | 'mention';
  scope: 'dm' | 'mention';
}

class GoogleChatPollerHttpError extends Error {
  readonly status: number;

  constructor(status: number, endpoint: string) {
    super(`Google Chat API エラー (HTTP ${status}, endpoint=${endpoint})`);
    this.name = 'GoogleChatPollerHttpError';
    this.status = status;
  }
}

export interface GoogleChatPollerOptions {
  oauthClient: GoogleChatTokenProvider;
  deliver?: WebhookDeliverer<GoogleChatOrcaWebhookPayload>;
  orcaWebhookUrl?: string;
  orcaWebhookSecret?: string;
  dryRun?: boolean;
  webhookMaxAttempts?: number;
  pollIntervalMs?: number;
  pollWindowMs?: number;
  pollMaxSpaces?: number;
  debounceMs?: number;
  maxWaitMs?: number;
  maxMessagesPerBatch?: number;
  includeMentionAll?: boolean;
  ownerUserId?: string;
  ownerEmail?: string;
  stateFilePath?: string | null;
  apiBaseUrl?: string;
  maxSpacesPages?: number;
  maxMessagesPagesPerSpace?: number;
  maxReactionChecks?: number;
  maxHandledEntries?: number;
  requestTimeoutMs?: number;
  initialDelayMs?: number;
  fetch?: typeof fetch;
  webhookFetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  onWebhookPayload?: (payload: GoogleChatOrcaWebhookPayload) => void;
}

export interface GoogleChatPollerStats {
  enabled: true;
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
}

export interface PollOnceResult {
  executed: boolean;
  skippedBecauseBusy: boolean;
  activeSpacesScanned: number;
  dispatchedBatches: number;
  skippedByOwnerReply: number;
  skippedByOwnerReaction: number;
  errors: number;
}

function writePollerStateAtomic(filePath: string, handledIds: ReadonlyMap<string, number>): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const handled: Record<string, number> = {};
  for (const [messageName, expiresAtMs] of handledIds.entries()) {
    handled[messageName] = expiresAtMs;
  }
  const payload: PollerStateFileSchema = {
    version: 1,
    handled,
  };
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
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

/**
 * Google Chat REST API を定期ポーリングし、`createTime` 基準で 30 分未返信の
 * メンション・DM のみを Orca Webhook へ配送する（SQLite / pending.json 非保存）。
 */
export class GoogleChatPoller {
  private readonly oauthClient: GoogleChatTokenProvider;
  private readonly deliver: WebhookDeliverer<GoogleChatOrcaWebhookPayload>;
  private readonly pollIntervalMs: number;
  private readonly pollWindowMs: number;
  private readonly pollMaxSpaces: number;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxMessagesPerBatch: number;
  private readonly includeMentionAll: boolean;
  private readonly configuredOwnerUserId: string | null;
  private readonly configuredOwnerEmail: string | null;
  private readonly stateFilePath: string | null;
  private readonly apiBaseUrl: string;
  private readonly maxSpacesPages: number;
  private readonly maxMessagesPagesPerSpace: number;
  private readonly maxReactionChecks: number;
  private readonly maxHandledEntries: number;
  private readonly requestTimeoutMs: number;
  private readonly initialDelayMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;
  private readonly onWebhookPayload?: (payload: GoogleChatOrcaWebhookPayload) => void;

  private readonly handledIds = new Map<string, number>();
  private activePollPromise: Promise<PollOnceResult> | null = null;
  private timer: unknown = undefined;
  private started = false;

  private stats = {
    pollCycles: 0,
    activeSpacesScanned: 0,
    dispatchedBatches: 0,
    skippedByOwnerReply: 0,
    skippedByOwnerReaction: 0,
    errors: 0,
    lastPollAt: null as string | null,
  };

  constructor(opts: GoogleChatPollerOptions) {
    this.oauthClient = opts.oauthClient;
    this.pollIntervalMs = Math.max(1, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.pollWindowMs = Math.max(0, opts.pollWindowMs ?? DEFAULT_POLL_WINDOW_MS);
    this.pollMaxSpaces = Math.max(1, opts.pollMaxSpaces ?? DEFAULT_POLL_MAX_SPACES);
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(0, opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    this.maxMessagesPerBatch = Math.max(
      1,
      opts.maxMessagesPerBatch ?? DEFAULT_MAX_MESSAGES_PER_BATCH,
    );
    this.includeMentionAll = opts.includeMentionAll ?? true;
    this.configuredOwnerUserId = normalizeOwnerUserId(opts.ownerUserId);
    this.configuredOwnerEmail = normalizeOwnerEmail(opts.ownerEmail);
    this.stateFilePath = opts.stateFilePath ?? null;
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_CHAT_API_BASE_URL).replace(/\/+$/, '');
    this.maxSpacesPages = Math.max(1, opts.maxSpacesPages ?? DEFAULT_MAX_SPACES_PAGES);
    this.maxMessagesPagesPerSpace = Math.max(
      1,
      opts.maxMessagesPagesPerSpace ?? DEFAULT_MAX_MESSAGES_PAGES,
    );
    this.maxReactionChecks = Math.max(
      1,
      opts.maxReactionChecks ?? DEFAULT_MAX_REACTION_CHECKS,
    );
    this.maxHandledEntries = Math.max(
      100,
      opts.maxHandledEntries ?? DEFAULT_MAX_HANDLED_ENTRIES,
    );
    this.requestTimeoutMs = Math.max(
      1000,
      opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    );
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
      createWebhookDeliverer<GoogleChatOrcaWebhookPayload>({
        url: orcaUrl,
        secret: orcaSecret,
        dryRun: Boolean(opts.dryRun),
        maxAttempts: opts.webhookMaxAttempts,
        logger: this.logger,
        fetch: opts.webhookFetch ?? opts.fetch,
        now: opts.clock ? () => opts.clock!.now() : undefined,
      });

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

  getStats(): GoogleChatPollerStats {
    return {
      enabled: true,
      intervalMs: this.pollIntervalMs,
      debounceMs: this.debounceMs,
      windowMs: this.pollWindowMs,
      ...this.stats,
    };
  }

  pollOnce(): Promise<PollOnceResult> {
    if (this.activePollPromise !== null) {
      return Promise.resolve({
        executed: false,
        skippedBecauseBusy: true,
        activeSpacesScanned: 0,
        dispatchedBatches: 0,
        skippedByOwnerReply: 0,
        skippedByOwnerReaction: 0,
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
        `Google Chat ポーラー状態ファイルの読み込みに失敗したため空状態から開始します (${this.stateFilePath})`,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }

    const handledRaw = (parsed as { handled?: unknown }).handled;
    if (!handledRaw || typeof handledRaw !== 'object' || Array.isArray(handledRaw)) {
      return;
    }

    const now = this.clock.now();
    for (const [messageName, expiresAt] of Object.entries(handledRaw as Record<string, unknown>)) {
      if (
        typeof messageName === 'string' &&
        messageName.length > 0 &&
        typeof expiresAt === 'number' &&
        Number.isFinite(expiresAt) &&
        expiresAt > now
      ) {
        this.handledIds.set(messageName, expiresAt);
      }
    }
  }

  private pruneExpiredHandled(now: number): boolean {
    let removed = false;
    for (const [messageName, expiresAt] of this.handledIds.entries()) {
      if (expiresAt <= now) {
        this.handledIds.delete(messageName);
        removed = true;
      }
    }
    return removed;
  }

  private isHandled(messageName: string, now: number): boolean {
    const expiresAt = this.handledIds.get(messageName);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.handledIds.delete(messageName);
      return false;
    }
    return true;
  }

  private markHandled(messageName: string, createTimeMs: number, now: number): void {
    const expiresAtMs =
      Math.max(now, createTimeMs) +
      Math.max(this.pollWindowMs, 60_000) +
      DEFAULT_CURSOR_EXTRA_TTL_MS;
    this.handledIds.set(messageName, expiresAtMs);
    while (this.handledIds.size > this.maxHandledEntries) {
      const oldestKey = this.handledIds.keys().next().value;
      if (oldestKey === undefined) break;
      this.handledIds.delete(oldestKey);
    }
  }

  private persistStateIfNeeded(dirty: boolean): void {
    if (!dirty || !this.stateFilePath) return;
    try {
      writePollerStateAtomic(this.stateFilePath, this.handledIds);
    } catch (err) {
      this.stats.errors += 1;
      this.logger?.warn(
        `Google Chat ポーラー状態ファイルの保存に失敗しました (${this.stateFilePath})`,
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
      throw new GoogleChatPollerHttpError(res.status, endpointLabel);
    }
    return { ok: true, data: (await res.json()) as T };
  }

  private async listRecentActiveSpaces(
    accessToken: string,
    windowStart: number,
  ): Promise<GoogleChatSpaceItem[]> {
    const collected: GoogleChatSpaceItem[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < this.maxSpacesPages; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/spaces`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const res = await this.fetchJson<{
        spaces?: GoogleChatSpaceItem[];
        nextPageToken?: string;
      }>(url.toString(), accessToken, 'spaces.list');

      if (!res.ok) break;
      if (Array.isArray(res.data.spaces)) {
        collected.push(...res.data.spaces);
      }
      if (!res.data.nextPageToken) break;
      pageToken = res.data.nextPageToken;
    }

    const candidates: Array<{ space: GoogleChatSpaceItem; lastActiveMs: number }> = [];
    for (const space of collected) {
      if (typeof space.name !== 'string' || !SPACE_RESOURCE_PATTERN.test(space.name)) {
        continue;
      }
      const lastActiveMs =
        typeof space.lastActiveTime === 'string' ? Date.parse(space.lastActiveTime) : NaN;
      if (!Number.isFinite(lastActiveMs) || lastActiveMs < windowStart) {
        continue;
      }
      candidates.push({ space, lastActiveMs });
    }

    candidates.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
    return candidates.slice(0, this.pollMaxSpaces).map((c) => c.space);
  }

  private async listSpaceMessages(
    accessToken: string,
    spaceName: string,
    windowStartIso: string,
  ): Promise<GoogleChatMessageItem[]> {
    const collected: GoogleChatMessageItem[] = [];
    let pageToken: string | undefined;
    const filter = `createTime > "${windowStartIso}"`;

    for (let page = 0; page < this.maxMessagesPagesPerSpace; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/${spaceName}/messages`);
      url.searchParams.set('filter', filter);
      url.searchParams.set('orderBy', 'createTime asc');
      url.searchParams.set('pageSize', '100');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const res = await this.fetchJson<{
        messages?: GoogleChatMessageItem[];
        nextPageToken?: string;
      }>(url.toString(), accessToken, 'spaces.messages.list');

      if (!res.ok) break;
      if (Array.isArray(res.data.messages)) {
        collected.push(...res.data.messages);
      }
      if (!res.data.nextPageToken) break;
      pageToken = res.data.nextPageToken;
    }

    return collected;
  }

  private isMentionTarget(
    msg: GoogleChatMessageItem,
    ownerUserId: string | null,
    ownerEmail: string | null,
  ): boolean {
    if (!Array.isArray(msg.annotations)) return false;
    for (const ann of msg.annotations) {
      if (ann?.type !== 'USER_MENTION') continue;
      const mention = ann.userMention;
      if (!mention) continue;
      if (isOwnerPrincipal(mention.user, ownerUserId, ownerEmail)) {
        return true;
      }
      if (this.includeMentionAll && mention.type === 'MENTION_ALL') {
        return true;
      }
    }
    return false;
  }

  private async hasOwnerReactionOnBatch(params: {
    accessToken: string;
    targets: readonly UnrepliedTarget[];
    ownerUserId: string | null;
    ownerEmail: string | null;
    conversationKey: string;
  }): Promise<boolean> {
    const candidateNames: string[] = [];
    const seen = new Set<string>();

    for (let i = params.targets.length - 1; i >= 0; i -= 1) {
      const name = params.targets[i]!.messageName;
      if (!FULL_MESSAGE_PATTERN.test(name) || seen.has(name)) continue;
      seen.add(name);
      candidateNames.push(name);
      if (candidateNames.length >= this.maxReactionChecks) break;
    }

    try {
      for (const messageName of candidateNames) {
        let pageToken: string | undefined;
        for (let page = 0; page < 2; page += 1) {
          const url = new URL(`${this.apiBaseUrl}/${messageName}/reactions`);
          url.searchParams.set('pageSize', '100');
          if (pageToken) {
            url.searchParams.set('pageToken', pageToken);
          }

          const res = await this.fetchJson<{
            reactions?: GoogleChatReactionItem[];
            nextPageToken?: string;
          }>(url.toString(), params.accessToken, 'spaces.messages.reactions.list');

          if (!res.ok) {
            break;
          }
          const reactions = Array.isArray(res.data.reactions) ? res.data.reactions : [];
          for (const reaction of reactions) {
            if (reaction.user?.type === 'BOT') continue;
            if (isOwnerPrincipal(reaction.user, params.ownerUserId, params.ownerEmail)) {
              return true;
            }
          }

          if (!res.data.nextPageToken) break;
          pageToken = res.data.nextPageToken;
        }
      }
      return false;
    } catch (err) {
      this.logger?.warn(
        `Google Chat リアクション確認に失敗したためフェイルオープンで配送を継続します (conv=${params.conversationKey})`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  private async executePollOnce(): Promise<PollOnceResult> {
    const now = this.clock.now();
    const windowStart = now - this.pollWindowMs;
    const windowStartIso = new Date(Math.max(0, windowStart)).toISOString();

    this.stats.pollCycles += 1;
    this.stats.lastPollAt = new Date(now).toISOString();

    let stateDirty = this.pruneExpiredHandled(now);
    let cycleActiveSpacesScanned = 0;
    let cycleDispatchedBatches = 0;
    let cycleSkippedByOwnerReply = 0;
    let cycleSkippedByOwnerReaction = 0;
    let cycleErrors = 0;

    try {
      let accessToken: string;
      let tokenOwnerUserId: string | null;
      let tokenOwnerEmail: string | null;
      try {
        const tokenResult = await this.oauthClient.getAccessToken();
        accessToken = tokenResult.accessToken;
        tokenOwnerUserId = tokenResult.ownerUserId;
        tokenOwnerEmail = tokenResult.ownerEmail;
      } catch (err) {
        cycleErrors += 1;
        this.stats.errors += 1;
        if (err instanceof GoogleChatOAuthError && err.code === 'token_file_missing') {
          this.logger?.warn(
            'Google Chat ポーリング用の OAuth トークンファイルが見つからないためスキップします（pnpm run gchat:auth を実行してください）',
          );
        } else {
          this.logger?.warn(
            'Google Chat ポーリングの OAuth トークン取得に失敗しました',
            err instanceof Error ? err.message : String(err),
          );
        }
        return {
          executed: true,
          skippedBecauseBusy: false,
          activeSpacesScanned: 0,
          dispatchedBatches: 0,
          skippedByOwnerReply: 0,
          skippedByOwnerReaction: 0,
          errors: cycleErrors,
        };
      }

      const ownerUserId = this.configuredOwnerUserId ?? normalizeOwnerUserId(tokenOwnerUserId);
      const ownerEmail = this.configuredOwnerEmail ?? normalizeOwnerEmail(tokenOwnerEmail);
      if (!ownerUserId && !ownerEmail) {
        cycleErrors += 1;
        this.stats.errors += 1;
        this.logger?.warn(
          'Google Chat ポーラーのオーナー識別情報（ownerUserId / ownerEmail）が未設定のためスキップします',
        );
        return {
          executed: true,
          skippedBecauseBusy: false,
          activeSpacesScanned: 0,
          dispatchedBatches: 0,
          skippedByOwnerReply: 0,
          skippedByOwnerReaction: 0,
          errors: cycleErrors,
        };
      }

      let targetSpaces: GoogleChatSpaceItem[];
      try {
        targetSpaces = await this.listRecentActiveSpaces(accessToken, windowStart);
      } catch (err) {
        cycleErrors += 1;
        this.stats.errors += 1;
        this.logger?.warn(
          'Google Chat ポーリングのスペース一覧取得に失敗しました',
          err instanceof Error ? err.message : String(err),
        );
        return {
          executed: true,
          skippedBecauseBusy: false,
          activeSpacesScanned: 0,
          dispatchedBatches: 0,
          skippedByOwnerReply: 0,
          skippedByOwnerReaction: 0,
          errors: cycleErrors,
        };
      }

      for (const space of targetSpaces) {
        const spaceName = space.name!;
        this.stats.activeSpacesScanned += 1;
        cycleActiveSpacesScanned += 1;

        let messages: GoogleChatMessageItem[];
        try {
          messages = await this.listSpaceMessages(accessToken, spaceName, windowStartIso);
        } catch (err) {
          cycleErrors += 1;
          this.stats.errors += 1;
          this.logger?.warn(
            `Google Chat ポーリングのメッセージ取得に失敗しました (space=${spaceName})`,
            err instanceof Error ? err.message : String(err),
          );
          continue;
        }

        const spaceDisplayName = firstNonEmptyString([space.displayName], 200) ?? spaceName;
        const spaceType = (space.spaceType ?? space.type ?? '').trim().toUpperCase();
        const jumpUrl = sanitizeGoogleChatJumpUrl(space.spaceUri);

        // スレッド単位（message.thread?.name ?? "default"）でグルーピング
        const threadGroups = new Map<
          string,
          Array<{ msg: GoogleChatMessageItem; createTimeMs: number; index: number }>
        >();

        for (let i = 0; i < messages.length; i += 1) {
          const msg = messages[i]!;
          const createTimeMs = typeof msg.createTime === 'string' ? Date.parse(msg.createTime) : NaN;
          if (!Number.isFinite(createTimeMs) || createTimeMs < windowStart) {
            continue;
          }
          const threadKey = firstNonEmptyString([msg.thread?.name], 200) ?? 'default';
          let list = threadGroups.get(threadKey);
          if (!list) {
            list = [];
            threadGroups.set(threadKey, list);
          }
          list.push({ msg, createTimeMs, index: i });
        }

        for (const [threadKey, items] of threadGroups.entries()) {
          items.sort((a, b) => a.createTimeMs - b.createTimeMs || a.index - b.index);

          let latestOwnerReplyMs = -Infinity;
          for (const item of items) {
            if (
              item.msg.sender?.type === 'HUMAN' &&
              isOwnerPrincipal(item.msg.sender, ownerUserId, ownerEmail)
            ) {
              if (item.createTimeMs > latestOwnerReplyMs) {
                latestOwnerReplyMs = item.createTimeMs;
              }
            }
          }

          const unrepliedTargets: UnrepliedTarget[] = [];

          for (const item of items) {
            const msg = item.msg;
            if (msg.sender?.type !== 'HUMAN') continue;
            if (isOwnerPrincipal(msg.sender, ownerUserId, ownerEmail)) continue;

            let reason: 'dm' | 'mention';
            if (spaceType === 'DIRECT_MESSAGE') {
              reason = 'dm';
            } else if (this.isMentionTarget(msg, ownerUserId, ownerEmail)) {
              reason = 'mention';
            } else {
              continue;
            }

            const text = firstNonEmptyString([msg.text, msg.formattedText], 4000);
            if (!text) continue;

            const messageName = firstNonEmptyString([msg.name], 300);
            if (!messageName) continue;

            if (item.createTimeMs <= latestOwnerReplyMs) {
              if (!this.isHandled(messageName, now)) {
                this.markHandled(messageName, item.createTimeMs, now);
                stateDirty = true;
                this.stats.skippedByOwnerReply += 1;
                cycleSkippedByOwnerReply += 1;
              }
              continue;
            }

            if (this.isHandled(messageName, now)) {
              continue;
            }

            const senderName =
              firstNonEmptyString(
                [msg.sender.displayName, msg.sender.email, msg.sender.name],
                120,
              ) ?? 'Unknown';
            const senderEmail = firstNonEmptyString([msg.sender.email], 200);

            unrepliedTargets.push({
              messageName,
              createTimeMs: item.createTimeMs,
              senderName,
              senderEmail,
              text,
              jumpUrl,
              reason,
              scope: reason,
            });
          }

          if (unrepliedTargets.length === 0) {
            continue;
          }

          const firstTargetMs = unrepliedTargets[0]!.createTimeMs;
          const lastTargetMs = unrepliedTargets[unrepliedTargets.length - 1]!.createTimeMs;
          const isDue =
            now - lastTargetMs >= this.debounceMs ||
            (this.maxWaitMs > 0 && now - firstTargetMs >= this.maxWaitMs);

          if (!isDue) {
            continue;
          }

          const threadId = threadKey === 'default' ? null : threadKey;
          const conversationKey = buildGoogleChatConversationKey(spaceName, threadId);

          const hasReaction = await this.hasOwnerReactionOnBatch({
            accessToken,
            targets: unrepliedTargets,
            ownerUserId,
            ownerEmail,
            conversationKey,
          });

          if (hasReaction) {
            for (const target of unrepliedTargets) {
              this.markHandled(target.messageName, target.createTimeMs, now);
            }
            stateDirty = true;
            this.stats.skippedByOwnerReaction += 1;
            cycleSkippedByOwnerReaction += 1;
            this.logger?.info(
              `Google Chat オーナー対応済み (owner_reaction) を検知し Orca Webhook 配送をスキップしました (conv=${conversationKey})`,
            );
            continue;
          }

          const batchTargets = unrepliedTargets.slice(0, this.maxMessagesPerBatch);
          const hasDm = batchTargets.some((t) => t.reason === 'dm');
          const batchReason = hasDm ? 'dm' : 'mention';
          const batchScope = hasDm ? 'dm' : 'mention';

          const payloadMessages: GoogleChatOrcaWebhookMessageItem[] = batchTargets.map((t) => ({
            eventId: t.messageName,
            senderName: t.senderName,
            senderEmail: t.senderEmail,
            text: t.text,
            sentAt: new Date(t.createTimeMs).toISOString(),
            receivedAt: new Date(t.createTimeMs).toISOString(),
            jumpUrl: t.jumpUrl,
          }));

          const payload: GoogleChatOrcaWebhookPayload = {
            schemaVersion: SCHEMA_VERSION,
            platform: 'google_chat',
            scope: batchScope,
            reason: batchReason,
            conversationKey,
            space: {
              id: spaceName,
              name: spaceDisplayName,
            },
            threadId,
            messages: payloadMessages,
            timing: {
              firstReceivedAt: new Date(firstTargetMs).toISOString(),
              lastReceivedAt: new Date(lastTargetMs).toISOString(),
              dispatchedAt: new Date(now).toISOString(),
              elapsedMs: Math.max(0, now - firstTargetMs),
            },
            jumpUrl,
          };

          try {
            this.onWebhookPayload?.(payload);
            const result = await this.deliver(payload);
            if (result === 'sent' || result === 'dry-run') {
              for (const target of unrepliedTargets) {
                this.markHandled(target.messageName, target.createTimeMs, now);
              }
              stateDirty = true;
              this.stats.dispatchedBatches += 1;
              cycleDispatchedBatches += 1;
            } else {
              cycleErrors += 1;
              this.stats.errors += 1;
            }
          } catch (err) {
            cycleErrors += 1;
            this.stats.errors += 1;
            this.logger?.error(
              `Google Chat ポーラーの Orca Webhook 配送で例外が発生しました (conv=${conversationKey})`,
              err instanceof Error ? err.message : String(err),
            );
          }
        }
      }

      return {
        executed: true,
        skippedBecauseBusy: false,
        activeSpacesScanned: cycleActiveSpacesScanned,
        dispatchedBatches: cycleDispatchedBatches,
        skippedByOwnerReply: cycleSkippedByOwnerReply,
        skippedByOwnerReaction: cycleSkippedByOwnerReaction,
        errors: cycleErrors,
      };
    } finally {
      this.persistStateIfNeeded(stateDirty);
    }
  }
}
