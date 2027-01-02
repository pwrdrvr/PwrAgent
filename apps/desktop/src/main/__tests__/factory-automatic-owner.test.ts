import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as profile from "../profile";
import * as threadGit from "../app-server/thread-git-actions";
import type { OperatorPublication } from "../factory-operator-publication";
import * as runtime from "../storage/desktop-runtime-storage";
import * as registry from "../app-server/backend-registry";
import { gitLaunchCircuitBreaker } from "../git-info/git-launch-circuit-breaker";
import * as launchCheckout from "../factory/factory-launch-checkout";
import * as admission from "../storage/factory-admission-storage";
import { launchApproval } from "../../renderer/src/features/factory/factory-launch-policy";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { resolveEffectiveProjectWorkflow } from "@pwragent/shared/factory-workflow";
import { afterEach, expect, it, vi } from "vitest";
import type { FactoryLocalItem, FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { reconcileSettledWorkflowRun, resolveFactoryLaunchPlan } from "../factory/factory-local-threads";
import * as leases from "../runtime-lease-manager";
import * as settings from "../settings/desktop-settings-singleton";

const projectKey = "directory:/test/project";
const headOid = "a".repeat(40);
const baseOid = "b".repeat(40);
const step = { id: "investigate", label: "Investigate", kind: "prompt", gate: "auto" } as const;

afterEach(() => {
  vi.restoreAllMocks();
  resetAppServerServiceForTests();
});

it("the real owner wakes for an automatic investigation before Open PR", () => {
  resetAppServerServiceForTests();
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({
    snapshot: () => ({ leaseHeld: true }),
  } as unknown as ReturnType<typeof leases.getExistingRuntimeLeaseManager>);
  const { item, library, setup } = automaticFixture();
  const config = { tracking: { [projectKey]: true }, projectPolicies: { [projectKey]: setup.localPolicy }, workflowLibrary: library };
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => config,
  } as unknown as ReturnType<typeof settings.getExistingDesktopConfigStore>);
  const owner = appServerService as unknown as {
    factoryLaunchScheduler: { request(): void };
    scheduleAutomaticFactorySteps(items: FactoryLocalItem[]): void;
  };
  const request = vi.fn();
  owner.factoryLaunchScheduler = { request };
  const ready = item();
  const peer = { ...ready, peer: { instanceId: "remote", instanceLabel: "Peer" } };
  const held = { ...ready, run: {
    backend: ready.backend, threadId: ready.threadId, workflowId: ready.workflowId,
    heldUntil: Number.MAX_SAFE_INTEGER, updatedAt: 1, done: [], resumedGates: [],
  } };
  owner.scheduleAutomaticFactorySteps([peer, held, { ...ready, ownerProjectKey: "directory:/other" }]);
  config.tracking[projectKey] = false;
  owner.scheduleAutomaticFactorySteps([ready]);
  config.tracking[projectKey] = true;
  setup.automation.paused = true;
  owner.scheduleAutomaticFactorySteps([ready]);
  setup.automation.paused = false;
  setup.automation.excludedThreadRefs.push(ready.threadRef);
  owner.scheduleAutomaticFactorySteps([ready]);
  setup.automation.excludedThreadRefs.length = 0;
  expect(request).not.toHaveBeenCalled();
  owner.scheduleAutomaticFactorySteps([peer, held, ready]);
  expect(request).toHaveBeenCalledOnce();
});

it("idle alone cannot certify a claimed investigation after a restart", () => {
  const run: FactoryWorkflowRun = {
    backend: "codex", threadId: "ordinary", workflowId: "pr-late", done: [], resumedGates: [], updatedAt: 10,
    running: { stepId: step.id, startedAt: 10, claim: {
      claimId: "one", planDigest: "plan", projectKey, headOid, baseOid, policyKey: "policy", baseBranch: "main",
      worktreePath: "/test/project/topic", branch: "topic",
    } },
  };
  expect(reconcileSettledWorkflowRun({
    run, steps: [step], headOid, agentRunning: false, now: 1_000,
    review: { status: "none", open: 0, rounds: 0 },
    git: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1 },
  })).toEqual({ run, changed: false });
});

/** The real owner on a real linked checkout. Only the provider, its history and the forge are simulated. */
async function withLinkedOwner(run: (owner: Awaited<ReturnType<typeof linkedOwner>>) => Promise<void>) {
  const root = mkdtempSync(path.join(tmpdir(), "factory-owner-"));
  try {
    await run(await linkedOwner(root));
  } finally {
    appServerService.preparePrPollingShutdown();
    rmSync(root, { recursive: true, force: true });
  }
}

