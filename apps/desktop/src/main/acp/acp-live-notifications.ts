import { antigravityScheduleLabel } from "./antigravity-schedules";
import { TOOL_DETAILS_UNAVAILABLE_LABEL } from "@pwragent/shared/tool-activity-burst";
import {
  type AppServerNotification,
  type AppServerThreadActivityEntry,
  type AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  isAcpModelProgressUpdate,
  isAcpRetryStateUpdateKind,
  isAcpUsageUpdateKind,
  readAcpContentText,
  readAcpTopicTitle,
} from "./acp-session-normalizer";
import {
  type AcpProviderTool,
  isGenericShellToolTitle,
  readAcpMcpToolLabel,
  readAcpMcpToolName,
  readAcpProviderTool,
  readAcpToolCommand,
  readAcpToolContentCommand,
  readAcpToolDescription,
  readAcpToolInvocation,
  readAcpWebFetchUrl,
  readAcpWebSearch,
  unwrapAutomaticAcpCommand,
  unwrapAutomaticAcpTitle,
} from "./acp-command-extraction.js";
import { sanitizeAcpToolOutput } from "./acp-tool-output.js";
import { isGrokExitPlanCall } from "./grok-exit-plan.js";
import { extractAcpToolImageParts } from "./acp-tool-images.js";
import { type ReadAcpFileEditOptions, readAcpFileEdit } from "./acp-file-edit.js";
import { type AcpFileRead, fileBaseName, readAcpFileRead } from "./acp-file-read.js";
import {
  formatAcpInvokeSubAgentLabel,
  readAcpInvokeSubAgentDetails,
} from "./acp-subagents.js";
import {
  foldAcpTurnUsage,
  readAcpUsageEnvelope,
  type AcpTokenUsage,
  type AcpUsageEnvelope,
} from "./acp-usage.js";
import {
  parseAcpCompactionUpdate,
  parseAcpNoticeUpdate,
  parseAcpUsageUpdateCost,
  parseAcpV2PlanUpdate,
  parseAcpV2TerminalUpdate,
  type AcpUsageCost,
} from "./acp-protocol-schemas.js";

/**
 * Turns an ACP provider's model retries into the stream-notice signals Codex
 * produces: an `error` with `willRetry` per attempt, then `turn/recovered` on
 * the first model output after one. Grok sends `retry_state`; its first output
 * after a retry is often a thought that the transcript hides, so recovery has
 * to be judged here, from the raw update, not by the renderer.
 */
export class AcpModelRetryTracker {
  private readonly retryingTurns = new Set<string>();

  observe(params: {
    backendId: string;
    threadId: string;
    turnId: string;
    update: Record<string, unknown>;
  }): AppServerNotification | undefined {
    const key = retryTurnKey(params);
    const kind = readKind(params.update);
    if (isAcpRetryStateUpdateKind(kind)) {
      this.retryingTurns.add(key);
      const attempt = readFiniteNumber(params.update, "attempt");
      const maxRetries =
        readFiniteNumber(params.update, "max_retries")
        ?? readFiniteNumber(params.update, "maxRetries");
      const reason = readString(params.update, "reason")?.trim();
      const details = attempt === undefined
        ? undefined
        : maxRetries === undefined
          ? `Attempt ${attempt}.`
          : `Attempt ${attempt} of ${maxRetries}.`;
      return {
        method: "error",
        params: {
          threadId: params.threadId,
          turnId: params.turnId,
          willRetry: true,
          error: {
            message: reason || "The model request failed.",
            ...(details ? { additionalDetails: details } : {}),
          },
        },
      };
    }
    if (
      !this.retryingTurns.has(key)
      || !isAcpModelProgressUpdate(kind, params.update)
    ) {
      return undefined;
    }
    this.retryingTurns.delete(key);
    return {
      method: "turn/recovered",
      params: { threadId: params.threadId, turnId: params.turnId },
    };
  }

  clearTurn(params: { backendId: string; threadId: string; turnId: string }): void {
    this.retryingTurns.delete(retryTurnKey(params));
  }
}

function retryTurnKey(params: {
  backendId: string;
  threadId: string;
  turnId: string;
}): string {
  return JSON.stringify([params.backendId, params.threadId, params.turnId]);
}

function readFiniteNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * ACP frequently sends the useful title/input in `tool_call`, then reports
 * completion as a sparse `tool_call_update` containing only the id and status.
 * Keep that provider-shaped lifecycle at the ACP boundary so every downstream
 * consumer receives one normalized item with the best metadata seen so far.
 *
 * This is presentation state only. Raw ACP updates still go to the replay
 * normalizer/rollout store unchanged, which keeps the transcript inspectable.
 */
