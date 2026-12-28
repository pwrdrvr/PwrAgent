import { unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { MCP_GATEWAY_CATALOG_TTL_MS } from "../mcp-connections/mcp-connection-timeouts";
import { WorkflowEngine, workflowSummary } from "@pwragent/owner-core/workflow-graph-engine";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { AGENT_NOTIFICATION_LIMITS_DEFAULT } from "@pwragent/shared/contracts/scheduled-thread-actions";
import type { ScriptCapabilities } from "@pwragent/shared/scripts";
import type { WorkflowEventEndpoint } from "@pwragent/shared/workflow-event-catalog";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowPin } from "@pwragent/shared/workflow-setup";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { resolveAgentToolCatalogs, type ResolvedAgentToolCatalog } from "../agent-tools/agent-tool-catalog-registry";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import type { ForgeReadHandler } from "../agent-tools/pwragent-forge-agent-tools";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { StateDb } from "../state/state-db";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { WorkflowService } from "../workflows/workflow-service";
import type { ForgeDelivery } from "../workflows/forge-delivery";
import { openProbe } from "./helpers/workflow-connector";
import { postWorkflowEvent } from "./helpers/signed-workflow-event";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
const slug = "inspect-branch";
const tool = "get_forge_status";

function fixture(grants?: Set<string>, selected?: string[]) {
  const { dbPath, tempDir } = createTempStateDb("workflow-script-");
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  const projects = ["one", "two", "excluded"].map(name => path.join(tempDir, name, "repo"));
  const forge = vi.fn<ForgeReadHandler>(async () => ({
    source: "cache", observations: [{ pr: { headSha: "abc" } }],
  }));
  // Leave the actual catalog, schemas, authorization and dispatch in the path.
  // Only the final notification and Forge transports are local recorders.
  const notice = vi.fn(async () => ({ ok: true as const, data: {
    notifications: { limits: AGENT_NOTIFICATION_LIMITS_DEFAULT, sentInLastDay: 1 },
  } }));
  const comment = vi.fn(async () => ({ number: 17 }));

  let generation = 0;
  const handoff = vi.fn(async () => ({ ok: true as const, data: {
    backend: "codex", threadId: "worker", turnId: "answer", threadUrl: "pwragent://thread/worker",
  } }));
  const interrupt = vi.fn(async () => {});
  const observed = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<void>();
  function open() {
    // Reopen the caller's original turn for handoff replay. Connector probes
    // require a new live turn and session on each owner restart.
    const turn = selected ? { ...actor, turnId: "turn-" + ++generation } : actor;
    const db = StateDb.open(dbPath);
    const probe = selected && openProbe(tempDir, selected);
    const host = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs,
      resolveCallContext: () => turn,
      authorizeToolCall: params => host["authorizeAgentToolMcpCall"](params),
      discoverScriptTools: (context, entries) => host.discoverScriptTools(context, entries),
    });
    Object.assign(host, {
      agentToolMcpServer: server,
      onEvent: () => () => {},
      workflowApproval: async () => "approved",
      isFactoryBuilderCall: () => false,
      isLiveDynamicToolCall: (_backend: string, context: typeof actor) => context.turnId === turn.turnId,
      interruptTurn: interrupt,
      readThread: async () => ({ replay: { entries: [
        { type: "message", role: "assistant", turn: { id: "answer", status: "completed" }, text: "reviewed" },
        { type: "message", role: "assistant", turn: { id: "unrelated", status: "completed" }, text: "other" },
      ] } }),
      readCausalMessagingContext: async () => ({}),
      overlayStore: { getThreadOverlayState: async () => ({ agent: { name: "Author" }, mcpConnectionIds: selected }) },
      scriptMcpServers: async () => selected?.map(connectionId => ({ name: connectionId, connectionId })),
      readThreadMcpConnections: async () => ({ connectionIds: selected ?? [] }),
      resolveThreadFileAccessRoots: async () => [tempDir, ...projects],
      resolveAgentCallerExecutionMode: async () => "full-access",
      assignedAgents: grants && { store: { tools: () => [...grants] } },
    });
    const scripts = new ScriptService(host, new ScriptRegistry(
      new ScriptStore(db), new ScriptFileStore(tempDir, tempDir), [], compileScript,
    ));
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
    const workflows = new WorkflowService(host, async (turn, node) => {
      if (turn.threadId !== "worker" || node.when !== "turn_completed" || node.turnId !== "answer") return { state: "waiting" };
      observed.resolve();
      await complete.promise;
      return { state: "satisfied" };
    }, () => false, String, store, scripts);
    host.scriptHandler = scripts.handle;
    const catalogs: ResolvedAgentToolCatalog[] = resolveAgentToolCatalogs({
      mcpGatewayTools: probe?.gateway,
      threadInspectionHandler: notice, forgePrToolHandler: comment,
      threadOrchestrationHandler: handoff as unknown as Parameters<typeof resolveAgentToolCatalogs>[0]["threadOrchestrationHandler"],
      scriptHandler: scripts.handle, scriptSdk: host["scriptSdk"], workflowHandler: workflows.handle, forgeReadHandler: forge,
    });

    async function call(name: string, args: Record<string, unknown>) {
      const router = catalogs.find(c => c.id === (name === "search_mcp_tools" ? "mcp_connections" : "automation_inspection"))!.router;
      const response = await router.handleMcpToolCall({ ...turn, tool: name, args });
      expect(response.isError, name + " " + JSON.stringify(response.structuredContent)).toBeFalsy();
      return response.structuredContent!;
    }
    async function close() {
      workflows.stop();
      await server.close();
      await probe?.close();
      db.close();
    }
    return { call, workflows, close, host, store, probe, scripts };
  }

  let owner = open();
  onTestFinished(async () => {
    await owner.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  });
  return {
    forge, notice, comment, projects, tempDir, probe: () => owner.probe!,
    handoff, interrupt, observed, complete, current: () => owner,
    call: (name: string, args: Record<string, unknown>) => owner.call(name, args),
    async reopen() {
      await owner.close();
      owner = open();
      return owner.workflows;
    },
    async discover() {
      const schema = await owner.call("script_sdk", { tool });
      expect(schema).toMatchObject({
        available: true, capability: { tools: [tool] }, inputSchema: { properties: { branch: { type: "string" } } },
      });
      return schema.capability as ScriptCapabilities;
    },
    async publish(source: string, capabilities: ScriptCapabilities) {
      const published = await owner.call("script_upsert", { slug, scope: "agent", source, capabilities });
      expect(published).toMatchObject({
        scope: "agent", version: expect.any(Number), sourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      const { scope, version, sourceHash, revision } = published as Required<WorkflowPin>;
      return { scope, version, sourceHash, revision };
    },
  };
}

it.each([
  { name: "notify_operator", args: { action: "send", title: "Issue", body: "Checked" } },
  { name: "add_issue_comment", args: { number: 17, body: "Checked" } },
])("rechecks $name at dispatch after the manual preview", async ({ name, args }) => {
  const grants = new Set(["workflow_get", "workflow_upsert", "workflow_trigger", "workflow_runs", name]);
  const f = fixture(grants);
  const ref = { slug: "notify", version: 1 };
  await f.call("workflow_upsert", { graph: {
    ...ref, id: ref.slug, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ id: "post", type: "tool", name, args, timeoutMs: 5000 }],
    edges: [{ from: "post", port: "ok", exit: "done" }],
  } });
  const preview = () => f.current().workflows.desktop({ actor, operation: "workflow_run_preview", args: { ...ref, setupRevision: 0 } });
  const dispatch = async (status: string) => {
    const { id } = await f.call("workflow_trigger", ref);
    await vi.waitFor(() => expect(f.current().store.load(actor, String(id)).status).toBe(status));
  };
  await expect(preview()).resolves.toMatchObject({ rows: [{ tools: [name], denied: [] }] });
  grants.delete(name);
  await dispatch("failed");
  await expect(preview()).resolves.toMatchObject({ rows: [{ denied: [name] }] });
  expect(f.notice).not.toHaveBeenCalled();
  expect(f.comment).not.toHaveBeenCalled();
  grants.add(name);
  await dispatch("succeeded");
  expect(name === "notify_operator" ? f.notice : f.comment).toHaveBeenCalledOnce();
});

