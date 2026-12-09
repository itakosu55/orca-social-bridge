export type ExtensionConnectionStage =
  | 'disconnected'
  | 'no_target_tab'
  | 'cdp_detached'
  | 'gateway_ready';

export type ExtensionConnectionHealth = 'connected' | 'degraded' | 'disconnected';

export interface ExtensionTabHeartbeat {
  tabId: number | string;
  url: string;
  cdpAttached: boolean;
  gatewayReady: boolean;
  guildCount: number;
}

export interface ExtensionHeartbeatPayload {
  extensionVersion: string;
  autoAttachEnabled: boolean;
  tabs: ExtensionTabHeartbeat[];
  decodeErrors: number;
  queueDepth: number;
  targetTabCount?: number;
  attachedTabId?: number | null;
  lastCdpFrameAt?: string | null;
  sentEventsCount?: number;
  lastError?: string | null;
  detachReason?: string | null;
  reason?: string | null;
}

export interface ExtensionLiveStatus {
  stage: ExtensionConnectionStage;
  connectionStatus: ExtensionConnectionHealth;
  connected: boolean;
  degraded: boolean;
  stale: boolean;
  degradedThresholdMs: number;
  stalenessThresholdMs: number;
  lastHeartbeatAt: string | null;
  ageMs: number | null;
  lastHeartbeatAgeMs: number | null;
  extensionVersion: string | null;
  autoAttachEnabled: boolean | null;
  tabs: ExtensionTabHeartbeat[];
  tabsCount: number;
  targetTabCount: number;
  attachedTabId: number | null;
  cdpAttachedCount: number;
  gatewayReadyCount: number;
  totalGuildCount: number;
  decodeErrors: number;
  queueDepth: number;
  lastCdpFrameAt: string | null;
  sentEventsCount: number;
  lastError: string | null;
  detachReason: string | null;
  lastReason: string | null;
}

export interface ExtensionHeartbeatTrackerOptions {
  degradedThresholdMs?: number;
  stalenessThresholdMs?: number;
  nowMs?: () => number;
  onHeartbeat?: (status: ExtensionLiveStatus) => void;
}

export const DEFAULT_EXTENSION_DEGRADED_MS = 60_000;
export const DEFAULT_EXTENSION_STALENESS_MS = 120_000;

