// Instala (ou remove) o conector do Antigravity → Habblaud nos hooks globais do Antigravity. Roda no HOST, com tsx:
//
//   npm run antigravity:install     # acrescenta o hook nomeado "habblaud" em ~/.gemini/config/hooks.json (backup antes)
//   npm run antigravity:uninstall   # tira só o hook "habblaud" (os outros hooks nomeados ficam)
//   npm run antigravity:status      # mostra se o hook está lá e se o Habblaud está respondendo
//   (opções: --dry-run, --port <n>, --config <arquivo>, --room <pasta>, --agents-root <pasta>, --node <caminho>)
//
// O Antigravity 1.5.x reconhece plugins em ~/.gemini/config/plugins, mas a execução de hooks do formato Agent
// Plugins 1.1 depende de flags server-side que não estão ligadas nesta instalação (na prova real, `agy plugin list`
// via o plugin e o agente rodou sem executar nenhum hook). O mecanismo que o CLI realmente carrega é o hooks.json
// compartilhado em ~/.gemini/config/hooks.json — o mesmo arquivo que o comando /hooks do Antigravity edita. Ele usa
// hooks nomeados com SessionStart, PreInvocation, PreToolUse, PostToolUse e Stop; não tem UserPromptSubmit,
// PermissionRequest nem SessionEnd. PreInvocation com invocationNum 0 é o início real do turno.
//
// O hook (scripts/antigravity-hook.mjs) lê o evento no stdin, publica em /api/external/events e responde `{}` no
// stdout (sem resposta em PreToolUse, para não virar decisão de permissão), sem chamar modelo e sem bloquear o
// Antigravity. Sessões ACP/OpenBot são ignoradas para não duplicar os
// agentes que o OpenBot já espelha. Antes de gravar, uma cópia vai para hooks.json.habblaud-backup-<data>. Rodar de
// novo atualiza o comando sem duplicar; se já existir um hook nomeado "habblaud" que não é nosso, o instalador não
// mexe nele.
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tr } from '../shared/i18n';
import { quotePath, readSettings, tildify, writeSettings, type Settings } from './statusline-install';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_SCRIPT = join(ROOT, 'scripts', 'antigravity-hook.mjs');
const HOOK_FILE = 'antigravity-hook.mjs';
export const HOOK_NAME = 'habblaud';
export const DEFAULT_PORT = 4747;
export const HOOK_TIMEOUT_S = 3;
/** Eventos legados observados pelo conector. */
export const EVENTS = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'] as const;
const FLAT_EVENTS = new Set(['SessionStart', 'PreInvocation', 'Stop']);
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

class FatalError extends Error {}

const USAGE = tr(
  'Uso: npm run antigravity:<install|uninstall|status> [-- opções]\n\n  install     acrescenta o hook habblaud na configuração global de hooks do Antigravity (faz backup antes)\n  uninstall   tira o hook habblaud (os outros hooks nomeados ficam)\n  status      mostra se o hook está lá e se o Habblaud está respondendo\n\nOpções:\n  --dry-run           mostra o que mudaria, sem gravar nada\n  --port <n>          porta do Habblaud (padrão: HABBLAUD_PORT ou {0}; neste fork, use 4748)\n  --config <arquivo>  hooks.json do Antigravity (padrão: HABBLAUD_ANTIGRAVITY_HOOKS ou ~/.gemini/config/hooks.json)\n  --room <pasta>      pasta fixa da sala (padrão: ~/OpenBot/Antigravity)\n  --agents-root <dir> raiz das sessões gerenciadas pelo OpenBot (padrão: ~/OpenBot/Agents)\n  --node <caminho>    Node que roda o hook (padrão: o Node deste comando)\n  -h, --help          mostra esta ajuda\n\nDepois de instalar, abra uma sessão nova do Antigravity para os hooks carregarem.',
  [DEFAULT_PORT],
);

// ---------------------------------------------------------------------------------------------
// Caminhos e comando
// ---------------------------------------------------------------------------------------------

export interface HookOptions {
  port: number;
  room: string;
  agentsRoot: string;
}

export interface RunOptions extends HookOptions {
  command: 'install' | 'uninstall' | 'status';
  dryRun: boolean;
  nodeCmd?: string;
  config?: string;
}

