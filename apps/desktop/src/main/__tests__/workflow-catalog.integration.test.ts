import { createHmac } from "node:crypto";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { WorkflowEventEndpoint } from "@pwragent/shared/workflow-event-catalog";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "local", turnId: "turn" };
const ref = { slug: "triage", version: 1 };
const graph = {
  ...ref, id: ref.slug, inputs: { issue: "number" },
  nodes: [{ id: "check", type: "match", path: "input.issue", op: "eq", value: 42, timeoutMs: 1000 }],
  edges: [{ from: "check", port: "true", exit: "done" }, { from: "check", port: "false", exit: "skip" }],
  limits: { maxIterations: 1, maxStepsPerRun: 2 },
};
const rule = {
  kind: "event", eventName: "webhook", enabled: true, input: {}, cooldownMs: 60000,
  headers: { "X-Event": "opened" }, schema: { "issue.id": "number" },
  match: { where: { "issue.label": "bug" } }, mapping: { issue: "issue.id" },
};
const sample = {
  eventName: "webhook", headers: { "x-event": "opened" }, payload: { issue: { id: 42, label: "bug" } },
};

async function post(pair: WorkflowEventEndpoint, id: string, data: unknown = sample, suffix = "") {
  const body = JSON.stringify(data);
  const stamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.from(pair.signingKey!.slice(6), "base64"))
    .update([id, stamp, body].join(".")).digest("base64");
  const response = await fetch(pair.url!, {
    method: "POST", body: body + suffix,
    headers: {
      "content-type": "application/json", "webhook-id": id,
      "webhook-timestamp": stamp, "webhook-signature": "v1," + signature,
    },
  });
  expect(await response.text()).toBe("");
  return response.status;
}

