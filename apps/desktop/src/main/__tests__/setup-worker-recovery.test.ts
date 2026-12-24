import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FactorySetupPlan, SetupProposal } from "@pwragent/shared/setup-proposal";
import { setupTools } from "../agent-tools/pwragent-setup-tools";
import { setupHost, setupPlan, setupProvider } from "./helpers/setup-worker-host";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const approve = (p: SetupProposal, grants = p.plan.requiredGrants) =>
  ({ id: p.id, version: p.version, action: "approve" as const, grants });

let dir: ReturnType<typeof createTempStateDb>;
let provider: ReturnType<typeof setupProvider>;
let h: ReturnType<typeof setupHost>;
let plan: () => FactorySetupPlan;

beforeEach(() => {
  dir = createTempStateDb("setup-recovery-");
  provider = setupProvider();
  plan = setupPlan;
  h = setupHost(dir.dbPath, provider, { plan: () => plan() });
});
afterEach(async () => {
  await h.close();
  removeTempStateDbDir(dir.tempDir);
});

async function restart(instanceId?: string) {
  await h.close();
  h = setupHost(dir.dbPath, provider, { plan: () => plan(), instanceId });
}

/** The reported history: one approval created and bound the restricted worker. */
async function createWorker() {
  const first = await h.operator.decide(approve(await h.request("one")));
  expect(first).toMatchObject({ status: "applied", agent: { threadId: "worker-1" } });
  return { backend: "codex", threadId: "worker-1" } as const;
}

it("finds the exact restricted worker after a restart, when no listing includes it", async () => {
  const worker = await createWorker();
  await restart();
  expect(h.registry.getCachedNavigationThread(worker)).toBeUndefined();
  const found = await h.discover("two");
  expect(found.agent).toEqual({ ...worker, name: "Setup Agent" });
  expect(found.plan.projectKey).toBe(plan().projectKey);
  expect(h.list).not.toHaveBeenCalled();
  expect(h.start).not.toHaveBeenCalled();
});

/** What a thread sees when it calls setup_discover. */
async function discoverTool(threadId = "two") {
  vi.spyOn(h.registry, "getActiveTurnForThread").mockReturnValue({ turnId: "turn" } as never);
  const tool = setupTools({
    requester: h.requester,
    readThread: thread => h.registry.getCachedNavigationThread(thread),
  }).find(({ name }) => name === "setup_discover")!;
  const result = await tool.dispatch({}, { backend: "codex", threadId, turnId: "turn", source: "mcp" } as never);
  return JSON.parse(JSON.stringify(result)) as {
    success?: boolean; structuredContent?: Record<string, unknown>;
  };
}

const states = [
  ["unavailable", () => { provider.readError = new Error("json-rpc timeout: thread/read"); }],
  ["archived", () => { provider.archived.add("worker-1"); }],
  ["missing", () => { provider.workers.delete("worker-1"); }],
  ["changed", () => { provider.cwd = "/another/project"; }],
] as const;

it.each(states)("reports that the worker is %s, with its plan, and creates nothing", async (state, arrange) => {
  await createWorker();
  arrange();
  await restart();
  const found = await h.discover("two");
  expect(found).toMatchObject({ agent: null, plan: { projectKey: plan().projectKey }, worker: { state, thread: { threadId: "worker-1" } } });
  expect(h.start).not.toHaveBeenCalled();
});

it.each(states)("recovers the same worker once it is no longer %s", async (_, arrange) => {
  await createWorker();
  arrange();
  await restart();
  expect((await h.discover("two")).agent).toBeNull();
  Object.assign(provider, { readError: undefined, cwd: setupProvider().cwd });
  provider.archived.clear();
  provider.workers.add("worker-1");
  const found = await h.discover("two");
  expect(found.agent?.threadId).toBe("worker-1");
  expect(found).not.toHaveProperty("worker");
});

it("does not call a worker missing when only the archive lookup failed", async () => {
  await createWorker();
  await restart();
  const client = h.client;
  client.readArchivedThreadMembership = async () => undefined;
  expect((await h.discover("two")).worker?.state).toBe("unavailable");
  client.readArchivedThreadMembership = async ids => ({ threadIds: new Set(), coveredThreadIds: ids, isCurrent: () => false });
  expect((await h.discover("two")).worker?.state).toBe("unavailable");
});

