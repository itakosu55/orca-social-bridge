// ローカル履歴ストア（会話ごとのリングバッファ + 任意の JSON ファイル永続化）
// 捕捉した全メッセージ（WS / REST / 自分・他人問わず）を保持し、
// Webhook 配送時の直近文脈抽出および読み取り専用 MCP サーバーからの参照に使用する。

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveMentionsInText } from './mention-resolver.js';
import { safeTruncate, type SafeLogger } from './sanitize.js';
import {
  stripTransientAttachmentUrl,
  type ConversationScope,
  type ConversationSummary,
  type GuildRef,
  type NormalizedMessageEvent,
  type OrcaWebhookContextItem,
} from './schema.js';

interface ConversationBucket {
  conversationKey: string;
  platform: string;
  source: string;
  scope: ConversationScope;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null };
  updatedAt: string;
  messages: NormalizedMessageEvent[];
}

interface PersistedHistoryFile {
  version: 1;
  conversations: ConversationBucket[];
}

export interface LocalHistoryStoreOptions {
  /** 1 会話あたりに保持する最大メッセージ数 */
  maxMessagesPerConversation?: number;
  /** 保持する最大会話数 */
  maxConversations?: number;
  /** JSON ファイル永続化パス（未指定ならインメモリのみ） */
  filePath?: string;
  logger?: SafeLogger;
}

function messageSortKey(event: NormalizedMessageEvent): string {
  return event.message.timestamp ?? event.message.capturedAt;
}

function buildPreview(event: NormalizedMessageEvent): string {
  if (event.message.content.trim().length > 0) {
    return safeTruncate(event.message.content.trim(), 120);
  }
  if (event.message.forwards.length > 0) {
    const firstForward = event.message.forwards[0];
    if (firstForward?.content.trim()) {
      return safeTruncate(`[転送] ${firstForward.content.trim()}`, 120);
    }
    return `[転送メッセージ ${event.message.forwards.length} 件]`;
  }
  if (event.message.attachments.length > 0) {
    return `[添付: ${event.message.attachments.map((a) => a.filename).join(', ')}]`;
  }
  return '(本文なし)';
}

export class LocalHistoryStore {
  private readonly maxMessagesPerConversation: number;
  private readonly maxConversations: number;
  private readonly filePath?: string;
  private readonly logger?: SafeLogger;
  private readonly buckets = new Map<string, ConversationBucket>();

  constructor(opts: LocalHistoryStoreOptions = {}) {
    this.maxMessagesPerConversation = opts.maxMessagesPerConversation ?? 100;
    this.maxConversations = opts.maxConversations ?? 200;
    this.filePath = opts.filePath;
    this.logger = opts.logger;
    if (this.filePath) {
      this.reloadFromDisk();
    }
  }

