// Discord の WebSocket ペイロードおよび REST レスポンスから
// 非機密なメッセージ・リプライ・転送スナップショット・添付メタ・削除・ディレクトリ・selfUserId を安全に抽出するモジュール

import {
  buildDiscordJumpUrl,
  isResolvableDisplayName,
  isSnowflakeId,
  safeTruncate,
  sanitizeAttachmentMeta,
  sanitizeEmbedSummaries,
  sanitizeSafeRoleIds,
  sanitizeSafeRoleName,
  sanitizeUrl,
  validateDiscordAttachmentUrl,
  type AttachmentMeta,
  type ForwardEmbedSummary,
  type ForwardSnapshot,
  type MentionedUserRef,
  type MessageCaptureOrigin,
  type MessagePresentFields,
  type MessageReferenceType,
  type MessageReplyRef,
  type SafeRoleDirectoryItem,
} from '@orca-social-bridge/core';

const DISCORD_API_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
]);

const LOCAL_MOCK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const CHANNEL_MESSAGES_PATH_PATTERN = /^\/api\/(?:v\d+\/)?channels\/([^/]+)\/messages(?:\/([^/]+))?$/i;
const GUILD_SEARCH_PATH_PATTERN = /^\/api\/(?:v\d+\/)?guilds\/([^/]+)\/messages\/search$/i;
const CHANNEL_SEARCH_PATH_PATTERN = /^\/api\/(?:v\d+\/)?channels\/([^/]+)\/messages\/search$/i;
const CHANNEL_META_PATH_PATTERN = /^\/api\/(?:v\d+\/)?channels\/([^/]+)\/?$/i;
const GUILD_CHANNELS_PATH_PATTERN = /^\/api\/(?:v\d+\/)?guilds\/([^/]+)\/channels\/?$/i;
const GUILD_THREADS_PATH_PATTERN = /^\/api\/(?:v\d+\/)?guilds\/([^/]+)\/threads\/[^/]+\/?$/i;
const CHANNEL_THREADS_PATH_PATTERN = /^\/api\/(?:v\d+\/)?channels\/([^/]+)\/threads(?:\/.*)?$/i;
const DM_CHANNELS_PATH_PATTERN = /^\/api\/(?:v\d+\/)?users\/@me\/channels\/?$/i;
const DISCORD_ROUTE_PATH_PATTERN = /^\/channels\/([^/]+)\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?\/?$/i;

const RESERVED_ROUTE_SEGMENTS = new Set([
  'shop',
  'home',
  'channel-browser',
  'customize-community',
  'member-safety',
  'role-subscriptions',
  'onboarding',
  'guild-discovery',
  'nitro',
  'store',
  'library',
  'message-requests',
  'settings',
  'threads',
]);

export interface SafeGuildInfo {
  id: string;
  name: string | null;
}

export interface SafeChannelInfo {
  id: string;
  guildId: string | null;
  scope: 'guild' | 'dm' | 'group';
  name: string | null;
  parentId: string | null;
  channelType?: number | null;
  position?: number | null;
  lastMessageId?: string | null;
  isArchived?: boolean | null;
  inferredReadable?: boolean | null;
}

/**
 * メモリ上でのみ利用する非 PII ギルド権限キャッシュ（永続化・ログ出力・スナップショット出力は禁止）。
 */
export interface GuildPermissionMemoryEntry {
  isOwner: boolean;
  rolePermissions: Record<string, string>;
}

/**
 * READY -> READY_SUPPLEMENTAL 遅延解決用の最小限メモリキャッシュ（第三者ユーザー overwrite は一切保持しない）。
 */
export interface PendingChannelOverwriteEntry {
  channelId: string;
  guildId: string;
  parentId: string | null;
  channelType: number | null;
  /** @everyone (type=0, id===guildId)、サーバーロール (type=0)、または自分 (type=1, id===selfUserId) のみ */
  overwrites: Array<{ id: string; kind: 'everyone' | 'role' | 'self'; allow: string; deny: string }>;
}

export interface PermissionEvaluationMemory {
  guilds: Map<string, GuildPermissionMemoryEntry>;
  pendingChannelsByGuild: Map<string, Map<string, PendingChannelOverwriteEntry>>;
}

export function createPermissionEvaluationMemory(): PermissionEvaluationMemory {
  return {
    guilds: new Map(),
    pendingChannelsByGuild: new Map(),
  };
}

export interface ParsedDiscordRoute {
  scope: 'guild' | 'dm';
  guildId: string | null;
  channelId: string;
  threadId: string | null;
}

export interface DiscordCapturedMessage {
  id: string;
  channelId: string;
  parentChannelId: string | null;
  guildId: string | null;
  guildName: string | null;
  channelName: string | null;
  scope: 'guild' | 'dm' | 'group' | 'unknown';
  isDm: boolean;
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  isSelf: boolean;
  mentionsSelf: boolean;
  mentionedUserIds: string[];
  mentionedUsers?: MentionedUserRef[];
  mentionedRoleIds: string[];
  mentionsEveryone: boolean;
  /** 一過性: WS MESSAGE_CREATE/UPDATE の d.member.roles のみ（スナップショット・SQLite には保存しない） */
  authorRoleIds?: string[];
  repliedToUserId: string | null;
  content: string;
  forwards: ForwardSnapshot[];
  attachments: AttachmentMeta[];
  attachmentCount: number;
  embedCount: number;
  embeds: ForwardEmbedSummary[];
  referenceType: MessageReferenceType | null;
  replyTo: MessageReplyRef | null;
  partialUpdate: boolean;
  presentFields: MessagePresentFields;
  timestamp: string | null;
  editedTimestamp: string | null;
  isDeleted?: boolean;
  captureOrigin?: MessageCaptureOrigin;
  source: 'WS' | 'REST';
  eventType: string;
  capturedAt: string;
  jumpUrl: string | null;
}

export interface DiscordMessageDeletion {
  eventType: 'MESSAGE_DELETE' | 'MESSAGE_DELETE_BULK';
  channelId: string;
  guildId: string | null;
  messageIds: string[];
  deletedAt: string;
}

export interface DiscordMessagesQueryParams {
  before: string | null;
  after: string | null;
  around: string | null;
  limit: number;
}

export interface RestUrlMatch {
  matched: boolean;
  kind: 'channel_messages' | 'channel_message_single' | 'guild_search' | 'channel_search' | null;
  channelIdFromUrl: string | null;
  guildIdFromUrl: string | null;
  queryParams?: DiscordMessagesQueryParams;
}

export interface MetaRestUrlMatch {
  matched: boolean;
  kind: 'channel_meta' | 'guild_channels' | 'guild_threads' | 'channel_threads' | 'dm_channels' | null;
  channelIdFromUrl: string | null;
  guildIdFromUrl: string | null;
}

export interface GatewaySessionSignal {
  kind: 'ready' | 'resumed' | 'heartbeat_ack';
  at: string;
}

export interface DiscordCapturedActivity {
  activityType: 'reaction_add' | 'thread_create';
  channelId: string;
  guildId: string | null;
  targetMessageId: string;
  threadId: string | null;
  actorId: string | null;
  isSelf: boolean;
  emojiName: string | null;
  occurredAt: string;
}

export interface ExtractedSelfRoleUpdate {
  guildId: string;
  roleIds: string[];
  updatedAt: string;
}

export interface ExtractedSupplementalSelfRoleUpdate {
  guildIndex: number;
  roleIds: string[];
  updatedAt: string;
}

export interface ExtractedMemberRoleUpdate {
  guildId: string;
  userId: string;
  isBot: boolean;
  roleIds: string[];
  updatedAt: string;
}

export interface GatewayExtractionResult {
  op: number | null;
  eventType: string | null;
  seq: number | null;
  /** READY の d.user.id のみを受動抽出（email / phone / token / session_id 等は一切保持しない） */
  selfUserId: string | null;
  messages: DiscordCapturedMessage[];
  /** リプライ内 referenced_message から抽出した参照元スタブ（カバレッジ対象外・Webhook 対象外） */
  referencedMessages: DiscordCapturedMessage[];
  deletions: DiscordMessageDeletion[];
  /** 反応シグナル（MESSAGE_REACTION_ADD / THREAD_CREATE newly_created=true 等） */
  activities: DiscordCapturedActivity[];
  sessionSignal: GatewaySessionSignal | null;
  guilds: SafeGuildInfo[];
  channels: SafeChannelInfo[];
  /** 非 PII ロールカタログ（id, guildId, name のみ） */
  roles: SafeRoleDirectoryItem[];
  deletedRoles: Array<{ guildId: string; roleId: string }>;
  /** READY_SUPPLEMENTAL.merged_members のインデックス紐付け用 */
  readyGuildOrder?: string[];
  /** オーナー自身のサーバー別所属ロール更新（PII 非参照） */
  selfRoleUpdates: ExtractedSelfRoleUpdate[];
  /** READY_SUPPLEMENTAL 由来の未解決インデックス自己ロール更新 */
  supplementalSelfRoleUpdates: ExtractedSupplementalSelfRoleUpdate[];
  /** 第三者メンバーのロール更新（GUILD_MEMBER_UPDATE・揮発キャッシュ用・PII 非参照） */
  memberRoleUpdates: ExtractedMemberRoleUpdate[];
  dmCandidateChannelIds: string[];
  summaryNote: string | null;
}

