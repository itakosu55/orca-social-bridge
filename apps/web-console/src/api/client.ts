import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import type {
  BotDirectoryEntry,
  CanonicalEnvelope,
  RoutingTable,
  StorageRetentionPolicy,
} from '@orca-social-bridge/domain';
import type {
  AuthProvidersResponse,
  AuthStatusResponse,
  ConfigRevision,
  ConfigSnapshotResponse,
  DeliveryEventRecord,
  DryRunResponse,
  ManifestsResponse,
  MaskedWebhookItem,
  McpClientTelemetryRecord,
  MetricsHourlyRecord,
  OutboxListResponse,
  PasskeyItem,
  PollerRuntimeState,
  ReviewBatchItemRecord,
  ReviewBatchRecord,
  ReviewBotStatusSummary,
  ReviewConfig,
  ReviewCrawlPolicyConversation,
  ReviewCrawlPolicySpace,
  ReviewCursorRecord,
  ReviewWindowCheck,
  RoutingRulesResponse,
  SecretMetadata,
  StoragePolicyItem,
  StorageStats,
  TopologyResponse,
  TopologyWebhookOptInSummary,
  WebhooksListResponse,
  WebhookTestRecord,
} from './types';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }

  if (!res.ok) {
    const errMsg =
      parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string'
        ? parsed.error
        : `HTTP ${res.status}`;
    throw new ApiError(res.status, errMsg, parsed);
  }

  return parsed as T;
}

