import type {
  CodexEnvironmentOption,
  NavigationThreadSummary,
  ThreadActiveSubAgent,
  ThreadSubAgentSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  CodexEnvironmentAction,
  CodexEnvironmentActionRun,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { EditedFileGroup } from "../edited-file-groups";
import { isTerminalSubAgent } from "./subagent-format";

/**
 * What the Details tab counts and orders. Pure, so the segment badges, the
 * spine's running dot and the Jobs order can be checked without a render.
 */

type JobsSubAgent = Pick<
  ThreadSubAgentSummary,
  "monitorId" | "attemptId" | "status" | "completedAt" | "outcome" | "completionSource"
>;

/** A sub-agent doing work now: not finished, failed, or waiting on input. */
export function isRunningSubAgent(subAgent: Omit<JobsSubAgent, "monitorId" | "attemptId">): boolean {
  return !isTerminalSubAgent(subAgent)
    && subAgent.status !== "failed"
    && subAgent.status !== "failure"
    && subAgent.status !== "blocked";
}

export type DetailsJobsInput = {
  /** Agent background commands; a listed one is running. */
  terminalCount: number;
  runs: readonly CodexEnvironmentActionRun[];
  /** The full list, when loaded: the navigation summary carries it lazily. */
  subAgents: readonly JobsSubAgent[];
  /** The owner's projection of live sub-agents, on every navigation row. */
  activeSubAgents?: readonly ThreadActiveSubAgent[];
};

export type DetailsJobsSectionId = "commands" | "subagents" | "scheduled";

export type DetailsJobsSummary = {
  runningCommands: number;
  runningSubAgents: number;
  /** The Jobs segment's count, and what lights the spine's running dot. */
  running: number;
  /** Sections with something running first; otherwise the drawn order. */
  order: DetailsJobsSectionId[];
};

export function summarizeDetailsJobs(input: DetailsJobsInput): DetailsJobsSummary {
  const runningCommands = input.terminalCount
    + input.runs.filter((run) => run.status === "started").length;
  // One entry per monitor attempt. The full summary, where loaded, is the
  // later word on an attempt the owner also projected as active.
  const byAttempt = new Map<string, JobsSubAgent>();
  const attemptKey = (subAgent: JobsSubAgent): string => `${subAgent.monitorId}\0${subAgent.attemptId ?? ""}`;
  for (const subAgent of input.activeSubAgents ?? []) byAttempt.set(attemptKey(subAgent), subAgent);
  for (const subAgent of input.subAgents) byAttempt.set(attemptKey(subAgent), subAgent);
  const runningSubAgents = [...byAttempt.values()].filter(isRunningSubAgent).length;
  const running: Record<DetailsJobsSectionId, number> = {
    commands: runningCommands,
    subagents: runningSubAgents,
    // Automations report no live run to the thread summary.
    scheduled: 0,
  };
  const drawn: DetailsJobsSectionId[] = ["commands", "subagents", "scheduled"];
  return {
    runningCommands,
    runningSubAgents,
    running: runningCommands + runningSubAgents,
    order: [
      ...drawn.filter((section) => running[section] > 0),
      ...drawn.filter((section) => running[section] === 0),
    ],
  };
}

/**
 * Distinct files across the thread's edit groups: the Changes count. Keyed
 * as the edited-files summary keys them, so the badge and "Edited N files"
 * agree.
 */
export function countChangedFiles(groups: readonly EditedFileGroup[]): number {
  const fileKeys = new Set<string>();
  for (const group of groups) {
    for (const detail of group.details) {
      fileKeys.add(detail.path ?? detail.id);
    }
  }
  return fileKeys.size;
}

export type ThreadEnvironmentModel = {
  /** What the picker lists, including a runtime selection the workspace no longer has. */
  options: CodexEnvironmentOption[];
  /** Listed only because the runtime still holds them; not selectable. */
  missingIds: ReadonlySet<string>;
  selectedEnvironmentId?: string;
  selectedEnvironmentName?: string;
  actions: CodexEnvironmentAction[];
  selectedActionId?: string;
  /**
   * What the composer's ▶ runs: the chosen command, or the first when the
   * choice is not among `actions` (the runtime's list can differ from the
   * environment's).
   */
  selectedAction?: CodexEnvironmentAction;
};

/**
 * The thread's environments and commands: the workspace's environments, plus
 * the one the runtime holds when the workspace no longer lists it. The Details
 * rail's Environment section and the composer's ▶ both read this.
 */
export function deriveThreadEnvironmentModel(
  thread: Pick<NavigationThreadSummary, "codexEnvironmentOptions" | "codexEnvironmentRuntime">,
): ThreadEnvironmentModel {
  const runtime = thread.codexEnvironmentRuntime;
  const listed = thread.codexEnvironmentOptions ?? [];
  const selectedOption = listed.find((environment) => environment.id === runtime?.environmentId);
  const runtimeActions = runtime?.actions ?? [];
  const actions = runtimeActions.length > 0 ? runtimeActions : selectedOption?.actions ?? [];
  const selected = selectedOption ?? (runtime?.environmentId
    ? {
        id: runtime.environmentId,
        name: runtime.environmentName ?? runtime.environmentId,
        sourcePath: runtime.sourcePath ?? "",
        actions,
      }
    : undefined);
  const missing = selected && !selectedOption ? selected : undefined;
  const selectedActionId = resolveEnvironmentActionId(
    selected,
    runtime?.environmentId
      ? runtime.selectedActionIdByEnvironmentId?.[runtime.environmentId]
      : undefined,
    runtime?.selectedActionIdByEnvironmentId,
  );
  return {
    options: missing ? [...listed, missing] : listed,
    missingIds: new Set(missing ? [missing.id] : []),
    selectedEnvironmentId: selected?.id,
    selectedEnvironmentName: selected?.name,
    actions,
    selectedActionId,
    selectedAction: actions.find((action) => action.id === selectedActionId) ?? actions[0],
  };
}

/**
 * A thread environment (or command) choice on its way to main. Main records
 * the runtime only after setup exits, and a federated thread's runtime event
 * rides the peer's notification stream, unordered against the call's
 * response, so the choice stands until the runtime catches up.
 */
export type EnvironmentSelection = {
  backend: NavigationThreadSummary["source"];
  threadId: string;
  environmentId?: string;
  /** The runtime's environment when the choice was made. */
  previousEnvironmentId?: string;
  /** The call returned; the runtime event may still be on its way. */
  applied?: boolean;
};

/**
 * The runtime has caught up with an applied choice: it reports the chosen
 * environment, or anything but the one the choice replaced (another window
 * moved the thread on). A settled choice is dropped, so a later change back
 * is not read as this one still catching up.
 */
export function isEnvironmentSelectionSettled(
  selection: EnvironmentSelection,
  runtimeEnvironmentId: string | undefined,
): boolean {
  return selection.applied === true
    && (
      runtimeEnvironmentId === selection.environmentId
      || runtimeEnvironmentId !== selection.previousEnvironmentId
    );
}

export type EnvironmentChoice = {
  /** The choice still in flight for this thread, if any. */
  pending?: EnvironmentSelection;
  /** What the picker and ▶ name: the pending choice, a running setup's, or the runtime's. */
  environmentId?: string;
  /** A choice is on its way to main, or setup is running: hold the controls. */
  busy: boolean;
};

export function deriveEnvironmentChoice(input: {
  thread: Pick<NavigationThreadSummary, "source" | "id">;
  selection?: EnvironmentSelection;
  /** The thread's runtime environment, which settles a choice. */
  runtimeEnvironmentId?: string;
  /** What to name with nothing pending or setting up; defaults to the runtime's. */
  currentEnvironmentId?: string;
  /** A setup streaming for this thread, which may be one this window did not start. */
  runningSetup?: { environmentId?: string };
}): EnvironmentChoice {
  const { selection } = input;
  const pending = selection
    && selection.backend === input.thread.source
    && selection.threadId === input.thread.id
    && !isEnvironmentSelectionSettled(selection, input.runtimeEnvironmentId)
    ? selection
    : undefined;
  return {
    pending,
    environmentId: pending
      ? pending.environmentId
      : input.runningSetup?.environmentId
        ?? input.currentEnvironmentId
        ?? input.runtimeEnvironmentId,
    busy: Boolean((pending && !pending.applied) || input.runningSetup),
  };
}

export function resolveEnvironmentActionId(
  environment: CodexEnvironmentOption | undefined,
  actionId: string | undefined,
  actionIdByEnvironmentId: Record<string, string> | undefined,
): string | undefined {
  if (!environment) return undefined;
  if (environment.actions.some((action) => action.id === actionId)) return actionId;
  const mapped = actionIdByEnvironmentId?.[environment.id];
  if (environment.actions.some((action) => action.id === mapped)) return mapped;
  return environment.actions[0]?.id;
}

/** The newest run of each command, which is the state its row shows. */
export function latestRunByAction(
  runs: readonly CodexEnvironmentActionRun[],
): Map<string, CodexEnvironmentActionRun> {
  const latest = new Map<string, CodexEnvironmentActionRun>();
  for (const run of runs) {
    const current = latest.get(run.actionId);
    if (!current || run.startedAt > current.startedAt) latest.set(run.actionId, run);
  }
  return latest;
}
