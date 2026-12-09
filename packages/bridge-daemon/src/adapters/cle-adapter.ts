import type { CleAuthState, SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  parseCanonicalEnvelope,
  type AttentionSignal,
  type CanonicalEnvelope,
  type ContainerRef,
  type SourceManifest,
} from '@orca-social-bridge/domain';
import type {
  DomainEventBusPort,
  PollableSourceAdapterPort,
  PollResult,
  SourceHealthSnapshot,
} from '@orca-social-bridge/application';
import type { CleStatusSummary, CleSyncRequest, CleSyncResult, CleSyncService } from '../cle-sync.js';

export const CLE_SOURCE_MANIFEST: SourceManifest = {
  source: 'cle',
  displayName: 'LMS / CLE',
  description: 'Hybrid LMS/CLE course announcements, messages, and assignments adapter.',
  mode: 'hybrid',
  authKind: 'browser_session',
  containerKinds: ['term', 'course'],
  traitDefinitions: [
    { key: 'contentKind', label: 'Content Kind', valueType: 'string' },
    { key: 'dueDate', label: 'Due Date', valueType: 'string' },
    { key: 'submissionStatus', label: 'Submission Status', valueType: 'string' },
  ],
  defaultRetentionPolicy: { mode: 'full' },
};

export const CLE_MFA_WINDOW_DAYS = 30;

export interface CleV2AdapterOptions {
  cleSync?: CleSyncService | null;
  store?: SqliteHistoryStore;
  eventBus?: DomainEventBusPort;
  nowMs?: () => number;
  getStatusOverride?: () => Partial<CleStatusSummary>;
  onSyncTrigger?: (req: CleSyncRequest) => Promise<CleSyncResult>;
  getLastSeenIso?: () => string | null;
  onEnvelopesCollected?: (info: {
    trigger: string;
    envelopes: CanonicalEnvelope[];
    nextLastSeenIso: string;
  }) => Promise<void> | void;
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
 * PollableSourceAdapterPort + DomainEventBus subscriber for LMS / CLE.
 * Subscribes to `source.sync_requested` events targeting `'cle'` (e.g., emitted by Gmail adapter)
 * to run rate-limited CLE syncs without direct adapter-to-adapter coupling.
 */
export class CleV2Adapter implements PollableSourceAdapterPort {
  readonly manifest: SourceManifest = CLE_SOURCE_MANIFEST;

  private readonly nowMsFn: () => number;
  private unsubscribeBus: (() => void) | null = null;
  private lastEventAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private syncRequestedCount = 0;

  constructor(private readonly options: CleV2AdapterOptions = {}) {
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  startEventSubscriptions(): void {
    if (!this.options.eventBus || this.unsubscribeBus) return;
    this.unsubscribeBus = this.options.eventBus.subscribe(async (event) => {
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

      if (this.options.cleSync) {
        const results = await this.options.cleSync.triggerFromGmail({ courseCodes, messageId, subject });
        const hasChanges = results.some((r) => r.ok && r.executed && r.changesDetected > 0);
        if (hasChanges && this.options.onEnvelopesCollected) {
          const nowMs = this.nowMsFn();
          const lastSeenIso = this.options.getLastSeenIso?.() ?? undefined;
          const envelopes = this.collectRecentEnvelopesFromStore(
            lastSeenIso ? { lastSeenIso } : {},
            nowMs,
          );
          if (envelopes.length > 0) {
            const nextLastSeenIso = envelopes.at(-1)?.timestamps.occurredAt ?? new Date(nowMs).toISOString();
            await this.options.onEnvelopesCollected({
              trigger: 'gmail',
              envelopes,
              nextLastSeenIso,
            });
          }
        }
      } else if (this.options.onSyncTrigger) {
        await this.options.onSyncTrigger({
          courseId: courseCodes[0],
          force: false,
          suppressWebhook: false,
          trigger: 'gmail',
        });
      }
    });
  }

  stopEventSubscriptions(): void {
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
  }

  async poll(cursor: Record<string, unknown>): Promise<PollResult> {
    const nowMs = this.nowMsFn();
    this.lastPollAt = new Date(nowMs).toISOString();

    try {
      if (this.options.cleSync) {
        const res = await this.options.cleSync.sync({ force: false, trigger: 'manual' });
        if (!res.ok && res.error) {
          this.lastError = res.error;
        } else {
          this.lastError = null;
        }
      } else if (this.options.onSyncTrigger) {
        await this.options.onSyncTrigger({ force: false, trigger: 'manual' });
      }

      const envelopes = this.collectRecentEnvelopesFromStore(cursor, nowMs);
      const newestIso = envelopes.at(-1)?.timestamps.occurredAt ?? (cursor.lastSeenIso as string | undefined) ?? new Date(nowMs).toISOString();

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

    // 1. Collect CLE messages/announcements from store
    const convs = store.listConversations({ platform: 'cle', limit: 100 });
    for (const conv of convs) {
      const course = courseById.get(conv.channel.id);
      const msgs = store.getRecentMessages(conv.conversationKey, 50);
      for (const ev of msgs) {
        const ts = ev.message.timestamp ?? ev.message.capturedAt;
        if (lastSeenIso && ts <= lastSeenIso) continue;
        const containers: ContainerRef[] = [];
        if (course?.termId) {
          containers.push({
            kind: 'term',
            id: course.termId,
            ...(course.termName ? { name: course.termName } : {}),
          });
        }
        containers.push({
          kind: 'course',
          id: conv.channel.id,
          ...(course?.courseName ?? conv.channel.name
            ? { name: (course?.courseName ?? conv.channel.name) ?? undefined }
            : {}),
        });

        envelopes.push(
          parseCanonicalEnvelope({
            source: 'cle',
            itemKey: ev.message.id,
            conversationKey: conv.conversationKey,
            scope: 'room',
            containers,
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
              occurredAt: ts,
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
      const containers: ContainerRef[] = [];
      if (course?.termId) {
        containers.push({
          kind: 'term',
          id: course.termId,
          ...(course.termName ? { name: course.termName } : {}),
        });
      }
      containers.push({
        kind: 'course',
        id: asn.courseId,
        ...(course?.courseName ? { name: course.courseName } : {}),
      });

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
          itemKey: `assignment:${asn.courseId}:${asn.columnId}`,
          conversationKey: `cle:course:${asn.courseId}`,
          scope: 'assignment',
          containers,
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
            capturedAt: new Date(nowMs).toISOString(),
          },
          ...(asn.cleUrl ? { jumpUrl: asn.cleUrl } : {}),
        }),
      );
    }

    if (envelopes.length > 0) {
      this.lastEventAt = envelopes.at(-1)!.timestamps.occurredAt;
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
