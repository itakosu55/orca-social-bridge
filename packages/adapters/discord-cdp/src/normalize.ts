// Discord 抽出メッセージをマルチ SNS 共通スキーマ（NormalizedMessageEvent）へ変換するモジュール

import {
  SCHEMA_VERSION,
  type DeliveryMode,
  type MessageEventType,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import type { DiscordCapturedMessage } from './extractor.js';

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

  if (msg.source === 'WS') {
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
      repliedToUserId: msg.repliedToUserId,
      content: msg.content,
      forwards: msg.forwards.map((f) => ({
        ...f,
        attachments: f.attachments.map((a) => ({ ...a })),
        embeds: f.embeds.map((e) => ({ ...e })),
      })),
      attachments: msg.attachments.map((a) => ({ ...a })),
      embedCount: msg.embedCount,
      timestamp: msg.timestamp,
      capturedAt: msg.capturedAt,
      jumpUrl: msg.jumpUrl,
    },
  };
}
