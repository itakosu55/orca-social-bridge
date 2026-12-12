import type { SafeLogger } from '@orca-social-bridge/core';
import {
  decodeRfc2047Header,
  evaluateGmailMessage,
  parseEmailAddresses,
  type GmailFilterConfig,
  type GmailHeaderEntry,
} from '@orca-social-bridge/core';
import {
  parseCanonicalEnvelope,
  type AttentionSignal,
  type CanonicalEnvelope,
  type SourceManifest,
} from '@orca-social-bridge/domain';
import type {
  DomainEventBusPort,
  PollableSourceAdapterPort,
  PollResult,
  SourceHealthSnapshot,
} from '@orca-social-bridge/application';
import { extractCourseCodesFromText } from '../cle-api.js';
import {
  DEFAULT_GMAIL_BODY_MAX_CHARS,
  extractGmailAttachments,
  extractGmailBodyText,
  getGmailHeaderValue,
  normalizeEmailBodyForIndex,
  type GmailMessagePart,
} from '../gmail-mime.js';
import type { GoogleChatTokenProvider } from '../google-chat-reply-checker.js';

export const GMAIL_SOURCE_MANIFEST: SourceManifest = {
  source: 'gmail',
  displayName: 'Gmail',
  description: 'Gmail REST API polling adapter with HTML/quote normalization and label signals.',
  mode: 'poll',
  authKind: 'oauth2',
  containerKinds: ['mailbox'],
  traitDefinitions: [
    { key: 'category', label: 'Gmail Category', valueType: 'string' },
    { key: 'recipientDomain', label: 'Recipient Domain', valueType: 'string' },
    { key: 'isArchived', label: 'Is Archived', valueType: 'boolean' },
    { key: 'threadId', label: 'Thread ID', valueType: 'string' },
  ],
  defaultRetentionPolicy: { mode: 'full' },
};

const DEFAULT_GMAIL_API_BASE_URL = 'https://gmail.googleapis.com/gmail/v1';
const DEFAULT_CLE_NOTIFICATION_SENDERS = ['do-not-reply@cle.osaka-u.ac.jp'];

interface GmailLabelItem {
  id?: string;
  name?: string;
}

interface GmailMessageResource {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: GmailMessagePart & { headers?: GmailHeaderEntry[] };
}

interface GmailHistoryResponse {
  history?: Array<{
    id?: string;
    messagesAdded?: Array<{ message?: { id?: string; threadId?: string } }>;
    labelsAdded?: Array<{ message?: { id?: string; threadId?: string }; labelIds?: string[] }>;
    labelsRemoved?: Array<{ message?: { id?: string; threadId?: string }; labelIds?: string[] }>;
  }>;
  nextPageToken?: string;
  historyId?: string;
}

interface GmailMessageListResponse {
  messages?: Array<{ id?: string; threadId?: string }>;
  nextPageToken?: string;
}

export interface GmailV2AdapterOptions {
  oauthClient?: GoogleChatTokenProvider | null;
  eventBus?: DomainEventBusPort;
  ownerEmail?: string;
  filterConfig?: GmailFilterConfig;
  getFilterConfig?: () => GmailFilterConfig | null;
  immediateLabels?: readonly string[];
  cleNotificationSenders?: readonly string[];
  maxBodyChars?: number;
  maxHistoryPages?: number;
  maxBackfillPages?: number;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  nowMs?: () => number;
  logger?: SafeLogger;
}

function extractDomain(email: string | undefined): string | undefined {
  if (!email) return undefined;
  const idx = email.lastIndexOf('@');
  if (idx < 0 || idx === email.length - 1) return undefined;
  return email.slice(idx + 1).toLowerCase();
}

function detectGmailCategory(labelIds: readonly string[]): string {
  for (const l of labelIds) {
    if (l.startsWith('CATEGORY_')) {
      return l.slice('CATEGORY_'.length).toLowerCase();
    }
  }
  return 'primary';
}

