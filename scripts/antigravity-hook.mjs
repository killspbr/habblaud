#!/usr/bin/env node
// Hook do Antigravity (hooks.json legado) → Habblaud. Lê o JSON do evento no stdin e publica em
// POST /api/external/events, sem chamar modelo nenhum (zero token). Hooks do Antigravity são síncronos, mas falham
// aberto: este script responde `{}` no stdout (exceto em PreToolUse, onde não responde nada para não virar decisão)
// e nunca bloqueia ferramenta, prompt ou sessão.
//
// Eventos legados do Antigravity usados:
//   SessionStart       → start (o boneco entra na sala fixa "Antigravity")
//   PreInvocation      → prompt quando invocationNum é 0 (a instrução; sem texto, vira status de trabalho)
//   PreToolUse         → activity em ferramentas de leitura; waiting em ferramentas que podem pedir aprovação
//   PostToolUse        → activity da ferramenta que estava em waiting (ou saída da pergunta)
//   Stop               → idle
//
// O Antigravity 1.5.x não tem SessionEnd nem PermissionRequest no contrato de hooks. Por isso o fim visual da
// sessão direta fica a cargo da varredura de sessões externas ociosas do Habblaud; documentamos essa limitação.
//
// Sessões ACP (`antigravity-acp` nos caminhos da sessão) ou dentro de OpenBot\Agents são ignoradas: esses agentes já
// aparecem uma vez como agentes do OpenBot. A sala é sempre a pasta configurada em --room (padrão
// ~/OpenBot/Antigravity); o cwd real da sessão serve só para esta deduplicação.
import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PORT = 4747;
const TIMEOUT_MS = 850;
const MAX_PROMPT = 1_000;
const TOOL = 'antigravity';
const TOOL_LABEL = 'Antigravity';
const WORKING_TEXT = 'Trabalhando no Antigravity';

export class UsageError extends Error {}

