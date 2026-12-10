import type { CanonicalEnvelope, SourceType } from './envelope.js';

export type HandlingStatus =
  | 'unreplied'
  | 'owner_replied'
  | 'owner_acknowledged'
  | 'peer_handled'
  | 'informational';

export type HandlingSignalType =
  | 'owner_replied'
  | 'owner_acknowledged'
  | 'peer_handled'
  | 'informational';

export interface DebounceTimingConfig {
  /** Sliding window delay after the latest activity (ms). Default: 30 minutes (1,800,000). */
  slidingWindowMs: number;
  /** Maximum total wait time from first seen message (ms; 0 = unlimited). Default: 90 minutes (5,400,000). */
  maxWaitMs: number;
  /** Minimum delay after daemon restart/sleep recovery (ms). Default: 60 seconds (60,000). */
  startupGraceMs: number;
  /** Mode 2: deliver handled batches with handlingStatus + requiresReplyDraft=false instead of canceling. */
  deliverHandled: boolean;
}

export const DEFAULT_DEBOUNCE_TIMING: DebounceTimingConfig = {
  slidingWindowMs: 30 * 60 * 1000,
  maxWaitMs: 90 * 60 * 1000,
  startupGraceMs: 60 * 1000,
  deliverHandled: true,
};

export type DebounceBatchLifecycle = 'open' | 'flushing' | 'delivered' | 'canceled';

export interface DebounceWindowState {
  batchId: string;
  source: SourceType;
  conversationKey: string;
  targetBotId: string;
  webhookRef: string;
  status: DebounceBatchLifecycle;
  handlingStatus: HandlingStatus;
  requiresReplyDraft: boolean;
  timing: DebounceTimingConfig;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  dueAtMs: number;
  maxWaitAtMs: number | null;
  immediateBypass: boolean;
  flushedByMaxWait: boolean;
  restoredAfterRestart: boolean;
  startupGraceDueAtMs?: number | null;
  handledAtMs: number | null;
  handlingSignals: string[];
  cancelReason: string | null;
  envelopes: CanonicalEnvelope[];
}

export interface CreateDebounceWindowInput {
  batchId: string;
  source: SourceType;
  conversationKey: string;
  targetBotId: string;
  webhookRef: string;
  nowMs: number;
  timing?: Partial<DebounceTimingConfig>;
}

export interface EnqueueEnvelopeOptions {
  nowMs: number;
  immediate?: boolean;
}

const HANDLING_PRECEDENCE: Record<HandlingStatus, number> = {
  unreplied: 0,
  informational: 1,
  peer_handled: 2,
  owner_acknowledged: 3,
  owner_replied: 4,
};

function isInformationalOnlyEnvelope(envelope: CanonicalEnvelope): boolean {
  if (envelope.signals.length === 0) {
    return false;
  }
  return envelope.signals.every((s) => s === 'activity_only');
}

function deriveRequiresReplyDraft(status: HandlingStatus): boolean {
  return status === 'unreplied';
}

/**
 * Unified pure DebounceWindow aggregate implementing Sliding Window, Max Wait cap,
 * Startup Grace, immediate urgent bypass, and 2-mode handling status transitions.
 */
export class DebounceWindow {
  private state: DebounceWindowState;

  private constructor(state: DebounceWindowState) {
    this.state = structuredClone(state);
  }

  static create(input: CreateDebounceWindowInput): DebounceWindow {
    const timing: DebounceTimingConfig = {
      slidingWindowMs: input.timing?.slidingWindowMs ?? DEFAULT_DEBOUNCE_TIMING.slidingWindowMs,
      maxWaitMs: input.timing?.maxWaitMs ?? DEFAULT_DEBOUNCE_TIMING.maxWaitMs,
      startupGraceMs: input.timing?.startupGraceMs ?? DEFAULT_DEBOUNCE_TIMING.startupGraceMs,
      deliverHandled: input.timing?.deliverHandled ?? DEFAULT_DEBOUNCE_TIMING.deliverHandled,
    };

    const maxWaitAtMs = timing.maxWaitMs > 0 ? input.nowMs + timing.maxWaitMs : null;
    const rawDue = input.nowMs + timing.slidingWindowMs;
    const dueAtMs = maxWaitAtMs !== null ? Math.min(rawDue, maxWaitAtMs) : rawDue;

    return new DebounceWindow({
      batchId: input.batchId,
      source: input.source,
      conversationKey: input.conversationKey,
      targetBotId: input.targetBotId,
      webhookRef: input.webhookRef,
      status: 'open',
      handlingStatus: 'unreplied',
      requiresReplyDraft: true,
      timing,
      firstSeenAtMs: input.nowMs,
      lastSeenAtMs: input.nowMs,
      dueAtMs,
      maxWaitAtMs,
      immediateBypass: timing.slidingWindowMs === 0,
      flushedByMaxWait: maxWaitAtMs !== null && rawDue >= maxWaitAtMs,
      restoredAfterRestart: false,
      startupGraceDueAtMs: null,
      handledAtMs: null,
      handlingSignals: [],
      cancelReason: null,
      envelopes: [],
    });
  }

