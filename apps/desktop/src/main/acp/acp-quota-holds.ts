import { randomUUID } from "node:crypto";
import type { BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import { isAcpBackendId } from "@pwragent/shared/contracts/navigation";

const RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const GOOGLE_RETRY_INFO = "type.googleapis.com/google.rpc.RetryInfo";
const ANTIGRAVITY_LONGEST_QUOTA_WINDOW_MS = 7 * 86_400_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

export type AcpQuotaSignal = { text: string } | { error: unknown };
export type AcpPromptQuotaObserver = (signal: AcpQuotaSignal) => number | undefined;

/** Keep only the retry delay from the raw error, and the existing display message. */
export class AcpQuotaRpcError extends Error {
  constructor(error: Error, readonly retryDelayMs: number) {
    super(error.message, { cause: error });
  }
}

export function acpQuotaDelayMs(backend: AcpBackendId, signal: AcpQuotaSignal): number | undefined {
  if ("text" in signal) {
    if (backend !== "acp:antigravity") return undefined;
    // Antigravity can finish the prompt normally and put the warning in its
    // assistant stream. It can follow partial output as its own final line.
    const warning = /(?:^|\n(?=⚠))(?:⚠️?[ \t]*)?Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in ((?:\d+[dhms][ \t]*)+)\.$/i
      .exec(signal.text.trim());
    return warning ? resetDurationMs(warning[1]!) : undefined;
  }

  if (signal.error instanceof AcpQuotaRpcError) return signal.error.retryDelayMs;
  const error = asRecord(signal.error);
  const message = signal.error instanceof Error ? signal.error.message : error?.message;
  const formatted = typeof message === "string" ? /^json-rpc error \(429\): (.*)$/s.exec(message) : null;
  if (error?.code !== 429 && !formatted) return undefined;
  // agent-transport currently formats JSON-RPC errors into Error.message.
  const data = error?.data ?? formattedErrorData(formatted?.[1]);
  // Gemini CLI can reduce a provider quota rejection to a bare ACP 429.
  return readAcpRetryDelayMs(data) ?? RATE_LIMIT_BACKOFF_MS;
}

export function readAcpRetryDelayMs(value: unknown): number | undefined {
  const data = asRecord(value);
  const details = Array.isArray(data?.details) ? data.details : [];
  for (const value of details) {
    const detail = asRecord(value);
    if (detail?.["@type"] !== GOOGLE_RETRY_INFO || typeof detail.retryDelay !== "string") continue;
    const seconds = /^(\d+(?:\.\d{1,9})?)s$/.exec(detail.retryDelay);
    const delay = seconds && Math.ceil(Number(seconds[1]) * 1000);
    if (delay && Number.isSafeInteger(delay)) return delay;
  }
  return undefined;
}

const RESET_UNITS_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

function resetDurationMs(text: string): number | undefined {
  let delay = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+)([dhms])/gi)) {
    delay += Number(amount) * RESET_UNITS_MS[unit!.toLowerCase()]!;
  }
  return delay > 0 && delay <= ANTIGRAVITY_LONGEST_QUOTA_WINDOW_MS ? delay : undefined;
}

function formattedErrorData(message: string | undefined): Record<string, unknown> | undefined {
  if (!message) return undefined;
  const index = message.indexOf(": {");
  if (index < 0) return undefined;
  try {
    return asRecord(JSON.parse(message.slice(index + 2)));
  } catch {
    return undefined;
  }
}

export type AntigravityQuotaPool = "gemini" | "claude-gpt";

export function antigravityModelPool(model?: string): AntigravityQuotaPool | undefined {
  if (/^gemini-/i.test(model ?? "")) return "gemini";
  if (/^(?:claude|gpt)-/i.test(model ?? "")) return "claude-gpt";
  return undefined;
}

export function antigravityLimitPool(limit: BackendRateLimitSummary): AntigravityQuotaPool | undefined {
  if (/^gemini-(?:5h|weekly)$/.test(limit.limitId ?? "") || /^(?:5h|weekly) Gemini limit$/i.test(limit.name)) return "gemini";
  if (/^3p-(?:5h|weekly)$/.test(limit.limitId ?? "") || /^(?:5h|weekly) Claude\/GPT limit$/i.test(limit.name)) return "claude-gpt";
  return undefined;
}

