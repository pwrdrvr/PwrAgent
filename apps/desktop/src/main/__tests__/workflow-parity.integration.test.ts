import path from "node:path";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { expect, it, vi } from "vitest";
import { WorkflowEngine } from "@pwragent/owner-core/workflow-graph-engine";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { buildSourceEventKey } from "../automations/automation-trigger-matcher";
import { StateDb } from "../state/state-db";
import { WorkflowService } from "../workflows/workflow-service";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
const ref = { slug: "review-loop", version: 1 };
const inspect = { id: "inspect", type: "tool", name: "inspect_pr", timeoutMs: 5000 };
const entry = { ...ref, id: ref.slug, inputs: {}, limits: { maxStepsPerRun: 200, maxIterations: 2 },
  nodes: [inspect], edges: [{ from: "inspect", port: "ok", exit: "done" }] };
function service(store: WorkflowGraphStore) {
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
  const router = resolveAgentToolCatalogs({ workflowHandler: owner.handle }).find(c => c.id === "automation_inspection")!.router;
  const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args });
  return { owner, call };
}

it("publishes one atomic structural edit through MCP and leaves the prior version unchanged on invalid or stale edits", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-patch-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  const { owner, call } = service(store);
  const insert = { ...inspect, id: "check", args: { prior: "$aliases.evidence.count" } };
  const patch = { ...ref, changes: [
    { id: "inspect", node: { ...inspect, alias: "evidence" }, edges: [{ port: "ok", to: "check" }] },
    { id: "check", insert, edges: [{ port: "ok", exit: "done" }] },
  ] };
  try {
    expect((await call("workflow_upsert", { graph: entry })).isError).toBeFalsy();
    for (const bad of [{ edges: [{ port: "bad", exit: "done" }] }, { insert: { ...insert, args: { x: "$aliases.missing" } } }]) {
      expect((await call("workflow_patch_node", { ...ref, changes: [patch.changes[0], { ...patch.changes[1], ...bad }] })).isError).toBe(true);
      expect(store.get(ref.slug)).toEqual(entry);
    }
    const result = await call("workflow_patch_node", patch);
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    expect((await call("workflow_patch_node", patch)).isError).toBe(true);
    const saved = JSON.stringify(store.get(ref.slug));
    expect((await call("workflow_patch_node", { slug: ref.slug, version: 2,
      changes: [{ id: "inspect", remove: true }] })).isError).toBe(true);
    expect(JSON.stringify(store.get(ref.slug))).toBe(saved);
    expect(store.versions(ref.slug)).toEqual([2, 1]);
    expect(await owner.desktop({ operation: "workflow_get", args: { slug: ref.slug } })).toMatchObject({
      version: 2, nodes: [{ alias: "evidence" }, insert],
    });
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("reopens a 106-node PR review at approval on v1, pages to a recovered failure and caps a forced v2 loop", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-cyclic-");
  let db = StateDb.open(dbPath);
  const storage = () => new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  let store = storage();
  const { owner, call } = service(store);
  const timeoutMs = 5000;
  const checks = Array.from({ length: 100 }, (_, i) => ({
    id: "check" + i, type: "match", path: "input.number", op: "gt", value: 0, timeoutMs,
  }));
  const graph = {
    ...entry, inputs: { checks: "array", number: "number", headSha: "string", project: "string" },
    nodes: [
      { id: "probe", type: "foreach", timeoutMs, items: "input.checks", failure: "collect", concurrency: 2,
        action: { type: "tool", name: "inspect_pr", args: { test: "$item" } } },
      ...checks,
      { id: "review", type: "agent_turn", target: { agent: "reviewer" }, template: "review", costUsd: 1,
        vars: { number: "$input.number" }, timeoutMs, alias: "verdict", answerSchema: { approved: "boolean" } },
      { id: "route", type: "match", path: "aliases.verdict.answer.approved", op: "eq", value: true, timeoutMs },
      { ...inspect, id: "repair", name: "repair_pr", args: { approved: "$aliases.verdict.answer.approved" } },
      { id: "wait", type: "wait", when: "ci_passed", timeoutMs },
      { id: "sign", type: "approval", message: "Review again?", timeoutMs },
    ],
    edges: [
      { from: "probe", port: "partial", to: "check0" },
      { from: "probe", port: "ok", to: "review" },
      ...checks.flatMap(({ id }, index) => [
        { from: id, port: "true", to: checks[index + 1]?.id ?? "review" },
        { from: id, port: "false", exit: "invalid" },
      ]),
      { from: "review", port: "ok", to: "route" },
      { from: "route", port: "true", exit: "accepted" },
      { from: "route", port: "false", to: "repair" },
      { from: "repair", port: "ok", to: "wait" },
      { from: "wait", port: "ok", to: "sign" },
      { from: "sign", port: "approved", to: "review" },
      { from: "sign", port: "rejected", exit: "stopped" },
    ],
  };
  // Same owner/PR shape as the cold-reopen delivery fixture.
  const forge = {
    event: "ci-failure", project: "/b/repo", prKey: "github.com/org/repo#8",
    owner: { backend: "claude", threadId: "pr-owner" },
    repository: { host: "github.com", provider: "github", owner: "org", repo: "repo" },
  } as const;
  const input = { checks: ["pass", "fail"], number: 8, headSha: "a".repeat(40), project: forge.project };
  let reviews = 0;
  let waits = 0;
  let pause = true;
  const engine = () => new WorkflowEngine(store, {
    now: () => 1000, sleep: (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    gate: async node => {
      if (node.type === "wait") {
        waits++;
        return "ok";
      }
      if (pause) first.suspend();
      return "approved";
    },
    action: async (node, args, _signal, accepted, _step, _origin, spend) => {
      if (args.test === "fail") throw new Error("recoverable");
      if (node.type !== "agent_turn") return { count: 0, password: "sensitive" };
      reviews++;
      spend({ measuredMicros: 100, estimatedMicros: 200, tokens: 3 });
      accepted({ ...actor, turnId: "child" + reviews });
      return { text: JSON.stringify({ approved: reviews === 2 }), taskId: "task" + reviews };
    },
  });
  const first = engine();
  try {
    const result = await call("workflow_upsert", { graph });
    expect(result.isError, JSON.stringify(result.structuredContent)).toBeFalsy();
    const original = first.create(store.get(ref.slug), input, actor, {}, { source: "forge", forge, headSha: input.headSha });
    expect(await first.drive(original)).toMatchObject({ status: "approval" });
    const edit = { ...ref, node: { ...graph.nodes.at(-1), message: "Updated approval" } };
    expect((await call("workflow_patch_node", edit)).isError).toBeFalsy();
    owner.stop();
    db.close();
    db = StateDb.open(dbPath);
    store = storage();
    pause = false;
    const [resumed] = store.recover(() => false);
    expect(await engine().drive(resumed!)).toMatchObject({ version: 1, exit: "accepted", status: "succeeded" });
    expect([reviews, waits]).toEqual([2, 1]);
    const latest = store.runs(actor, original.id);
    expect(latest.steps).toHaveLength(100);
    expect(latest.spend?.measured).toBe(200);
    expect(JSON.stringify(latest)).not.toContain("sensitive");
    const reopened = service(store);
    expect(await reopened.owner.desktop({ operation: "workflow_pr_runs", args: { prKey: forge.prKey } }))
      .toMatchObject([{ id: original.id, version: 1, status: "succeeded", headSha: input.headSha }]);
    const cycle = latest.steps!.filter(s => s.node === "review");
    expect(cycle.map(s => s.accounting?.[0]?.turn)).toEqual([
      { ...actor, turnId: "child2" }, { ...actor, turnId: "child1" },
    ]);
    const jump = await reopened.owner.desktop({ operation: "workflow_runs", actor,
      args: { runId: original.id, beforeSeq: cycle[1]!.seq + 1 } });
    expect(jump).toMatchObject({ runs: [{ prKey: forge.prKey, headSha: input.headSha, version: 1 }],
      steps: expect.arrayContaining([expect.objectContaining({ seq: cycle[1]!.seq, node: "review" })]) });
    const earlier = await reopened.call("workflow_runs", { runId: original.id, beforeSeq: latest.steps!.at(-1)!.seq });
    expect(earlier.structuredContent).toMatchObject({ steps: expect.arrayContaining([
      expect.objectContaining({ seq: 3, port: "partial", recovered: 1 }),
    ]) });
    const next = engine();
    // The clean probe bypasses the 100 diagnostic checkpoints. The cap
    // experiment only needs the cyclic part of the graph.
    expect(await next.drive(next.create(store.get(ref.slug), { ...input, checks: ["pass"] }, actor))).toMatchObject({
      version: 2, error: "maxIterations", status: "failed",
    });
    expect(reviews).toBe(5);
    reopened.owner.stop();
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("keeps old event fingerprints without assigning their cooldown to an unrelated filter", () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-claim-upgrade-");
  let db = StateDb.open(dbPath);
  try {
    db.raw.exec(`
      DROP INDEX workflow_event_cooldown;
      ALTER TABLE workflow_event_claims DROP COLUMN rule_key;
      CREATE INDEX workflow_event_recent ON workflow_event_claims(scope, slug, source, at);
      INSERT INTO workflow_event_claims(scope, slug, source, fingerprint, at)
        VALUES ('owner', 'example', 'inbound_message', 'seen', 1000);
    `);
    db.close();
    db = StateDb.open(dbPath);
    expect(db.raw.prepare("SELECT fingerprint, rule_key FROM workflow_event_claims").all())
      .toEqual([{ fingerprint: "seen", rule_key: null }]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("charges one admission for overlapping inbound filters and rejects duplicates after restart, clock jumps and revocation", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-message-");
  const open = () => {
    const db = StateDb.open(dbPath);
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
    const api = service(store);
    api.owner.start({ available: () => false, changed: () => {}, inboundEnabled: () => true });
    return { db, store, ...api };
  };
  let active = open();
  const close = () => { active.owner.stop(); active.db.close(); };
  const filter = { kind: "inbound_message", enabled: true, platform: "slack", conversationId: "local",
    actorId: "operator", prefix: "inspect", input: {}, cooldownMs: 1000 };
  const args = { ...ref, action: "bind_events", revision: 0, triggers: [filter, { ...filter, prefix: "i" }] };
  const event = { platform: "slack", conversationId: "local", actorId: "operator", text: "inspect 891", id: "a" };
  let now = 10000;
  let allowed = true;
  const receive = (id: string, actorId = event.actorId, ts = id, text = event.text) => {
    const sourceKey = buildSourceEventKey({
      kind: "text", id, receivedAt: now, text, actor: { platformUserId: actorId },
      channel: { channel: "slack", conversation: { id: event.conversationId, kind: "channel" } },
      routingState: { opaque: { ts, channelId: event.conversationId } },
    });
    const incoming = { ...event, id, actorId, sourceKey, text };
    return active.owner.schedules.inbound(incoming, () => allowed, () => now);
  };
  try {
    await active.call("workflow_upsert", { graph: { ...entry, inputs: { text: "string" },
      nodes: [{ id: "inspect", type: "match", path: "input.text", op: "eq", value: event.text, timeoutMs: 5000 }],
      edges: [{ from: "inspect", port: "true", exit: "done" }, { from: "inspect", port: "false", exit: "other" }] } });
    const { writes: setup } = await measureSqliteWrites(async () => {
      expect(await active.owner.desktop({ operation: "workflow_setup", actor, args })).toMatchObject({ revision: 1 });
    });
    expectSqliteWriteBudget({ scenario: "workflow-event-setup", note: "Save two overlapping event rules", writes: setup });
    const { writes } = await measureSqliteWrites(async () => {
      await Promise.all([receive("a"), receive("a")]);
      await vi.waitFor(() => expect(active.store.runs(actor).runs).toMatchObject([{ exit: "done", source: "inbound_message" }]));
    });
    expectSqliteWriteBudget({ scenario: "workflow-event-run", note: "Admit one message and complete one predicate", writes });
    close();
    active = open();
    const { writes: idle } = await measureSqliteWrites(async () => {
      now -= 1000;
      await receive("b");
      now += 2000;
      // Slack allocates a new adapter event ID after restart for the same ts.
      await receive("redelivered", event.actorId, "a");
      await receive("c", "stranger");
      allowed = false;
      await receive("d");
      expect(active.store.runs(actor).runs).toHaveLength(1);
    });
    expectSqliteWriteBudget({ scenario: "workflow-event-denied", note: "Ignore cooldown, duplicate and denied messages", writes: idle });
    allowed = true;
    await receive("e");
    await vi.waitFor(() => expect(active.store.runs(actor).runs).toMatchObject([{ exit: "done" }, { exit: "done" }]));
    // Different prefixes on the same conversation have independent cooldowns.
    // "item" matches the second rule only. "inspect" matches both, first wins.
    await receive("f", event.actorId, "f", "item");
    await vi.waitFor(() => expect(active.store.runs(actor).runs.map(run => run.exit)).toContain("other"));
    await receive("g");
    expect(active.store.runs(actor).runs).toHaveLength(3);
    now += 1000;
    await receive("duplicate", event.actorId, "f");
    expect(active.store.runs(actor).runs).toHaveLength(3);
    expect(await active.owner.desktop({ operation: "workflow_setup", actor,
      args: { ...ref, action: "pause_all", revision: 1 } })).toMatchObject({
      triggers: [{ enabled: false }, { enabled: false }],
    });
    await receive("after-pause");
    expect(active.store.runs(actor).runs).toHaveLength(3);
  } finally {
    close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("requires registered task operations before advertising references to accepted task IDs", async () => {
  const { dbPath, tempDir } = createTempStateDb("workflow-task-contract-");
  const db = StateDb.open(dbPath);
  const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
  const { owner, call } = service(store);
  const graph = { ...entry, nodes: [
    { id: "review", alias: "verdict", type: "agent_turn", target: { agent: "reviewer" },
      template: "review", costUsd: 1, timeoutMs: 5000 },
    { ...inspect, args: { id: "$aliases.verdict.taskId" } },
  ], edges: [{ from: "review", port: "ok", to: inspect.id }, ...entry.edges] };
  try {
    const { isWorkflowOperation } = await import("../agent-tools/pwragent-workflow-graph-agent-tools");
    const supported = isWorkflowOperation("workflow_task_get") && isWorkflowOperation("workflow_task_cancel");
    const result = await call("workflow_validate", { graph });
    expect(!result.isError).toBe(supported);
    expect(!(await call("workflow_upsert", { graph })).isError).toBe(supported);
    if (!supported) expect(store.list()).toHaveLength(0);
  } finally {
    owner.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
