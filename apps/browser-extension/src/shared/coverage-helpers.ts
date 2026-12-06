// カバレッジ可視化 UI・Service Worker 共通の純粋ヘルパー（XSS 安全・厳格 URL 検証）

import type {
  ChannelCoverageReport,
  ChannelCoverageStatus,
  CoverageChannelItem,
  CoverageGap,
  CoverageIntervalRecord,
  CoverageSummaryResult,
  SpaceCoverageResult,
} from '@orca-social-bridge/core';

export type UnwrappedBridgeResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Service Worker が返す `{ ...BridgeApiResult<T>, ...Envelope }` 形式の応答から
 * 安全に `.data` ペイロードを取り出す。失敗・欠損時は明示的なエラー文字列を返す。
 */
export function unwrapBridgeResponse<T>(
  res: unknown,
  options?: {
    fallbackError?: string;
    validate?: (data: unknown) => data is T;
  },
): UnwrappedBridgeResponse<T> {
  const fallbackError =
    options?.fallbackError ??
    'カバレッジ情報の取得に失敗しました。設定画面でローカルブリッジ接続を確認してください。';

  if (!isPlainObject(res)) {
    return { ok: false, error: fallbackError };
  }

  if (res.ok !== true) {
    const errMsg = typeof res.error === 'string' && res.error.trim().length > 0 ? res.error : fallbackError;
    return { ok: false, error: errMsg };
  }

  const payload = res.data;
  if (!isPlainObject(payload)) {
    return { ok: false, error: fallbackError };
  }

  if (payload.ok === false) {
    const errMsg =
      typeof payload.error === 'string' && payload.error.trim().length > 0 ? payload.error : fallbackError;
    return { ok: false, error: errMsg };
  }

  if (options?.validate && !options.validate(payload)) {
    return { ok: false, error: fallbackError };
  }

  return { ok: true, data: payload as unknown as T };
}

export function isCoverageSummaryResult(data: unknown): data is CoverageSummaryResult {
  if (!isPlainObject(data)) return false;
  if (!isPlainObject(data.totals) || !Array.isArray(data.spaces)) return false;
  return (
    typeof data.totals.spaceCount === 'number' &&
    typeof data.totals.targetChannels === 'number' &&
    typeof data.totals.totalMessages === 'number'
  );
}

export function isSpaceCoverageResult(data: unknown): data is SpaceCoverageResult {
  if (!isPlainObject(data)) return false;
  if (typeof data.spaceId !== 'string') return false;
  if (!isPlainObject(data.summary)) return false;
  if (!Array.isArray(data.categories) || !Array.isArray(data.channels)) return false;
  return typeof data.summary.targetChannels === 'number' && typeof data.summary.totalMessages === 'number';
}

export function isChannelCoverageReport(data: unknown): data is ChannelCoverageReport {
  if (!isPlainObject(data)) return false;
  if (typeof data.conversationKey !== 'string' || data.conversationKey.length === 0) return false;
  return Array.isArray(data.coverageIntervals) && Array.isArray(data.possibleGaps);
}

export function computeCoverageProgress(stats: {
  completeCount: number;
  emptyCount: number;
  targetChannels: number;
  progressRatio: number;
}): { doneCount: number; pct: number } {
  const doneCount = stats.completeCount + stats.emptyCount;
  const pct = stats.targetChannels > 0 ? Math.round(stats.progressRatio * 100) : 0;
  return { doneCount, pct };
}

export interface CoverageGlobalKpiModel {
  doneCount: number;
  pct: number;
  headerSummaryText: string;
  spaceCountText: string;
  targetChannelsText: string;
  completeText: string;
  partialText: string;
  gappedText: string;
  unstartedText: string;
  totalMessagesText: string;
}

export function buildCoverageSummaryKpis(summary: CoverageSummaryResult): CoverageGlobalKpiModel {
  const t = summary.totals;
  const { doneCount, pct } = computeCoverageProgress(t);
  return {
    doneCount,
    pct,
    headerSummaryText: `対象 ${t.targetChannels} チャンネル中 ${doneCount} 件完了 (${pct}%) · 累計 ${t.totalMessages.toLocaleString('ja-JP')} 件`,
    spaceCountText: String(t.spaceCount),
    targetChannelsText: String(t.targetChannels),
    completeText: `${t.completeCount} (${pct}%)`,
    partialText: String(t.partialCount),
    gappedText: String(t.gappedCount),
    unstartedText: String(t.unstartedCount),
    totalMessagesText: t.totalMessages.toLocaleString('ja-JP'),
  };
}

