// Options ページ用の FiltersFileSchema フォーム状態管理ヘルパー（純粋ロジック）

import {
  createDefaultFiltersFileSchema,
  sanitizeFiltersFileSchema,
  type FiltersFileSchema,
  type ForwardReason,
  type RawIdEntry,
} from '@orca-social-bridge/core';

export interface NormalizedIdEntry {
  id: string;
  label: string | null;
}

export type IdListKey =
  | 'mentions.allowedGuilds'
  | 'exclude.guildIds'
  | 'allowedChannels'
  | 'exclude.channelIds'
  | 'dm.excludeChannelIds'
  | 'mentions.roles.excludeRoleIds'
  | 'mentions.roles.noPeerCancelRoleIds'
  | 'exclude.authorIds'
  | 'bots.allowAuthorIds'
  | 'selfUserIds';

export function normalizeEntry(entry: RawIdEntry): NormalizedIdEntry {
  if (typeof entry === 'string') {
    return { id: entry, label: null };
  }
  return {
    id: entry.id,
    label: typeof entry.label === 'string' && entry.label.trim().length > 0 ? entry.label.trim() : null,
  };
}

export function toRawIdEntry(id: string, label?: string | null): RawIdEntry {
  const trimmedId = id.trim();
  const trimmedLabel = typeof label === 'string' ? label.trim() : '';
  return trimmedLabel.length > 0 ? { id: trimmedId, label: trimmedLabel } : trimmedId;
}

/**
 * daemon から取得した部分的な FiltersFileSchema を、全フォーム項目が揃った draft へ展開する。
 * `{ id, label }` 配列はそのまま維持する。
 */
export function buildFullDraftFromRaw(raw?: FiltersFileSchema | null): FiltersFileSchema {
  const defaults = createDefaultFiltersFileSchema();
  if (!raw) return defaults;

  return {
    version: 1,
    ...(typeof raw.description === 'string' && raw.description.trim().length > 0
      ? { description: raw.description.trim() }
      : {}),
    dm: {
      enabled: raw.dm?.enabled ?? defaults.dm!.enabled,
      includeGroupDms: raw.dm?.includeGroupDms ?? defaults.dm!.includeGroupDms,
      excludeChannelIds: [...(raw.dm?.excludeChannelIds ?? [])],
    },
    mentions: {
      enabled: raw.mentions?.enabled ?? defaults.mentions!.enabled,
      guildMode: raw.mentions?.guildMode ?? defaults.mentions!.guildMode,
      includeReplies: raw.mentions?.includeReplies ?? defaults.mentions!.includeReplies,
      includeEveryone: raw.mentions?.includeEveryone ?? defaults.mentions!.includeEveryone,
      allowedGuilds: [...(raw.mentions?.allowedGuilds ?? [])],
      roles: {
        enabled: raw.mentions?.roles?.enabled ?? defaults.mentions!.roles!.enabled,
        peerCancelEnabled:
          raw.mentions?.roles?.peerCancelEnabled ?? defaults.mentions!.roles!.peerCancelEnabled,
        excludeRoleIds: [...(raw.mentions?.roles?.excludeRoleIds ?? [])],
        noPeerCancelRoleIds: [...(raw.mentions?.roles?.noPeerCancelRoleIds ?? [])],
      },
    },
    allowedChannels: [...(raw.allowedChannels ?? [])],
    exclude: {
      guildIds: [...(raw.exclude?.guildIds ?? [])],
      channelIds: [...(raw.exclude?.channelIds ?? [])],
      authorIds: [...(raw.exclude?.authorIds ?? [])],
    },
    bots: {
      ignore: raw.bots?.ignore ?? defaults.bots!.ignore,
      allowAuthorIds: [...(raw.bots?.allowAuthorIds ?? [])],
    },
    selfUserIds: [...(raw.selfUserIds ?? [])],
    timing: {
      unrepliedDelayMs: raw.timing?.unrepliedDelayMs ?? defaults.timing!.unrepliedDelayMs,
      maxWaitMs: raw.timing?.maxWaitMs ?? defaults.timing!.maxWaitMs,
      pendingMaxAgeMs: raw.timing?.pendingMaxAgeMs ?? defaults.timing!.pendingMaxAgeMs,
      startupGraceMs: raw.timing?.startupGraceMs ?? defaults.timing!.startupGraceMs,
      reactionCancelScope: raw.timing?.reactionCancelScope ?? defaults.timing!.reactionCancelScope,
      overrides: {
        byReason: { ...(raw.timing?.overrides?.byReason ?? {}) },
        byGuildId: { ...(raw.timing?.overrides?.byGuildId ?? {}) },
        byChannelId: { ...(raw.timing?.overrides?.byChannelId ?? {}) },
      },
    },
  };
}

