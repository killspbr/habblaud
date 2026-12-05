import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Office } from '../model/office';
import { NameStore } from '../model/names';
import { AccountsService } from '../accounts/service';
import { ExternalSource } from '../sources/external/source';
import type { ExcludedSessionStatus } from '../sources/exclude-cwd';
import { OpenBotLocalScriptsClient } from './local-scripts';
import { OpenBotLocalBridge, nativeStateOf } from './bridge';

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
    const bridge = new OpenBotLocalBridge({
      client: new OpenBotLocalScriptsClient({ automationDir: dir }),
      external,
      office,
      cwd: dir,
      agentsRoot: ROOT,
      workingAgentIds: () => working,
    });
    const statusOf = (id: string) => office.list().find((a) => a.sessionId === id)?.status;
    const activityTexts = (id: string) => office.get(office.list().find((a) => a.sessionId === id)!.id)!.recent.map((r) => r.text);

    await bridge.syncOnce();
    expect(statusOf(PROSPEC_ID)).toBe('idle');

    working = new Set([PROSPEC_ID, 'agent-sem-espelho']);
    await bridge.syncOnce();
    expect(statusOf(PROSPEC_ID)).toBe('working');
    expect(statusOf(DIRETOR_ID)).toBe('idle');
    expect(activityTexts(PROSPEC_ID).some((t) => t.includes('OpenBot'))).toBe(true);

    const n = activityTexts(PROSPEC_ID).length;
    await bridge.syncOnce();
    await bridge.syncOnce();
    expect(activityTexts(PROSPEC_ID).length).toBe(n); // sem evento repetido

    working = new Set();
    await bridge.syncOnce();
    expect(statusOf(PROSPEC_ID)).toBe('idle');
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
