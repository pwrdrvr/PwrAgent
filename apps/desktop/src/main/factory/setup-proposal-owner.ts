import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import type { FactoryProfileOwner } from "@pwragent/owner-core/factory-profile-owner";
import {
  createSetupProposalService, SetupBootstrapUncertain, SetupWorkerUnusable, type SetupPorts,
} from "@pwragent/owner-core/setup-proposal-service";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { replaceableSetupWorker, type SetupThread, type SetupWorkerState } from "@pwragent/shared/setup-proposal";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { getMainLogger } from "../log";
import { isProcessAlive } from "../profile";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { setupProposalStorage } from "../storage/desktop-setup-proposal-storage";
import { createDesktopFactorySetupReconciler } from "./factory-setup-reconciliation";
import { setupReportDelivery } from "./setup-report-delivery";

const setupAgent = {
  name: "Setup Agent",
  instructions: [
    "You apply one operator-approved PwrAgent setup receipt, then stop.",
    "1. Apply exactly the changes listed in the receipt, in order, with the receipt's expectedRevision. Do not add, widen, reorder or retry with different inputs.",
    "2. If a call is refused, the revision changed, or a prerequisite is missing, stop. Report what applied and what did not.",
    "3. Read the effective settings back (read_factory_project_setup) and report each change as Was / Effective now to the originating thread.",
    "4. Never request access, approve anything, change a role or its tools, merge, release, or start other work. The receipt is used up after this run.",
  ].join("\n"),
};

type KnownWorkerState = Exclude<SetupWorkerState, "uncertain">;

const workerMessages: Record<KnownWorkerState, string> = {
  unavailable: "The Setup Agent could not be checked right now. No new Agent will be created. Try again when its provider is available.",
  archived: "The Setup Agent is archived. Restore it and check again, or approve to create a new one in its place.",
  missing: "The Setup Agent can’t be found. If its provider profile changed, switch back and check again. Approving creates a new one in its place.",
  changed: "The Setup Agent doesn’t have its expected settings, so it can’t be used. Approving creates a new one in its place.",
  other_owner: "This project’s Setup Agent belongs to another PwrAgent instance. Set up the project from that instance.",
};

const log = getMainLogger("pwragent:setup-proposals");

/** Providers may report the resolved path of a project that was opened through a symlink. */
async function inProject(row: AppServerThreadSummary, project: string) {
  const path = project.slice("directory:".length);
  const canonical = canonicalizeNavigationPath(path);
  if (row.linkedDirectories.some(dir => canonicalizeNavigationPath(dir.path) === canonical)) return true;
  const resolve = (value: string) => realpath(value).catch(() => undefined);
  const target = await resolve(path);
  if (!target) return false;
  const paths = await Promise.all(row.linkedDirectories.map(dir => resolve(dir.path)));
  return paths.includes(target);
}

export function wireSetupProposals(
  registry: DesktopBackendRegistry,
  service: Parameters<typeof createDesktopFactorySetupReconciler>[0],
  owner: SetupPorts["owner"],
  lease: FactoryProfileOwner,
) {
  const proposals = desktopSetupProposals(
    registry, setupProposalStorage(), getDesktopOverlayStore(), createDesktopFactorySetupReconciler(service), owner, lease,
  );
  registry.setupProposalOperator = proposals.operator;
  registry.setSetupProposals(proposals.requester);
  return () => {
    registry.setSetupProposals(null);
    registry.setupProposalOperator = undefined;
    registry.setupReports = undefined;
  };
}

