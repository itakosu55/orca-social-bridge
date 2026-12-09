// Chrome 拡張機能からローカル常駐ブリッジ（127.0.0.1）へ安全にイベント配送・接続確認・設定読み書きするクライアント

import {
  isLoopbackUrl,
  maskSecretsInText,
  type ChannelCoverageReport,
  type ChannelCoverageStatus,
  type ConversationScope,
  type ConversationSummary,
  type CoverageSummaryResult,
  type CrawlPolicy,
  type FilterConfig,
  type FiltersFileSchema,
  type IngestBatchPayload,
  type NormalizedMessageEvent,
  type SpaceCoverageResult,
  type SpaceSummary,
  type TimingConfig,
} from '@orca-social-bridge/core';
import type { BridgeClientSettings } from './settings.js';

export interface BridgeHealthStats {
  uptimeSec: number;
  ingest: {
    eventsReceived: number;
    eventsRejected: number;
    eventsForwarded: number;
    eventsCanceledByOwner: number;
    canceledByActivity: number;
    canceledByPeer: number;
    activitiesAccepted: number;
    eventsStoredOnly: number;
    deletionsApplied: number;
    coverageObservations: number;
    sessionEvents: number;
  };
  tracker: {
    enqueued: number;
    deduplicated: number;
    canceledByOwner: number;
    canceledByActivity: number;
    canceledByPeer: number;
    canceledByBeforeDispatch: number;
    expiredStale: number;
    sleepJumpsDetected: number;
    dispatchedBatches: number;
    pendingConversations: number;
    pendingMessages: number;
  };
  history: {
    engine: string;
    walMode: boolean;
    conversationCount: number;
    totalMessages: number;
    activeMessages: number;
    deletedMessages: number;
    coverageIntervalCount: number;
    onlineSessionActive: boolean;
  };
  filterSummary: Record<string, unknown>;
  storage: {
    engine: string;
    walMode: boolean;
    dbConfigured: boolean;
    retentionDays: number;
  };
  onlineSessionActive: boolean;
  webhook: {
    configured: boolean;
    signed: boolean;
    dryRun: boolean;
    delivered: number;
    failed: number;
  };
}

export interface BridgeHealthResult {
  ok: boolean;
  status: 'ok' | 'unauthorized' | 'unreachable';
  httpStatus?: number;
  detail: string;
  version?: string;
  auth?: string;
  stats?: BridgeHealthStats;
}

export interface BridgePostResult {
  ok: boolean;
  httpStatus?: number;
  accepted?: number;
  error?: string;
}

export interface BridgeFiltersConfigResponse {
  ok: true;
  exists: boolean;
  filtersFilePath: string;
  raw: FiltersFileSchema;
  effective: {
    filter: FilterConfig;
    timing: TimingConfig;
  };
  overriddenByEnv: string[];
}

export interface BridgeSpacesResponse {
  ok: true;
  count: number;
  spaces: SpaceSummary[];
}

export interface BridgeConversationsResponse {
  ok: true;
  count: number;
  conversations: ConversationSummary[];
}

export interface BridgeRoleItem {
  id: string;
  name: string;
  isSelfMember: boolean;
  excluded: boolean;
  noPeerCancel: boolean;
  updatedAt: string;
}

export interface BridgeRolesResponse {
  ok: true;
  platform: string;
  guildId: string;
  observedSelfRoles: boolean;
  selfRoleCount: number;
  selfRoleIds: string[];
  roles: BridgeRoleItem[];
}

export type BridgeCoverageSummaryResponse = { ok: true } & CoverageSummaryResult;
export type BridgeSpaceCoverageResponse = { ok: true } & SpaceCoverageResult;
export type BridgeChannelCoverageResponse = { ok: true } & ChannelCoverageReport;

export interface BridgeUpdateCoveragePolicyResponse {
  ok: true;
  targetType: 'space' | 'conversation';
  id: string;
  platform: string;
  policy: CrawlPolicy;
}

export interface ExtensionTabHeartbeatPayload {
  tabId: number | string;
  url: string;
  cdpAttached: boolean;
  gatewayReady: boolean;
  guildCount: number;
}