export function parseExtensionHeartbeatPayload(raw: unknown): ExtensionHeartbeatPayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Heartbeat payload must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.extensionVersion !== 'string' || obj.extensionVersion.trim().length === 0) {
    throw new Error('extensionVersion must be a non-empty string');
  }
  if (typeof obj.autoAttachEnabled !== 'boolean') {
    throw new Error('autoAttachEnabled must be a boolean');
  }
  if (!Array.isArray(obj.tabs)) {
    throw new Error('tabs must be an array');
  }

  const tabs: ExtensionTabHeartbeat[] = [];
  for (let i = 0; i < obj.tabs.length; i += 1) {
    const item = obj.tabs[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`tabs[${i}] must be an object`);
    }
    const t = item as Record<string, unknown>;
    const validTabId =
      (typeof t.tabId === 'number' && Number.isInteger(t.tabId)) ||
      (typeof t.tabId === 'string' && t.tabId.trim().length > 0);
    if (!validTabId) {
      throw new Error(`tabs[${i}].tabId must be an integer or non-empty string`);
    }
    if (typeof t.cdpAttached !== 'boolean' || typeof t.gatewayReady !== 'boolean') {
      throw new Error(`tabs[${i}] cdpAttached and gatewayReady must be booleans`);
    }
    const guildCount =
      typeof t.guildCount === 'number' && Number.isInteger(t.guildCount) && t.guildCount >= 0
        ? t.guildCount
        : 0;
    tabs.push({
      tabId: t.tabId as number | string,
      url: typeof t.url === 'string' ? t.url : '',
      cdpAttached: t.cdpAttached,
      gatewayReady: t.gatewayReady,
      guildCount,
    });
  }

  const decodeErrors =
    typeof obj.decodeErrors === 'number' && Number.isInteger(obj.decodeErrors) && obj.decodeErrors >= 0
      ? obj.decodeErrors
      : 0;
  const queueDepth =
    typeof obj.queueDepth === 'number' && Number.isInteger(obj.queueDepth) && obj.queueDepth >= 0
      ? obj.queueDepth
      : 0;
  const targetTabCount =
    typeof obj.targetTabCount === 'number' && Number.isInteger(obj.targetTabCount) && obj.targetTabCount >= 0
      ? obj.targetTabCount
      : tabs.length;

  const firstAttachedNumericTab = tabs.find((t) => t.cdpAttached && typeof t.tabId === 'number');
  const attachedTabId =
    typeof obj.attachedTabId === 'number' && Number.isInteger(obj.attachedTabId)
      ? obj.attachedTabId
      : obj.attachedTabId === null
        ? null
        : typeof firstAttachedNumericTab?.tabId === 'number'
          ? firstAttachedNumericTab.tabId
          : null;

  const lastCdpFrameAt =
    typeof obj.lastCdpFrameAt === 'string' && obj.lastCdpFrameAt.trim().length > 0
      ? obj.lastCdpFrameAt.trim()
      : null;
  const sentEventsCount =
    typeof obj.sentEventsCount === 'number' && Number.isInteger(obj.sentEventsCount) && obj.sentEventsCount >= 0
      ? obj.sentEventsCount
      : 0;
  const lastError =
    typeof obj.lastError === 'string' && obj.lastError.trim().length > 0
      ? obj.lastError.trim().slice(0, 500)
      : null;
  const detachReason =
    typeof obj.detachReason === 'string' && obj.detachReason.trim().length > 0
      ? obj.detachReason.trim().slice(0, 120)
      : null;
  const reason =
    typeof obj.reason === 'string' && obj.reason.trim().length > 0
      ? obj.reason.trim().slice(0, 120)
      : null;

  return {
    extensionVersion: obj.extensionVersion.trim(),
    autoAttachEnabled: obj.autoAttachEnabled,
    tabs,
    decodeErrors,
    queueDepth,
    targetTabCount,
    attachedTabId,
    lastCdpFrameAt,
    sentEventsCount,
    lastError,
    detachReason,
    reason,
  };
}

/**
 * Tracks live heartbeats from the Chrome extension and computes the 4-stage connection status:
 * `disconnected` | `no_target_tab` | `cdp_detached` | `gateway_ready`.
 */
export class ExtensionHeartbeatTracker {
  private readonly degradedThresholdMs: number;
  private readonly stalenessThresholdMs: number;
  private readonly nowMsFn: () => number;
  private readonly onHeartbeat?: (status: ExtensionLiveStatus) => void;

  private lastHeartbeatMs: number | null = null;
  private lastPayload: ExtensionHeartbeatPayload | null = null;
  private degradedEmitted = false;
  private staleEmitted = false;

  constructor(options: ExtensionHeartbeatTrackerOptions = {}) {
    this.stalenessThresholdMs = Math.max(1_000, options.stalenessThresholdMs ?? DEFAULT_EXTENSION_STALENESS_MS);
    const defaultDegradedMs =
      this.stalenessThresholdMs === DEFAULT_EXTENSION_STALENESS_MS
        ? DEFAULT_EXTENSION_DEGRADED_MS
        : Math.max(500, Math.min(this.stalenessThresholdMs - 1, Math.floor(this.stalenessThresholdMs / 2)));
    this.degradedThresholdMs =
      options.degradedThresholdMs !== undefined
        ? Math.max(500, Math.min(this.stalenessThresholdMs, options.degradedThresholdMs))
        : defaultDegradedMs;
    this.nowMsFn = options.nowMs ?? (() => Date.now());
    this.onHeartbeat = options.onHeartbeat;
  }

  recordHeartbeat(rawPayload: unknown): ExtensionLiveStatus {
    const parsed = parseExtensionHeartbeatPayload(rawPayload);
    const now = this.nowMsFn();
    this.lastHeartbeatMs = now;
    this.degradedEmitted = false;
    this.staleEmitted = false;
    this.lastPayload = {
      ...parsed,
      tabs: parsed.tabs.map((t) => ({ ...t })),
    };
    const status = this.getStatus(now);
    this.onHeartbeat?.(status);
    return status;
  }

