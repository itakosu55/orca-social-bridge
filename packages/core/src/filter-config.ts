// filters.local.json のパース・バリデーション・既定値/環境変数マージ（fs 非依存の純粋ロジック）

import {
  DEFAULT_FILTER_CONFIG,
  DEFAULT_TIMING_CONFIG,
  type FilterConfig,
  type MentionGuildMode,
  type ReactionCancelScope,
  type TimingConfig,
  type TimingOverridesConfig,
} from './filter.js';
import type { ForwardReason } from './schema.js';

export type RawIdEntry = string | { id: string; label?: string };

export interface FiltersFileSchema {
  version?: number;
  description?: string;
  dm?: {
    enabled?: boolean;
    includeGroupDms?: boolean;
    excludeChannelIds?: RawIdEntry[];
  };
  mentions?: {
    enabled?: boolean;
    guildMode?: MentionGuildMode;
    includeReplies?: boolean;
    includeEveryone?: boolean;
    allowedGuilds?: RawIdEntry[];
    roles?: {
      enabled?: boolean;
      peerCancelEnabled?: boolean;
      excludeRoleIds?: RawIdEntry[];
      noPeerCancelRoleIds?: RawIdEntry[];
    };
  };
  allowedChannels?: RawIdEntry[];
  exclude?: {
    guildIds?: RawIdEntry[];
    channelIds?: RawIdEntry[];
    authorIds?: RawIdEntry[];
  };
  bots?: {
    ignore?: boolean;
    allowAuthorIds?: RawIdEntry[];
  };
  selfUserIds?: RawIdEntry[];
  attachments?: {
    autoDownload?: boolean;
    maxBytes?: number;
    retentionDays?: number;
    maxTotalBytes?: number;
  };
  timing?: {
    unrepliedDelayMs?: number;
    maxWaitMs?: number;
    pendingMaxAgeMs?: number;
    startupGraceMs?: number;
    reactionCancelScope?: ReactionCancelScope;
    deliverHandled?: boolean;
    overrides?: {
      byReason?: Partial<Record<ForwardReason, number>>;
      byGuildId?: Record<string, number>;
      byChannelId?: Record<string, number>;
    };
  };
}

export interface AttachmentSettingsConfig {
  autoDownload?: boolean;
  maxBytes?: number;
  retentionDays?: number;
  maxTotalBytes?: number;
}

export interface ParsedFiltersFile {
  filter: Partial<FilterConfig>;
  timing: Partial<TimingConfig>;
  attachments?: AttachmentSettingsConfig;
}

const VALID_GUILD_MODES = new Set<MentionGuildMode>(['allowlist', 'all']);
const VALID_CANCEL_SCOPES = new Set<ReactionCancelScope>([
  'up_to_message',
  'message_only',
  'conversation',
]);
const VALID_REASONS = new Set<ForwardReason>(['dm', 'mention', 'role_mention', 'allowed_channel']);

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} は JSON オブジェクトである必要があります`);
  }
  return value as Record<string, unknown>;
}

function parseOptionalBool(value: unknown, label: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw new Error(`${label} は真偽値（boolean）で指定してください`);
  }
  return value;
}

function parseOptionalNonNegInt(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${label} は 0 以上の整数で指定してください`);
  }
  return value;
}

/**
 * 文字列（`"123"`）または `{ "id": "123", "label": "..." }` 形式の配列から `{ id, label }` を保持しつつ正規化する。
 */
export function normalizeRawIdEntryList(raw: unknown, fieldName: string): RawIdEntry[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`${fieldName} は配列で指定してください`);
  }
  const indexById = new Map<string, number>();
  const result: RawIdEntry[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    let idVal: string;
    let labelVal: string | undefined;
    if (typeof item === 'string') {
      idVal = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      if (typeof obj.id !== 'string') {
        throw new Error(`${fieldName}[${i}].id は文字列で指定してください`);
      }
      if (obj.label !== undefined && typeof obj.label !== 'string') {
        throw new Error(`${fieldName}[${i}].label は文字列で指定してください`);
      }
      idVal = obj.id.trim();
      const trimmedLabel = typeof obj.label === 'string' ? obj.label.trim() : '';
      if (trimmedLabel.length > 0) {
        labelVal = trimmedLabel;
      }
    } else {
      throw new Error(`${fieldName}[${i}] は文字列または { "id": "..." } オブジェクトで指定してください`);
    }
    if (!idVal) {
      throw new Error(`${fieldName}[${i}] の ID が空です`);
    }
    const entry: RawIdEntry = labelVal ? { id: idVal, label: labelVal } : idVal;
    const existingIdx = indexById.get(idVal);
    if (existingIdx === undefined) {
      indexById.set(idVal, result.length);
      result.push(entry);
    } else if (labelVal && typeof result[existingIdx] === 'string') {
      result[existingIdx] = entry;
    }
  }
  return result;
}

