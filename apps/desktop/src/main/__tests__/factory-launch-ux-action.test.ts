import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  FACTORY_UX_MODEL,
  FACTORY_UX_REASONING_EFFORT,
  FACTORY_UX_TITLE,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLocalItem,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import type { ThreadHandoffOrigin } from "@pwragent/shared/contracts/thread-orchestration-tools";
import { factoryLaunchUx } from "../factory/factory-launch-ux";
import { preserveCommitsAndResetBaseline, type FactoryLaunchUxHandoffPorts } from "../factory/factory-launch-ux-action";
import { localDeliveryGit } from "../factory/factory-local-delivery";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";

const tempRoots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

function createSyntheticUxHarness(options?: {
  uxReview?: "auto" | "required" | "off";
  policyKey?: string;
}) {
  const root = mkdtempSync(path.join(tmpdir(), "factory-ux-action-"));
  tempRoots.push(root);
  const cwd = path.join(root, "worktree");
  const evidenceDir = path.join(root, "evidence");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });

  const git = (...args: string[]) => execFileSync("git", [
    "-c", "user.name=Test",
    "-c", "user.email=test@example.org",
    "-c", "commit.gpgsign=false",
    ...args,
  ], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

  git("init", "-b", "main");
  writeFileSync(path.join(cwd, "README.md"), "base\n");
  git("add", "README.md");
  git("commit", "-m", "base");
  const baseOid = git("rev-parse", "HEAD");
  git("checkout", "-b", "feat/ux-flow");

  let headOid = baseOid;
  let seq = 0;
  const branch = "feat/ux-flow";
  const projectKey = `directory:${cwd}`;
  const parentBackend = "codex" as const;
  const parentThreadId = "parent-thread";
  const policyKey = options?.policyKey ?? "policy-key-v1";
  const uxReview = options?.uxReview ?? "auto";

  const replies = new Map<string, string>();
  const childOrigins = new Map<string, ThreadHandoffOrigin>();
  const activeChildren = new Set<string>();
  const startedDesigns: Array<Parameters<FactoryLaunchUxHandoffPorts["startDesignChild"]>[0]> = [];
  const startedReviews: Array<Parameters<FactoryLaunchUxHandoffPorts["startReviewTurn"]>[0]> = [];
  const clearedUxHolds: Array<Parameters<NonNullable<FactoryLaunchUxHandoffPorts["clearUxHoldOnRestart"]>>[0]> = [];
  let parentBusy = false;
  let uxUpdatedCount = 0;
  let delayDesignStart: Promise<void> | undefined;

  const commit = (relativeFile: string, content: string, message = `change ${relativeFile}`) => {
    const target = path.join(cwd, relativeFile);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
    git("add", relativeFile);
    git("commit", "-m", message);
    headOid = git("rev-parse", "HEAD");
    return headOid;
  };

  const ports: FactoryLaunchUxHandoffPorts = {
    async confirmParent() {
      if (parentBusy) {
        throw new Error("Wait for the implementing thread to become idle and unlocked before running a Factory UX action.");
      }
    },
    isChildTurnActive: (threadId) => activeChildren.has(threadId),
    async confirmChild({ childThreadId }) {
      const origin = childOrigins.get(childThreadId);
      if (!origin) throw new Error("Could not verify the original same-worktree Factory UX design child.");
      return origin;
    },
    async startDesignChild(params) {
      startedDesigns.push(params);
      if (delayDesignStart) await delayDesignStart;
      seq += 1;
      const threadId = `claude-ux-child-${seq}`;
      const turnId = `design-turn-${seq}`;
      childOrigins.set(threadId, params.origin);
      activeChildren.add(threadId);
      return { threadId, turnId };
    },
    async startReviewTurn(params) {
      startedReviews.push(params);
      seq += 1;
      const turnId = `review-turn-${seq}`;
      activeChildren.add(params.childThreadId);
      return { turnId };
    },
    clearUxHoldOnRestart(params) {
      clearedUxHolds.push(params);
    },
    onUxUpdated() {
      uxUpdatedCount += 1;
    },
  };

  const ux = factoryLaunchUx(evidenceDir, async (turn) => replies.get(turn.turnId), ports);

  const buildItem = (overrides?: Partial<FactoryLocalItem> & {
    run?: FactoryWorkflowRun;
    policyOverride?: "auto" | "required" | "off";
    headOverride?: string;
    baseOverride?: string;
    policyKeyOverride?: string;
  }): FactoryLocalItem => {
    const liveHead = overrides?.headOverride ?? git("rev-parse", "HEAD");
    const liveBase = overrides?.baseOverride ?? baseOid;
    const effectivePolicy = overrides?.policyOverride ?? uxReview;
    const effectivePolicyKey = overrides?.policyKeyOverride ?? policyKey;
    const aheadCount = Number(git("rev-list", "--count", `${liveBase}..${liveHead}`));
    const baseWorkflow = BUILTIN_FACTORY_WORKFLOWS.find((entry) => entry.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
    const steps = baseWorkflow.steps.map((step) => (
      step.id === "investigate" ? { ...step, uxReview: effectivePolicy } : step
    ));
    const gitSummary = {
      dirtyFiles: 0,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: aheadCount,
      baseTipCommit: liveBase,
      baseAheadCommitCount: aheadCount,
      baseBehindCommitCount: 0,
      isBehindBase: false,
      ...(overrides?.git ?? {}),
    };
    const review = { status: "none" as const, open: 0, rounds: 0 };
    const { plan, badges } = deriveLocalPrePrPlan(
      {
        workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
        policyKey: effectivePolicyKey,
        branchReady: true,
        headOid: liveHead,
        agentRunning: overrides?.agentRunning ?? false,
        git: gitSummary,
        review,
      },
      steps,
      overrides?.run,
    );
    const disposition = disposeLocalThread({
      plan,
      autopilotMode: "semi_auto",
      headOid: liveHead,
      agentRunning: overrides?.agentRunning ?? false,
      run: overrides?.run,
    });
    return {
      key: `thread:${parentBackend}:${parentThreadId}`,
      projectKey,
      projectLabel: "TestRepo",
      ownerProjectKey: projectKey,
      backend: parentBackend,
      threadId: parentThreadId,
      threadRef: `pwragent://thread/${parentThreadId}?backend=${parentBackend}`,
      title: "Add Factory UX evidence action",
      worktreePath: cwd,
      branch,
      detached: false,
      baseBranch: "main",
      headOid: liveHead,
      agentRunning: false,
      lastActivityAt: 1000,
      git: gitSummary,
      review,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      workflowName: baseWorkflow.name,
      policyKey: effectivePolicyKey,
      prMode: "late",
      plan,
      disposition,
      badges,
      ...(overrides?.run ? { run: overrides.run } : {}),
      ...overrides,
    };
  };

  const buildLaunchInput = (overrides?: Parameters<typeof buildItem>[0]): FactoryLaunchInput => {
    const item = buildItem(overrides);
    return {
      item,
      backend: parentBackend,
      threadId: parentThreadId,
      projectKey,
      ownerProjectKey: projectKey,
      worktreePath: cwd,
      branch,
      headOid: item.headOid!,
      baseBranch: "main",
      baseOid: item.git.baseTipCommit!,
      step: item.plan.find((entry) => entry.step.id === "investigate")!.step,
      policyKey: item.policyKey!,
      automation: {
        mode: "live",
        paused: false,
        excludedThreadRefs: [],
        repairAuthority: "ask",
        mergeAuthority: "observe",
        spendUsd: 10,
        models: {},
      },
      openPrAuthority: "ask",
      claimId: "claim-1",
      planDigest: "plan-1",
      resume: false,
      authorize: async () => undefined,
    };
  };

  const finishSyntheticTurn = async (params: {
    threadId: string;
    turnId: string;
    reply?: string;
    status?: "completed" | "interrupted" | "failed";
  }) => {
    activeChildren.delete(params.threadId);
    if (params.reply !== undefined) {
      replies.set(params.turnId, params.reply);
    }
    await ux.ended({
      backend: "claude",
      threadId: params.threadId,
      turnId: params.turnId,
      status: params.status ?? "completed",
    });
  };

  const injectSyntheticHandoff = async (params: {
    threadId?: string;
    turnId: string;
    reply: string;
    model?: string;
    reasoningEffort?: string;
    taskTitle?: string;
    groupingMode?: ThreadHandoffOrigin["groupingMode"];
    workspaceMode?: ThreadHandoffOrigin["workspace"]["mode"];
  }) => {
    const threadId = params.threadId ?? `synthetic-child-${++seq}`;
    const origin: ThreadHandoffOrigin = {
      sourceBackend: parentBackend,
      sourceThreadId: parentThreadId,
      taskTitle: params.taskTitle ?? FACTORY_UX_TITLE,
      groupingMode: params.groupingMode ?? "subthread",
      seedMode: "clean",
      createdAt: 10,
      workspace: {
        mode: params.workspaceMode ?? "same_workspace",
        cwd,
        branch,
        git: { kind: "git_worktree", worktreeCreationAvailable: true },
      },
    };
    childOrigins.set(threadId, origin);
    await ux.accepted({
      threadId,
      turnId: params.turnId,
      origin,
      model: params.model ?? FACTORY_UX_MODEL,
      reasoningEffort: params.reasoningEffort ?? FACTORY_UX_REASONING_EFFORT,
    });
    replies.set(params.turnId, params.reply);
    await ux.ended({
      backend: "claude",
      threadId,
      turnId: params.turnId,
      status: "completed",
    });
    return { threadId, origin };
  };

  return {
    cwd,
    baseOid,
    branch,
    projectKey,
    policyKey,
    get headOid() { return headOid; },
    set headOid(value: string) { headOid = value; },
    setParentBusy(busy: boolean) { parentBusy = busy; },
    setDelayDesignStart(promise: Promise<void> | undefined) { delayDesignStart = promise; },
    git,
    commit,
    ux,
    buildItem,
    buildLaunchInput,
    finishSyntheticTurn,
    injectSyntheticHandoff,
    startedDesigns,
    startedReviews,
    clearedUxHolds,
    activeChildren,
    get uxUpdatedCount() { return uxUpdatedCount; },
  };
}

describe("Factory UX evidence action", () => {
  it("runs explicit clean restart (preserving commits), upfront Claude opus[1m] high design, and same-child review", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "auto" });
    const firstCommit = harness.commit("src/components/Drawer.tsx", "export const v = 1;\n", "initial ui");
    const secondCommit = harness.commit("src/components/Drawer.tsx", "export const v = 2;\n", "more ui");

    const beforeRestart = await harness.ux.inspect(harness.buildItem());
    expect(beforeRestart).toMatchObject({
      kind: "restart_design",
      policy: "auto",
      headOid: secondCommit,
      baseOid: harness.baseOid,
      restartBaselineOid: harness.baseOid,
      preservedCommitCount: 2,
      lateDesign: false,
    });
    expect(beforeRestart?.explanation).toMatch(/clean restart is necessary/i);
    expect(beforeRestart?.explanation).toMatch(/never backdates/i);

    // Direct design approval without clean restart must be refused (never backdate, never auto-reset, never launch paid child).
    await expect(harness.ux.runAction(harness.buildItem(), {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: secondCommit,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
      },
    })).rejects.toThrow(/separate consent for a clean restart/i);
    expect(harness.startedDesigns).toHaveLength(0);
    expect(harness.git("rev-parse", "HEAD")).toBe(secondCommit);

    // Separate explicit operator consent restarts cleanly and preserves existing commits WITHOUT launching Claude.
    const restartResult = await harness.ux.runAction(harness.buildItem(), {
      action: "restart_baseline",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      restartConsent: {
        headOid: secondCommit,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        baselineOid: harness.baseOid,
      },
    });
    expect(restartResult).toMatchObject({
      ok: true,
      action: "restarted_baseline",
      headOid: harness.baseOid,
      baselineOid: harness.baseOid,
      preservedHeadOid: secondCommit,
    });
    expect(restartResult.preservedRef).toMatch(/^refs\/pwragent\/ux-preserved\//);
    expect(harness.startedDesigns).toHaveLength(0);
    expect(harness.startedReviews).toHaveLength(0);
    // Existing commits are durably preserved at the ref and branch is reset to the clean planning baseline.
    expect(harness.git("rev-parse", "HEAD")).toBe(harness.baseOid);
    expect(harness.git("rev-parse", "--verify", restartResult.preservedRef!)).toBe(secondCommit);
    expect(harness.git("rev-list", `${harness.baseOid}..${restartResult.preservedRef!}`).split("\n")).toEqual([
      secondCommit,
      firstCommit,
    ]);

    // After restart, inspect offers explicit approval for upfront Claude opus[1m] high design (with preserved ref shown).
    const afterRestart = await harness.ux.inspect(harness.buildItem());
    expect(afterRestart).toMatchObject({
      kind: "start_design",
      policy: "auto",
      headOid: harness.baseOid,
      preservedRef: restartResult.preservedRef,
      preservedHeadOid: secondCommit,
    });

    // Separate explicit approval launches the paid Claude opus[1m] high same-worktree subthread.
    const designStart = await harness.ux.runAction(harness.buildItem(), {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: harness.baseOid,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
      },
    });
    expect(designStart).toMatchObject({
      ok: true,
      action: "ux_design_started",
      headOid: harness.baseOid,
      childThreadId: "claude-ux-child-1",
      turnId: "design-turn-1",
    });
    expect(harness.startedDesigns).toHaveLength(1);
    expect(harness.startedDesigns[0]).toMatchObject({
      title: FACTORY_UX_TITLE,
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
      worktreePath: harness.cwd,
      branch: harness.branch,
      origin: {
        taskTitle: FACTORY_UX_TITLE,
        groupingMode: "subthread",
        workspace: { mode: "same_workspace", cwd: harness.cwd, branch: harness.branch },
      },
    });
    expect(harness.startedDesigns[0]!.prompt).toContain(`FACTORY_UX_DESIGN ${harness.baseOid}`);

    // While design is running, inspect shows pending and refuses duplicate launches.
    const pendingState = await harness.ux.inspect(harness.buildItem());
    expect(pendingState).toMatchObject({ kind: "pending", childThreadId: "claude-ux-child-1" });

    // Synthetic child finishes upfront design at clean baseline.
    await harness.finishSyntheticTurn({
      threadId: designStart.childThreadId!,
      turnId: designStart.turnId!,
      reply: `Upfront UX plan\nFACTORY_UX_DESIGN ${harness.baseOid}`,
    });

    // Attempting to backdate by resetting back to the preserved commits MUST be caught and rejected!
    harness.git("reset", "--hard", restartResult.preservedRef!);
    const rollbackState = await harness.ux.inspect(harness.buildItem());
    expect(rollbackState).toMatchObject({
      kind: "restart_design",
      lateDesign: true,
      headOid: secondCommit,
    });
    await expect(harness.ux.ux(harness.buildLaunchInput())).rejects.toThrow(/Design followed implementation/i);
    await expect(harness.ux.runAction(harness.buildItem(), {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: secondCommit,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: designStart.childThreadId!,
        designTurnId: designStart.turnId!,
        designHeadOid: harness.baseOid,
      },
    })).rejects.toThrow(/clean restart/i);
    expect(harness.startedReviews).toHaveLength(0);

    // Genuine new implementation commits on top of the clean baseline succeed!
    harness.git("reset", "--hard", harness.baseOid);
    const newImpl = harness.commit("src/components/Drawer.tsx", "export const v = 3;\n", "fresh post-design ui");

    const needsReview = await harness.ux.inspect(harness.buildItem());
    expect(needsReview).toMatchObject({
      kind: "review_implementation",
      headOid: newImpl,
      childThreadId: designStart.childThreadId,
      designTurnId: designStart.turnId,
      designHeadOid: harness.baseOid,
    });

    const reviewStart = await harness.ux.runAction(harness.buildItem(), {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: newImpl,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: designStart.childThreadId!,
        designTurnId: designStart.turnId!,
        designHeadOid: harness.baseOid,
      },
    });
    expect(reviewStart).toMatchObject({
      ok: true,
      action: "ux_review_started",
      headOid: newImpl,
      childThreadId: designStart.childThreadId,
    });
    // Same child was reused — no second design child was created!
    expect(harness.startedDesigns).toHaveLength(1);
    expect(harness.startedReviews).toHaveLength(1);
    expect(harness.startedReviews[0]).toMatchObject({
      childThreadId: designStart.childThreadId,
      model: FACTORY_UX_MODEL,
      reasoningEffort: FACTORY_UX_REASONING_EFFORT,
      headOid: newImpl,
      designHeadOid: harness.baseOid,
    });
    expect(harness.startedReviews[0]!.prompt).toContain(`FACTORY_UX_CLEAR ${newImpl}`);

    await harness.finishSyntheticTurn({
      threadId: reviewStart.childThreadId!,
      turnId: reviewStart.turnId!,
      reply: `Verified implementation\nFACTORY_UX_CLEAR ${newImpl}`,
    });

    expect(await harness.ux.inspect(harness.buildItem())).toBeUndefined();
    expect(await harness.ux.ux(harness.buildLaunchInput())).toMatchObject({
      childThreadId: designStart.childThreadId,
      designTurnId: designStart.turnId,
      designHeadOid: harness.baseOid,
      reviewTurnId: reviewStart.turnId,
      reviewHeadOid: newImpl,
    });
  });

  it("detects late synthetic handoff designs under both auto and required policies and refuses review without clean restart", async () => {
    const autoHarness = createSyntheticUxHarness({ uxReview: "auto" });
    const uiCommit = autoHarness.commit("src/views/Panel.tsx", "export const panel = 1;\n");
    const late = await autoHarness.injectSyntheticHandoff({
      turnId: "late-design",
      reply: `Late plan\nFACTORY_UX_DESIGN ${uiCommit}`,
    });

    const autoInspect = await autoHarness.ux.inspect(autoHarness.buildItem());
    expect(autoInspect).toMatchObject({
      kind: "restart_design",
      lateDesign: true,
      headOid: uiCommit,
      restartBaselineOid: autoHarness.baseOid,
      childThreadId: late.threadId,
    });
    await expect(autoHarness.ux.runAction(autoHarness.buildItem(), {
      action: "review_implementation",
      projectKey: autoHarness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: uiCommit,
        baseOid: autoHarness.baseOid,
        policyKey: autoHarness.policyKey,
        childThreadId: late.threadId,
        designTurnId: "late-design",
        designHeadOid: uiCommit,
      },
    })).rejects.toThrow(/clean restart/i);
    expect(autoHarness.startedReviews).toHaveLength(0);

    // Under uxReview: required, even a non-UI commit before design is late and requires a clean restart.
    const reqHarness = createSyntheticUxHarness({ uxReview: "required" });
    const backendCommit = reqHarness.commit("src/server.ts", "export const ok = true;\n");
    await reqHarness.injectSyntheticHandoff({
      turnId: "late-req-design",
      reply: `Late required plan\nFACTORY_UX_DESIGN ${backendCommit}`,
    });
    expect(await reqHarness.ux.inspect(reqHarness.buildItem())).toMatchObject({
      kind: "restart_design",
      policy: "required",
      lateDesign: true,
      restartBaselineOid: reqHarness.baseOid,
    });
  });

  it("rejects changed heads, changed base, changed policy, dirty worktrees, and post-review UI edits", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "required" });
    const cleanHead = harness.baseOid;

    // Start and complete valid upfront design at clean baseline.
    const design = await harness.ux.runAction(harness.buildItem(), {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: { headOid: cleanHead, baseOid: harness.baseOid, policyKey: harness.policyKey },
    });
    await harness.finishSyntheticTurn({
      threadId: design.childThreadId!,
      turnId: design.turnId!,
      reply: `Design\nFACTORY_UX_DESIGN ${cleanHead}`,
    });

    const impl1 = harness.commit("src/components/Card.tsx", "export const a = 1;\n");
    const staleItem = harness.buildItem();
    const impl2 = harness.commit("src/components/Card.tsx", "export const a = 2;\n");

    // Stale approval for impl1 when live HEAD is impl2 must be rejected.
    await expect(harness.ux.runAction(staleItem, {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: impl1,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: design.childThreadId!,
        designTurnId: design.turnId!,
        designHeadOid: cleanHead,
      },
    })).rejects.toThrow(/HEAD changed/i);

    // Policy key mismatch must be rejected.
    await expect(harness.ux.runAction(harness.buildItem(), {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: impl2,
        baseOid: harness.baseOid,
        policyKey: "different-policy",
        childThreadId: design.childThreadId!,
        designTurnId: design.turnId!,
        designHeadOid: cleanHead,
      },
    })).rejects.toThrow(/policy changed/i);

    // Dirty / untracked file in worktree must be rejected.
    writeFileSync(path.join(harness.cwd, "untracked.tmp"), "wip");
    await expect(harness.ux.runAction(harness.buildItem(), {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: impl2,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: design.childThreadId!,
        designTurnId: design.turnId!,
        designHeadOid: cleanHead,
      },
    })).rejects.toThrow(/uncommitted or untracked/i);
    rmSync(path.join(harness.cwd, "untracked.tmp"));
    expect(harness.startedReviews).toHaveLength(0);

    // Approve review for impl2, but move HEAD to impl3 while review is in flight -> old clearance is refused!
    const inFlightReview = await harness.ux.runAction(harness.buildItem(), {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: impl2,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: design.childThreadId!,
        designTurnId: design.turnId!,
        designHeadOid: cleanHead,
      },
    });
    const impl3 = harness.commit("src/components/Card.tsx", "export const a = 3;\n");
    await harness.finishSyntheticTurn({
      threadId: inFlightReview.childThreadId!,
      turnId: inFlightReview.turnId!,
      reply: `FACTORY_UX_CLEAR ${impl2}`,
    });
    // Still requires review for impl3 and records refusal.
    const afterMovedHead = await harness.ux.inspect(harness.buildItem());
    expect(afterMovedHead).toMatchObject({
      kind: "review_implementation",
      headOid: impl3,
      childThreadId: design.childThreadId,
    });
    expect(afterMovedHead?.refusal).toMatch(/did not clear this branch/i);
  });

  it("blocks duplicate concurrent and sequential requests without launching extra paid turns", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "required" });
    let releaseStart!: () => void;
    harness.setDelayDesignStart(new Promise<void>((resolve) => { releaseStart = resolve; }));

    const request: FactoryLaunchUxActionRequestPayload = {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: { headOid: harness.baseOid, baseOid: harness.baseOid, policyKey: harness.policyKey },
    };

    const first = harness.ux.runAction(harness.buildItem(), request);
    await expect(harness.ux.runAction(harness.buildItem(), request)).rejects.toThrow(/already in progress/i);
    releaseStart();
    const started = await first;
    expect(harness.startedDesigns).toHaveLength(1);

    // Sequential duplicate while pending is also refused.
    await expect(harness.ux.runAction(harness.buildItem(), request)).rejects.toThrow(/already in progress/i);
    expect(harness.startedDesigns).toHaveLength(1);

    // Sequential duplicate after design already succeeded is refused.
    await harness.finishSyntheticTurn({
      threadId: started.childThreadId!,
      turnId: started.turnId!,
      reply: `Plan\nFACTORY_UX_DESIGN ${harness.baseOid}`,
    });
    await expect(harness.ux.runAction(harness.buildItem(), request)).rejects.toThrow(/already recorded/i);
    expect(harness.startedDesigns).toHaveLength(1);

    // Duplicate review while child is still active or after clearance is refused.
    const impl = harness.commit("src/components/View.tsx", "export const x = 1;\n");
    const reviewReq: FactoryLaunchUxActionRequestPayload = {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: impl,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: started.childThreadId!,
        designTurnId: started.turnId!,
        designHeadOid: harness.baseOid,
      },
    };
    const rev = await harness.ux.runAction(harness.buildItem(), reviewReq);
    await expect(harness.ux.runAction(harness.buildItem(), reviewReq)).rejects.toThrow(/already in progress/i);
    await harness.finishSyntheticTurn({
      threadId: rev.childThreadId!,
      turnId: rev.turnId!,
      reply: `FACTORY_UX_CLEAR ${impl}`,
    });
    await expect(harness.ux.runAction(harness.buildItem(), reviewReq)).rejects.toThrow(/already has a valid UX clearance/i);
    expect(harness.startedReviews).toHaveLength(1);
  });

  it("enforces denials: remote peers, policy off, busy parent, wrong model/child, and interrupted synthetic turns", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "required" });

    // Remote peer denial.
    await expect(harness.ux.runAction(
      harness.buildItem({ peer: { instanceId: "peer-1", instanceLabel: "Mac Studio" } }),
      {
        action: "start_design",
        projectKey: harness.projectKey,
        backend: "codex",
        threadId: "parent-thread",
        approval: { headOid: harness.baseOid, baseOid: harness.baseOid, policyKey: harness.policyKey },
      },
    )).rejects.toThrow(/owning machine/i);

    // Policy "off" denial (never silently turns policy on).
    await expect(harness.ux.runAction(
      harness.buildItem({ policyOverride: "off" }),
      {
        action: "start_design",
        projectKey: harness.projectKey,
        backend: "codex",
        threadId: "parent-thread",
        approval: { headOid: harness.baseOid, baseOid: harness.baseOid, policyKey: harness.policyKey },
      },
    )).rejects.toThrow(/set to off/i);

    // Busy parent denial.
    harness.setParentBusy(true);
    await expect(harness.ux.runAction(harness.buildItem(), {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: { headOid: harness.baseOid, baseOid: harness.baseOid, policyKey: harness.policyKey },
    })).rejects.toThrow(/idle and unlocked/i);
    harness.setParentBusy(false);

    // Synthetic handoff with wrong model is refused and never produces valid design evidence.
    await harness.injectSyntheticHandoff({
      turnId: "wrong-model",
      model: "sonnet",
      reasoningEffort: "medium",
      reply: `FACTORY_UX_DESIGN ${harness.baseOid}`,
    });
    const afterWrongModel = await harness.ux.inspect(harness.buildItem());
    expect(afterWrongModel?.kind).toBe("start_design");
    expect(afterWrongModel?.refusal).toMatch(/opus\[1m\]/i);

    // Approved design turn that is interrupted records refusal and never auto-retries.
    const started = await harness.ux.runAction(harness.buildItem(), {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: { headOid: harness.baseOid, baseOid: harness.baseOid, policyKey: harness.policyKey },
    });
    await harness.finishSyntheticTurn({
      threadId: started.childThreadId!,
      turnId: started.turnId!,
      status: "interrupted",
    });
    expect(harness.startedDesigns).toHaveLength(1);
    const afterInterrupt = await harness.ux.inspect(harness.buildItem());
    expect(afterInterrupt).toMatchObject({ kind: "start_design", refusal: "Retry the interrupted UX turn." });

    // Re-approve, finish design, commit implementation, then test mismatched child ID denial.
    const secondDesign = await harness.ux.runAction(harness.buildItem(), {
      action: "start_design",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: { headOid: harness.baseOid, baseOid: harness.baseOid, policyKey: harness.policyKey },
    });
    await harness.finishSyntheticTurn({
      threadId: secondDesign.childThreadId!,
      turnId: secondDesign.turnId!,
      reply: `FACTORY_UX_DESIGN ${harness.baseOid}`,
    });
    const impl = harness.commit("src/components/Item.tsx", "export const item = 1;\n");

    await expect(harness.ux.runAction(harness.buildItem(), {
      action: "review_implementation",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      approval: {
        headOid: impl,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        childThreadId: "different-child",
        designTurnId: secondDesign.turnId!,
        designHeadOid: harness.baseOid,
      },
    })).rejects.toThrow(/no longer matches/i);
    expect(harness.startedReviews).toHaveLength(0);
  });

  it("clears a paused uxHold claim on clean restart while preserving commits, and retains it for same-child review", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "auto" });
    const uiCommit = harness.commit("src/components/Modal.tsx", "export const m = 1;\n");
    const runWithHold: FactoryWorkflowRun = {
      backend: "codex",
      threadId: "parent-thread",
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      done: [],
      resumedGates: [],
      updatedAt: 100,
      running: {
        stepId: "investigate",
        startedAt: 50,
        turnId: "paid-turn-1",
        uxHold: "Missing upfront UX design.",
      },
    };
    // Active non-uxHold running step blocks clean restart.
    const activeRun: FactoryWorkflowRun = {
      ...runWithHold,
      running: { stepId: "investigate", startedAt: 50, turnId: "paid-turn-1" },
    };
    await expect(harness.ux.runAction(harness.buildItem({ run: activeRun }), {
      action: "restart_baseline",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      restartConsent: {
        headOid: uiCommit,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        baselineOid: harness.baseOid,
      },
    })).rejects.toThrow(/active Factory step/i);

    // Paused uxHold allows consented clean restart and notifies clearUxHoldOnRestart.
    const restarted = await harness.ux.runAction(harness.buildItem({ run: runWithHold }), {
      action: "restart_baseline",
      projectKey: harness.projectKey,
      backend: "codex",
      threadId: "parent-thread",
      restartConsent: {
        headOid: uiCommit,
        baseOid: harness.baseOid,
        policyKey: harness.policyKey,
        baselineOid: harness.baseOid,
      },
    });
    expect(restarted.action).toBe("restarted_baseline");
    expect(harness.clearedUxHolds).toEqual([{
      backend: "codex",
      threadId: "parent-thread",
      oldHeadOid: uiCommit,
      baselineOid: harness.baseOid,
      preservedRef: restarted.preservedRef!,
    }]);
  });

  const designRequest = (harness: ReturnType<typeof createSyntheticUxHarness>): FactoryLaunchUxActionRequestPayload => ({
    action: "start_design",
    projectKey: harness.projectKey,
    backend: "codex",
    threadId: "parent-thread",
    approval: { headOid: harness.git("rev-parse", "HEAD"), baseOid: harness.baseOid, policyKey: harness.policyKey },
  });

  it("keeps a recorded design when a later turn in the same child ends without a marker", async () => {
    for (const uxReview of ["auto", "required"] as const) {
      const harness = createSyntheticUxHarness({ uxReview });
      const { threadId } = await harness.injectSyntheticHandoff({
        turnId: "design",
        reply: `Plan\nFACTORY_UX_DESIGN ${harness.baseOid}`,
      });
      await harness.injectSyntheticHandoff({ threadId, turnId: "question", reply: "The dialog uses the same width." });

      // The evidence is still valid, so Factory must not offer or start a second paid design.
      expect(await harness.ux.inspect(harness.buildItem())).toBeUndefined();
      await expect(harness.ux.runAction(harness.buildItem(), designRequest(harness))).rejects.toThrow(/already recorded/i);
      expect(harness.startedDesigns).toHaveLength(0);
    }
  });

  it("asks for the operator when a UX turn stopped without a result", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "required" });
    const started = await harness.ux.runAction(harness.buildItem(), designRequest(harness));
    const disposition = async () => {
      const item = harness.buildItem();
      const uxAction = await harness.ux.inspect(item);
      return { uxAction, ...disposeLocalThread({
        plan: item.plan, autopilotMode: "semi_auto", headOid: item.headOid, agentRunning: false, uxAction,
      }) };
    };
    expect(await disposition()).toMatchObject({ lane: "pre_pr", pillKind: "running", uxAction: { kind: "pending" } });
    expect((await disposition()).uxAction?.stalled).toBeUndefined();

    // The app quit during the turn, so no terminal event arrived.
    harness.activeChildren.delete(started.childThreadId!);
    expect(await disposition()).toMatchObject({
      lane: "needs_you",
      pill: "UX design",
      pillKind: "decision",
      uxAction: { kind: "pending", stalled: true, childThreadId: started.childThreadId },
    });
    expect(harness.startedDesigns).toHaveLength(1);
  });

  it("describes a review with findings in product language", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "required" });
    const { threadId } = await harness.injectSyntheticHandoff({
      turnId: "design",
      reply: `FACTORY_UX_DESIGN ${harness.baseOid}`,
    });
    harness.commit("src/components/View.tsx", "export const view = 1;\n");
    await harness.injectSyntheticHandoff({ threadId, turnId: "review", reply: "The Cancel button has no focus ring." });

    const state = await harness.ux.inspect(harness.buildItem());
    expect(state).toMatchObject({ kind: "review_implementation", childThreadId: threadId });
    expect(state?.refusal).toMatch(/findings/i);
    expect(`${state?.explanation} ${state?.refusal}`).not.toMatch(/FACTORY_UX_|synthetic-child|full HEAD/);
  });

  it("never discards a file that appears between the clean check and the restart", async () => {
    const harness = createSyntheticUxHarness({ uxReview: "auto" });
    const headOid = harness.commit("README.md", "implementation\n");
    const readme = path.join(harness.cwd, "README.md");
    await expect(preserveCommitsAndResetBaseline({
      cwd: harness.cwd,
      branch: harness.branch,
      headOid,
      baseOid: harness.baseOid,
      baselineOid: harness.baseOid,
      git: async (cwd, args) => {
        if (args[0] === "reset") writeFileSync(readme, "unsaved operator edit\n");
        return await localDeliveryGit(cwd, args);
      },
    })).rejects.toThrow();
    expect(readFileSync(readme, "utf8")).toBe("unsaved operator edit\n");
    expect(harness.git("rev-parse", "HEAD")).toBe(headOid);
  });
});