  static restore(snapshot: DebounceWindowState): DebounceWindow {
    return new DebounceWindow(snapshot);
  }

  get batchId(): string {
    return this.state.batchId;
  }

  get status(): DebounceBatchLifecycle {
    return this.state.status;
  }

  get handlingStatus(): HandlingStatus {
    return this.state.handlingStatus;
  }

  get requiresReplyDraft(): boolean {
    return this.state.requiresReplyDraft;
  }

  get dueAtMs(): number {
    return this.state.dueAtMs;
  }

  get maxWaitAtMs(): number | null {
    return this.state.maxWaitAtMs;
  }

  /**
   * Enqueues an envelope into the window, deduplicating by itemKey.
   * Owner envelopes transition handling state to owner_replied rather than creating an unreplied trigger.
   */
  enqueue(envelope: CanonicalEnvelope, options: EnqueueEnvelopeOptions): { added: boolean; deduplicated: boolean } {
    if (this.state.status !== 'open') {
      return { added: false, deduplicated: false };
    }

    if (this.state.envelopes.some((e) => e.itemKey === envelope.itemKey)) {
      return { added: false, deduplicated: true };
    }

    const nowMs = options.nowMs;

    if (envelope.sender.kind === 'owner') {
      this.markHandling('owner_replied', nowMs, `owner_message:${envelope.itemKey}`);
      return { added: false, deduplicated: false };
    }

    const wasEmpty = this.state.envelopes.length === 0;
    this.state.envelopes.push(structuredClone(envelope));
    this.state.lastSeenAtMs = Math.max(this.state.lastSeenAtMs, nowMs);

    if (wasEmpty) {
      if (isInformationalOnlyEnvelope(envelope)) {
        this.state.handlingStatus = 'informational';
        this.state.requiresReplyDraft = false;
        this.state.handlingSignals.push(`informational:${envelope.itemKey}`);
      }
    } else if (
      this.state.handlingStatus === 'informational' &&
      !isInformationalOnlyEnvelope(envelope)
    ) {
      // An actionable follow-up message upgrades an informational-only batch to unreplied.
      this.state.handlingStatus = 'unreplied';
      this.state.requiresReplyDraft = true;
    }

    const shouldBypass =
      options.immediate === true ||
      envelope.signals.includes('urgent') ||
      this.state.timing.slidingWindowMs === 0;

    if (shouldBypass) {
      this.state.immediateBypass = true;
      this.state.dueAtMs = nowMs;
      return { added: true, deduplicated: false };
    }

    if (!this.state.immediateBypass) {
      const candidateDue = nowMs + this.state.timing.slidingWindowMs;
      if (this.state.maxWaitAtMs !== null && candidateDue >= this.state.maxWaitAtMs) {
        this.state.dueAtMs = this.state.maxWaitAtMs;
        this.state.flushedByMaxWait = true;
      } else {
        this.state.dueAtMs = candidateDue;
      }
    }

    return { added: true, deduplicated: false };
  }

  /**
   * Transitions the handling state of this batch (supports 2-mode delivery vs cancellation).
   */
  markHandling(signal: HandlingSignalType, nowMs: number, detail?: string): void {
    if (this.state.status !== 'open') {
      return;
    }

    const nextRank = HANDLING_PRECEDENCE[signal];
    const currentRank = HANDLING_PRECEDENCE[this.state.handlingStatus];
    if (nextRank >= currentRank) {
      this.state.handlingStatus = signal;
      this.state.requiresReplyDraft = deriveRequiresReplyDraft(signal);
      if (signal !== 'informational' && this.state.handledAtMs === null) {
        this.state.handledAtMs = nowMs;
      }
    }

    if (detail && !this.state.handlingSignals.includes(detail)) {
      this.state.handlingSignals.push(detail);
    } else if (!detail && !this.state.handlingSignals.includes(signal)) {
      this.state.handlingSignals.push(signal);
    }

    if (
      !this.state.timing.deliverHandled &&
      (signal === 'owner_replied' || signal === 'owner_acknowledged' || signal === 'peer_handled')
    ) {
      this.cancel(`handled:${signal}`, nowMs);
    }
  }

