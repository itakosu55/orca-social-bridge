import {
  BOT_DIRECTORY_CONFIG_KEY,
  buildThinTriggerPayload,
  DebounceWindow,
  evaluateRoutingTable,
  parseBotDirectoryConfig,
  parseRoutingTable,
  parseWebhookBotOptInConfig,
  resolveBotDisplayName,
  resolveCanonicalBotId,
  WEBHOOK_BOTS_CONFIG_KEY,
  type BotDirectoryConfig,
  type DebounceTimingConfig,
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
  SecretVaultPort,
  TelemetryRepositoryPort,
  WebhookDeliverResult,
  WebhookSinkPort,
} from '../ports.js';
import {
  describeSafeWebhookTarget,
  noopEventBus,
  resolveEffectiveDebounceTiming,
  sanitizeErrorMessage,
  systemClockPort,
  toBucketHour,
} from '../utils.js';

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
    let rawDir: unknown;
    try {
      const snap = await this.deps.configRepo.getSnapshot();
      rawOptIn = snap.entries[WEBHOOK_BOTS_CONFIG_KEY];
      rawDir = snap.entries[BOT_DIRECTORY_CONFIG_KEY];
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
      if (optInConfig.optInBotIds.includes(claimed.targetBotId)) {
        return null;
      }

      let botDir: BotDirectoryConfig | null = null;
      if (rawDir !== null && rawDir !== undefined) {
        try {
          botDir = parseBotDirectoryConfig(rawDir);
        } catch {
          botDir = null;
        }
      }

      const canonicalTarget = resolveCanonicalBotId(claimed.targetBotId, botDir);
      const isOptedIn = optInConfig.optInBotIds.some(
        (id) => resolveCanonicalBotId(id, botDir) === canonicalTarget,
      );

      if (!isOptedIn) {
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
    const initialClaimed = await this.deps.outboxRepo.claimBatchForDelivery(batchId, startMs);
    if (!initialClaimed) {
      return {
        batchId,
        outcome: 'skipped_not_claimable',
        attempts: 0,
      };
    }

    let claimed = initialClaimed;
    let currentRouting: Awaited<ReturnType<typeof resolveCurrentRoutingForBatch>>;
    try {
      currentRouting = await resolveCurrentRoutingForBatch(this.deps.configRepo, claimed);
    } catch (err) {
      return this.handleFailure(claimed, {
        error: sanitizeErrorMessage(err),
        retryable: true,
        latencyMs: this.clock.nowMs() - startMs,
      });
    }

    if (currentRouting) {
      if (currentRouting.decision.action.type !== 'deliver') {
        const win = DebounceWindow.restore(claimed.windowState);
        win.cancel('routing_rule_changed', startMs);
        const canceledState = win.snapshot();
        const nowIso = new Date(startMs).toISOString();
        await this.deps.outboxRepo.saveBatch({
          ...claimed,
          status: 'canceled',
          handlingStatus: canceledState.handlingStatus,
          windowState: canceledState,
          updatedAt: nowIso,
        });
        await this.deps.telemetryRepo.recordEvent({
          eventId: this.deps.idGenerator.nextId(),
          batchId: claimed.batchId,
          source: claimed.source,
          conversationKey: claimed.conversationKey,
          targetBotId: claimed.targetBotId,
          eventType: 'canceled',
          status: 'ok',
          latencyMs: null,
          detail: {
            reason: 'routing_rule_changed',
            actionType: currentRouting.decision.action.type,
            matchedRuleId: currentRouting.decision.matchedRuleId,
          },
          createdAt: nowIso,
        });
        return {
          batchId: claimed.batchId,
          outcome: 'skipped_not_claimable',
          attempts: claimed.attempts,
        };
      }

      const action = currentRouting.decision.action;
      if (action.targetBotId !== claimed.targetBotId || action.webhookRef !== claimed.webhookRef) {
        const win = DebounceWindow.restore(claimed.windowState);
        win.reroute(action.targetBotId, action.webhookRef);
        const updatedState = win.snapshot();
        const nowIso = new Date(startMs).toISOString();
        claimed = {
          ...claimed,
          targetBotId: action.targetBotId,
          webhookRef: action.webhookRef,
          windowState: updatedState,
          updatedAt: nowIso,
        };
        await this.deps.outboxRepo.saveBatch(claimed);
      }
    }

    const preCheckFailure = await this.checkBotOptedIn(claimed, startMs);
    if (preCheckFailure) return preCheckFailure;

    const credentials = await this.deps.secretVault.resolveWebhookTarget(claimed.webhookRef);
    if (!credentials) {
      let configuredRefs: string[] = [];
      try {
        const meta = await this.deps.secretVault.listMetadata();
        configuredRefs = meta
          .filter((m) => m.configured && /^webhook\.([^.]+)\.url$/.test(m.key))
          .map((m) => /^webhook\.([^.]+)\.url$/.exec(m.key)![1]!);
      } catch {
        // ignore metadata lookup failure
      }
      return this.handleFailure(claimed, {
        error: `Webhook target not configured for ref "${claimed.webhookRef}" (targetBotId="${claimed.targetBotId}")`,
        retryable: false,
        latencyMs: this.clock.nowMs() - startMs,
        webhookRef: claimed.webhookRef,
        configuredRefs,
      });
    }

    const safeTarget = describeSafeWebhookTarget(credentials.url);
    const signed = Boolean(credentials.signingSecret && credentials.signingSecret.trim().length > 0);

    const recentContext = await this.deps.communicationRepo.getRecentContext(
      claimed.conversationKey,
      this.recentContextLimit,
    );

    let targetBotName: string | undefined;
    try {
      const rawDir = await this.deps.configRepo.getEntry<unknown>(BOT_DIRECTORY_CONFIG_KEY);
      if (rawDir !== null && rawDir !== undefined) {
        const parsedDir = parseBotDirectoryConfig(rawDir);
        const resolved = resolveBotDisplayName(claimed.targetBotId, parsedDir);
        if (resolved && resolved !== claimed.targetBotId) {
          targetBotName = resolved;
        }
      }
    } catch {
      // Non-fatal: omit optional targetBotName if bot directory is absent or malformed
    }

    const postContextFailure = await this.checkBotOptedIn(claimed, startMs);
    if (postContextFailure) return postContextFailure;

    const payload = buildThinTriggerPayload(claimed.windowState, {
      targetBotId: claimed.targetBotId,
      targetBotName,
      maxDigestChars: this.maxDigestChars,
      recentContext,
      nowMs: startMs,
    });

    let deliverResult: WebhookDeliverResult;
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
          webhookRef: claimed.webhookRef,
          webhookTarget: safeTarget,
          signed,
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
      responseDetail: deliverResult.responseDetail,
      webhookRef: claimed.webhookRef,
      webhookTarget: safeTarget,
      signed,
    });
  }

  private async handleFailure(
    claimed: OutboxBatchRecord,
    failure: {
      error: string;
      retryable: boolean;
      latencyMs: number;
      statusCode?: number;
      responseDetail?: string;
      webhookRef?: string;
      webhookTarget?: string;
      signed?: boolean;
      configuredRefs?: string[];
    },
  ): Promise<FlushBatchOutcome> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const bucketHour = toBucketHour(nowMs);
    const nextAttempts = claimed.attempts + 1;
    const shouldRetry = failure.retryable && nextAttempts < this.maxAttempts;

    const diagnosticFields: Record<string, unknown> = {
      targetBotId: claimed.targetBotId,
      webhookRef: failure.webhookRef ?? claimed.webhookRef,
      ...(failure.webhookTarget !== undefined ? { webhookTarget: failure.webhookTarget } : {}),
      ...(failure.signed !== undefined ? { signed: failure.signed } : {}),
      ...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
      ...(failure.responseDetail ? { responseDetail: sanitizeErrorMessage(failure.responseDetail) } : {}),
      ...(failure.configuredRefs ? { configuredRefs: failure.configuredRefs } : {}),
    };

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
          ...diagnosticFields,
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
        ...diagnosticFields,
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