export function recoveredAntigravityQuotaPools(limits: readonly BackendRateLimitSummary[]) {
  const recovered = new Set<AntigravityQuotaPool | undefined>();
  for (const pool of ["gemini", "claude-gpt"] as const) {
    const windows = limits.filter(limit => antigravityLimitPool(limit) === pool);
    if (windows.length && windows.every(limit => limit.usedPercent !== undefined && limit.usedPercent < 100)) {
      recovered.add(pool);
    }
  }
  // Pre-pool deadlines and errors from an unidentified model cover the whole account.
  if (recovered.size === 2 && limits.every(limit => limit.usedPercent !== undefined && limit.usedPercent < 100)) {
    recovered.add(undefined);
  }
  return recovered;
}

type HoldChange = { backend: AcpBackendId; account: string | undefined; entered: boolean };
type Deadline = Omit<HoldChange, "entered"> & { pool?: AntigravityQuotaPool; until: number };
type Hold = Deadline & { timer: ReturnType<typeof setTimeout> };
type QuotaState = { deadlines: Deadline[]; antigravitySignIn?: string };

/** The owner supplies an atomic update so sibling processes cannot lose deadlines. */
export type AcpQuotaHoldStorage = {
  read(): string | undefined;
  update(update: (previous: string | undefined) => string | undefined): void;
};

function readQuotaState(raw: string | undefined, now: number): QuotaState {
  let value: Record<string, unknown> | undefined;
  try {
    value = raw ? asRecord(JSON.parse(raw)) : undefined;
  } catch {
    return { deadlines: [] };
  }
  const deadlines = Array.isArray(value?.deadlines) ? value.deadlines.flatMap((candidate) => {
    const row = asRecord(candidate);
    if (!row || typeof row.backend !== "string" || !isAcpBackendId(row.backend)
      || typeof row.until !== "number" || !Number.isSafeInteger(row.until)
      || row.until <= now || row.until > 8.64e15) return [];
    const pool: AntigravityQuotaPool | undefined = row.backend === "acp:antigravity" && (row.pool === "gemini" || row.pool === "claude-gpt")
      ? row.pool : undefined;
    return [{ backend: row.backend, pool, account: typeof row.account === "string" ? row.account : undefined, until: row.until }];
  }) : [];
  const signIn = value?.antigravitySignIn;
  return { deadlines, ...(typeof signIn === "string" ? { antigravitySignIn: signIn } : {}) };
}

export class AcpQuotaHolds {
  private readonly holds = new Map<string, Hold>();
  private antigravitySignIn?: string;

  constructor(
    private readonly onChange: (change: HoldChange) => void,
    private readonly storage?: AcpQuotaHoldStorage,
    private readonly onStorageError?: (error: unknown) => void,
  ) {}

  restore(): void {
    try {
      const state = readQuotaState(this.storage?.read(), Date.now());
      this.antigravitySignIn = state.antigravitySignIn;
      for (const row of state.deadlines) this.install(row);
    } catch (error) {
      this.onStorageError?.(error);
    }
  }

  signIn(backend: AcpBackendId): string | undefined {
    return backend === "acp:antigravity" ? this.antigravitySignIn : undefined;
  }

  confirmAntigravitySignIn(): void {
    const signIn = randomUUID();
    this.antigravitySignIn = signIn;
    for (const [key, hold] of this.holds) {
      if (hold.backend !== "acp:antigravity") continue;
      clearTimeout(hold.timer);
      this.holds.delete(key);
    }
    try {
      this.storage?.update((raw) => JSON.stringify({
        antigravitySignIn: signIn,
        deadlines: readQuotaState(raw, Date.now()).deadlines.filter(({ backend }) => backend !== "acp:antigravity"),
      }));
    } catch (error) {
      this.onStorageError?.(error);
    }
  }

  until(backend: AcpBackendId, account: string | undefined, pool?: AntigravityQuotaPool): number | undefined {
    if (!this.holds.size) return undefined;
    const deadline = (scope?: AntigravityQuotaPool) => this.holds.get(JSON.stringify([backend, account, scope]))?.until ?? 0;
    let until = deadline();
    if (backend === "acp:antigravity") {
      until = pool ? Math.max(until, deadline(pool)) : Math.max(until, deadline("gemini"), deadline("claude-gpt"));
    }
    return until > Date.now() ? until : undefined;
  }

  /** Capture the deadlines a usage read can answer for, including a sibling owner's persisted holds. */
  snapshot(backend: AcpBackendId, account: string | undefined): Deadline[] {
    const deadlines = [...this.holds.values()].filter(row => row.backend === backend && row.account === account);
    if (!this.storage) return deadlines;
    try {
      const state = readQuotaState(this.storage.read(), Date.now());
      if (backend === "acp:antigravity" && state.antigravitySignIn !== this.signIn(backend)) return [];
      return [...deadlines, ...state.deadlines.filter(row => row.backend === backend && row.account === account)];
    } catch (error) {
      this.onStorageError?.(error);
      return [];
    }
  }

