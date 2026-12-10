import { resolveBotDisplayName, type BotDirectoryEntry } from '@orca-social-bridge/domain';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 ? `${min}m ${remSec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

export function formatRelativeAge(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '—';
  const diffMs = Math.max(0, nowMs - ts);
  if (diffMs < 5000) return 'just now';
  return `${formatDurationMs(diffMs)} ago`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDateTimeLocal(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ja-JP', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function mergeBotDirectories(
  ...maps: Array<Record<string, BotDirectoryEntry> | undefined | null>
): Record<string, BotDirectoryEntry> {
  const merged: Record<string, BotDirectoryEntry> = {};
  for (const map of maps) {
    if (!map) continue;
    for (const [id, entry] of Object.entries(map)) {
      if (entry && entry.botId) {
        merged[id] = entry;
      }
    }
  }
  return merged;
}

export function formatBotLabel(
  botId: string | null | undefined,
  directory?: Record<string, BotDirectoryEntry> | null,
  fallbackName?: string,
): string {
  if (!botId) return fallbackName ?? '—';
  return resolveBotDisplayName(botId, directory, fallbackName);
}

export function formatShortBotId(botId: string): string {
  const trimmed = botId.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed)) {
    return trimmed.slice(0, 8);
  }
  return trimmed;
}
