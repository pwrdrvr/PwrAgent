import { createHmac } from "node:crypto";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowEventEndpoint } from "@pwragent/shared/workflow-event-catalog";
import { validateWorkflowGraph, workflowModelPin, WorkflowReadFailed } from "@pwragent/shared/workflow-graph";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { ForgeReadError } from "../pr-status/forge-tool-contract";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createSimulatedClock } from "./helpers/dst-kit";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
const timeoutMs = 120_000;
const scheduling = { available: () => true, changed() {}, eventsEnabled: () => true };

async function signedWait(service: WorkflowService, owner = actor) {
  const endpoint = await service.desktop({
    operation: "workflow_event_endpoint", actor: owner, args: { action: "rotate" },
  }) as WorkflowEventEndpoint;
  return async (id: string, tamper = false) => {
    const body = JSON.stringify({ eventName: "webhook", payload: { issue: { number: 7 } } });
    const stamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", Buffer.from(endpoint.signingKey!.slice(6), "base64"))
      .update([id, stamp, body].join(".")).digest("base64");
    const response = await fetch(endpoint.url!, { method: "POST", body: tamper ? body + " " : body,
      headers: { "content-type": "application/json", "webhook-id": id,
        "webhook-timestamp": stamp, "webhook-signature": "v1," + signature } });
    await response.text();
    return response.status;
  };
}

function graph(...nodes: object[]) {
  return validateWorkflowGraph({
    id: "demo", slug: "demo", version: 1, inputs: {}, limits: { maxStepsPerRun: 10, maxIterations: 2 },
    nodes: nodes.map((node, i) => ({ id: "n" + i, timeoutMs, ...node })),
    edges: nodes.map((_, i) => ({ from: "n" + i, port: "ok", ...(i < nodes.length - 1 ? { to: "n" + (i + 1) } : { exit: "done" }) })),
  });
}

function fixture() {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-resume-");
  const call = vi.fn(async (_name: string) => ({ number: 7 }));
  const model = vi.fn(async () => ({ status: "ok", object: { text: '{"data":[7]}' } }));
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access", getThreadAgentMetadata: async () => ({}),
    resolveThreadFileAccessRoots: async () => [tempDir], generateStructuredObject: model,
    callScriptTool: (_actor: unknown, name: string) => call(name),
  } as unknown as DesktopBackendRegistry;
  function open() {
    const db = StateDb.open(dbPath);
    const terminal = Promise.withResolvers<WorkflowRun>();
    const parked = Promise.withResolvers<WorkflowRun>();
    class Store extends WorkflowGraphStore {
      override recover() { return super.recover(() => false); }
      override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
        super.save(run, ...steps);
        if (run.status === "waiting") parked.resolve(structuredClone(run));
        if (["succeeded", "cancelled", "failed"].includes(run.status)) terminal.resolve(run);
      }
    }
    const store = new Store(db, path.join(tempDir, "graphs"), []);
    const registry = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
    const service = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store,
      new ScriptService(host, registry));
    const start = () => service.desktop({ actor, operation: "workflow_trigger", args: { slug: "demo" } });
    return { db, store, service, start, terminal: terminal.promise, parked: parked.promise,
      close() { service.stop(); db.close(); } };
  }
  let owner = open();
  return {
    call, model, get owner() { return owner; },
    reopen() { owner.close(); owner = open(); owner.service.start(scheduling); },
    close() { owner.close(); vi.unstubAllEnvs(); removeTempStateDbDir(tempDir); },
  };
}

it("recovers two successive typed waits, fences foreign, malformed and replayed events, and commits one match", async () => {
  const f = fixture();
  const wait = { type: "wait", when: "event", event: "github.issue.opened", filter: { repo: "org/project" } };
  const payload = { repo: "org/project", action: "opened", number: 7, title: "private text" };
  const event = { eventName: wait.event, fingerprint: "delivery-a", payload };
  try {
    f.owner.store.publish(graph(wait, wait, { type: "validate", path: "nodes.n1.payload.number", schema: { type: "integer" } }));
    await f.owner.start();
    const { id, frames } = await f.owner.parked;
    f.reopen();
    expect(f.owner.store.load(actor, id).frames[0].step?.deadline).toBe(frames[0].step!.deadline);
    await f.owner.service.eventWaits(actor, event);
    // Advancing to the next wait installs a new subscription after commit.
    await vi.waitFor(() => expect(f.owner.store.load(actor, id).frames[0].step?.node).toBe("n1"));
    f.reopen();
    const second = { ...event, fingerprint: "delivery-b" };
    const ignored = await measureSqliteWrites(async () => {
      await f.owner.service.eventWaits(actor, event);
      await f.owner.service.eventWaits({ ...actor, threadId: "other" }, second);
      await f.owner.service.eventWaits({ ...actor, backend: "claude" }, second);
      await f.owner.service.eventWaits(actor, { ...second, payload: { ...payload, number: "7" } });
      await f.owner.service.eventWaits(actor, { ...second, payload: { ...payload, repo: "other" } });
      await f.owner.service.eventWaits(actor, { ...second, eventName: "webhook" });
    });
    expect(f.owner.store.load(actor, id).status).toBe("waiting");
    const matched = await measureSqliteWrites(async () => {
      await Promise.all([f.owner.service.eventWaits(actor, second), f.owner.service.eventWaits(actor, second)]);
      expect((await f.owner.terminal).status).toBe("succeeded");
    });
    expect(f.owner.db.raw.prepare("SELECT count(*) AS n FROM workflow_event_claims WHERE source = 'wait'").get()).toEqual({ n: 2 });
    const steps = f.owner.store.runs(actor, id).steps!;
    expect(steps.map(s => s.seq)).toEqual([3, 2, 1]);
    expect(JSON.stringify(steps)).not.toContain("private text");
    expectSqliteWriteBudget({ scenario: "workflow-wait-delivery", note: "Consume a signed event once and validate its result", writes: matched.writes });
    expectSqliteWriteBudget({ scenario: "workflow-wait-ignored", note: "Ignore foreign, malformed and replayed deliveries", writes: ignored.writes });
  } finally { f.close(); }
});

