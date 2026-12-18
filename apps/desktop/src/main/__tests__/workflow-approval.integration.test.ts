import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import { WorkflowService } from "../workflows/workflow-service";
import {
  createOverlayStoreMock, createTestDesktopBackendRegistry, emitCompletedTurn, MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "agent", turnId: "trigger" };
const caller = { ...actor, transport: "mcp" as const };
const slug = "approval-lifetime";
const confirm = { id: "confirm", type: "approval", message: "Continue v1?", timeoutMs: 60000 };

function fixture() {
  const { dbPath, tempDir } = createTempStateDb("approval-lifetime-");
  function open() {
    const db = StateDb.open(dbPath);
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), []);
    const client = new MockBackendClient({ threads: [] });
    const registry = createTestDesktopBackendRegistry({
      codexClient: client,
      overlayStore: createOverlayStoreMock({ overlays: { "codex:agent": {
        backend: actor.backend, threadId: actor.threadId, extraLinkedDirectories: [], executionMode: "full-access",
        agent: { name: "Agent", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 },
      } } }),
    });
    const owner = new WorkflowService(registry, async () => ({ state: "satisfied" }), () => false, String, store, {} as ScriptService);
    const recover = store.recover.bind(store);
    // Model a dead previous process while retaining real owner and registry behavior.
    vi.spyOn(store, "recover").mockImplementationOnce((_, report) => recover(() => false, report));
    owner.start();
    const pending = () => registry.getPendingRequestForThread(actor);
    const card = () => vi.waitFor(() => {
      const request = pending();
      expect(request?.params.message).toBe(confirm.message);
      return request!.params.requestId;
    });
    const answer = (requestId: string) => registry.submitServerRequest({
      ...actor, requestId, response: { action: "accept", content: null, _meta: null },
    });
    const close = async () => {
      owner.stop();
      await registry.close();
      db.close();
    };
    const trigger = async () => {
      await owner.handle("workflow_upsert", { graph: {
        id: slug, slug, version: 1, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 }, nodes: [confirm],
        edges: [{ from: "confirm", port: "approved", exit: "verified" }, { from: "confirm", port: "rejected", exit: "stopped" }],
      } }, caller);
      await owner.handle("workflow_trigger", { slug, input: {} }, caller);
      return card();
    };
    return { client, owner, registry, store, pending, card, answer, close, trigger };
  }
  return { open, cleanup: () => removeTempStateDbDir(tempDir) };
}

it("keeps the pinned approval until the operator answers after restart, independent of provider unload", async () => {
  const f = fixture();
  let host = f.open();
  try {
    const old = await host.trigger();
    const original = host.store.runs(actor).runs[0]!;
    expect(original).toMatchObject({ status: "approval", version: 1 });
    await host.owner.handle("workflow_patch_node", { slug, version: 1, node: { ...confirm, message: "Continue v2?" } }, caller);
    await host.close();
    host = f.open();
    const current = await host.card();
    expect(current).not.toBe(old);
    expect(host.pending()?.params).toMatchObject({ workflowApproval: true, turnId: null });
    await expect(host.answer(old)).rejects.toThrow("No pending server request");
    await host.client.emit({ method: "thread/status/changed", params: { threadId: actor.threadId, status: { type: "notLoaded" } } });
    expect(host.store.runs(actor).runs[0]).toMatchObject({ status: "approval" });
    expect(host.pending()?.params.requestId).toBe(current);
    await host.answer(current);
    await vi.waitFor(() => expect(host.store.runs(actor).runs[0]).toMatchObject({
      id: original.id, version: 1, count: 1, status: "succeeded", exit: "verified",
    }));
  } finally {
    await host.close();
    f.cleanup();
  }
});

it("withdraws only provider cards when the trigger turn ends and honors workflow cancellation", async () => {
  const f = fixture();
  const host = f.open();
  const signal = new AbortController();
  const approval = host.registry.workflowApproval(actor, confirm.message, signal.signal);
  const outcome = approval.catch(() => "withdrawn");
  try {
    const id = await host.card();
    // A provider cannot obtain a durable lifetime by imitating the card.
    const native = host.client.emitRequest({ method: "mcpServer/elicitation/request", params: {
      ...actor, mode: "form", requestId: "workflow-imitation", serverName: "PwrAgent Workflow", workflowApproval: true,
      message: confirm.message, requestedSchema: { type: "object", properties: {} }, _meta: null,
    } });
    await vi.waitFor(() => expect(host.pending()?.params.requestId).toBe("workflow-imitation"));
    expect(host.pending()?.params.workflowApproval).toBeUndefined();
    await emitCompletedTurn(host.registry, actor.backend, actor.threadId, actor.turnId);
    await expect(native).resolves.toMatchObject({ action: "cancel" });
    expect(host.pending()?.params.requestId).toBe(id);
    signal.abort("cancelled");
    expect(await outcome).toBe("withdrawn");
    expect(host.pending()).toBeUndefined();
    await expect(host.answer(id)).rejects.toThrow("No pending server request");
  } finally {
    signal.abort();
    await host.close();
    f.cleanup();
  }
});

it("cannot approve an outstanding gate after the Agent loses access", async () => {
  const f = fixture();
  const host = f.open();
  try {
    const request = await host.trigger();
    vi.spyOn(host.registry, "resolveAgentCallerExecutionMode").mockResolvedValue("default");
    await host.answer(request);
    await vi.waitFor(() => expect(host.store.runs(actor).runs[0]?.status).not.toBe("approval"));
    expect(host.store.runs(actor).runs[0]).toMatchObject({ status: "failed", error: "step_failed" });
  } finally {
    await host.close();
    f.cleanup();
  }
});
