import path from "node:path";
import {
  FORGE_AGENT_WRITE_TOOL_GROUPS,
  type ForgeAgentToolGroup,
  type ForgeAgentWriteToolName,
} from "@pwragent/shared/contracts/forge-agent-tools";
import { ForgeReadError, type ForgeRepository } from "./forge-tool-contract";
import type { StackToolArgs } from "../stacks/stack-operations-service";

/**
 * Pull request (GitLab merge request), issue and CI write tools for GitHub and GitLab.
 * Each acts in the calling thread's own repository (the `repository` argument
 * only chooses among its linked remotes), so no tool here accepts a thread or
 * Federation target. Names say "pull request" for both providers.
 */
export const FORGE_PR_READ_OPERATIONS = [
  "list_stacks",
  "plan_stack_operation",
  "get_pull_request",
  "list_pull_requests",
  "list_pull_request_files",
  "get_pull_request_diff",
  "list_pull_request_reviews",
  "list_pull_request_review_threads",
  "list_pull_request_artifacts",
  "get_pull_request_artifact",
  "get_issue",
  "list_issue_comments",
  "search_issues",
] as const;
export const FORGE_PR_WRITE_OPERATIONS = Object.keys(FORGE_AGENT_WRITE_TOOL_GROUPS) as ForgeAgentWriteToolName[];
export const FORGE_PR_TOOL_OPERATIONS = [...FORGE_PR_READ_OPERATIONS, ...FORGE_PR_WRITE_OPERATIONS] as const;
export type ForgePrReadOperation = typeof FORGE_PR_READ_OPERATIONS[number];
export type ForgePrToolOperation = ForgePrReadOperation | ForgeAgentWriteToolName;

export type ForgeAttachment = { path: string; alt?: string };
export type ForgeReviewComment = { path: string; line: number; side?: "LEFT" | "RIGHT"; startLine?: number; startSide?: "LEFT" | "RIGHT"; body: string };
export type ForgePrToolArgs = StackToolArgs & {
  repository?: ForgeRepository;
  runId?: number;
  number?: number;
  pullRequests?: number[];
  url?: string;
  branch?: string;
  state?: "open" | "closed" | "all";
  head?: string;
  base?: string;
  page?: number;
  perPage?: number;
  after?: string;
  unresolvedOnly?: boolean;
  includePatch?: boolean;
  path?: string;
  maxChars?: number;
  startChar?: number;
  diffSnapshot?: string;
  query?: string;
  kind?: "pr" | "issue";
  title?: string;
  body?: string;
  draft?: boolean;
  attachments?: ForgeAttachment[];
  addLabels?: string[];
  removeLabels?: string[];
  reviewers?: string[];
  stateReason?: "completed" | "not_planned" | "reopened";
  commentId?: number;
  reviewThreadId?: string;
  resolved?: boolean;
  event?: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
  comments?: ForgeReviewComment[];
  commitId?: string;
  method?: "merge" | "squash" | "rebase";
  expectedHeadSha?: string;
  parentNumber?: number;
  /** GitLab link evidence settled by preflight and carried through approval. */
  stackLink?: StackLinkEvidence;
  commitTitle?: string;
  commitMessage?: string;
  notifyOnMerge?: boolean;
  registerStack?: boolean;
  artifactNumber?: number;
  artifactName?: string;
  artifactType?: "generic" | "embedded_html";
  bodyFile?: string;
  commitOid?: string;
  includeBody?: boolean;
};

export type StackLinkEvidence = {
  childBranch: string;
  childBase: string;
  parentBranch: string;
  parentBase: string;
  parentHead: string;
  trunk: string;
};

export const FORGE_BODY_MAX_CHARS = 65_000;
export const FORGE_ATTACHMENTS_MAX = 10;
export const FORGE_STACK_MAX_PULL_REQUESTS = 100;
export const FORGE_ARTIFACT_NAME_MAX_CHARS = 256;
export const FORGE_ARTIFACT_TYPES = ["generic", "embedded_html"] as const;
export type ForgeArtifactType = typeof FORGE_ARTIFACT_TYPES[number];
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const LABEL_MAX = 50;

/** Infer GitHub PR artifact type from explicit type or bodyFile extension (.html/.htm -> embedded_html). */
export function resolveArtifactType(artifactType: unknown, bodyFile: unknown): ForgeArtifactType {
  if (artifactType === "generic" || artifactType === "embedded_html") return artifactType;
  if (typeof bodyFile === "string" && /\.html?$/i.test(bodyFile)) return "embedded_html";
  return "generic";
}

