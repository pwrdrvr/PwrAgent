import { isSecretFieldName } from "./secret-field-names";

export type WorkflowEventFields = Record<string, "string" | "boolean" | "number" | "array" | "object">;
type Scalar = string | number | boolean | null;
export type WorkflowCatalogRule = {
  kind: "event";
  eventName: string;
  enabled: boolean;
  input: Record<string, unknown>;
  cooldownMs?: number;
  match?: {
    repo?: string;
    project?: string;
    status?: string;
    assignee?: string;
    label?: string;
    appId?: string;
    model?: string;
    changed?: string[];
    where?: Record<string, unknown>;
  };
  headers?: Record<string, string>;
  filter?: {
    body?: Record<string, Scalar | Scalar[]>;
    headers?: Record<string, string | string[]>;
  };
  schema?: WorkflowEventFields;
  mapping?: Record<string, string>;
};
export type WorkflowEventEndpoint = { enabled: boolean; url?: string; signingKey?: string };
export type WorkflowEventSample = { eventName: string; payload: Record<string, unknown>; headers?: Record<string, string> };
export type WorkflowEventDelivery = WorkflowEventSample & { fingerprint: string };
export type WorkflowEventDefinition = { name: string; fields: WorkflowEventFields; required: string[] };

const issue = {
  repo: "string", number: "number", title: "string", action: "string", body: "string", html_url: "string",
  labels: "array", assignees: "array", user_login: "string", sender_login: "string",
} as const;
const pr = {
  ...issue, draft: "boolean", merged: "boolean", changed_files: "number", head_ref: "string",
  head_sha: "string", base_ref: "string",
} as const;
const jira = {
  issue_key: "string", issue_id: "string", title: "string", project: "string", status: "string", labels: "array",
  assignee: "string", assignee_account_id: "string", user_login: "string", user_account_id: "string", action: "string",
} as const;
const workItem = { work_item_id: "number", action: "string", user_login: "string", id: "number", project: "string", title: "string", status: "string", url: "string" } as const;

function definition(name: string, fields: WorkflowEventFields, ...required: string[]): WorkflowEventDefinition {
  return { name, fields, required };
}

export const workflowEventCatalog: readonly WorkflowEventDefinition[] = [
  definition("webhook", {}),
  definition("slack.message", {
    channel: "string", user: "string", text: "string", ts: "string", thread_ts: "string", team_id: "string",
    channelId: "string", userId: "string", threadTs: "string", botId: "string",
  }, "channel", "user", "text", "ts"),
  definition("azure-devops.work_item.assigned", { ...workItem, assigned_to: "string", previous_assignee: "string" }, "id", "assigned_to"),
  definition("azure-devops.work_item.commented", { ...workItem, comment: "string" }, "id", "comment"),
  ...["opened", "ready_for_review", "synchronize", "closed"].map(action =>
    definition("github.pull_request." + action, pr, "repo", "number", "action")),
  definition("github.pull_request_review.submitted", {
    ...pr, state: "string", review_id: "number", reviewer: "string", review: "string",
  }, "repo", "number", "action", "state"),
  definition("github.issue.opened", issue, "repo", "number", "action"),
  definition("github.issue.assigned", { ...issue, assigned_to: "string" }, "repo", "number", "action", "assigned_to"),
  definition("github.issue.labeled", { ...issue, label: "string" }, "repo", "number", "action", "label"),
  definition("github.issue_comment.created", {
    ...issue, comment: "string", comment_id: "number", is_pull_request: "boolean",
  }, "repo", "number", "action", "comment"),
  definition("github.check_suite.completed", {
    repo: "string", action: "string", status: "string", conclusion: "string", head_sha: "string",
    head_branch: "string", pull_requests: "array", sender_login: "string",
  }, "repo", "action", "head_sha"),
  definition("jira.issue.assigned", {
    ...jira, assigned_to: "string", assigned_to_account_id: "string", previous_assignee: "string",
  }, "issue_key", "assigned_to"),
  definition("jira.issue.commented", { ...jira, comment: "string", comment_id: "string" }, "issue_key", "comment"),
  definition("jira.issue.transitioned", { ...jira, previous_status: "string" }, "issue_key", "status"),
  ...["created", "updated", "deleted"].map(action => definition("app.row." + action, {
    appId: "string", model: "string", id: "string", rowId: "string", op: "string", changed: "array", before: "object", after: "object",
  }, "appId", "model", "id")),
  definition("swarm:task.updated", {
    taskId: "string", model: "string", rowId: "string", op: "string", status: "string", changed: "array", before: "object", after: "object",
  }, "taskId", "status"),
];

export function validWorkflowEventPath(path: string) {
  const parts = path.split(".");
  return path.length <= 256 && parts.length <= 12 && parts.every(part => /^[a-zA-Z0-9_-]+$/.test(part)
    && !["__proto__", "prototype", "constructor"].includes(part) && !isSecretFieldName(part));
}

export function workflowEventValue(payload: Record<string, unknown>, path: string): unknown {
  if (!validWorkflowEventPath(path)) return undefined;
  let value: unknown = payload;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function equal(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth > 12 || !a || !b || typeof a !== "object" || typeof b !== "object"
    || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k)
    && equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth + 1));
}

export function workflowEventWhere(payload: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([path, expected]) => {
    const actual = workflowEventValue(payload, path);
    return actual !== undefined && equal(actual, expected);
  });
}
