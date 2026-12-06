import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BridgeClient } from '@orca-social-bridge/extension-core';
import {
  addIdToList,
  buildFullDraftFromRaw,
  exportCleanFiltersSchema,
  getIdList,
  hasIdInList,
  removeIdFromList,
  toggleIdInList,
} from '../apps/browser-extension/src/options/filters-state.js';
import {
  computeCoverageTimelineSegments,
  sortCrawlQueueChannels,
  validateSafeDiscordChannelNavigationUrl,
} from '../apps/browser-extension/src/shared/coverage-helpers.js';
import {
  isMatchingOptionsUrl,
  openOptionsPageWithFallback,
  type OpenOptionsChromeLike,
} from '../apps/browser-extension/src/sidepanel/open-options.js';

const extRoot = resolve(process.cwd(), 'apps/browser-extension');

describe('browser-extension: filters-state ヘルパー', () => {
  it('初期ドラフト生成・トグル・手動追加/削除・{ id, label } 保持が正しく動作すること', () => {
    const draft = buildFullDraftFromRaw({
      version: 1,
      mentions: {
        allowedGuilds: [{ id: 'g-1', label: '既存サーバー' }],
      },
    });

    expect(draft.dm?.enabled).toBe(true);
    expect(draft.mentions?.guildMode).toBe('allowlist');
    expect(hasIdInList(draft, 'mentions.allowedGuilds', 'g-1')).toBe(true);

    // トグル追加（label 自動保存）
    expect(toggleIdInList(draft, 'mentions.allowedGuilds', 'g-2', '新規サーバー')).toBe(true);
    expect(getIdList(draft, 'mentions.allowedGuilds')).toEqual([
      { id: 'g-1', label: '既存サーバー' },
      { id: 'g-2', label: '新規サーバー' },
    ]);

    // トグル削除
    expect(toggleIdInList(draft, 'mentions.allowedGuilds', 'g-1', '既存サーバー')).toBe(false);
    expect(hasIdInList(draft, 'mentions.allowedGuilds', 'g-1')).toBe(false);

    // 手動追加と重複ガード・ラベル補完
    expect(addIdToList(draft, 'exclude.authorIds', 'u-100')).toBe(true);
    expect(addIdToList(draft, 'exclude.authorIds', 'u-100')).toBe(false);
    expect(addIdToList(draft, 'exclude.authorIds', 'u-100', 'スパムユーザー')).toBe(true);
    expect(getIdList(draft, 'exclude.authorIds')).toEqual([{ id: 'u-100', label: 'スパムユーザー' }]);
    expect(removeIdFromList(draft, 'exclude.authorIds', 'u-100')).toBe(true);
    expect(getIdList(draft, 'exclude.authorIds')).toEqual([]);

    const exported = exportCleanFiltersSchema(draft);
    expect(exported.version).toBe(1);
    expect(exported.mentions?.allowedGuilds).toEqual([{ id: 'g-2', label: '新規サーバー' }]);
  });
});

