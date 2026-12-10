import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT_PATH = resolve(process.cwd(), 'orca/scripts/install-to-bot.mjs');

interface InstallScriptModule {
  DEFAULT_WEBHOOK_ON_RULE: string;
  parseArgs: (argv: string[]) => Record<string, unknown>;
  resolveOrcaExecutable: (opts?: {
    platform?: NodeJS.Platform;
    env?: Record<string, string | undefined>;
    fileExists?: (path: string) => boolean;
  }) => string;
  buildInstallPlan: (opts: Record<string, unknown>) => {
    botName: string;
    botId: string | null;
    botDir: string;
    botDirResolvedBy: string;
    orcaExecutable: string;
    dryRun: boolean;
    skill: { src: string; dest: string };
    mcp: { name: string; entryPath: string; command: string; normalizedDetail: string; orcaArgs: string[] } | null;
    automation: { name: string; onRule: string; orcaArgs: string[] } | null;
    postSteps: string[];
  };
  executeInstall: (
    plan: ReturnType<InstallScriptModule['buildInstallPlan']>,
    deps?: {
      execFileSync?: (file: string, args: string[], options?: Record<string, unknown>) => string;
      fileExists?: (path: string) => boolean;
    },
  ) => {
    ok: boolean;
    dryRun: boolean;
    actions: Array<{ step: string; status: string; dest?: string; name?: string; id?: string | null }>;
  };
}

