import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildPullRequestStatusKey, buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { ForgeRoutingSummary } from "@pwragent/shared/forge-routing";
import * as navigationIndex from "../app-server/navigation-directory-index";
import { factoryRecoveryAssignment, factoryRecoveryHold } from "../factory/factory-local-authority";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { WorkflowService } from "../workflows/workflow-service";
import {
  live, liveFactory, observeOwner, plan, project, threadRef, toml, useConfig, type RecoveryPorts, type Row,
} from "./helpers/auto-fix-factory";
import { autoFixFixture } from "./helpers/auto-fix-owner";

/** Guidance that tells an agent a new failure will be repaired. */
const promise = /will start a repair turn when a new failure|will receive its own repair turn/;

/** Threads whose windows were told to list Auto-fix again. */
function watchesUpdated(registry: Awaited<ReturnType<typeof autoFixFixture>>["registry"]) {
  const publish = vi.spyOn(registry, "publishLocalEvent");
  return () => publish.mock.calls.flatMap(([{ notification }]) =>
    notification.method === "thread/prWatches/updated" ? [notification.params.threadId] : []);
}

/** The rule, restated from the operator's side rather than from the implementation. */
function expectedRoute({ tracked, workflow, automation, semiAuto }: Row): "ordinary" | "recovery" | "held" {
  // Semi-auto counted as opting in before `tracked` was written.
  const enrolled = tracked ?? semiAuto;
  if (automation === "none") return enrolled && workflow === "pr-late" ? "held" : "ordinary";
  return automation === "live" && enrolled && semiAuto ? "recovery" : "held";
}

it("sends every saved Factory policy to one route, with a reason whenever it is held", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-factory-policy-"));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const rows = [true, false, undefined].flatMap((tracked) => (["pr-late", "pr-early"] as const).flatMap((workflow) =>
    (["none", "observe", "live", "paused", "excluded"] as const).flatMap((automation) =>
      [true, false].map((semiAuto): Row => ({ tracked, workflow, automation, semiAuto })))));
  const key = (index: number) => `${project}-${index}`;
  const factory = useConfig(root, rows.map((row, index) => toml(row, key(index))).join("\n")).config.read("factory");
  expect(rows.map((row, index) => {
    const held = factoryRecoveryHold(key(index), factory, threadRef);
    return { row, route: held ? "held" : factoryRecoveryAssignment(key(index), factory) ? "recovery" : "ordinary" };
  })).toEqual(rows.map((row) => ({ row, route: expectedRoute(row) })));
  expect(rows).toHaveLength(60);
});

it("repairs, routes or visibly holds a saved Factory policy everywhere it is shown", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  const handle = vi.fn(async () => ({ phase: "published" }));
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  service["launchRecovery"] = { receipt: () => undefined, observe: vi.fn(), handle } as unknown as typeof service["launchRecovery"];

  // Every policy is checked above. These are one for each way the owner can treat a failure.
  const rows: Row[] = [
    { tracked: true, workflow: "pr-late", automation: "none", semiAuto: true },
    { tracked: false, workflow: "pr-late", automation: "none", semiAuto: true },
    { tracked: true, workflow: "pr-late", automation: "live", semiAuto: true },
    { tracked: true, workflow: "pr-late", automation: "live", semiAuto: false },
    { tracked: false, workflow: "pr-early", automation: "excluded", semiAuto: true },
  ];
  for (const row of rows) {
    const label = JSON.stringify(row);
    const route = expectedRoute(row);
    useConfig(root, toml(row));
    await coordinator.resetForOperator(identity);
    for (const mock of [wake, activity, handle]) mock.mockClear();

    await poll();
    const pending = await store.getThreadPrAutoDispatchPending(identity);
    expect.soft(Boolean(pending), `scheduled ${label}`).toBe(route !== "held");
    const [state] = await service["listThreadPrAutoFixStates"](identity);
    const status = await service.getThreadPullRequestAutomationStatus(identity, identity);
    if (pending) await coordinator.sendPendingNow({ ...identity, fingerprint: pending.pending.fingerprint });
    expect.soft({ wakes: wake.mock.calls.length, recoveries: handle.mock.calls.length }, `dispatched ${label}`)
      .toEqual({ wakes: route === "ordinary" ? 1 : 0, recoveries: route === "recovery" ? 1 : 0 });

    // Owning the monitoring never depends on the policy. What starts a repair does.
    expect.soft(status.autoFixActive, `owns monitoring ${label}`).toBe(true);
    expect.soft(promise.test(status.guidance), `guidance promises ${label}`).toBe(route !== "held");
    expect.soft(Boolean(status.autoFixHold), `status hold ${label}`).toBe(route === "held");
    expect.soft(state, `listed ${label}`).toMatchObject({ state: "active" });
    expect.soft(state?.hold, `listed hold ${label}`).toBe(status.autoFixHold);
    if (route === "held") {
      expect.soft(status.guidance, `guidance reason ${label}`).toContain(status.autoFixHold);
      expect.soft(activity.mock.calls.map(([event]) => event.message), `activity reason ${label}`)
        .toContainEqual(expect.stringContaining(status.autoFixHold ?? "a hold reason"));
    }
  }
});

