// Hook do Devin (scripts/devin-hook.mjs): mapeamento dos eventos, deduplicação das sessões do OpenBot,
// argumentos e envio (fetch falso), mais uma execução de processo contra um servidor HTTP falso.
import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error módulo .mjs sem tipos
import { claudeToolInput, claudeToolName, eventBody, isOpenBotSession, isUnderDir, parseArgs, runHook, send, stableSession } from '../../scripts/devin-hook.mjs';
import { tempDir } from './fixtures';

const OPTS = { port: 4748, room: 'C:/Users/claud/OpenBot/Devin', agentsRoot: 'C:/Users/claud/OpenBot/Agents' };
const ENV = { USERPROFILE: 'C:/Users/claud' } as NodeJS.ProcessEnv;

function input(event: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    hook_event_name: event,
    session_id: 'sess-devin-1',
    prompt_id: 'turno-1',
    cwd: 'F:/Dev/projeto',
    model: 'swe-teste',
    ...over,
  };
}

describe('devin-hook: argumentos e caminhos', () => {
  it('usa porta do ambiente, sala fixa e raiz do OpenBot por padrão', () => {
    expect(parseArgs([], { HABBLAUD_PORT: '4748' }, '/home/u')).toEqual({ port: 4748, room: join('/home/u', 'OpenBot', 'Devin'), agentsRoot: join('/home/u', 'OpenBot', 'Agents') });
    expect(parseArgs(['--port=4800', '--room', '~/Sala Devin', '--agents-root=/ob/agents'], {}, '/home/u')).toEqual({
      port: 4800,
      room: join('/home/u', 'Sala Devin'),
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

  it('reconhece sessão do OpenBot pelo cwd ou por metadado, nunca uma sessão direta fora da raiz', () => {
    expect(isOpenBotSession(input('SessionStart', { cwd: 'C:/Users/claud/OpenBot/Agents/agent-1' }), ENV, OPTS.agentsRoot)).toBe(true);
    expect(isOpenBotSession(input('SessionStart', { cwd: 'F:/Dev/projeto' }), { ...ENV, OPENBOT_AGENT_ID: 'agent-1' }, OPTS.agentsRoot)).toBe(true);
    expect(isOpenBotSession(input('SessionStart', { cwd: 'F:/Dev/projeto' }), ENV, OPTS.agentsRoot)).toBe(false);
  });
});

describe('devin-hook: eventos externos', () => {
  it('SessionStart entra na sala fixa Devin, não na pasta real do projeto', () => {
    expect(eventBody(input('SessionStart'), OPTS, ENV)).toEqual({
      tool: 'devin',
      toolLabel: 'Devin',
      session: 'sess-devin-1',
      cwd: 'C:/Users/claud/OpenBot/Devin',
      model: 'swe-teste',
      event: 'start',
    });
  });

  it('UserPromptSubmit vira prompt com a instrução; sem texto, vira status think', () => {
    expect(eventBody(input('UserPromptSubmit', { prompt: 'corrija o teste' }), OPTS, ENV)).toMatchObject({ event: 'prompt', text: 'corrija o teste' });
    expect(eventBody(input('UserPromptSubmit', { prompt: '  ' }), OPTS, ENV)).toMatchObject({ event: 'prompt', kind: 'think', text: 'Trabalhando no Devin' });
    const long = eventBody(input('UserPromptSubmit', { prompt: 'x'.repeat(1200) }), OPTS, ENV) as { text: string };
    expect(long.text).toHaveLength(1001);
  });

  it('PreToolUse publica a ferramenta adaptada ao formato que o Habblaud descreve', () => {
    expect(claudeToolName('exec')).toBe('Bash');
    expect(claudeToolName('find_file_by_name')).toBe('Glob');
    expect(claudeToolInput('find_file_by_name', { pattern: '*.ts', path: '/x' })).toEqual({ pattern: '*.ts' });
    expect(claudeToolInput('run_subagent', { title: 'explorar', profile: 'subagent_explore', task: 'leia o repo' })).toEqual({
      description: 'explorar',
      subagent_type: 'subagent_explore',
      prompt: 'leia o repo',
    });
    expect(eventBody(input('PreToolUse', { tool_name: 'exec', tool_input: { command: 'npm test' } }), OPTS, ENV)).toMatchObject({
      event: 'activity',
      toolName: 'Bash',
      input: { command: 'npm test' },
    });
    expect(eventBody(input('PreToolUse', { tool_name: 'mcp__github__create_issue', tool_input: { title: 'x' } }), OPTS, ENV)).toMatchObject({
      toolName: 'mcp__github__create_issue',
    });
  });

  it('pergunta e permissão viram waiting; resposta da pergunta volta a trabalhar', () => {
    expect(eventBody(input('PreToolUse', { tool_name: 'ask_user_question', tool_input: { questions: [] } }), OPTS, ENV)).toMatchObject({
      event: 'waiting',
      text: 'responder uma pergunta',
    });
    expect(eventBody(input('PermissionRequest', { tool_name: 'exec' }), OPTS, ENV)).toMatchObject({ event: 'waiting', text: 'aprovar um comando' });
    expect(eventBody(input('PermissionRequest', { tool_name: 'edit' }), OPTS, ENV)).toMatchObject({ event: 'waiting', text: 'aprovar uma permissão' });
    expect(eventBody(input('PostToolUse', { tool_name: 'ask_user_question' }), OPTS, ENV)).toMatchObject({ event: 'activity', kind: 'respond', text: 'Pergunta respondida' });
    expect(eventBody(input('PostToolUse', { tool_name: 'exec' }), OPTS, ENV)).toBeUndefined();
  });

  it('Stop e SessionEnd viram idle/end; sessão do OpenBot não emite nada', () => {
    expect(eventBody(input('Stop'), OPTS, ENV)).toMatchObject({ event: 'idle' });
    expect(eventBody(input('SessionEnd', { reason: 'done' }), OPTS, ENV)).toMatchObject({ event: 'end' });
    expect(eventBody(input('SessionStart', { cwd: 'C:/Users/claud/OpenBot/Agents/agent-1' }), OPTS, ENV)).toBeUndefined();
    expect(eventBody({ hook_event_name: 'SessionStart' }, OPTS, ENV)).toBeUndefined();
  });

  it('session muito longa vira hash estável e curto', () => {
    const long = 'x'.repeat(300);
    expect(stableSession(long)).toMatch(/^devin-[0-9a-f]{40}$/);
    expect(stableSession(long)).toBe(stableSession(long));
  });
});

describe('devin-hook: envio e processo', () => {
  it('posta com JSON e Origin local; fora do ar/404 não quebra o Devin', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const body = { tool: 'devin', session: 's', event: 'idle', cwd: '/x/Devin' };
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
    expect(await runHook(JSON.stringify(input('PostToolUse', { tool_name: 'exec' })), OPTS, ENV, fetchFalse, () => {})).toBe(0);
    expect(calls).toBe(0);
  });

  it('processo de verdade lê o stdin e entrega o evento no servidor local', async () => {
    const tmp = tempDir('habblaud-devin-hook-');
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
      const hook = resolve(__dirname, '../../scripts/devin-hook.mjs');
      const room = join(tmp.dir, 'Devin');
      const agents = join(tmp.dir, 'Agents');
      const payload = input('PreToolUse', { tool_name: 'read', tool_input: { file_path: 'a.ts' }, cwd: join(tmp.dir, 'projeto') });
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
        body: { tool: 'devin', session: 'sess-devin-1', event: 'activity', cwd: room, toolName: 'Read' },
      });
    } finally {
      tmp.cleanup();
    }
  });
});
