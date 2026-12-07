import {
  isWorktreeBackedDeliveryLoopAction,
} from "@pwragent/owner-core/factory-delivery-loop";
import type { FactoryWorkItemDagStore } from "@pwragent/owner-core/factory-work-item-dag";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  threadTodoBlockingItems,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FactoryDeliveryLoopBlockingIssueRef,
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopPlannedAction,
  FactoryDeliveryLoopPullRequest,
  FactoryDeliveryLoopState,
  FactoryDeliveryLoopSubtaskProposal,
} from "@pwragent/shared/factory-delivery-loop";
import type { DeliveryLoopIntakeTriageResult } from "./factory-autopilot-intake";
import {
  mergeHydratedDeliveryLoopIssues,
  type FactoryDeliveryLoopGithubClient,
  type HydratedLocalWorkItem,
  type ObservedDeliveryLoopTaskStatus,
} from "./factory-delivery-loop-github";
import {
  MAX_LINEAR_ISSUES_PER_TEAM,
  type FactoryDeliveryLoopLinearClient,
  type HydratedLinearIssue,
  type LinearWorkflowStatus,
} from "./factory-delivery-loop-linear";
import type {
  FactoryDeliveryLoopLivePorts,
  FactoryDeliveryLoopSyncResult,
} from "./factory-delivery-loop-runtime";
import type {
  FactoryWorkItemDagGithubClient,
  HydratedGithubIssue,
} from "./factory-work-item-dag-github";
import {
  convertGithubIssuesToWorkItems,
  hydrateDeliveryLoopGraphToDag,
} from "./factory-work-item-dag-hydration";

const DIRECTORY_PREFIX = "directory:";

export function projectDirFromKey(projectKey: string): string | undefined {
  if (!projectKey.startsWith(DIRECTORY_PREFIX)) return undefined;
  const dir = projectKey.slice(DIRECTORY_PREFIX.length).trim();
  return dir.length > 0 ? dir : undefined;
}

function shortStableHash(value: string): string {
  // Deterministic 32-bit FNV-1a hash formatted as 8 uppercase hex chars so
  // IDs sharing a common prefix (e.g. "todo-abc-1" vs "todo-abc-2") never collide.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).toUpperCase().padStart(8, "0");
}

export function hydrateLocalTodosAsDeliveryLoopItems(input: {
  projectKey: string;
  todos: readonly ThreadTodo[];
  persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
}): HydratedLocalWorkItem[] {
  const trackedByTodoId = new Map<string, FactoryDeliveryLoopIssueInput>();
  for (const persisted of input.persistedIssues) {
    if (persisted.source !== "local_todo") continue;
    const todoId = persisted.sourceTodoId
      ?? (persisted.id.startsWith("local-todo:") ? persisted.id.slice("local-todo:".length) : undefined);
    if (todoId) trackedByTodoId.set(todoId, persisted);
  }

  const seenTodoIds = new Set<string>();
  const items: HydratedLocalWorkItem[] = [];
  for (const card of input.todos) {
    seenTodoIds.add(card.id);
    if (card.action?.type === "merge_pull_request") continue;
    const cardProject = card.targetProject ?? card.sourceProject;
    if (cardProject?.key !== input.projectKey) continue;

    const trackedPersisted = trackedByTodoId.get(card.id);
    const eligibleOpen = (card.status === undefined || card.status === "open")
      && card.action?.type === "start_thread";
    if (!eligibleOpen && !trackedPersisted) continue;

    let state: FactoryDeliveryLoopState = "backlog";
    let forceStateOverride = false;
    if (card.status === "done") {
      state = "done";
      forceStateOverride = true;
    } else if (card.status === "dismissed") {
      state = "canceled";
      forceStateOverride = true;
    }

    const blockingItems = threadTodoBlockingItems(card);
    const prereqBlockers = blockingItems.map((prereq, idx) => ({
      id: `todo-prereq:${card.id}:${prereq.id}`,
      key: `PREREQ-${idx + 1}`,
      state: "todo" as const,
    }));
    const preservedExternalBlockers = (trackedPersisted?.blockedBy ?? []).filter(
      (ref) => !ref.id.startsWith("todo-prereq:"),
    );
    const blockedBy = [...prereqBlockers, ...preservedExternalBlockers];

    const key = trackedPersisted?.key ?? `TODO-${shortStableHash(card.id)}`;
    const description = card.action?.type === "start_thread"
      ? card.action.prompt
      : card.detail;
    const sourceThreadUrl = card.backend && card.threadId
      ? buildThreadUrl({ backend: card.backend, threadId: card.threadId })
      : undefined;

    items.push({
      id: `local-todo:${card.id}`,
      key,
      title: card.title,
      ...(description?.trim() ? { description: description.trim().slice(0, 16_384) } : {}),
      source: "local_todo",
      sourceTodoId: card.id,
      ...(sourceThreadUrl ? { sourceThreadUrl } : {}),
      state,
      forceStateOverride,
      labels: trackedPersisted?.labels ?? [],
      updatedAt: card.updatedAt ?? card.createdAt,
      blockedBy,
      preflightStatus: "skipped",
    });
  }

  // If a previously tracked local_todo card was deleted from ThreadTodo storage,
  // transition it to canceled so any running turn is interrupted and its worktree cleaned up.
  for (const [todoId, persisted] of trackedByTodoId) {
    if (seenTodoIds.has(todoId)) continue;
    if (persisted.state === "done" || persisted.state === "canceled" || persisted.state === "duplicate") {
      continue;
    }
    items.push({
      id: persisted.id,
      key: persisted.key,
      title: persisted.title,
      ...(persisted.description ? { description: persisted.description } : {}),
      source: "local_todo",
      sourceTodoId: todoId,
      ...(persisted.sourceThreadUrl ? { sourceThreadUrl: persisted.sourceThreadUrl } : {}),
      state: "canceled",
      forceStateOverride: true,
      labels: persisted.labels,
      ...(persisted.branchName ? { branchName: persisted.branchName } : {}),
      updatedAt: persisted.updatedAt,
      blockedBy: persisted.blockedBy,
      preflightStatus: persisted.preflightStatus,
    });
  }

  return items;
}

