// SQLite + FTS5 (trigram) ローカル履歴・横断検索・カバレッジ・オンラインセッション永続ストア
// Node.js 組み込み `node:sqlite` (DatabaseSync) を使用（ゼロ依存・ネイティブビルド不要）。
// ※ ブラウザ拡張エントリポイント (`browser.ts`) からは絶対に import しないこと。

import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  buildCoverageJumpUrls,
  classifyChannelCoverage,
  deriveIntervalFromObservation,
  evaluateEffectiveCoverage,
  extractIntervalBounds,
  findIntervalContainingSortKey,
  mergeCoverageIntervals,
  onlineSessionsToCoverageIntervals,
  toCoverageIntervalRecord,
  type RawCoverageInterval,
} from './coverage.js';
import { buildContainsLikePattern, extractBigramText, parseSearchQuery, quoteFts5Literal, type SearchOrClause } from './query-parser.js';
import type { MentionGuildMode } from './filter.js';
import {
  extractMentionIdsFromText,
  isResolvableDisplayName,
  resolveMentionsInText,
  type UserDirectoryEntry,
} from './mention-resolver.js';
import { safeTruncate, type SafeLogger } from './sanitize.js';
import {
  SCHEMA_VERSION,
  sanitizeSafeRoleIds,
  sanitizeSafeRoleName,
  selectLatestActiveTermIds,
  stripTransientAttachmentUrl,
  type ActiveConversationSummary,
  type AttachmentDownloadStatus,
  type AttachmentMeta,
  type ChannelCoverageReport,
  type ChannelCoverageStatus,
  type CleAssignmentAttachmentRef,
  type CleAssignmentRecord,
  type CleAssignmentSubmissionStatus,
  type CleAttachmentSyncRecord,
  type CleAttachmentSyncStatus,
  type CleCourseRecord,
  type ConversationScope,
  type ConversationSummary,
  type CoverageCategoryItem,
  type CoverageChannelItem,
  type CoverageObservation,
  type CoverageSpaceSummaryItem,
  type CoverageSummaryResult,
  type CrawlPolicy,
  type DirectoryUpdatePayload,
  type ForwardEmbedSummary,
  type ForwardSnapshot,
  type GetMessagesInRangeOptions,
  type GetMessagesInRangeResult,
  type IngestBatchPayload,
  type ListActiveConversationsOptions,
  type ListActiveConversationsResult,
  type ListCleAssignmentsOptions,
  type ListCleCoursesOptions,
  type MentionedUserRef,
  type MessageCaptureOrigin,
  type MessageContextResult,
  type MessageReferenceType,
  type MessageReplyRef,
  type NormalizedMessageBody,
  type NormalizedMessageDeleteEvent,
  type NormalizedMessageEvent,
  type OnlineSessionEvent,
  type OnlineSessionRecord,
  type OrcaWebhookContextItem,
  type ResolvedForwardSource,
  type ResolvedReplyReference,
  type SafeRoleDirectoryItem,
  type SearchMessageHit,
  type SearchMessagesOptions,
  type SearchMessagesResult,
  type SelfRoleUpdateEvent,
  type SpaceCoverageResult,
  type SpaceSummary,
} from './schema.js';
import {
  buildDiscordJumpUrl,
  buildMessageSortKey,
  isSnowflakeId,
  snowflakeToSortKey,
  snowflakeToTimestampIso,
  sortKeyToSnowflake,
} from './snowflake.js';

export interface SqliteHistoryStoreOptions {
  /** SQLite DB ファイルパス（テスト用 ':memory:' 指定可） */
  dbPath: string;
  /** 読み取り専用モード（mcp-cli 用: PRAGMA query_only = ON で書込を厳格禁止） */
  readOnly?: boolean;
  /** メッセージ保持日数（0 または未指定 = 無制限保持） */
  retentionDays?: number;
  logger?: SafeLogger;
}

export interface BatchIngestResult {
  messagesUpserted: number;
  deletionsApplied: number;
  coverageUpdated: number;
  sessionsUpdated: number;
  directoryUpdated: number;
  selfRolesUpdated: number;
}

export interface AttachmentDbRecord {
  platform: string;
  conversationKey: string;
  messageId: string;
  attachmentId: string;
  filename: string;
  contentType: string | null;
  declaredSize: number | null;
  localPath: string | null;
  sha256: string | null;
  downloadedBytes: number | null;
  downloadStatus: AttachmentDownloadStatus;
  downloadedAt: string | null;
  updatedAt: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS bridge_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spaces (
  platform TEXT NOT NULL,
  space_id TEXT NOT NULL,
  name TEXT,
  crawl_policy TEXT NOT NULL DEFAULT 'default',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, space_id)
);

