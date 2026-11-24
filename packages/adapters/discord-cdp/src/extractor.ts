// Discord の WebSocket ペイロードおよび REST レスポンスから
// 非機密なメッセージ・転送スナップショット・添付メタ・ディレクトリ・selfUserId を安全に抽出するモジュール

import {
  safeTruncate,
  sanitizeAttachmentMeta,
  sanitizeUrl,
  type AttachmentMeta,
  type ForwardEmbedSummary,
  type ForwardSnapshot,
} from '@orca-social-bridge/core';

const DISCORD_API_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
]);

const LOCAL_MOCK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const CHANNEL_MESSAGES_PATH_PATTERN = /^\/api\/(?:v\d+\/)?channels\/([^/]+)\/messages(?:\/[^/]+)?$/i;
const GUILD_SEARCH_PATH_PATTERN = /^\/api\/(?:v\d+\/)?guilds\/([^/]+)\/messages\/search$/i;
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
  scope: 'guild' | 'dm';
  name: string | null;
  parentId: string | null;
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
  scope: 'guild' | 'dm' | 'unknown';
  isDm: boolean;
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
  attachmentCount: number;
  embedCount: number;
  timestamp: string | null;
  source: 'WS' | 'REST';
  eventType: string;
  capturedAt: string;
  jumpUrl: string;
}

export interface RestUrlMatch {
  matched: boolean;
  kind: 'channel_messages' | 'guild_search' | null;
  channelIdFromUrl: string | null;
  guildIdFromUrl: string | null;
}

export interface MetaRestUrlMatch {
  matched: boolean;
  kind: 'channel_meta' | 'guild_channels' | 'guild_threads' | 'channel_threads' | 'dm_channels' | null;
  channelIdFromUrl: string | null;
  guildIdFromUrl: string | null;
}

export interface GatewayExtractionResult {
  op: number | null;
  eventType: string | null;
  seq: number | null;
  /** READY の d.user.id のみを受動抽出（email / phone / token 等は一切保持しない） */
  selfUserId: string | null;
  messages: DiscordCapturedMessage[];
  guilds: SafeGuildInfo[];
  channels: SafeChannelInfo[];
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

export function matchDiscordMessageRestUrl(rawUrl: string): RestUrlMatch {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
  }
  try {
    const url = new URL(rawUrl);
    if (!isAllowedDiscordOrMockHost(url.hostname)) {
      return { matched: false, kind: null, channelIdFromUrl: null, guildIdFromUrl: null };
    }
    const channelMatch = CHANNEL_MESSAGES_PATH_PATTERN.exec(url.pathname);
    if (channelMatch) {
      return {
        matched: true,
        kind: 'channel_messages',
        channelIdFromUrl: channelMatch[1] ?? null,
        guildIdFromUrl: null,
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

function extractSafeChannelInfo(
  rawChannel: unknown,
  options: { fallbackGuildId?: string | null; forcedScope?: 'guild' | 'dm' | null } = {},
): SafeChannelInfo | null {
  if (!rawChannel || typeof rawChannel !== 'object') return null;
  const obj = rawChannel as Record<string, unknown>;
  const id = nonEmptyString(obj.id);
  if (!id) return null;

  const guildId = nonEmptyString(obj.guild_id) ?? options.fallbackGuildId ?? null;
  const parentId = nonEmptyString(obj.parent_id);
  const type = typeof obj.type === 'number' ? obj.type : null;
  const rawName = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : null;
  const name = rawName ? safeTruncate(rawName, 80) : null;

  let scope: 'guild' | 'dm' | null = null;
  if (guildId) {
    scope = 'guild';
  } else if (options.forcedScope === 'dm' || type === 1 || type === 3) {
    scope = 'dm';
  }

  if (!scope) return null;

  return {
    id,
    guildId: scope === 'guild' ? guildId : null,
    scope,
    name,
    parentId,
  };
}

function collectGuildAndNestedChannels(
  rawGuild: unknown,
  guildsOut: SafeGuildInfo[],
  channelsOut: SafeChannelInfo[],
): void {
  const guildInfo = extractSafeGuildInfo(rawGuild);
  if (!guildInfo) return;
  guildsOut.push(guildInfo);

  const obj = rawGuild as Record<string, unknown>;
  if (Array.isArray(obj.channels)) {
    for (const ch of obj.channels) {
      const info = extractSafeChannelInfo(ch, { fallbackGuildId: guildInfo.id });
      if (info) channelsOut.push(info);
    }
  }
  if (Array.isArray(obj.threads)) {
    for (const th of obj.threads) {
      const info = extractSafeChannelInfo(th, { fallbackGuildId: guildInfo.id });
      if (info) channelsOut.push(info);
    }
  }
}

/**
 * 添付配列から安全なメタ情報のみホワイトリスト抽出する（url / proxy_url は除外）。
 */
function extractSafeAttachments(rawAttachments: unknown): AttachmentMeta[] {
  if (!Array.isArray(rawAttachments)) return [];
  const result: AttachmentMeta[] = [];
  for (const item of rawAttachments.slice(0, 20)) {
    const normalized = sanitizeAttachmentMeta(item);
    if (normalized) {
      result.push(normalized);
    }
  }
  return result;
}

/**
 * Embed 配列から安全な要約（title / description / サニタイズ済み url）を抽出する。
 */
function extractSafeEmbedSummaries(rawEmbeds: unknown): ForwardEmbedSummary[] {
  if (!Array.isArray(rawEmbeds)) return [];
  const result: ForwardEmbedSummary[] = [];
  for (const item of rawEmbeds.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === 'string' && obj.title.trim() ? safeTruncate(obj.title.trim(), 200) : null;
    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? safeTruncate(obj.description.trim(), 500)
        : null;
    const url = typeof obj.url === 'string' && obj.url.trim() ? sanitizeUrl(obj.url.trim()) : null;
    if (title || description || url) {
      result.push({ title, description, url });
    }
  }
  return result;
}

/**
 * Discord の message_snapshots（転送メッセージ）から安全なスナップショット一覧を抽出する。
 */
function extractForwardSnapshots(rawObj: Record<string, unknown>): ForwardSnapshot[] {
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
    });
  }
  return forwards;
}

/**
 * メッセージ本文や mentions 配列からメンション対象ユーザー ID を重複なく収集する。
 */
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

