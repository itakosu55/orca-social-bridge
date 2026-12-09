// Manifest V3 Service Worker: chrome.debugger (CDP Network) 受動監視 + ローカルブリッジ連携コントローラ
// 規約:
// - すべてのリスナーをトップレベルで同期登録する
// - CDP セッション状態は chrome.storage.session、ローカルブリッジ設定は chrome.storage.local に永続化する
// - 完全に受動的な CDP コマンド（Network.enable / Network.getResponseBody）のみ発行する
// - Discord 内部 API の直接呼び出し・自動送信は厳禁
// - Authorization / Cookie / トークン / メール等の機密情報は一切ログ・UI スナップショットに出力しない

import {
  sanitizeUrl,
  type ChannelCoverageStatus,
  type ConversationScope,
  type CrawlPolicy,
  type FiltersFileSchema,
  type IngestBatchPayload,
} from '@orca-social-bridge/core';
import {
  isDecompressionFormatSupported,
  PassiveCdpSession,
  type PassiveCdpSnapshot,
} from '@orca-social-bridge/adapter-discord-cdp';
import {
  BridgeClient,
  checkBridgeHealth,
  createDefaultAutoAttachSettings,
  createDefaultBridgeSettings,
  createEmptyBridgeDeliveryStats,
  normalizeAutoAttachSettings,
  normalizeBridgeSettings,
  postExtensionHeartbeat,
  postIngestBatchToBridge,
  type AutoAttachSettings,
  type BridgeApiResult,
  type BridgeClientSettings,
  type BridgeDeliveryStats,
  type BridgeHealthStats,
} from '@orca-social-bridge/extension-core';
import {
  AUTO_ATTACH_SESSION_STATE_KEY,
  AUTO_ATTACH_SETTINGS_KEY,
  AutoAttachController,
  isDiscordAppUrl,
  shouldTriggerAutoAttachOnTabUpdate,
  type AutoAttachSessionState,
} from './shared/auto-attach.js';
import { normalizeWebConsoleView, openWebConsoleWithTicket } from './shared/console-launcher.js';
import { validateSafeDiscordChannelNavigationUrl } from './shared/coverage-helpers.js';
import {
  createInitialSensorHeartbeatView,
  deriveSensorHeartbeatPayload,
  ensureHeartbeatAlarm,
  HEARTBEAT_ALARM_NAME,
  HEARTBEAT_ALARM_PERIOD_MINUTES,
  HEARTBEAT_INTERVAL_MS,
  isGatewayReadyForAttachedSession,
  SensorHeartbeatScheduler,
  type SensorHeartbeatView,
} from './shared/heartbeat.js';
import { isMatchingOptionsUrl } from './sidepanel/open-options.js';

const SESSION_STORAGE_KEY = 'orcaSocialBridgeSessionState';
const BRIDGE_SETTINGS_KEY = 'orcaSocialBridgeSettings';
const BRIDGE_STATS_KEY = 'orcaSocialBridgeDeliveryStats';
const DAEMON_STATS_KEY = 'orcaSocialBridgeDaemonStats';
const SENSOR_HEARTBEAT_KEY = 'orcaSocialBridgeSensorHeartbeat';
const CDP_PROTOCOL_VERSION = '1.3';

interface SafeBridgeSettingsView {
  enabled: boolean;
  bridgeUrl: string;
  hasToken: boolean;
}

interface ExtensionEnvelope {
  state: PassiveCdpSnapshot;
  bridgeSettings: SafeBridgeSettingsView;
  autoAttachSettings: AutoAttachSettings;
  autoAttachSuppressed: boolean;
  bridgeStats: BridgeDeliveryStats;
  daemonStats: BridgeHealthStats | null;
  sensorHeartbeat: SensorHeartbeatView;
}

const uiPorts = new Set<chrome.runtime.Port>();

let initPromise: Promise<void> | null = null;
let persistScheduled = false;
let persistRunning = false;
let startupEventHandled = false;
let pendingBatchCount = 0;
let lastCdpFrameAt: string | null = null;

let bridgeSettings: BridgeClientSettings = createDefaultBridgeSettings();
let autoAttachSettings: AutoAttachSettings = createDefaultAutoAttachSettings();
let bridgeStats: BridgeDeliveryStats = createEmptyBridgeDeliveryStats();
let daemonStats: BridgeHealthStats | null = null;
let sensorHeartbeat: SensorHeartbeatView = createInitialSensorHeartbeatView();
let bridgeSendQueue: Promise<void> = Promise.resolve();

function toSafeBridgeSettingsView(settings: BridgeClientSettings): SafeBridgeSettingsView {
  return {
    enabled: settings.enabled,
    bridgeUrl: settings.bridgeUrl,
    hasToken: settings.token.trim().length > 0,
  };
}

function getEnvelope(): ExtensionEnvelope {
  return {
    state: session.getSnapshot(),
    bridgeSettings: toSafeBridgeSettingsView(bridgeSettings),
    autoAttachSettings: { ...autoAttachSettings },
    autoAttachSuppressed: autoAttachController.isSuppressed(),
    bridgeStats: { ...bridgeStats },
    daemonStats: daemonStats ? structuredClone(daemonStats) : null,
    sensorHeartbeat: { ...sensorHeartbeat },
  };
}