/**
 * Normalized file-read metadata attached to resolved live updates so live
 * labels preserve prior paths and line bounds across sparse or nullish
 * follow-up updates the same way `AcpSessionReplayNormalizer` does.
 */
const resolvedFileReads = new WeakMap<Record<string, unknown>, AcpFileRead>();
const resolvedToolImages = new WeakMap<Record<string, unknown>, AppServerThreadImagePart[]>();

export class AcpLiveToolUpdateResolver {
  private readonly activeUpdates = new Map<string, Record<string, unknown>>();
  private anonymousToolSequence = 0;
  private readonly deferredTerminalUpdateKeys = new Set<string>();
  private readonly terminalUpdates = new Map<string, Record<string, unknown>>();
  private readonly providerTools = new Map<string, AcpProviderTool>();
  private readonly fileReads = new Map<string, AcpFileRead>();
  private readonly toolImages = new Map<string, AppServerThreadImagePart[]>();
  private readonly toolImageUrls = new Map<string, Set<string>>();
  private readonly terminalMetadata = new Map<string, { command?: string; cwd?: string }>();

  resolve(params: {
    backendId: string;
    threadId: string;
    turnId?: string;
    update: Record<string, unknown>;
  }): Record<string, unknown> | undefined {
    const kind = readKind(params.update);
    if (kind !== "tool_call" && kind !== "tool_call_update") {
      return params.update;
    }

    const toolCallId = readAcpToolCallId(params.update);
    if (!toolCallId) {
      // A provider omitted the only stable lifecycle key. Preserve each live
      // observation rather than collapsing different malformed calls onto the
      // same "tool" row; the durable raw update remains the inspectable source
      // of truth after this process exits.
      this.anonymousToolSequence += 1;
      return {
        ...params.update,
        itemId: `pwragent:anonymous-acp-tool:${this.anonymousToolSequence}`,
      };
    }

    const key = [
      params.backendId,
      params.threadId,
      params.turnId ?? "no-turn",
      toolCallId,
    ].join("\0");
    const terminal = this.terminalUpdates.get(key);
    const resolved = mergeAcpLiveToolUpdates(
      this.activeUpdates.get(key) ?? terminal,
      params.update,
    );
    if (terminal) {
      // Once the provider has made a call terminal, a delayed start can still
      // enrich its title/input, but must never turn the existing row back into
      // an in-progress operation.
      resolved.status = normalizeAcpToolStatus(readString(terminal, "status"));
    }
    const rawName = readString(params.update, "name");
    const declared =
      readAcpProviderTool(params.update)
      ?? (rawName === "read_file"
        ? { name: rawName, kind: "read" }
        : rawName === "list_dir"
          ? { name: rawName, kind: "list" }
          : undefined);
    if (declared) {
      const previousTool = this.providerTools.get(key);
      this.providerTools.set(key, {
        ...previousTool,
        ...(declared.name ? { name: declared.name } : {}),
        ...(declared.label ? { label: declared.label } : {}),
        ...(declared.kind ? { kind: declared.kind } : {}),
      });
    }
    const providerTool = this.providerTools.get(key);
    const previousFileRead = this.fileReads.get(key);
    const fileRead = readAcpFileRead(params.update, providerTool, previousFileRead)
      ?? previousFileRead;
    if (fileRead) {
      this.fileReads.set(key, fileRead);
      resolvedFileReads.set(resolved, fileRead);
    }
    const incomingImages = extractAcpToolImageParts(
      params.update,
      unwrapAutomaticAcpTitle(readString(resolved, "title")),
    );
    let mergedImages = this.toolImages.get(key);
    if (incomingImages.length > 0) {
      let seen = this.toolImageUrls.get(key);
      if (!seen) {
        seen = new Set<string>();
        this.toolImageUrls.set(key, seen);
      }
      const added: AppServerThreadImagePart[] = [];
      for (const image of incomingImages) {
        if (seen.has(image.url)) {
          continue;
        }
        seen.add(image.url);
        added.push(image);
      }
      if (added.length > 0) {
        mergedImages = mergedImages ? [...mergedImages, ...added] : added;
        this.toolImages.set(key, mergedImages);
      }
    }
    if (mergedImages?.length) {
      resolvedToolImages.set(resolved, mergedImages);
    }
    if (isTerminalToolStatus(resolved.status)) {
      this.activeUpdates.delete(key);
      this.rememberTerminalUpdate(key, resolved);

      const isMeaningful = hasMeaningfulAcpToolMetadata(resolved);
      if (!terminal && !isMeaningful) {
        // A sparse terminal can arrive before its rich `tool_call`. Hold the
        // generic completion until that call arrives or the turn ends, rather
        // than sending a generic update that delivery dedupe cannot correct.
        this.deferredTerminalUpdateKeys.add(key);
        return undefined;
      }
      if (this.deferredTerminalUpdateKeys.has(key) && !isMeaningful) {
        return undefined;
      }
      this.deferredTerminalUpdateKeys.delete(key);
    } else {
      this.activeUpdates.set(key, resolved);
    }
    return resolved;
  }

