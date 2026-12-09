// Discord 履歴カバレッジ・巡回ダッシュボード（独立全画面 UI）
// 規約: 生の HTML 文字列代入は一切使用せず、document.createElement + textContent のみで安全に描画する。

import type {
  ChannelCoverageStatus,
  CoverageChannelItem,
  CoverageSpaceSummaryItem,
  CoverageSummaryResult,
  CrawlPolicy,
  SpaceCoverageResult,
} from '@orca-social-bridge/core';
import type { BridgeUpdateCoveragePolicyResponse } from '@orca-social-bridge/extension-core';
import {
  buildCoverageSummaryKpis,
  computeCoverageProgress,
  computeCoverageTimelineSegments,
  formatChannelTypeLabel,
  formatCoverageStatusLabel,
  formatShortDateTime,
  isCoverageSummaryResult,
  isSpaceCoverageResult,
  unwrapBridgeResponse,
} from '../shared/coverage-helpers.js';
import { openOptionsPageWithFallback } from '../sidepanel/open-options.js';
import type { WebConsoleView } from '../shared/console-launcher.js';

const headerProgressSummaryEl = document.getElementById('header-progress-summary') as HTMLElement;
const openWebConsoleBtn = document.getElementById('open-web-console-btn') as HTMLButtonElement | null;
const refreshAllBtn = document.getElementById('refresh-all-btn') as HTMLButtonElement;
const openOptionsBtn = document.getElementById('open-options-btn') as HTMLButtonElement;
const coverageErrorBannerEl = document.getElementById('coverage-error-banner') as HTMLElement;

const kpiSpacesEl = document.getElementById('kpi-spaces') as HTMLElement;
const kpiTargetsEl = document.getElementById('kpi-targets') as HTMLElement;
const kpiCompleteEl = document.getElementById('kpi-complete') as HTMLElement;
const kpiPartialEl = document.getElementById('kpi-partial') as HTMLElement;
const kpiGappedEl = document.getElementById('kpi-gapped') as HTMLElement;
const kpiUnstartedEl = document.getElementById('kpi-unstarted') as HTMLElement;
const kpiMessagesEl = document.getElementById('kpi-messages') as HTMLElement;

const spacesCountPillEl = document.getElementById('spaces-count-pill') as HTMLElement;
const spaceSearchInputEl = document.getElementById('space-search-input') as HTMLInputElement;
const spaceFilterSelectEl = document.getElementById('space-filter-select') as HTMLSelectElement;
const spaceSortSelectEl = document.getElementById('space-sort-select') as HTMLSelectElement;
const spacesListEl = document.getElementById('spaces-list') as HTMLElement;

const selectedSpaceSubtitleEl = document.getElementById('selected-space-subtitle') as HTMLElement;
const selectedSpaceProgressBadgeEl = document.getElementById('selected-space-progress-badge') as HTMLElement;
const channelSearchInputEl = document.getElementById('channel-search-input') as HTMLInputElement;
const channelStatusFilterEl = document.getElementById('channel-status-filter') as HTMLSelectElement;
const toggleNonTextEl = document.getElementById('toggle-non-text') as HTMLInputElement;
const toggleExcludedEl = document.getElementById('toggle-excluded') as HTMLInputElement;
const channelsTreeContainerEl = document.getElementById('channels-tree-container') as HTMLElement;
const inaccessibleSectionEl = document.getElementById('inaccessible-section') as HTMLDetailsElement;
const inaccessibleSummaryEl = document.getElementById('inaccessible-summary') as HTMLElement;
const inaccessibleListEl = document.getElementById('inaccessible-list') as HTMLElement;

let summaryData: CoverageSummaryResult | null = null;
let selectedSpaceId = '';
let spaceData: SpaceCoverageResult | null = null;
let refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;

function showError(msg: string): void {
  coverageErrorBannerEl.hidden = false;
  coverageErrorBannerEl.textContent = msg;
}

function clearError(): void {
  coverageErrorBannerEl.hidden = true;
  coverageErrorBannerEl.textContent = '';
}