const read = { type: "tool", name: "get_pull_request", args: { number: 7 },
  retry: { maxAttempts: 3, delayMs: 60_000, backoff: "linear" } };

it("reopens during backoff without dispatch, then admits one fresh journal identity with the same visit and deadline", async () => {
  const clock = createSimulatedClock();
  const f = fixture();
  try {
    f.owner.store.publish(graph(read));
    f.call.mockRejectedValueOnce(new WorkflowReadFailed(clock.now()));
    const first = await measureSqliteWrites(async () => {
      await f.owner.start();
      return f.owner.parked;
    });
    const { id } = first.result;
    const due = clock.now() + 60_000;
    expect(first.result.frames[0].step).toMatchObject({ attempt: 1, retryAt: due });
    clock.advance(59_999);
    f.reopen();
    expect(f.call).toHaveBeenCalledOnce();
    clock.advance(1);
    const next = await measureSqliteWrites(async () => {
      f.reopen();
      expect(await f.owner.terminal).toMatchObject({ id, count: 2, status: "succeeded" });
    });
    expect(f.call).toHaveBeenCalledTimes(2);
    const history = f.owner.store.runs(actor, id);
    expect(history.steps).toMatchObject([
      { status: "succeeded", iteration: 1, attempt: 2, retryOfSeq: 1, deadline: due + 60_000, accounting: [{ units: 1 }] },
      { status: "failed", iteration: 1, attempt: 1, retryAt: due },
    ]);
    expect(f.owner.db.raw.prepare("SELECT state FROM workflow_action_journal ORDER BY state").all())
      .toEqual([{ state: "completed" }, { state: "failed" }]);
    expectSqliteWriteBudget({ scenario: "workflow-read-backoff", note: "Admit one failed read and persist its retry time", writes: first.writes });
    expectSqliteWriteBudget({ scenario: "workflow-read-retry", note: "Recover and complete the next read once", writes: next.writes });
  } finally { f.close(); clock.restore(); }
});

it("cancel during a persisted delay disarms recovery", async () => {
  const f = fixture();
  try {
    f.owner.store.publish(graph(read));
    f.call.mockRejectedValueOnce(new WorkflowReadFailed(Date.now()));
    await f.owner.start();
    const { id } = await f.owner.parked;
    const { writes } = await measureSqliteWrites(async () => {
      await f.owner.service.desktop({ actor, operation: "workflow_cancel", args: { runId: id } });
      expect((await f.owner.terminal).status).toBe("cancelled");
    });
    expectSqliteWriteBudget({ scenario: "workflow-disarm-read", note: "Cancel a retrying read before the next admission", writes });
    f.reopen();
    expect(f.owner.store.load(actor, id).status).toBe("cancelled");
    expect(f.call).toHaveBeenCalledOnce();
  } finally { f.close(); }
});

it("executes the pinned helper without tools, validates extraction and preserves the paid invalid answer on reopen", async () => {
  const f = fixture();
  const answerJsonSchema = { type: "object", required: ["data"], properties: {
    data: { type: "array", items: { type: "integer" } },
  } };
  try {
    f.owner.store.publish(graph({ type: "script", slug: "workflow-model", pin: workflowModelPin,
      args: { prompt: "Return a JSON data array", data: "sample" }, inference: "bounded", answerJsonSchema },
    { type: "validate", path: "nodes.n0.answer.data", schema: { type: "array", minItems: 1 } }));
    const { writes } = await measureSqliteWrites(async () => {
      await f.owner.start();
      expect(await f.owner.terminal).toMatchObject({ status: "succeeded", count: 2 });
    });
    expect(f.model).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ disableExecution: true }));
    f.reopen();
    f.model.mockResolvedValueOnce({ status: "ok", object: { text: '{"data":["bad"]}' } });
    await f.owner.start();
    const run = await f.owner.terminal;
    expect(run).toMatchObject({ status: "failed", count: 1, micros: 100_000 });
    f.reopen();
    expect(f.owner.store.runs(actor, run.id).steps).toMatchObject([{
      answerStatus: "invalid", accounting: [{ units: 0, estimatedMicros: 100_000 }],
    }]);
    expect(f.call).not.toHaveBeenCalled();
    expectSqliteWriteBudget({ scenario: "workflow-extraction", note: "Run the pinned helper and validate its extracted array", writes });
  } finally { f.close(); }
});

