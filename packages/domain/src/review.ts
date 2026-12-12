import { z } from 'zod';
import type { BotDirectoryEntry } from './bot-directory.js';
import type { RoutingTable, RuleNode } from './rules.js';

export const REVIEW_CONFIG_KEY = 'review.config' as const;

export const DEFAULT_GDG_BOT_ID = '362cad72-ac57-42d3-bd53-d01a9f174e80';
export const DEFAULT_OSAKA_UNIV_BOT_ID = '88013dff-a4ab-47d6-868a-5f48c540d483';
export const DEFAULT_INBOX_ROUTER_BOT_ID = 'a27d28ce-5c37-4869-af48-d4c45de0f80d';

export const ReviewPlatformSchema = z.enum(['discord', 'gmail', 'google_chat', 'cle']);
export type ReviewPlatform = z.infer<typeof ReviewPlatformSchema>;

export const ReviewTierSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type ReviewTier = z.infer<typeof ReviewTierSchema>;

export const ReviewBatchStatusSchema = z.enum(['in_progress', 'committed', 'aborted', 'expired']);
export type ReviewBatchStatus = z.infer<typeof ReviewBatchStatusSchema>;

export const ReviewCommitStatusSchema = z.enum([
  'pending',
  'reviewed',
  'skipped',
  'deferred',
  'auto_skipped_tier3',
]);
export type ReviewCommitStatus = z.infer<typeof ReviewCommitStatusSchema>;

export const ReviewCursorStatusSchema = z.enum([
  'reviewed',
  'skipped',
  'auto_skipped_tier3',
  'bootstrapped',
  'reset',
]);
export type ReviewCursorStatus = z.infer<typeof ReviewCursorStatusSchema>;

export const ReviewScheduleWindowSchema = z.object({
  enabled: z.boolean().default(true),
  /** Start minute of day in JST [0..1439], default 210 = 03:30 JST */
  startMinutesJst: z.number().int().min(0).max(1439).default(210),
  /** End minute of day in JST [0..1439], default 390 = 06:30 JST */
  endMinutesJst: z.number().int().min(0).max(1439).default(390),
  /** Optional temporary unlock deadline (ISO-8601) toggled from Web Console */
  temporaryUnlockUntil: z.string().nullable().default(null),
});
export type ReviewScheduleWindow = z.infer<typeof ReviewScheduleWindowSchema>;

export const ReviewBotScopeConfigSchema = z.object({
  role: z.enum(['domain', 'inbox_catchall']).default('domain'),
  platforms: z.array(ReviewPlatformSchema).default(['discord', 'gmail', 'google_chat']),
  discordGuildIds: z.array(z.string().min(1)).default([]),
  googleChatSpaceIds: z.array(z.string().min(1)).default([]),
  gmailLabels: z.array(z.string().min(1)).default([]),
  gmailSenderKeywords: z.array(z.string().min(1)).default([]),
  gmailDomainPatterns: z.array(z.string().min(1)).default([]),
  includeDms: z.boolean().default(false),
  includeCle: z.boolean().default(false),
});
export type ReviewBotScopeConfig = z.infer<typeof ReviewBotScopeConfigSchema>;

export const ReviewConfigSchema = z.object({
  version: z.literal(1).default(1),
  enabled: z.boolean().default(true),
  allowedBotIds: z.array(z.string().min(1)).default([]),
  scheduleWindowJst: ReviewScheduleWindowSchema.default({
    enabled: true,
    startMinutesJst: 210,
    endMinutesJst: 390,
    temporaryUnlockUntil: null,
  }),
  maxTier1InlineMessagesDefault: z.number().int().min(10).max(200).default(80),
  tier2MaxDigestCharsPerConv: z.number().int().min(80).max(1000).default(280),
  tier2MaxPreviewMessages: z.number().int().min(1).max(10).default(4),
  suspiciousBulkSkipThreshold: z.number().int().min(1).max(50).default(3),
  blockSuspiciousBulkSkip: z.boolean().default(true),
  batchTtlMinutes: z.number().int().min(5).max(360).default(60),
  staleAlertHours: z.number().int().min(1).max(168).default(24),
  botScopes: z.record(z.string(), ReviewBotScopeConfigSchema).default({}),
});
export type ReviewConfig = z.infer<typeof ReviewConfigSchema>;