it("leaves another instance's worker alone", async () => {
  await createWorker();
  plan = () => ({ ...setupPlan(), instanceId: "other" });
  await restart("other");
  expect((await h.discover("two")).worker?.state).toBe("other_owner");
  const p = await h.request("two");
  expect(p).toMatchObject({ status: "failed", worker: { state: "other_owner" } });
  await h.operator.decide({ id: p.id, version: p.version, action: "retry" });
  expect(provider.started).toEqual(["worker-1"]);
});

it("replaces a missing worker only after the operator approves that exact replacement", async () => {
  await createWorker();
  provider.workers.delete("worker-1");
  await restart();
  const p = await h.request("two");
  expect(p).toMatchObject({ status: "pending", agent: null, approvedGrants: [], worker: { state: "missing" } });
  expect(provider.started).toEqual(["worker-1"]);
  const done = await h.operator.decide(approve(p));
  expect(done).toMatchObject({ status: "applied", agent: { threadId: "worker-2" } });
  expect(done.worker).toBeUndefined();
  for (const threadId of ["worker-1", "worker-2"]) {
    expect(h.roles.tools({ backend: "codex", threadId })).toEqual([]);
  }
  await restart();
  expect((await h.discover("three")).agent?.threadId).toBe("worker-2");
});

it("lets the operator restore the worker and check again instead of approving a new one", async () => {
  await createWorker();
  provider.archived.add("worker-1");
  await restart();
  const p = await h.request("two");
  const refresh = { id: p.id, version: p.version, action: "refresh" } as const;
  expect((await h.operator.decide(refresh)).version).toBe(p.version);
  provider.archived.clear();
  const found = await h.operator.decide(refresh);
  expect(found).toMatchObject({ status: "pending", version: p.version + 1, agent: { threadId: "worker-1" }, approvedGrants: [] });
  expect(found.worker).toBeUndefined();
  await expect(h.operator.decide({ ...refresh, version: found.version })).rejects.toThrow("cannot be refreshed");
  expect(provider.started).toEqual(["worker-1"]);
});

it("asks again when the worker comes back after the review", async () => {
  await createWorker();
  provider.archived.add("worker-1");
  await restart();
  const p = await h.request("two");
  provider.archived.clear();
  const stale = await h.operator.decide(approve(p));
  expect(stale.status).toBe("stale");
  expect(await h.operator.decide({ id: p.id, version: stale.version, action: "refresh" }))
    .toMatchObject({ status: "pending", agent: { threadId: "worker-1" }, approvedGrants: [] });
  expect(provider.started).toEqual(["worker-1"]);
});

it("keeps a replacement with a lost acknowledgement fenced", async () => {
  await createWorker();
  provider.workers.delete("worker-1");
  await restart();
  const p = await h.request("two");
  provider.startError = new Error("connection closed");
  const lost = await h.operator.decide(approve(p));
  expect(lost).toMatchObject({ status: "failed", bootstrapUncertain: true, worker: { state: "uncertain" } });
  provider.startError = undefined;
  await restart();
  expect((await h.discover("three")).worker?.state).toBe("uncertain");
  expect(await h.operator.decide({ id: p.id, version: lost.version, action: "retry" })).toMatchObject({ status: "failed" });
  expect(await h.request("three")).toMatchObject({ status: "failed", bootstrapUncertain: true });
  expect(provider.started).toEqual(["worker-1", "worker-2"]);
});

it("names the worker so the provider keeps it, and never starts another when naming fails", async () => {
  provider.renameError = new Error("rename refused");
  const worker = await createWorker();
  expect(h.rename).toHaveBeenCalledWith({ threadId: worker.threadId, name: "Setup Agent" });
  expect(provider.started).toEqual(["worker-1"]);
});

