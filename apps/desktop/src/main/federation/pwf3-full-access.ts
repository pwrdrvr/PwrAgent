import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { Dispatch, DomainRead, Lookup } from "@pwragent/shared/contracts/pwf3-registry";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";

/** The first THREADS_CORE version whose owners accept Full Access from a peer. */
export const FULL_ACCESS_THREADS_VERSION = 6;

// Launch drafts and handoffs were published with only Default and Auto. Their
// v6 marker carries Full Access without changing those rows.
export function wireAccess<T extends ThreadExecutionMode | undefined>(mode: T):
  { executionMode: Exclude<T, "full-access"> | "auto"; fullAccess?: true } {
  return mode === "full-access" ? { executionMode: "auto", fullAccess: true }
    : { executionMode: mode as Exclude<T, "full-access"> };
}

export function ownerAccess<T extends { executionMode?: "default" | "auto"; fullAccess?: true }>(row: T):
  Omit<T, "fullAccess" | "executionMode"> & { executionMode?: ThreadExecutionMode } {
  const { fullAccess, executionMode, ...settings } = row;
  const mode = fullAccess ? "full-access" : executionMode;
  return { ...settings, ...(mode && { executionMode: mode }) };
}

/** The access a command asks its owner to run a thread at, wherever the command carries it. */
export function requestedAccess(request: Dispatch | DomainRead | Lookup): string | undefined {
  if (!("typedInput" in request)) return undefined;
  switch (request.tag) {
    case "execution.set":
    case "execution.queue":
      return request.typedInput.mode;
    case "turn.start":
    case "thread.create":
    case "thread.fork":
      return request.typedInput.executionMode;
    case "turn.steer":
      return request.typedInput.followUp?.executionMode;
    case "launchpad.materialize":
      return request.typedInput.launchpad && ownerAccess(request.typedInput.launchpad).executionMode;
    case "handoff.send":
      return request.typedInput.continuation && ownerAccess(request.typedInput.continuation).executionMode;
    case "schedule.upsert":
      return request.typedInput.scheduleWrite?.turn?.executionMode;
    case "environment.continue":
      return request.typedInput.environmentRequest?.fallbackTurn?.executionMode;
    default:
      return undefined;
  }
}

function requestOrigin(request: Dispatch | DomainRead | Lookup): { kind: string; sourceThread?: object; threadTodo?: object } | undefined {
  if (!("typedInput" in request)) return undefined;
  switch (request.tag) {
    case "turn.start":
    case "launchpad.materialize":
      return request.typedInput.messageOrigin;
    case "schedule.upsert": {
      const write = request.typedInput.scheduleWrite;
      if (write?.turn?.messageOrigin) return write.turn.messageOrigin;
      return write?.operation === "create" && write.origin && write.origin !== "desktop" ? { kind: write.origin } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The sending instance checks a thread agent's access ceiling, including
 * project defaults. Keep that attribution on launches, sends and schedules.
 * The owner still checks the target thread on sends and can limit its modes.
 * Namespaced callers (e.g. a phone) cannot request Full Access. Refuse before
 * admission so a denial cannot be recorded as an unknown outcome.
 */
export function allowsRequestedAccess(request: Dispatch | DomainRead | Lookup, callerNamespace: string | undefined,
  ownerModes?: readonly ThreadExecutionMode[]): boolean {
  const mode = requestedAccess(request);
  if (mode === undefined) return true;
  if (!isThreadExecutionMode(mode) || (ownerModes && !ownerModes.includes(mode))) return false;
  if (mode !== "full-access") return true;
  const origin = requestOrigin(request);
  return !callerNamespace && (!origin || !!origin.threadTodo || (origin.kind === "agent" && !!origin.sourceThread));
}
