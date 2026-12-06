import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { OperatorFocusFactoryMode, OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import { partitionWalkthroughQueues } from "@pwragent/shared/factory-walkthrough";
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
  | { kind: "uiTogglePolicy"; show: boolean }
  | {
      kind: "compound";
      projectKey?: string;
      mode?: OperatorFocusFactoryMode;
      todoId?: string;
      prNumber?: number;
      advance?: "next" | "previous";
    }
  | { kind: "switchProject"; projectKey: string; mode?: OperatorFocusFactoryMode; prNumber?: number };

const uiStepArb: fc.Arbitrary<UiStep> = fc.oneof(
  fc.record({
    kind: fc.constant("mode" as const),
    mode: fc.constantFrom("board", "prepare", "todos", "walkthrough", "policy", "brief") as fc.Arbitrary<OperatorFocusFactoryMode>,
  }),
  fc.record({ kind: fc.constant("focusPr" as const), prNumber: fc.constantFrom(1, 2, 99) }),
  fc.record({ kind: fc.constant("focusTodo" as const), todoId: fc.constantFrom("todo-1", "todo-2") }),
  fc.record({ kind: fc.constant("advance" as const), direction: fc.constantFrom("next", "previous") }),
  fc.record({ kind: fc.constant("uiTogglePolicy" as const), show: fc.boolean() }),
  fc.record({
    kind: fc.constant("compound" as const),
    projectKey: fc.option(fc.constantFrom(PROJECT_A.key, PROJECT_B.key), { nil: undefined }),
    mode: fc.option(
      fc.constantFrom("board", "prepare", "todos", "walkthrough", "policy", "brief") as fc.Arbitrary<OperatorFocusFactoryMode>,
      { nil: undefined },
    ),
    todoId: fc.option(fc.constantFrom("todo-1", "todo-2"), { nil: undefined }),
    prNumber: fc.option(fc.constantFrom(1, 2, 99), { nil: undefined }),
    advance: fc.option(fc.constantFrom("next" as const, "previous" as const), { nil: undefined }),
  }),
  fc.record({
    kind: fc.constant("switchProject" as const),
    projectKey: fc.constantFrom(PROJECT_A.key, PROJECT_B.key),
    mode: fc.option(
      fc.constantFrom("board", "prepare", "todos", "walkthrough", "policy", "brief") as fc.Arbitrary<OperatorFocusFactoryMode>,
      { nil: undefined },
    ),
    prNumber: fc.option(fc.constantFrom(1, 7), { nil: undefined }),
  }),
);

async function replayUiCommands(initialPrCount: number, steps: UiStep[]): Promise<Array<OperatorFocusSnapshot | undefined>> {
  const initialRows = Array.from({ length: initialPrCount }, (_, i) => makeRow(i + 1));
  let project = PROJECT_A;
  let showPolicy = false;
  let task: "prepare" | "decisions" | "brief" | undefined;
  let walkthroughQueue: "needs_you" | undefined;
  let selectedKey: string | undefined;
  let selectedTodoId: string | undefined;
  const passedKeys = new Set<string>();
  let publishedSnapshots: OperatorFocusSnapshot[] = [];
  const stepSnapshots: Array<OperatorFocusSnapshot | undefined> = [];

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
    if (step.kind === "uiTogglePolicy") {
      // Models clicking the Factory titlebar Policy pill, which toggles showPolicy
      // without clearing walkthroughQueue (FactoryWindow.tsx lines 273-282).
      showPolicy = step.show;
      stepSnapshots.push(undefined);
      continue;
    }

    const mode = currentMode();
    const rows = currentRows();
    const wtRows = remainingWalkthroughRows();
    const queueRows = mode === "walkthrough" && walkthroughQueue ? wtRows : rows;
    const selectedRow = rows.find((r) => r.key === selectedKey);
    const selectedWalkthroughRow = selectedRow && queueRows.some((r) => r.key === selectedRow.key)
      ? selectedRow
      : undefined;
    const focusedRow = mode === "walkthrough"
      ? (selectedWalkthroughRow ?? wtRows[0])
      : mode === "board"
        ? selectedRow
        : undefined;

    const beforeState = {
      projectKey: project.key,
      showPolicy,
      task,
      walkthroughQueue,
      selectedKey,
      selectedTodoId,
      passedKeys: [...passedKeys].sort(),
    };

    const ctx: FactoryUiCommandContext = {
      projectOptions: [PROJECT_A, PROJECT_B],
      projectKey: project.key,
      currentRepositorySlug: project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined,
      currentMode: mode,
      rows,
      queueRows,
      selectedRow,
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
      selectProject: (next) => {
        project = next;
        selectedKey = undefined;
        selectedTodoId = undefined;
        walkthroughQueue = undefined;
        passedKeys.clear();
        task = undefined;
        showPolicy = false;
      },
      select: (row) => { selectedKey = row.key; },
      clearSelection: () => { selectedKey = undefined; },
      setTask: (next) => { task = next; },
      setWalkthroughQueue: (next) => { walkthroughQueue = next as "needs_you" | undefined; },
      setSelectedTodoId: (next) => { selectedTodoId = next; },
      markPassed: (key) => { passedKeys.add(key); },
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
            : step.kind === "compound"
              ? {
                  ...(step.projectKey !== undefined ? { projectKey: step.projectKey } : {}),
                  ...(step.mode !== undefined ? { mode: step.mode } : {}),
                  ...(step.todoId !== undefined ? { todoId: step.todoId } : {}),
                  ...(step.prNumber !== undefined ? { prNumber: step.prNumber } : {}),
                  ...(step.advance !== undefined ? { advance: step.advance } : {}),
                }
              : {
                  projectKey: step.projectKey,
                  ...(step.mode !== undefined ? { mode: step.mode } : {}),
                  ...(step.prNumber !== undefined ? { prNumber: step.prNumber } : {}),
                };

    const previousProjectKey = project.key;
    publishedSnapshots = [];
    const result = await runFactoryUiCommand({ requestId: `req-${index}`, kind: "focus_item", args }, ctx);

    if (!result.response.ok) {
      // Invariant 7: Failed commands must be atomic — zero UI mutations and no focus publish.
      expect(publishedSnapshots).toEqual([]);
      expect({
        projectKey: project.key,
        showPolicy,
        task,
        walkthroughQueue,
        selectedKey,
        selectedTodoId,
        passedKeys: [...passedKeys].sort(),
      }).toEqual(beforeState);
      stepSnapshots.push(undefined);
      continue;
    }
    const focus = result.response.data.focus;
    stepSnapshots.push(focus);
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
    // Successful receipts must describe the post-command drawer, including project ownership.
    const didSwitchProject = project.key !== previousProjectKey;
    const postMode = currentMode();
    const postRows = didSwitchProject ? [] : currentRows();
    const postWtRows = didSwitchProject ? [] : remainingWalkthroughRows();
    const postQueueRows = postMode === "walkthrough" && walkthroughQueue ? postWtRows : postRows;
    const postSelectedRow = postRows.find((r) => r.key === selectedKey);
    const postSelectedWalkthroughRow = postSelectedRow && postQueueRows.some((r) => r.key === postSelectedRow.key)
      ? postSelectedRow
      : undefined;
    const postFocusedRow = postMode === "walkthrough"
      ? (postSelectedWalkthroughRow ?? postWtRows[0])
      : postMode === "board"
        ? postSelectedRow
        : undefined;
    const postRepo = project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;
    const expectedPostFocus = buildFactoryFocusSnapshot({
      projectKey: project.key,
      repository: postRepo,
      mode: postMode,
      focusedRow: postFocusedRow,
      focusedTodoId: postMode === "todos" ? selectedTodoId : undefined,
      queueRows: postQueueRows,
    });
    expect(focus).toEqual(expectedPostFocus);
  }
  return stepSnapshots;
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
    const snapshots = await replayUiCommands(2, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "focusPr", prNumber: 1 },
      { kind: "advance", direction: "next" },
      { kind: "switchProject", projectKey: PROJECT_A.key },
    ]);
    expect(snapshots[2]?.factory?.focusedPr?.number).toBe(2);
    expect(snapshots[2]?.factory?.queuePrNumbers).toEqual([2]);
    expect(snapshots[3]?.factory?.focusedPr?.number).toBe(2);
    expect(snapshots[3]?.factory?.queuePrNumbers).toEqual([2]);
  });

  it("pinned: switching from walkthrough to board with no selected row clears focusedPr and restores board queuePrNumbers", async () => {
    const snapshots = await replayUiCommands(2, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "next" },
      { kind: "mode", mode: "board" },
    ]);
    expect(snapshots[1]?.factory?.focusedPr?.number).toBe(2);
    expect(snapshots[1]?.factory?.queuePrNumbers).toEqual([2]);
    expect(snapshots[2]?.factory?.mode).toBe("board");
    expect(snapshots[2]?.factory?.focusedPr).toBeUndefined();
    expect(snapshots[2]?.factory?.queuePrNumbers).toEqual([1, 2]);
  });

  it("pinned: switching project and entering walkthrough in one command starts an empty walkthrough queue on the new project", async () => {
    const snapshots = await replayUiCommands(2, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "switchProject", projectKey: PROJECT_B.key, mode: "walkthrough" },
    ]);
    expect(snapshots[1]?.factory?.projectKey).toBe(PROJECT_B.key);
    expect(snapshots[1]?.factory?.mode).toBe("walkthrough");
    expect(snapshots[1]?.factory?.focusedPr).toBeUndefined();
    expect(snapshots[1]?.factory?.queuePrNumbers).toBeUndefined();
  });

  it("pinned: switching project into walkthrough resets walkthroughQueue to needs_you instead of reusing the previous project's queue", async () => {
    const setWalkthroughQueue = vi.fn();
    const result = await runFactoryUiCommand(
      { requestId: "req-switch-wt", kind: "focus_item", args: { projectKey: PROJECT_B.key, mode: "walkthrough" } },
      {
        projectOptions: [PROJECT_A, PROJECT_B],
        projectKey: PROJECT_A.key,
        currentRepositorySlug: "northwind-labs/Aster",
        currentMode: "walkthrough",
        rows: [makeRow(1)],
        queueRows: [makeRow(1)],
        selectedRow: undefined,
        focusedRow: makeRow(1),
        walkthroughQueue: "ready_to_merge",
        walkthroughPartition: {
          queues: {
            needs_you: [],
            ready_to_merge: [{ row: makeRow(1), candidate: {} as never }],
            snoozed: [],
            agents_working: [],
            waiting: [],
            intake: [],
          },
          counts: {
            needs_you: 0,
            ready_to_merge: 1,
            snoozed: 0,
            agents_working: 0,
            waiting: 0,
            intake: 0,
          },
        } as never,
        selectProject: vi.fn(),
        select: vi.fn(),
        clearSelection: vi.fn(),
        setTask: vi.fn(),
        setWalkthroughQueue,
        setSelectedTodoId: vi.fn(),
        markPassed: vi.fn(),
        onTogglePolicy: vi.fn(),
        onFactoryFocusChange: vi.fn(),
        publishOperatorFocus: vi.fn(async () => {}),
      },
    );
    expect(result.response.ok).toBe(true);
    expect(setWalkthroughQueue).toHaveBeenCalledWith("needs_you");
    if (result.response.ok) {
      expect(result.response.data.focus.factory?.projectKey).toBe(PROJECT_B.key);
      expect(result.response.data.focus.factory?.mode).toBe("walkthrough");
      expect(result.response.data.focus.factory?.focusedPr).toBeUndefined();
      expect(result.response.data.focus.factory?.queuePrNumbers).toBeUndefined();
    }
  });

  it("pinned: advancing from policy opened over walkthrough clears walkthroughQueue instead of snapping back to walkthrough", async () => {
    const snapshots = await replayUiCommands(1, [
      { kind: "mode", mode: "walkthrough" },
      { kind: "advance", direction: "next" },
      { kind: "uiTogglePolicy", show: true },
      { kind: "advance", direction: "next" },
    ]);
    expect(snapshots[3]?.factory?.mode).toBe("board");
    expect(snapshots[3]?.factory?.focusedPr?.number).toBe(1);
    expect(snapshots[3]?.factory?.queuePrNumbers).toEqual([1]);
  });

  it("pinned: failed compound commands leave UI state untouched instead of partially mutating mode or project", async () => {
    await replayUiCommands(1, [
      { kind: "focusPr", prNumber: 1 },
      { kind: "compound", mode: "walkthrough", prNumber: 99 },
      { kind: "compound", projectKey: PROJECT_B.key, advance: "next" },
      { kind: "compound", todoId: "todo-1", prNumber: 99 },
    ]);
  });

  it("refuses to publish a PR absent from the requested project", async () => {
    const [snapshot] = await replayUiCommands(2, [
      { kind: "switchProject", projectKey: PROJECT_B.key, prNumber: 7 },
    ]);
    expect(snapshot).toBeUndefined();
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
        async (initialPrCount, steps) => {
          await replayUiCommands(initialPrCount, steps);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 60) },
    );
  });
});

