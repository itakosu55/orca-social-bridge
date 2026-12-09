// Options ページ UI ロジック（ローカルブリッジ接続設定 + filters.local.json GUI + JSON ツール）
// 規約: 生の HTML 文字列代入は一切使用せず、document.createElement + textContent のみで安全に描画する。

import {
  parseFiltersJson,
  sanitizeFiltersFileSchema,
  type ConversationSummary,
  type FiltersFileSchema,
  type MentionGuildMode,
  type ReactionCancelScope,
  type SpaceSummary,
} from '@orca-social-bridge/core';
import type {
  AutoAttachSettings,
  BridgeApiResult,
  BridgeConversationsResponse,
  BridgeDeliveryStats,
  BridgeFiltersConfigResponse,
  BridgeHealthStats,
  BridgeRoleItem,
  BridgeRolesResponse,
  BridgeSpacesResponse,
} from '@orca-social-bridge/extension-core';
import {
  addIdToList,
  buildFullDraftFromRaw,
  exportCleanFiltersSchema,
  getIdList,
  hasIdInList,
  normalizeEntry,
  OVERRIDE_REASONS,
  removeIdFromList,
  toggleIdInList,
  type IdListKey,
} from './filters-state.js';
import type { PassiveCdpSnapshot } from '@orca-social-bridge/adapter-discord-cdp';
import type { WebConsoleView } from '../shared/console-launcher.js';
import type { SensorHeartbeatView } from '../shared/heartbeat.js';

interface SafeBridgeSettingsView {
  enabled: boolean;
  bridgeUrl: string;
  hasToken: boolean;
}

interface CandidateTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
  isDiscord: boolean;
  isLocalMock: boolean;
}

interface EnvelopeMessage {
  ok?: boolean;
  error?: string;
  state?: PassiveCdpSnapshot;
  bridgeSettings?: SafeBridgeSettingsView;
  autoAttachSettings?: AutoAttachSettings;
  autoAttachSuppressed?: boolean;
  bridgeStats?: BridgeDeliveryStats;
  daemonStats?: BridgeHealthStats | null;
  sensorHeartbeat?: SensorHeartbeatView;
  tabs?: CandidateTab[];
  health?: { ok: boolean; status: string; detail: string; stats?: BridgeHealthStats };
}

// --- DOM 要素 ---
const bridgeStatusBadgeEl = document.getElementById('bridge-status-badge') as HTMLElement;
const bridgeEnabledEl = document.getElementById('bridge-enabled') as HTMLInputElement;
const bridgeUrlEl = document.getElementById('bridge-url') as HTMLInputElement;
const bridgeTokenEl = document.getElementById('bridge-token') as HTMLInputElement;
const bridgeSaveBtn = document.getElementById('bridge-save-btn') as HTMLButtonElement;
const bridgeTestBtn = document.getElementById('bridge-test-btn') as HTMLButtonElement;
const bridgeClearTokenBtn = document.getElementById('bridge-clear-token-btn') as HTMLButtonElement;
const bridgeFeedbackEl = document.getElementById('bridge-feedback') as HTMLElement;

const autoAttachStatusBadgeEl = document.getElementById('auto-attach-status-badge') as HTMLElement;
const optAutoAttachEl = document.getElementById('opt-auto-attach') as HTMLInputElement;
const optAutoReloadEl = document.getElementById('opt-auto-reload') as HTMLInputElement;
const autoAttachFeedbackEl = document.getElementById('auto-attach-feedback') as HTMLElement;

const webhookBadgeEl = document.getElementById('webhook-badge') as HTMLElement;
const webhookConfiguredValEl = document.getElementById('webhook-configured-val') as HTMLElement;
const webhookSignedValEl = document.getElementById('webhook-signed-val') as HTMLElement;
const webhookDryrunValEl = document.getElementById('webhook-dryrun-val') as HTMLElement;
const webhookCountsValEl = document.getElementById('webhook-counts-val') as HTMLElement;

const filtersFilePathEl = document.getElementById('filters-file-path') as HTMLElement;
const filtersFileExistsBadgeEl = document.getElementById('filters-file-exists-badge') as HTMLElement;
const reloadFiltersTopBtn = document.getElementById('reload-filters-top-btn') as HTMLButtonElement;
const reloadFiltersEmptyBtn = document.getElementById('reload-filters-empty-btn') as HTMLButtonElement;
const filtersEmptyStateEl = document.getElementById('filters-empty-state') as HTMLElement;
const filtersEmptyMessageEl = document.getElementById('filters-empty-message') as HTMLElement;
const filtersEditorContainerEl = document.getElementById('filters-editor-container') as HTMLElement;

const envOverrideBannerEl = document.getElementById('env-override-banner') as HTMLElement;
const envOverrideKeysTextEl = document.getElementById('env-override-keys-text') as HTMLElement;

const cfgDmEnabledEl = document.getElementById('cfg-dm-enabled') as HTMLInputElement;
const cfgDmGroupEl = document.getElementById('cfg-dm-group') as HTMLInputElement;
const cfgMentionsEnabledEl = document.getElementById('cfg-mentions-enabled') as HTMLInputElement;
const cfgMentionsGuildModeEl = document.getElementById('cfg-mentions-guild-mode') as HTMLSelectElement;
const cfgMentionsRepliesEl = document.getElementById('cfg-mentions-replies') as HTMLInputElement;
const cfgMentionsEveryoneEl = document.getElementById('cfg-mentions-everyone') as HTMLInputElement;
const cfgRolesEnabledEl = document.getElementById('cfg-roles-enabled') as HTMLInputElement;
const cfgRolesPeerCancelEl = document.getElementById('cfg-roles-peer-cancel') as HTMLInputElement;
const cfgBotsIgnoreEl = document.getElementById('cfg-bots-ignore') as HTMLInputElement;

const refreshSpacesBtn = document.getElementById('refresh-spaces-btn') as HTMLButtonElement;
const spacesSearchEl = document.getElementById('spaces-search') as HTMLInputElement;
const spacesTableWrapEl = document.getElementById('spaces-table-wrap') as HTMLElement;

const refreshConvsBtn = document.getElementById('refresh-convs-btn') as HTMLButtonElement;
const convsSearchEl = document.getElementById('convs-search') as HTMLInputElement;
const convsScopeFilterEl = document.getElementById('convs-scope-filter') as HTMLSelectElement;
const convsGuildFilterEl = document.getElementById('convs-guild-filter') as HTMLSelectElement;
const convsTableWrapEl = document.getElementById('convs-table-wrap') as HTMLElement;

const refreshRolesBtn = document.getElementById('refresh-roles-btn') as HTMLButtonElement;
const rolesGuildSelectEl = document.getElementById('roles-guild-select') as HTMLSelectElement;
const rolesSelfSummaryEl = document.getElementById('roles-self-summary') as HTMLElement;
const rolesTableWrapEl = document.getElementById('roles-table-wrap') as HTMLElement;

const cfgTimingDelayMinEl = document.getElementById('cfg-timing-delay-min') as HTMLInputElement;
const cfgTimingDelayMsEl = document.getElementById('cfg-timing-delay-ms') as HTMLInputElement;
const cfgTimingMaxWaitEl = document.getElementById('cfg-timing-max-wait') as HTMLInputElement;
const cfgTimingMaxWaitHintEl = document.getElementById('cfg-timing-max-wait-hint') as HTMLElement;
const cfgTimingMaxAgeEl = document.getElementById('cfg-timing-max-age') as HTMLInputElement;
const cfgTimingMaxAgeHintEl = document.getElementById('cfg-timing-max-age-hint') as HTMLElement;
const cfgTimingStartupGraceEl = document.getElementById('cfg-timing-startup-grace') as HTMLInputElement;
const cfgTimingStartupGraceHintEl = document.getElementById('cfg-timing-startup-grace-hint') as HTMLElement;
const cfgTimingCancelScopeEl = document.getElementById('cfg-timing-cancel-scope') as HTMLSelectElement;

const overridesByReasonListEl = document.getElementById('overrides-by-reason-list') as HTMLElement;
const overridesByGuildListEl = document.getElementById('overrides-by-guild-list') as HTMLElement;
const addOverrideGuildIdEl = document.getElementById('add-override-guild-id') as HTMLInputElement;
const addOverrideGuildMsEl = document.getElementById('add-override-guild-ms') as HTMLInputElement;
const addOverrideGuildBtn = document.getElementById('add-override-guild-btn') as HTMLButtonElement;
const observedGuildsDatalistEl = document.getElementById('observed-guilds-datalist') as HTMLDataListElement;

