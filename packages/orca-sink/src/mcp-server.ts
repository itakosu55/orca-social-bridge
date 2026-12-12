// `orca bot tools add` で登録できる読み取り専用 MCP サーバー（stdio / JSON-RPC 2.0）
// 外部メッセージの送信・削除・能動 API 呼び出し機能は一切提供せず、
// ローカル SQLite / ブリッジ履歴の読み取り・横断検索・カバレッジ参照ツールのみを公開する。

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  buildDiscordJumpUrl,
  isLoopbackUrl,
  LocalHistoryStore,
  parseSearchQuery,
  resolveMentionsInText,
  safeTruncate,
  SqliteHistoryStore,
  type ActiveConversationSummary,
  type ChannelCoverageReport,
  type CleAssignmentRecord,
  type CleCourseRecord,
  type ConversationScope,
  type ConversationSummary,
  type GetMessagesInRangeOptions,
  type GetMessagesInRangeResult,
  type ListActiveConversationsOptions,
  type ListActiveConversationsResult,
  type ListCleAssignmentsOptions,
  type ListCleCoursesOptions,
  type MessageContextResult,
  type NormalizedMessageEvent,
  type SearchMessageHit,
  type SearchMessagesOptions,
  type SearchMessagesResult,
  type SearchSortOrder,
  type SpaceSummary,
} from '@orca-social-bridge/core';
import { UNTRUSTED_DATA_NOTE } from './webhook-client.js';
import {
  DEFAULT_MCP_SERVER_ICONS,
  type McpServerIcon,
} from './brand-icons.js';

export const DEFAULT_MCP_SERVER_TITLE = 'Orca Social Bridge';
export const DEFAULT_MCP_SERVER_WEBSITE_URL = 'https://github.com/itakosu55/orca-social-bridge';

export interface McpServerInfo {
  name: string;
  version: string;
  title?: string;
  websiteUrl?: string;
  icons?: McpServerIcon[];
}

export interface RecentMessagesResult {
  messages: NormalizedMessageEvent[];
  coverage?: {
    reachedBeginning: boolean;
    intervalsCount: number;
    hasGapBeforeOldestReturned: boolean;
    channelJumpUrl: string | null;
  };
}

export type McpToolProfile = 'readonly_external' | 'standard_reader' | 'reviewer';

export interface McpRequestContext {
  botId?: string;
  role?: McpToolProfile;
  manualOverride?: boolean;
}

export interface ReviewBeginToolArgs {
  botId: string;
  platforms?: Array<'discord' | 'gmail' | 'google_chat' | 'cle'>;
  maxTier1InlineMessages?: number;
  includeTier2Digest?: boolean;
  manualOverride?: boolean;
}

export interface ReviewReadThreadToolArgs {
  botId: string;
  batchId: string;
  conversationKey: string;
  afterRowid?: number;
  limit?: number;
}

export interface ReviewCommitToolArgs {
  botId: string;
  batchId: string;
  defaultTier2Decision?: 'reviewed' | 'skipped' | 'deferred';
  defaultTier2Reason?: string;
  decisions?: Array<{
    conversationKey: string;
    status: 'reviewed' | 'skipped' | 'deferred';
    reason?: string;
  }>;
  note?: string;
  manualOverride?: boolean;
}

export interface McpDataProvider {
  listConversations(opts?: {
    platform?: string;
    scope?: ConversationScope;
    query?: string;
    limit?: number;
  }): Promise<ConversationSummary[]>;
  getRecentMessages(
    conversationKey: string,
    opts?: { limit?: number; beforeMessageId?: string; includeDeleted?: boolean },
  ): Promise<RecentMessagesResult>;
  getMessageContext(
    conversationKey: string,
    messageId: string,
    opts?: {
      before?: number;
      after?: number;
      includeDeleted?: boolean;
      resolveReferences?: boolean;
      guildIdHint?: string | null;
      platformHint?: string;
    },
  ): Promise<MessageContextResult>;
  searchMessages(opts?: SearchMessagesOptions): Promise<SearchMessagesResult>;
  getChannelCoverage(
    conversationKey: string,
    opts?: { after?: string; before?: string },
  ): Promise<ChannelCoverageReport>;
  listSpaces(opts?: { platform?: string; query?: string }): Promise<SpaceSummary[]>;
  listActiveConversations(opts?: ListActiveConversationsOptions): Promise<ListActiveConversationsResult>;
  getMessagesInRange(opts: GetMessagesInRangeOptions): Promise<GetMessagesInRangeResult>;
  listCleCourses(opts?: ListCleCoursesOptions): Promise<CleCourseRecord[]>;
  listCleAssignments(opts?: ListCleAssignmentsOptions): Promise<CleAssignmentRecord[]>;
  syncCleNow?(opts?: {
    courseId?: string;
    force?: boolean;
    suppressWebhook?: boolean;
  }): Promise<Record<string, unknown>>;
  reviewBegin?(args: ReviewBeginToolArgs): Promise<Record<string, unknown>>;
  reviewReadThread?(args: ReviewReadThreadToolArgs): Promise<Record<string, unknown>>;
  reviewCommit?(args: ReviewCommitToolArgs): Promise<Record<string, unknown>>;
  reviewStatus?(opts?: { botId?: string }): Promise<Record<string, unknown>>;
}

export const DEFAULT_BRIDGE_DAEMON_URL = 'http://127.0.0.1:48731';

function readTokenFromEnvFile(envPath: string): string {
  try {
    if (!existsSync(envPath)) return '';
    const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('BRIDGE_TOKEN=')) {
        const val = line
          .slice('BRIDGE_TOKEN='.length)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (val) return val;
      }
    }
  } catch {
    // ignore
  }
  return '';
}

function readTokenFromLocalFile(tokenPath: string): string {
  try {
    if (!existsSync(tokenPath)) return '';
    return readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return '';
  }
}

function readTokenFromSecretsVault(vaultPath: string): string {
  try {
    if (!existsSync(vaultPath)) return '';
    const parsed = JSON.parse(readFileSync(vaultPath, 'utf8')) as {
      secrets?: Record<string, { value?: unknown }>;
    };
    const raw = parsed?.secrets?.['bridge.token']?.value;
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

/**
 * MCP CLI 起動時に、`--db-file` / `--history-file` の解決済みパスおよび CWD から `BRIDGE_TOKEN` を探索する。
 * Bot ホームディレクトリ等の別 CWD から `--db-file /repo/data/bridge.sqlite` 付きで起動された場合も、
 * `/repo/data/bridge-token.local` や `/repo/.env` を自動的に解決する。
 */
export function resolveBridgeTokenFromPaths(opts: {
  explicitToken?: string;
  dbFilePath?: string;
  historyFilePath?: string;
  cwd?: string;
}): string {
  if (opts.explicitToken && opts.explicitToken.trim().length > 0) {
    return opts.explicitToken.trim();
  }

  const baseCwd = opts.cwd ? resolve(opts.cwd) : process.cwd();
  const anchorFile = opts.dbFilePath?.trim() || opts.historyFilePath?.trim();
  if (anchorFile && anchorFile !== ':memory:') {
    const resolvedAnchor = resolve(baseCwd, anchorFile);
    const dataDir = dirname(resolvedAnchor);
    const repoRoot = dirname(dataDir);

    const fromRepoEnv = readTokenFromEnvFile(resolve(repoRoot, '.env'));
    if (fromRepoEnv) return fromRepoEnv;

    const fromDataVault = readTokenFromSecretsVault(resolve(dataDir, 'secrets.json'));
    if (fromDataVault) return fromDataVault;

    const fromDataToken = readTokenFromLocalFile(resolve(dataDir, 'bridge-token.local'));
    if (fromDataToken) return fromDataToken;

    const fromDataEnv = readTokenFromEnvFile(resolve(dataDir, '.env'));
    if (fromDataEnv) return fromDataEnv;

    const fromRepoDataVault = readTokenFromSecretsVault(resolve(repoRoot, 'data', 'secrets.json'));
    if (fromRepoDataVault) return fromRepoDataVault;

    const fromRepoDataToken = readTokenFromLocalFile(resolve(repoRoot, 'data', 'bridge-token.local'));
    if (fromRepoDataToken) return fromRepoDataToken;
  }

  const fromCwdEnv = readTokenFromEnvFile(resolve(baseCwd, '.env'));
  if (fromCwdEnv) return fromCwdEnv;

  const fromCwdVault = readTokenFromSecretsVault(resolve(baseCwd, 'data', 'secrets.json'));
  if (fromCwdVault) return fromCwdVault;

  const fromCwdToken = readTokenFromLocalFile(resolve(baseCwd, 'data', 'bridge-token.local'));
  if (fromCwdToken) return fromCwdToken;

  return '';
}

export interface CleSyncRpcClientOptions {
  bridgeDaemonUrl?: string;
  bridgeToken?: string;
  fetch?: typeof fetch;
}

export async function callBridgeCleSync(
  opts: CleSyncRpcClientOptions,
  params: { courseId?: string; force?: boolean; suppressWebhook?: boolean } = {},
): Promise<Record<string, unknown>> {
  const rawUrl = (opts.bridgeDaemonUrl ?? DEFAULT_BRIDGE_DAEMON_URL).trim() || DEFAULT_BRIDGE_DAEMON_URL;
  if (!isLoopbackUrl(rawUrl)) {
    throw new Error('ORCA_BRIDGE_DAEMON_URL は 127.0.0.1 / localhost のみ指定できます');
  }
  const baseUrl = rawUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (opts.bridgeToken && opts.bridgeToken.trim().length > 0) {
    headers.Authorization = `Bearer ${opts.bridgeToken.trim()}`;
  }

  const res = await doFetch(`${baseUrl}/v1/cle/sync`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ...(params.courseId ? { courseId: params.courseId } : {}),
      ...(params.force !== undefined ? { force: params.force } : {}),
      ...(params.suppressWebhook !== undefined ? { suppressWebhook: params.suppressWebhook } : {}),
    }),
    signal: AbortSignal.timeout(60_000),
  });

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { rawText: text };
    }
  }

  if (res.status === 429) {
    return {
      ok: false,
      executed: false,
      rateLimited: true,
      retryAfterSec:
        typeof parsed.retryAfterSec === 'number'
          ? parsed.retryAfterSec
          : Number(res.headers.get('retry-after') ?? 0) || 60,
      ...parsed,
    };
  }

  if (!res.ok) {
    const errMsg = typeof parsed.error === 'string' ? parsed.error : `HTTP ${res.status}`;
    throw new Error(`CLE 同期 API 呼び出し失敗: ${errMsg}`);
  }
  return parsed;
}

