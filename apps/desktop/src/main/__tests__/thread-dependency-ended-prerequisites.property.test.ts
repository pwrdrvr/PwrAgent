import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependency, ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { measureSqliteWrites } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

/**
 * Archive and Settle end a thread. The rule: once a prerequisite thread has
 * ended, no wait still waits on it. Each condition naming it is decided:
 * - marked done and a pinned turn count as met (the operator called the
 *   thread finished);
 * - a PR condition is decided by the PR this owner last saw, even after
 *   archive dropped the thread's attachments. A PR short of the milestone
 *   ends the condition as a failure.
 *
 * Before the fix, archive left every PR condition on "Waiting for a
 * primary-workspace PR" forever (the live trading-system wait on two merged,
 * green PRs read "0 of 2"), and Settle left every condition but marked done
 * waiting.
 */

const NOW = 50_000_000;
const PREREQUISITES = ["p0", "p1", "p2"] as const;
type Prerequisite = (typeof PREREQUISITES)[number];
type PrState = "none" | "open-pending" | "open-passing" | "open-failing" | "merged-passing" | "merged-unknown" | "closed";
type End = "settled" | "archived" | "none";
const KINDS = ["marked_done", "turn_completed", "ci_passed", "pr_merged", "pr_terminal", "pr_attached"] as const;
type Kind = (typeof KINDS)[number];

type Scenario = {
  prs: Record<Prerequisite, PrState>;
  ends: Record<Prerequisite, End>;
  /** A PR event reaches the waits after the PRs settle and before the threads end. */
  eventBeforeEnd: boolean;
  waits: { mode: "all" | "any"; conditions: { kind: Kind; thread: Prerequisite }[] }[];
};

const perPrerequisite = <T>(value: fc.Arbitrary<T>) =>
  fc.record({ p0: value, p1: value, p2: value }) as fc.Arbitrary<Record<Prerequisite, T>>;

const scenario: fc.Arbitrary<Scenario> = fc.record({
  prs: perPrerequisite(fc.constantFrom<PrState>("none", "open-pending", "open-passing", "open-failing", "merged-passing", "merged-unknown", "closed")),
  ends: perPrerequisite(fc.constantFrom<End>("settled", "archived", "none")),
  eventBeforeEnd: fc.boolean(),
  waits: fc.array(fc.record({
    mode: fc.constantFrom("all" as const, "any" as const),
    conditions: fc.uniqueArray(fc.record({ kind: fc.constantFrom(...KINDS), thread: fc.constantFrom(...PREREQUISITES) }),
      { minLength: 1, maxLength: 3, selector: ({ kind, thread }) => `${kind}:${thread}` }),
  }), { minLength: 1, maxLength: 3 }),
});

const prUrl = (thread: Prerequisite) => `https://github.com/example/catalog/pull/${10 + PREREQUISITES.indexOf(thread)}`;

function pr(thread: Prerequisite, state: PrState): PrSummary | undefined {
  if (state === "none") return undefined;
  const merged = state.startsWith("merged");
  const checks = state === "open-failing" ? "failing" : state.endsWith("passing") ? "passing" : "pending";
  return {
    provider: "github.com", org: "example", repo: "catalog", number: 10 + PREREQUISITES.indexOf(thread), url: prUrl(thread),
    title: thread, headSha: `${thread}-head`, checkState: checks, state: merged ? "merged" : state === "closed" ? "closed" : checks,
    lifecycleState: merged ? "merged" : state === "closed" ? "closed" : "open",
  };
}

/** What a condition on an ended thread must read, from the PR this owner last saw. */
function expected(kind: Kind, state: PrState): "satisfied" | "failed" {
  if (kind === "marked_done" || kind === "turn_completed") return "satisfied";
  if (state === "none") return "failed";
  const merged = state.startsWith("merged");
  switch (kind) {
    case "ci_passed": return state === "merged-passing" || state === "open-passing" ? "satisfied" : "failed";
    case "pr_merged": return merged ? "satisfied" : "failed";
    case "pr_terminal": return merged || state === "closed" ? "satisfied" : "failed";
    case "pr_attached": return state === "closed" ? "failed" : "satisfied";
  }
}

let db: StateDb;
let store: ThreadDependencyStore;
let tempDir: string;
let consumers = 0;

