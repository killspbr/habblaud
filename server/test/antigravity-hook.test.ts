// Hook do Antigravity (scripts/antigravity-hook.mjs): mapeamento dos eventos portáteis, deduplicação das sessões
// ACP/OpenBot, argumentos e envio (fetch falso), mais uma execução de processo contra um servidor HTTP falso.
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error módulo .mjs sem tipos
import { claudeToolInput, claudeToolName, eventBody, isAcpSession, isApprovalProneTool, isOpenBotSession, isPreToolUsePayload, isUnderDir, parseArgs, runHook, send, stableSession } from '../../scripts/antigravity-hook.mjs';
import { tempDir } from './fixtures';

const OPTS = { port: 4748, room: 'C:/Users/claud/OpenBot/Antigravity', agentsRoot: 'C:/Users/claud/OpenBot/Agents' };
const ENV = { USERPROFILE: 'C:/Users/claud' } as NodeJS.ProcessEnv;

function input(event: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hookEventName: event,
    conversationId: 'conv-antigravity-1',
    executionId: 'turno-1',
    cwd: 'F:/Dev/projeto',
    transcriptPath: 'C:/Users/claud/.gemini/antigravity-cli/conversations/conv-antigravity-1.pb',
    artifactDirectoryPath: 'C:/Users/claud/.gemini/antigravity-cli/artifacts/conv-antigravity-1',
    modelName: 'gemini-teste',
    ...over,
  };
}

describe('antigravity-hook: argumentos e caminhos', () => {
  it('usa porta do ambiente, sala fixa e raiz do OpenBot por padrão', () => {
    expect(parseArgs([], { HABBLAUD_PORT: '4748' }, '/home/u')).toEqual({ port: 4748, room: join('/home/u', 'OpenBot', 'Antigravity'), agentsRoot: join('/home/u', 'OpenBot', 'Agents') });
    expect(parseArgs(['--port=4800', '--room', '~/Sala Antigravity', '--agents-root=/ob/agents'], {}, '/home/u')).toEqual({
      port: 4800,
      room: join('/home/u', 'Sala Antigravity'),
      agentsRoot: '/ob/agents',
    });
    expect(parseArgs(['--help'], {}, '/home/u')).toBe('help');
    expect(() => parseArgs(['--port', 'x'], {}, '/home/u')).toThrow(/--port/);
  });

  it('compara cwd dentro da raiz com limite de segmento e sem depender de caixa no Windows', () => {
    expect(isUnderDir('C:/Users/claud/OpenBot/Agents/agent-1', 'C:/Users/claud/OpenBot/Agents')).toBe(true);
    expect(isUnderDir('c:\\users\\claud\\openbot\\agents\\agent-1\\work', 'C:/Users/claud/OpenBot/Agents')).toBe(true);
    expect(isUnderDir('C:/Users/claud/OpenBot/Agents2/agent-1', 'C:/Users/claud/OpenBot/Agents')).toBe(false);
    expect(isUnderDir('/home/u/OpenBot/Agents/agent-1', '/home/u/OpenBot/Agents')).toBe(true);
  });

  it('reconhece sessão do OpenBot pelo produto ACP, pelo cwd ou por metadado', () => {
    const acp = input('SessionStart', {
      transcriptPath: 'C:/Users/claud/.gemini/antigravity-acp/conversations/sessao.pb',
      artifactDirectoryPath: 'C:/Users/claud/.gemini/antigravity-acp/artifacts/sessao',
    });
    expect(isAcpSession(acp)).toBe(true);
    expect(isOpenBotSession(acp, ENV, OPTS.agentsRoot)).toBe(true);
    expect(isOpenBotSession(input('SessionStart', { cwd: 'C:/Users/claud/OpenBot/Agents/agent-1' }), ENV, OPTS.agentsRoot)).toBe(true);
    expect(isOpenBotSession(input('SessionStart', { cwd: 'F:/Dev/projeto' }), { ...ENV, OPENBOT_AGENT_ID: 'agent-1' }, OPTS.agentsRoot)).toBe(true);
    expect(isOpenBotSession(input('SessionStart', { cwd: 'F:/Dev/projeto' }), ENV, OPTS.agentsRoot)).toBe(false);
  });
});