/**
 * 文字列（`"123"`）または `{ "id": "123", "label": "..." }` 形式の配列から ID 文字列配列を正規化する。
 */
export function parseIdEntryList(raw: unknown, fieldName: string): string[] | undefined {
  const entries = normalizeRawIdEntryList(raw, fieldName);
  if (!entries) return undefined;
  return entries.map((item) => (typeof item === 'string' ? item : item.id));
}

function parseDelayMap(raw: unknown, fieldName: string, allowedKeys?: Set<string>): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  const obj = assertPlainObject(raw, fieldName);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = k.trim();
    if (!key) continue;
    if (allowedKeys && !allowedKeys.has(key)) {
      throw new Error(`${fieldName} に未対応のキーが含まれています: ${key}`);
    }
    const ms = parseOptionalNonNegInt(v, `${fieldName}.${key}`);
    if (ms !== undefined) {
      out[key] = ms;
    }
  }
  return out;
}

/**
 * パース済みオブジェクトからフィルタ設定およびタイミング設定を厳密に検証・抽出する。
 */
export function parseFiltersObject(raw: unknown): ParsedFiltersFile {
  const root = assertPlainObject(raw, 'filters 設定');
  if (root.version !== undefined && root.version !== 1) {
    throw new Error(`未対応の filters 設定 version です: ${String(root.version)}`);
  }

  const filter: Partial<FilterConfig> = {};
  const timing: Partial<TimingConfig> = {};

  if (root.dm !== undefined) {
    const dm = assertPlainObject(root.dm, 'dm');
    const enabled = parseOptionalBool(dm.enabled, 'dm.enabled');
    if (enabled !== undefined) filter.includeDms = enabled;
    const includeGroupDms = parseOptionalBool(dm.includeGroupDms, 'dm.includeGroupDms');
    if (includeGroupDms !== undefined) filter.includeGroupDms = includeGroupDms;
    const excludeChannelIds = parseIdEntryList(dm.excludeChannelIds, 'dm.excludeChannelIds');
    if (excludeChannelIds !== undefined) filter.dmExcludeChannelIds = excludeChannelIds;
  }

  if (root.mentions !== undefined) {
    const mentions = assertPlainObject(root.mentions, 'mentions');
    const enabled = parseOptionalBool(mentions.enabled, 'mentions.enabled');
    if (enabled !== undefined) filter.includeMentions = enabled;
    if (mentions.guildMode !== undefined) {
      if (typeof mentions.guildMode !== 'string' || !VALID_GUILD_MODES.has(mentions.guildMode as MentionGuildMode)) {
        throw new Error(`mentions.guildMode は 'allowlist' または 'all' で指定してください`);
      }
      filter.mentionGuildMode = mentions.guildMode as MentionGuildMode;
    }
    const includeReplies = parseOptionalBool(mentions.includeReplies, 'mentions.includeReplies');
    if (includeReplies !== undefined) filter.includeMentionReplies = includeReplies;
    const includeEveryone = parseOptionalBool(mentions.includeEveryone, 'mentions.includeEveryone');
    if (includeEveryone !== undefined) filter.includeEveryoneMentions = includeEveryone;
    const allowedGuilds = parseIdEntryList(mentions.allowedGuilds, 'mentions.allowedGuilds');
    if (allowedGuilds !== undefined) filter.allowedGuildIds = allowedGuilds;

    if (mentions.roles !== undefined) {
      const roles = assertPlainObject(mentions.roles, 'mentions.roles');
      const roleEnabled = parseOptionalBool(roles.enabled, 'mentions.roles.enabled');
      if (roleEnabled !== undefined) filter.includeRoleMentions = roleEnabled;
      const peerCancelEnabled = parseOptionalBool(
        roles.peerCancelEnabled,
        'mentions.roles.peerCancelEnabled',
      );
      if (peerCancelEnabled !== undefined) filter.roleMentionPeerCancel = peerCancelEnabled;
      const excludeRoleIds = parseIdEntryList(roles.excludeRoleIds, 'mentions.roles.excludeRoleIds');
      if (excludeRoleIds !== undefined) filter.excludeRoleIds = excludeRoleIds;
      const noPeerCancelRoleIds = parseIdEntryList(
        roles.noPeerCancelRoleIds,
        'mentions.roles.noPeerCancelRoleIds',
      );
      if (noPeerCancelRoleIds !== undefined) filter.noPeerCancelRoleIds = noPeerCancelRoleIds;
    }
  }

  const allowedChannels = parseIdEntryList(root.allowedChannels, 'allowedChannels');
  if (allowedChannels !== undefined) filter.allowedChannelIds = allowedChannels;

  if (root.exclude !== undefined) {
    const exc = assertPlainObject(root.exclude, 'exclude');
    const guildIds = parseIdEntryList(exc.guildIds, 'exclude.guildIds');
    if (guildIds !== undefined) filter.excludeGuildIds = guildIds;
    const channelIds = parseIdEntryList(exc.channelIds, 'exclude.channelIds');
    if (channelIds !== undefined) filter.excludeChannelIds = channelIds;
    const authorIds = parseIdEntryList(exc.authorIds, 'exclude.authorIds');
    if (authorIds !== undefined) filter.excludeAuthorIds = authorIds;
  }

  if (root.bots !== undefined) {
    const bots = assertPlainObject(root.bots, 'bots');
    const ignore = parseOptionalBool(bots.ignore, 'bots.ignore');
    if (ignore !== undefined) filter.ignoreBots = ignore;
    const allowAuthorIds = parseIdEntryList(bots.allowAuthorIds, 'bots.allowAuthorIds');
    if (allowAuthorIds !== undefined) filter.allowedBotAuthorIds = allowAuthorIds;
  }

  const selfUserIds = parseIdEntryList(root.selfUserIds, 'selfUserIds');
  if (selfUserIds !== undefined) filter.selfUserIds = selfUserIds;

  let attachments: AttachmentSettingsConfig | undefined;
  if (root.attachments !== undefined) {
    const att = assertPlainObject(root.attachments, 'attachments');
    attachments = {};
    const autoDownload = parseOptionalBool(att.autoDownload, 'attachments.autoDownload');
    if (autoDownload !== undefined) attachments.autoDownload = autoDownload;
    const maxBytes = parseOptionalNonNegInt(att.maxBytes, 'attachments.maxBytes');
    if (maxBytes !== undefined) attachments.maxBytes = maxBytes;
    const retentionDays = parseOptionalNonNegInt(att.retentionDays, 'attachments.retentionDays');
    if (retentionDays !== undefined) attachments.retentionDays = retentionDays;
    const maxTotalBytes = parseOptionalNonNegInt(att.maxTotalBytes, 'attachments.maxTotalBytes');
    if (maxTotalBytes !== undefined) attachments.maxTotalBytes = maxTotalBytes;
  }

  if (root.timing !== undefined) {
    const t = assertPlainObject(root.timing, 'timing');
    const unrepliedDelayMs = parseOptionalNonNegInt(t.unrepliedDelayMs, 'timing.unrepliedDelayMs');
    if (unrepliedDelayMs !== undefined) timing.unrepliedDelayMs = unrepliedDelayMs;
    const maxWaitMs = parseOptionalNonNegInt(t.maxWaitMs, 'timing.maxWaitMs');
    if (maxWaitMs !== undefined) timing.maxWaitMs = maxWaitMs;
    const pendingMaxAgeMs = parseOptionalNonNegInt(t.pendingMaxAgeMs, 'timing.pendingMaxAgeMs');
    if (pendingMaxAgeMs !== undefined) timing.pendingMaxAgeMs = pendingMaxAgeMs;
    const startupGraceMs = parseOptionalNonNegInt(t.startupGraceMs, 'timing.startupGraceMs');
    if (startupGraceMs !== undefined) timing.startupGraceMs = startupGraceMs;
    const deliverHandled = parseOptionalBool(t.deliverHandled, 'timing.deliverHandled');
    if (deliverHandled !== undefined) timing.deliverHandled = deliverHandled;

    if (t.reactionCancelScope !== undefined) {
      if (
        typeof t.reactionCancelScope !== 'string' ||
        !VALID_CANCEL_SCOPES.has(t.reactionCancelScope as ReactionCancelScope)
      ) {
        throw new Error(
          `timing.reactionCancelScope は 'up_to_message' / 'message_only' / 'conversation' のいずれかを指定してください`,
        );
      }
      timing.reactionCancelScope = t.reactionCancelScope as ReactionCancelScope;
    }

    if (t.overrides !== undefined) {
      const ov = assertPlainObject(t.overrides, 'timing.overrides');
      const overrides: TimingOverridesConfig = {};
      const byReason = parseDelayMap(ov.byReason, 'timing.overrides.byReason', VALID_REASONS);
      if (byReason !== undefined) overrides.byReason = byReason as Partial<Record<ForwardReason, number>>;
      const byGuildId = parseDelayMap(ov.byGuildId, 'timing.overrides.byGuildId');
      if (byGuildId !== undefined) overrides.byGuildId = byGuildId;
      const byChannelId = parseDelayMap(ov.byChannelId, 'timing.overrides.byChannelId');
      if (byChannelId !== undefined) overrides.byChannelId = byChannelId;
      timing.overrides = overrides;
    }
  }

  return { filter, timing, ...(attachments ? { attachments } : {}) };
}