beforeEach(() => {
  // Write metrics are read when the database opens.
  vi.stubEnv("PWRAGENT_DEV_SQLITE_WRITE_METRICS", "1");
  const temp = createTempStateDb("pwragent-dependency-ended-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  store = new ThreadDependencyStore(db.raw);
});

afterEach(() => { db.close(); removeTempStateDbDir(tempDir); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

async function replay({ prs, ends, eventBeforeEnd, waits }: Scenario): Promise<void> {
  const archived = new Set<string>();
  const settled = new Set<string>();
  // Registration sees every PR open and pending, so each wait records its PR.
  const registry = new Map<string, { pr: PrSummary; fetchedAt: number }>();
  for (const thread of PREREQUISITES) {
    const open = pr(thread, prs[thread] === "none" ? "none" : "open-pending");
    if (open) registry.set(open.url, { pr: open, fetchedAt: NOW });
  }
  const runConsumers = new Set<string>();
  vi.spyOn(store, "isConsumerArchived").mockImplementation((target) => archived.has(target.threadId));
  const agent = new ThreadDependencyCoordinator({
    store,
    now: () => NOW,
    // An archived thread's attachments are gone; its PR stays in the registry.
    readThread: async (condition) => {
      const thread = condition.threadId as Prerequisite;
      if (!PREREQUISITES.includes(thread)) return { turns: [], prs: [] };
      const attached = archived.has(thread) ? undefined : registry.get(prUrl(thread));
      return { turns: [{ id: `${thread}-turn`, status: "in_progress" }], prs: attached ? [attached] : [] };
    },
    readPullRequest: async (url) => registry.get(url),
    isPrerequisiteSettled: async (target) => settled.has(target.threadId),
    submit: vi.fn(async ({ threadId }) => {
      if (!runConsumers.has(threadId)) throw new Error(`A previous run's wait fired for ${threadId}`);
      return { status: "started" as const, turnId: "continuation" };
    }),
    changed: async () => undefined,
    hasDeliveryReceipt: (item) => store.hasDeliveryReceipt(item),
  });
  const registered: ThreadDependency[] = [];
  for (const wait of waits) {
    const consumer = `consumer-${++consumers}`;
    runConsumers.add(consumer);
    const conditions: ThreadDependencyCondition[] = wait.conditions.map(({ kind, thread }) => ({ backend: "codex", threadId: thread, when: kind }));
    const { dependencies: [item] } = await agent.manage({
      action: "create", backend: "codex", threadId: consumer, conditions, mode: wait.mode, onFailure: "wait", continuation: "Go.",
    });
    registered.push(item!);
  }
  try {
    // The PRs reach their final state.
    for (const thread of PREREQUISITES) {
      const final = pr(thread, prs[thread]);
      if (final) registry.set(final.url, { pr: final, fetchedAt: NOW });
    }
    if (eventBeforeEnd) await agent.handlePrEvent(PREREQUISITES.map(prUrl));
    const before = new Map(registered.map((item) => [item.id, store.get(item.backend, item.threadId, item.id)!]));
    // Then the threads end together, before the owner hears of it: Settle
    // names its threads, and archive announces each one. A wait delivered
    // earlier keeps the evidence it fired on, so ending them one by one
    // would test the order of the events, not the rule.
    const settledNow = PREREQUISITES.filter((thread) => ends[thread] === "settled");
    const archivedNow = PREREQUISITES.filter((thread) => ends[thread] === "archived");
    for (const thread of settledNow) settled.add(thread);
    for (const thread of archivedNow) archived.add(thread);
    await agent.markSettledPrerequisitesDone(settledNow.map((threadId) => ({ backend: "codex", threadId })));
    for (const thread of archivedNow) await agent.handleThreadEvent({ backend: "codex", threadId: thread });

    for (const item of registered) {
      const was = before.get(item.id)!;
      if (was.status !== "waiting" && was.status !== "ready") continue;
      const after = store.get(item.backend, item.threadId, item.id)!;
      const evidence = after.evidence;
      const ended = item.conditions.map((condition) => ends[condition.threadId as Prerequisite] !== "none");
      // Delivery freezes the evidence that decided it.
      expect({ id: item.id, waiting: after.status === "waiting" && ended.every(Boolean) })
        .toEqual({ id: item.id, waiting: false });
      if (after.status !== "waiting" && after.status !== "ready" && after.status !== "delivered") continue;
      for (const [index, condition] of item.conditions.entries()) {
        if (!ended[index]) continue;
        const entry = evidence.find((candidate) => candidate.condition.when === condition.when && candidate.condition.threadId === condition.threadId);
        expect({ condition: `${condition.when}:${condition.threadId}`, pr: prs[condition.threadId as Prerequisite], end: ends[condition.threadId as Prerequisite], state: entry?.state })
          .toEqual({ condition: `${condition.when}:${condition.threadId}`, pr: prs[condition.threadId as Prerequisite], end: ends[condition.threadId as Prerequisite],
            state: expected(condition.when as Kind, prs[condition.threadId as Prerequisite]) });
      }
    }
  } finally {
    for (const item of registered) {
      const left = store.get(item.backend, item.threadId, item.id);
      if (left?.status === "waiting" || left?.status === "ready") {
        await agent.manage({ action: "cancel", backend: "codex", threadId: item.threadId, dependencyId: item.id });
      }
    }
  }
}

/** A coordinator over the shared store whose prerequisites p0–p2 can be archived or settled. */
function endedFixture() {
  const archived = new Set<string>();
  const settled = new Set<string>();
  const registry = new Map<string, { pr: PrSummary; fetchedAt: number }>();
  for (const thread of PREREQUISITES) registry.set(prUrl(thread), { pr: pr(thread, "open-pending")!, fetchedAt: NOW });
  vi.spyOn(store, "isConsumerArchived").mockImplementation((target) => archived.has(target.threadId));
  const agent = new ThreadDependencyCoordinator({
    store,
    now: () => NOW,
    readThread: async (condition) => {
      const thread = condition.threadId as Prerequisite;
      if (!PREREQUISITES.includes(thread)) return { turns: [], prs: [] };
      const attached = archived.has(thread) ? undefined : registry.get(prUrl(thread));
      return { turns: [], prs: attached ? [attached] : [] };
    },
    readPullRequest: async (url) => registry.get(url),
    isPrerequisiteSettled: async (target) => settled.has(target.threadId),
    submit: vi.fn(async () => ({ status: "started" as const, turnId: "continuation" })),
    changed: async () => undefined,
    hasDeliveryReceipt: (item) => store.hasDeliveryReceipt(item),
  });
  return { agent, registry, archived, settled };
}

describe("Continue After: waits on archived or settled prerequisite threads", () => {
  it("fires the reported trading-system wait: two PRs merged green, then both worker threads archived", async () => {
    // Before the fix both conditions read "Waiting for a primary-workspace PR" forever.
    await replay({
      prs: { p0: "merged-passing", p1: "merged-passing", p2: "none" },
      ends: { p0: "archived", p1: "archived", p2: "none" },
      eventBeforeEnd: false,
      waits: [{ mode: "all", conditions: [{ kind: "ci_passed", thread: "p0" }, { kind: "ci_passed", thread: "p1" }] }],
    });
  });

  it("ends a CI wait on a settled thread whose PR is still pending, as a failure", async () => {
    await replay({
      prs: { p0: "open-pending", p1: "none", p2: "none" },
      ends: { p0: "settled", p1: "none", p2: "none" },
      eventBeforeEnd: true,
      waits: [{ mode: "all", conditions: [{ kind: "ci_passed", thread: "p0" }] }],
    });
  });

  it("does not let a repairable CI failure keep a wait open after its thread is archived", async () => {
    // onFailure "wait" tolerates a CI failure a repair could clear; an archived thread repairs nothing.
    await replay({
      prs: { p0: "open-failing", p1: "none", p2: "none" },
      ends: { p0: "archived", p1: "none", p2: "none" },
      eventBeforeEnd: true,
      waits: [{ mode: "all", conditions: [{ kind: "ci_passed", thread: "p0" }] }],
    });
  });

  it("counts a pending turn on an archived thread as met", async () => {
    await replay({
      prs: { p0: "none", p1: "none", p2: "none" },
      ends: { p0: "archived", p1: "none", p2: "none" },
      eventBeforeEnd: false,
      waits: [{ mode: "all", conditions: [{ kind: "turn_completed", thread: "p0" }, { kind: "marked_done", thread: "p0" }] }],
    });
  });

  it("waits for a fresh read before deciding a settled thread's open PR", async () => {
    // A settled thread's PR is still polled. Deciding from a minute-old read
    // could fire a CI wait on a green that a newer push replaced.
    const { agent, registry, settled } = endedFixture();
    const { dependencies: [wait] } = await agent.manage({ action: "create", backend: "codex", threadId: "consumer-fresh",
      conditions: [{ backend: "codex", threadId: "p0", when: "ci_passed" }], continuation: "Go." });
    registry.set(prUrl("p0"), { pr: pr("p0", "open-passing")!, fetchedAt: NOW - 5 * 60_000 });
    settled.add("p0");
    await agent.markSettledPrerequisitesDone([{ backend: "codex", threadId: "p0" }]);
    expect(store.get("codex", "consumer-fresh", wait!.id)!.status).toBe("waiting");
    registry.set(prUrl("p0"), { pr: pr("p0", "open-pending")!, fetchedAt: NOW });
    await agent.handlePrEvent(prUrl("p0"));
    expect(store.get("codex", "consumer-fresh", wait!.id)).toMatchObject({ status: "delivered", outcome: "failure" });
  });

  it("budgets the writes Archive adds: one decision per wait naming the thread", async () => {
    {
      const { agent, registry, archived } = endedFixture();
      for (const threadId of ["consumer-budget-1", "consumer-budget-2"]) {
        await agent.manage({ action: "create", backend: "codex", threadId,
          conditions: [{ backend: "codex", threadId: "p0", when: "ci_passed" }], continuation: "Go." });
      }
      registry.set(prUrl("p0"), { pr: pr("p0", "merged-passing")!, fetchedAt: NOW });
      archived.add("p0");
      const { writes: idle } = await measureSqliteWrites(async () => {
        await agent.handleThreadEvent({ backend: "codex", threadId: "p1" });
      });
      expect(idle.commits).toBe(0);
      const { writes } = await measureSqliteWrites(async () => {
        await agent.handleThreadEvent({ backend: "codex", threadId: "p0" });
      });
      expectSqliteWriteBudget({
        scenario: "thread-dependency-archived-prerequisite",
        note: "Archiving a thread two CI waits name, its PR merged green: each wait is decided (ready), claimed and delivered. Archiving a thread no wait names writes nothing. Operator-paced, so ~0 MB/day idle.",
        writes,
      });
    }
  });

  it("decides every condition naming an ended thread", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
  });
});
