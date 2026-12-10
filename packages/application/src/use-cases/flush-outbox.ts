import {
  buildThinTriggerPayload,
  DebounceWindow,
  parseWebhookBotOptInConfig,
  WEBHOOK_BOTS_CONFIG_KEY,
} from '@orca-social-bridge/domain';
import type {
  ClockPort,
  CommunicationRepositoryPort,
  ConfigRepositoryPort,
  DomainEventBusPort,
  IdGeneratorPort,
  OutboxBatchRecord,
  OutboxRepositoryPort,
  SecretVaultPort,
  TelemetryRepositoryPort,
  WebhookSinkPort,
} from '../ports.js';
import { noopEventBus, sanitizeErrorMessage, systemClockPort, toBucketHour } from '../utils.js';

export interface FlushDueOutboxDeps {
  outboxRepo: OutboxRepositoryPort;
  communicationRepo: CommunicationRepositoryPort;
  configRepo: ConfigRepositoryPort;
  secretVault: SecretVaultPort;
  webhookSink: WebhookSinkPort;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  clock?: ClockPort;
  eventBus?: DomainEventBusPort;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  recentContextLimit?: number;
  maxDigestChars?: number;
}

export interface FlushDueOutboxInput {
  batchId?: string;
  limit?: number;
}

export interface FlushBatchOutcome {
  batchId: string;
  outcome: 'delivered' | 'retry_scheduled' | 'dead_lettered' | 'skipped_not_claimable';
  attempts: number;
  error?: string;
}

export interface FlushDueOutboxResult {
  processedCount: number;
  deliveredCount: number;
  retryScheduledCount: number;
  deadLetteredCount: number;
  outcomes: FlushBatchOutcome[];
}

export class FlushDueOutboxUseCase {
  private readonly clock: ClockPort;
  private readonly eventBus: DomainEventBusPort;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly recentContextLimit: number;
  private readonly maxDigestChars?: number;

  constructor(private readonly deps: FlushDueOutboxDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.eventBus = deps.eventBus ?? noopEventBus;
    this.maxAttempts = Math.max(1, deps.maxAttempts ?? 5);
    this.baseBackoffMs = Math.max(100, deps.baseBackoffMs ?? 5_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, deps.maxBackoffMs ?? 300_000);
    this.recentContextLimit = deps.recentContextLimit ?? 10;
    this.maxDigestChars = deps.maxDigestChars;
  }

  async execute(input: FlushDueOutboxInput = {}): Promise<FlushDueOutboxResult> {
    const nowMs = this.clock.nowMs();
    const candidates: OutboxBatchRecord[] = [];

    if (input.batchId) {
      const target = await this.deps.outboxRepo.getBatchById(input.batchId);
      if (target && target.status === 'pending') {
        const window = DebounceWindow.restore(target.windowState);
        const flushedState = window.flushNow(nowMs);
        await this.deps.outboxRepo.saveBatch({
          ...target,
          windowState: flushedState,
          dueAt: new Date(flushedState.dueAtMs).toISOString(),
          updatedAt: new Date(nowMs).toISOString(),
        });
        candidates.push(target);
      }
    } else {
      const due = await this.deps.outboxRepo.listDueBatches(nowMs, input.limit ?? 50);
      candidates.push(...due);
    }

    const outcomes: FlushBatchOutcome[] = [];
    let deliveredCount = 0;
    let retryScheduledCount = 0;
    let deadLetteredCount = 0;

    for (const candidate of candidates) {
      const outcome = await this.deliverSingleBatch(candidate.batchId);
      outcomes.push(outcome);
      if (outcome.outcome === 'delivered') deliveredCount += 1;
      else if (outcome.outcome === 'retry_scheduled') retryScheduledCount += 1;
      else if (outcome.outcome === 'dead_lettered') deadLetteredCount += 1;
    }

    return {
      processedCount: outcomes.length,
      deliveredCount,
      retryScheduledCount,
      deadLetteredCount,
      outcomes,
    };
  }

  private async checkBotOptedIn(
    claimed: OutboxBatchRecord,
    startMs: number,
  ): Promise<FlushBatchOutcome | null> {
    let rawOptIn: unknown;
    try {
      rawOptIn = await this.deps.configRepo.getEntry<unknown>(WEBHOOK_BOTS_CONFIG_KEY);
    } catch (err) {
      return this.handleFailure(claimed, {
        error: sanitizeErrorMessage(err),
        retryable: true,
        latencyMs: this.clock.nowMs() - startMs,
      });
    }

    if (rawOptIn !== null && rawOptIn !== undefined) {
      let optInConfig: ReturnType<typeof parseWebhookBotOptInConfig>;
      try {
        optInConfig = parseWebhookBotOptInConfig(rawOptIn);
      } catch {
        return this.handleFailure(claimed, {
          error: `Webhook delivery blocked: invalid "${WEBHOOK_BOTS_CONFIG_KEY}" configuration`,
          retryable: false,
          latencyMs: this.clock.nowMs() - startMs,
        });
      }
      if (!optInConfig.optInBotIds.includes(claimed.targetBotId)) {
        return this.handleFailure(claimed, {
          error: `Webhook delivery blocked: target bot "${claimed.targetBotId}" is not opted in`,
          retryable: false,
          latencyMs: this.clock.nowMs() - startMs,
        });
      }
    }
    return null;
  }

