import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants as zlibConstants, createDeflate } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  evaluateMessageEvent,
  JsonFilePendingStore,
  MemoryPendingStore,
  mergeFilterConfig,
  parseFiltersJson,
  parseNormalizedMessageEvent,
  PendingTracker,
  resolveDelayMs,
  SCHEMA_VERSION,
  SqliteHistoryStore,
  timestampMsToSnowflake,
  VolatileMemberRoleCache,
  type Clock,
  type NormalizedMessageEvent,
  type OrcaWebhookPayload,
} from '@orca-social-bridge/core';
import {
  extractFromGatewayPayload,
  normalizeDiscordMessage,
  PassiveCdpSession,
  toNormalizedMessageEvent,
} from '@orca-social-bridge/adapter-discord-cdp';
import { postIngestBatchToBridge } from '@orca-social-bridge/extension-core';
import { UNTRUSTED_DATA_NOTE } from '@orca-social-bridge/orca-sink';
import {
  createBridgeServer,
  loadBridgeConfig,
  runSpacesCli,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';
import { createSafeLogger } from '@orca-social-bridge/core';

class FakeClock implements Clock {
  private currentMs: number;
  private nextId = 1;
  private timers = new Map<number, { at: number; cb: () => void }>();

  constructor(startMs = 1_732_600_000_000) {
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
}

const GUILD_1 = '1310000000000001001';
const GUILD_2 = '1310000000000001002';
const ROLE_DEV = '1310000000000002001';
const ROLE_OPS = '1310000000000002002';
const ROLE_EXCLUDE = '1310000000000002003';
const ROLE_NO_CANCEL = '1310000000000002004';
const ROLE_OTHER = '1310000000000002005';

function makeGuildEvent(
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
    conversationKey: overrides.conversationKey ?? 'discord:channel:ch-role-1',
    scope: overrides.scope ?? 'guild',
    guild: overrides.guild !== undefined ? overrides.guild : { id: GUILD_1, name: '開発サーバー' },
    channel: overrides.channel ?? { id: 'ch-role-1', name: 'dev-help', parentId: null },
    message: {
      id: '1310000000000003001',
      authorId: 'u-requester-a',
      authorName: 'Alice',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content: '確認お願いします',
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: '2026-12-01T10:00:00.000Z',
      capturedAt: '2026-12-01T10:00:00.200Z',
      jumpUrl: `https://discord.com/channels/${GUILD_1}/ch-role-1/1310000000000003001`,
      ...overrides.message,
    },
  };
}

function createZlibStreamProducer() {
  const deflate = createDeflate();
  const chunks: Buffer[] = [];
  deflate.on('data', (c: Buffer) => chunks.push(c));
  return {
    async pushJson(obj: unknown): Promise<string> {
      chunks.length = 0;
      await new Promise<void>((resolve, reject) => {
        deflate.write(JSON.stringify(obj), (err) => {
          if (err) return reject(err);
          deflate.flush(zlibConstants.Z_SYNC_FLUSH, () => resolve());
        });
      });
      return Buffer.concat(chunks).toString('base64');
    },
    close() {
      deflate.end();
    },
  };
}

describe('Phase 4: Discord CDP 受動ロール抽出・PII 非漏洩', () => {
  it('READY (merged_members / members)・READY_SUPPLEMENTAL・GUILD_MEMBER_UPDATE・自己発言/リアクションから自己ロールを抽出し PII を一切含まないこと', async () => {
    const producer = createZlibStreamProducer();
    const batches: Array<Record<string, unknown>> = [];
    const session = new PassiveCdpSession({
      getResponseBody: async () => ({ body: '[]' }),
      onIngestBatch: (b) => batches.push(b as Record<string, unknown>),
      now: () => '2026-12-01T10:00:00.000Z',
    });
    session.setStatus('attached', {
      tab: { id: 1, title: 'Discord', url: `https://discord.com/channels/${GUILD_1}/ch-1` },
    });
    await session.handleCdpEvent(1, 'Network.webSocketCreated', {
      requestId: 'ws-r1',
      url: 'wss://gateway.discord.gg/?encoding=json&v=9&compress=zlib-stream',
    });

    // 1) READY: merged_members[0] と guilds[1].members の両方 + 文字列/数値ロール + @everyone(guildId) 除外 + PII 混入
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-r1',
      response: {
        opcode: 2,
        payloadData: await producer.pushJson({
          op: 0,
          t: 'READY',
          s: 1,
          d: {
            session_id: 'SECRET_READY_SESS_001',
            user: { id: 'me-1', email: 'SECRET_OWNER_EMAIL', phone: '+819011112222' },
            guilds: [
              {
                id: GUILD_1,
                properties: { name: 'サーバー1' },
                channels: [{ id: 'ch-1', type: 0, name: 'dev' }],
                roles: [
                  { id: GUILD_1, name: '@everyone' },
                  { id: ROLE_DEV, name: 'dev\u0000team' },
                ],
              },
              {
                id: GUILD_2,
                properties: { name: 'サーバー2' },
                channels: [{ id: 'ch-2', type: 0, name: 'ops' }],
                roles: [{ id: ROLE_OPS, name: 'ops' }],
                members: [
                  {
                    user_id: 'me-1',
                    nick: 'SECRET_G2_NICK',
                    roles: [ROLE_OPS],
                  },
                ],
              },
            ],
            merged_members: [
              [
                {
                  user_id: 'me-1',
                  nick: 'SECRET_MERGED_NICK',
                  avatar: 'SECRET_AVATAR_HASH',
                  roles: [ROLE_DEV, GUILD_1, 'not-a-snowflake'],
                },
              ],
              [],
            ],
          },
        }),
      },
    });

    let snap = session.getSnapshot();
    expect(snap.selfRolesByGuild[GUILD_1]).toEqual([ROLE_DEV]);
    expect(snap.selfRolesByGuild[GUILD_2]).toEqual([ROLE_OPS]);
    expect(snap.roles[`${GUILD_1}:${ROLE_DEV}`]?.name).toBe('dev team');
    expect(snap.roles[`${GUILD_1}:${GUILD_1}`]).toBeUndefined();

    // 2) READY_SUPPLEMENTAL.merged_members が直前 READY の guilds 順序に紐付くこと
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-r1',
      response: {
        opcode: 2,
        payloadData: await producer.pushJson({
          op: 0,
          t: 'READY_SUPPLEMENTAL',
          s: 2,
          d: {
            merged_members: [
              [],
              [{ user: { id: 'me-1', email: 'SECRET_SUPP_EMAIL' }, roles: [ROLE_OPS, ROLE_DEV] }],
            ],
          },
        }),
      },
    });
    expect(session.getSnapshot().selfRolesByGuild[GUILD_2]).toEqual([ROLE_OPS, ROLE_DEV]);

    // 3) GUILD_MEMBER_UPDATE で自分のロール全剥奪（[]）が置換反映、第三者は memberRoles のみ送出
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-r1',
      response: {
        opcode: 2,
        payloadData: await producer.pushJson({
          op: 0,
          t: 'GUILD_MEMBER_UPDATE',
          s: 3,
          d: {
            guild_id: GUILD_2,
            user: { id: 'me-1', email: 'SECRET_GMU_EMAIL' },
            nick: 'SECRET_GMU_NICK',
            roles: [],
          },
        }),
      },
    });
    expect(session.getSnapshot().selfRolesByGuild[GUILD_2]).toEqual([]);

    // 4) 大規模サーバー想定: READY 未観測でも自分の MESSAGE_CREATE / MESSAGE_REACTION_ADD から自己ロール補完
    const GUILD_LARGE = '1310000000000001099';
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-r1',
      response: {
        opcode: 2,
        payloadData: await producer.pushJson({
          op: 0,
          t: 'MESSAGE_REACTION_ADD',
          s: 4,
          d: {
            user_id: 'me-1',
            channel_id: 'ch-large',
            message_id: 'm-large-1',
            guild_id: GUILD_LARGE,
            emoji: { id: null, name: '✅' },
            member: { nick: 'SECRET_REACT_NICK', roles: [ROLE_DEV], user: { email: 'SECRET_REACT_EMAIL' } },
          },
        }),
      },
    });
    expect(session.getSnapshot().selfRolesByGuild[GUILD_LARGE]).toEqual([ROLE_DEV]);

    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-r1',
      response: {
        opcode: 2,
        payloadData: await producer.pushJson({
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 5,
          d: {
            id: '1310000000000003900',
            channel_id: 'ch-large',
            guild_id: GUILD_LARGE,
            author: { id: 'me-1', username: 'owner' },
            member: { nick: 'SECRET_SELF_MSG_NICK', roles: [ROLE_OPS] },
            content: '自分の発言です',
            timestamp: '2026-12-01T10:01:00.000Z',
          },
        }),
      },
    });
    expect(session.getSnapshot().selfRolesByGuild[GUILD_LARGE]).toEqual([ROLE_OPS]);

    // 5) 第三者の MESSAGE_CREATE では authorRoleIds がイベントにのみ載り、スナップショットには残らないこと
    await session.handleCdpEvent(1, 'Network.webSocketFrameReceived', {
      requestId: 'ws-r1',
      response: {
        opcode: 2,
        payloadData: await producer.pushJson({
          op: 0,
          t: 'MESSAGE_CREATE',
          s: 6,
          d: {
            id: '1310000000000003901',
            channel_id: 'ch-1',
            guild_id: GUILD_1,
            author: { id: 'u-peer', username: 'peer' },
            member: { nick: 'SECRET_PEER_NICK', avatar: 'SECRET_PEER_AVATAR', roles: [ROLE_DEV] },
            content: '```<@&1310000000000002002>``` <@&1310000000000002001>',
            mention_roles: [ROLE_DEV, GUILD_1],
            mention_everyone: true,
            timestamp: '2026-12-01T10:02:00.000Z',
          },
        }),
      },
    });

    snap = session.getSnapshot();
    const peerSnapMsg = snap.messages.find((m) => m.id === '1310000000000003901');
    expect(peerSnapMsg?.mentionedRoleIds).toEqual([ROLE_DEV]);
    expect(peerSnapMsg?.mentionsEveryone).toBe(true);
    expect(peerSnapMsg?.authorRoleIds).toBeUndefined();

    // 全バッチ・スナップショットから PII が一切漏洩していないこと
    const serialized = JSON.stringify({ snap, batches });
    for (const secret of [
      'SECRET_READY_SESS_001',
      'SECRET_OWNER_EMAIL',
      '+819011112222',
      'SECRET_G2_NICK',
      'SECRET_MERGED_NICK',
      'SECRET_AVATAR_HASH',
      'SECRET_SUPP_EMAIL',
      'SECRET_GMU_EMAIL',
      'SECRET_GMU_NICK',
      'SECRET_REACT_NICK',
      'SECRET_REACT_EMAIL',
      'SECRET_SELF_MSG_NICK',
      'SECRET_PEER_NICK',
      'SECRET_PEER_AVATAR',
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // 6) mention_roles 未指定のコードブロック内 <@&...> は誤検知しないこと
    const codeblockOnly = normalizeDiscordMessage(
      {
        id: '1310000000000003902',
        channel_id: 'ch-1',
        guild_id: GUILD_1,
        author: { id: 'u-peer', username: 'peer' },
        content: '```\n<@&1310000000000002001>\n```',
        mention_roles: [],
        mention_everyone: false,
      },
      { source: 'WS', eventType: 'MESSAGE_CREATE' },
    );
    expect(codeblockOnly?.mentionedRoleIds).toEqual([]);
    expect(codeblockOnly?.mentionsEveryone).toBe(false);

    // 7) extractor 直接: 非自己 THREAD_CREATE は通過し、非自己 REACTION_ADD は PassiveCdpSession が遮断すること
    const extReactOther = extractFromGatewayPayload(
      {
        op: 0,
        t: 'MESSAGE_REACTION_ADD',
        s: 7,
        d: { user_id: 'u-peer', channel_id: 'ch-1', message_id: 'm-1', guild_id: GUILD_1, member: { roles: [ROLE_DEV] } },
      },
      { selfUserId: 'me-1' },
    );
    expect(extReactOther.selfRoleUpdates).toHaveLength(0);

    // 8) bridge-client: selfRoles / memberRoles / directory.roles 単体バッチがスキップされず送信されること
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, accepted: 0 }), { status: 202 }));
    const postRes = await postIngestBatchToBridge(
      { enabled: true, bridgeUrl: 'http://127.0.0.1:48731', token: 'tok-1234' },
      {
        selfRoles: [{ platform: 'discord', guildId: GUILD_1, roleIds: [ROLE_DEV], source: 'browser-cdp', updatedAt: '2026-12-01T10:00:00.000Z' }],
      },
      { fetch: fetchMock },
    );
    expect(postRes.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    producer.close();
  });
});