export interface ChannelHudModel {
  displayName: string;
  status: ChannelCoverageStatus;
  isComplete: boolean;
  timelineSegments: TimelineSegment[];
  axisStartText: string;
  statsItems: Array<{ label: string; value: string }>;
  canJumpOldest: boolean;
  canJumpGap: boolean;
  isExcluded: boolean;
  showCacheHint: boolean;
}

export function buildChannelHudModel(
  report: ChannelCoverageReport,
  fallbackChannelId?: string | null,
  nowMs?: number,
): ChannelHudModel {
  const chName = report.channel?.name
    ? `#${report.channel.name}`
    : `チャンネル ${report.channel?.id ?? fallbackChannelId ?? ''}`.trim();
  const guildPrefix = report.guild?.name ? `${report.guild.name} / ` : report.scope === 'dm' ? 'DM / ' : '';
  const status: ChannelCoverageStatus = report.status ?? 'unstarted';
  return {
    displayName: `${guildPrefix}${chName}`,
    status,
    isComplete: status === 'complete',
    timelineSegments: computeCoverageTimelineSegments({
      createdAt: report.createdAt,
      earliestMessageAt: report.earliestMessageAt,
      coverageIntervals: report.coverageIntervals,
      possibleGaps: report.possibleGaps,
      nowMs,
    }),
    axisStartText: `作成: ${formatShortDateTime(report.createdAt)}`,
    statsItems: [
      { label: '保存メッセージ数', value: String(report.messageCount) },
      { label: '先頭到達', value: report.reachedBeginning ? '到達済' : '未到達' },
      { label: '最古取得日時', value: formatShortDateTime(report.earliestMessageAt) },
      { label: '最新取得日時', value: formatShortDateTime(report.latestMessageAt) },
    ],
    canJumpOldest: Boolean(report.oldestJumpUrl),
    canJumpGap: Boolean(report.firstGapJumpUrl),
    isExcluded: report.crawlPolicy === 'excluded',
    showCacheHint: status === 'unstarted',
  };
}

const ALLOWED_DISCORD_WEB_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
]);

const DISCORD_CHANNELS_PATH_PATTERN =
  /^\/channels\/(@me|[A-Za-z0-9_-]{1,64})\/[A-Za-z0-9_-]{1,64}(?:\/[A-Za-z0-9_-]{1,64}(?:\/[A-Za-z0-9_-]{1,64})?)?\/?$/;

/**
 * タブ遷移先 URL が安全な Discord チャンネル／メッセージ URL（https://discord.com/channels/... 等）かを厳格検証する。
 */
export function validateSafeDiscordChannelNavigationUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.port) return null;
    if (!ALLOWED_DISCORD_WEB_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.search || parsed.hash) return null;
    if (!DISCORD_CHANNELS_PATH_PATTERN.test(parsed.pathname)) return null;
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export function formatCoverageStatusLabel(status: ChannelCoverageStatus | undefined): string {
  switch (status) {
    case 'complete':
      return '完了';
    case 'empty':
      return '空';
    case 'gapped':
      return '中抜けあり';
    case 'partial':
      return '遡り中';
    case 'excluded':
      return '対象外';
    case 'unstarted':
    default:
      return '未着手';
  }
}

