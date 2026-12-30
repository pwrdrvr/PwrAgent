import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { FederationPeerSummary, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { Pwf3CoreFeature, Pwf3PeerRole } from "@pwragent/shared/contracts/pwf3";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { LegacyDirectoryReceiver, LegacyDirectoryReceivers, directoryDelta, directoryPage, legacyDirectory } from "../federation/legacy-directory";
import { FederationRouter } from "../federation/federation-router";
import * as appState from "../state/app-state";
import { desktopFederationState } from "../storage/desktop-federation-storage";

function directory(count: number, size = count) {
  vi.useFakeTimers();
  const initialized = vi.spyOn(appState, "isAppStateInitialized").mockReturnValue(true);
  const profile = vi.spyOn(desktopFederationState, "read").mockReturnValue(undefined);
  const originRoot = mkdtempSync(join(tmpdir(), "owner-directory-"));
  const carrier = {} as CarrierConfig;
  const router = new FederationRouter({ localInstanceId: "gateway" });
  const rows: FederationPeerSummary[] = Array.from({ length: size }, (_, i) => ({
    id: "peer" + i, label: "Peer " + i, role: "client", status: "connected", capabilities: ["thread_navigation"],
  }));
  let visits = 0;
  let pages = 0;
  let bytes = 0;
  const frames: Uint8Array[] = [];
  const applied: string[] = [];
  const app = bindApplication(new ProductionPolicy(), carrier, {
    originRoot, full: () => true, capabilities: () => ["thread_navigation"], resourceCheckoutProtocol: () => undefined,
    directory: (peer: string) => runtime.buildPeerDirectory(peer),
  } as unknown as Parameters<typeof bindApplication>[2]);
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    stopping: false, localInstanceId: "gateway", router, application: app,
    readRuntimeConfig: () => ({}), receiverPermissions: () => undefined,
    celestialIconFor: () => undefined,
    visiblePeers: () => new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) visits++;
        return Reflect.get(target, key, receiver);
      },
    }),
  }) as unknown as {
    broadcastPeerDirectory(): void;
    buildPeerDirectory(peer: string): FederationPeerSummary[];
  };
  onTestFinished(() => {
    app.dispose();
    initialized.mockRestore();
    profile.mockRestore();
    vi.useRealTimers();
    rmSync(originRoot, { recursive: true, force: true });
  });
  for (let i = 0; i < count; i++) {
    const peer = "viewer" + i;
    const controller = new AbortController();
    carrier.adaptClient!({
      peer, sessionBindingId: Buffer.alloc(32), signal: controller.signal,
      retireDirectStream() {}, features: 264n, receiveScopes: 1n, peerReceiveScopes: 1n,
      streamSignal: () => controller.signal, profiles: new Map([[1, 2]]), close: () => controller.abort(),
      sendPeerDirDelta(payload: Uint8Array) {
        frames.push(payload);
        bytes += payload.length;
        for (const row of readDelta(payload).upserts) applied.push(peer + "/" + row.peerId);
      },
    } as unknown as Session, { onEnvelope() {} });
    router.registerConnection({ peerId: peer, wireVersion: 3, capabilities: ["thread_navigation"], peerDirectoryPaging: true,
      sendEnvelope(envelope) { pages++; bytes += Buffer.byteLength(JSON.stringify(envelope)); } });
  }
  profile.mockClear();
  runtime.broadcastPeerDirectory();
  vi.advanceTimersByTime(200);
  const gatewayReads = profile.mock.calls.filter(([key]) => key === "gatewayInstanceId").length;
  function measure(burst: number, change: "label" | "support" | "noop") {
    visits = pages = bytes = frames.length = applied.length = 0;
    for (let i = 0; i < burst; i++) {
      if (change === "label") rows[0] = { ...rows[0], label: "renamed" + i };
      if (change === "support") rows[0] = { ...rows[0], resourceCheckoutProtocol: 2 };
      runtime.broadcastPeerDirectory();
    }
    vi.advanceTimersByTime(99);
    const early = pages + frames.length;
    vi.advanceTimersByTime(1);
    return { count, size, burst, change, visits, early, pages, frames: frames.length, encodes: new Set(frames).size,
      bytes, applies: applied.length, backlog: vi.getTimerCount() };
  }
  return { measure, frames, applied, gatewayReads };
}

it("coalesces before inventory traversal and emits only one publication per interested viewer", () => {
  const { measure, applied } = directory(4);
  const result = measure(8, "label");
  expect(result).toMatchObject({ early: 0, pages: 0, frames: 4, encodes: 1, backlog: 0 });
  expect(result.visits).toBeLessThanOrEqual(4);
  expect(new Set(applied).size).toBe(4);
  expect(measure(8, "noop")).toMatchObject({ pages: 0, frames: 0, bytes: 0 });
});

it("propagates a capability change without a label or connection change", () => {
  const { measure } = directory(1);
  expect(measure(1, "support")).toMatchObject({ pages: 0, frames: 1, applies: 1 });
});

