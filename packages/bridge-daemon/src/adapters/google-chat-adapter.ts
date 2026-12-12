import {
  parseCanonicalEnvelope,
  type AttentionSignal,
  type CanonicalEnvelope,
  type ContainerRef,
  type EnvelopeScope,
  type SourceManifest,
} from '@orca-social-bridge/domain';
import type {
  PollableSourceAdapterPort,
  PollResult,
  SourceHealthSnapshot,
} from '@orca-social-bridge/application';
import {
  buildGoogleChatConversationKey,
  firstNonEmptyString,
  sanitizeGoogleChatJumpUrl,
} from '../google-chat-pending-queue.js';
import {
  isOwnerPrincipal,
  normalizeOwnerEmail,
  normalizeOwnerUserId,
  SPACE_RESOURCE_PATTERN,
  type GoogleChatTokenProvider,
} from '../google-chat-reply-checker.js';

export const GOOGLE_CHAT_SOURCE_MANIFEST: SourceManifest = {
  source: 'google_chat',
  displayName: 'Google Chat',
  description: 'Google Chat REST API polling adapter with OAuth2.',
  mode: 'poll',
  authKind: 'oauth2',
  containerKinds: ['space', 'thread'],
  traitDefinitions: [
    {
      key: 'spaceType',
      label: 'Space Type',
      valueType: 'string',
      description: 'Google Chat spaceType (DIRECT_MESSAGE, GROUP_CHAT, SPACE)',
    },
    {
      key: 'mentionAll',
      label: 'Mentions All',
      valueType: 'boolean',
      description: 'True when the message contains @all (MENTION_ALL)',
    },
  ],
  defaultRetentionPolicy: { mode: 'full' },
};

const DEFAULT_CHAT_API_BASE_URL = 'https://chat.googleapis.com/v1';

interface GoogleChatSpaceItem {
  name?: string;
  displayName?: string;
  spaceType?: string;
  type?: string;
  lastActiveTime?: string;
  spaceUri?: string;
}

interface GoogleChatAnnotation {
  type?: string;
  userMention?: {
    type?: string;
    user?: {
      name?: string;
      displayName?: string;
      email?: string;
      type?: string;
    };
  };
}

interface GoogleChatMessageItem {
  name?: string;
  createTime?: string;
  text?: string;
  formattedText?: string;
  sender?: {
    name?: string;
    displayName?: string;
    email?: string;
    type?: string;
  };
  thread?: {
    name?: string;
  };
  annotations?: GoogleChatAnnotation[];
}

export interface GoogleChatV2AdapterOptions {
  oauthClient?: GoogleChatTokenProvider | null;
  ownerUserId?: string;
  ownerEmail?: string;
  includeMentionAll?: boolean;
  pollWindowMs?: number;
  maxSpaces?: number;
  maxSpacesPages?: number;
  maxMessagesPagesPerSpace?: number;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
  fetch?: typeof fetch;
  nowMs?: () => number;
}

function mapSpaceTypeToScope(spaceType: string): EnvelopeScope {
  const upper = spaceType.toUpperCase();
  if (upper === 'DIRECT_MESSAGE' || upper === 'DM') return 'direct';
  if (upper === 'GROUP_CHAT') return 'group_direct';
  return 'room';
}

function extractDomain(email: string | null): string | undefined {
  if (!email) return undefined;
  const idx = email.lastIndexOf('@');
  if (idx < 0 || idx === email.length - 1) return undefined;
  return email.slice(idx + 1).toLowerCase();
}

/**
 * PollableSourceAdapterPort implementation for Google Chat OAuth2 REST polling.
 */
export class GoogleChatV2Adapter implements PollableSourceAdapterPort {
  readonly manifest: SourceManifest = GOOGLE_CHAT_SOURCE_MANIFEST;

  private readonly oauthClient: GoogleChatTokenProvider | null;
  private readonly ownerUserId: string | null;
  private readonly ownerEmail: string | null;
  private readonly includeMentionAll: boolean;
  private readonly pollWindowMs: number;
  private readonly maxSpaces: number;
  private readonly maxSpacesPages: number;
  private readonly maxMessagesPagesPerSpace: number;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly nowMsFn: () => number;

  private lastEventAt: string | null = null;
  private lastPollAt: string | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;