/**
 * Phase 2 推奨: SQLite (WAL + PRAGMA query_only = ON) を直接読み取るプロバイダ。
 * bridge-daemon 停止中でも過去履歴を検索でき、BRIDGE_TOKEN の受け渡しも不要。
 */
export function createSqliteDataProvider(
  store: SqliteHistoryStore,
  cleSyncClient?: CleSyncRpcClientOptions,
): McpDataProvider {
  return {
    async listConversations(opts) {
      return store.listConversations(opts);
    },
    async getRecentMessages(conversationKey, opts) {
      return store.getRecentMessagesWithCoverage(conversationKey, opts);
    },
    async getMessageContext(conversationKey, messageId, opts) {
      return store.getMessageContext(conversationKey, messageId, opts);
    },
    async searchMessages(opts) {
      return store.searchMessages(opts);
    },
    async getChannelCoverage(conversationKey, opts) {
      return store.getChannelCoverage(conversationKey, opts);
    },
    async listSpaces(opts) {
      return store.listSpaces(opts);
    },
    async listActiveConversations(opts) {
      return store.listActiveConversations(opts);
    },
    async getMessagesInRange(opts) {
      return store.getMessagesInRange(opts);
    },
    async listCleCourses(opts) {
      return store.listCleCourses(opts);
    },
    async listCleAssignments(opts) {
      return store.listCleAssignments(opts);
    },
    async syncCleNow(opts) {
      return callBridgeCleSync(cleSyncClient ?? {}, opts);
    },
  };
}

/**
 * Phase 1 後方互換: レガシー JSON 履歴ストア（LocalHistoryStore）をデータ源にするプロバイダ。
 */
export function createStoreDataProvider(store: LocalHistoryStore): McpDataProvider {
  return {
    async listConversations(opts) {
      store.reloadFromDisk();
      const all = store.listConversations({
        platform: opts?.platform,
        scope: opts?.scope,
        limit: opts?.limit,
      });
      if (opts?.query && opts.query.trim()) {
        const q = opts.query.trim().toLowerCase();
        return all.filter(
          (c) =>
            (c.guild?.name ?? '').toLowerCase().includes(q) ||
            (c.channel.name ?? '').toLowerCase().includes(q) ||
            c.channel.id.toLowerCase().includes(q),
        );
      }
      return all;
    },
    async getRecentMessages(conversationKey, opts) {
      store.reloadFromDisk();
      const messages = store.getRecentMessages(conversationKey, opts?.limit ?? 20);
      return { messages };
    },
    async getMessageContext(conversationKey, messageId, opts) {
      store.reloadFromDisk();
      const ctx = store.getMessageContext(conversationKey, messageId, {
        before: opts?.before,
        after: opts?.after,
      });
      const channelId = conversationKey.split(':').slice(2).join(':') || conversationKey;
      const guildId = ctx.target?.guild?.id ?? opts?.guildIdHint ?? null;
      const scope = ctx.target?.scope ?? (guildId ? 'guild' : 'unknown');
      const targetJumpUrl =
        ctx.target?.message.jumpUrl ??
        buildDiscordJumpUrl({ guildId, scope, channelId, messageId });
      return {
        conversationKey,
        messageId,
        guild: ctx.target?.guild ?? null,
        channel: ctx.target
          ? {
              id: ctx.target.channel.id,
              name: ctx.target.channel.name,
              parentId: ctx.target.channel.parentId ?? null,
            }
          : { id: channelId, name: null, parentId: null },
        target: ctx.target,
        targetJumpUrl,
        before: ctx.before,
        after: ctx.after,
      };
    },
    async searchMessages(opts = {}) {
      store.reloadFromDisk();
      const parsed = parseSearchQuery(opts.query);
      const convs = store.listConversations({
        platform: opts.platform,
        scope: opts.scope,
        limit: 200,
      });
      const hits: SearchMessageHit[] = [];

      for (const conv of convs) {
        if (opts.conversationKey && conv.conversationKey !== opts.conversationKey) continue;
        if (opts.guildId && conv.guild?.id !== opts.guildId) continue;
        if (opts.guildName && !(conv.guild?.name ?? '').toLowerCase().includes(opts.guildName.toLowerCase())) continue;
        if (opts.channelId && conv.channel.id !== opts.channelId) continue;
        if (opts.channelName && !(conv.channel.name ?? '').toLowerCase().includes(opts.channelName.toLowerCase())) continue;

        const msgs = store.getRecentMessages(conv.conversationKey, 200);
        for (const ev of msgs) {
          const ts = ev.message.timestamp ?? ev.message.capturedAt;
          if (opts.authorId && ev.message.authorId !== opts.authorId) continue;
          if (opts.authorName && !ev.message.authorName.toLowerCase().includes(opts.authorName.toLowerCase())) continue;
          if (opts.after && ts < opts.after) continue;
          if (opts.before && ts > opts.before) continue;
          if (opts.hasAttachments === true && ev.message.attachments.length === 0) continue;
          if (opts.hasAttachments === false && ev.message.attachments.length > 0) continue;
          if (opts.hasForwards === true && ev.message.forwards.length === 0) continue;
          if (opts.hasForwards === false && ev.message.forwards.length > 0) continue;
          if (opts.isSelf === true && !ev.message.isSelf) continue;
          if (opts.isSelf === false && ev.message.isSelf) continue;
          if (opts.mentionsSelf === true && !ev.message.mentionsSelf) continue;
          if (opts.mentionsSelf === false && ev.message.mentionsSelf) continue;
          if (opts.authorIsBot === true && !ev.message.authorIsBot) continue;
          if (opts.authorIsBot === false && ev.message.authorIsBot) continue;
          if (opts.isArchived === true) continue;
          if (opts.crawlPolicy && opts.crawlPolicy !== 'default') continue;
          if (opts.hasUrl !== undefined) {
            const urlHay = `${ev.message.content} ${ev.message.forwards.map((f) => f.content).join(' ')}`;
            const hasUrlVal = /https?:\/\//i.test(urlHay);
            if (opts.hasUrl !== hasUrlVal) continue;
          }

          const hay = [
            ev.message.content,
            ...ev.message.forwards.map((f) => f.content),
            ...ev.message.attachments.map((a) => a.filename),
            ev.message.authorName,
            ev.message.replyTo?.authorName ?? '',
            ev.message.replyTo?.contentPreview ?? '',
          ]
            .join(' ')
            .toLowerCase();

          const posOk =
            parsed.orClauses.length === 0 ||
            parsed.orClauses.some((cl) => cl.terms.every((t) => hay.includes(t.text.toLowerCase())));
          const exOk = parsed.excludeTerms.every((t) => !hay.includes(t.toLowerCase()));
          if (posOk && exOk) {
            hits.push({
              conversationKey: ev.conversationKey,
              platform: ev.platform,
              scope: ev.scope,
              guild: ev.guild,
              channel: {
                id: ev.channel.id,
                name: ev.channel.name,
                parentId: ev.channel.parentId ?? null,
              },
              message: { ...ev.message, snippet: ev.message.content.slice(0, 120) },
              score: null,
            });
          }
        }
      }

      hits.sort((a, b) => {
        const ta = a.message.timestamp ?? a.message.capturedAt;
        const tb = b.message.timestamp ?? b.message.capturedAt;
        return opts.sort === 'oldest' ? ta.localeCompare(tb) : tb.localeCompare(ta);
      });

      const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
      const offset = Math.max(0, opts.offset ?? 0);
      const sliced = hits.slice(offset, offset + limit);
      const stats = store.getStats();
      const totalCount = opts.includeTotalCount ? hits.length : null;

      return {
        queryMeta: {
          effectiveQuery: parsed.effectiveQuery,
          mode: parsed.terms.length > 0 || parsed.excludeTerms.length > 0 ? 'like_fallback' : 'filter_only',
          ftsTerms: [],
          bigramTerms: [],
          likeTerms: parsed.terms,
          excludeTerms: parsed.excludeTerms,
          totalCount,
          totalMatched: totalCount,
          returnedCount: sliced.length,
          hasMore: offset + sliced.length < hits.length,
        },
        results: sliced,
        coverageNotice: {
          indexedConversationsCount: stats.conversationCount,
          indexedMessagesCount: stats.totalMessages,
          channelCoverage: null,
          disclaimer:
            'レガシー JSON 履歴ストアを検索しました。Phase 2 SQLite ストアへ移行すると FTS5 高速検索とカバレッジ管理が利用できます。',
        },
      };
    },
    async getChannelCoverage(conversationKey) {
      store.reloadFromDisk();
      const msgs = store.getRecentMessages(conversationKey, 100);
      const first = msgs[0];
      const last = msgs[msgs.length - 1];
      return {
        conversationKey,
        platform: first?.platform ?? 'discord',
        scope: first?.scope ?? 'unknown',
        guild: first?.guild ?? null,
        channel: first
          ? { id: first.channel.id, name: first.channel.name, parentId: first.channel.parentId ?? null }
          : null,
        reachedBeginning: false,
        messageCount: msgs.length,
        earliestMessageAt: first ? (first.message.timestamp ?? first.message.capturedAt) : null,
        latestMessageAt: last ? (last.message.timestamp ?? last.message.capturedAt) : null,
        coverageIntervals: [],
        onlineSessions: [],
        possibleGaps: [{ from: null, to: new Date().toISOString(), reason: 'no_coverage' }],
        channelJumpUrl: null,
      };
    },
    async listSpaces(opts) {
      store.reloadFromDisk();
      const convs = store.listConversations({ platform: opts?.platform, limit: 200 });
      const spaceMap = new Map<string, SpaceSummary>();
      const q = opts?.query?.trim().toLowerCase() ?? '';
      for (const c of convs) {
        if (!c.guild?.id) continue;
        if (q && !(c.guild.name ?? '').toLowerCase().includes(q) && !c.guild.id.toLowerCase().includes(q)) {
          continue;
        }
        const key = `${c.platform}:${c.guild.id}`;
        const existing = spaceMap.get(key);
        if (!existing) {
          spaceMap.set(key, {
            platform: c.platform,
            spaceId: c.guild.id,
            name: c.guild.name,
            channelCount: 1,
            messageCount: c.messageCount,
            lastMessageAt: c.lastMessageAt,
            mentionOptedIn: false,
          });
        } else {
          existing.channelCount += 1;
          existing.messageCount += c.messageCount;
          if (!existing.name && c.guild.name) existing.name = c.guild.name;
          if (c.lastMessageAt && (!existing.lastMessageAt || c.lastMessageAt > existing.lastMessageAt)) {
            existing.lastMessageAt = c.lastMessageAt;
          }
        }
      }
      return [...spaceMap.values()];
    },
    async listActiveConversations(opts = {}) {
      store.reloadFromDisk();
      const afterIso =
        opts.after && opts.after.trim().length > 0
          ? new Date(Date.parse(opts.after.trim())).toISOString()
          : new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      if (Number.isNaN(Date.parse(afterIso))) {
        throw new Error(`after は有効な ISO-8601 日時で指定してください: ${opts.after}`);
      }
      const beforeMs = opts.before?.trim() ? Date.parse(opts.before.trim()) : null;
      if (beforeMs !== null && Number.isNaN(beforeMs)) {
        throw new Error(`before は有効な ISO-8601 日時で指定してください: ${opts.before}`);
      }
      const afterMs = Date.parse(afterIso);
      const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));

      const convs = store.listConversations({
        platform: opts.platform,
        scope: opts.scope,
        limit: 200,
      });
      const active: ActiveConversationSummary[] = [];
      for (const conv of convs) {
        if (opts.guildId && conv.guild?.id !== opts.guildId) continue;
        if (opts.guildName && !(conv.guild?.name ?? '').toLowerCase().includes(opts.guildName.toLowerCase())) continue;

        const msgs = store.getRecentMessages(conv.conversationKey, 200).filter((ev) => {
          if (ev.message.isDeleted) return false;
          const ms = Date.parse(ev.message.timestamp ?? ev.message.capturedAt);
          if (Number.isNaN(ms) || ms < afterMs) return false;
          if (beforeMs !== null && ms > beforeMs) return false;
          return true;
        });
        if (msgs.length === 0) continue;

        const participants: string[] = [];
        for (const m of msgs) {
          if (m.message.authorName && !participants.includes(m.message.authorName) && participants.length < 20) {
            participants.push(m.message.authorName);
          }
        }
        const selfCount = msgs.filter((m) => m.message.isSelf).length;
        active.push({
          conversationKey: conv.conversationKey,
          platform: conv.platform,
          scope: conv.scope,
          guild: conv.guild,
          channel: conv.channel,
          messageCountInRange: msgs.length,
          selfMessageCountInRange: selfCount,
          otherMessageCountInRange: msgs.length - selfCount,
          firstMessageAt: msgs[0]!.message.timestamp ?? msgs[0]!.message.capturedAt,
          lastMessageAt: msgs[msgs.length - 1]!.message.timestamp ?? msgs[msgs.length - 1]!.message.capturedAt,
          hasAttachmentsInRange: msgs.some((m) => m.message.attachments.length > 0),
          participants,
          channelJumpUrl:
            conv.platform === 'discord'
              ? buildDiscordJumpUrl({
                  guildId: conv.guild?.id ?? null,
                  scope: conv.scope,
                  channelId: conv.channel.id,
                  messageId: null,
                })
              : null,
        });
      }
      active.sort((a, b) => Date.parse(b.lastMessageAt) - Date.parse(a.lastMessageAt));
      const sliced = active.slice(0, limit);
      return {
        after: afterIso,
        before: beforeMs !== null ? new Date(beforeMs).toISOString() : null,
        count: sliced.length,
        conversations: sliced,
      };
    },
    async getMessagesInRange(opts) {
      store.reloadFromDisk();
      const afterMs = Date.parse(opts.after);
      if (Number.isNaN(afterMs)) {
        throw new Error(`after は有効な ISO-8601 日時で指定してください: ${opts.after}`);
      }
      const beforeMs = opts.before?.trim() ? Date.parse(opts.before.trim()) : null;
      if (beforeMs !== null && Number.isNaN(beforeMs)) {
        throw new Error(`before は有効な ISO-8601 日時で指定してください: ${opts.before}`);
      }
      const limit = Math.max(1, Math.min(opts.limit ?? 100, 300));
      const includeDeleted = opts.includeDeleted ?? false;

      let msgs = store.getRecentMessages(opts.conversationKey, 500).filter((ev) => {
        if (!includeDeleted && ev.message.isDeleted) return false;
        const ms = Date.parse(ev.message.timestamp ?? ev.message.capturedAt);
        if (Number.isNaN(ms) || ms < afterMs) return false;
        if (beforeMs !== null && ms > beforeMs) return false;
        return true;
      });
      if (opts.afterMessageId) {
        const idx = msgs.findIndex((m) => m.message.id === opts.afterMessageId);
        if (idx >= 0) msgs = msgs.slice(idx + 1);
      }
      const hasMore = msgs.length > limit;
      const sliced = msgs.slice(0, limit).map((ev) => {
        const resolved = resolveMentionsInText({
          content: ev.message.content,
          mentionedUserIds: ev.message.mentionedUserIds,
          mentionedRoleIds: ev.message.mentionedRoleIds,
          inlineUsers: ev.message.mentionedUsers,
        });
        return {
          ...ev,
          message: {
            ...ev.message,
            resolvedContent: resolved.resolvedContent,
            ...(resolved.resolvedMentions ? { resolvedMentions: resolved.resolvedMentions } : {}),
          },
        };
      });
      const coverage = await this.getChannelCoverage(opts.conversationKey, {
        after: new Date(afterMs).toISOString(),
        before: beforeMs !== null ? new Date(beforeMs).toISOString() : undefined,
      });
      return {
        conversationKey: opts.conversationKey,
        after: new Date(afterMs).toISOString(),
        before: beforeMs !== null ? new Date(beforeMs).toISOString() : null,
        messages: sliced,
        hasMore,
        nextAfterMessageId: hasMore && sliced.length > 0 ? sliced[sliced.length - 1]!.message.id : null,
        coverage,
      };
    },
    async listCleCourses() {
      return [];
    },
    async listCleAssignments() {
      return [];
    },
  };
}