describe('Phase 4: filter・filter-config・schema 判定', () => {
  it('オプトイン済みロール宛て・個人優先・exclude/noPeerCancel・allowedChannels・@everyone 隔離を正しく判定すること', () => {
    const runtimeCtx = { selfRolesByGuild: { [GUILD_1]: [ROLE_DEV, ROLE_OPS, ROLE_EXCLUDE, ROLE_NO_CANCEL] } };

    // 1) オプトイン済みサーバーで自分所属ロール宛て -> role_mention (peerCancelable: true)
    const roleEv = makeGuildEvent({
      message: { mentionedRoleIds: [ROLE_DEV] },
    });
    expect(evaluateMessageEvent(roleEv, { allowedGuildIds: [GUILD_1] }, runtimeCtx)).toMatchObject({
      action: 'forward',
      reason: 'role_mention',
      matchedRoleIds: [ROLE_DEV],
      peerCancelable: true,
    });

    // 2) オプトイン外サーバー -> store_only
    expect(evaluateMessageEvent(roleEv, { allowedGuildIds: [GUILD_2] }, runtimeCtx)).toMatchObject({
      action: 'store_only',
      reason: null,
    });

    // 3) 個人宛て + ロール宛て混在 -> 個人宛て (mention, peerCancelable: false) が優先
    const bothEv = makeGuildEvent({
      message: { mentionsSelf: true, mentionedRoleIds: [ROLE_DEV] },
    });
    expect(evaluateMessageEvent(bothEv, { allowedGuildIds: [GUILD_1] }, runtimeCtx)).toMatchObject({
      action: 'forward',
      reason: 'mention',
      peerCancelable: false,
    });

    // 4) excludeRoleIds -> store_only
    const excludedEv = makeGuildEvent({
      message: { mentionedRoleIds: [ROLE_EXCLUDE] },
    });
    expect(
      evaluateMessageEvent(excludedEv, { allowedGuildIds: [GUILD_1], excludeRoleIds: [ROLE_EXCLUDE] }, runtimeCtx),
    ).toMatchObject({ action: 'store_only' });

    // 5) noPeerCancelRoleIds（単体・複数ロール併用時ともに peerCancelable: false）
    const noCancelComboEv = makeGuildEvent({
      message: { mentionedRoleIds: [ROLE_DEV, ROLE_NO_CANCEL] },
    });
    expect(
      evaluateMessageEvent(
        noCancelComboEv,
        { allowedGuildIds: [GUILD_1], noPeerCancelRoleIds: [ROLE_NO_CANCEL] },
        runtimeCtx,
      ),
    ).toMatchObject({
      action: 'forward',
      reason: 'role_mention',
      matchedRoleIds: [ROLE_DEV, ROLE_NO_CANCEL],
      peerCancelable: false,
    });

    // 6) @everyone / @here は既定で store_only
    const everyoneEv = makeGuildEvent({
      message: { mentionsEveryone: true, mentionedRoleIds: [] },
    });
    expect(evaluateMessageEvent(everyoneEv, { allowedGuildIds: [GUILD_1] }, runtimeCtx)).toMatchObject({
      action: 'store_only',
    });
    expect(
      evaluateMessageEvent(
        everyoneEv,
        { allowedGuildIds: [GUILD_1], includeEveryoneMentions: true },
        runtimeCtx,
      ),
    ).toMatchObject({ action: 'forward', reason: 'mention', peerCancelable: false });

    // 7) 確定仕様 4 (案A): allowedChannels 内でもオプトイン済みサーバーのロール宛ては role_mention を優先
    expect(
      evaluateMessageEvent(
        roleEv,
        { allowedGuildIds: [GUILD_1], allowedChannelIds: ['ch-role-1'] },
        runtimeCtx,
      ),
    ).toMatchObject({
      action: 'forward',
      reason: 'role_mention',
      peerCancelable: true,
    });

    // 8) Phase 3 形式の filters.local.json がエラーなく読め、既定値および byReason.role_mention が有効なこと
    const parsedPhase3 = parseFiltersJson(
      JSON.stringify({
        version: 1,
        mentions: { enabled: true, guildMode: 'allowlist', allowedGuilds: [{ id: GUILD_1 }] },
        timing: { unrepliedDelayMs: 1800000, overrides: { byReason: { role_mention: 900000 } } },
      }),
    );
    const mergedFilter = mergeFilterConfig(parsedPhase3.filter, {});
    expect(mergedFilter.includeRoleMentions).toBe(true);
    expect(mergedFilter.roleMentionPeerCancel).toBe(true);
    expect(mergedFilter.includeEveryoneMentions).toBe(false);
    expect(resolveDelayMs(roleEv, 'role_mention', { unrepliedDelayMs: 1800000, overrides: parsedPhase3.timing.overrides })).toBe(
      900000,
    );

    // 9) parseNormalizedMessageEvent が Snowflake のみ許可し guildId を除外すること
    const parsedMsg = parseNormalizedMessageEvent({
      ...roleEv,
      message: {
        ...roleEv.message,
        mentionedRoleIds: [ROLE_DEV, GUILD_1, 'bad-role-id'],
        authorRoleIds: [ROLE_OPS],
      },
    });
    expect(parsedMsg.ok).toBe(true);
    if (parsedMsg.ok) {
      expect(parsedMsg.value.message.mentionedRoleIds).toEqual([ROLE_DEV]);
      expect(parsedMsg.value.message.authorRoleIds).toEqual([ROLE_OPS]);
    }
  });
});

