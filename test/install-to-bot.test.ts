import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT_PATH = resolve(process.cwd(), 'orca/scripts/install-to-bot.mjs');

describe('orca/scripts/install-to-bot.mjs', () => {
  it('--dry-run でライブ環境を変更せずにスキル配置・MCP登録・Automation作成計画と Copy URL 手順を出力すること', () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-dryrun-'));
    try {
      const stdout = execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--bot', '連絡対応', '--dry-run', '--orca-home', fakeOrcaHome, '--json'],
        { encoding: 'utf8' },
      );

      const result = JSON.parse(stdout) as {
        ok: boolean;
        dryRun: boolean;
        plan: {
          botName: string;
          skill: { dest: string };
          mcp: { name: string; orcaArgs: string[] };
          automation: { name: string; onRule: string; orcaArgs: string[] };
          postSteps: string[];
        };
      };

      expect(result.ok).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(result.plan.botName).toBe('連絡対応');
      expect(result.plan.skill.dest).toContain('social-reply-assistant');
      expect(result.plan.mcp.orcaArgs).toEqual(expect.arrayContaining(['bot', 'tools', 'add', '--bot', '連絡対応']));
      expect(result.plan.automation.onRule).toContain('webhook.call');
      expect(result.plan.automation.onRule).toContain('subject-from=conversationKey');
      expect(result.plan.postSteps.join('\n')).toContain('Copy URL');

      // dry-run なのでファイルは一切作成されていないこと
      expect(existsSync(result.plan.skill.dest)).toBe(false);
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });

  it('一時ディレクトリ指定でスキルファイル配置のみ安全に実行できること', () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-skillonly-'));
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--bot', 'テストBot', '--orca-home', fakeOrcaHome, '--skip-mcp', '--skip-automation'],
        { encoding: 'utf8' },
      );

      const installedSkill = join(fakeOrcaHome, 'bots', 'テストBot', 'skills', 'social-reply-assistant', 'SKILL.md');
      expect(existsSync(installedSkill)).toBe(true);
      const content = readFileSync(installedSkill, 'utf8');
      expect(content).toContain('自動送信');
      expect(content).toContain('信頼できないデータ');
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });
});
