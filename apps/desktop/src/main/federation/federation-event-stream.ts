import {
  mainBoundaryTripwire,
  type BoundaryTripwireRegistry,
} from "@pwragent/shared/boundary-tripwire";
import { PlanStepStream, type PlanStreamFrame } from "@pwragent/shared/plan-step-stream";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";

export const FEDERATION_EVENT_STREAM_METHOD = "backend.eventStream";

export type FederationEventStreamCursor = { epoch: string; sequence: number };
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Change =
  | { path: string[]; value: Json }
  | { path: string[]; remove: true }
  | { path: string[]; start: number; deleteCount: number; items: Json[] };

export type FederationStreamPayload = PlanStreamFrame & {
  /** The owner has already applied its streaming deadline and lifecycle barriers. */
  ownerFlushed?: true;
  stream?: FederationEventStreamCursor;
  accountingPatch?: { baseSequence: number; changes: Change[] };
};

export type AgentEventFederationPolicy =
  | "core"
  | "federated"
  | "local_only"
  | "viewer_attached";

/**
 * Exhaustive Federation transport policy for every `AgentEvent` field.
 * Adding a field to `AgentEvent` fails typecheck until it is classified here,
 * and `pickFederatedAgentEventFields` derives both its return type and runtime
 * key list directly from this table.
 */
export const AGENT_EVENT_FEDERATION_POLICY = {
  backend: "core",
  notification: "core",
  relatedReviewTurnId: "federated",
  navigationDirectoryScope: "federated",
  errorNoticeContext: "federated",
  usagePricingAt: "federated",
  rendererImageParts: "federated",
  navigationPullRequestKeyAliases: "local_only",
  federationLocalOnly: "local_only",
  federationTarget: "viewer_attached",
  rendererActivityEntry: "viewer_attached",
} as const satisfies Record<keyof AgentEvent, AgentEventFederationPolicy>;

export type FederatedAgentEventKey = {
  [K in keyof typeof AGENT_EVENT_FEDERATION_POLICY]: (typeof AGENT_EVENT_FEDERATION_POLICY)[K] extends "federated"
    ? K
    : never;
}[keyof typeof AGENT_EVENT_FEDERATION_POLICY];

const FEDERATED_AGENT_EVENT_KEYS = (
  Object.keys(AGENT_EVENT_FEDERATION_POLICY) as Array<keyof AgentEvent>
).filter(
  (key): key is FederatedAgentEventKey =>
    AGENT_EVENT_FEDERATION_POLICY[key] === "federated",
);

const FEDERATION_STREAM_FRAME_KEYS = {
  ownerFlushed: true,
  stream: true,
  accountingPatch: true,
  planRevision: true,
  planSplice: true,
} as const satisfies Record<Exclude<keyof FederationStreamPayload, keyof AgentEvent>, true>;

const KNOWN_FEDERATED_EVENT_AND_FRAME_KEYS = new Set<string>([
  ...Object.keys(AGENT_EVENT_FEDERATION_POLICY),
  ...Object.keys(FEDERATION_STREAM_FRAME_KEYS),
]);

/**
 * Flags runtime keys on an `AgentEvent` or `FederationStreamPayload` that are
 * absent from `AGENT_EVENT_FEDERATION_POLICY` (e.g. dynamic casts or peer
 * schema skew) without allocating on the happy path.
 */
export function observeFederatedAgentEventKeys(
  event: Partial<AgentEvent> & Record<string, unknown>,
  registry: BoundaryTripwireRegistry = mainBoundaryTripwire,
): void {
  for (const key in event) {
    if (!Object.hasOwn(event, key) || event[key] === undefined) continue;
    if (!KNOWN_FEDERATED_EVENT_AND_FRAME_KEYS.has(key)) {
      registry.record({
        kind: "federated-agent-event-key-drift",
        surface: "main",
        reason: "unclassified-event-key",
        detailCode: key,
      });
    }
  }
}

/** Copies every owner-authored metadata field allowed across Federation hops. */
export function pickFederatedAgentEventFields(
  event: Partial<AgentEvent>,
): Pick<AgentEvent, FederatedAgentEventKey> {
  observeFederatedAgentEventKeys(event as Partial<AgentEvent> & Record<string, unknown>);
  const picked: Pick<AgentEvent, FederatedAgentEventKey> = {};
  for (const key of FEDERATED_AGENT_EVENT_KEYS) {
    const value = event[key];
    if (value === undefined) continue;
    if (key === "relatedReviewTurnId" && !value) continue;
    (picked as Record<string, unknown>)[key] = value;
  }
  return picked;
}

