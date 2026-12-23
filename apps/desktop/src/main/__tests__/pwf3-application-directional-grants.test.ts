import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { FederationPtyService } from "../federation/federation-pty-service";
import { bindApplication } from "../federation/pwf3-application";
import type { CarrierConfig } from "../federation/pwf3-carrier-host";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

const request = { backend: "codex" as const, threadId: "t", cols: 80, rows: 24 };
function fixture(local: bigint, remote: bigint, service?: FederationPtyService) {
  // The responder owns even IDs. The connection initiator's grant is local.
  const originRoot = mkdtempSync(join(tmpdir(), "direction-"));
  const carrier = {} as CarrierConfig;
  const lifetime = new AbortController();
  const incoming = new AbortController();
  const outgoing = new AbortController();
  const sendStream = vi.fn(async (_frame: { streamId: number }) => {});
  const streamSignal = vi.fn((mask: bigint, id: number) => {
    if (!id || !(mask & (id % 2 ? local : remote))) return AbortSignal.abort();
    return (id % 2 ? incoming : outgoing).signal;
  });
  const detach = vi.fn();
  const result = { sessionId: "shell", cwd: "/", shell: "sh" };
  const open = vi.fn(async (_peer: string, _req: unknown, _write: (id: string, seq: number, bytes: Buffer) => void) => result);
  const app = bindApplication(new ProductionPolicy(), carrier, {
    originRoot, full: () => true, capabilities: () => [], directory: () => [], resourceCheckoutProtocol: () => undefined,
    connected: vi.fn(), disconnected: vi.fn(), callbacks: () => ({ onEnvelope: vi.fn() }),
    permissions: () => ({ remoteShells: true, portForwarding: true }),
    pty: () => service ?? ({ open, detachRawOutput: detach }),
  } as unknown as Parameters<typeof bindApplication>[2]);
  let id = 0;
  carrier.ready!({
    peer: "peer", signal: lifetime.signal, sessionBindingId: Buffer.alloc(32), close: () => lifetime.abort(),
    scopes: local, receiveScopes: local, retireDirectStream: vi.fn(), peerReceiveScopes: remote, streamSignal, sendStream,
    profiles: new Map([[10, 1], [11, 1]]), allocateRpcId: () => ++id,
  } as unknown as Session);
  onTestFinished(() => { app.dispose(); rmSync(originRoot, { recursive: true, force: true }); });
  const pty = app.remotePty("peer", () => ({
    open: async () => result, close: vi.fn(), input: vi.fn(), ack: vi.fn(), resize: vi.fn(),
  }));
  return { app, pty, open, detach, sendStream, streamSignal, incoming, outgoing, lifetime };
}

it.each([[0n, 0n], [192n, 0n], [0n, 192n], [192n, 192n]])("checks the opener's grant for each direction (%s, %s)", async (local, remote) => {
  const { app, pty, streamSignal } = fixture(local, remote);
  const calls = await Promise.allSettled([
    app.connectTcp("peer", "lease", 80, vi.fn()), pty.open(request),
    app.openRaw("peer", { ...request, pwf3StreamId: 1 }),
  ]);
  expect(calls.map(x => x.status === "fulfilled")).toEqual([!!remote, !!remote, !!local]);
  if (remote) {
    expect(streamSignal).toHaveBeenCalledWith(128n, 2);
    expect(streamSignal).toHaveBeenCalledWith(64n, 4);
  }
  if (local) expect(streamSignal).toHaveBeenCalledWith(64n, 1);
});

it.each(["renew", "disconnect", "close"])("retires the TCP receiver once on %s", async cause => {
  const { app, incoming, outgoing, lifetime } = fixture(192n, 192n);
  const closed = vi.fn();
  const tcp = await app.connectTcp("peer", "lease", 80, vi.fn(), closed);
  incoming.abort();
  await tcp.write(Buffer.of(1));
  expect(closed).not.toHaveBeenCalled();
  if (cause === "close") await tcp.close();
  if (cause === "disconnect") lifetime.abort();
  else outgoing.abort();
  await expect(tcp.write(Buffer.of(1))).rejects.toThrow();
  await tcp.close();
  expect(closed).toHaveBeenCalledTimes(cause === "close" ? 0 : 1);
});