async function resolveCurrentRoutingForBatch(
  configRepo: ConfigRepositoryPort | undefined,
  batch: OutboxBatchRecord,
  options: { tolerateReadError?: boolean } = {},
): Promise<{
  decision: ReturnType<typeof evaluateRoutingTable>;
} | null> {
  if (!configRepo) return null;
  const envelopes = batch.windowState.envelopes;
  if (!Array.isArray(envelopes) || envelopes.length === 0) return null;
  let rawTable: unknown;
  try {
    rawTable = await configRepo.getEntry<unknown>('routing.table');
  } catch (err) {
    if (options.tolerateReadError) return null;
    throw err;
  }
  if (!rawTable) return null;
  let table: RoutingTable;
  try {
    table = parseRoutingTable(rawTable);
  } catch {
    return null;
  }
  const repEnvelope =
    [...envelopes].reverse().find((env) => env.sender.kind !== 'owner') ?? envelopes[envelopes.length - 1]!;
  return {
    decision: evaluateRoutingTable(table, repEnvelope),
  };
}

export interface ReplayOutboxBatchDeps {
  outboxRepo: OutboxRepositoryPort;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  configRepo?: ConfigRepositoryPort;
  defaultTiming?: Partial<DebounceTimingConfig>;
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
    if (batch.status === 'canceled' && batch.windowState.cancelReason === 'routing_rule_changed_merged') {
      throw new Error('Cannot replay a batch that was merged into another batch');
    }

    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const window = DebounceWindow.restore(batch.windowState);
    window.reopen();

