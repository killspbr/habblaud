// Instala (ou remove) o conector do Devin → Habblaud nos hooks globais do Devin. Roda no HOST, com tsx:
//
//   npm run devin:install     # acrescenta os hooks do Habblaud em %APPDATA%\devin\config.json (backup antes)
//   npm run devin:uninstall   # tira só os hooks do Habblaud (os outros hooks ficam)
//   npm run devin:status      # mostra se os hooks estão lá e se o Habblaud está respondendo
//   (opções: --dry-run, --port <n>, --config <arquivo>, --room <pasta>, --agents-root <pasta>, --node <caminho>)
//
// O hook (scripts/devin-hook.mjs) lê os eventos do Devin no stdin e os publica em /api/external/events: SessionStart,
// UserPromptSubmit, PreToolUse, PostToolUse (só ask_user_question), PermissionRequest, Stop e SessionEnd. Ele não chama
// modelo nenhum e nunca decide permissões: sai sem stdout quando não há nada a publicar ou quando o Habblaud está fora
// do ar. Sessões dentro de OpenBot\Agents são ignoradas para não duplicar os agentes que o OpenBot já espelha.
//
// No Windows a configuração fica em %APPDATA%\devin\config.json; nos outros sistemas, em ~/.config/devin/config.json
// (HABBLAUD_DEVIN_CONFIG ou --config aponta outro arquivo). Antes de gravar, uma cópia vai para
// config.json.habblaud-backup-<data>. Rodar de novo atualiza o comando sem duplicar.
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tr } from '../shared/i18n';
import { quotePath, readSettings, tildify, writeSettings, type Settings } from './statusline-install';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const HOOK_SCRIPT = join(ROOT, 'scripts', 'devin-hook.mjs');
const HOOK_NAME = 'devin-hook.mjs';
export const DEFAULT_PORT = 4747;
export const HOOK_TIMEOUT_S = 3;
/** Eventos observados pelo conector. */
export const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] as const;

type Rec = Record<string, unknown>;

function rec(v: unknown): Rec | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : undefined;
}

class FatalError extends Error {}

const USAGE = tr(
  'Uso: npm run devin:<install|uninstall|status> [-- opções]\n\n  install     acrescenta os hooks do Habblaud na configuração global do Devin (faz backup antes)\n  uninstall   tira os hooks do Habblaud (os outros hooks ficam)\n  status      mostra se os hooks estão lá e se o Habblaud está respondendo\n\nOpções:\n  --dry-run           mostra o que mudaria, sem gravar nada\n  --port <n>          porta do Habblaud (padrão: HABBLAUD_PORT ou {0}; neste fork, use 4748)\n  --config <arquivo>  configuração do Devin (padrão: HABBLAUD_DEVIN_CONFIG, ou o arquivo global do Devin)\n  --room <pasta>      pasta fixa da sala (padrão: ~/OpenBot/Devin)\n  --agents-root <dir> raiz das sessões gerenciadas pelo OpenBot (padrão: ~/OpenBot/Agents)\n  --node <caminho>    Node que roda o hook (padrão: o Node deste comando)\n  -h, --help          mostra esta ajuda\n\nDepois de instalar, abra uma sessão nova do Devin (ou retome uma) para os hooks carregarem.',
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

/** Configuração global do Devin: %APPDATA%\devin\config.json no Windows, ~/.config/devin/config.json nos demais. */
export function configPath(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform = process.platform): string {
  const override = env.HABBLAUD_DEVIN_CONFIG?.trim();
  if (override) return resolve(expandHome(override, home));
  if (platform === 'win32') return join(env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'devin', 'config.json');
  return join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'devin', 'config.json');
}

export function defaultRoom(home: string): string {
  return join(home, 'OpenBot', 'Devin');
}

export function defaultAgentsRoot(home: string): string {
  return join(home, 'OpenBot', 'Agents');
}

