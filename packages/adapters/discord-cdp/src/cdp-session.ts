// CDP (Chrome DevTools Protocol) の Network イベントを受動的に処理し、
// 統計情報・WebSocket 状態・ディレクトリ・selfUserId・抽出メッセージ・削除・カバレッジ観測・
// オンラインセッションを管理するセッションコントローラ。
// chrome.* API に直接依存しない純粋設計とし、単体テスト可能にしている。

import {
  buildDiscordJumpUrl,
  isSnowflakeId,
  safeTruncate,
  sanitizeSafeRoleIds,
  sanitizeSafeRoleName,
  sanitizeUrl,
  SCHEMA_VERSION,
  snowflakeToSortKey,
  stripTransientAttachmentUrl,
  type CoverageObservation,
  type CoverageQueryKind,
  type DirectoryUpdatePayload,
  type IngestBatchPayload,
  type MemberRoleUpdateEvent,
  type NormalizedActivityEvent,
  type NormalizedMessageEvent,
  type OnlineSessionEvent,
  type SafeRoleDirectoryItem,
  type SelfRoleUpdateEvent,
} from '@orca-social-bridge/core';
import { WsConnectionDecoder, base64ToBytes } from './decoder.js';
import {
  computeSelfFlags,
  createPermissionEvaluationMemory,
  extractChannelMetadataFromRestBody,
  extractFromGatewayPayload,
  extractMessagesFromRestBodyDetailed,
  matchDiscordMessageRestUrl,
  matchDiscordMetaRestUrl,
  parseDiscordChannelRouteUrl,
  recomputePendingGuildChannelsReadability,
  type DiscordCapturedActivity,
  type DiscordCapturedMessage,
  type DiscordMessagesQueryParams,
  type ParsedDiscordRoute,
  type SafeChannelInfo,
  type SafeGuildInfo,
} from './extractor.js';
import {
  buildDiscordConversationKey,
  DISCORD_CDP_SOURCE,
  DISCORD_PLATFORM,
  toNormalizedActivityEvent,
  toNormalizedMessageDeleteEvent,
  toNormalizedMessageEvent,
} from './normalize.js';

const MAX_MESSAGES = 200;
const MAX_DIAGNOSTICS = 60;
const MAX_SOCKETS = 30;
const MAX_GUILDS = 500;
const MAX_CHANNELS = 5000;
const MAX_PENDING_ROUTES = 300;
const SESSION_HEARTBEAT_INTERVAL_MS = 60_000;

export type SessionStatus = 'idle' | 'attaching' | 'attached' | 'detaching';

export interface CdpSessionStats {
  wsConnectionsTotal: number;
  wsActiveCount: number;
  wsFramesTotal: number;
  wsTextFrames: number;
  wsBinaryFrames: number;
  wsDecodedOk: number;
  wsDecodeErrors: number;
  wsUnsupportedCompression: number;
  wsMessagesExtracted: number;
  restResponsesMatched: number;
  restBodyFetchSuccess: number;
  restBodyFetchErrors: number;
  restMessagesExtracted: number;
}

export interface SocketMeta {
  requestId: string;
  url: string;
  isDiscordGateway: boolean;
  isLocalMock: boolean;
  encoding: string;
  compression: string;
  state: 'open' | 'closed';
  frameCount: number;
  lastEvent: string | null;
  note: string | null;
  createdAt: string;
}

export interface DiagnosticEntry {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface AttachedTabInfo {
  id: number;
  title: string;
  url: string;
}

export interface PassiveCdpSnapshot {
  status: SessionStatus;
  attachedTab: AttachedTabInfo | null;
  selfUserId: string | null;
  lastDetach: { reason: string; at: string } | null;
  lastError: string | null;
  stats: CdpSessionStats;
  sockets: SocketMeta[];
  messages: DiscordCapturedMessage[];
  diagnostics: DiagnosticEntry[];
  guilds: Record<string, SafeGuildInfo>;
  channels: Record<string, SafeChannelInfo>;
  /** サーバー別・オーナー自身の観測済みロール ID 一覧 */
  selfRolesByGuild: Record<string, string[]>;
  /** 非 PII サーバーロールカタログ（key: `${guildId}:${roleId}`） */
  roles: Record<string, SafeRoleDirectoryItem>;
  updatedAt: string;
}

interface TrackedRestRequest {
  channelIdFromUrl: string | null;
  guildIdFromUrl: string | null;
  kind: string;
  httpMethod: string;
  queryParams?: DiscordMessagesQueryParams;
  sanitizedUrl: string;
}

export function createEmptyStats(): CdpSessionStats {
  return {
    wsConnectionsTotal: 0,
    wsActiveCount: 0,
    wsFramesTotal: 0,
    wsTextFrames: 0,
    wsBinaryFrames: 0,
    wsDecodedOk: 0,
    wsDecodeErrors: 0,
    wsUnsupportedCompression: 0,
    wsMessagesExtracted: 0,
    restResponsesMatched: 0,
    restBodyFetchSuccess: 0,
    restBodyFetchErrors: 0,
    restMessagesExtracted: 0,
  };
}

export function createInitialSnapshot(): PassiveCdpSnapshot {
  return {
    status: 'idle',
    attachedTab: null,
    selfUserId: null,
    lastDetach: null,
    lastError: null,
    stats: createEmptyStats(),
    sockets: [],
    messages: [],
    diagnostics: [],
    guilds: {},
    channels: {},
    selfRolesByGuild: {},
    roles: {},
    updatedAt: new Date().toISOString(),
  };
}

function pickRefererHeader(headers: unknown): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const obj = headers as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() === 'referer') {
      return typeof obj[key] === 'string' ? obj[key] : null;
    }
  }
  return null;
}