export const api = {
  getAuthStatus: () => apiFetch<AuthStatusResponse>('/v2/auth/status'),
  loginWithToken: (token: string) =>
    apiFetch<AuthStatusResponse>('/v2/auth/session', {
      method: 'POST',
      body: JSON.stringify({ token }),
    }),
  exchangeTicket: (ticket: string) =>
    apiFetch<AuthStatusResponse>('/v2/auth/session', {
      method: 'POST',
      body: JSON.stringify({ ticket }),
    }),
  logout: () =>
    apiFetch<{ ok: boolean; authenticated: boolean }>('/v2/auth/logout', {
      method: 'POST',
    }),
  getPasskeyLoginOptions: () =>
    apiFetch<{
      ok: boolean;
      challengeId: string;
      options: PublicKeyCredentialRequestOptionsJSON;
    }>('/v2/auth/passkey/login/options', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  verifyPasskeyLogin: (challengeId: string, response: AuthenticationResponseJSON) =>
    apiFetch<AuthStatusResponse>('/v2/auth/passkey/login/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeId, response }),
    }),
  listPasskeys: () => apiFetch<{ ok: boolean; passkeys: PasskeyItem[] }>('/v2/auth/passkeys'),
  getPasskeyRegisterOptions: (label?: string) =>
    apiFetch<{
      ok: boolean;
      challengeId: string;
      options: PublicKeyCredentialCreationOptionsJSON;
    }>('/v2/auth/passkey/register/options', {
      method: 'POST',
      body: JSON.stringify(label ? { label } : {}),
    }),
  verifyPasskeyRegister: (
    challengeId: string,
    response: RegistrationResponseJSON,
    label?: string,
  ) =>
    apiFetch<{ ok: boolean; passkey: PasskeyItem }>('/v2/auth/passkey/register/verify', {
      method: 'POST',
      body: JSON.stringify({ challengeId, response, ...(label ? { label } : {}) }),
    }),
  deletePasskey: (id: string) =>
    apiFetch<{ ok: boolean; deletedId: string }>(
      `/v2/auth/passkeys/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  issueLocalhostTicket: () =>
    apiFetch<{ ok: boolean; url: string; ticket: string; expiresAt: string }>(
      '/v2/auth/localhost-ticket',
      { method: 'POST', body: JSON.stringify({}) },
    ),

  getTopology: (refresh = false) =>
    apiFetch<TopologyResponse>(`/v2/topology${refresh ? '?refresh=1' : ''}`),
  getPollers: () => apiFetch<{ ok: boolean; pollers: PollerRuntimeState[] }>('/v2/pollers'),
  triggerPoller: (source: string, force = true) =>
    apiFetch<{ ok: boolean; result: unknown; poller: PollerRuntimeState | null }>(
      `/v2/pollers/${encodeURIComponent(source)}/trigger`,
      {
        method: 'POST',
        body: JSON.stringify({ force }),
      },
    ),

  getMcpClients: () =>
    apiFetch<{
      ok: boolean;
      clients: McpClientTelemetryRecord[];
      botDirectory?: Record<string, BotDirectoryEntry>;
    }>('/v2/mcp/clients'),

  getOutbox: (status?: string, limit = 100) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status) params.set('status', status);
    return apiFetch<OutboxListResponse>(`/v2/outbox?${params.toString()}`);
  },
  flushOutbox: (batchId: string) =>
    apiFetch<{ ok: boolean; result: unknown }>(`/v2/outbox/${encodeURIComponent(batchId)}/flush`, {
      method: 'POST',
    }),
  cancelOutbox: (batchId: string) =>
    apiFetch<{ ok: boolean; batch: unknown }>(`/v2/outbox/${encodeURIComponent(batchId)}/cancel`, {
      method: 'POST',
    }),
  replayOutbox: (batchId: string, flushImmediately = true) =>
    apiFetch<{ ok: boolean; batchId: string; status: string }>(
      `/v2/outbox/${encodeURIComponent(batchId)}/replay`,
      {
        method: 'POST',
        body: JSON.stringify({ flushImmediately }),
      },
    ),
  replayOutboxBatch: (batchIds: string[], flushImmediately = true) =>
    apiFetch<{ ok: boolean; results: Array<{ batchId: string; ok: boolean; status?: string; error?: string }> }>(
      '/v2/outbox/replay-batch',
      {
        method: 'POST',
        body: JSON.stringify({ batchIds, flushImmediately }),
      },
    ),

  getManifests: () => apiFetch<ManifestsResponse>('/v2/manifests'),
  getRoutingRules: () => apiFetch<RoutingRulesResponse>('/v2/routing/rules'),
  saveRoutingRules: (payload: {
    routingTable: RoutingTable;
    expectedRevision?: number;
    summary?: string;
  }) =>
    apiFetch<RoutingRulesResponse>('/v2/routing/rules', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  dryRunRouting: (payload: {
    envelope?: CanonicalEnvelope;
    source?: string;
    itemKey?: string;
    routingTable?: RoutingTable;
    recentContextLimit?: number;
    maxDigestChars?: number;
  }) =>
    apiFetch<DryRunResponse>('/v2/routing/dry-run', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getRecentMessages: (source?: string, limit = 25) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (source) params.set('source', source);
    return apiFetch<{ ok: boolean; count: number; envelopes: CanonicalEnvelope[] }>(
      `/v2/messages/recent?${params.toString()}`,
    );
  },

  getWebhooks: () => apiFetch<WebhooksListResponse>('/v2/webhooks'),
  setWebhookBotOptIn: (botId: string, optedIn: boolean, expectedRevision?: number) =>
    apiFetch<{
      ok: boolean;
      botId: string;
      optedIn: boolean;
      revisionId: number;
      webhookOptIn: TopologyWebhookOptInSummary;
    }>(`/v2/webhooks/${encodeURIComponent(botId)}/opt-in`, {
      method: 'PUT',
      body: JSON.stringify({
        optedIn,
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      }),
    }),
  updateWebhook: (
    webhookRef: string,
    payload: { url?: string; signingSecret?: string; botId?: string },
  ) =>
    apiFetch<{
      ok: boolean;
      botId: string;
      webhookRef?: string;
      webhook: MaskedWebhookItem | null;
    }>(
      `/v2/webhooks/${encodeURIComponent(webhookRef)}`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    ),
  testWebhook: (webhookRef: string) =>
    apiFetch<WebhookTestRecord & { botId: string; webhookRef?: string; botDisplayName?: string }>(
      `/v2/webhooks/${encodeURIComponent(webhookRef)}/test`,
      {
        method: 'POST',
      },
    ),

  getConfig: () => apiFetch<ConfigSnapshotResponse>('/v2/config'),
  updateConfig: (payload: {
    expectedRevision?: number;
    patch?: Record<string, unknown>;
    removeKeys?: string[];
    summary: string;
  }) =>
    apiFetch<{ ok: boolean; revision: ConfigRevision }>('/v2/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  getConfigRevisions: (limit = 30) =>
    apiFetch<{ ok: boolean; revisions: ConfigRevision[] }>(`/v2/config/revisions?limit=${limit}`),
  rollbackConfig: (payload: { targetRevisionId: number; expectedRevision?: number; summary?: string }) =>
    apiFetch<{ ok: boolean; revision: ConfigRevision }>('/v2/config/rollback', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  exportConfig: () => apiFetch<Record<string, unknown>>('/v2/config/export'),
  importConfig: (payload: unknown, expectedRevision?: number) =>
    apiFetch<{ ok: boolean; revision: ConfigRevision }>('/v2/config/import', {
      method: 'POST',
      body: JSON.stringify({ payload, expectedRevision }),
    }),

  getStoragePolicies: () =>
    apiFetch<{ ok: boolean; policies: StoragePolicyItem[]; stats: StorageStats }>(
      '/v2/storage/policies',
    ),
  updateStoragePolicy: (source: string, policy: StorageRetentionPolicy) =>
    apiFetch<{ ok: boolean; policy: StoragePolicyItem }>(
      `/v2/storage/policies/${encodeURIComponent(source)}`,
      {
        method: 'PUT',
        body: JSON.stringify(policy),
      },
    ),
  runStorageMaintenance: () =>
    apiFetch<{
      ok: boolean;
      result: {
        purgedEnvelopes: number;
        redactedMetadataOnlyEnvelopes: number;
        purgedDeliveryEvents: number;
        ftsOptimized: boolean;
        walCheckpointed: boolean;
      };
      stats: StorageStats;
    }>('/v2/storage/maintenance', {
      method: 'POST',
      body: JSON.stringify({ optimizeFts: true, walCheckpoint: true }),
    }),

  getSecrets: () => apiFetch<{ ok: boolean; secrets: SecretMetadata[] }>('/v2/secrets'),
  setSecret: (key: string, value: string) =>
    apiFetch<{ ok: boolean; secret: SecretMetadata }>(`/v2/secrets/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    }),

  getAuthProviders: () => apiFetch<AuthProvidersResponse>('/v2/auth/providers'),
  launchCleReauth: () =>
    apiFetch<{ ok: boolean; started: boolean; state: AuthProvidersResponse['providers']['cle']['reauth'] }>(
      '/v2/auth/cle/launch',
      { method: 'POST', body: JSON.stringify({}) },
    ),
  startGoogleOAuthReauth: (service: 'google_chat' | 'gmail') =>
    apiFetch<{
      ok: boolean;
      service: 'google_chat' | 'gmail';
      state: AuthProvidersResponse['providers']['google_chat']['reauth'];
    }>(`/v2/auth/google/${service}/reauth`, {
      method: 'POST',
      body: JSON.stringify({}),
    }),
  saveGoogleOAuthCredentials: (service: 'google_chat' | 'gmail', rawJson: unknown) =>
    apiFetch<{ ok: boolean; service: string; clientIdMasked: string }>(
      `/v2/auth/google/${service}/credentials`,
      {
        method: 'PUT',
        body: JSON.stringify(rawJson),
      },
    ),

  getMetrics: (hours = 24, pipeline?: string) => {
    const params = new URLSearchParams({ hours: String(hours) });
    if (pipeline) params.set('pipeline', pipeline);
    return apiFetch<{
      ok: boolean;
      hours: number;
      fromBucketHour: string;
      toBucketHour: string | null;
      metrics: MetricsHourlyRecord[];
      botDirectory?: Record<string, BotDirectoryEntry>;
    }>(`/v2/metrics?${params.toString()}`);
  },
  getAuditEvents: (opts: {
    source?: string;
    targetBotId?: string;
    eventType?: string;
    limit?: number;
  } = {}) => {
    const params = new URLSearchParams({ limit: String(opts.limit ?? 200) });
    if (opts.source) params.set('source', opts.source);
    if (opts.targetBotId) params.set('targetBotId', opts.targetBotId);
    if (opts.eventType) params.set('eventType', opts.eventType);
    return apiFetch<{
      ok: boolean;
      count: number;
      events: DeliveryEventRecord[];
      botDirectory?: Record<string, BotDirectoryEntry>;
    }>(
      `/v2/audit-events?${params.toString()}`,
    );
  },

  getReviewStatus: (botId?: string) => {
    const qs = botId ? `?botId=${encodeURIComponent(botId)}` : '';
    return apiFetch<{
      ok: boolean;
      config: ReviewConfig;
      windowCheck: ReviewWindowCheck;
      botDirectory: Record<string, BotDirectoryEntry>;
      bots: ReviewBotStatusSummary[];
    }>(`/v2/review/status${qs}`);
  },

  getReviewCursors: (opts: {
    botId?: string;
    platform?: string;
    status?: string;
    onlyPending?: boolean;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}) => {
    const params = new URLSearchParams();
    if (opts.botId) params.set('botId', opts.botId);
    if (opts.platform) params.set('platform', opts.platform);
    if (opts.status) params.set('status', opts.status);
    if (opts.onlyPending) params.set('onlyPending', '1');
    if (opts.search) params.set('search', opts.search);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts.offset !== undefined) params.set('offset', String(opts.offset));
    return apiFetch<{ ok: boolean; total: number; cursors: ReviewCursorRecord[] }>(
      `/v2/review/cursors?${params.toString()}`,
    );
  },

  getReviewBatches: (opts: { botId?: string; status?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.botId) params.set('botId', opts.botId);
    if (opts.status) params.set('status', opts.status);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    return apiFetch<{ ok: boolean; total: number; batches: ReviewBatchRecord[] }>(
      `/v2/review/batches?${params.toString()}`,
    );
  },

  getReviewBatchDetail: (batchId: string) =>
    apiFetch<{ ok: boolean; batch: ReviewBatchRecord; items: ReviewBatchItemRecord[] }>(
      `/v2/review/batches/${encodeURIComponent(batchId)}`,
    ),

  bootstrapReview: (opts: {
    botIds?: string[];
    cutoffIso?: string;
    overwriteExisting?: boolean;
  } = {}) =>
    apiFetch<{
      ok: boolean;
      result: {
        cutoffIso: string;
        bootstrapRowid: number;
        botsInitialized: Array<{ botId: string; bootstrapRowid: number; bootstrapAt: string }>;
      };
    }>('/v2/review/bootstrap', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  resetReviewCursors: (opts: {
    botId: string;
    conversationKey?: string;
    sinceIso: string;
  }) =>
    apiFetch<{
      ok: boolean;
      result: {
        botId: string;
        conversationKey: string | null;
        sinceIso: string;
        targetRowid: number;
        affectedCursors: number;
      };
    }>('/v2/review/reset', {
      method: 'POST',
      body: JSON.stringify(opts),
    }),

  getReviewConfig: () =>
    apiFetch<{
      ok: boolean;
      revisionId: number;
      config: ReviewConfig;
      isDefault: boolean;
      botDirectory: Record<string, BotDirectoryEntry>;
      routingDerivedBotIds: string[];
    }>('/v2/review/config'),

  updateReviewConfig: (payload: {
    config: ReviewConfig;
    expectedRevision?: number;
    summary?: string;
  }) =>
    apiFetch<{
      ok: boolean;
      revisionId: number;
      config: ReviewConfig;
      isDefault: boolean;
    }>('/v2/review/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  getReviewCrawlPolicy: (opts: { platform?: string; query?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.platform) params.set('platform', opts.platform);
    if (opts.query) params.set('query', opts.query);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    return apiFetch<{
      ok: boolean;
      spaces: ReviewCrawlPolicySpace[];
      conversations: ReviewCrawlPolicyConversation[];
    }>(`/v2/review/crawl-policy?${params.toString()}`);
  },

  updateReviewCrawlPolicy: (
    payload:
      | { targetType: 'space'; platform: string; spaceId: string; policy: 'default' | 'priority' | 'excluded' }
      | { targetType: 'conversation'; conversationKey: string; policy: 'default' | 'priority' | 'excluded' },
  ) =>
    apiFetch<{ ok: boolean }>('/v2/review/crawl-policy', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
};
