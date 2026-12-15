import type {
  AppServerPendingRequestNotification,
  PendingRequestSubAgentOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { shortSubAgentThreadId } from "@pwragent/shared/subagent-kind";
import {
  extractPendingRequestApprovalWarnings,
  formatApprovalPath,
  readPendingRequestBlockedPath,
  readPendingRequestNetworkTarget,
  splitPendingRequestWarnings,
  type PendingRequestAction,
  type PendingRequestApprovalContext,
} from "@pwragent/shared/pending-request-response";
import { approvalDisplayCommand } from "./approval-display-command";

export type PendingApprovalKind =
  | "command"
  | "file"
  | "mcp"
  | "network"
  | "permissions"
  | "review"
  | "plan"
  | "generic";

export type PendingApprovalFact = {
  key: string;
  label: string;
  value: string;
  badge?: string;
  mono?: boolean;
  fullValue?: string;
};

export type PendingApprovalCodePreview = {
  code: string;
  language?: "bash" | "json";
  copyLabel: string;
  copiedLabel: string;
};

export type PendingApprovalActionPresentation = {
  action: PendingRequestAction;
  label: string;
  detail?: string;
};

/** Which sub-agent asked, for a request that waits on the thread that owns it. */
export type PendingApprovalSubAgent = {
  /** The worker's nickname or the sub-agent's task; absent when nothing names it. */
  name?: string;
  role?: string;
  /** A readable worker transcript; Claude sub-agents have none. */
  transcript?: { threadId: string; title: string };
};

export type PendingApprovalViewModel = {
  kind: PendingApprovalKind;
  title: string;
  /** Compact right-aligned context (cwd, network target, file count, or tool). Never a raw RPC method string. */
  contextLabel?: string;
  /** Untruncated context value for tooltip display (e.g., full cwd path). */
  contextTooltip?: string;
  /** Distinct prose/reason shown only when it adds explanation beyond the header and command. */
  prose?: string;
  /** Security or risk warnings extracted from the request. */
  warnings: string[];
  /** Deduplicated command or MCP tool invocation strip. */
  codePreview?: PendingApprovalCodePreview;
  /** Structured security-critical metadata rows (files, write root, network target, macOS permissions). */
  facts: PendingApprovalFact[];
  /** Immediate actions kept on the single compact action row (primary action first). */
  inlineActions: PendingApprovalActionPresentation[];
  /** Secondary or detailed actions placed inside the compact overflow menu. */
  overflowActions: PendingApprovalActionPresentation[];
  subAgent?: PendingApprovalSubAgent;
};

const MAX_HEADER_TITLE_LENGTH = 88;
const MAX_INLINE_ACTIONS_WITHOUT_OVERFLOW = 4;

export function buildPendingApprovalViewModel(params: {
  request: AppServerPendingRequestNotification;
  context: PendingRequestApprovalContext | undefined;
  actions: readonly PendingRequestAction[];
  directoryPaths?: string[];
}): PendingApprovalViewModel {
  const { request, context, actions, directoryPaths } = params;
  const rawParams = request.params;
  const acpMcpToolName = readTrimmedString(rawParams.acpMcpToolName);
  const acpMcpToolDetail = readTrimmedString(rawParams.acpMcpToolDetail);
  const command = acpMcpToolName ? "" : approvalDisplayCommand(rawParams);
  const rawCwd = readFirstTrimmedString(rawParams, [
    "cwd",
    "workingDirectory",
    "working_directory",
    "workdir",
  ]);
  const networkTarget = context?.networkTarget ?? readPendingRequestNetworkTarget(rawParams);
  const blockedPath = context?.blockedPath ?? readPendingRequestBlockedPath(rawParams);
  const displayBlockedPath =
    context?.displayBlockedPath
    ?? (blockedPath ? formatApprovalPath(blockedPath, directoryPaths) : undefined);
  const files = resolveApprovalFiles(context);
  const kind = classifyApprovalKind({
    request,
    context,
    acpMcpToolName,
    command,
    networkTarget,
    fileCount: files.length,
  });

  const rawPrompt = readTrimmedString(rawParams.prompt);
  const rawReason = readTrimmedString(rawParams.reason);
  const rawJustification = readFirstTrimmedString(rawParams, [
    "justification",
    "decisionReason",
    "decision_reason",
  ]);
  const promptParts = splitPendingRequestWarnings(rawPrompt);
  const reasonParts = splitPendingRequestWarnings(rawReason);
  const justificationParts = splitPendingRequestWarnings(rawJustification);
  const warnings = extractPendingRequestApprovalWarnings(rawParams);

  const { title, prose } = resolveHeaderAndProse({
    kind,
    request,
    command,
    promptBody: promptParts.body,
    reasonBody: reasonParts.body,
    justificationBody: justificationParts.body,
    files,
    acpMcpToolName,
    hasContextMetadata: Boolean(
      files.length > 0
      || blockedPath
      || context?.displayGrantRoot
      || context?.additionalFileSystem
      || context?.additionalNetwork
      || context?.macosPermissions?.length
      || networkTarget,
    ),
  });

  const codePreview = buildCodePreview({
    acpMcpToolName,
    acpMcpToolDetail,
    command,
  });

  const facts = buildApprovalFacts({
    blockedPath,
    context,
    displayBlockedPath,
    files,
    networkTarget,
  });

  const { contextLabel, contextTooltip } = resolveHeaderContext({
    kind,
    rawCwd,
    directoryPaths,
    networkTarget,
    fileCount: files.length,
    toolName: readTrimmedString(rawParams.toolName),
    title,
  });

  const { inlineActions, overflowActions } = partitionApprovalActions(actions);
  const subAgent = presentPendingRequestSubAgent(readPendingRequestSubAgent(rawParams.subAgent));

  return {
    kind,
    title,
    ...(contextLabel ? { contextLabel } : {}),
    ...(contextTooltip ? { contextTooltip } : {}),
    ...(prose ? { prose } : {}),
    warnings,
    ...(codePreview ? { codePreview } : {}),
    facts,
    inlineActions,
    overflowActions,
    ...(subAgent ? { subAgent } : {}),
  };
}

/** The sub-agent origin a request carries, read defensively: it arrives over IPC or Federation. */
export function readPendingRequestSubAgent(value: unknown): PendingRequestSubAgentOrigin | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind !== "codex-native" && record.kind !== "claude") return undefined;
  const threadId = readTrimmedString(record.threadId);
  const label = readTrimmedString(record.label);
  const role = readTrimmedString(record.role);
  return {
    kind: record.kind,
    ...(threadId ? { threadId } : {}),
    ...(label ? { label } : {}),
    ...(role ? { role } : {}),
  };
}

