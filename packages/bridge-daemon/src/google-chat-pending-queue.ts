// Google Chat 外部 Webhook 用のインメモリ 30 分未返信待機キュー（SQLite 非保存）
// Clock を注入できる純粋設計とし、単体テストで決定的に検証可能にしている。

import { randomUUID } from 'node:crypto';
import {
  resolveWebhookHandlingMeta,
  safeTruncate,
  sanitizeUrl,
  SCHEMA_VERSION,
  systemClock,
  type Clock,
  type GoogleChatOrcaWebhookMessageItem,
  type GoogleChatOrcaWebhookPayload,
  type SafeLogger,
} from '@orca-social-bridge/core';

const MAX_TIMER_MS = 60 * 1000;
const DEFAULT_DEBOUNCE_MS = 1_800_000; // 30 分
const DEFAULT_MAX_WAIT_MS = 7_200_000; // 2 時間
const DEFAULT_MAX_MESSAGES_PER_BATCH = 20;
const DEFAULT_DEDUPE_TTL_MS = 600_000; // 10 分
const DEFAULT_DEDUPE_MAX_ENTRIES = 2000;

const ALLOWED_GOOGLE_CHAT_JUMP_HOSTS = new Set(['chat.google.com', 'mail.google.com']);

export interface NormalizedGoogleChatEvent {
  eventId: string;
  hasExplicitEventId: boolean;
  conversationKey: string;
  space: {
    id: string;
    name: string;
  };
  threadId: string | null;
  senderName: string;
  senderEmail: string | null;
  text: string;
  sentAt: string;
  receivedAt: string;
  receivedAtMs: number;
  jumpUrl: string | null;
  reason: string;
  scope: string;
}

export function firstNonEmptyString(candidates: readonly unknown[], maxLength = 500): string | null {
  for (const val of candidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (trimmed.length > 0) {
      return safeTruncate(trimmed, maxLength);
    }
  }
  return null;
}

/**
 * conversationKey 用にスペース名・スレッド ID を正規化する（日本語等の Unicode 文字は維持しつつ区切り文字のみ置換）。
 */
export function normalizeGoogleChatKeySegment(raw: string, fallback: string, maxLength = 120): string {
  const cleaned = raw
    .trim()
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\s:/\\?#]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) {
    return fallback;
  }
  return Array.from(cleaned).slice(0, maxLength).join('');
}

/**
 * `threadId` 有無に応じて Google Chat 用の会話キーを生成する。
 */
export function buildGoogleChatConversationKey(spaceKey: string, threadId: string | null): string {
  const normSpace = normalizeGoogleChatKeySegment(spaceKey, 'google_chat');
  const normThread = threadId ? normalizeGoogleChatKeySegment(threadId, 'default') : 'default';
  return `google_chat:${normSpace}:${normThread}`;
}

/**
 * `https://chat.google.com/...` や `https://mail.google.com/...` のみ安全なリンクとして許可し、
 * `http:` / `javascript:` / 不正 URL は破棄する。
 */
export function sanitizeGoogleChatJumpUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.port && parsed.port !== '443') return null;

    const host = parsed.hostname.toLowerCase();
    const isAllowed =
      ALLOWED_GOOGLE_CHAT_JUMP_HOSTS.has(host) || host.endsWith('.chat.google.com');
    if (!isAllowed) return null;

    return sanitizeUrl(parsed.toString());
  } catch {
    return null;
  }
}

function extractSenderName(obj: Record<string, unknown>): string {
  const senderObj =
    obj.sender && typeof obj.sender === 'object' && !Array.isArray(obj.sender)
      ? (obj.sender as Record<string, unknown>)
      : null;

  return (
    firstNonEmptyString(
      [
        typeof obj.sender === 'string' ? obj.sender : null,
        obj.senderName,
        obj.author,
        senderObj?.displayName,
        senderObj?.name,
      ],
      120,
    ) ?? 'Unknown'
  );
}

function extractSenderEmail(obj: Record<string, unknown>): string | null {
  const senderObj =
    obj.sender && typeof obj.sender === 'object' && !Array.isArray(obj.sender)
      ? (obj.sender as Record<string, unknown>)
      : null;

  return firstNonEmptyString([obj.senderEmail, senderObj?.email], 200);
}

