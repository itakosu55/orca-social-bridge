import type { SourceType } from '@orca-social-bridge/domain';
import type {
  ClockPort,
  DomainEventBusPort,
  IdGeneratorPort,
  PollableSourceAdapterPort,
  PollerCursorRecord,
  PollerCursorRepositoryPort,
  TelemetryRepositoryPort,
} from '../ports.js';
import { noopEventBus, sanitizeErrorMessage, systemClockPort, toBucketHour } from '../utils.js';
import type { IngestEnvelopeUseCase } from './ingest-envelope.js';

export interface RunScheduledPollDeps {
  cursorRepo: PollerCursorRepositoryPort;
  ingestUseCase: IngestEnvelopeUseCase;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  clock?: ClockPort;
  eventBus?: DomainEventBusPort;
}

export interface RunScheduledPollOptions {
  force?: boolean;
  cooldownMs?: number;
}

export type RunScheduledPollResult =
  | { status: 'skipped_locked'; source: SourceType }
  | { status: 'skipped_cooldown'; source: SourceType; nextAllowedAt: string }
  | { status: 'succeeded'; source: SourceType; fetchedCount: number; ingestedCount: number; duplicateCount: number }
  | { status: 'failed'; source: SourceType; error: string; consecutiveFailures: number };

export class RunScheduledPollUseCase {
  private readonly clock: ClockPort;
  private readonly eventBus: DomainEventBusPort;
  private readonly inFlightSources = new Set<string>();

  constructor(private readonly deps: RunScheduledPollDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.eventBus = deps.eventBus ?? noopEventBus;
  }

  isRunning(source: SourceType): boolean {
    return this.inFlightSources.has(source);
  }

  async execute(
    adapter: PollableSourceAdapterPort,
    options: RunScheduledPollOptions = {},
  ): Promise<RunScheduledPollResult> {
    const source = adapter.manifest.source;

    if (this.inFlightSources.has(source)) {
      return { status: 'skipped_locked', source };
    }

    this.inFlightSources.add(source);
    try {
      const nowMs = this.clock.nowMs();
      const nowIso = new Date(nowMs).toISOString();
      const existingCursor = await this.deps.cursorRepo.getCursor(source);

      if (
        !options.force &&
        options.cooldownMs !== undefined &&
        options.cooldownMs > 0 &&
        existingCursor?.lastPolledAt
      ) {
        const lastPolledMs = Date.parse(existingCursor.lastPolledAt);
        if (Number.isFinite(lastPolledMs) && nowMs - lastPolledMs < options.cooldownMs) {
          return {
            status: 'skipped_cooldown',
            source,
            nextAllowedAt: new Date(lastPolledMs + options.cooldownMs).toISOString(),
          };
        }
      }

      try {
        const pollResult = await adapter.poll(existingCursor?.cursor ?? {});
        let ingestedCount = 0;
        let duplicateCount = 0;

        for (const envelope of pollResult.envelopes) {
          const ingestOutcome = await this.deps.ingestUseCase.execute(envelope);
          if (ingestOutcome.status === 'duplicate') {
            duplicateCount += 1;
          } else {
            ingestedCount += 1;
          }
        }

        const finishMs = this.clock.nowMs();
        const finishIso = new Date(finishMs).toISOString();
        const latencyMs = Math.max(0, finishMs - nowMs);
        const bucketHour = toBucketHour(finishMs);

        const nextRecord: PollerCursorRecord = {
          source,
          cursor: pollResult.nextCursor,
          lastPolledAt: nowIso,
          lastSuccessAt: finishIso,
          lastError: null,
          consecutiveFailures: 0,
          updatedAt: finishIso,
        };
        await this.deps.cursorRepo.saveCursor(nextRecord);

        await this.deps.telemetryRepo.recordEvent({
          eventId: this.deps.idGenerator.nextId(),
          batchId: null,
          source,
          conversationKey: null,
          targetBotId: null,
          eventType: 'poll_success',
          status: 'ok',
          latencyMs,
          detail: {
            fetchedCount: pollResult.fetchedCount ?? pollResult.envelopes.length,
            ingestedCount,
            duplicateCount,
          },
          createdAt: finishIso,
        });
        await this.deps.telemetryRepo.incrementMetric({
          bucketHour,
          pipeline: source,
          metric: 'poll_success',
          countDelta: 1,
          sumLatencyMsDelta: latencyMs,
        });

        await this.eventBus.publish({
          type: 'poll.completed',
          source,
          ingestedCount,
        });

        return {
          status: 'succeeded',
          source,
          fetchedCount: pollResult.fetchedCount ?? pollResult.envelopes.length,
          ingestedCount,
          duplicateCount,
        };
      } catch (err) {
        const finishMs = this.clock.nowMs();
        const finishIso = new Date(finishMs).toISOString();
        const latencyMs = Math.max(0, finishMs - nowMs);
        const bucketHour = toBucketHour(finishMs);
        const safeError = sanitizeErrorMessage(err);
        const consecutiveFailures = (existingCursor?.consecutiveFailures ?? 0) + 1;

        await this.deps.cursorRepo.saveCursor({
          source,
          cursor: existingCursor?.cursor ?? {},
          lastPolledAt: nowIso,
          lastSuccessAt: existingCursor?.lastSuccessAt ?? null,
          lastError: safeError,
          consecutiveFailures,
          updatedAt: finishIso,
        });

        try {
          await this.deps.telemetryRepo.recordEvent({
            eventId: this.deps.idGenerator.nextId(),
            batchId: null,
            source,
            conversationKey: null,
            targetBotId: null,
            eventType: 'poll_error',
            status: 'error',
            latencyMs,
            detail: {
              error: safeError,
              consecutiveFailures,
            },
            createdAt: finishIso,
          });
          await this.deps.telemetryRepo.incrementMetric({
            bucketHour,
            pipeline: source,
            metric: 'poll_error',
            countDelta: 1,
            sumLatencyMsDelta: latencyMs,
          });
        } catch {
          // Do not mask the primary poll error or skip poll.failed event if telemetry fails.
        }

        await this.eventBus.publish({
          type: 'poll.failed',
          source,
          error: safeError,
          consecutiveFailures,
        });

        return {
          status: 'failed',
          source,
          error: safeError,
          consecutiveFailures,
        };
      }
    } finally {
      this.inFlightSources.delete(source);
    }
  }
}
