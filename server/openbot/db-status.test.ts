import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OPENBOT_TURN_MAX_AGE_MS, OPENBOT_USAGE_EVERY_MS, OpenBotDbStatus, openbotDbPath, summarizeUsage } from './db-status';

const NOW = Date.parse('2026-12-05T15:00:00.000Z');
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeDb(): { path: string; db: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), 'openbot-db-'));
  temps.push(dir);
  const path = join(dir, 'openbot.db');
  const db = new DatabaseSync(path);
  db.exec(`
    create table projection_turns (turn_id text, thread_id text, status text, started_at text, completed_at text, message_json text);
    create table projection_agent_threads (thread_id text, agent_id text);
    create table projection_agents (agent_id text, thread_id text, agent_json text);
  `);
  return { path, db };
}

const turn = (db: DatabaseSync, id: string, thread: string, status: string, startedMsAgo: number, done: boolean) =>
  db.prepare('insert into projection_turns (turn_id, thread_id, status, started_at, completed_at) values (?,?,?,?,?)').run(id, thread, status, iso(startedMsAgo), done ? iso(startedMsAgo - 1000) : null);

describe('OpenBotDbStatus', () => {
  it('só conta turno running, sem fim e recente, ligado ao agente pela thread', async () => {
    const { path, db } = makeDb();
    const link = db.prepare('insert into projection_agent_threads values (?,?)');
    link.run('t-dir', 'agent-diretor');
    link.run('t-dev', 'agent-dev');
    link.run('t-old', 'agent-travado');
    link.run('t-done', 'agent-concluido');
    db.prepare('insert into projection_agents (agent_id, thread_id) values (?,?)').run('agent-so-em-agents', 't-via-agents');

    turn(db, '1', 't-dir', 'running', 30_000, false); // trabalhando
    turn(db, '2', 't-dev', 'completed', 60_000, true); // acabou
    turn(db, '3', 't-old', 'running', OPENBOT_TURN_MAX_AGE_MS + 60_000, false); // resto de um travamento
    turn(db, '4', 't-done', 'interrupted', 20_000, true);
    turn(db, '5', 't-via-agents', 'running', 5_000, false); // thread só em projection_agents
    turn(db, '6', 't-sem-dono', 'running', 5_000, false); // thread que não é de nenhum agente
    db.close();

    const st = new OpenBotDbStatus(path, { now: () => NOW });
    expect(await st.load()).toBe(true);
    st.refresh();
    expect([...st.workingAgentIds()].sort()).toEqual(['agent-diretor', 'agent-so-em-agents']);
    // O início real do turno (não a hora em que o Habblaud percebeu).
    expect(st.workingSince().get('agent-diretor')).toBe(NOW - 30_000);
    expect(st.workingSince().get('agent-so-em-agents')).toBe(NOW - 5_000);
    expect(st.workingSince().has('agent-concluido')).toBe(false);
    st.stop();
  });

  it('acompanha as mudanças do banco (começa, termina) sem reabrir o servidor', async () => {
    const { path, db } = makeDb();
    db.prepare('insert into projection_agent_threads values (?,?)').run('t1', 'agent-a');
    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    expect(st.workingAgentIds().size).toBe(0);

    turn(db, '1', 't1', 'running', 1_000, false);
    st.refresh();
    expect(st.workingAgentIds().has('agent-a')).toBe(true);

    db.prepare("update projection_turns set status = 'completed', completed_at = ? where turn_id = '1'").run(iso(0));
    st.refresh();
    expect(st.workingAgentIds().size).toBe(0);
    db.close();
    st.stop();
  });

  it('é somente leitura: não consegue alterar o banco do OpenBot', async () => {
    const { path, db } = makeDb();
    db.close();
    const ro = new DatabaseSync(path, { readOnly: true });
    expect(() => ro.exec("insert into projection_agents (agent_id, thread_id) values ('x','y')")).toThrow();
    ro.close();
  });

  it('lista os agentes com id, nome e provedor, sem ler instruções nem prévias', async () => {
    const { path, db } = makeDb();
    const add = db.prepare('insert into projection_agents (agent_id, thread_id, agent_json) values (?,?,?)');
    add.run('agent-a', 't-a', JSON.stringify({ id: 'agent-a', name: 'Gerente de RH', provider: 'opencode', description: 'SEGREDO-DESCRICAO', preview: 'SEGREDO-PREVIA' }));
    add.run('agent-b', 't-b', JSON.stringify({ id: 'agent-b', name: '  Operador LinkedIn ', provider: 'claude', allowAutomation: true }));
    add.run('agent-sem-nome', 't-c', JSON.stringify({ id: 'agent-sem-nome', provider: 'hermes' }));
    add.run('agent-sem-json', 't-d', null);
    db.close();

    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    expect([...st.agents()].sort((x, y) => x.id.localeCompare(y.id))).toEqual([
      { id: 'agent-a', name: 'Gerente de RH', provider: 'opencode' },
      { id: 'agent-b', name: 'Operador LinkedIn', provider: 'claude' },
    ]);
    expect(JSON.stringify(st.agents())).not.toContain('SEGREDO');
    st.stop();
  });

  it('esquema sem os campos dos agentes não derruba o status de trabalho', async () => {
    const { path, db } = makeDb();
    db.exec('drop table projection_agents');
    db.exec('create table projection_agents (agent_id text, thread_id text)');
    db.prepare('insert into projection_agent_threads values (?,?)').run('t1', 'agent-a');
    turn(db, '1', 't1', 'running', 1_000, false);
    db.close();
    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    expect(st.workingAgentIds().has('agent-a')).toBe(true);
    expect(st.agents()).toEqual([]);
    st.stop();
  });

  it('banco ausente ou com outro esquema não derruba nada: fica vazio e volta quando der', async () => {
    const st = new OpenBotDbStatus(join(tmpdir(), 'nao-existe-openbot.db'), { now: () => NOW });
    await st.load();
    st.refresh();
    expect(st.workingAgentIds().size).toBe(0);
    st.stop();
  });
});