    let nextTargetBotId = batch.targetBotId;
    let nextWebhookRef = batch.webhookRef;
    let matchedRuleId: string | null = null;
    const routingEval = await resolveCurrentRoutingForBatch(this.deps.configRepo, batch, {
      tolerateReadError: true,
    });
    if (routingEval?.decision.action.type === 'deliver') {
      const action = routingEval.decision.action;
      nextTargetBotId = action.targetBotId;
      nextWebhookRef = action.webhookRef;
      matchedRuleId = routingEval.decision.matchedRuleId;
      window.reroute(nextTargetBotId, nextWebhookRef, extractActionTiming(action, this.deps.defaultTiming));
    }

    const nextState = window.flushNow(nowMs);
    const rerouted = nextTargetBotId !== batch.targetBotId || nextWebhookRef !== batch.webhookRef;

    await this.deps.outboxRepo.saveBatch({
      ...batch,
      targetBotId: nextTargetBotId,
      webhookRef: nextWebhookRef,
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
      targetBotId: nextTargetBotId,
      eventType: 'replayed',
      status: 'ok',
      latencyMs: null,
      detail: {
        previousStatus: batch.status,
        previousAttempts: batch.attempts,
        previousTargetBotId: batch.targetBotId,
        previousWebhookRef: batch.webhookRef,
        targetBotId: nextTargetBotId,
        webhookRef: nextWebhookRef,
        rerouted,
        ...(matchedRuleId !== null ? { matchedRuleId } : {}),
      },
      createdAt: nowIso,
    });