async function loadScriptModule(): Promise<InstallScriptModule> {
  return (await import(pathToFileURL(SCRIPT_PATH).href)) as InstallScriptModule;
}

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
      expect(result.plan.automation.onRule).toContain('subject-from=body.conversationKey');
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

  it('日本語 Bot 名とディレクトリ名が一致しない場合も bot.json から正しい実ホームを解決すること（ゴミフォルダを無視）', () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-botjson-'));
    try {
      const realBotDir = join(fakeOrcaHome, 'bots', 'bot');
      const otherBotDir = join(fakeOrcaHome, 'bots', 'bot-dev-antigravity');
      const strayDir = join(fakeOrcaHome, 'bots', '連絡対応');
      mkdirSync(realBotDir, { recursive: true });
      mkdirSync(otherBotDir, { recursive: true });
      mkdirSync(join(strayDir, 'skills'), { recursive: true });

      writeFileSync(
        join(realBotDir, 'bot.json'),
        JSON.stringify({ id: '894f2116-34b2-4157-923d-29b27fe635a9', name: '連絡対応', agent: 'antigravity' }),
        'utf8',
      );
      writeFileSync(
        join(otherBotDir, 'bot.json'),
        JSON.stringify({ id: 'c5d41235-7bc9-4ecb-9027-aaf8af84907e', name: 'Bot Dev (Antigravity)', agent: 'antigravity' }),
        'utf8',
      );

      const stdout = execFileSync(
        process.execPath,
        [SCRIPT_PATH, '--bot', '連絡対応', '--dry-run', '--orca-home', fakeOrcaHome, '--json'],
        { encoding: 'utf8' },
      );

      const result = JSON.parse(stdout) as {
        ok: boolean;
        plan: {
          botName: string;
          botId: string | null;
          botDir: string;
          botDirResolvedBy: string;
          skill: { dest: string };
          automation: { onRule: string; orcaArgs: string[] };
        };
      };

      expect(result.ok).toBe(true);
      expect(result.plan.botName).toBe('連絡対応');
      expect(result.plan.botId).toBe('894f2116-34b2-4157-923d-29b27fe635a9');
      expect(result.plan.botDir).toBe(realBotDir);
      expect(result.plan.botDirResolvedBy).toBe('bot.json');
      expect(result.plan.skill.dest).toBe(join(realBotDir, 'skills', 'social-reply-assistant', 'SKILL.md'));

      // Orca CLI 仕様に準拠した webhook.call ルールが生成されること
      expect(result.plan.automation.onRule).toBe(
        'webhook.call where="body.platform = discord" subject-from=body.conversationKey pick=body.platform,body.scope,body.reason,body.guild.name,body.channel.name,body.messages,body.recentContext,body.timing',
      );
      expect(result.plan.automation.onRule).not.toContain('==');
      expect(result.plan.automation.orcaArgs).toEqual(
        expect.arrayContaining(['automations', 'create', '--bot', '894f2116-34b2-4157-923d-29b27fe635a9', '--on', result.plan.automation.onRule, '--results-to', 'chat']),
      );
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });

  it('実 Bot が存在する環境で未登録の Bot 名を指定した場合は明確なエラーを返すこと', async () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-missing-bot-'));
    try {
      const realBotDir = join(fakeOrcaHome, 'bots', 'bot');
      mkdirSync(realBotDir, { recursive: true });
      writeFileSync(join(realBotDir, 'bot.json'), JSON.stringify({ id: 'bot-1', name: '連絡対応' }), 'utf8');

      const mod = await loadScriptModule();
      const opts = mod.parseArgs(['--bot', '存在しないBot', '--orca-home', fakeOrcaHome, '--dry-run']);
      expect(() => mod.buildInstallPlan(opts)).toThrow(/存在しないBot/);
      expect(() => mod.buildInstallPlan(opts)).toThrow(/連絡対応/);
      expect(() => mod.buildInstallPlan(opts)).toThrow(/--bot-dir/);
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });

  it('--bot-dir オプションで配置先ディレクトリを明示上書きできること', async () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-override-'));
    const customDir = join(fakeOrcaHome, 'custom-bot-home');
    try {
      const mod = await loadScriptModule();
      const opts = mod.parseArgs(['--bot', '連絡対応', '--bot-dir', customDir, '--orca-home', fakeOrcaHome, '--dry-run']);
      const plan = mod.buildInstallPlan(opts);
      expect(plan.botDir).toBe(resolve(customDir));
      expect(plan.botDirResolvedBy).toBe('bot-dir');
      expect(plan.skill.dest).toBe(join(resolve(customDir), 'skills', 'social-reply-assistant', 'SKILL.md'));
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });

  it('Windows では orca.cmd ではなくネイティブの orca.exe を優先解決すること', async () => {
    const mod = await loadScriptModule();
    const expectedFromPath = join('C:\\Tools\\orca\\bin', 'orca.exe');
    const resolvedFromPath = mod.resolveOrcaExecutable({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32;C:\\Tools\\orca\\bin' },
      fileExists: (p) => p === expectedFromPath,
    });
    expect(resolvedFromPath).toBe(expectedFromPath);

    const expectedFromLocalAppData = join('C:\\Users\\demo\\AppData\\Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
    const resolvedFromLocalAppData = mod.resolveOrcaExecutable({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
      fileExists: (p) => p === expectedFromLocalAppData,
    });
    expect(resolvedFromLocalAppData).toBe(expectedFromLocalAppData);

    const resolvedLinux = mod.resolveOrcaExecutable({
      platform: 'linux',
      env: { PATH: '/usr/local/bin' },
      fileExists: () => true,
    });
    expect(resolvedLinux).toBe('orca');
  });

  it('executeInstall は既存 MCP / Automation の重複登録を回避しつつ不足ステップのみ実行すること', async () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-exec-'));
    try {
      const realBotDir = join(fakeOrcaHome, 'bots', 'bot');
      mkdirSync(realBotDir, { recursive: true });
      writeFileSync(
        join(realBotDir, 'bot.json'),
        JSON.stringify({ id: '894f2116-34b2-4157-923d-29b27fe635a9', name: '連絡対応' }),
        'utf8',
      );

      const mod = await loadScriptModule();
      const opts = mod.parseArgs(['--bot', '連絡対応', '--orca-home', fakeOrcaHome]);
      const plan = mod.buildInstallPlan(opts);

      const invokedCalls: Array<{ file: string; args: string[] }> = [];
      const res = mod.executeInstall(plan, {
        fileExists: () => true,
        execFileSync: (file, args) => {
          invokedCalls.push({ file, args });
          if (args[0] === 'bot' && args[1] === 'tools' && args.includes('--json')) {
            // MCP は既に同一コマンドで登録済みを模擬
            return JSON.stringify({
              ok: true,
              result: {
                own: [{ name: 'orca-social-bridge', detail: plan.mcp?.normalizedDetail }],
              },
            });
          }
          if (args[0] === 'automations' && args[1] === 'list' && args.includes('--json')) {
            // Automation は未作成を模擬
            return JSON.stringify({ ok: true, result: { automations: [] } });
          }
          return '';
        },
      });

      expect(res.ok).toBe(true);
      expect(existsSync(join(realBotDir, 'skills', 'social-reply-assistant', 'SKILL.md'))).toBe(true);
      expect(res.actions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ step: 'skill', status: 'installed' }),
          expect.objectContaining({ step: 'mcp', status: 'already-installed' }),
          expect.objectContaining({ step: 'automation', status: 'installed' }),
        ]),
      );

      // bot tools add はスキップされ、automations create のみ実行されたこと
      const addCalls = invokedCalls.filter((c) => c.args[0] === 'bot' && c.args[1] === 'tools' && c.args[2] === 'add');
      const createCalls = invokedCalls.filter((c) => c.args[0] === 'automations' && c.args[1] === 'create');
      expect(addCalls).toHaveLength(0);
      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]?.args).toContain(mod.DEFAULT_WEBHOOK_ON_RULE);

      // レガシー (--bot name) 登録が存在する場合は tools rm 後に新 (--bot-id uuid) で置き換えること
      const upgradeCalls: Array<{ file: string; args: string[] }> = [];
      const upgradeRes = mod.executeInstall(plan, {
        fileExists: () => true,
        execFileSync: (file, args) => {
          upgradeCalls.push({ file, args });
          if (args[0] === 'bot' && args[1] === 'tools' && args.includes('--json')) {
            return JSON.stringify({
              ok: true,
              result: {
                own: [
                  {
                    name: 'orca-social-bridge',
                    detail: `/usr/bin/node ${plan.mcp?.entryPath} --db-file legacy.sqlite --bot 連絡対応`,
                  },
                ],
              },
            });
          }
          if (args[0] === 'automations' && args[1] === 'list' && args.includes('--json')) {
            return JSON.stringify({ ok: true, result: { automations: [{ id: 'a-1', name: plan.automation?.name, bot: { botId: '894f2116-34b2-4157-923d-29b27fe635a9' } }] } });
          }
          return '';
        },
      });
      expect(upgradeRes.actions).toEqual(
        expect.arrayContaining([expect.objectContaining({ step: 'mcp', status: 'updated' })]),
      );
      expect(
        upgradeCalls.some((c) => c.args[0] === 'bot' && c.args[1] === 'tools' && c.args[2] === 'rm' && c.args[3] === 'orca-social-bridge'),
      ).toBe(true);
      expect(
        upgradeCalls.some((c) => c.args[0] === 'bot' && c.args[1] === 'tools' && c.args[2] === 'add'),
      ).toBe(true);
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });

  it('Phase 2: 既定で --db-file (data/bridge.sqlite) を使い、明示指定 --db-file / レガシー --history-file も正しく構築すること', async () => {
    const fakeOrcaHome = mkdtempSync(join(tmpdir(), 'osb-orca-dbfile-'));
    try {
      const mod = await loadScriptModule();

      const defaultPlan = mod.buildInstallPlan(
        mod.parseArgs(['--bot', '連絡対応', '--orca-home', fakeOrcaHome, '--dry-run']),
      );
      expect(defaultPlan.mcp?.command).toContain('--db-file');
      expect(defaultPlan.mcp?.command).toContain('bridge.sqlite');

      const customDb = join(fakeOrcaHome, 'custom.sqlite');
      const customPlan = mod.buildInstallPlan(
        mod.parseArgs(['--bot', '連絡対応', '--orca-home', fakeOrcaHome, '--db-file', customDb, '--dry-run']),
      );
      expect(customPlan.mcp?.command).toContain(`--db-file "${resolve(customDb)}"`);

      const legacyJson = join(fakeOrcaHome, 'legacy.json');
      const legacyPlan = mod.buildInstallPlan(
        mod.parseArgs(['--bot', '連絡対応', '--orca-home', fakeOrcaHome, '--history-file', legacyJson, '--dry-run']),
      );
      expect(legacyPlan.mcp?.command).toContain(`--history-file "${resolve(legacyJson)}"`);

      // bot.json with UUID id emits --bot-id "<uuid>" in MCP command
      const botDir = join(fakeOrcaHome, 'bots', 'osaka');
      mkdirSync(botDir, { recursive: true });
      const osakaUuid = '88013dff-a4ab-47d6-868a-5f48c540d483';
      writeFileSync(join(botDir, 'bot.json'), JSON.stringify({ id: osakaUuid, name: '大阪大学' }), 'utf8');
      const uuidPlan = mod.buildInstallPlan(
        mod.parseArgs(['--bot', '大阪大学', '--orca-home', fakeOrcaHome, '--dry-run']),
      );
      expect(uuidPlan.botId).toBe(osakaUuid);
      expect(uuidPlan.mcp?.command).toContain(`--bot-id "${osakaUuid}"`);
    } finally {
      rmSync(fakeOrcaHome, { recursive: true, force: true });
    }
  });
});
