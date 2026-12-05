// Instalador do conector do Antigravity (scripts/antigravity-install.ts): hooks.json legado, planos puros e o
// comando de verdade sobre uma configuração em pasta temporária (--config; nunca toca no ~/.gemini de verdade).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configPath,
  defaultAgentsRoot,
  defaultRoom,
  EVENTS,
  hookCommand,
  hookConfig,
  hookConfigIsOurs,
  installedHooks,
  parseArgs,
  planInstall,
  planUninstall,
  quoteCommandWord,
  run,
  scriptPathOf,
  type RunOptions,
} from '../../scripts/antigravity-install';
import { tempDir } from './fixtures';

const OPTS = { port: 4748, room: 'C:/Users/claud/OpenBot/Antigravity', agentsRoot: 'C:/Users/claud/OpenBot/Agents' };
const COMMAND = hookCommand('node', '/repo/habblaud/scripts/antigravity-hook.mjs', OPTS, 'linux');
const HABBLAUD_HOOK = hookConfig(COMMAND);
const SECURITY_HANDLER = { type: 'command', command: '"python" "security/antigravity_security_hook.py"', timeout: 6 };
const OTHER_HOOKS = {
  'seguranca-clr': {
    PreToolUse: [{ matcher: 'run_command', hooks: [SECURITY_HANDLER] }],
    Stop: [{ type: 'command', command: 'echo fim', timeout: 2 }],
  },
  lembrete: {
    PreInvocation: [{ type: 'command', command: 'echo lembrete' }],
  },
};

describe('antigravity-install.ts (funções puras)', () => {
  it('caminhos padrão do hooks.json, da sala e da raiz do OpenBot', () => {
    expect(configPath({}, '/home/u')).toBe(join('/home/u', '.gemini', 'config', 'hooks.json'));
    expect(configPath({ HABBLAUD_ANTIGRAVITY_HOOKS: '~/custom/hooks.json' }, '/home/u')).toBe(resolve(join('/home/u', 'custom', 'hooks.json')));
    expect(defaultRoom('/home/u')).toBe(join('/home/u', 'OpenBot', 'Antigravity'));
    expect(defaultAgentsRoot('/home/u')).toBe(join('/home/u', 'OpenBot', 'Agents'));
  });

  it('comando e hook nomeado: porta, sala e raiz ficam fixas na instalação', () => {
    expect(COMMAND).toBe('node "/repo/habblaud/scripts/antigravity-hook.mjs" --port 4748 --room "C:/Users/claud/OpenBot/Antigravity" --agents-root "C:/Users/claud/OpenBot/Agents"');
    expect(quoteCommandWord('/caminho com espaço/node', 'linux')).toBe('"/caminho com espaço/node"');
    expect(quoteCommandWord('C:\\sem-espaco\\node.exe', 'win32')).toBe('"C:\\sem-espaco\\node.exe"');
    expect(quoteCommandWord('C:\\caminho com espaço\\node.exe', 'win32')).toBe('"C:\\caminho com espaço\\node.exe"');
    expect(scriptPathOf('node "/a b/antigravity-hook.mjs" --port 1')).toBe('/a b/antigravity-hook.mjs');
    expect(scriptPathOf('node /a/antigravity-hook.mjs')).toBe('/a/antigravity-hook.mjs');
    expect(hookConfigIsOurs(HABBLAUD_HOOK)).toBe(true);
    expect(hookConfigIsOurs(OTHER_HOOKS['seguranca-clr'])).toBe(false);
  });

  it('hookConfig usa o formato legado: eventos planos e ferramentas agrupadas por matcher', () => {
    expect(Object.keys(HABBLAUD_HOOK).sort()).toEqual([...EVENTS].sort());
    expect(HABBLAUD_HOOK.SessionStart).toEqual([{ type: 'command', command: COMMAND, timeout: 3 }]);
    expect(HABBLAUD_HOOK.PreInvocation).toEqual([{ type: 'command', command: COMMAND, timeout: 3 }]);
    expect(HABBLAUD_HOOK.Stop).toEqual([{ type: 'command', command: COMMAND, timeout: 3 }]);
    expect(HABBLAUD_HOOK.PreToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: COMMAND, timeout: 3 }] }]);
    expect(HABBLAUD_HOOK.PostToolUse).toEqual([{ matcher: '*', hooks: [{ type: 'command', command: COMMAND, timeout: 3 }] }]);
  });

  it('install preserva hooks nomeados existentes, acrescenta habblaud e é idempotente', () => {
    const original = { ...OTHER_HOOKS, outraConfig: { mantida: true } };
    const plan = planInstall(original, HABBLAUD_HOOK);
    expect(plan.action).toBe('install');
    if (plan.action !== 'install') throw new Error('sem plano');
    expect(plan.settings['seguranca-clr']).toEqual(OTHER_HOOKS['seguranca-clr']);
    expect(plan.settings.lembrete).toEqual(OTHER_HOOKS.lembrete);
    expect(plan.settings.outraConfig).toEqual({ mantida: true });
    expect(plan.settings.habblaud).toEqual(HABBLAUD_HOOK);
    expect(planInstall(plan.settings, HABBLAUD_HOOK)).toEqual({ action: 'none', message: 'já instalado' });
  });

  it('atualiza sem duplicar e uninstall devolve a configuração como era', () => {
    const original = { ...OTHER_HOOKS };
    const first = planInstall(original, HABBLAUD_HOOK);
    if (first.action !== 'install') throw new Error('sem instalação');
    const moved = hookConfig(hookCommand('node', '/outro/scripts/antigravity-hook.mjs', OPTS, 'linux'));
    const updated = planInstall(first.settings, moved);
    expect(updated.action).toBe('install');
    if (updated.action !== 'install') throw new Error('sem atualização');
    const text = JSON.stringify(updated.settings.habblaud);
    expect(text.match(/antigravity-hook\.mjs/g)).toHaveLength(EVENTS.length);
    expect(text).not.toContain('/repo/habblaud/scripts/antigravity-hook.mjs');

    const removed = planUninstall(updated.settings);
    expect(removed.action).toBe('uninstall');
    if (removed.action !== 'uninstall') throw new Error('sem remoção');
    expect(removed.settings).toEqual(original);
    expect(planUninstall(original)).toEqual({ action: 'none', message: 'não estava instalado' });
  });

  it('um hook habblaud estranho não é tocado; installedHooks resume por evento', () => {
    const foreign = { habblaud: { PreInvocation: [{ type: 'command', command: 'echo outro' }] } };
    expect(planInstall(foreign, HABBLAUD_HOOK).action).toBe('skip');
    expect(planUninstall(foreign).action).toBe('skip');
    expect(installedHooks({})).toEqual({});
    const installed = planInstall({}, HABBLAUD_HOOK);
    if (installed.action !== 'install') throw new Error('sem instalação');
    expect(Object.keys(installedHooks(installed.settings))).toHaveLength(EVENTS.length);
  });

  it('parseArgs', () => {
    expect(parseArgs(['install'], {}, '/home/u')).toMatchObject({ command: 'install', dryRun: false, port: 4747, room: join('/home/u', 'OpenBot', 'Antigravity') });
    expect(parseArgs(['status', '--port', '4748', '--dry-run', '--config', '~/hooks.json', '--room', '/sala', '--agents-root', '/agents'], {}, '/home/u')).toMatchObject({
      command: 'status',
      port: 4748,
      dryRun: true,
      config: join('/home/u', 'hooks.json'),
      room: '/sala',
      agentsRoot: '/agents',
    });
    expect(parseArgs(['install'], { HABBLAUD_PORT: '4848', HABBLAUD_ANTIGRAVITY_ROOM: '~/SalaAntigravity', HABBLAUD_OPENBOT_AGENTS_DIR: '/ob/agents' }, '/home/u')).toMatchObject({
      port: 4848,
      room: join('/home/u', 'SalaAntigravity'),
      agentsRoot: '/ob/agents',
    });
    expect(parseArgs(['--help'], {}, '/home/u')).toBe('help');
    expect(() => parseArgs([], {}, '/home/u')).toThrow(/install, uninstall ou status/);
    expect(() => parseArgs(['install', '--port', 'x'], {}, '/home/u')).toThrow(/--port/);
    expect(() => parseArgs(['install', '--config'], {}, '/home/u')).toThrow(/--config/);
  });
});