export interface ExtensionHeartbeatRequestPayload {
  extensionVersion: string;
  autoAttachEnabled: boolean;
  tabs: ExtensionTabHeartbeatPayload[];
  decodeErrors: number;
  queueDepth: number;
  targetTabCount?: number;
  attachedTabId?: number | null;
  lastCdpFrameAt?: string | null;
  sentEventsCount?: number;
  lastError?: string | null;
  detachReason?: string | null;
  reason?: string | null;
}

export interface ExtensionHeartbeatStatusSummary {
  stage: 'disconnected' | 'no_target_tab' | 'cdp_detached' | 'gateway_ready';
  connectionStatus?: 'connected' | 'degraded' | 'disconnected';
  connected: boolean;
  degraded?: boolean;
  stale: boolean;
  degradedThresholdMs?: number;
  stalenessThresholdMs?: number;
  lastHeartbeatAt: string | null;
  tabsCount?: number;
  cdpAttachedCount?: number;
  gatewayReadyCount?: number;
}

export interface ExtensionHeartbeatResponse {
  ok: true;
  status: ExtensionHeartbeatStatusSummary;
}

export interface ConsoleAuthTicketResponse {
  ok: true;
  ticket: string;
  expiresAt: string;
}

export type BridgeApiErrorKind =
  | 'invalid_url'
  | 'missing_token'
  | 'unauthorized'
  | 'validation'
  | 'unreachable'
  | 'http_error';

export type BridgeApiResult<T> =
  | { ok: true; httpStatus: number; data: T }
  | { ok: false; kind: BridgeApiErrorKind; httpStatus?: number; error: string };

export interface BridgeClientDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function sanitizeBridgeError(message: string, token: string): string {
  const trimmed = token.trim();
  return maskSecretsInText(message, trimmed ? [trimmed] : []);
}

async function requestBridgeJson<T>(
  settings: BridgeClientSettings,
  path: string,
  init: { method: 'GET' | 'POST' | 'PUT' | 'PATCH'; body?: unknown } = { method: 'GET' },
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<T>> {
  if (!isLoopbackUrl(settings.bridgeUrl)) {
    return {
      ok: false,
      kind: 'invalid_url',
      error: '送信先 URL がループバック（127.0.0.1 / localhost）ではありません。',
    };
  }
  const token = settings.token.trim();
  if (token.length === 0) {
    return {
      ok: false,
      kind: 'missing_token',
      error: 'ローカルブリッジ認証トークン（BRIDGE_TOKEN）が未設定です。',
    };
  }

  const doFetch = deps.fetch ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  let serializedBody: string | undefined;
  if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    serializedBody = JSON.stringify(init.body);
  }

  try {
    const res = await doFetch(`${settings.bridgeUrl.replace(/\/+$/, '')}${path}`, {
      method: init.method,
      headers,
      body: serializedBody,
      signal: AbortSignal.timeout(deps.timeoutMs ?? 8000),
    });

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        kind: 'unauthorized',
        httpStatus: res.status,
        error: '認証エラー（HTTP 401: BRIDGE_TOKEN を確認してください）。',
      };
    }

    const parsed = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) {
      const serverErr =
        parsed && typeof parsed.error === 'string' && parsed.error.trim().length > 0
          ? sanitizeBridgeError(parsed.error, token)
          : `リクエスト失敗（HTTP ${res.status}）`;
      return {
        ok: false,
        kind: res.status === 400 ? 'validation' : 'http_error',
        httpStatus: res.status,
        error: serverErr,
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        ok: false,
        kind: 'http_error',
        httpStatus: res.status,
        error: 'ローカルブリッジから不正な JSON レスポンスが返されました。',
      };
    }

    return {
      ok: true,
      httpStatus: res.status,
      data: parsed as unknown as T,
    };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      kind: 'unreachable',
      error: `ローカルブリッジへ接続できませんでした: ${sanitizeBridgeError(raw, token)}`,
    };
  }
}

/**
 * ローカルブリッジの疎通およびトークン認証を確認する。
 */
