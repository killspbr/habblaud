import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../accounts/service';
import { setQuiet } from '../log';
import { NameStore } from '../model/names';
import { Office } from '../model/office';
import { L, tempDir, writeLines } from '../test/fixtures';
import { ExternalSource } from './external/source';
import { ClaudeWatcher, encodeCwd } from './watcher';

setQuiet(true);

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createClaudeHarness(opts: { env?: NodeJS.ProcessEnv; excludeCwds?: readonly string[]; platform?: NodeJS.Platform } = {}) {
  const tmp = tempDir();
  const home = tmp.dir;
  const dir = join(home, '.claude');
  mkdirSync(join(dir, 'sessions'), { recursive: true });
  mkdirSync(join(dir, 'projects'), { recursive: true });

  let clock = Date.now();
  const now = () => clock;
  const late: { office?: Office } = {};
  const accounts = new AccountsService({
    dirs: [dir],
    home,
    env: {},
    now,
    onChange: () => late.office?.markDirty(),
  });
  const office = new Office({
    names: new NameStore(null),
    version: 'teste',
    startedAt: clock,
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
    now,
  });
  late.office = office;

  const alive = new Set<number>();
  const watcher = new ClaudeWatcher({
    accounts,
    office,
    inDocker: false,
    now,
    isAlive: (pid) => alive.has(pid),
    watch: false,
    env: opts.env ?? {},
    excludeCwds: opts.excludeCwds,
    platform: opts.platform,
  });
  const ext = new ExternalSource({ accounts, office, now, sweep: false });

  cleanups.push(() => {
    watcher.stop();
    ext.stop();
    tmp.cleanup();
  });

  function writeSession(pid: number, sessionId: string, cwd: string, status = 'busy') {
    alive.add(pid);
    writeLines(join(dir, 'projects', encodeCwd(cwd), `${sessionId}.jsonl`), [
      L.raw('ai-title', { aiTitle: `Sessão ${sessionId}` }),
      L.prompt('Executando tarefa', { at: clock - 1_000 }),
    ]);
    writeFileSync(
      join(dir, 'sessions', `${pid}.json`),
      JSON.stringify({ pid, sessionId, cwd, startedAt: clock - 30_000, kind: 'interactive', status }),
    );
  }

  return {
    dir,
    office,
    watcher,
    ext,
    alive,
    writeSession,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe('ClaudeWatcher CWD exclusion (OpenBot deduplication)', () => {
  it('fica desligado por padrao quando nenhuma variavel de exclusao esta definida', () => {
    const { office, watcher, writeSession } = createClaudeHarness({ env: {} });
    writeSession(101, 'sess-ob', 'C:\\Users\\claud\\OpenBot\\Agents\\agent-b468f5b0');

    watcher.boot();
    const ids = office.commit().snapshot.agents.map((a) => a.id);
    expect(ids).toContain('.claude:101');
  });

  it('exclui sessoes Claude sob OpenBot\\Agents via HABBLAUD_OPENBOT_EXCLUDE_CWDS preservando sessoes avulsas e espelhos openbot:', () => {
    const { office, watcher, ext, writeSession } = createClaudeHarness({
      env: {
        HABBLAUD_OPENBOT_EXCLUDE_CWDS: 'C:\\Users\\claud\\OpenBot\\Agents\\',
      },
    });

    writeSession(201, 'sess-agent', 'c:\\users\\claud\\openbot\\agents\\agent-28dcb987-cf67-49a2-901a-21ea13787eb5');
    writeSession(202, 'sess-standalone', 'C:\\Users\\claud\\Projetos\\radarpericia');

    ext.applyEvent({
      tool: 'openbot',
      toolLabel: 'OpenBot',
      session: 'agent-28dcb987-cf67-49a2-901a-21ea13787eb5',
      event: 'prompt',
      cwd: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox',
      title: 'Engenheiro de Software',
      text: 'Executando turno',
    });

    watcher.boot();
    const snap = office.commit().snapshot;
    const ids = snap.agents.map((a) => a.id);

    expect(ids).not.toContain('.claude:201');
    expect(ids).toContain('.claude:202');
    expect(ids).toContain('openbot:agent-28dcb987-cf67-49a2-901a-21ea13787eb5');
    expect(watcher.sources()[0]?.sessions).toBe(1);
    expect(snap.rooms.some((r) => r.path.toLowerCase().includes('openbot\\agents'))).toBe(false);
  });

  it('mescla HABBLAUD_OPENBOT_EXCLUDE_CWDS com HABBLAUD_CLAUDE_EXCLUDE_CWDS quando excludeCwds nao e passado', () => {
    const { office, watcher, writeSession } = createClaudeHarness({
      env: {
        HABBLAUD_OPENBOT_EXCLUDE_CWDS: 'C:\\Users\\claud\\OpenBot\\Agents',
        HABBLAUD_CLAUDE_EXCLUDE_CWDS: 'D:\\Temp\\ClaudeInterno',
      },
    });

    writeSession(301, 'sess-ob-1', 'C:\\Users\\claud\\OpenBot\\Agents\\agent-1');
    writeSession(302, 'sess-cl-2', 'D:\\Temp\\ClaudeInterno\\worker');
    writeSession(303, 'sess-keep', 'C:\\Users\\claud\\Projetos\\app');

    watcher.boot();
    const ids = office.commit().snapshot.agents.map((a) => a.id);
    expect(ids).not.toContain('.claude:301');
    expect(ids).not.toContain('.claude:302');
    expect(ids).toContain('.claude:303');
  });

  it('encerra sessao caso ela seja movida para uma pasta excluida (nao adicionada em seen)', () => {
    const { dir, office, watcher, writeSession, advance } = createClaudeHarness({
      env: {
        HABBLAUD_OPENBOT_EXCLUDE_CWDS: 'C:\\Users\\claud\\OpenBot\\Agents',
      },
    });

    writeSession(401, 'sess-move', 'C:\\Users\\claud\\Projetos\\app');
    watcher.boot();
    expect(office.get('.claude:401')?.status).toBe('working');

    // Sessão muda de cwd para pasta excluída
    writeFileSync(
      join(dir, 'sessions', '401.json'),
      JSON.stringify({
        pid: 401,
        sessionId: 'sess-move',
        cwd: 'C:\\Users\\claud\\OpenBot\\Agents\\agent-moved',
        startedAt: Date.now() - 30_000,
        kind: 'interactive',
        status: 'busy',
      }),
    );

    watcher.poll();
    advance(2_000);
    watcher.poll();

    expect(office.get('.claude:401')?.status).toBe('offline');
  });
});