it("does not lend the graph journal's task grant to a separately committed service action", async () => {
  const f = fixture();
  const schema = { type: "object", properties: {}, additionalProperties: false };
  const published = await f.call("script_upsert", {
    slug: "service", scope: "agent", capabilities: { tools: ["workflow_task_start"] },
    services: { actions: [{ name: "delegate", inputSchema: schema, outputSchema: schema, expose: ["workflow"] }] },
    source: `export default async function(ctx) {
      await ctx.step.agentTask("dispatch", { task: "Test", waitForCompletion: false });
      return { value: {} };
    }`,
  });
  const ref = { slug: "invoke-method", version: 1 };
  await f.call("workflow_upsert", { graph: {
    ...ref, id: ref.slug, inputs: {}, limits: { maxStepsPerRun: 1, maxIterations: 1 },
    nodes: [{ id: "call", type: "script", slug: "service", pin: { scope: "agent", revision: published.revision },
      inference: "bounded", args: { action: "delegate", args: {} }, timeoutMs: 5000 }],
    edges: [{ from: "call", port: "ok", exit: "done" }],
  } });
  const { id } = await f.call("workflow_trigger", ref);
  await vi.waitFor(() => expect(f.current().store.load(actor, String(id)).status).not.toBe("running"));
  expect(f.handoff).not.toHaveBeenCalled();
  expect(f.current().store.load(actor, String(id)).status).toBe("failed");
  expect(await f.current().workflows.desktop({ actor, operation: "workflow_run_preview", args: { ...ref, setupRevision: 0 } }))
    .toMatchObject({ rows: [{ unavailable: ["Script capabilities"] }] });
});

