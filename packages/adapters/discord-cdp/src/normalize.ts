// Discord 抽出メッセージ・削除・観測メタをマルチ SNS 共通スキーマへ変換するモジュール

import {
  SCHEMA_VERSION,
  type DeliveryMode,
  type MessageEventType,
  type NormalizedActivityEvent,
  type NormalizedMessageDeleteEvent,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import type {
  DiscordCapturedActivity,
  DiscordCapturedMessage,
  DiscordMessageDeletion,
} from './extractor.js';

export const DISCORD_PLATFORM = 'discord' as const;
export const DISCORD_CDP_SOURCE = 'browser-cdp' as const;

export function buildDiscordConversationKey(channelId: string): string {
  return `${DISCORD_PLATFORM}:channel:${channelId}`;
}

/**
 * Discord 固有の抽出メッセージを共通の NormalizedMessageEvent へ変換する。
 */
export function toNormalizedMessageEvent(msg: DiscordCapturedMessage): NormalizedMessageEvent {
  let eventType: MessageEventType = 'history_message';
  let deliveryMode: DeliveryMode = 'backfill';

  if (msg.captureOrigin === 'referenced_stub') {
    deliveryMode = 'backfill';
    eventType = 'history_message';
  } else if (msg.eventType === 'REST_SEARCH' || msg.captureOrigin === 'rest_search') {
    deliveryMode = 'search';
    eventType = 'search_result';
  } else if (msg.source === 'WS') {
    deliveryMode = 'realtime';
    eventType = msg.eventType === 'MESSAGE_UPDATE' ? 'message_update' : 'message_create';
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    platform: DISCORD_PLATFORM,
    source: DISCORD_CDP_SOURCE,
    eventType,
    deliveryMode,
    conversationKey: buildDiscordConversationKey(msg.channelId),
    scope: msg.scope,
    guild: msg.guildId ? { id: msg.guildId, name: msg.guildName } : null,
    channel: {
      id: msg.channelId,
      name: msg.channelName,
      parentId: msg.parentChannelId,
    },
    message: {
      id: msg.id,
      authorId: msg.authorId,
      authorName: msg.authorName,
      authorIsBot: msg.authorIsBot,
      isSelf: msg.isSelf,
      mentionsSelf: msg.mentionsSelf,
      mentionedUserIds: [...msg.mentionedUserIds],
      ...(msg.mentionedUsers && msg.mentionedUsers.length > 0
        ? { mentionedUsers: msg.mentionedUsers.map((u) => ({ ...u })) }
        : {}),
      ...(msg.mentionedRoleIds.length > 0 ? { mentionedRoleIds: [...msg.mentionedRoleIds] } : {}),
      ...(msg.mentionsEveryone ? { mentionsEveryone: true } : {}),
      ...(Array.isArray(msg.authorRoleIds) ? { authorRoleIds: [...msg.authorRoleIds] } : {}),
      repliedToUserId: msg.repliedToUserId,
      content: msg.content,
      forwards: msg.forwards.map((f) => ({
        ...f,
        attachments: f.attachments.map((a) => ({ ...a })),
        embeds: f.embeds.map((e) => ({ ...e })),
      })),
      attachments: msg.attachments.map((a) => ({ ...a })),
      embedCount: msg.embedCount,
      ...(msg.embeds.length > 0 ? { embeds: msg.embeds.map((e) => ({ ...e })) } : {}),
      ...(msg.referenceType !== null ? { referenceType: msg.referenceType } : {}),
      ...(msg.replyTo ? { replyTo: { ...msg.replyTo } } : {}),
      ...(msg.partialUpdate ? { partialUpdate: true } : {}),
      presentFields: { ...msg.presentFields },
      timestamp: msg.timestamp,
      ...(msg.editedTimestamp ? { editedTimestamp: msg.editedTimestamp } : {}),
      ...(msg.captureOrigin ? { captureOrigin: msg.captureOrigin } : {}),
      capturedAt: msg.capturedAt,
      jumpUrl: msg.jumpUrl,
    },
  };
}

/**
 * Discord の MESSAGE_DELETE / MESSAGE_DELETE_BULK を共通の削除イベントへ変換する。
 */
export function toNormalizedMessageDeleteEvent(del: DiscordMessageDeletion): NormalizedMessageDeleteEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: DISCORD_PLATFORM,
    source: DISCORD_CDP_SOURCE,
    eventType: del.eventType === 'MESSAGE_DELETE_BULK' ? 'message_delete_bulk' : 'message_delete',
    conversationKey: buildDiscordConversationKey(del.channelId),
    channelId: del.channelId,
    guildId: del.guildId,
    messageIds: [...del.messageIds],
    deletedAt: del.deletedAt,
  };
}

/**
 * Discord の反応シグナル（MESSAGE_REACTION_ADD / THREAD_CREATE）を共通反応イベントへ変換する。
 */
export function toNormalizedActivityEvent(activity: DiscordCapturedActivity): NormalizedActivityEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: DISCORD_PLATFORM,
    source: DISCORD_CDP_SOURCE,
    activityType: activity.activityType,
    conversationKey: buildDiscordConversationKey(activity.channelId),
    channelId: activity.channelId,
    guildId: activity.guildId,
    targetMessageId: activity.targetMessageId,
    ...(activity.threadId ? { threadId: activity.threadId } : {}),
    actorId: activity.actorId,
    isSelf: activity.isSelf,
    ...(activity.emojiName ? { emojiName: activity.emojiName } : {}),
    occurredAt: activity.occurredAt,
  };
}