function isAllowedDiscordOrMockHost(host: string): boolean {
  const lower = host.toLowerCase();
  return DISCORD_API_HOSTS.has(lower) || LOCAL_MOCK_HOSTS.has(lower);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSnowflakeParam(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  return isSnowflakeId(trimmed) ? trimmed : null;
}

function parseLimitParam(value: string | null): number {
  if (!value) return 50;
  const num = Number(value.trim());
  if (!Number.isInteger(num) || num < 1) return 50;
  return Math.min(num, 100);
}

export function matchDiscordMessageRestUrl(rawUrl: string): RestUrlMatch {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
  }
  try {
    const url = new URL(rawUrl);
    if (!isAllowedDiscordOrMockHost(url.hostname)) {
      return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
    }

    // DM・単一チャンネル検索（/channels/{id}/messages/search）は /messages/{id} より先に判定
    const channelSearchMatch = CHANNEL_SEARCH_PATH_PATTERN.exec(url.pathname);
    if (channelSearchMatch) {
      return {
        matched: true,
        kind: 'channel_search',
        channelIdFromUrl: channelSearchMatch[1] ?? null,
        guildIdFromUrl: null,
      };
    }

    const channelMatch = CHANNEL_MESSAGES_PATH_PATTERN.exec(url.pathname);
    if (channelMatch) {
      const messageIdSegment = channelMatch[2] ?? null;
      if (messageIdSegment) {
        return {
          matched: true,
          kind: 'channel_message_single',
          channelIdFromUrl: channelMatch[1] ?? null,
          guildIdFromUrl: null,
        };
      }
      return {
        matched: true,
        kind: 'channel_messages',
        channelIdFromUrl: channelMatch[1] ?? null,
        guildIdFromUrl: null,
        queryParams: {
          before: parseSnowflakeParam(url.searchParams.get('before')),
          after: parseSnowflakeParam(url.searchParams.get('after')),
          around: parseSnowflakeParam(url.searchParams.get('around')),
          limit: parseLimitParam(url.searchParams.get('limit')),
        },
      };
    }

    const searchMatch = GUILD_SEARCH_PATH_PATTERN.exec(url.pathname);
    if (searchMatch) {
      return {
        matched: true,
        kind: 'guild_search',
        channelIdFromUrl: null,
        guildIdFromUrl: searchMatch[1] ?? null,
      };
    }
  } catch {
    // 対象外
  }
  return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
}

export function matchDiscordMetaRestUrl(rawUrl: string): MetaRestUrlMatch {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
  }
  try {
    const url = new URL(rawUrl);
    if (!isAllowedDiscordOrMockHost(url.hostname)) {
      return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
    }
    if (DM_CHANNELS_PATH_PATTERN.test(url.pathname)) {
      return { matched: true, kind: 'dm_channels', channelIdFromUrl: null, guildIdFromUrl: null };
    }
    const channelMetaMatch = CHANNEL_META_PATH_PATTERN.exec(url.pathname);
    if (channelMetaMatch) {
      return {
        matched: true,
        kind: 'channel_meta',
        channelIdFromUrl: channelMetaMatch[1] ?? null,
        guildIdFromUrl: null,
      };
    }
    const guildChannelsMatch = GUILD_CHANNELS_PATH_PATTERN.exec(url.pathname);
    if (guildChannelsMatch) {
      return {
        matched: true,
        kind: 'guild_channels',
        channelIdFromUrl: null,
        guildIdFromUrl: guildChannelsMatch[1] ?? null,
      };
    }
    const guildThreadsMatch = GUILD_THREADS_PATH_PATTERN.exec(url.pathname);
    if (guildThreadsMatch) {
      return {
        matched: true,
        kind: 'guild_threads',
        channelIdFromUrl: null,
        guildIdFromUrl: guildThreadsMatch[1] ?? null,
      };
    }
    const channelThreadsMatch = CHANNEL_THREADS_PATH_PATTERN.exec(url.pathname);
    if (channelThreadsMatch) {
      return {
        matched: true,
        kind: 'channel_threads',
        channelIdFromUrl: channelThreadsMatch[1] ?? null,
        guildIdFromUrl: null,
      };
    }
  } catch {
    // 対象外
  }
  return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
}

/**
 * タブ URL または Referer のパス部のみから Discord のルート情報を抽出する（クエリ・認証情報は破棄）。
 */
export function parseDiscordChannelRouteUrl(rawUrl: string): ParsedDiscordRoute | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return null;
  }
  try {
    const url = new URL(rawUrl);
    if (!isAllowedDiscordOrMockHost(url.hostname)) {
      return null;
    }
    const match = DISCORD_ROUTE_PATH_PATTERN.exec(url.pathname);
    if (!match) return null;

    const guildSeg = match[1];
    const channelSeg = match[2];
    const thirdSeg = match[3];
    const fourthSeg = match[4];

    if (!guildSeg || !channelSeg) return null;
    if (RESERVED_ROUTE_SEGMENTS.has(channelSeg.toLowerCase())) return null;

    if (guildSeg === '@me') {
      return {
        scope: 'dm',
        guildId: null,
        channelId: channelSeg,
        threadId: null,
      };
    }

    if (RESERVED_ROUTE_SEGMENTS.has(guildSeg.toLowerCase())) return null;

    const threadId =
      thirdSeg?.toLowerCase() === 'threads' && fourthSeg && !RESERVED_ROUTE_SEGMENTS.has(fourthSeg.toLowerCase())
        ? fourthSeg
        : null;

    return {
      scope: 'guild',
      guildId: guildSeg,
      channelId: channelSeg,
      threadId,
    };
  } catch {
    return null;
  }
}

function extractSafeGuildInfo(rawGuild: unknown): SafeGuildInfo | null {
  if (!rawGuild || typeof rawGuild !== 'object') return null;
  const obj = rawGuild as Record<string, unknown>;
  const props = obj.properties && typeof obj.properties === 'object' ? (obj.properties as Record<string, unknown>) : null;
  const id = nonEmptyString(obj.id) ?? nonEmptyString(props?.id);
  if (!id) return null;

  const rawName =
    typeof props?.name === 'string' && props.name.trim()
      ? props.name.trim()
      : typeof obj.name === 'string' && obj.name.trim()
        ? obj.name.trim()
        : null;

  return {
    id,
    name: rawName ? safeTruncate(rawName, 80) : null,
  };
}

const DISCORD_PERM_ADMINISTRATOR = 1n << 3n;
const DISCORD_PERM_VIEW_CHANNEL = 1n << 10n;
const DISCORD_PERM_READ_MESSAGE_HISTORY = 1n << 16n;
const DISCORD_THREAD_TYPES = new Set([10, 11, 12]);
const DISCORD_NON_TEXT_CONTAINER_TYPES = new Set([4, 14]);

