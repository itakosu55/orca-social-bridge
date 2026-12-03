// Side Panel UI ロジック（ダッシュボード + ログ・診断 2タブ構成）
// 規約: 生の HTML 文字列代入は一切使用せず、document.createElement + textContent のみで安全に描画する。

import type { AttachmentMeta, SafeRoleDirectoryItem } from '@orca-social-bridge/core';
import type {
  DiscordCapturedMessage,
  PassiveCdpSnapshot,
  SocketMeta,
} from '@orca-social-bridge/adapter-discord-cdp';
import type { BridgeDeliveryStats, BridgeHealthStats } from '@orca-social-bridge/extension-core';
import { openOptionsPageWithFallback } from './open-options.js';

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
  windowId?: number;
  isDiscord: boolean;
  isLocalMock: boolean;
}

interface BrowserCapabilities {
  deflateStream: boolean;
  deflateRawStream: boolean;
  gzipStream: boolean;
  zstdStream: boolean;
}

interface RuntimeEnvelopeResponse {
  ok?: boolean;
  error?: string;
  state?: PassiveCdpSnapshot;
  bridgeSettings?: SafeBridgeSettingsView;
  bridgeStats?: BridgeDeliveryStats;
  daemonStats?: BridgeHealthStats | null;
  capabilities?: BrowserCapabilities;
  tabs?: CandidateTab[];
  health?: { ok: boolean; status: string; detail: string; stats?: BridgeHealthStats };
}

/**
 * 将来 Gmail 等を追加しやすいアプリ別カードモデル。
 */
export interface SocialAppCardModel {
  id: 'discord';
  name: string;
  subtitle: string;
  statusKind: 'attached' | 'busy' | 'idle';
  statusLabel: string;
  attachedTabText: string | null;
  selfUserText: string | null;
  lastDetachText: string | null;
  lastErrorText: string | null;
  canAttach: boolean;
  canDetach: boolean;
  sessionStats: Array<{ label: string; value: string }>;
  daemonStats: Array<{ label: string; value: string }>;
}

const statusBadgeEl = document.getElementById('status-badge') as HTMLElement;
const openOptionsBtn = document.getElementById('open-options-btn') as HTMLButtonElement;
const sidepanelErrorBannerEl = document.getElementById('sidepanel-error-banner') as HTMLElement;
const tabBtnDashboard = document.getElementById('tab-btn-dashboard') as HTMLButtonElement;
const tabBtnLogs = document.getElementById('tab-btn-logs') as HTMLButtonElement;
const panelDashboard = document.getElementById('panel-dashboard') as HTMLElement;
const panelLogs = document.getElementById('panel-logs') as HTMLElement;

const refreshHealthBtn = document.getElementById('refresh-health-btn') as HTMLButtonElement;
const stageExtBadgeEl = document.getElementById('stage-ext-badge') as HTMLElement;
const stageDaemonBadgeEl = document.getElementById('stage-daemon-badge') as HTMLElement;
const stageWebhookBadgeEl = document.getElementById('stage-webhook-badge') as HTMLElement;
const pipelineDetailEl = document.getElementById('pipeline-detail') as HTMLElement;
const pipelineCtaEl = document.getElementById('pipeline-cta') as HTMLElement;
const pipelineCtaTextEl = document.getElementById('pipeline-cta-text') as HTMLElement;
const pipelineOpenOptionsBtn = document.getElementById('pipeline-open-options-btn') as HTMLButtonElement;

const appCardsContainerEl = document.getElementById('app-cards-container') as HTMLElement;

const capsSummaryEl = document.getElementById('capabilities-summary') as HTMLElement;
const socketsListEl = document.getElementById('sockets-list') as HTMLElement;
const messagesCountEl = document.getElementById('messages-count') as HTMLElement;
const clearBtn = document.getElementById('clear-btn') as HTMLButtonElement;
const sourceFilterEl = document.getElementById('source-filter') as HTMLSelectElement;
const textFilterEl = document.getElementById('text-filter') as HTMLInputElement;
const messagesListEl = document.getElementById('messages-list') as HTMLElement;
const diagnosticsListEl = document.getElementById('diagnostics-list') as HTMLElement;

let currentState: PassiveCdpSnapshot | null = null;
let currentBridgeSettings: SafeBridgeSettingsView | null = null;
let currentBridgeStats: BridgeDeliveryStats | null = null;
let currentDaemonStats: BridgeHealthStats | null = null;
let currentTabs: CandidateTab[] = [];
let selectedTabIdValue = '';