describe('antigravity-hook: eventos externos', () => {
  it('SessionStart entra na sala fixa Antigravity, não na pasta real do projeto', () => {
    expect(eventBody(input('SessionStart'), OPTS, ENV)).toEqual({
      tool: 'antigravity',
      toolLabel: 'Antigravity',
      session: 'conv-antigravity-1',
      cwd: 'C:/Users/claud/OpenBot/Antigravity',
      model: 'gemini-teste',
      event: 'start',
    });
  });

  it('PreInvocation na primeira chamada vira prompt; invocações seguintes do mesmo turno não repetem a tarefa', () => {
    expect(eventBody(input('PreInvocation', { invocationNum: 0, prompt: 'corrija o teste' }), OPTS, ENV)).toMatchObject({ event: 'prompt', text: 'corrija o teste' });
    expect(eventBody(input('PreInvocation', { invocationNum: 0, lastUserInput: 'leia o README' }), OPTS, ENV)).toMatchObject({ event: 'prompt', text: 'leia o README' });
    expect(eventBody(input('PreInvocation', { invocationNum: 0, prompt: '  ' }), OPTS, ENV)).toMatchObject({ event: 'prompt', kind: 'think', text: 'Trabalhando no Antigravity' });
    expect(eventBody(input('PreInvocation', { invocationNum: 1, lastUserInput: 'continue' }), OPTS, ENV)).toBeUndefined();
    expect(eventBody(input('PreInvocation', { lastUserInput: 'sem número, assume primeira' }), OPTS, ENV)).toMatchObject({ event: 'prompt', text: 'sem número, assume primeira' });
    const long = eventBody(input('PreInvocation', { invocationNum: 0, prompt: 'x'.repeat(1200) }), OPTS, ENV) as { text: string };
    expect(long.text).toHaveLength(1001);
  });

  it('PreToolUse de leitura publica a ferramenta adaptada ao formato que o Habblaud descreve', () => {
    expect(claudeToolName('view_file')).toBe('Read');
    expect(claudeToolName('run_command')).toBe('Bash');
    expect(claudeToolInput('view_file', { TargetFile: 'F:/Dev/a.ts' })).toMatchObject({ file_path: 'F:/Dev/a.ts' });
    expect(claudeToolInput('run_command', { CommandLine: 'npm test' })).toEqual({ command: 'npm test', description: '' });
    expect(
      eventBody(input('PreToolUse', { toolCall: { id: 'call-1', name: 'view_file', args: { TargetFile: 'F:/Dev/a.ts' } } }), OPTS, ENV),
    ).toMatchObject({ event: 'activity', toolName: 'Read', input: { file_path: 'F:/Dev/a.ts' } });
    expect(
      eventBody(input('PreToolUse', { toolCall: { id: 'call-1', name: 'grep_search', args: { Query: 'TODO', TargetFile: 'F:/Dev' } } }), OPTS, ENV),
    ).toMatchObject({ event: 'activity', toolName: 'Grep', input: { pattern: 'TODO', path: 'F:/Dev' } });
  });

  it('ferramenta que pode pedir aprovação espera no Pre e vira atividade no Post', () => {
    expect(isApprovalProneTool('run_command')).toBe(true);
    expect(isApprovalProneTool('write_file')).toBe(true);
    expect(isApprovalProneTool('view_file')).toBe(false);
    const call = { toolCall: { id: 'call-1', name: 'run_command', args: { CommandLine: 'npm test' } } };
    expect(eventBody(input('PreToolUse', call), OPTS, ENV)).toMatchObject({ event: 'waiting', text: 'aprovar um comando' });
    expect(eventBody(input('PostToolUse', call), OPTS, ENV)).toMatchObject({ event: 'activity', toolName: 'Bash', input: { command: 'npm test' } });
    expect(eventBody(input('PostToolUse', { ...call, error: 'falhou' }), OPTS, ENV)).toMatchObject({ event: 'activity', kind: 'error', text: 'Ferramenta falhou', detail: 'falhou' });
    expect(eventBody(input('PostToolUse', { toolCall: { id: 'c', name: 'view_file', args: {} } }), OPTS, ENV)).toBeUndefined();
  });

  it('pergunta vira waiting e a resposta volta a trabalhar', () => {
    const call = { toolCall: { id: 'call-1', name: 'ask_question', args: { question: 'posso seguir?' } } };
    expect(eventBody(input('PreToolUse', call), OPTS, ENV)).toMatchObject({ event: 'waiting', text: 'responder uma pergunta' });
    expect(eventBody(input('PostToolUse', call), OPTS, ENV)).toMatchObject({ event: 'activity', kind: 'respond', text: 'Pergunta respondida' });
  });

  it('Stop vira idle; não existe SessionEnd no contrato e sessão do OpenBot não emite nada', () => {
    expect(eventBody(input('Stop'), OPTS, ENV)).toMatchObject({ event: 'idle' });
    expect(eventBody(input('SessionEnd'), OPTS, ENV)).toBeUndefined();
    expect(eventBody(input('SessionStart', { cwd: 'C:/Users/claud/OpenBot/Agents/agent-1' }), OPTS, ENV)).toBeUndefined();
    expect(
      eventBody(
        input('SessionStart', {
          transcriptPath: 'C:/Users/claud/.gemini/antigravity-acp/conversations/sessao.pb',
          artifactDirectoryPath: 'C:/Users/claud/.gemini/antigravity-acp/artifacts/sessao',
        }),
        OPTS,
        ENV,
      ),
    ).toBeUndefined();
    expect(eventBody({ hookEventName: 'SessionStart' }, OPTS, ENV)).toBeUndefined();
  });

  it('session muito longa vira hash estável e curto', () => {
    const long = 'x'.repeat(300);
    expect(stableSession(long)).toMatch(/^antigravity-[0-9a-f]{40}$/);
    expect(stableSession(long)).toBe(stableSession(long));
  });

  it('PreToolUse é reconhecido para não responder {} e virar uma decisão de permissão', () => {
    expect(isPreToolUsePayload(JSON.stringify(input('PreToolUse', { toolCall: { id: 'c', name: 'view_file', args: {} } })))).toBe(true);
    expect(isPreToolUsePayload(JSON.stringify(input('PostToolUse', { toolCall: { id: 'c', name: 'view_file', args: {} } })))).toBe(false);
    expect(isPreToolUsePayload('{ quebrado')).toBe(false);
  });
});

