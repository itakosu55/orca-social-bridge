import { describe, expect, it } from 'vitest';
import {
  CounterIdGenerator,
  describeSafeWebhookTarget,
  EvaluateRoutingDryRunUseCase,
  FlushDueOutboxUseCase,
  InMemoryDomainEventBus,
  IngestEnvelopeUseCase,
  ManageConfigUseCase,
  OptimisticConcurrencyError,
  ReconcileOutboxRoutingUseCase,
  ReplayOutboxBatchUseCase,
  RunScheduledPollUseCase,
  SecretLeakageError,
  UuidIdGenerator,
  type ClockPort,
  type ConfigRepositoryPort,
  type ConfigRevision,
  type ConfigSnapshot,
  type DeliveryEventRecord,
  type MetricsHourlyRecord,
  type MetricsIncrementInput,
  type OutboxBatchRecord,
  type OutboxBatchStatus,
  type OutboxRepositoryPort,
  type PollableSourceAdapterPort,
  type PollerCursorRecord,
  type PollerCursorRepositoryPort,
  type SecretMetadata,
  type SecretVaultPort,
  type TelemetryRepositoryPort,
  type WebhookDeliverRequest,
  type WebhookDeliverResult,
  type WebhookSinkPort,
  type CommunicationRepositoryPort,
} from '@orca-social-bridge/application';
import {
  DebounceWindow,
  parseRoutingTable,
  WEBHOOK_BOTS_CONFIG_KEY,
  type CanonicalEnvelope,
  type RoutingTable,
  type SourceType,
  type ThinTriggerContextItem,
} from '@orca-social-bridge/domain';

class MutableClock implements ClockPort {
  constructor(public currentMs: number) {}
  nowMs(): number {
    return this.currentMs;
  }
}

class MemoryCommunicationRepo implements CommunicationRepositoryPort {
  private readonly items = new Map<string, CanonicalEnvelope>();

  saveEnvelope(envelope: CanonicalEnvelope): { inserted: boolean } {
    const key = `${envelope.source}:${envelope.itemKey}`;
    if (this.items.has(key)) return { inserted: false };
    this.items.set(key, structuredClone(envelope));
    return { inserted: true };
  }

  getEnvelopeByItemKey(source: SourceType, itemKey: string): CanonicalEnvelope | null {
    return this.items.get(`${source}:${itemKey}`) ?? null;
  }

  getRecentContext(conversationKey: string, limit: number): ThinTriggerContextItem[] {
    return [...this.items.values()]
      .filter((e) => e.conversationKey === conversationKey)
      .slice(-limit)
      .map((e) => ({
        itemKey: e.itemKey,
        authorName: e.sender.displayName,
        isOwner: e.sender.kind === 'owner',
        text: e.content.resolvedText ?? e.content.normalizedText ?? e.content.rawText,
        occurredAt: e.timestamps.occurredAt,
      }));
  }

  listEnvelopes(): CanonicalEnvelope[] {
    return [...this.items.values()];
  }
}

class MemoryOutboxRepo implements OutboxRepositoryPort {
  private readonly batches = new Map<string, OutboxBatchRecord>();

  getBatchById(batchId: string): OutboxBatchRecord | null {
    return this.batches.get(batchId) ?? null;
  }

  findOpenBatchByConversation(conversationKey: string, targetBotId: string): OutboxBatchRecord | null {
    for (const b of this.batches.values()) {
      if (b.conversationKey === conversationKey && b.targetBotId === targetBotId && b.status === 'pending') {
        return b;
      }
    }
    return null;
  }

  findOpenBatchesByConversation(conversationKey: string): OutboxBatchRecord[] {
    return [...this.batches.values()].filter(
      (b) => b.conversationKey === conversationKey && b.status === 'pending',
    );
  }

  listDueBatches(nowMs: number, limit = 50): OutboxBatchRecord[] {
    const nowIso = new Date(nowMs).toISOString();
    return [...this.batches.values()]
      .filter((b) => b.status === 'pending' && b.dueAt <= nowIso)
      .slice(0, limit);
  }

  listBatchesByStatus(status: OutboxBatchStatus): OutboxBatchRecord[] {
    return [...this.batches.values()].filter((b) => b.status === status);
  }

  saveBatch(batch: OutboxBatchRecord): void {
    this.batches.set(batch.batchId, structuredClone(batch));
  }

  claimBatchForDelivery(batchId: string, nowMs: number): OutboxBatchRecord | null {
    const b = this.batches.get(batchId);
    if (!b || b.status !== 'pending') return null;
    const claimed = { ...structuredClone(b), status: 'delivering' as const, updatedAt: new Date(nowMs).toISOString() };
    this.batches.set(batchId, claimed);
    return claimed;
  }
}

class MemoryConfigRepo implements ConfigRepositoryPort {
  private revisions: ConfigRevision[] = [];
  private current: Record<string, unknown> = {};

  getEntry<T = unknown>(key: string): T | null {
    return (this.current[key] as T) ?? null;
  }

  getSnapshot(): ConfigSnapshot {
    return {
      revisionId: this.revisions.length,
      entries: structuredClone(this.current),
    };
  }

  commitSnapshot(input: {
    expectedRevision?: number;
    entries: Record<string, unknown>;
    summary: string;
    changedAt: string;
  }): ConfigRevision {
    const actualRev = this.revisions.length;
    if (input.expectedRevision !== undefined && input.expectedRevision !== actualRev) {
      throw new OptimisticConcurrencyError(input.expectedRevision, actualRev);
    }
    const rev: ConfigRevision = {
      revisionId: actualRev + 1,
      changedAt: input.changedAt,
      summary: input.summary,
      snapshot: structuredClone(input.entries),
    };
    this.revisions.push(rev);
    this.current = structuredClone(input.entries);
    return rev;
  }