export function parseReviewConfig(input: unknown): ReviewConfig {
  return ReviewConfigSchema.parse(input);
}

function collectRuleContainerMatches(
  node: RuleNode,
  out: { sources: Set<string>; containerIds: Set<string> },
): void {
  if (node.op === 'all' || node.op === 'any') {
    for (const child of node.rules) {
      collectRuleContainerMatches(child, out);
    }
    return;
  }
  if (node.op === 'not') {
    return;
  }
  if (node.field === 'source') {
    if (node.op === 'eq' && typeof node.value === 'string') {
      out.sources.add(node.value);
    } else if (node.op === 'in' && Array.isArray(node.value)) {
      for (const v of node.value) {
        if (typeof v === 'string') out.sources.add(v);
      }
    }
  }
  if (node.field === 'containers.id') {
    if (node.op === 'eq' && typeof node.value === 'string') {
      out.containerIds.add(node.value);
    } else if (node.op === 'in' && Array.isArray(node.value)) {
      for (const v of node.value) {
        if (typeof v === 'string') out.containerIds.add(v);
      }
    }
  }
}

export interface DerivedRoutingScopes {
  discordGuildsByBot: Map<string, Set<string>>;
  googleChatSpacesByBot: Map<string, Set<string>>;
  cleBots: Set<string>;
}

/**
 * Extracts bot -> container ownership hints from the existing Smart Router `routing.table`
 * so daily review scopes reuse the routing SSOT without duplicate configuration.
 */
export function deriveScopesFromRoutingTable(table?: RoutingTable | null): DerivedRoutingScopes {
  const discordGuildsByBot = new Map<string, Set<string>>();
  const googleChatSpacesByBot = new Map<string, Set<string>>();
  const cleBots = new Set<string>();

  if (!table) {
    return { discordGuildsByBot, googleChatSpacesByBot, cleBots };
  }

  for (const rule of table.rules) {
    if (!rule.enabled || rule.action.type !== 'deliver') continue;
    const targetBotId = rule.action.targetBotId;
    const collected = { sources: new Set<string>(), containerIds: new Set<string>() };
    collectRuleContainerMatches(rule.when, collected);

    if (collected.sources.has('discord') && collected.containerIds.size > 0) {
      let set = discordGuildsByBot.get(targetBotId);
      if (!set) {
        set = new Set<string>();
        discordGuildsByBot.set(targetBotId, set);
      }
      for (const id of collected.containerIds) set.add(id);
    }
    if (collected.sources.has('google_chat') && collected.containerIds.size > 0) {
      let set = googleChatSpacesByBot.get(targetBotId);
      if (!set) {
        set = new Set<string>();
        googleChatSpacesByBot.set(targetBotId, set);
      }
      for (const id of collected.containerIds) set.add(id);
    }
    if (collected.sources.has('cle')) {
      cleBots.add(targetBotId);
    }
  }

  return { discordGuildsByBot, googleChatSpacesByBot, cleBots };
}

/**
 * Builds a default ReviewConfig seeded from `routing.table` and `orca.bot_directory`
 * when `review.config` has not yet been customized.
 */
