// マルチ SNS 共通イベントスキーマおよび Orca Webhook・検索・カバレッジ型定義・バリデーション

import { safeTruncate, sanitizeUrl, validateDiscordAttachmentUrl } from './sanitize.js';
import { isSnowflakeId } from './snowflake.js';

export const SCHEMA_VERSION = '1' as const;

export type ConversationScope = 'dm' | 'guild' | 'group' | 'unknown';
export type ForwardReason = 'dm' | 'mention' | 'role_mention' | 'allowed_channel';
export type MessageEventType =
  | 'message_create'
  | 'message_update'
  | 'history_message'
  | 'search_result';
export type DeliveryMode = 'realtime' | 'backfill' | 'search';
export type ActivityEventType = 'reaction_add' | 'thread_create';
export type MessageReferenceType = 'reply' | 'forward';
export type MessageCaptureOrigin =
  | 'ws_create'
  | 'ws_update'
  | 'rest_history'
  | 'rest_search'
  | 'referenced_stub'
  | 'migration_v1'
  | 'ws_delete';

export type AttachmentDownloadStatus =
  | 'pending'
  | 'downloaded'
  | 'skipped_scope'
  | 'skipped_too_large'
  | 'skipped_expired'
  | 'failed'
  | 'pruned';

export type CrawlPolicy = 'default' | 'priority' | 'excluded';

export type ChannelCoverageStatus =
  | 'complete'
  | 'empty'
  | 'gapped'
  | 'partial'
  | 'unstarted'
  | 'excluded';

/**
 * 添付ファイルの非機密メタ情報のみを保持する型。
 * 署名付き CDN URL 等のトークンを含みうるフィールドは永続化・Webhook・MCP 出力へ保持しない。
 */
export interface AttachmentMeta {
  id: string;
  filename: string;
  contentType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  description: string | null;
  /** 一過性フィールド: 拡張 → bridge-daemon 間のダウンロード用（SQLite・pending.json・Webhook・MCP・ログには絶対保存/出力しない） */
  transientDownloadUrl?: string;
  /** ローカル保存済みファイルの絶対パス（出力エンリッチ用・未保存/削除済み時は null） */
  localPath?: string | null;
  /** ローカルダウンロード状態 */
  downloadStatus?: AttachmentDownloadStatus;
}

export interface MentionedUserRef {
  id: string;
  displayName: string;
}

export interface ResolvedUserMention {
  id: string;
  displayName: string | null;
  isSelf: boolean;
}

export interface ResolvedRoleMention {
  id: string;
  name: string | null;
}

export interface ResolvedMentions {
  users: ResolvedUserMention[];
  roles: ResolvedRoleMention[];
}

/**
 * メッセージ／転送メッセージ内 Embed の安全な要約。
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
  sourceJumpUrl?: string | null;
}

/**
 * リプライ参照先メッセージの正規化メタ情報。
 */
export interface MessageReplyRef {
  messageId: string;
  channelId: string | null;
  guildId: string | null;
  authorId: string | null;
  authorName: string | null;
  contentPreview: string | null;
  timestamp: string | null;
  jumpUrl: string | null;
}

/**
 * 部分 MESSAGE_UPDATE 等でペイロードに明示的に含まれていたフィールドを示すフラグ。
 */
