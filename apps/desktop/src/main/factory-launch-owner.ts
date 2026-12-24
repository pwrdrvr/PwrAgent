import type { DesktopBackendRegistry } from "./app-server/backend-registry";
import type { FactoryLaunchInput, FactoryLaunchOwner } from "./factory-automatic-scheduler";
import { createFactoryLaunchPublisher, type FactoryLaunchPublication, type FactoryLaunchPublicationPorts } from "./factory-launch-publish";
import { createOwnerFactoryLaunchReview } from "./factory/factory-launch-review-runtime";
import { createFactoryLaunchVerify } from "./factory/factory-launch-verify";
import type { factoryLaunchAuthority } from "./factory/factory-launch-authority";

type Stage = Pick<FactoryLaunchOwner, "advance">;

export function factoryLaunchStages(
  readSetup: FactoryLaunchOwner["readSetup"],
  review: Stage & Pick<FactoryLaunchOwner, "onTerminal"> & { validate(input: FactoryLaunchInput): Promise<void> },
  verification: Stage,
  publisher: Stage,
): FactoryLaunchOwner {
  return {
    readSetup,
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
  evidenceDir: string;
  readSetup: FactoryLaunchOwner["readSetup"];
  authority: ReturnType<typeof factoryLaunchAuthority>;
  publication: FactoryLaunchPublicationPorts;
  observePublication: (publication: FactoryLaunchPublication) => Promise<unknown>;
}) {
  const { registry, evidenceDir, readSetup, authority } = options;
  const review = createOwnerFactoryLaunchReview(registry, evidenceDir, {
    reserveSpend: authority.reserveSpend,
    maxTurnUsd: (input, role, model) => model && (input.automation.models[role] === model || input.automation.models.fallback === model)
      ? input.automation.turnMaxUsd : undefined,
  });
  const verify = createFactoryLaunchVerify({ evidenceDir });
  const publish = createFactoryLaunchPublisher({
    ...options.publication,
    evidenceDir,
    validate: input => verify.validate(input),
    validateReview: input => review.validate(input),
    observePublication: options.observePublication,
  });
  return {
    scheduler: factoryLaunchStages(readSetup, review, verify, publish),
    verifyRecovery: (input: Parameters<typeof verify.verifyRecovery>[0]) => verify.verifyRecovery(input),
  };
}
