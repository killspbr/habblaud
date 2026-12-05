import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const ALLOWED_OPENBOT_AGENT_IDS: ReadonlySet<string> = new Set([
  'agent-b468f5b0-e83f-4516-9d2c-1666ef83e9a0', // Diretor Geral
  'agent-7e2bca24-4d6d-400b-9373-6b48bceeefa4', // Gerente de Prospecção
  'agent-e4abe281-b802-449e-a32d-4e918ec94ca2', // Gerente de Desenvolvimento
  'agent-c26d2569-b55b-4e07-b275-2d19191c98c1', // Arquiteto de Soluções
  'agent-5b7bd16c-56cc-45bb-a02f-b621a1e751c4', // Engenheiro FullStack
  'agent-ed59c00f-249c-4f31-bf83-dcd3a8006974', // Auditor de Código
  'agent-28dcb987-cf67-49a2-901a-21ea13787eb5', // Engenheiro de Software
  'agent-3dc9b0ff-a3ec-4623-937b-db8a7a39e89e', // Consultor ChatGPT
]);

/** Pasta raiz dos agentes do OpenBot (`HABBLAUD_OPENBOT_AGENTS_DIR` ou `~/OpenBot/Agents`). */
export function defaultOpenBotAgentsRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const fromEnv = env.HABBLAUD_OPENBOT_AGENTS_DIR?.trim();
  return fromEnv || join(home, 'OpenBot', 'Agents');
}

/**
 * Pastas de trabalho (`<raiz>/<agent-id>`) dos agentes que o espelho `tool: "openbot"` representa. As sessões nativas
 * do Claude Code/Codex iniciadas nessas pastas são o MESMO agente que o espelho: escondê-las evita o boneco duplicado.
 * Agentes do OpenBot fora do espelho (sem Local scripts) não entram aqui e continuam visíveis pelas fontes nativas.
 */
export function openbotMirroredAgentDirs(
  ids: Iterable<string> = ALLOWED_OPENBOT_AGENT_IDS,
  root: string = defaultOpenBotAgentsRoot(),
): string[] {
  return [...ids].map((id) => join(root, id));
}

export interface OpenBotLocalAgent {
  id: string;
  name: string;
  routines?: Array<{ id: string; name: string; active: boolean }>;
}

export interface OpenBotPendingOption {
  label: string;
  description?: string;
}

export interface OpenBotPendingQuestion {
  id: string;
  header?: string;
  question: string;
  options: OpenBotPendingOption[] | null;
}

export interface OpenBotPendingPrompt {
  requestId: string;
  requiresOpenBot: boolean;
  questions: OpenBotPendingQuestion[];
}

export interface OpenBotPendingApproval {
  requestId: string;
  agentId?: string;
  kind?: string;
  command?: string;
  cwd?: string;
  reason?: string;
}

export interface OpenBotBrowserTakeover {
  requestId: string;
  requiresOpenBot: true;
}

export interface OpenBotPendingResponse {
  prompts: OpenBotPendingPrompt[];
  approvals: OpenBotPendingApproval[];
  browserTakeovers: OpenBotBrowserTakeover[];
}

export interface OpenBotMessageReceipt {
  messageId: string;
  deliveries: Array<{ id: string; recipientAgentId: string; status: string; position: number | null }>;
}

export function defaultAutomationDir(): string {
  if (process.env.OPENBOT_AUTOMATION_DIR) return process.env.OPENBOT_AUTOMATION_DIR;
  const appData = process.env.APPDATA || '';
  return appData ? join(appData, 'OpenBot', 'automation') : '';
}

export function assertLoopbackAutomationUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1' || !parsed.port) {
    throw new Error('URL de Local scripts deve ser estritamente http://127.0.0.1:<porta>');
  }
  return parsed.origin;
}

export interface AutomationCreds {
  baseUrl: string;
  token: string;
}

export function readAutomationCreds(dir = defaultAutomationDir()): AutomationCreds | null {
  if (!dir) return null;
  const urlFile = join(dir, 'url');
  const tokenFile = join(dir, 'token');
  if (!existsSync(urlFile) || !existsSync(tokenFile)) return null;
  const rawUrl = readFileSync(urlFile, 'utf8').trim();
  const token = readFileSync(tokenFile, 'utf8').trim();
  if (!rawUrl || !token) return null;
  return { baseUrl: assertLoopbackAutomationUrl(rawUrl), token };
}