// Discord カード DOM 参照（タブ一覧・入力状態を維持しつつ高速更新するため初回構築後に参照保持）
interface DiscordCardDom {
  root: HTMLElement;
  badge: HTMLElement;
  tabSelect: HTMLSelectElement;
  refreshTabsBtn: HTMLButtonElement;
  attachBtn: HTMLButtonElement;
  detachBtn: HTMLButtonElement;
  attachedInfo: HTMLElement;
  selfUserInfo: HTMLElement;
  detachInfo: HTMLElement;
  errorBox: HTMLElement;
  sessionStatsGrid: HTMLElement;
  daemonStatsGrid: HTMLElement;
}

let discordCardDom: DiscordCardDom | null = null;

function showSidepanelError(message: string): void {
  sidepanelErrorBannerEl.hidden = false;
  sidepanelErrorBannerEl.textContent = message;
}

function clearSidepanelError(): void {
  sidepanelErrorBannerEl.hidden = true;
  sidepanelErrorBannerEl.textContent = '';
}

async function openOptionsPage(): Promise<void> {
  try {
    const result = await openOptionsPageWithFallback(chrome);
    if (result.ok) {
      clearSidepanelError();
      return;
    }
    console.warn('[OrcaSocialBridge] 設定画面のオープンに失敗:', result.error);
    showSidepanelError(result.error);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn('[OrcaSocialBridge] 設定画面のオープンで予期しないエラー:', err);
    showSidepanelError(`設定画面を開けませんでした (${message})`);
  }
}

function setActiveTab(tab: 'dashboard' | 'logs'): void {
  const isDashboard = tab === 'dashboard';
  tabBtnDashboard.classList.toggle('is-active', isDashboard);
  tabBtnDashboard.setAttribute('aria-selected', isDashboard ? 'true' : 'false');
  panelDashboard.hidden = !isDashboard;

  tabBtnLogs.classList.toggle('is-active', !isDashboard);
  tabBtnLogs.setAttribute('aria-selected', !isDashboard ? 'true' : 'false');
  panelLogs.hidden = isDashboard;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString('ja-JP', { hour12: false });
  } catch {
    return iso;
  }
}

