import path from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { validateWorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowForgeBinding } from "@pwragent/shared/workflow-setup";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { forgeFingerprint, type ForgeDelivery } from "../workflows/forge-delivery";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "edit" };
const graph = validateWorkflowGraph({
  id: "ci-copy", slug: "ci-copy", version: 1,
  inputs: { number: "number", headSha: "string", project: "string", dry: "boolean" },
  setup: { limit: { type: "integer", label: "Limit", default: 4 } },
  nodes: [{ id: "probe", type: "script", slug: "probe", timeoutMs: 5000, args: {
    limit: "$setup.limit", number: "$input.number", project: "$input.project", dry: "$input.dry", head: "$input.headSha",
  } }],
  edges: [{ from: "probe", port: "ok", exit: "done" }],
  limits: { maxStepsPerRun: 1, maxIterations: 1 },
});
const binding: WorkflowForgeBinding = {
  kind: "forge", enabled: true, event: "ci-failure", scope: "only", projects: ["/b/repo"], input: { dry: false },
};

it("shares one durable admission across live owners, a cold reopen, and an explicit setup change", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("workflow-delivery-");
  let authorized = true;
  const host = {
    resolveAgentCallerExecutionMode: async () => authorized ? "full-access" : "read-only",
    getThreadAgentMetadata: async () => ({ name: "Author" }),
  } as unknown as DesktopBackendRegistry;
  const workflow = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
  const open = () => {
    const db = StateDb.open(dbPath);
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), [graph]);
    const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store,
      { workflow } as unknown as ScriptService);
    return { store, owner, close: () => { owner.stop(); db.close(); } };
  };
  const first = open();
  let second = open();
  const bind = (revision: number, limit: number) => first.owner.desktop({ operation: "workflow_setup", actor,
    args: { slug: graph.slug, version: 1, action: "bind", revision, binding, values: { limit } } });
  const delivery = (head: string): ForgeDelivery => ({
    canAdmit: async () => true, match: second.owner.matchForge("ci-failure", "/b/repo")!,
    pr: {
      provider: "github.com", number: 8, org: "org", repo: "repo", state: "failing", checkState: "failing",
      lifecycleState: "open", mergeState: "mergeable", reviewState: "ready_for_review",
      url: "https://github.com/org/repo/pull/8", headSha: head.repeat(40), commitShas: [],
    },
    context: {
      event: "ci-failure", project: "/b/repo", prKey: "github.com/org/repo#8",
      owner: { backend: "claude", threadId: "pr-owner" },
      repository: { host: "github.com", provider: "github", owner: "org", repo: "repo" },
    },
  });
  try {
    await bind(0, 0);
    expect(first.owner.matchForge("ci-failure", "/a/repo")).toBeUndefined();
    const event = delivery("a");
    const key = forgeFingerprint(event);
    expect(() => first.store.admitForge(key, () => true, () => { throw new Error("checkpoint"); })).toThrow("checkpoint");
    expect(second.store.forgeRun(key)).toBeUndefined();
    const { writes } = await measureSqliteWrites(async () => {
      const ids = await Promise.all([first.owner.dispatchForge(event), second.owner.dispatchForge(event)]);
      const id = second.store.forgeRun(key);
      expect(id).toBeTruthy();
      expect(ids.map(run => run?.id)).toEqual([id, id]);
      await vi.waitFor(() => expect(first.store.runs(actor, id).runs[0]).toMatchObject({
        status: "succeeded", source: "forge", setupRevision: 1, exit: "done",
      }));
    });
    expect(await first.owner.desktop({ operation: "workflow_pr_runs", args: { prKey: event.context.prKey } }))
      .toMatchObject([{ id: first.store.forgeRun(key), slug: graph.slug, actor: { threadId: actor.threadId } }]);
    expectSqliteWriteBudget({ scenario: "workflow-forge-admission", note: "Admit once and complete one Forge script step", writes });
    expect(workflow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "author" }), "probe", {
      number: 8, head: "a".repeat(40), dry: false, limit: 0, project: "/b/repo",
    }, expect.any(AbortSignal), undefined, undefined, event.context, expect.any(Function), expect.any(Function),
    false, undefined); // Ordinary Forge call, no journal for an unpinned script.
    second.close();
    second = open();
    const stale = delivery("b");
    const changed = await second.owner.dispatchForge({ ...stale, canAdmit: async () => {
      await bind(1, 9);
      return true;
    } });
    expect(changed).toBeUndefined();
    const { writes: idle } = await measureSqliteWrites(async () => {
      expect(await second.owner.dispatchForge(delivery("a"))).toEqual({ id: first.store.forgeRun(key), duplicate: true });
      authorized = false;
      await expect(second.owner.dispatchForge(delivery("b"))).rejects.toThrow(/full-access/);
      expect(second.store.forgeRun(forgeFingerprint(stale))).toBeUndefined();
      expect(workflow).toHaveBeenCalledOnce();
    });
    expectSqliteWriteBudget({ scenario: "workflow-forge-duplicate", note: "Reject duplicate and unauthorized Forge deliveries", writes: idle });
    authorized = true;
    const next = await second.owner.dispatchForge(delivery("b"));
    await vi.waitFor(() => expect(first.store.runs(actor, next!.id).runs[0]).toMatchObject({ exit: "done", setupRevision: 2 }));
    expect(workflow).toHaveBeenCalledTimes(2);
    // Both directions must identify the admitted head even after a new
    // delivery, an owner restart and changes to the current setup.
    const { writes: reads } = await measureSqliteWrites(async () => {
      const links = await second.owner.desktop({ operation: "workflow_pr_runs", args: { prKey: event.context.prKey } });
      expect(links).toMatchObject([
        { id: next!.id, headSha: "b".repeat(40) },
        { id: first.store.forgeRun(key), headSha: event.pr.headSha },
      ]);
      const args = { runId: first.store.forgeRun(key) };
      expect(await second.owner.desktop({ operation: "workflow_receipt_check", actor, args })).toBe(true);
      expect(await second.owner.desktop({ operation: "workflow_receipt_check", actor: { ...actor, threadId: "other" }, args })).toBe(false);
      expect(await second.owner.desktop({ operation: "workflow_runs", actor, args })).toMatchObject({
        runs: [{ prKey: event.context.prKey, forgeHost: event.context.repository.host, headSha: event.pr.headSha, prOwner: event.context.owner }],
      });
      authorized = false;
      expect(await second.owner.desktop({ operation: "workflow_pr_runs", args: { prKey: event.context.prKey } })).toEqual([]);
      await expect(second.owner.desktop({ operation: "workflow_receipt_check", actor, args })).rejects.toThrow(/full-access/);
      await expect(second.owner.desktop({ operation: "workflow_runs", actor, args })).rejects.toThrow(/full-access/);
    });
    expect(reads.commits).toBe(0);
    expect(workflow.mock.calls[1]).toContainEqual(expect.objectContaining({ head: "b".repeat(40), limit: 9 }));
  } finally {
    first.close();
    second.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("retains a feedback revision when the PR changes while admitting the run", async () => {
  let now = 1000;
  const time = vi.spyOn(performance, "now").mockImplementation(() => now);
  const match = {
    actor, slug: "screen", version: 1, revision: 1, since: 1, values: {},
    binding: { ...binding, event: "pr-review" as const },
  };
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({ name: "Agent" }),
    callScriptTool: async (_actor: unknown, name: string) => name === "list_issue_comments" ? { comments: [
      { id: 14, createdAt: new Date(100).toISOString(), body: { text: "sample feedback" } },
    ] } : { reviews: [], threads: [] },
  } as unknown as DesktopBackendRegistry;
  const store = { setup: { matchForge: () => match } } as unknown as WorkflowGraphStore;
  const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, {} as ScriptService);
  const event: ForgeDelivery = {
    canAdmit: async () => true, match,
    context: { event: "pr-review", owner: actor, project: "/b/repo", prKey: "github.com/org/repo#8",
      repository: { host: "github.com", provider: "github", owner: "org", repo: "repo" } },
    pr: { provider: "github.com", number: 8, org: "org", repo: "repo", state: "failing",
      url: "https://github.com/org/repo/pull/8", headSha: "a".repeat(40), lifecycleState: "open" },
  };
  const dispatch = vi.spyOn(owner, "dispatchForge").mockResolvedValueOnce(undefined)
    .mockResolvedValue({ id: "admitted-by-another-owner", duplicate: true });
  try {
    await owner.observeFeedback(event);
    expect(dispatch).toHaveBeenCalledOnce();
    now += 300001;
    await owner.observeFeedback({ ...event, pr: { ...event.pr, headSha: "b".repeat(40) } });
    now += 300001;
    await owner.observeFeedback(event);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(dispatch.mock.calls[1]![0].feedback).toEqual(dispatch.mock.calls[0]![0].feedback);
  } finally {
    owner.stop();
    time.mockRestore();
  }
});