  /**
   * Protects restored pending batches after daemon restart/sleep so reply checks can settle first.
   */
  applyStartupGrace(nowMs: number): void {
    if (this.state.status !== 'open' || this.state.immediateBypass) {
      return;
    }
    this.state.restoredAfterRestart = true;
    const graceDue = nowMs + this.state.timing.startupGraceMs;
    const prevGrace = this.state.startupGraceDueAtMs ?? null;
    this.state.startupGraceDueAtMs = prevGrace !== null ? Math.max(prevGrace, graceDue) : graceDue;
    if (graceDue > this.state.dueAtMs) {
      this.state.dueAtMs = graceDue;
    }
  }

  isDue(nowMs: number): boolean {
    return this.state.status === 'open' && nowMs >= this.state.dueAtMs;
  }

  flushNow(nowMs: number): DebounceWindowState {
    if (this.state.status === 'open') {
      this.state.dueAtMs = Math.min(this.state.dueAtMs, nowMs);
      this.state.immediateBypass = true;
    }
    return this.snapshot();
  }

  markFlushing(): void {
    if (this.state.status === 'open') {
      this.state.status = 'flushing';
    }
  }

  markDelivered(): void {
    if (this.state.status === 'open' || this.state.status === 'flushing') {
      this.state.status = 'delivered';
    }
  }

  reopen(): void {
    if (this.state.status === 'flushing' || this.state.status === 'canceled') {
      this.state.status = 'open';
      this.state.cancelReason = null;
    }
  }

  cancel(reason: string, _nowMs: number): void {
    if (this.state.status === 'open' || this.state.status === 'flushing') {
      this.state.status = 'canceled';
      this.state.cancelReason = reason;
    }
  }

  /**
   * Updates the delivery target and optional timing policy on a batch
   * when routing rules change or a batch is replayed.
   */
  reroute(
    targetBotId: string,
    webhookRef: string,
    timing?: Partial<DebounceTimingConfig>,
    options?: { nowMs?: number; immediate?: boolean },
  ): void {
    const previousGraceFloor =
      this.state.startupGraceDueAtMs ??
      (this.state.restoredAfterRestart && this.state.timing.startupGraceMs > 0
        ? this.state.dueAtMs
        : null);

    this.state.targetBotId = targetBotId;
    this.state.webhookRef = webhookRef;
    if (!timing && options?.immediate !== true) {
      return;
    }

    const nextTiming: DebounceTimingConfig = {
      slidingWindowMs: timing?.slidingWindowMs ?? this.state.timing.slidingWindowMs,
      maxWaitMs: timing?.maxWaitMs ?? this.state.timing.maxWaitMs,
      startupGraceMs: timing?.startupGraceMs ?? this.state.timing.startupGraceMs,
      deliverHandled: timing?.deliverHandled ?? this.state.timing.deliverHandled,
    };
    this.state.timing = nextTiming;

    const maxWaitAtMs =
      nextTiming.maxWaitMs > 0 ? this.state.firstSeenAtMs + nextTiming.maxWaitMs : null;
    this.state.maxWaitAtMs = maxWaitAtMs;

    if (this.state.status === 'open' && !this.state.immediateBypass) {
      if (options?.immediate === true || nextTiming.slidingWindowMs === 0) {
        this.state.immediateBypass = true;
        this.state.dueAtMs =
          options?.immediate === true && options.nowMs !== undefined
            ? Math.min(this.state.dueAtMs, options.nowMs)
            : this.state.lastSeenAtMs;
        this.state.flushedByMaxWait = false;
      } else {
        const rawDue = this.state.lastSeenAtMs + nextTiming.slidingWindowMs;
        const capReached = maxWaitAtMs !== null && rawDue >= maxWaitAtMs;
        const candidateDue = capReached ? maxWaitAtMs : rawDue;
        if (previousGraceFloor !== null && previousGraceFloor > candidateDue) {
          this.state.dueAtMs = previousGraceFloor;
          this.state.flushedByMaxWait = false;
        } else {
          this.state.dueAtMs = candidateDue;
          this.state.flushedByMaxWait = capReached;
        }
      }
    }

    if (
      !nextTiming.deliverHandled &&
      (this.state.handlingStatus === 'owner_replied' ||
        this.state.handlingStatus === 'owner_acknowledged' ||
        this.state.handlingStatus === 'peer_handled')
    ) {
      this.cancel(`handled:${this.state.handlingStatus}`, this.state.handledAtMs ?? this.state.lastSeenAtMs);
    }
  }

  snapshot(): DebounceWindowState {
    return structuredClone(this.state);
  }
}