async function linkedOwner(root: string) {
  resetAppServerServiceForTests();
  const repo = path.join(root, "project");
  const linked = path.join(root, "linked");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git(root, "init", "-b", "main", repo);
  git(repo, "remote", "add", "origin", "https://github.com/example/project.git");
  git(repo, "commit", "--allow-empty", "-m", "Base");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/remotes/origin/main", base);
  git(repo, "worktree", "add", "-b", "topic", linked);
  writeFileSync(path.join(linked, "work"), "done");
  git(linked, "add", "work");
  git(linked, "commit", "-m", "Work");
  const fixture = automaticFixture("auto_ready", `directory:${repo}`);
  const { ports, setup, identity, library } = fixture;
  const key = setup.projectKey;
  const config = { tracking: { [key]: true }, projectPolicies: { [key]: setup.localPolicy }, workflowLibrary: library };
  const thread = {
    source: identity.backend, id: identity.threadId, title: "Ordinary", threadStatus: "idle", updatedAt: 1,
    projectKey: linked, factoryTurnCwd: linked, gitBranch: "topic",
    linkedDirectories: [{ path: repo, worktreePath: linked, gitBranch: "topic", kind: "worktree" }],
  };
  const state = { active: true, granted: true, status: "in_progress", latestTurnId: "implement", snoozedUntil: 0, open: false };
  const backend = {
    listThreads: async () => [thread], isRestartGateClosed: () => false, getStartupProviderRefreshStatus: () => ({ state: "ready" }),
    getActiveTurnForThread: () => state.active ? "implement" : undefined, reviewsInProgress: () => [],
    stackThreadActive: () => state.active, threadSettleBusy: () => undefined, resolvePausedThreadProject: () => undefined,
    resolveThreadWorkspaceCwd: async () => linked, isThreadLocked: async () => false,
    readThread: async () => ({ replay: { entries: [{ id: "entry", turn: { id: state.latestTurnId, status: state.status } }] } }),
  };
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(backend as never);
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({ snapshot: () => ({ leaseHeld: state.granted }) } as never);
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({ read: () => config } as never);
  vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue(ports.store as never);
  const host = appServerService as unknown as {
    ownerNavigationActive: boolean;
    hydrateFactoryLocalThreadSummaries: () => Promise<unknown[]>;
    resolveFactoryProject: () => Promise<unknown>;
    getOverlayStore: () => unknown;
    readEffectiveFactoryProjectPolicies: () => Promise<unknown>;
  };
  host.ownerNavigationActive = true;
  host.getOverlayStore = () => ({ getThreadOverlayState: async () => ({ snoozedUntil: state.snoozedUntil }) });
  vi.spyOn(runtime, "createThreadReviewStorage").mockReturnValue({
    iterate: () => state.open ? [{ id: "second", status: "open", updatedAt: 2, items: [{ status: "open" }] }] : [],
  } as never);
  host.hydrateFactoryLocalThreadSummaries = async () => [thread];
  host.resolveFactoryProject = async () => ({ path: repo, origin: { host: "github.com", owner: "example", repo: "project" } });
  const restrict = { steps: [{ id: "open_pr", kind: "open_pr", gate: "ask", label: "Open PR" }] } as const;
  setup.workflow = resolveEffectiveProjectWorkflow(key, library, { steps: [...restrict.steps] });
  setup.openPrAuthority = "ask";
  host.readEffectiveFactoryProjectPolicies = async () => new Map([[key, {
    workflow: restrict,
    source: { ref: "refs/remotes/origin/main", commitOid: base }, autopilot: { mode: "semi_auto" },
  }]]);
  vi.spyOn(appServerService, "readFactoryDeliveryRepoThreads").mockImplementation(async () => [{
    threadRef: setup.eligibleThreadRefs[0]!, title: "Work", hostLabel: "local", status: state.active ? "active" : "idle", adoptionAllowed: true,
    worktreePath: linked, branches: ["topic"], issueReferences: [], pullRequests: [],
  }]);
  const complete = ports.owner.advance;
  const authorized: string[] = [];
  ports.owner.advance = async (input) => {
    if (input.step.kind === "prompt" || input.step.kind === "review") {
      await input.authorize();
      state.active = true;
      const review = input.step.kind === "review";
      try {
        await input.authorizeReserved!({
          kind: review ? "review" : "turn", turnId: review ? input.claimId : `pending:${input.threadId}`,
          ownsReservation: () => state.active,
        });
        authorized.push(input.step.kind);
      } finally {
        state.active = false;
      }
    }
    if (input.step.kind === "verify") {
      state.open = true;
      await expect(input.authorize()).rejects.toThrow("review");
      state.open = false;
      state.snoozedUntil = Date.now() + 30_000;
      await expect(input.authorize()).rejects.toThrow("snooz");
      state.snoozedUntil = 0;
    }
    const receipt = await complete(input);
    return input.step.kind === "open_pr" ? { ...receipt, prNumber: 88, prUrl: "https://example.com/pull/88" } : receipt;
  };
  appServerService.installFactoryLaunchOwner(ports.owner);
  const read = () => ports.store.get(identity.backend, identity.threadId);
  return { state, fixture, key, linked, base, git, authorized, read, backend, root };
}