  listRevisions(limit = 50): ConfigRevision[] {
    return [...this.revisions].reverse().slice(0, limit);
  }

  getRevision(revisionId: number): ConfigRevision | null {
    return this.revisions.find((r) => r.revisionId === revisionId) ?? null;
  }
}

class MemoryTelemetryRepo implements TelemetryRepositoryPort {
  events: DeliveryEventRecord[] = [];
  metrics = new Map<string, MetricsHourlyRecord>();

  recordEvent(event: DeliveryEventRecord): void {
    this.events.push(event);
  }

  incrementMetric(input: MetricsIncrementInput): void {
    const targetBotId = input.targetBotId ?? '';
    const k = `${input.bucketHour}|${input.pipeline}|${input.metric}|${targetBotId}`;
    const prev = this.metrics.get(k) ?? {
      bucketHour: input.bucketHour,
      pipeline: input.pipeline,
      metric: input.metric,
      targetBotId,
      count: 0,
      sumLatencyMs: 0,
    };
    prev.count += input.countDelta ?? 1;
    prev.sumLatencyMs += input.sumLatencyMsDelta ?? 0;
    this.metrics.set(k, prev);
  }

  listEvents(): DeliveryEventRecord[] {
    return [...this.events];
  }

  queryMetrics(): MetricsHourlyRecord[] {
    return [...this.metrics.values()];
  }
}

class MemorySecretVault implements SecretVaultPort {
  private readonly secrets = new Map<string, string>();

  getSecret(key: string): string | null {
    return this.secrets.get(key) ?? null;
  }

  setSecret(key: string, value: string): SecretMetadata {
    this.secrets.set(key, value);
    return { key, configured: true, maskedValue: '****', updatedAt: new Date(0).toISOString() };
  }

  deleteSecret(key: string): boolean {
    return this.secrets.delete(key);
  }

  listMetadata(): SecretMetadata[] {
    return [...this.secrets.keys()].map((key) => ({
      key,
      configured: true,
      maskedValue: '****',
      updatedAt: new Date(0).toISOString(),
    }));
  }

  resolveWebhookTarget(webhookRef: string) {
    const url = this.secrets.get(`webhook.${webhookRef}.url`);
    if (!url) return null;
    const signingSecret = this.secrets.get(`webhook.${webhookRef}.secret`);
    return { url, ...(signingSecret ? { signingSecret } : {}) };
  }
}

function makeSampleEnvelope(itemKey: string, overrides: Partial<CanonicalEnvelope> = {}): CanonicalEnvelope {
  return {
    source: 'google_chat',
    itemKey,
    conversationKey: 'google_chat:space_1:thread_1',
    scope: 'room',
    containers: [{ kind: 'space', id: 'space_1', name: 'Operations' }],
    sender: {
      id: 'user-1',
      displayName: 'Alice',
      address: 'alice@example.com',
      domain: 'example.com',
      kind: 'human',
    },
    tags: [],
    signals: ['direct_mention'],
    content: {
      rawText: `Message ${itemKey}`,
      normalizedText: `Message ${itemKey}`,
      attachments: [],
    },
    traits: {},
    timestamps: {
      occurredAt: '2026-12-09T04:00:00.000Z',
      capturedAt: '2026-12-09T04:00:01.000Z',
    },
    ...overrides,
  };
}

