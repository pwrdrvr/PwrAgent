import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { expect, it, vi } from "vitest";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { resolveConfigurableRoleTools } from "../assigned-agents/persona-directory";
import { handleFactoryPortfolio, portfolioAuthorized, type PortfolioPorts } from "../factory/factory-portfolio";
import { KnowledgeService } from "../knowledge/knowledge-service";
import { KnowledgeStore } from "../knowledge/knowledge-store";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createFactoryPortfolioStorage } from "../storage/factory-admission-storage";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { WorkflowService } from "../workflows/workflow-service";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { savingsWorker } from "./helpers/savings-worker";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("lets a live coordinator discover and inspect work over HTTP without widening a project worker's access", async () => {
  const { dbPath, tempDir } = createTempStateDb("factory-dreaming-mcp-");
  const db = StateDb.open(dbPath);
  const projectKey = "directory:" + tempDir;
  const project = { key: projectKey, path: tempDir, label: "Library", kind: "directory" as const, isGitRepository: true };
  const other = { ...project, key: "directory:/elsewhere", path: "/elsewhere", label: "App" };
  const actor = { backend: "codex" as const, threadId: "manager", turnId: "live" };
  const client = new Client({ name: "dreaming-fixture", version: "1" });
  const gateway = new Client({ name: "discovery-fixture", version: "1" });
  const overlay = new SqliteOverlayStore(db);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({}), overlayStore: overlay, isBootstrapMode: () => false,
  });
  const roles = new AssignedAgentStore(db, () => true);
  const scripts = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  const graph = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const projects = vi.fn(async () => [project, other]);
  const workflow = new WorkflowService(registry, async () => { throw new Error("unexpected observation"); },
    () => false, String, graph, new ScriptService(registry, scripts), projects);
  const groupStore = createFactoryPortfolioStorage(() => { throw new Error("unexpected dispatch"); }, db);
  const ports: PortfolioPorts = {
    store: groupStore, owner: () => "local", config: () => ({}), listProjects: projects,
    readiness: async () => ({ revision: "fixture" }), readCost: () => { throw new Error("unexpected charge"); },
    refinery: async () => ({ authorized: true, detail: "local", epoch: 1 }), now: () => 42,
    authorized: caller => portfolioAuthorized(registry, caller),
  };
  try {
    await savingsWorker(tempDir);
    registryModules(registry).turnState.registerTurn("codex:manager:live");
    const mode = vi.spyOn(registry, "resolveAgentCallerExecutionMode").mockResolvedValue("full-access");
    vi.spyOn(registry, "getThreadAgentMetadata").mockResolvedValue({ name: "Coordinator" } as never);
    vi.spyOn(registry, "getCachedNavigationThread").mockReturnValue({
      source: "codex", id: actor.threadId, title: "Build", titleSource: "explicit",
      linkedDirectories: [{ kind: "local", id: "library", label: "Library", path: tempDir }],
    });
    registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
    registry.setKnowledgeService(new KnowledgeService(new KnowledgeStore(tempDir)));
    registry.workflowHandler = workflow.handle;
    registry.setPwrAgentFactoryHandler(request => {
      if (request.operation !== "read_factory_portfolio" && request.operation !== "manage_factory_portfolio") {
        throw new Error("unexpected operation");
      }
      return handleFactoryPortfolio(ports, request);
    });
    const { server } = await registry["agentToolMcpServer"]!.registerClient(actor);
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
    }));
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args, _meta: { threadId: actor.threadId } });
    const listed = (await client.listTools()).tools;
    // The Codex client lists the functions directly. Managed ACP HTTP
    // exposes deferred functions via ranked tool_search.
    const acp = { backend: "acp:antigravity" as const, threadId: "reader", turnId: "search" };
    registryModules(registry).turnState.registerTurn("acp:antigravity:reader:search");
    const registration = await registry["agentToolMcpServer"]!.registerClient(acp);
    await gateway.connect(new StreamableHTTPClientTransport(new URL(registration.server.url), {
      requestInit: { headers: Object.fromEntries(registration.server.headers.map(({ name, value }) => [name, value])) },
    }));
    for (const [query, name] of [
      ["find repeating failures costly tool calls and retries", "dreaming_preview"],
      ["Dreaming show recurring work", "dreaming_preview"],
      ["run dreaming now", "workflow_trigger"],
      ["find shared project notes with vector search", "knowledge_recall"],
      ["remember a lesson for this project", "knowledge_note"],
      ["preview cross repository dependencies", "read_factory_portfolio"],
    ] as const) {
      const result = await gateway.callTool({ name: "tool_search", arguments: { query, limit: 1 } });
      const matches = result.structuredContent as { tools?: { name: string }[] } | undefined;
      expect.soft(matches?.tools?.[0]?.name, query).toBe(name);
    }
    for (const name of ["knowledge_recall", "dreaming_preview", "read_factory_portfolio"]) {
      expect.soft(listed.find(t => t.name === name)?.annotations?.readOnlyHint, name).toBe(true);
    }
    const uri = "skill://factory-project-setup/SKILL.md";
    const skill = (await client.readResource({ uri })).contents[0];
    for (const name of ["dreaming_preview", "knowledge_recall", "read_factory_portfolio", "FACTORY_UX_DESIGN"]) {
      expect.soft(skill, name).toMatchObject({ text: expect.stringContaining(name) });
    }
    const group = { name: "toolchain", members: [{ projectKey }, { projectKey: other.key }], expectedRevision: 0,
      action: "save", defaults: { coordinate: true, dreaming: false } };
    expect(await call("manage_factory_portfolio", group)).toMatchObject({ isError: true });
    expect(await call("read_factory_portfolio", { action: "list" })).toMatchObject({ structuredContent: { canManage: false } });
    const groupTools = ["configure_factory_project_workflow", "read_factory_portfolio", "manage_factory_portfolio"];
    const profile = roles.upsert({
      slug: "conductor", name: "Conductor", description: "", mode: "isolated", scope: "profile",
      defaultBackend: acp.backend, defaultModel: "fixture", defaultReasoningEffort: "high", toolAllowlist: groupTools,
    });
    roles.restrict(acp, groupTools);
    roles.start({ child: acp, parent: actor, roleId: profile.id,
      agentMode: profile.mode, title: profile.name, status: "running", startedAt: 1 });
    const invoke = (toolName: string, args: object) =>
      gateway.callTool({ name: "call_pwragent_tool", arguments: { toolName, arguments: args } });
    const search = async (query: string) => {
      const result = await gateway.callTool({ name: "tool_search", arguments: { query } });
      expect(result.isError).toBeFalsy();
      return (result.structuredContent as { tools: { name: string }[] }).tools.map(t => t.name);
    };
    expect(await search("read_factory_portfolio")).toContain("read_factory_portfolio");
    expect(await search("knowledge_recall")).not.toContain("knowledge_recall");
    expect(await invoke("knowledge_recall", { query: "signing" })).toMatchObject({ isError: true });
    expect(await invoke("call_pwragent_tool", { toolName: "knowledge_recall", arguments: {} })).toMatchObject({ isError: true });
    expect(await invoke("manage_factory_portfolio", group)).toMatchObject({
      structuredContent: { group: { name: group.name, revision: 1 }, canManage: true },
    });
    const status = { action: "status", name: group.name };
    expect(await invoke("read_factory_portfolio", status)).toMatchObject({
      structuredContent: { group: { members: group.members }, canManage: true },
    });
    roles.changeRole({ ...profile, toolAllowlist: groupTools.slice(1) }, profile);
    expect(await search("configure_factory_project_workflow")).not.toContain("configure_factory_project_workflow");
    expect(await invoke("configure_factory_project_workflow", {})).toMatchObject({ isError: true });
    expect(await invoke("manage_factory_portfolio", { ...group, expectedRevision: 1 })).toMatchObject({ isError: true });
    expect(await invoke("read_factory_portfolio", status)).toMatchObject({
      structuredContent: { group: { revision: 1 }, canManage: false },
    });
    const text = "Set up a staged runtime before signing.";
    expect(await call("knowledge_note", { action: "save", scope: "project", text })).toMatchObject({
      structuredContent: { status: "saved" },
    });
    expect(await call("knowledge_recall", { query: "signing" })).toMatchObject({ structuredContent: { hits: [{ text }] } });
    const scoped = await call("dreaming_preview", { projectKey });
    expect.soft(scoped).toMatchObject({ structuredContent: { projectKey, estimatedUsd: 0, proposals: [], sampled: expect.any(Boolean) } });
    expect(JSON.stringify(scoped)).not.toContain(text);
    expect(graph.savings().dreamingStatus().scans).toEqual([]);
    mode.mockResolvedValue("default");
    expect(await call("dreaming_preview", { projectKey })).toMatchObject({ isError: true });
    mode.mockResolvedValue("full-access");
    const tools = ["dreaming_preview"];
    expect.soft(resolveConfigurableRoleTools(new Set(tools)).map(t => t.name)).toEqual(tools);
    const role = roles.upsert({
      slug: "observer", name: "Observer", description: "", mode: "isolated", scope: "project", projectKey,
      defaultBackend: "codex", defaultModel: "fixture", defaultReasoningEffort: "high", toolAllowlist: tools,
    });
    roles.restrict(actor, tools);
    roles.start({ child: actor, parent: { ...actor, threadId: "parent" }, roleId: role.id,
      agentMode: role.mode, title: role.name, status: "running", startedAt: 1 });
    expect.soft((await call("dreaming_preview", { projectKey })).isError).toBeFalsy();
    projects.mockClear();
    for (const outOfScope of [{}, { projectKey: other.key }, { targetProjectKey: projectKey }]) {
      expect.soft((await call("dreaming_preview", outOfScope)).isError).toBe(true);
    }
    expect.soft(projects).not.toHaveBeenCalled();
    expect(await call("workflow_trigger", { slug: "dreaming", input: { projectKey } })).toMatchObject({ isError: true });
    projects.mockImplementationOnce(async () => {
      roles.changeRole({ ...role, toolAllowlist: [] }, role);
      return [project, other];
    });
    expect.soft((await call("dreaming_preview", { projectKey })).isError).toBe(true);
    expect(await call("dreaming_preview", { projectKey })).toMatchObject({ isError: true });
    expect(graph.savings().dreamingStatus().last).toBeUndefined();
  } finally {
    workflow.stop();
    await gateway.close();
    await client.close();
    vi.restoreAllMocks();
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
