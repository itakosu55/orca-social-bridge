import type { DatabaseSync } from 'node:sqlite';
import {
  extractBestEnvelopeText,
  parseCanonicalEnvelope,
  type CanonicalEnvelope,
  type EnvelopeScope,
  type SourceManifest,
  type SourceType,
  type StorageRetentionPolicy,
  type ThinTriggerContextItem,
} from '@orca-social-bridge/domain';
import type { CommunicationRepositoryPort } from '@orca-social-bridge/application';
import {
  SCHEMA_VERSION,
  type ConversationScope,
  type NormalizedMessageEvent,
  type SqliteHistoryStore,
} from '@orca-social-bridge/core';
import { SqliteCommunicationRepository } from './repositories.js';
import { SqliteStoragePolicyRepository } from './storage-maintenance.js';

export interface UnifiedCommunicationRepoOptions {
  db: DatabaseSync;
  historyStore?: SqliteHistoryStore;
  policyRepo?: SqliteStoragePolicyRepository;
  manifests?: readonly SourceManifest[];
  /**
   * Optional per-source text formatter used before indexing into unified SQLite FTS5
   * (e.g. email HTML/quote stripping + 16KB cap).
   */
  formatBodyForFts?: (envelope: CanonicalEnvelope) => string;
}

function mapEnvelopeScopeToV1(scope: EnvelopeScope): ConversationScope {
  switch (scope) {
    case 'direct':
      return 'dm';
    case 'group_direct':
      return 'group';
    case 'room':
    case 'broadcast':
    case 'assignment':
      return 'guild';
  }
}

function redactEnvelopeForMetadataOnly(envelope: CanonicalEnvelope): CanonicalEnvelope {
  const cloned = structuredClone(envelope);
  cloned.content.rawText = '';
  cloned.content.normalizedText = '';
  delete cloned.content.resolvedText;
  if (cloned.content.replyTo) {
    delete cloned.content.replyTo.preview;
  }
  return cloned;
}

function toNormalizedV1MessageEvent(
  envelope: CanonicalEnvelope,
  bodyText: string,
  metadataOnly: boolean,
): NormalizedMessageEvent {
  const containers = envelope.containers;
  const firstContainer = containers[0];
  const leafContainer = containers.at(-1) ?? firstContainer;

  const guild =
    envelope.scope === 'direct' || envelope.scope === 'group_direct'
      ? null
      : firstContainer && containers.length > 1
        ? { id: firstContainer.id, name: firstContainer.name ?? null }
        : firstContainer && (firstContainer.kind === 'guild' || firstContainer.kind === 'workspace' || firstContainer.kind === 'space' || firstContainer.kind === 'term' || firstContainer.kind === 'mailbox')
          ? { id: firstContainer.id, name: firstContainer.name ?? null }
          : null;

  const channelId = leafContainer?.id ?? envelope.conversationKey;
  const channelName = leafContainer?.name ?? null;
  const parentId =
    containers.length >= 2 ? (containers[containers.length - 2]?.id ?? null) : null;

  return {
    schemaVersion: SCHEMA_VERSION,
    platform: envelope.source,
    source: envelope.source === 'discord' ? 'browser-cdp' : `v2-${envelope.source}`,
    eventType: 'message_create',
    deliveryMode: 'realtime',
    conversationKey: envelope.conversationKey,
    scope: mapEnvelopeScopeToV1(envelope.scope),
    guild,
    channel: {
      id: channelId,
      name: channelName,
      parentId,
    },
    message: {
      id: envelope.itemKey,
      authorId: envelope.sender.id,
      authorName: envelope.sender.displayName,
      authorIsBot: envelope.sender.kind === 'bot',
      isSelf: envelope.sender.kind === 'owner',
      mentionsSelf:
        envelope.signals.includes('direct_mention') ||
        envelope.signals.includes('direct_message') ||
        envelope.signals.includes('reply_to_owner'),
      mentionedUserIds: [],
      repliedToUserId: null,
      content: metadataOnly ? '' : bodyText,
      presentFields: { content: !metadataOnly },
      forwards: [],
      attachments: envelope.content.attachments.map((att) => ({
        id: att.id,
        filename: att.filename,
        contentType: att.contentType ?? null,
        size: att.sizeBytes ?? null,
        width: null,
        height: null,
        description: null,
        localPath: att.localPath ?? null,
        downloadStatus: att.downloadStatus as NormalizedMessageEvent['message']['attachments'][number]['downloadStatus'],
      })),
      embedCount: 0,
      ...(envelope.content.replyTo
        ? {
            referenceType: 'reply' as const,
            replyTo: {
              messageId: envelope.content.replyTo.itemId,
              channelId: null,
              guildId: null,
              authorId: null,
              authorName: envelope.content.replyTo.authorName ?? null,
              contentPreview: metadataOnly ? null : (envelope.content.replyTo.preview ?? null),
              timestamp: null,
              jumpUrl: null,
            },
          }
        : {}),
      timestamp: envelope.timestamps.occurredAt,
      capturedAt: envelope.timestamps.capturedAt,
      jumpUrl: envelope.jumpUrl ?? null,
    },
  };
}

