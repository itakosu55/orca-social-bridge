import { z } from 'zod';
import type { RoutingAction, RoutingTable } from './rules.js';

export const BOT_DIRECTORY_CONFIG_KEY = 'orca.bot_directory' as const;
export const WEBHOOK_TARGETS_CONFIG_KEY = 'orca.webhook_targets' as const;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORCA_HOOK_ID_REGEX = /\b(wh_[A-Za-z0-9_-]+)\b/;

export function isValidCanonicalBotId(botId: string): boolean {
  const trimmed = botId.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return false;
  if (trimmed.includes('..')) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function isUuidString(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

/**
 * Extracts an immutable Orca webhook hookId (`wh_...`) from a URL or raw ref
 * without retaining or exposing any secret URL components.
 */
export function extractOrcaHookIdFromUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const match = ORCA_HOOK_ID_REGEX.exec(trimmed);
  return match ? match[1]! : null;
}

export const BotDirectoryStatusSchema = z.enum(['active', 'paused', 'missing_in_orca']);
export type BotDirectoryStatus = z.infer<typeof BotDirectoryStatusSchema>;

export const BotDirectoryEntrySchema = z.object({
  botId: z
    .string()
    .trim()
    .min(1)
    .refine(isValidCanonicalBotId, { message: 'Invalid canonical bot ID' }),
  currentName: z.string().trim().min(1),
  lastKnownName: z.string().trim().min(1),
  folderSlug: z.string().trim().min(1).optional(),
  aliases: z.array(z.string().trim().min(1)).default([]),
  status: BotDirectoryStatusSchema.default('active'),
  updatedAt: z.string().trim().min(1),
});
export type BotDirectoryEntry = z.infer<typeof BotDirectoryEntrySchema>;

export const BotDirectoryConfigSchema = z.object({
  version: z.literal(1),
  bots: z.record(z.string().min(1), BotDirectoryEntrySchema),
});
export type BotDirectoryConfig = z.infer<typeof BotDirectoryConfigSchema>;

export const WebhookTargetBindingSchema = z.object({
  webhookRef: z
    .string()
    .trim()
    .min(1)
    .refine(isValidCanonicalBotId, { message: 'Invalid webhookRef' }),
  botId: z
    .string()
    .trim()
    .min(1)
    .refine(isValidCanonicalBotId, { message: 'Invalid canonical bot ID' }),
  hookId: z.string().trim().min(1).optional(),
  automationId: z.string().trim().min(1).optional(),
  label: z.string().trim().min(1).optional(),
  updatedAt: z.string().trim().min(1),
});
export type WebhookTargetBinding = z.infer<typeof WebhookTargetBindingSchema>;

export const WebhookTargetsConfigSchema = z.object({
  version: z.literal(1),
  targets: z.record(z.string().min(1), WebhookTargetBindingSchema),
});
export type WebhookTargetsConfig = z.infer<typeof WebhookTargetsConfigSchema>;

export type BotDirectoryLike =
  | BotDirectoryConfig
  | Readonly<Record<string, BotDirectoryEntry>>
  | ReadonlyMap<string, BotDirectoryEntry>
  | null
  | undefined;

function toEntries(dir: BotDirectoryLike): BotDirectoryEntry[] {
  if (!dir) return [];
  if (dir instanceof Map) {
    return [...dir.values()];
  }
  if ('version' in dir && 'bots' in dir && dir.bots && typeof dir.bots === 'object') {
    return Object.values(dir.bots);
  }
  return Object.values(dir as Record<string, BotDirectoryEntry>);
}

function getEntryByBotId(dir: BotDirectoryLike, botId: string): BotDirectoryEntry | undefined {
  if (!dir) return undefined;
  if (dir instanceof Map) {
    return dir.get(botId);
  }
  if ('version' in dir && 'bots' in dir && dir.bots && typeof dir.bots === 'object') {
    const map = dir.bots as Record<string, BotDirectoryEntry>;
    return Object.hasOwn(map, botId) ? map[botId] : undefined;
  }
  const map = dir as Record<string, BotDirectoryEntry>;
  return Object.hasOwn(map, botId) ? map[botId] : undefined;
}

export function parseBotDirectoryConfig(input: unknown): BotDirectoryConfig {
  const parsed = BotDirectoryConfigSchema.parse(input);
  const bots: Record<string, BotDirectoryEntry> = {};
  for (const [key, entry] of Object.entries(parsed.bots)) {
    const cleanId = entry.botId.trim();
    if (!cleanId) continue;
    const seenAliases = new Set<string>();
    const aliases: string[] = [];
    for (const rawAlias of entry.aliases) {
      const cleanAlias = rawAlias.trim();
      if (
        cleanAlias &&
        cleanAlias !== entry.currentName &&
        !seenAliases.has(cleanAlias)
      ) {
        seenAliases.add(cleanAlias);
        aliases.push(cleanAlias);
      }
    }
    bots[key === cleanId ? cleanId : cleanId] = {
      ...entry,
      botId: cleanId,
      aliases,
    };
  }
  return { version: 1, bots };
}

export function parseWebhookTargetsConfig(input: unknown): WebhookTargetsConfig {
  const parsed = WebhookTargetsConfigSchema.parse(input);
  const targets: Record<string, WebhookTargetBinding> = {};
  for (const [key, binding] of Object.entries(parsed.targets)) {
    const cleanRef = binding.webhookRef.trim() || key.trim();
    if (!cleanRef) continue;
    targets[cleanRef] = {
      ...binding,
      webhookRef: cleanRef,
      botId: binding.botId.trim(),
    };
  }
  return { version: 1, targets };
}

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Resolves a human-readable display name for a Bot ID from a BotDirectory,
 * falling back to `lastKnownName`, an explicit fallback name, or the raw ID.
 */
export function resolveBotDisplayName(
  botId: string,
  directory?: BotDirectoryLike,
  fallbackName?: string,
): string {
  const clean = (botId ?? '').trim();
  if (!clean) return fallbackName?.trim() || botId;
  const entry = getEntryByBotId(directory, clean);
  if (entry) {
    return entry.currentName || entry.lastKnownName || fallbackName?.trim() || clean;
  }
  return fallbackName?.trim() || clean;
}

/**
 * Resolves an arbitrary Bot identifier (UUID, current display name, historical alias,
 * or folder slug) to its canonical Bot UUID if present in the BotDirectory.
 * Falls back to the trimmed raw identifier if no unambiguous match exists.
 */
export function resolveCanonicalBotId(
  rawIdentifier: string,
  directory?: BotDirectoryLike,
): string {
  const trimmed = rawIdentifier.trim();
  if (!trimmed) return trimmed;

  const direct = getEntryByBotId(directory, trimmed);
  if (direct) {
    return direct.botId;
  }

  const entries = toEntries(directory);
  if (entries.length === 0) {
    return trimmed;
  }

  const byBotId = entries.find((e) => e.botId === trimmed);
  if (byBotId) return byBotId.botId;

  const exactCurrent = entries.filter((e) => e.currentName === trimmed);
  if (exactCurrent.length === 1) return exactCurrent[0]!.botId;

  const exactLastKnown = entries.filter((e) => e.lastKnownName === trimmed);
  if (exactLastKnown.length === 1) return exactLastKnown[0]!.botId;

  const exactAlias = entries.filter((e) => e.aliases.includes(trimmed));
  if (exactAlias.length === 1) return exactAlias[0]!.botId;

  const lower = trimmed.toLowerCase();
  const ciCurrent = entries.filter((e) => e.currentName.toLowerCase() === lower);
  if (ciCurrent.length === 1) return ciCurrent[0]!.botId;

  const ciAlias = entries.filter((e) => e.aliases.some((a) => a.toLowerCase() === lower));
  if (ciAlias.length === 1) return ciAlias[0]!.botId;

  const exactFolder = entries.filter((e) => e.folderSlug === trimmed);
  if (exactFolder.length === 1) return exactFolder[0]!.botId;

  const normalizedSlug = normalizeSlug(trimmed);
  if (normalizedSlug) {
    const slugMatch = entries.filter(
      (e) => e.folderSlug && normalizeSlug(e.folderSlug) === normalizedSlug,
    );
    if (slugMatch.length === 1) return slugMatch[0]!.botId;
  }

  return trimmed;
}

export interface ObservedOrcaBotInput {
  id?: string;
  name: string;
  status?: string;
  folderSlug?: string;
}

/**
 * Merges live/discovered Orca Bot metadata into an existing `BotDirectory` map,
 * automatically preserving previous names in `aliases` when a Bot is renamed.
 */
export function mergeBotDirectoryEntries(
  existing: Readonly<Record<string, BotDirectoryEntry>>,
  observedBots: ReadonlyArray<ObservedOrcaBotInput>,
  nowIso: string,
  options: { markUnseenMissing?: boolean } = {},
): { bots: Record<string, BotDirectoryEntry>; changed: boolean } {
  const next: Record<string, BotDirectoryEntry> = {};
  for (const [id, entry] of Object.entries(existing)) {
    next[id] = {
      ...entry,
      aliases: [...entry.aliases],
    };
  }

  let changed = false;
  const seenIds = new Set<string>();

  for (const obs of observedBots) {
    const botId = obs.id?.trim();
    const cleanName = obs.name.trim();
    if (!botId || !cleanName || !isValidCanonicalBotId(botId)) continue;
    seenIds.add(botId);

    const nextStatus: BotDirectoryStatus =
      obs.status === 'paused' ? 'paused' : 'active';
    const prev = Object.hasOwn(next, botId) ? next[botId] : undefined;
    if (!prev) {
      next[botId] = {
        botId,
        currentName: cleanName,
        lastKnownName: cleanName,
        ...(obs.folderSlug?.trim() ? { folderSlug: obs.folderSlug.trim() } : {}),
        aliases: [],
        status: nextStatus,
        updatedAt: nowIso,
      };
      changed = true;
      continue;
    }

    const aliases = new Set(prev.aliases);
    if (prev.currentName && prev.currentName !== cleanName) {
      aliases.add(prev.currentName);
    }
    if (prev.lastKnownName && prev.lastKnownName !== cleanName) {
      aliases.add(prev.lastKnownName);
    }
    aliases.delete(cleanName);
    const nextAliases = [...aliases];
    const nextFolderSlug = obs.folderSlug?.trim() || prev.folderSlug;

    const entryChanged =
      prev.currentName !== cleanName ||
      prev.lastKnownName !== cleanName ||
      prev.status !== nextStatus ||
      prev.folderSlug !== nextFolderSlug ||
      nextAliases.length !== prev.aliases.length ||
      nextAliases.some((a, i) => a !== prev.aliases[i]);

    if (entryChanged) {
      next[botId] = {
        botId,
        currentName: cleanName,
        lastKnownName: cleanName,
        ...(nextFolderSlug ? { folderSlug: nextFolderSlug } : {}),
        aliases: nextAliases,
        status: nextStatus,
        updatedAt: nowIso,
      };
      changed = true;
    }
  }

  if (options.markUnseenMissing) {
    for (const [botId, entry] of Object.entries(next)) {
      if (!seenIds.has(botId) && entry.status !== 'missing_in_orca') {
        next[botId] = {
          ...entry,
          status: 'missing_in_orca',
          updatedAt: nowIso,
        };
        changed = true;
      }
    }
  }

  return { bots: next, changed };
}

function canonicalizeRoutingAction(
  action: RoutingAction,
  opts: {
    resolveBotId: (botId: string) => string;
    resolveWebhookRef?: (webhookRef: string, resolvedBotId: string) => string;
  },
): { action: RoutingAction; changed: boolean } {
  if (action.type !== 'deliver') {
    return { action, changed: false };
  }
  const nextTargetBotId = opts.resolveBotId(action.targetBotId);
  const nextWebhookRef = opts.resolveWebhookRef
    ? opts.resolveWebhookRef(action.webhookRef, nextTargetBotId)
    : action.webhookRef;
  if (nextTargetBotId === action.targetBotId && nextWebhookRef === action.webhookRef) {
    return { action, changed: false };
  }
  return {
    action: {
      ...action,
      targetBotId: nextTargetBotId,
      webhookRef: nextWebhookRef,
    },
    changed: true,
  };
}

/**
 * Rewrites legacy Bot display names / aliases inside a RoutingTable to canonical Bot IDs
 * (and optionally updates webhookRefs).
 */
export function canonicalizeRoutingTable(
  table: RoutingTable,
  opts: {
    resolveBotId: (botId: string) => string;
    resolveWebhookRef?: (webhookRef: string, resolvedBotId: string) => string;
  },
): { table: RoutingTable; changed: boolean } {
  let changed = false;

  const defaultRes = canonicalizeRoutingAction(table.defaultAction, opts);
  if (defaultRes.changed) changed = true;

  const rules = table.rules.map((rule) => {
    const actionRes = canonicalizeRoutingAction(rule.action, opts);
    if (actionRes.changed) {
      changed = true;
      return { ...rule, action: actionRes.action };
    }
    return rule;
  });

  if (!changed) {
    return { table, changed: false };
  }
  return {
    table: {
      ...table,
      defaultAction: defaultRes.action,
      rules,
    },
    changed: true,
  };
}