/**
 * PollableSourceAdapterPort implementation for Gmail OAuth2 REST polling.
 * Normalizes HTML & quoted reply chains for 16KB FTS5 indexing, maps immediate labels to `urgent`,
 * and publishes `source.sync_requested` (`targetSource: 'cle'`) on LMS/CLE notification emails.
 */
export class GmailV2Adapter implements PollableSourceAdapterPort {
  readonly manifest: SourceManifest = GMAIL_SOURCE_MANIFEST;

  private readonly oauthClient: GoogleChatTokenProvider | null;
  private readonly eventBus?: DomainEventBusPort;
  private readonly ownerEmail: string | null;
  private readonly staticFilterConfig?: GmailFilterConfig;
  private readonly getFilterConfigFn?: () => GmailFilterConfig | null;
  private readonly immediateLabelSet: Set<string>;
  private readonly cleSenderSet: Set<string>;
  private readonly maxBodyChars: number;
  private readonly maxHistoryPages: number;
  private readonly maxBackfillPages: number;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly nowMsFn: () => number;
  private readonly logger?: SafeLogger;

  private lastEventAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;

  constructor(options: GmailV2AdapterOptions = {}) {
    this.oauthClient = options.oauthClient ?? null;
    this.eventBus = options.eventBus;
    this.ownerEmail = options.ownerEmail?.trim().toLowerCase() || null;
    this.staticFilterConfig = options.filterConfig;
    this.getFilterConfigFn = options.getFilterConfig;
    this.immediateLabelSet = new Set(
      (options.immediateLabels ?? ['Orca/Urgent']).map((l) => l.trim().toLowerCase()).filter(Boolean),
    );
    this.cleSenderSet = new Set(
      (options.cleNotificationSenders ?? DEFAULT_CLE_NOTIFICATION_SENDERS)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );
    this.maxBodyChars = Math.max(256, options.maxBodyChars ?? DEFAULT_GMAIL_BODY_MAX_CHARS);
    this.maxHistoryPages = Math.max(1, options.maxHistoryPages ?? 10);
    this.maxBackfillPages = Math.max(1, options.maxBackfillPages ?? 5);
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_GMAIL_API_BASE_URL).replace(/\/+$/, '');
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 10_000);
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.nowMsFn = options.nowMs ?? (() => Date.now());
    this.logger = options.logger;
  }

  async poll(cursor: Record<string, unknown>): Promise<PollResult> {
    if (!this.oauthClient) {
      this.lastError = 'gmail_oauth_not_configured';
      throw new Error('Gmail OAuth client is not configured');
    }

    const nowMs = this.nowMsFn();
    this.lastPollAt = new Date(nowMs).toISOString();

    try {
      const tokenResult = await this.oauthClient.getAccessToken();
      const accessToken = tokenResult.accessToken;
      const profile = await this.fetchProfile(accessToken);
      const effectiveOwnerEmail =
        this.ownerEmail ??
        tokenResult.ownerEmail?.trim().toLowerCase() ??
        profile.emailAddress?.trim().toLowerCase() ??
        null;

      const currentHistoryId = typeof cursor.historyId === 'string' && cursor.historyId.trim().length > 0
        ? cursor.historyId.trim()
        : null;

      if (!currentHistoryId) {
        if (!profile.historyId) {
          throw new Error('Gmail profile did not return historyId');
        }
        this.consecutiveFailures = 0;
        this.lastError = null;
        return {
          envelopes: [],
          nextCursor: {
            historyId: profile.historyId,
            initializedAt: new Date(nowMs).toISOString(),
          },
          fetchedCount: 0,
        };
      }

      const labelNameById = await this.fetchLabelsMap(accessToken);
      const historyRes = await this.fetchHistory(accessToken, currentHistoryId);
      const candidateIds = new Set<string>();
      let reinitializedAt: string | undefined;

      if (historyRes.expired) {
        const lastSyncMs =
          typeof cursor.lastSyncIso === 'string' ? Date.parse(cursor.lastSyncIso) : Number.NaN;
        const sinceMs = Number.isFinite(lastSyncMs)
          ? Math.max(0, lastSyncMs - 3_600_000)
          : Math.max(0, nowMs - 86_400_000);
        const backfillIds = await this.fetchRecentMessageIdsFallback(
          accessToken,
          Math.floor(sinceMs / 1000),
        );
        for (const id of backfillIds) {
          candidateIds.add(id);
        }
        reinitializedAt = new Date(nowMs).toISOString();
      } else {
        for (const rec of historyRes.records) {
          for (const item of rec.messagesAdded ?? []) {
            if (item.message?.id) candidateIds.add(item.message.id);
          }
          for (const item of rec.labelsAdded ?? []) {
            if (item.message?.id) candidateIds.add(item.message.id);
          }
          for (const item of rec.labelsRemoved ?? []) {
            if (item.message?.id) candidateIds.add(item.message.id);
          }
        }
      }

      const envelopes: CanonicalEnvelope[] = [];
      for (const messageId of candidateIds) {
        const msg = await this.fetchMessageFull(accessToken, messageId);
        if (!msg?.id || !msg.threadId) continue;

        const labelIds = Array.isArray(msg.labelIds) ? msg.labelIds : [];
        const labelNames = labelIds.map((id) => labelNameById.get(id) ?? id);
        const upperLabels = new Set(labelIds.map((l) => l.toUpperCase()));
        if (upperLabels.has('TRASH') || upperLabels.has('SPAM') || upperLabels.has('DRAFT')) {
          continue;
        }

        const headers = msg.payload?.headers ?? [];
        const fromHeader = getGmailHeaderValue(headers, 'From') ?? '';
        const toHeader = getGmailHeaderValue(headers, 'To') ?? '';
        const rawSubject = getGmailHeaderValue(headers, 'Subject') ?? '';
        const subject = decodeRfc2047Header(rawSubject);
        const fromAddresses = parseEmailAddresses(fromHeader);
        const toAddresses = parseEmailAddresses(toHeader);
        const primarySender = fromAddresses[0];
        const senderEmail = primarySender?.email?.toLowerCase();
        const senderName = primarySender?.name || senderEmail || 'Unknown Sender';
        const isOwner = Boolean(effectiveOwnerEmail && senderEmail === effectiveOwnerEmail);
        const recipientDomain = extractDomain(toAddresses[0]?.email);

        const rawExtractedBody = extractGmailBodyText(msg.payload, msg.snippet, 65_536);
        const normalizedBody = normalizeEmailBodyForIndex(rawExtractedBody);
        const indexedBody = subject ? `Subject: ${subject}\n\n${normalizedBody}`.trim() : normalizedBody;
        const cappedIndexedBody =
          indexedBody.length > 16_384 ? indexedBody.slice(0, 16_384) : indexedBody;
        const previewBody =
          normalizedBody.length > this.maxBodyChars
            ? normalizedBody.slice(0, this.maxBodyChars)
            : normalizedBody;

        // Emit SourceSyncRequested on CLE notification email without coupling directly to CLE adapter
        if (senderEmail && this.cleSenderSet.has(senderEmail) && this.eventBus) {
          const courseCodes = extractCourseCodesFromText(`${subject}\n${msg.snippet ?? ''}\n${normalizedBody}`);
          this.logger?.info(
            `Gmail で CLE 通知メールを検知しました (messageId=${msg.id}, courseCodes=${courseCodes.join(',') || 'all'})`,
          );
          await this.eventBus.publish({
            type: 'source.sync_requested',
            targetSource: 'cle',
            source: 'gmail',
            reason: 'email_notification',
            payload: {
              messageId: msg.id,
              threadId: msg.threadId,
              subject,
              courseCodes,
            },
          });
        }

        const activeFilter = this.getFilterConfigFn?.() ?? this.staticFilterConfig ?? null;
        const signals: AttentionSignal[] = [];
        const allTags = [...labelNames];
        let effectiveSenderIsOwner = isOwner;

        if (activeFilter) {
          const ownerEmails = [
            ...(effectiveOwnerEmail ? [effectiveOwnerEmail] : []),
            ...activeFilter.ownerEmails,
          ];
          const decision = evaluateGmailMessage(
            {
              messageId: msg.id,
              threadId: msg.threadId,
              labelIds,
              labelNames,
              headers,
            },
            activeFilter,
            { ownerEmails },
          );
          if (decision.excludeReason === 'owner_sent') {
            effectiveSenderIsOwner = true;
          }
          if (decision.matched && decision.reason) {
            if (decision.immediate) {
              signals.push('urgent');
            }
            signals.push('direct_message');
            for (const rule of decision.matchedRules) {
              if (!allTags.includes(rule)) allTags.push(rule);
            }
          } else {
            signals.push('activity_only');
          }
        } else {
          const hasImmediateLabel = labelNames.some((name) =>
            this.immediateLabelSet.has(name.toLowerCase()),
          );
          if (hasImmediateLabel) {
            signals.push('urgent');
          }
          if (!isOwner) {
            signals.push('direct_message');
          }
          if (signals.length === 0) {
            signals.push('activity_only');
          }
        }

        const internalMs = msg.internalDate ? Number(msg.internalDate) : NaN;
        const occurredAt = Number.isFinite(internalMs) && internalMs > 0
          ? new Date(internalMs).toISOString()
          : new Date(nowMs).toISOString();

        const attachments = extractGmailAttachments(msg.payload).map((att, idx) => ({
          id: `${msg.id}:att:${idx}`,
          filename: att.filename,
          contentType: att.mimeType,
          sizeBytes: att.size,
        }));

        const mailboxId = effectiveOwnerEmail ?? 'primary';
        const envelope = parseCanonicalEnvelope({
          source: 'gmail',
          itemKey: msg.id,
          conversationKey: `gmail:thread:${msg.threadId}`,
          scope: 'direct',
          containers: [
            {
              kind: 'mailbox',
              id: mailboxId,
              name: mailboxId,
            },
          ],
          sender: {
            id: senderEmail ?? senderName,
            displayName: senderName,
            ...(senderEmail ? { address: senderEmail } : {}),
            ...(extractDomain(senderEmail) ? { domain: extractDomain(senderEmail) } : {}),
            kind: effectiveSenderIsOwner ? 'owner' : 'human',
          },
          tags: allTags,
          signals,
          content: {
            rawText: previewBody,
            normalizedText: cappedIndexedBody,
            attachments,
          },
          traits: {
            category: detectGmailCategory(labelIds),
            ...(recipientDomain ? { recipientDomain } : {}),
            isArchived: !upperLabels.has('INBOX'),
            threadId: msg.threadId,
            ...(subject ? { subject } : {}),
          },
          timestamps: {
            occurredAt,
            capturedAt: new Date(nowMs).toISOString(),
          },
        });

        this.lastEventAt = occurredAt;
        envelopes.push(envelope);
      }

      this.consecutiveFailures = 0;
      this.lastError = null;
      return {
        envelopes,
        nextCursor: {
          historyId: historyRes.nextHistoryId ?? profile.historyId ?? currentHistoryId,
          lastSyncIso: new Date(nowMs).toISOString(),
          ...(reinitializedAt ? { reinitializedAt } : {}),
        },
        fetchedCount: envelopes.length,
      };
    } catch (err) {
      this.consecutiveFailures += 1;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }

  getHealth(): SourceHealthSnapshot {
    const configured = Boolean(this.oauthClient);
    const status = !configured
      ? 'disabled'
      : this.consecutiveFailures > 0
        ? 'degraded'
        : 'healthy';
    return {
      source: 'gmail',
      status,
      lastEventAt: this.lastEventAt,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      detail: {
        authKind: 'oauth2',
        configured,
      },
    };
  }

  private async fetchJson<T>(accessToken: string, path: string): Promise<{ status: number; data: T | null }> {
    const res = await this.fetchFn(`${this.apiBaseUrl}${path}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    if (res.status === 404) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      throw new Error(`Gmail API HTTP ${res.status} on ${path}`);
    }
    return { status: res.status, data: (await res.json()) as T };
  }

  private async fetchProfile(accessToken: string): Promise<{ emailAddress?: string; historyId?: string }> {
    const res = await this.fetchJson<{ emailAddress?: string; historyId?: string }>(
      accessToken,
      '/users/me/profile',
    );
    return res.data ?? {};
  }

  private async fetchLabelsMap(accessToken: string): Promise<Map<string, string>> {
    const res = await this.fetchJson<{ labels?: GmailLabelItem[] }>(accessToken, '/users/me/labels');
    const map = new Map<string, string>();
    for (const label of res.data?.labels ?? []) {
      if (label.id && label.name) {
        map.set(label.id, label.name);
      }
    }
    return map;
  }

  private async fetchHistory(
    accessToken: string,
    startHistoryId: string,
  ): Promise<{ expired: boolean; records: NonNullable<GmailHistoryResponse['history']>; nextHistoryId?: string }> {
    const records: NonNullable<GmailHistoryResponse['history']> = [];
    let pageToken: string | undefined;
    let nextHistoryId: string | undefined;

    for (let page = 0; page < this.maxHistoryPages; page += 1) {
      const params = new URLSearchParams({
        startHistoryId,
        maxResults: '100',
      });
      params.append('historyTypes', 'messageAdded');
      params.append('historyTypes', 'labelAdded');
      params.append('historyTypes', 'labelRemoved');
      if (pageToken) {
        params.set('pageToken', pageToken);
      }

      const res = await this.fetchJson<GmailHistoryResponse>(
        accessToken,
        `/users/me/history?${params.toString()}`,
      );
      if (res.status === 404) {
        return { expired: true, records: [] };
      }
      if (Array.isArray(res.data?.history)) {
        records.push(...res.data.history);
      }
      if (res.data?.historyId) {
        nextHistoryId = res.data.historyId;
      }
      if (!res.data?.nextPageToken) {
        break;
      }
      pageToken = res.data.nextPageToken;
    }

    return {
      expired: false,
      records,
      nextHistoryId,
    };
  }

  private async fetchRecentMessageIdsFallback(
    accessToken: string,
    afterEpochSec: number,
  ): Promise<string[]> {
    const ids: string[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    const query = `after:${Math.max(0, Math.floor(afterEpochSec))} -in:trash -in:spam -in:draft`;

    for (let page = 0; page < this.maxBackfillPages; page += 1) {
      const params = new URLSearchParams({
        q: query,
        maxResults: '100',
      });
      if (pageToken) {
        params.set('pageToken', pageToken);
      }
      const res = await this.fetchJson<GmailMessageListResponse>(
        accessToken,
        `/users/me/messages?${params.toString()}`,
      );
      for (const item of res.data?.messages ?? []) {
        if (item.id && !seen.has(item.id)) {
          seen.add(item.id);
          ids.push(item.id);
        }
      }
      if (!res.data?.nextPageToken) {
        break;
      }
      pageToken = res.data.nextPageToken;
    }

    return ids;
  }

  private async fetchMessageFull(
    accessToken: string,
    messageId: string,
  ): Promise<GmailMessageResource | null> {
    const res = await this.fetchJson<GmailMessageResource>(
      accessToken,
      `/users/me/messages/${encodeURIComponent(messageId)}?format=full`,
    );
    return res.data;
  }
}