export interface MessagePresentFields {
  content?: boolean;
  author?: boolean;
  attachments?: boolean;
  embeds?: boolean;
  forwards?: boolean;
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
  /** 安全な表示名付きメンションユーザー一覧（global_name / username のみ、PII 非参照） */
  mentionedUsers?: MentionedUserRef[];
  mentionedRoleIds?: string[];
  mentionsEveryone?: boolean;
  /** 一過性フィールド: WS MESSAGE_CREATE の送信者ロール一覧（SQLite・pending.json・スナップショットには保存しない） */
  authorRoleIds?: string[];
  repliedToUserId: string | null;
  content: string;
  /** メンション ID を表示名・ロール名へ解決した読みやすいテキスト（出力エンリッチ用） */
  resolvedContent?: string;
  /** 参照されたユーザー・ロールメンションの解決対応表（出力エンリッチ用） */
  resolvedMentions?: ResolvedMentions;
  forwards: ForwardSnapshot[];
  attachments: AttachmentMeta[];
  embedCount: number;
  embeds?: ForwardEmbedSummary[];
  referenceType?: MessageReferenceType | null;
  replyTo?: MessageReplyRef | null;
  partialUpdate?: boolean;
  presentFields?: MessagePresentFields;
  timestamp: string | null;
  editedTimestamp?: string | null;
  editCount?: number;
  isDeleted?: boolean;
  deletedAt?: string | null;
  captureOrigin?: MessageCaptureOrigin;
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

/**
 * メッセージ削除イベント（MESSAGE_DELETE / MESSAGE_DELETE_BULK）。
 */
export interface NormalizedMessageDeleteEvent {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: string;
  source: string;
  eventType: 'message_delete' | 'message_delete_bulk';
  conversationKey: string;
  channelId: string;
  guildId: string | null;
  messageIds: string[];
  deletedAt: string;
}

export type CoverageQueryKind = 'latest' | 'before' | 'after' | 'around';

/**
 * REST GET /channels/{id}/messages の連続取得観測メタ情報。
 * 検索 API（/messages/search）からは絶対に生成しない。
 */
export interface CoverageObservation {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: string;
  conversationKey: string;
  queryKind: CoverageQueryKind;
  anchorMessageId: string | null;
  requestedLimit: number;
  returnedCount: number;
  oldestMessageId: string | null;
  newestMessageId: string | null;
  observedAt: string;
}

/**
 * WebSocket オンライン観測セッションのライフサイクルイベント。
 * sessionId は拡張側でローカル生成したランダム UUID であり、Discord の session_id は絶対に含めない。
 */
export interface OnlineSessionEvent {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: string;
  sessionId: string;
  action: 'start' | 'heartbeat' | 'end';
  reason?: string | null;
  at: string;
  hadDecodeGap?: boolean;
}

export interface SafeRoleDirectoryItem {
  id: string;
  guildId: string;
  name: string;
}

/**
 * オーナー自身のサーバー別所属ロール更新イベント（SQLite self_guild_roles へ永続化可）。
 */
export interface SelfRoleUpdateEvent {
  platform: string;
  guildId: string;
  roleIds: string[];
  source: string;
  updatedAt: string;
}

/**
 * 第三者メンバーのロール更新イベント（bridge-daemon の RAM 限定揮発キャッシュ専用・非永続）。
 */
export interface MemberRoleUpdateEvent {
  platform: string;
  guildId: string;
  userId: string;
  isBot: boolean;
  roleIds: string[];
  updatedAt: string;
}

export interface DirectoryChannelUpdateItem {
  id: string;
  guildId: string | null;
  scope: ConversationScope;
  name: string | null;
  parentId: string | null;
  channelType?: number | null;
  position?: number | null;
  lastMessageId?: string | null;
  isArchived?: boolean | null;
  inferredReadable?: boolean | null;
}

/**
 * Guild（スペース）・チャンネル・ロール名のディレクトリ同期ペイロード。
 */
export interface DirectoryUpdatePayload {
  platform: string;
  source: string;
  selfUserId?: string | null;
  spaces?: Array<{ id: string; name: string | null }>;
  channels?: DirectoryChannelUpdateItem[];
  roles?: SafeRoleDirectoryItem[];
}

/**
 * オーナーの反応シグナル（リアクション付与・メッセージ起点スレッド作成等）の正規化イベント。
 * PII（member 情報・ユーザー名・メール等）は一切含めない。
 */
export interface NormalizedActivityEvent {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: string;
  source: string;
  activityType: ActivityEventType;
  /** 対象メッセージが存在する会話キー（THREAD_CREATE の場合は親チャンネルの conversationKey） */
  conversationKey: string;
  /** 対象メッセージが存在するチャンネル ID（THREAD_CREATE の場合は parent_id） */
  channelId: string;
  guildId: string | null;
  /** 反応対象メッセージ ID（THREAD_CREATE の場合は thread.id === starterMessage.id） */
  targetMessageId: string;
  /** 作成されたスレッド ID（activityType === 'thread_create' 時） */
  threadId?: string | null;
  /** 実行ユーザー ID（selfUserId 未確定時の daemon 側照合用。非自己イベントは破棄し保存しない） */
  actorId: string | null;
  /** アダプタ側で selfUserId と一致確認済みなら true */
  isSelf: boolean;
  /** 任意の非機密絵文字ラベル（診断ログ用、最大 64 文字） */
  emojiName?: string | null;
  /** 発生時刻 (ISO-8601) */
  occurredAt: string;
}

/**
 * 拡張機能 → bridge-daemon (`POST /v1/events`) への原子バッチ送信ペイロード。
 */
export interface IngestBatchPayload {
  events?: NormalizedMessageEvent[];
  deletions?: NormalizedMessageDeleteEvent[];
  activities?: NormalizedActivityEvent[];
  coverageObservations?: CoverageObservation[];
  sessionEvents?: OnlineSessionEvent[];
  directory?: DirectoryUpdatePayload;
  selfRoles?: SelfRoleUpdateEvent[];
  /** 一過性フィールド: 揮発キャッシュ更新専用（SQLite・pending.json・ログには保存しない） */
  memberRoles?: MemberRoleUpdateEvent[];
}

export interface OrcaWebhookMessageItem {
  id: string;
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  mentionsSelf: boolean;
  content: string;
  resolvedContent?: string;
  resolvedMentions?: ResolvedMentions;
  referenceType?: MessageReferenceType | null;
  replyTo?: MessageReplyRef | null;
  forwards: ForwardSnapshot[];
  attachments: AttachmentMeta[];
  timestamp: string | null;
  capturedAt: string;
  jumpUrl: string | null;
  /** このメッセージ単体の通知理由 */
  triggerReason?: ForwardReason;
  /** ロール宛て通知時に一致したオーナー所属ロール ID 一覧 */
  matchedRoleIds?: string[];
  /** ロール ID に対応する表示用ロール名（外部 untrusted テキスト扱い） */
  matchedRoleNames?: string[];
  /** 同ロール他メンバー対応キャンセルの対象だったか */
  peerCancelable?: boolean;
}

export interface OrcaWebhookContextItem {
  id: string;
  authorId: string | null;
  authorName: string;
  isSelf: boolean;
  content: string;
  resolvedContent?: string;
  resolvedMentions?: ResolvedMentions;
  forwardsCount: number;
  attachmentsCount: number;
  timestamp: string | null;
}

export type HandlingStatus =
  | 'unreplied'
  | 'owner_replied'
  | 'owner_reacted'
  | 'peer_handled'
  | 'archived';

export interface WebhookHandlingMeta {
  status: HandlingStatus;
  requiresReplyDraft: boolean;
  ownerReplied: boolean;
  ownerReacted: boolean;
  peerHandled: boolean;
  archived: boolean;
  handledAt: string | null;
  signals?: string[];
}

export interface ResolveWebhookHandlingInput {
  ownerReplied?: boolean;
  ownerReacted?: boolean;
  peerHandled?: boolean;
  archived?: boolean;
  handledAt?: string | number | null;
  signals?: readonly string[];
}

/**
 * 複数の対応シグナルから統一 `handlingStatus` および `handling` メタを優先順位に従って解決する。
 * 優先順位: `owner_replied` > `owner_reacted` > `archived` > `peer_handled` > `unreplied`
 */
export function resolveWebhookHandlingMeta(input: ResolveWebhookHandlingInput = {}): WebhookHandlingMeta {
  const ownerReplied = Boolean(input.ownerReplied);
  const ownerReacted = Boolean(input.ownerReacted);
  const archived = Boolean(input.archived);
  const peerHandled = Boolean(input.peerHandled);

  let status: HandlingStatus = 'unreplied';
  if (ownerReplied) {
    status = 'owner_replied';
  } else if (ownerReacted) {
    status = 'owner_reacted';
  } else if (archived) {
    status = 'archived';
  } else if (peerHandled) {
    status = 'peer_handled';
  }

  let handledAt: string | null = null;
  if (status !== 'unreplied' && input.handledAt !== undefined && input.handledAt !== null) {
    if (typeof input.handledAt === 'number') {
      if (Number.isFinite(input.handledAt) && input.handledAt > 0) {
        handledAt = new Date(input.handledAt).toISOString();
      }
    } else if (typeof input.handledAt === 'string' && input.handledAt.trim().length > 0) {
      const parsed = Date.parse(input.handledAt);
      handledAt = Number.isFinite(parsed) ? new Date(parsed).toISOString() : input.handledAt;
    }
  }

  const signals =
    input.signals && input.signals.length > 0
      ? [...new Set(input.signals.filter((s) => typeof s === 'string' && s.trim().length > 0))]
      : undefined;

  return {
    status,
    requiresReplyDraft: status === 'unreplied',
    ownerReplied,
    ownerReacted,
    peerHandled,
    archived,
    handledAt,
    ...(signals && signals.length > 0 ? { signals } : {}),
  };
}

export interface OrcaWebhookCapabilities {
  canAutoReply: false;
  canDraftInBrowser: false;
}

/**
 * 未反応遅延通知（Sliding Window）および再起動/スリープ復帰猶予のタイミングメタ情報。
 */
export interface OrcaWebhookTimingMeta {
  /** 最初の未反応トリガーメッセージ受信時刻 (ISO-8601) */
  firstUnrepliedAt: string;
  /** 最後の会話アクティビティ（メッセージ/返信/反応）時刻 (ISO-8601) */
  lastMessageAt: string;
  /** Webhook 発火時刻 (ISO-8601) */
  dispatchedAt: string;
  /** 最後のアクティビティからの経過分数 */
  unrepliedMinutes: number;
  /** 最初のトリガー受信からの総経過分数 */
  elapsedMinutes?: number;
  /** 適用された待機時間（ms） */
  delayMs: number;
  /** 最大待機時間上限（ms、0 は無制限） */
  maxWaitMs?: number;
  /** 最大待機上限到達により強制フラッシュされたか */
  flushedByMaxWait?: boolean;
  /** 再起動・スリープ復帰後の遅延確認を経由したか */
  wasRestoredAfterRestart: boolean;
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
  handlingStatus: HandlingStatus;
  handling: WebhookHandlingMeta;
  guild: GuildRef | null;
  channel: { id: string; name: string | null };
  note: string;
  messages: OrcaWebhookMessageItem[];
  recentContext: OrcaWebhookContextItem[];
  capabilities: OrcaWebhookCapabilities;
  timing?: OrcaWebhookTimingMeta;
}

export interface GoogleChatOrcaWebhookMessageItem {
  eventId: string;
  senderName: string;
  senderEmail: string | null;
  isSelf?: boolean;
  text: string;
  sentAt: string;
  receivedAt: string;
  jumpUrl: string | null;
}

export interface GoogleChatOrcaWebhookTimingMeta {
  firstReceivedAt: string;
  lastReceivedAt: string;
  dispatchedAt: string;
  elapsedMs: number;
  debounceMs?: number;
  maxWaitMs?: number;
  quietMs?: number;
  flushedByMaxWait?: boolean;
}

/**
 * Google Chat 外部 Webhook 受信・定期ポーリング後に Orca `webhook.call` へ配送するトップレベルペイロード。
 */
export interface GoogleChatOrcaWebhookPayload {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: 'google_chat';
  scope: string;
  reason: string;
  handlingStatus: HandlingStatus;
  handling: WebhookHandlingMeta;
  conversationKey: string;
  space: {
    id: string;
    name: string;
  };
  threadId: string | null;
  messages: GoogleChatOrcaWebhookMessageItem[];
  timing: GoogleChatOrcaWebhookTimingMeta;
  jumpUrl: string | null;
}

export type GmailForwardReason =
  | 'gmail_allowlist'
  | 'gmail_label'
  | 'gmail_immediate'
  | 'gmail_personal';

export interface GmailOrcaWebhookAttachmentItem {
  filename: string;
  mimeType: string;
  size: number;
}

export interface GmailOrcaWebhookMessageItem {
  messageId: string;
  from: {
    name: string;
    email: string;
  };
  to: string[];
  cc: string[];
  isSelf?: boolean;
  date: string;
  snippet: string;
  bodyText: string;
  attachments: GmailOrcaWebhookAttachmentItem[];
}

export interface GmailOrcaWebhookTimingMeta {
  firstReceivedAt: string;
  lastActivityAt?: string;
  triggeredAt: string;
  dispatchedAt?: string;
  waitingMinutes: number;
  quietMinutes?: number;
  delayMinutes?: number;
  maxWaitMinutes?: number;
  flushedByMaxWait?: boolean;
  immediate: boolean;
}

/**
 * Gmail ローカルポーラーから Orca `webhook.call` へ配送するトップレベルペイロード。
 */
export interface GmailOrcaWebhookPayload {
  platform: 'gmail';
  conversationKey: string;
  scope: 'email';
  reason: GmailForwardReason;
  handlingStatus: HandlingStatus;
  handling: WebhookHandlingMeta;
  threadId: string;
  subject: string;
  matchedRules: string[];
  labels: string[];
  messages: GmailOrcaWebhookMessageItem[];
  timing: GmailOrcaWebhookTimingMeta;
  jumpUrl: string;
}

export type CleAssignmentSubmissionStatus = 'unsubmitted' | 'submitted' | 'graded' | 'unknown';

export interface CleCourseRecord {
  courseId: string;
  courseCode: string;
  courseName: string;
  termId: string | null;
  termName: string | null;
  termStartDate: string | null;
  termEndDate: string | null;
  ultraStatus: string;
  isAvailable: boolean;
  isClosed: boolean;
  cleUrl: string | null;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface CleAssignmentAttachmentRef {
  attachmentKey: string;
  filename: string;
  mimeType: string | null;
  size: number | null;
  localPath: string | null;
  downloadStatus: CleAttachmentSyncStatus | null;
  purgedAt: string | null;
}

export interface CleAssignmentRecord {
  courseId: string;
  courseCode?: string | null;
  courseName?: string | null;
  termId?: string | null;
  termName?: string | null;
  contentId: string;
  columnId: string | null;
  title: string;
  description: string;
  contentHandler: string | null;
  dueDate: string | null;
  submissionStatus: CleAssignmentSubmissionStatus;
  submittedAt: string | null;
  score: number | null;
  possiblePoints: number | null;
  cleUrl: string | null;
  attachments?: CleAssignmentAttachmentRef[];
  modifiedAt: string | null;
  updatedAt: string;
}

export type CleAttachmentSyncStatus = 'downloaded' | 'purged' | 'failed';

export interface CleAttachmentSyncRecord {
  attachmentKey: string;
  courseId: string;
  contentId: string | null;
  filename: string;
  mimeType: string | null;
  sourcePath: string;
  modifiedKey: string;
  fileSize: number | null;
  localPath: string | null;
  sha256: string | null;
  downloadStatus: CleAttachmentSyncStatus;
  downloadedAt: string | null;
  purgedAt: string | null;
  updatedAt: string;
}

export interface ListCleCoursesOptions {
  currentTermOnly?: boolean;
  termId?: string;
  includeUnavailable?: boolean;
  query?: string;
}

export interface ListCleAssignmentsOptions {
  status?: 'unsubmitted' | 'submitted' | 'graded' | 'all';
  courseId?: string;
  dueBefore?: string;
  includePast?: boolean;
  limit?: number;
}

export type CleWebhookChangeEventType =
  | 'assignment_added'
  | 'assignment_updated'
  | 'assignment_submitted'
  | 'material_added'
  | 'announcement_added'
  | 'message_added';

export type CleAuthState = 'ok' | 'mfa_required' | 'auth_failed';

export interface CleWebhookChangeItem {
  id: string;
  eventType: CleWebhookChangeEventType;
  title: string;
  content: string;
  dueDate?: string | null;
  submissionStatus?: CleAssignmentSubmissionStatus;
  submittedAt?: string | null;
  cleUrl?: string | null;
  attachments?: Array<{
    filename: string;
    mimeType: string | null;
    localPath: string | null;
  }>;
  occurredAt: string;
}

export interface CleOrcaWebhookTimingMeta {
  firstDetectedAt: string;
  lastDetectedAt: string;
  dispatchedAt: string;
  quietMinutes: number;
  elapsedMinutes: number;
  debounceMs: number;
  maxWaitMs: number;
  flushedByMaxWait: boolean;
}

/**
 * 大阪大学 CLE 同期から Orca `webhook.call` へ配送するトップレベルペイロード。
 */
export interface CleOrcaWebhookPayload {
  schemaVersion: typeof SCHEMA_VERSION;
  platform: 'cle';
  conversationKey: string;
  scope: 'course' | 'system';
  reason: string;
  eventType: 'course_updates' | 'auth_required';
  course: {
    id: string;
    code: string | null;
    name: string | null;
    termId: string | null;
    termName: string | null;
    cleUrl: string | null;
  } | null;
  authState?: CleAuthState;
  actionRequired?: string;
  eventTypes: Array<CleWebhookChangeEventType | 'auth_required'>;
  messages: CleWebhookChangeItem[];
  timing?: CleOrcaWebhookTimingMeta;
  note: string;
}

export interface CleTermCandidate {
  id: string;
  name?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  isAvailable?: boolean;
}

const PERENNIAL_TERM_MS = 15 * 365 * 24 * 60 * 60 * 1000;

/**
 * 大阪大学 CLE の学期メタ情報（例: 終了日が 10 年後に設定されている学期や「その他」汎用学期を含む）から、
 * 現在日時にアクティブかつ最も直近に開始された「今学期」の termId 集合を堅牢に決定する。
 */
export function selectLatestActiveTermIds(
  terms: readonly CleTermCandidate[],
  nowMs = Date.now(),
): Set<string> {
  const deduped = new Map<string, { id: string; name: string; startMs: number; endMs: number | null; available: boolean }>();
  for (const t of terms) {
    if (!t.id) continue;
    const startMs = t.startDate ? Date.parse(t.startDate) : Number.NaN;
    const endMs = t.endDate ? Date.parse(t.endDate) : Number.NaN;
    const prev = deduped.get(t.id);
    const available = t.isAvailable !== false;
    if (!prev || (!Number.isFinite(prev.startMs) && Number.isFinite(startMs))) {
      deduped.set(t.id, {
        id: t.id,
        name: (t.name ?? '').trim(),
        startMs,
        endMs: Number.isFinite(endMs) ? endMs : null,
        available,
      });
    }
  }

  const list = [...deduped.values()].filter((t) => t.available);
  if (list.length === 0) return new Set();

  const isPerennial = (t: { name: string; startMs: number; endMs: number | null }): boolean => {
    if (t.name === 'その他' || t.name.toLowerCase() === 'other') return true;
    if (Number.isFinite(t.startMs) && t.endMs !== null && t.endMs - t.startMs > PERENNIAL_TERM_MS) {
      return true;
    }
    return false;
  };

  const startedActive = list.filter(
    (t) =>
      Number.isFinite(t.startMs) &&
      t.startMs <= nowMs &&
      (t.endMs === null || t.endMs >= nowMs),
  );
  const startedAny = list.filter((t) => Number.isFinite(t.startMs) && t.startMs <= nowMs);

  const pool =
    startedActive.length > 0
      ? startedActive
      : startedAny.length > 0
        ? startedAny
        : list;

  const nonPerennial = pool.filter((t) => !isPerennial(t));
  const candidates = nonPerennial.length > 0 ? nonPerennial : pool;

  const dated = candidates.filter((t) => Number.isFinite(t.startMs));
  if (dated.length === 0) {
    return new Set(candidates.map((c) => c.id));
  }

  const maxStartMs = Math.max(...dated.map((d) => d.startMs));
  return new Set(dated.filter((d) => d.startMs === maxStartMs).map((d) => d.id));
}

export type AnyOrcaWebhookPayload =
  | OrcaWebhookPayload
  | GoogleChatOrcaWebhookPayload
  | GmailOrcaWebhookPayload
  | CleOrcaWebhookPayload;

/**
 * 観測済みサーバー／スペースの集計サマリ（読み取り専用 API・CLI・MCP 用）。
 */
export interface SpaceSummary {
  platform: string;
  spaceId: string;
  name: string | null;
  channelCount: number;
  messageCount: number;
  lastMessageAt: string | null;
  mentionOptedIn: boolean;
  selfRoleCount?: number;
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
  reachedBeginning?: boolean;
  earliestMessageAt?: string | null;
  coverageIntervalCount?: number;
}

export interface CoverageIntervalRecord {
  startSortKey: string;
  endSortKey: string;
  startMessageId: string | null;
  endMessageId: string | null;
  startTimestamp: string | null;
  endTimestamp: string | null;
  includesBeginning: boolean;
  sourceKind: string;
  observedAt: string;
}

export interface OnlineSessionRecord {
  sessionId: string;
  platform: string;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  startReason: string;
  endReason: string | null;
  hadDecodeGap: boolean;
}

export interface CoverageGap {
  from: string | null;
  to: string | null;
  reason:
    | 'before_earliest_capture'
    | 'between_intervals'
    | 'ws_offline'
    | 'decode_gap'
    | 'no_coverage'
    | 'behind_remote_head';
}

export interface ChannelCoverageReport {
  conversationKey: string;
  platform: string;
  scope: ConversationScope;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null } | null;
  reachedBeginning: boolean;
  messageCount: number;
  earliestMessageAt: string | null;
  latestMessageAt: string | null;
  coverageIntervals: CoverageIntervalRecord[];
  onlineSessions: OnlineSessionRecord[];
  possibleGaps: CoverageGap[];
  channelJumpUrl: string | null;
  status?: ChannelCoverageStatus;
  channelType?: number | null;
  position?: number | null;
  isArchived?: boolean | null;
  inferredReadable?: boolean | null;
  crawlPolicy?: CrawlPolicy;
  remoteLastMessageId?: string | null;
  createdAt?: string | null;
  oldestJumpUrl?: string | null;
  firstGapJumpUrl?: string | null;
  hasActiveOnlineSession?: boolean;
}

export interface CoverageSpaceSummaryItem {
  platform: string;
  spaceId: string;
  name: string | null;
  isDmSpace: boolean;
  crawlPolicy: CrawlPolicy;
  mentionOptedIn: boolean;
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
  progressRatio: number;
  messageCount: number;
  lastMessageAt: string | null;
  selfRoleCount: number;
}

export interface CoverageSummaryResult {
  platform: string;
  generatedAt: string;
  totals: {
    spaceCount: number;
    targetChannels: number;
    completeCount: number;
    emptyCount: number;
    gappedCount: number;
    partialCount: number;
    unstartedCount: number;
    excludedCount: number;
    inaccessibleCount: number;
    nonTextCount: number;
    progressRatio: number;
    totalMessages: number;
  };
  spaces: CoverageSpaceSummaryItem[];
}

export interface CoverageCategoryItem {
  channelId: string;
  name: string | null;
  position: number | null;
}

export interface CoverageChannelItem {
  conversationKey: string;
  platform: string;
  scope: ConversationScope;
  channelId: string;
  name: string | null;
  parentId: string | null;
  channelType: number | null;
  position: number | null;
  isArchived: boolean;
  inferredReadable: boolean | null;
  crawlPolicy: CrawlPolicy;
  effectivePolicy: CrawlPolicy;
  isNonTextChannel: boolean;
  status: ChannelCoverageStatus;
  reachedBeginning: boolean;
  messageCount: number;
  createdAt: string | null;
  earliestMessageAt: string | null;
  latestMessageAt: string | null;
  remoteLastMessageId: string | null;
  coverageIntervals: CoverageIntervalRecord[];
  possibleGaps: CoverageGap[];
  channelJumpUrl: string | null;
  oldestJumpUrl: string | null;
  firstGapJumpUrl: string | null;
}

export interface SpaceCoverageResult {
  platform: string;
  spaceId: string;
  name: string | null;
  isDmSpace: boolean;
  crawlPolicy: CrawlPolicy;
  mentionOptedIn: boolean;
  generatedAt: string;
  summary: {
    targetChannels: number;
    completeCount: number;
    emptyCount: number;
    gappedCount: number;
    partialCount: number;
    unstartedCount: number;
    excludedCount: number;
    inaccessibleCount: number;
    nonTextCount: number;
    progressRatio: number;
    totalMessages: number;
  };
  categories: CoverageCategoryItem[];
  channels: CoverageChannelItem[];
}

export type SearchSortOrder = 'newest' | 'oldest' | 'relevance' | 'hybrid';

export type SearchQueryMode = 'filter_only' | 'fts5_trigram' | 'fts5_bigram' | 'like_fallback' | 'hybrid';

export interface SearchMessagesOptions {
  query?: string;
  platform?: string;
  scope?: ConversationScope;
  guildId?: string;
  guildName?: string;
  channelId?: string;
  channelName?: string;
  conversationKey?: string;
  authorId?: string;
  authorName?: string;
  after?: string;
  before?: string;
  hasAttachments?: boolean;
  hasForwards?: boolean;
  hasUrl?: boolean;
  isArchived?: boolean;
  crawlPolicy?: CrawlPolicy | string;
  isSelf?: boolean;
  mentionsSelf?: boolean;
  authorIsBot?: boolean;
  includeDeleted?: boolean;
  includeTotalCount?: boolean;
  sort?: SearchSortOrder;
  limit?: number;
  offset?: number;
}

export interface SearchMessageHit {
  conversationKey: string;
  platform: string;
  scope: ConversationScope;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null };
  message: NormalizedMessageBody & { snippet?: string | null };
  score?: number | null;
}