/** Palavra de comando: no Windows, aspas duplas como nos hooks já aceitos pelo Devin; no POSIX, o quoting do shell. */
export function quoteCommandWord(s: string, platform: NodeJS.Platform = process.platform): string {
  // Caminhos Windows precisam de aspas mesmo sem espaços: o Devin passa o comando por um shell em que `\` fora de
  // aspas é escape e comeria as barras do caminho (foi o que fez o hook sair com MODULE_NOT_FOUND na prova real).
  if (/^[\w@%+=:,~-]+$/.test(s) && !s.includes(' ')) return s;
  if (platform === 'win32') return `"${s.replace(/"/g, '')}"`;
  return quotePath(s);
}

/** Comando registrado no Devin: node, script e as opções fixas desta instalação. */
export function hookCommand(nodeCmd: string, scriptPath: string, o: HookOptions, platform: NodeJS.Platform = process.platform): string {
  const q = (s: string) => quoteCommandWord(s, platform);
  return [q(nodeCmd), q(scriptPath), '--port', String(o.port), '--room', q(o.room), '--agents-root', q(o.agentsRoot)].join(' ');
}

/** O handler como o Devin o lê em hooks.<Evento>[].hooks[]. */
export function hookEntry(command: string): Rec {
  return { type: 'command', command, timeout: HOOK_TIMEOUT_S };
}

export function isOurHook(h: unknown): boolean {
  const r = rec(h);
  return !!r && typeof r.command === 'string' && r.command.includes(HOOK_NAME);
}

/** Caminho do script num comando instalado (entre aspas duplas ou simples, ou sem aspas). */
export function scriptPathOf(command: string): string | undefined {
  const m = /("[^"]*devin-hook\.mjs"|'(?:[^']|'\\'')*devin-hook\.mjs'|\S*devin-hook\.mjs)/.exec(command);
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

function hooksOf(settings: Settings): Rec | string {
  if (settings.hooks !== undefined && !rec(settings.hooks)) return tr('"hooks" em formato desconhecido; nada foi alterado');
  const hooks = rec(settings.hooks) ?? {};
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) return tr('"hooks.{0}" em formato desconhecido; nada foi alterado', [event]);
  }
  return hooks;
}

/** Lista sem os hooks do Habblaud (grupos que ficarem vazios saem); `removed` = quantos saíram. */
function withoutOurs(list: unknown[]): { list: unknown[]; removed: number } {
  let removed = 0;
  const out: unknown[] = [];
  for (const g of list) {
    const group = rec(g);
    if (!group || !Array.isArray(group.hooks)) {
      out.push(g);
      continue;
    }
    const kept = group.hooks.filter((h) => !isOurHook(h));
    removed += group.hooks.length - kept.length;
    if (kept.length === group.hooks.length) out.push(g);
    else if (kept.length) out.push({ ...group, hooks: kept });
  }
  return { list: out, removed };
}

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

function cleanedHooks(hooks: Rec): { hooks: Rec; removed: number } {
  let removed = 0;
  const out: Rec = {};
  for (const [event, raw] of Object.entries(hooks)) {
    const list = raw as unknown[];
    const clean = withoutOurs(list);
    removed += clean.removed;
    if (clean.list.length || !clean.removed) out[event] = clean.list;
  }
  return { hooks: out, removed };
}

/** Plano de instalação para uma configuração já lida (não grava nada). */
export function planInstall(settings: Settings, entry: Rec): PlanAction {
  const base = hooksOf(settings);
  if (typeof base === 'string') return { action: 'skip', message: base };
  const cleaned = cleanedHooks(base);
  const nextHooks: Rec = { ...cleaned.hooks };
  for (const event of EVENTS) {
    const list = Array.isArray(nextHooks[event]) ? (nextHooks[event] as unknown[]) : [];
    // PostToolUse só interessa para ask_user_question; assim o conector não acorda um Node extra depois de cada ferramenta.
    nextHooks[event] = [...list, { matcher: event === 'PostToolUse' ? '^ask_user_question$' : '', hooks: [entry] }];
  }
  const next: Settings = { ...settings, hooks: nextHooks };
  if (canonical(next) === canonical(settings)) return { action: 'none', message: tr('já instalado') };
  return {
    action: 'install',
    settings: next,
    message: cleaned.removed ? tr('atualizado (novo caminho do Habblaud, do node ou das opções)') : tr('instalado'),
  };
}