export interface RunContext {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  now: Date;
  hookPath: string;
  out: (line: string) => void;
  /** Consulta o /api/health do Habblaud (testes injetam um falso). */
  health?: (port: number) => Promise<{ externalEvents?: boolean } | undefined>;
}

function expandHome(p: string, home: string): string {
  const s = p.trim();
  return s === '~' ? home : s.startsWith('~/') || s.startsWith('~\\') ? join(home, s.slice(2)) : s;
}

/** hooks.json compartilhado do Antigravity (o arquivo que o próprio /hooks mantém). */
export function configPath(env: NodeJS.ProcessEnv, home: string): string {
  const override = env.HABBLAUD_ANTIGRAVITY_HOOKS?.trim();
  if (override) return resolve(expandHome(override, home));
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function defaultRoom(home: string): string {
  return join(home, 'OpenBot', 'Antigravity');
}

export function defaultAgentsRoot(home: string): string {
  return join(home, 'OpenBot', 'Agents');
}

/** Palavra de comando: no Windows, aspas duplas; no POSIX, o quoting do shell. */
export function quoteCommandWord(s: string, platform: NodeJS.Platform = process.platform): string {
  // Caminhos Windows precisam de aspas mesmo sem espaços: o Antigravity roda hooks por cmd /c e `\` fora de aspas
  // pode ser perdido na interpretação do comando.
  if (/^[\w@%+=:,~-]+$/.test(s) && !s.includes(' ')) return s;
  if (platform === 'win32') return `"${s.replace(/"/g, '')}"`;
  return quotePath(s);
}

/** Comando registrado no Antigravity: node, script e as opções fixas desta instalação. */
export function hookCommand(nodeCmd: string, scriptPath: string, o: HookOptions, platform: NodeJS.Platform = process.platform): string {
  const q = (s: string) => quoteCommandWord(s, platform);
  return [q(nodeCmd), q(scriptPath), '--port', String(o.port), '--room', q(o.room), '--agents-root', q(o.agentsRoot)].join(' ');
}

function handler(command: string): Rec {
  return { type: 'command', command, timeout: HOOK_TIMEOUT_S };
}

/** Hook nomeado "habblaud" no formato documentado do hooks.json legado. */
export function hookConfig(command: string): Rec {
  const h = handler(command);
  const grouped = [{ matcher: '*', hooks: [h] }];
  const out: Rec = {};
  for (const event of EVENTS) {
    if (FLAT_EVENTS.has(event)) out[event] = [h];
    else if (TOOL_EVENTS.has(event)) out[event] = grouped;
  }
  return out;
}

function deepHasOurHook(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(deepHasOurHook);
  const r = rec(v);
  if (!r) return false;
  if (typeof r.command === 'string' && r.command.includes(HOOK_FILE)) return true;
  return Object.values(r).some(deepHasOurHook);
}

/** O objeto do hook nomeado pertence a este conector? */
export function hookConfigIsOurs(v: unknown): boolean {
  return deepHasOurHook(v);
}

/** Caminho do script num comando instalado (entre aspas duplas ou simples, ou sem aspas). */
export function scriptPathOf(command: string): string | undefined {
  const m = /("[^"]*antigravity-hook\.mjs"|'(?:[^']|'\\'')*antigravity-hook\.mjs'|\S*antigravity-hook\.mjs)/.exec(command);
  if (!m) return undefined;
  const q = m[1];
  if (q.startsWith('"')) return q.slice(1, -1);
  if (q.startsWith("'")) return q.slice(1, -1).replace(/'\\''/g, "'");
  return q;
}

// ---------------------------------------------------------------------------------------------
// Planos puros
// ---------------------------------------------------------------------------------------------

export type PlanAction =
  | { action: 'install'; settings: Settings; message: string }
  | { action: 'uninstall'; settings: Settings; message: string }
  | { action: 'none'; message: string }
  | { action: 'skip'; message: string };

/** JSON com as chaves em ordem, para comparar planos sem depender da ordem de gravação. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  const r = rec(v);
  if (!r) return JSON.stringify(v) ?? 'null';
  return `{${Object.keys(r)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(r[k])}`)
    .join(',')}}`;
}

/** Plano de instalação para um hooks.json já lido (não grava nada). */
export function planInstall(settings: Settings, desiredHook: Rec): PlanAction {
  const existing = settings[HOOK_NAME];
  if (existing !== undefined && !hookConfigIsOurs(existing)) {
    return { action: 'skip', message: tr('já existe um hook nomeado "habblaud" que não foi gerado por este instalador; nada foi alterado') };
  }
  const next: Settings = { ...settings, [HOOK_NAME]: desiredHook };
  if (canonical(next) === canonical(settings)) return { action: 'none', message: tr('já instalado') };
  return {
    action: 'install',
    settings: next,
    message: existing === undefined ? tr('instalado') : tr('atualizado (novo caminho do Habblaud, do node ou das opções)'),
  };
}

/** Plano de remoção: tira só o hook nomeado "habblaud"; os demais hooks ficam intactos. */
export function planUninstall(settings: Settings): PlanAction {
  const existing = settings[HOOK_NAME];
  if (existing === undefined) return { action: 'none', message: tr('não estava instalado') };
  if (!hookConfigIsOurs(existing)) {
    return { action: 'skip', message: tr('o hook nomeado "habblaud" existente não foi gerado por este instalador; nada foi alterado') };
  }
  const next: Settings = { ...settings };
  delete next[HOOK_NAME];
  return { action: 'uninstall', settings: next, message: tr('hook do Habblaud removido') };
}

function commandOf(v: unknown): string {
  if (Array.isArray(v)) {
    for (const item of v) {
      const command = commandOf(item);
      if (command) return command;
    }
    return '';
  }
  const r = rec(v);
  if (!r) return '';
  if (typeof r.command === 'string' && r.command.includes(HOOK_FILE)) return r.command;
  for (const value of Object.values(r)) {
    const command = commandOf(value);
    if (command) return command;
  }
  return '';
}

/** Hooks do Habblaud instalados, por evento. */
export function installedHooks(settings: Settings): Partial<Record<(typeof EVENTS)[number], Rec>> {
  const hook = rec(settings[HOOK_NAME]);
  if (!hook || !hookConfigIsOurs(hook)) return {};
  const out: Partial<Record<(typeof EVENTS)[number], Rec>> = {};
  for (const event of EVENTS) {
    const value = hook[event];
    if (commandOf(value)) out[event] = { command: commandOf(value) };
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Efeitos (arquivo de configuração, pasta da sala e /api/health)
// ---------------------------------------------------------------------------------------------

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env, home: string = homedir()): RunOptions | 'help' {
  let command: RunOptions['command'] | undefined;
  let dryRun = false;
  let nodeCmd: string | undefined;
  let config: string | undefined;
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  let port = Number.isInteger(envPort) && envPort > 0 && envPort < 65_536 ? envPort : DEFAULT_PORT;
  let room = expandHome(env.HABBLAUD_ANTIGRAVITY_ROOM?.trim() || defaultRoom(home), home);
  let agentsRoot = expandHome(env.HABBLAUD_OPENBOT_AGENTS_DIR?.trim() || defaultAgentsRoot(home), home);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return 'help';
    if (a === '--dry-run') dryRun = true;
    else if (a === '--node') {
      nodeCmd = argv[++i];
      if (!nodeCmd) throw new FatalError(tr('--node precisa de um caminho.'));
    } else if (a === '--config') {
      config = argv[++i];
      if (!config) throw new FatalError(tr('--config precisa de um caminho.'));
    } else if (a === '--room') {
      room = argv[++i];
      if (!room) throw new FatalError(tr('--room precisa de um caminho.'));
    } else if (a === '--agents-root') {
      agentsRoot = argv[++i];
      if (!agentsRoot) throw new FatalError(tr('--agents-root precisa de um caminho.'));
    } else if (a === '--port') {
      port = Number(argv[++i]);
      if (!Number.isInteger(port) || port <= 0 || port >= 65_536) throw new FatalError(tr('--port precisa de um número entre 1 e 65535.'));
    } else if ((a === 'install' || a === 'uninstall' || a === 'status') && !command) command = a;
    else throw new FatalError(tr('opção desconhecida: {0}\n\n{1}', [a, USAGE]));
  }
  if (!command) throw new FatalError(tr('diga o que fazer: install, uninstall ou status.\n\n{0}', [USAGE]));
  return {
    command,
    dryRun,
    nodeCmd,
    config: config ? expandHome(config, home) : undefined,
    port,
    room: expandHome(room, home),
    agentsRoot: expandHome(agentsRoot, home),
  };
}

async function fetchHealth(port: number): Promise<{ externalEvents?: boolean } | undefined> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1_500) });
    if (!res.ok) return undefined;
    return (await res.json()) as { externalEvents?: boolean };
  } catch {
    return undefined;
  }
}