it.each([
  { grant: "semi_auto" }, { grant: "decision_calls", spending: { decisionMaxUsd: 0.01 } },
] as const)("offers $grant alone in a fresh proposal after a denial and a restart", async ({ grant, ...approval }) => {
  await createWorker();
  plan = () => ({
    ...setupPlan(), requiredGrants: [], changes: [],
    optIns: [
      { grant: "semi_auto", setting: "automation", before: "manual", after: "semi-auto" },
      { grant: "decision_calls", setting: "decision_spending", before: false, after: true },
    ],
    spending: {
      period: "utc_day", scope: "project", currentDailyUsd: 5, offeredDailyUsd: 5, limits: [],
      decision: { provider: "jev", model: "jev", account: "test", bound: "operator", enabled: false, requiresRoute: false },
      codingTurns: { confirmed: true }, holds: [],
      requestCeilings: { threadsPerProjectDay: 1, turnsPerThreadDay: 1, decisionsPerThreadDay: 1 },
    },
  });
  const denied = await h.request("two");
  await h.operator.decide({ id: denied.id, version: denied.version, action: "deny" });
  await restart();
  const saves = h.saves.length;
  const fresh = await h.request("three");
  expect(fresh).toMatchObject({ status: "pending", approvedGrants: [], agent: { threadId: "worker-1" } });
  expect(fresh.id).not.toBe(denied.id);
  expect(h.saves).toHaveLength(saves);
  const done = await h.operator.decide({ ...approve(fresh, [grant]), ...approval });
  expect(done).toMatchObject({ status: "applied", approvedGrants: [grant] });
  expect(h.saves).toEqual([{ grants: [grant], ...approval }]);
  expect(provider.started).toEqual(["worker-1"]);
});

it("tells the calling thread what is wrong and what to do", async () => {
  await createWorker();
  provider.readError = new Error("offline");
  await restart();
  const waiting = JSON.stringify(await discoverTool());
  expect(waiting).toContain("could not be checked right now");
  expect(waiting).not.toContain("setup_failed");
  expect(waiting).not.toContain("Call setup_request");
  provider.readError = undefined;
  provider.archived.add("worker-1");
  const archived = JSON.stringify(await discoverTool());
  expect(archived).toContain("Restore it and check again");
  expect(archived).toContain("Call setup_request");
});

it.each([
  ["unavailable", () => { provider.readError = new Error("offline"); }],
  ["archived", () => { provider.archived.add("worker-1"); }],
  ["missing", () => { provider.workers.delete("worker-1"); }],
] as const)("reports a just-recorded worker as %s, not as an unconfirmed creation", async (state, arrange) => {
  const p = await h.request("one");
  // The start checks the worker itself. The failure comes between that check and the next one.
  const read = h.registry.readOwnedThread.bind(h.registry);
  vi.spyOn(h.registry, "readOwnedThread").mockImplementationOnce(async (thread) => {
    const found = await read(thread);
    arrange();
    return found;
  });
  const failed = await h.operator.decide(approve(p));
  expect(failed).toMatchObject({ status: "failed", worker: { state, thread: { threadId: "worker-1" } } });
  expect(failed.bootstrapUncertain).toBeUndefined();
  expect(h.saves).toEqual([]);
  Object.assign(provider, { readError: undefined });
  provider.archived.clear();
  provider.workers.add("worker-1");
  expect(await h.operator.decide({ id: p.id, version: failed.version, action: "retry" }))
    .toMatchObject({ status: "pending", agent: { threadId: "worker-1" }, approvedGrants: [] });
  expect(provider.started).toEqual(["worker-1"]);
});

it("drops the old worker's issue when the start fails after its replacement was recorded", async () => {
  await createWorker();
  provider.workers.delete("worker-1");
  const p = await h.request("two");
  const start = h.registry.startSetupWorker.bind(h.registry);
  vi.spyOn(h.registry, "startSetupWorker").mockImplementationOnce(async (...args) => {
    await start(...args);
    throw new Error("late failure");
  });
  const failed = await h.operator.decide(approve(p));
  expect(failed.status).toBe("failed");
  expect(failed.worker).toBeUndefined();
  expect(await h.operator.decide({ id: p.id, version: failed.version, action: "retry" }))
    .toMatchObject({ status: "pending", agent: { threadId: "worker-2" }, approvedGrants: [] });
  expect(provider.started).toEqual(["worker-1", "worker-2"]);
});

