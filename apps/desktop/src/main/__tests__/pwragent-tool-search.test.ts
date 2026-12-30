import { describe, expect, it } from "vitest";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { buildPwrAgentCapabilityOrientation } from "../agent-tools/pwragent-capability-orientation";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildPwrAgentMcpInstructions } from "../agent-tools/agent-tool-mcp-server";
import { PWRAGENT_IMAGE_REPLY_GUIDANCE } from "../agent-tools/agent-tool-router";
import {
  buildPwrAgentToolSearchDefinition,
  compactSearchDescription,
  compactSearchSchema,
  MESSAGING_EAGER_TOOLS,
  PWRAGENT_TOOL_SEARCH_DESCRIPTION,
  searchPwrAgentTools,
  VOICE_MANAGER_EAGER_TOOLS,
  withPwrAgentToolDiscovery,
} from "../agent-tools/pwragent-tool-search";
import { VOICE_MANAGER_AGENT_INSTRUCTIONS } from "../native-voice/voice-manager-thread";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";

const catalog: DynamicToolSpec[] = [{
  type: "namespace",
  name: "pwragent",
  description: "PwrAgent",
  tools: resolveAgentToolCatalogs({}).flatMap((entry) => entry.dynamicTools.flatMap((spec) => spec.type === "namespace" ? spec.tools : [])),
}];

