import type {
  AppServerBackendKind,
  AppServerMcpElicitationRequestNotification,
  AppServerPendingRequestNotification,
  AppServerToolRequestUserInputNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  ListOperatorRequestsResponse,
  OperatorAsyncQuestion,
} from "@pwragent/shared/contracts/operator-requests";
import {
  extractPendingRequestApprovalWarnings,
  readPendingRequestBypassSandbox,
  readPendingRequestDistinctReason,
  readPendingRequestNetworkTarget,
} from "@pwragent/shared/pending-request-response";
import type { ThreadDependencyOperatorRequest } from "@pwragent/shared/contracts/thread-dependencies";
import { graphemePrefix } from "@pwragent/shared/text-graphemes";
import { threadTodoThreadKey } from "@pwragent/shared/contracts/thread-todos";
import {
  operatorQuestionItemKey,
  operatorServerRequestItemKey,
} from "@pwragent/shared/contracts/operator-requests";
import {
  createMcpElicitationState,
  mcpElicitationPurposeLabel,
  type PendingMcpInteractionState,
} from "../thread-detail/mcp-elicitation";
import { approvalDisplayCommand } from "../thread-detail/approval-display-command";

/**
 * What a thread is waiting on the operator for. Every kind but `question`
 * and `dependency` pauses its turn until it is answered. A `dependency` is a
 * request from a thread that another thread waits on; it ends with the hold
 * behind it, never by being seen.
 */
export type OperatorWaitKind =
  | "approval"
  | "mcp-approval"
  | "mcp-input"
  | "questionnaire"
  | "question"
  | "dependency";

export type OperatorWait = {
  /** Seen-mark key. */
  key: string;
  kind: OperatorWaitKind;
  backend: AppServerBackendKind;
  federationTarget?: FederationRemoteTarget;
  threadId: string;
  threadTitle?: string;
  /** `backend:threadId`. */
  threadKey: string;
  title: string;
  /** What follows the kind label on the row's second line. */
  detail?: string;
  createdAt: number;
  /** The server request to answer, for the kinds that pause a turn. */
  request?: AppServerPendingRequestNotification;
  /** Parsed elicitation, for the two MCP kinds. */
  mcp?: PendingMcpInteractionState;
  question?: OperatorAsyncQuestion;
  dependency?: ThreadDependencyOperatorRequest;
};

/** The chip and row label for each kind. */
export const OPERATOR_WAIT_LABELS: Record<OperatorWaitKind, string> = {
  approval: "Approval",
  "mcp-approval": "MCP approval",
  "mcp-input": "MCP input",
  questionnaire: "Input needed",
  question: "Question",
  dependency: "Waiting on you",
};

/**
 * The label a surface shows for a wait. An MCP request is named by its
 * purpose, as its card names it: an empty form may be a tool approval or a
 * server's own confirmation.
 */
export function operatorWaitLabel(wait: Pick<OperatorWait, "kind" | "mcp">): string {
  return wait.mcp ? mcpElicitationPurposeLabel(wait.mcp.purpose) : OPERATOR_WAIT_LABELS[wait.kind];
}

/** Lower is more urgent: what the sidebar chip names when a thread has several. */
const KIND_RANK: Record<OperatorWaitKind, number> = {
  approval: 0,
  "mcp-approval": 1,
  "mcp-input": 2,
  questionnaire: 3,
  dependency: 4,
  question: 5,
};

const MAX_TITLE_LENGTH = 160;

export function isBlockingWait(wait: Pick<OperatorWait, "kind">): boolean {
  return wait.kind !== "question" && wait.kind !== "dependency";
}

/** Paused turns first, then by kind, then newest first. */
export function compareOperatorWaits(left: OperatorWait, right: OperatorWait): number {
  return KIND_RANK[left.kind] - KIND_RANK[right.kind]
    || right.createdAt - left.createdAt;
}

/** The kind a thread's chip names: its most urgent wait. */
export function leadingOperatorWait(waits: readonly OperatorWait[]): OperatorWait | undefined {
  let lead: OperatorWait | undefined;
  for (const wait of waits) {
    if (!lead || compareOperatorWaits(wait, lead) < 0) lead = wait;
  }
  return lead;
}

export function buildOperatorWaits(response: ListOperatorRequestsResponse): OperatorWait[] {
  const waits: OperatorWait[] = [];
  for (const entry of response.serverRequests) {
    const wait = waitForServerRequest(entry.backend, entry.notification, entry.createdAt, entry.federationTarget);
    if (wait) waits.push({ ...wait, threadTitle: entry.threadTitle });
  }
  for (const question of response.questions) {
    const wait = waitForQuestion(question);
    if (wait) waits.push({ ...wait, threadTitle: question.threadTitle });
  }
  return waits.sort(compareOperatorWaits);
}