/**
 * filters.local.json の JSON 文字列をパース・検証する。
 */
export function parseFiltersJson(rawJsonText: string): ParsedFiltersFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch (err) {
    throw new Error(`filters 設定の JSON パースに失敗しました: ${(err as Error).message}`);
  }
  return parseFiltersObject(parsed);
}

/**
 * 既定値 < filters.local.json < 明示指定された環境変数 の順で FilterConfig をマージする。
 */
export function mergeFilterConfig(
  fromFile: Partial<FilterConfig> = {},
  fromEnv: Partial<FilterConfig> = {},
): FilterConfig {
  const merged: FilterConfig = { ...DEFAULT_FILTER_CONFIG };
  for (const layer of [fromFile, fromEnv]) {
    for (const [key, val] of Object.entries(layer)) {
      if (val !== undefined) {
        (merged as unknown as Record<string, unknown>)[key] = val;
      }
    }
  }
  return merged;
}

/**
 * 既定値 < filters.local.json < 明示指定された環境変数 の順で TimingConfig をマージする。
 */
export function mergeTimingConfig(
  fromFile: Partial<TimingConfig> = {},
  fromEnv: Partial<TimingConfig> = {},
): TimingConfig {
  return {
    ...DEFAULT_TIMING_CONFIG,
    ...fromFile,
    ...fromEnv,
    overrides: {
      ...(DEFAULT_TIMING_CONFIG.overrides ?? {}),
      ...(fromFile.overrides ?? {}),
      ...(fromEnv.overrides ?? {}),
    },
  };
}

