import { Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import type { FrameObserver, Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";

type Carrier = "pwf3_ws" | "pwf3_lite" | "legacy";
type Route = "direct" | "routed";
type Fallback = "unavailable" | "upgrade_required" | "closed";
const known = new Set([
  "federation.envelope", "backend.readThread", "blob_chunk", "collection.read", "collection.subscribe",
  "resource.prepare", "resource.open", "resource.status", "resource.commit", "resource.abort",
  "domain.read", "command.dispatch", "command.receipt", "events.subscribe", "thread.subscribe",
  "relay.tcp", "relay.pty", "lane4", "lane5", "rpc", "thread.readPage",
  "backend.searchNavigationThreads", "backend.listThreads", "backend.startThread", "backend.renameThread",
  "navigation.read", "navigation/invalidated", "response", "error",
]);

// Independent bounded dimensions. Never retain caller strings, identifiers, frames or errors.
function counters() {
  return {
    selections: new Map<string, number>(), emissions: new Map<string, number>(),
    innerMethods: new Map<string, number>(), profiles: new Map<string, number>(),
    fallbacks: new Map<string, number>(), outcomes: new Map<string, number>(),
    sentBytes: new Map<string, number>(), receivedBytes: new Map<string, number>(),
  };
}
let counts = counters();

function add(map: Map<string, number>, key: string, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

function label(method: string) {
  return known.has(method) ? method : "other";
}

export function snapshotPwf3Telemetry() {
  const entries = Object.entries(counts).map(([name, map]) => [name, Object.fromEntries(map)]);
  return Object.fromEntries(entries) as Record<keyof typeof counts, Record<string, number>>;
}

export function resetPwf3Telemetry() {
  counts = counters();
}

export function selectPwf3Method(method: string, route: Route, carrier: Carrier, fallback?: Fallback) {
  add(counts.selections, [carrier, route, label(method)].join("/"));
  if (fallback) add(counts.fallbacks, fallback);
}

export function recordEnvelopeMethod(session: Session, envelope: FederationProtocolEnvelope,
  direction: "sent" | "received", localInstanceId?: string) {
  // At the first relay the source still matches the peer and hopCount is zero.
  const destination = direction === "sent" ? session.peer : localInstanceId;
  const routed = !!envelope.hopCount
    || (destination !== undefined && envelope.targetInstanceId !== undefined && envelope.targetInstanceId !== destination)
    || (direction === "received" && envelope.sourceInstanceId !== session.peer);
  // The bulk lane also carries native resources. Only EnvelopeLink knows
  // that a completed transfer contained a serialized legacy chunk.
  if (direction === "sent" && envelope.kind === "blob_chunk") add(counts.emissions, "blob_chunk");
  const inner = "method" in envelope ? envelope.method : envelope.kind;
  add(counts.innerMethods, [direction, routed ? "routed" : "direct", label(inner)].join("/"));
}

// Encoded frame sizes include the header and any compression, before sealing.
// Application error notifications never pass through the transport decoder.
const observer: FrameObserver = {
  selected(method, routed) {
    // EnvelopeLink knows the end-to-end route for these two methods.
    if (method !== "federation.envelope" && method !== "backend.readThread") {
      selectPwf3Method(method, routed || method.startsWith("relay.") ? "routed" : "direct", "pwf3_ws");
    }
  },
  sent(lane, frameType, size, method) {
    if (lane !== 2 && lane !== 4 && lane !== 5) return;
    const name = lane === 4 ? "lane4" : lane === 5 ? "lane5" : label(method ?? "rpc");
    add(counts.sentBytes, name, size);
    if (lane === 4 || frameType === 1) add(counts.emissions, name);
  },
  received(lane, frameType, size, error) {
    if (lane !== 2 && lane !== 4 && lane !== 5) return;
    add(counts.receivedBytes, lane === 4 ? "lane4" : lane === 5 ? "lane5" : "rpc", size);
    if (error !== undefined) add(counts.outcomes, String(error));
    else if (lane === 2 && frameType === 2) add(counts.outcomes, "ok");
  },
};

export function observePwf3Session(session: Session, extraObserver?: FrameObserver) {
  for (const id of Object.values(Pwf3ProfileId)) {
    const version = session.profiles?.get(id);
    if (version) add(counts.profiles, id + "/" + (version === 1 ? "1" : "other"));
  }
  if (!extraObserver) {
    session.observeFrames?.(observer);
    return;
  }
  session.observeFrames?.({
    selected(method, routed) {
      observer.selected(method, routed);
      extraObserver.selected(method, routed);
    },
    sent(lane, frameType, size, method, meta) {
      observer.sent(lane, frameType, size, method, meta);
      extraObserver.sent(lane, frameType, size, method, meta);
    },
    received(lane, frameType, size, error, meta) {
      observer.received(lane, frameType, size, error, meta);
      extraObserver.received(lane, frameType, size, error, meta);
    },
  });
}
