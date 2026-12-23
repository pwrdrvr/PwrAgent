import { readFileSync } from "node:fs";
import { setImmediate as settle } from "node:timers/promises";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { TurnEventObservers, type TurnEventObserver } from "../app-server/turn-event-observer";
import { registryModules } from "../app-server/backend-registry-wiring";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import type { StateDb } from "../state/state-db";
import { registryWithInMemoryStore } from "./helpers/registry-in-memory-fixture";

const databases: StateDb[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const notification = (method: string, threadId = "fixture"): AgentEvent => ({
  backend: "codex", notification: { method, params: { threadId } },
} as AgentEvent);

it("registers the complete fixed domain order and retires the hub", async () => {
  const registry = registryWithInMemoryStore(databases);
  try {
    expect(registryModules(registry).turnEventObservers.observers.map(observer => observer.name)).toEqual([
      "review-forwarding", "message-context", "review-output", "monitor-activity", "directory-lifecycle",
      "thread-state", "turn-started", "usage-terminal-barrier", "mcp-terminal", "terminal-requests",
      "forge-terminal", "usage-terminal", "terminal-resources", "review-terminal", "terminal-activity",
      "review-boundary", "workspace-boundary", "terminal-modes", "runtime-terminal", "terminal-queue",
      "turn-failure", "monitor-terminal", "turn-status", "workspace-status", "status-queue",
      "request-resolution", "runtime-settled", "usage-accounting", "monitor-accounting",
      "turn-notifications", "usage-finish", "review-metadata", "turn-listeners",
    ]);
    const registrySource = readFileSync(new URL("../app-server/backend-registry.ts", import.meta.url), "utf8");
    expect(registrySource).not.toContain("emitAfterLiveThreadUsageRegistration");
  } finally { await registry.close(); }
});

it("executes only applicable handlers in order and propagates consumed deliveries", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("turn/started", "turn/completed", "turn/failed", "turn/cancelled", "thread/status/changed", "item/updated"),
    fc.array(fc.constantFrom("all", "start", "terminal", "status"), { minLength: 1, maxLength: 16, size: "max" }),
    fc.nat(16), fc.boolean(),
    async (method, stages, stopAt, throws) => {
      const log: number[] = [], failure = new Error("Contrived observer failure");
      const applicable = (kind: string) => kind === "all" || kind === "start" && method === "turn/started"
        || kind === "terminal" && ["turn/completed", "turn/failed", "turn/cancelled"].includes(method)
        || kind === "status" && method === "thread/status/changed";
      const expected = stages.flatMap((kind, i) => applicable(kind) ? [i] : []);
      const stopped = expected.indexOf(stopAt);
      // Nothing repeats a turn's end, so a failed step must not hide it from
      // the steps after it, the last of which tells viewers.
      const terminal = ["turn/completed", "turn/failed", "turn/cancelled"].includes(method);
      if (stopped >= 0 && !(throws && terminal)) expected.splice(stopped + 1);
      const observers: TurnEventObserver[] = stages.map((kind, index) => ({
        name: `fixture-${index}`,
        [kind === "all" ? "onEvent" : kind === "start" ? "onTurnStarted" : kind === "terminal" ? "onTurnTerminal" : "onStatusChanged"]: async () => {
          log.push(index);
          if (index === stopAt) { if (throws) throw failure; return false; }
        },
      }));
      const work = new TurnEventObservers(observers).run(notification(method), undefined, undefined);
      if (stopped >= 0 && throws) await expect(work).rejects.toBe(failure);
      else await work;
      expect(log).toEqual(expected);
    },
  ));
});

