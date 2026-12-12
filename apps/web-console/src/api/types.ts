import type {
  BotDirectoryEntry,
  CanonicalEnvelope,
  DebounceWindowState,
  HandlingStatus,
  RoutingDecision,
  RoutingTable,
  SourceManifest,
  StorageRetentionPolicy,
  ThinTriggerPayload,
} from '@orca-social-bridge/domain';

export interface AuthStatusResponse {
  ok: boolean;
  authenticated: boolean;
  method: 'bearer' | 'session' | 'ticket' | 'token' | 'passkey' | 'none';
  authMethod?: 'token' | 'ticket' | 'passkey';
  expiresAt?: string;
  passkeySupportedHost?: boolean;
  rpId?: string | null;
  passkeyAvailable?: boolean;
  passkeyCountForHost?: number;
  suggestedLocalUrl?: string;
}

export interface PasskeyItem {
  id: string;
  label: string;
  rpId: string;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
  isCurrentHost: boolean;
}

export type ExtensionStage = 'disconnected' | 'no_target_tab' | 'cdp_detached' | 'gateway_ready';

export type ExtensionConnectionHealth = 'connected' | 'degraded' | 'disconnected';

export interface ExtensionLiveStatus {
  stage: ExtensionStage;
  connectionStatus?: ExtensionConnectionHealth;
  connected?: boolean;
  degraded?: boolean;
  stale: boolean;
  degradedThresholdMs?: number;
  stalenessThresholdMs?: number;
  lastHeartbeatAt: string | null;
  lastHeartbeatAgeMs: number | null;
  extensionVersion: string | null;
  autoAttachEnabled: boolean;
  tabsCount: number;
  targetTabCount?: number;
  attachedTabId?: number | null;
  cdpAttachedCount: number;
  gatewayReadyCount: number;
  decodeErrors: number;
  queueDepth: number;
  lastCdpFrameAt?: string | null;
  sentEventsCount?: number;
  lastError?: string | null;
  detachReason?: string | null;
  tabs: Array<{
    tabId: number;
    url?: string;
    cdpAttached: boolean;
    gatewayReady: boolean;
    guildCount?: number;
  }>;
}

export interface PollerRuntimeState {
  source: string;
  displayName: string;
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  cooldownMs: number;
  lastPolledAt: string | null;
  nextPollAt: string | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  authStatus: 'ok' | 'mfa_required' | 'auth_failed' | 'auth_required' | 'disabled' | 'unknown';
  healthDetail?: Record<string, unknown>;
}

export interface McpClientTelemetryRecord {
  botId: string;
  totalCalls: number;
  totalErrors: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
  lastCalledAt: string;
  lastMethod: string;
  tools: Record<
    string,
    {
      calls: number;
      errors: number;
      sumLatencyMs: number;
      lastCalledAt: string;
    }
  >;
}

export interface TopologyWebhookOptInSummary {
  explicit: boolean;
  optInBotIds: string[];
}

export interface TopologyResponse {
  ok: boolean;
  inspectedAt: string;
  cached: boolean;
  nodes: Array<{
    id: string;
    kind: 'source' | 'router' | 'bot' | 'mcp_server' | 'skill' | 'daemon';
    label: string;
    status: string;
    meta: Record<string, unknown>;
  }>;
  edges: Array<{
    from: string;
    to: string;
    kind: 'ingests' | 'routes_to' | 'delivers_webhook' | 'queries_mcp' | 'uses_skill';
    label?: string;
  }>;
  warnings: Array<{
    code: string;
    severity: 'info' | 'warning' | 'error';
    message: string;
    entityId?: string;
  }>;
  webhookOptIn?: TopologyWebhookOptInSummary;
  botDirectory?: Record<string, BotDirectoryEntry>;
  extension: ExtensionLiveStatus | null;
  pollers: PollerRuntimeState[];
  mcpClients: McpClientTelemetryRecord[];
  orca: {
    available: boolean;
    bots: Array<{ id?: string; name: string; status?: string }>;
    automations: Array<{
      id: string;
      name?: string;
      botId?: string;
      bot?: string;
      enabled: boolean;
      triggerType?: string;
    }>;
    webhooksByBot: Record<
      string,
      Array<{
        id?: string;
        botId?: string;
        bot: string;
        automationId?: string;
        name?: string;
        enabled?: boolean;
        target?: string;
      }>
    >;
    toolsByBot: Record<
      string,
      { botId?: string; bot: string; own: string[]; inherited: string[]; problems: string[] }
    >;
  };
  agent: {
    mcpServers: Array<{
      name: string;
      transport: 'stdio' | 'http' | 'sse' | 'unknown';
      urlDisplay: string | null;
      command: string | null;
      disabledTools: string[];
      disabled: boolean;
    }>;
    skills: Array<{
      plugin: string;
      name: string;
      description: string;
    }>;
  };
}

