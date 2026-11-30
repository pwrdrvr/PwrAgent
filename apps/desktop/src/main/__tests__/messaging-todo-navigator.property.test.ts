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
  createEmptyTodoNavigatorState,
  reconcileTodoNavigatorSelection,
  resolveTodoCallbackTarget,
  stepTodoNavigator,
  updateTodoNavigatorDraft,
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
});
