import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";

const RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const GOOGLE_RETRY_INFO = "type.googleapis.com/google.rpc.RetryInfo";
const ANTIGRAVITY_LONGEST_QUOTA_WINDOW_MS = 7 * 86_400_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

export type AcpQuotaSignal = { text: string } | { error: unknown };
export type AcpPromptQuotaObserver = (signal: AcpQuotaSignal) => number | undefined;

export function acpQuotaDelayMs(backend: AcpBackendId, signal: AcpQuotaSignal): number | undefined {
  if ("text" in signal) {
    if (backend !== "acp:antigravity") return undefined;
    // Antigravity can finish the prompt normally and put the warning in its
    // assistant stream. It can follow partial output as its own final line.
    const warning = /(?:^|\n(?=⚠))(?:⚠️?[ \t]*)?Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in ((?:\d+[dhms][ \t]*)+)\.$/i
      .exec(signal.text.trim());
    return warning ? resetDurationMs(warning[1]!) : undefined;
  }

  const error = asRecord(signal.error);
  const message = signal.error instanceof Error ? signal.error.message : error?.message;
  const formatted = typeof message === "string" ? /^json-rpc error \(429\): (.*)$/s.exec(message) : null;
  if (error?.code !== 429 && !formatted) return undefined;
  // agent-transport currently formats JSON-RPC errors into Error.message.
  const data = asRecord(error?.data) ?? formattedErrorData(formatted?.[1]);
  const details = Array.isArray(data?.details) ? data.details : [];
  for (const value of details) {
    const detail = asRecord(value);
    if (detail?.["@type"] !== GOOGLE_RETRY_INFO || typeof detail.retryDelay !== "string") continue;
    const seconds = /^(\d+(?:\.\d{1,9})?)s$/.exec(detail.retryDelay);
    const delay = seconds && Math.ceil(Number(seconds[1]) * 1000);
    if (delay && Number.isSafeInteger(delay)) return delay;
  }
  // Gemini CLI can reduce a provider quota rejection to a bare ACP 429.
  return RATE_LIMIT_BACKOFF_MS;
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

type Hold = { until: number; timer: ReturnType<typeof setTimeout> };
type HoldChange = { backend: AcpBackendId; account: string | undefined; entered: boolean };

export class AcpQuotaHolds {
  private readonly holds = new Map<string, Hold>();

  constructor(private readonly onChange: (change: HoldChange) => void) {}

  until(backend: AcpBackendId, account: string | undefined): number | undefined {
    const hold = this.holds.get(JSON.stringify([backend, account]));
    return hold && hold.until > Date.now() ? hold.until : undefined;
  }

  record(backend: AcpBackendId, account: string | undefined, delay: number): number | undefined {
    const now = Date.now();
    const until = now + delay;
    if (!Number.isSafeInteger(until) || until > 8.64e15) return undefined;
    const key = JSON.stringify([backend, account]);
    const existing = this.holds.get(key);
    if (existing && existing.until >= until) return existing.until;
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
      this.holds.set(key, { until, timer });
    };
    schedule();
    this.onChange({ backend, account, entered: !existing || existing.until <= now });
    return until;
  }

  close(): void {
    for (const hold of this.holds.values()) clearTimeout(hold.timer);
    this.holds.clear();
  }
}