function parsePermissionBits(raw: unknown): bigint | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{1,25}$/.test(trimmed)) {
      try {
        return BigInt(trimmed);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  return null;
}

function extractGuildPermissionMemoryEntry(
  rawGuild: Record<string, unknown>,
  selfUserId: string | null,
): { guildId: string; entry: GuildPermissionMemoryEntry } | null {
  const props =
    rawGuild.properties && typeof rawGuild.properties === 'object'
      ? (rawGuild.properties as Record<string, unknown>)
      : null;
  const guildId = nonEmptyString(rawGuild.id) ?? nonEmptyString(props?.id);
  if (!guildId) return null;

  const ownerId = nonEmptyString(rawGuild.owner_id) ?? nonEmptyString(props?.owner_id);
  const rawRoles = Array.isArray(rawGuild.roles)
    ? rawGuild.roles
    : Array.isArray(props?.roles)
      ? (props.roles as unknown[])
      : null;
  if (!rawRoles && !ownerId) return null;

  const rolePermissions: Record<string, string> = {};
  if (rawRoles) {
    for (const r of rawRoles) {
      if (!r || typeof r !== 'object') continue;
      const ro = r as Record<string, unknown>;
      const rid = nonEmptyString(ro.id);
      const bits = parsePermissionBits(ro.permissions);
      if (rid && bits !== null) {
        rolePermissions[rid] = bits.toString(10);
      }
    }
  }

  return {
    guildId,
    entry: {
      isOwner: Boolean(selfUserId && ownerId && ownerId === selfUserId),
      rolePermissions,
    },
  };
}

function extractSelfSafeOverwrites(
  rawOverwrites: unknown,
  guildId: string,
  selfUserId: string | null,
): PendingChannelOverwriteEntry['overwrites'] {
  if (!Array.isArray(rawOverwrites)) return [];
  const out: PendingChannelOverwriteEntry['overwrites'] = [];
  for (const item of rawOverwrites) {
    if (!item || typeof item !== 'object') continue;
    const ow = item as Record<string, unknown>;
    const id = nonEmptyString(ow.id);
    if (!id) continue;
    const owType = ow.type === 0 || ow.type === '0' || ow.type === 'role' ? 0 : ow.type === 1 || ow.type === '1' || ow.type === 'member' ? 1 : null;
    const allowBits = parsePermissionBits(ow.allow ?? ow.allow_new);
    const denyBits = parsePermissionBits(ow.deny ?? ow.deny_new);
    if (allowBits === null && denyBits === null) continue;
    const allow = (allowBits ?? 0n).toString(10);
    const deny = (denyBits ?? 0n).toString(10);

    if (id === guildId) {
      out.push({ id, kind: 'everyone', allow, deny });
    } else if (owType === 0) {
      out.push({ id, kind: 'role', allow, deny });
    } else if (owType === 1 && selfUserId && id === selfUserId) {
      out.push({ id, kind: 'self', allow, deny });
    }
    // 第三者の user overwrite（owType === 1 && id !== selfUserId）は一切読み取らず破棄する
  }
  return out;
}

export function evaluateOverwritesReadability(opts: {
  guildId: string;
  selfUserId: string | null;
  guildPerm: GuildPermissionMemoryEntry | undefined;
  selfRoles: readonly string[] | null | undefined;
  overwrites: PendingChannelOverwriteEntry['overwrites'];
  channelType: number | null;
  parentReadable?: boolean | null;
}): boolean | null {
  if (opts.channelType !== null && DISCORD_NON_TEXT_CONTAINER_TYPES.has(opts.channelType)) {
    return null;
  }
  if (!opts.selfUserId) return null;
  if (opts.guildPerm?.isOwner) return true;
  if (opts.channelType !== null && DISCORD_THREAD_TYPES.has(opts.channelType) && opts.overwrites.length === 0) {
    return opts.parentReadable ?? null;
  }
  if (!opts.guildPerm || Object.keys(opts.guildPerm.rolePermissions).length === 0) {
    return null;
  }
  if (!opts.selfRoles) {
    return null;
  }

  let perms = parsePermissionBits(opts.guildPerm.rolePermissions[opts.guildId]) ?? 0n;
  for (const rid of opts.selfRoles) {
    const rBits = parsePermissionBits(opts.guildPerm.rolePermissions[rid]);
    if (rBits !== null) {
      perms |= rBits;
    }
  }

  if ((perms & DISCORD_PERM_ADMINISTRATOR) === DISCORD_PERM_ADMINISTRATOR) {
    return true;
  }

  // 1) @everyone overwrite
  for (const ow of opts.overwrites) {
    if (ow.kind === 'everyone') {
      const deny = BigInt(ow.deny);
      const allow = BigInt(ow.allow);
      perms = (perms & ~deny) | allow;
    }
  }

  // 2) 自ロール合算 overwrite
  const selfRoleSet = new Set(opts.selfRoles);
  let roleAllow = 0n;
  let roleDeny = 0n;
  for (const ow of opts.overwrites) {
    if (ow.kind === 'role' && selfRoleSet.has(ow.id)) {
      roleAllow |= BigInt(ow.allow);
      roleDeny |= BigInt(ow.deny);
    }
  }
  perms = (perms & ~roleDeny) | roleAllow;

  // 3) 自分ユーザー overwrite
  for (const ow of opts.overwrites) {
    if (ow.kind === 'self' && ow.id === opts.selfUserId) {
      const deny = BigInt(ow.deny);
      const allow = BigInt(ow.allow);
      perms = (perms & ~deny) | allow;
    }
  }

  const required = DISCORD_PERM_VIEW_CHANNEL | DISCORD_PERM_READ_MESSAGE_HISTORY;
  return (perms & required) === required;
}

function extractSafeChannelInfo(
  rawChannel: unknown,
  options: {
    fallbackGuildId?: string | null;
    forcedScope?: 'guild' | 'dm' | 'group' | null;
    selfUserId?: string | null;
    guildPerm?: GuildPermissionMemoryEntry;
    selfRoles?: readonly string[] | null;
    parentReadableMap?: Map<string, boolean | null>;
    pendingOverwritesMap?: Map<string, PendingChannelOverwriteEntry>;
  } = {},
): SafeChannelInfo | null {
  if (!rawChannel || typeof rawChannel !== 'object') return null;
  const obj = rawChannel as Record<string, unknown>;
  const id = nonEmptyString(obj.id);
  if (!id) return null;

  const guildId = nonEmptyString(obj.guild_id) ?? options.fallbackGuildId ?? null;
  const parentId = nonEmptyString(obj.parent_id);
  const type = typeof obj.type === 'number' && Number.isInteger(obj.type) ? obj.type : null;
  const rawName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : null;
  const name = rawName ? safeTruncate(rawName, 80) : null;

  let scope: 'guild' | 'dm' | 'group' | null = null;
  if (guildId) {
    scope = 'guild';
  } else if (type === 3 || options.forcedScope === 'group') {
    scope = 'group';
  } else if (options.forcedScope === 'dm' || type === 1) {
    scope = 'dm';
  }

  if (!scope) return null;

  const info: SafeChannelInfo = {
    id,
    guildId: scope === 'guild' ? guildId : null,
    scope,
    name,
    parentId,
  };

  if (type !== null) {
    info.channelType = type;
  }

  if (typeof obj.position === 'number' && Number.isInteger(obj.position)) {
    info.position = obj.position;
  }

  if (Object.prototype.hasOwnProperty.call(obj, 'last_message_id')) {
    if (obj.last_message_id === null) {
      info.lastMessageId = null;
    } else if (typeof obj.last_message_id === 'string') {
      const lm = obj.last_message_id.trim();
      if (isSnowflakeId(lm)) {
        info.lastMessageId = lm;
      }
    }
  }

  const threadMeta =
    obj.thread_metadata && typeof obj.thread_metadata === 'object'
      ? (obj.thread_metadata as Record<string, unknown>)
      : null;
  if (threadMeta && typeof threadMeta.archived === 'boolean') {
    info.isArchived = threadMeta.archived;
  }

  if (scope === 'dm' || scope === 'group') {
    info.inferredReadable = true;
  } else if (scope === 'guild' && guildId) {
    const safeOverwrites = extractSelfSafeOverwrites(obj.permission_overwrites, guildId, options.selfUserId ?? null);
    const parentReadable = parentId ? options.parentReadableMap?.get(parentId) ?? null : null;
    const readable = evaluateOverwritesReadability({
      guildId,
      selfUserId: options.selfUserId ?? null,
      guildPerm: options.guildPerm,
      selfRoles: options.selfRoles,
      overwrites: safeOverwrites,
      channelType: type,
      parentReadable,
    });
    if (readable !== null) {
      info.inferredReadable = readable;
      if (!DISCORD_THREAD_TYPES.has(type ?? -1)) {
        options.parentReadableMap?.set(id, readable);
      }
    } else if (options.pendingOverwritesMap && (Array.isArray(obj.permission_overwrites) || DISCORD_THREAD_TYPES.has(type ?? -1))) {
      options.pendingOverwritesMap.set(id, {
        channelId: id,
        guildId,
        parentId,
        channelType: type,
        overwrites: safeOverwrites,
      });
    }
  }

  return info;
}

function extractSafeRoleCatalog(
  rawRoles: unknown,
  guildId: string,
  rolesOut: SafeRoleDirectoryItem[],
): void {
  if (!Array.isArray(rawRoles) || !isSnowflakeId(guildId)) return;
  for (const item of rawRoles) {
    if (!item || typeof item !== 'object') continue;
    const ro = item as Record<string, unknown>;
    const id = nonEmptyString(ro.id);
    if (!id || !isSnowflakeId(id) || id === guildId) continue;
    const name = sanitizeSafeRoleName(ro.name, 80);
    if (!name || name === '@everyone') continue;
    rolesOut.push({ id, guildId, name });
  }
}

function findSelfRolesInMemberArray(
  rawMembers: unknown,
  selfUserId: string,
  guildId: string | null,
): string[] | null {
  if (!Array.isArray(rawMembers)) return null;
  for (const m of rawMembers) {
    if (!m || typeof m !== 'object') continue;
    const mo = m as Record<string, unknown>;
    const userObj = mo.user && typeof mo.user === 'object' ? (mo.user as Record<string, unknown>) : null;
    const uid = nonEmptyString(mo.user_id) ?? nonEmptyString(userObj?.id);
    if (uid === selfUserId && Array.isArray(mo.roles)) {
      return sanitizeSafeRoleIds(mo.roles, guildId);
    }
  }
  return null;
}

function findSelfRolesInMergedMemberEntry(
  entry: unknown,
  selfUserId: string,
  guildId: string | null,
): string[] | null {
  if (Array.isArray(entry)) {
    return findSelfRolesInMemberArray(entry, selfUserId, guildId);
  }
  if (entry && typeof entry === 'object') {
    const mo = entry as Record<string, unknown>;
    const userObj = mo.user && typeof mo.user === 'object' ? (mo.user as Record<string, unknown>) : null;
    const uid = nonEmptyString(mo.user_id) ?? nonEmptyString(userObj?.id);
    if (uid === selfUserId && Array.isArray(mo.roles)) {
      return sanitizeSafeRoleIds(mo.roles, guildId);
    }
  }
  return null;
}

function collectGuildAndNestedChannels(
  rawGuild: unknown,
  guildsOut: SafeGuildInfo[],
  channelsOut: SafeChannelInfo[],
  rolesOut?: SafeRoleDirectoryItem[],
  permCtx?: {
    selfUserId: string | null;
    selfRolesOverride?: readonly string[] | null;
    selfRolesByGuild?: Record<string, string[]>;
    permMemory?: PermissionEvaluationMemory;
    parentReadableMap?: Map<string, boolean | null>;
  },
): void {
  const guildInfo = extractSafeGuildInfo(rawGuild);
  if (!guildInfo) return;
  guildsOut.push(guildInfo);

  const obj = rawGuild as Record<string, unknown>;
  let guildPerm = permCtx?.permMemory?.guilds.get(guildInfo.id);
  const extractedPerm = extractGuildPermissionMemoryEntry(obj, permCtx?.selfUserId ?? null);
  if (extractedPerm) {
    const mergedRolePerms = {
      ...(guildPerm?.rolePermissions ?? {}),
      ...extractedPerm.entry.rolePermissions,
    };
    guildPerm = {
      isOwner: Boolean(extractedPerm.entry.isOwner || guildPerm?.isOwner),
      rolePermissions: mergedRolePerms,
    };
    permCtx?.permMemory?.guilds.set(guildInfo.id, guildPerm);
  }

  const selfRoles =
    permCtx?.selfRolesOverride !== undefined
      ? permCtx.selfRolesOverride
      : permCtx?.selfRolesByGuild?.[guildInfo.id] ?? null;

  const parentReadableMap = permCtx?.parentReadableMap ?? new Map<string, boolean | null>();
  let pendingOverwritesMap: Map<string, PendingChannelOverwriteEntry> | undefined;
  if (permCtx?.permMemory && selfRoles === null && !guildPerm?.isOwner) {
    pendingOverwritesMap = permCtx.permMemory.pendingChannelsByGuild.get(guildInfo.id);
    if (!pendingOverwritesMap) {
      pendingOverwritesMap = new Map();
      permCtx.permMemory.pendingChannelsByGuild.set(guildInfo.id, pendingOverwritesMap);
    }
  }

  if (Array.isArray(obj.channels)) {
    for (const ch of obj.channels) {
      const info = extractSafeChannelInfo(ch, {
        fallbackGuildId: guildInfo.id,
        selfUserId: permCtx?.selfUserId,
        guildPerm,
        selfRoles,
        parentReadableMap,
        pendingOverwritesMap,
      });
      if (info) channelsOut.push(info);
    }
  }
  if (Array.isArray(obj.threads)) {
    for (const th of obj.threads) {
      const info = extractSafeChannelInfo(th, {
        fallbackGuildId: guildInfo.id,
        selfUserId: permCtx?.selfUserId,
        guildPerm,
        selfRoles,
        parentReadableMap,
        pendingOverwritesMap,
      });
      if (info) channelsOut.push(info);
    }
  }
  if (rolesOut && Array.isArray(obj.roles)) {
    extractSafeRoleCatalog(obj.roles, guildInfo.id, rolesOut);
  }
}

function extractSafeAttachments(
  rawAttachments: unknown,
  opts: { includeTransientUrl?: boolean } = {},
): AttachmentMeta[] {
  if (!Array.isArray(rawAttachments)) return [];
  const result: AttachmentMeta[] = [];
  for (const item of rawAttachments.slice(0, 20)) {
    const normalized = sanitizeAttachmentMeta(item, { allowTransientUrl: false });
    if (normalized) {
      if (opts.includeTransientUrl && item && typeof item === 'object') {
        const rawObj = item as Record<string, unknown>;
        const transientUrl =
          validateDiscordAttachmentUrl(rawObj.url) ?? validateDiscordAttachmentUrl(rawObj.proxy_url);
        if (transientUrl) {
          normalized.transientDownloadUrl = transientUrl;
        }
      }
      result.push(normalized);
    }
  }
  return result;
}

function extractSafeEmbedSummaries(rawEmbeds: unknown): ForwardEmbedSummary[] {
  return sanitizeEmbedSummaries(rawEmbeds);
}

function formatAuthorDisplayName(authorRaw: Record<string, unknown> | null): {
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  hasAuthor: boolean;
} {
  const authorId = nonEmptyString(authorRaw?.id);
  const globalName =
    typeof authorRaw?.global_name === 'string' && authorRaw.global_name.trim()
      ? authorRaw.global_name.trim()
      : null;
  const username =
    typeof authorRaw?.username === 'string' && authorRaw.username.trim()
      ? authorRaw.username.trim()
      : null;
  const hasAuthor = Boolean(authorRaw && (authorId || globalName || username));
  const authorName =
    globalName && username && globalName !== username
      ? `${globalName} (@${username})`
      : globalName ?? username ?? (authorId ? `user:${authorId}` : '(不明な送信者)');

  return {
    authorId,
    authorName: safeTruncate(authorName, 120),
    authorIsBot: Boolean(authorRaw?.bot),
    hasAuthor,
  };
}

/**
 * Discord の message_snapshots（転送メッセージ）から安全なスナップショット一覧を抽出する。
 */
function extractForwardSnapshots(
  rawObj: Record<string, unknown>,
  fallbackScope: 'guild' | 'dm' | 'group' | 'unknown',
): ForwardSnapshot[] {
  const rawSnapshots = rawObj.message_snapshots;
  if (!Array.isArray(rawSnapshots) || rawSnapshots.length === 0) {
    return [];
  }

  const refObj =
    rawObj.message_reference && typeof rawObj.message_reference === 'object'
      ? (rawObj.message_reference as Record<string, unknown>)
      : null;
  const sourceChannelId = nonEmptyString(refObj?.channel_id);
  const sourceGuildId = nonEmptyString(refObj?.guild_id);
  const sourceMessageId = nonEmptyString(refObj?.message_id);
  const sourceJumpUrl =
    sourceChannelId && sourceMessageId
      ? buildDiscordJumpUrl({
          guildId: sourceGuildId,
          scope: sourceGuildId
            ? 'guild'
            : (fallbackScope === 'dm' || fallbackScope === 'group') && !sourceGuildId
              ? fallbackScope
              : null,
          channelId: sourceChannelId,
          messageId: sourceMessageId,
        })
      : null;

  const forwards: ForwardSnapshot[] = [];
  for (const snap of rawSnapshots.slice(0, 10)) {
    if (!snap || typeof snap !== 'object') continue;
    const snapObj = snap as Record<string, unknown>;
    const inner =
      snapObj.message && typeof snapObj.message === 'object'
        ? (snapObj.message as Record<string, unknown>)
        : snapObj;

    const content = typeof inner.content === 'string' ? safeTruncate(inner.content, 1500) : '';
    const timestamp = nonEmptyString(inner.timestamp);
    const attachments = extractSafeAttachments(inner.attachments);
    const embeds = extractSafeEmbedSummaries(inner.embeds);

    forwards.push({
      content,
      timestamp,
      attachments,
      embeds,
      sourceChannelId,
      sourceGuildId,
      sourceMessageId,
      sourceJumpUrl,
    });
  }
  return forwards;
}

/**
 * リプライ参照（message_reference + referenced_message）を構造化抽出する。
 */
function extractReplyReference(
  rawObj: Record<string, unknown>,
  ctx: { channelId: string; guildId: string | null; scope: 'guild' | 'dm' | 'group' | 'unknown' },
): { referenceType: MessageReferenceType | null; replyTo: MessageReplyRef | null; repliedToUserId: string | null } {
  const refObj =
    rawObj.message_reference && typeof rawObj.message_reference === 'object'
      ? (rawObj.message_reference as Record<string, unknown>)
      : null;
  const refTypeNum = typeof refObj?.type === 'number' ? refObj.type : 0;
  const hasSnapshots = Array.isArray(rawObj.message_snapshots) && rawObj.message_snapshots.length > 0;

  if (refTypeNum === 1 || hasSnapshots) {
    return { referenceType: 'forward', replyTo: null, repliedToUserId: null };
  }

  const refMsg =
    rawObj.referenced_message && typeof rawObj.referenced_message === 'object'
      ? (rawObj.referenced_message as Record<string, unknown>)
      : null;

  const targetMessageId = nonEmptyString(refObj?.message_id) ?? nonEmptyString(refMsg?.id);
  if (!targetMessageId) {
    return { referenceType: null, replyTo: null, repliedToUserId: null };
  }

  const targetChannelId = nonEmptyString(refObj?.channel_id) ?? nonEmptyString(refMsg?.channel_id) ?? ctx.channelId;
  const targetGuildId = nonEmptyString(refObj?.guild_id) ?? nonEmptyString(refMsg?.guild_id) ?? ctx.guildId;
  const refAuthorRaw =
    refMsg?.author && typeof refMsg.author === 'object'
      ? (refMsg.author as Record<string, unknown>)
      : null;
  const refAuthor = formatAuthorDisplayName(refAuthorRaw);
  const rawPreview = typeof refMsg?.content === 'string' && refMsg.content.trim().length > 0
    ? safeTruncate(refMsg.content.trim(), 300)
    : null;
  const targetTimestamp = nonEmptyString(refMsg?.timestamp);
  const jumpUrl = buildDiscordJumpUrl({
    guildId: targetGuildId,
    scope: targetGuildId ? 'guild' : ctx.scope,
    channelId: targetChannelId,
    messageId: targetMessageId,
  });

  return {
    referenceType: 'reply',
    repliedToUserId: refAuthor.authorId,
    replyTo: {
      messageId: targetMessageId,
      channelId: targetChannelId,
      guildId: targetGuildId,
      authorId: refAuthor.authorId,
      authorName: refAuthor.hasAuthor ? refAuthor.authorName : null,
      contentPreview: rawPreview,
      timestamp: targetTimestamp,
      jumpUrl,
    },
  };
}

function extractMentionedUsers(obj: Record<string, unknown>): MentionedUserRef[] {
  if (!Array.isArray(obj.mentions)) return [];
  const out: MentionedUserRef[] = [];
  const seen = new Set<string>();
  for (const m of obj.mentions.slice(0, 50)) {
    if (!m || typeof m !== 'object') continue;
    const rawUser = m as Record<string, unknown>;
    const formatted = formatAuthorDisplayName(rawUser);
    if (
      formatted.authorId &&
      !seen.has(formatted.authorId) &&
      isResolvableDisplayName(formatted.authorName, formatted.authorId)
    ) {
      seen.add(formatted.authorId);
      out.push({
        id: formatted.authorId,
        displayName: formatted.authorName,
      });
    }
  }
  return out;
}

function extractMentionedUserIds(obj: Record<string, unknown>, rawContent: string): string[] {
  const ids = new Set<string>();
  if (Array.isArray(obj.mentions)) {
    for (const m of obj.mentions.slice(0, 50)) {
      if (m && typeof m === 'object') {
        const uid = nonEmptyString((m as Record<string, unknown>).id);
        if (uid) ids.add(uid);
      } else if (typeof m === 'string' && m.length > 0) {
        ids.add(m);
      }
    }
  }

  const pattern = /<@!?(\d{5,30})>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(rawContent)) !== null) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