/**
 * 既定値ベースの初期 FiltersFileSchema オブジェクトを生成する。
 */
export function createDefaultFiltersFileSchema(): FiltersFileSchema {
  return {
    version: 1,
    dm: {
      enabled: DEFAULT_FILTER_CONFIG.includeDms,
      includeGroupDms: DEFAULT_FILTER_CONFIG.includeGroupDms,
      excludeChannelIds: [],
    },
    mentions: {
      enabled: DEFAULT_FILTER_CONFIG.includeMentions,
      guildMode: DEFAULT_FILTER_CONFIG.mentionGuildMode,
      includeReplies: DEFAULT_FILTER_CONFIG.includeMentionReplies,
      includeEveryone: DEFAULT_FILTER_CONFIG.includeEveryoneMentions,
      allowedGuilds: [],
      roles: {
        enabled: DEFAULT_FILTER_CONFIG.includeRoleMentions,
        peerCancelEnabled: DEFAULT_FILTER_CONFIG.roleMentionPeerCancel,
        excludeRoleIds: [],
        noPeerCancelRoleIds: [],
      },
    },
    allowedChannels: [],
    exclude: {
      guildIds: [],
      channelIds: [],
      authorIds: [],
    },
    bots: {
      ignore: DEFAULT_FILTER_CONFIG.ignoreBots,
      allowAuthorIds: [],
    },
    selfUserIds: [],
    timing: {
      unrepliedDelayMs: DEFAULT_TIMING_CONFIG.unrepliedDelayMs,
      maxWaitMs: DEFAULT_TIMING_CONFIG.maxWaitMs,
      pendingMaxAgeMs: DEFAULT_TIMING_CONFIG.pendingMaxAgeMs,
      startupGraceMs: DEFAULT_TIMING_CONFIG.startupGraceMs,
      reactionCancelScope: DEFAULT_TIMING_CONFIG.reactionCancelScope,
      deliverHandled: DEFAULT_TIMING_CONFIG.deliverHandled,
      overrides: {
        byReason: {},
        byGuildId: {},
        byChannelId: {},
      },
    },
  };
}