it("rechecks the owning turn, grant, review and dispatch lease after PR confirmation", () =>
  withLinkedOwner(async ({ state, fixture, key, linked, base, git, backend, root }) => {
    vi.spyOn(profile, "resolveActiveProfileDir").mockReturnValue(root);
    vi.spyOn(settings, "getDesktopSettingsService").mockReturnValue({ isForgeEnabled: () => true } as never);
    await appServerService.requestFactoryLaunch();
    const repository = { provider: "github", host: "github.com", owner: "example", repo: "project" } as const;
    const head = git(linked, "rev-parse", "HEAD");
    const localGit = threadGit.defaultThreadGitRunner;
    vi.spyOn(threadGit, "defaultThreadGitRunner").mockImplementation(async (cwd, args, options) => {
      if (args[0] === "ls-remote") return head + "\trefs/heads/topic\n" + base + "\trefs/heads/main";
      if (args.includes("--format=%G?")) return "G";
      return localGit(cwd, args, options);
    });
    const attach = vi.fn(async () => ({ ok: true }));
    Object.assign(backend, {
      getActiveTurnForThread: () => state.active ? { turnId: state.latestTurnId } : undefined,
      prepareOperatorPullRequestPolicy: async () => () => {},
      attachThreadPullRequest: attach,
    });
    Object.assign(fixture.checkout, { worktreePath: linked, headOid: head });
    fixture.git.baseTipCommit = base;
    fixture.activity.agentRunning = true;
    const item = fixture.item();
    item.policyKey = resolveFactoryLaunchPlan(key, linked, "topic", "main", fixture.library, fixture.setup.workflow).policyKey;
    const send = vi.fn();
    let revokeAtDispatch = false;
    Object.assign(appServerService, {
      resolveCanonicalRepositoryKeyForProject: async () => "github.com/example/project",
      readLocalOnlyFactoryItems: async () => [item],
      forgePrToolScope: async () => ({ branch: "topic", directories: [linked] }),
      factoryLaunchPublicationPorts: () => ({ requestGithub: async () => [] }),
      forgePrToolService: (_context: unknown, prepare?: Parameters<OperatorPublication["execute"]>[0]) => ({
        resolveRepository: () => repository,
        prepare: async () => ({ repository }),
        execute: async () => {
          const check = await prepare!(repository, "topic");
          if (revokeAtDispatch) state.granted = false;
          check();
          send();
          return { pullRequest: {
            number: 73, title: "Changes", url: "https://github.com/example/project/pull/73", state: "open", draft: false,
            head: { ref: "topic", sha: head, repository: "example/project" }, base: { ref: "main", sha: base },
          } };
        },
      }),
    });
    const caller = { ...fixture.identity, turnId: "implement", transport: "mcp" as const };
    const args = { repository, head: "topic", base: "main", title: "Changes", body: "Details" };
    const prepare = async () => {
      const result = await appServerService.prepareForgePrToolForAgent("create_pull_request", args, caller);
      expect(result.factoryHandback?.message).toContain(head);
      return result.factoryHandback!;
    };
    await expect(appServerService.runForgePrToolForAgent("create_pull_request", args, caller)).rejects.toThrow("PR Late");
    const stale = await prepare();
    state.latestTurnId = "next";
    await expect(stale.run()).rejects.toThrow("owner");
    state.latestTurnId = "implement";
    const paused = await prepare();
    fixture.setup.automation.paused = true;
    await expect(paused.run()).rejects.toThrow("paused");
    fixture.setup.automation.paused = false;
    const reviewed = await prepare();
    state.open = true;
    await expect(reviewed.run()).rejects.toThrow("review");
    state.open = false;
    const revoked = await prepare();
    revokeAtDispatch = true;
    await expect(revoked.run()).rejects.toThrow("ownership");
    expect(send).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    revokeAtDispatch = false;
    state.granted = true;
    await expect((await prepare()).run()).resolves.toMatchObject({ number: 73, attachedToThread: true });
    expect(send).toHaveBeenCalledOnce();
    expect(attach).toHaveBeenCalledOnce();
  }));