describe('browser-extension: マニフェスト・UI 安全性・構成チェック', () => {
  it('manifest.json が options_ui (open_in_tab: true) を持ち、不要な権限を追加していないこと', () => {
    const manifest = JSON.parse(readFileSync(resolve(extRoot, 'manifest.json'), 'utf8')) as {
      permissions: string[];
      options_ui?: { page: string; open_in_tab?: boolean };
    };
    expect(manifest.permissions).toEqual(['debugger', 'tabs', 'sidePanel', 'storage']);
    expect(manifest.options_ui).toEqual({
      page: 'options/options.html',
      open_in_tab: true,
    });
  });

  it('拡張機能ソースに innerHTML / outerHTML / insertAdjacentHTML による XSS 経路が存在しないこと', () => {
    const files = [
      'src/service-worker.ts',
      'src/sidepanel/sidepanel.ts',
      'src/sidepanel/open-options.ts',
      'src/options/options.ts',
      'src/options/filters-state.ts',
      'src/coverage/coverage.ts',
      'src/shared/coverage-helpers.ts',
    ];
    for (const rel of files) {
      const code = readFileSync(resolve(extRoot, rel), 'utf8');
      expect(code).not.toMatch(/\.innerHTML\s*=/);
      expect(code).not.toMatch(/\.outerHTML\s*=/);
      expect(code).not.toMatch(/insertAdjacentHTML\s*\(/);
    }
  });

  it('sidepanel.html / options.html / coverage.html に必要な UI 要素が存在し、Pending キュー UI が含まれないこと', () => {
    const sidepanelHtml = readFileSync(resolve(extRoot, 'src/sidepanel/sidepanel.html'), 'utf8');
    expect(sidepanelHtml).toContain('id="open-options-btn"');
    expect(sidepanelHtml).toContain('id="pipeline-open-options-btn"');
    expect(sidepanelHtml).toContain('id="sidepanel-error-banner"');
    expect(sidepanelHtml).toContain('id="tab-btn-dashboard"');
    expect(sidepanelHtml).toContain('id="tab-btn-crawl"');
    expect(sidepanelHtml).toContain('id="tab-btn-logs"');
    expect(sidepanelHtml).toContain('id="open-coverage-btn"');
    expect(sidepanelHtml).toContain('id="crawl-complete-banner"');
    expect(sidepanelHtml).toContain('id="crawl-next-incomplete-btn"');
    expect(sidepanelHtml).toContain('id="stage-ext-badge"');
    expect(sidepanelHtml).toContain('id="stage-daemon-badge"');
    expect(sidepanelHtml).toContain('id="stage-webhook-badge"');
    expect(sidepanelHtml).not.toContain('/v1/pending');
    expect(sidepanelHtml).not.toContain('pending-list');

    const sidepanelTs = readFileSync(resolve(extRoot, 'src/sidepanel/sidepanel.ts'), 'utf8');
    expect(sidepanelTs).toContain('openOptionsPageWithFallback');
    expect(sidepanelTs).not.toContain('void chrome.runtime.openOptionsPage()');

    const optionsHtml = readFileSync(resolve(extRoot, 'src/options/options.html'), 'utf8');
    expect(optionsHtml).toContain('id="open-coverage-link-btn"');
    expect(optionsHtml).toContain('id="bridge-url"');
    expect(optionsHtml).toContain('id="bridge-token"');
    expect(optionsHtml).toContain('id="webhook-badge"');
    expect(optionsHtml).toContain('id="env-override-banner"');
    expect(optionsHtml).toContain('id="spaces-table-wrap"');
    expect(optionsHtml).toContain('id="convs-table-wrap"');
    expect(optionsHtml).toContain('id="roles-table-wrap"');
    expect(optionsHtml).toContain('id="save-filters-btn"');
    expect(optionsHtml).toContain('id="json-tools-details"');

    const coverageHtml = readFileSync(resolve(extRoot, 'src/coverage/coverage.html'), 'utf8');
    expect(coverageHtml).toContain('id="spaces-list"');
    expect(coverageHtml).toContain('id="channels-tree-container"');
    expect(coverageHtml).toContain('id="inaccessible-section"');
    expect(coverageHtml).toContain('id="kpi-complete"');
    expect(coverageHtml).not.toMatch(/\son[a-z]+\s*=/i);

    // ビルド済み dist も存在すれば options / coverage 出力および dist/manifest.json 整合性を確認
    const distManifestPath = resolve(extRoot, 'dist/manifest.json');
    if (existsSync(distManifestPath)) {
      const distManifest = JSON.parse(readFileSync(distManifestPath, 'utf8')) as {
        options_ui?: { page: string; open_in_tab?: boolean };
        options_page?: string;
      };
      const optionsPagePath = distManifest.options_ui?.page ?? distManifest.options_page;
      expect(optionsPagePath).toBe('options/options.html');
      expect(existsSync(resolve(extRoot, 'dist', optionsPagePath!))).toBe(true);
      expect(existsSync(resolve(extRoot, 'dist/coverage/coverage.html'))).toBe(true);
    }
    const distOptionsJs = resolve(extRoot, 'dist/options/options.js');
    if (existsSync(distOptionsJs)) {
      expect(readFileSync(distOptionsJs, 'utf8').length).toBeGreaterThan(0);
    }
    const distCoverageJs = resolve(extRoot, 'dist/coverage/coverage.js');
    if (existsSync(distCoverageJs)) {
      expect(readFileSync(distCoverageJs, 'utf8').length).toBeGreaterThan(0);
    }
  });
});

describe('browser-extension: 設定画面オープン（openOptionsPageWithFallback）', () => {
  const OPTIONS_URL = 'chrome-extension://test-ext-id/options/options.html';

  it('chrome.runtime.openOptionsPage() が成功した場合はそのまま完了すること', async () => {
    const openOptionsPage = vi.fn(async () => {});
    const tabsCreate = vi.fn(async () => ({ id: 99, url: OPTIONS_URL }));
    const api: OpenOptionsChromeLike = {
      runtime: {
        openOptionsPage,
        getURL: (path) => `chrome-extension://test-ext-id/${path}`,
      },
      tabs: {
        create: tabsCreate,
      },
    };

    const res = await openOptionsPageWithFallback(api);
    expect(res).toEqual({ ok: true, method: 'runtime.openOptionsPage' });
    expect(openOptionsPage).toHaveBeenCalledTimes(1);
    expect(tabsCreate).not.toHaveBeenCalled();
  });

  it('openOptionsPage() が "Could not create an options page." で reject された場合、既存タブが無ければ chrome.tabs.create() へフォールバックすること', async () => {
    const openOptionsPage = vi.fn(async () => {
      throw new Error('Could not create an options page.');
    });
    const tabsQuery = vi.fn(async () => []);
    const tabsUpdate = vi.fn(async () => undefined);
    const tabsCreate = vi.fn(async () => ({ id: 42, url: OPTIONS_URL }));

    const api: OpenOptionsChromeLike = {
      runtime: {
        openOptionsPage,
        getURL: (path) => `chrome-extension://test-ext-id/${path}`,
      },
      tabs: {
        query: tabsQuery,
        update: tabsUpdate,
        create: tabsCreate,
      },
    };

    const res = await openOptionsPageWithFallback(api);
    expect(res).toEqual({ ok: true, method: 'tabs.create', tabId: 42 });
    expect(tabsQuery).toHaveBeenCalledWith({ url: `${OPTIONS_URL}*` });
    expect(tabsUpdate).not.toHaveBeenCalled();
    expect(tabsCreate).toHaveBeenCalledWith({ url: OPTIONS_URL, active: true });
  });

  it('openOptionsPage() 失敗時に既に開いている options.html タブ（ハッシュ付き含む）があれば再利用（アクティブ化）すること', async () => {
    const openOptionsPage = vi.fn(async () => {
      throw new Error('Could not create an options page.');
    });
    const tabsQuery = vi.fn(async () => [
      { id: 15, windowId: 7, url: `${OPTIONS_URL}#section-filters` },
    ]);
    const tabsUpdate = vi.fn(async () => ({ id: 15, windowId: 7, url: `${OPTIONS_URL}#section-filters` }));
    const tabsCreate = vi.fn(async () => ({ id: 99, url: OPTIONS_URL }));
    const windowsUpdate = vi.fn(async () => ({}));

    const api: OpenOptionsChromeLike = {
      runtime: {
        openOptionsPage,
        getURL: (path) => `chrome-extension://test-ext-id/${path}`,
      },
      tabs: {
        query: tabsQuery,
        update: tabsUpdate,
        create: tabsCreate,
      },
      windows: {
        update: windowsUpdate,
      },
    };

    const res = await openOptionsPageWithFallback(api);
    expect(res).toEqual({ ok: true, method: 'tabs.update', tabId: 15 });
    expect(tabsUpdate).toHaveBeenCalledWith(15, { active: true });
    expect(windowsUpdate).toHaveBeenCalledWith(7, { focused: true });
    expect(tabsCreate).not.toHaveBeenCalled();
  });

  it('tabs.query / tabs.update が失敗しても tabs.create() で新規タブ作成を試みること', async () => {
    const openOptionsPage = vi.fn(async () => {
      throw new Error('Could not create an options page.');
    });
    const tabsQuery = vi.fn(async () => {
      throw new Error('tabs.query failed');
    });
    const tabsUpdate = vi.fn(async () => undefined);
    const tabsCreate = vi.fn(async () => ({ id: 55, url: OPTIONS_URL }));

    const api: OpenOptionsChromeLike = {
      runtime: {
        openOptionsPage,
        getURL: (path) => `chrome-extension://test-ext-id/${path}`,
      },
      tabs: {
        query: tabsQuery,
        update: tabsUpdate,
        create: tabsCreate,
      },
    };

    const res = await openOptionsPageWithFallback(api);
    expect(res).toEqual({ ok: true, method: 'tabs.create', tabId: 55 });
    expect(tabsCreate).toHaveBeenCalledWith({ url: OPTIONS_URL, active: true });
  });

  it('openOptionsPage() とフォールバックの両方が失敗しても reject せずエラーメッセージを返すこと', async () => {
    const api: OpenOptionsChromeLike = {
      runtime: {
        openOptionsPage: async () => {
          throw new Error('Could not create an options page.');
        },
        getURL: (path) => `chrome-extension://test-ext-id/${path}`,
      },
      tabs: {
        query: async () => [],
        update: async () => undefined,
        create: async () => {
          throw new Error('No current window');
        },
      },
    };

    const res = await openOptionsPageWithFallback(api);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain('Could not create an options page.');
      expect(res.error).toContain('No current window');
    }
  });

  it('isMatchingOptionsUrl が完全一致・ハッシュ・クエリ付きのみ一致判定すること', () => {
    expect(isMatchingOptionsUrl(OPTIONS_URL, OPTIONS_URL)).toBe(true);
    expect(isMatchingOptionsUrl(`${OPTIONS_URL}#section-filters`, OPTIONS_URL)).toBe(true);
    expect(isMatchingOptionsUrl(`${OPTIONS_URL}?tab=1`, OPTIONS_URL)).toBe(true);
    expect(isMatchingOptionsUrl(`${OPTIONS_URL}.bak`, OPTIONS_URL)).toBe(false);
  });
});