it("checks the labeled result before a keyed action and authorized notification and Forge dispatch", async () => {
  const f = fixture();
  const child = await f.call("script_upsert", {
    slug: "read-issue", scope: "agent", capabilities: {},
    source: "export default function(ctx) { return { issue: ctx.input.issue }; }",
  });
  const pin = await f.publish(`export default async function(ctx) {
    return ctx.step.swarmScript("read", {
      slug: "read-issue", scope: "agent", revision: "${child.revision}", input: ctx.input
    });
  }`, { scripts: true });
  const counter = await f.call("script_upsert", {
    slug: "issue-counter", scope: "agent", capabilities: {},
    source: `export default function(ctx) {
      const n = (ctx.input.object.state.n ?? 0) + 1;
      return { value: { n }, state: { n } };
    }`,
    services: { objectVersion: 1, actions: [{
      name: "count", expose: ["workflow"],
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
    }] },
  });
  const target = { slug: "issue-counter", scope: "agent", revision: String(counter.revision) } as const;
  const ref = { slug: "report-issue", version: 1 };
  const nodes = [
    { id: "read", type: "script", slug, pin, args: { issue: "$input.issue" } },
    { id: "check", type: "validate", path: "nodes.read.issue", schema: { type: "integer", minimum: 1 } },
    { id: "record", type: "script", slug: target.slug, pin: { scope: target.scope, revision: target.revision },
      args: { action: "count", key: "sample", args: {} } },
    { id: "notify", type: "tool", name: "notify_operator", args: { action: "send", title: "Issue", body: "Checked" } },
    { id: "post", type: "tool", name: "add_issue_comment", args: { number: "$nodes.read.issue", body: "Checked" } },
  ];
  await f.call("workflow_upsert", { graph: {
    ...ref, id: ref.slug, inputs: { issue: "number" }, limits: { maxStepsPerRun: 5, maxIterations: 1 },
    nodes: nodes.map(node => ({ ...node, timeoutMs: 5000 })),
    edges: nodes.map(({ id }, i) => ({ from: id, port: "ok", ...(nodes[i + 1] ? { to: nodes[i + 1]!.id } : { exit: "done" }) })),
  } });
  await f.publish("export default function() { return { issue: 70 }; }", {});
  const service = await f.reopen();
  const inspect = () => f.current().scripts.services(actor, { ...target, op: "inspect", key: "sample" });
  const preview = await service.desktop({ actor, operation: "workflow_run_preview", args: { ...ref, setupRevision: 0 } });
  expect(preview).toMatchObject({ rows: [
    { script: { ...pin, pinned: true } }, { script: { ...target, pinned: true }, service: { action: "count", objectVersion: 1 } },
    { tools: ["notify_operator"] }, { tools: ["add_issue_comment"] },
  ] });
  async function run(issue: number, status: string) {
    const { id } = await f.call("workflow_trigger", { ...ref, input: { issue } });
    await vi.waitFor(() => expect(f.current().store.load(actor, String(id)).status).toBe(status), { timeout: 4000 });
    return id;
  }
  await run(0, "failed");
  expect(await inspect()).toEqual({ op: "inspect" });
  expect(f.notice).not.toHaveBeenCalled();
  expect(f.comment).not.toHaveBeenCalled();
  const runId = await run(17, "succeeded");
  await f.reopen();
  expect(await f.call("workflow_runs", { runId })).toMatchObject({ runs: [{ status: "succeeded", exit: "done" }] });
  expect(await inspect()).toMatchObject({ object: { version: 1, state: { n: 1 } } });
  expect(f.notice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ operation: "notify_operator" }));
  expect(f.comment).toHaveBeenCalledExactlyOnceWith("add_issue_comment", { number: 17, body: "Checked" },
    expect.objectContaining({ threadId: actor.threadId }));
  await f.call("script_upsert", { slug: target.slug, scope: "agent", capabilities: {}, source: "export default function() { return {}; }" });
  expect(await f.current().workflows.desktop({ actor, operation: "workflow_run_preview", args: { ...ref, setupRevision: 0 } }))
    .toMatchObject({ rows: [{}, { unavailable: ["Inactive service revision"] }, {}, {}] });
});

it("runs the private pin with desktop setup after reopening and shares its cursor with the replacement", async () => {
  const { call, discover, publish, reopen, forge } = fixture();
  const pin = await publish(`export default async function(ctx) {
    const status = await ctx.tools.get_forge_status({ branch: ctx.input.branch });
    const head = status.observations[0].pr.headSha;
    await ctx.kv.set("head", head);
    return { head };
  }`, { ...await discover(), kv: true });
  const latest = await publish(`export default async function(ctx) {
    return { previous: await ctx.kv.get("head") };
  }`, { kv: true });
  expect(latest.version).toBe(2);
  expect(latest.revision).not.toBe(pin.revision);

  const workflows = await reopen();
  const ref = { slug: "watch-branch", version: 1 };
  const graph: WorkflowGraph = {
    ...ref, id: ref.slug, inputs: {},
    setup: { branch: { type: "choice", label: "Branch", choices: ["release", "main"], default: "release" } },
    nodes: [
      { id: "read", type: "script", slug, pin, args: { branch: "$setup.branch" }, timeoutMs: 5000 },
      { id: "check", type: "match", path: "nodes.read.head", op: "eq", value: "abc", timeoutMs: 5000 },
    ],
    edges: [
      { from: "read", port: "ok", to: "check" },
      { from: "check", port: "true", exit: "verified" },
      { from: "check", port: "false", exit: "unexpected" },
    ],
    limits: { maxStepsPerRun: 2, maxIterations: 1 },
  };
  await call("workflow_upsert", { graph });
  const inspect = vi.spyOn(workflows["scripts"], "connectors").mockRejectedValueOnce(new Error("Read unavailable"));
  await expect(workflows.desktop({
    actor, operation: "workflow_setup", args: { ...ref, action: "patch", revision: 0, values: { branch: "main" } },
  })).resolves.toMatchObject({ revision: 1, connectorsUnavailable: true });
  inspect.mockRestore();
  await reopen();
  expect(await call("workflow_versions", { slug: ref.slug })).toEqual({ result: [1] });
  expect(await call("workflow_get", ref)).toMatchObject({ nodes: [{ slug, pin }, { id: "check" }] });
  expect(await call("workflow_setup", { ...ref, action: "read" })).toMatchObject({
    availability: { scriptPins: true }, revision: 1, effective: { branch: "main" },
  });
  const run = await call("workflow_trigger", { ...ref, setupRevision: 1 });
  expect(run.id).toEqual(expect.any(String));
  await vi.waitFor(async () => {
    expect(await call("workflow_runs", { runId: run.id })).toMatchObject({
      runs: [{ id: run.id, status: "succeeded", exit: "verified" }], steps: [{ port: "true" }, { port: "ok", script: { slug, ...pin } }],
    });
  }, { timeout: 4000 });
  expect(await call("script_runs", { slug })).toMatchObject({
    result: [{ version: 1, revision: pin.revision, sourceHash: pin.sourceHash, status: "succeeded" }],
  });
  expect(await call("script_run", { slug })).toMatchObject({
    version: 2, revision: latest.revision, status: "succeeded", result: { previous: "abc" },
  });
  expect(forge).toHaveBeenCalledOnce();
  expect(forge).toHaveBeenCalledWith(tool, { branch: "main" }, expect.objectContaining({ threadId: actor.threadId }));
});

