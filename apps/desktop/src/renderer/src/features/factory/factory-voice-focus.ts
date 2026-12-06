import type {
  OperatorFocusFactory,
  OperatorFocusFactoryMode,
  OperatorFocusFactoryPr,
  OperatorFocusFactoryQueueSummary,
  OperatorFocusSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import {
  FACTORY_TODO_FOCUS_UNAVAILABLE,
  MAX_FACTORY_QUEUE_PRS,
  type FactoryAdvanceDirection,
  type FactoryUiCommand,
  type FactoryUiCommandResult,
  type FocusFactoryItemToolArgs,
  type PwrAgentFactoryErrorCode,
} from "@pwragent/shared/contracts/factory-tools";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryQueueItem } from "./factory-queue-model";
import type { FactoryRow } from "./factory-board";

const MAX_QUEUE_PR_NUMBERS = 100;

function sanitizePositivePrNumbers(numbers: readonly number[] | undefined, cap: number): number[] | undefined {
  if (!numbers || numbers.length === 0) return undefined;
  const seen = new Set<number>();
  const bounded: number[] = [];
  for (const num of numbers) {
    if (!Number.isSafeInteger(num) || num <= 0 || seen.has(num)) continue;
    seen.add(num);
    bounded.push(num);
    if (bounded.length >= cap) break;
  }
  return bounded.length > 0 ? bounded : undefined;
}

function sanitizeQueueSummary(
  summary: OperatorFocusFactoryQueueSummary | undefined,
): OperatorFocusFactoryQueueSummary | undefined {
  if (!summary) return undefined;
  const readyPrNumbers = sanitizePositivePrNumbers(summary.readyPrNumbers, MAX_FACTORY_QUEUE_PRS);
  const needsYouPrNumbers = sanitizePositivePrNumbers(summary.needsYouPrNumbers, MAX_FACTORY_QUEUE_PRS);
  return {
    readyCount: Math.max(0, Math.trunc(summary.readyCount)),
    cantUndoCount: Math.max(0, Math.trunc(summary.cantUndoCount)),
    blockedCount: Math.max(0, Math.trunc(summary.blockedCount)),
    needsReviewCount: Math.max(0, Math.trunc(summary.needsReviewCount)),
    backgroundCount: Math.max(0, Math.trunc(summary.backgroundCount)),
    ...(readyPrNumbers ? { readyPrNumbers } : {}),
    ...(needsYouPrNumbers ? { needsYouPrNumbers } : {}),
  };
}

type FactoryWindowMode = Exclude<OperatorFocusFactoryMode, "todos" | "walkthrough">;

export function factoryPrFocusFromRow(row: FactoryRow | undefined): OperatorFocusFactoryPr | undefined {
  if (!row) return undefined;
  const number = row.pr?.number ?? row.run?.prNumber;
  if (number === undefined) return undefined;
  const url = row.pr?.url ?? row.run?.prUrl;
  const headSha = row.pr?.revision?.headOid ?? row.run?.headOid;
  const baseSha = row.pr?.revision?.baseOid ?? row.run?.baseOid;
  const title = (row.pr?.title ?? row.title ?? "").slice(0, 500);
  return {
    number,
    ...(url ? { url: url.slice(0, 500) } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseSha ? { baseSha } : {}),
    ...(title ? { title } : {}),
  };
}

// Factory replaces row arrays on inventory or queue changes. Reuse their bounded
// projection while the operator moves the drawer through an unchanged queue.
const publishedNumbers = new WeakMap<readonly FactoryRow[], number[]>();
function publishedQueueNumbers(rows: readonly FactoryRow[]): number[] {
  const cached = publishedNumbers.get(rows);
  if (cached) return cached;
  const seen = new Set<number>();
  const queuePrNumbers: number[] = [];
  for (const row of rows) {
    const num = row.pr?.number ?? row.run?.prNumber;
    if (num === undefined || !Number.isSafeInteger(num) || num <= 0 || seen.has(num)) continue;
    seen.add(num);
    queuePrNumbers.push(num);
    if (queuePrNumbers.length >= MAX_QUEUE_PR_NUMBERS) break;
  }
  publishedNumbers.set(rows, queuePrNumbers);
  return queuePrNumbers;
}

