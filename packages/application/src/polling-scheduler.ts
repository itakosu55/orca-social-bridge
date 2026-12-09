import type { SourceType } from '@orca-social-bridge/domain';
import type {
  ClockPort,
  ConfigRepositoryPort,
  DomainEventBusPort,
  PollableSourceAdapterPort,
  PollerCursorRepositoryPort,
  SourceHealthSnapshot,
} from './ports.js';
import type { RunScheduledPollResult, RunScheduledPollUseCase } from './use-cases/run-scheduled-poll.js';
import { sanitizeErrorMessage, systemClockPort } from './utils.js';

export type PollerAuthStatus =
  | 'ok'
  | 'mfa_required'
  | 'auth_failed'
  | 'auth_required'
  | 'disabled'
  | 'unknown';

export interface PollerRuntimeState {
  source: SourceType;
  displayName: string;
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  cooldownMs: number;
  lastPolledAt: string | null;
  nextPollAt: string | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  authStatus: PollerAuthStatus;
  healthDetail?: Record<string, unknown>;
}

export interface PollerSourceRegistrationOptions {
  enabled?: boolean;
  intervalMs?: number;
  cooldownMs?: number;
  initialDelayMs?: number;
}

export interface PollerTimerPort {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimerPort: PollerTimerPort = {
  setTimeout(fn, ms) {
    const handle = globalThis.setTimeout(fn, ms);
    if (typeof handle === 'object' && handle !== null && 'unref' in handle && typeof handle.unref === 'function') {
      handle.unref();
    }
    return handle;
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface PollingSchedulerDeps {
  pollUseCase: RunScheduledPollUseCase;
  cursorRepo: PollerCursorRepositoryPort;
  configRepo?: ConfigRepositoryPort;
  eventBus?: DomainEventBusPort;
  clock?: ClockPort;
  timer?: PollerTimerPort;
  defaultIntervalMs?: number;
  onStateChange?: (state: PollerRuntimeState) => void;
}

interface ManagedPollerEntry {
  adapter: PollableSourceAdapterPort;
  enabled: boolean;
  running: boolean;
  intervalMs: number;
  cooldownMs: number;
  initialDelayMs: number;
  lastPolledAt: string | null;
  nextPollAt: string | null;
  lastLatencyMs: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  authStatus: PollerAuthStatus;
  healthDetail?: Record<string, unknown>;
  timerHandle: unknown;
  inFlightPromise: Promise<RunScheduledPollResult> | null;
}

function mapHealthToAuthStatus(health: SourceHealthSnapshot, enabled: boolean): PollerAuthStatus {
  if (!enabled || health.status === 'disabled') {
    return 'disabled';
  }
  const detailAuth = health.detail?.authState;
  if (detailAuth === 'ok' || detailAuth === 'mfa_required' || detailAuth === 'auth_failed') {
    return detailAuth;
  }
  if (health.status === 'auth_required') {
    return 'auth_required';
  }
  if (health.status === 'healthy' || health.status === 'degraded') {
    return 'ok';
  }
  return 'unknown';
}

function toPublicState(entry: ManagedPollerEntry): PollerRuntimeState {
  return {
    source: entry.adapter.manifest.source,
    displayName: entry.adapter.manifest.displayName,
    enabled: entry.enabled,
    running: entry.running,
    intervalMs: entry.intervalMs,
    cooldownMs: entry.cooldownMs,
    lastPolledAt: entry.lastPolledAt,
    nextPollAt: entry.nextPollAt,
    lastLatencyMs: entry.lastLatencyMs,
    consecutiveFailures: entry.consecutiveFailures,
    lastError: entry.lastError,
    authStatus: entry.authStatus,
    ...(entry.healthDetail ? { healthDetail: structuredClone(entry.healthDetail) } : {}),
  };
}

/**
 * Unified scheduler driving RunScheduledPollUseCase across all registered PollableSourceAdapterPort adapters.
 * Tracks per-source runtime metrics/status and supports manual triggers and hot-reloading from config updates.
 */
export class PollingScheduler {
  private readonly clock: ClockPort;
  private readonly timer: PollerTimerPort;
  private readonly defaultIntervalMs: number;
  private readonly entries = new Map<string, ManagedPollerEntry>();
  private unsubscribeBus: (() => void) | null = null;
  private started = false;

  constructor(private readonly deps: PollingSchedulerDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.timer = deps.timer ?? defaultTimerPort;
    this.defaultIntervalMs = Math.max(1_000, deps.defaultIntervalMs ?? 180_000);
  }

  registerAdapter(
    adapter: PollableSourceAdapterPort,
    options: PollerSourceRegistrationOptions = {},
  ): void {
    const source = adapter.manifest.source;
    const existing = this.entries.get(source);
    if (existing?.timerHandle !== undefined) {
      this.timer.clearTimeout(existing.timerHandle);
    }

    const entry: ManagedPollerEntry = {
      adapter,
      enabled: options.enabled ?? true,
      running: false,
      intervalMs: Math.max(1_000, options.intervalMs ?? this.defaultIntervalMs),
      cooldownMs: Math.max(0, options.cooldownMs ?? 0),
      initialDelayMs: Math.max(0, options.initialDelayMs ?? 0),
      lastPolledAt: existing?.lastPolledAt ?? null,
      nextPollAt: null,
      lastLatencyMs: existing?.lastLatencyMs ?? null,
      consecutiveFailures: existing?.consecutiveFailures ?? 0,
      lastError: existing?.lastError ?? null,
      authStatus: options.enabled === false ? 'disabled' : 'ok',
      timerHandle: undefined,
      inFlightPromise: null,
    };

    this.entries.set(source, entry);
    void this.syncEntryFromCursorAndHealth(entry);

    if (this.started && entry.enabled) {
      this.scheduleNext(entry, entry.initialDelayMs > 0 ? entry.initialDelayMs : entry.intervalMs);
    }
  }

  hasSource(source: SourceType): boolean {
    return this.entries.has(source);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (this.deps.configRepo) {
      const snap = await this.deps.configRepo.getSnapshot();
      this.applyConfigEntries(snap.entries);
    }

    if (this.deps.eventBus && !this.unsubscribeBus) {
      this.unsubscribeBus = this.deps.eventBus.subscribe(async (event) => {
        if (event.type === 'config.updated' && this.deps.configRepo) {
          const snap = await this.deps.configRepo.getSnapshot();
          this.applyConfigEntries(snap.entries);
        }
      });
    }

    for (const entry of this.entries.values()) {
      await this.syncEntryFromCursorAndHealth(entry);
      if (entry.enabled) {
        this.scheduleNext(entry, entry.initialDelayMs > 0 ? entry.initialDelayMs : entry.intervalMs);
      }
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }

    const activePromises: Array<Promise<unknown>> = [];
    for (const entry of this.entries.values()) {
      if (entry.timerHandle !== undefined) {
        this.timer.clearTimeout(entry.timerHandle);
        entry.timerHandle = undefined;
      }
      entry.nextPollAt = null;
      if (entry.inFlightPromise) {
        activePromises.push(entry.inFlightPromise.catch(() => undefined));
      }
    }
    if (activePromises.length > 0) {
      await Promise.all(activePromises);
    }
  }

  updateSourceConfig(
    source: SourceType,
    config: { enabled?: boolean; intervalMs?: number; cooldownMs?: number },
  ): PollerRuntimeState | null {
    const entry = this.entries.get(source);
    if (!entry) return null;

    if (typeof config.enabled === 'boolean') {
      entry.enabled = config.enabled;
    }
    if (typeof config.intervalMs === 'number' && Number.isFinite(config.intervalMs) && config.intervalMs >= 1_000) {
      entry.intervalMs = Math.floor(config.intervalMs);
    }
    if (typeof config.cooldownMs === 'number' && Number.isFinite(config.cooldownMs) && config.cooldownMs >= 0) {
      entry.cooldownMs = Math.floor(config.cooldownMs);
    }

    if (entry.timerHandle !== undefined) {
      this.timer.clearTimeout(entry.timerHandle);
      entry.timerHandle = undefined;
    }

    if (!entry.enabled) {
      entry.nextPollAt = null;
      entry.authStatus = 'disabled';
    } else {
      if (entry.authStatus === 'disabled') {
        entry.authStatus = 'ok';
      }
      if (this.started) {
        this.scheduleNext(entry, entry.intervalMs);
      }
    }

    const state = toPublicState(entry);
    this.deps.onStateChange?.(state);
    return state;
  }

  applyConfigEntries(entries: Record<string, unknown>): void {
    const pollersBlock =
      entries.pollers && typeof entries.pollers === 'object' && !Array.isArray(entries.pollers)
        ? (entries.pollers as Record<string, unknown>)
        : null;

    for (const source of this.entries.keys()) {
      const fromNested =
        pollersBlock &&
        pollersBlock[source] &&
        typeof pollersBlock[source] === 'object' &&
        !Array.isArray(pollersBlock[source])
          ? (pollersBlock[source] as Record<string, unknown>)
          : null;

      const flatKey = `pollers.${source}`;
      const fromFlat =
        entries[flatKey] && typeof entries[flatKey] === 'object' && !Array.isArray(entries[flatKey])
          ? (entries[flatKey] as Record<string, unknown>)
          : null;

      const enabledDot = entries[`pollers.${source}.enabled`];
      const intervalDot = entries[`pollers.${source}.intervalMs`];
      const cooldownDot = entries[`pollers.${source}.cooldownMs`];

      const merged: { enabled?: boolean; intervalMs?: number; cooldownMs?: number } = {};
      for (const cfg of [fromNested, fromFlat]) {
        if (!cfg) continue;
        if (typeof cfg.enabled === 'boolean') merged.enabled = cfg.enabled;
        if (typeof cfg.intervalMs === 'number') merged.intervalMs = cfg.intervalMs;
        if (typeof cfg.cooldownMs === 'number') merged.cooldownMs = cfg.cooldownMs;
      }
      if (typeof enabledDot === 'boolean') merged.enabled = enabledDot;
      if (typeof intervalDot === 'number') merged.intervalMs = intervalDot;
      if (typeof cooldownDot === 'number') merged.cooldownMs = cooldownDot;

      if (Object.keys(merged).length > 0) {
        this.updateSourceConfig(source, merged);
      }
    }
  }

  async triggerPollNow(
    source: SourceType,
    options: { force?: boolean } = {},
  ): Promise<RunScheduledPollResult> {
    const entry = this.entries.get(source);
    if (!entry) {
      throw new Error(`Unknown pollable source: ${source}`);
    }

    if (entry.inFlightPromise) {
      return { status: 'skipped_locked', source };
    }

    const startMs = this.clock.nowMs();
    entry.running = true;
    this.deps.onStateChange?.(toPublicState(entry));

    const runPromise = (async (): Promise<RunScheduledPollResult> => {
      try {
        const result = await this.deps.pollUseCase.execute(entry.adapter, {
          force: options.force ?? true,
          cooldownMs: options.force === false ? entry.cooldownMs : 0,
        });
        const finishMs = this.clock.nowMs();
        entry.lastLatencyMs = Math.max(0, finishMs - startMs);
        await this.syncEntryFromCursorAndHealth(entry);
        return result;
      } catch (err) {
        const finishMs = this.clock.nowMs();
        entry.lastLatencyMs = Math.max(0, finishMs - startMs);
        entry.lastError = sanitizeErrorMessage(err);
        entry.consecutiveFailures += 1;
        return {
          status: 'failed',
          source,
          error: entry.lastError,
          consecutiveFailures: entry.consecutiveFailures,
        };
      } finally {
        entry.running = false;
        entry.inFlightPromise = null;
        if (this.started && entry.enabled) {
          this.scheduleNext(entry, entry.intervalMs);
        }
        this.deps.onStateChange?.(toPublicState(entry));
      }
    })();

    entry.inFlightPromise = runPromise;
    return runPromise;
  }

  async getStatus(source?: SourceType): Promise<PollerRuntimeState[]> {
    if (source !== undefined) {
      const entry = this.entries.get(source);
      if (!entry) return [];
      await this.syncEntryFromCursorAndHealth(entry);
      return [toPublicState(entry)];
    }

    const out: PollerRuntimeState[] = [];
    for (const entry of this.entries.values()) {
      await this.syncEntryFromCursorAndHealth(entry);
      out.push(toPublicState(entry));
    }
    return out;
  }

  getSnapshotSync(source?: SourceType): PollerRuntimeState[] {
    if (source !== undefined) {
      const entry = this.entries.get(source);
      return entry ? [toPublicState(entry)] : [];
    }
    return [...this.entries.values()].map(toPublicState);
  }

  private scheduleNext(entry: ManagedPollerEntry, delayMs: number): void {
    if (entry.timerHandle !== undefined) {
      this.timer.clearTimeout(entry.timerHandle);
      entry.timerHandle = undefined;
    }
    if (!this.started || !entry.enabled) {
      entry.nextPollAt = null;
      return;
    }
    const safeDelay = Math.max(50, Math.floor(delayMs));
    const nextMs = this.clock.nowMs() + safeDelay;
    entry.nextPollAt = new Date(nextMs).toISOString();
    entry.timerHandle = this.timer.setTimeout(() => {
      entry.timerHandle = undefined;
      if (!this.started || !entry.enabled) return;
      void this.triggerPollNow(entry.adapter.manifest.source, { force: false });
    }, safeDelay);
  }

  private async syncEntryFromCursorAndHealth(entry: ManagedPollerEntry): Promise<void> {
    const cursor = await this.deps.cursorRepo.getCursor(entry.adapter.manifest.source);
    if (cursor) {
      entry.lastPolledAt = cursor.lastPolledAt;
      entry.consecutiveFailures = cursor.consecutiveFailures;
      entry.lastError = cursor.lastError;
    }
    try {
      const health = await entry.adapter.getHealth();
      entry.authStatus = mapHealthToAuthStatus(health, entry.enabled);
      entry.healthDetail = health.detail;
      if (health.lastError && !entry.lastError) {
        entry.lastError = health.lastError;
      }
    } catch (err) {
      entry.authStatus = entry.enabled ? 'unknown' : 'disabled';
      entry.lastError = entry.lastError ?? sanitizeErrorMessage(err);
    }
  }
}
