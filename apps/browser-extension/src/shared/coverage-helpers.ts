// カバレッジ可視化 UI・Service Worker 共通の純粋ヘルパー（XSS 安全・厳格 URL 検証）

import type {
  ChannelCoverageStatus,
  CoverageChannelItem,
  CoverageGap,
  CoverageIntervalRecord,
} from '@orca-social-bridge/core';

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
