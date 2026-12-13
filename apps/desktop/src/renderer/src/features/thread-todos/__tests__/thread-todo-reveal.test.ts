import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  consumeThreadTodoReveal,
  isThreadTodoRevealPending,
  resolveThreadTodoRevealTarget,
} from "../thread-todo-reveal";

describe("consumeThreadTodoReveal", () => {
  it("acts once per click, and only for the click's thread", () => {
    const request = { threadKey: "codex:a" };
    expect(consumeThreadTodoReveal(undefined, "codex:a")).toBe(false);
    expect(consumeThreadTodoReveal(request, "codex:b")).toBe(false);
    expect(consumeThreadTodoReveal(request, "codex:a")).toBe(true);
    // The rail panel mounting after the stack took it does not act again.
    expect(consumeThreadTodoReveal(request, "codex:a")).toBe(false);
    expect(consumeThreadTodoReveal({ threadKey: "codex:a" }, "codex:a")).toBe(true);
  });

  it("isolates targeted requests to their intended surface without mutating pending checks", () => {
    const stackRequest = { threadKey: "codex:a", target: "stack" as const };
    expect(isThreadTodoRevealPending(stackRequest, "rail")).toBe(false);
    expect(isThreadTodoRevealPending(stackRequest, "rail", "codex:a")).toBe(false);
    expect(isThreadTodoRevealPending(stackRequest, "stack", "codex:a")).toBe(true);
    expect(consumeThreadTodoReveal(stackRequest, "codex:a", "rail")).toBe(false);
    expect(isThreadTodoRevealPending(stackRequest, "stack", "codex:a")).toBe(true);
    expect(consumeThreadTodoReveal(stackRequest, "codex:a", "stack")).toBe(true);
    expect(isThreadTodoRevealPending(stackRequest, "stack", "codex:a")).toBe(false);

    const railRequest = { threadKey: "codex:a", target: "rail" as const };
    expect(isThreadTodoRevealPending(railRequest, "stack")).toBe(false);
    expect(isThreadTodoRevealPending(railRequest, "rail", "codex:b")).toBe(false);
    expect(isThreadTodoRevealPending(railRequest, "rail")).toBe(true);
    expect(isThreadTodoRevealPending(railRequest, "rail", "codex:a")).toBe(true);
    expect(consumeThreadTodoReveal(railRequest, "codex:a", "stack")).toBe(false);
    expect(consumeThreadTodoReveal(railRequest, "codex:a", "rail")).toBe(true);
    expect(isThreadTodoRevealPending(railRequest, "rail", "codex:a")).toBe(false);
  });
});

describe("resolveThreadTodoRevealTarget", () => {
  it("opens the rail panel for a thread whose only open items are async questions", () => {
    // Regression: PWR-544 had 3 open async questions and 0 to-do cards with
    // the context rail collapsed; clicking the 3 chip did nothing.
    expect(resolveThreadTodoRevealTarget({
      contextRailPinned: false,
      activeContextTab: "details",
      waitCount: 3,
      activeTodoCount: 0,
    })).toBe("rail");
  });

  it("opens the rail panel when waits exist alongside to-do cards so both are visible", () => {
    expect(resolveThreadTodoRevealTarget({
      contextRailPinned: false,
      activeContextTab: "details",
      waitCount: 1,
      activeTodoCount: 2,
    })).toBe("rail");
  });

  it("keeps the corner stack when only active to-do cards are open and the rail is not on To-dos", () => {
    expect(resolveThreadTodoRevealTarget({
      contextRailPinned: false,
      activeContextTab: "details",
      waitCount: 0,
      activeTodoCount: 2,
    })).toBe("stack");
  });

  it("routes to a surface that renders every counted wait and active to-do across all rail states", () => {
    // Property: the corner stack renders only active to-do cards, never waits.
    // Every reveal must land on a surface that can display all counted items,
    // while keeping the stack only when waits === 0, activeTodoCount > 0, and
    // the rail is not already showing To-dos.
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom("todos", "details", "prs", "waiting", "pricing", "research"),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        (contextRailPinned, activeContextTab, waitCount, activeTodoCount) => {
          const target = resolveThreadTodoRevealTarget({
            contextRailPinned,
            activeContextTab,
            waitCount,
            activeTodoCount,
          });
          const railAlreadyOnTodos = contextRailPinned && activeContextTab === "todos";
          if (railAlreadyOnTodos || waitCount > 0 || activeTodoCount === 0) {
            expect(target).toBe("rail");
          } else {
            expect(target).toBe("stack");
          }
          // Every counted item must be representable on the chosen surface.
          if (target === "stack") {
            expect(waitCount).toBe(0);
            expect(activeTodoCount).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
