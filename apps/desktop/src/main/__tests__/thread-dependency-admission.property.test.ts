import fc from "fast-check";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { disposeDesktopAppServerService, initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { getPrStatusKey } from "../app-server/thread-pull-request-summaries";
import { installTestOwnerHost } from "../shell/testing/owner-host-fixture";
import { MemoryThreadDependencyStore } from "./helpers/memory-thread-dependency-store";

beforeAll(installTestOwnerHost);
afterEach(disposeDesktopAppServerService);

const parent = { backend: "acp:antigravity", threadId: "coordinator" } as const;
const worker = { backend: "codex", threadId: "worker" } as const;
const pr: PrSummary = {
  provider: "github.com", org: "fixture", repo: "repo", number: 1,
  url: "https://github.com/fixture/repo/pull/1", lifecycleState: "open",
  state: "passing", checkState: "passing", headSha: "a".repeat(40),
};

function ciGates(service: ReturnType<typeof initializeDesktopAppServerService>):
  Pick<ConstructorParameters<typeof ThreadDependencyCoordinator>[0], "stackHold" | "currentCiHold"> {
  return {
    stackHold: (...args) => service["dependencyCiHold"](...args),
    currentCiHold: (...args) => service["currentDependencyCiHold"](...args),
  };
}

type Status = "passing" | "pending" | "failing" | "missing";
type Event = "restart" | "idle" | "duplicate";

// An archive ends the wait against the owner's last observation. Only a
// known refusal can be retried. The same rule applies at turn admission.
async function replay(status: Status, events: Event[]) {
  const service = initializeDesktopAppServerService();
  const registry = service["prStatusRegistry"];
  const store = new MemoryThreadDependencyStore();
  let busy = true;
  let starts = 0;
  const key = getPrStatusKey(pr);
  registry.set(key, { pr, fetchedAt: Date.now() });
  const create = () => new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [...registry.values()] }),
    readPullRequest: async () => registry.get(key),
    ...ciGates(service),
    submit: async (request) => {
      expect(request).toMatchObject(parent);
      if (busy || !await request.canAdmit?.()) return { status: "busy" };
      starts++;
      return { status: "started", turnId: "continuation" };
    },
    changed: async () => undefined,
  });
  let agent = create();
  const { dependencies: [wait] } = await agent.manage({
    ...parent, action: "create", continuation: "Review the worker result.",
    conditions: [{ ...worker, when: "ci_passed", prUrl: pr.url, headSha: pr.headSha }],
  });
  expect(wait?.status).toBe("ready");
  store.archivedThreads.add("codex:worker");
  if (status === "missing") registry.delete(key);
  else registry.set(key, { pr: { ...pr, state: status, checkState: status }, fetchedAt: Date.now() - 120_000 });
  await agent.handleThreadEvent(worker);
  busy = false;
  for (const event of events) {
    if (event === "restart") {
      agent = create();
      await agent.reconcile();
    } else if (event === "idle") await agent.handleThreadEvent(parent, undefined, true);
    else await agent.handleThreadEvent(worker);
  }
  await agent.handleThreadEvent(parent, undefined, true);
  expect({ starts, wait: store.list(parent.backend, parent.threadId)[0] }).toMatchObject({
    starts: 1, wait: { status: "delivered", outcome: status === "passing" ? "success" : "failure" },
  });
}

