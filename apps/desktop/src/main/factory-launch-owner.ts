import { FACTORY_UX_TITLE } from "@pwragent/shared/factory-workflow";
import { launchActivity, type LaunchReaction } from "./factory/factory-launch-activity";
import { factoryLaunchUx } from "./factory/factory-launch-ux";
import type { DesktopBackendRegistry } from "./app-server/backend-registry";
import { normalizeWorktreePathForComparison } from "./app-server/linked-directory-identity";
import type { FactoryLaunchInput, FactoryLaunchOwner } from "./factory-automatic-scheduler";
import { createFactoryLaunchPublisher, type FactoryLaunchPublication, type FactoryLaunchPublicationPorts } from "./factory-launch-publish";
import { createOwnerFactoryLaunchReview } from "./factory/factory-launch-review-runtime";
import { createFactoryLaunchVerify } from "./factory/factory-launch-verify";
import type { factoryLaunchAuthority } from "./factory/factory-launch-authority";
import { getDesktopOverlayStore } from "./storage/desktop-overlay-store";
import { createFactoryWorkflowRunStorage } from "./storage/factory-admission-storage";

export function approvedTurnCost(automation: FactoryLaunchInput["automation"], role: "investigation" | "review" | "repair", model: string) {
  const approved = automation.models[role] === model || automation.models.fallback === model
    || automation.modelOptions?.[role]?.alternatives?.some(row => row.model === model);
  return model && approved ? automation.turnMaxUsd : undefined;
}

type Stage = Pick<FactoryLaunchOwner, "advance">;

export function factoryLaunchStages(
  readSetup: FactoryLaunchOwner["readSetup"],
  review: Stage & Pick<FactoryLaunchOwner, "onTerminal" | "reuse"> & { validate(input: FactoryLaunchInput): Promise<void> },
  verification: Stage,
  publisher: Stage,
): FactoryLaunchOwner {
  return {
    readSetup,
    ...(review.reuse ? { reuse: (input, source) => review.reuse!(input, source) } : {}),
    onTerminal: event => review.onTerminal(event),
    async advance(input: FactoryLaunchInput) {
      switch (input.step.kind) {
        case "prompt":
        case "review":
          return review.advance(input);
        case "verify":
          // Verify authorizes before preparation, before every command and
          // before certifying the result. Re-read the pinned verdict each time.
          try {
            return await verification.advance({
              ...input,
              async authorize() {
                await review.validate(input);
                await input.authorize();
              },
            });
          } catch (error) {
            return { status: "blocked", reason: error instanceof Error ? error.message : "Cannot confirm managed review." };
          }
        case "rebase":
        case "open_pr":
          return publisher.advance(input);
        default:
          return { status: "blocked", reason: "This step cannot run automatically before a pull request." };
      }
    },
  };
}