function waitForServerRequest(
  backend: AppServerBackendKind,
  request: AppServerPendingRequestNotification,
  createdAt: number,
  federationTarget?: FederationRemoteTarget,
): OperatorWait | undefined {
  const { threadId, requestId } = request.params;
  if (typeof threadId !== "string" || typeof requestId !== "string") return undefined;
  const base = {
    key: operatorServerRequestItemKey(backend, threadId, requestId, federationTarget),
    backend,
    threadId,
    threadKey: threadTodoThreadKey({ backend, threadId, federationTarget }),
    federationTarget,
    createdAt,
    request,
  };
  if (request.method === "mcpServer/elicitation/request") {
    const mcp = createMcpElicitationState(
      request as AppServerMcpElicitationRequestNotification,
    );
    if (!mcp) {
      return { ...base, kind: "mcp-input", title: "An MCP server needs input" };
    }
    const title = firstLine(mcp.message);
    if (mcp.mode === "url") {
      return {
        ...base,
        kind: "mcp-input",
        mcp,
        title,
        detail: `opens ${urlHost(mcp.url?.url) ?? mcp.serverName}`,
      };
    }
    if (mcp.form?.empty) {
      return { ...base, kind: "mcp-approval", mcp, title, detail: mcp.serverName };
    }
    const fields = mcp.form?.fields.length ?? 0;
    return {
      ...base,
      kind: "mcp-input",
      mcp,
      title,
      detail: `${mcp.serverName} · ${fields} field${fields === 1 ? "" : "s"}`,
    };
  }
  if (request.method === "item/tool/requestUserInput") {
    const questions = Array.isArray(
      (request as AppServerToolRequestUserInputNotification).params.questions,
    )
      ? (request as AppServerToolRequestUserInputNotification).params.questions
      : [];
    const first = questions[0];
    const title = firstLine(
      (typeof first?.question === "string" && first.question)
        || (typeof first?.header === "string" && first.header)
        || "The thread has questions for you",
    );
    return {
      ...base,
      kind: "questionnaire",
      title,
      detail: `${questions.length} question${questions.length === 1 ? "" : "s"}`,
    };
  }
  return { ...base, kind: "approval", ...approvalText(request) };
}

function approvalText(
  request: AppServerPendingRequestNotification,
): { title: string; detail?: string } {
  const bypassSandbox = readPendingRequestBypassSandbox(request.params);
  const warnings = extractPendingRequestApprovalWarnings(request.params);
  const networkTarget = readPendingRequestNetworkTarget(request.params);
  if (request.params.acpMcpToolName) {
    const detail = bypassSandbox
      ? "MCP tool · outside sandbox"
      : warnings[0]
        ? `MCP tool · ${firstLine(warnings[0])}`
        : "MCP tool";
    return { title: truncate(`Use ${request.params.acpMcpToolName}`), detail };
  }
  const command = approvalDisplayCommand(request.params);
  if (command) {
    const distinctReason = readPendingRequestDistinctReason(request.params, command);
    const detail = bypassSandbox
      ? "outside sandbox"
      : warnings[0]
        ? firstLine(warnings[0])
        : networkTarget
          ? networkTarget
          : distinctReason
            ? firstLine(distinctReason)
            : "command";
    return { title: truncate(`Run ${firstLine(command)}`), detail };
  }
  if (request.method === "item/fileChange/requestApproval") {
    const detail = bypassSandbox
      ? "outside sandbox"
      : warnings[0]
        ? firstLine(warnings[0])
        : "file changes";
    return { title: "Apply file changes", detail };
  }
  const text = [request.params.prompt, request.params.reason]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (request.method === "review/requestApproval") {
    return { title: text ? firstLine(text) : "Start the review", detail: "review" };
  }
  const detail = bypassSandbox
    ? "outside sandbox"
    : warnings[0]
      ? firstLine(warnings[0])
      : undefined;
  return {
    title: text ? firstLine(text) : "Continue this turn",
    ...(detail ? { detail } : {}),
  };
}

function waitForQuestion(question: OperatorAsyncQuestion): OperatorWait | undefined {
  const first = question.questions[0];
  if (!first) return undefined;
  const count = question.questions.length;
  const options = first.options?.length ?? 0;
  return {
    key: operatorQuestionItemKey(question.backend, question.threadId, question.messageId, question.federationTarget),
    kind: "question",
    backend: question.backend,
    threadId: question.threadId,
    threadKey: threadTodoThreadKey(question),
    federationTarget: question.federationTarget,
    title: firstLine(first.title),
    detail: count > 1
      ? `${count} questions`
      : options > 0
        ? `${options} option${options === 1 ? "" : "s"}`
        : undefined,
    createdAt: question.createdAt,
    question,
  };
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  return truncate(line);
}

export function truncate(text: string): string {
  return text.length > MAX_TITLE_LENGTH ? `${graphemePrefix(text, MAX_TITLE_LENGTH - 1)}…` : text;
}

function urlHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}
