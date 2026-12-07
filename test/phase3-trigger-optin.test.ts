import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants as zlibConstants, createDeflate } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiscordJumpUrl,
  createSafeLogger,
  evaluateMessageEvent,
  JsonFilePendingStore,
  MemoryPendingStore,
  mergeFilterConfig,
  parseFiltersJson,
  PendingTracker,
  resolveDelayMs,
  SCHEMA_VERSION,
  SqliteHistoryStore,
  timestampMsToSnowflake,
  type Clock,
  type NormalizedMessageEvent,
  type OrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  extractFromGatewayPayload,
  PassiveCdpSession,
} from '@orca-social-bridge/adapter-discord-cdp';
import { createSqliteDataProvider, McpHistoryServer } from '@orca-social-bridge/orca-sink';
import {
  ConfigError,
  createBridgeServer,
  loadBridgeConfig,
  runSpacesCli,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { at: number; cb: () => void }>();

  constructor(startMs = 1_700_000_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.currentMs + Math.max(0, ms), cb });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestAt = Infinity;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.at <= target && entry.at < earliestAt) {
          earliestAt = entry.at;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = entry.at;
      entry.cb();
    }
    this.currentMs = target;
  }

  /** PC スリープ復帰を模擬し、途中タイマーを刻まずに時刻を一気にジャンプさせて超過済みタイマーを発火する */
  jumpTime(ms: number): void {
    this.currentMs += ms;
    const due = [...this.timers.entries()].filter(([, e]) => e.at <= this.currentMs);
    for (const [id, entry] of due) {
      this.timers.delete(id);
      entry.cb();
    }
  }
}

function makeEvent(
  overrides: Partial<Omit<NormalizedMessageEvent, 'message'>> & {
    message?: Partial<NormalizedMessageEvent['message']>;
  } = {},
): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: overrides.platform ?? 'discord',
    source: overrides.source ?? 'browser-cdp',
    eventType: overrides.eventType ?? 'message_create',
    deliveryMode: overrides.deliveryMode ?? 'realtime',
    conversationKey: overrides.conversationKey ?? 'discord:channel:ch-1',
    scope: overrides.scope ?? 'guild',
    guild: overrides.guild !== undefined ? overrides.guild : { id: 'g-1', name: '開発サーバー' },
    channel: overrides.channel ?? { id: 'ch-1', name: 'general', parentId: null },
    message: {
      id: '1310000000000000001',
      authorId: 'u-other',
      authorName: 'Alice',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content: 'こんにちは',
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: '2026-11-26T00:00:00.000Z',
      capturedAt: '2026-11-26T00:00:00.100Z',
      jumpUrl: 'https://discord.com/channels/g-1/ch-1/1310000000000000001',
      ...overrides.message,
    },
  };
}

function createZlibStreamProducer() {
  const deflate = createDeflate();
  const chunks: Buffer[] = [];
  deflate.on('data', (c: Buffer) => chunks.push(c));
  return {
    async pushJson(obj: unknown): Promise<Buffer> {
      chunks.length = 0;
      await new Promise<void>((res, rej) => {
        deflate.write(JSON.stringify(obj), (err) => {
          if (err) return rej(err);
          deflate.flush(zlibConstants.Z_SYNC_FLUSH, () => res());
        });
      });
      return Buffer.concat(chunks);
    },
    close() {
      deflate.end();
    },
  };
}

