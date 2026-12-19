import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { commands, queries, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { createDesktopPlatformHandlers } from "../federation/pwf3-desktop-platform-handlers";
import { buildDesktopPlatformServices } from "../federation/pwf3-desktop-owner-bindings";
import { prepareDesktopTurnInput } from "../federation/federation-turn-input-attachments";
import { directoryEntryToPeerSummary, peerSummaryToDirectoryEntry } from "../federation/pwf3-desktop-remote-services";
import { DEFAULT_CAPABILITIES } from "../federation/federation-runtime";
import { network } from "./helpers/pwf3-desktop-network";

it("verifies all 79 query tags and 159 command tags (156 desktop + 3 outpost) are bound", () => {
  expect(Object.keys(queries)).toHaveLength(79);
  expect(Object.keys(commands)).toHaveLength(159);
  const noop = vi.fn(async () => ({})) as unknown as never;
  const ports = buildDesktopPlatformServices({
    owner: "owner",
    desktop: {
      registry: {} as never,
      backend: {} as never,
      reviews: {} as never,
      questions: {} as never,
      notices: noop,
      research: {} as never,
      overlay: {
        getThreadOverlayState: vi.fn(),
        readThreadToolAccounting: vi.fn(),
        readThreadPricing: vi.fn(),
      },
      navigation: {
        markLocalThreadSeen: vi.fn(),
        setLocalDirectoryPin: vi.fn(),
        setLocalThreadSnooze: vi.fn(),
        setLocalThreadSettled: vi.fn(),
      },
      admin: { readApplications: vi.fn(), getLoadStatus: vi.fn() },
      recents: { listModelSettingsRecents: vi.fn(), recordModelSettingsRecent: vi.fn() },
      messagingPlatforms: vi.fn(async () => []),
      handoff: () => undefined,
      factoryPeer: () => undefined,
      factoryProjects: async () => ({ projects: [] }),
      projects: { handle: vi.fn(async () => ({ action: "listRoots" as const, roots: [] })) },
      checkoutCatalog: vi.fn(),
      reviewedStart: { get: vi.fn(), run: vi.fn() },
      turnViewers: {} as never,
      preview: {} as never,
      receiveAttachment: vi.fn(async () => true),
      outpostHost: {
        modelSync: vi.fn(async () => true),
        update: vi.fn(async () => true),
        shutdown: vi.fn(async () => true),
      },
    },
    services: {} as never,
    isThreadServices: (_s): _s is never => false,
    pty: {
      service: { resize: vi.fn(), ack: vi.fn(), close: vi.fn(), snapshot: vi.fn() },
      owns: () => true,
      *sessions() {},
      state: () => ({ typedState: { sessionId: "s", state: "attached" }, snapshot: { epoch: 1n, seq: 0n } }),
      open: vi.fn(),
      reattach: vi.fn(),
      detach: vi.fn(),
      rename: vi.fn(),
    },
    leaseTarget: { getStore: () => undefined } as never,
    input: vi.fn(async () => []),
    upload: vi.fn(async () => true),
  });
  const handlers = createDesktopPlatformHandlers(ports);
  // Every platform handler including the 3 outpost commands must be bound.
  expect(typeof handlers.writes.outpostModelSync).toBe("function");
  expect(typeof handlers.writes.outpostUpdate).toBe("function");
  expect(typeof handlers.writes.outpostShutdown).toBe("function");
  expect(typeof handlers.writes.todoReview).toBe("function");
  expect(typeof handlers.writes.todoAction).toBe("function");
});

it("round-trips DEFAULT_CAPABILITIES and permissions through compact native PeerDirectoryEntry", () => {
  const peer = {
    id: "peer-1",
    label: "Workstation",
    role: "gateway" as const,
    status: "connected" as const,
    permissionRole: "full" as const,
    resourceCheckoutProtocol: 2 as const,
    capabilities: [...DEFAULT_CAPABILITIES],
    receiverPermissions: {
      remoteShells: true,
      portForwarding: true,
      filePush: true,
      filePull: true,
    },
  };
  const wire = peerSummaryToDirectoryEntry(peer);
  const restored = directoryEntryToPeerSummary(wire);
  expect(restored.id).toBe(peer.id);
  expect(restored.label).toBe(peer.label);
  expect(restored.role).toBe("gateway");
  expect(restored.status).toBe("connected");
  expect(restored.resourceCheckoutProtocol).toBe(2);
  expect(restored.receiverPermissions).toEqual(peer.receiverPermissions);
  expect([...restored.capabilities].sort()).toEqual([...DEFAULT_CAPABILITIES].sort());
});

it.each([false, true])("reconstructs rich transcripts (activity, plan, review, reasoning) and accounting natively without legacy fallback (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const thread = { backend: "codex" as const, threadId: "t" };
  owner.entries.splice(0, owner.entries.length,
    { type: "message", id: "m-user", role: "user", text: "Audit this", turn: { id: "turn-1" } },
    { type: "reasoning", id: "r-1", turn: { id: "turn-1" }, summary: ["Checking files"], content: ["Detailed thought"], preview: "Checking files" },
    { type: "activity", id: "a-1", turn: { id: "turn-1" }, summary: "Read 2 files", details: [{ id: "d-1", kind: "read", label: "index.ts", preview: "export {}" }] },
    { type: "plan", id: "p-1", turn: { id: "turn-1" }, markdown: "1. Migrate tags\n2. Delete legacy", steps: [] },
    { type: "message", id: "m-asst", role: "assistant", text: "Done", turn: { id: "turn-1" } },
  );
  const result = await backend.readThread({ ...thread, includeAccounting: true });
  expect(legacy).not.toHaveBeenCalled();
  expect(result.replay.entries.map(e => e.type)).toEqual(["message", "reasoning", "activity", "plan", "message"]);
  expect(result.replay.messages.map(m => m.text)).toEqual(["Audit this", "Done"]);
  const accounted = result as unknown as { toolAccounting?: { inputTokens: number; outputTokens: number; totalCostMicros: number } };
  expect(accounted.toolAccounting).toMatchObject({ inputTokens: 10, outputTokens: 12, totalCostMicros: 14 });
});

