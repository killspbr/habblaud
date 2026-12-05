import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Office } from '../model/office';
import { NameStore } from '../model/names';
import { AccountsService } from '../accounts/service';
import { ExternalSource } from '../sources/external/source';
import { PermissionRegistry } from '../permissions/registry';
import { MessageRegistry } from '../messages/registry';
import { OpenBotLocalScriptsClient, assertLoopbackAutomationUrl, ALLOWED_OPENBOT_AGENT_IDS } from './local-scripts';
import { OpenBotLocalBridge } from './bridge';

const DIRETOR_ID = 'agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0';
const OUT_OF_SCOPE_ID = 'agent-00000000-0000-0000-0000-000000000000';

const temps: string[] = [];
const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((r) => s.close(() => r()));
  }
  while (temps.length) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

async function startFakeOpenBot(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'openbot-auto-'));
  temps.push(dir);
  const token = 'test-bearer-token-secret';
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      handler(req, res, body);
    });
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') throw new Error('bad address');
  writeFileSync(join(dir, 'url'), `http://127.0.0.1:${addr.port}`, 'utf8');
  writeFileSync(join(dir, 'token'), token, 'utf8');
  return { dir, token };
}

describe('OpenBot Local scripts integration', () => {
  it('rejeita URL nao-loopback e inclui Gerente de Prospeccao no escopo', () => {
    expect(() => assertLoopbackAutomationUrl('https://evil.example:8080')).toThrow();
    expect(() => assertLoopbackAutomationUrl('http://localhost:8080')).toThrow();
    expect(assertLoopbackAutomationUrl('http://127.0.0.1:41234')).toBe('http://127.0.0.1:41234');
    expect(ALLOWED_OPENBOT_AGENT_IDS.has('agent-7e2bca24-4d6d-400b-9373-6b48bceeefa4')).toBe(true);
    expect(ALLOWED_OPENBOT_AGENT_IDS.size).toBe(8);
  });

  it('sincroniza escopo permitido, envia mensagens e resolve approvals/prompts sem vazar token', async () => {
    const calls: Array<{ method: string; url: string; body: any }> = [];
    let pendingState = {
      prompts: [
        {
          requestId: 'req-prompt-1',
          requiresOpenBot: false,
          questions: [
            {
              id: 'env',
              header: 'Ambiente',
              question: 'Qual ambiente usar?',
              options: [{ label: 'Staging', description: 'Isolado' }],
            },
          ],
        },
      ],
      approvals: [
        {
          requestId: 'req-app-1',
          agentId: DIRETOR_ID,
          kind: 'command',
          command: 'npm test',
          cwd: 'C:\\proj',
          reason: 'Validar suite',
        },
      ],
      browserTakeovers: [] as Array<{ requestId: string; requiresOpenBot: true }>,
    };

    const { dir, token } = await startFakeOpenBot((req, res, body) => {
      const parsedBody = body ? JSON.parse(body) : undefined;
      calls.push({ method: req.method || '', url: req.url || '', body: parsedBody });
      if (req.url === '/v1/agents') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            { id: DIRETOR_ID, name: 'Diretor Geral', routines: [] },
            { id: OUT_OF_SCOPE_ID, name: 'Fora do Escopo', routines: [] },
          ]),
        );
        return;
      }
      if (req.url === `/v1/agents/${DIRETOR_ID}/pending`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(pendingState));
        return;
      }
      if (req.url === `/v1/agents/${DIRETOR_ID}/messages`) {
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ messageId: 'm-ob-1', deliveries: [{ id: 'd-1', recipientAgentId: DIRETOR_ID, status: 'queued', position: 0 }] }));
        return;
      }
      if (req.url === `/v1/agents/${DIRETOR_ID}/approvals/req-app-1/respond`) {
        pendingState = { ...pendingState, approvals: [] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === `/v1/agents/${DIRETOR_ID}/prompts/req-prompt-1/answer`) {
        pendingState = { ...pendingState, prompts: [] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30 });
    const permissions = new PermissionRegistry({ office, viewers: () => 1 });
    const client = new OpenBotLocalScriptsClient({ automationDir: dir });
    const bridge = new OpenBotLocalBridge({ client, external, office, permissions, cwd: dir });
    permissions.setOpenBotSink(bridge);

    const messages = new MessageRegistry({ office, openbot: bridge });

    await bridge.syncOnce();
    const agents = office.list();
    expect(agents.length).toBe(1);
    expect(agents[0].sessionId).toBe(DIRETOR_ID);
    expect(agents[0].title).toBe('Diretor Geral');
    expect(messages.canMessage(agents[0].id)).toBe(true);
    expect(messages.reachable().has(agents[0].id)).toBe(true);

    // Envio de mensagem
    const sendRes = messages.send({ agentId: agents[0].id, text: 'Status da entrega?' });
    expect('message' in sendRes).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((c) => c.url === `/v1/agents/${DIRETOR_ID}/messages` && c.body.text === 'Status da entrega?')).toBe(true);

    // Aprovação: exige confirmBeforeAccept e rejeita forSession
    const permSnap = permissions.snapshot();
    const firstPerm = permSnap.get(agents[0].id);
    expect(firstPerm?.origin).toBe('openbot');
    expect(firstPerm?.confirmBeforeAccept).toBe(true);
    expect(await permissions.decide(firstPerm!.id, { behavior: 'allow', forSession: true })).toBe('unsupported');
    expect(await permissions.decide(firstPerm!.id, { behavior: 'allow' })).toBe('ok');
    expect(calls.some((c) => c.url === `/v1/agents/${DIRETOR_ID}/approvals/req-app-1/respond` && c.body.decision === 'accept')).toBe(true);

    // Próxima pendência: prompt
    await bridge.syncOnce();
    const promptPerm = permissions.snapshot().get(agents[0].id);
    expect(promptPerm?.questions?.length).toBe(1);
    expect(await permissions.decide(promptPerm!.id, { behavior: 'answer', answers: [{ question: 0, options: [0] }] })).toBe('ok');
    expect(calls.some((c) => c.url === `/v1/agents/${DIRETOR_ID}/prompts/req-prompt-1/answer` && c.body.answers.env[0] === 'Staging')).toBe(true);

    // Browser takeover encaminha ao OpenBot sem abrir card respondível
    pendingState = {
      prompts: [],
      approvals: [],
      browserTakeovers: [{ requestId: 'req-bt-1', requiresOpenBot: true }],
    };
    await bridge.syncOnce();
    const afterTakeover = office.get(agents[0].id);
    expect(afterTakeover?.waitingFor).toContain('OpenBot');
    expect(permissions.snapshot().get(agents[0].id)).toBeUndefined();

    // Token nunca aparece no estado do Office
    expect(JSON.stringify(office.list())).not.toContain(token);
  });

  it('preserva status working com pending vazio e retorna para idle ao resolver pendencia anterior', async () => {
    let pendingState = {
      prompts: [] as Array<{
        requestId: string;
        requiresOpenBot: boolean;
        questions: Array<{ id: string; header?: string; question: string; options?: Array<{ label: string; description?: string }> }>;
      }>,
      approvals: [] as Array<{
        requestId: string;
        agentId: string;
        kind: string;
        command?: string;
        cwd?: string;
        reason?: string;
      }>,
      browserTakeovers: [] as Array<{ requestId: string; requiresOpenBot: true }>,
    };

    const { dir } = await startFakeOpenBot((req, res) => {
      if (req.url === '/v1/agents') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify([{ id: DIRETOR_ID, name: 'Diretor Geral', routines: [] }]));
        return;
      }
      if (req.url === `/v1/agents/${DIRETOR_ID}/pending`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(pendingState));
        return;
      }
      if (req.url === `/v1/agents/${DIRETOR_ID}/approvals/req-app-w/respond`) {
        pendingState = { ...pendingState, approvals: [] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });

    const office = new Office({ names: new NameStore(null), version: 't', startedAt: 0, accounts: () => [], sources: () => [], accountName: () => undefined });
    const accounts = new AccountsService({ dirs: [], home: dir, env: {}, onChange: () => {} });
    const external = new ExternalSource({ accounts, office, ttlMin: 30, sweep: false });
    const permissions = new PermissionRegistry({ office, viewers: () => 1 });
    const client = new OpenBotLocalScriptsClient({ automationDir: dir });
    const bridge = new OpenBotLocalBridge({ client, external, office, permissions, cwd: dir });
    permissions.setOpenBotSink(bridge);

    // 1. Primeira sincronização sem pendências cria agente em idle
    await bridge.syncOnce();
    const agentId = office.list()[0]!.id;
    expect(office.get(agentId)?.status).toBe('idle');

    // 2. openbot-adapter.mjs publica turno em andamento (working)
    external.applyEvent({
      tool: 'openbot',
      toolLabel: 'OpenBot',
      session: DIRETOR_ID,
      event: 'prompt',
      cwd: dir,
      title: 'Diretor Geral',
      text: 'Executando turno (Diretor Geral)',
    });
    expect(office.get(agentId)?.status).toBe('working');

    // 3. syncOnce() com pending vazio NÃO deve sobrescrever working para idle
    await bridge.syncOnce();
    expect(office.get(agentId)?.status).toBe('working');
    await bridge.syncOnce();
    expect(office.get(agentId)?.status).toBe('working');

    // 4. Surge pendência requiresOpenBotOnly -> vai para waiting; ao resolver -> volta para idle
    pendingState = {
      ...pendingState,
      browserTakeovers: [{ requestId: 'req-bt-w', requiresOpenBot: true }],
    };
    await bridge.syncOnce();
    expect(office.get(agentId)?.status).toBe('waiting');

    pendingState = { ...pendingState, browserTakeovers: [] };
    await bridge.syncOnce();
    expect(office.get(agentId)?.status).toBe('idle');

    // 5. Novo working vindo do adapter continua preservado após o retorno para idle
    external.applyEvent({
      tool: 'openbot',
      toolLabel: 'OpenBot',
      session: DIRETOR_ID,
      event: 'activity',
      cwd: dir,
      title: 'Diretor Geral',
      text: 'Na fila (1 msg)',
      kind: 'wait',
    });
    expect(office.get(agentId)?.status).toBe('working');
    await bridge.syncOnce();
    expect(office.get(agentId)?.status).toBe('working');

    // 6. Surge aprovação respondível -> registra permissão; ao aprovar e sincronizar -> volta para idle
    pendingState = {
      ...pendingState,
      approvals: [{ requestId: 'req-app-w', agentId: DIRETOR_ID, kind: 'command', command: 'echo ok' }],
    };
    await bridge.syncOnce();
    const perm = permissions.snapshot().get(agentId);
    expect(perm).toBeDefined();
    expect(await permissions.decide(perm!.id, { behavior: 'allow' })).toBe('ok');

    await bridge.syncOnce();
    expect(permissions.snapshot().get(agentId)).toBeUndefined();
    expect(office.get(agentId)?.status).toBe('idle');
  });
});
