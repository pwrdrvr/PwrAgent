import type { AntigravityQuotaPool, BackendAcpSessionRuntimeState, BackendSummary } from "./contracts/backend";

export function readAcpSelectedModel(runtime?: BackendAcpSessionRuntimeState): string | undefined {
  const selected = runtime?.currentModelId;
  const configured = runtime?.configValues?.model;
  return (typeof selected === "string" && selected.trim())
    || (typeof configured === "string" && configured.trim())
    || undefined;
}

export function antigravityModelPool(model?: string): AntigravityQuotaPool | undefined {
  if (/^gemini-/i.test(model ?? "")) return "gemini";
  if (/^(?:claude|gpt)-/i.test(model ?? "")) return "claude-gpt";
  return undefined;
}

export function quotaDeadlineForPool(
  summary: Pick<BackendSummary, "quotaHeldUntil" | "quotaHeldUntilByPool">,
  pool?: AntigravityQuotaPool,
): number | undefined {
  return pool && summary.quotaHeldUntilByPool ? summary.quotaHeldUntilByPool[pool] : summary.quotaHeldUntil;
}