function extractSpaceRefs(obj: Record<string, unknown>): {
  id: string;
  name: string;
  keySource: string;
} {
  const spaceObj =
    obj.space && typeof obj.space === 'object' && !Array.isArray(obj.space)
      ? (obj.space as Record<string, unknown>)
      : null;
  const spaceStr = typeof obj.space === 'string' ? obj.space : null;

  const rawId = firstNonEmptyString([obj.spaceId, spaceObj?.id], 200);
  const rawName = firstNonEmptyString(
    [obj.spaceName, spaceObj?.displayName, spaceObj?.name, spaceStr],
    200,
  );

  const id = rawId ?? rawName ?? 'Google Chat';
  const name = rawName ?? rawId ?? 'Google Chat';
  const keySource = rawId ?? rawName ?? 'Google Chat';
  return { id, name, keySource };
}

function extractThreadId(obj: Record<string, unknown>): string | null {
  const threadObj =
    obj.thread && typeof obj.thread === 'object' && !Array.isArray(obj.thread)
      ? (obj.thread as Record<string, unknown>)
      : null;

  return firstNonEmptyString(
    [
      obj.threadId,
      typeof obj.thread === 'string' ? obj.thread : null,
      obj.threadKey,
      threadObj?.id,
      threadObj?.name,
      threadObj?.threadKey,
    ],
    200,
  );
}

function normalizeSentAt(rawCandidates: readonly unknown[], fallbackIso: string): string {
  for (const val of rawCandidates) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed) continue;
    const parsedMs = Date.parse(trimmed);
    if (Number.isFinite(parsedMs)) {
      return new Date(parsedMs).toISOString();
    }
  }
  return fallbackIso;
}

function normalizeReason(raw: unknown): string {
  if (typeof raw !== 'string') return 'mention';
  const cleaned = raw.trim().toLowerCase();
  if (/^[a-z0-9_]{1,32}$/.test(cleaned)) {
    return cleaned;
  }
  return 'mention';
}

/**
 * Google Workspace Studio 等の柔軟な JSON ボディを検証・正規化する。
 * `token` / `secret` フィールドは一切読み取らず出力へも含めない。
 */
export function normalizeGoogleChatPayload(
  raw: unknown,
  nowMs = Date.now(),
): { ok: true; value: NormalizedGoogleChatEvent } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'invalid_json_object' };
  }
  const obj = raw as Record<string, unknown>;

  const text = firstNonEmptyString([obj.message, obj.text, obj.content], 4000);
  if (!text) {
    return { ok: false, error: 'message_text_required' };
  }

  const receivedAt = new Date(nowMs).toISOString();
  const spaceRefs = extractSpaceRefs(obj);
  const threadId = extractThreadId(obj);
  const conversationKey = buildGoogleChatConversationKey(spaceRefs.keySource, threadId);

  const explicitEventId = firstNonEmptyString([obj.eventId, obj.messageId], 200);
  const eventId = explicitEventId ?? `gchat_${randomUUID()}`;

  const reason = normalizeReason(obj.reason);
  const scope = reason === 'dm' ? 'dm' : 'mention';

  const jumpUrl =
    sanitizeGoogleChatJumpUrl(obj.messageUrl) ??
    sanitizeGoogleChatJumpUrl(obj.jumpUrl) ??
    sanitizeGoogleChatJumpUrl(obj.url);

  const sentAt = normalizeSentAt([obj.sentAt, obj.timestamp], receivedAt);

  return {
    ok: true,
    value: {
      eventId,
      hasExplicitEventId: explicitEventId !== null,
      conversationKey,
      space: {
        id: spaceRefs.id,
        name: spaceRefs.name,
      },
      threadId,
      senderName: extractSenderName(obj),
      senderEmail: extractSenderEmail(obj),
      text,
      sentAt,
      receivedAt,
      receivedAtMs: nowMs,
      jumpUrl,
      reason,
      scope,
    },
  };
}

interface PendingGoogleChatEntry {
  conversationKey: string;
  space: { id: string; name: string };
  threadId: string | null;
  scope: string;
  reason: string;
  firstReceivedAt: number;
  lastReceivedAt: number;
  deadline: number;
  maxDeadline: number | null;
  latestJumpUrl: string | null;
  messages: GoogleChatOrcaWebhookMessageItem[];
}

export type GoogleChatPrecheckReason = 'owner_reply' | 'owner_reaction';

export type PrecheckDecision =
  | { action: 'cancel'; reason: GoogleChatPrecheckReason }
  | { action: 'dispatch'; reason?: string };

export interface GoogleChatPendingQueueOptions {
  debounceMs?: number;
  maxWaitMs?: number;
  maxMessagesPerBatch?: number;
  dedupeTtlMs?: number;
  dedupeMaxEntries?: number;
  clock?: Clock;
  logger?: SafeLogger;
  beforeDispatch?: (
    payload: GoogleChatOrcaWebhookPayload,
  ) => Promise<PrecheckDecision> | PrecheckDecision;
  onDispatch: (payload: GoogleChatOrcaWebhookPayload) => Promise<void> | void;
}