function queueCommands(numbers: readonly number[], visit = () => {}) {
  // Each project can have its own PR with the same number.
  const projects = numbers.map((_, index) => ({ ...PROJECT_A, key: String(index), origin: { owner: "team", repository: String(index) } }));
  const rows = numbers.map((number, index) => {
    const row = makeRow(number);
    row.key = `github:${index}:${number}`;
    const pr = { ...row.pr!, url: `https://github.com/team/${index}/pull/${number}` };
    Object.defineProperty(pr, "number", { get: () => { visit(); return number; } });
    return { ...row, pr };
  });
  const owners = new Map(rows.map((row, i) => [row.key, { projectKey: String(i), repositorySlug: `team/${i}` }]));
  const ctx: FactoryUiCommandContext = {
    currentMode: "queue", projectKey: "0", projectOptions: projects, rows, queueRows: rows,
    ownerForRow: (row) => owners.get(row.key), focusedRow: rows[0],
    walkthroughPartition: partitionWalkthroughQueues([], { now: 0 }),
    selectProject: vi.fn(), select: (row) => { ctx.focusedRow = row; }, clearSelection: vi.fn(),
    setTask: vi.fn(), setWalkthroughQueue: vi.fn(), setSelectedTodoId: vi.fn(), markPassed: vi.fn(),
    onTogglePolicy: vi.fn(), onFactoryFocusChange: vi.fn(),
  };
  return { ctx, rows, call: (args: Parameters<typeof runFactoryUiCommand>[0]["args"]) =>
    runFactoryUiCommand({ kind: "focus_item", requestId: "queue", args }, ctx) };
}

