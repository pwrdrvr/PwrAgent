import fc from "fast-check";
import { expect, it, vi } from "vitest";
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
  let selected: FactoryRow | undefined = rows[0];
  const ctx: FactoryUiCommandContext = {
    currentMode: "queue", projectOptions: projects, rows, queueRows: rows,
    ownerForRow: (row) => owners.get(row.key), focusedRow: rows[0],
    navigate: vi.fn(({ project, mode, row }) => {
      if (project) ctx.projectKey = project.key;
      if (mode) ctx.currentMode = mode;
      if (row) selected = row;
      ctx.focusedRow = ctx.currentMode === "queue" || ctx.currentMode === "board" ? selected : undefined;
      return buildFactoryFocusSnapshot({
        projectKey: ctx.projectKey, mode: ctx.currentMode, focusedRow: ctx.focusedRow,
        focusedRowOwner: ctx.focusedRow && owners.get(ctx.focusedRow.key), queueRows: ctx.queueRows,
      });
    }),
    publishOperatorFocus: vi.fn(async () => {}),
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
  expect(ctx.navigate).not.toHaveBeenCalled();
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
  expect(ctx.navigate).not.toHaveBeenCalled();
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

it("follows the visible queue across legacy mode changes, repeated steps and rejected card selections", async () => {
  const commands = ["walkthrough", "todos", "queue", "backlog", "next", "previous", "card", "missingPr", "policy", "brief", "prepare", "board"] as const;
  const operations = fc.constantFrom(...commands);
  await fc.assert(fc.asyncProperty(fc.array(operations, { minLength: 1, maxLength: 30, size: "max" }), async (steps) => {
    const { ctx, call } = queueCommands([42, 42, 7]);
    let expectedMode = "queue";
    let position = 0;
    for (const step of steps) {
      if (step === "card" || step === "missingPr") {
        const original = vi.mocked(ctx.navigate).mock.calls.length;
        const args = step === "card" ? { projectKey: "1", todoId: "card" } : { prNumber: 999 };
        expect((await call(args)).response.ok).toBe(false);
        expect(ctx.navigate).toHaveBeenCalledTimes(original);
        continue;
      }
      const advancing = step === "next" || step === "previous";
      if (advancing) {
        if (expectedMode === "queue" || expectedMode === "board") {
          position = (position + (step === "next" ? 1 : 2)) % 3;
        } else {
          expectedMode = "board";
          position = step === "next" ? 0 : 2;
        }
      } else {
        expectedMode = step === "walkthrough" ? "queue" : step === "todos" ? "backlog" : step;
      }
      const { response } = await call(advancing ? { advance: step } : { mode: step });
      expect(response.ok).toBe(true);
      if (!response.ok) throw new Error(response.error.message);
      expect(response.data.focus.factory?.mode).toBe(expectedMode);
      const visible = expectedMode === "board" || expectedMode === "queue";
      expect(response.data.focus.factory?.focusedPr?.number).toBe(visible ? [42, 42, 7][position] : undefined);
      if (visible) expect(response.data.focus.factory?.projectKey).toBe(String(position));
      expect(response.data.focus.factory?.focusedTodoId).toBeUndefined();
      expect(ctx.publishOperatorFocus).toHaveBeenLastCalledWith(response.data.focus);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("refuses a receipt when the displayed drawer belongs to another project with the same PR number", async () => {
  const { ctx, call } = queueCommands([42, 42]);
  ctx.navigate = () => ({ view: "factory", factory: { mode: "queue", projectKey: "0", focusedPr: { number: 42 } } });
  expect((await call({ mode: "queue", projectKey: "1", prNumber: 42 })).response).toMatchObject({
    ok: false, error: { code: "focus_mismatch" },
  });
  expect(ctx.publishOperatorFocus).not.toHaveBeenCalled();
});