it("starts without a Factory window and rechecks a real linked checkout and the implementing turn", () =>
  withLinkedOwner(async ({ state, fixture, key, linked, base, git, authorized, read }) => {
    const { ports, events, identity } = fixture;
    await appServerService.requestFactoryLaunch();
    state.active = false;
    await appServerService.requestFactoryLaunch();
    expect(events).toEqual([]);
    state.status = "completed";
    state.granted = false;
    await appServerService.requestFactoryLaunch();
    state.granted = true;
    writeFileSync(path.join(linked, "unfinished"), "edits");
    await appServerService.requestFactoryLaunch();
    expect(events).toEqual([]);
    rmSync(path.join(linked, "unfinished"));
    await appServerService.requestFactoryLaunch();
    expect(authorized).toEqual(["prompt", "review"]);
    expect(events.map((input) => input.step.id)).toEqual(["investigate", "review", "rebase", "verify"]);
    const { headOid, baseOid, policyKey } = events[0]!;
    await expect(appServerService.approveFactoryLaunch({
      projectKey: key, ...identity, stepId: "open_pr", approval: { headOid, baseOid, policyKey },
    })).resolves.toEqual({ ok: true, action: "opened_pr", prNumber: 88, prUrl: "https://example.com/pull/88" });
    expect(events.map((input) => input.step.id)).toEqual(["investigate", "review", "rebase", "verify", "open_pr"]);
    expect(events[0]).toMatchObject({ projectKey: key, worktreePath: linked, headOid: git(linked, "rev-parse", "HEAD"), baseOid: base });
    const published = ports.store.get(identity.backend, identity.threadId)!;
    expect(published.done.at(-1)).toMatchObject({ prNumber: 88, prUrl: "https://example.com/pull/88" });
    const interrupted = events.find((input) => input.step.kind === "verify")!.item.run!;
    // A failed implementing turn can settle only its own claimed prompt or
    // repair. Failed unrelated turns cannot settle or authorize anything.
    // Reuse the checkout already verified above while varying terminal metadata.
    const checkout = vi.spyOn(launchCheckout, "confirmFactoryLaunchCheckout").mockResolvedValue(undefined);
    const claims = events.slice(0, 2).map((input) => input.item.run!);
    events.length = 0;
    for (const claim of claims) {
      for (state.status of ["failed", "interrupted", "cancelled"]) {
        const turnId = claim.running!.stepId === "review" ? "repair" : "investigation";
        const running = { ...claim, running: { ...claim.running!, turnId } };
        expect(ports.store.compareAndSet(read(), running)).toBe(true);
        state.latestTurnId = "unrelated";
        await appServerService.requestFactoryLaunch();
        expect(read()).toEqual(running);
        state.latestTurnId = turnId;
        await appServerService.requestFactoryLaunch();
        const stopped = read()!;
        expect(stopped.running).toBeUndefined();
        expect(stopped.failed).toMatchObject({ stepId: claim.running!.stepId, reason: expect.stringContaining(state.status) });
        await appServerService.requestFactoryLaunch();
        expect(read()).toEqual(stopped);
        expect(events).toEqual([]);
      }
    }
    const [investigating] = claims;
    state.status = "interrupted";
    state.latestTurnId = "investigation";
    const attempt = { role: "investigation" as const, turnId: state.latestTurnId, model: "gpt-6", reservedUsd: 1 };
    // The base moved after the turn stopped, so the failure recorded for the old range no longer shows.
    const moved: FactoryWorkflowRun = { ...investigating!, running: undefined, done: [], failed: undefined,
      log: [{ stepId: "investigate", stepLabel: "Investigate", event: "note", headOid, at: 1, attempt }] };
    expect(ports.store.compareAndSet(read(), moved)).toBe(true);
    await appServerService.requestFactoryLaunch();
    expect(events).toEqual([]);
    expect(read()!.failed).toMatchObject({ stepId: "investigate", headOid, baseOid, policyKey, reason: "Factory turn investigation interrupted." });
    // Only the operator's Retry may follow it.
    await expect(appServerService.approveFactoryLaunch({
      projectKey: key, ...identity, stepId: "investigate", approval: { headOid, baseOid, policyKey },
    })).resolves.toEqual({ ok: true, action: "step_started" });
    expect(events.map((input) => input.step.id)).toEqual(["investigate"]);
    checkout.mockRestore();
    expect(ports.store.compareAndSet(read(), interrupted)).toBe(true);
    // Restart may recover a claim, but it cannot use an idle thread as
    // permission for effects after a newer unsuccessful or unknown turn.
    events.length = 0;
    state.latestTurnId = "newer";
    for (state.status of ["failed", "cancelled", ""]) {
      // An open breaker would refuse this for the wrong reason.
      gitLaunchCircuitBreaker.reset();
      await appServerService.requestFactoryLaunch();
      expect(events).toEqual([]);
      expect(ports.store.get(identity.backend, identity.threadId)).toEqual(interrupted);
    }
    git(linked, "commit", "--allow-empty", "-m", "Work after a cancelled turn");
    for (state.status of ["failed", "cancelled"]) {
      await appServerService.requestFactoryLaunch();
      expect(ports.store.get(identity.backend, identity.threadId)).toEqual(interrupted);
    }
  }));