const FIELDS: Record<ForgePrToolOperation, string[]> = {
  list_stacks: [],
  plan_stack_operation: ["operation", "stack", "branch", "from", "stopBefore", "mode", "branches", "name", "newThread", "carryChanges", "askToSettle"],
  apply_stack_operation: ["planId", "operation", "stack", "branch", "from", "stopBefore", "mode", "branches", "name", "newThread", "carryChanges", "askToSettle"],
  publish_stack_layer: ["number", "expectedHeadSha", "parentNumber"],
  create_pull_request_stack: ["pullRequests"],
  manage_stack_operation: ["opId", "action", "threadId", "stack"],
  get_pull_request: ["number", "url", "branch"],
  list_pull_requests: ["state", "head", "base", "page", "perPage"],
  list_pull_request_files: ["number", "includePatch", "page", "perPage"],
  get_pull_request_diff: ["number", "path", "maxChars", "startChar", "diffSnapshot"],
  list_pull_request_reviews: ["number", "page", "perPage"],
  list_pull_request_review_threads: ["number", "unresolvedOnly", "perPage", "after"],
  list_pull_request_artifacts: ["number", "commitOid", "includeBody", "page", "perPage"],
  get_pull_request_artifact: ["number", "artifactNumber", "maxChars", "startChar"],
  get_issue: ["number"],
  list_issue_comments: ["number", "kind", "page", "perPage"],
  search_issues: ["query", "kind", "state", "page", "perPage"],
  create_pull_request: ["title", "body", "head", "base", "draft", "attachments", "addLabels", "reviewers", "registerStack"],
  update_pull_request: ["number", "title", "body", "base", "state", "draft", "attachments", "addLabels", "removeLabels", "reviewers", "registerStack"],
  publish_pull_request_artifact: ["number", "artifactName", "artifactType", "body", "bodyFile", "commitOid", "attachments"],
  delete_pull_request_artifact: ["number", "artifactNumber", "artifactName"],
  add_issue_comment: ["number", "kind", "body", "attachments"],
  reply_to_review_comment: ["number", "commentId", "reviewThreadId", "body"],
  submit_pull_request_review: ["number", "event", "body", "comments", "commitId"],
  resolve_review_thread: ["reviewThreadId", "resolved", "number"],
  create_issue: ["title", "body", "attachments", "addLabels"],
  update_issue: ["number", "title", "body", "state", "stateReason", "attachments", "addLabels", "removeLabels"],
  merge_pull_request: ["number", "method", "expectedHeadSha", "commitTitle", "commitMessage", "notifyOnMerge"],
  rerun_failed_ci_jobs: ["runId"],
};
const REQUIRED: Partial<Record<ForgePrToolOperation, string[]>> = {
  plan_stack_operation: ["operation"],
  publish_stack_layer: ["number"],
  create_pull_request_stack: ["pullRequests"],
  manage_stack_operation: ["action"],
  list_pull_request_files: ["number"],
  get_pull_request_diff: ["number"],
  list_pull_request_reviews: ["number"],
  list_pull_request_review_threads: ["number"],
  list_pull_request_artifacts: ["number"],
  get_pull_request_artifact: ["number", "artifactNumber"],
  get_issue: ["number"],
  list_issue_comments: ["number"],
  search_issues: ["query"],
  create_pull_request: ["title", "head"],
  update_pull_request: ["number"],
  publish_pull_request_artifact: ["number", "artifactName"],
  delete_pull_request_artifact: ["number"],
  add_issue_comment: ["number", "body"],
  reply_to_review_comment: ["number", "body"],
  submit_pull_request_review: ["number", "event"],
  resolve_review_thread: ["reviewThreadId", "resolved"],
  create_issue: ["title"],
  update_issue: ["number"],
  merge_pull_request: ["number", "expectedHeadSha"],
  rerun_failed_ci_jobs: ["runId"],
};

export function forgePrToolRequiredFields(operation: ForgePrToolOperation): string[] {
  return REQUIRED[operation] ?? [];
}

export function isForgePrToolOperation(value: string): value is ForgePrToolOperation {
  return (FORGE_PR_TOOL_OPERATIONS as readonly string[]).includes(value);
}

/** The policy group that governs one call. Approving or blocking a PR is a merge-class decision. */
export function forgePrToolGroup(operation: ForgePrToolOperation, args: Pick<ForgePrToolArgs, "event">): ForgeAgentToolGroup {
  if ((FORGE_PR_READ_OPERATIONS as readonly string[]).includes(operation)) return "read";
  if (operation === "submit_pull_request_review" && args.event && args.event !== "COMMENT") return "approve_merge";
  return FORGE_AGENT_WRITE_TOOL_GROUPS[operation as ForgeAgentWriteToolName];
}

