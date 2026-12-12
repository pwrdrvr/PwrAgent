import { expect, it } from "vitest";
import type { DependencyTurnSnapshot } from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { remoteTurnHint } from "../app-server/thread-dependency-remote-turns";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

const target = { scope: "remote", instanceId: "lab" } as const;
const thread = (threadId: string) => ({ backend: "codex" as const, threadId });
const running = (id: string): DependencyTurnSnapshot => ({
  turns: [{ id, status: "in_progress" }], ancestors: [thread("tray-" + id)],
});

function fixture(count: number, owner: (id: string) => Promise<DependencyTurnSnapshot>) {
  const store = new MemoryThreadDependencyStore();
  for (let index = 0; index < count; index++) {
    const id = String(index);
    store.register({
      id, ...thread("consumer-" + id), status: "waiting", mode: "all", onFailure: "notify",
      createdAt: 1, updatedAt: 1, evidence: [],
      conditions: [{ ...thread(id), target, when: "turn_completed", turnId: id }],
    });
  }
  const reads: string[] = [];
  const wakes: string[] = [];
  let subscribed: string[] = [];
  const coordinator = new ThreadDependencyCoordinator({
    store, now: () => 100, changed: async () => undefined,
    readThread: async () => { throw new Error("unexpected local read"); },
    readRemoteTurn: async ({ threadId }) => { reads.push(threadId); return await owner(threadId); },
    subscribeRemoteTurns: (subscriptions) => {
      const selection = subscriptions[0]?.threadSelection;
      subscribed = selection?.kind === "threads" ? selection.threads.map((ref) => ref.threadId) : [];
    },
    submit: async ({ threadId }) => { wakes.push(threadId); return { status: "started", turnId: "wake" }; },
  });
  const push = (sourceMethod: string, threadId?: string, threadIds?: string[]) => {
    const hint = remoteTurnHint({ backend: "codex", federationTarget: target, notification: {
      method: "navigation/invalidated", params: { sourceMethod, threadId, threadIds },
    } })!;
    return coordinator.handleRemoteTurnEvent(hint.instanceId, hint.selection);
  };
  return { store, coordinator, reads, wakes, push, subscribed: () => subscribed };
}

it("keeps the owner's terminal result when discovering an ancestor on restart", async () => {
  let first = true;
  const agent = fixture(1, async (id) => {
    if (!first) throw new Error("peer disconnected after first response");
    first = false;
    return { ...running(id), turns: [{ id, status: "failed" }] };
  });
  await agent.coordinator.reconcile();
  expect(agent.store.list("codex", "consumer-0")[0]).toMatchObject({ status: "delivered", outcome: "failure" });
  expect(agent.reads).toEqual(["0"]);
});

it("keeps known ancestor demand when a provider refresh cannot read the owner", async () => {
  let online = true;
  const agent = fixture(1, async (id) => {
    if (!online) throw new Error("temporarily unavailable");
    return running(id);
  });
  await agent.coordinator.reconcile();
  online = false;
  await agent.coordinator.reconcile();
  expect(agent.subscribed()).toContain("tray-0");
});

it("reads just the affected children of a bulk settlement, including non-first roots", async () => {
  const settled = new Set<string>();
  const agent = fixture(4, async (id) => ({ ...running(id), ...(settled.has(id) ? { ended: "settled" as const } : {}) }));
  await agent.coordinator.reconcile();
  agent.reads.length = 0;
  settled.add("1");
  settled.add("3");
  await agent.push("thread/settled/updated", "tray-1", ["tray-1", "tray-3"]);
  expect(agent.wakes.sort()).toEqual(["consumer-1", "consumer-3"]);
  expect(agent.reads.sort()).toEqual(["1", "3"]);
});

it("shares queued catch-up across a burst without losing a completion during a read", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let blocked = false;
  let finished = false;
  const agent = fixture(3, async (id) => {
    const snapshot = running(id);
    if (finished && id === "0") snapshot.turns[0]!.status = "completed";
    if (blocked) {
      started.resolve();
      await release.promise;
    }
    return snapshot;
  });
  await agent.coordinator.reconcile();
  agent.reads.length = 0;
  blocked = true;
  const pending = agent.push("turn/completed", "0");
  await started.promise;
  finished = true;
  const burst = [agent.push("turn/completed", "0"), agent.push("navigation/providerThreads/refreshed"),
    agent.push("turn/failed", "1"), agent.push("navigation/providerThreads/refreshed")];
  release.resolve();
  await Promise.all([pending, ...burst]);
  expect(agent.wakes).toEqual(["consumer-0"]);
  expect(agent.reads.sort()).toEqual(["0", "0", "1", "2"]);
});

it("checks one worker once when a parent change and its failure arrive together", async () => {
  let failed = false;
  const agent = fixture(4, async (id) => {
    const snapshot = running(id);
    if (failed && id === "0") snapshot.turns[0]!.status = "failed";
    return snapshot;
  });
  await agent.coordinator.reconcile();
  agent.reads.length = 0;
  failed = true;
  await Promise.all([agent.push("thread/parent/cleared", "tray-0"), agent.push("turn/failed", "0")]);
  expect(agent.reads).toEqual(["0"]);
  expect(agent.wakes).toEqual(["consumer-0"]);
});