export async function checkBridgeHealth(
  settings: BridgeClientSettings,
  deps: BridgeClientDeps = {},
): Promise<BridgeHealthResult> {
  if (!isLoopbackUrl(settings.bridgeUrl)) {
    return {
      ok: false,
      status: 'unreachable',
      detail: '送信先がループバック（127.0.0.1 / localhost）ではありません。',
    };
  }

  const doFetch = deps.fetch ?? fetch;
  const headers: Record<string, string> = {};
  if (settings.token.trim().length > 0) {
    headers.Authorization = `Bearer ${settings.token.trim()}`;
  }

  try {
    const res = await doFetch(`${settings.bridgeUrl.replace(/\/+$/, '')}/v1/health`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(deps.timeoutMs ?? 5000),
    });

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: 'unauthorized',
        httpStatus: res.status,
        detail: 'ブリッジへ接続できましたが認証トークンが一致しません（HTTP 401）。',
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: 'unreachable',
        httpStatus: res.status,
        detail: `ブリッジが異常ステータスを返しました（HTTP ${res.status}）。`,
      };
    }

    const body = (await res.json().catch(() => ({}))) as {
      auth?: string;
      version?: string;
      stats?: BridgeHealthStats;
    };
    if (body.auth === 'missing') {
      return {
        ok: false,
        status: 'unauthorized',
        httpStatus: res.status,
        version: body.version,
        auth: body.auth,
        stats: body.stats,
        detail: 'ブリッジは稼働中ですが、拡張側で認証トークンが未設定です。',
      };
    }

    return {
      ok: true,
      status: 'ok',
      httpStatus: res.status,
      version: body.version,
      auth: body.auth,
      stats: body.stats,
      detail: `接続成功（orca-social-bridge v${body.version ?? '?'} / 認証 OK）`,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 'unreachable',
      detail: `ローカルブリッジへ接続できませんでした: ${sanitizeBridgeError(reason, settings.token)}`,
    };
  }
}

/**
 * ローカルブリッジから現在のフィルタ・タイミング設定（GET /v1/config/filters）を取得する。
 */
