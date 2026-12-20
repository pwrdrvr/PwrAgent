import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadTodo, ThreadTodoAction } from "@pwragent/shared/contracts/thread-todos";
import type {
  MessagingBindingRecord,
  MessagingCapabilityProfile,
} from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import {
  buildTodoNavigatorIntent,
  buildTodoStartingIntent,
  buildTodoStartingText,
  createEmptyTodoNavigatorState,
  filterActionableTodos,
  reconcileTodoNavigatorSelection,
  resolveTodoCallbackTarget,
  startingLaunchesList,
  stepTodoNavigator,
  updateTodoNavigatorDraft,
  type MessagingTodoLaunchRecord,
  type MessagingTodoLaunchStatus,
  type MessagingTodoNavigatorState,
} from "../messaging/core/messaging-todo-navigator";

function makeTodo(id: string, action?: ThreadTodoAction, title?: string): ThreadTodo {
  return {
    id,
    backend: "codex",
    threadId: "thread-1",
    kind: action?.type === "start_thread"
      ? "handoff"
      : action?.type === "merge_pull_request"
        ? "merge"
        : action?.type === "start_review"
          ? "review"
          : "reminder",
    status: "open",
    title: title ?? `Card ${id}`,
    action,
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

function makeBinding(): MessagingBindingRecord {
  return {
    id: "binding-1",
    backend: "codex",
    threadId: "thread-1",
    authorizedActorIds: ["user-1"],
    channel: {
      channel: "telegram",
      conversation: { id: "topic-1", kind: "topic", parentId: "-1001" },
    },
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

type NavModel = {
  openIds: string[];
  nextSeq: number;
  selectedTodoId: string | undefined;
  selectedIndex: number;
  activeSubmode: MessagingTodoNavigatorState["activeSubmode"];
  draftIds: Set<string>;
};

type NavReal = {
  todos: ThreadTodo[];
  state: MessagingTodoNavigatorState;
};

function assertModelMatches(model: NavModel, real: NavReal): void {
  if (model.openIds.length === 0) {
    expect(real.state.selectedTodoId).toBeUndefined();
    expect(real.state.selectedIndex).toBe(0);
    expect(real.state.activeSubmode).toBeUndefined();
    expect(Object.keys(real.state.draftsByTodoId)).toEqual([]);
    return;
  }
  expect(real.state.selectedIndex).toBeGreaterThanOrEqual(0);
  expect(real.state.selectedIndex).toBeLessThan(model.openIds.length);
  expect(real.state.selectedTodoId).toBe(model.openIds[real.state.selectedIndex]);
  expect(real.state.selectedTodoId).toBe(model.selectedTodoId);
  expect(real.state.selectedIndex).toBe(model.selectedIndex);
  expect(real.state.activeSubmode).toBe(model.activeSubmode);
  const openSet = new Set(model.openIds);
  for (const key of Object.keys(real.state.draftsByTodoId)) {
    expect(openSet.has(key)).toBe(true);
  }
  expect(new Set(Object.keys(real.state.draftsByTodoId))).toEqual(model.draftIds);
}

class AddTodoCommand implements fc.Command<NavModel, NavReal> {
  constructor(private readonly position: "front" | "back") {}
  check(): boolean {
    return true;
  }
  run(model: NavModel, real: NavReal): void {
    const id = `todo-${++model.nextSeq}`;
    const card = makeTodo(id, { type: "start_thread", prompt: `Run ${id}` });
    if (this.position === "front") {
      model.openIds.unshift(id);
      real.todos.unshift(card);
    } else {
      model.openIds.push(id);
      real.todos.push(card);
    }
    if (model.selectedTodoId) {
      model.selectedIndex = model.openIds.indexOf(model.selectedTodoId);
    } else {
      model.selectedIndex = 0;
      model.selectedTodoId = model.openIds[0];
    }
    real.state = reconcileTodoNavigatorSelection(real.state, real.todos);
    assertModelMatches(model, real);
  }
  toString(): string {
    return `AddTodo(${this.position})`;
  }
}

class RemoveTodoCommand implements fc.Command<NavModel, NavReal> {
  constructor(private readonly indexSeed: number) {}
  check(model: Readonly<NavModel>): boolean {
    return model.openIds.length > 0;
  }
  run(model: NavModel, real: NavReal): void {
    const idx = this.indexSeed % model.openIds.length;
    const removedId = model.openIds[idx]!;
    model.openIds.splice(idx, 1);
    real.todos.splice(idx, 1);
    model.draftIds.delete(removedId);

    if (model.openIds.length === 0) {
      model.selectedTodoId = undefined;
      model.selectedIndex = 0;
      model.activeSubmode = undefined;
    } else if (model.selectedTodoId === removedId) {
      model.selectedIndex = Math.min(model.selectedIndex, model.openIds.length - 1);
      model.selectedTodoId = model.openIds[model.selectedIndex];
      model.activeSubmode = undefined;
    } else if (model.selectedTodoId) {
      model.selectedIndex = model.openIds.indexOf(model.selectedTodoId);
    }

    real.state = reconcileTodoNavigatorSelection(real.state, real.todos);
    assertModelMatches(model, real);
  }
  toString(): string {
    return `RemoveTodo(${this.indexSeed})`;
  }
}

class StepCommand implements fc.Command<NavModel, NavReal> {
  constructor(private readonly direction: "prev" | "next") {}
  check(): boolean {
    return true;
  }
  run(model: NavModel, real: NavReal): void {
    if (model.openIds.length > 0) {
      model.selectedIndex = this.direction === "prev"
        ? Math.max(0, model.selectedIndex - 1)
        : Math.min(model.openIds.length - 1, model.selectedIndex + 1);
      model.selectedTodoId = model.openIds[model.selectedIndex];
      model.activeSubmode = undefined;
    }
    real.state = stepTodoNavigator(real.state, real.todos, this.direction);
    assertModelMatches(model, real);
  }
  toString(): string {
    return `Step(${this.direction})`;
  }
}

class EditDraftAndSubmodeCommand implements fc.Command<NavModel, NavReal> {
  constructor(private readonly workMode: "local" | "worktree") {}
  check(model: Readonly<NavModel>): boolean {
    return model.selectedTodoId !== undefined;
  }
  run(model: NavModel, real: NavReal): void {
    const id = model.selectedTodoId!;
    model.draftIds.add(id);
    model.activeSubmode = "work_mode";
    real.state = {
      ...updateTodoNavigatorDraft(real.state, id, { workMode: this.workMode }),
      activeSubmode: "work_mode",
    };
    assertModelMatches(model, real);
  }
  toString(): string {
    return `EditDraft(${this.workMode})`;
  }
}

describe("messaging todo navigator properties", () => {
  it("preserves selected card stability and bounds under arbitrary concurrent mutations", () => {
    const commandArb = fc.commands(
      [
        fc.constantFrom("front" as const, "back" as const).map(
          (pos) => new AddTodoCommand(pos),
        ),
        fc.nat({ max: 20 }).map((seed) => new RemoveTodoCommand(seed)),
        fc.constantFrom("prev" as const, "next" as const).map(
          (dir) => new StepCommand(dir),
        ),
        fc.constantFrom("local" as const, "worktree" as const).map(
          (mode) => new EditDraftAndSubmodeCommand(mode),
        ),
      ],
      { maxCommands: 25, size: "max" },
    );

    fc.assert(
      fc.property(commandArb, (cmds) => {
        const model: NavModel = {
          openIds: [],
          nextSeq: 0,
          selectedTodoId: undefined,
          selectedIndex: 0,
          activeSubmode: undefined,
          draftIds: new Set(),
        };
        const real: NavReal = {
          todos: [],
          state: createEmptyTodoNavigatorState(),
        };
        fc.modelRun(() => ({ model, real }), cmds);
      }),
      { numRuns: 100 },
    );
  });

  it("respects capability-profile action and label limits across all card kinds", () => {
    const actionArb: fc.Arbitrary<ThreadTodoAction | undefined> = fc.constantFrom(
      undefined,
      { type: "start_thread", prompt: "Implement follow-up" },
      {
        type: "send_message",
        prompt: "Ping peer",
        target: { backend: "codex", threadId: "t-2", title: "Target thread" },
      },
      { type: "merge_pull_request", pullRequest: "https://github.com/org/repo/pull/42" },
      { type: "start_review", pullRequest: "https://github.com/org/repo/pull/42" },
      { type: "add_forge_hands_off_rule", repository: "org/repo", label: "wip" },
    );

    fc.assert(
      fc.property(
        actionArb,
        fc.integer({ min: 0, max: 16 }),
        fc.integer({ min: 10, max: 64 }),
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        (action, maxActions, maxLabelLength, total, hasActionsCapability) => {
          const profile: MessagingCapabilityProfile = hasActionsCapability
            ? {
                ...PERMISSIVE_CAPABILITY_PROFILE,
                actions: {
                  ...PERMISSIVE_CAPABILITY_PROFILE.actions!,
                  maxActions,
                  maxLabelLength,
                },
              }
            : {
                ...PERMISSIVE_CAPABILITY_PROFILE,
                actions: undefined,
              };
          const todo = makeTodo("todo-1", action, "A long to-do card title for capability verification");
          const intent = buildTodoNavigatorIntent({
            id: "todo-nav:1",
            binding: makeBinding(),
            todo,
            index: 0,
            total,
            canChooseMachine: true,
            machineTargets: [
              { label: "This machine", isLocal: true },
              { instanceId: "peer-1", label: "Workstation", isLocal: false },
            ],
            capabilityProfile: profile,
            createdAt: 2_000,
          });
          const renderedActions = intent.actions ?? [];
          if (!hasActionsCapability || maxActions === 0) {
            expect(renderedActions).toEqual([]);
          } else {
            expect(renderedActions.length).toBeLessThanOrEqual(maxActions);
            for (const item of renderedActions) {
              expect(item.label.length).toBeLessThanOrEqual(maxLabelLength);
            }
            // Highest-priority primary action always survives when maxActions >= 1.
            expect(renderedActions[0]?.priority).toBe(1);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects stale callback todoIds that are not in the open list", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string({ minLength: 1, maxLength: 12 }), {
          minLength: 0,
          maxLength: 8,
        }),
        fc.string({ minLength: 1, maxLength: 12 }),
        (openIds, candidateId) => {
          const openTodos = openIds.map((id) => makeTodo(id));
          const resolved = resolveTodoCallbackTarget(openTodos, candidateId);
          if (openIds.includes(candidateId)) {
            expect(resolved.stale).toBe(false);
            if (!resolved.stale) {
              expect(resolved.todo.id).toBe(candidateId);
            }
          } else {
            expect(resolved.stale).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces launch-state invariants: excludes starting cards from actionable count, never offers blind Start on unknown outcome, and strips buttons on zero-pending starting intent", () => {
    const launchStatusArb = fc.constantFrom<MessagingTodoLaunchStatus | "pending">(
      "pending",
      "starting",
      "failed",
      "unknown",
    );
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.string({ minLength: 1, maxLength: 10 }), {
          minLength: 1,
          maxLength: 8,
          size: "max",
        }),
        fc.array(launchStatusArb, { minLength: 8, maxLength: 8, size: "max" }),
        fc.integer({ min: 1, max: 16 }),
        fc.integer({ min: 14, max: 64 }),
        (ids, statuses, maxActions, maxLabelLength) => {
          const openTodos = ids.map((id) =>
            makeTodo(id, { type: "start_thread", prompt: `Run ${id}` }, `Task ${id}`),
          );
          const launches = new Map<string, MessagingTodoLaunchRecord>();
          ids.forEach((id, index) => {
            const status = statuses[index % statuses.length]!;
            if (status !== "pending") {
              launches.set(id, {
                todoId: id,
                title: `Task ${id}`,
                status,
                operationId: `thread-todo:${id}:op`,
                startedAt: 1_000 + index,
                actorId: "actor-1",
                ...(status === "failed" || status === "unknown"
                  ? { error: `err-${id}` }
                  : {}),
              });
            }
          });

          const actionable = filterActionableTodos(openTodos, launches);
          const starting = startingLaunchesList(launches);
          // Partition invariant: actionable + starting === openTodos (disjoint & exhaustive).
          expect(actionable.length + starting.length).toBe(openTodos.length);
          const startingIds = new Set(starting.map((entry) => entry.todoId));
          for (const todo of actionable) {
            expect(startingIds.has(todo.id)).toBe(false);
          }

          const profile: MessagingCapabilityProfile = {
            ...PERMISSIVE_CAPABILITY_PROFILE,
            actions: {
              ...PERMISSIVE_CAPABILITY_PROFILE.actions!,
              maxActions,
              maxLabelLength,
            },
          };

          if (actionable.length === 0) {
            const text = buildTodoStartingText({
              startedTitle: starting[0]!.title,
              otherStartingTitles: starting.slice(1).map((entry) => entry.title),
            });
            const intent = buildTodoStartingIntent({
              id: "todo-starting:1",
              binding: {
                ...makeBinding(),
                todoSurface: { channel: "telegram", id: "msg-1" },
                pinnedTodoSurface: { channel: "telegram", id: "msg-1" },
              },
              createdAt: 2_000,
              text,
              mode: "update",
            });
            expect(intent.text).toContain(`Starting thread: ${starting[0]!.title}`);
            expect(intent.actions ?? []).toEqual([]);
            expect(intent.delivery?.replaceMarkup).toBe(true);
            return;
          }

          const selected = actionable[0]!;
          const selectedLaunch = launches.get(selected.id);
          const intent = buildTodoNavigatorIntent({
            id: "todo-nav:launch",
            binding: makeBinding(),
            todo: selected,
            index: 0,
            total: actionable.length,
            launchState: selectedLaunch,
            startingLaunches: starting,
            capabilityProfile: profile,
            createdAt: 2_000,
          });
          const actions = intent.actions ?? [];
          expect(actions.length).toBeLessThanOrEqual(maxActions);
          for (const action of actions) {
            expect(action.label.length).toBeLessThanOrEqual(maxLabelLength);
          }
          if (selectedLaunch?.status === "unknown") {
            expect(actions.some((action) => action.id === "todo:dispatch:start_thread")).toBe(false);
            expect(actions[0]?.id).toBe("todo:reconcile:start_thread");
          } else if (selectedLaunch?.status === "failed") {
            expect(actions[0]?.id).toBe("todo:dispatch:start_thread");
            expect(actions[0]?.label).toBe("Retry start");
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

// A blocked start must retain a useful first action even on a one-button provider.
it("keeps blocker inspection ahead of configuration at every action budget", () => {
  for (const maxActions of [1, 2, 5, 10, 20]) {
    const todo = makeTodo("blocked", { type: "start_thread", prompt: "Work" });
    todo.items = [{ id: "ready", text: "Clone the repository", checked: false, prerequisite: true }];
    const intent = buildTodoNavigatorIntent({
      id: "blocked", binding: makeBinding(), todo, index: 1, total: 3, createdAt: 1,
      capabilityProfile: { ...PERMISSIVE_CAPABILITY_PROFILE,
        actions: { ...PERMISSIVE_CAPABILITY_PROFILE.actions!, maxActions } },
    });
    expect(intent.actions?.[0]?.id).toBe("todo:blockers");
    expect(intent.actions?.some((a) => a.id === "todo:dispatch:start_thread")).toBe(false);
    expect(intent.text).toContain("Start Thread is blocked");
    todo.items[0]!.checked = true;
    const ready = buildTodoNavigatorIntent({
      id: "ready", binding: makeBinding(), todo, index: 1, total: 3, createdAt: 2,
      capabilityProfile: { ...PERMISSIVE_CAPABILITY_PROFILE,
        actions: { ...PERMISSIVE_CAPABILITY_PROFILE.actions!, maxActions } },
    });
    expect(ready.actions?.[0]?.id).toBe("todo:dispatch:start_thread");
  }
});