const overridesByChannelListEl = document.getElementById('overrides-by-channel-list') as HTMLElement;
const addOverrideChannelIdEl = document.getElementById('add-override-channel-id') as HTMLInputElement;
const addOverrideChannelMsEl = document.getElementById('add-override-channel-ms') as HTMLInputElement;
const addOverrideChannelBtn = document.getElementById('add-override-channel-btn') as HTMLButtonElement;
const observedChannelsDatalistEl = document.getElementById('observed-channels-datalist') as HTMLDataListElement;

const dirtyIndicatorEl = document.getElementById('dirty-indicator') as HTMLElement;
const filtersFeedbackEl = document.getElementById('filters-feedback') as HTMLElement;
const reloadFiltersBtn = document.getElementById('reload-filters-btn') as HTMLButtonElement;
const saveFiltersBtn = document.getElementById('save-filters-btn') as HTMLButtonElement;

const jsonPreviewEl = document.getElementById('json-preview') as HTMLTextAreaElement;
const jsonCopyBtn = document.getElementById('json-copy-btn') as HTMLButtonElement;
const jsonDownloadBtn = document.getElementById('json-download-btn') as HTMLButtonElement;
const jsonFileInputEl = document.getElementById('json-file-input') as HTMLInputElement;
const jsonImportTextEl = document.getElementById('json-import-text') as HTMLTextAreaElement;
const jsonImportApplyBtn = document.getElementById('json-import-apply-btn') as HTMLButtonElement;
const jsonFeedbackEl = document.getElementById('json-feedback') as HTMLElement;
const openCoverageLinkBtn = document.getElementById('open-coverage-link-btn') as HTMLAnchorElement | null;
const openWebConsoleBtn = document.getElementById('open-web-console-btn') as HTMLButtonElement | null;
const consoleLaunchFeedbackEl = document.getElementById('console-launch-feedback') as HTMLElement | null;
const legacyFiltersDetailsEl = document.getElementById('legacy-filters-details') as HTMLDetailsElement | null;
const sensorStageBadgeEl = document.getElementById('sensor-stage-badge') as HTMLElement | null;
const sensorHeartbeatMetaEl = document.getElementById('sensor-heartbeat-meta') as HTMLElement | null;
const sensorTabSelectEl = document.getElementById('sensor-tab-select') as HTMLSelectElement | null;
const sensorRefreshTabsBtn = document.getElementById('sensor-refresh-tabs-btn') as HTMLButtonElement | null;
const sensorAttachBtn = document.getElementById('sensor-attach-btn') as HTMLButtonElement | null;
const sensorDetachBtn = document.getElementById('sensor-detach-btn') as HTMLButtonElement | null;
const sensorControlFeedbackEl = document.getElementById('sensor-control-feedback') as HTMLElement | null;

// --- アプリケーション状態 ---
let draftConfig: FiltersFileSchema = buildFullDraftFromRaw(null);
let savedJsonSnapshot = '';
let overriddenKeys = new Set<string>();
let observedSpaces: SpaceSummary[] = [];
let observedConversations: ConversationSummary[] = [];
let observedRolesData: BridgeRolesResponse | null = null;
let bridgeFormInitialized = false;
let legacyFiltersLoaded = false;
let currentTabs: CandidateTab[] = [];
let currentAttachedTabId: number | null = null;

function setBadge(el: HTMLElement, kind: 'idle' | 'attached' | 'busy' | 'error', text: string): void {
  el.className = 'badge';
  el.classList.add(`badge-${kind}`);
  el.textContent = text;
}

function showBoxFeedback(el: HTMLElement, msg: string, kind: 'muted' | 'ok' | 'error'): void {
  el.hidden = false;
  el.className = 'info-box';
  el.classList.add(kind === 'ok' ? 'info-ok' : kind === 'error' ? 'info-error' : 'info-muted');
  el.textContent = msg;
}

function formatReadableMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '-';
  if (ms === 0) return '0 ms (上限なし)';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} 秒`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} 分`;
  return `${(ms / 3_600_000).toFixed(1)} 時間`;
}

function isDirty(): boolean {
  try {
    return JSON.stringify(exportCleanFiltersSchema(draftConfig)) !== savedJsonSnapshot;
  } catch {
    return true;
  }
}

function refreshDirtyAndJsonPreview(): void {
  const dirty = isDirty();
  if (dirty) {
    setBadge(dirtyIndicatorEl, 'busy', '未保存の変更あり');
  } else {
    setBadge(dirtyIndicatorEl, 'attached', '保存済み');
  }
  try {
    jsonPreviewEl.value = JSON.stringify(exportCleanFiltersSchema(draftConfig), null, 2);
  } catch {
    jsonPreviewEl.value = JSON.stringify(draftConfig, null, 2);
  }
}

function renderBridgeSection(
  settings?: SafeBridgeSettingsView,
  stats?: BridgeDeliveryStats,
  daemonStats?: BridgeHealthStats | null,
  forceSyncInputs = false,
): void {
  if (settings && (!bridgeFormInitialized || forceSyncInputs)) {
    bridgeEnabledEl.checked = settings.enabled;
    bridgeUrlEl.value = settings.bridgeUrl;
    bridgeTokenEl.placeholder = settings.hasToken ? '設定済み（変更時のみ入力）' : 'BRIDGE_TOKEN を入力';
    bridgeFormInitialized = true;
  } else if (settings) {
    bridgeTokenEl.placeholder = settings.hasToken ? '設定済み（変更時のみ入力）' : 'BRIDGE_TOKEN を入力';
  }

  if (stats) {
    if (stats.lastHealthStatus === 'ok') {
      setBadge(bridgeStatusBadgeEl, 'attached', settings?.enabled ? '連携 ON (正常)' : '疎通 OK (OFF)');
    } else if (stats.lastHealthStatus === 'unauthorized') {
      setBadge(bridgeStatusBadgeEl, 'error', '認証エラー');
    } else if (stats.lastHealthStatus === 'unreachable') {
      setBadge(bridgeStatusBadgeEl, 'error', '未接続');
    } else {
      setBadge(bridgeStatusBadgeEl, 'idle', settings?.enabled ? '連携 ON' : '連携 OFF');
    }
  }

  const wh = daemonStats?.webhook;
  if (!wh) {
    setBadge(webhookBadgeEl, 'idle', '未取得');
    webhookConfiguredValEl.textContent = '-';
    webhookSignedValEl.textContent = '-';
    webhookDryrunValEl.textContent = '-';
    webhookCountsValEl.textContent = '-';
    return;
  }

  if (wh.configured) {
    setBadge(webhookBadgeEl, 'attached', wh.signed ? '有効 (署名あり)' : '有効 (署名なし)');
  } else if (wh.dryRun) {
    setBadge(webhookBadgeEl, 'busy', 'Dry-run / 未設定');
  } else {
    setBadge(webhookBadgeEl, 'idle', '未設定');
  }

  webhookConfiguredValEl.textContent = wh.configured ? '設定済み' : '未設定';
  webhookSignedValEl.textContent = wh.signed ? 'あり (Standard Webhooks)' : 'なし';
  webhookDryrunValEl.textContent = wh.dryRun ? '有効' : '無効';
  webhookCountsValEl.textContent = `${wh.delivered} / ${wh.failed}`;
}

function renderAutoAttachSection(
  autoAttachSettings?: AutoAttachSettings,
  suppressed?: boolean,
): void {
  if (!autoAttachSettings) return;
  optAutoAttachEl.checked = autoAttachSettings.autoAttach;
  optAutoReloadEl.checked = autoAttachSettings.autoReloadOnAttach;
  if (!autoAttachSettings.autoAttach) {
    setBadge(autoAttachStatusBadgeEl, 'idle', '手動のみ');
  } else if (suppressed) {
    setBadge(autoAttachStatusBadgeEl, 'busy', '一時停止中');
  } else {
    setBadge(autoAttachStatusBadgeEl, 'attached', '有効');
  }
}

function applyEnvOverrideVisuals(): void {
  if (overriddenKeys.size > 0) {
    envOverrideBannerEl.hidden = false;
    envOverrideKeysTextEl.textContent = [...overriddenKeys].join(', ');
  } else {
    envOverrideBannerEl.hidden = true;
    envOverrideKeysTextEl.textContent = '';
  }

  const containers = document.querySelectorAll<HTMLElement>('[data-env-field]');
  for (const container of containers) {
    const key = container.dataset.envField ?? '';
    const isOverridden = overriddenKeys.has(key);
    const badge = container.querySelector<HTMLElement>('.env-badge');
    if (badge) {
      badge.hidden = !isOverridden;
    }
    const inputs = container.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
      'input, select, button',
    );
    for (const input of inputs) {
      input.disabled = isOverridden;
    }
  }
}