describe('openbotDbPath', () => {
  it('usa %APPDATA%\\OpenBot\\openbot.db, aceita override e desliga com 0/off', () => {
    expect(openbotDbPath({ APPDATA: join('C:', 'a') })).toBe(join('C:', 'a', 'OpenBot', 'openbot.db'));
    expect(openbotDbPath({ HABBLAUD_OPENBOT_DB: 'D:\\x.db', APPDATA: 'C:\\a' })).toBe('D:\\x.db');
    expect(openbotDbPath({ HABBLAUD_OPENBOT_DB: '0', APPDATA: 'C:\\a' })).toBeUndefined();
    expect(openbotDbPath({ HABBLAUD_OPENBOT_DB: 'OFF', APPDATA: 'C:\\a' })).toBeUndefined();
    expect(openbotDbPath({})).toBeUndefined();
  });
});

describe('consumo (tokens e custo)', () => {
  function usageDb() {
    const { path, db } = makeDb();
    db.exec(`create table agent_usage_records (agent_id text, record_id text, session_id text, turn_id text, provider text, model text,
      occurred_at text, tokens_json text, estimated_cost_usd real, rate_basis text, recorded_at text)`);
    const add = (agent: string, provider: string, msAgo: number, tokens: object, cost: number | null) =>
      db
        .prepare('insert into agent_usage_records values (?,?,?,?,?,?,?,?,?,?,?)')
        .run(agent, `r${Math.random()}`, 's', 't', provider, 'modelo-secreto', iso(msAgo), JSON.stringify(tokens), cost, 'BASE-SECRETA', iso(msAgo));
    return { path, db, add };
  }

  it('soma 24 h e 7 dias por provedor e agente, sem contar preço ausente como zero', async () => {
    const { path, db, add } = usageDb();
    db.prepare('insert into projection_agents (agent_id, thread_id, agent_json) values (?,?,?)').run('a1', 't', JSON.stringify({ id: 'a1', name: 'Diretor Geral', provider: 'codex' }));
    add('a1', 'codex', 60_000, { uncachedInput: 1000, cachedInput: 500, cacheCreation: 0, output: 250 }, 1.5);
    add('a1', 'codex', 2 * 3_600_000, { uncachedInput: 100, cachedInput: null, cacheCreation: 10, output: 40 }, 0.5);
    add('a2', 'hermes', 3_600_000, { uncachedInput: null, cachedInput: 4000, cacheCreation: 0, output: 100 }, null); // sem preço
    add('a1', 'codex', 3 * 86_400_000, { uncachedInput: 7000, cachedInput: 0, cacheCreation: 0, output: 0 }, 9); // fora das 24 h
    add('a3', 'claude', 8 * 86_400_000, { uncachedInput: 99999, cachedInput: 0, cacheCreation: 0, output: 0 }, 99); // fora da semana
    db.close();

    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    const u = st.usage()!;
    expect(u.day).toEqual({ tokens: 1750 + 150 + 4100, costUsd: 2, unpriced: 1, records: 3 });
    expect(u.week).toEqual({ tokens: 1750 + 150 + 4100 + 7000, costUsd: 11, unpriced: 1, records: 4 });
    expect(u.providers.map((p) => p.provider)).toEqual(['codex', 'hermes']);
    expect(u.providers[1]).toMatchObject({ provider: 'hermes', day: { costUsd: 0, unpriced: 1, tokens: 4100 } });
    expect(u.topAgents.map((a) => [a.id, a.name])).toEqual([
      ['a1', 'Diretor Geral'],
      ['a2', undefined],
    ]);
    // Só números e nomes: nada de modelo nem da base do preço.
    expect(JSON.stringify(u)).not.toMatch(/SECRET|secreto/i);
    st.stop();
  });

  it('lê de novo só depois do intervalo e avisa quando os números mudam', async () => {
    const { path, db, add } = usageDb();
    let now = NOW;
    let changes = 0;
    const st = new OpenBotDbStatus(path, { now: () => now, onUsage: () => changes++ });
    await st.load();
    st.refresh();
    expect(st.usage()!.day.records).toBe(0);
    expect(changes).toBe(1); // do "sem leitura" para "zerado"

    add('a1', 'codex', 1000, { uncachedInput: 10, cachedInput: 0, cacheCreation: 0, output: 5 }, 0.1);
    now += OPENBOT_USAGE_EVERY_MS - 1;
    st.refresh();
    expect(st.usage()!.day.records).toBe(0); // ainda dentro do intervalo
    now += 1;
    st.refresh();
    expect(st.usage()!.day).toMatchObject({ records: 1, tokens: 15, costUsd: 0.1 });
    expect(changes).toBe(2);

    now += OPENBOT_USAGE_EVERY_MS;
    st.refresh(); // nada novo: não republica
    expect(changes).toBe(2);
    db.close();
    st.stop();
  });

  it('banco sem a tabela de consumo: sem cartão, e o status de trabalho segue', async () => {
    const { path, db } = makeDb();
    db.prepare('insert into projection_agent_threads values (?,?)').run('t1', 'agent-a');
    turn(db, '1', 't1', 'running', 1_000, false);
    db.close();
    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    expect(st.usage()).toBeUndefined();
    expect(st.workingAgentIds().has('agent-a')).toBe(true);
    st.stop();
  });

  it('summarizeUsage limita aos 5 agentes que mais gastaram nas 24 h', () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ agent_id: `a${i}`, provider: 'codex', is_day: 1, records: 1, tokens: 10, cost: i, unpriced: 0 }));
    const u = summarizeUsage(rows, new Map(), NOW);
    expect(u.topAgents.map((a) => a.id)).toEqual(['a7', 'a6', 'a5', 'a4', 'a3']);
    expect(u.day.costUsd).toBe(28);
  });
});