export interface SearchMessagesResult {
  queryMeta: {
    effectiveQuery: string;
    mode: SearchQueryMode;
    ftsTerms: string[];
    bigramTerms: string[];
    likeTerms: string[];
    excludeTerms: string[];
    totalCount: number | null;
    totalMatched: number | null;
    returnedCount: number;
    hasMore: boolean;
  };
  results: SearchMessageHit[];
  coverageNotice: {
    indexedConversationsCount: number;
    indexedMessagesCount: number;
    channelCoverage: ChannelCoverageReport | null;
    disclaimer: string;
  };
}

export interface ResolvedReplyReference {
  foundInLocalDb: boolean;
  messageId: string;
  conversationKey: string | null;
  message: NormalizedMessageEvent | null;
  jumpUrl: string | null;
}

export interface ResolvedForwardSource {
  foundInLocalDb: boolean;
  sourceGuildId: string | null;
  sourceChannelId: string | null;
  sourceMessageId: string | null;
  surroundingAvailable: boolean;
  message: NormalizedMessageEvent | null;
  jumpUrl: string | null;
}

export interface MessageContextCoverage {
  targetFound: boolean;
  beforeComplete: boolean;
  afterComplete: boolean;
  hasBeforeGap: boolean;
  hasAfterGap: boolean;
  reachedBeginning: boolean;
  contiguousIntervalContainingTarget: {
    startMessageId: string | null;
    endMessageId: string | null;
    startTimestamp: string | null;
    endTimestamp: string | null;
  } | null;
  suggestedJumpUrl: string | null;
  captureHint: string | null;
}