function setStatusBadge(el: HTMLElement, status: ChannelCoverageStatus): void {
  el.className = 'badge';
  el.classList.add(`badge-${status}`);
  el.textContent = formatCoverageStatusLabel(status);
}

async function navigateToDiscordUrl(url: string | null | undefined): Promise<void> {
  if (!url) return;
  try {
    const res = await chrome.runtime.sendMessage<{ ok?: boolean; error?: string }>({
      type: 'NAVIGATE_ATTACHED_TAB',
      url,
      allowNewTab: true,
    });
    if (!res?.ok) {
      showError(res?.error ?? 'タブの遷移に失敗しました。');
    } else {
      clearError();
    }
  } catch (err) {
    showError(`タブの遷移に失敗しました (${err instanceof Error ? err.message : String(err)})`);
  }
}

async function updatePolicy(
  targetType: 'space' | 'conversation',
  id: string,
  policy: CrawlPolicy,
): Promise<void> {
  try {
    const res = await chrome.runtime.sendMessage<unknown>({
      type: 'UPDATE_COVERAGE_POLICY',
      targetType,
      id,
      policy,
    });
    const unwrapped = unwrapBridgeResponse<BridgeUpdateCoveragePolicyResponse>(res, {
      fallbackError: '巡回ポリシーの更新に失敗しました。',
    });
    if (!unwrapped.ok) {
      showError(unwrapped.error);
      return;
    }
    clearError();
    await refreshAll();
  } catch (err) {
    showError(`巡回ポリシーの更新に失敗しました (${err instanceof Error ? err.message : String(err)})`);
  }
}

function renderGlobalKpis(): void {
  if (!summaryData) return;
  const kpis = buildCoverageSummaryKpis(summaryData);

  headerProgressSummaryEl.textContent = kpis.headerSummaryText;
  kpiSpacesEl.textContent = kpis.spaceCountText;
  kpiTargetsEl.textContent = kpis.targetChannelsText;
  kpiCompleteEl.textContent = kpis.completeText;
  kpiPartialEl.textContent = kpis.partialText;
  kpiGappedEl.textContent = kpis.gappedText;
  kpiUnstartedEl.textContent = kpis.unstartedText;
  kpiMessagesEl.textContent = kpis.totalMessagesText;
}

