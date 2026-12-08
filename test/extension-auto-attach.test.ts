import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultAutoAttachSettings,
  normalizeAutoAttachSettings,
  type AutoAttachSettings,
  type BridgeHealthResult,
} from '@orca-social-bridge/extension-core';
import {
  AutoAttachController,
  isDiscordAppUrl,
  isDiscordChannelsUrl,
  normalizeAutoAttachSessionState,
  selectBestDiscordTab,
  shouldTriggerAutoAttachOnTabUpdate,
  waitForDaemonReadiness,
  type AutoAttachSessionState,
  type AutoAttachTabCandidate,
  type DebuggerTargetInfo,
} from '../apps/browser-extension/src/shared/auto-attach.js';

describe('browser-extension: AutoAttachSettings 既定値・正規化', () => {
  it('createDefaultAutoAttachSettings が autoAttach=true, autoReloadOnAttach=true を返すこと', () => {
    expect(createDefaultAutoAttachSettings()).toEqual({
      autoAttach: true,
      autoReloadOnAttach: true,
    });
  });

  it('normalizeAutoAttachSettings が欠損入力を既定値 true で補完し、明示的な false を保持すること', () => {
    expect(normalizeAutoAttachSettings(undefined)).toEqual({
      autoAttach: true,
      autoReloadOnAttach: true,
    });
    expect(normalizeAutoAttachSettings(null)).toEqual({
      autoAttach: true,
      autoReloadOnAttach: true,
    });
    expect(normalizeAutoAttachSettings({})).toEqual({
      autoAttach: true,
      autoReloadOnAttach: true,
    });
    expect(normalizeAutoAttachSettings({ autoAttach: false })).toEqual({
      autoAttach: false,
      autoReloadOnAttach: true,
    });
    expect(normalizeAutoAttachSettings({ autoReloadOnAttach: false })).toEqual({
      autoAttach: true,
      autoReloadOnAttach: false,
    });
    expect(normalizeAutoAttachSettings({ autoAttach: false, autoReloadOnAttach: false })).toEqual({
      autoAttach: false,
      autoReloadOnAttach: false,
    });
  });
});

describe('browser-extension: Discord タブ判定・単一ターゲット選択', () => {
  it('isDiscordAppUrl / isDiscordChannelsUrl が正規 Discord HTTPS URL のみ許可すること', () => {
    expect(isDiscordAppUrl('https://discord.com/channels/@me')).toBe(true);
    expect(isDiscordAppUrl('https://ptb.discord.com/channels/100/200')).toBe(true);
    expect(isDiscordAppUrl('https://canary.discord.com/app')).toBe(true);

    expect(isDiscordChannelsUrl('https://discord.com/channels/100/200')).toBe(true);
    expect(isDiscordChannelsUrl('https://discord.com/channels')).toBe(true);
    expect(isDiscordChannelsUrl('https://discord.com/app')).toBe(false);

    expect(isDiscordAppUrl('http://discord.com/channels/@me')).toBe(false);
    expect(isDiscordAppUrl('http://127.0.0.1:48731/channels/@me/dm-e2e-1')).toBe(false);
    expect(isDiscordAppUrl('chrome://extensions')).toBe(false);
    expect(isDiscordAppUrl('https://discord.com.evil.example/channels/1/2')).toBe(false);
    expect(isDiscordAppUrl('')).toBe(false);
  });

  it('selectBestDiscordTab が /channels/* を最優先し、無ければ https://discord.com/* へフォールバックすること', () => {
    const tabs: AutoAttachTabCandidate[] = [
      { id: 1, url: 'https://example.com', active: true },
      { id: 2, url: 'https://discord.com/', active: true },
      { id: 3, url: 'https://discord.com/channels/123/456', active: false },
    ];
    expect(selectBestDiscordTab(tabs)?.id).toBe(3);

    const fallbackTabs: AutoAttachTabCandidate[] = [
      { id: 10, url: 'http://127.0.0.1:4000/channels/@me/dm-1', active: true },
      { id: 11, url: 'https://discord.com/app', active: false },
    ];
    expect(selectBestDiscordTab(fallbackTabs)?.id).toBe(11);

    const multiChannels: AutoAttachTabCandidate[] = [
      { id: 20, url: 'https://discord.com/channels/1/1', active: false },
      { id: 21, url: 'https://discord.com/channels/1/2', active: true },
    ];
    expect(selectBestDiscordTab(multiChannels)?.id).toBe(21);

    expect(selectBestDiscordTab([{ id: 30, url: 'http://127.0.0.1:5000/channels/@me/dm-1' }])).toBeNull();
  });

  it('shouldTriggerAutoAttachOnTabUpdate がナビゲーション／ロード状態更新のみ反応し、タイトル変化等のノイズを無視すること', () => {
    expect(
      shouldTriggerAutoAttachOnTabUpdate({ status: 'loading' }, { id: 1, url: 'https://discord.com/channels/@me' }),
    ).toBe(true);
    expect(
      shouldTriggerAutoAttachOnTabUpdate({ status: 'complete' }, { id: 1, url: 'https://discord.com/channels/@me' }),
    ).toBe(true);
    expect(
      shouldTriggerAutoAttachOnTabUpdate({ url: 'https://discord.com/channels/1/2' }, { id: 1 }),
    ).toBe(true);
    expect(
      shouldTriggerAutoAttachOnTabUpdate({ status: undefined, url: undefined }, { id: 1, url: 'https://discord.com/channels/1/2' }),
    ).toBe(false);
    expect(
      shouldTriggerAutoAttachOnTabUpdate({ status: 'complete' }, { id: 2, url: 'https://example.com/' }),
    ).toBe(false);
  });
});