function equal(left: Json, right: Json): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// Preserve stable records when an updated invocation moves in a sorted history.
// Positional comparison turns a one-record rotation into a whole-array patch.
function keyedArrayChanges(previous: Json[], next: Json[], path: string[]): Change[] | undefined {
  const field = ["invocationId", "monitorId", "observationId", "objectId", "usageLineId", "compactionId", "alertId", "id", "itemId", "key"].find((key) =>
    [previous, next].every((values) => {
      const keys = values.map((value) => value && typeof value === "object" && !Array.isArray(value) ? value[key] : undefined);
      return keys.every((value) => typeof value === "string") && new Set(keys).size === keys.length;
    }));
  if (!field) return undefined;
  const key = (value: Json) => (value as Record<string, Json>)[field] as string;
  const positions = new Map(previous.map((value, index) => [key(value), index]));
  // Longest increasing subsequence identifies records that can stay in place.
  const tails: number[] = [];
  const links = new Map<number, number>();
  next.forEach((value, index) => {
    const position = positions.get(key(value));
    if (position === undefined) return;
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (positions.get(key(next[tails[middle]!]!))! < position) low = middle + 1;
      else high = middle;
    }
    if (low) links.set(index, tails[low - 1]!);
    tails[low] = index;
  });
  const anchors: number[] = [];
  for (let index = tails.at(-1); index !== undefined; index = links.get(index)) anchors.push(index);
  anchors.reverse();
  anchors.push(next.length);
  const changes: Change[] = [];
  let previousStart = 0;
  let nextStart = 0;
  for (const nextIndex of anchors) {
    const previousIndex = nextIndex === next.length ? previous.length : positions.get(key(next[nextIndex]!))!;
    if (previousIndex !== previousStart || nextIndex !== nextStart) {
      changes.push({ path, start: nextStart, deleteCount: previousIndex - previousStart, items: next.slice(nextStart, nextIndex) });
    }
    if (nextIndex < next.length) changes.push(...changesBetween(previous[previousIndex]!, next[nextIndex]!, [...path, String(nextIndex)]));
    previousStart = previousIndex + 1;
    nextStart = nextIndex + 1;
  }
  return changes;
}

function changesBetween(previous: Json, next: Json, path: string[] = []): Change[] {
  if (equal(previous, next)) return [];
  if (Array.isArray(previous) && Array.isArray(next)) {
    let start = 0;
    while (start < Math.min(previous.length, next.length) && equal(previous[start]!, next[start]!)) start += 1;
    let tail = 0;
    while (tail < Math.min(previous.length, next.length) - start
      && equal(previous[previous.length - tail - 1]!, next[next.length - tail - 1]!)) tail += 1;
    const splice: Change[] = [{ path, start, deleteCount: previous.length - start - tail, items: next.slice(start, next.length - tail) }];
    // A new invocation and a counter update can occur together. A single
    // middle splice would resend everything between those two changes.
    const overlap = Math.min(previous.length, next.length);
    const indexed: Change[] = [
      ...next.slice(0, overlap).flatMap((value, index) => changesBetween(previous[index]!, value, [...path, String(index)])),
      { path, start: overlap, deleteCount: previous.length - overlap, items: next.slice(overlap) },
    ];
    const keyed = keyedArrayChanges(previous, next, path);
    return [indexed, splice, ...(keyed ? [keyed] : [])].reduce((best, candidate) =>
      JSON.stringify(candidate).length < JSON.stringify(best).length ? candidate : best);
  }
  if (previous !== null && next !== null && typeof previous === "object" && typeof next === "object"
    && !Array.isArray(previous) && !Array.isArray(next)) {
    return [
      ...Object.keys(previous).filter((key) => !Object.hasOwn(next, key)).map((key): Change => ({ path: [...path, key], remove: true })),
      ...Object.entries(next).flatMap(([key, value]) => Object.hasOwn(previous, key)
        ? changesBetween(previous[key]!, value, [...path, key])
        : [{ path: [...path, key], value }]),
    ];
  }
  return [{ path, value: next }];
}