it("resumes a busy Antigravity parent after the archived worker's green ages out", () => replay("passing", ["idle"]));
it("reports archive before CI passed after restart", () => replay("pending", ["restart"]));
it("reports archive when the worker PR has left the registry", () => replay("missing", ["restart"]));
it("admits each archive decision once across idle, replay and restart", async () => {
  const status = fc.constantFrom<Status>("passing", "pending", "failing", "missing");
  const events = fc.array(fc.constantFrom<Event>("restart", "idle", "duplicate"), { maxLength: 8 });
  await fc.assert(fc.asyncProperty(status, events, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it.each(["restore", "new head", "changed checks", "new pending head"] as const)("rechecks an archive decision before starting a turn after %s", async (change) => {
  const service = initializeDesktopAppServerService();
  const registry = service["prStatusRegistry"];
  const store = new MemoryThreadDependencyStore();
  const key = getPrStatusKey(pr);
  const original: PrSummary = change === "new pending head" ? { ...pr, state: "pending", checkState: "pending" } : pr;
  registry.set(key, { pr: original, fetchedAt: Date.now() - 120_000 });
  store.archivedThreads.add("codex:worker");
  let admitted: boolean | undefined;
  const agent = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    readPullRequest: async () => registry.get(key),
    ...ciGates(service),
    submit: async (request) => {
      if (change === "restore") store.archivedThreads.clear();
      else registry.set(key, { fetchedAt: Date.now(), pr: change === "changed checks"
        ? { ...original, checkState: "failing" } : { ...original, headSha: "b".repeat(40) } });
      admitted = await request.canAdmit?.();
      return { status: admitted ? "started" : "busy" };
    },
    changed: async () => undefined,
  });
  await agent.manage({
    ...parent, action: "create", continuation: "Review the worker result.",
    conditions: [{ ...worker, when: "ci_passed", prUrl: pr.url }],
  });
  expect(admitted).toBe(false);
});

it("reports a settled worker's pending checks even with onFailure wait", async () => {
  const service = initializeDesktopAppServerService();
  const registry = service["prStatusRegistry"];
  const key = getPrStatusKey(pr);
  registry.set(key, { pr: { ...pr, state: "pending", checkState: "pending" }, fetchedAt: Date.now() });
  const agent = new ThreadDependencyCoordinator({
    store: new MemoryThreadDependencyStore(),
    readThread: async () => ({ turns: [], prs: [...registry.values()] }),
    readPullRequest: async () => registry.get(key),
    isPrerequisiteSettled: async () => true,
    ...ciGates(service),
    submit: async (request) => ({ status: await request.canAdmit?.() ? "started" : "busy" }),
    changed: async () => undefined,
  });
  const { dependencies } = await agent.manage({
    ...parent, action: "create", continuation: "Review the worker result.", onFailure: "wait",
    conditions: [{ ...worker, when: "ci_passed", prUrl: pr.url }],
  });
  expect(dependencies[0]).toMatchObject({ status: "delivered", outcome: "failure" });
});

it("refreshes only the live PR when the other worker in an all wait was archived", async () => {
  const store = new MemoryThreadDependencyStore();
  const other = { ...worker, threadId: "active" };
  const activePr = { ...pr, number: 2, url: "https://github.com/fixture/repo/pull/2" };
  let now = 1;
  const refresh = vi.fn();
  const agent = new ThreadDependencyCoordinator({
    store, now: () => now, refreshPrStatus: refresh,
    readThread: async (condition) => ({ turns: [], prs: [{ pr: condition.threadId === worker.threadId ? pr : activePr, fetchedAt: 1 }] }),
    readPullRequest: async () => ({ pr, fetchedAt: 1 }),
    submit: async () => ({ status: "busy" }),
    changed: async () => undefined,
  });
  await agent.manage({
    ...parent, action: "create", continuation: "Review the worker results.",
    conditions: [{ ...worker, when: "ci_passed" }, { ...other, when: "ci_passed" }],
  });
  now += 120_000;
  store.archivedThreads.add("codex:worker");
  await agent.handleThreadEvent(parent, undefined, true);
  expect(refresh).toHaveBeenCalledExactlyOnceWith({ check: [activePr.url], read: [activePr.url] });
});

it.each(["first", "second"] as const)("rejects a superseded archive decision during the %s stack read", async (which) => {
  const service = initializeDesktopAppServerService();
  const registry = service["prStatusRegistry"];
  const store = new MemoryThreadDependencyStore();
  const other = { ...pr, number: 2, url: "https://github.com/fixture/repo/pull/2" };
  const conditions = [pr, other].map((pull) => {
    const threadId = "worker-" + pull.number;
    store.archivedThreads.add("codex:" + threadId);
    registry.set(getPrStatusKey(pull), { pr: pull, fetchedAt: Date.now() - 120_000 });
    return { ...worker, threadId, when: "ci_passed" as const, prUrl: pull.url };
  });
  let admitting = false;
  let changed = false;
  const stack = vi.spyOn(service as unknown as { prStackHold(pr: PrSummary): Promise<string | undefined> }, "prStackHold")
    .mockImplementation(async (pull) => {
      if (admitting && pull.number === (which === "first" ? 1 : 2)) {
        changed = true;
        const replacement: PrSummary = which === "first" ? { ...pr, headSha: "b".repeat(40) } : { ...pr, checkState: "failing" };
        registry.set(getPrStatusKey(pr), { pr: replacement, fetchedAt: Date.now() });
      }
      return undefined;
    });
  let starts = 0;
  const agent = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    readPullRequest: async (url) => registry.get(getPrStatusKey(url === pr.url ? pr : other)),
    ...ciGates(service),
    submit: async (request) => {
      admitting = true;
      if (!await request.canAdmit?.()) return { status: "busy" };
      starts++;
      return { status: "started" };
    },
    changed: async () => undefined,
  });
  try {
    await agent.manage({ ...parent, action: "create", conditions, continuation: "Review." });
    expect({ changed, starts, active: store.active().length }).toEqual({ changed: true, starts: 0, active: 1 });
  } finally {
    stack.mockRestore();
  }
});

