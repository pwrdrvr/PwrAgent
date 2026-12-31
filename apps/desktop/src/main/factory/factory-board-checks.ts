import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryDayBudget } from "@pwragent/shared/factory-budget";
import {
  FACTORY_DELIVERY_LOOP_TERMINAL_STATES as terminal, factoryPlacementBlockCheck,
  type FactoryDeliveryLoopConfig, type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopTickResult,
} from "@pwragent/shared/factory-delivery-loop";
import type { FactoryLocalItem, FactoryWorkflowLibrarySnapshot, FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import type { FactoryTrackingConfigSlice } from "./factory-local-authority";

export type BoardCheckState = "clear" | "outstanding" | "held" | "paused" | "failed" | "unknown" | "not_checking";
type Scheduler = "inventory" | "delivery" | "launch";
type Backlog = {
  key?: string;
  state: "held" | "needs_you" | "unknown" | "queued";
  category: "capacity" | "harness" | "dependency" | "review" | "dispatch" | "ownership" | "deferred" | "pending"
    | "ci" | "external" | "hold";
  updatedAt?: number;
};
type Check = {
  lease?: string;
  interval: number;
  state: BoardCheckState;
  successAt?: number;
  backlog?: Backlog[];
  deliveryHold?: "capacity" | "harness";
  partial?: boolean;
};

export interface FactoryBoardSource {
  checks: FactoryBoardChecks;
  lease(): string | undefined;
  activeTurnId(thread: Pick<FactoryWorkflowRun, "backend" | "threadId">): string | undefined;
  config(): FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot };
  polling(key: string): boolean;
  delivery(key: string): FactoryDeliveryLoopConfig | undefined;
  runs(key: string, limit: number): readonly FactoryRun[];
  /** Today's cost against the limits in force. Undefined until a policy was read. It never starts a read of Git. */
  budget?(key: string): FactoryDayBudget | undefined;
}

let source: FactoryBoardSource | undefined;
export function installFactoryBoardSource(owner: FactoryBoardSource) {
  source = owner;
  return () => { if (source === owner) source = undefined; };
}
export function currentFactoryBoardSource() {
  return source;
}

// Only public tracker display formats, never an issue id, title or arbitrary label.
function displayKey(key: string) {
  return /^(?:#[1-9][0-9]{0,14}|[A-Z][A-Z0-9_]{0,19}-[1-9][0-9]{0,17}|TODO-[A-F0-9]{8})$/u.test(key) ? key : undefined;
}

function backlog(snapshot: FactoryDeliveryLoopSnapshot, tick: FactoryDeliveryLoopTickResult) {
  // A late request for human input outranks any number of earlier waits.
  const groups: Record<Backlog["state"], Backlog[]> = { needs_you: [], held: [], unknown: [], queued: [] };
  const limit = 16;
  // The tick blocker summarizes a dispatch attempt. Only issues count as work.
  let total = 0;
  const dispatched = new Set(tick.dispatchedIssueIds);
  const actions = new Map(tick.actions.map(action => [action.issueId, action]));
  const byId = new Map(snapshot.issues.map(issue => [issue.id, issue.state]));
  const byKey = new Map(snapshot.issues.map(issue => [issue.key, issue.state]));
  for (const issue of snapshot.issues) {
    if (terminal.has(issue.state)) continue;
    total++;
    const action = actions.get(issue.id);
    const placement = action?.placementBlockedReason ?? issue.placementBlockedReason;
    const blocked = issue.blockedBy.some(ref => !terminal.has(byId.get(ref.id) ?? byKey.get(ref.key) ?? ref.state));
    const category = issue.state === "requires_human" || issue.state === "input_required"
      || issue.state === "ready_for_owner_review" || action?.action === "escalate" ? "review"
      : placement ? factoryPlacementBlockCheck(placement)
      : action?.deferredByTickCap || action?.deferredByWipCap ? "capacity"
      : issue.dagBlocked || blocked || issue.state === "waiting_on_subtasks" ? "dependency"
      : action?.dispatchHold || snapshot.dispatchHoldsByIssueId?.[issue.id] ? "ownership"
      : issue.state === "deferred" ? "deferred"
      : action?.action === "hold" ? "hold"
      : issue.liveTask?.status === "running" || dispatched.has(issue.id) || issue.executionLease ? "pending"
      : issue.state === "pending_ci" ? "ci" : issue.state === "external_review_required" ? "external" : "dispatch";
    const state = category === "review" ? "needs_you" : category === "pending" ? "unknown"
      : category === "dispatch" || category === "ci" || category === "external" ? "queued" : "held";
    if (groups[state].length < limit) groups[state].push({ category, key: displayKey(issue.key), updatedAt: issue.updatedAt, state });
  }
  return { backlog: [...groups.needs_you, ...groups.held, ...groups.unknown, ...groups.queued].slice(0, limit), partial: total > limit };
}

/** Last completed observation per scheduler, fenced by process lease generation.
 * Starting a newer attempt retires the previous result, but not its check time. */
export class FactoryBoardChecks {
  private readonly projects = new Map<string, Partial<Record<Scheduler, Check>>>();
  private enrolled = new Set<string>();
  private launchGeneration = 0;
  private launchSweep?: Check;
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

  policyChanged() {
    // Pending callbacks retain their old records. Only a new check can publish
    // a record under the current policy, even if the lease hasn't changed.
    this.projects.clear();
    this.enrollmentPartial = true;
    this.invalidate("launch");
  }

  invalidate(channel: Scheduler, key?: string) {
    if (channel === "launch") {
      this.launchGeneration++;
      this.launchSweep = undefined;
    }
    if (key !== undefined) {
      const checks = this.projects.get(key);
      if (checks) delete checks[channel];
      return;
    }
    if (channel === "delivery") this.enrollmentPartial = true;
    for (const checks of this.projects.values()) delete checks[channel];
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
    return (state: BoardCheckState, data?: Pick<Check, "backlog" | "partial" | "deliveryHold">, observedAt = this.now()) => {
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
      if (block === "capacity" || block === "harness") {
        return finish("held", { ...data, deliveryHold: block }, tick.evaluatedAt);
      }
      const pending = tick.actions.some(action => action.action.startsWith("dispatch_") || action.action === "hold");
      finish(data.backlog.length || pending || tick.wipOccupancy?.active.total || snapshot.readyFrontIds?.length
        ? "outstanding" : "clear", data, tick.evaluatedAt);
    };
  }

  // A sweep alone cannot prove coverage. The reader must independently
  // establish a complete, empty local directory and a fresh inventory.
  emptyProjectLaunch(lease: string) {
    return this.launchSweep?.lease === lease ? this.launchSweep : undefined;
  }

  beginLaunch() {
    const lease = this.lease();
    this.invalidate("launch");
    const generation = this.launchGeneration;
    const startedAt = this.now();
    return (items?: readonly FactoryLocalItem[], failures?: ReadonlySet<string>) => {
      if (!lease || lease !== this.lease() || generation !== this.launchGeneration) return;
      this.invalidate("launch");
      if (!items) return;
      this.launchSweep = { lease, interval: 60_000, state: "clear", successAt: startedAt };
      const seen = new Set<string>();
      for (const item of items) {
        if (item.peer || seen.has(item.projectKey)) continue;
        seen.add(item.projectKey);
        this.begin(item.projectKey, "launch", 60_000)(failures?.has(item.projectKey) ? "failed" : "outstanding", undefined, startedAt);
      }
    };
  }
}
