import fc from "fast-check";
import { expect, it } from "vitest";
import type { AppServerThreadTurnMetadata } from "@pwragent/shared/contracts/normalized-app-server";
import { dependencyTurnSnapshot, readRemoteDependencyTurn } from "../app-server/thread-dependencies-federation";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";
import { schemaCompleteRecord } from "./helpers/schema-arbitrary";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("forwards only the failure details of the pinned turn across both projections", () => {
  const error = { turnId: "turn", category: "refusal" as const, message: "Request refused", errorCode: "cyber_policy" };
  const turn = { id: "turn", status: "failed" as const, error: { ...error, stack: "private" } };
  const sent = dependencyTurnSnapshot({ turns: [turn] });
  expect(dependencyTurnSnapshot(sent).turns).toEqual([{ id: "turn", status: "failed", error }]);
});

const worker = { backend: "codex", threadId: "worker" } as const;
const target = { scope: "remote", instanceId: "lab" } as const;
const condition = { ...worker, target, when: "turn_completed" } as const;
const terminal = fc.constantFrom("completed" as const, "failed" as const, "interrupted" as const, "cancelled" as const);

it("round trips provider order, IDs, status, end state and ancestor identities across both projections", () => {
  const turn = schemaCompleteRecord<AppServerThreadTurnMetadata>({
    id: fc.uuid(), status: fc.oneof(terminal, fc.constant("in_progress" as const)), rootTurnId: fc.uuid(),
    startedAt: fc.nat(), completedAt: fc.nat(), durationMs: fc.nat(),
    error: schemaCompleteRecord<NonNullable<AppServerThreadTurnMetadata["error"]>>({
      turnId: fc.uuid(), message: fc.uuid(), category: fc.constant("refusal" as const), errorCode: fc.constant("cyber_policy"),
      codexErrorInfo: fc.constant("cyber_policy"), occurredAt: fc.nat(), httpStatusCode: fc.constant(403),
    }),
  });
  fc.assert(fc.property(fc.array(turn, { minLength: 1 }), fc.uuid(), fc.constantFrom("settled" as const, "archived" as const),
    (turns, activeTurnId, ended) => {
      const ancestors = [{ ...worker, threadId: "tray", privateText: "private" }];
      const sent = dependencyTurnSnapshot({ turns, activeTurnId, ended, ancestors });
      const expected = { turns: turns.map(({ id, status, error }) => ({
        id, status, ...(status === "failed" ? { error: { ...error, turnId: id } } : {}),
      })), activeTurnId, ended,
        ancestors: [{ backend: "codex", threadId: "tray" }] };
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
      evidence: [status === "failed" ? {
        reason: "Turn watched failed [error] The backend failed the turn without reporting a reason.",
        turnError: { turnId: "watched", category: "error" },
      } : { reason: `Turn watched ${status}` }],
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

it.each([1, 10])("bounds recovery after a terminal hint with %i owner read failures", async (failures) => {
  const store = new MemoryThreadDependencyStore();
  let reads = 0;
  let terminalHint = false;
  const coordinator = new ThreadDependencyCoordinator({
    store, now: () => 100, changed: async () => undefined,
    readThread: async () => ({ turns: [], prs: [] }),
    readRemoteTurn: async () => {
      if (terminalHint && ++reads <= failures) throw new Error("transient RPC failure");
      return { turns: [{ id: "watched", status: terminalHint ? "failed" : "in_progress" }] };
    },
    submit: async () => ({ status: "started", turnId: "wake" }),
  });
  await coordinator.manage({ action: "create", backend: "codex", threadId: "parent", conditions: [condition] });
  terminalHint = true;
  await coordinator.handleRemoteTurnEvent("lab", worker);
  expect(reads).toBe(2);
  expect(store.list("codex", "parent")[0]).toMatchObject(failures === 1
    ? { status: "delivered", outcome: "failure" }
    : { status: "waiting", evidence: [{ reason: expect.stringContaining("transient RPC failure") }] });
});

it.each(["startup", "reconnect"])("keeps local cancellation independent of slow %s reads and discards stale results", async (phase) => {
  const store = new MemoryThreadDependencyStore();
  const parent = { backend: "codex", threadId: "parent" } as const;
  for (let i = 0; i < 32; i++) {
    store.register({
      id: String(i), ...parent, status: "waiting", mode: "all", onFailure: "notify",
      createdAt: 1, updatedAt: 1, evidence: [], conditions: [{ ...condition, turnId: String(i) }],
    });
  }
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let slow = phase === "startup";
  let pending = 0;
  let peak = 0;
  let wakes = 0;
  const coordinator = new ThreadDependencyCoordinator({
    store, now: () => 100, changed: async () => undefined,
    readThread: async () => ({ turns: [], prs: [] }),
    readRemoteTurn: async ({ turnId }) => {
      if (slow) {
        peak = Math.max(peak, ++pending);
        started.resolve();
        await gate.promise;
        pending--;
      }
      return { turns: [{ id: turnId!, status: slow ? "completed" : "in_progress" }] };
    },
    submit: async () => { wakes++; return { status: "started", turnId: "wake" }; },
  });
  if (!slow) await coordinator.reconcile();
  slow = true;
  const catchingUp = phase === "startup" ? coordinator.reconcile() : coordinator.handleRemoteTurnEvent("lab");
  await started.promise;
  const cancelled = coordinator.manage({ action: "cancel", ...parent, dependencyId: "0" });
  const listed = coordinator.manage({ action: "list", ...parent });
  const responsive = await Promise.race([listed.then(() => true), new Promise<boolean>((resolve) => setImmediate(() => resolve(false)))]);
  gate.resolve();
  await Promise.all([catchingUp, cancelled, listed]);
  expect(responsive).toBe(true);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  expect(store.get("codex", parent.threadId, "0")?.status).toBe("cancelled");
  expect(wakes).toBe(31);
});