it("awaits each delivery's effects while allowing another delivery to finish", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async scheduler => {
    const log: string[] = [];
    let entered!: () => void;
    const ingress = new Promise<void>(resolve => { entered = resolve; });
    const pipeline = new TurnEventObservers([
      { name: "gate", onEvent: async delivery => {
        const threadId = "threadId" in delivery.event.notification.params ? delivery.event.notification.params.threadId : undefined;
        if (threadId === "first") {
          entered();
          await scheduler.schedule(Promise.resolve(), "first bookkeeping");
        }
        delivery.lifecycleTurnId = typeof threadId === "string" ? threadId : undefined;
      } },
      { name: "observe", onEvent: delivery => { log.push(delivery.lifecycleTurnId!); } },
    ]);
    const first = pipeline.run(notification("turn/started", "first"), undefined, undefined);
    await ingress;
    await pipeline.run(notification("turn/completed", "second"), undefined, undefined);
    expect(log).toEqual(["second"]);
    await scheduler.waitAll();
    await first;
    await settle();
    expect(log).toEqual(["second", "first"]);
  }));
});

// On 2026-12-23 a full disk failed a Claude turn. The turn's usage could not be
// written either, and that error kept `turn/failed` from every viewer.
it("reports a failed turn to viewers and later reads when none of its bookkeeping can be saved", async () => {
  const registry = registryWithInMemoryStore(databases);
  try {
    const { stores } = registry.context;
    const full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    vi.spyOn(stores.usage, "completeThreadUsageTurn").mockRejectedValue(full);
    vi.spyOn(SqliteOverlayStore.prototype, "appendTurnFailure").mockRejectedValue(full);
    const threadId = "588c8c10-0000-4000-8000-000000000001";
    const message = "The disk is full (ENOSPC).";
    const seen: string[] = [];
    registry.onEvent((event) => { seen.push(event.notification.method); });
    const { claudeBackend } = registry as unknown as { claudeBackend: {
      options: { emit: (event: AgentEvent) => Promise<void> };
      readThread: () => Promise<unknown>;
    } };
    vi.spyOn(claudeBackend, "readThread").mockResolvedValue({
      entries: [], messages: [], threadStatus: "idle", pagination: { supportsPagination: false, hasPreviousPage: false },
    });
    await claudeBackend.options.emit({ backend: "claude", notification: { method: "turn/failed", params: {
      threadId, turnId: "turn", turn: { id: "turn", status: "failed", error: { message } },
    } } } as AgentEvent).catch(() => undefined);

    expect(seen).toContain("turn/failed");
    expect(await registry.readThread({ backend: "claude", threadId })).toMatchObject({
      lastError: { turnId: "turn", message },
      replay: { entries: [{ id: "turn-failed:turn", summary: "Turn failed" }] },
    });
  } finally {
    vi.restoreAllMocks();
    await registry.close();
  }
});

it("releases the ended turn by its id when an earlier observer could not tell a review's parent", async () => {
  const registry = registryWithInMemoryStore(databases);
  try {
    const { managedReviewService } = registryModules(registry);
    const service = managedReviewService as unknown as {
      findActiveReviewSubAgentForTerminal: () => unknown; releaseNativeReviewParent: () => Promise<void>;
    };
    vi.spyOn(service, "findActiveReviewSubAgentForTerminal").mockReturnValue({
      record: { mode: "native", backend: "codex", reviewThreadId: "review", parentThreadId: "parent", turnId: "turn" },
    });
    vi.spyOn(service, "releaseNativeReviewParent").mockRejectedValue(new Error("database or disk is full"));
    const { threadTurnQueue, emit } = registry as unknown as {
      threadTurnQueue: { releaseThread: (params: unknown) => Promise<void> }; emit: (event: AgentEvent) => Promise<void>;
    };
    const release = vi.spyOn(threadTurnQueue, "releaseThread").mockResolvedValue();

    await emit.call(registry, { backend: "codex", notification: { method: "turn/failed", params: {
      threadId: "review", turnId: "turn", turn: { id: "turn", status: "failed", error: { message: "Failed" } },
    } } } as AgentEvent).catch(() => undefined);

    expect(release).toHaveBeenCalledWith(expect.objectContaining({ threadId: "review", turnId: "turn", status: "turn/failed" }));
  } finally {
    vi.restoreAllMocks();
    await registry.close();
  }
});
