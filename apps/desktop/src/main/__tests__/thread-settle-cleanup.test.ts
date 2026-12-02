import { afterEach, expect, it, vi } from "vitest";
import { setLocalThreadSettled, settleLocalDirectoryUnpinned } from "../app-server/thread-settle-service";
import { undoLocalThreadPlacement } from "../app-server/thread-placement-undo";
import { startDesktopOwnerFixture } from "./helpers/desktop-owner-fixture";
import { ScriptedCodexTransport } from "./fixtures/turn-event-stream-codex-transport";

const state = vi.hoisted(() => ({
  registry: undefined as unknown,
  overlayStore: undefined as unknown,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => state.registry,
  getExistingDesktopBackendRegistry: () => state.registry,
}));
vi.mock("../storage/desktop-overlay-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage/desktop-overlay-store")>()),
  getDesktopOverlayStore: () => state.overlayStore,
}));
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../codex-app-server/stdio-transport", async () => ({
  StdioJsonRpcTransport: (await import("./fixtures/turn-event-stream-codex-transport")).ScriptedCodexTransport,
}));

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  state.registry = undefined;
  state.overlayStore = undefined;
});

function createMessagingStub() {
  const revoked: Array<{ backend: string; threadId: string; origin: string }> = [];
  const deletedIntents: Array<{ backend: string; threadId: string }> = [];
  const cleaner = {
    requestBindingRevokeAllForThread: vi.fn(async (params: { backend: string; threadId: string; origin: string }) => {
      revoked.push(params);
      return { revokedCount: 1, notifiedCount: 1 };
    }),
  };
  const messagingStore = {
    deletePendingIntentsForThread: vi.fn(async (params: { backend: string; threadId: string }) => {
      deletedIntents.push(params);
      return ["intent-1"];
    }),
    findActiveBindingsForThread: vi.fn(async () => []),
    findActiveBindingsForBackend: vi.fn(async () => []),
    revokeBinding: vi.fn(async () => undefined),
  };
  return { revoked, deletedIntents, cleaner, messagingStore };
}

it("revokes messaging bindings and pending intents on Settle, skips refused Settle, and repeats after Unsettle", async () => {
  ScriptedCodexTransport.reset();
  const stub = createMessagingStub();
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-settle-msg",
    runtimeInstanceId: "settle-msg-desktop",
    messagingStore: stub.messagingStore,
  });
  close = fixture.close;
  state.registry = fixture.registry;
  state.overlayStore = fixture.overlayStore;
  fixture.registry.setMessagingArchiveCleaner(stub.cleaner);

  const threadId = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;

  // Busy thread refuses Settle and keeps its messaging bindings intact.
  ScriptedCodexTransport.notify(threadId, "turn/started", {
    threadId, turn: { id: "turn-busy", status: "inProgress", items: [], error: null },
  });
  await vi.waitFor(() => expect(fixture.registry.threadSettleBusy({ backend: "codex", threadId })).toBe("running"));
  const refused = await setLocalThreadSettled({ backend: "codex", threadId, settled: true });
  expect(refused.refusal).toBe("running");
  expect(stub.revoked).toEqual([]);
  expect(stub.deletedIntents).toEqual([]);

  // Once idle, Settle revokes bindings with origin "thread-settle" and clears pending intents.
  ScriptedCodexTransport.notify(threadId, "turn/completed", {
    threadId, turn: { id: "turn-busy", status: "completed", items: [], error: null },
  });
  await vi.waitFor(() => expect(fixture.registry.threadSettleBusy({ backend: "codex", threadId })).toBeUndefined());
  const settled = await setLocalThreadSettled({ backend: "codex", threadId, settled: true });
  expect(settled.settledAt).toBeDefined();
  expect(stub.revoked).toEqual([{ backend: "codex", threadId, origin: "thread-settle" }]);
  expect(stub.deletedIntents).toEqual([{ backend: "codex", threadId }]);

  // Repeating Settle on an already-settled thread is a no-op.
  await setLocalThreadSettled({ backend: "codex", threadId, settled: true });
  expect(stub.revoked).toHaveLength(1);

  // Unsettling does not revoke; re-settling (e.g. after rebinding) revokes again.
  const unsettled = await setLocalThreadSettled({ backend: "codex", threadId, settled: false });
  expect(unsettled.settledAt).toBeUndefined();
  expect(stub.revoked).toHaveLength(1);

  // Undoing the Unsettle restores the settled state and revokes bindings again.
  expect(unsettled.undoToken).toBeDefined();
  await undoLocalThreadPlacement([unsettled.undoToken!]);
  await vi.waitFor(() => expect(stub.revoked).toHaveLength(2));
  expect(stub.revoked[1]).toEqual({ backend: "codex", threadId, origin: "thread-settle" });
});

it("revokes messaging bindings for every thread settled by Settle Unpinned", async () => {
  ScriptedCodexTransport.reset();
  const stub = createMessagingStub();
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-settle-dir-msg",
    runtimeInstanceId: "settle-dir-msg-desktop",
    messagingStore: stub.messagingStore,
  });
  close = fixture.close;
  state.registry = fixture.registry;
  state.overlayStore = fixture.overlayStore;
  fixture.registry.setMessagingArchiveCleaner(stub.cleaner);

  const first = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
  const second = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
  const directoryKey = `directory:${fixture.workspace}`;

  const preview = await settleLocalDirectoryUnpinned({ directoryKey });
  expect(preview.candidates.map((c) => c.threadId).sort()).toEqual([first, second].sort());
  expect(stub.revoked).toEqual([]);

  const result = await settleLocalDirectoryUnpinned({
    directoryKey,
    threads: preview.candidates.map(({ backend, threadId }) => ({ backend, threadId })),
  });
  expect(result.settled).toBe(2);
  expect(stub.revoked.map((entry) => `${entry.backend}:${entry.threadId}:${entry.origin}`).sort()).toEqual([
    `codex:${first}:thread-settle`,
    `codex:${second}:thread-settle`,
  ].sort());
});
