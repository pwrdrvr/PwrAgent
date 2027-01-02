import type {
  AppServerPendingRequestNotification,
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadFileDiffRef,
  PendingRequestSubAgentOrigin,
} from "./contracts/normalized-app-server";
import { formatPathRelativeToDirectories } from "./path-display";

/**
 * The sub-agent a pending request names, read defensively: the request
 * reaches surfaces over IPC, Federation and messaging, so any shape is
 * possible. Unknown kinds and blank fields are dropped.
 */
export function readPendingRequestSubAgent(value: unknown): PendingRequestSubAgentOrigin | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.kind !== "codex-native" && record.kind !== "claude") return undefined;
  const text = (field: unknown) => typeof field === "string" && field.trim() ? field.trim() : undefined;
  const threadId = text(record.threadId);
  const label = text(record.label);
  const role = text(record.role);
  return {
    kind: record.kind,
    ...(threadId ? { threadId } : {}),
    ...(label ? { label } : {}),
    ...(role ? { role } : {}),
  };
}

/**
 * A Codex worker's request waits on the worker, not on a turn of the thread
 * it is shown on. Its card outlives that thread's turn ending.
 */
export function pendingRequestWaitsOnCodexWorker(subAgent: unknown): boolean {
  return readPendingRequestSubAgent(subAgent)?.kind === "codex-native";
}

export type PendingRequestDecision = "approve" | "decline" | "cancel";
export type PendingRequestActionDecision =
  | "accept"
  | "accept_for_session"
  | "accept_with_execpolicy_amendment"
  | "apply_network_policy_amendment"
  | "decline"
  | "cancel";
export type PendingRequestActionStyle = "primary" | "secondary" | "danger";

export type CodexPermissionsApprovalResponse = {
  permissions: Record<string, unknown>;
  scope: "turn" | "session";
};

export type PendingRequestResponsePayload =
  | { decision: unknown }
  | CodexPermissionsApprovalResponse;

export type PendingRequestAction = {
  id: string;
  label: string;
  decision: PendingRequestActionDecision;
  style: PendingRequestActionStyle;
  fallbackText: string;
  response: PendingRequestResponsePayload;
};

export type PendingRequestMacosPermission = {
  kind:
    | "preferences"
    | "automations"
    | "launchServices"
    | "accessibility"
    | "calendar"
    | "reminders"
    | "contacts";
  label: string;
  access: string;
};

export type PendingRequestApprovalPathEntry = {
  displayPath: string;
  path: string;
};

export type PendingRequestApprovalFileSystemPermissions = {
  read?: PendingRequestApprovalPathEntry[];
  write?: PendingRequestApprovalPathEntry[];
};

export type PendingRequestApprovalContext = {
  action?: string;
  additionalFileSystem?: PendingRequestApprovalFileSystemPermissions;
  additionalNetwork?: boolean;
  blockedPath?: string;
  bypassSandbox?: boolean;
  diff?: string;
  displayBlockedPath?: string;
  displayGrantRoot?: string;
  displayPath?: string;
  files?: PendingRequestApprovalFileContext[];
  grantRoot?: string;
  macosPermissions?: PendingRequestMacosPermission[];
  networkTarget?: string;
  path?: string;
};

export const SANDBOX_BYPASS_APPROVAL_WARNING = "Requested to run outside the sandbox.";

export type PendingRequestApprovalFileContext = {
  action?: string;
  additions?: number;
  diff?: string;
  diffRef?: AppServerThreadFileDiffRef;
  diffRefs?: AppServerThreadFileDiffRef[];
  displayPath: string;
  omittedReason?: string;
  path: string;
  removals?: number;
};

export function pendingRequestNeedsTranscriptEntries(
  request: AppServerPendingRequestNotification,
): boolean {
  if (!request.method.includes("fileChange/requestApproval")) {
    return false;
  }
  const params = request.params;
  return (
    readEmbeddedApprovalFiles(params, undefined).length === 0
    && readRequestApprovalFiles(params, undefined).length === 0
  );
}

export function buildPendingRequestApprovalContext(
  request: AppServerPendingRequestNotification,
  options: { directoryPaths?: string[]; entries?: AppServerThreadEntry[] } = {},
): PendingRequestApprovalContext | undefined {
  const params = request.params;
  const embeddedFiles = readEmbeddedApprovalFiles(params, options.directoryPaths);
  const requestFiles = embeddedFiles.length
    ? []
    : readRequestApprovalFiles(params, options.directoryPaths);
  const inferredFiles = embeddedFiles.length
    ? embeddedFiles
    : requestFiles.length
      ? requestFiles
    : inferFileChangeApprovalFiles(request, options);
  const path = readFirstString(params, [
    "path",
    "filePath",
    "file_path",
    "filename",
    "file",
    "targetPath",
    "target_path",
  ]);
  const grantRoot = readFirstString(params, [
    "grantRoot",
    "grant_root",
    "writeRoot",
    "write_root",
  ]);
  const action = readFirstString(params, ["action", "operation"]);
  const diff = readFirstString(params, ["diff", "patch", "unifiedDiff", "unified_diff"]);
  const primaryFile = inferredFiles[0];
  const resolvedPath = path ?? primaryFile?.path;
  const resolvedAction = action ?? primaryFile?.action;
  const resolvedDiff = diff ?? primaryFile?.diff;
  const macosPermissions = extractAdditionalMacosPermissions(params);
  const additionalFileSystem = extractAdditionalFileSystemPermissions(
    params,
    options.directoryPaths,
  );
  const additionalNetwork = extractAdditionalNetworkPermission(params);
  const blockedPath = readPendingRequestBlockedPath(params);
  const bypassSandbox = readPendingRequestBypassSandbox(params);
  const networkTarget =
    request.method === "mcpServer/elicitation/request"
      ? undefined
      : readPendingRequestNetworkTarget(params);
  const hasSubject = Boolean(
    resolvedPath || grantRoot || resolvedDiff || inferredFiles.length || macosPermissions.length,
  );

  const context: PendingRequestApprovalContext = {
    ...(hasSubject && resolvedAction ? { action: resolvedAction } : {}),
    ...(additionalFileSystem ? { additionalFileSystem } : {}),
    ...(additionalNetwork ? { additionalNetwork: true } : {}),
    ...(blockedPath
      ? {
          blockedPath,
          displayBlockedPath: formatApprovalPath(blockedPath, options.directoryPaths),
        }
      : {}),
    ...(bypassSandbox ? { bypassSandbox: true } : {}),
    ...(resolvedPath
      ? {
          path: resolvedPath,
          displayPath: formatApprovalPath(resolvedPath, options.directoryPaths),
        }
      : {}),
    ...(inferredFiles.length ? { files: inferredFiles } : {}),
    ...(grantRoot
      ? {
          grantRoot,
          displayGrantRoot: formatApprovalPath(grantRoot, options.directoryPaths),
        }
      : {}),
    ...(macosPermissions.length ? { macosPermissions } : {}),
    ...(networkTarget ? { networkTarget } : {}),
    ...(resolvedDiff ? { diff: resolvedDiff } : {}),
  };

  return Object.keys(context).length > 0 ? context : undefined;
}

