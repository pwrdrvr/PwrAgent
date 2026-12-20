import { createHmac } from "node:crypto";
import { verifiedEvents } from "../workflows/workflow-event-endpoint";
import { workflowSummary, type WorkflowRun } from "@pwragent/owner-core/workflow-graph-engine";
import { expect, it } from "vitest";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { catalogMatches, eventSample, testEvent } from "../workflows/workflow-event-match";
import { deliveries } from "../workflows/workflow-event-adapters";
import { eventRules } from "../workflows/workflow-events";

const graph: WorkflowGraph = {
  slug: "triage", id: "triage", version: 1, inputs: { issue: "number" },
  nodes: [{ id: "check", type: "match", path: "input.issue", op: "gt", value: 0, timeoutMs: 1000 }],
  edges: [{ from: "check", port: "true", exit: "done" }, { from: "check", port: "false", exit: "skip" }],
  limits: { maxIterations: 1, maxStepsPerRun: 2 },
};
const availability = { events: true, turn_completed: false, schedule: false, scriptPins: false };
const rule = {
  kind: "event", eventName: "github.issue.opened", enabled: true, input: {},
  match: { repo: "org/project" }, mapping: { issue: "number" },
};

it("accepts a catalog subscription exactly when its mapped graph input is type compatible", () => {
  expect(eventRules([rule], graph, availability)).toEqual([rule]);
  expect(() => eventRules([{ ...rule, mapping: { issue: "repo" } }], graph, availability)).toThrow();
});

it("matches every signed metadata and body clause with typed any-of values and own numeric dot paths", () => {
  const [subscription] = eventRules([{
    kind: "event", eventName: "webhook", enabled: true, input: {}, mapping: { issue: "objects.0.id" },
    filter: { headers: { "X-Provider": ["local", "qa"] }, body: { "objects.0.id": [42, 43], active: false, parent: null } },
  }], graph, availability);
  const sample = { eventName: "webhook", headers: { "x-provider": "qa" } };
  const body = { objects: [{ id: 43 }], active: false, parent: null };
  const check = (payload: unknown, headers = sample.headers) =>
    testEvent(graph, [subscription!], { ...sample, headers, payload }).matched;
  expect(check(body)).toBe(true);
  expect(check(body, { "x-provider": "other" })).toBe(false);
  expect(check({ ...body, active: 0 })).toBe(false);
  expect(check({ ...body, objects: [{ id: "43" }] })).toBe(false);
  expect(check({ objects: body.objects, active: false })).toBe(false);
});

it("projects provider deliveries onto typed fields and matches only the newly added label or assignee", () => {
  const github = (payload: unknown) => deliveries({ provider: "github", payload }, "delivery")[0]!;
  const item = { number: 43, labels: [{ name: "existing" }], assignees: [{ login: "sam" }] };
  const issue = { repository: { full_name: "Org/Project" }, issue: item, action: "labeled", label: { name: "Bug" } };
  const labeled = github(issue);
  const matches = (label: string) => testEvent(graph, eventRules([{
    ...rule, eventName: labeled.eventName, match: { repo: "org/project", label },
  }], graph, availability), { eventName: labeled.eventName, payload: labeled.payload }).matched;
  expect(matches("existing")).toBe(false);
  expect(matches("bug")).toBe(true);
  const assigned = github({ ...issue, label: undefined, action: "assigned", assignee: { login: "Rita" } });
  const match = { kind: "event" as const, eventName: assigned.eventName, input: {}, enabled: true };
  expect(catalogMatches({ ...match, match: { assignee: "sam" } }, assigned)).toBe(false);
  expect(catalogMatches({ ...match, match: { assignee: "rita" } }, assigned)).toBe(true);
  expect(github({ repository: issue.repository, pull_request: item, action: "opened" }))
    .toMatchObject({ eventName: "github.pull_request.opened", payload: { number: 43, labels: ["existing"] } });
  expect(github({ repository: issue.repository, pull_request: item, action: "submitted", review: { state: "approved" } }))
    .toMatchObject({ eventName: "github.pull_request_review.submitted", payload: { number: 43, state: "approved" } });
  expect(() => github({ ...issue, action: "deleted" })).toThrow();
});

