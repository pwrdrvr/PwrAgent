import type {
  FactoryAutopilotEngine,
  FactoryAutopilotSideEffect,
  FactoryAutopilotTransitionResult,
} from "@pwragent/owner-core/factory-autopilot-engine";
import {
  buildBuilderBrief,
  buildSpecThreadBrief,
  buildVerifierBrief,
  needsUiVerification,
  validateVerificationArtifacts,
} from "@pwragent/owner-core/factory-autopilot-execution";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRun, FactoryVerificationEvidence } from "@pwragent/shared/factory-autopilot";

export interface FactoryAutopilotExecutionPorts {
  /** Starts a dedicated Spec thread when spec_needed passes the threshold. */
  startSpecThread(input: {
    run: FactoryRun;
    brief: string;
  }): Promise<{ threadId: string; threadRef: string } | undefined>;

  /**
   * Prepares an isolated worktree builder thread and admits it through
   * Factory admission with a CPU checkout.
   */
  admitWorktreeBuilder(input: {
    run: FactoryRun;
    brief: string;
  }): Promise<{ threadId: string; threadRef: string; worktreePath: string; approvalId?: string } | undefined>;

  /**
   * Starts a fresh-context Verifier thread (must be a brand-new thread distinct
   * from the Builder thread) to run verify commands and UI path checks.
   */
  startFreshVerifierThread(input: {
    run: FactoryRun;
    headOid: string;
    commands: string[];
    uiPaths: string[];
    requiresUiProof: boolean;
    brief: string;
  }): Promise<{ threadId: string; threadRef: string } | undefined>;

  /**
   * Optional singleton per-repo Refinery authority check for repo-level intake
   * and unowned issue execution (`start_spec`, `start_builder`, `start_verifier`).
   */
  isRefineryAuthorized?: (
    run: FactoryRun,
  ) => Promise<{ authorized: boolean; detail?: string }> | { authorized: boolean; detail?: string };

  onTransition?: (result: FactoryAutopilotTransitionResult) => void | Promise<void>;
  onError?: (message: string, details?: Record<string, unknown>) => void;
  now?: () => number;
}

export interface FactoryAutopilotExecution {
  handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void>;
  completeSpecDraft(input: {
    projectKey: string;
    runId: string;
    specPrUrl?: string;
    openQuestions?: number;
    threadRef?: string;
  }): Promise<FactoryAutopilotTransitionResult>;
  approveSpec(input: {
    projectKey: string;
    runId: string;
    actor: string;
    actorKind: "human" | "agent";
  }): Promise<FactoryAutopilotTransitionResult>;
  completeVerification(input: {
    projectKey: string;
    runId: string;
    headOid: string;
    passed: boolean;
    artifacts: FactoryVerificationEvidence["artifacts"];
    detail: string;
    threadRef?: string;
    spendUsd?: number;
  }): Promise<FactoryAutopilotTransitionResult>;
}

function extractThreadId(threadRef: string | undefined): string | undefined {
  if (!threadRef) return undefined;
  return parseThreadUrl(threadRef)?.threadId ?? threadRef.split("thread/")[1]?.split("?")[0];
}

/**
 * Connects Slice 5 effects (`start_spec`, `start_builder`, `start_verifier`)
 * to Factory admission (worktree + CPU checkout), the Spec human approval gate,
 * and a fresh-context Verifier thread. Never acts in observe or off mode.
 */
