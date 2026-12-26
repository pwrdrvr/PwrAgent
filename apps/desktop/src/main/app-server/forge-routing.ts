import { posix, win32 } from "node:path";
import {
  buildThreadIdentityKey, parseThreadIdentityKey, type PrSummary,
  type ThreadOverlayState, type ThreadPrAutoDispatchEventKind,
} from "@pwragent/shared/contracts/navigation";
import {
  findHandsOffMatch, projectAllowsAutoFixKind, projectAllowsForgePolling, type ProjectForgeAutomation,
} from "@pwragent/shared/project-forge-automation";
import { workflowForgeEvents, type WorkflowForgeMatch, type WorkflowValues } from "@pwragent/shared/workflow-setup";
import type { ForgeRoute, ForgeRoutingSummary } from "@pwragent/shared/forge-routing";
import type { PrThreadIndex } from "../pr-status/pr-thread-index";
import { allowsCiWorkflow, conflictPrerequisite, getPrAutoDispatchEventKinds, normalizeBranch } from "../pr-status/pr-auto-dispatch";
import { isTerminalPullRequest } from "../pr-status/pr-derivations";
import { repositoryFromPr } from "../pr-status/forge-read-service";
import { evaluateDesktopProviderAutomationPolicy } from "../settings/provider-automation-policy-service";
import type { DesktopOwnerStorage } from "../storage/desktop-overlay-store";
import type { WorkflowService } from "../workflows/workflow-service";
import type { DesktopBackendRegistry } from "./backend-registry";
import { resolveThreadWorkspaceCwd } from "./linked-directory-identity";
import { threadWorkspacePaths } from "./thread-workspace-paths";

type Thread = WorkflowForgeMatch["actor"];
type Options = {
  polling: boolean;
  autoFix: boolean;
  budgetPaused: boolean;
  ready: boolean;
  index: PrThreadIndex;
  projectOf: (thread: Thread) => string | undefined;
  automation: (project: string) => ProjectForgeAutomation | undefined;
  current: (prKey: string, owner: string) => PrSummary | undefined;
  active: (thread: Thread) => boolean;
  /** Why the winning thread's Factory policy starts no repair. */
  hold: (thread: Thread) => Promise<string | undefined>;
  registry: Pick<DesktopBackendRegistry, "getCachedThreadSummary">;
  store: Pick<DesktopOwnerStorage, "readForgeThreads">;
  workflows: Pick<WorkflowService, "forgeRouting">;
};

export function forgeProviderBlock(backend: Thread["backend"]) {
  const policy = evaluateDesktopProviderAutomationPolicy({ provider: backend, callerOrigin: "pr_auto_dispatch" });
  if (policy.decision === "require_human_dispatch") return policy.reason ?? backend + " requires direct operator dispatch.";
}

export function allowsForgeRepair(
  automation: ProjectForgeAutomation | undefined, pr: PrSummary, kinds: readonly ThreadPrAutoDispatchEventKind[],
  conflictWorkflowEnabled: () => boolean,
) {
  // A conflict workflow supersedes failing CI only for the candidate that has it.
  const incidents = kinds.length > 1 && pr.mergeState === "conflicting" && conflictWorkflowEnabled()
    ? getPrAutoDispatchEventKinds(pr, true) : kinds;
  return incidents.some(kind => projectAllowsAutoFixKind(automation, kind))
    && !(automation?.handsOff && findHandsOffMatch(automation, pr));
}

export function forgeObserverOrder(keys: ReadonlySet<string>, preferred?: string) {
  return preferred ? new Set([preferred, ...keys]) : keys;
}

function unavailable(event: ForgeRoute["event"]): ForgeRoute {
  return { event, action: "unavailable", reason: "Cannot verify the saved setup or the Agent’s access." };
}

function placementAllows(row?: ThreadOverlayState) {
  return row?.settledAt === undefined || row.pinnedRank !== undefined;
}

