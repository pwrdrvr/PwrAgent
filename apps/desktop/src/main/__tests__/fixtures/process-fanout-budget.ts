import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import type processFanoutBudgetsJson from "./process-fanout-budgets.json";

/**
 * Checked-in process-launch and fanout budgets, asserted per scenario.
 *
 * Mirrors `sqlite-write-budget.ts`: deterministic integer counters (Git child
 * process spawns, forge API requests, IPC/Federation event fanout, peak
 * concurrency) are recorded in a single-line JSON entry per scenario.
 *
 * Deviation fails in BOTH directions so regressions fail immediately and
 * improvements prompt a deliberate budget update. Run with
 * `UPDATE_PROCESS_FANOUT_BUDGETS=1` to record intentional changes as a single
 * reviewable diff line in `process-fanout-budgets.json`.
 */
const BUDGETS_PATH = path.join(import.meta.dirname, "process-fanout-budgets.json");

export type ProcessFanoutCounts = Record<string, number>;

type ProcessFanoutBudgetsSchema = typeof processFanoutBudgetsJson;
export type ProcessFanoutScenario = keyof ProcessFanoutBudgetsSchema;

type BudgetEntry = {
  counts: ProcessFanoutCounts;
  note: string;
};

type BudgetFile = Record<string, BudgetEntry>;

function validatedBudgetCounts<T extends ProcessFanoutCounts>(
  scenario: string,
  counts: T,
): Readonly<T> {
  return new Proxy(counts, {
    get(target, property, receiver) {
      if (typeof property === "symbol" || property in Object.prototype) {
        return Reflect.get(target, property, receiver);
      }
      if (!Object.hasOwn(target, property)) {
        throw new Error(
          `Unknown process/fanout budget counter "${property}" in scenario "${scenario}". `
            + `Available keys: ${Object.keys(target).sort().join(", ") || "(none)"}.`,
        );
      }
      const value = target[property];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(
          `Invalid process/fanout budget counter "${property}" in scenario "${scenario}": expected a finite number, got ${String(value)}.`,
        );
      }
      return value;
    },
  });
}

export function readProcessFanoutBudget<S extends ProcessFanoutScenario>(
  scenario: S,
): Readonly<ProcessFanoutBudgetsSchema[S]["counts"]>;
export function readProcessFanoutBudget(
  scenario: string,
  budgetFile: string,
): Readonly<ProcessFanoutCounts>;
export function readProcessFanoutBudget(
  scenario: string,
  budgetFile?: string,
): Readonly<ProcessFanoutCounts> {
  const budgetPath = budgetFile
    ? path.join(import.meta.dirname, budgetFile)
    : BUDGETS_PATH;
  const { budgets } = readBudgets(budgetPath);
  const entry = budgets[scenario];
  if (!entry) {
    throw new Error(
      `No process/fanout budget recorded for "${scenario}".\n`
        + "Record it with UPDATE_PROCESS_FANOUT_BUDGETS=1 and commit the result.",
    );
  }
  return validatedBudgetCounts(scenario, entry.counts);
}

export function expectProcessFanoutBudget(params: {
  scenario: string;
  note: string;
  counts: ProcessFanoutCounts;
  budgetFile?: string;
}): void {
  const budgetPath = params.budgetFile
    ? path.join(import.meta.dirname, params.budgetFile)
    : BUDGETS_PATH;
  const sortedCounts = sortCounts(params.counts);
  const measured: BudgetEntry = {
    counts: sortedCounts,
    note: params.note,
  };

  if (process.env.UPDATE_PROCESS_FANOUT_BUDGETS === "1") {
    withBudgetFileLock(budgetPath, () => {
      const { budgets, source } = readBudgets(budgetPath);
      const next = recordBudget(source, budgets, params.scenario, measured);
      writeFileAtomically(budgetPath, next);
    });
    return;
  }

  const { budgets } = readBudgets(budgetPath);

  const budget = budgets[params.scenario];
  if (!budget) {
    throw new Error(
      `No process/fanout budget recorded for "${params.scenario}".\n`
        + `Measured ${describeCounts(sortedCounts)}.\n`
        + "Record it with UPDATE_PROCESS_FANOUT_BUDGETS=1 and commit the result.",
    );
  }

  expect(
    sortedCounts,
    `process/fanout budget "${params.scenario}" changed.\n`
      + `  budget:   ${describeCounts(budget.counts)}\n`
      + `  measured: ${describeCounts(sortedCounts)}\n`
      + "If this is intended, re-record with UPDATE_PROCESS_FANOUT_BUDGETS=1 and\n"
      + "explain the change in the commit message. If it is not, you have added\n"
      + "process spawns or fanout to a measured topology.",
  ).toEqual(budget.counts);
}

