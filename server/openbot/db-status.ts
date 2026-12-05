// Quem está trabalhando no OpenBot agora, lido do banco local dele (somente leitura, sem gastar token).
//
// A API do Local scripts não informa status. O banco do OpenBot, porém, guarda cada turno de cada agente
// (projection_turns) e a que agente cada conversa pertence (projection_agent_threads). Um turno `running` e sem
// `completed_at` é um agente trabalhando, qualquer que seja o provedor (Codex, Claude, Antigravity, OpenCode...).
//
// Também lista os agentes (id, nome e provedor) para mostrar no escritório até os que não têm Local scripts.
//
// Privacidade: só lê ids de agente, nome, provedor e o status do turno; nunca o texto das mensagens nem as instruções. Abre o arquivo com readOnly e
// `query_only`, então não escreve nada nem faz checkpoint do WAL do OpenBot.
import { join } from 'node:path';
import { errMsg, log } from '../log';
import { tr } from '../../shared/i18n';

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

const WORKING_SQL = `
  select agent_id from projection_agent_threads
   where thread_id in (select thread_id from projection_turns where status = 'running' and completed_at is null and started_at >= ?)
  union
  select agent_id from projection_agents
   where thread_id in (select thread_id from projection_turns where status = 'running' and completed_at is null and started_at >= ?)`;

const AGENTS_SQL = `
  select agent_id as id, json_extract(agent_json, '$.name') as name, json_extract(agent_json, '$.provider') as provider
    from projection_agents`;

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
}

export class OpenBotDbStatus {
  private readonly now: () => number;
  private readonly pollMs: number;
  private open: SqliteOpen | undefined;
  private db: SqliteLike | undefined;
  private working = new Set<string>();
  private agentList: OpenBotDbAgent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private warned = false;

  constructor(
    private readonly path: string,
    opts: OpenBotDbStatusOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.pollMs = opts.pollMs ?? 2_000;
    this.open = opts.open;
  }

  /** Agentes do OpenBot com um turno em andamento (última leitura). */
  workingAgentIds(): ReadonlySet<string> {
    return this.working;
  }

  /** Todos os agentes do OpenBot (última leitura), com ou sem Local scripts. */
  agents(): readonly OpenBotDbAgent[] {
    return this.agentList;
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
    } catch (err) {
      this.working = new Set();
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
