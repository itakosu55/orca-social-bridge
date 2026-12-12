import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  buildDiscordJumpUrl,
  resolveMentionsInText,
  stripTransientAttachmentUrl,
  type AttachmentMeta,
  type SqliteHistoryStore,
  type UserDirectoryEntry,
} from '@orca-social-bridge/core';
import {
  buildTier2DigestYaml,
  classifyConversationForReview,
  resolveBotDisplayName,
  resolveBotForConversation,
  type BotDirectoryEntry,
  type ReviewBatchStatus,
  type ReviewCommitStatus,
  type ReviewConfig,
  type ReviewConversationInput,
  type ReviewCursorStatus,
  type ReviewMessageCandidate,
  type ReviewPlatform,
  type ReviewTier,
  type TriageDiscordFilterHints,
  type TriageGmailFilterHints,
} from '@orca-social-bridge/domain';
import {
  ReviewGuardError,
  type ReviewBatchItemRecord,
  type ReviewBatchRecord,
  type ReviewBootstrapResult,
  type ReviewBotStateRecord,
  type ReviewBotStatusSummary,
  type ReviewCleAssignmentDeltaItem,
  type ReviewCommitDecisionInput,
  type ReviewCommitResult,
  type ReviewCursorRecord,
  type ReviewReadThreadInput,
  type ReviewReadThreadResult,
  type ReviewRepositoryPort,
  type ReviewResetResult,
  type ReviewThreadMessageItem,
  type ReviewTier1ConversationPayload,
} from '@orca-social-bridge/application';

export const REVIEW_BOOTSTRAP_MIGRATION_NAME = 'review_bootstrap_v1' as const;

function runInImmediateTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    db.exec('COMMIT');
    return res;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }
}

function normalizeCrawlPolicy(raw: unknown): 'default' | 'priority' | 'excluded' {
  return raw === 'priority' || raw === 'excluded' ? raw : 'default';
}

interface RawMessageJoinedRow {
  rowid: number;
  platform: string;
  conversation_key: string;
  message_id: string;
  sort_key: string;
  author_id: string | null;
  author_name: string;
  author_is_bot: number;
  is_self: number;
  mentions_self: number;
  mentioned_user_ids_json: string;
  content: string;
  attachments_json: string;
  reply_to_message_id: string | null;
  reply_to_author_name: string | null;
  reply_to_content_preview: string | null;
  timestamp: string | null;
  captured_at: string;
  effective_ts: string | null;
  jump_url: string | null;
  scope: string;
  space_id: string | null;
  space_name: string | null;
  channel_id: string;
  channel_name: string | null;
  conv_crawl_policy: string | null;
  space_crawl_policy: string | null;
  envelope_json: string | null;
}

interface ParsedEnvelopeMeta {
  tags: string[];
  signals: string[];
  senderAddress?: string;
  senderDomain?: string;
  gmailCategory?: string;
  subject?: string;
  threadId?: string;
  jumpUrl?: string;
  resolvedText?: string;
}

function extractEnvelopeMeta(rawJson: string | null): ParsedEnvelopeMeta {
  if (!rawJson) {
    return { tags: [], signals: [] };
  }
  try {
    const obj = JSON.parse(rawJson) as {
      tags?: unknown;
      signals?: unknown;
      sender?: { address?: unknown; domain?: unknown };
      traits?: { category?: unknown; subject?: unknown; threadId?: unknown };
      jumpUrl?: unknown;
      content?: { resolvedText?: unknown };
    };
    const tags = Array.isArray(obj.tags) ? obj.tags.filter((v): v is string => typeof v === 'string') : [];
    const signals = Array.isArray(obj.signals)
      ? obj.signals.filter((v): v is string => typeof v === 'string')
      : [];
    return {
      tags,
      signals,
      senderAddress: typeof obj.sender?.address === 'string' ? obj.sender.address : undefined,
      senderDomain: typeof obj.sender?.domain === 'string' ? obj.sender.domain : undefined,
      gmailCategory: typeof obj.traits?.category === 'string' ? obj.traits.category : undefined,
      subject: typeof obj.traits?.subject === 'string' ? obj.traits.subject : undefined,
      threadId: typeof obj.traits?.threadId === 'string' ? obj.traits.threadId : undefined,
      jumpUrl: typeof obj.jumpUrl === 'string' ? obj.jumpUrl : undefined,
      resolvedText: typeof obj.content?.resolvedText === 'string' ? obj.content.resolvedText : undefined,
    };
  } catch {
    return { tags: [], signals: [] };
  }
}

function safeJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function buildConversationJumpUrl(params: {
  platform: string;
  scope: string;
  spaceId: string | null;
  channelId: string;
  conversationKey: string;
  fallbackJumpUrl: string | null;
}): string | null {
  if (params.fallbackJumpUrl) return params.fallbackJumpUrl;
  if (params.platform === 'discord') {
    const discordScope =
      params.scope === 'dm' || params.scope === 'group' || params.scope === 'guild'
        ? params.scope
        : 'unknown';
    return buildDiscordJumpUrl({
      guildId: params.spaceId,
      scope: discordScope,
      channelId: params.channelId,
      messageId: null,
    });
  }
  if (params.platform === 'gmail' && params.conversationKey.startsWith('gmail:thread:')) {
    const threadId = params.conversationKey.slice('gmail:thread:'.length);
    if (threadId) return `https://mail.google.com/mail/u/0/#inbox/${encodeURIComponent(threadId)}`;
  }
  return null;
}

interface PendingConversationBucket {
  conv: ReviewConversationInput;
  fromRowid: number;
  toRowid: number;
  lastMessageId: string;
  lastCapturedAt: string;
  lastEffectiveTs: string;
  rawRows: Array<{ row: RawMessageJoinedRow; meta: ParsedEnvelopeMeta }>;
  triage: { tier: ReviewTier; reason: string };
}

export class SqliteReviewRepository implements ReviewRepositoryPort {
  constructor(
    private readonly db: DatabaseSync,
    private readonly historyStore?: SqliteHistoryStore,
  ) {}

