import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { getDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { getProcessRuntimeIdentity } from "../profile";
import type { DesktopSettingsService } from "../settings/desktop-settings-service";
import { createFactoryPrivatePrReviewStorage } from "../storage/factory-admission-storage";
import { fetchGithubPrLiveSnapshot } from "./factory-autopilot-live-pr";
import { registeredFactoryProject } from "./factory-local-authority";
import { FactoryPrivatePrReview } from "./factory-private-pr-review";
import { selectPrivatePrReviewTarget } from "./factory-private-pr-review-selection";
import { matchesFactoryOrigin } from "./factory-repository";

export function createOwnerFactoryPrivatePrReview(options: {
  registry: DesktopBackendRegistry;
  service: ReturnType<typeof getDesktopAppServerService>;
  settings: DesktopSettingsService;
  leaseHeld: () => boolean;
}): FactoryPrivatePrReview {
  const { registry, service, settings, leaseHeld } = options;
  return new FactoryPrivatePrReview({
    leaseHeld,
    resolveProjectPath: registeredFactoryProject,
    originMatches: matchesFactoryOrigin,
    hasOwningThread: async ({ repository, prNumber }) => {
      const [owner = "", repo = ""] = repository.split("/");
      if (!owner || !repo) return false;
      const prKey = buildPullRequestStatusKey({
        provider: "github.com",
        org: owner,
        repo,
        number: prNumber,
      });
      return await service.hasFactoryOwningThreadForPr(prKey);
    },
    readLivePrSnapshot: async ({ repository, prNumber }) => {
      if (!settings.isForgeEnabled("github")) return undefined;
      return await fetchGithubPrLiveSnapshot({
        requestGithub: (...args) => service.getForgeCiClient().requestGithub(...args),
        repository,
        prNumber,
      });
    },
    selectReviewModel: async ({ projectKey }) => {
      const setup = await service.factoryProjectSetup({ projectKey }, { explainDispatch: false });
      return await selectPrivatePrReviewTarget({
        projectKey,
        setup,
        owner: registry,
        readRules: () => registry.turnRouting?.storage?.list() ?? [],
      });
    },
    startReview: (pin) => registry.startPinnedPrivatePrReview(pin),
    isTurnAlive: (reviewerThreadId, turnId) => registry.hasLivePrivatePrReviewTurn(reviewerThreadId, turnId),
    store: createFactoryPrivatePrReviewStorage(),
    runtimeId: getProcessRuntimeIdentity().instanceId,
    onSettled: ({ projectKey, repository, prNumber }) => {
      const [owner = "", repo = ""] = repository.split("/");
      if (!owner || !repo) return;
      const prKey = buildPullRequestStatusKey({
        provider: "github.com",
        org: owner,
        repo,
        number: prNumber,
      });
      service.notifyFactoryReviewCoverageUpdated({ projectKey, prKey, prNumber }, { allowWithoutRuntime: true });
    },
  });
}