function formatBytes(size: number | null): string {
  if (size === null) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDetachReason(reason: string): string {
  const labels: Record<string, string> = {
    canceled_by_user: 'ユーザーが警告バーのキャンセルを押下',
    target_closed: '対象タブが閉じられた',
    user_requested: '拡張機能の停止ボタンで終了',
    tab_closed: '対象タブが閉じられた',
    switch_tab: '別タブへ切り替え',
    sw_resync_not_attached: 'Service Worker 再起動時に未アタッチを確認',
  };
  const label = labels[reason];
  return label ? `${reason}（${label}）` : reason;
}

function setBadge(el: HTMLElement, kind: 'idle' | 'attached' | 'busy' | 'error', text: string): void {
  el.className = 'badge';
  el.classList.add(`badge-${kind}`);
  el.textContent = text;
}

function renderStatItems(container: HTMLElement, items: Array<{ label: string; value: string }>): void {
  container.replaceChildren();
  for (const item of items) {
    const wrapper = document.createElement('div');
    wrapper.className = 'stat-item';
    const dt = document.createElement('dt');
    dt.textContent = item.label;
    const dd = document.createElement('dd');
    dd.textContent = item.value;
    wrapper.append(dt, dd);
    container.appendChild(wrapper);
  }
}

function renderPipelineHealth(): void {
  const st = currentState;
  const settings = currentBridgeSettings;
  const stats = currentBridgeStats;
  const daemon = currentDaemonStats;

  // 1. 拡張機能ステージ
  if (st?.status === 'attached') {
    setBadge(stageExtBadgeEl, 'attached', '監視中');
  } else if (st?.status === 'attaching' || st?.status === 'detaching') {
    setBadge(stageExtBadgeEl, 'busy', st.status === 'attaching' ? '接続中' : '停止中');
  } else {
    setBadge(stageExtBadgeEl, 'idle', '待機中');
  }

  // 2. Bridge Daemon ステージ
  let ctaReason: string | null = null;
  if (!settings?.enabled) {
    setBadge(stageDaemonBadgeEl, 'idle', 'オフ');
    ctaReason = 'ブリッジ送信がオフです。設定画面から有効化できます。';
  } else if (!settings.hasToken) {
    setBadge(stageDaemonBadgeEl, 'error', '未設定');
    ctaReason = 'BRIDGE_TOKEN が未設定です。設定画面でトークンを入力してください。';
  } else if (stats?.lastHealthStatus === 'ok') {
    setBadge(stageDaemonBadgeEl, 'attached', '接続OK');
  } else if (stats?.lastHealthStatus === 'unauthorized') {
    setBadge(stageDaemonBadgeEl, 'error', '認証エラー');
    ctaReason = 'BRIDGE_TOKEN が一致しません。設定画面で確認してください。';
  } else if (stats?.lastHealthStatus === 'unreachable') {
    setBadge(stageDaemonBadgeEl, 'error', '未接続');
    ctaReason = 'Bridge Daemon に接続できません。daemon 起動状態または設定を確認してください。';
  } else {
    setBadge(stageDaemonBadgeEl, 'idle', '未確認');
  }

  // 3. Orca Webhook ステージ
  if (daemon?.webhook) {
    const wh = daemon.webhook;
    if (wh.dryRun && !wh.configured) {
      setBadge(stageWebhookBadgeEl, wh.signed ? 'busy' : 'idle', wh.signed ? 'Dry-run (署名)' : 'Dry-run / 未設定');
      if (!ctaReason) {
        ctaReason = 'Orca Webhook が未設定または Dry-run 中です（設定は .env で管理）。';
      }
    } else if (wh.configured) {
      setBadge(stageWebhookBadgeEl, 'attached', wh.signed ? '有効 (署名あり)' : '有効 (署名なし)');
    } else {
      setBadge(stageWebhookBadgeEl, 'idle', '未設定');
      if (!ctaReason) {
        ctaReason = 'Orca Webhook が未設定です（.env の ORCA_WEBHOOK_URL を確認）。';
      }
    }
  } else {
    setBadge(stageWebhookBadgeEl, 'idle', '未取得');
  }

  if (stats?.lastError) {
    pipelineDetailEl.hidden = false;
    pipelineDetailEl.className = 'info-box info-error';
    pipelineDetailEl.textContent = stats.lastError;
  } else if (stats?.lastHealthCheckedAt && stats.lastHealthStatus === 'ok') {
    pipelineDetailEl.hidden = false;
    pipelineDetailEl.className = 'info-box info-muted';
    pipelineDetailEl.textContent = `最終ヘルス確認: ${formatTime(stats.lastHealthCheckedAt)} — SQLite WAL ${daemon?.storage?.walMode ? '有効' : '待機'}`;
  } else {
    pipelineDetailEl.hidden = true;
    pipelineDetailEl.textContent = '';
  }

  if (ctaReason) {
    pipelineCtaEl.hidden = false;
    pipelineCtaTextEl.textContent = ctaReason;
  } else {
    pipelineCtaEl.hidden = true;
    pipelineCtaTextEl.textContent = '';
  }
}

function buildDiscordAppCardModel(): SocialAppCardModel {
  const st = currentState;
  const bStats = currentBridgeStats;
  const dStats = currentDaemonStats;

  let statusKind: 'attached' | 'busy' | 'idle' = 'idle';
  let statusLabel = '待機中';
  if (st?.status === 'attached') {
    statusKind = 'attached';
    statusLabel = '監視中 (Attached)';
  } else if (st?.status === 'attaching' || st?.status === 'detaching') {
    statusKind = 'busy';
    statusLabel = st.status === 'attaching' ? '接続中...' : '停止中...';
  }

  const attachedTabText = st?.attachedTab
    ? `監視対象: [tab:${st.attachedTab.id}] ${st.attachedTab.title || '(無題)'} — ${st.attachedTab.url}`
    : null;
  const selfUserText = st?.selfUserId ? `自分ユーザー ID（READY 受動取得）: ${st.selfUserId}` : null;
  const lastDetachText = st?.lastDetach
    ? `最終デタッチ (${formatTime(st.lastDetach.at)}): ${formatDetachReason(st.lastDetach.reason)}`
    : null;
  const lastErrorText = st?.lastError ?? null;

  const sentOk = bStats?.sentOk ?? 0;
  const sentErr = bStats?.sentErrors ?? 0;
  const wsMsgs = st?.stats.wsMessagesExtracted ?? 0;
  const restMsgs = st?.stats.restMessagesExtracted ?? 0;

  const totalSqliteMsgs = dStats?.history?.totalMessages;
  const activeSqliteMsgs = dStats?.history?.activeMessages;
  const convCount = dStats?.history?.conversationCount;
  const whDelivered = dStats?.webhook?.delivered;
  const whFailed = dStats?.webhook?.failed;

  return {
    id: 'discord',
    name: 'Discord',
    subtitle: 'Web クライアント (CDP 受動監視)',
    statusKind,
    statusLabel,
    attachedTabText,
    selfUserText,
    lastDetachText,
    lastErrorText,
    canAttach: st?.status !== 'attaching' && st?.status !== 'detaching',
    canDetach: st?.status === 'attached',
    sessionStats: [
      { label: 'WS 抽出メッセージ', value: String(wsMsgs) },
      { label: 'REST 抽出メッセージ', value: String(restMsgs) },
      { label: 'ブリッジ送信 成功 / 失敗', value: `${sentOk} / ${sentErr}` },
      { label: '最終送信時刻', value: formatTime(bStats?.lastSentAt) },
    ],
    daemonStats: [
      {
        label: 'SQLite 累計メッセージ',
        value: typeof totalSqliteMsgs === 'number'
          ? `${totalSqliteMsgs} (有効 ${activeSqliteMsgs ?? totalSqliteMsgs})`
          : '-',
      },
      {
        label: '会話数',
        value: typeof convCount === 'number' ? String(convCount) : '-',
      },
      {
        label: 'Webhook 送信 成功 / 失敗',
        value: typeof whDelivered === 'number' ? `${whDelivered} / ${whFailed ?? 0}` : '-',
      },
    ],
  };
}

function ensureDiscordCardDom(): DiscordCardDom {
  if (discordCardDom) return discordCardDom;

  const card = document.createElement('section');
  card.className = 'card';
  card.setAttribute('aria-labelledby', 'app-card-discord-title');

  const header = document.createElement('div');
  header.className = 'app-card-header';

  const titleGroup = document.createElement('div');
  titleGroup.className = 'app-title-group';
  const titleEl = document.createElement('h3');
  titleEl.id = 'app-card-discord-title';
  titleEl.className = 'app-title';
  titleEl.textContent = 'Discord';
  const subtitleEl = document.createElement('span');
  subtitleEl.className = 'app-subtitle';
  subtitleEl.textContent = 'Web クライアント (CDP 受動監視)';
  titleGroup.append(titleEl, subtitleEl);

  const badgeEl = document.createElement('span');
  badgeEl.className = 'badge badge-idle';
  badgeEl.textContent = '待機中';
  header.append(titleGroup, badgeEl);

  const controlRow = document.createElement('div');
  controlRow.className = 'control-row';
  const tabLabel = document.createElement('label');
  tabLabel.className = 'sr-only';
  tabLabel.htmlFor = 'tab-select';
  tabLabel.textContent = '監視対象タブ';
  const tabSelect = document.createElement('select');
  tabSelect.id = 'tab-select';
  tabSelect.className = 'tab-select';
  tabSelect.addEventListener('change', () => {
    selectedTabIdValue = tabSelect.value;
  });

  const refreshTabsBtn = document.createElement('button');
  refreshTabsBtn.id = 'refresh-tabs-btn';
  refreshTabsBtn.type = 'button';
  refreshTabsBtn.className = 'btn btn-secondary';
  refreshTabsBtn.title = 'タブ一覧を更新';
  refreshTabsBtn.textContent = '更新';
  refreshTabsBtn.addEventListener('click', () => {
    void refreshTabList();
  });
  controlRow.append(tabLabel, tabSelect, refreshTabsBtn);

  const buttonRow = document.createElement('div');
  buttonRow.className = 'button-row';
  const attachBtn = document.createElement('button');
  attachBtn.id = 'attach-btn';
  attachBtn.type = 'button';
  attachBtn.className = 'btn btn-primary';
  attachBtn.textContent = '監視開始 (Attach)';
  attachBtn.addEventListener('click', () => {
    void (async () => {
      const selectedId = Number(tabSelect.value);
      const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({
        type: 'ATTACH_TAB',
        tabId: Number.isFinite(selectedId) && selectedId > 0 ? selectedId : undefined,
      });
      if (res?.state) applyEnvelope(res);
      else if (res?.error && discordCardDom) {
        discordCardDom.errorBox.hidden = false;
        discordCardDom.errorBox.textContent = res.error;
      }
    })();
  });

  const detachBtn = document.createElement('button');
  detachBtn.id = 'detach-btn';
  detachBtn.type = 'button';
  detachBtn.className = 'btn btn-danger';
  detachBtn.disabled = true;
  detachBtn.textContent = '停止 (Detach)';
  detachBtn.addEventListener('click', () => {
    void (async () => {
      const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'DETACH_TAB' });
      if (res?.state) applyEnvelope(res);
    })();
  });
  buttonRow.append(attachBtn, detachBtn);

  const attachedInfo = document.createElement('div');
  attachedInfo.id = 'attached-info';
  attachedInfo.className = 'info-box';
  attachedInfo.hidden = true;

  const selfUserInfo = document.createElement('div');
  selfUserInfo.id = 'self-user-info';
  selfUserInfo.className = 'info-box info-muted';
  selfUserInfo.hidden = true;

  const detachInfo = document.createElement('div');
  detachInfo.id = 'detach-info';
  detachInfo.className = 'info-box info-muted';
  detachInfo.hidden = true;

  const errorBox = document.createElement('div');
  errorBox.id = 'error-box';
  errorBox.className = 'info-box info-error';
  errorBox.setAttribute('role', 'alert');
  errorBox.hidden = true;

  const hintP = document.createElement('p');
  hintP.className = 'hint-compact';
  hintP.textContent =
    '既に開いているタブへ初回アタッチした際は、WS と READY 取得のため対象タブを再読み込み（F5）してください。';

  const sessionStatsBlock = document.createElement('div');
  sessionStatsBlock.className = 'stats-block';
  const sessionStatsTitle = document.createElement('h4');
  sessionStatsTitle.className = 'stats-subtitle';
  sessionStatsTitle.textContent = '拡張側（今セッション）';
  const sessionStatsGrid = document.createElement('dl');
  sessionStatsGrid.className = 'stats-grid';
  sessionStatsBlock.append(sessionStatsTitle, sessionStatsGrid);

  const daemonStatsBlock = document.createElement('div');
  daemonStatsBlock.className = 'stats-block';
  const daemonStatsTitle = document.createElement('h4');
  daemonStatsTitle.className = 'stats-subtitle';
  daemonStatsTitle.textContent = 'Daemon 側（SQLite / Webhook 累計）';
  const daemonStatsGrid = document.createElement('dl');
  daemonStatsGrid.className = 'stats-grid';
  daemonStatsBlock.append(daemonStatsTitle, daemonStatsGrid);

  card.append(
    header,
    controlRow,
    buttonRow,
    attachedInfo,
    selfUserInfo,
    detachInfo,
    errorBox,
    hintP,
    sessionStatsBlock,
    daemonStatsBlock,
  );

  appCardsContainerEl.replaceChildren(card);

  discordCardDom = {
    root: card,
    badge: badgeEl,
    tabSelect,
    refreshTabsBtn,
    attachBtn,
    detachBtn,
    attachedInfo,
    selfUserInfo,
    detachInfo,
    errorBox,
    sessionStatsGrid,
    daemonStatsGrid,
  };
  return discordCardDom;
}