export function presentPendingRequestSubAgent(
  origin: PendingRequestSubAgentOrigin | undefined,
): PendingApprovalSubAgent | undefined {
  if (!origin) return undefined;
  // Only a Codex worker's thread is readable as a transcript.
  const transcriptThreadId = origin.kind === "codex-native" ? origin.threadId : undefined;
  return {
    ...(origin.label ? { name: origin.label } : {}),
    ...(origin.role ? { role: origin.role } : {}),
    ...(transcriptThreadId
      ? { transcript: {
          threadId: transcriptThreadId,
          title: origin.label ?? `Sub-agent ${shortSubAgentThreadId(transcriptThreadId)}`,
        } }
      : {}),
  };
}

export function pendingRequestActionPresentation(
  action: PendingRequestAction,
): { detail?: string; label: string } {
  if (action.decision !== "accept_with_execpolicy_amendment") {
    return { label: action.label };
  }

  const responseDecision =
    "decision" in action.response ? asRecord(action.response.decision) : undefined;
  const amendment = asRecord(
    responseDecision?.acceptWithExecpolicyAmendment
    ?? responseDecision?.accept_with_execpolicy_amendment,
  );
  const detail = execpolicyPrefixDetail(
    amendment?.execpolicy_amendment
    ?? amendment?.proposed_execpolicy_amendment,
  );
  if (detail) {
    return {
      detail,
      label: "Always allow prefix",
    };
  }

  const separatorIndex = action.label.indexOf(": ");
  if (separatorIndex > 0) {
    return {
      detail: action.label.slice(separatorIndex + 2),
      label: action.label.slice(0, separatorIndex),
    };
  }

  return { label: action.label };
}