CREATE TABLE IF NOT EXISTS conversations (
  conversation_key TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  source TEXT NOT NULL,
  scope TEXT NOT NULL,
  space_id TEXT,
  space_name TEXT,
  channel_id TEXT NOT NULL,
  channel_name TEXT,
  parent_channel_id TEXT,
  channel_type INTEGER,
  position INTEGER,
  remote_last_message_id TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  inferred_readable INTEGER,
  crawl_policy TEXT NOT NULL DEFAULT 'default',
  id_ordering TEXT NOT NULL DEFAULT 'snowflake',
  reached_beginning INTEGER NOT NULL DEFAULT 0,
  earliest_message_id TEXT,
  latest_message_id TEXT,
  last_message_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversations_platform_scope_last
  ON conversations(platform, scope, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_space
  ON conversations(platform, space_id);

CREATE TABLE IF NOT EXISTS messages (
  rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  conversation_key TEXT NOT NULL REFERENCES conversations(conversation_key) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  sort_key TEXT NOT NULL,
  is_snowflake INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL,
  capture_origin TEXT NOT NULL,
  author_id TEXT,
  author_name TEXT NOT NULL DEFAULT '(不明な送信者)',
  author_is_bot INTEGER NOT NULL DEFAULT 0,
  is_self INTEGER NOT NULL DEFAULT 0,
  mentions_self INTEGER NOT NULL DEFAULT 0,
  mentioned_user_ids_json TEXT NOT NULL DEFAULT '[]',
  mentions_text TEXT NOT NULL DEFAULT '',

  content TEXT NOT NULL DEFAULT '',
  content_known INTEGER NOT NULL DEFAULT 1,

  reference_type TEXT,
  reply_to_message_id TEXT,
  reply_to_channel_id TEXT,
  reply_to_guild_id TEXT,
  reply_to_author_id TEXT,
  reply_to_author_name TEXT,
  reply_to_content_preview TEXT,

  forwards_json TEXT NOT NULL DEFAULT '[]',
  forwards_text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  attachments_text TEXT NOT NULL DEFAULT '',
  embed_count INTEGER NOT NULL DEFAULT 0,
  embeds_json TEXT NOT NULL DEFAULT '[]',
  embeds_text TEXT NOT NULL DEFAULT '',

  timestamp TEXT,
  edited_timestamp TEXT,
  edit_count INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT,
  captured_at TEXT NOT NULL,
  effective_ts TEXT,
  updated_at TEXT NOT NULL,
  jump_url TEXT,

  UNIQUE(platform, conversation_key, message_id)
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_sort
  ON messages(conversation_key, sort_key);
CREATE INDEX IF NOT EXISTS idx_messages_conv_ts
  ON messages(conversation_key, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_messages_platform_deleted_ts
  ON messages(platform, is_deleted, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_messages_author_ts
  ON messages(author_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_messages_reply_target
  ON messages(reply_to_channel_id, reply_to_message_id);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  forwards_text,
  attachments_text,
  embeds_text,
  author_name,
  mentions_text,
  reply_to_author_name,
  reply_to_content_preview,
  content='messages',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(
    rowid, content, forwards_text, attachments_text, embeds_text, author_name,
    mentions_text, reply_to_author_name, reply_to_content_preview
  )
  VALUES (
    new.rowid, new.content, new.forwards_text, new.attachments_text, new.embeds_text, new.author_name,
    new.mentions_text, new.reply_to_author_name, new.reply_to_content_preview
  );
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(
    messages_fts, rowid, content, forwards_text, attachments_text, embeds_text, author_name,
    mentions_text, reply_to_author_name, reply_to_content_preview
  )
  VALUES (
    'delete', old.rowid, old.content, old.forwards_text, old.attachments_text, old.embeds_text, old.author_name,
    old.mentions_text, old.reply_to_author_name, old.reply_to_content_preview
  );
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF content, forwards_text, attachments_text, embeds_text, author_name, mentions_text, reply_to_author_name, reply_to_content_preview ON messages BEGIN
  INSERT INTO messages_fts(
    messages_fts, rowid, content, forwards_text, attachments_text, embeds_text, author_name,
    mentions_text, reply_to_author_name, reply_to_content_preview
  )
  VALUES (
    'delete', old.rowid, old.content, old.forwards_text, old.attachments_text, old.embeds_text, old.author_name,
    old.mentions_text, old.reply_to_author_name, old.reply_to_content_preview
  );
  INSERT INTO messages_fts(
    rowid, content, forwards_text, attachments_text, embeds_text, author_name,
    mentions_text, reply_to_author_name, reply_to_content_preview
  )
  VALUES (
    new.rowid, new.content, new.forwards_text, new.attachments_text, new.embeds_text, new.author_name,
    new.mentions_text, new.reply_to_author_name, new.reply_to_content_preview
  );
END;

CREATE VIRTUAL TABLE IF NOT EXISTS messages_bigram_fts USING fts5(
  bigram_text,
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_bigram_ad AFTER DELETE ON messages BEGIN
  DELETE FROM messages_bigram_fts WHERE rowid = old.rowid;
END;

CREATE TABLE IF NOT EXISTS coverage_intervals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_key TEXT NOT NULL REFERENCES conversations(conversation_key) ON DELETE CASCADE,
  start_sort_key TEXT NOT NULL,
  end_sort_key TEXT NOT NULL,
  start_message_id TEXT,
  end_message_id TEXT,
  includes_beginning INTEGER NOT NULL DEFAULT 0,
  source_kind TEXT NOT NULL,
  observed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_coverage_conv_range
  ON coverage_intervals(conversation_key, start_sort_key, end_sort_key);

CREATE TABLE IF NOT EXISTS online_sessions (
  session_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  started_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  ended_at TEXT,
  start_reason TEXT NOT NULL,
  end_reason TEXT,
  had_decode_gap INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_online_sessions_platform_time
  ON online_sessions(platform, started_at, ended_at);

CREATE TABLE IF NOT EXISTS owner_activities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  platform TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  target_message_id TEXT NOT NULL,
  activity_type TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(platform, conversation_key, target_message_id, activity_type)
);

CREATE INDEX IF NOT EXISTS idx_owner_activities_lookup
  ON owner_activities(platform, conversation_key, target_message_id);

CREATE TABLE IF NOT EXISTS self_guild_roles (
  platform TEXT NOT NULL,
  space_id TEXT NOT NULL,
  role_ids_json TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, space_id)
);

CREATE TABLE IF NOT EXISTS space_roles (
  platform TEXT NOT NULL,
  space_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  name TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, space_id, role_id)
);

CREATE INDEX IF NOT EXISTS idx_space_roles_space
  ON space_roles(platform, space_id);

CREATE TABLE IF NOT EXISTS user_directory (
  platform TEXT NOT NULL,
  user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  is_self INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, user_id)
);

CREATE INDEX IF NOT EXISTS idx_user_directory_self
  ON user_directory(platform, is_self) WHERE is_self = 1;

CREATE TABLE IF NOT EXISTS message_attachments (
  platform TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  attachment_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT,
  declared_size INTEGER,
  local_path TEXT,
  sha256 TEXT,
  downloaded_bytes INTEGER,
  download_status TEXT NOT NULL DEFAULT 'pending',
  downloaded_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (platform, conversation_key, message_id, attachment_id)
);

CREATE INDEX IF NOT EXISTS idx_message_attachments_status_ts
  ON message_attachments(download_status, downloaded_at);

CREATE TABLE IF NOT EXISTS cle_courses (
  course_id TEXT PRIMARY KEY,
  course_code TEXT NOT NULL,
  course_name TEXT NOT NULL,
  term_id TEXT,
  term_name TEXT,
  term_start_date TEXT,
  term_end_date TEXT,
  ultra_status TEXT NOT NULL DEFAULT 'ULTRA',
  is_available INTEGER NOT NULL DEFAULT 1,
  is_closed INTEGER NOT NULL DEFAULT 0,
  cle_url TEXT,
  last_synced_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cle_courses_term
  ON cle_courses(term_id, is_available);
CREATE INDEX IF NOT EXISTS idx_cle_courses_code
  ON cle_courses(course_code);

CREATE TABLE IF NOT EXISTS cle_assignments (
  course_id TEXT NOT NULL REFERENCES cle_courses(course_id) ON DELETE CASCADE,
  content_id TEXT NOT NULL,
  column_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  content_handler TEXT,
  due_date TEXT,
  submission_status TEXT NOT NULL DEFAULT 'unknown',
  submitted_at TEXT,
  score REAL,
  possible_points REAL,
  cle_url TEXT,
  modified_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (course_id, content_id)
);

CREATE INDEX IF NOT EXISTS idx_cle_assignments_status_due
  ON cle_assignments(submission_status, due_date);
CREATE INDEX IF NOT EXISTS idx_cle_assignments_column
  ON cle_assignments(course_id, column_id);

CREATE TABLE IF NOT EXISTS cle_attachment_sync (
  attachment_key TEXT PRIMARY KEY,
  course_id TEXT NOT NULL,
  content_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT,
  source_path TEXT NOT NULL,
  modified_key TEXT NOT NULL DEFAULT '',
  file_size INTEGER,
  local_path TEXT,
  sha256 TEXT,
  download_status TEXT NOT NULL DEFAULT 'downloaded',
  downloaded_at TEXT,
  purged_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cle_attachment_sync_course_content
  ON cle_attachment_sync(course_id, content_id);
CREATE INDEX IF NOT EXISTS idx_cle_attachment_sync_status_dl
  ON cle_attachment_sync(download_status, downloaded_at);
`;

const SEARCH_DISCLAIMER =
  'ローカル DB に受動記録済みのメッセージのみが検索対象です。未閲覧チャンネルや監視オフライン期間のメッセージは含まれない可能性があります。';

interface DbMessageJoinedRow {
  platform: string;
  conversation_key: string;
  message_id: string;
  sort_key: string;
  is_snowflake: number;
  source: string;
  capture_origin: string;
  author_id: string | null;
  author_name: string;
  author_is_bot: number;
  is_self: number;
  mentions_self: number;
  mentioned_user_ids_json: string;
  mentions_text?: string;
  content: string;
  content_known: number;
  reference_type: string | null;
  reply_to_message_id: string | null;
  reply_to_channel_id: string | null;
  reply_to_guild_id: string | null;
  reply_to_author_id: string | null;
  reply_to_author_name: string | null;
  reply_to_content_preview: string | null;
  forwards_json: string;
  attachments_json: string;
  embed_count: number;
  embeds_json: string;
  timestamp: string | null;
  edited_timestamp: string | null;
  edit_count: number;
  is_deleted: number;
  deleted_at: string | null;
  captured_at: string;
  updated_at: string;
  jump_url: string | null;
  // conversations 結合列
  scope: string;
  space_id: string | null;
  space_name: string | null;
  channel_id: string;
  channel_name: string | null;
  parent_channel_id: string | null;
  // 検索時のみ
  rank_score?: number | null;
  content_snippet?: string | null;
}

function safeJsonParseArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function normalizeCrawlPolicy(raw: unknown): CrawlPolicy {
  return raw === 'priority' || raw === 'excluded' ? raw : 'default';
}

function decodeTriStateBool(raw: unknown): boolean | null {
  if (raw === 1 || raw === true) return true;
  if (raw === 0 || raw === false) return false;
  return null;
}

function pickNewerSnowflake(a: string | null | undefined, b: string | null | undefined): string | null {
  const validA = isSnowflakeId(a) ? a : null;
  const validB = isSnowflakeId(b) ? b : null;
  if (validA && validB) {
    return snowflakeToSortKey(validA) >= snowflakeToSortKey(validB) ? validA : validB;
  }
  return validA ?? validB ?? null;
}

function flattenForwardsText(forwards: readonly ForwardSnapshot[]): string {
  if (forwards.length === 0) return '';
  const parts: string[] = [];
  for (const fwd of forwards) {
    if (fwd.content.trim()) parts.push(fwd.content.trim());
    for (const emb of fwd.embeds) {
      if (emb.title) parts.push(emb.title);
      if (emb.description) parts.push(emb.description);
    }
    for (const att of fwd.attachments) {
      parts.push(att.filename);
      if (att.description) parts.push(att.description);
    }
  }
  return parts.join('\n');
}

function flattenAttachmentsText(attachments: readonly AttachmentMeta[]): string {
  if (attachments.length === 0) return '';
  const parts: string[] = [];
  for (const att of attachments) {
    parts.push(att.filename);
    if (att.description) parts.push(att.description);
  }
  return parts.join(' ');
}

function flattenEmbedsText(embeds: readonly ForwardEmbedSummary[]): string {
  if (embeds.length === 0) return '';
  const parts: string[] = [];
  for (const emb of embeds) {
    if (emb.title) parts.push(emb.title);
    if (emb.description) parts.push(emb.description);
  }
  return parts.join('\n');
}

function inferCaptureOrigin(event: NormalizedMessageEvent): MessageCaptureOrigin {
  if (event.message.captureOrigin) return event.message.captureOrigin;
  if (event.deliveryMode === 'search' || event.eventType === 'search_result') return 'rest_search';
  if (event.deliveryMode === 'backfill' || event.eventType === 'history_message') return 'rest_history';
  if (event.eventType === 'message_update') return 'ws_update';
  return 'ws_create';
}

function buildDisplayPreview(msg: {
  content: string;
  forwards: ForwardSnapshot[];
  attachments: AttachmentMeta[];
  embedCount: number;
  isDeleted?: boolean;
}): string {
  if (msg.isDeleted) {
    return '[削除済みメッセージ]';
  }
  if (msg.content.trim().length > 0) {
    return safeTruncate(msg.content.trim(), 120);
  }
  if (msg.forwards.length > 0) {
    const first = msg.forwards[0];
    if (first?.content.trim()) {
      return safeTruncate(`[転送] ${first.content.trim()}`, 120);
    }
    return `[転送メッセージ ${msg.forwards.length} 件]`;
  }
  if (msg.attachments.length > 0) {
    return `[添付: ${msg.attachments.map((a) => a.filename).join(', ')}]`;
  }
  if (msg.embedCount > 0) {
    return `[埋め込み ${msg.embedCount} 件]`;
  }
  return '(本文なし)';
}

function computeEffectiveTs(
  timestamp: string | null | undefined,
  capturedAt: string | null | undefined,
): string {
  for (const raw of [timestamp, capturedAt]) {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const ms = Date.parse(raw.trim());
      if (Number.isFinite(ms)) {
        return new Date(ms).toISOString();
      }
    }
  }
  return (typeof timestamp === 'string' && timestamp.trim()) ||
    (typeof capturedAt === 'string' && capturedAt.trim()) ||
    new Date().toISOString();
}

function buildMentionsText(opts: {
  content: string;
  mentionedUserIds: readonly string[];
  mentionedRoleIds?: readonly string[];
  inlineUsers?: readonly MentionedUserRef[];
  userDirectory?: ReadonlyMap<string, UserDirectoryEntry>;
  roleDirectory?: ReadonlyMap<string, string>;
}): string {
  const { userIds: textUserIds, roleIds: textRoleIds } = extractMentionIdsFromText(opts.content);
  const nameMap = new Map<string, string>();
  if (opts.userDirectory) {
    for (const [uid, entry] of opts.userDirectory.entries()) {
      if (isResolvableDisplayName(entry.displayName, uid)) {
        nameMap.set(uid, entry.displayName.trim());
      }
    }
  }
  if (opts.inlineUsers) {
    for (const u of opts.inlineUsers) {
      if (!nameMap.has(u.id) && isResolvableDisplayName(u.displayName, u.id)) {
        nameMap.set(u.id, u.displayName.trim());
      }
    }
  }

  const tokens: string[] = [];
  const seen = new Set<string>();
  const addToken = (val: string | null | undefined): void => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    const formatted = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    const key = formatted.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push(formatted);
    }
  };

  for (const uid of [...textUserIds, ...opts.mentionedUserIds]) {
    if (uid) addToken(nameMap.get(uid));
  }
  for (const rid of [...textRoleIds, ...(opts.mentionedRoleIds ?? [])]) {
    if (rid) addToken(opts.roleDirectory?.get(rid));
  }
  return tokens.join(' ');
}

function buildMultiColumnSnippet(
  candidates: readonly (string | null | undefined)[],
  terms: readonly string[],
): string | null {
  if (terms.length === 0) return null;
  const lowerTerms = terms.map((t) => t.toLowerCase()).filter((t) => t.length > 0);
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim().length === 0) continue;
    const lower = candidate.toLowerCase();
    if (lowerTerms.some((lt) => lower.includes(lt))) {
      return buildLikeSnippet(candidate, terms);
    }
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return buildLikeSnippet(candidate, terms);
    }
  }
  return null;
}

function buildLikeSnippet(text: string, terms: readonly string[]): string | null {
  if (!text || terms.length === 0) return null;
  const lower = text.toLowerCase();
  let firstIdx = -1;
  let matchedTerm = '';
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase());
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) {
      firstIdx = idx;
      matchedTerm = t;
    }
  }
  if (firstIdx < 0) return safeTruncate(text, 120);
  const start = Math.max(0, firstIdx - 30);
  const end = Math.min(text.length, firstIdx + matchedTerm.length + 50);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const slice = text.slice(start, end);
  const relIdx = firstIdx - start;
  const highlighted =
    slice.slice(0, relIdx) +
    `【${slice.slice(relIdx, relIdx + matchedTerm.length)}】` +
    slice.slice(relIdx + matchedTerm.length);
  return `${prefix}${highlighted}${suffix}`;
}

function rowToNormalizedEvent(row: DbMessageJoinedRow): NormalizedMessageEvent {
  const forwards = safeJsonParseArray<ForwardSnapshot>(row.forwards_json);
  const attachments = safeJsonParseArray<AttachmentMeta>(row.attachments_json).map(stripTransientAttachmentUrl);
  const embeds = safeJsonParseArray<ForwardEmbedSummary>(row.embeds_json);
  const mentionedUserIds = safeJsonParseArray<string>(row.mentioned_user_ids_json);
  const scope = (['dm', 'guild', 'group', 'unknown'].includes(row.scope)
    ? row.scope
    : 'unknown') as ConversationScope;

  const replyTo: MessageReplyRef | null = row.reply_to_message_id
    ? {
        messageId: row.reply_to_message_id,
        channelId: row.reply_to_channel_id,
        guildId: row.reply_to_guild_id,
        authorId: row.reply_to_author_id,
        authorName: row.reply_to_author_name,
        contentPreview: row.reply_to_content_preview,
        timestamp: null,
        jumpUrl:
          row.platform === 'discord' && row.reply_to_channel_id
            ? buildDiscordJumpUrl({
                guildId: row.reply_to_guild_id ?? row.space_id,
                scope: row.reply_to_guild_id ? 'guild' : scope,
                channelId: row.reply_to_channel_id,
                messageId: row.reply_to_message_id,
              })
            : null,
      }
    : null;

  const deliveryMode =
    row.capture_origin === 'rest_search'
      ? 'search'
      : row.capture_origin === 'ws_create' || row.capture_origin === 'ws_update'
        ? 'realtime'
        : 'backfill';

  const eventType =
    row.capture_origin === 'rest_search'
      ? 'search_result'
      : row.capture_origin === 'ws_update'
        ? 'message_update'
        : row.capture_origin === 'ws_create'
          ? 'message_create'
          : 'history_message';

  const jumpUrl =
    row.jump_url ??
    (row.platform === 'discord'
      ? buildDiscordJumpUrl({
          guildId: row.space_id,
          scope,
          channelId: row.channel_id,
          messageId: row.message_id,
        })
      : null);

  const body: NormalizedMessageBody = {
    id: row.message_id,
    authorId: row.author_id,
    authorName: row.author_name,
    authorIsBot: row.author_is_bot === 1,
    isSelf: row.is_self === 1,
    mentionsSelf: row.mentions_self === 1,
    mentionedUserIds,
    repliedToUserId: row.reply_to_author_id,
    content: row.content,
    forwards,
    attachments,
    embedCount: row.embed_count,
    timestamp: row.timestamp,
    capturedAt: row.captured_at,
    jumpUrl,
    captureOrigin: row.capture_origin as MessageCaptureOrigin,
    editCount: row.edit_count,
    isDeleted: row.is_deleted === 1,
    deletedAt: row.deleted_at,
    editedTimestamp: row.edited_timestamp,
  };

  if (embeds.length > 0) body.embeds = embeds;
  if (row.reference_type === 'reply' || row.reference_type === 'forward') {
    body.referenceType = row.reference_type as MessageReferenceType;
  }
  if (replyTo) body.replyTo = replyTo;

  return {
    schemaVersion: SCHEMA_VERSION,
    platform: row.platform,
    source: row.source,
    eventType,
    deliveryMode,
    conversationKey: row.conversation_key,
    scope,
    guild: row.space_id ? { id: row.space_id, name: row.space_name } : null,
    channel: {
      id: row.channel_id,
      name: row.channel_name,
      parentId: row.parent_channel_id,
    },
    message: body,
  };
}

interface StoreSchemaCapabilities {
  hasEffectiveTs: boolean;
  hasMentionsText: boolean;
  hasBigramFts: boolean;
  ftsVersion: 1 | 2;
  hasIsArchived: boolean;
  hasConvCrawlPolicy: boolean;
  hasSpaceCrawlPolicy: boolean;
}

export class SqliteHistoryStore {
  readonly dbPath: string;
  readonly readOnly: boolean;
  readonly retentionDays: number;
  private readonly logger?: SafeLogger;
  private db: DatabaseSync | null = null;
  private walMode = false;
  private lastPruneAtMs = 0;
  private schemaCaps: StoreSchemaCapabilities | null = null;

  constructor(opts: SqliteHistoryStoreOptions) {
    this.dbPath = opts.dbPath;
    this.readOnly = Boolean(opts.readOnly);
    this.retentionDays = Math.max(0, Math.floor(opts.retentionDays ?? 0));
    this.logger = opts.logger;
    this.openIfAvailable();
  }

  private openIfAvailable(): DatabaseSync | null {
    if (this.db) return this.db;

    if (this.readOnly) {
      if (this.dbPath !== ':memory:' && !existsSync(this.dbPath)) {
        // 読み取り専用クライアントは DB 未生成時に空ファイルを作らない
        return null;
      }
      try {
        // Windows WAL 運用で -shm 未生成時の SQLITE_READONLY を回避するため、通常オープン直後に query_only=ON を設定
        const db = new DatabaseSync(this.dbPath);
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;');
        const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
        this.walMode = String(modeRow?.journal_mode ?? '').toLowerCase() === 'wal';
        this.db = db;
        this.schemaCaps = this.detectSchemaCapabilities(db);
        return db;
      } catch (err) {
        // OS ファイル権限上 readonly の場合のみ readOnly オプションへフォールバック
        try {
          const db = new DatabaseSync(this.dbPath, { readOnly: true });
          db.exec('PRAGMA busy_timeout = 5000;');
          this.db = db;
          this.schemaCaps = this.detectSchemaCapabilities(db);
          return db;
        } catch (fallbackErr) {
          this.logger?.warn(
            `読み取り専用 SQLite オープン失敗: ${(fallbackErr as Error).message} (${(err as Error).message})`,
          );
          return null;
        }
      }
    }

    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      const modeRow = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined;
      this.walMode = String(modeRow?.journal_mode ?? '').toLowerCase() === 'wal';
    }
    db.exec('PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);
    this.db = db;
    this.ensureSchemaColumns(db);
    this.runSchemaMigrations(db);
    this.schemaCaps = this.detectSchemaCapabilities(db);

    // 起動時に保持期間指定があれば古データ整理を実施
    if (this.retentionDays > 0) {
      this.pruneOlderThanDays(this.retentionDays);
    }
    return db;
  }

  private getTableColumns(db: DatabaseSync, table: string): Set<string> {
    try {
      const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      return new Set(rows.map((r) => r.name));
    } catch {
      return new Set();
    }
  }

  private detectSchemaCapabilities(db: DatabaseSync): StoreSchemaCapabilities {
    const msgCols = this.getTableColumns(db, 'messages');
    const convCols = this.getTableColumns(db, 'conversations');
    const spaceCols = this.getTableColumns(db, 'spaces');
    const ftsCols = this.getTableColumns(db, 'messages_fts');

    let hasBigramFts = false;
    try {
      const row = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages_bigram_fts'")
        .get();
      hasBigramFts = Boolean(row);
    } catch {
      hasBigramFts = false;
    }

    const ftsVersion: 1 | 2 =
      ftsCols.has('mentions_text') &&
      ftsCols.has('reply_to_author_name') &&
      ftsCols.has('reply_to_content_preview')
        ? 2
        : 1;

    return {
      hasEffectiveTs: msgCols.has('effective_ts'),
      hasMentionsText: msgCols.has('mentions_text'),
      hasBigramFts,
      ftsVersion,
      hasIsArchived: convCols.has('is_archived'),
      hasConvCrawlPolicy: convCols.has('crawl_policy'),
      hasSpaceCrawlPolicy: spaceCols.has('crawl_policy'),
    };
  }

  private getSchemaCapabilities(db: DatabaseSync): StoreSchemaCapabilities {
    if (!this.schemaCaps) {
      this.schemaCaps = this.detectSchemaCapabilities(db);
    }
    return this.schemaCaps;
  }

  /**
   * 既存 DB を開いた際に不足カラムを冪等に ALTER TABLE 追加する（読み取り専用モードでは実行しない）。
   */
  private ensureSchemaColumns(db: DatabaseSync): void {
    const addMissingColumns = (
      table: string,
      columns: Array<{ name: string; definition: string }>,
    ): void => {
      const existing = this.getTableColumns(db, table);
      for (const col of columns) {
        if (!existing.has(col.name)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.definition}`);
        }
      }
    };

    addMissingColumns('spaces', [
      { name: 'crawl_policy', definition: "TEXT NOT NULL DEFAULT 'default'" },
    ]);

    addMissingColumns('conversations', [
      { name: 'channel_type', definition: 'INTEGER' },
      { name: 'position', definition: 'INTEGER' },
      { name: 'remote_last_message_id', definition: 'TEXT' },
      { name: 'is_archived', definition: 'INTEGER NOT NULL DEFAULT 0' },
      { name: 'inferred_readable', definition: 'INTEGER' },
      { name: 'crawl_policy', definition: "TEXT NOT NULL DEFAULT 'default'" },
    ]);

    addMissingColumns('messages', [
      { name: 'mentions_text', definition: "TEXT NOT NULL DEFAULT ''" },
      { name: 'effective_ts', definition: 'TEXT' },
    ]);

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_conversations_space_pos ON conversations(platform, space_id, position);
      CREATE INDEX IF NOT EXISTS idx_messages_deleted_effective_sort ON messages(is_deleted, effective_ts DESC, sort_key DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_conv_deleted_effective_sort ON messages(conversation_key, is_deleted, effective_ts, sort_key);
      CREATE INDEX IF NOT EXISTS idx_messages_platform_deleted_effective_sort ON messages(platform, is_deleted, effective_ts DESC, sort_key DESC);
    `);
  }

  private getMetaRaw(db: DatabaseSync, key: string): string | null {
    const row = db.prepare('SELECT value FROM bridge_meta WHERE key = ?').get(key) as
      | { value?: string }
      | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  private setMetaRaw(db: DatabaseSync, key: string, value: string, nowIso: string): void {
    db.prepare(
      `INSERT INTO bridge_meta(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, value, nowIso);
  }

  private runSchemaMigrations(db: DatabaseSync): void {
    const nowIso = new Date().toISOString();

    // 1) user_directory_backfilled_v1
    if (this.getMetaRaw(db, 'user_directory_backfilled_v1') !== '1') {
      this.withTransaction(db, () => {
        db.prepare(
          `INSERT INTO user_directory(platform, user_id, display_name, is_self, updated_at)
           SELECT m.platform, m.author_id,
                  COALESCE(
                    (SELECT m2.author_name FROM messages m2
                     WHERE m2.platform = m.platform AND m2.author_id = m.author_id
                       AND m2.author_name != '(不明な送信者)' AND m2.author_name != ('user:' || m.author_id)
                     ORDER BY m2.updated_at DESC, m2.rowid DESC LIMIT 1),
                    m.author_name
                  ),
                  MAX(m.is_self),
                  MAX(m.updated_at)
           FROM messages m
           WHERE m.author_id IS NOT NULL AND m.author_id != ''
             AND m.author_name != '(不明な送信者)' AND m.author_name != ('user:' || m.author_id)
           GROUP BY m.platform, m.author_id
           ON CONFLICT(platform, user_id) DO UPDATE SET
             is_self = MAX(user_directory.is_self, excluded.is_self)`,
        ).run();

        const selfRows = db
          .prepare("SELECT DISTINCT platform, author_id FROM messages WHERE is_self = 1 AND author_id IS NOT NULL AND author_id != ''")
          .all() as Array<{ platform: string; author_id: string }>;
        for (const sr of selfRows) {
          this.setMetaRaw(db, `self_user_id:${sr.platform}`, sr.author_id, nowIso);
        }

        this.setMetaRaw(db, 'user_directory_backfilled_v1', '1', nowIso);
      });
    }

    // 2) effective_ts_backfilled_v1
    if (this.getMetaRaw(db, 'effective_ts_backfilled_v1') !== '1') {
      this.withTransaction(db, () => {
        db.prepare(
          `UPDATE messages
           SET effective_ts = strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(timestamp, captured_at))
           WHERE effective_ts IS NULL
             AND strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(timestamp, captured_at)) IS NOT NULL`,
        ).run();

        const remaining = db
          .prepare('SELECT rowid, timestamp, captured_at FROM messages WHERE effective_ts IS NULL')
          .all() as Array<{ rowid: number; timestamp: string | null; captured_at: string }>;
        if (remaining.length > 0) {
          const updStmt = db.prepare('UPDATE messages SET effective_ts = ? WHERE rowid = ?');
          for (const r of remaining) {
            updStmt.run(computeEffectiveTs(r.timestamp, r.captured_at), r.rowid);
          }
        }
        this.setMetaRaw(db, 'effective_ts_backfilled_v1', '1', nowIso);
      });
    }

    // 3) messages_fts_schema_version = '2'（mentions_text 更新トリガが旧 FTS5 に触れないよう先に FTS5 を v2 化）
    if (this.getMetaRaw(db, 'messages_fts_schema_version') !== '2') {
      const ftsCols = this.getTableColumns(db, 'messages_fts');
      const auTrigger = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'messages_au'")
        .get() as { sql?: string } | undefined;
      const alreadyV2 =
        ftsCols.has('mentions_text') &&
        ftsCols.has('reply_to_author_name') &&
        ftsCols.has('reply_to_content_preview') &&
        typeof auTrigger?.sql === 'string' &&
        auTrigger.sql.includes('mentions_text');

      if (alreadyV2) {
        this.setMetaRaw(db, 'messages_fts_schema_version', '2', nowIso);
      } else {
        this.withTransaction(db, () => {
          db.exec(`
            DROP TRIGGER IF EXISTS messages_ai;
            DROP TRIGGER IF EXISTS messages_ad;
            DROP TRIGGER IF EXISTS messages_au;
            DROP TABLE IF EXISTS messages_fts;

            CREATE VIRTUAL TABLE messages_fts USING fts5(
              content,
              forwards_text,
              attachments_text,
              embeds_text,
              author_name,
              mentions_text,
              reply_to_author_name,
              reply_to_content_preview,
              content='messages',
              content_rowid='rowid',
              tokenize='trigram'
            );

            CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
              INSERT INTO messages_fts(
                rowid, content, forwards_text, attachments_text, embeds_text, author_name,
                mentions_text, reply_to_author_name, reply_to_content_preview
              )
              VALUES (
                new.rowid, new.content, new.forwards_text, new.attachments_text, new.embeds_text, new.author_name,
                new.mentions_text, new.reply_to_author_name, new.reply_to_content_preview
              );
            END;

            CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
              INSERT INTO messages_fts(
                messages_fts, rowid, content, forwards_text, attachments_text, embeds_text, author_name,
                mentions_text, reply_to_author_name, reply_to_content_preview
              )
              VALUES (
                'delete', old.rowid, old.content, old.forwards_text, old.attachments_text, old.embeds_text, old.author_name,
                old.mentions_text, old.reply_to_author_name, old.reply_to_content_preview
              );
            END;

            CREATE TRIGGER messages_au AFTER UPDATE OF content, forwards_text, attachments_text, embeds_text, author_name, mentions_text, reply_to_author_name, reply_to_content_preview ON messages BEGIN
              INSERT INTO messages_fts(
                messages_fts, rowid, content, forwards_text, attachments_text, embeds_text, author_name,
                mentions_text, reply_to_author_name, reply_to_content_preview
              )
              VALUES (
                'delete', old.rowid, old.content, old.forwards_text, old.attachments_text, old.embeds_text, old.author_name,
                old.mentions_text, old.reply_to_author_name, old.reply_to_content_preview
              );
              INSERT INTO messages_fts(
                rowid, content, forwards_text, attachments_text, embeds_text, author_name,
                mentions_text, reply_to_author_name, reply_to_content_preview
              )
              VALUES (
                new.rowid, new.content, new.forwards_text, new.attachments_text, new.embeds_text, new.author_name,
                new.mentions_text, new.reply_to_author_name, new.reply_to_content_preview
              );
            END;

            INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
          `);
          this.setMetaRaw(db, 'messages_fts_schema_version', '2', nowIso);
        });
      }
    }

    // 4) mentions_text_backfilled_v1（v2 messages_au トリガ経由で messages_fts も同期更新される）
    if (this.getMetaRaw(db, 'mentions_text_backfilled_v1') !== '1') {
      this.withTransaction(db, () => {
        const userDirByPlatform = new Map<string, Map<string, UserDirectoryEntry>>();
        const userRows = db
          .prepare('SELECT platform, user_id, display_name, is_self FROM user_directory')
          .all() as Array<{ platform: string; user_id: string; display_name: string; is_self: number }>;
        for (const ur of userRows) {
          let map = userDirByPlatform.get(ur.platform);
          if (!map) {
            map = new Map();
            userDirByPlatform.set(ur.platform, map);
          }
          map.set(ur.user_id, { displayName: ur.display_name, isSelf: ur.is_self === 1 });
        }

        const roleDirByPlatformSpace = new Map<string, Map<string, string>>();
        const roleRows = db
          .prepare('SELECT platform, space_id, role_id, name FROM space_roles')
          .all() as Array<{ platform: string; space_id: string; role_id: string; name: string }>;
        for (const rr of roleRows) {
          const key = `${rr.platform}:${rr.space_id}`;
          let map = roleDirByPlatformSpace.get(key);
          if (!map) {
            map = new Map();
            roleDirByPlatformSpace.set(key, map);
          }
          map.set(rr.role_id, rr.name);
        }

        const candidateRows = db
          .prepare(
            `SELECT m.rowid, m.platform, m.content, m.mentioned_user_ids_json, m.mentions_text, c.space_id
             FROM messages m
             LEFT JOIN conversations c ON c.conversation_key = m.conversation_key
             WHERE m.content LIKE '%<@%' OR m.mentioned_user_ids_json != '[]'`,
          )
          .all() as Array<{
          rowid: number;
          platform: string;
          content: string;
          mentioned_user_ids_json: string;
          mentions_text: string;
          space_id: string | null;
        }>;

        const updMentions = db.prepare('UPDATE messages SET mentions_text = ? WHERE rowid = ?');
        for (const row of candidateRows) {
          const mentionedUserIds = safeJsonParseArray<string>(row.mentioned_user_ids_json);
          const nextMentionsText = buildMentionsText({
            content: row.content,
            mentionedUserIds,
            userDirectory: userDirByPlatform.get(row.platform),
            roleDirectory: row.space_id ? roleDirByPlatformSpace.get(`${row.platform}:${row.space_id}`) : undefined,
          });
          if (nextMentionsText && nextMentionsText !== row.mentions_text) {
            updMentions.run(nextMentionsText, row.rowid);
          }
        }

        this.setMetaRaw(db, 'mentions_text_backfilled_v1', '1', nowIso);
      });
    }

    // 5) messages_bigram_fts_backfilled_v1（2文字 CJK / 英数高速検索用 bigram FTS5）
    if (this.getMetaRaw(db, 'messages_bigram_fts_backfilled_v1') !== '1') {
      this.withTransaction(db, () => {
        db.exec('DELETE FROM messages_bigram_fts');
        const insStmt = db.prepare('INSERT INTO messages_bigram_fts(rowid, bigram_text) VALUES (?, ?)');
        const rows = db
          .prepare(
            `SELECT rowid, content, forwards_text, attachments_text, embeds_text, author_name,
                    mentions_text, reply_to_author_name, reply_to_content_preview
             FROM messages`,
          )
          .all() as Array<{
          rowid: number;
          content: string;
          forwards_text: string;
          attachments_text: string;
          embeds_text: string;
          author_name: string;
          mentions_text: string;
          reply_to_author_name: string | null;
          reply_to_content_preview: string | null;
        }>;
        for (const r of rows) {
          const bigramText = extractBigramText([
            r.content,
            r.forwards_text,
            r.attachments_text,
            r.embeds_text,
            r.author_name,
            r.mentions_text,
            r.reply_to_author_name,
            r.reply_to_content_preview,
          ]);
          if (bigramText.length > 0) {
            insStmt.run(r.rowid, bigramText);
          }
        }
        this.setMetaRaw(db, 'messages_bigram_fts_backfilled_v1', '1', nowIso);
      });
    }

    // 6) cle_schema_version = '1'（CLE 専用テーブル群を既存 DB にも冪等作成）
    if (this.getMetaRaw(db, 'cle_schema_version') !== '1') {
      this.withTransaction(db, () => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS cle_courses (
            course_id TEXT PRIMARY KEY,
            course_code TEXT NOT NULL,
            course_name TEXT NOT NULL,
            term_id TEXT,
            term_name TEXT,
            term_start_date TEXT,
            term_end_date TEXT,
            ultra_status TEXT NOT NULL DEFAULT 'ULTRA',
            is_available INTEGER NOT NULL DEFAULT 1,
            is_closed INTEGER NOT NULL DEFAULT 0,
            cle_url TEXT,
            last_synced_at TEXT,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_cle_courses_term ON cle_courses(term_id, is_available);
          CREATE INDEX IF NOT EXISTS idx_cle_courses_code ON cle_courses(course_code);

          CREATE TABLE IF NOT EXISTS cle_assignments (
            course_id TEXT NOT NULL REFERENCES cle_courses(course_id) ON DELETE CASCADE,
            content_id TEXT NOT NULL,
            column_id TEXT,
            title TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            content_handler TEXT,
            due_date TEXT,
            submission_status TEXT NOT NULL DEFAULT 'unknown',
            submitted_at TEXT,
            score REAL,
            possible_points REAL,
            cle_url TEXT,
            modified_at TEXT,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (course_id, content_id)
          );
          CREATE INDEX IF NOT EXISTS idx_cle_assignments_status_due ON cle_assignments(submission_status, due_date);
          CREATE INDEX IF NOT EXISTS idx_cle_assignments_column ON cle_assignments(course_id, column_id);

          CREATE TABLE IF NOT EXISTS cle_attachment_sync (
            attachment_key TEXT PRIMARY KEY,
            course_id TEXT NOT NULL,
            content_id TEXT,
            filename TEXT NOT NULL,
            mime_type TEXT,
            source_path TEXT NOT NULL,
            modified_key TEXT NOT NULL DEFAULT '',
            file_size INTEGER,
            local_path TEXT,
            sha256 TEXT,
            download_status TEXT NOT NULL DEFAULT 'downloaded',
            downloaded_at TEXT,
            purged_at TEXT,
            updated_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_cle_attachment_sync_course_content ON cle_attachment_sync(course_id, content_id);
          CREATE INDEX IF NOT EXISTS idx_cle_attachment_sync_status_dl ON cle_attachment_sync(download_status, downloaded_at);
        `);
        this.setMetaRaw(db, 'cle_schema_version', '1', nowIso);
      });
    }
  }

  private syncBigramFtsInTx(
    db: DatabaseSync,
    rowid: number,
    fields: readonly (string | null | undefined)[],
  ): void {
    const bigramText = extractBigramText(fields);
    db.prepare('DELETE FROM messages_bigram_fts WHERE rowid = ?').run(rowid);
    if (bigramText.length > 0) {
      db.prepare('INSERT INTO messages_bigram_fts(rowid, bigram_text) VALUES (?, ?)').run(rowid, bigramText);
    }
  }

  private requireWritableDb(): DatabaseSync {
    if (this.readOnly) {
      throw new Error('読み取り専用モードの SqliteHistoryStore には書き込めません');
    }
    const db = this.openIfAvailable();
    if (!db) {
      throw new Error('SQLite データベースの初期化に失敗しました');
    }
    return db;
  }

  private withTransaction<T>(db: DatabaseSync, fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ロールバック失敗は無視して元例外を優先
      }
      throw err;
    }
  }

  /**
   * 読み取り専用クライアント向けに、未存在だった DB ファイルが後発作成された場合も再接続する。
   */
  private getReadableDb(): DatabaseSync | null {
    return this.openIfAvailable();
  }

  /**
   * 同一 SQLite ファイル上で v2 制御プレーンテーブルを共存させるための DatabaseSync アクセサ。
   */
  getDatabase(): DatabaseSync {
    if (this.readOnly) {
      const db = this.getReadableDb();
      if (!db) {
        throw new Error('SQLite データベースが初期化されていません');
      }
      return db;
    }
    return this.requireWritableDb();
  }

  getMeta(key: string): string | null {
    const db = this.getReadableDb();
    if (!db) return null;
    const row = db.prepare('SELECT value FROM bridge_meta WHERE key = ?').get(key) as
      | { value?: string }
      | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  setMeta(key: string, value: string, nowIso = new Date().toISOString()): void {
    const db = this.requireWritableDb();
    db.prepare(
      `INSERT INTO bridge_meta(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(key, value, nowIso);
  }

  /**
   * 単一メッセージイベントを UPSERT する。
   */
  upsert(event: NormalizedMessageEvent): void {
    const db = this.requireWritableDb();
    this.withTransaction(db, () => {
      this.upsertEventInTx(db, event);
    });
    this.maybePeriodicPrune();
  }

  /**
   * メッセージ群・削除・カバレッジ観測・セッション・ディレクトリ更新を単一トランザクションで原子的に取り込む。
   */
  ingestBatch(batch: IngestBatchPayload): BatchIngestResult {
    const db = this.requireWritableDb();
    const result: BatchIngestResult = {
      messagesUpserted: 0,
      deletionsApplied: 0,
      coverageUpdated: 0,
      sessionsUpdated: 0,
      directoryUpdated: 0,
      selfRolesUpdated: 0,
    };

    this.withTransaction(db, () => {
      if (batch.directory) {
        result.directoryUpdated += this.upsertDirectoryInTx(db, batch.directory);
      }
      if (Array.isArray(batch.selfRoles)) {
        for (const sr of batch.selfRoles) {
          this.upsertSelfGuildRolesInTx(db, sr);
          result.selfRolesUpdated += 1;
        }
      }
      if (Array.isArray(batch.events)) {
        for (const ev of batch.events) {
          this.upsertEventInTx(db, ev);
          result.messagesUpserted += 1;
        }
      }
      if (Array.isArray(batch.deletions)) {
        for (const del of batch.deletions) {
          result.deletionsApplied += this.applyDeletionInTx(db, del);
        }
      }
      if (Array.isArray(batch.coverageObservations)) {
        for (const obs of batch.coverageObservations) {
          if (this.recordCoverageObservationInTx(db, obs)) {
            result.coverageUpdated += 1;
          }
        }
      }
      if (Array.isArray(batch.sessionEvents)) {
        for (const sess of batch.sessionEvents) {
          this.recordSessionEventInTx(db, sess);
          result.sessionsUpdated += 1;
        }
      }
    });

    this.maybePeriodicPrune();
    return result;
  }

  applyDeletion(del: NormalizedMessageDeleteEvent): number {
    const db = this.requireWritableDb();
    return this.withTransaction(db, () => this.applyDeletionInTx(db, del));
  }

  recordCoverageObservation(obs: CoverageObservation): boolean {
    const db = this.requireWritableDb();
    return this.withTransaction(db, () => this.recordCoverageObservationInTx(db, obs));
  }

  recordSessionEvent(ev: OnlineSessionEvent): void {
    const db = this.requireWritableDb();
    this.withTransaction(db, () => {
      this.recordSessionEventInTx(db, ev);
    });
  }

  /**
   * デーモン再起動時に前回終了し損ねたオープン状態のオンラインセッションを安全に閉じる。
   */
  closeStaleOpenSessions(reason = 'daemon_restarted', at = new Date().toISOString()): number {
    const db = this.requireWritableDb();
    const res = db
      .prepare(
        `UPDATE online_sessions
         SET ended_at = COALESCE(last_seen_at, ?), end_reason = COALESCE(end_reason, ?)
         WHERE ended_at IS NULL`,
      )
      .run(at, reason);
    return Number(res.changes ?? 0);
  }

  upsertDirectory(dir: DirectoryUpdatePayload): number {
    const db = this.requireWritableDb();
    return this.withTransaction(db, () => this.upsertDirectoryInTx(db, dir));
  }

  private upsertSpaceInTx(db: DatabaseSync, platform: string, spaceId: string, name: string | null, nowIso: string): void {
    db.prepare(
      `INSERT INTO spaces(platform, space_id, name, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(platform, space_id) DO UPDATE SET
         name = COALESCE(excluded.name, spaces.name),
         updated_at = excluded.updated_at`,
    ).run(platform, spaceId, name, nowIso);
  }

  private upsertDirectoryInTx(db: DatabaseSync, dir: DirectoryUpdatePayload): number {
    const nowIso = new Date().toISOString();
    let count = 0;

    if (Array.isArray(dir.spaces)) {
      for (const s of dir.spaces) {
        this.upsertSpaceInTx(db, dir.platform, s.id, s.name, nowIso);
        if (s.name) {
          db.prepare(
            `UPDATE conversations SET space_name = ?, updated_at = ?
             WHERE platform = ? AND space_id = ? AND (space_name IS NULL OR space_name != ?)`,
          ).run(s.name, nowIso, dir.platform, s.id, s.name);
        }
        count += 1;
      }
    }

    if (Array.isArray(dir.channels)) {
      const spaceNameStmt = db.prepare('SELECT name FROM spaces WHERE platform = ? AND space_id = ?');
      const convUpsertStmt = db.prepare(
        `INSERT INTO conversations(
           conversation_key, platform, source, scope, space_id, space_name,
           channel_id, channel_name, parent_channel_id,
           channel_type, position, remote_last_message_id, is_archived, inferred_readable,
           id_ordering, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_key) DO UPDATE SET
           scope = CASE WHEN conversations.scope = 'unknown' AND excluded.scope != 'unknown' THEN excluded.scope ELSE conversations.scope END,
           space_id = COALESCE(excluded.space_id, conversations.space_id),
           space_name = COALESCE(excluded.space_name, conversations.space_name),
           channel_name = COALESCE(excluded.channel_name, conversations.channel_name),
           parent_channel_id = COALESCE(excluded.parent_channel_id, conversations.parent_channel_id),
           channel_type = CASE WHEN ? = 1 THEN excluded.channel_type ELSE conversations.channel_type END,
           position = CASE WHEN ? = 1 THEN excluded.position ELSE conversations.position END,
           remote_last_message_id = CASE
             WHEN ? = 1 AND excluded.remote_last_message_id IS NOT NULL THEN (
               CASE
                 WHEN conversations.remote_last_message_id IS NULL THEN excluded.remote_last_message_id
                 WHEN length(excluded.remote_last_message_id) > length(conversations.remote_last_message_id)
                   OR (length(excluded.remote_last_message_id) = length(conversations.remote_last_message_id)
                       AND excluded.remote_last_message_id > conversations.remote_last_message_id)
                 THEN excluded.remote_last_message_id
                 ELSE conversations.remote_last_message_id
               END
             )
             ELSE conversations.remote_last_message_id
           END,
           is_archived = CASE WHEN ? = 1 THEN excluded.is_archived ELSE conversations.is_archived END,
           inferred_readable = CASE WHEN ? = 1 THEN excluded.inferred_readable ELSE conversations.inferred_readable END,
           updated_at = excluded.updated_at`,
      );

      for (const ch of dir.channels) {
        const conversationKey = `${dir.platform}:channel:${ch.id}`;
        let spaceName: string | null = null;
        if (ch.guildId) {
          const sp = spaceNameStmt.get(dir.platform, ch.guildId) as { name?: string | null } | undefined;
          spaceName = sp?.name ?? null;
        }
        const hasChannelType = ch.channelType !== undefined ? 1 : 0;
        const channelTypeVal = ch.channelType ?? null;
        const hasPosition = ch.position !== undefined ? 1 : 0;
        const positionVal = ch.position ?? null;
        const hasLastMessageId = 'lastMessageId' in ch ? 1 : 0;
        const lastMessageIdVal = isSnowflakeId(ch.lastMessageId) ? ch.lastMessageId : null;
        const hasIsArchived = ch.isArchived !== undefined && ch.isArchived !== null ? 1 : 0;
        const isArchivedVal = ch.isArchived ? 1 : 0;
        const hasInferredReadable = ch.inferredReadable !== undefined ? 1 : 0;
        const inferredReadableVal =
          ch.inferredReadable === true ? 1 : ch.inferredReadable === false ? 0 : null;

        convUpsertStmt.run(
          conversationKey,
          dir.platform,
          dir.source,
          ch.scope,
          ch.guildId,
          spaceName,
          ch.id,
          ch.name,
          ch.parentId,
          channelTypeVal,
          positionVal,
          lastMessageIdVal,
          isArchivedVal,
          inferredReadableVal,
          dir.platform === 'discord' ? 'snowflake' : 'timestamp',
          nowIso,
          hasChannelType,
          hasPosition,
          hasLastMessageId,
          hasIsArchived,
          hasInferredReadable,
        );
        count += 1;
      }
    }

    if (Array.isArray(dir.roles)) {
      count += this.upsertSpaceRolesInTx(db, dir.platform, dir.roles, nowIso);
    }

    if (dir.selfUserId) {
      db.prepare(
        `INSERT INTO bridge_meta(key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      ).run(`self_user_id:${dir.platform}`, dir.selfUserId, nowIso);
      db.prepare('UPDATE user_directory SET is_self = 1, updated_at = ? WHERE platform = ? AND user_id = ?').run(
        nowIso,
        dir.platform,
        dir.selfUserId,
      );
      count += 1;
    }

    return count;
  }

  private upsertUserDirectoryInTx(
    db: DatabaseSync,
    platform: string,
    userId: string | null | undefined,
    displayName: string | null | undefined,
    isSelf: boolean,
    nowIso: string,
  ): void {
    if (!userId || !isResolvableDisplayName(displayName, userId)) return;
    db.prepare(
      `INSERT INTO user_directory(platform, user_id, display_name, is_self, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(platform, user_id) DO UPDATE SET
         display_name = excluded.display_name,
         is_self = MAX(user_directory.is_self, excluded.is_self),
         updated_at = excluded.updated_at`,
    ).run(platform, userId, displayName!.trim(), isSelf ? 1 : 0, nowIso);
  }

  private upsertMessageAttachmentsInTx(
    db: DatabaseSync,
    platform: string,
    conversationKey: string,
    messageId: string,
    attachments: readonly AttachmentMeta[],
    nowIso: string,
  ): void {
    if (attachments.length === 0) return;
    const stmt = db.prepare(
      `INSERT INTO message_attachments(
         platform, conversation_key, message_id, attachment_id,
         filename, content_type, declared_size, download_status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
       ON CONFLICT(platform, conversation_key, message_id, attachment_id) DO UPDATE SET
         filename = excluded.filename,
         content_type = COALESCE(excluded.content_type, message_attachments.content_type),
         declared_size = COALESCE(excluded.declared_size, message_attachments.declared_size),
         updated_at = excluded.updated_at`,
    );
    for (const att of attachments) {
      stmt.run(
        platform,
        conversationKey,
        messageId,
        att.id,
        att.filename,
        att.contentType ?? null,
        att.size ?? null,
        nowIso,
      );
    }
  }

  private upsertSpaceRolesInTx(
    db: DatabaseSync,
    platform: string,
    roles: readonly SafeRoleDirectoryItem[],
    nowIso: string,
  ): number {
    let count = 0;
    const stmt = db.prepare(
      `INSERT INTO space_roles(platform, space_id, role_id, name, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(platform, space_id, role_id) DO UPDATE SET
         name = excluded.name,
         updated_at = excluded.updated_at`,
    );
    for (const r of roles) {
      if (!isSnowflakeId(r.id) || !isSnowflakeId(r.guildId) || r.id === r.guildId) continue;
      const cleanName = sanitizeSafeRoleName(r.name, 80);
      if (!cleanName || cleanName === '@everyone') continue;
      stmt.run(platform, r.guildId, r.id, cleanName, nowIso);
      count += 1;
    }
    return count;
  }

  private upsertSelfGuildRolesInTx(db: DatabaseSync, ev: SelfRoleUpdateEvent): void {
    if (!isSnowflakeId(ev.guildId)) return;
    const cleanRoleIds = sanitizeSafeRoleIds(ev.roleIds, ev.guildId);
    const updatedAt = ev.updatedAt || new Date().toISOString();
    db.prepare(
      `INSERT INTO self_guild_roles(platform, space_id, role_ids_json, source, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(platform, space_id) DO UPDATE SET
         role_ids_json = excluded.role_ids_json,
         source = excluded.source,
         updated_at = excluded.updated_at`,
    ).run(ev.platform, ev.guildId, JSON.stringify(cleanRoleIds), ev.source || 'browser-cdp', updatedAt);
  }

  private upsertEventInTx(db: DatabaseSync, event: NormalizedMessageEvent): void {
    const nowIso = new Date().toISOString();
    const m = event.message;
    const msgTs = m.timestamp ?? m.capturedAt;
    const { sortKey, isSnowflake } = buildMessageSortKey(m.id, m.timestamp, m.capturedAt);
    const captureOrigin = inferCaptureOrigin(event);

    if (event.guild) {
      this.upsertSpaceInTx(db, event.platform, event.guild.id, event.guild.name, nowIso);
    }

    let resolvedSpaceName = event.guild?.name ?? null;
    if (event.guild && !resolvedSpaceName) {
      const sp = db
        .prepare('SELECT name FROM spaces WHERE platform = ? AND space_id = ?')
        .get(event.platform, event.guild.id) as { name?: string | null } | undefined;
      resolvedSpaceName = sp?.name ?? null;
    }

    const candidateRemoteLastId = !m.isDeleted && isSnowflake && captureOrigin !== 'ws_delete' ? m.id : null;

    db.prepare(
      `INSERT INTO conversations(
         conversation_key, platform, source, scope, space_id, space_name,
         channel_id, channel_name, parent_channel_id, id_ordering,
         remote_last_message_id,
         earliest_message_id, latest_message_id, last_message_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_key) DO UPDATE SET
         scope = CASE WHEN conversations.scope = 'unknown' AND excluded.scope != 'unknown' THEN excluded.scope ELSE conversations.scope END,
         space_id = COALESCE(excluded.space_id, conversations.space_id),
         space_name = COALESCE(excluded.space_name, conversations.space_name),
         channel_name = COALESCE(excluded.channel_name, conversations.channel_name),
         parent_channel_id = COALESCE(excluded.parent_channel_id, conversations.parent_channel_id),
         remote_last_message_id = CASE
           WHEN excluded.remote_last_message_id IS NULL THEN conversations.remote_last_message_id
           WHEN conversations.remote_last_message_id IS NULL THEN excluded.remote_last_message_id
           WHEN length(excluded.remote_last_message_id) > length(conversations.remote_last_message_id)
             OR (length(excluded.remote_last_message_id) = length(conversations.remote_last_message_id)
                 AND excluded.remote_last_message_id > conversations.remote_last_message_id)
           THEN excluded.remote_last_message_id
           ELSE conversations.remote_last_message_id
         END,
         last_message_at = CASE
           WHEN conversations.last_message_at IS NULL OR excluded.last_message_at >= conversations.last_message_at
           THEN excluded.last_message_at
           ELSE conversations.last_message_at
         END,
         updated_at = excluded.updated_at`,
    ).run(
      event.conversationKey,
      event.platform,
      event.source,
      event.scope,
      event.guild?.id ?? null,
      resolvedSpaceName,
      event.channel.id,
      event.channel.name,
      event.channel.parentId ?? null,
      isSnowflake ? 'snowflake' : 'timestamp',
      candidateRemoteLastId,
      m.id,
      m.id,
      msgTs,
      nowIso,
    );

    // 部分 UPDATE かどうかの厳密判定
    const isPartial = Boolean(m.partialUpdate);
    const pf = m.presentFields;
    const hasContent = pf?.content !== undefined ? pf.content : !isPartial;
    const hasAuthor =
      pf?.author !== undefined
        ? pf.author
        : !isPartial || (m.authorId !== null && m.authorName !== '(不明な送信者)');
    const hasAttachments = pf?.attachments !== undefined ? pf.attachments : !isPartial || m.attachments.length > 0;
    const hasEmbeds = pf?.embeds !== undefined ? pf.embeds : !isPartial || (m.embeds?.length ?? 0) > 0;
    const hasForwards = pf?.forwards !== undefined ? pf.forwards : !isPartial || m.forwards.length > 0;

    const embeds = m.embeds ?? [];
    const persistedAttachments = m.attachments.map(stripTransientAttachmentUrl);
    const forwardsJson = JSON.stringify(m.forwards);
    const forwardsText = flattenForwardsText(m.forwards);
    const attachmentsJson = JSON.stringify(persistedAttachments);
    const attachmentsText = flattenAttachmentsText(persistedAttachments);
    const embedsJson = JSON.stringify(embeds);
    const embedsText = flattenEmbedsText(embeds);
    const mentionedJson = JSON.stringify(m.mentionedUserIds);

    const effectiveReferenceType: string | null =
      m.referenceType ?? (m.forwards.length > 0 ? 'forward' : m.replyTo ? 'reply' : null);

    // ユーザーディレクトリ（送信者・メンション対象・リプライ先）を先行同期し、mentions_text 解決に備える
    this.upsertUserDirectoryInTx(db, event.platform, m.authorId, m.authorName, m.isSelf, nowIso);
    if (m.isSelf && m.authorId) {
      this.setMetaRaw(db, `self_user_id:${event.platform}`, m.authorId, nowIso);
      db.prepare('UPDATE user_directory SET is_self = 1, updated_at = ? WHERE platform = ? AND user_id = ?').run(
        nowIso,
        event.platform,
        m.authorId,
      );
    }
    if (Array.isArray(m.mentionedUsers)) {
      for (const mu of m.mentionedUsers) {
        this.upsertUserDirectoryInTx(db, event.platform, mu.id, mu.displayName, false, nowIso);
      }
    }
    if (m.replyTo?.authorId && m.replyTo?.authorName) {
      this.upsertUserDirectoryInTx(db, event.platform, m.replyTo.authorId, m.replyTo.authorName, false, nowIso);
    }

    const existing = db
      .prepare(
        `SELECT rowid, content, content_known, author_id, author_name, author_is_bot,
                is_self, mentions_self, mentioned_user_ids_json, mentions_text,
                reference_type, reply_to_message_id, reply_to_channel_id, reply_to_guild_id,
                reply_to_author_id, reply_to_author_name, reply_to_content_preview,
                forwards_json, forwards_text, attachments_json, attachments_text,
                embed_count, embeds_json, embeds_text,
                timestamp, captured_at, edited_timestamp, edit_count, is_deleted, deleted_at,
                capture_origin, jump_url
         FROM messages
         WHERE platform = ? AND conversation_key = ? AND message_id = ?`,
      )
      .get(event.platform, event.conversationKey, m.id) as Record<string, unknown> | undefined;

    const resolveMentionsTextForMessage = (
      contentVal: string,
      mentionedIds: readonly string[],
    ): string => {
      const extracted = extractMentionIdsFromText(contentVal);
      const userIds = [...extracted.userIds, ...mentionedIds];
      const roleIds = [...extracted.roleIds, ...(m.mentionedRoleIds ?? [])];
      const userDirectory = userIds.length > 0 ? this.resolveUserDirectory(event.platform, userIds) : undefined;
      const roleDirectory =
        event.guild?.id && roleIds.length > 0
          ? this.resolveRoleNames(event.platform, event.guild.id, [...new Set(roleIds)])
          : undefined;
      return buildMentionsText({
        content: contentVal,
        mentionedUserIds: mentionedIds,
        mentionedRoleIds: m.mentionedRoleIds,
        inlineUsers: m.mentionedUsers,
        userDirectory,
        roleDirectory,
      });
    };

    if (!existing) {
      const safeJumpUrl =
        m.jumpUrl ??
        (event.platform === 'discord'
          ? buildDiscordJumpUrl({
              guildId: event.guild?.id ?? null,
              scope: event.scope,
              channelId: event.channel.id,
              messageId: m.id,
            })
          : null);
      const insertContent = hasContent ? m.content : '';
      const mentionsText = resolveMentionsTextForMessage(insertContent, m.mentionedUserIds);
      const effectiveTs = computeEffectiveTs(m.timestamp, m.capturedAt);

      const ins = db.prepare(
        `INSERT INTO messages(
           platform, conversation_key, message_id, sort_key, is_snowflake,
           source, capture_origin,
           author_id, author_name, author_is_bot, is_self, mentions_self, mentioned_user_ids_json, mentions_text,
           content, content_known,
           reference_type, reply_to_message_id, reply_to_channel_id, reply_to_guild_id,
           reply_to_author_id, reply_to_author_name, reply_to_content_preview,
           forwards_json, forwards_text, attachments_json, attachments_text,
           embed_count, embeds_json, embeds_text,
           timestamp, edited_timestamp, edit_count, is_deleted, deleted_at,
           captured_at, effective_ts, updated_at, jump_url
         ) VALUES (
           ?, ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?, ?, ?, ?, ?,
           ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?
         )`,
      ).run(
        event.platform,
        event.conversationKey,
        m.id,
        sortKey,
        isSnowflake ? 1 : 0,
        event.source,
        captureOrigin,
        m.authorId,
        m.authorName,
        m.authorIsBot ? 1 : 0,
        m.isSelf ? 1 : 0,
        m.mentionsSelf ? 1 : 0,
        mentionedJson,
        mentionsText,
        insertContent,
        hasContent ? 1 : 0,
        effectiveReferenceType,
        m.replyTo?.messageId ?? null,
        m.replyTo?.channelId ?? null,
        m.replyTo?.guildId ?? null,
        m.replyTo?.authorId ?? m.repliedToUserId ?? null,
        m.replyTo?.authorName ?? null,
        m.replyTo?.contentPreview ?? null,
        forwardsJson,
        forwardsText,
        attachmentsJson,
        attachmentsText,
        m.embedCount,
        embedsJson,
        embedsText,
        m.timestamp,
        m.editedTimestamp ?? null,
        m.editedTimestamp ? 1 : 0,
        m.isDeleted ? 1 : 0,
        m.deletedAt ?? null,
        m.capturedAt,
        effectiveTs,
        nowIso,
        safeJumpUrl,
      );

      this.syncBigramFtsInTx(db, Number(ins.lastInsertRowid), [
        insertContent,
        forwardsText,
        attachmentsText,
        embedsText,
        m.authorName,
        mentionsText,
        m.replyTo?.authorName ?? null,
        m.replyTo?.contentPreview ?? null,
      ]);
    } else {
      // 既存行との部分更新セーフマージ（Embed 展開等の content 欠落時に本文・送信者を絶対に破壊しない）
      const prevContent = String(existing.content ?? '');
      const prevContentKnown = Number(existing.content_known ?? 0);
      const nextContent = hasContent ? m.content : prevContent;
      const nextContentKnown = hasContent ? 1 : prevContentKnown;

      const prevAuthorId = (existing.author_id as string | null) ?? null;
      const prevAuthorName = String(existing.author_name ?? '(不明な送信者)');
      const shouldUpdateAuthor =
        hasAuthor && (m.authorId !== null || prevAuthorName === '(不明な送信者)');
      const nextAuthorId = shouldUpdateAuthor ? m.authorId ?? prevAuthorId : prevAuthorId;
      const nextAuthorName = shouldUpdateAuthor ? m.authorName : prevAuthorName;
      const nextAuthorIsBot = shouldUpdateAuthor ? (m.authorIsBot ? 1 : 0) : Number(existing.author_is_bot ?? 0);

      const nextIsSelf = Number(existing.is_self ?? 0) === 1 || m.isSelf ? 1 : 0;
      const nextMentionsSelf =
        hasContent && event.eventType === 'message_update'
          ? m.mentionsSelf
            ? 1
            : Number(existing.mentions_self ?? 0)
          : Number(existing.mentions_self ?? 0) === 1 || m.mentionsSelf
            ? 1
            : 0;
      const nextMentionedJson =
        hasContent && m.mentionedUserIds.length > 0
          ? mentionedJson
          : String(existing.mentioned_user_ids_json ?? '[]');
      const nextMentionedUserIds = safeJsonParseArray<string>(nextMentionedJson);
      const prevMentionsText = String(existing.mentions_text ?? '');
      const computedMentionsText = resolveMentionsTextForMessage(nextContent, nextMentionedUserIds);
      const nextMentionsText = computedMentionsText || (!hasContent ? prevMentionsText : '');

      const nextForwardsJson = hasForwards ? forwardsJson : String(existing.forwards_json ?? '[]');
      const nextForwardsText = hasForwards ? forwardsText : String(existing.forwards_text ?? '');
      const nextAttachmentsJson = hasAttachments ? attachmentsJson : String(existing.attachments_json ?? '[]');
      const nextAttachmentsText = hasAttachments ? attachmentsText : String(existing.attachments_text ?? '');
      const nextEmbedCount = hasEmbeds ? m.embedCount : Number(existing.embed_count ?? 0);
      const nextEmbedsJson = hasEmbeds ? embedsJson : String(existing.embeds_json ?? '[]');
      const nextEmbedsText = hasEmbeds ? embedsText : String(existing.embeds_text ?? '');

      const prevEditedTs = (existing.edited_timestamp as string | null) ?? null;
      const incomingEditedTs = m.editedTimestamp ?? null;
      const nextEditedTs = incomingEditedTs ?? prevEditedTs;
      const editedChanged =
        (incomingEditedTs !== null && incomingEditedTs !== prevEditedTs) ||
        (hasContent && prevContentKnown === 1 && nextContent !== prevContent && event.eventType === 'message_update');
      const nextEditCount = Number(existing.edit_count ?? 0) + (editedChanged ? 1 : 0);

      const nextJumpUrl = m.jumpUrl ?? ((existing.jump_url as string | null) ?? null);
      const nextTimestamp = (existing.timestamp as string | null) ?? m.timestamp;
      const nextCapturedAt = String(existing.captured_at ?? m.capturedAt);
      const nextEffectiveTs = computeEffectiveTs(nextTimestamp, nextCapturedAt);

      const nextReplyToAuthorName =
        m.replyTo?.authorName ?? ((existing.reply_to_author_name as string | null) ?? null);
      const nextReplyToContentPreview =
        m.replyTo?.contentPreview ?? ((existing.reply_to_content_preview as string | null) ?? null);

      // referenced_stub / ws_delete / ws_update 等より完全な取得元を優先
      const prevOrigin = String(existing.capture_origin ?? 'rest_history');
      const nextOrigin =
        prevOrigin === 'ws_delete' || prevOrigin === 'referenced_stub' || prevOrigin === 'migration_v1'
          ? captureOrigin
          : prevOrigin;

      const existingRowid = Number(existing.rowid);
      db.prepare(
        `UPDATE messages SET
           author_id = ?, author_name = ?, author_is_bot = ?,
           is_self = ?, mentions_self = ?, mentioned_user_ids_json = ?, mentions_text = ?,
           content = ?, content_known = ?,
           reference_type = COALESCE(?, reference_type),
           reply_to_message_id = COALESCE(?, reply_to_message_id),
           reply_to_channel_id = COALESCE(?, reply_to_channel_id),
           reply_to_guild_id = COALESCE(?, reply_to_guild_id),
           reply_to_author_id = COALESCE(?, reply_to_author_id),
           reply_to_author_name = COALESCE(?, reply_to_author_name),
           reply_to_content_preview = COALESCE(?, reply_to_content_preview),
           forwards_json = ?, forwards_text = ?,
           attachments_json = ?, attachments_text = ?,
           embed_count = ?, embeds_json = ?, embeds_text = ?,
           timestamp = ?, effective_ts = ?, edited_timestamp = ?, edit_count = ?,
           capture_origin = ?, updated_at = ?, jump_url = ?
         WHERE rowid = ?`,
      ).run(
        nextAuthorId,
        nextAuthorName,
        nextAuthorIsBot,
        nextIsSelf,
        nextMentionsSelf,
        nextMentionedJson,
        nextMentionsText,
        nextContent,
        nextContentKnown,
        effectiveReferenceType,
        m.replyTo?.messageId ?? null,
        m.replyTo?.channelId ?? null,
        m.replyTo?.guildId ?? null,
        m.replyTo?.authorId ?? m.repliedToUserId ?? null,
        m.replyTo?.authorName ?? null,
        m.replyTo?.contentPreview ?? null,
        nextForwardsJson,
        nextForwardsText,
        nextAttachmentsJson,
        nextAttachmentsText,
        nextEmbedCount,
        nextEmbedsJson,
        nextEmbedsText,
        nextTimestamp,
        nextEffectiveTs,
        nextEditedTs,
        nextEditCount,
        nextOrigin,
        nowIso,
        nextJumpUrl,
        existingRowid,
      );

      this.syncBigramFtsInTx(db, existingRowid, [
        nextContent,
        nextForwardsText,
        nextAttachmentsText,
        nextEmbedsText,
        nextAuthorName,
        nextMentionsText,
        nextReplyToAuthorName,
        nextReplyToContentPreview,
      ]);
    }

    if (hasAttachments && persistedAttachments.length > 0) {
      this.upsertMessageAttachmentsInTx(
        db,
        event.platform,
        event.conversationKey,
        m.id,
        persistedAttachments,
        nowIso,
      );
    }

    // 会話の earliest / latest message_id を同期更新
    this.refreshConversationEndpointsInTx(db, event.conversationKey);
  }

  private refreshConversationEndpointsInTx(db: DatabaseSync, conversationKey: string): void {
    const earliest = db
      .prepare('SELECT message_id FROM messages WHERE conversation_key = ? ORDER BY sort_key ASC LIMIT 1')
      .get(conversationKey) as { message_id?: string } | undefined;
    const latest = db
      .prepare(
        `SELECT message_id, COALESCE(effective_ts, timestamp, captured_at) AS ts
         FROM messages WHERE conversation_key = ? AND is_deleted = 0
         ORDER BY sort_key DESC LIMIT 1`,
      )
      .get(conversationKey) as { message_id?: string; ts?: string } | undefined;

    db.prepare(
      `UPDATE conversations
       SET earliest_message_id = COALESCE(?, earliest_message_id),
           latest_message_id = COALESCE(?, latest_message_id),
           last_message_at = COALESCE(?, last_message_at)
       WHERE conversation_key = ?`,
    ).run(earliest?.message_id ?? null, latest?.message_id ?? null, latest?.ts ?? null, conversationKey);
  }

  private applyDeletionInTx(db: DatabaseSync, del: NormalizedMessageDeleteEvent): number {
    const nowIso = new Date().toISOString();
    let affected = 0;

    const convRow = db
      .prepare('SELECT conversation_key, scope, space_id FROM conversations WHERE conversation_key = ?')
      .get(del.conversationKey) as { conversation_key?: string; scope?: string; space_id?: string | null } | undefined;

    for (const msgId of del.messageIds) {
      const upd = db
        .prepare(
          `UPDATE messages
           SET is_deleted = 1, deleted_at = COALESCE(deleted_at, ?), updated_at = ?
           WHERE platform = ? AND conversation_key = ? AND message_id = ?`,
        )
        .run(del.deletedAt, nowIso, del.platform, del.conversationKey, msgId);

      if (Number(upd.changes ?? 0) > 0) {
        affected += 1;
      } else if (convRow) {
        // 既存会話内の未観測メッセージ削除時はトゥームストーン行を記録し文脈欠損を可視化
        const { sortKey, isSnowflake } = buildMessageSortKey(msgId, del.deletedAt, del.deletedAt);
        const jumpUrl =
          del.platform === 'discord'
            ? buildDiscordJumpUrl({
                guildId: del.guildId ?? convRow.space_id ?? null,
                scope: (convRow.scope as ConversationScope) ?? 'unknown',
                channelId: del.channelId,
                messageId: msgId,
              })
            : null;
        const tombstoneEffectiveTs = computeEffectiveTs(null, del.deletedAt);
        const ins = db.prepare(
          `INSERT OR IGNORE INTO messages(
             platform, conversation_key, message_id, sort_key, is_snowflake,
             source, capture_origin, author_id, author_name, author_is_bot,
             is_self, mentions_self, mentioned_user_ids_json, mentions_text,
             content, content_known, forwards_json, forwards_text,
             attachments_json, attachments_text, embed_count, embeds_json, embeds_text,
             timestamp, is_deleted, deleted_at, captured_at, effective_ts, updated_at, jump_url
           ) VALUES (?, ?, ?, ?, ?, ?, 'ws_delete', NULL, '(不明な送信者)', 0, 0, 0, '[]', '', '', 0, '[]', '', '[]', '', 0, '[]', '', NULL, 1, ?, ?, ?, ?, ?)`,
        ).run(
          del.platform,
          del.conversationKey,
          msgId,
          sortKey,
          isSnowflake ? 1 : 0,
          del.source,
          del.deletedAt,
          del.deletedAt,
          tombstoneEffectiveTs,
          nowIso,
          jumpUrl,
        );
        if (Number(ins.changes ?? 0) > 0) {
          this.syncBigramFtsInTx(db, Number(ins.lastInsertRowid), ['(不明な送信者)']);
        }
        affected += 1;
      }
    }

    if (convRow && affected > 0) {
      this.refreshConversationEndpointsInTx(db, del.conversationKey);
    }
    return affected;
  }

  private recordCoverageObservationInTx(db: DatabaseSync, obs: CoverageObservation): boolean {
    const derived = deriveIntervalFromObservation(obs);
    if (!derived) return false;

    // 対象会話行がまだ無ければ最小構成で作成（空チャンネルの REST 観測対応）
    const convExists = db
      .prepare('SELECT 1 FROM conversations WHERE conversation_key = ?')
      .get(obs.conversationKey);
    if (!convExists) {
      const channelId = obs.conversationKey.split(':').pop() ?? obs.conversationKey;
      db.prepare(
        `INSERT INTO conversations(
           conversation_key, platform, source, scope, channel_id, id_ordering, updated_at
         ) VALUES (?, ?, 'browser-cdp', 'unknown', ?, 'snowflake', ?)`,
      ).run(obs.conversationKey, obs.platform, channelId, obs.observedAt);
    }

    const existingRows = db
      .prepare(
        `SELECT start_sort_key, end_sort_key, start_message_id, end_message_id,
                includes_beginning, source_kind, observed_at
         FROM coverage_intervals
         WHERE conversation_key = ?
         ORDER BY start_sort_key ASC`,
      )
      .all(obs.conversationKey) as Array<{
      start_sort_key: string;
      end_sort_key: string;
      start_message_id: string | null;
      end_message_id: string | null;
      includes_beginning: number;
      source_kind: string;
      observed_at: string;
    }>;

    const existingIntervals: RawCoverageInterval[] = existingRows.map((r) => ({
      startSortKey: r.start_sort_key,
      endSortKey: r.end_sort_key,
      startMessageId: r.start_message_id,
      endMessageId: r.end_message_id,
      includesBeginning: r.includes_beginning === 1,
      sourceKind: r.source_kind,
      observedAt: r.observed_at,
    }));

    const merged = mergeCoverageIntervals([...existingIntervals, derived]);

    db.prepare('DELETE FROM coverage_intervals WHERE conversation_key = ?').run(obs.conversationKey);
    const ins = db.prepare(
      `INSERT INTO coverage_intervals(
         conversation_key, start_sort_key, end_sort_key,
         start_message_id, end_message_id, includes_beginning, source_kind, observed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let reachedBeginning = false;
    for (const item of merged) {
      if (item.includesBeginning) reachedBeginning = true;
      ins.run(
        obs.conversationKey,
        item.startSortKey,
        item.endSortKey,
        item.startMessageId,
        item.endMessageId,
        item.includesBeginning ? 1 : 0,
        item.sourceKind,
        item.observedAt,
      );
    }

    if (reachedBeginning) {
      db.prepare('UPDATE conversations SET reached_beginning = 1, updated_at = ? WHERE conversation_key = ?').run(
        obs.observedAt,
        obs.conversationKey,
      );
    }
    return true;
  }

  private recordSessionEventInTx(db: DatabaseSync, ev: OnlineSessionEvent): void {
    if (ev.action === 'start') {
      // 同一プラットフォームの旧オープンセッションがあれば閉じる
      db.prepare(
        `UPDATE online_sessions
         SET ended_at = COALESCE(ended_at, ?), end_reason = COALESCE(end_reason, 'superseded')
         WHERE platform = ? AND session_id != ? AND ended_at IS NULL`,
      ).run(ev.at, ev.platform, ev.sessionId);

      db.prepare(
        `INSERT INTO online_sessions(
           session_id, platform, started_at, last_seen_at, ended_at, start_reason, end_reason, had_decode_gap
         ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_seen_at = excluded.last_seen_at,
           had_decode_gap = MAX(online_sessions.had_decode_gap, excluded.had_decode_gap)`,
      ).run(ev.sessionId, ev.platform, ev.at, ev.at, ev.reason ?? 'ready', ev.hadDecodeGap ? 1 : 0);
      return;
    }

    if (ev.action === 'heartbeat') {
      const upd = db
        .prepare(
          `UPDATE online_sessions
           SET last_seen_at = ?,
               had_decode_gap = CASE WHEN ? = 1 THEN 1 ELSE had_decode_gap END
           WHERE session_id = ?`,
        )
        .run(ev.at, ev.hadDecodeGap ? 1 : 0, ev.sessionId);
      if (Number(upd.changes ?? 0) === 0) {
        db.prepare(
          `INSERT INTO online_sessions(
             session_id, platform, started_at, last_seen_at, ended_at, start_reason, end_reason, had_decode_gap
           ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?)`,
        ).run(ev.sessionId, ev.platform, ev.at, ev.at, ev.reason ?? 'attached_midstream', ev.hadDecodeGap ? 1 : 0);
      }
      return;
    }

    // action === 'end'
    db.prepare(
      `UPDATE online_sessions
       SET last_seen_at = CASE WHEN ? >= last_seen_at THEN ? ELSE last_seen_at END,
           ended_at = COALESCE(ended_at, ?),
           end_reason = COALESCE(end_reason, ?),
           had_decode_gap = CASE WHEN ? = 1 THEN 1 ELSE had_decode_gap END
       WHERE session_id = ?`,
    ).run(ev.at, ev.at, ev.at, ev.reason ?? 'ws_closed', ev.hadDecodeGap ? 1 : 0, ev.sessionId);
  }

  /**
   * 保持している会話一覧を最新更新順で返す。
   */
  listConversations(
    opts: { platform?: string; scope?: ConversationScope; query?: string; limit?: number } = {},
  ): ConversationSummary[] {
    const db = this.getReadableDb();
    if (!db) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (opts.platform) {
      where.push('c.platform = ?');
      params.push(opts.platform);
    }
    if (opts.scope) {
      where.push('c.scope = ?');
      params.push(opts.scope);
    }
    if (opts.query && opts.query.trim().length > 0) {
      const pattern = buildContainsLikePattern(opts.query.trim());
      where.push(
        "(COALESCE(c.space_name, '') LIKE ? ESCAPE '\\' OR COALESCE(c.channel_name, '') LIKE ? ESCAPE '\\' OR c.channel_id LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    params.push(limit);

    const rows = db
      .prepare(
        `SELECT
           c.*,
           (SELECT COUNT(*) FROM messages m WHERE m.conversation_key = c.conversation_key AND m.is_deleted = 0) AS message_count,
           (SELECT MIN(COALESCE(m.timestamp, m.captured_at)) FROM messages m WHERE m.conversation_key = c.conversation_key AND m.is_deleted = 0) AS earliest_message_at,
           (SELECT COUNT(*) FROM coverage_intervals ci WHERE ci.conversation_key = c.conversation_key) AS coverage_interval_count
         FROM conversations c
         ${whereSql}
         ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC
         LIMIT ?`,
      )
      .all(...params) as Array<Record<string, unknown>>;

    const lastMsgStmt = db.prepare(
      `SELECT author_name, content, forwards_json, attachments_json, embed_count, is_deleted,
              COALESCE(timestamp, captured_at) AS ts
       FROM messages
       WHERE conversation_key = ? AND is_deleted = 0
       ORDER BY sort_key DESC
       LIMIT 1`,
    );

    return rows.map((r) => {
      const convKey = String(r.conversation_key);
      const last = lastMsgStmt.get(convKey) as Record<string, unknown> | undefined;
      const lastPreview = last
        ? buildDisplayPreview({
            content: String(last.content ?? ''),
            forwards: safeJsonParseArray<ForwardSnapshot>(last.forwards_json as string),
            attachments: safeJsonParseArray<AttachmentMeta>(last.attachments_json as string),
            embedCount: Number(last.embed_count ?? 0),
            isDeleted: Number(last.is_deleted ?? 0) === 1,
          })
        : '';

      return {
        conversationKey: convKey,
        platform: String(r.platform),
        source: String(r.source),
        scope: String(r.scope) as ConversationScope,
        guild: r.space_id ? { id: String(r.space_id), name: (r.space_name as string | null) ?? null } : null,
        channel: {
          id: String(r.channel_id),
          name: (r.channel_name as string | null) ?? null,
          parentId: (r.parent_channel_id as string | null) ?? null,
        },
        messageCount: Number(r.message_count ?? 0),
        lastMessageAt: String(last?.ts ?? r.last_message_at ?? r.updated_at ?? ''),
        lastAuthorName: last ? String(last.author_name ?? '(不明)') : '(不明)',
        lastPreview,
        reachedBeginning: Number(r.reached_beginning ?? 0) === 1,
        earliestMessageAt: (r.earliest_message_at as string | null) ?? null,
        coverageIntervalCount: Number(r.coverage_interval_count ?? 0),
      };
    });
  }

  /**
   * 指定会話の直近メッセージを古い→新しい順で返す。
   */
  getRecentMessages(
    conversationKey: string,
    optsOrLimit: number | { limit?: number; beforeMessageId?: string; includeDeleted?: boolean } = 20,
  ): NormalizedMessageEvent[] {
    const opts = typeof optsOrLimit === 'number' ? { limit: optsOrLimit } : optsOrLimit;
    return this.getRecentMessagesWithCoverage(conversationKey, opts).messages;
  }

  /**
   * 指定会話の直近メッセージとカバレッジサマリを返す。
   */
  getRecentMessagesWithCoverage(
    conversationKey: string,
    opts: { limit?: number; beforeMessageId?: string; includeDeleted?: boolean } = {},
  ): {
    messages: NormalizedMessageEvent[];
    coverage: {
      reachedBeginning: boolean;
      intervalsCount: number;
      hasGapBeforeOldestReturned: boolean;
      channelJumpUrl: string | null;
    };
  } {
    const db = this.getReadableDb();
    if (!db) {
      return {
        messages: [],
        coverage: {
          reachedBeginning: false,
          intervalsCount: 0,
          hasGapBeforeOldestReturned: true,
          channelJumpUrl: null,
        },
      };
    }

    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
    const includeDeleted = opts.includeDeleted ?? true;
    const where: string[] = ['m.conversation_key = ?'];
    const params: SQLInputValue[] = [conversationKey];

    if (!includeDeleted) {
      where.push('m.is_deleted = 0');
    }

    if (opts.beforeMessageId && opts.beforeMessageId.trim().length > 0) {
      const anchor = db
        .prepare('SELECT sort_key FROM messages WHERE conversation_key = ? AND message_id = ?')
        .get(conversationKey, opts.beforeMessageId.trim()) as { sort_key?: string } | undefined;
      if (anchor?.sort_key) {
        where.push('m.sort_key < ?');
        params.push(anchor.sort_key);
      } else if (isSnowflakeId(opts.beforeMessageId.trim())) {
        where.push('m.sort_key < ?');
        params.push(snowflakeToSortKey(opts.beforeMessageId.trim()));
      }
    }

    params.push(limit);

    const rows = db
      .prepare(
        `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
         FROM messages m
         JOIN conversations c ON c.conversation_key = m.conversation_key
         WHERE ${where.join(' AND ')}
         ORDER BY m.sort_key DESC
         LIMIT ?`,
      )
      .all(...params) as unknown as DbMessageJoinedRow[];

    rows.reverse();
    const messages = this.enrichNormalizedEvents(rows.map(rowToNormalizedEvent));
    const covReport = this.getChannelCoverage(conversationKey);

    let hasGapBeforeOldestReturned = !covReport.reachedBeginning;
    if (rows.length > 0 && !covReport.reachedBeginning) {
      const oldestSortKey = rows[0]!.sort_key;
      const olderExists = db
        .prepare('SELECT 1 FROM messages WHERE conversation_key = ? AND sort_key < ? LIMIT 1')
        .get(conversationKey, oldestSortKey);
      if (olderExists) {
        hasGapBeforeOldestReturned = false;
      }
    }

    return {
      messages,
      coverage: {
        reachedBeginning: covReport.reachedBeginning,
        intervalsCount: covReport.coverageIntervals.length,
        hasGapBeforeOldestReturned,
        channelJumpUrl: covReport.channelJumpUrl,
      },
    };
  }

  /**
   * サーバー横断・DM 横断（将来は他 SNS 横断）の全文検索を実行する。
   * 3文字以上は FTS5 trigram、2文字英数・CJK は bigram FTS5、1文字・記号混在2文字は LIKE で検索し、
   * OR / -除外 / effective_ts インデックス / LIMIT+1 / hybrid ランキングに対応する。
   */
  searchMessages(opts: SearchMessagesOptions = {}): SearchMessagesResult {
    const parsed = parseSearchQuery(opts.query);
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const offset = Math.max(0, Math.min(opts.offset ?? 0, 500));
    const sort = opts.sort ?? 'newest';
    const includeDeleted = Boolean(opts.includeDeleted);
    const includeTotalCount = Boolean(opts.includeTotalCount);

    const afterIso =
      opts.after && opts.after.trim().length > 0
        ? this.parseIsoTimestampSec(opts.after.trim(), 'after').iso
        : undefined;
    const beforeIso =
      opts.before && opts.before.trim().length > 0
        ? this.parseIsoTimestampSec(opts.before.trim(), 'before').iso
        : undefined;

    const db = this.getReadableDb();
    if (!db) {
      return {
        queryMeta: {
          effectiveQuery: parsed.effectiveQuery,
          mode: parsed.mode,
          ftsTerms: parsed.ftsTerms,
          bigramTerms: parsed.bigramTerms,
          likeTerms: parsed.likeTerms,
          excludeTerms: parsed.excludeTerms,
          totalCount: includeTotalCount ? 0 : null,
          totalMatched: includeTotalCount ? 0 : null,
          returnedCount: 0,
          hasMore: false,
        },
        results: [],
        coverageNotice: {
          indexedConversationsCount: 0,
          indexedMessagesCount: 0,
          channelCoverage: null,
          disclaimer: SEARCH_DISCLAIMER,
        },
      };
    }

    const caps = this.getSchemaCapabilities(db);
    const tsExpr = caps.hasEffectiveTs ? 'm.effective_ts' : 'COALESCE(m.timestamp, m.captured_at)';
    const searchableConcat = caps.hasMentionsText
      ? "(m.content || ' ' || m.forwards_text || ' ' || m.attachments_text || ' ' || m.embeds_text || ' ' || m.author_name || ' ' || m.mentions_text || ' ' || COALESCE(m.reply_to_author_name, '') || ' ' || COALESCE(m.reply_to_content_preview, ''))"
      : "(m.content || ' ' || m.forwards_text || ' ' || m.attachments_text || ' ' || m.embeds_text || ' ' || m.author_name || ' ' || COALESCE(m.reply_to_author_name, '') || ' ' || COALESCE(m.reply_to_content_preview, ''))";

    const effectiveClauses: SearchOrClause[] = parsed.orClauses.map((cl) => {
      if (caps.hasBigramFts || cl.bigramTerms.length === 0) return cl;
      const mergedLikeTerms = [...cl.likeTerms, ...cl.bigramTerms];
      return {
        ...cl,
        bigramTerms: [],
        likeTerms: mergedLikeTerms,
        bigramMatchExpression: null,
        likePatterns: mergedLikeTerms.map((t) => buildContainsLikePattern(t)),
      };
    });

    const isPureTrigramOnly =
      effectiveClauses.length > 0 &&
      effectiveClauses.every(
        (c) => c.ftsTerms.length > 0 && c.bigramTerms.length === 0 && c.likeTerms.length === 0,
      );
    const isSingleClauseWithTrigram =
      effectiveClauses.length === 1 && effectiveClauses[0]!.ftsTerms.length > 0;
    const isPureBigramOnly =
      caps.hasBigramFts &&
      effectiveClauses.length > 0 &&
      effectiveClauses.every(
        (c) => c.bigramTerms.length > 0 && c.ftsTerms.length === 0 && c.likeTerms.length === 0,
      );
    const isSingleClauseWithBigramOnly =
      caps.hasBigramFts &&
      effectiveClauses.length === 1 &&
      effectiveClauses[0]!.ftsTerms.length === 0 &&
      effectiveClauses[0]!.bigramTerms.length > 0;

    let joinMode: 'trigram' | 'bigram' | 'none' = 'none';
    if (isPureTrigramOnly || isSingleClauseWithTrigram) {
      joinMode = 'trigram';
    } else if (isPureBigramOnly || isSingleClauseWithBigramOnly) {
      joinMode = 'bigram';
    }

    const needsSpacesJoin = Boolean(opts.crawlPolicy && caps.hasConvCrawlPolicy && caps.hasSpaceCrawlPolicy);
    const spacesJoinSql = needsSpacesJoin
      ? "LEFT JOIN spaces s ON s.platform = c.platform AND s.space_id = COALESCE(c.space_id, CASE WHEN c.scope IN ('dm', 'group') THEN '@me' ELSE NULL END)"
      : '';

    const fromSql =
      joinMode === 'trigram'
        ? `FROM messages_fts
           JOIN messages m ON m.rowid = messages_fts.rowid
           JOIN conversations c ON c.conversation_key = m.conversation_key
           ${spacesJoinSql}`
        : joinMode === 'bigram'
          ? `FROM messages_bigram_fts
             JOIN messages m ON m.rowid = messages_bigram_fts.rowid
             JOIN conversations c ON c.conversation_key = m.conversation_key
             ${spacesJoinSql}`
          : `FROM messages m
             JOIN conversations c ON c.conversation_key = m.conversation_key
             ${spacesJoinSql}`;

    const where: string[] = [];
    const params: SQLInputValue[] = [];

    if (joinMode === 'trigram') {
      const matchExpr =
        effectiveClauses.length === 1
          ? effectiveClauses[0]!.ftsMatchExpression!
          : effectiveClauses
              .map((c) => (c.ftsTerms.length > 1 ? `(${c.ftsMatchExpression})` : c.ftsMatchExpression!))
              .join(' OR ');
      where.push('messages_fts MATCH ?');
      params.push(matchExpr);

      if (effectiveClauses.length === 1) {
        const single = effectiveClauses[0]!;
        if (single.bigramMatchExpression) {
          where.push('m.rowid IN (SELECT rowid FROM messages_bigram_fts WHERE messages_bigram_fts MATCH ?)');
          params.push(single.bigramMatchExpression);
        }
        for (const pat of single.likePatterns) {
          where.push(`${searchableConcat} LIKE ? ESCAPE '\\'`);
          params.push(pat);
        }
      }
    } else if (joinMode === 'bigram') {
      const matchExpr =
        effectiveClauses.length === 1
          ? effectiveClauses[0]!.bigramMatchExpression!
          : effectiveClauses
              .map((c) => (c.bigramTerms.length > 1 ? `(${c.bigramMatchExpression})` : c.bigramMatchExpression!))
              .join(' OR ');
      where.push('messages_bigram_fts MATCH ?');
      params.push(matchExpr);

      if (effectiveClauses.length === 1) {
        for (const pat of effectiveClauses[0]!.likePatterns) {
          where.push(`${searchableConcat} LIKE ? ESCAPE '\\'`);
          params.push(pat);
        }
      }
    } else if (effectiveClauses.length > 0) {
      const orParts: string[] = [];
      for (const cl of effectiveClauses) {
        const andParts: string[] = [];
        if (cl.ftsMatchExpression) {
          andParts.push('m.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
          params.push(cl.ftsMatchExpression);
        }
        if (cl.bigramMatchExpression) {
          andParts.push('m.rowid IN (SELECT rowid FROM messages_bigram_fts WHERE messages_bigram_fts MATCH ?)');
          params.push(cl.bigramMatchExpression);
        }
        for (const pat of cl.likePatterns) {
          andParts.push(`${searchableConcat} LIKE ? ESCAPE '\\'`);
          params.push(pat);
        }
        if (andParts.length > 0) {
          orParts.push(andParts.length === 1 ? andParts[0]! : `(${andParts.join(' AND ')})`);
        }
      }
      if (orParts.length > 0) {
        where.push(orParts.length === 1 ? orParts[0]! : `(${orParts.join(' OR ')})`);
      }
    }

    // -term / -"phrase" 除外条件（FTS5 / bigram FTS5 / LIKE へ安全に振分）
    const excludeFtsTerms = parsed.excludeFtsTerms;
    const excludeBigramTerms = caps.hasBigramFts ? parsed.excludeBigramTerms : [];
    const excludeLikeTerms = caps.hasBigramFts
      ? parsed.excludeLikeTerms
      : [...parsed.excludeLikeTerms, ...parsed.excludeBigramTerms];

    if (excludeFtsTerms.length > 0) {
      where.push('m.rowid NOT IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)');
      params.push(excludeFtsTerms.map((t) => quoteFts5Literal(t)).join(' OR '));
    }
    if (excludeBigramTerms.length > 0) {
      where.push('m.rowid NOT IN (SELECT rowid FROM messages_bigram_fts WHERE messages_bigram_fts MATCH ?)');
      params.push(excludeBigramTerms.map((t) => quoteFts5Literal(t)).join(' OR '));
    }
    for (const exLike of excludeLikeTerms) {
      where.push(`${searchableConcat} NOT LIKE ? ESCAPE '\\'`);
      params.push(buildContainsLikePattern(exLike));
    }

    if (!includeDeleted) {
      where.push('m.is_deleted = 0');
    }
    if (opts.platform) {
      where.push('m.platform = ?');
      params.push(opts.platform);
    }
    if (opts.scope) {
      where.push('c.scope = ?');
      params.push(opts.scope);
    }
    if (opts.guildId) {
      where.push('c.space_id = ?');
      params.push(opts.guildId);
    }
    if (opts.guildName && opts.guildName.trim()) {
      where.push("COALESCE(c.space_name, '') LIKE ? ESCAPE '\\'");
      params.push(buildContainsLikePattern(opts.guildName.trim()));
    }
    if (opts.channelId) {
      where.push('c.channel_id = ?');
      params.push(opts.channelId);
    }
    if (opts.channelName && opts.channelName.trim()) {
      where.push("COALESCE(c.channel_name, '') LIKE ? ESCAPE '\\'");
      params.push(buildContainsLikePattern(opts.channelName.trim()));
    }
    if (opts.conversationKey) {
      where.push('m.conversation_key = ?');
      params.push(opts.conversationKey);
    }
    if (opts.authorId) {
      where.push('m.author_id = ?');
      params.push(opts.authorId);
    }
    if (opts.authorName && opts.authorName.trim()) {
      where.push("m.author_name LIKE ? ESCAPE '\\'");
      params.push(buildContainsLikePattern(opts.authorName.trim()));
    }
    if (afterIso) {
      where.push(`${tsExpr} >= ?`);
      params.push(afterIso);
    }
    if (beforeIso) {
      where.push(`${tsExpr} <= ?`);
      params.push(beforeIso);
    }
    if (opts.hasAttachments === true) {
      where.push("m.attachments_json != '[]'");
    } else if (opts.hasAttachments === false) {
      where.push("m.attachments_json = '[]'");
    }
    if (opts.hasForwards === true) {
      where.push("m.forwards_json != '[]'");
    } else if (opts.hasForwards === false) {
      where.push("m.forwards_json = '[]'");
    }
    if (opts.hasUrl === true) {
      where.push(
        "(m.content LIKE '%http://%' ESCAPE '\\' OR m.content LIKE '%https://%' ESCAPE '\\' OR m.forwards_text LIKE '%http://%' ESCAPE '\\' OR m.forwards_text LIKE '%https://%' ESCAPE '\\' OR m.embeds_json LIKE '%http://%' ESCAPE '\\' OR m.embeds_json LIKE '%https://%' ESCAPE '\\')",
      );
    } else if (opts.hasUrl === false) {
      where.push(
        "NOT (m.content LIKE '%http://%' ESCAPE '\\' OR m.content LIKE '%https://%' ESCAPE '\\' OR m.forwards_text LIKE '%http://%' ESCAPE '\\' OR m.forwards_text LIKE '%https://%' ESCAPE '\\' OR m.embeds_json LIKE '%http://%' ESCAPE '\\' OR m.embeds_json LIKE '%https://%' ESCAPE '\\')",
      );
    }
    if (opts.isSelf === true) {
      where.push('m.is_self = 1');
    } else if (opts.isSelf === false) {
      where.push('m.is_self = 0');
    }
    if (opts.mentionsSelf === true) {
      where.push('m.mentions_self = 1');
    } else if (opts.mentionsSelf === false) {
      where.push('m.mentions_self = 0');
    }
    if (opts.authorIsBot === true) {
      where.push('m.author_is_bot = 1');
    } else if (opts.authorIsBot === false) {
      where.push('m.author_is_bot = 0');
    }
    if (opts.isArchived === true) {
      where.push(caps.hasIsArchived ? 'c.is_archived = 1' : '1 = 0');
    } else if (opts.isArchived === false && caps.hasIsArchived) {
      where.push('c.is_archived = 0');
    }
    if (opts.crawlPolicy) {
      const policy = opts.crawlPolicy.trim();
      if (!caps.hasConvCrawlPolicy) {
        if (policy !== 'default') where.push('1 = 0');
      } else if (!caps.hasSpaceCrawlPolicy) {
        if (policy === 'default' || policy === 'priority' || policy === 'excluded') {
          where.push('c.crawl_policy = ?');
          params.push(policy);
        } else {
          where.push('1 = 0');
        }
      } else if (policy === 'excluded') {
        where.push("(c.crawl_policy = 'excluded' OR COALESCE(s.crawl_policy, 'default') = 'excluded')");
      } else if (policy === 'priority') {
        where.push(
          "(c.crawl_policy != 'excluded' AND COALESCE(s.crawl_policy, 'default') != 'excluded' AND (c.crawl_policy = 'priority' OR COALESCE(s.crawl_policy, 'default') = 'priority'))",
        );
      } else if (policy === 'default') {
        where.push("(c.crawl_policy = 'default' AND COALESCE(s.crawl_policy, 'default') = 'default')");
      } else {
        where.push('1 = 0');
      }
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    let totalCount: number | null = null;
    if (includeTotalCount) {
      const countRow = db
        .prepare(`SELECT COUNT(*) AS cnt ${fromSql} ${whereSql}`)
        .get(...params) as { cnt?: number } | undefined;
      totalCount = Number(countRow?.cnt ?? 0);
    }

    const hasRankScore = joinMode === 'trigram' || joinMode === 'bigram';
    const bm25Expr =
      joinMode === 'trigram'
        ? caps.ftsVersion >= 2
          ? 'bm25(messages_fts, 10.0, 6.0, 4.0, 3.0, 2.0, 5.0, 2.0, 3.0)'
          : 'bm25(messages_fts, 10.0, 6.0, 4.0, 3.0, 2.0)'
        : joinMode === 'bigram'
          ? 'bm25(messages_bigram_fts)'
          : 'NULL';

    const decayExpr = `1.0 / (1.0 + MAX(0.0, (unixepoch('now') - COALESCE(unixepoch(${tsExpr}), unixepoch('now'))) / 86400.0) / 30.0)`;
    const rankScoreExpr = hasRankScore
      ? sort === 'hybrid'
        ? `(${bm25Expr}) * (${decayExpr})`
        : bm25Expr
      : 'NULL';
    const snippetExpr =
      joinMode === 'trigram'
        ? "snippet(messages_fts, -1, '【', '】', '…', 24)"
        : 'NULL';

    const selectExtras = `, ${rankScoreExpr} AS rank_score, ${snippetExpr} AS content_snippet`;

    const orderSql =
      (sort === 'relevance' || sort === 'hybrid') && hasRankScore
        ? `ORDER BY rank_score ASC, ${tsExpr} DESC, m.sort_key DESC`
        : sort === 'oldest'
          ? `ORDER BY ${tsExpr} ASC, m.sort_key ASC`
          : `ORDER BY ${tsExpr} DESC, m.sort_key DESC`;

    const rawRows = db
      .prepare(
        `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
         ${selectExtras}
         ${fromSql}
         ${whereSql}
         ${orderSql}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit + 1, offset) as unknown as DbMessageJoinedRow[];

    const hasMore = rawRows.length > limit;
    const rows = hasMore ? rawRows.slice(0, limit) : rawRows;

    const enrichedEvents = this.enrichNormalizedEvents(rows.map(rowToNormalizedEvent));
    const results: SearchMessageHit[] = rows.map((row, idx) => {
      const ev = enrichedEvents[idx]!;
      const ftsSnippet =
        typeof row.content_snippet === 'string' && row.content_snippet.trim().length > 0
          ? row.content_snippet
          : null;
      const snippet =
        ftsSnippet && (parsed.terms.length === 0 || ftsSnippet.includes('【'))
          ? ftsSnippet
          : buildMultiColumnSnippet(
              [
                ev.message.resolvedContent || ev.message.content,
                ev.message.content,
                flattenForwardsText(ev.message.forwards),
                flattenAttachmentsText(ev.message.attachments),
                flattenEmbedsText(ev.message.embeds ?? []),
                row.mentions_text,
                ev.message.replyTo?.contentPreview,
                ev.message.replyTo?.authorName,
                ev.message.authorName,
              ],
              parsed.terms,
            );

      return {
        conversationKey: ev.conversationKey,
        platform: ev.platform,
        scope: ev.scope,
        guild: ev.guild,
        channel: {
          id: ev.channel.id,
          name: ev.channel.name,
          parentId: ev.channel.parentId ?? null,
        },
        message: {
          ...ev.message,
          snippet,
        },
        score: typeof row.rank_score === 'number' ? row.rank_score : null,
      };
    });

    const statsRow = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM conversations) AS conv_cnt,
           (SELECT COUNT(*) FROM messages WHERE is_deleted = 0) AS msg_cnt`,
      )
      .get() as { conv_cnt?: number; msg_cnt?: number } | undefined;

    // 単一チャンネル絞り込み時は詳細なチャンネルカバレッジを自動添付
    let channelCoverage: ChannelCoverageReport | null = null;
    if (opts.conversationKey) {
      channelCoverage = this.getChannelCoverage(opts.conversationKey, {
        after: afterIso,
        before: beforeIso,
      });
    } else if (opts.channelId) {
      const platform = opts.platform ?? 'discord';
      channelCoverage = this.getChannelCoverage(`${platform}:channel:${opts.channelId}`, {
        after: afterIso,
        before: beforeIso,
      });
    }

    return {
      queryMeta: {
        effectiveQuery: parsed.effectiveQuery,
        mode: parsed.mode,
        ftsTerms: parsed.ftsTerms,
        bigramTerms: parsed.bigramTerms,
        likeTerms: parsed.likeTerms,
        excludeTerms: parsed.excludeTerms,
        totalCount,
        totalMatched: totalCount,
        returnedCount: results.length,
        hasMore,
      },
      results,
      coverageNotice: {
        indexedConversationsCount: Number(statsRow?.conv_cnt ?? 0),
        indexedMessagesCount: Number(statsRow?.msg_cnt ?? 0),
        channelCoverage,
        disclaimer: SEARCH_DISCLAIMER,
      },
    };
  }

  /**
   * 指定チャンネルのカバレッジ区間・オンラインセッション・欠損候補を詳細評価して返す。
   */
  getChannelCoverage(
    conversationKey: string,
    opts: { after?: string; before?: string } = {},
  ): ChannelCoverageReport {
    const db = this.getReadableDb();
    const parts = conversationKey.split(':');
    const inferredPlatform = parts[0] || 'discord';
    const inferredChannelId = parts.length >= 3 ? parts.slice(2).join(':') : conversationKey;

    if (!db) {
      const createdAt = isSnowflakeId(inferredChannelId) ? snowflakeToTimestampIso(inferredChannelId) : null;
      return {
        conversationKey,
        platform: inferredPlatform,
        scope: 'unknown',
        guild: null,
        channel: { id: inferredChannelId, name: null, parentId: null },
        reachedBeginning: false,
        messageCount: 0,
        earliestMessageAt: null,
        latestMessageAt: null,
        coverageIntervals: [],
        onlineSessions: [],
        possibleGaps: [{ from: null, to: new Date().toISOString(), reason: 'no_coverage' }],
        channelJumpUrl: null,
        status: 'unstarted',
        channelType: null,
        position: null,
        isArchived: false,
        inferredReadable: null,
        crawlPolicy: 'default',
        remoteLastMessageId: null,
        createdAt,
        oldestJumpUrl: null,
        firstGapJumpUrl: null,
        hasActiveOnlineSession: false,
      };
    }

    const conv = db
      .prepare('SELECT * FROM conversations WHERE conversation_key = ?')
      .get(conversationKey) as Record<string, unknown> | undefined;

    const platform = conv ? String(conv.platform) : inferredPlatform;
    const scope = (conv ? String(conv.scope) : 'unknown') as ConversationScope;
    const spaceId = (conv?.space_id as string | null) ?? null;
    const spaceName = (conv?.space_name as string | null) ?? null;
    const channelId = conv ? String(conv.channel_id) : inferredChannelId;
    const channelName = (conv?.channel_name as string | null) ?? null;
    const parentChannelId = (conv?.parent_channel_id as string | null) ?? null;
    const reachedBeginning = Number(conv?.reached_beginning ?? 0) === 1;
    const channelType = typeof conv?.channel_type === 'number' ? conv.channel_type : null;
    const position = typeof conv?.position === 'number' ? conv.position : null;
    const isArchived = Number(conv?.is_archived ?? 0) === 1;
    const inferredReadable = decodeTriStateBool(conv?.inferred_readable);
    const channelPolicy = normalizeCrawlPolicy(conv?.crawl_policy);
    const remoteLastMessageId =
      typeof conv?.remote_last_message_id === 'string' && isSnowflakeId(conv.remote_last_message_id)
        ? conv.remote_last_message_id
        : null;

    let spacePolicy: CrawlPolicy = 'default';
    const effectiveSpaceKey = spaceId ?? (scope === 'dm' || scope === 'group' ? '@me' : null);
    if (effectiveSpaceKey) {
      try {
        const spRow = db
          .prepare('SELECT * FROM spaces WHERE platform = ? AND space_id = ?')
          .get(platform, effectiveSpaceKey) as Record<string, unknown> | undefined;
        spacePolicy = normalizeCrawlPolicy(spRow?.crawl_policy);
      } catch {
        // 古い読み取り専用 DB（spaces テーブル未生成）互換
      }
    }

    const msgStats = db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                MIN(COALESCE(timestamp, captured_at)) AS earliest_at,
                MAX(COALESCE(timestamp, captured_at)) AS latest_at,
                MIN(sort_key) AS min_sort_key,
                MAX(sort_key) AS max_sort_key
         FROM messages
         WHERE conversation_key = ? AND is_deleted = 0`,
      )
      .get(conversationKey) as
      | {
          cnt?: number;
          earliest_at?: string | null;
          latest_at?: string | null;
          min_sort_key?: string | null;
          max_sort_key?: string | null;
        }
      | undefined;

    const earliestMsgId =
      msgStats?.min_sort_key && msgStats.min_sort_key.startsWith('sf:')
        ? sortKeyToSnowflake(msgStats.min_sort_key)
        : null;
    const latestMsgId =
      msgStats?.max_sort_key && msgStats.max_sort_key.startsWith('sf:')
        ? sortKeyToSnowflake(msgStats.max_sort_key)
        : null;

    const intervalRows = db
      .prepare(
        `SELECT start_sort_key, end_sort_key, start_message_id, end_message_id,
                includes_beginning, source_kind, observed_at
         FROM coverage_intervals
         WHERE conversation_key = ?
         ORDER BY start_sort_key ASC`,
      )
      .all(conversationKey) as Array<{
      start_sort_key: string;
      end_sort_key: string;
      start_message_id: string | null;
      end_message_id: string | null;
      includes_beginning: number;
      source_kind: string;
      observed_at: string;
    }>;

    const channelIntervals: RawCoverageInterval[] = intervalRows.map((r) => ({
      startSortKey: r.start_sort_key,
      endSortKey: r.end_sort_key,
      startMessageId: r.start_message_id,
      endMessageId: r.end_message_id,
      includesBeginning: r.includes_beginning === 1,
      sourceKind: r.source_kind,
      observedAt: r.observed_at,
    }));

    const sessionWhere: string[] = ['platform = ?'];
    const sessionParams: SQLInputValue[] = [platform];
    if (opts.after) {
      sessionWhere.push('COALESCE(ended_at, last_seen_at) >= ?');
      sessionParams.push(opts.after);
    }
    if (opts.before) {
      sessionWhere.push('started_at <= ?');
      sessionParams.push(opts.before);
    }

    const sessionRows = db
      .prepare(
        `SELECT session_id, platform, started_at, last_seen_at, ended_at, start_reason, end_reason, had_decode_gap
         FROM online_sessions
         WHERE ${sessionWhere.join(' AND ')}
         ORDER BY started_at ASC`,
      )
      .all(...sessionParams) as Array<{
      session_id: string;
      platform: string;
      started_at: string;
      last_seen_at: string;
      ended_at: string | null;
      start_reason: string;
      end_reason: string | null;
      had_decode_gap: number;
    }>;

    const onlineSessions: OnlineSessionRecord[] = sessionRows.map((s) => ({
      sessionId: s.session_id,
      platform: s.platform,
      startedAt: s.started_at,
      lastSeenAt: s.last_seen_at,
      endedAt: s.ended_at,
      startReason: s.start_reason,
      endReason: s.end_reason,
      hadDecodeGap: s.had_decode_gap === 1,
    }));

    const evaluated = evaluateEffectiveCoverage({
      channelIntervals,
      onlineSessions,
      reachedBeginning,
      remoteLastMessageId,
    });

    const messageCount = Number(msgStats?.cnt ?? 0);
    const classified = classifyChannelCoverage({
      channelType,
      channelPolicy,
      spacePolicy,
      reachedBeginning,
      messageCount,
      channelIntervals,
      possibleGaps: evaluated.possibleGaps,
      remoteLastMessageId,
    });

    const jumpUrls = buildCoverageJumpUrls({
      platform,
      guildId: spaceId,
      scope,
      channelId,
      earliestMessageId: earliestMsgId,
      latestMessageId: latestMsgId,
      channelIntervals,
      effectiveIntervals: evaluated.effectiveIntervals,
      possibleGaps: evaluated.possibleGaps,
    });

    const createdAt = isSnowflakeId(channelId)
      ? snowflakeToTimestampIso(channelId)
      : (msgStats?.earliest_at ?? null);

    return {
      conversationKey,
      platform,
      scope,
      guild: spaceId ? { id: spaceId, name: spaceName } : null,
      channel: { id: channelId, name: channelName, parentId: parentChannelId },
      reachedBeginning: classified.reachedBeginning,
      messageCount,
      earliestMessageAt: msgStats?.earliest_at ?? null,
      latestMessageAt: msgStats?.latest_at ?? null,
      coverageIntervals: channelIntervals.map(toCoverageIntervalRecord),
      onlineSessions,
      possibleGaps: evaluated.possibleGaps,
      channelJumpUrl: jumpUrls.channelJumpUrl,
      status: classified.status,
      channelType,
      position,
      isArchived,
      inferredReadable,
      crawlPolicy: classified.effectivePolicy,
      remoteLastMessageId,
      createdAt,
      oldestJumpUrl: jumpUrls.oldestJumpUrl,
      firstGapJumpUrl: jumpUrls.firstGapJumpUrl,
      hasActiveOnlineSession: evaluated.hasActiveOnlineSession,
    };
  }

  /**
   * 指定メッセージの前後文脈・リプライ／転送元参照解決・連続カバレッジ欠損判定・ジャンプ URL を返す。
   */
  getMessageContext(
    conversationKey: string,
    messageId: string,
    opts: {
      before?: number;
      after?: number;
      includeDeleted?: boolean;
      resolveReferences?: boolean;
      guildIdHint?: string | null;
      platformHint?: string;
    } = {},
  ): MessageContextResult {
    const beforeCount = Math.max(0, Math.min(opts.before ?? 10, 50));
    const afterCount = Math.max(0, Math.min(opts.after ?? 10, 50));
    const includeDeleted = opts.includeDeleted ?? true;
    const resolveReferences = opts.resolveReferences ?? true;

    const parts = conversationKey.split(':');
    const inferredPlatform = opts.platformHint ?? (parts[0] || 'discord');
    const inferredChannelId = parts.length >= 3 ? parts.slice(2).join(':') : conversationKey;

    const db = this.getReadableDb();
    if (!db) {
      const fallbackJump =
        inferredPlatform === 'discord'
          ? buildDiscordJumpUrl({
              guildId: opts.guildIdHint ?? null,
              scope: opts.guildIdHint ? 'guild' : 'unknown',
              channelId: inferredChannelId,
              messageId,
            })
          : null;
      return {
        conversationKey,
        messageId,
        guild: opts.guildIdHint ? { id: opts.guildIdHint, name: null } : null,
        channel: { id: inferredChannelId, name: null, parentId: null },
        target: null,
        targetJumpUrl: fallbackJump,
        before: [],
        after: [],
        coverage: {
          targetFound: false,
          beforeComplete: false,
          afterComplete: false,
          hasBeforeGap: true,
          hasAfterGap: true,
          reachedBeginning: false,
          contiguousIntervalContainingTarget: null,
          suggestedJumpUrl: fallbackJump,
          captureHint: fallbackJump
            ? '対象メッセージがローカル DB に未取得です。監視中の Discord タブで suggestedJumpUrl を開くと前後約 50 件が自動的に受動取り込みされます。'
            : null,
        },
      };
    }

    const conv = db
      .prepare('SELECT * FROM conversations WHERE conversation_key = ?')
      .get(conversationKey) as Record<string, unknown> | undefined;

    const platform = conv ? String(conv.platform) : inferredPlatform;
    const scope = (conv ? String(conv.scope) : opts.guildIdHint ? 'guild' : 'unknown') as ConversationScope;
    const spaceId = (conv?.space_id as string | null) ?? opts.guildIdHint ?? null;
    const spaceName = (conv?.space_name as string | null) ?? null;
    const channelId = conv ? String(conv.channel_id) : inferredChannelId;
    const channelName = (conv?.channel_name as string | null) ?? null;
    const parentChannelId = (conv?.parent_channel_id as string | null) ?? null;
    const reachedBeginning = Number(conv?.reached_beginning ?? 0) === 1;

    const targetRow = db
      .prepare(
        `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
         FROM messages m
         JOIN conversations c ON c.conversation_key = m.conversation_key
         WHERE m.conversation_key = ? AND m.message_id = ?`,
      )
      .get(conversationKey, messageId) as unknown as DbMessageJoinedRow | undefined;

    const targetJumpUrl =
      targetRow?.jump_url ??
      (platform === 'discord'
        ? buildDiscordJumpUrl({ guildId: spaceId, scope, channelId, messageId })
        : null);

    if (!targetRow) {
      return {
        conversationKey,
        messageId,
        guild: spaceId ? { id: spaceId, name: spaceName } : null,
        channel: { id: channelId, name: channelName, parentId: parentChannelId },
        target: null,
        targetJumpUrl,
        before: [],
        after: [],
        coverage: {
          targetFound: false,
          beforeComplete: false,
          afterComplete: false,
          hasBeforeGap: true,
          hasAfterGap: true,
          reachedBeginning,
          contiguousIntervalContainingTarget: null,
          suggestedJumpUrl: targetJumpUrl,
          captureHint: targetJumpUrl
            ? '対象メッセージがローカル DB に未取得です。監視中の Discord タブで suggestedJumpUrl を開くと前後約 50 件が自動的に受動取り込みされます。'
            : null,
        },
      };
    }

    const targetEvent = rowToNormalizedEvent(targetRow);
    const deletedClause = includeDeleted ? '' : 'AND m.is_deleted = 0';

    const beforeRows =
      beforeCount > 0
        ? (db
            .prepare(
              `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
               FROM messages m
               JOIN conversations c ON c.conversation_key = m.conversation_key
               WHERE m.conversation_key = ? AND m.sort_key < ? ${deletedClause}
               ORDER BY m.sort_key DESC
               LIMIT ?`,
            )
            .all(conversationKey, targetRow.sort_key, beforeCount) as unknown as DbMessageJoinedRow[])
        : [];
    beforeRows.reverse();

    const afterRows =
      afterCount > 0
        ? (db
            .prepare(
              `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
               FROM messages m
               JOIN conversations c ON c.conversation_key = m.conversation_key
               WHERE m.conversation_key = ? AND m.sort_key > ? ${deletedClause}
               ORDER BY m.sort_key ASC
               LIMIT ?`,
            )
            .all(conversationKey, targetRow.sort_key, afterCount) as unknown as DbMessageJoinedRow[])
        : [];

    // 連続カバレッジ評価（検索結果・referenced_stub 単発のみの場合は前後ギャップありと正確に判定）
    const covReport = this.getChannelCoverage(conversationKey);
    const channelRawIntervals: RawCoverageInterval[] = covReport.coverageIntervals.map((ci) => ({
      startSortKey: ci.startSortKey,
      endSortKey: ci.endSortKey,
      startMessageId: ci.startMessageId,
      endMessageId: ci.endMessageId,
      includesBeginning: ci.includesBeginning,
      sourceKind: ci.sourceKind,
      observedAt: ci.observedAt,
    }));

    const evaluated = evaluateEffectiveCoverage({
      channelIntervals: channelRawIntervals,
      onlineSessions: covReport.onlineSessions,
      reachedBeginning: covReport.reachedBeginning,
    });

    const containingInterval =
      targetRow.is_snowflake === 1
        ? findIntervalContainingSortKey(targetRow.sort_key, evaluated.effectiveIntervals)
        : null;

    let beforeComplete = false;
    let afterComplete = false;
    let hasBeforeGap = true;
    let hasAfterGap = true;

    if (containingInterval) {
      const beforeInside = beforeRows.filter((r) => r.sort_key >= containingInterval.startSortKey);
      const afterInside = afterRows.filter((r) => r.sort_key <= containingInterval.endSortKey);

      beforeComplete =
        beforeCount === 0 ||
        beforeInside.length >= beforeCount ||
        containingInterval.includesBeginning ||
        reachedBeginning;

      const latestEffective = evaluated.effectiveIntervals[evaluated.effectiveIntervals.length - 1];
      const intervalReachesLiveHead =
        evaluated.hasActiveOnlineSession &&
        latestEffective !== undefined &&
        latestEffective.endSortKey === containingInterval.endSortKey;

      afterComplete = afterCount === 0 || afterInside.length >= afterCount || intervalReachesLiveHead;
      hasBeforeGap = !beforeComplete;
      hasAfterGap = !afterComplete;
    } else if (targetRow.is_snowflake === 0) {
      // 非 Snowflake テスト ID 等では取得件数ベースで判定
      beforeComplete = beforeCount === 0 || beforeRows.length >= beforeCount || reachedBeginning;
      afterComplete = afterCount === 0 || afterRows.length >= afterCount;
      hasBeforeGap = !beforeComplete;
      hasAfterGap = !afterComplete;
    }

    const needsJumpCapture = hasBeforeGap || hasAfterGap;
    const suggestedJumpUrl = needsJumpCapture ? targetJumpUrl : null;

    // リプライ先・転送元メッセージの解決
    let resolvedReferences: MessageContextResult['resolvedReferences'];
    if (resolveReferences) {
      let replyTarget: ResolvedReplyReference | null = null;
      if (targetEvent.message.replyTo?.messageId) {
        const ref = targetEvent.message.replyTo;
        const refChannelId = ref.channelId ?? channelId;
        const refConvKey = `${platform}:channel:${refChannelId}`;
        const refRow = db
          .prepare(
            `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
             FROM messages m
             JOIN conversations c ON c.conversation_key = m.conversation_key
             WHERE m.conversation_key = ? AND m.message_id = ?`,
          )
          .get(refConvKey, ref.messageId) as unknown as DbMessageJoinedRow | undefined;

        const refJump =
          refRow?.jump_url ??
          ref.jumpUrl ??
          (platform === 'discord'
            ? buildDiscordJumpUrl({
                guildId: ref.guildId ?? spaceId,
                scope: ref.guildId ? 'guild' : scope,
                channelId: refChannelId,
                messageId: ref.messageId,
              })
            : null);

        replyTarget = {
          foundInLocalDb: Boolean(refRow),
          messageId: ref.messageId,
          conversationKey: refConvKey,
          message: refRow ? rowToNormalizedEvent(refRow) : null,
          jumpUrl: refJump,
        };
      }

      const forwardSources: ResolvedForwardSource[] = [];
      for (const fwd of targetEvent.message.forwards) {
        const srcConvKey = fwd.sourceChannelId ? `${platform}:channel:${fwd.sourceChannelId}` : null;
        let srcRow: DbMessageJoinedRow | undefined;
        let surroundingAvailable = false;

        if (srcConvKey && fwd.sourceMessageId) {
          srcRow = db
            .prepare(
              `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
               FROM messages m
               JOIN conversations c ON c.conversation_key = m.conversation_key
               WHERE m.conversation_key = ? AND m.message_id = ?`,
            )
            .get(srcConvKey, fwd.sourceMessageId) as unknown as DbMessageJoinedRow | undefined;

          if (srcRow && srcRow.is_snowflake === 1) {
            const srcCov = this.getChannelCoverage(srcConvKey);
            const srcEval = evaluateEffectiveCoverage({
              channelIntervals: srcCov.coverageIntervals.map((ci) => ({
                startSortKey: ci.startSortKey,
                endSortKey: ci.endSortKey,
                startMessageId: ci.startMessageId,
                endMessageId: ci.endMessageId,
                includesBeginning: ci.includesBeginning,
                sourceKind: ci.sourceKind,
                observedAt: ci.observedAt,
              })),
              onlineSessions: srcCov.onlineSessions,
              reachedBeginning: srcCov.reachedBeginning,
            });
            surroundingAvailable = findIntervalContainingSortKey(srcRow.sort_key, srcEval.effectiveIntervals) !== null;
          }
        }

        const srcJump =
          fwd.sourceJumpUrl ??
          srcRow?.jump_url ??
          (platform === 'discord' && fwd.sourceChannelId && fwd.sourceMessageId
            ? buildDiscordJumpUrl({
                guildId: fwd.sourceGuildId ?? srcRow?.space_id ?? null,
                scope: fwd.sourceGuildId ? 'guild' : (srcRow?.scope as ConversationScope) ?? 'unknown',
                channelId: fwd.sourceChannelId,
                messageId: fwd.sourceMessageId,
              })
            : null);

        forwardSources.push({
          foundInLocalDb: Boolean(srcRow),
          sourceGuildId: fwd.sourceGuildId,
          sourceChannelId: fwd.sourceChannelId,
          sourceMessageId: fwd.sourceMessageId,
          surroundingAvailable,
          message: srcRow ? rowToNormalizedEvent(srcRow) : null,
          jumpUrl: srcJump,
        });
      }

      if (replyTarget || forwardSources.length > 0) {
        resolvedReferences = {
          ...(replyTarget ? { replyTarget } : {}),
          ...(forwardSources.length > 0 ? { forwardSources } : {}),
        };
      }
    }

    const enrichedBatch = this.enrichNormalizedEvents([
      targetEvent,
      ...beforeRows.map(rowToNormalizedEvent),
      ...afterRows.map(rowToNormalizedEvent),
    ]);
    const enrichedTarget = enrichedBatch[0]!;
    const enrichedBefore = enrichedBatch.slice(1, 1 + beforeRows.length);
    const enrichedAfter = enrichedBatch.slice(1 + beforeRows.length);

    if (resolvedReferences?.replyTarget?.message) {
      resolvedReferences.replyTarget.message =
        this.enrichNormalizedEvents([resolvedReferences.replyTarget.message])[0] ?? null;
    }
    if (resolvedReferences?.forwardSources) {
      for (const fs of resolvedReferences.forwardSources) {
        if (fs.message) {
          fs.message = this.enrichNormalizedEvents([fs.message])[0] ?? null;
        }
      }
    }

    return {
      conversationKey,
      messageId,
      guild: spaceId ? { id: spaceId, name: spaceName } : null,
      channel: { id: channelId, name: channelName, parentId: parentChannelId },
      target: enrichedTarget,
      targetJumpUrl,
      before: enrichedBefore,
      after: enrichedAfter,
      ...(resolvedReferences ? { resolvedReferences } : {}),
      coverage: {
        targetFound: true,
        beforeComplete,
        afterComplete,
        hasBeforeGap,
        hasAfterGap,
        reachedBeginning,
        contiguousIntervalContainingTarget: containingInterval ? extractIntervalBounds(containingInterval) : null,
        suggestedJumpUrl,
        captureHint: suggestedJumpUrl
          ? '対象メッセージの前後文脈がローカル DB に連続取得されていません。監視中の Discord タブで suggestedJumpUrl を開くと前後約 50 件が自動的に受動取り込みされます。'
          : null,
      },
    };
  }

  /**
   * Webhook ペイロードの `recentContext` 用に、今回送る新着メッセージおよび削除済みメッセージを除いた
   * 直近履歴を件数・文字数上限内で組み立てる（メンション解決済み `resolvedContent` 付き）。
   */
  buildRecentContext(
    conversationKey: string,
    excludeMessageIds: ReadonlySet<string>,
    opts: { maxMessages?: number; maxChars?: number; maxPerMessageChars?: number; selfUserIds?: readonly string[] } = {},
  ): OrcaWebhookContextItem[] {
    const db = this.getReadableDb();
    if (!db) return [];

    const maxMessages = Math.max(0, opts.maxMessages ?? 12);
    const maxChars = Math.max(100, opts.maxChars ?? 3000);
    const maxPerMessageChars = Math.max(50, opts.maxPerMessageChars ?? 400);
    if (maxMessages === 0) return [];

    const convRow = db
      .prepare('SELECT platform, space_id FROM conversations WHERE conversation_key = ?')
      .get(conversationKey) as { platform?: string; space_id?: string | null } | undefined;
    const platform = convRow?.platform ?? (conversationKey.split(':')[0] || 'discord');
    const guildId = convRow?.space_id ?? null;

    // excludeMessageIds を考慮して少し多めに新しい方から取得
    const fetchLimit = maxMessages + excludeMessageIds.size + 5;
    const rows = db
      .prepare(
        `SELECT message_id, author_id, author_name, is_self, mentioned_user_ids_json, content,
                forwards_json, attachments_json, embed_count, timestamp, captured_at
         FROM messages
         WHERE conversation_key = ? AND is_deleted = 0
         ORDER BY sort_key DESC
         LIMIT ?`,
      )
      .all(conversationKey, fetchLimit) as Array<Record<string, unknown>>;

    const rawCandidates: Array<{
      id: string;
      authorId: string | null;
      authorName: string;
      isSelf: boolean;
      rawContent: string;
      text: string;
      mentionedUserIds: string[];
      forwardsCount: number;
      attachmentsCount: number;
      timestamp: string;
    }> = [];
    let usedChars = 0;

    for (const row of rows) {
      if (rawCandidates.length >= maxMessages) break;
      const id = String(row.message_id);
      if (excludeMessageIds.has(id)) continue;

      const forwards = safeJsonParseArray<ForwardSnapshot>(row.forwards_json as string);
      const attachments = safeJsonParseArray<AttachmentMeta>(row.attachments_json as string);
      const mentionedUserIds = safeJsonParseArray<string>(row.mentioned_user_ids_json as string);
      const rawContent = String(row.content ?? '');
      const sourceText =
        rawContent.trim().length > 0
          ? rawContent
          : buildDisplayPreview({
              content: rawContent,
              forwards,
              attachments,
              embedCount: Number(row.embed_count ?? 0),
            });
      const text = safeTruncate(sourceText, maxPerMessageChars);
      const authorName = String(row.author_name ?? '(不明な送信者)');
      const cost = text.length + authorName.length;
      if (rawCandidates.length > 0 && usedChars + cost > maxChars) {
        break;
      }
      usedChars += cost;
      rawCandidates.push({
        id,
        authorId: (row.author_id as string | null) ?? null,
        authorName,
        isSelf: Number(row.is_self ?? 0) === 1,
        rawContent: sourceText,
        text,
        mentionedUserIds,
        forwardsCount: forwards.length,
        attachmentsCount: attachments.length,
        timestamp: (row.timestamp as string | null) ?? String(row.captured_at),
      });
    }

    rawCandidates.reverse();

    const allUserIds: string[] = [];
    const allRoleIds: string[] = [];
    for (const c of rawCandidates) {
      const extracted = extractMentionIdsFromText(c.rawContent);
      allUserIds.push(...extracted.userIds, ...c.mentionedUserIds);
      allRoleIds.push(...extracted.roleIds);
    }
    const ctx = this.getMentionResolutionContext(platform, guildId, allUserIds, allRoleIds, opts.selfUserIds);

    return rawCandidates.map((c) => {
      const resolved = resolveMentionsInText({
        content: c.rawContent,
        mentionedUserIds: c.mentionedUserIds,
        userDirectory: ctx.userDirectory,
        roleDirectory: ctx.roleDirectory,
        selfUserIds: ctx.selfUserIds,
        maxResolvedLength: maxPerMessageChars + 200,
      });
      return {
        id: c.id,
        authorId: c.authorId,
        authorName: c.authorName,
        isSelf: c.isSelf,
        content: c.text,
        resolvedContent: resolved.resolvedContent,
        ...(resolved.resolvedMentions ? { resolvedMentions: resolved.resolvedMentions } : {}),
        forwardsCount: c.forwardsCount,
        attachmentsCount: c.attachmentsCount,
        timestamp: c.timestamp,
      };
    });
  }

  /**
   * オーナー自身の反応シグナル（リアクション・メッセージ起点スレッド作成・スレッド内返信）を記録する。
   * 第三者の行動は絶対に記録しない前提で呼び出すこと。
   */
  recordOwnerActivity(activity: {
    platform: string;
    conversationKey: string;
    targetMessageId: string;
    activityType: 'reaction_add' | 'thread_create' | 'thread_reply';
    occurredAt: string;
  }): boolean {
    const db = this.requireWritableDb();
    const nowIso = new Date().toISOString();
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO owner_activities(
           platform, conversation_key, target_message_id, activity_type, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        activity.platform,
        activity.conversationKey,
        activity.targetMessageId,
        activity.activityType,
        activity.occurredAt,
        nowIso,
      );
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 指定メッセージに対するオーナー反応記録が存在するか確認する。
   */
  hasOwnerActivityForMessage(platform: string, conversationKey: string, targetMessageId: string): boolean {
    const db = this.getReadableDb();
    if (!db) return false;
    try {
      const row = db
        .prepare(
          `SELECT 1 FROM owner_activities
           WHERE platform = ? AND conversation_key = ? AND target_message_id = ?
           LIMIT 1`,
        )
        .get(platform, conversationKey, targetMessageId);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  /**
   * 指定会話で記録されたオーナー反応一覧を取得する（beforeDispatch 再検証用）。
   */
  listOwnerActivitiesForConversation(
    platform: string,
    conversationKey: string,
  ): Array<{ targetMessageId: string; activityType: string; occurredAt: string }> {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const rows = db
        .prepare(
          `SELECT target_message_id, activity_type, occurred_at
           FROM owner_activities
           WHERE platform = ? AND conversation_key = ?`,
        )
        .all(platform, conversationKey) as Array<{
        target_message_id: string;
        activity_type: string;
        occurred_at: string;
      }>;
      return rows.map((r) => ({
        targetMessageId: r.target_message_id,
        activityType: r.activity_type,
        occurredAt: r.occurred_at,
      }));
    } catch {
      return [];
    }
  }

  /**
   * 保留メッセージ群の最新状態（削除フラグ・編集後本文・編集時刻・ソートキー）を一括照会する。
   */
  getMessagesStatus(
    conversationKey: string,
    messageIds: readonly string[],
  ): Map<string, { isDeleted: boolean; content: string; editedTimestamp: string | null; sortKey: string }> {
    const result = new Map<
      string,
      { isDeleted: boolean; content: string; editedTimestamp: string | null; sortKey: string }
    >();
    if (messageIds.length === 0) return result;
    const db = this.getReadableDb();
    if (!db) return result;

    const placeholders = messageIds.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT message_id, is_deleted, content, edited_timestamp, sort_key
         FROM messages
         WHERE conversation_key = ? AND message_id IN (${placeholders})`,
      )
      .all(conversationKey, ...messageIds) as Array<{
      message_id: string;
      is_deleted: number;
      content: string;
      edited_timestamp: string | null;
      sort_key: string;
    }>;

    for (const r of rows) {
      result.set(r.message_id, {
        isDeleted: r.is_deleted === 1,
        content: r.content,
        editedTimestamp: r.edited_timestamp,
        sortKey: r.sort_key,
      });
    }
    return result;
  }

  /**
   * 指定会話におけるオーナー自身による最新（最大 sort_key）の発言ソートキーを取得する。
   */
  getLatestSelfMessageSortKey(conversationKey: string, selfUserIds: readonly string[] = []): string | null {
    const db = this.getReadableDb();
    if (!db) return null;

    const params: SQLInputValue[] = [conversationKey];
    let selfCond = 'is_self = 1';
    if (selfUserIds.length > 0) {
      const ph = selfUserIds.map(() => '?').join(', ');
      selfCond = `(is_self = 1 OR author_id IN (${ph}))`;
      params.push(...selfUserIds);
    }

    const row = db
      .prepare(
        `SELECT sort_key FROM messages
         WHERE conversation_key = ? AND is_deleted = 0 AND ${selfCond}
         ORDER BY sort_key DESC
         LIMIT 1`,
      )
      .get(...params) as { sort_key?: string } | undefined;
    return typeof row?.sort_key === 'string' ? row.sort_key : null;
  }

  /**
   * 指定 sort_key 以降（>=）にオーナー自身の発言が存在するか判定する。
   */
  hasSelfMessageAfter(
    conversationKey: string,
    afterSortKey: string,
    selfUserIds: readonly string[] = [],
  ): boolean {
    const latest = this.getLatestSelfMessageSortKey(conversationKey, selfUserIds);
    return latest !== null && latest >= afterSortKey;
  }

  /**
   * メッセージ起点スレッド（conversation_key = '<platform>:channel:<threadMessageId>'）内に
   * オーナー自身の非削除発言が存在するか判定する。
   */
  hasSelfMessageInThread(
    threadMessageId: string,
    platform = 'discord',
    selfUserIds: readonly string[] = [],
  ): boolean {
    const db = this.getReadableDb();
    if (!db) return false;
    const threadConvKey = `${platform}:channel:${threadMessageId}`;
    const params: SQLInputValue[] = [threadConvKey];
    let selfCond = 'is_self = 1';
    if (selfUserIds.length > 0) {
      const ph = selfUserIds.map(() => '?').join(', ');
      selfCond = `(is_self = 1 OR author_id IN (${ph}))`;
      params.push(...selfUserIds);
    }
    const row = db
      .prepare(
        `SELECT 1 FROM messages
         WHERE conversation_key = ? AND is_deleted = 0 AND ${selfCond}
         LIMIT 1`,
      )
      .get(...params);
    return Boolean(row);
  }

  /**
   * スレッド等の conversationKey に対する親チャンネル ID を取得する。
   */
  getParentChannelId(conversationKey: string): string | null {
    const db = this.getReadableDb();
    if (!db) return null;
    const row = db
      .prepare('SELECT parent_channel_id FROM conversations WHERE conversation_key = ?')
      .get(conversationKey) as { parent_channel_id?: string | null } | undefined;
    return typeof row?.parent_channel_id === 'string' && row.parent_channel_id.length > 0
      ? row.parent_channel_id
      : null;
  }

  /**
   * オーナー自身のサーバー別所属ロールを更新する（第三者ロールは一切保存しない）。
   */
  upsertSelfGuildRoles(ev: SelfRoleUpdateEvent): void {
    const db = this.requireWritableDb();
    this.withTransaction(db, () => {
      this.upsertSelfGuildRolesInTx(db, ev);
    });
  }

  /**
   * 指定サーバーで観測済みのオーナー所属ロール一覧を返す。未観測の場合は null を返す。
   */
  getSelfGuildRoles(platform: string, spaceId: string): string[] | null {
    const db = this.getReadableDb();
    if (!db) return null;
    try {
      const row = db
        .prepare('SELECT role_ids_json FROM self_guild_roles WHERE platform = ? AND space_id = ?')
        .get(platform, spaceId) as { role_ids_json?: string } | undefined;
      if (!row || typeof row.role_ids_json !== 'string') return null;
      return safeJsonParseArray<string>(row.role_ids_json);
    } catch {
      return null;
    }
  }

  /**
   * 指定プラットフォームで観測済みの全サーバーのオーナー所属ロールマップを返す。
   */
  getAllSelfGuildRoles(platform = 'discord'): Record<string, string[]> {
    const db = this.getReadableDb();
    const out: Record<string, string[]> = {};
    if (!db) return out;
    try {
      const rows = db
        .prepare('SELECT space_id, role_ids_json FROM self_guild_roles WHERE platform = ?')
        .all(platform) as Array<{ space_id: string; role_ids_json: string }>;
      for (const r of rows) {
        out[r.space_id] = safeJsonParseArray<string>(r.role_ids_json);
      }
    } catch {
      // 古い読み取り専用 DB でテーブル未作成時は空マップを返す
    }
    return out;
  }

  /**
   * 非 PII サーバーロールカタログを更新する。
   */
  upsertSpaceRoles(platform: string, roles: readonly SafeRoleDirectoryItem[]): number {
    if (roles.length === 0) return 0;
    const db = this.requireWritableDb();
    const nowIso = new Date().toISOString();
    return this.withTransaction(db, () => this.upsertSpaceRolesInTx(db, platform, roles, nowIso));
  }

  /**
   * ロール削除イベント（GUILD_ROLE_DELETE）を受けてカタログから削除する。
   */
  deleteSpaceRole(platform: string, spaceId: string, roleId: string): boolean {
    const db = this.requireWritableDb();
    const res = db
      .prepare('DELETE FROM space_roles WHERE platform = ? AND space_id = ? AND role_id = ?')
      .run(platform, spaceId, roleId);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 指定サーバーの観測済みロールカタログ一覧を返す（名前順・ID 順）。
   */
  listSpaceRoles(
    platform: string,
    spaceId: string,
  ): Array<{ roleId: string; name: string; updatedAt: string }> {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const rows = db
        .prepare(
          `SELECT role_id, name, updated_at
           FROM space_roles
           WHERE platform = ? AND space_id = ?
           ORDER BY name ASC, role_id ASC`,
        )
        .all(platform, spaceId) as Array<{ role_id: string; name: string; updated_at: string }>;
      return rows.map((r) => ({
        roleId: r.role_id,
        name: r.name,
        updatedAt: r.updated_at,
      }));
    } catch {
      return [];
    }
  }

  /**
   * 指定ロール ID 群に対する観測済み表示名マップ（roleId -> name）を返す。
   */
  resolveRoleNames(platform: string, spaceId: string, roleIds: readonly string[]): Map<string, string> {
    const map = new Map<string, string>();
    if (roleIds.length === 0) return map;
    const db = this.getReadableDb();
    if (!db) return map;
    try {
      const ph = roleIds.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT role_id, name
           FROM space_roles
           WHERE platform = ? AND space_id = ? AND role_id IN (${ph})`,
        )
        .all(platform, spaceId, ...roleIds) as Array<{ role_id: string; name: string }>;
      for (const r of rows) {
        map.set(r.role_id, r.name);
      }
    } catch {
      // 古い読み取り専用 DB 互換
    }
    return map;
  }

  /**
   * beforeDispatch 再検証用: 指定会話内で sort_key より新しい非削除・非自己・非 Bot 発言の送信者とリプライ先を取得する。
   */
  listNonSelfHumanMessagesAfter(
    conversationKey: string,
    afterSortKey: string,
    selfUserIds: readonly string[] = [],
  ): Array<{
    messageId: string;
    sortKey: string;
    authorId: string;
    replyToMessageId: string | null;
    replyToAuthorId: string | null;
    replyToSortKey: string | null;
  }> {
    const db = this.getReadableDb();
    if (!db) return [];
    const params: SQLInputValue[] = [conversationKey, afterSortKey];
    let selfExcludeSql = 'm.is_self = 0';
    if (selfUserIds.length > 0) {
      const ph = selfUserIds.map(() => '?').join(', ');
      selfExcludeSql = `m.is_self = 0 AND m.author_id NOT IN (${ph})`;
      params.push(...selfUserIds);
    }
    const rows = db
      .prepare(
        `SELECT m.message_id, m.sort_key, m.author_id, m.reply_to_message_id,
                COALESCE(m.reply_to_author_id, t.author_id) AS resolved_reply_to_author_id,
                t.sort_key AS resolved_reply_to_sort_key
         FROM messages m
         LEFT JOIN messages t
           ON t.platform = m.platform
          AND t.conversation_key = COALESCE(
                CASE WHEN m.reply_to_channel_id IS NOT NULL THEN m.platform || ':channel:' || m.reply_to_channel_id ELSE NULL END,
                m.conversation_key
              )
          AND t.message_id = m.reply_to_message_id
         WHERE m.conversation_key = ?
           AND m.sort_key > ?
           AND m.is_deleted = 0
           AND m.author_is_bot = 0
           AND m.author_id IS NOT NULL
           AND ${selfExcludeSql}
         ORDER BY m.sort_key ASC`,
      )
      .all(...params) as Array<{
      message_id: string;
      sort_key: string;
      author_id: string;
      reply_to_message_id: string | null;
      resolved_reply_to_author_id: string | null;
      resolved_reply_to_sort_key: string | null;
    }>;
    return rows.map((r) => ({
      messageId: r.message_id,
      sortKey: r.sort_key,
      authorId: r.author_id,
      replyToMessageId: r.reply_to_message_id,
      replyToAuthorId: r.resolved_reply_to_author_id,
      replyToSortKey: r.resolved_reply_to_sort_key,
    }));
  }

  /**
   * beforeDispatch 再検証用: 起点スレッド内の非削除・非自己・非 Bot 発言者 ID 一覧を取得する。
   */
  listNonSelfHumanAuthorsInThread(
    threadMessageId: string,
    platform = 'discord',
    selfUserIds: readonly string[] = [],
  ): string[] {
    const db = this.getReadableDb();
    if (!db) return [];
    const threadConvKey = `${platform}:channel:${threadMessageId}`;
    const params: SQLInputValue[] = [threadConvKey];
    let selfExcludeSql = 'is_self = 0';
    if (selfUserIds.length > 0) {
      const ph = selfUserIds.map(() => '?').join(', ');
      selfExcludeSql = `is_self = 0 AND author_id NOT IN (${ph})`;
      params.push(...selfUserIds);
    }
    const rows = db
      .prepare(
        `SELECT DISTINCT author_id
         FROM messages
         WHERE conversation_key = ?
           AND is_deleted = 0
           AND author_is_bot = 0
           AND author_id IS NOT NULL
           AND ${selfExcludeSql}`,
      )
      .all(...params) as Array<{ author_id: string }>;
    return rows.map((r) => r.author_id);
  }

  /**
   * 観測済みサーバー（スペース）の一覧・チャンネル数・メッセージ数・オプトイン状態を返す。
   */
  listSpaces(
    opts: {
      platform?: string;
      query?: string;
      allowedGuildIds?: readonly string[];
      mentionGuildMode?: MentionGuildMode;
    } = {},
  ): SpaceSummary[] {
    const db = this.getReadableDb();
    if (!db) return [];

    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (opts.platform) {
      where.push('ds.platform = ?');
      params.push(opts.platform);
    }
    if (opts.query && opts.query.trim().length > 0) {
      const pat = buildContainsLikePattern(opts.query.trim());
      where.push("(COALESCE(ds.name, '') LIKE ? ESCAPE '\\' OR ds.space_id LIKE ? ESCAPE '\\')");
      params.push(pat, pat);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const rows = db
      .prepare(
        `WITH all_spaces AS (
           SELECT platform, space_id, name FROM spaces
           UNION
           SELECT DISTINCT platform, space_id, space_name AS name
           FROM conversations
           WHERE space_id IS NOT NULL AND space_id != ''
         ),
         dedup_spaces AS (
           SELECT platform, space_id, MAX(name) AS name
           FROM all_spaces
           GROUP BY platform, space_id
         )
         SELECT
           ds.platform,
           ds.space_id,
           ds.name,
           COUNT(DISTINCT c.conversation_key) AS channel_count,
           COALESCE((
             SELECT COUNT(*)
             FROM messages m
             JOIN conversations c2 ON c2.conversation_key = m.conversation_key
             WHERE c2.platform = ds.platform AND c2.space_id = ds.space_id AND m.is_deleted = 0
           ), 0) AS message_count,
           MAX(c.last_message_at) AS last_message_at
         FROM dedup_spaces ds
         LEFT JOIN conversations c
           ON c.platform = ds.platform AND c.space_id = ds.space_id
         ${whereSql}
         GROUP BY ds.platform, ds.space_id
         ORDER BY COALESCE(MAX(c.last_message_at), '') DESC, ds.space_id ASC`,
      )
      .all(...params) as Array<{
      platform: string;
      space_id: string;
      name: string | null;
      channel_count: number;
      message_count: number;
      last_message_at: string | null;
    }>;

    const selfRoleCountMap = new Map<string, number>();
    try {
      const srRows = db
        .prepare('SELECT platform, space_id, role_ids_json FROM self_guild_roles')
        .all() as Array<{ platform: string; space_id: string; role_ids_json: string }>;
      for (const sr of srRows) {
        selfRoleCountMap.set(
          `${sr.platform}:${sr.space_id}`,
          safeJsonParseArray<string>(sr.role_ids_json).length,
        );
      }
    } catch {
      // 古い読み取り専用 DB 互換
    }

    const allowedSet = new Set(opts.allowedGuildIds ?? []);
    const mode = opts.mentionGuildMode ?? 'allowlist';

    return rows.map((r) => ({
      platform: r.platform,
      spaceId: r.space_id,
      name: r.name ?? null,
      channelCount: Number(r.channel_count ?? 0),
      messageCount: Number(r.message_count ?? 0),
      lastMessageAt: r.last_message_at ?? null,
      mentionOptedIn: mode === 'all' || allowedSet.has(r.space_id),
      selfRoleCount: selfRoleCountMap.get(`${r.platform}:${r.space_id}`) ?? 0,
    }));
  }

  /**
   * 指定日数より古いメッセージを削除（DB_RETENTION_DAYS > 0 時）。
   */
  pruneOlderThanDays(days: number, nowMs = Date.now()): number {
    if (days <= 0 || this.readOnly) return 0;
    const db = this.requireWritableDb();
    const cutoffIso = new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString();
    return this.withTransaction(db, () => {
      const res = db
        .prepare('DELETE FROM messages WHERE COALESCE(effective_ts, timestamp, captured_at) < ?')
        .run(cutoffIso);
      const deleted = Number(res.changes ?? 0);
      if (deleted > 0) {
        // パージした古い区間は先頭到達保証が崩れるため安全側へ倒す
        db.prepare('UPDATE conversations SET reached_beginning = 0').run();
        db.prepare('UPDATE coverage_intervals SET includes_beginning = 0').run();
      }
      return deleted;
    });
  }

  private maybePeriodicPrune(): void {
    if (this.retentionDays <= 0 || this.readOnly) return;
    const now = Date.now();
    // 1時間に1回まで自動パージを実行
    if (now - this.lastPruneAtMs < 60 * 60 * 1000) return;
    this.lastPruneAtMs = now;
    try {
      const pruned = this.pruneOlderThanDays(this.retentionDays, now);
      if (pruned > 0) {
        this.logger?.info(`保持期間 (${this.retentionDays}日) 超過メッセージ ${pruned} 件を自動パージしました`);
      }
    } catch (err) {
      this.logger?.warn(`自動パージ中にエラーが発生しました: ${(err as Error).message}`);
    }
  }

  private parseIsoTimestampSec(raw: string, label: string): { iso: string; epochSec: number } {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) {
      throw new Error(`${label} は有効な ISO-8601 日時で指定してください: ${raw}`);
    }
    return { iso: new Date(ms).toISOString(), epochSec: ms / 1000 };
  }

  /**
   * 観測済みのオーナー自己ユーザー ID セットを取得する（user_directory / bridge_meta / messages / 追加設定を統合）。
   */
  getSelfUserIds(platform = 'discord', extraSelfUserIds: readonly string[] = []): Set<string> {
    const selfSet = new Set<string>(extraSelfUserIds.filter((s) => typeof s === 'string' && s.length > 0));
    const db = this.getReadableDb();
    if (!db) return selfSet;

    const metaVal = this.getMeta(`self_user_id:${platform}`);
    if (metaVal) selfSet.add(metaVal);

    try {
      const dirRows = db
        .prepare('SELECT user_id FROM user_directory WHERE platform = ? AND is_self = 1')
        .all(platform) as Array<{ user_id: string }>;
      for (const r of dirRows) {
        if (r.user_id) selfSet.add(r.user_id);
      }
    } catch {
      // 古い読み取り専用 DB 互換
    }

    const msgRows = db
      .prepare("SELECT DISTINCT author_id FROM messages WHERE platform = ? AND is_self = 1 AND author_id IS NOT NULL AND author_id != ''")
      .all(platform) as Array<{ author_id: string }>;
    for (const r of msgRows) {
      if (r.author_id) selfSet.add(r.author_id);
    }

    return selfSet;
  }

  /**
   * 指定ユーザー ID 群の表示名・自己フラグを user_directory（未登録分は messages フォールバック）から解決する。
   */
  resolveUserDirectory(platform: string, userIds: readonly string[]): Map<string, UserDirectoryEntry> {
    const result = new Map<string, UserDirectoryEntry>();
    const uniqueIds = [...new Set(userIds.filter((id) => typeof id === 'string' && id.length > 0))];
    if (uniqueIds.length === 0) return result;
    const db = this.getReadableDb();
    if (!db) return result;

    const ph = uniqueIds.map(() => '?').join(', ');
    try {
      const rows = db
        .prepare(
          `SELECT user_id, display_name, is_self
           FROM user_directory
           WHERE platform = ? AND user_id IN (${ph})`,
        )
        .all(platform, ...uniqueIds) as Array<{ user_id: string; display_name: string; is_self: number }>;
      for (const r of rows) {
        if (isResolvableDisplayName(r.display_name, r.user_id)) {
          result.set(r.user_id, { displayName: r.display_name, isSelf: r.is_self === 1 });
        }
      }
    } catch {
      // 古い読み取り専用 DB で user_directory 未作成時は messages へフォールバック
    }

    const missingIds = uniqueIds.filter((id) => !result.has(id));
    if (missingIds.length > 0) {
      const mPh = missingIds.map(() => '?').join(', ');
      const fallbackRows = db
        .prepare(
          `SELECT author_id, author_name, is_self
           FROM messages
           WHERE platform = ? AND author_id IN (${mPh})
           ORDER BY updated_at DESC, rowid DESC`,
        )
        .all(platform, ...missingIds) as Array<{ author_id: string; author_name: string; is_self: number }>;
      for (const r of fallbackRows) {
        if (!result.has(r.author_id) && isResolvableDisplayName(r.author_name, r.author_id)) {
          result.set(r.author_id, { displayName: r.author_name, isSelf: r.is_self === 1 });
        }
      }
    }

    return result;
  }

  /**
   * メンション解決用のディレクトリ（ユーザー表示名・ロール名・自己 ID）を一括取得する。
   */
  getMentionResolutionContext(
    platform: string,
    guildId: string | null,
    userIds: readonly string[],
    roleIds: readonly string[],
    extraSelfUserIds: readonly string[] = [],
  ): {
    userDirectory: Map<string, UserDirectoryEntry>;
    roleDirectory: Map<string, string>;
    selfUserIds: Set<string>;
  } {
    const userDirectory = this.resolveUserDirectory(platform, userIds);
    const roleDirectory =
      guildId && roleIds.length > 0
        ? this.resolveRoleNames(platform, guildId, [...new Set(roleIds)])
        : new Map<string, string>();
    const selfUserIds = this.getSelfUserIds(platform, extraSelfUserIds);
    return { userDirectory, roleDirectory, selfUserIds };
  }

  /**
   * 読み取り済みメッセージ配列に `resolvedContent` / `resolvedMentions` および
   * 添付ファイルの `localPath` / `downloadStatus` を一括付与する（原文 `content` は不変）。
   */
  enrichNormalizedEvents(
    events: NormalizedMessageEvent[],
    extraSelfUserIds: readonly string[] = [],
  ): NormalizedMessageEvent[] {
    if (events.length === 0) return [];

    const byPlatform = new Map<string, NormalizedMessageEvent[]>();
    for (const ev of events) {
      const list = byPlatform.get(ev.platform) ?? [];
      list.push(ev);
      byPlatform.set(ev.platform, list);
    }

    const attMetaMaps = new Map<string, Map<string, { localPath: string | null; downloadStatus: AttachmentDownloadStatus }>>();
    const selfMaps = new Map<string, Set<string>>();
    const userMaps = new Map<string, Map<string, UserDirectoryEntry>>();
    const roleMapsByPlatformGuild = new Map<string, Map<string, string>>();

    for (const [platform, pEvents] of byPlatform.entries()) {
      const userIds: string[] = [];
      const rolesByGuild = new Map<string, Set<string>>();
      const msgKeys: Array<{ conversationKey: string; messageId: string }> = [];

      for (const ev of pEvents) {
        const extracted = extractMentionIdsFromText(ev.message.content);
        userIds.push(...extracted.userIds, ...ev.message.mentionedUserIds);
        if (ev.guild?.id) {
          const rSet = rolesByGuild.get(ev.guild.id) ?? new Set<string>();
          for (const rid of extracted.roleIds) rSet.add(rid);
          for (const rid of ev.message.mentionedRoleIds ?? []) rSet.add(rid);
          if (rSet.size > 0) rolesByGuild.set(ev.guild.id, rSet);
        }
        if (ev.message.attachments.length > 0) {
          msgKeys.push({ conversationKey: ev.conversationKey, messageId: ev.message.id });
        }
      }

      selfMaps.set(platform, this.getSelfUserIds(platform, extraSelfUserIds));
      userMaps.set(platform, this.resolveUserDirectory(platform, userIds));
      for (const [gid, rSet] of rolesByGuild.entries()) {
        roleMapsByPlatformGuild.set(
          `${platform}:${gid}`,
          this.resolveRoleNames(platform, gid, [...rSet]),
        );
      }
      attMetaMaps.set(
        platform,
        msgKeys.length > 0 ? this.getAttachmentsForMessages(platform, msgKeys) : new Map(),
      );
    }

    return events.map((ev) => {
      const selfUserIds = selfMaps.get(ev.platform) ?? new Set<string>();
      const userDirectory = userMaps.get(ev.platform) ?? new Map<string, UserDirectoryEntry>();
      const roleDirectory = ev.guild?.id
        ? roleMapsByPlatformGuild.get(`${ev.platform}:${ev.guild.id}`)
        : undefined;
      const attMap = attMetaMaps.get(ev.platform);

      const resolved = resolveMentionsInText({
        content: ev.message.content,
        mentionedUserIds: ev.message.mentionedUserIds,
        mentionedRoleIds: ev.message.mentionedRoleIds,
        inlineUsers: ev.message.mentionedUsers,
        userDirectory,
        roleDirectory,
        selfUserIds,
      });

      const enrichedAttachments = ev.message.attachments.map((att) => {
        const clean = stripTransientAttachmentUrl(att);
        const dbMeta = attMap?.get(`${ev.conversationKey}:${ev.message.id}:${att.id}`);
        if (!dbMeta) return clean;
        return {
          ...clean,
          localPath: dbMeta.localPath,
          downloadStatus: dbMeta.downloadStatus,
        };
      });

      return {
        ...ev,
        message: {
          ...ev.message,
          attachments: enrichedAttachments,
          resolvedContent: resolved.resolvedContent,
          ...(resolved.resolvedMentions ? { resolvedMentions: resolved.resolvedMentions } : {}),
        },
      };
    });
  }

  /**
   * 添付ファイルの保存レコードを取得する。
   */
  getAttachmentRecord(
    platform: string,
    conversationKey: string,
    messageId: string,
    attachmentId: string,
  ): AttachmentDbRecord | null {
    const db = this.getReadableDb();
    if (!db) return null;
    try {
      const r = db
        .prepare(
          `SELECT * FROM message_attachments
           WHERE platform = ? AND conversation_key = ? AND message_id = ? AND attachment_id = ?`,
        )
        .get(platform, conversationKey, messageId, attachmentId) as Record<string, unknown> | undefined;
      if (!r) return null;
      return {
        platform: String(r.platform),
        conversationKey: String(r.conversation_key),
        messageId: String(r.message_id),
        attachmentId: String(r.attachment_id),
        filename: String(r.filename),
        contentType: (r.content_type as string | null) ?? null,
        declaredSize: typeof r.declared_size === 'number' ? r.declared_size : null,
        localPath: (r.local_path as string | null) ?? null,
        sha256: (r.sha256 as string | null) ?? null,
        downloadedBytes: typeof r.downloaded_bytes === 'number' ? r.downloaded_bytes : null,
        downloadStatus: String(r.download_status) as AttachmentDownloadStatus,
        downloadedAt: (r.downloaded_at as string | null) ?? null,
        updatedAt: String(r.updated_at),
      };
    } catch {
      return null;
    }
  }

  /**
   * 添付ファイルのダウンロード状態・保存パス・SHA-256・サイズを更新する。
   */
  updateAttachmentDownloadState(opts: {
    platform: string;
    conversationKey: string;
    messageId: string;
    attachmentId: string;
    filename: string;
    contentType?: string | null;
    declaredSize?: number | null;
    downloadStatus: AttachmentDownloadStatus;
    localPath?: string | null;
    sha256?: string | null;
    downloadedBytes?: number | null;
    downloadedAt?: string | null;
    updatedAt?: string;
  }): void {
    const db = this.requireWritableDb();
    const nowIso = opts.updatedAt ?? new Date().toISOString();
    db.prepare(
      `INSERT INTO message_attachments(
         platform, conversation_key, message_id, attachment_id,
         filename, content_type, declared_size,
         local_path, sha256, downloaded_bytes, download_status, downloaded_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, conversation_key, message_id, attachment_id) DO UPDATE SET
         filename = excluded.filename,
         content_type = COALESCE(excluded.content_type, message_attachments.content_type),
         declared_size = COALESCE(excluded.declared_size, message_attachments.declared_size),
         local_path = excluded.local_path,
         sha256 = COALESCE(excluded.sha256, message_attachments.sha256),
         downloaded_bytes = COALESCE(excluded.downloaded_bytes, message_attachments.downloaded_bytes),
         download_status = excluded.download_status,
         downloaded_at = COALESCE(excluded.downloaded_at, message_attachments.downloaded_at),
         updated_at = excluded.updated_at`,
    ).run(
      opts.platform,
      opts.conversationKey,
      opts.messageId,
      opts.attachmentId,
      opts.filename,
      opts.contentType ?? null,
      opts.declaredSize ?? null,
      opts.localPath ?? null,
      opts.sha256 ?? null,
      opts.downloadedBytes ?? null,
      opts.downloadStatus,
      opts.downloadedAt ?? null,
      nowIso,
    );
  }

  /**
   * メッセージ群に対する添付ファイル状態（localPath / downloadStatus）を一括取得する。
   */
  getAttachmentsForMessages(
    platform: string,
    items: ReadonlyArray<{ conversationKey: string; messageId: string }>,
  ): Map<string, { localPath: string | null; downloadStatus: AttachmentDownloadStatus }> {
    const map = new Map<string, { localPath: string | null; downloadStatus: AttachmentDownloadStatus }>();
    if (items.length === 0) return map;
    const db = this.getReadableDb();
    if (!db) return map;

    const msgIds = [...new Set(items.map((i) => i.messageId))];
    const convKeys = new Set(items.map((i) => i.conversationKey));
    const ph = msgIds.map(() => '?').join(', ');

    try {
      const rows = db
        .prepare(
          `SELECT conversation_key, message_id, attachment_id, local_path, download_status
           FROM message_attachments
           WHERE platform = ? AND message_id IN (${ph})`,
        )
        .all(platform, ...msgIds) as Array<{
        conversation_key: string;
        message_id: string;
        attachment_id: string;
        local_path: string | null;
        download_status: string;
      }>;
      for (const r of rows) {
        if (!convKeys.has(r.conversation_key)) continue;
        const status = r.download_status as AttachmentDownloadStatus;
        map.set(`${r.conversation_key}:${r.message_id}:${r.attachment_id}`, {
          localPath: status === 'downloaded' ? r.local_path : null,
          downloadStatus: status,
        });
      }
    } catch {
      // 古い読み取り専用 DB 互換
    }
    return map;
  }

  /**
   * 保持日数 TTL を超過したローカル保存済み添付ファイル一覧を返す。
   */
  listExpiredDownloadedAttachments(
    cutoffIso: string,
    opts?: { excludePlatforms?: readonly string[] },
  ): AttachmentDbRecord[] {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const excludes = opts?.excludePlatforms?.filter((p) => p.length > 0) ?? [];
      const excludeSql =
        excludes.length > 0 ? ` AND platform NOT IN (${excludes.map(() => '?').join(', ')})` : '';
      const rows = db
        .prepare(
          `SELECT * FROM message_attachments
           WHERE download_status = 'downloaded' AND COALESCE(downloaded_at, updated_at) < ?${excludeSql}
           ORDER BY COALESCE(downloaded_at, updated_at) ASC`,
        )
        .all(cutoffIso, ...excludes) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        platform: String(r.platform),
        conversationKey: String(r.conversation_key),
        messageId: String(r.message_id),
        attachmentId: String(r.attachment_id),
        filename: String(r.filename),
        contentType: (r.content_type as string | null) ?? null,
        declaredSize: typeof r.declared_size === 'number' ? r.declared_size : null,
        localPath: (r.local_path as string | null) ?? null,
        sha256: (r.sha256 as string | null) ?? null,
        downloadedBytes: typeof r.downloaded_bytes === 'number' ? r.downloaded_bytes : null,
        downloadStatus: String(r.download_status) as AttachmentDownloadStatus,
        downloadedAt: (r.downloaded_at as string | null) ?? null,
        updatedAt: String(r.updated_at),
      }));
    } catch {
      return [];
    }
  }

  /**
   * ローカル保存済み添付ファイルを古い順に取得する（総容量上限クリーンアップ用）。
   */
  listDownloadedAttachmentsOldestFirst(
    limit = 500,
    opts?: { excludePlatforms?: readonly string[] },
  ): AttachmentDbRecord[] {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const excludes = opts?.excludePlatforms?.filter((p) => p.length > 0) ?? [];
      const excludeSql =
        excludes.length > 0 ? ` AND platform NOT IN (${excludes.map(() => '?').join(', ')})` : '';
      const rows = db
        .prepare(
          `SELECT * FROM message_attachments
           WHERE download_status = 'downloaded'${excludeSql}
           ORDER BY COALESCE(downloaded_at, updated_at) ASC, rowid ASC
           LIMIT ?`,
        )
        .all(...excludes, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => ({
        platform: String(r.platform),
        conversationKey: String(r.conversation_key),
        messageId: String(r.message_id),
        attachmentId: String(r.attachment_id),
        filename: String(r.filename),
        contentType: (r.content_type as string | null) ?? null,
        declaredSize: typeof r.declared_size === 'number' ? r.declared_size : null,
        localPath: (r.local_path as string | null) ?? null,
        sha256: (r.sha256 as string | null) ?? null,
        downloadedBytes: typeof r.downloaded_bytes === 'number' ? r.downloaded_bytes : null,
        downloadStatus: String(r.download_status) as AttachmentDownloadStatus,
        downloadedAt: (r.downloaded_at as string | null) ?? null,
        updatedAt: String(r.updated_at),
      }));
    } catch {
      return [];
    }
  }

  /**
   * 現在ローカル保存済み添付ファイルの合計バイト数を返す。
   */
  getTotalDownloadedAttachmentBytes(opts?: { excludePlatforms?: readonly string[] }): number {
    const db = this.getReadableDb();
    if (!db) return 0;
    try {
      const excludes = opts?.excludePlatforms?.filter((p) => p.length > 0) ?? [];
      const excludeSql =
        excludes.length > 0 ? ` AND platform NOT IN (${excludes.map(() => '?').join(', ')})` : '';
      const row = db
        .prepare(
          `SELECT COALESCE(SUM(COALESCE(downloaded_bytes, 0)), 0) AS total
           FROM message_attachments
           WHERE download_status = 'downloaded'${excludeSql}`,
        )
        .get(...excludes) as { total?: number } | undefined;
      return Number(row?.total ?? 0);
    } catch {
      return 0;
    }
  }

  /**
   * クリーンアップで削除した添付ファイルのステータスを `pruned`・`local_path = NULL` に更新する。
   */
  markAttachmentsPruned(
    keys: ReadonlyArray<{ platform: string; conversationKey: string; messageId: string; attachmentId: string }>,
    nowIso = new Date().toISOString(),
  ): number {
    if (keys.length === 0) return 0;
    const db = this.requireWritableDb();
    return this.withTransaction(db, () => {
      const stmt = db.prepare(
        `UPDATE message_attachments
         SET download_status = 'pruned', local_path = NULL, updated_at = ?
         WHERE platform = ? AND conversation_key = ? AND message_id = ? AND attachment_id = ?`,
      );
      let count = 0;
      for (const k of keys) {
        const res = stmt.run(nowIso, k.platform, k.conversationKey, k.messageId, k.attachmentId);
        count += Number(res.changes ?? 0);
      }
      return count;
    });
  }

  /**
   * 日次バッチ振り返り用: 指定期間内に 1 件以上の未削除メッセージが存在するアクティブ会話一覧を返す。
   */
  listActiveConversations(opts: ListActiveConversationsOptions = {}): ListActiveConversationsResult {
    const afterRaw =
      opts.after && opts.after.trim().length > 0
        ? opts.after.trim()
        : new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const afterParsed = this.parseIsoTimestampSec(afterRaw, 'after');
    const beforeParsed =
      opts.before && opts.before.trim().length > 0
        ? this.parseIsoTimestampSec(opts.before.trim(), 'before')
        : null;

    const db = this.getReadableDb();
    if (!db) {
      return {
        after: afterParsed.iso,
        before: beforeParsed?.iso ?? null,
        count: 0,
        conversations: [],
      };
    }

    const caps = this.getSchemaCapabilities(db);
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
    const where: string[] = ['m.is_deleted = 0'];
    const params: SQLInputValue[] = [];

    if (caps.hasEffectiveTs) {
      where.push('m.effective_ts IS NOT NULL', 'm.effective_ts >= ?');
      params.push(afterParsed.iso);
      if (beforeParsed) {
        where.push('m.effective_ts <= ?');
        params.push(beforeParsed.iso);
      }
    } else {
      where.push(
        "unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') IS NOT NULL",
        "unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') >= ?",
      );
      params.push(afterParsed.epochSec);
      if (beforeParsed) {
        where.push("unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') <= ?");
        params.push(beforeParsed.epochSec);
      }
    }
    if (opts.platform) {
      where.push('c.platform = ?');
      params.push(opts.platform);
    }
    if (opts.scope) {
      where.push('c.scope = ?');
      params.push(opts.scope);
    }
    if (opts.guildId) {
      where.push('c.space_id = ?');
      params.push(opts.guildId);
    }
    if (opts.guildName && opts.guildName.trim()) {
      where.push("COALESCE(c.space_name, '') LIKE ? ESCAPE '\\'");
      params.push(buildContainsLikePattern(opts.guildName.trim()));
    }

    const maxTsExpr = caps.hasEffectiveTs
      ? 'MAX(m.effective_ts) AS max_ts_order'
      : "MAX(unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec')) AS max_ts_order";

    const aggRows = db
      .prepare(
        `SELECT
           c.conversation_key,
           c.platform,
           c.scope,
           c.space_id,
           c.space_name,
           c.channel_id,
           c.channel_name,
           c.parent_channel_id,
           COUNT(*) AS message_count_in_range,
           SUM(CASE WHEN m.is_self = 1 THEN 1 ELSE 0 END) AS self_count_in_range,
           SUM(CASE WHEN m.is_self = 0 THEN 1 ELSE 0 END) AS other_count_in_range,
           MAX(CASE WHEN m.attachments_json != '[]' THEN 1 ELSE 0 END) AS has_attachments_in_range,
           ${maxTsExpr}
         FROM messages m
         JOIN conversations c ON c.conversation_key = m.conversation_key
         WHERE ${where.join(' AND ')}
         GROUP BY c.conversation_key
         HAVING COUNT(*) >= 1
         ORDER BY max_ts_order DESC, c.conversation_key ASC
         LIMIT ?`,
      )
      .all(...params, limit) as Array<{
      conversation_key: string;
      platform: string;
      scope: string;
      space_id: string | null;
      space_name: string | null;
      channel_id: string;
      channel_name: string | null;
      parent_channel_id: string | null;
      message_count_in_range: number;
      self_count_in_range: number;
      other_count_in_range: number;
      has_attachments_in_range: number;
    }>;

    if (aggRows.length === 0) {
      return {
        after: afterParsed.iso,
        before: beforeParsed?.iso ?? null,
        count: 0,
        conversations: [],
      };
    }

    const convKeys = aggRows.map((r) => r.conversation_key);
    const convPh = convKeys.map(() => '?').join(', ');
    const detailWhere: string[] = [`m.conversation_key IN (${convPh})`, 'm.is_deleted = 0'];
    const detailParams: SQLInputValue[] = [...convKeys];
    if (caps.hasEffectiveTs) {
      detailWhere.push('m.effective_ts IS NOT NULL', 'm.effective_ts >= ?');
      detailParams.push(afterParsed.iso);
      if (beforeParsed) {
        detailWhere.push('m.effective_ts <= ?');
        detailParams.push(beforeParsed.iso);
      }
    } else {
      detailWhere.push(
        "unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') IS NOT NULL",
        "unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') >= ?",
      );
      detailParams.push(afterParsed.epochSec);
      if (beforeParsed) {
        detailWhere.push("unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') <= ?");
        detailParams.push(beforeParsed.epochSec);
      }
    }

    const detailRows = db
      .prepare(
        caps.hasEffectiveTs
          ? `SELECT m.conversation_key, m.author_name, m.effective_ts AS ts
             FROM messages m
             WHERE ${detailWhere.join(' AND ')}
             ORDER BY m.effective_ts ASC, m.sort_key ASC`
          : `SELECT m.conversation_key, m.author_name, COALESCE(m.timestamp, m.captured_at) AS ts,
                    unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') AS ts_sec
             FROM messages m
             WHERE ${detailWhere.join(' AND ')}
             ORDER BY ts_sec ASC, m.sort_key ASC`,
      )
      .all(...detailParams) as Array<{
      conversation_key: string;
      author_name: string;
      ts: string;
    }>;

    const metaByConv = new Map<
      string,
      { firstMessageAt: string; lastMessageAt: string; participants: string[]; participantSet: Set<string> }
    >();
    for (const d of detailRows) {
      let entry = metaByConv.get(d.conversation_key);
      if (!entry) {
        entry = {
          firstMessageAt: d.ts,
          lastMessageAt: d.ts,
          participants: [],
          participantSet: new Set<string>(),
        };
        metaByConv.set(d.conversation_key, entry);
      } else {
        entry.lastMessageAt = d.ts;
      }
      const name = d.author_name?.trim();
      if (name && !entry.participantSet.has(name) && entry.participants.length < 20) {
        entry.participantSet.add(name);
        entry.participants.push(name);
      }
    }

    const conversations: ActiveConversationSummary[] = aggRows.map((r) => {
      const scope = (['dm', 'guild', 'group', 'unknown'].includes(r.scope) ? r.scope : 'unknown') as ConversationScope;
      const meta = metaByConv.get(r.conversation_key);
      const channelJumpUrl =
        r.platform === 'discord'
          ? buildDiscordJumpUrl({
              guildId: r.space_id,
              scope,
              channelId: r.channel_id,
              messageId: null,
            })
          : null;

      return {
        conversationKey: r.conversation_key,
        platform: r.platform,
        scope,
        guild: r.space_id ? { id: r.space_id, name: r.space_name } : null,
        channel: {
          id: r.channel_id,
          name: r.channel_name,
          parentId: r.parent_channel_id,
        },
        messageCountInRange: Number(r.message_count_in_range ?? 0),
        selfMessageCountInRange: Number(r.self_count_in_range ?? 0),
        otherMessageCountInRange: Number(r.other_count_in_range ?? 0),
        firstMessageAt: meta?.firstMessageAt ?? afterParsed.iso,
        lastMessageAt: meta?.lastMessageAt ?? afterParsed.iso,
        hasAttachmentsInRange: Number(r.has_attachments_in_range ?? 0) === 1,
        participants: meta?.participants ?? [],
        channelJumpUrl,
      };
    });

    return {
      after: afterParsed.iso,
      before: beforeParsed?.iso ?? null,
      count: conversations.length,
      conversations,
    };
  }

  /**
   * 日次バッチ振り返り用: 指定会話の期間内メッセージを時系列順（古→新）かつページネーション付きで返す。
   */
  getMessagesInRange(opts: GetMessagesInRangeOptions): GetMessagesInRangeResult {
    const conversationKey = opts.conversationKey.trim();
    if (!conversationKey) {
      throw new Error('conversationKey は必須です');
    }
    if (!opts.after || !opts.after.trim()) {
      throw new Error('after は必須です');
    }
    const afterParsed = this.parseIsoTimestampSec(opts.after.trim(), 'after');
    const beforeParsed =
      opts.before && opts.before.trim().length > 0
        ? this.parseIsoTimestampSec(opts.before.trim(), 'before')
        : null;

    const db = this.getReadableDb();
    const coverage = this.getChannelCoverage(conversationKey, {
      after: afterParsed.iso,
      before: beforeParsed?.iso,
    });

    if (!db) {
      return {
        conversationKey,
        after: afterParsed.iso,
        before: beforeParsed?.iso ?? null,
        messages: [],
        hasMore: false,
        nextAfterMessageId: null,
        coverage,
      };
    }

    const caps = this.getSchemaCapabilities(db);
    const limit = Math.max(1, Math.min(opts.limit ?? 100, 300));
    const includeDeleted = opts.includeDeleted ?? false;
    const where: string[] = ['m.conversation_key = ?'];
    const params: SQLInputValue[] = [conversationKey];

    if (!includeDeleted) {
      where.push('m.is_deleted = 0');
    } else if (caps.hasEffectiveTs) {
      where.push('m.is_deleted IN (0, 1)');
    }

    if (caps.hasEffectiveTs) {
      where.push('m.effective_ts IS NOT NULL', 'm.effective_ts >= ?');
      params.push(afterParsed.iso);
      if (beforeParsed) {
        where.push('m.effective_ts <= ?');
        params.push(beforeParsed.iso);
      }
    } else {
      where.push(
        "unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') IS NOT NULL",
        "unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') >= ?",
      );
      params.push(afterParsed.epochSec);
      if (beforeParsed) {
        where.push("unixepoch(COALESCE(m.timestamp, m.captured_at), 'subsec') <= ?");
        params.push(beforeParsed.epochSec);
      }
    }

    if (opts.afterMessageId && opts.afterMessageId.trim().length > 0) {
      const cursorId = opts.afterMessageId.trim();
      const anchor = db
        .prepare(
          caps.hasEffectiveTs
            ? 'SELECT sort_key, effective_ts FROM messages WHERE conversation_key = ? AND message_id = ?'
            : 'SELECT sort_key FROM messages WHERE conversation_key = ? AND message_id = ?',
        )
        .get(conversationKey, cursorId) as { sort_key?: string; effective_ts?: string | null } | undefined;
      if (caps.hasEffectiveTs && anchor?.sort_key && anchor.effective_ts) {
        where.push('m.effective_ts >= ?', '(m.effective_ts > ? OR m.sort_key > ?)');
        params.push(anchor.effective_ts, anchor.effective_ts, anchor.sort_key);
      } else if (anchor?.sort_key) {
        where.push('m.sort_key > ?');
        params.push(anchor.sort_key);
      } else if (isSnowflakeId(cursorId)) {
        where.push('m.sort_key > ?');
        params.push(snowflakeToSortKey(cursorId));
      }
    }

    const orderBySql = caps.hasEffectiveTs ? 'ORDER BY m.effective_ts ASC, m.sort_key ASC' : 'ORDER BY m.sort_key ASC';

    const rows = db
      .prepare(
        `SELECT m.*, c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name, c.parent_channel_id
         FROM messages m
         JOIN conversations c ON c.conversation_key = m.conversation_key
         WHERE ${where.join(' AND ')}
         ${orderBySql}
         LIMIT ?`,
      )
      .all(...params, limit + 1) as unknown as DbMessageJoinedRow[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const messages = this.enrichNormalizedEvents(sliced.map(rowToNormalizedEvent));
    const nextAfterMessageId =
      hasMore && messages.length > 0 ? messages[messages.length - 1]!.message.id : null;

    return {
      conversationKey,
      after: afterParsed.iso,
      before: beforeParsed?.iso ?? null,
      messages,
      hasMore,
      nextAfterMessageId,
      coverage,
    };
  }

  getCoverageSummary(
    opts: {
      platform?: string;
      includeExcluded?: boolean;
      includeInaccessible?: boolean;
      includeNonText?: boolean;
      q?: string;
      allowedGuildIds?: readonly string[];
      mentionGuildMode?: MentionGuildMode;
      nowIso?: string;
    } = {},
  ): CoverageSummaryResult {
    const platform = (opts.platform ?? 'discord').trim() || 'discord';
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const db = this.getReadableDb();
    if (!db) {
      return {
        platform,
        generatedAt: nowIso,
        totals: {
          spaceCount: 0,
          targetChannels: 0,
          completeCount: 0,
          emptyCount: 0,
          gappedCount: 0,
          partialCount: 0,
          unstartedCount: 0,
          excludedCount: 0,
          inaccessibleCount: 0,
          nonTextCount: 0,
          progressRatio: 0,
          totalMessages: 0,
        },
        spaces: [],
      };
    }

    const spacesMap = new Map<string, { name: string | null; crawlPolicy: CrawlPolicy }>();
    try {
      const spaceRows = db
        .prepare('SELECT * FROM spaces WHERE platform = ?')
        .all(platform) as Array<Record<string, unknown>>;
      for (const r of spaceRows) {
        const sid = String(r.space_id);
        spacesMap.set(sid, {
          name: (r.name as string | null) ?? null,
          crawlPolicy: normalizeCrawlPolicy(r.crawl_policy),
        });
      }
    } catch {
      // 古い読み取り専用 DB（spaces テーブル未生成）互換
    }

    const convRows = db
      .prepare('SELECT * FROM conversations WHERE platform = ?')
      .all(platform) as Array<Record<string, unknown>>;

    const msgAggMap = new Map<
      string,
      { cnt: number; earliestAt: string | null; latestAt: string | null; minSortKey: string | null; maxSortKey: string | null }
    >();
    const msgAggRows = db
      .prepare(
        `SELECT conversation_key, COUNT(*) AS cnt,
                MIN(COALESCE(timestamp, captured_at)) AS earliest_at,
                MAX(COALESCE(timestamp, captured_at)) AS latest_at,
                MIN(sort_key) AS min_sort_key,
                MAX(sort_key) AS max_sort_key
         FROM messages
         WHERE platform = ? AND is_deleted = 0
         GROUP BY conversation_key`,
      )
      .all(platform) as Array<{
      conversation_key: string;
      cnt: number;
      earliest_at: string | null;
      latest_at: string | null;
      min_sort_key: string | null;
      max_sort_key: string | null;
    }>;
    for (const r of msgAggRows) {
      msgAggMap.set(r.conversation_key, {
        cnt: Number(r.cnt ?? 0),
        earliestAt: r.earliest_at ?? null,
        latestAt: r.latest_at ?? null,
        minSortKey: r.min_sort_key ?? null,
        maxSortKey: r.max_sort_key ?? null,
      });
    }

    const intervalsByConv = new Map<string, RawCoverageInterval[]>();
    const intervalRows = db
      .prepare(
        `SELECT ci.conversation_key, ci.start_sort_key, ci.end_sort_key, ci.start_message_id,
                ci.end_message_id, ci.includes_beginning, ci.source_kind, ci.observed_at
         FROM coverage_intervals ci
         JOIN conversations c ON c.conversation_key = ci.conversation_key
         WHERE c.platform = ?
         ORDER BY ci.conversation_key ASC, ci.start_sort_key ASC`,
      )
      .all(platform) as Array<{
      conversation_key: string;
      start_sort_key: string;
      end_sort_key: string;
      start_message_id: string | null;
      end_message_id: string | null;
      includes_beginning: number;
      source_kind: string;
      observed_at: string;
    }>;
    for (const r of intervalRows) {
      let arr = intervalsByConv.get(r.conversation_key);
      if (!arr) {
        arr = [];
        intervalsByConv.set(r.conversation_key, arr);
      }
      arr.push({
        startSortKey: r.start_sort_key,
        endSortKey: r.end_sort_key,
        startMessageId: r.start_message_id,
        endMessageId: r.end_message_id,
        includesBeginning: r.includes_beginning === 1,
        sourceKind: r.source_kind,
        observedAt: r.observed_at,
      });
    }

    const sessionRows = db
      .prepare(
        `SELECT session_id, platform, started_at, last_seen_at, ended_at, start_reason, end_reason, had_decode_gap
         FROM online_sessions
         WHERE platform = ?
         ORDER BY started_at ASC`,
      )
      .all(platform) as Array<{
      session_id: string;
      platform: string;
      started_at: string;
      last_seen_at: string;
      ended_at: string | null;
      start_reason: string;
      end_reason: string | null;
      had_decode_gap: number;
    }>;
    const onlineSessions: OnlineSessionRecord[] = sessionRows.map((s) => ({
      sessionId: s.session_id,
      platform: s.platform,
      startedAt: s.started_at,
      lastSeenAt: s.last_seen_at,
      endedAt: s.ended_at,
      startReason: s.start_reason,
      endReason: s.end_reason,
      hadDecodeGap: s.had_decode_gap === 1,
    }));
    const precomputedWsIntervals = onlineSessionsToCoverageIntervals(onlineSessions);
    const precomputedHasActiveOnlineSession = onlineSessions.some((s) => s.endedAt === null && !s.hadDecodeGap);

    const selfRoleCountMap = new Map<string, number>();
    try {
      const srRows = db
        .prepare('SELECT space_id, role_ids_json FROM self_guild_roles WHERE platform = ?')
        .all(platform) as Array<{ space_id: string; role_ids_json: string }>;
      for (const sr of srRows) {
        selfRoleCountMap.set(sr.space_id, safeJsonParseArray<string>(sr.role_ids_json).length);
      }
    } catch {
      // 古い読み取り専用 DB 互換
    }

    const allowedSet = new Set(opts.allowedGuildIds ?? []);
    const mode = opts.mentionGuildMode ?? 'allowlist';

    interface SpaceAcc {
      spaceId: string;
      name: string | null;
      isDmSpace: boolean;
      crawlPolicy: CrawlPolicy;
      totalChannels: number;
      targetChannels: number;
      completeCount: number;
      emptyCount: number;
      gappedCount: number;
      partialCount: number;
      unstartedCount: number;
      excludedCount: number;
      inaccessibleCount: number;
      nonTextCount: number;
      messageCount: number;
      lastMessageAt: string | null;
    }

    const accMap = new Map<string, SpaceAcc>();
    const ensureSpaceAcc = (sid: string, fallbackName: string | null, isDm: boolean): SpaceAcc => {
      let acc = accMap.get(sid);
      if (!acc) {
        const spInfo = spacesMap.get(sid);
        acc = {
          spaceId: sid,
          name: spInfo?.name ?? fallbackName ?? (isDm ? 'DM / グループ DM' : null),
          isDmSpace: isDm,
          crawlPolicy: spInfo?.crawlPolicy ?? 'default',
          totalChannels: 0,
          targetChannels: 0,
          completeCount: 0,
          emptyCount: 0,
          gappedCount: 0,
          partialCount: 0,
          unstartedCount: 0,
          excludedCount: 0,
          inaccessibleCount: 0,
          nonTextCount: 0,
          messageCount: 0,
          lastMessageAt: null,
        };
        accMap.set(sid, acc);
      } else if (!acc.name && fallbackName) {
        acc.name = fallbackName;
      }
      return acc;
    };

    for (const [sid, info] of spacesMap.entries()) {
      ensureSpaceAcc(sid, info.name, sid === '@me');
    }

    const includeInaccessible = opts.includeInaccessible === true;

    for (const conv of convRows) {
      const convKey = String(conv.conversation_key);
      const scope = String(conv.scope) as ConversationScope;
      const rawSpaceId = (conv.space_id as string | null) ?? null;
      const isDm = rawSpaceId === '@me' || (!rawSpaceId && (scope === 'dm' || scope === 'group'));
      const spaceKey = isDm ? '@me' : rawSpaceId;
      if (!spaceKey) continue;

      const acc = ensureSpaceAcc(spaceKey, (conv.space_name as string | null) ?? null, isDm);
      const msgAgg = msgAggMap.get(convKey);
      const msgCount = msgAgg?.cnt ?? 0;
      acc.totalChannels += 1;
      acc.messageCount += msgCount;

      const convLastAt = (msgAgg?.latestAt ?? (conv.last_message_at as string | null) ?? null);
      if (convLastAt && (!acc.lastMessageAt || convLastAt > acc.lastMessageAt)) {
        acc.lastMessageAt = convLastAt;
      }

      const channelType = typeof conv.channel_type === 'number' ? conv.channel_type : null;
      const channelPolicy = normalizeCrawlPolicy(conv.crawl_policy);
      const inferredReadable = decodeTriStateBool(conv.inferred_readable);
      const reachedBeginning = Number(conv.reached_beginning ?? 0) === 1;
      const remoteLastMessageId =
        typeof conv.remote_last_message_id === 'string' && isSnowflakeId(conv.remote_last_message_id)
          ? conv.remote_last_message_id
          : null;
      const channelIntervals = intervalsByConv.get(convKey) ?? [];

      const evaluated = evaluateEffectiveCoverage({
        channelIntervals,
        onlineSessions,
        reachedBeginning,
        remoteLastMessageId,
        nowIso,
        precomputedWsIntervals,
        precomputedHasActiveOnlineSession,
      });

      const classified = classifyChannelCoverage({
        channelType,
        channelPolicy,
        spacePolicy: acc.crawlPolicy,
        reachedBeginning,
        messageCount: msgCount,
        channelIntervals,
        possibleGaps: evaluated.possibleGaps,
        remoteLastMessageId,
      });

      if (classified.status === 'excluded') {
        if (classified.isNonTextChannel) {
          acc.nonTextCount += 1;
        } else {
          acc.excludedCount += 1;
        }
        continue;
      }

      if (!includeInaccessible && inferredReadable === false) {
        acc.inaccessibleCount += 1;
        continue;
      }

      acc.targetChannels += 1;
      if (classified.status === 'complete') acc.completeCount += 1;
      else if (classified.status === 'empty') acc.emptyCount += 1;
      else if (classified.status === 'gapped') acc.gappedCount += 1;
      else if (classified.status === 'partial') acc.partialCount += 1;
      else acc.unstartedCount += 1;
    }

    const q = opts.q?.trim().toLowerCase() ?? '';
    const includeExcludedSpaces = opts.includeExcluded !== false;

    const spaces: CoverageSpaceSummaryItem[] = [];
    for (const acc of accMap.values()) {
      if (!includeExcludedSpaces && acc.crawlPolicy === 'excluded') {
        continue;
      }
      if (q) {
        const hayName = (acc.name ?? '').toLowerCase();
        const hayId = acc.spaceId.toLowerCase();
        if (!hayName.includes(q) && !hayId.includes(q)) {
          continue;
        }
      }
      const doneCount = acc.completeCount + acc.emptyCount;
      const progressRatio = acc.targetChannels > 0 ? doneCount / acc.targetChannels : 0;
      spaces.push({
        platform,
        spaceId: acc.spaceId,
        name: acc.name,
        isDmSpace: acc.isDmSpace,
        crawlPolicy: acc.crawlPolicy,
        mentionOptedIn: acc.isDmSpace ? true : mode === 'all' || allowedSet.has(acc.spaceId),
        totalChannels: acc.totalChannels,
        targetChannels: acc.targetChannels,
        completeCount: acc.completeCount,
        emptyCount: acc.emptyCount,
        gappedCount: acc.gappedCount,
        partialCount: acc.partialCount,
        unstartedCount: acc.unstartedCount,
        excludedCount: acc.excludedCount,
        inaccessibleCount: acc.inaccessibleCount,
        nonTextCount: acc.nonTextCount,
        progressRatio,
        messageCount: acc.messageCount,
        lastMessageAt: acc.lastMessageAt,
        selfRoleCount: selfRoleCountMap.get(acc.spaceId) ?? 0,
      });
    }

    spaces.sort((a, b) => {
      const policyRank = (p: CrawlPolicy): number => (p === 'priority' ? 0 : p === 'default' ? 1 : 2);
      const pr = policyRank(a.crawlPolicy) - policyRank(b.crawlPolicy);
      if (pr !== 0) return pr;
      if (a.isDmSpace !== b.isDmSpace) return a.isDmSpace ? -1 : 1;
      const aOpen = a.gappedCount + a.partialCount + a.unstartedCount;
      const bOpen = b.gappedCount + b.partialCount + b.unstartedCount;
      if (aOpen !== bOpen) return bOpen - aOpen;
      return (a.name ?? a.spaceId).localeCompare(b.name ?? b.spaceId, 'ja');
    });

    const totals = {
      spaceCount: spaces.length,
      targetChannels: 0,
      completeCount: 0,
      emptyCount: 0,
      gappedCount: 0,
      partialCount: 0,
      unstartedCount: 0,
      excludedCount: 0,
      inaccessibleCount: 0,
      nonTextCount: 0,
      progressRatio: 0,
      totalMessages: 0,
    };
    for (const s of spaces) {
      totals.targetChannels += s.targetChannels;
      totals.completeCount += s.completeCount;
      totals.emptyCount += s.emptyCount;
      totals.gappedCount += s.gappedCount;
      totals.partialCount += s.partialCount;
      totals.unstartedCount += s.unstartedCount;
      totals.excludedCount += s.excludedCount;
      totals.inaccessibleCount += s.inaccessibleCount;
      totals.nonTextCount += s.nonTextCount;
      totals.totalMessages += s.messageCount;
    }
    totals.progressRatio =
      totals.targetChannels > 0 ? (totals.completeCount + totals.emptyCount) / totals.targetChannels : 0;

    return {
      platform,
      generatedAt: nowIso,
      totals,
      spaces,
    };
  }

  getSpaceCoverage(opts: {
    spaceId: string;
    platform?: string;
    status?: ChannelCoverageStatus;
    q?: string;
    includeExcluded?: boolean;
    includeInaccessible?: boolean;
    includeNonText?: boolean;
    allowedGuildIds?: readonly string[];
    mentionGuildMode?: MentionGuildMode;
    nowIso?: string;
  }): SpaceCoverageResult {
    const platform = (opts.platform ?? 'discord').trim() || 'discord';
    const spaceId = opts.spaceId.trim();
    const isDmSpace = spaceId === '@me';
    const nowIso = opts.nowIso ?? new Date().toISOString();
    const db = this.getReadableDb();

    const allowedSet = new Set(opts.allowedGuildIds ?? []);
    const mode = opts.mentionGuildMode ?? 'allowlist';
    const mentionOptedIn = isDmSpace ? true : mode === 'all' || allowedSet.has(spaceId);

    if (!db || !spaceId) {
      return {
        platform,
        spaceId,
        name: isDmSpace ? 'DM / グループ DM' : null,
        isDmSpace,
        crawlPolicy: 'default',
        mentionOptedIn,
        generatedAt: nowIso,
        summary: {
          targetChannels: 0,
          completeCount: 0,
          emptyCount: 0,
          gappedCount: 0,
          partialCount: 0,
          unstartedCount: 0,
          excludedCount: 0,
          inaccessibleCount: 0,
          nonTextCount: 0,
          progressRatio: 0,
          totalMessages: 0,
        },
        categories: [],
        channels: [],
      };
    }

    let spRow: Record<string, unknown> | undefined;
    try {
      spRow = db
        .prepare('SELECT * FROM spaces WHERE platform = ? AND space_id = ?')
        .get(platform, spaceId) as Record<string, unknown> | undefined;
    } catch {
      // 古い読み取り専用 DB（spaces テーブル未生成）互換
    }
    const spacePolicy = normalizeCrawlPolicy(spRow?.crawl_policy);
    let spaceName = (spRow?.name as string | null) ?? (isDmSpace ? 'DM / グループ DM' : null);

    const convRows = isDmSpace
      ? (db
          .prepare(
            "SELECT * FROM conversations WHERE platform = ? AND (space_id = '@me' OR (space_id IS NULL AND scope IN ('dm', 'group')))",
          )
          .all(platform) as Array<Record<string, unknown>>)
      : (db
          .prepare('SELECT * FROM conversations WHERE platform = ? AND space_id = ?')
          .all(platform, spaceId) as Array<Record<string, unknown>>);

    if (!spaceName) {
      for (const r of convRows) {
        if (typeof r.space_name === 'string' && r.space_name.trim()) {
          spaceName = r.space_name;
          break;
        }
      }
    }

    const msgAggMap = new Map<
      string,
      { cnt: number; earliestAt: string | null; latestAt: string | null; minSortKey: string | null; maxSortKey: string | null }
    >();
    const msgAggRows = (
      isDmSpace
        ? db
            .prepare(
              `SELECT m.conversation_key, COUNT(*) AS cnt,
                      MIN(COALESCE(m.timestamp, m.captured_at)) AS earliest_at,
                      MAX(COALESCE(m.timestamp, m.captured_at)) AS latest_at,
                      MIN(m.sort_key) AS min_sort_key,
                      MAX(m.sort_key) AS max_sort_key
               FROM messages m
               JOIN conversations c ON c.conversation_key = m.conversation_key
               WHERE c.platform = ? AND (c.space_id = '@me' OR (c.space_id IS NULL AND c.scope IN ('dm', 'group')))
                 AND m.is_deleted = 0
               GROUP BY m.conversation_key`,
            )
            .all(platform)
        : db
            .prepare(
              `SELECT m.conversation_key, COUNT(*) AS cnt,
                      MIN(COALESCE(m.timestamp, m.captured_at)) AS earliest_at,
                      MAX(COALESCE(m.timestamp, m.captured_at)) AS latest_at,
                      MIN(m.sort_key) AS min_sort_key,
                      MAX(m.sort_key) AS max_sort_key
               FROM messages m
               JOIN conversations c ON c.conversation_key = m.conversation_key
               WHERE c.platform = ? AND c.space_id = ? AND m.is_deleted = 0
               GROUP BY m.conversation_key`,
            )
            .all(platform, spaceId)
    ) as Array<{
      conversation_key: string;
      cnt: number;
      earliest_at: string | null;
      latest_at: string | null;
      min_sort_key: string | null;
      max_sort_key: string | null;
    }>;
    for (const r of msgAggRows) {
      msgAggMap.set(r.conversation_key, {
        cnt: Number(r.cnt ?? 0),
        earliestAt: r.earliest_at ?? null,
        latestAt: r.latest_at ?? null,
        minSortKey: r.min_sort_key ?? null,
        maxSortKey: r.max_sort_key ?? null,
      });
    }

    const intervalsByConv = new Map<string, RawCoverageInterval[]>();
    const intervalRows = (
      isDmSpace
        ? db
            .prepare(
              `SELECT ci.conversation_key, ci.start_sort_key, ci.end_sort_key, ci.start_message_id,
                      ci.end_message_id, ci.includes_beginning, ci.source_kind, ci.observed_at
               FROM coverage_intervals ci
               JOIN conversations c ON c.conversation_key = ci.conversation_key
               WHERE c.platform = ? AND (c.space_id = '@me' OR (c.space_id IS NULL AND c.scope IN ('dm', 'group')))
               ORDER BY ci.conversation_key ASC, ci.start_sort_key ASC`,
            )
            .all(platform)
        : db
            .prepare(
              `SELECT ci.conversation_key, ci.start_sort_key, ci.end_sort_key, ci.start_message_id,
                      ci.end_message_id, ci.includes_beginning, ci.source_kind, ci.observed_at
               FROM coverage_intervals ci
               JOIN conversations c ON c.conversation_key = ci.conversation_key
               WHERE c.platform = ? AND c.space_id = ?
               ORDER BY ci.conversation_key ASC, ci.start_sort_key ASC`,
            )
            .all(platform, spaceId)
    ) as Array<{
      conversation_key: string;
      start_sort_key: string;
      end_sort_key: string;
      start_message_id: string | null;
      end_message_id: string | null;
      includes_beginning: number;
      source_kind: string;
      observed_at: string;
    }>;
    for (const r of intervalRows) {
      let arr = intervalsByConv.get(r.conversation_key);
      if (!arr) {
        arr = [];
        intervalsByConv.set(r.conversation_key, arr);
      }
      arr.push({
        startSortKey: r.start_sort_key,
        endSortKey: r.end_sort_key,
        startMessageId: r.start_message_id,
        endMessageId: r.end_message_id,
        includesBeginning: r.includes_beginning === 1,
        sourceKind: r.source_kind,
        observedAt: r.observed_at,
      });
    }

    const sessionRows = db
      .prepare(
        `SELECT session_id, platform, started_at, last_seen_at, ended_at, start_reason, end_reason, had_decode_gap
         FROM online_sessions
         WHERE platform = ?
         ORDER BY started_at ASC`,
      )
      .all(platform) as Array<{
      session_id: string;
      platform: string;
      started_at: string;
      last_seen_at: string;
      ended_at: string | null;
      start_reason: string;
      end_reason: string | null;
      had_decode_gap: number;
    }>;
    const onlineSessions: OnlineSessionRecord[] = sessionRows.map((s) => ({
      sessionId: s.session_id,
      platform: s.platform,
      startedAt: s.started_at,
      lastSeenAt: s.last_seen_at,
      endedAt: s.ended_at,
      startReason: s.start_reason,
      endReason: s.end_reason,
      hadDecodeGap: s.had_decode_gap === 1,
    }));
    const precomputedWsIntervals = onlineSessionsToCoverageIntervals(onlineSessions);
    const precomputedHasActiveOnlineSession = onlineSessions.some((s) => s.endedAt === null && !s.hadDecodeGap);

    const categories: CoverageCategoryItem[] = [];
    const allChannels: CoverageChannelItem[] = [];
    const summary = {
      targetChannels: 0,
      completeCount: 0,
      emptyCount: 0,
      gappedCount: 0,
      partialCount: 0,
      unstartedCount: 0,
      excludedCount: 0,
      inaccessibleCount: 0,
      nonTextCount: 0,
      progressRatio: 0,
      totalMessages: 0,
    };

    const countInaccessibleAsTarget = opts.includeInaccessible === true;

    for (const conv of convRows) {
      const convKey = String(conv.conversation_key);
      const scope = String(conv.scope) as ConversationScope;
      const channelId = String(conv.channel_id);
      const channelName = (conv.channel_name as string | null) ?? null;
      const parentId = (conv.parent_channel_id as string | null) ?? null;
      const channelType = typeof conv.channel_type === 'number' ? conv.channel_type : null;
      const position = typeof conv.position === 'number' ? conv.position : null;
      const isArchived = Number(conv.is_archived ?? 0) === 1;
      const inferredReadable = decodeTriStateBool(conv.inferred_readable);
      const channelPolicy = normalizeCrawlPolicy(conv.crawl_policy);
      const reachedBeginning = Number(conv.reached_beginning ?? 0) === 1;
      const remoteLastMessageId =
        typeof conv.remote_last_message_id === 'string' && isSnowflakeId(conv.remote_last_message_id)
          ? conv.remote_last_message_id
          : null;

      if (channelType === 4) {
        categories.push({ channelId, name: channelName, position });
      }

      const msgAgg = msgAggMap.get(convKey);
      const msgCount = msgAgg?.cnt ?? 0;
      summary.totalMessages += msgCount;

      const earliestMsgId =
        msgAgg?.minSortKey && msgAgg.minSortKey.startsWith('sf:')
          ? sortKeyToSnowflake(msgAgg.minSortKey)
          : null;
      const latestMsgId =
        msgAgg?.maxSortKey && msgAgg.maxSortKey.startsWith('sf:')
          ? sortKeyToSnowflake(msgAgg.maxSortKey)
          : null;
      const channelIntervals = intervalsByConv.get(convKey) ?? [];

      const evaluated = evaluateEffectiveCoverage({
        channelIntervals,
        onlineSessions,
        reachedBeginning,
        remoteLastMessageId,
        nowIso,
        precomputedWsIntervals,
        precomputedHasActiveOnlineSession,
      });

      const classified = classifyChannelCoverage({
        channelType,
        channelPolicy,
        spacePolicy,
        reachedBeginning,
        messageCount: msgCount,
        channelIntervals,
        possibleGaps: evaluated.possibleGaps,
        remoteLastMessageId,
      });

      if (classified.status === 'excluded') {
        if (classified.isNonTextChannel) {
          summary.nonTextCount += 1;
        } else {
          summary.excludedCount += 1;
        }
      } else if (!countInaccessibleAsTarget && inferredReadable === false) {
        summary.inaccessibleCount += 1;
      } else {
        summary.targetChannels += 1;
        if (classified.status === 'complete') summary.completeCount += 1;
        else if (classified.status === 'empty') summary.emptyCount += 1;
        else if (classified.status === 'gapped') summary.gappedCount += 1;
        else if (classified.status === 'partial') summary.partialCount += 1;
        else summary.unstartedCount += 1;
      }

      const jumpUrls = buildCoverageJumpUrls({
        platform,
        guildId: isDmSpace ? null : spaceId,
        scope,
        channelId,
        earliestMessageId: earliestMsgId,
        latestMessageId: latestMsgId,
        channelIntervals,
        effectiveIntervals: evaluated.effectiveIntervals,
        possibleGaps: evaluated.possibleGaps,
      });

      const createdAt = isSnowflakeId(channelId)
        ? snowflakeToTimestampIso(channelId)
        : (msgAgg?.earliestAt ?? null);

      allChannels.push({
        conversationKey: convKey,
        platform,
        scope,
        channelId,
        name: channelName,
        parentId,
        channelType,
        position,
        isArchived,
        inferredReadable,
        crawlPolicy: channelPolicy,
        effectivePolicy: classified.effectivePolicy,
        isNonTextChannel: classified.isNonTextChannel,
        status: classified.status,
        reachedBeginning: classified.reachedBeginning,
        messageCount: msgCount,
        createdAt,
        earliestMessageAt: msgAgg?.earliestAt ?? null,
        latestMessageAt: msgAgg?.latestAt ?? null,
        remoteLastMessageId,
        coverageIntervals: channelIntervals.map(toCoverageIntervalRecord),
        possibleGaps: evaluated.possibleGaps,
        channelJumpUrl: jumpUrls.channelJumpUrl,
        oldestJumpUrl: jumpUrls.oldestJumpUrl,
        firstGapJumpUrl: jumpUrls.firstGapJumpUrl,
      });
    }

    summary.progressRatio =
      summary.targetChannels > 0 ? (summary.completeCount + summary.emptyCount) / summary.targetChannels : 0;

    categories.sort((a, b) => {
      const pa = a.position ?? Number.MAX_SAFE_INTEGER;
      const pb = b.position ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return a.channelId.localeCompare(b.channelId);
    });

    const q = opts.q?.trim().toLowerCase() ?? '';
    const includeExcluded = opts.includeExcluded !== false;
    const includeInaccessibleRows = opts.includeInaccessible !== false;
    const includeNonText = opts.includeNonText !== false;

    const filteredChannels = allChannels
      .filter((ch) => {
        if (!includeNonText && ch.isNonTextChannel) return false;
        if (!includeExcluded && ch.status === 'excluded' && !ch.isNonTextChannel) return false;
        if (!includeInaccessibleRows && ch.inferredReadable === false) return false;
        if (opts.status && ch.status !== opts.status) return false;
        if (q) {
          const hayName = (ch.name ?? '').toLowerCase();
          const hayId = ch.channelId.toLowerCase();
          if (!hayName.includes(q) && !hayId.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const pa = a.position ?? Number.MAX_SAFE_INTEGER;
        const pb = b.position ?? Number.MAX_SAFE_INTEGER;
        if (pa !== pb) return pa - pb;
        return a.channelId.localeCompare(b.channelId);
      });

    return {
      platform,
      spaceId,
      name: spaceName,
      isDmSpace,
      crawlPolicy: spacePolicy,
      mentionOptedIn,
      generatedAt: nowIso,
      summary,
      categories,
      channels: filteredChannels,
    };
  }

  setSpaceCrawlPolicy(platform: string, spaceId: string, policy: CrawlPolicy): void {
    const db = this.requireWritableDb();
    const nowIso = new Date().toISOString();
    const cleanPlatform = platform.trim() || 'discord';
    const cleanSpaceId = spaceId.trim();
    if (!cleanSpaceId) {
      throw new Error('spaceId が空です');
    }
    const cleanPolicy = normalizeCrawlPolicy(policy);
    const defaultName = cleanSpaceId === '@me' ? 'DM / グループ DM' : null;
    db.prepare(
      `INSERT INTO spaces(platform, space_id, name, crawl_policy, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(platform, space_id) DO UPDATE SET
         crawl_policy = excluded.crawl_policy,
         updated_at = excluded.updated_at`,
    ).run(cleanPlatform, cleanSpaceId, defaultName, cleanPolicy, nowIso);
  }

  setConversationCrawlPolicy(conversationKey: string, policy: CrawlPolicy): boolean {
    const db = this.requireWritableDb();
    const nowIso = new Date().toISOString();
    const cleanKey = conversationKey.trim();
    if (!cleanKey) return false;
    const cleanPolicy = normalizeCrawlPolicy(policy);
    const res = db
      .prepare('UPDATE conversations SET crawl_policy = ?, updated_at = ? WHERE conversation_key = ?')
      .run(cleanPolicy, nowIso, cleanKey);
    return Number(res.changes ?? 0) > 0;
  }

  getCleStats(nowMs = Date.now()): {
    coursesCount: number;
    activeCoursesCount: number;
    assignmentsCount: number;
    unsubmittedAssignmentsCount: number;
  } {
    const db = this.getReadableDb();
    if (!db) {
      return {
        coursesCount: 0,
        activeCoursesCount: 0,
        assignmentsCount: 0,
        unsubmittedAssignmentsCount: 0,
      };
    }
    try {
      const courses = this.listCleCourses({ includeUnavailable: true }, nowMs);
      const activeCourses = this.listCleCourses({ currentTermOnly: true, includeUnavailable: false }, nowMs);
      const row = db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM cle_assignments) AS assignments_count,
             (SELECT COUNT(*) FROM cle_assignments WHERE submission_status = 'unsubmitted') AS unsubmitted_count`,
        )
        .get() as { assignments_count?: number; unsubmitted_count?: number } | undefined;
      return {
        coursesCount: courses.length,
        activeCoursesCount: activeCourses.length,
        assignmentsCount: Number(row?.assignments_count ?? 0),
        unsubmittedAssignmentsCount: Number(row?.unsubmitted_count ?? 0),
      };
    } catch {
      return {
        coursesCount: 0,
        activeCoursesCount: 0,
        assignmentsCount: 0,
        unsubmittedAssignmentsCount: 0,
      };
    }
  }

  upsertCleCourse(course: CleCourseRecord): void {
    const db = this.requireWritableDb();
    const nowIso = course.updatedAt || new Date().toISOString();
    db.prepare(
      `INSERT INTO cle_courses(
         course_id, course_code, course_name, term_id, term_name,
         term_start_date, term_end_date, ultra_status, is_available, is_closed,
         cle_url, last_synced_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(course_id) DO UPDATE SET
         course_code = excluded.course_code,
         course_name = excluded.course_name,
         term_id = COALESCE(excluded.term_id, cle_courses.term_id),
         term_name = COALESCE(excluded.term_name, cle_courses.term_name),
         term_start_date = COALESCE(excluded.term_start_date, cle_courses.term_start_date),
         term_end_date = COALESCE(excluded.term_end_date, cle_courses.term_end_date),
         ultra_status = excluded.ultra_status,
         is_available = excluded.is_available,
         is_closed = excluded.is_closed,
         cle_url = COALESCE(excluded.cle_url, cle_courses.cle_url),
         last_synced_at = COALESCE(excluded.last_synced_at, cle_courses.last_synced_at),
         updated_at = excluded.updated_at`,
    ).run(
      course.courseId,
      course.courseCode,
      course.courseName,
      course.termId ?? null,
      course.termName ?? null,
      course.termStartDate ?? null,
      course.termEndDate ?? null,
      course.ultraStatus || 'ULTRA',
      course.isAvailable ? 1 : 0,
      course.isClosed ? 1 : 0,
      course.cleUrl ?? null,
      course.lastSyncedAt ?? null,
      nowIso,
    );
  }

  getCleCourse(courseIdOrCode: string): CleCourseRecord | null {
    const db = this.getReadableDb();
    if (!db) return null;
    const key = courseIdOrCode.trim();
    if (!key) return null;
    try {
      const row = db
        .prepare('SELECT * FROM cle_courses WHERE course_id = ? OR course_code = ? LIMIT 1')
        .get(key, key) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        courseId: String(row.course_id),
        courseCode: String(row.course_code),
        courseName: String(row.course_name),
        termId: (row.term_id as string | null) ?? null,
        termName: (row.term_name as string | null) ?? null,
        termStartDate: (row.term_start_date as string | null) ?? null,
        termEndDate: (row.term_end_date as string | null) ?? null,
        ultraStatus: String(row.ultra_status ?? 'ULTRA'),
        isAvailable: Number(row.is_available ?? 0) === 1,
        isClosed: Number(row.is_closed ?? 0) === 1,
        cleUrl: (row.cle_url as string | null) ?? null,
        lastSyncedAt: (row.last_synced_at as string | null) ?? null,
        updatedAt: String(row.updated_at),
      };
    } catch {
      return null;
    }
  }

  listCleCourses(opts: ListCleCoursesOptions = {}, nowMs = Date.now()): CleCourseRecord[] {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      if (!opts.includeUnavailable) {
        where.push('is_available = 1', 'is_closed = 0');
      }
      if (opts.termId && opts.termId.trim()) {
        where.push('term_id = ?');
        params.push(opts.termId.trim());
      }
      if (opts.query && opts.query.trim()) {
        const pattern = buildContainsLikePattern(opts.query.trim());
        where.push(
          "(course_name LIKE ? ESCAPE '\\' OR course_code LIKE ? ESCAPE '\\' OR course_id LIKE ? ESCAPE '\\')",
        );
        params.push(pattern, pattern, pattern);
      }
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM cle_courses ${whereSql} ORDER BY COALESCE(term_start_date, '') DESC, course_code ASC, course_id ASC`)
        .all(...params) as Array<Record<string, unknown>>;

      const courses: CleCourseRecord[] = rows.map((row) => ({
        courseId: String(row.course_id),
        courseCode: String(row.course_code),
        courseName: String(row.course_name),
        termId: (row.term_id as string | null) ?? null,
        termName: (row.term_name as string | null) ?? null,
        termStartDate: (row.term_start_date as string | null) ?? null,
        termEndDate: (row.term_end_date as string | null) ?? null,
        ultraStatus: String(row.ultra_status ?? 'ULTRA'),
        isAvailable: Number(row.is_available ?? 0) === 1,
        isClosed: Number(row.is_closed ?? 0) === 1,
        cleUrl: (row.cle_url as string | null) ?? null,
        lastSyncedAt: (row.last_synced_at as string | null) ?? null,
        updatedAt: String(row.updated_at),
      }));

      if (opts.currentTermOnly && !opts.termId) {
        const activeTermIds = selectLatestActiveTermIds(
          courses
            .filter((c) => c.termId !== null)
            .map((c) => ({
              id: c.termId!,
              name: c.termName,
              startDate: c.termStartDate,
              endDate: c.termEndDate,
              isAvailable: c.isAvailable,
            })),
          nowMs,
        );
        if (activeTermIds.size > 0) {
          return courses.filter((c) => c.termId !== null && activeTermIds.has(c.termId));
        }
      }
      return courses;
    } catch {
      return [];
    }
  }

  upsertCleAssignment(assignment: CleAssignmentRecord): void {
    const db = this.requireWritableDb();
    const nowIso = assignment.updatedAt || new Date().toISOString();
    db.prepare(
      `INSERT INTO cle_assignments(
         course_id, content_id, column_id, title, description, content_handler,
         due_date, submission_status, submitted_at, score, possible_points,
         cle_url, modified_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(course_id, content_id) DO UPDATE SET
         column_id = COALESCE(excluded.column_id, cle_assignments.column_id),
         title = excluded.title,
         description = CASE WHEN excluded.description != '' THEN excluded.description ELSE cle_assignments.description END,
         content_handler = COALESCE(excluded.content_handler, cle_assignments.content_handler),
         due_date = COALESCE(excluded.due_date, cle_assignments.due_date),
         submission_status = excluded.submission_status,
         submitted_at = CASE
           WHEN excluded.submission_status = 'unsubmitted' THEN NULL
           ELSE COALESCE(excluded.submitted_at, cle_assignments.submitted_at)
         END,
         score = COALESCE(excluded.score, cle_assignments.score),
         possible_points = COALESCE(excluded.possible_points, cle_assignments.possible_points),
         cle_url = COALESCE(excluded.cle_url, cle_assignments.cle_url),
         modified_at = COALESCE(excluded.modified_at, cle_assignments.modified_at),
         updated_at = excluded.updated_at`,
    ).run(
      assignment.courseId,
      assignment.contentId,
      assignment.columnId ?? null,
      assignment.title,
      assignment.description ?? '',
      assignment.contentHandler ?? null,
      assignment.dueDate ?? null,
      assignment.submissionStatus,
      assignment.submittedAt ?? null,
      assignment.score ?? null,
      assignment.possiblePoints ?? null,
      assignment.cleUrl ?? null,
      assignment.modifiedAt ?? null,
      nowIso,
    );
  }

  getCleAssignment(courseId: string, contentId: string): CleAssignmentRecord | null {
    const db = this.getReadableDb();
    if (!db) return null;
    try {
      const row = db
        .prepare(
          `SELECT a.*, c.course_code, c.course_name, c.term_id, c.term_name
           FROM cle_assignments a
           LEFT JOIN cle_courses c ON c.course_id = a.course_id
           WHERE a.course_id = ? AND a.content_id = ?`,
        )
        .get(courseId, contentId) as Record<string, unknown> | undefined;
      if (!row) return null;
      return this.mapCleAssignmentRow(db, row);
    } catch {
      return null;
    }
  }

  listCleAssignments(opts: ListCleAssignmentsOptions = {}, nowMs = Date.now()): CleAssignmentRecord[] {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const where: string[] = [];
      const params: SQLInputValue[] = [];
      const status = opts.status ?? 'all';
      if (status !== 'all') {
        where.push('a.submission_status = ?');
        params.push(status);
      }
      if (opts.courseId && opts.courseId.trim()) {
        const cid = opts.courseId.trim();
        where.push('(a.course_id = ? OR c.course_code = ?)');
        params.push(cid, cid);
      }
      if (opts.dueBefore && opts.dueBefore.trim()) {
        const ms = Date.parse(opts.dueBefore.trim());
        const iso = Number.isFinite(ms) ? new Date(ms).toISOString() : opts.dueBefore.trim();
        where.push('a.due_date IS NOT NULL', 'a.due_date <= ?');
        params.push(iso);
      }
      if (opts.includePast === false) {
        const nowIso = new Date(nowMs).toISOString();
        where.push('(a.due_date IS NULL OR a.due_date >= ?)');
        params.push(nowIso);
      }
      const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
      const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
      const rows = db
        .prepare(
          `SELECT a.*, c.course_code, c.course_name, c.term_id, c.term_name
           FROM cle_assignments a
           LEFT JOIN cle_courses c ON c.course_id = a.course_id
           ${whereSql}
           ORDER BY CASE WHEN a.due_date IS NULL THEN 1 ELSE 0 END ASC, a.due_date ASC, a.updated_at DESC
           LIMIT ?`,
        )
        .all(...params, limit) as Array<Record<string, unknown>>;

      return rows.map((row) => this.mapCleAssignmentRow(db, row));
    } catch {
      return [];
    }
  }

  private mapCleAssignmentRow(db: DatabaseSync, row: Record<string, unknown>): CleAssignmentRecord {
    const courseId = String(row.course_id);
    const contentId = String(row.content_id);
    const attRows = db
      .prepare('SELECT * FROM cle_attachment_sync WHERE course_id = ? AND content_id = ? ORDER BY filename ASC')
      .all(courseId, contentId) as Array<Record<string, unknown>>;
    const attachments: CleAssignmentAttachmentRef[] = attRows.map((ar) => {
      const dlStatus = String(ar.download_status ?? 'downloaded') as CleAttachmentSyncStatus;
      return {
        attachmentKey: String(ar.attachment_key),
        filename: String(ar.filename),
        mimeType: (ar.mime_type as string | null) ?? null,
        size: typeof ar.file_size === 'number' ? ar.file_size : null,
        localPath: dlStatus === 'downloaded' ? ((ar.local_path as string | null) ?? null) : null,
        downloadStatus: dlStatus,
        purgedAt: (ar.purged_at as string | null) ?? null,
      };
    });

    return {
      courseId,
      courseCode: (row.course_code as string | null) ?? null,
      courseName: (row.course_name as string | null) ?? null,
      termId: (row.term_id as string | null) ?? null,
      termName: (row.term_name as string | null) ?? null,
      contentId,
      columnId: (row.column_id as string | null) ?? null,
      title: String(row.title),
      description: String(row.description ?? ''),
      contentHandler: (row.content_handler as string | null) ?? null,
      dueDate: (row.due_date as string | null) ?? null,
      submissionStatus: (String(row.submission_status ?? 'unknown') as CleAssignmentSubmissionStatus),
      submittedAt: (row.submitted_at as string | null) ?? null,
      score: typeof row.score === 'number' ? row.score : null,
      possiblePoints: typeof row.possible_points === 'number' ? row.possible_points : null,
      cleUrl: (row.cle_url as string | null) ?? null,
      ...(attachments.length > 0 ? { attachments } : {}),
      modifiedAt: (row.modified_at as string | null) ?? null,
      updatedAt: String(row.updated_at),
    };
  }

  upsertCleAttachmentSync(record: CleAttachmentSyncRecord): void {
    const db = this.requireWritableDb();
    const nowIso = record.updatedAt || new Date().toISOString();
    db.prepare(
      `INSERT INTO cle_attachment_sync(
         attachment_key, course_id, content_id, filename, mime_type,
         source_path, modified_key, file_size, local_path, sha256,
         download_status, downloaded_at, purged_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(attachment_key) DO UPDATE SET
         course_id = excluded.course_id,
         content_id = COALESCE(excluded.content_id, cle_attachment_sync.content_id),
         filename = excluded.filename,
         mime_type = COALESCE(excluded.mime_type, cle_attachment_sync.mime_type),
         source_path = excluded.source_path,
         modified_key = excluded.modified_key,
         file_size = COALESCE(excluded.file_size, cle_attachment_sync.file_size),
         local_path = excluded.local_path,
         sha256 = COALESCE(excluded.sha256, cle_attachment_sync.sha256),
         download_status = excluded.download_status,
         downloaded_at = COALESCE(excluded.downloaded_at, cle_attachment_sync.downloaded_at),
         purged_at = excluded.purged_at,
         updated_at = excluded.updated_at`,
    ).run(
      record.attachmentKey,
      record.courseId,
      record.contentId ?? null,
      record.filename,
      record.mimeType ?? null,
      record.sourcePath,
      record.modifiedKey ?? '',
      record.fileSize ?? null,
      record.localPath ?? null,
      record.sha256 ?? null,
      record.downloadStatus,
      record.downloadedAt ?? null,
      record.purgedAt ?? null,
      nowIso,
    );
  }

  getCleAttachmentSync(attachmentKey: string): CleAttachmentSyncRecord | null {
    const db = this.getReadableDb();
    if (!db) return null;
    try {
      const row = db
        .prepare('SELECT * FROM cle_attachment_sync WHERE attachment_key = ?')
        .get(attachmentKey) as Record<string, unknown> | undefined;
      return row ? this.mapCleAttachmentSyncRow(row) : null;
    } catch {
      return null;
    }
  }

  listCleAttachmentSyncByCourseContent(courseId: string, contentId?: string): CleAttachmentSyncRecord[] {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const rows = contentId
        ? (db
            .prepare('SELECT * FROM cle_attachment_sync WHERE course_id = ? AND content_id = ?')
            .all(courseId, contentId) as Array<Record<string, unknown>>)
        : (db
            .prepare('SELECT * FROM cle_attachment_sync WHERE course_id = ?')
            .all(courseId) as Array<Record<string, unknown>>);
      return rows.map((r) => this.mapCleAttachmentSyncRow(r));
    } catch {
      return [];
    }
  }

  listExpiredCleAttachments(cutoffIso: string): CleAttachmentSyncRecord[] {
    const db = this.getReadableDb();
    if (!db) return [];
    try {
      const rows = db
        .prepare(
          `SELECT * FROM cle_attachment_sync
           WHERE download_status = 'downloaded' AND COALESCE(downloaded_at, updated_at) < ?
           ORDER BY COALESCE(downloaded_at, updated_at) ASC`,
        )
        .all(cutoffIso) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapCleAttachmentSyncRow(r));
    } catch {
      return [];
    }
  }

  markCleAttachmentsPruned(attachmentKeys: readonly string[], nowIso = new Date().toISOString()): number {
    if (attachmentKeys.length === 0) return 0;
    const db = this.requireWritableDb();
    return this.withTransaction(db, () => {
      const stmt = db.prepare(
        `UPDATE cle_attachment_sync
         SET download_status = 'pruned', local_path = NULL, purged_at = ?, updated_at = ?
         WHERE attachment_key = ?`,
      );
      let count = 0;
      for (const key of attachmentKeys) {
        const res = stmt.run(nowIso, nowIso, key);
        count += Number(res.changes ?? 0);
      }
      return count;
    });
  }

  private mapCleAttachmentSyncRow(row: Record<string, unknown>): CleAttachmentSyncRecord {
    return {
      attachmentKey: String(row.attachment_key),
      courseId: String(row.course_id),
      contentId: (row.content_id as string | null) ?? null,
      filename: String(row.filename),
      mimeType: (row.mime_type as string | null) ?? null,
      sourcePath: String(row.source_path),
      modifiedKey: String(row.modified_key ?? ''),
      fileSize: typeof row.file_size === 'number' ? row.file_size : null,
      localPath: (row.local_path as string | null) ?? null,
      sha256: (row.sha256 as string | null) ?? null,
      downloadStatus: String(row.download_status ?? 'downloaded') as CleAttachmentSyncStatus,
      downloadedAt: (row.downloaded_at as string | null) ?? null,
      purgedAt: (row.purged_at as string | null) ?? null,
      updatedAt: String(row.updated_at),
    };
  }

  getStats(): {
    engine: 'sqlite';
    walMode: boolean;
    conversationCount: number;
    totalMessages: number;
    activeMessages: number;
    deletedMessages: number;
    coverageIntervalCount: number;
    onlineSessionActive: boolean;
  } {
    const db = this.getReadableDb();
    if (!db) {
      return {
        engine: 'sqlite',
        walMode: false,
        conversationCount: 0,
        totalMessages: 0,
        activeMessages: 0,
        deletedMessages: 0,
        coverageIntervalCount: 0,
        onlineSessionActive: false,
      };
    }

    const row = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM conversations) AS conversation_count,
           (SELECT COUNT(*) FROM messages) AS total_messages,
           (SELECT COUNT(*) FROM messages WHERE is_deleted = 0) AS active_messages,
           (SELECT COUNT(*) FROM messages WHERE is_deleted = 1) AS deleted_messages,
           (SELECT COUNT(*) FROM coverage_intervals) AS coverage_interval_count,
           (SELECT COUNT(*) FROM online_sessions WHERE ended_at IS NULL AND had_decode_gap = 0) AS active_sessions`,
      )
      .get() as Record<string, unknown> | undefined;

    return {
      engine: 'sqlite',
      walMode: this.walMode,
      conversationCount: Number(row?.conversation_count ?? 0),
      totalMessages: Number(row?.total_messages ?? 0),
      activeMessages: Number(row?.active_messages ?? 0),
      deletedMessages: Number(row?.deleted_messages ?? 0),
      coverageIntervalCount: Number(row?.coverage_interval_count ?? 0),
      onlineSessionActive: Number(row?.active_sessions ?? 0) > 0,
    };
  }

  /**
   * SQLite 接続を安全に閉じる。書込モードでは既定で WAL チェックポイントを実行する。
   */
  close(checkpoint = true): void {
    if (!this.db) return;
    try {
      if (!this.readOnly && checkpoint && this.dbPath !== ':memory:') {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      }
    } catch {
      // チェックポイント失敗時はそのままクローズを続行
    }
    try {
      this.db.close();
    } finally {
      this.db = null;
    }
  }
}