it("pairs only on desktop, tests through MCP, claims once through loopback and keeps replay fences after restart", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-signed-");
  let permitted = true;
  const open = () => {
    const db = StateDb.open(dbPath);
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
    const host = {
      resolveAgentCallerExecutionMode: async () => permitted ? "full-access" : "read-only",
      getThreadAgentMetadata: async () => ({}),
    } as unknown as DesktopBackendRegistry;
    const owner = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
    owner.start({ available: () => true, changed: () => {}, eventsEnabled: () => true });
    const router = resolveAgentToolCatalogs({ workflowHandler: owner.handle }).find(c => c.id === "automation_inspection")!.router;
    const call = (tool: string, args: Record<string, unknown>) => router.handleMcpToolCall({ ...actor, tool, args });
    const endpoint = (action: string, as = actor) => owner.desktop({
      operation: "workflow_event_endpoint", actor: as, args: { action },
    }) as Promise<WorkflowEventEndpoint>;
    return { store, call, owner, endpoint, close: () => { owner.stop(); db.close(); } };
  };
  let app = open();
  const runs = () => app.store.runs(actor).runs;
  const bind = { ...ref, action: "bind_events", revision: 0, triggers: [rule, { ...rule, match: {}, cooldownMs: 0 }] };
  try {
    expect(await app.endpoint("read")).toEqual({ enabled: false });
    expect((await app.call("workflow_upsert", { graph })).isError).toBeFalsy();
    const preview = await app.call("workflow_setup", { ...bind, action: "preview", sample });
    expect(preview.structuredContent).toMatchObject({ revision: 0, eventTest: { matched: true, index: 0, inputs: ["issue"] } });
    expect(JSON.stringify(preview)).not.toContain('"id":42');
    const { writes: dry } = await measureSqliteWrites(async () => {
      const result = await app.owner.desktop({ operation: "workflow_setup", actor, args: { ...bind, action: "preview", sample } });
      expect(result).toMatchObject({ revision: 0, eventTest: { matched: true, index: 0, inputs: ["issue"] } });
    });
    expectSqliteWriteBudget({ scenario: "workflow-catalog-preview", note: "Desktop preview of an unsaved rule and sample", writes: dry });
    const { writes: setup } = await measureSqliteWrites(async () => {
      expect((await app.call("workflow_setup", bind)).structuredContent).toMatchObject({ revision: 1 });
    });
    expectSqliteWriteBudget({ scenario: "workflow-catalog-setup", note: "Bind two overlapping signed rules", writes: setup });
    expect((await app.call("workflow_setup", bind)).isError).toBe(true);
    const old = await app.endpoint("rotate");
    const pair = await app.endpoint("rotate");
    expect(pair.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/events\//);
    expect(await app.endpoint("read")).toEqual({ enabled: true, url: pair.url });
    expect(await post(old, "old")).toBe(404);
    const other = await app.endpoint("rotate", { ...actor, threadId: "other" });
    expect(await post(other, "wrong-agent")).toBe(202);
    expect(await post({ ...pair, signingKey: other.signingKey }, "wrong-key")).toBe(401);
    expect(await post(pair, "tampered", sample, " ")).toBe(401);
    expect(await post(pair, "invalid", { ...sample, headers: { Authorization: "a" } })).toBe(400);
    expect(await post(pair, "missing", { ...sample, headers: {} })).toBe(202);
    expect(await post(pair, "type", { ...sample, payload: { issue: { id: "42" } } })).toBe(202);
    expect(await post(pair, "size", { body: "x".repeat(65537) })).toBe(413);
    permitted = false;
    expect(await post(pair, "denied")).toBe(503);
    await expect(app.endpoint("rotate")).rejects.toThrow();
    permitted = true;
    expect(runs()).toHaveLength(0);
    const { writes } = await measureSqliteWrites(async () => {
      expect(await Promise.all([post(pair, "one"), post(pair, "one")])).toEqual([202, 202]);
      await vi.waitFor(() => expect(runs()).toMatchObject([{ source: "event", exit: "done" }]));
    });
    expectSqliteWriteBudget({ scenario: "workflow-catalog-run", note: "Signed duplicate pair, one predicate run", writes });
    expect(JSON.stringify(runs())).not.toContain(pair.signingKey);
    app.close();
    app = open();
    expect(await app.endpoint("read")).toEqual({ enabled: false });
    const next = await app.endpoint("rotate");
    const { writes: idle } = await measureSqliteWrites(async () => {
      expect(await post(next, "two")).toBe(202);
      expect(runs()).toHaveLength(1);
    });
    expectSqliteWriteBudget({ scenario: "workflow-catalog-cooldown", note: "Cooldown survives owner restart", writes: idle });
    // Remove cooldown and reorder filters. The delivery claim still belongs to the workflow.
    expect((await app.call("workflow_setup", { ...bind, revision: 1, triggers: bind.triggers.toReversed() }))
      .structuredContent).toMatchObject({ revision: 2 });
    expect(await post(next, "one")).toBe(202);
    expect(runs()).toHaveLength(1);
    expect(await post(next, "three")).toBe(202);
    await vi.waitFor(() => expect(runs()).toMatchObject([{ exit: "done" }, { exit: "done" }]));
    expect(await app.endpoint("disable")).toEqual({ enabled: false });
    expect(await app.endpoint("read")).toEqual({ enabled: false });
    await app.call("workflow_setup", { ...ref, action: "pause_all", revision: 2 });
    expect((await app.call("workflow_upsert", { graph: { ...graph, version: 2 } })).isError).toBeFalsy();
    await app.call("workflow_setup", { ...ref, version: 2, action: "patch", revision: 3, values: {} });
    const prior = await app.call("workflow_setup", { ...ref, version: 2, action: "read" });
    expect(prior.structuredContent).toMatchObject({ revision: 4, priorTriggersVersion: 1,
      priorTriggers: [{ enabled: false }, { enabled: false }] });
    expect(prior.structuredContent).not.toHaveProperty("triggers");
  } finally {
    app.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("disable wins over a pairing request still awaiting the Agent permission check", async () => {
  const pending = Promise.withResolvers<string>();
  const host = {
    resolveAgentCallerExecutionMode: () => pending.promise,
    getThreadAgentMetadata: async () => ({}),
  } as unknown as DesktopBackendRegistry;
  const store = { pendingTasks: () => [], recover: () => [] } as unknown as WorkflowGraphStore;
  const owner = new WorkflowService(host, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
  owner.start({ available: () => true, changed: () => {} });
  const command = (action: string) => owner.desktop({ operation: "workflow_event_endpoint", actor, args: { action } });
  try {
    const opening = command("rotate");
    await command("disable");
    pending.resolve("full-access");
    await expect(opening).rejects.toThrow();
    expect(await command("read")).toEqual({ enabled: false });
  } finally {
    owner.stop();
  }
});