describe('browser-extension: カバレッジ補助関数・URL 厳格検証・BridgeClient カバレッジ API', () => {
  it('validateSafeDiscordChannelNavigationUrl が安全な Discord URL のみ許可し、危険 URL を拒否すること', () => {
    expect(validateSafeDiscordChannelNavigationUrl('https://discord.com/channels/100/200')).toBe(
      'https://discord.com/channels/100/200',
    );
    expect(validateSafeDiscordChannelNavigationUrl('https://ptb.discord.com/channels/@me/300/400')).toBe(
      'https://ptb.discord.com/channels/@me/300/400',
    );
    expect(validateSafeDiscordChannelNavigationUrl('https://canary.discord.com/channels/100/200/threads/500')).toBe(
      'https://canary.discord.com/channels/100/200/threads/500',
    );

    expect(validateSafeDiscordChannelNavigationUrl('javascript:alert(1)')).toBeNull();
    expect(validateSafeDiscordChannelNavigationUrl('http://discord.com/channels/100/200')).toBeNull();
    expect(validateSafeDiscordChannelNavigationUrl('https://evil.example.com/channels/100/200')).toBeNull();
    expect(validateSafeDiscordChannelNavigationUrl('https://discord.com/channels/100/200?redirect=evil')).toBeNull();
    expect(validateSafeDiscordChannelNavigationUrl('https://discord.com/channels/../../etc')).toBeNull();
    expect(validateSafeDiscordChannelNavigationUrl('https://discord.com/login')).toBeNull();
  });

  it('computeCoverageTimelineSegments と sortCrawlQueueChannels が正しく計算・優先順位付けすること', () => {
    const segs = computeCoverageTimelineSegments({
      createdAt: '2026-11-01T00:00:00.000Z',
      earliestMessageAt: '2026-11-10T00:00:00.000Z',
      coverageIntervals: [
        {
          startSortKey: 'sf:1',
          endSortKey: 'sf:2',
          startMessageId: '1',
          endMessageId: '2',
          startTimestamp: '2026-11-10T00:00:00.000Z',
          endTimestamp: '2026-11-20T00:00:00.000Z',
          includesBeginning: false,
          sourceKind: 'rest_latest',
          observedAt: '2026-11-20T00:00:00.000Z',
        },
      ],
      possibleGaps: [
        { from: '2026-11-05T00:00:00.000Z', to: '2026-11-10T00:00:00.000Z', reason: 'between_intervals' },
      ],
      nowMs: Date.parse('2026-11-20T00:00:00.000Z'),
    });
    expect(segs.some((s) => s.kind === 'captured')).toBe(true);
    expect(segs.some((s) => s.kind === 'gap')).toBe(true);

    const sorted = sortCrawlQueueChannels([
      {
        conversationKey: 'discord:channel:1',
        platform: 'discord',
        scope: 'guild',
        channelId: '1',
        name: 'unstarted',
        parentId: null,
        channelType: 0,
        position: 1,
        isArchived: false,
        inferredReadable: true,
        crawlPolicy: 'default',
        effectivePolicy: 'default',
        isNonTextChannel: false,
        status: 'unstarted',
        reachedBeginning: false,
        messageCount: 0,
        createdAt: null,
        earliestMessageAt: null,
        latestMessageAt: null,
        remoteLastMessageId: null,
        coverageIntervals: [],
        possibleGaps: [],
        channelJumpUrl: null,
        oldestJumpUrl: null,
        firstGapJumpUrl: null,
      },
      {
        conversationKey: 'discord:channel:2',
        platform: 'discord',
        scope: 'guild',
        channelId: '2',
        name: 'gapped',
        parentId: null,
        channelType: 0,
        position: 2,
        isArchived: false,
        inferredReadable: true,
        crawlPolicy: 'default',
        effectivePolicy: 'default',
        isNonTextChannel: false,
        status: 'gapped',
        reachedBeginning: false,
        messageCount: 10,
        createdAt: null,
        earliestMessageAt: null,
        latestMessageAt: null,
        remoteLastMessageId: null,
        coverageIntervals: [],
        possibleGaps: [],
        channelJumpUrl: null,
        oldestJumpUrl: null,
        firstGapJumpUrl: null,
      },
      {
        conversationKey: 'discord:channel:3',
        platform: 'discord',
        scope: 'guild',
        channelId: '3',
        name: 'inaccessible',
        parentId: null,
        channelType: 0,
        position: 0,
        isArchived: false,
        inferredReadable: false,
        crawlPolicy: 'default',
        effectivePolicy: 'default',
        isNonTextChannel: false,
        status: 'unstarted',
        reachedBeginning: false,
        messageCount: 0,
        createdAt: null,
        earliestMessageAt: null,
        latestMessageAt: null,
        remoteLastMessageId: null,
        coverageIntervals: [],
        possibleGaps: [],
        channelJumpUrl: null,
        oldestJumpUrl: null,
        firstGapJumpUrl: null,
      },
    ]);
    expect(sorted.map((c) => c.channelId)).toEqual(['2', '1']);
  });

  it('BridgeClient の getCoverageSummary / getSpaceCoverage / getChannelCoverage / updateCoveragePolicy が正しいリクエストを送ること', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(JSON.stringify({ ok: true, spaces: [], channels: [], totals: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const client = new BridgeClient(
      { enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: 'tok-123' },
      { fetch: mockFetch },
    );

    expect((await client.getCoverageSummary({ q: 'dev' })).ok).toBe(true);
    expect((await client.getSpaceCoverage({ spaceId: '@me', includeNonText: false })).ok).toBe(true);
    expect((await client.getChannelCoverage({ channelId: 'ch-1' })).ok).toBe(true);
    expect(
      (await client.updateCoveragePolicy({ targetType: 'space', id: 'g-1', policy: 'priority' })).ok,
    ).toBe(true);

    expect(calls[0]).toMatchObject({ url: 'http://127.0.0.1:48731/v1/coverage/summary?q=dev', method: 'GET' });
    expect(calls[1]).toMatchObject({
      url: 'http://127.0.0.1:48731/v1/coverage/space?spaceId=%40me&includeNonText=false',
      method: 'GET',
    });
    expect(calls[2]).toMatchObject({ url: 'http://127.0.0.1:48731/v1/coverage?channelId=ch-1', method: 'GET' });
    expect(calls[3]).toMatchObject({
      url: 'http://127.0.0.1:48731/v1/coverage/policy',
      method: 'PATCH',
      body: JSON.stringify({ targetType: 'space', id: 'g-1', policy: 'priority' }),
    });
  });
});
