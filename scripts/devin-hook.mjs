#!/usr/bin/env node
// Hook do Devin (CLI e Desktop) → Habblaud. Lê o JSON do evento no stdin e publica em POST /api/external/events,
// sem chamar modelo nenhum (zero token) e sem nunca bloquear a sessão: qualquer falha sai com 0 e sem stdout.
//
// Eventos do Devin usados:
//   SessionStart       → start (o boneco entra na sala fixa "Devin")
//   UserPromptSubmit   → prompt (a instrução; sem texto, vira o status "Trabalhando no Devin")
//   PreToolUse         → activity (a ferramenta que vai rodar); ask_user_question → waiting
//   PostToolUse        → só ask_user_question, para sair de waiting quando você responde
//   PermissionRequest  → waiting (aprovação pedida no terminal)
//   Stop               → idle
//   SessionEnd         → end
//
// Sessões rodando dentro de OpenBot\Agents (ou com metadado do OpenBot) são ignoradas: esses agentes já aparecem
// uma vez como agentes do OpenBot. A sala é sempre a pasta configurada em --room (padrão ~/OpenBot/Devin), cujo
// basename é "Devin"; o cwd real da sessão serve só para esta deduplicação.
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 4747;
const TIMEOUT_MS = 900;
const MAX_PROMPT = 1_000;
const TOOL = 'devin';
const TOOL_LABEL = 'Devin';
const WORKING_TEXT = 'Trabalhando no Devin';

export class UsageError extends Error {}

const USAGE = `Uso: node scripts/devin-hook.mjs [--port <n>] [--room <pasta>] [--agents-root <pasta>]

Hook interno do Habblaud: o instalador (npm run devin:install) registra este comando nos hooks do Devin.
  --port <n>          porta do Habblaud (padrão: HABBLAUD_PORT ou ${DEFAULT_PORT})
  --room <pasta>      pasta fixa cuja basename vira a sala (padrão: ~/OpenBot/Devin)
  --agents-root <dir> raiz das sessões gerenciadas pelo OpenBot (padrão: ~/OpenBot/Agents)
  -h, --help          mostra esta ajuda`;

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function obj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

function expandHome(p, home) {
  const s = String(p ?? '').trim();
  if (!s) return s;
  return s === '~' ? home : s.startsWith('~/') || s.startsWith('~\\') ? join(home, s.slice(2)) : s;
}

/** Opções do hook: porta do Habblaud, sala fixa e raiz usada na deduplicação do OpenBot. */
export function parseArgs(argv, env = process.env, home = homedir()) {
  const envPort = Number.parseInt(env.HABBLAUD_PORT ?? '', 10);
  let port = Number.isInteger(envPort) && envPort > 0 && envPort < 65_536 ? envPort : DEFAULT_PORT;
  let room = expandHome(env.HABBLAUD_DEVIN_ROOM?.trim() || join(home, 'OpenBot', 'Devin'), home);
  let agentsRoot = expandHome(env.HABBLAUD_OPENBOT_AGENTS_DIR?.trim() || join(home, 'OpenBot', 'Agents'), home);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return 'help';
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const inline = eq > 0 && a.startsWith('--') ? a.slice(eq + 1) : undefined;
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`${flag} precisa de um valor.`);
      return v;
    };
    if (flag === '--port') {
      port = Number(value());
      if (!Number.isInteger(port) || port <= 0 || port >= 65_536) throw new UsageError('--port precisa de um número entre 1 e 65535.');
    } else if (flag === '--room') room = expandHome(value(), home);
    else if (flag === '--agents-root') agentsRoot = expandHome(value(), home);
    else throw new UsageError(`opção desconhecida: ${a}`);
  }
  return { port, room, agentsRoot };
}

export function usageText() {
  return USAGE;
}