describe('antigravity-hook: envio e processo', () => {
  it('posta com JSON e Origin local; fora do ar/404 não quebra o Antigravity', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const body = { tool: 'antigravity', session: 's', event: 'idle', cwd: '/x/Antigravity' };
    const code = await send(body, 4748, () => {}, async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('{"ok":true}', { status: 200 });
    });
    expect(code).toBe(0);
    expect(calls[0].url).toBe('http://127.0.0.1:4748/api/external/events');
    expect((calls[0].init.headers as Record<string, string>).origin).toBe('http://127.0.0.1:4748');

    const errs: string[] = [];
    expect(await send(body, 4748, (m: string) => errs.push(m), async () => new Response('{}', { status: 404 }))).toBe(0);
    expect(await send(body, 4748, (m: string) => errs.push(m), async () => new Response('{"error":"inválido"}', { status: 422 }))).toBe(0);
    expect(await send(body, 4748, (m: string) => errs.push(m), async () => {
      throw new Error('ECONNREFUSED');
    })).toBe(0);
    expect(errs.join('\n')).toContain('evento ignorado');
  });

  it('runHook ignora stdin inválido e eventos sem publicação', async () => {
    let calls = 0;
    const fetchFalse = async () => {
      calls++;
      return new Response('{"ok":true}', { status: 200 });
    };
    expect(await runHook('não json', OPTS, ENV, fetchFalse, () => {})).toBe(0);
    expect(await runHook(JSON.stringify(input('PostToolUse', { toolCall: { id: 'c', name: 'view_file', args: {} } })), OPTS, ENV, fetchFalse, () => {})).toBe(0);
    expect(calls).toBe(0);
  });

  it('processo de verdade lê o stdin, responde {} e entrega o evento no servidor local', async () => {
    const tmp = tempDir('habblaud-antigravity-hook-');
    try {
      const hits: unknown[] = [];
      const server = http.createServer((req, res) => {
        let text = '';
        req.setEncoding('utf8');
        req.on('data', (c) => (text += c));
        req.on('end', () => {
          hits.push({ path: req.url, origin: req.headers.origin, body: JSON.parse(text) });
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
      });
      await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
      const port = (server.address() as AddressInfo).port;
      const hook = resolve(__dirname, '../../scripts/antigravity-hook.mjs');
      const room = join(tmp.dir, 'Antigravity');
      const agents = join(tmp.dir, 'Agents');
      const payload = input('PreToolUse', {
        toolCall: { id: 'call-1', name: 'view_file', args: { TargetFile: 'a.ts' } },
        cwd: join(tmp.dir, 'projeto'),
      });
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((ok, fail) => {
        const child = spawn(process.execPath, [hook, '--port', String(port), '--room', room, '--agents-root', agents], { stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (c: string) => (stdout += c));
        child.stderr.setEncoding('utf8').on('data', (c: string) => (stderr += c));
        child.on('error', fail);
        child.on('close', (code) => ok({ code, stdout, stderr }));
        child.stdin.end(JSON.stringify(payload));
      });
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      expect(result).toMatchObject({ code: 0, stdout: '' });
      expect(hits).toHaveLength(1);
      expect(hits[0]).toMatchObject({
        path: '/api/external/events',
        origin: `http://127.0.0.1:${port}`,
        body: { tool: 'antigravity', session: 'conv-antigravity-1', event: 'activity', cwd: room, toolName: 'Read' },
      });
    } finally {
      tmp.cleanup();
    }
  });
});