const SANDBOX_WARNING_MENTION_PATTERN =
  /\b(?:outside(?:\s+the)?\s+sandbox|bypass(?:es|ing|ed)?(?:\s+the)?\s+sandbox|unsandboxed)\b/i;

export function readPendingRequestBypassSandbox(params: Record<string, unknown>): boolean {
  const candidates = [
    params,
    asRecord(params.arguments),
    asRecord(params.rawInput),
    asRecord(params._meta),
  ];
  for (const record of candidates) {
    if (!record) {
      continue;
    }
    if (
      isTruthyFlag(record.bypassSandbox)
      || isTruthyFlag(record.BypassSandbox)
      || isTruthyFlag(record.bypass_sandbox)
      || isTruthyFlag(record.dangerouslyDisableSandbox)
      || isTruthyFlag(record.dangerously_disable_sandbox)
      || isTruthyFlag(record.withEscalatedPermissions)
      || isTruthyFlag(record.with_escalated_permissions)
    ) {
      return true;
    }
    const sandboxPermissions = readFirstString(record, [
      "sandboxPermissions",
      "sandbox_permissions",
    ]);
    if (sandboxPermissions?.toLowerCase() === "require_escalated") {
      return true;
    }
  }
  return false;
}

export function readPendingRequestBlockedPath(
  params: Record<string, unknown>,
): string | undefined {
  return readFirstString(params, ["blockedPath", "blocked_path"]);
}

export function readPendingRequestNetworkTarget(
  params: Record<string, unknown>,
): string | undefined {
  const rawContext =
    asRecord(params.networkApprovalContext)
    ?? asRecord(params.network_approval_context);
  if (rawContext) {
    const url = readString(rawContext.url);
    if (url) {
      return url;
    }
    const host = readString(rawContext.host);
    const protocol = readString(rawContext.protocol);
    if (host) {
      return protocol ? `${protocol}://${host}` : host;
    }
  }
  // Never treat an MCP URL-mode elicitation's one-time auth URL as a network
  // approval target: chat history and link previews must never receive it.
  if (params.mode === "url" || params.elicitationId !== undefined || params.elicitation_id !== undefined) {
    return undefined;
  }
  return readString(params.url);
}

export function splitPendingRequestWarnings(text: string | undefined): {
  body: string;
  warnings: string[];
} {
  if (!text) {
    return { body: "", warnings: [] };
  }
  const paragraphs = text.split(/\n{2,}/);
  const bodyParts: string[] = [];
  const warnings: string[] = [];

  for (const rawParagraph of paragraphs) {
    const paragraph = rawParagraph.trim();
    if (!paragraph) {
      continue;
    }
    const securityMatch = /^Security warning:\s*([\s\S]+)$/i.exec(paragraph);
    if (securityMatch?.[1]) {
      warnings.push(securityMatch[1].trim());
      continue;
    }
    bodyParts.push(paragraph);
  }

  return {
    body: bodyParts.join("\n\n").trim(),
    warnings,
  };
}

export function extractPendingRequestApprovalWarnings(
  params: Record<string, unknown>,
): string[] {
  const promptParts = splitPendingRequestWarnings(readString(params.prompt));
  const reasonParts = splitPendingRequestWarnings(readString(params.reason));
  const justificationParts = splitPendingRequestWarnings(
    readFirstString(params, ["justification", "decisionReason", "decision_reason"]),
  );
  const rawWarnings = dedupeNormalizedStrings([
    ...promptParts.warnings,
    ...reasonParts.warnings,
    ...justificationParts.warnings,
    readFirstString(params, ["securityWarning", "security_warning", "riskWarning", "warning"]),
  ]);
  if (
    readPendingRequestBypassSandbox(params)
    && !rawWarnings.some((warning) => SANDBOX_WARNING_MENTION_PATTERN.test(warning))
  ) {
    rawWarnings.push(SANDBOX_BYPASS_APPROVAL_WARNING);
  }
  const midTurnHoldReason = readString(params.midTurnHoldReason);
  if (midTurnHoldReason) {
    const line = `Still asking: ${midTurnHoldReason}`;
    if (!rawWarnings.includes(line)) {
      rawWarnings.push(line);
    }
  }
  return rawWarnings;
}