export function partitionApprovalActions(actions: readonly PendingRequestAction[]): {
  inlineActions: PendingApprovalActionPresentation[];
  overflowActions: PendingApprovalActionPresentation[];
} {
  if (actions.length === 0) {
    return { inlineActions: [], overflowActions: [] };
  }

  const presented: PendingApprovalActionPresentation[] = actions.map((action) => ({
    action,
    ...pendingRequestActionPresentation(action),
  }));
  const primary =
    presented.find((item) => item.action.style === "primary")
    ?? presented.find((item) => item.action.decision === "accept")
    ?? presented[0]!;

  const hasDetailedAction = presented.some((item) => Boolean(item.detail));
  const needsOverflow =
    hasDetailedAction || presented.length > MAX_INLINE_ACTIONS_WITHOUT_OVERFLOW;

  if (!needsOverflow) {
    const allows = presented.filter(
      (item) =>
        item !== primary
        && item.action.decision !== "decline"
        && item.action.decision !== "cancel",
    );
    const declines = presented.filter(
      (item) => item !== primary && item.action.decision === "decline",
    );
    const cancels = presented.filter(
      (item) => item !== primary && item.action.decision === "cancel",
    );
    return {
      inlineActions: [primary, ...allows, ...declines, ...cancels],
      overflowActions: [],
    };
  }

  const primaryDecline = presented.find(
    (item) => item !== primary && item.action.decision === "decline",
  );
  const primaryCancel = presented.find(
    (item) => item !== primary && item.action.decision === "cancel",
  );
  const inlineSet = new Set<PendingApprovalActionPresentation>([primary]);
  if (primaryDecline) {
    inlineSet.add(primaryDecline);
  }
  if (primaryCancel) {
    inlineSet.add(primaryCancel);
  }
  const inlineActions = [
    primary,
    ...(primaryDecline ? [primaryDecline] : []),
    ...(primaryCancel ? [primaryCancel] : []),
  ];
  const overflowActions = presented.filter((item) => !inlineSet.has(item));

  return { inlineActions, overflowActions };
}

function classifyApprovalKind(params: {
  request: AppServerPendingRequestNotification;
  context: PendingRequestApprovalContext | undefined;
  acpMcpToolName: string | undefined;
  command: string;
  networkTarget: string | undefined;
  fileCount: number;
}): PendingApprovalKind {
  const { request, context, acpMcpToolName, command, networkTarget, fileCount } = params;
  const method = request.method;
  const acpMethod = readTrimmedString(request.params.acpMethod);

  if (acpMcpToolName) {
    return "mcp";
  }
  if (acpMethod === "_x.ai/exit_plan_mode") {
    return "plan";
  }
  if (method === "review/requestApproval") {
    return "review";
  }
  if (
    method === "item/permissions/requestApproval"
    || method.includes("permissions/requestApproval")
    || Boolean(context?.macosPermissions?.length && !command && fileCount === 0)
  ) {
    return "permissions";
  }
  if (
    method.includes("fileChange/requestApproval")
    || method.includes("applyPatchApproval")
    || acpMethod === "fs/write_text_file"
    || (!command && fileCount > 0)
  ) {
    return "file";
  }
  if (networkTarget && !command) {
    return "network";
  }
  if (
    command
    || method.includes("commandExecution/requestApproval")
    || method.includes("execCommandApproval")
  ) {
    return "command";
  }
  if (networkTarget) {
    return "network";
  }
  return "generic";
}

function defaultTitleForKind(
  kind: PendingApprovalKind,
  files: readonly ResolvedApprovalFile[],
): string {
  switch (kind) {
    case "mcp":
      return "MCP tool approval";
    case "command":
      return "Run command";
    case "file": {
      if (files.length > 1) {
        return "Edit files";
      }
      const action = files[0]?.action?.toLowerCase();
      if (action === "add" || action === "create") {
        return "Create file";
      }
      if (action === "delete" || action === "remove") {
        return "Delete file";
      }
      return "Edit file";
    }
    case "network":
      return "Allow network access";
    case "permissions":
      return "Permission approval";
    case "review":
      return "Review approval";
    case "plan":
      return "Plan approval";
    case "generic":
      return "Approval needed";
  }
}