it("keeps the stack blocker beside the Factory hold in activity and guidance", async () => {
  const fixture = await autoFixFixture();
  const { service, store, identity, pr, root, stack } = fixture;
  const { activity, poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
  stack.mockResolvedValue("Held by #41: checks failing");
  const line = "#42 is held. #41 checks failing. Don't rebase, fix CI, or push this layer now.";
  service["threadStackGuidance"] = async () => [{ text: line, held: true }];

  await poll();
  const status = await service.getThreadPullRequestAutomationStatus(identity, identity);
  expect(status.autoFixHold).toMatch(/observe/);
  const [message] = activity.mock.calls.map(([event]) => event.message).filter((text) => /held/i.test(text));
  expect(message).toContain(status.autoFixHold);
  expect(message).toContain("Held by #41: checks failing");
  expect(status.guidance).toContain(line);
  expect(status.guidance).toContain(status.autoFixHold);
});

it("says no repair is needed for a healthy PR in a held project", async () => {
  const fixture = await autoFixFixture();
  const { pr, root, stack } = fixture;
  const { activity, poll } = observeOwner(fixture, pr);
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "observe", semiAuto: true }));
  Object.assign(pr, { state: "passing", checkState: "passing", mergeState: "mergeable" });
  await poll();
  expect(activity.mock.calls.map(([event]) => event.message))
    .toEqual(["No repair needed: no settled failure or merge conflict"]);
  expect(stack).not.toHaveBeenCalled();
});

it("shows the hold in Forge Automation's routing summary instead of a repair thread", async () => {
  const fixture = await autoFixFixture();
  const { service, registry, pr, root } = fixture;
  observeOwner(fixture, pr);
  vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockReturnValue("/fixture/project");
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String);
  service["workflows"] = workflows;
  const ciRoute = async () => {
    const summary = await service.workflow({ operation: "workflow_forge_routing", args: { project: "/fixture/project" } });
    return (summary as ForgeRoutingSummary).routes.find(({ event }) => event === "ci-failure");
  };
  try {
    useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
    expect(await ciRoute()).toMatchObject({ action: "none", reason: expect.stringMatching(/^PR Late recovery held in observe mode/) });
    useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));
    expect(await ciRoute()).toMatchObject({ action: "thread", thread: { threadId: "repair" } });
  } finally {
    workflows.stop();
    service["workflows"] = original;
  }
});

