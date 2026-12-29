import { createHash } from "node:crypto";
import {
  createEmptyDeliveryLoopAttempts, type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import {
  MAX_PORTFOLIO_PROJECTS, MAX_PORTFOLIO_WAVE, MAX_PORTFOLIOS,
  type FactoryPortfolioGroup, type FactoryPortfolioProject, type FactoryPortfolioRead,
  type FactoryPortfolioRow, type FactoryPortfolioStatus, type FactoryPortfolioStep, type FactoryPortfolioWrite,
} from "@pwragent/shared/factory-portfolio";
import { detectDagCycle, type DagEdgeCore } from "./factory-work-item-dag";

export interface PortfolioEffort {
  original: FactoryPortfolioGroup;
  steps: FactoryPortfolioStep[];
  queued: string[];
  receipts: string[];
}

export interface FactoryPortfolioStore {
  list(): FactoryPortfolioGroup[];
  group(name: string): FactoryPortfolioGroup | undefined;
  /** Preserve the revision across removal to fence stale edits. */
  revision(name: string): number;
  save(name: string, revision: number, group?: FactoryPortfolioGroup): void;
  effort(name: string, id: string): PortfolioEffort | undefined;
  recent(name: string): string[];
  record(name: string, id: string, effort: PortfolioEffort): void;
  issue(projectKey: string, id: string): FactoryDeliveryLoopIssueInput | undefined;
  enqueue(projectKey: string, issue: FactoryDeliveryLoopIssueInput): void;
  transaction<T>(write: boolean, run: () => T): T;
}

export interface PortfolioRegistration {
  label: string;
  location: FactoryPortfolioProject["location"];
  /** Recheck tracking and effective launch policy inside the transaction. */
  policy(): { revision: string; hold?: string; registered: boolean; partial?: boolean };
}

export function dreamingProjectKeys(status: FactoryPortfolioStatus): string[] {
  return status.projects.filter(p => p.location === "local" && p.dreaming).map(p => p.projectKey);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export class PortfolioError extends Error {}

function requirePlan(valid: unknown, message: string): asserts valid {
  if (!valid) throw new PortfolioError(message);
}

function validateSteps(group: FactoryPortfolioGroup, steps: FactoryPortfolioStep[]): void {
  const members = new Set(group.members.map(m => m.projectKey));
  const keys = new Set(steps.map(s => s.projectKey));
  requirePlan(steps.length > 0 && steps.length <= MAX_PORTFOLIO_PROJECTS && keys.size === steps.length,
    "Use one step per project.");
  const edges: DagEdgeCore[] = [];
  for (const { projectKey, after = [] } of steps) {
    requirePlan(members.has(projectKey), "Every step must name a member project.");
    requirePlan(new Set(after).size === after.length, "Duplicate prerequisite.");
    for (const fromId of after) {
      requirePlan(keys.has(fromId), "Every prerequisite must have a step in this effort.");
      edges.push({ fromId, toId: projectKey, kind: "blocks" });
    }
  }
  requirePlan(!detectDagCycle(edges).hasCycle, "Prerequisites form a cycle.");
}

function deliveryState(issue: FactoryDeliveryLoopIssueInput): Pick<FactoryPortfolioRow, "state" | "reason"> {
  const question = issue.lastDisposition?.question ?? issue.lastDisposition?.summary;
  const blocked = issue.placementBlockedDetail ?? issue.dagBlockedReason;
  switch (issue.state) {
    case "done": return { state: "done" };
    case "duplicate":
    case "canceled": return { state: "canceled", reason: question || "Stopped in Factory" };
    case "input_required":
    case "requires_human": return { state: "needs_input", reason: question || "Open the brief in Factory to respond." };
    case "ready_for_owner_review": return { state: "needs_input", reason: "Review the project’s pull request." };
    case "external_review_required": return { state: "waiting", reason: "Waiting for external review" };
    case "approved": return { state: "waiting", reason: "Approved, awaiting landing" };
    case "pending_ci": return { state: "waiting", reason: "Waiting for CI" };
    case "waiting_on_subtasks": return { state: "waiting", reason: "Waiting for subtasks" };
    case "backlog":
    case "deferred": return { state: "held", reason: question || "Resume this item in Factory." };
    case "todo":
      if (issue.liveTask?.status === "running") return { state: "running" };
      return blocked ? { state: "held", reason: blocked }
        : { state: "queued", reason: "Queued for Factory’s next check" };
    case "in_progress":
    case "applying_feedback": return blocked ? { state: "held", reason: blocked } : { state: "running" };
  }
}

function plan(
  store: FactoryPortfolioStore, status: FactoryPortfolioStatus, id: string,
  effort: PortfolioEffort, started: boolean, revisions: string[],
): NonNullable<FactoryPortfolioStatus["effort"]> {
  const projects = new Map(status.projects.map(p => [p.projectKey, p]));
  const queued = new Set(effort.queued);
  const done = new Set<string>();
  const canceled = new Set<string>();
  const rows = effort.steps.map((step): FactoryPortfolioRow => {
    const { projectKey } = step;
    const project = projects.get(projectKey);
    const issueId = "portfolio-" + digest([status.group.name, id, projectKey]);
    const row = { ...step, issueId, waitingOn: [] };
    const issue = store.issue(projectKey, issueId);
    if (queued.has(projectKey) || issue) {
      if (!queued.has(projectKey) || !issue || issue.source !== "local_brief") {
        status.partial = true;
        return { ...row, state: "unconfirmed", reason: "Check the original local brief. Never resubmit this step." };
      }
      if (issue.state === "done") done.add(projectKey);
      if (issue.state === "canceled" || issue.state === "duplicate") canceled.add(projectKey);
      return {
        ...row, ...deliveryState(issue), deliveryState: issue.state,
        ...(issue.owningThreadId ? { threadId: issue.owningThreadId } : {}),
        ...(issue.pr ? { prUrl: issue.pr.url } : {}),
      };
    }
    const reason = status.retired ? "Group removed" : !project ? "Removed from group" : project.hold;
    return reason ? { ...row, state: "held", reason } : { ...row, state: "ready" };
  });
  const next: string[] = [];
  for (const row of rows) {
    if (queued.has(row.projectKey)) continue;
    row.waitingOn = (row.after ?? []).filter(key => !done.has(key));
    if (row.state !== "ready") continue;
    if (row.waitingOn.length) {
      row.state = "blocked";
      row.reason = row.waitingOn.some(key => canceled.has(key))
        ? "A prerequisite stopped. Resolve it or preview a new effort."
        : "Wait for every prerequisite to reach Done, then read status and advance.";
    } else if (next.length < MAX_PORTFOLIO_WAVE) next.push(row.projectKey);
  }
  const planDigest = digest([status.group, id, started, revisions, effort.steps, effort.queued, next]);
  return { id, started, rows, next, planDigest, queuedNow: [] };
}

type Request = FactoryPortfolioRead | FactoryPortfolioWrite;

export function isPortfolioMutation(args: Request): args is FactoryPortfolioWrite {
  return args.action !== "list" && args.action !== "status" && args.action !== "preview";
}

/** All reads after discovery and the entire enqueue wave share one SQLite snapshot.
 * No network or agent work under the writer lock. The existing owner sweep does dispatch. */
export function runFactoryPortfolio(
  store: FactoryPortfolioStore, inventory: ReadonlyMap<string, PortfolioRegistration>, args: Request, now: number,
) {
  return store.transaction(isPortfolioMutation(args), () => {
    if (args.action === "list") {
      return { groups: store.list().map(g => ({ name: g.name, revision: g.revision, projects: g.members.length })) };
    }
    const name = args.name;
    let group = store.group(name);
    if (args.action === "save" || args.action === "remove") {
      requirePlan((group?.revision ?? 0) === args.expectedRevision, "Group changed. Read status before editing.");
      const revision = store.revision(name) + 1;
      if (args.action === "remove") {
        requirePlan(group, "Unknown group.");
        store.save(name, revision);
        return { removed: name, existingWorkContinues: true };
      }
      requirePlan(group || store.list().length < MAX_PORTFOLIOS, "Group limit reached.");
      requirePlan(args.members.length > 0 && args.members.length <= MAX_PORTFOLIO_PROJECTS
        && new Set(args.members.map(m => m.projectKey)).size === args.members.length,
        "Use distinct member projects.");
      for (const member of args.members) {
        requirePlan(inventory.get(member.projectKey)?.policy().registered, "Select registered Factory projects only.");
      }
      group = { name, revision, createdRevision: group?.createdRevision ?? revision, defaults: args.defaults, members: args.members };
      store.save(name, revision, group);
    }
    const saved = "effortId" in args && args.effortId ? store.effort(name, args.effortId) : undefined;
    const retired = saved && saved.original.createdRevision !== group?.createdRevision;
    if (retired) {
      requirePlan(args.action === "status", "This effort belongs to a removed group. Use a new effort ID.");
      group = saved.original;
    }
    requirePlan(group, "Unknown group. List saved groups first.");
    const { defaults } = group;
    const revisions: string[] = [];
    let partial = false;
    const projects = group.members.map((m): FactoryPortfolioProject => {
      const entry = inventory.get(m.projectKey);
      const policy = entry?.policy();
      const location = policy?.registered && entry ? entry.location : "unavailable";
      if (location !== "local" || policy?.partial) partial = true;
      const coordinate = !retired && (m.coordinate ?? defaults.coordinate);
      const hold = location !== "local" ? location : !coordinate ? "Coordination disabled" : policy?.hold;
      revisions.push(policy?.revision ?? "");
      return {
        projectKey: m.projectKey, label: entry?.label ?? m.projectKey, location,
        coordinate, dreaming: !retired && (m.dreaming ?? defaults.dreaming), ...(hold ? { hold } : {}),
      };
    });
    const status: FactoryPortfolioStatus = { group, projects, partial, ...(retired ? { retired: true } : {}) };
    if (args.action === "save" || !args.effortId) return { ...status, effortIds: store.recent(name) };
    const id = args.effortId;
    if ("steps" in args) {
      validateSteps(group, args.steps);
      requirePlan(!saved || digest(saved.steps) === digest(args.steps), "Effort ID already used for a different plan.");
    }
    const effort = saved ?? ("steps" in args ? { original: group, steps: args.steps, queued: [], receipts: [] } : undefined);
    requirePlan(effort, "Unknown effort. Preview a new plan first.");
    status.effort = plan(store, status, id, effort, Boolean(saved), revisions);
    if (args.action === "preview" || args.action === "status") return status;
    const receipt = digest([args.action, args.expectedPlanDigest, args.projectKeys]);
    if (saved?.receipts.includes(receipt)) return { ...status, replay: true };
    requirePlan(args.action !== "start" || !saved, "Already started. Read status and advance.");
    requirePlan(args.expectedPlanDigest === status.effort.planDigest, "Plan changed. Read the latest plan before launch.");
    const next = status.effort.next;
    requirePlan(next.length && digest(args.projectKeys) === digest(next), "Supply exactly the ready projectKeys in next.");
    const selected = new Set(next);
    for (const row of status.effort.rows) {
      if (!selected.has(row.projectKey)) continue;
      store.enqueue(row.projectKey, {
        id: row.issueId, key: "LOCAL-" + row.issueId.slice(-16), title: row.title, source: "local_brief", kind: "brief",
        ...(row.description ? { description: row.description } : {}),
        state: "todo", labels: [], blockedBy: [], preflightStatus: "none",
        attempts: createEmptyDeliveryLoopAttempts(), updatedAt: now,
      });
    }
    const updated = { ...effort, queued: [...effort.queued, ...next], receipts: [...effort.receipts, receipt] };
    store.record(name, id, updated);
    status.effort = { ...plan(store, status, id, updated, true, revisions), queuedNow: next };
    return status;
  });
}