export function computeSelfFlags(
  msg: Pick<DiscordCapturedMessage, 'authorId' | 'mentionedUserIds' | 'repliedToUserId'>,
  selfUserId: string | null,
): { isSelf: boolean; mentionsSelf: boolean } {
  if (!selfUserId) {
    return { isSelf: false, mentionsSelf: false };
  }
  const isSelf = msg.authorId === selfUserId;
  const mentionsSelf =
    !isSelf &&
    (msg.mentionedUserIds.includes(selfUserId) || msg.repliedToUserId === selfUserId);
  return { isSelf, mentionsSelf };
}

export interface NormalizeMessageMeta {
  source: 'WS' | 'REST';
  eventType: string;
  captureOrigin?: MessageCaptureOrigin;
  fallbackChannelId?: string | null;
  fallbackGuildId?: string | null;
  fallbackScope?: 'guild' | 'dm' | 'group' | 'unknown' | null;
  isDm?: boolean;
  guildName?: string | null;
  channelName?: string | null;
  parentChannelId?: string | null;
  selfUserId?: string | null;
  capturedAt?: string;
}

/**
 * Discord メッセージオブジェクトから安全なフィールドだけをホワイトリスト抽出する。
 * 部分 MESSAGE_UPDATE（Embed 展開等で content が欠落）時に既存本文を破壊しないよう、
 * presentFields と partialUpdate を厳密に付与し、ダミー文字列は本文へ合成しない。
 */
