import {
  isPortfolioMutation, PortfolioError, runFactoryPortfolio,
  type FactoryPortfolioStore, type PortfolioRegistration,
} from "@pwragent/owner-core/factory-portfolio";
import type { PwrAgentFactoryContext, PwrAgentFactoryRequest, PwrAgentFactoryResponse } from "@pwragent/shared/contracts/factory-tools";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryPortfolioRead, FactoryPortfolioWrite } from "@pwragent/shared/factory-portfolio";
import { factorySettingsRevision, setupDigest, type FactorySetupConfig } from "../settings/factory-project-automation";
import { createFactoryPortfolioStorage, createFactoryWorkItemDagStorage } from "../storage/factory-admission-storage";
import { hasFactoryLaunchGrant, isFactoryProjectTracked } from "./factory-local-authority";
import { syncMutatedDeliveryLoopIssuesToDag } from "./factory-work-item-dag-hydration";

export function portfolioStorage() {
  const dagStore = createFactoryWorkItemDagStorage();
  return createFactoryPortfolioStorage((projectKey, issue) => {
    if (dagStore.getNode(projectKey, issue.id)) throw new PortfolioError("Brief identity already exists in Factory.");
    syncMutatedDeliveryLoopIssuesToDag({ projectKey, dagStore, issues: [issue], now: issue.updatedAt });
  });
}

type Caller = NonNullable<PwrAgentFactoryContext["caller"]>;
export interface PortfolioPorts {
  store: FactoryPortfolioStore & { loop: Pick<ReturnType<typeof portfolioStorage>["loop"], "readConfig"> };
  listProjects(): Promise<FactoryProjectOption[]>;
  authorized(caller: Caller): Promise<boolean>;
  owner(): string | undefined;
  config(): FactorySetupConfig;
  now(): number;
}

function registration(ports: PortfolioPorts, project: FactoryProjectOption): PortfolioRegistration {
  const key = project.key;
  const remote = project.remoteOnly || key.startsWith("repo:");
  const connected = project.peers?.some(peer => peer.status === "connected");
  const local = key.startsWith("directory:") && project.path && (project.isGitRepository || project.origin);
  return {
    label: project.label,
    location: remote ? connected ? "remote" : "offline" : local ? "local" : "unavailable",
    policy: () => {
      const config = ports.config();
      const tracked = isFactoryProjectTracked(key, config);
      const registered = !project.requiresRegistration && (remote ? tracked : Boolean(local));
      if (!registered || remote) return { registered, revision: key };
      const owner = ports.owner();
      const loop = ports.store.loop.readConfig(key);
      const trackers = loop?.enabledTrackers ?? config.projectPolicies?.[key]?.enabledTrackers;
      const hold = !owner ? "Factory owner unavailable"
        : !tracked ? "Project is not tracked in Factory"
        : !loop?.enrolled || loop.mode !== "live" ? "Delivery loop is not live"
        : trackers && !trackers.includes("local") ? "Local intake disabled"
        : !hasFactoryLaunchGrant(key, config) ? "Project automation is paused or lacks a live workflow grant"
        : undefined;
      const revision = setupDigest([owner, project.repositoryKey, loop,
        factorySettingsRevision(config, key, owner ? { instanceId: owner, repositoryKey: project.repositoryKey } : undefined)]);
      return { registered, revision, hold };
    },
  };
}

/** Consumers use the same owner projection as chat. No item hydration, tick or provider calls. */
export async function readFactoryPortfolio(ports: PortfolioPorts, args: FactoryPortfolioRead) {
  return execute(ports, args);
}

async function execute(ports: PortfolioPorts, args: FactoryPortfolioRead | FactoryPortfolioWrite, caller?: Caller) {
  const inventory = new Map<string, PortfolioRegistration>();
  if (args.action !== "list" && args.action !== "remove") {
    for (const project of await ports.listProjects()) inventory.set(project.key, registration(ports, project));
  }
  // Recheck the live assignment after asynchronous discovery. Never consume authority supplied in tool input.
  if (isPortfolioMutation(args) && (!caller || !await ports.authorized(caller) || !ports.owner())) {
    throw new PortfolioError("Use the active Factory owner and a Full access Agent authorized for workflow setup and coordination.");
  }
  return runFactoryPortfolio(ports.store, inventory, args, ports.now());
}

export async function handleFactoryPortfolio(
  ports: PortfolioPorts,
  request: PwrAgentFactoryRequest<"read_factory_portfolio" | "manage_factory_portfolio">,
): Promise<PwrAgentFactoryResponse> {
  try {
    if (isPortfolioMutation(request.args) !== (request.operation === "manage_factory_portfolio")) {
      return { ok: false, error: { code: "invalid_arguments", message: "Wrong operation for this action." } };
    }
    const result = await execute(ports, request.args, request.context.caller);
    return { ok: true, data: { ...result } };
  } catch (error) {
    if (!(error instanceof PortfolioError)) throw error;
    return { ok: false, error: { code: "policy_blocked", message: error.message } };
  }
}