describe('Phase 4: PendingTracker（混在グループ・独立キャンセル・dueAt 再計算） & VolatileMemberRoleCache', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('混在グループで該当ロールのみ独立キャンセルされ、dueAt が残存メッセージから正確に再計算されること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p4-pt-'));
    tempDirs.push(dir);
    const pendingFile = join(dir, 'pending.json');
    const clock = new FakeClock(1_733_000_000_000);
    const dispatched: Array<{ reason: string; ids: string[]; deadline: number }> = [];

    const tracker = new PendingTracker({
      unrepliedDelayMs: 30 * 60_000,
      maxWaitMs: 0,
      store: new JsonFilePendingStore(pendingFile),
      clock,
      onDue: ({ group }) => {
        dispatched.push({
          reason: group.reason,
          ids: group.messages.map((m) => m.message.id),
          deadline: group.deadline,
        });
      },
    });
    tracker.start();

    // 00:00 M1 (mention)
    tracker.enqueue(
      makeGuildEvent({
        message: { id: '1310000000000004001', authorId: 'u-a', mentionsSelf: true, authorRoleIds: [ROLE_OTHER] },
      }),
      'mention',
      { peerCancelable: false },
    );

    // 00:10 M2 (role_mention: r-dev, r-ops) by u-a
    clock.advance(10 * 60_000);
    tracker.enqueue(
      makeGuildEvent({
        message: { id: '1310000000000004002', authorId: 'u-a', mentionedRoleIds: [ROLE_DEV, ROLE_OPS] },
      }),
      'role_mention',
      { matchedRoleIds: [ROLE_DEV, ROLE_OPS], peerCancelable: true },
    );

    // 00:25 M3 (role_mention: r-ops) by u-b
    clock.advance(15 * 60_000);
    tracker.enqueue(
      makeGuildEvent({
        message: { id: '1310000000000004003', authorId: 'u-b', mentionedRoleIds: [ROLE_OPS] },
      }),
      'role_mention',
      { matchedRoleIds: [ROLE_OPS], peerCancelable: true },
    );

    // pending.json に version: 2 が維持され authorRoleIds が保存されていないこと
    const savedRaw = readFileSync(pendingFile, 'utf8');
    expect(JSON.parse(savedRaw).version).toBe(2);
    expect(savedRaw).not.toContain('authorRoleIds');

    // 00:26 依頼者本人 u-a の連投では M2 は消えないこと
    clock.advance(1 * 60_000);
    expect(
      tracker.cancelRoleMentionsByPeer({
        conversationKey: 'discord:channel:ch-role-1',
        responderAuthorId: 'u-a',
        responderRoleIds: [ROLE_DEV],
      }),
    ).toBe(0);

    // 00:27 r-dev の他メンバー u-peer が M2 に明示リプライ -> M2 のみキャンセル（OR 条件）、M1(mention) と M3(u-b) は残る！
    clock.advance(1 * 60_000);
    const removedReply = tracker.cancelRoleMentionsByPeer({
      conversationKey: 'discord:channel:ch-role-1',
      responderAuthorId: 'u-peer',
      responderRoleIds: [ROLE_DEV],
      targetMessageId: '1310000000000004002',
    });
    expect(removedReply).toBe(1);
    expect(tracker.snapshot()[0]?.messages.map((m) => m.message.id)).toEqual([
      '1310000000000004001',
      '1310000000000004003',
    ]);

    // 00:35 (M1 の 00:30 期限を超過) に r-ops の他メンバー u-peer2 が通常発言 -> M3 が消え、M1 は 00:30 へ再計算されて即発火！
    clock.advance(8 * 60_000);
    const removedGeneral = tracker.cancelRoleMentionsByPeer({
      conversationKey: 'discord:channel:ch-role-1',
      responderAuthorId: 'u-peer2',
      responderRoleIds: [ROLE_OPS],
    });
    expect(removedGeneral).toBe(1);
    await tracker.whenIdle();

    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.reason).toBe('mention');
    expect(dispatched[0]?.ids).toEqual(['1310000000000004001']);
    tracker.stop();

    // 旧 itemMeta なし v2 ファイルの復元時は誤キャンセル防止のため peerCancelable: false で補完されること
    const legacyStore = new MemoryPendingStore({
      version: 2,
      pending: [
        {
          conversationKey: 'discord:channel:ch-legacy',
          platform: 'discord',
          source: 'browser-cdp',
          scope: 'guild',
          reason: 'role_mention',
          guild: { id: GUILD_1, name: '開発' },
          channel: { id: 'ch-legacy', name: 'legacy', parentId: null },
          firstSeenAt: clock.now() - 10_000,
          lastSeenAt: clock.now() - 10_000,
          deadline: clock.now() + 60_000,
          maxDeadline: null,
          delayMs: 70_000,
          messages: [makeGuildEvent({ conversationKey: 'discord:channel:ch-legacy', message: { id: '1310000000000004999', authorId: 'u-a' } })],
        },
      ],
      sending: [],
    });
    const legacyTracker = new PendingTracker({
      unrepliedDelayMs: 60_000,
      store: legacyStore,
      clock,
      onDue: () => {},
    });
    legacyTracker.start();
    expect(legacyTracker.snapshot()[0]?.itemMeta?.['1310000000000004999']?.peerCancelable).toBe(false);
    legacyTracker.stop();
  });

  it('VolatileMemberRoleCache の LRU 追い出しと TTL 期限切れが正しく動作すること', () => {
    let nowMs = 1_000_000;
    const cache = new VolatileMemberRoleCache({
      maxEntries: 2,
      ttlMs: 1000,
      now: () => nowMs,
    });

    cache.set('discord', GUILD_1, 'u-1', [ROLE_DEV], false);
    cache.set('discord', GUILD_1, 'u-2', [ROLE_OPS], false);
    // u-1 を参照して LRU 更新
    expect(cache.get('discord', GUILD_1, 'u-1')?.roleIds).toEqual([ROLE_DEV]);
    // u-3 登録で最も古い u-2 が追い出される
    cache.set('discord', GUILD_1, 'u-3', [ROLE_OTHER], false);
    expect(cache.get('discord', GUILD_1, 'u-2')).toBeNull();
    expect(cache.get('discord', GUILD_1, 'u-1')?.roleIds).toEqual([ROLE_DEV]);

    // TTL 超過で null
    nowMs += 1500;
    expect(cache.get('discord', GUILD_1, 'u-1')).toBeNull();
  });
});

