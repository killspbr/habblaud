// Quem está trabalhando no OpenBot agora, lido do banco local dele (somente leitura, sem gastar token).
//
// A API do Local scripts não informa status. O banco do OpenBot, porém, guarda cada turno de cada agente
// (projection_turns) e a que agente cada conversa pertence (projection_agent_threads). Um turno `running` e sem
// `completed_at` é um agente trabalhando, qualquer que seja o provedor (Codex, Claude, Antigravity, OpenCode...).
//
// Também lista os agentes (id, nome e provedor) para mostrar no escritório até os que não têm Local scripts.
//
// Privacidade: só lê ids de agente, nome, provedor, o status do turno, contagens de rotinas e fila e o nome (título) da próxima rotina; nunca o texto das mensagens nem as instruções. Abre o arquivo com readOnly e
// `query_only`, então não escreve nada nem faz checkpoint do WAL do OpenBot.
import { join } from 'node:path';
import { errMsg, log } from '../log';
import { tr } from '../../shared/i18n';
import type { OpenBotUsage, OpenBotUsageAgent, OpenBotUsageProvider, OpenBotUsageWindow } from '../../shared/types';

/** Um turno "running" mais velho que isto é resto de um travamento, não trabalho de verdade. */
export const OPENBOT_TURN_MAX_AGE_MS = 6 * 3_600_000;

export interface SqliteLike {
  prepare(sql: string): { all(...params: unknown[]): Array<Record<string, unknown>> };
  close(): void;
}
export type SqliteOpen = (path: string) => SqliteLike;

/**
 * Caminho do banco do OpenBot: `HABBLAUD_OPENBOT_DB` (um caminho; `0` ou `off` desliga) ou `%APPDATA%\OpenBot\openbot.db`.
 * undefined = desligado ou sem como saber onde fica.
 */
export function openbotDbPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.HABBLAUD_OPENBOT_DB?.trim();
  if (raw === '0' || raw?.toLowerCase() === 'off') return undefined;
  if (raw) return raw;
  return env.APPDATA ? join(env.APPDATA, 'OpenBot', 'openbot.db') : undefined;
}

// Agente trabalhando = turno running, sem fim e recente, ligado a ele pela thread; `since` = o início do turno mais antigo.
const WORKING_SQL = `
  select agent_id, min(started_at) as since from (
    select t.agent_id as agent_id, r.started_at as started_at
      from projection_agent_threads t join projection_turns r on r.thread_id = t.thread_id
     where r.status = 'running' and r.completed_at is null and r.started_at >= ?
    union all
    select a.agent_id, r.started_at
      from projection_agents a join projection_turns r on r.thread_id = a.thread_id
     where r.status = 'running' and r.completed_at is null and r.started_at >= ?
  ) group by agent_id`;

const AGENTS_SQL = `
  select agent_id as id, json_extract(agent_json, '$.name') as name, json_extract(agent_json, '$.provider') as provider
    from projection_agents`;

/** Consumo: últimas 24 h e 7 dias. */
export const OPENBOT_USAGE_DAY_MS = 24 * 3_600_000;
export const OPENBOT_USAGE_WEEK_MS = 7 * OPENBOT_USAGE_DAY_MS;
/** O consumo muda devagar e a consulta soma alguns milhares de linhas: lê a cada 30 s, não a cada 2 s do status. */
export const OPENBOT_USAGE_EVERY_MS = 30_000;
const TOP_AGENTS = 5;

// Tokens e custo por agente e provedor, só da última semana (occurred_at é ISO em UTC: a comparação de texto vale).
// Só lê números (tokens_json e custo); o modelo, a base do preço e os ids de sessão e de turno não saem do banco.
const USAGE_SQL = `
  select agent_id, provider,
         case when occurred_at >= ? then 1 else 0 end as is_day,
         count(*) as records,
         sum(coalesce(json_extract(tokens_json, '$.uncachedInput'), 0) + coalesce(json_extract(tokens_json, '$.cachedInput'), 0)
           + coalesce(json_extract(tokens_json, '$.cacheCreation'), 0) + coalesce(json_extract(tokens_json, '$.output'), 0)) as tokens,
         sum(coalesce(estimated_cost_usd, 0)) as cost,
         sum(case when estimated_cost_usd is null then 1 else 0 end) as unpriced
    from agent_usage_records
   where occurred_at >= ?
   group by agent_id, provider, is_day`;