export function readPendingRequestDistinctReason(
  params: Record<string, unknown>,
  command?: string,
): string | undefined {
  const candidates = [
    readFirstString(params, ["justification", "decisionReason", "decision_reason"]),
    readString(params.reason),
    readString(params.prompt),
  ];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    const body = splitPendingRequestWarnings(candidate).body;
    if (!body) {
      continue;
    }
    const distinct = extractDistinctReasonText(body, command);
    if (distinct) {
      return distinct;
    }
  }
  return undefined;
}

function extractDistinctReasonText(
  text: string,
  command: string | undefined,
): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || /^Approve this action\??$/i.test(trimmed)) {
    return undefined;
  }
  const paragraphSplit = trimmed.indexOf("\n\n");
  if (paragraphSplit > 0) {
    const first = trimmed.slice(0, paragraphSplit).trim();
    const rest = trimmed.slice(paragraphSplit + 2).trim();
    if (isBoilerplateApprovalLeadIn(first, command)) {
      return rest ? extractDistinctReasonText(rest, command) : undefined;
    }
  }
  if (isBoilerplateApprovalLeadIn(trimmed, command)) {
    return undefined;
  }
  return trimmed;
}

function isBoilerplateApprovalLeadIn(
  text: string,
  command: string | undefined,
): boolean {
  const normalizedText = normalizeApprovalCompare(text);
  const normalizedCommand = command ? normalizeApprovalCompare(command) : "";
  if (normalizedCommand && matchesApprovalCommandText(text, normalizedText, normalizedCommand)) {
    return true;
  }
  if (/^Requesting approval to Running:\s*([\s\S]+)$/i.test(text)) {
    const extracted = text.replace(/^Requesting approval to Running:\s*/i, "").trim();
    if (
      !normalizedCommand
      || matchesApprovalCommandText(extracted, normalizeApprovalCompare(extracted), normalizedCommand)
    ) {
      return true;
    }
  }
  if (/^Claude requests permission to use (?:bash|shell|sh|zsh|dash|fish|powershell|pwsh|cmd|terminal|tool|command|execute)\.?$/i.test(text)) {
    return true;
  }
  const requesterMatch =
    /^([^\r\n:]{1,80}?)\s+wants to run\s+(?:(execute|exec|command|command_execution|shell|bash|zsh|sh|terminal)\s*:\s*)?([\s\S]+)$/i.exec(
      text,
    );
  if (requesterMatch?.[3]) {
    const rawKind = requesterMatch[2]?.trim();
    const rest = requesterMatch[3].trim();
    const normalizedRest = normalizeApprovalCompare(rest);
    if (
      normalizedRest === "a command"
      || /^(?:run\s+)?(?:a\s+)?(?:shell\s+)?command$/i.test(normalizedRest)
      || (normalizedCommand && matchesApprovalCommandText(rest, normalizedRest, normalizedCommand))
      || (Boolean(rawKind) && /^(?:bash|shell|sh|zsh|dash|fish|powershell|pwsh|cmd|terminal|tool|command|execute)$/i.test(rest))
    ) {
      return true;
    }
  }
  return false;
}

function matchesApprovalCommandText(
  rawText: string,
  normalizedText: string,
  normalizedCommand: string,
): boolean {
  if (normalizedText === normalizedCommand) {
    return true;
  }
  const stripped = stripApprovalShellLauncher(rawText);
  if (stripped !== rawText && normalizeApprovalCompare(stripped) === normalizedCommand) {
    return true;
  }
  const verbMatch = /^(?:run|execute)\s+([\s\S]+)$/i.exec(rawText);
  if (verbMatch?.[1]) {
    const body = verbMatch[1].trim();
    if (normalizeApprovalCompare(body) === normalizedCommand) {
      return true;
    }
    const unwrappedBody = stripApprovalShellLauncher(body);
    if (unwrappedBody !== body && normalizeApprovalCompare(unwrappedBody) === normalizedCommand) {
      return true;
    }
  }
  return false;
}

function stripApprovalShellLauncher(command: string): string {
  const match = command.match(
    /^(?:\/[/\w]*\/)?(?:bash|zsh|sh|dash|ksh|tcsh|fish)\s+-lc\s+(['"])([\s\S]*)\1\s*$/,
  );
  return match ? match[2] : command;
}

function normalizeApprovalCompare(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function dedupeNormalizedStrings(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed) {
      continue;
    }
    const key = normalizeApprovalCompare(trimmed);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(trimmed);
  }
  return result;
}

function isTruthyFlag(value: unknown): boolean {
  if (value === true) {
    return true;
  }
  return typeof value === "string" && value.trim().toLowerCase() === "true";
}

function extractAdditionalFileSystemPermissions(
  params: Record<string, unknown>,
  directoryPaths: string[] | undefined,
): PendingRequestApprovalFileSystemPermissions | undefined {
  const additional =
    asRecord(params.additionalPermissions)
    ?? asRecord(params.additional_permissions)
    ?? asRecord(params.permissions);
  const fileSystem =
    asRecord(additional?.fileSystem)
    ?? asRecord(additional?.file_system);
  if (!fileSystem) {
    return undefined;
  }
  const read = extractPathEntries(fileSystem.read, directoryPaths);
  const write = extractPathEntries(fileSystem.write, directoryPaths);
  if (!read.length && !write.length) {
    return undefined;
  }
  return {
    ...(read.length ? { read } : {}),
    ...(write.length ? { write } : {}),
  };
}

function extractPathEntries(
  value: unknown,
  directoryPaths: string[] | undefined,
): PendingRequestApprovalPathEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const entries: PendingRequestApprovalPathEntry[] = [];
  for (const raw of value) {
    const path = readString(raw);
    if (!path || seen.has(path)) {
      continue;
    }
    seen.add(path);
    entries.push({
      path,
      displayPath: formatApprovalPath(path, directoryPaths),
    });
  }
  return entries;
}

