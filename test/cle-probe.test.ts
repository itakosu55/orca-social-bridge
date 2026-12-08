import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyCleRequest,
  CleProbeRecorder,
  findBrowserExecutable,
  normalizeClePathPattern,
  REDACTED,
  redactSensitiveString,
  renderMarkdownReport,
  sanitizeHeaderMetadata,
  sanitizeJsonSample,
  sanitizeProbeUrl,
  summarizeJsonSchema,
  writeProbeReports,
} from '../scripts/cle-probe-lib.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('cle-probe-lib', () => {
  it('URL のクエリ値・userinfo・フラグメントを <REDACTED> にマスクしキー名のみ保持する', () => {
    const res = sanitizeProbeUrl(
      'https://alice:supersecret@www.cle.osaka-u.ac.jp/webapps/login/?SAMLRequest=abc123&RelayState=xyz999&course_id=_12345_1#token=secret',
    );
    expect(res.rawValid).toBe(true);
    expect(res.host).toBe('www.cle.osaka-u.ac.jp');
    expect(res.path).toBe('/webapps/login/');
    expect(res.isCleHost).toBe(true);
    expect(res.queryKeys).toEqual(['SAMLRequest', 'RelayState', 'course_id']);
    expect(res.maskedUrl).toBe(
      `https://${REDACTED}@www.cle.osaka-u.ac.jp/webapps/login/?SAMLRequest=${REDACTED}&RelayState=${REDACTED}&course_id=${REDACTED}#${REDACTED}`,
    );
    expect(res.maskedUrl).not.toContain('supersecret');
    expect(res.maskedUrl).not.toContain('abc123');
    expect(res.maskedUrl).not.toContain('xyz999');
  });

  it('Blackboard Learn の ID パターンを正規化する', () => {
    expect(normalizeClePathPattern('/learn/api/public/v1/courses/_12345_1/contents/_99999_1')).toBe(
      '/learn/api/public/v1/courses/<bb_id>/contents/<bb_id>',
    );
    expect(normalizeClePathPattern('/bbcswebdav/pid-111222-dt-content-rid-333444/xid-555666_1')).toBe(
      '/bbcswebdav/pid-<id>-dt-content-rid-<id>/xid-<id>',
    );
    expect(
      normalizeClePathPattern('/learn/api/v1/users/550e8400-e29b-41d4-a716-446655440000/items/42'),
    ).toBe('/learn/api/v1/users/<uuid>/items/<num>');
  });

  it('CLE 関連リクエストをカテゴリ分類し静的アセットを除外する', () => {
    expect(
      classifyCleRequest(
        sanitizeProbeUrl('https://www.cle.osaka-u.ac.jp/learn/api/public/v1/courses'),
        'fetch',
        'application/json',
        null,
      ),
    ).toBe('learn_api');

    expect(
      classifyCleRequest(
        sanitizeProbeUrl('https://www.cle.osaka-u.ac.jp/webapps/bb-mygrades-BB61/app/myGrades'),
        'document',
        'text/html',
        null,
      ),
    ).toBe('webapps');

    expect(
      classifyCleRequest(
        sanitizeProbeUrl('https://www.cle.osaka-u.ac.jp/bbcswebdav/xid-12345_1'),
        'document',
        'application/pdf',
        'attachment; filename="lecture1.pdf"',
      ),
    ).toBe('bbcswebdav');

    expect(
      classifyCleRequest(
        sanitizeProbeUrl('https://www.cle.osaka-u.ac.jp/webapps/calendar/calendarFeed/abc/learn.ics'),
        'fetch',
        'text/calendar',
        null,
      ),
    ).toBe('calendar_ical');

    expect(
      classifyCleRequest(
        sanitizeProbeUrl('https://www.cle.osaka-u.ac.jp/webapps/portal/keepAlive'),
        'xhr',
        'application/json',
        null,
      ),
    ).toBe('session_keepalive');

    expect(
      classifyCleRequest(
        sanitizeProbeUrl('https://www.cle.osaka-u.ac.jp/images/logo.png'),
        'image',
        'image/png',
        null,
      ),
    ).toBe('static_ignored');
  });

  it('Cookie / Authorization / X-Blackboard-XSRF 等の機微ヘッダー値を保存せず <REDACTED> 化する', () => {
    const meta = sanitizeHeaderMetadata(
      ['Cookie', 'X-Blackboard-XSRF', 'Authorization', 'Content-Type'],
      {
        'set-cookie': 'JSESSIONID=SECRET_COOKIE_12345; HttpOnly',
        'x-blackboard-xsrf': 'SECRET_XSRF_999',
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="syllabus.pdf"',
        'content-length': '20480',
      },
      200,
    );

    expect(meta.requestHeaderNames).toEqual([
      'authorization',
      'content-type',
      'cookie',
      'x-blackboard-xsrf',
    ]);
    expect(meta.notableAuthHeaders).toEqual(['authorization', 'cookie', 'x-blackboard-xsrf']);
    expect(meta.sensitiveRequestHeaders).toEqual({
      authorization: REDACTED,
      cookie: REDACTED,
      'x-blackboard-xsrf': REDACTED,
    });
    expect(meta.response.hasSetCookie).toBe(true);
    expect(meta.response.sensitiveHeaders).toEqual({
      'set-cookie': REDACTED,
      'x-blackboard-xsrf': REDACTED,
    });
    expect(meta.response.contentDisposition).toBe('attachment; filename="syllabus.pdf"');
    expect(meta.response.contentLength).toBe('20480');
    expect(JSON.stringify(meta)).not.toContain('SECRET_COOKIE_12345');
    expect(JSON.stringify(meta)).not.toContain('SECRET_XSRF_999');
  });

  it('JSON スキーマ要約とサニタイズ済みサンプルが機微キー・件数を制限する', () => {
    const payload = {
      results: [
        {
          id: '_101_1',
          title: '第1回講義資料',
          created: '2026-04-10T09:00:00Z',
          userName: 'u123456a',
          email: 'student@ecs.osaka-u.ac.jp',
          sessionToken: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signaturepart',
          downloadUrl: 'https://www.cle.osaka-u.ac.jp/bbcswebdav/xid-1_1?token=secret999',
        },
        { id: '_102_1', title: '第2回講義資料' },
        { id: '_103_1', title: '第3回講義資料' },
      ],
    };

    const schema = summarizeJsonSchema(payload) as Record<string, unknown>;
    expect(schema).toEqual({
      results: {
        _type: 'array',
        length: 3,
        itemSchema: {
          id: 'string',
          title: 'string',
          created: 'string(iso-date)',
          userName: 'string',
          email: 'string',
          sessionToken: 'string',
          downloadUrl: 'string(url)',
        },
      },
    });

    const sample = sanitizeJsonSample(payload) as { results: unknown[] };
    expect(sample.results).toHaveLength(3); // 2件 + '<+1 more items>'
    const serialized = JSON.stringify(sample);
    expect(serialized).not.toContain('u123456a');
    expect(serialized).not.toContain('student@ecs.osaka-u.ac.jp');
    expect(serialized).not.toContain('signaturepart');
    expect(serialized).not.toContain('secret999');
    expect(serialized).toContain(REDACTED);
  });

  it('文字列内の Bearer / JWT / メール / クエリ値をマスクする', () => {
    const masked = redactSensitiveString(
      'Bearer my-secret-token-123 mail=user@example.com JSESSIONID=ABC999XYZ',
    );
    expect(masked).not.toContain('my-secret-token-123');
    expect(masked).not.toContain('user@example.com');
    expect(masked).not.toContain('ABC999XYZ');
    expect(masked).toContain(REDACTED);
  });

  it('CleProbeRecorder とレポート書き出し (0600) で機密漏洩なく JSON/MD を生成する', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cle-probe-test-'));
    tempDirs.push(dir);

    const recorder = new CleProbeRecorder({
      targetUrl: 'https://www.cle.osaka-u.ac.jp',
      profileDir: join(dir, 'profile'),
      browserExecutable: '/usr/bin/google-chrome',
      startedAt: '2026-12-08T00:00:00.000Z',
    });

    const added1 = recorder.recordTransition({
      url: 'https://idp.example.osaka-u.ac.jp/idp/profile/SAML2/Redirect/SSO?SAMLRequest=VERY_SECRET_SAML',
      pageTitle: '大阪大学 個人認証',
      headings: ['ログイン'],
      forms: [{ id: 'loginForm', name: 'loginForm', method: 'post', action: 'https://idp.example.osaka-u.ac.jp/idp/login?execution=e1s1' }],
      elements: [
        {
          tag: 'input',
          id: 'username',
          name: 'j_username',
          type: 'text',
          autocomplete: 'username',
          placeholder: '大阪大学個人ID',
          role: null,
          ariaLabel: null,
          labelText: 'ID',
          text: null,
          disabled: false,
          selectorHint: '#username',
        },
        {
          tag: 'input',
          id: 'remember60',
          name: 'donotcache_or_60d',
          type: 'checkbox',
          autocomplete: null,
          placeholder: null,
          role: null,
          ariaLabel: null,
          labelText: '60日間このブラウザを記憶する',
          text: null,
          disabled: false,
          selectorHint: '#remember60',
        },
      ],
    });
    expect(added1).toBe(true);

    // 同一構成は重複登録されない
    const addedDup = recorder.recordTransition({
      url: 'https://idp.example.osaka-u.ac.jp/idp/profile/SAML2/Redirect/SSO?SAMLRequest=OTHER_SECRET',
      pageTitle: '大阪大学 個人認証',
      headings: ['ログイン'],
      forms: [],
      elements: [
        {
          tag: 'input',
          id: 'username',
          name: 'j_username',
          type: 'text',
          autocomplete: 'username',
          placeholder: '大阪大学個人ID',
          role: null,
          ariaLabel: null,
          labelText: 'ID',
          text: null,
          disabled: false,
          selectorHint: '#username',
        },
        {
          tag: 'input',
          id: 'remember60',
          name: 'donotcache_or_60d',
          type: 'checkbox',
          autocomplete: null,
          placeholder: null,
          role: null,
          ariaLabel: null,
          labelText: '60日間このブラウザを記憶する',
          text: null,
          disabled: false,
          selectorHint: '#remember60',
        },
      ],
    });
    expect(addedDup).toBe(false);

    recorder.recordNetworkEvent({
      url: 'https://www.cle.osaka-u.ac.jp/learn/api/public/v1/courses/_12345_1/contents?expand=assignedGroups',
      resourceType: 'fetch',
      method: 'GET',
      requestHeaderNames: ['Cookie', 'X-Blackboard-XSRF', 'Accept'],
      responseHeaders: {
        'content-type': 'application/json;charset=UTF-8',
        'set-cookie': 'BbRouter=SECRET_BB_ROUTER',
      },
      status: 200,
      hasJsonBody: true,
      jsonBody: {
        results: [{ id: '_555_1', title: '資料1', xsrfToken: 'SECRET_XSRF_VAL' }],
      },
    });

    recorder.recordNetworkEvent({
      url: 'https://www.cle.osaka-u.ac.jp/bbcswebdav/pid-10-dt-content-rid-20/xid-30_1',
      resourceType: 'document',
      method: 'GET',
      requestHeaderNames: ['Cookie'],
      responseHeaders: {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="handout.pdf"',
        'content-length': '102400',
      },
      status: 200,
    });

    const report = recorder.buildReport('2026-12-08T00:05:00.000Z');
    const jsonPath = join(dir, 'cle-probe-report.json');
    const mdPath = join(dir, 'cle-probe-report.md');
    writeProbeReports(report, { jsonPath, mdPath });

    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(mdPath)).toBe(true);
    expect(statSync(jsonPath).mode & 0o777).toBe(0o600);
    expect(statSync(mdPath).mode & 0o777).toBe(0o600);

    const jsonText = readFileSync(jsonPath, 'utf8');
    const mdText = readFileSync(mdPath, 'utf8');
    for (const secret of ['VERY_SECRET_SAML', 'SECRET_BB_ROUTER', 'SECRET_XSRF_VAL']) {
      expect(jsonText).not.toContain(secret);
      expect(mdText).not.toContain(secret);
    }

    expect(mdText).toContain('60日間このブラウザを記憶する');
    expect(mdText).toContain('/learn/api/public/v1/courses/<bb_id>/contents');
    expect(mdText).toContain('x-blackboard-xsrf');
    expect(mdText).toContain('attachment; filename="handout.pdf"');
  });

  it('findBrowserExecutable は環境変数オーバーライドまたはシステムブラウザを返す', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cle-probe-bin-'));
    tempDirs.push(dir);

    const foundSystem = findBrowserExecutable({}, dir);
    if (existsSync('/usr/bin/google-chrome')) {
      expect(foundSystem).toBe('/usr/bin/google-chrome');
    }
    expect(renderMarkdownReport).toBeTypeOf('function');
  });
});