export function buildDefaultReviewConfig(options: {
  routingTable?: RoutingTable | null;
  botDirectory?: Record<string, BotDirectoryEntry>;
} = {}): ReviewConfig {
  const derived = deriveScopesFromRoutingTable(options.routingTable);
  const botDir = options.botDirectory ?? {};
  const botScopes: Record<string, ReviewBotScopeConfig> = {};

  const knownBotIds = new Set<string>([
    ...derived.discordGuildsByBot.keys(),
    ...derived.googleChatSpacesByBot.keys(),
    ...derived.cleBots,
  ]);
  for (const id of Object.keys(botDir)) {
    const name = (botDir[id]?.currentName ?? '').toLowerCase();
    if (
      id === DEFAULT_GDG_BOT_ID ||
      id === DEFAULT_OSAKA_UNIV_BOT_ID ||
      id === DEFAULT_INBOX_ROUTER_BOT_ID ||
      name.includes('gdg') ||
      name.includes('google developer') ||
      name.includes('大阪大学') ||
      name.includes('osaka univ') ||
      name.includes('inbox router')
    ) {
      knownBotIds.add(id);
    }
  }

  if (knownBotIds.size === 0) {
    knownBotIds.add(DEFAULT_GDG_BOT_ID);
    knownBotIds.add(DEFAULT_OSAKA_UNIV_BOT_ID);
    knownBotIds.add(DEFAULT_INBOX_ROUTER_BOT_ID);
  }

  for (const botId of knownBotIds) {
    const entry = botDir[botId];
    const lowerName = (entry?.currentName ?? '').toLowerCase();
    const isInbox =
      botId === DEFAULT_INBOX_ROUTER_BOT_ID ||
      lowerName.includes('inbox router');
    const isGdg =
      botId === DEFAULT_GDG_BOT_ID ||
      lowerName.includes('gdg') ||
      lowerName.includes('google developer');
    const isUniv =
      botId === DEFAULT_OSAKA_UNIV_BOT_ID ||
      derived.cleBots.has(botId) ||
      lowerName.includes('大阪大学') ||
      lowerName.includes('osaka univ');

    if (isInbox) {
      botScopes[botId] = ReviewBotScopeConfigSchema.parse({
        role: 'inbox_catchall',
        platforms: ['discord', 'gmail', 'google_chat'],
        includeDms: true,
        includeCle: false,
      });
    } else if (isGdg) {
      botScopes[botId] = ReviewBotScopeConfigSchema.parse({
        role: 'domain',
        platforms: ['discord', 'gmail', 'google_chat'],
        discordGuildIds: [...(derived.discordGuildsByBot.get(botId) ?? [])].sort(),
        googleChatSpaceIds: [...(derived.googleChatSpacesByBot.get(botId) ?? [])].sort(),
        gmailLabels: ['GDG'],
        gmailSenderKeywords: ['gdg', 'gdgoc', 'gdsc', 'devfest'],
        gmailDomainPatterns: [],
        includeDms: false,
        includeCle: false,
      });
    } else if (isUniv) {
      botScopes[botId] = ReviewBotScopeConfigSchema.parse({
        role: 'domain',
        platforms: ['cle', 'discord', 'gmail'],
        discordGuildIds: [...(derived.discordGuildsByBot.get(botId) ?? ['903561646377664572', '1553936849565655211'])].sort(),
        googleChatSpaceIds: [...(derived.googleChatSpacesByBot.get(botId) ?? [])].sort(),
        gmailLabels: ['OUMail'],
        gmailSenderKeywords: ['koan', 'moodle', 'cle'],
        gmailDomainPatterns: ['osaka-u.ac.jp'],
        includeDms: false,
        includeCle: true,
      });
    } else {
      botScopes[botId] = ReviewBotScopeConfigSchema.parse({
        role: 'domain',
        platforms: ['discord', 'gmail', 'google_chat'],
        discordGuildIds: [...(derived.discordGuildsByBot.get(botId) ?? [])].sort(),
        googleChatSpaceIds: [...(derived.googleChatSpacesByBot.get(botId) ?? [])].sort(),
        includeDms: false,
        includeCle: derived.cleBots.has(botId),
      });
    }
  }

  return ReviewConfigSchema.parse({
    version: 1,
    enabled: true,
    allowedBotIds: [...knownBotIds].sort(),
    botScopes,
  });
}

