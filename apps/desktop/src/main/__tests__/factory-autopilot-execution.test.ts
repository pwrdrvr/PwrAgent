import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { createFactoryAutopilotExecution } from "../factory/factory-autopilot-execution";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

async function setupEngine(mode: "enforce" | "observe") {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-exec-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let clock = 1_790_000_000_000;
  const store = new SqliteFactoryAutopilotStore(db);
  const engine = new FactoryAutopilotEngine(store, { now: () => ++clock });
  const basePolicy = defaultFactoryPolicy({
    ref: "refs/remotes/origin/main",
    commitOid: "a".repeat(40),
    found: true,
  });
  const policy = {
    ...basePolicy,
    autopilot: { ...basePolicy.autopilot, mode },
    triage: { ...basePolicy.triage, specNeededThreshold: 0.6 },
    verify: {
      commands: ["pnpm typecheck", "pnpm test:unit"],
      uiPaths: ["apps/desktop/src/renderer/**"],
    },
  };
  return { engine, policy, nextTick: () => ++clock };
}

describe("Factory Autopilot Slice 5 execution (Spec gate, Builder admission, fresh Verifier)", () => {
  it("runs Spec -> human approval -> worktree Builder admission -> fresh-context Verifier with UI artifact gate -> Review", async () => {
    const { engine, policy, nextTick } = await setupEngine("enforce");
    const projectKey = "directory:/example/aster";
    const headA = "1".repeat(40);
    const baseOid = "9".repeat(40);

    const specUrl = buildThreadUrl({ threadId: "spec-thread-1", backend: "codex" });
    const builderUrl = buildThreadUrl({ threadId: "builder-thread-1", backend: "codex" });
    const verifierUrl = buildThreadUrl({ threadId: "verifier-thread-1", backend: "codex" });
    const startSpecThread = vi.fn(async (_input: { run: unknown; brief: string }) => ({
      threadId: "spec-thread-1",
      threadRef: specUrl,
    }));
    const admitWorktreeBuilder = vi.fn(async (_input: { run: unknown; brief: string }) => ({
      threadId: "builder-thread-1",
      threadRef: builderUrl,
      worktreePath: "/example/worktrees/builder-1",
      approvalId: "adm-1",
    }));
    const startFreshVerifierThread = vi.fn(async (_input: {
      run: unknown;
      headOid: string;
      commands: string[];
      uiPaths: string[];
      requiresUiProof: boolean;
      brief: string;
    }) => ({
      threadId: "verifier-thread-1",
      threadRef: verifierUrl,
    }));
    const onError = vi.fn();

    const execution = createFactoryAutopilotExecution(engine, {
      startSpecThread,
      admitWorktreeBuilder,
      startFreshVerifierThread,
      onError,
      now: nextTick,
    });

    // 1. Issue starts and Jev flags spec_needed = 0.82 (>= 0.60) -> Spec thread starts, Builder does NOT.
    const started = engine.startIssueRun({
      projectKey,
      repository: "northwind-labs/Aster",
      source: { kind: "issue", workItem: { provider: "linear", id: "lin-500" }, referenceLabel: "PWR-500" },
      title: "Redesign Factory filter bar",
      policy,
    });
    const triaged = engine.applyEvent(projectKey, started.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready",
        rawRoute: "agent-ready",
        kind: "feature",
        sensitive: "none",
        specNeeded: 0.82,
        duplicateOf: "none",
        overriddenBySensitive: false,
        probabilities: { spec_needed: { yes: 0.82 } },
        candidates: [],
        triagedAt: nextTick(),
      },
      at: nextTick(),
    });
    await execution.handleTransition(triaged);

    expect(startSpecThread).toHaveBeenCalledTimes(1);
    expect(admitWorktreeBuilder).not.toHaveBeenCalled();

    // 2. Spec drafted -> moves to Needs you waiting for human approval.
    const drafted = await execution.completeSpecDraft({
      projectKey,
      runId: started.run.id,
      specPrUrl: "https://github.com/northwind-labs/Aster/pull/500",
      openQuestions: 1,
      threadRef: specUrl,
    });
    expect(drafted.run.status).toBe("needs_you");
    expect(drafted.run.blockerKind).toBe("spec_approval");

    // 3. Agent approval is rejected.
    const agentAttempt = await execution.approveSpec({
      projectKey,
      runId: started.run.id,
      actor: "codex",
      actorKind: "agent",
    });
    expect(agentAttempt.changed).toBe(false);
    expect(admitWorktreeBuilder).not.toHaveBeenCalled();

    // 4. Human approval starts worktree Builder through Factory admission.
    const approved = await execution.approveSpec({
      projectKey,
      runId: started.run.id,
      actor: "harold",
      actorKind: "human",
    });
    expect(approved.run.stage).toBe("build");
    expect(approved.run.spec.approvedBy).toBe("harold");
    expect(admitWorktreeBuilder).toHaveBeenCalledTimes(1);
    expect(admitWorktreeBuilder.mock.calls[0]?.[0]?.brief).toContain("https://github.com/northwind-labs/Aster/pull/500");
    // Spec and Builder threadRefs use canonical pwragent://thread/<id>?backend=codex links so Open Thread buttons render.
    const boundAfterBuild = engine.readRun(projectKey, started.run.id);
    expect(boundAfterBuild?.threads.spec).toBe(specUrl);
    expect(boundAfterBuild?.threads.builder).toBe(builderUrl);
    expect(parseThreadUrl(boundAfterBuild?.threads.spec ?? "")).toEqual({ threadId: "spec-thread-1", backend: "codex" });
    expect(parseThreadUrl(boundAfterBuild?.threads.builder ?? "")).toEqual({ threadId: "builder-thread-1", backend: "codex" });

    // 5. Builder opens a PR modifying a renderer UI path -> Verifier starts in fresh context.
    const prSeen = engine.applyEvent(projectKey, started.run.id, {
      kind: "pr_observed",
      prNumber: 501,
      prUrl: "https://github.com/northwind-labs/Aster/pull/501",
      headOid: headA,
      baseOid,
      checksState: "passed",
      changedFiles: ["apps/desktop/src/renderer/src/features/factory/FactoryWindow.tsx"],
      at: nextTick(),
    });
    await execution.handleTransition(prSeen);

    expect(startFreshVerifierThread).toHaveBeenCalledTimes(1);
    expect(startFreshVerifierThread.mock.calls[0]?.[0]).toMatchObject({
      headOid: headA,
      requiresUiProof: true,
      commands: ["pnpm typecheck", "pnpm test:unit"],
    });
    expect(onError).not.toHaveBeenCalled();

    // 6. Verification claiming passed WITHOUT a screenshot/video artifact fails closed!
    const missingShot = await execution.completeVerification({
      projectKey,
      runId: started.run.id,
      headOid: headA,
      passed: true,
      artifacts: [{ kind: "log", label: "typecheck.log", reference: "/tmp/typecheck.log" }],
      detail: "typecheck green",
      threadRef: "thread/verifier-thread-1",
    });
    expect(missingShot.run.stage).toBe("verify");
    expect(missingShot.run.status).toBe("needs_you");
    expect(missingShot.run.verification?.verifierPassed).toBe(false);
    expect(missingShot.run.blockerReason).toContain("screenshot or video");

    // 7. Verification with a screenshot artifact passes and advances to Review!
    const withShot = await execution.completeVerification({
      projectKey,
      runId: started.run.id,
      headOid: headA,
      passed: true,
      artifacts: [
        { kind: "log", label: "typecheck.log", reference: "/tmp/typecheck.log" },
        { kind: "screenshot", label: "filter-bar.png", reference: "/tmp/filter-bar.png" },
      ],
      detail: "Commands green + UI verified",
      threadRef: "thread/verifier-thread-1",
      spendUsd: 0.42,
    });
    expect(withShot.run.stage).toBe("review");
    expect(withShot.run.verification?.verifierPassed).toBe(true);
    expect(withShot.effects.some((e) => e.kind === "start_review")).toBe(true);
  });

  it("never starts Spec, Builder, or Verifier threads in observe mode", async () => {
    const { engine, policy, nextTick } = await setupEngine("observe");
    const projectKey = "directory:/example/aster";

    const startSpecThread = vi.fn();
    const admitWorktreeBuilder = vi.fn();
    const startFreshVerifierThread = vi.fn();

    const execution = createFactoryAutopilotExecution(engine, {
      startSpecThread,
      admitWorktreeBuilder,
      startFreshVerifierThread,
      now: nextTick,
    });

    const started = engine.startIssueRun({
      projectKey,
      repository: "northwind-labs/Aster",
      source: { kind: "issue", workItem: { provider: "linear", id: "lin-obs" }, referenceLabel: "PWR-502" },
      title: "Observe mode should not execute threads",
      policy,
    });
    const triaged = engine.applyEvent(projectKey, started.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready",
        rawRoute: "agent-ready",
        kind: "feature",
        sensitive: "none",
        specNeeded: 0.9,
        duplicateOf: "none",
        overriddenBySensitive: false,
        probabilities: {},
        candidates: [],
        triagedAt: nextTick(),
      },
      at: nextTick(),
    });
    await execution.handleTransition(triaged);

    expect(startSpecThread).not.toHaveBeenCalled();
    expect(admitWorktreeBuilder).not.toHaveBeenCalled();
    expect(startFreshVerifierThread).not.toHaveBeenCalled();
    const ledger = engine.readProjectSnapshot({ projectKey, policy, policyWarnings: [] }).observeEntries;
    expect(ledger.some((entry) => entry.dedupKey === "spec:start")).toBe(true);
  });

  it("Finding 9: rolls run out of active into Needs you when Spec, Builder, or Verifier dispatch fails or returns undefined", async () => {
    const { engine, policy, nextTick } = await setupEngine("enforce");
    const projectKey = "directory:/example/aster";

    const execution = createFactoryAutopilotExecution(engine, {
      startSpecThread: vi.fn(async () => undefined),
      admitWorktreeBuilder: vi.fn(async () => {
        throw new Error("Worktree creation failed");
      }),
      startFreshVerifierThread: vi.fn(async () => undefined),
      now: nextTick,
    });

    const started = engine.startIssueRun({
      projectKey,
      repository: "northwind-labs/Aster",
      source: { kind: "issue", workItem: { provider: "linear", id: "lin-fail" }, referenceLabel: "PWR-599" },
      title: "Dispatch rollback test",
      policy,
    });
    const triaged = engine.applyEvent(projectKey, started.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready", rawRoute: "agent-ready", kind: "feature", sensitive: "none",
        specNeeded: 0.9, duplicateOf: "none", overriddenBySensitive: false, probabilities: {}, candidates: [], triagedAt: nextTick(),
      },
      at: nextTick(),
    });
    expect(triaged.run.status).toBe("active");
    await execution.handleTransition(triaged);

    const afterSpecFail = engine.readRun(projectKey, started.run.id);
    expect(afterSpecFail?.status).toBe("needs_you");
    expect(afterSpecFail?.activeRole).toBeUndefined();
    expect(afterSpecFail?.blockerKind).toBe("dispatch_failed");
    expect(engine.readProjectSnapshot({ projectKey, policy, policyWarnings: [] }).activeRunCount).toBe(0);
  });

  it("blocks repo-level issue spec/builder dispatch when this host is not the singleton Refinery", async () => {
    const { engine, policy, nextTick } = await setupEngine("enforce");
    const projectKey = "directory:/example/aster";
    const startSpecThread = vi.fn(async () => ({
      threadId: "spec-1",
      threadRef: "pwragent://thread/spec-1?backend=codex",
    }));
    const isRefineryAuthorized = vi.fn(async () => ({
      authorized: false,
      detail: "Refinery is pinned to Linux Outpost. This host is in standby.",
    }));

    const execution = createFactoryAutopilotExecution(engine, {
      startSpecThread,
      admitWorktreeBuilder: vi.fn(async () => undefined),
      startFreshVerifierThread: vi.fn(async () => undefined),
      isRefineryAuthorized,
      now: nextTick,
    });

    const started = engine.startIssueRun({
      projectKey,
      repository: "northwind-labs/Aster",
      source: { kind: "issue", workItem: { provider: "linear", id: "lin-standby" }, referenceLabel: "PWR-600" },
      title: "Refinery standby issue",
      policy,
    });
    const triaged = engine.applyEvent(projectKey, started.run.id, {
      kind: "triage_completed",
      result: {
        route: "agent-ready", rawRoute: "agent-ready", kind: "feature", sensitive: "none",
        specNeeded: 0.9, duplicateOf: "none", overriddenBySensitive: false, probabilities: {}, candidates: [], triagedAt: nextTick(),
      },
      at: nextTick(),
    });
    await execution.handleTransition(triaged);

    expect(isRefineryAuthorized).toHaveBeenCalledTimes(1);
    expect(startSpecThread).not.toHaveBeenCalled();
  });
});
