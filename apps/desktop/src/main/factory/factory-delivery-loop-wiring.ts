import type {
  AppServerReadThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopPlannedAction,
  FactoryDeliveryLoopPullRequest,
} from "@pwragent/shared/factory-delivery-loop";
import {
  mergeHydratedDeliveryLoopIssues,
  type FactoryDeliveryLoopGithubClient,
  type ObservedDeliveryLoopTaskStatus,
} from "./factory-delivery-loop-github";
import {
  MAX_LINEAR_ISSUES_PER_TEAM,
  type FactoryDeliveryLoopLinearClient,
  type LinearWorkflowStatus,
} from "./factory-delivery-loop-linear";
import type {
  FactoryDeliveryLoopLivePorts,
  FactoryDeliveryLoopSyncResult,
} from "./factory-delivery-loop-runtime";

const DIRECTORY_PREFIX = "directory:";

export function projectDirFromKey(projectKey: string): string | undefined {
  if (!projectKey.startsWith(DIRECTORY_PREFIX)) return undefined;
  const dir = projectKey.slice(DIRECTORY_PREFIX.length).trim();
  return dir.length > 0 ? dir : undefined;
}

export function buildDeliveryLoopDispatchPrompt(input: {
  action: FactoryDeliveryLoopPlannedAction;
  issue: FactoryDeliveryLoopIssueInput;
}): string {
  const { action, issue } = input;
  if (action.sanitizedPromptBrief) {
    return action.sanitizedPromptBrief;
  }

  const issueHeader = `${issue.key}: ${issue.title}`;
  const descriptionBlock = issue.description?.trim()
    ? `\n\nIssue description:\n${issue.description.trim()}`
    : "";
  const branchBlock = issue.branchName?.trim()
    ? `\nSuggested branch: ${issue.branchName.trim()}`
    : "";
  const prBlock = issue.pr
    ? `\nPull request: #${issue.pr.number} (${issue.pr.url}) at head ${issue.pr.headOid}`
    : "";

  switch (action.action) {
    case "dispatch_preflight":
      return [
        `Perform a read-only pre-flight engineering note for Linear issue ${issueHeader}.`,
        "Do not modify files, do not open a pull request, and do not change the Linear issue state.",
        "Summarize the likely files to touch, key invariants, test plan, and any open questions concisely.",
        descriptionBlock,
      ].join("").trim();
    case "dispatch_implement":
      return [
        `Implement Linear issue ${issueHeader}.${branchBlock}`,
        "Work in your isolated worktree, verify changes with the smallest targeted tests and lint/typecheck, and open or update a pull request whose head branch includes the issue key.",
        descriptionBlock,
      ].join("\n").trim();
    case "dispatch_review":
      return [
        `Perform an independent code review for Linear issue ${issueHeader}.${prBlock}`,
        "Inspect the exact head commit diff and tests. Conclude your final message with a fenced JSON verdict block:",
        '```json\n{"verdict": "approve" | "request_changes", "summary": "concise reason"}\n```',
      ].join("\n").trim();
    default:
      return [
        `Delivery loop action (${action.label}) for Linear issue ${issueHeader}.${prBlock}`,
        `Reason: ${action.reason}`,
        descriptionBlock,
      ].join("\n").trim();
  }
}

export function buildDeliveryLoopEscalationComment(input: {
  issueKey: string;
  reason: string;
}): string {
  return [
    `**Factory Delivery Loop escalated ${input.issueKey} to Requires human**`,
    "",
    `Reason: ${input.reason}`,
    "",
    "Move this issue back to its active workflow state in Linear once resolved to resume automated delivery (attempt budgets reset automatically on return).",
  ].join("\n");
}

export function parseAssistantReviewerVerdict(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const fencedMatches = Array.from(text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi));
  for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fencedMatches[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.verdict === "string" || typeof rec.decision === "string") {
          return rec;
        }
      }
    } catch {
      // Ignore non-JSON code blocks.
    }
  }
  return undefined;
}

export function observeThreadAsDeliveryLoopTaskStatus(
  taskId: string,
  response: AppServerReadThreadResponse,
): ObservedDeliveryLoopTaskStatus {
  const status = response.threadStatus ?? response.replay.threadStatus ?? "unknown";
  if (status === "active") {
    return { taskId, status: "running" };
  }
  const lastAssistant = response.replay.lastAssistantMessage?.trim();
  if (!lastAssistant) {
    if (status === "unknown") {
      return { taskId, status: "running" };
    }
    return {
      taskId,
      status: "failed",
      failureReason: "Agent thread ended without producing an assistant response.",
      madeProgress: false,
    };
  }
  const verdict = parseAssistantReviewerVerdict(lastAssistant);
  return {
    taskId,
    status: "completed",
    output: verdict ?? { summary: lastAssistant.slice(0, 1000) },
  };
}

export interface FactoryDeliveryLoopOwnerWiringDeps {
  linearClient: FactoryDeliveryLoopLinearClient;
  githubClient: FactoryDeliveryLoopGithubClient;
  dispatchThread: (input: {
    projectKey: string;
    projectDir: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
  }) => Promise<{ threadId: string; hostLabel?: string }>;
  readTaskStatus?: (taskId: string) => Promise<ObservedDeliveryLoopTaskStatus | undefined>;
  now?: () => number;
}

