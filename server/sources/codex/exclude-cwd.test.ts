import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AccountsService } from '../../accounts/service';
import { setQuiet } from '../../log';
import { NameStore } from '../../model/names';
import { Office } from '../../model/office';
import { codexHome, R, threadId } from '../../test/codex-fixtures';
import { fakeLockProber } from '../../test/codex-fixtures-source';
import { ExternalSource } from '../external/source';
import { CodexSource } from './source';
import { isCwdUnderPrefixes, parseExcludedCwds } from './source-presence';

setQuiet(true);

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
});

function createCodexHarness(env: NodeJS.ProcessEnv) {
  const home = codexHome('.codex');
  cleanups.push(home.cleanup);
  rmSync(join(home.dir, 'thread-writer-locks'), { recursive: true });
  const locks = fakeLockProber('win32');
  const now = () => Date.now();
  const late: { office?: Office } = {};
  const accounts = new AccountsService({ dirs: [], home: home.home, env: {}, now, onChange: () => late.office?.markDirty() });
  const office = new Office({
    names: new NameStore(null),
    version: 'teste',
    startedAt: now(),
    accounts: (s) => accounts.list(s),
    sources: () => [],
    accountName: (id) => accounts.find(id)?.detected.name,
    now,
  });
  late.office = office;

  const src = new CodexSource({
    accounts,
    office,
    dirs: [home.dir],
    env,
    home: home.home,
    now,
    watch: false,
    lockProber: locks.prober,
  });
  const ext = new ExternalSource({ accounts, office, now, sweep: false });
  return { home, locks, office, src, ext };
}

