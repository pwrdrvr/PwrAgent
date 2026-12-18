import { createHash } from "node:crypto";
import { workflowCheck, workflowObject, type WorkflowData } from "@pwragent/shared/workflow-graph";
import type { WorkflowEventDelivery } from "@pwragent/shared/workflow-event-catalog";
import { eventSample } from "./workflow-event-match";

// Input comes from an explicitly paired sender. The signing key vouches for
// that sender, never for a provider identity, PR authority or messaging grant.
function record(value: unknown): WorkflowData {
  return value == null ? {} : workflowObject(value);
}

function list(value: unknown, key: string) {
  return Array.isArray(value) ? value.map(item => record(item)[key]) : [];
}

function github(body: WorkflowData) {
  const action = body.action;
  workflowCheck(typeof action === "string", "GitHub action");
  const repo = record(body.repository).full_name;
  const sender_login = record(body.sender).login;
  if (body.check_suite) {
    const suite = record(body.check_suite);
    return [{ eventName: "github.check_suite." + action, payload: {
      repo, action, sender_login, status: suite.status, conclusion: suite.conclusion,
      head_sha: suite.head_sha, head_branch: suite.head_branch, pull_requests: list(suite.pull_requests, "number"),
    } }];
  }
  const item = workflowObject(body.pull_request ?? body.issue);
  const base = {
    repo, action, sender_login, number: item.number, title: item.title, body: item.body, html_url: item.html_url,
    user_login: record(item.user).login, labels: list(item.labels, "name"), assignees: list(item.assignees, "login"),
  };
  if (body.pull_request) {
    const pr = {
      ...base, merged: item.merged ?? false, draft: item.draft ?? false, changed_files: item.changed_files,
      head_ref: record(item.head).ref, head_sha: record(item.head).sha, base_ref: record(item.base).ref,
    };
    if (body.review) {
      const review = workflowObject(body.review);
      return [{ eventName: "github.pull_request_review." + action, payload: {
        ...pr, state: review.state, review_id: review.id, reviewer: record(review.user).login, review: review.body,
      } }];
    }
    return [{ eventName: "github.pull_request." + action, payload: pr }];
  }
  if (body.comment) {
    const comment = workflowObject(body.comment);
    return [{ eventName: "github.issue_comment." + action, payload: {
      ...base, comment: comment.body, comment_id: comment.id, is_pull_request: !!item.pull_request,
      html_url: comment.html_url, user_login: record(comment.user).login,
    } }];
  }
  return [{ eventName: "github.issue." + action, payload: {
    ...base, label: record(body.label).name, assigned_to: record(body.assignee).login,
  } }];
}

function slack(body: WorkflowData) {
  const message = workflowObject(body.event ?? body);
  workflowCheck(message.type === "message" && !["message_changed", "message_deleted"].includes(String(message.subtype)), "Slack event");
  const user = message.user ?? message.bot_id;
  return [{ eventName: "slack.message", payload: {
    channel: message.channel, channelId: message.channel, user, userId: user, botId: message.bot_id,
    ts: message.ts, text: message.text, thread_ts: message.thread_ts, threadTs: message.thread_ts, team_id: body.team_id,
  } }];
}

function identity(value: unknown) {
  if (!value || typeof value === "string") return value;
  const user = record(value);
  return user.uniqueName ?? user.displayName ?? user.id;
}

function azure(body: WorkflowData) {
  const item = workflowObject(body.resource);
  const fields = workflowObject(record(item.revision).fields ?? item.fields);
  const id = item.workItemId ?? item.id;
  const base = {
    id, work_item_id: id, title: fields["System.Title"], status: fields["System.State"], url: item.url,
    project: fields["System.TeamProject"] ?? record(record(body.resourceContainers).project).id,
    user_login: identity(item.revisedBy ?? fields["System.ChangedBy"]),
  };
  if (body.eventType === "workitem.commented") {
    return [{ eventName: "azure-devops.work_item.commented", payload: {
      ...base, action: "commented", comment: fields["System.History"],
    } }];
  }
  workflowCheck(body.eventType === "workitem.updated", "Azure work item event");
  const change = workflowObject(record(item.fields)["System.AssignedTo"]);
  return [{ eventName: "azure-devops.work_item.assigned", payload: {
    ...base, action: "assigned", assigned_to: identity(change.newValue), previous_assignee: identity(change.oldValue),
  } }];
}