function generateLocalSessionId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `sess-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export interface PassiveCdpSessionDeps {
  getResponseBody: (tabId: number, requestId: string) => Promise<{ body?: string; base64Encoded?: boolean }>;
  onStateChange?: (snapshot: PassiveCdpSnapshot) => void;
  /** レガシー互換: 単一メッセージ単位コールバック */
  onNormalizedMessage?: (event: NormalizedMessageEvent) => void;
  /** Phase 2: メッセージ群・削除・カバレッジ観測・セッション・ディレクトリを原子バッチ通知 */
  onIngestBatch?: (batch: IngestBatchPayload) => void;
  now?: () => string;
  generateSessionId?: () => string;
}

export class PassiveCdpSession {
  private readonly getResponseBody: PassiveCdpSessionDeps['getResponseBody'];
  private readonly onStateChange: (snapshot: PassiveCdpSnapshot) => void;
  private readonly onNormalizedMessage?: (event: NormalizedMessageEvent) => void;
  private readonly onIngestBatch?: (batch: IngestBatchPayload) => void;
  private readonly now: () => string;
  private readonly generateSessionId: () => string;

  state: PassiveCdpSnapshot;
  readonly wsDecoders = new Map<string, { decoder: WsConnectionDecoder; meta: SocketMeta }>();
  private readonly pendingRestRequests = new Map<string, TrackedRestRequest>();
  private readonly pendingMetaRestRequests = new Map<string, TrackedRestRequest>();
  private readonly pendingRequestRoutes = new Map<string, ParsedDiscordRoute>();
  private readonly pendingRequestMethods = new Map<string, string>();

  /** ローカル生成 UUID によるオンラインセッション追跡（Discord d.session_id は絶対不使用） */
  private activeOnlineSession: {
    sessionId: string;
    socketRequestId: string | null;
    lastHeartbeatMs: number;
    hadDecodeGap: boolean;
  } | null = null;
  /** selfUserId 未確定時の反応イベント送信レート制限（1秒あたり最大20件） */
  private unverifiedActivityWindow = { windowStartMs: 0, count: 0 };
  /** 非自己 THREAD_CREATE 通知のレート制限（1秒あたり最大20件） */
  private peerThreadActivityWindow = { windowStartMs: 0, count: 0 };
  /** 直近 READY.d.guilds の順序配列（READY_SUPPLEMENTAL.merged_members 解決用） */
  private readyGuildOrder: string[] = [];
  /** メモリ限定（非永続・非スナップショット）権限推定キャッシュ */
  private readonly permMemory = createPermissionEvaluationMemory();

  constructor(deps: PassiveCdpSessionDeps) {
    this.getResponseBody = deps.getResponseBody;
    this.onStateChange = deps.onStateChange ?? (() => {});
    this.onNormalizedMessage = deps.onNormalizedMessage;
    this.onIngestBatch = deps.onIngestBatch;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.generateSessionId = deps.generateSessionId ?? generateLocalSessionId;
    this.state = createInitialSnapshot();
  }

  hydrate(saved: Partial<PassiveCdpSnapshot> | null | undefined): void {
    if (!saved || typeof saved !== 'object') return;

    const guilds: Record<string, SafeGuildInfo> = {};
    if (saved.guilds && typeof saved.guilds === 'object') {
      for (const [gid, entry] of Object.entries(saved.guilds)) {
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : gid;
        if (!id) continue;
        guilds[id] = {
          id,
          name: typeof entry.name === 'string' && entry.name.length > 0 ? safeTruncate(entry.name, 80) : null,
        };
        if (Object.keys(guilds).length >= MAX_GUILDS) break;
      }
    }

    const channels: Record<string, SafeChannelInfo> = {};
    if (saved.channels && typeof saved.channels === 'object') {
      for (const [cid, entry] of Object.entries(saved.channels)) {
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : cid;
        const guildId = typeof entry.guildId === 'string' && entry.guildId.length > 0 ? entry.guildId : null;
        const scope = guildId
          ? 'guild'
          : entry.scope === 'group'
            ? 'group'
            : entry.scope === 'dm'
              ? 'dm'
              : null;
        if (!id || !scope) continue;
        const sanitizedChannel: SafeChannelInfo = {
          id,
          guildId,
          scope,
          name: typeof entry.name === 'string' && entry.name.length > 0 ? safeTruncate(entry.name, 80) : null,
          parentId: typeof entry.parentId === 'string' && entry.parentId.length > 0 ? entry.parentId : null,
        };
        if (typeof entry.channelType === 'number' && Number.isInteger(entry.channelType)) {
          sanitizedChannel.channelType = entry.channelType;
        } else if (entry.channelType === null) {
          sanitizedChannel.channelType = null;
        }
        if (typeof entry.position === 'number' && Number.isInteger(entry.position)) {
          sanitizedChannel.position = entry.position;
        } else if (entry.position === null) {
          sanitizedChannel.position = null;
        }
        if ('lastMessageId' in entry) {
          if (entry.lastMessageId === null) {
            sanitizedChannel.lastMessageId = null;
          } else if (typeof entry.lastMessageId === 'string' && isSnowflakeId(entry.lastMessageId)) {
            sanitizedChannel.lastMessageId = entry.lastMessageId;
          }
        }
        if (typeof entry.isArchived === 'boolean' || entry.isArchived === null) {
          sanitizedChannel.isArchived = entry.isArchived;
        }
        if (typeof entry.inferredReadable === 'boolean' || entry.inferredReadable === null) {
          sanitizedChannel.inferredReadable = entry.inferredReadable;
        }
        channels[id] = sanitizedChannel;
        if (Object.keys(channels).length >= MAX_CHANNELS) break;
      }
    }

    const selfUserId =
      typeof saved.selfUserId === 'string' && saved.selfUserId.length > 0 ? saved.selfUserId : null;

    const selfRolesByGuild: Record<string, string[]> = {};
    if (saved.selfRolesByGuild && typeof saved.selfRolesByGuild === 'object') {
      for (const [gid, rids] of Object.entries(saved.selfRolesByGuild)) {
        if (!isSnowflakeId(gid) || !Array.isArray(rids)) continue;
        selfRolesByGuild[gid] = sanitizeSafeRoleIds(rids, gid);
        if (Object.keys(selfRolesByGuild).length >= MAX_GUILDS) break;
      }
    }

    const roles: Record<string, SafeRoleDirectoryItem> = {};
    if (saved.roles && typeof saved.roles === 'object') {
      for (const [k, entry] of Object.entries(saved.roles)) {
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const guildId = typeof entry.guildId === 'string' ? entry.guildId.trim() : '';
        const name = sanitizeSafeRoleName(entry.name, 80);
        if (!isSnowflakeId(id) || !isSnowflakeId(guildId) || id === guildId || !name || name === '@everyone') {
          continue;
        }
        roles[k || `${guildId}:${id}`] = { id, guildId, name };
        if (Object.keys(roles).length >= MAX_CHANNELS) break;
      }
    }

    const sanitizedMessages = Array.isArray(saved.messages)
      ? saved.messages.slice(0, MAX_MESSAGES).map((m) => {
          const { authorRoleIds: _dropped, ...rest } = m;
          return {
            ...rest,
            attachments: Array.isArray(m.attachments) ? m.attachments.map(stripTransientAttachmentUrl) : [],
            mentionedRoleIds: Array.isArray(m.mentionedRoleIds) ? [...m.mentionedRoleIds] : [],
            mentionsEveryone: Boolean(m.mentionsEveryone),
          };
        })
      : [];

    this.state = {
      ...createInitialSnapshot(),
      ...saved,
      selfUserId,
      stats: {
        ...createEmptyStats(),
        ...(saved.stats ?? {}),
      },
      sockets: Array.isArray(saved.sockets) ? saved.sockets.slice(0, MAX_SOCKETS) : [],
      messages: sanitizedMessages,
      diagnostics: Array.isArray(saved.diagnostics) ? saved.diagnostics.slice(0, MAX_DIAGNOSTICS) : [],
      guilds,
      channels,
      selfRolesByGuild,
      roles,
    };

    if (this.state.attachedTab?.url) {
      this.ingestRouteFromUrl(this.state.attachedTab.url);
    }
  }

  getSnapshot(): PassiveCdpSnapshot {
    const clonedSelfRoles: Record<string, string[]> = {};
    for (const [gid, rids] of Object.entries(this.state.selfRolesByGuild)) {
      clonedSelfRoles[gid] = [...rids];
    }
    const clonedRoles: Record<string, SafeRoleDirectoryItem> = {};
    for (const [k, r] of Object.entries(this.state.roles)) {
      clonedRoles[k] = { ...r };
    }

    return {
      status: this.state.status,
      attachedTab: this.state.attachedTab ? { ...this.state.attachedTab } : null,
      selfUserId: this.state.selfUserId,
      lastDetach: this.state.lastDetach ? { ...this.state.lastDetach } : null,
      lastError: this.state.lastError,
      stats: { ...this.state.stats },
      sockets: this.state.sockets.map((s) => ({ ...s })),
      messages: this.state.messages.map((m) => {
        const { authorRoleIds: _dropped, ...rest } = m;
        return {
          ...rest,
          mentionedUserIds: [...m.mentionedUserIds],
          ...(Array.isArray(m.mentionedUsers) ? { mentionedUsers: m.mentionedUsers.map((u) => ({ ...u })) } : {}),
          mentionedRoleIds: Array.isArray(m.mentionedRoleIds) ? [...m.mentionedRoleIds] : [],
          mentionsEveryone: Boolean(m.mentionsEveryone),
          forwards: m.forwards.map((f) => ({
            ...f,
            attachments: f.attachments.map((a) => ({ ...a })),
            embeds: f.embeds.map((e) => ({ ...e })),
          })),
          attachments: m.attachments.map(stripTransientAttachmentUrl),
          embeds: Array.isArray(m.embeds) ? m.embeds.map((e) => ({ ...e })) : [],
          replyTo: m.replyTo ? { ...m.replyTo } : null,
          presentFields: m.presentFields ? { ...m.presentFields } : {},
        };
      }),
      diagnostics: this.state.diagnostics.map((d) => ({ ...d })),
      guilds: { ...this.state.guilds },
      channels: Object.fromEntries(Object.entries(this.state.channels).map(([k, v]) => [k, { ...v }])),
      selfRolesByGuild: clonedSelfRoles,
      roles: clonedRoles,
      updatedAt: this.state.updatedAt,
    };
  }

  setStatus(
    status: SessionStatus,
    extra: { tab?: { id: number; title?: string; url?: string } | null; error?: string | null } = {},
  ): void {
    this.state.status = status;
    if (extra.tab !== undefined) {
      this.state.attachedTab = extra.tab
        ? {
            id: extra.tab.id,
            title: extra.tab.title ?? '',
            url: sanitizeUrl(extra.tab.url ?? ''),
          }
        : null;
      if (extra.tab?.url) {
        this.ingestRouteFromUrl(extra.tab.url);
      }
    }
    if (extra.error !== undefined) {
      this.state.lastError = extra.error;
    }
    this.touch();
  }

  updateAttachedTabInfo(info: { url?: string; title?: string }): void {
    if (!this.state.attachedTab) return;
    let changed = false;
    if (typeof info.url === 'string' && info.url.length > 0) {
      const nextSanitizedUrl = sanitizeUrl(info.url);
      if (this.state.attachedTab.url !== nextSanitizedUrl) {
        this.state.attachedTab.url = nextSanitizedUrl;
        changed = true;
      }
      if (this.ingestRouteFromUrl(info.url)) {
        changed = true;
      }
    }
    if (typeof info.title === 'string' && this.state.attachedTab.title !== info.title) {
      this.state.attachedTab.title = info.title;
      changed = true;
    }
    if (changed) this.touch();
  }

  async handleDetached(reason: string): Promise<void> {
    this.endActiveOnlineSession(reason === 'sw_resync_not_attached' ? 'sw_restarted' : 'cdp_detached');
    await this.closeAllDecoders();
    this.pendingRestRequests.clear();
    this.pendingMetaRestRequests.clear();
    this.pendingRequestRoutes.clear();
    this.pendingRequestMethods.clear();
    this.permMemory.guilds.clear();
    this.permMemory.pendingChannelsByGuild.clear();
    for (const sock of this.state.sockets) {
      if (sock.state === 'open') sock.state = 'closed';
    }
    this.state.stats.wsActiveCount = 0;
    this.state.status = 'idle';
    this.state.attachedTab = null;
    this.state.lastDetach = {
      reason: reason || 'unknown',
      at: this.now(),
    };
    this.addDiagnostic('info', `デバッガがデタッチされました (reason=${reason || 'unknown'})`);
    this.touch();
  }

  clearCapturedData(): void {
    const activeCount = this.wsDecoders.size;
    this.state.stats = createEmptyStats();
    this.state.stats.wsActiveCount = activeCount;
    this.state.messages = [];
    this.state.diagnostics = [];
    this.state.lastError = null;
    this.state.sockets = this.state.sockets.filter((s) => s.state === 'open');
    this.touch();
  }

  addDiagnostic(level: 'info' | 'warn' | 'error', message: string): void {
    this.state.diagnostics.unshift({
      at: this.now(),
      level,
      message,
    });
    if (this.state.diagnostics.length > MAX_DIAGNOSTICS) {
      this.state.diagnostics.length = MAX_DIAGNOSTICS;
    }
  }

  async handleCdpEvent(tabId: number, method: string, params: Record<string, unknown> = {}): Promise<void> {
    if (!this.state.attachedTab || this.state.attachedTab.id !== tabId) {
      return;
    }

    switch (method) {
      case 'Network.webSocketCreated':
        this.onWebSocketCreated(params);
        break;
      case 'Network.webSocketClosed':
        await this.onWebSocketClosed(params);
        break;
      case 'Network.webSocketFrameReceived':
        await this.onWebSocketFrameReceived(params);
        break;
      case 'Network.requestWillBeSent':
        this.onRequestWillBeSent(params);
        break;
      case 'Network.responseReceived':
        this.onResponseReceived(params);
        break;
      case 'Network.loadingFinished':
        await this.onLoadingFinished(tabId, params);
        break;
      case 'Network.loadingFailed':
        this.onLoadingFailed(params);
        break;
      default:
        break;
    }
  }

  private endActiveOnlineSession(reason: string): void {
    if (!this.activeOnlineSession) return;
    const ended = this.activeOnlineSession;
    this.activeOnlineSession = null;
    const sessEvent: OnlineSessionEvent = {
      schemaVersion: SCHEMA_VERSION,
      platform: DISCORD_PLATFORM,
      sessionId: ended.sessionId,
      action: 'end',
      reason,
      at: this.now(),
      hadDecodeGap: ended.hadDecodeGap,
    };
    this.emitIngestBatch({ sessionEvents: [sessEvent] });
  }

  private startOnlineSession(socketRequestId: string | null, reason: 'ready' | 'resumed' | 'attached_midstream', at: string): OnlineSessionEvent {
    const prev = this.activeOnlineSession;
    if (prev && prev.socketRequestId && prev.socketRequestId !== socketRequestId) {
      this.endActiveOnlineSession('ws_replaced');
    }
    const sessionId = this.generateSessionId();
    const nowMs = Date.parse(at);
    this.activeOnlineSession = {
      sessionId,
      socketRequestId,
      lastHeartbeatMs: Number.isNaN(nowMs) ? Date.now() : nowMs,
      hadDecodeGap: false,
    };
    return {
      schemaVersion: SCHEMA_VERSION,
      platform: DISCORD_PLATFORM,
      sessionId,
      action: 'start',
      reason,
      at,
      hadDecodeGap: false,
    };
  }

  private maybeBuildSessionHeartbeat(at: string, force = false): OnlineSessionEvent | null {
    if (!this.activeOnlineSession) return null;
    const nowMs = Date.parse(at);
    const effectiveMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    if (!force && effectiveMs - this.activeOnlineSession.lastHeartbeatMs < SESSION_HEARTBEAT_INTERVAL_MS) {
      return null;
    }
    this.activeOnlineSession.lastHeartbeatMs = effectiveMs;
    return {
      schemaVersion: SCHEMA_VERSION,
      platform: DISCORD_PLATFORM,
      sessionId: this.activeOnlineSession.sessionId,
      action: 'heartbeat',
      at,
      hadDecodeGap: this.activeOnlineSession.hadDecodeGap,
    };
  }

  private onWebSocketCreated(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    const rawUrl = typeof params.url === 'string' ? params.url : '';
    if (!requestId) return;

    const decoder = new WsConnectionDecoder(rawUrl);
    const meta: SocketMeta = {
      requestId,
      url: decoder.urlInfo.sanitizedUrl,
      isDiscordGateway: decoder.urlInfo.isDiscordGateway,
      isLocalMock: decoder.urlInfo.isLocalMock,
      encoding: decoder.detectedEncoding,
      compression: decoder.detectedCompression,
      state: 'open',
      frameCount: 0,
      lastEvent: null,
      note: null,
      createdAt: this.now(),
    };

    this.wsDecoders.set(requestId, { decoder, meta });
    this.state.sockets.unshift(meta);
    if (this.state.sockets.length > MAX_SOCKETS) {
      this.state.sockets.length = MAX_SOCKETS;
    }

    this.state.stats.wsConnectionsTotal += 1;
    this.state.stats.wsActiveCount = this.wsDecoders.size;
    this.addDiagnostic(
      'info',
      `WS 接続検出: ${meta.url} (encoding=${meta.encoding}, compress=${meta.compression})`,
    );
    this.touch();
  }

  private async onWebSocketClosed(params: Record<string, unknown>): Promise<void> {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    if (!requestId) return;
    const entry = this.wsDecoders.get(requestId);
    if (entry) {
      entry.meta.state = 'closed';
      await entry.decoder.close();
      this.wsDecoders.delete(requestId);
    }
    if (this.activeOnlineSession && this.activeOnlineSession.socketRequestId === requestId) {
      this.endActiveOnlineSession('ws_closed');
    }
    this.state.stats.wsActiveCount = this.wsDecoders.size;
    this.touch();
  }

  private async onWebSocketFrameReceived(params: Record<string, unknown>): Promise<void> {
    const requestId = typeof params.requestId === 'string' ? params.requestId : 'unknown';
    const response =
      params.response && typeof params.response === 'object'
        ? (params.response as { opcode?: number; payloadData?: string })
        : null;
    if (!response) return;

    let entry = this.wsDecoders.get(requestId);
    if (!entry) {
      const existingSocket = this.state.sockets.find((s) => s.requestId === requestId);
      const fallbackUrl = typeof existingSocket?.url === 'string' ? existingSocket.url : '';
      const decoder = new WsConnectionDecoder(fallbackUrl);
      const meta: SocketMeta = existingSocket ?? {
        requestId,
        url: fallbackUrl || '(アタッチ前から接続中の WebSocket)',
        isDiscordGateway: true,
        isLocalMock: false,
        encoding: decoder.detectedEncoding,
        compression: decoder.detectedCompression,
        state: 'open',
        frameCount: 0,
        lastEvent: null,
        note: 'アタッチ前から開いていた接続のため途中フレームを受信中',
        createdAt: this.now(),
      };
      if (!existingSocket) {
        this.state.sockets.unshift(meta);
        if (this.state.sockets.length > MAX_SOCKETS) {
          this.state.sockets.length = MAX_SOCKETS;
        }
        this.state.stats.wsConnectionsTotal += 1;
      }
      entry = { decoder, meta };
      this.wsDecoders.set(requestId, entry);
      this.state.stats.wsActiveCount = this.wsDecoders.size;
    }

    this.state.stats.wsFramesTotal += 1;
    entry.meta.frameCount += 1;

    if (response.opcode === 1) {
      this.state.stats.wsTextFrames += 1;
    } else if (response.opcode === 2) {
      this.state.stats.wsBinaryFrames += 1;
    }

    const decoded = await entry.decoder.decodeFrame(response);
    entry.meta.compression = decoded.compression;
    entry.meta.encoding = decoded.encoding;

    if (decoded.status === 'buffered' || decoded.status === 'ignored') {
      this.touch();
      return;
    }

    if (decoded.status === 'unsupported') {
      this.state.stats.wsUnsupportedCompression += 1;
      if (entry.meta.note !== decoded.reason) {
        entry.meta.note = decoded.reason ?? '未対応形式';
        this.addDiagnostic('warn', `${entry.meta.url}: ${decoded.reason}`);
      }
      this.touch();
      return;
    }

    if (decoded.status === 'error') {
      this.state.stats.wsDecodeErrors += 1;
      if (entry.meta.note !== decoded.reason) {
        entry.meta.note = decoded.reason ?? 'デコードエラー';
        this.addDiagnostic('error', `${entry.meta.url}: ${decoded.reason}`);
      }
      if (this.activeOnlineSession && !this.activeOnlineSession.hadDecodeGap) {
        this.activeOnlineSession.hadDecodeGap = true;
        const gapHb = this.maybeBuildSessionHeartbeat(this.now(), true);
        if (gapHb) this.emitIngestBatch({ sessionEvents: [gapHb] });
      }
      this.touch();
      return;
    }

    this.state.stats.wsDecodedOk += 1;
    const capturedAt = this.now();
    const extracted = extractFromGatewayPayload(decoded.payload, {
      capturedAt,
      selfUserId: this.state.selfUserId,
      selfRolesByGuild: this.state.selfRolesByGuild,
      permMemory: this.permMemory,
      existingChannelReadability: this.getExistingChannelReadability(),
    });
    if (extracted.eventType) {
      entry.meta.lastEvent = extracted.eventType;
    }

    let selfChanged = false;
    if (extracted.selfUserId && extracted.selfUserId !== this.state.selfUserId) {
      this.state.selfUserId = extracted.selfUserId;
      selfChanged = true;
    }

    if (Array.isArray(extracted.readyGuildOrder)) {
      this.readyGuildOrder = [...extracted.readyGuildOrder];
    }

    const dirChanged = this.applyExtractedDirectory(
      extracted.guilds,
      extracted.channels,
      extracted.dmCandidateChannelIds,
    );

    if (selfChanged && !dirChanged) {
      this.backfillMessages();
    }

    // 自己ロール・第三者ロール・ロールカタログの解決
    const resolvedSelfRoleUpdates = [...extracted.selfRoleUpdates];
    for (const sup of extracted.supplementalSelfRoleUpdates) {
      const guildId = this.readyGuildOrder[sup.guildIndex];
      if (guildId && isSnowflakeId(guildId)) {
        resolvedSelfRoleUpdates.push({
          guildId,
          roleIds: sanitizeSafeRoleIds(sup.roleIds, guildId),
          updatedAt: sup.updatedAt,
        });
      }
    }

    const batchMemberRoles: MemberRoleUpdateEvent[] = [];
    for (const mr of extracted.memberRoleUpdates) {
      if (this.state.selfUserId && mr.userId === this.state.selfUserId) {
        resolvedSelfRoleUpdates.push({
          guildId: mr.guildId,
          roleIds: mr.roleIds,
          updatedAt: mr.updatedAt,
        });
      } else {
        batchMemberRoles.push({
          platform: DISCORD_PLATFORM,
          guildId: mr.guildId,
          userId: mr.userId,
          isBot: mr.isBot,
          roleIds: [...mr.roleIds],
          updatedAt: mr.updatedAt,
        });
      }
    }

    const batchSelfRoles: SelfRoleUpdateEvent[] = [];
    const recomputedChannels: SafeChannelInfo[] = [];
    let selfRolesChanged = false;
    for (const sr of resolvedSelfRoleUpdates) {
      if (!isSnowflakeId(sr.guildId)) continue;
      const cleanRoles = sanitizeSafeRoleIds(sr.roleIds, sr.guildId);
      const prev = this.state.selfRolesByGuild[sr.guildId];
      if (!prev || prev.length !== cleanRoles.length || prev.some((id, idx) => id !== cleanRoles[idx])) {
        selfRolesChanged = true;
      }
      this.state.selfRolesByGuild[sr.guildId] = cleanRoles;
      batchSelfRoles.push({
        platform: DISCORD_PLATFORM,
        guildId: sr.guildId,
        roleIds: [...cleanRoles],
        source: DISCORD_CDP_SOURCE,
        updatedAt: sr.updatedAt,
      });

      const updates = recomputePendingGuildChannelsReadability({
        guildId: sr.guildId,
        selfUserId: this.state.selfUserId,
        selfRoles: cleanRoles,
        permMemory: this.permMemory,
        existingChannels: this.state.channels,
      });
      if (updates.length > 0) {
        recomputedChannels.push(...updates);
      }
    }
    const recomputedDirChanged =
      recomputedChannels.length > 0 ? this.applyExtractedDirectory([], recomputedChannels, []) : false;
    const selfRoleGuildKeys = Object.keys(this.state.selfRolesByGuild);
    if (selfRoleGuildKeys.length > MAX_GUILDS) {
      const overflow = selfRoleGuildKeys.length - MAX_GUILDS;
      for (let i = 0; i < overflow; i += 1) {
        const key = selfRoleGuildKeys[i];
        if (key) delete this.state.selfRolesByGuild[key];
      }
    }

    let rolesChanged = false;
    for (const r of extracted.roles) {
      const key = `${r.guildId}:${r.id}`;
      const prev = this.state.roles[key];
      if (!prev || prev.name !== r.name) {
        this.state.roles[key] = { ...r };
        rolesChanged = true;
      }
    }
    for (const delRole of extracted.deletedRoles) {
      const key = `${delRole.guildId}:${delRole.roleId}`;
      if (this.state.roles[key]) {
        delete this.state.roles[key];
        rolesChanged = true;
      }
    }
    const roleKeys = Object.keys(this.state.roles);
    if (roleKeys.length > MAX_CHANNELS) {
      const overflow = roleKeys.length - MAX_CHANNELS;
      for (let i = 0; i < overflow; i += 1) {
        const key = roleKeys[i];
        if (key) delete this.state.roles[key];
      }
    }

    if (extracted.summaryNote && extracted.messages.length === 0) {
      this.addDiagnostic('info', extracted.summaryNote);
    }

    const batchEvents: NormalizedMessageEvent[] = [];
    const batchSessionEvents: OnlineSessionEvent[] = [];

    // オンラインセッション制御
    if (extracted.sessionSignal?.kind === 'ready') {
      batchSessionEvents.push(this.startOnlineSession(requestId, 'ready', extracted.sessionSignal.at));
    } else if (extracted.sessionSignal?.kind === 'resumed') {
      if (this.activeOnlineSession && this.activeOnlineSession.socketRequestId === requestId) {
        const hb = this.maybeBuildSessionHeartbeat(extracted.sessionSignal.at, true);
        if (hb) batchSessionEvents.push(hb);
      } else {
        batchSessionEvents.push(this.startOnlineSession(requestId, 'resumed', extracted.sessionSignal.at));
      }
    } else if (extracted.sessionSignal?.kind === 'heartbeat_ack' || extracted.messages.length > 0) {
      const hb = this.maybeBuildSessionHeartbeat(capturedAt, false);
      if (hb) batchSessionEvents.push(hb);
    }

    // リプライ内 referenced_message スタブを先に格納（Webhook 対象外）
    for (const refMsg of extracted.referencedMessages) {
      const resolvedRef = this.resolveMessageWithDirectory(refMsg);
      const normRef = toNormalizedMessageEvent(resolvedRef);
      batchEvents.push(normRef);
    }

    // 本メッセージ群
    for (const msg of extracted.messages) {
      const resolved = this.resolveMessageWithDirectory(msg);
      this.recordMessage(resolved);
      this.state.stats.wsMessagesExtracted += 1;
      const norm = toNormalizedMessageEvent(resolved);
      batchEvents.push(norm);
      this.emitLegacySingleMessage(norm);
    }

    // 削除イベント
    const batchDeletions = extracted.deletions.map((del) => {
      this.markDeletedInSnapshot(del.channelId, del.messageIds);
      return toNormalizedMessageDeleteEvent(del);
    });

    // 反応イベント（selfUserId 確定時は本人のみ通過させ、未確定時はレート制限付きで daemon 照合へ送出）
    const batchActivities = this.filterAndNormalizeActivities(extracted.activities, capturedAt);

    // ディレクトリ更新（Guild/Channel/Role 名・メタ・自己 ID の同期）
    const directoryChannels =
      recomputedChannels.length > 0 ? [...extracted.channels, ...recomputedChannels] : extracted.channels;
    const directoryPayload = this.buildDirectoryUpdatePayload(
      extracted.guilds,
      directoryChannels,
      extracted.roles,
      selfChanged ? this.state.selfUserId : undefined,
    );

    if (
      batchEvents.length > 0 ||
      batchDeletions.length > 0 ||
      batchActivities.length > 0 ||
      batchSessionEvents.length > 0 ||
      batchSelfRoles.length > 0 ||
      batchMemberRoles.length > 0 ||
      directoryPayload !== undefined
    ) {
      this.emitIngestBatch({
        ...(batchEvents.length > 0 ? { events: batchEvents } : {}),
        ...(batchDeletions.length > 0 ? { deletions: batchDeletions } : {}),
        ...(batchActivities.length > 0 ? { activities: batchActivities } : {}),
        ...(batchSessionEvents.length > 0 ? { sessionEvents: batchSessionEvents } : {}),
        ...(batchSelfRoles.length > 0 ? { selfRoles: batchSelfRoles } : {}),
        ...(batchMemberRoles.length > 0 ? { memberRoles: batchMemberRoles } : {}),
        ...(directoryPayload ? { directory: directoryPayload } : {}),
      });
    }

    if (
      dirChanged ||
      recomputedDirChanged ||
      selfChanged ||
      selfRolesChanged ||
      rolesChanged ||
      extracted.messages.length > 0 ||
      extracted.deletions.length > 0 ||
      batchActivities.length > 0 ||
      extracted.summaryNote ||
      extracted.eventType
    ) {
      this.touch();
    }
  }

  private onRequestWillBeSent(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    const req =
      params.request && typeof params.request === 'object'
        ? (params.request as Record<string, unknown>)
        : null;
    const rawUrl = typeof req?.url === 'string' ? req.url : '';
    if (!requestId || !rawUrl) return;

    const msgMatch = matchDiscordMessageRestUrl(rawUrl);
    const metaMatch = msgMatch.matched ? null : matchDiscordMetaRestUrl(rawUrl);
    if (!msgMatch.matched && !metaMatch?.matched) return;

    const httpMethod = typeof req?.method === 'string' ? req.method.toUpperCase() : 'GET';
    if (this.pendingRequestMethods.size >= MAX_PENDING_ROUTES) {
      const oldestKey = this.pendingRequestMethods.keys().next().value;
      if (oldestKey !== undefined) this.pendingRequestMethods.delete(oldestKey);
    }
    this.pendingRequestMethods.set(requestId, httpMethod);

    const referer = pickRefererHeader(req?.headers);
    const documentUrl = typeof params.documentURL === 'string' ? params.documentURL : null;
    const route = parseDiscordChannelRouteUrl(referer ?? '') ?? parseDiscordChannelRouteUrl(documentUrl ?? '');
    if (!route) return;

    if (this.pendingRequestRoutes.size >= MAX_PENDING_ROUTES) {
      const oldestKey = this.pendingRequestRoutes.keys().next().value;
      if (oldestKey !== undefined) this.pendingRequestRoutes.delete(oldestKey);
    }
    this.pendingRequestRoutes.set(requestId, route);

    if (this.ingestParsedRoute(route)) {
      this.touch();
    }
  }

  private onResponseReceived(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    const response =
      params.response && typeof params.response === 'object'
        ? (params.response as Record<string, unknown>)
        : null;
    if (!requestId || !response) return;

    const rawUrl = typeof response.url === 'string' ? response.url : '';
    const status = typeof response.status === 'number' ? response.status : 0;
    const savedMethod = this.pendingRequestMethods.get(requestId) ?? 'GET';
    this.pendingRequestMethods.delete(requestId);

    if (status < 200 || status >= 300) {
      const savedRouteFor403 = this.pendingRequestRoutes.get(requestId) ?? null;
      this.pendingRequestRoutes.delete(requestId);
      if (status === 403 && savedMethod === 'GET') {
        const forbiddenMatch = matchDiscordMessageRestUrl(rawUrl);
        if (forbiddenMatch.matched && forbiddenMatch.kind === 'channel_messages' && forbiddenMatch.channelIdFromUrl) {
          const chId = forbiddenMatch.channelIdFromUrl;
          const existingCh = this.state.channels[chId];
          const refererFor403 = pickRefererHeader(response.requestHeaders);
          const routeFor403 = (refererFor403 ? parseDiscordChannelRouteUrl(refererFor403) : null) ?? savedRouteFor403;
          const guildId =
            existingCh?.guildId ??
            (routeFor403?.scope === 'guild' &&
            (routeFor403.channelId === chId || routeFor403.threadId === chId)
              ? routeFor403.guildId
              : null);
          const scope = existingCh?.scope ?? (guildId ? 'guild' : routeFor403?.scope === 'dm' ? 'dm' : null);
          if (scope) {
            const forbiddenCh: SafeChannelInfo = {
              id: chId,
              guildId,
              scope,
              name: existingCh?.name ?? null,
              parentId: existingCh?.parentId ?? null,
              inferredReadable: false,
            };
            const changed = this.applyExtractedDirectory([], [forbiddenCh], []);
            const directory = this.buildDirectoryUpdatePayload([], [forbiddenCh]);
            if (directory) {
              this.emitIngestBatch({ directory });
            }
            if (changed) {
              this.touch();
            }
          }
        }
      }
      return;
    }

    const match = matchDiscordMessageRestUrl(rawUrl);
    const metaMatch = match.matched ? null : matchDiscordMetaRestUrl(rawUrl);
    if (!match.matched && !metaMatch?.matched) {
      this.pendingRequestRoutes.delete(requestId);
      return;
    }

    const referer = pickRefererHeader(response.requestHeaders);
    const refererRoute = referer ? parseDiscordChannelRouteUrl(referer) : null;
    const savedRoute = this.pendingRequestRoutes.get(requestId) ?? null;
    this.pendingRequestRoutes.delete(requestId);

    if (refererRoute) {
      this.ingestParsedRoute(refererRoute);
    }

    const effectiveRoute = refererRoute ?? savedRoute;
    const targetInfo = match.matched ? match : metaMatch;
    if (!targetInfo || !targetInfo.kind) return;

    let resolvedGuildFromRoute = targetInfo.guildIdFromUrl;
    if (
      !resolvedGuildFromRoute &&
      effectiveRoute?.scope === 'guild' &&
      effectiveRoute.guildId &&
      targetInfo.channelIdFromUrl &&
      (effectiveRoute.channelId === targetInfo.channelIdFromUrl ||
        effectiveRoute.threadId === targetInfo.channelIdFromUrl)
    ) {
      resolvedGuildFromRoute = effectiveRoute.guildId;
    }

    if (match.matched) {
      this.state.stats.restResponsesMatched += 1;
      this.pendingRestRequests.set(requestId, {
        channelIdFromUrl: match.channelIdFromUrl,
        guildIdFromUrl: resolvedGuildFromRoute,
        kind: match.kind!,
        httpMethod: savedMethod,
        queryParams: match.queryParams,
        sanitizedUrl: sanitizeUrl(rawUrl),
      });
      this.touch();
    } else if (metaMatch?.matched && metaMatch.kind) {
      this.pendingMetaRestRequests.set(requestId, {
        channelIdFromUrl: metaMatch.channelIdFromUrl,
        guildIdFromUrl: resolvedGuildFromRoute,
        kind: metaMatch.kind,
        httpMethod: savedMethod,
        sanitizedUrl: sanitizeUrl(rawUrl),
      });
    }
  }

  private async onLoadingFinished(tabId: number, params: Record<string, unknown>): Promise<void> {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    if (!requestId) return;

    const trackedMeta = this.pendingMetaRestRequests.get(requestId);
    if (trackedMeta) {
      this.pendingMetaRestRequests.delete(requestId);
      await this.handleMetaRestLoadingFinished(tabId, requestId, trackedMeta);
      return;
    }

    const tracked = this.pendingRestRequests.get(requestId);
    if (!tracked) return;
    this.pendingRestRequests.delete(requestId);

    try {
      const res = await this.getResponseBody(tabId, requestId);
      const bodyText = res?.base64Encoded
        ? new TextDecoder('utf-8').decode(base64ToBytes(res.body ?? ''))
        : typeof res?.body === 'string'
          ? res.body
          : '';

      this.state.stats.restBodyFetchSuccess += 1;

      const embeddedMeta = extractChannelMetadataFromRestBody(bodyText, {
        kind: tracked.kind,
        guildIdFromUrl: tracked.guildIdFromUrl,
        channelIdFromUrl: tracked.channelIdFromUrl,
        selfUserId: this.state.selfUserId,
        selfRolesByGuild: this.state.selfRolesByGuild,
        permMemory: this.permMemory,
        existingChannelReadability: this.getExistingChannelReadability(),
      });
      if (embeddedMeta.channels.length > 0) {
        this.applyExtractedDirectory([], embeddedMeta.channels, []);
      }

      const channelEntry = tracked.channelIdFromUrl
        ? this.state.channels[tracked.channelIdFromUrl] ?? null
        : null;
      const resolvedGuildId = tracked.guildIdFromUrl ?? channelEntry?.guildId ?? null;
      const guildEntry = resolvedGuildId ? this.state.guilds[resolvedGuildId] ?? null : null;
      const resolvedScope = resolvedGuildId
        ? 'guild'
        : channelEntry?.scope === 'group'
          ? 'group'
          : channelEntry?.scope === 'dm'
            ? 'dm'
            : null;
      const isSearchResult = tracked.kind === 'guild_search' || tracked.kind === 'channel_search';
      const observedAt = this.now();

      const extracted = extractMessagesFromRestBodyDetailed(bodyText, {
        channelIdFromUrl: tracked.channelIdFromUrl,
        guildIdFromUrl: resolvedGuildId,
        fallbackScope: resolvedScope,
        isSearchResult,
        guildName: guildEntry?.name ?? null,
        channelName: channelEntry?.name ?? null,
        parentChannelId: channelEntry?.parentId ?? null,
        selfUserId: this.state.selfUserId,
        capturedAt: observedAt,
      });

      const batchEvents: NormalizedMessageEvent[] = [];

      for (const refStub of extracted.referencedMessages) {
        const resolvedRef = this.resolveMessageWithDirectory(refStub);
        batchEvents.push(toNormalizedMessageEvent(resolvedRef));
      }

      if (extracted.messages.length > 0) {
        for (const msg of [...extracted.messages].reverse()) {
          const resolved = this.resolveMessageWithDirectory(msg);
          this.recordMessage(resolved);
          this.state.stats.restMessagesExtracted += 1;
          const norm = toNormalizedMessageEvent(resolved);
          batchEvents.push(norm);
          this.emitLegacySingleMessage(norm);
        }
        this.addDiagnostic(
          'info',
          `REST ${isSearchResult ? '検索結果' : 'メッセージ'}取得: ${extracted.messages.length} 件 (${tracked.sanitizedUrl})`,
        );
      }

      // カバレッジ観測は GET /channels/{id}/messages の配列レスポンスのみ生成（検索・POST・単一メッセージは絶対除外）
      const coverageObservations: CoverageObservation[] = [];
      if (
        tracked.kind === 'channel_messages' &&
        tracked.httpMethod === 'GET' &&
        tracked.channelIdFromUrl &&
        extracted.isArrayResponse
      ) {
        const qp = tracked.queryParams ?? { before: null, after: null, around: null, limit: 50 };
        let queryKind: CoverageQueryKind = 'latest';
        let anchorMessageId: string | null = null;
        if (qp.before) {
          queryKind = 'before';
          anchorMessageId = qp.before;
        } else if (qp.after) {
          queryKind = 'after';
          anchorMessageId = qp.after;
        } else if (qp.around) {
          queryKind = 'around';
          anchorMessageId = qp.around;
        }

        const sfIds = extracted.messages
          .map((m) => m.id)
          .filter((id) => isSnowflakeId(id))
          .sort((a, b) => snowflakeToSortKey(a).localeCompare(snowflakeToSortKey(b)));

        coverageObservations.push({
          schemaVersion: SCHEMA_VERSION,
          platform: DISCORD_PLATFORM,
          conversationKey: buildDiscordConversationKey(tracked.channelIdFromUrl),
          queryKind,
          anchorMessageId,
          requestedLimit: qp.limit,
          returnedCount: extracted.messages.length,
          oldestMessageId: sfIds[0] ?? null,
          newestMessageId: sfIds[sfIds.length - 1] ?? null,
          observedAt,
        });
      }

      const directoryPayload = this.buildDirectoryUpdatePayload([], embeddedMeta.channels);
      if (batchEvents.length > 0 || coverageObservations.length > 0 || directoryPayload) {
        this.emitIngestBatch({
          ...(batchEvents.length > 0 ? { events: batchEvents } : {}),
          ...(coverageObservations.length > 0 ? { coverageObservations } : {}),
          ...(directoryPayload ? { directory: directoryPayload } : {}),
        });
      }
    } catch (err) {
      this.state.stats.restBodyFetchErrors += 1;
      this.addDiagnostic(
        'warn',
        `REST ボディ取得失敗 (${tracked.sanitizedUrl}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    this.touch();
  }

  private async handleMetaRestLoadingFinished(
    tabId: number,
    requestId: string,
    tracked: TrackedRestRequest,
  ): Promise<void> {
    try {
      const res = await this.getResponseBody(tabId, requestId);
      const bodyText = res?.base64Encoded
        ? new TextDecoder('utf-8').decode(base64ToBytes(res.body ?? ''))
        : typeof res?.body === 'string'
          ? res.body
          : '';

      const meta = extractChannelMetadataFromRestBody(bodyText, {
        kind: tracked.kind,
        guildIdFromUrl: tracked.guildIdFromUrl,
        channelIdFromUrl: tracked.channelIdFromUrl,
        selfUserId: this.state.selfUserId,
        selfRolesByGuild: this.state.selfRolesByGuild,
        permMemory: this.permMemory,
        existingChannelReadability: this.getExistingChannelReadability(),
      });

      if (meta.channels.length > 0) {
        const changed = this.applyExtractedDirectory([], meta.channels, []);
        const directory = this.buildDirectoryUpdatePayload([], meta.channels);
        if (directory) {
          this.emitIngestBatch({ directory });
        }
        if (changed) {
          this.touch();
        }
      }
    } catch {
      // メタ補完の失敗は無視
    }
  }

  private onLoadingFailed(params: Record<string, unknown>): void {
    const requestId = typeof params.requestId === 'string' ? params.requestId : null;
    if (requestId) {
      this.pendingRestRequests.delete(requestId);
      this.pendingMetaRestRequests.delete(requestId);
      this.pendingRequestRoutes.delete(requestId);
      this.pendingRequestMethods.delete(requestId);
    }
  }

  private ingestRouteFromUrl(rawUrl: string): boolean {
    const route = parseDiscordChannelRouteUrl(rawUrl);
    if (!route) return false;
    return this.ingestParsedRoute(route);
  }

  private ingestParsedRoute(route: ParsedDiscordRoute): boolean {
    const channels: SafeChannelInfo[] = [
      {
        id: route.channelId,
        guildId: route.guildId,
        scope: route.scope,
        name: null,
        parentId: null,
      },
    ];
    if (route.threadId && route.scope === 'guild' && route.guildId) {
      channels.push({
        id: route.threadId,
        guildId: route.guildId,
        scope: 'guild',
        name: null,
        parentId: route.channelId,
      });
    }
    return this.applyExtractedDirectory([], channels, []);
  }

  private getExistingChannelReadability(): Record<string, boolean | null | undefined> {
    const map: Record<string, boolean | null | undefined> = {};
    for (const [id, ch] of Object.entries(this.state.channels)) {
      if (ch.inferredReadable !== undefined) {
        map[id] = ch.inferredReadable;
      }
    }
    return map;
  }

  private buildDirectoryUpdatePayload(
    guilds: SafeGuildInfo[],
    channels: SafeChannelInfo[],
    roles: SafeRoleDirectoryItem[] = [],
    selfUserId?: string | null,
  ): DirectoryUpdatePayload | undefined {
    const spaces = guilds.filter((g) => Boolean(g?.id)).map((g) => ({ id: g.id, name: g.name }));
    const resolvedChannels = channels
      .filter((ch) => Boolean(ch?.id))
      .map((ch) => {
        const stored = this.state.channels[ch.id];
        const channelType = ch.channelType !== undefined ? ch.channelType : stored?.channelType;
        const position = ch.position !== undefined ? ch.position : stored?.position;
        const isArchived = ch.isArchived !== undefined ? ch.isArchived : stored?.isArchived;
        const inferredReadable =
          ch.inferredReadable !== undefined ? ch.inferredReadable : stored?.inferredReadable;
        return {
          id: ch.id,
          guildId: stored?.guildId ?? ch.guildId,
          scope: stored?.scope ?? ch.scope,
          name: stored?.name ?? ch.name,
          parentId: stored?.parentId ?? ch.parentId,
          ...(channelType !== undefined ? { channelType } : {}),
          ...(position !== undefined ? { position } : {}),
          ...('lastMessageId' in ch ? { lastMessageId: ch.lastMessageId } : {}),
          ...(isArchived !== undefined ? { isArchived } : {}),
          ...(inferredReadable !== undefined ? { inferredReadable } : {}),
        };
      });
    const safeRoles = roles
      .filter((r) => isSnowflakeId(r.id) && isSnowflakeId(r.guildId) && r.id !== r.guildId)
      .map((r) => ({ id: r.id, guildId: r.guildId, name: r.name }));

    if (spaces.length === 0 && resolvedChannels.length === 0 && safeRoles.length === 0 && !selfUserId) {
      return undefined;
    }

    return {
      platform: DISCORD_PLATFORM,
      source: DISCORD_CDP_SOURCE,
      ...(selfUserId ? { selfUserId } : {}),
      ...(spaces.length > 0 ? { spaces } : {}),
      ...(resolvedChannels.length > 0 ? { channels: resolvedChannels } : {}),
      ...(safeRoles.length > 0 ? { roles: safeRoles } : {}),
    };
  }

  private applyExtractedDirectory(
    guilds: SafeGuildInfo[],
    channels: SafeChannelInfo[],
    dmCandidateChannelIds: string[],
  ): boolean {
    let dirChanged = false;

    for (const g of guilds) {
      if (!g || !g.id) continue;
      const existing = this.state.guilds[g.id];
      const nextName = g.name ?? existing?.name ?? null;
      if (!existing || existing.name !== nextName) {
        this.state.guilds[g.id] = { id: g.id, name: nextName };
        dirChanged = true;
      }
    }

    const guildKeys = Object.keys(this.state.guilds);
    if (guildKeys.length > MAX_GUILDS) {
      const overflow = guildKeys.length - MAX_GUILDS;
      for (let i = 0; i < overflow; i += 1) {
        const key = guildKeys[i];
        if (key) delete this.state.guilds[key];
      }
    }

    for (const ch of channels) {
      if (!ch || !ch.id) continue;
      const existing = this.state.channels[ch.id];

      const parentId = ch.parentId ?? existing?.parentId ?? null;
      const parentGuildId = parentId ? this.state.channels[parentId]?.guildId ?? null : null;
      const candidateGuildId = ch.guildId ?? parentGuildId ?? existing?.guildId ?? null;

      const nextScope = candidateGuildId
        ? 'guild'
        : ch.scope === 'group'
          ? 'group'
          : ch.scope === 'dm'
            ? 'dm'
            : existing?.scope ?? null;
      if (!nextScope) continue;

      const nextGuildId = nextScope === 'guild' ? candidateGuildId : null;
      const nextName = ch.name ?? existing?.name ?? null;
      const nextChannelType = ch.channelType !== undefined ? ch.channelType : existing?.channelType;
      const nextPosition = ch.position !== undefined ? ch.position : existing?.position;
      const nextIsArchived = ch.isArchived !== undefined ? ch.isArchived : existing?.isArchived;
      const nextInferredReadable =
        ch.inferredReadable !== undefined ? ch.inferredReadable : existing?.inferredReadable;

      let nextLastMessageId = existing?.lastMessageId;
      if ('lastMessageId' in ch) {
        if (ch.lastMessageId === null) {
          nextLastMessageId = existing?.lastMessageId && isSnowflakeId(existing.lastMessageId)
            ? existing.lastMessageId
            : null;
        } else if (typeof ch.lastMessageId === 'string' && isSnowflakeId(ch.lastMessageId)) {
          if (existing?.lastMessageId && isSnowflakeId(existing.lastMessageId)) {
            nextLastMessageId =
              snowflakeToSortKey(ch.lastMessageId) >= snowflakeToSortKey(existing.lastMessageId)
                ? ch.lastMessageId
                : existing.lastMessageId;
          } else {
            nextLastMessageId = ch.lastMessageId;
          }
        }
      }

      if (
        !existing ||
        existing.guildId !== nextGuildId ||
        existing.scope !== nextScope ||
        existing.name !== nextName ||
        existing.parentId !== parentId ||
        existing.channelType !== nextChannelType ||
        existing.position !== nextPosition ||
        existing.lastMessageId !== nextLastMessageId ||
        existing.isArchived !== nextIsArchived ||
        existing.inferredReadable !== nextInferredReadable
      ) {
        this.state.channels[ch.id] = {
          id: ch.id,
          guildId: nextGuildId,
          scope: nextScope,
          name: nextName,
          parentId,
          ...(nextChannelType !== undefined ? { channelType: nextChannelType } : {}),
          ...(nextPosition !== undefined ? { position: nextPosition } : {}),
          ...(nextLastMessageId !== undefined ? { lastMessageId: nextLastMessageId } : {}),
          ...(nextIsArchived !== undefined ? { isArchived: nextIsArchived } : {}),
          ...(nextInferredReadable !== undefined ? { inferredReadable: nextInferredReadable } : {}),
        };
        dirChanged = true;
      }
    }

    for (const dmChId of dmCandidateChannelIds) {
      if (!dmChId) continue;
      const existing = this.state.channels[dmChId];
      if (!existing) {
        this.state.channels[dmChId] = {
          id: dmChId,
          guildId: null,
          scope: 'dm',
          name: null,
          parentId: null,
        };
        dirChanged = true;
      }
    }

    const channelKeys = Object.keys(this.state.channels);
    if (channelKeys.length > MAX_CHANNELS) {
      const overflow = channelKeys.length - MAX_CHANNELS;
      for (let i = 0; i < overflow; i += 1) {
        const key = channelKeys[i];
        if (key) delete this.state.channels[key];
      }
    }

    if (dirChanged) {
      this.backfillMessages();
    }
    return dirChanged;
  }

  private resolveMessageWithDirectory(msg: DiscordCapturedMessage): DiscordCapturedMessage {
    const ch = this.state.channels[msg.channelId];
    const resolvedGuildId = msg.guildId ?? ch?.guildId ?? null;
    const guildEntry = resolvedGuildId ? this.state.guilds[resolvedGuildId] ?? null : null;
    const resolvedScope: 'guild' | 'dm' | 'group' | 'unknown' = resolvedGuildId
      ? 'guild'
      : ch?.scope === 'group' || msg.scope === 'group'
        ? 'group'
        : ch?.scope === 'dm' || msg.scope === 'dm'
          ? 'dm'
          : 'unknown';
    const resolvedGuildName = guildEntry?.name ?? msg.guildName ?? null;
    const resolvedChannelName = ch?.name ?? msg.channelName ?? null;
    const resolvedParentChannelId = ch?.parentId ?? msg.parentChannelId ?? null;
    const { isSelf, mentionsSelf } = computeSelfFlags(msg, this.state.selfUserId);
    const resolvedJumpUrl = buildDiscordJumpUrl({
      guildId: resolvedGuildId,
      scope: resolvedScope,
      channelId: msg.channelId,
      messageId: msg.id,
    });

    const resolvedReplyTo = msg.replyTo
      ? {
          ...msg.replyTo,
          guildId: msg.replyTo.guildId ?? resolvedGuildId,
          jumpUrl:
            msg.replyTo.jumpUrl ??
            (msg.replyTo.channelId
              ? buildDiscordJumpUrl({
                  guildId: msg.replyTo.guildId ?? resolvedGuildId,
                  scope: msg.replyTo.guildId || resolvedGuildId ? 'guild' : resolvedScope,
                  channelId: msg.replyTo.channelId,
                  messageId: msg.replyTo.messageId,
                })
              : null),
        }
      : null;

    if (
      msg.guildId === resolvedGuildId &&
      msg.scope === resolvedScope &&
      msg.isDm === (resolvedScope === 'dm') &&
      msg.guildName === resolvedGuildName &&
      msg.channelName === resolvedChannelName &&
      msg.parentChannelId === resolvedParentChannelId &&
      msg.isSelf === isSelf &&
      msg.mentionsSelf === mentionsSelf &&
      msg.jumpUrl === resolvedJumpUrl &&
      msg.replyTo?.jumpUrl === resolvedReplyTo?.jumpUrl
    ) {
      return msg;
    }

    return {
      ...msg,
      guildId: resolvedGuildId,
      guildName: resolvedGuildName,
      channelName: resolvedChannelName,
      parentChannelId: resolvedParentChannelId,
      scope: resolvedScope,
      isDm: resolvedScope === 'dm',
      isSelf,
      mentionsSelf,
      jumpUrl: resolvedJumpUrl,
      replyTo: resolvedReplyTo,
    };
  }

  private backfillMessages(): boolean {
    let updated = false;
    for (let i = 0; i < this.state.messages.length; i += 1) {
      const current = this.state.messages[i]!;
      const next = this.resolveMessageWithDirectory(current);
      if (next !== current) {
        this.state.messages[i] = next;
        updated = true;
      }
    }
    return updated;
  }

  private markDeletedInSnapshot(channelId: string, messageIds: readonly string[]): void {
    const idSet = new Set(messageIds);
    for (let i = 0; i < this.state.messages.length; i += 1) {
      const m = this.state.messages[i]!;
      if (m.channelId === channelId && idSet.has(m.id)) {
        this.state.messages[i] = { ...m, isDeleted: true };
      }
    }
  }

  private recordMessage(msg: DiscordCapturedMessage): void {
    // PassiveCdpSnapshot.messages には第三者の authorRoleIds および一過性ダウンロード URL を絶対に保持しない
    const { authorRoleIds: _dropped, ...restMsg } = msg;
    const sanitizedMsg: DiscordCapturedMessage = {
      ...restMsg,
      attachments: restMsg.attachments.map(stripTransientAttachmentUrl),
    };
    const existingIndex = this.state.messages.findIndex(
      (m) => m.id === sanitizedMsg.id && m.channelId === sanitizedMsg.channelId,
    );
    let toStore: DiscordCapturedMessage = sanitizedMsg;
    if (existingIndex >= 0) {
      const existing = this.state.messages[existingIndex]!;
      // 部分 MESSAGE_UPDATE で Side Panel の本文・送信者が空にならないよう安全マージ
      if (sanitizedMsg.partialUpdate) {
        toStore = {
          ...existing,
          ...sanitizedMsg,
          content: sanitizedMsg.presentFields.content ? sanitizedMsg.content : existing.content,
          authorId: sanitizedMsg.presentFields.author ? sanitizedMsg.authorId : existing.authorId,
          authorName: sanitizedMsg.presentFields.author ? sanitizedMsg.authorName : existing.authorName,
          authorIsBot: sanitizedMsg.presentFields.author ? sanitizedMsg.authorIsBot : existing.authorIsBot,
          attachments: sanitizedMsg.presentFields.attachments ? sanitizedMsg.attachments : existing.attachments,
          attachmentCount: sanitizedMsg.presentFields.attachments
            ? sanitizedMsg.attachmentCount
            : existing.attachmentCount,
          forwards:
            sanitizedMsg.presentFields.forwards && sanitizedMsg.forwards.length > 0
              ? sanitizedMsg.forwards
              : existing.forwards,
          embeds: sanitizedMsg.presentFields.embeds ? sanitizedMsg.embeds : existing.embeds,
          embedCount: sanitizedMsg.presentFields.embeds ? sanitizedMsg.embedCount : existing.embedCount,
          timestamp: existing.timestamp ?? sanitizedMsg.timestamp,
          editedTimestamp: sanitizedMsg.editedTimestamp ?? existing.editedTimestamp,
        };
      }
      this.state.messages.splice(existingIndex, 1);
    }
    this.state.messages.unshift(toStore);
    if (this.state.messages.length > MAX_MESSAGES) {
      this.state.messages.length = MAX_MESSAGES;
    }
  }

  private filterAndNormalizeActivities(
    activities: readonly DiscordCapturedActivity[],
    capturedAt: string,
  ): NormalizedActivityEvent[] {
    if (activities.length === 0) return [];
    const selfId = this.state.selfUserId;
    const out: NormalizedActivityEvent[] = [];
    const nowMs = Date.parse(capturedAt);
    const effectiveMs = Number.isNaN(nowMs) ? Date.now() : nowMs;

    if (selfId) {
      if (effectiveMs - this.peerThreadActivityWindow.windowStartMs >= 1000) {
        this.peerThreadActivityWindow = { windowStartMs: effectiveMs, count: 0 };
      }
      for (const act of activities) {
        if (act.actorId === selfId) {
          out.push(toNormalizedActivityEvent({ ...act, isSelf: true }));
        } else if (act.activityType === 'thread_create' && act.guildId) {
          // 他メンバーの新規スレッド作成は同ロール対応キャンセル照合のためレート制限付きで送出（daemon 側でメモリ照合後即破棄）
          if (this.peerThreadActivityWindow.count < 20) {
            this.peerThreadActivityWindow.count += 1;
            out.push(toNormalizedActivityEvent({ ...act, isSelf: false }));
          }
        }
      }
      return out;
    }

    // selfUserId 未確定時は大規模サーバーのトラフィック抑制のため 1 秒あたり最大 20 件に制限して daemon へ送出
    if (effectiveMs - this.unverifiedActivityWindow.windowStartMs >= 1000) {
      this.unverifiedActivityWindow = { windowStartMs: effectiveMs, count: 0 };
    }
    for (const act of activities) {
      if (this.unverifiedActivityWindow.count >= 20) break;
      this.unverifiedActivityWindow.count += 1;
      out.push(toNormalizedActivityEvent({ ...act, isSelf: false }));
    }
    return out;
  }

  private emitLegacySingleMessage(event: NormalizedMessageEvent): void {
    if (!this.onNormalizedMessage) return;
    try {
      this.onNormalizedMessage(event);
    } catch {
      // コールバック失敗で CDP 処理を止めない
    }
  }

  private emitIngestBatch(batch: IngestBatchPayload): void {
    if (!this.onIngestBatch) return;
    try {
      this.onIngestBatch(batch);
    } catch {
      // コールバック失敗で CDP 処理を止めない
    }
  }

  private async closeAllDecoders(): Promise<void> {
    const entries = [...this.wsDecoders.values()];
    this.wsDecoders.clear();
    await Promise.all(entries.map((entry) => entry.decoder.close()));
  }

  private touch(): void {
    this.state.updatedAt = this.now();
    this.onStateChange(this.getSnapshot());
  }
}
