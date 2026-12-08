// DM・オプトインサーバー向け添付ファイル自動ローカル保存・SSRF 防止・TTL/総容量クリーンアップ管理
// 最重要制約: 一過性ダウンロード URL（署名付き CDN URL）は SQLite・pending.json・Webhook・MCP・ログへ絶対に出力/保存しない。

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, open, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import {
  isAllowedChannel,
  matchesChannelOrParent,
  sanitizeAttachmentFilename,
  sanitizeSafePathSegment,
  validateDiscordAttachmentUrl,
  type AttachmentDbRecord,
  type FilterConfig,
  type NormalizedMessageEvent,
  type SafeLogger,
  type SqliteHistoryStore,
} from '@orca-social-bridge/core';

export interface AttachmentManagerOptions {
  store: SqliteHistoryStore;
  filter: FilterConfig;
  enabled: boolean;
  attachmentsDir: string;
  maxBytes: number;
  retentionDays: number;
  maxTotalBytes: number;
  fetch?: typeof fetch;
  now?: () => number;
  logger?: SafeLogger;
  timeoutMs?: number;
  maxConcurrency?: number;
  cleanupIntervalMs?: number;
}

interface DownloadTask {
  platform: string;
  conversationKey: string;
  channelId: string;
  messageId: string;
  attachmentId: string;
  filename: string;
  contentType: string | null;
  declaredSize: number | null;
  url: string;
}

const MAX_REDIRECT_HOPS = 2;

/**
 * 添付ファイルの保存対象スコープが DM / Group DM またはオプトイン許可サーバー・許可チャンネルに一致するか判定する。
 */
export function isAttachmentScopeAllowed(
  event: NormalizedMessageEvent,
  filter: FilterConfig,
): boolean {
  if (event.guild?.id && filter.excludeGuildIds.includes(event.guild.id)) {
    return false;
  }
  if (matchesChannelOrParent(event, filter.excludeChannelIds)) {
    return false;
  }

  if (event.scope === 'dm') {
    return filter.includeDms && !matchesChannelOrParent(event, filter.dmExcludeChannelIds);
  }
  if (event.scope === 'group') {
    return (
      filter.includeDms &&
      filter.includeGroupDms &&
      !matchesChannelOrParent(event, filter.dmExcludeChannelIds)
    );
  }

  if (event.scope === 'guild') {
    if (filter.mentionGuildMode === 'all') return true;
    if (event.guild?.id && filter.allowedGuildIds.includes(event.guild.id)) return true;
    if (isAllowedChannel(event, filter.allowedChannelIds)) return true;
    return false;
  }

  // scope === 'unknown'
  return filter.mentionGuildMode === 'all' || isAllowedChannel(event, filter.allowedChannelIds);
}

/**
 * 添付ファイルの安全なローカル保存パスを構築する（パストラバーサル防止）。
 */
export function buildSafeAttachmentPath(
  attachmentsDir: string,
  params: { platform: string; channelId: string; messageId: string; attachmentId: string; filename: string },
): string {
  const baseDir = resolve(attachmentsDir);
  const safePlatform = sanitizeSafePathSegment(params.platform, 'unknown', 40);
  const safeChannelId = sanitizeSafePathSegment(params.channelId, 'unknown', 80);
  const safeMessageId = sanitizeSafePathSegment(params.messageId, 'unknown', 80);
  const safeAttId = sanitizeSafePathSegment(params.attachmentId, 'att', 80);
  const safeName = sanitizeAttachmentFilename(params.filename, 120);

  const filePath = resolve(join(baseDir, safePlatform, safeChannelId, safeMessageId, `${safeAttId}_${safeName}`));
  if (!filePath.startsWith(baseDir + sep)) {
    throw new Error('添付ファイル保存パスがベースディレクトリ外を指しています');
  }
  return filePath;
}

class TooLargeError extends Error {
  constructor() {
    super('attachment_too_large');
    this.name = 'TooLargeError';
  }
}

