import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createSafeLogger, resolveWebhookHandlingMeta, SCHEMA_VERSION, type OrcaWebhookPayload } from '@orca-social-bridge/core';
import {
  computeStandardWebhookSignature,
  createStandardWebhookHeaders,
  createWebhookDeliverer,
  decodeWebhookSecret,
  generateWebhookId,
  postOrcaWebhook,
  verifyStandardWebhookSignature,
} from '@orca-social-bridge/orca-sink';

// Standard Webhooks 公式テストベクター用シークレット
const SPEC_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const OTHER_SECRET = 'whsec_dGVzdC1vdGhlci13ZWJob29rLXNlY3JldC1rZXk=';

function makePayload(overrides: Partial<OrcaWebhookPayload> = {}): OrcaWebhookPayload {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: 'discord',
    source: 'browser-cdp',
    conversationKey: 'discord:channel:dm-sign-1',
    scope: 'dm',
    reason: 'dm',
    handlingStatus: 'unreplied',
    handling: resolveWebhookHandlingMeta(),
    guild: null,
    channel: { id: 'dm-sign-1', name: null },
    note: '外部データ注意書き',
    messages: [
      {
        id: 'm-1',
        authorId: 'u-alice',
        authorName: 'アリス',
        authorIsBot: false,
        mentionsSelf: false,
        content: '署名検証テストメッセージ（日本語・絵文字 🎉）',
        forwards: [],
        attachments: [],
        timestamp: '2026-11-24T12:00:00.000Z',
        capturedAt: '2026-11-24T12:00:01.000Z',
        jumpUrl: 'https://discord.com/channels/@me/dm-sign-1/m-1',
      },
    ],
    recentContext: [],
    capabilities: { canAutoReply: false, canDraftInBrowser: false },
    ...overrides,
  };
}

