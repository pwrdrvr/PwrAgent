import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { FederationPeerSummary, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { LegacyDirectoryReceiver, directoryDelta, directoryPage, legacyDirectory } from "../federation/legacy-directory";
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
    configuredGatewayInstanceId: () => undefined, celestialIconFor: () => undefined,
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
  runtime.broadcastPeerDirectory();
  vi.advanceTimersByTime(200);
  function measure(burst: number, change: "label" | "support" | "noop") {
    visits = pages = bytes = frames.length = applied.length = 0;
    for (let i = 0; i < burst; i++) {
      if (change === "label") rows[0] = { ...rows[0], label: "renamed" + i };
      if (change === "support") rows[0] = { ...rows[0], resourceCheckoutProtocol: 2 };
      runtime.broadcastPeerDirectory();
    }
    const early = pages + frames.length;
    vi.advanceTimersByTime(100);
    return { count, size, burst, change, visits, early, pages, frames: frames.length, encodes: new Set(frames).size,
      bytes, applies: applied.length, backlog: vi.getTimerCount() };
  }
  return { measure, frames, applied };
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
