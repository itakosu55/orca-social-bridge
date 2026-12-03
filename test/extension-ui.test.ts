import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addIdToList,
  buildFullDraftFromRaw,
  exportCleanFiltersSchema,
  getIdList,
  hasIdInList,
  removeIdFromList,
  toggleIdInList,
} from '../apps/browser-extension/src/options/filters-state.js';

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
    expect(sidepanelHtml).toContain('id="tab-btn-dashboard"');
    expect(sidepanelHtml).toContain('id="tab-btn-logs"');
    expect(sidepanelHtml).toContain('id="stage-ext-badge"');
    expect(sidepanelHtml).toContain('id="stage-daemon-badge"');
    expect(sidepanelHtml).toContain('id="stage-webhook-badge"');
    expect(sidepanelHtml).not.toContain('/v1/pending');
    expect(sidepanelHtml).not.toContain('pending-list');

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

    // ビルド済み dist も存在すれば options 出力を確認
    const distOptionsJs = resolve(extRoot, 'dist/options/options.js');
    if (existsSync(distOptionsJs)) {
      expect(readFileSync(distOptionsJs, 'utf8').length).toBeGreaterThan(0);
    }
  });
});