export type OutboxBatchStatus = 'pending' | 'delivering' | 'delivered' | 'dead_letter' | 'canceled';

export interface OutboxBatchRecord {
  batchId: string;
  source: string;
  conversationKey: string;
  targetBotId: string;
  webhookRef: string;
  status: OutboxBatchStatus;
  handlingStatus: HandlingStatus;
  windowState: DebounceWindowState;
  firstSeenAt: string;
  dueAt: string;
  maxWaitAt: string | null;
  attempts: number;
  lastError: string | null;
  updatedAt: string;
}

export interface OutboxListResponse {
  ok: boolean;
  batches: OutboxBatchRecord[];
  counts: Record<OutboxBatchStatus, number>;
  botDirectory?: Record<string, BotDirectoryEntry>;
}

export interface ObservedEntitiesPayload {
  spaces: Array<{ source: string; id: string; name: string | null }>;
  channels: Array<{ source: string; spaceId: string | null; id: string; name: string | null }>;
  roles: Array<{ source: string; guildId: string; id: string; name: string }>;
  cleCourses: Array<{
    courseId: string;
    courseCode: string | null;
    title: string;
    termId: string | null;
    termName: string | null;
  }>;
  tags: string[];
}

export interface ManifestsResponse {
  ok: boolean;
  manifests: SourceManifest[];
  observedEntities: ObservedEntitiesPayload;
}

export interface RoutingRulesResponse {
  ok: boolean;
  revisionId: number;
  routingTable: RoutingTable;
  botDirectory?: Record<string, BotDirectoryEntry>;
}

export interface DryRunResponse {
  ok: boolean;
  envelope: CanonicalEnvelope;
  decision: RoutingDecision;
  matchedRule: { id: string; name: string } | null;
  targetBotId: string | null;
  debouncePolicy: {
    slidingWindowMs: number;
    maxWaitMs: number;
    immediate?: boolean;
    startupGraceMs?: number;
  } | null;
  evaluationTrace: RoutingDecision['evaluations'];
  previewPayload: ThinTriggerPayload | null;
}

export interface WebhookTestRecord {
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  error?: string;
  testedAt: string;
}

export interface MaskedWebhookItem {
  botId: string;
  botDisplayName?: string;
  webhookRef: string;
  hookId?: string;
  automationId?: string;
  label?: string;
  optedIn?: boolean;
  urlConfigured: boolean;
  maskedUrl: string | null;
  secretConfigured: boolean;
  maskedSecret: string | null;
  updatedAt: string | null;
  lastTestResult: WebhookTestRecord | null;
  referencedByBots?: string[];
}

export interface WebhooksListResponse {
  ok: boolean;
  webhooks: MaskedWebhookItem[];
  optIn?: TopologyWebhookOptInSummary;
  botDirectory?: Record<string, BotDirectoryEntry>;
}

export interface ConfigSnapshotResponse {
  ok: boolean;
  revisionId: number;
  entries: Record<string, unknown>;
}

export interface ConfigRevision {
  revisionId: number;
  changedAt: string;
  summary: string;
  snapshot: Record<string, unknown>;
}

export interface SecretMetadata {
  key: string;
  configured: boolean;
  maskedValue: string | null;
  updatedAt: string | null;
}

export interface StoragePolicyItem {
  source: string;
  displayName: string;
  policy: StorageRetentionPolicy;
  isDefault: boolean;
  updatedAt: string | null;
}

export interface StorageStats {
  dbSizeBytes: number;
  walSizeBytes: number;
  envelopeCount: number;
  messageCount: number;
  ftsEnabled: boolean;
  deliveryEventCount: number;
}

export interface AuthProvidersResponse {
  ok: boolean;
  uptimeSec?: number;
  providers: {
    bridgeToken: {
      configured: boolean;
      source: 'vault' | 'env' | 'ephemeral';
    };
    google_chat: {
      enabled: boolean;
      tokenConfigured: boolean;
      clientCredentialsConfigured: boolean;
      ownerEmail: string | null;
      expiresAt: string | null;
      updatedAt: string | null;
      reauth: {
        status: 'idle' | 'running' | 'awaiting_callback' | 'succeeded' | 'failed';
        startedAt: string | null;
        finishedAt: string | null;
        authUrl: string | null;
        error: string | null;
      };
    };
    gmail: {
      enabled: boolean;
      tokenConfigured: boolean;
      clientCredentialsConfigured: boolean;
      ownerEmail: string | null;
      expiresAt: string | null;
      updatedAt: string | null;
      reauth: {
        status: 'idle' | 'running' | 'awaiting_callback' | 'succeeded' | 'failed';
        startedAt: string | null;
        finishedAt: string | null;
        authUrl: string | null;
        error: string | null;
      };
    };
    cle: {
      enabled: boolean;
      authState: 'ok' | 'mfa_required' | 'auth_failed';
      mfaRemainingDaysEstimate: number | null;
      lastReauthAt: string | null;
      authStateUpdatedAt: string | null;
      browserAvailable: boolean;
      displayAvailable: boolean;
      reauth: {
        status: 'idle' | 'running' | 'awaiting_callback' | 'succeeded' | 'failed';
        startedAt: string | null;
        finishedAt: string | null;
        authUrl: string | null;
        error: string | null;
      };
    };
  };
}