describe('antigravity-install.ts (arquivos, HOME falso)', () => {
  let tmp: ReturnType<typeof tempDir>;
  let home: string;
  let file: string;
  let room: string;
  let agents: string;
  let out: string[];
  const original = { ...OTHER_HOOKS, ui: { tema: 'escuro' } };

  beforeEach(() => {
    tmp = tempDir('habblaud-antigravity-install-');
    home = join(tmp.dir, 'home');
    file = join(home, '.gemini', 'config', 'hooks.json');
    room = join(home, 'OpenBot', 'Antigravity');
    agents = join(home, 'OpenBot', 'Agents');
    out = [];
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    writeFileSync(file, `${JSON.stringify(original, null, 2)}\n`);
  });
  afterEach(() => tmp.cleanup());

  const exec = (command: RunOptions['command'], extra: Partial<RunOptions> = {}, health?: { externalEvents?: boolean }) =>
    run(
      { command, dryRun: false, nodeCmd: process.execPath, port: 4748, room, agentsRoot: agents, config: file, ...extra },
      { env: {}, home, platform: process.platform, now: new Date(2026, 11, 5, 15, 30, 0), hookPath: join(tmp.dir, 'repo', 'scripts', 'antigravity-hook.mjs'), out: (l) => out.push(l), health: async () => health },
    );
  const read = () => JSON.parse(readFileSync(file, 'utf8'));

  it('install: backup, pasta da sala, hooks preservados e segunda corrida sem mudança', async () => {
    expect(await exec('install')).toBe(0);
    const next = read();
    expect(next['seguranca-clr']).toEqual(OTHER_HOOKS['seguranca-clr']);
    expect(next.lembrete).toEqual(OTHER_HOOKS.lembrete);
    expect(next.ui).toEqual({ tema: 'escuro' });
    for (const event of EVENTS) expect(next.habblaud[event], event).toBeDefined();
    expect(existsSync(room)).toBe(true);
    const backups = readdirSync(join(home, '.gemini', 'config')).filter((f) => f.includes('habblaud-backup'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(home, '.gemini', 'config', backups[0]), 'utf8'))).toEqual(original);
    expect(out.join('\n')).toContain('backup em');
    expect(out.join('\n')).toContain('não consome token');

    out = [];
    expect(await exec('install')).toBe(0);
    expect(out.join('\n')).toContain('já instalado');
    expect(readdirSync(join(home, '.gemini', 'config')).filter((f) => f.includes('habblaud-backup'))).toHaveLength(1);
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
