import os from "node:os";
import {
  classifyApprovalRisk,
  type ApprovalRiskFileEntry,
  type ApprovalRiskRule,
  type ApprovalRiskSignals,
} from "@pwragent/shared/approval-risk";
import {
  buildPendingRequestApprovalContext,
  readPendingRequestBlockedPath,
  readPendingRequestBypassSandbox,
} from "@pwragent/shared/pending-request-response";
import type {
  AppServerBackendKind,
  AppServerPendingRequestNotification,
  PendingRequestApprovalSignals,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { OwnerRuntimePolicy } from "../owner-runtime-policy";

export type MidTurnApprovalEligibilityInput = {
  backend: AppServerBackendKind;
  /** Whether a queued `full-access` (or live Claude one-shot sweep) is active. */
  fullAccessActive: boolean;
  /** Active turn ID for the owning thread; must be defined to auto-approve. */
  activeTurnId?: string;
  /**
   * For Codex, the live turn's collaboration mode MUST be strictly `"default"`.
   * `"plan"` or `undefined` holds so plan turns and ambiguous turns never auto-approve.
   */
  codexCollaborationMode?: "default" | "plan";
  /** For non-Codex backends (Antigravity, Claude, ACP), whether the active turn is in plan mode. */
  isPlanTurn?: boolean;
  /** ACP session approval policy (`"deny-all"` always blocks auto-approval). */
  acpApprovalPolicy?: string;
  /** Outpost / host runtime policy ceiling, if configured. */
  runtimePolicy?: Pick<OwnerRuntimePolicy, "approvals" | "executionModes">;
  /** Job Monitor threads are read-only and never auto-approved. */
  isTaskMonitor?: boolean;
  /** Headless automation turns have their own non-interactive policy. */
  isHeadlessAutomation?: boolean;
  /** Managed review children never escalate. */
  isManagedReview?: boolean;
  /** Workflow-lifetime cards outlive turns and are never auto-approved. */
  isWorkflowRequest?: boolean;
  /** Requests from a turn that already ended must not be auto-approved. */
  isRaisedTurnEnded?: boolean;
  /** True if any message/steer in this active turn came from a contact without Full Access clearance. */
  hasUnclearedContactInput?: boolean;
};

export type MidTurnApprovalDecision =
  | {
      approve: true;
      response: Record<string, unknown>;
    }
  | {
      approve: false;
      ineligible?: true;
      holdRule?: ApprovalRiskRule;
      holdLabel?: string;
    };

export function isMidTurnAutoApprovalEligible(
  input: MidTurnApprovalEligibilityInput,
): boolean {
  if (!input.fullAccessActive) return false;
  if (!input.activeTurnId) return false;
  if (input.isTaskMonitor) return false;
  if (input.isHeadlessAutomation) return false;
  if (input.isManagedReview) return false;
  if (input.isWorkflowRequest) return false;
  if (input.isRaisedTurnEnded) return false;
  if (input.hasUnclearedContactInput) return false;
  if (input.acpApprovalPolicy === "deny-all") return false;
  if (input.runtimePolicy) {
    if (input.runtimePolicy.approvals !== "ask") return false;
    if (!input.runtimePolicy.executionModes.includes("full-access")) return false;
  }
  if (input.backend === "codex") {
    if (input.codexCollaborationMode !== "default") return false;
  } else if (input.isPlanTurn) {
    return false;
  }
  return true;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readAvailableDecisionsAllowAccept(
  params: Record<string, unknown>,
): boolean {
  const raw = params.availableDecisions ?? params.decisions ?? params.options;
  if (!Array.isArray(raw) || raw.length === 0) return true;
  for (const entry of raw) {
    if (typeof entry === "string" && (entry === "accept" || entry === "approve")) {
      return true;
    }
    const record = asRecord(entry);
    if (
      record
      && (record.decision === "accept" || record.decision === "approve" || record.id === "accept")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Builds a strictly single-shot approval response for a routine prompt.
 *
 * Never selects `accept_for_session`, `allow_always`, execpolicy amendments,
 * or network policy amendments. For ACP `session/request_permission`, requires
 * a unique `allow_once` option and responds with its exact `optionId` so
 * `selectPermissionOptionId` can never fall back to `allow_always`.
 */
export function buildSingleShotMidTurnApprovalResponse(
  request: AppServerPendingRequestNotification,
): Record<string, unknown> | undefined {
  const params = request.params as Record<string, unknown>;
  if (params.acpMethod === "session/request_permission") {
    const rawOptions = Array.isArray(params.acpPermissionOptions)
      ? params.acpPermissionOptions
      : [];
    const allowOnceIds = new Set<string>();
    for (const entry of rawOptions) {
      const option = asRecord(entry);
      if (option?.kind === "allow_once" && typeof option.optionId === "string" && option.optionId.trim()) {
        allowOnceIds.add(option.optionId);
      }
    }
    if (allowOnceIds.size !== 1) {
      return undefined;
    }
    const [optionId] = [...allowOnceIds];
    return { decision: optionId };
  }

  if (
    request.method === "item/commandExecution/requestApproval"
    || request.method === "item/fileChange/requestApproval"
    || request.method === "fs/write_text_file"
    || request.method === "terminal/create"
  ) {
    if (!readAvailableDecisionsAllowAccept(params)) {
      return undefined;
    }
    return { decision: "accept" };
  }

  return undefined;
}

function extractCommandInput(
  request: AppServerPendingRequestNotification,
  signals: PendingRequestApprovalSignals | undefined,
): { text: string; source: "structured" | "title" } | undefined {
  const params = request.params as Record<string, unknown>;
  const rawCommand = params.command;
  let text: string | undefined;
  if (typeof rawCommand === "string" && rawCommand.trim()) {
    text = rawCommand;
  } else if (Array.isArray(rawCommand) && rawCommand.every((part) => typeof part === "string")) {
    const joined = rawCommand.join(" ").trim();
    if (joined) text = joined;
  }
  if (!text) return undefined;
  // For ACP `session/request_permission`, fail closed to `"title"` when
  // trusted signals are missing so an unverified title is never treated as a
  // structured shell command.
  const defaultSource =
    params.acpMethod === "session/request_permission" ? "title" : "structured";
  return {
    text,
    source: signals?.commandSource ?? defaultSource,
  };
}

function extractFileEntries(
  request: AppServerPendingRequestNotification,
  exactItemFiles?: readonly ApprovalRiskFileEntry[],
): ApprovalRiskFileEntry[] | undefined {
  if (exactItemFiles && exactItemFiles.length > 0) {
    return [...exactItemFiles];
  }
  const params = request.params as Record<string, unknown>;
  const directPath = readOptionalString(params.path)
    ?? readOptionalString(params.filePath)
    ?? readOptionalString(params.file_path);
  const directAction = readOptionalString(params.action)
    ?? readOptionalString(params.operation);
  const context = buildPendingRequestApprovalContext(request);
  if (context?.files && context.files.length > 0) {
    return context.files.map((file) => ({
      path: file.path,
      action: file.action,
    }));
  }
  if (directPath) {
    return [{ path: directPath, action: directAction }];
  }
  return undefined;
}

function extractSecurityWarning(params: Record<string, unknown>): string | undefined {
  const direct = readOptionalString(params.securityWarning)
    ?? readOptionalString(params.security_warning)
    ?? readOptionalString(params.riskWarning);
  if (direct) return direct;
  const rawOptions = Array.isArray(params.acpPermissionOptions)
    ? params.acpPermissionOptions
    : [];
  for (const entry of rawOptions) {
    const warning = readOptionalString(asRecord(entry)?.securityWarning);
    if (warning) return warning;
  }
  const prompt = typeof params.prompt === "string" ? params.prompt : undefined;
  if (prompt && /\n\nSecurity warning:\s*\S/i.test(prompt)) {
    return prompt.slice(prompt.search(/Security warning:/i));
  }
  return undefined;
}

/**
 * Evaluates a single pending or arriving permission request against both the
 * eligibility gate and the conservative risk classifier.
 */
export function evaluateMidTurnApprovalRequest(params: {
  eligibility: MidTurnApprovalEligibilityInput;
  request: AppServerPendingRequestNotification;
  /** Exact itemId-matched files for `item/fileChange/requestApproval` (never turn-level fallback). */
  exactFileChangeFiles?: readonly ApprovalRiskFileEntry[];
  /** Owner-trusted structured signals (already stripped of untrusted provider fields). */
  trustedSignals?: PendingRequestApprovalSignals;
  homeDir?: string;
}): MidTurnApprovalDecision {
  if (!isMidTurnAutoApprovalEligible(params.eligibility)) {
    return { approve: false, ineligible: true };
  }

  const reqParams = params.request.params as Record<string, unknown>;
  const context = buildPendingRequestApprovalContext(params.request);
  const signals: ApprovalRiskSignals = {
    acpMcpToolName: readOptionalString(reqParams.acpMcpToolName),
    toolName: readOptionalString(reqParams.toolName),
    arguments: asRecord(reqParams.arguments),
    bypassSandbox: readPendingRequestBypassSandbox(reqParams),
    blockedPath: readPendingRequestBlockedPath(reqParams),
    securityWarning: extractSecurityWarning(reqParams),
    matchedAskRule: params.trustedSignals?.matchedAskRule === true,
    destructiveHint: params.trustedSignals?.destructiveHint === true,
    readOnlyHint: params.trustedSignals?.readOnlyHint,
    macosPermissions: context?.macosPermissions,
    grantRoot: context?.grantRoot,
    additionalFileSystem: context?.additionalFileSystem
      ? {
          read: context.additionalFileSystem.read?.map((entry) => entry.path),
          write: context.additionalFileSystem.write?.map((entry) => entry.path),
        }
      : undefined,
    commandSource: params.trustedSignals?.commandSource,
  };

  const verdict = classifyApprovalRisk({
    method: params.request.method,
    command: extractCommandInput(params.request, params.trustedSignals),
    files: extractFileEntries(params.request, params.exactFileChangeFiles),
    cwd: readOptionalString(reqParams.cwd),
    homeDir: params.homeDir ?? os.homedir(),
    signals,
  });

  if (verdict.verdict === "hold") {
    return {
      approve: false,
      holdRule: verdict.rule,
      holdLabel: verdict.label,
    };
  }

  const response = buildSingleShotMidTurnApprovalResponse(params.request);
  if (!response) {
    return {
      approve: false,
      holdRule: "unsupported_method",
      holdLabel: "does not offer a single-use approval option",
    };
  }

  return { approve: true, response };
}

export function formatMidTurnAutoApprovalAuditNote(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count === 1
    ? "Auto-approved 1 routine prompt during the active turn."
    : `Auto-approved ${count} routine prompts during the active turn.`;
}

export function queuedExecutionModeTargetsFullAccess(
  mode: ThreadExecutionMode | undefined,
): boolean {
  return mode === "full-access";
}