export function getBridgeFiltersConfig(
  settings: BridgeClientSettings,
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeFiltersConfigResponse>> {
  return requestBridgeJson<BridgeFiltersConfigResponse>(settings, '/v1/config/filters', { method: 'GET' }, deps);
}

/**
 * ローカルブリッジへフィルタ・タイミング設定を保存・ホットリロードする（PUT /v1/config/filters）。
 */
export function updateBridgeFiltersConfig(
  settings: BridgeClientSettings,
  config: FiltersFileSchema,
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeFiltersConfigResponse>> {
  return requestBridgeJson<BridgeFiltersConfigResponse>(
    settings,
    '/v1/config/filters',
    { method: 'PUT', body: config },
    deps,
  );
}

/**
 * 観測済みサーバー／スペース一覧（GET /v1/spaces）を取得する。
 */
export function listBridgeSpaces(
  settings: BridgeClientSettings,
  params: { platform?: string; q?: string } = {},
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeSpacesResponse>> {
  const qs = new URLSearchParams();
  if (params.platform) qs.set('platform', params.platform);
  if (params.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestBridgeJson<BridgeSpacesResponse>(settings, `/v1/spaces${suffix}`, { method: 'GET' }, deps);
}

/**
 * 観測済み会話一覧（GET /v1/conversations）を取得する。
 */
export function listBridgeConversations(
  settings: BridgeClientSettings,
  params: { platform?: string; scope?: ConversationScope; q?: string; limit?: number } = {},
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeConversationsResponse>> {
  const qs = new URLSearchParams();
  if (params.platform) qs.set('platform', params.platform);
  if (params.scope) qs.set('scope', params.scope);
  if (params.q) qs.set('q', params.q);
  if (typeof params.limit === 'number' && params.limit > 0) qs.set('limit', String(Math.floor(params.limit)));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestBridgeJson<BridgeConversationsResponse>(
    settings,
    `/v1/conversations${suffix}`,
    { method: 'GET' },
    deps,
  );
}

/**
 * 指定サーバーの観測済みロール一覧（GET /v1/roles?guildId=...）を取得する。
 */
export function listBridgeRoles(
  settings: BridgeClientSettings,
  params: { guildId: string; platform?: string },
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeRolesResponse>> {
  const guildId = params.guildId.trim();
  if (!guildId) {
    return Promise.resolve({
      ok: false,
      kind: 'validation',
      error: 'サーバー ID（guildId）を指定してください。',
    });
  }
  const qs = new URLSearchParams({ guildId });
  if (params.platform) qs.set('platform', params.platform);
  return requestBridgeJson<BridgeRolesResponse>(settings, `/v1/roles?${qs.toString()}`, { method: 'GET' }, deps);
}

/**
 * サーバー別カバレッジ全体サマリ（GET /v1/coverage/summary）を取得する。
 */
export function getBridgeCoverageSummary(
  settings: BridgeClientSettings,
  params: {
    platform?: string;
    includeExcluded?: boolean;
    includeInaccessible?: boolean;
    includeNonText?: boolean;
    q?: string;
  } = {},
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeCoverageSummaryResponse>> {
  const qs = new URLSearchParams();
  if (params.platform) qs.set('platform', params.platform);
  if (params.includeExcluded !== undefined) qs.set('includeExcluded', String(params.includeExcluded));
  if (params.includeInaccessible !== undefined) qs.set('includeInaccessible', String(params.includeInaccessible));
  if (params.includeNonText !== undefined) qs.set('includeNonText', String(params.includeNonText));
  if (params.q) qs.set('q', params.q);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return requestBridgeJson<BridgeCoverageSummaryResponse>(
    settings,
    `/v1/coverage/summary${suffix}`,
    { method: 'GET' },
    deps,
  );
}

/**
 * 指定サーバーのチャンネルツリー・カバレッジ詳細（GET /v1/coverage/space）を取得する。
 */
export function getBridgeSpaceCoverage(
  settings: BridgeClientSettings,
  params: {
    spaceId: string;
    platform?: string;
    status?: ChannelCoverageStatus;
    q?: string;
    includeExcluded?: boolean;
    includeInaccessible?: boolean;
    includeNonText?: boolean;
  },
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeSpaceCoverageResponse>> {
  const spaceId = params.spaceId.trim();
  if (!spaceId) {
    return Promise.resolve({
      ok: false,
      kind: 'validation',
      error: 'サーバー ID（spaceId）を指定してください。',
    });
  }
  const qs = new URLSearchParams({ spaceId });
  if (params.platform) qs.set('platform', params.platform);
  if (params.status) qs.set('status', params.status);
  if (params.q) qs.set('q', params.q);
  if (params.includeExcluded !== undefined) qs.set('includeExcluded', String(params.includeExcluded));
  if (params.includeInaccessible !== undefined) qs.set('includeInaccessible', String(params.includeInaccessible));
  if (params.includeNonText !== undefined) qs.set('includeNonText', String(params.includeNonText));
  return requestBridgeJson<BridgeSpaceCoverageResponse>(
    settings,
    `/v1/coverage/space?${qs.toString()}`,
    { method: 'GET' },
    deps,
  );
}

/**
 * 単一チャンネルのカバレッジ詳細（GET /v1/coverage）を取得する。
 */
export function getBridgeChannelCoverage(
  settings: BridgeClientSettings,
  params: { conversationKey?: string; channelId?: string; platform?: string; after?: string; before?: string },
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeChannelCoverageResponse>> {
  const qs = new URLSearchParams();
  if (params.conversationKey) qs.set('conversationKey', params.conversationKey);
  if (params.channelId) qs.set('channelId', params.channelId);
  if (params.platform) qs.set('platform', params.platform);
  if (params.after) qs.set('after', params.after);
  if (params.before) qs.set('before', params.before);
  if (!params.conversationKey && !params.channelId) {
    return Promise.resolve({
      ok: false,
      kind: 'validation',
      error: 'conversationKey または channelId を指定してください。',
    });
  }
  return requestBridgeJson<BridgeChannelCoverageResponse>(
    settings,
    `/v1/coverage?${qs.toString()}`,
    { method: 'GET' },
    deps,
  );
}

/**
 * サーバー／チャンネルの巡回ポリシーを更新する（PATCH /v1/coverage/policy）。
 */
export function updateBridgeCoveragePolicy(
  settings: BridgeClientSettings,
  body: {
    targetType: 'space' | 'conversation';
    id: string;
    platform?: string;
    policy: CrawlPolicy;
  },
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<BridgeUpdateCoveragePolicyResponse>> {
  return requestBridgeJson<BridgeUpdateCoveragePolicyResponse>(
    settings,
    '/v1/coverage/policy',
    { method: 'PATCH', body },
    deps,
  );
}

/**
 * Chrome 拡張機能のセンサー状態（4 段階ヘルス・タブ一覧・メタデータ）を
 * `POST /v1/extension/heartbeat` へ送信する。
 */
export function postExtensionHeartbeat(
  settings: BridgeClientSettings,
  payload: ExtensionHeartbeatRequestPayload,
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<ExtensionHeartbeatResponse>> {
  return requestBridgeJson<ExtensionHeartbeatResponse>(
    settings,
    '/v1/extension/heartbeat',
    { method: 'POST', body: payload },
    deps,
  );
}

/**
 * Web 管理コンソール向けのワンタイムログインチケットを `POST /v2/auth/ticket` で発行する。
 */
export function requestConsoleAuthTicket(
  settings: BridgeClientSettings,
  deps: BridgeClientDeps = {},
): Promise<BridgeApiResult<ConsoleAuthTicketResponse>> {
  return requestBridgeJson<ConsoleAuthTicketResponse>(
    settings,
    '/v2/auth/ticket',
    { method: 'POST', body: {} },
    deps,
  );
}

/**
 * ローカルブリッジ API を扱う型付きクライアントクラス。
 */
export class BridgeClient {
  constructor(
    private readonly settings: BridgeClientSettings,
    private readonly deps: BridgeClientDeps = {},
  ) {}

  getHealth(): Promise<BridgeHealthResult> {
    return checkBridgeHealth(this.settings, this.deps);
  }

  postIngestBatch(batch: IngestBatchPayload): Promise<BridgePostResult> {
    return postIngestBatchToBridge(this.settings, batch, this.deps);
  }

  postEvents(events: readonly NormalizedMessageEvent[]): Promise<BridgePostResult> {
    return postEventsToBridge(this.settings, events, this.deps);
  }

  getFiltersConfig(): Promise<BridgeApiResult<BridgeFiltersConfigResponse>> {
    return getBridgeFiltersConfig(this.settings, this.deps);
  }

  updateFiltersConfig(config: FiltersFileSchema): Promise<BridgeApiResult<BridgeFiltersConfigResponse>> {
    return updateBridgeFiltersConfig(this.settings, config, this.deps);
  }

  listSpaces(params?: { platform?: string; q?: string }): Promise<BridgeApiResult<BridgeSpacesResponse>> {
    return listBridgeSpaces(this.settings, params, this.deps);
  }

  listConversations(params?: {
    platform?: string;
    scope?: ConversationScope;
    q?: string;
    limit?: number;
  }): Promise<BridgeApiResult<BridgeConversationsResponse>> {
    return listBridgeConversations(this.settings, params, this.deps);
  }

  listRoles(guildId: string, platform?: string): Promise<BridgeApiResult<BridgeRolesResponse>> {
    return listBridgeRoles(this.settings, { guildId, platform }, this.deps);
  }

  getCoverageSummary(params?: {
    platform?: string;
    includeExcluded?: boolean;
    includeInaccessible?: boolean;
    includeNonText?: boolean;
    q?: string;
  }): Promise<BridgeApiResult<BridgeCoverageSummaryResponse>> {
    return getBridgeCoverageSummary(this.settings, params, this.deps);
  }

  getSpaceCoverage(params: {
    spaceId: string;
    platform?: string;
    status?: ChannelCoverageStatus;
    q?: string;
    includeExcluded?: boolean;
    includeInaccessible?: boolean;
    includeNonText?: boolean;
  }): Promise<BridgeApiResult<BridgeSpaceCoverageResponse>> {
    return getBridgeSpaceCoverage(this.settings, params, this.deps);
  }

  getChannelCoverage(params: {
    conversationKey?: string;
    channelId?: string;
    platform?: string;
    after?: string;
    before?: string;
  }): Promise<BridgeApiResult<BridgeChannelCoverageResponse>> {
    return getBridgeChannelCoverage(this.settings, params, this.deps);
  }

  updateCoveragePolicy(body: {
    targetType: 'space' | 'conversation';
    id: string;
    platform?: string;
    policy: CrawlPolicy;
  }): Promise<BridgeApiResult<BridgeUpdateCoveragePolicyResponse>> {
    return updateBridgeCoveragePolicy(this.settings, body, this.deps);
  }

  postHeartbeat(
    payload: ExtensionHeartbeatRequestPayload,
  ): Promise<BridgeApiResult<ExtensionHeartbeatResponse>> {
    return postExtensionHeartbeat(this.settings, payload, this.deps);
  }

  requestAuthTicket(): Promise<BridgeApiResult<ConsoleAuthTicketResponse>> {
    return requestConsoleAuthTicket(this.settings, this.deps);
  }
}

/**
 * メッセージ群・削除・カバレッジ観測・セッション・ディレクトリ更新を
 * ローカルブリッジ `POST /v1/events` へ原子バッチとして送信する。
 * Authorization トークンや機密文字列はエラーメッセージへ絶対に含めない。
 */
export async function postIngestBatchToBridge(
  settings: BridgeClientSettings,
  batch: IngestBatchPayload,
  deps: BridgeClientDeps = {},
): Promise<BridgePostResult> {
  const hasPayload =
    (batch.events && batch.events.length > 0) ||
    (batch.deletions && batch.deletions.length > 0) ||
    (batch.activities && batch.activities.length > 0) ||
    (batch.coverageObservations && batch.coverageObservations.length > 0) ||
    (batch.sessionEvents && batch.sessionEvents.length > 0) ||
    (batch.selfRoles && batch.selfRoles.length > 0) ||
    (batch.memberRoles && batch.memberRoles.length > 0) ||
    Boolean(
      batch.directory &&
        (Boolean(batch.directory.selfUserId) ||
          (batch.directory.spaces?.length ?? 0) > 0 ||
          (batch.directory.channels?.length ?? 0) > 0 ||
          (batch.directory.roles?.length ?? 0) > 0),
    );

  if (!hasPayload) {
    return { ok: true, accepted: 0 };
  }
  if (!isLoopbackUrl(settings.bridgeUrl)) {
    return { ok: false, error: '送信先 URL がループバックではありません' };
  }
  if (settings.token.trim().length === 0) {
    return { ok: false, error: 'ローカルブリッジ認証トークンが未設定です' };
  }

  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${settings.bridgeUrl.replace(/\/+$/, '')}/v1/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${settings.token.trim()}`,
      },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 8000),
    });

    if (res.status === 401 || res.status === 403) {
      return { ok: false, httpStatus: res.status, error: '認証エラー（HTTP 401: トークンを確認してください）' };
    }
    if (!res.ok) {
      return { ok: false, httpStatus: res.status, error: `送信失敗（HTTP ${res.status}）` };
    }

    const body = (await res.json().catch(() => ({}))) as { accepted?: number };
    return {
      ok: true,
      httpStatus: res.status,
      accepted: typeof body.accepted === 'number' ? body.accepted : (batch.events?.length ?? 0),
    };
  } catch (err) {
    return {
      ok: false,
      error: `通信エラー: ${err instanceof Error ? err.name : 'UnknownError'}`,
    };
  }
}

/**
 * 正規化イベントをローカルブリッジ `POST /v1/events` へ送信する（単発配列用ラッパー）。
 */
export async function postEventsToBridge(
  settings: BridgeClientSettings,
  events: readonly NormalizedMessageEvent[],
  deps: BridgeClientDeps = {},
): Promise<BridgePostResult> {
  if (events.length === 0) {
    return { ok: true, accepted: 0 };
  }
  return postIngestBatchToBridge(settings, { events: [...events] }, deps);
}
