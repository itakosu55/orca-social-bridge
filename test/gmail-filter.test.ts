import { describe, expect, it } from 'vitest';
import {
  createDefaultGmailFilterConfig,
  decodeRfc2047Header,
  evaluateGmailMessage,
  parseEmailAddresses,
  parseGmailFilterConfig,
  type GmailMessageMetadata,
} from '@orca-social-bridge/core';
import {
  extractGmailAttachments,
  extractGmailBodyText,
  htmlToPlainText,
  type GmailMessagePart,
} from '@orca-social-bridge/bridge-daemon';

function makeMeta(overrides: Partial<GmailMessageMetadata> = {}): GmailMessageMetadata {
  return {
    messageId: 'msg-1',
    threadId: 'thread-1',
    labelIds: ['INBOX', 'UNREAD'],
    labelNames: ['INBOX', 'UNREAD'],
    headers: [
      { name: 'From', value: 'Sender <sender@example.com>' },
      { name: 'To', value: 'ita.kosu55@gmail.com' },
      { name: 'Subject', value: 'Test Subject' },
    ],
    ...overrides,
  };
}

describe('Gmail 3層ノイズ対策フィルタ & MIME/HTML 抽出', () => {
  it('Allowlist 各条件（送信元・ドメイン/サブドメイン・転送宛先・ラベル・即時）を正しく判定すること', () => {
    const config = parseGmailFilterConfig({
      allowedSenders: ['VIP@Example.COM'],
      allowedDomains: ['osaka-u.ac.jp'],
      allowedRecipients: ['u123456@ecs.osaka-u.ac.jp', 'forwarded.example.jp'],
      allowedLabels: ['Orca/Inbox'],
      immediateLabels: ['Orca/Urgent'],
      immediateSenders: ['urgent-boss@company.jp'],
      immediateDomains: ['alert-sys.jp'],
    });
    const runtime = { ownerEmails: ['ita.kosu55@gmail.com'] };

    // 1. allowedSenders（大文字小文字無視・完全一致）
    const bySender = evaluateGmailMessage(
      makeMeta({ headers: [{ name: 'From', value: '"VIP" <vip@example.com>' }] }),
      config,
      runtime,
    );
    expect(bySender.matched).toBe(true);
    expect(bySender.immediate).toBe(false);
    expect(bySender.reason).toBe('gmail_allowlist');
    expect(bySender.matchedRules).toContain('sender:vip@example.com');

    // 2. allowedDomains（完全一致およびサブドメイン *.osaka-u.ac.jp 一致、非サブドメインは不一致）
    const bySubdomain = evaluateGmailMessage(
      makeMeta({ headers: [{ name: 'From', value: 'prof@ist.osaka-u.ac.jp' }] }),
      config,
      runtime,
    );
    expect(bySubdomain.matched).toBe(true);
    expect(bySubdomain.reason).toBe('gmail_allowlist');
    expect(bySubdomain.matchedRules).toContain('domain:osaka-u.ac.jp');

    const fakeDomain = evaluateGmailMessage(
      makeMeta({ headers: [{ name: 'From', value: 'phish@evil-osaka-u.ac.jp' }] }),
      config,
      runtime,
    );
    expect(fakeDomain.matched).toBe(false);

    // 3. allowedRecipients（大学メール転送ヘッダ Delivered-To / X-Forwarded-To / X-Forwarded-For / Resent-From / Cc）
    for (const hdrName of ['Delivered-To', 'X-Forwarded-To', 'X-Forwarded-For', 'Resent-From', 'Cc']) {
      const byForwarded = evaluateGmailMessage(
        makeMeta({
          headers: [
            { name: 'From', value: 'outside@gmail.com' },
            { name: hdrName, value: 'u123456@ecs.osaka-u.ac.jp' },
          ],
        }),
        config,
        runtime,
      );
      expect(byForwarded.matched).toBe(true);
      expect(byForwarded.reason).toBe('gmail_allowlist');
      expect(byForwarded.matchedRules).toContain('recipient:u123456@ecs.osaka-u.ac.jp');
    }

    const byForwardedDomain = evaluateGmailMessage(
      makeMeta({
        headers: [
          { name: 'From', value: 'outside@gmail.com' },
          { name: 'X-Forwarded-For', value: 'alias@sub.forwarded.example.jp ita.kosu55@gmail.com' },
        ],
      }),
      config,
      runtime,
    );
    expect(byForwardedDomain.matched).toBe(true);
    expect(byForwardedDomain.matchedRules).toContain('recipient:forwarded.example.jp');

    // 4. allowedLabels
    const byLabel = evaluateGmailMessage(
      makeMeta({
        labelIds: ['INBOX', 'Label_100'],
        labelNames: ['INBOX', 'Orca/Inbox'],
        headers: [{ name: 'From', value: 'stranger@unknown.org' }],
      }),
      config,
      runtime,
    );
    expect(byLabel.matched).toBe(true);
    expect(byLabel.immediate).toBe(false);
    expect(byLabel.reason).toBe('gmail_label');
    expect(byLabel.matchedRules).toContain('label:Orca/Inbox');

    // 5. immediateLabels / immediateSenders / immediateDomains
    const byImmLabel = evaluateGmailMessage(
      makeMeta({
        labelIds: ['INBOX', 'Label_200'],
        labelNames: ['INBOX', 'Orca/Urgent'],
        headers: [{ name: 'From', value: 'stranger@unknown.org' }],
      }),
      config,
      runtime,
    );
    expect(byImmLabel.matched).toBe(true);
    expect(byImmLabel.immediate).toBe(true);
    expect(byImmLabel.reason).toBe('gmail_immediate');

    const byImmSender = evaluateGmailMessage(
      makeMeta({ headers: [{ name: 'From', value: 'urgent-boss@company.jp' }] }),
      config,
      runtime,
    );
    expect(byImmSender.matched).toBe(true);
    expect(byImmSender.immediate).toBe(true);
    expect(byImmSender.reason).toBe('gmail_immediate');

    const byImmDomain = evaluateGmailMessage(
      makeMeta({ headers: [{ name: 'From', value: 'ops@sub.alert-sys.jp' }] }),
      config,
      runtime,
    );
    expect(byImmDomain.matched).toBe(true);
    expect(byImmDomain.immediate).toBe(true);
    expect(byImmDomain.reason).toBe('gmail_immediate');
  });

  it('優先順位ルール（Denylist最優先・ラベルバイパス・送信元バイパス・ドメイン/宛先ノイズ除外・個人直宛オプション）を検証すること', () => {
    const config = parseGmailFilterConfig({
      allowedSenders: ['important-notify@service.com'],
      allowedDomains: ['osaka-u.ac.jp'],
      allowedRecipients: ['osaka-u.ac.jp'],
      allowedLabels: ['Orca/Inbox'],
      immediateLabels: ['Orca/Urgent'],
      blockedSenders: ['spammer@osaka-u.ac.jp'],
      blockedDomains: ['blocked.osaka-u.ac.jp'],
      blockedLabels: ['Orca/Ignore'],
      includePersonalDirect: false,
    });
    const runtime = { ownerEmails: ['ita.kosu55@gmail.com'] };

    // 1a. オーナー自身の送信メール（SENT ラベルまたは From=オーナー）は常に除外
    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['SENT'],
          labelNames: ['SENT'],
          headers: [{ name: 'From', value: 'ita.kosu55@gmail.com' }],
        }),
        config,
        runtime,
      ).excluded,
    ).toBe(true);

    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['INBOX', 'Label_1'],
          labelNames: ['INBOX', 'Orca/Urgent'],
          headers: [{ name: 'From', value: 'ita.kosu55@gmail.com' }],
        }),
        config,
        runtime,
      ).excludeReason,
    ).toBe('owner_sent');

    // 1b. TRASH / SPAM は最優先除外（Orca/Urgent が付いていても除外）
    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['TRASH', 'Label_1'],
          labelNames: ['TRASH', 'Orca/Urgent'],
          headers: [{ name: 'From', value: 'important-notify@service.com' }],
        }),
        config,
        runtime,
      ).excludeReason,
    ).toBe('trash_or_spam_or_draft');

    // 1c. blocked* は allowedLabels / immediateLabels より優先して除外
    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['INBOX', 'Label_1', 'Label_2'],
          labelNames: ['INBOX', 'Orca/Urgent', 'Orca/Ignore'],
          headers: [{ name: 'From', value: 'important-notify@service.com' }],
        }),
        config,
        runtime,
      ).excludeReason,
    ).toBe('blocked_label:Orca/Ignore');

    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['INBOX', 'Label_1'],
          labelNames: ['INBOX', 'Orca/Inbox'],
          headers: [{ name: 'From', value: 'spammer@osaka-u.ac.jp' }],
        }),
        config,
        runtime,
      ).excludeReason,
    ).toBe('blocked_sender:spammer@osaka-u.ac.jp');

    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['INBOX', 'Label_1'],
          labelNames: ['INBOX', 'Orca/Inbox'],
          headers: [{ name: 'From', value: 'news@mail.blocked.osaka-u.ac.jp' }],
        }),
        config,
        runtime,
      ).excludeReason,
    ).toBe('blocked_domain:mail.blocked.osaka-u.ac.jp');

    // 2. allowedLabels / immediateLabels は自動ノイズ（CATEGORY_PROMOTIONS / List-Unsubscribe / noreply / Precedence:bulk / Auto-Submitted）をバイパス
    const labelBypass = evaluateGmailMessage(
      makeMeta({
        labelIds: ['INBOX', 'CATEGORY_PROMOTIONS', 'Label_1'],
        labelNames: ['INBOX', 'CATEGORY_PROMOTIONS', 'Orca/Inbox'],
        headers: [
          { name: 'From', value: 'noreply@newsletter.org' },
          { name: 'List-Unsubscribe', value: '<mailto:unsub@newsletter.org>' },
          { name: 'Precedence', value: 'bulk' },
          { name: 'Auto-Submitted', value: 'auto-generated' },
        ],
      }),
      config,
      runtime,
    );
    expect(labelBypass.matched).toBe(true);
    expect(labelBypass.reason).toBe('gmail_label');

    // 3. allowedSenders は allowlistSendersBypassNoise=true（既定）で自動送信ヘッダがあっても許可
    const senderBypass = evaluateGmailMessage(
      makeMeta({
        headers: [
          { name: 'From', value: 'important-notify@service.com' },
          { name: 'Auto-Submitted', value: 'auto-generated' },
        ],
      }),
      config,
      runtime,
    );
    expect(senderBypass.matched).toBe(true);
    expect(senderBypass.reason).toBe('gmail_allowlist');

    // 4. allowedDomains / allowedRecipients は excludeNoiseOnDomainOrRecipientMatch=true でメルマガ・自動配信を遮断
    const noisyDomainCases: GmailHeaderEntry[][] = [
      [{ name: 'From', value: 'noreply@osaka-u.ac.jp' }],
      [{ name: 'From', value: 'no-reply+digest@ecs.osaka-u.ac.jp' }],
      [{ name: 'From', value: 'mailer-daemon@osaka-u.ac.jp' }],
      [{ name: 'From', value: 'notifications@osaka-u.ac.jp' }],
      [
        { name: 'From', value: 'bulletin@osaka-u.ac.jp' },
        { name: 'List-Unsubscribe', value: '<https://osaka-u.ac.jp/unsub>' },
      ],
      [
        { name: 'From', value: 'bulletin@osaka-u.ac.jp' },
        { name: 'Auto-Submitted', value: 'auto-generated' },
      ],
      [
        { name: 'From', value: 'bulletin@osaka-u.ac.jp' },
        { name: 'Precedence', value: 'bulk' },
      ],
    ];
    for (const headers of noisyDomainCases) {
      const res = evaluateGmailMessage(makeMeta({ headers }), config, runtime);
      expect(res.matched).toBe(false);
      expect(res.excludeReason).toContain('noise_filtered:');
    }

    // CATEGORY_PROMOTIONS / SOCIAL / FORUMS もドメイン一致時に除外
    for (const cat of ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS']) {
      const res = evaluateGmailMessage(
        makeMeta({
          labelIds: ['INBOX', cat],
          labelNames: ['INBOX', cat],
          headers: [{ name: 'From', value: 'club@osaka-u.ac.jp' }],
        }),
        config,
        runtime,
      );
      expect(res.matched).toBe(false);
    }

    // Auto-Submitted: no は自動配信ではないためドメイン一致で許可される
    const autoNoRes = evaluateGmailMessage(
      makeMeta({
        headers: [
          { name: 'From', value: 'prof@osaka-u.ac.jp' },
          { name: 'Auto-Submitted', value: 'no' },
        ],
      }),
      config,
      runtime,
    );
    expect(autoNoRes.matched).toBe(true);

    // 5. includePersonalDirect: false 時は個人宛でも Allowlist 外は除外、true 時のみ許可
    const personalMsg = makeMeta({
      labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
      labelNames: ['INBOX', 'CATEGORY_PERSONAL'],
      headers: [
        { name: 'From', value: 'friend@gmail.com' },
        { name: 'To', value: 'ita.kosu55@gmail.com' },
      ],
    });
    expect(evaluateGmailMessage(personalMsg, config, runtime).matched).toBe(false);

    const personalEnabledCfg = { ...config, includePersonalDirect: true };
    const personalRes = evaluateGmailMessage(personalMsg, personalEnabledCfg, runtime);
    expect(personalRes.matched).toBe(true);
    expect(personalRes.reason).toBe('gmail_personal');

    // includePersonalDirect=true でも CC のみ（To なし）や List-Unsubscribe 付きは除外
    expect(
      evaluateGmailMessage(
        makeMeta({
          labelIds: ['INBOX', 'CATEGORY_PERSONAL'],
          labelNames: ['INBOX', 'CATEGORY_PERSONAL'],
          headers: [
            { name: 'From', value: 'friend@gmail.com' },
            { name: 'To', value: 'other@gmail.com' },
            { name: 'Cc', value: 'ita.kosu55@gmail.com' },
          ],
        }),
        personalEnabledCfg,
        runtime,
      ).matched,
    ).toBe(false);
  });

  it('RFC 2047 ヘッダ復号・メールアドレス抽出・HTML サニタイズ・文字数制限・添付メタ抽出が安全に動作すること', () => {
    const cfg = createDefaultGmailFilterConfig();
    expect(cfg.allowedLabels).toEqual(['Orca/Inbox']);
    expect(cfg.immediateLabels).toEqual(['Orca/Urgent']);
    expect(cfg.includePersonalDirect).toBe(false);
    expect(cfg.cancelOnArchive).toBe(true);
    expect(cfg.cancelOnRead).toBe(false);

    // RFC 2047 復号
    const utf8Subject = `=?UTF-8?B?${Buffer.from('ゼミ日程のご連絡', 'utf8').toString('base64')}?=`;
    expect(decodeRfc2047Header(utf8Subject)).toBe('ゼミ日程のご連絡');

    const parsedAddrs = parseEmailAddresses('"山田 太郎" <Taro@Example.COM>, hanako@osaka-u.ac.jp');
    expect(parsedAddrs).toEqual([
      { name: '山田 太郎', email: 'taro@example.com' },
      { name: null, email: 'hanako@osaka-u.ac.jp' },
    ]);

    // HTML サニタイズ（script / style / noscript / タグ除去・エンティティ復号）
    const dirtyHtml = `
      <html>
        <head><title>Ignored</title><style>.x { color: red; }</style></head>
        <body>
          <script type="text/javascript">alert("xss")</script>
          <p>こんにちは &amp; よろしくお願いします。</p>
          <div>コード例: &lt;script&gt;safe&lt;/script&gt;</div>
          <noscript>JS off</noscript>
          <p>改行テスト<br/>次の行</p>
        </body>
      </html>
    `;
    const sanitized = htmlToPlainText(dirtyHtml);
    expect(sanitized).not.toContain('alert("xss")');
    expect(sanitized).not.toContain('color: red');
    expect(sanitized).not.toContain('Ignored');
    expect(sanitized).toContain('こんにちは & よろしくお願いします。');
    expect(sanitized).toContain('コード例: <script>safe</script>');
    expect(sanitized).toContain('改行テスト\n次の行');

    // text/plain 優先 & text/html フォールバック & 文字数上限切り詰め & 添付メタのみ抽出
    const multipart: GmailMessagePart = {
      mimeType: 'multipart/mixed',
      parts: [
        {
          mimeType: 'multipart/alternative',
          parts: [
            {
              mimeType: 'text/plain',
              headers: [{ name: 'Content-Type', value: 'text/plain; charset=UTF-8' }],
              body: { data: Buffer.from('プレーン本文です。', 'utf8').toString('base64url') },
            },
            {
              mimeType: 'text/html',
              body: { data: Buffer.from('<p>HTML本文です。</p>', 'utf8').toString('base64url') },
            },
          ],
        },
        {
          mimeType: 'application/pdf',
          filename: '../../evil/資料.pdf',
          headers: [{ name: 'Content-Disposition', value: 'attachment; filename="資料.pdf"' }],
          body: { attachmentId: 'att-1', size: 12345 },
        },
      ],
    };

    expect(extractGmailBodyText(multipart, 'fallback snippet', 4000)).toBe('プレーン本文です。');
    expect(extractGmailAttachments(multipart)).toEqual([
      { filename: '____evil_資料.pdf', mimeType: 'application/pdf', size: 12345 },
    ]);

    // text/plain 無し時は text/html をサニタイズして使用＋文字数切り詰め
    const longHtmlOnly: GmailMessagePart = {
      mimeType: 'text/html',
      body: {
        data: Buffer.from(`<script>bad()</script><p>${'あ'.repeat(50)}</p>`, 'utf8').toString(
          'base64url',
        ),
      },
    };
    const truncated = extractGmailBodyText(longHtmlOnly, '', 10);
    expect(truncated).toBe(`${'あ'.repeat(10)}…`);
  });
});

// テストファイル内で使った型をローカルに参照するだけの補助
type GmailHeaderEntry = { name?: string; value?: string };