it.each(["consumedEvent", "save"])("rejects a failed %s and lets the same signed event retry the wait", async (method) => {
  const f = fixture();
  try {
    f.owner.service.start(scheduling);
    f.owner.store.publish(graph({ type: "wait", when: "event", event: "webhook" }));
    await f.owner.start();
    const { id } = await f.owner.parked;
    const send = await signedWait(f.owner.service);
    if (method === "consumedEvent") {
      vi.spyOn(f.owner.store, "consumedEvent").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    } else {
      // Abort after the wait's dedup claim has been inserted in the same transaction.
      f.owner.db.raw.exec(`CREATE TEMP TRIGGER fail_wait BEFORE INSERT ON workflow_graph_steps
        WHEN NEW.status = 'succeeded' BEGIN SELECT RAISE(ABORT, 'transaction failed'); END`);
    }
    expect(await send("a")).toBe(503);
    if (method === "save") f.owner.db.raw.exec("DROP TRIGGER fail_wait");
    expect(f.owner.store.load(actor, id).status).toBe("waiting");
    expect(await send("a")).toBe(202);
    expect(await f.owner.terminal).toMatchObject({ id, status: "succeeded", count: 1 });
  } finally { f.close(); }
});

it("a signed delivery is consumed only once across expiry, failed-step retry and reopen", async () => {
  const clock = createSimulatedClock();
  const f = fixture();
  const wait = { type: "wait", when: "event", event: "webhook", filter: { "issue.number": 7 } };
  try {
    f.owner.service.start(scheduling);
    f.owner.store.publish(graph(wait, wait));
    await f.owner.start();
    const { id } = await f.owner.parked;
    const send = await signedWait(f.owner.service);
    const other = await signedWait(f.owner.service, { ...actor, threadId: "other" });
    expect(await send("a", true)).toBe(401);
    expect(await other("a")).toBe(202);
    expect(f.owner.store.load(actor, id).frames[0].node).toBe("n0");
    expect(await send("a")).toBe(202);
    expect(f.owner.store.load(actor, id).frames[0].step?.node).toBe("n1");
    clock.advance(timeoutMs);
    f.reopen();
    expect(await f.owner.terminal).toMatchObject({ status: "failed", error: "timeout", failedStepRetry: true });
    const { writes, result } = await measureSqliteWrites(async () => {
      return await f.owner.service.desktop({ operation: "workflow_retry", actor,
        args: { runId: id, from: "failed_step" } }) as { id: string };
    });
    expect(result.id).not.toBe(id);
    f.reopen();
    const retry = await signedWait(f.owner.service);
    expect(await retry("a")).toBe(202);
    expect(f.owner.store.load(actor, result.id).status).toBe("waiting");
    expect(await retry("b")).toBe(202);
    expect(await f.owner.terminal).toMatchObject({ id: result.id, status: "succeeded", count: 2 });
    expectSqliteWriteBudget({ scenario: "workflow-wait-fork", note: "Fork an expired wait with one inherited event claim", writes });
  } finally { f.close(); clock.restore(); }
});

it("only explicit provider read failures cross the MCP boundary as retryable", async () => {
  let failure: Error;
  const fail = async () => { throw failure; };
  const catalogs = resolveAgentToolCatalogs({ forgeReadHandler: fail, forgePrToolHandler: fail });
  const caller = { ...actor, transport: "mcp" as const };
  const server = new AgentToolMcpServer({
    resolveCatalogs: () => catalogs, resolveCallContext: () => caller, authorizeToolCall: () => null,
  });
  try {
    for (const name of ["get_pull_request", "list_ci_runs"]) {
      const read = () => server.callFromScript(caller, name, {}, new AbortController().signal);
      for (const code of ["ambiguous_repository", "provider_disabled", "rate_limited", "cancelled", "unknown"]) {
        failure = new ForgeReadError(code, "blocked");
        await expect(read()).rejects.not.toBeInstanceOf(WorkflowReadFailed);
      }
      failure = Error("unknown outcome");
      await expect(read()).rejects.not.toBeInstanceOf(WorkflowReadFailed);
      for (const code of ["provider_error", "invalid_response"]) {
        failure = new ForgeReadError(code, "forge request failed");
        await expect(read()).rejects.toBeInstanceOf(WorkflowReadFailed);
      }
    }
  } finally { await server.close(); }
});
