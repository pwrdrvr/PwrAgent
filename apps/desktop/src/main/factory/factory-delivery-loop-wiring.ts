import { factoryEnvironmentBrief } from "@pwragent/owner-core/factory-autopilot-execution";
import {
  isWorktreeBackedDeliveryLoopAction,
  quoteUntrustedWorkItemAsData,
} from "@pwragent/owner-core/factory-delivery-loop";
import {
  createCompositeFactoryTracker,
  resolveEnabledTrackers,
  type CompositeFactoryTracker,
  type FactoryTracker,
  type FactoryTrackerWorkItem,
} from "@pwragent/owner-core/factory-tracker";
import type { FactoryWorkItemDagStore } from "@pwragent/owner-core/factory-work-item-dag";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryPolicy } from "@pwragent/shared/factory-autopilot";
import { isUntrustedExternalWorkItem } from "@pwragent/shared/factory-external-work";
import type { FactoryOpenPrAuthority } from "@pwragent/shared/factory-workflow";
import type {
  AppServerBackendKind,
  AppServerReadThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  FactoryDeliveryLoopBlockingIssueRef,
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopIssueSource,
  FactoryDeliveryLoopPlannedAction,
  FactoryDeliveryLoopPullRequest,
  FactoryDeliveryLoopState,
  FactoryDeliveryLoopSubtaskProposal,
  FactoryDeliveryLoopTrackerAvailability,
  FactoryPlacementBlockReason,
  FactoryPlacementExplanation,
  FactoryPlacementHolder,
  FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import type { DeliveryLoopIntakeTriageResult } from "./factory-intake-triage";
import {
  mergeHydratedDeliveryLoopIssues,
  type FactoryDeliveryLoopGithubClient,
  type HydratedGithubWorkItem,
  type HydratedLocalWorkItem,
  type ObservedDeliveryLoopTaskStatus,
} from "./factory-delivery-loop-github";
import {
  createLinearFactoryTracker,
  type FactoryDeliveryLoopLinearClient,
  type HydratedLinearIssue,
} from "./factory-delivery-loop-linear";
import type {
  FactoryDeliveryLoopLivePorts,
  FactoryDeliveryLoopSyncResult,
} from "./factory-delivery-loop-runtime";
import {
  createLocalFactoryTracker,
  hydrateLocalTodosAsDeliveryLoopItems,
} from "./factory-tracker-local";
import { hydratedGithubIssueToTrackerWorkItem } from "./factory-tracker-github";
import {
  createAtlassianFactoryTracker,
  parseAtlassianIssueId,
  readPrdPromptContext,
  resolveAtlassianScope,
  sameJiraStatusName,
  type FactoryAtlassianClient,
} from "./factory-tracker-atlassian";
import type {
  FactoryWorkItemDagGithubClient,
} from "./factory-work-item-dag-github";
import {
  hydrateDeliveryLoopGraphToDag,
} from "./factory-work-item-dag-hydration";

export { hydrateLocalTodosAsDeliveryLoopItems };

const DIRECTORY_PREFIX = "directory:";

export function projectDirFromKey(projectKey: string): string | undefined {
  if (!projectKey.startsWith(DIRECTORY_PREFIX)) return undefined;
  const dir = projectKey.slice(DIRECTORY_PREFIX.length).trim();
  return dir.length > 0 ? dir : undefined;
}

const BUILDER_DISPOSITION_FOOTER = [
  "",
  "Conclude your final message with a fenced JSON disposition block:",
  '```json',
  '{"disposition": "pr_opened" | "no_change_needed" | "duplicate" | "blocked_needs_input" | "deferred" | "split_into_subtasks" | "escalated", "summary": "concise outcome"}',
  '```',
  "Include required fields when not opening a PR: `evidence` for `no_change_needed`; `duplicateOf` for `duplicate`; `question` for `blocked_needs_input`; `resumeCondition` for `deferred`; `subtasks` (`[{\"title\": \"...\"}]`) for `split_into_subtasks`; `failureClass` (`\"infra\"` | `\"functional\"`) for `escalated`.",
].join("\n");

type DeliveryLoopPublication = FactoryOpenPrAuthority | "local";

const DISPATCH_PUBLICATION_RULE: Record<DeliveryLoopPublication, string> = {
  local: "Commit and verify in the local worktree. Leave the branch on this machine for the operator to land.",
  ask: "The operator opens new pull requests. Commit and verify your changes, then ask the operator to use Open PR in Factory. Do not push a branch or create a new pull request. You may update the existing pull request when this work item already has one.",
  auto_draft: "You may push and open a draft pull request. Leave marking it ready for the operator.",
  auto_ready: "You may push and open a pull request ready for review.",
};

export function buildDeliveryLoopDispatchPrompt(input: {
  action: FactoryDeliveryLoopPlannedAction;
  issue: FactoryDeliveryLoopIssueInput;
  policy?: FactoryPolicy;
  openPrAuthority?: DeliveryLoopPublication;
  /** Sanitized Confluence PRD excerpts from `formatPrdContextBlock`. */
  prdContext?: string;
  ownerLogins?: readonly string[];
}): string {
  const { action, issue, policy } = input;
  const external = isUntrustedExternalWorkItem(issue, { ownerLogins: input.ownerLogins });
  const publication = isWorktreeBackedDeliveryLoopAction(action.action)
    ? `

Factory publication authority for this turn: ${DISPATCH_PUBLICATION_RULE[input.openPrAuthority ?? "ask"]} The operator lands the change.`
    : "";
  const continuationNote = action.reuseOwningThreadId
    ? "\nContinue in this existing thread and worktree without creating a new worktree."
    : "";
  const operatorReplyBlock = issue.operatorReplyText?.trim()
    ? `\nOperator reply:\n${issue.operatorReplyText.trim()}`
    : "";
  const environmentBlock = policy?.verify.environmentError ? "\n\nVerification held. Fix verify.environment on the default branch."
    : policy?.verify.environment ? "\n\n" + factoryEnvironmentBrief(policy) : "";
  const verifyCommandsBlock = environmentBlock + (policy?.verify.commands && policy.verify.commands.length > 0
    ? `\n\nRepository verification commands (from default-branch .pwragent/FACTORY.md):\n${policy.verify.commands.map((cmd) => `- \`${cmd}\``).join("\n")}`
    : "");
  const repoInstructionsBlock = policy?.instructionsMarkdown?.trim()
    ? `\n\nRepository Factory instructions (from default-branch .pwragent/FACTORY.md):\n${policy.instructionsMarkdown.trim().slice(0, 8_192)}`
    : "";
  const prdBlock = input.prdContext?.trim() ? `\n\n${input.prdContext.trim()}` : "";
  const dispositionNote = isWorktreeBackedDeliveryLoopAction(action.action)
    ? BUILDER_DISPOSITION_FOOTER
    : "";
  if (action.sanitizedPromptBrief) {
    return `${action.sanitizedPromptBrief}${continuationNote}${operatorReplyBlock}${prdBlock}${verifyCommandsBlock}${repoInstructionsBlock}${publication}${dispositionNote}`;
  }

  const itemNoun = issue.source === "local_todo"
    ? "local to-do"
    : issue.source === "local_brief"
      ? "local work item"
      : issue.source === "github"
        ? (issue.kind === "red_main" ? "red-main CI failure" : "GitHub issue")
        : issue.source === "atlassian"
          ? "Jira issue"
          : "Linear issue";
  const issueHeader = external ? issue.key : `${issue.key}: ${issue.title}`;
  const descriptionBlock = external
    ? `\n\n${quoteUntrustedWorkItemAsData(issue)}`
    : issue.description?.trim()
      ? `\n\nIssue description:\n${issue.description.trim()}`
      : "";
  const branchBlock = !external && issue.branchName?.trim()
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
        prdBlock,
        repoInstructionsBlock,
      ].join("").trim();
    case "dispatch_implement":
      return [
        `Implement ${itemNoun} ${issueHeader}.${branchBlock}${continuationNote}${operatorReplyBlock}`,
        "Work in your isolated worktree, include the issue key in the head branch name, and verify your changes with the smallest targeted tests and lint/typecheck.",
        "If no code change is needed, the issue is a duplicate, blocked on missing operator input, should be deferred, needs splitting into subtasks, or must escalate, report that structured disposition instead of opening a PR.",
        descriptionBlock,
        prdBlock,
        verifyCommandsBlock,
        repoInstructionsBlock,
        publication,
        BUILDER_DISPOSITION_FOOTER,
      ].join("\n").trim();
    case "dispatch_review":
      return [
        `Perform an independent code review for ${itemNoun} ${issueHeader}.${prBlock}`,
        "Inspect the exact head commit diff and tests. Conclude your final message with a fenced JSON verdict block:",
        '```json\n{"verdict": "approve" | "request_changes", "summary": "concise reason"}\n```',
        external ? descriptionBlock : "",
        verifyCommandsBlock,
        repoInstructionsBlock,
      ].join("\n").trim();
    default:
      return [
        `Delivery loop action (${action.label}) for ${itemNoun} ${issueHeader}.${prBlock}${continuationNote}${operatorReplyBlock}`,
        `Reason: ${action.reason}`,
        descriptionBlock,
        prdBlock,
        verifyCommandsBlock,
        repoInstructionsBlock,
        publication,
        dispositionNote,
      ].join("\n").trim();
  }
}

export function buildDeliveryLoopEscalationComment(input: {
  issueKey: string;
  reason: string;
  source?: FactoryDeliveryLoopIssueSource;
}): string {
  const resumeGuidance = input.source === "github"
    ? "Resolve the escalation and re-dispatch or reopen this GitHub issue in Factory once ready to resume automated delivery."
    : input.source === "local_todo" || input.source === "local_brief"
      ? "Move this local work item back to active delivery in Factory once resolved to resume automated delivery."
      : input.source === "atlassian"
        ? "Move this issue back to its active workflow status in Jira once resolved to resume automated delivery (attempt budgets reset automatically on return)."
        : "Move this issue back to its active workflow state in Linear once resolved to resume automated delivery (attempt budgets reset automatically on return).";
  return [
    `**Factory Delivery Loop escalated ${input.issueKey} to Requires human**`,
    "",
    `Reason: ${input.reason}`,
    "",
    resumeGuidance,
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
  requireExistingThread?: boolean;
  readBoundWorktree?: () => Promise<{ threadId: string; worktreePath: string } | undefined>;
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
  const { workMode, prompt, hostLabel } = input;
  const bound = workMode === "worktree" && !input.existingThreadId && !input.requireExistingThread
    ? await input.readBoundWorktree?.()
    : undefined;
  const existingThreadId = input.existingThreadId ?? bound?.threadId;
  const existingWorktreePath = input.existingWorktreePath ?? bound?.worktreePath;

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

  if (input.requireExistingThread) {
    throw new Error("The adopted Factory thread's workspace is unavailable.");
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
  /** Unified tracker adapters (preferred). When omitted, legacy per-source deps are adapted automatically. */
  trackers?: Partial<Record<FactoryTrackerKind, FactoryTracker>>;
  linearClient?: FactoryDeliveryLoopLinearClient;
  /** Jira through Atlassian Rovo MCP v2; absent when no Atlassian connection is configured. */
  atlassianClient?: FactoryAtlassianClient;
  githubClient: FactoryDeliveryLoopGithubClient;
  githubIssuesClient?: FactoryWorkItemDagGithubClient;
  dagStore?: FactoryWorkItemDagStore;
  listLocalWorkItems?: (input: {
    projectKey: string;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    signal: AbortSignal;
  }) => Promise<HydratedLocalWorkItem[]>;
  resolveOpenPrAuthority?: (projectKey: string, policy?: FactoryPolicy) => Promise<DeliveryLoopPublication>;
  dispatchThread: (input: {
    projectKey: string;
    projectDir: string;
    workMode: "worktree" | "local";
    prompt: string;
    issue: FactoryDeliveryLoopIssueInput;
    action: FactoryDeliveryLoopPlannedAction;
    policy?: FactoryPolicy;
    reserveDispatch?: () => void;
    /** Existing owning thread reference to continue for worktree-backed fix/continuation turns. */
    existingThreadId?: string;
    /** Existing isolated worktree path bound to `existingThreadId`, when known. */
    existingWorktreePath?: string;
  }) => Promise<{
    placed?: boolean;
    blockReason?: FactoryPlacementBlockReason;
    blockDetail?: string;
    explanations?: FactoryPlacementExplanation[];
    heldBy?: FactoryPlacementHolder;
    threadId?: string;
    worktreePath?: string;
    hostLabel?: string;
    hostInstanceId?: string;
    machineId?: string;
    ownerProjectKey?: string;
    isContainedOutpost?: boolean;
    cpuCheckoutRequestId?: string;
    refineryEpoch?: number;
    reusedOwningThread?: boolean;
    dispatchKey?: string;
    /** A builder thread learned while settling an earlier dispatch. */
    recoveredOwningThread?: { threadId: string; worktreePath?: string };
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
    /** Sanitized Confluence PRD excerpts for the triage request; never part of the content fingerprint. */
    context?: string;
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

/**
 * Jira's issue search is eventually consistent: just after Factory moves an
 * issue, a search can still return the status it left. The sync merge treats
 * a status other than the one a row recorded as a person's move, so confirm
 * each such status with a per-issue read before the merge sees it. A
 * confirmed move keeps the search result; a stale one takes the fresh status.
 * A failed read keeps the search result and reports a warning.
 */
async function confirmJiraStatusMoves(input: {
  items: FactoryTrackerWorkItem[];
  persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
  tracker: CompositeFactoryTracker;
  projectKey: string;
  config: FactoryDeliveryLoopConfig;
  signal: AbortSignal;
  warnings: string[];
}): Promise<FactoryTrackerWorkItem[]> {
  if (input.items.length === 0) return input.items;
  const recorded = new Map<string, string>();
  for (const issue of input.persistedIssues) {
    if (issue.source === "atlassian" && issue.jiraStatusName) recorded.set(issue.id, issue.jiraStatusName);
  }
  if (recorded.size === 0) return input.items;
  const suspectIds = input.items
    .filter((item) => {
      const previous = recorded.get(item.id);
      const current = item.statusName?.trim();
      return Boolean(previous && current && !sameJiraStatusName(previous, current));
    })
    .map((item) => item.id);
  if (suspectIds.length === 0) return input.items;

  const confirmed = await input.tracker.fetchByIds({
    kind: "atlassian",
    projectKey: input.projectKey,
    ids: suspectIds,
    config: input.config,
    signal: input.signal,
  });
  input.warnings.push(...confirmed.warnings);
  const freshById = new Map(
    confirmed.items
      .filter((item) => Boolean(item.statusName?.trim()))
      .map((item) => [item.id, item] as const),
  );
  if (freshById.size === 0) return input.items;
  return input.items.map((item) => {
    const fresh = freshById.get(item.id);
    return fresh ? { ...item, state: fresh.state, statusName: fresh.statusName } : item;
  });
}

function trackerItemToHydratedLinearIssue(item: FactoryTrackerWorkItem): HydratedLinearIssue {
  return {
    id: item.id,
    key: item.key,
    title: item.title,
    ...(item.description ? { description: item.description } : {}),
    state: item.state,
    ...(item.statusName ? { statusName: item.statusName } : {}),
    labels: [...item.labels],
    ...(item.branchName ? { branchName: item.branchName } : {}),
    updatedAt: item.updatedAt,
    blockedBy: item.blockedBy.map((ref) => ({ id: ref.id, key: ref.key, state: ref.state })),
    ...(item.parent ? { parent: { id: item.parent.id, key: item.parent.key, state: item.parent.state } } : {}),
    ...(item.blocks && item.blocks.length > 0
      ? { blocks: item.blocks.map((ref) => ({ id: ref.id, key: ref.key, state: ref.state })) }
      : {}),
    ...(item.url ? { url: item.url } : {}),
    ...(item.relationsHydrated === false ? { relationsHydrated: false } : {}),
  };
}

function trackerItemToHydratedLocalWorkItem(item: FactoryTrackerWorkItem): HydratedLocalWorkItem {
  return {
    id: item.id,
    key: item.key,
    title: item.title,
    ...(item.description ? { description: item.description } : {}),
    source: item.source === "local_todo" ? "local_todo" : "local_brief",
    ...(item.sourceTodoId ? { sourceTodoId: item.sourceTodoId } : {}),
    ...(item.sourceThreadUrl ? { sourceThreadUrl: item.sourceThreadUrl } : {}),
    state: item.state,
    ...(item.forceStateOverride ? { forceStateOverride: true } : {}),
    labels: [...item.labels],
    ...(item.branchName ? { branchName: item.branchName } : {}),
    updatedAt: item.updatedAt,
    blockedBy: item.blockedBy.map((ref) => ({ id: ref.id, key: ref.key, state: ref.state })),
    ...(item.preflightStatus ? { preflightStatus: item.preflightStatus } : {}),
  };
}

function trackerItemToHydratedGithubWorkItem(item: FactoryTrackerWorkItem): HydratedGithubWorkItem {
  return {
    id: item.id,
    key: item.key,
    title: item.title,
    ...(item.description ? { description: item.description } : {}),
    kind: item.kind === "red_main" ? "red_main" : "issue",
    ...(item.url ? { externalUrl: item.url } : {}),
    ...(item.redMain ? { redMain: item.redMain } : {}),
    state: item.state,
    ...(item.forceStateOverride ? { forceStateOverride: true } : {}),
    labels: [...item.labels],
    updatedAt: item.updatedAt,
    ...(item.authorLogin ? { authorLogin: item.authorLogin } : {}),
    ...(item.authorAssociation ? { authorAssociation: item.authorAssociation } : {}),
    blockedBy: item.blockedBy.map((ref) => ({ id: ref.id, key: ref.key, state: ref.state })),
    ...(item.parent ? { parentId: item.parent.id, parentKey: item.parent.key } : {}),
  };
}

function createLegacyGithubIssuesTracker(
  client: FactoryWorkItemDagGithubClient,
): FactoryTracker {
  return {
    kind: "github",
    async fetchCandidates({ projectKey, policy, signal }) {
      const res = await client.fetchIssuesWithRelations({ projectKey, signal });
      const requiredLabels = policy?.intake.githubLabels;
      return {
        items: res.issues.map((issue) => hydratedGithubIssueToTrackerWorkItem(issue, {
          ...(requiredLabels && requiredLabels.length > 0 ? { requiredLabels } : {}),
        })),
        complete: res.complete,
        warnings: [],
      };
    },
    async fetchByIds({ projectKey, ids, signal }) {
      const wanted = new Set(ids.map((id) => id.trim()).filter(Boolean));
      const res = await client.fetchIssuesWithRelations({ projectKey, signal });
      return {
        items: res.issues
          .filter((issue) => wanted.has(issue.id) || wanted.has(issue.key))
          .map((issue) => hydratedGithubIssueToTrackerWorkItem(issue)),
        complete: res.complete,
        warnings: [],
      };
    },
    async transitionState() {},
    async postComment() {},
    async applyLabel() {},
  };
}

export function createFactoryDeliveryLoopOwnerWiring(deps: FactoryDeliveryLoopOwnerWiringDeps): {
  tracker: CompositeFactoryTracker;
  checkTrackerAvailability: (input: {
    projectKey: string;
    config?: FactoryDeliveryLoopConfig;
    signal?: AbortSignal;
  }) => Promise<FactoryDeliveryLoopTrackerAvailability>;
  syncProjectIssues: (input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    policy?: FactoryPolicy;
    signal: AbortSignal;
    persistToDag?: boolean;
  }) => Promise<FactoryDeliveryLoopSyncResult>;
  ports: FactoryDeliveryLoopLivePorts;
} {
  const now = deps.now ?? Date.now;

  const localTracker = deps.trackers?.local ?? (
    deps.listLocalWorkItems
    || deps.onLocalIssueTransition
    || deps.onLocalIssueEscalation
    || deps.onLocalIssueComment
    || deps.onLocalIssueLabel
      ? createLocalFactoryTracker({
        listLocalWorkItems: deps.listLocalWorkItems,
        onTransition: deps.onLocalIssueTransition,
        onEscalation: deps.onLocalIssueEscalation,
        onComment: deps.onLocalIssueComment,
        onLabel: deps.onLocalIssueLabel,
      })
      : createLocalFactoryTracker()
  );
  const githubTracker = deps.trackers?.github ?? (
    deps.githubIssuesClient ? createLegacyGithubIssuesTracker(deps.githubIssuesClient) : undefined
  );
  const linearTracker = deps.trackers?.linear ?? (
    deps.linearClient ? createLinearFactoryTracker(deps.linearClient) : undefined
  );

  const atlassianTracker = deps.trackers?.atlassian ?? (
    deps.atlassianClient ? createAtlassianFactoryTracker(deps.atlassianClient) : undefined
  );

  const compositeTracker = createCompositeFactoryTracker({
    local: localTracker,
    ...(githubTracker ? { github: githubTracker } : {}),
    ...(linearTracker ? { linear: linearTracker } : {}),
    ...(atlassianTracker ? { atlassian: atlassianTracker } : {}),
  });

  async function syncProjectIssues(input: {
    projectKey: string;
    config: FactoryDeliveryLoopConfig;
    persistedIssues: readonly FactoryDeliveryLoopIssueInput[];
    policy?: FactoryPolicy;
    signal: AbortSignal;
    persistToDag?: boolean;
  }): Promise<FactoryDeliveryLoopSyncResult> {
    if (input.signal.aborted) {
      const abortError = new Error("Factory delivery loop sync aborted.");
      abortError.name = "AbortError";
      throw abortError;
    }

    const fetched = await compositeTracker.fetchCandidates({
      projectKey: input.projectKey,
      config: input.config,
      persistedIssues: input.persistedIssues,
      ...(input.policy ? { policy: input.policy } : {}),
      signal: input.signal,
    });
    const warnings: string[] = [...fetched.warnings];

    const linearTrackerItems = fetched.itemsByKind.linear;
    const githubTrackerItems = fetched.itemsByKind.github;
    const localTrackerItems = fetched.itemsByKind.local;
    const atlassianTrackerItems = await confirmJiraStatusMoves({
      items: fetched.itemsByKind.atlassian,
      persistedIssues: input.persistedIssues,
      tracker: compositeTracker,
      projectKey: input.projectKey,
      config: input.config,
      signal: input.signal,
      warnings,
    });

    const enabledTrackers = resolveEnabledTrackers({
      config: input.config,
      policy: input.policy,
    });
    const linearTeamKey = input.config.linearTeamKey === undefined ? input.policy?.intake.linearTeam : input.config.linearTeamKey;
    const linearRequested = Boolean(
      enabledTrackers.includes("linear")
      && linearTeamKey
      && compositeTracker.adapters.linear,
    );
    const linearFailedHard = linearRequested && !fetched.succeededByKind.linear;
    const atlassianScope = resolveAtlassianScope(input.config, input.policy);
    const atlassianRequested = Boolean(
      enabledTrackers.includes("atlassian")
      && atlassianScope.projectKey
      && compositeTracker.adapters.atlassian,
    );
    const atlassianSucceeded = atlassianRequested && fetched.succeededByKind.atlassian;
    // An invalid JQL filter stops intake; report it like a failed read so
    // persisted rows stay and the operator sees Jira is not being read.
    const atlassianScopeInvalid = Boolean(
      atlassianScope.invalidJql
      && enabledTrackers.includes("atlassian")
      && compositeTracker.adapters.atlassian,
    );
    const atlassianFailedHard = (atlassianRequested && !fetched.succeededByKind.atlassian) || atlassianScopeInvalid;
    const atlassianIssues = atlassianTrackerItems.map(trackerItemToHydratedLinearIssue);
    const atlassianIssueCounts = fetched.atlassianIssueCounts;
    const jiraPrefix = atlassianScope.projectKey ? `${atlassianScope.projectKey}-` : undefined;
    // Project keys repeat across sites, so a row is only covered by this read
    // when it is on the site that was read: the configured one, or the one the
    // fetched issues name. With neither, no persisted row is provably covered.
    const atlassianReadSite = atlassianScope.site
      ?? (atlassianTrackerItems[0] ? parseAtlassianIssueId(atlassianTrackerItems[0].id)?.site : undefined);
    const atlassianSitePrefix = atlassianReadSite ? `atlassian:${atlassianReadSite}:` : undefined;
    // Like Linear: only a complete, unfiltered read of the configured project
    // may retire persisted Jira rows, and never rows from another project or site.
    const atlassianFullSync = atlassianSucceeded && fetched.completeByKind.atlassian && !atlassianScope.jql
      && input.persistedIssues.every((issue) => (
        issue.source !== "atlassian"
        || (
          jiraPrefix !== undefined
          && issue.key.toUpperCase().startsWith(jiraPrefix)
          && atlassianSitePrefix !== undefined
          && issue.id.startsWith(atlassianSitePrefix)
        )
      ));

    const linearIssues = linearTrackerItems.map(trackerItemToHydratedLinearIssue);
    const localWorkItems = localTrackerItems.map(trackerItemToHydratedLocalWorkItem);
    const githubWorkItems = githubTrackerItems.length > 0
      ? githubTrackerItems.map(trackerItemToHydratedGithubWorkItem)
      : undefined;
    const teamStatuses = fetched.linearWorkflowStatuses;
    const linearIssueCounts = fetched.linearIssueCounts;
    const fetchedLinearIssueIds = new Set(linearTrackerItems.map((item) => item.id));
    const linearSyncSucceeded = linearRequested && fetched.succeededByKind.linear;
    const linearProject = input.config.linearProjectId === undefined ? input.policy?.intake.linearProject : input.config.linearProjectId;
    const teamPrefix = linearTeamKey ? `${linearTeamKey.toUpperCase()}-` : undefined;
    // A complete project page says nothing about issues in other projects.
    // A team-wide list likewise cannot retire history from a previous team.
    const fullLinearSync = linearSyncSucceeded && fetched.completeByKind.linear && !linearProject
      && input.persistedIssues.every((issue) => (
        (issue.source !== undefined && issue.source !== "linear")
        || (teamPrefix !== undefined && issue.key.toUpperCase().startsWith(teamPrefix))
      ));
    const githubFullSync = fetched.completeByKind.github;

    const hasPersistedLocal = input.persistedIssues.some(
      (issue) => issue.source === "local_todo" || issue.source === "local_brief",
    );
    const hasPersistedGithub = input.persistedIssues.some(
      (issue) => issue.source === "github",
    );
    const hasPersistedLinear = input.persistedIssues.some(
      (issue) => issue.source === undefined || issue.source === "linear",
    );
    const hasPersistedAtlassian = input.persistedIssues.some(
      (issue) => issue.source === "atlassian",
    );
    // When Linear fails transiently, only short-circuit if no local or GitHub
    // items exist to hydrate; otherwise keep hydrating Local & GitHub while
    // preserving persisted Linear items (`fullLinearSync: false`) and keeping
    // the Linear warning so live ticks still fail closed.
    const hasNonLinearToHydrate = localWorkItems.length > 0
      || hasPersistedLocal
      || githubTrackerItems.length > 0
      || hasPersistedGithub
      || atlassianSucceeded
      || hasPersistedAtlassian;
    const unhydratedAtlassianIssueIds = new Set(
      atlassianTrackerItems.filter((item) => item.relationsHydrated === false).map((item) => item.id),
    );
    const trackerReadMeta = {
      // A fulfilled adapter may have returned an incomplete page. Defaults
      // include unconfigured trackers, but explicit selections require proof.
      trackerCoverage: {
        selected: enabledTrackers,
        explicit: input.config.enabledTrackers !== undefined || input.policy?.intake.trackers !== undefined,
        complete: fetched.completeByKind,
        linearScoped: Boolean(linearTeamKey),
        jiraScoped: Boolean(atlassianScope.projectKey),
      },
      ...(atlassianIssueCounts ? { atlassianIssueCounts } : {}),
      ...(atlassianFailedHard ? { atlassianReadFailed: true } : {}),
      fetchedAtlassianIssueIds: new Set(atlassianTrackerItems.map((item) => item.id)),
      ...(unhydratedAtlassianIssueIds.size > 0 ? { unhydratedAtlassianIssueIds } : {}),
    };
    if (linearFailedHard && !hasNonLinearToHydrate) {
      return {
        issues: [...input.persistedIssues],
        warnings,
        fullLinearSync: false,
        githubFullSync: false,
        linearReadFailed: true,
        ...trackerReadMeta,
      };
    }
    const hasAnyToHydrate = linearSyncSucceeded
      || hasNonLinearToHydrate
      || hasPersistedLinear;
    if (!hasAnyToHydrate) {
      return { issues: [...input.persistedIssues], warnings, fullLinearSync: false, githubFullSync: false, ...trackerReadMeta };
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
      ...githubTrackerItems.map((issue) => issue.id),
      ...atlassianIssues.map((issue) => issue.id),
    ]);
    const taskStatuses = new Map<string, ObservedDeliveryLoopTaskStatus>();
    if (deps.readTaskStatus) {
      for (const persisted of input.persistedIssues) {
        const isPersistedLocal = persisted.source === "local_todo" || persisted.source === "local_brief";
        const isPersistedGithub = persisted.source === "github" && !githubFullSync;
        const isPersistedLinear = (persisted.source === undefined || persisted.source === "linear") && !fullLinearSync;
        const isPersistedAtlassian = persisted.source === "atlassian" && !atlassianFullSync;
        if (
          !activeIds.has(persisted.id)
          && !isPersistedLocal
          && !isPersistedGithub
          && !isPersistedLinear
          && !isPersistedAtlassian
        ) continue;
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
        // Retired Linear rows still preserve history and running-task accounting.
        // A reply can only resume a Linear issue verified by the current intake read.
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
    const mergedIssues = mergeHydratedDeliveryLoopIssues({
      linearIssues,
      linearFullSync: fullLinearSync,
      localWorkItems,
      ...(githubWorkItems ? { githubWorkItems } : {}),
      githubFullSync,
      ...(atlassianRequested || hasPersistedAtlassian ? { atlassianIssues, atlassianFullSync } : {}),
      pullRequests,
      persistedIssues: input.persistedIssues,
      taskStatuses,
      ...(operatorReplies.size > 0 ? { operatorReplies } : {}),
      ...(teamStatuses ? { teamStatuses } : {}),
      now: syncNow,
    });

    const shouldHydrateDag = Boolean(
      deps.dagStore
      || githubTrackerItems.length > 0
      || linearTrackerItems.some((item) => Boolean(item.parent || (item.blocks && item.blocks.length > 0)))
      || atlassianTrackerItems.some((item) => Boolean(item.parent || (item.blocks && item.blocks.length > 0))),
    );
    const openPullRequests = pullRequests.filter((pr) => pr.state === "open");
    if (!shouldHydrateDag) {
      return {
        issues: mergedIssues,
        openPullRequests,
        warnings,
        fullLinearSync,
        githubFullSync,
        ...(linearIssueCounts ? { linearIssueCounts } : {}),
        fetchedLinearIssueIds,
        ...(linearFailedHard ? { linearReadFailed: true } : {}),
        ...trackerReadMeta,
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
      linearTrackerItems,
      linearFullSync: fullLinearSync,
      githubTrackerItems,
      githubFullSync,
      atlassianTrackerItems,
      atlassianFullSync,
      localTrackerItems,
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

    const observedActiveTaskIds = [...taskStatuses.entries()]
      .filter(([, observed]) => observed.status === "running")
      .map(([taskId]) => taskId);

    return {
      issues: dagHydrated.issues,
      openPullRequests,
      warnings,
      fullLinearSync,
      githubFullSync,
      readyFrontIds: dagHydrated.readyFrontIds,
      ...(linearIssueCounts ? { linearIssueCounts } : {}),
      fetchedLinearIssueIds,
      ...(linearFailedHard ? { linearReadFailed: true } : {}),
      ...trackerReadMeta,
      ...(observedActiveTaskIds.length > 0 ? { observedActiveTaskIds } : {}),
      ...(canDeferCommit
        ? {
          commitDagSync: () => {
            const committed = hydrateDeliveryLoopGraphToDag({
              projectKey: input.projectKey,
              dagStore: deps.dagStore,
              persist: true,
              linearTrackerItems,
              linearFullSync: fullLinearSync,
              githubTrackerItems,
              githubFullSync,
              atlassianTrackerItems,
              atlassianFullSync,
              localTrackerItems,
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
      const controller = new AbortController();
      return await compositeTracker.transitionState({
        projectKey,
        issueId,
        issueKey,
        ...(source ? { source } : {}),
        ...(sourceTodoId ? { sourceTodoId } : {}),
        ...(teamKey ? { teamKey } : {}),
        ...(previousState ? { previousState } : {}),
        nextState,
        reason,
        signal: controller.signal,
      });
    },
    postEscalationComment: async ({ projectKey, issueId, issueKey, source, sourceTodoId, reason }) => {
      const controller = new AbortController();
      await compositeTracker.postComment({
        projectKey,
        issueId,
        issueKey,
        ...(source ? { source } : {}),
        ...(sourceTodoId ? { sourceTodoId } : {}),
        body: buildDeliveryLoopEscalationComment({ issueKey, reason, ...(source ? { source } : {}) }),
        isEscalation: true,
        escalationReason: reason,
        signal: controller.signal,
      });
    },
    postIssueComment: async ({ projectKey, issueId, issueKey, source, sourceTodoId, body }) => {
      const controller = new AbortController();
      await compositeTracker.postComment({
        projectKey,
        issueId,
        issueKey,
        ...(source ? { source } : {}),
        ...(sourceTodoId ? { sourceTodoId } : {}),
        body,
        signal: controller.signal,
      });
    },
    applyIssueLabel: async ({ projectKey, issueId, issueKey, source, sourceTodoId, label, duplicateOf }) => {
      if (!label && !duplicateOf) return;
      const controller = new AbortController();
      await compositeTracker.applyLabel({
        projectKey,
        issueId,
        issueKey,
        ...(source ? { source } : {}),
        ...(sourceTodoId ? { sourceTodoId } : {}),
        ...(label ? { label } : {}),
        ...(duplicateOf ? { duplicateOf } : {}),
        signal: controller.signal,
      });
    },
    ...(deps.triageIssue ? {
      triageIssue: async ({ projectKey, issue, existingIssues, specNeededThreshold, config, policy }) => {
        const context = await readPrdPromptContext(deps.atlassianClient, {
          ...(config ? { config } : {}),
          ...(policy ? { policy } : {}),
          issue,
        });
        return await deps.triageIssue!({
          projectKey,
          issue,
          existingIssues,
          specNeededThreshold,
          ...(context ? { context } : {}),
        });
      },
    } : {}),
    ...(deps.createSubtasks ? {
      createSubtasks: async ({ projectKey, parentIssue, subtasks }) =>
        await deps.createSubtasks!({
          projectKey,
          parentIssue,
          subtasks,
        }),
    } : {}),
    dispatchTask: async ({ projectKey, action, issue, policy, config, reserveDispatch }) => {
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
      const prdContext = await readPrdPromptContext(deps.atlassianClient, {
        ...(config ? { config } : {}),
        ...(policy ? { policy } : {}),
        issue,
      });
      const openPrAuthority = isWorktreeAction ? await deps.resolveOpenPrAuthority?.(projectKey, policy) : undefined;
      const prompt = buildDeliveryLoopDispatchPrompt({
        action,
        issue,
        openPrAuthority,
        ...(policy ? { policy } : {}),
        ...(prdContext ? { prdContext } : {}),
        ...(config ? { ownerLogins: config.ownerLogins } : {}),
      });
      const result = await deps.dispatchThread({
        projectKey,
        projectDir,
        workMode,
        prompt,
        issue,
        action,
        reserveDispatch,
        ...(policy ? { policy } : {}),
        ...(existingThreadId ? { existingThreadId } : {}),
        ...(existingWorktreePath ? { existingWorktreePath } : {}),
      });
      if (result.placed === false) {
        return {
          placed: false,
          ...(result.blockReason ? { blockReason: result.blockReason } : {}),
          ...(result.blockDetail ? { blockDetail: result.blockDetail } : {}),
          ...(result.explanations ? { explanations: result.explanations } : {}),
          ...(result.heldBy ? { heldBy: result.heldBy } : {}),
          // An earlier dispatch was confirmed. Saving it is all that this check does for the item.
          ...(result.dispatchKey ? { dispatchKey: result.dispatchKey } : {}),
          ...(result.recoveredOwningThread
            ? {
              owningThreadId: result.recoveredOwningThread.threadId,
              ...(result.recoveredOwningThread.worktreePath
                ? { owningWorktreePath: result.recoveredOwningThread.worktreePath }
                : {}),
            }
            : {}),
        };
      }
      if (!result.threadId) {
        throw new Error(`Factory delivery loop dispatch for ${issue.key} returned neither a threadId nor a placement block.`);
      }
      return {
        placed: true,
        taskId: result.threadId,
        ...(result.hostLabel ? { hostLabel: result.hostLabel } : {}),
        ...(result.hostInstanceId ? { hostInstanceId: result.hostInstanceId } : {}),
        ...(result.machineId ? { machineId: result.machineId } : {}),
        ...(result.ownerProjectKey ? { ownerProjectKey: result.ownerProjectKey } : {}),
        ...(result.isContainedOutpost !== undefined ? { isContainedOutpost: result.isContainedOutpost } : {}),
        ...(result.cpuCheckoutRequestId ? { cpuCheckoutRequestId: result.cpuCheckoutRequestId } : {}),
        ...(result.refineryEpoch !== undefined ? { refineryEpoch: result.refineryEpoch } : {}),
        ...(result.dispatchKey ? { dispatchKey: result.dispatchKey } : {}),
        ...(result.explanations ? { explanations: result.explanations } : {}),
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

  return {
    tracker: compositeTracker,
    checkTrackerAvailability: (input) => compositeTracker.checkAvailability(input),
    syncProjectIssues,
    ports,
  };
}