    await this.eventBus.publish({
      type: 'outbox.replayed',
      batchId: batch.batchId,
      source: batch.source,
      targetBotId: nextTargetBotId,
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

export interface ReconcileOutboxRoutingDeps {
  outboxRepo: OutboxRepositoryPort;
  configRepo: ConfigRepositoryPort;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  defaultTiming?: Partial<DebounceTimingConfig>;
  clock?: ClockPort;
}

export interface ReconcileOutboxRoutingResult {
  checkedCount: number;
  reroutedCount: number;
  canceledCount: number;
}

function extractActionTiming(
  action: Extract<ReturnType<typeof evaluateRoutingTable>['action'], { type: 'deliver' }>,
  defaultTiming?: Partial<DebounceTimingConfig>,
): DebounceTimingConfig {
  return resolveEffectiveDebounceTiming(
    {
      slidingWindowMs: action.debouncePolicy?.slidingWindowMs,
      maxWaitMs: action.debouncePolicy?.maxWaitMs,
      startupGraceMs: action.debouncePolicy?.startupGraceMs,
      deliverHandled: action.deliverHandled,
    },
    defaultTiming,
  );
}

function hasSameEffectivePolicy(
  batch: OutboxBatchRecord,
  action: Extract<ReturnType<typeof evaluateRoutingTable>['action'], { type: 'deliver' }>,
  defaultTiming?: Partial<DebounceTimingConfig>,
): boolean {
  const current = batch.windowState.timing;
  const next = extractActionTiming(action, defaultTiming);
  const immediateAdded =
    action.debouncePolicy?.immediate === true && !batch.windowState.immediateBypass;
  return (
    !immediateAdded &&
    current.slidingWindowMs === next.slidingWindowMs &&
    current.maxWaitMs === next.maxWaitMs &&
    current.startupGraceMs === next.startupGraceMs &&
    current.deliverHandled === next.deliverHandled
  );
}

/**
 * Re-evaluates open pending outbox batches against the current `routing.table`
 * so Smart Routing updates take effect on already-queued debounce windows.
 */
export class ReconcileOutboxRoutingUseCase {
  private readonly clock: ClockPort;

  constructor(private readonly deps: ReconcileOutboxRoutingDeps) {
    this.clock = deps.clock ?? systemClockPort;
  }

  async execute(limit = 5_000): Promise<ReconcileOutboxRoutingResult> {
    const initialPending = await this.deps.outboxRepo.listBatchesByStatus('pending', limit);
    let checkedCount = 0;
    let reroutedCount = 0;
    let canceledCount = 0;

    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();

    for (const candidate of initialPending) {
      // Re-read the latest batch state so merges/claims from earlier iterations or concurrent flushes are respected.
      const batch = await this.deps.outboxRepo.getBatchById(candidate.batchId);
      if (!batch || batch.status !== 'pending') continue;

      const evalResult = await resolveCurrentRoutingForBatch(this.deps.configRepo, batch);
      if (!evalResult) continue;
      checkedCount += 1;

      const { decision } = evalResult;
      if (decision.action.type === 'deliver') {
        const nextTargetBotId = decision.action.targetBotId;
        const nextWebhookRef = decision.action.webhookRef;
        if (
          nextTargetBotId === batch.targetBotId &&
          nextWebhookRef === batch.webhookRef &&
          hasSameEffectivePolicy(batch, decision.action, this.deps.defaultTiming)
        ) {
          continue;
        }

        const actionTiming = extractActionTiming(decision.action, this.deps.defaultTiming);
        const immediate = decision.action.debouncePolicy?.immediate;
        const existingTargetRef =
          nextTargetBotId !== batch.targetBotId
            ? await this.deps.outboxRepo.findOpenBatchByConversation(batch.conversationKey, nextTargetBotId)
            : null;
        const existingTarget =
          existingTargetRef && existingTargetRef.batchId !== batch.batchId
            ? await this.deps.outboxRepo.getBatchById(existingTargetRef.batchId)
            : null;

        if (existingTarget && existingTarget.status === 'pending') {
          // Re-verify both batches are still pending right before saving, and rebuild from latest snapshots if mutated.
          const latestTarget = await this.deps.outboxRepo.getBatchById(existingTarget.batchId);
          const latestBatch = await this.deps.outboxRepo.getBatchById(batch.batchId);
          if (!latestTarget || latestTarget.status !== 'pending' || !latestBatch || latestBatch.status !== 'pending') {
            continue;
          }

          const targetWindow = DebounceWindow.restore(latestTarget.windowState);
          targetWindow.reroute(nextTargetBotId, nextWebhookRef, actionTiming, { nowMs, immediate });
          for (const env of latestBatch.windowState.envelopes) {
            targetWindow.enqueue(env, { nowMs, immediate });
          }
          const targetState = targetWindow.snapshot();
          const prevTargetSnapshot = structuredClone(latestTarget);

          await this.deps.outboxRepo.saveBatch({
            ...latestTarget,
            targetBotId: nextTargetBotId,
            webhookRef: nextWebhookRef,
            status: targetState.status === 'canceled' ? 'canceled' : 'pending',
            handlingStatus: targetState.handlingStatus,
            dueAt: new Date(targetState.dueAtMs).toISOString(),
            maxWaitAt: targetState.maxWaitAtMs !== null ? new Date(targetState.maxWaitAtMs).toISOString() : null,
            windowState: targetState,
            updatedAt: nowIso,
          });

          const oldWindow = DebounceWindow.restore(latestBatch.windowState);
          oldWindow.cancel('routing_rule_changed_merged', nowMs);
          try {
            await this.deps.outboxRepo.saveBatch({
              ...latestBatch,
              status: 'canceled',
              windowState: oldWindow.snapshot(),
              updatedAt: nowIso,
            });
          } catch (err) {
            await this.deps.outboxRepo.saveBatch(prevTargetSnapshot);
            throw err;
          }
          await this.deps.telemetryRepo.recordEvent({
            eventId: this.deps.idGenerator.nextId(),
            batchId: latestBatch.batchId,
            source: latestBatch.source,
            conversationKey: latestBatch.conversationKey,
            targetBotId: latestBatch.targetBotId,
            eventType: 'canceled',
            status: 'ok',
            latencyMs: null,
            detail: {
              reason: 'routing_rule_changed_merged',
              mergedIntoBatchId: latestTarget.batchId,
              newTargetBotId: nextTargetBotId,
              newWebhookRef: nextWebhookRef,
              matchedRuleId: decision.matchedRuleId,
            },
            createdAt: nowIso,
          });
          reroutedCount += 1;
          continue;
        }

        const latestBatch = await this.deps.outboxRepo.getBatchById(batch.batchId);
        if (!latestBatch || latestBatch.status !== 'pending') continue;

        const latestWindow = DebounceWindow.restore(latestBatch.windowState);
        latestWindow.reroute(nextTargetBotId, nextWebhookRef, actionTiming, { nowMs, immediate });
        const latestState = latestWindow.snapshot();

        const nextStatus = latestState.status === 'canceled' ? 'canceled' : 'pending';
        await this.deps.outboxRepo.saveBatch({
          ...latestBatch,
          targetBotId: nextTargetBotId,
          webhookRef: nextWebhookRef,
          status: nextStatus,
          handlingStatus: latestState.handlingStatus,
          dueAt: new Date(latestState.dueAtMs).toISOString(),
          maxWaitAt: latestState.maxWaitAtMs !== null ? new Date(latestState.maxWaitAtMs).toISOString() : null,
          windowState: latestState,
          updatedAt: nowIso,
        });
        await this.deps.telemetryRepo.recordEvent({
          eventId: this.deps.idGenerator.nextId(),
          batchId: latestBatch.batchId,
          source: latestBatch.source,
          conversationKey: latestBatch.conversationKey,
          targetBotId: nextTargetBotId,
          eventType: nextStatus === 'canceled' ? 'canceled' : 'enqueued',
          status: 'ok',
          latencyMs: null,
          detail: {
            reason: 'routing_rule_changed',
            previousTargetBotId: latestBatch.targetBotId,
            previousWebhookRef: latestBatch.webhookRef,
            targetBotId: nextTargetBotId,
            webhookRef: nextWebhookRef,
            matchedRuleId: decision.matchedRuleId,
          },
          createdAt: nowIso,
        });
        reroutedCount += 1;
        continue;
      }

      const latestBatch = await this.deps.outboxRepo.getBatchById(batch.batchId);
      if (!latestBatch || latestBatch.status !== 'pending') continue;

      let effectiveCancelDecision = decision;
      if (latestBatch.windowState.envelopes.length !== batch.windowState.envelopes.length) {
        const recheck = await resolveCurrentRoutingForBatch(this.deps.configRepo, latestBatch);
        if (recheck && recheck.decision.action.type === 'deliver') {
          // A concurrent envelope flipped this batch to deliver; let a subsequent run or flush handle it.
          continue;
        }
        if (recheck) {
          effectiveCancelDecision = recheck.decision;
        }
      }

      const window = DebounceWindow.restore(latestBatch.windowState);
      window.cancel('routing_rule_changed', nowMs);
      await this.deps.outboxRepo.saveBatch({
        ...latestBatch,
        status: 'canceled',
        windowState: window.snapshot(),
        updatedAt: nowIso,
      });
      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: latestBatch.batchId,
        source: latestBatch.source,
        conversationKey: latestBatch.conversationKey,
        targetBotId: latestBatch.targetBotId,
        eventType: 'canceled',
        status: 'ok',
        latencyMs: null,
        detail: {
          reason: 'routing_rule_changed',
          actionType: effectiveCancelDecision.action.type,
          matchedRuleId: effectiveCancelDecision.matchedRuleId,
        },
        createdAt: nowIso,
      });
      canceledCount += 1;
    }

    return { checkedCount, reroutedCount, canceledCount };
  }
}