  private computeTargetRowidBeforeCutoff(cutoffIso: string): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(
           (SELECT MIN(rowid) - 1 FROM messages
            WHERE captured_at >= ? OR COALESCE(effective_ts, captured_at) >= ?),
           (SELECT COALESCE(MAX(rowid), 0) FROM messages)
         ) AS target_rowid`,
      )
      .get(cutoffIso, cutoffIso) as { target_rowid?: number } | undefined;
    return Math.max(0, Number(row?.target_rowid ?? 0));
  }

  private computeSnapshotMaxRowid(): number {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(rowid), 0) AS max_rowid FROM messages')
      .get() as { max_rowid?: number } | undefined;
    return Math.max(0, Number(row?.max_rowid ?? 0));
  }

  ensureBootstrappedIfNeeded(
    botIds: readonly string[],
    cutoffIso: string,
    nowIso: string,
  ): boolean {
    const existing = this.db
      .prepare('SELECT name FROM v2_migrations WHERE name = ?')
      .get(REVIEW_BOOTSTRAP_MIGRATION_NAME) as { name?: string } | undefined;
    if (existing) return false;

    const msgCountRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM messages')
      .get() as { cnt?: number } | undefined;
    const msgCount = Number(msgCountRow?.cnt ?? 0);
    if (msgCount === 0) {
      // Leave empty test/fresh DBs un-locked at rowid 0
      return false;
    }

    const res = this.bootstrap({
      botIds,
      cutoffIso,
      nowIso,
      overwriteExisting: false,
    });
    this.db
      .prepare(
        `INSERT OR IGNORE INTO v2_migrations (name, applied_at, detail_json)
         VALUES (?, ?, ?)`,
      )
      .run(
        REVIEW_BOOTSTRAP_MIGRATION_NAME,
        nowIso,
        JSON.stringify({
          cutoffIso: res.cutoffIso,
          bootstrapRowid: res.bootstrapRowid,
          bots: res.botsInitialized.map((b) => b.botId),
        }),
      );
    return true;
  }

  bootstrap(params: {
    botIds: readonly string[];
    cutoffIso: string;
    nowIso: string;
    overwriteExisting?: boolean;
  }): ReviewBootstrapResult {
    return runInImmediateTx(this.db, () => {
      const bootstrapRowid = this.computeTargetRowidBeforeCutoff(params.cutoffIso);
      const overwrite = params.overwriteExisting !== false;
      const stmt = overwrite
        ? this.db.prepare(
            `INSERT INTO v2_review_bot_states (
               bot_id, bootstrap_rowid, bootstrap_at, updated_at
             ) VALUES (?, ?, ?, ?)
             ON CONFLICT(bot_id) DO UPDATE SET
               bootstrap_rowid = excluded.bootstrap_rowid,
               bootstrap_at = excluded.bootstrap_at,
               updated_at = excluded.updated_at`,
          )
        : this.db.prepare(
            `INSERT OR IGNORE INTO v2_review_bot_states (
               bot_id, bootstrap_rowid, bootstrap_at, updated_at
             ) VALUES (?, ?, ?, ?)`,
          );

      const botsInitialized: ReviewBootstrapResult['botsInitialized'] = [];
      for (const rawBotId of params.botIds) {
        const botId = rawBotId.trim();
        if (!botId) continue;
        stmt.run(botId, bootstrapRowid, params.cutoffIso, params.nowIso);
        const state = this.getBotState(botId);
        botsInitialized.push({
          botId,
          bootstrapRowid: state?.bootstrapRowid ?? bootstrapRowid,
          bootstrapAt: state?.bootstrapAt ?? params.cutoffIso,
        });
      }

      return {
        cutoffIso: params.cutoffIso,
        bootstrapRowid,
        botsInitialized,
      };
    });
  }

  resetCursors(params: {
    botId: string;
    conversationKey?: string;
    sinceIso: string;
    nowIso: string;
  }): ReviewResetResult {
    return runInImmediateTx(this.db, () => {
      const targetRowid = this.computeTargetRowidBeforeCutoff(params.sinceIso);
      const botId = params.botId.trim();
      const convKey = params.conversationKey?.trim() || null;

      if (convKey) {
        const convRow = this.db
          .prepare('SELECT platform FROM conversations WHERE conversation_key = ?')
          .get(convKey) as { platform?: string } | undefined;
        const platform = convRow?.platform ?? (convKey.split(':')[0] || 'discord');

        this.db
          .prepare(
            `INSERT INTO v2_review_cursors (
               bot_id, conversation_key, platform, last_reviewed_rowid,
               last_reviewed_captured_at, last_reviewed_effective_ts, last_reviewed_message_id,
               last_batch_id, last_status, skip_reason, reviewed_at, updated_at
             ) VALUES (?, ?, ?, ?, NULL, ?, NULL, NULL, 'reset', 'manual_reset', ?, ?)
             ON CONFLICT(bot_id, conversation_key) DO UPDATE SET
               last_reviewed_rowid = excluded.last_reviewed_rowid,
               last_status = 'reset',
               skip_reason = 'manual_reset',
               updated_at = excluded.updated_at`,
          )
          .run(botId, convKey, platform, targetRowid, params.sinceIso, params.nowIso, params.nowIso);

        return {
          botId,
          conversationKey: convKey,
          sinceIso: params.sinceIso,
          targetRowid,
          affectedCursors: 1,
        };
      }

      this.db
        .prepare(
          `INSERT INTO v2_review_bot_states (
             bot_id, bootstrap_rowid, bootstrap_at, last_cle_assignments_sync_at, updated_at
           ) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(bot_id) DO UPDATE SET
             bootstrap_rowid = excluded.bootstrap_rowid,
             bootstrap_at = excluded.bootstrap_at,
             last_cle_assignments_sync_at = excluded.last_cle_assignments_sync_at,
             updated_at = excluded.updated_at`,
        )
        .run(botId, targetRowid, params.sinceIso, params.sinceIso, params.nowIso);

      const updInfo = this.db
        .prepare(
          `UPDATE v2_review_cursors
           SET last_reviewed_rowid = ?,
               last_status = 'reset',
               skip_reason = 'manual_reset',
               updated_at = ?
           WHERE bot_id = ? AND last_reviewed_rowid > ?`,
        )
        .run(targetRowid, params.nowIso, botId, targetRowid);

      return {
        botId,
        conversationKey: null,
        sinceIso: params.sinceIso,
        targetRowid,
        affectedCursors: Number(updInfo.changes),
      };
    });
  }

  getBotState(botId: string): ReviewBotStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM v2_review_bot_states WHERE bot_id = ?')
      .get(botId) as
      | {
          bot_id: string;
          bootstrap_rowid: number;
          bootstrap_at: string;
          last_successful_batch_id: string | null;
          last_successful_at: string | null;
          last_cle_assignments_sync_at: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      botId: row.bot_id,
      bootstrapRowid: Number(row.bootstrap_rowid),
      bootstrapAt: row.bootstrap_at,
      lastSuccessfulBatchId: row.last_successful_batch_id,
      lastSuccessfulAt: row.last_successful_at,
      lastCleAssignmentsSyncAt: row.last_cle_assignments_sync_at,
      updatedAt: row.updated_at,
    };
  }

  private ensureBotStateRow(botId: string, nowIso: string): ReviewBotStateRecord {
    const existing = this.getBotState(botId);
    if (existing) return existing;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO v2_review_bot_states (
           bot_id, bootstrap_rowid, bootstrap_at, updated_at
         ) VALUES (?, 0, ?, ?)`,
      )
      .run(botId, nowIso, nowIso);
    return this.getBotState(botId)!;
  }

  private scanPendingForBot(params: {
    botId: string;
    snapshotMaxRowid: number;
    config: ReviewConfig;
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
    platforms?: ReviewPlatform[];
    nowIso: string;
  }): {
    botState: ReviewBotStateRecord;
    buckets: PendingConversationBucket[];
    oldestPendingEffectiveTs: string | null;
    totalPendingMessages: number;
  } {
    const botState = this.ensureBotStateRow(params.botId, params.nowIso);
    const minCursorRow = this.db
      .prepare('SELECT MIN(last_reviewed_rowid) AS min_rowid FROM v2_review_cursors WHERE bot_id = ?')
      .get(params.botId) as { min_rowid?: number | null } | undefined;
    const minCursor = minCursorRow?.min_rowid;
    const globalMinFloor =
      typeof minCursor === 'number' && Number.isFinite(minCursor)
        ? Math.min(botState.bootstrapRowid, minCursor)
        : botState.bootstrapRowid;

    if (params.snapshotMaxRowid <= globalMinFloor) {
      return {
        botState,
        buckets: [],
        oldestPendingEffectiveTs: null,
        totalPendingMessages: 0,
      };
    }

    const where: string[] = [
      'm.is_deleted = 0',
      'm.rowid > ?',
      'm.rowid <= ?',
      'm.rowid > COALESCE(rc.last_reviewed_rowid, ?)',
    ];
    const queryParams: SQLInputValue[] = [
      params.botId,
      globalMinFloor,
      params.snapshotMaxRowid,
      botState.bootstrapRowid,
    ];

    if (params.platforms && params.platforms.length > 0) {
      const ph = params.platforms.map(() => '?').join(', ');
      where.push(`m.platform IN (${ph})`);
      queryParams.push(...params.platforms);
    }

    const rows = this.db
      .prepare(
        `SELECT
           m.rowid, m.platform, m.conversation_key, m.message_id, m.sort_key,
           m.author_id, m.author_name, m.author_is_bot, m.is_self, m.mentions_self,
           m.mentioned_user_ids_json, m.content, m.attachments_json,
           m.reply_to_message_id, m.reply_to_author_name, m.reply_to_content_preview,
           m.timestamp, m.captured_at, m.effective_ts, m.jump_url,
           c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name,
           c.crawl_policy AS conv_crawl_policy,
           COALESCE(s.crawl_policy, 'default') AS space_crawl_policy,
           e.envelope_json
         FROM messages m
         JOIN conversations c ON c.conversation_key = m.conversation_key
         LEFT JOIN spaces s ON s.platform = c.platform AND s.space_id = c.space_id
         LEFT JOIN v2_review_cursors rc ON rc.bot_id = ? AND rc.conversation_key = m.conversation_key
         LEFT JOIN v2_envelopes e ON e.source = m.platform AND e.item_key = m.message_id
         WHERE ${where.join(' AND ')}
         ORDER BY m.conversation_key ASC, COALESCE(m.effective_ts, m.timestamp, m.captured_at) ASC, m.sort_key ASC, m.rowid ASC`,
      )
      .all(...queryParams) as unknown as RawMessageJoinedRow[];

    const grouped = new Map<string, Array<{ row: RawMessageJoinedRow; meta: ParsedEnvelopeMeta }>>();
    for (const row of rows) {
      const meta = extractEnvelopeMeta(row.envelope_json);
      let list = grouped.get(row.conversation_key);
      if (!list) {
        list = [];
        grouped.set(row.conversation_key, list);
      }
      list.push({ row, meta });
    }

    const buckets: PendingConversationBucket[] = [];
    let oldestPendingEffectiveTs: string | null = null;
    let totalPendingMessages = 0;

    for (const [conversationKey, items] of grouped.entries()) {
      const first = items[0]!.row;
      const messages: ReviewMessageCandidate[] = items.map(({ row, meta }) => {
        const effectiveTs = row.effective_ts ?? row.timestamp ?? row.captured_at;
        const atts = safeJsonArray<AttachmentMeta>(row.attachments_json);
        return {
          rowid: Number(row.rowid),
          messageId: row.message_id,
          authorId: row.author_id,
          authorName: row.author_name,
          authorIsBot: row.author_is_bot === 1,
          isSelf: row.is_self === 1,
          mentionsSelf: row.mentions_self === 1,
          content: row.content,
          resolvedContent: meta.resolvedText,
          effectiveTs,
          capturedAt: row.captured_at,
          attachmentsCount: atts.length,
          hasLocalAttachment: atts.some((a) => Boolean(a.localPath)),
          hasUrl: /https?:\/\//i.test(row.content),
          jumpUrl: row.jump_url ?? meta.jumpUrl ?? null,
          signals: meta.signals,
          tags: meta.tags,
          senderAddress: meta.senderAddress,
          senderDomain: meta.senderDomain,
          gmailCategory: meta.gmailCategory,
          subject: meta.subject,
        };
      });

      const convInput: ReviewConversationInput = {
        conversationKey,
        platform: first.platform,
        scope: first.scope,
        spaceId: first.space_id,
        spaceName: first.space_name,
        channelId: first.channel_id,
        channelName: first.channel_name,
        spaceCrawlPolicy: normalizeCrawlPolicy(first.space_crawl_policy),
        convCrawlPolicy: normalizeCrawlPolicy(first.conv_crawl_policy),
        messages,
      };

      const ownerBot = resolveBotForConversation(convInput, params.config);
      if (ownerBot !== params.botId) {
        continue;
      }

      const triage = classifyConversationForReview(convInput, {
        discordFilter: params.discordFilter,
        gmailFilter: params.gmailFilter,
      });

      let fromRowid = botState.bootstrapRowid;
      const curRow = this.db
        .prepare('SELECT last_reviewed_rowid FROM v2_review_cursors WHERE bot_id = ? AND conversation_key = ?')
        .get(params.botId, conversationKey) as { last_reviewed_rowid?: number } | undefined;
      if (curRow?.last_reviewed_rowid !== undefined) {
        fromRowid = Number(curRow.last_reviewed_rowid);
      }

      let toRowid = 0;
      let lastMsg = items[items.length - 1]!.row;
      for (const { row } of items) {
        const rid = Number(row.rowid);
        if (rid > toRowid) {
          toRowid = rid;
          lastMsg = row;
        }
        const eff = row.effective_ts ?? row.timestamp ?? row.captured_at;
        if (!oldestPendingEffectiveTs || eff < oldestPendingEffectiveTs) {
          oldestPendingEffectiveTs = eff;
        }
      }

      totalPendingMessages += items.length;
      buckets.push({
        conv: convInput,
        fromRowid,
        toRowid,
        lastMessageId: lastMsg.message_id,
        lastCapturedAt: lastMsg.captured_at,
        lastEffectiveTs: lastMsg.effective_ts ?? lastMsg.timestamp ?? lastMsg.captured_at,
        rawRows: items,
        triage,
      });
    }

    // Sort Tier 1 first, then Tier 2, newest activity first within tier
    buckets.sort((a, b) => {
      if (a.triage.tier !== b.triage.tier) return a.triage.tier - b.triage.tier;
      return b.lastEffectiveTs.localeCompare(a.lastEffectiveTs);
    });

    return { botState, buckets, oldestPendingEffectiveTs, totalPendingMessages };
  }

  private buildThreadMessageItems(
    rawRows: ReadonlyArray<{ row: RawMessageJoinedRow; meta: ParsedEnvelopeMeta }>,
  ): ReviewThreadMessageItem[] {
    // Load user directory & attachment state from SQLite
    const userIds = new Set<string>();
    const roleGuildPairs = new Map<string, Set<string>>();
    const attKeys: Array<{ platform: string; conversationKey: string; messageId: string }> = [];

    for (const { row } of rawRows) {
      for (const uid of safeJsonArray<string>(row.mentioned_user_ids_json)) {
        userIds.add(uid);
      }
      if (row.platform === 'discord' && row.space_id) {
        const roleMatches = row.content.matchAll(/<@&(\d{15,22})>/g);
        for (const m of roleMatches) {
          let set = roleGuildPairs.get(row.space_id);
          if (!set) {
            set = new Set<string>();
            roleGuildPairs.set(row.space_id, set);
          }
          set.add(m[1]!);
        }
      }
      const atts = safeJsonArray<AttachmentMeta>(row.attachments_json);
      if (atts.length > 0) {
        attKeys.push({
          platform: row.platform,
          conversationKey: row.conversation_key,
          messageId: row.message_id,
        });
      }
    }

    const userDirMap = new Map<string, Map<string, UserDirectoryEntry>>();
    if (userIds.size > 0) {
      const uidList = [...userIds];
      const ph = uidList.map(() => '?').join(', ');
      const uRows = this.db
        .prepare(`SELECT platform, user_id, display_name, is_self FROM user_directory WHERE user_id IN (${ph})`)
        .all(...uidList) as Array<{ platform: string; user_id: string; display_name: string; is_self: number }>;
      for (const u of uRows) {
        let pMap = userDirMap.get(u.platform);
        if (!pMap) {
          pMap = new Map();
          userDirMap.set(u.platform, pMap);
        }
        pMap.set(u.user_id, {
          displayName: u.display_name,
          isSelf: u.is_self === 1,
        });
      }
    }

    const roleDirByGuild = new Map<string, Map<string, string>>();
    for (const [guildId, roleSet] of roleGuildPairs.entries()) {
      const rids = [...roleSet];
      if (rids.length === 0) continue;
      const ph = rids.map(() => '?').join(', ');
      const rRows = this.db
        .prepare(
          `SELECT role_id, name FROM space_roles WHERE platform = 'discord' AND space_id = ? AND role_id IN (${ph})`,
        )
        .all(guildId, ...rids) as Array<{ role_id: string; name: string }>;
      const rMap = new Map<string, string>();
      for (const r of rRows) rMap.set(r.role_id, r.name);
      roleDirByGuild.set(guildId, rMap);
    }

    const attStateMap = new Map<string, { localPath: string | null; downloadStatus: string }>();
    for (const k of attKeys) {
      const aRows = this.db
        .prepare(
          `SELECT attachment_id, local_path, download_status
           FROM message_attachments
           WHERE platform = ? AND conversation_key = ? AND message_id = ?`,
        )
        .all(k.platform, k.conversationKey, k.messageId) as Array<{
        attachment_id: string;
        local_path: string | null;
        download_status: string;
      }>;
      for (const a of aRows) {
        attStateMap.set(`${k.messageId}:${a.attachment_id}`, {
          localPath: a.local_path,
          downloadStatus: a.download_status,
        });
      }
    }

    return rawRows.map(({ row, meta }) => {
      const mentionedIds = safeJsonArray<string>(row.mentioned_user_ids_json);
      const resolved = meta.resolvedText
        ? { resolvedContent: meta.resolvedText }
        : resolveMentionsInText({
            content: row.content,
            mentionedUserIds: mentionedIds,
            userDirectory: userDirMap.get(row.platform),
            roleDirectory: row.space_id ? roleDirByGuild.get(row.space_id) : undefined,
          });
      const atts = safeJsonArray<AttachmentMeta>(row.attachments_json).map((att) => {
        const clean = stripTransientAttachmentUrl(att);
        const dbAtt = attStateMap.get(`${row.message_id}:${clean.id}`);
        return {
          id: clean.id,
          filename: clean.filename,
          contentType: clean.contentType ?? null,
          size: clean.size ?? null,
          localPath: dbAtt?.localPath ?? clean.localPath ?? null,
          downloadStatus: dbAtt?.downloadStatus ?? clean.downloadStatus ?? 'pending',
        };
      });

      const effectiveTs = row.effective_ts ?? row.timestamp ?? row.captured_at;
      return {
        rowid: Number(row.rowid),
        messageId: row.message_id,
        authorId: row.author_id,
        authorName: row.author_name,
        authorIsBot: row.author_is_bot === 1,
        isSelf: row.is_self === 1,
        mentionsSelf: row.mentions_self === 1,
        content: row.content,
        resolvedContent: resolved.resolvedContent,
        effectiveTs,
        capturedAt: row.captured_at,
        jumpUrl: row.jump_url ?? meta.jumpUrl ?? null,
        attachments: atts,
        replyTo: row.reply_to_message_id
          ? {
              messageId: row.reply_to_message_id,
              authorName: row.reply_to_author_name,
              contentPreview: row.reply_to_content_preview,
            }
          : null,
        tags: meta.tags,
        signals: meta.signals,
        isTruncated: row.platform === 'gmail' && row.content.length >= 16_000,
      };
    });
  }

  private queryCleAssignmentsDelta(sinceIso: string): ReviewCleAssignmentDeltaItem[] {
    const rows = this.db
      .prepare(
        `SELECT a.course_id, c.course_code, c.course_name, a.content_id, a.title,
                a.due_date, a.submission_status, a.submitted_at, a.score, a.possible_points,
                a.cle_url, a.updated_at
         FROM cle_assignments a
         LEFT JOIN cle_courses c ON c.course_id = a.course_id
         WHERE a.updated_at > ? OR a.submission_status = 'unsubmitted'
         ORDER BY (a.due_date IS NULL) ASC, a.due_date ASC, a.updated_at DESC
         LIMIT 100`,
      )
      .all(sinceIso) as Array<{
      course_id: string;
      course_code: string | null;
      course_name: string | null;
      content_id: string;
      title: string;
      due_date: string | null;
      submission_status: string;
      submitted_at: string | null;
      score: number | null;
      possible_points: number | null;
      cle_url: string | null;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      courseId: r.course_id,
      courseCode: r.course_code,
      courseName: r.course_name,
      contentId: r.content_id,
      title: r.title,
      dueDate: r.due_date,
      submissionStatus: r.submission_status,
      submittedAt: r.submitted_at,
      score: r.score,
      possiblePoints: r.possible_points,
      cleUrl: r.cle_url,
      updatedAt: r.updated_at,
    }));
  }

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
  }) {
    const nowIso = new Date(params.nowMs).toISOString();
    const expiresAt = new Date(params.nowMs + params.config.batchTtlMinutes * 60_000).toISOString();

    return runInImmediateTx(this.db, () => {
      // Expire stale or previous in_progress batches for this bot
      const prevRows = this.db
        .prepare("SELECT batch_id FROM v2_review_batches WHERE bot_id = ? AND status = 'in_progress'")
        .all(params.botId) as Array<{ batch_id: string }>;
      const expiredBatchIds = prevRows.map((r) => r.batch_id);
      if (expiredBatchIds.length > 0) {
        this.db
          .prepare(
            "UPDATE v2_review_batches SET status = 'expired', updated_at = ? WHERE bot_id = ? AND status = 'in_progress'",
          )
          .run(nowIso, params.botId);
      }

      const snapshotMaxRowid = this.computeSnapshotMaxRowid();
      const { botState, buckets, oldestPendingEffectiveTs, totalPendingMessages } =
        this.scanPendingForBot({
          botId: params.botId,
          snapshotMaxRowid,
          config: params.config,
          discordFilter: params.discordFilter,
          gmailFilter: params.gmailFilter,
          platforms: params.platforms,
          nowIso,
        });

      const tier1Buckets = buckets.filter((b) => b.triage.tier === 1);
      const tier2Buckets = buckets.filter((b) => b.triage.tier === 2);
      const tier3Buckets = buckets.filter((b) => b.triage.tier === 3);

      const scopeCfg = params.config.botScopes[params.botId];
      const includeCle = Boolean(scopeCfg?.includeCle) && (!params.platforms || params.platforms.includes('cle'));
      const cleSince = botState.lastCleAssignmentsSyncAt ?? botState.bootstrapAt;
      const cleAssignmentsDelta = includeCle ? this.queryCleAssignmentsDelta(cleSince) : [];

      const tier3SummaryByReason: Record<string, number> = {};
      for (const b of tier3Buckets) {
        tier3SummaryByReason[b.triage.reason] = (tier3SummaryByReason[b.triage.reason] ?? 0) + 1;
      }

      this.db
        .prepare(
          `INSERT INTO v2_review_batches (
             batch_id, bot_id, status, snapshot_max_rowid, started_at, expires_at,
             committed_at, total_conversations, tier1_count, tier2_count,
             tier3_skipped_count, cle_assignments_count, summary_json, updated_at
           ) VALUES (?, ?, 'in_progress', ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.batchId,
          params.botId,
          snapshotMaxRowid,
          nowIso,
          expiresAt,
          buckets.length,
          tier1Buckets.length,
          tier2Buckets.length,
          tier3Buckets.length,
          cleAssignmentsDelta.length,
          JSON.stringify({ tier3SummaryByReason }),
          nowIso,
        );

      const insertItem = this.db.prepare(
        `INSERT INTO v2_review_batch_items (
           batch_id, conversation_key, platform, tier, from_rowid, to_rowid,
           message_count, from_effective_ts, to_effective_ts,
           delivered_inline, viewed_detail, has_unread_pages,
           commit_status, skip_reason, triage_reason, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      const tier1Payloads: ReviewTier1ConversationPayload[] = [];
      let inlineBudgetRemaining = params.maxTier1InlineMessages;

      for (const b of tier1Buckets) {
        const firstEff = b.rawRows[0]!.row.effective_ts ?? b.rawRows[0]!.row.captured_at;
        const canFitInline = b.rawRows.length <= inlineBudgetRemaining;
        let deliveredInline = 0;
        let viewedDetail = 0;
        let hasUnreadPages = 1;
        let messages: ReviewThreadMessageItem[] = [];

        if (canFitInline) {
          messages = this.buildThreadMessageItems(b.rawRows);
          inlineBudgetRemaining -= messages.length;
          deliveredInline = 1;
          viewedDetail = 1;
          hasUnreadPages = 0;
        }

        insertItem.run(
          params.batchId,
          b.conv.conversationKey,
          b.conv.platform,
          1,
          b.fromRowid,
          b.toRowid,
          b.rawRows.length,
          firstEff,
          b.lastEffectiveTs,
          deliveredInline,
          viewedDetail,
          hasUnreadPages,
          'pending',
          null,
          b.triage.reason,
          nowIso,
        );

        tier1Payloads.push({
          conversationKey: b.conv.conversationKey,
          platform: b.conv.platform,
          scope: b.conv.scope,
          spaceId: b.conv.spaceId,
          spaceName: b.conv.spaceName,
          channelName: b.conv.channelName,
          triageReason: b.triage.reason,
          fromRowid: b.fromRowid,
          toRowid: b.toRowid,
          totalMessages: b.rawRows.length,
          deliveredCount: messages.length,
          hasMore: hasUnreadPages === 1,
          hasUnreadPages: hasUnreadPages === 1,
          channelJumpUrl: buildConversationJumpUrl({
            platform: b.conv.platform,
            scope: b.conv.scope,
            spaceId: b.conv.spaceId,
            channelId: b.conv.channelId,
            conversationKey: b.conv.conversationKey,
            fallbackJumpUrl: b.conv.messages.find((m) => m.jumpUrl)?.jumpUrl ?? null,
          }),
          messages,
        });
      }

      for (const b of tier2Buckets) {
        const firstEff = b.rawRows[0]!.row.effective_ts ?? b.rawRows[0]!.row.captured_at;
        insertItem.run(
          params.batchId,
          b.conv.conversationKey,
          b.conv.platform,
          2,
          b.fromRowid,
          b.toRowid,
          b.rawRows.length,
          firstEff,
          b.lastEffectiveTs,
          0,
          0,
          0,
          'pending',
          null,
          b.triage.reason,
          nowIso,
        );
      }

      for (const b of tier3Buckets) {
        const firstEff = b.rawRows[0]!.row.effective_ts ?? b.rawRows[0]!.row.captured_at;
        insertItem.run(
          params.batchId,
          b.conv.conversationKey,
          b.conv.platform,
          3,
          b.fromRowid,
          b.toRowid,
          b.rawRows.length,
          firstEff,
          b.lastEffectiveTs,
          0,
          0,
          0,
          'auto_skipped_tier3',
          b.triage.reason,
          b.triage.reason,
          nowIso,
        );
      }

      const tier2DigestYaml = params.includeTier2Digest
        ? buildTier2DigestYaml(
            tier2Buckets.map((b) => ({
              conversationKey: b.conv.conversationKey,
              platform: b.conv.platform,
              spaceName: b.conv.spaceName,
              channelName: b.conv.channelName,
              jumpUrl: buildConversationJumpUrl({
                platform: b.conv.platform,
                scope: b.conv.scope,
                spaceId: b.conv.spaceId,
                channelId: b.conv.channelId,
                conversationKey: b.conv.conversationKey,
                fallbackJumpUrl: b.conv.messages.find((m) => m.jumpUrl)?.jumpUrl ?? null,
              }),
              messages: b.conv.messages,
            })),
            {
              maxPreviewsPerConv: params.config.tier2MaxPreviewMessages,
              maxPreviewChars: Math.max(60, Math.floor(params.config.tier2MaxDigestCharsPerConv / 2)),
            },
          )
        : '';

      const lastSuccessMs = botState.lastSuccessfulAt ? Date.parse(botState.lastSuccessfulAt) : Number.NaN;
      const isCatchupRun =
        Number.isFinite(lastSuccessMs) && params.nowMs - lastSuccessMs > 28 * 3_600_000;

      return {
        result: {
          batchId: params.batchId,
          botId: params.botId,
          snapshotMaxRowid,
          catchupInfo: {
            isCatchupRun,
            oldestPendingEffectiveTs,
            lastSuccessfulReviewAt: botState.lastSuccessfulAt,
          },
          counts: {
            tier1Conversations: tier1Buckets.length,
            tier2Conversations: tier2Buckets.length,
            tier3AutoSkipped: tier3Buckets.length,
            totalPendingMessages,
          },
          tier3SummaryByReason,
          tier1: tier1Payloads,
          tier2DigestYaml,
          cleAssignmentsDelta,
        },
        expiredBatchIds,
      };
    });
  }

  readThread(params: ReviewReadThreadInput & { nowIso: string }): ReviewReadThreadResult {
    return runInImmediateTx(this.db, () => {
      const batch = this.db
        .prepare('SELECT batch_id, bot_id, status FROM v2_review_batches WHERE batch_id = ?')
        .get(params.batchId) as { batch_id: string; bot_id: string; status: string } | undefined;
      if (!batch) {
        throw new ReviewGuardError('batch_not_found', `Batch not found: ${params.batchId}`, 404);
      }
      if (batch.bot_id !== params.botId) {
        throw new ReviewGuardError('bot_mismatch', 'Batch belongs to a different bot', 403);
      }
      if (batch.status !== 'in_progress') {
        throw new ReviewGuardError('batch_not_in_progress', `Batch is ${batch.status}`, 409);
      }

      const item = this.db
        .prepare(
          `SELECT i.*, c.space_name, c.channel_name
           FROM v2_review_batch_items i
           LEFT JOIN conversations c ON c.conversation_key = i.conversation_key
           WHERE i.batch_id = ? AND i.conversation_key = ?`,
        )
        .get(params.batchId, params.conversationKey) as
        | {
            platform: string;
            tier: number;
            from_rowid: number;
            to_rowid: number;
            space_name: string | null;
            channel_name: string | null;
          }
        | undefined;
      if (!item) {
        throw new ReviewGuardError(
          'invalid_argument',
          `Conversation ${params.conversationKey} is not part of batch ${params.batchId}`,
          404,
        );
      }

      const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 100)));
      const lowerRowid = Math.max(Number(item.from_rowid), Math.floor(params.afterRowid ?? 0));

      const rawRows = this.db
        .prepare(
          `SELECT
             m.rowid, m.platform, m.conversation_key, m.message_id, m.sort_key,
             m.author_id, m.author_name, m.author_is_bot, m.is_self, m.mentions_self,
             m.mentioned_user_ids_json, m.content, m.attachments_json,
             m.reply_to_message_id, m.reply_to_author_name, m.reply_to_content_preview,
             m.timestamp, m.captured_at, m.effective_ts, m.jump_url,
             c.scope, c.space_id, c.space_name, c.channel_id, c.channel_name,
             c.crawl_policy AS conv_crawl_policy,
             COALESCE(s.crawl_policy, 'default') AS space_crawl_policy,
             e.envelope_json
           FROM messages m
           JOIN conversations c ON c.conversation_key = m.conversation_key
           LEFT JOIN spaces s ON s.platform = c.platform AND s.space_id = c.space_id
           LEFT JOIN v2_envelopes e ON e.source = m.platform AND e.item_key = m.message_id
           WHERE m.conversation_key = ?
             AND m.is_deleted = 0
             AND m.rowid > ?
             AND m.rowid <= ?
           ORDER BY m.rowid ASC
           LIMIT ?`,
        )
        .all(params.conversationKey, lowerRowid, Number(item.to_rowid), limit + 1) as unknown as RawMessageJoinedRow[];

      const hasMore = rawRows.length > limit;
      const sliced = hasMore ? rawRows.slice(0, limit) : rawRows;
      const nextAfterRowid =
        hasMore && sliced.length > 0 ? Number(sliced[sliced.length - 1]!.rowid) : null;

      // Sort chronologically for AI reading within page
      const sortedForDisplay = [...sliced].sort((a, b) => {
        const ea = a.effective_ts ?? a.timestamp ?? a.captured_at;
        const eb = b.effective_ts ?? b.timestamp ?? b.captured_at;
        if (ea !== eb) return ea.localeCompare(eb);
        return a.sort_key.localeCompare(b.sort_key);
      });

      const messages = this.buildThreadMessageItems(
        sortedForDisplay.map((row) => ({ row, meta: extractEnvelopeMeta(row.envelope_json) })),
      );

      this.db
        .prepare(
          `UPDATE v2_review_batch_items
           SET viewed_detail = 1,
               has_unread_pages = CASE WHEN ? = 0 THEN 0 ELSE has_unread_pages END,
               updated_at = ?
           WHERE batch_id = ? AND conversation_key = ?`,
        )
        .run(hasMore ? 1 : 0, params.nowIso, params.batchId, params.conversationKey);

      const coverage = this.historyStore
        ? this.historyStore.getChannelCoverage(params.conversationKey)
        : undefined;

      return {
        batchId: params.batchId,
        conversationKey: params.conversationKey,
        platform: item.platform,
        spaceName: item.space_name,
        channelName: item.channel_name,
        tier: item.tier as ReviewTier,
        fromRowid: Number(item.from_rowid),
        toRowid: Number(item.to_rowid),
        returnedCount: messages.length,
        hasMore,
        nextAfterRowid,
        messages,
        ...(coverage ? { coverage } : {}),
      };
    });
  }

  commitBatch(params: {
    botId: string;
    batchId: string;
    config: ReviewConfig;
    defaultTier2Decision: 'reviewed' | 'skipped' | 'deferred';
    defaultTier2Reason?: string;
    decisions: readonly ReviewCommitDecisionInput[];
    note?: string;
    nowIso: string;
  }): ReviewCommitResult {
    return runInImmediateTx(this.db, () => {
      const batch = this.db
        .prepare('SELECT * FROM v2_review_batches WHERE batch_id = ?')
        .get(params.batchId) as
        | {
            batch_id: string;
            bot_id: string;
            status: string;
            snapshot_max_rowid: number;
            started_at: string;
            cle_assignments_count: number;
          }
        | undefined;
      if (!batch) {
        throw new ReviewGuardError('batch_not_found', `Batch not found: ${params.batchId}`, 404);
      }
      if (batch.bot_id !== params.botId) {
        throw new ReviewGuardError('bot_mismatch', 'Batch belongs to a different bot', 403);
      }
      if (batch.status !== 'in_progress') {
        throw new ReviewGuardError('batch_not_in_progress', `Batch is ${batch.status}`, 409);
      }

      const items = this.db
        .prepare('SELECT * FROM v2_review_batch_items WHERE batch_id = ?')
        .all(params.batchId) as Array<{
        conversation_key: string;
        platform: string;
        tier: number;
        from_rowid: number;
        to_rowid: number;
        message_count: number;
        to_effective_ts: string | null;
        viewed_detail: number;
        has_unread_pages: number;
        commit_status: string;
        skip_reason: string | null;
      }>;

      const decisionByConv = new Map<string, ReviewCommitDecisionInput>();
      for (const d of params.decisions) {
        decisionByConv.set(d.conversationKey, d);
      }

      const resolvedItems: Array<{
        item: (typeof items)[number];
        finalStatus: ReviewCommitStatus;
        skipReason: string | null;
      }> = [];

      let tier1Total = 0;
      let tier1Skipped = 0;
      const tier1SkipReasons = new Set<string>();

      for (const item of items) {
        if (item.tier === 3) {
          resolvedItems.push({
            item,
            finalStatus: 'auto_skipped_tier3',
            skipReason: item.skip_reason,
          });
          continue;
        }

        const explicit = decisionByConv.get(item.conversation_key);

        if (item.tier === 1) {
          tier1Total += 1;
          if (item.has_unread_pages === 1) {
            if (explicit && explicit.status !== 'deferred') {
              throw new ReviewGuardError(
                'unread_tier1_cannot_commit',
                `Tier 1 conversation "${item.conversation_key}" has unread pages; call review_read_thread before committing as ${explicit.status}`,
                409,
              );
            }
            resolvedItems.push({
              item,
              finalStatus: 'deferred',
              skipReason: 'unread_pages_auto_deferred',
            });
            continue;
          }

          const targetStatus: ReviewCommitStatus = explicit?.status ?? 'reviewed';
          if (targetStatus === 'skipped') {
            const reason = explicit?.reason?.trim() ?? '';
            if (!reason) {
              throw new ReviewGuardError(
                'tier1_skip_reason_required',
                `Tier 1 conversation "${item.conversation_key}" cannot be skipped without a non-empty reason`,
                400,
              );
            }
            tier1Skipped += 1;
            tier1SkipReasons.add(reason);
            resolvedItems.push({ item, finalStatus: 'skipped', skipReason: reason });
          } else if (targetStatus === 'deferred') {
            resolvedItems.push({
              item,
              finalStatus: 'deferred',
              skipReason: explicit?.reason?.trim() || null,
            });
          } else {
            resolvedItems.push({ item, finalStatus: 'reviewed', skipReason: null });
          }
          continue;
        }

        // Tier 2
        const t2Status: ReviewCommitStatus = explicit?.status ?? params.defaultTier2Decision;
        const t2Reason =
          t2Status === 'skipped'
            ? explicit?.reason?.trim() || params.defaultTier2Reason?.trim() || 'digest_no_action_needed'
            : explicit?.reason?.trim() || null;
        resolvedItems.push({ item, finalStatus: t2Status, skipReason: t2Reason });
      }

      const suspiciousBulkSkipDetected =
        tier1Total >= params.config.suspiciousBulkSkipThreshold &&
        tier1Skipped === tier1Total &&
        tier1SkipReasons.size <= 1;

      if (suspiciousBulkSkipDetected && params.config.blockSuspiciousBulkSkip) {
        throw new ReviewGuardError(
          'suspicious_bulk_skip_blocked',
          `Blocked suspicious bulk skip of all ${tier1Total} Tier 1 conversations in batch ${params.batchId}`,
          409,
        );
      }

      const updateItemStmt = this.db.prepare(
        `UPDATE v2_review_batch_items
         SET commit_status = ?, skip_reason = ?, updated_at = ?
         WHERE batch_id = ? AND conversation_key = ?`,
      );

      const upsertCursorStmt = this.db.prepare(
        `INSERT INTO v2_review_cursors (
           bot_id, conversation_key, platform, last_reviewed_rowid,
           last_reviewed_captured_at, last_reviewed_effective_ts, last_reviewed_message_id,
           last_batch_id, last_status, skip_reason, reviewed_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, conversation_key) DO UPDATE SET
           last_reviewed_rowid = MAX(v2_review_cursors.last_reviewed_rowid, excluded.last_reviewed_rowid),
           last_reviewed_captured_at = CASE
             WHEN excluded.last_reviewed_rowid >= v2_review_cursors.last_reviewed_rowid
             THEN excluded.last_reviewed_captured_at
             ELSE v2_review_cursors.last_reviewed_captured_at
           END,
           last_reviewed_effective_ts = CASE
             WHEN excluded.last_reviewed_rowid >= v2_review_cursors.last_reviewed_rowid
             THEN excluded.last_reviewed_effective_ts
             ELSE v2_review_cursors.last_reviewed_effective_ts
           END,
           last_reviewed_message_id = CASE
             WHEN excluded.last_reviewed_rowid >= v2_review_cursors.last_reviewed_rowid
             THEN excluded.last_reviewed_message_id
             ELSE v2_review_cursors.last_reviewed_message_id
           END,
           last_batch_id = excluded.last_batch_id,
           last_status = excluded.last_status,
           skip_reason = excluded.skip_reason,
           reviewed_at = excluded.reviewed_at,
           updated_at = excluded.updated_at`,
      );

      const counts = {
        reviewed: 0,
        skipped: 0,
        autoSkippedTier3: 0,
        deferred: 0,
      };
      let cursorsAdvanced = 0;
      const snapshotCap = Number(batch.snapshot_max_rowid);

      for (const { item, finalStatus, skipReason } of resolvedItems) {
        updateItemStmt.run(finalStatus, skipReason, params.nowIso, params.batchId, item.conversation_key);

        if (finalStatus === 'reviewed') counts.reviewed += 1;
        else if (finalStatus === 'skipped') counts.skipped += 1;
        else if (finalStatus === 'auto_skipped_tier3') counts.autoSkippedTier3 += 1;
        else counts.deferred += 1;

        if (finalStatus !== 'deferred') {
          const safeToRowid = Math.min(Number(item.to_rowid), snapshotCap);
          const msgRow = this.db
            .prepare('SELECT message_id, captured_at, effective_ts FROM messages WHERE rowid = ?')
            .get(safeToRowid) as
            | { message_id?: string; captured_at?: string; effective_ts?: string | null }
            | undefined;

          upsertCursorStmt.run(
            params.botId,
            item.conversation_key,
            item.platform,
            safeToRowid,
            msgRow?.captured_at ?? null,
            msgRow?.effective_ts ?? item.to_effective_ts,
            msgRow?.message_id ?? null,
            params.batchId,
            finalStatus,
            skipReason,
            params.nowIso,
            params.nowIso,
          );
          cursorsAdvanced += 1;
        }
      }

      this.db
        .prepare(
          `UPDATE v2_review_batches
           SET status = 'committed',
               committed_at = ?,
               summary_json = ?,
               updated_at = ?
           WHERE batch_id = ?`,
        )
        .run(
          params.nowIso,
          JSON.stringify({
            counts,
            cursorsAdvanced,
            suspiciousBulkSkipDetected,
            ...(params.note ? { note: params.note } : {}),
          }),
          params.nowIso,
          params.batchId,
        );

      const scopeCfg = params.config.botScopes[params.botId];
      this.ensureBotStateRow(params.botId, params.nowIso);
      if (scopeCfg?.includeCle) {
        this.db
          .prepare(
            `UPDATE v2_review_bot_states
             SET last_successful_batch_id = ?,
                 last_successful_at = ?,
                 last_cle_assignments_sync_at = ?,
                 updated_at = ?
             WHERE bot_id = ?`,
          )
          .run(params.batchId, params.nowIso, batch.started_at, params.nowIso, params.botId);
      } else {
        this.db
          .prepare(
            `UPDATE v2_review_bot_states
             SET last_successful_batch_id = ?,
                 last_successful_at = ?,
                 updated_at = ?
             WHERE bot_id = ?`,
          )
          .run(params.batchId, params.nowIso, params.nowIso, params.botId);
      }

      return {
        ok: true,
        batchId: params.batchId,
        botId: params.botId,
        committedAt: params.nowIso,
        counts,
        cursorsAdvanced,
        suspiciousBulkSkipDetected,
      };
    });
  }

  getStatusSummary(params: {
    config: ReviewConfig;
    botDirectory: Record<string, BotDirectoryEntry>;
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
    nowMs: number;
  }): ReviewBotStatusSummary[] {
    const nowIso = new Date(params.nowMs).toISOString();
    const snapshotMaxRowid = this.computeSnapshotMaxRowid();
    const staleThresholdMs = params.config.staleAlertHours * 3_600_000;

    const botIds = [
      ...new Set([
        ...params.config.allowedBotIds,
        ...Object.keys(params.config.botScopes),
      ]),
    ].sort();

    return botIds.map((botId) => {
      const { botState, buckets, oldestPendingEffectiveTs, totalPendingMessages } =
        this.scanPendingForBot({
          botId,
          snapshotMaxRowid,
          config: params.config,
          discordFilter: params.discordFilter,
          gmailFilter: params.gmailFilter,
          nowIso,
        });

      let pendingTier1Count = 0;
      let pendingTier2Count = 0;
      let pendingTier3Count = 0;
      const pendingByPlatform: Record<string, number> = {};

      for (const b of buckets) {
        if (b.triage.tier === 1) pendingTier1Count += 1;
        else if (b.triage.tier === 2) pendingTier2Count += 1;
        else pendingTier3Count += 1;

        if (b.triage.tier !== 3) {
          pendingByPlatform[b.conv.platform] =
            (pendingByPlatform[b.conv.platform] ?? 0) + b.rawRows.length;
        }
      }

      const oldestMs = oldestPendingEffectiveTs ? Date.parse(oldestPendingEffectiveTs) : Number.NaN;
      const lastSuccessMs = botState.lastSuccessfulAt ? Date.parse(botState.lastSuccessfulAt) : Number.NaN;
      const hasReviewablePending = pendingTier1Count + pendingTier2Count > 0;
      const oldestExceeded =
        hasReviewablePending && Number.isFinite(oldestMs) && params.nowMs - oldestMs > staleThresholdMs;
      const lastSuccessExceeded =
        hasReviewablePending &&
        Number.isFinite(lastSuccessMs) &&
        params.nowMs - lastSuccessMs > staleThresholdMs + 2 * 3_600_000;

      const activeBatch =
        this.listBatches({ botId, status: 'in_progress', limit: 1 })[0] ?? null;
      const lastBatch = this.listBatches({ botId, limit: 1 })[0] ?? null;
      const scopeCfg = params.config.botScopes[botId];

      return {
        botId,
        botDisplayName: resolveBotDisplayName(botId, params.botDirectory),
        role: scopeCfg?.role ?? 'domain',
        bootstrapRowid: botState.bootstrapRowid,
        bootstrapAt: botState.bootstrapAt,
        lastSuccessfulBatchId: botState.lastSuccessfulBatchId,
        lastSuccessfulAt: botState.lastSuccessfulAt,
        lastCleAssignmentsSyncAt: botState.lastCleAssignmentsSyncAt,
        pendingTier1Count,
        pendingTier2Count,
        pendingTier3Count,
        pendingMessagesCount: totalPendingMessages,
        pendingByPlatform,
        oldestPendingEffectiveTs,
        isStale24h: oldestExceeded || lastSuccessExceeded,
        activeBatch,
        lastBatch,
      };
    });
  }

  listCursors(params: {
    botId?: string;
    platform?: string;
    onlyPending?: boolean;
    config: ReviewConfig;
    discordFilter?: TriageDiscordFilterHints;
    gmailFilter?: TriageGmailFilterHints;
    limit?: number;
    offset?: number;
  }): { total: number; cursors: ReviewCursorRecord[] } {
    const nowIso = new Date().toISOString();
    const snapshotMaxRowid = this.computeSnapshotMaxRowid();
    const targetBots = params.botId
      ? [params.botId]
      : [...new Set([...params.config.allowedBotIds, ...Object.keys(params.config.botScopes)])];

    const pendingByBotConv = new Map<
      string,
      { count: number; oldestEff: string | null }
    >();

    for (const botId of targetBots) {
      const { buckets } = this.scanPendingForBot({
        botId,
        snapshotMaxRowid,
        config: params.config,
        discordFilter: params.discordFilter,
        gmailFilter: params.gmailFilter,
        platforms: params.platform ? [params.platform as ReviewPlatform] : undefined,
        nowIso,
      });
      for (const b of buckets) {
        const eff = b.rawRows[0]!.row.effective_ts ?? b.rawRows[0]!.row.captured_at;
        pendingByBotConv.set(`${botId}::${b.conv.conversationKey}`, {
          count: b.rawRows.length,
          oldestEff: eff,
        });
      }
    }

    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    if (params.botId) {
      where.push('rc.bot_id = ?');
      sqlParams.push(params.botId);
    }
    if (params.platform) {
      where.push('rc.platform = ?');
      sqlParams.push(params.platform);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const cursorRows = this.db
      .prepare(
        `SELECT rc.*, c.scope, c.space_id, c.space_name, c.channel_name,
                c.crawl_policy AS conv_crawl_policy,
                COALESCE(s.crawl_policy, 'default') AS space_crawl_policy
         FROM v2_review_cursors rc
         LEFT JOIN conversations c ON c.conversation_key = rc.conversation_key
         LEFT JOIN spaces s ON s.platform = c.platform AND s.space_id = c.space_id
         ${whereSql}
         ORDER BY rc.updated_at DESC`,
      )
      .all(...sqlParams) as Array<{
      bot_id: string;
      conversation_key: string;
      platform: string;
      last_reviewed_rowid: number;
      last_reviewed_captured_at: string | null;
      last_reviewed_effective_ts: string | null;
      last_reviewed_message_id: string | null;
      last_batch_id: string | null;
      last_status: string;
      skip_reason: string | null;
      reviewed_at: string;
      updated_at: string;
      scope: string | null;
      space_id: string | null;
      space_name: string | null;
      channel_name: string | null;
      conv_crawl_policy: string | null;
      space_crawl_policy: string | null;
    }>;

    const merged = new Map<string, ReviewCursorRecord>();
    for (const r of cursorRows) {
      const key = `${r.bot_id}::${r.conversation_key}`;
      const pend = pendingByBotConv.get(key);
      const effPolicy =
        normalizeCrawlPolicy(r.conv_crawl_policy) === 'excluded' ||
        normalizeCrawlPolicy(r.space_crawl_policy) === 'excluded'
          ? 'excluded'
          : normalizeCrawlPolicy(r.conv_crawl_policy) === 'priority' ||
              normalizeCrawlPolicy(r.space_crawl_policy) === 'priority'
            ? 'priority'
            : 'default';
      merged.set(key, {
        botId: r.bot_id,
        conversationKey: r.conversation_key,
        platform: r.platform,
        lastReviewedRowid: Number(r.last_reviewed_rowid),
        lastReviewedCapturedAt: r.last_reviewed_captured_at,
        lastReviewedEffectiveTs: r.last_reviewed_effective_ts,
        lastReviewedMessageId: r.last_reviewed_message_id,
        lastBatchId: r.last_batch_id,
        lastStatus: r.last_status as ReviewCursorStatus,
        skipReason: r.skip_reason,
        reviewedAt: r.reviewed_at,
        updatedAt: r.updated_at,
        scope: r.scope ?? undefined,
        spaceId: r.space_id,
        spaceName: r.space_name,
        channelName: r.channel_name,
        effectiveCrawlPolicy: effPolicy,
        pendingCount: pend?.count ?? 0,
        oldestPendingEffectiveTs: pend?.oldestEff ?? null,
      });
    }

    // Also include conversations with pending messages that have never been committed yet
    for (const [key, pend] of pendingByBotConv.entries()) {
      if (merged.has(key)) continue;
      const [botId, conversationKey] = key.split('::') as [string, string];
      const convMeta = this.db
        .prepare(
          `SELECT c.platform, c.scope, c.space_id, c.space_name, c.channel_name,
                  c.crawl_policy AS conv_crawl_policy, COALESCE(s.crawl_policy, 'default') AS space_crawl_policy
           FROM conversations c
           LEFT JOIN spaces s ON s.platform = c.platform AND s.space_id = c.space_id
           WHERE c.conversation_key = ?`,
        )
        .get(conversationKey) as
        | {
            platform: string;
            scope: string;
            space_id: string | null;
            space_name: string | null;
            channel_name: string | null;
            conv_crawl_policy: string | null;
            space_crawl_policy: string | null;
          }
        | undefined;
      const botState = this.getBotState(botId);
      const effPolicy =
        normalizeCrawlPolicy(convMeta?.conv_crawl_policy) === 'excluded' ||
        normalizeCrawlPolicy(convMeta?.space_crawl_policy) === 'excluded'
          ? 'excluded'
          : normalizeCrawlPolicy(convMeta?.conv_crawl_policy) === 'priority' ||
              normalizeCrawlPolicy(convMeta?.space_crawl_policy) === 'priority'
            ? 'priority'
            : 'default';
      merged.set(key, {
        botId,
        conversationKey,
        platform: convMeta?.platform ?? (conversationKey.split(':')[0] || 'discord'),
        lastReviewedRowid: botState?.bootstrapRowid ?? 0,
        lastReviewedCapturedAt: null,
        lastReviewedEffectiveTs: null,
        lastReviewedMessageId: null,
        lastBatchId: null,
        lastStatus: 'bootstrapped',
        skipReason: null,
        reviewedAt: botState?.bootstrapAt ?? nowIso,
        updatedAt: botState?.updatedAt ?? nowIso,
        scope: convMeta?.scope,
        spaceId: convMeta?.space_id ?? null,
        spaceName: convMeta?.space_name ?? null,
        channelName: convMeta?.channel_name ?? null,
        effectiveCrawlPolicy: effPolicy,
        pendingCount: pend.count,
        oldestPendingEffectiveTs: pend.oldestEff,
      });
    }

    let list = [...merged.values()];
    if (params.onlyPending) {
      list = list.filter((c) => (c.pendingCount ?? 0) > 0);
    }
    list.sort((a, b) => {
      const pa = a.pendingCount ?? 0;
      const pb = b.pendingCount ?? 0;
      if (pb !== pa) return pb - pa;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const total = list.length;
    const offset = Math.max(0, Math.floor(params.offset ?? 0));
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 50)));
    return {
      total,
      cursors: list.slice(offset, offset + limit),
    };
  }

  listBatches(params: {
    botId?: string;
    status?: ReviewBatchStatus;
    limit?: number;
  } = {}): ReviewBatchRecord[] {
    const where: string[] = [];
    const sqlParams: SQLInputValue[] = [];
    if (params.botId) {
      where.push('bot_id = ?');
      sqlParams.push(params.botId);
    }
    if (params.status) {
      where.push('status = ?');
      sqlParams.push(params.status);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit ?? 30)));
    sqlParams.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM v2_review_batches ${whereSql} ORDER BY started_at DESC LIMIT ?`)
      .all(...sqlParams) as Array<{
      batch_id: string;
      bot_id: string;
      status: string;
      snapshot_max_rowid: number;
      started_at: string;
      expires_at: string;
      committed_at: string | null;
      total_conversations: number;
      tier1_count: number;
      tier2_count: number;
      tier3_skipped_count: number;
      cle_assignments_count: number;
      summary_json: string;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      batchId: r.batch_id,
      botId: r.bot_id,
      status: r.status as ReviewBatchStatus,
      snapshotMaxRowid: Number(r.snapshot_max_rowid),
      startedAt: r.started_at,
      expiresAt: r.expires_at,
      committedAt: r.committed_at,
      totalConversations: Number(r.total_conversations),
      tier1Count: Number(r.tier1_count),
      tier2Count: Number(r.tier2_count),
      tier3SkippedCount: Number(r.tier3_skipped_count),
      cleAssignmentsCount: Number(r.cle_assignments_count),
      summary: JSON.parse(r.summary_json || '{}') as Record<string, unknown>,
      updatedAt: r.updated_at,
    }));
  }

  getBatchDetail(batchId: string): { batch: ReviewBatchRecord; items: ReviewBatchItemRecord[] } | null {
    const batch = this.db
      .prepare('SELECT * FROM v2_review_batches WHERE batch_id = ?')
      .get(batchId) as
      | {
          batch_id: string;
          bot_id: string;
          status: string;
          snapshot_max_rowid: number;
          started_at: string;
          expires_at: string;
          committed_at: string | null;
          total_conversations: number;
          tier1_count: number;
          tier2_count: number;
          tier3_skipped_count: number;
          cle_assignments_count: number;
          summary_json: string;
          updated_at: string;
        }
      | undefined;
    if (!batch) return null;

    const items = this.db
      .prepare(
        `SELECT i.*, c.space_name, c.channel_name
         FROM v2_review_batch_items i
         LEFT JOIN conversations c ON c.conversation_key = i.conversation_key
         WHERE i.batch_id = ?
         ORDER BY i.tier ASC, i.message_count DESC, i.conversation_key ASC`,
      )
      .all(batchId) as Array<{
      batch_id: string;
      conversation_key: string;
      platform: string;
      tier: number;
      from_rowid: number;
      to_rowid: number;
      message_count: number;
      from_effective_ts: string | null;
      to_effective_ts: string | null;
      delivered_inline: number;
      viewed_detail: number;
      has_unread_pages: number;
      commit_status: string;
      skip_reason: string | null;
      triage_reason: string;
      updated_at: string;
      space_name: string | null;
      channel_name: string | null;
    }>;

    return {
      batch: {
        batchId: batch.batch_id,
        botId: batch.bot_id,
        status: batch.status as ReviewBatchStatus,
        snapshotMaxRowid: Number(batch.snapshot_max_rowid),
        startedAt: batch.started_at,
        expiresAt: batch.expires_at,
        committedAt: batch.committed_at,
        totalConversations: Number(batch.total_conversations),
        tier1Count: Number(batch.tier1_count),
        tier2Count: Number(batch.tier2_count),
        tier3SkippedCount: Number(batch.tier3_skipped_count),
        cleAssignmentsCount: Number(batch.cle_assignments_count),
        summary: JSON.parse(batch.summary_json || '{}') as Record<string, unknown>,
        updatedAt: batch.updated_at,
      },
      items: items.map((i) => ({
        batchId: i.batch_id,
        conversationKey: i.conversation_key,
        platform: i.platform,
        tier: i.tier as ReviewTier,
        fromRowid: Number(i.from_rowid),
        toRowid: Number(i.to_rowid),
        messageCount: Number(i.message_count),
        fromEffectiveTs: i.from_effective_ts,
        toEffectiveTs: i.to_effective_ts,
        deliveredInline: i.delivered_inline === 1,
        viewedDetail: i.viewed_detail === 1,
        hasUnreadPages: i.has_unread_pages === 1,
        commitStatus: i.commit_status as ReviewCommitStatus,
        skipReason: i.skip_reason,
        triageReason: i.triage_reason,
        updatedAt: i.updated_at,
        spaceName: i.space_name,
        channelName: i.channel_name,
      })),
    };
  }
}