function resolveHeaderAndProse(params: {
  kind: PendingApprovalKind;
  request: AppServerPendingRequestNotification;
  command: string;
  promptBody: string;
  reasonBody: string;
  justificationBody: string;
  files: readonly ResolvedApprovalFile[];
  acpMcpToolName: string | undefined;
  hasContextMetadata: boolean;
}): { title: string; prose?: string } {
  const {
    kind,
    command,
    promptBody,
    reasonBody,
    justificationBody,
    files,
    acpMcpToolName,
    hasContextMetadata,
  } = params;
  const fallbackTitle = defaultTitleForKind(kind, files);

  if (acpMcpToolName) {
    const prose = collectUniqueStrings([promptBody, reasonBody, justificationBody]).join("\n\n") || undefined;
    return { title: fallbackTitle, ...(prose ? { prose } : {}) };
  }

  const primaryText = promptBody || reasonBody || justificationBody;
  const secondaryTexts = collectUniqueStrings([
    promptBody && reasonBody && normalizeCompare(promptBody) !== normalizeCompare(reasonBody)
      ? reasonBody
      : undefined,
    justificationBody
    && normalizeCompare(justificationBody) !== normalizeCompare(primaryText)
      ? justificationBody
      : undefined,
  ]);

  if (kind === "command" && command) {
    const analyzedPrimary = analyzeCommandText(primaryText, command);
    const title = analyzedPrimary.headerTitle ?? fallbackTitle;
    const distinctParts: string[] = [];
    if (analyzedPrimary.prose) {
      distinctParts.push(analyzedPrimary.prose);
    }
    for (const secondaryText of secondaryTexts) {
      const analyzedSecondary = analyzeCommandText(secondaryText, command);
      if (
        analyzedSecondary.prose
        && !distinctParts.some(
          (part) => normalizeCompare(part) === normalizeCompare(analyzedSecondary.prose!),
        )
      ) {
        distinctParts.push(analyzedSecondary.prose);
      }
    }
    const prose = distinctParts.join("\n\n") || undefined;
    return { title, ...(prose ? { prose } : {}) };
  }

  if (kind === "file" && files.length > 0) {
    const analyzedFile = analyzeFileText(primaryText, files);
    const title = analyzedFile.headerTitle ?? fallbackTitle;
    const distinctParts: string[] = [];
    if (analyzedFile.prose) {
      distinctParts.push(analyzedFile.prose);
    }
    for (const secondaryText of secondaryTexts) {
      const analyzedSecondary = analyzeFileText(secondaryText, files);
      if (
        analyzedSecondary.prose
        && !distinctParts.some(
          (part) => normalizeCompare(part) === normalizeCompare(analyzedSecondary.prose!),
        )
      ) {
        distinctParts.push(analyzedSecondary.prose);
      }
    }
    const prose = distinctParts.join("\n\n") || undefined;
    return { title, ...(prose ? { prose } : {}) };
  }

  if (primaryText) {
    const prose = collectUniqueStrings([primaryText, ...secondaryTexts]).join("\n\n");
    return { title: fallbackTitle, prose };
  }

  if (command || hasContextMetadata) {
    return { title: fallbackTitle };
  }

  return {
    title: fallbackTitle,
    prose: "This turn is waiting for approval before it can continue.",
  };
}

function analyzeCommandText(
  text: string,
  command: string,
): { headerTitle?: string; prose?: string } {
  if (!text) {
    return {};
  }

  const wholeResult = analyzeSingleCommandParagraph(text, command);
  if (wholeResult.matched) {
    return {
      ...(wholeResult.headerTitle ? { headerTitle: wholeResult.headerTitle } : {}),
      ...(wholeResult.prose ? { prose: wholeResult.prose } : {}),
    };
  }

  // Handle multi-paragraph prompts where paragraph 1 is a requester/command
  // lead-in and subsequent paragraphs carry distinct explanation.
  const paragraphSplit = text.indexOf("\n\n");
  if (paragraphSplit > 0) {
    const firstParagraph = text.slice(0, paragraphSplit).trim();
    const trailingProse = text.slice(paragraphSplit + 2).trim();
    const firstResult = analyzeSingleCommandParagraph(firstParagraph, command);
    if (firstResult.matched) {
      const prose = [firstResult.prose, trailingProse].filter(Boolean).join("\n\n") || undefined;
      return {
        ...(firstResult.headerTitle ? { headerTitle: firstResult.headerTitle } : {}),
        ...(prose ? { prose } : {}),
      };
    }
  }

  // Distinct explanation / reason: keep it visible below the header.
  return { prose: text };
}