function renderTabOptions(tabSelect: HTMLSelectElement): void {
  const prevValue = selectedTabIdValue || tabSelect.value;
  tabSelect.replaceChildren();

  const sorted = [...currentTabs].sort((a, b) => {
    if (a.isDiscord !== b.isDiscord) return a.isDiscord ? -1 : 1;
    if (a.isLocalMock !== b.isLocalMock) return a.isLocalMock ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return 0;
  });

  for (const tab of sorted) {
    const opt = document.createElement('option');
    opt.value = String(tab.id);
    const prefix = tab.isDiscord ? '[Discord] ' : tab.isLocalMock ? '[Mock] ' : '';
    const activeMark = tab.active ? '★ ' : '';
    opt.textContent = `${activeMark}${prefix}${tab.title} (${tab.url || 'URL不明'})`;
    tabSelect.appendChild(opt);
  }

  const attachedId = currentState?.attachedTab?.id;
  if (attachedId && sorted.some((t) => t.id === attachedId)) {
    tabSelect.value = String(attachedId);
    selectedTabIdValue = String(attachedId);
  } else if (prevValue && sorted.some((t) => String(t.id) === prevValue)) {
    tabSelect.value = prevValue;
    selectedTabIdValue = prevValue;
  }
}

function renderAppCards(): void {
  const cards: SocialAppCardModel[] = [buildDiscordAppCardModel()];
  for (const model of cards) {
    if (model.id === 'discord') {
      const dom = ensureDiscordCardDom();
      setBadge(dom.badge, model.statusKind, model.statusLabel);
      dom.attachBtn.disabled = !model.canAttach;
      dom.detachBtn.disabled = !model.canDetach;

      dom.attachedInfo.hidden = !model.attachedTabText;
      dom.attachedInfo.textContent = model.attachedTabText ?? '';

      dom.selfUserInfo.hidden = !model.selfUserText;
      dom.selfUserInfo.textContent = model.selfUserText ?? '';

      dom.detachInfo.hidden = !model.lastDetachText;
      dom.detachInfo.textContent = model.lastDetachText ?? '';

      dom.errorBox.hidden = !model.lastErrorText;
      dom.errorBox.textContent = model.lastErrorText ?? '';

      renderStatItems(dom.sessionStatsGrid, model.sessionStats);
      renderStatItems(dom.daemonStatsGrid, model.daemonStats);
      renderTabOptions(dom.tabSelect);
    }
  }
}