function broadcastUpdate(): void {
  const envelope = getEnvelope();
  for (const port of uiPorts) {
    try {
      port.postMessage({
        type: 'STATE_UPDATED',
        ...envelope,
      });
    } catch {
      uiPorts.delete(port);
    }
  }
}

function broadcastCoverageUpdated(reason: string): void {
  const at = new Date().toISOString();
  for (const port of uiPorts) {
    try {
      port.postMessage({
        type: 'COVERAGE_UPDATED',
        reason,
        at,
      });
    } catch {
      uiPorts.delete(port);
    }
  }
}

function schedulePersistAndBroadcast(): void {
  broadcastUpdate();

  if (persistRunning) {
    persistScheduled = true;
    return;
  }

  persistRunning = true;
  void (async () => {
    try {
      do {
        persistScheduled = false;
        const latest = session.getSnapshot();
        await chrome.storage.session.set({
          [SESSION_STORAGE_KEY]: latest,
          [BRIDGE_STATS_KEY]: bridgeStats,
          [DAEMON_STATS_KEY]: daemonStats,
          [SENSOR_HEARTBEAT_KEY]: sensorHeartbeat,
        });
      } while (persistScheduled);
    } catch (err) {
      console.warn('[OrcaSocialBridge] session storage 保存失敗:', err);
    } finally {
      persistRunning = false;
    }
  })();
}

/**
 * 捕捉したメッセージ群・削除・カバレッジ観測・セッション・ディレクトリ更新を
 * ローカル常駐ブリッジへ順序保証しながら原子バッチ送信する。
 */
function enqueueBridgeBatch(batch: IngestBatchPayload): void {
  if (!bridgeSettings.enabled || bridgeSettings.token.trim().length === 0) {
    return;
  }

  const snapshotSettings: BridgeClientSettings = { ...bridgeSettings };
  pendingBatchCount += 1;
  bridgeSendQueue = bridgeSendQueue
    .then(async () => {
      const res = await postIngestBatchToBridge(snapshotSettings, batch);
      if (res.ok) {
        const countDelta = Math.max(
          res.accepted ?? 0,
          (batch.events?.length ?? 0) + (batch.deletions?.length ?? 0) + (batch.activities?.length ?? 0),
          1,
        );
        bridgeStats.sentOk += countDelta;
        bridgeStats.lastSentAt = new Date().toISOString();
        bridgeStats.lastError = null;
        if (bridgeStats.lastHealthStatus !== 'ok') {
          bridgeStats.lastHealthStatus = 'ok';
        }
        if (
          (batch.coverageObservations?.length ?? 0) > 0 ||
          (batch.events?.length ?? 0) > 0 ||
          (batch.directory?.channels?.length ?? 0) > 0
        ) {
          broadcastCoverageUpdated('ingest');
        }
      } else {
        bridgeStats.sentErrors += 1;
        bridgeStats.lastError = res.error ?? 'ローカルブリッジへの送信に失敗しました';
        if (res.httpStatus === 401 || res.httpStatus === 403) {
          bridgeStats.lastHealthStatus = 'unauthorized';
        }
        session.addDiagnostic('warn', `ローカルブリッジ送信失敗: ${bridgeStats.lastError}`);
      }
      schedulePersistAndBroadcast();
    })
    .catch(() => {
      // キュー全体が停止しないよう保護
    })
    .finally(() => {
      pendingBatchCount = Math.max(0, pendingBatchCount - 1);
    });
}

async function fetchResponseBodyViaCdp(
  tabId: number,
  requestId: string,
): Promise<{ body?: string; base64Encoded?: boolean }> {
  const result = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId });
  return (result ?? {}) as { body?: string; base64Encoded?: boolean };
}

const session = new PassiveCdpSession({
  getResponseBody: fetchResponseBodyViaCdp,
  onStateChange: () => {
    schedulePersistAndBroadcast();
  },
  onIngestBatch: (batch) => {
    enqueueBridgeBatch(batch);
  },
});

const autoAttachController = new AutoAttachController({
  getSettings: () => autoAttachSettings,
  isBridgeEnabled: () => bridgeSettings.enabled,
  checkBridgeHealth: async () => {
    const health = await checkBridgeHealth(bridgeSettings);
    bridgeStats.lastHealthStatus = health.status;
    bridgeStats.lastHealthCheckedAt = new Date().toISOString();
    bridgeStats.lastError = health.ok ? null : health.detail;
    if (health.stats) {
      daemonStats = health.stats;
    } else if (!health.ok) {
      daemonStats = null;
    }
    schedulePersistAndBroadcast();
    return health;
  },
  getSessionStatus: () => session.state.status,
  getDebuggerTargets: () => chrome.debugger.getTargets(),
  queryTabs: () => chrome.tabs.query({}),
  attachTab: async (tabId) => {
    const res = await attachToTab(tabId, { isManual: false });
    return { ok: res.ok, error: 'error' in res ? res.error : undefined };
  },
  reloadTab: (tabId) => chrome.tabs.reload(tabId),
  persistSessionState: async (nextState: AutoAttachSessionState) => {
    await chrome.storage.session.set({
      [AUTO_ATTACH_SESSION_STATE_KEY]: nextState,
    });
  },
  onDiagnostic: (level, message) => {
    session.addDiagnostic(level, message);
    schedulePersistAndBroadcast();
  },
});