it("wakes a CI watch for a failure that a Factory hold keeps Auto-fix from repairing", async () => {
  const fixture = await autoFixFixture();
  const { service, identity, pr, root } = fixture;
  observeOwner(fixture, pr);
  Object.assign(pr, { state: "pending", checkState: "pending", checksStillRunning: true });
  // The real read resolves the repository from a Git checkout this fixture has no need for.
  const overlay = await fixture.store.setThreadPullRequests({ ...identity, prs: [pr] });
  service["readPrimaryAttachedPrs"] = async () => ({ overlay, prs: [pr], primaryRepoKey: "github.com/fixture/project" });
  const watch = async () => {
    const response = await service["armThreadPrWatch"]({ ...identity, url: pr.url, createdBy: "agent" });
    if (!response.ok) throw new Error(response.error.message);
    return response.result.coveredByAutoFix;
  };
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
  expect(await watch()).toEqual([]);
  useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));
  expect(await watch()).toEqual(["failure"]);
});

it("returns a project to ordinary Auto-fix once when the operator turns tracking off, across a restart", async () => {
  const fixture = await autoFixFixture();
  const { service, store, identity, pr, root } = fixture;
  const first = observeOwner(fixture, pr);
  vi.spyOn(navigationIndex, "readLocalNavigationDirectoryIndex").mockResolvedValue([]);
  const config = useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));

  await first.poll();
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();

  await service.setFactoryProjectTracking(project, false, () => {});
  // Untracking keeps the workflow preference, exactly as the operator's profile showed.
  expect(config.read()).toContain("tracked = false");
  expect(config.read()).toContain('workflow = "pr-late"');
  expect(config.read()).not.toContain("automation_mode");
  await first.poll();
  const scheduled = await store.getThreadPrAutoDispatchPending(identity);
  expect(scheduled).toBeDefined();

  const owner = await fixture.restart();
  const second = observeOwner(owner, pr);
  useConfig(root);
  await second.poll();
  const restored = await owner.store.getThreadPrAutoDispatchPending(identity);
  expect(restored?.pending.fingerprint).toBe(scheduled!.pending.fingerprint);
  await owner.coordinator.sendPendingNow({ ...identity, fingerprint: restored!.pending.fingerprint });
  await second.poll();
  expect(first.wake).not.toHaveBeenCalled();
  expect(second.wake).toHaveBeenCalledOnce();
  expect(await owner.store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
});

it("cancels a counting-down repair with the reason when tracking turns back on", async () => {
  const fixture = await autoFixFixture();
  const { coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));
  await poll();
  const pending = await store.getThreadPrAutoDispatchPending(identity);
  useConfig(root, toml({ tracked: true, workflow: "pr-late", automation: "none", semiAuto: true }));
  await coordinator.sendPendingNow({ ...identity, fingerprint: pending!.pending.fingerprint });
  expect(wake).not.toHaveBeenCalled();
  expect(activity.mock.calls.map(([event]) => event.message))
    .toContainEqual(expect.stringMatching(/^Cancelled: PR Late recovery held in observe mode/));
});