/**
 * Unified repository that persists CanonicalEnvelopes into `v2_envelopes` while also indexing
 * normalized text into the shared SQLite `messages` + FTS5 tables (`SqliteHistoryStore`),
 * strictly honoring per-source `v2_storage_policies` (`full` | `windowed` | `metadata_only`).
 */
export class UnifiedSqliteCommunicationRepository implements CommunicationRepositoryPort {
  private readonly baseRepo: SqliteCommunicationRepository;
  private readonly policyRepo: SqliteStoragePolicyRepository;
  private readonly defaultPolicies = new Map<SourceType, StorageRetentionPolicy>();

  constructor(private readonly options: UnifiedCommunicationRepoOptions) {
    this.baseRepo = new SqliteCommunicationRepository(options.db);
    this.policyRepo = options.policyRepo ?? new SqliteStoragePolicyRepository(options.db);
    for (const manifest of options.manifests ?? []) {
      this.defaultPolicies.set(manifest.source, manifest.defaultRetentionPolicy);
    }
  }

  registerManifest(manifest: SourceManifest): void {
    this.defaultPolicies.set(manifest.source, manifest.defaultRetentionPolicy);
  }

  resolveEffectivePolicy(source: SourceType): StorageRetentionPolicy {
    const stored = this.policyRepo.getPolicy(source);
    if (stored) {
      return stored.policy;
    }
    return this.defaultPolicies.get(source) ?? { mode: 'full' };
  }

  saveEnvelope(
    envelope: CanonicalEnvelope,
    saveOptions: { skipHistoryMirror?: boolean } = {},
  ): { inserted: boolean } {
    const validated = parseCanonicalEnvelope(envelope);
    const policy = this.resolveEffectivePolicy(validated.source);
    const isMetadataOnly = policy.mode === 'metadata_only';

    const toStore = isMetadataOnly ? redactEnvelopeForMetadataOnly(validated) : validated;
    const res = this.baseRepo.saveEnvelope(toStore);

    if (!res.inserted && validated.source === 'gmail') {
      const existing = this.baseRepo.getEnvelopeByItemKey(validated.source, validated.itemKey);
      if (existing) {
        const metaChanged =
          JSON.stringify(existing.tags) !== JSON.stringify(toStore.tags) ||
          JSON.stringify(existing.signals) !== JSON.stringify(toStore.signals) ||
          JSON.stringify(existing.traits) !== JSON.stringify(toStore.traits);
        if (metaChanged) {
          const merged = {
            ...toStore,
            timestamps: {
              ...toStore.timestamps,
              capturedAt: existing.timestamps.capturedAt,
            },
          };
          this.baseRepo.updateEnvelopeJson(validated.source, validated.itemKey, merged);
        }
      }
    }

    if (res.inserted && !saveOptions.skipHistoryMirror && this.options.historyStore) {
      if (validated.source === 'discord') {
        const existsInV1 = this.options.db
          .prepare('SELECT 1 AS ok FROM messages WHERE platform = ? AND conversation_key = ? AND message_id = ?')
          .get('discord', validated.conversationKey, validated.itemKey);
        if (existsInV1) {
          return res;
        }
      }

      const ftsText = isMetadataOnly
        ? ''
        : this.options.formatBodyForFts
          ? this.options.formatBodyForFts(validated)
          : extractBestEnvelopeText(validated);

      const v1Event = toNormalizedV1MessageEvent(toStore, ftsText, isMetadataOnly);
      this.options.historyStore.ingestBatch({ events: [v1Event] });
    }

    return res;
  }

  getEnvelopeByItemKey(source: SourceType, itemKey: string): CanonicalEnvelope | null {
    return this.baseRepo.getEnvelopeByItemKey(source, itemKey);
  }

  getRecentContext(conversationKey: string, limit: number): ThinTriggerContextItem[] {
    return this.baseRepo.getRecentContext(conversationKey, limit);
  }

  listEnvelopes(options?: {
    source?: SourceType;
    conversationKey?: string;
    limit?: number;
  }): CanonicalEnvelope[] {
    return this.baseRepo.listEnvelopes(options);
  }

  listObservedTags(source?: SourceType, limit = 100): string[] {
    const rows = (
      source
        ? this.options.db
            .prepare('SELECT envelope_json FROM v2_envelopes WHERE source = ? ORDER BY occurred_at DESC LIMIT 500')
            .all(source)
        : this.options.db
            .prepare('SELECT envelope_json FROM v2_envelopes ORDER BY occurred_at DESC LIMIT 500')
            .all()
    ) as Array<{ envelope_json: string }>;

    const tags = new Set<string>();
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.envelope_json) as { tags?: unknown };
        if (Array.isArray(parsed.tags)) {
          for (const t of parsed.tags) {
            if (typeof t === 'string' && t.trim().length > 0) {
              tags.add(t.trim());
              if (tags.size >= limit) return [...tags].sort();
            }
          }
        }
      } catch {
        // Ignore malformed JSON rows
      }
    }
    return [...tags].sort();
  }
}
