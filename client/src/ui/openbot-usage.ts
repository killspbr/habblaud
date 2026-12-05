// Cartão de CONSUMO do OpenBot na barra superior: tokens e custo estimado dos agentes dele nas últimas 24 h e 7 dias.
// Os números vêm do banco local do OpenBot (server/openbot/db-status.ts, somente leitura, sem gastar token) e chegam em
// `snapshot.meta.openbotUsage`. Regras de apresentação:
// - o custo é a ESTIMATIVA em dólares que o OpenBot grava (preço de API, não a cobrança da assinatura): a dica diz isso;
// - registro sem preço (provedor que não informa custo) nunca vira US$ 0: fica fora da soma e aparece como "sem preço";
// - sem OpenBot, sem o banco ou sem consumo na semana, o cartão nem aparece.
import type { OpenBotUsage, OpenBotUsageWindow } from '../../../shared/types';
import type { UiContext } from './context';
import { h, setAttr, setHidden, setText } from './dom';
import { formatInt, formatTokens, formatUSD } from './format';
import { tr } from '../../../shared/i18n';

/** Nome de cada provedor de agente do OpenBot nos textos (os desconhecidos aparecem como o banco os chama). */
export const OPENBOT_PROVIDER_NAME: Record<string, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  devin: 'Devin',
  hermes: 'Hermes',
  opencode: 'OpenCode',
};

export function openbotProviderName(provider: string): string {
  return OPENBOT_PROVIDER_NAME[provider] ?? provider;
}

/** "US$ 1,23 · 4,5 M tokens" (e "· 2 sem preço" quando há registros sem custo conhecido). */
export function usageWindowText(w: OpenBotUsageWindow): string {
  const parts = [formatUSD(w.costUsd), tr('{0} tokens', [formatTokens(w.tokens)])];
  if (w.unpriced > 0) parts.push(tr('{0} sem preço', [formatInt(w.unpriced)]));
  return parts.join(' · ');
}

/** O cartão tem o que mostrar? (Sem nenhum registro na semana, fica escondido.) */
export function hasOpenBotUsage(u: OpenBotUsage | undefined): u is OpenBotUsage {
  return !!u && u.week.records > 0;
}

function syncRows(dl: HTMLElement, rows: [string, string][]): void {
  while (dl.children.length > rows.length * 2) dl.lastElementChild!.remove();
  rows.forEach(([k, v], i) => {
    let dt = dl.children[i * 2] as HTMLElement | undefined;
    let dd = dl.children[i * 2 + 1] as HTMLElement | undefined;
    if (!dt || !dd) {
      dt = h('dt');
      dd = h('dd');
      dl.append(dt, dd);
    }
    setText(dt, k);
    setText(dd, v);
  });
}

let tipSeq = 0;

export class OpenBotUsageCard {
  readonly el: HTMLElement;
  private readonly cost: HTMLElement;
  private readonly sub: HTMLElement;
  private readonly week: HTMLElement;
  private readonly tipRows: HTMLElement;
  private readonly agentsTitle: HTMLElement;
  private readonly agentRows: HTMLElement;
  private readonly note: HTMLElement;
  /** Última leitura desenhada (o render roda a cada quadro no replay; só refaz quando muda). */
  private last: OpenBotUsage | undefined;

  constructor(private readonly ctx: UiContext) {
    const tipId = `ui-obusage-tip-${++tipSeq}`;
    this.cost = h('span', { class: 'ui-obusage__cost' });
    this.sub = h('span', { class: 'ui-obusage__sub' });
    this.week = h('span', { class: 'ui-obusage__week' });
    const head = h('div', { class: 'ui-usage-card__head' }, h('span', { class: 'ui-usage-card__name', text: 'OpenBot' }), h('span', { class: 'ui-obusage__window', text: tr('24 h') }));
    const body = h('div', { class: 'ui-usage-card__body' }, head, h('div', { class: 'ui-obusage__line' }, this.cost, this.sub), this.week);
    const mark = h('span', { class: 'ui-obusage__mark', text: 'OB', attrs: { 'aria-hidden': 'true' } });
    const tipTitle = h('div', { class: 'ui-usage-tip__title', text: tr('OpenBot: consumo dos agentes') });
    this.tipRows = h('dl', { class: 'ui-kv' });
    this.agentsTitle = h('p', { class: 'ui-usage-tip__setup-title', text: tr('Quem mais gastou nas últimas 24 h') });
    this.agentRows = h('dl', { class: 'ui-kv' });
    this.note = h('p', { class: 'ui-usage-tip__note' });
    const agents = h('div', { class: 'ui-usage-tip__setup' }, this.agentsTitle, this.agentRows);
    const tip = h('div', { class: 'ui-usage-tip', role: 'tooltip', attrs: { id: tipId } }, tipTitle, this.tipRows, agents, this.note);
    this.el = h(
      'div',
      { class: 'ui-usage-card ui-obusage', tabIndex: 0, hidden: true, attrs: { 'aria-describedby': tipId, 'aria-label': tr('Consumo do OpenBot') } },
      mark,
      body,
      tip,
    );
  }

  render(): void {
    const u = this.ctx.store.snapshot?.meta.openbotUsage;
    const show = hasOpenBotUsage(u);
    setHidden(this.el, !show);
    if (!show || u === this.last) return;
    this.last = u;
    setText(this.cost, formatUSD(u.day.costUsd));
    setText(this.sub, tr('{0} tokens', [formatTokens(u.day.tokens)]));
    setText(this.week, tr('7 dias: {0}', [formatUSD(u.week.costUsd)]));
    setAttr(this.el, 'aria-label', tr('Consumo do OpenBot, últimas 24 h: {0}', [usageWindowText(u.day)]));

    const rows: [string, string][] = [
      [tr('Últimas 24 h'), usageWindowText(u.day)],
      [tr('Últimos 7 dias'), usageWindowText(u.week)],
    ];
    for (const p of u.providers) rows.push([`${openbotProviderName(p.provider)} · 24 h`, usageWindowText(p.day)]);
    syncRows(this.tipRows, rows);

    const agents = u.topAgents.filter((a) => a.day.records > 0);
    setHidden(this.agentsTitle.parentElement as HTMLElement, agents.length === 0);
    syncRows(
      this.agentRows,
      agents.map((a): [string, string] => [a.name ?? a.id, `${openbotProviderName(a.provider)} · ${usageWindowText(a.day)}`]),
    );

    const unpriced = u.week.unpriced > 0;
    setText(
      this.note,
      tr('Custo estimado a preço de API, como o OpenBot registra: não é a cobrança da assinatura.') +
        (unpriced ? ' ' + tr('Provedores que não informam custo ficam de fora da soma em dólares (“sem preço”), mas os tokens contam.') : ''),
    );
  }
}