/** Executa o comando no hooks.json global do Antigravity. Devolve o código de saída. */
export async function run(opts: RunOptions, ctx: RunContext): Promise<number> {
  const { env, home, out } = ctx;
  const file = resolve(opts.config ?? configPath(env, home));
  const label = tildify(file, home);
  const read = readSettings(file);
  if ('error' in read) {
    out(`✗ ${label}: ${read.error}`);
    return 1;
  }

  if (opts.command === 'status') {
    const installed = installedHooks(read.settings);
    const count = EVENTS.filter((event) => installed[event]).length;
    if (!count) out(tr('• {0}: não instalado', [label]));
    else {
      const first = installed[EVENTS.find((event) => installed[event]) ?? EVENTS[0]];
      const cmd = typeof first?.command === 'string' ? first.command : '';
      const path = cmd ? scriptPathOf(cmd) : undefined;
      if (path && resolve(path) !== resolve(ctx.hookPath)) {
        const gone = !existsSync(path) ? tr(' (esse arquivo não existe mais: o hook falha e vale só o terminal)') : '';
        out(tr('! {0}: o hook aponta para {1}{2}; rode npm run antigravity:install para atualizar', [label, path, gone]));
      }
      out(tr('• {0}: instalado em {1}/{2} eventos ({3})', [label, count, EVENTS.length, cmd]));
      if (count !== EVENTS.length) out(tr('! faltam eventos: {0}; rode npm run antigravity:install para completar', [EVENTS.filter((event) => !installed[event]).join(', ')]));
    }
    const health = await (ctx.health ?? fetchHealth)(opts.port);
    if (!health) out(tr('Habblaud em http://127.0.0.1:{0}: fora do ar', [opts.port]));
    else if (health.externalEvents) out(tr('Habblaud em http://127.0.0.1:{0}: recebendo agentes externos', [opts.port]));
    else out(tr('Habblaud em http://127.0.0.1:{0}: agentes externos desligados (HABBLAUD_EXTERNAL=0)', [opts.port]));
    return 0;
  }

  const nodeCmd = opts.nodeCmd ?? process.execPath;
  const entry = hookConfig(hookCommand(nodeCmd, ctx.hookPath, opts, ctx.platform));
  const plan = opts.command === 'install' ? planInstall(read.settings, entry) : planUninstall(read.settings);
  if (plan.action === 'none') {
    out(`= ${label}: ${plan.message}`);
    return 0;
  }
  if (plan.action === 'skip') {
    out(`✗ ${label}: ${plan.message}`);
    return 1;
  }
  if (opts.dryRun) {
    out(tr('~ {0}: {1} (simulação: nada gravado)', [label, plan.message]));
    for (const event of EVENTS) out(`    ${event} → ${JSON.stringify(entry[event])}`);
    return 0;
  }

  try {
    if (opts.command === 'install') mkdirSync(opts.room, { recursive: true });
    mkdirSync(dirname(file), { recursive: true });
    const backup = writeSettings(file, plan.settings, read.raw, ctx.now);
    out(`✓ ${label}: ${plan.message}${backup ? tr(' · backup em {0}', [tildify(backup, home)]) : ''}`);
    if (opts.command === 'install') {
      out(tr('Sala fixa: {0} (o boneco aparece na sala "Antigravity").', [tildify(opts.room, home)]));
      out(tr('Pronto. Abra uma sessão nova do Antigravity para os hooks carregarem; o conector não consome token.'));
    }
    return 0;
  } catch (err) {
    out(tr('✗ {0}: não consegui gravar ({1})', [label, (err as Error).message]));
    return 1;
  }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    console.log(USAGE);
    return;
  }
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  process.exitCode = await run(parsed, {
    env: process.env,
    home,
    platform: process.platform,
    now: new Date(),
    hookPath: HOOK_SCRIPT,
    out: (l) => console.log(l),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    if (err instanceof FatalError) {
      console.error(err.message);
      process.exitCode = 2;
    } else {
      console.error((err as Error)?.stack ?? String(err));
      process.exitCode = 1;
    }
  });
}