/**
 * 入力された filters 設定を厳密検証し、`RawIdEntry` の `{ id, label }` を保持しつつ
 * ホワイトリスト形式で正規化した `FiltersFileSchema` を返す。
 */
export function sanitizeFiltersFileSchema(raw: unknown): FiltersFileSchema {
  parseFiltersObject(raw);
  const root = raw as Record<string, unknown>;
  if (root.description !== undefined && typeof root.description !== 'string') {
    throw new Error('description は文字列で指定してください');
  }

  const out: FiltersFileSchema = {
    version: 1,
  };
  if (typeof root.description === 'string' && root.description.trim().length > 0) {
    out.description = root.description.trim();
  }

  if (root.dm !== undefined) {
    const dm = root.dm as Record<string, unknown>;
    const dmOut: NonNullable<FiltersFileSchema['dm']> = {};
    if (dm.enabled !== undefined) dmOut.enabled = dm.enabled as boolean;
    if (dm.includeGroupDms !== undefined) dmOut.includeGroupDms = dm.includeGroupDms as boolean;
    const exc = normalizeRawIdEntryList(dm.excludeChannelIds, 'dm.excludeChannelIds');
    if (exc !== undefined) dmOut.excludeChannelIds = exc;
    out.dm = dmOut;
  }

  if (root.mentions !== undefined) {
    const m = root.mentions as Record<string, unknown>;
    const mOut: NonNullable<FiltersFileSchema['mentions']> = {};
    if (m.enabled !== undefined) mOut.enabled = m.enabled as boolean;
    if (m.guildMode !== undefined) mOut.guildMode = m.guildMode as MentionGuildMode;
    if (m.includeReplies !== undefined) mOut.includeReplies = m.includeReplies as boolean;
    if (m.includeEveryone !== undefined) mOut.includeEveryone = m.includeEveryone as boolean;
    const allowedGuilds = normalizeRawIdEntryList(m.allowedGuilds, 'mentions.allowedGuilds');
    if (allowedGuilds !== undefined) mOut.allowedGuilds = allowedGuilds;
    if (m.roles !== undefined) {
      const r = m.roles as Record<string, unknown>;
      const rOut: NonNullable<NonNullable<FiltersFileSchema['mentions']>['roles']> = {};
      if (r.enabled !== undefined) rOut.enabled = r.enabled as boolean;
      if (r.peerCancelEnabled !== undefined) rOut.peerCancelEnabled = r.peerCancelEnabled as boolean;
      const excludeRoleIds = normalizeRawIdEntryList(r.excludeRoleIds, 'mentions.roles.excludeRoleIds');
      if (excludeRoleIds !== undefined) rOut.excludeRoleIds = excludeRoleIds;
      const noPeerCancelRoleIds = normalizeRawIdEntryList(
        r.noPeerCancelRoleIds,
        'mentions.roles.noPeerCancelRoleIds',
      );
      if (noPeerCancelRoleIds !== undefined) rOut.noPeerCancelRoleIds = noPeerCancelRoleIds;
      mOut.roles = rOut;
    }
    out.mentions = mOut;
  }

  const allowedChannels = normalizeRawIdEntryList(root.allowedChannels, 'allowedChannels');
  if (allowedChannels !== undefined) out.allowedChannels = allowedChannels;

  if (root.exclude !== undefined) {
    const exc = root.exclude as Record<string, unknown>;
    const excOut: NonNullable<FiltersFileSchema['exclude']> = {};
    const guildIds = normalizeRawIdEntryList(exc.guildIds, 'exclude.guildIds');
    if (guildIds !== undefined) excOut.guildIds = guildIds;
    const channelIds = normalizeRawIdEntryList(exc.channelIds, 'exclude.channelIds');
    if (channelIds !== undefined) excOut.channelIds = channelIds;
    const authorIds = normalizeRawIdEntryList(exc.authorIds, 'exclude.authorIds');
    if (authorIds !== undefined) excOut.authorIds = authorIds;
    out.exclude = excOut;
  }

  if (root.bots !== undefined) {
    const b = root.bots as Record<string, unknown>;
    const bOut: NonNullable<FiltersFileSchema['bots']> = {};
    if (b.ignore !== undefined) bOut.ignore = b.ignore as boolean;
    const allowAuthorIds = normalizeRawIdEntryList(b.allowAuthorIds, 'bots.allowAuthorIds');
    if (allowAuthorIds !== undefined) bOut.allowAuthorIds = allowAuthorIds;
    out.bots = bOut;
  }

  const selfUserIds = normalizeRawIdEntryList(root.selfUserIds, 'selfUserIds');
  if (selfUserIds !== undefined) out.selfUserIds = selfUserIds;

  if (root.attachments !== undefined) {
    const att = root.attachments as Record<string, unknown>;
    const attOut: NonNullable<FiltersFileSchema['attachments']> = {};
    if (att.autoDownload !== undefined) attOut.autoDownload = att.autoDownload as boolean;
    if (att.maxBytes !== undefined) attOut.maxBytes = att.maxBytes as number;
    if (att.retentionDays !== undefined) attOut.retentionDays = att.retentionDays as number;
    if (att.maxTotalBytes !== undefined) attOut.maxTotalBytes = att.maxTotalBytes as number;
    out.attachments = attOut;
  }

  if (root.timing !== undefined) {
    const t = root.timing as Record<string, unknown>;
    const tOut: NonNullable<FiltersFileSchema['timing']> = {};
    if (t.unrepliedDelayMs !== undefined) tOut.unrepliedDelayMs = t.unrepliedDelayMs as number;
    if (t.maxWaitMs !== undefined) tOut.maxWaitMs = t.maxWaitMs as number;
    if (t.pendingMaxAgeMs !== undefined) tOut.pendingMaxAgeMs = t.pendingMaxAgeMs as number;
    if (t.startupGraceMs !== undefined) tOut.startupGraceMs = t.startupGraceMs as number;
    if (t.reactionCancelScope !== undefined) tOut.reactionCancelScope = t.reactionCancelScope as ReactionCancelScope;
    if (t.deliverHandled !== undefined) tOut.deliverHandled = t.deliverHandled as boolean;
    if (t.overrides !== undefined) {
      const ov = t.overrides as Record<string, unknown>;
      const ovOut: NonNullable<NonNullable<FiltersFileSchema['timing']>['overrides']> = {};
      const byReason = parseDelayMap(ov.byReason, 'timing.overrides.byReason', VALID_REASONS);
      if (byReason !== undefined) ovOut.byReason = byReason as Partial<Record<ForwardReason, number>>;
      const byGuildId = parseDelayMap(ov.byGuildId, 'timing.overrides.byGuildId');
      if (byGuildId !== undefined) ovOut.byGuildId = byGuildId;
      const byChannelId = parseDelayMap(ov.byChannelId, 'timing.overrides.byChannelId');
      if (byChannelId !== undefined) ovOut.byChannelId = byChannelId;
      tOut.overrides = ovOut;
    }
    out.timing = tOut;
  }

  return out;
}
