import { DEFAULT_FORGE_AGENT_TOOL_POLICY } from "@pwragent/shared/contracts/forge-agent-tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { buildTerminalOutputToolDefinitions } from "../pwragent-terminal-output-tools";
import { TerminalOutputReader } from "../../terminal/terminal-output-reader";
import { TerminalReplay } from "../../terminal/terminal-replay";
import {
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildAgentToolStdioServer } from "../agent-tool-mcp-stdio";
import { ACP_MCP_TOOL_DISCOVERY_INSTRUCTIONS, CALL_PWRAGENT_TOOL } from "../antigravity-mcp-catalog";
import { buildMcpGatewayToolDefinitions } from "../pwragent-mcp-gateway-tools";
import { McpGatewayToolService, type McpGatewayToolServiceOptions } from "../../mcp-connections/mcp-gateway-tool-service";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { CallToolResultSchema, ErrorCode, ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  AgentToolRouter,
  PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION,
} from "../agent-tool-router";
import {
  AgentToolMcpServer,
  buildPwrAgentMcpInstructions,
  type AgentToolMcpClientContext,
  type AgentToolMcpRegistration,
} from "../agent-tool-mcp-server";
import { agentToolSuccess, type AgentToolDefinition } from "../agent-tool-definition";
import { CAPABILITY_PROMPT_TOOLS } from "../pwragent-capability-orientation";
import { resolveAgentToolCatalogs, resolveParentMcpLookup, type ResolvedAgentToolCatalog } from "../agent-tool-catalog-registry";
import { buildPwrAgentMessagingPdfToolRouter } from "../pwragent-messaging-agent-tools";
import { buildPwrAgentToolGuideDefinition, PWRAGENT_TOOL_GUIDE } from "../pwragent-tool-guide";
import { buildPwrAgentSkillListing, PWRAGENT_NATIVE_SKILLS_LINE, PWRAGENT_SKILLS_EXTENSION } from "../pwragent-workflow-skills";
import { searchPwrAgentTools } from "../pwragent-tool-search";
import { createStarMapAgentToolsHandler } from "../../star-map/star-map-agent-tools-service";
import { TestTokenMiserStore } from "../../__tests__/token-miser-test-store";
import { TokenMiserFocusedSummaries } from "../../token-miser/token-miser-focused";
import { ForgeCiClient } from "../../pr-status/forge-ci-client";
import { ForgeReadService } from "../../pr-status/forge-read-service";
import type { ForgeRepository } from "../../pr-status/forge-tool-contract";
import { formatOpenCodeCiRunText } from "../opencode-ci-run-text";

