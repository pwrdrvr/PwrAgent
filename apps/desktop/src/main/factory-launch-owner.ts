import { launchActivity, type LaunchReaction } from "./factory/factory-launch-activity";
import { factoryLaunchUx } from "./factory/factory-launch-ux";
import type { DesktopBackendRegistry } from "./app-server/backend-registry";
import type { FactoryLaunchInput, FactoryLaunchOwner } from "./factory-automatic-scheduler";
import { createFactoryLaunchPublisher, type FactoryLaunchPublication, type FactoryLaunchPublicationPorts } from "./factory-launch-publish";
import { createOwnerFactoryLaunchReview } from "./factory/factory-launch-review-runtime";
import { createFactoryLaunchVerify } from "./factory/factory-launch-verify";
import type { factoryLaunchAuthority } from "./factory/factory-launch-authority";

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
}) {
  const { registry, evidenceDir, readSetup, authority } = options;
  const activity = launchActivity(evidenceDir, options.react);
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
  scheduler.onTerminal = event => {
    review.onTerminal(event);
    // Missing or unreadable child proof leaves the parent on the UX hold.
    void ux.ended(event).catch(() => undefined);
  };
  return {
    uxAccepted: ux.accepted,
    scheduler,
    verifyRecovery: (input: Parameters<typeof verify.verifyRecovery>[0]) => verify.verifyRecovery(input),
  };
}