  drainDeferredTerminalUpdates(params: {
    backendId: string;
    threadId: string;
    turnId: string;
  }): Record<string, unknown>[] {
    const prefix = [params.backendId, params.threadId, params.turnId].join("\0");
    const updates: Record<string, unknown>[] = [];
    for (const key of this.deferredTerminalUpdateKeys) {
      if (!key.startsWith(`${prefix}\0`)) {
        continue;
      }
      const update = this.terminalUpdates.get(key);
      if (update) {
        updates.push(update);
      }
      this.deferredTerminalUpdateKeys.delete(key);
    }
    return updates;
  }

  resolveTerminalUpdate(params: {
    backendId: string;
    threadId: string;
    turnId?: string;
    update: Record<string, unknown>;
  }): Record<string, unknown> {
    if (readKind(params.update) !== "terminal_update") {
      return params.update;
    }
    const parsed = parseAcpV2TerminalUpdate(params.update);
    if (!parsed || parsed.kind !== "terminal_update") {
      return params.update;
    }
    const key = [
      params.backendId,
      params.threadId,
      params.turnId ?? "no-turn",
      parsed.terminalId,
    ].join("\0");
    const previous = this.terminalMetadata.get(key);
    const command =
      parsed.command === undefined
        ? previous?.command
        : (parsed.command ?? undefined);
    const cwd =
      parsed.cwd === undefined
        ? previous?.cwd
        : (parsed.cwd ?? undefined);
    const isTerminal =
      (parsed.exitCode !== undefined && parsed.exitCode !== null)
      || Boolean(parsed.signal);
    if (isTerminal) {
      this.terminalMetadata.delete(key);
    } else if (command || cwd) {
      this.terminalMetadata.delete(key);
      this.terminalMetadata.set(key, {
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
      });
      while (this.terminalMetadata.size > 512) {
        const oldest = this.terminalMetadata.keys().next().value;
        if (typeof oldest !== "string") {
          break;
        }
        this.terminalMetadata.delete(oldest);
      }
    }
    if (
      (parsed.command !== undefined || !command)
      && (parsed.cwd !== undefined || !cwd)
    ) {
      return params.update;
    }
    return {
      ...params.update,
      ...(parsed.command === undefined && command ? { command } : {}),
      ...(parsed.cwd === undefined && cwd ? { cwd } : {}),
    };
  }

  clearTurn(params: {
    backendId: string;
    threadId: string;
    turnId: string;
  }): void {
    const prefix = [params.backendId, params.threadId, params.turnId].join("\0");
    for (const key of this.activeUpdates.keys()) {
      if (key.startsWith(`${prefix}\0`)) {
        this.activeUpdates.delete(key);
      }
    }
    for (const key of this.deferredTerminalUpdateKeys) {
      if (key.startsWith(`${prefix}\0`)) {
        this.deferredTerminalUpdateKeys.delete(key);
      }
    }
    for (const key of this.terminalUpdates.keys()) {
      if (key.startsWith(`${prefix}\0`)) {
        this.terminalUpdates.delete(key);
      }
    }
    for (const key of this.providerTools.keys()) {
      if (key.startsWith(`${prefix}\0`)) {
        this.providerTools.delete(key);
      }
    }
    for (const key of this.fileReads.keys()) {
      if (key.startsWith(`${prefix}\0`)) {
        this.fileReads.delete(key);
      }
    }
    for (const key of this.toolImages.keys()) {
      if (key.startsWith(`${prefix}\0`)) {
        this.toolImages.delete(key);
        this.toolImageUrls.delete(key);
      }
    }
    for (const key of this.terminalMetadata.keys()) {
      if (key.startsWith(`${prefix}\0`)) {
        this.terminalMetadata.delete(key);
      }
    }
  }

  clear(): void {
    this.activeUpdates.clear();
    this.deferredTerminalUpdateKeys.clear();
    this.terminalUpdates.clear();
    this.providerTools.clear();
    this.fileReads.clear();
    this.toolImages.clear();
    this.toolImageUrls.clear();
    this.terminalMetadata.clear();
  }