it("rechecks discovered grants and durably quarantines only the revision calling an unknown operation", async () => {
  const grants = new Set(["script_sdk", "script_upsert", "script_run", tool]);
  const { call, discover, publish, reopen, forge } = fixture(grants);
  const capabilities = await discover();
  const pin = await publish(`export default async function(ctx) {
    try { return await ctx.tools.get_forge_status({ branch: ctx.input.branch }); }
    catch (error) { return { code: error.code }; }
  }`, capabilities);
  const run = (branch: unknown) => call("script_run", { slug, ...pin, input: { branch } });
  expect(await run(123)).toMatchObject({ status: "succeeded", result: { code: "VALIDATION_ERROR" } });
  grants.delete(tool);
  expect(await call("script_sdk", { tool })).toMatchObject({ available: false });
  expect(await run("main")).toMatchObject({ status: "succeeded", result: { code: "CAPABILITY_DENIED" } });
  grants.add(tool);

  const bad = await publish(`export default async function(ctx) {
    try { await ctx.tools.invented({}); } catch {}
    return ctx.tools.get_forge_status({});
  }`, { tools: ["invented", tool] });
  expect(await call("script_run", { slug })).toMatchObject({
    status: "failed", revision: bad.revision, toolCallCount: 1,
    error: "UNKNOWN_OPERATION: script revision quarantined",
  });
  await reopen();
  expect(await call("script_run", { slug })).toMatchObject({
    status: "failed", revision: bad.revision, toolCallCount: 0,
    error: "Script revision quarantined",
  });
  expect(forge).not.toHaveBeenCalled();
  expect(await run("main")).toMatchObject({ status: "succeeded", revision: pin.revision, result: { source: "cache" } });
  expect(forge).toHaveBeenCalledOnce();
});

it("keeps a desktop copy and an MCP-authored graph isolated across two projects with the same basename", async () => {
  const { call, publish, reopen, projects, forge } = fixture();
  const [a, b, excluded] = projects as [string, string, string];
  const pin = await publish(`export default async function(ctx) {
    const response = await ctx.tools.list_ci_runs({ branch: ctx.input.lane });
    const previous = await ctx.kv.get("sentinel");
    await ctx.kv.set("sentinel", ctx.input.lane);
    return { correct: !previous && response.observed === ctx.input.lane && ctx.input.project === ctx.input.expected };
  }`, { kv: true, tools: ["list_ci_runs"] });
  forge.mockImplementation(async (_name, args) => ({ observed: args.repository?.repo }));
  const desktop = await reopen();
  const copy = await desktop.desktop({ actor, operation: "workflow_copy", args: {
    slug: "pr-ci-failure", version: 1, newId: "custom-copy", newSlug: "custom-copy",
  } }) as WorkflowGraph;
  const rule = (scope: "except" | "only", project: string) => ({
    kind: "forge", enabled: true, scope, projects: [project], event: "ci-failure", input: {},
  });
  const ref = { slug: copy.slug, version: 1 };
  const first = { ...ref, revision: 0, action: "bind", binding: rule("except", excluded) };
  await desktop.desktop({ actor, operation: "workflow_setup", args: { ...first, action: "preview" } });
  await desktop.desktop({ actor, operation: "workflow_setup", args: first });
  function definition(name: string, version: number, expected: string): WorkflowGraph {
    return {
      id: name, slug: name, version, inputs: { project: "string", number: "number" },
      setup: { lane: { type: "string", label: "Build lane", required: true } },
      nodes: [
        { id: "inspect", type: "script", slug, pin, timeoutMs: 5000, args: {
          lane: "$setup.lane", project: "$input.project", expected,
        } },
        { id: "verify", type: "match", path: "nodes.inspect.correct", op: "eq", value: true, timeoutMs: 1000 },
      ],
      edges: [{ from: "inspect", port: "ok", to: "verify" },
        { from: "verify", port: "true", exit: "matched" }, { from: "verify", port: "false", exit: "crossed" }],
      limits: { maxIterations: 1, maxStepsPerRun: 2 },
    };
  }
  await call("workflow_upsert", { graph: definition(copy.slug, 2, a) });
  expect(desktop.matchForge("ci-failure", a)).toMatchObject(ref);
  await call("workflow_setup", { ...first, revision: 1, version: 2, values: { lane: "alpha" } });
  await call("workflow_upsert", { graph: definition("custom-second", 1, b) });
  await call("workflow_setup", {
    slug: "custom-second", version: 1, action: "bind", revision: 0, binding: rule("only", b), values: { lane: "beta" },
  });
  expect(await desktop.desktop({ actor, operation: "workflow_setup", args: { ...ref, version: 2, action: "read" } }))
    .toMatchObject({ effective: { lane: "alpha" }, revision: 2 });
  const workflows = await reopen();
  expect(workflows.matchForge("ci-failure", excluded)).toBeUndefined();
  for (const [project, repo, winner] of [[b, "beta", "custom-second"], [a, "alpha", copy.slug]] as const) {
    const event: ForgeDelivery = {
      context: {
        project, event: "ci-failure", owner: { backend: "claude", threadId: "owner" },
        repository: { provider: "github", host: "github.com", owner: "fixture", repo },
        prKey: "github.com/fixture/" + repo + "#1",
      },
      match: workflows.matchForge("ci-failure", project)!, canAdmit: async () => true,
      pr: { provider: "github.com", number: 1, org: "fixture", repo, headSha: "a".repeat(40),
        url: "https://github.com/fixture/" + repo + "/pull/1", state: "failing", checkState: "failing", lifecycleState: "open" },
    };
    expect(event.match.slug).toBe(winner);
    const run = await workflows.dispatchForge(event);
    await vi.waitFor(async () => expect(await call("workflow_runs", { runId: run!.id })).toMatchObject({
      runs: [{ status: "succeeded", exit: "matched", slug: winner, source: "forge" }],
    }), { timeout: 4000 });
    expect(await workflows.dispatchForge(event)).toEqual({ id: run!.id, duplicate: true });
    expect(forge).toHaveBeenLastCalledWith("list_ci_runs", { branch: repo, repository: event.context.repository },
      expect.objectContaining({ threadId: actor.threadId }));
  }
  expect(forge).toHaveBeenCalledTimes(2);
});