describe("PwrAgent tool discovery", () => {
  it.each(["codex", "codexDirect", "claude", "acp", "acpDirect"] as const)(
    "teaches the portable inline visualization syntax on %s",
    (route) => {
      const hint = buildPwrAgentCapabilityOrientation(() => true, route);
      expect(hint).toContain("::visualize");
      expect(hint).toContain("absolute path");
    },
  );
  it.each(["codex", "codexDirect", "claude", "acp", "acpDirect"] as const)(
    "names only available forge entry points before discovery on %s",
    (route) => {
      const names = ["get_pull_request", "create_pull_request", "get_forge_status"];
      for (let mask = 0; mask < 8; mask++) {
        const available = names.filter((_, index) => mask & (1 << index));
        const hint = buildPwrAgentCapabilityOrientation((name) => available.includes(name), route);
        const instructions = buildPwrAgentMcpInstructions(available);
        for (const message of [hint ?? "", instructions]) {
          expect(message.includes("gh/glab")).toBe(Boolean(mask));
          for (const name of names) expect(message.includes(name)).toBe(available.includes(name));
        }
        expect(buildPwrAgentMcpInstructions(available, true)).not.toContain("gh/glab");
        const baseline = buildPwrAgentCapabilityOrientation((name) => name === "file_outline", route)!;
        const withForge = buildPwrAgentCapabilityOrientation((name) => name === "file_outline" || available.includes(name), route)!;
        expect(withForge.length - baseline.length).toBeLessThanOrEqual(200);
      }
    },
  );

  it.each([
    ["gh pr view", "get_pull_request"],
    ["create PR", "create_pull_request"],
    ["merge pull request", "merge_pull_request"],
    ["gh pr create", "create_pull_request"],
    ["gh pr edit", "update_pull_request"],
    ["gh pr diff", "get_pull_request_diff"],
    ["gh pr checks", "get_forge_status"],
    ["gh pr merge", "merge_pull_request"],
    ["glab mr view", "get_pull_request"],
  ])("ranks the first-party equivalent of %s first", (query, name) => {
    expect(searchPwrAgentTools(catalog, query)[0]?.name).toBe(name);
  });

  it("finds original-file export from a request to save a Telegram PDF", () => {
    for (const query of ["save original telegram pdf to folder", "copy received attachment", "download original file"]) {
      expect(searchPwrAgentTools(catalog, query, 3).map((tool) => tool.name)).toContain("export_messaging_attachment");
    }
  });
  it("finds the recovery subscription by compaction and instruction-read language", () => {
    for (const query of ["compaction recovery hook", "reread instructions after compact"]) {
      expect(searchPwrAgentTools(catalog, query, 3).map((tool) => tool.name)).toContain("manage_thread_dependencies");
    }
  });

  it("gives Codex discovery and Claude MCP the same explicit image reply guidance", () => {
    expect(new AgentToolRouter([buildPwrAgentToolSearchDefinition(catalog)]).buildDynamicToolSpecs()[0])
      .toMatchObject({ description: expect.stringContaining(PWRAGENT_IMAGE_REPLY_GUIDANCE) });
    expect(buildPwrAgentMcpInstructions([])).toContain(PWRAGENT_IMAGE_REPLY_GUIDANCE);
  });

  it("advertises each available wait workflow independently in Claude MCP instructions", () => {
    const workflows = ["watch_thread_pull_request", "manage_thread_dependencies", "create_monitor_delegation"];
    for (const workflow of workflows) {
      const instructions = buildPwrAgentMcpInstructions([workflow]);
      expect(instructions).toContain(workflow);
      for (const unavailable of workflows.filter((name) => name !== workflow)) {
        expect(instructions).not.toContain(unavailable);
      }
    }
    const instructions = buildPwrAgentMcpInstructions(workflows);
    expect(instructions).toContain("ci_run for standalone CI");
    expect(instructions).toContain("local_file for watcher markers");
    expect(instructions).not.toContain("Other waits: create_monitor_delegation");
  });
  it("leaves the input catalog untouched and keeps search eager", () => {
    const before = JSON.stringify(catalog);
    const discovered = withPwrAgentToolDiscovery(catalog);
    const tools = discovered.flatMap((spec) => spec.type === "namespace" ? spec.tools : []);
    expect(tools.filter((tool) => !tool.deferLoading).map((tool) => tool.name)).toEqual(["tool_search"]);
    expect(tools.slice(1)).toEqual(catalog.flatMap((spec) => spec.type === "namespace" ? spec.tools.map((tool) => ({ ...tool, deferLoading: true })) : []));
    expect(JSON.stringify(catalog)).toBe(before);
    // Character budget, not a tokenizer measurement. Keep the only eager
    // definition within the requested approximately 1,000-token ceiling.
    expect(PWRAGENT_TOOL_SEARCH_DESCRIPTION.length).toBeLessThan(4_000);
    expect(JSON.stringify(tools[0]).length).toBeLessThan(4_000);
    expect(new AgentToolRouter([buildPwrAgentToolSearchDefinition(catalog)]).buildMcpTools()).toEqual([]);
  });

  it("keeps a thread's eager set loaded and defers the rest", () => {
    const names = catalog.flatMap((spec) => spec.type === "namespace" ? spec.tools.map((tool) => tool.name) : []);
    for (const eager of [VOICE_MANAGER_EAGER_TOOLS, MESSAGING_EAGER_TOOLS]) {
      // A renamed or removed tool would otherwise silently fall back to search.
      expect(names).toEqual(expect.arrayContaining([...eager]));
      const tools = withPwrAgentToolDiscovery(catalog, eager)
        .flatMap((spec) => spec.type === "namespace" ? spec.tools : []);
      expect(tools.filter((tool) => !tool.deferLoading).map((tool) => tool.name).sort())
        .toEqual(["tool_search", ...eager].sort());
      expect(tools).toHaveLength(names.length + 1);
      // Each eager schema is sent on every turn. Character budget, not tokens.
      // Raised from 20,000 for open_thread's warning, from 20,500 to 24,500
      // when the seven Factory co-pilot tools joined Director Voice, and to
      // 25,000 for review_factory_pr: without an eager review route the
      // Director sent "review this" through prepare_factory_pr.
      const eagerCharacters = tools.filter((tool) => eager.has(tool.name))
        .reduce((total, tool) => total + JSON.stringify(tool).length, 0);
      expect(eagerCharacters).toBeLessThan(25_000);
    }
  });

  it("loads every catalog tool the Voice manager's instructions name", () => {
    const names = catalog.flatMap((spec) => spec.type === "namespace" ? spec.tools.map((tool) => tool.name) : []);
    const lines = VOICE_MANAGER_AGENT_INSTRUCTIONS.split("\n");
    const mentions = (name: string, line: string) => new RegExp(`\\b${name}\\b`).test(line);
    // A tool named only in a "Never use X" line is forbidden, not used.
    const forbidden = names.filter((name) => lines.some((line) => /\bnever use\b/i.test(line) && mentions(name, line)));
    // "load X with tool_search" names a tool for a rare path, loaded on
    // demand. Sending its schema on every turn would waste the budget the
    // eager set is held to.
    const onDemand = names.filter((name) => !forbidden.includes(name)
      && lines.some((line) => new RegExp(`\\bload ${name} with tool_search\\b`).test(line)));
    const used = names.filter((name) => !forbidden.includes(name) && !onDemand.includes(name)
      && lines.some((line) => mentions(name, line)));
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((name) => !VOICE_MANAGER_EAGER_TOOLS.has(name))).toEqual([]);
    expect(forbidden.filter((name) => VOICE_MANAGER_EAGER_TOOLS.has(name))).toEqual([]);
    expect(onDemand.filter((name) => VOICE_MANAGER_EAGER_TOOLS.has(name))).toEqual([]);
    // Load project setup and thread replacement tools only on demand.
    expect(onDemand.sort()).toEqual(["add_todo", "attach_thread_pull_request", "configure_factory_project_workflow", "mutate_thread", "read_factory_project_setup"]);
    // Every eager tool earns its per-turn cost by being one the instructions use.
    expect([...VOICE_MANAGER_EAGER_TOOLS].filter((name) => !used.includes(name))).toEqual([]);
  });

  it("finds the registered-decision tools from how people ask for them", () => {
    // The 2026-11-14 dev thread asked for a "decision model prompt" and got only
    // the MCP gateway tools, then told the operator nothing could register one.
    const names = (query: string, limit?: number) =>
      searchPwrAgentTools(catalog, query, limit).map((tool) => tool.name);
    expect(names("search_mcp_tools call_mcp_tool discover connected MCP tools Jev decision model", 5))
      .toEqual(expect.arrayContaining(["decisions_register"]));
    expect(names("register a decision model prompt that evaluates jokes")[0]).toBe("decisions_register");
    expect(names("run a decision classifier on new input")).toContain("decisions_invoke");
    expect(names("list registered decisions")[0]).toBe("decisions_list");
    expect(names("register a Jev decision")[0]).toBe("decisions_register");
  });

  it("finds Factory co-pilot tools from natural Factory voice queries", () => {
    const names = (query: string, limit = 5) =>
      searchPwrAgentTools(catalog, query, limit).map((tool) => tool.name);
    expect(names("set up factory project workflows")).toContain("configure_factory_project_workflow");
    expect(names("inspect project workflow setup readiness")).toContain("read_factory_project_setup");
    expect(names("factory board lanes backlog todos")).toContain("read_factory_state");
    expect(names("factory pr review staleness logic diff")).toContain("read_factory_pr_evidence");
    expect(names("factory risk assessment factory_pr_review_v1")).toContain("assess_factory_pr");
    expect(names("focus factory pr drawer next item")).toContain("focus_factory_item");
    expect(names("can you do a review of this pr")).toContain("review_factory_pr");
    expect(names("conditional merge after ci green skills")).toContain("schedule_factory_merge_after_ready");
  });

  it("returns every exact tool name in a query regardless of limit", () => {
    // The 2026-10-01 Voice manager turn: four names, limit 2, two returned.
    const query = "read_operator_focus list_federation_instances list_instance_projects create_instance_thread";
    expect(searchPwrAgentTools(catalog, query, 2).map((tool) => tool.name)).toEqual([
      "read_operator_focus",
      "list_federation_instances",
      "list_instance_projects",
      "create_instance_thread",
    ]);
    // Prefixed and comma-separated names count; the limit still caps ranked fill.
    expect(searchPwrAgentTools(catalog, "tools.pwragent__steer_thread, pwragent.stop_thread", 1).map((tool) => tool.name))
      .toEqual(["steer_thread", "stop_thread"]);
    expect(searchPwrAgentTools(catalog, "mcp__pwragent__list_federation_instances mcp__pwragent__list_instance_projects", 1).map((tool) => tool.name))
      .toEqual(["list_federation_instances", "list_instance_projects"]);
    const mixed = searchPwrAgentTools(catalog, "read_thread watch pull request", 3).map((tool) => tool.name);
    expect(mixed[0]).toBe("read_thread");
    expect(mixed).toContain("watch_thread_pull_request");
    expect(mixed).toHaveLength(3);
  });

  it("checks catalog names a bounded number of times for a multi-name search", () => {
    const names = Array.from({ length: 240 }, (_, index) => `fixture${index}`);
    const requested = names.slice(0, 16).reverse();
    let nameReads = 0;
    const fixture: DynamicToolSpec[] = [{
      type: "namespace", name: "pwragent", description: "Fixture",
      tools: names.map((name) => ({
        type: "function", description: "Fixture", inputSchema: { type: "object" },
        get name() { nameReads++; return name; },
      })),
    }];

    const results = searchPwrAgentTools(fixture, [...requested, requested[0]].join(" "), 1);
    expect(results.map(({ name }) => name)).toEqual(requested);
    expect(nameReads).toBeLessThanOrEqual(2 * (names.length + requested.length));
  });

  it.each([
    ["handoff child thread", "handoff_task"],
    ["split parallel tasks", "handoff_task"],
    ["spawn parallel workers", "handoff_task"],
    ["list_agent_models", "list_instance_projects"],
    ["list_providers", "list_instance_projects"],
    ["list available models", "list_instance_projects"],
    ["what models can I use", "list_instance_projects"],
    ["check models", "list_instance_projects"],
    ["list available backends", "list_instance_projects"],
    ["list available providers", "list_instance_projects"],
    ["available modelOptions", "list_instance_projects"],
    ["close thread", "mutate_thread"],
    ["rename this thread", "rename_current_thread"],
    ["name my thread", "rename_current_thread"],
    ["mark project read", "mark_project_read"],
    ["clear all unread items in repository", "mark_project_read"],
    ["bulk dismiss unread folder", "mark_project_read"],
    ["clean up old stale threads", "scan_thread_maintenance"],
    ["free disk space worktrees", "scan_thread_maintenance"],
    ["apply selected bulk archiving", "apply_thread_maintenance"],
    ["open maintenance dialog", "open_thread_maintenance"],
    ["archive thread", "mutate_thread"],
    ["job monitor", "create_monitor_delegation"],
    ["run another machine", "create_instance_thread"],
    ["move project folder", "move_thread_workspace"],
    ["telegram attach topic", "attach_thread_here"],
    ["feishu send file", "send_messaging_file"],
    ["read star map", "read_star_map_view"],
    ["run a review", "start_review"],
    ["start code review", "start_review"],
    ["review with auto-fix high reasoning", "start_review"],
    ["run review with PwrAgent Sub Agent Astra 6.2 high reasoning auto-fix", "start_review"],
    ["review uncommitted changes", "start_review"],
    ["review pull request with high reasoning", "start_review"],
    ["submit pull request review", "submit_pull_request_review"],
    ["approve pull request", "submit_pull_request_review"],
    ["record code review", "record_review"],
    ["watch pull request", "watch_thread_pull_request"],
    ["cancel pr watch", "watch_thread_pull_request"],
    ["list my watches", "watch_thread_pull_request"],
    ["manage mcp connections", "manage_mcp_connections"],
  ])("finds %s in its bounded results", (query, name) => {
    const results = searchPwrAgentTools(catalog, query);
    expect(results.map((tool) => tool.name)).toContain(name);
    expect(results.length).toBeLessThanOrEqual(3);
  });

  it("returns exact schemas and compacted usage instructions for exact tool names", () => {
    for (const spec of catalog) {
      if (spec.type !== "namespace") continue;
      for (const original of spec.tools) {
        expect(searchPwrAgentTools(catalog, `tools.pwragent__${original.name}`, 1)).toEqual([{
          namespace: "pwragent", name: original.name,
          codeModeName: `pwragent__${original.name}`,
          description: compactSearchDescription(original.description, 700),
          inputSchema: compactSearchSchema(original.inputSchema as Record<string, unknown>, 100),
        }]);
      }
    }
    expect(searchPwrAgentTools(catalog, "quuxnonexistent")).toEqual([]);
    expect(searchPwrAgentTools(catalog, "thread", 100).length).toBeLessThanOrEqual(5);
  });

  it("validates arguments and returns a directly printable JSON string without actions", async () => {
    const definition = buildPwrAgentToolSearchDefinition(catalog);
    const context = { backend: "codex" as const, threadId: "thread-1", transport: "codex_dynamic_tool" as const };
    for (const args of [{}, { query: " " }, { query: "x".repeat(501) }, { query: "thread", limit: 6 }, { query: "thread", limit: 1.5 }]) {
      expect(await definition.dispatch(args, context)).toMatchObject({ ok: false, code: "invalid_arguments" });
    }
    const result = await definition.dispatch({ query: "handoff_task", limit: 1 }, context);
    expect(result.ok).toBe(true);
    expect(result.contentItems).toEqual([{ type: "inputText", text: JSON.stringify({ tools: searchPwrAgentTools(catalog, "handoff_task", 1) }) }]);
  });
});