const BUILDER_DISPOSITION_FOOTER = [
  "",
  "Conclude your final message with a fenced JSON disposition block:",
  '```json',
  '{"disposition": "pr_opened" | "no_change_needed" | "duplicate" | "blocked_needs_input" | "deferred" | "split_into_subtasks" | "escalated", "summary": "concise outcome"}',
  '```',
  "Include required fields when not opening a PR: `evidence` for `no_change_needed`; `duplicateOf` for `duplicate`; `question` for `blocked_needs_input`; `resumeCondition` for `deferred`; `subtasks` (`[{\"title\": \"...\"}]`) for `split_into_subtasks`; `failureClass` (`\"infra\"` | `\"functional\"`) for `escalated`.",
].join("\n");

export function buildDeliveryLoopDispatchPrompt(input: {
  action: FactoryDeliveryLoopPlannedAction;
  issue: FactoryDeliveryLoopIssueInput;
}): string {
  const { action, issue } = input;
  const continuationNote = action.reuseOwningThreadId
    ? "\nContinue in this existing thread and worktree without creating a new worktree."
    : "";
  const operatorReplyBlock = issue.operatorReplyText?.trim()
    ? `\nOperator reply:\n${issue.operatorReplyText.trim()}`
    : "";
  const dispositionNote = isWorktreeBackedDeliveryLoopAction(action.action)
    ? BUILDER_DISPOSITION_FOOTER
    : "";
  if (action.sanitizedPromptBrief) {
    return `${action.sanitizedPromptBrief}${continuationNote}${operatorReplyBlock}${dispositionNote}`;
  }

  const itemNoun = issue.source === "local_todo"
    ? "local to-do"
    : issue.source === "local_brief"
      ? "local work item"
      : issue.source === "github"
        ? "GitHub issue"
        : "Linear issue";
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
        `Perform a read-only pre-flight engineering note for ${itemNoun} ${issueHeader}.`,
        "Do not modify files, do not open a pull request, and do not change the issue state.",
        "Summarize the likely files to touch, key invariants, test plan, and any open questions concisely.",
        descriptionBlock,
      ].join("").trim();
    case "dispatch_implement":
      return [
        `Implement ${itemNoun} ${issueHeader}.${branchBlock}${continuationNote}${operatorReplyBlock}`,
        "Work in your isolated worktree, verify changes with the smallest targeted tests and lint/typecheck, and open or update a pull request whose head branch includes the issue key.",
        "If no code change is needed, the issue is a duplicate, blocked on missing operator input, should be deferred, needs splitting into subtasks, or must escalate, report that structured disposition instead of opening a PR.",
        descriptionBlock,
        BUILDER_DISPOSITION_FOOTER,
      ].join("\n").trim();
    case "dispatch_review":
      return [
        `Perform an independent code review for ${itemNoun} ${issueHeader}.${prBlock}`,
        "Inspect the exact head commit diff and tests. Conclude your final message with a fenced JSON verdict block:",
        '```json\n{"verdict": "approve" | "request_changes", "summary": "concise reason"}\n```',
      ].join("\n").trim();
    default:
      return [
        `Delivery loop action (${action.label}) for ${itemNoun} ${issueHeader}.${prBlock}${continuationNote}${operatorReplyBlock}`,
        `Reason: ${action.reason}`,
        descriptionBlock,
        dispositionNote,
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

/**
 * Strictly O(L) linear-time fenced code block extractor (avoids regex
 * backtracking on large transcripts containing many unclosed backtick fences).
 */
export function extractFencedCodeBlocks(text: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("```", cursor);
    if (open === -1) break;
    const afterOpen = open + 3;
    let bodyStart = afterOpen;
    // Skip optional language tag on the opening fence line (e.g. "json\n").
    while (bodyStart < text.length) {
      const ch = text.charCodeAt(bodyStart);
      if (ch === 10 || ch === 13) {
        bodyStart += 1;
        if (ch === 13 && text.charCodeAt(bodyStart) === 10) bodyStart += 1;
        break;
      }
      if (bodyStart - afterOpen > 32) {
        bodyStart = afterOpen;
        break;
      }
      // If an inline single-line ```json {"a":1}``` fence has `{` before newline,
      // start body right after optional "json" token + whitespace.
      if (ch === 123 || ch === 91) {
        break;
      }
      bodyStart += 1;
    }
    const close = text.indexOf("```", bodyStart);
    if (close === -1) break;
    const candidate = text.slice(bodyStart, close).trim();
    if (candidate.length > 0) {
      blocks.push(candidate);
    }
    cursor = close + 3;
  }
  return blocks;
}

export function parseAssistantReviewerVerdict(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const fencedBlocks = extractFencedCodeBlocks(text);
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const candidate = fencedBlocks[i];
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

export function parseAssistantRunDisposition(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  const fencedBlocks = extractFencedCodeBlocks(text);
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const candidate = fencedBlocks[i];
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.disposition === "string") {
          return rec;
        }
      }
    } catch {
      // Ignore non-JSON code blocks.
    }
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.disposition === "string") {
          return rec;
        }
      }
    } catch {
      // Ignore malformed plain-text JSON.
    }
  }
  return undefined;
}