async function connectorFixture(pinned = true) {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const selected: string[] = [];
  const grants = new Set(["script_sdk", "script_upsert", "script_get", "script_run", "script_runs",
    "call_mcp_tool", "workflow_upsert", "workflow_trigger", "workflow_runs", "workflow_setup"]);
  const { probe, call, publish, reopen, tempDir } = fixture(grants, selected);
  const connectionId = await probe().connect();
  const target = "mcp__" + connectionId + "__read_probe";
  grants.add(target);
  const search = async () => {
    const found = await call("search_mcp_tools", { query: "read_probe", connectionId });
    expect(found).toMatchObject({ tools: [{ connectionId, toolName: "read_probe",
      scriptSchemaRevision: expect.stringMatching(/^script-v1:[a-f0-9]{64}$/) }], unavailable: [] });
    return (found.tools as { schemaRevision: string; scriptSchemaRevision: string }[])[0];
  };
  const initial = await search();
  expect(await call("script_sdk", { tool: "call_mcp_tool" })).toMatchObject({
    available: true, usage: expect.stringContaining("connectorGrants"),
  });
  const grant = { connectionId, toolName: "read_probe", schemaRevision: initial.scriptSchemaRevision };
  const capabilities = { tools: ["call_mcp_tool", target], connectorGrants: [grant] };
  const pin = await publish(`export default async function(ctx) {
    try {
      const result = await ctx.tools.call_mcp_tool({
        ...${JSON.stringify(grant)}, ...ctx.input.override, arguments: { project: "B" }
      });
      return { code: result.project };
    } catch (error) { return { code: error.code }; }
  }`, capabilities);
  expect(await call("script_get", { slug, ...pin })).toMatchObject({ manifest: { capabilities } });
  const ref = { slug: "read-probe", version: 1 };
  const graph: WorkflowGraph = {
    ...ref, id: ref.slug, inputs: { override: "object" },
    nodes: [
      { id: "read", type: "script", slug, ...(pinned ? { pin } : {}), args: { override: "$input.override" }, timeoutMs: 5000 },
      { id: "check", type: "match", path: "nodes.read.code", op: "eq", value: "B", timeoutMs: 5000 },
      { id: "denied", type: "match", path: "nodes.read.code", op: "eq", value: "CAPABILITY_DENIED", timeoutMs: 5000 },
    ],
    edges: [
      { from: "read", port: "ok", to: "check" },
      { from: "check", port: "true", exit: "verified" },
      { from: "check", port: "false", to: "denied" },
      { from: "denied", port: "true", exit: "refused" },
      { from: "denied", port: "false", exit: "unexpected" },
    ],
    limits: { maxStepsPerRun: 3, maxIterations: 1 },
  };
  await call("workflow_upsert", { graph });
  const args = { ...ref, action: "read" };
  const preview = await call("workflow_setup", args);
  const trigger = async (exit: "verified" | "refused", override = {}, viewer?: WorkflowService) => {
    const count = probe().calls().length;
    const request = { ...ref, input: { override } };
    const run = viewer ? await viewer.desktop({ actor, operation: "workflow_trigger", args: request }) as { id: string }
      : await call("workflow_trigger", request);
    await vi.waitFor(async () => {
      expect(await call("workflow_runs", { runId: run.id })).toMatchObject({
        runs: [{ id: run.id, status: "succeeded", exit }],
      });
    }, { timeout: 4000 });
    expect(probe().calls()).toHaveLength(count + Number(exit === "verified"));
    const history = await call("script_runs", { slug });
    expect((history.result as unknown[])[0]).toMatchObject({ status: "succeeded", revision: pin.revision });
  };
  return { probe, call, reopen, tempDir, selected, grants, target, connectionId, search, initial, grant, args, preview, trigger };
}

it("refuses an unpinned workflow even when the latest script declares the exact connector", async () => {
  const { trigger, preview } = await connectorFixture(false);
  expect(preview.connectors).toBeUndefined();
  await trigger("refused");
});

it("preserves a stdio pin through approval and new-thread preference changes", async () => {
  const { probe, connectionId, search, initial, trigger, reopen } = await connectorFixture();
  await probe().connections.setConnectionSelectForNewThreads(connectionId, true);
  expect((await search()).scriptSchemaRevision).toBe(initial.scriptSchemaRevision);
  await probe().connections.setConnectionToolApproval(connectionId, "prompt");
  await reopen();
  expect((await search()).scriptSchemaRevision).toBe(initial.scriptSchemaRevision);
  await trigger("verified");
  // Keep the same tool definition, but alter the local command's arguments.
  const { connections, stdio } = probe();
  await connections.updateConnection({ connectionId, stdio: { ...stdio, args: [...stdio.args, "second"] } });
  expect((await search()).scriptSchemaRevision).not.toBe(initial.scriptSchemaRevision);
  await trigger("refused");
});

