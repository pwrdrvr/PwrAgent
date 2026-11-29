import { readFileSync } from "node:fs";
import type {
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadReplay,
  AppServerThreadTurnStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import { extractThreadReplayFromReadResult } from "@pwragent/owner-core/codex-app-server/client";
import { AcpSessionReplayNormalizer } from "../../acp/acp-session-normalizer";
import {
  ClaudeTranscriptHistory,
  type ClaudeHistoryLine,
} from "../../claude/claude-transcript-history";

export type ParityProviderKind = "codex" | "claude" | "acp-v1" | "acp-v2";

export type RecordedParityNdjsonLine = {
  provider: ParityProviderKind;
  seq: number;
  ts: number;
  frame: Record<string, unknown>;
};

export type ThreadReplayGrammarViolation = {
  rule:
    | "entry-ids-unique"
    | "messages-backed-by-entries"
    | "last-user-message-consistent"
    | "last-assistant-message-consistent"
    | "turn-status-valid"
    | "activity-details-well-formed"
    | "non-empty-replay";
  detail: string;
};

export type CanonicalParityProjection = {
  threadStatus: AppServerThreadReplay["threadStatus"];
  turnStatuses: AppServerThreadTurnStatus[];
  messages: Array<{ role: "user" | "assistant"; text: string }>;
  lastUserMessage?: string;
  lastAssistantMessage?: string;
  entryTypes: AppServerThreadEntry["type"][];
  activityStatuses: Array<string>;
  planSteps: Array<{ step: string; status: string }>;
};

const VALID_TURN_STATUSES = new Set<AppServerThreadTurnStatus>([
  "in_progress",
  "completed",
  "interrupted",
  "failed",
]);

export function parseRecordedParityNdjson(raw: string): RecordedParityNdjsonLine[] {
  const lines: RecordedParityNdjsonLine[] = [];
  for (const [index, rawLine] of raw.split(/\r?\n/).entries()) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parsed = JSON.parse(trimmed) as RecordedParityNdjsonLine;
    if (!parsed || typeof parsed !== "object" || typeof parsed.provider !== "string") {
      throw new Error(`Invalid NDJSON parity record on line ${index + 1}`);
    }
    lines.push(parsed);
  }
  return lines.sort((a, b) => a.seq - b.seq);
}

export function loadRecordedParityFixture(filePath: string): RecordedParityNdjsonLine[] {
  return parseRecordedParityNdjson(readFileSync(filePath, "utf8"));
}

/**
 * Replay a recorded NDJSON fixture for one provider through PwrAgent's real
 * production transcript normalizer.
 */
export function replayRecordedParityProvider(
  lines: readonly RecordedParityNdjsonLine[],
  provider: ParityProviderKind,
): AppServerThreadReplay {
  const matching = lines.filter((line) => line.provider === provider);
  if (matching.length === 0) {
    throw new Error(`No recorded parity frames found for provider "${provider}"`);
  }

  if (provider === "codex") {
    // The final `thread/read` frame carries the full Codex read snapshot.
    const readFrame = matching.findLast((entry) => entry.frame.method === "thread/read");
    if (!readFrame || !readFrame.frame.result) {
      throw new Error("Codex parity fixture is missing a thread/read result frame");
    }
    return extractThreadReplayFromReadResult(readFrame.frame.result, {
      threadId: typeof readFrame.frame.threadId === "string"
        ? readFrame.frame.threadId
        : "codex-thread-1",
    });
  }

  if (provider === "claude") {
    const history = new ClaudeTranscriptHistory();
    const claudeLines: ClaudeHistoryLine[] = [];
    let threadStatus: "active" | "idle" = "idle";
    for (const entry of matching) {
      if (entry.frame.kind === "thread_status") {
        threadStatus = entry.frame.status === "active" ? "active" : "idle";
        continue;
      }
      claudeLines.push(entry.frame as unknown as ClaudeHistoryLine);
    }
    history.apply(claudeLines);
    const entries = history.entries();
    const messages = entries.filter(
      (entry): entry is AppServerThreadMessageEntry => entry.type === "message",
    );
    return {
      entries,
      messages,
      lastUserMessage: messages.findLast((message) => message.role === "user")?.text,
      lastAssistantMessage: messages.findLast((message) => message.role === "assistant")?.text,
      pagination: { supportsPagination: false, hasPreviousPage: false },
      threadStatus,
    };
  }

  // ACP v1 or ACP v2
  const normalizer = new AcpSessionReplayNormalizer();
  let replay = normalizer.replay();
  for (const entry of matching) {
    replay = normalizer.apply({
      sessionId: `${provider}-session-1`,
      update: entry.frame,
      receivedAt: entry.ts,
    });
  }
  return replay;
}