export function createFactoryLaunchOwner(options: {
  registry: DesktopBackendRegistry;
  react: LaunchReaction;
  evidenceDir: string;
  readSetup: FactoryLaunchOwner["readSetup"];
  authority: ReturnType<typeof factoryLaunchAuthority>;
  publication: FactoryLaunchPublicationPorts;
  observePublication: (publication: FactoryLaunchPublication) => Promise<unknown>;
  onUxUpdated?: () => void;
}) {
  const { registry, evidenceDir, readSetup, authority } = options;
  const activity = launchActivity(evidenceDir, options.react);
  const dispatchedUxModels = new Map<string, { model?: string; reasoningEffort?: string }>();
  const takeDispatchedUxModel = (threadId: string, turnId: string) => {
    const key = JSON.stringify([threadId, turnId]);
    const observed = dispatchedUxModels.get(key);
    dispatchedUxModels.delete(key);
    return observed;
  };
  const ux = factoryLaunchUx(evidenceDir, async ({ origin, threadId, turnId }) => {
    const cwd = origin.workspace.cwd;
    if (await registry.resolveThreadWorkspaceCwd("claude", threadId) !== cwd
      || await registry.resolveThreadWorkspaceCwd(origin.sourceBackend, origin.sourceThreadId) !== cwd) return;
    const { replay } = await registry.readThread({
      backend: "claude", threadId, includeTurns: true, viewOnly: true, limit: 20,
      countsAsActivity: false, preserveAutomaticArchive: true, includeAccounting: false,
    });
    const final = replay.entries.findLast(entry => entry.turn?.id === turnId
      && entry.type === "message" && entry.role === "assistant");
    const status = replay.entries.findLast(entry => entry.turn?.id === turnId && entry.turn.status)?.turn?.status;
    return status === "completed" && final?.type === "message" ? final.text : undefined;
  }, {
    async confirmParent({ backend, threadId, worktreePath }) {
      const [cwd, locked] = await Promise.all([
        registry.resolveThreadWorkspaceCwd(backend, threadId),
        registry.isThreadLocked({ backend, threadId }),
      ]);
      if (!cwd || normalizeWorktreePathForComparison(cwd) !== normalizeWorktreePathForComparison(worktreePath)) {
        throw new Error("The implementing thread no longer owns this worktree.");
      }
      if (locked || registry.getActiveTurnForThread({ backend, threadId }) !== undefined
        || registry.stackThreadActive({ backend, threadId }) || registry.threadSettleBusy({ backend, threadId })
        || registry.resolvePausedThreadProject({ backend, threadId })) {
        throw new Error("Wait for the implementing thread to become idle and unlocked before running a Factory UX action.");
      }
      if (typeof registry.reviewsInProgress === "function") {
        for (const liveReview of registry.reviewsInProgress()) {
          if (liveReview.parentBackend === backend && liveReview.parentThreadId === threadId) {
            throw new Error("Wait for the current review to finish before running a Factory UX action.");
          }
        }
      }
    },
    isChildTurnActive: (threadId) => registry.getActiveTurnForThread({ backend: "claude", threadId }) !== undefined,
    async confirmChild({ parentBackend, parentThreadId, childThreadId, worktreePath, branch }) {
      const [cwd, overlay] = await Promise.all([
        registry.resolveThreadWorkspaceCwd("claude", childThreadId),
        getDesktopOverlayStore().getThreadOverlayState({ backend: "claude", threadId: childThreadId }),
      ]);
      const origin = overlay?.handoffOrigin;
      if (!cwd || normalizeWorktreePathForComparison(cwd) !== normalizeWorktreePathForComparison(worktreePath)
        || !origin || origin.sourceBackend !== parentBackend || origin.sourceThreadId !== parentThreadId
        || origin.taskTitle !== FACTORY_UX_TITLE || origin.groupingMode !== "subthread"
        || origin.workspace.mode !== "same_workspace" || !origin.workspace.cwd
        || normalizeWorktreePathForComparison(origin.workspace.cwd) !== normalizeWorktreePathForComparison(worktreePath)
        || origin.workspace.branch !== branch) {
        throw new Error("Could not verify the original same-worktree Factory UX design child.");
      }
      return origin;
    },
    async startDesignChild({ parentBackend, parentThreadId, worktreePath, title, model, reasoningEffort, prompt, origin }) {
      const started = await registry.startThread({
        backend: "claude",
        cwd: worktreePath,
        executionMode: "default",
        rejectExecutionModePromotion: true,
        model,
        reasoningEffort,
        parentThreadId,
        parentThreadBackend: parentBackend,
      });
      await registry.renameThread({ backend: "claude", threadId: started.threadId, name: title }).catch(() => undefined);
      await getDesktopOverlayStore().setThreadHandoffOrigin({
        backend: "claude",
        threadId: started.threadId,
        handoffOrigin: origin,
      });
      const turn = await registry.startTurn({
        backend: "claude",
        threadId: started.threadId,
        input: [{ type: "text", text: prompt }],
        model,
        reasoningEffort,
        executionMode: "default",
      }, "desktop");
      const observed = takeDispatchedUxModel(started.threadId, turn.turnId);
      return {
        threadId: started.threadId,
        turnId: turn.turnId,
        model: observed?.model,
        reasoningEffort: observed?.reasoningEffort,
      };
    },
    async startReviewTurn({ childThreadId, model, reasoningEffort, prompt }) {
      const turn = await registry.startTurn({
        backend: "claude",
        threadId: childThreadId,
        input: [{ type: "text", text: prompt }],
        model,
        reasoningEffort,
        executionMode: "default",
      }, "desktop");
      const observed = takeDispatchedUxModel(childThreadId, turn.turnId);
      return {
        turnId: turn.turnId,
        model: observed?.model,
        reasoningEffort: observed?.reasoningEffort,
      };
    },
    clearUxHoldOnRestart({ backend, threadId, oldHeadOid, baselineOid, preservedRef }) {
      const store = createFactoryWorkflowRunStorage();
      const current = store.get(backend, threadId);
      if (!current?.running?.uxHold) return;
      const at = Date.now();
      const detail = `Clean restart preserved ${oldHeadOid.slice(0, 10)} at ${preservedRef} and reset to ${baselineOid.slice(0, 10)}.`;
      store.compareAndSet(current, {
        ...current,
        running: undefined,
        updatedAt: at,
        log: [...(current.log ?? []), {
          at,
          stepId: current.running.stepId,
          stepLabel: "UX design",
          event: "note" as const,
          headOid: baselineOid,
          detail,
        }].slice(-24),
      });
    },
    onUxUpdated: options.onUxUpdated,
  });
  const review = createOwnerFactoryLaunchReview(registry, evidenceDir, {
    reserveSpend: authority.reserveSpend,
    maxTurnUsd: (input, role, model) => approvedTurnCost(input.automation, role, model),
  }, { ...activity, ux: ux.ux });
  const verify = createFactoryLaunchVerify({ evidenceDir });
  const publish = createFactoryLaunchPublisher({
    ...options.publication,
    evidenceDir,
    validate: input => verify.validate(input),
    validateReview: input => review.validate(input),
    observePublication: options.observePublication,
  });
  const scheduler = factoryLaunchStages(readSetup, review, verify, publish);
  scheduler.uxChildRef = ux.childRef;
  scheduler.uxHasState = ux.hasState;
  scheduler.uxInspect = ux.inspect;
  scheduler.runUxAction = ux.runAction;
  scheduler.onTerminal = event => {
    review.onTerminal(event);
    // Missing or unreadable child proof leaves the parent on the UX hold.
    void ux.ended(event).catch(() => undefined);
  };
  const uxAccepted: typeof ux.accepted = (child) => {
    const key = JSON.stringify([child.threadId, child.turnId]);
    if (dispatchedUxModels.has(key)) dispatchedUxModels.delete(key);
    else if (dispatchedUxModels.size >= 64) {
      const oldest = dispatchedUxModels.keys().next().value;
      if (oldest !== undefined) dispatchedUxModels.delete(oldest);
    }
    dispatchedUxModels.set(key, { model: child.model, reasoningEffort: child.reasoningEffort });
    return ux.accepted(child);
  };
  return {
    uxAccepted,
    scheduler,
    verifyRecovery: (input: Parameters<typeof verify.verifyRecovery>[0]) => verify.verifyRecovery(input),
  };
}
