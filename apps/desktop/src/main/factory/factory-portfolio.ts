import { factoryWorkerGrants } from "./factory-worker-grants";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { factoryDayBudget } from "@pwragent/owner-core/factory-day-cost";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryDayCost } from "@pwragent/shared/factory-budget";
import { projectSetupSnapshot, type FactorySetupEnvironment } from "./factory-project-setup";
import {
  isPortfolioMutation, PortfolioError, runFactoryPortfolio,
  type FactoryPortfolioStore, type PortfolioRegistration,
} from "@pwragent/owner-core/factory-portfolio";
import type { PwrAgentFactoryContext, PwrAgentFactoryRequest, PwrAgentFactoryResponse } from "@pwragent/shared/contracts/factory-tools";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { DreamingPortfolios, FactoryPortfolioRead, FactoryPortfolioStatus, FactoryPortfolioWrite } from "@pwragent/shared/factory-portfolio";
import type { ThreadTodoProjectCandidate } from "../thread-todos/thread-todo-projects";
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

/** Resolve the bounded group inventory once. Never inspect setup or start a tick per member. */
export async function readDreamingPortfolios(
  store: Pick<FactoryPortfolioStore, "list">,
  listProjects: () => Promise<readonly ThreadTodoProjectCandidate[]>,
): Promise<DreamingPortfolios> {
  const groups = store.list();
  if (!groups.length) return { groups: [] };
  const local = new Set((await listProjects()).filter(p =>
    p.kind === "directory" && p.path && p.localAvailability !== "unconfigured").map(p => p.key));
  return { groups: groups.map(group => {
    let partial = false;
    const members = group.members.flatMap(({ projectKey, dreaming }) => {
      if (!(dreaming ?? group.defaults.dreaming)) return [];
      if (local.has(projectKey)) return [{ projectKey }];
      partial = true;
      return [];
    });
    return { name: group.name, revision: group.revision, members, partial };
  }) };
}

interface Readiness {
  revision: string;
  hold?: string;
  partial?: boolean;
  localIntake?: boolean;
}

export function portfolioReadiness(
  key: string, env: FactorySetupEnvironment, parsed: ParsedFactoryPolicy, cost: FactoryDayCost,
): Readiness {
  const setup = projectSetupSnapshot(key, env, parsed);
  const { automation, codingBudget, plan, ownership } = setup;
  const budget = factoryDayBudget(cost, setup.dailyLimits ?? []);
  const hold = !ownership.complete ? "Confirm project ownership before release."
    : setup.effectiveMode !== "semi_auto" && setup.effectiveMode !== "enforce" ? "Repository policy requires observation."
    : plan.holds[0] ?? codingBudget?.holdReason
      ?? (!(automation.spendUsd > 0) ? "Project spending is disabled."
        : codingBudget?.effectiveUnlimited ? undefined
        : automation.turnMaxUsd === undefined ? "Confirm this project’s per-turn maximum in Factory setup."
        : budget.remainingUsd < automation.turnMaxUsd ? "Insufficient project budget for a coding turn."
        : undefined);
  return {
    revision: setupDigest([setup.revision, setup.plan.digest, budget.day, budget.limitUsd]),
    hold, partial: !ownership.complete,
    localIntake: parsed.policy.intake.trackers?.includes("local"),
  };
}

type Caller = NonNullable<PwrAgentFactoryContext["caller"]>;
type Authority = Parameters<typeof factoryWorkerGrants>[0] & {
  getActiveTurnForThread(caller: Caller): { turnId: string } | undefined;
};

export async function portfolioAuthorized(registry: Authority, caller: Caller) {
  if (!isAppServerBackendKind(caller.backend) || !caller.threadId) return false;
  const active = registry.getActiveTurnForThread(caller)?.turnId;
  if (!active || (caller.turnId && caller.turnId !== active)) return false;
  const grants = await factoryWorkerGrants(registry, caller, active);
  const tools = registry.assignedAgents?.store.tools(caller, { liveAssignment: true, profileOnly: true });
  return grants.includes("configure_factory_project_workflow")
    && tools?.includes("manage_factory_portfolio") === true
    && registry.getActiveTurnForThread(caller)?.turnId === active;
}

