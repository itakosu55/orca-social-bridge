import {
  buildDefaultReviewConfig,
  computeLatest0400JstIso,
  isWithinReviewWindowJst,
  parseBotDirectoryConfig,
  parseReviewConfig,
  parseRoutingTable,
  REVIEW_CONFIG_KEY,
  type BotDirectoryEntry,
  type ReviewBatchStatus,
  type ReviewCommitStatus,
  type ReviewConfig,
  type ReviewCursorStatus,
  type ReviewPlatform,
  type ReviewTier,
  type ReviewWindowCheckResult,
  type RoutingTable,
  type TriageDiscordFilterHints,
  type TriageGmailFilterHints,
} from '@orca-social-bridge/domain';
import type {
  ClockPort,
  ConfigRepositoryPort,
  DomainEventBusPort,
  IdGeneratorPort,
  TelemetryRepositoryPort,
} from '../ports.js';
import { noopEventBus, systemClockPort, toBucketHour } from '../utils.js';

export interface ReviewBotStateRecord {
  botId: string;
  bootstrapRowid: number;
  bootstrapAt: string;
  lastSuccessfulBatchId: string | null;
  lastSuccessfulAt: string | null;
  lastCleAssignmentsSyncAt: string | null;
  updatedAt: string;
}

export interface ReviewCursorRecord {
  botId: string;
  conversationKey: string;
  platform: string;
  lastReviewedRowid: number;
  lastReviewedCapturedAt: string | null;
  lastReviewedEffectiveTs: string | null;
  lastReviewedMessageId: string | null;
  lastBatchId: string | null;
  lastStatus: ReviewCursorStatus;
  skipReason: string | null;
  reviewedAt: string;
  updatedAt: string;
  // Optional metadata joined from conversations/spaces
  scope?: string;
  spaceId?: string | null;
  spaceName?: string | null;
  channelName?: string | null;
  effectiveCrawlPolicy?: 'default' | 'priority' | 'excluded';
  pendingCount?: number;
  oldestPendingEffectiveTs?: string | null;
}

export interface ReviewBatchRecord {
  batchId: string;
  botId: string;
  status: ReviewBatchStatus;
  snapshotMaxRowid: number;
  startedAt: string;
  expiresAt: string;
  committedAt: string | null;
  totalConversations: number;
  tier1Count: number;
  tier2Count: number;
  tier3SkippedCount: number;
  cleAssignmentsCount: number;
  summary: Record<string, unknown>;
  updatedAt: string;
}

export interface ReviewBatchItemRecord {
  batchId: string;
  conversationKey: string;
  platform: string;
  tier: ReviewTier;
  fromRowid: number;
  toRowid: number;
  messageCount: number;
  fromEffectiveTs: string | null;
  toEffectiveTs: string | null;
  deliveredInline: boolean;
  viewedDetail: boolean;
  hasUnreadPages: boolean;
  commitStatus: ReviewCommitStatus;
  skipReason: string | null;
  triageReason: string;
  updatedAt: string;
  spaceName?: string | null;
  channelName?: string | null;
}

export interface ReviewThreadMessageItem {
  rowid: number;
  messageId: string;
  authorId: string | null;
  authorName: string;
  authorIsBot: boolean;
  isSelf: boolean;
  mentionsSelf: boolean;
  content: string;
  resolvedContent: string;
  effectiveTs: string;
  capturedAt: string;
  jumpUrl: string | null;
  attachments: Array<{
    id: string;
    filename: string;
    contentType: string | null;
    size: number | null;
    localPath: string | null;
    downloadStatus: string;
  }>;
  replyTo: {
    messageId: string;
    authorName: string | null;
    contentPreview: string | null;
  } | null;
  tags: string[];
  signals: string[];
  isTruncated: boolean;
}

