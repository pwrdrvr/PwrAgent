import type {
  OperatorFocusFactory,
  OperatorFocusFactoryMode,
  OperatorFocusFactoryPr,
  OperatorFocusSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import type {
  FactoryAdvanceDirection,
  FactoryUiCommand,
  FactoryUiCommandResult,
  FocusFactoryItemToolArgs,
} from "@pwragent/shared/contracts/factory-tools";
import type { FactoryWalkthroughQueueId } from "@pwragent/shared/factory-autopilot";
import { FACTORY_WALKTHROUGH_QUEUES, type FactoryWalkthroughPartition } from "@pwragent/shared/factory-walkthrough";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryRow } from "./factory-board";
import type { WalkthroughRowItem } from "./FactoryWalkthroughPanel";

const MAX_QUEUE_PR_NUMBERS = 100;

export function resolveFactoryMode(params: {
  showPolicy: boolean;
  walkthroughActive: boolean;
  task?: "prepare" | "decisions" | "brief";
}): OperatorFocusFactoryMode {
  if (params.showPolicy) return "policy";
  if (params.walkthroughActive) return "walkthrough";
  if (params.task === "prepare") return "prepare";
  if (params.task === "decisions") return "todos";
  if (params.task === "brief") return "brief";
  return "board";
}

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

export function buildFactoryFocusSnapshot(params: {
  projectKey?: string;
  repository?: string;
  mode: OperatorFocusFactoryMode;
  focusedRow?: FactoryRow;
  focusedPrOverride?: OperatorFocusFactoryPr;
  focusedTodoId?: string;
  queueRows: readonly FactoryRow[];
}): OperatorFocusSnapshot {
  const allowsPrFocus = params.mode === "board" || params.mode === "walkthrough";
  const focusedRow = params.mode === "walkthrough" && params.focusedRow
    ? (params.queueRows.some((row) => row.key === params.focusedRow?.key) ? params.focusedRow : undefined)
    : params.focusedRow;
  const focusedPr = allowsPrFocus
    ? (params.focusedPrOverride ?? factoryPrFocusFromRow(focusedRow))
    : undefined;
  const focusedTodoId = params.mode === "todos" ? params.focusedTodoId : undefined;
  const seen = new Set<number>();
  const queuePrNumbers: number[] = [];
  for (const row of params.queueRows) {
    const num = row.pr?.number ?? row.run?.prNumber;
    if (num === undefined || seen.has(num)) continue;
    seen.add(num);
    queuePrNumbers.push(num);
    if (queuePrNumbers.length >= MAX_QUEUE_PR_NUMBERS) break;
  }
  const factory: OperatorFocusFactory = {
    mode: params.mode,
    ...(params.projectKey ? { projectKey: params.projectKey.slice(0, 500) } : {}),
    ...(params.repository ? { repository: params.repository.slice(0, 500) } : {}),
    ...(focusedPr ? { focusedPr } : {}),
    ...(focusedTodoId ? { focusedTodoId: focusedTodoId.slice(0, 500) } : {}),
    ...(queuePrNumbers.length > 0 ? { queuePrNumbers } : {}),
  };
  return { view: "factory", factory };
}

export function matchFactoryProjectOption(
  projects: readonly FactoryProjectOption[],
  query: Pick<FocusFactoryItemToolArgs, "projectKey" | "repository">,
): FactoryProjectOption | undefined {
  if (query.projectKey) {
    const exact = projects.find((project) => project.key === query.projectKey);
    if (exact) return exact;
  }
  if (query.repository) {
    const normalized = query.repository.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
    const bySlug = projects.find((project) => {
      if (!project.origin) return false;
      const slug = `${project.origin.owner}/${project.origin.repository}`.toLowerCase();
      return slug === normalized || project.origin.repository.toLowerCase() === normalized;
    });
    if (bySlug) return bySlug;
    const byLabel = projects.find((project) => project.label.trim().toLowerCase() === normalized);
    if (byLabel) return byLabel;
  }
  return undefined;
}

export function nextQueueRow(
  rows: readonly FactoryRow[],
  currentPrNumber: number | undefined,
  direction: FactoryAdvanceDirection,
): FactoryRow | undefined {
  const prRows = rows.filter((row) => (row.pr?.number ?? row.run?.prNumber) !== undefined);
  if (prRows.length === 0) return undefined;
  if (currentPrNumber === undefined) {
    return direction === "next" ? prRows[0] : prRows[prRows.length - 1];
  }
  const index = prRows.findIndex((row) => (row.pr?.number ?? row.run?.prNumber) === currentPrNumber);
  if (index === -1) return prRows[0];
  const nextIndex = direction === "next"
    ? (index + 1) % prRows.length
    : (index - 1 + prRows.length) % prRows.length;
  return prRows[nextIndex];
}

