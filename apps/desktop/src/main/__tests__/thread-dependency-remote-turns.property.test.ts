import fc from "fast-check";
import { expect, it } from "vitest";
import type { AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import { dependencyTurnSnapshot, readRemoteDependencyTurn } from "../app-server/thread-dependencies-federation";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";
import { schemaCompleteRecord } from "./helpers/schema-arbitrary";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const worker = { backend: "codex", threadId: "worker" } as const;
const target = { scope: "remote", instanceId: "lab" } as const;
const condition = { ...worker, target, when: "turn_completed" } as const;
const terminal = fc.constantFrom("completed" as const, "failed" as const, "interrupted" as const, "cancelled" as const);

it("round trips only provider order, IDs, status and end state across both projections", () => {
  const turn = schemaCompleteRecord<AppServerThreadTurnMetadata>({
    id: fc.uuid(), status: fc.oneof(terminal, fc.constant("in_progress" as const)), rootTurnId: fc.uuid(),
    startedAt: fc.nat(), completedAt: fc.nat(), durationMs: fc.nat(),
  });
  fc.assert(fc.property(fc.array(turn, { minLength: 1 }), fc.uuid(), fc.constantFrom("settled" as const, "archived" as const),
    (turns, activeTurnId, ended) => {
      const sent = dependencyTurnSnapshot({ turns, activeTurnId, ended });
      const expected = { turns: turns.map(({ id, status }) => ({ id, status })), activeTurnId, ended };
      expect(sent).toEqual(expected);
      expect(dependencyTurnSnapshot({ ...sent, turns: turns.map((entry) => ({ ...entry, text: "private" })) })).toEqual(expected);
    }), { numRuns: 20 });
});

it("refuses unknown, disconnected, older and underprivileged owners before sending any requests", async () => {
  const runtime = {
    connectedPeerTargets: () => [],
    remoteTargetSupportsCapability: () => true,
    remoteBackend: () => { throw new Error("unexpected RPC"); },
  };
  await expect(readRemoteDependencyTurn({ ...runtime, connectedOwnerGrants: () => undefined }, condition)).rejects.toThrow("disconnected");
  await expect(readRemoteDependencyTurn({ ...runtime, connectedOwnerGrants: () => ["turn_control"] }, condition)).rejects.toThrow("Update");
  await expect(readRemoteDependencyTurn({ ...runtime, connectedOwnerGrants: () => ["thread_dependency_turns_v1"] }, condition))
    .rejects.toThrow("event subscriptions");
});

it("converges once on the pinned outcome across delayed reads, dropped pushes, duplicates and reconnect", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), terminal, fc.boolean(), fc.boolean(), async (scheduler, status, drop, explicit) => {
    const store = new MemoryThreadDependencyStore();
    let finished = false;
    let wakes = 0;
    const coordinator = new ThreadDependencyCoordinator({
      store, now: () => 100, changed: async () => undefined,
      readThread: async () => ({ turns: [], prs: [] }),
      readRemoteTurn: async () => scheduler.schedule(Promise.resolve({
        turns: finished ? [{ id: "watched", status }, { id: "later", status: "completed" as const }]
          : [{ id: "watched", status: "in_progress" as const }],
      }), "owner snapshot"),
      submit: async () => {
        wakes++;
        return { status: "started", turnId: "wake" };
      },
    });
    let done = false;
    const run = (async () => {
      await coordinator.manage({ action: "create", backend: "codex", threadId: "parent",
        conditions: [{ ...condition, ...(explicit ? { turnId: "watched" } : {}) }] });
      await Promise.all([
        coordinator.handleRemoteTurnEvent("lab"),
        scheduler.schedule(Promise.resolve(), "worker finishes").then(async () => {
          finished = true;
          if (!drop) await coordinator.handleRemoteTurnEvent("lab", worker);
        }),
        coordinator.handleThreadEvent(worker, { id: "watched", status: "completed" }),
      ]);
      await coordinator.handleRemoteTurnEvent("lab");
      await coordinator.handleRemoteTurnEvent("lab", worker);
    })().finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await run;
    expect(wakes).toBe(1);
    expect(store.list("codex", "parent")[0]).toMatchObject({
      status: "delivered", outcome: status === "completed" ? "success" : "failure",
      evidence: [{ reason: `Turn watched ${status}` }],
    });
  }), { numRuns: dstRunCount(8) });
});

it.each([8, 16, 32])("reads one pinned turn on reconnect for %i waiting consumers and skips unrelated peers", async (count) => {
  const store = new MemoryThreadDependencyStore();
  for (let i = 0; i < count * 2; i++) {
    const instanceId = i < count ? "lab" : "other";
    store.register({
      id: String(i), backend: "codex", threadId: "parent-" + i, status: "waiting", mode: "all", onFailure: "notify",
      createdAt: 1, updatedAt: 1, evidence: [],
      conditions: [{ ...condition, target: { ...target, instanceId }, turnId: "watched" }],
    });
  }
  let finished = false;
  const reads: string[] = [];
  let wakes = 0;
  const coordinator = new ThreadDependencyCoordinator({
    store, now: () => 100, changed: async () => undefined,
    readThread: async () => { throw new Error("unexpected local read"); },
    readRemoteTurn: async (request) => {
      reads.push(request.target!.instanceId);
      return { turns: [{ id: "watched", status: finished ? "completed" : "in_progress" }] };
    },
    submit: async () => { wakes++; return { status: "started", turnId: "wake" }; },
  });
  await coordinator.reconcile();
  expect(reads).toEqual(["lab", "other"]);
  finished = true;
  await coordinator.handleRemoteTurnEvent("lab");
  expect(reads).toEqual(["lab", "other", "lab"]);
  expect(wakes).toBe(count);
  expect(store.active()).toHaveLength(count);
});
