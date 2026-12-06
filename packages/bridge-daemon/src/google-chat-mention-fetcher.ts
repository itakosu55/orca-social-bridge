// Google Chat 最小 Body（ping）受信時の REST API メンション／DM 取得フェッチャー
// SQLite / pending.json には一切書き込まず、完全インメモリ（lastScanAtMs・直列化制御）で動作する。

import { randomUUID } from 'node:crypto';
import {
  systemClock,
  type Clock,
  type SafeLogger,
} from '@orca-social-bridge/core';
import {
  buildGoogleChatConversationKey,
  firstNonEmptyString,
  sanitizeGoogleChatJumpUrl,
  type NormalizedGoogleChatEvent,
} from './google-chat-pending-queue.js';
import {
  isOwnerPrincipal,
  normalizeOwnerEmail,
  normalizeOwnerUserId,
  SPACE_RESOURCE_PATTERN,
  type GoogleChatTokenProvider,
} from './google-chat-reply-checker.js';

const DEFAULT_CHAT_API_BASE_URL = 'https://chat.googleapis.com/v1';
const DEFAULT_LOOKBACK_MS = 300_000; // 5 分
const DEFAULT_MAX_SPACES = 20;
const DEFAULT_MAX_SPACES_PAGES = 5;
const DEFAULT_MAX_MESSAGES_PAGES = 2;
const DEFAULT_SCAN_SKEW_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export interface GoogleChatPingHint {
  spaceId?: string;
  spaceName?: string;
}

export interface GoogleChatMentionFetcherOptions {
  oauthClient: GoogleChatTokenProvider;
  ownerUserId?: string;
  ownerEmail?: string;
  lookbackMs?: number;
  maxSpaces?: number;
  includeMentionAll?: boolean;
  maxSpacesPages?: number;
  maxMessagesPagesPerSpace?: number;
  skewMs?: number;
  requestTimeoutMs?: number;
  apiBaseUrl?: string;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
}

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

interface GoogleChatFetchedMessage {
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

class GoogleChatFetcherHttpError extends Error {
  readonly status: number;

  constructor(status: number, endpoint: string) {
    super(`Google Chat API エラー (HTTP ${status}, endpoint=${endpoint})`);
    this.name = 'GoogleChatFetcherHttpError';
    this.status = status;
  }
}

/**
 * ping 受信時に Google Chat REST API からアクティブスペースのメンション・DM を取得し、
 * `GoogleChatPendingQueue` へ投入する（直列化＋再スキャン予約でバースト抑止）。
 */
export class GoogleChatMentionFetcher {
  private readonly oauthClient: GoogleChatTokenProvider;
  private readonly configuredOwnerUserId: string | null;
  private readonly configuredOwnerEmail: string | null;
  private readonly lookbackMs: number;
  private readonly maxSpaces: number;
  private readonly includeMentionAll: boolean;
  private readonly maxSpacesPages: number;
  private readonly maxMessagesPagesPerSpace: number;
  private readonly skewMs: number;
  private readonly requestTimeoutMs: number;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;

  private lastScanAtMs: number | null = null;
  private activeLoopPromise: Promise<void> | null = null;
  private rerunRequested = false;
  private pendingHint: GoogleChatPingHint | undefined;
  private pendingHasUnscopedPing = false;

  private stats = {
    pingRequests: 0,
    pingFetchedMessages: 0,
    pingEnqueuedMessages: 0,
    pingErrors: 0,
  };