const emptyWindow = (): OpenBotUsageWindow => ({ tokens: 0, costUsd: 0, unpriced: 0, records: 0 });
function addTo(w: OpenBotUsageWindow, r: { records: number; tokens: number; cost: number; unpriced: number }): void {
  w.records += r.records;
  w.tokens += r.tokens;
  w.costUsd += r.cost;
  w.unpriced += r.unpriced;
}
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'bigint' ? Number(v) : 0);
const round = (w: OpenBotUsageWindow): OpenBotUsageWindow => ({ ...w, costUsd: Math.round(w.costUsd * 1e4) / 1e4 });

/** Soma as linhas da consulta (agente × provedor × dentro das 24 h ou não) no resumo do cartão de uso. Puro, para testar. */
export function summarizeUsage(rows: Array<Record<string, unknown>>, names: ReadonlyMap<string, string>, at: number): OpenBotUsage {
  const day = emptyWindow();
  const week = emptyWindow();
  const byProvider = new Map<string, { day: OpenBotUsageWindow; week: OpenBotUsageWindow }>();
  const byAgent = new Map<string, OpenBotUsageAgent>();
  for (const r of rows) {
    const row = { records: num(r.records), tokens: num(r.tokens), cost: num(r.cost), unpriced: num(r.unpriced) };
    const provider = typeof r.provider === 'string' && r.provider ? r.provider : '?';
    const id = String(r.agent_id ?? '');
    const isDay = num(r.is_day) === 1;
    const p = byProvider.get(provider) ?? { day: emptyWindow(), week: emptyWindow() };
    byProvider.set(provider, p);
    addTo(week, row);
    addTo(p.week, row);
    if (!isDay) continue;
    addTo(day, row);
    addTo(p.day, row);
    const name = names.get(id);
    const a = byAgent.get(id) ?? { id, ...(name ? { name } : {}), provider, day: emptyWindow() };
    byAgent.set(id, a);
    addTo(a.day, row);
  }
  // Mais caro primeiro; sem preço (custo 0) desempata por tokens.
  const byCost = (x: OpenBotUsageWindow, y: OpenBotUsageWindow) => y.costUsd - x.costUsd || y.tokens - x.tokens;
  const providers: OpenBotUsageProvider[] = [...byProvider]
    .map(([provider, v]) => ({ provider, day: round(v.day), week: round(v.week) }))
    .sort((x, y) => byCost(x.day, y.day) || byCost(x.week, y.week));
  const topAgents = [...byAgent.values()]
    .map((a) => ({ ...a, day: round(a.day) }))
    .sort((x, y) => byCost(x.day, y.day))
    .slice(0, TOP_AGENTS);
  return { at, day: round(day), week: round(week), providers, topAgents };
}

/** Rotinas e fila de um agente do OpenBot (só contagens e o título da próxima rotina). */
export interface OpenBotAgentLoad {
  routinesActive: number;
  routinesTotal: number;
  /** Próxima rotina ativa (título e hora, epoch ms). */
  next?: { name: string; at: number };
  /** Mensagens na fila do agente (entregas ainda não terminadas). */
  queued: number;
}

// Início do turno mais recente de cada agente (só a data): quem não trabalha há muito tempo vai para a sala de descanso.
const LAST_TURN_SQL = `
  select agent_id, max(started_at) as last from (
    select t.agent_id as agent_id, r.started_at as started_at
      from projection_agent_threads t join projection_turns r on r.thread_id = t.thread_id
    union all
    select a.agent_id, r.started_at
      from projection_agents a join projection_turns r on r.thread_id = a.thread_id
  ) group by agent_id`;

const ROUTINES_SQL = `
  select agent_id, sum(active) as active, count(*) as total from projection_agent_routines group by agent_id`;
// O título da rotina (não a instrução) e a hora da próxima execução; só rotinas ativas com execução marcada daqui para a frente.
const NEXT_SQL = `
  select r.agent_id as agent_id, r.name as name, t.next_run_at as at
    from projection_agent_routines r join projection_routine_triggers t on t.routine_id = r.routine_id
   where r.active = 1 and t.next_run_at >= ?
   order by t.next_run_at`;