export interface MessageContextResult {
  conversationKey: string;
  messageId: string;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null } | null;
  target: NormalizedMessageEvent | null;
  targetJumpUrl: string | null;
  before: NormalizedMessageEvent[];
  after: NormalizedMessageEvent[];
  resolvedReferences?: {
    replyTarget?: ResolvedReplyReference | null;
    forwardSources?: ResolvedForwardSource[];
  };
  coverage?: MessageContextCoverage;
}

export interface ListActiveConversationsOptions {
  after?: string;
  before?: string;
  platform?: string;
  scope?: ConversationScope;
  guildId?: string;
  guildName?: string;
  limit?: number;
}

export interface ActiveConversationSummary {
  conversationKey: string;
  platform: string;
  scope: ConversationScope;
  guild: GuildRef | null;
  channel: { id: string; name: string | null; parentId: string | null };
  messageCountInRange: number;
  selfMessageCountInRange: number;
  otherMessageCountInRange: number;
  firstMessageAt: string;
  lastMessageAt: string;
  hasAttachmentsInRange: boolean;
  participants: string[];
  channelJumpUrl: string | null;
}

export interface ListActiveConversationsResult {
  after: string;
  before: string | null;
  count: number;
  conversations: ActiveConversationSummary[];
}

export interface GetMessagesInRangeOptions {
  conversationKey: string;
  after: string;
  before?: string;
  afterMessageId?: string;
  limit?: number;
  includeDeleted?: boolean;
}