it("honors a head PR Late already claimed after tracking is turned off and the owner restarts", async () => {
  const fixture = await autoFixFixture();
  const { identity, pr, prKey, root } = fixture;
  const claimId = createHash("sha256").update(JSON.stringify([prKey, pr.headSha])).digest("hex");
  const claim = {
    claimId, projectKey: project, threadRef, head: pr.headSha, base: "b".repeat(40), phase: "claimed", started: 0,
    detail: "claimed", models: [], counters: { interventions: 0, failedJobRetries: 0, repairTurns: 0, pushes: 0, reservedUsd: 0 },
  };
  expect(createFactoryRecoveryStorage().replace(claimId, undefined, JSON.stringify(claim))).toBe(true);
  useConfig(root, toml({ tracked: false, workflow: "pr-late", automation: "none", semiAuto: true }));

  const owner = await fixture.restart();
  const { wake, poll } = observeOwner(owner, pr);
  useConfig(root);
  owner.service.installFactoryLaunchRecovery({ readAutomation: async () => undefined } as unknown as RecoveryPorts);
  await poll();
  await poll();
  expect(await owner.store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  expect(wake).not.toHaveBeenCalled();
  // The interrupted claim still settles for the operator instead of staying "claimed" forever.
  await vi.waitFor(() => expect(JSON.parse(createFactoryRecoveryStorage().read(claimId)!)).toMatchObject({ phase: "held" }));
});

it("holds a live project for every reason its owner setup refuses recovery, and retries only while Factory runs elsewhere", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  type State = ReturnType<typeof liveFactory>["state"];
  const cases: Record<string, { costs?: string; change?: (state: State) => void; expected: RegExp | "admitted" | "retried" }> = {
    "confirmed plan": { expected: "admitted" },
    "costs never confirmed": { costs: "", expected: /confirm the current model costs/ },
    "model account changed": { change: (state) => { state.digest = "e".repeat(64); }, expected: /confirm the current model costs/ },
    "model unavailable": { change: (state) => { state.holds = ["Cannot verify a unique provider for repair."]; }, expected: /Cannot verify a unique provider for repair/ },
    "ownership unknown": {
      change: (state) => { state.ownership = { complete: false, warnings: ["Workshop did not answer."] }; }, expected: /Workshop did not answer/,
    },
    "thread held by an offline peer": {
      change: (state) => { state.refs = []; state.ownership.heldThreads = { [threadRef]: "Held while Workshop is offline." }; },
      expected: /Held while Workshop is offline/,
    },
    "thread outside the project's checkout": { change: (state) => { state.refs = []; }, expected: /checkout/ },
    "repository policy observes": { change: (state) => { state.observeOnly = true; }, expected: /Repository policy requires observation/ },
    "another process owns Factory": { change: (state) => { state.leaseHeld = false; }, expected: "retried" },
  };
  for (const [index, [label, { costs = plan, change, expected }]] of Object.entries(cases).entries()) {
    // A claim belongs to one head, so each case gets its own.
    pr.headSha = String(index).repeat(40);
    await store.setThreadPullRequests({ ...identity, prs: [pr] });
    useConfig(root, toml({ ...live, costs }));
    const { state: setup } = liveFactory(service);
    change?.(setup);
    await coordinator.resetForOperator(identity);
    for (const mock of [wake, activity]) mock.mockClear();

    const held = expected instanceof RegExp;
    await poll();
    const pending = await store.getThreadPrAutoDispatchPending(identity);
    expect.soft(Boolean(pending), `scheduled: ${label}`).toBe(!held);
    const status = await service.getThreadPullRequestAutomationStatus(identity, identity);
    const [state] = await service["listThreadPrAutoFixStates"](identity);
    if (pending) await coordinator.sendPendingNow({ ...identity, fingerprint: pending.pending.fingerprint });
    expect.soft(Boolean(service["launchRecovery"]!.receipt(pr)), `claimed: ${label}`).toBe(expected === "admitted");
    expect.soft(Boolean(await store.getThreadPrAutoDispatchPending(identity)), `retrying: ${label}`).toBe(expected === "retried");
    // Whatever refuses recovery, it never falls through to an ordinary repair turn.
    expect.soft(wake, `ordinary turn: ${label}`).not.toHaveBeenCalled();

    expect.soft(promise.test(status.guidance), `guidance promises: ${label}`).toBe(!held);
    expect.soft(state?.hold, `listed hold: ${label}`).toBe(status.autoFixHold);
    if (!held) {
      expect.soft(status.autoFixHold, `status hold: ${label}`).toBeUndefined();
      expect.soft(/does not own Factory/.test(status.guidance), `guidance names the other owner: ${label}`).toBe(expected === "retried");
      continue;
    }
    expect.soft(status.autoFixHold, `status hold: ${label}`).toMatch(expected);
    expect.soft(status.guidance, `guidance reason: ${label}`).toMatch(expected);
    expect.soft(activity.mock.calls.map(([event]) => event.message), `activity reason: ${label}`)
      .toContainEqual(expect.stringMatching(expected));
  }
});