function renderChipEditor(listKey: IdListKey, containerId: string): void {
  const container = document.getElementById(containerId);
  if (!container) return;
  container.replaceChildren();

  const entries = getIdList(draftConfig, listKey);
  const disabled = overriddenKeys.has(listKey);

  if (entries.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'hint-inline';
    empty.textContent = '(なし)';
    container.appendChild(empty);
    return;
  }

  for (const rawEntry of entries) {
    const { id, label } = normalizeEntry(rawEntry);
    const chip = document.createElement('span');
    chip.className = 'chip';

    const text = document.createElement('span');
    text.textContent = label ? `${label} (${id})` : id;
    chip.appendChild(text);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'chip-remove';
    removeBtn.title = `${id} を削除`;
    removeBtn.setAttribute('aria-label', `${id} を削除`);
    removeBtn.textContent = '×';
    removeBtn.disabled = disabled;
    removeBtn.addEventListener('click', () => {
      if (removeIdFromList(draftConfig, listKey, id)) {
        renderAllFilterViews();
      }
    });
    chip.appendChild(removeBtn);

    container.appendChild(chip);
  }
}

function renderAllChipEditors(): void {
  renderChipEditor('mentions.allowedGuilds', 'chips-allowed-guilds');
  renderChipEditor('exclude.guildIds', 'chips-exclude-guilds');
  renderChipEditor('allowedChannels', 'chips-allowed-channels');
  renderChipEditor('exclude.channelIds', 'chips-exclude-channels');
  renderChipEditor('dm.excludeChannelIds', 'chips-dm-exclude-channels');
  renderChipEditor('mentions.roles.excludeRoleIds', 'chips-exclude-roles');
  renderChipEditor('mentions.roles.noPeerCancelRoleIds', 'chips-no-peer-roles');
  renderChipEditor('exclude.authorIds', 'chips-exclude-authors');
  renderChipEditor('bots.allowAuthorIds', 'chips-allow-bots');
  renderChipEditor('selfUserIds', 'chips-self-users');
}

function renderSpacesTable(): void {
  spacesTableWrapEl.replaceChildren();
  const keyword = spacesSearchEl.value.trim().toLowerCase();
  const filtered = observedSpaces.filter((s) => {
    if (!keyword) return true;
    return `${s.name ?? ''} ${s.spaceId}`.toLowerCase().includes(keyword);
  });

  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const title of ['サーバー名 / ID', '観測数', 'メンション許可', '強制除外']) {
    const th = document.createElement('th');
    th.textContent = title;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'empty-cell';
    td.textContent = observedSpaces.length === 0
      ? 'まだ観測済みサーバーがありません。Discord を開いて監視を開始してください。'
      : '検索条件に一致するサーバーがありません。';
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    const allowDisabled = overriddenKeys.has('mentions.allowedGuilds');
    const exclDisabled = overriddenKeys.has('exclude.guildIds');

    for (const sp of filtered) {
      const tr = document.createElement('tr');

      const nameTd = document.createElement('td');
      const nameDiv = document.createElement('div');
      nameDiv.textContent = sp.name ?? '(名称未取得)';
      const idDiv = document.createElement('div');
      idDiv.className = 'mono-id';
      idDiv.textContent = sp.spaceId;
      nameTd.append(nameDiv, idDiv);

      const countTd = document.createElement('td');
      countTd.textContent = `${sp.channelCount} ch / ${sp.messageCount} msg`;

      const allowTd = document.createElement('td');
      const isAllowed = hasIdInList(draftConfig, 'mentions.allowedGuilds', sp.spaceId);
      const allowBtn = document.createElement('button');
      allowBtn.type = 'button';
      allowBtn.className = `btn btn-compact ${isAllowed ? 'btn-toggle-on' : 'btn-secondary'}`;
      allowBtn.textContent = isAllowed ? '許可中' : '未許可';
      allowBtn.disabled = allowDisabled;
      allowBtn.addEventListener('click', () => {
        toggleIdInList(draftConfig, 'mentions.allowedGuilds', sp.spaceId, sp.name);
        renderAllFilterViews();
      });
      allowTd.appendChild(allowBtn);

      const exclTd = document.createElement('td');
      const isExcluded = hasIdInList(draftConfig, 'exclude.guildIds', sp.spaceId);
      const exclBtn = document.createElement('button');
      exclBtn.type = 'button';
      exclBtn.className = `btn btn-compact ${isExcluded ? 'btn-toggle-danger-on' : 'btn-secondary'}`;
      exclBtn.textContent = isExcluded ? '除外中' : '除外しない';
      exclBtn.disabled = exclDisabled;
      exclBtn.addEventListener('click', () => {
        toggleIdInList(draftConfig, 'exclude.guildIds', sp.spaceId, sp.name);
        renderAllFilterViews();
      });
      exclTd.appendChild(exclBtn);

      tr.append(nameTd, countTd, allowTd, exclTd);
      tbody.appendChild(tr);
    }
  }

  table.appendChild(tbody);
  spacesTableWrapEl.appendChild(table);
}

function buildChannelLabel(conv: ConversationSummary): string {
  const chName = conv.channel.name ? `#${conv.channel.name}` : conv.channel.id;
  if (conv.guild?.name) return `${chName} (${conv.guild.name})`;
  if (conv.scope === 'dm') return `DM: ${chName}`;
  if (conv.scope === 'group') return `グループDM: ${chName}`;
  return chName;
}

