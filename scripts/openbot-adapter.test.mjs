import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  assertLoopbackUrl,
  extractOpenBotAgentIdFromPath,
  findNativeOpenBotAgentIds,
  mapListAgentsPayload,
  postExternalEvents,
} from './openbot-adapter.mjs';

test('assertLoopbackUrl aceita loopback e bloqueia hosts externos', () => {
  assert.equal(assertLoopbackUrl('http://127.0.0.1:4748').hostname, '127.0.0.1');
  assert.equal(assertLoopbackUrl('http://localhost:4748').hostname, 'localhost');
  assert.throws(() => assertLoopbackUrl('http://192.168.2.2:4747'), /bloqueado/);
  assert.throws(() => assertLoopbackUrl('https://example.com'), /Protocolo/);
});

test('extractOpenBotAgentIdFromPath identifica somente workspaces sob OpenBot\\Agents', () => {
  assert.equal(
    extractOpenBotAgentIdFromPath('C:\\Users\\claud\\OpenBot\\Agents\\agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0'),
    'agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0',
  );
  assert.equal(extractOpenBotAgentIdFromPath('C:\\Users\\claud\\Projetos\\meu-app'), undefined);
});

test('findNativeOpenBotAgentIds ignora external e outros projetos, e skipAgentIds evita espelho duplicado por ID exato', () => {
  const snapshot = {
    agents: [
      { id: '.codex:sess-1', provider: 'codex', roomId: 'C:\\Users\\claud\\OpenBot\\Agents\\agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0' },
      { id: '.codex:sess-2', provider: 'codex', roomId: 'C:\\Users\\claud\\Projetos\\outro' },
      { id: 'openbot:agent-2', provider: 'external', roomId: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox' },
    ],
  };
  const nativeIds = findNativeOpenBotAgentIds(snapshot);
  assert.deepEqual([...nativeIds], ['agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0']);

  const sample = {
    agents: [
      { id: 'agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0', name: 'Diretor Geral', status: 'working' },
      { id: 'agent-e4abe281-b802-449e-a32d-4e918ec94ca2', name: 'Gerente de Desenvolvimento', status: 'ready' },
    ],
  };
  const events = mapListAgentsPayload(sample, {
    cwd: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox',
    skipAgentIds: nativeIds,
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].session, 'agent-e4abe281-b802-449e-a32d-4e918ec94ca2');
});

test('mapListAgentsPayload mapeia working, waitingFor, queued e ready sem segredos', () => {
  const sample = {
    agents: [
      { id: 'agent-1', name: 'Engenheiro FullStack', title: 'FullStack', status: 'working', queuedMessages: 0 },
      { id: 'agent-2', name: 'Auditor de Codigo', title: 'Auditor', status: 'working', waitingFor: 'approval' },
      { id: 'agent-3', name: 'Arquiteto', title: 'Arquiteto', status: 'queued', queuedMessages: 2 },
      { id: 'agent-4', name: 'Diretor Geral', title: 'Diretor', status: 'ready', queuedMessages: 0 },
    ],
  };
  const events = mapListAgentsPayload(sample, { cwd: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox' });
  assert.equal(events.length, 4);
  assert.equal(events[0].event, 'prompt');
  assert.equal(events[0].tool, 'openbot');
  assert.equal(events[1].event, 'waiting');
  assert.match(events[1].text, /approval/);
  assert.equal(events[2].event, 'activity');
  assert.equal(events[2].kind, 'wait');
  assert.equal(events[3].event, 'idle');
});

test('postExternalEvents envia para servidor loopback efemero (porta 0, sem tocar 4747)', async () => {
  const received = [];
  const srv = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/external/events') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  try {
    const events = mapListAgentsPayload(
      { agents: [{ id: 'agent-1', name: 'Engenheiro', status: 'working' }] },
      { cwd: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox' },
    );
    const out = await postExternalEvents(events, `http://127.0.0.1:${port}`);
    assert.equal(out.length, 1);
    assert.equal(out[0].ok, true);
    assert.equal(out[0].status, 200);
    assert.equal(received[0].tool, 'openbot');
    assert.equal(received[0].session, 'agent-1');
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