/**
 * Verifies asymptotic scaling between a small (e.g. 10x) and large (e.g. 100x)
 * synthetic topology so O(N^2) regressions fail loudly with an explicit growth
 * factor even before inspecting individual scenario budgets.
 */
export function expectSubquadraticScaling(params: {
  name: string;
  smallN: number;
  largeN: number;
  smallCount: number;
  largeCount: number;
  maxRatio: number;
}): void {
  if (params.smallCount === 0) {
    expect(
      params.largeCount,
      `${params.name}: expected O(1)=0 work at N=${params.largeN} (was 0 at N=${params.smallN}), got ${params.largeCount}`,
    ).toBe(0);
    return;
  }
  const ratio = params.largeCount / params.smallCount;
  expect(
    ratio,
    `${params.name}: work grew ${ratio.toFixed(2)}x from N=${params.smallN} (${params.smallCount}) `
      + `to N=${params.largeN} (${params.largeCount}), exceeding maxRatio=${params.maxRatio}x`,
  ).toBeLessThanOrEqual(params.maxRatio);
}

function sortCounts(counts: ProcessFanoutCounts): ProcessFanoutCounts {
  return Object.fromEntries(
    Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function describeCounts(counts: ProcessFanoutCounts): string {
  return Object.entries(counts)
    .map(([key, value]) => `${key}=${value}`)
    .join(", ");
}

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms: number): void {
  Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, ms);
}

function withBudgetFileLock<T>(budgetPath: string, fn: () => T): T {
  const lockPath = `${budgetPath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = openSync(lockPath, "wx");
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      try {
        const stats = statSync(lockPath);
        if (Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock was released between openSync and statSync/unlinkSync; retry.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for process-fanout budget lock at ${lockPath}`, { cause: error });
      }
      sleepMs(5);
    }
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockPath);
    } catch {
      // Best-effort cleanup on lock release.
    }
  }
}

function writeFileAtomically(targetPath: string, content: string): void {
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failures if tmpPath was already moved or never created.
    }
    throw error;
  }
}

function readBudgets(budgetPath = BUDGETS_PATH): { budgets: BudgetFile; source: string } {
  let source: string;
  try {
    source = readFileSync(budgetPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { budgets: {}, source: "{}\n" };
    }
    throw error;
  }
  return { budgets: JSON.parse(source) as BudgetFile, source };
}

function recordBudget(
  source: string,
  budgets: BudgetFile,
  scenario: string,
  measured: BudgetEntry,
): string {
  const countsJson = JSON.stringify(measured.counts);
  const entry = `${JSON.stringify(scenario)}: {"counts": ${countsJson}, "note": ${JSON.stringify(measured.note)}}`;
  let depth = 0;
  let key: string | undefined;
  let start = 0;
  for (const token of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token[0] === "{") {
      depth += 1;
    } else if (token[0] === "}") {
      depth -= 1;
      if (depth === 1 && key === scenario) {
        return source.slice(0, start) + entry + source.slice(token.index + 1);
      }
    } else if (depth === 1) {
      key = JSON.parse(token[0]) as string;
      start = token.index;
    }
  }

  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const opening = source.indexOf("{") + 1;
  const suffix = source.slice(opening);
  return source.slice(0, opening) + newline + "  " + entry
    + (Object.keys(budgets).length ? "," : "")
    + (suffix.startsWith(newline) ? "" : newline) + suffix;
}