  private rememberTerminalUpdate(key: string, update: Record<string, unknown>): void {
    this.terminalUpdates.delete(key);
    this.terminalUpdates.set(key, update);
    // A terminal event normally clears at turn completion. Keep a bounded
    // cache as a defensive fallback for a provider that omits it.
    while (this.terminalUpdates.size > 512) {
      const oldest = this.terminalUpdates.keys().next().value;
      if (typeof oldest !== "string") {
        return;
      }
      this.terminalUpdates.delete(oldest);
      this.deferredTerminalUpdateKeys.delete(oldest);
      this.providerTools.delete(oldest);
      this.fileReads.delete(oldest);
      this.toolImages.delete(oldest);
      this.toolImageUrls.delete(oldest);
    }
  }
}

export function acpToolUpdateNotifications(params: {
  backendId?: string;
  cwd?: ReadAcpFileEditOptions["cwd"];
  threadId: string;
  turnId?: string;
  update: Record<string, unknown>;
}): AppServerNotification[] {
  const kind = readKind(params.update);
  if (kind !== "tool_call" && kind !== "tool_call_update") {
    return [];
  }
  if (readAcpTopicTitle(params.update)) {
    return [];
  }

  const schedule = params.backendId === "acp:antigravity" ? antigravityScheduleLabel(params.update) : undefined;
  const item = liveItemForAcpToolUpdate(schedule ? { ...params.update, title: schedule } : params.update);
  if (!item) {
    return [];
  }
  if (params.backendId === "acp:antigravity" && item.type === "commandExecution") {
    const edit = readAcpFileEdit(params.update, {
      wholeFileDiffContent: true, antigravity: true, cwd: params.cwd,
    });
    if (edit) {
      // Keep commandExecution and its invocation metadata for tool accounting.
      item.acpFileEdit = true;
      item.title = `${edit.verb} ${fileBaseName(edit.path)}`;
      item.path = edit.path;
      item.fileDiff = edit.fileDiff;
    }
  }

  // Grok proposes its plan by calling exit_plan_mode; the plan itself is
  // rebuilt in the transcript. Messaging reads it from there once it sees a
  // call that proposes one, as it does after Codex's and Claude's plan items.
  if (isGrokExitPlanCall(params.update)) {
    item.proposesPlan = true;
  }

  const method = isTerminalToolStatus(item.status) ? "item/completed" : "item/started";
  return [
    {
      method,
      params: {
        threadId: params.threadId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        item,
      },
    } as AppServerNotification,
  ];
}

/**
 * Translate ACP v2 live session updates (`notice`, `compaction_update`,
 * `plan_update`, `terminal_update`) into normalized `AppServerNotification`s
 * so Messaging and live subscribers receive them during active turns instead
 * of waiting for Desktop replay.
 */