export function desktopSetupProposals(
  registry: DesktopBackendRegistry,
  store: ReturnType<typeof setupProposalStorage>,
  overlay: Pick<ReturnType<typeof getDesktopOverlayStore>, "getThreadOverlayState" | "setupBootstrap">,
  reconciler: Pick<SetupPorts, "plan" | "apply">,
  ownership: SetupPorts["owner"],
  lease?: FactoryProfileOwner,
) {
  const owner: SetupPorts["owner"] = () => {
    const current = ownership();
    return current && lease ? { ...current, leaseId: lease.leaseId } : current;
  };
  const local = (thread: SetupThread, project: string) => {
    if (!isAppServerBackendKind(thread.backend) || registry.getThreadInfo(thread)?.archived) return;
    const expectedPath = project.startsWith("directory:") ? canonicalizeNavigationPath(project.slice("directory:".length)) : undefined;
    const row = registry.getCachedNavigationThread(thread);
    if (row && row.archivedAt === undefined && row.source === thread.backend && row.id === thread.threadId
      && expectedPath !== undefined
      && row.linkedDirectories.some(dir => canonicalizeNavigationPath(dir.path) === expectedPath)) return row;
  };
  const bootstrap = overlay.setupBootstrap;
  // The recorded worker never runs a turn, so no listing includes it and a
  // restart leaves it out of the navigation cache. Only an exact read finds it.
  const locate = async (thread: SetupThread, project: string): Promise<KnownWorkerState | undefined> => {
    try {
      const found = await registry.readOwnedThread(thread);
      if (typeof found === "string") return found;
      return await inProject(found, project) ? undefined : "changed";
    } catch (error) {
      log.warn("setup worker could not be checked", {
        ...thread, error: error instanceof Error ? error.message : String(error),
      });
      return "unavailable";
    }
  };
  const verify = async (thread: SetupThread, project: string): Promise<NonNullable<Awaited<ReturnType<SetupPorts["inspect"]>>> | KnownWorkerState> => {
    const claim = bootstrap.read(project);
    if (claim) {
      const localOwner = owner();
      if (!localOwner) return "unavailable";
      if (claim.machine !== localOwner.machineId || claim.instance !== localOwner.instanceId) return "other_owner";
      if (claim.backend !== thread.backend || claim.threadId !== thread.threadId) return "changed";
    }
    const roles = registry.assignedAgents?.store;
    if (!roles) return "unavailable";
    // Other Agents come from the cache alone, so discovery never reads each one from its provider.
    const absent = claim ? await locate(thread, project) : local(thread, project) ? undefined : "missing";
    if (absent) return absent;
    const state = await overlay.getThreadOverlayState(thread);
    const agent = state?.agent;
    if (!agent || state.queuedAgentChange || agent.instructionsTooLong) return "changed";
    const mode = await registry.resolveAgentCallerExecutionMode({ ...thread, overlay: state });
    const tools = roles.tools(thread, { liveAssignment: true });
    const isolated = store.isolated(thread);
    if (claim && isolated !== "setup-agent") return "changed";
    // An isolated worker cannot be reused as an authorized Agent. The dedicated
    // receipt worker is permanently tool-less, including between approvals.
    if (isolated !== undefined) {
      if (!claim || isolated !== "setup-agent" || mode !== "default" || roles.tools(thread)?.length !== 0
        || agent.name !== setupAgent.name || agent.instructions !== setupAgent.instructions) return "changed";
    } else if (mode !== "full-access" || (tools && !tools.includes("configure_factory_project_workflow"))) {
      return "changed";
    }
    if (!claim && !local(thread, project)) return "missing";
    if (!isDeepStrictEqual(bootstrap.read(project), claim)) return "unavailable";
    const stamp = createHash("sha256").update(JSON.stringify([agent, mode, tools, isolated])).digest("hex");
    return { backend: thread.backend, threadId: thread.threadId, name: agent.name, stamp };
  };
  const inspect: SetupPorts["inspect"] = async (thread, project) => {
    const found = await verify(thread, project);
    return typeof found === "string" ? null : found;
  };
  /** The provider may have accepted a submission even if its response never
   * arrived. Only a fully verified recorded identity is reusable. */
  const recorded = async (origin: SetupThread, claim: NonNullable<ReturnType<typeof bootstrap.read>>, project: string) => {
    if (!claim.threadId || (origin.backend === claim.backend && origin.threadId === claim.threadId)) {
      throw new SetupBootstrapUncertain();
    }
    const thread = { backend: claim.backend, threadId: claim.threadId };
    const found = await verify(thread, project);
    if (typeof found === "string") throw new SetupWorkerUnusable({ state: found, thread, message: workerMessages[found] });
    return found;
  };
  const observers = new Set<() => void>();
  const reports = setupReportDelivery(registry, store, owner, () => {
    for (const observer of observers) {
      try { observer(); } catch { /* A closed viewer cannot affect a delivery. */ }
    }
  });
  registry.setupReports = reports;
  const service = createSetupProposalService({
    store, owner, inspect, now: Date.now, alive: isProcessAlive,
    plan: (project, preferences) => reconciler.plan(project, preferences),
    apply: (plan, grants, authorize, spending) => reconciler.apply(plan, grants, authorize, spending),
    origin(thread, project, turnId) {
      if (turnId && registry.getActiveTurnForThread(thread)?.turnId !== turnId) return;
      const row = local(thread, project);
      return row && { title: row.title, stamp: JSON.stringify([row.model, row.reasoningEffort]) };
    },
    async candidate(origin, project) {
      const claim = bootstrap.read(project);
      if (claim) return recorded(origin, claim, project);
      for (const thread of store.agents()) {
        if (origin.backend === thread.backend && origin.threadId === thread.threadId) continue;
        const candidate = await inspect(thread, project);
        if (candidate) return candidate;
      }
      return null;
    },
    async create(origin, project, turnId, proposal, authorize, revalidate) {
      const source = local(origin, project);
      const roles = registry.assignedAgents?.store;
      const localOwner = owner();
      if (!source || !roles || !localOwner) throw new Error("Setup worker is unavailable.");
      const key = {
        project, machine: localOwner.machineId, instance: localOwner.instanceId,
        proposal: proposal.id, version: proposal.version, backend: origin.backend,
      };
      // The operator reviewed this exact worker as unusable. It keeps its empty tool ceiling.
      const replaces = proposal.worker && replaceableSetupWorker(proposal.worker) ? proposal.worker.thread : undefined;
      let reserved = false;
      const started = await registry.startSetupWorker({
        backend: origin.backend, cwd: project.slice("directory:".length), directoryKey: project,
        workMode: "local", requiredWorkMode: "local", model: source.model, reasoningEffort: source.reasoningEffort,
        executionMode: "default", rejectExecutionModePromotion: true, maxExecutionMode: "default", agent: setupAgent,
        prAutoDispatchEnabled: false, mcpConnectionIds: [], mcpProviderServersEnabled: false,
        parentThreadBackend: origin.backend, parentThreadId: origin.threadId,
        restrictWorker(child) {
          if (child.backend !== origin.backend || child.threadId === origin.threadId) throw new Error("Unexpected setup worker.");
          // This edge records creation, not a provider turn. No model sees the receipt.
          const now = Date.now();
          roles.start({
            child, parent: { ...origin, turnId }, roleSlug: "setup-agent", roleName: setupAgent.name,
            agentMode: "isolated", title: setupAgent.name, startedAt: now, finishedAt: now,
            model: source.model, status: "completed",
          }, () => {
            roles.restrict(child, []);
            bootstrap.bind(key, child);
          });
        },
      }, async submit => {
        await revalidate();
        bootstrap.reserve(key, authorize, replaces);
        reserved = true;
        return submit();
      }).catch(async error => {
        const claim = bootstrap.read(project);
        if (claim && (reserved || !claim.threadId)) await recorded(origin, claim, project);
        throw error;
      });
      const child = { backend: started.backend, threadId: started.threadId };
      const claim = bootstrap.read(project);
      if (!claim || child.backend !== claim.backend || child.threadId !== claim.threadId) throw new SetupBootstrapUncertain();
      await recorded(origin, claim, project);
      return child;
    },
    resume: proposal => reports.resume(proposal),
  });
  return {
    requester: service.requester,
    operator: {
      ...service.operator,
      subscribe(listener: () => void) {
        observers.add(listener);
        const stop = service.operator.subscribe(listener);
        const stopLease = lease?.subscribe(listener);
        return () => { observers.delete(listener); stop(); stopLease?.(); };
      },
      async list() {
        await reports.recover();
        return service.operator.list();
      },
    },
  };
}
