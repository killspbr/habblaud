// Instalador do conector do Devin (scripts/devin-install.ts): planos puros e o comando de verdade sobre uma
// configuração em pasta temporária (HABBLAUD_DEVIN_CONFIG/--config; nunca toca no %APPDATA% de verdade).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configPath,
  defaultAgentsRoot,
  defaultRoom,
  EVENTS,
  hookCommand,
  hookEntry,
  installedHooks,
  isOurHook,
  parseArgs,
  planInstall,
  planUninstall,
  quoteCommandWord,
  run,
  scriptPathOf,
  type RunOptions,
} from '../../scripts/devin-install';
import { tempDir } from './fixtures';

const OPTS = { port: 4748, room: 'C:/Users/claud/OpenBot/Devin', agentsRoot: 'C:/Users/claud/OpenBot/Agents' };
const COMMAND = hookCommand('node', '/repo/habblaud/scripts/devin-hook.mjs', OPTS, 'linux');
const ENTRY = hookEntry(COMMAND);
const SECURITY = { type: 'command', command: '"python" "security/devin_security_hook.py"', timeout: 6 };

describe('devin-install.ts (funções puras)', () => {
  it('caminhos padrão da configuração, da sala e da raiz do OpenBot', () => {
    expect(configPath({ APPDATA: 'C:/Users/u/AppData/Roaming' }, 'C:/Users/u', 'win32')).toBe(join('C:/Users/u/AppData/Roaming', 'devin', 'config.json'));
    expect(configPath({ XDG_CONFIG_HOME: '/xdg' }, '/home/u', 'linux')).toBe(join('/xdg', 'devin', 'config.json'));
    expect(configPath({}, '/home/u', 'linux')).toBe(join('/home/u', '.config', 'devin', 'config.json'));
    expect(defaultRoom('/home/u')).toBe(join('/home/u', 'OpenBot', 'Devin'));
    expect(defaultAgentsRoot('/home/u')).toBe(join('/home/u', 'OpenBot', 'Agents'));
  });

  it('comando e entrada do hook: porta, sala e raiz ficam fixas na instalação', () => {
    expect(COMMAND).toBe('node "/repo/habblaud/scripts/devin-hook.mjs" --port 4748 --room "C:/Users/claud/OpenBot/Devin" --agents-root "C:/Users/claud/OpenBot/Agents"');
    expect(ENTRY).toEqual({ type: 'command', command: COMMAND, timeout: 3 });
    expect(quoteCommandWord('/caminho com espaço/node', 'linux')).toBe('"/caminho com espaço/node"');
    expect(quoteCommandWord('C:\\sem-espaco\\node.exe', 'win32')).toBe('"C:\\sem-espaco\\node.exe"');
    expect(quoteCommandWord('C:\\caminho com espaço\\node.exe', 'win32')).toBe('"C:\\caminho com espaço\\node.exe"');
    expect(scriptPathOf('node "/a b/devin-hook.mjs" --port 1')).toBe('/a b/devin-hook.mjs');
    expect(scriptPathOf('node /a/devin-hook.mjs')).toBe('/a/devin-hook.mjs');
    expect(isOurHook(ENTRY)).toBe(true);
    expect(isOurHook(SECURITY)).toBe(false);
  });

  it('install preserva os hooks CLR existentes, acrescenta todos os eventos e é idempotente', () => {
    const original = {
      version: 1,
      permissions: { allow: ['Exec(ls)'] },
      hooks: {
        PreToolUse: [{ matcher: '', hooks: [SECURITY] }],
        UserPromptSubmit: [{ matcher: '', hooks: [SECURITY] }],
      },
    };
    const plan = planInstall(original, ENTRY);
    expect(plan.action).toBe('install');
    if (plan.action !== 'install') throw new Error('sem plano');
    expect(plan.settings.version).toBe(1);
    expect(plan.settings.permissions).toEqual(original.permissions);
    const hooks = plan.settings.hooks as Record<string, Array<{ hooks: unknown[] }>>;
    expect(hooks.PreToolUse[0].hooks).toEqual([SECURITY]);
    expect(hooks.UserPromptSubmit[0].hooks).toEqual([SECURITY]);
    for (const event of EVENTS) {
      expect(hooks[event], event).toBeDefined();
      expect(JSON.stringify(hooks[event].at(-1))).toBe(JSON.stringify({ matcher: event === 'PostToolUse' ? '^ask_user_question$' : '', hooks: [ENTRY] }));
    }
    expect(planInstall(plan.settings, ENTRY)).toEqual({ action: 'none', message: 'já instalado' });
  });

  it('atualiza sem duplicar e uninstall devolve a configuração como era', () => {
    const original = { version: 1, hooks: { PreToolUse: [{ matcher: '', hooks: [SECURITY] }] } };
    const first = planInstall(original, ENTRY);
    if (first.action !== 'install') throw new Error('sem instalação');
    const moved = hookEntry(hookCommand('node', '/outro/scripts/devin-hook.mjs', OPTS, 'linux'));
    const updated = planInstall(first.settings, moved);
    expect(updated.action).toBe('install');
    if (updated.action !== 'install') throw new Error('sem atualização');
    const text = JSON.stringify(updated.settings);
    expect(text.match(/devin-hook\.mjs/g)).toHaveLength(EVENTS.length); // um comando por evento
    expect(text).not.toContain('/repo/habblaud/scripts/devin-hook.mjs');

    const removed = planUninstall(updated.settings);
    expect(removed.action).toBe('uninstall');
    if (removed.action !== 'uninstall') throw new Error('sem remoção');
    expect(removed.settings).toEqual(original);
    expect(planUninstall(original)).toEqual({ action: 'none', message: 'não estava instalado' });
  });

  it('formatos desconhecidos não são tocados; installedHooks resume por evento', () => {
    expect(planInstall({ hooks: [] }, ENTRY).action).toBe('skip');
    expect(planInstall({ hooks: { Stop: {} } }, ENTRY).action).toBe('skip');
    expect(installedHooks({})).toEqual({});
    const installed = planInstall({}, ENTRY);
    if (installed.action !== 'install') throw new Error('sem instalação');
    expect(Object.keys(installedHooks(installed.settings))).toHaveLength(EVENTS.length);
  });

  it('parseArgs', () => {
    expect(parseArgs(['install'], {}, '/home/u')).toMatchObject({ command: 'install', dryRun: false, port: 4747, room: join('/home/u', 'OpenBot', 'Devin') });
    expect(parseArgs(['status', '--port', '4748', '--dry-run', '--config', '~/devin.json', '--room', '/sala', '--agents-root', '/agents'], {}, '/home/u')).toMatchObject({
      command: 'status',
      port: 4748,
      dryRun: true,
      config: join('/home/u', 'devin.json'),
      room: '/sala',
      agentsRoot: '/agents',
    });
    expect(parseArgs(['install'], { HABBLAUD_PORT: '4848', HABBLAUD_DEVIN_ROOM: '~/SalaDevin', HABBLAUD_OPENBOT_AGENTS_DIR: '/ob/agents' }, '/home/u')).toMatchObject({
      port: 4848,
      room: join('/home/u', 'SalaDevin'),
      agentsRoot: '/ob/agents',
    });
    expect(parseArgs(['--help'], {}, '/home/u')).toBe('help');
    expect(() => parseArgs([], {}, '/home/u')).toThrow(/install, uninstall ou status/);
    expect(() => parseArgs(['install', '--port', 'x'], {}, '/home/u')).toThrow(/--port/);
    expect(() => parseArgs(['install', '--config'], {}, '/home/u')).toThrow(/--config/);
  });
});

