/**
 * Adapts the kit's coalesced `NormalizedThread` (built by
 * `reduceNormalizedThread`) into PwrAgent's legacy `AppServerThreadReplay`
 * shape — the view-model the renderer + persistence still speak today.
 *
 * Production replay uses this adapter for kit plan updates and shell command
 * details. The replay host still owns transcript identity and timing. The
 * KTD-P3 parity tests also run the adapter over complete kit event streams.
 */
import type {
  NormalizedActivityEntry,
  NormalizedMessageEntry,
  NormalizedPlanEntry,
  NormalizedThread,
  NormalizedThreadActivity,
  NormalizedToolCall,
  NormalizedToolStatus,
} from "@pwrdrvr/agent-core";
import type {
  ReducedNormalizedReasoningEntry,
  ReducedNormalizedThread,
} from "./normalized-thread-reducer.js";
import type {
  AppServerThreadActivityDetail,
  AppServerThreadActivityStatus,
  AppServerThreadEntry,
  AppServerThreadMessage,
  AppServerThreadPlanStep,
  AppServerThreadReplay,
  AppServerThreadStatus,
} from "@pwragent/shared/contracts/normalized-app-server";

export function normalizedThreadToReplay(
  thread: NormalizedThread | ReducedNormalizedThread,
): AppServerThreadReplay {
  const entries: AppServerThreadEntry[] = thread.entries.map((entry) => {
    if (entry.type === "message") {
      return messageEntryToReplay(entry);
    }
    if (entry.type === "reasoning") {
      return reasoningEntryToReplay(entry);
    }
    if (entry.type === "activity") {
      return activityEntryToReplay(entry);
    }
    return planEntryToReplay(entry);
  });

  const messages: AppServerThreadMessage[] = thread.messages.map((m) => ({
    id: m.id,
    role: m.role === "system" ? "assistant" : m.role,
    text: m.text,
  }));

  return {
    entries,
    messages,
    ...(thread.lastUserMessage !== undefined
      ? { lastUserMessage: thread.lastUserMessage }
      : {}),
    ...(thread.lastAssistantMessage !== undefined
      ? { lastAssistantMessage: thread.lastAssistantMessage }
      : {}),
    pagination: { supportsPagination: false, hasPreviousPage: false },
    threadStatus: threadStatus(thread.status),
  };
}

function messageEntryToReplay(entry: NormalizedMessageEntry): AppServerThreadEntry {
  return {
    type: "message",
    id: entry.id,
    role: entry.role === "system" ? "assistant" : entry.role,
    text: entry.text,
  };
}

function reasoningEntryToReplay(entry: ReducedNormalizedReasoningEntry): AppServerThreadEntry {
  return {
    type: "reasoning",
    id: entry.id,
    summary: entry.summary,
    content: entry.content,
    ...(entry.status ? { status: entry.status } : {}),
  };
}

function activityEntryToReplay(entry: NormalizedActivityEntry): AppServerThreadEntry {
  return {
    type: "activity",
    id: entry.id,
    summary: entry.summary,
    ...(entry.status ? { status: activityStatus(entry.status) } : {}),
    details: entry.toolCalls.map(normalizedToolCallToReplayDetail),
  };
}

function planEntryToReplay(entry: NormalizedPlanEntry): AppServerThreadEntry {
  const steps: AppServerThreadPlanStep[] = entry.steps.map((s) => ({
    step: s.step,
    status: s.status,
  }));
  return {
    type: "plan",
    id: entry.id,
    ...(entry.explanation !== undefined ? { explanation: entry.explanation } : {}),
    ...(entry.markdown !== undefined ? { markdown: entry.markdown } : {}),
    steps,
  };
}

export function normalizedToolCallToReplayDetail(tool: NormalizedToolCall): AppServerThreadActivityDetail {
  // NOTE: the in-tree normalizer keeps tool status on the ACTIVITY entry, not
  // the detail (detail has no `status`), so we deliberately don't set it here.
  //
  // The file the tool read/wrote/touched, from the kit's `locations` (added in
  // agent-core 0.2.0 per agent-kit#1) — mirrors the in-tree detail `path`.
  const path = tool.locations?.[0]?.path;
  // Surface the command faithfully when the kit gives us one. agent-acp 0.11.0
  // no longer conflates a read's title into `command`, so we can trust it.
  return {
    id: tool.id,
    kind: detailKind(tool.kind),
    label: tool.label,
    ...(path !== undefined ? { path } : {}),
    ...(tool.command
      ? {
          command: {
            displayCommand: tool.command.displayCommand,
            ...(tool.command.rawCommand !== undefined
              ? { rawCommand: tool.command.rawCommand }
              : {}),
            ...(tool.command.cwd !== undefined ? { cwd: tool.command.cwd } : {}),
            ...(tool.command.output !== undefined ? { output: tool.command.output } : {}),
            ...(tool.command.exitCode !== undefined
              ? { exitCode: tool.command.exitCode }
              : {}),
          },
        }
      : {}),
    ...(tool.fileDiff
      ? {
          fileDiff: {
            kind: tool.fileDiff.kind,
            diff: tool.fileDiff.diff,
            additions: tool.fileDiff.additions,
            removals: tool.fileDiff.removals,
          },
        }
      : {}),
  };
}

function detailKind(kind: NormalizedToolCall["kind"]): AppServerThreadActivityDetail["kind"] {
  if (kind === "command") return "command";
  if (kind === "write") return "write";
  return "read";
}

function activityStatus(status: NormalizedToolStatus): AppServerThreadActivityStatus {
  return status === "pending" ? "in_progress" : status;
}

function threadStatus(status: NormalizedThreadActivity | undefined): AppServerThreadStatus {
  if (status === "active") return "active";
  if (status === "unknown") return "unknown";
  return "idle";
}