export interface OpenBotClientOptions {
  automationDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowedAgentIds?: ReadonlySet<string>;
}

export class OpenBotLocalScriptsClient {
  private readonly dir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  readonly allowedAgentIds: ReadonlySet<string>;

  constructor(opts: OpenBotClientOptions = {}) {
    this.dir = opts.automationDir ?? defaultAutomationDir();
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.allowedAgentIds = opts.allowedAgentIds ?? ALLOWED_OPENBOT_AGENT_IDS;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; error: string }> {
    let creds: AutomationCreds | null;
    try {
      creds = readAutomationCreds(this.dir);
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : 'credenciais inválidas' };
    }
    if (!creds) return { ok: false, status: 0, error: 'Local scripts inativo no OpenBot' };

    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${creds.token}`,
      };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await this.fetchImpl(`${creds.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctl.signal,
      });
      const text = await res.text();
      let json: any = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {}
      if (!res.ok) {
        return { ok: false, status: res.status, error: json?.error || `HTTP ${res.status}` };
      }
      return { ok: true, status: res.status, data: json as T };
    } catch (err) {
      return { ok: false, status: 0, error: err instanceof Error ? err.message : 'falha de rede' };
    } finally {
      clearTimeout(timer);
    }
  }

  async listAgents(): Promise<OpenBotLocalAgent[]> {
    const r = await this.request<OpenBotLocalAgent[]>('GET', '/v1/agents');
    if (!r.ok || !Array.isArray(r.data)) return [];
    return r.data.filter((a) => a && typeof a.id === 'string' && this.allowedAgentIds.has(a.id));
  }

  async getPending(agentId: string): Promise<OpenBotPendingResponse | null> {
    if (!this.allowedAgentIds.has(agentId)) return null;
    const r = await this.request<OpenBotPendingResponse>('GET', `/v1/agents/${encodeURIComponent(agentId)}/pending`);
    if (!r.ok || !r.data) return null;
    return {
      prompts: Array.isArray(r.data.prompts) ? r.data.prompts : [],
      approvals: Array.isArray(r.data.approvals) ? r.data.approvals : [],
      browserTakeovers: Array.isArray(r.data.browserTakeovers) ? r.data.browserTakeovers : [],
    };
  }

  async sendMessage(agentId: string, text: string, clientMessageId: string): Promise<{ ok: true; receipt: OpenBotMessageReceipt } | { ok: false; status: number; error: string }> {
    if (!this.allowedAgentIds.has(agentId)) {
      return { ok: false, status: 403, error: 'agente fora do escopo aprovado do OpenBot' };
    }
    const r = await this.request<OpenBotMessageReceipt>('POST', `/v1/agents/${encodeURIComponent(agentId)}/messages`, {
      text,
      clientMessageId,
    });
    if (!r.ok) return r;
    return { ok: true, receipt: r.data };
  }

  async answerPrompt(agentId: string, requestId: string, answers: Record<string, string[]>): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    if (!this.allowedAgentIds.has(agentId)) {
      return { ok: false, status: 403, error: 'agente fora do escopo aprovado do OpenBot' };
    }
    const r = await this.request<{ ok: boolean }>('POST', `/v1/agents/${encodeURIComponent(agentId)}/prompts/${encodeURIComponent(requestId)}/answer`, { answers });
    if (!r.ok) return r;
    return { ok: true };
  }

  async respondApproval(agentId: string, requestId: string, decision: 'accept' | 'decline'): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
    if (!this.allowedAgentIds.has(agentId)) {
      return { ok: false, status: 403, error: 'agente fora do escopo aprovado do OpenBot' };
    }
    const r = await this.request<{ ok: boolean }>('POST', `/v1/agents/${encodeURIComponent(agentId)}/approvals/${encodeURIComponent(requestId)}/respond`, { decision });
    if (!r.ok) return r;
    return { ok: true };
  }
}
