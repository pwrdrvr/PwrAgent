import { createHash } from "node:crypto";
import {
  buildPendingRequestActions,
  buildPendingRequestApprovalContext,
  extractPendingRequestApprovalWarnings,
  readPendingRequestSubAgent,
  SANDBOX_BYPASS_APPROVAL_WARNING,
  splitPendingRequestWarnings,
  type PendingRequestAction,
} from "@pwragent/shared/pending-request-response";
import { isSecretFieldLabel, isSecretFieldName } from "@pwragent/shared/secret-field-names";
import {
  MCP_CANCEL_REQUEST_LABEL,
  mcpElicitationPurpose,
  normalizeMcpElicitationMode,
} from "@pwragent/shared/mcp-elicitation-purpose";
import {
  type AppServerMcpElicitationRequestNotification,
  type AppServerPendingRequestNotification,
  type AppServerThreadGuardianReviewDetail,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  MessagingApprovalDecision,
  MessagingApprovalIntent,
} from "@pwragent/messaging-interface";
import {
  applyActionCapabilityLimits,
  measureMessageText,
  type MessagingCapabilityProfile,
} from "@pwragent/messaging-interface";
import { redactCommandText } from "../../util/redact-command-text";
import { redactSecretStringValue } from "../../util/redact-mcp-tool-args";

export function buildApprovalIntent(params: {
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
  directoryPaths?: string[];
  id: string;
  request: AppServerPendingRequestNotification;
}): MessagingApprovalIntent {
  const rawPrompt = stringField(params.request.params.prompt);
  const rawReason = stringField(params.request.params.reason);
  const rawJustification =
    stringField(params.request.params.justification)
    ?? stringField(params.request.params.decisionReason)
    ?? stringField(params.request.params.decision_reason);
  const rawMessage = stringField(params.request.params.message);
  const primaryPrompt =
    rawPrompt
    ?? rawReason
    ?? rawJustification
    ?? rawMessage
    ?? "Approve this action?";
  const primaryBody = splitPendingRequestWarnings(primaryPrompt).body;
  const secondaryReason = [rawReason, rawJustification]
    .map((value) => splitPendingRequestWarnings(value).body)
    .filter((value): value is string => Boolean(value))
    .find((value) => !textContainsNormalized(primaryBody || primaryPrompt, value));
  const prompt = secondaryReason ? `${primaryPrompt}\n\n${secondaryReason}` : primaryPrompt;
  const extraWarnings = extractPendingRequestApprovalWarnings(params.request.params)
    .filter((warning) => !textContainsNormalized(prompt, warning))
    .map((warning) =>
      warning === SANDBOX_BYPASS_APPROVAL_WARNING
        ? warning
        : `Security warning: ${warning}`,
    );
  const warningsBlock = extraWarnings.length > 0 ? extraWarnings.join("\n") : undefined;
  const mcpToolName = params.request.params.acpMcpToolName;
  const mcpToolDetail = mcpToolName
    ? formatMessagingMcpDetail(stringField(params.request.params.acpMcpToolDetail))
    : undefined;
  const command = mcpToolName ? undefined : extractCommand(params.request.params);
  const context = buildPendingRequestApprovalContext(params.request, {
    directoryPaths: params.directoryPaths,
  });
  const fileContext = approvalContextMarkdown(context);
  const mcpContext = mcpElicitationContext(params.request);
  // A generic "yes" has no request identity and can arrive after the
  // proposal was replaced or its conversation rebound to another thread.
  const textResponseKey = isMcpElicitationRequest(params.request)
    && mcpElicitationPurpose(params.request.params) === "confirmation"
    ? createHash("sha256").update(params.id).digest("hex").slice(0, 12) : undefined;
  const decisions = applyActionCapabilityLimits(
    buildDecisions(params.request, textResponseKey),
    params.capabilityProfile,
  );
  const persistentPrefixContext = persistentPrefixMarkdown(decisions);
  const replyInstruction = approvalReplyInstruction(decisions, textResponseKey);
  const subAgentLine = subAgentAttribution(params.request);

  const intent: MessagingApprovalIntent = {
    id: params.id,
    kind: "approval",
    ...(textResponseKey ? { textResponseKey } : {}),
    createdAt: params.createdAt,
    title: mcpToolName ? "MCP Tool Approval" : titleForRequest(params.request),
    ...(context ? { context } : {}),
    body: [
      subAgentLine,
      mcpToolName
        ? markdownCodeBlock(mcpToolDetail ? `${mcpToolName}\n${mcpToolDetail}` : mcpToolName)
        : undefined,
      prompt,
      warningsBlock,
      command
        ? ["Command:", "```shell", stripDisplayShellWrapper(command), "```"].join("\n")
        : undefined,
      persistentPrefixContext,
      fileContext ? ["Context:", fileContext].join("\n") : undefined,
      mcpContext,
      replyInstruction.body,
    ]
      .filter((part): part is string => Boolean(part))
      .join("\n\n"),
    fallbackText: replyInstruction.fallbackText,
    decisions,
  };
  const text = params.capabilityProfile?.text;
  const proposalLength = measureMessageText(`${intent.title}\n\n${intent.body}`,
    text?.encoding === "utf8-bytes" ? "bytes" : "chars");
  // Never offer Allow beside a fragment of a destructive proposal. A
  // provider may explicitly promise complete delivery across several posts.
  if (textResponseKey && text && !text.supportsApprovalContinuation
    && proposalLength > (text.maxApprovalLength ?? text.maxLength)) {
    intent.decisions = intent.decisions.filter((decision) => decision.decision !== "accept");
    const refusal = approvalReplyInstruction(intent.decisions, textResponseKey);
    intent.body = [
      "The complete proposal exceeds this messaging surface's limit. Review and approve it in PwrAgent desktop. You can decline or cancel here.",
      subAgentLine, prompt, mcpContext, refusal.body,
    ].filter(Boolean).join("\n\n");
    intent.fallbackText = refusal.fallbackText;
  }
  return intent;

}