describe('browser-extension: Daemon 起動待機・バックオフ再試行', () => {
  it('ブリッジ送信が無効の場合は待機せず即 ready を返すこと', async () => {
    const checkHealth = vi.fn(async (): Promise<BridgeHealthResult> => ({
      ok: true,
      status: 'ok',
      detail: 'ok',
    }));

    const res = await waitForDaemonReadiness({
      isBridgeEnabled: () => false,
      checkHealth,
    });
    expect(res).toEqual({ ready: true, skipped: true, attempts: 0 });
    expect(checkHealth).not.toHaveBeenCalled();
  });

  it('最初は unreachable でも bounded backoff で再試行し、応答成功時に即完了すること', async () => {
    let clockMs = 0;
    const sleepCalls: number[] = [];
    let attempt = 0;

    const checkHealth = vi.fn(async (): Promise<BridgeHealthResult> => {
      attempt += 1;
      if (attempt < 4) {
        return { ok: false, status: 'unreachable', detail: 'ECONNREFUSED' };
      }
      return { ok: true, status: 'ok', detail: 'connected' };
    });

    const res = await waitForDaemonReadiness({
      isBridgeEnabled: () => true,
      checkHealth,
      maxWaitMs: 60_000,
      initialDelayMs: 1_000,
      maxDelayMs: 5_000,
      now: () => clockMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        clockMs += ms;
      },
    });

    expect(res.ready).toBe(true);
    expect(res.attempts).toBe(4);
    expect(sleepCalls).toEqual([1_000, 2_000, 4_000]);
  });

  it('401 unauthorized の場合は daemon 自体が応答済みのため 60 秒待たず即終了すること', async () => {
    const sleep = vi.fn(async () => {});
    const res = await waitForDaemonReadiness({
      isBridgeEnabled: () => true,
      checkHealth: async () => ({ ok: false, status: 'unauthorized', httpStatus: 401, detail: '401' }),
      sleep,
    });
    expect(res.ready).toBe(true);
    expect(res.attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('maxWaitMs を超えても応答しない場合はタイムアウトで終了すること', async () => {
    let clockMs = 0;
    const sleepCalls: number[] = [];
    const res = await waitForDaemonReadiness({
      isBridgeEnabled: () => true,
      checkHealth: async () => ({ ok: false, status: 'unreachable', detail: 'offline' }),
      maxWaitMs: 10_000,
      initialDelayMs: 1_000,
      maxDelayMs: 5_000,
      now: () => clockMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        clockMs += ms;
      },
    });

    expect(res.ready).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(sleepCalls).toEqual([1_000, 2_000, 4_000, 3_000]);
    expect(clockMs).toBe(10_000);
  });
});

describe('browser-extension: AutoAttachController ライフサイクル・単発リロード・抑止ガード', () => {
  function createHarness(initial?: {
    settings?: Partial<AutoAttachSettings>;
    bridgeEnabled?: boolean;
    tabs?: AutoAttachTabCandidate[];
    targets?: DebuggerTargetInfo[];
    sessionStatus?: 'idle' | 'attaching' | 'attached' | 'detaching';
    sessionState?: AutoAttachSessionState;
    healthResponses?: BridgeHealthResult[];
  }) {
    const events: string[] = [];
    let settings: AutoAttachSettings = normalizeAutoAttachSettings(initial?.settings);
    let bridgeEnabled = initial?.bridgeEnabled ?? true;
    let tabs: AutoAttachTabCandidate[] = initial?.tabs ?? [
      { id: 101, url: 'https://discord.com/channels/1/2', active: true },
    ];
    let targets: DebuggerTargetInfo[] = initial?.targets ?? [];
    let status: 'idle' | 'attaching' | 'attached' | 'detaching' = initial?.sessionStatus ?? 'idle';
    let persistedSessionState: AutoAttachSessionState = normalizeAutoAttachSessionState(initial?.sessionState);
    let clockMs = 0;
    let healthIndex = 0;
    const healthQueue = initial?.healthResponses ?? [{ ok: true, status: 'ok', detail: 'ok' }];

    const controller = new AutoAttachController({
      getSettings: () => settings,
      isBridgeEnabled: () => bridgeEnabled,
      checkBridgeHealth: async () => {
        events.push('checkHealth');
        const next = healthQueue[Math.min(healthIndex, healthQueue.length - 1)]!;
        healthIndex += 1;
        return next;
      },
      getSessionStatus: () => status,
      getDebuggerTargets: async () => targets,
      queryTabs: async () => tabs,
      attachTab: async (tabId) => {
        events.push(`attach:${tabId}`);
        status = 'attached';
        targets = [{ attached: true, tabId, url: tabs.find((t) => t.id === tabId)?.url }];
        return { ok: true };
      },
      reloadTab: async (tabId) => {
        events.push(`reload:${tabId}`);
      },
      persistSessionState: async (nextState) => {
        persistedSessionState = nextState;
        events.push(`persist:${JSON.stringify(nextState)}`);
      },
      onDiagnostic: (level, message) => {
        events.push(`diag:${level}:${message}`);
      },
      daemonWaitMaxMs: 60_000,
      daemonWaitInitialDelayMs: 1_000,
      daemonWaitMaxDelayMs: 5_000,
      now: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
      },
    });
    controller.hydrate(persistedSessionState);

    return {
      controller,
      events,
      setSettings: (next: Partial<AutoAttachSettings>) => {
        settings = normalizeAutoAttachSettings(next);
      },
      setBridgeEnabled: (val: boolean) => {
        bridgeEnabled = val;
      },
      setTabs: (next: AutoAttachTabCandidate[]) => {
        tabs = next;
      },
      setTargets: (next: DebuggerTargetInfo[]) => {
        targets = next;
      },
      setStatus: (next: 'idle' | 'attaching' | 'attached' | 'detaching') => {
        status = next;
      },
      getPersistedSessionState: () => persistedSessionState,
    };
  }

  it('アタッチ完了後に永続化してから 1 回だけリロードし、SW 再起動後も二重リロードしないこと', async () => {
    const h = createHarness({
      healthResponses: [
        { ok: false, status: 'unreachable', detail: 'booting' },
        { ok: true, status: 'ok', detail: 'ok' },
      ],
    });

    const res = await h.controller.maybeAutoAttach('on_startup');
    expect(res).toEqual({ attached: true, reloaded: true, tabId: 101 });

    // アタッチ → セッション永続化 → リロードの厳密な順序を検証
    const attachIdx = h.events.indexOf('attach:101');
    const persistIdx = h.events.findIndex((e) => e.startsWith('persist:') && e.includes('"reloadedTabIds":[101]'));
    const reloadIdx = h.events.indexOf('reload:101');
    expect(attachIdx).toBeGreaterThan(-1);
    expect(persistIdx).toBeGreaterThan(attachIdx);
    expect(reloadIdx).toBeGreaterThan(persistIdx);

    // 同じタブに対する再度の自動アタッチ（SW 再起動＋何らかの理由で再試行された場合でも）でリロードループしないこと
    const hRestarted = createHarness({
      sessionState: h.getPersistedSessionState(),
      sessionStatus: 'idle',
      targets: [],
    });
    const res2 = await hRestarted.controller.maybeAutoAttach('sw_init');
    expect(res2).toEqual({ attached: true, reloaded: false, tabId: 101 });
    expect(hRestarted.events.filter((e) => e.startsWith('reload:'))).toEqual([]);
  });

  it('autoReloadOnAttach=false の場合はアタッチのみ行いリロードしないこと', async () => {
    const h = createHarness({ settings: { autoAttach: true, autoReloadOnAttach: false } });
    const res = await h.controller.maybeAutoAttach('tabs_on_updated', 101);
    expect(res).toEqual({ attached: true, reloaded: false, tabId: 101 });
    expect(h.events.some((e) => e.startsWith('reload:'))).toBe(false);
  });

  it('手動 Detach / canceled_by_user 抑止フラグが SW 再起動後も自動アタッチを抑止し、手動 Attach または起動リセットで解除されること', async () => {
    const h = createHarness();
    await h.controller.markSuppressed(101);

    expect(h.getPersistedSessionState().suppressed).toBe(true);
    const blocked = await h.controller.maybeAutoAttach('tabs_on_updated', 101);
    expect(blocked).toEqual({ attached: false, reason: 'suppressed' });
    expect(h.events.some((e) => e.startsWith('attach:'))).toBe(false);

    // SW 再起動後も chrome.storage.session 復元により抑止が継続すること
    const hAfterSwRestart = createHarness({
      sessionState: h.getPersistedSessionState(),
    });
    expect(await hAfterSwRestart.controller.maybeAutoAttach('sw_init')).toEqual({
      attached: false,
      reason: 'suppressed',
    });

    // 手動 Attach で抑止解除＆該当タブのリロード済みマーク解除
    await hAfterSwRestart.controller.clearSuppressionForManualAttach(101);
    expect(hAfterSwRestart.getPersistedSessionState()).toEqual({
      suppressed: false,
      reloadedTabIds: [],
    });

    // ブラウザ再起動（onStartup）でも抑止解除＆自動アタッチ実行
    await hAfterSwRestart.controller.markSuppressed(101);
    await hAfterSwRestart.controller.resetForStartup();
    const afterStartup = await hAfterSwRestart.controller.maybeAutoAttach('on_startup');
    expect(afterStartup).toEqual({ attached: true, reloaded: true, tabId: 101 });
  });

  it('既にデバッガがアタッチ済みの場合は追加アタッチ（複数タブ同時アタッチ）しないこと', async () => {
    const h1 = createHarness({
      sessionStatus: 'attached',
    });
    expect(await h1.controller.maybeAutoAttach('tabs_on_updated', 101)).toEqual({
      attached: false,
      reason: 'busy_or_attached',
    });

    const h2 = createHarness({
      sessionStatus: 'idle',
      targets: [{ attached: true, tabId: 999, url: 'https://discord.com/channels/1/2' }],
    });
    expect(await h2.controller.maybeAutoAttach('tabs_on_updated', 101)).toEqual({
      attached: false,
      reason: 'already_attached_target',
    });
  });

  it('Daemon 待機中に抑止または autoAttach=false へ変更されたら待機を中断しアタッチしないこと', async () => {
    let controllerRef: AutoAttachController | null = null;
    let checkCount = 0;

    const controller = new AutoAttachController({
      getSettings: () => ({ autoAttach: true, autoReloadOnAttach: true }),
      isBridgeEnabled: () => true,
      checkBridgeHealth: async () => {
        checkCount += 1;
        if (checkCount === 1 && controllerRef) {
          await controllerRef.markSuppressed();
        }
        return { ok: false, status: 'unreachable', detail: 'booting' };
      },
      getSessionStatus: () => 'idle',
      getDebuggerTargets: async () => [],
      queryTabs: async () => [{ id: 101, url: 'https://discord.com/channels/1/2', active: true }],
      attachTab: async () => ({ ok: true }),
      reloadTab: async () => {},
      persistSessionState: async () => {},
      sleep: async () => {},
    });
    controllerRef = controller;

    const res = await controller.maybeAutoAttach('on_startup');
    expect(res).toEqual({ attached: false, reason: 'aborted' });
  });

  it('同時の複数自動アタッチ呼び出しが 1 回に集約され重複アタッチ・重複リロードしないこと', async () => {
    const h = createHarness({
      healthResponses: [
        { ok: false, status: 'unreachable', detail: 'booting' },
        { ok: true, status: 'ok', detail: 'ok' },
      ],
    });

    const [r1, r2] = await Promise.all([
      h.controller.maybeAutoAttach('on_startup'),
      h.controller.maybeAutoAttach('tabs_on_updated', 101),
    ]);

    expect(r1).toEqual({ attached: true, reloaded: true, tabId: 101 });
    expect(r2).toEqual({ attached: true, reloaded: true, tabId: 101 });
    expect(h.events.filter((e) => e === 'attach:101')).toHaveLength(1);
    expect(h.events.filter((e) => e === 'reload:101')).toHaveLength(1);
  });
});