const MISSING_OR_ARCHIVED_THREAD_RE = /\b(?:thread\s+not\s+found|no\s+such\s+thread|session\s+not\s+found|unknown\s+thread|thread\s+(?:is\s+|was\s+)?(?:archived|deleted|missing)|archived\s+thread)\b/i;

export function isMissingOrArchivedThreadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return MISSING_OR_ARCHIVED_THREAD_RE.test(message);
}

export interface DispatchOrReuseDeliveryLoopThreadInput {
  workMode: "worktree" | "local";
  prompt: string;
  branchName?: string;
  existingThreadId?: string;
  existingWorktreePath?: string;
  hostLabel?: string;
  assertAutomationAllowed: (backend: AppServerBackendKind) => void;
  getThreadArchivedInMemory: (ref: { backend: AppServerBackendKind; threadId: string }) => boolean | undefined;
  getThreadOverlayArchiveOrLock?: (ref: {
    backend: AppServerBackendKind;
    threadId: string;
  }) => Promise<{ archived: boolean; locked: boolean }>;
  hasActiveTurn: (ref: { backend: AppServerBackendKind; threadId: string }) => boolean;
  submitTurnIfIdle: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    prompt: string;
  }) => Promise<{ status: string }>;
  probeThreadExists?: (ref: { backend: AppServerBackendKind; threadId: string }) => Promise<boolean>;
  resolveNewBackend: () => Promise<AppServerBackendKind>;
  startThread: (params: {
    backend: AppServerBackendKind;
    workMode: "worktree" | "local";
    branchName?: string;
  }) => Promise<{ threadId: string; worktreePath?: string }>;
}

/**
 * Reuses a work item's owning worktree thread when alive and idle; refuses to
 * silently drop prompts or spawn duplicate worktrees when busy/locked; and
 * recreates the worktree thread cleanly when archived (in memory or durable
 * overlay) or missing/deleted on the backend.
 */
export async function dispatchOrReuseDeliveryLoopThread(
  input: DispatchOrReuseDeliveryLoopThreadInput,
): Promise<{
  threadId: string;
  worktreePath?: string;
  hostLabel?: string;
  reusedOwningThread: boolean;
}> {
  const { workMode, prompt, existingThreadId, existingWorktreePath, hostLabel } = input;

  if (workMode === "worktree" && existingThreadId) {
    const ref = parseThreadUrl(existingThreadId);
    const existingBackend: AppServerBackendKind = ref?.backend ?? "codex";
    const rawThreadId = ref?.threadId ?? existingThreadId;
    const identity = { backend: existingBackend, threadId: rawThreadId };
    input.assertAutomationAllowed(existingBackend);

    const inMemoryArchived = input.getThreadArchivedInMemory(identity);
    const initialOverlay = inMemoryArchived === true
      ? undefined
      : await input.getThreadOverlayArchiveOrLock?.(identity);
    let shouldRecreate = inMemoryArchived === true || initialOverlay?.archived === true;

    if (!shouldRecreate) {
      if (input.hasActiveTurn(identity)) {
        throw new Error(
          `Owning thread '${existingThreadId}' already has an active turn; skipping duplicate dispatch and worktree creation.`,
        );
      }
      if (initialOverlay?.locked) {
        throw new Error(
          `Owning thread '${existingThreadId}' is busy or locked; skipping duplicate dispatch and worktree creation.`,
        );
      }

      let submitted: { status: string } | undefined;
      try {
        submitted = await input.submitTurnIfIdle({
          backend: existingBackend,
          threadId: rawThreadId,
          prompt,
        });
      } catch (error) {
        if (isMissingOrArchivedThreadError(error)) {
          shouldRecreate = true;
        } else if (input.probeThreadExists && !(await input.probeThreadExists(identity))) {
          shouldRecreate = true;
        } else {
          throw error;
        }
      }

      if (!shouldRecreate && submitted) {
        if (submitted.status !== "busy") {
          return {
            threadId: existingThreadId,
            ...(existingWorktreePath ? { worktreePath: existingWorktreePath } : {}),
            ...(hostLabel ? { hostLabel } : {}),
            reusedOwningThread: true,
          };
        }
        // Never treat a busy/active turn as a successful dispatch of a new prompt.
        if (input.hasActiveTurn(identity)) {
          throw new Error(
            `Owning thread '${existingThreadId}' already has an active turn; skipping duplicate dispatch and worktree creation.`,
          );
        }
        const refreshedArchived = input.getThreadArchivedInMemory(identity) === true;
        const refreshedOverlay = refreshedArchived
          ? undefined
          : await input.getThreadOverlayArchiveOrLock?.(identity);
        if (refreshedArchived || refreshedOverlay?.archived === true) {
          shouldRecreate = true;
        } else if (refreshedOverlay?.locked) {
          throw new Error(
            `Owning thread '${existingThreadId}' is busy or locked; skipping duplicate dispatch and worktree creation.`,
          );
        } else if (input.probeThreadExists && !(await input.probeThreadExists(identity))) {
          shouldRecreate = true;
        } else {
          throw new Error(
            `Owning thread '${existingThreadId}' is busy or locked; skipping duplicate dispatch and worktree creation.`,
          );
        }
      }
    }
  }

  const backend = await input.resolveNewBackend();
  input.assertAutomationAllowed(backend);
  const started = await input.startThread({
    backend,
    workMode,
    ...(workMode === "worktree" && input.branchName ? { branchName: input.branchName } : {}),
  });
  const initialSubmit = await input.submitTurnIfIdle({
    backend,
    threadId: started.threadId,
    prompt,
  });
  if (initialSubmit.status === "busy") {
    throw new Error(`Newly started thread '${started.threadId}' refused initial dispatch while busy.`);
  }
  return {
    threadId: backend === "codex" ? started.threadId : buildThreadUrl({ backend, threadId: started.threadId }),
    ...(workMode === "worktree" && started.worktreePath ? { worktreePath: started.worktreePath } : {}),
    ...(hostLabel ? { hostLabel } : {}),
    reusedOwningThread: false,
  };
}

