// 大阪大学 CLE 添付ファイル自動ダウンロード・重複/パージ済み再DL防止・90日ローカルキャッシュ管理
// - サイズ上限なし（講義スライド PDF 等をそのまま保存）
// - Content-Disposition から安全に元ファイル名を復元し、パストラバーサルを防止
// - 保存先: data/attachments/cle/<termSlug>/<courseSlug>/<contentId>/<filename>
// - 署名付き S3 リダイレクト URL は SQLite / ログ / Webhook へ絶対に出力・保存しない

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  sanitizeAttachmentFilename,
  sanitizeSafePathSegment,
  type CleAttachmentSyncRecord,
  type SafeLogger,
  type SqliteHistoryStore,
} from '@orca-social-bridge/core';
import type { CleParsedAttachmentRef } from './cle-api.js';
import type { CleAuthenticatedSession } from './cle-browser.js';

/**
 * `Content-Disposition` ヘッダから安全に元ファイル名を復元する。
 */
export function parseContentDispositionFilename(headerValue: string | null | undefined): string | null {
  if (!headerValue || typeof headerValue !== 'string') return null;

  // 1. RFC 5987 `filename*=UTF-8''...` を優先
  const extMatch = /filename\*\s*=\s*(?:utf-8|UTF-8)''([^;]+)/i.exec(headerValue);
  if (extMatch && extMatch[1]) {
    const rawEncoded = extMatch[1].trim().replace(/^"+|"+$/g, '');
    try {
      const decoded = decodeURIComponent(rawEncoded);
      if (decoded.trim()) {
        return sanitizeAttachmentFilename(decoded, 160);
      }
    } catch {
      if (rawEncoded) {
        return sanitizeAttachmentFilename(rawEncoded, 160);
      }
    }
  }

  // 2. 標準 `filename="..."` または `filename=...`
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(headerValue);
  if (quotedMatch && quotedMatch[1]?.trim()) {
    return sanitizeAttachmentFilename(quotedMatch[1].trim(), 160);
  }

  const bareMatch = /filename\s*=\s*([^;\s]+)/i.exec(headerValue);
  if (bareMatch && bareMatch[1]?.trim()) {
    return sanitizeAttachmentFilename(bareMatch[1].trim(), 160);
  }

  return null;
}

/**
 * `data/attachments/cle/<termSlug>/<courseSlug>/<contentId>/<filename>` の安全な保存パスを構築する。
 */
export function buildSafeCleAttachmentPath(
  attachmentsDir: string,
  params: {
    termSlug: string;
    courseSlug: string;
    contentId: string;
    filename: string;
  },
): string {
  const cleBaseDir = resolve(attachmentsDir, 'cle');
  const safeTerm = sanitizeSafePathSegment(params.termSlug, 'term', 80);
  const safeCourse = sanitizeSafePathSegment(params.courseSlug, 'course', 80);
  const safeContent = sanitizeSafePathSegment(params.contentId, 'content', 80);
  const safeName = sanitizeAttachmentFilename(params.filename, 160);

  const filePath = resolve(join(cleBaseDir, safeTerm, safeCourse, safeContent, safeName));
  if (!filePath.startsWith(cleBaseDir + sep)) {
    throw new Error('CLE 添付ファイル保存パスがベースディレクトリ外を指しています');
  }
  return filePath;
}

async function ensurePrivateDirTree(targetDir: string, rootBoundary: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  let current = resolve(targetDir);
  const rootResolved = resolve(rootBoundary);
  while (current === rootResolved || current.startsWith(rootResolved + sep)) {
    await chmod(current, 0o700).catch(() => {});
    if (current === rootResolved) break;
    current = dirname(current);
  }
}

async function cleanupEmptyParents(dirPath: string, stopAt: string): Promise<void> {
  let current = resolve(dirPath);
  const boundary = resolve(stopAt);
  while (current !== boundary && current.startsWith(boundary + sep)) {
    try {
      await rmdir(current);
      current = dirname(current);
    } catch {
      break;
    }
  }
}