export interface GetMessagesInRangeResult {
  conversationKey: string;
  after: string;
  before: string | null;
  messages: NormalizedMessageEvent[];
  hasMore: boolean;
  nextAfterMessageId: string | null;
  coverage: ChannelCoverageReport;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

const VALID_SCOPES = new Set<ConversationScope>(['dm', 'guild', 'group', 'unknown']);
const VALID_EVENT_TYPES = new Set<MessageEventType>([
  'message_create',
  'message_update',
  'history_message',
  'search_result',
]);
const VALID_DELIVERY_MODES = new Set<DeliveryMode>(['realtime', 'backfill', 'search']);
const VALID_CAPTURE_ORIGINS = new Set<MessageCaptureOrigin>([
  'ws_create',
  'ws_update',
  'rest_history',
  'rest_search',
  'referenced_stub',
  'migration_v1',
  'ws_delete',
]);
const VALID_COVERAGE_KINDS = new Set<CoverageQueryKind>(['latest', 'before', 'after', 'around']);
const VALID_SESSION_ACTIONS = new Set<'start' | 'heartbeat' | 'end'>(['start', 'heartbeat', 'end']);
const VALID_ACTIVITY_TYPES = new Set<ActivityEventType>(['reaction_add', 'thread_create']);

function asNonEmptyString(value: unknown, maxLength = 200): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? safeTruncate(trimmed, maxLength) : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * ロール ID 配列を Snowflake ホワイトリストで検証・重複排除し、@everyone 互換（roleId === guildId）を除外する。
 */
export function sanitizeSafeRoleIds(rawRoles: unknown, guildId: string | null = null): string[] {
  if (!Array.isArray(rawRoles)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawRoles) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!isSnowflakeId(id) || (guildId && id === guildId)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= 250) break;
    }
  }
  return out;
}