export interface FactoryUiCommandContext {
  projectOptions: readonly FactoryProjectOption[];
  projectKey?: string;
  currentRepositorySlug?: string;
  currentMode: OperatorFocusFactoryMode;
  rows: readonly FactoryRow[];
  queueRows: readonly FactoryRow[];
  selectedRow?: FactoryRow;
  focusedRow?: FactoryRow;
  walkthroughQueue?: FactoryWalkthroughQueueId;
  walkthroughPartition: FactoryWalkthroughPartition<WalkthroughRowItem>;
  selectedTodoId?: string;
  repositoryId?: string;
  selectProject: (project: FactoryProjectOption) => void;
  select: (row: FactoryRow) => void;
  setSelection: (selection: { key: string; number?: number; repositoryId?: string } | undefined) => void;
  setTask: (task: "prepare" | "decisions" | "brief" | undefined) => void;
  setWalkthroughQueue: (queueId: FactoryWalkthroughQueueId | undefined) => void;
  setSelectedTodoId: (todoId: string | undefined) => void;
  markPassed: (rowKey: string) => void;
  readPr: (number: number, compare: boolean) => Promise<void> | void;
  onTogglePolicy: (show: boolean) => void;
  onFactoryFocusChange: (snapshot: OperatorFocusSnapshot) => void;
  publishOperatorFocus?: (snapshot: OperatorFocusSnapshot) => Promise<void>;
}