export function buildFactoryFocusSnapshot(params: {
  projectKey?: string;
  repository?: string;
  mode: FactoryWindowMode;
  focusedRow?: FactoryRow;
  focusedRowOwner?: Pick<FactoryQueueItem, "projectKey" | "repositorySlug">;
  queueRows: readonly FactoryRow[];
  queueSummary?: OperatorFocusFactoryQueueSummary;
}): OperatorFocusSnapshot {
  const focusedRow = params.mode === "queue" || params.mode === "board" ? params.focusedRow : undefined;
  const focusedPr = factoryPrFocusFromRow(focusedRow);
  const queuePrNumbers = publishedQueueNumbers(params.queueRows);
  const queueSummary = sanitizeQueueSummary(params.queueSummary);
  const owner = focusedRow ? params.focusedRowOwner : undefined;
  const projectKey = owner ? owner.projectKey : params.projectKey;
  const repository = owner ? owner.repositorySlug : params.repository;
  const factory: OperatorFocusFactory = {
    mode: params.mode,
    ...(projectKey ? { projectKey: projectKey.slice(0, 500) } : {}),
    ...(repository ? { repository: repository.slice(0, 500) } : {}),
    ...(focusedPr ? { focusedPr } : {}),
    ...(queuePrNumbers.length > 0 ? { queuePrNumbers: [...queuePrNumbers] } : {}),
    ...(queueSummary ? { queueSummary } : {}),
  };
  return { view: "factory", factory };
}

function matchingFactoryProjects(
  projects: readonly FactoryProjectOption[],
  query: Pick<FocusFactoryItemToolArgs, "projectKey" | "repository">,
): readonly FactoryProjectOption[] {
  const candidates = query.projectKey === undefined ? projects : projects.filter((project) => project.key === query.projectKey);
  if (query.repository === undefined) return candidates;
  const normalized = query.repository.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  const byRepository = candidates.filter(({ origin }) => origin && (
    `${origin.owner}/${origin.repository}`.toLowerCase() === normalized || origin.repository.toLowerCase() === normalized
  ));
  return byRepository.length ? byRepository : candidates.filter((project) => project.label.trim().toLowerCase() === normalized);
}

type PrRowIndex = {
  rows: FactoryRow[];
  positionByKey: Map<string, number>;
  byNumber: Map<number, FactoryRow[]>;
};

const prRowIndexes = new WeakMap<readonly FactoryRow[], PrRowIndex>();

function prRowIndex(rows: readonly FactoryRow[]): PrRowIndex {
  const cached = prRowIndexes.get(rows);
  if (cached) return cached;
  const index: PrRowIndex = { rows: [], positionByKey: new Map(), byNumber: new Map() };
  for (const row of rows) {
    const number = row.pr?.number ?? row.run?.prNumber;
    if (number === undefined) continue;
    index.positionByKey.set(row.key, index.rows.length);
    index.rows.push(row);
    const matches = index.byNumber.get(number);
    if (matches) matches.push(row);
    else index.byNumber.set(number, [row]);
  }
  prRowIndexes.set(rows, index);
  return index;
}

function nextQueueRow(rows: readonly FactoryRow[], current: FactoryRow | undefined, direction: FactoryAdvanceDirection): FactoryRow | undefined {
  const index = prRowIndex(rows);
  const count = index.rows.length;
  if (!count) return undefined;
  if (!current || (current.pr?.number ?? current.run?.prNumber) === undefined) {
    return index.rows[direction === "next" ? 0 : count - 1];
  }
  const position = index.positionByKey.get(current.key);
  if (position === undefined) return index.rows[0];
  return index.rows[(position + (direction === "next" ? 1 : count - 1)) % count];
}

export interface FactoryUiCommandContext {
  projectOptions: readonly FactoryProjectOption[];
  ownerForRow?: (row: FactoryRow) => Pick<FactoryQueueItem, "projectKey" | "repositorySlug"> | undefined;
  projectKey?: string;
  findProjectPr?: (projectKey: string, number: number) => FactoryRow | undefined;
  currentMode: FactoryWindowMode;
  rows: readonly FactoryRow[];
  queueRows: readonly FactoryRow[];
  focusedRow?: FactoryRow;
  /** Apply the navigation and read the focus snapshot from the resulting view. */
  navigate: (target: { project?: FactoryProjectOption; mode?: FactoryWindowMode; row?: FactoryRow }) => OperatorFocusSnapshot;
  publishOperatorFocus?: (snapshot: OperatorFocusSnapshot) => Promise<void>;
}