function renderConversationsTable(): void {
  convsTableWrapEl.replaceChildren();
  const keyword = convsSearchEl.value.trim().toLowerCase();
  const scopeFilter = convsScopeFilterEl.value;
  const guildFilter = convsGuildFilterEl.value;

  const filtered = observedConversations.filter((c) => {
    if (scopeFilter !== 'ALL' && c.scope !== scopeFilter) return false;
    if (guildFilter !== 'ALL' && (c.guild?.id ?? '') !== guildFilter) return false;
    if (keyword) {
      const hay = `${c.channel.name ?? ''} ${c.channel.id} ${c.guild?.name ?? ''} ${c.guild?.id ?? ''}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const title of ['チャンネル / DM', '種別・サーバー', '常時通知', '強制除外', 'DM 除外']) {
    const th = document.createElement('th');
    th.textContent = title;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.className = 'empty-cell';
    td.textContent = observedConversations.length === 0
      ? 'まだ観測済みチャンネル・DM がありません。'
      : '絞り込み条件に一致する会話がありません。';
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    const allowChDisabled = overriddenKeys.has('allowedChannels');
    const exclChDisabled = overriddenKeys.has('exclude.channelIds');

    for (const conv of filtered) {
      const tr = document.createElement('tr');
      const label = buildChannelLabel(conv);

      const chTd = document.createElement('td');
      const chNameDiv = document.createElement('div');
      chNameDiv.textContent = conv.channel.name ? `#${conv.channel.name}` : '(名称なし)';
      const chIdDiv = document.createElement('div');
      chIdDiv.className = 'mono-id';
      chIdDiv.textContent = conv.channel.id;
      chTd.append(chNameDiv, chIdDiv);

      const metaTd = document.createElement('td');
      metaTd.textContent = conv.guild
        ? `${conv.scope} / ${conv.guild.name ?? conv.guild.id}`
        : conv.scope;

      const allowTd = document.createElement('td');
      const isAllowed = hasIdInList(draftConfig, 'allowedChannels', conv.channel.id);
      const allowBtn = document.createElement('button');
      allowBtn.type = 'button';
      allowBtn.className = `btn btn-compact ${isAllowed ? 'btn-toggle-on' : 'btn-secondary'}`;
      allowBtn.textContent = isAllowed ? '常時通知' : '通常';
      allowBtn.disabled = allowChDisabled;
      allowBtn.addEventListener('click', () => {
        toggleIdInList(draftConfig, 'allowedChannels', conv.channel.id, label);
        renderAllFilterViews();
      });
      allowTd.appendChild(allowBtn);

      const exclTd = document.createElement('td');
      const isExcluded = hasIdInList(draftConfig, 'exclude.channelIds', conv.channel.id);
      const exclBtn = document.createElement('button');
      exclBtn.type = 'button';
      exclBtn.className = `btn btn-compact ${isExcluded ? 'btn-toggle-danger-on' : 'btn-secondary'}`;
      exclBtn.textContent = isExcluded ? '除外中' : '除外しない';
      exclBtn.disabled = exclChDisabled;
      exclBtn.addEventListener('click', () => {
        toggleIdInList(draftConfig, 'exclude.channelIds', conv.channel.id, label);
        renderAllFilterViews();
      });
      exclTd.appendChild(exclBtn);

      const dmExclTd = document.createElement('td');
      if (conv.scope === 'dm' || conv.scope === 'group') {
        const isDmExcl = hasIdInList(draftConfig, 'dm.excludeChannelIds', conv.channel.id);
        const dmExclBtn = document.createElement('button');
        dmExclBtn.type = 'button';
        dmExclBtn.className = `btn btn-compact ${isDmExcl ? 'btn-toggle-danger-on' : 'btn-secondary'}`;
        dmExclBtn.textContent = isDmExcl ? 'DM除外中' : '対象';
        dmExclBtn.addEventListener('click', () => {
          toggleIdInList(draftConfig, 'dm.excludeChannelIds', conv.channel.id, label);
          renderAllFilterViews();
        });
        dmExclTd.appendChild(dmExclBtn);
      } else {
        dmExclTd.textContent = '-';
      }

      tr.append(chTd, metaTd, allowTd, exclTd, dmExclTd);
      tbody.appendChild(tr);
    }
  }

  table.appendChild(tbody);
  convsTableWrapEl.appendChild(table);
}

function renderRolesTable(): void {
  rolesTableWrapEl.replaceChildren();
  const selectedGuildId = rolesGuildSelectEl.value;
  if (!selectedGuildId) {
    rolesSelfSummaryEl.textContent = '';
    const p = document.createElement('div');
    p.className = 'empty-cell';
    p.textContent = '上のドロップダウンからサーバーを選択すると観測済みロールが表示されます。';
    rolesTableWrapEl.appendChild(p);
    return;
  }

  const data = observedRolesData;
  if (!data || data.guildId !== selectedGuildId) {
    rolesSelfSummaryEl.textContent = '読込中...';
    const p = document.createElement('div');
    p.className = 'empty-cell';
    p.textContent = 'ロール一覧を読み込んでいます...';
    rolesTableWrapEl.appendChild(p);
    return;
  }

  rolesSelfSummaryEl.textContent = data.observedSelfRoles
    ? `自己所属ロール: ${data.selfRoleCount} 件観測済み`
    : '自己所属ロール: 未観測（READY 受信後に反映）';

  const guildSpace = observedSpaces.find((s) => s.spaceId === selectedGuildId);
  const guildLabelPrefix = guildSpace?.name ? ` (${guildSpace.name})` : '';

  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const title of ['ロール名 / ID', '自己所属', '通知除外', '他者対応キャンセル無効']) {
    const th = document.createElement('th');
    th.textContent = title;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  const roles: BridgeRoleItem[] = data.roles ?? [];
  if (roles.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'empty-cell';
    td.textContent = 'このサーバーのロールカタログはまだ観測されていません。';
    tr.appendChild(td);
    tbody.appendChild(tr);
  } else {
    const exclDisabled = overriddenKeys.has('mentions.roles.excludeRoleIds');
    const noPeerDisabled = overriddenKeys.has('mentions.roles.noPeerCancelRoleIds');

    for (const role of roles) {
      const tr = document.createElement('tr');
      const roleLabel = `@${role.name}${guildLabelPrefix}`;

      const nameTd = document.createElement('td');
      const nameDiv = document.createElement('div');
      nameDiv.textContent = `@${role.name}`;
      const idDiv = document.createElement('div');
      idDiv.className = 'mono-id';
      idDiv.textContent = role.id;
      nameTd.append(nameDiv, idDiv);

      const selfTd = document.createElement('td');
      if (role.isSelfMember) {
        const selfBadge = document.createElement('span');
        selfBadge.className = 'badge badge-attached';
        selfBadge.textContent = '自己ロール';
        selfTd.appendChild(selfBadge);
      } else {
        selfTd.textContent = '-';
      }

      const exclTd = document.createElement('td');
      const isExcl = hasIdInList(draftConfig, 'mentions.roles.excludeRoleIds', role.id);
      const exclBtn = document.createElement('button');
      exclBtn.type = 'button';
      exclBtn.className = `btn btn-compact ${isExcl ? 'btn-toggle-danger-on' : 'btn-secondary'}`;
      exclBtn.textContent = isExcl ? '除外中' : '対象';
      exclBtn.disabled = exclDisabled;
      exclBtn.addEventListener('click', () => {
        toggleIdInList(draftConfig, 'mentions.roles.excludeRoleIds', role.id, roleLabel);
        renderAllFilterViews();
      });
      exclTd.appendChild(exclBtn);

      const noPeerTd = document.createElement('td');
      const isNoPeer = hasIdInList(draftConfig, 'mentions.roles.noPeerCancelRoleIds', role.id);
      const noPeerBtn = document.createElement('button');
      noPeerBtn.type = 'button';
      noPeerBtn.className = `btn btn-compact ${isNoPeer ? 'btn-toggle-on' : 'btn-secondary'}`;
      noPeerBtn.textContent = isNoPeer ? 'キャンセル無効' : 'キャンセル有効';
      noPeerBtn.disabled = noPeerDisabled;
      noPeerBtn.addEventListener('click', () => {
        toggleIdInList(draftConfig, 'mentions.roles.noPeerCancelRoleIds', role.id, roleLabel);
        renderAllFilterViews();
      });
      noPeerTd.appendChild(noPeerBtn);

      tr.append(nameTd, selfTd, exclTd, noPeerTd);
      tbody.appendChild(tr);
    }
  }

  table.appendChild(tbody);
  rolesTableWrapEl.appendChild(table);
}

function renderTimingSection(): void {
  const timing = draftConfig.timing ?? {};
  const delayMs = timing.unrepliedDelayMs ?? 1_800_000;
  cfgTimingDelayMsEl.value = String(delayMs);
  cfgTimingDelayMinEl.value = String(Number((delayMs / 60_000).toFixed(2)));

  const maxWaitMs = timing.maxWaitMs ?? 0;
  cfgTimingMaxWaitEl.value = String(maxWaitMs);
  cfgTimingMaxWaitHintEl.textContent = `ms (${formatReadableMs(maxWaitMs)})`;

  const maxAgeMs = timing.pendingMaxAgeMs ?? 86_400_000;
  cfgTimingMaxAgeEl.value = String(maxAgeMs);
  cfgTimingMaxAgeHintEl.textContent = `ms (${formatReadableMs(maxAgeMs)})`;

  const startupGraceMs = timing.startupGraceMs ?? 15_000;
  cfgTimingStartupGraceEl.value = String(startupGraceMs);
  cfgTimingStartupGraceHintEl.textContent = `ms (${formatReadableMs(startupGraceMs)})`;

  cfgTimingCancelScopeEl.value = timing.reactionCancelScope ?? 'up_to_message';

  // byReason
  overridesByReasonListEl.replaceChildren();
  const byReason = timing.overrides?.byReason ?? {};
  for (const item of OVERRIDE_REASONS) {
    const row = document.createElement('div');
    row.className = 'override-reason-item';
    const label = document.createElement('label');
    label.className = 'field-label';
    label.textContent = item.label;
    const inputRow = document.createElement('div');
    inputRow.className = 'dual-unit-row';
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '0';
    input.step = '1';
    input.className = 'text-input';
    input.placeholder = '未指定 (既定値)';
    const val = byReason[item.value];
    input.value = typeof val === 'number' ? String(val) : '';
    const unit = document.createElement('span');
    unit.className = 'unit-label';
    unit.textContent = typeof val === 'number' ? formatReadableMs(val) : 'ms';
    input.addEventListener('input', () => {
      draftConfig.timing = draftConfig.timing ?? {};
      draftConfig.timing.overrides = draftConfig.timing.overrides ?? {};
      draftConfig.timing.overrides.byReason = draftConfig.timing.overrides.byReason ?? {};
      const raw = input.value.trim();
      if (!raw) {
        delete draftConfig.timing.overrides.byReason[item.value];
        unit.textContent = 'ms';
      } else {
        const n = Number(raw);
        if (Number.isInteger(n) && n >= 0) {
          draftConfig.timing.overrides.byReason[item.value] = n;
          unit.textContent = formatReadableMs(n);
        }
      }
      refreshDirtyAndJsonPreview();
    });
    inputRow.append(input, unit);
    row.append(label, inputRow);
    overridesByReasonListEl.appendChild(row);
  }

  // byGuildId
  overridesByGuildListEl.replaceChildren();
  const byGuild = timing.overrides?.byGuildId ?? {};
  const guildEntries = Object.entries(byGuild);
  if (guildEntries.length === 0) {
    const p = document.createElement('div');
    p.className = 'hint-inline';
    p.textContent = '(サーバー別オーバーライドなし)';
    overridesByGuildListEl.appendChild(p);
  } else {
    for (const [gid, ms] of guildEntries) {
      const sp = observedSpaces.find((s) => s.spaceId === gid);
      const row = document.createElement('div');
      row.className = 'override-row-item';
      const span = document.createElement('span');
      span.textContent = `${sp?.name ? `${sp.name} (${gid})` : gid}: ${ms} ms (${formatReadableMs(ms)})`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-secondary btn-compact';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => {
        if (draftConfig.timing?.overrides?.byGuildId) {
          delete draftConfig.timing.overrides.byGuildId[gid];
          renderTimingSection();
          refreshDirtyAndJsonPreview();
        }
      });
      row.append(span, delBtn);
      overridesByGuildListEl.appendChild(row);
    }
  }

  // byChannelId
  overridesByChannelListEl.replaceChildren();
  const byChannel = timing.overrides?.byChannelId ?? {};
  const channelEntries = Object.entries(byChannel);
  if (channelEntries.length === 0) {
    const p = document.createElement('div');
    p.className = 'hint-inline';
    p.textContent = '(チャンネル別オーバーライドなし)';
    overridesByChannelListEl.appendChild(p);
  } else {
    for (const [cid, ms] of channelEntries) {
      const conv = observedConversations.find((c) => c.channel.id === cid || c.conversationKey === cid);
      const label = conv?.channel.name ? `#${conv.channel.name} (${cid})` : cid;
      const row = document.createElement('div');
      row.className = 'override-row-item';
      const span = document.createElement('span');
      span.textContent = `${label}: ${ms} ms (${formatReadableMs(ms)})`;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn-secondary btn-compact';
      delBtn.textContent = '削除';
      delBtn.addEventListener('click', () => {
        if (draftConfig.timing?.overrides?.byChannelId) {
          delete draftConfig.timing.overrides.byChannelId[cid];
          renderTimingSection();
          refreshDirtyAndJsonPreview();
        }
      });
      row.append(span, delBtn);
      overridesByChannelListEl.appendChild(row);
    }
  }
}