function getExtensionVersion(): string {
  try {
    return chrome.runtime.getManifest?.()?.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

let alarmMissingWarningLogged = false;
let lastAlarmCreateErrorLogged: string | null = null;
let alarmRegisterInFlight: Promise<void> | null = null;

async function ensureServiceWorkerHeartbeatAlarm(): Promise<void> {
  if (alarmRegisterInFlight) {
    return alarmRegisterInFlight;
  }
  alarmRegisterInFlight = (async () => {
    const res = await ensureHeartbeatAlarm(chrome.alarms, {
      alarmName: HEARTBEAT_ALARM_NAME,
      periodMinutes: HEARTBEAT_ALARM_PERIOD_MINUTES,
    });
    if (!res.ok) {
      if (res.reason === 'alarms_unavailable') {
        if (!alarmMissingWarningLogged) {
          alarmMissingWarningLogged = true;
          session.addDiagnostic(
            'warn',
            'chrome.alarms API が利用できません（manifest の alarms 権限未反映の可能性があります。chrome://extensions から拡張機能を再読み込みしてください）。',
          );
          schedulePersistAndBroadcast();
        }
      } else {
        const errMsg = res.error ?? 'unknown';
        if (lastAlarmCreateErrorLogged !== errMsg) {
          lastAlarmCreateErrorLogged = errMsg;
          session.addDiagnostic('warn', `ハートビート Alarm 登録失敗: ${errMsg}`);
          schedulePersistAndBroadcast();
        }
      }
    } else {
      lastAlarmCreateErrorLogged = null;
    }
  })().finally(() => {
    alarmRegisterInFlight = null;
  });
  return alarmRegisterInFlight;
}

const heartbeatScheduler = new SensorHeartbeatScheduler({
  intervalMs: HEARTBEAT_INTERVAL_MS,
  isEnabledAndConfigured: () => bridgeSettings.enabled && bridgeSettings.token.trim().length > 0,
  buildHeartbeat: async (reason) => {
    const tabs = await chrome.tabs.query({}).catch(() => []);
    return deriveSensorHeartbeatPayload({
      extensionVersion: getExtensionVersion(),
      session: session.getSnapshot(),
      tabs,
      autoAttachSettings,
      autoAttachSuppressed: autoAttachController.isSuppressed(),
      sentEventsCount: bridgeStats.sentOk,
      queueDepth: pendingBatchCount,
      lastCdpFrameAt,
      lastError: bridgeStats.lastError,
      reason,
    });
  },
  sendHeartbeat: async (payload) => {
    const res = await postExtensionHeartbeat(bridgeSettings, payload);
    syncHealthStatusFromApiResult(res);
    return res;
  },
  onStatusChanged: (view) => {
    sensorHeartbeat = view;
    schedulePersistAndBroadcast();
  },
  registerAlarm: ensureServiceWorkerHeartbeatAlarm,
  onAlarmError: (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    session.addDiagnostic('warn', `ハートビート Alarm 登録エラー: ${msg}`);
    schedulePersistAndBroadcast();
  },
});

async function updateActionBadge(status: 'idle' | 'attaching' | 'attached' | 'detaching'): Promise<void> {
  try {
    if (status === 'attached') {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    } else if (status === 'attaching' || status === 'detaching') {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#ca8a04' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (err) {
    console.warn('[OrcaSocialBridge] バッジ更新失敗:', err);
  }
}

async function ensureInitialized(): Promise<void> {
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    const [sessionStored, localStored] = await Promise.all([
      chrome.storage.session.get([
        SESSION_STORAGE_KEY,
        BRIDGE_STATS_KEY,
        DAEMON_STATS_KEY,
        AUTO_ATTACH_SESSION_STATE_KEY,
        SENSOR_HEARTBEAT_KEY,
      ]),
      chrome.storage.local.get([BRIDGE_SETTINGS_KEY, AUTO_ATTACH_SETTINGS_KEY]),
    ]);

    if (localStored?.[BRIDGE_SETTINGS_KEY]) {
      const normalized = normalizeBridgeSettings(
        localStored[BRIDGE_SETTINGS_KEY] as Partial<BridgeClientSettings>,
      );
      if (normalized.ok) {
        bridgeSettings = normalized.settings;
      }
    }

    autoAttachSettings = normalizeAutoAttachSettings(
      localStored?.[AUTO_ATTACH_SETTINGS_KEY] as Partial<AutoAttachSettings> | undefined,
    );
    autoAttachController.hydrate(sessionStored?.[AUTO_ATTACH_SESSION_STATE_KEY]);

    if (sessionStored?.[BRIDGE_STATS_KEY] && typeof sessionStored[BRIDGE_STATS_KEY] === 'object') {
      bridgeStats = {
        ...createEmptyBridgeDeliveryStats(),
        ...(sessionStored[BRIDGE_STATS_KEY] as Partial<BridgeDeliveryStats>),
      };
    }

    if (sessionStored?.[DAEMON_STATS_KEY] && typeof sessionStored[DAEMON_STATS_KEY] === 'object') {
      daemonStats = sessionStored[DAEMON_STATS_KEY] as BridgeHealthStats;
    }

    if (sessionStored?.[SENSOR_HEARTBEAT_KEY] && typeof sessionStored[SENSOR_HEARTBEAT_KEY] === 'object') {
      sensorHeartbeat = {
        ...createInitialSensorHeartbeatView(),
        ...(sessionStored[SENSOR_HEARTBEAT_KEY] as Partial<SensorHeartbeatView>),
      };
      lastCdpFrameAt = sensorHeartbeat.lastCdpFrameAt ?? lastCdpFrameAt;
    }

    if (sessionStored?.[SESSION_STORAGE_KEY]) {
      session.hydrate(sessionStored[SESSION_STORAGE_KEY] as Partial<PassiveCdpSnapshot>);
    }

    try {
      const targets = await chrome.debugger.getTargets();
      const attachedTarget = targets.find((t) => t.attached && typeof t.tabId === 'number');

      if (attachedTarget && typeof attachedTarget.tabId === 'number') {
        const wasAttachedToSameTab =
          session.state.status === 'attached' && session.state.attachedTab?.id === attachedTarget.tabId;

        if (!wasAttachedToSameTab) {
          session.setStatus('attached', {
            tab: {
              id: attachedTarget.tabId,
              title: attachedTarget.title ?? '',
              url: attachedTarget.url ?? '',
            },
            error: null,
          });
        } else {
          session.updateAttachedTabInfo({
            url: attachedTarget.url ?? '',
            title: attachedTarget.title ?? '',
          });
          if (session.wsDecoders.size === 0 && session.state.sockets.some((s) => s.state === 'open')) {
            session.addDiagnostic(
              'warn',
              'Service Worker が再起動されました。既存の zlib-stream 辞書状態はリセットされるため、WS 展開がエラーになる場合は対象タブを再読み込みしてください。',
            );
            schedulePersistAndBroadcast();
          }
        }
        await updateActionBadge('attached');
      } else if (session.state.status === 'attached' || session.state.status === 'attaching') {
        await session.handleDetached('sw_resync_not_attached');
        await updateActionBadge('idle');
      } else {
        await updateActionBadge('idle');
      }
    } catch (err) {
      console.warn('[OrcaSocialBridge] getTargets 同期失敗:', err);
    }
  })();

  return initPromise;
}

async function attachToTab(requestedTabId?: number, options: { isManual?: boolean } = {}) {
  await ensureInitialized();
  const isManual = options.isManual ?? true;

  const currentStatus = session.state.status;
  if (currentStatus === 'attaching' || currentStatus === 'detaching') {
    return {
      ok: false,
      error: '現在アタッチ／デタッチ処理中です。少し待ってから再試行してください。',
      ...getEnvelope(),
    };
  }

  let targetTab: chrome.tabs.Tab | undefined;
  if (typeof requestedTabId === 'number') {
    try {
      targetTab = await chrome.tabs.get(requestedTabId);
    } catch {
      targetTab = undefined;
    }
  } else {
    const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    targetTab = activeTab;
  }

  if (!targetTab || typeof targetTab.id !== 'number') {
    return { ok: false, error: '対象タブが見つかりませんでした。', ...getEnvelope() };
  }

  const tabUrl = targetTab.url ?? '';
  if (
    tabUrl.startsWith('chrome://') ||
    tabUrl.startsWith('chrome-extension://') ||
    tabUrl.startsWith('edge://') ||
    tabUrl.startsWith('devtools://')
  ) {
    return {
      ok: false,
      error: `ブラウザ内部ページ (${sanitizeUrl(tabUrl)}) には chrome.debugger をアタッチできません。Discord または対象 Web ページのタブを選択してください。`,
      ...getEnvelope(),
    };
  }

  if (isManual) {
    await autoAttachController.clearSuppressionForManualAttach(targetTab.id);
  }

  if (session.state.status === 'attached' && session.state.attachedTab) {
    if (session.state.attachedTab.id === targetTab.id) {
      if (isManual) {
        schedulePersistAndBroadcast();
      }
      return { ok: true, ...getEnvelope() };
    }
    await detachCurrentTab('switch_tab');
  }

  session.setStatus('attaching', {
    tab: { id: targetTab.id, title: targetTab.title ?? '', url: tabUrl },
    error: null,
  });
  await updateActionBadge('attaching');

  const debuggee = { tabId: targetTab.id };
  try {
    await chrome.debugger.attach(debuggee, CDP_PROTOCOL_VERSION);
    await chrome.debugger.sendCommand(debuggee, 'Network.enable', {});

    session.setStatus('attached', {
      tab: { id: targetTab.id, title: targetTab.title ?? '', url: tabUrl },
      error: null,
    });
    session.addDiagnostic(
      'info',
      `アタッチ成功: tabId=${targetTab.id} (${sanitizeUrl(tabUrl)}) — CDP Network.enable 有効化完了`,
    );
    schedulePersistAndBroadcast();
    await updateActionBadge('attached');
    void heartbeatScheduler.triggerNow('attach_success');

    return { ok: true, ...getEnvelope() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await chrome.debugger.detach(debuggee);
    } catch {
      // 未アタッチなら無視
    }
    session.setStatus('idle', { tab: null, error: `アタッチ失敗: ${message}` });
    session.addDiagnostic('error', `アタッチ失敗: ${message}`);
    schedulePersistAndBroadcast();
    await updateActionBadge('idle');
    void heartbeatScheduler.triggerNow('attach_failed');
    return { ok: false, error: message, ...getEnvelope() };
  }
}

async function detachCurrentTab(reason = 'user_requested') {
  await ensureInitialized();

  if (reason === 'user_requested') {
    await autoAttachController.markSuppressed(session.state.attachedTab?.id);
  }

  const attachedTabId = session.state.attachedTab?.id;
  if (session.state.status === 'idle' || typeof attachedTabId !== 'number') {
    if (reason === 'user_requested') {
      schedulePersistAndBroadcast();
    }
    await updateActionBadge('idle');
    return { ok: true, ...getEnvelope() };
  }

  if (session.state.status === 'detaching') {
    return { ok: false, error: 'デタッチ処理中です。', ...getEnvelope() };
  }

  session.setStatus('detaching');
  await updateActionBadge('detaching');

  try {
    await chrome.debugger.detach({ tabId: attachedTabId });
  } catch {
    // 既にデタッチ済みなら続行
  }

  await session.handleDetached(reason);
  await updateActionBadge('idle');
  void heartbeatScheduler.triggerNow(`detach_${reason}`);
  return { ok: true, ...getEnvelope() };
}

async function listCandidateTabs() {
  const tabs = await chrome.tabs.query({});
  return tabs
    .filter((t) => typeof t.id === 'number')
    .map((t) => {
      const safeUrl = sanitizeUrl(t.url ?? '');
      const isDiscord =
        safeUrl.startsWith('https://discord.com/') ||
        safeUrl.startsWith('https://ptb.discord.com/') ||
        safeUrl.startsWith('https://canary.discord.com/');
      const isLocalMock =
        safeUrl.startsWith('http://127.0.0.1') || safeUrl.startsWith('http://localhost');
      return {
        id: t.id!,
        title: t.title ?? '(無題のタブ)',
        url: safeUrl,
        active: Boolean(t.active),
        windowId: t.windowId,
        isDiscord,
        isLocalMock,
      };
    });
}

function getBrowserCapabilities() {
  return {
    deflateStream: isDecompressionFormatSupported('deflate'),
    deflateRawStream: isDecompressionFormatSupported('deflate-raw'),
    gzipStream: isDecompressionFormatSupported('gzip'),
    zstdStream: isDecompressionFormatSupported('zstd'),
  };
}

// --- Chrome イベントリスナーをトップレベルで同期登録 ---

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    void chrome.sidePanel
      ?.setPanelBehavior?.({ openPanelOnActionClick: true })
      .catch((err) => {
        console.warn('[OrcaSocialBridge] setPanelBehavior 設定失敗:', err);
      });
    await ensureInitialized();
    await heartbeatScheduler.ensureStarted();
    await heartbeatScheduler.triggerNow('on_installed');
    void autoAttachController.maybeAutoAttach('on_installed');
  })();
});