  // 本文中の <@123456> / <@!123456> も補完的に抽出
  const pattern = /<@!?(\d{5,30})>/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(rawContent)) !== null) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

/**
 * selfUserId を踏まえて isSelf と mentionsSelf を算出する。
 */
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
  fallbackChannelId?: string | null;
  fallbackGuildId?: string | null;
  fallbackScope?: 'guild' | 'dm' | 'unknown' | null;
  isDm?: boolean;
  guildName?: string | null;
  channelName?: string | null;
  parentChannelId?: string | null;
  selfUserId?: string | null;
  capturedAt?: string;
}

/**
 * Discord メッセージオブジェクトから安全なフィールドだけをホワイトリスト抽出する。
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
  const authorId = nonEmptyString(authorRaw?.id);
  const globalName =
    typeof authorRaw?.global_name === 'string' && authorRaw.global_name.trim()
      ? authorRaw.global_name.trim()
      : null;
  const username =
    typeof authorRaw?.username === 'string' && authorRaw.username.trim()
      ? authorRaw.username.trim()
      : null;
  const authorName =
    globalName && username && globalName !== username
      ? `${globalName} (@${username})`
      : globalName ?? username ?? (authorId ? `user:${authorId}` : '(不明な送信者)');

  const guildId = nonEmptyString(obj.guild_id) ?? meta.fallbackGuildId ?? null;
  const scope: 'guild' | 'dm' | 'unknown' = guildId
    ? 'guild'
    : meta.fallbackScope === 'dm' || meta.isDm === true
      ? 'dm'
      : 'unknown';

  const attachments = extractSafeAttachments(obj.attachments);
  const attachmentCount = Array.isArray(obj.attachments) ? obj.attachments.length : attachments.length;
  const embedCount = Array.isArray(obj.embeds) ? obj.embeds.length : 0;
  const forwards = extractForwardSnapshots(obj);

  const rawContent = typeof obj.content === 'string' ? obj.content : '';
  const mentionedUserIds = extractMentionedUserIds(obj, rawContent);

  const refMsg =
    obj.referenced_message && typeof obj.referenced_message === 'object'
      ? (obj.referenced_message as Record<string, unknown>)
      : null;
  const refAuthor =
    refMsg?.author && typeof refMsg.author === 'object'
      ? (refMsg.author as Record<string, unknown>)
      : null;
  const repliedToUserId = nonEmptyString(refAuthor?.id);

  const { isSelf, mentionsSelf } = computeSelfFlags(
    { authorId, mentionedUserIds, repliedToUserId },
    meta.selfUserId ?? null,
  );

  let displayContent = safeTruncate(rawContent, 1500);
  if (!displayContent) {
    const parts: string[] = [];
    if (forwards.length > 0) parts.push(`転送メッセージ ${forwards.length} 件`);
    if (attachmentCount > 0) parts.push(`添付ファイル ${attachmentCount} 件`);
    if (embedCount > 0) parts.push(`埋め込み ${embedCount} 件`);
    displayContent = parts.length > 0 ? `[${parts.join(' / ')}]` : '(本文なし)';
  }

  const timestamp = nonEmptyString(obj.timestamp) ?? nonEmptyString(obj.edited_timestamp);
  const jumpUrl = `https://discord.com/channels/${guildId ?? '@me'}/${channelId}/${id}`;

  return {
    id,
    channelId,
    parentChannelId: meta.parentChannelId ?? null,
    guildId,
    guildName: typeof meta.guildName === 'string' && meta.guildName ? safeTruncate(meta.guildName, 80) : null,
    channelName: typeof meta.channelName === 'string' && meta.channelName ? safeTruncate(meta.channelName, 80) : null,
    scope,
    isDm: scope === 'dm',
    authorId,
    authorName: safeTruncate(authorName, 120),
    authorIsBot: Boolean(authorRaw?.bot),
    isSelf,
    mentionsSelf,
    mentionedUserIds,
    repliedToUserId,
    content: displayContent,
    forwards,
    attachments,
    attachmentCount,
    embedCount,
    timestamp,
    source: meta.source,
    eventType: meta.eventType,
    capturedAt: meta.capturedAt ?? new Date().toISOString(),
    jumpUrl,
  };
}

/**
 * Discord Gateway JSON ペイロードからメッセージ・ディレクトリ・selfUserId を安全に抽出する。
 * READY イベントの session_id / token / email / phone 等の機密項目は絶対に読み取らない。
 */
