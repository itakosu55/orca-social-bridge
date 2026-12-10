import { createHash } from 'node:crypto';
import type { CleAuthState, SafeLogger, SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  parseCanonicalEnvelope,
  type AttentionSignal,
  type CanonicalEnvelope,
  type ContainerRef,
  type EnvelopeScope,
  type SourceManifest,
} from '@orca-social-bridge/domain';
import {
  sanitizeErrorMessage,
  toBucketHour,
  type DomainEventBusPort,
  type IdGeneratorPort,
  type PollableSourceAdapterPort,
  type PollerCursorRepositoryPort,
  type PollResult,
  type SourceHealthSnapshot,
  type TelemetryRepositoryPort,
} from '@orca-social-bridge/application';
import type {
  CleStatusSummary,
  CleSyncCourseChangeItem,
  CleSyncCourseChanges,
  CleSyncRequest,
  CleSyncResult,
  CleSyncService,
} from '../cle-sync.js';

export const CLE_SOURCE_MANIFEST: SourceManifest = {
  source: 'cle',
  displayName: 'LMS / CLE',
  description: 'Hybrid LMS/CLE course announcements, messages, and assignments adapter.',
  mode: 'hybrid',
  authKind: 'browser_session',
  containerKinds: ['term', 'course'],
  traitDefinitions: [
    { key: 'contentKind', label: 'Content Kind', valueType: 'string' },
    { key: 'changeType', label: 'Change Type', valueType: 'string' },
    { key: 'dueDate', label: 'Due Date', valueType: 'string' },
    { key: 'submissionStatus', label: 'Submission Status', valueType: 'string' },
    { key: 'previousSubmissionStatus', label: 'Previous Submission Status', valueType: 'string' },
  ],
  defaultRetentionPolicy: { mode: 'full' },
};

export const CLE_MFA_WINDOW_DAYS = 30;

export interface CleCollectedEnvelopesInfo {
  trigger: string;
  envelopes: CanonicalEnvelope[];
  nextLastSeenIso: string;
}

export interface CleEnvelopesIngestSummary {
  ingestedCount: number;
  duplicateCount: number;
}

export interface CleV2AdapterOptions {
  cleSync?: CleSyncService | null;
  store?: SqliteHistoryStore;
  eventBus?: DomainEventBusPort;
  telemetryRepo?: TelemetryRepositoryPort;
  cursorRepo?: PollerCursorRepositoryPort;
  idGenerator?: IdGeneratorPort;
  logger?: SafeLogger;
  nowMs?: () => number;
  getStatusOverride?: () => Partial<CleStatusSummary>;
  onSyncTrigger?: (req: CleSyncRequest) => Promise<CleSyncResult>;
  getLastSeenIso?: () => string | null;
  onEnvelopesCollected?: (
    info: CleCollectedEnvelopesInfo,
  ) => Promise<CleEnvelopesIngestSummary | void> | CleEnvelopesIngestSummary | void;
}

/**
 * Computes the remaining MFA session days (30-day window) from lastReauthAt or authStateUpdatedAt.
 */
export function computeMfaRemainingDaysEstimate(
  status: {
    authState: CleAuthState;
    lastReauthAt?: string | null;
    authStateUpdatedAt?: string | null;
  },
  nowMs = Date.now(),
): number | null {
  if (status.authState !== 'ok') {
    return 0;
  }
  const anchorIso = status.lastReauthAt ?? status.authStateUpdatedAt ?? null;
  if (!anchorIso) {
    return null;
  }
  const anchorMs = Date.parse(anchorIso);
  if (!Number.isFinite(anchorMs)) {
    return null;
  }
  const elapsedDays = Math.max(0, (nowMs - anchorMs) / 86_400_000);
  return Math.max(0, Math.round((CLE_MFA_WINDOW_DAYS - elapsedDays) * 10) / 10);
}

