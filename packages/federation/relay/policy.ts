import {
  FEDERATION_PROTOCOL_VERSION,
  isFederationInstanceId,
  type FederationCapability,
  type FederationProtocolEnvelope,
  type FederationThreadSelection,
} from "@pwragent/shared/contracts/federation";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  FEDERATION_BACKEND_METHODS as methods,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
} from "../src/federation-backend-methods";

export type Scope = "browse" | "read" | "owner";
export const RELAY_CAPABILITIES = [
  "gateway_relay", "remote_window", "thread_navigation", "thread_detail",
  "event_subscriptions", "member_role_declaration_v1",
] as const satisfies readonly FederationCapability[];

const readMethods = new Map<string, FederationCapability>(([
  methods.getNavigationQueryPage,
  methods.searchNavigationThreads,
  methods.resolveThread,
  methods.readThread,
] as const).map(method => [method, FEDERATION_BACKEND_METHOD_CAPABILITIES[method]]));

export const MAX_FRAME = 512 * 1024;
export const MAX_REQUEST_MS = 30_000;
export const MAX_PENDING = 16;
export const MAX_PEERS = 12;

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function shortString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

export function envelopeFrom(value: unknown): FederationProtocolEnvelope | undefined {
  const message = record(value);
  if (!message || !shortString(message.id, 96)
    || message.protocolVersion !== FEDERATION_PROTOCOL_VERSION
    || !isFederationInstanceId(message.sourceInstanceId)
    || !isFederationInstanceId(message.targetInstanceId)
    || !Number.isSafeInteger(message.createdAt)
    || (message.hopCount !== undefined && message.hopCount !== 0)
    || (message.deadlineAt !== undefined && !Number.isSafeInteger(message.deadlineAt))) return;
  switch (message.kind) {
    case "request":
    case "notification":
      if (!shortString(message.method, 96)) return;
      break;
    case "response":
      if (!shortString(message.requestId, 96)) return;
      break;
    case "error": {
      const error = record(message.error);
      if (!shortString(message.requestId, 96) || !shortString(error?.code, 96)
        || !shortString(error?.message, 1024)) return;
      break;
    }
    default: return;
  }
  return message as FederationProtocolEnvelope;
}

export function requestCapability(method: string): FederationCapability | undefined {
  return readMethods.get(method);
}

export function readParams(method: string, value: unknown): Record<string, unknown> | undefined {
  const input = record(value);
  if (!input) return;
  const { federationTarget: _ignored, ...params } = input;
  if (method !== methods.readThread) return params;
  if (!shortString(params.threadId, 256)
    || (params.before !== undefined && !shortString(params.before, 1024))
    || (params.includeTurns !== undefined && typeof params.includeTurns !== "boolean")
    || (params.includeTurns !== false && params.limit === undefined)
    || (params.limit !== undefined && (!Number.isInteger(params.limit)
      || Number(params.limit) < 0 || Number(params.limit) > 50))) return;
  // A viewer must not cause owner-side enrichment writes or full accounting.
  return { ...params, viewOnly: true, countsAsActivity: false,
    includeAllToolInvocations: false, includeAccounting: false };
}

export function canBrowse(scope: Scope, contained: boolean): boolean {
  return scope !== "owner" && !contained;
}

export function threadSelection(params: Record<string, unknown>): FederationThreadSelection | undefined {
  const byClass = params.eventClassSelections;
  const value = byClass === undefined ? params.threadSelection : record(byClass)?.navigation;
  if (value === undefined) {
    return byClass === undefined ? { kind: "all" } : { kind: "threads", threads: [] };
  }
  const selection = record(value);
  if (selection?.kind === "all") return { kind: "all" };
  if (selection?.kind !== "threads" || !Array.isArray(selection.threads) || selection.threads.length > 16) return;
  const threads: Extract<FederationThreadSelection, { kind: "threads" }>["threads"] = [];
  for (const value of selection.threads) {
    const thread = record(value);
    if (!thread || typeof thread.backend !== "string" || !isAppServerBackendKind(thread.backend)
      || !shortString(thread.threadId, 256)) return;
    threads.push({ backend: thread.backend, threadId: thread.threadId });
  }
  return { kind: "threads", threads };
}

export function matchesNavigationEvent(selection: FederationThreadSelection, value: unknown): boolean {
  const event = record(value);
  const notification = record(event?.notification);
  const params = record(notification?.params);
  if (notification?.method !== "navigation/invalidated" || !params || typeof event?.backend !== "string"
    || !isAppServerBackendKind(event.backend)) return false;
  // The owner uses threadless invalidations for collection changes.
  return selection.kind === "all" || params.threadId === undefined
    || selection.threads.some(thread => thread.backend === event.backend && thread.threadId === params.threadId);
}