chrome.runtime.onStartup.addListener(() => {
  startupEventHandled = true;
  void (async () => {
    await ensureInitialized();
    await autoAttachController.resetForStartup();
    schedulePersistAndBroadcast();
    await heartbeatScheduler.ensureStarted();
    await heartbeatScheduler.triggerNow('on_startup');
    await autoAttachController.maybeAutoAttach('on_startup');
  })();
});

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== HEARTBEAT_ALARM_NAME) return;
  void (async () => {
    await ensureInitialized();
    await heartbeatScheduler.ensureStarted();
    await heartbeatScheduler.triggerNow('alarm');
  })();
});

void (async () => {
  void chrome.sidePanel
    ?.setPanelBehavior?.({ openPanelOnActionClick: true })
    .catch((err) => {
      console.warn('[OrcaSocialBridge] setPanelBehavior 初期化失敗:', err);
    });
  await ensureInitialized();
  await heartbeatScheduler.ensureStarted();
  await heartbeatScheduler.triggerNow('sw_init');
  if (!startupEventHandled) {
    void autoAttachController.maybeAutoAttach('sw_init');
  }
})();

chrome.debugger.onEvent.addListener((source, method, params) => {
  void (async () => {
    await ensureInitialized();
    heartbeatScheduler.start();
    if (typeof source.tabId !== 'number') return;
    const prevGatewayReady = isGatewayReadyForAttachedSession(session.state);
    const prevSelfUserId = session.state.selfUserId;
    if (method === 'Network.webSocketFrameReceived' || method === 'Network.loadingFinished') {
      lastCdpFrameAt = new Date().toISOString();
    }
    await session.handleCdpEvent(source.tabId, method, params ?? {});
    const nextGatewayReady = isGatewayReadyForAttachedSession(session.state);
    if (
      prevGatewayReady !== nextGatewayReady ||
      (prevSelfUserId === null && session.state.selfUserId !== null)
    ) {
      void heartbeatScheduler.triggerNow(nextGatewayReady ? 'gateway_ready' : 'gateway_closed');
    } else {
      void heartbeatScheduler.maybeTriggerIfDue('cdp_activity');
    }
  })();
});