export function acpLiveUpdateNotifications(params: {
  vendorTaskActivity?: AppServerThreadActivityEntry;
  threadId: string;
  turnId?: string;
  update: Record<string, unknown>;
}): AppServerNotification[] {
  const kind = readKind(params.update);

  const task = params.vendorTaskActivity;
  if (task) {
    const detail = task.details[0];
    const command = detail?.command;
    const output = command ? command.output : detail?.label !== task.summary ? detail?.label : undefined;
    return [{
      method: task.status === "in_progress" ? "item/started" : "item/completed",
      params: {
        threadId: params.threadId,
        ...(task.turn ? { turnId: task.turn.id } : {}),
        item: {
          id: task.id, type: "commandExecution", toolName: "background_task",
          command: command?.displayCommand ?? task.summary, status: task.status,
          ...(command?.cwd ? { cwd: command.cwd } : {}),
          ...(command?.exitCode !== undefined ? { exitCode: command.exitCode } : {}),
          ...(output ? { data: { output } } : {}),
        },
      },
    }];
  }

  if (kind === "notice") {
    const notice = parseAcpNoticeUpdate(params.update);
    if (!notice) {
      return [];
    }
    const hasDistinctDescription = Boolean(
      notice.description
      && notice.description.trim()
      && notice.description.trim() !== notice.title.trim(),
    );
    const message = hasDistinctDescription
      ? `${notice.title}: ${notice.description!.trim()}`
      : notice.title;
    const isWarningOrError =
      notice.severity === "warning" || notice.severity === "error";
    return [
      {
        method: "warning",
        params: {
          threadId: params.threadId,
          message,
          ...(!isWarningOrError ? { presentation: "activity-only" as const } : {}),
        },
      },
    ];
  }

  if (kind === "compaction_update") {
    const compaction = parseAcpCompactionUpdate(params.update);
    if (!compaction || compaction.kind !== "compaction_update") {
      return [];
    }
    const itemId = `acp-compaction:${params.threadId}:${compaction.compactionId}`;
    const status: "in_progress" | "completed" | "failed" | "cancelled" =
      compaction.status === "completed"
        ? "completed"
        : compaction.status === "failed"
          ? "failed"
          : compaction.status === "cancelled"
            ? "cancelled"
            : "in_progress";
    const title =
      status === "completed"
        ? "Compacted context"
        : status === "failed"
          ? "Context compaction failed"
          : status === "cancelled"
            ? "Context compaction stopped"
            : "Compacting context";
    const method = status === "in_progress" ? "item/started" : "item/completed";
    const notifications: AppServerNotification[] = [
      {
        method,
        params: {
          threadId: params.threadId,
          ...(params.turnId ? { turnId: params.turnId } : {}),
          item: {
            id: itemId,
            type: "contextCompaction",
            status,
            title,
            ...(compaction.error ? { error: compaction.error } : {}),
            ...(compaction.summaryText ? { summary: compaction.summaryText } : {}),
          },
        },
      } as AppServerNotification,
    ];
    if (status === "completed") {
      notifications.push({
        method: "thread/compacted",
        params: {
          threadId: params.threadId,
          itemId,
        },
      });
    }
    return notifications;
  }

  if (kind === "plan_update") {
    if (!params.turnId) {
      return [];
    }
    const parsed = parseAcpV2PlanUpdate(params.update);
    if (!parsed || parsed.kind !== "plan_update") {
      return [];
    }
    if (parsed.planType === "items") {
      const steps = parsed.entries.map((entry) => ({
        step: entry.content,
        status: (
          entry.status === "in_progress" || entry.status === "completed"
            ? entry.status
            : "pending"
        ) as "pending" | "in_progress" | "completed",
      }));
      if (steps.length === 0) {
        return [];
      }
      return [
        {
          method: "turn/plan/updated",
          params: {
            threadId: params.threadId,
            turnId: params.turnId,
            plan: { steps },
          },
        },
      ];
    }
    if (parsed.planType === "markdown") {
      const explanation = parsed.content.trim();
      if (!explanation) {
        return [];
      }
      return [
        {
          method: "turn/plan/updated",
          params: {
            threadId: params.threadId,
            turnId: params.turnId,
            plan: { explanation, steps: [] },
          },
        },
      ];
    }
    return [
      {
        method: "turn/plan/updated",
        params: {
          threadId: params.threadId,
          turnId: params.turnId,
          plan: { explanation: parsed.uri, steps: [] },
        },
      },
    ];
  }

  if (kind === "terminal_update") {
    const parsed = parseAcpV2TerminalUpdate(params.update);
    if (!parsed || parsed.kind !== "terminal_update") {
      return [];
    }
    const id = `acp-terminal:${params.threadId}:${parsed.terminalId}`;
    const parsedCommand =
      typeof parsed.command === "string" && parsed.command.trim()
        ? unwrapAutomaticAcpCommand(parsed.command.trim())
        : undefined;
    const command = parsedCommand ?? "Terminal";
    const cwd =
      typeof parsed.cwd === "string" && parsed.cwd.trim()
        ? parsed.cwd.trim()
        : undefined;
    const rawOutput =
      typeof parsed.outputBase64 === "string"
        ? Buffer.from(parsed.outputBase64, "base64").toString("utf8")
        : undefined;
    const output = sanitizeAcpToolOutput(rawOutput);
    const status: "in_progress" | "completed" | "failed" =
      parsed.exitCode !== undefined && parsed.exitCode !== null
        ? (parsed.exitCode === 0 ? "completed" : "failed")
        : parsed.signal
          ? "failed"
          : "in_progress";
    const method = status === "in_progress" ? "item/started" : "item/completed";
    return [
      {
        method,
        params: {
          threadId: params.threadId,
          ...(params.turnId ? { turnId: params.turnId } : {}),
          item: {
            id,
            type: "commandExecution",
            toolName: "terminal",
            status,
            command,
            commandSource: "shell",
            ...(cwd ? { cwd } : {}),
            ...(output ? { data: { output } } : {}),
            ...(typeof parsed.exitCode === "number" ? { exitCode: parsed.exitCode } : {}),
          },
        },
      } as AppServerNotification,
    ];
  }

  return [];
}

export function acpUsageNotification(params: {
  envelope: AcpUsageEnvelope;
  model?: string;
  threadId: string;
  totalTokenUsage: AcpTokenUsage;
  turnId?: string;
}): AppServerNotification | undefined {
  if (!params.turnId) {
    return undefined;
  }
  const model = params.envelope.model ?? params.model;
  const latest = tokenUsageNotificationBreakdown(params.envelope.tokenUsage);
  const total = tokenUsageNotificationBreakdown(params.totalTokenUsage);
  return {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: params.threadId,
      turnId: params.turnId,
      ...(model ? { model } : {}),
      tokenUsage: {
        last_token_usage: latest,
        ...(params.envelope.scope === "model-call"
          ? { total_token_usage: total }
          : {}),
      },
    },
  } as AppServerNotification;
}