export function normalizeDiscordMessage(raw: unknown, meta: NormalizeMessageMeta): DiscordCapturedMessage | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const obj = raw as Record<string, unknown>;
  const id = nonEmptyString(obj.id);
  const channelId = nonEmptyString(obj.channel_id) ?? meta.fallbackChannelId ?? null;
  if (!id || !channelId) {
    return null;
  }

  const authorRaw = obj.author && typeof obj.author === 'object' ? (obj.author as Record<string, unknown>) : null;
  const author = formatAuthorDisplayName(authorRaw);

  const guildId = nonEmptyString(obj.guild_id) ?? meta.fallbackGuildId ?? null;
  const scope: 'guild' | 'dm' | 'group' | 'unknown' = guildId
    ? 'guild'
    : meta.fallbackScope === 'group'
      ? 'group'
      : meta.fallbackScope === 'dm' || meta.isDm === true
        ? 'dm'
        : 'unknown';

  const hasContent = typeof obj.content === 'string';
  const hasAttachments = Array.isArray(obj.attachments);
  const hasEmbeds = Array.isArray(obj.embeds);
  const hasForwards = Array.isArray(obj.message_snapshots);
  const partialUpdate = meta.eventType === 'MESSAGE_UPDATE' && !hasContent;

  const attachments = extractSafeAttachments(obj.attachments, { includeTransientUrl: true });
  const attachmentCount = hasAttachments ? (obj.attachments as unknown[]).length : attachments.length;
  const embeds = extractSafeEmbedSummaries(obj.embeds);
  const embedCount = hasEmbeds ? (obj.embeds as unknown[]).length : embeds.length;
  const forwards = extractForwardSnapshots(obj, scope);

  const rawContent = hasContent ? (obj.content as string) : '';
  const mentionedUserIds = extractMentionedUserIds(obj, rawContent);
  const mentionedUsers = extractMentionedUsers(obj);
  // 誤検知（コードブロック内 <@&id> 等）を防ぐため、Discord が確定させた mention_roles のみ参照する
  const mentionedRoleIds = sanitizeSafeRoleIds(obj.mention_roles, guildId);
  const mentionsEveryone = Boolean(obj.mention_everyone);

  let authorRoleIds: string[] | undefined;
  if (meta.source === 'WS' && guildId && obj.member && typeof obj.member === 'object') {
    const rawMember = obj.member as Record<string, unknown>;
    if (Array.isArray(rawMember.roles)) {
      // PII（nick / avatar / user.email 等）は一切参照せず roles 配列のみ抽出
      authorRoleIds = sanitizeSafeRoleIds(rawMember.roles, guildId);
    }
  }

  const { referenceType, replyTo, repliedToUserId } = extractReplyReference(obj, {
    channelId,
    guildId,
    scope,
  });

  const { isSelf, mentionsSelf } = computeSelfFlags(
    { authorId: author.authorId, mentionedUserIds, repliedToUserId },
    meta.selfUserId ?? null,
  );

  // 本文は実際のテキストのみ保持（"(本文なし)" 等の合成文字列は FTS5・部分更新保護のため入れない）
  const content = hasContent ? safeTruncate(rawContent, 2000) : '';
  const timestamp = nonEmptyString(obj.timestamp);
  const editedTimestamp = nonEmptyString(obj.edited_timestamp);
  const jumpUrl = buildDiscordJumpUrl({ guildId, scope, channelId, messageId: id });

  return {
    id,
    channelId,
    parentChannelId: meta.parentChannelId ?? null,
    guildId,
    guildName: typeof meta.guildName === 'string' && meta.guildName ? safeTruncate(meta.guildName, 80) : null,
    channelName: typeof meta.channelName === 'string' && meta.channelName ? safeTruncate(meta.channelName, 80) : null,
    scope,
    isDm: scope === 'dm',
    authorId: author.authorId,
    authorName: author.authorName,
    authorIsBot: author.authorIsBot,
    isSelf,
    mentionsSelf,
    mentionedUserIds,
    ...(mentionedUsers.length > 0 ? { mentionedUsers } : {}),
    mentionedRoleIds,
    mentionsEveryone,
    ...(authorRoleIds !== undefined ? { authorRoleIds } : {}),
    repliedToUserId,
    content,
    forwards,
    attachments,
    attachmentCount,
    embedCount,
    embeds,
    referenceType,
    replyTo,
    partialUpdate,
    presentFields: {
      content: hasContent,
      author: author.hasAuthor,
      attachments: hasAttachments,
      embeds: hasEmbeds,
      forwards: hasForwards,
    },
    timestamp,
    editedTimestamp,
    captureOrigin: meta.captureOrigin,
    source: meta.source,
    eventType: meta.eventType,
    capturedAt: meta.capturedAt ?? new Date().toISOString(),
    jumpUrl,
  };
}

/**
 * メッセージ内の referenced_message（リプライ元）が存在すれば参照元スタブとして抽出する。
 * カバレッジ対象外・Webhook 通知対象外でローカル DB 検索／文脈取得に活かす。
 */
function extractEmbeddedReferencedMessage(
  raw: unknown,
  parentMeta: NormalizeMessageMeta,
  parentResolved: { channelId: string; guildId: string | null; scope: 'guild' | 'dm' | 'group' | 'unknown' },
): DiscordCapturedMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const refMsg = obj.referenced_message;
  if (!refMsg || typeof refMsg !== 'object') return null;

  return normalizeDiscordMessage(refMsg, {
    source: 'REST',
    eventType: 'REST_MESSAGES',
    captureOrigin: 'referenced_stub',
    fallbackChannelId: parentResolved.channelId,
    fallbackGuildId: parentResolved.guildId,
    fallbackScope: parentResolved.scope,
    guildName: parentMeta.guildName,
    channelName: parentMeta.channelName,
    parentChannelId: parentMeta.parentChannelId,
    selfUserId: parentMeta.selfUserId,
    capturedAt: parentMeta.capturedAt,
  });
}

export function recomputePendingGuildChannelsReadability(opts: {
  guildId: string;
  selfUserId: string | null;
  selfRoles: readonly string[] | null;
  permMemory: PermissionEvaluationMemory;
  existingChannels?: Record<string, SafeChannelInfo>;
}): SafeChannelInfo[] {
  const pendingMap = opts.permMemory.pendingChannelsByGuild.get(opts.guildId);
  if (!pendingMap || pendingMap.size === 0) return [];
  const guildPerm = opts.permMemory.guilds.get(opts.guildId);
  if (!opts.selfUserId || (!guildPerm?.isOwner && (!guildPerm || !opts.selfRoles))) {
    return [];
  }

  const parentReadableMap = new Map<string, boolean | null>();
  if (opts.existingChannels) {
    for (const ch of Object.values(opts.existingChannels)) {
      if (ch.guildId === opts.guildId && ch.inferredReadable !== undefined && ch.inferredReadable !== null) {
        parentReadableMap.set(ch.id, ch.inferredReadable);
      }
    }
  }

  const nonThreads: PendingChannelOverwriteEntry[] = [];
  const threads: PendingChannelOverwriteEntry[] = [];
  for (const entry of pendingMap.values()) {
    if (entry.channelType !== null && DISCORD_THREAD_TYPES.has(entry.channelType)) {
      threads.push(entry);
    } else {
      nonThreads.push(entry);
    }
  }

  const updates: SafeChannelInfo[] = [];
  for (const entry of [...nonThreads, ...threads]) {
    const parentReadable = entry.parentId ? parentReadableMap.get(entry.parentId) ?? null : null;
    const readable = evaluateOverwritesReadability({
      guildId: opts.guildId,
      selfUserId: opts.selfUserId,
      guildPerm,
      selfRoles: opts.selfRoles,
      overwrites: entry.overwrites,
      channelType: entry.channelType,
      parentReadable,
    });
    if (readable !== null) {
      if (entry.channelType === null || !DISCORD_THREAD_TYPES.has(entry.channelType)) {
        parentReadableMap.set(entry.channelId, readable);
      }
      const existing = opts.existingChannels?.[entry.channelId];
      updates.push({
        id: entry.channelId,
        guildId: opts.guildId,
        scope: 'guild',
        name: existing?.name ?? null,
        parentId: existing?.parentId ?? entry.parentId,
        inferredReadable: readable,
      });
    }
  }

  opts.permMemory.pendingChannelsByGuild.delete(opts.guildId);
  return updates;
}

/**
 * Discord Gateway JSON ペイロードからメッセージ・削除・セッションシグナル・ディレクトリ・selfUserId を安全に抽出する。
 * READY イベントの session_id / token / email / phone 等の機密項目は絶対に読み取らない。
 */
