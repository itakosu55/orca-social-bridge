import {
  evaluateMessageEvent,
  parseNormalizedActivityEvent,
  parseNormalizedMessageEvent,
  resolveIsSelf,
  type FilterConfig,
  type NormalizedActivityEvent,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import {
  parseCanonicalEnvelope,
  type AttentionSignal,
  type CanonicalEnvelope,
  type ContainerRef,
  type EnvelopeScope,
  type SourceManifest,
} from '@orca-social-bridge/domain';
import type { PushSourceAdapterPort, SourceHealthSnapshot } from '@orca-social-bridge/application';
import type { ExtensionHeartbeatTracker } from './extension-heartbeat.js';

export const DISCORD_SOURCE_MANIFEST: SourceManifest = {
  source: 'discord',
  displayName: 'Discord (CDP)',
  description: 'Passive Discord Gateway & REST capture via Chrome extension CDP.',
  mode: 'push',
  authKind: 'cdp',
  containerKinds: ['workspace', 'channel', 'thread'],
  traitDefinitions: [
    {
      key: 'channelType',
      label: 'Channel Type',
      valueType: 'number',
      description: 'Discord channel_type numeric identifier',
    },
    {
      key: 'isBot',
      label: 'Sender Is Bot',
      valueType: 'boolean',
      description: 'True when the message author is a bot account',
    },
    {
      key: 'peerCancelable',
      label: 'Peer Cancelable',
      valueType: 'boolean',
      description: 'True when a peer with the same role can handle the mention',
    },
  ],
  defaultRetentionPolicy: { mode: 'full' },
};

export interface DiscordV2AdapterOptions {
  heartbeatTracker?: ExtensionHeartbeatTracker;
  getFilterConfig?: () => FilterConfig;
  getSelfRolesByGuild?: () => Readonly<Record<string, readonly string[]>>;
  getChannelType?: (conversationKey: string) => number | null;
}

function mapDiscordScope(scope: NormalizedMessageEvent['scope']): EnvelopeScope {
  if (scope === 'dm') return 'direct';
  if (scope === 'group') return 'group_direct';
  return 'room';
}

function deriveDiscordSignals(
  event: NormalizedMessageEvent,
  filterConfig?: FilterConfig,
  selfRolesByGuild?: Readonly<Record<string, readonly string[]>>,
): { signals: AttentionSignal[]; peerCancelable: boolean; extraTags: string[] } {
  const signals = new Set<AttentionSignal>();
  const extraTags: string[] = [];
  let peerCancelable = false;

  if (filterConfig) {
    const evalRes = evaluateMessageEvent(event, filterConfig, { selfRolesByGuild });
    if (evalRes.action === 'forward' && evalRes.reason) {
      if (evalRes.reason === 'dm') signals.add('direct_message');
      else if (evalRes.reason === 'mention') signals.add('direct_mention');
      else if (evalRes.reason === 'role_mention') {
        signals.add('group_mention');
        peerCancelable = Boolean(evalRes.peerCancelable);
      } else if (evalRes.reason === 'allowed_channel') {
        signals.add('direct_mention');
        extraTags.push('allowed_channel');
      }
      if (
        event.message.repliedToUserId &&
        filterConfig.selfUserIds.includes(event.message.repliedToUserId)
      ) {
        signals.add('reply_to_owner');
      }
    }
  } else {
    if (event.scope === 'dm' || event.scope === 'group') {
      signals.add('direct_message');
    }
    if (event.message.mentionsSelf) {
      signals.add('direct_mention');
    }
    if ((event.message.mentionedRoleIds?.length ?? 0) > 0 || event.message.mentionsEveryone) {
      signals.add('group_mention');
    }
  }

  if (signals.size === 0) {
    signals.add('activity_only');
  }

  return { signals: [...signals], peerCancelable, extraTags };
}

/**
 * Converts a v1 Discord NormalizedMessageEvent into a v2 CanonicalEnvelope.
 */
export function discordMessageToCanonicalEnvelope(
  event: NormalizedMessageEvent,
  options: {
    filterConfig?: FilterConfig;
    selfRolesByGuild?: Readonly<Record<string, readonly string[]>>;
    channelType?: number | null;
  } = {},
): CanonicalEnvelope {
  const containers: ContainerRef[] = [];
  if (event.guild) {
    containers.push({
      kind: 'workspace',
      id: event.guild.id,
      ...(event.guild.name ? { name: event.guild.name } : {}),
    });
  }
  if (event.channel.parentId) {
    containers.push({
      kind: 'channel',
      id: event.channel.parentId,
    });
    containers.push({
      kind: 'thread',
      id: event.channel.id,
      ...(event.channel.name ? { name: event.channel.name } : {}),
    });
  } else {
    containers.push({
      kind: 'channel',
      id: event.channel.id,
      ...(event.channel.name ? { name: event.channel.name } : {}),
    });
  }

  const tags: string[] = [];
  for (const roleId of event.message.mentionedRoleIds ?? []) {
    tags.push(`role:${roleId}`);
  }
  if (event.message.mentionsEveryone) {
    tags.push('everyone');
  }

  const { signals, peerCancelable, extraTags } = deriveDiscordSignals(
    event,
    options.filterConfig,
    options.selfRolesByGuild,
  );
  for (const t of extraTags) {
    if (!tags.includes(t)) tags.push(t);
  }
  const occurredAt = event.message.timestamp ?? event.message.capturedAt;

  const traits: Record<string, string | number | boolean | string[]> = {
    isBot: event.message.authorIsBot,
    peerCancelable,
  };
  if (typeof options.channelType === 'number' && Number.isFinite(options.channelType)) {
    traits.channelType = options.channelType;
  }

  const isOwner = resolveIsSelf(event, options.filterConfig?.selfUserIds ?? []);
  return parseCanonicalEnvelope({
    source: 'discord',
    itemKey: event.message.id,
    conversationKey: event.conversationKey,
    scope: mapDiscordScope(event.scope),
    containers,
    sender: {
      id: event.message.authorId ?? 'unknown',
      displayName: event.message.authorName || 'Unknown',
      kind: isOwner ? 'owner' : event.message.authorIsBot ? 'bot' : 'human',
    },
    tags,
    signals,
    content: {
      rawText: event.message.content,
      normalizedText: event.message.content,
      ...(event.message.resolvedContent ? { resolvedText: event.message.resolvedContent } : {}),
      ...(event.message.replyTo
        ? {
            replyTo: {
              itemId: event.message.replyTo.messageId,
              ...(event.message.replyTo.authorName ? { authorName: event.message.replyTo.authorName } : {}),
              ...(event.message.replyTo.contentPreview ? { preview: event.message.replyTo.contentPreview } : {}),
            },
          }
        : {}),
      attachments: event.message.attachments.map((att) => ({
        id: att.id,
        filename: att.filename,
        ...(att.contentType ? { contentType: att.contentType } : {}),
        ...(typeof att.size === 'number' ? { sizeBytes: att.size } : {}),
        ...(att.localPath ? { localPath: att.localPath } : {}),
        ...(att.downloadStatus && ['pending', 'downloaded', 'skipped', 'failed'].includes(att.downloadStatus)
          ? { downloadStatus: att.downloadStatus as 'pending' | 'downloaded' | 'skipped' | 'failed' }
          : {}),
      })),
    },
    traits,
    timestamps: {
      occurredAt,
      capturedAt: event.message.capturedAt,
    },
    ...(event.message.jumpUrl ? { jumpUrl: event.message.jumpUrl } : {}),
  });
}

export function discordActivityToCanonicalEnvelope(
  activity: NormalizedActivityEvent,
): CanonicalEnvelope | null {
  if (!activity.isSelf) {
    return null;
  }
  const containers: ContainerRef[] = [];
  if (activity.guildId) {
    containers.push({ kind: 'workspace', id: activity.guildId });
  }
  containers.push({ kind: 'channel', id: activity.channelId });
  if (activity.threadId) {
    containers.push({ kind: 'thread', id: activity.threadId });
  }

  return parseCanonicalEnvelope({
    source: 'discord',
    itemKey: `activity:${activity.activityType}:${activity.targetMessageId}:${activity.occurredAt}`,
    conversationKey: activity.conversationKey,
    scope: activity.guildId ? 'room' : 'direct',
    containers,
    sender: {
      id: activity.actorId ?? 'owner',
      displayName: 'Owner',
      kind: 'owner',
    },
    tags: [activity.activityType],
    signals: ['activity_only'],
    content: {
      rawText: activity.emojiName ? `[${activity.activityType}: ${activity.emojiName}]` : `[${activity.activityType}]`,
      normalizedText: activity.emojiName ? `[${activity.activityType}: ${activity.emojiName}]` : `[${activity.activityType}]`,
      attachments: [],
    },
    traits: {
      isBot: false,
      peerCancelable: false,
      activityType: activity.activityType,
    },
    timestamps: {
      occurredAt: activity.occurredAt,
      capturedAt: activity.occurredAt,
    },
  });
}

/**
 * PushSourceAdapterPort implementation for Discord CDP capture.
 */
export class DiscordV2Adapter implements PushSourceAdapterPort {
  readonly manifest: SourceManifest = DISCORD_SOURCE_MANIFEST;
  private lastEventAt: string | null = null;

  constructor(private readonly options: DiscordV2AdapterOptions = {}) {}

  normalizePushEvent(rawPayload: unknown): CanonicalEnvelope[] {
    const filterConfig = this.options.getFilterConfig?.();
    const selfRolesByGuild = this.options.getSelfRolesByGuild?.();
    const out: CanonicalEnvelope[] = [];

    const pushMessage = (rawMsg: unknown) => {
      const parsed = parseNormalizedMessageEvent(rawMsg);
      if (!parsed.ok) return;
      if (parsed.value.platform !== 'discord') return;
      const channelType = this.options.getChannelType?.(parsed.value.conversationKey) ?? null;
      const env = discordMessageToCanonicalEnvelope(parsed.value, {
        filterConfig,
        selfRolesByGuild,
        channelType,
      });
      this.lastEventAt = env.timestamps.capturedAt;
      out.push(env);
    };

    const pushActivity = (rawAct: unknown) => {
      const parsed = parseNormalizedActivityEvent(rawAct);
      if (!parsed.ok) return;
      if (parsed.value.platform !== 'discord') return;
      const env = discordActivityToCanonicalEnvelope(parsed.value);
      if (env) {
        this.lastEventAt = env.timestamps.capturedAt;
        out.push(env);
      }
    };

    if (Array.isArray(rawPayload)) {
      for (const item of rawPayload) {
        pushMessage(item);
      }
      return out;
    }

    if (rawPayload && typeof rawPayload === 'object') {
      const obj = rawPayload as Record<string, unknown>;
      if (Array.isArray(obj.events) || Array.isArray(obj.activities)) {
        for (const ev of (obj.events as unknown[] | undefined) ?? []) {
          pushMessage(ev);
        }
        for (const act of (obj.activities as unknown[] | undefined) ?? []) {
          pushActivity(act);
        }
        return out;
      }

      if ('activityType' in obj) {
        pushActivity(obj);
        return out;
      }

      if ('message' in obj) {
        pushMessage(obj);
        return out;
      }

      if ('source' in obj && 'itemKey' in obj && 'conversationKey' in obj) {
        const env = parseCanonicalEnvelope(obj);
        this.lastEventAt = env.timestamps.capturedAt;
        return [env];
      }
    }

    return out;
  }

  getHealth(): SourceHealthSnapshot {
    const ext = this.options.heartbeatTracker?.getStatus();
    if (!ext) {
      return {
        source: 'discord',
        status: 'healthy',
        lastEventAt: this.lastEventAt,
        lastPollAt: null,
        lastError: null,
        consecutiveFailures: 0,
      };
    }

    const status = ext.stage === 'gateway_ready' && !ext.degraded ? 'healthy' : 'degraded';

    return {
      source: 'discord',
      status,
      lastEventAt: this.lastEventAt ?? ext.lastHeartbeatAt,
      lastPollAt: null,
      lastError:
        ext.stage === 'disconnected'
          ? 'extension_disconnected'
          : ext.degraded
            ? 'extension_heartbeat_delayed'
            : null,
      consecutiveFailures: 0,
      detail: {
        extensionStage: ext.stage,
        connectionStatus: ext.connectionStatus,
        degraded: ext.degraded,
        extensionVersion: ext.extensionVersion,
        cdpAttachedCount: ext.cdpAttachedCount,
        gatewayReadyCount: ext.gatewayReadyCount,
        decodeErrors: ext.decodeErrors,
        queueDepth: ext.queueDepth,
      },
    };
  }
}