it("mutes owner output and drops a queued write when renewal revokes the grant", async () => {
  const { app, open, detach, incoming, outgoing, sendStream } = fixture(64n, 0n);
  await app.openRaw("peer", { ...request, pwf3StreamId: 1 });
  outgoing.abort();
  const output = open.mock.calls[0][2];
  output("shell", 1, Buffer.of(1));
  await Promise.resolve();
  expect(sendStream).toHaveBeenCalledTimes(1);
  output("shell", 2, Buffer.of(2));
  incoming.abort();
  await new Promise(resolve => setImmediate(resolve));
  expect(detach).not.toHaveBeenCalled();
  expect(sendStream).toHaveBeenCalledTimes(1);
});

it("rejects a PTY open that crosses revocation instead of retaining its viewer binding", async () => {
  const { app, outgoing } = fixture(0n, 64n);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pty = app.remotePty("peer", () => ({
    async open() {
      started.resolve();
      await release.promise;
      return { sessionId: "s", cwd: "/", shell: "sh" };
    },
    close: vi.fn(), input: vi.fn(), ack: vi.fn(), resize: vi.fn(),
  }));
  const pending = pty.open(request);
  await started.promise;
  outgoing.abort();
  release.resolve();
  await expect(pending).rejects.toThrow();
});

it("keeps a revoked shell silent on both raw and envelope transports until an authorized snapshot", async () => {
  let emit!: (data: string) => void;
  let exit!: (event: { exitCode: number }) => void;
  const sendNotification = vi.fn(() => true);
  const service = new FederationPtyService({
    resolveThreadCwd: async () => "/",
    sendNotification,
    spawnPty: async () => ({
      cwd: "/", shell: { file: "sh", args: [] },
      pty: {
        write() {}, resize() {}, pause() {}, resume() {}, kill() { exit({ exitCode: 0 }); },
        onData(listener) { emit = listener; return { dispose() {} }; },
        onExit(listener) { exit = listener; return { dispose() {} }; },
      },
    }),
  });
  onTestFinished(() => service.disposeAll());
  const first = fixture(64n, 0n, service);
  const { sessionId } = await first.app.openRaw("peer", { ...request, pwf3StreamId: 1 });
  emit("before");
  await new Promise(resolve => setImmediate(resolve));
  expect(first.sendStream).toHaveBeenCalledOnce();
  first.incoming.abort();
  sendNotification.mockClear();
  emit("revoked");
  await new Promise(resolve => setImmediate(resolve));
  expect(first.sendStream).toHaveBeenCalledOnce();
  expect(sendNotification).not.toHaveBeenCalled();
  const next = fixture(64n, 0n, service);
  await next.app.openRaw("peer", { sessionId, pwf3StreamId: 3 });
  emit("resumed");
  await new Promise(resolve => setImmediate(resolve));
  expect(next.sendStream).toHaveBeenCalledOnce();
});

it.each([false, true])("ends a shell whose stream closed while it started (resumed history: %s)", async resumed => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const service = new FederationPtyService({
    resolveThreadCwd: async () => "/",
    sendNotification: () => true,
    spawnPty: async () => {
      started.resolve();
      await release.promise;
      let exit!: (event: { exitCode: number }) => void;
      return {
        cwd: "/", shell: { file: "sh", args: [] },
        pty: {
          write() {}, resize() {}, pause() {}, resume() {}, kill() { exit({ exitCode: 0 }); },
          onData: () => ({ dispose() {} }),
          onExit(listener) { exit = listener; return { dispose() {} }; },
        },
      };
    },
  });
  onTestFinished(() => service.disposeAll());
  const close = vi.spyOn(service, "close");
  if (resumed) {
    const list = service as unknown as { archived: Map<string, unknown> };
    list.archived.set("saved", { version: 1, peerId: "peer", savedAt: 0,
      summary: { sessionId: "saved", threadKey: "codex:t", createdAt: 1, status: "restored" },
      snapshot: { cols: 80, rows: 24, seq: 1, timestamp: 0, truncated: false, data: "history" } });
  }
  const { app, incoming } = fixture(64n, 0n, service);
  const pending = app.openRaw("peer", { ...request, pwf3StreamId: 1, ...(resumed && { resumeSessionId: "saved" }) });
  await started.promise;
  incoming.abort();
  release.resolve();
  await expect(pending).rejects.toThrow();
  // The viewer never learned a new shell's id. A resumed one keeps its history.
  expect(close).toHaveBeenCalledExactlyOnceWith("peer", {
    sessionId: resumed ? "saved" : expect.any(String), retainHistory: resumed,
  });
  expect(await service.list("peer", { backend: "codex", threadId: "t" })).toHaveLength(Number(resumed));
});