export interface ReviewTier1ConversationPayload {
  conversationKey: string;
  platform: string;
  scope: string;
  spaceId: string | null;
  spaceName: string | null;
  channelName: string | null;
  triageReason: string;
  fromRowid: number;
  toRowid: number;
  totalMessages: number;
  deliveredCount: number;
  hasMore: boolean;
  hasUnreadPages: boolean;
  channelJumpUrl: string | null;
  messages: ReviewThreadMessageItem[];
}

export interface ReviewCleAssignmentDeltaItem {
  courseId: string;
  courseCode: string | null;
  courseName: string | null;
  contentId: string;
  title: string;
  dueDate: string | null;
  submissionStatus: string;
  submittedAt: string | null;
  score: number | null;
  possiblePoints: number | null;
  cleUrl: string | null;
  updatedAt: string;
}

export interface ReviewBeginInput {
  botId: string;
  platforms?: ReviewPlatform[];
  maxTier1InlineMessages?: number;
  includeTier2Digest?: boolean;
  manualOverride?: boolean;
}

export interface ReviewBeginResult {
  batchId: string;
  botId: string;
  snapshotMaxRowid: number;
  windowCheck: ReviewWindowCheckResult;
  catchupInfo: {
    isCatchupRun: boolean;
    oldestPendingEffectiveTs: string | null;
    lastSuccessfulReviewAt: string | null;
  };
  counts: {
    tier1Conversations: number;
    tier2Conversations: number;
    tier3AutoSkipped: number;
    totalPendingMessages: number;
  };
  tier3SummaryByReason: Record<string, number>;
  tier1: ReviewTier1ConversationPayload[];
  tier2DigestYaml: string;
  cleAssignmentsDelta: ReviewCleAssignmentDeltaItem[];
}

export interface ReviewReadThreadInput {
  botId: string;
  batchId: string;
  conversationKey: string;
  afterRowid?: number;
  limit?: number;
}

export interface ReviewReadThreadResult {
  batchId: string;
  conversationKey: string;
  platform: string;
  spaceName: string | null;
  channelName: string | null;
  tier: ReviewTier;
  fromRowid: number;
  toRowid: number;
  returnedCount: number;
  hasMore: boolean;
  nextAfterRowid: number | null;
  messages: ReviewThreadMessageItem[];
  coverage?: unknown;
}

export interface ReviewCommitDecisionInput {
  conversationKey: string;
  status: 'reviewed' | 'skipped' | 'deferred';
  reason?: string;
}

export interface ReviewCommitInput {
  botId: string;
  batchId: string;
  defaultTier2Decision?: 'reviewed' | 'skipped' | 'deferred';
  defaultTier2Reason?: string;
  decisions?: ReviewCommitDecisionInput[];
  note?: string;
  manualOverride?: boolean;
}

export interface ReviewCommitResult {
  ok: true;
  batchId: string;
  botId: string;
  committedAt: string;
  counts: {
    reviewed: number;
    skipped: number;
    autoSkippedTier3: number;
    deferred: number;
  };
  cursorsAdvanced: number;
  suspiciousBulkSkipDetected: boolean;
}

export interface ReviewBotStatusSummary {
  botId: string;
  botDisplayName: string;
  role: 'domain' | 'inbox_catchall';
  bootstrapRowid: number;
  bootstrapAt: string;
  lastSuccessfulBatchId: string | null;
  lastSuccessfulAt: string | null;
  lastCleAssignmentsSyncAt: string | null;
  pendingTier1Count: number;
  pendingTier2Count: number;
  pendingTier3Count: number;
  pendingMessagesCount: number;
  pendingByPlatform: Record<string, number>;
  oldestPendingEffectiveTs: string | null;
  isStale24h: boolean;
  activeBatch: ReviewBatchRecord | null;
  lastBatch: ReviewBatchRecord | null;
}

export interface ReviewBootstrapInput {
  botIds?: string[];
  cutoffIso?: string;
  overwriteExisting?: boolean;
}

