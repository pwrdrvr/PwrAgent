import {
  threadDependencyConditionName,
  type ThreadDependency,
} from "@pwragent/shared/contracts/thread-dependencies";
import {
  THREAD_TODO_DETAIL_MAX_LENGTH,
  THREAD_TODO_TITLE_MAX_LENGTH,
  type ThreadTodoAction,
} from "@pwragent/shared/contracts/thread-todos";

/** Cards for held prerequisites: `marked-done-hold:<wait>:<condition>:<heldAt>`. */
export const DEPENDENCY_HOLD_CARD_PREFIX = "marked-done-hold:";

/** Every hold card one wait can raise starts with this. */
export function dependencyHoldCardPrefix(dependencyId: string): string {
  return `${DEPENDENCY_HOLD_CARD_PREFIX}${dependencyId}:`;
}

export type DependencyHoldCard = {
  /** One card per hold: a new hold on the operator raises a new card. */
  dependencyId: string;
  key: string;
  title: string;
  detail: string;
  action: Extract<ThreadTodoAction, { type: "mark_dependency_done" }>;
};

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * The "Waiting on you" cards a wait asks for, on its own thread: one per
 * open `marked_done` prerequisite whose latest hold says only the operator
 * can unblock it, while the wait still waits. A wait that is met, fired or
 * ended asks for none, so its cards are withdrawn.
 */
export function dependencyHoldCards(dependency: ThreadDependency): DependencyHoldCard[] {
  if (dependency.status !== "waiting") return [];
  return dependency.conditions.flatMap((condition, conditionIndex) => {
    if (condition.when !== "marked_done") return [];
    const key = JSON.stringify(condition);
    const evidence = dependency.evidence.find((entry) => JSON.stringify(entry.condition) === key);
    const hold = evidence?.state === "waiting" ? evidence.hold : undefined;
    if (hold?.blockedOn !== "operator") return [];
    const name = threadDependencyConditionName(condition) || condition.threadId || "A prerequisite";
    return [{
      dependencyId: `${dependencyHoldCardPrefix(dependency.id)}${conditionIndex}:${hold.heldAt}`,
      key: `${dependencyHoldCardPrefix(dependency.id)}${conditionIndex}`,
      title: clip(`${name} is waiting on you`, THREAD_TODO_TITLE_MAX_LENGTH),
      detail: clip(`${hold.note}\n\nThis thread's wait ends when ${name} is marked done. Do what it asks, or mark it done here.`,
        THREAD_TODO_DETAIL_MAX_LENGTH),
      action: { type: "mark_dependency_done", dependencyId: dependency.id, conditionIndex },
    }];
  });
}