export function extractFromGatewayPayload(
  payload: unknown,
  meta: {
    capturedAt?: string;
    selfUserId?: string | null;
    selfRolesByGuild?: Record<string, string[]>;
    permMemory?: PermissionEvaluationMemory;
    existingChannelReadability?: Record<string, boolean | null | undefined>;
  } = {},
): GatewayExtractionResult {
  const capturedAt = meta.capturedAt ?? new Date().toISOString();
  const guilds: SafeGuildInfo[] = [];
  const channels: SafeChannelInfo[] = [];
  const roles: SafeRoleDirectoryItem[] = [];
  const deletedRoles: Array<{ guildId: string; roleId: string }> = [];
  const selfRoleUpdates: ExtractedSelfRoleUpdate[] = [];
  const supplementalSelfRoleUpdates: ExtractedSupplementalSelfRoleUpdate[] = [];
  const memberRoleUpdates: ExtractedMemberRoleUpdate[] = [];
  const dmCandidateChannelIds: string[] = [];

  const empty: GatewayExtractionResult = {
    op: null,
    eventType: null,
    seq: null,
    selfUserId: null,
    messages: [],
    referencedMessages: [],
    deletions: [],
    activities: [],
    sessionSignal: null,
    guilds,
    channels,
    roles,
    deletedRoles,
    selfRoleUpdates,
    supplementalSelfRoleUpdates,
    memberRoleUpdates,
    dmCandidateChannelIds,
    summaryNote: null,
  };

  if (!payload || typeof payload !== 'object') {
    return empty;
  }

  const obj = payload as Record<string, unknown>;
  const op = typeof obj.op === 'number' ? obj.op : null;
  const eventType = typeof obj.t === 'string' ? obj.t : null;
  const seq = typeof obj.s === 'number' ? obj.s : null;
  const data = obj.d;

  const buildResult = (partial: Partial<GatewayExtractionResult> = {}): GatewayExtractionResult => ({
    op,
    eventType,
    seq,
    selfUserId: null,
    messages: [],
    referencedMessages: [],
    deletions: [],
    activities: [],
    sessionSignal: null,
    guilds,
    channels,
    roles,
    deletedRoles,
    selfRoleUpdates,
    supplementalSelfRoleUpdates,
    memberRoleUpdates,
    dmCandidateChannelIds,
    summaryNote: null,
    ...partial,
  });

  if (op === 0 && (eventType === 'MESSAGE_CREATE' || eventType === 'MESSAGE_UPDATE')) {
    const dataObj = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
    const rawGuildId = nonEmptyString(dataObj?.guild_id);
    const rawChannelId = nonEmptyString(dataObj?.channel_id);

    if (rawChannelId && rawGuildId) {
      channels.push({
        id: rawChannelId,
        guildId: rawGuildId,
        scope: 'guild',
        name: null,
        parentId: null,
      });
    } else if (eventType === 'MESSAGE_CREATE' && rawChannelId && !rawGuildId) {
      dmCandidateChannelIds.push(rawChannelId);
    }

    if (dataObj?.thread) {
      const threadInfo = extractSafeChannelInfo(dataObj.thread, { fallbackGuildId: rawGuildId });
      if (threadInfo) channels.push(threadInfo);
    }

    const msgMeta: NormalizeMessageMeta = {
      source: 'WS',
      eventType,
      captureOrigin: eventType === 'MESSAGE_UPDATE' ? 'ws_update' : 'ws_create',
      fallbackScope: eventType === 'MESSAGE_CREATE' && !rawGuildId ? 'dm' : null,
      selfUserId: meta.selfUserId ?? null,
      capturedAt,
    };
    const msg = normalizeDiscordMessage(data, msgMeta);
    const referencedMessages: DiscordCapturedMessage[] = [];
    if (msg) {
      const refStub = extractEmbeddedReferencedMessage(data, msgMeta, {
        channelId: msg.channelId,
        guildId: msg.guildId,
        scope: msg.scope,
      });
      if (refStub) referencedMessages.push(refStub);

      // 経路 5: 自分の MESSAGE_CREATE に付属する member.roles で自己ロールを補完
      if (eventType === 'MESSAGE_CREATE' && msg.isSelf && msg.guildId && Array.isArray(msg.authorRoleIds)) {
        selfRoleUpdates.push({
          guildId: msg.guildId,
          roleIds: msg.authorRoleIds,
          updatedAt: capturedAt,
        });
      }
    }

    return buildResult({
      messages: msg ? [msg] : [],
      referencedMessages,
      summaryNote: msg
        ? `WS ${eventType}: ch=${msg.channelId} (${msg.scope === 'dm' ? 'DM' : msg.scope === 'group' ? 'GroupDM' : msg.guildId ? `guild=${msg.guildId}` : 'Guild未特定'})`
        : null,
    });
  }

  // MESSAGE_REACTION_ADD: user_id, channel_id, message_id, guild_id, emoji.name のみ最小抽出
  // ※ 大規模サーバー補完のため、自分のリアクションに限り member.roles (Snowflake 配列のみ) を selfRoleUpdates へ抽出し、activities や PII には混ぜない
  if (op === 0 && eventType === 'MESSAGE_REACTION_ADD' && data && typeof data === 'object') {
    const reactObj = data as Record<string, unknown>;
    const actorId = nonEmptyString(reactObj.user_id);
    const channelId = nonEmptyString(reactObj.channel_id);
    const targetMessageId = nonEmptyString(reactObj.message_id);
    const guildId = nonEmptyString(reactObj.guild_id);
    const rawEmoji =
      reactObj.emoji && typeof reactObj.emoji === 'object'
        ? (reactObj.emoji as Record<string, unknown>)
        : null;
    const rawEmojiName = typeof rawEmoji?.name === 'string' && rawEmoji.name.trim() ? rawEmoji.name.trim() : null;
    const emojiName = rawEmojiName ? safeTruncate(rawEmojiName, 64) : null;

    const isSelfActor = Boolean(meta.selfUserId && actorId && actorId === meta.selfUserId);
    if (isSelfActor && guildId && reactObj.member && typeof reactObj.member === 'object') {
      const memberRoles = (reactObj.member as Record<string, unknown>).roles;
      if (Array.isArray(memberRoles)) {
        selfRoleUpdates.push({
          guildId,
          roleIds: sanitizeSafeRoleIds(memberRoles, guildId),
          updatedAt: capturedAt,
        });
      }
    }

    const activities: DiscordCapturedActivity[] = [];
    if (actorId && channelId && targetMessageId) {
      activities.push({
        activityType: 'reaction_add',
        channelId,
        guildId,
        targetMessageId,
        threadId: null,
        actorId,
        isSelf: isSelfActor,
        emojiName,
        occurredAt: capturedAt,
      });
    }

    return buildResult({ activities });
  }

  // MESSAGE_DELETE / MESSAGE_DELETE_BULK
  if (op === 0 && (eventType === 'MESSAGE_DELETE' || eventType === 'MESSAGE_DELETE_BULK') && data && typeof data === 'object') {
    const delObj = data as Record<string, unknown>;
    const channelId = nonEmptyString(delObj.channel_id);
    const guildId = nonEmptyString(delObj.guild_id);
    const ids: string[] = [];

    if (eventType === 'MESSAGE_DELETE') {
      const id = nonEmptyString(delObj.id);
      if (id) ids.push(id);
    } else if (Array.isArray(delObj.ids)) {
      for (const rawId of delObj.ids.slice(0, 500)) {
        const id = nonEmptyString(rawId);
        if (id && !ids.includes(id)) ids.push(id);
      }
    }

    const deletions: DiscordMessageDeletion[] =
      channelId && ids.length > 0
        ? [{ eventType, channelId, guildId, messageIds: ids, deletedAt: capturedAt }]
        : [];

    return buildResult({
      deletions,
      summaryNote:
        deletions.length > 0
          ? `WS ${eventType}: ch=${channelId} (${ids.length} 件削除)`
          : null,
    });
  }

  // READY: d.user.id（PII 非保持）と Guild/Channel/Thread/private_channels/Role/自己ロールのみ安全に抽出
  if (op === 0 && eventType === 'READY' && data && typeof data === 'object') {
    const readyData = data as Record<string, unknown>;
    const rawUser =
      readyData.user && typeof readyData.user === 'object'
        ? (readyData.user as Record<string, unknown>)
        : null;
    // ユーザーIDのみを受動取得（email / phone / global_name / session_id 等は一切取得しない）
    const selfUserId = nonEmptyString(rawUser?.id);
    const effectiveSelfId = selfUserId ?? meta.selfUserId ?? null;

    const rawGuilds = Array.isArray(readyData.guilds) ? readyData.guilds : [];
    const rawMergedMembers = Array.isArray(readyData.merged_members) ? readyData.merged_members : [];
    const rawPrivateChannels = Array.isArray(readyData.private_channels) ? readyData.private_channels : [];
    const readyGuildOrder: string[] = [];

    const parentReadableMap = new Map<string, boolean | null>();
    if (meta.existingChannelReadability) {
      for (const [cid, r] of Object.entries(meta.existingChannelReadability)) {
        if (r === true || r === false) parentReadableMap.set(cid, r);
      }
    }

    for (let i = 0; i < rawGuilds.length; i += 1) {
      const g = rawGuilds[i];
      const gInfo = extractSafeGuildInfo(g);
      readyGuildOrder.push(gInfo?.id ?? '');

      let resolvedSelfRoles: string[] | null = gInfo?.id ? meta.selfRolesByGuild?.[gInfo.id] ?? null : null;
      if (effectiveSelfId && gInfo?.id) {
        const gObj = g && typeof g === 'object' ? (g as Record<string, unknown>) : null;
        const fromMerged =
          i < rawMergedMembers.length
            ? findSelfRolesInMergedMemberEntry(rawMergedMembers[i], effectiveSelfId, gInfo.id)
            : null;
        const fromMembers =
          fromMerged !== null
            ? fromMerged
            : findSelfRolesInMemberArray(gObj?.members, effectiveSelfId, gInfo.id);
        if (fromMembers !== null) {
          resolvedSelfRoles = fromMembers;
          selfRoleUpdates.push({
            guildId: gInfo.id,
            roleIds: fromMembers,
            updatedAt: capturedAt,
          });
        }
      }

      collectGuildAndNestedChannels(g, guilds, channels, roles, {
        selfUserId: effectiveSelfId,
        selfRolesOverride: resolvedSelfRoles,
        selfRolesByGuild: meta.selfRolesByGuild,
        permMemory: meta.permMemory,
        parentReadableMap,
      });
    }
    for (const pc of rawPrivateChannels) {
      const info = extractSafeChannelInfo(pc, { forcedScope: 'dm' });
      if (info) channels.push(info);
    }

    return buildResult({
      selfUserId,
      readyGuildOrder,
      sessionSignal: { kind: 'ready', at: capturedAt },
      summaryNote: `Gateway READY 受信 (guilds=${rawGuilds.length}, private_channels=${rawPrivateChannels.length}${selfUserId ? ', selfUserId取得済' : ''})`,
    });
  }

  if (op === 0 && eventType === 'RESUMED') {
    return buildResult({
      sessionSignal: { kind: 'resumed', at: capturedAt },
      summaryNote: 'Gateway RESUMED 受信（オンライン観測を継続）',
    });
  }

  if (op === 0 && eventType === 'READY_SUPPLEMENTAL' && data && typeof data === 'object') {
    const suppData = data as Record<string, unknown>;
    const rawGuilds = Array.isArray(suppData.guilds) ? suppData.guilds : [];
    const rawMergedMembers = Array.isArray(suppData.merged_members) ? suppData.merged_members : [];
    const effectiveSelfId = meta.selfUserId ?? null;

    const parentReadableMap = new Map<string, boolean | null>();
    if (meta.existingChannelReadability) {
      for (const [cid, r] of Object.entries(meta.existingChannelReadability)) {
        if (r === true || r === false) parentReadableMap.set(cid, r);
      }
    }

    const inlineSelfRolesByGuild: Record<string, string[]> = { ...(meta.selfRolesByGuild ?? {}) };
    if (effectiveSelfId && rawMergedMembers.length > 0) {
      for (let i = 0; i < rawMergedMembers.length; i += 1) {
        const inlineGuild = i < rawGuilds.length ? extractSafeGuildInfo(rawGuilds[i]) : null;
        if (inlineGuild?.id) {
          const found = findSelfRolesInMergedMemberEntry(rawMergedMembers[i], effectiveSelfId, inlineGuild.id);
          if (found !== null) {
            inlineSelfRolesByGuild[inlineGuild.id] = found;
            selfRoleUpdates.push({
              guildId: inlineGuild.id,
              roleIds: found,
              updatedAt: capturedAt,
            });
          }
        } else {
          const found = findSelfRolesInMergedMemberEntry(rawMergedMembers[i], effectiveSelfId, null);
          if (found !== null) {
            supplementalSelfRoleUpdates.push({
              guildIndex: i,
              roleIds: found,
              updatedAt: capturedAt,
            });
          }
        }
      }
    }

    for (let i = 0; i < rawGuilds.length; i += 1) {
      collectGuildAndNestedChannels(rawGuilds[i], guilds, channels, roles, {
        selfUserId: effectiveSelfId,
        selfRolesByGuild: inlineSelfRolesByGuild,
        permMemory: meta.permMemory,
        parentReadableMap,
      });
    }
    return buildResult();
  }

  if (op === 0 && (eventType === 'GUILD_CREATE' || eventType === 'GUILD_UPDATE') && data && typeof data === 'object') {
    const effectiveSelfId = meta.selfUserId ?? null;
    const gInfo = extractSafeGuildInfo(data);
    const gObj = data as Record<string, unknown>;
    let resolvedSelfRoles: string[] | null = gInfo?.id ? meta.selfRolesByGuild?.[gInfo.id] ?? null : null;
    if (eventType === 'GUILD_CREATE' && effectiveSelfId && gInfo?.id) {
      const found = findSelfRolesInMemberArray(gObj.members, effectiveSelfId, gInfo.id);
      if (found !== null) {
        resolvedSelfRoles = found;
        selfRoleUpdates.push({
          guildId: gInfo.id,
          roleIds: found,
          updatedAt: capturedAt,
        });
      }
    }
    const parentReadableMap = new Map<string, boolean | null>();
    if (meta.existingChannelReadability) {
      for (const [cid, r] of Object.entries(meta.existingChannelReadability)) {
        if (r === true || r === false) parentReadableMap.set(cid, r);
      }
    }
    collectGuildAndNestedChannels(data, guilds, channels, roles, {
      selfUserId: effectiveSelfId,
      selfRolesOverride: resolvedSelfRoles,
      selfRolesByGuild: meta.selfRolesByGuild,
      permMemory: meta.permMemory,
      parentReadableMap,
    });
    return buildResult();
  }

  // GUILD_MEMBER_UPDATE: 自分・第三者のロール配列のみ安全抽出（nick / avatar / email 等は一切非参照）
  if (op === 0 && eventType === 'GUILD_MEMBER_UPDATE' && data && typeof data === 'object') {
    const gmData = data as Record<string, unknown>;
    const guildId = nonEmptyString(gmData.guild_id);
    const userObj =
      gmData.user && typeof gmData.user === 'object' ? (gmData.user as Record<string, unknown>) : null;
    const userId = nonEmptyString(userObj?.id);
    if (guildId && userId && Array.isArray(gmData.roles)) {
      const roleIds = sanitizeSafeRoleIds(gmData.roles, guildId);
      if (meta.selfUserId && userId === meta.selfUserId) {
        selfRoleUpdates.push({
          guildId,
          roleIds,
          updatedAt: capturedAt,
        });
      } else {
        memberRoleUpdates.push({
          guildId,
          userId,
          isBot: Boolean(userObj?.bot),
          roleIds,
          updatedAt: capturedAt,
        });
      }
    }
    return buildResult();
  }

  if (
    op === 0 &&
    (eventType === 'GUILD_ROLE_CREATE' || eventType === 'GUILD_ROLE_UPDATE') &&
    data &&
    typeof data === 'object'
  ) {
    const grData = data as Record<string, unknown>;
    const guildId = nonEmptyString(grData.guild_id);
    if (guildId && grData.role && typeof grData.role === 'object') {
      extractSafeRoleCatalog([grData.role], guildId, roles);
      if (meta.permMemory) {
        const ro = grData.role as Record<string, unknown>;
        const rid = nonEmptyString(ro.id);
        const bits = parsePermissionBits(ro.permissions);
        if (rid && bits !== null) {
          const entry = meta.permMemory.guilds.get(guildId) ?? { isOwner: false, rolePermissions: {} };
          entry.rolePermissions[rid] = bits.toString(10);
          meta.permMemory.guilds.set(guildId, entry);
        }
      }
    }
    return buildResult();
  }

  if (op === 0 && eventType === 'GUILD_ROLE_DELETE' && data && typeof data === 'object') {
    const grData = data as Record<string, unknown>;
    const guildId = nonEmptyString(grData.guild_id);
    const roleId = nonEmptyString(grData.role_id);
    if (guildId && roleId && isSnowflakeId(guildId) && isSnowflakeId(roleId)) {
      deletedRoles.push({ guildId, roleId });
      const entry = meta.permMemory?.guilds.get(guildId);
      if (entry) {
        delete entry.rolePermissions[roleId];
      }
    }
    return buildResult();
  }

  if (
    op === 0 &&
    (eventType === 'CHANNEL_CREATE' ||
      eventType === 'CHANNEL_UPDATE' ||
      eventType === 'THREAD_CREATE' ||
      eventType === 'THREAD_UPDATE') &&
    data &&
    typeof data === 'object'
  ) {
    const objData = data as Record<string, unknown>;
    const rawGuildId = nonEmptyString(objData.guild_id);
    const parentReadableMap = new Map<string, boolean | null>();
    if (meta.existingChannelReadability) {
      for (const [cid, r] of Object.entries(meta.existingChannelReadability)) {
        if (r === true || r === false) parentReadableMap.set(cid, r);
      }
    }
    const info = extractSafeChannelInfo(data, {
      selfUserId: meta.selfUserId ?? null,
      guildPerm: rawGuildId ? meta.permMemory?.guilds.get(rawGuildId) : undefined,
      selfRoles: rawGuildId ? meta.selfRolesByGuild?.[rawGuildId] ?? null : null,
      parentReadableMap,
    });
    if (info) {
      channels.push(info);
    } else {
      const id = nonEmptyString(objData.id);
      const parentId = nonEmptyString(objData.parent_id);
      const rawName =
        typeof objData.name === 'string' && objData.name.trim()
          ? safeTruncate(objData.name.trim(), 80)
          : null;
      if (id && parentId) {
        channels.push({ id, guildId: null, scope: 'guild', name: rawName, parentId });
      }
    }

    // THREAD_CREATE は newly_created === true の新規スレッド作成のみ反応イベントとして抽出（既存スレッド同期は誤キャンセル防止のため除外）
    const activities: DiscordCapturedActivity[] = [];
    if (eventType === 'THREAD_CREATE' && objData.newly_created === true) {
      const threadId = nonEmptyString(objData.id);
      const parentId = nonEmptyString(objData.parent_id);
      const ownerId = nonEmptyString(objData.owner_id);
      const guildId = nonEmptyString(objData.guild_id);
      if (threadId && parentId && ownerId) {
        const threadMeta =
          objData.thread_metadata && typeof objData.thread_metadata === 'object'
            ? (objData.thread_metadata as Record<string, unknown>)
            : null;
        const occurredAt = nonEmptyString(threadMeta?.create_timestamp) ?? capturedAt;
        activities.push({
          activityType: 'thread_create',
          channelId: parentId,
          guildId,
          targetMessageId: threadId,
          threadId,
          actorId: ownerId,
          isSelf: Boolean(meta.selfUserId && ownerId === meta.selfUserId),
          emojiName: null,
          occurredAt,
        });
      }
    }

    return buildResult({ activities });
  }

  if (op === 0 && eventType === 'THREAD_LIST_SYNC' && data && typeof data === 'object') {
    const syncData = data as Record<string, unknown>;
    const guildId = nonEmptyString(syncData.guild_id);
    if (guildId) {
      const parentReadableMap = new Map<string, boolean | null>();
      if (meta.existingChannelReadability) {
        for (const [cid, r] of Object.entries(meta.existingChannelReadability)) {
          if (r === true || r === false) parentReadableMap.set(cid, r);
        }
      }
      const guildPerm = meta.permMemory?.guilds.get(guildId);
      const selfRoles = meta.selfRolesByGuild?.[guildId] ?? null;
      if (Array.isArray(syncData.threads)) {
        for (const th of syncData.threads) {
          const info = extractSafeChannelInfo(th, {
            fallbackGuildId: guildId,
            selfUserId: meta.selfUserId ?? null,
            guildPerm,
            selfRoles,
            parentReadableMap,
          });
          if (info) channels.push(info);
        }
      }
      if (Array.isArray(syncData.channel_ids)) {
        for (const cid of syncData.channel_ids) {
          const chId = nonEmptyString(cid);
          if (chId) {
            channels.push({ id: chId, guildId, scope: 'guild', name: null, parentId: null });
          }
        }
      }
    }
    return buildResult();
  }

  if (
    op === 0 &&
    (eventType === 'THREAD_MEMBER_UPDATE' || eventType === 'THREAD_MEMBERS_UPDATE') &&
    data &&
    typeof data === 'object'
  ) {
    const tmData = data as Record<string, unknown>;
    const threadId = nonEmptyString(tmData.id);
    const guildId = nonEmptyString(tmData.guild_id);
    if (threadId && guildId) {
      channels.push({ id: threadId, guildId, scope: 'guild', name: null, parentId: null });
    }
    return buildResult();
  }

  if (op === 10 && data && typeof data === 'object') {
    const helloData = data as Record<string, unknown>;
    const heartbeat = typeof helloData.heartbeat_interval === 'number' ? helloData.heartbeat_interval : null;
    return buildResult({
      eventType: 'HELLO',
      summaryNote: heartbeat ? `Gateway HELLO 受信 (heartbeat=${heartbeat}ms)` : 'Gateway HELLO 受信',
    });
  }

  if (op === 11) {
    return buildResult({
      eventType: 'HEARTBEAT_ACK',
      sessionSignal: { kind: 'heartbeat_ack', at: capturedAt },
    });
  }

  return buildResult();
}

