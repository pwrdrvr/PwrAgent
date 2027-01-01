import { Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import type { FrameObserver, Session } from "@pwragent/federation/pwf3-transport/session";

type Carrier = "pwf3_ws" | "pwf3_quic" | "legacy";
type Route = "direct" | "routed";
type Fallback = "unavailable" | "upgrade_required" | "closed";
const known = new Set([
  "collection.read", "collection.subscribe", "thread.describe",
  "resource.prepare", "resource.open", "resource.status", "resource.commit", "resource.abort",
  "domain.read", "command.dispatch", "command.receipt", "events.subscribe", "thread.subscribe",
  "relay.tcp", "relay.pty", "lane4", "lane5", "rpc", "thread.history", "thread.window",
  "search.content", "search.threads", "navigation.read", "navigation/invalidated", "response", "error",
]);

// Independent bounded dimensions. Never retain caller strings, identifiers, frames or errors.
function counters() {
  return {
    history: new Map<string, number>(),
    historyTiming: new Map<string, number>(),
    selections: new Map<string, number>(),
    emissions: new Map<string, number>(),
    profiles: new Map<string, number>(),
    fallbacks: new Map<string, number>(),
    outcomes: new Map<string, number>(),
    sentBytes: new Map<string, number>(),
    receivedBytes: new Map<string, number>(),
  };
}
let counts = counters();

function add(map: Map<string, number>, key: string, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount);
}

// Count intent, work and output separately. Never use a peer, request value,
// provider string, cursor or exception as a dimension.
type HistoryCounter =
  | `${"head" | "earlier" | "gap"}.${"pages" | "textBytes" | "entryBytes"}`
  | `window.${"latest" | "earlier" | "point" | "unchanged" | "delta" | "replace" | "kept" | "items" | "replay" | "indexed" | "cut"}`
  | `tooLarge.${"provider" | "raw" | "header" | "record" | "index" | "page" | "gap" | "viewer" | "media" | "response"}`
  | "provider.calls" | "provider.rows" | "capture.live" | "capture.cached" | "capture.busy"
  | "viewer.latest" | "viewer.earlier" | "viewer.cold" | "viewer.warm" | "viewer.joined" | "viewer.screen" | "viewer.extend"
  | "viewer.install" | "viewer.reset" | "viewer.legacyReset"
  | "viewer.reconnect" | "viewer.retry" | "viewer.deadline" | "viewer.disconnect";

export function countHistory(metric: HistoryCounter, amount = 1) {
  if (amount > 0) add(counts.history, metric, amount);
}

// Time physical work at its source. In particular a caller can stop waiting
// before the provider settles. Keep the original promise and telemetry epoch.
export function timeHistory<T>(stage: "capture" | "snapshot" | "window" | "tail", start: () => Promise<T>): Promise<T> {
  const map = counts.historyTiming;
  add(map, stage + ".started");
  const since = performance.now();
  const finish = () => {
    const us = Math.max(0, Math.round((performance.now() - since) * 1000));
    add(map, stage + ".finished");
    add(map, stage + ".totalUs", us);
    const key = stage + ".maxUs";
    map.set(key, Math.max(map.get(key) ?? 0, us));
  };
  try {
    const task = start();
    void task.then(finish, finish);
    return task;
  } catch (error) {
    finish();
    throw error;
  }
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

export function carrierLabel(session: Session): Carrier {
  return session.carrier === "quic" ? "pwf3_quic" : "pwf3_ws";
}

// Encoded frame sizes include the header and any compression, before sealing.
// Application error notifications never pass through the transport decoder.
const observerFor = (carrier: Carrier): FrameObserver => ({
  selected(method, routed) {
    selectPwf3Method(method, routed || method.startsWith("relay.") ? "routed" : "direct", carrier);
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
});

export function observePwf3Session(session: Session, extraObserver?: FrameObserver) {
  for (const id of Object.values(Pwf3ProfileId)) {
    const version = session.profiles?.get(id);
    if (version) add(counts.profiles, id + "/" + (version === 1 ? "1" : "other"));
  }
  const observer = observerFor(carrierLabel(session));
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
