import { describe, expect, it } from "vitest";
import { selectUsageLimitResetAt } from "@pwragent/shared/turn-recovery";
import {
  classifyTurnFailure,
  parseRetryAfterDurationMs,
} from "../turn-failure-classifier";

const NOW = 1_700_000_000_000;

describe("classifyTurnFailure", () => {
  it("classifies Codex structured codexErrorInfo variants accurately", () => {
    const rateLimited = classifyTurnFailure({
      backend: "codex",
      message: "You hit your usage limit",
      now: NOW,
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: [
        {
          name: "5h limit",
          limitId: "codex",
          usedPercent: 100,
          resetAt: NOW + 900_000,
          windowMinutes: 300,
        },
      ],
    });
    expect(rateLimited.kind).toBe("rate-limit");
    if (rateLimited.kind === "rate-limit") {
      expect(rateLimited.resetAt).toBe(NOW + 900_000);
    }

    expect(
      classifyTurnFailure({
        backend: "codex",
        message: "Server overloaded",
        now: NOW,
        codexErrorInfo: "serverOverloaded",
      }).kind,
    ).toBe("transient-error");

    expect(
      classifyTurnFailure({
        backend: "codex",
        message: "Stream disconnected",
        now: NOW,
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } },
      }).kind,
    ).toBe("transient-error");

    expect(
      classifyTurnFailure({
        backend: "codex",
        message: "HTTP 429",
        now: NOW,
        codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      }).kind,
    ).toBe("rate-limit");

    expect(
      classifyTurnFailure({
        backend: "codex",
        message: "Unauthorized",
        now: NOW,
        codexErrorInfo: "unauthorized",
      }).kind,
    ).toBe("non-retryable");

    expect(
      classifyTurnFailure({
        backend: "codex",
        message: "Bad request",
        now: NOW,
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } },
      }).kind,
    ).toBe("non-retryable");

    expect(
      classifyTurnFailure({
        backend: "codex",
        message: "Blocked by content filter",
        now: NOW,
        codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
        block: "contentFilter",
      }).kind,
    ).toBe("non-retryable");
  });

  it("classifies Claude SDK errors across rate limits, overloaded 529, auth, session gone, and refusals", () => {
    const rateLimited = classifyTurnFailure({
      backend: "claude",
      message: "You've hit your limit · resets in 2h 15m",
      now: NOW,
      rateLimits: [
        {
          name: "5-hour limit",
          limitId: "five_hour",
          usedPercent: 100,
          resetAt: NOW + 3_600_000,
          windowMinutes: 300,
        },
      ],
    });
    expect(rateLimited.kind).toBe("rate-limit");
    if (rateLimited.kind === "rate-limit") {
      expect(rateLimited.resetAt).toBe(NOW + 3_600_000);
    }

    expect(
      classifyTurnFailure({
        backend: "claude",
        message: "API Error: 529 overloaded_error",
        now: NOW,
      }).kind,
    ).toBe("transient-error");

    expect(
      classifyTurnFailure({
        backend: "claude",
        message: "Authentication expired",
        now: NOW,
        recovery: "claudeSignIn",
      }).kind,
    ).toBe("non-retryable");

    expect(
      classifyTurnFailure({
        backend: "claude",
        message: "Session gone",
        now: NOW,
        recovery: "claudeSessionGone",
      }).kind,
    ).toBe("non-retryable");

    expect(
      classifyTurnFailure({
        backend: "claude",
        message: "Claude reached the configured spending limit.",
        now: NOW,
        errorCode: "error_max_budget_usd",
      }).kind,
    ).toBe("non-retryable");

    // Structured rateLimitResetAt from a rejected rate_limit_event classifies
    // deterministically even when the error message text is generic.
    const genericClaudeRateLimit = classifyTurnFailure({
      backend: "claude",
      message: "Request failed.",
      now: NOW,
      rateLimitResetAt: NOW + 1_800_000,
    });
    expect(genericClaudeRateLimit.kind).toBe("rate-limit");
    if (genericClaudeRateLimit.kind === "rate-limit") {
      expect(genericClaudeRateLimit.resetAt).toBe(NOW + 1_800_000);
    }

    // Explicit non-retryable structured tags still override rateLimitResetAt.
    expect(
      classifyTurnFailure({
        backend: "claude",
        message: "Request failed.",
        now: NOW,
        errorCode: "error_max_budget_usd",
        rateLimitResetAt: NOW + 1_800_000,
      }).kind,
    ).toBe("non-retryable");
  });

  it("classifies ACP (Grok, Antigravity, Gemini) quota holds and transient transport drops", () => {
    const agyQuota = classifyTurnFailure({
      backend: "acp:antigravity",
      message: "JSON-RPC error (429): RESOURCE_EXHAUSTED",
      now: NOW,
      quotaHeldUntil: NOW + 45_000,
    });
    expect(agyQuota.kind).toBe("rate-limit");
    if (agyQuota.kind === "rate-limit") {
      expect(agyQuota.resetAt).toBe(NOW + 45_000);
    }

    const grokTransient = classifyTurnFailure({
      backend: "acp:grok",
      message: "fetch failed: socket hang up (ECONNRESET)",
      now: NOW,
    });
    expect(grokTransient.kind).toBe("transient-error");

    const grokRateLimit = classifyTurnFailure({
      backend: "acp:grok",
      message: "429 Too Many Requests: Rate limit exceeded. Try again in 30 seconds.",
      now: NOW,
    });
    expect(grokRateLimit.kind).toBe("rate-limit");
    if (grokRateLimit.kind === "rate-limit") {
      expect(grokRateLimit.retryAfterMs).toBe(30_000);
    }
  });

  it.each([
    ["401 Unauthorized: invalid API key", "non-retryable"],
    ["402 Payment Required: credit balance is too low", "non-retryable"],
    ["403 Forbidden: permission denied", "non-retryable"],
    ["Turn was cancelled by user", "non-retryable"],
    ["Context window exceeded for this model", "non-retryable"],
    ["Unknown application panic without retry signal", "non-retryable"],
    ["HTTP 500 Internal Server Error", "transient-error"],
    ["502 Bad Gateway", "transient-error"],
    ["503 Service Unavailable", "transient-error"],
    ["504 Gateway Timeout", "transient-error"],
    ["stream disconnected before completion", "transient-error"],
    ["Connection reset by peer (ECONNRESET)", "transient-error"],
  ] as const)("classifies message %j as %s", (message, expected) => {
    expect(
      classifyTurnFailure({
        backend: "codex",
        message,
        now: NOW,
      }).kind,
    ).toBe(expected);
  });

  it("parses relative retry-after durations from provider messages", () => {
    expect(parseRetryAfterDurationMs("Resets in 1h 23m.")).toBe(4_980_000);
    expect(parseRetryAfterDurationMs("Try again in 45 seconds.")).toBe(45_000);
    expect(parseRetryAfterDurationMs("Retry after 2m 10s")).toBe(130_000);
    expect(parseRetryAfterDurationMs("No duration here")).toBeUndefined();
  });

  it("classifies huge error bodies via bounded head+tail scan without missing trailing reasons", () => {
    const hugeBody = `<html><body>${"x".repeat(160_000)} 502 Bad Gateway</body></html>`;
    const result = classifyTurnFailure({
      backend: "codex",
      message: hugeBody,
      now: NOW,
    });
    expect(result.kind).toBe("transient-error");
  });

  it("selects the latest blocking reset across multiple depleted windows and respects model scoping", () => {
    // Both 5-hour and 7-day windows at 100%: must wait until the later (7-day) window resets.
    expect(
      selectUsageLimitResetAt({
        now: NOW,
        rateLimits: [
          { name: "5-hour limit", limitId: "five_hour", usedPercent: 100, resetAt: NOW + 3_600_000 },
          { name: "Weekly limit", limitId: "seven_day", usedPercent: 100, resetAt: NOW + 3 * 86_400_000 },
        ],
      }),
    ).toBe(NOW + 3 * 86_400_000);

    // Claude seven_day_sonnet matches claude-sonnet-4-6, while seven_day_opus is excluded for Sonnet.
    expect(
      selectUsageLimitResetAt({
        now: NOW,
        model: "claude-sonnet-4-6",
        requireDepleted: true,
        rateLimits: [
          { name: "Weekly Opus limit", limitId: "seven_day_opus", usedPercent: 100, resetAt: NOW + 4 * 3_600_000 },
          { name: "Weekly Sonnet limit", limitId: "seven_day_sonnet", usedPercent: 10, resetAt: NOW + 3_600_000 },
        ],
      }),
    ).toBeUndefined();

    expect(
      selectUsageLimitResetAt({
        now: NOW,
        model: "claude-sonnet-4-6",
        requireDepleted: true,
        rateLimits: [
          { name: "5-hour limit", limitId: "five_hour", usedPercent: 50, resetAt: NOW + 3_600_000 },
          { name: "Weekly Sonnet limit", limitId: "seven_day_sonnet", usedPercent: 100, resetAt: NOW + 2 * 86_400_000 },
        ],
      }),
    ).toBe(NOW + 2 * 86_400_000);

    // Post-reset non-depleted windows must return undefined when requireDepleted is set.
    expect(
      selectUsageLimitResetAt({
        now: NOW,
        requireDepleted: true,
        rateLimits: [
          { name: "5-hour limit", limitId: "five_hour", usedPercent: 0, resetAt: NOW + 5 * 3_600_000 },
          { name: "Weekly limit", limitId: "seven_day", usedPercent: 40, resetAt: NOW + 3 * 86_400_000 },
        ],
      }),
    ).toBeUndefined();
  });
});