/**
 * Builds a deterministic, state-transition-aware itemKey for a CLE change event so
 * duplicate polls are idempotent while genuine state transitions are never dropped.
 */
export function buildCleChangeItemKey(
  courseId: string,
  change: Pick<
    CleSyncCourseChangeItem,
    | 'id'
    | 'eventType'
    | 'title'
    | 'dueDate'
    | 'submissionStatus'
    | 'submittedAt'
    | 'modifiedAt'
    | 'occurredAt'
    | 'previousSubmissionStatus'
    | 'previousDueDate'
    | 'previousTitle'
  >,
): string {
  const prefix = `cle:change:${courseId}:${change.eventType}:${change.id}`;
  if (change.eventType === 'assignment_submitted') {
    const status = change.submissionStatus ?? 'submitted';
    const stamp = change.submittedAt ?? change.occurredAt;
    return `${prefix}:${status}:${stamp}`;
  }
  if (change.eventType === 'assignment_updated') {
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify({
          title: change.title,
          dueDate: change.dueDate ?? null,
          submissionStatus: change.submissionStatus ?? null,
          modifiedAt: change.modifiedAt ?? null,
          previousTitle: change.previousTitle ?? null,
          previousDueDate: change.previousDueDate ?? null,
          previousSubmissionStatus: change.previousSubmissionStatus ?? null,
          occurredAt: change.occurredAt,
        }),
      )
      .digest('hex')
      .slice(0, 12);
    return `${prefix}:${fingerprint}`;
  }
  return prefix;
}

/**
 * Computes the maximum ISO timestamp across envelopes without assuming chronological ordering,
 * never regressing below `floorIso`.
 */
export function computeMaxEnvelopeTimestampIso(
  envelopes: readonly CanonicalEnvelope[],
  floorIso: string | null | undefined,
  fallbackIso: string,
  options: { timestampField?: 'occurredAt' | 'capturedAt' } = {},
): string {
  const field = options.timestampField ?? 'occurredAt';
  let maxIso: string | null = floorIso ?? null;
  let maxMs = floorIso ? Date.parse(floorIso) : Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(maxMs)) {
    maxMs = Number.NEGATIVE_INFINITY;
  }

  for (const env of envelopes) {
    const ts = field === 'capturedAt' ? env.timestamps.capturedAt : env.timestamps.occurredAt;
    if (!ts) continue;
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) {
      if (ms > maxMs) {
        maxMs = ms;
        maxIso = ts;
      }
    } else if (!maxIso || ts > maxIso) {
      maxIso = ts;
    }
  }

  return maxIso ?? fallbackIso;
}

function buildCourseContainers(course: {
  courseId: string;
  courseName?: string | null;
  termId?: string | null;
  termName?: string | null;
}): ContainerRef[] {
  const containers: ContainerRef[] = [];
  if (course.termId) {
    containers.push({
      kind: 'term',
      id: course.termId,
      ...(course.termName ? { name: course.termName } : {}),
    });
  }
  containers.push({
    kind: 'course',
    id: course.courseId,
    ...(course.courseName ? { name: course.courseName } : {}),
  });
  return containers;
}

function resolveChangeEnvelopeKind(eventType: CleSyncCourseChangeItem['eventType']): {
  scope: EnvelopeScope;
  contentKind: 'assignment' | 'announcement' | 'material' | 'message';
  signals: AttentionSignal[];
  baseTag: string;
} {
  switch (eventType) {
    case 'assignment_added':
    case 'assignment_updated':
    case 'assignment_submitted':
      return {
        scope: 'assignment',
        contentKind: 'assignment',
        signals: ['deadline_updated'],
        baseTag: 'assignment',
      };
    case 'announcement_added':
      return {
        scope: 'room',
        contentKind: 'announcement',
        signals: ['activity_only'],
        baseTag: 'announcement',
      };
    case 'material_added':
      return {
        scope: 'room',
        contentKind: 'material',
        signals: ['activity_only'],
        baseTag: 'material',
      };
    case 'message_added':
      return {
        scope: 'room',
        contentKind: 'message',
        signals: ['activity_only'],
        baseTag: 'message',
      };
  }
}