function renderBasicControls(): void {
  cfgDmEnabledEl.checked = draftConfig.dm?.enabled ?? true;
  cfgDmGroupEl.checked = draftConfig.dm?.includeGroupDms ?? true;
  cfgMentionsEnabledEl.checked = draftConfig.mentions?.enabled ?? true;
  cfgMentionsGuildModeEl.value = draftConfig.mentions?.guildMode ?? 'allowlist';
  cfgMentionsRepliesEl.checked = draftConfig.mentions?.includeReplies ?? true;
  cfgMentionsEveryoneEl.checked = draftConfig.mentions?.includeEveryone ?? false;
  cfgRolesEnabledEl.checked = draftConfig.mentions?.roles?.enabled ?? true;
  cfgRolesPeerCancelEl.checked = draftConfig.mentions?.roles?.peerCancelEnabled ?? true;
  cfgBotsIgnoreEl.checked = draftConfig.bots?.ignore ?? true;
}

function syncGuildSelectorsAndDatalists(): void {
  const prevConvGuild = convsGuildFilterEl.value;
  convsGuildFilterEl.replaceChildren();
  const allOpt = document.createElement('option');
  allOpt.value = 'ALL';
  allOpt.textContent = 'すべてのサーバー';
  convsGuildFilterEl.appendChild(allOpt);

  const prevRolesGuild = rolesGuildSelectEl.value;
  rolesGuildSelectEl.replaceChildren();
  const placeholderOpt = document.createElement('option');
  placeholderOpt.value = '';
  placeholderOpt.textContent = 'サーバーを選択してください';
  rolesGuildSelectEl.appendChild(placeholderOpt);

  observedGuildsDatalistEl.replaceChildren();
  for (const sp of observedSpaces) {
    const label = sp.name ? `${sp.name} (${sp.spaceId})` : sp.spaceId;
    const convOpt = document.createElement('option');
    convOpt.value = sp.spaceId;
    convOpt.textContent = label;
    convsGuildFilterEl.appendChild(convOpt);

    const roleOpt = document.createElement('option');
    roleOpt.value = sp.spaceId;
    roleOpt.textContent = label;
    rolesGuildSelectEl.appendChild(roleOpt);

    const dlOpt = document.createElement('option');
    dlOpt.value = sp.spaceId;
    dlOpt.label = sp.name ?? sp.spaceId;
    observedGuildsDatalistEl.appendChild(dlOpt);
  }

  if (prevConvGuild && observedSpaces.some((s) => s.spaceId === prevConvGuild)) {
    convsGuildFilterEl.value = prevConvGuild;
  }
  if (prevRolesGuild && observedSpaces.some((s) => s.spaceId === prevRolesGuild)) {
    rolesGuildSelectEl.value = prevRolesGuild;
  } else if (!prevRolesGuild && observedSpaces.length > 0) {
    rolesGuildSelectEl.value = observedSpaces[0]!.spaceId;
  }

  observedChannelsDatalistEl.replaceChildren();
  for (const conv of observedConversations) {
    const dlOpt = document.createElement('option');
    dlOpt.value = conv.channel.id;
    dlOpt.label = buildChannelLabel(conv);
    observedChannelsDatalistEl.appendChild(dlOpt);
  }
}

function renderAllFilterViews(): void {
  renderBasicControls();
  renderSpacesTable();
  renderConversationsTable();
  renderRolesTable();
  renderAllChipEditors();
  renderTimingSection();
  applyEnvOverrideVisuals();
  refreshDirtyAndJsonPreview();
}

async function loadRolesForSelectedGuild(): Promise<void> {
  const guildId = rolesGuildSelectEl.value;
  if (!guildId) {
    observedRolesData = null;
    renderRolesTable();
    return;
  }
  const res = await chrome.runtime.sendMessage<BridgeApiResult<BridgeRolesResponse>>({
    type: 'BRIDGE_LIST_ROLES',
    guildId,
    platform: 'discord',
  });
  if (res?.ok) {
    observedRolesData = res.data;
  } else {
    observedRolesData = null;
  }
  renderRolesTable();
}

async function loadSpacesAndConversations(): Promise<void> {
  const [spacesRes, convsRes] = await Promise.all([
    chrome.runtime.sendMessage<BridgeApiResult<BridgeSpacesResponse>>({
      type: 'BRIDGE_LIST_SPACES',
      platform: 'discord',
    }),
    chrome.runtime.sendMessage<BridgeApiResult<BridgeConversationsResponse>>({
      type: 'BRIDGE_LIST_CONVERSATIONS',
      platform: 'discord',
      limit: 200,
    }),
  ]);
  if (spacesRes?.ok) {
    observedSpaces = spacesRes.data.spaces;
  }
  if (convsRes?.ok) {
    observedConversations = convsRes.data.conversations;
  }
  syncGuildSelectorsAndDatalists();
  await loadRolesForSelectedGuild();
}

async function loadFiltersAndDirectories(): Promise<void> {
  filtersFeedbackEl.textContent = '';
  filtersFeedbackEl.className = 'save-feedback';

  const res = await chrome.runtime.sendMessage<BridgeApiResult<BridgeFiltersConfigResponse> & EnvelopeMessage>({
    type: 'BRIDGE_GET_FILTERS',
  });

  if (res?.bridgeSettings || res?.bridgeStats || res?.daemonStats !== undefined) {
    renderBridgeSection(res.bridgeSettings, res.bridgeStats, res.daemonStats);
  }
  if (res?.autoAttachSettings) {
    renderAutoAttachSection(res.autoAttachSettings, res.autoAttachSuppressed);
  }

  if (!res?.ok) {
    filtersEmptyStateEl.hidden = false;
    filtersEditorContainerEl.hidden = true;
    filtersEmptyMessageEl.textContent = res?.error ?? 'filters.local.json を読み込めませんでした。';
    filtersFilePathEl.textContent = '未読込';
    setBadge(filtersFileExistsBadgeEl, 'error', '未接続');
    return;
  }

  const data = res.data;

  filtersFilePathEl.textContent = data.filtersFilePath;
  if (data.exists) {
    setBadge(filtersFileExistsBadgeEl, 'attached', 'ファイル存在');
  } else {
    setBadge(filtersFileExistsBadgeEl, 'busy', '未作成（既定値）');
  }

  overriddenKeys = new Set(data.overriddenByEnv ?? []);
  draftConfig = buildFullDraftFromRaw(data.raw);
  savedJsonSnapshot = JSON.stringify(exportCleanFiltersSchema(draftConfig));

  await loadSpacesAndConversations();
  renderAllFilterViews();

  filtersEmptyStateEl.hidden = true;
  filtersEditorContainerEl.hidden = false;
}