describe('devin-install.ts (arquivos, HOME falso)', () => {
  let tmp: ReturnType<typeof tempDir>;
  let home: string;
  let file: string;
  let room: string;
  let agents: string;
  let out: string[];
  const original = {
    version: 1,
    permissions: { allow: ['Exec(ls)'] },
    hooks: {
      PreToolUse: [{ matcher: '', hooks: [SECURITY] }],
      PostToolUse: [{ matcher: '', hooks: [SECURITY] }],
      UserPromptSubmit: [{ matcher: '', hooks: [SECURITY] }],
      SessionStart: [{ matcher: '', hooks: [SECURITY] }],
    },
  };

  beforeEach(() => {
    tmp = tempDir('habblaud-devin-install-');
    home = join(tmp.dir, 'home');
    file = join(home, 'devin', 'config.json');
    room = join(home, 'OpenBot', 'Devin');
    agents = join(home, 'OpenBot', 'Agents');
    out = [];
    mkdirSync(join(home, 'devin'), { recursive: true });
    writeFileSync(file, `${JSON.stringify(original, null, 2)}\n`);
  });
  afterEach(() => tmp.cleanup());

  const exec = (command: RunOptions['command'], extra: Partial<RunOptions> = {}, health?: { externalEvents?: boolean }) =>
    run(
      { command, dryRun: false, nodeCmd: process.execPath, port: 4748, room, agentsRoot: agents, config: file, ...extra },
      { env: {}, home, platform: process.platform, now: new Date(2026, 11, 5, 14, 30, 0), hookPath: join(tmp.dir, 'repo', 'scripts', 'devin-hook.mjs'), out: (l) => out.push(l), health: async () => health },
    );
  const read = () => JSON.parse(readFileSync(file, 'utf8'));

  it('install: backup, pasta da sala, hooks preservados e segunda corrida sem mudança', async () => {
    expect(await exec('install')).toBe(0);
    const next = read();
    expect(next.version).toBe(1);
    expect(next.permissions).toEqual(original.permissions);
    for (const event of EVENTS) expect(next.hooks[event], event).toBeDefined();
    expect(next.hooks.PreToolUse[0].hooks).toEqual([SECURITY]);
    expect(existsSync(room)).toBe(true);
    const backups = readdirSync(join(home, 'devin')).filter((f) => f.includes('habblaud-backup'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(home, 'devin', backups[0]), 'utf8'))).toEqual(original);
    expect(out.join('\n')).toContain('backup em');
    expect(out.join('\n')).toContain('não consome token');

    out = [];
    expect(await exec('install')).toBe(0);
    expect(out.join('\n')).toContain('já instalado');
    expect(readdirSync(join(home, 'devin')).filter((f) => f.includes('habblaud-backup'))).toHaveLength(1);
  });

  it('status e uninstall devolvem a configuração como era', async () => {
    await exec('install');
    out = [];
    expect(await exec('status', {}, { externalEvents: true })).toBe(0);
    expect(out.join('\n')).toContain(`instalado em ${EVENTS.length}/${EVENTS.length} eventos`);
    expect(out.join('\n')).toContain('recebendo agentes externos');
    out = [];
    await exec('status');
    expect(out.join('\n')).toContain('fora do ar');
    out = [];
    await exec('status', {}, { externalEvents: false });
    expect(out.join('\n')).toContain('agentes externos desligados');

    expect(await exec('uninstall')).toBe(0);
    expect(read()).toEqual(original);
    out = [];
    expect(await exec('uninstall')).toBe(0);
    expect(out.join('\n')).toContain('não estava instalado');
  });

  it('--dry-run não grava configuração nem cria a sala; JSON inválido nunca é sobrescrito', async () => {
    const before = readFileSync(file, 'utf8');
    expect(await exec('install', { dryRun: true })).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(existsSync(room)).toBe(false);
    expect(out.join('\n')).toContain('simulação');
    writeFileSync(file, '{ quebrado');
    expect(await exec('install')).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe('{ quebrado');
    expect(out.join('\n')).toContain('JSON inválido');
  });
});