/**
 * Validate structural and lifecycle invariants that every normalized
 * `AppServerThreadReplay` must satisfy regardless of provider.
 */
export function checkThreadReplayGrammar(
  replay: AppServerThreadReplay,
  options: { requireNonEmpty?: boolean } = {},
): ThreadReplayGrammarViolation[] {
  const violations: ThreadReplayGrammarViolation[] = [];
  if (options.requireNonEmpty !== false && replay.entries.length === 0) {
    violations.push({
      rule: "non-empty-replay",
      detail: "Replay produced zero entries",
    });
  }

  const seenIds = new Set<string>();
  const messageEntriesById = new Map<string, AppServerThreadMessageEntry>();
  for (const entry of replay.entries) {
    if (seenIds.has(entry.id)) {
      violations.push({
        rule: "entry-ids-unique",
        detail: `Duplicate entry id "${entry.id}"`,
      });
    }
    seenIds.add(entry.id);

    if (entry.turn?.status && !VALID_TURN_STATUSES.has(entry.turn.status)) {
      violations.push({
        rule: "turn-status-valid",
        detail: `Invalid turn status "${String(entry.turn.status)}" on entry "${entry.id}"`,
      });
    }

    if (entry.type === "message") {
      messageEntriesById.set(entry.id, entry);
    } else if (entry.type === "activity") {
      if (!entry.summary.trim()) {
        violations.push({
          rule: "activity-details-well-formed",
          detail: `Activity "${entry.id}" has empty summary`,
        });
      }
      for (const detail of entry.details) {
        if (!detail.id.trim() || !detail.label.trim()) {
          violations.push({
            rule: "activity-details-well-formed",
            detail: `Activity "${entry.id}" has malformed detail "${detail.id}"`,
          });
        }
      }
    }
  }

  for (const message of replay.messages) {
    const entry = messageEntriesById.get(message.id);
    if (!entry || entry.role !== message.role || entry.text !== message.text) {
      violations.push({
        rule: "messages-backed-by-entries",
        detail: `Replay message "${message.id}" is missing or inconsistent with entries`,
      });
    }
  }

  const expectedLastUser = replay.messages.findLast((m) => m.role === "user")?.text;
  if (replay.lastUserMessage !== expectedLastUser) {
    violations.push({
      rule: "last-user-message-consistent",
      detail: `lastUserMessage "${replay.lastUserMessage ?? ""}" !== "${expectedLastUser ?? ""}"`,
    });
  }
  const expectedLastAssistant = replay.messages.findLast((m) => m.role === "assistant")?.text;
  if (replay.lastAssistantMessage !== expectedLastAssistant) {
    violations.push({
      rule: "last-assistant-message-consistent",
      detail: `lastAssistantMessage "${replay.lastAssistantMessage ?? ""}" !== "${expectedLastAssistant ?? ""}"`,
    });
  }

  return violations;
}

/**
 * Project a normalized replay into a canonical provider-independent view
 * (stripping unstable IDs and timestamps) for cross-provider parity checks.
 */
export function canonicalizeReplayForParity(
  replay: AppServerThreadReplay,
): CanonicalParityProjection {
  const turnStatusById = new Map<string, AppServerThreadTurnStatus>();
  const activityStatuses: string[] = [];
  const planSteps: Array<{ step: string; status: string }> = [];
  for (const entry of replay.entries) {
    if (entry.turn?.status) {
      turnStatusById.set(entry.turn.id, entry.turn.status);
    }
    if (entry.type === "activity") {
      activityStatuses.push(entry.status ?? "completed");
    } else if (entry.type === "plan") {
      for (const step of entry.steps) {
        planSteps.push({ step: step.step.trim(), status: step.status });
      }
    }
  }
  return {
    threadStatus: replay.threadStatus,
    turnStatuses: [...turnStatusById.values()],
    messages: replay.messages.map((message) => ({
      role: message.role,
      text: message.text.trim(),
    })),
    ...(replay.lastUserMessage !== undefined ? { lastUserMessage: replay.lastUserMessage.trim() } : {}),
    ...(replay.lastAssistantMessage !== undefined
      ? { lastAssistantMessage: replay.lastAssistantMessage.trim() }
      : {}),
    entryTypes: replay.entries.map((entry) => entry.type),
    activityStatuses,
    planSteps,
  };
}