export async function runFactoryUiCommand(
  command: FactoryUiCommand,
  ctx: FactoryUiCommandContext,
): Promise<FactoryUiCommandResult> {
  const { args, requestId, kind } = command;
  function failure(code: PwrAgentFactoryErrorCode, message: string): FactoryUiCommandResult {
    return { requestId, kind, response: { ok: false, error: { code, message } } };
  }
  if (args.todoId !== undefined) {
    return failure("ui_not_available", FACTORY_TODO_FOCUS_UNAVAILABLE);
  }

  let project: FactoryProjectOption | undefined;
  if (args.projectKey !== undefined || args.repository !== undefined) {
    const matches = matchingFactoryProjects(ctx.projectOptions, args);
    if (matches.length > 1) {
      return failure("invalid_arguments", "Multiple Factory projects match that repository. Specify its project key.");
    }
    project = matches[0];
    if (!project) return failure("not_found", `No registered Factory project matched ${args.repository ?? args.projectKey}.`);
  }

  const changeProject = project && project.key !== ctx.projectKey ? project : undefined;
  let mode = args.mode === "todos" ? "backlog" : args.mode === "walkthrough" ? "queue" : args.mode;
  const effectiveMode = mode ?? (changeProject ? "board" : ctx.currentMode);
  const queue = changeProject && effectiveMode === "queue"
    ? ctx.queueRows.filter((row) => ctx.ownerForRow?.(row)?.projectKey === changeProject.key)
    : ctx.queueRows;
  let target: FactoryRow | undefined;
  if (args.prNumber !== undefined) {
    const matches = prRowIndex(ctx.rows).byNumber.get(args.prNumber) ?? [];
    const candidates = project
      ? matches.filter((row) => (ctx.ownerForRow?.(row)?.projectKey ?? ctx.projectKey) === project.key)
      : matches;
    if (candidates.length > 1) return failure("invalid_arguments", `PR #${args.prNumber} matches multiple rows. Specify its project key.`);
    target = candidates[0] ?? (changeProject && ctx.findProjectPr?.(changeProject.key, args.prNumber));
    if (!target) return failure("not_found", `No loaded row for PR #${args.prNumber} in the requested Factory scope. Open the project and retry after its rows load.`);
    mode = effectiveMode === "queue" && prRowIndex(queue).positionByKey.has(target.key) ? "queue" : "board";
  } else if (args.advance !== undefined) {
    const pool = effectiveMode === "queue" ? queue : changeProject ? [] : ctx.rows;
    const current = changeProject ? undefined : ctx.focusedRow;
    // Entering Queue opens its first visible row before taking the requested step.
    const enteringQueue = mode === "queue" && (ctx.currentMode !== "queue" || changeProject);
    const initial = enteringQueue && !(current && prRowIndex(pool).positionByKey.has(current.key)) ? pool[0] : current;
    target = nextQueueRow(pool, initial, args.advance);
    if (!target) return failure("not_found", "No pull requests are available in the current Factory queue.");
    mode = effectiveMode === "queue" ? "queue" : "board";
  } else if (mode === "queue" && ctx.currentMode !== "queue" && !changeProject
    && ctx.focusedRow && queue.some((row) => row.key === ctx.focusedRow?.key)) {
    target = ctx.focusedRow;
  }

  const focus = ctx.navigate({ project: changeProject, mode, row: target });
  const actual = focus.factory;
  const number = target?.pr?.number ?? target?.run?.prNumber;
  const owner = project?.key ?? (target && ctx.ownerForRow?.(target)?.projectKey);
  if (!actual || (mode && actual.mode !== mode) || (owner && actual.projectKey !== owner)
    || (number !== undefined && actual.focusedPr?.number !== number)) {
    return failure("focus_mismatch", "Factory did not display the requested selection. Read the current operator focus before continuing.");
  }
  try {
    await ctx.publishOperatorFocus?.(focus);
  } catch {
    return failure("ui_not_available", "Factory could not publish the displayed selection.");
  }
  const summaries: string[] = [];
  if (changeProject) summaries.push(`Switched to ${changeProject.label}`);
  if (args.mode !== undefined) summaries.push(`Opened ${actual.mode} view`);
  if (args.advance) summaries.push(`Advanced ${args.advance} to PR #${number}`);
  else if (args.prNumber !== undefined) summaries.push(`Focused PR #${number}`);
  return {
    requestId, kind, response: { ok: true, data: { focus, actionSummary: summaries.join("; ") || "Confirmed Factory focus" } },
  };
}