export function observeThreadAsDeliveryLoopTaskStatus(
  taskId: string,
  response: AppServerReadThreadResponse,
  options?: {
    previousAssistantMessageId?: string;
  },
): ObservedDeliveryLoopTaskStatus {
  const status = response.threadStatus ?? response.replay.threadStatus ?? "unknown";
  if (status === "active" || response.pendingRequest) {
    return { taskId, status: "running" };
  }

  // On reused owning threads, replay.lastAssistantMessage still holds the prior
  // turn's reply until the current turn produces a new assistant message. Check
  // the transcript tail (and previousAssistantMessageId when known) so a failed
  // or stale follow-up turn is never misclassified using a prior turn's output.
  let latestAssistantForCurrentTurn: string | undefined;
  let assistantMessageId: string | undefined;
  const messages = response.replay.messages;
  if (messages.length > 0) {
    const tailMessage = messages[messages.length - 1]!;
    if (tailMessage.role === "assistant") {
      assistantMessageId = tailMessage.id;
      latestAssistantForCurrentTurn = tailMessage.text.trim() || response.replay.lastAssistantMessage?.trim();
    } else {
      latestAssistantForCurrentTurn = undefined;
    }
  } else {
    let tailMessageEntry: { id?: string; role: "user" | "assistant"; text: string } | undefined;
    for (let i = response.replay.entries.length - 1; i >= 0; i -= 1) {
      const entry = response.replay.entries[i];
      if (entry?.type === "message") {
        tailMessageEntry = entry;
        break;
      }
    }
    if (tailMessageEntry) {
      if (tailMessageEntry.role === "assistant") {
        assistantMessageId = tailMessageEntry.id;
        latestAssistantForCurrentTurn = tailMessageEntry.text.trim() || response.replay.lastAssistantMessage?.trim();
      } else {
        latestAssistantForCurrentTurn = undefined;
      }
    } else {
      latestAssistantForCurrentTurn = response.replay.lastAssistantMessage?.trim();
    }
  }

  if (
    options?.previousAssistantMessageId
    && assistantMessageId
    && assistantMessageId === options.previousAssistantMessageId
  ) {
    if (status === "unknown") {
      return { taskId, status: "running" };
    }
    return {
      taskId,
      status: "failed",
      failureReason: "Reused agent thread ended without producing a new assistant response for this turn.",
      madeProgress: false,
    };
  }

  if (!latestAssistantForCurrentTurn) {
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
  const verdict = parseAssistantReviewerVerdict(latestAssistantForCurrentTurn);
  const rawDisposition = parseAssistantRunDisposition(latestAssistantForCurrentTurn);
  return {
    taskId,
    status: "completed",
    output: verdict ?? rawDisposition ?? { summary: latestAssistantForCurrentTurn.slice(0, 1000) },
    ...(rawDisposition ? { rawDisposition } : {}),
    ...(assistantMessageId ? { assistantMessageId } : {}),
  };
}

export function observeOperatorReplyOnThread(
  response: AppServerReadThreadResponse,
  sinceMs: number,
  options?: { blockedAssistantMessageId?: string },
): { at: number; text?: string; latestAssistantMessageId?: string } | undefined {
  const allMessages = response.replay.messages.length > 0
    ? response.replay.messages
    : response.replay.entries.filter((entry) => entry.type === "message");

  if (allMessages.length === 0) return undefined;

  let blockedIdx = -1;
  const blockedId = options?.blockedAssistantMessageId?.trim();
  if (blockedId) {
    for (let i = allMessages.length - 1; i >= 0; i -= 1) {
      const msg = allMessages[i];
      if (msg?.role === "assistant" && msg.id === blockedId) {
        blockedIdx = i;
        break;
      }
    }
  }

  let latestAssistantMessageId: string | undefined;
  for (let i = allMessages.length - 1; i > blockedIdx; i -= 1) {
    const msg = allMessages[i];
    if (!msg) continue;
    if (msg.role === "assistant") {
      if (!latestAssistantMessageId && typeof msg.id === "string" && msg.id.length > 0) {
        latestAssistantMessageId = msg.id;
      }
      continue;
    }
    if (msg.role !== "user") continue;
    // Ignore automation-dispatched prompts; only human desktop/messaging replies unblock input_required.
    if (msg.origin && msg.origin.kind !== "messaging") continue;

    const hasFiniteTimestamp = typeof msg.createdAt === "number" && Number.isFinite(msg.createdAt);
    if (hasFiniteTimestamp) {
      if (msg.createdAt! <= sinceMs) continue;
      const text = msg.text.trim();
      return {
        at: msg.createdAt!,
        ...(text.length > 0 ? { text: text.slice(0, 2000) } : {}),
        ...(latestAssistantMessageId ? { latestAssistantMessageId } : {}),
      };
    }

    // Without a message timestamp, only treat a user message as a post-block reply
    // when we positively verified it appeared strictly after the blocked assistant turn.
    if (blockedIdx !== -1) {
      const replyAt = typeof response.fetchedAt === "number" && Number.isFinite(response.fetchedAt) && response.fetchedAt > sinceMs
        ? response.fetchedAt
        : sinceMs + 1;
      const text = msg.text.trim();
      return {
        at: replyAt,
        ...(text.length > 0 ? { text: text.slice(0, 2000) } : {}),
        ...(latestAssistantMessageId ? { latestAssistantMessageId } : {}),
      };
    }
  }

  return undefined;
}

const DEFAULT_OPERATOR_REPLY_CACHE_LIMIT = 500;

/**
 * Wraps `observeOperatorReplyOnThread` with a bounded per-thread cache of the
 * last `summary.updatedAt` that produced no human reply, avoiding repeated full
 * transcript replays on idle `input_required` threads when non-human activity
 * bumped `summary.updatedAt` past `sinceMs`.
 */
export function createCachedOperatorReplyChecker(deps: {
  getCachedThreadSummary: (ref: { backend: AppServerBackendKind; threadId: string }) => { updatedAt?: number } | undefined;
  readThread: (ref: { backend: AppServerBackendKind; threadId: string }) => Promise<AppServerReadThreadResponse>;
  maxEntries?: number;
}): NonNullable<FactoryDeliveryLoopOwnerWiringDeps["checkOperatorReply"]> {
  const maxEntries = Math.max(16, deps.maxEntries ?? DEFAULT_OPERATOR_REPLY_CACHE_LIMIT);
  const lastNoReplyUpdatedAt = new Map<string, number>();

  return async ({ threadId: taskRef, sinceMs, blockedAssistantMessageId }) => {
    const ref = parseThreadUrl(taskRef);
    const backend: AppServerBackendKind = ref?.backend ?? "codex";
    const threadId = ref?.threadId ?? taskRef;
    const cacheKey = `${backend}:${threadId}`;
    const summary = deps.getCachedThreadSummary({ backend, threadId });
    const summaryUpdatedAt = summary && typeof summary.updatedAt === "number" && Number.isFinite(summary.updatedAt)
      ? summary.updatedAt
      : undefined;
    const cachedCheckedAt = lastNoReplyUpdatedAt.get(cacheKey);
    const effectiveFloor = Math.max(sinceMs, cachedCheckedAt ?? 0);
    if (summaryUpdatedAt !== undefined && summaryUpdatedAt <= effectiveFloor) {
      return undefined;
    }

    const response = await deps.readThread({ backend, threadId });
    const reply = observeOperatorReplyOnThread(
      response,
      sinceMs,
      blockedAssistantMessageId ? { blockedAssistantMessageId } : undefined,
    );
    if (reply) {
      lastNoReplyUpdatedAt.delete(cacheKey);
      return reply;
    }

    if (summaryUpdatedAt !== undefined) {
      if (lastNoReplyUpdatedAt.size >= maxEntries && !lastNoReplyUpdatedAt.has(cacheKey)) {
        const oldestKey = lastNoReplyUpdatedAt.keys().next().value;
        if (oldestKey !== undefined) lastNoReplyUpdatedAt.delete(oldestKey);
      }
      lastNoReplyUpdatedAt.set(cacheKey, summaryUpdatedAt);
    }
    return undefined;
  };
}

export interface FactoryDeliveryLoopOwnerWiringDeps {
  linearClient?: FactoryDeliveryLoopLinearClient;
  githubClient: FactoryDeliveryLoopGithubClient;
  githubIssuesClient?: FactoryWorkItemDagGithubClient;
  dagStore?: FactoryWorkItemDagStore;
  listLocalWorkItems?: (input: {
    projectKey: string;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
  }) => Promise<HydratedLocalWorkItem[]>;
  dispatchThread: (input: {
    projectKey: string;
    projectDir: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
    /** Existing owning thread reference to continue for worktree-backed fix/continuation turns. */
    existingThreadId?: string;
    /** Existing isolated worktree path bound to `existingThreadId`, when known. */
    existingWorktreePath?: string;
  }) => Promise<{
    threadId: string;
    worktreePath?: string;
    hostLabel?: string;
    reusedOwningThread?: boolean;
  }>;
  interruptThread?: (input: {
    projectKey: string;
    threadId: string;
    reason: string;
  }) => Promise<void>;
  cleanupThreadWorktree?: (input: {
    projectKey: string;
    threadId: string;
    worktreePath?: string;
    reason: string;
  }) => Promise<void>;
  onLocalIssueTransition?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    previousState?: FactoryDeliveryLoopState;
    nextState: FactoryDeliveryLoopState;
    reason: string;
  }) => Promise<void>;
  onLocalIssueEscalation?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    reason: string;
  }) => Promise<void>;
  onLocalIssueComment?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    body: string;
  }) => Promise<void>;
  onLocalIssueLabel?: (input: {
    projectKey: string;
    issueId: string;
    issueKey: string;
    source: "local_todo" | "local_brief";
    sourceTodoId?: string;
    label?: string;
    duplicateOf?: string;
  }) => Promise<void>;
  /** Jev / System One intake triager invoked before spinning up a builder worktree. */
  triageIssue?: (input: {
    projectKey: string;
    issue: FactoryDeliveryLoopIssueInput;
    existingIssues: readonly FactoryDeliveryLoopIssueInput[];
    specNeededThreshold?: number;
  }) => Promise<DeliveryLoopIntakeTriageResult>;
  /** Optional hook to materialize proposed subtasks into child work items / DAG blockers. */
  createSubtasks?: (input: {
    projectKey: string;
    parentIssue: FactoryDeliveryLoopIssueInput;
    subtasks: readonly FactoryDeliveryLoopSubtaskProposal[];
  }) => Promise<FactoryDeliveryLoopBlockingIssueRef[]>;
  /** Lightweight check for an operator reply on an `input_required` owning thread. */
  checkOperatorReply?: (input: {
    threadId: string;
    sinceMs: number;
    blockedAssistantMessageId?: string;
  }) => Promise<{ at: number; text?: string; latestAssistantMessageId?: string } | undefined>;
  readTaskStatus?: (
    taskId: string,
    options?: { previousAssistantMessageId?: string },
  ) => Promise<ObservedDeliveryLoopTaskStatus | undefined>;
  now?: () => number;
}