export interface ExtractRestMessagesResult {
  messages: DiscordCapturedMessage[];
  referencedMessages: DiscordCapturedMessage[];
  isArrayResponse: boolean;
}

export function extractMessagesFromRestBodyDetailed(
  bodyText: string,
  meta: {
    channelIdFromUrl?: string | null;
    guildIdFromUrl?: string | null;
    fallbackScope?: 'guild' | 'dm' | 'group' | 'unknown' | null;
    isDm?: boolean;
    isSearchResult?: boolean;
    guildName?: string | null;
    channelName?: string | null;
    parentChannelId?: string | null;
    selfUserId?: string | null;
    capturedAt?: string;
  } = {},
): ExtractRestMessagesResult {
  if (typeof bodyText !== 'string' || bodyText.trim().length === 0) {
    return { messages: [], referencedMessages: [], isArrayResponse: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { messages: [], referencedMessages: [], isArrayResponse: false };
  }

  const capturedAt = meta.capturedAt ?? new Date().toISOString();
  const baseMeta: NormalizeMessageMeta = {
    source: 'REST',
    eventType: meta.isSearchResult ? 'REST_SEARCH' : 'REST_MESSAGES',
    captureOrigin: meta.isSearchResult ? 'rest_search' : 'rest_history',
    fallbackChannelId: meta.channelIdFromUrl ?? null,
    fallbackGuildId: meta.guildIdFromUrl ?? null,
    fallbackScope: meta.fallbackScope ?? (meta.isDm === true ? 'dm' : null),
    isDm: meta.isDm,
    guildName: meta.guildName ?? null,
    channelName: meta.channelName ?? null,
    parentChannelId: meta.parentChannelId ?? null,
    selfUserId: meta.selfUserId ?? null,
    capturedAt,
  };

  const candidates: unknown[] = [];
  const isArrayResponse = Array.isArray(parsed);
  if (Array.isArray(parsed)) {
    candidates.push(...parsed);
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.messages)) {
      for (const group of obj.messages) {
        if (Array.isArray(group)) {
          candidates.push(...group);
        } else {
          candidates.push(group);
        }
      }
    } else if (typeof obj.id === 'string' && typeof obj.channel_id === 'string') {
      candidates.push(obj);
    }
  }

  const messages: DiscordCapturedMessage[] = [];
  const referencedMessages: DiscordCapturedMessage[] = [];
  const seenPrimaryIds = new Set<string>();

  for (const item of candidates) {
    const normalized = normalizeDiscordMessage(item, baseMeta);
    if (!normalized) continue;
    messages.push(normalized);
    seenPrimaryIds.add(`${normalized.channelId}:${normalized.id}`);
    const refStub = extractEmbeddedReferencedMessage(item, baseMeta, {
      channelId: normalized.channelId,
      guildId: normalized.guildId,
      scope: normalized.scope,
    });
    if (refStub) {
      referencedMessages.push(refStub);
    }
  }

  const dedupedRefs = referencedMessages.filter((r) => !seenPrimaryIds.has(`${r.channelId}:${r.id}`));
  return { messages, referencedMessages: dedupedRefs, isArrayResponse };
}