  /**
   * Returns an `ExtensionLiveStatus` once when a previously connected extension enters
   * `degraded` (beyond `degradedThresholdMs`) or `disconnected` (beyond `stalenessThresholdMs`),
   * allowing SSE listeners to react promptly.
   */
  checkStaleTransition(nowMs = this.nowMsFn()): ExtensionLiveStatus | null {
    if (this.lastHeartbeatMs === null || this.lastPayload === null) {
      return null;
    }
    const status = this.getStatus(nowMs);
    if (status.stale && status.stage === 'disconnected') {
      if (this.staleEmitted) return null;
      this.staleEmitted = true;
      this.degradedEmitted = true;
      return status;
    }
    if (status.degraded && !this.degradedEmitted) {
      this.degradedEmitted = true;
      return status;
    }
    return null;
  }

  getStatus(nowMs = this.nowMsFn()): ExtensionLiveStatus {
    if (this.lastHeartbeatMs === null || this.lastPayload === null) {
      return {
        stage: 'disconnected',
        connectionStatus: 'disconnected',
        connected: false,
        degraded: false,
        stale: true,
        degradedThresholdMs: this.degradedThresholdMs,
        stalenessThresholdMs: this.stalenessThresholdMs,
        lastHeartbeatAt: null,
        ageMs: null,
        lastHeartbeatAgeMs: null,
        extensionVersion: null,
        autoAttachEnabled: null,
        tabs: [],
        tabsCount: 0,
        targetTabCount: 0,
        attachedTabId: null,
        cdpAttachedCount: 0,
        gatewayReadyCount: 0,
        totalGuildCount: 0,
        decodeErrors: 0,
        queueDepth: 0,
        lastCdpFrameAt: null,
        sentEventsCount: 0,
        lastError: null,
        detachReason: null,
        lastReason: null,
      };
    }

    const ageMs = Math.max(0, nowMs - this.lastHeartbeatMs);
    const stale = ageMs > this.stalenessThresholdMs;
    const degraded = !stale && ageMs > this.degradedThresholdMs;
    const connectionStatus: ExtensionConnectionHealth = stale
      ? 'disconnected'
      : degraded
        ? 'degraded'
        : 'connected';
    const tabs = this.lastPayload.tabs.map((t) => ({ ...t }));
    const cdpAttachedCount = tabs.filter((t) => t.cdpAttached).length;
    const gatewayReadyCount = tabs.filter((t) => t.cdpAttached && t.gatewayReady).length;
    const totalGuildCount = tabs.reduce((sum, t) => sum + t.guildCount, 0);

    let stage: ExtensionConnectionStage;
    if (stale) {
      stage = 'disconnected';
    } else if (tabs.length === 0) {
      stage = 'no_target_tab';
    } else if (gatewayReadyCount > 0) {
      stage = 'gateway_ready';
    } else {
      stage = 'cdp_detached';
    }

    return {
      stage,
      connectionStatus,
      connected: !stale,
      degraded,
      stale,
      degradedThresholdMs: this.degradedThresholdMs,
      stalenessThresholdMs: this.stalenessThresholdMs,
      lastHeartbeatAt: new Date(this.lastHeartbeatMs).toISOString(),
      ageMs,
      lastHeartbeatAgeMs: ageMs,
      extensionVersion: this.lastPayload.extensionVersion,
      autoAttachEnabled: this.lastPayload.autoAttachEnabled,
      tabs,
      tabsCount: tabs.length,
      targetTabCount: this.lastPayload.targetTabCount ?? tabs.length,
      attachedTabId: this.lastPayload.attachedTabId ?? null,
      cdpAttachedCount,
      gatewayReadyCount,
      totalGuildCount,
      decodeErrors: this.lastPayload.decodeErrors,
      queueDepth: this.lastPayload.queueDepth,
      lastCdpFrameAt: this.lastPayload.lastCdpFrameAt ?? null,
      sentEventsCount: this.lastPayload.sentEventsCount ?? 0,
      lastError: this.lastPayload.lastError ?? null,
      detachReason: this.lastPayload.detachReason ?? null,
      lastReason: this.lastPayload.reason ?? null,
    };
  }
}