// Entrega não terminada (na fila ou rodando) e recente: as velhas são resto de um travamento.
const QUEUE_SQL = `
  select recipient_agent_id as agent_id, count(*) as n from projection_deliveries
   where status not in ('completed', 'failed', 'interrupted', 'cancelled') and created_at >= ?
   group by recipient_agent_id`;

/** Agente do OpenBot como o banco o conhece (só os campos seguros). */
export interface OpenBotDbAgent {
  id: string;
  name: string;
  /** Provedor do agente (antigravity, opencode, hermes, devin, claude, codex...). */
  provider?: string;
}

export interface OpenBotDbStatusOptions {
  now?: () => number;
  /** Abre o banco (testes); padrão: `node:sqlite` em modo somente leitura. */
  open?: SqliteOpen;
  /** Intervalo da leitura em ms (padrão 2 s). */
  pollMs?: number;
  /** Chamado quando o consumo (tokens e custo) muda, para o escritório publicar o snapshot novo. */
  onUsage?: () => void;
}

export class OpenBotDbStatus {
  private readonly now: () => number;
  private readonly pollMs: number;
  private open: SqliteOpen | undefined;
  private db: SqliteLike | undefined;
  private working = new Set<string>();
  private workingSinceMap = new Map<string, number>();
  private agentList: OpenBotDbAgent[] = [];
  private loadNow = new Map<string, OpenBotAgentLoad>();
  private lastTurnMap = new Map<string, number>();
  private usageNow: OpenBotUsage | undefined;
  private usageAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private warned = false;
  private readonly onUsage: (() => void) | undefined;

  constructor(
    private readonly path: string,
    opts: OpenBotDbStatusOptions = {},
  ) {
    this.onUsage = opts.onUsage;
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? 2_000;
    this.open = opts.open;
  }

  /** Agentes do OpenBot com um turno em andamento (última leitura). */
  workingAgentIds(): ReadonlySet<string> {
    return this.working;
  }

  /** Quando começou o turno em andamento de cada agente trabalhando (epoch ms; só os que têm hora válida). */
  workingSince(): ReadonlyMap<string, number> {
    return this.workingSinceMap;
  }

  /** Todos os agentes do OpenBot (última leitura), com ou sem Local scripts. */
  agents(): readonly OpenBotDbAgent[] {
    return this.agentList;
  }

  /** Início do turno mais recente de cada agente (epoch ms; última leitura, a cada 30 s). Agente sem turno não consta. */
  lastTurnAt(): ReadonlyMap<string, number> {
    return this.lastTurnMap;
  }

  /** Rotinas e fila por agente (última leitura, a cada 30 s); agentes sem nada ficam de fora. */
  agentLoad(): ReadonlyMap<string, OpenBotAgentLoad> {
    return this.loadNow;
  }

  /** Tokens e custo estimado dos agentes (últimas 24 h e 7 dias); undefined sem o banco ou sem a tabela de uso. */
  usage(): OpenBotUsage | undefined {
    return this.usageNow;
  }

