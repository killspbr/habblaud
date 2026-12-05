// Filtro compartilhado de pastas (cwd) excluídas nos leitores nativos (Claude Code e Codex),
// evitando bonecos/salas duplicados para sessões iniciadas pelo OpenBot.
import { normalizeCwd } from '../model/rooms';
import type { AgentStatus } from '../../shared/types';

/**
 * Sessão viva que uma fonte nativa deixou fora do escritório por causa do cwd (ver HABBLAUD_OPENBOT_EXCLUDE_CWDS).
 * Não vira boneco: só informa o status para quem representa a mesma sessão por outro caminho (o espelho do OpenBot).
 */
export interface ExcludedSessionStatus {
  provider: 'claude' | 'codex';
  /** Id estável da sessão dentro da fonte. */
  key: string;
  cwd: string;
  status: AgentStatus;
  waitingFor?: string;
  /** Última vez que a fonte viu a sessão viva (epoch ms). */
  at: number;
}

/** Quem expõe o status das sessões que excluiu. */
export interface ExcludedStatusSource {
  excludedStatuses(): ExcludedSessionStatus[];
}

/** Uma sessão excluída que a fonte não vê há mais que isto já saiu (as fontes reconferem a cada ~1 s). */
export const EXCLUDED_STATUS_MAX_AGE_MS = 15_000;

/** Anotações das sessões excluídas, com validade curta: some sozinha quando a fonte para de ver a sessão. */
export class ExcludedSessionLog {
  private readonly seen = new Map<string, ExcludedSessionStatus>();

  note(s: ExcludedSessionStatus): void {
    this.seen.set(`${s.provider}:${s.key}`, s);
  }

  list(now: number, maxAgeMs: number = EXCLUDED_STATUS_MAX_AGE_MS): ExcludedSessionStatus[] {
    for (const [k, s] of [...this.seen]) if (now - s.at > maxAgeMs) this.seen.delete(k);
    return [...this.seen.values()].map((s) => ({ ...s }));
  }
}

export function normalizeDirForMatch(raw: string): string {
  const n = normalizeCwd(raw).replace(/\\/g, '/');
  return n.length > 1 ? n.replace(/\/+$/, '') : n;
}

function isWindowsLikePath(p: string): boolean {
  return process.platform === 'win32' || /^[A-Za-z]:\//.test(p) || p.startsWith('//');
}

function dedupeNormalized(paths: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    const norm = normalizeDirForMatch(raw);
    if (!norm) continue;
    const key = isWindowsLikePath(norm) ? norm.toLowerCase() : norm;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out;
}

export function parseExcludedCwds(...rawValues: Array<string | undefined>): string[] {
  const parts: string[] = [];
  for (const raw of rawValues) {
    if (!raw) continue;
    for (const item of raw.split(';')) {
      const trimmed = item.trim();
      if (trimmed) parts.push(trimmed);
    }
  }
  return dedupeNormalized(parts);
}

export function resolveExcludedCwds(
  explicit: readonly string[] | undefined,
  ...envValues: Array<string | undefined>
): string[] {
  if (explicit !== undefined) return dedupeNormalized(explicit);
  return parseExcludedCwds(...envValues);
}

export function isCwdUnderPrefixes(cwd: string, prefixes: readonly string[]): boolean {
  if (!prefixes.length) return false;
  const normCwd = normalizeDirForMatch(cwd);
  for (const rawPref of prefixes) {
    const pref = normalizeDirForMatch(rawPref);
    if (!pref) continue;
    const ci = isWindowsLikePath(normCwd) || isWindowsLikePath(pref);
    const c = ci ? normCwd.toLowerCase() : normCwd;
    const p = ci ? pref.toLowerCase() : pref;
    if (c === p || c.startsWith(p === '/' ? '/' : `${p}/`)) return true;
  }
  return false;
}
