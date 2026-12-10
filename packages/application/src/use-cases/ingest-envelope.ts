import {
  DebounceWindow,
  evaluateRoutingTable,
  parseCanonicalEnvelope,
  parseRoutingTable,
  type CanonicalEnvelope,
  type DebounceTimingConfig,
  type RoutingDecision,
  type RoutingTable,
} from '@orca-social-bridge/domain';
import type {
  ClockPort,
  CommunicationRepositoryPort,
  ConfigRepositoryPort,
  DomainEventBusPort,
  IdGeneratorPort,
  OutboxBatchRecord,
  OutboxRepositoryPort,
  TelemetryRepositoryPort,
} from '../ports.js';
import {
  noopEventBus,
  resolveEffectiveDebounceTiming,
  systemClockPort,
  toBucketHour,
} from '../utils.js';

export interface IngestEnvelopeUseCaseDeps {
  communicationRepo: CommunicationRepositoryPort;
  outboxRepo: OutboxRepositoryPort;
  configRepo: ConfigRepositoryPort;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  clock?: ClockPort;
  eventBus?: DomainEventBusPort;
  defaultTiming?: Partial<DebounceTimingConfig>;
}

export interface IngestEnvelopeOptions {
  routingTableOverride?: RoutingTable;
}

export type IngestEnvelopeResult =
  | { status: 'duplicate'; itemKey: string }
  | { status: 'owner_activity_recorded'; itemKey: string; updatedBatches: number }
  | { status: 'dropped'; itemKey: string; decision: RoutingDecision }
  | { status: 'stored_only'; itemKey: string; decision: RoutingDecision }
  | { status: 'enqueued'; itemKey: string; batchId: string; decision: RoutingDecision };

const DEFAULT_FALLBACK_ROUTING_TABLE: RoutingTable = {
  version: 1,
  defaultAction: { type: 'store_only', reason: 'no_routing_table_configured' },
  rules: [],
};

export class IngestEnvelopeUseCase {
  private readonly clock: ClockPort;
  private readonly eventBus: DomainEventBusPort;

  constructor(private readonly deps: IngestEnvelopeUseCaseDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.eventBus = deps.eventBus ?? noopEventBus;
  }

  async execute(
    rawEnvelope: unknown,
    options: IngestEnvelopeOptions = {},
  ): Promise<IngestEnvelopeResult> {
    const envelope: CanonicalEnvelope = parseCanonicalEnvelope(rawEnvelope);
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const bucketHour = toBucketHour(nowMs);

    const { inserted } = await this.deps.communicationRepo.saveEnvelope(envelope);
    if (!inserted) {
      return { status: 'duplicate', itemKey: envelope.itemKey };
    }

    await this.eventBus.publish({
      type: 'envelope.ingested',
      source: envelope.source,
      itemKey: envelope.itemKey,
      conversationKey: envelope.conversationKey,
      occurredAt: envelope.timestamps.occurredAt,
    });

    // Owner messages transition any open pending outbox batches for this conversation.
    if (envelope.sender.kind === 'owner') {
      const openBatches = await this.deps.outboxRepo.findOpenBatchesByConversation(
        envelope.conversationKey,
      );
      let updatedBatches = 0;
      for (const batch of openBatches) {
        const window = DebounceWindow.restore(batch.windowState);
        window.enqueue(envelope, { nowMs });
        const nextState = window.snapshot();
        const nextStatus = nextState.status === 'canceled' ? 'canceled' : batch.status;
        const updated: OutboxBatchRecord = {
          ...batch,
          status: nextStatus,
          handlingStatus: nextState.handlingStatus,
          windowState: nextState,
          dueAt: new Date(nextState.dueAtMs).toISOString(),
          updatedAt: nowIso,
        };
        await this.deps.outboxRepo.saveBatch(updated);
        updatedBatches += 1;

        if (nextStatus === 'canceled') {
          await this.deps.telemetryRepo.recordEvent({
            eventId: this.deps.idGenerator.nextId(),
            batchId: batch.batchId,
            source: batch.source,
            conversationKey: batch.conversationKey,
            targetBotId: batch.targetBotId,
            eventType: 'canceled',
            status: 'ok',
            latencyMs: null,
            detail: { reason: nextState.cancelReason ?? 'owner_replied', itemKey: envelope.itemKey },
            createdAt: nowIso,
          });
        }
      }

      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: null,
        source: envelope.source,
        conversationKey: envelope.conversationKey,
        targetBotId: null,
        eventType: 'store_only',
        status: 'ok',
        latencyMs: null,
        detail: { reason: 'owner_message', updatedBatches, itemKey: envelope.itemKey },
        createdAt: nowIso,
      });

