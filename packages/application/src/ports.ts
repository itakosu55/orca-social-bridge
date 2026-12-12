import type {
  CanonicalEnvelope,
  DebounceWindowState,
  HandlingStatus,
  SourceManifest,
  SourceType,
  ThinTriggerContextItem,
  ThinTriggerPayload,
} from '@orca-social-bridge/domain';

export interface ClockPort {
  nowMs(): number;
}

export interface IdGeneratorPort {
  nextId(): string;
}

export interface SourceHealthSnapshot {
  source: SourceType;
  status: 'healthy' | 'degraded' | 'auth_required' | 'disabled';
  lastEventAt: string | null;
  lastPollAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  detail?: Record<string, unknown>;
}

export interface SourceAdapterPort {
  readonly manifest: SourceManifest;
  getHealth(): Promise<SourceHealthSnapshot> | SourceHealthSnapshot;
}

export interface PushSourceAdapterPort extends SourceAdapterPort {
  normalizePushEvent(rawPayload: unknown): Promise<CanonicalEnvelope[]> | CanonicalEnvelope[];
}

export interface PollResult {
  envelopes: CanonicalEnvelope[];
  nextCursor: Record<string, unknown>;
  fetchedCount?: number;
}

export interface PollableSourceAdapterPort extends SourceAdapterPort {
  poll(cursor: Record<string, unknown>): Promise<PollResult>;
}

export interface PollerCursorRecord {
  source: SourceType;
  cursor: Record<string, unknown>;
  lastPolledAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  updatedAt: string;
}

export interface PollerCursorRepositoryPort {
  getCursor(source: SourceType): Promise<PollerCursorRecord | null> | PollerCursorRecord | null;
  saveCursor(record: PollerCursorRecord): Promise<void> | void;
}

export interface CommunicationRepositoryPort {
  saveEnvelope(envelope: CanonicalEnvelope): Promise<{ inserted: boolean }> | { inserted: boolean };
  getEnvelopeByItemKey(
    source: SourceType,
    itemKey: string,
  ): Promise<CanonicalEnvelope | null> | CanonicalEnvelope | null;
  getRecentContext(
    conversationKey: string,
    limit: number,
  ): Promise<ThinTriggerContextItem[]> | ThinTriggerContextItem[];
  listEnvelopes(options?: {
    source?: SourceType;
    conversationKey?: string;
    limit?: number;
  }): Promise<CanonicalEnvelope[]> | CanonicalEnvelope[];
}

export type OutboxBatchStatus = 'pending' | 'delivering' | 'delivered' | 'dead_letter' | 'canceled';

export interface OutboxBatchRecord {
  batchId: string;
  source: SourceType;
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

export interface OutboxRepositoryPort {
  getBatchById(batchId: string): Promise<OutboxBatchRecord | null> | OutboxBatchRecord | null;
  findOpenBatchByConversation(
    conversationKey: string,
    targetBotId: string,
  ): Promise<OutboxBatchRecord | null> | OutboxBatchRecord | null;
  findOpenBatchesByConversation(
    conversationKey: string,
  ): Promise<OutboxBatchRecord[]> | OutboxBatchRecord[];
  listDueBatches(nowMs: number, limit?: number): Promise<OutboxBatchRecord[]> | OutboxBatchRecord[];
  listBatchesByStatus(
    status: OutboxBatchStatus,
    limit?: number,
  ): Promise<OutboxBatchRecord[]> | OutboxBatchRecord[];
  saveBatch(batch: OutboxBatchRecord): Promise<void> | void;
  claimBatchForDelivery(batchId: string, nowMs: number): Promise<OutboxBatchRecord | null> | OutboxBatchRecord | null;
}

export interface ConfigRevision {
  revisionId: number;
  changedAt: string;
  summary: string;
  snapshot: Record<string, unknown>;
}

export interface ConfigSnapshot {
  revisionId: number;
  entries: Record<string, unknown>;
}

export interface CommitConfigInput {
  expectedRevision?: number;
  entries: Record<string, unknown>;
  summary: string;
  changedAt: string;
}

export interface ConfigRepositoryPort {
  getEntry<T = unknown>(key: string): Promise<T | null> | T | null;
  getSnapshot(): Promise<ConfigSnapshot> | ConfigSnapshot;
  commitSnapshot(input: CommitConfigInput): Promise<ConfigRevision> | ConfigRevision;
  listRevisions(limit?: number): Promise<ConfigRevision[]> | ConfigRevision[];
  getRevision(revisionId: number): Promise<ConfigRevision | null> | ConfigRevision | null;
}

export interface SecretMetadata {
  key: string;
  configured: boolean;
  maskedValue: string | null;
  updatedAt: string | null;
}

export interface WebhookTargetCredentials {
  url: string;
  signingSecret?: string;
}

export interface SecretVaultPort {
  getSecret(key: string): Promise<string | null> | string | null;
  setSecret(key: string, value: string): Promise<SecretMetadata> | SecretMetadata;
  deleteSecret(key: string): Promise<boolean> | boolean;
  listMetadata(): Promise<SecretMetadata[]> | SecretMetadata[];
  resolveWebhookTarget(
    webhookRef: string,
  ): Promise<WebhookTargetCredentials | null> | WebhookTargetCredentials | null;
}

export interface WebhookDeliverRequest {
  batchId: string;
  webhookRef: string;
  url: string;
  signingSecret?: string;
  payload: ThinTriggerPayload;
  idempotencyKey: string;
}

export interface WebhookDeliverResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
  responseDetail?: string;
  retryable?: boolean;
  latencyMs?: number;
}