export class AttachmentManager {
  private readonly store: SqliteHistoryStore;
  private filter: FilterConfig;
  private enabled: boolean;
  private readonly attachmentsDir: string;
  private maxBytes: number;
  private retentionDays: number;
  private maxTotalBytes: number;
  private readonly doFetch: typeof fetch;
  private readonly now: () => number;
  private readonly logger?: SafeLogger;
  private readonly timeoutMs: number;
  private readonly maxConcurrency: number;
  private readonly cleanupIntervalMs: number;

  private readonly queue: DownloadTask[] = [];
  private readonly queuedKeys = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private activeDownloads = 0;
  private cleanupPromise: Promise<void> | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  private stats = {
    downloaded: 0,
    skippedScope: 0,
    skippedTooLarge: 0,
    skippedExpired: 0,
    failed: 0,
    pruned: 0,
  };

  constructor(opts: AttachmentManagerOptions) {
    this.store = opts.store;
    this.filter = opts.filter;
    this.enabled = opts.enabled;
    this.attachmentsDir = resolve(opts.attachmentsDir);
    this.maxBytes = Math.max(0, opts.maxBytes);
    this.retentionDays = Math.max(0, opts.retentionDays);
    this.maxTotalBytes = Math.max(0, opts.maxTotalBytes);
    this.doFetch = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.logger = opts.logger;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxConcurrency = Math.max(1, opts.maxConcurrency ?? 3);
    this.cleanupIntervalMs = opts.cleanupIntervalMs ?? 60 * 60 * 1000;
  }