function buildCleChangeEnvelope(
  group: CleSyncCourseChanges,
  change: CleSyncCourseChangeItem,
  capturedAtIso: string,
): CanonicalEnvelope {
  const { course } = group;
  const itemKey = buildCleChangeItemKey(course.courseId, change);
  const { scope, contentKind, signals, baseTag } = resolveChangeEnvelopeKind(change.eventType);
  const courseLabel = course.courseCode ? `${course.courseCode} ${course.courseName}` : course.courseName;

  const lines: string[] = [`[${change.eventType}] ${change.title}`, `科目: ${courseLabel}`];
  if (
    change.previousSubmissionStatus &&
    change.submissionStatus &&
    change.previousSubmissionStatus !== change.submissionStatus
  ) {
    lines.push(`状態変化: ${change.previousSubmissionStatus} -> ${change.submissionStatus}`);
  }
  if (change.previousDueDate !== undefined && change.previousDueDate !== change.dueDate) {
    lines.push(`締切変更: ${change.previousDueDate ?? 'なし'} -> ${change.dueDate ?? 'なし'}`);
  }
  if (change.previousTitle && change.previousTitle !== change.title) {
    lines.push(`旧タイトル: ${change.previousTitle}`);
  }
  if (change.submittedAt) {
    lines.push(`提出日時: ${change.submittedAt}`);
  }
  if (change.content) {
    lines.push(change.content);
  }
  const text = lines.join('\n');

  const tags = [baseTag, change.eventType];
  if (change.submissionStatus && !tags.includes(change.submissionStatus)) {
    tags.push(change.submissionStatus);
  }

  const attachments = (change.attachments ?? []).map((att, idx) => ({
    id: `${itemKey}:att:${idx}`,
    filename: att.filename,
    ...(att.mimeType ? { contentType: att.mimeType } : {}),
    ...(att.localPath ? { localPath: att.localPath } : {}),
    downloadStatus: (att.localPath ? 'downloaded' : 'skipped') as 'downloaded' | 'skipped',
  }));

  const jumpUrl = change.cleUrl ?? course.cleUrl ?? undefined;

  return parseCanonicalEnvelope({
    source: 'cle',
    itemKey,
    conversationKey: `cle:course:${course.courseId}`,
    scope,
    containers: buildCourseContainers(course),
    sender: {
      id: 'cle-system',
      displayName: course.courseName || 'CLE',
      kind: 'system',
    },
    tags,
    signals,
    content: {
      rawText: text,
      normalizedText: text,
      attachments,
    },
    traits: {
      contentKind,
      changeType: change.eventType,
      ...(course.courseCode ? { courseCode: course.courseCode } : {}),
      ...(change.dueDate ? { dueDate: change.dueDate } : {}),
      ...(change.submissionStatus ? { submissionStatus: change.submissionStatus } : {}),
      ...(change.previousSubmissionStatus
        ? { previousSubmissionStatus: change.previousSubmissionStatus }
        : {}),
      ...(change.submittedAt ? { submittedAt: change.submittedAt } : {}),
    },
    timestamps: {
      occurredAt: change.occurredAt || capturedAtIso,
      capturedAt: capturedAtIso,
    },
    ...(jumpUrl ? { jumpUrl } : {}),
  });
}

/**
 * PollableSourceAdapterPort + DomainEventBus subscriber for LMS / CLE.
 * Subscribes to `source.sync_requested` events targeting `'cle'` (e.g., emitted by Gmail adapter)
 * asynchronously without blocking the Gmail poller, emitting change-scoped envelopes and v2 telemetry.
 */
export class CleV2Adapter implements PollableSourceAdapterPort {
  readonly manifest: SourceManifest = CLE_SOURCE_MANIFEST;