it("includes grants from nested, repeated child versions and marks incomplete inspection", async () => {
  const { call, grant, selected, probe } = await connectorFixture();
  const child = (id: string, slug: string) => ({ id, type: "sub_workflow", slug, version: 1, timeoutMs: 5000,
    args: slug === "read-probe" ? { override: {} } : {} });
  const parent = async (slug: string, first: string, other = first) => call("workflow_upsert", { graph: {
    id: slug, slug, version: 1, inputs: {}, nodes: [child("one", first), child("two", other)],
    edges: [{ from: "one", port: "ok", to: "two" }, { from: "two", port: "ok", exit: "done" }],
    limits: { maxStepsPerRun: 12, maxIterations: 1 },
  } });
  await parent("middle", "read-probe");
  await parent("outer", "middle");
  const read = (slug: string) => call("workflow_setup", { slug, version: 1, action: "read" });
  const state = (name: string) => ({ connectors: [{ nodeIds: ["read-probe@1/read"], grants: [{ ...grant, state: name }] }] });
  expect(await read("outer")).toMatchObject(state("selected"));
  selected.pop();
  expect(await read("outer")).toMatchObject(state("not_selected"));
  await parent("partial", "middle", "absent");
  expect(await read("partial")).toMatchObject({ ...state("not_selected"), connectorsUnavailable: true });
  expect(probe().calls()).toEqual([]);
});

it("executes a pinned script through the stdio gateway across restart and counts zero downstream calls on denial", async () => {
  const { probe, call, reopen, tempDir, selected, grants, target, connectionId, search, initial, grant, args, preview, trigger } =
    await connectorFixture();
  expect(preview).toMatchObject({ connectors: [{ nodeIds: ["read"], grants: [{ ...grant, state: "selected" }] }] });
  await trigger("verified");
  const desktop = await reopen();
  const current = await search();
  expect(current.schemaRevision).not.toBe(initial.schemaRevision);
  expect(current.scriptSchemaRevision).toBe(initial.scriptSchemaRevision);
  await trigger("verified");
  expect(probe().calls()[1].pid).not.toBe(probe().calls()[0].pid);
  await trigger("refused", {}, desktop);
  grants.delete(target);
  expect(await call("workflow_setup", args)).toMatchObject({ connectors: [{ grants: [{ state: "role_denied" }] }] });
  await trigger("refused");
  grants.add(target);
  selected.pop();
  expect(await call("workflow_setup", args)).toMatchObject({ connectors: [{ grants: [{ state: "not_selected" }] }] });
  await trigger("refused");
  selected.push(connectionId);
  let nowOffset = 0;
  const realNow = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + nowOffset);
  try {
    writeFileSync(path.join(tempDir, "changed"), "");
    nowOffset += MCP_GATEWAY_CATALOG_TTL_MS + 1;
    expect((await search()).scriptSchemaRevision).not.toBe(initial.scriptSchemaRevision);
    await trigger("refused");
    unlinkSync(path.join(tempDir, "changed"));
    nowOffset += MCP_GATEWAY_CATALOG_TTL_MS + 1;
    for (const override of [{ toolName: "unlisted_probe" }, { connectionId: "other" }, { schemaRevision: current.schemaRevision }]) {
      await trigger("refused", override);
    }
    expect(probe().calls()).toHaveLength(2);
    await trigger("verified");
  } finally {
    clock.mockRestore();
  }
  expect(probe().calls().every(call => call.ok)).toBe(true);
  const { writes } = await measureSqliteWrites(async () => {
    expect(await call("workflow_setup", args)).toEqual(preview);
    expect(await desktop.desktop({ actor, operation: "workflow_setup", args })).toEqual(preview);
  });
  expectSqliteWriteBudget({ scenario: "workflow-connector-read", note: "Inspect pinned grants from MCP and desktop", writes });
});

it("keeps owner routing context on a selected QuickJS task and rejects mixed selectors before handoff", async () => {
  const { call, publish, handoff } = fixture();
  const tools = ["workflow_task_start"];
  const selection = { worker: { kind: "unassigned" },
    model: { kind: "group", members: [{ backend: "codex", model: "primary" }, { backend: "codex", model: "second" }] } };
  const source = `export default async function(ctx) {
    return ctx.tools.workflow_task_start({ ...ctx.input, task: "Review", waitForCompletion: false, timeoutMs: 60000 });
  }`;
  const pin = await publish(source, { tools });
  const run = (input: object) => call("script_run", { slug, ...pin, input });
  expect(await run({ stepId: "mixed", selection, model: "override" })).toMatchObject({ status: "failed" });
  expect(handoff).not.toHaveBeenCalled();
  expect(await run({ stepId: "selected", selection })).toMatchObject({ status: "succeeded", result: { status: "running" } });
  expect(handoff).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    args: { task: "Review", selection },
    scriptRouting: expect.objectContaining({
      context: expect.objectContaining({ callerKind: "script", stepKind: "handoff", backend: "codex" }),
      report: expect.any(Function),
    }),
  }));
});

