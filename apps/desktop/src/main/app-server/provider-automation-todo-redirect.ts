import { createHash } from "node:crypto";
import type {
  AppServerBackendKind,
  AppServerReviewTarget,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { InitialThreadContinueAfter } from "@pwragent/shared/contracts/thread-dependencies";
import type {
  HandoffTaskGroupingMode,
  HandoffTaskToolArgs,
  HandoffTaskWorkspaceMode,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import {
  THREAD_TODO_DETAIL_MAX_LENGTH,
  THREAD_TODO_PROMPT_MAX_LENGTH,
  THREAD_TODO_TITLE_MAX_LENGTH,
  type ThreadTodoMessageTarget,
  type ThreadTodoPlacement,
  type ThreadTodoWorkMode,
} from "@pwragent/shared/contracts/thread-todos";
import { providerAutomationDisplayName } from "@pwragent/shared/provider-automation-policy";
import type { AddThreadTodoInput } from "../thread-todos/thread-todo-service";

function clampText(text: string, maxLength: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLength) return trimmed;
  if (maxLength <= 1) return trimmed.slice(0, maxLength);
  return `${trimmed.slice(0, maxLength - 1).trimEnd()}…`;
}

export function mapHandoffWorkspaceModeToTodoWorkMode(
  workspaceMode: HandoffTaskWorkspaceMode | undefined,
): ThreadTodoWorkMode | undefined {
  switch (workspaceMode) {
    case undefined:
    case "new_worktree":
      return "worktree";
    case "same":
    case "same_workspace":
    case "project_local":
      return "local";
    case "none":
      return undefined;
  }
}

export function mapHandoffGroupingModeToTodoPlacement(
  groupingMode: HandoffTaskGroupingMode | undefined,
  crossProject = false,
): ThreadTodoPlacement {
  if (crossProject) return "top_level";
  return groupingMode === "none" ? "top_level" : "sub_thread";
}

/**
 * Builds a deterministic open-card key for redirected agent orchestration calls
 * so retried or redelivered `handoff_task`, `send_message_to_thread`, and
 * `steer_thread` calls update the same open To-do card instead of duplicating
 * cards on the raising thread.
 */
export function buildRedirectTodoDedupeKey(params: {
  operation: "handoff_task" | "send_message_to_thread" | "steer_thread";
  turnId?: string;
  callId?: string;
  requestId?: string;
}): string | undefined {
  const token =
    params.requestId?.trim()
    || (params.callId?.trim()
      ? `${params.turnId?.trim() ?? ""}\u0000${params.callId.trim()}`
      : "");
  if (!token) return undefined;
  const digest = createHash("sha256").update(token).digest("hex").slice(0, 24);
  return `redirect:${params.operation}:${digest}`;
}

export function buildHandoffTaskRedirectTodoInput(params: {
  args: HandoffTaskToolArgs;
  targetBackend: AppServerBackendKind;
  resolvedTitle: string;
  model?: string;
  reasoningEffort?: string;
  executionMode?: ThreadExecutionMode;
  continueAfter?: InitialThreadContinueAfter;
  reason: string;
  dedupeKey?: string;
  crossProject?: boolean;
  includeProject?: boolean;
}): AddThreadTodoInput {
  const providerLabel = providerAutomationDisplayName(params.targetBackend);
  const task = params.args.task.trim();
  const contextText = params.args.context?.trim();
  const rawPrompt = contextText
    ? `${task}\n\nContext:\n${contextText}`
    : task;
  const cwd = params.args.cwd?.trim() || undefined;
  const workMode = mapHandoffWorkspaceModeToTodoWorkMode(
    params.args.workspaceMode,
  );
  const placement = mapHandoffGroupingModeToTodoPlacement(
    params.args.groupingMode,
    params.crossProject === true,
  );
  const cardTitle = clampText(
    params.resolvedTitle || `Start ${providerLabel} thread`,
    THREAD_TODO_TITLE_MAX_LENGTH,
  );
  const detail = clampText(
    `${params.reason} Click Start thread in Desktop or Messaging to dispatch this handoff on ${providerLabel}.`,
    THREAD_TODO_DETAIL_MAX_LENGTH,
  );

  return {
    title: cardTitle,
    detail,
    ...(params.dedupeKey ? { key: params.dedupeKey } : {}),
    ...(params.includeProject !== false && cwd ? { project: cwd } : {}),
    action: {
      type: "start_thread",
      prompt: clampText(rawPrompt, THREAD_TODO_PROMPT_MAX_LENGTH),
      title: cardTitle,
      backend: params.targetBackend,
      ...(params.model?.trim() ? { model: params.model.trim() } : {}),
      ...(params.reasoningEffort?.trim()
        ? { reasoningEffort: params.reasoningEffort.trim() }
        : {}),
      ...(params.executionMode ? { executionMode: params.executionMode } : {}),
      ...(workMode ? { workMode } : {}),
      placement,
      ...(params.continueAfter ? { continueAfter: params.continueAfter } : {}),
    },
  };
}

export function buildSendMessageRedirectTodoInput(params: {
  operation: "send_message_to_thread" | "steer_thread";
  target: ThreadTodoMessageTarget;
  prompt: string;
  reason: string;
  dedupeKey?: string;
}): AddThreadTodoInput {
  const providerLabel = providerAutomationDisplayName(params.target.backend);
  const targetLabel =
    params.target.title?.trim() || `${providerLabel} thread ${params.target.threadId}`;
  const verb = params.operation === "steer_thread" ? "Steer" : "Send message to";
  const title = clampText(`${verb} ${targetLabel}`, THREAD_TODO_TITLE_MAX_LENGTH);
  const detail = clampText(
    `${params.reason} Click Send in Desktop or Messaging to deliver this message directly.`,
    THREAD_TODO_DETAIL_MAX_LENGTH,
  );
  return {
    title,
    detail,
    ...(params.dedupeKey ? { key: params.dedupeKey } : {}),
    action: {
      type: "send_message",
      prompt: clampText(params.prompt, THREAD_TODO_PROMPT_MAX_LENGTH),
      target: params.target,
    },
  };
}

export function buildReviewRedirectTodoInput(params: {
  reviewBackend: AppServerBackendKind;
  target: AppServerReviewTarget;
  reason: string;
  runMode?: string;
  afterReview?: string;
  model?: string;
  reasoningEffort?: string;
}): AddThreadTodoInput {
  const providerLabel = providerAutomationDisplayName(params.reviewBackend);
  const pullRequest =
    params.target.type === "pullRequest"
      ? params.target.url.trim() || undefined
      : undefined;
  const title = clampText(
    `Start review on ${providerLabel}`,
    THREAD_TODO_TITLE_MAX_LENGTH,
  );
  const requestedParts = [
    params.runMode ? `mode=${params.runMode}` : undefined,
    params.model ? `model=${params.model}` : undefined,
    params.reasoningEffort ? `effort=${params.reasoningEffort}` : undefined,
    params.afterReview ? `afterReview=${params.afterReview}` : undefined,
  ].filter((part): part is string => Boolean(part));
  const settingsSuffix = requestedParts.length > 0
    ? ` Requested settings: ${requestedParts.join(", ")}.`
    : "";
  const detail = clampText(
    `${params.reason}${settingsSuffix} Click Start review in Desktop or Messaging to launch the review directly.`,
    THREAD_TODO_DETAIL_MAX_LENGTH,
  );
  return {
    title,
    detail,
    action: {
      type: "start_review",
      ...(pullRequest ? { pullRequest } : {}),
    },
  };
}