export function extractMessagesFromRestBody(
  bodyText: string,
  meta: {
    channelIdFromUrl?: string | null;
    guildIdFromUrl?: string | null;
    fallbackScope?: 'guild' | 'dm' | 'group' | 'unknown' | null;
    isDm?: boolean;
    isSearchResult?: boolean;
    guildName?: string | null;
    channelName?: string | null;
    parentChannelId?: string | null;
    selfUserId?: string | null;
    capturedAt?: string;
  } = {},
): DiscordCapturedMessage[] {
  return extractMessagesFromRestBodyDetailed(bodyText, meta).messages;
}

export function extractChannelMetadataFromRestBody(
  bodyText: string,
  meta: {
    kind?: string | null;
    guildIdFromUrl?: string | null;
    channelIdFromUrl?: string | null;
    selfUserId?: string | null;
    selfRolesByGuild?: Record<string, string[]>;
    permMemory?: PermissionEvaluationMemory;
    existingChannelReadability?: Record<string, boolean | null | undefined>;
  } = {},
): { channels: SafeChannelInfo[] } {
  const channels: SafeChannelInfo[] = [];
  if (typeof bodyText !== 'string' || bodyText.trim().length === 0) {
    return { channels };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { channels };
  }

  const fallbackGuildId = meta.guildIdFromUrl ?? null;
  const forcedScope = meta.kind === 'dm_channels' ? 'dm' : null;
  const parentReadableMap = new Map<string, boolean | null>();
  if (meta.existingChannelReadability) {
    for (const [cid, r] of Object.entries(meta.existingChannelReadability)) {
      if (r === true || r === false) parentReadableMap.set(cid, r);
    }
  }

  const pushChannel = (raw: unknown, extraGuildId = fallbackGuildId): void => {
    const rawObj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const rawGid = nonEmptyString(rawObj?.guild_id) ?? extraGuildId;
    const info = extractSafeChannelInfo(raw, {
      fallbackGuildId: extraGuildId,
      forcedScope,
      selfUserId: meta.selfUserId ?? null,
      guildPerm: rawGid ? meta.permMemory?.guilds.get(rawGid) : undefined,
      selfRoles: rawGid ? meta.selfRolesByGuild?.[rawGid] ?? null : null,
      parentReadableMap,
    });
    if (info) channels.push(info);
  };

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (meta.kind === 'channel_messages' || meta.kind === undefined) {
        if (item && typeof item === 'object') {
          const msgObj = item as Record<string, unknown>;
          const msgChannelId = nonEmptyString(msgObj.channel_id) ?? meta.channelIdFromUrl ?? null;
          const msgGuildId = nonEmptyString(msgObj.guild_id);
          if (msgChannelId && msgGuildId) {
            channels.push({
              id: msgChannelId,
              guildId: msgGuildId,
              scope: 'guild',
              name: null,
              parentId: null,
            });
          }
          if (msgObj.thread) {
            pushChannel(msgObj.thread, msgGuildId ?? fallbackGuildId);
            const threadObj = msgObj.thread as Record<string, unknown>;
            const threadGuildId = nonEmptyString(threadObj.guild_id);
            const threadParentId = nonEmptyString(threadObj.parent_id);
            if (threadGuildId && threadParentId) {
              channels.push({
                id: threadParentId,
                guildId: threadGuildId,
                scope: 'guild',
                name: null,
                parentId: null,
              });
            }
          }
        }
      }
      pushChannel(item);
    }
    return { channels };
  }

  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.threads)) {
      for (const th of obj.threads) pushChannel(th);
    }
    if (Array.isArray(obj.channels)) {
      for (const ch of obj.channels) pushChannel(ch);
    }
    if (typeof obj.id === 'string' && !Array.isArray(obj.messages)) {
      pushChannel(obj);
    }
  }

  return { channels };
}