/**
 * 稼働中のローカル `bridge-daemon` HTTP API（127.0.0.1 限定）をデータ源にするプロバイダ。
 */
export function createHttpBridgeDataProvider(opts: {
  bridgeUrl: string;
  token: string;
  fetch?: typeof fetch;
}): McpDataProvider {
  if (!isLoopbackUrl(opts.bridgeUrl)) {
    throw new Error('MCP ブリッジ参照先は 127.0.0.1 / localhost のみ指定できます');
  }
  const baseUrl = opts.bridgeUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
  };

  async function getJson<T>(pathWithQuery: string): Promise<T> {
    const res = await doFetch(`${baseUrl}${pathWithQuery}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`ローカルブリッジ API 呼び出し失敗 (HTTP ${res.status})`);
    }
    return (await res.json()) as T;
  }

  return {
    async listConversations(params) {
      const qs = new URLSearchParams();
      if (params?.platform) qs.set('platform', params.platform);
      if (params?.scope) qs.set('scope', params.scope);
      if (params?.query) qs.set('q', params.query);
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      const query = qs.toString();
      const data = await getJson<{ conversations: ConversationSummary[] }>(
        `/v1/conversations${query ? `?${query}` : ''}`,
      );
      return data.conversations ?? [];
    },
    async getRecentMessages(conversationKey, params) {
      const qs = new URLSearchParams({
        conversationKey,
        limit: String(params?.limit ?? 20),
      });
      if (params?.beforeMessageId) qs.set('beforeMessageId', params.beforeMessageId);
      if (params?.includeDeleted !== undefined) qs.set('includeDeleted', params.includeDeleted ? '1' : '0');
      const data = await getJson<{
        messages: NormalizedMessageEvent[];
        coverage?: RecentMessagesResult['coverage'];
      }>(`/v1/messages?${qs.toString()}`);
      return {
        messages: data.messages ?? [],
        ...(data.coverage ? { coverage: data.coverage } : {}),
      };
    },
    async getMessageContext(conversationKey, messageId, params) {
      const qs = new URLSearchParams({
        conversationKey,
        messageId,
        before: String(params?.before ?? 10),
        after: String(params?.after ?? 10),
      });
      if (params?.includeDeleted !== undefined) qs.set('includeDeleted', params.includeDeleted ? '1' : '0');
      if (params?.resolveReferences !== undefined) {
        qs.set('resolveReferences', params.resolveReferences ? '1' : '0');
      }
      if (params?.guildIdHint) qs.set('guildId', params.guildIdHint);
      if (params?.platformHint) qs.set('platform', params.platformHint);
      return getJson<MessageContextResult>(`/v1/messages?${qs.toString()}`);
    },
    async searchMessages(params = {}) {
      const qs = new URLSearchParams();
      if (params.query) qs.set('q', params.query);
      if (params.platform) qs.set('platform', params.platform);
      if (params.scope) qs.set('scope', params.scope);
      if (params.guildId) qs.set('guildId', params.guildId);
      if (params.guildName) qs.set('guildName', params.guildName);
      if (params.channelId) qs.set('channelId', params.channelId);
      if (params.channelName) qs.set('channelName', params.channelName);
      if (params.conversationKey) qs.set('conversationKey', params.conversationKey);
      if (params.authorId) qs.set('authorId', params.authorId);
      if (params.authorName) qs.set('authorName', params.authorName);
      if (params.after) qs.set('after', params.after);
      if (params.before) qs.set('before', params.before);
      if (params.hasAttachments !== undefined) qs.set('hasAttachments', params.hasAttachments ? '1' : '0');
      if (params.hasForwards !== undefined) qs.set('hasForwards', params.hasForwards ? '1' : '0');
      if (params.hasUrl !== undefined) qs.set('hasUrl', params.hasUrl ? '1' : '0');
      if (params.isArchived !== undefined) qs.set('isArchived', params.isArchived ? '1' : '0');
      if (params.crawlPolicy) qs.set('crawlPolicy', params.crawlPolicy);
      if (params.isSelf !== undefined) qs.set('isSelf', params.isSelf ? '1' : '0');
      if (params.mentionsSelf !== undefined) qs.set('mentionsSelf', params.mentionsSelf ? '1' : '0');
      if (params.authorIsBot !== undefined) qs.set('authorIsBot', params.authorIsBot ? '1' : '0');
      if (params.includeDeleted !== undefined) qs.set('includeDeleted', params.includeDeleted ? '1' : '0');
      if (params.includeTotalCount !== undefined) qs.set('includeTotalCount', params.includeTotalCount ? '1' : '0');
      if (params.sort) qs.set('sort', params.sort);
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      if (params.offset !== undefined) qs.set('offset', String(params.offset));
      const qStr = qs.toString();
      return getJson<SearchMessagesResult>(`/v1/search${qStr ? `?${qStr}` : ''}`);
    },
    async getChannelCoverage(conversationKey, params) {
      const qs = new URLSearchParams({ conversationKey });
      if (params?.after) qs.set('after', params.after);
      if (params?.before) qs.set('before', params.before);
      return getJson<ChannelCoverageReport>(`/v1/coverage?${qs.toString()}`);
    },
    async listSpaces(params) {
      const qs = new URLSearchParams();
      if (params?.platform) qs.set('platform', params.platform);
      if (params?.query) qs.set('q', params.query);
      const qStr = qs.toString();
      const data = await getJson<{ spaces: SpaceSummary[] }>(`/v1/spaces${qStr ? `?${qStr}` : ''}`);
      return data.spaces ?? [];
    },
    async listActiveConversations(params = {}) {
      const qs = new URLSearchParams();
      if (params.after) qs.set('after', params.after);
      if (params.before) qs.set('before', params.before);
      if (params.platform) qs.set('platform', params.platform);
      if (params.scope) qs.set('scope', params.scope);
      if (params.guildId) qs.set('guildId', params.guildId);
      if (params.guildName) qs.set('guildName', params.guildName);
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      const qStr = qs.toString();
      return getJson<ListActiveConversationsResult>(`/v1/conversations/active${qStr ? `?${qStr}` : ''}`);
    },
    async getMessagesInRange(params) {
      const qs = new URLSearchParams({
        conversationKey: params.conversationKey,
        after: params.after,
      });
      if (params.before) qs.set('before', params.before);
      if (params.afterMessageId) qs.set('afterMessageId', params.afterMessageId);
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      if (params.includeDeleted !== undefined) qs.set('includeDeleted', params.includeDeleted ? '1' : '0');
      return getJson<GetMessagesInRangeResult>(`/v1/messages/range?${qs.toString()}`);
    },
    async listCleCourses(params = {}) {
      const qs = new URLSearchParams();
      if (params.currentTermOnly !== undefined) {
        qs.set('currentTermOnly', params.currentTermOnly ? '1' : '0');
      }
      if (params.includeUnavailable !== undefined) {
        qs.set('includeUnavailable', params.includeUnavailable ? '1' : '0');
      }
      if (params.termId) qs.set('termId', params.termId);
      if (params.query) qs.set('q', params.query);
      const qStr = qs.toString();
      const data = await getJson<{ courses: CleCourseRecord[] }>(
        `/v1/cle/courses${qStr ? `?${qStr}` : ''}`,
      );
      return data.courses ?? [];
    },
    async listCleAssignments(params = {}) {
      const qs = new URLSearchParams();
      if (params.status) qs.set('status', params.status);
      if (params.courseId) qs.set('courseId', params.courseId);
      if (params.dueBefore) qs.set('dueBefore', params.dueBefore);
      if (params.includePast !== undefined) {
        qs.set('includePast', params.includePast ? '1' : '0');
      }
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      const qStr = qs.toString();
      const data = await getJson<{ assignments: CleAssignmentRecord[] }>(
        `/v1/cle/assignments${qStr ? `?${qStr}` : ''}`,
      );
      return data.assignments ?? [];
    },
    async syncCleNow(params = {}) {
      return callBridgeCleSync(
        {
          bridgeDaemonUrl: baseUrl,
          bridgeToken: opts.token,
          fetch: doFetch,
        },
        params,
      );
    },
  };
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: 'list_conversations',
    description:
      'ローカルブリッジに保存されている SNS 会話（DM・サーバーチャンネル・スレッド等）の一覧を新しい順に取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          description: 'SNS プラットフォームで絞り込み（例: discord, cle）',
        },
        scope: {
          type: 'string',
          enum: ['dm', 'guild', 'group', 'unknown'],
          description: '会話スコープで絞り込み',
        },
        query: {
          type: 'string',
          description: 'サーバー名・チャンネル名・チャンネル ID の部分一致フィルタ',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: '最大取得件数（既定 30）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_recent_messages',
    description:
      '指定した conversationKey の直近メッセージ履歴を時系列順（古→新）とカバレッジ概要付きで取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      required: ['conversationKey'],
      properties: {
        conversationKey: {
          type: 'string',
          description: '会話キー（例: discord:channel:1234567890）',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '最大取得件数（既定 20）',
        },
        beforeMessageId: {
          type: 'string',
          description: 'このメッセージ ID より古い履歴を取得するページング用カーソル',
        },
        includeDeleted: {
          type: 'boolean',
          description: '論理削除済みメッセージを含めるか（既定 true）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_message_context',
    description:
      '指定したメッセージ（検索結果・リプライ元・転送元等）の前後文脈・参照解決・カバレッジ欠損判定を取得します。前後がローカル未取得の場合は Discord ジャンプ URL（suggestedJumpUrl）を返します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      required: ['messageId'],
      properties: {
        conversationKey: {
          type: 'string',
          description: '会話キー（例: discord:channel:1234567890）。省略時は channelId から自動組立',
        },
        channelId: {
          type: 'string',
          description: 'チャンネル ID（conversationKey 省略時のショートカット。replyTo / forwards 参照に便利）',
        },
        guildId: {
          type: 'string',
          description: '未取得メッセージでもジャンプ URL を組み立てるための任意サーバー ID ヒント',
        },
        platform: {
          type: 'string',
          description: 'プラットフォーム名（既定 discord）',
        },
        messageId: {
          type: 'string',
          description: '対象メッセージ ID',
        },
        before: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: '直前の件数（既定 10）',
        },
        after: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: '直後の件数（既定 10）',
        },
        includeDeleted: {
          type: 'boolean',
          description: '削除済みメッセージを含めるか（既定 true）',
        },
        resolveReferences: {
          type: 'boolean',
          description: '対象メッセージのリプライ元・転送元をローカル DB で追加解決するか（既定 true）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'search_messages',
    description:
      'ローカル SQLite + FTS5 に受動保存された全サーバー・全 DM のメッセージを横断検索します（3文字以上は FTS5 trigram、2文字英数・CJK は bigram FTS5、1文字・記号混在は LIKE 自動フォールバック、OR / -除外 / hybrid ランキング対応、読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: 200,
          description: '検索キーワード（スペース区切り AND・"フレーズ"・OR・-除外語/-"除外フレーズ"対応。フィルタのみ指定時は省略可）',
        },
        platform: {
          type: 'string',
          description: 'SNS プラットフォーム（例: discord, cle）',
        },
        scope: {
          type: 'string',
          enum: ['dm', 'guild', 'group', 'unknown'],
        },
        guildId: {
          type: 'string',
          description: 'サーバー / スペース ID',
        },
        guildName: {
          type: 'string',
          description: 'サーバー / スペース名の部分一致フィルタ',
        },
        channelId: {
          type: 'string',
        },
        channelName: {
          type: 'string',
          description: 'チャンネル名の部分一致フィルタ',
        },
        conversationKey: {
          type: 'string',
        },
        authorId: {
          type: 'string',
        },
        authorName: {
          type: 'string',
          description: '送信者表示名の部分一致フィルタ',
        },
        after: {
          type: 'string',
          description: 'この ISO-8601 日時以降',
        },
        before: {
          type: 'string',
          description: 'この ISO-8601 日時以前',
        },
        hasAttachments: {
          type: 'boolean',
        },
        hasForwards: {
          type: 'boolean',
        },
        hasUrl: {
          type: 'boolean',
          description: 'http:// または https:// URL を含むメッセージで絞り込み',
        },
        isArchived: {
          type: 'boolean',
          description: 'アーカイブ済みチャンネルで絞り込み',
        },
        crawlPolicy: {
          type: 'string',
          enum: ['default', 'priority', 'excluded'],
          description: 'クロール優先度ポリシー（有効値）で絞り込み',
        },
        isSelf: {
          type: 'boolean',
          description: 'オーナー自身のメッセージで絞り込み',
        },
        mentionsSelf: {
          type: 'boolean',
          description: 'オーナー宛てメンションを含むメッセージで絞り込み',
        },
        authorIsBot: {
          type: 'boolean',
          description: 'Bot 送信者のメッセージで絞り込み',
        },
        includeDeleted: {
          type: 'boolean',
          description: '論理削除済みメッセージを含めるか（既定 false）',
        },
        includeTotalCount: {
          type: 'boolean',
          description: '総一致件数 totalCount を COUNT(*) で厳密集計するか（既定 false: totalCount=null、hasMore のみ返却）',
        },
        sort: {
          type: 'string',
          enum: ['newest', 'oldest', 'relevance', 'hybrid'],
          description: '並び順（既定 newest、関連度順は relevance、BM25+新しさ複合は hybrid）',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '最大取得件数（既定 20）',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: 500,
          description: 'ページングオフセット（既定 0）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_channel_coverage',
    description:
      '指定チャンネルの連続取得済みカバレッジ区間・WebSocket オンライン観測区間・欠損候補期間（possibleGaps）を確認します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationKey: {
          type: 'string',
          description: '会話キー（例: discord:channel:1234567890）',
        },
        channelId: {
          type: 'string',
          description: 'チャンネル ID（conversationKey 省略時のショートカット）',
        },
        platform: {
          type: 'string',
          description: 'プラットフォーム名（既定 discord）',
        },
        after: {
          type: 'string',
          description: 'オンラインセッション照会の下限日時 (ISO-8601)',
        },
        before: {
          type: 'string',
          description: 'オンラインセッション照会の上限日時 (ISO-8601)',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_spaces',
    description:
      'ローカル DB に観測・記録されている Discord サーバー（スペース）の一覧・ID・チャンネル数・メッセージ数を取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          description: 'SNS プラットフォームで絞り込み（例: discord, cle）',
        },
        query: {
          type: 'string',
          description: 'サーバー名またはサーバー ID の部分一致フィルタ',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_active_conversations',
    description:
      '日次バッチ振り返り向け: 指定期間内に 1 件以上の未削除メッセージ（自己発言含む）が存在するアクティブ会話一覧を集計付きで取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        after: {
          type: 'string',
          description: '対象期間の開始日時 (ISO-8601、省略時は現在から 24 時間前)',
        },
        before: {
          type: 'string',
          description: '対象期間の終了日時 (ISO-8601、任意)',
        },
        platform: {
          type: 'string',
          description: 'SNS プラットフォームで絞り込み（例: discord, cle）',
        },
        scope: {
          type: 'string',
          enum: ['dm', 'guild', 'group', 'unknown'],
          description: '会話スコープで絞り込み',
        },
        guildId: {
          type: 'string',
          description: 'サーバー / スペース ID',
        },
        guildName: {
          type: 'string',
          description: 'サーバー / スペース名の部分一致フィルタ',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: '最大取得件数（既定 50）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_messages_in_range',
    description:
      '日次バッチ振り返り向け: 指定会話の指定期間内メッセージを時系列順（古→新）かつページネーション・メンション解決・添付ローカルパス・カバレッジ付きで取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      required: ['conversationKey', 'after'],
      properties: {
        conversationKey: {
          type: 'string',
          description: '会話キー（例: discord:channel:1234567890）',
        },
        after: {
          type: 'string',
          description: '対象期間の開始日時 (ISO-8601、必須)',
        },
        before: {
          type: 'string',
          description: '対象期間の終了日時 (ISO-8601、任意)',
        },
        afterMessageId: {
          type: 'string',
          description: 'ページネーション用カーソル（このメッセージ ID より後のメッセージを取得）',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 300,
          description: '最大取得件数（既定 100）',
        },
        includeDeleted: {
          type: 'boolean',
          description: '論理削除済みメッセージを含めるか（既定 false）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_cle_courses',
    description:
      '大阪大学 CLE に登録・同期されている Ultra コースの一覧を取得します（今学期フィルタ可、読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        currentTermOnly: {
          type: 'boolean',
          description: '今学期（最新アクティブ学期）のコースのみに絞り込むか（既定 false）',
        },
        termId: {
          type: 'string',
          description: '特定の学期 ID で絞り込み（例: _422_1）',
        },
        includeUnavailable: {
          type: 'boolean',
          description: '利用不可・クローズ済みコースを含めるか（既定 false）',
        },
        query: {
          type: 'string',
          description: 'コース名・コースコード・コース ID の部分一致フィルタ',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_cle_assignments',
    description:
      '大阪大学 CLE の課題一覧を提出ステータス・コース・締切日時等で絞り込んで取得します（説明・CLE URL・ローカル添付パス付き、読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['unsubmitted', 'submitted', 'graded', 'all'],
          description: '提出ステータスで絞り込み（既定 all）',
        },
        courseId: {
          type: 'string',
          description: 'コース ID（例: _238215_1）またはコースコード（例: 2026-08-082257-B）',
        },
        dueBefore: {
          type: 'string',
          description: 'この ISO-8601 日時以前に締切の課題に絞り込み',
        },
        includePast: {
          type: 'boolean',
          description: '現在日時より前に締切を過ぎた課題を含めるか（既定 true）',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: '最大取得件数（既定 200）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sync_cle_now',
    description:
      'ローカル稼働中の bridge-daemon (POST /v1/cle/sync) を呼び出して大阪大学 CLE の最新データを同期します。レート制限中は残り秒数 (retryAfterSec) を返却します。',
    inputSchema: {
      type: 'object',
      properties: {
        courseId: {
          type: 'string',
          description: '特定コースのみ同期する場合のコース ID またはコースコード（省略時は全アクティブコース）',
        },
        force: {
          type: 'boolean',
          description: 'クールダウン制限を無視して強制同期するか（既定 false）',
        },
        suppressWebhook: {
          type: 'boolean',
          description: '変更検知時の Webhook キュー投入を抑止するか（既定 false）',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

export const MCP_READONLY_EXTERNAL_TOOLS = MCP_TOOLS.filter((tool) => tool.name !== 'sync_cle_now');

export const READ_ONLY_MCP_TOOLS = MCP_READONLY_EXTERNAL_TOOLS;

export const READ_ONLY_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(
  READ_ONLY_MCP_TOOLS.map((tool) => tool.name),
);

export const DEFAULT_REMOTE_MCP_MAX_RESPONSE_BYTES = 262_144;

export const DEFAULT_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export const MCP_REVIEW_TOOLS = [
  {
    name: 'review_begin',
    description:
      '【深夜振り返り専用 (--role reviewer / /mcp/review)】Bot の SQLite 既読カーソルから未振り返りの新規・遅延メッセージを決定論的 3 段階（Tier 1 必読全文・Tier 2 高密度 YAML ダイジェスト・Tier 3 自動スキップ）でバッチ開始します。',
    inputSchema: {
      type: 'object',
      properties: {
        platforms: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['discord', 'gmail', 'google_chat', 'cle'],
          },
          description: '対象プラットフォームの絞り込み（省略時は Bot スコープ内の全プラットフォーム）',
        },
        maxTier1InlineMessages: {
          type: 'number',
          description: 'Tier 1 会話あたり初回レスポンスにインライン展開する最大メッセージ数（10〜200、既定 40）',
        },
        includeTier2Digest: {
          type: 'boolean',
          description: 'Tier 2 高密度 YAML ダイジェストを含めるか（既定 true）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'review_read_thread',
    description:
      '【深夜振り返り専用】review_begin で開いたバッチ内の会話（Tier 2 詳細確認や Tier 1 次ページ）を読み込み、サーバー側の閲覧済みフラグを更新します。',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: {
          type: 'string',
          description: 'review_begin が返却した batchId',
        },
        conversationKey: {
          type: 'string',
          description: '読み込む会話キー',
        },
        afterRowid: {
          type: 'number',
          description: 'ページネーション時の続き開始 rowid（nextAfterRowid を指定）',
        },
        limit: {
          type: 'number',
          description: '取得する最大メッセージ件数（既定 80、最大 200）',
        },
      },
      required: ['batchId', 'conversationKey'],
      additionalProperties: false,
    },
  },
  {
    name: 'review_commit',
    description:
      '【深夜振り返り専用】review_begin バッチを確定し、閲覧済み会話・Tier 2 判定・Tier 3 自動スキップ分のみ SQLite 既読カーソルを安全に前進させます。未閲覧の Tier 1 や次ページ未読会話は前進を拒否します。',
    inputSchema: {
      type: 'object',
      properties: {
        batchId: {
          type: 'string',
          description: 'review_begin が返却した batchId',
        },
        defaultTier2Decision: {
          type: 'string',
          enum: ['reviewed', 'skipped', 'deferred'],
          description: 'decisions に個別指定がない Tier 2 会話の既定判定（既定 reviewed）',
        },
        defaultTier2Reason: {
          type: 'string',
          description: 'defaultTier2Decision の理由（例: tier2_digest_checked）',
        },
        decisions: {
          type: 'array',
          description: '会話ごとの明示判定（Tier 1 を deferred/skipped にする場合や Tier 2 個別理由指定）',
          items: {
            type: 'object',
            properties: {
              conversationKey: { type: 'string' },
              status: {
                type: 'string',
                enum: ['reviewed', 'skipped', 'deferred'],
              },
              reason: { type: 'string' },
            },
            required: ['conversationKey', 'status'],
            additionalProperties: false,
          },
        },
        note: {
          type: 'string',
          description: '今回の振り返りサマリメモ',
        },
      },
      required: ['batchId'],
      additionalProperties: false,
    },
  },
  {
    name: 'review_status',
    description:
      '【深夜振り返り専用】各 Bot の未振り返り残件数・最終成功日時・24h 超滞留アラート・アクティブバッチ状況を照会します。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: '特定 Bot のみ照会する場合の Bot UUID（省略時は全 Bot または自 Bot）',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

export const MCP_REVIEWER_TOOLS = [...MCP_TOOLS, ...MCP_REVIEW_TOOLS] as const;

const PROFILE_RANK: Record<McpToolProfile, number> = {
  readonly_external: 0,
  standard_reader: 1,
  reviewer: 2,
};

export function getMcpToolsForProfile(profile: McpToolProfile) {
  if (profile === 'readonly_external') return MCP_READONLY_EXTERNAL_TOOLS;
  if (profile === 'reviewer') return MCP_REVIEWER_TOOLS;
  return MCP_TOOLS;
}

const TOOL_NAMES_BY_PROFILE: Record<McpToolProfile, ReadonlySet<string>> = {
  readonly_external: new Set(MCP_READONLY_EXTERNAL_TOOLS.map((t) => t.name)),
  standard_reader: new Set(MCP_TOOLS.map((t) => t.name)),
  reviewer: new Set(MCP_REVIEWER_TOOLS.map((t) => t.name)),
};

export function isToolAllowedInProfile(toolName: string, profile: McpToolProfile): boolean {
  return TOOL_NAMES_BY_PROFILE[profile].has(toolName);
}

const REVIEW_TOOL_NAMES: ReadonlySet<string> = new Set(MCP_REVIEW_TOOLS.map((t) => t.name));

const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';
const PRIMARY_ARRAY_KEYS = [
  'messages',
  'results',
  'conversations',
  'assignments',
  'courses',
  'spaces',
] as const;

function stripLocalPathsRecursive(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripLocalPathsRecursive(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'localPath') {
        continue;
      }
      out[k] = stripLocalPathsRecursive(v);
    }
    return out;
  }
  return value;
}

function truncateStringsRecursive(value: unknown, maxChars: number): unknown {
  if (typeof value === 'string') {
    return safeTruncate(value, maxChars);
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateStringsRecursive(item, maxChars));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = truncateStringsRecursive(v, maxChars);
    }
    return out;
  }
  return value;
}

function buildToolCallRpcResponse(
  id: string | number | null,
  payload: Record<string, unknown>,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              note: UNTRUSTED_DATA_NOTE,
              ...payload,
            },
            null,
            2,
          ),
        },
      ],
    },
  };
}

function measureRpcBytes(rpc: JsonRpcResponse): number {
  return Buffer.byteLength(JSON.stringify(rpc), 'utf8');
}

function extractMessageId(item: unknown): string | null {
  if (!item || typeof item !== 'object') return null;
  const msg = (item as { message?: unknown }).message;
  if (msg && typeof msg === 'object' && typeof (msg as { id?: unknown }).id === 'string') {
    return (msg as { id: string }).id;
  }
  if (typeof (item as { id?: unknown }).id === 'string') {
    return (item as { id: string }).id;
  }
  return null;
}

function applyTruncationMetadata(
  payload: Record<string, unknown>,
  omittedCount: number,
  opts?: {
    toolName?: string;
    trimmedArrayKey?: string;
    keptArr?: unknown[];
    preservedNextAfterMessageId?: string | null;
  },
): Record<string, unknown> {
  const keptLength = opts?.keptArr?.length;
  const next: Record<string, unknown> = {
    ...payload,
    truncated: true,
    omittedCount,
  };
  if (opts?.trimmedArrayKey && keptLength !== undefined && typeof next.count === 'number') {
    next.count = keptLength;
  }
  if (
    opts?.trimmedArrayKey === 'results' &&
    next.queryMeta &&
    typeof next.queryMeta === 'object' &&
    !Array.isArray(next.queryMeta)
  ) {
    next.queryMeta = {
      ...(next.queryMeta as Record<string, unknown>),
      returnedCount: keptLength ?? 0,
      hasMore: true,
    };
  }
  if (
    opts?.toolName === 'get_messages_in_range' &&
    opts?.trimmedArrayKey === 'messages' &&
    omittedCount > 0 &&
    keptLength !== undefined &&
    keptLength > 0
  ) {
    const lastId =
      opts.preservedNextAfterMessageId ??
      (opts.keptArr ? extractMessageId(opts.keptArr[opts.keptArr.length - 1]) : null);
    if (lastId) {
      next.hasMore = true;
      next.nextAfterMessageId = lastId;
    }
  }
  return next;
}

function fitToolCallResponseToLimit(
  id: string | number | null,
  toolName: string,
  resultData: Record<string, unknown>,
  maxResponseBytes: number,
): JsonRpcResponse {
  const initial = buildToolCallRpcResponse(id, resultData);
  if (measureRpcBytes(initial) <= maxResponseBytes) {
    return initial;
  }

  let working = structuredClone(resultData);
  let totalOmitted = 0;
  const keepNewestSlice = toolName === 'get_recent_messages';

  // 1. Primary array trimming (keep newest tail for get_recent_messages, oldest head for range/other tools)
  for (const key of PRIMARY_ARRAY_KEYS) {
    const val = working[key];
    if (!Array.isArray(val) || val.length === 0) continue;

    const origArr = val;
    const sliceArray = (count: number): unknown[] =>
      keepNewestSlice && key === 'messages'
        ? origArr.slice(origArr.length - count)
        : origArr.slice(0, count);

    let lo = 0;
    let hi = origArr.length;
    let bestKeep = 0;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const omitted = origArr.length - mid;
      const keptArr = sliceArray(mid);
      const candidate = applyTruncationMetadata(
        { ...working, [key]: keptArr },
        totalOmitted + omitted,
        { toolName, trimmedArrayKey: key, keptArr },
      );
      if (measureRpcBytes(buildToolCallRpcResponse(id, candidate)) <= maxResponseBytes) {
        bestKeep = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    // If even 1 item didn't fit unmodified, try keeping 1 item with string truncation
    if (bestKeep === 0 && origArr.length > 0) {
      const targetSingleItem =
        keepNewestSlice && key === 'messages' ? origArr[origArr.length - 1] : origArr[0];
      const preservedSingleId = extractMessageId(targetSingleItem);
      for (const strLimit of [2000, 800, 300, 120]) {
        const shrunkItem = truncateStringsRecursive(targetSingleItem, strLimit);
        const omitted = origArr.length - 1;
        const keptArr = [shrunkItem];
        const candidate = applyTruncationMetadata(
          { ...working, [key]: keptArr },
          totalOmitted + omitted,
          {
            toolName,
            trimmedArrayKey: key,
            keptArr,
            preservedNextAfterMessageId: preservedSingleId,
          },
        );
        const rpc = buildToolCallRpcResponse(id, candidate);
        if (measureRpcBytes(rpc) <= maxResponseBytes) {
          return rpc;
        }
      }

      if (toolName === 'get_messages_in_range' && key === 'messages') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'get_messages_in_range response exceeded maxResponseBytes before any message could fit; narrow the time range (after/before) or lower limit.',
              },
            ],
          },
        };
      }
    }

    const keptArr = sliceArray(bestKeep);
    totalOmitted += origArr.length - bestKeep;
    working = applyTruncationMetadata(
      { ...working, [key]: keptArr },
      totalOmitted,
      { toolName, trimmedArrayKey: key, keptArr },
    );
    const rpcAfterPrimary = buildToolCallRpcResponse(id, working);
    if (measureRpcBytes(rpcAfterPrimary) <= maxResponseBytes) {
      return rpcAfterPrimary;
    }
  }

  // 2. Context arrays (`before` trims oldest from head; `after` trims newest from tail)
  if (Array.isArray(working.before) || Array.isArray(working.after)) {
    const beforeArr = Array.isArray(working.before) ? working.before : [];
    const afterArr = Array.isArray(working.after) ? working.after : [];
    const totalCtx = beforeArr.length + afterArr.length;

    let lo = 0;
    let hi = totalCtx;
    let bestKeep = 0;

    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const keepBefore = Math.min(beforeArr.length, Math.ceil(mid / 2));
      const keepAfter = Math.min(afterArr.length, mid - keepBefore);
      const remBefore = Math.min(beforeArr.length, mid - keepAfter);
      const omitted = totalCtx - (remBefore + keepAfter);
      const candidate = applyTruncationMetadata(
        {
          ...working,
          before: beforeArr.slice(beforeArr.length - remBefore),
          after: afterArr.slice(0, keepAfter),
        },
        totalOmitted + omitted,
      );
      if (measureRpcBytes(buildToolCallRpcResponse(id, candidate)) <= maxResponseBytes) {
        bestKeep = remBefore + keepAfter;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    const keepBefore = Math.min(beforeArr.length, Math.ceil(bestKeep / 2));
    const keepAfter = Math.min(afterArr.length, bestKeep - keepBefore);
    const remBefore = Math.min(beforeArr.length, bestKeep - keepAfter);
    totalOmitted += totalCtx - (remBefore + keepAfter);
    working = applyTruncationMetadata(
      {
        ...working,
        before: beforeArr.slice(beforeArr.length - remBefore),
        after: afterArr.slice(0, keepAfter),
      },
      totalOmitted,
    );
    const rpcAfterCtx = buildToolCallRpcResponse(id, working);
    if (measureRpcBytes(rpcAfterCtx) <= maxResponseBytes) {
      return rpcAfterCtx;
    }
  }

  // 3. Fallback: progressively safeTruncate oversized strings across remaining payload fields
  const preservedNextAfterMessageId =
    typeof working.nextAfterMessageId === 'string' ? working.nextAfterMessageId : null;
  for (const maxChars of [4000, 2000, 1000, 500, 200, 80, 32]) {
    const truncated = truncateStringsRecursive(working, maxChars) as Record<string, unknown>;
    if (preservedNextAfterMessageId) {
      truncated.nextAfterMessageId = preservedNextAfterMessageId;
    }
    const candidate = applyTruncationMetadata(truncated, totalOmitted);
    const rpc = buildToolCallRpcResponse(id, candidate);
    if (measureRpcBytes(rpc) <= maxResponseBytes) {
      return rpc;
    }
  }

  return buildToolCallRpcResponse(
    id,
    applyTruncationMetadata(
      { truncatedReason: 'response_exceeded_max_bytes' },
      totalOmitted,
    ),
  );
}

function optString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function optBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function optInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
}

export interface McpHistoryServerOptions {
  cleSyncClient?: CleSyncRpcClientOptions;
  toolProfile?: McpToolProfile;
  defaultBotId?: string;
  /** Optional allowlist of tool names exposed by tools/list and callable via tools/call. */
  allowedTools?: ReadonlySet<string> | readonly string[];
  /** When true, recursively strips host filesystem `localPath` fields from tool outputs. */
  stripLocalPaths?: boolean;
  /** Optional maximum serialized JSON-RPC response size in UTF-8 bytes (e.g. 262144 for external MCP). */
  maxResponseBytes?: number;
  /** Optional ordered list of supported MCP protocolVersion values for `initialize` negotiation. */
  supportedProtocolVersions?: readonly string[];
  /** Optional overrides for `initialize` `serverInfo` metadata (`name`, `version`, `title`, `websiteUrl`, `icons`). */
  serverInfo?: Partial<McpServerInfo>;
  /** Optional shorthand override for `serverInfo.icons` (takes precedence over `serverInfo.icons`). */
  icons?: readonly McpServerIcon[];
}

export class McpHistoryServer implements McpJsonRpcHandler {
  private readonly allowedToolSet: ReadonlySet<string> | null;
  private readonly stripLocalPaths: boolean;
  private readonly maxResponseBytes: number | null;
  private readonly supportedProtocolVersions: readonly string[] | null;

  constructor(
    private readonly provider: McpDataProvider,
    private readonly options: McpHistoryServerOptions = {},
  ) {
    this.allowedToolSet = options.allowedTools ? new Set(options.allowedTools) : null;
    this.stripLocalPaths = options.stripLocalPaths === true;
    this.maxResponseBytes =
      typeof options.maxResponseBytes === 'number' &&
      Number.isFinite(options.maxResponseBytes) &&
      options.maxResponseBytes > 0
        ? Math.floor(options.maxResponseBytes)
        : null;
    this.supportedProtocolVersions =
      options.supportedProtocolVersions && options.supportedProtocolVersions.length > 0
        ? options.supportedProtocolVersions.map((v) => v.trim()).filter(Boolean)
        : null;
  }

  private resolveEffectiveProfile(requestCtx?: McpRequestContext): McpToolProfile {
    const serverProfile: McpToolProfile = this.options.toolProfile ?? 'standard_reader';
    const requestedProfile = requestCtx?.role;
    if (!requestedProfile) return serverProfile;
    // Never allow per-request context to escalate beyond the server's configured profile
    return PROFILE_RANK[requestedProfile] <= PROFILE_RANK[serverProfile] ? requestedProfile : serverProfile;
  }

  async handleMessage(raw: unknown, requestCtx?: McpRequestContext): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const id = req.id !== undefined ? req.id : null;
    const isNotification = req.id === undefined;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    const effectiveProfile = this.resolveEffectiveProfile(requestCtx);

    if (req.method === 'initialize') {
      const rawRequestedVersion =
        typeof req.params?.protocolVersion === 'string' && req.params.protocolVersion.trim().length > 0
          ? req.params.protocolVersion.trim()
          : undefined;
      let negotiatedVersion: string;
      if (this.supportedProtocolVersions && this.supportedProtocolVersions.length > 0) {
        negotiatedVersion =
          rawRequestedVersion && this.supportedProtocolVersions.includes(rawRequestedVersion)
            ? rawRequestedVersion
            : this.supportedProtocolVersions[0]!;
      } else {
        negotiatedVersion = rawRequestedVersion ?? SUPPORTED_PROTOCOL_VERSION;
      }
      const baseIcons =
        this.options.icons ?? this.options.serverInfo?.icons ?? DEFAULT_MCP_SERVER_ICONS;
      const resolvedIcons = baseIcons.map((icon) => ({
        ...icon,
        sizes: [...icon.sizes],
      }));
      const title = this.options.serverInfo?.title ?? DEFAULT_MCP_SERVER_TITLE;
      const websiteUrl = this.options.serverInfo?.websiteUrl ?? DEFAULT_MCP_SERVER_WEBSITE_URL;
      const serverInfo: McpServerInfo = {
        name:
          this.options.serverInfo?.name ??
          (effectiveProfile === 'reviewer'
            ? 'orca-social-bridge-mcp-reviewer'
            : 'orca-social-bridge-mcp'),
        version: this.options.serverInfo?.version ?? '0.2.0',
        ...(title ? { title } : {}),
        ...(websiteUrl ? { websiteUrl } : {}),
        ...(resolvedIcons.length > 0 ? { icons: resolvedIcons } : {}),
      };
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: {},
          },
          serverInfo,
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      const profileTools = getMcpToolsForProfile(effectiveProfile);
      const tools = this.allowedToolSet
        ? profileTools.filter((tool) => this.allowedToolSet!.has(tool.name))
        : profileTools;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools,
        },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};

      if (this.allowedToolSet && !this.allowedToolSet.has(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Tool not found or not allowed: ${toolName}` },
        };
      }

      try {
        if (!isToolAllowedInProfile(toolName, effectiveProfile)) {
          throw new Error(
            `この MCP プロファイル (${effectiveProfile}) ではツール "${toolName}" は許可されていません`,
          );
        }
        let resultData = await this.executeTool(toolName, args, requestCtx);
        if (this.stripLocalPaths) {
          resultData = stripLocalPathsRecursive(resultData) as Record<string, unknown>;
        }
        if (this.maxResponseBytes !== null) {
          return fitToolCallResponseToLimit(id, toolName, resultData, this.maxResponseBytes);
        }
        return buildToolCallRpcResponse(id, resultData);
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  private resolveConversationKey(args: Record<string, unknown>): { conversationKey: string; platform: string } {
    const platform = optString(args.platform) ?? 'discord';
    const explicitKey = optString(args.conversationKey);
    if (explicitKey) {
      return { conversationKey: explicitKey, platform };
    }
    const channelId = optString(args.channelId);
    if (channelId) {
      const prefix = platform === 'cle' ? 'cle:course' : `${platform}:channel`;
      return { conversationKey: `${prefix}:${channelId}`, platform };
    }
    throw new Error('conversationKey または channelId が必須です');
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    requestCtx?: McpRequestContext,
  ): Promise<Record<string, unknown>> {
    if (name === 'list_conversations') {
      const platform = optString(args.platform);
      const scope =
        typeof args.scope === 'string' && ['dm', 'guild', 'group', 'unknown'].includes(args.scope)
          ? (args.scope as ConversationScope)
          : undefined;
      const query = optString(args.query);
      const limit = optInt(args.limit, 30);
      const conversations = await this.provider.listConversations({ platform, scope, query, limit });
      return { count: conversations.length, conversations };
    }

    if (name === 'get_recent_messages') {
      const conversationKey = optString(args.conversationKey);
      if (!conversationKey) {
        throw new Error('conversationKey は必須です');
      }
      const limit = optInt(args.limit, 20);
      const beforeMessageId = optString(args.beforeMessageId);
      const includeDeleted = optBool(args.includeDeleted) ?? true;
      const res = await this.provider.getRecentMessages(conversationKey, {
        limit,
        beforeMessageId,
        includeDeleted,
      });
      return {
        conversationKey,
        count: res.messages.length,
        messages: res.messages,
        ...(res.coverage ? { coverage: res.coverage } : {}),
      };
    }

    if (name === 'get_message_context') {
      const { conversationKey, platform } = this.resolveConversationKey(args);
      const messageId = optString(args.messageId);
      if (!messageId) {
        throw new Error('messageId は必須です');
      }
      const before = optInt(args.before, 10);
      const after = optInt(args.after, 10);
      const includeDeleted = optBool(args.includeDeleted) ?? true;
      const resolveReferences = optBool(args.resolveReferences) ?? true;
      const guildIdHint = optString(args.guildId) ?? null;

      const ctx = await this.provider.getMessageContext(conversationKey, messageId, {
        before,
        after,
        includeDeleted,
        resolveReferences,
        guildIdHint,
        platformHint: platform,
      });
      return { ...ctx };
    }

    if (name === 'search_messages') {
      const scope =
        typeof args.scope === 'string' && ['dm', 'guild', 'group', 'unknown'].includes(args.scope)
          ? (args.scope as ConversationScope)
          : undefined;
      const sortRaw = optString(args.sort);
      const sort: SearchSortOrder =
        sortRaw === 'oldest' || sortRaw === 'relevance' || sortRaw === 'hybrid' || sortRaw === 'newest'
          ? sortRaw
          : 'newest';

      const result = await this.provider.searchMessages({
        query: optString(args.query),
        platform: optString(args.platform),
        scope,
        guildId: optString(args.guildId),
        guildName: optString(args.guildName),
        channelId: optString(args.channelId),
        channelName: optString(args.channelName),
        conversationKey: optString(args.conversationKey),
        authorId: optString(args.authorId),
        authorName: optString(args.authorName),
        after: optString(args.after),
        before: optString(args.before),
        hasAttachments: optBool(args.hasAttachments),
        hasForwards: optBool(args.hasForwards),
        hasUrl: optBool(args.hasUrl),
        isArchived: optBool(args.isArchived),
        crawlPolicy: optString(args.crawlPolicy),
        isSelf: optBool(args.isSelf),
        mentionsSelf: optBool(args.mentionsSelf),
        authorIsBot: optBool(args.authorIsBot),
        includeDeleted: optBool(args.includeDeleted) ?? false,
        includeTotalCount: optBool(args.includeTotalCount) ?? false,
        sort,
        limit: optInt(args.limit, 20),
        offset: optInt(args.offset, 0),
      });
      return { ...result };
    }

    if (name === 'get_channel_coverage') {
      const { conversationKey } = this.resolveConversationKey(args);
      const report = await this.provider.getChannelCoverage(conversationKey, {
        after: optString(args.after),
        before: optString(args.before),
      });
      return { ...report };
    }

    if (name === 'list_spaces') {
      const spaces = await this.provider.listSpaces({
        platform: optString(args.platform),
        query: optString(args.query),
      });
      return { count: spaces.length, spaces };
    }

    if (name === 'list_active_conversations') {
      const scope =
        typeof args.scope === 'string' && ['dm', 'guild', 'group', 'unknown'].includes(args.scope)
          ? (args.scope as ConversationScope)
          : undefined;
      const result = await this.provider.listActiveConversations({
        after: optString(args.after),
        before: optString(args.before),
        platform: optString(args.platform),
        scope,
        guildId: optString(args.guildId),
        guildName: optString(args.guildName),
        limit: optInt(args.limit, 50),
      });
      return { ...result };
    }

    if (name === 'get_messages_in_range') {
      const conversationKey = optString(args.conversationKey);
      if (!conversationKey) {
        throw new Error('conversationKey は必須です');
      }
      const after = optString(args.after);
      if (!after) {
        throw new Error('after は必須です');
      }
      const result = await this.provider.getMessagesInRange({
        conversationKey,
        after,
        before: optString(args.before),
        afterMessageId: optString(args.afterMessageId),
        limit: optInt(args.limit, 100),
        includeDeleted: optBool(args.includeDeleted) ?? false,
      });
      return { ...result };
    }

    if (name === 'list_cle_courses') {
      const courses = await this.provider.listCleCourses({
        currentTermOnly: optBool(args.currentTermOnly) ?? false,
        termId: optString(args.termId),
        includeUnavailable: optBool(args.includeUnavailable) ?? false,
        query: optString(args.query),
      });
      return { count: courses.length, courses };
    }

    if (name === 'list_cle_assignments') {
      const statusRaw = optString(args.status);
      const status =
        statusRaw === 'unsubmitted' ||
        statusRaw === 'submitted' ||
        statusRaw === 'graded' ||
        statusRaw === 'all'
          ? statusRaw
          : 'all';
      const assignments = await this.provider.listCleAssignments({
        status,
        courseId: optString(args.courseId),
        dueBefore: optString(args.dueBefore),
        includePast: optBool(args.includePast) ?? true,
        limit: optInt(args.limit, 200),
      });
      return { count: assignments.length, assignments };
    }

    if (name === 'sync_cle_now') {
      const syncParams = {
        courseId: optString(args.courseId),
        force: optBool(args.force),
        suppressWebhook: optBool(args.suppressWebhook),
      };
      if (this.provider.syncCleNow) {
        return this.provider.syncCleNow(syncParams);
      }
      if (this.options.cleSyncClient) {
        return callBridgeCleSync(this.options.cleSyncClient, syncParams);
      }
      return callBridgeCleSync(
        {
          bridgeDaemonUrl:
            process.env.ORCA_BRIDGE_DAEMON_URL ??
            process.env.BRIDGE_URL ??
            DEFAULT_BRIDGE_DAEMON_URL,
          bridgeToken: process.env.BRIDGE_TOKEN,
        },
        syncParams,
      );
    }

    if (REVIEW_TOOL_NAMES.has(name)) {
      const resolvedBotId = (requestCtx?.botId ?? this.options.defaultBotId ?? '').trim();
      const assertBotBound = (): string => {
        if (!resolvedBotId || resolvedBotId === 'unknown') {
          throw new Error('review_* ツールには有効な --bot <uuid> が必須です');
        }
        return resolvedBotId;
      };

      if (name === 'review_begin') {
        if (!this.provider.reviewBegin) {
          throw new Error(
            'review_begin は Daemon 停止中の Read-Only フォールバックでは利用できません。bridge-daemon (/mcp/review) に接続してください。',
          );
        }
        const botId = assertBotBound();
        const rawPlatforms = Array.isArray(args.platforms)
          ? args.platforms.filter(
              (p): p is 'discord' | 'gmail' | 'google_chat' | 'cle' =>
                p === 'discord' || p === 'gmail' || p === 'google_chat' || p === 'cle',
            )
          : undefined;
        return this.provider.reviewBegin({
          botId,
          ...(rawPlatforms && rawPlatforms.length > 0 ? { platforms: rawPlatforms } : {}),
          ...(typeof args.maxTier1InlineMessages === 'number'
            ? { maxTier1InlineMessages: optInt(args.maxTier1InlineMessages, 40) }
            : {}),
          ...(typeof args.includeTier2Digest === 'boolean'
            ? { includeTier2Digest: args.includeTier2Digest }
            : {}),
          ...(requestCtx?.manualOverride ? { manualOverride: true } : {}),
        });
      }

      if (name === 'review_read_thread') {
        if (!this.provider.reviewReadThread) {
          throw new Error(
            'review_read_thread は Daemon 停止中の Read-Only フォールバックでは利用できません。bridge-daemon (/mcp/review) に接続してください。',
          );
        }
        const botId = assertBotBound();
        const batchId = optString(args.batchId);
        const conversationKey = optString(args.conversationKey);
        if (!batchId || !conversationKey) {
          throw new Error('batchId と conversationKey は必須です');
        }
        return this.provider.reviewReadThread({
          botId,
          batchId,
          conversationKey,
          ...(typeof args.afterRowid === 'number' ? { afterRowid: optInt(args.afterRowid, 0) } : {}),
          ...(typeof args.limit === 'number' ? { limit: optInt(args.limit, 80) } : {}),
        });
      }

      if (name === 'review_commit') {
        if (!this.provider.reviewCommit) {
          throw new Error(
            'review_commit は Daemon 停止中の Read-Only フォールバックでは利用できません。bridge-daemon (/mcp/review) に接続してください。',
          );
        }
        const botId = assertBotBound();
        const batchId = optString(args.batchId);
        if (!batchId) {
          throw new Error('batchId は必須です');
        }
        const rawDefaultT2 = optString(args.defaultTier2Decision);
        const defaultTier2Decision =
          rawDefaultT2 === 'reviewed' || rawDefaultT2 === 'skipped' || rawDefaultT2 === 'deferred'
            ? rawDefaultT2
            : undefined;
        const decisions = Array.isArray(args.decisions)
          ? args.decisions
              .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object')
              .map((d) => {
                const ck = optString(d.conversationKey);
                const st = optString(d.status);
                if (!ck || (st !== 'reviewed' && st !== 'skipped' && st !== 'deferred')) {
                  throw new Error('decisions の各要素には conversationKey と有効な status が必要です');
                }
                return {
                  conversationKey: ck,
                  status: st as 'reviewed' | 'skipped' | 'deferred',
                  ...(optString(d.reason) ? { reason: optString(d.reason) } : {}),
                };
              })
          : undefined;
        return this.provider.reviewCommit({
          botId,
          batchId,
          defaultTier2Decision,
          defaultTier2Reason: optString(args.defaultTier2Reason),
          decisions,
          note: optString(args.note),
          ...(requestCtx?.manualOverride ? { manualOverride: true } : {}),
        });
      }

      if (name === 'review_status') {
        if (!this.provider.reviewStatus) {
          throw new Error(
            'review_status は Daemon 停止中の Read-Only フォールバックでは利用できません。bridge-daemon (/mcp/review) に接続してください。',
          );
        }
        const targetBotId = optString(args.botId) ?? (resolvedBotId && resolvedBotId !== 'unknown' ? resolvedBotId : undefined);
        return this.provider.reviewStatus({ botId: targetBotId });
      }
    }

    throw new Error(`未定義のツールです: ${name}`);
  }
}