export function getIdList(draft: FiltersFileSchema, key: IdListKey): RawIdEntry[] {
  switch (key) {
    case 'mentions.allowedGuilds':
      return draft.mentions?.allowedGuilds ?? [];
    case 'exclude.guildIds':
      return draft.exclude?.guildIds ?? [];
    case 'allowedChannels':
      return draft.allowedChannels ?? [];
    case 'exclude.channelIds':
      return draft.exclude?.channelIds ?? [];
    case 'dm.excludeChannelIds':
      return draft.dm?.excludeChannelIds ?? [];
    case 'mentions.roles.excludeRoleIds':
      return draft.mentions?.roles?.excludeRoleIds ?? [];
    case 'mentions.roles.noPeerCancelRoleIds':
      return draft.mentions?.roles?.noPeerCancelRoleIds ?? [];
    case 'exclude.authorIds':
      return draft.exclude?.authorIds ?? [];
    case 'bots.allowAuthorIds':
      return draft.bots?.allowAuthorIds ?? [];
    case 'selfUserIds':
      return draft.selfUserIds ?? [];
  }
}

export function setIdList(draft: FiltersFileSchema, key: IdListKey, list: RawIdEntry[]): void {
  switch (key) {
    case 'mentions.allowedGuilds':
      draft.mentions = draft.mentions ?? {};
      draft.mentions.allowedGuilds = list;
      break;
    case 'exclude.guildIds':
      draft.exclude = draft.exclude ?? {};
      draft.exclude.guildIds = list;
      break;
    case 'allowedChannels':
      draft.allowedChannels = list;
      break;
    case 'exclude.channelIds':
      draft.exclude = draft.exclude ?? {};
      draft.exclude.channelIds = list;
      break;
    case 'dm.excludeChannelIds':
      draft.dm = draft.dm ?? {};
      draft.dm.excludeChannelIds = list;
      break;
    case 'mentions.roles.excludeRoleIds':
      draft.mentions = draft.mentions ?? {};
      draft.mentions.roles = draft.mentions.roles ?? {};
      draft.mentions.roles.excludeRoleIds = list;
      break;
    case 'mentions.roles.noPeerCancelRoleIds':
      draft.mentions = draft.mentions ?? {};
      draft.mentions.roles = draft.mentions.roles ?? {};
      draft.mentions.roles.noPeerCancelRoleIds = list;
      break;
    case 'exclude.authorIds':
      draft.exclude = draft.exclude ?? {};
      draft.exclude.authorIds = list;
      break;
    case 'bots.allowAuthorIds':
      draft.bots = draft.bots ?? {};
      draft.bots.allowAuthorIds = list;
      break;
    case 'selfUserIds':
      draft.selfUserIds = list;
      break;
  }
}

export function hasIdInList(draft: FiltersFileSchema, key: IdListKey, id: string): boolean {
  return getIdList(draft, key).some((entry) => normalizeEntry(entry).id === id);
}

export function addIdToList(
  draft: FiltersFileSchema,
  key: IdListKey,
  id: string,
  label?: string | null,
): boolean {
  const trimmed = id.trim();
  if (!trimmed) return false;
  const current = [...getIdList(draft, key)];
  const existingIdx = current.findIndex((entry) => normalizeEntry(entry).id === trimmed);
  const nextEntry = toRawIdEntry(trimmed, label);
  if (existingIdx >= 0) {
    const existing = normalizeEntry(current[existingIdx]!);
    if (!existing.label && typeof nextEntry !== 'string') {
      current[existingIdx] = nextEntry;
      setIdList(draft, key, current);
      return true;
    }
    return false;
  }
  current.push(nextEntry);
  setIdList(draft, key, current);
  return true;
}

export function removeIdFromList(draft: FiltersFileSchema, key: IdListKey, id: string): boolean {
  const current = getIdList(draft, key);
  const next = current.filter((entry) => normalizeEntry(entry).id !== id);
  if (next.length === current.length) return false;
  setIdList(draft, key, next);
  return true;
}

export function toggleIdInList(
  draft: FiltersFileSchema,
  key: IdListKey,
  id: string,
  label?: string | null,
): boolean {
  if (hasIdInList(draft, key, id)) {
    removeIdFromList(draft, key, id);
    return false;
  }
  addIdToList(draft, key, id, label);
  return true;
}

export function exportCleanFiltersSchema(draft: FiltersFileSchema): FiltersFileSchema {
  return sanitizeFiltersFileSchema(draft);
}

export const OVERRIDE_REASONS: Array<{ value: ForwardReason; label: string }> = [
  { value: 'dm', label: 'DM (dm)' },
  { value: 'mention', label: '個人メンション・返信 (mention)' },
  { value: 'role_mention', label: 'ロールメンション (role_mention)' },
  { value: 'allowed_channel', label: '常時許可チャンネル (allowed_channel)' },
];
