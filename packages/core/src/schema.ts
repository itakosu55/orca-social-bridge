// マルチ SNS 共通イベントスキーマおよび Orca Webhook ペイロード定義・バリデーション

import { safeTruncate, sanitizeUrl } from './sanitize.js';

export const SCHEMA_VERSION = '1' as const;

export type ConversationScope = 'dm' | 'guild' | 'group' | 'unknown';
export type ForwardReason = 'dm' | 'mention' | 'allowed_channel';
export type MessageEventType = 'message_create' | 'message_update' | 'history_message';
export type DeliveryMode = 'realtime' | 'backfill';

/**
 * 添付ファイルの非機密メタ情報のみを保持する型。
 * 署名付き CDN URL 等のトークンを含みうるフィールドは保持しない。
 */
export interface AttachmentMeta {
  id: string;
  filename: string;
  contentType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  description: string | null;
}

/**
 * 転送メッセージ内 Embed の安全な要約。
 */
export interface ForwardEmbedSummary {
  title: string | null;
  description: string | null;
  url: string | null;
}

/**
 * 転送メッセージ（Discord message_snapshots 等）の正規化スナップショット。
 */
export interface ForwardSnapshot {
  content: string;
  timestamp: string | null;
  attachments: AttachmentMeta[];
  embeds: ForwardEmbedSummary[];
  sourceChannelId: string | null;
  sourceGuildId: string | null;
  sourceMessageId: string | null;
}

export interface GuildRef {
  id: string;
  name: string | null;
}

export interface ChannelRef {
  id: string;
  name: string | null;
  parentId?: string | null;
}

export interface NormalizedMessageBody {
  id: string;
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  isSelf: boolean;
  mentionsSelf: boolean;
  mentionedUserIds: string[];
  repliedToUserId: string | null;
  content: string;
  forwards: ForwardSnapshot[];
  attachments: AttachmentMeta[];
  embedCount: number;
  timestamp: string | null;
  capturedAt: string;
  jumpUrl: string | null;
}

/**
 * SNS 非依存の正規化メッセージイベント（拡張機能 / アダプタ → ローカルブリッジ）。
 */
export interface NormalizedMessageEvent {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: string;
  source: string;
  eventType: MessageEventType;
  deliveryMode: DeliveryMode;
  conversationKey: string;
  scope: ConversationScope;
  guild: GuildRef | null;
  channel: ChannelRef;
  message: NormalizedMessageBody;
}

export interface OrcaWebhookMessageItem {
  id: string;
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  mentionsSelf: boolean;
  content: string;
  forwards: ForwardSnapshot[];
  attachments: AttachmentMeta[];
  timestamp: string | null;
  capturedAt: string;
  jumpUrl: string | null;
}

export interface OrcaWebhookContextItem {
  id: string;
  authorId: string | null;
  authorName: string;
  isSelf: boolean;
  content: string;
  forwardsCount: number;
  attachmentsCount: number;
  timestamp: string | null;
}

export interface OrcaWebhookCapabilities {
  canAutoReply: false;
  canDraftInBrowser: false;
}

/**
 * Orca Automation `webhook.call` に配送するトップレベルペイロード。
 * Orca の `where=` / `subject-from=` / `pick=` でそのまま参照しやすい構造に統一している。
 */
export interface OrcaWebhookPayload {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: string;
  source: string;
  conversationKey: string;
  scope: ConversationScope;
  reason: ForwardReason;
  guild: GuildRef | null;
  channel: { id: string; name: string | null };
  note: string;
  messages: OrcaWebhookMessageItem[];
  recentContext: OrcaWebhookContextItem[];
  capabilities: OrcaWebhookCapabilities;
}

/**
 * ローカル履歴ストア・HTTP API・MCP サーバーが返す会話サマリ。
 */