function extractAdditionalNetworkPermission(params: Record<string, unknown>): boolean {
  const additional =
    asRecord(params.additionalPermissions)
    ?? asRecord(params.additional_permissions)
    ?? asRecord(params.permissions);
  const network = additional?.network;
  if (network === true || network === "enabled") {
    return true;
  }
  const networkRecord = asRecord(network);
  return networkRecord?.enabled === true;
}

function extractAdditionalMacosPermissions(
  params: Record<string, unknown>,
): PendingRequestMacosPermission[] {
  const additional =
    asRecord(params.additionalPermissions)
    ?? asRecord(params.additional_permissions)
    ?? asRecord(params.permissions);
  const macos = asRecord(additional?.macos);
  if (!macos) {
    return [];
  }

  const extracted: PendingRequestMacosPermission[] = [];
  const preferences = readString(macos.preferences);
  if (preferences && preferences !== "none") {
    extracted.push({
      kind: "preferences",
      label: "Preferences",
      access: formatMacosAccessMode(preferences),
    });
  }
  const automations = macos.automations;
  if (automations === "all") {
    extracted.push({
      kind: "automations",
      label: "Automation",
      access: "all applications",
    });
  } else if (Array.isArray(automations)) {
    const bundleIds = automations
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
    if (bundleIds.length > 0) {
      extracted.push({
        kind: "automations",
        label: "Automation",
        access: bundleIds.join(", "),
      });
    }
  }
  if (macos.launchServices === true || macos.launch_services === true) {
    extracted.push({
      kind: "launchServices",
      label: "Launch Services",
      access: "allowed",
    });
  }
  if (macos.accessibility === true) {
    extracted.push({
      kind: "accessibility",
      label: "Accessibility",
      access: "allowed",
    });
  }
  if (macos.calendar === true) {
    extracted.push({
      kind: "calendar",
      label: "Calendar",
      access: "allowed",
    });
  }
  if (macos.reminders === true) {
    extracted.push({
      kind: "reminders",
      label: "Reminders",
      access: "allowed",
    });
  }
  const contacts = readString(macos.contacts);
  if (contacts && contacts !== "none") {
    extracted.push({
      kind: "contacts",
      label: "Contacts",
      access: formatMacosAccessMode(contacts),
    });
  }
  return extracted;
}

function formatMacosAccessMode(value: string): string {
  if (value === "read_only" || value === "readOnly") {
    return "read-only";
  }
  if (value === "read_write" || value === "readWrite") {
    return "read/write";
  }
  return value.replace(/_/g, " ");
}

function inferFileChangeApprovalFiles(
  request: AppServerPendingRequestNotification,
  options: { directoryPaths?: string[]; entries?: AppServerThreadEntry[] },
): PendingRequestApprovalFileContext[] {
  if (!request.method.includes("fileChange/requestApproval")) {
    return [];
  }

  const entries = options.entries ?? [];
  if (!entries.length) {
    return [];
  }

  const itemId = readFirstString(request.params, ["itemId", "item_id", "callId", "call_id"]);
  const turnId = readString(request.params.turnId);
  const activities = entries
    .filter((entry): entry is AppServerThreadActivityEntry => entry.type === "activity")
    .filter((entry) => !turnId || entry.turn?.id === turnId);
  const matchingActivities = itemId
    ? activities.filter((entry) => activityMatchesItem(entry, itemId))
    : [];
  const sourceActivities = matchingActivities.length
    ? matchingActivities
    : activities
        .filter((entry) => entry.details.some((detail) => detail.kind === "write"))
        .slice(-1);

  const files = sourceActivities.flatMap((entry) =>
    entry.details
      .filter((detail) => detail.kind === "write")
      .filter((detail) => !itemId || detailMatchesItem(detail, itemId) || !matchingActivities.length)
      .map((detail) => fileContextFromActivityDetail(detail, options.directoryPaths))
      .filter((file): file is PendingRequestApprovalFileContext => Boolean(file)),
  );

  return dedupeApprovalFiles(files);
}

function readEmbeddedApprovalFiles(
  params: Record<string, unknown>,
  directoryPaths: string[] | undefined,
): PendingRequestApprovalFileContext[] {
  const context =
    asRecord(params._pwragentApprovalContext) ??
    asRecord(params.approvalContext) ??
    asRecord(params.fileChangeContext);
  const rawFiles = context?.files;
  if (!Array.isArray(rawFiles)) {
    return [];
  }

  return dedupeApprovalFiles(
    rawFiles
      .map((entry) => {
        const record = asRecord(entry);
        return fileContextFromApprovalRecord(record, directoryPaths);
      })
      .filter((file): file is PendingRequestApprovalFileContext => Boolean(file)),
  );
}

function readRequestApprovalFiles(
  params: Record<string, unknown>,
  directoryPaths: string[] | undefined,
): PendingRequestApprovalFileContext[] {
  const item = asRecord(params.item);
  const rawFiles = [
    params.files,
    params.fileChanges,
    params.file_changes,
    params.changes,
    item?.changes,
  ]
    .filter((entry): entry is unknown[] => Array.isArray(entry))
    .flat();
  if (!rawFiles.length) {
    return [];
  }

  return dedupeApprovalFiles(
    rawFiles
      .map((entry) =>
        fileContextFromApprovalRecord(asRecord(entry), directoryPaths),
      )
      .filter((file): file is PendingRequestApprovalFileContext => Boolean(file)),
  );
}