it("says why it waits after the operator stops a turn, and starts nothing until they accept it or finish another", () =>
  withLinkedOwner(async ({ state, fixture, key, read }) => {
    const { ports, events, identity } = fixture;
    state.active = false;
    state.status = "completed";
    await appServerService.requestFactoryLaunch();
    const { headOid, baseOid } = events[0]!;
    const investigating = events[0]!.item.run!;
    vi.spyOn(launchCheckout, "confirmFactoryLaunchCheckout").mockResolvedValue(undefined);
    // The operator's own stopped turn fails nothing. Factory says why it waits, and starts nothing.
    const rows = () => (appServerService as unknown as {
      readLocalOnlyFactoryItems(keys: string[], options: { launch: boolean }): Promise<FactoryLocalItem[]>;
    }).readLocalOnlyFactoryItems([key], { launch: true });
    const idle: FactoryWorkflowRun = { ...investigating, running: undefined, done: [], failed: undefined, log: [] };
    const stop = async (turnId: string, next: string) => {
      state.latestTurnId = turnId;
      state.status = next;
      events.length = 0;
      ports.store.compareAndSet(read(), idle);
      // These turns would be minutes apart, not one burst of Git launches.
      gitLaunchCircuitBreaker.reset();
      await appServerService.requestFactoryLaunch();
      return (await rows())[0]!;
    };
    for (const next of ["interrupted", "cancelled", "failed"]) {
      const row = await stop("mine-" + next, next);
      expect(events).toEqual([]);
      expect(read()).toEqual(idle);
      expect(row.disposition).toMatchObject({ lane: "needs_you", auto: false, stoppedTurn: { turnId: "mine-" + next, status: next },
        reasonLine: `Investigate · The last turn in this thread ${next === "failed" ? "failed" : "was stopped"}, so Factory is waiting` });
    }
    // History can lack the status that the turn's own event reported.
    state.status = "";
    await appServerService.requestFactoryLaunch();
    expect((await rows())[0]!.disposition.stoppedTurn?.turnId).toBe("mine-failed");
    state.status = "failed";
    const { label, request } = launchApproval((await rows())[0]!)!;
    expect(label).toBe("Start Investigate at " + headOid.slice(0, 10));
    await expect(appServerService.approveFactoryLaunch({ projectKey: key, ...identity, ...request,
      approval: { ...request.approval, policyKey: "older" } })).rejects.toThrow("stale");
    expect(events).toEqual([]);
    await appServerService.approveFactoryLaunch({ projectKey: key, ...identity, ...request });
    await appServerService.requestFactoryLaunch();
    // One click accepts that turn, so the later automatic steps don't ask again.
    expect(events.map((input) => input.step.id)).toEqual(["investigate", "review", "rebase", "verify"]);
    expect((await rows())[0]!.disposition.stoppedTurn).toBeUndefined();
    // Another stopped turn needs its own decision, and a completed one needs none.
    expect((await stop("mine-again", "interrupted")).disposition.stoppedTurn?.turnId).toBe("mine-again");
    expect(events).toEqual([]);
    state.latestTurnId = "mine-done";
    state.status = "completed";
    await appServerService.requestFactoryLaunch();
    expect(events.map((input) => input.step.id)).toEqual(["investigate", "review", "rebase", "verify"]);
    expect((await rows())[0]!.disposition.stoppedTurn).toBeUndefined();
    // A Retry covers the turn the operator saw, never one that they stop while its review runs.
    const row = (await rows())[0]!;
    const claim = { ...investigating.running!.claim!, headOid, baseOid, policyKey: row.policyKey!, approved: true };
    await stop("mine-later", "interrupted");
    const reviewing: FactoryWorkflowRun = { ...idle, done: [{ stepId: "investigate", at: 1, headOid, baseOid, policyKey: row.policyKey!, turnId: "mine-done" }],
      running: { stepId: "review", startedAt: 2, turnId: "review-1", claim } };
    expect(ports.store.compareAndSet(read(), reviewing)).toBe(true);
    await appServerService.requestFactoryLaunch();
    expect(events).toEqual([]);
    expect((await rows())[0]!.disposition.stoppedTurn?.turnId).toBe("mine-later");
    // The turn they did see is settled by that Retry, so the later steps don't ask about it.
    ports.store.compareAndSet(read(), { ...reviewing, running: undefined,
      failed: { stepId: "review", headOid, baseOid, policyKey: row.policyKey!, reason: "Review stopped.", at: 3 } });
    const retry = launchApproval((await rows())[0]!)!;
    expect(retry.label).toContain("Retry");
    await appServerService.approveFactoryLaunch({ projectKey: key, ...identity, ...retry.request });
    await appServerService.requestFactoryLaunch();
    expect(events.map((input) => input.step.id)).toEqual(["review", "rebase", "verify"]);
    events.length = 0;
    // Accepting a stopped turn of Factory's own starts the step. It doesn't report that turn as a new failure.
    state.latestTurnId = "factory-1";
    state.status = "interrupted";
    gitLaunchCircuitBreaker.reset();
    ports.store.compareAndSet(read(), { ...idle, log: [{ stepId: "investigate", stepLabel: "Investigate", event: "note", at: 1,
      attempt: { role: "investigation", model: "gpt-6", reservedUsd: 1, turnId: "factory-1" } }] });
    appServerService["factoryStoppedTurns"].observe(buildThreadIdentityKey(identity.backend, identity.threadId), "factory-1", "interrupted");
    const own = launchApproval((await rows())[0]!)!;
    await expect(appServerService.approveFactoryLaunch({ projectKey: key, ...identity, ...own.request })).resolves.toMatchObject({ ok: true });
    expect(events[0]!.step.id).toBe("investigate");
  }));