export interface ConversationSummary {
  conversationKey: string;
  platform: string;
  source: string;
  scope: ConversationScope;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null };
  messageCount: number;
  lastMessageAt: string;
  lastAuthorName: string;
  lastPreview: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const VALID_SCOPES = new Set<ConversationScope>(['dm', 'guild', 'group', 'unknown']);
const VALID_EVENT_TYPES = new Set<MessageEventType>(['message_create', 'message_update', 'history_message']);
const VALID_DELIVERY_MODES = new Set<DeliveryMode>(['realtime', 'backfill']);

function asNonEmptyString(value: unknown, maxLength = 200): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? safeTruncate(trimmed, maxLength) : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * 添付メタ情報のホワイトリスト正規化。URL 等の機密フィールドは一切取り込まない。
 */
export function sanitizeAttachmentMeta(raw: unknown): AttachmentMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = asNonEmptyString(obj.id, 120);
  const filename = asNonEmptyString(obj.filename, 240);
  if (!id || !filename) return null;

  return {
    id,
    filename,
    contentType: asNonEmptyString(obj.contentType ?? obj.content_type, 120),
    size: asNullableNumber(obj.size),
    width: asNullableNumber(obj.width),
    height: asNullableNumber(obj.height),
    description: asNonEmptyString(obj.description, 300),
  };
}

/**
 * 転送スナップショットのホワイトリスト正規化。
 */
export function sanitizeForwardSnapshot(raw: unknown): ForwardSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const content = typeof obj.content === 'string' ? safeTruncate(obj.content, 1500) : '';
  const timestamp = asNonEmptyString(obj.timestamp, 64);

  const attachments: AttachmentMeta[] = [];
  if (Array.isArray(obj.attachments)) {
    for (const item of obj.attachments.slice(0, 20)) {
      const normalized = sanitizeAttachmentMeta(item);
      if (normalized) attachments.push(normalized);
    }
  }

  const embeds: ForwardEmbedSummary[] = [];
  if (Array.isArray(obj.embeds)) {
    for (const item of obj.embeds.slice(0, 10)) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      const title = asNonEmptyString(e.title, 200);
      const description = asNonEmptyString(e.description, 500);
      const rawUrl = typeof e.url === 'string' && e.url.trim().length > 0 ? sanitizeUrl(e.url.trim()) : null;
      if (title || description || rawUrl) {
        embeds.push({ title, description, url: rawUrl });
      }
    }
  }

  return {
    content,
    timestamp,
    attachments,
    embeds,
    sourceChannelId: asNonEmptyString(obj.sourceChannelId, 120),
    sourceGuildId: asNonEmptyString(obj.sourceGuildId, 120),
    sourceMessageId: asNonEmptyString(obj.sourceMessageId, 120),
  };
}

/**
 * 外部入力（HTTP POST `/v1/events` 等）を厳密なホワイトリストで検証・正規化する。
 * 余分な未知フィールド（トークンやメール等）は構造上すべて破棄する。
 */