  /** Carrega o `node:sqlite` (ausente em Node antigo: o recurso fica desligado, o resto do Habblaud segue). */
  async load(): Promise<boolean> {
    if (this.open) return true;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      this.open = (p) => {
        const db = new DatabaseSync(p, { readOnly: true });
        db.exec('PRAGMA query_only = ON');
        return db as unknown as SqliteLike;
      };
      return true;
    } catch (err) {
      this.warnOnce(tr('OpenBot: sem node:sqlite neste Node, o status de trabalho dos agentes vem só das sessões nativas ({0})', [errMsg(err)]));
      return false;
    }
  }

  async start(): Promise<void> {
    if (this.timer || !(await this.load())) return;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.closeDb();
  }

  /** Uma leitura. Erro (banco fechado, OpenBot atualizando o esquema) mantém o último estado vazio e tenta de novo. */
  refresh(): void {
    if (!this.open) return;
    try {
      this.db ??= this.open(this.path);
      const cutoff = new Date(this.now() - OPENBOT_TURN_MAX_AGE_MS).toISOString();
      const rows = this.db.prepare(WORKING_SQL).all(cutoff, cutoff);
      this.working = new Set(rows.map((r) => String(r.agent_id)));
      this.workingSinceMap = new Map(
        rows.flatMap((r): Array<[string, number]> => {
          const at = typeof r.since === 'string' ? Date.parse(r.since) : Number.NaN;
          return Number.isFinite(at) ? [[String(r.agent_id), at]] : [];
        }),
      );
    } catch (err) {
      this.working = new Set();
      this.workingSinceMap = new Map();
      this.closeDb();
      this.warnOnce(tr('OpenBot: não consegui ler o status no banco local ({0})', [errMsg(err)]));
    }
    // A lista de agentes é independente do status: um esquema sem esses campos não derruba o "trabalhando".
    try {
      this.db ??= this.open(this.path);
      this.agentList = this.db
        .prepare(AGENTS_SQL)
        .all()
        .flatMap((r): OpenBotDbAgent[] => {
          const id = typeof r.id === 'string' ? r.id : '';
          const name = typeof r.name === 'string' ? r.name.trim() : '';
          if (!id || !name) return [];
          return [{ id, name, ...(typeof r.provider === 'string' && r.provider ? { provider: r.provider } : {}) }];
        });
    } catch {
      this.agentList = [];
    }
    this.refreshUsage();
  }

  /** O consumo é independente do status e dos agentes: sem a tabela de uso, só o cartão some. */
  private refreshUsage(): void {
    const now = this.now();
    if (this.usageAt && now - this.usageAt < OPENBOT_USAGE_EVERY_MS) return;
    this.usageAt = now;
    this.refreshLoad(now);
    let next: OpenBotUsage | undefined;
    try {
      this.db ??= this.open!(this.path);
      const rows = this.db.prepare(USAGE_SQL).all(new Date(now - OPENBOT_USAGE_DAY_MS).toISOString(), new Date(now - OPENBOT_USAGE_WEEK_MS).toISOString());
      next = summarizeUsage(rows, new Map(this.agentList.map((a) => [a.id, a.name])), now);
    } catch {
      next = undefined;
    }
    // `at` muda a cada leitura: só republica quando os números mudam.
    const same = JSON.stringify(next && { ...next, at: 0 }) === JSON.stringify(this.usageNow && { ...this.usageNow, at: 0 });
    this.usageNow = next;
    if (!same) this.onUsage?.();
  }

  /** Rotinas e fila: independentes do resto; erro (esquema diferente) só esvazia este pedaço. */
  private refreshLoad(now: number): void {
    const load = new Map<string, OpenBotAgentLoad>();
    const of = (id: string): OpenBotAgentLoad => {
      let l = load.get(id);
      if (!l) load.set(id, (l = { routinesActive: 0, routinesTotal: 0, queued: 0 }));
      return l;
    };
    try {
      this.db ??= this.open!(this.path);
      for (const r of this.db.prepare(ROUTINES_SQL).all()) {
        const l = of(String(r.agent_id));
        l.routinesActive = num(r.active);
        l.routinesTotal = num(r.total);
      }
      for (const r of this.db.prepare(NEXT_SQL).all(new Date(now).toISOString())) {
        const l = of(String(r.agent_id));
        const at = typeof r.at === 'string' ? Date.parse(r.at) : Number.NaN;
        if (!l.next && Number.isFinite(at) && typeof r.name === 'string' && r.name.trim()) l.next = { name: r.name.trim().slice(0, 80), at };
      }
      for (const r of this.db.prepare(QUEUE_SQL).all(new Date(now - OPENBOT_TURN_MAX_AGE_MS).toISOString())) of(String(r.agent_id)).queued = num(r.n);
    } catch {
      load.clear();
    }
    this.loadNow = load;
    try {
      this.db ??= this.open!(this.path);
      this.lastTurnMap = new Map(
        this.db.prepare(LAST_TURN_SQL).all().flatMap((r): Array<[string, number]> => {
          const at = typeof r.last === 'string' ? Date.parse(r.last) : Number.NaN;
          return Number.isFinite(at) ? [[String(r.agent_id), at]] : [];
        }),
      );
    } catch {
      this.lastTurnMap = new Map();
    }
  }

  private closeDb(): void {
    try {
      this.db?.close();
    } catch {
      /* já fechado */
    }
    this.db = undefined;
  }

  private warnOnce(msg: string): void {
    if (this.warned) return;
    this.warned = true;
    log.warn(msg);
  }
}
