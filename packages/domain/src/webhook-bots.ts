import { z } from 'zod';
import type { WebhookTargetBinding } from './bot-directory.js';
import type { RoutingTable } from './rules.js';

export const WEBHOOK_BOTS_CONFIG_KEY = 'orca.webhook_bots' as const;

export function isValidOptInBotId(botId: string): boolean {
  const trimmed = botId.trim();
  if (trimmed.length === 0 || trimmed.length > 128) return false;
  if (trimmed.includes('..')) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export const WebhookBotOptInConfigSchema = z.object({
  version: z.literal(1),
  optInBotIds: z.array(
    z
      .string()
      .trim()
      .min(1)
      .refine(isValidOptInBotId, { message: 'Invalid opt-in bot ID' }),
  ),
});

export type WebhookBotOptInConfig = z.infer<typeof WebhookBotOptInConfigSchema>;

export interface EffectiveWebhookBotOptIn {
  explicit: boolean;
  optInBotIds: string[];
  optInSet: Set<string>;
}

/**
 * Validates and deduplicates an explicit Webhook bot opt-in configuration.
 */
export function parseWebhookBotOptInConfig(input: unknown): WebhookBotOptInConfig {
  const parsed = WebhookBotOptInConfigSchema.parse(input);
  const seen = new Set<string>();
  const optInBotIds: string[] = [];
  for (const rawId of parsed.optInBotIds) {
    const id = rawId.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      optInBotIds.push(id);
    }
  }
  return {
    version: 1,
    optInBotIds,
  };
}

/**
 * Extracts active delivery targets and `webhookRef -> targetBotId` mappings
 * from a RoutingTable. Disabled rules still contribute fallback webhookRef
 * mappings if no enabled rule claims the ref, without marking their targets active.
 */
export function extractDeliverTargetsFromRoutingTable(table: RoutingTable): {
  ruleTargetBots: Set<string>;
  webhookRefToBot: Map<string, string>;
} {
  const ruleTargetBots = new Set<string>();
  const webhookRefToBot = new Map<string, string>();

  for (const rule of table.rules) {
    if (rule.enabled && rule.action.type === 'deliver') {
      ruleTargetBots.add(rule.action.targetBotId);
      if (!webhookRefToBot.has(rule.action.webhookRef)) {
        webhookRefToBot.set(rule.action.webhookRef, rule.action.targetBotId);
      }
    }
  }

  if (table.defaultAction.type === 'deliver') {
    ruleTargetBots.add(table.defaultAction.targetBotId);
    if (!webhookRefToBot.has(table.defaultAction.webhookRef)) {
      webhookRefToBot.set(table.defaultAction.webhookRef, table.defaultAction.targetBotId);
    }
  }

  for (const rule of table.rules) {
    if (!rule.enabled && rule.action.type === 'deliver') {
      if (!webhookRefToBot.has(rule.action.webhookRef)) {
        webhookRefToBot.set(rule.action.webhookRef, rule.action.targetBotId);
      }
    }
  }

  return { ruleTargetBots, webhookRefToBot };
}

/**
 * Resolves effective opted-in bots.
 * - When `storedConfig` is explicitly present (even with an empty `optInBotIds: []`),
 *   it is treated as the sole source of truth.
 * - When `storedConfig` is null/undefined (legacy/uninitialized), bots with a Vault
 *   webhook URL or referenced by routing rules are automatically inherited.
 */
export function resolveEffectiveWebhookBotOptIn(params: {
  storedConfig?: unknown;
  vaultWebhookBots: Iterable<string>;
  ruleTargetBots: Iterable<string>;
}): EffectiveWebhookBotOptIn {
  if (params.storedConfig !== undefined && params.storedConfig !== null) {
    const parsed = parseWebhookBotOptInConfig(params.storedConfig);
    return {
      explicit: true,
      optInBotIds: parsed.optInBotIds,
      optInSet: new Set(parsed.optInBotIds),
    };
  }

  const inheritedSet = new Set<string>();
  for (const botId of params.vaultWebhookBots) {
    const trimmed = botId.trim();
    if (trimmed && isValidOptInBotId(trimmed)) inheritedSet.add(trimmed);
  }
  for (const botId of params.ruleTargetBots) {
    const trimmed = botId.trim();
    if (trimmed && isValidOptInBotId(trimmed)) inheritedSet.add(trimmed);
  }
  const optInBotIds = [...inheritedSet].sort((a, b) => a.localeCompare(b));
  return {
    explicit: false,
    optInBotIds,
    optInSet: new Set(optInBotIds),
  };
}

/**
 * Collects configured webhook URL and signing secret bot IDs from Vault metadata
 * by correlating `webhook.<ref>.(url|secret)` with `webhookRefToBot`.
 */
export function collectVaultWebhookBots(
  secretMetadata: ReadonlyArray<{ key: string; configured: boolean }>,
  webhookRefToBot: ReadonlyMap<string, string> = new Map(),
  webhookTargets: Readonly<Record<string, WebhookTargetBinding>> = {},
): { vaultWebhookBots: Set<string>; vaultSecretBots: Set<string> } {
  const vaultWebhookBots = new Set<string>();
  const vaultSecretBots = new Set<string>();

  const resolveBot = (ref: string): string =>
    webhookTargets[ref]?.botId ?? webhookRefToBot.get(ref) ?? ref;

  for (const meta of secretMetadata) {
    if (!meta.configured) continue;
    const urlMatch = /^webhook\.(.+)\.url$/.exec(meta.key);
    if (urlMatch) {
      const ref = urlMatch[1]!;
      vaultWebhookBots.add(resolveBot(ref));
      continue;
    }
    const secMatch = /^webhook\.(.+)\.secret$/.exec(meta.key);
    if (secMatch) {
      const ref = secMatch[1]!;
      vaultSecretBots.add(resolveBot(ref));
    }
  }

  return { vaultWebhookBots, vaultSecretBots };
}