it("refuses approval through the Agent and Federation owner entry points", async () => {
  resetAppServerServiceForTests();
  const request = {
    backend: "codex" as const, threadId: "ordinary", projectKey, stepId: "open_pr",
    approval: { headOid, baseOid, policyKey: "policy" },
  };
  await expect(appServerService.advanceFactoryLocalStepForOwner(request)).rejects.toThrow("local operator");
  await expect(appServerService.advanceFactoryLocalStep(request)).rejects.toThrow("local operator");
});

it("coalesces a burst of terminal wakes without also scanning the project through legacy delivery", async () => {
  resetAppServerServiceForTests();
  const { library, identity, setup, ports } = automaticFixture();
  const key = setup.projectKey;
  const backend = {
    getCachedNavigationThread: () => ({ projectKey: key, linkedDirectories: [] }),
    isRestartGateClosed: () => false, getStartupProviderRefreshStatus: () => ({ state: "ready" }),
  };
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(backend as never);
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({ snapshot: () => ({ leaseHeld: true }) } as never);
  vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue(ports.store as never);
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => ({ tracking: { [key]: true }, projectPolicies: { [key]: setup.localPolicy }, workflowLibrary: library }),
  } as never);
  const host = appServerService as unknown as {
    ownerNavigationActive: boolean;
    factoryLaunchScheduler: { drain(): Promise<void> };
    resolveFactoryProject: () => Promise<unknown>;
    settleFactoryWorkflowRunForThread: () => Promise<void>;
    getThreadDependencyCoordinator: () => unknown;
    readLocalOnlyFactoryItems: () => Promise<FactoryLocalItem[]>;
  };
  const inventory = vi.fn(async () => []);
  host.ownerNavigationActive = true;
  host.readLocalOnlyFactoryItems = inventory;
  host.resolveFactoryProject = async () => ({ path: "/repo", origin: { remoteName: "origin" } });
  host.settleFactoryWorkflowRunForThread = async () => {};
  host.getThreadDependencyCoordinator = () => ({ handleThreadEvent: async () => {} });
  vi.spyOn(runtime, "getAppStateMode").mockReturnValue("local" as never);
  const forward = vi.spyOn(ports.owner, "onTerminal");
  try {
    appServerService.installFactoryLaunchOwner(ports.owner);
    await host.factoryLaunchScheduler.drain();
    inventory.mockClear();
    for (let i = 0; i < 16; i++) {
      appServerService.handleAgentEventForDependencies({
        backend: identity.backend,
        notification: { method: "turn/completed", params: {
          threadId: identity.threadId, turnId: String(i), turn: { status: "completed" },
        } },
      } as never);
    }
    await host.factoryLaunchScheduler.drain();
    expect(forward).toHaveBeenCalledTimes(16);
    expect(forward).toHaveBeenLastCalledWith({ ...identity, status: "completed", turnId: "15" });
    expect(inventory).toHaveBeenCalledExactlyOnceWith([key], { launch: true });
  } finally {
    appServerService.preparePrPollingShutdown();
  }
});