describe('rotinas e fila', () => {
  function loadDb() {
    const { path, db } = makeDb();
    db.exec(`
      create table projection_agent_routines (routine_id text, agent_id text, name text, instruction text, active integer);
      create table projection_routine_triggers (trigger_id text, routine_id text, next_run_at text);
      create table projection_deliveries (delivery_id text, recipient_agent_id text, status text, created_at text);
    `);
    const routine = (id: string, agent: string, name: string, active: number, nextMsFromNow?: number) => {
      db.prepare('insert into projection_agent_routines values (?,?,?,?,?)').run(id, agent, name, 'INSTRUCAO-SECRETA', active);
      if (nextMsFromNow !== undefined) db.prepare('insert into projection_routine_triggers values (?,?,?)').run(`t-${id}`, id, new Date(NOW + nextMsFromNow).toISOString());
    };
    const delivery = (id: string, agent: string, status: string, msAgo: number) =>
      db.prepare('insert into projection_deliveries values (?,?,?,?)').run(id, agent, status, iso(msAgo));
    return { path, db, routine, delivery };
  }

  it('conta rotinas ativas, acha a próxima e conta a fila (só o recente e não terminado)', async () => {
    const { path, db, routine, delivery } = loadDb();
    routine('r1', 'a1', 'Disparo de manhã', 1, 3_600_000);
    routine('r2', 'a1', 'Relatório semanal', 1, 7_200_000);
    routine('r3', 'a1', 'Pausada', 0, 60_000); // inativa: não é "próxima"
    routine('r4', 'a1', 'Já passou', 1, -60_000); // execução marcada no passado: não é "próxima"
    routine('r5', 'a2', 'Outra', 0);
    delivery('d1', 'a1', 'running', 60_000);
    delivery('d2', 'a1', 'queued', 120_000);
    delivery('d3', 'a1', 'completed', 60_000);
    delivery('d4', 'a1', 'running', OPENBOT_TURN_MAX_AGE_MS + 60_000); // resto de travamento
    db.close();

    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    const load = st.agentLoad();
    expect(load.get('a1')).toEqual({ routinesActive: 3, routinesTotal: 4, next: { name: 'Disparo de manhã', at: NOW + 3_600_000 }, queued: 2 });
    expect(load.get('a2')).toEqual({ routinesActive: 0, routinesTotal: 1, queued: 0 });
    expect(JSON.stringify([...load])).not.toContain('SECRETA'); // nunca a instrução da rotina
    st.stop();
  });

  it('guarda o início do turno mais recente de cada agente (qualquer status), pelas duas ligações de thread', async () => {
    const { path, db } = makeDb();
    const link = db.prepare('insert into projection_agent_threads values (?,?)');
    link.run('t-a', 'agent-a');
    db.prepare('insert into projection_agents (agent_id, thread_id) values (?,?)').run('agent-b', 't-b');
    turn(db, '1', 't-a', 'completed', 5 * 86_400_000, true);
    turn(db, '2', 't-a', 'completed', 2 * 86_400_000, true); // o mais recente do agent-a
    turn(db, '3', 't-b', 'interrupted', 9 * 86_400_000, true);
    turn(db, '4', 't-sem-dono', 'completed', 1_000, true); // thread sem agente: ignorada
    db.close();
    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    expect(st.lastTurnAt().get('agent-a')).toBe(NOW - 2 * 86_400_000);
    expect(st.lastTurnAt().get('agent-b')).toBe(NOW - 9 * 86_400_000);
    expect(st.lastTurnAt().size).toBe(2);
    st.stop();
  });

  it('esquema sem as tabelas de rotinas: sem linhas extras e o resto segue', async () => {
    const { path, db } = makeDb();
    db.prepare('insert into projection_agent_threads values (?,?)').run('t1', 'agent-a');
    turn(db, '1', 't1', 'running', 1_000, false);
    db.close();
    const st = new OpenBotDbStatus(path, { now: () => NOW });
    await st.load();
    st.refresh();
    expect(st.agentLoad().size).toBe(0);
    expect(st.workingAgentIds().has('agent-a')).toBe(true);
    st.stop();
  });
});
