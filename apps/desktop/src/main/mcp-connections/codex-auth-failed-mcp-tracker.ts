import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { PWRAGENT_MCP_SERVER_PREFIX } from "../../shared/tool-activity";

/** How long a known auth-failed inherited Codex MCP server stays gated before retrying. */
export const CODEX_AUTH_FAILED_MCP_COOLDOWN_MS = 30 * 60_000;
/** Hard cap on tracked failed server names so pathological churn cannot leak memory. */
export const MAX_TRACKED_AUTH_FAILED_SERVERS = 512;

const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /\bnot[_\s-]?logged[_\s-]?in\b/iu,
  /\bneeds?[_\s-]?auth\b/iu,
  /\bauth(?:entication|orization)?\s+(?:required|failed|expired|discovery|error)\b/iu,
  /\breauthoriz(?:e|ation)\b/iu,
  /\bunauthorized\b/iu,
  /\b401\b/u,
  /\blogin\s+required\b/iu,
  /\bsign[- ]?in\s+(?:required|again|expired)\b/iu,
  /\boauth(?:2)?\s+(?:required|failed|expired|error|login|reauthoriz\w*|unauthorized|denied|invalid|token\s+(?:missing|expired|invalid))\b/iu,
  /\bneeds?\s+oauth\b/iu,
  /\binvalid[_\s-](?:token|grant)\b/iu,
  /\btoken\s+expired\b/iu,
];

/**
 * True when an MCP startup or discovery error indicates missing/expired auth
 * rather than a transient network blip, so automatic per-thread launches would
 * fail deterministically until the user signs in again.
 */
export function isMcpAuthFailureMessage(message: string | undefined): boolean {
  const trimmed = message?.trim();
  if (!trimmed) return false;
  return AUTH_FAILURE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isPwrAgentOwnedServerName(name: string): boolean {
  return name === PWRAGENT_TOOL_NAMESPACE || name.startsWith(PWRAGENT_MCP_SERVER_PREFIX);
}

type FailureEntry = {
  recordedAt: number;
  reason: string;
};

/**
 * Tracks inherited Codex MCP servers observed as unauthenticated or failing
 * auth discovery during startup, so subsequent thread starts pass
 * `{ enabled: false }` instead of retrying doomed launches on every thread.
 *
 * Entries clear immediately on successful login, ready startup, or MCP config
 * reload, and expire after `cooldownMs` so external CLI logins recover cleanly.
 */
export class CodexAuthFailedMcpTracker {
  private readonly entries = new Map<string, FailureEntry>();
  private readonly cooldownMs: number;
  private readonly now: () => number;

  constructor(options: { cooldownMs?: number; now?: () => number } = {}) {
    this.cooldownMs = options.cooldownMs ?? CODEX_AUTH_FAILED_MCP_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
  }

  private recordFailure(name: string, reason: string): void {
    const currentNow = this.now();
    this.pruneExpired(currentNow);
    this.entries.delete(name);
    this.entries.set(name, { recordedAt: currentNow, reason });
    while (this.entries.size > MAX_TRACKED_AUTH_FAILED_SERVERS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  private pruneExpired(currentNow: number): void {
    for (const [name, entry] of this.entries) {
      if (currentNow - entry.recordedAt >= this.cooldownMs) {
        this.entries.delete(name);
      }
    }
  }

  observeStartupStatus(name: string, status: string, error?: string): void {
    const trimmed = name.trim();
    if (!trimmed || isPwrAgentOwnedServerName(trimmed)) return;
    if (status === "ready") {
      this.entries.delete(trimmed);
      return;
    }
    if (status === "failed" && isMcpAuthFailureMessage(error)) {
      this.recordFailure(trimmed, error!.trim());
    }
  }

  observeOAuthLoginCompleted(name: string, success: boolean): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    if (success) {
      this.entries.delete(trimmed);
    }
  }

  observeInventory(
    servers: readonly { name: string; authStatus?: string; startupStatus?: string; startupError?: string }[],
  ): void {
    for (const server of servers) {
      const trimmed = server.name.trim();
      if (!trimmed || isPwrAgentOwnedServerName(trimmed)) continue;
      if (server.startupStatus === "ready") {
        this.entries.delete(trimmed);
        continue;
      }
      // Do not clear a failed server merely because authStatus is "oAuth" or
      // "bearerToken": stale/expired credentials on disk still report those
      // auth modes even after startup failed with 401/reauth-required.
      if (server.startupStatus === "failed" && isMcpAuthFailureMessage(server.startupError)) {
        this.recordFailure(trimmed, server.startupError!.trim());
      } else if (server.authStatus === "notLoggedIn") {
        this.recordFailure(trimmed, server.startupError?.trim() || "notLoggedIn");
      }
    }
  }

  clear(name?: string): void {
    if (name === undefined) {
      this.entries.clear();
      return;
    }
    this.entries.delete(name.trim());
  }

  disabledServerNames(): string[] {
    this.pruneExpired(this.now());
    return [...this.entries.keys()].sort();
  }
}
