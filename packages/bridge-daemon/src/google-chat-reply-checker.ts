// Google Chat 30 分待機後の事前返信・リアクション確認（Bot 未起動キャンセル）
// オーナーの個人 OAuth 読み取り専用トークンで Google Chat REST API を照会し、
// オーナー本人の返信またはリアクションが確認された場合は Orca Webhook 配送をキャンセルする。
// SQLite / pending.json には一切書き込まず、API 障害時はフェイルオープン（配送継続）する。

import {
  systemClock,
  type Clock,
  type GoogleChatOrcaWebhookPayload,
  type SafeLogger,
} from '@orca-social-bridge/core';
import type { GoogleChatOAuthAccessResult } from './google-chat-oauth.js';
import type { PrecheckDecision } from './google-chat-pending-queue.js';

const DEFAULT_CHAT_API_BASE_URL = 'https://chat.googleapis.com/v1';
const DEFAULT_SPACES_CACHE_TTL_MS = 10 * 60 * 1000; // 10 分
const DEFAULT_MAX_SPACES_PAGES = 10;
const DEFAULT_MAX_MESSAGES_PAGES = 2;
const DEFAULT_MAX_REACTION_CHECKS = 5;
const DEFAULT_ANCHOR_SKEW_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

export const SPACE_RESOURCE_PATTERN = /^spaces\/[A-Za-z0-9_-]+$/;
const FULL_THREAD_PATTERN = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9._-]+$/;
const SHORT_THREAD_PREFIX_PATTERN = /^threads\/[A-Za-z0-9._-]+$/;
const SAFE_SHORT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const FULL_MESSAGE_PATTERN = /^spaces\/[A-Za-z0-9_-]+\/messages\/[A-Za-z0-9._-]+$/;

export interface GoogleChatTokenProvider {
  getAccessToken(opts?: { forceRefresh?: boolean }): Promise<GoogleChatOAuthAccessResult>;
}

export interface GoogleChatReplyCheckerOptions {
  oauthClient: GoogleChatTokenProvider;
  ownerUserId?: string;
  ownerEmail?: string;
  fetch?: typeof fetch;
  clock?: Clock;
  logger?: SafeLogger;
  apiBaseUrl?: string;
  spacesCacheTtlMs?: number;
  maxSpacesPages?: number;
  maxMessagesPages?: number;
  maxReactionChecks?: number;
  anchorSkewMs?: number;
  requestTimeoutMs?: number;
}

interface GoogleChatSpaceResource {
  name?: string;
  displayName?: string;
  spaceType?: string;
}

interface GoogleChatMessageResource {
  name?: string;
  createTime?: string;
  sender?: {
    name?: string;
    displayName?: string;
    email?: string;
    type?: string;
  };
  thread?: {
    name?: string;
  };
}

interface GoogleChatReactionResource {
  name?: string;
  user?: {
    name?: string;
    displayName?: string;
    email?: string;
    type?: string;
  };
}

class GoogleChatApiHttpError extends Error {
  readonly status: number;

  constructor(status: number, endpoint: string) {
    super(`Google Chat API エラー (HTTP ${status}, endpoint=${endpoint})`);
    this.name = 'GoogleChatApiHttpError';
    this.status = status;
  }
}

export function normalizeOwnerUserId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('users/')) return trimmed;
  if (!trimmed.includes('/')) return `users/${trimmed}`;
  return trimmed;
}

export function normalizeOwnerEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function isOwnerPrincipal(
  principal: { name?: unknown; email?: unknown } | undefined,
  ownerUserId: string | null,
  ownerEmail: string | null,
): boolean {
  if (!principal) return false;
  if (ownerUserId && typeof principal.name === 'string' && principal.name.trim() === ownerUserId) {
    return true;
  }
  if (
    ownerEmail &&
    typeof principal.email === 'string' &&
    principal.email.trim().toLowerCase() === ownerEmail
  ) {
    return true;
  }
  return false;
}