describe('Phase 3: フィルタ（オプトイン・除外・Group DM・Bot例外・JSON設定マージ）', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('既定でサーバーメンションはオプトイン（通知なし）、allowedGuildIds / allowedChannels / 除外ルールが正確に機能すること', () => {
    const dm = makeEvent({ scope: 'dm', guild: null, channel: { id: 'dm-1', name: null } });
    expect(evaluateMessageEvent(dm)).toMatchObject({ action: 'forward', reason: 'dm' });

    const g1Mention = makeEvent({ guild: { id: 'g-1', name: '許可サーバー' }, message: { mentionsSelf: true } });
    const g2Mention = makeEvent({
      guild: { id: 'g-2', name: '大規模OSS' },
      channel: { id: 'ch-2', name: 'general' },
      message: { mentionsSelf: true },
    });

    // 既定は allowedGuildIds=[] のためサーバーメンションは store_only
    expect(evaluateMessageEvent(g1Mention)).toMatchObject({ action: 'store_only', reason: null });

    // g-1 をオプトインすると g-1 のみ forward、g-2 は store_only
    expect(evaluateMessageEvent(g1Mention, { allowedGuildIds: ['g-1'] })).toMatchObject({
      action: 'forward',
      reason: 'mention',
    });
    expect(evaluateMessageEvent(g2Mention, { allowedGuildIds: ['g-1'] })).toMatchObject({
      action: 'store_only',
      reason: null,
    });

    // g-2 がオプトイン外でも allowedChannelIds 指定チャンネルは forward
    expect(
      evaluateMessageEvent(g2Mention, { allowedGuildIds: ['g-1'], allowedChannelIds: ['ch-2'] }),
    ).toMatchObject({ action: 'forward', reason: 'allowed_channel' });

    // 除外リストは常に許可より優先
    expect(
      evaluateMessageEvent(g1Mention, {
        allowedGuildIds: ['g-1'],
        excludeGuildIds: ['g-1'],
      }),
    ).toMatchObject({ action: 'store_only' });
    expect(
      evaluateMessageEvent(g1Mention, {
        allowedGuildIds: ['g-1'],
        excludeChannelIds: ['ch-1'],
      }),
    ).toMatchObject({ action: 'store_only' });
    expect(
      evaluateMessageEvent(dm, {
        excludeAuthorIds: ['u-other'],
      }),
    ).toMatchObject({ action: 'store_only' });
  });

  it('Bot 発言は既定除外、allowedBotAuthorIds のみ例外許可、Group DM は includeGroupDms で切替できること', () => {
    const botDm = makeEvent({ scope: 'dm', guild: null, message: { authorId: 'bot-ci', authorIsBot: true } });
    const botMention = makeEvent({
      guild: { id: 'g-1', name: '許可' },
      message: { authorId: 'bot-ci', authorIsBot: true, mentionsSelf: true },
    });

    expect(evaluateMessageEvent(botDm)).toMatchObject({ action: 'store_only' });
    expect(evaluateMessageEvent(botMention, { allowedGuildIds: ['g-1'] })).toMatchObject({ action: 'store_only' });
    expect(evaluateMessageEvent(botDm, { allowedBotAuthorIds: ['bot-ci'] })).toMatchObject({
      action: 'forward',
      reason: 'dm',
    });
    expect(evaluateMessageEvent(botDm, { ignoreBots: false })).toMatchObject({ action: 'forward', reason: 'dm' });

    const groupDm = makeEvent({ scope: 'group', guild: null, channel: { id: 'gdm-1', name: 'プロジェクトDM' } });
    expect(evaluateMessageEvent(groupDm)).toMatchObject({ action: 'forward', reason: 'dm' });
    expect(evaluateMessageEvent(groupDm, { includeGroupDms: false })).toMatchObject({ action: 'store_only' });
    expect(buildDiscordJumpUrl({ scope: 'group', channelId: 'gdm-1', messageId: 'm1' })).toBe(
      'https://discord.com/channels/@me/gdm-1/m1',
    );
  });

  it('filters.local.json の { id, label } / 文字列混在パース・優先順位・待機時間オーバーライドが正しく動作すること', () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p3-cfg-'));
    tempDirs.push(dir);

    const filtersPath = join(dir, 'filters.local.json');
    writeFileSync(
      filtersPath,
      JSON.stringify({
        version: 1,
        dm: { enabled: true, includeGroupDms: false, excludeChannelIds: ['dm-mute'] },
        mentions: {
          enabled: true,
          guildMode: 'allowlist',
          allowedGuilds: [{ id: 'g-json-1', label: '社内' }, 'g-json-2'],
        },
        allowedChannels: [{ id: 'ch-vip', label: '#vip' }],
        exclude: { authorIds: ['noisy-user'] },
        bots: { ignore: true, allowAuthorIds: ['bot-alert'] },
        timing: {
          unrepliedDelayMs: 1_800_000,
          maxWaitMs: 0,
          pendingMaxAgeMs: 86_400_000,
          startupGraceMs: 15_000,
          reactionCancelScope: 'up_to_message',
          overrides: {
            byReason: { dm: 900_000 },
            byGuildId: { 'g-json-1': 600_000 },
            byChannelId: { 'ch-vip': 60_000 },
          },
        },
      }),
      'utf8',
    );

    const parsed = parseFiltersJson(readFileSync(filtersPath, 'utf8'));
    expect(parsed.filter.allowedGuildIds).toEqual(['g-json-1', 'g-json-2']);
    expect(parsed.filter.includeGroupDms).toBe(false);
    expect(parsed.filter.allowedBotAuthorIds).toEqual(['bot-alert']);

    const merged = mergeFilterConfig(parsed.filter, { allowedGuildIds: ['g-env-override'] });
    expect(merged.allowedGuildIds).toEqual(['g-env-override']);

    // resolveDelayMs 優先順位: channelId > guildId > reason > default
    expect(
      resolveDelayMs(
        makeEvent({ guild: { id: 'g-json-1', name: null }, channel: { id: 'ch-vip', name: null } }),
        'dm',
        { unrepliedDelayMs: 1_800_000, overrides: parsed.timing.overrides },
      ),
    ).toBe(60_000);
    expect(
      resolveDelayMs(
        makeEvent({ guild: { id: 'g-json-1', name: null }, channel: { id: 'ch-normal', name: null } }),
        'dm',
        { unrepliedDelayMs: 1_800_000, overrides: parsed.timing.overrides },
      ),
    ).toBe(600_000);
    expect(
      resolveDelayMs(makeEvent({ guild: null, channel: { id: 'dm-9', name: null } }), 'dm', {
        unrepliedDelayMs: 1_800_000,
        overrides: parsed.timing.overrides,
      }),
    ).toBe(900_000);

    // loadBridgeConfig: filters.local.json + .env 上書き + 存在しない FILTERS_FILE で ConfigError
    const cfg = loadBridgeConfig(
      { BRIDGE_TOKEN: 'tok', UNREPLIED_DELAY_MS: '120000' },
      { cwd: dir, envFile: '__none__.env', filtersFile: filtersPath },
    );
    expect(cfg.filter.allowedGuildIds).toEqual(['g-json-1', 'g-json-2']);
    expect(cfg.unrepliedDelayMs).toBe(120_000);
    expect(cfg.usedLegacyDebounce).toBe(false);

    expect(() =>
      loadBridgeConfig({ BRIDGE_TOKEN: 'tok', FILTERS_FILE: join(dir, 'missing.json') }, { cwd: dir }),
    ).toThrow(ConfigError);
  });
});