  /**
   * 永続化ファイルから履歴を再読み込みする（読み取り専用 MCP サーバー等で使用）。
   */
  reloadFromDisk(): void {
    if (!this.filePath) return;
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.buckets.clear();
        return;
      }
      this.logger?.warn(`履歴ファイル読み込み失敗: ${(err as Error).message}`);
      return;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<PersistedHistoryFile>;
      if (parsed.version !== 1 || !Array.isArray(parsed.conversations)) {
        return;
      }
      this.buckets.clear();
      for (const bucket of parsed.conversations.slice(0, this.maxConversations)) {
        if (!bucket || typeof bucket.conversationKey !== 'string') continue;
        this.buckets.set(bucket.conversationKey, {
          ...bucket,
          messages: Array.isArray(bucket.messages)
            ? bucket.messages.slice(-this.maxMessagesPerConversation)
            : [],
        });
      }
    } catch (err) {
      this.logger?.warn(`履歴ファイルの JSON パースに失敗しました: ${(err as Error).message}`);
    }
  }

  /**
   * メッセージイベントを会話バケットへ追加または更新する。
   */
  upsert(event: NormalizedMessageEvent): void {
    const key = event.conversationKey;
    let bucket = this.buckets.get(key);
    const sortTs = messageSortKey(event);

    if (!bucket) {
      bucket = {
        conversationKey: key,
        platform: event.platform,
        source: event.source,
        scope: event.scope,
        guild: event.guild ? { ...event.guild } : null,
        channel: {
          id: event.channel.id,
          name: event.channel.name,
          parentId: event.channel.parentId ?? null,
        },
        updatedAt: sortTs,
        messages: [],
      };
      this.buckets.set(key, bucket);
    } else {
      // メタ情報は未知より確定情報を優先して更新
      if (bucket.scope === 'unknown' && event.scope !== 'unknown') {
        bucket.scope = event.scope;
      }
      if (event.guild) {
        bucket.guild = {
          id: event.guild.id,
          name: event.guild.name ?? bucket.guild?.name ?? null,
        };
      }
      if (event.channel.name) {
        bucket.channel.name = event.channel.name;
      }
      if (event.channel.parentId) {
        bucket.channel.parentId = event.channel.parentId;
      }
      if (sortTs >= bucket.updatedAt) {
        bucket.updatedAt = sortTs;
      }
    }

    const sanitizedEvent = structuredClone(event);
    if (Array.isArray(sanitizedEvent.message.attachments)) {
      sanitizedEvent.message.attachments = sanitizedEvent.message.attachments.map(stripTransientAttachmentUrl);
    }

    const idx = bucket.messages.findIndex((m) => m.message.id === sanitizedEvent.message.id);
    if (idx >= 0) {
      const existing = bucket.messages[idx]!;
      // 既存のメタ情報・転送・添付を欠落させずにマージ更新
      bucket.messages[idx] = {
        ...existing,
        ...sanitizedEvent,
        scope: sanitizedEvent.scope !== 'unknown' ? sanitizedEvent.scope : existing.scope,
        guild: sanitizedEvent.guild
          ? { id: sanitizedEvent.guild.id, name: sanitizedEvent.guild.name ?? existing.guild?.name ?? null }
          : existing.guild,
        channel: {
          id: sanitizedEvent.channel.id,
          name: sanitizedEvent.channel.name ?? existing.channel.name,
          parentId: sanitizedEvent.channel.parentId ?? existing.channel.parentId ?? null,
        },
        message: {
          ...existing.message,
          ...sanitizedEvent.message,
          isSelf: existing.message.isSelf || sanitizedEvent.message.isSelf,
          mentionsSelf: existing.message.mentionsSelf || sanitizedEvent.message.mentionsSelf,
          forwards:
            sanitizedEvent.message.forwards.length > 0 ? sanitizedEvent.message.forwards : existing.message.forwards,
          attachments:
            sanitizedEvent.message.attachments.length > 0
              ? sanitizedEvent.message.attachments
              : existing.message.attachments,
        },
      };
    } else {
      bucket.messages.push(sanitizedEvent);
      bucket.messages.sort((a, b) => messageSortKey(a).localeCompare(messageSortKey(b)));
      if (bucket.messages.length > this.maxMessagesPerConversation) {
        bucket.messages.splice(0, bucket.messages.length - this.maxMessagesPerConversation);
      }
    }

    // 会話数上限を超えた場合は更新時刻が最も古い会話から間引く
    if (this.buckets.size > this.maxConversations) {
      const sortedKeys = [...this.buckets.values()]
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        .map((b) => b.conversationKey);
      const overflow = this.buckets.size - this.maxConversations;
      for (let i = 0; i < overflow; i += 1) {
        const dropKey = sortedKeys[i];
        if (dropKey) this.buckets.delete(dropKey);
      }
    }

    this.persist();
  }

  /**
   * 保持している会話一覧を最新更新順で返す。
   */
  listConversations(opts: { platform?: string; scope?: ConversationScope; limit?: number } = {}): ConversationSummary[] {
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const list = [...this.buckets.values()]
      .filter((b) => (opts.platform ? b.platform === opts.platform : true))
      .filter((b) => (opts.scope ? b.scope === opts.scope : true))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit);

    return list.map((b) => {
      const last = b.messages[b.messages.length - 1];
      return {
        conversationKey: b.conversationKey,
        platform: b.platform,
        source: b.source,
        scope: b.scope,
        guild: b.guild ? { ...b.guild } : null,
        channel: { ...b.channel },
        messageCount: b.messages.length,
        lastMessageAt: b.updatedAt,
        lastAuthorName: last?.message.authorName ?? '(不明)',
        lastPreview: last ? buildPreview(last) : '',
      };
    });
  }

  /**
   * 指定会話の直近メッセージを古い→新しい順で返す。
   */
  getRecentMessages(conversationKey: string, limit = 20): NormalizedMessageEvent[] {
    const bucket = this.buckets.get(conversationKey);
    if (!bucket) return [];
    const safeLimit = Math.max(1, Math.min(limit, this.maxMessagesPerConversation));
    return structuredClone(bucket.messages.slice(-safeLimit));
  }

  /**
   * 指定メッセージ ID の前後文脈を取得する。
   */
  getMessageContext(
    conversationKey: string,
    messageId: string,
    opts: { before?: number; after?: number } = {},
  ): {
    target: NormalizedMessageEvent | null;
    before: NormalizedMessageEvent[];
    after: NormalizedMessageEvent[];
  } {
    const bucket = this.buckets.get(conversationKey);
    if (!bucket) {
      return { target: null, before: [], after: [] };
    }
    const idx = bucket.messages.findIndex((m) => m.message.id === messageId);
    if (idx < 0) {
      return { target: null, before: [], after: [] };
    }
    const beforeCount = Math.max(0, Math.min(opts.before ?? 8, 50));
    const afterCount = Math.max(0, Math.min(opts.after ?? 4, 50));
    return {
      target: structuredClone(bucket.messages[idx]!),
      before: structuredClone(bucket.messages.slice(Math.max(0, idx - beforeCount), idx)),
      after: structuredClone(bucket.messages.slice(idx + 1, idx + 1 + afterCount)),
    };
  }

  /**
   * Webhook ペイロードの `recentContext` 用に、今回送る新着メッセージを除いた直近履歴を
   * 件数・文字数上限内で組み立てる。
   */
  buildRecentContext(
    conversationKey: string,
    excludeMessageIds: ReadonlySet<string>,
    opts: { maxMessages?: number; maxChars?: number; maxPerMessageChars?: number } = {},
  ): OrcaWebhookContextItem[] {
    const bucket = this.buckets.get(conversationKey);
    if (!bucket) return [];

    const maxMessages = Math.max(0, opts.maxMessages ?? 12);
    const maxChars = Math.max(100, opts.maxChars ?? 3000);
    const maxPerMessageChars = Math.max(50, opts.maxPerMessageChars ?? 400);
    if (maxMessages === 0) return [];

    const candidates = bucket.messages.filter((m) => !excludeMessageIds.has(m.message.id));
    const selected: OrcaWebhookContextItem[] = [];
    let usedChars = 0;

    // 新しい方から予算内に収まるだけ選び、最後に時系列（古→新）へ戻す
    for (let i = candidates.length - 1; i >= 0 && selected.length < maxMessages; i -= 1) {
      const ev = candidates[i]!;
      const rawText = ev.message.content || buildPreview(ev);
      const text = safeTruncate(rawText, maxPerMessageChars);
      const resolved = resolveMentionsInText({
        content: rawText,
        mentionedUserIds: ev.message.mentionedUserIds,
        mentionedRoleIds: ev.message.mentionedRoleIds,
        inlineUsers: ev.message.mentionedUsers,
        maxResolvedLength: maxPerMessageChars,
      });
      const cost = text.length + ev.message.authorName.length;
      if (selected.length > 0 && usedChars + cost > maxChars) {
        break;
      }
      usedChars += cost;
      selected.push({
        id: ev.message.id,
        authorId: ev.message.authorId,
        authorName: ev.message.authorName,
        isSelf: ev.message.isSelf,
        content: text,
        resolvedContent: resolved.resolvedContent,
        ...(resolved.resolvedMentions ? { resolvedMentions: resolved.resolvedMentions } : {}),
        forwardsCount: ev.message.forwards.length,
        attachmentsCount: ev.message.attachments.length,
        timestamp: ev.message.timestamp ?? ev.message.capturedAt,
      });
    }

    selected.reverse();
    return selected;
  }

  getStats() {
    let totalMessages = 0;
    for (const b of this.buckets.values()) {
      totalMessages += b.messages.length;
    }
    return {
      conversationCount: this.buckets.size,
      totalMessages,
    };
  }

  private persist(): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      const payload: PersistedHistoryFile = {
        version: 1,
        conversations: [...this.buckets.values()],
      };
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      this.logger?.error('履歴ファイルの保存に失敗しました', err);
    }
  }
}