type Step = "restart" | "archive" | "restore" | "archiveNotice" | "restoreNotice" | "lose" | "offline" | "online" | "dropStart" | "discover" | "approve" | "deny";
const step = fc.constantFrom<Step>(
  "restart", "archive", "restore", "archiveNotice", "restoreNotice", "lose", "offline", "online", "dropStart", "discover", "approve", "deny",
);

/**
 * Every worker start needs its own approval, made while no recorded worker was
 * usable. A lost acknowledgement stops all later starts. Without a notice, another
 * instance made the change and this process has not heard about it.
 */
async function replay(steps: Step[]) {
  const db = createTempStateDb("setup-recovery-model-");
  const world = setupProvider();
  const open = () => setupHost(db.dbPath, world);
  let host = open();
  let current: string | undefined;
  let fenced = false;
  let turn = 0;
  const usable = () => !world.readError && current !== undefined && world.workers.has(current) && !world.archived.has(current);
  try {
    for (const kind of steps) {
      const before = world.started.length;
      if (kind === "restart") {
        await host.close();
        host = open();
      } else if (kind === "archive" && current) world.archived.add(current);
      else if (kind === "restore" && current) world.archived.delete(current);
      else if (kind === "archiveNotice" && current) {
        world.archived.add(current);
        await host.client.emit({ method: "thread/archived", params: { threadId: current } });
      } else if (kind === "restoreNotice" && current) {
        world.archived.delete(current);
        await host.client.emit({ method: "thread/unarchived", params: { threadId: current } });
      } else if (kind === "lose" && current) world.workers.delete(current);
      else if (kind === "offline") world.readError = new Error("offline");
      else if (kind === "online") world.readError = undefined;
      else if (kind === "dropStart") world.startError = new Error("connection closed");
      if (kind === "discover" || kind === "approve" || kind === "deny") {
        const found = await host.discover("caller-" + ++turn);
        if (fenced) expect(found.worker?.state).toBe("uncertain");
        else expect(found.agent?.threadId).toBe(usable() ? current : undefined);
        expect(world.started).toHaveLength(before);
      }
      if (kind !== "approve" && kind !== "deny") continue;
      const p = await host.request("caller-" + turn);
      expect(p.approvedGrants).toEqual([]);
      if (p.status !== "pending") {
        expect(fenced || world.readError).toBeTruthy();
        expect(world.started).toHaveLength(before);
        continue;
      }
      const wanted = kind === "approve" && !usable();
      const saved = host.saves.length;
      const done = await host.operator.decide(kind === "approve" ? approve(p) : { id: p.id, version: p.version, action: "deny" });
      expect(world.started).toHaveLength(before + Number(wanted));
      if (kind === "approve") {
        // A new worker that cannot be read back is recorded, but nothing is applied through it.
        const applied = !wanted || !world.startError && !world.readError;
        expect(done.status).toBe(applied ? "applied" : "failed");
        expect(done.bootstrapUncertain ?? false).toBe(wanted && !!world.startError);
        expect(host.saves).toHaveLength(saved + Number(applied));
      }
      if (wanted) {
        if (world.startError) fenced = true;
        else current = world.started.at(-1);
        world.startError = undefined;
      }
      for (const threadId of world.started) {
        const tools = host.roles.tools({ backend: "codex", threadId });
        expect(tools ?? []).toEqual([]);
      }
    }
  } finally {
    await host.close();
    removeTempStateDbDir(db.tempDir);
  }
}

it.each<[string, Step[]]>([
  ["reuses the worker after a restart", ["approve", "restart", "discover", "approve"]],
  ["replaces an archived worker once", ["approve", "archive", "discover", "deny", "approve", "restart", "discover"]],
  ["sees an archive made elsewhere without a restart", ["approve", "archive", "discover"]],
  ["sees a restore made elsewhere without a restart", ["approve", "archiveNotice", "restore", "discover", "approve"]],
  ["sees a lost worker without a restart", ["approve", "lose", "discover", "approve"]],
  ["keeps a first worker that cannot be read back", ["offline", "approve", "online", "discover", "approve"]],
  ["stops every start after a lost acknowledgement", ["dropStart", "approve", "restart", "discover", "approve"]],
])("%s", (_, steps) => replay(steps));

it("never starts a worker without a matching approval", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 4, maxLength: 14, size: "max" }), replay), { numRuns: 4 });
});
