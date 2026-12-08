// 大阪大学 CLE (Blackboard Learn Ultra) 内部 JSON API クライアント・パーサ
// 観測済みスキーマ（data/cle-probe-report.json）準拠。

import {
  selectLatestActiveTermIds,
  type CleAssignmentSubmissionStatus,
  type CleTermCandidate,
} from '@orca-social-bridge/core';
import type { CleAuthenticatedSession } from './cle-browser.js';
import type { CleUserConfig } from './cle-state.js';

export interface CleUserMe {
  id: string;
  uuid?: string;
}

export interface CleTerm {
  id: string;
  name: string;
  startDate: string | null;
  endDate: string | null;
  isAvailable: boolean;
}

export interface CleCourseMembership {
  role: string;
  isAvailable: boolean;
  course: {
    id: string;
    courseId: string;
    displayId?: string;
    name: string;
    displayName?: string;
    ultraStatus: string;
    isAvailable: boolean;
    isClosed: boolean;
    isOrganization: boolean;
    termId: string | null;
    term?: CleTerm | null;
    externalAccessUrl?: string | null;
  };
}

export interface CleParsedAttachmentRef {
  attachmentKey: string;
  sourcePath: string;
  filename: string;
  mimeType: string | null;
  fileSize: number | null;
  modifiedKey: string;
}

export interface CleRawContentItem {
  id: string;
  parentId?: string | null;
  courseId?: string;
  title?: string;
  description?: string;
  contentHandler?: string;
  modifiedDate?: number | string | null;
  visibility?: string;
  body?: {
    rawText?: string;
    displayText?: string;
    webLocation?: string;
  };
  genericReadOnlyData?: {
    dueDate?: string | null;
    hasGradeColumn?: boolean;
  };
  contentDetail?: Record<string, unknown>;
}

export interface CleParsedContentItem {
  contentId: string;
  parentId: string | null;
  title: string;
  contentHandler: string;
  isFolder: boolean;
  isAssignment: boolean;
  isMaterial: boolean;
  descriptionText: string;
  dueDate: string | null;
  columnId: string | null;
  possiblePoints: number | null;
  modifiedAt: string | null;
  modifiedKey: string;
  cleUrl: string;
  attachments: CleParsedAttachmentRef[];
  raw: CleRawContentItem;
}

export interface CleGradebookGradeEntry {
  columnId: string;
  userId?: string;
  status?: string | null;
  manualGrade?: string | null;
  manualStatus?: string | null;
  firstAttemptId?: string | null;
  lastAttemptId?: string | null;
  lowestAttemptId?: string | null;
  highestAttemptId?: string | null;
  pointsPossible?: number | null;
  effectiveScore?: number | null;
  displayGrade?: {
    score?: number | null;
    text?: string | null;
    grade?: string | null;
  } | null;
  submissionStatus?: {
    status?: string | null;
  } | null;
  lastAttempt?: {
    id?: string;
    status?: string | null;
    attemptDate?: string | null;
    modifiedDate?: string | null;
    attemptFirstGradedDate?: string | null;
    attemptLastGradedDate?: string | null;
    score?: number | null;
    attemptReceipt?: {
      submissionDate?: string | null;
    } | null;
  } | null;
  column?: {
    id?: string;
    contentId?: string | null;
    columnName?: string | null;
    effectiveColumnName?: string | null;
    calculationType?: string | null;
    scorable?: boolean;
    dueDate?: string | null;
    possible?: number | null;
    deleted?: boolean;
    scoreProviderHandle?: string | null;
  } | null;
}

export interface CleTodoStudentItem {
  title: string;
  dueDate: string | null;
  courseId: string | null;
  contentId: string | null;
  columnId: string | null;
  possiblePoints: number | null;
  scoreProviderHandle: string | null;
}

export interface CleConversationMessageItem {
  id: string;
  conversationId: string;
  senderId: string | null;
  senderName: string;
  postDate: string | null;
  bodyText: string;
  isRead: boolean;
  cleUrl: string;
}

export interface CleAnnouncementItem {
  id: string;
  courseId: string;
  title: string;
  bodyText: string;
  authorName: string;
  postedAt: string | null;
  cleUrl: string;
  attachments: CleParsedAttachmentRef[];
}

export function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : _;
    });
}

export function stripHtmlToText(raw: string | null | undefined): string {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|tr|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/li>/gi, '')
    .replace(/<[^>]+>/g, ' ');
  text = decodeBasicHtmlEntities(text);
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function extractCourseCodesFromText(text: string | null | undefined): string[] {
  if (!text || typeof text !== 'string') return [];
  const matches = text.match(/\b20\d{2}-[0-9A-Za-z]+-[0-9A-Za-z]+(?:-[0-9A-Za-z]+)?\b/g);
  if (!matches) return [];
  return [...new Set(matches)];
}

export function normalizeModifiedAt(val: number | string | null | undefined): {
  iso: string | null;
  key: string;
} {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    const iso = new Date(val).toISOString();
    return { iso, key: String(val) };
  }
  if (typeof val === 'string' && val.trim().length > 0) {
    const trimmed = val.trim();
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 1_000_000_000_000) {
      return { iso: new Date(num).toISOString(), key: trimmed };
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return { iso: new Date(parsed).toISOString(), key: trimmed };
    }
    return { iso: null, key: trimmed };
  }
  return { iso: null, key: '' };
}

