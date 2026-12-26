import { isDeepStrictEqual } from "node:util";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  deriveLocalPrePrPlan, disposeLocalThread, resolveEffectiveProjectWorkflow,
  type FactoryLocalItem, type FactoryProjectSetupSnapshot, type FactoryStoppedTurn, type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import type { FactoryAutomaticSchedulerPorts, FactoryLaunchInput } from "../../factory-automatic-scheduler";
import { resolveFactoryLaunchPlan } from "../../factory/factory-local-threads";

export function automaticFixture(authority: "auto_ready" | "ask" = "auto_ready", projectKey = "directory:/test/project") {
  const identity = { backend: "codex" as const, threadId: "ordinary" };
  const threadRef = buildThreadUrl(identity);
  const automation = {
    mode: "live" as const, paused: false, excludedThreadRefs: [] as string[],
    repairAuthority: "ask" as const, mergeAuthority: "observe" as const, spendUsd: 20, turnMaxUsd: 2, models: {},
  };
  const assignment = { workflowId: "pr-late", automation, openPrAuthority: authority, attestedPlanDigest: "plan" };
  const library = { workflows: [], snippets: [], assignments: { [projectKey]: assignment } };
  const workflow = resolveEffectiveProjectWorkflow(projectKey, library);
  const setup: FactoryProjectSetupSnapshot = {
    projectKey, tracked: true, revision: "one", openPrAuthority: authority, automation, assignment,
    owner: { instanceId: "owner", label: "Test" }, eligibleThreadRefs: [threadRef],
    ownership: { complete: true, warnings: [] }, plan: { digest: "plan", holds: [], summaries: [] },
    localPolicy: { autopilotMode: "semi_auto" }, effectiveMode: "semi_auto", workflow, profileWorkflow: workflow, preview: [],
  };
  const checkout = { branch: "topic", worktreePath: "/test/linked", headOid: "a".repeat(40), baseBranch: "main" };
  const git = {
    baseTipCommit: "b".repeat(40), dirtyFiles: 0, untrackedFiles: 0, dirtyDeletions: 0, dirtyAdditions: 0,
    unpushedCommits: 1, baseAheadCommitCount: 1, baseBehindCommitCount: 0,
  };
  const review: FactoryLocalItem["review"] = { status: "none", open: 0, rounds: 0 };
  const activity: { agentRunning: boolean; stoppedTurn?: FactoryStoppedTurn } = { agentRunning: false };
  const events: FactoryLaunchInput[] = [];
  const errors: unknown[] = [];
  let row: FactoryWorkflowRun | undefined;
  const store: FactoryAutomaticSchedulerPorts["store"] = {
    get: () => structuredClone(row),
    compareAndSet: (expected, next) => {
      if (!isDeepStrictEqual(expected, row) || isDeepStrictEqual(next, row)) return false;
      row = structuredClone(next);
      return true;
    },
  };
  function item(): FactoryLocalItem {
    const run = ports.store.get(identity.backend, identity.threadId);
    const { policyKey, steps } = resolveFactoryLaunchPlan(projectKey, checkout.worktreePath, checkout.branch,
      checkout.baseBranch, library, workflow);
    const state = { ...checkout, ...activity, policyKey, git: { ...git }, workflowId: "pr-late", review };
    const { plan, badges } = deriveLocalPrePrPlan(state, steps, run);
    return {
      ...identity, ...state, threadRef, projectKey, ownerProjectKey: projectKey, key: "thread:codex:ordinary",
      title: "Test", projectLabel: "Test", workflowName: workflow.workflowName, prMode: "late", run,
      detached: false, lastActivityAt: 1, plan, badges,
      disposition: disposeLocalThread({ ...state, ...(review.status === "running" ? { stoppedTurn: undefined } : {}), plan, run, autopilotMode: "semi_auto", now: ports.now!() }),
    };
  }
  const ports: FactoryAutomaticSchedulerPorts = {
    discover: async () => [item()], store, ready: () => true, confirm: async () => {}, now: () => 100,
    failed: (error) => errors.push(error),
    owner: {
      readSetup: async () => structuredClone(setup),
      onTerminal: () => {},
      advance: async (input) => {
        await input.authorize();
        events.push(input);
        return { status: "completed", evidence: {
          stepId: input.step.id, headOid: input.headOid, baseOid: input.baseOid, policyKey: input.policyKey, at: 100,
          reviewedHeadOid: input.headOid, reviewId: "independent",
          ...(input.step.kind === "prompt" || input.step.kind === "review" ? { turnId: input.step.id + "-turn" } : {}),
          ...(input.step.kind === "verify" ? { verification: {
            claimId: input.claimId, signature: "sig", commands: [{ command: "test", exitCode: 0, outputDigest: "output" }],
          } } : {}),
        } };
      },
    },
  };
  return { ports, setup, item, events, errors, identity, projectKey, checkout, git, activity, review, library };
}