export interface MetricsHourlyRecord {
  bucketHour: string;
  pipeline: string;
  metric: string;
  targetBotId: string;
  count: number;
  sumLatencyMs: number;
}

export interface DeliveryEventRecord {
  eventId: string;
  batchId: string | null;
  source: string;
  conversationKey: string | null;
  targetBotId: string | null;
  eventType: string;
  status: 'ok' | 'skipped' | 'error';
  latencyMs: number | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface ReviewWindowCheck {
  allowed: boolean;
  reason: 'window_disabled' | 'temporary_unlock' | 'within_jst_window' | 'outside_jst_window';
  currentJstHHMM: string;
  windowLabel: string;
  temporaryUnlockUntil: string | null;
}

export interface ReviewBatchRecord {
  batchId: string;
  botId: string;
  status: 'in_progress' | 'committed' | 'aborted' | 'expired';
  snapshotMaxRowid: number;
  startedAt: string;
  expiresAt: string;
  committedAt: string | null;
  totalConversations: number;
  tier1Count: number;
  tier2Count: number;
  tier3SkippedCount: number;
  cleAssignmentsCount: number;
  summary: Record<string, unknown>;
  updatedAt: string;
}

export interface ReviewBatchItemRecord {
  batchId: string;
  conversationKey: string;
  platform: string;
  tier: 'tier1' | 'tier2' | 'tier3';
  fromRowid: number;
  toRowid: number;
  messageCount: number;
  fromEffectiveTs: string | null;
  toEffectiveTs: string | null;
  deliveredInline: boolean;
  viewedDetail: boolean;
  hasUnreadPages: boolean;
  commitStatus: 'pending' | 'reviewed' | 'skipped' | 'tier3_auto_skipped' | 'deferred';
  skipReason: string | null;
  triageReason: string;
  updatedAt: string;
  spaceName?: string | null;
  channelName?: string | null;
}

export interface ReviewBotStatusSummary {
  botId: string;
  botDisplayName: string;
  role: 'domain' | 'inbox_catchall';
  bootstrapRowid: number;
  bootstrapAt: string;
  lastSuccessfulBatchId: string | null;
  lastSuccessfulAt: string | null;
  lastCleAssignmentsSyncAt: string | null;
  pendingTier1Count: number;
  pendingTier2Count: number;
  pendingTier3Count: number;
  pendingMessagesCount: number;
  pendingByPlatform: Record<string, number>;
  oldestPendingEffectiveTs: string | null;
  isStale24h: boolean;
  activeBatch: ReviewBatchRecord | null;
  lastBatch: ReviewBatchRecord | null;
}

export interface ReviewConfig {
  version: 1;
  enabled: boolean;
  allowedBotIds: string[];
  scheduleWindowJst: {
    enabled: boolean;
    startMinutesJst: number;
    endMinutesJst: number;
    temporaryUnlockUntil?: string | null;
  };
  maxTier1InlineMessagesDefault: number;
  tier2MaxDigestCharsPerConv: number;
  tier2MaxPreviewMessages: number;
  suspiciousBulkSkipThreshold: number;
  blockSuspiciousBulkSkip: boolean;
  batchTtlMinutes: number;
  staleAlertHours: number;
  botScopes: Record<string, unknown>;
}

export interface ReviewCursorRecord {
  botId: string;
  conversationKey: string;
  platform: string;
  lastReviewedRowid: number;
  lastReviewedCapturedAt: string | null;
  lastReviewedEffectiveTs: string | null;
  lastReviewedMessageId: string | null;
  lastBatchId: string | null;
  lastStatus: string;
  skipReason: string | null;
  reviewedAt: string;
  updatedAt: string;
  scope?: string;
  spaceId?: string | null;
  spaceName?: string | null;
  channelName?: string | null;
  effectiveCrawlPolicy?: 'default' | 'priority' | 'excluded';
  pendingCount?: number;
  oldestPendingEffectiveTs?: string | null;
}

export interface ReviewCrawlPolicySpace {
  platform: string;
  spaceId: string;
  name: string;
  crawlPolicy: 'default' | 'priority' | 'excluded';
  updatedAt: string;
}

export interface ReviewCrawlPolicyConversation {
  conversationKey: string;
  platform: string;
  scope: string;
  spaceId: string | null;
  spaceName: string | null;
  channelId: string | null;
  channelName: string | null;
  crawlPolicy: 'default' | 'priority' | 'excluded';
  lastCapturedAt: string;
}