it.each([true, false])("uses exactly one ordered legacy representation (delta %s)", peerDirectoryDelta => {
  const frames: Extract<FederationProtocolEnvelope, { kind: "notification" }>[] = [];
  const connection = {
    peerId: "viewer", peerDirectoryPaging: true, peerDirectoryDelta, capabilities: [],
    sendEnvelope(envelope: FederationProtocolEnvelope) {
      if (envelope.kind !== "notification") throw new Error("Expected directory notification");
      frames.push(envelope);
    },
    disconnectSlowReader: vi.fn(),
  };
  const engine = legacyDirectory("gateway", connection);
  const receiver = new LegacyDirectoryReceiver();
  const row = (id: string, label = id) => ({
    peer: { id, label, role: "client" as const, status: "connected" as const, capabilities: [] },
    profiles: new Map<number, number>(), features: 0n,
  });
  const initial = [row("a"), row("b"), row("c")];
  const next = [row("a", "changed"), initial[1]];
  engine.publish({ initial: true, upserts: initial, removes: [] }, () => initial.values());
  engine.publish({ initial: false, upserts: [next[0]], removes: ["c"] }, () => next.values());
  expect(frames.map(frame => frame.method)).toEqual([directoryPage, peerDirectoryDelta ? directoryDelta : directoryPage]);
  expect(receiver.receive(frames[0], connection)).toEqual({ peers: initial.map(item => item.peer) });
  expect(receiver.receive(frames[1], connection)).toEqual(peerDirectoryDelta
    ? { peers: [next[0].peer], removes: ["c"] } : { peers: next.map(item => item.peer) });
  expect(receiver.receive(frames[1], connection)).toBeUndefined();
  expect(connection.disconnectSlowReader).not.toHaveBeenCalled();
  if (peerDirectoryDelta) {
    const params = { ...frames[1].params as object, base: 2, seq: 3 };
    expect(receiver.receive({ ...frames[1], params }, connection)).toBeUndefined();
    expect(connection.disconnectSlowReader).toHaveBeenCalledOnce();
  }
});

it("reads gateway metadata once for a whole initial visibility projection", () => {
  expect(directory(4, 8).gatewayReads).toBeLessThanOrEqual(1);
});

function viewer() {
  const router = new FederationRouter({ localInstanceId: "viewer_one" });
  router.registerConnection({
    peerId: "gateway_one", wireVersion: 3, peerDirectoryPaging: true, peerDirectoryDelta: true,
    capabilities: ["gateway_relay"], sendEnvelope() {},
  });
  const runtime = Object.assign(new DesktopFederationRuntime(), {
    router, localInstanceId: "viewer_one", gatewayInstanceId: "gateway_one",
    store: () => ({ getPeer: () => undefined, listPeers: () => [] }),
  }) as unknown as {
    connectBridge: DesktopFederationRuntime["connectBridge"];
    reconcileRemotePeerDirectory(options: { changedIds: Set<string>; disconnectReason: string }): void;
    retireDirectoryBinding(id: string): void;
    retireRelayedRoute(id: string): void;
    disconnectRelayedPeer(peer: string): void;
    pendingTerminalRecovery: Map<string, unknown>;
    publishRemotePtyStreamEvent(envelope: FederationProtocolEnvelope, source: string): void;
    applyPeerDirectory(envelope: FederationProtocolEnvelope, source?: string): void;
    remotePeerDirectoriesBySource: Map<string, unknown>;
  };
  const header = { kind: "notification" as const, protocolVersion: 1 as const, sourceInstanceId: "gateway_one",
    targetInstanceId: "viewer_one", createdAt: 1, id: "event" };
  return { router, runtime, header };
}

it("retires a phone reader and pending probe even when the preferred desktop route wins throughout", async () => {
  const { router, runtime } = viewer();
  router.registerConnection({ peerId: "gateway_two", wireVersion: 3, peerDirectoryPaging: true,
    peerDirectoryDelta: true, capabilities: ["gateway_relay"], sendEnvelope() {} });
  const bridge = runtime.connectBridge;
  const entries = runtime.remotePeerDirectoriesBySource;
  const row = { id: "owner_one", label: "Owner", role: "client", status: "connected", capabilities: [] };
  const change = (other: boolean) => {
    if (other) entries.set("gateway_two", new Map([[row.id, row]]));
    else entries.delete("gateway_two");
    runtime.reconcileRemotePeerDirectory({ changedIds: new Set([row.id]), disconnectReason: "test" });
  };
  entries.set("gateway_one", new Map([[row.id, row]]));
  change(false);
  const session = (peer: string) => ({
    peer, localId: "viewer_one", authenticatedConnectIngress: peer.startsWith("device-"),
    receiveScopes: 7n, peerReceiveScopes: 7n, role: Pwf3PeerRole.dual, peerRole: Pwf3PeerRole.dual,
    profiles: new Map([[1, 5], [13, 23]]), features: Pwf3CoreFeature.CORE_NATIVE,
    refresh() {}, onConnectNarrowed() {}, signal: new AbortController().signal,
  }) as unknown as Session;
  const phone = session("device-" + "a".repeat(43));
  bridge.phone(phone);
  bridge.setSiblingRoute(() => entries.size === 1
    ? { via: "gateway_one", revision: "same", version: 23, grant: 7 } : undefined);
  bridge.peer(session("gateway_one"), () => 7, async () => { throw Error("Unexpected read"); },
    async () => ({ ok: true, value: tuple(7) }));
  expect(await bridge.discover(phone, row.id)).toBe(true);
  const pending = bridge.discover(phone, row.id);
  change(true);
  change(false);
  expect(await pending).toBe(false);
  expect(bridge.summaryReader(phone, row.id)).toBeUndefined();
  expect(await bridge.discover(phone, row.id)).toBe(true);
});