export interface ReviewBootstrapResult {
  cutoffIso: string;
  bootstrapRowid: number;
  botsInitialized: Array<{ botId: string; bootstrapRowid: number; bootstrapAt: string }>;
}

export interface ReviewResetInput {
  botId: string;
  conversationKey?: string;
  sinceIso: string;
}

export interface ReviewResetResult {
  botId: string;
  conversationKey: string | null;
  sinceIso: string;
  targetRowid: number;
  affectedCursors: number;
}

export interface ReviewRepositoryPort {
  ensureBootstrappedIfNeeded(botIds: readonly string[], cutoffIso: string, nowIso: string): boolean;
  bootstrap(params: {
    botIds: readonly string[];
    cutoffIso: string;
    nowIso: string;
    overwriteExisting?: boolean;
  }): ReviewBootstrapResult;
  resetCursors(params: {
    botId: string;
    conversationKey?: string;
    sinceIso: string;
    nowIso: string;
  }): ReviewResetResult;
  getBotState(botId: string): ReviewBotStateRecord | null;
  beginBatch(params: {
    batchId: string;
    botId: string;
    config: ReviewConfig;
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
    platforms?: ReviewPlatform[];
    maxTier1InlineMessages: number;
    includeTier2Digest: boolean;
    nowMs: number;
  }): {
    result: Omit<ReviewBeginResult, 'windowCheck'>;
    expiredBatchIds: string[];
  };
  readThread(params: ReviewReadThreadInput & { nowIso: string }): ReviewReadThreadResult;
  commitBatch(params: {
    botId: string;
    batchId: string;
    config: ReviewConfig;
    defaultTier2Decision: 'reviewed' | 'skipped' | 'deferred';
    defaultTier2Reason?: string;
    decisions: readonly ReviewCommitDecisionInput[];
    note?: string;
    nowIso: string;
  }): ReviewCommitResult;
  getStatusSummary(params: {
    config: ReviewConfig;
    botDirectory: Record<string, BotDirectoryEntry>;
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
    nowMs: number;
  }): ReviewBotStatusSummary[];
  listCursors(params: {
    botId?: string;
    platform?: string;
    onlyPending?: boolean;
    config: ReviewConfig;
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
    limit?: number;
    offset?: number;
  }): { total: number; cursors: ReviewCursorRecord[] };
  listBatches(params: { botId?: string; status?: ReviewBatchStatus; limit?: number }): ReviewBatchRecord[];
  getBatchDetail(batchId: string): { batch: ReviewBatchRecord; items: ReviewBatchItemRecord[] } | null;
}

export class ReviewGuardError extends Error {
  constructor(
    public readonly code:
      | 'review_disabled'
      | 'bot_not_allowed'
      | 'outside_review_window'
      | 'batch_not_found'
      | 'batch_not_in_progress'
      | 'bot_mismatch'
      | 'unread_tier1_cannot_commit'
      | 'tier1_skip_reason_required'
      | 'suspicious_bulk_skip_blocked'
      | 'invalid_argument',
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
    this.name = 'ReviewGuardError';
  }
}

export interface DailyReviewServiceDeps {
  reviewRepo: ReviewRepositoryPort;
  configRepo: ConfigRepositoryPort;
  telemetryRepo: TelemetryRepositoryPort;
  idGenerator: IdGeneratorPort;
  clock?: ClockPort;
  eventBus?: DomainEventBusPort;
  getDiscordFilterHints?: () => TriageDiscordFilterHints | undefined;
  getGmailFilterHints?: () => TriageGmailFilterHints | undefined;
}

export class DailyReviewService {
  private readonly clock: ClockPort;
  private readonly eventBus: DomainEventBusPort;

  constructor(private readonly deps: DailyReviewServiceDeps) {
    this.clock = deps.clock ?? systemClockPort;
    this.eventBus = deps.eventBus ?? noopEventBus;
  }

