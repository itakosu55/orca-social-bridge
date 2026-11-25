// ローカル常駐ブリッジ HTTP サーバー（127.0.0.1 のみバインド・Bearer 認証必須）
// エンドポイント:
//   GET  /v1/health         稼働・認証・SQLite・フィルタサマリ確認
//   POST /v1/events         拡張機能 / アダプタからのイベント・削除・反応・カバレッジ観測・セッション・ディレクトリ原子取込
//   GET  /v1/conversations  ローカル履歴の会話一覧取得
//   GET  /v1/messages       ローカル履歴のメッセージ一覧／前後文脈取得（カバレッジ・ジャンプURL付き）
//   GET  /v1/search         SQLite + FTS5 横断全文検索（1〜2文字 LIKE フォールバック対応）
//   GET  /v1/coverage       指定チャンネルのカバレッジ区間・オンラインセッション・欠損候補確認
//   GET  /v1/spaces         観測済みサーバー／スペース一覧とオプトイン状態確認
//   GET  /v1/pending        現在未反応待機中の会話メタ一覧（本文非含有）

import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  buildMessageSortKey,
  createSafeLogger,
  evaluateMessageEvent,
  JsonFilePendingStore,
  MemoryPendingStore,
  migrateLegacyHistoryJsonToSqlite,
  parseCoverageObservation,
  parseDirectoryUpdate,
  parseNormalizedActivityEvent,
  parseNormalizedMessageDeleteEvent,
  parseNormalizedMessageEvent,
  parseOnlineSessionEvent,
  PendingTracker,
  resolveDelayMs,
  resolveIsSelf,
  SqliteHistoryStore,
  type Clock,
  type ConversationScope,
  type CoverageObservation,
  type DirectoryUpdatePayload,
  type NormalizedActivityEvent,
  type NormalizedMessageDeleteEvent,
  type NormalizedMessageEvent,
  type OnlineSessionEvent,
  type OrcaWebhookPayload,
  type PendingGroup,
  type SafeLogger,
  type SearchSortOrder,
} from '@orca-social-bridge/core';
import {
  buildOrcaWebhookPayload,
  createWebhookDeliverer,
  extractSecretValuesForRedaction,
  type WebhookDeliverer,
} from '@orca-social-bridge/orca-sink';
import type { BridgeDaemonConfig } from './config.js';

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB（REST 50件 + ディレクトリ同期バッチ対応）
const BRIDGE_VERSION = '0.3.0';

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * タイミング攻撃に耐性のあるトークン比較を行う。
 */
export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): 'ok' | 'missing' | 'invalid' {
  if (!authHeader || authHeader.trim().length === 0) {
    return 'missing';
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !match[1]) {
    return 'invalid';
  }
  const provided = match[1].trim();
  const a = sha256Digest(provided);
  const b = sha256Digest(expectedToken);
  return timingSafeEqual(a, b) ? 'ok' : 'invalid';
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'リクエストボディが上限（2 MiB）を超えています' };
    }
    chunks.push(buf);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return { ok: false, status: 400, error: 'リクエストボディが空です' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'JSON パースに失敗しました' };
  }
}

function parseOptionalBoolParam(value: string | null): boolean | undefined {
  if (value === null || value.trim() === '') return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  return undefined;
}

function messageSortKey(ev: NormalizedMessageEvent): string {
  return buildMessageSortKey(ev.message.id, ev.message.timestamp, ev.message.capturedAt).sortKey;
}

export interface BridgeServerDeps {
  config: BridgeDaemonConfig;
  logger?: SafeLogger;
  clock?: Clock;
  deliver?: WebhookDeliverer;
  onWebhookPayload?: (payload: OrcaWebhookPayload) => void;
}

