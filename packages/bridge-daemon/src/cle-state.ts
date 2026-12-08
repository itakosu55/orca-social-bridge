// 大阪大学 CLE 状態ファイル・設定・クレデンシャル・ブラウザ探索・排他ロック管理
// セキュリティ制約: クレデンシャル (username / password) はログ・SQLite・状態 JSON・Webhook へ一切出力しない。

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { CleAuthState, SafeLogger } from '@orca-social-bridge/core';

export const DEFAULT_CLE_BASE_URL = 'https://www.cle.osaka-u.ac.jp';

export interface CleCredentials {
  username: string;
  password: string;
}

export interface CleUserConfig {
  termIds: string[];
  courseIds: string[];
  excludedCourseIds: string[];
  includePastTerms: boolean;
}

export interface ClePollerState {
  version: 1;
  authState: CleAuthState;
  authStateUpdatedAt: string | null;
  authStateReason: string | null;
  notifiedAuthState: CleAuthState | null;
  lastReauthAt: string | null;
  lastSyncAt: string | null;
  lastDailySyncAt: string | null;
  lastDailySyncDateJst: string | null;
  lastGlobalSyncAtMs: number | null;
  lastCourseSyncAtMs: Record<string, number>;
  lastError: string | null;
}

export function createDefaultClePollerState(): ClePollerState {
  return {
    version: 1,
    authState: 'ok',
    authStateUpdatedAt: null,
    authStateReason: null,
    notifiedAuthState: null,
    lastReauthAt: null,
    lastSyncAt: null,
    lastDailySyncAt: null,
    lastDailySyncDateJst: null,
    lastGlobalSyncAtMs: null,
    lastCourseSyncAtMs: {},
    lastError: null,
  };
}

export function createDefaultCleUserConfig(): CleUserConfig {
  return {
    termIds: [],
    courseIds: [],
    excludedCourseIds: [],
    includePastTerms: false,
  };
}

function isValidAuthState(v: unknown): v is CleAuthState {
  return v === 'ok' || v === 'mfa_required' || v === 'auth_failed';
}

export function loadClePollerState(filePath: string, logger?: SafeLogger): ClePollerState {
  const defaults = createDefaultClePollerState();
  if (!existsSync(filePath)) return defaults;

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;

    const lastCourseSyncAtMs: Record<string, number> = {};
    if (
      raw.lastCourseSyncAtMs &&
      typeof raw.lastCourseSyncAtMs === 'object' &&
      !Array.isArray(raw.lastCourseSyncAtMs)
    ) {
      for (const [k, v] of Object.entries(raw.lastCourseSyncAtMs as Record<string, unknown>)) {
        if (k && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          lastCourseSyncAtMs[k] = v;
        }
      }
    }

    return {
      version: 1,
      authState: isValidAuthState(raw.authState) ? raw.authState : 'ok',
      authStateUpdatedAt: typeof raw.authStateUpdatedAt === 'string' ? raw.authStateUpdatedAt : null,
      authStateReason: typeof raw.authStateReason === 'string' ? raw.authStateReason : null,
      notifiedAuthState: isValidAuthState(raw.notifiedAuthState) ? raw.notifiedAuthState : null,
      lastReauthAt: typeof raw.lastReauthAt === 'string' ? raw.lastReauthAt : null,
      lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
      lastDailySyncAt: typeof raw.lastDailySyncAt === 'string' ? raw.lastDailySyncAt : null,
      lastDailySyncDateJst:
        typeof raw.lastDailySyncDateJst === 'string' ? raw.lastDailySyncDateJst : null,
      lastGlobalSyncAtMs:
        typeof raw.lastGlobalSyncAtMs === 'number' && Number.isFinite(raw.lastGlobalSyncAtMs)
          ? raw.lastGlobalSyncAtMs
          : null,
      lastCourseSyncAtMs,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
    };
  } catch (err) {
    logger?.warn(
      `CLE 状態ファイルの読み込みに失敗したため既定状態で開始します (${filePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return defaults;
  }
}

export function saveClePollerStateAtomic(filePath: string, state: ClePollerState): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function parseStringArraySafe(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function loadCleUserConfig(filePath: string, logger?: SafeLogger): CleUserConfig {
  const defaults = createDefaultCleUserConfig();
  if (!existsSync(filePath)) return defaults;

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
    return {
      termIds: parseStringArraySafe(raw.termIds),
      courseIds: parseStringArraySafe(raw.courseIds),
      excludedCourseIds: parseStringArraySafe(raw.excludedCourseIds),
      includePastTerms: raw.includePastTerms === true,
    };
  } catch (err) {
    logger?.warn(
      `CLE 設定ファイルの読み込みに失敗したため既定設定を使用します (${filePath}): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return defaults;
  }
}

export function loadCleCredentials(
  filePath: string,
  logger?: SafeLogger,
): { ok: true; credentials: CleCredentials } | { ok: false; reason: string } {
  if (!existsSync(filePath)) {
    return { ok: false, reason: 'credentials_file_missing' };
  }
  try {
    const rawText = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'credentials_invalid_format' };
    }
    const username = typeof parsed.username === 'string' ? parsed.username.trim() : '';
    const password = typeof parsed.password === 'string' ? parsed.password : '';
    if (!username || !password) {
      return { ok: false, reason: 'credentials_empty' };
    }
    logger?.registerSecret(password);
    logger?.registerSecret(username);
    return { ok: true, credentials: { username, password } };
  } catch {
    return { ok: false, reason: 'credentials_parse_error' };
  }
}

export function ensurePrivateProfileDir(profileDir: string): string {
  const resolved = resolve(profileDir);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  chmodSync(resolved, 0o700);
  return resolved;
}

export function findCleBrowserExecutable(
  explicitPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDirPath: string = homedir(),
): string | null {
  const override =
    explicitPath?.trim() ||
    env.CLE_BROWSER_PATH?.trim() ||
    env.CLE_PROBE_BROWSER_PATH?.trim() ||
    env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (override && existsSync(override)) {
    return override;
  }

  const linuxPwRoot = join(homeDirPath, '.cache', 'ms-playwright');
  if (existsSync(linuxPwRoot)) {
    const dirs = readdirSync(linuxPwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const candidate = join(linuxPwRoot, dir, rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 永続ブラウザプロファイルへの同時アクセスを防ぐファイルベース排他ロック。
 */
export function acquireCleProfileLock(profileDir: string): () => void {
  const resolved = resolve(profileDir);
  mkdirSync(dirname(resolved), { recursive: true, mode: 0o700 });
  const lockPath = `${resolved}.lock`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      writeFileSync(fd, `${process.pid}\n`, 'utf8');
      closeSync(fd);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try {
          if (existsSync(lockPath)) {
            const ownerPid = Number(readFileSync(lockPath, 'utf8').trim());
            if (ownerPid === process.pid || !isPidAlive(ownerPid)) {
              unlinkSync(lockPath);
            }
          }
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err;
      }
      // 既存ロックのプロセスが既に終了していれば古いロックを回収する
      try {
        const rawPid = Number(readFileSync(lockPath, 'utf8').trim());
        if (!isPidAlive(rawPid)) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // 読み取り中に消えた場合も含め再試行
      }
      throw new Error(`CLE ブラウザプロファイルが別プロセスで使用中です (${lockPath})`);
    }
  }

  throw new Error(`CLE ブラウザプロファイルロックの取得に失敗しました (${lockPath})`);
}