export function buildGuardianOverrideApprovalIntent(params: {
  capabilityProfile?: MessagingCapabilityProfile;
  createdAt: number;
  id: string;
  review: AppServerThreadGuardianReviewDetail & {
    approvalEvent: Record<string, unknown>;
  };
}): MessagingApprovalIntent {
  // Require a per-card response key for text replies so casual chat messages
  // cannot accidentally override a Guardian denial.
  const textResponseKey = createHash("sha256")
    .update(params.id)
    .digest("hex")
    .slice(0, 12);
  const rawDecisions: MessagingApprovalIntent["decisions"] = [
    {
      id: "approval:guardian-approve",
      label: "Approve & retry",
      decision: "accept",
      style: "primary",
      fallbackText: `approve ${textResponseKey}`,
    },
    {
      id: "approval:guardian-dismiss",
      label: "Dismiss",
      decision: "decline",
      style: "secondary",
      fallbackText: `dismiss ${textResponseKey}`,
    },
  ];
  const decisions = applyActionCapabilityLimits(rawDecisions, params.capabilityProfile);
  const replyInstruction = approvalReplyInstruction(decisions, textResponseKey);
  const riskMeta = [
    params.review.riskLevel ? `Risk: ${params.review.riskLevel}` : undefined,
    params.review.userAuthorization
      ? `Authorization: ${params.review.userAuthorization}`
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  const actionBlock = markdownCodeBlock(redactCommandText(params.review.actionSummary));

  const intent: MessagingApprovalIntent = {
    id: params.id,
    kind: "approval",
    textResponseKey,
    guardianOverride: {
      reviewId: params.review.reviewId,
      event: params.review.approvalEvent,
    },
    createdAt: params.createdAt,
    title: "Auto review: Denied",
    body: [
      actionBlock,
      riskMeta || undefined,
      params.review.rationale ? redactSecretStringValue(params.review.rationale) : undefined,
      replyInstruction.body,
    ]
      .filter((part): part is string => Boolean(part))
      .join("\n\n"),
    fallbackText: replyInstruction.fallbackText,
    decisions,
  };
  const text = params.capabilityProfile?.text;
  const proposalLength = measureMessageText(
    `${intent.title}\n\n${intent.body}`,
    text?.encoding === "utf8-bytes" ? "bytes" : "chars",
  );
  if (
    text
    && !text.supportsApprovalContinuation
    && proposalLength > (text.maxApprovalLength ?? text.maxLength)
  ) {
    intent.decisions = intent.decisions.filter((decision) => decision.decision !== "accept");
    const refusal = approvalReplyInstruction(intent.decisions, textResponseKey);
    intent.body = [
      "The complete Guardian denial exceeds this messaging surface's limit. Review and approve it in PwrAgent desktop, or dismiss it here.",
      riskMeta || undefined,
      refusal.body,
    ]
      .filter(Boolean)
      .join("\n\n");
    intent.fallbackText = refusal.fallbackText;
  }
  return intent;
}

/** Longest sub-agent name a prompt repeats; a Claude task can be a paragraph. */
const SUB_AGENT_NAME_MAX_LENGTH = 80;

/**
 * Says which sub-agent asked, when the request waits on the thread that owns
 * it. The name comes from the agent, so it is one plain, bounded line.
 */
function subAgentAttribution(request: AppServerPendingRequestNotification): string | undefined {
  const origin = readPendingRequestSubAgent(request.params.subAgent);
  if (!origin) return undefined;
  const plain = (value: string | undefined) => {
    const line = value?.replace(/\s+/gu, " ").replace(/[`*_[\]<>]/gu, "").trim();
    if (!line) return undefined;
    const points = Array.from(line);
    return points.length > SUB_AGENT_NAME_MAX_LENGTH
      ? `${points.slice(0, SUB_AGENT_NAME_MAX_LENGTH - 1).join("")}…`
      : line;
  };
  const name = plain(origin.label);
  const role = plain(origin.role);
  if (!name) return role ? `Asked by a sub-agent (${role}).` : "Asked by a sub-agent.";
  return role ? `Asked by sub-agent ${name} (${role}).` : `Asked by sub-agent ${name}.`;
}

function titleForRequest(request: AppServerPendingRequestNotification): string {
  if (isMcpElicitationRequest(request)) {
    switch (mcpElicitationPurpose(request.params)) {
      case "tool-approval": return "Tool Approval";
      case "confirmation": return "MCP Confirmation";
      case "form": return "MCP Input";
      case "agent-question": return "Question";
      case "url": return "MCP Link";
    }
  }
  if (request.method.toLowerCase().includes("command")) {
    return "Command Approval";
  }
  if (request.method.toLowerCase().includes("file")) {
    return "File Change Approval";
  }
  return "Approval Needed";
}

function buildDecisions(
  request: AppServerPendingRequestNotification,
  textResponseKey?: string,
): MessagingApprovalIntent["decisions"] {
  if (isMcpElicitationRequest(request)) {
    const canAccept = mcpElicitationCanAcceptWithoutFormInput(request);
    return [
      ...(canAccept
        ? [
            {
              id: "approval:mcp:accept",
              label: "Allow",
              decision: "accept" as const,
              style: "primary" as const,
              fallbackText: textResponseKey ? `approve ${textResponseKey}` : "yes",
              response: {
                action: "accept",
                content: {},
                _meta: null,
              },
            },
          ]
        : []),
      {
        id: "approval:mcp:decline",
        label: "Decline",
        decision: "decline" as const,
        style: "danger" as const,
        fallbackText: textResponseKey ? `decline ${textResponseKey}` : "no",
        response: {
          action: "decline",
          content: null,
          _meta: null,
        },
      },
      {
        id: "approval:mcp:cancel",
        label: MCP_CANCEL_REQUEST_LABEL,
        decision: "cancel" as const,
        style: "secondary" as const,
        fallbackText: textResponseKey ? `cancel ${textResponseKey}` : "cancel",
        response: {
          action: "cancel",
          content: null,
          _meta: null,
        },
      },
    ];
  }
  const actions = buildPendingRequestActions(request);
  const presentedActions = actions.map((action) => ({
    action,
    description:
      action.decision === "accept_with_execpolicy_amendment"
        ? execpolicyPrefix(action)
        : undefined,
  }));
  const describedPersistentCount = presentedActions.filter(
    ({ description }) => Boolean(description),
  ).length;
  let persistentIndex = 0;

  return presentedActions.map(({ action, description }) => {
    const isPersistent = action.decision === "accept_with_execpolicy_amendment";
    if (description) {
      persistentIndex += 1;
    }
    return {
      id: action.id,
      label: isPersistent && description
        ? `Always allow prefix${describedPersistentCount > 1 ? ` ${persistentIndex}` : ""}`
        : action.label,
      ...(description ? { description } : {}),
      decision: messagingDecisionFromPendingAction(action),
      style: action.style,
      fallbackText: action.fallbackText,
      response: action.response,
    };
  });
}

function execpolicyPrefix(action: PendingRequestAction): string | undefined {
  const responseDecision =
    "decision" in action.response ? objectField(action.response.decision) : undefined;
  const amendment = objectField(
    responseDecision?.acceptWithExecpolicyAmendment
    ?? responseDecision?.accept_with_execpolicy_amendment,
  );
  const rawPrefix =
    amendment?.execpolicy_amendment
    ?? amendment?.proposed_execpolicy_amendment;
  if (Array.isArray(rawPrefix)) {
    const rendered = rawPrefix
      .filter((part): part is string => typeof part === "string" && Boolean(part.trim()))
      .join(" ");
    if (rendered) {
      return rendered;
    }
  }

  const separatorIndex = action.label.indexOf(": ");
  return separatorIndex > 0
    ? action.label.slice(separatorIndex + 2).trim() || undefined
    : undefined;
}

function persistentPrefixMarkdown(
  decisions: MessagingApprovalIntent["decisions"],
): string | undefined {
  const persistent = decisions.filter(
    (decision) =>
      decision.decision === "accept_with_execpolicy_amendment"
      && Boolean(decision.description),
  );
  if (persistent.length === 0) {
    return undefined;
  }
  if (persistent.length === 1) {
    return [
      "Persistent prefix:",
      "```shell",
      persistent[0]!.description!,
      "```",
    ].join("\n");
  }

  return [
    "Persistent prefixes:",
    ...persistent.flatMap((decision) => [
      `${decision.label}:`,
      "```shell",
      decision.description!,
      "```",
    ]),
  ].join("\n");
}

function isMcpElicitationRequest(
  request: AppServerPendingRequestNotification,
): request is AppServerMcpElicitationRequestNotification {
  return request.method === "mcpServer/elicitation/request";
}

function mcpElicitationContext(
  request: AppServerPendingRequestNotification,
): string | undefined {
  if (!isMcpElicitationRequest(request)) {
    return undefined;
  }
  if (normalizeMcpElicitationMode(request.params.mode) === "url") {
    // Never the address itself: chat history keeps its one-time query
    // state, and link previews fetch the page before anyone consents.
    const host = urlHost(request.params.url);
    return [
      `${request.params.serverName || "An MCP server"} asks to open a page${host ? ` on \`${host}\`` : ""}.`,
      "Open it from PwrAgent desktop, which shows the full address first. You can still decline or cancel it here.",
    ].join(" ");
  }
  if (!mcpElicitationCanAcceptWithoutFormInput(request)) {
    return "This request includes fields that must be completed in PwrAgent desktop. You can still decline or cancel it here.";
  }
  const lines = [
    request.params.serverName ? `MCP server: ${request.params.serverName}` : undefined,
    ...mcpToolParamLines(request),
  ].filter((line): line is string => Boolean(line));
  return lines.length > 0 ? lines.join("\n") : undefined;
}

// The rows the desktop card draws from `tool_params_display`, so a remote
// approver sees the same arguments. A value under a secret-looking name is
// withheld whole; others pass the command-text redaction and a length cap.
function mcpToolParamLines(request: AppServerMcpElicitationRequestNotification): string[] {
  const rows = objectField(request.params._meta)?.tool_params_display;
  if (!Array.isArray(rows)) {
    return [];
  }
  return rows.flatMap((row) => {
    const record = objectField(row);
    const name = stringField(record?.name) ?? stringField(record?.key);
    const fieldLabel = stringField(record?.label) ?? stringField(record?.display_name) ?? name;
    // An inline review comment is labelled by its file and line, which the
    // secret checks below never read.
    const location = stringField(record?.location);
    const label = location ?? fieldLabel;
    if (!record || !label) {
      return [];
    }
    const raw = typeof record.value === "string" ? record.value : JSON.stringify(record.value) ?? "";
    const value = isSecretFieldName(name ?? fieldLabel ?? "") || isSecretFieldLabel(fieldLabel ?? "") || /^bearer\s+/i.test(raw.trim())
      ? "[redacted]"
      : redactCommandText(raw.replace(JSON_SECRET_MEMBER, "$1\"[redacted]\""));
    // A chat message cannot hold a whole pull request body, so it says how
    // much it left out rather than passing a fragment off as the value.
    return [`${label}: ${value.length > MCP_PARAM_VALUE_LIMIT
      ? `${value.slice(0, MCP_PARAM_VALUE_LIMIT)}… (${value.length.toLocaleString("en-US")} characters; the desktop card shows all of it)`
      : value}`];
  });
}

// The same names as JSON members inside an object-valued argument, which
// redactCommandText's `key=value` patterns never match.
const JSON_SECRET_MEMBER =
  /("[^"]*?(?:api[-_]?key|token|secret|password|authorization)"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|[^,}\]\s]+)/gi;
const MCP_PARAM_VALUE_LIMIT = 300;

function mcpElicitationCanAcceptWithoutFormInput(
  request: AppServerMcpElicitationRequestNotification,
): boolean {
  if (normalizeMcpElicitationMode(request.params.mode) === "url") {
    // Consent belongs where the full address is visible; see above.
    return false;
  }
  const schema = request.params.requestedSchema;
  const isComputerUsePrompt =
    request.params.serverName === "cua_repl"
    && objectField(request.params._meta)?.connector_id === "computer-use";
  if (schema === undefined && isComputerUsePrompt) {
    return true;
  }
  if (
    !schema
    || typeof schema !== "object"
    || Array.isArray(schema)
    || schema.type !== "object"
  ) {
    return false;
  }
  const required = Array.isArray(schema.required) ? schema.required : [];
  return required.length === 0;
}

function urlHost(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    return new URL(value).hostname || undefined;
  } catch {
    return undefined;
  }
}

function objectField(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function messagingDecisionFromPendingAction(
  action: PendingRequestAction,
): MessagingApprovalDecision {
  return action.decision;
}

function approvalReplyInstruction(
  decisions: MessagingApprovalIntent["decisions"],
  textResponseKey?: string,
): { body: string; fallbackText: string } {
  const examples = new Set<string>();
  for (const decision of decisions) {
    if (decision.fallbackText) {
      examples.add(decision.fallbackText);
    }
  }
  if (!textResponseKey && decisions.some((decision) => decision.decision === "accept")) {
    examples.add("yes");
  }
  if (decisions.some((decision) => decision.decision === "accept_for_session")) {
    examples.add("yes for this session");
  }
  if (
    decisions.some(
      (decision) => decision.decision === "accept_with_execpolicy_amendment",
    )
  ) {
    examples.add("approve and remember");
  }
  if (!textResponseKey && decisions.some((decision) => decision.decision === "decline")) {
    examples.add("no");
  }
  if (!textResponseKey && decisions.some((decision) => decision.decision === "cancel")) {
    examples.add("cancel");
  }

  if (!examples.size) {
    return {
      body: "Use a supported provider action to respond.",
      fallbackText: "Use a supported provider action to respond.",
    };
  }

  const quotedExamples = Array.from(examples, (example) => `"${example}"`);
  const list =
    quotedExamples.length === 1
      ? quotedExamples[0]!
      : `${quotedExamples.slice(0, -1).join(", ")}, or ${quotedExamples.at(-1)}`;
  return {
    body: `Reply with ${list}, or use a button.`,
    fallbackText: `Reply with ${Array.from(examples).join(", ")}, or use a button.`,
  };
}

function extractCommand(
  params: AppServerPendingRequestNotification["params"],
): string | undefined {
  const promptCommand =
    commandFromApprovalText(stringField(params.prompt)) ??
    commandFromApprovalText(stringField(params.reason));
  const direct =
    stringField(params.command) ??
    stringField(params.shellCommand) ??
    stringField(params.commandText);
  if (direct && !isGenericShellToolTitle(direct)) {
    return direct;
  }
  if (promptCommand) {
    return promptCommand;
  }
  if (direct) {
    return direct;
  }

  const command = params.command;
  if (command && typeof command === "object" && !Array.isArray(command)) {
    const record = command as Record<string, unknown>;
    return (
      stringField(record.command) ??
      stringField(record.cmd) ??
      stringField(record.text)
    );
  }

  return undefined;
}

function commandFromApprovalText(text: string | undefined): string | undefined {
  const match = /^Requesting approval to Running:\s*(.+)$/imu.exec(text ?? "");
  return match?.[1]?.trim() || undefined;
}

function isGenericShellToolTitle(command: string): boolean {
  return /^(?:bash|shell|sh|zsh|terminal|tool)$/i.test(command.trim());
}

function approvalContextMarkdown(
  context: ReturnType<typeof buildPendingRequestApprovalContext>,
): string | undefined {
  if (!context) {
    return undefined;
  }

  const lines: string[] = [];
  if (context.action) {
    lines.push(`Action: ${context.action}`);
  }
  const fileContexts = context.files?.length
    ? context.files
    : context.displayPath && context.path
      ? [
          {
            action: context.action,
            additions: undefined,
            diff: context.diff,
            displayPath: context.displayPath,
            path: context.path,
            removals: undefined,
          },
        ]
      : [];

  if (fileContexts.length === 1) {
    const file = fileContexts[0]!;
    if (file.action && file.action !== context.action) {
      lines.push(`Action: ${file.action}`);
    }
    lines.push(`File: ${file.displayPath}`);
  } else if (fileContexts.length > 1) {
    lines.push("Files:");
    for (const file of fileContexts) {
      lines.push(`- ${file.displayPath}${file.action ? ` (${file.action})` : ""}`);
    }
  } else if (context.displayPath) {
    lines.push(`File: ${context.displayPath}`);
  }
  if (context.displayBlockedPath && !fileContexts.some((file) => file.path === context.blockedPath)) {
    lines.push(`Path: ${context.displayBlockedPath}`);
  }
  if (context.displayGrantRoot) {
    lines.push(`Write root: ${context.displayGrantRoot}`);
  }
  if (context.additionalFileSystem?.read?.length) {
    lines.push(`Read access: ${context.additionalFileSystem.read.map((entry) => entry.displayPath).join(", ")}`);
  }
  if (context.additionalFileSystem?.write?.length) {
    lines.push(`Write access: ${context.additionalFileSystem.write.map((entry) => entry.displayPath).join(", ")}`);
  }
  if (context.networkTarget) {
    lines.push(`Network: ${context.networkTarget}`);
  } else if (context.additionalNetwork) {
    lines.push("Network: allowed");
  }
  if (context.macosPermissions?.length) {
    lines.push(
      `macOS: ${context.macosPermissions.map((permission) => `${permission.label}: ${permission.access}`).join(", ")}`,
    );
  }
  const diffSummary = summarizeApprovalDiffs(fileContexts, context.diff);
  if (diffSummary) {
    lines.push(`Diff: ${diffSummary}`);
  }

  return lines.join("\n") || undefined;
}

function textContainsNormalized(haystack: string, needle: string): boolean {
  const normalizedNeedle = needle.trim().replace(/\s+/g, " ");
  if (!normalizedNeedle) {
    return true;
  }
  return haystack.trim().replace(/\s+/g, " ").includes(normalizedNeedle);
}

function summarizeApprovalDiffs(
  files: Array<{
    additions?: number;
    diff?: string;
    diffRef?: unknown;
    diffRefs?: unknown[];
    omittedReason?: string;
    removals?: number;
  }>,
  fallbackDiff: string | undefined,
): string | undefined {
  if (files.length) {
    const filesWithDiff = files.filter((file) =>
      Boolean(file.diff || file.diffRef || file.diffRefs?.length || file.omittedReason),
    );
    if (!filesWithDiff.length) {
      return undefined;
    }
    const totals = filesWithDiff.reduce<{ additions: number; removals: number }>(
      (sum, file) => {
        const counted = countDiffLines(file.diff);
        return {
          additions: sum.additions + (file.additions ?? counted.additions),
          removals: sum.removals + (file.removals ?? counted.removals),
        };
      },
      { additions: 0, removals: 0 },
    );
    return `${filesWithDiff.length.toLocaleString()} file${
      filesWithDiff.length === 1 ? "" : "s"
    }, +${totals.additions.toLocaleString()} -${totals.removals.toLocaleString()}`;
  }
  if (!fallbackDiff) {
    return undefined;
  }
  const counted = countDiffLines(fallbackDiff);
  return `+${counted.additions.toLocaleString()} -${counted.removals.toLocaleString()}`;
}

function countDiffLines(diff: string | undefined): {
  additions: number;
  removals: number;
} {
  if (!diff) {
    return { additions: 0, removals: 0 };
  }
  let additions = 0;
  let removals = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    if (line.startsWith("+")) {
      additions += 1;
    } else if (line.startsWith("-")) {
      removals += 1;
    }
  }
  return { additions, removals };
}

function stripDisplayShellWrapper(command: string): string {
  const match = /^\/bin\/(?:zsh|bash|sh)\s+-lc\s+(['"])([\s\S]*)\1$/.exec(command.trim());
  return match?.[2] ?? command;
}

function formatMessagingMcpDetail(detail: string | undefined): string | undefined {
  if (!detail) {
    return undefined;
  }
  const redacted = redactSecretStringValue(detail);
  return redacted.length > MCP_PARAM_VALUE_LIMIT
    ? `${redacted.slice(0, MCP_PARAM_VALUE_LIMIT)}… (${redacted.length.toLocaleString("en-US")} characters; the desktop card shows all of it)`
    : redacted;
}

function markdownCodeBlock(text: string, language = ""): string {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  const longestFence = [...normalized.matchAll(/`{3,}/gu)].reduce(
    (max, match) => Math.max(max, match[0].length),
    2,
  );
  const fence = "`".repeat(longestFence + 1);
  const languageTag = language.trim();
  return `${fence}${languageTag}\n${normalized}\n${fence}`;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
