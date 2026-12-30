import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryDeliveryLoopConfig, FactoryDeliveryLoopSnapshot, FactoryDeliveryLoopTickResult } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryLocalItem, FactoryWorkflowLibrarySnapshot } from "@pwragent/shared/factory-workflow";
import type { FactoryTrackingConfigSlice } from "./factory-local-authority";

export type BoardCheckState = "clear" | "outstanding" | "held" | "paused" | "failed" | "unknown" | "not_checking";
type Scheduler = "inventory" | "delivery" | "launch";
type Backlog = {
  state: "held" | "needs_you" | "unknown";
  category: "capacity" | "harness" | "dependency" | "review" | "dispatch" | "ownership" | "deferred" | "pending";
  updatedAt?: number;
};
type Check = {
  lease?: string;
  interval: number;
  state: BoardCheckState;
  successAt?: number;
  backlog?: Backlog[];
  partial?: boolean;
};

export interface FactoryBoardSource {
  checks: FactoryBoardChecks;
  lease(): string | undefined;
  config(): FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot };
  polling(key: string): boolean;
  delivery(key: string): FactoryDeliveryLoopConfig | undefined;
  runs(key: string, limit: number): readonly FactoryRun[];
}

let source: FactoryBoardSource | undefined;
export function installFactoryBoardSource(owner: FactoryBoardSource) {
  source = owner;
  return () => { if (source === owner) source = undefined; };
}
export function currentFactoryBoardSource() {
  return source;
}

// Keep only categories, never an issue, a thread reference, a policy or an error.
function backlog(snapshot: FactoryDeliveryLoopSnapshot, tick: FactoryDeliveryLoopTickResult) {
  const items: Backlog[] = [];
  const block = tick.blockedBy?.check;
  if (block === "capacity" || block === "harness") items.push({ state: "held", category: block });
  const dispatched = new Set(tick.dispatchedIssueIds);
  for (const issue of snapshot.issues) {
    if (issue.state === "done" || issue.state === "canceled" || issue.state === "duplicate") continue;
    if (items.length === 16) return { backlog: items, partial: true };
    const category = issue.state === "requires_human" || issue.state === "input_required"
      || issue.state === "ready_for_owner_review" ? "review"
      : issue.placementBlockedReason ? "capacity"
      : issue.dagBlocked || issue.blockedBy.length || issue.state === "waiting_on_subtasks" ? "dependency"
      : snapshot.dispatchHoldsByIssueId?.[issue.id] ? "ownership"
      : issue.state === "deferred" ? "deferred"
      : issue.liveTask || dispatched.has(issue.id) || issue.executionLease ? "pending" : "dispatch";
    items.push({ category, updatedAt: issue.updatedAt,
      state: category === "review" ? "needs_you" : category === "pending" ? "unknown" : "held" });
  }
  return { backlog: items };
}

/** Last completed observation per scheduler, fenced by process lease generation.
 * Starting a newer attempt retires the previous result, but not its check time. */
export class FactoryBoardChecks {
  private readonly projects = new Map<string, Partial<Record<Scheduler, Check>>>();
  private enrolled = new Set<string>();
  enrollmentPartial = true;

  constructor(private readonly lease: () => string | undefined, private readonly now = Date.now) {}

  hasDelivery(key: string) {
    return this.enrolled.has(key);
  }

  observeEnrollment(configs: readonly FactoryDeliveryLoopConfig[]) {
    this.enrolled = new Set(configs.slice(0, 256).map(cfg => cfg.projectKey));
    this.enrollmentPartial = configs.length > 256;
    for (const [key, checks] of this.projects) if (!this.enrolled.has(key)) delete checks.delivery;
  }

  invalidate(channel: Scheduler, key?: string) {
    if (channel === "delivery" && key === undefined) this.enrollmentPartial = true;
    for (const [project, checks] of this.projects) {
      if (key === undefined || project === key) delete checks[channel];
    }
  }

  read(key: string, channel: Scheduler, lease: string | undefined) {
    const check = this.projects.get(key)?.[channel];
    return lease && check?.lease === lease ? check : undefined;
  }

  begin(key: string, channel: Scheduler, interval: number) {
    const checks = this.projects.get(key) ?? {};
    this.projects.delete(key);
    if (this.projects.size >= 256) this.projects.delete(this.projects.keys().next().value!);
    this.projects.set(key, checks);
    const lease = this.lease();
    const check: Check = { interval, state: "unknown", lease, successAt: this.read(key, channel, lease)?.successAt };
    checks[channel] = check;
    return (state: BoardCheckState, data?: Pick<Check, "backlog" | "partial">, observedAt = this.now()) => {
      if (!lease || this.lease() !== lease || checks[channel] !== check) return;
      const success = state === "clear" || state === "outstanding" || state === "held";
      checks[channel] = { ...check, ...data, state, ...(success ? { successAt: observedAt } : {}) };
    };
  }

  beginDelivery(config: FactoryDeliveryLoopConfig) {
    const finish = this.begin(config.projectKey, "delivery", config.tickIntervalMs);
    return (result?: { snapshot: FactoryDeliveryLoopSnapshot; tick: FactoryDeliveryLoopTickResult }, complete = false) => {
      if (!result) return finish("failed");
      const { snapshot, tick } = result;
      const block = tick.blockedBy?.check;
      if (snapshot.config.mode === "dry_run" || block === "paused") return finish("paused");
      if (block === "owner" || block === "refinery") return finish("not_checking");
      if (block === "sync" || snapshot.linearReadFailed || snapshot.atlassianReadFailed) return finish("failed");
      // The delivery engine sets ok=false for an empty candidate list.
      // Only independently complete tracker reads can prove an empty project.
      if (!complete || tick.dryRun || !snapshot.config.enrolled || tick.controls.errors.length
        || (!tick.controls.ok && tick.controls.issuesRead !== 0)
        || snapshot.linearIssueCounts?.truncated || snapshot.atlassianIssueCounts?.truncated) return finish("unknown");
      const data = backlog(snapshot, tick);
      const pending = tick.actions.some(action => action.action.startsWith("dispatch_") || action.action === "hold");
      finish(data.backlog.length || pending || tick.wipOccupancy?.active.total || snapshot.readyFrontIds?.length
        ? "outstanding" : "clear", data, tick.evaluatedAt);
    };
  }

  beginLaunch() {
    const lease = this.lease();
    return (items?: readonly FactoryLocalItem[], failures?: ReadonlySet<string>) => {
      if (!lease || lease !== this.lease()) return;
      this.invalidate("launch");
      if (!items) return;
      // Discovery can return [] for an unavailable provider. Only observed
      // local candidates prove that a project participated in this sweep.
      const seen = new Set<string>();
      for (const item of items) {
        if (item.peer || seen.has(item.projectKey)) continue;
        seen.add(item.projectKey);
        this.begin(item.projectKey, "launch", 60_000)(failures?.has(item.projectKey) ? "failed" : "outstanding");
      }
    };
  }
}