async function checkQueueSteps(numbers: number[], directions: Array<"next" | "previous">) {
  const { rows, ctx, call } = queueCommands(numbers);
  let index = 0;
  for (const advance of directions) {
    index = (index + (advance === "next" ? 1 : -1) + rows.length) % rows.length;
    const { response } = await call({ advance });
    expect(ctx.focusedRow?.key).toBe(rows[index]!.key);
    expect(response.ok && response.data.focus.factory?.projectKey).toBe(String(index));
  }
}

it("advances past the second repository with the same PR number", async () => {
  await checkQueueSteps([42, 42], ["next", "next"]);
});

it("matches the drawer position through forward and backward steps across repositories", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 12 }),
    fc.array(fc.constantFrom("next" as const, "previous" as const), { minLength: 1, maxLength: 20 }),
    checkQueueSteps), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("requires a repository for an ambiguous PR number and selects the qualified row", async () => {
  const { call, ctx, rows } = queueCommands([42, 42]);
  const ambiguous = await call({ prNumber: 42 });
  expect(ambiguous.response).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  expect(ctx.onFactoryFocusChange).not.toHaveBeenCalled();
  const qualified = await call({ repository: "team/1", prNumber: 42 });
  expect(qualified.response).toMatchObject({ ok: true, data: { focus: { factory: { repository: "team/1", focusedPr: { url: rows[1]!.pr.url } } } } });
  expect(ctx.focusedRow?.key).toBe(rows[1]!.key);
});

