// メッセージ本文中の Discord メンション（<@userId> / <@!userId> / <@&roleId>）を
// 安全に表示名・ロール名・自己メンション標識へ展開する純粋ヘルパー（Node 非依存）。

import { safeTruncate } from './sanitize.js';
import type {
  MentionedUserRef,
  ResolvedMentions,
  ResolvedRoleMention,
  ResolvedUserMention,
} from './schema.js';

const USER_MENTION_PATTERN = /<@!?(\d+)>/g;
const ROLE_MENTION_PATTERN = /<@&(\d+)>/g;

export interface UserDirectoryEntry {
  displayName: string;
  isSelf?: boolean;
}

export interface ResolveMentionsOptions {
  content: string;
  mentionedUserIds?: readonly string[];
  mentionedRoleIds?: readonly string[];
  inlineUsers?: readonly MentionedUserRef[];
  userDirectory?: ReadonlyMap<string, UserDirectoryEntry>;
  roleDirectory?: ReadonlyMap<string, string>;
  selfUserIds?: ReadonlySet<string>;
  maxResolvedLength?: number;
}

export interface ResolveMentionsOutput {
  resolvedContent: string;
  resolvedMentions?: ResolvedMentions;
}

/**
 * プレースホルダ名（`(不明な送信者)` や `user:<id>`）を除外し、実在の表示名かどうかを判定する。
 */
export function isResolvableDisplayName(displayName: string | null | undefined, userId?: string | null): boolean {
  if (typeof displayName !== 'string') return false;
  const trimmed = displayName.trim();
  if (!trimmed || trimmed === '(不明な送信者)') return false;
  if (userId && trimmed === `user:${userId}`) return false;
  return true;
}

/**
 * テキスト中から <@userId> / <@!userId> および <@&roleId> の数値 ID を抽出する。
 */
export function extractMentionIdsFromText(text: string): { userIds: string[]; roleIds: string[] } {
  const userIds: string[] = [];
  const roleIds: string[] = [];
  if (!text) return { userIds, roleIds };

  const seenUsers = new Set<string>();
  const uPattern = new RegExp(USER_MENTION_PATTERN.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = uPattern.exec(text)) !== null) {
    const id = m[1];
    if (id && !seenUsers.has(id)) {
      seenUsers.add(id);
      userIds.push(id);
    }
  }

  const seenRoles = new Set<string>();
  const rPattern = new RegExp(ROLE_MENTION_PATTERN.source, 'g');
  while ((m = rPattern.exec(text)) !== null) {
    const id = m[1];
    if (id && !seenRoles.has(id)) {
      seenRoles.add(id);
      roleIds.push(id);
    }
  }

  return { userIds, roleIds };
}

/**
 * 原文 `content` を変更せずに、メンション展開済みテキスト `resolvedContent` と
 * 参照メンション対応表 `resolvedMentions` を生成する。
 */
export function resolveMentionsInText(opts: ResolveMentionsOptions): ResolveMentionsOutput {
  const content = typeof opts.content === 'string' ? opts.content : '';
  const { userIds: textUserIds, roleIds: textRoleIds } = extractMentionIdsFromText(content);

  // ユーザー表示名・自己判定の解決マップを構築（ディレクトリ優先、不足分を inlineUsers で補完）
  const nameMap = new Map<string, string>();
  const selfSet = new Set<string>(opts.selfUserIds ?? []);

  if (opts.userDirectory) {
    for (const [uid, entry] of opts.userDirectory.entries()) {
      if (isResolvableDisplayName(entry.displayName, uid)) {
        nameMap.set(uid, entry.displayName);
      }
      if (entry.isSelf) {
        selfSet.add(uid);
      }
    }
  }

  if (opts.inlineUsers) {
    for (const u of opts.inlineUsers) {
      if (!nameMap.has(u.id) && isResolvableDisplayName(u.displayName, u.id)) {
        nameMap.set(u.id, u.displayName);
      }
    }
  }

  const orderedUserIds: string[] = [];
  const seenUsers = new Set<string>();
  for (const id of textUserIds) {
    if (!seenUsers.has(id)) {
      seenUsers.add(id);
      orderedUserIds.push(id);
    }
  }
  for (const id of opts.mentionedUserIds ?? []) {
    if (id && !seenUsers.has(id)) {
      seenUsers.add(id);
      orderedUserIds.push(id);
    }
  }

  const orderedRoleIds: string[] = [];
  const seenRoles = new Set<string>();
  for (const id of textRoleIds) {
    if (!seenRoles.has(id)) {
      seenRoles.add(id);
      orderedRoleIds.push(id);
    }
  }
  for (const id of opts.mentionedRoleIds ?? []) {
    if (id && !seenRoles.has(id)) {
      seenRoles.add(id);
      orderedRoleIds.push(id);
    }
  }

  let resolvedContent = content.replace(USER_MENTION_PATTERN, (fullMatch, uid: string) => {
    const displayName = nameMap.get(uid) ?? null;
    const isSelf = selfSet.has(uid);
    if (displayName) {
      return isSelf ? `@${displayName} (自分)` : `@${displayName}`;
    }
    if (isSelf) {
      return '@自分';
    }
    return fullMatch;
  });

  resolvedContent = resolvedContent.replace(ROLE_MENTION_PATTERN, (fullMatch, rid: string) => {
    const roleName = opts.roleDirectory?.get(rid) ?? null;
    if (roleName) {
      return `@${roleName}`;
    }
    return fullMatch;
  });

  if (typeof opts.maxResolvedLength === 'number' && opts.maxResolvedLength > 0) {
    resolvedContent = safeTruncate(resolvedContent, opts.maxResolvedLength);
  }

  const users: ResolvedUserMention[] = orderedUserIds.map((id) => ({
    id,
    displayName: nameMap.get(id) ?? null,
    isSelf: selfSet.has(id),
  }));

  const roles: ResolvedRoleMention[] = orderedRoleIds.map((id) => ({
    id,
    name: opts.roleDirectory?.get(id) ?? null,
  }));

  const resolvedMentions: ResolvedMentions | undefined =
    users.length > 0 || roles.length > 0 ? { users, roles } : undefined;

  return {
    resolvedContent,
    ...(resolvedMentions ? { resolvedMentions } : {}),
  };
}
