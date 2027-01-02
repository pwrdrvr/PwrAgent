import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  activeFactoryHandback,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  disposeLocalThread,
  factoryBlockingReason,
  type FactoryLocalItem,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import * as backendRegistry from "../app-server/backend-registry";
import {
  appServerService,
  disposeDesktopAppServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";
import * as factoryLocalThreads from "../factory/factory-local-threads";
import * as settingsSingleton from "../settings/desktop-settings-singleton";
import * as admissionStorage from "../storage/factory-admission-storage";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { guardFactoryLaunchCreatePullRequest, guardFactoryLaunchLocalPr } from "../factory-launch-ingress";
import { createFactoryLaunchPublisher } from "../factory-launch-publish";
import { publishOperatorPullRequest, type OperatorPublication } from "../factory-operator-publication";
import {
  acquireHandbackPublishInFlight,
  completeHandbackPublished,
  endFactoryPublicationHandback,
  factoryHandbackEnrollmentDigest,
  handleFactoryPublicationHandbackAction,
  isHandbackPublishInFlight,
  reconcileActivePublicationHandbacks,
  recoverUnreservedPublishingHandback,
  revertHandbackToActive,
  transitionHandbackToPublishing,
  type FactoryPublicationHandbackPorts,
} from "../factory/factory-publication-handback";
import {
  FACTORY_UX_LATE_DESIGN,
  FACTORY_UX_MISSING_DESIGN,
  factoryLaunchUx,
  factoryUxCheckNeededMessage,
  isIdleSameWorkspaceUxChild,
} from "../factory/factory-launch-ux";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { runIsolatedGitSync } from "./helpers/isolated-git";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function handbackPortsFixture(options?: {
  backend?: "codex" | "acp:antigravity";
  db?: StateDb;
  openPrAuthority?: "auto_ready" | "ask";
  forgeAccess?: "allow" | "auto" | "ask" | "off";
  pulls?: unknown[];
}) {
  const projectKey = "directory:/test/project";
  const fixture = automaticFixture(options?.openPrAuthority ?? "auto_ready", projectKey);
  const backend = options?.backend ?? "acp:antigravity";
  const threadId = backend === "acp:antigravity" ? "agy-thread" : "ordinary";
  const threadRef = buildThreadUrl({ backend, threadId });
  fixture.setup.eligibleThreadRefs = [threadRef];
  const evidenceDir = makeTempDir("factory-handback-evidence-");
  const origin = { host: "github.com", owner: "sample", repo: "project", remoteName: "origin" };
  const store = options?.db ? new SqliteFactoryWorkflowRunStore(options.db) : fixture.ports.store;
  fixture.ports.store = store;

  let tracked = true;
  let mode: "live" | "observe" = "live";
  let excluded: string[] = [];
  let semiAuto = true;
  let leaseHeld = true;
  let forgeEnabled = true;
  let forgeAccess: "allow" | "auto" | "ask" | "off" = options?.forgeAccess ?? "ask";
  let openingPr = false;
  let schedulerBusy = false;
  let activeTurnId: string | undefined;
  let liveReviewRunning = false;
  let pulls: unknown[] = options?.pulls ?? [];
  let githubError: Error | undefined;
  let dispatchHold: FactoryLocalItem["dispatchHold"];
  let unconfirmedPr = false;

  const readConfig = () => ({
    tracking: { [projectKey]: tracked },
    projectPolicies: { [projectKey]: { autopilotMode: semiAuto ? ("semi_auto" as const) : ("observe" as const) } },
    workflowLibrary: {
      workflows: [],
      snippets: [],
      assignments: {
        [projectKey]: {
          ...fixture.library.assignments[projectKey]!,
          automation: {
            ...fixture.library.assignments[projectKey]!.automation,
            mode,
            excludedThreadRefs: excluded,
          },
        },
        "directory:/test/unrelated": {
          workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
          automation: {
            mode: "live" as const,
            paused: false,
            excludedThreadRefs: [],
            repairAuthority: "ask" as const,
            mergeAuthority: "observe" as const,
            spendUsd: 10,
            models: {},
          },
        },
      },
    } satisfies FactoryWorkflowLibrarySnapshot,
  });

  const buildItem = (): FactoryLocalItem => {
    const base = fixture.item();
    const run = store.get(backend, threadId);
    const merged: FactoryLocalItem = {
      ...base,
      backend,
      threadId,
      threadRef,
      key: `thread:${backend}:${threadId}`,
      harnessLabel: backend === "acp:antigravity" ? "Antigravity" : "Codex",
      run,
      ...(dispatchHold ? { dispatchHold } : {}),
      ...(unconfirmedPr ? { unconfirmedPr: true } : {}),
    };
    const disposition = disposeLocalThread({
      plan: merged.plan,
      agentRunning: merged.agentRunning,
      autopilotMode: semiAuto ? "semi_auto" : "observe",
      run: merged.run,
      workflowId: merged.workflowId,
      worktreePath: merged.worktreePath,
      branch: merged.branch,
      headOid: merged.headOid,
      baseBranch: merged.baseBranch,
      policyKey: merged.policyKey,
      idleSinceAt: merged.lastActivityAt,
      stoppedTurn: merged.disposition.stoppedTurn,
      continuation: merged.continuation,
      unconfirmedPr: merged.unconfirmedPr,
      dispatchHold: merged.dispatchHold,
      now: 100,
    });
    return { ...merged, disposition };
  };

  let clock = 1_700_000_000_000;
  const ports: FactoryPublicationHandbackPorts = {
    evidenceDir,
    leaseHeld: () => leaseHeld,
    readConfig,
    readItem: async (_projectKey, b, t) => (b === backend && t === threadId ? buildItem() : undefined),
    readSetup: async () => structuredClone({
      ...fixture.setup,
      tracked,
      effectiveMode: semiAuto ? "semi_auto" : "observe",
      automation: { ...fixture.setup.automation, mode, excludedThreadRefs: excluded },
    }),
    resolveOrigin: async () => origin,
    resolveForgeAccess: async () => forgeAccess,
    isForgeEnabled: () => forgeEnabled,
    isOpeningPullRequest: () => openingPr,
    isSchedulerBusy: () => schedulerBusy,
    activeTurnId: () => activeTurnId,
    isLiveReviewRunning: () => liveReviewRunning,
    requestGithub: async () => {
      if (githubError) throw githubError;
      return pulls;
    },
    store,
    now: () => ++clock,
  };

  return {
    projectKey,
    backend,
    threadId,
    threadRef,
    evidenceDir,
    origin,
    fixture,
    store,
    ports,
    readConfig,
    buildItem,
    setTracked: (v: boolean) => { tracked = v; },
    setMode: (v: "live" | "observe") => { mode = v; },
    setExcluded: (v: string[]) => { excluded = v; },
    setSemiAuto: (v: boolean) => { semiAuto = v; },
    setLeaseHeld: (v: boolean) => { leaseHeld = v; },
    setForgeEnabled: (v: boolean) => { forgeEnabled = v; },
    setForgeAccess: (v: "allow" | "auto" | "ask" | "off") => { forgeAccess = v; },
    setOpeningPr: (v: boolean) => { openingPr = v; },
    setSchedulerBusy: (v: boolean) => { schedulerBusy = v; },
    setActiveTurnId: (v: string | undefined) => { activeTurnId = v; },
    setLiveReviewRunning: (v: boolean) => { liveReviewRunning = v; },
    setPulls: (v: unknown[]) => { pulls = v; },
    setGithubError: (v: Error | undefined) => { githubError = v; },
    setDispatchHold: (v: FactoryLocalItem["dispatchHold"]) => { dispatchHold = v; },
    setUnconfirmedPr: (v: boolean) => { unconfirmedPr = v; },
  };
}

function writeSettledUxHoldJournal(
  evidenceDir: string,
  backend: string,
  threadId: string,
  claimId: string,
  turnId: string,
) {
  const reviewsDir = join(evidenceDir, "reviews");
  mkdirSync(reviewsDir, { recursive: true });
  const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  const writeJson = (key: string, value: unknown) => {
    writeFileSync(join(reviewsDir, digest([key]) + ".json"), JSON.stringify(value));
  };
  const attemptKey = "review-" + digest([claimId, 0]);
  writeJson(attemptKey, { claimId, round: 0 });
  writeJson(attemptKey + ".start", { turnId });
  writeJson("turn-" + digest([backend, threadId, turnId]) + ".end", "completed");
}

describe("PR Late blocking reasons & deliberate scoped publication handback", () => {
  it("reproduces Antigravity thread blocked by Codex investigation across ingress, scheduler, and read_factory_state even while owner asks for status", async () => {
    const f = handbackPortsFixture({ backend: "acp:antigravity" });
    const reason = "Implementing session is pinned to its provider.";
    f.fixture.setup.plan.holds = [reason];
    f.fixture.ports.discover = async () => [f.buildItem()];

    // 1. Scheduler records dispatch hold without silently falling back or handing back.
    const scheduler = createFactoryAutomaticScheduler(f.fixture.ports);
    scheduler.request();
    await scheduler.drain();
    const hold = scheduler.lastDispatchHold(f.buildItem());
    expect(hold).toMatchObject({ stepId: "investigate", stepLabel: "Investigate", reason });
    expect(f.store.get(f.backend, f.threadId)?.handback).toBeUndefined();

    // 2. While the operator asks the Antigravity thread for status (agentRunning = true),
    // the exact blocking reason remains visible in scheduler disposition, ingress, and read_factory_state.
    f.setDispatchHold(hold);
    f.fixture.activity.agentRunning = true;
    const runningItem = f.buildItem();
    expect(runningItem.disposition.pill).toBe("Dispatch held · turn running");
    expect(runningItem.disposition.reasonLine).toBe(reason);
    expect(factoryBlockingReason(runningItem)).toMatchObject({
      source: "denied",
      stepId: "investigate",
      reason,
      recoverable: false,
    });

    // Scheduler lookup still matches while status turn is running.
    expect(scheduler.lastDispatchHold(runningItem)).toEqual(hold);

    // Ingress refuses create_pull_request with the actual blocking reason (not generic refusal).
    const repo = { provider: "github" as const, host: "github.com", owner: "sample", repo: "project" };
    await expect(guardFactoryLaunchCreatePullRequest(
      f.readConfig(),
      { repository: repo, head: runningItem.branch, backend: f.backend, threadId: f.threadId },
      async () => "github.com/sample/project",
      async () => [runningItem],
      { base: "main" },
    )).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining(reason),
    });

    // Non-owner caller does NOT see private blocking diagnostics.
    await expect(guardFactoryLaunchCreatePullRequest(
      f.readConfig(),
      { repository: repo, head: runningItem.branch, backend: "codex", threadId: "other-thread" },
      async () => "github.com/sample/project",
      async () => [runningItem],
      { base: "main" },
    )).rejects.toSatisfy((error: unknown) => {
      const msg = String(error);
      return msg.includes("PR Late") && !msg.includes(reason);
    });

    // read_factory_state shows the actual blocking reason + publication owner while agentRunning = true.
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [{ key: f.projectKey, label: "Project", path: "/test/project", tracked: true }],
      readProject: async () => ({
        projectKey: f.projectKey,
        projectLabel: "Project",
        repository: "sample/project",
        rows: [],
        counts: { total: 0, open: 0, draft: 0, green: 0, red: 0, pending: 0 },
        generatedAt: 100,
      } as never),
      readFocus: () => undefined,
      sendUiCommand: async () => undefined,
      readPolicy: async () => ({
        source: { ref: "main", commitOid: runningItem.git.baseTipCommit!, path: ".pwragent/FACTORY.md", found: false },
        autopilot: { mode: "semi_auto" },
        triage: { enabled: false },
        intake: {},
        verify: { commands: [] },
        review: { required: true },
        seats: { requiredHuman: 0 },
        riskRouting: {},
      } as never),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      readLocalItems: async () => [runningItem],
    } as never);
    const stateRes = await handler({
      operation: "read_factory_state",
      args: { projectKey: f.projectKey },
      context: { caller: { backend: f.backend, threadId: f.threadId, transport: "mcp" } },
    } as never);
    expect(stateRes).toMatchObject({
      ok: true,
      data: {
        lanes: {
          "Agents working": [
            expect.objectContaining({
              threadRef: f.threadRef,
              reason,
              agentRunning: true,
              blocking: expect.objectContaining({ source: "denied", stepId: "investigate", reason }),
              publication: { owner: "factory", state: "factory" },
            }),
          ],
        },
      },
    });

    // 3. Deliberate operator-only preview & confirm SUCCEEDS even while the status turn is running.
    const previewRes = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "preview",
      projectKey: f.projectKey,
      backend: f.backend,
      threadId: f.threadId,
    });
    expect(previewRes).toMatchObject({
      ok: true,
      action: "preview",
      preview: {
        branch: runningItem.branch,
        headOid: runningItem.headOid,
        blocking: expect.objectContaining({ source: "denied", reason }),
        forgeAccess: "ask",
      },
    });
    if (!previewRes.ok || previewRes.action !== "preview") throw new Error("Expected preview");
    expect(previewRes.preview.steps.find((step) => step.stepId === "commit")?.state).toBe("done");
    expect(previewRes.preview.steps.find((step) => step.stepId === "investigate")?.state).toBe("not_done");

    const confirmRes = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "confirm",
      projectKey: f.projectKey,
      backend: f.backend,
      threadId: f.threadId,
      digest: previewRes.digest,
    });
    expect(confirmRes).toMatchObject({
      ok: true,
      action: "confirm",
      handback: {
        state: "active",
        branch: runningItem.branch,
        headOid: runningItem.headOid,
      },
    });

    // Unrelated assignment is untouched, and no step was marked passed.
    expect(f.readConfig().workflowLibrary.assignments["directory:/test/unrelated"]?.automation.mode).toBe("live");
    const handedItem = f.buildItem();
    expect(handedItem.run?.done).toEqual([]);
    expect(activeFactoryHandback(handedItem)?.state).toBe("active");
    expect(handedItem.disposition.pill).toBe("Handed to thread · turn running");

    // Ingress now admits create_pull_request for this exact branch/head.
    await expect(guardFactoryLaunchCreatePullRequest(
      f.readConfig(),
      { repository: repo, head: handedItem.branch, backend: f.backend, threadId: f.threadId },
      async () => "github.com/sample/project",
      async () => [handedItem],
      { base: "main" },
    )).resolves.toMatchObject({ threadId: f.threadId });

    // PR Late publisher and scheduler are fenced while handback is active.
    expect(() => guardFactoryLaunchLocalPr(f.readConfig(), handedItem)).toThrow(/Return it to PR Late first/);
    await expect(scheduler.approve({
      projectKey: f.projectKey,
      backend: f.backend,
      threadId: f.threadId,
      stepId: "investigate",
      approval: { headOid: handedItem.headOid!, baseOid: handedItem.git.baseTipCommit!, policyKey: handedItem.policyKey! },
    })).rejects.toThrow(/Return it to PR Late first/);
    const publisher = createFactoryLaunchPublisher({
      evidenceDir: f.evidenceDir,
      resolveOrigin: async () => f.origin,
      requestGithub: async () => [],
      attach: async () => {},
      validate: async () => {},
      validateReview: async () => {},
      observePublication: async () => {},
    });
    await expect(publisher.advance({
      item: handedItem,
      step: handedItem.plan.find((p) => p.step.kind === "open_pr")!.step,
      headOid: handedItem.headOid!,
      baseOid: handedItem.git.baseTipCommit!,
      policyKey: handedItem.policyKey!,
      planDigest: "plan",
      claimId: "c1",
      resume: false,
      reconcileOnly: false,
      automation: f.fixture.setup.automation,
      authorize: async () => {},
    } as never)).resolves.toMatchObject({
      status: "blocked",
      reason: expect.stringMatching(/Return it to PR Late first/),
    });
    scheduler.dispose();
  });

  it("reproduces UI work with only after-the-fact Claude clearance (missing upfront design + late design + idle UX child ordering + post-turn uxHold)", async () => {
    const repoDir = makeTempDir("factory-ux-repro-");
    runIsolatedGitSync(repoDir, ["init", "-b", "main"]);
    runIsolatedGitSync(repoDir, ["config", "user.email", "test@example.com"]);
    runIsolatedGitSync(repoDir, ["config", "user.name", "Test"]);
    writeFileSync(join(repoDir, "README.md"), "init\n");
    runIsolatedGitSync(repoDir, ["add", "."]);
    runIsolatedGitSync(repoDir, ["commit", "-m", "base"]);
    const baseOid = runIsolatedGitSync(repoDir, ["rev-parse", "HEAD"]).trim();
    runIsolatedGitSync(repoDir, ["checkout", "-b", "feat/ui-panel"]);
    writeFileSync(join(repoDir, "src/panel.tsx").replace("src/panel.tsx", "panel.tsx"), "export const Panel = () => null;\n");
    runIsolatedGitSync(repoDir, ["add", "."]);
    runIsolatedGitSync(repoDir, ["commit", "-m", "ui edit"]);
    const headOid = runIsolatedGitSync(repoDir, ["rev-parse", "HEAD"]).trim();

    const evidenceDir = makeTempDir("factory-ux-evidence-");
    const replies = new Map<string, string>();
    const ux = factoryLaunchUx(evidenceDir, async ({ turnId }) => replies.get(turnId));
    const childOrigin = {
      sourceBackend: "acp:antigravity" as const,
      sourceThreadId: "ui-owner",
      taskTitle: "Factory UX design",
      groupingMode: "subthread" as const,
      seedMode: "clean" as const,
      createdAt: 100,
      workspace: {
        mode: "same_workspace" as const,
        cwd: repoDir,
        branch: "feat/ui-panel",
        git: { kind: "none" as const, worktreeCreationAvailable: false as const, unavailableReason: "test" },
      },
    };

    // Case A: After-the-fact FACTORY_UX_CLEAR with no upfront FACTORY_UX_DESIGN.
    ux.accepted({ threadId: "claude-child", turnId: "clear-1", origin: childOrigin, model: "opus[1m]", reasoningEffort: "high" });
    replies.set("clear-1", `Looks good\nFACTORY_UX_CLEAR ${headOid}`);
    await ux.ended({ backend: "claude", threadId: "claude-child", turnId: "clear-1", status: "completed" });

    const uxTarget = {
      backend: "acp:antigravity" as const,
      threadId: "ui-owner",
      worktreePath: repoDir,
      branch: "feat/ui-panel",
      baseBranch: "main",
      baseOid,
      headOid,
      step: { id: "investigate", kind: "prompt" as const, label: "Investigate", gate: "auto" as const },
      item: {
        backend: "acp:antigravity" as const,
        plan: [{ step: { id: "investigate", kind: "prompt" as const, label: "Investigate", gate: "auto" as const }, phase: "pre_pr" as const, status: "current" as const }],
      },
    };
    await expect(ux.ux(uxTarget as never)).rejects.toThrow(FACTORY_UX_MISSING_DESIGN);
    expect(FACTORY_UX_MISSING_DESIGN.length).toBeLessThanOrEqual(240);
    expect(FACTORY_UX_LATE_DESIGN.length).toBeLessThanOrEqual(240);
    expect(factoryUxCheckNeededMessage("claude-child", headOid).length).toBeLessThanOrEqual(240);
    // Refusal still records childRef for identity exemption without granting evidence.
    expect(ux.childRef({
      backend: "acp:antigravity",
      threadId: "ui-owner",
      worktreePath: repoDir,
      branch: "feat/ui-panel",
    })).toBe("pwragent://thread/claude-child?backend=claude");

    // Case B: Late FACTORY_UX_DESIGN recorded AFTER UI edits already existed on the branch.
    ux.accepted({ threadId: "claude-child", turnId: "design-late", origin: childOrigin, model: "opus[1m]", reasoningEffort: "high" });
    replies.set("design-late", `Late design\nFACTORY_UX_DESIGN ${headOid}`);
    await ux.ended({ backend: "claude", threadId: "claude-child", turnId: "design-late", status: "completed" });
    await expect(ux.ux(uxTarget as never)).rejects.toThrow(FACTORY_UX_LATE_DESIGN);

    // Case C: Idle same-workspace Claude UX child BEFORE and AFTER owner in inventory
    // never masks the owner's blocking reason as a competing publisher.
    const f = handbackPortsFixture({ backend: "acp:antigravity" });
    f.fixture.checkout.worktreePath = repoDir;
    f.fixture.checkout.branch = "feat/ui-panel";
    f.fixture.checkout.headOid = headOid;
    f.fixture.git.baseTipCommit = baseOid;
    const ownerBase = f.buildItem();
    const failedRun: FactoryWorkflowRun = {
      backend: f.backend,
      threadId: f.threadId,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      done: [],
      resumedGates: [],
      updatedAt: 100,
      failed: {
        stepId: "investigate",
        reason: FACTORY_UX_MISSING_DESIGN,
        headOid,
        baseOid,
        policyKey: ownerBase.policyKey,
        at: 100,
      },
    };
    f.store.compareAndSet(undefined, failedRun);
    f.fixture.activity.agentRunning = true;
    const ownerItem = f.buildItem();
    const childItem: FactoryLocalItem = {
      ...ownerItem,
      backend: "claude",
      threadId: "claude-child",
      threadRef: "pwragent://thread/claude-child?backend=claude",
      key: "thread:claude:claude-child",
      agentRunning: false,
      run: undefined,
    };
    const isUxChild = (owner: FactoryLocalItem, candidate: FactoryLocalItem) =>
      isIdleSameWorkspaceUxChild({
        owner,
        candidate: {
          backend: candidate.backend,
          threadRef: candidate.threadRef,
          handoffOrigin: {
            ...childOrigin,
            sourceBackend: owner.backend,
            sourceThreadId: owner.threadId,
          },
          worktreePath: candidate.worktreePath,
          branch: candidate.branch,
          idle: !candidate.agentRunning,
          hasRun: Boolean(candidate.run?.running),
        },
      });
    const repo = { provider: "github" as const, host: "github.com", owner: "sample", repo: "project" };
    for (const ordered of [[childItem, ownerItem], [ownerItem, childItem]]) {
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: ownerItem.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => ordered,
        { base: "main", isUxChild },
      )).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringContaining(FACTORY_UX_MISSING_DESIGN),
      });
    }

    // Active UX child refuses with active-child message instead of allowing publication.
    childItem.agentRunning = true;
    await expect(guardFactoryLaunchCreatePullRequest(
      f.readConfig(),
      { repository: repo, head: ownerItem.branch, backend: f.backend, threadId: f.threadId },
      async () => "github.com/sample/project",
      async () => [childItem, ownerItem],
      { base: "main", uxChildRef: () => childItem.threadRef },
    )).rejects.toThrow(/UX child is still running/);

    // Case D: Settled post-turn uxHold allows handback, preserves run.running with heldClaim,
    // and returning resumes the same paid claim.
    const uxHoldMsg = factoryUxCheckNeededMessage("claude-child", headOid);
    const uxHoldRun: FactoryWorkflowRun = {
      backend: f.backend,
      threadId: f.threadId,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      done: [{ stepId: "commit", headOid, baseOid, policyKey: ownerBase.policyKey, at: 50 }],
      resumedGates: [{ stepId: "commit", headOid, baseOid, policyKey: ownerBase.policyKey, at: 50 }],
      updatedAt: 100,
      running: {
        stepId: "investigate",
        startedAt: 90,
        turnId: "paid-turn-1",
        uxHold: uxHoldMsg,
        claim: {
          claimId: "claim-ux-1",
          planDigest: "plan",
          projectKey: f.projectKey,
          worktreePath: repoDir,
          branch: "feat/ui-panel",
          baseBranch: "main",
          headOid,
          baseOid,
          policyKey: ownerBase.policyKey!,
        },
      },
    };
    f.store.compareAndSet(failedRun, uxHoldRun);
    writeSettledUxHoldJournal(f.evidenceDir, f.backend, f.threadId, "claim-ux-1", "paid-turn-1");
    f.setActiveTurnId("status-turn-99"); // Ordinary status turn != paid claim turn!

    const preview = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "preview",
      projectKey: f.projectKey,
      backend: f.backend,
      threadId: f.threadId,
    });
    expect(preview).toMatchObject({
      ok: true,
      action: "preview",
      preview: {
        heldClaim: { claimId: "claim-ux-1", stepId: "investigate", turnId: "paid-turn-1" },
        blocking: { source: "ux", reason: uxHoldMsg },
      },
    });
    if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
    const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "confirm",
      projectKey: f.projectKey,
      backend: f.backend,
      threadId: f.threadId,
      digest: preview.digest,
    });
    expect(confirmed.ok && confirmed.action === "confirm").toBe(true);
    if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");

    // Prior evidence (done, resumedGates, running claim) is completely preserved!
    const storedAfterConfirm = f.store.get(f.backend, f.threadId)!;
    expect(storedAfterConfirm.running).toEqual(uxHoldRun.running);
    expect(storedAfterConfirm.done).toEqual(uxHoldRun.done);
    expect(storedAfterConfirm.resumedGates).toEqual(uxHoldRun.resumedGates);

    // Returning to PR Late ends handback and leaves the paid claim intact for resumption.
    const returned = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "return",
      backend: f.backend,
      threadId: f.threadId,
      handbackId: confirmed.handback.id,
    });
    expect(returned).toMatchObject({ ok: true, action: "return", handback: { state: "ended", endReason: "the operator returned it" } });
    expect(f.store.get(f.backend, f.threadId)?.running).toEqual(uxHoldRun.running);
  });

  it("enforces branch drift, active claims, permission denials, duplicate actions, reopen, and re-enrollment", async () => {
    const { dbPath, tempDir } = createTempStateDb("factory-handback-edges-");
    const db = StateDb.open(dbPath);
    try {
      const f = handbackPortsFixture({ backend: "acp:antigravity", db });
      const baseItem = f.buildItem();
      f.setDispatchHold({ stepId: "investigate", stepLabel: "Investigate", reason: "Implementing session is pinned to its provider.", at: 100 });

      // Permission denial: forge tools off.
      f.setForgeAccess("off");
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, action: "preview", refusal: expect.stringContaining("Agent forge tools") });
      f.setForgeAccess("ask");

      // Active claims: working claim, quota hold, busy scheduler, opening PR, live review all refuse preview.
      f.setSchedulerBusy(true);
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("checking this branch") });
      f.setSchedulerBusy(false);

      f.setOpeningPr(true);
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("already opening") });
      f.setOpeningPr(false);

      f.setLiveReviewRunning(true);
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("Finish the review") });
      f.setLiveReviewRunning(false);

      // Reopen checks: existing open draft PR & closed PR at exact head refuse.
      const repoFull = { full_name: "sample/project" };
      f.setPulls([{
        number: 11, html_url: "https://github.com/sample/project/pull/11", state: "open", draft: true,
        head: { ref: baseItem.branch, sha: baseItem.headOid, repo: repoFull },
        base: { ref: "main", sha: baseItem.git.baseTipCommit, repo: repoFull },
      }]);
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("PR #11") });

      f.setPulls([{
        number: 12, html_url: "https://github.com/sample/project/pull/12", state: "closed", draft: false,
        head: { ref: baseItem.branch, sha: baseItem.headOid, repo: repoFull },
        base: { ref: "main", sha: baseItem.git.baseTipCommit, repo: repoFull },
      }]);
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("PR #12 for this commit is closed") });
      f.setPulls([]);

      // Confirm + duplicate confirm (idempotent, same receipt) + stale digest rejection.
      const p1 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      });
      if (!p1.ok || p1.action !== "preview") throw new Error("Expected preview");
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: "wrong-digest",
      })).rejects.toThrow(/Review it again/);

      const c1 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: p1.digest,
      });
      const c2 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: p1.digest,
      });
      expect(c1.ok && c1.action === "confirm").toBe(true);
      expect(c2).toMatchObject({ ok: true, action: "confirm", reused: true, handback: { id: (c1 as { handback: { id: string } }).handback.id } });

      // Reload across SQLite restart preserves handback & listWithHandback finds it.
      const reopenedDb = StateDb.open(dbPath);
      try {
        const reopenedStore = new SqliteFactoryWorkflowRunStore(reopenedDb);
        expect(reopenedStore.get(f.backend, f.threadId)?.handback?.id).toBe((c1 as { handback: { id: string } }).handback.id);
        expect(reopenedStore.listWithHandback()).toHaveLength(1);
      } finally {
        reopenedDb.close();
      }

      // Crash recovery: unreserved `publishing` recovers to `active` (also guarded by in-flight publish & Return).
      const handbackId = (c1 as { handback: { id: string } }).handback.id;
      const pubRun = transitionHandbackToPublishing(f.store, f.backend, f.threadId, handbackId, 200, "tok-1");
      expect(pubRun?.handback?.state).toBe("publishing");
      // Second concurrent transition is refused (never overwrites or succeeds on `publishing`).
      expect(transitionHandbackToPublishing(f.store, f.backend, f.threadId, handbackId, 200, "tok-2")).toBeUndefined();
      // Wrong attempt token cannot revert `publishing` -> `active`.
      expect(revertHandbackToActive(f.store, f.backend, f.threadId, handbackId, 200, "tok-2")).toBe(false);
      // In-flight guard prevents crash recovery from racing a live create.
      const releaseInFlight = acquireHandbackPublishInFlight(f.backend, f.threadId)!;
      try {
        const stillPublishing = await recoverUnreservedPublishingHandback({
          directory: f.evidenceDir,
          store: f.store,
          run: pubRun!,
          origin: f.origin,
          now: 201,
        });
        expect(stillPublishing.handback?.state).toBe("publishing");
      } finally {
        releaseInFlight();
      }
      // Once not in flight and no create receipt exists on disk, recovery moves `publishing` -> `active`.
      const recovered = await recoverUnreservedPublishingHandback({
        directory: f.evidenceDir,
        store: f.store,
        run: pubRun!,
        origin: f.origin,
        now: 201,
      });
      expect(recovered.handback?.state).toBe("active");

      // Crash recovery also works via Return when unreserved, and refuses Return when a suffixed `.create-after-12` receipt exists.
      const pubRun2 = transitionHandbackToPublishing(f.store, f.backend, f.threadId, handbackId, 202, "tok-3")!;
      const pubDir = join(f.evidenceDir, "publication");
      mkdirSync(pubDir, { recursive: true });
      const branchKey = createHash("sha256")
        .update(JSON.stringify(["github.com", "sample", "project", baseItem.branch]))
        .digest("hex");
      writeFileSync(join(pubDir, `${branchKey}.create`), "old");
      writeFileSync(join(pubDir, `${branchKey}.delivered`), "old:12");
      writeFileSync(join(pubDir, `${branchKey}.create-after-12`), "new-pending");
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "return", backend: f.backend, threadId: f.threadId, handbackId,
      })).rejects.toThrow(/already have reached GitHub/);
      // Removing the pending post-closed-PR receipt lets crash recovery restore `active` cleanly.
      rmSync(join(pubDir, `${branchKey}.create-after-12`));
      const recovered2 = await recoverUnreservedPublishingHandback({
        directory: f.evidenceDir, store: f.store, run: pubRun2, origin: f.origin, now: 203,
      });
      expect(recovered2.handback?.state).toBe("active");
      rmSync(join(pubDir, `${branchKey}.create`));
      rmSync(join(pubDir, `${branchKey}.delivered`));

      // Re-enrollment: live -> observe ends active handback; observe -> live does NOT resurrect it.
      f.setMode("observe");
      const ended = await reconcileActivePublicationHandbacks({
        store: f.store as SqliteFactoryWorkflowRunStore,
        readConfig: f.readConfig,
      });
      expect(ended).toBe(1);
      expect(f.store.get(f.backend, f.threadId)?.handback?.state).toBe("ended");
      // listWithHandback filters out ended/published rows so open handbacks are never crowded out.
      expect((f.store as SqliteFactoryWorkflowRunStore).listWithHandback()).toHaveLength(0);
      f.setMode("live");
      expect(activeFactoryHandback(f.buildItem())).toBeUndefined();

      // Ingress explains why the previous handback ended when blocked, accepts clean ready items
      // (for both same and older commits) and unconfirmed PR reconciliation, and never suggests
      // handback on quota or unconfirmed_pr holds.
      const endedItem = f.buildItem();
      const repo = { provider: "github" as const, host: "github.com", owner: "sample", repo: "project" };
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: endedItem.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => [endedItem],
        { base: "main" },
      )).rejects.toThrow(/ended because/);
      // Clean ready item with an ended handback for the SAME commit is accepted when offering confirmation.
      const readySameCommit: FactoryLocalItem = {
        ...endedItem,
        dispatchHold: undefined,
      };
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: readySameCommit.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => [readySameCommit],
        { base: "main" },
      )).resolves.toBe(readySameCommit);
      // Clean ready item with an ended handback for an OLDER commit is also accepted.
      const readyNewerCommit: FactoryLocalItem = {
        ...readySameCommit,
        headOid: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      };
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: readyNewerCommit.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => [readyNewerCommit],
        { base: "main" },
      )).resolves.toBe(readyNewerCommit);
      // Unconfirmed PR reconciliation with an ended handback is still accepted when offering confirmation,
      // while refusing without offer tells the operator to check GitHub (not to hand back publication).
      const unconfirmedWithEnded: FactoryLocalItem = {
        ...readySameCommit,
        unconfirmedPr: true,
      };
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: unconfirmedWithEnded.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => [unconfirmedWithEnded],
        { base: "main" },
      )).resolves.toBe(unconfirmedWithEnded);
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: unconfirmedWithEnded.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => [unconfirmedWithEnded],
      )).rejects.toSatisfy((error: unknown) => {
        const msg = String(error);
        return msg.includes("ended because")
          && msg.includes("Check GitHub for the unconfirmed PR first")
          && !msg.includes("Hand back publication");
      });
      const quotaItem: FactoryLocalItem = {
        ...endedItem,
        dispatchHold: undefined,
        run: {
          ...endedItem.run!,
          handback: undefined,
          running: { stepId: "investigate", startedAt: 100, quotaHold: "Plan quota reached." },
        },
      };
      await expect(guardFactoryLaunchCreatePullRequest(
        f.readConfig(),
        { repository: repo, head: quotaItem.branch, backend: f.backend, threadId: f.threadId },
        async () => "github.com/sample/project",
        async () => [quotaItem],
        { base: "main" },
      )).rejects.toSatisfy((error: unknown) => {
        const msg = String(error);
        return msg.includes("Plan quota reached.") && !msg.includes("Hand back publication");
      });

      // New handback + branch drift (headOid advances) ends it automatically.
      const p2 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      });
      if (!p2.ok || p2.action !== "preview") throw new Error("Expected preview 2");
      const c3 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: p2.digest,
      });
      expect(c3.ok && c3.action === "confirm").toBe(true);

      // Base branch advance alone does NOT end handback.
      f.fixture.git.baseTipCommit = "d".repeat(40);
      expect(activeFactoryHandback(f.buildItem())?.state).toBe("active");

      // New commit (headOid change) DOES end handback.
      f.fixture.checkout.headOid = "e".repeat(40);
      expect(activeFactoryHandback(f.buildItem())).toBeUndefined();
      const driftEnded = await reconcileActivePublicationHandbacks({
        store: f.store as SqliteFactoryWorkflowRunStore,
        readConfig: f.readConfig,
        readCheckout: async () => ({
          worktreePath: f.fixture.checkout.worktreePath,
          branch: f.fixture.checkout.branch,
          headOid: f.fixture.checkout.headOid,
          baseBranch: f.fixture.checkout.baseBranch,
          policyKey: f.buildItem().policyKey,
        }),
      });
      expect(driftEnded).toBe(1);
      expect(f.store.get(f.backend, f.threadId)?.handback).toMatchObject({
        state: "ended",
        endReason: expect.stringContaining("moved to"),
      });

      // Concurrent duplicate create_pull_request under active handback sends at most 1 PR.
      const p3 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      });
      if (!p3.ok || p3.action !== "preview") throw new Error("Expected preview 3");
      const c4 = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: p3.digest,
      });
      if (!c4.ok || c4.action !== "confirm") throw new Error("Expected confirm 4");
      const itemForCreate = f.buildItem();
      let sentCount = 0;
      let prVisible = false;
      const pull = {
        number: 99,
        html_url: "https://github.com/sample/project/pull/99",
        state: "open",
        draft: false,
        head: { ref: itemForCreate.branch, sha: itemForCreate.headOid, repo: repoFull },
        base: { ref: "main", sha: itemForCreate.git.baseTipCommit, repo: repoFull },
      };
      const makePubPorts = (token: string): OperatorPublication => ({
        directory: f.evidenceDir,
        item: itemForCreate,
        origin: f.origin,
        draft: false,
        git: async (_cwd, args) => {
          if (args[0] === "remote") return "https://github.com/sample/project.git";
          if (args[0] === "ls-remote") return `${itemForCreate.headOid}\trefs/heads/${itemForCreate.branch}\n${itemForCreate.git.baseTipCommit}\trefs/heads/main`;
          if (args[0] === "status") return `# branch.oid ${itemForCreate.headOid}\n# branch.head ${itemForCreate.branch}`;
          if (args.includes("log")) return "G";
          throw new Error("Unexpected git");
        },
        request: async () => (prVisible ? [pull] : []),
        authorize: async () => () => {},
        execute: async (prepare) => {
          const check = await prepare({ ...f.origin, provider: "github" }, itemForCreate.branch!);
          check();
          sentCount += 1;
          prVisible = true;
          return { pullRequest: { ...pull, url: pull.html_url, head: { ...pull.head, repository: "sample/project" } } };
        },
        attach: async () => {},
        beforeReserve: () => {
          if (!transitionHandbackToPublishing(f.store, f.backend, f.threadId, c4.handback.id, 300, token)) {
            throw new Error("Already publishing");
          }
        },
        onUnsent: () => {
          revertHandbackToActive(f.store, f.backend, f.threadId, c4.handback.id, 301, token);
        },
        onDelivered: (num, url) => {
          completeHandbackPublished(f.store, f.backend, f.threadId, c4.handback.id, num, url, 302);
        },
      });
      await Promise.allSettled([
        publishOperatorPullRequest(makePubPorts("attempt-a")),
        publishOperatorPullRequest(makePubPorts("attempt-b")),
      ]);
      expect(sentCount).toBe(1);
      expect(f.store.get(f.backend, f.threadId)?.handback).toMatchObject({
        state: "published",
        prNumber: 99,
        prUrl: pull.html_url,
      });
    } finally {
      db.close();
      removeTempStateDbDir(tempDir);
    }
  });

  it("enforces SQLite write budgets for publication handback lifecycle and idle reconciliation", async () => {
    const previous = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const { dbPath, tempDir } = createTempStateDb("factory-handback-budget-");
    const db = StateDb.open(dbPath);
    try {
      const f = handbackPortsFixture({ backend: "acp:antigravity", db });
      f.setDispatchHold({ stepId: "investigate", stepLabel: "Investigate", reason: "Implementing session is pinned to its provider.", at: 100 });

      const { writes } = await measureSqliteWrites(async () => {
        // 1. Preview = 0 commits.
        const preview = await handleFactoryPublicationHandbackAction(f.ports, {
          action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
        });
        if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
        // 2. Confirm = 1 commit.
        const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
          action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
        });
        if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");
        // 3. Duplicate confirm = 0 commits.
        await handleFactoryPublicationHandbackAction(f.ports, {
          action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
        });
        // 4. Idle reconcile sweep with no drift = 0 commits.
        await reconcileActivePublicationHandbacks({
          store: f.store as SqliteFactoryWorkflowRunStore,
          readConfig: f.readConfig,
        });
        // 5. Return = 1 commit.
        await handleFactoryPublicationHandbackAction(f.ports, {
          action: "return", backend: f.backend, threadId: f.threadId, handbackId: confirmed.handback.id,
        });
        // 6. Idle reconcile sweep after end = 0 commits.
        await reconcileActivePublicationHandbacks({
          store: f.store as SqliteFactoryWorkflowRunStore,
          readConfig: f.readConfig,
        });
      });

      expect(writes.walSampleErrors).toBe(0);
      expect(writes.commits).toBe(2);
      expectSqliteWriteBudget({
        scenario: "factory-publication-handback-lifecycle",
        note: "Preview (0) + confirm (1) + duplicate confirm (0) + idle reconcile (0) + return (1) + post-end reconcile (0) = 2 commits.",
        writes,
      });
    } finally {
      db.close();
      if (previous === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = previous;
      removeTempStateDbDir(tempDir);
    }
  });

  it("re-verifies createFactoryLaunchPublisher fences an active publication handback", async () => {
    const f = handbackPortsFixture({ backend: "acp:antigravity" });
    const item = f.buildItem();
    const enrollment = factoryHandbackEnrollmentDigest(f.projectKey, f.readConfig(), f.threadRef);
    const run: FactoryWorkflowRun = {
      backend: f.backend,
      threadId: f.threadId,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      done: [],
      resumedGates: [],
      updatedAt: 100,
      handback: {
        id: "hb-1",
        state: "active",
        projectKey: f.projectKey,
        backend: f.backend,
        threadId: f.threadId,
        threadRef: f.threadRef,
        worktreePath: item.worktreePath!,
        branch: item.branch!,
        headOid: item.headOid!,
        baseBranch: item.baseBranch!,
        baseOid: item.git.baseTipCommit!,
        policyKey: item.policyKey!,
        enrollment,
        blocking: {
          source: "denied",
          stepId: "investigate",
          stepLabel: "Investigate",
          reason: "Implementing session is pinned to its provider.",
          recoverable: false,
        },
        steps: [],
        confirmedAt: 100,
      },
    };
    const handedItem = { ...item, run };
    const publisher = createFactoryLaunchPublisher({
      evidenceDir: f.evidenceDir,
      resolveOrigin: async () => f.origin,
      requestGithub: async () => [],
      attach: async () => {},
      validate: async () => {},
      validateReview: async () => {},
      observePublication: async () => {},
    });
    await expect(publisher.advance({
      item: handedItem,
      step: handedItem.plan.find((p) => p.step.kind === "open_pr")!.step,
      headOid: handedItem.headOid!,
      baseOid: handedItem.git.baseTipCommit!,
      policyKey: handedItem.policyKey!,
      planDigest: "plan",
      claimId: "c1",
      resume: false,
      reconcileOnly: false,
      automation: f.fixture.setup.automation,
      authorize: async () => {},
    } as never)).resolves.toMatchObject({
      status: "blocked",
      reason: expect.stringMatching(/Return it to PR Late first/),
    });
    // Ending the handback clears the fence.
    const ended = endFactoryPublicationHandback(f.store, run, "the operator returned it", 101);
    expect(ended).toBeUndefined(); // not in store yet
    f.store.compareAndSet(undefined, run);
    expect(endFactoryPublicationHandback(f.store, run, "the operator returned it", 101)?.handback?.state).toBe("ended");
  });

  it("releases the in-flight publish guard when forgePrToolScope throws in operatorFactoryCreate", async () => {
    const previousHome = process.env.PWRAGENT_HOME;
    const tempHome = makeTempDir("factory-handback-scope-fail-");
    process.env.PWRAGENT_HOME = tempHome;
    resetAppServerServiceForTests();
    try {
      const f = handbackPortsFixture({ backend: "acp:antigravity" });
      f.setDispatchHold({
        stepId: "investigate",
        stepLabel: "Investigate",
        reason: "Implementing session is pinned to its provider.",
        at: 100,
      });
      const preview = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      });
      if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
      const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
      });
      if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");

      const handedItem = f.buildItem();
      const repo = { provider: "github" as const, host: "github.com", owner: "sample", repo: "project" };
      vi.spyOn(backendRegistry, "getDesktopBackendRegistry").mockReturnValue({
        getActiveTurnForThread: () => ({ turnId: "turn-scope-1" }),
      } as never);
      vi.spyOn(admissionStorage, "createFactoryWorkflowRunStorage").mockReturnValue(f.store as never);
      let scopeCalls = 0;
      Object.assign(appServerService, {
        factoryLaunchOwner: {},
        resolveFactoryProject: async () => ({ origin: f.origin }),
        forgePrToolScope: async () => {
          scopeCalls += 1;
          if (scopeCalls === 1) throw new Error("Simulated git remote lookup failure");
          throw new Error("Scope reached second attempt");
        },
      });

      const callCreate = () => (appServerService as unknown as {
        operatorFactoryCreate: (
          item: FactoryLocalItem,
          args: { repository: typeof repo; head: string; base: string; title: string },
          context: { backend: string; threadId: string; turnId: string; transport: "mcp" },
          preview?: boolean,
          reconcileOnly?: boolean,
        ) => Promise<unknown>;
      }).operatorFactoryCreate(
        handedItem,
        { repository: repo, head: handedItem.branch!, base: "main", title: "Scoped handback PR" },
        { backend: f.backend, threadId: f.threadId, turnId: "turn-scope-1", transport: "mcp" },
        false,
        false,
      );

      // First attempt fails inside forgePrToolScope after acquiring the in-flight guard.
      await expect(callCreate()).rejects.toThrow("Simulated git remote lookup failure");
      expect(isHandbackPublishInFlight(f.backend, f.threadId)).toBe(false);

      // Second attempt is NOT blocked by a leaked in-flight guard (it reaches forgePrToolScope again).
      await expect(callCreate()).rejects.toThrow("Scope reached second attempt");
      expect(isHandbackPublishInFlight(f.backend, f.threadId)).toBe(false);
      expect(scopeCalls).toBe(2);

      // Return also succeeds cleanly because the in-flight guard was released.
      const returned = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "return",
        backend: f.backend,
        threadId: f.threadId,
        handbackId: confirmed.handback.id,
      });
      expect(returned).toMatchObject({
        ok: true,
        action: "return",
        handback: { state: "ended", endReason: "the operator returned it" },
      });
    } finally {
      disposeDesktopAppServerService();
      if (previousHome === undefined) delete process.env.PWRAGENT_HOME;
      else process.env.PWRAGENT_HOME = previousHome;
    }
  });

  it("rejects preview and confirm while publishing, in-flight, or holding a pending create receipt", async () => {
    const f = handbackPortsFixture({ backend: "acp:antigravity" });
    f.setDispatchHold({
      stepId: "investigate",
      stepLabel: "Investigate",
      reason: "Implementing session is pinned to its provider.",
      at: 100,
    });
    const preview = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
    });
    if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
    const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
    });
    if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");

    // 1. In-process in-flight publish blocks both preview and confirm before pending/create files exist.
    const release = acquireHandbackPublishInFlight(f.backend, f.threadId)!;
    expect(release).toBeTruthy();
    try {
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("already opening this PR") });
      await expect(handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
      })).rejects.toThrow("already opening this PR");
    } finally {
      release();
    }

    // 2. Pending .create receipt on disk blocks confirm even when checkGithub is false and no pending file exists.
    const pubDir = join(f.evidenceDir, "publication");
    mkdirSync(pubDir, { recursive: true });
    const branchKey = createHash("sha256")
      .update(JSON.stringify(["github.com", "sample", "project", f.buildItem().branch]))
      .digest("hex");
    const createReceiptPath = join(pubDir, `${branchKey}.create`);
    writeFileSync(createReceiptPath, JSON.stringify({ headOid: f.buildItem().headOid }));
    await expect(handleFactoryPublicationHandbackAction(f.ports, {
      action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
    })).rejects.toThrow("Check GitHub first");

    // 3. A publishing handback cannot be overwritten by confirm with the original preview digest.
    const moved = transitionHandbackToPublishing(f.store, f.backend, f.threadId, confirmed.handback.id, 150, "attempt-1");
    expect(moved?.handback?.state).toBe("publishing");
    rmSync(createReceiptPath);
    await expect(handleFactoryPublicationHandbackAction(f.ports, {
      action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
    })).resolves.toMatchObject({ ok: false, refusal: expect.stringContaining("Check GitHub first") });
    await expect(handleFactoryPublicationHandbackAction(f.ports, {
      action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
    })).rejects.toThrow("Check GitHub first");
    const stillPublishing = f.store.get(f.backend, f.threadId)?.handback;
    expect(stillPublishing?.state).toBe("publishing");
    expect(stillPublishing?.id).toBe(confirmed.handback.id);
    expect(stillPublishing?.attemptToken).toBe("attempt-1");
  });

  it("gates reconcileFactoryPublicationHandbacks on factoryLaunchLeaseHeld", async () => {
    const previousHome = process.env.PWRAGENT_HOME;
    const tempHome = makeTempDir("factory-handback-lease-gate-");
    process.env.PWRAGENT_HOME = tempHome;
    resetAppServerServiceForTests();
    try {
      const f = handbackPortsFixture({ backend: "acp:antigravity" });
      f.setDispatchHold({
        stepId: "investigate",
        stepLabel: "Investigate",
        reason: "Implementing session is pinned to its provider.",
        at: 100,
      });
      const preview = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      });
      if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
      const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
      });
      if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");
      transitionHandbackToPublishing(f.store, f.backend, f.threadId, confirmed.handback.id, 150, "live-owner-attempt");

      vi.spyOn(settingsSingleton, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => f.readConfig(),
      } as never);
      vi.spyOn(admissionStorage, "createFactoryWorkflowRunStorage").mockReturnValue({
        ...f.store,
        listWithHandback: () => {
          const r = f.store.get(f.backend, f.threadId);
          return r?.handback ? [r] : [];
        },
      } as never);
      let leaseHeld = false;
      Object.assign(appServerService, {
        factoryLaunchLeaseHeld: () => leaseHeld,
        resolveFactoryProject: async () => ({ origin: f.origin }),
      });

      const reconcile = () => (appServerService as unknown as {
        reconcileFactoryPublicationHandbacks: (opts?: { checkWorktrees?: boolean }) => Promise<void>;
      }).reconcileFactoryPublicationHandbacks({ checkWorktrees: true });

      // Without the factory lease, reconciliation must be a no-op and leave publishing untouched.
      await reconcile();
      expect(f.store.get(f.backend, f.threadId)?.handback?.state).toBe("publishing");
      expect(f.store.get(f.backend, f.threadId)?.handback?.attemptToken).toBe("live-owner-attempt");

      // With the lease held (and no create receipt or in-flight publish), recovery runs normally.
      leaseHeld = true;
      await reconcile();
      expect(f.store.get(f.backend, f.threadId)?.handback?.state).toBe("active");
    } finally {
      disposeDesktopAppServerService();
      if (previousHome === undefined) delete process.env.PWRAGENT_HOME;
      else process.env.PWRAGENT_HOME = previousHome;
    }
  });

  it("treats detached HEAD or missing branch/checkout fields as handback mismatch and ends it on reconcile", async () => {
    const f = handbackPortsFixture({ backend: "acp:antigravity" });
    f.setDispatchHold({
      stepId: "investigate",
      stepLabel: "Investigate",
      reason: "Implementing session is pinned to its provider.",
      at: 100,
    });
    const preview = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
    });
    if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
    const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
      action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
    });
    if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");

    const handedItem = f.buildItem();
    expect(activeFactoryHandback(handedItem)?.id).toBe(confirmed.handback.id);

    // Detached HEAD at the exact same commit must NOT treat the handback as active.
    const detachedItem: FactoryLocalItem = { ...handedItem, detached: true, branch: undefined };
    expect(activeFactoryHandback(detachedItem)).toBeUndefined();
    const detachedDisp = disposeLocalThread({
      plan: detachedItem.plan,
      autopilotMode: "semi_auto",
      headOid: detachedItem.headOid,
      agentRunning: false,
      run: detachedItem.run,
      workflowId: detachedItem.workflowId,
      worktreePath: detachedItem.worktreePath,
      branch: detachedItem.branch,
      detached: detachedItem.detached,
      baseBranch: detachedItem.baseBranch,
      policyKey: detachedItem.policyKey,
    });
    expect(detachedDisp.pill).not.toContain("Handed to thread");

    // Reconcile ends the handback when readCheckout observes detached HEAD (branch: undefined).
    const endedCount = await reconcileActivePublicationHandbacks({
      store: {
        ...f.store,
        listWithHandback: () => {
          const r = f.store.get(f.backend, f.threadId);
          return r?.handback ? [r] : [];
        },
      },
      readConfig: f.readConfig,
      readCheckout: async () => ({
        worktreePath: handedItem.worktreePath,
        branch: undefined,
        detached: true,
        headOid: handedItem.headOid,
        baseBranch: handedItem.baseBranch,
        policyKey: handedItem.policyKey,
      }),
    });
    expect(endedCount).toBe(1);
    expect(f.store.get(f.backend, f.threadId)?.handback).toMatchObject({
      state: "ended",
      endReason: "The thread changed branch or worktree",
    });
  });

  it("fences runFactoryLaunchUxAction while a publication handback is active", async () => {
    resetAppServerServiceForTests();
    try {
      const f = handbackPortsFixture({ backend: "acp:antigravity" });
      f.setDispatchHold({
        stepId: "investigate",
        stepLabel: "Investigate",
        reason: "Implementing session is pinned to its provider.",
        at: 100,
      });
      const preview = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "preview", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId,
      });
      if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
      const confirmed = await handleFactoryPublicationHandbackAction(f.ports, {
        action: "confirm", projectKey: f.projectKey, backend: f.backend, threadId: f.threadId, digest: preview.digest,
      });
      if (!confirmed.ok || confirmed.action !== "confirm") throw new Error("Expected confirm");

      const handedItem = f.buildItem();
      const runUxSpy = vi.fn(async () => ({ ok: true as const, action: "ux_design_started" as const, headOid: handedItem.headOid! }));
      Object.assign(appServerService, {
        factoryLaunchOwner: { runUxAction: runUxSpy },
        factoryLaunchLeaseHeld: () => true,
        readLocalOnlyFactoryItems: async () => [handedItem],
      });

      await expect(appServerService.runFactoryLaunchUxAction({
        action: "start_design",
        projectKey: f.projectKey,
        backend: f.backend,
        threadId: f.threadId,
        approval: {
          headOid: handedItem.headOid!,
          baseOid: handedItem.git.baseTipCommit!,
          policyKey: handedItem.policyKey!,
        },
      })).rejects.toThrow("Publication is handed to the thread. Return it to PR Late first.");
      expect(runUxSpy).not.toHaveBeenCalled();
    } finally {
      disposeDesktopAppServerService();
    }
  });

  it("preserves uxAction and idleSinceAt when readLocalOnlyFactoryItems recomputes disposition for dispatchHold", async () => {
    const previousHome = process.env.PWRAGENT_HOME;
    const tempHome = makeTempDir("factory-handback-ux-disposition-");
    process.env.PWRAGENT_HOME = tempHome;
    resetAppServerServiceForTests();
    try {
      const f = handbackPortsFixture({ backend: "acp:antigravity" });
      const baseItem = f.buildItem();
      const uxPendingItem: FactoryLocalItem = {
        ...baseItem,
        idleSinceAt: 1_000,
        lastActivityAt: Date.now() + 60_000,
        uxAction: {
          kind: "pending",
          policy: "auto",
          headOid: baseItem.headOid!,
          baseOid: baseItem.git.baseTipCommit!,
          policyKey: baseItem.policyKey!,
          explanation: "Waiting for Claude UX design child to finish.",
          childThreadId: "ux-child-1",
          stalled: false,
        },
      };
      vi.spyOn(factoryLocalThreads, "collectFactoryLocalItems").mockResolvedValue([uxPendingItem]);
      vi.spyOn(settingsSingleton, "getExistingDesktopConfigStore").mockReturnValue({
        read: () => ({
          ...f.readConfig(),
          projectPolicies: { [f.projectKey]: { autopilotMode: "semi_auto" } },
        }),
      } as never);
      vi.spyOn(admissionStorage, "createFactoryWorkflowRunStorage").mockReturnValue(f.store as never);
      Object.assign(appServerService, {
        factoryLaunchScheduler: {
          lastDispatchHold: () => ({
            stepId: "investigate",
            stepLabel: "Investigate",
            reason: "Implementing session is pinned to its provider.",
            at: 200,
          }),
        },
      });

      const items = await (appServerService as unknown as {
        readLocalOnlyFactoryItems: (projectKeys: string[]) => Promise<FactoryLocalItem[]>;
      }).readLocalOnlyFactoryItems([f.projectKey]);
      expect(items).toHaveLength(1);
      expect(items[0]!.dispatchHold?.reason).toBe("Implementing session is pinned to its provider.");
      expect(items[0]!.disposition.pill).toBe("UX design");
      expect(items[0]!.disposition.reasonLine).toBe("Waiting for Claude UX design child to finish.");
    } finally {
      disposeDesktopAppServerService();
      if (previousHome === undefined) delete process.env.PWRAGENT_HOME;
      else process.env.PWRAGENT_HOME = previousHome;
    }
  });
});