it.each(["settlement undone", "checks passed during settlement read"] as const)("keeps a repair wait live after a race: %s", async (race) => {
  const service = initializeDesktopAppServerService();
  const store = new MemoryThreadDependencyStore();
  let claiming = false;
  let starts = 0;
  const registry = service["prStatusRegistry"];
  const key = getPrStatusKey(pr);
  registry.set(key, { pr: { ...pr, state: "pending", checkState: "pending" }, fetchedAt: Date.now() });
  const agent = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [...registry.values()] }),
    readPullRequest: async () => registry.get(key),
    isPrerequisiteSettled: async () => {
      if (!claiming) return true;
      if (race === "settlement undone") return false;
      registry.set(key, { pr, fetchedAt: Date.now() });
      return true;
    },
    ...ciGates(service),
    changed: async (item) => { if (item.status === "dispatching") claiming = true; },
    submit: async (request) => {
      if (!await request.canAdmit?.()) return { status: "busy" };
      starts++;
      return { status: "started" };
    },
  });
  await agent.manage({ ...parent, action: "create", onFailure: "wait", continuation: "Review.",
    conditions: [{ ...worker, when: "ci_passed", prUrl: pr.url }] });
  expect({ claiming, starts, active: store.active().length }).toEqual({ claiming: true, starts: 0, active: 1 });
  registry.set(key, { pr, fetchedAt: Date.now() });
  await agent.handlePrEvent(pr.url);
  expect(starts).toBe(1);
  expect(store.list(parent.backend, parent.threadId)[0]).toMatchObject({ status: "delivered", outcome: "success" });
});

it("retries an unavailable archive cache without consuming the wait as a missing PR", async () => {
  const service = initializeDesktopAppServerService();
  const store = new MemoryThreadDependencyStore();
  store.archivedThreads.add("codex:worker");
  const registry = service["prStatusRegistry"];
  const key = getPrStatusKey(pr);
  let starts = 0;
  const agent = new ThreadDependencyCoordinator({
    store,
    readThread: async () => ({ turns: [], prs: [] }),
    readPullRequest: async () => {
      if (!registry.has(key)) throw new Error("Cache unavailable during startup");
      return registry.get(key);
    },
    ...ciGates(service),
    submit: async (request) => {
      if (!await request.canAdmit?.()) return { status: "busy" };
      starts++;
      return { status: "started" };
    },
    changed: async () => undefined,
  });
  await agent.manage({ ...parent, action: "create", continuation: "Review.",
    conditions: [{ ...worker, when: "ci_passed", prUrl: pr.url }] });
  expect({ starts, active: store.active().length }).toEqual({ starts: 0, active: 1 });
  registry.set(key, { pr, fetchedAt: Date.now() - 120_000 });
  await agent.reconcile();
  await agent.reconcile();
  expect(starts).toBe(1);
  expect(store.list(parent.backend, parent.threadId)[0]).toMatchObject({ status: "delivered", outcome: "success" });
});