/**
 * ロール表示名から制御文字を除去し安全に切り詰める。
 */
export function sanitizeSafeRoleName(rawName: unknown, maxLength = 80): string | null {
  if (typeof rawName !== 'string') return null;
  const cleaned = rawName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return cleaned.length > 0 ? safeTruncate(cleaned, maxLength) : null;
}

/**
 * 添付メタ情報のホワイトリスト正規化。
 * `allowTransientUrl: true` の場合のみ検証済みの `transientDownloadUrl` を一時保持する（SQLite / ログ / Webhook / MCP には非永続）。
 * 生の `url` / `proxy_url` 等は常に破棄する。
 */
export function sanitizeAttachmentMeta(
  raw: unknown,
  opts: { allowTransientUrl?: boolean } = {},
): AttachmentMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = asNonEmptyString(obj.id, 120);
  const filename = asNonEmptyString(obj.filename, 240);
  if (!id || !filename) return null;

  const meta: AttachmentMeta = {
    id,
    filename,
    contentType: asNonEmptyString(obj.contentType ?? obj.content_type, 120),
    size: asNullableNumber(obj.size),
    width: asNullableNumber(obj.width),
    height: asNullableNumber(obj.height),
    description: asNonEmptyString(obj.description, 300),
  };

  if (opts.allowTransientUrl) {
    const validTransientUrl = validateDiscordAttachmentUrl(obj.transientDownloadUrl);
    if (validTransientUrl) {
      meta.transientDownloadUrl = validTransientUrl;
    }
  }

  return meta;
}

/**
 * 永続化・Webhook・MCP 出力向けに一過性フィールド（transientDownloadUrl）を確実に除去する。
 */
export function stripTransientAttachmentUrl(att: AttachmentMeta): AttachmentMeta {
  if (!('transientDownloadUrl' in att)) return { ...att };
  const { transientDownloadUrl: _dropped, ...rest } = att;
  return rest;
}

/**
 * Embed 要約配列のホワイトリスト正規化。URL は必ず sanitizeUrl を通す。
 */
export function sanitizeEmbedSummaries(raw: unknown): ForwardEmbedSummary[] {
  if (!Array.isArray(raw)) return [];
  const embeds: ForwardEmbedSummary[] = [];
  for (const item of raw.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue;
    const e = item as Record<string, unknown>;
    const title = asNonEmptyString(e.title, 200);
    const description = asNonEmptyString(e.description, 500);
    const rawUrl = typeof e.url === 'string' && e.url.trim().length > 0 ? sanitizeUrl(e.url.trim()) : null;
    if (title || description || rawUrl) {
      embeds.push({ title, description, url: rawUrl });
    }
  }
  return embeds;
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

  const embeds = sanitizeEmbedSummaries(obj.embeds);
  const rawSourceJumpUrl =
    typeof obj.sourceJumpUrl === 'string' && obj.sourceJumpUrl.trim().length > 0
      ? sanitizeUrl(obj.sourceJumpUrl.trim())
      : null;

  const snapshot: ForwardSnapshot = {
    content,
    timestamp,
    attachments,
    embeds,
    sourceChannelId: asNonEmptyString(obj.sourceChannelId, 120),
    sourceGuildId: asNonEmptyString(obj.sourceGuildId, 120),
    sourceMessageId: asNonEmptyString(obj.sourceMessageId, 120),
  };
  if (rawSourceJumpUrl !== null) {
    snapshot.sourceJumpUrl = rawSourceJumpUrl;
  }
  return snapshot;
}

/**
 * リプライ参照先情報のホワイトリスト正規化。
 */
export function sanitizeMessageReplyRef(raw: unknown): MessageReplyRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const messageId = asNonEmptyString(obj.messageId, 120);
  if (!messageId) return null;

  const rawJumpUrl =
    typeof obj.jumpUrl === 'string' && obj.jumpUrl.trim().length > 0 ? sanitizeUrl(obj.jumpUrl.trim()) : null;

  return {
    messageId,
    channelId: asNonEmptyString(obj.channelId, 120),
    guildId: asNonEmptyString(obj.guildId, 120),
    authorId: asNonEmptyString(obj.authorId, 120),
    authorName: asNonEmptyString(obj.authorName, 120),
    contentPreview: typeof obj.contentPreview === 'string' ? safeTruncate(obj.contentPreview, 300) : null,
    timestamp: asNonEmptyString(obj.timestamp, 64),
    jumpUrl: rawJumpUrl,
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

  const mentionedUsers: MentionedUserRef[] = [];
  const seenMentionedUserIds = new Set<string>();
  if (Array.isArray(m.mentionedUsers)) {
    for (const u of m.mentionedUsers.slice(0, 50)) {
      if (!u || typeof u !== 'object') continue;
      const uo = u as Record<string, unknown>;
      const uid = asNonEmptyString(uo.id, 120);
      const displayName = sanitizeSafeRoleName(uo.displayName, 120);
      if (uid && displayName && !seenMentionedUserIds.has(uid)) {
        seenMentionedUserIds.add(uid);
        mentionedUsers.push({ id: uid, displayName });
        if (!mentionedUserIds.includes(uid)) {
          mentionedUserIds.push(uid);
        }
      }
    }
  }

  const mentionedRoleIds = sanitizeSafeRoleIds(m.mentionedRoleIds, guild?.id ?? null);
  const authorRoleIds = sanitizeSafeRoleIds(m.authorRoleIds, guild?.id ?? null);

  const attachments: AttachmentMeta[] = [];
  if (Array.isArray(m.attachments)) {
    for (const att of m.attachments.slice(0, 20)) {
      const normalized = sanitizeAttachmentMeta(att, { allowTransientUrl: true });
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

  const embeds = sanitizeEmbedSummaries(m.embeds);
  const replyTo = sanitizeMessageReplyRef(m.replyTo);
  const referenceType: MessageReferenceType | null | undefined =
    m.referenceType === 'reply' || m.referenceType === 'forward'
      ? m.referenceType
      : m.referenceType === null
        ? null
        : undefined;

  let presentFields: MessagePresentFields | undefined;
  if (m.presentFields && typeof m.presentFields === 'object') {
    const pf = m.presentFields as Record<string, unknown>;
    presentFields = {
      ...(typeof pf.content === 'boolean' ? { content: pf.content } : {}),
      ...(typeof pf.author === 'boolean' ? { author: pf.author } : {}),
      ...(typeof pf.attachments === 'boolean' ? { attachments: pf.attachments } : {}),
      ...(typeof pf.embeds === 'boolean' ? { embeds: pf.embeds } : {}),
      ...(typeof pf.forwards === 'boolean' ? { forwards: pf.forwards } : {}),
    };
  }

  const captureOrigin =
    typeof m.captureOrigin === 'string' && VALID_CAPTURE_ORIGINS.has(m.captureOrigin as MessageCaptureOrigin)
      ? (m.captureOrigin as MessageCaptureOrigin)
      : undefined;

  const rawJumpUrl =
    typeof m.jumpUrl === 'string' && m.jumpUrl.trim().length > 0 ? sanitizeUrl(m.jumpUrl.trim()) : null;

  const message: NormalizedMessageBody = {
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
    embedCount: asNullableNumber(m.embedCount) ?? embeds.length,
    timestamp: asNonEmptyString(m.timestamp, 64),
    capturedAt,
    jumpUrl: rawJumpUrl,
  };

  if (mentionedUsers.length > 0) message.mentionedUsers = mentionedUsers;
  if (mentionedRoleIds.length > 0) message.mentionedRoleIds = mentionedRoleIds;
  if (typeof m.mentionsEveryone === 'boolean') message.mentionsEveryone = m.mentionsEveryone;
  if (Array.isArray(m.authorRoleIds)) message.authorRoleIds = authorRoleIds;
  if (embeds.length > 0) message.embeds = embeds;
  if (referenceType !== undefined) message.referenceType = referenceType;
  if (replyTo) message.replyTo = replyTo;
  if (typeof m.partialUpdate === 'boolean') message.partialUpdate = m.partialUpdate;
  if (presentFields) message.presentFields = presentFields;
  if (m.editedTimestamp !== undefined) message.editedTimestamp = asNonEmptyString(m.editedTimestamp, 64);
  if (typeof m.isDeleted === 'boolean') message.isDeleted = m.isDeleted;
  if (m.deletedAt !== undefined) message.deletedAt = asNonEmptyString(m.deletedAt, 64);
  if (captureOrigin) message.captureOrigin = captureOrigin;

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
      message,
    },
  };
}