  clear(
    backend: AcpBackendId,
    account: string | undefined,
    deadlines: readonly Deadline[],
    signIn?: string,
    keepLegacyPool?: AntigravityQuotaPool,
  ): void {
    if (!deadlines.length || this.signIn(backend) !== signIn) return;
    const matches = (row: Deadline) => row.backend === backend && row.account === account
      && deadlines.some(expected => expected.pool === row.pool && expected.until === row.until);
    // A legacy deadline covered both pools. A partial reset preserves its
    // deadline on the unconfirmed pool in the same transaction as the clear.
    const remaining = (rows: Deadline[]) => {
      const kept = rows.filter(row => !matches(row));
      const legacy = keepLegacyPool && rows.find(row => row.pool === undefined && matches(row));
      if (legacy) {
        const other = kept.find(row => row.backend === backend && row.account === account && row.pool === keepLegacyPool);
        if (other) other.until = Math.max(other.until, legacy.until);
        else kept.push({ backend, account, pool: keepLegacyPool, until: legacy.until });
      }
      return kept;
    };
    let changed = false;
    let staleSignIn = false;
    let retained: Deadline[];
    try {
      if (this.storage) {
        retained = [];
        this.storage.update(raw => {
          const state = readQuotaState(raw, Date.now());
          if (backend === "acp:antigravity" && state.antigravitySignIn !== signIn) {
            staleSignIn = true;
            return undefined;
          }
          changed = state.deadlines.some(matches);
          retained = remaining(state.deadlines);
          return changed ? JSON.stringify({ ...state, deadlines: retained }) : undefined;
        });
      } else {
        retained = remaining([...this.holds.values()].map(row => ({ ...row })));
      }
    } catch (error) {
      this.onStorageError?.(error);
      return;
    }
    if (staleSignIn) return;
    for (const [key, hold] of this.holds) {
      if (!matches(hold)) continue;
      clearTimeout(hold.timer);
      this.holds.delete(key);
      changed = true;
    }
    // Reconcile a narrowed legacy hold or a sibling's newer deadline.
    for (const row of retained) {
      if (row.backend !== backend || row.account !== account
        || (row.pool !== keepLegacyPool && !deadlines.some(expected => expected.pool === row.pool))) continue;
      const local = this.holds.get(JSON.stringify([backend, account, row.pool]));
      if (!local || local.until < row.until) {
        this.install(row);
        changed = true;
      }
    }
    if (changed) this.onChange({ backend, account, entered: false });
  }

  record(backend: AcpBackendId, account: string | undefined, delay: number, signIn?: string, pool?: AntigravityQuotaPool): number | undefined {
    const now = Date.now();
    let until = now + delay;
    if (signIn !== this.signIn(backend) || !Number.isSafeInteger(until) || until <= now || until > 8.64e15) return undefined;
    const key = JSON.stringify([backend, account, pool]);
    const existing = this.holds.get(key);
    if (existing && existing.until >= until) return existing.until;
    let staleSignIn = false;
    try {
      this.storage?.update((raw) => {
        const state = readQuotaState(raw, now);
        if (backend === "acp:antigravity" && signIn !== state.antigravitySignIn) {
          staleSignIn = true;
          return undefined;
        }
        const stored = state.deadlines.find((row) => row.backend === backend && row.account === account && row.pool === pool);
        if (stored && stored.until >= until) {
          until = stored.until;
          return undefined;
        }
        if (stored) stored.until = until;
        else state.deadlines.push({ backend, account, pool, until });
        return JSON.stringify(state);
      });
    } catch (error) {
      this.onStorageError?.(error);
    }
    if (staleSignIn || until <= Date.now()) return undefined;
    this.install({ backend, account, pool, until });
    this.onChange({ backend, account, entered: !existing || existing.until <= now });
    return until;
  }

  private install({ backend, account, pool, until }: Deadline): void {
    const key = JSON.stringify([backend, account, pool]);
    const existing = this.holds.get(key);
    if (existing) clearTimeout(existing.timer);
    const schedule = () => {
      const remaining = until - Date.now();
      if (remaining <= 0) {
        this.holds.delete(key);
        this.onChange({ backend, account, entered: false });
        return;
      }
      const timer = setTimeout(schedule, Math.min(remaining, MAX_TIMER_DELAY_MS));
      timer.unref();
      this.holds.set(key, { backend, account, pool, until, timer });
    };
    schedule();
  }

  close(): void {
    for (const hold of this.holds.values()) clearTimeout(hold.timer);
    this.holds.clear();
  }
}