  private readonly nowMsFn: () => number;
  private unsubscribeBus: (() => void) | null = null;
  private triggerChain: Promise<void> = Promise.resolve();
  private activeTriggerCount = 0;
  private lastEventAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private syncRequestedCount = 0;

  constructor(private readonly options: CleV2AdapterOptions = {}) {
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  /**
   * Builds CanonicalEnvelopes directly from CleSyncService detectedChanges, skipping
   * courses whose sync ran with `suppressWebhook: true` (e.g., daily full sync).
   */
  buildEnvelopesFromSyncResults(
    results: readonly CleSyncResult[],
    nowMs = this.nowMsFn(),
  ): CanonicalEnvelope[] {
    const capturedAtIso = new Date(nowMs).toISOString();
    const envelopes: CanonicalEnvelope[] = [];
    for (const res of results) {
      if (!res.executed) continue;
      for (const group of res.detectedChanges ?? []) {
        if (group.suppressWebhook) continue;
        for (const change of group.changes) {
          try {
            envelopes.push(buildCleChangeEnvelope(group, change, capturedAtIso));
          } catch (err) {
            this.options.logger?.warn(
              `CLE 変更イベントの封筒変換に失敗しました (courseId=${group.course.courseId}, changeId=${change.id}): ${sanitizeErrorMessage(err)}`,
            );
          }
        }
      }
    }
    if (envelopes.length > 0) {
      this.lastEventAt = computeMaxEnvelopeTimestampIso(
        envelopes,
        this.lastEventAt,
        capturedAtIso,
      );
    }
    return envelopes;
  }

  startEventSubscriptions(): void {
    if (!this.options.eventBus || this.unsubscribeBus) return;
    this.unsubscribeBus = this.options.eventBus.subscribe((event) => {
      if (event.type !== 'source.sync_requested' || event.targetSource !== 'cle') {
        return;
      }
      this.syncRequestedCount += 1;
      const courseCodesRaw = event.payload?.courseCodes;
      const courseCodes = Array.isArray(courseCodesRaw)
        ? courseCodesRaw.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        : [];
      const messageId = typeof event.payload?.messageId === 'string' ? event.payload.messageId : undefined;
      const subject = typeof event.payload?.subject === 'string' ? event.payload.subject : undefined;

      this.enqueueTriggeredSync({ courseCodes, messageId, subject });
    });
  }

  stopEventSubscriptions(): void {
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
  }

  async whenIdle(): Promise<void> {
    await this.triggerChain.catch(() => undefined);
  }

  private enqueueTriggeredSync(params: {
    courseCodes: string[];
    messageId?: string;
    subject?: string;
  }): void {
    const wasIdle = this.activeTriggerCount === 0;
    this.activeTriggerCount += 1;
    if (wasIdle) {
      // Start synchronously up to the first await so tests/callers observe immediate initiation,
      // while returning control to eventBus.publish() without waiting for Playwright sync completion.
      const runPromise = this.executeTriggeredSync(params);
      this.triggerChain = runPromise.catch(() => undefined);
      return;
    }
    const chained = this.triggerChain.then(() => this.executeTriggeredSync(params));
    this.triggerChain = chained.catch(() => undefined);
  }

  private async executeTriggeredSync(params: {
    courseCodes: string[];
    messageId?: string;
    subject?: string;
  }): Promise<void> {
    const startMs = this.nowMsFn();
    const startIso = new Date(startMs).toISOString();
    this.lastPollAt = startIso;
    const { courseCodes, messageId, subject } = params;

    this.options.logger?.info(
      `Gmail トリガーによる CLE 同期を実行します (messageId=${messageId ?? 'unknown'}, courseCodes=${courseCodes.join(',') || 'all'})`,
    );

    try {
      let results: CleSyncResult[] = [];
      let usedDetectedChanges = false;

      if (this.options.cleSync) {
        results = await this.options.cleSync.triggerFromGmail({ courseCodes, messageId, subject });
        usedDetectedChanges = results.some((r) => Array.isArray(r.detectedChanges));
      } else if (this.options.onSyncTrigger) {
        const res = await this.options.onSyncTrigger({
          courseId: courseCodes[0],
          force: false,
          suppressWebhook: false,
          trigger: 'gmail',
        });
        results = [res];
        usedDetectedChanges = Array.isArray(res.detectedChanges);
      }

      const nowMs = this.nowMsFn();
      const finishIso = new Date(nowMs).toISOString();
      const latencyMs = Math.max(0, nowMs - startMs);
      const existingLastSeen = this.getExistingLastSeenIso();

      const hasChanges = results.some((r) => r.executed && r.changesDetected > 0);
      const envelopes = usedDetectedChanges
        ? this.buildEnvelopesFromSyncResults(results, nowMs)
        : hasChanges
          ? this.collectRecentEnvelopesFromStore(existingLastSeen ? { lastSeenIso: existingLastSeen } : {}, nowMs)
          : [];

      const nextLastSeenIso = computeMaxEnvelopeTimestampIso(
        envelopes,
        existingLastSeen,
        finishIso,
        { timestampField: usedDetectedChanges ? 'occurredAt' : 'capturedAt' },
      );

      let ingestedCount = 0;
      let duplicateCount = 0;
      if (envelopes.length > 0 && this.options.onEnvelopesCollected) {
        const summary = await this.options.onEnvelopesCollected({
          trigger: 'gmail',
          envelopes,
          nextLastSeenIso,
        });
        if (summary) {
          ingestedCount = summary.ingestedCount;
          duplicateCount = summary.duplicateCount;
        }
      }

      const authFailure = results.find((r) => r.authBlocked);
      const execFailure = results.find((r) => r.executed && !r.ok && r.error);
      const coursesSynced = results.reduce((sum, r) => sum + r.coursesSynced, 0);
      const changesDetected = results.reduce((sum, r) => sum + r.changesDetected, 0);
      const allRateLimited = results.length > 0 && results.every((r) => r.rateLimited);

      if (authFailure || execFailure) {
        const errorMsg = sanitizeErrorMessage(
          authFailure?.error ?? execFailure?.error ?? 'CLE sync failed',
        );
        this.consecutiveFailures += 1;
        this.lastError = errorMsg;
        await this.persistTriggerCursorAndTelemetry({
          ok: false,
          startIso,
          finishIso,
          nowMs,
          latencyMs,
          errorMsg,
          nextLastSeenIso,
          detail: {
            trigger: 'gmail',
            ...(messageId ? { messageId } : {}),
            courseCodes,
            coursesSynced,
            changesDetected,
            error: errorMsg,
            consecutiveFailures: this.consecutiveFailures,
          },
        });
        this.options.logger?.warn(
          `Gmail トリガー CLE 同期が失敗しました (messageId=${messageId ?? 'unknown'}, error=${errorMsg})`,
        );
        return;
      }

      this.consecutiveFailures = 0;
      this.lastError = null;
      await this.persistTriggerCursorAndTelemetry({
        ok: true,
        startIso,
        finishIso,
        nowMs,
        latencyMs,
        nextLastSeenIso,
        detail: {
          trigger: 'gmail',
          ...(messageId ? { messageId } : {}),
          courseCodes,
          coursesSynced,
          changesDetected,
          fetchedCount: envelopes.length,
          ingestedCount,
          duplicateCount,
          ...(allRateLimited ? { rateLimited: true } : {}),
        },
      });
      this.options.logger?.info(
        `Gmail トリガー CLE 同期が完了しました (messageId=${messageId ?? 'unknown'}, courses=${coursesSynced}, changes=${changesDetected}, envelopes=${envelopes.length}, ingested=${ingestedCount}, duplicate=${duplicateCount}, rateLimited=${allRateLimited}, durationMs=${latencyMs})`,
      );
    } catch (err) {
      const nowMs = this.nowMsFn();
      const finishIso = new Date(nowMs).toISOString();
      const latencyMs = Math.max(0, nowMs - startMs);
      const errorMsg = sanitizeErrorMessage(err);
      this.consecutiveFailures += 1;
      this.lastError = errorMsg;

      await this.persistTriggerCursorAndTelemetry({
        ok: false,
        startIso,
        finishIso,
        nowMs,
        latencyMs,
        errorMsg,
        detail: {
          trigger: 'gmail',
          ...(messageId ? { messageId } : {}),
          courseCodes,
          error: errorMsg,
          consecutiveFailures: this.consecutiveFailures,
        },
      }).catch(() => undefined);

      this.options.logger?.warn(
        `Gmail トリガーによる CLE 同期でエラーが発生しました (messageId=${messageId ?? 'unknown'}): ${errorMsg}`,
      );
    } finally {
      this.activeTriggerCount -= 1;
    }
  }

  private getExistingLastSeenIso(): string | null {
    const fromCallback = this.options.getLastSeenIso?.();
    if (typeof fromCallback === 'string' && fromCallback.trim().length > 0) {
      return fromCallback;
    }
    return null;
  }

  private async persistTriggerCursorAndTelemetry(params: {
    ok: boolean;
    startIso: string;
    finishIso: string;
    nowMs: number;
    latencyMs: number;
    errorMsg?: string;
    nextLastSeenIso?: string;
    detail: Record<string, unknown>;
  }): Promise<void> {
    if (this.options.cursorRepo) {
      const existing = await this.options.cursorRepo.getCursor('cle');
      const existingCursorObj = existing?.cursor ?? {};
      const existingLastSeen =
        typeof existingCursorObj.lastSeenIso === 'string' ? existingCursorObj.lastSeenIso : undefined;
      const mergedLastSeen = params.nextLastSeenIso ?? existingLastSeen;
      await this.options.cursorRepo.saveCursor({
        source: 'cle',
        cursor: {
          ...existingCursorObj,
          ...(mergedLastSeen ? { lastSeenIso: mergedLastSeen } : {}),
          lastSyncIso: params.finishIso,
        },
        lastPolledAt: params.startIso,
        lastSuccessAt: params.ok ? params.finishIso : (existing?.lastSuccessAt ?? null),
        lastError: params.ok ? null : (params.errorMsg ?? 'CLE sync failed'),
        consecutiveFailures: params.ok ? 0 : this.consecutiveFailures,
        updatedAt: params.finishIso,
      });
    }

    if (this.options.telemetryRepo && this.options.idGenerator) {
      const bucketHour = toBucketHour(params.nowMs);
      const eventType = params.ok ? 'poll_success' : 'poll_error';
      await this.options.telemetryRepo.recordEvent({
        eventId: this.options.idGenerator.nextId(),
        batchId: null,
        source: 'cle',
        conversationKey: null,
        targetBotId: null,
        eventType,
        status: params.ok ? 'ok' : 'error',
        latencyMs: params.latencyMs,
        detail: params.detail,
        createdAt: params.finishIso,
      });
      await this.options.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: 'cle',
        metric: eventType,
        countDelta: 1,
        sumLatencyMsDelta: params.latencyMs,
      });
    }
  }

  async poll(cursor: Record<string, unknown>): Promise<PollResult> {
    const nowMs = this.nowMsFn();
    this.lastPollAt = new Date(nowMs).toISOString();

    try {
      let syncRes: CleSyncResult | null = null;
      if (this.options.cleSync) {
        syncRes = await this.options.cleSync.sync({ force: false, trigger: 'manual' });
        if (!syncRes.ok && syncRes.error) {
          this.lastError = syncRes.error;
        } else {
          this.lastError = null;
        }
      } else if (this.options.onSyncTrigger) {
        syncRes = await this.options.onSyncTrigger({ force: false, trigger: 'manual' });
      }

      const existingLastSeen = typeof cursor.lastSeenIso === 'string' ? cursor.lastSeenIso : null;
      let envelopes: CanonicalEnvelope[];
      let timestampField: 'occurredAt' | 'capturedAt' = 'occurredAt';

      if (syncRes && Array.isArray(syncRes.detectedChanges)) {
        envelopes = this.buildEnvelopesFromSyncResults([syncRes], nowMs);
      } else if (this.options.cleSync) {
        envelopes = [];
      } else {
        envelopes = this.collectRecentEnvelopesFromStore(cursor, nowMs);
        timestampField = 'capturedAt';
      }

      const newestIso = computeMaxEnvelopeTimestampIso(
        envelopes,
        existingLastSeen,
        new Date(nowMs).toISOString(),
        { timestampField },
      );

      this.consecutiveFailures = 0;
      return {
        envelopes,
        nextCursor: {
          lastSeenIso: newestIso,
          lastSyncIso: new Date(nowMs).toISOString(),
        },
        fetchedCount: envelopes.length,
      };
    } catch (err) {
      this.consecutiveFailures += 1;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  collectEnvelopesSince(cursor: Record<string, unknown>, nowMs = this.nowMsFn()): CanonicalEnvelope[] {
    return this.collectRecentEnvelopesFromStore(cursor, nowMs);
  }

  private collectRecentEnvelopesFromStore(
    cursor: Record<string, unknown>,
    nowMs: number,
  ): CanonicalEnvelope[] {
    const store = this.options.store;
    if (!store) return [];

    const lastSeenIso = typeof cursor.lastSeenIso === 'string' ? cursor.lastSeenIso : null;
    const courses = store.listCleCourses({ includeUnavailable: true }, nowMs);
    const courseById = new Map(courses.map((c) => [c.courseId, c]));
    const envelopes: CanonicalEnvelope[] = [];

    // 1. Collect CLE messages/announcements from store using capturedAt so items whose upstream
    // modifiedAt/postedAt predates lastSeenIso are not missed upon first capture.
    const convs = store.listConversations({ platform: 'cle', limit: 100 });
    for (const conv of convs) {
      const course = courseById.get(conv.channel.id);
      const msgs = store.getRecentMessages(conv.conversationKey, 50);
      for (const ev of msgs) {
        const watermarkTs = ev.message.capturedAt || ev.message.timestamp;
        if (lastSeenIso && (!watermarkTs || watermarkTs <= lastSeenIso)) continue;
        const occurredAt = ev.message.timestamp ?? ev.message.capturedAt;

        envelopes.push(
          parseCanonicalEnvelope({
            source: 'cle',
            itemKey: ev.message.id,
            conversationKey: conv.conversationKey,
            scope: 'room',
            containers: buildCourseContainers({
              courseId: conv.channel.id,
              courseName: course?.courseName ?? conv.channel.name,
              termId: course?.termId,
              termName: course?.termName,
            }),
            sender: {
              id: ev.message.authorId ?? 'cle-system',
              displayName: ev.message.authorName || 'CLE',
              kind: ev.message.isSelf ? 'owner' : 'system',
            },
            tags: ['announcement'],
            signals: ['activity_only'],
            content: {
              rawText: ev.message.content,
              normalizedText: ev.message.content,
              attachments: [],
            },
            traits: {
              contentKind: 'announcement',
            },
            timestamps: {
              occurredAt,
              capturedAt: ev.message.capturedAt,
            },
            ...(ev.message.jumpUrl ? { jumpUrl: ev.message.jumpUrl } : {}),
          }),
        );
      }
    }

    // 2. Collect CLE assignments
    const assignments = store.listCleAssignments({ status: 'all', includePast: true, limit: 200 }, nowMs);
    for (const asn of assignments) {
      const updatedAt = asn.updatedAt || new Date(nowMs).toISOString();
      if (lastSeenIso && updatedAt <= lastSeenIso) continue;
      const course = courseById.get(asn.courseId);
      const signals: AttentionSignal[] = asn.dueDate ? ['deadline_updated'] : ['activity_only'];
      const text = [
        `[${asn.submissionStatus}] ${asn.title}`,
        asn.dueDate ? `Due: ${asn.dueDate}` : '',
        asn.description ?? '',
      ]
        .filter(Boolean)
        .join('\n');

      envelopes.push(
        parseCanonicalEnvelope({
          source: 'cle',
          itemKey: `assignment:${asn.courseId}:${asn.columnId ?? asn.contentId}`,
          conversationKey: `cle:course:${asn.courseId}`,
          scope: 'assignment',
          containers: buildCourseContainers({
            courseId: asn.courseId,
            courseName: course?.courseName,
            termId: course?.termId,
            termName: course?.termName,
          }),
          sender: {
            id: 'cle-system',
            displayName: course?.courseName ?? 'CLE',
            kind: 'system',
          },
          tags: ['assignment', asn.submissionStatus],
          signals,
          content: {
            rawText: text,
            normalizedText: text,
            attachments: [],
          },
          traits: {
            contentKind: 'assignment',
            ...(asn.dueDate ? { dueDate: asn.dueDate } : {}),
            submissionStatus: asn.submissionStatus,
          },
          timestamps: {
            occurredAt: updatedAt,
            capturedAt: updatedAt,
          },
          ...(asn.cleUrl ? { jumpUrl: asn.cleUrl } : {}),
        }),
      );
    }

    if (envelopes.length > 0) {
      this.lastEventAt = computeMaxEnvelopeTimestampIso(
        envelopes,
        this.lastEventAt,
        new Date(nowMs).toISOString(),
        { timestampField: 'capturedAt' },
      );
    }
    return envelopes;
  }

  getHealth(): SourceHealthSnapshot {
    const nowMs = this.nowMsFn();
    const syncStatus = this.options.cleSync?.getStatus();
    const override = this.options.getStatusOverride?.();

    const authState: CleAuthState =
      override?.authState ?? syncStatus?.authState ?? 'ok';
    const lastReauthAt =
      override?.lastReauthAt !== undefined ? override.lastReauthAt : (syncStatus?.lastReauthAt ?? null);
    const authStateUpdatedAt =
      override?.authStateUpdatedAt !== undefined
        ? override.authStateUpdatedAt
        : (syncStatus?.authStateUpdatedAt ?? null);
    const mfaRemainingDaysEstimate = computeMfaRemainingDaysEstimate(
      { authState, lastReauthAt, authStateUpdatedAt },
      nowMs,
    );

    const enabled = override?.enabled ?? (this.options.cleSync ? true : false);
    const status =
      authState === 'mfa_required' || authState === 'auth_failed'
        ? 'auth_required'
        : !enabled
          ? 'disabled'
          : this.consecutiveFailures > 0
            ? 'degraded'
            : 'healthy';

    return {
      source: 'cle',
      status,
      lastEventAt: this.lastEventAt ?? syncStatus?.lastSyncAt ?? null,
      lastPollAt: this.lastPollAt ?? syncStatus?.lastSyncAt ?? null,
      lastError: this.lastError ?? syncStatus?.lastError ?? null,
      consecutiveFailures: this.consecutiveFailures,
      detail: {
        authState,
        authStateUpdatedAt,
        lastReauthAt,
        mfaRemainingDaysEstimate,
        dailySyncTimeJst: syncStatus?.dailySyncTimeJst ?? '03:45',
        coursesCount: syncStatus?.coursesCount ?? 0,
        activeCoursesCount: syncStatus?.activeCoursesCount ?? 0,
        syncRequestedCount: this.syncRequestedCount,
      },
    };
  }
}