function fail(message: string): never {
  throw new ForgeReadError("invalid_arguments", message);
}
function text(args: Record<string, unknown>, key: string, max: number, options: { allowEmpty?: boolean } = {}): void {
  const value = args[key];
  if (value === undefined) return;
  if (typeof value !== "string" || value.length > max || (!options.allowEmpty && !value.trim())) fail(`${key} must be a ${options.allowEmpty ? "" : "nonempty "}string of at most ${max} characters.`);
}
function integer(args: Record<string, unknown>, key: string, min: number, max: number): void {
  const value = args[key];
  if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max)) fail(`${key} must be an integer from ${min} to ${max}.`);
}
function oneOf(args: Record<string, unknown>, key: string, values: readonly string[]): void {
  if (args[key] !== undefined && !values.includes(args[key] as string)) fail(`${key} must be one of ${values.join(", ")}.`);
}
function bool(args: Record<string, unknown>, key: string): void {
  if (args[key] !== undefined && typeof args[key] !== "boolean") fail(`${key} must be boolean.`);
}
function names(args: Record<string, unknown>, key: string): void {
  const value = args[key];
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length > LABEL_MAX || value.some((item) => typeof item !== "string" || !item.trim() || item.length > 100)) fail(`${key} must be a list of at most ${LABEL_MAX} nonempty names.`);
}
/** Branch names travel in URLs and gh arguments; refuse anything git itself would refuse. */
export function isSafeRefName(value: string): boolean {
  return value.length <= 255
    && ![...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)
    && !/[\s~^:?*[\\]|\.\.|@\{|^[-/.]|[/.]$|\/\/|\.lock$/.test(value);
}

export function validateForgePrToolArgs(operation: string, value: unknown): asserts value is ForgePrToolArgs {
  if (!isForgePrToolOperation(operation) || !value || typeof value !== "object" || Array.isArray(value)) fail("Provide a known GitHub tool operation and an argument object.");
  const args = value as Record<string, unknown>;
  const allowed = ["repository", ...FIELDS[operation]];
  const unknown = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknown) fail(`Unknown argument for ${operation}: ${unknown}.`);
  for (const key of forgePrToolRequiredFields(operation)) if (args[key] === undefined) fail(`${operation} requires ${key}.`);
  if (operation === "create_pull_request_stack") {
    const numbers = args.pullRequests;
    if (!Array.isArray(numbers) || numbers.length < 2 || numbers.length > FORGE_STACK_MAX_PULL_REQUESTS
      || numbers.some((number) => !Number.isSafeInteger(number) || number < 1)
      || new Set(numbers).size !== numbers.length) {
      fail(`Use two to ${FORGE_STACK_MAX_PULL_REQUESTS} distinct positive pull request numbers in bottom-first order.`);
    }
  }
  if (operation.endsWith("_stack_operation")) {
    oneOf(args, "operation", ["restack", "adopt", "add_branch", "remove", "sync"]);
    oneOf(args, "action", ["status", "abort", "undo", "continue", "release_thread", "interrupt", "route_conflict", "set_lead"]);
    oneOf(args, "mode", ["detach", "forget"]);
    for (const key of ["stack", "from", "stopBefore", "name"]) text(args, key, 255);
    if (typeof args.name === "string" && !isSafeRefName(args.name)) fail("Use a valid branch name.");
    text(args, "threadId", 500);
    if (args.action === "release_thread" && !args.threadId) fail("release_thread requires threadId.");
    if (operation === "manage_stack_operation") {
      if (args.action === "set_lead") {
        if (!args.stack || !args.threadId || args.opId) fail("set_lead requires stack and threadId.");
      } else if (!args.opId || args.stack) fail("This action requires opId.");
    }
    for (const key of ["planId", "opId"]) {
      if (args[key] !== undefined && (typeof args[key] !== "string" || !/^[a-z0-9-]{1,80}$/.test(args[key] as string))) fail(`${key} must be a stack operation ID.`);
    }
    if (args.branches !== undefined && (!Array.isArray(args.branches) || args.branches.length < 2 || args.branches.length > 100
      || args.branches.some((branch) => typeof branch !== "string" || !isSafeRefName(branch)))) fail("Use two to 100 branch names in bottom-first order.");
    if (operation === "apply_stack_operation" && ((args.planId === undefined) === (args.operation === undefined))) fail("Pass exactly one of planId or operation.");
    for (const key of ["newThread", "carryChanges", "askToSettle"]) bool(args, key);
    if (args.planId && ["newThread", "carryChanges", "askToSettle"].some((key) => args[key] !== undefined)) fail("Provisioning and settlement options belong to the plan.");
    if ((args.newThread || args.carryChanges) && args.operation !== "add_branch") fail("Child worktree options apply to add_branch.");
    if (args.carryChanges && !args.newThread) fail("carryChanges requires newThread.");
  }
  integer(args, "number", 1, Number.MAX_SAFE_INTEGER);
  integer(args, "parentNumber", 1, Number.MAX_SAFE_INTEGER);
  if (args.parentNumber !== undefined && args.parentNumber === args.number) fail("Select a different merge request as the parent.");
  integer(args, "artifactNumber", 1, Number.MAX_SAFE_INTEGER);
  integer(args, "runId", 1, Number.MAX_SAFE_INTEGER);
  integer(args, "commentId", 1, Number.MAX_SAFE_INTEGER);
  integer(args, "page", 1, 1000);
  integer(args, "perPage", 1, operation === "list_pull_request_review_threads" ? 50 : 100);
  integer(args, "maxChars", 1, 100_000);
  integer(args, "startChar", 0, Number.MAX_SAFE_INTEGER);
  text(args, "url", 2000);
  for (const key of ["branch", "head", "base"]) {
    text(args, key, 255);
    if (typeof args[key] === "string" && !isSafeRefName(key === "head" ? (args[key] as string).replace(/^[\w.-]+:/, "") : args[key] as string)) fail(`${key} is not a valid branch name.`);
  }
  text(args, "path", 4096);
  text(args, "after", 500);
  text(args, "query", 256);
  text(args, "title", 256);
  text(args, "artifactName", FORGE_ARTIFACT_NAME_MAX_CHARS);
  if (typeof args.artifactName === "string") {
    if ([...args.artifactName].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
      fail("artifactName must not contain control characters.");
    }
    const trimmedArtifactName = args.artifactName.trim();
    if (trimmedArtifactName === "." || trimmedArtifactName === "..") {
      fail("artifactName must not be a dot path segment ('.' or '..').");
    }
  }
  if (args.bodyFile !== undefined) {
    if (typeof args.bodyFile !== "string" || !args.bodyFile.trim() || !path.isAbsolute(args.bodyFile) || args.bodyFile.length > 4096
      || [...args.bodyFile].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
      fail("bodyFile must be an absolute path without control characters.");
    }
  }
  text(args, "body", FORGE_BODY_MAX_CHARS, { allowEmpty: operation === "update_pull_request" || operation === "update_issue" || operation === "create_pull_request" || operation === "create_issue" });
  text(args, "reviewThreadId", 200);
  text(args, "commitTitle", 256);
  text(args, "commitMessage", FORGE_BODY_MAX_CHARS, { allowEmpty: true });
  if (args.diffSnapshot !== undefined && (typeof args.diffSnapshot !== "string" || !/^[a-f0-9]{64}$/.test(args.diffSnapshot))) fail("diffSnapshot must come from next.diffSnapshot.");
  if (operation === "get_pull_request_diff" && (args.startChar !== undefined && args.startChar !== 0) !== (args.diffSnapshot !== undefined)) fail("Pass both startChar and diffSnapshot from the previous diff page.");
  for (const key of ["commitId", "expectedHeadSha"]) if (args[key] !== undefined && (typeof args[key] !== "string" || !SHA.test(args[key] as string))) fail(`${key} must be a full commit SHA.`);
  if (args.commitOid !== undefined) {
    if (operation === "list_pull_request_artifacts") {
      if (typeof args.commitOid !== "string" || (args.commitOid !== "current" && args.commitOid !== "all" && !SHA.test(args.commitOid))) {
        fail("commitOid must be current, all, or a full commit SHA.");
      }
    } else if (typeof args.commitOid !== "string" || (args.commitOid !== "" && !SHA.test(args.commitOid))) {
      fail("commitOid must be a full commit SHA or an empty string for an unassociated artifact.");
    }
  }
  oneOf(args, "state", operation === "list_pull_requests" || operation === "search_issues" ? ["open", "closed", "all"] : ["open", "closed"]);
  oneOf(args, "kind", ["pr", "issue"]);
  oneOf(args, "artifactType", FORGE_ARTIFACT_TYPES);
  oneOf(args, "stateReason", ["completed", "not_planned", "reopened"]);
  oneOf(args, "event", ["COMMENT", "APPROVE", "REQUEST_CHANGES"]);
  oneOf(args, "method", ["merge", "squash", "rebase"]);
  for (const key of ["draft", "includePatch", "includeBody", "unresolvedOnly", "resolved", "notifyOnMerge", "registerStack"]) bool(args, key);
  for (const key of ["addLabels", "removeLabels", "reviewers"]) names(args, key);
  if (typeof args.query === "string" && /(^|\s)-?(?:repo|org|user|owner):/i.test(args.query)) fail("query searches this thread's repository only; remove repo:, org:, user: and owner: qualifiers.");
  if (args.attachments !== undefined) {
    const attachments = args.attachments;
    if (!Array.isArray(attachments) || attachments.length > FORGE_ATTACHMENTS_MAX) fail(`attachments must be a list of at most ${FORGE_ATTACHMENTS_MAX} files.`);
    for (const item of attachments) {
      const a = item as Record<string, unknown>;
      if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some((key) => key !== "path" && key !== "alt")
        || typeof a.path !== "string" || !a.path.startsWith("/") || a.path.length > 4096 || a.path.includes("#")
        || (a.alt !== undefined && (typeof a.alt !== "string" || a.alt.length > 200 || /[\r\n]/.test(a.alt)))) {
        fail("Each attachment needs an absolute path without '#', and optional one-line alt text of at most 200 characters.");
      }
    }
    if (attachments.length && (operation === "update_pull_request" || operation === "update_issue") && args.body === undefined) fail("Attachments on an edit need the full new body, because GitHub stores them in the body.");
  }
  if (args.comments !== undefined) {
    if (operation !== "submit_pull_request_review" || !Array.isArray(args.comments) || args.comments.length > 50) fail("comments must be a list of at most 50 inline review comments.");
    for (const item of args.comments as unknown[]) {
      const c = item as Record<string, unknown>;
      if (!c || typeof c !== "object" || Array.isArray(c) || Object.keys(c).some((key) => !["path", "line", "side", "startLine", "startSide", "body"].includes(key))
        || typeof c.path !== "string" || !c.path || c.path.length > 4096 || !Number.isSafeInteger(c.line) || Number(c.line) < 1
        || (c.startLine !== undefined && (!Number.isSafeInteger(c.startLine) || Number(c.startLine) < 1 || Number(c.startLine) >= Number(c.line)))
        || (c.side !== undefined && c.side !== "LEFT" && c.side !== "RIGHT") || (c.startSide !== undefined && c.startSide !== "LEFT" && c.startSide !== "RIGHT")
        || typeof c.body !== "string" || !c.body.trim() || c.body.length > FORGE_BODY_MAX_CHARS) {
        fail("Each review comment needs path, line (startLine below line for a range), optional LEFT/RIGHT side, and a nonempty body.");
      }
    }
  }
  if (operation === "submit_pull_request_review" && args.event !== "APPROVE" && !(typeof args.body === "string" && args.body.trim()) && !(Array.isArray(args.comments) && args.comments.length)) {
    fail("A COMMENT or REQUEST_CHANGES review needs a body or inline comments.");
  }
  if (operation === "reply_to_review_comment" && (args.commentId === undefined) === (args.reviewThreadId === undefined)) fail("reply_to_review_comment needs exactly one of commentId or reviewThreadId.");
  if (operation === "update_pull_request" && !["title", "body", "base", "state", "draft", "attachments", "addLabels", "removeLabels", "reviewers"].some((key) => args[key] !== undefined)) fail("update_pull_request needs at least one change.");
  if (operation === "update_issue" && !["title", "body", "state", "stateReason", "attachments", "addLabels", "removeLabels"].some((key) => args[key] !== undefined)) fail("update_issue needs at least one change.");
  if (operation === "publish_pull_request_artifact") {
    if ((args.body === undefined) === (args.bodyFile === undefined)) {
      fail("publish_pull_request_artifact requires exactly one of body or bodyFile.");
    }
    if (resolveArtifactType(args.artifactType, args.bodyFile) === "embedded_html" && Array.isArray(args.attachments) && args.attachments.length > 0) {
      fail("attachments are only supported for generic Markdown artifacts, not embedded_html.");
    }
  }
  if (operation === "delete_pull_request_artifact") {
    if ((args.artifactNumber === undefined) === (args.artifactName === undefined)) {
      fail("delete_pull_request_artifact requires exactly one of artifactNumber or artifactName.");
    }
    if (typeof args.artifactName === "string" && /^\d+$/.test(args.artifactName.trim())) {
      fail("Pass artifactNumber instead of a numeric artifactName to delete_pull_request_artifact.");
    }
  }
  if (operation === "get_pull_request" && args.url !== undefined && args.number !== undefined) fail("Pass number or url, not both.");
}