function getFilteredAndSortedSpaces(): CoverageSpaceSummaryItem[] {
  if (!summaryData) return [];
  const q = spaceSearchInputEl.value.trim().toLowerCase();
  const filterVal = spaceFilterSelectEl.value;
  const sortVal = spaceSortSelectEl.value;

  const filtered = summaryData.spaces.filter((sp) => {
    if (filterVal !== 'include_excluded' && sp.crawlPolicy === 'excluded') return false;
    if (filterVal === 'incomplete' && sp.gappedCount + sp.partialCount + sp.unstartedCount === 0) return false;
    if (filterVal === 'priority' && sp.crawlPolicy !== 'priority') return false;
    if (filterVal === 'optin' && !sp.mentionOptedIn) return false;
    if (q) {
      const hay = `${sp.name ?? ''} ${sp.spaceId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sortVal === 'progress') {
      if (b.progressRatio !== a.progressRatio) return b.progressRatio - a.progressRatio;
    } else if (sortVal === 'messages') {
      if (b.messageCount !== a.messageCount) return b.messageCount - a.messageCount;
    } else if (sortVal === 'name') {
      return (a.name ?? a.spaceId).localeCompare(b.name ?? b.spaceId, 'ja');
    } else {
      const pRank = (p: CrawlPolicy) => (p === 'priority' ? 0 : p === 'default' ? 1 : 2);
      const pr = pRank(a.crawlPolicy) - pRank(b.crawlPolicy);
      if (pr !== 0) return pr;
      const aOpen = a.gappedCount + a.partialCount + a.unstartedCount;
      const bOpen = b.gappedCount + b.partialCount + b.unstartedCount;
      if (bOpen !== aOpen) return bOpen - aOpen;
    }
    return (a.name ?? a.spaceId).localeCompare(b.name ?? b.spaceId, 'ja');
  });

  return filtered;
}

function renderSpacesList(): void {
  const spaces = getFilteredAndSortedSpaces();
  spacesCountPillEl.textContent = `${spaces.length} 件`;
  spacesListEl.replaceChildren();

  if (spaces.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty-text';
    p.textContent = '条件に一致するサーバーはありません。';
    spacesListEl.appendChild(p);
    return;
  }

  for (const sp of spaces) {
    const card = document.createElement('div');
    card.className = 'space-card';
    if (sp.spaceId === selectedSpaceId) {
      card.classList.add('is-selected');
    }
    card.addEventListener('click', (ev) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('button')) return;
      selectedSpaceId = sp.spaceId;
      renderSpacesList();
      void loadSelectedSpace();
    });

    const top = document.createElement('div');
    top.className = 'space-card-top';

    const titleWrap = document.createElement('div');
    const titleEl = document.createElement('div');
    titleEl.className = 'space-title';
    titleEl.textContent = sp.name ?? sp.spaceId;
    const subEl = document.createElement('div');
    subEl.className = 'space-sub';
    subEl.textContent = sp.isDmSpace ? '@me (DM)' : sp.spaceId;
    titleWrap.append(titleEl, subEl);

    const actions = document.createElement('div');
    actions.className = 'space-actions';

    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    starBtn.className = 'btn btn-secondary btn-compact';
    if (sp.crawlPolicy === 'priority') starBtn.classList.add('btn-star-active');
    starBtn.textContent = '★';
    starBtn.title = sp.crawlPolicy === 'priority' ? '優先を解除' : '優先に設定';
    starBtn.addEventListener('click', () => {
      const nextPolicy: CrawlPolicy = sp.crawlPolicy === 'priority' ? 'default' : 'priority';
      void updatePolicy('space', sp.spaceId, nextPolicy);
    });

    const exclBtn = document.createElement('button');
    exclBtn.type = 'button';
    exclBtn.className = 'btn btn-secondary btn-compact';
    exclBtn.textContent = sp.crawlPolicy === 'excluded' ? '戻す' : '除外';
    exclBtn.addEventListener('click', () => {
      const nextPolicy: CrawlPolicy = sp.crawlPolicy === 'excluded' ? 'default' : 'excluded';
      void updatePolicy('space', sp.spaceId, nextPolicy);
    });

    actions.append(starBtn, exclBtn);
    top.append(titleWrap, actions);

    const progRow = document.createElement('div');
    progRow.className = 'progress-row';
    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill';
    const { pct } = computeCoverageProgress(sp);
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    const pctText = document.createElement('span');
    pctText.className = 'progress-pct';
    pctText.textContent = `${pct}%`;
    progRow.append(track, pctText);

    const pills = document.createElement('div');
    pills.className = 'space-pills';
    const makePill = (txt: string) => {
      const s = document.createElement('span');
      s.className = 'mini-pill';
      s.textContent = txt;
      return s;
    };
    if (sp.mentionOptedIn && !sp.isDmSpace) pills.appendChild(makePill('オプトイン'));
    if (sp.crawlPolicy === 'excluded') pills.appendChild(makePill('対象外'));
    pills.appendChild(makePill(`完了 ${sp.completeCount}`));
    if (sp.partialCount > 0) pills.appendChild(makePill(`遡り ${sp.partialCount}`));
    if (sp.gappedCount > 0) pills.appendChild(makePill(`中抜け ${sp.gappedCount}`));
    if (sp.unstartedCount > 0) pills.appendChild(makePill(`未着手 ${sp.unstartedCount}`));
    pills.appendChild(makePill(`${sp.messageCount.toLocaleString('ja-JP')}件`));

    card.append(top, progRow, pills);
    spacesListEl.appendChild(card);
  }
}

function buildChannelRowElement(ch: CoverageChannelItem, isThreadIndent: boolean): HTMLElement {
  const row = document.createElement('div');
  row.className = 'channel-row';
  if (isThreadIndent) row.classList.add('is-thread');

  const top = document.createElement('div');
  top.className = 'channel-row-top';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'channel-title-wrap';

  const statusBadge = document.createElement('span');
  setStatusBadge(statusBadge, ch.status);

  const nameEl = document.createElement('span');
  nameEl.className = 'channel-name';
  const prefix = isThreadIndent ? '↳ ' : ch.channelType === 15 ? '💬 ' : ch.channelType === 2 ? '🔊 ' : '#';
  nameEl.textContent = `${prefix}${ch.name ?? ch.channelId}`;

  const typeBadge = document.createElement('span');
  typeBadge.className = 'badge badge-idle';
  typeBadge.textContent = formatChannelTypeLabel(ch.channelType);

  const countEl = document.createElement('span');
  countEl.className = 'channel-count';
  countEl.textContent = `${ch.messageCount.toLocaleString('ja-JP')} 件`;

  titleWrap.append(statusBadge, nameEl, typeBadge, countEl);
  if (ch.isArchived) {
    const archBadge = document.createElement('span');
    archBadge.className = 'badge badge-idle';
    archBadge.textContent = 'アーカイブ';
    titleWrap.appendChild(archBadge);
  }

  const actions = document.createElement('div');
  actions.className = 'channel-actions';

  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'btn btn-secondary btn-compact';
  openBtn.textContent = '開く';
  openBtn.disabled = !ch.channelJumpUrl;
  openBtn.addEventListener('click', () => {
    void navigateToDiscordUrl(ch.channelJumpUrl);
  });
  actions.appendChild(openBtn);

  if (ch.oldestJumpUrl) {
    const oldestBtn = document.createElement('button');
    oldestBtn.type = 'button';
    oldestBtn.className = 'btn btn-secondary btn-compact';
    oldestBtn.textContent = '最古へ';
    oldestBtn.addEventListener('click', () => {
      void navigateToDiscordUrl(ch.oldestJumpUrl);
    });
    actions.appendChild(oldestBtn);
  }

  if (ch.firstGapJumpUrl) {
    const gapBtn = document.createElement('button');
    gapBtn.type = 'button';
    gapBtn.className = 'btn btn-secondary btn-compact';
    gapBtn.textContent = 'ギャップへ';
    gapBtn.addEventListener('click', () => {
      void navigateToDiscordUrl(ch.firstGapJumpUrl);
    });
    actions.appendChild(gapBtn);
  }

  const starBtn = document.createElement('button');
  starBtn.type = 'button';
  starBtn.className = 'btn btn-secondary btn-compact';
  if (ch.crawlPolicy === 'priority') starBtn.classList.add('btn-star-active');
  starBtn.textContent = '★';
  starBtn.title = ch.crawlPolicy === 'priority' ? '優先を解除' : '優先に設定';
  starBtn.addEventListener('click', () => {
    const nextPolicy: CrawlPolicy = ch.crawlPolicy === 'priority' ? 'default' : 'priority';
    void updatePolicy('conversation', ch.conversationKey, nextPolicy);
  });

  const exclBtn = document.createElement('button');
  exclBtn.type = 'button';
  exclBtn.className = 'btn btn-secondary btn-compact';
  exclBtn.textContent = ch.crawlPolicy === 'excluded' ? '戻す' : '対象外';
  exclBtn.addEventListener('click', () => {
    const nextPolicy: CrawlPolicy = ch.crawlPolicy === 'excluded' ? 'default' : 'excluded';
    void updatePolicy('conversation', ch.conversationKey, nextPolicy);
  });

  actions.append(starBtn, exclBtn);
  top.append(titleWrap, actions);

  const timeline = document.createElement('div');
  timeline.className = 'timeline-bar';
  const segs = computeCoverageTimelineSegments({
    createdAt: ch.createdAt,
    earliestMessageAt: ch.earliestMessageAt,
    coverageIntervals: ch.coverageIntervals,
    possibleGaps: ch.possibleGaps,
  });
  for (const seg of segs) {
    const segDiv = document.createElement('div');
    segDiv.className = seg.kind === 'captured' ? 'timeline-seg-captured' : 'timeline-seg-gap';
    segDiv.style.left = `${seg.leftPct.toFixed(2)}%`;
    segDiv.style.width = `${seg.widthPct.toFixed(2)}%`;
    segDiv.title = seg.title;
    timeline.appendChild(segDiv);
  }

  const dates = document.createElement('div');
  dates.className = 'channel-dates';
  const dStart = document.createElement('span');
  dStart.textContent = `作成: ${formatShortDateTime(ch.createdAt)} · 最古取得: ${formatShortDateTime(ch.earliestMessageAt)}`;
  const dEnd = document.createElement('span');
  dEnd.textContent = `最新取得: ${formatShortDateTime(ch.latestMessageAt)}`;
  dates.append(dStart, dEnd);

  row.append(top, timeline, dates);
  return row;
}

function renderSpaceChannelTree(): void {
  if (!spaceData) {
    selectedSpaceSubtitleEl.textContent = '左の一覧からサーバーを選択してください';
    selectedSpaceProgressBadgeEl.textContent = '-';
    channelsTreeContainerEl.replaceChildren();
    inaccessibleSectionEl.hidden = true;
    return;
  }

  const { doneCount, pct } = computeCoverageProgress(spaceData.summary);
  selectedSpaceSubtitleEl.textContent = `${spaceData.name ?? spaceData.spaceId} · 対象 ${spaceData.summary.targetChannels} ch · 累計 ${spaceData.summary.totalMessages.toLocaleString('ja-JP')} 件`;
  selectedSpaceProgressBadgeEl.className = 'badge badge-complete';
  selectedSpaceProgressBadgeEl.textContent = `${doneCount} / ${spaceData.summary.targetChannels} (${pct}%)`;

  const q = channelSearchInputEl.value.trim().toLowerCase();
  const statusFilter = channelStatusFilterEl.value;
  const showNonText = toggleNonTextEl.checked;
  const showExcluded = toggleExcludedEl.checked;

  const isThread = (ch: CoverageChannelItem) =>
    ch.channelType === 10 || ch.channelType === 11 || ch.channelType === 12;

  const matchesFilter = (ch: CoverageChannelItem): boolean => {
    if (ch.channelType === 4) return false; // カテゴリ見出し自体は行に出さない
    if (!showNonText && ch.isNonTextChannel && ch.channelType !== 15 && ch.channelType !== 16) return false;
    if (!showNonText && (ch.channelType === 15 || ch.channelType === 16)) {
      // フォーラム/メディア本体は子スレッドが表示される場合のみ残してもよいが、トグル OFF 時はスレッドのみまたは非表示
      // 子スレッドがある場合のみ見出しとして描画するため、ここでは showNonText のみで判定
      return false;
    }
    if (!showExcluded && ch.status === 'excluded' && !ch.isNonTextChannel) return false;
    if (statusFilter === 'INCOMPLETE') {
      if (ch.status !== 'gapped' && ch.status !== 'partial' && ch.status !== 'unstarted') return false;
    } else if (statusFilter !== 'ALL' && ch.status !== statusFilter) {
      return false;
    }
    if (q) {
      const hay = `${ch.name ?? ''} ${ch.channelId}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };

  // 閲覧不可候補を分離
  const accessibleRows: CoverageChannelItem[] = [];
  const inaccessibleRows: CoverageChannelItem[] = [];
  for (const ch of spaceData.channels) {
    if (ch.channelType === 4) continue;
    if (ch.inferredReadable === false && !ch.isNonTextChannel && ch.status !== 'excluded') {
      if (
        (!q || `${ch.name ?? ''} ${ch.channelId}`.toLowerCase().includes(q)) &&
        (statusFilter === 'ALL' || statusFilter === 'INCOMPLETE' || ch.status === statusFilter)
      ) {
        inaccessibleRows.push(ch);
      }
      continue;
    }
    if (matchesFilter(ch)) {
      accessibleRows.push(ch);
    }
  }

  // 親チャンネル・フォーラムのマップとスレッドグルーピング
  const allById = new Map<string, CoverageChannelItem>();
  for (const ch of spaceData.channels) {
    allById.set(ch.channelId, ch);
  }

  const threadsByParent = new Map<string, CoverageChannelItem[]>();
  const topLevelChannels: CoverageChannelItem[] = [];
  for (const ch of accessibleRows) {
    if (isThread(ch) && ch.parentId && allById.has(ch.parentId)) {
      let arr = threadsByParent.get(ch.parentId);
      if (!arr) {
        arr = [];
        threadsByParent.set(ch.parentId, arr);
      }
      arr.push(ch);
    } else {
      topLevelChannels.push(ch);
    }
  }

  // スレッドだけフィルタ一致して親チャネル（特に Forum 等）がフィルタ落ちしている場合、親のカテゴリへ紐付け直すか親を仮表示する
  const topLevelIds = new Set(topLevelChannels.map((c) => c.channelId));
  for (const [parentId, threads] of threadsByParent.entries()) {
    if (!topLevelIds.has(parentId)) {
      const parent = allById.get(parentId);
      if (parent && parent.channelType !== 4) {
        topLevelChannels.push(parent);
        topLevelIds.add(parentId);
      } else {
        for (const th of threads) {
          topLevelChannels.push(th);
        }
        threadsByParent.delete(parentId);
      }
    }
  }

  // カテゴリごとにグループ化
  const categoryIds = new Set(spaceData.categories.map((c) => c.channelId));
  const byCategory = new Map<string, CoverageChannelItem[]>();
  const uncategorized: CoverageChannelItem[] = [];

  for (const ch of topLevelChannels) {
    if (ch.parentId && categoryIds.has(ch.parentId)) {
      let arr = byCategory.get(ch.parentId);
      if (!arr) {
        arr = [];
        byCategory.set(ch.parentId, arr);
      }
      arr.push(ch);
    } else {
      uncategorized.push(ch);
    }
  }

  const sortChannels = (arr: CoverageChannelItem[]) =>
    arr.sort((a, b) => {
      const pa = a.position ?? Number.MAX_SAFE_INTEGER;
      const pb = b.position ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return a.channelId.localeCompare(b.channelId);
    });

  sortChannels(uncategorized);

  channelsTreeContainerEl.replaceChildren();

  const renderGroup = (title: string, items: CoverageChannelItem[]) => {
    if (items.length === 0) return;
    sortChannels(items);
    const group = document.createElement('div');
    group.className = 'category-group';

    const head = document.createElement('div');
    head.className = 'category-header';
    const titleSpan = document.createElement('span');
    titleSpan.textContent = title;
    const countSpan = document.createElement('span');
    countSpan.textContent = `${items.length} ch`;
    head.append(titleSpan, countSpan);

    const body = document.createElement('div');
    body.className = 'category-channels';

    for (const ch of items) {
      body.appendChild(buildChannelRowElement(ch, isThread(ch)));
      const childThreads = threadsByParent.get(ch.channelId);
      if (childThreads && childThreads.length > 0) {
        sortChannels(childThreads);
        for (const th of childThreads) {
          body.appendChild(buildChannelRowElement(th, true));
        }
      }
    }

    group.append(head, body);
    channelsTreeContainerEl.appendChild(group);
  };

  renderGroup(spaceData.isDmSpace ? 'DM / グループ DM' : 'カテゴリなし', uncategorized);
  for (const cat of spaceData.categories) {
    const items = byCategory.get(cat.channelId);
    if (items && items.length > 0) {
      renderGroup(cat.name ?? `カテゴリ ${cat.channelId}`, items);
    }
  }

  if (channelsTreeContainerEl.childElementCount === 0) {
    const empty = document.createElement('p');
    empty.className = 'empty-text';
    empty.textContent = '表示条件に一致するチャンネルはありません。';
    channelsTreeContainerEl.appendChild(empty);
  }

  inaccessibleSectionEl.hidden = inaccessibleRows.length === 0;
  inaccessibleSummaryEl.textContent = `閲覧不可候補 (${inaccessibleRows.length} 件)`;
  inaccessibleListEl.replaceChildren();
  for (const ch of inaccessibleRows) {
    inaccessibleListEl.appendChild(buildChannelRowElement(ch, isThread(ch)));
  }
}

async function loadSelectedSpace(): Promise<void> {
  if (!selectedSpaceId) {
    spaceData = null;
    renderSpaceChannelTree();
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage<unknown>({
      type: 'GET_SPACE_COVERAGE',
      spaceId: selectedSpaceId,
    });
    const unwrapped = unwrapBridgeResponse<SpaceCoverageResult>(res, {
      validate: isSpaceCoverageResult,
      fallbackError: 'サーバー別カバレッジ情報の取得に失敗しました。設定画面でローカルブリッジ接続を確認してください。',
    });
    if (!unwrapped.ok) {
      spaceData = null;
      renderSpaceChannelTree();
      showError(unwrapped.error);
      return;
    }
    clearError();
    spaceData = unwrapped.data;
    renderSpaceChannelTree();
  } catch (err) {
    spaceData = null;
    renderSpaceChannelTree();
    showError(`サーバー別カバレッジ情報の取得に失敗しました (${err instanceof Error ? err.message : String(err)})`);
  }
}

async function refreshAll(): Promise<void> {
  refreshAllBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage<unknown>({
      type: 'GET_COVERAGE_SUMMARY',
    });
    const unwrapped = unwrapBridgeResponse<CoverageSummaryResult>(res, {
      validate: isCoverageSummaryResult,
      fallbackError: 'カバレッジ情報の取得に失敗しました。設定画面でローカルブリッジ接続を確認してください。',
    });
    if (!unwrapped.ok) {
      showError(unwrapped.error);
      return;
    }
    clearError();
    summaryData = unwrapped.data;
    renderGlobalKpis();

    const visibleSpaces = getFilteredAndSortedSpaces();
    if (!selectedSpaceId || !summaryData.spaces.some((s) => s.spaceId === selectedSpaceId)) {
      selectedSpaceId = visibleSpaces[0]?.spaceId ?? summaryData.spaces[0]?.spaceId ?? '';
    }
    renderSpacesList();
    await loadSelectedSpace();
  } catch (err) {
    showError(`カバレッジ情報の取得に失敗しました (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    refreshAllBtn.disabled = false;
  }
}

function scheduleRefresh(): void {
  if (refreshDebounceTimer) clearTimeout(refreshDebounceTimer);
  refreshDebounceTimer = setTimeout(() => {
    refreshDebounceTimer = null;
    void refreshAll();
  }, 500);
}

function connectLivePort(): void {
  const port = chrome.runtime.connect({ name: 'coverage-live' });
  port.onMessage.addListener((rawMsg) => {
    const msg = rawMsg as { type?: string };
    if (msg?.type === 'COVERAGE_UPDATED') {
      scheduleRefresh();
    }
  });
  port.onDisconnect.addListener(() => {
    setTimeout(() => {
      try {
        connectLivePort();
      } catch {
        // 終了時は無視
      }
    }, 1000);
  });
}

refreshAllBtn.addEventListener('click', () => {
  void refreshAll();
});
openOptionsBtn.addEventListener('click', () => {
  void openOptionsPageWithFallback(chrome);
});
openWebConsoleBtn?.addEventListener('click', () => {
  void chrome.runtime.sendMessage({ type: 'OPEN_WEB_CONSOLE', view: 'topology' });
});
for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-console-view]')) {
  btn.addEventListener('click', () => {
    const view = (btn.dataset.consoleView ?? 'topology') as WebConsoleView;
    void chrome.runtime.sendMessage({ type: 'OPEN_WEB_CONSOLE', view });
  });
}

spaceSearchInputEl.addEventListener('input', () => renderSpacesList());
spaceFilterSelectEl.addEventListener('change', () => renderSpacesList());
spaceSortSelectEl.addEventListener('change', () => renderSpacesList());

channelSearchInputEl.addEventListener('input', () => renderSpaceChannelTree());
channelStatusFilterEl.addEventListener('change', () => renderSpaceChannelTree());
toggleNonTextEl.addEventListener('change', () => renderSpaceChannelTree());
toggleExcludedEl.addEventListener('change', () => renderSpaceChannelTree());

connectLivePort();
void refreshAll();