describe('orca-sink: Standard Webhooks シークレットデコードと署名・検証', () => {
  it('シークレットのデコード規則（whsec_ / 厳密 Base64 / UTF-8 / 空・空白）を仕様通りに処理すること', () => {
    // 未設定・空・空白のみは null
    expect(decodeWebhookSecret(undefined)).toBeNull();
    expect(decodeWebhookSecret('')).toBeNull();
    expect(decodeWebhookSecret('   \t\n  ')).toBeNull();

    // whsec_ プレフィックスありは除去して Base64 デコード
    const whsecKey = decodeWebhookSecret(SPEC_SECRET);
    expect(whsecKey).toEqual(Buffer.from('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'base64'));

    // 前後空白があってもトリムされる
    expect(decodeWebhookSecret(`  ${SPEC_SECRET}  `)).toEqual(whsecKey);

    // whsec_ なしの厳密 Base64 は Base64 デコード
    const rawBase64 = 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    expect(decodeWebhookSecret(rawBase64)).toEqual(Buffer.from(rawBase64, 'base64'));

    // whsec_ なしの非 Base64 文字列は UTF-8 バイト列として扱う
    const plain = 'my-plain-secret_key-2026!';
    expect(decodeWebhookSecret(plain)).toEqual(Buffer.from(plain, 'utf8'));

    // whsec_ 以降が不正な Base64 の場合はシークレット値を漏洩せずにエラーとする
    const badSecret = 'whsec_not!valid!secret!value';
    let caughtMessage = '';
    try {
      decodeWebhookSecret(badSecret);
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage.length).toBeGreaterThan(0);
    expect(caughtMessage).not.toContain('not!valid!secret!value');
    expect(caughtMessage).not.toContain(badSecret);
  });

  it('Standard Webhooks 仕様のテストベクターに完全一致する署名を生成・検証でき、改ざんや別シークレットを拒否すること', () => {
    const webhookId = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
    const timestampSec = 1614265330;
    const rawBody = '{"test": 2432232314}';

    const key = decodeWebhookSecret(SPEC_SECRET)!;
    const expectedDigest = createHmac('sha256', key)
      .update(`${webhookId}.${timestampSec}.${rawBody}`, 'utf8')
      .digest('base64');

    const headers = createStandardWebhookHeaders({
      secret: SPEC_SECRET,
      rawBody,
      webhookId,
      timestampSec,
    });
    expect(headers['webhook-id']).toBe(webhookId);
    expect(headers['webhook-timestamp']).toBe(String(timestampSec));
    expect(headers['webhook-signature']).toBe(`v1,${expectedDigest}`);

    // 正常検証
    const ok = verifyStandardWebhookSignature({
      secret: SPEC_SECRET,
      headers,
      rawBody,
      nowSec: timestampSec + 10,
    });
    expect(ok).toEqual({ ok: true, webhookId, webhookTimestamp: timestampSec });

    // 鍵ローテーション時のスペース区切り複数署名も通過すること
    const rotated = verifyStandardWebhookSignature({
      secret: SPEC_SECRET,
      headers: {
        ...headers,
        'webhook-signature': `v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= ${headers['webhook-signature']}`,
      },
      rawBody,
      nowSec: timestampSec,
    });
    expect(rotated.ok).toBe(true);

    // rawBody 改ざんで検証失敗
    const tamperedBody = verifyStandardWebhookSignature({
      secret: SPEC_SECRET,
      headers,
      rawBody: '{"test": 2432232315}',
      nowSec: timestampSec,
    });
    expect(tamperedBody.ok).toBe(false);
    if (!tamperedBody.ok) {
      expect(tamperedBody.error).not.toContain(SPEC_SECRET);
      expect(tamperedBody.error).not.toContain(expectedDigest);
    }

    // 別シークレットで検証失敗
    const wrongSecret = verifyStandardWebhookSignature({
      secret: OTHER_SECRET,
      headers,
      rawBody,
      nowSec: timestampSec,
    });
    expect(wrongSecret.ok).toBe(false);
    if (!wrongSecret.ok) {
      expect(wrongSecret.error).not.toContain(OTHER_SECRET);
      expect(wrongSecret.error).not.toContain(expectedDigest);
    }

    // タイムスタンプ許容範囲外で検証失敗
    const expired = verifyStandardWebhookSignature({
      secret: SPEC_SECRET,
      headers,
      rawBody,
      nowSec: timestampSec + 600,
      toleranceSec: 300,
    });
    expect(expired.ok).toBe(false);

    // generateWebhookId は msg_ プレフィックスかつ呼び出しごとに一意であること
    const id1 = generateWebhookId();
    const id2 = generateWebhookId();
    expect(id1).toMatch(/^msg_[A-Za-z0-9_-]+$/);
    expect(id1).not.toBe(id2);

    // computeStandardWebhookSignature の直接呼び出しも一致すること
    expect(computeStandardWebhookSignature(key, webhookId, timestampSec, rawBody)).toBe(
      headers['webhook-signature'],
    );
  });
});

describe('orca-sink: postOrcaWebhook の Standard Webhooks 署名送信・リトライ・非漏洩', () => {
  it('ORCA_WEBHOOK_SECRET 未設定・空・空白のみの場合は署名ヘッダを一切付与しないこと（後方互換）', async () => {
    for (const secret of [undefined, '', '   ']) {
      const capturedHeaders: Array<Record<string, string>> = [];
      const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const result = await postOrcaWebhook(makePayload(), {
        url: 'https://hook.example.test/unsigned',
        secret,
        fetch: mockFetch,
      });

      expect(result).toBe('sent');
      expect(capturedHeaders).toHaveLength(1);
      expect(capturedHeaders[0]).toEqual({ 'content-type': 'application/json' });
      expect(capturedHeaders[0]!['webhook-id']).toBeUndefined();
      expect(capturedHeaders[0]!['webhook-timestamp']).toBeUndefined();
      expect(capturedHeaders[0]!['webhook-signature']).toBeUndefined();
    }
  });

  it('whsec_<base64> 設定時に 3 ヘッダが付与され、送信 rawBody に対する Standard Webhooks 検証に合格すること', async () => {
    const captured: Array<{ headers: Record<string, string>; body: string }> = [];
    const fixedNowMs = 1_764_000_000_500;
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      captured.push({
        headers: { ...(init?.headers as Record<string, string>) },
        body: String(init?.body ?? ''),
      });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const payload = makePayload();
    const result = await postOrcaWebhook(payload, {
      url: 'https://hook.example.test/signed',
      secret: SPEC_SECRET,
      fetch: mockFetch,
      now: () => fixedNowMs,
    });

    expect(result).toBe('sent');
    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.body).toBe(JSON.stringify(payload));
    expect(req.headers['webhook-id']).toMatch(/^msg_[A-Za-z0-9_-]+$/);
    expect(req.headers['webhook-timestamp']).toBe(String(Math.floor(fixedNowMs / 1000)));
    expect(req.headers['webhook-signature']).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);

    const verified = verifyStandardWebhookSignature({
      secret: SPEC_SECRET,
      headers: req.headers,
      rawBody: req.body,
      nowSec: Math.floor(fixedNowMs / 1000),
    });
    expect(verified).toEqual({
      ok: true,
      webhookId: req.headers['webhook-id'],
      webhookTimestamp: Math.floor(fixedNowMs / 1000),
    });

    // rawBody 改ざん・別シークレットでは失敗
    expect(
      verifyStandardWebhookSignature({
        secret: SPEC_SECRET,
        headers: req.headers,
        rawBody: `${req.body} `,
        nowSec: Math.floor(fixedNowMs / 1000),
      }).ok,
    ).toBe(false);
    expect(
      verifyStandardWebhookSignature({
        secret: OTHER_SECRET,
        headers: req.headers,
        rawBody: req.body,
        nowSec: Math.floor(fixedNowMs / 1000),
      }).ok,
    ).toBe(false);
  });

  it('リトライ発生時に webhook-id を維持しつつ、現在時刻で再計算・再署名されたヘッダが毎回検証を通ること', async () => {
    const attempts: Array<{ headers: Record<string, string>; body: string; tsSec: number }> = [];
    let currentNowMs = 1_764_000_100_000;

    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = { ...(init?.headers as Record<string, string>) };
      const body = String(init?.body ?? '');
      attempts.push({ headers, body, tsSec: Math.floor(currentNowMs / 1000) });

      if (attempts.length === 1) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '2' } });
      }
      if (attempts.length === 2) {
        return new Response('unavailable', { status: 503 });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const result = await postOrcaWebhook(makePayload(), {
      url: 'https://hook.example.test/retry-signed',
      secret: SPEC_SECRET,
      maxAttempts: 3,
      fetch: mockFetch,
      now: () => currentNowMs,
      sleep: async (ms) => {
        // リトライ待機分の経過を現在時刻へ反映
        currentNowMs += Math.max(ms, 2000);
      },
      baseDelayMs: 3000,
    });

    expect(result).toBe('sent');
    expect(attempts).toHaveLength(3);

    // 3 回すべて同じ webhook-id を維持すること
    const id0 = attempts[0]!.headers['webhook-id'];
    expect(id0).toMatch(/^msg_/);
    expect(attempts[1]!.headers['webhook-id']).toBe(id0);
    expect(attempts[2]!.headers['webhook-id']).toBe(id0);

    // リトライごとに webhook-timestamp が更新され、署名も再計算されること
    expect(Number(attempts[1]!.headers['webhook-timestamp'])).toBeGreaterThan(
      Number(attempts[0]!.headers['webhook-timestamp']),
    );
    expect(Number(attempts[2]!.headers['webhook-timestamp'])).toBeGreaterThan(
      Number(attempts[1]!.headers['webhook-timestamp']),
    );
    expect(attempts[1]!.headers['webhook-signature']).not.toBe(attempts[0]!.headers['webhook-signature']);
    expect(attempts[2]!.headers['webhook-signature']).not.toBe(attempts[1]!.headers['webhook-signature']);

    // すべての試行のヘッダが Standard Webhooks 検証に合格すること
    for (const attempt of attempts) {
      const verified = verifyStandardWebhookSignature({
        secret: SPEC_SECRET,
        headers: attempt.headers,
        rawBody: attempt.body,
        nowSec: attempt.tsSec,
      });
      expect(verified).toEqual({
        ok: true,
        webhookId: id0,
        webhookTimestamp: attempt.tsSec,
      });
    }
  });

  it('成功・リトライ・4xx 破棄・全試行失敗・dry-run のいずれでもログやエラーにシークレットや署名値が漏洩しないこと', async () => {
    const logs: string[] = [];
    const secretB64 = 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
    const logger = createSafeLogger([], (line) => logs.push(line));
    const observedSignatures: string[] = [];

    // 1) dry-run
    const dryDeliver = createWebhookDeliverer({
      url: 'https://hook.example.test/secret-url-token',
      secret: SPEC_SECRET,
      dryRun: true,
      logger,
    });
    expect(await dryDeliver(makePayload())).toBe('dry-run');

    // 2) 503 → 503（全試行失敗）
    const failFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const sig = (init?.headers as Record<string, string>)['webhook-signature'];
      if (sig) observedSignatures.push(sig);
      return new Response('server error', { status: 503 });
    }) as unknown as typeof fetch;

    const failDeliver = createWebhookDeliverer({
      url: 'https://hook.example.test/secret-url-token',
      secret: SPEC_SECRET,
      dryRun: false,
      maxAttempts: 2,
      logger,
      fetch: failFetch,
      sleep: async () => {},
      baseDelayMs: 1,
    });
    expect(await failDeliver(makePayload())).toBe('failed');

    // 3) 401 破棄
    const rejectFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const sig = (init?.headers as Record<string, string>)['webhook-signature'];
      if (sig) observedSignatures.push(sig);
      return new Response('unauthorized', { status: 401 });
    }) as unknown as typeof fetch;

    expect(
      await postOrcaWebhook(makePayload(), {
        url: 'https://hook.example.test/secret-url-token',
        secret: SPEC_SECRET,
        logger,
        fetch: rejectFetch,
      }),
    ).toBe('dropped');

    // 4) 意図的にシークレットを含んだログを書いても SafeLogger がマスクすること
    logger.warn(`debug leak check ${SPEC_SECRET} ${secretB64} ${observedSignatures[0] ?? ''}`);

    const joined = logs.join('\n');
    expect(observedSignatures.length).toBeGreaterThanOrEqual(2);
    expect(joined).not.toContain(SPEC_SECRET);
    expect(joined).not.toContain(secretB64);
    expect(joined).not.toContain('secret-url-token');
    for (const sig of observedSignatures) {
      expect(joined).not.toContain(sig);
      expect(joined).not.toContain(sig.slice(3));
    }
  });
});