/**
 * Read how many tokens an ACP update says are in context, in either shape an
 * agent reports it:
 *
 *  - Standard ACP `usage_update`: `used` of `size` tokens, plus optional
 *    cumulative `cost` (`{ amount, currency }`). Kimi Code 2.0.0 sends this
 *    after the prompt response, so it must not require a live turn.
 *  - Grok Build's xAI extension: every `session/update` envelope carries the
 *    session's current context size as `_meta.totalTokens` (the client folds
 *    envelope `_meta` into the update). The window size is not on the update;
 *    it is the selected model's `contextWindow`, so the caller resolves it.
 *    Values seen before the first model call of a session omit the system
 *    prompt and tools, then match the request once a call completes.
 */
export function readAcpUsageCost(
  update: Record<string, unknown>,
): AcpUsageCost | undefined {
  if (!isAcpUsageUpdateKind(readKind(update))) {
    return undefined;
  }
  return parseAcpUsageUpdateCost(update);
}

export function readAcpContextTokens(
  update: Record<string, unknown>,
): { usedTokens: unknown; modelContextWindow?: unknown; cost?: AcpUsageCost } | undefined {
  if (isAcpUsageUpdateKind(readKind(update))) {
    const cost = parseAcpUsageUpdateCost(update);
    return {
      usedTokens: update.used,
      modelContextWindow: update.size,
      ...(cost ? { cost } : {}),
    };
  }
  const usedTokens = readRecord(update._meta)?.totalTokens;
  return usedTokens !== undefined ? { usedTokens } : undefined;
}

export type AcpContextWindowFill = {
  usedTokens: number;
  modelContextWindow: number;
};

/**
 * Validate a context fill the indicator can draw: a finite, non-negative
 * count inside a positive window.
 */
export function acpContextWindowFill(
  usedTokens: unknown,
  modelContextWindow: unknown,
): AcpContextWindowFill | undefined {
  if (
    typeof usedTokens !== "number"
    || !Number.isFinite(usedTokens)
    || usedTokens < 0
    || typeof modelContextWindow !== "number"
    || !Number.isFinite(modelContextWindow)
    || modelContextWindow <= 0
  ) {
    return undefined;
  }
  return { usedTokens, modelContextWindow };
}

export function acpContextWindowNotification(params: {
  threadId: string;
  turnId?: string;
  source?: "compaction" | "session";
  fill: AcpContextWindowFill;
  cost?: AcpUsageCost;
}): AppServerNotification {
  return {
    method: "thread/contextWindow/updated",
    params: {
      threadId: params.threadId,
      ...(params.turnId ? { turnId: params.turnId } : {}),
      ...(params.source ? { source: params.source } : {}),
      usedTokens: params.fill.usedTokens,
      modelContextWindow: params.fill.modelContextWindow,
      ...(params.cost ? { cost: params.cost } : {}),
    },
  };
}

export function acpTurnCompletedUsageNotification(params: {
  threadId: string;
  turnId?: string;
  update: Record<string, unknown>;
}): AppServerNotification | undefined {
  const envelope = readAcpUsageEnvelope(params.update);
  if (!envelope || envelope.scope !== "turn") {
    return undefined;
  }
  return acpUsageNotification({
    envelope,
    threadId: params.threadId,
    totalTokenUsage: foldAcpTurnUsage(undefined, envelope),
    turnId: params.turnId,
  });
}

function tokenUsageNotificationBreakdown(
  usage: AcpTokenUsage,
): Record<string, number> {
  return {
    ...(usage.inputTokens !== undefined
      ? { input_tokens: usage.inputTokens }
      : {}),
    ...(usage.cacheWriteInputTokens !== undefined && usage.cacheWriteInputTokens > 0
      ? { cache_write_input_tokens: usage.cacheWriteInputTokens }
      : {}),
    ...(usage.cachedInputTokens !== undefined
      ? { cached_input_tokens: usage.cachedInputTokens }
      : {}),
    ...(usage.outputTokens !== undefined
      ? { output_tokens: usage.outputTokens }
      : {}),
    ...(usage.reasoningOutputTokens !== undefined
      ? { reasoning_output_tokens: usage.reasoningOutputTokens }
      : {}),
    ...(usage.totalTokens !== undefined
      ? { total_tokens: usage.totalTokens }
      : {}),
  };
}