describe('Phase 4: bridge-daemon + SQLite + Webhook + CLI 結合テスト', () => {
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

  it('ロール宛て発火・通常/リプライ/スレッドキャンセル・非キャンセル4経路・引き継ぎ再メンション・CLI --roles・PII非漏洩を検証すること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p4-int-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');
    const token = 'p4-int-secret-token-001';
    const logs: string[] = [];
    const receivedWebhooks: OrcaWebhookPayload[] = [];

    const config = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        ORCA_WEBHOOK_URL: 'http://127.0.0.1:9999/hook-secret',
        DRY_RUN: '1',
        ALLOWED_GUILD_IDS: GUILD_1,
        ALLOWED_BOT_AUTHOR_IDS: 'bot-allowed-1',
        EXCLUDE_ROLE_IDS: ROLE_EXCLUDE,
        NO_PEER_CANCEL_ROLE_IDS: ROLE_NO_CANCEL,
        SELF_USER_IDS: 'owner-1',
        UNREPLIED_DELAY_MS: '140',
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

    const baseMs = Date.parse('2026-12-01T12:00:00.000Z');
    const sf = (offsetSec: number) => timestampMsToSnowflake(baseMs + offsetSec * 1000);

    // 1) ディレクトリ（ロール名含む）+ 自己ロール登録
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        directory: {
          platform: 'discord',
          source: 'browser-cdp',
          spaces: [{ id: GUILD_1, name: '開発チームサーバー' }],
          channels: [
            { id: 'ch-fire', guildId: GUILD_1, scope: 'guild', name: 'backend-help', parentId: null },
            { id: 'ch-cancel-normal', guildId: GUILD_1, scope: 'guild', name: 'normal-cancel', parentId: null },
            { id: 'ch-cancel-reply', guildId: GUILD_1, scope: 'guild', name: 'reply-cancel', parentId: null },
            { id: 'ch-cancel-thread', guildId: GUILD_1, scope: 'guild', name: 'thread-cancel', parentId: null },
            { id: 'ch-handoff', guildId: GUILD_1, scope: 'guild', name: 'handoff', parentId: null },
          ],
          roles: [
            { id: ROLE_DEV, guildId: GUILD_1, name: 'backend' },
            { id: ROLE_OPS, guildId: GUILD_1, name: 'ops' },
            { id: ROLE_EXCLUDE, guildId: GUILD_1, name: 'noise' },
            { id: ROLE_NO_CANCEL, guildId: GUILD_1, name: 'all-hands' },
            { id: ROLE_OTHER, guildId: GUILD_1, name: 'design' },
          ],
        },
        selfRoles: [
          {
            platform: 'discord',
            guildId: GUILD_1,
            roleIds: [ROLE_DEV, ROLE_OPS, ROLE_EXCLUDE, ROLE_NO_CANCEL],
            source: 'browser-cdp',
            updatedAt: '2026-12-01T12:00:00.000Z',
          },
        ],
      }),
    });

    // 2) 基本発火 + 非キャンセル4経路テスト (ch-fire):
    //    @backend ロール宛て -> 別ロール発言、本人連投、Bot 発言 (allowedBotAuthorIds でもキャンセル不可)、リアクションのみ では消えないこと
    const idFire = sf(1);
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        events: [
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-fire',
            channel: { id: 'ch-fire', name: 'backend-help', parentId: null },
            message: { id: idFire, authorId: 'u-req-1', mentionedRoleIds: [ROLE_DEV], content: '@backend 調査お願いします' },
          }),
          // 別ロールのみの他メンバー -> キャンセル不可
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-fire',
            channel: { id: 'ch-fire', name: 'backend-help', parentId: null },
            message: {
              id: sf(2),
              authorId: 'u-designer',
              authorRoleIds: [ROLE_OTHER],
              content: 'デザイン側からは問題なさそうです',
            },
          }),
          // 依頼者本人の連投 -> キャンセル不可
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-fire',
            channel: { id: 'ch-fire', name: 'backend-help', parentId: null },
            message: {
              id: sf(3),
              authorId: 'u-req-1',
              authorRoleIds: [ROLE_DEV],
              content: '補足ログです',
            },
          }),
          // Bot 発言（ROLE_DEV 保持でもキャンセル不可）
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-fire',
            channel: { id: 'ch-fire', name: 'backend-help', parentId: null },
            message: {
              id: sf(4),
              authorId: 'bot-allowed-1',
              authorIsBot: true,
              authorRoleIds: [ROLE_DEV],
              content: 'チケット自動起票しました',
            },
          }),
        ],
        // 他メンバーのリアクションのみ -> キャンセル不可
        activities: [
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            source: 'browser-cdp',
            activityType: 'reaction_add',
            conversationKey: 'discord:channel:ch-fire',
            channelId: 'ch-fire',
            guildId: GUILD_1,
            targetMessageId: idFire,
            actorId: 'u-peer-dev',
            isSelf: false,
            emojiName: '👀',
            occurredAt: '2026-12-01T12:00:05.000Z',
          },
        ],
      }),
    });

    // 3) キャンセル経路①: 同一チャンネルの通常発言 (ch-cancel-normal)
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        events: [
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-cancel-normal',
            channel: { id: 'ch-cancel-normal', name: 'normal-cancel', parentId: null },
            message: { id: sf(10), authorId: 'u-req-1', mentionedRoleIds: [ROLE_DEV], content: '@backend 対応依頼' },
          }),
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-cancel-normal',
            channel: { id: 'ch-cancel-normal', name: 'normal-cancel', parentId: null },
            message: { id: sf(11), authorId: 'u-peer-dev', authorRoleIds: [ROLE_DEV], content: '私の方で見ておきます！' },
          }),
        ],
      }),
    });

    // 4) キャンセル経路②: 明示リプライは対象のみ消し別依頼者は残す (ch-cancel-reply)
    const idReplyTarget = sf(20);
    const idOtherRequester = sf(21);
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        events: [
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-cancel-reply',
            channel: { id: 'ch-cancel-reply', name: 'reply-cancel', parentId: null },
            message: { id: idReplyTarget, authorId: 'u-req-a', mentionedRoleIds: [ROLE_DEV], content: 'Aさんの相談' },
          }),
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-cancel-reply',
            channel: { id: 'ch-cancel-reply', name: 'reply-cancel', parentId: null },
            message: { id: idOtherRequester, authorId: 'u-req-b', mentionedRoleIds: [ROLE_DEV], content: 'Bさんの相談' },
          }),
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-cancel-reply',
            channel: { id: 'ch-cancel-reply', name: 'reply-cancel', parentId: null },
            message: {
              id: sf(22),
              authorId: 'u-peer-dev',
              authorRoleIds: [ROLE_DEV],
              referenceType: 'reply',
              replyTo: {
                messageId: idReplyTarget,
                channelId: 'ch-cancel-reply',
                guildId: GUILD_1,
                authorId: 'u-req-a',
                authorName: 'A',
                contentPreview: 'Aさんの相談',
                timestamp: null,
                jumpUrl: null,
              },
              content: 'Aさんの件対応しました',
            },
          }),
        ],
      }),
    });

    // 5) キャンセル経路③: THREAD_CREATE (キャッシュヒット時) で親チャンネルのロール宛て保留をキャンセル
    const idThreadStarter = sf(30);
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        memberRoles: [
          {
            platform: 'discord',
            guildId: GUILD_1,
            userId: 'u-peer-thread',
            isBot: false,
            roleIds: [ROLE_OPS],
            updatedAt: '2026-12-01T12:00:29.000Z',
          },
        ],
        events: [
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-cancel-thread',
            channel: { id: 'ch-cancel-thread', name: 'thread-cancel', parentId: null },
            message: { id: idThreadStarter, authorId: 'u-req-1', mentionedRoleIds: [ROLE_OPS], content: '@ops スレッド相談' },
          }),
        ],
      }),
    });
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        activities: [
          {
            schemaVersion: SCHEMA_VERSION,
            platform: 'discord',
            source: 'browser-cdp',
            activityType: 'thread_create',
            conversationKey: 'discord:channel:ch-cancel-thread',
            channelId: 'ch-cancel-thread',
            guildId: GUILD_1,
            targetMessageId: idThreadStarter,
            threadId: idThreadStarter,
            actorId: 'u-peer-thread',
            isSelf: false,
            occurredAt: '2026-12-01T12:00:31.000Z',
          },
        ],
      }),
    });

    // 6) 引き継ぎ 1通同時処理 + 同ロール他者発言で消えないこと (ch-handoff)
    const idHandoffMsg = sf(41);
    await fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        events: [
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-handoff',
            channel: { id: 'ch-handoff', name: 'handoff', parentId: null },
            message: { id: sf(40), authorId: 'u-req-1', mentionedRoleIds: [ROLE_DEV], content: '@backend 調査依頼' },
          }),
          // 同ロール B が 1通の中で「旧ロール保留キャンセル + 個人宛て引き継ぎ」を同時発火
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-handoff',
            channel: { id: 'ch-handoff', name: 'handoff', parentId: null },
            message: {
              id: idHandoffMsg,
              authorId: 'u-peer-dev',
              authorRoleIds: [ROLE_DEV],
              mentionsSelf: true,
              content: '<@owner-1> 調査しましたが権限不足のため引き継ぎお願いします',
            },
          }),
          // その後別メンバー C (ROLE_DEV) が発言しても個人宛て (mention) なので消えない！
          makeGuildEvent({
            conversationKey: 'discord:channel:ch-handoff',
            channel: { id: 'ch-handoff', name: 'handoff', parentId: null },
            message: {
              id: sf(42),
              authorId: 'u-peer-dev2',
              authorRoleIds: [ROLE_DEV],
              content: '別件ですがお先失礼します',
            },
          }),
        ],
      }),
    });

    // GET /v1/roles と GET /v1/pending を確認
    const rolesRes = await fetch(`${url}/v1/roles?guildId=${GUILD_1}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(rolesRes.status).toBe(200);
    const rolesJson = (await rolesRes.json()) as {
      selfRoleCount: number;
      roles: Array<{ id: string; isSelfMember: boolean; excluded: boolean; noPeerCancel: boolean }>;
    };
    expect(rolesJson.selfRoleCount).toBe(4);
    expect(rolesJson.roles.find((r) => r.id === ROLE_EXCLUDE)?.excluded).toBe(true);
    expect(rolesJson.roles.find((r) => r.id === ROLE_NO_CANCEL)?.noPeerCancel).toBe(true);

    const pendingRes = await fetch(`${url}/v1/pending`, { headers: { Authorization: `Bearer ${token}` } });
    const pendingJson = (await pendingRes.json()) as {
      pending: Array<{ conversationKey: string; roleMentionCount: number; matchedRoleIds: string[] }>;
    };
    expect(pendingJson.pending.find((p) => p.conversationKey === 'discord:channel:ch-fire')?.matchedRoleIds).toEqual([
      ROLE_DEV,
    ]);

    // Webhook 発火待機
    await new Promise((r) => setTimeout(r, 280));
    await bridge.tracker.whenIdle();

    expect(UNTRUSTED_DATA_NOTE).toContain('matchedRoleNames');

    const fireHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:ch-fire');
    expect(fireHook?.reason).toBe('role_mention');
    expect(fireHook?.messages.map((m) => m.id)).toEqual([idFire]);
    expect(fireHook?.messages[0]).toMatchObject({
      triggerReason: 'role_mention',
      matchedRoleIds: [ROLE_DEV],
      matchedRoleNames: ['backend'],
      peerCancelable: true,
    });

    const normalHandledHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:ch-cancel-normal');
    expect(normalHandledHook?.handlingStatus).toBe('peer_handled');
    expect(normalHandledHook?.handling).toMatchObject({
      status: 'peer_handled',
      requiresReplyDraft: false,
      peerHandled: true,
    });

    const threadHandledHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:ch-cancel-thread');
    expect(threadHandledHook?.handlingStatus).toBe('peer_handled');
    expect(threadHandledHook?.handling).toMatchObject({
      status: 'peer_handled',
      requiresReplyDraft: false,
      peerHandled: true,
    });

    const replyHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:ch-cancel-reply');
    expect(replyHook?.handlingStatus).toBe('unreplied');
    expect(replyHook?.handling.requiresReplyDraft).toBe(true);
    expect(replyHook?.messages.map((m) => m.id)).toEqual([idReplyTarget, idOtherRequester]);

    const handoffHook = receivedWebhooks.find((w) => w.conversationKey === 'discord:channel:ch-handoff');
    expect(handoffHook?.reason).toBe('mention');
    expect(handoffHook?.handlingStatus).toBe('unreplied');
    expect(handoffHook?.handling.requiresReplyDraft).toBe(true);
    expect(handoffHook?.messages.map((m) => m.id)).toEqual([sf(40), idHandoffMsg]);
    expect(handoffHook?.messages[1]?.peerCancelable).toBe(false);

    // CLI --roles 出力検証
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      runSpacesCli(['--db-file', dbFile, '--roles', GUILD_1]);
      const textOut = String(logSpy.mock.calls[0]?.[0] ?? '') + '\n' + logSpy.mock.calls.map((c) => c[0]).join('\n');
      expect(textOut).toContain('@backend');
      expect(textOut).toContain('[ACTIVE    ]');

      logSpy.mockClear();
      runSpacesCli(['--db-file', dbFile, '--roles', GUILD_1, '--json']);
      const jsonOut = JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? '[]')) as Array<{ id: string; label: string }>;
      expect(jsonOut.map((x) => x.id)).toEqual([ROLE_DEV, ROLE_OPS, ROLE_EXCLUDE, ROLE_NO_CANCEL]);
    } finally {
      logSpy.mockRestore();
    }

    // プライバシー検証: SQLite (.sqlite / .sqlite-wal)・pending.json・ログに第三者ロールや行動履歴が残らないこと
    const dbRaw = readFileSync(dbFile).toString('latin1');
    const walRaw = existsSync(`${dbFile}-wal`) ? readFileSync(`${dbFile}-wal`).toString('latin1') : '';
    const pendingRaw = existsSync(pendingFile) ? readFileSync(pendingFile, 'utf8') : '';
    const logRaw = logs.join('\n');
    expect(dbRaw + walRaw).not.toContain('u-peer-thread');
    expect(dbRaw + walRaw).not.toContain('authorRoleIds');
    expect(pendingRaw).not.toContain('authorRoleIds');
    expect(logRaw).not.toContain('u-peer-dev');
    expect(logRaw).not.toContain('u-peer-thread');
    expect(logRaw).not.toContain(ROLE_DEV);
  });

  it('再起動後の beforeDispatch が自己ロール剥奪 (Step 4a) を検知してロール宛て保留をキャンセルすること', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'osb-p4-restart-'));
    tempDirs.push(dir);
    const dbFile = join(dir, 'bridge.sqlite');
    const pendingFile = join(dir, 'pending.json');
    const token = 'p4-restart-token-001';
    const baseMs = Date.parse('2026-12-01T15:00:00.000Z');
    const idRoleMsg = timestampMsToSnowflake(baseMs + 1000);

    const cfg1 = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        DRY_RUN: '1',
        ALLOWED_GUILD_IDS: GUILD_1,
        UNREPLIED_DELAY_MS: '60000',
        DB_FILE: dbFile,
        PENDING_FILE: pendingFile,
      },
      { envFile: '__nonexistent__.env' },
    );
    const b1 = createBridgeServer({ config: cfg1 });
    await b1.start();
    b1.ingestRawBody({
      selfRoles: [
        {
          platform: 'discord',
          guildId: GUILD_1,
          roleIds: [ROLE_DEV],
          source: 'browser-cdp',
          updatedAt: '2026-12-01T15:00:00.000Z',
        },
      ],
      events: [
        makeGuildEvent({
          conversationKey: 'discord:channel:ch-revoked',
          channel: { id: 'ch-revoked', name: 'dev', parentId: null },
          message: { id: idRoleMsg, mentionedRoleIds: [ROLE_DEV], content: '@backend 確認お願いします' },
        }),
      ],
    });
    expect(b1.tracker.pendingCount()).toBe(1);
    await b1.stop();

    // 再起動前に SQLite の自己ロールが剥奪された状態へ更新（GUILD_MEMBER_UPDATE 等で空配列化を模擬）
    const directStore = new SqliteHistoryStore({ dbPath: dbFile });
    directStore.upsertSelfGuildRoles({
      platform: 'discord',
      guildId: GUILD_1,
      roleIds: [],
      source: 'browser-cdp',
      updatedAt: '2026-12-01T15:05:00.000Z',
    });
    directStore.close(true);

    // pending.json の deadline を過去にして startupGraceMs 経由の再検証を発動
    const rawPending = JSON.parse(readFileSync(pendingFile, 'utf8')) as {
      version: number;
      pending: Array<{ deadline: number }>;
    };
    rawPending.pending[0]!.deadline = Date.now() - 1000;
    const { writeFileSync } = await import('node:fs');
    writeFileSync(pendingFile, JSON.stringify(rawPending), 'utf8');

    const delivered: OrcaWebhookPayload[] = [];
    const cfg2 = loadBridgeConfig(
      {
        HOST: '127.0.0.1',
        PORT: '0',
        BRIDGE_TOKEN: token,
        DRY_RUN: '1',
        ALLOWED_GUILD_IDS: GUILD_1,
        UNREPLIED_DELAY_MS: '60000',
        STARTUP_GRACE_MS: '60',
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

    await new Promise((r) => setTimeout(r, 180));
    await b2.tracker.whenIdle();

    expect(delivered).toHaveLength(0);
    expect(b2.tracker.getStats().canceledByBeforeDispatch).toBe(1);
  });
});