/** Normalização textual de caminho para comparar raízes no Windows e no POSIX. */
export function normalizeForMatch(raw) {
  let p = String(raw ?? '').trim();
  if (/^\\\\\?\\UNC\\/i.test(p)) p = `\\\\${p.slice(8)}`;
  else if (p.startsWith('\\\\?\\')) p = p.slice(4);
  p = p.replace(/^file:\/\/(?:localhost)?/i, '');
  try {
    p = decodeURIComponent(p);
  } catch {
    // caminho com % inválido: compara como veio
  }
  p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  p = p.replace(/^[a-z](?=:(?:\/|$))/, (d) => d.toUpperCase());
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

function windowsLike(p) {
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(p) || p.startsWith('//');
}

/** cwd igual a root ou dentro dela, com limite de segmento e sem depender de maiúsculas no Windows. */
export function isUnderDir(cwd, root) {
  const c0 = normalizeForMatch(cwd);
  const r0 = normalizeForMatch(root);
  if (!c0 || !r0) return false;
  const ci = windowsLike(c0) || windowsLike(r0);
  const c = ci ? c0.toLowerCase() : c0;
  const r = ci ? r0.toLowerCase() : r0;
  return c === r || c.startsWith(r === '/' ? '/' : `${r}/`);
}

/** cwd real da sessão, conforme o envelope do hook do Devin; o projeto também vem em DEVIN_PROJECT_DIR. */
export function sessionCwd(input, env = process.env, fallback = process.cwd()) {
  return str(input.cwd) || str(input.project_dir) || str(env.DEVIN_PROJECT_DIR) || fallback;
}

/** Sessão gerenciada pelo OpenBot? O caminho é a prova principal; metadados conhecidos são reforço. */
export function isOpenBotSession(input, env, agentsRoot, fallbackCwd = process.cwd()) {
  if (str(env.OPENBOT_AGENT_ID) || str(env.OPENBOT_AGENT) || str(input.openbot_agent_id) || str(input.openbotAgentId)) return true;
  return isUnderDir(sessionCwd(input, env, fallbackCwd), agentsRoot);
}

/** Id curto e estável para a rota externa (session aceita no máximo 200 caracteres). */
export function stableSession(raw) {
  const s = str(raw);
  if (!s) return '';
  return s.length <= 180 ? s : `devin-${createHash('sha256').update(s).digest('hex').slice(0, 40)}`;
}

/** Nomes do Devin → nomes equivalentes que o Habblaud já sabe descrever no formato do Claude Code. */
const CLAUDE_TOOL = new Map(Object.entries({
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  apply_patch: 'Edit',
  notebook_edit: 'NotebookEdit',
  grep: 'Grep',
  glob: 'Glob',
  find_file_by_name: 'Glob',
  exec: 'Bash',
  get_output: 'BashOutput',
  write_to_process: 'BashOutput',
  kill_shell: 'KillShell',
  webfetch: 'WebFetch',
  web_search: 'WebSearch',
  todo_write: 'TodoWrite',
  ask_user_question: 'AskUserQuestion',
  skill: 'Skill',
  run_subagent: 'Task',
  read_subagent: 'TaskOutput',
}));

export function claudeToolName(name) {
  return CLAUDE_TOOL.get(name) ?? name;
}

/** Entrada adaptada quando o formato do Devin difere do formato que o descritor do Habblaud conhece. */
export function claudeToolInput(name, input) {
  const r = obj(input);
  if (name === 'find_file_by_name') return { pattern: r.pattern ?? r.path ?? '' };
  if (name === 'run_subagent') return { description: r.title ?? r.task, subagent_type: r.profile, prompt: r.task };
  if (name === 'write_to_process') return { command: r.text_input ?? r.bytes_input ?? '' };
  return r;
}

function shortPrompt(text) {
  const s = String(text ?? '').trim();
  return s.length > MAX_PROMPT ? `${s.slice(0, MAX_PROMPT)}…` : s;
}

function waitingReason(toolName) {
  if (toolName === 'ask_user_question') return 'responder uma pergunta';
  return toolName === 'exec' ? 'aprovar um comando' : 'aprovar uma permissão';
}

/**
 * O evento externo para este payload de hook, ou undefined quando não há nada a publicar (inclusive a deduplicação
 * do OpenBot). `opts` é o resultado de parseArgs; `env` e `fallbackCwd` entram para testes.
 */
export function eventBody(inputRaw, opts, env = process.env, fallbackCwd = process.cwd()) {
  const input = obj(inputRaw);
  const hookEvent = str(input.hook_event_name);
  const session = stableSession(input.session_id ?? input.trajectory_id);
  if (!hookEvent || !session) return undefined;
  if (isOpenBotSession(input, env, opts.agentsRoot, fallbackCwd)) return undefined;

  const body = { tool: TOOL, toolLabel: TOOL_LABEL, session, cwd: opts.room };
  const model = str(input.model);
  if (model) body.model = model;
  const toolName = str(input.tool_name);

  switch (hookEvent) {
    case 'SessionStart':
      return { ...body, event: 'start' };
    case 'UserPromptSubmit': {
      const text = shortPrompt(input.prompt);
      return text ? { ...body, event: 'prompt', text } : { ...body, event: 'prompt', kind: 'think', text: WORKING_TEXT };
    }
    case 'PreToolUse': {
      if (!toolName) return undefined;
      if (toolName === 'ask_user_question') return { ...body, event: 'waiting', text: waitingReason(toolName) };
      return { ...body, event: 'activity', toolName: claudeToolName(toolName), input: claudeToolInput(toolName, input.tool_input) };
    }
    case 'PostToolUse':
      if (toolName !== 'ask_user_question') return undefined;
      return { ...body, event: 'activity', kind: 'respond', text: 'Pergunta respondida' };
    case 'PermissionRequest':
      return { ...body, event: 'waiting', text: waitingReason(toolName) };
    case 'Stop':
      return { ...body, event: 'idle' };
    case 'SessionEnd':
      return { ...body, event: 'end' };
    default:
      return undefined;
  }
}

/** Manda o evento. Devolve sempre 0: no PreToolUse, sair com 2 bloquearia a ferramenta, o que este conector nunca pode fazer. */
export async function send(body, port, err = (m) => process.stderr.write(`${m}\n`), fetchImpl = fetch) {
  let res;
  try {
    res = await fetchImpl(`http://127.0.0.1:${port}/api/external/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    err(`habblaud: o Habblaud não respondeu em http://127.0.0.1:${port} (${e?.cause?.code ?? e?.name ?? e}); evento ignorado.`);
    return 0;
  }
  if (res.ok) return 0;
  let detail = '';
  try {
    detail = (await res.json()).error ?? '';
  } catch {
    // sem corpo JSON
  }
  err(`habblaud: evento recusado (HTTP ${res.status})${detail ? `: ${detail}` : ''}.`);
  return 0;
}

async function readStdin(stream = process.stdin) {
  let text = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) text += chunk;
  return text;
}

/** Executa o hook a partir do texto do stdin. Nunca lança por causa do Habblaud. */
export async function runHook(stdinText, opts, env = process.env, fetchImpl = fetch, err = (m) => process.stderr.write(`${m}\n`)) {
  let input;
  try {
    input = JSON.parse(stdinText);
  } catch {
    return 0;
  }
  const body = eventBody(input, opts, env);
  if (!body) return 0;
  return send(body, opts.port, err, fetchImpl);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`habblaud: ${e.message}\n\n${USAGE}\n`);
    process.exit(2);
  }
  if (opts === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  process.exitCode = await runHook(await readStdin(), opts);
}

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) await main();