describe('Phase 3: PendingTracker（30分 Sliding Window・部分反応・v1移行・再起動/スリープ耐性）', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('30分（1,800,000ms）Sliding Window で連投時に最後のメッセージから30分へスライドし1回発火すること', async () => {
    const clock = new FakeClock();
    const dispatched: Array<{ ids: string[]; waitedMs: number }> = [];

    const tracker = new PendingTracker({
      unrepliedDelayMs: 1_800_000,
      maxWaitMs: 0,
      clock,
      onDue: ({ group, waitedMs }) => {
        dispatched.push({ ids: group.messages.map((m) => m.message.id), waitedMs });
      },
    });
    tracker.start();

    tracker.enqueue(
      makeEvent({ conversationKey: 'discord:channel:dm-30', scope: 'dm', guild: null, message: { id: 'm1' } }),
      'dm',
    );
    clock.advance(20 * 60_000); // +20分
    expect(dispatched).toHaveLength(0);

    // 20分後に2通目 → 残り+30分（通算50分）へスライド
    tracker.enqueue(
      makeEvent({ conversationKey: 'discord:channel:dm-30', scope: 'dm', guild: null, message: { id: 'm2' } }),
      'dm',
    );
    clock.advance(29 * 60_000 + 59_000); // +29分59秒（通算49分59秒）
    await tracker.whenIdle();
    expect(dispatched).toHaveLength(0);

    clock.advance(1000); // 通算50分到達
    await tracker.whenIdle();
    expect(dispatched).toEqual([{ ids: ['m1', 'm2'], waitedMs: 50 * 60_000 }]);
    tracker.stop();
  });

  it('複数保留 [m1, m2] への部分リアクションで up_to_message と message_only が仕様通りに動作すること', async () => {
    // 1) up_to_message: m2 リアクションで m1,m2 両方消滅、m1 リアクションでは m2 のみ残る
    const clock1 = new FakeClock();
    const sent1: string[][] = [];
    const t1 = new PendingTracker({
      unrepliedDelayMs: 1_800_000,
      reactionCancelScope: 'up_to_message',
      clock: clock1,
      onDue: ({ group }) => {
        sent1.push(group.messages.map((m) => m.message.id));
      },
    });
    t1.start();
    const m1 = makeEvent({
      conversationKey: 'discord:channel:ch-react',
      message: { id: '1310000000000000101', timestamp: '2026-11-26T00:00:00.000Z' },
    });
    const m2 = makeEvent({
      conversationKey: 'discord:channel:ch-react',
      message: { id: '1310000000000000102', timestamp: '2026-11-26T00:05:00.000Z' },
    });
    t1.enqueue(m1, 'mention');
    t1.enqueue(m2, 'mention');
    // m2 へリアクション → m1, m2 両方キャンセル
    expect(t1.cancelByActivity({ conversationKey: 'discord:channel:ch-react', targetMessageId: '1310000000000000102' })).toBe(2);
    expect(t1.pendingCount()).toBe(0);

    // 別会話で m1 のみリアクション → m2 だけ残って発火
    t1.enqueue(
      makeEvent({ conversationKey: 'discord:channel:ch-react-2', message: { id: '1310000000000000201' } }),
      'mention',
    );
    t1.enqueue(
      makeEvent({ conversationKey: 'discord:channel:ch-react-2', message: { id: '1310000000000000202' } }),
      'mention',
    );
    // 無関係なメッセージ ID へのリアクションは無視
    expect(
      t1.cancelByActivity({ conversationKey: 'discord:channel:ch-react-2', targetMessageId: '1310000000000000999' }),
    ).toBe(0);
    expect(
      t1.cancelByActivity({ conversationKey: 'discord:channel:ch-react-2', targetMessageId: '1310000000000000201' }),
    ).toBe(1);
    clock1.advance(1_800_000);
    await t1.whenIdle();
    expect(sent1).toEqual([['1310000000000000202']]);
    t1.stop();

    // 2) message_only: m2 リアクションでも m1 が残る
    const clock2 = new FakeClock();
    const sent2: string[][] = [];
    const t2 = new PendingTracker({
      unrepliedDelayMs: 1_800_000,
      reactionCancelScope: 'message_only',
      clock: clock2,
      onDue: ({ group }) => {
        sent2.push(group.messages.map((m) => m.message.id));
      },
    });
    t2.start();
    t2.enqueue(m1, 'mention');
    t2.enqueue(m2, 'mention');
    expect(t2.cancelByActivity({ conversationKey: 'discord:channel:ch-react', targetMessageId: '1310000000000000102' })).toBe(1);
    clock2.advance(1_800_000);
    await t2.whenIdle();
    expect(sent2).toEqual([['1310000000000000101']]);
    t2.stop();
  });

  it('v1 pending.json 自動移行・startupGraceMs・pendingMaxAgeMs(24h)・PC スリープ復帰猶予が機能すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p3-pend-'));
    tempDirs.push(dir);
    const pendingFile = join(dir, 'pending.json');
    const baseMs = 1_700_000_000_000;

    // v1 形式ファイル（超過済み + 24時間超の古いアイテム + sending中だったアイテム）を用意
    writeFileSync(
      pendingFile,
      JSON.stringify({
        version: 1,
        pending: [
          {
            conversationKey: 'discord:channel:dm-overdue',
            platform: 'discord',
            source: 'browser-cdp',
            scope: 'dm',
            reason: 'dm',
            guild: null,
            channel: { id: 'dm-overdue', name: null, parentId: null },
            firstSeenAt: baseMs - 600_000,
            lastSeenAt: baseMs - 600_000,
            deadline: baseMs - 10_000, // 超過済み
            maxDeadline: baseMs + 100_000,
            messages: [makeEvent({ conversationKey: 'discord:channel:dm-overdue', scope: 'dm', guild: null })],
          },
          {
            conversationKey: 'discord:channel:dm-stale',
            platform: 'discord',
            source: 'browser-cdp',
            scope: 'dm',
            reason: 'dm',
            guild: null,
            channel: { id: 'dm-stale', name: null, parentId: null },
            firstSeenAt: baseMs - 90_000_000,
            lastSeenAt: baseMs - 90_000_000, // 25時間前 → 24h超過で破棄
            deadline: baseMs - 80_000_000,
            maxDeadline: baseMs - 70_000_000,
            messages: [makeEvent({ conversationKey: 'discord:channel:dm-stale', scope: 'dm', guild: null, message: { id: 'stale-1' } })],
          },
        ],
        sending: [
          {
            conversationKey: 'discord:channel:dm-crash',
            platform: 'discord',
            source: 'browser-cdp',
            scope: 'dm',
            reason: 'dm',
            guild: null,
            channel: { id: 'dm-crash', name: null, parentId: null },
            firstSeenAt: baseMs - 120_000,
            lastSeenAt: baseMs - 120_000,
            deadline: baseMs - 5_000,
            maxDeadline: baseMs + 10_000,
            messages: [makeEvent({ conversationKey: 'discord:channel:dm-crash', scope: 'dm', guild: null, message: { id: 'crash-1' } })],
          },
        ],
      }),
      'utf8',
    );

    const clock = new FakeClock(baseMs);
    const dispatched: Array<{ key: string; restored?: boolean }> = [];
    const beforeDispatchCalls: string[] = [];

    const tracker = new PendingTracker({
      unrepliedDelayMs: 1_800_000,
      pendingMaxAgeMs: 86_400_000,
      startupGraceMs: 15_000,
      sleepJumpThresholdMs: 60_000,
      store: new JsonFilePendingStore(pendingFile),
      clock,
      beforeDispatch: (g) => {
        beforeDispatchCalls.push(g.conversationKey);
        return g;
      },
      onDue: ({ group }) => {
        dispatched.push({ key: group.conversationKey, restored: group.restoredAfterRestart });
      },
    });
    tracker.start();

    // 起動直後は即発火せず startupGraceMs (15s) 待機、stale は破棄済み
    await tracker.whenIdle();
    expect(dispatched).toHaveLength(0);
    expect(tracker.getStats().expiredStale).toBe(1);

    clock.advance(15_000);
    await tracker.whenIdle();
    expect(beforeDispatchCalls.sort()).toEqual(['discord:channel:dm-crash', 'discord:channel:dm-overdue']);
    expect(dispatched).toHaveLength(2);
    expect(dispatched.every((d) => d.restored === true)).toBe(true);

    // PC スリープ復帰（2時間一気に時刻ジャンプ）でも即発火せず 15s 猶予が入ること
    tracker.enqueue(
      makeEvent({ conversationKey: 'discord:channel:dm-sleep', scope: 'dm', guild: null, message: { id: 'sleep-1' } }),
      'dm',
    );
    clock.jumpTime(2 * 60 * 60_000);
    await tracker.whenIdle();
    expect(dispatched).toHaveLength(2); // スリープ復帰直後はまだ発火しない
    expect(tracker.getStats().sleepJumpsDetected).toBeGreaterThanOrEqual(1);

    clock.advance(15_000);
    await tracker.whenIdle();
    expect(dispatched).toHaveLength(3);
    expect(dispatched[2]).toEqual({ key: 'discord:channel:dm-sleep', restored: true });

    const persisted = JSON.parse(readFileSync(pendingFile, 'utf8')) as { version: number };
    expect(persisted.version).toBe(2);
    tracker.stop();
  });
});

