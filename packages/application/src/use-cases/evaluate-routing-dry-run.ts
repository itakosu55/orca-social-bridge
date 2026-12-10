import {
  BOT_DIRECTORY_CONFIG_KEY,
  buildThinTriggerPayload,
  DebounceWindow,
  evaluateRoutingTable,
  parseBotDirectoryConfig,
  parseCanonicalEnvelope,
  parseRoutingTable,
  resolveBotDisplayName,
  type CanonicalEnvelope,
  type RoutingDecision,
  type RoutingTable,
  type ThinTriggerPayload,
} from '@orca-social-bridge/domain';
import type { SourceType } from '@orca-social-bridge/domain';
import type { ClockPort, CommunicationRepositoryPort, ConfigRepositoryPort } from '../ports.js';
import { systemClockPort } from '../utils.js';

export interface EvaluateRoutingDryRunDeps {
  communicationRepo: CommunicationRepositoryPort;
  configRepo: ConfigRepositoryPort;
  clock?: ClockPort;
}

export interface EvaluateRoutingDryRunInput {
  envelope?: unknown;
  source?: SourceType;
  itemKey?: string;
  routingTable?: RoutingTable;
  recentContextLimit?: number;
  maxDigestChars?: number;
}

export interface EvaluateRoutingDryRunOutput {
  envelope: CanonicalEnvelope;
  decision: RoutingDecision;
  previewPayload: ThinTriggerPayload | null;
}

const DEFAULT_EMPTY_TABLE: RoutingTable = {
  version: 1,
  defaultAction: { type: 'store_only', reason: 'no_routing_table_configured' },
  rules: [],
};

export class EvaluateRoutingDryRunUseCase {
  private readonly clock: ClockPort;

  constructor(private readonly deps: EvaluateRoutingDryRunDeps) {
    this.clock = deps.clock ?? systemClockPort;
  }

  async execute(input: EvaluateRoutingDryRunInput): Promise<EvaluateRoutingDryRunOutput> {
    const envelope = await this.resolveEnvelope(input);
    const routingTable = await this.resolveRoutingTable(input.routingTable);
    const decision = evaluateRoutingTable(routingTable, envelope);

    let previewPayload: ThinTriggerPayload | null = null;
    if (decision.action.type === 'deliver') {
      const nowMs = this.clock.nowMs();
      const window = DebounceWindow.create({
        batchId: `dry_run_${envelope.itemKey}`,
        source: envelope.source,
        conversationKey: envelope.conversationKey,
        targetBotId: decision.action.targetBotId,
        webhookRef: decision.action.webhookRef,
        nowMs,
        timing: {
          slidingWindowMs: decision.action.debouncePolicy?.slidingWindowMs ?? 1_800_000,
          maxWaitMs: decision.action.debouncePolicy?.maxWaitMs ?? 5_400_000,
          startupGraceMs: decision.action.debouncePolicy?.startupGraceMs ?? 60_000,
          deliverHandled: decision.action.deliverHandled ?? true,
        },
      });
      window.enqueue(envelope, {
        nowMs,
        immediate: decision.action.debouncePolicy?.immediate,
      });

      const recentContext = await this.deps.communicationRepo.getRecentContext(
        envelope.conversationKey,
        input.recentContextLimit ?? 10,
      );

      let targetBotName: string | undefined;
      try {
        const rawDir = await this.deps.configRepo.getEntry<unknown>(BOT_DIRECTORY_CONFIG_KEY);
        if (rawDir !== null && rawDir !== undefined) {
          const parsedDir = parseBotDirectoryConfig(rawDir);
          const resolved = resolveBotDisplayName(decision.action.targetBotId, parsedDir);
          if (resolved && resolved !== decision.action.targetBotId) {
            targetBotName = resolved;
          }
        }
      } catch {
        // Non-fatal
      }

      previewPayload = buildThinTriggerPayload(window.snapshot(), {
        targetBotId: decision.action.targetBotId,
        targetBotName,
        maxDigestChars: input.maxDigestChars,
        recentContext,
        nowMs,
      });
    }

    return {
      envelope,
      decision,
      previewPayload,
    };
  }

  private async resolveEnvelope(input: EvaluateRoutingDryRunInput): Promise<CanonicalEnvelope> {
    if (input.envelope !== undefined) {
      return parseCanonicalEnvelope(input.envelope);
    }
    if (input.source && input.itemKey) {
      const stored = await this.deps.communicationRepo.getEnvelopeByItemKey(
        input.source,
        input.itemKey,
      );
      if (!stored) {
        throw new Error(`Envelope not found for source=${input.source}, itemKey=${input.itemKey}`);
      }
      return stored;
    }
    throw new Error('Either envelope or (source, itemKey) must be provided for dry-run evaluation');
  }

  private async resolveRoutingTable(override?: RoutingTable): Promise<RoutingTable> {
    if (override) {
      return override;
    }
    const stored = await this.deps.configRepo.getEntry<unknown>('routing.table');
    if (!stored) {
      return DEFAULT_EMPTY_TABLE;
    }
    return parseRoutingTable(stored);
  }
}