export function extractFromGatewayPayload(
  payload: unknown,
  meta: { capturedAt?: string; selfUserId?: string | null } = {},
): GatewayExtractionResult {
  const capturedAt = meta.capturedAt ?? new Date().toISOString();
  const guilds: SafeGuildInfo[] = [];
  const channels: SafeChannelInfo[] = [];
  const dmCandidateChannelIds: string[] = [];

  const empty: GatewayExtractionResult = {
    op: null,
    eventType: null,
    seq: null,
    selfUserId: null,
    messages: [],
    guilds,
    channels,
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

    const msg = normalizeDiscordMessage(data, {
      source: 'WS',
      eventType,
      fallbackScope: eventType === 'MESSAGE_CREATE' && !rawGuildId ? 'dm' : null,
      selfUserId: meta.selfUserId ?? null,
      capturedAt,
    });

    return {
      op,
      eventType,
      seq,
      selfUserId: null,
      messages: msg ? [msg] : [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: msg
        ? `WS ${eventType}: ch=${msg.channelId} (${msg.scope === 'dm' ? 'DM' : msg.guildId ? `guild=${msg.guildId}` : 'Guild未特定'})`
        : null,
    };
  }

  // READY: d.user.id（PII 非保持）と Guild/Channel/Thread/private_channels マップのみ安全に抽出
  if (op === 0 && eventType === 'READY' && data && typeof data === 'object') {
    const readyData = data as Record<string, unknown>;
    const rawUser =
      readyData.user && typeof readyData.user === 'object'
        ? (readyData.user as Record<string, unknown>)
        : null;
    // ユーザーIDのみを受動取得（email / phone / global_name / session_id 等は取得しない）
    const selfUserId = nonEmptyString(rawUser?.id);

    const rawGuilds = Array.isArray(readyData.guilds) ? readyData.guilds : [];
    const rawPrivateChannels = Array.isArray(readyData.private_channels) ? readyData.private_channels : [];

    for (const g of rawGuilds) {
      collectGuildAndNestedChannels(g, guilds, channels);
    }
    for (const pc of rawPrivateChannels) {
      const info = extractSafeChannelInfo(pc, { forcedScope: 'dm' });
      if (info) channels.push(info);
    }

    return {
      op,
      eventType,
      seq,
      selfUserId,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: `Gateway READY 受信 (guilds=${rawGuilds.length}, private_channels=${rawPrivateChannels.length}${selfUserId ? ', selfUserId取得済' : ''})`,
    };
  }

  if (op === 0 && eventType === 'READY_SUPPLEMENTAL' && data && typeof data === 'object') {
    const suppData = data as Record<string, unknown>;
    const rawGuilds = Array.isArray(suppData.guilds) ? suppData.guilds : [];
    for (const g of rawGuilds) {
      collectGuildAndNestedChannels(g, guilds, channels);
    }
    return {
      op,
      eventType,
      seq,
      selfUserId: null,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: null,
    };
  }

  if (op === 0 && (eventType === 'GUILD_CREATE' || eventType === 'GUILD_UPDATE') && data && typeof data === 'object') {
    collectGuildAndNestedChannels(data, guilds, channels);
    return {
      op,
      eventType,
      seq,
      selfUserId: null,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: null,
    };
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
    const info = extractSafeChannelInfo(data);
    if (info) {
      channels.push(info);
    } else {
      const objData = data as Record<string, unknown>;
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
    return {
      op,
      eventType,
      seq,
      selfUserId: null,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: null,
    };
  }

  if (op === 0 && eventType === 'THREAD_LIST_SYNC' && data && typeof data === 'object') {
    const syncData = data as Record<string, unknown>;
    const guildId = nonEmptyString(syncData.guild_id);
    if (guildId) {
      if (Array.isArray(syncData.threads)) {
        for (const th of syncData.threads) {
          const info = extractSafeChannelInfo(th, { fallbackGuildId: guildId });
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
    return {
      op,
      eventType,
      seq,
      selfUserId: null,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: null,
    };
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
    return {
      op,
      eventType,
      seq,
      selfUserId: null,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: null,
    };
  }

  if (op === 10 && data && typeof data === 'object') {
    const helloData = data as Record<string, unknown>;
    const heartbeat = typeof helloData.heartbeat_interval === 'number' ? helloData.heartbeat_interval : null;
    return {
      op,
      eventType: 'HELLO',
      seq,
      selfUserId: null,
      messages: [],
      guilds,
      channels,
      dmCandidateChannelIds,
      summaryNote: heartbeat ? `Gateway HELLO 受信 (heartbeat=${heartbeat}ms)` : 'Gateway HELLO 受信',
    };
  }

  return {
    op,
    eventType,
    seq,
    selfUserId: null,
    messages: [],
    guilds,
    channels,
    dmCandidateChannelIds,
    summaryNote: null,
  };
}

export function extractMessagesFromRestBody(
  bodyText: string,
  meta: {
    channelIdFromUrl?: string | null;
    guildIdFromUrl?: string | null;
    fallbackScope?: 'guild' | 'dm' | 'unknown' | null;
    isDm?: boolean;
    guildName?: string | null;
    channelName?: string | null;
    parentChannelId?: string | null;
    selfUserId?: string | null;
    capturedAt?: string;
  } = {},
): DiscordCapturedMessage[] {
  if (typeof bodyText !== 'string' || bodyText.trim().length === 0) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return [];
  }

  const capturedAt = meta.capturedAt ?? new Date().toISOString();
  const baseMeta: NormalizeMessageMeta = {
    source: 'REST',
    eventType: 'REST_MESSAGES',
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
  for (const item of candidates) {
    const normalized = normalizeDiscordMessage(item, baseMeta);
    if (normalized) messages.push(normalized);
  }
  return messages;
}

export function extractChannelMetadataFromRestBody(
  bodyText: string,
  meta: {
    kind?: string | null;
    guildIdFromUrl?: string | null;
    channelIdFromUrl?: string | null;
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

  const pushChannel = (raw: unknown, extraGuildId = fallbackGuildId): void => {
    const info = extractSafeChannelInfo(raw, {
      fallbackGuildId: extraGuildId,
      forcedScope,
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