async function refreshTabList(): Promise<void> {
  const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'LIST_TABS' });
  if (!res?.ok || !Array.isArray(res.tabs)) return;
  currentTabs = res.tabs;
  if (discordCardDom) {
    renderTabOptions(discordCardDom.tabSelect);
  }
}

async function refreshBridgeHealth(): Promise<void> {
  refreshHealthBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'REFRESH_BRIDGE_HEALTH' });
    if (res) {
      applyEnvelope(res);
    }
  } finally {
    refreshHealthBtn.disabled = false;
  }
}

function renderCapabilities(caps?: BrowserCapabilities): void {
  if (!caps) return;
  const zlibLabel = caps.deflateStream ? 'deflate:対応' : 'deflate:非対応';
  const zstdLabel = caps.zstdStream ? 'zstd:対応' : 'zstd:非対応';
  capsSummaryEl.textContent = `DecompressionStream (${zlibLabel} / ${zstdLabel})`;
}

function renderAttachmentList(attachments: AttachmentMeta[]): HTMLElement {
  const ul = document.createElement('ul');
  ul.className = 'attachment-list';
  for (const att of attachments) {
    const li = document.createElement('li');
    li.className = 'attachment-item';
    const metaParts: string[] = [];
    if (att.contentType) metaParts.push(att.contentType);
    const sizeText = formatBytes(att.size);
    if (sizeText) metaParts.push(sizeText);
    if (att.width !== null && att.height !== null) metaParts.push(`${att.width}x${att.height}`);
    const suffix = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
    const desc = att.description ? ` — ${att.description}` : '';
    li.textContent = `📎 ${att.filename}${suffix}${desc}`;
    ul.appendChild(li);
  }
  return ul;
}