it("discovers durable tools and delegates once across two QuickJS callers in one turn", async () => {
  const { call, publish, handoff, interrupt } = fixture();
  const tools = ["workflow_task_start", "workflow_task_get", "workflow_task_cancel"];
  const sdk = await call("script_sdk", { tools });
  for (const tool of tools) expect(sdk.definitions).toContain(tool);
  const source = `export default async function(ctx) {
    const child = await ctx.tools.workflow_task_start({
      stepId: "review", task: "Review PR 7", waitForCompletion: false, timeoutMs: 60000
    });
    return ctx.tools.workflow_task_get({ taskId: child.taskId });
  }`;
  const pin = await publish(source, { tools });
  const run = () => call("script_run", { slug, ...pin });
  const first = await run();
  expect(first).toMatchObject({ status: "succeeded", result: { status: "running",
    taskId: expect.any(String), turn: { threadId: "worker", turnId: "answer" } } });
  expect(await run()).toMatchObject({ result: first.result });
  expect(handoff).toHaveBeenCalledOnce();
  const { taskId } = first.result as { taskId: string };
  expect(await call("workflow_task_cancel", { taskId })).toMatchObject({ taskId, status: "cancelled" });
  expect(interrupt).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "worker", turnId: "answer" });
});

it("waits for the exact delegated turn by default and replays the recorded answer", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { call, observed, complete, handoff, reopen } = fixture();
  const args = { stepId: "review", task: "Check PR 7", timeoutMs: 60000 };
  let done = false;
  const { result: receipt, writes } = await measureSqliteWrites(async () => {
    const pending = call("workflow_task_start", args).finally(() => { done = true; });
    await observed.promise;
    expect(done).toBe(false);
    complete.resolve();
    return await pending;
  });
  expect(receipt).toMatchObject({ status: "completed", taskId: expect.any(String), output: { text: "reviewed" } });
  await reopen();
  expect(await call("workflow_task_start", args)).toEqual(receipt);
  expect(handoff).toHaveBeenCalledOnce();
  expectSqliteWriteBudget({ scenario: "workflow-handoff-completed", note: "Claim, admit and complete an awaited handoff", writes });
});

it("budgets standalone handoff, status, cancellation and replay through the owner", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { call, handoff, interrupt, reopen } = fixture();
  const args = { stepId: "check", task: "Review", waitForCompletion: false, timeoutMs: 60000 };
  const { result, writes } = await measureSqliteWrites(async () => {
    const { taskId } = await call("workflow_task_start", args);
    await call("workflow_task_cancel", { taskId });
    return { taskId };
  });
  await reopen();
  const replay = await measureSqliteWrites(async () => {
    expect(await call("workflow_task_start", args)).toMatchObject({ ...result, status: "cancelled" });
    expect(await call("workflow_task_get", result)).toMatchObject({ ...result, status: "cancelled" });
    expect(await call("workflow_task_cancel", result)).toMatchObject({ ...result, status: "cancelled" });
  });
  expect(handoff).toHaveBeenCalledOnce();
  expect(interrupt).toHaveBeenCalledOnce();
  expectSqliteWriteBudget({ scenario: "workflow-handoff-cancel", note: "Claim, admit and cancel one standalone handoff", writes });
  expectSqliteWriteBudget({ scenario: "workflow-handoff-replay", note: "Reattach, inspect and cancel a terminal task", writes: replay.writes });
});

it("reuses the exact handoff across argument reordering but rejects a different task", async () => {
  const { call, handoff } = fixture();
  const args = { stepId: "check", waitForCompletion: false, timeoutMs: 60000 };
  const first = await call("workflow_task_start", { ...args, task: "Review", title: "PR" });
  expect(await call("workflow_task_start", { ...args, title: "PR", task: "Review" })).toEqual(first);
  await expect(call("workflow_task_start", { ...args, task: "Cancel", title: "PR" })).rejects.toThrow();
  expect(handoff).toHaveBeenCalledOnce();
});