it("cancels a countdown the owner setup refuses, then repairs once after the operator confirms", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml({ ...live, costs: plan }));
  const { state } = liveFactory(service);
  await poll();
  const pending = await store.getThreadPrAutoDispatchPending(identity);
  expect(pending).toBeDefined();

  const signedInElsewhere = "e".repeat(64);
  state.digest = signedInElsewhere;
  await coordinator.sendPendingNow({ ...identity, fingerprint: pending!.pending.fingerprint });
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  const messages = () => activity.mock.calls.map(([event]) => event.message);
  expect(messages()).toContainEqual(expect.stringMatching(/^Cancelled: PR Late recovery held.*confirm the current model costs/));
  expect(messages()).toContain("Repair refunded after the project's policy blocked admission");
  expect(messages().join("\n")).not.toMatch(/retrying in 30 seconds/);
  await poll();
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();

  // Saving new settings takes effect at the next poll, not when the last read ages out.
  useConfig(root, toml({ ...live, costs: signedInElsewhere }));
  await poll();
  const confirmed = await store.getThreadPrAutoDispatchPending(identity);
  expect(confirmed).toBeDefined();
  await coordinator.sendPendingNow({ ...identity, fingerprint: confirmed!.pending.fingerprint });
  await poll();
  expect(service["launchRecovery"]!.receipt(pr)).toBeDefined();
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeUndefined();
  expect(wake).not.toHaveBeenCalled();
});

it("drops a live hold for the retry once another process owns Factory, and tells the window that showed it", async () => {
  const fixture = await autoFixFixture();
  const { service, registry, store, identity, pr, root } = fixture;
  const { poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml(live));
  const { state } = liveFactory(service);
  await poll();
  expect((await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold).toMatch(/model costs/);
  const listed = async () => (await service["listThreadPrAutoFixStates"](identity))[0]?.hold;
  expect(await listed()).toMatch(/model costs/);

  const published = watchesUpdated(registry);
  state.leaseHeld = false;
  await poll();
  expect(published()).toContain("repair");
  expect(await listed()).toBeUndefined();
  expect(await store.getThreadPrAutoDispatchPending(identity)).toBeDefined();
  expect((await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold).toBeUndefined();
});

it("holds a repair whose setup read fails, then repairs the same head once the setup reads again", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml({ ...live, costs: plan }));
  const start = Date.now();
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
  const { state } = liveFactory(service);
  const fire = async () => {
    const record = await store.getThreadPrAutoDispatchPending(identity);
    await coordinator.sendPendingNow({ ...identity, fingerprint: record!.pending.fingerprint });
  };
  await poll();
  state.unreadable = true;
  await fire();
  expect(activity.mock.calls.map(([event]) => event.message))
    .toContain("Cancelled: PR Late recovery held. Cannot read this project's Factory setup.");
  expect((await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold).toMatch(/Cannot read/);

  // One failed read must not spend the head for good.
  state.unreadable = false;
  elapsed = 60_000;
  await poll();
  await fire();
  expect(service["launchRecovery"]!.receipt(pr)).toBeDefined();
  expect(wake).not.toHaveBeenCalled();
});

it("lets go of the branch when the owner setup refuses a merge conflict it already claimed", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { wake, activity, poll } = observeOwner(fixture, pr);
  const start = Date.now();
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
  const claim = store.claimMergeConflictWorkflow.bind(store);
  const refusals = {
    "setup refuses": (state: ReturnType<typeof liveFactory>["state"]) => { state.digest = "e".repeat(64); },
    "another process takes Factory": (state: ReturnType<typeof liveFactory>["state"]) => { state.leaseHeld = false; },
  };
  for (const [index, [label, refuse]] of Object.entries(refusals).entries()) {
    Object.assign(pr, {
      headSha: String(index).repeat(40), headRefName: "topic", baseRefName: "main", baseSha: "b".repeat(40),
      state: "passing", checkState: "passing", mergeState: "conflicting",
    });
    await store.setThreadPullRequests({ ...identity, prs: [pr] });
    await coordinator.resetForOperator(identity);
    activity.mockClear();
    useConfig(root, toml({ ...live, costs: plan }));
    const { state } = liveFactory(service);
    const fire = async () => {
      const record = await store.getThreadPrAutoDispatchPending(identity);
      if (record) await coordinator.sendPendingNow({ ...identity, fingerprint: record.pending.fingerprint });
    };
    // Recovery reads the setup again after it claims the branch.
    vi.spyOn(store, "claimMergeConflictWorkflow").mockImplementationOnce(async (params) => {
      const claimed = await claim(params);
      expect(claimed, label).toBe(true);
      refuse(state);
      return claimed;
    });
    await poll();
    await fire();
    expect(service["launchRecovery"]!.receipt(pr), label).toBeUndefined();

    Object.assign(state, { digest: plan, leaseHeld: true });
    elapsed += 60_000;
    await poll();
    await fire();
    expect.soft(service["launchRecovery"]!.receipt(pr), `repaired: ${label}`).toBeDefined();
    expect.soft(activity.mock.calls.map(([event]) => event.message).join("\n"), label).not.toMatch(/Interrupted conflict publication/);
  }
  expect(wake).not.toHaveBeenCalled();
});