function fileContextFromApprovalRecord(
  record: Record<string, unknown> | undefined,
  directoryPaths: string[] | undefined,
): PendingRequestApprovalFileContext | undefined {
  const path = readFirstString(record ?? {}, [
    "path",
    "filePath",
    "file_path",
    "filename",
    "file",
    "targetPath",
    "target_path",
  ]);
  if (!record || !path) {
    return undefined;
  }

  const kind = asRecord(record.kind);
  const action =
    readFirstString(kind ?? {}, ["type", "action", "operation"]) ??
    readFirstString(record, ["action", "operation", "kind", "type"]);
  const directDiff =
    readFirstNonEmptyRawString(
      kind ?? {},
      ["unifiedDiff", "unified_diff", "patch", "diff"],
    ) ??
    readFirstNonEmptyRawString(
      record,
      ["unifiedDiff", "unified_diff", "patch", "diff"],
    );
  const content =
    readOptionalString(kind?.content) ?? readOptionalString(record.content);
  const generatedDiff = normalizeFileChangeApprovalDiff({
    action,
    content,
    directDiff,
    path,
  });

  return {
    ...(action ? { action } : {}),
    ...(readNumber(record.additions) !== undefined
      ? { additions: readNumber(record.additions) }
      : {}),
    ...(generatedDiff ? { diff: generatedDiff } : {}),
    ...readDiffRefFields(record),
    displayPath: formatApprovalPath(
      readString(record.displayPath) ?? path,
      directoryPaths,
    ),
    ...(readString(record.omittedReason)
      ? { omittedReason: readString(record.omittedReason) }
      : {}),
    path,
    ...(readNumber(record.removals) !== undefined
      ? { removals: readNumber(record.removals) }
      : {}),
  };
}

export function normalizeFileChangeApprovalDiff(params: {
  action: string | undefined;
  content: string | undefined;
  directDiff: string | undefined;
  path: string;
}): string | undefined {
  if (
    params.directDiff
    && (
      (params.action !== "add" && params.action !== "delete")
      || looksLikeUnifiedDiff(params.directDiff)
    )
  ) {
    return params.directDiff;
  }
  const content = params.directDiff ?? params.content;
  if (
    content === undefined ||
    (params.action !== "add" && params.action !== "delete")
  ) {
    return undefined;
  }
  const path = params.path.replace(/^\/+/, "") || "file";
  const lines = content.length ? content.split(/\r?\n/) : [];
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const hunkLineCount = lines.length;
  if (hunkLineCount === 0) {
    return undefined;
  }
  const header =
    params.action === "add"
      ? [`--- /dev/null`, `+++ b/${path}`, `@@ -0,0 +1,${hunkLineCount} @@`]
      : [`--- a/${path}`, `+++ /dev/null`, `@@ -1,${hunkLineCount} +0,0 @@`];
  const prefix = params.action === "add" ? "+" : "-";
  return [...header, ...lines.map((line) => `${prefix}${line}`)].join("\n");
}

function looksLikeUnifiedDiff(value: string): boolean {
  const lines = value.split(/\r?\n/);
  if (
    lines.some(
      (line) =>
        /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@(?: |$)/.test(line)
        || /^@@@ (?:-\d+(?:,\d+)? ){2,}\+\d+(?:,\d+)? @@@(?: |$)/.test(line),
    )
  ) {
    return true;
  }
  return lines.some(
    (line, index) =>
      line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ "),
  );
}

function activityMatchesItem(
  entry: AppServerThreadActivityEntry,
  itemId: string,
): boolean {
  return entry.id === itemId ||
    entry.id === `activity-${itemId}` ||
    entry.details.some((detail) => detailMatchesItem(detail, itemId));
}

function detailMatchesItem(
  detail: AppServerThreadActivityDetail,
  itemId: string,
): boolean {
  return detail.id === itemId || detail.id.startsWith(`${itemId}-`);
}

function fileContextFromActivityDetail(
  detail: AppServerThreadActivityDetail,
  directoryPaths: string[] | undefined,
): PendingRequestApprovalFileContext | undefined {
  const path = readString(detail.path);
  if (!path) {
    return undefined;
  }
  return {
    action: detail.fileDiff?.kind,
    additions: detail.fileDiff?.additions,
    diff: detail.fileDiff?.diff,
    diffRef: detail.fileDiff?.diffRef,
    diffRefs: detail.fileDiff?.diffRefs,
    displayPath: formatApprovalPath(path, directoryPaths),
    omittedReason: detail.fileDiff?.omittedReason,
    path,
    removals: detail.fileDiff?.removals,
  };
}