export interface CleAttachmentDownloadOutcome {
  attachmentKey: string;
  filename: string;
  mimeType: string | null;
  localPath: string | null;
  status: 'downloaded' | 'skipped_existing' | 'skipped_purged' | 'failed';
  downloadedBytes: number | null;
}

/**
 * 1 件の CLE 添付ファイルを重複/パージ済みチェックのうえサイズ上限なしでダウンロード保存する。
 */
export async function syncCleAttachment(opts: {
  store: SqliteHistoryStore;
  session: CleAuthenticatedSession;
  attachmentsDir: string;
  courseId: string;
  termSlug: string;
  courseSlug: string;
  contentId: string;
  messageId: string;
  conversationKey: string;
  ref: CleParsedAttachmentRef;
  nowMs?: number;
  logger?: SafeLogger;
}): Promise<CleAttachmentDownloadOutcome> {
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const { store, ref } = opts;

  const existing = store.getCleAttachmentSync(ref.attachmentKey);
  if (existing && existing.modifiedKey === ref.modifiedKey) {
    if (existing.downloadStatus === 'purged' || existing.purgedAt !== null) {
      return {
        attachmentKey: ref.attachmentKey,
        filename: existing.filename,
        mimeType: existing.mimeType,
        localPath: null,
        status: 'skipped_purged',
        downloadedBytes: existing.fileSize,
      };
    }
    if (
      existing.downloadStatus === 'downloaded' &&
      existing.localPath &&
      existsSync(existing.localPath)
    ) {
      return {
        attachmentKey: ref.attachmentKey,
        filename: existing.filename,
        mimeType: existing.mimeType,
        localPath: existing.localPath,
        status: 'skipped_existing',
        downloadedBytes: existing.fileSize,
      };
    }
  }

  let finalPath: string | null = null;
  let tmpPath: string | null = null;
  let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
  let tmpCreated = false;

  try {
    const res = await opts.session.downloadBinary(ref.sourcePath);
    if (!res.ok) {
      throw new Error(`http_${res.status}`);
    }

    const headerFilename = parseContentDispositionFilename(res.headers['content-disposition']);
    const resolvedFilename = headerFilename ?? sanitizeAttachmentFilename(ref.filename, 160);
    const resolvedMimeType =
      res.headers['content-type']?.split(';')[0]?.trim() || ref.mimeType || null;

    finalPath = buildSafeCleAttachmentPath(opts.attachmentsDir, {
      termSlug: opts.termSlug,
      courseSlug: opts.courseSlug,
      contentId: opts.contentId,
      filename: resolvedFilename,
    });
    tmpPath = `${finalPath}.tmp-${randomUUID()}`;

    await ensurePrivateDirTree(dirname(finalPath), opts.attachmentsDir);
    fileHandle = await open(tmpPath, 'w', 0o600);
    tmpCreated = true;

    const buf = res.body;
    if (buf.byteLength > 0) {
      await fileHandle.write(buf);
    }
    await fileHandle.close();
    fileHandle = null;

    await chmod(tmpPath, 0o600);
    await rename(tmpPath, finalPath);
    tmpCreated = false;

    const sha256 = createHash('sha256').update(buf).digest('hex');
    const downloadedBytes = buf.byteLength;

    const syncRecord: CleAttachmentSyncRecord = {
      attachmentKey: ref.attachmentKey,
      courseId: opts.courseId,
      contentId: opts.contentId,
      filename: resolvedFilename,
      mimeType: resolvedMimeType,
      sourcePath: ref.sourcePath,
      modifiedKey: ref.modifiedKey,
      fileSize: downloadedBytes,
      localPath: finalPath,
      sha256,
      downloadStatus: 'downloaded',
      downloadedAt: nowIso,
      purgedAt: null,
      updatedAt: nowIso,
    };
    store.upsertCleAttachmentSync(syncRecord);

    store.updateAttachmentDownloadState({
      platform: 'cle',
      conversationKey: opts.conversationKey,
      messageId: opts.messageId,
      attachmentId: ref.attachmentKey,
      filename: resolvedFilename,
      contentType: resolvedMimeType,
      declaredSize: ref.fileSize ?? downloadedBytes,
      downloadStatus: 'downloaded',
      localPath: finalPath,
      sha256,
      downloadedBytes,
      downloadedAt: nowIso,
      updatedAt: nowIso,
    });

    return {
      attachmentKey: ref.attachmentKey,
      filename: resolvedFilename,
      mimeType: resolvedMimeType,
      localPath: finalPath,
      status: 'downloaded',
      downloadedBytes,
    };
  } catch (err) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
      fileHandle = null;
    }
    if (tmpCreated && tmpPath) {
      await unlink(tmpPath).catch(() => {});
    }

    const safeName = sanitizeAttachmentFilename(ref.filename, 160);
    store.upsertCleAttachmentSync({
      attachmentKey: ref.attachmentKey,
      courseId: opts.courseId,
      contentId: opts.contentId,
      filename: safeName,
      mimeType: ref.mimeType,
      sourcePath: ref.sourcePath,
      modifiedKey: ref.modifiedKey,
      fileSize: ref.fileSize,
      localPath: null,
      sha256: null,
      downloadStatus: 'failed',
      downloadedAt: null,
      purgedAt: null,
      updatedAt: nowIso,
    });
    store.updateAttachmentDownloadState({
      platform: 'cle',
      conversationKey: opts.conversationKey,
      messageId: opts.messageId,
      attachmentId: ref.attachmentKey,
      filename: safeName,
      contentType: ref.mimeType,
      declaredSize: ref.fileSize,
      downloadStatus: 'failed',
      localPath: null,
      updatedAt: nowIso,
    });

    const reason = err instanceof Error ? err.message : 'Error';
    opts.logger?.warn(`CLE 添付ファイル取得に失敗しました (course=${opts.courseId}, content=${opts.contentId}, reason=${reason})`);

    return {
      attachmentKey: ref.attachmentKey,
      filename: safeName,
      mimeType: ref.mimeType,
      localPath: null,
      status: 'failed',
      downloadedBytes: null,
    };
  }
}