function applyChanges(previous: Json, changes: Change[]): Json {
  let result = structuredClone(previous);
  for (const change of changes) {
    if (!Array.isArray(change.path)
      || change.path.some((key) => typeof key !== "string" || ["__proto__", "prototype", "constructor"].includes(key))) {
      throw new Error("Invalid accounting patch path.");
    }
    let target = result;
    const parents = "start" in change ? change.path : change.path.slice(0, -1);
    for (const key of parents) {
      if (target === null || typeof target !== "object" || !Object.hasOwn(target, key)) throw new Error("Missing accounting patch path.");
      target = (target as Record<string, Json>)[key]!;
    }
    if ("start" in change) {
      if (!Array.isArray(target) || !Number.isSafeInteger(change.start) || !Number.isSafeInteger(change.deleteCount)
        || change.start < 0 || change.deleteCount < 0 || change.start + change.deleteCount > target.length
        || !Array.isArray(change.items)) throw new Error("Invalid accounting array patch.");
      target.splice(change.start, change.deleteCount, ...change.items);
    } else if (change.path.length === 0 && "value" in change) {
      result = change.value;
    } else {
      if (target === null || typeof target !== "object") throw new Error("Invalid accounting object patch.");
      const key = change.path.at(-1)!;
      if ("remove" in change) delete (target as Record<string, Json>)[key];
      else (target as Record<string, Json>)[key] = change.value;
    }
  }
  return result;
}

/** One connection/subscription lifetime. No disk writes or transcript retention.
 * Bounds apply on both ends; a missing baseline asks for a fresh subscription.
 */
export class FederationAccountingStream {
  private readonly plans = new PlanStepStream();
  private readonly baselines = new Map<string, { params: Json; sequence: number; bytes: number }>();
  private bytes = 0;

  constructor(private readonly maxBytes = 4 * 1024 * 1024, private readonly maxEntries = 32) {}

  private key(event: AgentEvent): string | undefined {
    // An invalidation without a collection does not replace that collection.
    // Patches omit the collection too, so identify those by their patch field.
    if (event.notification.method === "thread/subAgents/updated"
      && !("subAgents" in event.notification.params)
      && !("accountingPatch" in event)) return undefined;
    return event.notification.method === "thread/pricing/updated" || event.notification.method === "thread/toolAccounting/updated"
      || event.notification.method === "thread/subAgents/updated"
      ? JSON.stringify([event.backend, event.notification.params.threadId, event.notification.method]) : undefined;
  }

  private retain(key: string, params: Json, sequence: number): void {
    this.bytes -= this.baselines.get(key)?.bytes ?? 0;
    this.baselines.delete(key);
    const serialized = JSON.stringify(params);
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > this.maxBytes) return;
    while (this.baselines.size && (this.bytes + bytes > this.maxBytes || this.baselines.size >= this.maxEntries)) {
      const oldest = this.baselines.keys().next().value!;
      this.bytes -= this.baselines.get(oldest)!.bytes;
      this.baselines.delete(oldest);
    }
    this.baselines.set(key, { params: JSON.parse(serialized) as Json, sequence, bytes });
    this.bytes += bytes;
  }

  encode(event: AgentEvent, stream: FederationEventStreamCursor, planStepChanges = false): FederationStreamPayload {
    const full = { ...(planStepChanges ? this.plans.encode(event) : event), stream };
    const key = this.key(event);
    if (!key) return full;
    const next = JSON.parse(JSON.stringify(event.notification.params)) as Json;
    const previous = this.baselines.get(key);
    const patch = previous ? {
      ...full,
      notification: { method: event.notification.method, params: { threadId: (event.notification.params as Record<string, unknown>).threadId } },
      accountingPatch: { baseSequence: previous.sequence, changes: changesBetween(previous.params, next) },
    } as FederationStreamPayload : undefined;
    this.retain(key, next, stream.sequence);
    return patch && Buffer.byteLength(JSON.stringify(patch)) < Buffer.byteLength(JSON.stringify(full)) ? patch : full;
  }

  decode(event: FederationStreamPayload): AgentEvent | undefined {
    const key = this.key(event);
    if (event.accountingPatch && (!key || !event.stream)) return undefined;
    if ((event.planRevision !== undefined || event.planSplice !== undefined) && (event.accountingPatch || !event.stream)) return undefined;
    const decoded = this.plans.decode(event);
    if (!decoded) return undefined;
    let params = decoded.notification.params as unknown as Json;
    if (event.accountingPatch) {
      const previous = this.baselines.get(key!);
      if (!previous || previous.sequence !== event.accountingPatch.baseSequence) return undefined;
      try {
        params = applyChanges(previous.params, event.accountingPatch.changes);
        if (params === null || typeof params !== "object" || Array.isArray(params)
          || params.threadId !== (event.notification.params as Record<string, unknown>).threadId) return undefined;
      } catch {
        return undefined;
      }
    }
    if (key && event.stream) this.retain(key, params, event.stream.sequence);
    return {
      backend: event.backend,
      notification: { method: event.notification.method, params },
      ...pickFederatedAgentEventFields(event),
    } as AgentEvent;
  }
}