chrome.debugger.onDetach.addListener((source, reason) => {
  void (async () => {
    await ensureInitialized();
    heartbeatScheduler.start();
    const normalizedReason = reason || 'detached';
    if (normalizedReason === 'canceled_by_user') {
      await autoAttachController.markSuppressed(source.tabId);
      session.addDiagnostic(
        'info',
        'デバッガの警告バーでキャンセルされたため、このブラウザセッション中の自動アタッチを一時停止しました（手動「監視開始」またはブラウザ再起動で再開）。',
      );
    } else if (normalizedReason === 'target_closed' && typeof source.tabId === 'number') {
      await autoAttachController.clearReloadMarkerForTab(source.tabId);
    }

    if (session.state.attachedTab && source.tabId === session.state.attachedTab.id) {
      await session.handleDetached(normalizedReason);
      await updateActionBadge('idle');
    } else if (normalizedReason === 'canceled_by_user') {
      schedulePersistAndBroadcast();
    }
    void heartbeatScheduler.triggerNow(`debugger_detach_${normalizedReason}`);
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    await ensureInitialized();
    heartbeatScheduler.start();
    await autoAttachController.clearReloadMarkerForTab(tabId);
    if (session.state.attachedTab && session.state.attachedTab.id === tabId) {
      await session.handleDetached('tab_closed');
      await updateActionBadge('idle');
    }
    void heartbeatScheduler.triggerNow('tab_removed');
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  void (async () => {
    await ensureInitialized();
    heartbeatScheduler.start();
    if (session.state.attachedTab && session.state.attachedTab.id === tabId) {
      const nextUrl = typeof changeInfo.url === 'string' ? changeInfo.url : tab?.url;
      const nextTitle = typeof changeInfo.title === 'string' ? changeInfo.title : tab?.title;
      if (typeof nextUrl === 'string' || typeof nextTitle === 'string') {
        session.updateAttachedTabInfo({ url: nextUrl, title: nextTitle });
      }
      void heartbeatScheduler.maybeTriggerIfDue('attached_tab_updated');
      return;
    }
    if (typeof changeInfo.url === 'string' || isDiscordAppUrl(tab?.url)) {
      if (changeInfo.url !== undefined || changeInfo.status === 'complete') {
        void heartbeatScheduler.triggerNow('tab_updated');
      }
    }
    if (
      session.state.status === 'idle' &&
      autoAttachSettings.autoAttach &&
      !autoAttachController.isSuppressed() &&
      shouldTriggerAutoAttachOnTabUpdate(changeInfo, tab)
    ) {
      void autoAttachController.maybeAutoAttach('tabs_on_updated', tabId);
    }
  })();
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'sidepanel-live' && port.name !== 'coverage-live') return;
  uiPorts.add(port);
  port.onDisconnect.addListener(() => {
    uiPorts.delete(port);
  });

  void (async () => {
    await ensureInitialized();
    heartbeatScheduler.start();
    void heartbeatScheduler.maybeTriggerIfDue('ui_connected');
    try {
      port.postMessage({
        type: 'STATE_UPDATED',
        ...getEnvelope(),
        capabilities: getBrowserCapabilities(),
      });
    } catch {
      uiPorts.delete(port);
    }
  })();
});

chrome.runtime.onMessage.addListener((rawMessage, _sender, sendResponse) => {
  void (async () => {
    try {
      await ensureInitialized();
      heartbeatScheduler.start();
      const message = (rawMessage ?? {}) as Record<string, unknown>;
      switch (message.type) {
        case 'GET_STATE':
          void heartbeatScheduler.maybeTriggerIfDue('get_state');
          sendResponse({
            ok: true,
            ...getEnvelope(),
            capabilities: getBrowserCapabilities(),
          });
          break;
        case 'LIST_TABS': {
          const tabs = await listCandidateTabs();
          sendResponse({ ok: true, tabs });
          break;
        }
        case 'ATTACH_TAB': {
          const tabId = typeof message.tabId === 'number' ? message.tabId : undefined;
          const result = await attachToTab(tabId, { isManual: true });
          sendResponse(result);
          break;
        }
        case 'DETACH_TAB': {
          const result = await detachCurrentTab('user_requested');
          sendResponse(result);
          break;
        }
        case 'SAVE_AUTO_ATTACH_SETTINGS': {
          const prevAutoAttach = autoAttachSettings.autoAttach;
          autoAttachSettings = normalizeAutoAttachSettings({
            autoAttach:
              typeof message.autoAttach === 'boolean'
                ? message.autoAttach
                : autoAttachSettings.autoAttach,
            autoReloadOnAttach:
              typeof message.autoReloadOnAttach === 'boolean'
                ? message.autoReloadOnAttach
                : autoAttachSettings.autoReloadOnAttach,
          });
          await chrome.storage.local.set({ [AUTO_ATTACH_SETTINGS_KEY]: autoAttachSettings });
          if (autoAttachSettings.autoAttach && !prevAutoAttach) {
            await autoAttachController.clearSuppressionOnSettingEnabled();
          }
          session.addDiagnostic(
            'info',
            `自動アタッチ設定を保存しました (autoAttach=${autoAttachSettings.autoAttach}, autoReloadOnAttach=${autoAttachSettings.autoReloadOnAttach})`,
          );
          schedulePersistAndBroadcast();
          void heartbeatScheduler.triggerNow('auto_attach_settings_changed');
          if (autoAttachSettings.autoAttach && session.state.status === 'idle') {
            void autoAttachController.maybeAutoAttach('settings_enabled');
          }
          sendResponse({ ok: true, ...getEnvelope() });
          break;
        }
        case 'CLEAR_DATA': {
          session.clearCapturedData();
          bridgeStats = createEmptyBridgeDeliveryStats();
          schedulePersistAndBroadcast();
          void heartbeatScheduler.triggerNow('bridge_settings_saved');
          sendResponse({ ok: true, ...getEnvelope() });
          break;
        }
        case 'SAVE_BRIDGE_SETTINGS': {
          const incomingToken = typeof message.token === 'string' ? message.token.trim() : '';
          const clearToken = Boolean(message.clearToken);
          const effectiveToken = clearToken ? '' : incomingToken.length > 0 ? incomingToken : bridgeSettings.token;
          const normalized = normalizeBridgeSettings({
            enabled: Boolean(message.enabled),
            bridgeUrl: typeof message.bridgeUrl === 'string' ? message.bridgeUrl : bridgeSettings.bridgeUrl,
            token: effectiveToken,
          });
          if (!normalized.ok) {
            sendResponse({ ok: false, error: normalized.error, ...getEnvelope() });
            break;
          }
          bridgeSettings = normalized.settings;
          await chrome.storage.local.set({ [BRIDGE_SETTINGS_KEY]: bridgeSettings });
          if (clearToken) {
            bridgeStats.lastHealthStatus = 'unknown';
            daemonStats = null;
          }
          session.addDiagnostic(
            'info',
            `ローカルブリッジ設定を保存しました (enabled=${bridgeSettings.enabled}, url=${bridgeSettings.bridgeUrl})`,
          );
          schedulePersistAndBroadcast();
          void heartbeatScheduler.triggerNow('bridge_settings_saved');
          sendResponse({ ok: true, ...getEnvelope() });
          break;
        }
        case 'TEST_BRIDGE_CONNECTION':
        case 'REFRESH_BRIDGE_HEALTH': {
          const candidateUrl =
            typeof message.bridgeUrl === 'string' && message.bridgeUrl.trim().length > 0
              ? message.bridgeUrl.trim()
              : bridgeSettings.bridgeUrl;
          const candidateToken =
            typeof message.token === 'string' && message.token.trim().length > 0
              ? message.token.trim()
              : bridgeSettings.token;
          const normalized = normalizeBridgeSettings({
            enabled: bridgeSettings.enabled,
            bridgeUrl: candidateUrl,
            token: candidateToken,
          });
          if (!normalized.ok) {
            sendResponse({ ok: false, error: normalized.error, ...getEnvelope() });
            break;
          }
          const health = await checkBridgeHealth(normalized.settings);
          bridgeStats.lastHealthStatus = health.status;
          bridgeStats.lastHealthCheckedAt = new Date().toISOString();
          bridgeStats.lastError = health.ok ? null : health.detail;
          if (health.stats) {
            daemonStats = health.stats;
          } else if (!health.ok) {
            daemonStats = null;
          }
          schedulePersistAndBroadcast();
          await heartbeatScheduler.ensureStarted();
          await heartbeatScheduler.triggerNow('health_checked');
          if (
            health.ok &&
            autoAttachSettings.autoAttach &&
            !autoAttachController.isSuppressed() &&
            session.state.status === 'idle'
          ) {
            void autoAttachController.maybeAutoAttach('health_ok');
          }
          sendResponse({ ok: health.ok, health, ...getEnvelope() });
          break;
        }
        case 'BRIDGE_GET_FILTERS': {
          const client = new BridgeClient(bridgeSettings);
          const result = await client.getFiltersConfig();
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'BRIDGE_PUT_FILTERS': {
          const client = new BridgeClient(bridgeSettings);
          const result = await client.updateFiltersConfig(message.config as FiltersFileSchema);
          syncHealthStatusFromApiResult(result);
          if (result.ok) {
            const health = await client.getHealth();
            if (health.stats) {
              daemonStats = health.stats;
            }
            session.addDiagnostic('info', 'filters.local.json を保存し daemon をホットリロードしました');
            schedulePersistAndBroadcast();
          } else {
            session.addDiagnostic('warn', `filters 設定保存失敗: ${result.error}`);
          }
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'BRIDGE_LIST_SPACES': {
          const client = new BridgeClient(bridgeSettings);
          const result = await client.listSpaces({
            platform: typeof message.platform === 'string' ? message.platform : undefined,
            q: typeof message.q === 'string' ? message.q : undefined,
          });
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'BRIDGE_LIST_CONVERSATIONS': {
          const client = new BridgeClient(bridgeSettings);
          const result = await client.listConversations({
            platform: typeof message.platform === 'string' ? message.platform : undefined,
            scope: typeof message.scope === 'string' ? (message.scope as ConversationScope) : undefined,
            q: typeof message.q === 'string' ? message.q : undefined,
            limit: typeof message.limit === 'number' ? message.limit : undefined,
          });
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'BRIDGE_LIST_ROLES': {
          const client = new BridgeClient(bridgeSettings);
          const guildId = typeof message.guildId === 'string' ? message.guildId : '';
          const platform = typeof message.platform === 'string' ? message.platform : undefined;
          const result = await client.listRoles(guildId, platform);
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'GET_COVERAGE_SUMMARY': {
          const client = new BridgeClient(bridgeSettings);
          const result = await client.getCoverageSummary({
            platform: typeof message.platform === 'string' ? message.platform : undefined,
            includeExcluded: typeof message.includeExcluded === 'boolean' ? message.includeExcluded : undefined,
            includeInaccessible:
              typeof message.includeInaccessible === 'boolean' ? message.includeInaccessible : undefined,
            includeNonText: typeof message.includeNonText === 'boolean' ? message.includeNonText : undefined,
            q: typeof message.q === 'string' ? message.q : undefined,
          });
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'GET_SPACE_COVERAGE': {
          const client = new BridgeClient(bridgeSettings);
          const spaceId = typeof message.spaceId === 'string' ? message.spaceId : '';
          const result = await client.getSpaceCoverage({
            spaceId,
            platform: typeof message.platform === 'string' ? message.platform : undefined,
            status: typeof message.status === 'string' ? (message.status as ChannelCoverageStatus) : undefined,
            q: typeof message.q === 'string' ? message.q : undefined,
            includeExcluded: typeof message.includeExcluded === 'boolean' ? message.includeExcluded : undefined,
            includeInaccessible:
              typeof message.includeInaccessible === 'boolean' ? message.includeInaccessible : undefined,
            includeNonText: typeof message.includeNonText === 'boolean' ? message.includeNonText : undefined,
          });
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'GET_CHANNEL_COVERAGE': {
          const client = new BridgeClient(bridgeSettings);
          const result = await client.getChannelCoverage({
            conversationKey: typeof message.conversationKey === 'string' ? message.conversationKey : undefined,
            channelId: typeof message.channelId === 'string' ? message.channelId : undefined,
            platform: typeof message.platform === 'string' ? message.platform : undefined,
          });
          syncHealthStatusFromApiResult(result);
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'UPDATE_COVERAGE_POLICY': {
          const client = new BridgeClient(bridgeSettings);
          const targetType = message.targetType === 'space' ? 'space' : 'conversation';
          const id = typeof message.id === 'string' ? message.id : '';
          const policy = message.policy as CrawlPolicy;
          const platform = typeof message.platform === 'string' ? message.platform : undefined;
          const result = await client.updateCoveragePolicy({ targetType, id, platform, policy });
          syncHealthStatusFromApiResult(result);
          if (result.ok) {
            broadcastCoverageUpdated('policy');
          }
          sendResponse({ ...result, ...getEnvelope() });
          break;
        }
        case 'NAVIGATE_ATTACHED_TAB': {
          const safeUrl = validateSafeDiscordChannelNavigationUrl(message.url);
          if (!safeUrl) {
            sendResponse({
              ok: false,
              error: '安全でない遷移先 URL です（https://discord.com/channels/... のみ許可されています）。',
            });
            break;
          }
          const attachedTabId =
            session.state.status === 'attached' ? session.state.attachedTab?.id : undefined;
          if (typeof attachedTabId === 'number') {
            const updatedTab = await chrome.tabs.update(attachedTabId, { url: safeUrl, active: true });
            if (typeof updatedTab?.windowId === 'number') {
              await chrome.windows?.update(updatedTab.windowId, { focused: true }).catch(() => undefined);
            }
            sendResponse({ ok: true, method: 'tabs.update', tabId: attachedTabId, url: safeUrl });
            break;
          }
          if (message.allowNewTab === true) {
            const createdTab = await chrome.tabs.create({ url: safeUrl, active: true });
            sendResponse({ ok: true, method: 'tabs.create', tabId: createdTab?.id ?? null, url: safeUrl });
            break;
          }
          sendResponse({
            ok: false,
            error: '監視中の Discord タブがアタッチされていません。ダッシュボードから監視を開始してください。',
          });
          break;
        }
        case 'OPEN_WEB_CONSOLE': {
          const view = normalizeWebConsoleView(message.view);
          const launchResult = await openWebConsoleWithTicket({
            settings: bridgeSettings,
            view,
            createTab: (props) => chrome.tabs.create(props),
            focusWindow: (windowId) =>
              chrome.windows?.update(windowId, { focused: true }) ?? Promise.resolve(),
          });
          sendResponse({ ...launchResult, ...getEnvelope() });
          break;
        }
        case 'OPEN_COVERAGE_PAGE': {
          const coverageUrl = chrome.runtime.getURL('coverage/coverage.html');
          const existingTabs = await chrome.tabs.query({ url: `${coverageUrl}*` }).catch(() => []);
          const existing = existingTabs.find(
            (t) => typeof t.id === 'number' && isMatchingOptionsUrl(t.url ?? '', coverageUrl),
          );
          if (existing && typeof existing.id === 'number') {
            await chrome.tabs.update(existing.id, { active: true });
            if (typeof existing.windowId === 'number') {
              await chrome.windows?.update(existing.windowId, { focused: true }).catch(() => undefined);
            }
            sendResponse({ ok: true, method: 'tabs.update', tabId: existing.id });
            break;
          }
          const created = await chrome.tabs.create({ url: coverageUrl, active: true });
          sendResponse({ ok: true, method: 'tabs.create', tabId: created?.id ?? null });
          break;
        }
        default:
          sendResponse({ ok: false, error: `未対応メッセージ種別: ${String(message.type)}` });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  return true;
});

function syncHealthStatusFromApiResult<T>(result: BridgeApiResult<T>): void {
  if (result.ok) {
    if (bridgeStats.lastHealthStatus !== 'ok') {
      bridgeStats.lastHealthStatus = 'ok';
      bridgeStats.lastHealthCheckedAt = new Date().toISOString();
      bridgeStats.lastError = null;
      schedulePersistAndBroadcast();
    }
    return;
  }
  if (result.kind === 'unauthorized' || result.kind === 'missing_token') {
    bridgeStats.lastHealthStatus = 'unauthorized';
    bridgeStats.lastHealthCheckedAt = new Date().toISOString();
    bridgeStats.lastError = result.error;
    schedulePersistAndBroadcast();
  } else if (result.kind === 'unreachable' || result.kind === 'invalid_url') {
    bridgeStats.lastHealthStatus = 'unreachable';
    bridgeStats.lastHealthCheckedAt = new Date().toISOString();
    bridgeStats.lastError = result.error;
    schedulePersistAndBroadcast();
  }
}