export async function runFactoryUiCommand(
  command: FactoryUiCommand,
  ctx: FactoryUiCommandContext,
): Promise<FactoryUiCommandResult> {
  const args = command.args;
  let nextProjectKey = ctx.projectKey;
  let nextRepository = ctx.currentRepositorySlug;
  let nextMode: OperatorFocusFactoryMode = ctx.currentMode;
  let nextQueueRows = ctx.queueRows;
  let nextFocusedRow: FactoryRow | undefined = nextMode === "walkthrough"
    && ctx.focusedRow
    && !ctx.queueRows.some((row) => row.key === ctx.focusedRow?.key)
    ? ctx.queueRows[0]
    : ctx.focusedRow;
  let nextFocusedPrOverride: OperatorFocusFactoryPr | undefined;
  let nextTodoId = ctx.selectedTodoId;
  let switchedProject = false;
  const summaries: string[] = [];

  if (args.projectKey !== undefined || args.repository !== undefined) {
    const matched = matchFactoryProjectOption(ctx.projectOptions, args);
    if (!matched) {
      return {
        requestId: command.requestId,
        kind: "focus_item",
        response: {
          ok: false,
          error: {
            code: "not_found",
            message: `No registered Factory project matched ${args.repository ?? args.projectKey}.`,
          },
        },
      };
    }
    if (matched.key !== ctx.projectKey) {
      ctx.selectProject(matched);
      switchedProject = true;
      nextProjectKey = matched.key;
      nextRepository = matched.origin ? `${matched.origin.owner}/${matched.origin.repository}` : undefined;
      nextMode = "board";
      nextFocusedRow = undefined;
      nextTodoId = undefined;
      nextQueueRows = [];
      summaries.push(`Switched to ${matched.label}`);
    }
  }

  if (args.mode !== undefined) {
    nextMode = args.mode;
    if (args.mode === "policy") {
      ctx.onTogglePolicy(true);
      ctx.setWalkthroughQueue(undefined);
      ctx.setTask(undefined);
      ctx.setSelection(undefined);
      ctx.setSelectedTodoId(undefined);
      nextFocusedRow = undefined;
      nextTodoId = undefined;
      nextQueueRows = switchedProject ? [] : ctx.rows;
    } else if (args.mode === "walkthrough") {
      ctx.onTogglePolicy(false);
      ctx.setTask(undefined);
      ctx.setSelection(undefined);
      ctx.setSelectedTodoId(undefined);
      nextTodoId = undefined;
      const targetQueue = switchedProject
        ? "needs_you"
        : (ctx.walkthroughQueue
          ?? FACTORY_WALKTHROUGH_QUEUES.find((id) => (ctx.walkthroughPartition.queues[id]?.length ?? 0) > 0)
          ?? "needs_you");
      ctx.setWalkthroughQueue(targetQueue);
      nextQueueRows = switchedProject ? [] : (ctx.walkthroughPartition.queues[targetQueue] ?? []).map((item) => item.row);
      nextFocusedRow = nextQueueRows[0];
    } else {
      ctx.onTogglePolicy(false);
      ctx.setWalkthroughQueue(undefined);
      ctx.setTask(
        args.mode === "prepare" ? "prepare"
          : args.mode === "todos" ? "decisions"
            : args.mode === "brief" ? "brief"
              : undefined,
      );
      nextQueueRows = switchedProject ? [] : ctx.rows;
      if (args.mode === "board") {
        nextFocusedRow = switchedProject ? undefined : ctx.selectedRow;
      } else {
        ctx.setSelection(undefined);
        nextFocusedRow = undefined;
      }
      if (args.mode !== "todos") {
        ctx.setSelectedTodoId(undefined);
        nextTodoId = undefined;
      }
    }
    summaries.push(`Opened ${args.mode} view`);
  }

  if (args.todoId !== undefined) {
    ctx.onTogglePolicy(false);
    ctx.setWalkthroughQueue(undefined);
    ctx.setTask("decisions");
    ctx.setSelection(undefined);
    ctx.setSelectedTodoId(args.todoId);
    nextMode = "todos";
    nextFocusedRow = undefined;
    nextTodoId = args.todoId;
    nextQueueRows = switchedProject ? [] : ctx.rows;
    summaries.push(`Focused to-do ${args.todoId}`);
  }

  if (args.prNumber !== undefined) {
    const targetRow = switchedProject
      ? undefined
      : ctx.rows.find((row) => (row.pr?.number ?? row.run?.prNumber) === args.prNumber);
    if (!switchedProject && ctx.rows.length > 0 && !targetRow) {
      return {
        requestId: command.requestId,
        kind: "focus_item",
        response: {
          ok: false,
          error: {
            code: "not_found",
            message: `Pull request #${args.prNumber} was not found in the active Factory project.`,
          },
        },
      };
    }
    ctx.onTogglePolicy(false);
    ctx.setSelectedTodoId(undefined);
    nextTodoId = undefined;
    const inActiveWalkthrough = nextMode === "walkthrough"
      && nextQueueRows.some((row) => (row.pr?.number ?? row.run?.prNumber) === args.prNumber);
    if (!inActiveWalkthrough) {
      ctx.setWalkthroughQueue(undefined);
      ctx.setTask(undefined);
      nextMode = "board";
      nextQueueRows = switchedProject ? [] : ctx.rows;
    }
    if (targetRow) {
      ctx.select(targetRow);
      nextFocusedRow = targetRow;
    } else {
      ctx.setSelection({
        key: `pr:${args.prNumber}`,
        number: args.prNumber,
        ...(switchedProject ? {} : { repositoryId: ctx.repositoryId }),
      });
      nextFocusedRow = undefined;
      nextFocusedPrOverride = {
        number: args.prNumber,
        ...(nextRepository ? { url: `https://github.com/${nextRepository}/pull/${args.prNumber}` } : {}),
      };
      if (!switchedProject && ctx.repositoryId) {
        void ctx.readPr(args.prNumber, false);
      }
    }
    summaries.push(`Focused PR #${args.prNumber}`);
  } else if (args.advance !== undefined) {
    const candidatePool = nextMode === "walkthrough"
      ? nextQueueRows
      : (nextQueueRows.length > 0 ? nextQueueRows : (switchedProject ? [] : ctx.rows));
    const currentNum = nextFocusedRow?.pr?.number ?? nextFocusedRow?.run?.prNumber;
    if (nextMode === "walkthrough" && args.advance === "next" && nextFocusedRow) {
      const passedKey = nextFocusedRow.key;
      ctx.markPassed(passedKey);
      ctx.setSelection(undefined);
      const remaining = candidatePool.filter((row) => row.key !== passedKey);
      nextQueueRows = remaining;
      nextFocusedRow = remaining[0];
      const targetNum = nextFocusedRow?.pr?.number ?? nextFocusedRow?.run?.prNumber;
      summaries.push(targetNum !== undefined ? `Advanced next to PR #${targetNum}` : "Completed walkthrough queue");
    } else {
      const targetRow = nextQueueRow(candidatePool, currentNum, args.advance);
      if (!targetRow) {
        return {
          requestId: command.requestId,
          kind: "focus_item",
          response: {
            ok: false,
            error: {
              code: "not_found",
              message: "No pull requests are available in the current Factory queue.",
            },
          },
        };
      }
      ctx.onTogglePolicy(false);
      ctx.setSelectedTodoId(undefined);
      nextTodoId = undefined;
      if (nextMode !== "board" && nextMode !== "walkthrough") {
        ctx.setTask(undefined);
        nextMode = "board";
      }
      ctx.select(targetRow);
      nextFocusedRow = targetRow;
      const targetNum = targetRow.pr?.number ?? targetRow.run?.prNumber;
      summaries.push(`Advanced ${args.advance} to PR #${targetNum}`);
    }
  }

  const nextFocus = buildFactoryFocusSnapshot({
    projectKey: nextProjectKey,
    repository: nextRepository,
    mode: nextMode,
    focusedRow: nextFocusedRow,
    focusedPrOverride: nextFocusedPrOverride,
    focusedTodoId: nextMode === "todos" ? nextTodoId : undefined,
    queueRows: nextQueueRows,
  });
  ctx.onFactoryFocusChange(nextFocus);
  await ctx.publishOperatorFocus?.(nextFocus).catch(() => undefined);
  return {
    requestId: command.requestId,
    kind: "focus_item",
    response: {
      ok: true,
      data: {
        focus: nextFocus,
        actionSummary: summaries.join("; ") || "Confirmed Factory focus",
      },
    },
  };
}