/**
 * メッセージ削除イベントのホワイトリスト検証。
 */
export function parseNormalizedMessageDeleteEvent(
  input: unknown,
): ValidationResult<NormalizedMessageDeleteEvent> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '削除イベントは JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `未対応の schemaVersion です: ${String(obj.schemaVersion)}` };
  }
  const platform = asNonEmptyString(obj.platform, 40);
  const source = asNonEmptyString(obj.source, 60);
  const conversationKey = asNonEmptyString(obj.conversationKey, 180);
  const channelId = asNonEmptyString(obj.channelId, 120);
  const eventType = obj.eventType;
  if (eventType !== 'message_delete' && eventType !== 'message_delete_bulk') {
    return { ok: false, error: `不正な削除 eventType です: ${String(eventType)}` };
  }
  if (!platform || !source || !conversationKey || !channelId) {
    return { ok: false, error: '削除イベントの必須項目が不足しています' };
  }

  const messageIds: string[] = [];
  if (Array.isArray(obj.messageIds)) {
    for (const rawId of obj.messageIds.slice(0, 500)) {
      const id = asNonEmptyString(rawId, 120);
      if (id && !messageIds.includes(id)) {
        messageIds.push(id);
      }
    }
  }
  if (messageIds.length === 0) {
    return { ok: false, error: '削除対象の messageIds が空です' };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      platform,
      source,
      eventType,
      conversationKey,
      channelId,
      guildId: asNonEmptyString(obj.guildId, 120),
      messageIds,
      deletedAt: asNonEmptyString(obj.deletedAt, 64) ?? new Date().toISOString(),
    },
  };
}

/**
 * カバレッジ観測メタ情報のホワイトリスト検証。
 */
export function parseCoverageObservation(input: unknown): ValidationResult<CoverageObservation> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'カバレッジ観測は JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `未対応の schemaVersion です: ${String(obj.schemaVersion)}` };
  }
  const platform = asNonEmptyString(obj.platform, 40);
  const conversationKey = asNonEmptyString(obj.conversationKey, 180);
  const queryKind = obj.queryKind as CoverageQueryKind;
  if (!platform || !conversationKey || !VALID_COVERAGE_KINDS.has(queryKind)) {
    return { ok: false, error: 'カバレッジ観測の必須項目が不正です' };
  }
  const requestedLimit = asNullableNumber(obj.requestedLimit);
  const returnedCount = asNullableNumber(obj.returnedCount);
  if (requestedLimit === null || requestedLimit < 1 || returnedCount === null) {
    return { ok: false, error: 'requestedLimit または returnedCount が不正です' };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      platform,
      conversationKey,
      queryKind,
      anchorMessageId: asNonEmptyString(obj.anchorMessageId, 120),
      requestedLimit: Math.min(200, Math.floor(requestedLimit)),
      returnedCount: Math.floor(returnedCount),
      oldestMessageId: asNonEmptyString(obj.oldestMessageId, 120),
      newestMessageId: asNonEmptyString(obj.newestMessageId, 120),
      observedAt: asNonEmptyString(obj.observedAt, 64) ?? new Date().toISOString(),
    },
  };
}

/**
 * WebSocket オンラインセッションイベントのホワイトリスト検証。
 */
export function parseOnlineSessionEvent(input: unknown): ValidationResult<OnlineSessionEvent> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'セッションイベントは JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `未対応の schemaVersion です: ${String(obj.schemaVersion)}` };
  }
  const platform = asNonEmptyString(obj.platform, 40);
  const sessionId = asNonEmptyString(obj.sessionId, 120);
  const action = obj.action as 'start' | 'heartbeat' | 'end';
  if (!platform || !sessionId || !VALID_SESSION_ACTIONS.has(action)) {
    return { ok: false, error: 'セッションイベントの必須項目が不正です' };
  }

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      platform,
      sessionId,
      action,
      reason: asNonEmptyString(obj.reason, 80),
      at: asNonEmptyString(obj.at, 64) ?? new Date().toISOString(),
      hadDecodeGap: typeof obj.hadDecodeGap === 'boolean' ? obj.hadDecodeGap : undefined,
    },
  };
}

/**
 * ディレクトリ更新ペイロードのホワイトリスト検証。
 */
