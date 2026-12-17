import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { PWF3_HEADER_BYTES, WireErrorCode, wireRetryable } from "@pwragent/shared/contracts/pwf3";

type Carrier = "pwf3_ws" | "pwf3_lite" | "legacy";
type Route = "direct" | "routed";
type Fallback = "unavailable" | "upgrade_required" | "closed";
const known = new Set([
  "federation.envelope", "backend.readThread", "blob_chunk", "collection.read", "collection.subscribe",
  "relay.collection.read", "relay.tcp", "relay.pty", "lane4", "lane5", "rpc", "thread.readPage",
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
  const inner = "method" in envelope ? envelope.method : envelope.kind;
  add(counts.innerMethods, [direction, routed ? "routed" : "direct", label(inner)].join("/"));
}

// Measure application frames before compression, record sealing and WebSocket framing.
// Count only serialized requests as emissions. An RPC acknowledgement is not a new call.
export function recordPwf3Frame(frame: Pwf3Frame, direction: "sent" | "received", method?: string) {
  const { lane, frameType, payload } = frame;
  if (lane !== 2 && lane !== 4 && lane !== 5) return;
  const name = lane === 4 ? "lane4" : lane === 5 ? "blob_chunk" : label(method ?? "rpc");
  const size = PWF3_HEADER_BYTES + (frame.route?.byteLength ?? 0) + payload.byteLength;
  add(direction === "sent" ? counts.sentBytes : counts.receivedBytes, name, size);
  if (direction === "sent" && (lane === 4 || (lane === 5 && frameType === 1) || (lane === 2 && frameType === 1))) {
    add(counts.emissions, name);
  }
  if (direction !== "received") return;
  if (lane === 2 && frameType === 3) {
    const error = decodeWireError(payload);
    const code = error.ok ? error.value.code : WireErrorCode.ERR_PROTOCOL_VIOLATION;
    add(counts.outcomes, Object.hasOwn(wireRetryable, code) ? String(code) : "other");
  } else if (lane === 2 && frameType === 2) add(counts.outcomes, "ok");
}

// Session.request synchronously hands the encoded RPC to send. Observe that handoff
// without re-encoding params or decoding envelopes. Keep the original session identity
// for the relay and policy maps, and restore its methods on disconnect.
export function observePwf3Session(session: Session) {
  for (let id = 1; id <= 6; id++) {
    const version = session.profiles?.get(id);
    if (version) add(counts.profiles, id + "/" + (version === 1 ? "1" : "other"));
  }
  const request = session.request?.bind(session);
  const send = session.send?.bind(session);
  const sendStream = session.sendStream?.bind(session);
  let current: string | undefined;
  session.request = function(id, method, remaining, params, signal) {
    const prior = current;
    current = label(method);
    if (method !== "federation.envelope" && method !== "backend.readThread") {
      selectPwf3Method(method, method.startsWith("relay.") ? "routed" : "direct", "pwf3_ws");
    }
    try {
      return request(id, method, remaining, params, signal);
    } finally {
      current = prior;
    }
  };
  session.send = function(frame, collection) {
    send(frame, collection);
    if (!session.signal.aborted) recordPwf3Frame(frame, "sent", frame.frameType === 1 ? current : undefined);
  };
  session.sendStream = async function(frame) {
    await sendStream(frame);
    recordPwf3Frame(frame, "sent");
  };
  session.signal.addEventListener("abort", () => {
    session.request = request;
    session.send = send;
    session.sendStream = sendStream;
  }, { once: true });
}