function liveItemForAcpToolUpdate(
  update: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const toolKind = readString(update, "kind") ?? "tool";
  const id =
    readString(update, "toolCallId") ??
    readString(update, "tool_call_id") ??
    readString(update, "id") ??
    readString(update, "itemId") ??
    readString(update, "item_id");
  const rawCommand = readAcpToolCommand(update);
  const mcpToolName = readAcpMcpToolName(update);
  const mcpToolLabel = readAcpMcpToolLabel(update);
  const description = mcpToolLabel
    ?? (rawCommand ? readAcpToolDescription(update) : undefined);
  const cleanTitle = unwrapAutomaticAcpTitle(readString(update, "title"));
  const title =
    description ??
    cleanTitle ??
    rawCommand ??
    readString(update, "name") ??
    readFirstLocationPath(update) ??
    (isGenericAcpToolKind(toolKind)
      ? TOOL_DETAILS_UNAVAILABLE_LABEL
      : toolKind);
  if (!id && !title) {
    return undefined;
  }

  const path = readAcpToolPath(update);
  const status = normalizeAcpToolStatus(readString(update, "status"));
  const output = readAcpToolOutput(update);
  const webSearch = readAcpWebSearch(update);
  if (webSearch) {
    return {
      id: id ?? "web-search",
      type: "webSearch",
      toolName: "search_web",
      status,
      ...(webSearch.query
        ? { arguments: { query: webSearch.query } }
        : {}),
      ...(webSearch.sources.length ? { sources: webSearch.sources } : {}),
    };
  }

  const invokeSubAgent = readAcpInvokeSubAgentDetails(update);
  if (invokeSubAgent) {
    const subAgentLabel = formatAcpInvokeSubAgentLabel(invokeSubAgent, status);
    return {
      id: id ?? `invoke_subagent:${subAgentLabel}`,
      type: "commandExecution",
      toolName: "invoke_subagent",
      status,
      command: subAgentLabel,
      commandSource: "tool",
      commandToolName: "invoke_subagent",
      commandActions: [{ type: "unknown", name: subAgentLabel }],
      ...(output ? { data: { output } } : {}),
    };
  }

  const fileRead = resolvedFileReads.get(update)
    ?? readAcpFileRead(update, readAcpProviderTool(update));
  const webFetchUrl = readAcpWebFetchUrl(update);
  const invocation = readAcpToolInvocation(update);
  const command = rawCommand ?? invocation ?? title;
  const commandActions = fileRead ? [{
    type: fileRead.action,
    path: fileRead.path,
    name: title,
    label: fileRead.label,
  }] : acpCommandActions({
    kind: webFetchUrl ? "read" : toolKind,
    path,
    semanticTitle: description,
    title: webFetchUrl
      ? `Fetched ${webFetchUrl}`
      : isGenericShellToolTitle(title)
        ? command
        : title,
  });
  const images = resolvedToolImages.get(update) ?? extractAcpToolImageParts(update, title);
  const item: Record<string, unknown> = {
    id: id ?? `${toolKind}:${title}`,
    type: "commandExecution",
    toolName: mcpToolName ?? (webFetchUrl ? "web_fetch" : toolKind),
    status,
    command,
    commandSource: rawCommand ? "shell" : "tool",
    ...(fileRead ? { path: fileRead.path } : {}),
    ...(!rawCommand && mcpToolName ? { commandToolName: mcpToolName } : {}),
    ...(commandActions.length ? { commandActions } : {}),
    ...(images.length ? { images } : {}),
    ...(output ? { data: { output } } : {}),
  };
  return item;
}

function acpCommandActions(params: {
  kind: string;
  path: string | undefined;
  semanticTitle?: string;
  title: string;
}): Record<string, unknown>[] {
  if (params.kind === "read") {
    return [
      {
        type: "read",
        ...(params.path ? { path: params.path } : {}),
        name: params.title,
      },
    ];
  }
  if (params.kind === "search") {
    return [
      {
        type: "search",
        ...(params.path ? { path: params.path } : {}),
        name: params.title,
      },
    ];
  }
  if (params.kind === "list") {
    return [
      {
        type: "listFiles",
        ...(params.path ? { path: params.path } : {}),
        name: params.title,
      },
    ];
  }
  return params.semanticTitle
    ? [
        {
          type: "unknown",
          name: params.semanticTitle,
        },
      ]
    : [];
}

function normalizeAcpToolStatus(status: string | undefined): string {
  const normalized = status?.toLowerCase();
  return normalized === "completed" ||
    normalized === "failed" ||
    normalized === "cancelled" ||
    normalized === "in_progress"
    ? normalized
    : "in_progress";
}

function isGenericAcpToolKind(value: string): boolean {
  return /^(?:other|tool|unknown)$/i.test(value.trim());
}

function isTerminalToolStatus(status: unknown): boolean {
  return typeof status === "string" && ["completed", "failed", "cancelled"].includes(
    status.toLowerCase(),
  );
}