  constructor(options: GoogleChatV2AdapterOptions = {}) {
    this.oauthClient = options.oauthClient ?? null;
    this.ownerUserId = normalizeOwnerUserId(options.ownerUserId);
    this.ownerEmail = normalizeOwnerEmail(options.ownerEmail);
    this.includeMentionAll = options.includeMentionAll ?? true;
    this.pollWindowMs = Math.max(60_000, options.pollWindowMs ?? 7_200_000);
    this.maxSpaces = Math.max(1, options.maxSpaces ?? 100);
    this.maxSpacesPages = Math.max(1, options.maxSpacesPages ?? 5);
    this.maxMessagesPagesPerSpace = Math.max(1, options.maxMessagesPagesPerSpace ?? 5);
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_CHAT_API_BASE_URL).replace(/\/+$/, '');
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? 10_000);
    this.fetchFn = options.fetch ?? globalThis.fetch;
    this.nowMsFn = options.nowMs ?? (() => Date.now());
  }

  async poll(cursor: Record<string, unknown>): Promise<PollResult> {
    if (!this.oauthClient) {
      this.lastError = 'google_chat_oauth_not_configured';
      throw new Error('Google Chat OAuth client is not configured');
    }

    const nowMs = this.nowMsFn();
    this.lastPollAt = new Date(nowMs).toISOString();

    try {
      const tokenResult = await this.oauthClient.getAccessToken();
      const accessToken = tokenResult.accessToken;
      const effectiveOwnerUserId = this.ownerUserId ?? normalizeOwnerUserId(tokenResult.ownerUserId);
      const effectiveOwnerEmail = this.ownerEmail ?? normalizeOwnerEmail(tokenResult.ownerEmail);

      const seenIds = new Map<string, number>();
      const rawSeen = cursor.seenIds;
      if (rawSeen && typeof rawSeen === 'object' && !Array.isArray(rawSeen)) {
        for (const [id, exp] of Object.entries(rawSeen as Record<string, unknown>)) {
          if (typeof exp === 'number' && Number.isFinite(exp) && exp > nowMs) {
            seenIds.set(id, exp);
          }
        }
      }

      const windowStartMs = nowMs - this.pollWindowMs;
      const windowStartIso = new Date(windowStartMs).toISOString();

      const spaces = await this.listRecentSpaces(accessToken, windowStartMs);
      const envelopes: CanonicalEnvelope[] = [];

      for (const space of spaces) {
        const spaceName = space.name;
        if (!spaceName) continue;
        const spaceId = spaceName.replace(/^spaces\//, '');
        const spaceType = (space.spaceType ?? space.type ?? 'SPACE').toUpperCase();
        const scope = mapSpaceTypeToScope(spaceType);
        const spaceDisplayName = space.displayName?.trim() || undefined;
        const spaceUri = sanitizeGoogleChatJumpUrl(space.spaceUri);

        const messages = await this.listSpaceMessages(accessToken, spaceName, windowStartIso);
        for (const msg of messages) {
          if (!msg.name) continue;
          if (seenIds.has(msg.name)) continue;

          const createMs = msg.createTime ? Date.parse(msg.createTime) : nowMs;
          const occurredAt = Number.isFinite(createMs) ? new Date(createMs).toISOString() : new Date(nowMs).toISOString();
          seenIds.set(msg.name, Math.max(nowMs, createMs) + this.pollWindowMs + 600_000);

          const isOwner = isOwnerPrincipal(msg.sender, effectiveOwnerUserId, effectiveOwnerEmail);
          const isBot = msg.sender?.type?.toUpperCase() === 'BOT';

          const { mentionedOwner, mentionAll } = this.inspectMentions(
            msg,
            effectiveOwnerUserId,
            effectiveOwnerEmail,
          );

          const signals: AttentionSignal[] = [];
          if (scope === 'direct' || scope === 'group_direct') {
            signals.push('direct_message');
          }
          if (mentionedOwner) {
            signals.push('direct_mention');
          }
          if (mentionAll && this.includeMentionAll) {
            signals.push('group_mention');
          }
          if (signals.length === 0) {
            signals.push('activity_only');
          }

          const threadName = msg.thread?.name?.trim() || null;
          const threadId = threadName ? threadName.split('/').at(-1) ?? threadName : 'default';
          const conversationKey = buildGoogleChatConversationKey(spaceName, threadName);
          const text = firstNonEmptyString([msg.text, msg.formattedText]) ?? '';

          const containers: ContainerRef[] = [
            {
              kind: 'space',
              id: spaceId,
              ...(spaceDisplayName ? { name: spaceDisplayName } : {}),
            },
          ];
          if (threadName) {
            containers.push({
              kind: 'thread',
              id: threadId,
            });
          }

          const senderEmail = msg.sender?.email?.trim() || undefined;
          const senderDomain = extractDomain(senderEmail ?? null);
          const senderName = firstNonEmptyString([msg.sender?.displayName, msg.sender?.email, msg.sender?.name]) ?? 'Unknown';

          const envelope = parseCanonicalEnvelope({
            source: 'google_chat',
            itemKey: msg.name,
            conversationKey,
            scope,
            containers,
            sender: {
              id: msg.sender?.name ?? senderEmail ?? senderName,
              displayName: senderName,
              ...(senderEmail ? { address: senderEmail } : {}),
              ...(senderDomain ? { domain: senderDomain } : {}),
              kind: isOwner ? 'owner' : isBot ? 'bot' : 'human',
            },
            tags: [spaceType.toLowerCase()],
            signals,
            content: {
              rawText: text,
              normalizedText: text,
              attachments: [],
            },
            traits: {
              spaceType,
              mentionAll,
            },
            timestamps: {
              occurredAt,
              capturedAt: new Date(nowMs).toISOString(),
            },
            ...(spaceUri ? { jumpUrl: spaceUri } : {}),
          });

          this.lastEventAt = occurredAt;
          envelopes.push(envelope);
        }
      }

      // Cap cursor size
      const seenObj: Record<string, number> = {};
      const entries = [...seenIds.entries()].slice(-5_000);
      for (const [k, v] of entries) {
        seenObj[k] = v;
      }

      this.consecutiveFailures = 0;
      this.lastError = null;
      return {
        envelopes,
        nextCursor: {
          seenIds: seenObj,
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

  getHealth(): SourceHealthSnapshot {
    const configured = Boolean(this.oauthClient);
    const status = !configured
      ? 'disabled'
      : this.consecutiveFailures > 0
        ? 'degraded'
        : 'healthy';

    return {
      source: 'google_chat',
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

  private inspectMentions(
    msg: GoogleChatMessageItem,
    ownerUserId: string | null,
    ownerEmail: string | null,
  ): { mentionedOwner: boolean; mentionAll: boolean } {
    let mentionedOwner = false;
    let mentionAll = false;
    if (!Array.isArray(msg.annotations)) {
      return { mentionedOwner, mentionAll };
    }
    for (const ann of msg.annotations) {
      if (ann?.type !== 'USER_MENTION' || !ann.userMention) continue;
      if (isOwnerPrincipal(ann.userMention.user, ownerUserId, ownerEmail)) {
        mentionedOwner = true;
      }
      if (ann.userMention.type === 'MENTION_ALL') {
        mentionAll = true;
      }
    }
    return { mentionedOwner, mentionAll };
  }

  private async listRecentSpaces(
    accessToken: string,
    windowStartMs: number,
  ): Promise<GoogleChatSpaceItem[]> {
    const collected: GoogleChatSpaceItem[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < this.maxSpacesPages; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/spaces`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }
      const res = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!res.ok) {
        throw new Error(`Google Chat spaces.list HTTP ${res.status}`);
      }
      const data = (await res.json()) as { spaces?: GoogleChatSpaceItem[]; nextPageToken?: string };
      if (Array.isArray(data.spaces)) {
        collected.push(...data.spaces);
      }
      if (!data.nextPageToken) {
        break;
      }
      pageToken = data.nextPageToken;
    }

    const candidates: Array<{ space: GoogleChatSpaceItem; sortMs: number }> = [];
    for (const s of collected) {
      if (typeof s.name !== 'string' || !SPACE_RESOURCE_PATTERN.test(s.name)) continue;
      if (!s.lastActiveTime) {
        // Keep spaces/DMs without lastActiveTime, sorted after timestamped active spaces
        candidates.push({ space: s, sortMs: 0 });
        continue;
      }
      const ms = Date.parse(s.lastActiveTime);
      if (!Number.isFinite(ms) || ms >= windowStartMs) {
        candidates.push({ space: s, sortMs: Number.isFinite(ms) ? ms : 0 });
      }
    }

    candidates.sort((a, b) => b.sortMs - a.sortMs);
    return candidates.slice(0, this.maxSpaces).map((c) => c.space);
  }

  private async listSpaceMessages(
    accessToken: string,
    spaceName: string,
    windowStartIso: string,
  ): Promise<GoogleChatMessageItem[]> {
    const collected: GoogleChatMessageItem[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < this.maxMessagesPagesPerSpace; page += 1) {
      const url = new URL(`${this.apiBaseUrl}/${spaceName}/messages`);
      url.searchParams.set('filter', `createTime > "${windowStartIso}"`);
      url.searchParams.set('orderBy', 'createTime asc');
      url.searchParams.set('pageSize', '100');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }
      const res = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (res.status === 404) break;
      if (!res.ok) {
        throw new Error(`Google Chat spaces.messages.list HTTP ${res.status}`);
      }
      const data = (await res.json()) as { messages?: GoogleChatMessageItem[]; nextPageToken?: string };
      if (Array.isArray(data.messages)) {
        collected.push(...data.messages);
      }
      if (!data.nextPageToken) {
        break;
      }
      pageToken = data.nextPageToken;
    }

    return collected;
  }
}