it("requires an unambiguous project when two owners have the same repository name", async () => {
  const { ctx, call } = queueCommands([42, 42]);
  ctx.projectOptions = ctx.projectOptions.map((project) => ({
    ...project, origin: { owner: project.key, repository: "shared" },
  }));
  expect((await call({ repository: "shared", prNumber: 42 })).response).toMatchObject({
    ok: false, error: { code: "invalid_arguments" },
  });
  expect((await call({ projectKey: "0", repository: "1/shared", prNumber: 42 })).response.ok).toBe(false);
  expect(ctx.onFactoryFocusChange).not.toHaveBeenCalled();
  expect((await call({ repository: "1/shared", prNumber: 42 })).response.ok).toBe(true);
  expect(ctx.focusedRow?.key).toBe(ctx.rows[1]?.key);
});

it("keeps row visits linear over a full traversal of an unchanged queue", async () => {
  const size = 24;
  let visits = 0;
  const { call } = queueCommands(Array.from({ length: size }, (_, i) => i + 1), () => { visits++; });
  for (let step = 0; step < size; step++) await call({ advance: "next" });
  expect(visits).toBeLessThanOrEqual(size * 8);
});

it("reindexes navigation and the published numbers when a queue refresh replaces its rows", async () => {
  const { ctx, rows, call } = queueCommands([10, 20, 30]);
  await call({ advance: "next" });
  const refreshed = [rows[1]!, rows[0]!];
  ctx.rows = refreshed;
  ctx.queueRows = refreshed;
  const { response } = await call({ advance: "next" });
  expect(response).toMatchObject({ ok: true, data: { focus: { factory: {
    projectKey: "0", focusedPr: { number: 10 }, queuePrNumbers: [20, 10],
  } } } });
});