export function formatMinutesAsHHMM(totalMinutes: number): string {
  const norm = ((Math.floor(totalMinutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(norm / 60)).padStart(2, '0');
  const mm = String(norm % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

export interface ReviewWindowCheckResult {
  allowed: boolean;
  reason: 'window_disabled' | 'temporary_unlock' | 'within_jst_window' | 'outside_jst_window';
  currentJstHHMM: string;
  windowLabel: string;
  temporaryUnlockUntil: string | null;
}

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * Evaluates whether automatic nightly review execution is allowed at `nowMs` in Asia/Tokyo (JST).
 */
export function isWithinReviewWindowJst(
  nowMs: number,
  windowCfg: ReviewScheduleWindow,
): ReviewWindowCheckResult {
  const jstDate = new Date(nowMs + JST_OFFSET_MS);
  const currentMin = jstDate.getUTCHours() * 60 + jstDate.getUTCMinutes();
  const currentJstHHMM = formatMinutesAsHHMM(currentMin);
  const windowLabel = `${formatMinutesAsHHMM(windowCfg.startMinutesJst)}-${formatMinutesAsHHMM(windowCfg.endMinutesJst)} JST`;

  if (!windowCfg.enabled) {
    return {
      allowed: true,
      reason: 'window_disabled',
      currentJstHHMM,
      windowLabel,
      temporaryUnlockUntil: windowCfg.temporaryUnlockUntil ?? null,
    };
  }

  if (windowCfg.temporaryUnlockUntil) {
    const unlockMs = Date.parse(windowCfg.temporaryUnlockUntil);
    if (Number.isFinite(unlockMs) && unlockMs > nowMs) {
      return {
        allowed: true,
        reason: 'temporary_unlock',
        currentJstHHMM,
        windowLabel,
        temporaryUnlockUntil: windowCfg.temporaryUnlockUntil,
      };
    }
  }

  const start = windowCfg.startMinutesJst;
  const end = windowCfg.endMinutesJst;
  const inWindow =
    start <= end
      ? currentMin >= start && currentMin <= end
      : currentMin >= start || currentMin <= end;

  return {
    allowed: inWindow,
    reason: inWindow ? 'within_jst_window' : 'outside_jst_window',
    currentJstHHMM,
    windowLabel,
    temporaryUnlockUntil: windowCfg.temporaryUnlockUntil ?? null,
  };
}

/**
 * Computes the most recent 04:00 JST boundary timestamp (UTC ISO-8601) at or before `nowMs`.
 */
export function computeLatest0400JstIso(nowMs = Date.now()): string {
  const jstNow = new Date(nowMs + JST_OFFSET_MS);
  const y = jstNow.getUTCFullYear();
  const m = jstNow.getUTCMonth();
  const d = jstNow.getUTCDate();
  const today0400UtcMs = Date.UTC(y, m, d, 4, 0, 0, 0) - JST_OFFSET_MS;
  const targetMs = today0400UtcMs <= nowMs ? today0400UtcMs : today0400UtcMs - 86_400_000;
  return new Date(targetMs).toISOString();
}

export interface ReviewMessageCandidate {
  rowid: number;
  messageId: string;
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  isSelf: boolean;
  mentionsSelf: boolean;
  content: string;
  resolvedContent?: string;
  effectiveTs: string;
  capturedAt: string;
  attachmentsCount: number;
  hasLocalAttachment: boolean;
  hasUrl: boolean;
  jumpUrl: string | null;
  signals: string[];
  tags: string[];
  senderAddress?: string;
  senderDomain?: string;
  gmailCategory?: string;
  subject?: string;
}

export interface ReviewConversationInput {
  conversationKey: string;
  platform: string;
  scope: string;
  spaceId: string | null;
  spaceName: string | null;
  channelId: string;
  channelName: string | null;
  spaceCrawlPolicy: 'default' | 'priority' | 'excluded';
  convCrawlPolicy: 'default' | 'priority' | 'excluded';
  messages: ReviewMessageCandidate[];
}

export interface TriageGmailFilterHints {
  allowedLabels?: readonly string[];
  immediateLabels?: readonly string[];
  allowedSenders?: readonly string[];
  immediateSenders?: readonly string[];
  blockedLabels?: readonly string[];
  blockedSenders?: readonly string[];
  blockedDomains?: readonly string[];
  blockedCategories?: readonly string[];
  noReplyPrefixes?: readonly string[];
  ownerEmails?: readonly string[];
}

export interface TriageDiscordFilterHints {
  excludeGuildIds?: readonly string[];
  excludeChannelIds?: readonly string[];
  excludeAuthorIds?: readonly string[];
  dmExcludeChannelIds?: readonly string[];
  ignoreBots?: boolean;
  allowedBotAuthorIds?: readonly string[];
}

export interface TriageClassificationResult {
  tier: ReviewTier;
  reason: string;
}

function isNoReplySenderLocal(email: string | undefined, prefixes: readonly string[]): boolean {
  if (!email) return false;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return false;
  const local = email.slice(0, atIdx).trim().toLowerCase();
  for (const raw of prefixes) {
    const p = raw.trim().toLowerCase().replace(/@+$/, '');
    if (!p) continue;
    if (
      local === p ||
      local.startsWith(`${p}+`) ||
      local.startsWith(`${p}-`) ||
      local.startsWith(`${p}_`) ||
      local.startsWith(`${p}.`)
    ) {
      return true;
    }
  }
  return false;
}

function domainMatches(domain: string | undefined, pattern: string): boolean {
  if (!domain) return false;
  const d = domain.trim().toLowerCase();
  const p = pattern.trim().toLowerCase().replace(/^\*\./, '').replace(/^\.+|\.+$/g, '');
  if (!d || !p) return false;
  return d === p || d.endsWith(`.${p}`);
}

const DEFAULT_NO_REPLY_PREFIXES_LOCAL = [
  'noreply',
  'no-reply',
  'donotreply',
  'do-not-reply',
  'mailer-daemon',
  'notifications',
  'notification',
  'bounce',
  'bounces',
  'postmaster',
];

const DEFAULT_BLOCKED_CATEGORIES_LOCAL = [
  'CATEGORY_PROMOTIONS',
  'CATEGORY_SOCIAL',
  'CATEGORY_FORUMS',
];

/**
 * Deterministic 3-tier classifier reusing existing `crawl_policy`, `discord.filters`,
 * and `gmail.filters` with zero LLM cost.
 */
export function classifyConversationForReview(
  conv: ReviewConversationInput,
  hints: {
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
  } = {},
): TriageClassificationResult {
  if (conv.spaceCrawlPolicy === 'excluded' || conv.convCrawlPolicy === 'excluded') {
    return { tier: 3, reason: 'crawl_policy_excluded' };
  }

  const msgs = conv.messages;
  if (msgs.length === 0) {
    return { tier: 3, reason: 'empty_messages' };
  }

  const df = hints.discordFilter;
  if (conv.platform === 'discord' && df) {
    if (conv.spaceId && df.excludeGuildIds?.includes(conv.spaceId)) {
      return { tier: 3, reason: 'discord_excluded_guild' };
    }
    if (df.excludeChannelIds?.includes(conv.channelId)) {
      return { tier: 3, reason: 'discord_excluded_channel' };
    }
    if (
      (conv.scope === 'dm' || conv.scope === 'group') &&
      df.dmExcludeChannelIds?.includes(conv.channelId)
    ) {
      return { tier: 3, reason: 'discord_excluded_dm' };
    }
    if (
      df.excludeAuthorIds &&
      df.excludeAuthorIds.length > 0 &&
      msgs.every((m) => m.authorId && df.excludeAuthorIds!.includes(m.authorId))
    ) {
      return { tier: 3, reason: 'discord_excluded_author' };
    }
  }

  // Gmail deterministic triage (Honoring Owner Decision #3:
  // CATEGORY_PROMOTIONS/SOCIAL/FORUMS + noReplyPrefixes in CATEGORY_UPDATES => Tier 3;
  // Orca/Inbox, Orca/Urgent, OUMail, CATEGORY_PERSONAL, SENT, human senders => Tier 1 / 2)
  if (conv.platform === 'gmail') {
    const gf = hints.gmailFilter ?? {};
    const allowedLabels = new Set((gf.allowedLabels ?? ['Orca/Inbox']).map((l) => l.toLowerCase()));
    const immediateLabels = new Set((gf.immediateLabels ?? ['Orca/Urgent']).map((l) => l.toLowerCase()));
    const blockedLabels = new Set((gf.blockedLabels ?? ['Orca/Ignore']).map((l) => l.toLowerCase()));
    const allowedSenders = new Set((gf.allowedSenders ?? []).map((s) => s.toLowerCase()));
    const immediateSenders = new Set((gf.immediateSenders ?? []).map((s) => s.toLowerCase()));
    const blockedSenders = new Set((gf.blockedSenders ?? []).map((s) => s.toLowerCase()));
    const blockedDomains = gf.blockedDomains ?? [];
    const blockedCats = new Set(
      (gf.blockedCategories ?? DEFAULT_BLOCKED_CATEGORIES_LOCAL).map((c) => c.toUpperCase()),
    );
    const noReplyPrefixes = gf.noReplyPrefixes ?? DEFAULT_NO_REPLY_PREFIXES_LOCAL;

    let anyImportant = false;
    let anyHumanOrUpdatesNonNoReply = false;
    let blockedReason: string | null = null;

    for (const m of msgs) {
      const lowerTags = new Set(m.tags.map((t) => t.toLowerCase()));
      const upperTags = new Set(m.tags.map((t) => t.toUpperCase()));
      const senderEmail = (m.senderAddress ?? (m.authorId?.includes('@') ? m.authorId : undefined))?.toLowerCase();
      const senderDom = m.senderDomain ?? (senderEmail ? senderEmail.split('@')[1] : undefined);
      const catUpper = m.gmailCategory ? `CATEGORY_${m.gmailCategory.toUpperCase()}` : '';

      if (upperTags.has('TRASH') || upperTags.has('SPAM') || upperTags.has('DRAFT')) {
        blockedReason ??= 'gmail_trash_spam_draft';
        continue;
      }
      if ([...blockedLabels].some((bl) => lowerTags.has(bl))) {
        blockedReason ??= 'gmail_blocked_label';
        continue;
      }
      if (senderEmail && blockedSenders.has(senderEmail)) {
        blockedReason ??= `gmail_blocked_sender:${senderEmail}`;
        continue;
      }
      if (senderDom && blockedDomains.some((bd) => domainMatches(senderDom, bd))) {
        blockedReason ??= `gmail_blocked_domain:${senderDom}`;
        continue;
      }

      const hasImportantLabel =
        [...allowedLabels].some((al) => lowerTags.has(al)) ||
        [...immediateLabels].some((il) => lowerTags.has(il)) ||
        lowerTags.has('oumail');
      const hasImportantSender =
        Boolean(senderEmail && (allowedSenders.has(senderEmail) || immediateSenders.has(senderEmail)));
      const hasImportantSignal = m.signals.some((s) =>
        ['urgent', 'direct_message', 'direct_mention', 'reply_to_owner'].includes(s),
      );

      if (
        m.isSelf ||
        upperTags.has('SENT') ||
        hasImportantLabel ||
        hasImportantSender ||
        hasImportantSignal ||
        catUpper === 'CATEGORY_PERSONAL' ||
        catUpper === 'CATEGORY_PRIMARY'
      ) {
        anyImportant = true;
        break;
      }

      if (blockedCats.has(catUpper) || upperTags.has('CATEGORY_PROMOTIONS') || upperTags.has('CATEGORY_SOCIAL') || upperTags.has('CATEGORY_FORUMS')) {
        blockedReason ??= `gmail_blocked_category:${catUpper || 'blocked'}`;
        continue;
      }

      if (catUpper === 'CATEGORY_UPDATES' || upperTags.has('CATEGORY_UPDATES')) {
        if (isNoReplySenderLocal(senderEmail, noReplyPrefixes)) {
          blockedReason ??= 'gmail_updates_noreply';
          continue;
        }
        anyHumanOrUpdatesNonNoReply = true;
        continue;
      }

      anyHumanOrUpdatesNonNoReply = true;
    }

    if (conv.spaceCrawlPolicy === 'priority' || conv.convCrawlPolicy === 'priority') {
      return { tier: 1, reason: 'crawl_policy_priority' };
    }
    if (anyImportant) {
      return { tier: 1, reason: 'gmail_important_or_self' };
    }
    if (!anyHumanOrUpdatesNonNoReply) {
      return { tier: 3, reason: blockedReason ?? 'gmail_noise_filtered' };
    }
    return { tier: 2, reason: 'gmail_updates_digest' };
  }

  // Bot-only feed check for non-DM Discord / Google Chat when not marked priority
  if (
    conv.spaceCrawlPolicy !== 'priority' &&
    conv.convCrawlPolicy !== 'priority' &&
    conv.scope !== 'dm' &&
    conv.scope !== 'group' &&
    (conv.platform === 'discord' || conv.platform === 'google_chat')
  ) {
    const allowedBots = new Set(df?.allowedBotAuthorIds ?? []);
    const allBots = msgs.every((m) => m.authorIsBot && (!m.authorId || !allowedBots.has(m.authorId)));
    if (allBots) {
      return { tier: 3, reason: 'bot_only_feed' };
    }
  }

  // Tier 1 (must read)
  if (conv.spaceCrawlPolicy === 'priority' || conv.convCrawlPolicy === 'priority') {
    return { tier: 1, reason: 'crawl_policy_priority' };
  }
  if (conv.scope === 'dm' || conv.scope === 'group') {
    return { tier: 1, reason: 'direct_message' };
  }
  if (conv.platform === 'cle') {
    return { tier: 1, reason: 'cle_academic_update' };
  }
  const hasUrgentOrMention = msgs.some(
    (m) =>
      m.mentionsSelf ||
      m.signals.some((s) =>
        s === 'direct_message' ||
        s === 'direct_mention' ||
        s === 'reply_to_owner' ||
        s === 'urgent' ||
        s === 'deadline_updated',
      ),
  );
  if (hasUrgentOrMention) {
    return { tier: 1, reason: 'attention_signal' };
  }

  // Tier 2 (digest)
  return { tier: 2, reason: 'general_channel_activity' };
}

/**
 * Determines which single Bot owns `conv` for daily review so the 3 Bots do not duplicate work.
 */
export function resolveBotForConversation(
  conv: ReviewConversationInput,
  config: ReviewConfig,
): string | null {
  const entries = Object.entries(config.botScopes);
  if (entries.length === 0) return null;

  const domainEntries = entries.filter(([, s]) => s.role === 'domain');
  const catchallEntries = entries.filter(([, s]) => s.role === 'inbox_catchall');

  // 1. DMs / Group DMs go to catchall (Inbox Router) if configured with includeDms=true
  if (conv.scope === 'dm' || conv.scope === 'group') {
    if (conv.platform !== 'gmail') {
      for (const [botId, scopeCfg] of domainEntries) {
        if (scopeCfg.includeDms && scopeCfg.platforms.includes(conv.platform as ReviewPlatform)) {
          if (conv.platform === 'discord' && conv.spaceId && scopeCfg.discordGuildIds.includes(conv.spaceId)) {
            return botId;
          }
          if (conv.platform === 'google_chat' && conv.spaceId && scopeCfg.googleChatSpaceIds.includes(conv.spaceId)) {
            return botId;
          }
        }
      }
      for (const [botId, scopeCfg] of catchallEntries) {
        if (scopeCfg.platforms.includes(conv.platform as ReviewPlatform)) {
          return botId;
        }
      }
      return null;
    }
  }

  // 2. CLE belongs to domain bot with includeCle=true
  if (conv.platform === 'cle') {
    for (const [botId, scopeCfg] of domainEntries) {
      if (scopeCfg.includeCle) return botId;
    }
    for (const [botId, scopeCfg] of catchallEntries) {
      if (scopeCfg.platforms.includes('cle')) return botId;
    }
    return null;
  }

  // 3. Discord guild ownership
  if (conv.platform === 'discord') {
    for (const [botId, scopeCfg] of domainEntries) {
      if (!scopeCfg.platforms.includes('discord')) continue;
      if (conv.spaceId && scopeCfg.discordGuildIds.includes(conv.spaceId)) {
        return botId;
      }
    }
    for (const [botId, scopeCfg] of catchallEntries) {
      if (scopeCfg.platforms.includes('discord')) return botId;
    }
    return null;
  }

  // 4. Google Chat space ownership
  if (conv.platform === 'google_chat') {
    for (const [botId, scopeCfg] of domainEntries) {
      if (!scopeCfg.platforms.includes('google_chat')) continue;
      if (conv.spaceId && scopeCfg.googleChatSpaceIds.includes(conv.spaceId)) {
        return botId;
      }
    }
    for (const [botId, scopeCfg] of catchallEntries) {
      if (scopeCfg.platforms.includes('google_chat')) return botId;
    }
    return null;
  }

  // 5. Gmail ownership by labels / sender / domain / subject keywords
  if (conv.platform === 'gmail') {
    for (const [botId, scopeCfg] of domainEntries) {
      if (!scopeCfg.platforms.includes('gmail')) continue;
      const lowerLabels = scopeCfg.gmailLabels.map((l) => l.toLowerCase());
      const keywords = scopeCfg.gmailSenderKeywords.map((k) => k.toLowerCase());
      const domains = scopeCfg.gmailDomainPatterns;

      const matched = conv.messages.some((m) => {
        if (lowerLabels.length > 0 && m.tags.some((t) => lowerLabels.includes(t.toLowerCase()))) {
          return true;
        }
        const dom = m.senderDomain ?? (m.senderAddress?.split('@')[1] ?? undefined);
        if (dom && domains.some((p) => domainMatches(dom, p))) {
          return true;
        }
        if (keywords.length > 0) {
          const hay = `${m.senderAddress ?? ''} ${m.authorName} ${m.subject ?? ''}`.toLowerCase();
          if (keywords.some((kw) => hay.includes(kw))) {
            return true;
          }
        }
        return false;
      });
      if (matched) return botId;
    }
    for (const [botId, scopeCfg] of catchallEntries) {
      if (scopeCfg.platforms.includes('gmail')) return botId;
    }
    return null;
  }

  return catchallEntries[0]?.[0] ?? null;
}

function stripCtrl(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[\u2028\u2029]/g, ' ');
}

function oneLine(value: string): string {
  return stripCtrl(value).replace(/\s+/g, ' ').trim();
}

function truncChars(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  if (maxChars === 1) return '…';
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

function yq(value: string): string {
  return JSON.stringify(stripCtrl(value));
}

function formatJstHHMM(isoString: string): string {
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms)) return '00:00';
  const d = new Date(ms + JST_OFFSET_MS);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export interface Tier2DigestConversation {
  conversationKey: string;
  platform: string;
  spaceName: string | null;
  channelName: string | null;
  jumpUrl: string | null;
  messages: ReviewMessageCandidate[];
}

/**
 * Renders a high-density, YAML-safe digest string for Tier 2 conversations
 * with strict JSON quoting to neutralize prompt/YAML injection in message content.
 */
export function buildTier2DigestYaml(
  conversations: readonly Tier2DigestConversation[],
  options: { maxPreviewsPerConv?: number; maxPreviewChars?: number } = {},
): string {
  if (conversations.length === 0) return '';
  const maxPreviews = Math.max(1, Math.min(10, options.maxPreviewsPerConv ?? 4));
  const maxPreviewChars = Math.max(40, Math.min(300, options.maxPreviewChars ?? 100));

  const lines: string[] = [];
  for (const conv of conversations) {
    const msgs = conv.messages;
    if (msgs.length === 0) continue;
    const selfCount = msgs.filter((m) => m.isSelf).length;
    const otherCount = msgs.length - selfCount;
    const participants: string[] = [];
    const seen = new Set<string>();
    for (const m of msgs) {
      const label = m.isSelf ? `${m.authorName} (self)` : m.authorName;
      if (!seen.has(label) && participants.length < 6) {
        seen.add(label);
        participants.push(oneLine(label));
      }
    }
    const flags: string[] = [];
    if (msgs.some((m) => m.attachmentsCount > 0)) flags.push('has_attachments');
    if (msgs.some((m) => m.hasUrl)) flags.push('has_url');

    const firstTs = msgs[0]!.effectiveTs;
    const lastTs = msgs[msgs.length - 1]!.effectiveTs;
    const tail = msgs.slice(-maxPreviews);

    lines.push(`- conv: ${yq(conv.conversationKey)}`);
    lines.push(`  platform: ${yq(conv.platform)}`);
    if (conv.spaceName) lines.push(`  space: ${yq(oneLine(conv.spaceName))}`);
    if (conv.channelName) lines.push(`  channel: ${yq(oneLine(conv.channelName))}`);
    lines.push(`  count: ${msgs.length} # self: ${selfCount}, other: ${otherCount}`);
    lines.push(`  participants: [${participants.map((p) => yq(p)).join(', ')}]`);
    lines.push(`  span: ${yq(`${firstTs} .. ${lastTs}`)}`);
    if (flags.length > 0) {
      lines.push(`  flags: [${flags.map((f) => yq(f)).join(', ')}]`);
    }
    if (conv.jumpUrl) {
      lines.push(`  jump: ${yq(conv.jumpUrl)}`);
    }
    lines.push('  previews:');
    for (const m of tail) {
      const body = oneLine(m.resolvedContent ?? m.content);
      const preview = truncChars(body || '(本文なし)', maxPreviewChars);
      const sender = oneLine(m.isSelf ? `${m.authorName} (self)` : m.authorName);
      lines.push(`    - ${yq(`[${formatJstHHMM(m.effectiveTs)} JST] ${sender}: ${preview}`)}`);
    }
  }
  return lines.join('\n');
}