function dedupeApprovalFiles(
  files: PendingRequestApprovalFileContext[],
): PendingRequestApprovalFileContext[] {
  const seen = new Set<string>();
  const result: PendingRequestApprovalFileContext[] = [];
  for (const file of files) {
    const key = `${file.path}\0${file.diff ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(file);
  }
  return result;
}

export function formatApprovalPath(
  value: string,
  directoryPaths: string[] | undefined,
): string {
  return formatPathRelativeToDirectories(value, directoryPaths);
}

export function buildPendingRequestResponse(
  request: AppServerPendingRequestNotification,
  decision: PendingRequestDecision | PendingRequestAction,
): PendingRequestResponsePayload {
  if (typeof decision !== "string") {
    return decision.response;
  }

  if (isCodexPermissionsApproval(request)) {
    return buildCodexPermissionsApprovalResponse(
      request.params.permissions,
      decision === "approve" ? "accept" : decision,
    );
  }

  const availableAction = selectAvailableAction(request, decision);
  if (availableAction) {
    return availableAction.response;
  }

  if (request.method.includes("commandExecution/requestApproval")) {
    return {
      decision:
        decision === "approve"
          ? "accept"
          : decision === "decline"
            ? "decline"
            : "cancel",
    };
  }

  if (request.method.includes("fileChange/requestApproval")) {
    return {
      decision:
        decision === "approve"
          ? "accept"
          : decision === "decline"
            ? "decline"
            : "cancel",
    };
  }

  return { decision };
}

export function buildPendingRequestActions(
  request: AppServerPendingRequestNotification,
): PendingRequestAction[] {
  const acpActions = buildAcpPermissionActions(
    request.params.acpPermissionOptions,
  );
  if (acpActions.length) {
    return [
      ...acpActions,
      buildAction({
        decision: "cancel",
        fallbackText: String(acpActions.length + 1),
        id: "approval:acp:cancel",
        label: "Cancel turn",
        responseDecision: "cancel",
        style: "secondary",
      }),
    ];
  }

  const availableDecisions =
    readDecisionEntries(request.params.availableDecisions) ??
    readDecisionEntries(request.params.decisions);
  const optionDecisions = availableDecisions
    ? undefined
    : readDecisionEntries(request.params.options);
  const rawDecisions = availableDecisions ?? optionDecisions;
  const preserveStringLabels = Boolean(optionDecisions);
  const provided = rawDecisions
    ?.map((entry, index) =>
      actionFromEntry(request, entry, index, preserveStringLabels),
    )
    .filter((entry): entry is PendingRequestAction => Boolean(entry));
  if (provided?.length) {
    return ensureCodexDeclineAction(request, provided);
  }

  return defaultPendingRequestActions(request);
}

function ensureCodexDeclineAction(
  request: AppServerPendingRequestNotification,
  actions: PendingRequestAction[],
): PendingRequestAction[] {
  if (
    !isCodexCommandOrFileApproval(request)
    || actions.some((action) => action.decision === "decline")
  ) {
    return actions;
  }

  // Codex accepts `decline` for native command and file approvals even when
  // the advertised choices only include allow variants and `cancel`.
  const declineAction = buildAction({
    decision: "decline",
    fallbackText: String(actions.length + 1),
    id: "approval:decline",
    label: "Decline",
    responseDecision: "decline",
    style: "danger",
  });
  const cancelIndex = actions.findIndex((action) => action.decision === "cancel");
  const actionsWithDecline = cancelIndex < 0
    ? [...actions, declineAction]
    : [
        ...actions.slice(0, cancelIndex),
        declineAction,
        ...actions.slice(cancelIndex),
      ];

  return actionsWithDecline.map((action, index) =>
    /^\d+$/.test(action.fallbackText)
      ? { ...action, fallbackText: String(index + 1) }
      : action,
  );
}

function isCodexCommandOrFileApproval(
  request: AppServerPendingRequestNotification,
): boolean {
  return (
    request.method === "item/commandExecution/requestApproval"
    || request.method === "item/fileChange/requestApproval"
  );
}

function selectAvailableAction(
  request: AppServerPendingRequestNotification,
  decision: PendingRequestDecision,
): PendingRequestAction | undefined {
  const actions = buildPendingRequestActions(request);
  if (decision === "approve") {
    return (
      actions.find((action) => action.decision === "accept") ??
      actions.find(
        (action) =>
          (action.decision === "accept_for_session" ||
            action.decision === "accept_with_execpolicy_amendment" ||
            action.decision === "apply_network_policy_amendment") &&
          action.style !== "danger",
      )
    );
  }
  const acceptedKind = decision === "decline" ? "decline" : "cancel";
  return actions.find((action) => action.decision === acceptedKind);
}

function readDecisionEntries(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value;
}

function buildAcpPermissionActions(value: unknown): PendingRequestAction[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return [];
    }
    const option = entry as Record<string, unknown>;
    const optionId = readString(option.optionId);
    const kind = readString(option.kind);
    if (!optionId || !kind) {
      return [];
    }
    const decision = acpPermissionDecision(kind, optionId);
    if (!decision) {
      return [];
    }

    return [
      buildAction({
        decision,
        fallbackText: String(index + 1),
        id: `approval:acp:${optionId}:${index}`,
        label:
          readString(option.name) ??
          acpPermissionLabel(kind, decision),
        responseDecision: optionId,
        style: defaultStyle(decision),
      }),
    ];
  });
}

function acpPermissionDecision(
  kind: string,
  optionId: string,
): PendingRequestActionDecision | undefined {
  switch (normalizeAcpPermissionKind(kind)) {
    case "allowonce":
      return "accept";
    case "allowalways":
      return optionId.toLowerCase().includes("command")
        ? "accept_with_execpolicy_amendment"
        : "accept_for_session";
    case "rejectonce":
    case "rejectalways":
      return "decline";
    default:
      return undefined;
  }
}

function normalizeAcpPermissionKind(kind: string): string {
  return kind.trim().toLowerCase().replace(/[-_\s]/g, "");
}

function acpPermissionLabel(
  kind: string,
  decision: PendingRequestActionDecision,
): string {
  if (normalizeAcpPermissionKind(kind) === "rejectalways") {
    return "Always reject";
  }
  switch (decision) {
    case "accept":
      return "Approve once";
    case "accept_for_session":
      return "Always allow";
    case "accept_with_execpolicy_amendment":
      return "Always allow command prefix";
    case "decline":
      return "Decline";
    case "apply_network_policy_amendment":
      return "Apply network rule";
    case "cancel":
      return "Cancel turn";
  }
}

function actionFromEntry(
  request: AppServerPendingRequestNotification,
  entry: unknown,
  index: number,
  preserveStringLabel: boolean,
): PendingRequestAction | undefined {
  if (typeof entry === "string") {
    return actionFromDecisionString(
      request,
      entry,
      preserveStringLabel ? legacyOptionResponseDecision(entry) : entry,
      index,
      preserveStringLabel ? entry : undefined,
    );
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return undefined;
  }
  const record = entry as Record<string, unknown>;
  const label = readString(record.label) ?? readString(record.title);

  const execpolicyPayload =
    record.acceptWithExecpolicyAmendment ??
    record.accept_with_execpolicy_amendment;
  if (execpolicyPayload && typeof execpolicyPayload === "object") {
    return buildAction({
      decision: "accept_with_execpolicy_amendment",
      fallbackText: String(index + 1),
      id: `approval:accept_with_execpolicy_amendment:${index}`,
      label: label ?? execpolicyLabel(execpolicyPayload),
      responseDecision: entry,
      style: "secondary",
    });
  }

  const networkPayload =
    record.applyNetworkPolicyAmendment ?? record.apply_network_policy_amendment;
  if (networkPayload && typeof networkPayload === "object") {
    const network = networkPayload as Record<string, unknown>;
    const amendment = network.network_policy_amendment;
    const action =
      amendment && typeof amendment === "object"
        ? readString((amendment as Record<string, unknown>).action)
        : undefined;
    return buildAction({
      decision: "apply_network_policy_amendment",
      fallbackText: String(index + 1),
      id: `approval:apply_network_policy_amendment:${action ?? "rule"}:${index}`,
      label: label ?? networkPolicyLabel(networkPayload),
      responseDecision: entry,
      style: action?.toLowerCase() === "deny" ? "danger" : "primary",
    });
  }

  for (const key of ["decision", "value", "name", "id"]) {
    const raw = readString(record[key]);
    if (raw) {
      return actionFromDecisionString(request, raw, raw, index, label);
    }
  }

  return undefined;
}

function actionFromDecisionString(
  request: AppServerPendingRequestNotification,
  rawDecision: string,
  responseDecision: unknown,
  index: number,
  label?: string,
): PendingRequestAction | undefined {
  const normalized = normalizeDecision(rawDecision);
  if (!normalized) {
    return undefined;
  }

  return buildAction({
    decision: normalized,
    fallbackText: String(index + 1),
    id: `approval:${normalized}`,
    label: label ?? defaultLabel(request, normalized),
    responseDecision,
    style: defaultStyle(normalized),
  });
}

function isCodexPermissionsApproval(
  request: AppServerPendingRequestNotification,
): boolean {
  return (
    request.method === "item/permissions/requestApproval"
    || request.method.includes("permissions/requestApproval")
  );
}

/**
 * Normalize Codex `RequestPermissionProfile` (nullable fields) into
 * `GrantedPermissionProfile` (omitting null/unset sections).
 */
export function buildGrantedPermissionsProfile(
  rawPermissions: unknown,
): Record<string, unknown> {
  const record = asRecord(rawPermissions);
  if (!record) {
    return {};
  }
  const granted: Record<string, unknown> = {};
  const network = asRecord(record.network);
  if (network) {
    granted.network = network;
  }
  const fileSystem = asRecord(record.fileSystem) ?? asRecord(record.file_system);
  if (fileSystem) {
    granted.fileSystem = fileSystem;
  }
  return granted;
}

export function buildCodexPermissionsApprovalResponse(
  rawPermissions: unknown,
  decision: "accept" | "accept_for_session" | "decline" | "cancel",
): CodexPermissionsApprovalResponse {
  if (decision === "accept" || decision === "accept_for_session") {
    return {
      permissions: buildGrantedPermissionsProfile(rawPermissions),
      scope: decision === "accept_for_session" ? "session" : "turn",
    };
  }
  return {
    permissions: {},
    scope: "turn",
  };
}

function defaultPendingRequestActions(
  request: AppServerPendingRequestNotification,
): PendingRequestAction[] {
  if (isCodexPermissionsApproval(request)) {
    return [
      {
        id: "approval:accept",
        label: "Approve for turn",
        decision: "accept",
        style: "primary",
        fallbackText: "1",
        response: buildCodexPermissionsApprovalResponse(
          request.params.permissions,
          "accept",
        ),
      },
      {
        id: "approval:accept_for_session",
        label: "Approve for session",
        decision: "accept_for_session",
        style: "secondary",
        fallbackText: "2",
        response: buildCodexPermissionsApprovalResponse(
          request.params.permissions,
          "accept_for_session",
        ),
      },
      {
        id: "approval:decline",
        label: "Decline",
        decision: "decline",
        style: "danger",
        fallbackText: "3",
        response: buildCodexPermissionsApprovalResponse(
          request.params.permissions,
          "decline",
        ),
      },
    ];
  }

  if (request.method.includes("commandExecution/requestApproval")) {
    return [
      buildAction({
        decision: "accept",
        fallbackText: "1",
        id: "approval:accept",
        label: "Approve once",
        responseDecision: "accept",
        style: "primary",
      }),
      buildAction({
        decision: "accept_for_session",
        fallbackText: "2",
        id: "approval:accept_for_session",
        label: "Approve for session",
        responseDecision: "accept_for_session",
        style: "secondary",
      }),
      buildAction({
        decision: "decline",
        fallbackText: "3",
        id: "approval:decline",
        label: "Decline",
        responseDecision: "decline",
        style: "danger",
      }),
      buildAction({
        decision: "cancel",
        fallbackText: "4",
        id: "approval:cancel",
        label: "Cancel turn",
        responseDecision: "cancel",
        style: "secondary",
      }),
    ];
  }

  if (request.method.includes("fileChange/requestApproval")) {
    return [
      buildAction({
        decision: "accept",
        fallbackText: "1",
        id: "approval:accept",
        label: "Approve once",
        responseDecision: "accept",
        style: "primary",
      }),
      buildAction({
        decision: "decline",
        fallbackText: "2",
        id: "approval:decline",
        label: "Decline",
        responseDecision: "decline",
        style: "danger",
      }),
      buildAction({
        decision: "cancel",
        fallbackText: "3",
        id: "approval:cancel",
        label: "Cancel turn",
        responseDecision: "cancel",
        style: "secondary",
      }),
    ];
  }

  return [
    buildAction({
      decision: "accept",
      fallbackText: "1",
      id: "approval:accept",
      label: "Approve once",
      responseDecision: "approve",
      style: "primary",
    }),
    buildAction({
      decision: "decline",
      fallbackText: "2",
      id: "approval:decline",
      label: "Decline",
      responseDecision: "decline",
      style: "danger",
    }),
    buildAction({
      decision: "cancel",
      fallbackText: "3",
      id: "approval:cancel",
      label: "Cancel turn",
      responseDecision: "cancel",
      style: "secondary",
    }),
  ];
}

function buildAction(params: {
  decision: PendingRequestActionDecision;
  fallbackText: string;
  id: string;
  label: string;
  responseDecision: unknown;
  style: PendingRequestActionStyle;
}): PendingRequestAction {
  return {
    id: params.id,
    label: params.label,
    decision: params.decision,
    style: params.style,
    fallbackText: params.fallbackText,
    response: { decision: params.responseDecision },
  };
}

function normalizeDecision(
  value: string,
): PendingRequestActionDecision | undefined {
  const normalized = value.trim().toLowerCase().replace(/[-_\s]/g, "");
  if (
    ["acceptforsession", "approveforsession", "allowforsession"].includes(
      normalized,
    )
  ) {
    return "accept_for_session";
  }
  if (
    [
      "acceptwithexecpolicyamendment",
      "approvewithexecpolicyamendment",
      "acceptwithcommandprefix",
    ].includes(normalized)
  ) {
    return "accept_with_execpolicy_amendment";
  }
  if (
    ["applynetworkpolicyamendment", "networkpolicyamendment"].includes(
      normalized,
    )
  ) {
    return "apply_network_policy_amendment";
  }
  if (
    [
      "accept",
      "acceptonce",
      "approve",
      "approveonce",
      "allow",
      "allowonce",
      "yes",
    ].includes(normalized)
  ) {
    return "accept";
  }
  if (["decline", "deny", "reject", "no"].includes(normalized)) {
    return "decline";
  }
  if (["cancel", "abort", "stop"].includes(normalized)) {
    return "cancel";
  }
  return undefined;
}

function legacyOptionResponseDecision(rawDecision: string): string {
  return normalizeDecision(rawDecision) ?? rawDecision;
}

function defaultLabel(
  request: AppServerPendingRequestNotification,
  decision: PendingRequestActionDecision,
): string {
  switch (decision) {
    case "accept":
      return "Approve once";
    case "accept_for_session":
      return hasNetworkApprovalContext(request)
        ? "Allow for conversation"
        : "Approve for session";
    case "accept_with_execpolicy_amendment":
      return "Approve command prefix";
    case "apply_network_policy_amendment":
      return "Apply network rule";
    case "decline":
      return "Decline";
    case "cancel":
      return "Cancel turn";
  }
}

function defaultStyle(decision: PendingRequestActionDecision): PendingRequestActionStyle {
  switch (decision) {
    case "accept":
    case "apply_network_policy_amendment":
      return "primary";
    case "decline":
      return "danger";
    case "accept_for_session":
    case "accept_with_execpolicy_amendment":
    case "cancel":
      return "secondary";
  }
}

function execpolicyLabel(payload: object): string {
  const record = payload as Record<string, unknown>;
  const prefix = record.execpolicy_amendment ?? record.proposed_execpolicy_amendment;
  const command = Array.isArray(prefix)
    ? prefix.filter((part): part is string => typeof part === "string")
    : undefined;
  const rendered = command?.join(" ").trim();
  return rendered ? `Always allow prefix: ${rendered}` : "Always allow command prefix";
}

function networkPolicyLabel(payload: object): string {
  const amendment = (payload as Record<string, unknown>).network_policy_amendment;
  const record =
    amendment && typeof amendment === "object"
      ? (amendment as Record<string, unknown>)
      : undefined;
  const action = readString(record?.action)?.toLowerCase();
  const host = readString(record?.host);
  if (action === "deny") {
    return host ? `Block ${host}` : "Block host";
  }
  return host ? `Allow ${host}` : "Allow host";
}

function hasNetworkApprovalContext(
  request: AppServerPendingRequestNotification,
): boolean {
  return Boolean(
    request.params.network_approval_context ??
      request.params.networkApprovalContext,
  );
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readDiffRefFields(
  record: Record<string, unknown> | undefined,
): Pick<PendingRequestApprovalFileContext, "diffRef" | "diffRefs"> {
  if (!record) {
    return {};
  }
  const diffRef = readDiffRef(record.diffRef);
  const diffRefs = Array.isArray(record.diffRefs)
    ? record.diffRefs
        .map((entry) => readDiffRef(entry))
        .filter((entry): entry is AppServerThreadFileDiffRef => Boolean(entry))
    : undefined;
  return {
    ...(diffRef ? { diffRef } : {}),
    ...(diffRefs?.length ? { diffRefs } : {}),
  };
}

function readDiffRef(value: unknown): AppServerThreadFileDiffRef | undefined {
  const record = asRecord(value);
  const source = readString(record?.source);
  const key = readString(record?.key);
  const threadId = readString(record?.threadId);
  const entryId = readString(record?.entryId);
  const detailId = readString(record?.detailId);
  if (
    (source !== "live" && source !== "thread") ||
    !key ||
    !threadId ||
    !entryId ||
    !detailId
  ) {
    return undefined;
  }
  const backend = readDiffRefBackend(record?.backend);
  return {
    source,
    key,
    threadId,
    entryId,
    detailId,
    ...(backend ? { backend } : {}),
  };
}

function readDiffRefBackend(
  value: unknown,
): AppServerThreadFileDiffRef["backend"] | undefined {
  const backend = readString(value);
  if (backend === "codex" || backend?.startsWith("acp:")) {
    return backend as AppServerThreadFileDiffRef["backend"];
  }
  return undefined;
}

function readFirstString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = readString(record[key]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

function readFirstNonEmptyRawString(
  record: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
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
