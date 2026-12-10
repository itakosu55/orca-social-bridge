import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CounterIdGenerator,
  InMemoryDomainEventBus,
  IngestEnvelopeUseCase,
  type ClockPort,
} from '@orca-social-bridge/application';
import { createSafeLogger, SCHEMA_VERSION, SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  migrateV2ControlPlaneSchema,
  SqliteConfigRepository,
  SqliteOutboxRepository,
  SqlitePollerCursorRepository,
  SqliteTelemetryRepository,
  UnifiedSqliteCommunicationRepository,
} from '@orca-social-bridge/infra-sqlite';
import {
  CleSyncService,
  CleV2Adapter,
  computeMaxEnvelopeTimestampIso,
  createBridgeServer,
  GmailV2Adapter,
  loadBridgeConfig,
  type BridgeServerHandle,
  type CleAuthenticatedSession,
  type CleCourseMembership,
  type CleSessionProvider,
  type CleTerm,
  type GoogleChatTokenProvider,
} from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const handlesToStop: BridgeServerHandle[] = [];
const extraServers: Array<{ close: () => Promise<void> }> = [];

function makeTempDir(prefix = 'osb-v2-cle-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class MutableClock implements ClockPort {
  constructor(public currentMs: number) {}
  nowMs(): number {
    return this.currentMs;
  }
}

interface MockCleScenario {
  terms: CleTerm[];
  memberships: CleCourseMembership[];
  contentsByCourse: Record<string, unknown[]>;
  gradesByCourse: Record<string, unknown[]>;
  todoItems: { overdueItems: unknown[]; dueTodayItems: unknown[]; futureDueItems: unknown[] };
  conversationsByCourse: Record<string, unknown[]>;
  announcementsByCourse?: Record<string, { status: number; results?: unknown[] }>;
}

function createMockCleSessionProvider(
  getScenario: () => MockCleScenario,
  options: { gatePromise?: () => Promise<void> | undefined; shouldThrow?: () => Error | null } = {},
): CleSessionProvider & { openCalls: number } {
  const provider = {
    openCalls: 0,
    async openAuthenticatedSession() {
      provider.openCalls += 1;
      const gate = options.gatePromise?.();
      if (gate) {
        await gate;
      }
      const err = options.shouldThrow?.();
      if (err) {
        throw err;
      }
      const sc = getScenario();
      const session: CleAuthenticatedSession = {
        baseUrl: 'https://www.cle.osaka-u.ac.jp',
        xsrfToken: 'mock-xsrf-token',
        async fetchJson(pathOrUrl: string, init?: { method?: 'GET' | 'POST'; body?: unknown }) {
          const url = new URL(pathOrUrl, 'https://www.cle.osaka-u.ac.jp');
          const p = url.pathname;
          const okJson = (data: unknown, status = 200) => ({
            status,
            ok: status >= 200 && status < 300,
            headers: { 'content-type': 'application/json' },
            json: data,
            text: JSON.stringify(data),
          });
          if (p === '/learn/api/v1/users/me') return okJson({ id: '_me_1', uuid: 'u-1' });
          if (p === '/learn/api/v1/terms') return okJson({ results: sc.terms, paging: { nextPage: '' } });
          if (p === '/learn/api/v1/users/me/memberships') return okJson({ results: sc.memberships, paging: { nextPage: '' } });
          if (p === '/learn/api/v1/calendars/todo/studentItems') return okJson(sc.todoItems);
          if (p === '/learn/api/v1/streams/ultra' && init?.method === 'POST') return okJson({ sv_streamEntries: [] });

          const rootMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/contents\/([^/]+)\/children$/.exec(p);
          if (rootMatch) {
            const cid = decodeURIComponent(rootMatch[1]!);
            const parent = decodeURIComponent(rootMatch[2]!);
            return okJson({
              results: parent === 'ROOT' ? (sc.contentsByCourse[cid] ?? []) : (sc.contentsByCourse[`${cid}:${parent}`] ?? []),
              paging: { nextPage: '' },
            });
          }
          const gradeMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/gradebook\/grades$/.exec(p);
          if (gradeMatch) {
            const cid = decodeURIComponent(gradeMatch[1]!);
            return okJson({ results: sc.gradesByCourse[cid] ?? [], paging: { nextPage: '' } });
          }
          const convMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/conversations$/.exec(p);
          if (convMatch) {
            const cid = decodeURIComponent(convMatch[1]!);
            return okJson({ results: sc.conversationsByCourse[cid] ?? [], paging: { nextPage: '' } });
          }
          const annMatch = /^\/learn\/api\/v1\/courses\/([^/]+)\/announcements$/.exec(p);
          if (annMatch) {
            const cid = decodeURIComponent(annMatch[1]!);
            const entry = sc.announcementsByCourse?.[cid];
            return entry ? okJson({ results: entry.results ?? [] }, entry.status) : okJson({}, 404);
          }
          return okJson({}, 404);
        },
        async downloadBinary() {
          return { status: 404, ok: false, headers: {}, body: Buffer.alloc(0) };
        },
        async close() {},
      };
      return { ok: true as const, session, loggedInViaAutoSso: false };
    },
  };
  return provider;
}

