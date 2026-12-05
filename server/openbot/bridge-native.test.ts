import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { Office } from '../model/office';
import { NameStore } from '../model/names';
import { AccountsService } from '../accounts/service';
import { ExternalSource } from '../sources/external/source';
import type { ExcludedSessionStatus } from '../sources/exclude-cwd';
import { OpenBotLocalScriptsClient } from './local-scripts';
import { OpenBotLocalBridge, extrasOf, nativeStateOf } from './bridge';
import type { OpenBotAgentLoad } from './db-status';

const DIRETOR_ID = 'agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0';
const PROSPEC_ID = 'agent-7e2bca24-4d6d-400b-9373-6b48bceeefa4';
const ROOT = join(tmpdir(), 'OpenBot-Agents-fake');

const temps: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => {
  while (servers.length) await new Promise<void>((r) => servers.pop()!.close(() => r()));
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

const native = (over: Partial<ExcludedSessionStatus>): ExcludedSessionStatus => ({
  provider: 'codex',
  key: 'k',
  cwd: join(ROOT, DIRETOR_ID),
  status: 'working',
  at: 0,
  ...over,
});

describe('nativeStateOf', () => {
  it('sem sessão nativa o agente está ocioso', () => {
    expect(nativeStateOf([]).state).toBe('idle');
    expect(nativeStateOf([native({ status: 'idle' })]).state).toBe('idle');
  });

  it('trabalhando (e shell em segundo plano) vira working, com o nome da ferramenta', () => {
    expect(nativeStateOf([native({ status: 'working', provider: 'claude' })])).toMatchObject({ state: 'working', label: 'Claude Code' });
    expect(nativeStateOf([native({ status: 'shell' })]).state).toBe('working');
  });

  it('esperando vence trabalhando, em qualquer ordem', () => {
    const w = native({ key: 'a', status: 'working' });
    const p = native({ key: 'b', status: 'waiting', waitingFor: 'aprovar um comando' });
    expect(nativeStateOf([w, p])).toMatchObject({ state: 'waiting', waitingFor: 'aprovar um comando' });
    expect(nativeStateOf([p, w])).toMatchObject({ state: 'waiting', waitingFor: 'aprovar um comando' });
  });
});

describe('OpenBotLocalBridge: turno em andamento no banco do OpenBot (qualquer provedor)', () => {
  it('põe o boneco para trabalhar sem sessão nativa e o devolve a ocioso quando o turno acaba', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
    temps.push(dir);
    const srv = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/agents') res.end(JSON.stringify([{ id: DIRETOR_ID, name: 'Diretor Geral' }, { id: PROSPEC_ID, name: 'Gerente de Prospecção' }]));
      else res.end(JSON.stringify({ prompts: [], approvals: [], browserTakeovers: [] }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bad address');
    writeFileSync(join(dir, 'url'), `http://127.0.0.1:${addr.port}`);
    writeFileSync(join(dir, 'token'), 'tok');

    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    let working = new Set<string>();
    const since = new Map<string, number>();
    const load = new Map<string, OpenBotAgentLoad>();
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      cwd: dir,
      agentsRoot: ROOT,
      workingAgentIds: () => working,
      workingSince: () => since,
      agentLoad: () => load,
    });
    const statusOf = (id: string) => office.list().find((a) => a.sessionId === id)?.status;
    const activityTexts = (id: string) => office.get(office.list().find((a) => a.sessionId === id)!.id)!.recent.map((r) => r.text);

    await bridge.syncOnce();
    expect(statusOf(PROSPEC_ID)).toBe('idle');

    working = new Set([PROSPEC_ID, 'agent-sem-espelho']);
    const turnStartedAt = Date.now() - 12 * 60_000;
    since.set(PROSPEC_ID, turnStartedAt);
    await bridge.syncOnce();
    expect(statusOf(PROSPEC_ID)).toBe('working');
    // O "há X min" parte do início real do turno no banco.
    expect(office.list().find((a) => a.sessionId === PROSPEC_ID)?.statusSince).toBe(turnStartedAt);
    expect(statusOf(DIRETOR_ID)).toBe('idle');
    expect(activityTexts(PROSPEC_ID).some((t) => t.includes('OpenBot'))).toBe(true);

    // Rotinas e fila viram linhas extras do boneco, sem mudar o status nem criar atividade.
    const prospec = () => office.list().find((a) => a.sessionId === PROSPEC_ID)!;
    const feedBefore = activityTexts(PROSPEC_ID).length;
    load.set(PROSPEC_ID, { routinesActive: 2, routinesTotal: 3, next: { name: 'Disparo', at: 1_800_000_000_000 }, queued: 1 });
    await bridge.syncOnce();
    expect(prospec().extras?.map((e) => e.label)).toEqual(['Rotinas', 'Próxima rotina', 'Fila']);
    expect(prospec().status).toBe('working');
    expect(activityTexts(PROSPEC_ID).length).toBe(feedBefore);
    load.delete(PROSPEC_ID);
    await bridge.syncOnce();
    expect(prospec().extras).toBeUndefined();
    // É um status, não uma instrução: o feed não diz "Nova tarefa:".
    expect(activityTexts(PROSPEC_ID).some((t) => /Nova tarefa/.test(t))).toBe(false);

    const n = activityTexts(PROSPEC_ID).length;
    await bridge.syncOnce();
    await bridge.syncOnce();
    expect(activityTexts(PROSPEC_ID).length).toBe(n); // sem evento repetido

    working = new Set();
    await bridge.syncOnce();
    expect(statusOf(PROSPEC_ID)).toBe('idle');
  });
});