export function parseNormalizedMessageEvent(input: unknown): ValidationResult<NormalizedMessageEvent> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'イベント本体は JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;

  if (obj.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `未対応の schemaVersion です: ${String(obj.schemaVersion)}` };
  }

  const platform = asNonEmptyString(obj.platform, 40);
  if (!platform) {
    return { ok: false, error: 'platform が必須です' };
  }

  const source = asNonEmptyString(obj.source, 60);
  if (!source) {
    return { ok: false, error: 'source が必須です' };
  }

  const eventType = obj.eventType as MessageEventType;
  if (!VALID_EVENT_TYPES.has(eventType)) {
    return { ok: false, error: `不正な eventType です: ${String(obj.eventType)}` };
  }

  const deliveryMode = obj.deliveryMode as DeliveryMode;
  if (!VALID_DELIVERY_MODES.has(deliveryMode)) {
    return { ok: false, error: `不正な deliveryMode です: ${String(obj.deliveryMode)}` };
  }

  const conversationKey = asNonEmptyString(obj.conversationKey, 180);
  if (!conversationKey) {
    return { ok: false, error: 'conversationKey が必須です' };
  }

  const scope = obj.scope as ConversationScope;
  if (!VALID_SCOPES.has(scope)) {
    return { ok: false, error: `不正な scope です: ${String(obj.scope)}` };
  }

  let guild: GuildRef | null = null;
  if (obj.guild !== null && obj.guild !== undefined) {
    if (typeof obj.guild !== 'object') {
      return { ok: false, error: 'guild はオブジェクトまたは null である必要があります' };
    }
    const g = obj.guild as Record<string, unknown>;
    const gid = asNonEmptyString(g.id, 120);
    if (!gid) {
      return { ok: false, error: 'guild.id が空です' };
    }
    guild = { id: gid, name: asNonEmptyString(g.name, 120) };
  }

  if (!obj.channel || typeof obj.channel !== 'object') {
    return { ok: false, error: 'channel が必須です' };
  }
  const chObj = obj.channel as Record<string, unknown>;
  const channelId = asNonEmptyString(chObj.id, 120);
  if (!channelId) {
    return { ok: false, error: 'channel.id が必須です' };
  }
  const channel: ChannelRef = {
    id: channelId,
    name: asNonEmptyString(chObj.name, 120),
    parentId: asNonEmptyString(chObj.parentId, 120),
  };

  if (!obj.message || typeof obj.message !== 'object') {
    return { ok: false, error: 'message が必須です' };
  }
  const m = obj.message as Record<string, unknown>;
  const messageId = asNonEmptyString(m.id, 120);
  if (!messageId) {
    return { ok: false, error: 'message.id が必須です' };
  }

  const authorName = asNonEmptyString(m.authorName, 120) ?? '(不明な送信者)';
  const capturedAt = asNonEmptyString(m.capturedAt, 64) ?? new Date().toISOString();
  const content = typeof m.content === 'string' ? safeTruncate(m.content, 2000) : '';

  const mentionedUserIds: string[] = [];
  if (Array.isArray(m.mentionedUserIds)) {
    for (const uid of m.mentionedUserIds.slice(0, 50)) {
      const clean = asNonEmptyString(uid, 120);
      if (clean && !mentionedUserIds.includes(clean)) {
        mentionedUserIds.push(clean);
      }
    }
  }

  const attachments: AttachmentMeta[] = [];
  if (Array.isArray(m.attachments)) {
    for (const att of m.attachments.slice(0, 20)) {
      const normalized = sanitizeAttachmentMeta(att);
      if (normalized) attachments.push(normalized);
    }
  }

  const forwards: ForwardSnapshot[] = [];
  if (Array.isArray(m.forwards)) {
    for (const fwd of m.forwards.slice(0, 10)) {
      const normalized = sanitizeForwardSnapshot(fwd);
      if (normalized) forwards.push(normalized);
    }
  }

  const rawJumpUrl = typeof m.jumpUrl === 'string' && m.jumpUrl.trim().length > 0 ? sanitizeUrl(m.jumpUrl.trim()) : null;

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      platform,
      source,
      eventType,
      deliveryMode,
      conversationKey,
      scope,
      guild,
      channel,
      message: {
        id: messageId,
        authorId: asNonEmptyString(m.authorId, 120),
        authorName,
        authorIsBot: Boolean(m.authorIsBot),
        isSelf: Boolean(m.isSelf),
        mentionsSelf: Boolean(m.mentionsSelf),
        mentionedUserIds,
        repliedToUserId: asNonEmptyString(m.repliedToUserId, 120),
        content,
        forwards,
        attachments,
        embedCount: asNullableNumber(m.embedCount) ?? 0,
        timestamp: asNonEmptyString(m.timestamp, 64),
        capturedAt,
        jumpUrl: rawJumpUrl,
      },
    },
  };
}