describe('Phase 3: Discord CDP 抽出（MESSAGE_REACTION_ADD / THREAD_CREATE / Group DM）', () => {
  it('MESSAGE_REACTION_ADD と THREAD_CREATE(newly_created=true/false) と Group DM(type=3) を安全に抽出すること', async () => {
    // 1) extractor 直接テスト: member PII 非混入 & newly_created=false 除外
    const reactSelf = extractFromGatewayPayload(
      {
        op: 0,
        t: 'MESSAGE_REACTION_ADD',
        s: 10,
        d: {
          user_id: 'me-1',
          channel_id: 'ch-10',
          message_id: 'm-10',
          guild_id: 'g-10',
          member: { user: { id: 'me-1', email: 'SECRET_EMAIL' }, nick: 'SECRET_NICK' },
          emoji: { id: null, name: '👍' },
        },
      },
      { selfUserId: 'me-1', capturedAt: '2026-11-26T00:00:00.000Z' },
    );
    expect(reactSelf.activities).toEqual([
      {
        activityType: 'reaction_add',
        channelId: 'ch-10',
        guildId: 'g-10',
        targetMessageId: 'm-10',
        threadId: null,
        actorId: 'me-1',
        isSelf: true,
        emojiName: '👍',
        occurredAt: '2026-11-26T00:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(reactSelf)).not.toContain('SECRET_EMAIL');
    expect(JSON.stringify(reactSelf)).not.toContain('SECRET_NICK');

    const threadNew = extractFromGatewayPayload(
      {
        op: 0,
        t: 'THREAD_CREATE',
        s: 11,
        d: {
          id: 'm-starter-1',
          type: 11,
          guild_id: 'g-10',
          parent_id: 'ch-10',
          owner_id: 'me-1',
          name: '見積確認',
          newly_created: true,
          thread_metadata: { create_timestamp: '2026-11-26T00:01:00.000Z' },
        },
      },
      { selfUserId: 'me-1' },
    );
    expect(threadNew.activities).toEqual([
      {
        activityType: 'thread_create',
        channelId: 'ch-10',
        guildId: 'g-10',
        targetMessageId: 'm-starter-1',
        threadId: 'm-starter-1',
        actorId: 'me-1',
        isSelf: true,
        emojiName: null,
        occurredAt: '2026-11-26T00:01:00.000Z',
      },
    ]);

    // 既存スレッド同期（newly_created 未指定 / false）では activities を生成しない！
    const threadSync = extractFromGatewayPayload(
      {
        op: 0,
        t: 'THREAD_CREATE',
        s: 12,
        d: {
          id: 'm-existing-thread',
          type: 11,
          guild_id: 'g-10',
          parent_id: 'ch-10',
          owner_id: 'me-1',
          name: '既存スレッド同期',
          newly_created: false,
        },
      },
      { selfUserId: 'me-1' },
    );
    expect(threadSync.activities).toHaveLength(0);
    expect(threadSync.channels).toHaveLength(1);

    // 2) PassiveCdpSession: 他人リアクション遮断 + Group DM (type=3) → scope: 'group'
    const producer = createZlibStreamProducer();
    const batches: Array<Record<string, unknown>> = [];
    const session = new PassiveCdpSession({
      getResponseBody: async () => ({ body: '[]' }),
      onIngestBatch: (b) => batches.push(b as Record<string, unknown>),
      now: () => '2026-11-26T00:02:00.000Z',
    });
    session.setStatus('attached', { tab: { id: 1, title: 'Discord', url: 'https://discord.com/channels/@me' } });
    await session.handleCdpEvent(1, 'Network.webSocketCreated', {
      requestId: 'ws-p3',
      url: 'wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream',
    });

    for (const frame of [
      {
        op: 0,
        t: 'READY',
        s: 1,
        d: {
          user: { id: 'me-1' },
          guilds: [],
          private_channels: [{ id: 'gdm-3', type: 3, name: 'チーム連絡' }],
        },
      },
      {
        op: 0,
        t: 'MESSAGE_CREATE',
        s: 2,
        d: {
          id: 'm-gdm-1',
          channel_id: 'gdm-3',
          author: { id: 'u-bob', username: 'bob' },
          content: 'グループDM連絡です',
          timestamp: '2026-11-26T00:02:00.000Z',
        },
      },
      // 他人のリアクション → selfUserId 確定済みのためバッチに出力されない
      {
        op: 0,
        t: 'MESSAGE_REACTION_ADD',
        s: 3,
        d: { user_id: 'u-other', channel_id: 'gdm-3', message_id: 'm-gdm-1', emoji: { name: '👀' } },
      },
      // 自分のリアクション → 出力される
      {
        op: 0,
        t: 'MESSAGE_REACTION_ADD',
        s: 4,
        d: { user_id: 'me-1', channel_id: 'gdm-3', message_id: 'm-gdm-1', emoji: { name: '👍' } },
      },
    ]) {
      const buf = await producer.pushJson(frame);
      await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
        requestId: 'ws-p3',
        response: { opcode: 2, payloadData: buf.toString('base64') },
      });
    }

    const msgEv = batches
      .flatMap((b) => (b.events as NormalizedMessageEvent[]) ?? [])
      .find((e) => e.message.id === 'm-gdm-1');
    expect(msgEv?.scope).toBe('group');
    expect(msgEv?.message.jumpUrl).toBe('https://discord.com/channels/@me/gdm-3/m-gdm-1');

    const acts = batches.flatMap((b) => (b.activities as Array<{ actorId: string }>) ?? []);
    expect(acts).toHaveLength(1);
    expect(acts[0]?.actorId).toBe('me-1');
    producer.close();
  });
});

describe('Phase 3: bridge-daemon + SQLite + MCP + CLI 結合テスト', () => {
  const handles: BridgeServerHandle[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (handles.length > 0) {
      await handles.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('オプトイン外メンション保存・スレッド内自分返信連動・REST backfillキャンセル・非自己反応破棄・/v1/spaces & /v1/pending・timingメタを検証すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p3-int-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');
    const token = 'p3-int-secret-token-001';
    const logs: string[] = [];
    const receivedWebhooks: OrcaWebhookPayload[] = [];

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        ORCA_WEBHOOK_URL: 'http://127.0.0.1:9999/hook-secret',
        DRY_RUN: '1',
        ALLOWED_GUILD_IDS: 'g-optin',
        SELF_USER_IDS: 'owner-1',
        UNREPLIED_DELAY_MS: '120',
        UNREPLIED_MAX_WAIT_MS: '0',
        PENDING_FILE: pendingFile,
        DB_FILE: dbFile,
      },
      { envFile: '__nonexistent__.env' },
    );

    const bridge = createBridgeServer({
      config,
      logger: createSafeLogger([token], (line) => logs.push(line)),
      onWebhookPayload: (p) => receivedWebhooks.push(p),
    });
    handles.push(bridge);
    const { url } = await bridge.start();

    const baseMs = Date.parse('2026-11-26T01:00:00.000Z');
    const idOptOut = timestampMsToSnowflake(baseMs + 1000);
    const idStarter = timestampMsToSnowflake(baseMs + 2000);
    const idThreadReply = timestampMsToSnowflake(baseMs + 3000);
    const idDmBackfillOld = timestampMsToSnowflake(baseMs + 4000);
    const idDmBackfillSelf = timestampMsToSnowflake(baseMs + 5000);
    const idDmBackfillNewer = timestampMsToSnowflake(baseMs + 6000);

    // 1) オプトイン外サーバーのメンション（DB 保存のみ・Webhook 不発）＋ 親チャンネルの起点メンション ＋ スレッド内自分返信（親連動キャンセル）
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        directory: {
          platform: 'discord',
          source: 'browser-cdp',
          spaces: [
            { id: 'g-optin', name: '社内サーバー' },
            { id: 'g-optout', name: '雑談OSS' },
          ],
          channels: [
            { id: 'ch-optin', guildId: 'g-optin', scope: 'guild', name: 'dev', parentId: null },
            { id: idStarter, guildId: 'g-optin', scope: 'guild', name: '質問スレッド', parentId: 'ch-optin' },
            { id: 'ch-optout', guildId: 'g-optout', scope: 'guild', name: 'general', parentId: null },
          ],
        },
        events: [
          makeEvent({
            conversationKey: 'discord:channel:ch-optout',
            guild: { id: 'g-optout', name: '雑談OSS' },
            channel: { id: 'ch-optout', name: 'general', parentId: null },
            message: { id: idOptOut, content: 'オプトイン外サーバーのメンション記録テスト', mentionsSelf: true },
          }),
          makeEvent({
            conversationKey: 'discord:channel:ch-optin',
            guild: { id: 'g-optin', name: '社内サーバー' },
            channel: { id: 'ch-optin', name: 'dev', parentId: null },
            message: { id: idStarter, content: 'スレッドで対応してほしい相談です', mentionsSelf: true },
          }),
        ],
      }),
    });

    // 非自己の反応イベント → DB 保存もログ出力もされず破棄
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        activities: [
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            source: 'browser-cdp',
            activityType: 'reaction_add',
            conversationKey: 'discord:channel:ch-optin',
            channelId: 'ch-optin',
            guildId: 'g-optin',
            targetMessageId: idStarter,
            actorId: 'other-user-999',
            isSelf: false,
            emojiName: '👀',
            occurredAt: '2026-11-26T01:00:02.500Z',
          },
        ],
      }),
    });
    expect(bridge.store.hasOwnerActivityForMessage('discord', 'discord:channel:ch-optin', idStarter)).toBe(false);

    // スレッド内でオーナーが返信 → 親チャンネルの起点メッセージ保留が連動キャンセル
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        makeEvent({
          conversationKey: `discord:channel:${idStarter}`,
          guild: { id: 'g-optin', name: '社内サーバー' },
          channel: { id: idStarter, name: '質問スレッド', parentId: 'ch-optin' },
          message: { id: idThreadReply, authorId: 'owner-1', isSelf: true, content: 'スレッドで確認しました！' },
        }),
      ),
    });

    // 2) REST backfill 自分返信キャンセル（古い保留は消し、自分返信より新しい保留は残す）
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        events: [
          makeEvent({
            conversationKey: 'discord:channel:dm-bf',
            scope: 'dm',
            guild: null,
            channel: { id: 'dm-bf', name: null, parentId: null },
            message: { id: idDmBackfillOld, content: 'スマホ返信前の質問' },
          }),
          makeEvent({
            conversationKey: 'discord:channel:dm-bf',
            scope: 'dm',
            guild: null,
            channel: { id: 'dm-bf', name: null, parentId: null },
            message: { id: idDmBackfillNewer, content: 'スマホ返信後の追加質問' },
          }),
        ],
      }),
    });
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        makeEvent({
          conversationKey: 'discord:channel:dm-bf',
          scope: 'dm',
          guild: null,
          channel: { id: 'dm-bf', name: null, parentId: null },
          deliveryMode: 'backfill',
          eventType: 'history_message',
          message: { id: idDmBackfillSelf, authorId: 'owner-1', isSelf: true, content: 'スマホで回答済です' },
        }),
      ),
    });

    // 3) オプトイン済みサーバー宛てメンション（発火対象）
    const idOptInMention = timestampMsToSnowflake(baseMs + 8000);
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(
        makeEvent({
          conversationKey: 'discord:channel:ch-optin',
          guild: { id: 'g-optin', name: '社内サーバー' },
          channel: { id: 'ch-optin', name: 'dev', parentId: null },
          message: { id: idOptInMention, mentionsSelf: true, content: 'オプトイン済みメンションです' },
        }),
      ),
    });

    // GET /v1/pending と GET /v1/spaces 確認（発火前の保留一覧には本文が含まれないこと）
    const pendingRes = await fetch(`${url}/v1/pending`, { headers: { Authorization: `Bearer ${token}` } });
    expect(pendingRes.status).toBe(200);
    const pendingText = await pendingRes.text();
    expect(pendingText).not.toContain('スマホ返信後の追加質問');
    const pendingJson = JSON.parse(pendingText) as { count: number; pending: Array<{ conversationKey: string }> };
    expect(pendingJson.count).toBe(2);

    const spacesRes = await fetch(`${url}/v1/spaces`, { headers: { Authorization: `Bearer ${token}` } });
    expect(spacesRes.status).toBe(200);
    const spacesJson = (await spacesRes.json()) as {
      spaces: Array<{ spaceId: string; mentionOptedIn: boolean }>;
    };
    expect(spacesJson.spaces.find((s) => s.spaceId === 'g-optin')?.mentionOptedIn).toBe(true);
    expect(spacesJson.spaces.find((s) => s.spaceId === 'g-optout')?.mentionOptedIn).toBe(false);

    // 待機後に Webhook 発火検証
    await new Promise((r) => setTimeout(r, 250));
    await bridge.tracker.whenIdle();

    expect(receivedWebhooks).toHaveLength(2);
    const bfHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:dm-bf');
    expect(bfHook?.handlingStatus).toBe('unreplied');
    expect(bfHook?.handling.requiresReplyDraft).toBe(true);
    expect(bfHook?.messages.map((m) => m.id)).toEqual([idDmBackfillOld, idDmBackfillNewer]);
    expect(bfHook?.recentContext.some((c) => c.id === idDmBackfillSelf && c.isSelf)).toBe(true);
    expect(bfHook?.timing).toMatchObject({
      delayMs: 120,
      wasRestoredAfterRestart: false,
    });
    const optinHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:ch-optin');
    expect(optinHook?.handlingStatus).toBe('unreplied');
    expect(optinHook?.messages.map((m) => m.id)).toEqual([idStarter, idOptInMention]);
    expect(optinHook?.recentContext.some((c) => c.id === idThreadReply && c.isSelf)).toBe(true);

    // オプトイン外サーバーは /v1/search でヒットする
    const searchRes = await fetch(`${url}/v1/search?q=${encodeURIComponent('オプトイン外サーバー')}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const searchJson = (await searchRes.json()) as { results: Array<{ message: { id: string } }> };
    expect(searchJson.results.map((r) => r.message.id)).toEqual([idOptOut]);

    // MCP list_spaces + cli-spaces 検証
    const reader = new SqliteHistoryStore({ dbPath: dbFile, readOnly: true });
    try {
      const mcp = new McpHistoryServer(createSqliteDataProvider(reader));
      const mcpRes = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_spaces', arguments: {} },
      });
      const mcpSpaces = JSON.parse((mcpRes?.result as { content: Array<{ text: string }> }).content[0]!.text) as {
        spaces: Array<{ spaceId: string }>;
      };
      expect(mcpSpaces.spaces.map((s) => s.spaceId)).toEqual(expect.arrayContaining(['g-optin', 'g-optout']));
    } finally {
      reader.close(false);
    }

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      runSpacesCli(['--db-file', dbFile, '--json']);
      const cliOut = String(logSpy.mock.calls[0]?.[0] ?? '[]');
      const parsedCli = JSON.parse(cliOut) as Array<{ id: string; label: string }>;
      expect(parsedCli.map((x) => x.id)).toEqual(expect.arrayContaining(['g-optin', 'g-optout']));
    } finally {
      logSpy.mockRestore();
    }

    expect(logs.join('\n')).not.toContain('other-user-999');
  });

  it('daemon 再起動後の beforeDispatch が SQLite 上の削除・編集・リアクション・自分返信を再検証して処理すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p3-restart-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');
    const token = 'p3-restart-token-001';
    const baseMs = Date.parse('2026-11-26T02:00:00.000Z');
    const idEdit = timestampMsToSnowflake(baseMs + 1000);
    const idDel = timestampMsToSnowflake(baseMs + 2000);

    // 1回目起動: 2通を pending に残したまま即停止
    const cfg1 = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        DRY_RUN: '1',
        UNREPLIED_DELAY_MS: '60000',
        DB_FILE: dbFile,
        PENDING_FILE: pendingFile,
      },
      { envFile: '__nonexistent__.env' },
    );
    const b1 = createBridgeServer({ config: cfg1 });
    await b1.start();
    b1.ingestRawBody({
      events: [
        makeEvent({
          conversationKey: 'discord:channel:dm-recheck',
          scope: 'dm',
          guild: null,
          channel: { id: 'dm-recheck', name: null, parentId: null },
          message: { id: idEdit, content: '編集前の本文です' },
        }),
        makeEvent({
          conversationKey: 'discord:channel:dm-recheck',
          scope: 'dm',
          guild: null,
          channel: { id: 'dm-recheck', name: null, parentId: null },
          message: { id: idDel, content: '後から消される本文' },
        }),
      ],
    });
    await b1.stop();

    // 停止中に SQLite 側で片方を論理削除、片方を編集済みに更新（pending.json は古いままを模擬）
    const directStore = new SqliteHistoryStore({ dbPath: dbFile });
    directStore.upsert(
      makeEvent({
        conversationKey: 'discord:channel:dm-recheck',
        scope: 'dm',
        guild: null,
        channel: { id: 'dm-recheck', name: null, parentId: null },
        eventType: 'message_update',
        message: {
          id: idEdit,
          content: '編集後の最新本文です',
          editedTimestamp: '2026-11-26T02:00:10.000Z',
        },
      }),
    );
    directStore.applyDeletion({
      schemaVersion: SCHEMA_VERSION,
      platform: 'discord',
      source: 'browser-cdp',
      eventType: 'message_delete',
      conversationKey: 'discord:channel:dm-recheck',
      channelId: 'dm-recheck',
      guildId: null,
      messageIds: [idDel],
      deletedAt: '2026-11-26T02:00:12.000Z',
    });
    directStore.close(true);

    // pending.json の deadline を過去にして startupGraceMs 経由の再検証を発動
    const rawPending = JSON.parse(readFileSync(pendingFile, 'utf8')) as {
      version: number;
      pending: Array<{ deadline: number }>;
    };
    rawPending.pending[0]!.deadline = Date.now() - 1000;
    writeFileSync(pendingFile, JSON.stringify(rawPending), 'utf8');

    const delivered: OrcaWebhookPayload[] = [];
    const cfg2 = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        DRY_RUN: '1',
        UNREPLIED_DELAY_MS: '60000',
        STARTUP_GRACE_MS: '80',
        DB_FILE: dbFile,
        PENDING_FILE: pendingFile,
      },
      { envFile: '__nonexistent__.env' },
    );
    const b2 = createBridgeServer({
      config: cfg2,
      onWebhookPayload: (p) => delivered.push(p),
    });
    handles.push(b2);
    await b2.start();

    await new Promise((r) => setTimeout(r, 200));
    await b2.tracker.whenIdle();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.messages.map((m) => m.id)).toEqual([idEdit]);
    expect(delivered[0]?.messages[0]?.content).toBe('編集後の最新本文です');
    expect(delivered[0]?.timing?.wasRestoredAfterRestart).toBe(true);
  });
});