/**
 * 90 日を超過した CLE ローカル添付ファイルを削除し、DB レコードに `purged_at` を残す（再 DL 防止）。
 */
export async function cleanupExpiredCleAttachments(opts: {
  store: SqliteHistoryStore;
  attachmentsDir: string;
  retentionDays: number;
  nowMs?: number;
  logger?: SafeLogger;
}): Promise<number> {
  if (opts.retentionDays <= 0) return 0;
  const nowMs = opts.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - opts.retentionDays * 86_400_000).toISOString();
  const cleRoot = resolve(opts.attachmentsDir, 'cle');

  const expired = opts.store.listExpiredCleAttachments(cutoffIso);
  if (expired.length === 0) return 0;

  const prunedKeys: string[] = [];
  const prunedMsgAttKeys: Array<{
    platform: string;
    conversationKey: string;
    messageId: string;
    attachmentId: string;
  }> = [];

  for (const rec of expired) {
    if (rec.localPath) {
      const resolved = resolve(rec.localPath);
      if (resolved.startsWith(cleRoot + sep)) {
        try {
          await unlink(resolved);
          await cleanupEmptyParents(dirname(resolved), cleRoot);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            opts.logger?.warn(`CLE 添付ファイルパージ失敗 (${rec.attachmentKey}): ${(err as Error).name}`);
          }
        }
      }
    }
    prunedKeys.push(rec.attachmentKey);
    if (rec.contentId) {
      prunedMsgAttKeys.push({
        platform: 'cle',
        conversationKey: `cle:course:${rec.courseId}`,
        messageId: `cle:content:${rec.contentId}`,
        attachmentId: rec.attachmentKey,
      });
      prunedMsgAttKeys.push({
        platform: 'cle',
        conversationKey: `cle:course:${rec.courseId}`,
        messageId: `cle:ann:${rec.contentId}`,
        attachmentId: rec.attachmentKey,
      });
    }
  }

  opts.store.markCleAttachmentsPruned(prunedKeys, nowIso);
  if (prunedMsgAttKeys.length > 0) {
    opts.store.markAttachmentsPruned(prunedMsgAttKeys, nowIso);
  }
  return prunedKeys.length;
}
