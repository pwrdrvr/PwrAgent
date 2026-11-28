import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { afterEach, expect, it, vi } from "vitest";
import { ScriptedCodexTransport } from "./fixtures/turn-event-stream-codex-transport";
import { startDesktopOwnerFixture } from "./helpers/desktop-owner-fixture";

const owner = vi.hoisted(() => ({ registry: undefined as unknown }));
vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => owner.registry,
}));
vi.mock("../acp/acp-instance-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/acp-instance-discovery")>()),
  discoverLocalAcpAgentRecords: vi.fn(async () => []),
}));
vi.mock("../log", () => ({ getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock("../codex-app-server/stdio-transport", async () => ({
  StdioJsonRpcTransport: (await import("./fixtures/turn-event-stream-codex-transport")).ScriptedCodexTransport,
}));

/**
 * Any turn start un-settles a thread, wherever the turn came from: the
 * operator, an automation, a scheduled start or the agent itself. The
 * owner's registry does it as the harness reports the turn, so a settled
 * thread that starts working is back in Unpinned without a viewer acting.
 */

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
  owner.registry = undefined;
});

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(10);
  }
}

it("un-settles a settled thread when a turn starts, and leaves an unsettled one alone", async () => {
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-turn", runtimeInstanceId: "settle-turn-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const events: AgentEvent[] = [];
  registry.onEvent((event) => { events.push(event); });

  const settled = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  const unsettled = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;
  await overlayStore.setThreadPin({ backend: "codex", threadId: settled, pinned: true });
  overlayStore.setThreadsSettled({ threads: [{ backend: "codex", threadId: settled }], settled: true, at: 5 });
  expect(await overlayStore.getThreadOverlayState({ backend: "codex", threadId: settled }))
    .toMatchObject({ settledAt: 5 });

  for (const threadId of [settled, unsettled]) {
    ScriptedCodexTransport.notify(threadId, "turn/started", {
      threadId, turn: { id: `turn-${threadId}`, status: "inProgress", items: [], error: null },
    });
  }
  const settledEvents = () => events.filter((event) => event.notification.method === "thread/settled/updated");
  await until(() => settledEvents().length > 0);
  await until(async () => (await overlayStore.getThreadOverlayState({ backend: "codex", threadId: settled }))?.settledAt === undefined);
  // Back in Unpinned, not back in pins: Settle cleared the pin for good.
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId: settled }))?.pinnedRank).toBeUndefined();
  await delay(50);
  expect(settledEvents().map((event) => event.notification.params)).toEqual([{ threadId: settled }]);
});

it("un-settles every settled ancestor when a sub-thread's turn starts, in one commit", async () => {
  // A settled tray holds its sub-threads, so a sub-thread that starts work
  // must bring each settled thread above it back, or it works out of sight.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-tray", runtimeInstanceId: "settle-tray-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const events: AgentEvent[] = [];
  registry.onEvent((event) => { events.push(event); });

  // root (settled) → child → grandchild (settled) → leaf, plus a settled bystander.
  const ids: string[] = [];
  for (let count = 0; count < 5; count += 1) ids.push((await registry.startThread({ backend: "codex", cwd: workspace })).threadId);
  const [root, child, grandchild, leaf, bystander] = ids as [string, string, string, string, string];
  for (const [threadId, parentThreadId] of [[child, root], [grandchild, child], [leaf, grandchild]] as const) {
    await overlayStore.setThreadParent({ backend: "codex", threadId, parentThreadId, parentThreadBackend: "codex" });
  }
  overlayStore.setThreadsSettled({
    threads: [root, grandchild, bystander].map((threadId) => ({ backend: "codex" as const, threadId })), settled: true, at: 5,
  });

  const writes = vi.spyOn(overlayStore, "setThreadsSettled");
  ScriptedCodexTransport.notify(leaf, "turn/started", {
    threadId: leaf, turn: { id: "turn-leaf", status: "inProgress", items: [], error: null },
  });
  const settledEvents = () => events.filter((event) => event.notification.method === "thread/settled/updated");
  await until(() => settledEvents().length >= 2);
  const state = async (threadId: string) => (await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt;
  expect(await state(root)).toBeUndefined();
  expect(await state(grandchild)).toBeUndefined();
  // A thread outside the leaf's line stays settled.
  expect(await state(bystander)).toBe(5);
  await delay(50);
  expect(settledEvents().map((event) => (event.notification.params as { threadId: string }).threadId).sort())
    .toEqual([root, grandchild].sort());
  expect(writes).toHaveBeenCalledTimes(1);
});

it("refuses Settle while a sub-thread anywhere in the tray is working, and settles once it is idle", async () => {
  // Settle files a thread's whole tray, so a working grandchild must hold it.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-busy", runtimeInstanceId: "settle-busy-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const { setLocalThreadSettled } = await import("../app-server/thread-settle-service");
  const ids: string[] = [];
  for (let count = 0; count < 3; count += 1) ids.push((await registry.startThread({ backend: "codex", cwd: workspace })).threadId);
  const [root, child, grandchild] = ids as [string, string, string];
  await overlayStore.setThreadParent({ backend: "codex", threadId: child, parentThreadId: root, parentThreadBackend: "codex" });
  await overlayStore.setThreadParent({ backend: "codex", threadId: grandchild, parentThreadId: child, parentThreadBackend: "codex" });

  ScriptedCodexTransport.notify(grandchild, "turn/started", {
    threadId: grandchild, turn: { id: "turn-grandchild", status: "inProgress", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy({ backend: "codex", threadId: grandchild }) === "running");
  for (const threadId of [root, child]) {
    expect(await setLocalThreadSettled({ backend: "codex", threadId, settled: true }))
      .toEqual({ backend: "codex", threadId, refusal: "subthread-working" });
    expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt).toBeUndefined();
  }

  ScriptedCodexTransport.notify(grandchild, "turn/completed", {
    threadId: grandchild, turn: { id: "turn-grandchild", status: "completed", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy({ backend: "codex", threadId: grandchild }) === undefined);
  const settled = await setLocalThreadSettled({ backend: "codex", threadId: child, settled: true });
  expect(settled.refusal).toBeUndefined();
  expect(settled.settledAt).toEqual(expect.any(Number));
});

it("refuses a Settle whose thread starts a turn while the owner reads the tray", async () => {
  // The busy check and the write are separated by the index read. A turn
  // that starts in that gap has already run its un-settle, so the write
  // itself must see the turn and refuse.
  ScriptedCodexTransport.reset();
  const fixture = await startDesktopOwnerFixture({ tempPrefix: "pwragent-settle-race", runtimeInstanceId: "settle-race-desktop" });
  close = fixture.close;
  owner.registry = fixture.registry;
  const { registry, overlayStore, workspace } = fixture;
  const { setLocalThreadSettled } = await import("../app-server/thread-settle-service");
  const threadId = (await registry.startThread({ backend: "codex", cwd: workspace })).threadId;

  const pending = setLocalThreadSettled({ backend: "codex", threadId, settled: true });
  ScriptedCodexTransport.notify(threadId, "turn/started", {
    threadId, turn: { id: "turn-race", status: "inProgress", items: [], error: null },
  });
  await until(() => registry.threadSettleBusy({ backend: "codex", threadId }) === "running");
  expect(await pending).toEqual({ backend: "codex", threadId, refusal: "running" });
  await delay(50);
  expect((await overlayStore.getThreadOverlayState({ backend: "codex", threadId }))?.settledAt).toBeUndefined();
});