export function createFactoryAutopilotExecution(
  engine: FactoryAutopilotEngine,
  ports: FactoryAutopilotExecutionPorts,
): FactoryAutopilotExecution {
  const now = ports.now ?? Date.now;
  const startedSpecs = new Set<string>();
  const startedBuilders = new Set<string>();
  const startedVerifiers = new Set<string>();

  function recordDispatchFailure(run: FactoryRun, role: "Spec" | "Builder" | "Verifier", reason: string): void {
    try {
      engine.applyEvent(run.projectKey, run.id, {
        kind: "dispatch_failed",
        role,
        reason,
        at: now(),
      });
    } catch (error) {
      ports.onError?.("Factory Autopilot failed to record dispatch failure", {
        runId: run.id,
        role,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function executeEffect(run: FactoryRun, effect: FactoryAutopilotSideEffect): Promise<void> {
    if (run.policy.autopilot.mode !== "enforce") return;
    if (ports.isRefineryAuthorized) {
      const refinery = await ports.isRefineryAuthorized(run);
      if (!refinery.authorized) {
        return;
      }
    }

    if (effect.kind === "start_spec") {
      if (startedSpecs.has(run.id)) return;
      startedSpecs.add(run.id);
      try {
        const started = await ports.startSpecThread({ run, brief: buildSpecThreadBrief(run) });
        if (!started) {
          startedSpecs.delete(run.id);
          recordDispatchFailure(run, "Spec", "Spec thread could not be started for this project.");
          return;
        }
        if (started.threadRef) {
          engine.applyEvent(run.projectKey, run.id, {
            kind: "thread_bound",
            role: "spec",
            threadRef: started.threadRef,
            at: now(),
          });
        }
      } catch (error) {
        startedSpecs.delete(run.id);
        const reason = error instanceof Error ? error.message : String(error);
        recordDispatchFailure(run, "Spec", reason);
        ports.onError?.("Factory Autopilot failed to start Spec thread", {
          runId: run.id,
          error: reason,
        });
      }
      return;
    }

    if (effect.kind === "start_builder") {
      if (startedBuilders.has(run.id)) return;
      startedBuilders.add(run.id);
      try {
        const started = await ports.admitWorktreeBuilder({ run, brief: buildBuilderBrief(run) });
        if (!started) {
          startedBuilders.delete(run.id);
          recordDispatchFailure(run, "Builder", "Worktree Builder could not be admitted.");
          return;
        }
        if (started.threadRef) {
          engine.applyEvent(run.projectKey, run.id, {
            kind: "thread_bound",
            role: "builder",
            threadRef: started.threadRef,
            at: now(),
          });
        }
      } catch (error) {
        startedBuilders.delete(run.id);
        const reason = error instanceof Error ? error.message : String(error);
        recordDispatchFailure(run, "Builder", reason);
        ports.onError?.("Factory Autopilot failed to admit worktree Builder", {
          runId: run.id,
          error: reason,
        });
      }
      return;
    }

    if (effect.kind === "start_verifier") {
      const verifyKey = `${run.id}:${effect.headOid}`;
      if (startedVerifiers.has(verifyKey)) return;
      startedVerifiers.add(verifyKey);
      const requiresUiProof = needsUiVerification(run.changedFiles, effect.uiPaths);
      if (run.policy.verify.environmentError) {
        startedVerifiers.delete(verifyKey);
        recordDispatchFailure(run, "Verifier", "Fix verify.environment on the default branch, then start a new run with the corrected policy.");
        return;
      }
      const brief = buildVerifierBrief({
        run, policy: run.policy,
        headOid: effect.headOid,
        commands: effect.commands,
        uiPaths: effect.uiPaths,
      });
      try {
        const started = await ports.startFreshVerifierThread({
          run,
          headOid: effect.headOid,
          commands: effect.commands,
          uiPaths: effect.uiPaths,
          requiresUiProof,
          brief,
        });
        if (!started) {
          startedVerifiers.delete(verifyKey);
          recordDispatchFailure(run, "Verifier", "Fresh-context Verifier thread could not be started.");
          return;
        }
        const builderThreadId = extractThreadId(run.threads.builder);
        if (builderThreadId && started.threadId === builderThreadId) {
          throw new Error("Verifier thread must start from fresh context distinct from Builder thread.");
        }
        if (started.threadRef) {
          engine.applyEvent(run.projectKey, run.id, {
            kind: "thread_bound",
            role: "verifier",
            threadRef: started.threadRef,
            at: now(),
          });
        }
      } catch (error) {
        startedVerifiers.delete(verifyKey);
        const reason = error instanceof Error ? error.message : String(error);
        recordDispatchFailure(run, "Verifier", reason);
        ports.onError?.("Factory Autopilot failed to start fresh-context Verifier", {
          runId: run.id,
          headOid: effect.headOid,
          error: reason,
        });
      }
    }
  }

  async function handleTransition(transition: FactoryAutopilotTransitionResult): Promise<void> {
    if (transition.run.policy.autopilot.mode !== "enforce") return;
    for (const effect of transition.effects) {
      if (effect.kind === "start_spec" || effect.kind === "start_builder" || effect.kind === "start_verifier") {
        await executeEffect(transition.run, effect);
      }
    }
  }

  async function completeSpecDraft(input: {
    projectKey: string;
    runId: string;
    specPrUrl?: string;
    openQuestions?: number;
    threadRef?: string;
  }): Promise<FactoryAutopilotTransitionResult> {
    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "spec_drafted",
      specPrUrl: input.specPrUrl,
      openQuestions: input.openQuestions,
      threadRef: input.threadRef,
      at: now(),
    });
    if (transition.changed) {
      await handleTransition(transition);
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  async function approveSpec(input: {
    projectKey: string;
    runId: string;
    actor: string;
    actorKind: "human" | "agent";
  }): Promise<FactoryAutopilotTransitionResult> {
    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "spec_approved",
      actor: input.actor,
      actorKind: input.actorKind,
      at: now(),
    });
    if (transition.changed) {
      await handleTransition(transition);
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  async function completeVerification(input: {
    projectKey: string;
    runId: string;
    headOid: string;
    passed: boolean;
    artifacts: FactoryVerificationEvidence["artifacts"];
    detail: string;
    threadRef?: string;
    spendUsd?: number;
  }): Promise<FactoryAutopilotTransitionResult> {
    const run = engine.readRun(input.projectKey, input.runId);
    if (!run) throw new Error(`Factory run ${input.runId} was not found.`);

    const validated = validateVerificationArtifacts({
      changedFiles: run.changedFiles,
      policy: run.policy,
      artifacts: input.artifacts,
      passed: input.passed,
      detail: input.detail,
    });

    const transition = engine.applyEvent(input.projectKey, input.runId, {
      kind: "verifier_completed",
      headOid: input.headOid,
      passed: validated.passed,
      artifacts: input.artifacts,
      detail: validated.detail,
      threadRef: input.threadRef,
      spendUsd: input.spendUsd,
      at: now(),
    });
    if (transition.changed) {
      await handleTransition(transition);
      await ports.onTransition?.(transition);
    }
    return transition;
  }

  return {
    handleTransition,
    completeSpecDraft,
    approveSpec,
    completeVerification,
  };
}
