import type {
  FactoryDeliveryLoopDispatchHold,
  FactoryDeliveryLoopState,
} from "@pwragent/shared/factory-delivery-loop";

/** Who moves a Backlog row next. */
export type FactoryBacklogWhoActs = "you" | "factory" | "tracker";

export const FACTORY_BACKLOG_WHO_ACTS_LABELS: Readonly<Record<FactoryBacklogWhoActs, string>> = {
  you: "You",
  factory: "Factory",
  tracker: "Waiting on tracker",
};

export interface FactoryBacklogWhoActsInput {
  /** A deferred to-do, or an issue from a tracker the loop watches. */
  kind: "todo" | "issue";
  issueState?: FactoryDeliveryLoopState;
  /** No dependency, DAG blocker or subtask holds the row back. */
  ready: boolean;
  /** Already handed to a worktree (this session or by the loop). */
  dispatched: boolean;
  loopEnrolled: boolean;
  loopLive: boolean;
  /** Placement or isolation keeps the loop from dispatching it. */
  dispatchBlocked: boolean;
  holdKind?: FactoryDeliveryLoopDispatchHold["kind"];
}

/**
 * The "Who acts" column. Factory acts when it already has the row or the live
 * loop will take it; the tracker acts while the row waits on a dependency,
 * subtask or deferral that settles there; everything else needs you.
 */
export function deriveFactoryBacklogWhoActs(input: FactoryBacklogWhoActsInput): FactoryBacklogWhoActs {
  if (input.dispatched) return "factory";
  if (input.holdKind === "adopted_thread") return "factory";
  if (input.holdKind === "tracker_in_progress") return "tracker";
  // Someone else's thread or open PR has it: you open, adopt or review it.
  if (input.holdKind) return "you";
  if (input.kind === "todo") return "you";
  if (input.issueState === "input_required" || input.issueState === "requires_human") return "you";
  if (!input.ready) return "tracker";
  if (input.dispatchBlocked) return "you";
  return input.loopEnrolled && input.loopLive ? "factory" : "you";
}