describe('OpenBotLocalBridge: agentes sem Local scripts (só visualização)', () => {
  it('mostra o boneco e o status, nunca aceita mensagem, e encerra o boneco quando o agente some do banco', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
    temps.push(dir);
    const urls: string[] = [];
    const srv = createServer((req, res) => {
      urls.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/agents') res.end(JSON.stringify([{ id: DIRETOR_ID, name: 'Diretor Geral' }]));
      else res.end(JSON.stringify({ prompts: [], approvals: [], browserTakeovers: [] }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bad address');
    writeFileSync(join(dir, 'url'), `http://127.0.0.1:${addr.port}`);
    writeFileSync(join(dir, 'token'), 'tok');

    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    const SEO = 'agent-55ba2da1-1b85-42a0-b713-05b1f9848a6b';
    let db = [
      { id: DIRETOR_ID, name: 'Diretor Geral', provider: 'antigravity' },
      { id: SEO, name: 'Especialista em SEO & Tráfego', provider: 'antigravity' },
    ];
    let working = new Set<string>();
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      agentsRoot: ROOT,
      workingAgentIds: () => working,
      dbAgents: () => db,
    });
    const find = (id: string) => office.list().find((a) => a.sessionId === id);

    await bridge.syncOnce();
    expect(office.list().length).toBe(2);
    expect(find(SEO)?.title).toBe('Especialista em SEO & Tráfego');
    // Todos na sala "OpenBot" (pasta pai de Agents), não na pasta do servidor, qualquer que seja o provedor.
    expect(office.roomName(find(SEO)!.roomId)).toBe(basename(dirname(ROOT)));
    expect(find(SEO)?.roomId).toBe(find(DIRETOR_ID)?.roomId);

    // Só visualização: não recebe mensagem, e o Local scripts nunca foi consultado sobre ele.
    expect(bridge.canMessage(find(SEO)!.id)).toBe(false);
    expect((await bridge.send(find(SEO)!.id, 'oi', 'c1')).ok).toBe(false);
    expect(bridge.canMessage(find(DIRETOR_ID)!.id)).toBe(true);
    expect(urls.some((u) => u.includes(SEO))).toBe(false);

    // O status mostra o provedor.
    working = new Set([SEO]);
    await bridge.syncOnce();
    expect(find(SEO)?.status).toBe('working');
    expect(office.get(find(SEO)!.id)!.recent.some((r) => r.text.includes('Antigravity'))).toBe(true);
    expect(find(DIRETOR_ID)?.status).toBe('idle');

    // Some do banco: o boneco sai. O agente do Local scripts continua.
    db = [db[0]!];
    working = new Set();
    await bridge.syncOnce();
    expect(find(SEO)?.status).toBe('offline'); // sai do escritório depois do período de graça do Office
    expect(find(DIRETOR_ID)?.status).toBe('idle');

  });

  it('agentes parados há muito tempo vão para a sala de descanso e voltam quando trabalham', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
    temps.push(dir); // sem Local scripts: só os do banco
    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    const NOW = 1_800_000_000_000;
    const DAY = 86_400_000;
    const lastTurn = new Map<string, number>([
      ['a-ativo', NOW - 1 * DAY],
      ['a-parado', NOW - 10 * DAY],
      ['a-parado-trabalha', NOW - 10 * DAY],
    ]);
    let working = new Set<string>();
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      agentsRoot: ROOT,
      now: () => NOW,
      lastTurnAt: () => lastTurn,
      workingAgentIds: () => working,
      dbAgents: () => [
        { id: 'a-ativo', name: 'Ativo', provider: 'codex' },
        { id: 'a-parado', name: 'Parado', provider: 'antigravity' },
        { id: 'a-sem-dado', name: 'Sem dado', provider: 'hermes' },
        { id: 'a-parado-trabalha', name: 'Parado que trabalha', provider: 'devin' },
      ],
    });
    working = new Set(['a-parado-trabalha']);
    await bridge.syncOnce();
    const room = (id: string) => office.roomName(office.list().find((a) => a.sessionId === id)!.roomId);
    const OPENBOT = basename(dirname(ROOT));
    // Todos aparecem como agentes do OpenBot (nunca uma sala por provedor); só o parado há muito vai descansar.
    expect(room('a-ativo')).toBe(OPENBOT);
    expect(room('a-sem-dado')).toBe(OPENBOT); // sem dado do último turno: fica na sala de produção
    expect(room('a-parado-trabalha')).toBe(OPENBOT); // trabalhando agora: nunca descansa
    expect(room('a-parado')).toBe('OpenBot - Descanso');

    // Voltou a trabalhar: o mesmo boneco muda de sala.
    const id = office.list().find((a) => a.sessionId === 'a-parado')!.id;
    working = new Set(['a-parado']);
    lastTurn.set('a-parado', NOW);
    await bridge.syncOnce();
    expect(office.list().find((a) => a.sessionId === 'a-parado')!.id).toBe(id);
    expect(room('a-parado')).toBe(OPENBOT);
    // Não oscila: sem mudança, nenhum evento novo de sala.
    await bridge.syncOnce();
    expect(room('a-parado')).toBe(OPENBOT);
  });

  it('restAfterMs: 0 desliga o descanso', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
    temps.push(dir);
    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      agentsRoot: ROOT,
      restAfterMs: 0,
      now: () => 1_800_000_000_000,
      lastTurnAt: () => new Map([['a-1', 0]]),
      dbAgents: () => [{ id: 'a-1', name: 'Antigo', provider: 'hermes' }],
    });
    await bridge.syncOnce();
    expect(office.roomName(office.list()[0]!.roomId)).toBe(basename(dirname(ROOT)));
  });

  it('se o Local scripts ficar fora do ar, o agente continua visível (só visualização) em vez de sumir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
    temps.push(dir); // sem url/token: Local scripts inativo
    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      agentsRoot: ROOT,
      dbAgents: () => [{ id: DIRETOR_ID, name: 'Diretor Geral', provider: 'antigravity' }],
    });
    await bridge.syncOnce();
    expect(office.list().length).toBe(1);
    expect(bridge.canMessage(office.list()[0]!.id)).toBe(false);
  });
});