afterEach(async () => {
  while (handlesToStop.length > 0) {
    await handlesToStop.pop()!.stop().catch(() => {});
  }
  while (extraServers.length > 0) {
    await extraServers.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLE v2 change-event delivery, cursor ordering, non-blocking trigger & /v1/health v2 stats', () => {
  it('delivers unsubmitted -> submitted and dueDate updates via distinct itemKeys, keeps duplicates idempotent, and suppresses daily sync webhooks', async () => {
    const dir = makeTempDir();
    const clock = new MutableClock(Date.parse('2026-12-10T14:45:00.000Z'));
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    const db = store.getDatabase();
    migrateV2ControlPlaneSchema(db);

    const commRepo = new UnifiedSqliteCommunicationRepository({ db, historyStore: store });
    const outboxRepo = new SqliteOutboxRepository(db);
    const configRepo = new SqliteConfigRepository(db);
    const cursorRepo = new SqlitePollerCursorRepository(db);
    const telemetryRepo = new SqliteTelemetryRepository(db);
    const idGen = new CounterIdGenerator('t1');

    // Configure routing rule for CLE -> Osaka Univ
    configRepo.commitSnapshot({
      entries: {
        'routing.table': {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'unmatched' },
          rules: [
            {
              id: 'legacy-cle-academic',
              name: 'CLE Updates',
              priority: 10,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'cle' },
              action: {
                type: 'deliver',
                targetBotId: 'Osaka Univ',
                webhookRef: 'Osaka Univ',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0, startupGraceMs: 0 },
                deliverHandled: true,
              },
            },
          ],
        },
      },
      summary: 'seed cle routing',
      changedAt: new Date(clock.nowMs()).toISOString(),
    });

    // Seed pre-existing course, unsubmitted assignment, and static v2_envelopes row (exact production collision state)
    store.upsertCleCourse({
      courseId: '_238270_1',
      courseCode: '2026-08-082377-B',
      courseName: '99 情報通信工学専門実験 A',
      termId: '_422_1',
      termName: '2026年度 秋～冬学期',
      termStartDate: '2026-09-25T00:00:00.000Z',
      termEndDate: '2027-02-28T23:59:59.000Z',
      ultraStatus: 'ULTRA',
      isAvailable: true,
      isClosed: false,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_238270_1/outline',
      lastSyncedAt: '2026-12-10T13:16:54.714Z',
      updatedAt: '2026-12-10T13:16:54.714Z',
    });
    store.upsertCleAssignment({
      courseId: '_238270_1',
      contentId: '_3065466_1',
      columnId: '_1445043_1',
      title: 'レポート提出',
      description: '',
      contentHandler: 'resource/x-bb-asmt-test-link',
      dueDate: '2026-12-10T14:59:00.000Z',
      submissionStatus: 'unsubmitted',
      submittedAt: null,
      score: null,
      possiblePoints: 100,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_238270_1/outline',
      modifiedAt: '2026-11-26T04:53:27.644Z',
      updatedAt: '2026-12-10T13:16:54.714Z',
    });
    commRepo.saveEnvelope({
      source: 'cle',
      itemKey: 'assignment:_238270_1:_1445043_1',
      conversationKey: 'cle:course:_238270_1',
      scope: 'assignment',
      containers: [{ kind: 'course', id: '_238270_1', name: '99 情報通信工学専門実験 A' }],
      sender: { id: 'cle-system', displayName: '99 情報通信工学専門実験 A', kind: 'system' },
      tags: ['assignment', 'unsubmitted'],
      signals: ['deadline_updated'],
      content: { rawText: '[unsubmitted] レポート提出', normalizedText: '[unsubmitted] レポート提出', attachments: [] },
      traits: { contentKind: 'assignment', submissionStatus: 'unsubmitted' },
      timestamps: { occurredAt: '2026-12-10T13:16:54.714Z', capturedAt: '2026-12-10T13:23:02.842Z' },
    });

    let submissionState: 'submitted' | 'updated_due' | 'daily_new' = 'submitted';
    let currentDueDate = '2026-12-10T14:59:00.000Z';

    const sessionProvider = createMockCleSessionProvider(() => {
      const contents = [
        {
          id: '_3065466_1',
          title: 'レポート提出',
          contentHandler: 'resource/x-bb-asmt-test-link',
          modifiedDate: '2026-11-26T04:53:27.644Z',
          availability: { available: 'Yes' },
          contentDetail: {
            'resource/x-bb-asmt-test-link': {
              test: {
                gradingColumn: {
                  id: '_1445043_1',
                  dueDate: currentDueDate,
                  possible: 100,
                },
              },
            },
          },
        },
      ];
      if (submissionState === 'daily_new') {
        contents.push({
          id: '_3099999_1',
          title: '日次同期のみの新課題',
          contentHandler: 'resource/x-bb-asmt-test-link',
          modifiedDate: '2026-12-11T03:00:00.000Z',
          availability: { available: 'Yes' },
          contentDetail: {
            'resource/x-bb-asmt-test-link': {
              test: {
                gradingColumn: {
                  id: '_1499999_1',
                  dueDate: '2026-12-20T14:59:00.000Z',
                  possible: 100,
                },
              },
            },
          },
        });
      }
      return {
        terms: [
          {
            id: '_422_1',
            name: '2026年度 秋～冬学期',
            startDate: '2026-09-25T00:00:00.000Z',
            endDate: '2027-02-28T23:59:59.000Z',
            isAvailable: true,
          },
        ],
        memberships: [
          {
            courseId: '_238270_1',
            role: 'Student',
            isAvailable: true,
            course: {
              id: '_238270_1',
              courseId: '2026-08-082377-B',
              name: '99 情報通信工学専門実験 A',
              displayName: '99 情報通信工学専門実験 A',
              termId: '_422_1',
              ultraStatus: 'ULTRA',
              isAvailable: true,
              isClosed: false,
              isOrganization: false,
            },
          },
        ],
        contentsByCourse: { _238270_1: contents },
        gradesByCourse: {
          _238270_1: [
            {
              columnId: '_1445043_1',
              status: 'NeedsGrading',
              lastAttempt: {
                status: 'NeedsGrading',
                submittedDate: '2026-12-10T14:44:47.944Z',
                modifiedDate: '2026-12-10T14:44:47.944Z',
              },
              column: {
                id: '_1445043_1',
                contentId: '_3065466_1',
                columnName: 'レポート提出',
                dueDate: currentDueDate,
                scorePossible: 100,
                calculationType: 'NON_CALCULATED',
              },
            },
          ],
        },
        todoItems: { overdueItems: [], dueTodayItems: [], futureDueItems: [] },
        conversationsByCourse: { _238270_1: [] },
        announcementsByCourse: { _238270_1: { status: 200, results: [] } },
      };
    });

    const cleSync = new CleSyncService({
      store,
      attachmentsDir: join(dir, 'attachments'),
      profileDir: join(dir, 'cle-profile'),
      credentialsFile: join(dir, 'cle-creds.json'),
      configFile: join(dir, 'cle-config.json'),
      pollerStateFile: join(dir, 'cle-state.json'),
      sessionProvider,
      dryRun: true,
      globalCooldownMs: 0,
      courseCooldownMs: 0,
      sleep: async () => {},
      clock: {
        now: () => clock.nowMs(),
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
    });

    const ingestUseCase = new IngestEnvelopeUseCase({
      communicationRepo: commRepo,
      outboxRepo,
      configRepo,
      telemetryRepo,
      idGenerator: idGen,
      clock,
    });

    const eventBus = new InMemoryDomainEventBus();
    const cleAdapter = new CleV2Adapter({
      cleSync,
      store,
      eventBus,
      telemetryRepo,
      cursorRepo,
      idGenerator: idGen,
      nowMs: () => clock.nowMs(),
      getLastSeenIso: () => (cursorRepo.getCursor('cle')?.cursor?.lastSeenIso as string | undefined) ?? null,
      onEnvelopesCollected: async ({ envelopes, nextLastSeenIso }) => {
        let ingestedCount = 0;
        let duplicateCount = 0;
        for (const env of envelopes) {
          const r = await ingestUseCase.execute(env);
          if (r.status === 'duplicate') duplicateCount += 1;
          else ingestedCount += 1;
        }
        const existing = cursorRepo.getCursor('cle');
        cursorRepo.saveCursor({
          source: 'cle',
          cursor: { ...(existing?.cursor ?? {}), lastSeenIso: nextLastSeenIso },
          lastPolledAt: existing?.lastPolledAt ?? new Date(clock.nowMs()).toISOString(),
          lastSuccessAt: new Date(clock.nowMs()).toISOString(),
          lastError: null,
          consecutiveFailures: 0,
          updatedAt: new Date(clock.nowMs()).toISOString(),
        });
        return { ingestedCount, duplicateCount };
      },
    });
    cleAdapter.startEventSubscriptions();

    // 1. Trigger from Gmail -> unsubmitted -> submitted transition MUST ingest & enqueue for Osaka Univ
    await eventBus.publish({
      type: 'source.sync_requested',
      targetSource: 'cle',
      source: 'gmail',
      reason: 'email_notification',
      payload: {
        messageId: '1a2606a1f3463c8a',
        subject: '答案の提出を受領しました',
        courseCodes: ['2026-08-082377-B'],
      },
    });
    await cleAdapter.whenIdle();

    const batches1 = outboxRepo.listBatchesByStatus('pending', 20);
    expect(batches1).toHaveLength(1);
    expect(batches1[0]?.targetBotId).toBe('Osaka Univ');
    const submittedEnv = batches1[0]?.windowState.envelopes[0];
    expect(submittedEnv?.itemKey).toBe(
      'cle:change:_238270_1:assignment_submitted:_3065466_1:submitted:2026-12-10T14:44:47.944Z',
    );
    expect(submittedEnv?.traits.previousSubmissionStatus).toBe('unsubmitted');
    expect(submittedEnv?.traits.submissionStatus).toBe('submitted');
    expect(submittedEnv?.traits.courseCode).toBe('2026-08-082377-B');
    expect(submittedEnv?.content.rawText).toContain('unsubmitted -> submitted');

    // Verify telemetry poll_success recorded for cle
    const cleEvents = telemetryRepo.listEvents({ source: 'cle', eventType: 'poll_success' });
    expect(cleEvents).toHaveLength(1);
    expect(cleEvents[0]?.detail).toMatchObject({
      trigger: 'gmail',
      messageId: '1a2606a1f3463c8a',
      ingestedCount: 1,
      duplicateCount: 0,
    });

    // 2. Idempotency: re-ingesting the exact same envelope is duplicate
    const dupOutcome = await ingestUseCase.execute(submittedEnv);
    expect(dupOutcome.status).toBe('duplicate');

    // 3. Due-date update D1 -> D2 -> D1 -> D2 delivers all transitions without colliding
    clock.currentMs += 60_000;
    submissionState = 'updated_due';
    currentDueDate = '2026-12-12T14:59:00.000Z';
    await eventBus.publish({
      type: 'source.sync_requested',
      targetSource: 'cle',
      source: 'gmail',
      reason: 'email_notification',
      payload: { messageId: 'gm-due-upd-1', courseCodes: ['2026-08-082377-B'] },
    });
    await cleAdapter.whenIdle();

    clock.currentMs += 60_000;
    currentDueDate = '2026-12-10T14:59:00.000Z';
    await eventBus.publish({
      type: 'source.sync_requested',
      targetSource: 'cle',
      source: 'gmail',
      reason: 'email_notification',
      payload: { messageId: 'gm-due-upd-2', courseCodes: ['2026-08-082377-B'] },
    });
    await cleAdapter.whenIdle();

    clock.currentMs += 60_000;
    currentDueDate = '2026-12-12T14:59:00.000Z';
    await eventBus.publish({
      type: 'source.sync_requested',
      targetSource: 'cle',
      source: 'gmail',
      reason: 'email_notification',
      payload: { messageId: 'gm-due-upd-3', courseCodes: ['2026-08-082377-B'] },
    });
    await cleAdapter.whenIdle();

    const batches2 = outboxRepo.listBatchesByStatus('pending', 20);
    expect(batches2[0]?.windowState.envelopes).toHaveLength(4);
    const updatedEnv = batches2[0]?.windowState.envelopes[1];
    expect(updatedEnv?.itemKey).toMatch(/^cle:change:_238270_1:assignment_updated:_3065466_1:[0-9a-f]{12}$/);
    expect(updatedEnv?.content.rawText).toContain('締切変更:');
    expect(batches2[0]?.windowState.envelopes[3]?.itemKey).not.toBe(updatedEnv?.itemKey);
    expect(outboxRepo.countBatchesByStatusGroupedBySource('pending')).toEqual({ cle: 1 });

    // Partial sync failure recovery: executed=true, ok=false still yields detectedChanges envelopes
    const partialFailEnvs = cleAdapter.buildEnvelopesFromSyncResults([
      {
        ok: false,
        executed: true,
        rateLimited: false,
        retryAfterSec: 0,
        authBlocked: false,
        authState: 'ok',
        coursesSynced: 1,
        assignmentsUpserted: 1,
        messagesUpserted: 0,
        attachmentsDownloaded: 0,
        attachmentsSkipped: 0,
        changesDetected: 1,
        webhooksQueued: 1,
        error: 'Course B failed',
        detectedChanges: [
          {
            course: {
              courseId: '_238270_1',
              courseCode: '2026-08-082377-B',
              courseName: '99 情報通信工学専門実験 A',
              termId: '_422_1',
              termName: '2026年度 秋～冬学期',
              cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_238270_1/outline',
            },
            suppressWebhook: false,
            changes: [
              {
                id: '_partial_1',
                eventType: 'announcement_added',
                title: 'Partial A Announcement',
                content: 'Saved before Course B failed',
                occurredAt: '2026-12-10T15:00:00.000Z',
              },
            ],
          },
        ],
      },
    ]);
    expect(partialFailEnvs).toHaveLength(1);
    expect(partialFailEnvs[0]?.itemKey).toBe('cle:change:_238270_1:announcement_added:_partial_1');

    // 4. Daily sync (suppressWebhook: true) must NOT emit webhooks or v2 envelopes
    clock.currentMs += 60_000;
    submissionState = 'daily_new';
    const dailyRes = await cleSync.sync({ force: true, suppressWebhook: true, trigger: 'daily' });
    expect(dailyRes.ok).toBe(true);
    expect(dailyRes.changesDetected).toBe(1);
    expect(dailyRes.webhooksQueued).toBe(0);
    expect(cleAdapter.buildEnvelopesFromSyncResults([dailyRes])).toHaveLength(0);

    // Subsequent poll() after daily sync must not re-emit the daily-suppressed assignment
    const pollAfterDaily = await cleAdapter.poll({});
    expect(pollAfterDaily.envelopes).toHaveLength(0);

    cleAdapter.stopEventSubscriptions();
    await cleAdapter.whenIdle();
    store.close();
  });

  it('computes max occurredAt across out-of-order due_date assignments and captures old-timestamp announcements by capturedAt', () => {
    const dir = makeTempDir();
    const nowMs = Date.parse('2026-12-10T14:46:00.000Z');
    const store = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite') });
    const db = store.getDatabase();
    migrateV2ControlPlaneSchema(db);

    store.upsertCleCourse({
      courseId: '_211604_1',
      courseCode: '2025-08-082175-B',
      courseName: '数値解析',
      termId: '_366_1',
      termName: '2025年度',
      termStartDate: null,
      termEndDate: null,
      ultraStatus: 'ULTRA',
      isAvailable: true,
      isClosed: false,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_211604_1/outline',
      lastSyncedAt: '2026-12-10T13:22:51.146Z',
      updatedAt: '2026-12-10T13:22:51.146Z',
    });
    store.upsertCleCourse({
      courseId: '_238270_1',
      courseCode: '2026-08-082377-B',
      courseName: '実験A',
      termId: '_422_1',
      termName: '2026年度',
      termStartDate: null,
      termEndDate: null,
      ultraStatus: 'ULTRA',
      isAvailable: true,
      isClosed: false,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_238270_1/outline',
      lastSyncedAt: '2026-12-10T14:45:24.731Z',
      updatedAt: '2026-12-10T14:45:24.731Z',
    });

    // Assignment with LATER due_date but OLDER updated_at (sorted last by listCleAssignments)
    store.upsertCleAssignment({
      courseId: '_211604_1',
      contentId: '_3087444_1',
      columnId: '_1447035_1',
      title: '課題2026/12/02',
      description: '',
      contentHandler: 'resource/x-bb-assignment',
      dueDate: '2026-12-11T14:59:00.000Z',
      submissionStatus: 'unsubmitted',
      submittedAt: null,
      score: null,
      possiblePoints: 100,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_211604_1/outline',
      modifiedAt: '2026-12-02T00:00:00.000Z',
      updatedAt: '2026-12-10T13:22:51.146Z',
    });
    // Assignment with EARLIER due_date but NEWER updated_at
    store.upsertCleAssignment({
      courseId: '_238270_1',
      contentId: '_3065466_1',
      columnId: '_1445043_1',
      title: 'レポート提出',
      description: '',
      contentHandler: 'resource/x-bb-asmt-test-link',
      dueDate: '2026-12-10T14:59:00.000Z',
      submissionStatus: 'submitted',
      submittedAt: '2026-12-10T14:44:47.944Z',
      score: null,
      possiblePoints: 100,
      cleUrl: 'https://www.cle.osaka-u.ac.jp/ultra/courses/_238270_1/outline',
      modifiedAt: '2026-11-26T04:53:27.644Z',
      updatedAt: '2026-12-10T14:45:24.731Z',
    });

    // Newly captured announcement whose upstream postedAt predates lastSeenIso
    store.ingestBatch({
      events: [
        {
          schemaVersion: SCHEMA_VERSION,
          platform: 'cle',
          source: 'cle-sync',
          eventType: 'history_message',
          deliveryMode: 'backfill',
          conversationKey: 'cle:course:_238270_1',
          scope: 'guild',
          guild: { id: '_422_1', name: '2026年度' },
          channel: { id: '_238270_1', name: '2026-08-082377-B : 実験A' },
          message: {
            id: 'cle:ann:_old_posted_newly_revealed_1',
            authorId: 'cle:course:_238270_1',
            authorName: 'Instructor',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: '[アナウンス] 事前作成済みのお知らせ',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-11-01T00:00:00.000Z',
            capturedAt: '2026-12-10T14:45:24.731Z',
            jumpUrl: null,
            captureOrigin: 'rest_history',
          },
        },
      ],
    });

    const adapter = new CleV2Adapter({ store, nowMs: () => nowMs });
    const envelopes = adapter.collectEnvelopesSince({ lastSeenIso: '2026-12-10T13:16:54.714Z' }, nowMs);

    expect(envelopes.map((e) => e.itemKey)).toContain('cle:ann:_old_posted_newly_revealed_1');
    // Last assignment in due_date ASC order is _211604_1 (13:22:51.146Z), NOT _238270_1 (14:45:24.731Z)
    expect(envelopes.at(-1)?.timestamps.occurredAt).toBe('2026-12-10T13:22:51.146Z');

    const maxIso = computeMaxEnvelopeTimestampIso(
      envelopes,
      '2026-12-10T13:16:54.714Z',
      new Date(nowMs).toISOString(),
      { timestampField: 'capturedAt' },
    );
    expect(maxIso).toBe('2026-12-10T14:45:24.731Z');
    store.close();
  });

  it('triggers CLE sync non-blockingly, serializes concurrent triggers, logs errors, and exposes live v2 stats on /v1/health', async () => {
    const dir = makeTempDir();
    const clock = new MutableClock(Date.parse('2026-12-10T14:45:00.000Z'));
    const logs: string[] = [];
    const logger = createSafeLogger(['rt-secret-123', 'gm-access-token'], (line) => {
      logs.push(line);
    });

    const deliveredWebhooks: Array<{ url: string; body: Record<string, unknown> }> = [];
    const webhookServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
      req.on('end', () => {
        deliveredWebhooks.push({
          url: req.url ?? '',
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => webhookServer.listen(0, '127.0.0.1', r));
    const hookPort = (webhookServer.address() as { port: number }).port;
    extraServers.push({ close: () => new Promise<void>((r) => webhookServer.close(() => r())) });

    // Gate CLE session to prove GmailV2Adapter.poll() returns BEFORE CLE Playwright sync finishes
    let releaseCleGate!: () => void;
    let cleGate = new Promise<void>((resolve) => {
      releaseCleGate = resolve;
    });
    let failCle = false;
    let clePollRound = 0;

    const cleCredsFile = join(dir, 'cle-creds.json');
    const cleConfigFile = join(dir, 'cle-config.json');
    const cleStateFile = join(dir, 'cle-state.json');
    const gmailTokenFile = join(dir, 'gmail-oauth.json');
    writeFileSync(cleCredsFile, JSON.stringify({ username: 'u1', password: 'pw' }), 'utf8');
    writeFileSync(cleConfigFile, JSON.stringify({}), 'utf8');
    writeFileSync(
      gmailTokenFile,
      JSON.stringify({
        clientId: 'test-client-id',
        accessToken: 'gm-access-token',
        refreshToken: 'rt-secret-123',
        expiresAtMs: clock.nowMs() + 3_600_000,
        tokenUri: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
        ownerEmail: 'ita.kosu55@gmail.com',
      }),
      'utf8',
    );

    const cleSessionProvider = createMockCleSessionProvider(
      () => ({
        terms: [
          {
            id: '_422_1',
            name: '2026年度 秋～冬学期',
            startDate: '2026-09-25T00:00:00.000Z',
            endDate: '2027-02-28T23:59:59.000Z',
            isAvailable: true,
          },
        ],
        memberships: [
          {
            courseId: '_238270_1',
            role: 'Student',
            isAvailable: true,
            course: {
              id: '_238270_1',
              courseId: '2026-08-082377-B',
              name: '99 情報通信工学専門実験 A',
              displayName: '99 情報通信工学専門実験 A',
              termId: '_422_1',
              ultraStatus: 'ULTRA',
              isAvailable: true,
              isClosed: false,
              isOrganization: false,
            },
          },
        ],
        contentsByCourse: {
          _238270_1: [
            {
              id: '_3065466_1',
              title: 'レポート提出',
              contentHandler: 'resource/x-bb-asmt-test-link',
              modifiedDate: '2026-11-26T04:53:27.644Z',
              availability: { available: 'Yes' },
              contentDetail: {
                'resource/x-bb-asmt-test-link': {
                  test: {
                    gradingColumn: {
                      id: '_1445043_1',
                      dueDate: '2026-12-10T14:59:00.000Z',
                      possible: 100,
                    },
                  },
                },
              },
            },
          ],
        },
        gradesByCourse: {
          _238270_1: [
            {
              columnId: '_1445043_1',
              status: clePollRound === 0 ? 'NotAttempted' : 'NeedsGrading',
              ...(clePollRound > 0
                ? {
                    lastAttempt: {
                      status: 'NeedsGrading',
                      submittedDate: '2026-12-10T14:44:47.944Z',
                      modifiedDate: '2026-12-10T14:44:47.944Z',
                    },
                  }
                : {}),
              column: {
                id: '_1445043_1',
                contentId: '_3065466_1',
                columnName: 'レポート提出',
                dueDate: '2026-12-10T14:59:00.000Z',
                scorePossible: 100,
                calculationType: 'NON_CALCULATED',
              },
            },
          ],
        },
        todoItems: { overdueItems: [], dueTodayItems: [], futureDueItems: [] },
        conversationsByCourse: { _238270_1: [] },
        announcementsByCourse: { _238270_1: { status: 200, results: [] } },
      }),
      {
        gatePromise: () => cleGate,
        shouldThrow: () => (failCle ? new Error('Simulated CLE failure') : null),
      },
    );

    const mockGmailOAuth: GoogleChatTokenProvider = {
      async getAccessToken() {
        return { accessToken: 'gm-access-token', ownerEmail: 'ita.kosu55@gmail.com', ownerUserId: null };
      },
    };
    const v2EventBus = new InMemoryDomainEventBus();
    let gmailHistoryCall = 0;
    const gmailV2Adapter = new GmailV2Adapter({
      oauthClient: mockGmailOAuth,
      eventBus: v2EventBus,
      ownerEmail: 'ita.kosu55@gmail.com',
      nowMs: () => clock.nowMs(),
      logger,
      fetch: async (input) => {
        const u = String(input);
        if (u.endsWith('/users/me/profile')) {
          return new Response(JSON.stringify({ emailAddress: 'ita.kosu55@gmail.com', historyId: '4482300' }), { status: 200 });
        }
        if (u.endsWith('/users/me/labels')) {
          return new Response(JSON.stringify({ labels: [{ id: 'LBL_INBOX', name: 'Orca/Inbox' }] }), { status: 200 });
        }
        if (u.includes('/users/me/history')) {
          gmailHistoryCall += 1;
          const msgId = `gm-cle-${gmailHistoryCall}`;
          return new Response(
            JSON.stringify({
              historyId: String(4482300 + gmailHistoryCall),
              history: [{ id: String(4482300 + gmailHistoryCall), messagesAdded: [{ message: { id: msgId, threadId: msgId } }] }],
            }),
            { status: 200 },
          );
        }
        if (u.includes('/users/me/messages/gm-cle-')) {
          const msgId = u.includes('gm-cle-2') ? 'gm-cle-2' : 'gm-cle-1';
          const bodyB64 = Buffer.from('2026-08-082377-B アセスメントが提出されました', 'utf8').toString('base64url');
          return new Response(
            JSON.stringify({
              id: msgId,
              threadId: msgId,
              labelIds: ['LBL_INBOX'],
              internalDate: String(clock.nowMs()),
              snippet: '2026-08-082377-B 99 情報通信工学専門実験 A',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'do-not-reply@cle.osaka-u.ac.jp' },
                  { name: 'To', value: 'u713551d@ecs.osaka-u.ac.jp' },
                  { name: 'Subject', value: '答案の提出を受領しました' },
                ],
                body: { data: bodyB64 },
              },
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const cfg = loadBridgeConfig(
      {
        PORT: '0',
        BRIDGE_TOKEN: 'health-test-token-123',
        DRY_RUN: 'false',
        DB_FILE: join(dir, 'bridge.sqlite'),
        SECRETS_FILE: join(dir, 'secrets.json'),
        GMAIL_POLL_ENABLED: 'true',
        GMAIL_OAUTH_TOKEN_FILE: gmailTokenFile,
        CLE_ENABLED: 'true',
        CLE_CREDENTIALS_FILE: cleCredsFile,
        CLE_CONFIG_FILE: cleConfigFile,
        CLE_POLLER_STATE_FILE: cleStateFile,
        CLE_GLOBAL_COOLDOWN_MS: '0',
        CLE_COURSE_COOLDOWN_MS: '0',
        UNREPLIED_DELAY_MS: '0',
        UNREPLIED_MAX_WAIT_MS: '0',
        STARTUP_GRACE_MS: '0',
      },
      { envFile: '__nonexistent__.env', cwd: dir },
    );

    // Note: server.ts creates its own v2EventBus internally; verify GmailV2Adapter <-> CleV2Adapter
    // wiring via server's v2 control plane AND standalone non-blocking adapter check.
    const handle = createBridgeServer({
      config: cfg,
      logger,
      outboxFlushIntervalMs: 60_000,
      cleSessionProvider,
      cleSleep: async () => {},
      gmailV2Fetch: async (input) => {
        const u = String(input);
        if (u.endsWith('/users/me/profile')) {
          return new Response(JSON.stringify({ emailAddress: 'ita.kosu55@gmail.com', historyId: '4482300' }), { status: 200 });
        }
        if (u.endsWith('/users/me/labels')) {
          return new Response(JSON.stringify({ labels: [{ id: 'LBL_INBOX', name: 'Orca/Inbox' }] }), { status: 200 });
        }
        if (u.includes('/users/me/history')) {
          gmailHistoryCall += 1;
          const msgId = `gm-cle-${gmailHistoryCall}`;
          return new Response(
            JSON.stringify({
              historyId: String(4482300 + gmailHistoryCall),
              history: [{ id: String(4482300 + gmailHistoryCall), messagesAdded: [{ message: { id: msgId, threadId: msgId } }] }],
            }),
            { status: 200 },
          );
        }
        if (u.includes('/users/me/messages/gm-cle-')) {
          const msgId = u.includes('gm-cle-2') ? 'gm-cle-2' : 'gm-cle-1';
          const bodyB64 = Buffer.from('2026-08-082377-B アセスメントが提出されました', 'utf8').toString('base64url');
          return new Response(
            JSON.stringify({
              id: msgId,
              threadId: msgId,
              labelIds: ['LBL_INBOX'],
              internalDate: String(clock.nowMs()),
              snippet: '2026-08-082377-B 99 情報通信工学専門実験 A',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'do-not-reply@cle.osaka-u.ac.jp' },
                  { name: 'To', value: 'u713551d@ecs.osaka-u.ac.jp' },
                  { name: 'Subject', value: '答案の提出を受領しました' },
                ],
                body: { data: bodyB64 },
              },
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
      clock: {
        now: () => clock.nowMs(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
    });
    handlesToStop.push(handle);

    const { url } = await handle.start();
    const authHeaders = {
      'content-type': 'application/json',
      authorization: 'Bearer health-test-token-123',
    };

    // Configure webhooks & v2 routing table (making Gmail + CLE v2 active)
    await fetch(`${url}/v2/webhooks/Osaka%20Univ`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ url: `http://127.0.0.1:${hookPort}/cle` }),
    });
    await fetch(`${url}/v2/webhooks/Inbox%20Router`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ url: `http://127.0.0.1:${hookPort}/gmail` }),
    });
    await fetch(`${url}/v2/routing/rules`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        routingTable: {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'unmatched' },
          rules: [
            {
              id: 'legacy-gmail-inbox',
              name: 'Gmail',
              priority: 20,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'gmail' },
              action: {
                type: 'deliver',
                targetBotId: 'Inbox Router',
                webhookRef: 'Inbox Router',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0, startupGraceMs: 0 },
              },
            },
            {
              id: 'legacy-cle-academic',
              name: 'CLE',
              priority: 10,
              enabled: true,
              when: { op: 'eq', field: 'source', value: 'cle' },
              action: {
                type: 'deliver',
                targetBotId: 'Osaka Univ',
                webhookRef: 'Osaka Univ',
                debouncePolicy: { slidingWindowMs: 0, maxWaitMs: 0, startupGraceMs: 0 },
              },
            },
          ],
        },
      }),
    });

    // Seed initial gmail cursor so poll fetches history
    handle.v2.cursorRepo.saveCursor({
      source: 'gmail',
      cursor: { historyId: '4482299' },
      lastPolledAt: null,
      lastSuccessAt: null,
      lastError: null,
      consecutiveFailures: 0,
      updatedAt: new Date(clock.nowMs()).toISOString(),
    });

    // Seed initial unsubmitted CLE state first with gate open
    releaseCleGate();
    await handle.cleSync!.sync({ force: true, suppressWebhook: true, trigger: 'daily' });

    // Now lock the CLE gate and transition CLE assignment to submitted
    clePollRound = 1;
    cleGate = new Promise<void>((resolve) => {
      releaseCleGate = resolve;
    });

    // Gmail poll MUST return immediately while CLE session is still blocked on cleGate!
    const gmailPollRes = await handle.v2.pollingScheduler.triggerPollNow('gmail', { force: true });
    expect(gmailPollRes).toMatchObject({ status: 'succeeded', source: 'gmail', ingestedCount: 1 });

    // CLE gate hasn't resolved yet, confirming non-blocking Gmail poll
    expect(handle.v2.outboxRepo.listBatchesByStatus('pending', 20).some((b) => b.source === 'cle')).toBe(false);

    // Also enqueue a 2nd overlapping trigger while 1st is blocked, which will simulate an error
    failCle = true;
    await handle.v2.eventBus.publish({
      type: 'source.sync_requested',
      targetSource: 'cle',
      source: 'gmail',
      reason: 'email_notification',
      payload: { messageId: 'gm-cle-2', courseCodes: ['2026-08-082377-B'] },
    });

    // Release gate: 1st trigger succeeds (actually sees failCle=true? Set failCle=false for 1st, then fail?)
    // Keep failCle=false for 1st, wait — provider checks shouldThrow when opening session, so 1st already entered gate!
    // Actually openAuthenticatedSession awaits gate BEFORE checking shouldThrow, so set failCle=false, release, then verify both serialize cleanly.
    failCle = false;
    releaseCleGate();

    const cleAdapter = handle.v2.manifestRegistry.getAdapter('cle') as CleV2Adapter;
    await cleAdapter.whenIdle();

    // Flush outbox & verify Osaka Univ received the CLE submission update
    const flushRes = await handle.v2.flushOutboxUseCase.execute();
    expect(flushRes.deliveredCount).toBeGreaterThanOrEqual(2);
    expect(deliveredWebhooks.some((w) => w.url === '/cle')).toBe(true);

    // Check v2_delivery_events telemetry for cle poll_success
    const clePollEvents = handle.v2.telemetryRepo.listEvents({ source: 'cle', eventType: 'poll_success' });
    expect(clePollEvents.length).toBeGreaterThanOrEqual(1);
    expect(clePollEvents.some((e) => e.detail?.trigger === 'gmail')).toBe(true);

    // Check /v1/health reports live v2 poller stats instead of stale v1 zeros
    const healthRes = await fetch(`${url}/v1/health`, {
      headers: { authorization: 'Bearer health-test-token-123' },
    });
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      stats: {
        gmailPoller: {
          mode?: string;
          enabled: boolean;
          lastPollAt: string | null;
          pollCycles: number;
          historyId: string | null;
        };
        cle: {
          mode?: string;
          v2Poller?: { syncRequestedCount: number; pollCycles: number };
        };
        v2Pollers?: {
          gmail: { active: boolean; pollCycles: number; lastPollAt: string | null };
          cle: { active: boolean; syncRequestedCount: number };
        };
      };
    };

    expect(healthJson.stats.gmailPoller.mode).toBe('v2');
    expect(healthJson.stats.gmailPoller.enabled).toBe(true);
    expect(healthJson.stats.gmailPoller.lastPollAt).not.toBeNull();
    expect(healthJson.stats.gmailPoller.pollCycles).toBeGreaterThanOrEqual(1);
    expect(healthJson.stats.gmailPoller.historyId).toBe('4482301');
    expect(healthJson.stats.cle.mode).toBe('v2');
    expect(healthJson.stats.cle.v2Poller?.syncRequestedCount).toBeGreaterThanOrEqual(2);
    expect(healthJson.stats.v2Pollers?.gmail.active).toBe(true);
    expect(healthJson.stats.v2Pollers?.cle.active).toBe(true);

    // Verify logs captured INFO entries and did NOT leak any secrets
    const joinedLogs = logs.join('\n');
    expect(joinedLogs).toContain('Gmail で CLE 通知メールを検知しました');
    expect(joinedLogs).toContain('Gmail トリガー CLE 同期が完了しました');
    expect(joinedLogs).not.toContain('rt-secret-123');
    expect(joinedLogs).not.toContain('gm-access-token');

    // Verify standalone error logging & poll_error telemetry
    const errLogs: string[] = [];
    const errCleAdapter = new CleV2Adapter({
      eventBus: gmailV2Adapter['eventBus'],
      telemetryRepo: handle.v2.telemetryRepo,
      idGenerator: new CounterIdGenerator('errt'),
      logger: createSafeLogger([], (l) => {
        errLogs.push(l);
      }),
      onSyncTrigger: async () => {
        throw new Error('boom-cle-sync');
      },
    });
    errCleAdapter.startEventSubscriptions();
    await gmailV2Adapter['eventBus']!.publish({
      type: 'source.sync_requested',
      targetSource: 'cle',
      source: 'gmail',
      reason: 'email_notification',
      payload: { messageId: 'gm-err-1', courseCodes: [] },
    });
    await errCleAdapter.whenIdle();
    errCleAdapter.stopEventSubscriptions();

    expect(errLogs.join('\n')).toContain('boom-cle-sync');
    const cleErrorEvents = handle.v2.telemetryRepo.listEvents({ source: 'cle', eventType: 'poll_error' });
    expect(cleErrorEvents.some((e) => e.detail?.messageId === 'gm-err-1')).toBe(true);
  });
});
