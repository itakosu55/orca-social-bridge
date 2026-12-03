import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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
    ];
    for (const rel of files) {
      const code = readFileSync(resolve(extRoot, rel), 'utf8');
      expect(code).not.toMatch(/\.innerHTML\s*=/);
      expect(code).not.toMatch(/\.outerHTML\s*=/);
      expect(code).not.toMatch(/insertAdjacentHTML\s*\(/);
    }
  });

  it('sidepanel.html と options.html に必要な UI 要素が存在し、Pending キュー UI が含まれないこと', () => {
    const sidepanelHtml = readFileSync(resolve(extRoot, 'src/sidepanel/sidepanel.html'), 'utf8');
    expect(sidepanelHtml).toContain('id="open-options-btn"');
    expect(sidepanelHtml).toContain('id="pipeline-open-options-btn"');
    expect(sidepanelHtml).toContain('id="sidepanel-error-banner"');
    expect(sidepanelHtml).toContain('id="tab-btn-dashboard"');
    expect(sidepanelHtml).toContain('id="tab-btn-logs"');
    expect(sidepanelHtml).toContain('id="stage-ext-badge"');
    expect(sidepanelHtml).toContain('id="stage-daemon-badge"');
    expect(sidepanelHtml).toContain('id="stage-webhook-badge"');
    expect(sidepanelHtml).not.toContain('/v1/pending');
    expect(sidepanelHtml).not.toContain('pending-list');

    const sidepanelTs = readFileSync(resolve(extRoot, 'src/sidepanel/sidepanel.ts'), 'utf8');
    expect(sidepanelTs).toContain('openOptionsPageWithFallback');
    expect(sidepanelTs).not.toContain('void chrome.runtime.openOptionsPage()');

    const optionsHtml = readFileSync(resolve(extRoot, 'src/options/options.html'), 'utf8');
    expect(optionsHtml).toContain('id="bridge-url"');
    expect(optionsHtml).toContain('id="bridge-token"');
    expect(optionsHtml).toContain('id="webhook-badge"');
    expect(optionsHtml).toContain('id="env-override-banner"');
    expect(optionsHtml).toContain('id="spaces-table-wrap"');
    expect(optionsHtml).toContain('id="convs-table-wrap"');
    expect(optionsHtml).toContain('id="roles-table-wrap"');
    expect(optionsHtml).toContain('id="save-filters-btn"');
    expect(optionsHtml).toContain('id="json-tools-details"');

    // ビルド済み dist も存在すれば options 出力および dist/manifest.json 整合性を確認
    const distManifestPath = resolve(extRoot, 'dist/manifest.json');
    if (existsSync(distManifestPath)) {
      const distManifest = JSON.parse(readFileSync(distManifestPath, 'utf8')) as {
        options_ui?: { page: string; open_in_tab?: boolean };
        options_page?: string;
      };
      const optionsPagePath = distManifest.options_ui?.page ?? distManifest.options_page;
      expect(optionsPagePath).toBe('options/options.html');
      expect(existsSync(resolve(extRoot, 'dist', optionsPagePath!))).toBe(true);
    }
    const distOptionsJs = resolve(extRoot, 'dist/options/options.js');
    if (existsSync(distOptionsJs)) {
      expect(readFileSync(distOptionsJs, 'utf8').length).toBeGreaterThan(0);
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