describe('OpenBotLocalBridge: status vindo da sessão nativa', () => {
  it('mostra working/idle conforme a sessão da pasta do agente, só do agente certo, sem repetir eventos', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
    temps.push(dir);
    const srv = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/agents') {
        res.end(JSON.stringify([{ id: DIRETOR_ID, name: 'Diretor Geral' }, { id: PROSPEC_ID, name: 'Gerente de Prospecção' }]));
      } else res.end(JSON.stringify({ prompts: [], approvals: [], browserTakeovers: [] }));
    });
    servers.push(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bad address');
    writeFileSync(join(dir, 'url'), `http://127.0.0.1:${addr.port}`);
    writeFileSync(join(dir, 'token'), 'tok');

    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    let natives: ExcludedSessionStatus[] = [];
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      cwd: dir,
      agentsRoot: ROOT,
      nativeStatuses: () => natives,
    });
    const statusOf = (openbotId: string) => office.list().find((a) => a.sessionId === openbotId)?.status;

    await bridge.syncOnce();
    expect(statusOf(DIRETOR_ID)).toBe('idle');
    expect(statusOf(PROSPEC_ID)).toBe('idle');

    // O Codex do Diretor trabalha numa subpasta da pasta dele; o do Prospecção só está ocioso.
    natives = [
      native({ key: 'd', cwd: join(ROOT, DIRETOR_ID, 'repo'), status: 'working' }),
      native({ key: 'p', cwd: join(ROOT, PROSPEC_ID), status: 'idle' }),
      native({ key: 'x', cwd: join(ROOT, 'agent-sem-espelho'), status: 'working' }),
    ];
    await bridge.syncOnce();
    expect(statusOf(DIRETOR_ID)).toBe('working');
    expect(statusOf(PROSPEC_ID)).toBe('idle');
    const feedLen = office.get(office.list().find((a) => a.sessionId === DIRETOR_ID)!.id)!.recent.length;

    // Sem mudança, não reenvia evento (nada de atividade repetida a cada 3 s).
    await bridge.syncOnce();
    await bridge.syncOnce();
    expect(office.get(office.list().find((a) => a.sessionId === DIRETOR_ID)!.id)!.recent.length).toBe(feedLen);

    // Esperando por você.
    natives = [native({ key: 'd', cwd: join(ROOT, DIRETOR_ID), status: 'waiting', waitingFor: 'aprovar um comando' })];
    await bridge.syncOnce();
    expect(statusOf(DIRETOR_ID)).toBe('waiting');
    expect(office.list().find((a) => a.sessionId === DIRETOR_ID)?.waitingFor).toBe('aprovar um comando');

    // A sessão nativa acabou: volta a ocioso.
    natives = [];
    await bridge.syncOnce();
    expect(statusOf(DIRETOR_ID)).toBe('idle');
  });
});

describe('extrasOf', () => {
  it('monta as linhas pelo que existe: nada, só pausadas, ativas com próxima e fila', () => {
    expect(extrasOf(undefined)).toEqual([]);
    expect(extrasOf({ routinesActive: 0, routinesTotal: 0, queued: 0 })).toEqual([]);
    expect(extrasOf({ routinesActive: 0, routinesTotal: 4, queued: 0 })).toEqual([{ label: 'Rotinas', value: 'nenhuma ativa (4 pausadas)' }]);
    expect(extrasOf({ routinesActive: 2, routinesTotal: 5, next: { name: 'X', at: 7 }, queued: 3 })).toEqual([
      { label: 'Rotinas', value: '2 ativas de 5' },
      { label: 'Próxima rotina', value: 'X', at: 7 },
      { label: 'Fila', value: '3 mensagens' },
    ]);
  });
});