/**
 * バッチ内の最新メッセージ時刻・timing.lastReceivedAt から基準時刻（anchorMs）を算出する。
 * この時刻より「後」のオーナー返信のみをキャンセル対象とすることで、
 * 「メンション1 → オーナー返信 → 追加メンション2」の再通知漏れを防ぐ。
 */
export function computeGoogleChatAnchorMs(payload: GoogleChatOrcaWebhookPayload): number {
  let maxMs = 0;
  const consider = (iso: string | undefined) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > maxMs) {
      maxMs = ms;
    }
  };
  consider(payload.timing?.lastReceivedAt);
  consider(payload.timing?.firstReceivedAt);
  for (const msg of payload.messages) {
    consider(msg.sentAt);
    consider(msg.receivedAt);
  }
  return maxMs;
}

function resolveThreadName(spaceName: string, threadId: string | null): string | null {
  if (!threadId) return null;
  const trimmed = threadId.trim();
  if (!trimmed || trimmed.includes('..')) return null;

  if (FULL_THREAD_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (SHORT_THREAD_PREFIX_PATTERN.test(trimmed)) {
    return `${spaceName}/${trimmed}`;
  }
  if (SAFE_SHORT_ID_PATTERN.test(trimmed)) {
    return `${spaceName}/threads/${trimmed}`;
  }
  return null;
}

function resolveMessageName(spaceName: string, eventId: string): string | null {
  const trimmed = eventId.trim();
  if (!trimmed || trimmed.startsWith('gchat_') || trimmed.includes('..')) {
    return null;
  }
  if (FULL_MESSAGE_PATTERN.test(trimmed)) {
    return trimmed;
  }
  if (SAFE_SHORT_ID_PATTERN.test(trimmed)) {
    return `${spaceName}/messages/${trimmed}`;
  }
  return null;
}

/**
 * 30 分待機後に Google Chat REST API を照会してオーナーの返信／リアクション有無を判定するチェッカー。
 */
export class GoogleChatReplyChecker {
  private readonly oauthClient: GoogleChatTokenProvider;
  private readonly configuredOwnerUserId: string | null;
  private readonly configuredOwnerEmail: string | null;
  private readonly fetchFn: typeof fetch;
  private readonly clock: Clock;
  private readonly logger?: SafeLogger;
  private readonly apiBaseUrl: string;
  private readonly spacesCacheTtlMs: number;
  private readonly maxSpacesPages: number;
  private readonly maxMessagesPages: number;
  private readonly maxReactionChecks: number;
  private readonly anchorSkewMs: number;
  private readonly requestTimeoutMs: number;

  private spacesCache: { fetchedAtMs: number; spaces: GoogleChatSpaceResource[] } | null = null;

  constructor(opts: GoogleChatReplyCheckerOptions) {
    this.oauthClient = opts.oauthClient;
    this.configuredOwnerUserId = normalizeOwnerUserId(opts.ownerUserId);
    this.configuredOwnerEmail = normalizeOwnerEmail(opts.ownerEmail);
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.clock = opts.clock ?? systemClock;
    this.logger = opts.logger;
    this.apiBaseUrl = (opts.apiBaseUrl ?? DEFAULT_CHAT_API_BASE_URL).replace(/\/+$/, '');
    this.spacesCacheTtlMs = Math.max(0, opts.spacesCacheTtlMs ?? DEFAULT_SPACES_CACHE_TTL_MS);
    this.maxSpacesPages = Math.max(1, opts.maxSpacesPages ?? DEFAULT_MAX_SPACES_PAGES);
    this.maxMessagesPages = Math.max(1, opts.maxMessagesPages ?? DEFAULT_MAX_MESSAGES_PAGES);
    this.maxReactionChecks = Math.max(1, opts.maxReactionChecks ?? DEFAULT_MAX_REACTION_CHECKS);
    this.anchorSkewMs = Math.max(0, opts.anchorSkewMs ?? DEFAULT_ANCHOR_SKEW_MS);
    this.requestTimeoutMs = Math.max(1000, opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  }

  async check(payload: GoogleChatOrcaWebhookPayload): Promise<PrecheckDecision> {
    try {
      const tokenResult = await this.oauthClient.getAccessToken();
      const ownerUserId = this.configuredOwnerUserId ?? normalizeOwnerUserId(tokenResult.ownerUserId);
      const ownerEmail = this.configuredOwnerEmail ?? normalizeOwnerEmail(tokenResult.ownerEmail);

      if (!ownerUserId && !ownerEmail) {
        this.logger?.warn(
          `Google Chat 事前確認のオーナー識別情報が未設定のため配送を継続します (conv=${payload.conversationKey})`,
        );
        return { action: 'dispatch', reason: 'precheck_error' };
      }

      const spaceName = await this.resolveSpaceName(tokenResult.accessToken, payload);
      if (!spaceName) {
        this.logger?.warn(
          `Google Chat スペース ID を解決できないためフェイルオープンで配送を継続します (conv=${payload.conversationKey})`,
        );
        return { action: 'dispatch', reason: 'space_unresolved' };
      }

      const anchorMs = computeGoogleChatAnchorMs(payload);
      const threadName = resolveThreadName(spaceName, payload.threadId);
      if (payload.threadId && !threadName) {
        this.logger?.warn(
          `Google Chat threadId の形式を解釈できないためフェイルオープンで配送を継続します (conv=${payload.conversationKey})`,
        );
        return { action: 'dispatch', reason: 'thread_unresolved' };
      }

      const replied = await this.hasOwnerReplyAfterAnchor({
        accessToken: tokenResult.accessToken,
        spaceName,
        threadName,
        anchorMs,
        ownerUserId,
        ownerEmail,
      });
      if (replied) {
        return { action: 'cancel', reason: 'owner_reply' };
      }

      const reacted = await this.hasOwnerReactionOnBatch({
        accessToken: tokenResult.accessToken,
        spaceName,
        payload,
        ownerUserId,
        ownerEmail,
      });
      if (reacted) {
        return { action: 'cancel', reason: 'owner_reaction' };
      }

      return { action: 'dispatch' };
    } catch (err) {
      this.logger?.warn(
        `Google Chat 事前確認中にエラーが発生したためフェイルオープンで配送を継続します (conv=${payload.conversationKey})`,
        err instanceof Error ? err.message : String(err),
      );
      return { action: 'dispatch', reason: 'precheck_error' };
    }
  }

  private async fetchJson<T>(url: string, accessToken: string, endpointLabel: string): Promise<T> {
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });

    if (!res.ok) {
      throw new GoogleChatApiHttpError(res.status, endpointLabel);
    }

    return (await res.json()) as T;
  }

  private async listSpacesCached(accessToken: string): Promise<GoogleChatSpaceResource[]> {
    const nowMs = this.clock.now();
    if (
      this.spacesCache &&
      this.spacesCacheTtlMs > 0 &&
      nowMs - this.spacesCache.fetchedAtMs < this.spacesCacheTtlMs
    ) {
      return this.spacesCache.spaces;
    }

    const collected: GoogleChatSpaceResource[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < this.maxSpacesPages; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/spaces`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const data = await this.fetchJson<{
        spaces?: GoogleChatSpaceResource[];
        nextPageToken?: string;
      }>(url.toString(), accessToken, 'spaces.list');

      if (Array.isArray(data.spaces)) {
        collected.push(...data.spaces);
      }
      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    this.spacesCache = { fetchedAtMs: nowMs, spaces: collected };
    return collected;
  }

  private async resolveSpaceName(
    accessToken: string,
    payload: GoogleChatOrcaWebhookPayload,
  ): Promise<string | null> {
    if (SPACE_RESOURCE_PATTERN.test(payload.space.id)) {
      return payload.space.id;
    }

    const targetDisplayName = (payload.space.name || payload.space.id).trim().toLowerCase();
    if (!targetDisplayName) {
      return null;
    }

    const spaces = await this.listSpacesCached(accessToken);
    const matches = spaces.filter((space) => {
      if (typeof space.name !== 'string' || !SPACE_RESOURCE_PATTERN.test(space.name)) {
        return false;
      }
      return (
        typeof space.displayName === 'string' &&
        space.displayName.trim().toLowerCase() === targetDisplayName
      );
    });

    if (matches.length !== 1) {
      return null;
    }
    return matches[0]!.name!;
  }

  private async hasOwnerReplyAfterAnchor(params: {
    accessToken: string;
    spaceName: string;
    threadName: string | null;
    anchorMs: number;
    ownerUserId: string | null;
    ownerEmail: string | null;
  }): Promise<boolean> {
    const filterStartMs = Math.max(0, params.anchorMs - this.anchorSkewMs);
    const filterStartIso = new Date(filterStartMs).toISOString();
    let filter = `createTime > "${filterStartIso}"`;
    if (params.threadName) {
      filter += ` AND thread.name = "${params.threadName}"`;
    }

    let pageToken: string | undefined;
    for (let page = 0; page < this.maxMessagesPages; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/${params.spaceName}/messages`);
      url.searchParams.set('pageSize', '100');
      url.searchParams.set('orderBy', 'createTime asc');
      url.searchParams.set('filter', filter);
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const data = await this.fetchJson<{
        messages?: GoogleChatMessageResource[];
        nextPageToken?: string;
      }>(url.toString(), params.accessToken, 'spaces.messages.list');

      const messages = Array.isArray(data.messages) ? data.messages : [];
      for (const msg of messages) {
        if (msg.sender?.type !== 'HUMAN') continue;
        if (!isOwnerPrincipal(msg.sender, params.ownerUserId, params.ownerEmail)) continue;
        if (params.threadName && msg.thread?.name !== params.threadName) continue;

        const createMs = typeof msg.createTime === 'string' ? Date.parse(msg.createTime) : NaN;
        if (Number.isFinite(createMs) && createMs > params.anchorMs) {
          return true;
        }
      }

      if (!data.nextPageToken) break;
      pageToken = data.nextPageToken;
    }

    return false;
  }

  private async hasOwnerReactionOnBatch(params: {
    accessToken: string;
    spaceName: string;
    payload: GoogleChatOrcaWebhookPayload;
    ownerUserId: string | null;
    ownerEmail: string | null;
  }): Promise<boolean> {
    const candidateNames: string[] = [];
    const seen = new Set<string>();

    // 新しいメッセージから最大 maxReactionChecks 件（既定 5 件）を重複なく抽出
    for (let i = params.payload.messages.length - 1; i >= 0; i -= 1) {
      const msg = params.payload.messages[i]!;
      const resolved = resolveMessageName(params.spaceName, msg.eventId);
      if (!resolved || seen.has(resolved)) continue;
      seen.add(resolved);
      candidateNames.push(resolved);
      if (candidateNames.length >= this.maxReactionChecks) break;
    }

    for (const messageName of candidateNames) {
      let pageToken: string | undefined;
      for (let page = 0; page < 2; page += 1) {
        const url = new URL(`${this.apiBaseUrl}/${messageName}/reactions`);
        url.searchParams.set('pageSize', '100');
        if (pageToken) {
          url.searchParams.set('pageToken', pageToken);
        }

        const res = await this.fetchFn(url.toString(), {
          method: 'GET',
          headers: {
            authorization: `Bearer ${params.accessToken}`,
            accept: 'application/json',
          },
          signal: AbortSignal.timeout(this.requestTimeoutMs),
        });

        // 404（GWS Studio 独自 ID 等）は無視してフェイルオープン（エラー扱いにしない）
        if (res.status === 404) {
          break;
        }
        if (!res.ok) {
          throw new GoogleChatApiHttpError(res.status, 'spaces.messages.reactions.list');
        }

        const data = (await res.json()) as {
          reactions?: GoogleChatReactionResource[];
          nextPageToken?: string;
        };
        const reactions = Array.isArray(data.reactions) ? data.reactions : [];
        for (const reaction of reactions) {
          if (reaction.user?.type === 'BOT') continue;
          if (isOwnerPrincipal(reaction.user, params.ownerUserId, params.ownerEmail)) {
            return true;
          }
        }

        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
      }
    }

    return false;
  }
}