describe('packages/application: Ingest, DryRun, Outbox Flush/Retry/DLQ/Replay', () => {
  const routingTable: RoutingTable = {
    version: 1,
    defaultAction: { type: 'store_only', reason: 'default' },
    rules: [
      {
        id: 'drop-spam',
        name: 'Drop spam',
        priority: 100,
        enabled: true,
        when: { op: 'in', field: 'tags', value: ['spam'] },
        action: { type: 'drop', reason: 'spam_tag' },
      },
      {
        id: 'route-inbox',
        name: 'Route mentions to inbox-router',
        priority: 50,
        enabled: true,
        when: { op: 'in', field: 'signals', value: ['direct_mention', 'direct_message'] },
        action: {
          type: 'deliver',
          targetBotId: 'inbox-router',
          webhookRef: 'inbox-router',
          debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
          deliverHandled: true,
        },
      },
    ],
  };

  it('ingests, deduplicates, runs dry-run preview, retries with backoff, moves to DLQ, and replays', async () => {
    const t0 = Date.parse('2026-12-09T04:00:00.000Z');
    const clock = new MutableClock(t0);
    const commRepo = new MemoryCommunicationRepo();
    const outboxRepo = new MemoryOutboxRepo();
    const configRepo = new MemoryConfigRepo();
    const telemetryRepo = new MemoryTelemetryRepo();
    const secretVault = new MemorySecretVault();
    const eventBus = new InMemoryDomainEventBus();
    const ids = new CounterIdGenerator('evt');

    const observedEvents: string[] = [];
    eventBus.subscribe((e) => {
      observedEvents.push(e.type);
    });

    secretVault.setSecret('webhook.inbox-router.url', 'https://127.0.0.1:9999/webhook');
    secretVault.setSecret('webhook.inbox-router.secret', 'whsec_dGVzdHNlY3JldGtleQ==');

    const manageConfig = new ManageConfigUseCase({ configRepo, clock, eventBus });
    await manageConfig.updateConfig({
      patch: { 'routing.table': routingTable },
      summary: 'Set initial routing table',
    });

    const ingest = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: ids,
      clock,
      eventBus,
    });

    // Drop rule
    const dropRes = await ingest.execute(makeSampleEnvelope('drop-1', { tags: ['spam'] }));
    expect(dropRes.status).toBe('dropped');

    // Enqueue 2 messages + duplicate
    const r1 = await ingest.execute(makeSampleEnvelope('m-1'));
    expect(r1.status).toBe('enqueued');
    if (r1.status !== 'enqueued') throw new Error('expected enqueued');

    const dup = await ingest.execute(makeSampleEnvelope('m-1'));
    expect(dup.status).toBe('duplicate');

    clock.currentMs += 60_000;
    const r2 = await ingest.execute(makeSampleEnvelope('m-2'));
    expect(r2.status).toBe('enqueued');
    if (r2.status !== 'enqueued') throw new Error('expected enqueued');
    expect(r2.batchId).toBe(r1.batchId);

    // Dry-run simulator
    const dryRun = new EvaluateRoutingDryRunUseCase({ communicationRepo: commRepo, configRepo, clock });
    const dryRes = await dryRun.execute({ source: 'google_chat', itemKey: 'm-1' });
    expect(dryRes.decision.matchedRuleId).toBe('route-inbox');
    expect(dryRes.previewPayload?.schemaVersion).toBe(2);
    expect(dryRes.previewPayload?.digest).toContain('Message m-1');

    // Configure sink to fail 3 times then succeed
    let sinkCalls = 0;
    const deliveredPayloads: WebhookDeliverRequest[] = [];
    const webhookSink: WebhookSinkPort = {
      async deliver(req): Promise<WebhookDeliverResult> {
        sinkCalls += 1;
        if (sinkCalls <= 3) {
          return { ok: false, statusCode: 503, error: 'Upstream 503', retryable: true, latencyMs: 42 };
        }
        deliveredPayloads.push(req);
        return { ok: true, statusCode: 200, latencyMs: 18 };
      },
    };

    const flush = new FlushDueOutboxUseCase({
      outboxRepo,
      communicationRepo: commRepo,
      configRepo,
      secretVault,
      webhookSink,
      telemetryRepo,
      idGenerator: ids,
      clock,
      eventBus,
      maxAttempts: 3,
      baseBackoffMs: 5_000,
      maxBackoffMs: 60_000,
    });

    // Not due yet at +60s (sliding window 30m)
    const early = await flush.execute();
    expect(early.processedCount).toBe(0);

    // Advance to due (+30m after m-2)
    clock.currentMs += 30 * 60_000;
    const attempt1 = await flush.execute();
    expect(attempt1.retryScheduledCount).toBe(1);
    expect(outboxRepo.getBatchById(r1.batchId)?.dueAt).toBe(new Date(clock.currentMs + 5_000).toISOString());

    // Advance 5s for retry #2 (backoff 10s)
    clock.currentMs += 5_000;
    const attempt2 = await flush.execute();
    expect(attempt2.retryScheduledCount).toBe(1);
    expect(outboxRepo.getBatchById(r1.batchId)?.dueAt).toBe(new Date(clock.currentMs + 10_000).toISOString());

    // Advance 10s for attempt #3 -> hits maxAttempts=3 -> dead_letter!
    clock.currentMs += 10_000;
    const attempt3 = await flush.execute();
    expect(attempt3.deadLetteredCount).toBe(1);
    expect(outboxRepo.getBatchById(r1.batchId)?.status).toBe('dead_letter');
    expect(observedEvents).toContain('outbox.dead_lettered');

    // 1-click DLQ replay with immediate flush (attempt #4 succeeds)
    const replay = new ReplayOutboxBatchUseCase({
      outboxRepo,
      telemetryRepo,
      idGenerator: ids,
      clock,
      eventBus,
      flushUseCase: flush,
    });
    const replayRes = await replay.execute({ batchId: r1.batchId, flushImmediately: true });
    expect(replayRes.status).toBe('delivered');
    expect(outboxRepo.getBatchById(r1.batchId)?.status).toBe('delivered');
    expect(deliveredPayloads).toHaveLength(1);
    expect(deliveredPayloads[0]?.payload.triggerCount).toBe(2);
    expect(observedEvents).toContain('outbox.replayed');
    expect(observedEvents).toContain('outbox.delivered');
  });
});