export function parseDirectoryUpdate(input: unknown): ValidationResult<DirectoryUpdatePayload> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'ディレクトリ更新は JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  const platform = asNonEmptyString(obj.platform, 40);
  const source = asNonEmptyString(obj.source, 60);
  if (!platform || !source) {
    return { ok: false, error: 'ディレクトリ更新の platform / source が必須です' };
  }

  const spaces: Array<{ id: string; name: string | null }> = [];
  if (Array.isArray(obj.spaces)) {
    for (const s of obj.spaces.slice(0, 500)) {
      if (!s || typeof s !== 'object') continue;
      const so = s as Record<string, unknown>;
      const id = asNonEmptyString(so.id, 120);
      if (id) {
        spaces.push({ id, name: asNonEmptyString(so.name, 120) });
      }
    }
  }

  const channels: DirectoryChannelUpdateItem[] = [];
  if (Array.isArray(obj.channels)) {
    for (const ch of obj.channels.slice(0, 5000)) {
      if (!ch || typeof ch !== 'object') continue;
      const co = ch as Record<string, unknown>;
      const id = asNonEmptyString(co.id, 120);
      const scope = co.scope as ConversationScope;
      if (id && VALID_SCOPES.has(scope)) {
        const item: DirectoryChannelUpdateItem = {
          id,
          guildId: asNonEmptyString(co.guildId, 120),
          scope,
          name: asNonEmptyString(co.name, 120),
          parentId: asNonEmptyString(co.parentId, 120),
        };
        if (typeof co.channelType === 'number' && Number.isInteger(co.channelType) && co.channelType >= 0 && co.channelType <= 255) {
          item.channelType = co.channelType;
        } else if (co.channelType === null) {
          item.channelType = null;
        }
        if (typeof co.position === 'number' && Number.isInteger(co.position) && co.position >= -1000 && co.position <= 100000) {
          item.position = co.position;
        } else if (co.position === null) {
          item.position = null;
        }
        if ('lastMessageId' in co) {
          if (co.lastMessageId === null) {
            item.lastMessageId = null;
          } else if (typeof co.lastMessageId === 'string') {
            const trimmedLm = co.lastMessageId.trim();
            if (isSnowflakeId(trimmedLm)) {
              item.lastMessageId = trimmedLm;
            }
          }
        }
        if (typeof co.isArchived === 'boolean' || co.isArchived === null) {
          item.isArchived = co.isArchived;
        }
        if (typeof co.inferredReadable === 'boolean' || co.inferredReadable === null) {
          item.inferredReadable = co.inferredReadable;
        }
        channels.push(item);
      }
    }
  }

  const roles: SafeRoleDirectoryItem[] = [];
  if (Array.isArray(obj.roles)) {
    for (const r of obj.roles.slice(0, 5000)) {
      if (!r || typeof r !== 'object') continue;
      const ro = r as Record<string, unknown>;
      const id = typeof ro.id === 'string' ? ro.id.trim() : '';
      const guildId = typeof ro.guildId === 'string' ? ro.guildId.trim() : '';
      const name = sanitizeSafeRoleName(ro.name, 80);
      if (isSnowflakeId(id) && isSnowflakeId(guildId) && id !== guildId && name && name !== '@everyone') {
        roles.push({ id, guildId, name });
      }
    }
  }

  const selfUserId = asNonEmptyString(obj.selfUserId, 120);

  return {
    ok: true,
    value: {
      platform,
      source,
      ...(selfUserId ? { selfUserId } : {}),
      spaces,
      channels,
      ...(roles.length > 0 ? { roles } : {}),
    },
  };
}

/**
 * オーナー自身のサーバー別所属ロール更新イベントをホワイトリスト検証する。
 */
export function parseSelfRoleUpdateEvent(input: unknown): ValidationResult<SelfRoleUpdateEvent> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '自己ロール更新は JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  const platform = asNonEmptyString(obj.platform, 40);
  const guildId = typeof obj.guildId === 'string' ? obj.guildId.trim() : '';
  const source = asNonEmptyString(obj.source, 60) ?? 'browser-cdp';
  if (!platform || !isSnowflakeId(guildId)) {
    return { ok: false, error: '自己ロール更新の platform / guildId が不正です' };
  }
  if (!Array.isArray(obj.roleIds)) {
    return { ok: false, error: '自己ロール更新の roleIds は配列である必要があります' };
  }
  return {
    ok: true,
    value: {
      platform,
      guildId,
      roleIds: sanitizeSafeRoleIds(obj.roleIds, guildId),
      source,
      updatedAt: asNonEmptyString(obj.updatedAt, 64) ?? new Date().toISOString(),
    },
  };
}

/**
 * 第三者メンバーのロール更新イベントをホワイトリスト検証する（揮発キャッシュ更新専用・非永続）。
 */
export function parseMemberRoleUpdateEvent(input: unknown): ValidationResult<MemberRoleUpdateEvent> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'メンバーロール更新は JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  const platform = asNonEmptyString(obj.platform, 40);
  const guildId = typeof obj.guildId === 'string' ? obj.guildId.trim() : '';
  const userId = asNonEmptyString(obj.userId, 120);
  if (!platform || !isSnowflakeId(guildId) || !userId) {
    return { ok: false, error: 'メンバーロール更新の必須項目が不正です' };
  }
  if (!Array.isArray(obj.roleIds)) {
    return { ok: false, error: 'メンバーロール更新の roleIds は配列である必要があります' };
  }
  return {
    ok: true,
    value: {
      platform,
      guildId,
      userId,
      isBot: Boolean(obj.isBot),
      roleIds: sanitizeSafeRoleIds(obj.roleIds, guildId),
      updatedAt: asNonEmptyString(obj.updatedAt, 64) ?? new Date().toISOString(),
    },
  };
}

/**
 * 反応シグナルイベント（リアクション・スレッド作成等）の厳密なホワイトリスト検証。
 * member / user / token 等の未知フィールドは構造上すべて破棄する。
 */
export function parseNormalizedActivityEvent(input: unknown): ValidationResult<NormalizedActivityEvent> {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '反応イベントは JSON オブジェクトである必要があります' };
  }
  const obj = input as Record<string, unknown>;
  if (obj.schemaVersion !== SCHEMA_VERSION) {
    return { ok: false, error: `未対応の schemaVersion です: ${String(obj.schemaVersion)}` };
  }
  const platform = asNonEmptyString(obj.platform, 40);
  const source = asNonEmptyString(obj.source, 60);
  const activityType = obj.activityType as ActivityEventType;
  const conversationKey = asNonEmptyString(obj.conversationKey, 180);
  const channelId = asNonEmptyString(obj.channelId, 120);
  const targetMessageId = asNonEmptyString(obj.targetMessageId, 120);

  if (!platform || !source || !VALID_ACTIVITY_TYPES.has(activityType) || !conversationKey || !channelId || !targetMessageId) {
    return { ok: false, error: '反応イベントの必須項目が不正です' };
  }

  const threadId = obj.threadId !== undefined ? asNonEmptyString(obj.threadId, 120) : undefined;
  const emojiName = obj.emojiName !== undefined ? asNonEmptyString(obj.emojiName, 64) : undefined;

  return {
    ok: true,
    value: {
      schemaVersion: SCHEMA_VERSION,
      platform,
      source,
      activityType,
      conversationKey,
      channelId,
      guildId: asNonEmptyString(obj.guildId, 120),
      targetMessageId,
      ...(threadId !== undefined ? { threadId } : {}),
      actorId: asNonEmptyString(obj.actorId, 120),
      isSelf: Boolean(obj.isSelf),
      ...(emojiName !== undefined ? { emojiName } : {}),
      occurredAt: asNonEmptyString(obj.occurredAt, 64) ?? new Date().toISOString(),
    },
  };
}