it("adapts Slack, Azure Boards, Jira multi-change and signed row/task deliveries", () => {
  const adapt = (provider: string, payload: unknown) => deliveries({ provider, payload }, "id");
  expect(adapt("slack", { token: "not-forwarded", event: { type: "message", channel: "C", user: "U", ts: "12", text: "ok" } }))
    .toMatchObject([{ eventName: "slack.message", payload: { channel: "C", text: "ok" } }]);
  expect(adapt("azure-devops", { eventType: "workitem.updated", resource: {
    workItemId: 4, revision: { fields: { "System.TeamProject": "Q" } },
    fields: { "System.AssignedTo": { newValue: { displayName: "Alex" } } },
  } })).toMatchObject([{ eventName: "azure-devops.work_item.assigned", payload: { assigned_to: "Alex", id: 4 } }]);
  const jira = adapt("jira", { webhookEvent: "jira:issue_updated", issue: { key: "PR-1", fields: { project: { key: "PR" } } },
    changelog: { items: [{ field: "assignee", to: "uid" }, { field: "status", toString: "Done" }] } });
  expect(jira).toMatchObject([
    { eventName: "jira.issue.assigned", payload: { assigned_to: "uid" } },
    { eventName: "jira.issue.transitioned", payload: { project: "PR", status: "Done" } },
  ]);
  expect(jira[0]!.fingerprint).not.toEqual(jira[1]!.fingerprint);
  const raw = { appId: "A", model: "work", rowId: "row", changed: ["status"], after: { status: "done" } };
  const row = deliveries({ eventName: "app.row.updated", payload: raw }, "id")[0]!;
  const match = { appId: "A", changed: ["missing", "status"], where: { "after.status": "done" } };
  const subscription = { ...rule, kind: "event" as const, eventName: row.eventName, match };
  expect(catalogMatches(subscription, row)).toBe(true);
  expect(catalogMatches({ ...subscription, match: { ...match, appId: "a" } }, row)).toBe(false);
  expect(deliveries({ eventName: "swarm:task.updated", payload: { rowId: "task", after: raw.after } }, "id"))
    .toMatchObject([{ payload: { taskId: "task", status: "done" } }]);
});

it("denies unsafe rules, mismatched provider actions, secrets and fake metadata before admission", () => {
  for (const bad of [
    { match: { where: { "constructor.name": "Object" } } }, { mapping: { issue: "number.deep" } },
    { headers: { Cookie: "session" } }, { headers: { a: "1", A: "2" } }, { match: { appId: "private" } },
    { cooldownMs: 604800001 }, { eventName: "app.row.updated", match: {} }, { input: { issue: 42 } },
  ]) expect(() => eventRules([{ ...rule, ...bad }], graph, availability)).toThrow();
  expect(() => eventRules([rule], graph, { ...availability, events: false })).toThrow();
  expect(() => eventRules([rule], { ...graph, nodes: [
    { id: "tool", type: "tool", name: "inspect_pr", timeoutMs: 100 },
  ] }, availability)).toThrow();
  expect(() => eventSample({ eventName: rule.eventName, payload: { repo: "o/p", number: 2, action: "closed" } })).toThrow();
  for (const payload of [{ password: "xyz" }, { data: "Bearer abcd" }, { data: "whsec_abc" }, { data: "x".repeat(32769) }]) {
    expect(() => eventSample({ eventName: "webhook", payload })).toThrow();
  }
});