describe('packages/application: ManageConfigUseCase & RunScheduledPollUseCase', () => {
  it('enforces optimistic concurrency, rollback, and Safe JSON export/import secret rejection', async () => {
    const clock = new MutableClock(Date.parse('2026-12-09T05:00:00.000Z'));
    const configRepo = new MemoryConfigRepo();
    const manage = new ManageConfigUseCase({ configRepo, clock });

    const r1 = await manage.updateConfig({
      expectedRevision: 0,
      patch: { 'daemon.settings': { port: 48731, dryRun: true } },
      summary: 'Rev 1',
    });
    expect(r1.revisionId).toBe(1);

    // Stale expectedRevision fails
    await expect(
      manage.updateConfig({ expectedRevision: 0, patch: { 'daemon.settings': { port: 48732 } }, summary: 'Stale' }),
    ).rejects.toThrow(OptimisticConcurrencyError);

    // Secret values or keys are rejected
    await expect(
      manage.updateConfig({
        expectedRevision: 1,
        patch: { 'orca.webhookSecret': 'whsec_abc123456' },
        summary: 'Bad secret key',
      }),
    ).rejects.toThrow(SecretLeakageError);

    await expect(
      manage.updateConfig({
        expectedRevision: 1,
        patch: { 'some.note': 'Bearer super-secret-token-1234' },
        summary: 'Bad secret value',
      }),
    ).rejects.toThrow(SecretLeakageError);

    const r2 = await manage.updateConfig({
      expectedRevision: 1,
      patch: { 'daemon.settings': { port: 49000, dryRun: false } },
      summary: 'Rev 2',
    });
    expect(r2.revisionId).toBe(2);

    // Rollback to Rev 1 creates Rev 3
    const r3 = await manage.rollbackToRevision({ targetRevisionId: 1 });
    expect(r3.revisionId).toBe(3);
    expect(r3.snapshot['daemon.settings']).toEqual({ port: 48731, dryRun: true });

    // Safe JSON Export / Import
    const exported = await manage.exportSafeJson();
    expect(JSON.stringify(exported)).not.toContain('whsec_');
    expect(exported.revisionId).toBe(3);

    // Importing a tampered export containing a secret throws
    await expect(
      manage.importSafeJson({
        ...exported,
        entries: { ...exported.entries, leaked: 'whsec_supersecret999' },
      }),
    ).rejects.toThrow(SecretLeakageError);

    const imported = await manage.importSafeJson(exported);
    expect(imported.revisionId).toBe(4);
  });

  it('enforces single-flight lock, cooldown, cursor updates, and failure counters in RunScheduledPollUseCase', async () => {
    const clock = new MutableClock(Date.parse('2026-12-09T06:00:00.000Z'));
    const cursors = new Map<string, PollerCursorRecord>();
    const cursorRepo: PollerCursorRepositoryPort = {
      getCursor: (s) => cursors.get(s) ?? null,
      saveCursor: (r) => {
        cursors.set(r.source, r);
      },
    };
    const commRepo = new MemoryCommunicationRepo();
    const outboxRepo = new MemoryOutboxRepo();
    const configRepo = new MemoryConfigRepo();
    const telemetryRepo = new MemoryTelemetryRepo();
    const ids = new CounterIdGenerator('poll');

    const ingestUseCase = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: ids,
      clock,
    });
    const poller = new RunScheduledPollUseCase({
      cursorRepo,
      ingestUseCase,
      telemetryRepo,
      idGenerator: ids,
      clock,
    });

    let releasePoll!: () => void;
    let shouldFail = false;
    const adapter: PollableSourceAdapterPort = {
      manifest: {
        source: 'gmail',
        displayName: 'Gmail',
        mode: 'poll',
        authKind: 'oauth2',
        containerKinds: ['label'],
        traitDefinitions: [],
        defaultRetentionPolicy: { mode: 'metadata_only' },
      },
      getHealth: () => ({
        source: 'gmail',
        status: 'healthy',
        lastEventAt: null,
        lastPollAt: null,
        lastError: null,
        consecutiveFailures: 0,
      }),
      async poll(cursor) {
        if (shouldFail) {
          throw new Error('OAuth error with Bearer secret_token_12345');
        }
        await new Promise<void>((resolve) => {
          releasePoll = resolve;
        });
        return {
          envelopes: [makeSampleEnvelope('gmail-item-1', { source: 'gmail' })],
          nextCursor: { historyId: Number(cursor.historyId ?? 100) + 1 },
        };
      },
    };

    // Start concurrent poll -> second call gets skipped_locked
    const p1 = poller.execute(adapter);
    const p2 = await poller.execute(adapter);
    expect(p2.status).toBe('skipped_locked');

    releasePoll();
    const r1 = await p1;
    expect(r1).toEqual({
      status: 'succeeded',
      source: 'gmail',
      fetchedCount: 1,
      ingestedCount: 1,
      duplicateCount: 0,
    });
    expect(cursors.get('gmail')?.cursor).toEqual({ historyId: 101 });

    // Cooldown skips immediate next poll unless force=true
    const cooldownSkip = await poller.execute(adapter, { cooldownMs: 60_000 });
    expect(cooldownSkip.status).toBe('skipped_cooldown');

    // Error sanitizes secret and increments consecutiveFailures
    shouldFail = true;
    const failed = await poller.execute(adapter, { force: true });
    expect(failed.status).toBe('failed');
    if (failed.status === 'failed') {
      expect(failed.consecutiveFailures).toBe(1);
      expect(failed.error).not.toContain('secret_token_12345');
      expect(failed.error).toContain('[REDACTED]');
    }
  });

  it('generates non-colliding IDs across UuidIdGenerator instances and recovers cleanly if poll_error telemetry throws', async () => {
    const genA = new UuidIdGenerator('v2');
    const genB = new UuidIdGenerator('v2');
    const ids = new Set([genA.nextId(), genA.nextId(), genB.nextId(), genB.nextId()]);
    expect(ids.size).toBe(4);
    for (const id of ids) {
      expect(id.startsWith('v2_')).toBe(true);
    }

    const clock = new MutableClock(Date.parse('2026-12-09T06:00:00.000Z'));
    const cursors = new Map<string, PollerCursorRecord>();
    const cursorRepo: PollerCursorRepositoryPort = {
      getCursor: (s) => cursors.get(s) ?? null,
      saveCursor: (r) => {
        cursors.set(r.source, r);
      },
    };
    const commRepo = new MemoryCommunicationRepo();
    const outboxRepo = new MemoryOutboxRepo();
    const configRepo = new MemoryConfigRepo();
    const failingTelemetry: TelemetryRepositoryPort = {
      recordEvent: () => {
        throw new Error('simulated telemetry write failure');
      },
      incrementMetric: () => {},
      listEvents: () => [],
      queryMetrics: () => [],
    };
    const eventBus = new InMemoryDomainEventBus();
    const failedEvents: string[] = [];
    eventBus.subscribeType('poll.failed', (ev) => {
      failedEvents.push(`${ev.source}:${ev.consecutiveFailures}`);
    });

    const ingestUseCase = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo: failingTelemetry,
      idGenerator: genA,
      clock,
    });
    const poller = new RunScheduledPollUseCase({
      cursorRepo,
      ingestUseCase,
      telemetryRepo: failingTelemetry,
      idGenerator: genA,
      clock,
      eventBus,
    });

    const failingAdapter: PollableSourceAdapterPort = {
      manifest: {
        source: 'google_chat',
        displayName: 'Google Chat',
        mode: 'poll',
        authKind: 'oauth2',
        containerKinds: ['space'],
        traitDefinitions: [],
        defaultRetentionPolicy: { mode: 'full' },
      },
      getHealth: () => ({
        source: 'google_chat',
        status: 'degraded',
        lastEventAt: null,
        lastPollAt: null,
        lastError: null,
        consecutiveFailures: 0,
      }),
      poll: async () => {
        throw new Error('upstream timeout');
      },
    };

    const result = await poller.execute(failingAdapter, { force: true });
    expect(result).toEqual({
      status: 'failed',
      source: 'google_chat',
      error: 'upstream timeout',
      consecutiveFailures: 1,
    });
    expect(failedEvents).toEqual(['google_chat:1']);
    expect(cursors.get('google_chat')?.consecutiveFailures).toBe(1);
  });

  it('validates/exports/rolls back orca.webhook_bots and blocks outbox delivery to opted-out bots even with Vault remnant URLs', async () => {
    const clock = new MutableClock(Date.parse('2026-12-09T07:00:00.000Z'));
    const ids = new CounterIdGenerator('opt');
    const commRepo = new MemoryCommunicationRepo();
    const outboxRepo = new MemoryOutboxRepo();
    const configRepo = new MemoryConfigRepo();
    const telemetryRepo = new MemoryTelemetryRepo();
    const manage = new ManageConfigUseCase({ configRepo, clock });

    // Invalid opt-in config is rejected by Zod validation
    await expect(
      manage.updateConfig({
        patch: { [WEBHOOK_BOTS_CONFIG_KEY]: { version: 99, optInBotIds: [] } },
        summary: 'Invalid version',
      }),
    ).rejects.toThrow();

    // Revision 1: Opt in Alpha Bot
    const routingTable = parseRoutingTable({
      version: 1,
      defaultAction: { type: 'store_only' },
      rules: [
        {
          id: 'r-alpha',
          name: 'Route Alpha',
          priority: 100,
          enabled: true,
          when: { op: 'eq', field: 'source', value: 'discord' },
          action: {
            type: 'deliver',
            targetBotId: 'Alpha Bot',
            webhookRef: 'Alpha Bot',
            debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0, immediate: true },
          },
        },
      ],
    });
    await manage.updateConfig({
      expectedRevision: 0,
      patch: {
        'routing.table': routingTable,
        [WEBHOOK_BOTS_CONFIG_KEY]: { version: 1, optInBotIds: ['Alpha Bot'] },
      },
      summary: 'Enable Alpha Bot',
    });

    // Safe JSON Export includes orca.webhook_bots
    const exported = await manage.exportSafeJson();
    expect(exported.entries[WEBHOOK_BOTS_CONFIG_KEY]).toEqual({
      version: 1,
      optInBotIds: ['Alpha Bot'],
    });

    // Revision 2: Opt out Alpha Bot (explicit empty array), while Vault still retains its URL
    await manage.updateConfig({
      expectedRevision: 1,
      patch: {
        [WEBHOOK_BOTS_CONFIG_KEY]: { version: 1, optInBotIds: [] },
      },
      summary: 'Opt out Alpha Bot',
    });

    const ingest = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: ids,
      clock,
    });
    const enq = await ingest.execute(
      makeSampleEnvelope('m-optout-1', {
        source: 'discord',
        conversationKey: 'discord:channel:ch-optout-1',
        content: { rawText: 'Opt-out guard check', normalizedText: 'Opt-out guard check', attachments: [] },
      }),
    );
    expect(enq.status).toBe('enqueued');

    let deliveredCalls = 0;
    const secretVault: SecretVaultPort = {
      getSecret: () => null,
      setSecret: () => ({ key: '', configured: false, maskedValue: null, updatedAt: null }),
      deleteSecret: () => false,
      listMetadata: () => [{ key: 'webhook.Alpha Bot.url', configured: true, maskedValue: 'ht****1', updatedAt: null }],
      resolveWebhookTarget: () => ({
        url: 'https://127.0.0.1:49999/hooks/wh_remnant',
        signingSecret: 'whsec_testsecret1234',
      }),
    };
    const webhookSink: WebhookSinkPort = {
      async deliver() {
        deliveredCalls += 1;
        return { ok: true, statusCode: 200, latencyMs: 10 };
      },
    };
    const flush = new FlushDueOutboxUseCase({
      outboxRepo,
      communicationRepo: commRepo,
      configRepo,
      secretVault,
      webhookSink,
      telemetryRepo,
      idGenerator: ids,
      clock,
    });

    // Delivery is blocked cleanly (dead_lettered without calling webhookSink)
    const blocked = await flush.execute();
    expect(blocked.deadLetteredCount).toBe(1);
    expect(deliveredCalls).toBe(0);
    expect(blocked.outcomes[0]?.error).toContain('not opted in');

    // Rollback to Rev 1 restores Alpha Bot opt-in -> replay succeeds!
    const rolled = await manage.rollbackToRevision({ targetRevisionId: 1 });
    expect(rolled.snapshot[WEBHOOK_BOTS_CONFIG_KEY]).toEqual({
      version: 1,
      optInBotIds: ['Alpha Bot'],
    });
    const replay = new ReplayOutboxBatchUseCase({
      outboxRepo,
      telemetryRepo,
      idGenerator: ids,
      clock,
      flushUseCase: flush,
    });
    const replayRes = await replay.execute({
      batchId: enq.status === 'enqueued' ? enq.batchId : '',
      flushImmediately: true,
    });
    expect(replayRes.status).toBe('delivered');
    expect(deliveredCalls).toBe(1);
  });

  it('records safe webhook diagnostics on failure, re-evaluates routing on replay, and reconciles pending batches on rule updates', async () => {
    const t0 = Date.parse('2026-12-10T02:00:00.000Z');
    const clock = new MutableClock(t0);
    const commRepo = new MemoryCommunicationRepo();
    const outboxRepo = new MemoryOutboxRepo();
    const configRepo = new MemoryConfigRepo();
    const telemetryRepo = new MemoryTelemetryRepo();
    const secretVault = new MemorySecretVault();
    const idGen = new CounterIdGenerator('reconcile');

    const initialTable: RoutingTable = {
      version: 1,
      defaultAction: { type: 'store_only', reason: 'default' },
      rules: [
        {
          id: 'gchat-old',
          name: 'GChat Old',
          priority: 100,
          enabled: true,
          when: { op: 'eq', field: 'source', value: 'google_chat' },
          action: {
            type: 'deliver',
            targetBotId: 'Inbox Router',
            webhookRef: 'google_chat',
            debouncePolicy: { slidingWindowMs: 1_800_000, maxWaitMs: 5_400_000 },
          },
        },
      ],
    };

    const manageConfig = new ManageConfigUseCase({ configRepo, clock });
    await manageConfig.updateConfig({ patch: { 'routing.table': initialTable }, summary: 'init' });

    const ingest = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: idGen,
      clock,
    });

    const deliveredRequests: WebhookDeliverRequest[] = [];
    const sink: WebhookSinkPort = {
      async deliver(req) {
        deliveredRequests.push(req);
        return { ok: true, statusCode: 200, latencyMs: 12 };
      },
    };
    const flush = new FlushDueOutboxUseCase({
      outboxRepo,
      communicationRepo: commRepo,
      configRepo,
      secretVault,
      webhookSink: sink,
      telemetryRepo,
      idGenerator: idGen,
      clock,
      maxAttempts: 3,
    });
    const replay = new ReplayOutboxBatchUseCase({
      outboxRepo,
      telemetryRepo,
      idGenerator: idGen,
      configRepo,
      clock,
      flushUseCase: flush,
    });
    const reconcile = new ReconcileOutboxRoutingUseCase({
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: idGen,
      clock,
    });

    // 1. Enqueue Google Chat message while "google_chat" webhookRef is missing -> dead-letters with rich diagnostics
    const env1 = makeSampleEnvelope('gchat-1');
    const enq1 = await ingest.execute(env1);
    expect(enq1.status).toBe('enqueued');
    if (enq1.status !== 'enqueued') throw new Error('expected enqueued');

    // Enqueue a second conversation to verify pending reconciliation before flush
    const env2 = makeSampleEnvelope('gchat-2', { conversationKey: 'google_chat:space_2:thread_2' });
    const enq2 = await ingest.execute(env2);
    expect(enq2.status).toBe('enqueued');
    if (enq2.status !== 'enqueued') throw new Error('expected enqueued');

    clock.currentMs += 1_800_001;
    // Mark batch 2 back into future dueAt so it stays pending while batch 1 flushes & dead-letters
    const b2 = outboxRepo.getBatchById(enq2.batchId)!;
    outboxRepo.saveBatch({ ...b2, dueAt: new Date(clock.currentMs + 600_000).toISOString() });
    secretVault.setSecret('webhook.GDGoC Osaka.url', 'https://hooks.orca.dev/hooks/wh_gdgoc/orcawh_secret_tok');
    secretVault.setSecret('webhook.GDGoC Osaka.secret', 'whsec_bXVsdGlib3R0ZXN0c2VjcmV0MTIzNDU2Nzg=');

    const flushRes = await flush.execute();
    expect(flushRes.deadLetteredCount).toBe(1);
    const dlqEvent = telemetryRepo.listEvents().find((e) => e.eventType === 'dead_lettered');
    expect(dlqEvent?.detail).toMatchObject({
      targetBotId: 'Inbox Router',
      webhookRef: 'google_chat',
      configuredRefs: ['GDGoC Osaka'],
    });

    // 2. Update routing rule to GDGoC Osaka & reconcile pending batches + replay DLQ batch
    const updatedTable: RoutingTable = {
      ...initialTable,
      rules: [
        {
          ...initialTable.rules[0]!,
          action: {
            type: 'deliver',
            targetBotId: 'GDGoC Osaka',
            webhookRef: 'GDGoC Osaka',
            debouncePolicy: { slidingWindowMs: 300_000, maxWaitMs: 600_000 },
            deliverHandled: false,
          },
        },
      ],
    };
    await manageConfig.updateConfig({ patch: { 'routing.table': updatedTable }, summary: 'route to GDGoC Osaka' });

    const recRes = await reconcile.execute();
    expect(recRes).toEqual({ checkedCount: 1, reroutedCount: 1, canceledCount: 0 });
    const pendingAfterReconcile = outboxRepo.getBatchById(enq2.batchId)!;
    expect(pendingAfterReconcile.targetBotId).toBe('GDGoC Osaka');
    expect(pendingAfterReconcile.webhookRef).toBe('GDGoC Osaka');
    expect(pendingAfterReconcile.windowState.targetBotId).toBe('GDGoC Osaka');
    expect(pendingAfterReconcile.windowState.webhookRef).toBe('GDGoC Osaka');
    // Verify timing updates recompute dueAt / maxWaitAt / deliverHandled
    expect(pendingAfterReconcile.dueAt).toBe(new Date(t0 + 300_000).toISOString());
    expect(pendingAfterReconcile.maxWaitAt).toBe(new Date(t0 + 600_000).toISOString());
    expect(pendingAfterReconcile.windowState.timing.deliverHandled).toBe(false);

    // 2b. Updating policy alone (same targetBotId & webhookRef) also reconciles pending batches
    const policyOnlyTable: RoutingTable = {
      ...updatedTable,
      rules: [
        {
          ...updatedTable.rules[0]!,
          action: {
            type: 'deliver',
            targetBotId: 'GDGoC Osaka',
            webhookRef: 'GDGoC Osaka',
            debouncePolicy: { slidingWindowMs: 120_000, maxWaitMs: 600_000 },
            deliverHandled: false,
          },
        },
      ],
    };
    await manageConfig.updateConfig({ patch: { 'routing.table': policyOnlyTable }, summary: 'shorten debounce' });
    const recPolicyRes = await reconcile.execute();
    expect(recPolicyRes).toEqual({ checkedCount: 1, reroutedCount: 1, canceledCount: 0 });
    expect(outboxRepo.getBatchById(enq2.batchId)?.dueAt).toBe(new Date(t0 + 120_000).toISOString());

    const replayRes = await replay.execute({ batchId: enq1.batchId, flushImmediately: true });
    expect(replayRes.status).toBe('delivered');
    expect(deliveredRequests).toHaveLength(1);
    expect(deliveredRequests[0]?.webhookRef).toBe('GDGoC Osaka');
    expect(deliveredRequests[0]?.payload.targetBotId).toBe('GDGoC Osaka');

    const replayedEvent = telemetryRepo.listEvents().find((e) => e.eventType === 'replayed');
    expect(replayedEvent?.detail).toMatchObject({
      previousTargetBotId: 'Inbox Router',
      previousWebhookRef: 'google_chat',
      targetBotId: 'GDGoC Osaka',
      webhookRef: 'GDGoC Osaka',
      rerouted: true,
    });
    const deliveredEvent = telemetryRepo.listEvents().find((e) => e.eventType === 'delivered');
    expect(deliveredEvent?.detail).toMatchObject({
      webhookRef: 'GDGoC Osaka',
      webhookTarget: 'https://hooks.orca.dev/hooks/wh_gdgoc/[REDACTED]',
      signed: true,
    });

    // 3. Changing rule to store_only cancels pending batch
    await manageConfig.updateConfig({
      patch: {
        'routing.table': {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'paused' },
          rules: [],
        },
      },
      summary: 'pause routing',
    });
    const recCancel = await reconcile.execute();
    expect(recCancel).toEqual({ checkedCount: 1, reroutedCount: 0, canceledCount: 1 });
    expect(outboxRepo.getBatchById(enq2.batchId)?.status).toBe('canceled');
  });

  it('preserves startup grace on reroute, redacts non-Orca /hooks tokens, applies defaultTiming on reconcile/replay, and creates fresh batch when ingest cancels handled batch', async () => {
    // 1. Safe webhook target formatting only preserves Orca wh_* hook IDs
    expect(describeSafeWebhookTarget('https://hooks.orca.dev/hooks/wh_gdgoc/orcawh_secret_tok')).toBe(
      'https://hooks.orca.dev/hooks/wh_gdgoc/[REDACTED]',
    );
    expect(describeSafeWebhookTarget('https://example.com/hooks/secret-token-1234')).toBe(
      'https://example.com/[REDACTED]',
    );

    // 2. Startup grace floor survives reroute
    const graceWin = DebounceWindow.create({
      batchId: 'win-grace',
      source: 'google_chat',
      conversationKey: 'google_chat:space_g:thread_g',
      targetBotId: 'Inbox Router',
      webhookRef: 'google_chat',
      nowMs: 0,
      timing: { slidingWindowMs: 1_000, maxWaitMs: 0, startupGraceMs: 60_000, deliverHandled: true },
    });
    graceWin.applyStartupGrace(10_000);
    expect(graceWin.dueAtMs).toBe(70_000);
    graceWin.reroute('GDGoC Osaka', 'GDGoC Osaka', {
      slidingWindowMs: 1_000,
      maxWaitMs: 0,
      startupGraceMs: 60_000,
      deliverHandled: true,
    });
    expect(graceWin.dueAtMs).toBe(70_000);
    expect(graceWin.isDue(10_000)).toBe(false);

    // 3. Reconcile & Replay inherit daemon defaultTiming when rule overrides are removed
    const t0 = Date.parse('2026-12-10T05:00:00.000Z');
    const clock = new MutableClock(t0);
    const commRepo = new MemoryCommunicationRepo();
    const outboxRepo = new MemoryOutboxRepo();
    const configRepo = new MemoryConfigRepo();
    const telemetryRepo = new MemoryTelemetryRepo();
    const secretVault = new MemorySecretVault();
    const idGen = new CounterIdGenerator('cr2');
    const daemonDefaultTiming = {
      slidingWindowMs: 600_000,
      maxWaitMs: 1_800_000,
      startupGraceMs: 60_000,
      deliverHandled: false,
    };

    const manageConfig = new ManageConfigUseCase({ configRepo, clock });
    await manageConfig.updateConfig({
      patch: {
        'routing.table': {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'default' },
          rules: [
            {
              id: 'rule-explicit',
              name: 'Explicit Overrides',
              priority: 100,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'google_chat' },
              action: {
                type: 'deliver',
                targetBotId: 'GDGoC Osaka',
                webhookRef: 'GDGoC Osaka',
                debouncePolicy: { slidingWindowMs: 120_000, maxWaitMs: 300_000 },
                deliverHandled: true,
              },
            },
          ],
        },
      },
      summary: 'explicit overrides',
    });

    const ingest = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: idGen,
      clock,
      defaultTiming: daemonDefaultTiming,
    });
    const reconcile = new ReconcileOutboxRoutingUseCase({
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: idGen,
      defaultTiming: daemonDefaultTiming,
      clock,
    });

    const b1Res = await ingest.execute(
      makeSampleEnvelope('m-explicit-1', { conversationKey: 'google_chat:space_d:thread_1' }),
    );
    expect(b1Res.status).toBe('enqueued');
    if (b1Res.status !== 'enqueued') throw new Error('expected enqueued');

    // Handle the batch via owner message while deliverHandled=true -> remains pending
    clock.currentMs = t0 + 10_000;
    await ingest.execute(
      makeSampleEnvelope('m-owner-1', {
        conversationKey: 'google_chat:space_d:thread_1',
        sender: { id: 'owner-1', displayName: 'Owner', kind: 'owner' },
      }),
    );
    expect(outboxRepo.getBatchById(b1Res.batchId)?.status).toBe('pending');
    expect(outboxRepo.getBatchById(b1Res.batchId)?.handlingStatus).toBe('owner_replied');

    // Remove explicit overrides from rule (now inherits daemonDefaultTiming: slidingWindowMs=600_000, deliverHandled=false)
    await manageConfig.updateConfig({
      patch: {
        'routing.table': {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'default' },
          rules: [
            {
              id: 'rule-explicit',
              name: 'Use Daemon Defaults',
              priority: 100,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'google_chat' },
              action: {
                type: 'deliver',
                targetBotId: 'GDGoC Osaka',
                webhookRef: 'GDGoC Osaka',
              },
            },
          ],
        },
      },
      summary: 'remove explicit overrides',
    });

    // When a new external message arrives before ReconcileOutboxRoutingUseCase runs,
    // reroute cancels the handled old batch and creates a fresh pending batch for the new message.
    clock.currentMs = t0 + 20_000;
    const b2Res = await ingest.execute(
      makeSampleEnvelope('m-followup-after-rule-change', {
        conversationKey: 'google_chat:space_d:thread_1',
      }),
    );
    expect(b2Res.status).toBe('enqueued');
    if (b2Res.status !== 'enqueued') throw new Error('expected enqueued');
    expect(b2Res.batchId).not.toBe(b1Res.batchId);
    expect(outboxRepo.getBatchById(b1Res.batchId)?.status).toBe('canceled');
    const freshBatch = outboxRepo.getBatchById(b2Res.batchId)!;
    expect(freshBatch.status).toBe('pending');
    expect(freshBatch.windowState.envelopes.map((e) => e.itemKey)).toContain('m-followup-after-rule-change');
    expect(freshBatch.windowState.timing.slidingWindowMs).toBe(600_000);
    expect(freshBatch.windowState.timing.deliverHandled).toBe(false);

    // Also test ReconcileOutboxRoutingUseCase resetting explicit overrides on another pending unreplied batch
    const b3Res = await ingest.execute(
      makeSampleEnvelope('m-explicit-2', { conversationKey: 'google_chat:space_d:thread_2' }),
    );
    expect(b3Res.status).toBe('enqueued');
    if (b3Res.status !== 'enqueued') throw new Error('expected enqueued');
    // Manually seed explicit timing on thread_2 batch to simulate pre-change rule state
    const existingB3 = outboxRepo.getBatchById(b3Res.batchId)!;
    outboxRepo.saveBatch({
      ...existingB3,
      windowState: {
        ...existingB3.windowState,
        timing: {
          slidingWindowMs: 120_000,
          maxWaitMs: 300_000,
          startupGraceMs: 60_000,
          deliverHandled: true,
        },
      },
    });
    const recDefaultRes = await reconcile.execute();
    expect(recDefaultRes.reroutedCount).toBe(1);
    const updatedB3 = outboxRepo.getBatchById(b3Res.batchId)!;
    expect(updatedB3.windowState.timing.slidingWindowMs).toBe(600_000);
    expect(updatedB3.windowState.timing.maxWaitMs).toBe(1_800_000);
    expect(updatedB3.windowState.timing.deliverHandled).toBe(false);

    // Replay also inherits daemonDefaultTiming when rule omits timing overrides
    const flush = new FlushDueOutboxUseCase({
      outboxRepo,
      communicationRepo: commRepo,
      configRepo,
      secretVault,
      webhookSink: { async deliver() { return { ok: true, statusCode: 200, latencyMs: 1 }; } },
      telemetryRepo,
      idGenerator: idGen,
      clock,
    });
    const replay = new ReplayOutboxBatchUseCase({
      outboxRepo,
      telemetryRepo,
      idGenerator: idGen,
      configRepo,
      defaultTiming: daemonDefaultTiming,
      clock,
      flushUseCase: flush,
    });
    const replayRes = await replay.execute({ batchId: b1Res.batchId, flushImmediately: false });
    expect(replayRes.status).toBe('pending');
    expect(outboxRepo.getBatchById(b1Res.batchId)?.windowState.timing).toEqual(daemonDefaultTiming);
  });
});