function analyzeSingleCommandParagraph(
  text: string,
  command: string,
): { matched: boolean; headerTitle?: string; prose?: string } {
  const normalizedCommand = normalizeCompare(command);
  const normalizedText = normalizeCompare(text);

  // Exact or trivial repetition of the command itself (with or without Run/Execute or shell wrapper).
  if (matchesCommandText(text, normalizedText, normalizedCommand)) {
    return { matched: true };
  }

  // Kimi-style "Requesting approval to Running: <cmd>".
  const kimiMatch = /^Requesting approval to Running:\s*([\s\S]+)$/i.exec(text);
  if (kimiMatch?.[1]) {
    const extracted = kimiMatch[1].trim();
    if (matchesCommandText(extracted, normalizeCompare(extracted), normalizedCommand)) {
      return { matched: true };
    }
  }

  // Claude boilerplate: "Claude requests permission to use <ToolName>."
  const claudeMatch = /^Claude requests permission to use ([^\r\n.]+)\.?$/i.exec(text);
  if (claudeMatch?.[1]) {
    const toolName = claudeMatch[1].trim();
    if (isGenericShellToolName(toolName)) {
      return { matched: true, headerTitle: "Claude wants to run a command" };
    }
    return { matched: true, headerTitle: `Claude wants to use ${toolName}` };
  }

  // ACP / requester lead-in: "<Requester> wants to run [execute:] <rest>".
  const requesterMatch =
    /^([^\r\n:]{1,80}?)\s+wants to run\s+(?:(execute|exec|command|command_execution|shell|bash|zsh|sh|terminal)\s*:\s*)?([\s\S]+)$/i.exec(
      text,
    );
  if (requesterMatch?.[1] && requesterMatch[3]) {
    const requester = requesterMatch[1].trim();
    const rawKind = requesterMatch[2]?.trim();
    const rest = requesterMatch[3].trim();
    const normalizedRest = normalizeCompare(rest);
    const restIsCommandOrGeneric =
      normalizedRest === "a command"
      || /^(?:run\s+)?(?:a\s+)?(?:shell\s+)?command$/i.test(normalizedRest)
      || matchesCommandText(rest, normalizedRest, normalizedCommand)
      || (Boolean(rawKind) && isGenericShellToolName(rest));

    if (restIsCommandOrGeneric) {
      return { matched: true, headerTitle: `${requester} wants to run a command` };
    }
    if (!rest.includes("\n") && requester.length + rest.length + 14 <= MAX_HEADER_TITLE_LENGTH) {
      return { matched: true, headerTitle: `${requester} wants to run ${rest}` };
    }
    // If rest spans multiple paragraphs (e.g. a lead-in + explanation), let the
    // caller's paragraph split handle it rather than leaking lead-in text.
    if (rest.includes("\n\n")) {
      return { matched: false };
    }
    return {
      matched: true,
      headerTitle: `${requester} wants to run a command`,
      prose: rest,
    };
  }

  return { matched: false };
}

function matchesCommandText(
  rawText: string,
  normalizedText: string,
  normalizedCommand: string,
): boolean {
  if (normalizedText === normalizedCommand) {
    return true;
  }
  const strippedLauncher = stripShellLauncher(rawText);
  if (strippedLauncher !== rawText && normalizeCompare(strippedLauncher) === normalizedCommand) {
    return true;
  }
  const verbMatch = /^(?:run|execute)\s+([\s\S]+)$/i.exec(rawText);
  if (verbMatch?.[1]) {
    const body = verbMatch[1].trim();
    const normalizedBody = normalizeCompare(body);
    if (normalizedBody === normalizedCommand) {
      return true;
    }
    const unwrappedBody = stripShellLauncher(body);
    if (unwrappedBody !== body && normalizeCompare(unwrappedBody) === normalizedCommand) {
      return true;
    }
  }
  return false;
}

function analyzeFileText(
  text: string,
  files: readonly ResolvedApprovalFile[],
): { headerTitle?: string; prose?: string } {
  if (!text) {
    return {};
  }

  const fileMatch = /^([^\r\n:]{1,80}?)\s+wants to write file\s+([\s\S]+)$/i.exec(text);
  if (fileMatch?.[1] && fileMatch[2]) {
    const requester = fileMatch[1].trim();
    const targetPath = fileMatch[2].trim();
    if (files.some((file) => file.path === targetPath || file.displayPath === targetPath)) {
      return { headerTitle: `${requester} wants to write a file` };
    }
  }

  const writeMatch = /^Write file\s+([\s\S]+)$/i.exec(text);
  if (writeMatch?.[1]) {
    const targetPath = writeMatch[1].trim();
    if (files.some((file) => file.path === targetPath || file.displayPath === targetPath)) {
      return {};
    }
  }

  return { prose: text };
}