export interface McpJsonRpcHandler {
  handleMessage(raw: unknown, requestCtx?: McpRequestContext): Promise<JsonRpcResponse | null>;
}

export interface McpDaemonProxyOptions {
  daemonUrl: string;
  token: string;
  botId?: string;
  role?: McpToolProfile;
  fallbackServer?: McpJsonRpcHandler;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Thin JSON-RPC proxy forwarding MCP stdio requests to the local Daemon's `/mcp` or `/mcp/review`
 * endpoint so all Bot MCP calls are centrally metered, falling back to local read-only SQLite
 * only when the Daemon is unreachable.
 */
export class McpDaemonProxyHandler implements McpJsonRpcHandler {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly botId: string;
  private readonly role: McpToolProfile;
  private readonly fallbackServer?: McpJsonRpcHandler;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: McpDaemonProxyOptions) {
    if (!isLoopbackUrl(options.daemonUrl)) {
      throw new Error('MCP daemon proxy URL must be loopback (127.0.0.1 / localhost)');
    }
    this.baseUrl = options.daemonUrl.replace(/\/+$/, '');
    this.token = options.token.trim();
    this.botId = options.botId?.trim() || 'unknown';
    this.role = options.role ?? 'standard_reader';
    this.fallbackServer = options.fallbackServer;
    this.fetchFn = options.fetch ?? fetch;
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 15_000);
  }

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!this.token) {
      if (this.fallbackServer) {
        return this.fallbackServer.handleMessage(raw, { botId: this.botId, role: this.role });
      }
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'BRIDGE_TOKEN is missing and no local fallback is configured' },
      };
    }

    const endpointPath = this.role === 'reviewer' ? '/mcp/review' : '/mcp';
    const endpoint = `${this.baseUrl}${endpointPath}?bot=${encodeURIComponent(this.botId)}`;
    try {
      const res = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.token}`,
          'x-orca-bot': this.botId,
        },
        body: JSON.stringify(raw),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (res.status === 202 || res.status === 204) {
        return null;
      }

      if (res.ok) {
        const text = await res.text();
        if (!text.trim()) return null;
        return JSON.parse(text) as JsonRpcResponse;
      }

      if (res.status === 401 || res.status === 403) {
        return {
          jsonrpc: '2.0',
          id: raw && typeof raw === 'object' && 'id' in raw ? ((raw as { id?: string | number | null }).id ?? null) : null,
          error: { code: -32001, message: `Daemon /mcp authentication failed (HTTP ${res.status})` },
        };
      }

      if ((res.status === 404 || res.status >= 500) && this.fallbackServer) {
        return this.fallbackServer.handleMessage(raw, { botId: this.botId, role: this.role });
      }

      return {
        jsonrpc: '2.0',
        id: raw && typeof raw === 'object' && 'id' in raw ? ((raw as { id?: string | number | null }).id ?? null) : null,
        error: { code: -32603, message: `Daemon ${endpointPath} returned HTTP ${res.status}` },
      };
    } catch {
      if (this.fallbackServer) {
        return this.fallbackServer.handleMessage(raw, { botId: this.botId, role: this.role });
      }
      return {
        jsonrpc: '2.0',
        id: raw && typeof raw === 'object' && 'id' in raw ? ((raw as { id?: string | number | null }).id ?? null) : null,
        error: { code: -32603, message: `Daemon ${endpointPath} unreachable and no fallback available` },
      };
    }
  }
}

/**
 * 改行区切り JSON-RPC 2.0（MCP stdio トランスポート）でサーバーを起動する。
 */
export function startStdioMcpServer(
  server: McpJsonRpcHandler,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): { close: () => void } {
  const rl = createInterface({ input, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const parseErr: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        };
        output.write(`${JSON.stringify(parseErr)}\n`);
        return;
      }

      const response = await server.handleMessage(parsed);
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    })();
  });

  return {
    close: () => rl.close(),
  };
}