async function openWebConsole(view: WebConsoleView = 'topology'): Promise<void> {
  if (consoleLaunchFeedbackEl) {
    showBoxFeedback(consoleLaunchFeedbackEl, 'Web 管理コンソールを起動しています...', 'muted');
  }
  try {
    const res = await chrome.runtime.sendMessage<{
      ok?: boolean;
      error?: string;
      authenticatedWithTicket?: boolean;
      url?: string;
    }>({
      type: 'OPEN_WEB_CONSOLE',
      view,
    });
    if (!res?.ok) {
      if (consoleLaunchFeedbackEl) {
        showBoxFeedback(consoleLaunchFeedbackEl, res?.error ?? 'Web 管理コンソールを開けませんでした。', 'error');
      }
      return;
    }
    if (consoleLaunchFeedbackEl) {
      const msg = res.authenticatedWithTicket
        ? 'ワンタイムチケットで認証済みの Web 管理コンソールを開きました。'
        : 'Web 管理コンソールを開きました（未認証またはオフライン時はログイン画面へフォールバック）。';
      showBoxFeedback(consoleLaunchFeedbackEl, msg, res.authenticatedWithTicket ? 'ok' : 'muted');
    }
  } catch (err) {
    if (consoleLaunchFeedbackEl) {
      showBoxFeedback(
        consoleLaunchFeedbackEl,
        `Web 管理コンソールを開けませんでした (${err instanceof Error ? err.message : String(err)})`,
        'error',
      );
    }
  }
}

function renderSensorStatus(envelope?: EnvelopeMessage): void {
  if (!envelope) return;
  const st = envelope.state;
  const hb = envelope.sensorHeartbeat;
  currentAttachedTabId = st?.status === 'attached' ? (st.attachedTab?.id ?? null) : null;

  if (sensorStageBadgeEl) {
    if (hb?.stage === 'gateway_ready') {
      setBadge(sensorStageBadgeEl, 'attached', 'gateway_ready');
    } else if (st?.status === 'attaching' || st?.status === 'detaching') {
      setBadge(sensorStageBadgeEl, 'busy', st.status);
    } else if (hb?.stage === 'cdp_detached') {
      setBadge(sensorStageBadgeEl, 'busy', 'cdp_detached');
    } else if (hb?.stage === 'no_target_tab') {
      setBadge(sensorStageBadgeEl, 'idle', 'no_target_tab');
    } else {
      setBadge(sensorStageBadgeEl, 'idle', st?.status ?? 'idle');
    }
  }

  if (sensorHeartbeatMetaEl) {
    if (hb) {
      const reachText = hb.daemonReachable ? 'Daemon 接続可' : 'Daemon 未接続';
      const hbAt = hb.lastHeartbeatAt ? new Date(hb.lastHeartbeatAt).toLocaleTimeString('ja-JP', { hour12: false }) : '未送信';
      const frameAt = hb.lastCdpFrameAt ? new Date(hb.lastCdpFrameAt).toLocaleTimeString('ja-JP', { hour12: false }) : '-';
      const errText = hb.lastHeartbeatError ? ` · エラー: ${hb.lastHeartbeatError}` : '';
      const detachText = hb.detachReason ? ` · 理由: ${hb.detachReason}` : '';
      sensorHeartbeatMetaEl.className = hb.lastHeartbeatError ? 'info-box info-error' : 'info-box info-muted';
      sensorHeartbeatMetaEl.textContent =
        `状態: ${hb.stage} · ${reachText} · 最終HB: ${hbAt} · 対象タブ: ${hb.targetTabCount} · 送信済: ${hb.sentEventsCount} · Queue: ${hb.queueDepth} · 最終CDP: ${frameAt}${detachText}${errText}`;
    } else {
      sensorHeartbeatMetaEl.className = 'info-box info-muted';
      sensorHeartbeatMetaEl.textContent = 'ハートビート待機中...';
    }
  }

  if (sensorAttachBtn) {
    sensorAttachBtn.disabled = st?.status === 'attaching' || st?.status === 'detaching';
  }
  if (sensorDetachBtn) {
    sensorDetachBtn.disabled = st?.status !== 'attached';
  }
  renderSensorTabOptions();
}

function renderSensorTabOptions(): void {
  if (!sensorTabSelectEl) return;
  const prev = sensorTabSelectEl.value;
  sensorTabSelectEl.replaceChildren();
  const sorted = [...currentTabs].sort((a, b) => {
    if (a.isDiscord !== b.isDiscord) return a.isDiscord ? -1 : 1;
    if (a.isLocalMock !== b.isLocalMock) return a.isLocalMock ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return 0;
  });
  if (sorted.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '対象タブがありません';
    sensorTabSelectEl.appendChild(opt);
    return;
  }
  for (const tab of sorted) {
    const opt = document.createElement('option');
    opt.value = String(tab.id);
    const prefix = tab.isDiscord ? '[Discord] ' : tab.isLocalMock ? '[Mock] ' : '';
    opt.textContent = `${tab.active ? '★ ' : ''}${prefix}${tab.title} (${tab.url || 'URL不明'})`;
    sensorTabSelectEl.appendChild(opt);
  }
  if (currentAttachedTabId && sorted.some((t) => t.id === currentAttachedTabId)) {
    sensorTabSelectEl.value = String(currentAttachedTabId);
  } else if (prev && sorted.some((t) => String(t.id) === prev)) {
    sensorTabSelectEl.value = prev;
  }
}

async function refreshSensorTabs(): Promise<void> {
  const res = await chrome.runtime.sendMessage<EnvelopeMessage>({ type: 'LIST_TABS' });
  if (res?.ok && Array.isArray(res.tabs)) {
    currentTabs = res.tabs;
    renderSensorTabOptions();
  }
}

async function refreshBridgeStateAndHealth(): Promise<void> {
  const stateRes = await chrome.runtime.sendMessage<EnvelopeMessage>({ type: 'GET_STATE' });
  if (stateRes?.ok) {
    renderBridgeSection(stateRes.bridgeSettings, stateRes.bridgeStats, stateRes.daemonStats, true);
    renderAutoAttachSection(stateRes.autoAttachSettings, stateRes.autoAttachSuppressed);
    renderSensorStatus(stateRes);
  }
  if (stateRes?.bridgeSettings?.hasToken) {
    const healthRes = await chrome.runtime.sendMessage<EnvelopeMessage>({ type: 'REFRESH_BRIDGE_HEALTH' });
    if (healthRes) {
      renderBridgeSection(healthRes.bridgeSettings, healthRes.bridgeStats, healthRes.daemonStats);
      renderAutoAttachSection(healthRes.autoAttachSettings, healthRes.autoAttachSuppressed);
      renderSensorStatus(healthRes);
    }
  }
}

function wireManualChipAdder(
  listKey: IdListKey,
  idInputId: string,
  labelInputId: string,
  btnId: string,
): void {
  const idInput = document.getElementById(idInputId) as HTMLInputElement;
  const labelInput = document.getElementById(labelInputId) as HTMLInputElement;
  const btn = document.getElementById(btnId) as HTMLButtonElement;

  const submit = () => {
    const id = idInput.value.trim();
    if (!id) return;
    addIdToList(draftConfig, listKey, id, labelInput.value.trim() || null);
    idInput.value = '';
    labelInput.value = '';
    renderAllFilterViews();
  };

  btn.addEventListener('click', submit);
  idInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    }
  });
}

// --- イベント登録 ---

async function saveAutoAttachSettingsFromUi(): Promise<void> {
  const res = await chrome.runtime.sendMessage<EnvelopeMessage>({
    type: 'SAVE_AUTO_ATTACH_SETTINGS',
    autoAttach: optAutoAttachEl.checked,
    autoReloadOnAttach: optAutoReloadEl.checked,
  });
  if (res?.ok) {
    renderAutoAttachSection(res.autoAttachSettings, res.autoAttachSuppressed);
    showBoxFeedback(autoAttachFeedbackEl, '自動アタッチ設定を保存しました。', 'ok');
  } else {
    showBoxFeedback(autoAttachFeedbackEl, res?.error ?? '自動アタッチ設定の保存に失敗しました。', 'error');
  }
}

optAutoAttachEl.addEventListener('change', () => {
  void saveAutoAttachSettingsFromUi();
});
optAutoReloadEl.addEventListener('change', () => {
  void saveAutoAttachSettingsFromUi();
});

bridgeSaveBtn.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<EnvelopeMessage>({
      type: 'SAVE_BRIDGE_SETTINGS',
      enabled: bridgeEnabledEl.checked,
      bridgeUrl: bridgeUrlEl.value,
      token: bridgeTokenEl.value,
    });
    if (res?.ok) {
      bridgeTokenEl.value = '';
      renderBridgeSection(res.bridgeSettings, res.bridgeStats, res.daemonStats, true);
      showBoxFeedback(bridgeFeedbackEl, 'ローカルブリッジ設定を保存しました。', 'ok');
      const healthRes = await chrome.runtime.sendMessage<EnvelopeMessage>({ type: 'REFRESH_BRIDGE_HEALTH' });
      if (healthRes) {
        renderBridgeSection(healthRes.bridgeSettings, healthRes.bridgeStats, healthRes.daemonStats);
        renderSensorStatus(healthRes);
      }
      if (legacyFiltersDetailsEl?.open) {
        await loadFiltersAndDirectories();
      }
    } else {
      showBoxFeedback(bridgeFeedbackEl, res?.error ?? '設定の保存に失敗しました。', 'error');
    }
  })();
});