it("dispatches an exact no-capability message pin after reopen and denies a pin with a tool grant before execution", async () => {
  const { call, publish, reopen, forge, discover, current } = fixture();
  const safe = await publish("export default function(ctx) { return { ok: ctx.input.text === 'inspect fixture' }; }", {});
  const denied = await publish("export default async function(ctx) { return ctx.tools.get_forge_status({ branch: 'main' }); }",
    await discover());
  const listen = async () => {
    const owner = await reopen();
    owner.start({ available: () => true, inboundEnabled: () => true, changed: () => {} });
    return owner;
  };
  await listen();
  const event = { platform: "telegram", actorId: "operator", conversationId: "room" };
  for (const [name, pin] of [["safe", safe], ["denied", denied]] as const) {
    const ref = { slug: name, version: 1 };
    const graph: WorkflowGraph = {
      ...ref, id: name, inputs: { text: "string" }, limits: { maxIterations: 1, maxStepsPerRun: 2 },
      nodes: [
        { id: "read", type: "script", slug, pin, alias: "result", args: { text: "$input.text" }, timeoutMs: 5000 },
        { id: "check", type: "match", path: "aliases.result.ok", op: "eq", value: true, timeoutMs: 5000 },
      ],
      edges: [
        { from: "read", port: "ok", to: "check" },
        { from: "check", port: "true", exit: "verified" }, { from: "check", port: "false", exit: "unexpected" },
      ],
    };
    await call("workflow_upsert", { graph });
    await call("workflow_setup", { ...ref, action: "bind_events", revision: 0,
      triggers: [
        { ...event, kind: "inbound_message", input: {}, enabled: true },
        { kind: "event", eventName: "app.row.created", match: { appId: "A" }, enabled: true,
          input: {}, mapping: { text: "after.text" } },
        { kind: "event", eventName: "webhook", enabled: true, headers: { "X-Event": "triage" },
          input: {}, schema: { "issue.title": "string" }, mapping: { text: "issue.title" } },
      ] });
  }
  const owner = await listen();
  await owner.schedules.inbound({ ...event, text: "inspect fixture", id: "inbound" }, () => true);
  await vi.waitFor(async () => {
    expect(await call("workflow_runs", { slug: "safe" })).toMatchObject({ runs: [{ status: "succeeded", exit: "verified" }] });
    expect(await call("workflow_runs", { slug: "denied" })).toMatchObject({ runs: [{ status: "failed" }] });
  }, { timeout: 4000 });
  const send = (id: string) => owner.publishEvent(actor, "app.row.created", id, {
    appId: "A", model: "requests", id, after: { text: "inspect fixture" },
  });
  const check = (count: number) => vi.waitFor(() => {
    for (const name of ["safe", "denied"]) {
      const runs = current().store.runs(actor, undefined, name).runs.filter(run => run.source === "event");
      expect(runs).toHaveLength(count);
      for (const run of runs) {
        expect(run).toMatchObject(name === "safe" ? { status: "succeeded", exit: "verified" } : { status: "failed" });
      }
    }
  }, { timeout: 4000 });
  await send("live");
  await check(1);
  // Exit after admission but before the first step. Reopen the real
  // checkpoints and exercise the recovery engine's independent policy.
  const drive = vi.spyOn(WorkflowEngine.prototype, "drive").mockImplementation(async run => workflowSummary(run));
  try {
    await send("restart");
    expect(drive).toHaveBeenCalledTimes(2);
  } finally {
    drive.mockRestore();
  }
  const next = await reopen();
  const { store } = current();
  const recover = store.recover.bind(store);
  vi.spyOn(store, "recover").mockImplementationOnce((_, report) => recover(() => false, report));
  next.start({ available: () => true, changed: () => {} });
  await check(2);
  // A real signed delivery both wakes a filtered run and starts the two
  // subscribed rules. Neither a delivery replay nor its data grants tools.
  const listener = { slug: "watch-issue", version: 1 };
  await call("workflow_upsert", { graph: {
    ...listener, id: listener.slug, inputs: {}, limits: { maxIterations: 1, maxStepsPerRun: 1 },
    nodes: [{ id: "listen", type: "wait", when: "event", event: "webhook", filter: { "issue.number": 7 }, timeoutMs: 60000 }],
    edges: [{ from: "listen", port: "ok", exit: "confirmed" }],
  } });
  const { id } = await call("workflow_trigger", listener);
  const waiting = () => store.load(actor, String(id));
  await vi.waitFor(() => expect(waiting().status).toBe("waiting"));
  const pair = await next.desktop({ operation: "workflow_event_endpoint", actor, args: { action: "rotate" } }) as WorkflowEventEndpoint;
  const fire = (delivery: string, number: number, kind: string) => postWorkflowEvent(pair, delivery, {
    eventName: "webhook", headers: { "x-event": kind }, payload: { issue: { title: "inspect fixture", number } },
  });
  expect(await fire("miss", 8, "ignored")).toBe(202);
  expect(waiting().status).toBe("waiting");
  await check(2);
  expect(await Promise.all([fire("match", 7, "triage"), fire("match", 7, "triage")])).toEqual([202, 202]);
  await check(3);
  await vi.waitFor(() => expect(waiting()).toMatchObject({ status: "succeeded", exit: "confirmed", count: 1 }));
  expect(forge).not.toHaveBeenCalled();
});

it("runs the acceptance fixture with QuickJS and resumes the original version at elicitation", async () => {
  const { call, current, reopen, forge } = fixture();
  const file = fileURLToPath(new URL("../../../scripts/fixtures/workflow-review-loop.mjs", import.meta.url));
  function payload(operation: string, revision = "") {
    return JSON.parse(execFileSync(process.execPath, [file, operation, "review-loop", revision],
      { encoding: "utf8" })) as Record<string, unknown>;
  }
  const pin = await call("script_upsert", payload("script"));
  const definition = payload("graph", String(pin.revision));
  await call("workflow_validate", definition);
  // Validate the complete operator payload above. The paging test already
  // drives 100 equivalent predicates. Keep one here for the two QuickJS runs.
  const graph = definition.graph as WorkflowGraph;
  const keep = (id: string) => !id.startsWith("check-") || id === "check-99";
  graph.nodes = graph.nodes.filter(node => keep(node.id));
  graph.edges = graph.edges.filter(edge => keep(edge.from)).map(edge =>
    edge.to === "check-0" ? { ...edge, to: "check-99" } : edge);
  Object.assign(graph.nodes.find(node => node.id === "continue")!, { delayMs: 1 });
  await call("workflow_upsert", definition);
  const paused = Promise.withResolvers<void>();
  current().host.workflowApproval = async (_actor, _message, signal) => {
    paused.resolve();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  };
  const run = payload("run");
  const original = await call("workflow_trigger", run);
  await paused.promise;
  expect(await call("workflow_runs", { runId: original.id })).toMatchObject({ runs: [{ status: "approval", version: 1 }] });
  await call("workflow_patch_node", payload("patch", String(pin.revision)));
  const owner = await reopen();
  const { store } = current();
  // Both test owners share a PID. Model the previous owner's exit only.
  const recover = store.recover.bind(store);
  vi.spyOn(store, "recover").mockImplementationOnce((_, report) => recover(() => false, report));
  owner.start();
  await vi.waitFor(async () => {
    expect(await call("workflow_runs", { runId: original.id })).toMatchObject({
      runs: [{ status: "succeeded", version: 1, exit: "verified" }],
    });
  }, { timeout: 4000 });
  const forced = await call("workflow_trigger", run);
  await vi.waitFor(async () => {
    expect(await call("workflow_runs", { runId: forced.id })).toMatchObject({
      runs: [{ status: "failed", version: 2, error: "maxIterations" }],
    });
  }, { timeout: 4000 });
  expect(forge).not.toHaveBeenCalled();
});
