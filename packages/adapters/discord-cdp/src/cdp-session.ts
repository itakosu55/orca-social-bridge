// CDP (Chrome DevTools Protocol) の Network イベントを受動的に処理し、
// 統計情報・WebSocket 状態・ディレクトリ・selfUserId・抽出メッセージを管理するセッションコントローラ。
// chrome.* API に直接依存しない純粋設計とし、単体テスト可能にしている。

import { safeTruncate, sanitizeUrl, type NormalizedMessageEvent } from '@orca-social-bridge/core';
import { WsConnectionDecoder, base64ToBytes } from './decoder.js';
import {
  computeSelfFlags,
  extractChannelMetadataFromRestBody,
  extractFromGatewayPayload,
  extractMessagesFromRestBody,
  matchDiscordMessageRestUrl,
  matchDiscordMetaRestUrl,
  parseDiscordChannelRouteUrl,
  type DiscordCapturedMessage,
  type ParsedDiscordRoute,
  type SafeChannelInfo,
  type SafeGuildInfo,
} from './extractor.js';
import { toNormalizedMessageEvent } from './normalize.js';

const MAX_MESSAGES = 200;
const MAX_DIAGNOSTICS = 60;
const MAX_SOCKETS = 30;
const MAX_GUILDS = 500;
const MAX_CHANNELS = 5000;
const MAX_PENDING_ROUTES = 300;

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
  updatedAt: string;
}

interface TrackedRestRequest {
  channelIdFromUrl: string | null;
  guildIdFromUrl: string | null;
  kind: string;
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

export interface PassiveCdpSessionDeps {
  getResponseBody: (tabId: number, requestId: string) => Promise<{ body?: string; base64Encoded?: boolean }>;
  onStateChange?: (snapshot: PassiveCdpSnapshot) => void;
  onNormalizedMessage?: (event: NormalizedMessageEvent) => void;
  now?: () => string;
}

export class PassiveCdpSession {
  private readonly getResponseBody: PassiveCdpSessionDeps['getResponseBody'];
  private readonly onStateChange: (snapshot: PassiveCdpSnapshot) => void;
  private readonly onNormalizedMessage?: (event: NormalizedMessageEvent) => void;
  private readonly now: () => string;

  state: PassiveCdpSnapshot;
  readonly wsDecoders = new Map<string, { decoder: WsConnectionDecoder; meta: SocketMeta }>();
  private readonly pendingRestRequests = new Map<string, TrackedRestRequest>();
  private readonly pendingMetaRestRequests = new Map<string, TrackedRestRequest>();
  private readonly pendingRequestRoutes = new Map<string, ParsedDiscordRoute>();

  constructor(deps: PassiveCdpSessionDeps) {
    this.getResponseBody = deps.getResponseBody;
    this.onStateChange = deps.onStateChange ?? (() => {});
    this.onNormalizedMessage = deps.onNormalizedMessage;
    this.now = deps.now ?? (() => new Date().toISOString());
    this.state = createInitialSnapshot();
  }

