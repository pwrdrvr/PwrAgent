import { afterEach, expect, it, vi } from "vitest";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { setLocalThreadSettled, settleLocalDirectoryUnpinned } from "../app-server/thread-settle-service";
import { undoLocalThreadPlacement } from "../app-server/thread-placement-undo";
import { setSettledThreadsReleaser } from "../app-server/settled-thread-release";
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
  setSettledThreadsReleaser(undefined);
});

function createMessagingStub() {
  const revoked: Array<{ backend: string; threadId: string; origin: string; federationTarget?: unknown }> = [];
  const batchRevokes: Array<{ count: number; origin: string; federationTarget?: unknown }> = [];
  const deletedIntents: Array<{ backend: string; threadId: string }> = [];
  const batchIntentDeletes: number[] = [];
  const cleaner = {
    requestBindingRevokeAllForThread: vi.fn(async (params: { backend: string; threadId: string; origin: string; federationTarget?: unknown }) => {
      revoked.push(params);
      return { revokedCount: 1, notifiedCount: 1 };
    }),
    requestBindingRevokeAllForThreads: vi.fn(async (params: {
      threads: ReadonlyArray<{ backend: string; threadId: string }>;
      origin: string;
      federationTarget?: unknown;
    }) => {
      batchRevokes.push({ count: params.threads.length, origin: params.origin, federationTarget: params.federationTarget });
      for (const thread of params.threads) {
        revoked.push({ ...thread, origin: params.origin, federationTarget: params.federationTarget });
      }
      return { revokedCount: params.threads.length, notifiedCount: params.threads.length };
    }),
  };
  const messagingStore = {
    deletePendingIntentsForThread: vi.fn(async (params: { backend: string; threadId: string }) => {
      deletedIntents.push(params);
      return ["intent-1"];
    }),
    deletePendingIntentsForThreads: vi.fn(async (threads: ReadonlyArray<{ backend: string; threadId: string }>) => {
      batchIntentDeletes.push(threads.length);
      for (const thread of threads) deletedIntents.push(thread);
      return ["intent-1"];
    }),
    findActiveBindingsForThread: vi.fn(async () => []),
    findActiveBindingsForBackend: vi.fn(async () => []),
    findActiveBindings: vi.fn(async () => []),
    revokeBinding: vi.fn(async () => undefined),
  };
  return { revoked, batchRevokes, deletedIntents, batchIntentDeletes, cleaner, messagingStore };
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
  // Directory keys use forward slashes on every platform; a raw Windows
  // workspace path names no directory.
  const directoryKey = `directory:${canonicalizeNavigationPath(fixture.workspace)}`;

  const preview = await settleLocalDirectoryUnpinned({ directoryKey });
  expect(preview.candidates.map((c) => c.threadId).sort()).toEqual([first, second].sort());
  expect(stub.revoked).toEqual([]);

  const result = await settleLocalDirectoryUnpinned({
    directoryKey,
    threads: preview.candidates.map(({ backend, threadId }) => ({ backend, threadId })),
  });
  expect(result.settled).toBe(2);
  // Bulk settle batches messaging revocation and pending-intent deletion in O(1)
  // calls instead of once per settled thread.
  expect(stub.batchRevokes).toEqual([{ count: 2, origin: "thread-settle", federationTarget: undefined }]);
  expect(stub.batchIntentDeletes).toEqual([2]);
  expect(stub.revoked.map((entry) => `${entry.backend}:${entry.threadId}:${entry.origin}`).sort()).toEqual([
    `codex:${first}:thread-settle`,
    `codex:${second}:thread-settle`,
  ].sort());
});

