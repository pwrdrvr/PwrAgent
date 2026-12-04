import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { OperatorFocusFactoryMode, OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "../factory-board";
import {
  buildFactoryFocusSnapshot,
  runFactoryUiCommand,
  type FactoryUiCommandContext,
} from "../factory-voice-focus";

const PROJECT_A: FactoryProjectOption = {
  key: "directory:/example/aster",
  label: "Aster",
  path: "/example/aster",
  origin: { owner: "northwind-labs", repository: "Aster" },
};

const PROJECT_B: FactoryProjectOption = {
  key: "directory:/example/beacon",
  label: "Beacon",
  path: "/example/beacon",
  origin: { owner: "northwind-labs", repository: "Beacon" },
};

function makeRow(num: number): FactoryRow {
  return {
    key: `pr:${num}`,
    title: `PR #${num}`,
    lane: "needs_you",
    pr: {
      number: num,
      title: `PR #${num}`,
      url: `https://github.com/northwind-labs/Aster/pull/${num}`,
      lifecycle: "open",
      draft: false,
      firstParty: true,
      revision: { headOid: String(num).repeat(40).slice(0, 40), baseOid: "0".repeat(40) },
    },
  } as unknown as FactoryRow;
}

type UiStep =
  | { kind: "mode"; mode: OperatorFocusFactoryMode }
  | { kind: "focusPr"; prNumber: number }
  | { kind: "focusTodo"; todoId: string }
  | { kind: "advance"; direction: "next" | "previous" }
  | { kind: "switchProject"; projectKey: string; prNumber?: number };

const uiStepArb: fc.Arbitrary<UiStep> = fc.oneof(
  fc.record({
    kind: fc.constant("mode" as const),
    mode: fc.constantFrom("board", "prepare", "todos", "walkthrough", "policy", "brief") as fc.Arbitrary<OperatorFocusFactoryMode>,
  }),
  fc.record({ kind: fc.constant("focusPr" as const), prNumber: fc.constantFrom(1, 2) }),
  fc.record({ kind: fc.constant("focusTodo" as const), todoId: fc.constantFrom("todo-1", "todo-2") }),
  fc.record({ kind: fc.constant("advance" as const), direction: fc.constantFrom("next", "previous") }),
  fc.record({
    kind: fc.constant("switchProject" as const),
    projectKey: fc.constantFrom(PROJECT_A.key, PROJECT_B.key),
    prNumber: fc.option(fc.constantFrom(1, 7), { nil: undefined }),
  }),
);

async function replayUiCommands(initialPrCount: number, steps: UiStep[]): Promise<void> {
  const initialRows = Array.from({ length: initialPrCount }, (_, i) => makeRow(i + 1));
  let project = PROJECT_A;
  let showPolicy = false;
  let task: "prepare" | "decisions" | "brief" | undefined;
  let walkthroughQueue: "needs_you" | undefined;
  let selectedKey: string | undefined;
  let selectedTodoId: string | undefined;
  const passedKeys = new Set<string>();
  let publishedSnapshots: OperatorFocusSnapshot[] = [];
  const selections: Array<{ key: string; number?: number; repositoryId?: string } | undefined> = [];

  function currentRows(): FactoryRow[] {
    return project.key === PROJECT_A.key ? initialRows : [];
  }

  function remainingWalkthroughRows(): FactoryRow[] {
    return currentRows().filter((row) => !passedKeys.has(row.key));
  }

  function currentMode(): OperatorFocusFactoryMode {
    if (showPolicy) return "policy";
    if (walkthroughQueue) return "walkthrough";
    if (task === "prepare") return "prepare";
    if (task === "decisions") return "todos";
    if (task === "brief") return "brief";
    return "board";
  }

  for (const [index, step] of steps.entries()) {
    const mode = currentMode();
    const rows = currentRows();
    const wtRows = remainingWalkthroughRows();
    const queueRows = walkthroughQueue ? wtRows : rows;
    const selectedRow = rows.find((r) => r.key === selectedKey);
    const focusedRow = (mode === "board" || mode === "walkthrough")
      ? (selectedRow ?? (walkthroughQueue ? wtRows[0] : undefined))
      : undefined;

    const ctx: FactoryUiCommandContext = {
      projectOptions: [PROJECT_A, PROJECT_B],
      projectKey: project.key,
      currentRepositorySlug: project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined,
      currentMode: mode,
      rows,
      queueRows,
      focusedRow,
      walkthroughQueue,
      walkthroughPartition: {
        queues: {
          needs_you: wtRows.map((row) => ({ row, candidate: {} as never })),
          ready_to_merge: [],
          snoozed: [],
          agents_working: [],
          waiting: [],
          intake: [],
        },
        counts: {
          needs_you: wtRows.length,
          ready_to_merge: 0,
          snoozed: 0,
          agents_working: 0,
          waiting: 0,
          intake: 0,
        },
      } as never,
      selectedTodoId,
      repositoryId: project.key === PROJECT_A.key ? "repo-a" : "repo-b",
      selectProject: (next) => {
        project = next;
        selectedKey = undefined;
        selectedTodoId = undefined;
        walkthroughQueue = undefined;
        task = undefined;
        showPolicy = false;
      },
      select: (row) => { selectedKey = row.key; },
      setSelection: (sel) => {
        selections.push(sel);
        selectedKey = sel?.key;
      },
      setTask: (next) => { task = next; },
      setWalkthroughQueue: (next) => { walkthroughQueue = next as "needs_you" | undefined; },
      setSelectedTodoId: (next) => { selectedTodoId = next; },
      markPassed: (key) => { passedKeys.add(key); },
      readPr: vi.fn(),
      onTogglePolicy: (show) => { showPolicy = show; },
      onFactoryFocusChange: () => {},
      publishOperatorFocus: async (snapshot) => { publishedSnapshots.push(snapshot); },
    };

    const args = step.kind === "mode"
      ? { mode: step.mode }
      : step.kind === "focusPr"
        ? { prNumber: step.prNumber }
        : step.kind === "focusTodo"
          ? { todoId: step.todoId }
          : step.kind === "advance"
            ? { advance: step.direction }
            : { projectKey: step.projectKey, ...(step.prNumber !== undefined ? { prNumber: step.prNumber } : {}) };

    publishedSnapshots = [];
    const result = await runFactoryUiCommand({ requestId: `req-${index}`, kind: "focus_item", args }, ctx);

    if (!result.response.ok) continue;
    const focus = result.response.data.focus;
    // Invariant 1: Every successful focus command publishes the exact snapshot before returning.
    expect(publishedSnapshots.at(-1)).toEqual(focus);
    expect(focus.view).toBe("factory");
    const factory = focus.factory!;

    // Invariant 2: Non-PR modes (policy, todos, prepare, brief) must NEVER expose a stale focusedPr!
    if (factory.mode !== "board" && factory.mode !== "walkthrough") {
      expect(factory.focusedPr).toBeUndefined();
    }
    // Invariant 3: Non-todos modes must NEVER expose a stale focusedTodoId!
    if (factory.mode !== "todos") {
      expect(factory.focusedTodoId).toBeUndefined();
    }
    // Invariant 4: In walkthrough mode, a passed row must NEVER be reported as focusedPr or remain selected!
    if (factory.mode === "walkthrough") {
      if (factory.focusedPr) {
        expect(passedKeys.has(`pr:${factory.focusedPr.number}`)).toBe(false);
      }
      if (selectedKey) {
        expect(passedKeys.has(selectedKey)).toBe(false);
      }
    }
    // Invariant 5: Switching project + focusing PR must never attach the previous project's repositoryId!
    if (step.kind === "switchProject" && step.projectKey !== PROJECT_A.key && step.prNumber !== undefined) {
      expect(selections.at(-1)?.repositoryId).not.toBe("repo-a");
    }
  }
}

describe("Factory Voice focus command MBT (paper-cut bug hunt)", () => {
  it("pinned: switching to policy or todos clears stale focusedPr from OperatorFocusSnapshot", async () => {
    await replayUiCommands(2, [
      { kind: "focusPr", prNumber: 1 },
      { kind: "mode", mode: "policy" },
      { kind: "focusPr", prNumber: 2 },
      { kind: "mode", mode: "todos" },
    ]);
  });

  it("pinned: focusing a PR after viewing a to-do clears stale focusedTodoId", async () => {
    await replayUiCommands(2, [
      { kind: "focusTodo", todoId: "todo-1" },
      { kind: "focusPr", prNumber: 1 },
    ]);
  });

  it("pinned: advancing next on a 1-item walkthrough queue does not report the just-passed PR as focusedPr", async () => {
    await replayUiCommands(1, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "next" },
    ]);
  });

  it("pinned: advancing again on an emptied walkthrough queue does not resurrect a passed PR from board rows", async () => {
    await replayUiCommands(1, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "next" },
      { kind: "advance", direction: "next" },
    ]);
  });

  it("pinned: explicitly focusing a passed PR exits walkthrough mode onto board instead of reporting a passed PR in walkthrough", async () => {
    await replayUiCommands(1, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "next" },
      { kind: "focusPr", prNumber: 1 },
    ]);
  });

  it("pinned: advancing next after selecting a walkthrough PR clears selection before a same-project command", async () => {
    await replayUiCommands(1, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "previous" },
      { kind: "advance", direction: "next" },
      { kind: "switchProject", projectKey: PROJECT_A.key },
      { kind: "mode", mode: "board" },
    ]);
  });

  it("pinned: entering walkthrough mode clears a previously selected passed PR", async () => {
    await replayUiCommands(1, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "next" },
      { kind: "focusPr", prNumber: 1 },
      { kind: "mode", mode: "walkthrough" },
      { kind: "switchProject", projectKey: PROJECT_A.key },
    ]);
  });

  it("pinned: passing a selected walkthrough PR in a multi-item queue advances cleanly to the next unpassed PR", async () => {
    await replayUiCommands(2, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "focusPr", prNumber: 1 },
      { kind: "advance", direction: "next" },
      { kind: "switchProject", projectKey: PROJECT_A.key },
    ]);
  });

  it("pinned: switching project with a PR number does not bind the old project's repositoryId", async () => {
    await replayUiCommands(2, [
      { kind: "switchProject", projectKey: PROJECT_B.key, prNumber: 7 },
    ]);
  });

  it("pinned: buildFactoryFocusSnapshot drops focusedPr in non-PR modes even if a row is passed", () => {
    const snap = buildFactoryFocusSnapshot({
      projectKey: PROJECT_A.key,
      repository: "northwind-labs/Aster",
      mode: "policy",
      focusedRow: makeRow(1),
      queueRows: [makeRow(1)],
    });
    expect(snap.factory?.focusedPr).toBeUndefined();
  });

  it("pinned: buildFactoryFocusSnapshot drops focusedPr in walkthrough mode if focusedRow is not in queueRows", () => {
    const snap = buildFactoryFocusSnapshot({
      projectKey: PROJECT_A.key,
      repository: "northwind-labs/Aster",
      mode: "walkthrough",
      focusedRow: makeRow(1),
      queueRows: [makeRow(2)],
    });
    expect(snap.factory?.focusedPr).toBeUndefined();
  });

  it("property: arbitrary Factory UI command sequences preserve focus snapshot invariants", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 3 }),
        fc.array(uiStepArb, { minLength: 1, maxLength: 12, size: "max" }),
        replayUiCommands,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });
});