export function createFactoryDeliveryLoopOwnerWiring(deps: FactoryDeliveryLoopOwnerWiringDeps): {
  syncProjectIssues: (input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
    persistToDag?: boolean;
  }) => Promise<FactoryDeliveryLoopSyncResult>;
  ports: FactoryDeliveryLoopLivePorts;
} {
  const now = deps.now ?? Date.now;

  async function syncProjectIssues(input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
    persistToDag?: boolean;
  }): Promise<FactoryDeliveryLoopSyncResult> {
    const warnings: string[] = [];
    if (input.signal.aborted) {
      const abortError = new Error("Factory delivery loop sync aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    let localWorkItems: HydratedLocalWorkItem[] = [];
    if (deps.listLocalWorkItems) {
      try {
        localWorkItems = await deps.listLocalWorkItems({
          projectKey: input.projectKey,
          persistedIssues: input.persistedIssues,
          signal: input.signal,
        });
      } catch (error) {
        if (input.signal.aborted) throw error;
        warnings.push(`Local work item sync failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (input.signal.aborted) {
      const abortError = new Error("Factory delivery loop sync aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    let linearIssues: HydratedLinearIssue[] = [];
    let teamStatuses: LinearWorkflowStatus[] | undefined;
    let linearSyncSucceeded = false;
    if (input.config.linearTeamKey && deps.linearClient) {
      try {
        if (deps.linearClient.fetchTeamSyncData) {
          const syncData = await deps.linearClient.fetchTeamSyncData({
            teamKey: input.config.linearTeamKey,
            projectId: input.config.linearProjectId,
            signal: input.signal,
          });
          linearIssues = syncData.issues;
          teamStatuses = syncData.teamStatuses;
          if (syncData.warnings && syncData.warnings.length > 0) {
            warnings.push(...syncData.warnings);
          }
        } else {
          linearIssues = await deps.linearClient.fetchTeamIssues({
            teamKey: input.config.linearTeamKey,
            projectId: input.config.linearProjectId,
            signal: input.signal,
          });
        }
        linearSyncSucceeded = true;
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
    }

    let githubIssues: HydratedGithubIssue[] = [];
    let githubFullSync = false;
    if (deps.githubIssuesClient) {
      try {
        const ghSync = await deps.githubIssuesClient.fetchIssuesWithRelations({
          projectKey: input.projectKey,
          signal: input.signal,
        });
        githubIssues = ghSync.issues;
        githubFullSync = ghSync.complete;
      } catch (error) {
        if (input.signal.aborted) throw error;
        warnings.push(`GitHub issue relation hydration failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (input.signal.aborted) {
        const abortError = new Error("Factory delivery loop sync aborted.");
        abortError.name = "AbortError";
        throw abortError;
      }
    }

    const hasPersistedLocal = input.persistedIssues.some(
      (issue) => issue.source === "local_todo" || issue.source === "local_brief",
    );
    const hasPersistedGithub = input.persistedIssues.some(
      (issue) => issue.source === "github",
    );
    const hasAnyToHydrate = linearSyncSucceeded
      || localWorkItems.length > 0
      || hasPersistedLocal
      || githubIssues.length > 0
      || hasPersistedGithub;
    if (!hasAnyToHydrate) {
      return { issues: [...input.persistedIssues], warnings, fullLinearSync: false };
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

    const activeIds = new Set<string>([
      ...linearIssues.map((issue) => issue.id),
      ...localWorkItems.map((item) => item.id),
      ...githubIssues.map((issue) => issue.id),
    ]);
    const taskStatuses = new Map<string, ObservedDeliveryLoopTaskStatus>();
    if (deps.readTaskStatus) {
      for (const persisted of input.persistedIssues) {
        const isPersistedLocal = persisted.source === "local_todo" || persisted.source === "local_brief";
        const isPersistedGithub = persisted.source === "github" && !githubFullSync;
        if (!activeIds.has(persisted.id) && !isPersistedLocal && !isPersistedGithub) continue;
        const liveTask = persisted.liveTask;
        if (!liveTask || liveTask.status !== "running") continue;
        if (input.signal.aborted) {
          const abortError = new Error("Factory delivery loop sync aborted.");
          abortError.name = "AbortError";
          throw abortError;
        }
        try {
          const observed = await deps.readTaskStatus(liveTask.taskId, {
            ...(liveTask.previousAssistantMessageId
              ? { previousAssistantMessageId: liveTask.previousAssistantMessageId }
              : {}),
          });
          if (observed) taskStatuses.set(liveTask.taskId, observed);
        } catch (error) {
          if (input.signal.aborted) throw error;
          if (isMissingOrArchivedThreadError(error)) {
            // A deleted or archived live thread is definitively no longer running;
            // mark the task failed so reconciliation clears the fence and recovers
            // instead of permanently failing closed for the entire project.
            taskStatuses.set(liveTask.taskId, {
              taskId: liveTask.taskId,
              status: "failed",
              failureReason: error instanceof Error ? error.message : "Agent thread is no longer available.",
              madeProgress: false,
            });
          } else {
            warnings.push(`Task status check failed for ${liveTask.taskId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }

    const operatorReplies = new Map<string, { at: number; text?: string; latestAssistantMessageId?: string }>();
    if (deps.checkOperatorReply) {
      for (const persisted of input.persistedIssues) {
        if (persisted.state !== "input_required" || !persisted.owningThreadId) continue;
        const isPersistedLocal = persisted.source === "local_todo" || persisted.source === "local_brief";
        const isPersistedGithub = persisted.source === "github" && !githubFullSync;
        if (!activeIds.has(persisted.id) && !isPersistedLocal && !isPersistedGithub) continue;
        if (input.signal.aborted) {
          const abortError = new Error("Factory delivery loop sync aborted.");
          abortError.name = "AbortError";
          throw abortError;
        }
        const sinceMs = Math.max(
          persisted.lastDisposition?.recordedAt ?? 0,
          persisted.operatorReplyAt ?? 0,
        );
        try {
          const reply = await deps.checkOperatorReply({
            threadId: persisted.owningThreadId,
            sinceMs,
            ...(persisted.lastCompletedTask?.assistantMessageId
              ? { blockedAssistantMessageId: persisted.lastCompletedTask.assistantMessageId }
              : {}),
          });
          if (reply && reply.at > sinceMs) {
            operatorReplies.set(persisted.id, reply);
          }
        } catch (error) {
          if (input.signal.aborted) throw error;
          if (!isMissingOrArchivedThreadError(error)) {
            warnings.push(`Operator reply check failed for ${persisted.owningThreadId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }

    const syncNow = now();
    const githubWorkItems = githubIssues.length > 0
      ? convertGithubIssuesToWorkItems(githubIssues)
      : undefined;
    const mergedIssues = mergeHydratedDeliveryLoopIssues({
      linearIssues,
      localWorkItems,
      ...(githubWorkItems ? { githubWorkItems } : {}),
      githubFullSync,
      pullRequests,
      persistedIssues: input.persistedIssues,
      taskStatuses,
      ...(operatorReplies.size > 0 ? { operatorReplies } : {}),
      ...(teamStatuses ? { teamStatuses } : {}),
      now: syncNow,
    });

    const fullLinearSync = linearSyncSucceeded && linearIssues.length < MAX_LINEAR_ISSUES_PER_TEAM;
    const shouldHydrateDag = Boolean(
      deps.dagStore
      || githubIssues.length > 0
      || linearIssues.some((issue) => Boolean(issue.parent || (issue.blocks && issue.blocks.length > 0))),
    );
    if (!shouldHydrateDag) {
      return {
        issues: mergedIssues,
        warnings,
        fullLinearSync,
      };
    }

    const fetchWarningsCount = warnings.length;
    const shouldPersistImmediately = Boolean(
      deps.dagStore
      && input.persistToDag === true
      && fetchWarningsCount === 0,
    );
    const dagHydrated = hydrateDeliveryLoopGraphToDag({
      projectKey: input.projectKey,
      dagStore: deps.dagStore,
      persist: shouldPersistImmediately,
      linearIssues,
      linearFullSync: fullLinearSync,
      githubIssues,
      githubFullSync,
      localWorkItems,
      mergedIssues,
      now: syncNow,
    });
    if (dagHydrated.cycleWarnings.length > 0) {
      warnings.push(...dagHydrated.cycleWarnings);
    }

    const canDeferCommit = Boolean(
      deps.dagStore
      && !shouldPersistImmediately
      && fetchWarningsCount === 0,
    );

    return {
      issues: dagHydrated.issues,
      warnings,
      fullLinearSync,
      readyFrontIds: dagHydrated.readyFrontIds,
      ...(canDeferCommit
        ? {
          commitDagSync: () => {
            const committed = hydrateDeliveryLoopGraphToDag({
              projectKey: input.projectKey,
              dagStore: deps.dagStore,
              persist: true,
              linearIssues,
              linearFullSync: fullLinearSync,
              githubIssues,
              githubFullSync,
              localWorkItems,
              mergedIssues,
              now: syncNow,
            });
            return {
              issues: committed.issues,
              readyFrontIds: committed.readyFrontIds,
              ...(committed.cycleWarnings.length > 0 ? { warnings: committed.cycleWarnings } : {}),
            };
          },
        }
        : {}),
    };
  }

  const ports: FactoryDeliveryLoopLivePorts = {
    disarmAutoMerge: async ({ projectKey, prNumber, headOid, reason }) => {
      await deps.githubClient.disarmAutoMerge({ projectKey, prNumber, headOid, reason });
    },
    armAutoMerge: async ({ projectKey, prNumber, headOid }) => {
      await deps.githubClient.armAutoMerge({ projectKey, prNumber, headOid });
    },
    interruptTask: async ({ projectKey, taskId, reason }) => {
      if (deps.interruptThread) {
        try {
          await deps.interruptThread({ projectKey, threadId: taskId, reason });
        } catch (error) {
          if (!isMissingOrArchivedThreadError(error)) throw error;
        }
      }
    },
    cleanupWorktree: async ({ projectKey, threadId, worktreePath, reason }) => {
      if (deps.cleanupThreadWorktree) {
        try {
          await deps.cleanupThreadWorktree({
            projectKey,
            threadId,
            ...(worktreePath ? { worktreePath } : {}),
            reason,
          });
        } catch (error) {
          if (!isMissingOrArchivedThreadError(error)) throw error;
        }
      }
    },
    cancelTask: async ({
      projectKey,
      taskId,
      reason,
      cleanupWorktree,
      owningThreadId,
      owningWorktreePath,
    }) => {
      if (deps.interruptThread) {
        try {
          await deps.interruptThread({ projectKey, threadId: taskId, reason });
        } catch (error) {
          if (!isMissingOrArchivedThreadError(error)) throw error;
        }
      }
      if (cleanupWorktree && owningThreadId && deps.cleanupThreadWorktree) {
        try {
          await deps.cleanupThreadWorktree({
            projectKey,
            threadId: owningThreadId,
            ...(owningWorktreePath ? { worktreePath: owningWorktreePath } : {}),
            reason,
          });
        } catch (error) {
          if (!isMissingOrArchivedThreadError(error)) throw error;
        }
      }
    },
    transitionIssueState: async ({
      projectKey,
      issueId,
      issueKey,
      source,
      sourceTodoId,
      teamKey,
      previousState,
      nextState,
      reason,
    }) => {
      if (source === "local_todo" || source === "local_brief") {
        await deps.onLocalIssueTransition?.({
          projectKey,
          issueId,
          issueKey,
          source,
          ...(sourceTodoId ? { sourceTodoId } : {}),
          previousState,
          nextState,
          reason,
        });
        return;
      }
      if (source === "github") {
        // GitHub Issues only has open/closed states; delivery-loop sub-states are
        // tracked in persisted delivery-loop state and the work-item DAG rather
        // than calling the Linear MCP client with a GitHub node ID.
        return;
      }
      if (!deps.linearClient) return;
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
    postEscalationComment: async ({ projectKey, issueId, issueKey, source, sourceTodoId, reason }) => {
      if (source === "local_todo" || source === "local_brief") {
        await deps.onLocalIssueEscalation?.({
          projectKey,
          issueId,
          issueKey,
          source,
          ...(sourceTodoId ? { sourceTodoId } : {}),
          reason,
        });
        return;
      }
      if (source === "github") {
        return;
      }
      if (!deps.linearClient) return;
      const controller = new AbortController();
      await deps.linearClient.postIssueComment({
        issueId,
        issueKey,
        body: buildDeliveryLoopEscalationComment({ issueKey, reason }),
        signal: controller.signal,
      });
    },
    postIssueComment: async ({ projectKey, issueId, issueKey, source, sourceTodoId, body }) => {
      if (source === "local_todo" || source === "local_brief") {
        await deps.onLocalIssueComment?.({
          projectKey,
          issueId,
          issueKey,
          source,
          ...(sourceTodoId ? { sourceTodoId } : {}),
          body,
        });
        return;
      }
      if (!deps.linearClient) return;
      const controller = new AbortController();
      await deps.linearClient.postIssueComment({
        issueId,
        issueKey,
        body,
        signal: controller.signal,
      });
    },
    applyIssueLabel: async ({ projectKey, issueId, issueKey, source, sourceTodoId, label, duplicateOf }) => {
      if (!label && !duplicateOf) return;
      if (source === "local_todo" || source === "local_brief") {
        await deps.onLocalIssueLabel?.({
          projectKey,
          issueId,
          issueKey,
          source,
          ...(sourceTodoId ? { sourceTodoId } : {}),
          ...(label ? { label } : {}),
          ...(duplicateOf ? { duplicateOf } : {}),
        });
        return;
      }
      if (!deps.linearClient?.applyIssueLabel) return;
      const controller = new AbortController();
      await deps.linearClient.applyIssueLabel({
        issueId,
        issueKey,
        ...(label ? { label } : {}),
        ...(duplicateOf ? { duplicateOf } : {}),
        signal: controller.signal,
      });
    },
    ...(deps.triageIssue ? {
      triageIssue: async ({ projectKey, issue, existingIssues, specNeededThreshold }) =>
        await deps.triageIssue!({
          projectKey,
          issue,
          existingIssues,
          specNeededThreshold,
        }),
    } : {}),
    ...(deps.createSubtasks ? {
      createSubtasks: async ({ projectKey, parentIssue, subtasks }) =>
        await deps.createSubtasks!({
          projectKey,
          parentIssue,
          subtasks,
        }),
    } : {}),
    dispatchTask: async ({ projectKey, action, issue }) => {
      const projectDir = projectDirFromKey(projectKey);
      if (!projectDir) {
        throw new Error(`Cannot dispatch delivery loop task: projectKey '${projectKey}' has no local directory.`);
      }
      const isWorktreeAction = isWorktreeBackedDeliveryLoopAction(action.action);
      const workMode: "worktree" | "local" = isWorktreeAction ? "worktree" : "local";
      const existingThreadId = isWorktreeAction
        ? (action.reuseOwningThreadId ?? issue.owningThreadId)
        : undefined;
      const existingWorktreePath = isWorktreeAction ? issue.owningWorktreePath : undefined;
      const prompt = buildDeliveryLoopDispatchPrompt({ action, issue });
      const result = await deps.dispatchThread({
        projectKey,
        projectDir,
        workMode,
        prompt,
        issue,
        action,
        ...(existingThreadId ? { existingThreadId } : {}),
        ...(existingWorktreePath ? { existingWorktreePath } : {}),
      });
      return {
        taskId: result.threadId,
        ...(result.hostLabel ? { hostLabel: result.hostLabel } : {}),
        ...(isWorktreeAction ? { owningThreadId: result.threadId } : {}),
        ...(isWorktreeAction && (result.worktreePath ?? existingWorktreePath)
          ? { owningWorktreePath: result.worktreePath ?? existingWorktreePath }
          : {}),
        ...(result.reusedOwningThread !== undefined
          ? { reusedOwningThread: result.reusedOwningThread }
          : {}),
      };
    },
  };

  return { syncProjectIssues, ports };
}