/**
 * Google Chat 用のインメモリ Sliding Window 未返信待機キュー。
 * SQLite やファイルシステムへは一切永続化しない。
 */
export class GoogleChatPendingQueue {
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly maxMessagesPerBatch: number;
  private readonly dedupeTtlMs: number;
  private readonly dedupeMaxEntries: number;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;
  private readonly beforeDispatch?: GoogleChatPendingQueueOptions['beforeDispatch'];
  private readonly onDispatch: GoogleChatPendingQueueOptions['onDispatch'];

  private readonly pending = new Map<string, PendingGoogleChatEntry>();
  private readonly seenEvents = new Map<string, number>();
  private readonly inFlight = new Set<Promise<void>>();
  private timer: unknown = undefined;
  private started = false;

  private stats = {
    enqueued: 0,
    deduplicated: 0,
    dispatchedBatches: 0,
    dispatchErrors: 0,
    cancelledByOwnerReply: 0,
    cancelledByOwnerReaction: 0,
    precheckErrors: 0,
  };

  constructor(opts: GoogleChatPendingQueueOptions) {
    this.debounceMs = Math.max(0, opts.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(0, opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
    this.maxMessagesPerBatch = Math.max(1, opts.maxMessagesPerBatch ?? DEFAULT_MAX_MESSAGES_PER_BATCH);
    this.dedupeTtlMs = Math.max(0, opts.dedupeTtlMs ?? DEFAULT_DEDUPE_TTL_MS);
    this.dedupeMaxEntries = Math.max(10, opts.dedupeMaxEntries ?? DEFAULT_DEDUPE_MAX_ENTRIES);
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
    this.beforeDispatch = opts.beforeDispatch;
    this.onDispatch = opts.onDispatch;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.processDue();
    this.schedule();
  }

  stop(): void {
    this.started = false;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  isIdle(): boolean {
    return this.inFlight.size === 0;
  }

  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  pendingCount(): number {
    let total = 0;
    for (const entry of this.pending.values()) {
      total += entry.messages.length;
    }
    return total;
  }

  pendingConversationsCount(): number {
    return this.pending.size;
  }

  getStats() {
    return {
      ...this.stats,
      pendingConversations: this.pending.size,
      pendingMessages: this.pendingCount(),
    };
  }

  enqueue(event: NormalizedGoogleChatEvent): 'added' | 'duplicate' {
    const now = this.clock.now();
    this.pruneDedupeCache(now);

    if (event.hasExplicitEventId && this.dedupeTtlMs > 0) {
      const dedupeKey = `${event.conversationKey}:${event.eventId}`;
      const existingExpiry = this.seenEvents.get(dedupeKey);
      if (existingExpiry !== undefined && existingExpiry > now) {
        this.stats.deduplicated += 1;
        return 'duplicate';
      }
      this.rememberDedupeKey(dedupeKey, now + this.dedupeTtlMs);
    }

    const msgItem: GoogleChatOrcaWebhookMessageItem = {
      eventId: event.eventId,
      senderName: event.senderName,
      senderEmail: event.senderEmail,
      text: event.text,
      sentAt: event.sentAt,
      receivedAt: event.receivedAt,
      jumpUrl: event.jumpUrl,
    };

    const existing = this.pending.get(event.conversationKey);
    if (!existing) {
      const maxDeadline =
        this.maxWaitMs > 0 ? now + Math.max(this.debounceMs, this.maxWaitMs) : null;
      const nextDue = now + this.debounceMs;
      const deadline = maxDeadline !== null ? Math.min(nextDue, maxDeadline) : nextDue;

      this.pending.set(event.conversationKey, {
        conversationKey: event.conversationKey,
        space: { ...event.space },
        threadId: event.threadId,
        scope: event.scope,
        reason: event.reason,
        firstReceivedAt: now,
        lastReceivedAt: now,
        deadline,
        maxDeadline,
        latestJumpUrl: event.jumpUrl,
        messages: [msgItem],
      });
    } else {
      existing.lastReceivedAt = now;
      const nextDue = now + this.debounceMs;
      existing.deadline =
        existing.maxDeadline !== null ? Math.min(nextDue, existing.maxDeadline) : nextDue;

      if (existing.messages.length < this.maxMessagesPerBatch) {
        existing.messages.push(msgItem);
      }
      if (event.jumpUrl) {
        existing.latestJumpUrl = event.jumpUrl;
      }
      if (existing.reason !== 'dm' && event.reason === 'dm') {
        existing.reason = 'dm';
        existing.scope = 'dm';
      }
    }

    this.stats.enqueued += 1;
    if (this.started) {
      this.processDue();
      this.schedule();
    }
    return 'added';
  }

  private rememberDedupeKey(key: string, expiresAt: number): void {
    this.seenEvents.set(key, expiresAt);
    while (this.seenEvents.size > this.dedupeMaxEntries) {
      const oldestKey = this.seenEvents.keys().next().value;
      if (oldestKey === undefined) break;
      this.seenEvents.delete(oldestKey);
    }
  }

  private pruneDedupeCache(now: number): void {
    for (const [k, expiresAt] of this.seenEvents.entries()) {
      if (expiresAt <= now) {
        this.seenEvents.delete(k);
      }
    }
  }

  private schedule(): void {
    if (!this.started) return;
    if (this.timer !== undefined) {
      this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }

    let nextDeadline = Infinity;
    for (const entry of this.pending.values()) {
      if (entry.deadline < nextDeadline) {
        nextDeadline = entry.deadline;
      }
    }
    if (nextDeadline === Infinity) return;

    const now = this.clock.now();
    const delay = Math.min(Math.max(nextDeadline - now, 0), MAX_TIMER_MS);
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      this.processDue();
      this.schedule();
    }, delay);
  }

  private processDue(): void {
    const now = this.clock.now();
    const dueEntries: PendingGoogleChatEntry[] = [];
    for (const entry of this.pending.values()) {
      if (entry.deadline <= now) {
        dueEntries.push(entry);
      }
    }
    if (dueEntries.length === 0) return;

    for (const entry of dueEntries) {
      this.pending.delete(entry.conversationKey);
    }

    for (const entry of dueEntries) {
      const handling = resolveWebhookHandlingMeta();
      const payload: GoogleChatOrcaWebhookPayload = {
        schemaVersion: SCHEMA_VERSION,
        platform: 'google_chat',
        scope: entry.scope,
        reason: entry.reason,
        handlingStatus: handling.status,
        handling,
        conversationKey: entry.conversationKey,
        space: { ...entry.space },
        threadId: entry.threadId,
        messages: entry.messages.map((m) => ({ ...m })),
        timing: {
          firstReceivedAt: new Date(entry.firstReceivedAt).toISOString(),
          lastReceivedAt: new Date(entry.lastReceivedAt).toISOString(),
          dispatchedAt: new Date(now).toISOString(),
          elapsedMs: Math.max(0, now - entry.firstReceivedAt),
          debounceMs: this.debounceMs,
          maxWaitMs: this.maxWaitMs,
          quietMs: Math.max(0, now - entry.lastReceivedAt),
          flushedByMaxWait:
            this.maxWaitMs > 0 &&
            now - entry.firstReceivedAt >= Math.max(this.debounceMs, this.maxWaitMs) &&
            now - entry.lastReceivedAt < this.debounceMs,
        },
        jumpUrl: entry.latestJumpUrl,
      };
      this.dispatch(payload);
    }
  }

  private dispatch(payload: GoogleChatOrcaWebhookPayload): void {
    const task = (async () => {
      if (this.beforeDispatch) {
        try {
          const decision = await this.beforeDispatch(payload);
          if (decision.action === 'cancel') {
            if (decision.reason === 'owner_reply') {
              this.stats.cancelledByOwnerReply += 1;
            } else {
              this.stats.cancelledByOwnerReaction += 1;
            }
            this.logger?.info(
              `Google Chat オーナー対応済み (${decision.reason}) を検知し Orca Webhook 配送をキャンセルしました (conv=${payload.conversationKey})`,
            );
            return;
          }
          if (decision.reason === 'precheck_error') {
            this.stats.precheckErrors += 1;
          }
        } catch (err) {
          this.stats.precheckErrors += 1;
          this.logger?.warn(
            `Google Chat 事前確認で例外が発生したためフェイルオープンで配送を継続します (conv=${payload.conversationKey})`,
            err,
          );
        }
      }

      this.stats.dispatchedBatches += 1;
      try {
        await this.onDispatch(payload);
      } catch (err) {
        this.stats.dispatchErrors += 1;
        this.logger?.error(
          `Google Chat Webhook 配送処理で例外が発生しました (conv=${payload.conversationKey})`,
          err,
        );
      }
    })().finally(() => {
      this.inFlight.delete(task);
    });

    this.inFlight.add(task);
  }
}
