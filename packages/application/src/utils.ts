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
    .slice(0, 500);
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