  constructor(opts: GoogleChatMentionFetcherOptions) {
    this.oauthClient = opts.oauthClient;
    this.configuredOwnerUserId = normalizeOwnerUserId(opts.ownerUserId);
    this.configuredOwnerEmail = normalizeOwnerEmail(opts.ownerEmail);
    this.lookbackMs = Math.max(0, opts.lookbackMs ?? DEFAULT_LOOKBACK_MS);
    this.maxSpaces = Math.max(1, opts.maxSpaces ?? DEFAULT_MAX_SPACES);
    this.includeMentionAll = opts.includeMentionAll ?? true;
    this.maxSpacesPages = Math.max(1, opts.maxSpacesPages ?? DEFAULT_MAX_SPACES_PAGES);
    this.maxMessagesPagesPerSpace = Math.max(
      1,
      opts.maxMessagesPagesPerSpace ?? DEFAULT_MAX_MESSAGES_PAGES,
    );
    this.skewMs = Math.max(0, opts.skewMs ?? DEFAULT_SCAN_SKEW_MS);
    this.requestTimeoutMs = Math.max(1000, opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_CHAT_API_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
  }

  isIdle(): boolean {
    return this.activeLoopPromise === null;
  }

  async whenIdle(): Promise<void> {
    while (this.activeLoopPromise !== null) {
      await this.activeLoopPromise;
    }
  }

  getStats() {
    return { ...this.stats };
  }

  triggerPing(
    hint: GoogleChatPingHint | undefined,
    onEvent: (event: NormalizedGoogleChatEvent) => 'added' | 'duplicate' | void,
  ): Promise<void> {
    this.stats.pingRequests += 1;

    if (this.activeLoopPromise !== null) {
      this.rerunRequested = true;
      if (!hint || (!hint.spaceId && !hint.spaceName)) {
        this.pendingHasUnscopedPing = true;
        this.pendingHint = undefined;
      } else if (!this.pendingHasUnscopedPing && !this.pendingHint) {
        this.pendingHint = hint;
      } else {
        this.pendingHint = undefined;
      }
      return this.activeLoopPromise;
    }

    this.activeLoopPromise = this.runScanLoop(hint, onEvent).finally(() => {
      this.activeLoopPromise = null;
    });
    return this.activeLoopPromise;
  }

  private async runScanLoop(
    initialHint: GoogleChatPingHint | undefined,
    onEvent: (event: NormalizedGoogleChatEvent) => 'added' | 'duplicate' | void,
  ): Promise<void> {
    let nextHint: GoogleChatPingHint | undefined = initialHint;
    while (true) {
      try {
        await this.scanOnce(nextHint, onEvent);
      } catch (err) {
        this.stats.pingErrors += 1;
        this.logger?.warn(
          'Google Chat ping モードの取得処理でエラーが発生しました',
          err instanceof Error ? err.message : String(err),
        );
      }

      if (!this.rerunRequested) {
        break;
      }
      this.rerunRequested = false;
      nextHint = this.pendingHasUnscopedPing ? undefined : this.pendingHint;
      this.pendingHint = undefined;
      this.pendingHasUnscopedPing = false;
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
      throw new GoogleChatFetcherHttpError(res.status, endpointLabel);
    }
    return { ok: true, data: (await res.json()) as T };
  }

  private async listAllSpaces(accessToken: string): Promise<GoogleChatSpaceItem[]> {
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

    return collected;
  }

  private selectTargetSpaces(
    spaces: readonly GoogleChatSpaceItem[],
    sinceMs: number,
    hint?: GoogleChatPingHint,
  ): GoogleChatSpaceItem[] {
    const hintSpaceId = hint?.spaceId?.trim();
    const hintSpaceName = hint?.spaceName?.trim().toLowerCase();

    const candidates: Array<{
      space: GoogleChatSpaceItem;
      isHinted: boolean;
      lastActiveMs: number;
    }> = [];

    for (const space of spaces) {
      if (typeof space.name !== 'string' || !SPACE_RESOURCE_PATTERN.test(space.name)) {
        continue;
      }

      const isHinted = Boolean(
        (hintSpaceId && space.name === hintSpaceId) ||
          (hintSpaceName &&
            typeof space.displayName === 'string' &&
            space.displayName.trim().toLowerCase() === hintSpaceName),
      );

      const lastActiveMs =
        typeof space.lastActiveTime === 'string' ? Date.parse(space.lastActiveTime) : NaN;
      const isRecent = Number.isFinite(lastActiveMs) && lastActiveMs >= sinceMs;

      if (isHinted || isRecent) {
        candidates.push({
          space,
          isHinted,
          lastActiveMs: Number.isFinite(lastActiveMs) ? lastActiveMs : 0,
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.isHinted !== b.isHinted) {
        return a.isHinted ? -1 : 1;
      }
      return b.lastActiveMs - a.lastActiveMs;
    });

    return candidates.slice(0, this.maxSpaces).map((c) => c.space);
  }

  private async listSpaceMessages(
    accessToken: string,
    spaceName: string,
    sinceIso: string,
  ): Promise<GoogleChatFetchedMessage[]> {
    const collected: GoogleChatFetchedMessage[] = [];
    let pageToken: string | undefined;
    const filter = `createTime > "${sinceIso}"`;

    for (let page = 0; page < this.maxMessagesPagesPerSpace; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/${spaceName}/messages`);
      url.searchParams.set('filter', filter);
      url.searchParams.set('orderBy', 'createTime asc');
      url.searchParams.set('pageSize', '50');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const res = await this.fetchJson<{
        messages?: GoogleChatFetchedMessage[];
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
    msg: GoogleChatFetchedMessage,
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

  private hasLaterOwnerReplyInBatch(
    messages: readonly GoogleChatFetchedMessage[],
    candidateMsg: GoogleChatFetchedMessage,
    candidateCreateMs: number,
    ownerUserId: string | null,
    ownerEmail: string | null,
  ): boolean {
    const candidateThread = firstNonEmptyString([candidateMsg.thread?.name], 200);
    for (const other of messages) {
      if (other === candidateMsg) continue;
      if (other.sender?.type !== 'HUMAN') continue;
      if (!isOwnerPrincipal(other.sender, ownerUserId, ownerEmail)) continue;
      const otherCreateMs =
        typeof other.createTime === 'string' ? Date.parse(other.createTime) : NaN;
      if (!Number.isFinite(otherCreateMs) || otherCreateMs <= candidateCreateMs) continue;

      if (candidateThread) {
        if (other.thread?.name === candidateThread) {
          return true;
        }
      } else {
        return true;
      }
    }
    return false;
  }

  private async scanOnce(
    hint: GoogleChatPingHint | undefined,
    onEvent: (event: NormalizedGoogleChatEvent) => 'added' | 'duplicate' | void,
  ): Promise<void> {
    const scanStartedAtMs = this.clock.now();
    const sinceMs =
      this.lastScanAtMs !== null
        ? Math.max(scanStartedAtMs - this.lookbackMs, this.lastScanAtMs - this.skewMs)
        : scanStartedAtMs - this.lookbackMs;
    const sinceIso = new Date(Math.max(0, sinceMs)).toISOString();

    const tokenResult = await this.oauthClient.getAccessToken();
    const ownerUserId =
      this.configuredOwnerUserId ?? normalizeOwnerUserId(tokenResult.ownerUserId);
    const ownerEmail =
      this.configuredOwnerEmail ?? normalizeOwnerEmail(tokenResult.ownerEmail);

    if (!ownerUserId && !ownerEmail) {
      this.stats.pingErrors += 1;
      this.logger?.warn(
        'Google Chat ping モードのオーナー識別情報（ownerUserId / ownerEmail）が未設定のため取得をスキップします',
      );
      return;
    }

    const spaces = await this.listAllSpaces(tokenResult.accessToken);
    const targetSpaces = this.selectTargetSpaces(spaces, sinceMs, hint);

    let hadSpaceError = false;

    for (const space of targetSpaces) {
      const spaceName = space.name!;
      let messages: GoogleChatFetchedMessage[];
      try {
        messages = await this.listSpaceMessages(tokenResult.accessToken, spaceName, sinceIso);
      } catch (err) {
        hadSpaceError = true;
        this.stats.pingErrors += 1;
        this.logger?.warn(
          `Google Chat ping モードのスペース取得に失敗しました (space=${spaceName})`,
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }

      const spaceDisplayName = firstNonEmptyString([space.displayName], 200) ?? spaceName;
      const spaceType = (space.spaceType ?? space.type ?? '').toUpperCase();
      const jumpUrl = sanitizeGoogleChatJumpUrl(space.spaceUri);

      for (const msg of messages) {
        if (msg.sender?.type !== 'HUMAN') continue;
        if (isOwnerPrincipal(msg.sender, ownerUserId, ownerEmail)) continue;

        const createMs = typeof msg.createTime === 'string' ? Date.parse(msg.createTime) : NaN;
        if (!Number.isFinite(createMs) || createMs <= sinceMs) continue;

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

        if (this.hasLaterOwnerReplyInBatch(messages, msg, createMs, ownerUserId, ownerEmail)) {
          continue;
        }

        const nowMs = this.clock.now();
        const explicitEventId = firstNonEmptyString([msg.name], 200);
        const eventId = explicitEventId ?? `gchat_${randomUUID()}`;
        const threadId = firstNonEmptyString([msg.thread?.name], 200);
        const conversationKey = buildGoogleChatConversationKey(spaceName, threadId);
        const senderName =
          firstNonEmptyString(
            [msg.sender.displayName, msg.sender.email, msg.sender.name],
            120,
          ) ?? 'Unknown';
        const senderEmail = firstNonEmptyString([msg.sender.email], 200);
        const sentAt = new Date(createMs).toISOString();
        const receivedAt = new Date(nowMs).toISOString();

        const event: NormalizedGoogleChatEvent = {
          eventId,
          hasExplicitEventId: explicitEventId !== null,
          conversationKey,
          space: {
            id: spaceName,
            name: spaceDisplayName,
          },
          threadId,
          senderName,
          senderEmail,
          text,
          sentAt,
          receivedAt,
          receivedAtMs: nowMs,
          jumpUrl,
          reason,
          scope: reason,
        };

        this.stats.pingFetchedMessages += 1;
        const enqueueRes = onEvent(event);
        if (enqueueRes === 'added') {
          this.stats.pingEnqueuedMessages += 1;
        }
      }
    }

    if (!hadSpaceError) {
      this.lastScanAtMs = scanStartedAtMs;
    }
  }
}