describe("AgentToolMcpServer", () => {
  const openServers: AgentToolMcpServer[] = [];

  afterEach(async () => {
    await Promise.all(openServers.splice(0).map(async (server) => server.close()));
  });

  it("delivers a readable OpenCode CI run page with every job and a usable continuation", async () => {
    // OpenCode 1.19.6 joins MCP text blocks and limits the result to 50 KiB and 2,000 lines.
    const maxBytes = 50 * 1024;
    const repository: ForgeRepository = { provider: "github", host: "github.com", owner: "fixture", repo: "project" };
    const runId = 42;
    const runUrl = `https://github.com/fixture/project/actions/runs/${runId}`;
    const failedJobId = 199;
    const failedJobUrl = `https://github.com/fixture/project/actions/jobs/${failedJobId}`;
    const run = { id: runId, name: "Desktop CI", status: "completed", conclusion: "failure", html_url: runUrl, head_sha: "a".repeat(40) };
    const jobs = Array.from({ length: 101 }, (_, index) => {
      const id = 100 + index;
      const conclusion = id === failedJobId ? "failure" : "success";
      return {
        id, name: `Desktop tests ${index}`, run_id: runId, status: "completed", conclusion,
        steps: Array.from({ length: 12 }, (_, step) => ({
          number: step + 1, name: step === 0 ? "Run test shard" : `Collect CI metadata ${step}`,
          status: "completed", conclusion: step === 0 ? conclusion : "success",
        })),
      };
    });
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/repos/fixture/project/actions/runs/${runId}`) return Response.json(run);
      if (url.pathname === `/repos/fixture/project/actions/runs/${runId}/jobs`) {
        const perPage = Number(url.searchParams.get("per_page"));
        const start = (Number(url.searchParams.get("page")) - 1) * perPage;
        return Response.json({ jobs: jobs.slice(start, start + perPage) });
      }
      if (url.pathname === `/repos/fixture/project/actions/jobs/${failedJobId}`) return Response.json(jobs[99]);
      if (url.pathname === `/repos/fixture/project/actions/jobs/${failedJobId}/logs`) return new Response("ERROR fixture test shard failed");
      throw new Error(`Unexpected fixture request: ${url.pathname}`);
    });
    const ci = new ForgeCiClient({ fetch: fetcher, githubToken: async () => "fixture-token", gitlab: { readApi: vi.fn() }, enabled: () => true, takeToken: () => true });
    const service = new ForgeReadService({ ci, enabled: () => true, refresh: vi.fn() });
    const prAutomation = {
      backgroundPollingEnabled: true,
      autoFixAllowed: true,
      autoFixEnabled: true,
      autoFixActive: false,
      guidance: "An older eligible thread owns monitoring for this PR. Do not duplicate monitoring.",
    };
    const catalogs = resolveAgentToolCatalogs({
      forgeReadHandler: async (operation, args, context) => {
        const result = await service.execute(operation, args, {
          remotes: [repository], attached: [], observations: [],
        }) as Record<string, unknown>;
        return { ...result, backend: args.backend ?? context.backend, threadId: args.threadId ?? context.threadId, prAutomation };
      },
    });
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs,
      resolveCallContext: ({ backend }) => ({ backend, threadId: "thread", turnId: "turn" }),
    });
    openServers.push(server);
    const openCode = await connectClient(await server.registerClient({ backend: "acp:opencode", threadId: "thread" }));
    const fullClient = await connectClient(await server.registerClient({ backend: "claude", threadId: "thread" }));
    const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) => CallToolResultSchema.parse(result).content
      .flatMap((item) => item.type === "text" ? [item.text] : []).join("\n");
    const callOpenCode = (toolName: string, args: Record<string, unknown>) => openCode.callTool({
      name: CALL_PWRAGENT_TOOL, arguments: { toolName, arguments: args },
    });
    const target = { backend: "codex", threadId: "fixture-ci-thread" };
    const args = { ...target, runId, perPage: 100 };
    try {
      const full = await fullClient.callTool({ name: "get_ci_run", arguments: args });
      const fullText = textOf(full);
      expect(Buffer.byteLength(fullText)).toBeGreaterThan(maxBytes);
      expect(JSON.parse(fullText)).toEqual(full.structuredContent);
      expect(full.structuredContent).toMatchObject({ jobs: expect.arrayContaining([
        expect.objectContaining({ id: failedJobId, steps: expect.arrayContaining([expect.objectContaining({ number: 12 })]) }),
      ]), nextPage: 2 });

      const readPage = async (pageArgs: typeof args & { page?: number }) => {
        const result = await callOpenCode("get_ci_run", pageArgs);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toMatchObject({
          jobs: expect.arrayContaining([expect.objectContaining({ steps: expect.arrayContaining([
            expect.objectContaining({ number: 12 }),
          ]) })]),
          perPage: 100,
        });
        const text = textOf(result);
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(maxBytes);
        expect(text.split("\n").length).toBeLessThanOrEqual(2_000);
        return JSON.parse(text);
      };
      const first = await readPage(args);
      expect(first).toMatchObject({
        ...target, prAutomation,
        run: { id: runId, name: run.name, status: run.status, conclusion: run.conclusion, url: runUrl, headSha: run.head_sha },
        page: 1, perPage: 100, nextPage: 2,
        failedJobs: [{ id: failedJobId, url: failedJobUrl, failedSteps: [{ name: "Run test shard" }] }],
      });
      const next = await readPage({ ...target, runId: first.run.id, page: first.nextPage, perPage: first.perPage });
      expect(next).toMatchObject({ page: 2, nextPage: null, failedJobs: [] });
      expect([...first.jobs, ...next.jobs].map((job) => job.id)).toEqual(jobs.map((job) => job.id));

      const log = await callOpenCode("read_ci_job_log", { ...target, jobId: first.failedJobs[0].id });
      expect(JSON.parse(textOf(log))).toMatchObject({ log: { sourceUrl: failedJobUrl, text: "ERROR fixture test shard failed" } });
    } finally {
      await Promise.all([openCode.close(), fullClient.close()]);
    }
  });

  it("preserves every GitLab failure's allowFailure flag on a bounded federated page", () => {
    const fixtureText = "失敗\n\"".repeat(200);
    const jobs = Array.from({ length: 100 }, (_, id) => ({
      id: id + 1,
      name: fixtureText,
      url: `https://gitlab.example.test/fixture/project/-/jobs/${id + 1}`,
      status: "failed",
      allowFailure: id % 2 === 0,
      failureReason: fixtureText,
      failedSteps: [],
    }));
    const page = {
      ownerInstanceId: "fixture-owner",
      result: {
        run: { id: 42, name: fixtureText, status: "failed" }, jobs, failedJobs: jobs, page: 1, perPage: 100, nextPage: 2,
        backend: "codex", threadId: "fixture-remote-thread",
        prAutomation: {
          backgroundPollingEnabled: true, autoFixAllowed: true, autoFixEnabled: true, autoFixActive: true,
          guidance: "The inspected thread owns monitoring. " + fixtureText.repeat(10),
        },
      },
    };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeGreaterThan(50 * 1024);
    const text = formatOpenCodeCiRunText(page);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(50 * 1024);
    const summary = JSON.parse(text) as {
      result: { jobs: typeof jobs; failedJobs: typeof jobs; detail: string; prAutomation: typeof page.result.prAutomation };
    };
    expect(summary).toMatchObject({
      ownerInstanceId: "fixture-owner",
      result: { run: { id: 42, status: "failed" }, nextPage: 2, perPage: 100 },
    });
    expect(summary.result.jobs.map((job) => job.id)).toEqual(jobs.map((job) => job.id));
    expect(summary.result.jobs.map((job) => job.url)).toEqual(jobs.map((job) => job.url));
    expect(summary.result.failedJobs.map((job) => job.id)).toEqual(jobs.map((job) => job.id));
    for (const list of [summary.result.jobs, summary.result.failedJobs]) {
      expect(list.map((job) => job.allowFailure)).toEqual(jobs.map((job) => job.allowFailure));
    }
    expect(summary.result.failedJobs.filter((job) => job.failureReason?.startsWith("失敗"))).toHaveLength(jobs.length);
    expect(summary.result).toMatchObject({
      backend: "codex", threadId: "fixture-remote-thread",
      prAutomation: { autoFixActive: true, guidance: expect.stringMatching(/^The inspected thread owns monitoring.*…$/s) },
    });
    expect(summary.result.detail).toContain("use get_thread_status");
    expect(summary.result.detail).toContain("pass ownerInstanceId as instanceId");
  });

  it("preserves a failed step for every job on a dense GitHub matrix page", () => {
    const jobs = Array.from({ length: 100 }, (_, index) => ({
      id: 100 + index,
      name: `Desktop test matrix / shard ${index} (${"x64 Linux release ".repeat(8)})`,
      url: `https://github.example.test/${"fixture-organization".repeat(3)}/${"fixture-project".repeat(3)}/actions/jobs/${100 + index}`,
      status: "completed",
      conclusion: "failure",
      failedSteps: [{ number: 2, name: `Run test shard ${index}`, conclusion: "failure" }],
      steps: [{ number: 3, name: "Collect artifacts", conclusion: "success" }],
    }));
    const page = { run: { id: 42 }, page: 1, perPage: 100, nextPage: 2, jobs, failedJobs: jobs };
    expect(Buffer.byteLength(JSON.stringify(page))).toBeGreaterThan(50 * 1024);
    const text = formatOpenCodeCiRunText(page);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(48 * 1024);
    const summary = JSON.parse(text) as { jobs: typeof jobs; failedJobs: typeof jobs };
    expect(summary.jobs.map(({ id, url }) => ({ id, url }))).toEqual(jobs.map(({ id, url }) => ({ id, url })));
    expect(summary.failedJobs.map(({ id, failedSteps }) => ({ id, failedSteps })))
      .toEqual(jobs.map(({ id, failedSteps }) => ({ id, failedSteps })));
  });

  it("keeps orientation in sync with changes to forge visibility", () => {
    const defaults = DEFAULT_FORGE_AGENT_TOOL_POLICY;
    for (const forgeToolPolicy of [
      { ...defaults, enabled: false },
      { ...defaults, access: { ...defaults.access, read: "off" as const } },
      { ...defaults, access: { ...defaults.access, pull_requests: "off" as const } },
      defaults,
    ]) {
      const full = resolveAgentToolCatalogs({ forgeToolPolicy });
      const expected = full.find(({ id }) => id === "forge")!.router.buildMcpTools(CAPABILITY_PROMPT_TOOLS);
      const narrow = resolveParentMcpLookup("orientation", undefined, forgeToolPolicy);
      expect(narrow.find(({ id }) => id === "forge")?.router.buildMcpTools(CAPABILITY_PROMPT_TOOLS) ?? []).toEqual(expected);
    }
  });

  it.each([true, false])("matches the full parent catalog for narrow lookups (outline=%s)", enabled => {
    const fileOutlineTool: AgentToolDefinition | undefined = enabled ? {
      namespace: "pwragent", name: "file_outline", description: "outline",
      inputSchema: { type: "object" }, dispatch: async () => agentToolSuccess({}),
    } : undefined;
    const full = resolveAgentToolCatalogs({ fileOutlineTool }, { taskMonitorRole: "parent" });
    for (const scope of ["orientation", "file_outline"] as const) {
      const names = scope === "orientation" ? CAPABILITY_PROMPT_TOOLS : new Set(["file_outline"]);
      const expected = full.flatMap(({ id, router }) => router.buildMcpTools()
        .filter(tool => names.has(tool.name)).map(tool => ({ id, tool })));
      const actual = resolveParentMcpLookup(scope, fileOutlineTool)
        .flatMap(({ id, router }) => router.buildMcpTools(names).map(tool => ({ id, tool })));
      expect(actual).toHaveLength(expected.length);
      expect(actual).toEqual(expect.arrayContaining(expected));
    }
  });

  it.each(["claude", "acp:antigravity"] as const)("bounds outline work for %s across permission changes", async (backend) => {
    let unrelatedReads = 0;
    let unrelatedChecks = 0;
    let allowed = true;
    const fixture = (name: string): AgentToolDefinition => ({
      namespace: "pwragent",
      get name() {
        if (name !== "file_outline") unrelatedReads++;
        return name;
      },
      description: "test", inputSchema: { type: "object" },
      dispatch: async () => agentToolSuccess({}),
    });
    const router = new AgentToolRouter([fixture("other"), fixture("file_outline")]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "thread_inspection", router }],
      resolveCallContext: () => ({ backend, threadId: "thread", turnId: "turn" }),
      isToolAdvertised: name => {
        if (name === "other") unrelatedChecks++;
        return name !== "file_outline" || allowed;
      },
      authorizeToolCall: () => allowed ? undefined : "denied",
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend, threadId: "thread" });
    const client = await connectClient(registration);
    try {
      unrelatedChecks = 0;
      await client.listTools();
      expect(unrelatedChecks).toBe(1);
      await registration.readCapabilityOrientation?.();
      unrelatedReads = 0;
      for (const grant of [true, false, true]) {
        allowed = grant;
        expect((await registration.readCapabilityOrientation?.())?.includes("file_outline") ?? false).toBe(grant);
        const response = await client.callTool({ name: "file_outline", arguments: {} });
        expect(response.isError === true).toBe(!grant);
      }
      expect(unrelatedReads).toBe(0);
      expect(unrelatedChecks).toBe(1);
    } finally {
      await client.close();
    }
  });

  it.each([
    ["claude", "native"],
    ["acp:opencode", "native"],
    ["acp:grok", "listed"],
    ["acp:antigravity", "listed"],
  ] as const)("indexes the bundled skills for %s as %s", async (backend, delivery) => {
    const tool = (name: string): AgentToolDefinition => ({
      namespace: "pwragent", name, description: "test", inputSchema: { type: "object" },
      dispatch: async () => agentToolSuccess({}),
    });
    const root = "/fixture/pwragent/skills/bundled";
    const resolveBundledSkillRoot = vi.fn(async () => root);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "thread_orchestration", router: new AgentToolRouter([tool("handoff_task"), tool("read_tool_guide")]) }],
      resolveCallContext: () => ({ backend, threadId: "thread", turnId: "turn" }),
      resolveBundledSkillRoot,
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend, threadId: "thread" });
    const orientation = await registration.readCapabilityOrientation?.();
    expect(orientation?.includes(PWRAGENT_NATIVE_SKILLS_LINE)).toBe(delivery === "native");
    expect(orientation?.includes(buildPwrAgentSkillListing(root))).toBe(delivery === "listed");
    expect(resolveBundledSkillRoot).toHaveBeenCalledTimes(delivery === "listed" ? 1 : 0);
  });

  it("credits a catalog listing only to the registration that received it", async () => {
    const listingEntered = Promise.withResolvers<void>();
    const releaseListing = Promise.withResolvers<void>();
    let visitsUntilBlocked = 0;
    const router = new AgentToolRouter([{ namespace: "pwragent", name: "create_monitor_delegation",
      description: "Fixture", inputSchema: { type: "object" }, dispatch: async () => agentToolSuccess({}) }]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "thread_orchestration", router }],
      resolveCallContext: () => undefined,
      isToolAdvertised: async (name) => {
        if (name === "create_monitor_delegation" && --visitsUntilBlocked === 0) {
          listingEntered.resolve();
          await releaseListing.promise;
        }
        return true;
      },
    });
    openServers.push(server);
    const context = { backend: "acp:grok", threadId: "thread", observeJobMonitorCatalog: true } as const;
    const original = await server.registerClient(context);
    const oldClient = await connectClient(original);
    visitsUntilBlocked = 1;
    const oldListing = oldClient.listTools();
    let replacementClient: Client | undefined;
    try {
      await listingEntered.promise;
      const replacement = await server.registerClient(context);
      releaseListing.resolve();
      await oldListing;
      expect(replacement.readListedJobMonitorCreation?.()).toBeUndefined();
      replacementClient = await connectClient(replacement);
      await replacementClient.listTools();
      expect(replacement.readListedJobMonitorCreation?.()).toBe(true);
    } finally {
      releaseListing.resolve();
      await Promise.all([oldClient.close(), replacementClient?.close()]);
    }
  });

  it.each(["codex", "claude", "acp:grok"] as const)("rechecks asynchronous lifecycle discovery and direct calls for %s", async (backend) => {
    let allowed = false;
    const denial = "App management requires messaging RBAC enforcement.";
    const dispatch = vi.fn(async () => agentToolSuccess({ status: "ok" }));
    const router = new AgentToolRouter([{ namespace: "pwragent", name: "manage_pwragent",
      description: "Manage the local instance.", inputSchema: { type: "object" }, dispatch }]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "app_management", router }],
      resolveCallContext: () => ({ backend, threadId: "agent", turnId: "turn" }),
      isToolAdvertised: async () => allowed,
      authorizeToolCall: async () => allowed ? undefined : denial,
    });
    openServers.push(server);
    const client = await connectClient(await server.registerClient({ backend, threadId: "agent" }));
    try {
      // Model: visibility and execution follow the current grant, never the initial catalog.
      for (const grant of [false, true, false]) {
        allowed = grant;
        expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(grant ? ["manage_pwragent"] : []);
        const result = await client.callTool({ name: "manage_pwragent", arguments: { action: "status" } });
        expect(result.isError === true).toBe(!grant);
        if (!grant) {
          expect(result.structuredContent).toEqual({ code: "forbidden", message: denial });
        }
      }
      expect(dispatch).toHaveBeenCalledOnce();
    } finally { await client.close(); }
  });

  it("lists and dispatches only the catalog permitted for the bound worker", async () => {
    const mutation = vi.fn(async () => agentToolSuccess({ changed: true }));
    const parent = new AgentToolRouter([{ namespace: "pwragent", name: "reset_fixture", description: "Reset", inputSchema: { type: "object" }, dispatch: mutation }]);
    const worker = new AgentToolRouter([{ namespace: "pwragent", name: "inspect_fixture", description: "Inspect", inputSchema: { type: "object" }, dispatch: async () => agentToolSuccess({ status: "done" }) }]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: (context) => [{ id: "mcp_connections", router: context.threadId === "worker" ? worker : parent }],
      resolveCallContext: (context) => context.threadId ? { ...context, threadId: context.threadId, turnId: "turn" } : undefined,
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend: "claude", threadId: "worker" });
    const client = await connectClient(registration);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(["inspect_fixture"]);
      expect((await client.callTool({ name: "reset_fixture", arguments: {} })).isError).toBe(true);
      expect(mutation).not.toHaveBeenCalled();
      expect((await client.callTool({ name: "inspect_fixture", arguments: {} })).isError).not.toBe(true);
    } finally {
      await client.close();
    }
  });

  it("discovers setup through scoped ACP search and checks the caller again on dispatch", async () => {
    const actor = { backend: "acp:qwen", threadId: "ordinary", turnId: "turn" } as const;
    const projectKey = "directory:/repo";
    const discover = vi.fn(async () => ({
      agent: null,
      plan: { projectKey, instanceId: "fixture", revision: "1", head: "abc", changes: [], requiredGrants: [], prerequisites: [] },
    }));
    const request = vi.fn();
    const setupProposals = {
      requester: { discover, request, status: vi.fn() },
      readThread: () => ({ linkedDirectories: [{ path: "/repo", id: "repo", label: "repo", kind: "local" as const }] }),
    };
    const server = new AgentToolMcpServer({
      resolveCatalogs: (_, scope) => scope
        ? resolveParentMcpLookup(scope, undefined, undefined, setupProposals)
        : resolveAgentToolCatalogs({ setupProposals }),
      resolveCallContext: () => actor,
      authorizeToolCall: ({ tool }) => tool === "setup_request" ? "Tool outside assigned role" : null,
    });
    openServers.push(server);
    const registration = await server.registerClient({ ...actor, stdioFallback: true });
    const client = await connectClient(registration);
    try {
      expect(await registration.readCapabilityOrientation?.()).toContain("setup_discover");
      const invoke = (toolName: string, args = {}) => client.callTool({
        name: "call_pwragent_tool", arguments: { toolName, arguments: args },
      });
      for (const name of ["setup_discover", "setup_request", "setup_status"]) {
        const result = await client.callTool({ name: "tool_search", arguments: { query: name, limit: 1 } });
        expect(result.structuredContent).toMatchObject({ tools: [expect.objectContaining({ name })] });
      }
      expect((await invoke("setup_discover")).structuredContent).toMatchObject({ agent: null, plan: { projectKey } });
      expect(discover.mock.calls).toEqual([[actor, projectKey]]);
      expect((await invoke("setup_request", { projectKey })).isError).toBe(true);
      expect((await invoke("setup_approve")).isError).toBe(true);
      expect(request).not.toHaveBeenCalled();
    } finally { await client.close(); }
  });

  it("lets an ACP stdio client read its own review details while refusing review mutations", async () => {
    const dispatch = vi.fn<AgentToolDefinition["dispatch"]>(() => agentToolSuccess({
      reviews: [{ items: [{ title: "Use the selected folder", body: "The parent folder resolves a different README." }] }],
    }));
    const tool = (name: string): AgentToolDefinition => ({
      namespace: "pwragent", name, description: name, inputSchema: { type: "object" }, dispatch,
    });
    const router = new AgentToolRouter([
      tool("agent_memory"), tool("list_reviews"), tool("update_review_item"),
    ]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [buildCatalog(router)],
      resolveCallContext: (context) => context.threadId
        ? { backend: context.backend, threadId: context.threadId, turnId: "turn-1" }
        : undefined,
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend: "acp:kimi", stdioFallback: true, threadId: "review-owner" });
    const client = await connectClient(registration);
    try {
      expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(["agent_memory", "list_reviews"]);
      expect(await registration.readTool?.("list_reviews")).toBeDefined();
      expect((await client.callTool({ name: "list_reviews", arguments: {} })).structuredContent)
        .toMatchObject({ reviews: [{ items: [{ body: "The parent folder resolves a different README." }] }] });
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ backend: "acp:kimi", threadId: "review-owner" }));
      expect((await client.callTool({ name: "update_review_item", arguments: {} })).isError).toBe(true);
      expect(dispatch).toHaveBeenCalledOnce();
    } finally { await client.close(); }
  });

  it("scopes the Antigravity stdio gateway grant to the selected registration", async () => {
    const dispatch = vi.fn<AgentToolDefinition["dispatch"]>(() => agentToolSuccess({}));
    const gateway = ["call_mcp_tool", "read_mcp_context", "search_mcp_tools"];
    const names = ["agent_memory", "list_reviews", ...gateway, "update_review_item"];
    const router = new AgentToolRouter(names.map((name) => ({
      namespace: "pwragent", name, description: name, inputSchema: { type: "object" }, dispatch,
    })));
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [buildCatalog(router)],
      resolveCallContext: () => ({ backend: "acp:antigravity", threadId: "thread", turnId: "turn" }),
    });
    openServers.push(server);
    const context = { backend: "acp:antigravity", threadId: "thread" } as const;
    const restricted = await connectClient(await server.registerClient({ ...context, stdioFallback: true }));
    const managed = await connectClient(await server.registerClient({ ...context, stdioFallback: "managed-connections" }));
    try {
      expect((await restricted.listTools()).tools.map(({ name }) => name)).toEqual(["agent_memory", "list_reviews"]);
      expect((await managed.listTools()).tools.map(({ name }) => name)).toEqual(["agent_memory", "list_reviews", ...gateway].sort());
      for (const name of gateway) {
        expect((await restricted.callTool({ name, arguments: {} })).isError).toBe(true);
      }
      for (const name of ["update_review_item", "call_pwragent_tool"]) {
        expect((await managed.callTool({ name, arguments: {} })).isError).toBe(true);
      }
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      await Promise.all([managed.close(), restricted.close()]);
    }
  });

  async function connectManagedStdio(options: Pick<McpGatewayToolServiceOptions, "approve" | "connections">) {
    const service = new McpGatewayToolService({ selectedConnections: async () => ["fixture"], ...options });
    const router = new AgentToolRouter(buildMcpGatewayToolDefinitions(service));
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [buildCatalog(router)],
      resolveCallContext: () => ({ backend: "acp:antigravity", threadId: "thread", turnId: "turn" }),
    });
    openServers.push(server);
    const registration = await server.registerClient({
      backend: "acp:antigravity", threadId: "thread", stdioFallback: "managed-connections",
    });
    const client = new Client({ name: "stdio-fixture", version: "1" });
    await client.connect(new StdioClientTransport(buildAgentToolStdioServer(registration.server)));
    return client;
  }

  const entry = {
    connectionId: "fixture", toolName: "work", serverName: "Fixture", schemaRevision: "revision",
    definition: { name: "work", inputSchema: { type: "object" as const } },
  };
  const invocation = {
    name: "call_mcp_tool",
    arguments: { connectionId: entry.connectionId, toolName: entry.toolName, schemaRevision: entry.schemaRevision, arguments: {} },
  };

  it("revokes only the cancelled stdio call while approval is pending", async () => {
    const approval = Promise.withResolvers<boolean>();
    const admitted = vi.fn<(_request: unknown, signal: AbortSignal) => void>();
    const invoke = vi.fn();
    const client = await connectManagedStdio({
      approve: async (request, _context, signal) => {
        admitted(request.arguments, signal);
        return await approval.promise;
      },
      connections: { requestGatewayToolOperation: async ({ operation, invocation: upstream }) => {
        if (operation === "gateway/tools/list") return [entry];
        invoke(upstream?.arguments);
        return { content: [] };
      } },
    });
    const controller = new AbortController();
    const cancelled = client.callTool(invocation, undefined, { signal: controller.signal }).catch(() => undefined);
    const other = { ...invocation, arguments: { ...invocation.arguments, arguments: { other: true } } };
    const survivor = client.callTool(other);
    try {
      // Both requests have the same method, session and approval gate. Only
      // the request identified by the SDK's cancellation may lose its grant.
      await expect.poll(() => admitted.mock.calls.length).toBe(2);
      controller.abort();
      await expect.poll(() => admitted.mock.calls.filter(([, signal]) => signal.aborted).map(([args]) => args)).toEqual([{}]);
      approval.resolve(true);
      expect((await survivor).isError).not.toBe(true);
      await cancelled;
      expect(invoke.mock.calls).toEqual([[{ other: true }]]);
    } finally {
      approval.resolve(true);
      await Promise.allSettled([cancelled, survivor]);
      await client.close();
    }
  });

  it("keeps wrapped stdio handoffs open for approval and cancels only the matching call", async () => {
    const approval = Promise.withResolvers<void>();
    const admitted = new Map<string, AbortSignal>();
    const router = new AgentToolRouter([{
      namespace: "pwragent", name: "handoff_task", description: "Fixture handoff", inputSchema: { type: "object" },
      dispatch: async (args, context) => {
        admitted.set(String(args.task), context.signal!);
        await approval.promise;
        context.signal?.throwIfAborted();
        return agentToolSuccess({ handoff: args.task });
      },
    }]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [buildCatalog(router)],
      resolveCallContext: () => ({ backend: "acp:qwen", threadId: "thread", turnId: "turn" }),
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend: "acp:qwen", threadId: "thread", stdioFallback: true });
    const transport = buildAgentToolStdioServer(registration.server);
    // Expire the short deadline immediately if the bridge selects it for a
    // wrapped handoff. Initialization and normal calls use their real timeout.
    const bridge = transport.args[1].replace("AbortSignal.timeout(15000)",
      'AbortSignal.timeout(request.params?.name === "call_pwragent_tool" ? 0 : 15000)');
    const client = new Client({ name: "stdio-handoff-fixture", version: "1" });
    await client.connect(new StdioClientTransport({ ...transport, args: ["-e", bridge] }));
    const invoke = (task: string, signal?: AbortSignal) => client.callTool({
      name: "call_pwragent_tool", arguments: { toolName: "handoff_task", arguments: { task } },
    }, undefined, { signal });
    const controller = new AbortController();
    const cancelled = invoke("cancelled", controller.signal).catch(() => undefined);
    const survivor = invoke("survivor").catch((error: unknown) => error);
    try {
      await expect.poll(() => admitted.size).toBe(2);
      controller.abort();
      await expect.poll(() => admitted.get("cancelled")?.aborted).toBe(true);
      expect(admitted.get("survivor")?.aborted).toBe(false);
      approval.resolve();
      expect(await survivor).toMatchObject({ structuredContent: { handoff: "survivor" } });
    } finally {
      approval.resolve();
      await Promise.allSettled([cancelled, survivor]);
      await client.close();
    }
  });

  it("forwards upstream progress under the stdio caller's token before the tool completes", async () => {
    const finish = Promise.withResolvers<void>();
    const progress = { progress: 3, total: 7, message: "Read page 3" };
    const report = vi.fn();
    const client = await connectManagedStdio({
      approve: async () => true,
      connections: { requestGatewayToolOperation: async ({ operation, onProgress }) => {
        if (operation === "gateway/tools/list") return [entry];
        onProgress?.(progress);
        await finish.promise;
        return { content: [{ type: "text", text: "done" }] };
      } },
    });
    const call = client.callTool(invocation, undefined, { onprogress: report });
    try {
      await expect.poll(() => report.mock.calls).toEqual([[progress]]);
      finish.resolve();
      expect((await call).content).toEqual([{ type: "text", text: "done" }]);
    } finally {
      finish.resolve();
      await call.catch(() => undefined);
      await client.close();
    }
  });

  it("reads a tool exactly as the registration's tools/list describes it", async () => {
    let allowed = true;
    const tool = (name: string, readOnlyHint: boolean): AgentToolDefinition => ({
      namespace: "pwragent", name, description: name, inputSchema: { type: "object" },
      annotations: { readOnlyHint }, dispatch: async () => agentToolSuccess({}),
    });
    const parent = new AgentToolRouter([tool("list_fixture", true), tool("reset_fixture", false)]);
    const worker = new AgentToolRouter([tool("inspect_fixture", true)]);
    const server = new AgentToolMcpServer({
      resolveCatalogs: (context) => [{ id: "mcp_connections", router: context.threadId === "worker" ? worker : parent }],
      resolveCallContext: () => undefined,
      isToolAdvertised: async (name) => allowed || name !== "reset_fixture",
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend: "acp:antigravity" });
    const client = await connectClient(registration);
    try {
      // Differential: readTool and tools/list must agree after each change
      // to the grant and to the bound thread.
      for (const step of ["start", "revoke", "bind"] as const) {
        if (step === "revoke") allowed = false;
        if (step === "bind") registration.bindThread("worker");
        const listed = (await client.listTools()).tools;
        for (const name of ["list_fixture", "reset_fixture", "inspect_fixture", "unknown"]) {
          const read = await registration.readTool!(name);
          const expected = listed.find((entry) => entry.name === name);
          expect(read?.annotations).toEqual(expected?.annotations);
          expect(read === undefined).toBe(expected === undefined);
        }
      }
    } finally {
      await client.close();
    }
  });

  it("discovers and reads the current idle Factory selection over MCP", async () => {
    const focus = { view: "factory", factory: { mode: "queue", focusedPr: { number: 4371 } } } as const;
    const starMapHandler = createStarMapAgentToolsHandler({
      readFocus: () => ({ focus, receivedAt: 1_000 }),
      now: () => 559_206,
    });
    const catalogs = resolveAgentToolCatalogs({ starMapHandler }, { taskMonitorRole: "all" });
    const context = { backend: "codex", threadId: "voice-manager" } as const;
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs,
      resolveCallContext: () => ({ ...context, turnId: "turn" }),
    });
    openServers.push(server);
    const client = await connectClient(await server.registerClient(context));
    try {
      const name = "read_operator_focus";
      const [found] = searchPwrAgentTools(catalogs.flatMap((catalog) => catalog.dynamicTools), name, 1);
      expect(found).toMatchObject({ name, description: expect.stringContaining("focusedPr") });
      const listed = (await client.listTools()).tools.find((tool) => tool.name === name);
      expect(listed?.description).toBe(found!.description);
      const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: {} }));
      const data = { selectionStatus: "current", msSinceLastPublish: 558_206, ageMs: 558_206, focus };
      expect(result.structuredContent).toEqual(data);
      const [receipt] = result.content;
      expect(receipt?.type === "text" && JSON.parse(receipt.text)).toEqual(data);
    } finally {
      await client.close();
    }
  });

  it("advertises production read-only classifications and a callable guide over HTTP", async () => {
    const store = new TestTokenMiserStore("catalog-annotation-test");
    const focused = new TokenMiserFocusedSummaries({
      store,
      isEnabled: () => true,
      isFocusedEnabled: () => true,
      generateSummary: vi.fn(),
    });
    const catalogs = resolveAgentToolCatalogs({ tokenMiserStore: store, tokenMiserFocused: focused }, { taskMonitorRole: "all" });
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => catalogs,
      resolveCallContext: (context) => context.threadId
        ? { backend: context.backend, threadId: context.threadId, turnId: "turn-1" }
        : undefined,
    });
    openServers.push(server);
    const registration = await server.registerClient({ backend: "acp:grok", threadId: "thread-1" });
    const client = await connectClient(registration);
    try {
      const { tools } = await client.listTools();
      const readOnlyNames = [
        "get_automation_run", "get_automation_run_artifact", "list_automation_runs",
        "list_automations", "summarize_automation_status",
        "search_threads", "read_thread", "get_thread_status", "list_pending_thread_messages",
        "list_thread_terminals", "read_terminal_output",
        "get_forge_status", "list_ci_runs", "get_ci_run", "get_ci_job",
        "read_ci_job_log", "get_commit_checks", "list_ci_artifacts", "download_ci_artifact",
        "get_pull_request", "list_stacks", "plan_stack_operation", "list_pull_requests", "list_pull_request_files", "get_pull_request_diff",
        "list_pull_request_reviews", "list_pull_request_review_threads", "list_pull_request_artifacts", "get_pull_request_artifact", "get_issue", "list_issue_comments", "search_issues",
        "get_current_messaging_surface", "list_messaging_surfaces", "list_messaging_attachments",
        "list_federation_instances", "list_instance_projects", "list_attention_threads", "search_federation_threads", "get_federation_telemetry",
        "read_star_map_view", "read_operator_focus", "list_todos", "list_reviews",
        "search_mcp_tools", "search_token_miser_output", "read_token_miser_output",
        "read_token_miser_output_batch", "read_all_token_miser_output", "read_token_miser_segment",
        "tool_search",
        "scan_thread_maintenance",
        "decisions_list",
        "decisions_batch_results",
        "read_factory_state",
        "read_factory_portfolio",
        "read_factory_pr_evidence",
        "read_factory_project_setup",
        "assess_factory_pr",
      ].sort();
      expect(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name).sort()).toEqual(readOnlyNames);
      // Every advertised tool has an explicit classification, including mixed tools
      // with read actions (manage_pwragent, manage_mcp_connections, dependencies).
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint, tool.name).toBe(readOnlyNames.includes(tool.name));
      }
      expect(tools.map((tool) => tool.name)).not.toContain("read_tool_guide");
      expect(tools.map((tool) => tool.name)).not.toContain("get_current_location");
      expect(tools.map((tool) => tool.name)).not.toContain("render_messaging_pdf_pages");

      // The workspace rule must reach clients that only read tool schemas,
      // and clients that load the authored guide.
      const todo = tools.find((tool) => tool.name === "add_todo");
      const action = todo?.inputSchema.properties?.action as {
        properties: { workMode: { description: string }; prompt: { description: string } };
      };
      expect(action.properties.workMode.description).toMatch(/use worktree for Git work unless .*share/i);
      expect(action.properties.prompt.description).toMatch(/do not ask the child to create .*worktree/i);
      expect(PWRAGENT_TOOL_GUIDE).toMatch(/workMode=worktree for Git work unless .*share/);
      expect(PWRAGENT_TOOL_GUIDE).toMatch(/do not ask the child to create .*worktree/i);

      expect(client.getInstructions()).toBe(buildPwrAgentMcpInstructions(
        catalogs.flatMap((catalog) => catalog.router.buildMcpTools()).map(({ name }) => name), true,
      ));
      expect(client.getInstructions()).toContain("skill://waiting-on-work/SKILL.md");
      expect(client.getInstructions()).toContain("follow prAutomation.guidance and use watch_thread_pull_request");
      expect(client.getInstructions()).toContain("ci_run for standalone CI, and local_file for watcher markers");
      // Include the prerequisite route without turning the bootstrap into a guide.
      expect(client.getInstructions()!.length).toBeLessThan(900);
      expect(PWRAGENT_TOOL_GUIDE).toContain("Use list_ci_artifacts and download_ci_artifact");
      expect(PWRAGENT_TOOL_GUIDE).toMatch(/inputsFile by script.*\$TMPDIR \(not \/tmp on macOS\)/);
      expect(PWRAGENT_TOOL_GUIDE).toMatch(/pass outputFile .*filter scores by script, and read only flagged items/);
      // Native and MCP discovery reach the same authored guide.
      expect(searchPwrAgentTools(catalogs.flatMap((catalog) => catalog.dynamicTools), "PwrAgent tool guide")[0]?.name).toBe("read_tool_guide");
      await expect(client.callTool({ name: "tool_search", arguments: { query: "read_tool_guide", limit: 1 } }))
        .resolves.toMatchObject({ structuredContent: { tools: [expect.objectContaining({
          name: "read_tool_guide", annotations: { readOnlyHint: true },
        })] } });
      await expect(client.callTool({ name: "call_pwragent_tool", arguments: { toolName: "read_tool_guide", arguments: {} } }))
        .resolves.toMatchObject({
          content: [{ type: "text", text: PWRAGENT_TOOL_GUIDE }],
          structuredContent: { guide: PWRAGENT_TOOL_GUIDE },
        });
    } finally {
      await client.close();
    }
  });

  it("lists skill manifests and reads their exact bundled content through authenticated MCP before a turn", async () => {
    const resolveCallContext = vi.fn(() => undefined);
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [buildCatalog(new AgentToolRouter([buildPwrAgentToolGuideDefinition()]))],
      resolveCallContext,
    });
    openServers.push(server);
    const client = await connectClient(await server.registerClient({ backend: "claude" }));
    try {
      expect(client.getServerCapabilities()).toMatchObject({
        tools: {}, resources: {}, extensions: { [PWRAGENT_SKILLS_EXTENSION]: {} },
      });
      const toolsBefore = await client.listTools();
      const listed = await client.request({ method: "skills/list" }, ResultSchema);
      expect(listed.skills).toEqual([
        expect.objectContaining({ uri: "skill://waiting-on-work/SKILL.md" }),
        expect.objectContaining({ uri: "skill://tool-guide/SKILL.md" }),
        expect.objectContaining({ uri: "skill://outpost-security-research/SKILL.md" }),
        expect.objectContaining({ uri: "skill://factory-project-setup/SKILL.md" }),
        expect.objectContaining({ uri: "skill://provider-tuning/SKILL.md" }),
        expect.objectContaining({ uri: "skill://federation-observability/SKILL.md" }),
        expect.objectContaining({ uri: "skill://setup/SKILL.md" }),
      ]);
      const { resources } = await client.listResources();
      // Every file a skill names is listed, and nothing else.
      expect(resources.map((resource) => resource.uri)).toEqual(
        (listed.skills as { resources: { uri: string }[] }[]).flatMap((skill) =>
          skill.resources.map((entry) => entry.uri)),
      );
      expect(resources.map((resource) => resource.uri)).toEqual(expect.arrayContaining([
        "skill://outpost-security-research/Dockerfile",
        "skill://outpost-security-research/scripts/model-key-proxy.mjs",
        "skill://outpost-security-research/scripts/push-repo.sh",
      ]));
      const digests = new Map<string, string>();
      for (const resource of resources) {
        const { contents } = await client.readResource({ uri: resource.uri });
        expect(contents).toHaveLength(1);
        const content = contents[0];
        expect(content).toMatchObject({ uri: resource.uri, mimeType: resource.mimeType });
        if (!("text" in content)) {
          throw new Error("Expected a text skill resource.");
        }
        expect(Buffer.byteLength(content.text, "utf8")).toBe(resource.size);
        digests.set(resource.uri, `sha256:${createHash("sha256").update(content.text, "utf8").digest("hex")}`);
      }
      const skillFiles = resources.filter((resource) => resource.uri.endsWith("/SKILL.md"));
      expect(skillFiles).toHaveLength(7);
      for (const resource of skillFiles) {
        const result = await client.request({
          method: "skills/get", params: { uri: resource.uri },
        }, ResultSchema);
        const { contents } = await client.readResource({ uri: resource.uri });
        const content = contents[0];
        if (!("text" in content)) {
          throw new Error("Expected a text skill resource.");
        }
        expect(content.mimeType).toBe("text/markdown");
        expect(content.text).toContain(`name: ${resource.name}\n`);
        expect(content.text).toContain(`description: ${resource.description}\n`);
        const folder = resource.uri.slice(0, -"SKILL.md".length);
        const manifest = {
          uri: resource.uri,
          frontmatter: { name: resource.name, description: resource.description },
          resources: resources
            .filter((candidate) => candidate.uri.startsWith(folder))
            .map((candidate) => ({
              uri: candidate.uri,
              digest: digests.get(candidate.uri),
              size: candidate.size,
            })),
        };
        expect(result.skill).toEqual(manifest);
        expect(listed.skills).toContainEqual(manifest);
        const body = content.text.split("\n---\n")[1].trim();
        // The compatibility facade uses the same authored workflow bodies,
        // and never the operator setup skills.
        if (
          resource.name === "outpost-security-research"
          || resource.name === "factory-project-setup"
          || resource.name === "setup"
          || resource.name === "provider-tuning"
          || resource.name === "federation-observability"
        ) {
          expect(PWRAGENT_TOOL_GUIDE).not.toContain(body);
        } else {
          expect(PWRAGENT_TOOL_GUIDE).toContain(body);
        }
      }
      await expect(client.listResourceTemplates()).resolves.toEqual({ resourceTemplates: [] });
      await expect(client.listTools()).resolves.toEqual(toolsBefore);
      expect(resolveCallContext).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it("rejects unknown skill/resource URIs, malformed skill requests, and unsupported cursors", async () => {
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [buildCatalog(new AgentToolRouter([buildPwrAgentToolGuideDefinition()]))],
      resolveCallContext: () => undefined,
    });
    openServers.push(server);
    const client = await connectClient(await server.registerClient({ backend: "acp:kimi" }));
    try {
      for (const uri of ["skill://unknown/SKILL.md", "skill://waiting-on-work/../../config.toml", "file:///etc/passwd"]) {
        await expect(client.request({ method: "skills/get", params: { uri } }, ResultSchema))
          .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
        await expect(client.readResource({ uri }))
          .rejects.toMatchObject({ code: -32002 });
      }
      for (const params of [undefined, {}, { uri: 42 }]) {
        await expect(client.request({ method: "skills/get", params }, ResultSchema))
          .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
      }
      await expect(client.request({ method: "skills/list", params: { cursor: 42 } }, ResultSchema))
        .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
      for (const method of ["skills/list", "resources/list", "resources/templates/list"]) {
        await expect(client.request({ method, params: { cursor: "invalid" } }, ResultSchema))
          .rejects.toMatchObject({ code: ErrorCode.InvalidParams });
      }
    } finally {
      await client.close();
    }
  });

  it.each(["skills/list", "skills/get", "resources/list", "resources/read"])("requires bearer authentication for %s", async (method) => {
    const server = new AgentToolMcpServer({ resolveCatalogs: () => [], resolveCallContext: () => undefined });
    openServers.push(server);
    const registration = await server.registerClient({ backend: "claude" });
    const response = await fetch(registration.server.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { uri: "skill://waiting-on-work/SKILL.md" } }),
    });
    expect(response.status).toBe(401);
  });

  it("rejects a forged session or a session issued to another bearer credential", async () => {
    const server = new AgentToolMcpServer({ resolveCatalogs: () => [], resolveCallContext: () => undefined });
    openServers.push(server);
    const first = await server.registerClient({ backend: "claude", threadId: "first" });
    const second = await server.registerClient({ backend: "claude", threadId: "second" });
    const transport = new StreamableHTTPClientTransport(new URL(first.server.url), {
      requestInit: { headers: registrationHeaders(first) },
    });
    const client = new Client({ name: "session-fixture", version: "1" });
    await client.connect(transport);
    try {
      const sessionId = transport.sessionId!;
      expect(sessionId).toBeTruthy();
      const forged = `${sessionId.slice(0, -1)}${sessionId.endsWith("A") ? "B" : "A"}`;
      for (const [registration, id] of [[first, forged], [second, sessionId]] as const) {
        const response = await fetch(registration.server.url, {
          method: "POST",
          headers: { ...registrationHeaders(registration), "Mcp-Session-Id": id,
            "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        expect(response.status, await response.text()).toBe(404);
      }
      expect(await client.listTools()).toMatchObject({ tools: [] });
    } finally {
      await client.close();
    }
  });

  it("keeps PDF rendering conservative on the separate advertised PDF MCP surface", async () => {
    const server = new AgentToolMcpServer({
      resolveCatalogs: () => [{ id: "messaging_context", router: buildPwrAgentMessagingPdfToolRouter(undefined) }],
      resolveCallContext: () => undefined,
    });
    openServers.push(server);
    const client = await connectClient(await server.registerClient({ backend: "codex" }));
    try {
      const { tools } = await client.listTools();
      expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint]))).toEqual({
        list_messaging_attachments: true,
        export_messaging_attachment: false,
        inspect_messaging_pdfs: true,
        search_messaging_pdf_text: true,
        render_messaging_pdf_pages: false,
      });
      expect(client.getInstructions()).not.toContain("read_tool_guide");
      await expect(client.listResources()).resolves.toEqual({ resources: [] });
      await expect(client.request({ method: "skills/list" }, ResultSchema)).resolves.toEqual({ skills: [] });
    } finally {
      await client.close();
    }
  });

  it("serves and dispatches the deferred Kimi catalog over loopback MCP", async () => {
    const dispatch = vi.fn<AgentToolDefinition["dispatch"]>(() => agentToolSuccess({ status: "ok" }));
    const catalog = buildCatalog(
      new AgentToolRouter([
        {
          namespace: "pwragent",
          name: "inspect",
          annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          description: "Inspect test state.",
          inputSchema: {
            type: "object",
            additionalProperties: false,
          },
          dispatch,
        },
      ]),
    );
    const server = new AgentToolMcpServer({
      resolveCallContext: (context) =>
        context.threadId
          ? {
              backend: context.backend,
              threadId: context.threadId,
              turnId: "turn-1",
            }
          : undefined,
      resolveCatalogs: () => [catalog],
    });
    openServers.push(server);
    const registration = await server.registerClient({
      backend: "acp:kimi",
    });
    registration.bindThread("thread-1");

    expect(registration.server).toMatchObject({
      name: "pwragent",
      type: "http",
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u),
    });

    const client = await connectClient(registration);
    try {
      expect(client.getInstructions()).toBe(
        `${PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION} ${ACP_MCP_TOOL_DISCOVERY_INSTRUCTIONS}`,
      );
      expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(["call_pwragent_tool", "tool_search"]);
      const search = await client.callTool({ name: "tool_search", arguments: { query: "inspect" } });
      expect(search.structuredContent).toMatchObject({
        tools: [
          {
            name: "inspect",
            description: "Inspect test state.",
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
          },
        ],
      });
      await expect(
        client.callTool({
          name: "call_pwragent_tool",
          arguments: { toolName: "inspect", arguments: {} },
        }),
      ).resolves.toMatchObject({
        structuredContent: {
          status: "ok",
        },
      });
      await expect(dispatch.mock.calls[0]?.[1].responseFlushed).resolves.toBeUndefined();
    } finally {
      await client.close();
    }

    expect(dispatch).toHaveBeenCalledWith(
      {},
      {
        backend: "acp:kimi",
        callId: expect.any(String),
        responseFlushed: expect.any(Promise),
        signal: expect.any(AbortSignal),
        threadId: "thread-1",
        transport: "mcp",
        turnId: "turn-1",
      },
    );
  });

  it("lists Kimi discovery tools but rejects calls until the registration is thread-bound", async () => {
    const dispatch = vi.fn(() => agentToolSuccess({ status: "ok" }));
    const catalog = buildCatalog(
      new AgentToolRouter([
        {
          namespace: "pwragent",
          name: "inspect",
          description: "Inspect test state.",
          inputSchema: {
            type: "object",
            additionalProperties: false,
          },
          dispatch,
        },
      ]),
    );
    const resolveCallContext = vi.fn(
      (context: AgentToolMcpClientContext) => ({
        backend: context.backend,
        threadId: context.threadId ?? "unrelated-thread",
        turnId: "turn-1",
      }),
    );
    const server = new AgentToolMcpServer({
      resolveCallContext,
      resolveCatalogs: () => [catalog],
    });
    openServers.push(server);
    const registration = await server.registerClient({
      backend: "acp:kimi",
    });
    const client = await connectClient(registration);

    try {
      expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(["call_pwragent_tool", "tool_search"]);
      const inspect = () => client.callTool({
        name: "call_pwragent_tool", arguments: { toolName: "inspect", arguments: {} },
      });
      await expect(inspect()).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          code: "forbidden",
        },
      });
      expect(resolveCallContext).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();

      registration.bindThread("thread-1");
      await expect(inspect()).resolves.toMatchObject({
        structuredContent: {
          status: "ok",
        },
      });
    } finally {
      await client.close();
    }

    expect(resolveCallContext).toHaveBeenCalledWith({
      backend: "acp:kimi",
      threadId: "thread-1",
    });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("rejects unauthenticated, cross-origin, and inactive-turn calls", async () => {
    let active = false;
    const catalog = buildCatalog(
      new AgentToolRouter([
        {
          namespace: "pwragent",
          name: "inspect",
          annotations: { readOnlyHint: true },
          description: "Inspect test state.",
          inputSchema: {
            type: "object",
            additionalProperties: false,
          },
          dispatch: () => agentToolSuccess({ status: "ok" }),
        },
      ]),
    );
    const server = new AgentToolMcpServer({
      resolveCallContext: (context) =>
        active && context.threadId
          ? {
              backend: context.backend,
              threadId: context.threadId,
              turnId: "turn-1",
            }
          : undefined,
      resolveCatalogs: () => [catalog],
    });
    openServers.push(server);
    const registration = await server.registerClient({
      backend: "acp:kimi",
      threadId: "thread-1",
    });

    await expect(
      fetch(registration.server.url, {
        method: "POST",
      }).then((response) => response.status),
    ).resolves.toBe(401);
    await expect(
      fetch(registration.server.url, {
        method: "POST",
        headers: {
          ...registrationHeaders(registration),
          Origin: "https://example.com",
        },
      }).then((response) => response.status),
    ).resolves.toBe(403);

    const client = await connectClient(registration);
    try {
      await expect(
        client.callTool({
          name: "inspect",
          arguments: {},
        }),
      ).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          code: "forbidden",
        },
      });
      active = true;
      await expect(
        client.callTool({
          name: "inspect",
          arguments: {},
        }),
      ).resolves.toMatchObject({
        structuredContent: {
          status: "ok",
        },
      });
    } finally {
      await client.close();
    }
  });

  it("rejects MCP calls denied by messaging RBAC", async () => {
    const dispatch = vi.fn(() => agentToolSuccess({ status: "ok" }));
    const catalog = buildCatalog(
      new AgentToolRouter([
        {
          namespace: "pwragent",
          name: "send_messaging_file",
          description: "Send a file.",
          inputSchema: {
            type: "object",
            additionalProperties: false,
          },
          dispatch,
        },
      ]),
    );
    catalog.id = "messaging_context";
    catalog.summary.id = "messaging_context";
    const authorizeToolCall = vi.fn(() => "message.reply");
    const server = new AgentToolMcpServer({
      authorizeToolCall,
      resolveCallContext: (context) =>
        context.threadId
          ? {
              backend: context.backend,
              threadId: context.threadId,
              turnId: "turn-1",
            }
          : undefined,
      resolveCatalogs: () => [catalog],
    });
    openServers.push(server);
    const registration = await server.registerClient({
      backend: "acp:grok",
    });
    registration.bindThread("thread-1");
    const client = await connectClient(registration);
    try {
      await expect(
        client.callTool({
          name: "send_messaging_file",
          arguments: { path: "/tmp/resume.pdf" },
        }),
      ).resolves.toMatchObject({
        isError: true,
        structuredContent: {
          code: "forbidden",
        },
      });
    } finally {
      await client.close();
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(authorizeToolCall).toHaveBeenCalledWith({
      backend: "acp:grok",
      catalogId: "messaging_context",
      threadId: "thread-1",
      tool: "send_messaging_file",
      turnId: "turn-1",
      arguments: { path: "/tmp/resume.pdf" },
    });
  });
});

