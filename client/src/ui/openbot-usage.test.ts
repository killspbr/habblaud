import { describe, expect, it } from 'vitest';
import type { OpenBotUsage, OpenBotUsageWindow } from '../../../shared/types';
import { hasOpenBotUsage, openbotProviderName, usageWindowText } from './openbot-usage';

const win = (p: Partial<OpenBotUsageWindow> = {}): OpenBotUsageWindow => ({ tokens: 0, costUsd: 0, unpriced: 0, records: 0, ...p });
const usage = (week: OpenBotUsageWindow): OpenBotUsage => ({ at: 0, day: win(), week, providers: [], topAgents: [] });

describe('cartão de consumo do OpenBot', () => {
  it('só aparece com consumo registrado na semana', () => {
    expect(hasOpenBotUsage(undefined)).toBe(false);
    expect(hasOpenBotUsage(usage(win()))).toBe(false);
    expect(hasOpenBotUsage(usage(win({ records: 1 })))).toBe(true);
  });

  it('mostra custo e tokens; registro sem preço aparece como tal, não como US$ 0', () => {
    expect(usageWindowText(win({ costUsd: 12.4, tokens: 3_200_000, records: 5 }))).toMatch(/12[.,]40.*3[.,]2 M tokens$/);
    const sem = usageWindowText(win({ tokens: 500, unpriced: 2, records: 2 }));
    expect(sem).toContain('2 sem preço');
  });

  it('nome do provedor: os conhecidos com a grafia certa, os outros como vieram', () => {
    expect(openbotProviderName('opencode')).toBe('OpenCode');
    expect(openbotProviderName('antigravity')).toBe('Antigravity');
    expect(openbotProviderName('novo-provedor')).toBe('novo-provedor');
  });
});