export function createFactoryDeliveryLoopOwnerWiring(deps: FactoryDeliveryLoopOwnerWiringDeps): {
  syncProjectIssues: (input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
  }) => Promise<FactoryDeliveryLoopSyncResult>;
  ports: FactoryDeliveryLoopLivePorts;
} {
  const now = deps.now ?? Date.now;

  async function syncProjectIssues(input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
  }): Promise<FactoryDeliveryLoopSyncResult> {
    const warnings: string[] = [];
    if (!input.config.linearTeamKey) {
      return { issues: [...input.persistedIssues], warnings, fullLinearSync: false };
    }
    if (input.signal.aborted) {
      const abortError = new Error("Factory delivery loop sync aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    let linearIssues;
    let teamStatuses: LinearWorkflowStatus[] | undefined;
    try {
      if (deps.linearClient.fetchTeamSyncData) {
        const syncData = await deps.linearClient.fetchTeamSyncData({
          teamKey: input.config.linearTeamKey,
          projectId: input.config.linearProjectId,
          signal: input.signal,
        });
        linearIssues = syncData.issues;
        teamStatuses = syncData.teamStatuses;
      } else {
        linearIssues = await deps.linearClient.fetchTeamIssues({
          teamKey: input.config.linearTeamKey,
          projectId: input.config.linearProjectId,
          signal: input.signal,
        });
      }
    } catch (error) {
      if (input.signal.aborted) throw error;
      warnings.push(`Linear sync failed: ${error instanceof Error ? error.message : String(error)}`);
      return { issues: [...input.persistedIssues], warnings, fullLinearSync: false };
    }
    if (input.signal.aborted) {
      const abortError = new Error("Factory delivery loop sync aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    if (!teamStatuses && deps.linearClient.fetchTeamStatuses) {
      try {
        teamStatuses = await deps.linearClient.fetchTeamStatuses({
          teamKey: input.config.linearTeamKey,
          signal: input.signal,
        });
      } catch (error) {
        if (input.signal.aborted) throw error;
      }
    }

    let pullRequests: FactoryDeliveryLoopPullRequest[];
    try {
      pullRequests = await deps.githubClient.fetchPullRequests({
        projectKey: input.projectKey,
        signal: input.signal,
      });
    } catch (error) {
      if (input.signal.aborted) throw error;
      warnings.push(`GitHub PR hydration failed: ${error instanceof Error ? error.message : String(error)}`);
      // Preserve previously known PR snapshots on transient GitHub failure.
      pullRequests = input.persistedIssues
        .map((issue) => issue.pr)
        .filter((pr): pr is FactoryDeliveryLoopPullRequest => Boolean(pr));
    }
    if (input.signal.aborted) {
      const abortError = new Error("Factory delivery loop sync aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    const activeLinearIds = new Set(linearIssues.map((issue) => issue.id));
    const taskStatuses = new Map<string, ObservedDeliveryLoopTaskStatus>();
    if (deps.readTaskStatus) {
      for (const persisted of input.persistedIssues) {
        if (!activeLinearIds.has(persisted.id)) continue;
        const liveTask = persisted.liveTask;
        if (!liveTask || liveTask.status !== "running") continue;
        if (input.signal.aborted) {
          const abortError = new Error("Factory delivery loop sync aborted.");
          abortError.name = "AbortError";
          throw abortError;
        }
        try {
          const observed = await deps.readTaskStatus(liveTask.taskId);
          if (observed) taskStatuses.set(liveTask.taskId, observed);
        } catch (error) {
          if (input.signal.aborted) throw error;
          warnings.push(`Task status check failed for ${liveTask.taskId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const issues = mergeHydratedDeliveryLoopIssues({
      linearIssues,
      pullRequests,
      persistedIssues: input.persistedIssues,
      taskStatuses,
      ...(teamStatuses ? { teamStatuses } : {}),
      now: now(),
    });

    return {
      issues,
      warnings,
      fullLinearSync: linearIssues.length < MAX_LINEAR_ISSUES_PER_TEAM,
    };
  }

  const ports: FactoryDeliveryLoopLivePorts = {
    disarmAutoMerge: async ({ projectKey, prNumber, headOid, reason }) => {
      await deps.githubClient.disarmAutoMerge({ projectKey, prNumber, headOid, reason });
    },
    armAutoMerge: async ({ projectKey, prNumber, headOid }) => {
      await deps.githubClient.armAutoMerge({ projectKey, prNumber, headOid });
    },
    transitionIssueState: async ({ issueId, issueKey, teamKey, previousState, nextState }) => {
      const controller = new AbortController();
      await deps.linearClient.transitionIssueState({
        issueId,
        issueKey,
        teamKey,
        previousState,
        nextState,
        signal: controller.signal,
      });
    },
    postEscalationComment: async ({ issueId, issueKey, reason }) => {
      const controller = new AbortController();
      await deps.linearClient.postIssueComment({
        issueId,
        issueKey,
        body: buildDeliveryLoopEscalationComment({ issueKey, reason }),
        signal: controller.signal,
      });
    },
    dispatchTask: async ({ projectKey, action, issue }) => {
      const projectDir = projectDirFromKey(projectKey);
      if (!projectDir) {
        throw new Error(`Cannot dispatch delivery loop task: projectKey '${projectKey}' has no local directory.`);
      }
      const workMode: "worktree" | "local" = (
        action.action === "dispatch_preflight" || action.action === "dispatch_review"
      )
        ? "local"
        : "worktree";
      const prompt = buildDeliveryLoopDispatchPrompt({ action, issue });
      const result = await deps.dispatchThread({
        projectKey,
        projectDir,
        workMode,
        prompt,
        issue,
        action,
      });
      return {
        taskId: result.threadId,
        ...(result.hostLabel ? { hostLabel: result.hostLabel } : {}),
      };
    },
  };

  return { syncProjectIssues, ports };
}