function commentText(value: unknown, depth = 0): string {
  workflowCheck(depth <= 12, "Jira comment depth");
  if (typeof value === "string") return value;
  const node = workflowObject(value);
  if (typeof node.text === "string") return node.text;
  workflowCheck(Array.isArray(node.content), "Jira content");
  return node.content.map(child => commentText(child, depth + 1)).join("");
}

function jira(body: WorkflowData) {
  const issue = workflowObject(body.issue);
  const fields = workflowObject(issue.fields);
  const user = record(record(body.comment).author ?? body.user);
  const base = {
    issue_key: issue.key, issue_id: issue.id, title: fields.summary, project: record(fields.project).key,
    status: record(fields.status).name, labels: fields.labels, assignee: record(fields.assignee).displayName,
    assignee_account_id: record(fields.assignee).accountId, user_login: user.displayName, user_account_id: user.accountId,
  };
  if (body.webhookEvent === "comment_created") {
    const comment = workflowObject(body.comment);
    return [{ eventName: "jira.issue.commented", payload: {
      ...base, action: "commented", comment: commentText(comment.body), comment_id: comment.id,
    } }];
  }
  const items = record(body.changelog).items;
  workflowCheck(body.webhookEvent === "jira:issue_updated" && Array.isArray(items), "Jira change");
  const changes = items.map(item => workflowObject(item));
  const assignment = changes.find(item => item.field === "assignee");
  const transition = changes.find(item => item.field === "status");
  const events = [];
  if (assignment && (Object.hasOwn(assignment, "toString") && assignment["toString"] || assignment.to)) {
    events.push({ eventName: "jira.issue.assigned", payload: {
      ...base, action: "assigned", assigned_to: (Object.hasOwn(assignment, "toString") ? assignment["toString"] : undefined) ?? assignment.to,
      assigned_to_account_id: assignment.to, previous_assignee: assignment.fromString ?? assignment.from,
    } });
  }
  if (transition) {
    events.push({ eventName: "jira.issue.transitioned", payload: {
      ...base, action: "transitioned", status: transition["toString"], previous_status: transition.fromString,
    } });
  }
  workflowCheck(events.length, "Jira change");
  return events;
}

function adapt(provider: unknown, body: WorkflowData): { eventName: string; payload: WorkflowData }[] {
  switch (provider) {
    case "github": return github(body);
    case "slack": return slack(body);
    case "azure-devops": return azure(body);
    case "jira": return jira(body);
    default: throw new Error("Invalid workflow event provider");
  }
}

function normalize(name: string, data: WorkflowData) {
  if (name.startsWith("app.row.") || name === "swarm:task.updated") {
    const task = name === "swarm:task.updated";
    const key = task ? "taskId" : "id";
    const rowId = data.rowId ?? data[key];
    const op = name.split(".").at(-1);
    workflowCheck((data.op === undefined || data.op === op) && (data[key] === undefined || data[key] === rowId),
      "row identity");
    const payload: WorkflowData = { ...data, rowId, op, [key]: rowId };
    if (task) {
      payload.status ??= record(payload.after).status;
      payload.model = "swarm:task";
    }
    return Object.fromEntries(Object.entries(payload).filter(([k, v]) => v !== null || (k !== "before" && k !== "after")));
  }
  return data;
}

export function deliveries(raw: unknown, id: string): WorkflowEventDelivery[] {
  const envelope = workflowObject(raw, ["provider", "payload", "headers", "eventName"]);
  const { provider, eventName, headers } = envelope;
  const body = workflowObject(envelope.payload);
  workflowCheck((provider === undefined) !== (eventName === undefined), "one event source");
  const events = provider === undefined ? [{ eventName, payload: body }] : adapt(provider, body);
  return events.map(({ eventName: name, payload }) => {
    workflowCheck(typeof name === "string", "event name");
    const sample = eventSample({
      eventName: name, ...(headers !== undefined && { headers }),
      payload: provider === undefined ? normalize(name, payload)
        : Object.fromEntries(Object.entries(payload).filter(([, value]) => value != null)),
    });
    const fingerprint = createHash("sha256").update(JSON.stringify([name, id])).digest("hex");
    return { ...sample, fingerprint };
  });
}