function normalizeBbcswebdavPath(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/bbcswebdav/')) {
    return trimmed.split('#')[0]!.split('?')[0]!;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname.toLowerCase().startsWith('/bbcswebdav/')) {
      return parsed.pathname;
    }
  } catch {
    // ignore
  }
  return null;
}

function filenameFromBbcswebdavPath(pathStr: string): string {
  const seg = pathStr.split('/').filter(Boolean).pop() ?? 'attachment';
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

export function extractBbcswebdavRefs(
  courseId: string,
  contentId: string,
  item: CleRawContentItem,
  modifiedKey: string,
): CleParsedAttachmentRef[] {
  const byPath = new Map<string, CleParsedAttachmentRef>();

  const addRef = (opts: {
    rawUrl: string;
    filename?: string | null;
    mimeType?: string | null;
    fileSize?: number | null;
    xid?: string | null;
  }) => {
    const sourcePath = normalizeBbcswebdavPath(opts.rawUrl);
    if (!sourcePath) return;
    // アイコンやテンプレート用 publicFiles は講義資料添付から除外
    if (sourcePath.startsWith('/bbcswebdav/library/publicFiles/')) return;
    const xidMatch = /\/(xid-\d+_\d+)/i.exec(sourcePath);
    const idToken = opts.xid?.trim() || xidMatch?.[1] || sourcePath;
    const attachmentKey = `${courseId}:${contentId}:${idToken}`;
    const prev = byPath.get(sourcePath);
    const filename =
      (opts.filename && opts.filename.trim()) ||
      prev?.filename ||
      filenameFromBbcswebdavPath(sourcePath);

    byPath.set(sourcePath, {
      attachmentKey,
      sourcePath,
      filename,
      mimeType: opts.mimeType ?? prev?.mimeType ?? null,
      fileSize:
        typeof opts.fileSize === 'number' && Number.isFinite(opts.fileSize)
          ? opts.fileSize
          : (prev?.fileSize ?? null),
      modifiedKey,
    });
  };

  // 1. contentDetail['resource/x-bb-file'].file
  const detail = item.contentDetail ?? {};
  const fileDetail = detail['resource/x-bb-file'] as Record<string, unknown> | undefined;
  if (fileDetail && typeof fileDetail === 'object') {
    const fileObj = fileDetail.file as Record<string, unknown> | undefined;
    if (fileObj && typeof fileObj === 'object') {
      const urlCandidate =
        (typeof fileObj.permanentUrl === 'string' && fileObj.permanentUrl) ||
        (typeof fileObj.viewerUrl === 'string' && fileObj.viewerUrl) ||
        '';
      if (urlCandidate) {
        addRef({
          rawUrl: urlCandidate,
          filename: typeof fileObj.fileName === 'string' ? fileObj.fileName : null,
          mimeType: typeof fileObj.mimeType === 'string' ? fileObj.mimeType : null,
          fileSize: typeof fileObj.fileSize === 'number' ? fileObj.fileSize : null,
          xid: typeof fileObj.xid === 'string' ? fileObj.xid : null,
        });
      }
    }
  }

  // 2. contentDetail 内の汎用 attachments / files オブジェクト再帰探索
  const walkDetail = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (Array.isArray(node)) {
      for (const child of node) walkDetail(child, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    const rawUrl =
      (typeof obj.permanentUrl === 'string' && obj.permanentUrl) ||
      (typeof obj.viewerUrl === 'string' && obj.viewerUrl) ||
      (typeof obj.downloadUrl === 'string' && obj.downloadUrl) ||
      (typeof obj.url === 'string' && obj.url) ||
      null;
    if (rawUrl && rawUrl.includes('/bbcswebdav/')) {
      addRef({
        rawUrl,
        filename:
          (typeof obj.fileName === 'string' && obj.fileName) ||
          (typeof obj.filename === 'string' && obj.filename) ||
          (typeof obj.name === 'string' && obj.name) ||
          null,
        mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : null,
        fileSize:
          typeof obj.fileSize === 'number'
            ? obj.fileSize
            : typeof obj.size === 'number'
              ? obj.size
              : null,
        xid: typeof obj.xid === 'string' ? obj.xid : null,
      });
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') {
        walkDetail(val, depth + 1);
      }
    }
  };
  walkDetail(detail);

  // 3. body.rawText / body.displayText / description 内の /bbcswebdav/... リンク抽出
  for (const html of [item.body?.rawText, item.body?.displayText, item.description]) {
    if (typeof html !== 'string' || !html.includes('/bbcswebdav/')) continue;
    const regex = /(?:https?:\/\/[^"'<>\s]+)?(\/bbcswebdav\/[^"'<>\s]+)/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
      const fullOrPath = match[0];
      addRef({ rawUrl: fullOrPath });
    }
  }

  return [...byPath.values()];
}

const ASSIGNMENT_HANDLERS = new Set([
  'resource/x-bb-asmt-test-link',
  'resource/x-bb-asmt-survey-link',
  'resource/x-bb-assignment',
]);

const MATERIAL_HANDLERS = new Set([
  'resource/x-bb-file',
  'resource/x-bb-document',
  'resource/x-bb-externallink',
  'resource/x-bb-courselink',
]);

export function parseCleContentItem(
  courseId: string,
  raw: CleRawContentItem,
  baseUrl: string,
): CleParsedContentItem | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const contentId = raw.id.trim();
  const handler = (raw.contentHandler ?? '').trim();
  const folderDetail = raw.contentDetail?.['resource/x-bb-folder'] as
    | { isFolder?: boolean; isBbPage?: boolean }
    | undefined;
  const isFolder = handler === 'resource/x-bb-folder' || folderDetail?.isFolder === true;
  const isAssignment =
    ASSIGNMENT_HANDLERS.has(handler) || Boolean(raw.genericReadOnlyData?.hasGradeColumn);
  const isMaterial = !isFolder && (MATERIAL_HANDLERS.has(handler) || !isAssignment);

  const { iso: modifiedAt, key: modifiedKey } = normalizeModifiedAt(raw.modifiedDate);

  const detail = raw.contentDetail ?? {};
  const asmtTest = (detail['resource/x-bb-asmt-test-link'] as Record<string, unknown> | undefined)?.test as
    | Record<string, unknown>
    | undefined;
  const asmtSurvey = (detail['resource/x-bb-asmt-survey-link'] as Record<string, unknown> | undefined)
    ?.survey as Record<string, unknown> | undefined;
  const gradingCol = (asmtTest?.gradingColumn ?? asmtSurvey?.gradingColumn) as
    | { id?: string; dueDate?: string | null; possible?: number | null }
    | undefined;
  const asmtMeta = (asmtTest?.assessment ?? asmtSurvey?.assessment) as
    | { description?: { rawText?: string; displayText?: string } | string }
    | undefined;

  let asmtDescHtml = '';
  if (asmtMeta?.description) {
    if (typeof asmtMeta.description === 'string') {
      asmtDescHtml = asmtMeta.description;
    } else {
      asmtDescHtml = asmtMeta.description.rawText ?? asmtMeta.description.displayText ?? '';
    }
  }

  const rawBodyText = stripHtmlToText(
    raw.body?.rawText || raw.body?.displayText || asmtDescHtml || raw.description || '',
  );

  const dueDateRaw = raw.genericReadOnlyData?.dueDate ?? gradingCol?.dueDate ?? null;
  const dueDate =
    typeof dueDateRaw === 'string' && dueDateRaw.trim()
      ? (Number.isFinite(Date.parse(dueDateRaw)) ? new Date(dueDateRaw).toISOString() : dueDateRaw)
      : null;

  const columnId = typeof gradingCol?.id === 'string' ? gradingCol.id : null;
  const possiblePoints =
    typeof gradingCol?.possible === 'number' && Number.isFinite(gradingCol.possible)
      ? gradingCol.possible
      : null;

  const cleUrl = `${baseUrl}/ultra/courses/${encodeURIComponent(courseId)}/outline`;
  const attachments = extractBbcswebdavRefs(courseId, contentId, raw, modifiedKey);

  return {
    contentId,
    parentId: typeof raw.parentId === 'string' ? raw.parentId : null,
    title: (raw.title ?? '').trim() || contentId,
    contentHandler: handler || 'unknown',
    isFolder,
    isAssignment,
    isMaterial,
    descriptionText: rawBodyText,
    dueDate,
    columnId,
    possiblePoints,
    modifiedAt,
    modifiedKey,
    cleUrl,
    attachments,
    raw,
  };
}

export function resolveSubmissionStatus(entry: CleGradebookGradeEntry): {
  status: CleAssignmentSubmissionStatus;
  submittedAt: string | null;
  score: number | null;
  possiblePoints: number | null;
} {
  const possiblePoints =
    typeof entry.pointsPossible === 'number' && Number.isFinite(entry.pointsPossible)
      ? entry.pointsPossible
      : typeof entry.column?.possible === 'number' && Number.isFinite(entry.column.possible)
        ? entry.column.possible
        : null;

  const displayScore =
    typeof entry.displayGrade?.score === 'number' && Number.isFinite(entry.displayGrade.score)
      ? entry.displayGrade.score
      : null;
  const effectiveScore =
    typeof entry.effectiveScore === 'number' && Number.isFinite(entry.effectiveScore)
      ? entry.effectiveScore
      : null;
  const attemptScore =
    typeof entry.lastAttempt?.score === 'number' && Number.isFinite(entry.lastAttempt.score)
      ? entry.lastAttempt.score
      : null;
  const rawScore = effectiveScore ?? displayScore ?? attemptScore;

  const submittedAtRaw =
    entry.lastAttempt?.attemptReceipt?.submissionDate ??
    entry.lastAttempt?.attemptDate ??
    entry.lastAttempt?.modifiedDate ??
    null;
  const submittedAt =
    typeof submittedAtRaw === 'string' && Number.isFinite(Date.parse(submittedAtRaw))
      ? new Date(submittedAtRaw).toISOString()
      : null;

  const topStatus = (typeof entry.status === 'string' ? entry.status : '').toUpperCase();
  const subStatus = (typeof entry.submissionStatus?.status === 'string' ? entry.submissionStatus.status : '').toUpperCase();
  const attemptStatus = (typeof entry.lastAttempt?.status === 'string' ? entry.lastAttempt.status : '').toUpperCase();

  const hasAttemptObject = Boolean(entry.lastAttempt);
  const hasAttemptIdRef = Boolean(
    entry.lastAttemptId ||
      entry.firstAttemptId ||
      entry.lowestAttemptId ||
      entry.highestAttemptId,
  );
  const hasAnyAttempt = hasAttemptObject || hasAttemptIdRef || submittedAt !== null;

  const isSubmittedTopOrSub =
    topStatus === 'NEEDS_GRADING' ||
    topStatus === 'SUBMITTED' ||
    topStatus === 'COMPLETED' ||
    subStatus === 'NEEDS_GRADING' ||
    subStatus === 'SUBMITTED' ||
    subStatus === 'COMPLETED';
  const isGradedTopOrSub =
    topStatus === 'GRADED' ||
    subStatus === 'GRADED' ||
    attemptStatus === 'GRADED' ||
    Boolean(entry.lastAttempt?.attemptFirstGradedDate) ||
    Boolean(entry.lastAttempt?.attemptLastGradedDate);

  // 下書き保存のみ（IN_PROGRESS で未提出、過去の完了提出もなし）は未提出扱い
  const isOnlyInProgress =
    (topStatus === 'IN_PROGRESS' || attemptStatus === 'IN_PROGRESS') &&
    !isSubmittedTopOrSub &&
    !isGradedTopOrSub &&
    !entry.lowestAttemptId &&
    !entry.highestAttemptId &&
    !entry.lastAttempt?.attemptReceipt;

  if (isOnlyInProgress) {
    return { status: 'unsubmitted', submittedAt: null, score: null, possiblePoints };
  }

  // 提出（attempt）がある場合
  if (hasAnyAttempt) {
    const hasRealGradeScore =
      (displayScore !== null && (displayScore > 0 || isGradedTopOrSub)) ||
      (effectiveScore !== null && (effectiveScore > 0 || isGradedTopOrSub)) ||
      (attemptScore !== null && (attemptScore > 0 || isGradedTopOrSub));

    if (isGradedTopOrSub || (hasRealGradeScore && !isSubmittedTopOrSub)) {
      return { status: 'graded', submittedAt, score: rawScore, possiblePoints };
    }
    return { status: 'submitted', submittedAt, score: rawScore, possiblePoints };
  }

  // 提出（attempt）がない場合: 0 点ダミーや NO_STATUS はすべて unsubmitted 扱い
  const hasManualGrade = typeof entry.manualGrade === 'string' && entry.manualGrade.trim().length > 0;
  const hasNonDummyRemoteGrade =
    (hasManualGrade || (displayScore !== null && displayScore > 0) || (effectiveScore !== null && effectiveScore > 0)) &&
    subStatus !== 'NO_STATUS' &&
    isGradedTopOrSub;

  if (hasNonDummyRemoteGrade) {
    return { status: 'graded', submittedAt: null, score: rawScore, possiblePoints };
  }

  if (isSubmittedTopOrSub) {
    return { status: 'submitted', submittedAt: null, score: rawScore, possiblePoints };
  }

  if (entry.column?.deleted) {
    return { status: 'unknown', submittedAt: null, score: null, possiblePoints };
  }

  return { status: 'unsubmitted', submittedAt: null, score: null, possiblePoints };
}

/**
 * 履修コース一覧から「対象となる Ultra コース」を厳密に絞り込む。
 * - Original (CLASSIC) コースおよび利用不可・クローズ済み・コミュニティは除外
 * - data/cle-config.json の excludedCourseIds / courseIds / termIds および自動今学期判定を適用
 */
export function selectTargetUltraCourses(
  memberships: readonly CleCourseMembership[],
  terms: readonly CleTerm[],
  userConfig: CleUserConfig,
  nowMs = Date.now(),
): CleCourseMembership[] {
  const excludedSet = new Set(userConfig.excludedCourseIds.map((s) => s.trim()).filter(Boolean));
  const explicitCourseSet = new Set(userConfig.courseIds.map((s) => s.trim()).filter(Boolean));
  const explicitTermSet = new Set(userConfig.termIds.map((s) => s.trim()).filter(Boolean));

  const eligibleUltra = memberships.filter((m) => {
    const c = m.course;
    if (!c || !c.id) return false;
    if (m.isAvailable === false) return false;
    if (c.isAvailable !== true) return false;
    if (c.isClosed === true) return false;
    if (c.isOrganization === true) return false;
    if (c.ultraStatus !== 'ULTRA') return false;
    if (excludedSet.has(c.id) || excludedSet.has(c.courseId) || (c.displayId && excludedSet.has(c.displayId))) {
      return false;
    }
    return true;
  });

  if (userConfig.includePastTerms && explicitTermSet.size === 0 && explicitCourseSet.size === 0) {
    return eligibleUltra;
  }

  // 履修中 Ultra コースに紐づく学期を統合して「今学期」を決定（履修のない特別学期に引っ張られないようにする）
  let targetTermIds: Set<string>;
  if (explicitTermSet.size > 0) {
    targetTermIds = explicitTermSet;
  } else {
    const termMap = new Map<string, CleTermCandidate>();
    for (const t of terms) {
      termMap.set(t.id, t);
    }
    const enrolledTerms: CleTermCandidate[] = [];
    for (const m of eligibleUltra) {
      const tid = m.course.termId ?? m.course.term?.id;
      if (!tid) continue;
      const fromCourse = m.course.term;
      const fromCatalog = termMap.get(tid);
      enrolledTerms.push({
        id: tid,
        name: fromCourse?.name ?? fromCatalog?.name ?? null,
        startDate: fromCourse?.startDate ?? fromCatalog?.startDate ?? null,
        endDate: fromCourse?.endDate ?? fromCatalog?.endDate ?? null,
        isAvailable: fromCourse?.isAvailable ?? fromCatalog?.isAvailable ?? true,
      });
    }
    targetTermIds = selectLatestActiveTermIds(enrolledTerms, nowMs);
  }

  return eligibleUltra.filter((m) => {
    const c = m.course;
    const matchesExplicitCourse =
      explicitCourseSet.has(c.id) ||
      explicitCourseSet.has(c.courseId) ||
      (c.displayId ? explicitCourseSet.has(c.displayId) : false);
    if (matchesExplicitCourse) return true;
    if (explicitCourseSet.size > 0 && explicitTermSet.size === 0) {
      return false;
    }
    const tid = c.termId ?? c.term?.id ?? null;
    if (targetTermIds.size === 0) return true;
    return tid !== null && targetTermIds.has(tid);
  });
}

interface ClePagedResponse<T> {
  results?: T[];
  paging?: { nextPage?: string };
}

export class CleApiClient {
  private readonly session: CleAuthenticatedSession;
  private readonly requestIntervalMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private lastRequestAtMs = 0;
  private requestChain: Promise<unknown> = Promise.resolve();

  constructor(opts: {
    session: CleAuthenticatedSession;
    requestIntervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
  }) {
    this.session = opts.session;
    this.requestIntervalMs = Math.max(0, opts.requestIntervalMs ?? 400);
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.requestChain.then(async () => {
      if (this.requestIntervalMs > 0 && this.lastRequestAtMs > 0) {
        const elapsed = Date.now() - this.lastRequestAtMs;
        if (elapsed < this.requestIntervalMs) {
          await this.sleepFn(this.requestIntervalMs - elapsed);
        }
      }
      this.lastRequestAtMs = Date.now();
      return fn();
    });
    this.requestChain = run.catch(() => {});
    return run;
  }

  private async getJson<T>(pathOrUrl: string): Promise<{ status: number; ok: boolean; data: T | null }> {
    return this.runSerialized(async () => {
      const res = await this.session.fetchJson(pathOrUrl, { method: 'GET' });
      return {
        status: res.status,
        ok: res.ok,
        data: res.ok ? (res.json as T) : null,
      };
    });
  }

  private async postJson<T>(
    pathOrUrl: string,
    body: unknown,
  ): Promise<{ status: number; ok: boolean; data: T | null }> {
    return this.runSerialized(async () => {
      const res = await this.session.fetchJson(pathOrUrl, { method: 'POST', body });
      return {
        status: res.status,
        ok: res.ok,
        data: res.ok ? (res.json as T) : null,
      };
    });
  }

  async fetchMe(): Promise<CleUserMe> {
    const res = await this.getJson<CleUserMe>('/learn/api/v1/users/me');
    if (!res.ok || !res.data?.id) {
      throw new Error(`CLE /users/me 取得に失敗しました (HTTP ${res.status})`);
    }
    return res.data;
  }

  async fetchTerms(): Promise<CleTerm[]> {
    const res = await this.getJson<{ results?: CleTerm[] }>('/learn/api/v1/terms?limit=1000');
    if (!res.ok || !Array.isArray(res.data?.results)) {
      return [];
    }
    return res.data.results;
  }

  async fetchMemberships(): Promise<CleCourseMembership[]> {
    const all: CleCourseMembership[] = [];
    let nextPath: string | null =
      '/learn/api/v1/users/me/memberships?organization=false&expand=course.term&limit=100';
    for (let page = 0; page < 20 && nextPath; page += 1) {
      const res: { status: number; ok: boolean; data: ClePagedResponse<CleCourseMembership> | null } =
        await this.getJson<ClePagedResponse<CleCourseMembership>>(nextPath);
      if (!res.ok || !Array.isArray(res.data?.results)) break;
      all.push(...res.data.results);
      const np = res.data.paging?.nextPage?.trim();
      nextPath = np && np.length > 0 ? np : null;
    }
    return all;
  }

  async fetchTodoStudentItems(): Promise<CleTodoStudentItem[]> {
    const res = await this.getJson<{
      overdueItems?: Array<Record<string, unknown>>;
      dueTodayItems?: Array<Record<string, unknown>>;
      futureDueItems?: Array<Record<string, unknown>>;
    }>('/learn/api/v1/calendars/todo/studentItems');
    if (!res.ok || !res.data) return [];

    const combined = [
      ...(res.data.overdueItems ?? []),
      ...(res.data.dueTodayItems ?? []),
      ...(res.data.futureDueItems ?? []),
    ];

    const out: CleTodoStudentItem[] = [];
    for (const raw of combined) {
      if (!raw || typeof raw !== 'object') continue;
      const col = (raw.column ?? {}) as Record<string, unknown>;
      const title =
        (typeof raw.title === 'string' && raw.title.trim()) ||
        (typeof col.columnName === 'string' && col.columnName.trim()) ||
        '';
      if (!title) continue;
      const dueRaw = (raw.dueDate ?? col.dueDate) as string | undefined;
      const dueDate =
        typeof dueRaw === 'string' && Number.isFinite(Date.parse(dueRaw))
          ? new Date(dueRaw).toISOString()
          : null;
      out.push({
        title,
        dueDate,
        courseId: typeof col.courseId === 'string' ? col.courseId : null,
        contentId: typeof col.contentId === 'string' ? col.contentId : null,
        columnId: typeof col.id === 'string' ? col.id : null,
        possiblePoints: typeof col.possible === 'number' ? col.possible : null,
        scoreProviderHandle:
          typeof col.scoreProviderHandle === 'string' ? col.scoreProviderHandle : null,
      });
    }
    return out;
  }

  async fetchCourseContentsTree(courseId: string): Promise<CleParsedContentItem[]> {
    const byId = new Map<string, CleRawContentItem>();
    const fetchChildren = async (parentId: string, recursive: boolean): Promise<CleRawContentItem[]> => {
      const items: CleRawContentItem[] = [];
      let nextPath: string | null =
        `/learn/api/v1/courses/${encodeURIComponent(courseId)}/contents/${encodeURIComponent(parentId)}/children?${
          recursive ? 'recursive=true&' : ''
        }limit=200`;
      for (let page = 0; page < 20 && nextPath; page += 1) {
        const res: { status: number; ok: boolean; data: ClePagedResponse<CleRawContentItem> | null } =
          await this.getJson<ClePagedResponse<CleRawContentItem>>(nextPath);
        if (!res.ok || !Array.isArray(res.data?.results)) break;
        items.push(...res.data.results);
        const np = res.data.paging?.nextPage?.trim();
        nextPath = np && np.length > 0 ? np : null;
      }
      return items;
    };

    const rootItems = await fetchChildren('ROOT', true);
    for (const it of rootItems) {
      if (it?.id) byId.set(it.id, it);
    }

    // recursive=true で展開されなかったサブフォルダがあれば追加で再帰取得する
    const visitedFolders = new Set<string>(['ROOT']);
    const queue: CleRawContentItem[] = [...byId.values()];
    let depthGuard = 0;
    while (queue.length > 0 && depthGuard < 100) {
      const current = queue.shift()!;
      if (!current?.id || visitedFolders.has(current.id)) continue;
      const folderFlag =
        current.contentHandler === 'resource/x-bb-folder' ||
        Boolean((current.contentDetail?.['resource/x-bb-folder'] as { isFolder?: boolean } | undefined)?.isFolder);
      if (!folderFlag) continue;

      const alreadyHasChildren = [...byId.values()].some((x) => x.parentId === current.id);
      visitedFolders.add(current.id);
      if (alreadyHasChildren) continue;

      depthGuard += 1;
      const subItems = await fetchChildren(current.id, false);
      for (const sub of subItems) {
        if (sub?.id && !byId.has(sub.id)) {
          byId.set(sub.id, sub);
          queue.push(sub);
        }
      }
    }

    const parsed: CleParsedContentItem[] = [];
    for (const raw of byId.values()) {
      const item = parseCleContentItem(courseId, raw, this.session.baseUrl);
      if (item) parsed.push(item);
    }
    return parsed;
  }

  async fetchContentDetail(courseId: string, contentId: string): Promise<CleParsedContentItem | null> {
    const res = await this.getJson<CleRawContentItem>(
      `/learn/api/v1/courses/${encodeURIComponent(courseId)}/contents/${encodeURIComponent(contentId)}`,
    );
    if (!res.ok || !res.data) return null;
    return parseCleContentItem(courseId, res.data, this.session.baseUrl);
  }

  async fetchCourseGradebookGrades(
    courseId: string,
    userId: string,
  ): Promise<CleGradebookGradeEntry[]> {
    const all: CleGradebookGradeEntry[] = [];
    let nextPath: string | null =
      `/learn/api/v1/courses/${encodeURIComponent(courseId)}/gradebook/grades?userId=${encodeURIComponent(userId)}&expand=lastAttempt,column&includeNoGradeItems=true&limit=200`;
    for (let page = 0; page < 10 && nextPath; page += 1) {
      const res: { status: number; ok: boolean; data: ClePagedResponse<CleGradebookGradeEntry> | null } =
        await this.getJson<ClePagedResponse<CleGradebookGradeEntry>>(nextPath);
      if (!res.ok || !Array.isArray(res.data?.results)) break;
      all.push(...res.data.results);
      const np = res.data.paging?.nextPage?.trim();
      nextPath = np && np.length > 0 ? np : null;
    }

    // 万一 expand=lastAttempt で lastAttempt が展開されない列に lastAttemptId がある場合、attempt 詳細から attemptDate を補完
    for (const entry of all) {
      if (!entry.lastAttempt && entry.lastAttemptId) {
        const attRes = await this.getJson<NonNullable<CleGradebookGradeEntry['lastAttempt']>>(
          `/learn/api/v1/courses/${encodeURIComponent(courseId)}/gradebook/attempts/${encodeURIComponent(entry.lastAttemptId)}`,
        );
        if (attRes.ok && attRes.data) {
          entry.lastAttempt = attRes.data;
        }
      }
    }
    return all;
  }

  async fetchCourseMessages(courseId: string): Promise<CleConversationMessageItem[]> {
    const messagesById = new Map<string, CleConversationMessageItem>();
    let nextPath: string | null =
      `/learn/api/v1/courses/${encodeURIComponent(courseId)}/conversations?limit=50`;

    const convIds: string[] = [];
    const formatSender = (sender: Record<string, unknown> | undefined, fallbackId: string | null): string => {
      if (!sender) return fallbackId ? `CLE User (${fallbackId})` : 'CLE Instructor';
      const family = typeof sender.familyName === 'string' ? sender.familyName.trim() : '';
      const given = typeof sender.givenName === 'string' ? sender.givenName.trim() : '';
      const full = [family, given].filter(Boolean).join(' ');
      if (full) return full;
      if (typeof sender.userName === 'string' && sender.userName.trim()) return sender.userName.trim();
      return fallbackId ? `CLE User (${fallbackId})` : 'CLE Instructor';
    };

    for (let page = 0; page < 10 && nextPath; page += 1) {
      const res: {
        status: number;
        ok: boolean;
        data: ClePagedResponse<Record<string, unknown>> | null;
      } = await this.getJson<ClePagedResponse<Record<string, unknown>>>(nextPath);
      if (!res.ok || !Array.isArray(res.data?.results)) break;
      for (const conv of res.data.results) {
        if (typeof conv.id === 'string' && conv.id) {
          convIds.push(conv.id);
        }
        if (Array.isArray(conv.messages)) {
          for (const rawMsg of conv.messages as Array<Record<string, unknown>>) {
            const msgId = typeof rawMsg.id === 'string' ? rawMsg.id : null;
            if (!msgId) continue;
            const bodyObj = (rawMsg.body ?? {}) as Record<string, unknown>;
            const bodyText = stripHtmlToText(
              (typeof bodyObj.rawText === 'string' && bodyObj.rawText) ||
                (typeof bodyObj.displayText === 'string' && bodyObj.displayText) ||
                '',
            );
            const postDateRaw = typeof rawMsg.postDate === 'string' ? rawMsg.postDate : null;
            const postDate =
              postDateRaw && Number.isFinite(Date.parse(postDateRaw))
                ? new Date(postDateRaw).toISOString()
                : null;
            const senderId = typeof rawMsg.senderId === 'string' ? rawMsg.senderId : null;
            messagesById.set(msgId, {
              id: msgId,
              conversationId: String(rawMsg.conversationId ?? conv.id ?? ''),
              senderId,
              senderName: formatSender(rawMsg.sender as Record<string, unknown> | undefined, senderId),
              postDate,
              bodyText,
              isRead: Boolean(rawMsg.isRead),
              cleUrl: `${this.session.baseUrl}/ultra/courses/${encodeURIComponent(courseId)}/messages`,
            });
          }
        }
      }
      const np = res.data.paging?.nextPage?.trim();
      nextPath = np && np.length > 0 ? np : null;
    }

    for (const convId of convIds) {
      let msgNext: string | null =
        `/learn/api/v1/courses/${encodeURIComponent(courseId)}/conversations/${encodeURIComponent(convId)}/messages?limit=50`;
      for (let page = 0; page < 10 && msgNext; page += 1) {
        const res: {
          status: number;
          ok: boolean;
          data: ClePagedResponse<Record<string, unknown>> | null;
        } = await this.getJson<ClePagedResponse<Record<string, unknown>>>(msgNext);
        if (!res.ok || !Array.isArray(res.data?.results)) break;
        for (const rawMsg of res.data.results) {
          const msgId = typeof rawMsg.id === 'string' ? rawMsg.id : null;
          if (!msgId) continue;
          const bodyObj = (rawMsg.body ?? {}) as Record<string, unknown>;
          const bodyText = stripHtmlToText(
            (typeof bodyObj.rawText === 'string' && bodyObj.rawText) ||
              (typeof bodyObj.displayText === 'string' && bodyObj.displayText) ||
              '',
          );
          const postDateRaw = typeof rawMsg.postDate === 'string' ? rawMsg.postDate : null;
          const postDate =
            postDateRaw && Number.isFinite(Date.parse(postDateRaw))
              ? new Date(postDateRaw).toISOString()
              : null;
          const senderId = typeof rawMsg.senderId === 'string' ? rawMsg.senderId : null;
          messagesById.set(msgId, {
            id: msgId,
            conversationId: convId,
            senderId,
            senderName: formatSender(rawMsg.sender as Record<string, unknown> | undefined, senderId),
            postDate,
            bodyText,
            isRead: Boolean(rawMsg.isRead),
            cleUrl: `${this.session.baseUrl}/ultra/courses/${encodeURIComponent(courseId)}/messages`,
          });
        }
        const np = res.data.paging?.nextPage?.trim();
        msgNext = np && np.length > 0 ? np : null;
      }
    }

    return [...messagesById.values()];
  }

  async fetchUltraStreamAnnouncements(): Promise<CleAnnouncementItem[]> {
    const res = await this.postJson<{ sv_streamEntries?: Array<Record<string, unknown>> }>(
      '/learn/api/v1/streams/ultra',
      { providers: {} },
    );
    if (!res.ok || !Array.isArray(res.data?.sv_streamEntries)) return [];

    const out: CleAnnouncementItem[] = [];
    for (const entry of res.data.sv_streamEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const itemData = (entry.itemSpecificData ?? {}) as Record<string, unknown>;
      const notif = (itemData.notificationDetails ?? {}) as Record<string, unknown>;
      const providerId = String(entry.providerId ?? '');
      const sourceType = String(notif.sourceType ?? '');
      if (providerId !== 'bb-announcement' && sourceType !== 'AN') continue;

      const courseId =
        (typeof entry.se_courseId === 'string' && entry.se_courseId) ||
        (typeof notif.courseId === 'string' && notif.courseId) ||
        '';
      if (!courseId || courseId === '_0_1') continue;

      const id =
        (typeof entry.se_id === 'string' && entry.se_id) ||
        (typeof notif.sourceId === 'string' && notif.sourceId) ||
        '';
      if (!id) continue;

      const title =
        (typeof notif.announcementTitle === 'string' && notif.announcementTitle.trim()) ||
        (typeof itemData.title === 'string' && itemData.title.trim()) ||
        'アナウンス';
      const rawBody =
        (typeof notif.announcementBody === 'string' && notif.announcementBody) ||
        (typeof itemData.contentExtract === 'string' && itemData.contentExtract) ||
        '';
      const first = typeof notif.announcementFirstName === 'string' ? notif.announcementFirstName.trim() : '';
      const last = typeof notif.announcementLastName === 'string' ? notif.announcementLastName.trim() : '';
      const authorName = [last, first].filter(Boolean).join(' ') || 'CLE Announcement';
      const tsNum = typeof entry.se_timestamp === 'number' ? entry.se_timestamp : null;
      const postedAt = tsNum && Number.isFinite(tsNum) ? new Date(tsNum).toISOString() : null;

      out.push({
        id,
        courseId,
        title,
        bodyText: stripHtmlToText(rawBody),
        authorName,
        postedAt,
        cleUrl: `${this.session.baseUrl}/ultra/courses/${encodeURIComponent(courseId)}/announcements`,
        attachments: extractBbcswebdavRefs(courseId, id, { id, body: { rawText: rawBody } }, ''),
      });
    }
    return out;
  }

  async fetchCourseAnnouncements(
    courseId: string,
    getStreamCache: () => Promise<CleAnnouncementItem[]>,
  ): Promise<CleAnnouncementItem[]> {
    const res = await this.getJson<{ results?: Array<Record<string, unknown>> }>(
      `/learn/api/v1/courses/${encodeURIComponent(courseId)}/announcements?limit=50`,
    );
    if (res.ok && Array.isArray(res.data?.results)) {
      const out: CleAnnouncementItem[] = [];
      for (const raw of res.data.results) {
        const id = typeof raw.id === 'string' ? raw.id : null;
        if (!id) continue;
        const bodyObj = raw.body as Record<string, unknown> | string | undefined;
        const rawBody =
          typeof bodyObj === 'string'
            ? bodyObj
            : typeof bodyObj?.rawText === 'string'
              ? bodyObj.rawText
              : typeof bodyObj?.displayText === 'string'
                ? bodyObj.displayText
                : '';
        const postedRaw =
          (typeof raw.postedDate === 'string' && raw.postedDate) ||
          (typeof raw.createdDate === 'string' && raw.createdDate) ||
          (typeof raw.modifiedDate === 'string' && raw.modifiedDate) ||
          null;
        const postedAt =
          postedRaw && Number.isFinite(Date.parse(postedRaw))
            ? new Date(postedRaw).toISOString()
            : null;
        out.push({
          id,
          courseId,
          title: (typeof raw.title === 'string' && raw.title.trim()) || 'アナウンス',
          bodyText: stripHtmlToText(rawBody),
          authorName:
            (typeof raw.creatorName === 'string' && raw.creatorName.trim()) || 'CLE Announcement',
          postedAt,
          cleUrl: `${this.session.baseUrl}/ultra/courses/${encodeURIComponent(courseId)}/announcements`,
          attachments: extractBbcswebdavRefs(courseId, id, { id, body: { rawText: rawBody } }, postedRaw ?? ''),
        });
      }
      return out;
    }

    // 404 / 403 / 405 等の場合は announcements/counts 確認のうえ streams/ultra にフォールバック
    if (res.status === 404 || res.status === 403 || res.status === 405) {
      await this.getJson<{ total?: number }>(
        `/learn/api/v1/courses/${encodeURIComponent(courseId)}/announcements/counts`,
      ).catch(() => null);
      const streamItems = await getStreamCache();
      return streamItems.filter((item) => item.courseId === courseId);
    }

    return [];
  }
}