  async resolveEffectiveConfig(): Promise<{
    config: ReviewConfig;
    botDirectory: Record<string, BotDirectoryEntry>;
    routingTable: RoutingTable | null;
    isCustom: boolean;
  }> {
    const snap = await this.deps.configRepo.getSnapshot();
    let botDirectory: Record<string, BotDirectoryEntry> = {};
    if (snap.entries['orca.bot_directory']) {
      try {
        botDirectory = parseBotDirectoryConfig(snap.entries['orca.bot_directory']).bots;
      } catch {
        botDirectory = {};
      }
    }
    let routingTable: RoutingTable | null = null;
    if (snap.entries['routing.table']) {
      try {
        routingTable = parseRoutingTable(snap.entries['routing.table']);
      } catch {
        routingTable = null;
      }
    }
    const rawReview = snap.entries[REVIEW_CONFIG_KEY];
    if (rawReview !== undefined && rawReview !== null) {
      return {
        config: parseReviewConfig(rawReview),
        botDirectory,
        routingTable,
        isCustom: true,
      };
    }
    return {
      config: buildDefaultReviewConfig({ routingTable, botDirectory }),
      botDirectory,
      routingTable,
      isCustom: false,
    };
  }

  private resolveDiscordHints(entries?: Record<string, unknown>): TriageDiscordFilterHints | undefined {
    const fromCallback = this.deps.getDiscordFilterHints?.();
    if (fromCallback) return fromCallback;
    const raw = entries?.['discord.filters'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const extractIds = (val: unknown): string[] => {
      if (!Array.isArray(val)) return [];
      return val
        .map((item) => (typeof item === 'string' ? item : item && typeof item === 'object' ? String((item as { id?: unknown }).id ?? '') : ''))
        .filter((s) => s.length > 0);
    };
    const exc = (obj.exclude && typeof obj.exclude === 'object' ? obj.exclude : {}) as Record<string, unknown>;
    const dm = (obj.dm && typeof obj.dm === 'object' ? obj.dm : {}) as Record<string, unknown>;
    const bots = (obj.bots && typeof obj.bots === 'object' ? obj.bots : {}) as Record<string, unknown>;
    return {
      excludeGuildIds: extractIds(exc.guildIds),
      excludeChannelIds: extractIds(exc.channelIds),
      excludeAuthorIds: extractIds(exc.authorIds),
      dmExcludeChannelIds: extractIds(dm.excludeChannelIds),
      ignoreBots: typeof bots.ignore === 'boolean' ? bots.ignore : undefined,
      allowedBotAuthorIds: extractIds(bots.allowAuthorIds),
    };
  }

  private resolveGmailHints(entries?: Record<string, unknown>): TriageGmailFilterHints | undefined {
    const fromCallback = this.deps.getGmailFilterHints?.();
    if (fromCallback) return fromCallback;
    const raw = entries?.['gmail.filters'];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const arr = (val: unknown): string[] | undefined =>
      Array.isArray(val) ? val.filter((v): v is string => typeof v === 'string') : undefined;
    return {
      allowedLabels: arr(obj.allowedLabels),
      immediateLabels: arr(obj.immediateLabels),
      allowedSenders: arr(obj.allowedSenders),
      immediateSenders: arr(obj.immediateSenders),
      blockedLabels: arr(obj.blockedLabels),
      blockedSenders: arr(obj.blockedSenders),
      blockedDomains: arr(obj.blockedDomains),
      blockedCategories: arr(obj.blockedCategories),
      noReplyPrefixes: arr(obj.noReplyPrefixes),
      ownerEmails: arr(obj.ownerEmails),
    };
  }

  private assertBotAuthorized(botId: string, config: ReviewConfig): void {
    const clean = botId.trim();
    if (!clean || clean === 'unknown') {
      throw new ReviewGuardError('bot_not_allowed', 'Valid --bot <uuid> is required for review_* operations', 403);
    }
    const allowedSet = new Set<string>([
      ...config.allowedBotIds,
      ...Object.keys(config.botScopes),
    ]);
    if (allowedSet.size > 0 && !allowedSet.has(clean)) {
      throw new ReviewGuardError(
        'bot_not_allowed',
        `Bot "${clean}" is not authorized in review.config`,
        403,
      );
    }
  }

  async ensureBootstrappedIfNeeded(): Promise<boolean> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const { config } = await this.resolveEffectiveConfig();
    const botIds = [...new Set([...config.allowedBotIds, ...Object.keys(config.botScopes)])];
    const cutoffIso = computeLatest0400JstIso(nowMs);
    return this.deps.reviewRepo.ensureBootstrappedIfNeeded(botIds, cutoffIso, nowIso);
  }