export interface IngestSummary {
  accepted: number;
  forwarded: number;
  canceled: number;
  canceledByActivity: number;
  activitiesAccepted: number;
  storedOnly: number;
  duplicates: number;
  deletionsApplied: number;
  coverageUpdated: number;
  sessionsUpdated: number;
  directoryUpdated: number;
  rejected: number;
  errors: string[];
}

export interface BridgeServerHandle {
  readonly server: Server;
  readonly store: SqliteHistoryStore;
  readonly tracker: PendingTracker;
  readonly logger: SafeLogger;
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  ingestRawEvents(rawItems: readonly unknown[]): IngestSummary;
  ingestRawBody(rawBody: unknown): IngestSummary;
  getStats(): Record<string, unknown>;
}

/**
 * ローカル常駐ブリッジ HTTP サーバーを構築する。
 */
export function createBridgeServer(deps: BridgeServerDeps): BridgeServerHandle {
  const { config } = deps;
  const secretRedactions = extractSecretValuesForRedaction(config.orcaWebhookSecret);
  const logger =
    deps.logger ??
    createSafeLogger(
      [config.bridgeToken, config.orcaWebhookUrl, ...secretRedactions].filter((s) => s.length > 0),
    );
  logger.registerSecret(config.bridgeToken);
  if (config.orcaWebhookUrl) {
    logger.registerSecret(config.orcaWebhookUrl);
  }
  for (const secretVal of secretRedactions) {
    logger.registerSecret(secretVal);
  }

  const startedAtMs = Date.now();

  const store = new SqliteHistoryStore({
    dbPath: config.dbFile ?? ':memory:',
    retentionDays: config.dbRetentionDays,
    logger,
  });

  // Phase 1 history.json が存在すれば初回起動時に冪等な自動移行を実施
  if (config.historyFile) {
    migrateLegacyHistoryJsonToSqlite(store, config.historyFile, logger);
  }
  // 前回異常終了時に開きっぱなしだったオンラインセッションを閉じる
  store.closeStaleOpenSessions('daemon_restarted');

  const pendingStore = config.pendingFile
    ? new JsonFilePendingStore(config.pendingFile, logger)
    : new MemoryPendingStore();

  const deliver =
    deps.deliver ??
    createWebhookDeliverer({
      url: config.orcaWebhookUrl,
      secret: config.orcaWebhookSecret,
      dryRun: config.dryRun,
      maxAttempts: config.webhookMaxAttempts,
      logger,
    });

  let webhookDelivered = 0;
  let webhookFailed = 0;

  /**
   * 30 分待機後の送信直前に SQLite の最新状態（削除・編集・自分返信・リアクション/スレッド反応）を再検証する。
   */
  function verifyPendingGroupBeforeDispatch(group: PendingGroup): PendingGroup | null {
    const msgIds = group.messages.map((m) => m.message.id);
    const statusMap = store.getMessagesStatus(group.conversationKey, msgIds);

    // 1. 削除済みメッセージを除外し、編集済み本文・編集時刻を最新化する
    let remaining = group.messages
      .filter((ev) => !statusMap.get(ev.message.id)?.isDeleted)
      .map((ev) => {
        const st = statusMap.get(ev.message.id);
        if (!st) return ev;
        if (st.content !== ev.message.content || st.editedTimestamp !== ev.message.editedTimestamp) {
          return {
            ...ev,
            message: {
              ...ev.message,
              content: st.content,
              ...(st.editedTimestamp ? { editedTimestamp: st.editedTimestamp } : {}),
            },
          };
        }
        return ev;
      });

    if (remaining.length === 0) return null;

    // 2. SQLite に保存済みの同一会話での自分発言（backfill / 再接続同期含む）があればそれ以前の保留を除外
    const latestSelfSortKey = store.getLatestSelfMessageSortKey(
      group.conversationKey,
      config.filter.selfUserIds,
    );
    if (latestSelfSortKey) {
      remaining = remaining.filter((ev) => messageSortKey(ev) > latestSelfSortKey);
      if (remaining.length === 0) return null;
    }

    // 3. owner_activities（リアクション・スレッド作成・スレッド内返信）および対象メッセージ起点スレッド内での自分発言を照合
    const ownerActivities = store.listOwnerActivitiesForConversation(group.platform, group.conversationKey);
    const reactedIds = new Set(ownerActivities.map((a) => a.targetMessageId));
    for (const ev of remaining) {
      if (store.hasSelfMessageInThread(ev.message.id, group.platform, config.filter.selfUserIds)) {
        reactedIds.add(ev.message.id);
      }
    }

    const matchedReacted = remaining.filter((ev) => reactedIds.has(ev.message.id));
    if (matchedReacted.length > 0) {
      if (config.reactionCancelScope === 'conversation') {
        return null;
      }
      if (config.reactionCancelScope === 'message_only') {
        remaining = remaining.filter((ev) => !reactedIds.has(ev.message.id));
      } else {
        // up_to_message: 反応済みメッセージのうち最新の sortKey 以前をまとめて除外
        let maxReactedSortKey = '';
        for (const ev of matchedReacted) {
          const sk = messageSortKey(ev);
          if (sk > maxReactedSortKey) maxReactedSortKey = sk;
        }
        remaining = remaining.filter((ev) => messageSortKey(ev) > maxReactedSortKey);
      }
    }

    if (remaining.length === 0) return null;
    return {
      ...group,
      messages: remaining,
    };
  }

  const tracker = new PendingTracker({
    unrepliedDelayMs: config.unrepliedDelayMs,
    maxWaitMs: config.unrepliedMaxWaitMs,
    pendingMaxAgeMs: config.pendingMaxAgeMs,
    startupGraceMs: config.startupGraceMs,
    reactionCancelScope: config.reactionCancelScope,
    resolveDelayMs: (event, reason) =>
      resolveDelayMs(event, reason, {
        unrepliedDelayMs: config.unrepliedDelayMs,
        overrides: config.timingOverrides,
      }),
    beforeDispatch: verifyPendingGroupBeforeDispatch,
    store: pendingStore,
    clock: deps.clock,
    logger,
    onDue: async ({ group }) => {
      const excludeIds = new Set(group.messages.map((m) => m.message.id));
      const recentContext = store.buildRecentContext(group.conversationKey, excludeIds, {
        maxMessages: config.webhookContextMaxMessages,
        maxChars: config.webhookContextMaxChars,
      });
      const nowMs = deps.clock ? deps.clock.now() : Date.now();
      const payload = buildOrcaWebhookPayload(group, recentContext, nowMs);
      deps.onWebhookPayload?.(payload);
      const result = await deliver(payload);
      if (result === 'sent' || result === 'dry-run') {
        webhookDelivered += 1;
      } else {
        webhookFailed += 1;
      }
    },
  });

  const ingestStats = {
    eventsReceived: 0,
    eventsRejected: 0,
    eventsForwarded: 0,
    eventsCanceledByOwner: 0,
    canceledByActivity: 0,
    activitiesAccepted: 0,
    eventsStoredOnly: 0,
    deletionsApplied: 0,
    coverageObservations: 0,
    sessionEvents: 0,
  };

  function resolveActivityIsSelf(activity: NormalizedActivityEvent): boolean {
    if (activity.isSelf) return true;
    return Boolean(activity.actorId && config.filter.selfUserIds.includes(activity.actorId));
  }

  function cancelParentThreadStarterIfAny(event: NormalizedMessageEvent): number {
    const parentId = event.channel.parentId ?? store.getParentChannelId(event.conversationKey);
    const occurredAt = event.message.timestamp ?? event.message.capturedAt;

    if (parentId) {
      const parentConvKey = `${event.platform}:channel:${parentId}`;
      store.recordOwnerActivity({
        platform: event.platform,
        conversationKey: parentConvKey,
        targetMessageId: event.channel.id,
        activityType: 'thread_reply',
        occurredAt,
      });
      return tracker.cancelByActivity({
        conversationKey: parentConvKey,
        targetMessageId: event.channel.id,
        scope: config.reactionCancelScope,
      });
    }

    // 親チャンネル ID が未登録でも、保留メッセージ群に threadId と一致する起点メッセージがあれば保険キャンセル
    return tracker.cancelByTargetMessageId(event.channel.id, config.reactionCancelScope);
  }

  function ingestParsedBatch(input: {
    rawEvents: readonly unknown[];
    rawDeletions: readonly unknown[];
    rawActivities: readonly unknown[];
    rawCoverage: readonly unknown[];
    rawSessions: readonly unknown[];
    rawDirectory: unknown;
  }): IngestSummary {
    const summary: IngestSummary = {
      accepted: 0,
      forwarded: 0,
      canceled: 0,
      canceledByActivity: 0,
      activitiesAccepted: 0,
      storedOnly: 0,
      duplicates: 0,
      deletionsApplied: 0,
      coverageUpdated: 0,
      sessionsUpdated: 0,
      directoryUpdated: 0,
      rejected: 0,
      errors: [],
    };

    const validEvents: NormalizedMessageEvent[] = [];
    for (const raw of input.rawEvents) {
      const parsed = parseNormalizedMessageEvent(raw);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validEvents.push(parsed.value);
    }

    const validDeletions: NormalizedMessageDeleteEvent[] = [];
    for (const rawDel of input.rawDeletions) {
      const parsed = parseNormalizedMessageDeleteEvent(rawDel);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validDeletions.push(parsed.value);
    }

    const validSelfActivities: NormalizedActivityEvent[] = [];
    for (const rawAct of input.rawActivities) {
      const parsed = parseNormalizedActivityEvent(rawAct);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      // 第三者の反応イベントは SQLite へもログへも一切残さず即座に破棄する
      if (resolveActivityIsSelf(parsed.value)) {
        validSelfActivities.push(parsed.value);
      }
    }

    const validCoverage: CoverageObservation[] = [];
    for (const rawObs of input.rawCoverage) {
      const parsed = parseCoverageObservation(rawObs);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validCoverage.push(parsed.value);
    }

    const validSessions: OnlineSessionEvent[] = [];
    for (const rawSess of input.rawSessions) {
      const parsed = parseOnlineSessionEvent(rawSess);
      if (!parsed.ok) {
        summary.rejected += 1;
        ingestStats.eventsRejected += 1;
        summary.errors.push(parsed.error);
        continue;
      }
      validSessions.push(parsed.value);
    }

    let validDirectory: DirectoryUpdatePayload | undefined;
    if (input.rawDirectory !== undefined && input.rawDirectory !== null) {
      const parsedDir = parseDirectoryUpdate(input.rawDirectory);
      if (parsedDir.ok) {
        validDirectory = parsedDir.value;
      } else {
        summary.rejected += 1;
        summary.errors.push(parsedDir.error);
      }
    }

    // 1. 単一トランザクションで SQLite へ原子格納（フィルタ非依存で全サーバー保存）
    if (
      validEvents.length > 0 ||
      validDeletions.length > 0 ||
      validCoverage.length > 0 ||
      validSessions.length > 0 ||
      validDirectory
    ) {
      const batchRes = store.ingestBatch({
        ...(validEvents.length > 0 ? { events: validEvents } : {}),
        ...(validDeletions.length > 0 ? { deletions: validDeletions } : {}),
        ...(validCoverage.length > 0 ? { coverageObservations: validCoverage } : {}),
        ...(validSessions.length > 0 ? { sessionEvents: validSessions } : {}),
        ...(validDirectory ? { directory: validDirectory } : {}),
      });
      summary.deletionsApplied = batchRes.deletionsApplied;
      summary.coverageUpdated = batchRes.coverageUpdated;
      summary.sessionsUpdated = batchRes.sessionsUpdated;
      summary.directoryUpdated = batchRes.directoryUpdated;
      ingestStats.deletionsApplied += batchRes.deletionsApplied;
      ingestStats.coverageObservations += batchRes.coverageUpdated;
      ingestStats.sessionEvents += batchRes.sessionsUpdated;
    }

    // 2. フィルタ判定（DM / 許可サーバーメンション / allowedChannels / 自分発言キャンセル・スレッド連動）
    for (const event of validEvents) {
      summary.accepted += 1;
      ingestStats.eventsReceived += 1;

      const decision = evaluateMessageEvent(event, config.filter);
      if (decision.action === 'cancel_pending') {
        const selfCanceled = tracker.cancel(event.conversationKey);
        const parentCanceled = cancelParentThreadStarterIfAny(event);
        const totalCanceled = selfCanceled + parentCanceled;
        summary.canceled += totalCanceled;
        ingestStats.eventsCanceledByOwner += totalCanceled;
        if (parentCanceled > 0) {
          summary.canceledByActivity += parentCanceled;
          ingestStats.canceledByActivity += parentCanceled;
        }
        if (totalCanceled > 0) {
          logger.info(`オーナー返信を検知し保留 ${totalCanceled} 件をキャンセルしました (${event.conversationKey})`);
        }
      } else if (decision.action === 'forward' && decision.reason) {
        const enq = tracker.enqueue(event, decision.reason);
        if (enq === 'added') {
          summary.forwarded += 1;
          ingestStats.eventsForwarded += 1;
        } else {
          summary.duplicates += 1;
        }
      } else {
        summary.storedOnly += 1;
        ingestStats.eventsStoredOnly += 1;

        // REST backfill で取り込んだ自分返信（スマホ等でのオフライン返信同期）でも、それ以前の保留をキャンセルする
        if (event.deliveryMode === 'backfill' && resolveIsSelf(event, config.filter.selfUserIds)) {
          const selfSk = messageSortKey(event);
          const bfCanceled = tracker.cancelIfOlderOrEqual(event.conversationKey, selfSk);
          const parentCanceled = cancelParentThreadStarterIfAny(event);
          const totalCanceled = bfCanceled + parentCanceled;
          summary.canceled += totalCanceled;
          ingestStats.eventsCanceledByOwner += totalCanceled;
          if (parentCanceled > 0) {
            summary.canceledByActivity += parentCanceled;
            ingestStats.canceledByActivity += parentCanceled;
          }
          if (totalCanceled > 0) {
            logger.info(`REST 同期のオーナー返信により保留 ${totalCanceled} 件をキャンセルしました (${event.conversationKey})`);
          }
        }
      }
    }

    // 3. 自分の反応イベント（リアクション付与・メッセージ起点スレッド作成）を保存＆キャンセル
    for (const act of validSelfActivities) {
      summary.activitiesAccepted += 1;
      ingestStats.activitiesAccepted += 1;
      store.recordOwnerActivity({
        platform: act.platform,
        conversationKey: act.conversationKey,
        targetMessageId: act.targetMessageId,
        activityType: act.activityType,
        occurredAt: act.occurredAt,
      });

      const canceled = tracker.cancelByActivity({
        conversationKey: act.conversationKey,
        targetMessageId: act.targetMessageId,
        scope: config.reactionCancelScope,
      });
      if (canceled > 0) {
        summary.canceled += canceled;
        summary.canceledByActivity += canceled;
        ingestStats.eventsCanceledByOwner += canceled;
        ingestStats.canceledByActivity += canceled;
        logger.info(
          `オーナー反応 (${act.activityType}) を検知し保留 ${canceled} 件をキャンセルしました (${act.conversationKey})`,
        );
      }
    }

    // 4. 待機中のメッセージが送信者により削除された場合は保留バッチから除外
    for (const del of validDeletions) {
      const removed = tracker.removeMessages(del.conversationKey, del.messageIds);
      if (removed > 0) {
        logger.info(`削除イベントにより保留バッチから ${removed} 件を除外しました (${del.conversationKey})`);
      }
    }

    return summary;
  }

  function ingestRawEvents(rawItems: readonly unknown[]): IngestSummary {
    return ingestParsedBatch({
      rawEvents: rawItems,
      rawDeletions: [],
      rawActivities: [],
      rawCoverage: [],
      rawSessions: [],
      rawDirectory: undefined,
    });
  }

  function ingestRawBody(rawBody: unknown): IngestSummary {
    if (Array.isArray(rawBody)) {
      return ingestRawEvents(rawBody);
    }
    if (rawBody && typeof rawBody === 'object') {
      const obj = rawBody as Record<string, unknown>;
      const isEnvelope =
        Array.isArray(obj.events) ||
        Array.isArray(obj.deletions) ||
        Array.isArray(obj.activities) ||
        Array.isArray(obj.coverageObservations) ||
        Array.isArray(obj.sessionEvents) ||
        obj.directory !== undefined;

      if (isEnvelope) {
        return ingestParsedBatch({
          rawEvents: Array.isArray(obj.events) ? obj.events : [],
          rawDeletions: Array.isArray(obj.deletions) ? obj.deletions : [],
          rawActivities: Array.isArray(obj.activities) ? obj.activities : [],
          rawCoverage: Array.isArray(obj.coverageObservations) ? obj.coverageObservations : [],
          rawSessions: Array.isArray(obj.sessionEvents) ? obj.sessionEvents : [],
          rawDirectory: obj.directory,
        });
      }
    }
    return ingestRawEvents([rawBody]);
  }

  function getStats(): Record<string, unknown> {
    const historyStats = store.getStats();
    return {
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
      ingest: { ...ingestStats },
      tracker: tracker.getStats(),
      history: historyStats,
      filterSummary: {
        mentionGuildMode: config.filter.mentionGuildMode,
        allowedGuildCount: config.filter.allowedGuildIds.length,
        ignoreBots: config.filter.ignoreBots,
        includeGroupDms: config.filter.includeGroupDms,
        unrepliedDelayMs: config.unrepliedDelayMs,
        reactionCancelScope: config.reactionCancelScope,
      },
      storage: {
        engine: 'sqlite',
        walMode: historyStats.walMode,
        dbConfigured: config.dbFile !== null,
        retentionDays: config.dbRetentionDays,
      },
      onlineSessionActive: historyStats.onlineSessionActive,
      webhook: {
        configured: config.orcaWebhookUrl.length > 0 && !config.dryRun,
        signed: config.orcaWebhookSecret.length > 0,
        dryRun: config.dryRun || config.orcaWebhookUrl.length === 0,
        delivered: webhookDelivered,
        failed: webhookFailed,
      },
    };
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const method = req.method ?? 'GET';
        const url = new URL(req.url ?? '/', `http://${config.host}:${config.port}`);
        const authStatus = verifyBearerToken(req.headers.authorization, config.bridgeToken);

        // GET /v1/health: 稼働確認（トークン付きなら認証検証も同時に実施）
        if (method === 'GET' && url.pathname === '/v1/health') {
          if (authStatus === 'invalid') {
            sendJson(res, 401, { ok: false, error: 'unauthorized' });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            service: 'orca-social-bridge',
            version: BRIDGE_VERSION,
            auth: authStatus,
            stats: getStats(),
          });
          return;
        }

        // 以下はすべて Bearer 認証必須
        if (authStatus !== 'ok') {
          sendJson(res, 401, { ok: false, error: 'unauthorized' });
          return;
        }

        if (method === 'POST' && url.pathname === '/v1/events') {
          const parsedBody = await readJsonBody(req);
          if (!parsedBody.ok) {
            sendJson(res, parsedBody.status, { ok: false, error: parsedBody.error });
            return;
          }

          const summary = ingestRawBody(parsedBody.value);
          const totalAcceptedAnything =
            summary.accepted +
            summary.activitiesAccepted +
            summary.deletionsApplied +
            summary.coverageUpdated +
            summary.sessionsUpdated +
            summary.directoryUpdated;

          if (totalAcceptedAnything === 0 && summary.rejected > 0) {
            sendJson(res, 400, { ok: false, error: summary.errors[0] ?? '不正なイベントです', ...summary });
            return;
          }

          sendJson(res, 202, { ok: true, ...summary });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/conversations') {
          const platform = url.searchParams.get('platform') ?? undefined;
          const scopeRaw = url.searchParams.get('scope');
          const scope =
            scopeRaw && ['dm', 'guild', 'group', 'unknown'].includes(scopeRaw)
              ? (scopeRaw as ConversationScope)
              : undefined;
          const query = url.searchParams.get('q') ?? undefined;
          const limitRaw = Number(url.searchParams.get('limit') ?? '50');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 50;

          const conversations = store.listConversations({ platform, scope, query, limit });
          sendJson(res, 200, { ok: true, count: conversations.length, conversations });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/spaces') {
          const platform = url.searchParams.get('platform') ?? undefined;
          const query = url.searchParams.get('q') ?? undefined;
          const spaces = store.listSpaces({
            platform,
            query,
            allowedGuildIds: config.filter.allowedGuildIds,
            mentionGuildMode: config.filter.mentionGuildMode,
          });
          sendJson(res, 200, { ok: true, count: spaces.length, spaces });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/pending') {
          const nowMs = deps.clock ? deps.clock.now() : Date.now();
          const pending = tracker.snapshot().map((g) => ({
            conversationKey: g.conversationKey,
            platform: g.platform,
            scope: g.scope,
            reason: g.reason,
            guild: g.guild,
            channel: g.channel,
            messageCount: g.messages.length,
            firstQueuedAt: new Date(g.firstSeenAt).toISOString(),
            lastMessageAt: new Date(g.lastSeenAt).toISOString(),
            dueAt: new Date(g.deadline).toISOString(),
            remainingMs: Math.max(0, g.deadline - nowMs),
            restoredAfterRestart: Boolean(g.restoredAfterRestart),
          }));
          sendJson(res, 200, { ok: true, count: pending.length, pending });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/messages') {
          const rawConvKey = (url.searchParams.get('conversationKey') ?? '').trim();
          const rawChannelId = (url.searchParams.get('channelId') ?? '').trim();
          const platformHint = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const conversationKey = rawConvKey || (rawChannelId ? `${platformHint}:channel:${rawChannelId}` : '');
          if (!conversationKey) {
            sendJson(res, 400, { ok: false, error: 'conversationKey または channelId クエリパラメータが必須です' });
            return;
          }

          const messageId = (url.searchParams.get('messageId') ?? '').trim();
          const includeDeleted = parseOptionalBoolParam(url.searchParams.get('includeDeleted'));

          if (messageId) {
            const before = Number(url.searchParams.get('before') ?? '10');
            const after = Number(url.searchParams.get('after') ?? '10');
            const resolveReferences = parseOptionalBoolParam(url.searchParams.get('resolveReferences')) ?? true;
            const guildIdHint = (url.searchParams.get('guildId') ?? '').trim() || null;
            const ctx = store.getMessageContext(conversationKey, messageId, {
              before: Number.isFinite(before) ? Math.floor(before) : 10,
              after: Number.isFinite(after) ? Math.floor(after) : 10,
              includeDeleted: includeDeleted ?? true,
              resolveReferences,
              guildIdHint,
              platformHint,
            });
            sendJson(res, 200, { ok: true, ...ctx });
            return;
          }

          const limitRaw = Number(url.searchParams.get('limit') ?? '20');
          const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20;
          const beforeMessageId = (url.searchParams.get('beforeMessageId') ?? '').trim() || undefined;
          const recent = store.getRecentMessagesWithCoverage(conversationKey, {
            limit,
            beforeMessageId,
            includeDeleted: includeDeleted ?? true,
          });
          sendJson(res, 200, {
            ok: true,
            conversationKey,
            count: recent.messages.length,
            messages: recent.messages,
            coverage: recent.coverage,
          });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/search') {
          const scopeRaw = url.searchParams.get('scope');
          const scope =
            scopeRaw && ['dm', 'guild', 'group', 'unknown'].includes(scopeRaw)
              ? (scopeRaw as ConversationScope)
              : undefined;
          const sortRaw = url.searchParams.get('sort');
          const sort: SearchSortOrder =
            sortRaw === 'oldest' || sortRaw === 'relevance' || sortRaw === 'newest' ? sortRaw : 'newest';
          const limitRaw = Number(url.searchParams.get('limit') ?? '20');
          const offsetRaw = Number(url.searchParams.get('offset') ?? '0');

          const result = store.searchMessages({
            query: url.searchParams.get('q') ?? undefined,
            platform: url.searchParams.get('platform') ?? undefined,
            scope,
            guildId: url.searchParams.get('guildId') ?? undefined,
            guildName: url.searchParams.get('guildName') ?? undefined,
            channelId: url.searchParams.get('channelId') ?? undefined,
            channelName: url.searchParams.get('channelName') ?? undefined,
            conversationKey: url.searchParams.get('conversationKey') ?? undefined,
            authorId: url.searchParams.get('authorId') ?? undefined,
            authorName: url.searchParams.get('authorName') ?? undefined,
            after: url.searchParams.get('after') ?? undefined,
            before: url.searchParams.get('before') ?? undefined,
            hasAttachments: parseOptionalBoolParam(url.searchParams.get('hasAttachments')),
            hasForwards: parseOptionalBoolParam(url.searchParams.get('hasForwards')),
            includeDeleted: parseOptionalBoolParam(url.searchParams.get('includeDeleted')) ?? false,
            sort,
            limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : 20,
            offset: Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.floor(offsetRaw) : 0,
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'GET' && url.pathname === '/v1/coverage') {
          const rawConvKey = (url.searchParams.get('conversationKey') ?? '').trim();
          const rawChannelId = (url.searchParams.get('channelId') ?? '').trim();
          const platform = (url.searchParams.get('platform') ?? 'discord').trim() || 'discord';
          const conversationKey = rawConvKey || (rawChannelId ? `${platform}:channel:${rawChannelId}` : '');
          if (!conversationKey) {
            sendJson(res, 400, { ok: false, error: 'conversationKey または channelId が必須です' });
            return;
          }
          const report = store.getChannelCoverage(conversationKey, {
            after: url.searchParams.get('after') ?? undefined,
            before: url.searchParams.get('before') ?? undefined,
          });
          sendJson(res, 200, { ok: true, ...report });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'not_found' });
      } catch (err) {
        logger.error('HTTP リクエスト処理中に予期せぬ例外が発生しました', err);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: 'internal_error' });
        }
      }
    })();
  });

  return {
    server,
    store,
    tracker,
    logger,
    async start() {
      tracker.start();
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(config.port, '127.0.0.1', () => {
          server.off('error', rejectListen);
          resolveListen();
        });
      });
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
      return {
        host: '127.0.0.1',
        port: boundPort,
        url: `http://127.0.0.1:${boundPort}`,
      };
    },
    async stop() {
      tracker.stop();
      await tracker.whenIdle();
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      // 終了時に WAL チェックポイントを実施してから SQLite をクリーンに閉じる
      store.close(true);
    },
    ingestRawEvents,
    ingestRawBody,
    getStats,
  };
}