const USAGE = `Uso: node scripts/antigravity-hook.mjs [--port <n>] [--room <pasta>] [--agents-root <pasta>]

Hook interno do Habblaud: o instalador (npm run antigravity:install) aponta os hooks globais do Antigravity para este script.
  --port <n>          porta do Habblaud (padrão: HABBLAUD_PORT ou ${DEFAULT_PORT})
  --room <pasta>      pasta fixa cuja basename vira a sala (padrão: ~/OpenBot/Antigravity)
  --agents-root <dir> raiz das sessões gerenciadas pelo OpenBot (padrão: ~/OpenBot/Agents)
  -h, --help          mostra esta ajuda`;

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function obj(v) {
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(v);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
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
  let room = expandHome(env.HABBLAUD_ANTIGRAVITY_ROOM?.trim() || join(home, 'OpenBot', 'Antigravity'), home);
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

/** cwd real da sessão, conforme o envelope camelCase do hook do Antigravity. */
export function sessionCwd(input, env = process.env, fallback = process.cwd()) {
  const firstWorkspace = Array.isArray(input.workspacePaths) ? input.workspacePaths.find((p) => typeof p === 'string' && p.trim()) : undefined;
  return str(input.cwd) || str(firstWorkspace) || str(input.project_dir) || str(env.DEVIN_PROJECT_DIR) || fallback;
}

/** A interface ACP é a usada pelo OpenBot; ela grava sessões em ~/.gemini/antigravity-acp. */
export function isAcpSession(input) {
  const paths = [input.transcriptPath, input.artifactDirectoryPath].map(str).filter(Boolean).join('\n');
  return /(^|[\\/])antigravity-acp([\\/]|$)/i.test(paths);
}

/** Sessão gerenciada pelo OpenBot? O produto ACP é a prova principal; cwd e metadados são reforço. */
export function isOpenBotSession(input, env, agentsRoot, fallbackCwd = process.cwd()) {
  if (isAcpSession(input)) return true;
  if (str(env.OPENBOT_AGENT_ID) || str(env.OPENBOT_AGENT) || str(input.openbot_agent_id) || str(input.openbotAgentId)) return true;
  return isUnderDir(sessionCwd(input, env, fallbackCwd), agentsRoot);
}

/** Id curto e estável para a rota externa (session aceita no máximo 200 caracteres). */
export function stableSession(raw) {
  const s = str(raw);
  if (!s) return '';
  return s.length <= 180 ? s : `antigravity-${createHash('sha256').update(s).digest('hex').slice(0, 40)}`;
}

/** Nomes do Antigravity → nomes equivalentes que o Habblaud já sabe descrever no formato do Claude Code. */
const CLAUDE_TOOL = new Map(Object.entries({
  view_file: 'Read',
  read_file: 'Read',
  write_file: 'Write',
  write_to_file: 'Write',
  create_file: 'Write',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_edit_file: 'MultiEdit',
  run_command: 'Bash',
  execute_command: 'Bash',
  command_status: 'BashOutput',
  grep_search: 'Grep',
  search_codebase: 'Grep',
  search_web: 'WebSearch',
  list_dir: 'LS',
  list_files: 'Glob',
  glob_search: 'Glob',
  browser_open_url: 'WebFetch',
  open_browser_url: 'WebFetch',
  read_url_content: 'WebFetch',
  ask_question: 'AskUserQuestion',
  ask_user: 'AskUserQuestion',
}));

export function claudeToolName(name) {
  return CLAUDE_TOOL.get(name) ?? name;
}

function firstString(input, keys) {
  for (const key of keys) {
    const value = str(input[key]);
    if (value) return value;
  }
  return '';
}

/** Entrada adaptada quando o formato do Antigravity difere do formato que o descritor do Habblaud conhece. */
export function claudeToolInput(name, input) {
  const r = obj(input);
  const file = firstString(r, ['TargetFile', 'targetFile', 'AbsolutePath', 'absolutePath', 'file_path', 'filePath', 'path', 'Path']);
  const command = firstString(r, ['CommandLine', 'commandLine', 'command', 'Command', 'cmd', 'shell_command']);
  const query = firstString(r, ['Query', 'query', 'pattern', 'Pattern', 'SearchQuery', 'searchQuery', 'regex']);
  const url = firstString(r, ['url', 'Url', 'URL']);
  const mapped = claudeToolName(name);
  if (mapped === 'Bash') return { command, description: firstString(r, ['Description', 'description']) };
  if (mapped === 'Read' || mapped === 'Write' || mapped === 'Edit' || mapped === 'MultiEdit' || mapped === 'LS') return { ...r, file_path: file };
  if (mapped === 'Grep') return { ...r, pattern: query, path: file };
  if (mapped === 'Glob') return { pattern: query || file };
  if (mapped === 'WebSearch') return { query };
  if (mapped === 'WebFetch') return { url };
  return r;
}

function shortPrompt(text) {
  const s = String(text ?? '').trim();
  return s.length > MAX_PROMPT ? `${s.slice(0, MAX_PROMPT)}…` : s;
}

function hookEventOf(input) {
  return str(input.hookEventName) || str(input.hook_event_name);
}

/** PreToolUse exige uma decisão; este conector só observa, então não deve responder `{}` (que nega a ferramenta). */
export function isPreToolUsePayload(stdinText) {
  try {
    return hookEventOf(JSON.parse(stdinText)) === 'PreToolUse';
  } catch {
    return false;
  }
}

function toolCallOf(input) {
  const call = obj(input.toolCall ?? input.tool_call);
  const name = str(call.name) || str(input.tool_name) || str(input.toolName);
  const args = Object.keys(call).length ? call.args : input.tool_input ?? input.toolInput;
  return { name, args: obj(args) };
}

function isAskTool(name) {
  return /^(ask_question|ask_user|ask_user_question)$/i.test(name) || /ask.*question/i.test(name);
}

/**
 * Ferramentas que normalmente passam pela aprovação do usuário no Antigravity interativo. Não existe evento
 * PermissionRequest: PreToolUse é o único ponto anterior à espera. Nelas o escritório entra em `waiting` no Pre e
 * recebe a atividade real no Post; se for auto-aprovada, a espera dura só milissegundos.
 */
export function isApprovalProneTool(name) {
  const n = name.toLowerCase();
  return (
    n === 'run_command' ||
    n === 'execute_command' ||
    n.includes('write') ||
    n.includes('edit') ||
    n.includes('delete') ||
    n.includes('move') ||
    n.includes('patch') ||
    n.startsWith('browser_') ||
    n.startsWith('computer_')
  );
}

function waitingReason(toolName) {
  if (isAskTool(toolName)) return 'responder uma pergunta';
  return /run_command|execute_command/i.test(toolName) ? 'aprovar um comando' : 'aprovar uma permissão';
}

function promptText(input) {
  return shortPrompt(
    str(input.prompt) ||
      str(input.userPrompt) ||
      str(input.userInput) ||
      str(input.message) ||
      str(input.text) ||
      str(input.lastUserInput),
  );
}

/** PreInvocation roda antes de cada chamada ao modelo; invocationNum 0 é a primeira do turno do usuário. */
function firstInvocation(input) {
  const raw = input.invocationNum ?? input.invocation_num;
  if (raw === undefined || raw === null || raw === '') return true;
  const n = Number(raw);
  return !Number.isFinite(n) || n === 0;
}

/**
 * O evento externo para este payload de hook, ou undefined quando não há nada a publicar (inclusive a deduplicação
 * do OpenBot). `opts` é o resultado de parseArgs; `env` e `fallbackCwd` entram para testes.
 */
export function eventBody(inputRaw, opts, env = process.env, fallbackCwd = process.cwd()) {
  const input = obj(inputRaw);
  const hookEvent = hookEventOf(input);
  const session = stableSession(input.conversationId ?? input.session_id ?? input.sessionId ?? input.trajectory_id ?? input.trajectoryId);
  if (!hookEvent || !session) return undefined;
  if (isOpenBotSession(input, env, opts.agentsRoot, fallbackCwd)) return undefined;

  const body = { tool: TOOL, toolLabel: TOOL_LABEL, session, cwd: opts.room };
  const model = str(input.modelName) || str(input.model);
  if (model) body.model = model;
  const { name: toolName, args: toolInput } = toolCallOf(input);

  switch (hookEvent) {
    case 'SessionStart':
      return { ...body, event: 'start' };
    case 'PreInvocation': {
      if (!firstInvocation(input)) return undefined;
      const text = promptText(input);
      return text ? { ...body, event: 'prompt', text } : { ...body, event: 'prompt', kind: 'think', text: WORKING_TEXT };
    }
    case 'PreToolUse': {
      if (!toolName) return undefined;
      if (isAskTool(toolName) || isApprovalProneTool(toolName)) return { ...body, event: 'waiting', text: waitingReason(toolName) };
      return { ...body, event: 'activity', toolName: claudeToolName(toolName), input: claudeToolInput(toolName, toolInput) };
    }
    case 'PostToolUse': {
      if (!toolName) return undefined;
      if (isAskTool(toolName)) return { ...body, event: 'activity', kind: 'respond', text: 'Pergunta respondida' };
      if (!isApprovalProneTool(toolName)) return undefined;
      const error = str(input.error);
      if (error) return { ...body, event: 'activity', kind: 'error', text: 'Ferramenta falhou', detail: error };
      return { ...body, event: 'activity', toolName: claudeToolName(toolName), input: claudeToolInput(toolName, toolInput) };
    }
    case 'Stop':
      return { ...body, event: 'idle' };
    default:
      return undefined;
  }
}

/** Manda o evento. Devolve sempre 0: o conector nunca pode bloquear ou negar nada no Antigravity. */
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
    process.stdout.write('{}\n');
    process.exit(2);
  }
  if (opts === 'help') {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  let stdinText = '';
  let preToolUse = false;
  try {
    stdinText = await readStdin();
    preToolUse = isPreToolUsePayload(stdinText);
    process.exitCode = await runHook(stdinText, opts);
  } finally {
    // O contrato de hooks do Antigravity espera um objeto JSON no stdout. `{}` significa "sem intervenção", exceto em
    // PreToolUse: ali `{}` é tratado como ausência de decisão e nega a ferramenta. Para só observar, este hook não
    // responde nada e deixa a execução falhar aberta, preservando a permissão normal do Antigravity.
    if (!preToolUse) process.stdout.write('{}\n');
  }
}

function isMain() {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((e) => {
    try {
      process.stderr.write(`habblaud: ${e?.stack ?? e}\n`);
      process.stdout.write('{}\n');
    } catch {
      // nada a fazer
    }
    process.exitCode = 0;
  });
}