describe('HABBLAUD_CODEX_EXCLUDE_CWDS', () => {
  it('normaliza prefixos, respeita limite de diretorio e case-insensitivity no Windows', () => {
    const prefixes = parseExcludedCwds(' C:\\Users\\claud\\OpenBot\\Agents\\ ; ');
    expect(prefixes).toEqual(['C:/Users/claud/OpenBot/Agents']);

    expect(isCwdUnderPrefixes('C:\\Users\\claud\\OpenBot\\Agents\\agent-b468f5b0', prefixes)).toBe(true);
    expect(isCwdUnderPrefixes('c:/users/claud/openbot/agents/AGENT-1', prefixes)).toBe(true);
    expect(isCwdUnderPrefixes('file:///C:/Users/claud/OpenBot/Agents/agent-2', prefixes)).toBe(true);
    expect(isCwdUnderPrefixes('\\\\?\\C:\\Users\\claud\\OpenBot\\Agents\\agent-3', prefixes)).toBe(true);

    // Nao deve casar prefixo parcial nem outros projetos
    expect(isCwdUnderPrefixes('C:\\Users\\claud\\OpenBot\\AgentsOther\\x', prefixes)).toBe(false);
    expect(isCwdUnderPrefixes('C:\\Users\\claud\\Projetos\\site', prefixes)).toBe(false);
  });

  it('fica desligado por padrao quando HABBLAUD_CODEX_EXCLUDE_CWDS nao esta definido', () => {
    const { home, office, src } = createCodexHarness({});
    const tAgent = threadId(10);
    const t0 = Date.now();
    home.rollout(tAgent, [
      R.meta(tAgent, { at: t0, cwd: 'C:\\Users\\claud\\OpenBot\\Agents\\agent-b468f5b0' }),
      R.taskStarted('turn1', t0),
      R.user(tAgent, 'turn1', 'u1', 'OpenBot · Diretor Geral', t0 + 100),
    ]);
    src.boot();
    const agents = office.commit().snapshot.agents;
    expect(agents.some((a) => a.id === `.codex:${tAgent}`)).toBe(true);
  });

  it('exclui threads Codex sob OpenBot\\Agents quando configurado, preservando outros projetos Codex e espelhos OpenBot', () => {
    const { home, office, src, ext } = createCodexHarness({
      HABBLAUD_CODEX_EXCLUDE_CWDS: 'C:\\Users\\claud\\OpenBot\\Agents\\',
    });
    const tAgent = threadId(11);
    const tOther = threadId(12);
    const t0 = Date.now();

    home.rollout(tAgent, [
      R.meta(tAgent, { at: t0, cwd: 'c:\\users\\claud\\openbot\\agents\\agent-b468f5b0' }),
      R.taskStarted('turn1', t0),
      R.user(tAgent, 'turn1', 'u1', 'OpenBot · Diretor Geral', t0 + 100),
    ]);
    home.rollout(tOther, [
      R.meta(tOther, { at: t0, cwd: 'C:\\Users\\claud\\Projetos\\radarpericia' }),
      R.taskStarted('turn1', t0),
      R.user(tOther, 'turn1', 'u1', 'OpenBot · Diretor Geral', t0 + 100), // mesmo titulo em outro projeto deve ser preservado
    ]);
    ext.applyEvent({
      tool: 'openbot',
      toolLabel: 'OpenBot',
      session: 'agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0',
      event: 'prompt',
      cwd: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox',
      title: 'Diretor Geral',
      text: 'Executando turno',
    });

    src.boot();
    const ids = office.commit().snapshot.agents.map((a) => a.id);
    expect(ids).not.toContain(`.codex:${tAgent}`);
    expect(ids).toContain(`.codex:${tOther}`);
    expect(ids).toContain('openbot:agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0');
  });

  it('suporta HABBLAUD_OPENBOT_EXCLUDE_CWDS unificada e mescla com HABBLAUD_CODEX_EXCLUDE_CWDS', () => {
    const { home, office, src, ext } = createCodexHarness({
      HABBLAUD_OPENBOT_EXCLUDE_CWDS: 'C:\\Users\\claud\\OpenBot\\Agents\\',
      HABBLAUD_CODEX_EXCLUDE_CWDS: 'D:\\Temp\\CodexInterno',
    });
    const tOpenBot = threadId(13);
    const tCodexOnly = threadId(14);
    const tStandalone = threadId(15);
    const t0 = Date.now();

    home.rollout(tOpenBot, [
      R.meta(tOpenBot, { at: t0, cwd: 'C:\\Users\\claud\\OpenBot\\Agents\\agent-e4abe281' }),
      R.taskStarted('turn1', t0),
      R.user(tOpenBot, 'turn1', 'u1', 'Gerente de Desenvolvimento', t0 + 100),
    ]);
    home.rollout(tCodexOnly, [
      R.meta(tCodexOnly, { at: t0, cwd: 'd:\\temp\\codexinterno\\job-1' }),
      R.taskStarted('turn1', t0),
      R.user(tCodexOnly, 'turn1', 'u1', 'Worker interno', t0 + 100),
    ]);
    home.rollout(tStandalone, [
      R.meta(tStandalone, { at: t0, cwd: 'C:\\Users\\claud\\Projetos\\scp' }),
      R.taskStarted('turn1', t0),
      R.user(tStandalone, 'turn1', 'u1', 'Sessão Codex avulsa', t0 + 100),
    ]);
    ext.applyEvent({
      tool: 'openbot',
      toolLabel: 'OpenBot',
      session: 'agent-e4abe281-b802-449e-a32d-4e918ec94ca2',
      event: 'prompt',
      cwd: 'C:\\Users\\claud\\OpenBot\\Shared\\habblaud-sandbox',
      title: 'Gerente de Desenvolvimento',
      text: 'Coordenando entrega',
    });

    src.boot();
    const ids = office.commit().snapshot.agents.map((a) => a.id);
    expect(ids).not.toContain(`.codex:${tOpenBot}`);
    expect(ids).not.toContain(`.codex:${tCodexOnly}`);
    expect(ids).toContain(`.codex:${tStandalone}`);
    expect(ids).toContain('openbot:agent-e4abe281-b802-449e-a32d-4e918ec94ca2');
  });
});
