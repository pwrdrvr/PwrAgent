import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PeerDirectoryPublisher, readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.useRealTimers();
});

function fixture(count = 1, policy = new ProductionPolicy()) {
  vi.useFakeTimers();
  const originRoot = mkdtempSync(join(tmpdir(), "pwf3-application-"));
  const carrier = {} as CarrierConfig;
  cleanup.push(() => rmSync(originRoot, { recursive: true, force: true }));
  const connected = vi.fn();
  const disconnected = vi.fn();
  const app = bindApplication(policy, carrier, {
    connected, disconnected, callbacks: () => ({ onEnvelope: vi.fn() }),
    originRoot, capabilities: () => [], resourceCheckoutProtocol: () => undefined, directory: () => [],
  } as unknown as Parameters<typeof bindApplication>[2]);
  cleanup.unshift(() => app.dispose());
  const sent: number[] = [];
  const deltas: ReturnType<typeof readDelta>[] = [];
  for (let i = 0; i < count; i++) {
    const controller = new AbortController();
    let id = 0;
    carrier.adaptClient!({
      peer: "target_" + i, sessionBindingId: Buffer.alloc(32), signal: controller.signal,
      retireDirectStream: vi.fn(), peerReceiveScopes: 64n, streamSignal: () => controller.signal, profiles: new Map([[10, 1]]), close: () => controller.abort(), allocateRpcId: () => ++id,
      sendStream: async (frame: { streamId: number }) => { sent.push(frame.streamId); },
      sendPeerDirDelta: (payload: Uint8Array) => deltas.push(readDelta(payload)),
    } as unknown as Session, { onEnvelope: vi.fn() });
  }
  const opened: number[] = [];
  const pty = app.remotePty("target_0", () => ({
    async open(request) {
      opened.push(request.pwf3StreamId!);
      return { sessionId: request.resumeSessionId ?? String(opened.length), cwd: "/", shell: "sh" };
    },
    input: vi.fn(), close: vi.fn(), ack: vi.fn(), resize: vi.fn(),
  }));
  return { app, sent, opened, pty, deltas, carrier, connected, disconnected };
}

const request = { backend: "codex" as const, threadId: "thread", cols: 80, rows: 24 };
const row = (id: string, label = id) => ({ id, label, status: "connected" } as FederationPeerSummary);

it("sends input to the new stream when a shell exits and its history is resumed", async () => {
  const { pty, sent, opened } = fixture();
  const { sessionId } = await pty.open(request);
  await pty.open({ ...request, resumeSessionId: sessionId });
  await pty.input({ sessionId, dataBase64: "YQ==" });
  expect(sent).toEqual([opened[1]]);
});

it("emits no directory revision when a rename reverts within one batch", () => {
  const { app, deltas } = fixture();
  app.update("target_0", [row("a")]);
  vi.advanceTimersByTime(100);
  app.update("target_0", [row("a", "temporary")]);
  app.update("target_0", [row("a")]);
  vi.advanceTimersByTime(100);
  expect(deltas).toHaveLength(1);
});

it("cancels pending directory work when transient peers all leave before publication", () => {
  const publisher = new PeerDirectoryPublisher(1n);
  vi.useFakeTimers();
  for (const peerId of ["a", "b", "c"]) {
    publisher.change({ peerId, displayName: peerId, statusFlags: 1, coreFeatures: 0n, domainProfiles: new Map() });
    publisher.change(peerId);
  }
  expect(vi.getTimerCount()).toBe(0);
  expect(publisher.currentSeq).toBe(0n);
});

it("retires only the exiting side of a terminal route before history is resumed", async () => {
  const { app, pty, sent, opened } = fixture();
  const { sessionId } = await pty.open(request);
  const resize = () => pty.resize({ sessionId, cols: 90, rows: 30 });
  app.terminalExited("target_0", sessionId, "owner");
  await resize();
  app.terminalExited("target_0", sessionId, "viewer");
  await resize();
  expect(sent).toEqual([opened[0]]);
  await pty.open({ ...request, resumeSessionId: sessionId });
  await resize();
  expect(sent).toEqual(opened);
});

it("publishes changed profile grants even when name and status are unchanged", () => {
  const initial = { peerId: "a", displayName: "a", coreFeatures: 0n, domainProfiles: new Map([[1, 1]]), statusFlags: 1 };
  const publisher = new PeerDirectoryPublisher(1n, [initial]);
  publisher.change({ ...initial, domainProfiles: new Map([[1, 2]]) });
  publisher.flush();
  expect(publisher.snapshot().peers.get("a")?.domainProfiles.get(1)).toBe(2);
});

it.each([1, 2, 4])("cancels pending directory flushes for %i sessions on teardown", count => {
  const { app, deltas } = fixture(count);
  const baseline = vi.getTimerCount();
  for (let i = 0; i < count; i++) app.update("target_" + i, [row("a")]);
  expect(vi.getTimerCount() - baseline).toBe(count);
  app.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(100);
  expect(deltas).toEqual([]);
});

it.each([2, 3, 4, 5])("allows a clean restart after a collision on lane %i", lane => {
  const policy = new ProductionPolicy();
  const release = policy.registerPwf3LaneHandler(lane, async () => {});
  expect(() => fixture(0, policy)).toThrow();
  expect(() => policy.registerPwf3LaneHandler(lane, async () => {})).toThrow();
  release();
  expect(() => fixture(0, policy)).not.toThrow();
});

it("ignores late gateway readiness after disposal and preserves replacement handlers", () => {
  const policy = new ProductionPolicy();
  const { app, carrier } = fixture(0, policy);
  const ready = carrier.ready!;
  app.dispose();
  const replacement = fixture(0, policy);
  const approval = { consumeCode: () => "code", approve: async () => false };
  policy.approval = approval;
  const close = vi.fn();
  const session = { close, sessionBindingId: Buffer.alloc(32), peer: "late", signal: new AbortController().signal } as unknown as Session;
  expect(() => carrier.adaptClient!(session, { onEnvelope: vi.fn() })).toThrow("Application disposed");
  ready(session);
  expect(close).toHaveBeenCalledOnce();
  app.dispose();
  expect(policy.gatewayReady).toBe(true);
  replacement.app.dispose();
});

it("attaches a live gateway session once across repeated readiness notifications", () => {
  const { app, carrier, connected, disconnected } = fixture(0);
  const controller = new AbortController();
  const close = vi.fn(() => controller.abort());
  const session = {
    peer: "gateway", sessionBindingId: Buffer.alloc(32), signal: controller.signal, close,
  } as unknown as Session;
  carrier.ready!(session);
  carrier.ready!(session);
  expect(connected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ peerId: "gateway" }));
  expect(close).not.toHaveBeenCalled();
  app.dispose();
  expect(close).toHaveBeenCalledOnce();
  expect(disconnected).toHaveBeenCalledExactlyOnceWith(connected.mock.calls[0][0]);
});