it("checks a hold again before it cancels a countdown that outlasted the reading", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { activity, poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml({ ...live, costs: plan }));
  const start = Date.now();
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
  const { state } = liveFactory(service);
  state.leaseHeld = false;
  await poll();
  const pending = await store.getThreadPrAutoDispatchPending(identity);
  Object.assign(state, { leaseHeld: true, ownership: { complete: false, warnings: ["Workshop did not answer."] } });
  expect((await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold).toMatch(/Workshop did not answer/);

  state.ownership = { complete: true, warnings: [] };
  elapsed = 60_000;
  await coordinator.sendPendingNow({ ...identity, fingerprint: pending!.pending.fingerprint });
  expect(activity.mock.calls.map(([event]) => event.message).join("\n")).not.toMatch(/Workshop did not answer/);
  expect(service["launchRecovery"]!.receipt(pr)).toBeDefined();
});

it("reads every project's setup at once in a poll, and tells each thread at most once", async () => {
  const fixture = await autoFixFixture();
  const { service, registry, store, pr, root } = fixture;
  const projects = Array.from({ length: 4 }, (_, index) => `directory:/fixture/p${index}`);
  const threads = Array.from({ length: 40 }, (_, index) => ({
    backend: "codex" as const, threadId: `t${index}`, project: projects[index % projects.length],
    pr: { ...pr, number: 100 + index, url: `https://github.com/fixture/project/pull/${100 + index}` },
  }));
  useConfig(root, projects.map((key) => toml({ ...live, costs: plan }).replace(project, key)).join("\n"));
  liveFactory(service);
  let running = 0;
  let together = 0;
  const readRecoveryHolds = vi.fn(async () => {
    together = Math.max(together, ++running);
    await new Promise<void>((resolve) => setImmediate(resolve));
    running--;
    return () => "Workshop did not answer.";
  });
  service.installFactoryLaunchRecovery({ readRecoveryHolds, readAutomation: async () => undefined } as unknown as RecoveryPorts);
  service["threadForgeDirectoryKey"] = ({ threadId }) => threads.find((thread) => thread.threadId === threadId)?.project;
  vi.spyOn(store, "listPrAutoDispatchCandidates").mockResolvedValue(threads.map(({ backend, threadId, pr }) => ({
    backend, threadId, prKey: buildPullRequestStatusKey(pr),
  })) as Awaited<ReturnType<typeof store.listPrAutoDispatchCandidates>>);
  for (const { backend, threadId, pr } of threads) {
    service["primaryPrThreadsByKey"].set(buildThreadIdentityKey(backend, threadId), [buildPullRequestStatusKey(pr)]);
  }
  const published = watchesUpdated(registry);
  const rows = await service["listThreadPrAutoFixStates"]();
  expect(rows.filter(({ hold }) => hold)).toEqual([]);
  await vi.waitFor(() => expect(published()).toHaveLength(threads.length));
  expect(new Set(published()).size).toBe(threads.length);
  expect(readRecoveryHolds).toHaveBeenCalledTimes(projects.length);

  readRecoveryHolds.mockClear();
  together = 0;
  const start = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => start + 60_000);
  await service["handlePrAutoDispatchSnapshots"](threads.map(({ pr }) => pr), Date.now());
  expect(readRecoveryHolds).toHaveBeenCalledTimes(projects.length);
  expect(together).toBe(projects.length);
});