function renderSockets(sockets: SocketMeta[]): void {
  socketsListEl.replaceChildren();
  if (sockets.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty-text';
    p.textContent = 'まだ WebSocket 接続は検出されていません。';
    socketsListEl.appendChild(p);
    return;
  }

  for (const sock of sockets) {
    const item = document.createElement('div');
    item.className = 'socket-item';

    const urlDiv = document.createElement('div');
    urlDiv.className = 'socket-url';
    urlDiv.textContent = sock.url || '(URL不明)';
    item.appendChild(urlDiv);

    const metaDiv = document.createElement('div');
    metaDiv.className = 'socket-meta';
    const pieces = [
      `状態: ${sock.state}`,
      `圧縮: ${sock.compression}`,
      `形式: ${sock.encoding}`,
      `フレーム数: ${sock.frameCount}`,
    ];
    if (sock.lastEvent) pieces.push(`最終イベント: ${sock.lastEvent}`);
    metaDiv.textContent = pieces.join(' | ');
    item.appendChild(metaDiv);

    if (sock.note) {
      const noteDiv = document.createElement('div');
      noteDiv.className = 'socket-note';
      noteDiv.textContent = sock.note;
      item.appendChild(noteDiv);
    }

    socketsListEl.appendChild(item);
  }
}