/** Plano de remoção: tira só os hooks do Habblaud; hooks vazios por causa disso saem. */
export function planUninstall(settings: Settings): PlanAction {
  const base = hooksOf(settings);
  if (typeof base === 'string') return { action: 'skip', message: base };
  const cleaned = cleanedHooks(base);
  if (!cleaned.removed) return { action: 'none', message: tr('não estava instalado') };
  const next: Settings = { ...settings };
  if (Object.keys(cleaned.hooks).length) next.hooks = cleaned.hooks;
  else delete next.hooks;
  return { action: 'uninstall', settings: next, message: tr('hook do Habblaud removido') };
}

/** Hooks do Habblaud instalados, por evento (o primeiro de cada evento). */
export function installedHooks(settings: Settings): Partial<Record<(typeof EVENTS)[number], Rec>> {
  const base = hooksOf(settings);
  if (typeof base === 'string') return {};
  const out: Partial<Record<(typeof EVENTS)[number], Rec>> = {};
  for (const event of EVENTS) {
    const list = base[event];
    if (!Array.isArray(list)) continue;
    for (const g of list) {
      const hooks = rec(g)?.hooks;
      if (!Array.isArray(hooks)) continue;
      const h = hooks.find(isOurHook);
      if (h) {
        out[event] = h as Rec;
        break;
      }
    }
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
  let room = expandHome(env.HABBLAUD_DEVIN_ROOM?.trim() || defaultRoom(home), home);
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

/** Executa o comando na configuração global do Devin. Devolve o código de saída. */
export async function run(opts: RunOptions, ctx: RunContext): Promise<number> {
  const { env, home, out } = ctx;
  const file = resolve(opts.config ?? configPath(env, home, ctx.platform));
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
        out(tr('! {0}: o hook aponta para {1}{2}; rode npm run devin:install para atualizar', [label, path, gone]));
      }
      out(tr('• {0}: instalado em {1}/{2} eventos ({3})', [label, count, EVENTS.length, cmd]));
      if (count !== EVENTS.length) out(tr('! faltam eventos: {0}; rode npm run devin:install para completar', [EVENTS.filter((event) => !installed[event]).join(', ')]));
    }
    const health = await (ctx.health ?? fetchHealth)(opts.port);
    if (!health) out(tr('Habblaud em http://127.0.0.1:{0}: fora do ar', [opts.port]));
    else if (health.externalEvents) out(tr('Habblaud em http://127.0.0.1:{0}: recebendo agentes externos', [opts.port]));
    else out(tr('Habblaud em http://127.0.0.1:{0}: agentes externos desligados (HABBLAUD_EXTERNAL=0)', [opts.port]));
    return 0;
  }

  const nodeCmd = opts.nodeCmd ?? process.execPath;
  const entry = hookEntry(hookCommand(nodeCmd, ctx.hookPath, opts, ctx.platform));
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
    for (const event of EVENTS) out(`    ${event} → ${JSON.stringify(entry)}`);
    return 0;
  }

  try {
    if (opts.command === 'install') mkdirSync(opts.room, { recursive: true });
    mkdirSync(dirname(file), { recursive: true });
    const backup = writeSettings(file, plan.settings, read.raw, ctx.now);
    out(`✓ ${label}: ${plan.message}${backup ? tr(' · backup em {0}', [tildify(backup, home)]) : ''}`);
    if (opts.command === 'install') {
      out(tr('Sala fixa: {0} (o boneco aparece na sala "Devin").', [tildify(opts.room, home)]));
      out(tr('Pronto. Abra uma sessão nova do Devin (ou retome uma) para os hooks carregarem; o conector não consome token.'));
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