function buildCodePreview(params: {
  acpMcpToolName: string | undefined;
  acpMcpToolDetail: string | undefined;
  command: string;
}): PendingApprovalCodePreview | undefined {
  if (params.acpMcpToolName) {
    const code = params.acpMcpToolDetail
      ? `${params.acpMcpToolName}\n${params.acpMcpToolDetail}`
      : params.acpMcpToolName;
    return {
      code,
      copyLabel: "Copy tool details",
      copiedLabel: "Copied tool details",
    };
  }
  if (params.command) {
    return {
      code: params.command,
      language: "bash",
      copyLabel: "Copy command",
      copiedLabel: "Copied command",
    };
  }
  return undefined;
}

type ResolvedApprovalFile = {
  action?: string;
  displayPath: string;
  path: string;
};

function resolveApprovalFiles(
  context: PendingRequestApprovalContext | undefined,
): ResolvedApprovalFile[] {
  if (!context) {
    return [];
  }
  if (context.files?.length) {
    const fallbackAction = context.files.length === 1 ? context.action : undefined;
    return context.files.map((file) => {
      const action = file.action ?? fallbackAction;
      return {
        ...(action ? { action } : {}),
        displayPath: file.displayPath,
        path: file.path,
      };
    });
  }
  if (context.displayPath && context.path) {
    return [
      {
        ...(context.action ? { action: context.action } : {}),
        displayPath: context.displayPath,
        path: context.path,
      },
    ];
  }
  if (context.displayPath) {
    return [
      {
        ...(context.action ? { action: context.action } : {}),
        displayPath: context.displayPath,
        path: context.displayPath,
      },
    ];
  }
  return [];
}

function buildApprovalFacts(params: {
  blockedPath: string | undefined;
  context: PendingRequestApprovalContext | undefined;
  displayBlockedPath: string | undefined;
  files: readonly ResolvedApprovalFile[];
  networkTarget: string | undefined;
}): PendingApprovalFact[] {
  const { blockedPath, context, displayBlockedPath, files, networkTarget } = params;
  const facts: PendingApprovalFact[] = [];

  if (files.length === 0 && context?.action) {
    facts.push({
      key: "action",
      label: "Action",
      value: context.action,
      mono: true,
    });
  }

  if (files.length === 1) {
    const file = files[0]!;
    facts.push({
      key: `file:${file.path}`,
      label: "File",
      value: file.displayPath,
      ...(file.action ? { badge: file.action } : {}),
      mono: true,
      ...(file.path !== file.displayPath ? { fullValue: file.path } : {}),
    });
  } else if (files.length > 1) {
    files.forEach((file, index) => {
      facts.push({
        key: `file:${index}:${file.path}`,
        label: index === 0 ? "Files" : "",
        value: file.displayPath,
        ...(file.action ? { badge: file.action } : {}),
        mono: true,
        ...(file.path !== file.displayPath ? { fullValue: file.path } : {}),
      });
    });
  }

  if (displayBlockedPath && !files.some((file) => file.path === blockedPath)) {
    facts.push({
      key: "blocked-path",
      label: "Path",
      value: displayBlockedPath,
      mono: true,
      ...(blockedPath && blockedPath !== displayBlockedPath ? { fullValue: blockedPath } : {}),
    });
  }

  if (context?.displayGrantRoot) {
    facts.push({
      key: "grant-root",
      label: "Write root",
      value: context.displayGrantRoot,
      mono: true,
      ...(context.grantRoot && context.grantRoot !== context.displayGrantRoot
        ? { fullValue: context.grantRoot }
        : {}),
    });
  }

  if (context?.additionalFileSystem?.read?.length) {
    context.additionalFileSystem.read.forEach((entry, index) => {
      facts.push({
        key: `fs-read:${index}:${entry.path}`,
        label: index === 0 ? "Read access" : "",
        value: entry.displayPath,
        mono: true,
        ...(entry.path !== entry.displayPath ? { fullValue: entry.path } : {}),
      });
    });
  }

  if (context?.additionalFileSystem?.write?.length) {
    context.additionalFileSystem.write.forEach((entry, index) => {
      facts.push({
        key: `fs-write:${index}:${entry.path}`,
        label: index === 0 ? "Write access" : "",
        value: entry.displayPath,
        mono: true,
        ...(entry.path !== entry.displayPath ? { fullValue: entry.path } : {}),
      });
    });
  }

  if (networkTarget) {
    facts.push({
      key: "network-target",
      label: "Network",
      value: networkTarget,
      mono: true,
    });
  } else if (context?.additionalNetwork) {
    facts.push({
      key: "additional-network",
      label: "Network",
      value: "allowed",
    });
  }

  if (context?.macosPermissions?.length) {
    context.macosPermissions.forEach((permission, index) => {
      facts.push({
        key: `macos:${permission.kind}`,
        label: index === 0 ? "macOS" : "",
        value: `${permission.label}: ${permission.access}`,
      });
    });
  }

  return facts;
}