it("retires a same-hop compatibility binding once when only the owner revision changes", () => {
  const { runtime } = viewer();
  const retire = vi.spyOn(runtime, "retireRelayedRoute");
  const engine = legacyDirectory("gateway_one", {
    peerId: "viewer_one", peerDirectoryPaging: true, peerDirectoryDelta: true, capabilities: [],
    sendEnvelope: envelope => { runtime.applyPeerDirectory(envelope, "gateway_one"); },
  });
  for (const [index, routeRevision] of ["a", "a", "b", "b"].entries()) {
    const rows = [{
      peer: { id: "owner_one", label: "Owner", role: "client" as const, status: "connected" as const, capabilities: [] },
      routeRevision, profiles: new Map<number, number>(), features: 0n,
    }];
    engine.publish({ initial: index === 0, upserts: rows, removes: [] }, () => rows.values());
    expect(retire.mock.calls).toEqual(index < 2 ? [] : [["owner_one"]]);
  }
});

it.each(["expiry", "omission", "withdrawal", "retirement", "replacement"])("drops unconfirmed terminal recovery on %s", reason => {
  vi.useFakeTimers();
  try {
    const { router, runtime, header } = viewer();
    vi.spyOn(router, "authenticatesOrigin").mockReturnValue(true);
    const snapshot = () => runtime.applyPeerDirectory({ ...header, method: directoryPage,
      params: { generation: "initial", index: 0, total: 1, entries: [] } }, "gateway_one");
    if (reason === "withdrawal") snapshot();
    runtime.publishRemotePtyStreamEvent({ ...header, sourceInstanceId: "owner_one", method: "pty.output",
      params: { sessionId: "session", snapshot: true } }, "gateway_one");
    expect(runtime.pendingTerminalRecovery.size).toBe(1);
    if (reason === "expiry") vi.advanceTimersByTime(10_001);
    if (reason === "replacement") runtime.retireDirectoryBinding("gateway_one");
    if (reason === "retirement") runtime.disconnectRelayedPeer("owner_one");
    if (reason === "omission") snapshot();
    if (reason === "withdrawal") runtime.applyPeerDirectory({ ...header, method: directoryDelta,
      params: { epoch: "initial", base: 0, seq: 1, upserts: [], removes: ["owner_one"] } }, "gateway_one");
    expect(runtime.pendingTerminalRecovery.size).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("bounds unfinished legacy snapshots across sources and releases them while idle", () => {
  vi.useFakeTimers();
  try {
    const { runtime, header } = viewer();
    const page = (index: number, sourceInstanceId: string) => runtime.applyPeerDirectory({
      ...header, sourceInstanceId, method: directoryPage, params: { generation: "initial", index, total: 2, entries: [] },
    });
    const sources = ["aaa", "bbb", "ccc", "ddd", "eee"];
    for (const source of sources) page(0, source);
    expect(vi.getTimerCount()).toBe(4);
    page(1, "aaa");
    expect(runtime.remotePeerDirectoriesBySource.has("aaa")).toBe(false);
    page(1, "eee");
    expect(runtime.remotePeerDirectoriesBySource.has("eee")).toBe(true);
    vi.advanceTimersByTime(10_001);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it("retains completed cursors when another source exhausts staging slots", () => {
  vi.useFakeTimers();
  const receivers = new LegacyDirectoryReceivers();
  try {
    const { header, router } = viewer();
    const connection = router.getConnection("gateway_one");
    const page = (source: string, generation: string, total: number) => receivers.receive(source, {
      ...header, sourceInstanceId: source, method: directoryPage, params: { generation, index: 0, total, entries: [] },
    }, connection);
    for (const source of ["aaa", "bbb", "ccc", "ddd", "eee"]) {
      page(source, "complete", 1);
      page(source, "partial", 2);
    }
    vi.advanceTimersByTime(10_001);
    for (const source of ["aaa", "bbb", "ccc", "ddd", "eee"]) {
      expect(receivers.receive(source, { ...header, sourceInstanceId: source, method: directoryDelta,
        params: { epoch: "complete", base: 0, seq: 1, removes: ["old"], upserts: [] },
      }, connection)).toEqual({ peers: [], removes: ["old"] });
    }
  } finally {
    receivers.clear();
    vi.useRealTimers();
  }
});