export interface WebhookSinkPort {
  deliver(request: WebhookDeliverRequest): Promise<WebhookDeliverResult>;
}

export type DeliveryEventType =
  | 'ingested'
  | 'filtered_drop'
  | 'store_only'
  | 'enqueued'
  | 'delivered'
  | 'retry_scheduled'
  | 'dead_lettered'
  | 'replayed'
  | 'canceled'
  | 'poll_success'
  | 'poll_error'
  | 'review_batch_committed'
  | 'review_batch_expired'
  | 'review_cursor_reset'
  | 'review_suspicious_bulk_skip';

export interface DeliveryEventRecord {
  eventId: string;
  batchId: string | null;
  source: SourceType;
  conversationKey: string | null;
  targetBotId: string | null;
  eventType: DeliveryEventType;
  status: 'ok' | 'skipped' | 'error';
  latencyMs: number | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface MetricsIncrementInput {
  bucketHour: string;
  pipeline: string;
  metric: string;
  targetBotId?: string;
  countDelta?: number;
  sumLatencyMsDelta?: number;
}

export interface MetricsHourlyRecord {
  bucketHour: string;
  pipeline: string;
  metric: string;
  targetBotId: string;
  count: number;
  sumLatencyMs: number;
}

export interface TelemetryRepositoryPort {
  recordEvent(event: DeliveryEventRecord): Promise<void> | void;
  incrementMetric(input: MetricsIncrementInput): Promise<void> | void;
  listEvents(options?: {
    source?: SourceType;
    targetBotId?: string;
    eventType?: DeliveryEventType;
    limit?: number;
  }): Promise<DeliveryEventRecord[]> | DeliveryEventRecord[];
  queryMetrics(options?: {
    pipeline?: string;
    metric?: string;
    fromBucketHour?: string;
    toBucketHour?: string;
  }): Promise<MetricsHourlyRecord[]> | MetricsHourlyRecord[];
}

export interface TopologySummary {
  sources: SourceHealthSnapshot[];
  rulesCount: number;
  targetBots: string[];
}

export interface TopologyInspectorPort {
  inspect(): Promise<TopologySummary> | TopologySummary;
}

export type SourceSyncRequestedEvent = {
  type: 'source.sync_requested';
  targetSource: SourceType;
  reason: string;
  source?: SourceType;
  payload?: Record<string, unknown>;
};

export type DomainEvent =
  | { type: 'envelope.ingested'; source: SourceType; itemKey: string; conversationKey: string; occurredAt: string }
  | { type: 'outbox.enqueued'; batchId: string; source: SourceType; conversationKey: string; targetBotId: string }
  | { type: 'outbox.delivered'; batchId: string; source: SourceType; targetBotId: string; latencyMs: number }
  | { type: 'outbox.dead_lettered'; batchId: string; source: SourceType; targetBotId: string; error: string }
  | { type: 'outbox.replayed'; batchId: string; source: SourceType; targetBotId: string }
  | { type: 'config.updated'; revisionId: number; summary: string }
  | { type: 'poll.completed'; source: SourceType; ingestedCount: number }
  | { type: 'poll.failed'; source: SourceType; error: string; consecutiveFailures: number }
  | { type: 'review.batch_started'; batchId: string; botId: string; totalConversations: number }
  | {
      type: 'review.batch_committed';
      batchId: string;
      botId: string;
      reviewedCount: number;
      skippedCount: number;
      deferredCount: number;
    }
  | { type: 'review.batch_expired'; batchId: string; botId: string }
  | { type: 'review.cursor_reset'; botId: string; conversationKey: string | null; targetRowid: number }
  | { type: 'review.suspicious_bulk_skip'; batchId: string; botId: string; error: string }
  | SourceSyncRequestedEvent;

export interface DomainEventBusPort {
  publish(event: DomainEvent): Promise<void> | void;
  subscribe(handler: (event: DomainEvent) => Promise<void> | void): () => void;
}