  private async deliverSingleBatch(batchId: string): Promise<FlushBatchOutcome> {
    const startMs = this.clock.nowMs();
    const claimed = await this.deps.outboxRepo.claimBatchForDelivery(batchId, startMs);
    if (!claimed) {
      return {
        batchId,
        outcome: 'skipped_not_claimable',
        attempts: 0,
      };
    }

    const preCheckFailure = await this.checkBotOptedIn(claimed, startMs);
    if (preCheckFailure) return preCheckFailure;

    const credentials = await this.deps.secretVault.resolveWebhookTarget(claimed.webhookRef);
    if (!credentials) {
      return this.handleFailure(claimed, {
        error: `Webhook target not configured for ref "${claimed.webhookRef}"`,
        retryable: false,
        latencyMs: this.clock.nowMs() - startMs,
      });
    }

    const recentContext = await this.deps.communicationRepo.getRecentContext(
      claimed.conversationKey,
      this.recentContextLimit,
    );

    const postContextFailure = await this.checkBotOptedIn(claimed, startMs);
    if (postContextFailure) return postContextFailure;

    const payload = buildThinTriggerPayload(claimed.windowState, {
      targetBotId: claimed.targetBotId,
      maxDigestChars: this.maxDigestChars,
      recentContext,
      nowMs: startMs,
    });

    let deliverResult: { ok: boolean; statusCode?: number; error?: string; retryable?: boolean; latencyMs?: number };
    try {
      deliverResult = await this.deps.webhookSink.deliver({
        batchId: claimed.batchId,
        webhookRef: claimed.webhookRef,
        url: credentials.url,
        signingSecret: credentials.signingSecret,
        payload,
        idempotencyKey: claimed.batchId,
      });
    } catch (err) {
      deliverResult = {
        ok: false,
        error: sanitizeErrorMessage(err),
        retryable: true,
        latencyMs: this.clock.nowMs() - startMs,
      };
    }

    const finishMs = this.clock.nowMs();
    const finishIso = new Date(finishMs).toISOString();
    const latencyMs = deliverResult.latencyMs ?? Math.max(0, finishMs - startMs);
    const bucketHour = toBucketHour(finishMs);

    if (deliverResult.ok) {
      const window = DebounceWindow.restore(claimed.windowState);
      window.markDelivered();
      const updated: OutboxBatchRecord = {
        ...claimed,
        status: 'delivered',
        windowState: window.snapshot(),
        lastError: null,
        updatedAt: finishIso,
      };
      await this.deps.outboxRepo.saveBatch(updated);

      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: claimed.batchId,
        source: claimed.source,
        conversationKey: claimed.conversationKey,
        targetBotId: claimed.targetBotId,
        eventType: 'delivered',
        status: 'ok',
        latencyMs,
        detail: {
          statusCode: deliverResult.statusCode ?? 200,
          attempts: claimed.attempts + 1,
          triggerCount: payload.triggerCount,
          digestLength: payload.digest.length,
        },
        createdAt: finishIso,
      });
      await this.deps.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: claimed.source,
        metric: 'delivered',
        targetBotId: claimed.targetBotId,
        countDelta: 1,
        sumLatencyMsDelta: latencyMs,
      });
      await this.eventBus.publish({
        type: 'outbox.delivered',
        batchId: claimed.batchId,
        source: claimed.source,
        targetBotId: claimed.targetBotId,
        latencyMs,
      });

      return {
        batchId: claimed.batchId,
        outcome: 'delivered',
        attempts: claimed.attempts + 1,
      };
    }

    return this.handleFailure(claimed, {
      error: sanitizeErrorMessage(deliverResult.error ?? `HTTP ${deliverResult.statusCode ?? 'error'}`),
      retryable: deliverResult.retryable ?? true,
      latencyMs,
      statusCode: deliverResult.statusCode,
    });
  }

  private async handleFailure(
    claimed: OutboxBatchRecord,
    failure: { error: string; retryable: boolean; latencyMs: number; statusCode?: number },
  ): Promise<FlushBatchOutcome> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const bucketHour = toBucketHour(nowMs);
    const nextAttempts = claimed.attempts + 1;
    const shouldRetry = failure.retryable && nextAttempts < this.maxAttempts;

    if (shouldRetry) {
      const backoffMs = Math.min(
        this.maxBackoffMs,
        this.baseBackoffMs * Math.pow(2, nextAttempts - 1),
      );
      const nextDueMs = nowMs + backoffMs;
      const nextDueIso = new Date(nextDueMs).toISOString();

      const window = DebounceWindow.restore(claimed.windowState);
      window.reopen();
      const windowState = window.snapshot();
      windowState.dueAtMs = nextDueMs;

      await this.deps.outboxRepo.saveBatch({
        ...claimed,
        status: 'pending',
        attempts: nextAttempts,
        lastError: failure.error,
        dueAt: nextDueIso,
        windowState,
        updatedAt: nowIso,
      });

      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: claimed.batchId,
        source: claimed.source,
        conversationKey: claimed.conversationKey,
        targetBotId: claimed.targetBotId,
        eventType: 'retry_scheduled',
        status: 'error',
        latencyMs: failure.latencyMs,
        detail: {
          attempts: nextAttempts,
          nextDueAt: nextDueIso,
          backoffMs,
          error: failure.error,
          ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
        },
        createdAt: nowIso,
      });
      await this.deps.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: claimed.source,
        metric: 'retry_scheduled',
        targetBotId: claimed.targetBotId,
        countDelta: 1,
        sumLatencyMsDelta: failure.latencyMs,
      });

      return {
        batchId: claimed.batchId,
        outcome: 'retry_scheduled',
        attempts: nextAttempts,
        error: failure.error,
      };
    }

    await this.deps.outboxRepo.saveBatch({
      ...claimed,
      status: 'dead_letter',
      attempts: nextAttempts,
      lastError: failure.error,
      updatedAt: nowIso,
    });

    await this.deps.telemetryRepo.recordEvent({
      eventId: this.deps.idGenerator.nextId(),
      batchId: claimed.batchId,
      source: claimed.source,
      conversationKey: claimed.conversationKey,
      targetBotId: claimed.targetBotId,
      eventType: 'dead_lettered',
      status: 'error',
      latencyMs: failure.latencyMs,
      detail: {
        attempts: nextAttempts,
        error: failure.error,
        ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
      },
      createdAt: nowIso,
    });
    await this.deps.telemetryRepo.incrementMetric({
      bucketHour,
      pipeline: claimed.source,
      metric: 'dead_lettered',
      targetBotId: claimed.targetBotId,
      countDelta: 1,
      sumLatencyMsDelta: failure.latencyMs,
    });
    await this.eventBus.publish({
      type: 'outbox.dead_lettered',
      batchId: claimed.batchId,
      source: claimed.source,
      targetBotId: claimed.targetBotId,
      error: failure.error,
    });

    return {
      batchId: claimed.batchId,
      outcome: 'dead_lettered',
      attempts: nextAttempts,
      error: failure.error,
    };
  }
}

