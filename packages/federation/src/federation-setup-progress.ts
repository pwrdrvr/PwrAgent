import type { CodexEnvironmentSetupProgressEvent } from "@pwragent/shared/contracts/agent";
import { FEDERATION_BACKEND_METHODS } from "./federation-backend-methods";

export type FederationSetupProgressDemand = {
  directoryKey: string;
  operationId?: string;
};

export function setupProgressDemandKey(demand: FederationSetupProgressDemand): string {
  return JSON.stringify([demand.directoryKey, demand.operationId ?? null]);
}

/** Keep only the small identity needed to correlate a later progress frame. */
export function setupProgressDemandForRequest(method: string, rawRequest: unknown): FederationSetupProgressDemand | undefined {
  if (!rawRequest || typeof rawRequest !== "object") return undefined;
  const request = rawRequest as Record<string, unknown>;
  if (method === FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad) {
    const key = typeof request.codexEnvironmentSetupProgressKey === "string"
      ? request.codexEnvironmentSetupProgressKey : request.directoryKey;
    if (typeof key !== "string" || !key
      || (request.operationId !== undefined && typeof request.operationId !== "string")) return undefined;
    return { directoryKey: key, ...(request.operationId ? { operationId: request.operationId } : {}) };
  }
  if (method === FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment) {
    if (typeof request.backend !== "string" || typeof request.threadId !== "string") return undefined;
    return { directoryKey: `thread:${request.backend}:${request.threadId}` };
  }
  if (method === FEDERATION_BACKEND_METHODS.forkThread) {
    const key = typeof request.codexEnvironmentSetupProgressKey === "string"
      ? request.codexEnvironmentSetupProgressKey
      : typeof request.backend === "string" && typeof request.sourceThreadId === "string"
        ? `fork:${request.backend}:${request.sourceThreadId}` : undefined;
    return key ? { directoryKey: key } : undefined;
  }
  return undefined;
}

export function setupProgressMatchesDemand(
  demand: FederationSetupProgressDemand,
  event: CodexEnvironmentSetupProgressEvent,
): boolean {
  return Boolean(event && typeof event === "object" && typeof event.directoryKey === "string"
    && event.directoryKey === demand.directoryKey && event.operationId === demand.operationId
    && typeof event.environmentId === "string" && typeof event.environmentName === "string"
    && typeof event.command === "string" && Number.isFinite(event.at)
    && ["started", "stdout", "stderr", "completed", "failed"].includes(event.phase)
    && (event.cwd === undefined || typeof event.cwd === "string")
    && (event.chunk === undefined || typeof event.chunk === "string")
    && (event.output === undefined || typeof event.output === "string")
    && (event.error === undefined || typeof event.error === "string")
    && (event.exitCode === undefined || Number.isFinite(event.exitCode))
    && (event.durationMs === undefined || Number.isFinite(event.durationMs))
    && (event.startedAt === undefined || Number.isFinite(event.startedAt))
    && (event.sequence === undefined || Number.isSafeInteger(event.sequence)));
}