it("binds the raw UTF-8 bytes, timestamp and id with a five-minute skew bound", () => {
  const now = 1_700_000_000;
  const key = Buffer.alloc(32, 1);
  const body = Buffer.from('{"provider":"slack","payload":{"event":{"type":"message","text":"✓","channel":"C","user":"U","ts":"1"}}}');
  const signature = createHmac("sha256", key).update("id." + now + ".").update(body).digest("base64");
  const headers = { "webhook-timestamp": String(now), "webhook-id": "id", "webhook-signature": "v1," + signature };
  const check = (offset: number, changes = {}) => verifiedEvents(key, { ...headers, ...changes }, body, (now + offset) * 1000);
  expect(check(300)).toMatchObject([{ eventName: "slack.message", payload: { text: "✓" } }]);
  expect(check(-300)).toEqual(check(300));
  expect(check(-301)).toBeUndefined();
  expect(check(301)).toBeUndefined();
  expect(check(0, { "webhook-id": "another" })).toBeUndefined();
  expect(check(0, { "webhook-timestamp": String(now - 1) })).toBeUndefined();
  expect(check(0, { "webhook-signature": undefined })).toBeUndefined();
});

it("keeps Jira block boundaries, hard breaks and inline mentions in the mapped comment", () => {
  const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
  const text = (value: string) => ({ type: "text", text: value });
  const [comment] = deliveries({ provider: "jira", payload: {
    webhookEvent: "comment_created", issue: { key: "QA-1", fields: {} },
    comment: { id: "1", body: { type: "doc", content: [
      paragraph(text("deploy"), text("!")), paragraph(text("now"), { type: "hardBreak" },
        { type: "mention", attrs: { text: "@Rita" } }, { type: "emoji", attrs: { shortName: ":wave:" } }),
    ] } },
  } }, "jira");
  expect(comment!.payload.comment).toBe("deploy!\nnow\n@Rita:wave:");
});

it("only allows filter shortcuts backed by this event's projection", () => {
  for (const [eventName, match] of [
    ["github.check_suite.completed", { label: "bug" }], ["github.check_suite.completed", { assignee: "sam" }],
    ["azure-devops.work_item.assigned", { label: "bug" }], ["azure-devops.work_item.commented", { label: "bug" }],
    ["azure-devops.work_item.commented", { assignee: "sam" }],
  ]) expect(() => eventRules([{ ...rule, eventName, match, mapping: {}, input: { issue: 3 } }], graph, availability)).toThrow();
  expect(eventRules([{ ...rule, eventName: "azure-devops.work_item.assigned", match: { assignee: "sam" },
    mapping: { issue: "id" } }], graph, availability)).toHaveLength(1);
});

it("type checks indexed catalog values without excluding unstructured row objects", () => {
  const bind = (issue: string) => eventRules([{ ...rule, mapping: { issue } }], graph, availability);
  for (const path of ["labels.0", "assignees.1", "labels.01", "labels.0.id", "labels.length"]) {
    expect(() => bind(path)).toThrow();
  }
  expect(eventRules([{ ...rule, eventName: "github.check_suite.completed", mapping: { issue: "pull_requests.0" } }],
    graph, availability)).toHaveLength(1);
  expect(eventRules([{ ...rule, eventName: "app.row.created", match: { appId: "A" }, mapping: { issue: "after.number" } }],
    graph, availability)).toHaveLength(1);
});

it("never offers manual retry of a failed event step, even from a replayable checkpoint", () => {
  const run: WorkflowRun = {
    actor: { backend: "codex", threadId: "a", turnId: "t" }, status: "failed", revision: 2, id: "run",
    frames: [{ slug: "triage", version: 1, node: "check", input: "input", outputs: {}, trail: [], cycles: {}, count: 1, micros: 0 }],
    count: 1, micros: 0, source: "event", failedStepRetry: true,
  };
  expect(workflowSummary(run).failedStepRetry).toBeFalsy();
  expect(workflowSummary({ ...run, source: "manual" }).failedStepRetry).toBe(true);
});
