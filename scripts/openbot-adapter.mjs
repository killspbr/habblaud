/**
 * Prototipo isolado e estritamente read-only: mapeia a saida documentada de `openbot.list_agents`
 * para eventos externos do Habblaud (`POST /api/external/events`).
 *
 * Limites de seguranca:
 * - Nunca le ou escreve diretorios internos/sessoes do OpenBot, Claude ou Codex.
 * - Aceita apenas destino loopback (`127.0.0.1` / `localhost` / `[::1]`).
 * - Nao cria servico persistente nem envia dados para fora da maquina.
 * - Deduplicacao opcional apenas por vinculo exato de `agent.id` no `cwd` (`OpenBot\Agents\<id>`),
 *   nunca por nome de exibicao.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const OPENBOT_AGENT_DIR_RE = /[\\/]OpenBot[\\/]Agents[\\/](agent-[a-f0-9-]+)(?:[\\/]|$)/i;

export function assertLoopbackUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:') {
    throw new Error(`Protocolo nao permitido (apenas http loopback): ${url.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(`Host externo bloqueado (apenas loopback): ${url.hostname}`);
  }
  return url;
}

export function extractOpenBotAgentIdFromPath(cwdPath) {
  if (!cwdPath || typeof cwdPath !== 'string') return undefined;
  const m = OPENBOT_AGENT_DIR_RE.exec(cwdPath);
  return m ? m[1].toLowerCase() : undefined;
}

export function findNativeOpenBotAgentIds(snapshot) {
  const nativeIds = new Set();
  const agents = Array.isArray(snapshot?.agents) ? snapshot.agents : [];
  for (const a of agents) {
    if (!a || a.provider === 'external') continue;
    const id = extractOpenBotAgentIdFromPath(a.roomId ?? a.cwd ?? '');
    if (id) nativeIds.add(id);
  }
  return nativeIds;
}

export function mapAgentToExternalEvent(agent, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  if (!isAbsolute(cwd) && !/^[A-Za-z]:[\\/]/.test(cwd)) {
    throw new Error('cwd precisa ser um caminho absoluto');
  }
  const session = String(agent?.id ?? '').trim();
  if (!session) throw new Error('agent.id obrigatorio');

  const name = String(agent?.name ?? session).trim().slice(0, 120);
  const title = String(agent?.title ?? name).trim().slice(0, 200);
  const status = String(agent?.status ?? 'ready').toLowerCase();
  const waitingFor = agent?.waitingFor ? String(agent.waitingFor).trim() : '';
  const queued = Number(agent?.queuedMessages ?? 0);

  let event = 'idle';
  let text;
  if (waitingFor) {
    event = 'waiting';
    text = `Aguardando: ${waitingFor}`.slice(0, 120);
  } else if (status === 'working') {
    event = 'prompt';
    text = `Executando turno (${title})`.slice(0, 120);
  } else if (status === 'queued' || queued > 0) {
    event = 'activity';
    text = `Na fila (${queued} msg)`.slice(0, 120);
  }

  const payload = {
    tool: 'openbot',
    toolLabel: 'OpenBot',
    session,
    event,
    cwd,
    title: name,
  };
  if (text) payload.text = text;
  if (event === 'activity') payload.kind = 'wait';
  return payload;
}

export function mapListAgentsPayload(data, options = {}) {
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const skipIds = options.skipAgentIds instanceof Set ? options.skipAgentIds : new Set();
  return agents
    .filter((a) => !skipIds.has(String(a?.id ?? '').trim().toLowerCase()))
    .map((a) => mapAgentToExternalEvent(a, options));
}

export async function fetchNativeAgentIdsFromSnapshot(baseUrl, fetchImpl = fetch) {
  const base = assertLoopbackUrl(baseUrl);
  const endpoint = new URL('/api/snapshot', base).toString();
  const res = await fetchImpl(endpoint, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) return new Set();
  const snapshot = await res.json().catch(() => ({}));
  return findNativeOpenBotAgentIds(snapshot);
}

export async function postExternalEvents(events, baseUrl, fetchImpl = fetch) {
  const base = assertLoopbackUrl(baseUrl);
  const endpoint = new URL('/api/external/events', base).toString();
  const results = [];
  for (const ev of events) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ev),
      signal: AbortSignal.timeout(3000),
    });
    const body = await res.json().catch(() => ({}));
    results.push({ session: ev.session, event: ev.event, status: res.status, ok: res.ok, body });
  }
  return results;
}

// Execucao CLI somente quando chamado diretamente:
// node scripts/openbot-adapter.mjs [--input <json>] [--url http://127.0.0.1:<porta>] [--cwd <pasta>] [--skip-native] [--dry-run]
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const inputPath = getArg('--input');
  const url = getArg('--url') ?? process.env.HABBLAUD_URL ?? 'http://127.0.0.1:4748';
  const cwd = getArg('--cwd') ?? process.cwd();
  const dryRun = args.includes('--dry-run');
  const skipNative = args.includes('--skip-native');

  const rawText = (inputPath ? readFileSync(inputPath, 'utf8') : readFileSync(0, 'utf8')).replace(/^\uFEFF/, '');
  if (!rawText.trim()) {
    console.error('Uso: node scripts/openbot-adapter.mjs [--input <list_agents.json>] [--url http://127.0.0.1:4748] [--cwd <pasta>] [--skip-native] [--dry-run]');
    process.exit(2);
  }
  const raw = JSON.parse(rawText);
  const skipAgentIds = skipNative ? await fetchNativeAgentIdsFromSnapshot(url).catch(() => new Set()) : new Set();
  const events = mapListAgentsPayload(raw, { cwd, skipAgentIds });
  if (dryRun) {
    console.log(JSON.stringify({ dryRun: true, skippedNative: [...skipAgentIds], count: events.length, events }, null, 2));
    process.exit(0);
  }
  const out = await postExternalEvents(events, url);
  console.log(JSON.stringify({ skippedNative: [...skipAgentIds], count: out.length, results: out }, null, 2));
}
