import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OPENBOT_TURN_MAX_AGE_MS, OpenBotDbStatus, openbotDbPath } from './db-status';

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
