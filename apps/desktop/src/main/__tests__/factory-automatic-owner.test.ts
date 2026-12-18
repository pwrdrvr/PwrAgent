import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as registry from "../app-server/backend-registry";
import * as admission from "../storage/factory-admission-storage";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { resolveEffectiveProjectWorkflow } from "@pwragent/shared/factory-workflow";
import { afterEach, expect, it, vi } from "vitest";
import type { FactoryLocalItem, FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { reconcileSettledWorkflowRun } from "../factory/factory-local-threads";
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
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => ({ tracking: { [projectKey]: true }, projectPolicies: { [projectKey]: { autopilotMode: "semi_auto" } } }),
  } as unknown as ReturnType<typeof settings.getExistingDesktopConfigStore>);
  const owner = appServerService as unknown as {
    factoryLaunchScheduler: { request(): void };
    scheduleAutomaticFactorySteps(items: FactoryLocalItem[]): void;
  };
  const request = vi.fn();
  owner.factoryLaunchScheduler = { request };
  owner.scheduleAutomaticFactorySteps([{
    projectKey, backend: "codex", threadId: "ordinary", headOid, workflowId: "pr-late", prMode: "late",
    git: { baseTipCommit: baseOid }, disposition: { auto: true, nextStep: { step } },
  } as FactoryLocalItem]);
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

it("starts without a Factory window and rechecks a real linked checkout and the implementing turn", async () => {
  resetAppServerServiceForTests();
  const root = mkdtempSync(path.join(tmpdir(), "factory-owner-"));
  const repo = path.join(root, "project");
  const linked = path.join(root, "linked");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  try {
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
    const { ports, events, setup, identity, library } = fixture;
    const key = setup.projectKey;
    const config = { tracking: { [key]: true }, projectPolicies: { [key]: setup.localPolicy }, workflowLibrary: library };
    const thread = {
      source: identity.backend, id: identity.threadId, title: "Ordinary", threadStatus: "idle", updatedAt: 1,
      projectKey: linked, factoryTurnCwd: linked, gitBranch: "topic",
      linkedDirectories: [{ path: repo, worktreePath: linked, gitBranch: "topic", kind: "worktree" }],
    };
    let active = true;
    let granted = true;
    let status = "in_progress";
    const backend = {
      listThreads: async () => [thread], isRestartGateClosed: () => false, getStartupProviderRefreshStatus: () => ({ state: "ready" }),
      getActiveTurnForThread: () => active ? "implement" : undefined, reviewsInProgress: () => [],
      stackThreadActive: () => active, threadSettleBusy: () => undefined, resolvePausedThreadProject: () => undefined,
      resolveThreadWorkspaceCwd: async () => linked, isThreadLocked: async () => false,
      readThread: async () => ({ replay: { entries: [{ turn: { id: "implement", status } }] } }),
    };
    vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(backend as never);
    vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({ snapshot: () => ({ leaseHeld: granted }) } as never);
    vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({ read: () => config } as never);
    vi.spyOn(admission, "createFactoryWorkflowRunStorage").mockReturnValue(ports.store as never);
    const host = appServerService as unknown as {
      ownerNavigationActive: boolean;
      hydrateFactoryLocalThreadSummaries: () => Promise<unknown[]>;
      resolveFactoryProject: () => Promise<unknown>;
      readEffectiveFactoryProjectPolicies: () => Promise<unknown>;
    };
    host.ownerNavigationActive = true;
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
      threadRef: setup.eligibleThreadRefs[0]!, title: "Work", hostLabel: "local", status: active ? "active" : "idle", adoptionAllowed: true,
      worktreePath: linked, branches: ["topic"], issueReferences: [], pullRequests: [],
    }]);
    const complete = ports.owner.advance;
    const authorized: string[] = [];
    ports.owner.advance = async (input) => {
      if (input.step.kind === "prompt" || input.step.kind === "review") {
        await input.authorize();
        active = true;
        const review = input.step.kind === "review";
        try {
          await input.authorizeReserved!({
            kind: review ? "review" : "turn", turnId: review ? input.claimId : `pending:${input.threadId}`,
            ownsReservation: () => active,
          });
          authorized.push(input.step.kind);
        } finally {
          active = false;
        }
      }
      return complete(input);
    };
    appServerService.installFactoryLaunchOwner(ports.owner);
    await appServerService.requestFactoryLaunch();
    active = false;
    await appServerService.requestFactoryLaunch();
    expect(events).toEqual([]);
    status = "completed";
    granted = false;
    await appServerService.requestFactoryLaunch();
    granted = true;
    writeFileSync(path.join(linked, "unfinished"), "edits");
    await appServerService.requestFactoryLaunch();
    expect(events).toEqual([]);
    rmSync(path.join(linked, "unfinished"));
    await appServerService.requestFactoryLaunch();
    expect(authorized).toEqual(["prompt", "review"]);
    expect(events.map((input) => input.step.id)).toEqual(["investigate", "review", "rebase", "verify"]);
    const { headOid, baseOid, policyKey } = events[0]!;
    await appServerService.approveFactoryLaunch({
      projectKey: key, ...identity, stepId: "open_pr", approval: { headOid, baseOid, policyKey },
    });
    expect(events.map((input) => input.step.id)).toEqual(["investigate", "review", "rebase", "verify", "open_pr"]);
    expect(events[0]).toMatchObject({ projectKey: key, worktreePath: linked, headOid: git(linked, "rev-parse", "HEAD"), baseOid: base });
  } finally {
    appServerService.preparePrPollingShutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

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
    advanceFactoryWorkflowAfterTurn(ref: typeof identity): Promise<void>;
    readLocalOnlyFactoryItems: () => Promise<FactoryLocalItem[]>;
  };
  const inventory = vi.fn(async () => []);
  host.ownerNavigationActive = true;
  host.readLocalOnlyFactoryItems = inventory;
  try {
    appServerService.installFactoryLaunchOwner(ports.owner);
    await Promise.all(Array.from({ length: 16 }, () => Promise.all([
      host.advanceFactoryWorkflowAfterTurn(identity), appServerService.requestFactoryLaunch(),
    ])));
    expect(inventory).toHaveBeenCalledExactlyOnceWith([key], { launch: true });
  } finally {
    appServerService.preparePrPollingShutdown();
  }
});