function hasMeaningfulAcpToolMetadata(update: Record<string, unknown>): boolean {
  const item = liveItemForAcpToolUpdate(update);
  if (readString(item ?? {}, "type") === "webSearch") {
    return true;
  }
  const command = item ? readString(item, "command") : undefined;
  if (command && !isGenericAcpToolMetadata(command)) {
    return true;
  }
  const actions = Array.isArray(item?.commandActions) ? item.commandActions : [];
  return actions.some((action) => {
    const name = readString(readRecord(action) ?? {}, "name");
    return Boolean(name && !isGenericAcpToolMetadata(name));
  });
}

function isGenericAcpToolMetadata(value: string): boolean {
  return /^(?:tool|tool call|tool_call|tool call update|tool_call_update|unknown|other|tool details unavailable|run\s+mcp_[a-z0-9_-]+|mcp_pwragent_call_pwragent_tool|mcp_pwragent_call_mcp_tool)$/i.test(
    value.trim(),
  );
}

function readAcpToolOutput(record: Record<string, unknown>): string | undefined {
  const contentText = readAcpContentText(record.content);
  return sanitizeAcpToolOutput(
    readString(record, "output")
      ?? readString(record, "stdout")
      ?? readString(record, "stderr")
      ?? readString(record, "result")
      ?? (readAcpToolContentCommand(record) ? undefined : contentText),
  );
}

function readKind(update: Record<string, unknown>): string {
  return (
    readString(update, "sessionUpdate") ??
    readString(update, "session_update") ??
    readString(update, "kind") ??
    readString(update, "type") ??
    "unknown"
  );
}

function readAcpToolCallId(
  update: Record<string, unknown>,
): string | undefined {
  return (
    readString(update, "toolCallId") ??
    readString(update, "tool_call_id") ??
    readString(update, "id") ??
    readString(update, "itemId") ??
    readString(update, "item_id")
  );
}

function readAcpToolPath(
  update: Record<string, unknown>,
): string | undefined {
  const rawInput = readRecord(update.rawInput);
  return (
    readString(update, "path") ??
    readString(rawInput ?? {}, "path") ??
    readString(rawInput ?? {}, "Path") ??
    readString(rawInput ?? {}, "file") ??
    readString(rawInput ?? {}, "filePath") ??
    readString(rawInput ?? {}, "file_path") ??
    readString(rawInput ?? {}, "target_file") ??
    readString(rawInput ?? {}, "target_directory") ??
    readString(rawInput ?? {}, "DirectoryPath") ??
    readString(rawInput ?? {}, "directory_path") ??
    readFirstLocationPath(update)
  );
}

function mergeAcpLiveToolUpdates(
  previous: Record<string, unknown> | undefined,
  update: Record<string, unknown>,
): Record<string, unknown> {
  if (!previous) {
    return { ...update };
  }

  const merged = { ...previous, ...update };
  for (const key of ["kind", "title", "name", "command", "path"] as const) {
    const previousValue = readString(previous, key);
    const updateValue = readString(update, key);
    if (
      previousValue
      && (!updateValue
        || (key === "kind"
          ? isGenericAcpToolKind(updateValue)
          : key !== "path" && isGenericAcpToolMetadata(updateValue)))
    ) {
      merged[key] = previous[key];
    }
  }
  if (readFirstLocationPath(previous) && !readFirstLocationPath(update)) {
    merged.locations = previous.locations;
  }
  for (const key of ["_meta", "rawInput", "rawOutput"] as const) {
    const previousRecord = readRecord(previous[key]);
    const updateRecord = readRecord(update[key]);
    if (previousRecord && updateRecord) {
      merged[key] = mergeRecordPreservingDefined(previousRecord, updateRecord, key === "_meta");
    } else if (previousRecord) {
      merged[key] = previousRecord;
    }
  }
  return merged;
}

function mergeRecordPreservingDefined(
  previous: Record<string, unknown>,
  update: Record<string, unknown>,
  mergeNestedRecords: boolean,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...previous };
  for (const [entryKey, value] of Object.entries(update)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (mergeNestedRecords) {
      const previousNested = readRecord(previous[entryKey]);
      const updateNested = readRecord(value);
      if (previousNested && updateNested) {
        merged[entryKey] = mergeRecordPreservingDefined(previousNested, updateNested, true);
        continue;
      }
    }
    merged[entryKey] = value;
  }
  return merged;
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readFirstLocationPath(record: Record<string, unknown>): string | undefined {
  const locations = record.locations;
  if (!Array.isArray(locations)) {
    return undefined;
  }
  for (const location of locations) {
    if (!location || typeof location !== "object" || Array.isArray(location)) {
      continue;
    }
    const path = (location as Record<string, unknown>).path;
    if (typeof path === "string" && path.trim()) {
      return path;
    }
  }
  return undefined;
}