  async bootstrap(input: ReviewBootstrapInput = {}): Promise<ReviewBootstrapResult> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const { config } = await this.resolveEffectiveConfig();
    const botIds =
      input.botIds && input.botIds.length > 0
        ? input.botIds
        : [...new Set([...config.allowedBotIds, ...Object.keys(config.botScopes)])];
    const cutoffIso = input.cutoffIso?.trim() || computeLatest0400JstIso(nowMs);
    if (Number.isNaN(Date.parse(cutoffIso))) {
      throw new ReviewGuardError('invalid_argument', `Invalid cutoffIso: ${cutoffIso}`, 400);
    }
    return this.deps.reviewRepo.bootstrap({
      botIds,
      cutoffIso,
      nowIso,
      overwriteExisting: input.overwriteExisting ?? true,
    });
  }

  async resetCursors(input: ReviewResetInput): Promise<ReviewResetResult> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    if (Number.isNaN(Date.parse(input.sinceIso))) {
      throw new ReviewGuardError('invalid_argument', `Invalid sinceIso: ${input.sinceIso}`, 400);
    }
    const res = this.deps.reviewRepo.resetCursors({
      botId: input.botId.trim(),
      conversationKey: input.conversationKey?.trim() || undefined,
      sinceIso: new Date(Date.parse(input.sinceIso)).toISOString(),
      nowIso,
    });

    await this.deps.telemetryRepo.recordEvent({
      eventId: this.deps.idGenerator.nextId(),
      batchId: null,
      source: 'review',
      conversationKey: res.conversationKey,
      targetBotId: res.botId,
      eventType: 'review_cursor_reset',
      status: 'ok',
      latencyMs: null,
      detail: {
        sinceIso: res.sinceIso,
        targetRowid: res.targetRowid,
        affectedCursors: res.affectedCursors,
      },
      createdAt: nowIso,
    });

    await this.eventBus.publish({
      type: 'review.cursor_reset',
      botId: res.botId,
      conversationKey: res.conversationKey,
      targetRowid: res.targetRowid,
    });

    return res;
  }

  async beginBatch(input: ReviewBeginInput): Promise<ReviewBeginResult> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const snap = await this.deps.configRepo.getSnapshot();
    const { config } = await this.resolveEffectiveConfig();
    if (!config.enabled) {
      throw new ReviewGuardError('review_disabled', 'Daily review is disabled in review.config', 403);
    }
    this.assertBotAuthorized(input.botId, config);

    const windowCheck = isWithinReviewWindowJst(nowMs, config.scheduleWindowJst);
    if (!input.manualOverride && !windowCheck.allowed) {
      throw new ReviewGuardError(
        'outside_review_window',
        `review_begin blocked outside scheduled JST window (${windowCheck.windowLabel}, current=${windowCheck.currentJstHHMM} JST). Unlock temporarily in Web Console to run manually.`,
        403,
      );
    }

    const batchId = `rev_${this.deps.idGenerator.nextId()}`;
    const maxTier1InlineMessages = Math.max(
      10,
      Math.min(200, input.maxTier1InlineMessages ?? config.maxTier1InlineMessagesDefault),
    );
    const { result, expiredBatchIds } = this.deps.reviewRepo.beginBatch({
      batchId,
      botId: input.botId.trim(),
      config,
      discordFilter: this.resolveDiscordHints(snap.entries),
      gmailFilter: this.resolveGmailHints(snap.entries),
      platforms: input.platforms,
      maxTier1InlineMessages,
      includeTier2Digest: input.includeTier2Digest ?? true,
      nowMs,
    });

    for (const expId of expiredBatchIds) {
      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: expId,
        source: 'review',
        conversationKey: null,
        targetBotId: input.botId.trim(),
        eventType: 'review_batch_expired',
        status: 'skipped',
        latencyMs: null,
        detail: { supersededByBatchId: batchId },
        createdAt: nowIso,
      });
      await this.eventBus.publish({
        type: 'review.batch_expired',
        batchId: expId,
        botId: input.botId.trim(),
      });
    }

    await this.eventBus.publish({
      type: 'review.batch_started',
      batchId: result.batchId,
      botId: result.botId,
      totalConversations:
        result.counts.tier1Conversations +
        result.counts.tier2Conversations +
        result.counts.tier3AutoSkipped,
    });

    return {
      ...result,
      windowCheck,
    };
  }

  async readThread(input: ReviewReadThreadInput): Promise<ReviewReadThreadResult> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const { config } = await this.resolveEffectiveConfig();
    this.assertBotAuthorized(input.botId, config);
    return this.deps.reviewRepo.readThread({
      ...input,
      botId: input.botId.trim(),
      nowIso,
    });
  }

  async commitBatch(input: ReviewCommitInput): Promise<ReviewCommitResult> {
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const { config } = await this.resolveEffectiveConfig();
    if (!config.enabled) {
      throw new ReviewGuardError('review_disabled', 'Daily review is disabled in review.config', 403);
    }
    this.assertBotAuthorized(input.botId, config);

    const windowCheck = isWithinReviewWindowJst(nowMs, config.scheduleWindowJst);
    if (!input.manualOverride && !windowCheck.allowed) {
      throw new ReviewGuardError(
        'outside_review_window',
        `review_commit blocked outside scheduled JST window (${windowCheck.windowLabel}, current=${windowCheck.currentJstHHMM} JST).`,
        403,
      );
    }

    try {
      const res = this.deps.reviewRepo.commitBatch({
        botId: input.botId.trim(),
        batchId: input.batchId.trim(),
        config,
        defaultTier2Decision: input.defaultTier2Decision ?? 'skipped',
        defaultTier2Reason: input.defaultTier2Reason,
        decisions: input.decisions ?? [],
        note: input.note,
        nowIso,
      });

      const bucketHour = toBucketHour(nowMs);
      await this.deps.telemetryRepo.recordEvent({
        eventId: this.deps.idGenerator.nextId(),
        batchId: res.batchId,
        source: 'review',
        conversationKey: null,
        targetBotId: res.botId,
        eventType: 'review_batch_committed',
        status: 'ok',
        latencyMs: null,
        detail: {
          ...res.counts,
          cursorsAdvanced: res.cursorsAdvanced,
          suspiciousBulkSkipDetected: res.suspiciousBulkSkipDetected,
          ...(input.note ? { note: input.note } : {}),
        },
        createdAt: nowIso,
      });

      if (res.suspiciousBulkSkipDetected) {
        await this.deps.telemetryRepo.recordEvent({
          eventId: this.deps.idGenerator.nextId(),
          batchId: res.batchId,
          source: 'review',
          conversationKey: null,
          targetBotId: res.botId,
          eventType: 'review_suspicious_bulk_skip',
          status: 'error',
          latencyMs: null,
          detail: { counts: res.counts },
          createdAt: nowIso,
        });
      }

      await this.deps.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: 'review',
        metric: 'batch_committed',
        targetBotId: res.botId,
        countDelta: 1,
      });

      await this.eventBus.publish({
        type: 'review.batch_committed',
        batchId: res.batchId,
        botId: res.botId,
        reviewedCount: res.counts.reviewed,
        skippedCount: res.counts.skipped + res.counts.autoSkippedTier3,
        deferredCount: res.counts.deferred,
      });

      return res;
    } catch (err) {
      if (err instanceof ReviewGuardError && err.code === 'suspicious_bulk_skip_blocked') {
        await this.deps.telemetryRepo.recordEvent({
          eventId: this.deps.idGenerator.nextId(),
          batchId: input.batchId,
          source: 'review',
          conversationKey: null,
          targetBotId: input.botId.trim(),
          eventType: 'review_suspicious_bulk_skip',
          status: 'error',
          latencyMs: null,
          detail: { blocked: true, error: err.message },
          createdAt: nowIso,
        });
        await this.eventBus.publish({
          type: 'review.suspicious_bulk_skip',
          batchId: input.batchId,
          botId: input.botId.trim(),
          error: err.message,
        });
      }
      throw err;
    }
  }

  async getConfigWithRevision(): Promise<{
    revisionId: number;
    config: ReviewConfig;
    isDefault: boolean;
    botDirectory: Record<string, BotDirectoryEntry>;
    routingDerivedBotIds: string[];
  }> {
    const snap = await this.deps.configRepo.getSnapshot();
    const { config, botDirectory, isCustom } = await this.resolveEffectiveConfig();
    const fallbackConfig = buildDefaultReviewConfig({ routingTable: null, botDirectory });
    const derived = await this.resolveEffectiveConfigFromRouting();
    const routingDerivedBotIds = [
      ...new Set([...derived.allowedBotIds, ...Object.keys(fallbackConfig.botScopes)]),
    ];
    return {
      revisionId: snap.revisionId,
      config,
      isDefault: !isCustom,
      botDirectory,
      routingDerivedBotIds,
    };
  }

  private async resolveEffectiveConfigFromRouting(): Promise<ReviewConfig> {
    const { botDirectory, routingTable } = await this.resolveEffectiveConfig();
    return buildDefaultReviewConfig({ routingTable, botDirectory });
  }

  async getStatus(botId?: string): Promise<{
    config: ReviewConfig;
    windowCheck: ReviewWindowCheckResult;
    botDirectory: Record<string, BotDirectoryEntry>;
    bots: ReviewBotStatusSummary[];
  }> {
    const nowMs = this.clock.nowMs();
    const snap = await this.deps.configRepo.getSnapshot();
    const { config, botDirectory } = await this.resolveEffectiveConfig();
    const windowCheck = isWithinReviewWindowJst(nowMs, config.scheduleWindowJst);
    const allBots = this.deps.reviewRepo.getStatusSummary({
      config,
      botDirectory,
      discordFilter: this.resolveDiscordHints(snap.entries),
      gmailFilter: this.resolveGmailHints(snap.entries),
      nowMs,
    });
    const bots = botId ? allBots.filter((b) => b.botId === botId) : allBots;
    return { config, windowCheck, botDirectory, bots };
  }

  async listCursors(params: {
    botId?: string;
    platform?: string;
    onlyPending?: boolean;
    limit?: number;
    offset?: number;
  }): Promise<{ total: number; cursors: ReviewCursorRecord[] }> {
    const snap = await this.deps.configRepo.getSnapshot();
    const { config } = await this.resolveEffectiveConfig();
    return this.deps.reviewRepo.listCursors({
      ...params,
      config,
      discordFilter: this.resolveDiscordHints(snap.entries),
      gmailFilter: this.resolveGmailHints(snap.entries),
    });
  }

  listBatches(params: { botId?: string; status?: ReviewBatchStatus; limit?: number }): ReviewBatchRecord[] {
    return this.deps.reviewRepo.listBatches(params);
  }

  getBatchDetail(batchId: string): { batch: ReviewBatchRecord; items: ReviewBatchItemRecord[] } | null {
    return this.deps.reviewRepo.getBatchDetail(batchId);
  }
}
