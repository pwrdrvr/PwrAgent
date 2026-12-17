import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { ScriptCapabilities } from "@pwragent/shared/scripts";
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
import { StateDb } from "../state/state-db";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { WorkflowService } from "../workflows/workflow-service";
import type { ForgeDelivery } from "../workflows/forge-delivery";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const actor = { backend: "codex" as const, threadId: "author", turnId: "turn" };
const slug = "inspect-branch";
const tool = "get_forge_status";

function fixture(grants?: Set<string>) {
  const { dbPath, tempDir } = createTempStateDb("workflow-script-");
  vi.stubEnv("PWRAGENT_HOME", tempDir);
  const projects = ["one", "two", "excluded"].map(name => path.join(tempDir, name, "repo"));
  const forge = vi.fn<ForgeReadHandler>(async () => ({
    source: "cache", observations: [{ pr: { headSha: "abc" } }],
  }));

  function open() {
    const db = StateDb.open(dbPath);
    const host = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs,
      resolveCallContext: () => actor,
      authorizeToolCall: params => host["authorizeAgentToolMcpCall"](params),
      discoverScriptTools: (context, entries) => host.discoverScriptTools(context, entries),
    });
    Object.assign(host, {
      agentToolMcpServer: server,
      isFactoryBuilderCall: () => false,
      isLiveDynamicToolCall: () => true,
      readCausalMessagingContext: async () => ({}),
      overlayStore: { getThreadOverlayState: async () => ({ agent: { name: "Author" } }) },
      resolveThreadFileAccessRoots: async () => [tempDir, ...projects],
      resolveAgentCallerExecutionMode: async () => "full-access",
      assignedAgents: grants && { store: { tools: () => [...grants] } },
    });
    const scripts = new ScriptService(host, new ScriptRegistry(
      new ScriptStore(db), new ScriptFileStore(tempDir, tempDir), [], compileScript,
    ));
    const store = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
    const workflows = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String, store, scripts);
    host.scriptHandler = scripts.handle;
    const catalogs: ResolvedAgentToolCatalog[] = resolveAgentToolCatalogs({
      scriptHandler: scripts.handle, scriptSdk: host["scriptSdk"], workflowHandler: workflows.handle, forgeReadHandler: forge,
    });
    const router = catalogs.find(c => c.id === "automation_inspection")!.router;
    async function call(name: string, args: Record<string, unknown>) {
      const response = await router.handleMcpToolCall({ ...actor, tool: name, args });
      expect(response.isError, name + " " + JSON.stringify(response.structuredContent)).toBeFalsy();
      return response.structuredContent!;
    }
    async function close() {
      workflows.stop();
      await server.close();
      db.close();
    }
    return { call, workflows, close };
  }

  let owner = open();
  onTestFinished(async () => {
    await owner.close();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  });
  return {
    forge, projects,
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
  await workflows.desktop({
    actor, operation: "workflow_setup", args: { ...ref, action: "patch", revision: 0, values: { branch: "main" } },
  });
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
      runs: [{ id: run.id, status: "succeeded", exit: "verified" }], steps: [{ port: "true" }, { port: "ok" }],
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