it("retains after-turn delivery for a local-only project with a PR Late assignment", async () => {
  resetAppServerServiceForTests();
  const { library, identity, setup } = automaticFixture();
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue({
    getCachedNavigationThread: () => ({ projectKey, linkedDirectories: [] }),
  } as never);
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({ snapshot: () => ({ leaseHeld: true }) } as never);
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => ({ tracking: { [projectKey]: true }, projectPolicies: { [projectKey]: setup.localPolicy }, workflowLibrary: library }),
  } as never);
  const host = appServerService as unknown as {
    resolveFactoryProject: () => Promise<unknown>;
    advanceFactoryWorkflowAfterTurn(ref: typeof identity): Promise<void>;
    readLocalOnlyFactoryItems: () => Promise<FactoryLocalItem[]>;
  };
  host.resolveFactoryProject = async () => ({ path: "/repo" });
  const inventory = vi.fn(async () => []);
  host.readLocalOnlyFactoryItems = inventory;
  await host.advanceFactoryWorkflowAfterTurn(identity);
  expect(inventory).toHaveBeenCalledExactlyOnceWith([projectKey]);
});

it("does not retry a missing owner lookup through the legacy executor", async () => {
  resetAppServerServiceForTests();
  const { ports, identity, item } = automaticFixture();
  vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue(ports.store as never);
  const lookup = vi.fn(async () => item() as FactoryLocalItem | undefined).mockResolvedValueOnce(undefined);
  const host = appServerService as unknown as { resolveOwnedLocalItemForAction: typeof lookup };
  host.resolveOwnedLocalItemForAction = lookup;
  await expect(appServerService.advanceFactoryLocalStepForOwner({ projectKey, ...identity, stepId: "investigate" })).rejects.toThrow();
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("a competing hold retries against the admitted claim and never overwrites it", async () => {
  resetAppServerServiceForTests();
  const { ports, item, identity } = automaticFixture();
  const workflow = ports.store;
  const save = workflow.compareAndSet;
  const active = {
    ...identity, workflowId: "pr-late", updatedAt: 1, done: [], resumedGates: [],
    running: { startedAt: 1, stepId: "review", turnId: "concurrent" },
  };
  const compareAndSet = vi.fn<typeof save>((expected, next) => {
    save(undefined, active);
    return save(expected, next);
  });
  vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue({
    ...workflow, compareAndSet, upsert: () => { throw new Error("Unsafe unconditional write"); },
  } as never);
  const host = appServerService as unknown as { resolveOwnedLocalItemForAction: () => Promise<FactoryLocalItem> };
  host.resolveOwnedLocalItemForAction = async () => item();
  await appServerService.advanceFactoryLocalStepForOwner({ projectKey, ...identity, stepId: "review", override: "hold" });
  expect(item().run?.heldUntil).toBeGreaterThan(Date.now());
  expect(item().run?.running).toEqual(active.running);
});

it("normal Factory rows keep primary checkout changes when the execution worktree is second", async () => {
  resetAppServerServiceForTests();
  const host = appServerService as unknown as {
    loadPrStatusRegistry(): Promise<void>;
    getOverlayStore(): unknown;
    hydrateFactoryLocalThreadSummaries(threads: unknown[], backend: unknown, launch?: boolean): Promise<unknown[]>;
  };
  host.getOverlayStore = () => ({ getThreadOverlayStates: async () => ({}) });
  host.loadPrStatusRegistry = async () => {};
  const get = vi.fn((cwd: string) => ({ gitWorkingState: { dirtyFiles: cwd === "/primary" ? 2 : 7 } }));
  const backend = { getThreadGitWorkingStateCache: () => ({ get }) };
  const thread = {
    id: "ordinary", source: "codex", projectKey: "/primary", linkedDirectories: [
      { id: "one", path: "/primary", kind: "local" },
      { id: "two", path: "/primary", worktreePath: "/secondary", kind: "worktree" },
    ],
  };
  expect(await host.hydrateFactoryLocalThreadSummaries([thread], backend)).toMatchObject([{ gitWorkingState: { dirtyFiles: 2 } }]);
  expect(await host.hydrateFactoryLocalThreadSummaries([thread], backend, true)).toMatchObject([{
    factoryTurnCwd: "/secondary", gitWorkingState: { dirtyFiles: 7 },
  }]);
});

it.each([4, 8, 16])("coalesces %i desktop notifications through rebase, failed checks, restart and new work", async (size) => {
  const { item, library, projectKey: key, ports, setup, checkout, events, activity } = automaticFixture();
  const config = { tracking: { [key]: true }, projectPolicies: { [key]: setup.localPolicy }, workflowLibrary: library };
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({ read: () => config } as never);
  vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue(ports.store as never);
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({ snapshot: () => ({ leaseHeld: true }) } as never);
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue({
    isRestartGateClosed: () => false, getStartupProviderRefreshStatus: () => ({ state: "ready" }),
    stackThreadActive: () => activity.agentRunning, threadSettleBusy: () => false, resolvePausedThreadProject: () => false,
  } as never);
  const original = checkout.headOid;
  const rebased = "c".repeat(40);
  const revised = "d".repeat(40);
  const complete = ports.owner.advance;
  ports.owner.advance = async (input) => {
    const result = await complete(input);
    if (input.step.kind === "rebase" && input.headOid === original && result.status === "completed") {
      checkout.headOid = rebased;
      result.evidence.headOid = rebased;
    }
    if (input.step.kind === "verify" && input.headOid === rebased) return { status: "blocked", reason: "Lint failed" };
    return result;
  };
  const inventory = vi.fn(async () => [item()]);
  function start() {
    resetAppServerServiceForTests();
    const host = appServerService as unknown as {
      ownerNavigationActive: boolean;
      readLocalOnlyFactoryItems: typeof inventory;
      confirmFactoryLaunch: typeof ports.confirm;
      factoryLaunchScheduler: { drain(): Promise<void> };
      scheduleAutomaticFactorySteps(items: FactoryLocalItem[]): void;
    };
    host.ownerNavigationActive = true;
    host.readLocalOnlyFactoryItems = inventory;
    host.confirmFactoryLaunch = ports.confirm;
    appServerService.installFactoryLaunchOwner(ports.owner);
    return host;
  }
  activity.agentRunning = true;
  let host = start();
  const wake = async (row: FactoryLocalItem) => {
    for (let i = 0; i < size; i++) host.scheduleAutomaticFactorySteps([row]);
    await host.factoryLaunchScheduler.drain();
  };
  try {
    await host.factoryLaunchScheduler.drain();
    activity.agentRunning = false;
    const stale = item();
    await wake(stale);
    expect(item().run?.failed?.reason).toBe("Lint failed");
    appServerService.preparePrPollingShutdown();
    host = start();
    await host.factoryLaunchScheduler.drain();
    await wake(stale);
    expect(events.some((event) => event.step.kind === "open_pr")).toBe(false);
    checkout.headOid = revised;
    await wake(item());
    await wake(stale);
    const steps = (head: string) => events.filter((event) => event.headOid === head).map((event) => event.step.id);
    expect(steps(original)).toEqual(["investigate", "review", "rebase"]);
    expect(steps(rebased)).toEqual(["investigate", "review", "rebase", "verify"]);
    expect(steps(revised)).toEqual(["investigate", "review", "rebase", "verify", "open_pr"]);
    // One discovery per admitted step plus startup and stale bursts, independent of burst length.
    if (process.env.FACTORY_LAUNCH_METRICS === "1") console.info({ size, effects: events.length, inventories: inventory.mock.calls.length });
    expect(inventory.mock.calls.length).toBeLessThanOrEqual(events.length + 4);
  } finally {
    appServerService.preparePrPollingShutdown();
  }
});

it("hydrates the Claude handoff overlay before automatic launch discovery", async () => {
  resetAppServerServiceForTests();
  const host = appServerService as unknown as {
    loadPrStatusRegistry(): Promise<void>;
    getOverlayStore(): unknown;
    hydrateFactoryLocalThreadSummaries(threads: unknown[], backend: unknown, launch?: boolean):
      Promise<Parameters<typeof launchCheckout.discoverFactoryLaunchThreads>[0]>;
  };
  const handoffOrigin = { taskTitle: "Factory UX design", workspace: { mode: "same_workspace" } };
  host.getOverlayStore = () => ({ getThreadOverlayStates: async () => ({ child: { handoffOrigin } }) });
  host.loadPrStatusRegistry = async () => {};
  const rows = await host.hydrateFactoryLocalThreadSummaries([{
    id: "child", source: "claude", linkedDirectories: [{ id: "one", path: "/test/project", kind: "local" }],
  }], undefined, true);
  const git = vi.fn(async () => "");
  await launchCheckout.discoverFactoryLaunchThreads(rows, new Map([[projectKey, { branch: "main", oid: baseOid }]]), git);
  expect(rows[0]?.handoffOrigin).toEqual(handoffOrigin);
  expect(git).not.toHaveBeenCalled();
});
