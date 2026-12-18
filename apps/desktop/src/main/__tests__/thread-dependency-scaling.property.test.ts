import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { indexPossiblePrRenames, isSameNumberInAnotherRepository } from "../pr-status/forge-reference";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

afterEach(() => { vi.unstubAllGlobals(); });

function wait(id: number, count = 1): ThreadDependency {
  const conditions = Array.from({ length: count }, (_, index) => ({
    backend: "codex" as const, threadId: `worker-${index}`, when: "ci_passed" as const,
    prUrl: `https://github.com/team/project/pull/${id + index}`,
  }));
  return {
    id: String(id), backend: "acp:antigravity", threadId: `parent-${id}`, conditions,
    status: "waiting", mode: "all", onFailure: "notify", continuation: "Review.",
    createdAt: 1, updatedAt: 1, evidence: conditions.map((condition) => ({
      condition, state: "waiting", observedAt: 1, reason: "Waiting for CI to pass", prUrl: condition.prUrl,
    })),
  };
}

function fixture() {
  const store = new MemoryThreadDependencyStore();
  const readThread = vi.fn(async () => ({ turns: [], prs: [] }));
  const changed = vi.fn(async () => undefined);
  const confirmConsumerIdle = vi.fn(async () => true);
  const submit = vi.fn(async (): Promise<{ status: "busy" | "started" }> => ({ status: "busy" }));
  const agent = new ThreadDependencyCoordinator({
    store, readThread, changed, submit, confirmConsumerIdle, resolvePrUrl: async () => undefined,
  });
  return { store, agent, readThread, changed, confirmConsumerIdle, submit };
}

it("matches a PR batch without parsing every wait against every URL", async () => {
  const size = 16;
  const batch = 16;
  const { store, agent, readThread, changed } = fixture();
  for (let id = 1; id <= size; id++) store.register(wait(id));
  let parses = 0;
  vi.stubGlobal("URL", class extends URL {
    constructor(...args: ConstructorParameters<typeof URL>) {
      parses++;
      super(...args);
    }
  });
  const urls = Array.from({ length: batch }, (_, i) => `https://github.com/other/repo/pull/${size + i + 1}`);
  await agent.handlePrEvent(urls);
  expect(readThread).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  expect(parses).toBeLessThanOrEqual(batch + 2 * size);
  // A possible rename (same provider and number) still has to be checked.
  await agent.handlePrEvent("https://github.com/other/repo/pull/1");
  expect(readThread).toHaveBeenCalledTimes(1);
});

it("visits each busy consumer a bounded number of times on recovery", async () => {
  const size = 16;
  const { store, agent, submit, confirmConsumerIdle } = fixture();
  store.archivedThreads.add("codex:worker-0");
  for (let id = 1; id <= size; id++) store.register(wait(id));
  await agent.reconcile();
  submit.mockResolvedValue({ status: "started" });
  let visits = 0;
  const active = store.active.bind(store);
  store.active = () => active().map((item) => ({
    ...item, get threadId() { visits++; return item.threadId; },
  }));
  await agent.reconcile();
  expect(confirmConsumerIdle).toHaveBeenCalledTimes(size);
  expect(submit).toHaveBeenCalledTimes(2 * size);
  expect(visits).toBeLessThanOrEqual(6 * size);
});

it("reads prior evidence linearly for an archived worker group", async () => {
  const size = 16;
  const { store, agent, readThread, changed } = fixture();
  const group = wait(1, size);
  for (const condition of group.conditions) store.archivedThreads.add("codex:" + condition.threadId);
  store.register(group);
  let visits = 0;
  const active = store.active.bind(store);
  store.active = () => active().map((item) => ({
    ...item, evidence: item.evidence.map((entry) => ({
      ...entry, get condition() { visits++; return entry.condition; },
    })),
  }));
  await agent.reconcile();
  expect(readThread).toHaveBeenCalledTimes(size);
  expect(changed).toHaveBeenCalledTimes(4);
  expect(visits).toBeLessThanOrEqual(8 * size);
});

it("matches the pairwise rename rule across hosts, numbers, duplicate URLs and repository aliases", () => {
  const url = fc.constantFrom("invalid", "https://github.com/org/old/pull/1", "https://github.com/ORG/OLD/pull/1",
    "https://github.com/org/new/pull/1", "https://github.com/org/new/pull/2",
    "https://gitlab.com/org/repo/-/merge_requests/1", "https://gitlab.com/org/subgroup/new/-/merge_requests/1");
  fc.assert(fc.property(fc.array(url, { maxLength: 16 }), url, (observed, candidate) => {
    const expected = observed.some((other) => isSameNumberInAnotherRepository(other, candidate));
    expect(indexPossiblePrRenames(observed)(candidate)).toBe(expected);
  }));
});