      return { status: 'owner_activity_recorded', itemKey: envelope.itemKey, updatedBatches };
    }

    const routingTable = await this.resolveRoutingTable(options.routingTableOverride);
    const decision = evaluateRoutingTable(routingTable, envelope);

    if (decision.action.type === 'drop') {
      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: null,
        source: envelope.source,
        conversationKey: envelope.conversationKey,
        targetBotId: null,
        eventType: 'filtered_drop',
        status: 'skipped',
        latencyMs: null,
        detail: {
          itemKey: envelope.itemKey,
          matchedRuleId: decision.matchedRuleId,
          reason: decision.action.reason ?? 'dropped_by_rule',
        },
        createdAt: nowIso,
      });
      await this.deps.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: envelope.source,
        metric: 'filtered_drop',
        countDelta: 1,
      });
      return { status: 'dropped', itemKey: envelope.itemKey, decision };
    }

    if (decision.action.type === 'store_only') {
      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: null,
        source: envelope.source,
        conversationKey: envelope.conversationKey,
        targetBotId: null,
        eventType: 'store_only',
        status: 'ok',
        latencyMs: null,
        detail: {
          itemKey: envelope.itemKey,
          matchedRuleId: decision.matchedRuleId,
          reason: decision.action.reason ?? 'store_only',
        },
        createdAt: nowIso,
      });
      await this.deps.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: envelope.source,
        metric: 'store_only',
        countDelta: 1,
      });
      return { status: 'stored_only', itemKey: envelope.itemKey, decision };
    }

    const { targetBotId, webhookRef, debouncePolicy, deliverHandled } = decision.action;
    const resolvedTiming = resolveEffectiveDebounceTiming(
      {
        slidingWindowMs: debouncePolicy?.slidingWindowMs,
        maxWaitMs: debouncePolicy?.maxWaitMs,
        startupGraceMs: debouncePolicy?.startupGraceMs,
        deliverHandled,
      },
      this.deps.defaultTiming,
    );

    let existingBatch = await this.deps.outboxRepo.findOpenBatchByConversation(
      envelope.conversationKey,
      targetBotId,
    );

    let canceledOldBatch: {
      batch: OutboxBatchRecord;
      cancelReason: string;
    } | null = null;

    let window: DebounceWindow;
    if (existingBatch) {
      const candidate = DebounceWindow.restore(existingBatch.windowState);
      candidate.reroute(targetBotId, webhookRef, resolvedTiming);
      if (candidate.status === 'canceled') {
        const canceledState = candidate.snapshot();
        const canceledRecord: OutboxBatchRecord = {
          ...existingBatch,
          targetBotId,
          webhookRef,
          status: 'canceled',
          handlingStatus: canceledState.handlingStatus,
          windowState: canceledState,
          dueAt: new Date(canceledState.dueAtMs).toISOString(),
          maxWaitAt:
            canceledState.maxWaitAtMs !== null
              ? new Date(canceledState.maxWaitAtMs).toISOString()
              : null,
          updatedAt: nowIso,
        };
        await this.deps.outboxRepo.saveBatch(canceledRecord);
        canceledOldBatch = {
          batch: canceledRecord,
          cancelReason: canceledState.cancelReason ?? 'handled',
        };
        existingBatch = null;
        window = DebounceWindow.create({
          batchId: this.deps.idGenerator.nextId(),
          source: envelope.source,
          conversationKey: envelope.conversationKey,
          targetBotId,
          webhookRef,
          nowMs,
          timing: resolvedTiming,
        });
      } else {
        window = candidate;
      }
    } else {
      window = DebounceWindow.create({
        batchId: this.deps.idGenerator.nextId(),
        source: envelope.source,
        conversationKey: envelope.conversationKey,
        targetBotId,
        webhookRef,
        nowMs,
        timing: resolvedTiming,
      });
    }

    window.enqueue(envelope, {
      nowMs,
      immediate: debouncePolicy?.immediate,
    });
    const windowState = window.snapshot();

    const batchRecord: OutboxBatchRecord = {
      batchId: windowState.batchId,
      source: envelope.source,
      conversationKey: envelope.conversationKey,
      targetBotId,
      webhookRef,
      status: windowState.status === 'canceled' ? 'canceled' : 'pending',
      handlingStatus: windowState.handlingStatus,
      windowState,
      firstSeenAt: new Date(windowState.firstSeenAtMs).toISOString(),
      dueAt: new Date(windowState.dueAtMs).toISOString(),
      maxWaitAt:
        windowState.maxWaitAtMs !== null ? new Date(windowState.maxWaitAtMs).toISOString() : null,
      attempts: existingBatch?.attempts ?? 0,
      lastError: existingBatch?.lastError ?? null,
      updatedAt: nowIso,
    };

    await this.deps.outboxRepo.saveBatch(batchRecord);

    if (canceledOldBatch) {
      try {
        await this.deps.telemetryRepo.recordEvent({
          eventId: this.deps.idGenerator.nextId(),
          batchId: canceledOldBatch.batch.batchId,
          source: canceledOldBatch.batch.source,
          conversationKey: canceledOldBatch.batch.conversationKey,
          targetBotId,
          eventType: 'canceled',
          status: 'ok',
          latencyMs: null,
          detail: {
            reason: canceledOldBatch.cancelReason,
            matchedRuleId: decision.matchedRuleId,
            itemKey: envelope.itemKey,
          },
          createdAt: nowIso,
        });
      } catch {
        // Non-fatal: the new delivery batch is already safely persisted
      }
    }

    await this.deps.telemetryRepo.recordEvent({
      eventId: this.deps.idGenerator.nextId(),
      batchId: batchRecord.batchId,
      source: envelope.source,
      conversationKey: envelope.conversationKey,
      targetBotId,
      eventType: 'enqueued',
      status: 'ok',
      latencyMs: null,
      detail: {
        itemKey: envelope.itemKey,
        matchedRuleId: decision.matchedRuleId,
        targetBotId,
        webhookRef,
        dueAt: batchRecord.dueAt,
      },
      createdAt: nowIso,
    });
    await this.deps.telemetryRepo.incrementMetric({
      bucketHour,
      pipeline: envelope.source,
      metric: 'enqueued',
      targetBotId,
      countDelta: 1,
    });

    await this.eventBus.publish({
      type: 'outbox.enqueued',
      batchId: batchRecord.batchId,
      source: envelope.source,
      conversationKey: envelope.conversationKey,
      targetBotId,
    });

    return {
      status: 'enqueued',
      itemKey: envelope.itemKey,
      batchId: batchRecord.batchId,
      decision,
    };
  }

  private async resolveRoutingTable(override?: RoutingTable): Promise<RoutingTable> {
    if (override) {
      return override;
    }
    const stored = await this.deps.configRepo.getEntry<unknown>('routing.table');
    if (!stored) {
      return DEFAULT_FALLBACK_ROUTING_TABLE;
    }
    return parseRoutingTable(stored);
  }
}