export interface ReplayOutboxBatchDeps {
  outboxRepo: OutboxRepositoryPort;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  clock?: ClockPort;
  eventBus?: DomainEventBusPort;
  flushUseCase?: FlushDueOutboxUseCase;
}

export interface ReplayOutboxBatchInput {
  batchId: string;
  flushImmediately?: boolean;
}

export interface ReplayOutboxBatchResult {
  batchId: string;
  status: 'pending' | 'delivered' | 'retry_scheduled' | 'dead_lettered';
  flushOutcome?: FlushBatchOutcome;
}

export class ReplayOutboxBatchUseCase {
  private readonly clock: ClockPort;
  private readonly eventBus: DomainEventBusPort;

  constructor(private readonly deps: ReplayOutboxBatchDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.eventBus = deps.eventBus ?? noopEventBus;
  }

  async execute(input: ReplayOutboxBatchInput): Promise<ReplayOutboxBatchResult> {
    const batch = await this.deps.outboxRepo.getBatchById(input.batchId);
    if (!batch) {
      throw new Error(`Outbox batch not found: ${input.batchId}`);
    }
    if (batch.status !== 'dead_letter' && batch.status !== 'canceled') {
      throw new Error(`Only dead_letter or canceled batches can be replayed (current status: ${batch.status})`);
    }

    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const window = DebounceWindow.restore(batch.windowState);
    window.reopen();
    const nextState = window.flushNow(nowMs);

    await this.deps.outboxRepo.saveBatch({
      ...batch,
      status: 'pending',
      attempts: 0,
      lastError: null,
      dueAt: nowIso,
      windowState: nextState,
      updatedAt: nowIso,
    });

    await this.deps.telemetryRepo.recordEvent({
      eventId: this.deps.idGenerator.nextId(),
      batchId: batch.batchId,
      source: batch.source,
      conversationKey: batch.conversationKey,
      targetBotId: batch.targetBotId,
      eventType: 'replayed',
      status: 'ok',
      latencyMs: null,
      detail: { previousStatus: batch.status, previousAttempts: batch.attempts },
      createdAt: nowIso,
    });

    await this.eventBus.publish({
      type: 'outbox.replayed',
      batchId: batch.batchId,
      source: batch.source,
      targetBotId: batch.targetBotId,
    });

    if (input.flushImmediately && this.deps.flushUseCase) {
      const flushRes = await this.deps.flushUseCase.execute({ batchId: batch.batchId });
      const outcome = flushRes.outcomes[0];
      if (outcome && outcome.outcome !== 'skipped_not_claimable') {
        return {
          batchId: batch.batchId,
          status: outcome.outcome,
          flushOutcome: outcome,
        };
      }
    }

    return {
      batchId: batch.batchId,
      status: 'pending',
    };
  }
}