function buildCatalog(router: AgentToolRouter): ResolvedAgentToolCatalog {
  return {
    id: "app_management",
    dynamicTools: router.buildDynamicToolSpecs(),
    router,
    summary: {
      id: "app_management",
      namespace: "pwragent",
      enabled: true,
      toolCount: router.buildMcpTools().length,
      fingerprint: "test",
    },
  };
}

async function connectClient(
  registration: AgentToolMcpRegistration,
): Promise<Client> {
  const client = new Client({
    name: "pwragent-test",
    version: "1.0.0",
  });
  await client.connect(
    new StreamableHTTPClientTransport(
      new URL(registration.server.url),
      {
        requestInit: {
          headers: registrationHeaders(registration),
        },
      },
    ),
  );
  return client;
}

function registrationHeaders(
  registration: AgentToolMcpRegistration,
): Record<string, string> {
  return Object.fromEntries(
    registration.server.headers.map((header) => [header.name, header.value]),
  );
}

it("binds terminal reads to the authenticated MCP registration, never argument thread IDs", async () => {
  const replay = new TerminalReplay(80, 24);
  replay.append("current thread output");
  const reader = new TerminalOutputReader({
    ownerInstanceId: () => "owner",
    list: async (context) => context.threadId === "thread-a"
      ? [{
          sessionId: "canonical",
          threadKey: "acp:kimi:thread-a",
          cwd: "/repo",
          shell: "/bin/sh",
          createdAt: 1,
          panelHidden: false,
        }]
      : [],
    replay: () => replay,
    snapshot: async () => undefined,
  });
  let active = true;
  const server = new AgentToolMcpServer({
    resolveCallContext: (context) =>
      context.threadId && active
        ? { backend: context.backend, threadId: context.threadId, turnId: "turn" }
        : undefined,
    resolveCatalogs: () => [buildCatalog(new AgentToolRouter(buildTerminalOutputToolDefinitions(reader)))],
  });
  const first = await server.registerClient({ backend: "acp:kimi", threadId: "thread-a" });
  const second = await server.registerClient({ backend: "acp:kimi", threadId: "thread-b" });
  const clientA = await connectClient(first);
  const clientB = await connectClient(second);
  const request = {
    name: "read_terminal_output",
    arguments: { ownerInstanceId: "owner", terminalId: "canonical" },
  };
  try {
    expect(await clientA.callTool(request)).toMatchObject({
      structuredContent: {
        threadId: "thread-a",
        format: "plain",
        kind: "screen_snapshot",
        data: "current thread output",
        untrusted: true,
      },
    });
    expect(await clientB.callTool(request)).toMatchObject({ isError: true });
    expect(await clientB.callTool({
      ...request,
      arguments: { ...request.arguments, threadId: "thread-a" },
    })).toMatchObject({ isError: true });
    active = false;
    expect(await clientA.callTool(request)).toMatchObject({ isError: true });
  } finally {
    await clientA.close();
    await clientB.close();
    await server.close();
    await replay.dispose();
  }
});
