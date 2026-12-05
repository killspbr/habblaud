import { join } from 'node:path';
import type { AgentInfo, AskQuestion, PermissionAnswer } from '../../shared/types';
import { tr } from '../../shared/i18n';
import type { PermissionRegistry, OpenBotSink } from '../permissions/registry';
import type { ExternalLive } from '../sources/external/source';
import { isCwdUnderPrefixes, type ExcludedSessionStatus } from '../sources/exclude-cwd';
import {
  defaultOpenBotAgentsRoot,
  OpenBotLocalScriptsClient,
  type OpenBotLocalAgent,
  type OpenBotPendingApproval,
  type OpenBotPendingPrompt,
} from './local-scripts';

export interface OpenBotMessageSink {
  canMessage(habblaudAgentId: string): boolean;
  send(habblaudAgentId: string, text: string, clientMessageId: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface OpenBotBridgeOptions {
  client: OpenBotLocalScriptsClient;
  external: ExternalLive;
  office: { list(): AgentInfo[] };
  permissions?: PermissionRegistry;
  cwd?: string;
  pollMs?: number;
  /**
   * Status das sessões nativas (Claude Code/Codex) que o Habblaud esconde por serem o mesmo agente do OpenBot. A API do
   * Local scripts não informa se o agente está trabalhando; esta é a fonte do "trabalhando" do boneco OpenBot.
   */
  nativeStatuses?: () => ExcludedSessionStatus[];
  /** Raiz das pastas dos agentes (`<raiz>/<agent-id>`), para ligar a sessão nativa ao agente; padrão `~/OpenBot/Agents`. */
  agentsRoot?: string;
  /** Ids de agente do OpenBot com um turno em andamento (lido do banco local, db-status.ts); vale para qualquer provedor. */
  workingAgentIds?: () => ReadonlySet<string>;
}

type NativeState = 'working' | 'waiting' | 'idle';

const NATIVE_LABEL: Record<ExcludedSessionStatus['provider'], string> = { claude: 'Claude Code', codex: 'Codex' };

/**
 * Estado do agente do OpenBot a partir das sessões nativas dele: esperando > trabalhando > ocioso. `shell` (ocioso com
 * processo em segundo plano) conta como trabalhando: o agente ainda está no meio de algo.
 */
export function nativeStateOf(sessions: readonly ExcludedSessionStatus[]): { state: NativeState; label?: string; waitingFor?: string } {
  let best: { state: NativeState; label?: string; waitingFor?: string } = { state: 'idle' };
  for (const s of sessions) {
    const state: NativeState = s.status === 'waiting' ? 'waiting' : s.status === 'working' || s.status === 'shell' ? 'working' : 'idle';
    if (state === 'idle') continue;
    if (best.state === 'waiting') break;
    if (state === 'waiting' || best.state === 'idle') best = { state, label: NATIVE_LABEL[s.provider], waitingFor: s.waitingFor };
  }
  return best;
}

interface PendingMeta {
  openbotAgentId: string;
  requestId: string;
  kind: 'approval' | 'prompt';
  questionIds?: string[];
  questions?: AskQuestion[];
}

export class OpenBotLocalBridge implements OpenBotSink, OpenBotMessageSink {
  private readonly client: OpenBotLocalScriptsClient;
  private readonly external: ExternalLive;
  private readonly office: { list(): AgentInfo[] };
  private readonly permissions?: PermissionRegistry;
  private readonly cwd: string;
  private readonly pollMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private syncing = false;
  /** openbotAgentId -> nome do agente */
  private activeAgents = new Map<string, OpenBotLocalAgent>();
  /** key (`openbot:<agentId>:<requestId>`) -> metadados para responder via API */
  private pendingMeta = new Map<string, PendingMeta>();
  /** openbotAgentIds colocados em waiting pelo próprio bridge (pendência ou requiresOpenBotOnly) */
  private waitingAgents = new Set<string>();
  /** openbotAgentId -> último estado nativo já aplicado ao boneco (ausente = ocioso, como o boneco nasce). */
  private nativeApplied = new Map<string, NativeState>();
  private readonly nativeStatuses?: () => ExcludedSessionStatus[];
  private readonly agentsRoot: string;
  private readonly workingAgentIds?: () => ReadonlySet<string>;

  constructor(opts: OpenBotBridgeOptions) {
    this.nativeStatuses = opts.nativeStatuses;
    this.workingAgentIds = opts.workingAgentIds;
    this.agentsRoot = opts.agentsRoot ?? defaultOpenBotAgentsRoot();
    this.client = opts.client;
    this.external = opts.external;
    this.office = opts.office;
    this.permissions = opts.permissions;
    this.cwd = opts.cwd ?? process.cwd();
    this.pollMs = opts.pollMs ?? 3_000;
  }

  start(): void {
    this.permissions?.setOpenBotSink(this);
    void this.syncOnce();
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.syncOnce();
    }, this.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.permissions?.setOpenBotSink(undefined);
  }

  private habblaudAgentId(openbotAgentId: string): string | undefined {
    const found = this.office
      .list()
      .find((a) => a.provider === 'external' && a.account === 'openbot' && a.sessionId === openbotAgentId && a.status !== 'offline');
    return found?.id;
  }

  private openbotIdFromHabblaud(habblaudAgentId: string): string | undefined {
    const found = this.office.list().find((a) => a.id === habblaudAgentId && a.provider === 'external' && a.account === 'openbot');
    return found?.sessionId;
  }

  canMessage(habblaudAgentId: string): boolean {
    const openbotId = this.openbotIdFromHabblaud(habblaudAgentId);
    return !!openbotId && this.activeAgents.has(openbotId);
  }

  async send(habblaudAgentId: string, text: string, clientMessageId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const openbotId = this.openbotIdFromHabblaud(habblaudAgentId);
    if (!openbotId || !this.activeAgents.has(openbotId)) {
      return { ok: false, error: tr('Local scripts não está habilitado para este agente no OpenBot') };
    }
    const r = await this.client.sendMessage(openbotId, text, clientMessageId);
    if (!r.ok) return { ok: false, error: r.error };
    return { ok: true };
  }

  async syncOnce(): Promise<void> {
    if (this.syncing) return;
    this.syncing = true;
    try {
      const agents = await this.client.listAgents();
      const nextMap = new Map<string, OpenBotLocalAgent>();
      for (const a of agents) {
        nextMap.set(a.id, a);
        const existing = this.habblaudAgentId(a.id);
        if (!existing) {
          // Boneco novo (ou que saiu por inatividade) nasce ocioso: o estado nativo precisa ser reaplicado.
          this.nativeApplied.delete(a.id);
          this.external.applyEvent({
            tool: 'openbot',
            toolLabel: 'OpenBot',
            session: a.id,
            event: 'start',
            cwd: this.cwd,
            title: a.name,
          });
        }
      }
      for (const prevId of this.activeAgents.keys()) {
        if (!nextMap.has(prevId)) {
          this.waitingAgents.delete(prevId);
          this.external.applyEvent({
            tool: 'openbot',
            toolLabel: 'OpenBot',
            session: prevId,
            event: 'end',
          });
        }
      }
      this.activeAgents = nextMap;

      const seenKeys = new Set<string>();
      const resolvedToIdle: OpenBotLocalAgent[] = [];
      const natives = this.nativeStatuses?.() ?? [];
      for (const a of agents) {
        const hid = this.habblaudAgentId(a.id);
        if (!hid) continue;
        const pending = await this.client.getPending(a.id);
        if (!pending) {
          for (const [key, meta] of this.pendingMeta.entries()) {
            if (meta.openbotAgentId === a.id) seenKeys.add(key);
          }
          continue;
        }

        const requiresOpenBotOnly =
          pending.browserTakeovers.length > 0 || pending.prompts.some((p) => p.requiresOpenBot);

        if (pending.browserTakeovers.length > 0) {
          this.external.applyEvent({
            tool: 'openbot',
            toolLabel: 'OpenBot',
            session: a.id,
            event: 'waiting',
            text: tr('Assumir navegador no OpenBot (não disponível aqui)'),
          });
        } else if (pending.prompts.some((p) => p.requiresOpenBot)) {
          this.external.applyEvent({
            tool: 'openbot',
            toolLabel: 'OpenBot',
            session: a.id,
            event: 'waiting',
            text: tr('Responder pergunta secreta no OpenBot'),
          });
        }

        let hasPending = requiresOpenBotOnly;
        if (this.permissions) {
          for (const ap of pending.approvals) {
            const key = `openbot:${a.id}:approval:${ap.requestId}`;
            seenKeys.add(key);
            if (!this.pendingMeta.has(key)) {
              const registered = this.registerApproval(key, hid, ap);
              if (registered) {
                this.pendingMeta.set(key, {
                  openbotAgentId: a.id,
                  requestId: ap.requestId,
                  kind: 'approval',
                });
              }
            }
            if (this.pendingMeta.has(key)) hasPending = true;
          }

          for (const pr of pending.prompts) {
            if (pr.requiresOpenBot || !pr.questions.length) continue;
            const key = `openbot:${a.id}:prompt:${pr.requestId}`;
            seenKeys.add(key);
            if (!this.pendingMeta.has(key)) {
              const meta = this.registerPrompt(key, hid, a.id, pr);
              if (meta) this.pendingMeta.set(key, meta);
            }
            if (this.pendingMeta.has(key)) hasPending = true;
          }
        } else if (pending.approvals.length > 0 || pending.prompts.some((p) => !p.requiresOpenBot && p.questions.length > 0)) {
          this.external.applyEvent({
            tool: 'openbot',
            toolLabel: 'OpenBot',
            session: a.id,
            event: 'waiting',
          });
          hasPending = true;
        }

        if (hasPending) {
          this.waitingAgents.add(a.id);
          this.nativeApplied.delete(a.id);
        } else if (this.waitingAgents.delete(a.id)) {
          resolvedToIdle.push(a);
          this.nativeApplied.delete(a.id); // o idle abaixo zera o boneco; o estado nativo volta no próximo ciclo
        } else {
          this.applyNative(a, natives);
        }
      }

      for (const [key] of [...this.pendingMeta.entries()]) {
        if (!seenKeys.has(key)) {
          this.pendingMeta.delete(key);
          this.permissions?.resolveParallel(key);
        }
      }

      for (const a of resolvedToIdle) {
        this.external.applyEvent({
          tool: 'openbot',
          toolLabel: 'OpenBot',
          session: a.id,
          event: 'idle',
          title: a.name,
        });
      }
    } finally {
      this.syncing = false;
    }
  }

  /**
   * Leva o estado da sessão nativa do agente (trabalhando/esperando) ao boneco do OpenBot, só quando muda. Sem sessão
   * nativa viva o agente está ocioso: volta a `idle` o que estava trabalhando.
   */
  private applyNative(a: OpenBotLocalAgent, natives: readonly ExcludedSessionStatus[]): void {
    if (!this.nativeStatuses && !this.workingAgentIds) return;
    const dir = join(this.agentsRoot, a.id);
    const mine = natives.filter((s) => isCwdUnderPrefixes(s.cwd, [dir]));
    let next = nativeStateOf(mine);
    // Turno em andamento no banco do OpenBot (qualquer provedor). Esperando (da sessão nativa) continua valendo mais.
    if (next.state === 'idle' && this.workingAgentIds?.().has(a.id)) next = { state: 'working', label: 'OpenBot' };
    if (next.state === (this.nativeApplied.get(a.id) ?? 'idle')) return;
    this.nativeApplied.set(a.id, next.state);
    const base = { tool: 'openbot', toolLabel: 'OpenBot', session: a.id, title: a.name } as const;
    if (next.state === 'working') {
      this.external.applyEvent({ ...base, event: 'prompt', text: tr('Trabalhando no {0}', [next.label ?? 'OpenBot']) });
    } else if (next.state === 'waiting') {
      this.external.applyEvent({ ...base, event: 'waiting', text: next.waitingFor || tr('Aguardando no {0}', [next.label ?? 'OpenBot']) });
    } else {
      this.external.applyEvent({ ...base, event: 'idle' });
    }
  }

  private registerApproval(key: string, habblaudAgentId: string, ap: OpenBotPendingApproval): boolean {
    if (!this.permissions) return false;
    const cmd = ap.command?.trim() || ap.kind?.trim() || 'Ação OpenBot';
    const r = this.permissions.registerOpenBot({
      key,
      agentId: habblaudAgentId,
      tool: 'OpenBot',
      title: `OpenBot: ${cmd}`,
      text: ap.reason?.trim() || tr('Aprovação solicitada pelo OpenBot'),
      input: ap.cwd ? `${cmd}\n(cwd: ${ap.cwd})` : cmd,
      inputKind: 'command',
      reason: ap.reason,
    });
    return 'id' in r;
  }

  private registerPrompt(key: string, habblaudAgentId: string, openbotAgentId: string, pr: OpenBotPendingPrompt): PendingMeta | null {
    if (!this.permissions) return null;
    const questions: AskQuestion[] = pr.questions.map((q, index) => ({
      index,
      header: q.header?.trim() || `Q${index + 1}`,
      question: q.question,
      multiSelect: false,
      options: (q.options ?? []).map((o, optIdx) => ({
        index: optIdx,
        label: o.label,
        description: o.description ?? '',
      })),
    }));
    const r = this.permissions.registerOpenBot({
      key,
      agentId: habblaudAgentId,
      tool: 'OpenBot',
      title: 'OpenBot AskUser',
      text: questions[0]?.question || tr('Pergunta do OpenBot'),
      questions,
    });
    if (!('id' in r)) return null;
    return {
      openbotAgentId,
      requestId: pr.requestId,
      kind: 'prompt',
      questionIds: pr.questions.map((q) => q.id),
      questions,
    };
  }

  async decide(key: string, decision: 'accept' | 'decline'): Promise<'ok' | 'gone' | 'unavailable'> {
    const meta = this.pendingMeta.get(key);
    if (!meta || meta.kind !== 'approval') return 'gone';
    const r = await this.client.respondApproval(meta.openbotAgentId, meta.requestId, decision);
    if (r.ok) {
      this.pendingMeta.delete(key);
      this.permissions?.resolveParallel(key);
      return 'ok';
    }
    if (r.status === 404 || r.status === 409) {
      this.pendingMeta.delete(key);
      this.permissions?.resolveParallel(key);
      return 'gone';
    }
    return 'unavailable';
  }

  async answer(key: string, answers: PermissionAnswer[]): Promise<'ok' | 'gone' | 'unavailable'> {
    const meta = this.pendingMeta.get(key);
    if (!meta || meta.kind !== 'prompt' || !meta.questionIds || !meta.questions) return 'gone';
    const mapped: Record<string, string[]> = {};
    for (const a of answers) {
      const qid = meta.questionIds[a.question];
      const q = meta.questions[a.question];
      if (!qid || !q) continue;
      if (a.other !== undefined) {
        mapped[qid] = [a.other];
      } else if (a.options?.length) {
        mapped[qid] = a.options
          .map((idx) => q.options.find((o) => o.index === idx)?.label)
          .filter((lbl): lbl is string => !!lbl);
      }
    }
    const r = await this.client.answerPrompt(meta.openbotAgentId, meta.requestId, mapped);
    if (r.ok) {
      this.pendingMeta.delete(key);
      this.permissions?.resolveParallel(key);
      return 'ok';
    }
    if (r.status === 404 || r.status === 409) {
      this.pendingMeta.delete(key);
      this.permissions?.resolveParallel(key);
      return 'gone';
    }
    return 'unavailable';
  }
}