  start(): void {
    this.stopped = false;
    this.trackPromise(this.cleanup());
    if (!this.cleanupTimer && this.cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        if (!this.stopped) {
          this.trackPromise(this.cleanup());
        }
      }, this.cleanupIntervalMs);
      this.cleanupTimer.unref?.();
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.queue.length = 0;
    this.queuedKeys.clear();
    await this.whenIdle();
  }

  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  updateConfig(next: {
    filter: FilterConfig;
    enabled?: boolean;
    maxBytes?: number;
    retentionDays?: number;
    maxTotalBytes?: number;
  }): void {
    this.filter = next.filter;
    if (next.enabled !== undefined) this.enabled = next.enabled;
    if (next.maxBytes !== undefined) this.maxBytes = Math.max(0, next.maxBytes);
    if (next.retentionDays !== undefined) this.retentionDays = Math.max(0, next.retentionDays);
    if (next.maxTotalBytes !== undefined) this.maxTotalBytes = Math.max(0, next.maxTotalBytes);
  }

  getStats() {
    return {
      ...this.stats,
      enabled: this.enabled,
      queued: this.queue.length,
      activeDownloads: this.activeDownloads,
    };
  }

  enqueueFromEvents(events: readonly NormalizedMessageEvent[]): void {
    if (this.stopped) return;

    for (const ev of events) {
      const attachments = ev.message.attachments;
      if (!Array.isArray(attachments) || attachments.length === 0) continue;

      const inScope = isAttachmentScopeAllowed(ev, this.filter);

      for (const att of attachments) {
        const existing = this.store.getAttachmentRecord(
          ev.platform,
          ev.conversationKey,
          ev.message.id,
          att.id,
        );
        if (
          existing?.downloadStatus === 'downloaded' &&
          existing.localPath &&
          existsSync(existing.localPath)
        ) {
          continue;
        }

        if (!inScope) {
          this.store.updateAttachmentDownloadState({
            platform: ev.platform,
            conversationKey: ev.conversationKey,
            messageId: ev.message.id,
            attachmentId: att.id,
            filename: att.filename,
            contentType: att.contentType,
            declaredSize: att.size,
            downloadStatus: 'skipped_scope',
            localPath: null,
          });
          this.stats.skippedScope += 1;
          continue;
        }

        if (!this.enabled) {
          continue;
        }

        if (this.retentionDays > 0) {
          const msgIso = ev.message.timestamp ?? ev.message.capturedAt;
          const msgMs = msgIso ? Date.parse(msgIso) : Number.NaN;
          const cutoffMs = this.now() - this.retentionDays * 24 * 60 * 60 * 1000;
          if (Number.isFinite(msgMs) && msgMs < cutoffMs) {
            this.store.updateAttachmentDownloadState({
              platform: ev.platform,
              conversationKey: ev.conversationKey,
              messageId: ev.message.id,
              attachmentId: att.id,
              filename: att.filename,
              contentType: att.contentType,
              declaredSize: att.size,
              downloadStatus: 'skipped_expired',
              localPath: null,
            });
            this.stats.skippedExpired += 1;
            continue;
          }
        }

        if (this.maxBytes > 0 && att.size !== null && att.size > this.maxBytes) {
          this.store.updateAttachmentDownloadState({
            platform: ev.platform,
            conversationKey: ev.conversationKey,
            messageId: ev.message.id,
            attachmentId: att.id,
            filename: att.filename,
            contentType: att.contentType,
            declaredSize: att.size,
            downloadStatus: 'skipped_too_large',
            localPath: null,
          });
          this.stats.skippedTooLarge += 1;
          continue;
        }

        if (!att.transientDownloadUrl) {
          continue;
        }

        const safeUrl = validateDiscordAttachmentUrl(att.transientDownloadUrl);
        if (!safeUrl) {
          this.store.updateAttachmentDownloadState({
            platform: ev.platform,
            conversationKey: ev.conversationKey,
            messageId: ev.message.id,
            attachmentId: att.id,
            filename: att.filename,
            contentType: att.contentType,
            declaredSize: att.size,
            downloadStatus: 'failed',
            localPath: null,
          });
          this.stats.failed += 1;
          continue;
        }

        const dedupeKey = `${ev.platform}:${ev.conversationKey}:${ev.message.id}:${att.id}`;
        if (this.queuedKeys.has(dedupeKey)) {
          continue;
        }
        this.queuedKeys.add(dedupeKey);
        this.queue.push({
          platform: ev.platform,
          conversationKey: ev.conversationKey,
          channelId: ev.channel.id,
          messageId: ev.message.id,
          attachmentId: att.id,
          filename: att.filename,
          contentType: att.contentType,
          declaredSize: att.size,
          url: safeUrl,
        });
      }
    }

    this.pumpQueue();
  }

  async cleanup(nowMs = this.now()): Promise<void> {
    if (this.cleanupPromise) {
      return this.cleanupPromise;
    }
    this.cleanupPromise = this.runCleanup(nowMs).finally(() => {
      this.cleanupPromise = null;
    });
    return this.cleanupPromise;
  }

  private async runCleanup(nowMs: number): Promise<void> {
    const nowIso = new Date(nowMs).toISOString();

    if (this.retentionDays > 0) {
      const cutoffIso = new Date(nowMs - this.retentionDays * 24 * 60 * 60 * 1000).toISOString();
      const expired = this.store.listExpiredDownloadedAttachments(cutoffIso, {
        excludePlatforms: ['cle'],
      });
      if (expired.length > 0) {
        const prunedKeys = await this.deleteRecordsFromDisk(expired);
        if (prunedKeys.length > 0) {
          this.store.markAttachmentsPruned(prunedKeys, nowIso);
          this.stats.pruned += prunedKeys.length;
        }
      }
    }

    if (this.maxTotalBytes > 0) {
      let totalBytes = this.store.getTotalDownloadedAttachmentBytes({
        excludePlatforms: ['cle'],
      });
      while (totalBytes > this.maxTotalBytes) {
        const candidates = this.store.listDownloadedAttachmentsOldestFirst(100, {
          excludePlatforms: ['cle'],
        });
        if (candidates.length === 0) break;

        const toDelete: AttachmentDbRecord[] = [];
        for (const rec of candidates) {
          if (totalBytes <= this.maxTotalBytes) break;
          toDelete.push(rec);
          totalBytes -= Math.max(0, rec.downloadedBytes ?? rec.declaredSize ?? 0);
        }
        if (toDelete.length === 0) break;

        const prunedKeys = await this.deleteRecordsFromDisk(toDelete);
        if (prunedKeys.length > 0) {
          this.store.markAttachmentsPruned(prunedKeys, nowIso);
          this.stats.pruned += prunedKeys.length;
        }
        totalBytes = this.store.getTotalDownloadedAttachmentBytes({
          excludePlatforms: ['cle'],
        });
      }
    }
  }

  private isInsideAttachmentsDir(targetPath: string): boolean {
    const resolved = resolve(targetPath);
    return resolved.startsWith(this.attachmentsDir + sep);
  }

  private async deleteRecordsFromDisk(
    records: readonly AttachmentDbRecord[],
  ): Promise<Array<{ platform: string; conversationKey: string; messageId: string; attachmentId: string }>> {
    const prunedKeys: Array<{
      platform: string;
      conversationKey: string;
      messageId: string;
      attachmentId: string;
    }> = [];

    for (const rec of records) {
      if (rec.localPath && this.isInsideAttachmentsDir(rec.localPath)) {
        try {
          await unlink(rec.localPath);
          await this.cleanupEmptyParentDirs(dirname(rec.localPath));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            this.logger?.warn(`添付ファイル削除中にエラーが発生しました (${rec.attachmentId}): ${(err as Error).name}`);
          }
        }
      }
      prunedKeys.push({
        platform: rec.platform,
        conversationKey: rec.conversationKey,
        messageId: rec.messageId,
        attachmentId: rec.attachmentId,
      });
    }
    return prunedKeys;
  }

  private async cleanupEmptyParentDirs(dirPath: string): Promise<void> {
    let current = resolve(dirPath);
    while (current !== this.attachmentsDir && current.startsWith(this.attachmentsDir + sep)) {
      try {
        await rmdir(current);
        current = dirname(current);
      } catch {
        break;
      }
    }
  }

  private trackPromise(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.finally(() => {
      this.inFlight.delete(p);
    });
  }

  private pumpQueue(): void {
    while (!this.stopped && this.activeDownloads < this.maxConcurrency && this.queue.length > 0) {
      const task = this.queue.shift()!;
      const dedupeKey = `${task.platform}:${task.conversationKey}:${task.messageId}:${task.attachmentId}`;
      this.activeDownloads += 1;
      const run = this.executeDownload(task)
        .catch(() => {
          // executeDownload 内で状態更新と安全なログ出力済み
        })
        .finally(() => {
          this.activeDownloads -= 1;
          this.queuedKeys.delete(dedupeKey);
          this.pumpQueue();
        });
      this.trackPromise(run);
    }
  }

  private async ensurePrivateDirs(targetDir: string): Promise<void> {
    await mkdir(targetDir, { recursive: true, mode: 0o700 });
    let current = resolve(targetDir);
    while (current === this.attachmentsDir || current.startsWith(this.attachmentsDir + sep)) {
      await chmod(current, 0o700).catch(() => {});
      if (current === this.attachmentsDir) break;
      current = dirname(current);
    }
  }

  private async fetchWithSafeRedirects(initialUrl: string, signal: AbortSignal): Promise<Response> {
    let currentUrl = initialUrl;
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      const validated = validateDiscordAttachmentUrl(currentUrl);
      if (!validated) {
        throw new Error('blocked_url_host');
      }
      const res = await this.doFetch(validated, {
        method: 'GET',
        redirect: 'manual',
        signal,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location || hop === MAX_REDIRECT_HOPS) {
          throw new Error('blocked_redirect');
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, validated).toString();
        } catch {
          throw new Error('invalid_redirect');
        }
        if (!validateDiscordAttachmentUrl(nextUrl)) {
          throw new Error('blocked_redirect_host');
        }
        currentUrl = nextUrl;
        continue;
      }
      return res;
    }
    throw new Error('too_many_redirects');
  }

  private async executeDownload(task: DownloadTask): Promise<void> {
    if (this.stopped) return;

    const finalPath = buildSafeAttachmentPath(this.attachmentsDir, {
      platform: task.platform,
      channelId: task.channelId,
      messageId: task.messageId,
      attachmentId: task.attachmentId,
      filename: task.filename,
    });
    const tmpPath = `${finalPath}.tmp-${randomUUID()}`;
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), this.timeoutMs);
    timeoutHandle.unref?.();

    let fileHandle: Awaited<ReturnType<typeof open>> | null = null;
    let tmpCreated = false;

    try {
      const res = await this.fetchWithSafeRedirects(task.url, controller.signal);
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`http_${res.status}`);
      }

      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader) {
        const cl = Number(contentLengthHeader);
        if (Number.isFinite(cl) && this.maxBytes > 0 && cl > this.maxBytes) {
          await res.body?.cancel().catch(() => {});
          throw new TooLargeError();
        }
      }

      await this.ensurePrivateDirs(dirname(finalPath));
      fileHandle = await open(tmpPath, 'w', 0o600);
      tmpCreated = true;

      const hash = createHash('sha256');
      let totalBytes = 0;

      if (res.body) {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          totalBytes += value.byteLength;
          if (this.maxBytes > 0 && totalBytes > this.maxBytes) {
            controller.abort();
            await reader.cancel().catch(() => {});
            throw new TooLargeError();
          }
          hash.update(value);
          await fileHandle.write(value);
        }
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        totalBytes = buf.byteLength;
        if (this.maxBytes > 0 && totalBytes > this.maxBytes) {
          throw new TooLargeError();
        }
        hash.update(buf);
        if (buf.byteLength > 0) {
          await fileHandle.write(buf);
        }
      }

      await fileHandle.close();
      fileHandle = null;
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, finalPath);
      tmpCreated = false;

      const sha256 = hash.digest('hex');
      const nowIso = new Date(this.now()).toISOString();

      this.store.updateAttachmentDownloadState({
        platform: task.platform,
        conversationKey: task.conversationKey,
        messageId: task.messageId,
        attachmentId: task.attachmentId,
        filename: task.filename,
        contentType: task.contentType,
        declaredSize: task.declaredSize,
        downloadStatus: 'downloaded',
        localPath: finalPath,
        sha256,
        downloadedBytes: totalBytes,
        downloadedAt: nowIso,
        updatedAt: nowIso,
      });
      this.stats.downloaded += 1;

      if (this.maxTotalBytes > 0 && this.store.getTotalDownloadedAttachmentBytes() > this.maxTotalBytes) {
        await this.cleanup();
      }
    } catch (err) {
      if (fileHandle) {
        await fileHandle.close().catch(() => {});
        fileHandle = null;
      }
      if (tmpCreated) {
        await unlink(tmpPath).catch(() => {});
      }

      if (err instanceof TooLargeError) {
        this.store.updateAttachmentDownloadState({
          platform: task.platform,
          conversationKey: task.conversationKey,
          messageId: task.messageId,
          attachmentId: task.attachmentId,
          filename: task.filename,
          contentType: task.contentType,
          declaredSize: task.declaredSize,
          downloadStatus: 'skipped_too_large',
          localPath: null,
        });
        this.stats.skippedTooLarge += 1;
        return;
      }

      this.store.updateAttachmentDownloadState({
        platform: task.platform,
        conversationKey: task.conversationKey,
        messageId: task.messageId,
        attachmentId: task.attachmentId,
        filename: task.filename,
        contentType: task.contentType,
        declaredSize: task.declaredSize,
        downloadStatus: 'failed',
        localPath: null,
      });
      this.stats.failed += 1;
      // URL や署名パラメータはログに絶対出さない
      const errCode = err instanceof Error ? err.message : 'unknown_error';
      const safeErrCode = errCode.startsWith('http_') || errCode.startsWith('blocked_') ? errCode : (err instanceof Error ? err.name : 'Error');
      this.logger?.warn(`添付ファイル保存失敗 (msg=${task.messageId}, att=${task.attachmentId}, reason=${safeErrCode})`);
    } finally {
      clearTimeout(timeoutHandle);
    }
  }
}