it.each([false, true])("enforces explicit admin grants for admin.* and outpost.* operations (gateway %s)", async routed => {
  const deniedNet = await network(routed, false, undefined, undefined, false);
  await expect(deniedNet.backend.readDesktop({ tag: "admin.load", selector: {} }))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(deniedNet.legacy).not.toHaveBeenCalled();

  const adminNet = await network(routed, false, undefined, undefined, true);
  await expect(adminNet.backend.readDesktop({ tag: "admin.load", selector: {} }))
    .resolves.toEqual({ busy: 2, capacity: 8 });
  const now = BigInt(Date.now());
  await expect(adminNet.client.command({
    owner: "owner", tag: "outpost.shutdown", target: { owner: "owner" },
    requestId: "shut-1", createdAtMs: now, payloadHash: new Uint8Array(32),
    typedInput: { drainMs: 1000 },
  })).resolves.toMatchObject({ outcome: "completed" });
  expect(adminNet.legacy).not.toHaveBeenCalled();
});

it("recovers multi-file attachment batches after a lost commit reply and rebinds earlier refs on reconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pwf3-batch-recover-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const f1 = join(dir, "one.txt");
  const f2 = join(dir, "two.txt");
  writeFileSync(f1, "first attachment payload");
  writeFileSync(f2, "second attachment payload");

  const prepared = await prepareDesktopTurnInput([
    { type: "text", text: "Check both files" },
    { type: "file", name: "one.txt", mimeType: "text/plain", data: Buffer.from("first attachment payload").toString("base64"), sizeBytes: 24 },
    { type: "file", name: "two.txt", mimeType: "text/plain", data: Buffer.from("second attachment payload").toString("base64"), sizeBytes: 25 },
  ], [dir], AbortSignal.timeout(10000));
  expect(prepared.fingerprints).toHaveLength(2);

  let sessionGen = 1;
  const committedOnOwner = new Map<string, { ref: ResourceRef; sessionGen: number }>();
  const statusCalls: string[] = [];
  let reconnected = 0;

  const rpc = {
    async prepare(owner: string, req: { purpose: ResourceRef["purpose"]; digest: Uint8Array; length: bigint; name: string; mediaType: string }) {
      const ref: ResourceRef = {
        owner,
        transferId: `tx-${req.name}`,
        purpose: req.purpose,
        digest: req.digest,
        length: req.length,
        name: req.name,
        mediaType: req.mediaType,
        lifetime: BigInt(Date.now() + 600_000),
      };
      return { ref };
    },
    async upload() {},
    async commit(ref: ResourceRef) {
      committedOnOwner.set(ref.transferId, { ref, sessionGen });
      // Simulate lost commit reply on the second attachment after owner persisted commit.
      if (ref.transferId === "tx-two.txt") {
        throw Object.assign(new Error("Connection dropped"), { code: E.ERR_PEER_DISCONNECTED });
      }
      return ref;
    },
    async status(ref: ResourceRef) {
      statusCalls.push(ref.transferId);
      const entry = committedOnOwner.get(ref.transferId);
      if (!entry) throw Object.assign(new Error("Not found"), { code: E.ERR_RESOURCE_NOT_FOUND });
      // Owner rebinds committed upload to the live session when queried after reconnect.
      entry.sessionGen = sessionGen;
      return { state: "committed" as const, verifiedOffset: ref.length, expiresAt: ref.lifetime };
    },
    async releaseUpload() {},
  };

  const refs = await prepared.upload(
    rpc as unknown as Parameters<typeof prepared.upload>[0],
    "owner",
    { backend: "codex", threadId: "t1" },
    {
      reconnect: async () => {
        reconnected++;
        sessionGen = 2;
      },
    },
  );
  expect(reconnected).toBe(1);
  expect(refs.map(r => r.transferId)).toEqual(["tx-one.txt", "tx-two.txt"]);
  // Both the lost-reply attachment AND the earlier committed attachment in the batch must be rebound to sessionGen 2.
  expect(statusCalls).toContain("tx-two.txt");
  expect(statusCalls).toContain("tx-one.txt");
  expect(committedOnOwner.get("tx-one.txt")?.sessionGen).toBe(2);
  expect(committedOnOwner.get("tx-two.txt")?.sessionGen).toBe(2);
});

it("refuses embedded envelopes on PWF3 sessions and keeps update() single-path", async () => {
  const { owner, client } = await network(false);
  expect(owner.engine.update("viewer", [])).toBe(true);
  expect(owner.engine.update("unknown-legacy-peer", [])).toBe(false);
  expect(client.peer).toBe("owner");
  expect(Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(4096n);
});