it("does not revoke a remote messaging binding when settling a local thread with the same id", async () => {
  ScriptedCodexTransport.reset();
  const revokedIds: string[] = [];
  const localBinding = {
    id: "binding-local",
    backend: "codex" as const,
    threadId: "shared-id",
    channel: { channel: "telegram" as const, conversation: { kind: "topic" as const, id: "1", title: "Local" } },
  };
  const remoteBinding = {
    id: "binding-remote",
    backend: "codex" as const,
    threadId: "shared-id",
    federatedThread: { backend: "codex" as const, threadId: "shared-id", target: { scope: "remote" as const, instanceId: "peer-b" } },
    channel: { channel: "telegram" as const, conversation: { kind: "topic" as const, id: "2", title: "Remote" } },
  };
  const messagingStore = {
    deletePendingIntentsForThread: vi.fn(async () => []),
    deletePendingIntentsForThreads: vi.fn(async () => []),
    findActiveBindingsForThread: vi.fn(async () => [localBinding, remoteBinding]),
    findActiveBindingsForBackend: vi.fn(async () => [localBinding, remoteBinding]),
    findActiveBindings: vi.fn(async () => [localBinding, remoteBinding]),
    revokeBinding: vi.fn(async ({ bindingId }: { bindingId: string }) => {
      revokedIds.push(bindingId);
      return undefined;
    }),
  };
  const fixture = await startDesktopOwnerFixture({
    tempPrefix: "pwragent-settle-scope-msg",
    runtimeInstanceId: "settle-scope-desktop",
    messagingStore: messagingStore as never,
  });
  close = fixture.close;
  state.registry = fixture.registry;
  state.overlayStore = fixture.overlayStore;

  await fixture.registry.cleanupMessagingForSettledThreads([{ backend: "codex", threadId: "shared-id" }]);
  expect(revokedIds).toEqual(["binding-local"]);

  revokedIds.length = 0;
  await fixture.registry.cleanupMessagingForSettledThreads(
    [{ backend: "codex", threadId: "shared-id" }],
    { scope: "remote", instanceId: "peer-b" },
  );
  expect(revokedIds).toEqual(["binding-remote"]);
});

it("releases the whole settled tray's wakes on every path that settles, and never on a refused or repeated Settle", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-release", runtimeInstanceId: "settle-release-desktop" });
  close = fixture.close;
  state.registry = fixture.registry;
  state.overlayStore = fixture.overlayStore;
  const released: string[][] = [];
  setSettledThreadsReleaser(async (threads) => { released.push(threads.map(({ threadId }) => threadId).sort()); });
  const root = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
  const child = (await fixture.registry.startThread({ backend: "codex", cwd: fixture.workspace })).threadId;
  await fixture.overlayStore.setThreadParent({ backend: "codex", threadId: child, parentThreadId: root, parentThreadBackend: "codex" });

  ScriptedCodexTransport.notify(root, "turn/started", {
    threadId: root, turn: { id: "turn-busy", status: "inProgress", items: [], error: null },
  });
  await vi.waitFor(() => expect(fixture.registry.threadSettleBusy({ backend: "codex", threadId: root })).toBe("running"));
  expect((await setLocalThreadSettled({ backend: "codex", threadId: root, settled: true })).refusal).toBe("running");
  ScriptedCodexTransport.notify(root, "turn/completed", {
    threadId: root, turn: { id: "turn-busy", status: "completed", items: [], error: null },
  });
  await vi.waitFor(() => expect(fixture.registry.threadSettleBusy({ backend: "codex", threadId: root })).toBeUndefined());
  expect(released).toEqual([]);

  // A wake on the sub-thread would un-settle its settled parent too.
  await setLocalThreadSettled({ backend: "codex", threadId: root, settled: true });
  expect(released).toEqual([[child, root].sort()]);
  await setLocalThreadSettled({ backend: "codex", threadId: root, settled: true });
  expect(released).toHaveLength(1);

  // Undo of an Unsettle settles the tray again.
  const unsettled = await setLocalThreadSettled({ backend: "codex", threadId: root, settled: false });
  expect(released).toHaveLength(1);
  await undoLocalThreadPlacement([unsettled.undoToken!]);
  expect(released).toEqual([[child, root].sort(), [child, root].sort()]);

  // Settle Unpinned… releases each root it settled, with its tray.
  await setLocalThreadSettled({ backend: "codex", threadId: root, settled: false });
  const directoryKey = `directory:${fixture.workspace}`;
  const preview = await settleLocalDirectoryUnpinned({ directoryKey });
  await settleLocalDirectoryUnpinned({ directoryKey, threads: preview.candidates.map(({ backend, threadId }) => ({ backend, threadId })) });
  expect(released.at(-1)).toEqual([child, root].sort());
});
