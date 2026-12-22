import { createHash } from "node:crypto";
import type { FactoryProfileOwner } from "@pwragent/owner-core/factory-profile-owner";
import { createSetupProposalService, SetupBootstrapUncertain, type SetupPorts } from "@pwragent/owner-core/setup-proposal-service";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { SetupThread } from "@pwragent/shared/setup-proposal";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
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
    const row = registry.getCachedNavigationThread(thread);
    if (row && row.archivedAt === undefined && row.source === thread.backend && row.id === thread.threadId
      && row.linkedDirectories.some(dir => "directory:" + dir.path === project)) return row;
  };
  const bootstrap = overlay.setupBootstrap;
  const inspect: SetupPorts["inspect"] = async (thread, project) => {
    if (!local(thread, project)) return null;
    const roles = registry.assignedAgents?.store;
    if (!roles) return null;
    const state = await overlay.getThreadOverlayState(thread);
    const agent = state?.agent;
    if (!agent || state.queuedAgentChange || agent.instructionsTooLong) return null;
    const mode = await registry.resolveAgentCallerExecutionMode({ ...thread, overlay: state });
    const tools = roles.tools(thread, { liveAssignment: true });
    const isolated = store.isolated(thread);
    const claim = bootstrap.read(project);
    if (claim) {
      const localOwner = owner();
      if (claim.machine !== localOwner?.machineId || claim.instance !== localOwner.instanceId
        || claim.backend !== thread.backend || claim.threadId !== thread.threadId
        || isolated !== "setup-agent") return null;
    }
    // An isolated worker cannot be reused as an authorized Agent. The dedicated
    // receipt worker is permanently tool-less, including between approvals.
    if (isolated !== undefined) {
      if (!claim || isolated !== "setup-agent" || mode !== "default" || roles.tools(thread)?.length !== 0
        || agent.name !== setupAgent.name || agent.instructions !== setupAgent.instructions) return null;
    } else if (mode !== "full-access" || (tools && !tools.includes("configure_factory_project_workflow"))) {
      return null;
    }
    if (!local(thread, project)) return null;
    const stamp = createHash("sha256").update(JSON.stringify([agent, mode, tools, isolated])).digest("hex");
    return { backend: thread.backend, threadId: thread.threadId, name: agent.name, stamp };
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
    plan: project => reconciler.plan(project),
    apply: (plan, grants, authorize, spending) => reconciler.apply(plan, grants, authorize, spending),
    origin(thread, project, turnId) {
      if (turnId && registry.getActiveTurnForThread(thread)?.turnId !== turnId) return;
      const row = local(thread, project);
      return row && { title: row.title, stamp: JSON.stringify([row.model, row.reasoningEffort]) };
    },
    async candidate(origin, project) {
      const claim = bootstrap.read(project);
      if (claim) {
        // The provider may have accepted a submission even if its response
        // never arrived. Only a fully verified recorded identity is reusable.
        if (claim.threadId && !(origin.backend === claim.backend && origin.threadId === claim.threadId)) {
          const candidate = await inspect({ backend: claim.backend, threadId: claim.threadId }, project);
          if (candidate) return candidate;
        }
        throw new SetupBootstrapUncertain();
      }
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
      const started = await registry.startSetupWorker({
        backend: origin.backend, cwd: project.slice("directory:".length), directoryKey: project,
        workMode: "local", requiredWorkMode: "local", model: source.model, reasoningEffort: source.reasoningEffort,
        executionMode: "default", rejectExecutionModePromotion: true, agent: setupAgent,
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
        bootstrap.reserve(key, authorize);
        return submit();
      }).catch(error => {
        if (bootstrap.read(project)) throw new SetupBootstrapUncertain();
        throw error;
      });
      const child = { backend: started.backend, threadId: started.threadId };
      if (child.backend !== origin.backend || child.threadId === origin.threadId || !await inspect(child, project)) {
        throw new SetupBootstrapUncertain();
      }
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