bridgeTestBtn.addEventListener('click', () => {
  void (async () => {
    showBoxFeedback(bridgeFeedbackEl, '接続テスト中...', 'muted');
    const res = await chrome.runtime.sendMessage<EnvelopeMessage>({
      type: 'TEST_BRIDGE_CONNECTION',
      bridgeUrl: bridgeUrlEl.value,
      token: bridgeTokenEl.value,
    });
    renderBridgeSection(res?.bridgeSettings, res?.bridgeStats, res?.daemonStats);
    renderSensorStatus(res);
    if (res?.health?.ok) {
      showBoxFeedback(bridgeFeedbackEl, res.health.detail, 'ok');
    } else {
      showBoxFeedback(bridgeFeedbackEl, res?.health?.detail ?? res?.error ?? '接続テストに失敗しました。', 'error');
    }
  })();
});

bridgeClearTokenBtn.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<EnvelopeMessage>({
      type: 'SAVE_BRIDGE_SETTINGS',
      enabled: bridgeEnabledEl.checked,
      bridgeUrl: bridgeUrlEl.value,
      clearToken: true,
    });
    if (res?.ok) {
      bridgeTokenEl.value = '';
      renderBridgeSection(res.bridgeSettings, res.bridgeStats, res.daemonStats, true);
      renderSensorStatus(res);
      showBoxFeedback(bridgeFeedbackEl, '保存済みトークンを消去しました。', 'muted');
      if (legacyFiltersDetailsEl?.open) {
        await loadFiltersAndDirectories();
      }
    }
  })();
});

for (const btn of [reloadFiltersTopBtn, reloadFiltersEmptyBtn, reloadFiltersBtn]) {
  btn.addEventListener('click', () => {
    void (async () => {
      await refreshBridgeStateAndHealth();
      await loadFiltersAndDirectories();
    })();
  });
}

saveFiltersBtn.addEventListener('click', () => {
  void (async () => {
    let payload: FiltersFileSchema;
    try {
      payload = exportCleanFiltersSchema(draftConfig);
    } catch (err) {
      filtersFeedbackEl.className = 'save-feedback is-error';
      filtersFeedbackEl.textContent = err instanceof Error ? err.message : '入力値の検証に失敗しました';
      return;
    }

    saveFiltersBtn.disabled = true;
    filtersFeedbackEl.className = 'save-feedback';
    filtersFeedbackEl.textContent = '保存中...';
    try {
      const res = await chrome.runtime.sendMessage<BridgeApiResult<BridgeFiltersConfigResponse> & EnvelopeMessage>({
        type: 'BRIDGE_PUT_FILTERS',
        config: payload,
      });
      if (res?.bridgeSettings || res?.bridgeStats || res?.daemonStats !== undefined) {
        renderBridgeSection(res.bridgeSettings, res.bridgeStats, res.daemonStats);
      }
      if (!res?.ok) {
        filtersFeedbackEl.className = 'save-feedback is-error';
        filtersFeedbackEl.textContent = res?.error ?? '設定の保存に失敗しました';
        return;
      }

      const data = res.data;
      filtersFilePathEl.textContent = data.filtersFilePath;
      setBadge(filtersFileExistsBadgeEl, 'attached', 'ファイル存在');
      overriddenKeys = new Set(data.overriddenByEnv ?? []);
      draftConfig = buildFullDraftFromRaw(data.raw);
      savedJsonSnapshot = JSON.stringify(exportCleanFiltersSchema(draftConfig));
      renderAllFilterViews();
      filtersFeedbackEl.className = 'save-feedback is-ok';
      filtersFeedbackEl.textContent = 'filters.local.json へ保存し、daemon へ即時反映しました。';
    } finally {
      saveFiltersBtn.disabled = false;
    }
  })();
});