export interface PortfolioPorts {
  store: FactoryPortfolioStore & { loop: Pick<ReturnType<typeof portfolioStorage>["loop"], "readConfig"> };
  listProjects(): Promise<FactoryProjectOption[]>;
  readiness(key: string): Promise<Readiness>;
  authorized(caller: Caller): Promise<boolean>;
  owner(): string | undefined;
  config(): FactorySetupConfig;
  now(): number;
}

function registration(ports: PortfolioPorts, project: FactoryProjectOption, checks: Map<string, Readiness>): PortfolioRegistration {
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
      const check = checks.get(key);
      const hold = !owner ? "Factory owner unavailable"
        : !tracked ? "Project is not tracked in Factory"
        : !loop?.enrolled || loop.mode !== "live" ? "Delivery loop is not live"
        : !(trackers?.includes("local") ?? check?.localIntake ?? true) ? "Local intake disabled"
        : config.workflowLibrary?.assignments[key]?.automation?.paused ? "Project automation paused"
        : !hasFactoryLaunchGrant(key, config) ? "Enable live PR Late and Semi-auto in this project’s setup."
        : check?.hold;
      const revision = setupDigest([owner, project.repositoryKey, loop, check?.revision,
        factorySettingsRevision(config, key, owner ? { instanceId: owner, repositoryKey: project.repositoryKey } : undefined)]);
      return { registered, revision, hold, partial: check?.partial };
    },
  };
}

const ACCESS = "Use the active Factory owner and a Full access profile role with Configure Factory workflow and Coordinate Factory projects explicitly enabled.";

/** A group-only read never runs setup inspections or dispatches a tick. */
export async function readFactoryPortfolio(ports: PortfolioPorts, name: string, effortId?: string): Promise<FactoryPortfolioStatus> {
  const result = await execute(ports, { action: "status", name, effortId });
  if (!("group" in result)) throw new PortfolioError("Group status unavailable.");
  return result;
}

async function execute(ports: PortfolioPorts, args: FactoryPortfolioRead | FactoryPortfolioWrite, caller?: Caller) {
  const inventory = new Map<string, PortfolioRegistration>();
  const checks = new Map<string, Readiness>();
  if (args.action !== "list" && args.action !== "remove") {
    const projects = await ports.listProjects().catch(() => []);
    for (const project of projects) inventory.set(project.key, registration(ports, project, checks));
  }
  let inspectedRevision: number | undefined;
  if ("effortId" in args && args.effortId) {
    const group = ports.store.group(args.name);
    inspectedRevision = group?.revision;
    const steps = "steps" in args ? args.steps : ports.store.effort(args.name, args.effortId)?.steps;
    const selected = new Set(steps?.map(s => s.projectKey));
    const candidates = group?.members.filter(m => selected.has(m.projectKey)
      && (m.coordinate ?? group.defaults.coordinate) && inventory.get(m.projectKey)?.location === "local") ?? [];
    // The candidate set comes from the stored group. Never read arbitrary paths from a preview request.
    for (let i = 0; i < candidates.length; i += 4) {
      await Promise.all(candidates.slice(i, i + 4).map(async ({ projectKey }) => {
        try {
          checks.set(projectKey, await ports.readiness(projectKey));
        } catch {
          checks.set(projectKey, { revision: "", partial: true, hold: "Project readiness unavailable. Check Factory setup." });
        }
      }));
    }
  }
  // Recheck the live assignment after asynchronous discovery. Never consume authority supplied in tool input.
  const canManage = Boolean(caller && await ports.authorized(caller).catch(() => false) && ports.owner());
  if (isPortfolioMutation(args) && !canManage) throw new PortfolioError(ACCESS);
  if ("effortId" in args && args.effortId && inspectedRevision !== ports.store.group(args.name)?.revision) {
    throw new PortfolioError("Group changed. Refresh status.");
  }
  const result = runFactoryPortfolio(ports.store, inventory, args, ports.now());
  return { ...result, canManage, ...(!canManage && caller ? { access: ACCESS } : {}) };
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