export function formatChannelTypeLabel(channelType: number | null | undefined): string {
  switch (channelType) {
    case 0:
      return 'テキスト';
    case 1:
      return 'DM';
    case 2:
      return 'ボイス';
    case 3:
      return 'グループDM';
    case 4:
      return 'カテゴリ';
    case 5:
      return 'アナウンス';
    case 10:
    case 11:
      return '公開スレッド';
    case 12:
      return '非公開スレッド';
    case 13:
      return 'ステージ';
    case 14:
      return 'ディレクトリ';
    case 15:
      return 'フォーラム';
    case 16:
      return 'メディア';
    default:
      return 'チャンネル';
  }
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('ja-JP', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

export interface TimelineSegment {
  kind: 'captured' | 'gap';
  leftPct: number;
  widthPct: number;
  title: string;
}

const GAP_HIGHLIGHT_REASONS = new Set<CoverageGap['reason']>([
  'between_intervals',
  'decode_gap',
  'ws_offline',
  'behind_remote_head',
]);

/**
 * チャンネル作成日〜現在時刻の軸上で取得済区間・欠損区間のパーセントセグメントを計算する。
 */
export function computeCoverageTimelineSegments(opts: {
  createdAt: string | null | undefined;
  earliestMessageAt: string | null | undefined;
  coverageIntervals: readonly CoverageIntervalRecord[];
  possibleGaps: readonly CoverageGap[];
  nowMs?: number;
}): TimelineSegment[] {
  const nowMs = opts.nowMs ?? Date.now();
  const parsedCreated = opts.createdAt ? Date.parse(opts.createdAt) : Number.NaN;
  const parsedEarliest = opts.earliestMessageAt ? Date.parse(opts.earliestMessageAt) : Number.NaN;

  let originMs = Number.isFinite(parsedCreated)
    ? parsedCreated
    : Number.isFinite(parsedEarliest)
      ? parsedEarliest
      : nowMs - 86_400_000;

  for (const iv of opts.coverageIntervals) {
    const st = iv.startTimestamp ? Date.parse(iv.startTimestamp) : Number.NaN;
    if (Number.isFinite(st) && st < originMs) {
      originMs = st;
    }
  }

  const endMs = Math.max(nowMs, originMs + 1000);
  const totalSpan = endMs - originMs;
  if (totalSpan <= 0) return [];

  const clampPct = (ms: number): number => Math.max(0, Math.min(100, ((ms - originMs) / totalSpan) * 100));
  const segments: TimelineSegment[] = [];

  for (const iv of opts.coverageIntervals) {
    const startMs = iv.includesBeginning
      ? originMs
      : iv.startTimestamp
        ? Date.parse(iv.startTimestamp)
        : originMs;
    const ivEndMs = iv.endTimestamp ? Date.parse(iv.endTimestamp) : endMs;
    if (!Number.isFinite(startMs) || !Number.isFinite(ivEndMs)) continue;
    const leftPct = clampPct(startMs);
    const rightPct = clampPct(Math.max(startMs, ivEndMs));
    const widthPct = Math.max(1.2, rightPct - leftPct);
    segments.push({
      kind: 'captured',
      leftPct,
      widthPct: Math.min(100 - leftPct, widthPct),
      title: `取得済: ${iv.includesBeginning ? '先頭' : formatShortDateTime(iv.startTimestamp)} 〜 ${formatShortDateTime(iv.endTimestamp)}`,
    });
  }

  for (const gap of opts.possibleGaps) {
    if (!GAP_HIGHLIGHT_REASONS.has(gap.reason)) continue;
    const startMs = gap.from ? Date.parse(gap.from) : originMs;
    const gapEndMs = gap.to ? Date.parse(gap.to) : endMs;
    if (!Number.isFinite(startMs) || !Number.isFinite(gapEndMs)) continue;
    const leftPct = clampPct(startMs);
    const rightPct = clampPct(Math.max(startMs, gapEndMs));
    const widthPct = Math.max(1.2, rightPct - leftPct);
    segments.push({
      kind: 'gap',
      leftPct,
      widthPct: Math.min(100 - leftPct, widthPct),
      title: `欠損候補 (${gap.reason}): ${formatShortDateTime(gap.from)} 〜 ${formatShortDateTime(gap.to)}`,
    });
  }

  return segments;
}

/**
 * 巡回キュー用に未完了チャンネルを優先順（priority > gapped > partial > unstarted）で並べる。
 */
export function sortCrawlQueueChannels(channels: readonly CoverageChannelItem[]): CoverageChannelItem[] {
  const statusRank = (s: ChannelCoverageStatus): number => {
    if (s === 'gapped') return 0;
    if (s === 'partial') return 1;
    if (s === 'unstarted') return 2;
    return 9;
  };
  return channels
    .filter(
      (ch) =>
        (ch.status === 'gapped' || ch.status === 'partial' || ch.status === 'unstarted') &&
        ch.inferredReadable !== false &&
        !ch.isNonTextChannel,
    )
    .slice()
    .sort((a, b) => {
      const aPri = a.effectivePolicy === 'priority' ? 0 : 1;
      const bPri = b.effectivePolicy === 'priority' ? 0 : 1;
      if (aPri !== bPri) return aPri - bPri;
      const sr = statusRank(a.status) - statusRank(b.status);
      if (sr !== 0) return sr;
      const pa = a.position ?? Number.MAX_SAFE_INTEGER;
      const pb = b.position ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      return a.channelId.localeCompare(b.channelId);
    });
}