it.each(["get_pull_request", "get_commit_checks", "get_pull_request_diff"])("binds direct %s nodes to the event repository", async name => {
  const repository = { host: "github.com", provider: "github", owner: "org", repo: "repo" } as const;
  const callScriptTool = vi.fn(async () => ({}));
  const host = {
    resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    callScriptTool,
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String,
    {} as WorkflowGraphStore, {} as ScriptService);
  const engine = owner["engine"](actor, {
    event: "ci-failure", owner: actor, project: "/repo", prKey: "github.com/org/repo#8", repository,
  });
  const signal = new AbortController().signal;
  const args = name === "get_commit_checks" ? { headSha: "a".repeat(40) } : { number: 8 };
  try {
    await engine["ports"].action({ type: "tool", name }, args, signal, vi.fn(),
      { slug: graph.slug, node: "read", version: 1, seq: 1, status: "running", micros: 0, started: 0, deadline: 1000 },
      { runId: "run", slug: graph.slug, nodeId: "read", iteration: 1, itemIndex: 0, version: 1 }, vi.fn(),
      { units: 0, estimatedMicros: 0, measuredMicros: 0, tokens: 0 });
    expect(callScriptTool).toHaveBeenCalledWith(actor, name, { ...args, repository }, signal);
  } finally {
    owner.stop();
  }
});