// Use the owner's current primary index. Resolving a checkout here would run Git,
// refresh subscriptions and potentially mutate polling state before an event.
export async function readForgeRouting(args: WorkflowValues, options: Options): Promise<ForgeRoutingSummary> {
  const { project: path, prKey: requested } = args;
  if (typeof path !== "string" || path.includes("\0") || path.length > 4096
    || !(posix.isAbsolute(path) || win32.isAbsolute(path))) throw new Error("Expected a local project path.");
  const project = path;
  const { polling, autoFix, budgetPaused, registry, index } = options;
  const projects = new Map<string, string | undefined>();
  const projectFor = (key: string) => {
    if (!projects.has(key)) {
      const thread = parseThreadIdentityKey(key);
      projects.set(key, thread && options.projectOf(thread));
    }
    return projects.get(key);
  };
  const attached = new Map<string, PrSummary | undefined>();
  for (const key of index.prKeys()) {
    for (const owner of index.get(key)!) {
      if (projectFor(owner) !== project) continue;
      const current = options.current(key, owner);
      if (!current || !isTerminalPullRequest(current)) attached.set(key, current);
      break;
    }
  }
  if (requested !== undefined && (typeof requested !== "string" || !attached.has(requested))) {
    throw new Error("PR is no longer attached to the project.");
  }
  const pullRequests = [...attached.keys()];
  const prKey = requested ?? pullRequests[0];
  const keys = new Set(prKey ? index.get(prKey) : undefined);
  const pr = prKey ? attached.get(prKey) : undefined;
  const { select, eventsEnabled, legacy, inspect } = options.workflows.forgeRouting();
  const selectionFor = (event: ForgeRoute["event"], path: string) => {
    try {
      return { event, ...select(event, path) };
    } catch {
      // As in lookupWorkflowBinding, an unreadable candidate cannot claim
      // delivery. Only its own project needs to display the failure.
      return { event, match: undefined, unreadable: true };
    }
  };
  const selections = workflowForgeEvents.map(event => selectionFor(event, project));
  const refs = new Set(keys);
  for (const { match } of selections) {
    if (match) refs.add(buildThreadIdentityKey(match.actor.backend, match.actor.threadId));
  }
  const { overlays, candidates } = options.store.readForgeThreads([...refs], prKey);
  const active = (key: string) => options.active(parseThreadIdentityKey(key)!) && placementAllows(overlays.get(key));
  const eligible = candidates.filter(key => keys.has(key) && active(key));
  const automation = options.automation(project);
  const incident = pr && getPrAutoDispatchEventKinds(pr);
  const prefer = (kinds: ThreadPrAutoDispatchEventKind[]) => pr && eligible.find(key => {
    const path = projectFor(key);
    return allowsForgeRepair(path ? options.automation(path) : undefined, pr, kinds,
      () => !!(eventsEnabled && path && selectionFor("merge-conflict", path).match));
  });
  const incidentWinner = incident?.length ? prefer(incident) : undefined;
  const paused = !projectAllowsForgePolling(automation);
  const common = !polling ? "Background PR polling is off." : paused ? "Forge Automation is paused for this project."
    : !prKey ? "No open primary PR is attached to this project."
    : pr && findHandsOffMatch(automation, pr) ? "The PR matches a hands-off rule." : undefined;

  async function route(selection: typeof selections[number]): Promise<ForgeRoute> {
    if ("unreadable" in selection) return unavailable(selection.event);
    const { event, match, excluded, overridesDefault } = selection;
    const repair = event === "ci-failure" || event === "merge-conflict";
    const row: ForgeRoute = { event, excluded, overridesDefault, action: "none" };
    let access: "unknown" | "denied" | undefined;
    if (match) {
      const { actor, slug, version, revision, binding } = match;
      const overlay = overlays.get(buildThreadIdentityKey(actor.backend, actor.threadId));
      if (!overlay?.agent) return unavailable(event);
      const { name, conflict, migration } = await inspect(match, overlay, prKey);
      row.workflow = { actor, slug, version, revision, name, scope: binding.scope, since: match.since };
      if (migration) row.migration = migration;
      if (conflict) {
        const summary = registry.getCachedThreadSummary(actor);
        if (!threadWorkspacePaths(summary ?? { linkedDirectories: [] }, overlay.extraLinkedDirectories).includes(project)) {
          access = summary ? "denied" : "unknown";
        }
      }
    }
    if (!options.ready) return { ...row, action: "unavailable", reason: "Waiting for owner PR data." };
    if (common) return { ...row, reason: common };
    if (!pr || !prKey) return { ...row, action: "unavailable", reason: "Waiting for owner PR data." };
    const bound = match && eventsEnabled && repositoryFromPr(pr.url);
    if (!repair) {
      if (!match || !eventsEnabled) return { ...row, reason: !eventsEnabled ? "Workflow events are off." : "No enabled binding." };
      if (!bound) return { ...row, reason: "A supported Forge repository is required." };
      const preferred = event === "pr-review" ? incidentWinner : undefined;
      for (const key of forgeObserverOrder(keys, preferred ?? eligible[0])) {
        const path = projectFor(key);
        if (!path || !active(key)) continue;
        if (path === project) return { ...row, action: "workflow" };
        const rules = options.automation(path);
        if (projectAllowsForgePolling(rules) && !findHandsOffMatch(rules, pr) && selectionFor(event, path).match) {
          return { ...row, reason: "Another attached project handles this PR first." };
        }
      }
      return { ...row, reason: "No active primary attachment." };
    }
    if (!autoFix || budgetPaused || !projectAllowsAutoFixKind(automation, event)) {
      return { ...row, reason: !autoFix ? "Global Auto-fix is off." : budgetPaused ? "The Auto-fix budget is paused."
        : "This event is off in Forge Automation." };
    }
    if (!pr.headSha) return { ...row, reason: "The PR needs a verified head commit." };
    const winner = incident?.includes(event) ? incidentWinner : prefer([event]);
    if (!winner) return { ...row, reason: "No eligible Auto-fix thread. Enable Auto-fix on an active, unlocked primary PR thread." };
    if (projectFor(winner) !== project) return { ...row, reason: "An older eligible thread in another project owns this PR." };
    const owner = parseThreadIdentityKey(winner)!;
    const blocked = forgeProviderBlock(owner.backend) ?? await options.hold(owner);
    if (blocked) return { ...row, reason: blocked };
    const summary = registry.getCachedThreadSummary(owner);
    row.thread = { backend: owner.backend, threadId: owner.threadId, title: summary?.title };
    if (event === "ci-failure" && !allowsCiWorkflow(pr, [event])) {
      const conflict = selections.find(item => item.event === "merge-conflict");
      if (conflict && "unreadable" in conflict) return unavailable(event);
      const reason = "A current merge conflict takes priority over the CI workflow.";
      return { ...row, action: eventsEnabled && conflict?.match ? "none" : "thread", reason };
    }
    if (!bound) return { ...row, action: "thread", reason: !eventsEnabled ? "Workflow events are off."
      : !match ? "No enabled binding." : "Unsupported Forge repository." };
    if (event === "merge-conflict") {
      const reason = conflictPrerequisite(pr, prKey, resolveThreadWorkspaceCwd(summary, overlays.get(winner)?.extraLinkedDirectories),
        normalizeBranch(pr.headRefName), normalizeBranch(pr.baseRefName), pr.baseSha?.trim() ?? "");
      if (reason) return { ...row, action: "thread", reason };
      if (access === "unknown") return { ...row, action: "unavailable", reason: "Waiting for the Agent’s workspace data." };
      if (access === "denied") return { ...row, action: "thread", reason: "The Agent needs access to this project for merge stages." };
    }
    return { ...row, action: "workflow" };
  }

  const routes = await Promise.all(selections.map(selection => route(selection).catch(() => unavailable(selection.event))));
  return { project, prKey, pullRequests, polling, autoFix, budgetPaused, eventsEnabled, legacy, paused, routes };
}
