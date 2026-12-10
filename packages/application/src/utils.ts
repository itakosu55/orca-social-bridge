import { DEFAULT_DEBOUNCE_TIMING, type DebounceTimingConfig } from '@orca-social-bridge/domain';
import type { ClockPort, DomainEvent, DomainEventBusPort, IdGeneratorPort } from './ports.js';

export const systemClockPort: ClockPort = {
  nowMs: () => Date.now(),
};

export function toBucketHour(ms: number): string {
  const d = new Date(ms);
  const iso = d.toISOString();
  return `${iso.slice(0, 13)}:00:00Z`;
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]{4,}/g, 'whsec_[REDACTED]')
    .replace(/\borcawh_[A-Za-z0-9._-]{4,}/g, 'orcawh_[REDACTED]')
    .slice(0, 500);
}

/**
 * Formats a webhook URL for diagnostics without exposing query params,
 * embedded credentials, or secret token path segments.
 */
export function describeSafeWebhookTarget(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const segments = parsed.pathname.split('/').filter((s) => s.length > 0);
    if (segments.length === 0) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    if (segments[0] === 'hooks' && segments.length >= 2 && /^wh_[A-Za-z0-9_-]+$/.test(segments[1]!)) {
      const hookId = segments[1]!;
      return segments.length > 2
        ? `${parsed.protocol}//${parsed.host}/hooks/${hookId}/[REDACTED]`
        : `${parsed.protocol}//${parsed.host}/hooks/${hookId}`;
    }
    return `${parsed.protocol}//${parsed.host}/[REDACTED]`;
  } catch {
    return '[invalid-url]';
  }
}

/**
 * Resolves effective debounce timing by applying rule overrides on top of
 * daemon defaults and falling back to domain defaults.
 */
export function resolveEffectiveDebounceTiming(
  overrides: {
    slidingWindowMs?: number;
    maxWaitMs?: number;
    startupGraceMs?: number;
    deliverHandled?: boolean;
  },
  defaultTiming?: Partial<DebounceTimingConfig>,
): DebounceTimingConfig {
  return {
    slidingWindowMs:
      overrides.slidingWindowMs ??
      defaultTiming?.slidingWindowMs ??
      DEFAULT_DEBOUNCE_TIMING.slidingWindowMs,
    maxWaitMs:
      overrides.maxWaitMs ??
      defaultTiming?.maxWaitMs ??
      DEFAULT_DEBOUNCE_TIMING.maxWaitMs,
    startupGraceMs:
      overrides.startupGraceMs ??
      defaultTiming?.startupGraceMs ??
      DEFAULT_DEBOUNCE_TIMING.startupGraceMs,
    deliverHandled:
      overrides.deliverHandled ??
      defaultTiming?.deliverHandled ??
      DEFAULT_DEBOUNCE_TIMING.deliverHandled,
  };
}

export interface InMemoryDomainEventBusOptions {
  onError?: (err: unknown, event: DomainEvent) => void;
}

export class InMemoryDomainEventBus implements DomainEventBusPort {
  private readonly handlers = new Set<(event: DomainEvent) => Promise<void> | void>();

  constructor(private readonly options: InMemoryDomainEventBusOptions = {}) {}

  async publish(event: DomainEvent): Promise<void> {
    for (const handler of [...this.handlers]) {
      try {
        await handler(event);
      } catch (err) {
        if (this.options.onError) {
          this.options.onError(err, event);
        }
      }
    }
  }

  subscribe(handler: (event: DomainEvent) => Promise<void> | void): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  subscribeType<T extends DomainEvent['type']>(
    type: T,
    handler: (event: Extract<DomainEvent, { type: T }>) => Promise<void> | void,
  ): () => void {
    return this.subscribe(async (event) => {
      if (event.type === type) {
        await handler(event as Extract<DomainEvent, { type: T }>);
      }
    });
  }
}

export const noopEventBus: DomainEventBusPort = {
  publish: () => undefined,
  subscribe: () => () => undefined,
};

export class CounterIdGenerator implements IdGeneratorPort {
  private seq = 0;

  constructor(private readonly prefix = 'id') {}

  nextId(): string {
    this.seq += 1;
    return `${this.prefix}_${this.seq}`;
  }
}

/**
 * Generates globally unique IDs backed by crypto.randomUUID().
 * Safe across process restarts without persistent counter state.
 */
export class UuidIdGenerator implements IdGeneratorPort {
  constructor(private readonly prefix = 'id') {}

  nextId(): string {
    const uuid =
      typeof globalThis.crypto?.randomUUID === 'function'
        ? globalThis.crypto.randomUUID()
        : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    return `${this.prefix}_${uuid}`;
  }
}