  /**
   * chrome.storage.session から復元したスナップショットを読み込む。
   */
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
        const scope = guildId ? 'guild' : entry.scope === 'dm' ? 'dm' : null;
        if (!id || !scope) continue;
        channels[id] = {
          id,
          guildId,
          scope,
          name: typeof entry.name === 'string' && entry.name.length > 0 ? safeTruncate(entry.name, 80) : null,
          parentId: typeof entry.parentId === 'string' && entry.parentId.length > 0 ? entry.parentId : null,
        };
        if (Object.keys(channels).length >= MAX_CHANNELS) break;
      }
    }

    const selfUserId =
      typeof saved.selfUserId === 'string' && saved.selfUserId.length > 0 ? saved.selfUserId : null;

    this.state = {
      ...createInitialSnapshot(),
      ...saved,
      selfUserId,
      stats: {
        ...createEmptyStats(),
        ...(saved.stats ?? {}),
      },
      sockets: Array.isArray(saved.sockets) ? saved.sockets.slice(0, MAX_SOCKETS) : [],
      messages: Array.isArray(saved.messages) ? saved.messages.slice(0, MAX_MESSAGES) : [],
      diagnostics: Array.isArray(saved.diagnostics) ? saved.diagnostics.slice(0, MAX_DIAGNOSTICS) : [],
      guilds,
      channels,
    };

    if (this.state.attachedTab?.url) {
      this.ingestRouteFromUrl(this.state.attachedTab.url);
    }
  }

  getSnapshot(): PassiveCdpSnapshot {
    return {
      status: this.state.status,
      attachedTab: this.state.attachedTab ? { ...this.state.attachedTab } : null,
      selfUserId: this.state.selfUserId,
      lastDetach: this.state.lastDetach ? { ...this.state.lastDetach } : null,
      lastError: this.state.lastError,
      stats: { ...this.state.stats },
      sockets: this.state.sockets.map((s) => ({ ...s })),
      messages: this.state.messages.map((m) => ({
        ...m,
        mentionedUserIds: [...m.mentionedUserIds],
        forwards: m.forwards.map((f) => ({
          ...f,
          attachments: f.attachments.map((a) => ({ ...a })),
          embeds: f.embeds.map((e) => ({ ...e })),
        })),
        attachments: m.attachments.map((a) => ({ ...a })),
      })),
      diagnostics: this.state.diagnostics.map((d) => ({ ...d })),
      guilds: { ...this.state.guilds },
      channels: { ...this.state.channels },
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
    await this.closeAllDecoders();
    this.pendingRestRequests.clear();
    this.pendingMetaRestRequests.clear();
    this.pendingRequestRoutes.clear();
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
      this.touch();
      return;
    }

    this.state.stats.wsDecodedOk += 1;
    const extracted = extractFromGatewayPayload(decoded.payload, {
      capturedAt: this.now(),
      selfUserId: this.state.selfUserId,
    });
    if (extracted.eventType) {
      entry.meta.lastEvent = extracted.eventType;
    }

    let selfChanged = false;
    if (extracted.selfUserId && extracted.selfUserId !== this.state.selfUserId) {
      this.state.selfUserId = extracted.selfUserId;
      selfChanged = true;
    }

    const dirChanged = this.applyExtractedDirectory(
      extracted.guilds,
      extracted.channels,
      extracted.dmCandidateChannelIds,
    );

    if (selfChanged && !dirChanged) {
      this.backfillMessages();
    }

    if (extracted.summaryNote && extracted.messages.length === 0) {
      this.addDiagnostic('info', extracted.summaryNote);
    }

    if (extracted.messages.length > 0) {
      for (const msg of extracted.messages) {
        const resolved = this.resolveMessageWithDirectory(msg);
        this.recordMessage(resolved);
        this.state.stats.wsMessagesExtracted += 1;
        this.emitNormalizedMessage(resolved);
      }
    }

    if (dirChanged || selfChanged || extracted.messages.length > 0 || extracted.summaryNote || extracted.eventType) {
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
    if (status < 200 || status >= 300) {
      this.pendingRequestRoutes.delete(requestId);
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
        sanitizedUrl: sanitizeUrl(rawUrl),
      });
      this.touch();
    } else if (metaMatch?.matched && metaMatch.kind) {
      this.pendingMetaRestRequests.set(requestId, {
        channelIdFromUrl: metaMatch.channelIdFromUrl,
        guildIdFromUrl: resolvedGuildFromRoute,
        kind: metaMatch.kind,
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
      });
      if (embeddedMeta.channels.length > 0) {
        this.applyExtractedDirectory([], embeddedMeta.channels, []);
      }

      const channelEntry = tracked.channelIdFromUrl
        ? this.state.channels[tracked.channelIdFromUrl] ?? null
        : null;
      const resolvedGuildId = tracked.guildIdFromUrl ?? channelEntry?.guildId ?? null;
      const guildEntry = resolvedGuildId ? this.state.guilds[resolvedGuildId] ?? null : null;
      const resolvedScope = resolvedGuildId ? 'guild' : channelEntry?.scope === 'dm' ? 'dm' : null;

      const messages = extractMessagesFromRestBody(bodyText, {
        channelIdFromUrl: tracked.channelIdFromUrl,
        guildIdFromUrl: resolvedGuildId,
        fallbackScope: resolvedScope,
        guildName: guildEntry?.name ?? null,
        channelName: channelEntry?.name ?? null,
        parentChannelId: channelEntry?.parentId ?? null,
        selfUserId: this.state.selfUserId,
        capturedAt: this.now(),
      });

      if (messages.length > 0) {
        for (const msg of [...messages].reverse()) {
          const resolved = this.resolveMessageWithDirectory(msg);
          this.recordMessage(resolved);
          this.state.stats.restMessagesExtracted += 1;
          this.emitNormalizedMessage(resolved);
        }
        this.addDiagnostic('info', `REST メッセージ取得: ${messages.length} 件 (${tracked.sanitizedUrl})`);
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
      });

      if (meta.channels.length > 0 && this.applyExtractedDirectory([], meta.channels, [])) {
        this.touch();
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

      const nextScope = candidateGuildId ? 'guild' : ch.scope === 'dm' ? 'dm' : existing?.scope ?? null;
      if (!nextScope) continue;

      const nextGuildId = nextScope === 'guild' ? candidateGuildId : null;
      const nextName = ch.name ?? existing?.name ?? null;

      if (
        !existing ||
        existing.guildId !== nextGuildId ||
        existing.scope !== nextScope ||
        existing.name !== nextName ||
        existing.parentId !== parentId
      ) {
        this.state.channels[ch.id] = {
          id: ch.id,
          guildId: nextGuildId,
          scope: nextScope,
          name: nextName,
          parentId,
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
    const resolvedScope: 'guild' | 'dm' | 'unknown' = resolvedGuildId
      ? 'guild'
      : ch?.scope === 'dm' || msg.scope === 'dm'
        ? 'dm'
        : 'unknown';
    const resolvedGuildName = guildEntry?.name ?? msg.guildName ?? null;
    const resolvedChannelName = ch?.name ?? msg.channelName ?? null;
    const resolvedParentChannelId = ch?.parentId ?? msg.parentChannelId ?? null;
    const { isSelf, mentionsSelf } = computeSelfFlags(msg, this.state.selfUserId);
    const resolvedJumpUrl = `https://discord.com/channels/${resolvedGuildId ?? '@me'}/${msg.channelId}/${msg.id}`;

    if (
      msg.guildId === resolvedGuildId &&
      msg.scope === resolvedScope &&
      msg.isDm === (resolvedScope === 'dm') &&
      msg.guildName === resolvedGuildName &&
      msg.channelName === resolvedChannelName &&
      msg.parentChannelId === resolvedParentChannelId &&
      msg.isSelf === isSelf &&
      msg.mentionsSelf === mentionsSelf &&
      msg.jumpUrl === resolvedJumpUrl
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

  private recordMessage(msg: DiscordCapturedMessage): void {
    const existingIndex = this.state.messages.findIndex(
      (m) => m.id === msg.id && m.source === msg.source && m.eventType === msg.eventType,
    );
    if (existingIndex >= 0) {
      this.state.messages.splice(existingIndex, 1);
    }
    this.state.messages.unshift(msg);
    if (this.state.messages.length > MAX_MESSAGES) {
      this.state.messages.length = MAX_MESSAGES;
    }
  }

  private emitNormalizedMessage(msg: DiscordCapturedMessage): void {
    if (!this.onNormalizedMessage) return;
    try {
      this.onNormalizedMessage(toNormalizedMessageEvent(msg));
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