it("reads the owner setup once a minute for a held project, however often its PR is polled", async () => {
  const fixture = await autoFixFixture();
  const { service, coordinator, store, identity, pr, root } = fixture;
  const { poll } = observeOwner(fixture, pr);
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml(live));
  const start = Date.now();
  let elapsed = 0;
  vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
  const { state, readSetup } = liveFactory(service);
  const spin = async () => {
    for (let round = 0; round < 10; round++) {
      await poll();
      await service.getThreadPullRequestAutomationStatus(identity, identity);
      await service["listThreadPrAutoFixStates"](identity);
      const pending = await store.getThreadPrAutoDispatchPending(identity);
      if (pending) await coordinator.sendPendingNow({ ...identity, fingerprint: pending.pending.fingerprint });
    }
  };
  await spin();
  expect(readSetup).toHaveBeenCalledTimes(1);

  // A model or peer that recovers changes no settings, so the reading has to age out.
  elapsed = 60_000;
  state.ownership = { complete: false, warnings: ["Workshop did not answer."] };
  await spin();
  expect(readSetup).toHaveBeenCalledTimes(2);
  expect((await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold).toMatch(/Workshop did not answer/);
});

it("tells an agent, a window and the routing summary about an unconfirmed plan before anything fails", async () => {
  const fixture = await autoFixFixture();
  const { service, registry, store, identity, pr, root } = fixture;
  observeOwner(fixture, pr);
  Object.assign(pr, { state: "passing", checkState: "passing", mergeState: "mergeable" });
  await store.setThreadPullRequests({ ...identity, prs: [pr] });
  useConfig(root, toml(live));
  const reason = /^PR Late recovery held\. Preview and confirm the current model costs/;

  liveFactory(service);
  expect((await service.getThreadPullRequestAutomationStatus(identity, identity)).autoFixHold).toMatch(reason);

  // A window never waits for the owner setup. It is told to list again instead.
  liveFactory(service);
  const published = watchesUpdated(registry);
  const listed = async () => (await service["listThreadPrAutoFixStates"](identity))[0]?.hold;
  expect(await listed()).toBeUndefined();
  await vi.waitFor(() => expect(published()).toEqual(["repair"]));
  expect(await listed()).toMatch(reason);
  expect(published()).toEqual(["repair"]);

  liveFactory(service);
  vi.spyOn(service as unknown as { workflowProject: () => string }, "workflowProject").mockReturnValue("/fixture/project");
  const original = service["workflows"];
  const workflows = new WorkflowService(registry, vi.fn(), () => false, String);
  service["workflows"] = workflows;
  try {
    const summary = await service.workflow({ operation: "workflow_forge_routing", args: { project: "/fixture/project" } });
    expect((summary as ForgeRoutingSummary).routes.find(({ event }) => event === "ci-failure"))
      .toMatchObject({ action: "none", reason: expect.stringMatching(reason) });
  } finally {
    workflows.stop();
    service["workflows"] = original;
  }
});