function renderMessages(
  messages: DiscordCapturedMessage[],
  selfRolesByGuild: Record<string, string[]> = {},
  roles: Record<string, SafeRoleDirectoryItem> = {},
): void {
  const sourceFilter = sourceFilterEl.value;
  const keyword = textFilterEl.value.trim().toLowerCase();

  const filtered = messages.filter((msg) => {
    if (sourceFilter !== 'ALL' && msg.source !== sourceFilter) return false;
    if (keyword.length > 0) {
      const forwardText = msg.forwards.map((f) => f.content).join(' ');
      const attachmentText = msg.attachments.map((a) => a.filename).join(' ');
      const hay = `${msg.channelId} ${msg.channelName ?? ''} ${msg.guildId ?? ''} ${msg.guildName ?? ''} ${msg.authorName} ${msg.content} ${forwardText} ${attachmentText}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  messagesCountEl.textContent = `${filtered.length} / ${messages.length} 件`;
  messagesListEl.replaceChildren();

  if (filtered.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-text';
    li.textContent =
      messages.length === 0
        ? 'まだメッセージは捕捉されていません。Discord 上で新着メッセージを受信するか、別チャンネルを開いて履歴を読み込んでみてください。'
        : 'フィルタ条件に一致するメッセージはありません。';
    messagesListEl.appendChild(li);
    return;
  }

  for (const msg of filtered) {
    const li = document.createElement('li');
    li.className = `message-item ${msg.source === 'REST' ? 'source-rest' : 'source-ws'}`;

    const header = document.createElement('div');
    header.className = 'message-header';

    const sourceTag = document.createElement('span');
    sourceTag.className = 'tag';
    sourceTag.textContent = msg.source === 'WS' ? `WS:${msg.eventType}` : 'REST';
    header.appendChild(sourceTag);

    const scopeTag = document.createElement('span');
    if (msg.scope === 'dm') {
      scopeTag.className = 'tag tag-dm';
      scopeTag.textContent = 'DM';
    } else if (msg.scope === 'group') {
      scopeTag.className = 'tag tag-dm';
      scopeTag.textContent = 'グループDM';
    } else if (msg.scope === 'guild' && msg.guildId) {
      scopeTag.className = 'tag tag-guild';
      scopeTag.textContent = msg.guildName ? `Guild:${msg.guildName} (${msg.guildId})` : `Guild:${msg.guildId}`;
    } else {
      scopeTag.className = 'tag tag-unknown';
      scopeTag.textContent = 'Guild未特定';
    }
    header.appendChild(scopeTag);

    if (msg.isSelf) {
      const selfTag = document.createElement('span');
      selfTag.className = 'tag tag-self';
      selfTag.textContent = '自分';
      header.appendChild(selfTag);
    }
    if (msg.mentionsSelf) {
      const mentionTag = document.createElement('span');
      mentionTag.className = 'tag tag-mention';
      mentionTag.textContent = '@自分';
      header.appendChild(mentionTag);
    }
    if (msg.guildId && Array.isArray(msg.mentionedRoleIds) && msg.mentionedRoleIds.length > 0) {
      const myRoles = selfRolesByGuild?.[msg.guildId] ?? [];
      const matchedRoles = msg.mentionedRoleIds.filter((rid) => myRoles.includes(rid));
      if (matchedRoles.length > 0) {
        const roleLabels = matchedRoles.map((rid) => {
          const info = roles?.[`${msg.guildId}:${rid}`];
          return info?.name ? `@${info.name}` : `@ロール(${rid})`;
        });
        const roleTag = document.createElement('span');
        roleTag.className = 'tag tag-mention';
        roleTag.textContent = roleLabels.join(', ');
        header.appendChild(roleTag);
      }
    }
    if (msg.editedTimestamp) {
      const editTag = document.createElement('span');
      editTag.className = 'tag';
      editTag.textContent = '編集済';
      header.appendChild(editTag);
    }
    if (msg.isDeleted) {
      const delTag = document.createElement('span');
      delTag.className = 'tag tag-unknown';
      delTag.textContent = '削除済';
      header.appendChild(delTag);
    }

    const authorSpan = document.createElement('span');
    authorSpan.className = 'message-author';
    authorSpan.textContent = msg.authorIsBot ? `${msg.authorName} [BOT]` : msg.authorName;
    header.appendChild(authorSpan);

    const metaSpan = document.createElement('span');
    const channelLabel = msg.channelName ? `#${msg.channelName} (ch:${msg.channelId})` : `ch:${msg.channelId}`;
    metaSpan.textContent = `${channelLabel} • ${formatTime(msg.timestamp || msg.capturedAt)}`;
    header.appendChild(metaSpan);

    li.appendChild(header);

    if (msg.replyTo) {
      const replyDiv = document.createElement('div');
      replyDiv.className = 'attachment-item';
      const who = msg.replyTo.authorName ? `${msg.replyTo.authorName}: ` : '';
      const preview = msg.replyTo.contentPreview ?? `msg:${msg.replyTo.messageId}`;
      replyDiv.textContent = `↩ 返信先 ${who}${preview}`;
      li.appendChild(replyDiv);
    }

    const bodyP = document.createElement('p');
    bodyP.className = 'message-content';
    if (msg.content.trim().length > 0) {
      bodyP.textContent = msg.content;
    } else {
      const fallbackParts: string[] = [];
      if (msg.forwards.length > 0) fallbackParts.push(`転送メッセージ ${msg.forwards.length} 件`);
      if (msg.attachmentCount > 0) fallbackParts.push(`添付ファイル ${msg.attachmentCount} 件`);
      if (msg.embedCount > 0) fallbackParts.push(`埋め込み ${msg.embedCount} 件`);
      bodyP.textContent = fallbackParts.length > 0 ? `[${fallbackParts.join(' / ')}]` : '(本文なし)';
    }

    li.appendChild(bodyP);

    if (msg.attachments.length > 0) {
      li.appendChild(renderAttachmentList(msg.attachments));
    }

    if (msg.forwards.length > 0) {
      for (const fwd of msg.forwards) {
        const fwdBox = document.createElement('div');
        fwdBox.className = 'forward-box';

        const fwdLabel = document.createElement('div');
        fwdLabel.className = 'forward-label';
        fwdLabel.textContent = fwd.timestamp ? `↪ 転送メッセージ (${formatTime(fwd.timestamp)})` : '↪ 転送メッセージ';
        fwdBox.appendChild(fwdLabel);

        if (fwd.content) {
          const fwdText = document.createElement('p');
          fwdText.className = 'message-content';
          fwdText.textContent = fwd.content;
          fwdBox.appendChild(fwdText);
        }

        if (fwd.attachments.length > 0) {
          fwdBox.appendChild(renderAttachmentList(fwd.attachments));
        }

        for (const emb of fwd.embeds) {
          const embDiv = document.createElement('div');
          embDiv.className = 'attachment-item';
          const parts = [emb.title, emb.description, emb.url].filter(Boolean);
          embDiv.textContent = `🔗 Embed: ${parts.join(' — ')}`;
          fwdBox.appendChild(embDiv);
        }

        li.appendChild(fwdBox);
      }
    }

    messagesListEl.appendChild(li);
  }
}

function renderDiagnostics(diagnostics: PassiveCdpSnapshot['diagnostics']): void {
  diagnosticsListEl.replaceChildren();
  if (diagnostics.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-text';
    li.textContent = '診断ログはありません。';
    diagnosticsListEl.appendChild(li);
    return;
  }

  for (const d of diagnostics) {
    const li = document.createElement('li');
    li.className = 'diag-item';
    if (d.level === 'warn') li.classList.add('diag-warn');
    if (d.level === 'error') li.classList.add('diag-error');
    li.textContent = `[${formatTime(d.at)}] ${d.message}`;
    diagnosticsListEl.appendChild(li);
  }
}

function applyEnvelope(envelope: RuntimeEnvelopeResponse): void {
  if (envelope.capabilities) renderCapabilities(envelope.capabilities);
  if (envelope.bridgeSettings) currentBridgeSettings = envelope.bridgeSettings;
  if (envelope.bridgeStats) currentBridgeStats = envelope.bridgeStats;
  if (envelope.daemonStats !== undefined) currentDaemonStats = envelope.daemonStats;
  if (envelope.state) {
    currentState = envelope.state;

    if (envelope.state.status === 'attached') {
      setBadge(statusBadgeEl, 'attached', '監視中');
    } else if (envelope.state.status === 'attaching' || envelope.state.status === 'detaching') {
      setBadge(statusBadgeEl, 'busy', envelope.state.status === 'attaching' ? '接続中...' : '停止中...');
    } else {
      setBadge(statusBadgeEl, 'idle', '待機中');
    }

    renderSockets(envelope.state.sockets);
    renderMessages(envelope.state.messages, envelope.state.selfRolesByGuild, envelope.state.roles);
    renderDiagnostics(envelope.state.diagnostics);
  }

  renderPipelineHealth();
  renderAppCards();
}

function connectLivePort(): void {
  const port = chrome.runtime.connect({ name: 'sidepanel-live' });
  port.onMessage.addListener((rawMsg) => {
    const msg = rawMsg as RuntimeEnvelopeResponse & { type?: string };
    if (msg?.type === 'STATE_UPDATED') {
      applyEnvelope(msg);
    }
  });
  port.onDisconnect.addListener(() => {
    setTimeout(() => {
      try {
        connectLivePort();
      } catch {
        // パネル終了時は無視
      }
    }, 1000);
  });
}

// --- イベントハンドラ ---

openOptionsBtn.addEventListener('click', () => {
  void openOptionsPage();
});
pipelineOpenOptionsBtn.addEventListener('click', () => {
  void openOptionsPage();
});
tabBtnDashboard.addEventListener('click', () => setActiveTab('dashboard'));
tabBtnLogs.addEventListener('click', () => setActiveTab('logs'));
refreshHealthBtn.addEventListener('click', () => {
  void refreshBridgeHealth();
});

clearBtn.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'CLEAR_DATA' });
    if (res) applyEnvelope(res);
  })();
});

sourceFilterEl.addEventListener('change', () => {
  if (currentState) {
    renderMessages(currentState.messages, currentState.selfRolesByGuild, currentState.roles);
  }
});

textFilterEl.addEventListener('input', () => {
  if (currentState) {
    renderMessages(currentState.messages, currentState.selfRolesByGuild, currentState.roles);
  }
});

// 初期化
void (async () => {
  connectLivePort();
  const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'GET_STATE' });
  if (res?.ok) {
    applyEnvelope(res);
    if (res.bridgeSettings?.hasToken) {
      void refreshBridgeHealth();
    }
  }
  await refreshTabList();
})();