function resolveHeaderContext(params: {
  kind: PendingApprovalKind;
  rawCwd: string | undefined;
  directoryPaths: string[] | undefined;
  networkTarget: string | undefined;
  fileCount: number;
  toolName: string | undefined;
  title: string;
}): { contextLabel?: string; contextTooltip?: string } {
  const { kind, rawCwd, directoryPaths, networkTarget, fileCount, toolName, title } = params;

  if (rawCwd) {
    const formatted = formatCompactCwd(rawCwd, directoryPaths);
    return {
      contextLabel: formatted,
      ...(formatted !== rawCwd ? { contextTooltip: rawCwd } : {}),
    };
  }

  if (networkTarget && kind === "command") {
    return { contextLabel: networkTarget };
  }

  if (kind === "file" && fileCount > 1) {
    return { contextLabel: `${fileCount} files` };
  }

  if (
    toolName
    && !isGenericShellToolName(toolName)
    && !title.toLowerCase().includes(toolName.toLowerCase())
    && kind !== "mcp"
  ) {
    return { contextLabel: toolName };
  }

  return {};
}

function formatCompactCwd(cwd: string, directoryPaths: string[] | undefined): string {
  const relative = formatApprovalPath(cwd, directoryPaths);
  if (relative === ".") {
    return pathBasename(cwd) || ".";
  }
  const normalized = relative.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length <= 2) {
    return relative;
  }
  const tail = segments.slice(-2).join("/");
  return normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)
    ? `…/${tail}`
    : tail;
}

function pathBasename(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? value;
}

function collectUniqueStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed) {
      continue;
    }
    const key = normalizeCompare(trimmed);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function isGenericShellToolName(value: string): boolean {
  return /^(?:bash|shell|sh|zsh|dash|fish|powershell|pwsh|cmd|terminal|tool|command|execute)$/i.test(
    value.trim(),
  );
}

function stripShellLauncher(command: string): string {
  const match = command.match(
    /^(?:\/[/\w]*\/)?(?:bash|zsh|sh|dash|ksh|tcsh|fish)\s+-lc\s+(['"])([\s\S]*)\1\s*$/,
  );
  return match ? match[2] : command;
}

function normalizeCompare(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function isKnownShellExecutable(command: string): boolean {
  const executable = command
    .trim()
    .replace(/^["']|["']$/g, "")
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase();

  return Boolean(
    executable
    && [
      "bash",
      "bash.exe",
      "cmd.exe",
      "dash",
      "fish",
      "ksh",
      "powershell.exe",
      "pwsh.exe",
      "sh",
      "tcsh",
      "zsh",
    ].includes(executable),
  );
}

function execpolicyPrefixDetail(rawPrefix: unknown): string {
  if (!Array.isArray(rawPrefix)) {
    return "";
  }

  const prefix = rawPrefix
    .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
    .map((part) => part.trim());
  const commandFlagIndex = isKnownShellExecutable(prefix[0] ?? "")
    ? prefix.findIndex((part, index) =>
        index > 0 && /^(?:-command|-c|-lc|\/c)$/i.test(part),
      )
    : -1;
  const displayParts = commandFlagIndex > 0
    ? prefix.slice(commandFlagIndex + 1)
    : prefix;
  const detail = displayParts.join(" ").trim();
  const quote = detail[0];

  if (
    detail.length > 1
    && (quote === "\"" || quote === "'")
    && detail.at(-1) === quote
  ) {
    return detail.slice(1, -1).trim();
  }

  return detail || prefix.join(" ");
}

function readTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readFirstTrimmedString(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = readTrimmedString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