// 基本設定チェックボックス／セレクト
cfgDmEnabledEl.addEventListener('change', () => {
  draftConfig.dm = draftConfig.dm ?? {};
  draftConfig.dm.enabled = cfgDmEnabledEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgDmGroupEl.addEventListener('change', () => {
  draftConfig.dm = draftConfig.dm ?? {};
  draftConfig.dm.includeGroupDms = cfgDmGroupEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgMentionsEnabledEl.addEventListener('change', () => {
  draftConfig.mentions = draftConfig.mentions ?? {};
  draftConfig.mentions.enabled = cfgMentionsEnabledEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgMentionsGuildModeEl.addEventListener('change', () => {
  draftConfig.mentions = draftConfig.mentions ?? {};
  draftConfig.mentions.guildMode = cfgMentionsGuildModeEl.value as MentionGuildMode;
  refreshDirtyAndJsonPreview();
});
cfgMentionsRepliesEl.addEventListener('change', () => {
  draftConfig.mentions = draftConfig.mentions ?? {};
  draftConfig.mentions.includeReplies = cfgMentionsRepliesEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgMentionsEveryoneEl.addEventListener('change', () => {
  draftConfig.mentions = draftConfig.mentions ?? {};
  draftConfig.mentions.includeEveryone = cfgMentionsEveryoneEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgRolesEnabledEl.addEventListener('change', () => {
  draftConfig.mentions = draftConfig.mentions ?? {};
  draftConfig.mentions.roles = draftConfig.mentions.roles ?? {};
  draftConfig.mentions.roles.enabled = cfgRolesEnabledEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgRolesPeerCancelEl.addEventListener('change', () => {
  draftConfig.mentions = draftConfig.mentions ?? {};
  draftConfig.mentions.roles = draftConfig.mentions.roles ?? {};
  draftConfig.mentions.roles.peerCancelEnabled = cfgRolesPeerCancelEl.checked;
  refreshDirtyAndJsonPreview();
});
cfgBotsIgnoreEl.addEventListener('change', () => {
  draftConfig.bots = draftConfig.bots ?? {};
  draftConfig.bots.ignore = cfgBotsIgnoreEl.checked;
  refreshDirtyAndJsonPreview();
});

// 検索・一覧更新
spacesSearchEl.addEventListener('input', renderSpacesTable);
refreshSpacesBtn.addEventListener('click', () => {
  void (async () => {
    await loadSpacesAndConversations();
    renderSpacesTable();
    renderConversationsTable();
  })();
});

convsSearchEl.addEventListener('input', renderConversationsTable);
convsScopeFilterEl.addEventListener('change', renderConversationsTable);
convsGuildFilterEl.addEventListener('change', renderConversationsTable);
refreshConvsBtn.addEventListener('click', () => {
  void (async () => {
    await loadSpacesAndConversations();
    renderConversationsTable();
  })();
});

rolesGuildSelectEl.addEventListener('change', () => {
  void loadRolesForSelectedGuild();
});
refreshRolesBtn.addEventListener('click', () => {
  void loadRolesForSelectedGuild();
});

// 手動 ID チップ追加
wireManualChipAdder('mentions.allowedGuilds', 'add-allowed-guild-id', 'add-allowed-guild-label', 'add-allowed-guild-btn');
wireManualChipAdder('exclude.guildIds', 'add-exclude-guild-id', 'add-exclude-guild-label', 'add-exclude-guild-btn');
wireManualChipAdder('allowedChannels', 'add-allowed-channel-id', 'add-allowed-channel-label', 'add-allowed-channel-btn');
wireManualChipAdder('exclude.channelIds', 'add-exclude-channel-id', 'add-exclude-channel-label', 'add-exclude-channel-btn');
wireManualChipAdder('dm.excludeChannelIds', 'add-dm-exclude-channel-id', 'add-dm-exclude-channel-label', 'add-dm-exclude-channel-btn');
wireManualChipAdder('mentions.roles.excludeRoleIds', 'add-exclude-role-id', 'add-exclude-role-label', 'add-exclude-role-btn');
wireManualChipAdder('mentions.roles.noPeerCancelRoleIds', 'add-no-peer-role-id', 'add-no-peer-role-label', 'add-no-peer-role-btn');
wireManualChipAdder('exclude.authorIds', 'add-exclude-author-id', 'add-exclude-author-label', 'add-exclude-author-btn');
wireManualChipAdder('bots.allowAuthorIds', 'add-allow-bot-id', 'add-allow-bot-label', 'add-allow-bot-btn');
wireManualChipAdder('selfUserIds', 'add-self-user-id', 'add-self-user-label', 'add-self-user-btn');

// タイミング設定
cfgTimingDelayMinEl.addEventListener('input', () => {
  const minVal = Number(cfgTimingDelayMinEl.value);
  if (Number.isFinite(minVal) && minVal >= 0) {
    const ms = Math.round(minVal * 60_000);
    draftConfig.timing = draftConfig.timing ?? {};
    draftConfig.timing.unrepliedDelayMs = ms;
    cfgTimingDelayMsEl.value = String(ms);
    refreshDirtyAndJsonPreview();
  }
});
cfgTimingDelayMsEl.addEventListener('input', () => {
  const msVal = Number(cfgTimingDelayMsEl.value);
  if (Number.isInteger(msVal) && msVal >= 0) {
    draftConfig.timing = draftConfig.timing ?? {};
    draftConfig.timing.unrepliedDelayMs = msVal;
    cfgTimingDelayMinEl.value = String(Number((msVal / 60_000).toFixed(2)));
    refreshDirtyAndJsonPreview();
  }
});
cfgTimingMaxWaitEl.addEventListener('input', () => {
  const msVal = Number(cfgTimingMaxWaitEl.value);
  if (Number.isInteger(msVal) && msVal >= 0) {
    draftConfig.timing = draftConfig.timing ?? {};
    draftConfig.timing.maxWaitMs = msVal;
    cfgTimingMaxWaitHintEl.textContent = `ms (${formatReadableMs(msVal)})`;
    refreshDirtyAndJsonPreview();
  }
});
cfgTimingMaxAgeEl.addEventListener('input', () => {
  const msVal = Number(cfgTimingMaxAgeEl.value);
  if (Number.isInteger(msVal) && msVal >= 0) {
    draftConfig.timing = draftConfig.timing ?? {};
    draftConfig.timing.pendingMaxAgeMs = msVal;
    cfgTimingMaxAgeHintEl.textContent = `ms (${formatReadableMs(msVal)})`;
    refreshDirtyAndJsonPreview();
  }
});
cfgTimingStartupGraceEl.addEventListener('input', () => {
  const msVal = Number(cfgTimingStartupGraceEl.value);
  if (Number.isInteger(msVal) && msVal >= 0) {
    draftConfig.timing = draftConfig.timing ?? {};
    draftConfig.timing.startupGraceMs = msVal;
    cfgTimingStartupGraceHintEl.textContent = `ms (${formatReadableMs(msVal)})`;
    refreshDirtyAndJsonPreview();
  }
});
cfgTimingCancelScopeEl.addEventListener('change', () => {
  draftConfig.timing = draftConfig.timing ?? {};
  draftConfig.timing.reactionCancelScope = cfgTimingCancelScopeEl.value as ReactionCancelScope;
  refreshDirtyAndJsonPreview();
});

addOverrideGuildBtn.addEventListener('click', () => {
  const gid = addOverrideGuildIdEl.value.trim();
  const ms = Number(addOverrideGuildMsEl.value.trim());
  if (!gid || !Number.isInteger(ms) || ms < 0) return;
  draftConfig.timing = draftConfig.timing ?? {};
  draftConfig.timing.overrides = draftConfig.timing.overrides ?? {};
  draftConfig.timing.overrides.byGuildId = draftConfig.timing.overrides.byGuildId ?? {};
  draftConfig.timing.overrides.byGuildId[gid] = ms;
  addOverrideGuildIdEl.value = '';
  addOverrideGuildMsEl.value = '';
  renderTimingSection();
  refreshDirtyAndJsonPreview();
});

addOverrideChannelBtn.addEventListener('click', () => {
  const cid = addOverrideChannelIdEl.value.trim();
  const ms = Number(addOverrideChannelMsEl.value.trim());
  if (!cid || !Number.isInteger(ms) || ms < 0) return;
  draftConfig.timing = draftConfig.timing ?? {};
  draftConfig.timing.overrides = draftConfig.timing.overrides ?? {};
  draftConfig.timing.overrides.byChannelId = draftConfig.timing.overrides.byChannelId ?? {};
  draftConfig.timing.overrides.byChannelId[cid] = ms;
  addOverrideChannelIdEl.value = '';
  addOverrideChannelMsEl.value = '';
  renderTimingSection();
  refreshDirtyAndJsonPreview();
});

// JSON ツール
jsonCopyBtn.addEventListener('click', () => {
  void navigator.clipboard?.writeText(jsonPreviewEl.value).then(
    () => showBoxFeedback(jsonFeedbackEl, '編集中の JSON をクリップボードへコピーしました。', 'ok'),
    () => showBoxFeedback(jsonFeedbackEl, 'クリップボードへのコピーに失敗しました。', 'error'),
  );
});

jsonDownloadBtn.addEventListener('click', () => {
  const blob = new Blob([`${jsonPreviewEl.value}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'filters.local.json';
  a.click();
  URL.revokeObjectURL(url);
  showBoxFeedback(jsonFeedbackEl, 'filters.local.json をダウンロードしました。', 'ok');
});

jsonFileInputEl.addEventListener('change', () => {
  const file = jsonFileInputEl.files?.[0];
  if (!file) return;
  void file.text().then((text) => {
    jsonImportTextEl.value = text;
    showBoxFeedback(jsonFeedbackEl, `ファイル "${file.name}" を読み込みました。「検証してフォームへ反映」を押してください。`, 'muted');
  });
});

jsonImportApplyBtn.addEventListener('click', () => {
  const rawText = jsonImportTextEl.value.trim();
  if (!rawText) {
    showBoxFeedback(jsonFeedbackEl, 'インポートする JSON テキストを入力してください。', 'error');
    return;
  }
  try {
    parseFiltersJson(rawText);
    const sanitized = sanitizeFiltersFileSchema(JSON.parse(rawText));
    draftConfig = buildFullDraftFromRaw(sanitized);
    renderAllFilterViews();
    showBoxFeedback(
      jsonFeedbackEl,
      'JSON を検証しフォームへ反映しました。「設定を保存（即時反映）」を押すと daemon へ保存されます。',
      'ok',
    );
  } catch (err) {
    showBoxFeedback(
      jsonFeedbackEl,
      err instanceof Error ? err.message : 'JSON の検証に失敗しました。',
      'error',
    );
  }
});

openCoverageLinkBtn?.addEventListener('click', (ev) => {
  ev.preventDefault();
  void chrome.runtime.sendMessage({ type: 'OPEN_COVERAGE_PAGE' });
});

openWebConsoleBtn?.addEventListener('click', () => {
  void openWebConsole('topology');
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-console-view]')) {
  btn.addEventListener('click', () => {
    const view = (btn.dataset.consoleView ?? 'topology') as WebConsoleView;
    void openWebConsole(view);
  });
}

sensorRefreshTabsBtn?.addEventListener('click', () => {
  void refreshSensorTabs();
});

sensorAttachBtn?.addEventListener('click', () => {
  void (async () => {
    const selectedId = Number(sensorTabSelectEl?.value ?? '');
    const res = await chrome.runtime.sendMessage<EnvelopeMessage>({
      type: 'ATTACH_TAB',
      tabId: Number.isFinite(selectedId) && selectedId > 0 ? selectedId : undefined,
    });
    renderSensorStatus(res);
    if (sensorControlFeedbackEl) {
      if (res?.ok) {
        showBoxFeedback(sensorControlFeedbackEl, '対象タブへの CDP 監視を開始しました。', 'ok');
      } else {
        showBoxFeedback(sensorControlFeedbackEl, res?.error ?? '監視開始に失敗しました。', 'error');
      }
    }
  })();
});

sensorDetachBtn?.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<EnvelopeMessage>({ type: 'DETACH_TAB' });
    renderSensorStatus(res);
    if (sensorControlFeedbackEl) {
      showBoxFeedback(sensorControlFeedbackEl, 'CDP 監視を停止しました。', 'muted');
    }
  })();
});

legacyFiltersDetailsEl?.addEventListener('toggle', () => {
  if (legacyFiltersDetailsEl.open && !legacyFiltersLoaded) {
    legacyFiltersLoaded = true;
    void loadFiltersAndDirectories();
  }
});

function connectOptionsLivePort(): void {
  try {
    const port = chrome.runtime.connect({ name: 'sidepanel-live' });
    port.onMessage.addListener((rawMsg) => {
      const msg = rawMsg as EnvelopeMessage & { type?: string };
      if (msg?.type === 'STATE_UPDATED') {
        renderBridgeSection(msg.bridgeSettings, msg.bridgeStats, msg.daemonStats);
        renderAutoAttachSection(msg.autoAttachSettings, msg.autoAttachSuppressed);
        renderSensorStatus(msg);
      }
    });
  } catch {
    // テスト環境等で port 不可の場合は無視
  }
}

// 初期化
void (async () => {
  connectOptionsLivePort();
  await refreshBridgeStateAndHealth();
  await refreshSensorTabs();
})();
