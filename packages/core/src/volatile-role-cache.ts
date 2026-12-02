// 第三者メンバーの所属ロールを一時保持する RAM 限定 LRU + TTL 揮発キャッシュ
// プライバシー原則: SQLite・pending.json・ログへは一切永続化せず、プロセス終了時に完全消滅する。

export interface VolatileMemberRoleEntry {
  roleIds: readonly string[];
  isBot: boolean;
  updatedAtMs: number;
}

export interface VolatileMemberRoleCacheOptions {
  /** 最大エントリ数（LRU 上限、既定: 2,000） */
  maxEntries?: number;
  /** エントリ有効期限 ms（既定: 6 時間 = 21,600,000 ms） */
  ttlMs?: number;
  /** 時刻取得関数（テスト用 Clock 注入） */
  now?: () => number;
}

export const DEFAULT_VOLATILE_ROLE_CACHE_MAX_ENTRIES = 2_000;
export const DEFAULT_VOLATILE_ROLE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function makeCacheKey(platform: string, guildId: string, userId: string): string {
  return `${platform}:${guildId}:${userId}`;
}

export class VolatileMemberRoleCache {
  readonly maxEntries: number;
  readonly ttlMs: number;
  private readonly now: () => number;
  private readonly map = new Map<string, VolatileMemberRoleEntry>();

  constructor(opts: VolatileMemberRoleCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(opts.maxEntries ?? DEFAULT_VOLATILE_ROLE_CACHE_MAX_ENTRIES));
    this.ttlMs = Math.max(1, Math.floor(opts.ttlMs ?? DEFAULT_VOLATILE_ROLE_CACHE_TTL_MS));
    this.now = opts.now ?? (() => Date.now());
  }

  get size(): number {
    return this.map.size;
  }

  /**
   * メンバーのロール一覧をキャッシュへ登録・更新する（上限超過時は最古エントリを LRU 追い出し）。
   */
  set(
    platform: string,
    guildId: string,
    userId: string,
    roleIds: readonly string[],
    isBot: boolean,
  ): void {
    if (!platform || !guildId || !userId) return;
    const key = makeCacheKey(platform, guildId, userId);
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    const deduped = [...new Set(roleIds.filter((id) => typeof id === 'string' && id.length > 0 && id !== guildId))];
    this.map.set(key, {
      roleIds: deduped,
      isBot: Boolean(isBot),
      updatedAtMs: this.now(),
    });
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }

  /**
   * GUILD_MEMBER_UPDATE 向け: 既存エントリまたは上限内に余裕がある場合のみ更新し、
   * 大規模サーバーの未知メンバー更新でアクティブ発言者が追い出されるのを防ぐ。
   */
  updateIfPresentOrRoom(
    platform: string,
    guildId: string,
    userId: string,
    roleIds: readonly string[],
    isBot: boolean,
  ): void {
    if (!platform || !guildId || !userId) return;
    const key = makeCacheKey(platform, guildId, userId);
    if (this.map.has(key) || this.map.size < this.maxEntries) {
      this.set(platform, guildId, userId, roleIds, isBot);
    }
  }

  /**
   * 有効期限内のエントリを返す。TTL 超過時は削除して null を返す。
   */
  get(platform: string, guildId: string, userId: string): VolatileMemberRoleEntry | null {
    if (!platform || !guildId || !userId) return null;
    const key = makeCacheKey(platform, guildId, userId);
    const entry = this.map.get(key);
    if (!entry) return null;

    if (this.now() - entry.updatedAtMs > this.ttlMs) {
      this.map.delete(key);
      return null;
    }

    // LRU 参照更新
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  clear(): void {
    this.map.clear();
  }
}
