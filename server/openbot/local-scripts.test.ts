import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isCwdUnderPrefixes } from '../sources/exclude-cwd';
import { ALLOWED_OPENBOT_AGENT_IDS, defaultOpenBotAgentsRoot, openbotMirroredAgentDirs } from './local-scripts';

const ROOT = join('C:', 'Users', 'x', 'OpenBot', 'Agents');
const MIRRORED = [...ALLOWED_OPENBOT_AGENT_IDS][0]!;

describe('openbotMirroredAgentDirs', () => {
  it('gera uma pasta por agente espelhado, sem a raiz inteira', () => {
    const dirs = openbotMirroredAgentDirs(undefined, ROOT);
    expect(dirs).toHaveLength(ALLOWED_OPENBOT_AGENT_IDS.size);
    expect(dirs).not.toContain(ROOT);
    expect(dirs).toContain(join(ROOT, MIRRORED));
  });

  it('esconde a sessão nativa do agente espelhado (e subpastas), mas não a de agente sem espelho', () => {
    const dirs = openbotMirroredAgentDirs(undefined, ROOT);
    expect(isCwdUnderPrefixes(join(ROOT, MIRRORED), dirs)).toBe(true);
    expect(isCwdUnderPrefixes(join(ROOT, MIRRORED, 'work', 'repo'), dirs)).toBe(true);
    expect(isCwdUnderPrefixes(join(ROOT, 'agent-a5061b46-0e8b-4d8f-86ae-4b071d64b471'), dirs)).toBe(false);
    expect(isCwdUnderPrefixes(join(ROOT, `${MIRRORED}-outro`), dirs)).toBe(false);
    expect(isCwdUnderPrefixes(join('F:', 'Dev', '2026', 'site-clrodrigues'), dirs)).toBe(false);
  });
});

describe('defaultOpenBotAgentsRoot', () => {
  it('usa ~/OpenBot/Agents por padrão e aceita override por env', () => {
    expect(defaultOpenBotAgentsRoot({}, join('C:', 'h'))).toBe(join('C:', 'h', 'OpenBot', 'Agents'));
    expect(defaultOpenBotAgentsRoot({ HABBLAUD_OPENBOT_AGENTS_DIR: ' D:\\Ag ' }, 'C:\\h')).toBe('D:\\Ag');
  });
});
