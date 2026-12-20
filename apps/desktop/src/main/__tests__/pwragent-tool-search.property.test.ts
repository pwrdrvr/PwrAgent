import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import {
  buildPwrAgentToolSearchDefinition,
  PWRAGENT_TOOL_SEARCH_RANKED_BUDGET,
  searchPwrAgentTools,
} from "../agent-tools/pwragent-tool-search";
import {
  CLAUDE_MONITOR_JOB_SUGGESTION,
  MONITOR_JOB_SUGGESTION,
  TIGHT_POLLING_SUGGESTION,
} from "../app-server/monitor-job-suggestion";

const catalog: DynamicToolSpec[] = [{
  type: "namespace",
  name: "pwragent",
  description: "PwrAgent",
  tools: resolveAgentToolCatalogs({}).flatMap((entry) => entry.dynamicTools.flatMap((spec) => spec.type === "namespace" ? spec.tools : [])),
}];

function syntheticCatalog(sizes: number[]): DynamicToolSpec[] {
  return [{
    type: "namespace",
    name: "pwragent",
    description: "PwrAgent",
    tools: sizes.map((size, index) => ({
      type: "function" as const,
      name: `inspect_item_${index}`,
      description: "Inspect an item.",
      inputSchema: { type: "object", description: "x".repeat(size) },
    })),
  }];
}

describe("PwrAgent tool search relevance and delivery properties", () => {
  it("finds stack publishing for GitLab MR stacking and the catalog for stack reads", () => {
    fc.assert(fc.property(
      fc.constantFrom("MR", "MRs", "merge request", "merge requests"),
      fc.constantFrom("", "GitLab "),
      fc.constantFrom("stack", "stack the", "how do I stack"),
      fc.integer({ min: 2, max: 1_000_000 }),
      (subject, provider, action, number) => {
        expect(searchPwrAgentTools(catalog, `${action} ${provider}${subject} !${number} on top of !1`, 1)[0]?.name)
          .toBe("publish_stack_layer");
        expect(searchPwrAgentTools(catalog, `list ${provider}${subject} stacks`, 1)[0]?.name).toBe("list_stacks");
      },
    ));
  });

  it.each(["stack MR !2 on top of !1", "stack GitLab MR !3 on top of !2"])(
    "finds the stack publisher for %s",
    (query) => {
      expect(searchPwrAgentTools(catalog, query, 1)[0]?.name).toBe("publish_stack_layer");
    },
  );

  it.each([MONITOR_JOB_SUGGESTION, TIGHT_POLLING_SUGGESTION, CLAUDE_MONITOR_JOB_SUGGESTION])(
    "presents built-in waits before offering a Job Monitor in polling guidance %#",
    (suggestion) => {
      const registration = suggestion.indexOf("manage_thread_dependencies");
      const delegation = suggestion.indexOf("create_monitor_delegation");
      expect(registration).toBeGreaterThanOrEqual(0);
      expect(delegation).toBeGreaterThan(registration);
      expect(suggestion.slice(registration, delegation)).toContain("ci_run");
      expect(suggestion.slice(registration, delegation)).toContain("local_file");
    },
  );

  it("discovers the durable CI wait first and preserves explicit Job Monitor requests", () => {
    // A run's event determines when to wake. The oracle is the tool that can
    // register that event, even when the caller only loads one definition.
    fc.assert(fc.property(
      fc.constantFrom("wait for", "watch", "monitor", "notify me when"),
      fc.constantFrom(
        "GitHub Actions run ID",
        "GitLab pipeline",
        "standalone CI run",
        "release CI run",
        "https://github.com/pwrdrvr/PwrGit/actions/runs/",
        "https://gitlab.com/example/release/-/pipelines/",
      ),
      fc.integer({ min: 1, max: 5 }),
      fc.integer({ min: 1 }),
      (intent, target, limit, id) => {
        const run = target.endsWith("/") ? `${target}${id}` : `${target} ${id}`;
        expect(searchPwrAgentTools(catalog, `${intent} ${run}`, limit)[0]?.name)
          .toBe("manage_thread_dependencies");
        expect(searchPwrAgentTools(catalog, `start a Job Monitor to ${intent} ${run}`, limit)[0]?.name)
          .toBe("create_monitor_delegation");
        expect(searchPwrAgentTools(catalog, `create_monitor_delegation ${intent} ${run}`, limit)[0]?.name)
          .toBe("create_monitor_delegation");
      },
    ));
  });

  it("keeps attached PR watches on the PR even when the query includes a run URL", () => {
    fc.assert(fc.property(
      fc.constantFrom("attached pull request checks", "checks for the attached pull request"),
      fc.integer({ min: 1, max: 10 ** 12 }),
      (target, id) => {
        const query = `watch ${target} at https://github.com/acme/ci/actions/runs/${id}`;
        expect(searchPwrAgentTools(catalog, query, 1)[0]?.name)
          .toBe("watch_thread_pull_request");
      },
    ));
  });

  it("keeps reads of approval-blocked jobs on the run inspection route", () => {
    fc.assert(fc.property(
      fc.constantFrom("get", "read", "show", "inspect"),
      fc.constantFrom("waiting for approval", "awaiting approval"),
      fc.integer({ min: 1, max: 10 ** 12 }),
      (action, state, id) => {
        expect(searchPwrAgentTools(catalog, `${action} jobs ${state} in GitHub Actions run ${id}`, 1)[0]?.name)
          .toBe("get_ci_run");
      },
    ));
  });

  it("honors an explicit Job Monitor named after the CI target", () => {
    fc.assert(fc.property(
      fc.constantFrom("release CI run", "standalone CI run", "GitHub Actions run"),
      fc.constantFrom("with a Job Monitor", "using a Job Monitor"),
      (target, method) => {
        expect(searchPwrAgentTools(catalog, `watch ${target} ${method}`, 1)[0]?.name)
          .toBe("create_monitor_delegation");
      },
    ));
  });

  // The thread-search schema owns model filtering. Mentioning that criterion
  // must not turn a request for threads into runtime-model enumeration.
  it("keeps thread search discoverable when models are search criteria", () => {
    const threadSearch = searchPwrAgentTools(catalog, "search_threads", 1)[0];
    expect(threadSearch.inputSchema).toMatchObject({ properties: { models: { type: "array" } } });
    fc.assert(fc.property(
      fc.constantFrom("list", "find", "search", "show"),
      fc.constantFrom("", "my ", "all ", "recent "),
      fc.constantFrom("by model", "using model", "with model", "running models", "by available models"),
      (action, modifier, criterion) => {
        const results = searchPwrAgentTools(catalog, `${action} ${modifier}threads ${criterion}`);
        expect(results.map((tool) => tool.name)).toContain("search_threads");
      },
    ));
  });

  it("finds threads by model for the reported query", () => {
    expect(searchPwrAgentTools(catalog, "list threads by model").map((tool) => tool.name)).toContain("search_threads");
  });

  // list_instance_projects exposes each instance's available backends, models,
  // and modelOptions. Runtime model/backend discovery must surface it without
  // leaking unrelated thread-mutation or registered-decision schemas.
  it("discovers list_instance_projects without unrelated tools for runtime model discovery", () => {
    expect(searchPwrAgentTools(catalog, "inspect available models", 2).map((tool) => tool.name))
      .toEqual(["list_instance_projects"]);
    fc.assert(fc.property(
      fc.constantFrom("available", "list", "inspect available", "show available", "supported", "which available", "what", "check"),
      fc.constantFrom("models", "agent models", "provider models", "subscription models", "backends", "providers", "modelOptions"),
      fc.subarray(["current", "thread", "agent", "subscription", "providers", "settings"]),
      fc.integer({ min: 1, max: 5 }),
      (action, subject, context, limit) => {
        expect(
          searchPwrAgentTools(catalog, [action, subject, ...context].join(" "), limit).map((tool) => tool.name),
        ).toEqual(["list_instance_projects"]);
      },
    ));
  });

  it("discovers list_instance_projects for list_agent_models instead of claiming no tool exists", async () => {
    // 2026-12-13 Rayon Codex thread asked for "Neon 4 workers", checked Codex's
    // own list_agent_models, then searched PwrAgent tool_search("list_agent_models", limit: 1).
    // Returning noMatchReason caused it to report Neon unavailable.
    const definition = buildPwrAgentToolSearchDefinition(catalog);
    const context = { backend: "codex" as const, threadId: "thread-1", transport: "codex_dynamic_tool" as const };
    for (const args of [
      { query: "list_agent_models", limit: 1 },
      { query: "list_providers", limit: 3 },
      { query: "what models can I use", limit: 1 },
      { query: "check backends", limit: 3 },
      { query: "available modelOptions", limit: 3 },
      { query: "list models available providers", limit: 3 },
      { query: "inspect current thread available agent models subscription providers settings", limit: 3 },
    ]) {
      const result = await definition.dispatch(args, context);
      expect(result.ok).toBe(true);
      const text = result.contentItems?.find((item) => item.type === "inputText");
      expect(text).toMatchObject({ type: "inputText" });
      if (text?.type !== "inputText") throw new Error("Missing search result");
      const parsed = JSON.parse(text.text) as { tools: Array<{ name: string }>; noMatchReason?: string };
      expect(parsed.tools.map((tool) => tool.name)).toEqual(["list_instance_projects"]);
      expect(parsed.noMatchReason).toBeUndefined();
    }
  });

  // When a catalog genuinely omits every model/backend discovery tool,
  // thread operations and registered decisions must still be filtered out.
  it("abstains from unrelated tools when no model discovery tool is in the catalog", async () => {
    const withoutModelDiscovery: DynamicToolSpec[] = catalog.map((spec) =>
      spec.type === "namespace"
        ? { ...spec, tools: spec.tools.filter((tool) => tool.name !== "list_instance_projects") }
        : spec,
    );
    expect(searchPwrAgentTools(withoutModelDiscovery, "inspect available models", 1)).toEqual([]);
    expect(searchPwrAgentTools(withoutModelDiscovery, "inspect Factory project setup and model plan", 5)
      .map((tool) => tool.name)).toContain("read_factory_project_setup");
    fc.assert(fc.property(
      fc.constantFrom("available", "list", "inspect available", "show available", "supported", "which available", "what", "check"),
      fc.constantFrom("models", "agent models", "provider models", "subscription models", "backends", "providers", "modelOptions"),
      fc.subarray(["current", "thread", "agent", "subscription", "providers", "settings"]),
      fc.integer({ min: 1, max: 5 }),
      (action, subject, context, limit) => {
        expect(searchPwrAgentTools(withoutModelDiscovery, [action, subject, ...context].join(" "), limit)).toEqual([]);
      },
    ));
    const result = await buildPwrAgentToolSearchDefinition(withoutModelDiscovery).dispatch({
      query: "inspect current thread available agent models subscription providers settings",
      limit: 3,
    }, { backend: "codex", threadId: "thread-1", transport: "codex_dynamic_tool" });
    expect(result.ok).toBe(true);
    const text = result.contentItems?.find((item) => item.type === "inputText");
    expect(text).toMatchObject({ type: "inputText" });
    if (text?.type !== "inputText") throw new Error("Missing search result");
    expect(JSON.parse(text.text)).toEqual({ tools: [], noMatchReason: expect.stringContaining("runtime models") });
    expect(text.text.length).toBeLessThan(500);
  });

  it("discovers an actual runtime model capability when the catalog provides one", () => {
    const tool = {
      type: "function" as const,
      name: "list_models",
      description: "List available runtime models and subscription providers.",
      inputSchema: { type: "object" },
    };
    const extended = catalog.map((spec) => spec.type === "namespace"
      ? { ...spec, tools: [...spec.tools.filter((item) => item.name !== "list_instance_projects"), tool] }
      : spec);
    fc.assert(fc.property(
      fc.subarray(["current", "thread", "agent", "subscription", "providers", "settings"]),
      (context) => {
        expect(searchPwrAgentTools(extended, `available models ${context.join(" ")}`).map((result) => result.name)).toEqual(["list_models"]);
      },
    ));
  });

  it("does not promote incidental model mentions into a model discovery capability", () => {
    fc.assert(fc.property(
      fc.shuffledSubarray(["available", "runtime", "models", "providers", "subscription", "settings"], { minLength: 6, maxLength: 6 }),
      (context) => {
        const source: DynamicToolSpec[] = [{
          type: "namespace",
          name: "pwragent",
          description: "PwrAgent",
          tools: [{
            type: "function",
            name: "list_threads",
            description: `List threads. Examples and optional settings mention ${context.join(" ")}.`,
            inputSchema: { type: "object" },
          }, {
            type: "function",
            name: "change_models",
            description: "Change available runtime models and provider settings.",
            inputSchema: { type: "object" },
          }],
        }];
        expect(searchPwrAgentTools(source, "list available runtime models")).toEqual([]);
      },
    ));
  });

  it("preserves decision discovery and model changes when those are requested", () => {
    expect(searchPwrAgentTools(catalog, "show available decision models").map((tool) => tool.name)).toContain("decisions_list");
    expect(searchPwrAgentTools(catalog, "change current thread model settings").map((tool) => tool.name)).toContain("mutate_thread");
    expect(searchPwrAgentTools(catalog, "list github providers").map((tool) => tool.name)).not.toEqual(["list_instance_projects"]);
    expect(searchPwrAgentTools(catalog, "check pull request provider availability").map((tool) => tool.name)).toContain("check_thread_pull_request_status");
    expect(searchPwrAgentTools(catalog, "list pr providers").map((tool) => tool.name))
      .toEqual(expect.arrayContaining([expect.stringMatching(/^list_pull_request/)]));
    expect(searchPwrAgentTools(catalog, "list pull requests provider").map((tool) => tool.name)).toContain("list_pull_requests");
    expect(searchPwrAgentTools(catalog, "list ci providers").map((tool) => tool.name)).toContain("list_ci_runs");
    expect(searchPwrAgentTools(catalog, "list mcp providers").map((tool) => tool.name)).toContain("manage_mcp_connections");
    const checkoutCatalog: DynamicToolSpec[] = [{
      type: "namespace",
      name: "pwragent",
      description: "PwrAgent",
      tools: resolveAgentToolCatalogs({ checkoutHandler: (async () => ({ ok: true as const, data: {} })) as never })
        .flatMap((entry) => entry.dynamicTools.flatMap((spec) => spec.type === "namespace" ? spec.tools : [])),
    }];
    expect(searchPwrAgentTools(checkoutCatalog, "list checkout providers").map((tool) => tool.name)).toContain("resource_checkout_discover");
    expect(searchPwrAgentTools(catalog, "list machines load and backends").map((tool) => tool.name))
      .toEqual(expect.arrayContaining(["list_federation_instances", "list_instance_projects"]));
    expect(searchPwrAgentTools(catalog, "discover local machines, their load, projects, and available backends/models").map((tool) => tool.name))
      .toEqual(expect.arrayContaining(["list_federation_instances", "list_instance_projects"]));
  });

  it("keeps ranked search property reads linear in catalog size and schema reads bounded by limit", () => {
    const count = 240;
    let nameReads = 0;
    let descriptionReads = 0;
    let inputSchemaReads = 0;
    const fixture: DynamicToolSpec[] = [{
      type: "namespace",
      name: "pwragent",
      description: "Fixture",
      tools: Array.from({ length: count }, (_, index) => ({
        type: "function" as const,
        get name() { nameReads++; return `inspect_widget_${index}`; },
        get description() { descriptionReads++; return `Inspect widget ${index} across workspaces.`; },
        get inputSchema() { inputSchemaReads++; return { type: "object" }; },
      })),
    }];
    const results = searchPwrAgentTools(fixture, "inspect widget workspaces", 5);
    expect(results).toHaveLength(5);
    expect(nameReads).toBeLessThanOrEqual(4 * count);
    expect(descriptionReads).toBeLessThanOrEqual(count + 5);
    expect(inputSchemaReads).toBeLessThanOrEqual(5);
  });

  // Ranked results have a bounded JSON budget. A single oversized
  // definition remains callable; further candidates cannot make it larger.
  it("bounds ranked output without truncating any returned definition", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 1_500, max: 12_000 }), { minLength: 3, maxLength: 8 }),
      (sizes) => {
        const source = syntheticCatalog(sizes);
        const results = searchPwrAgentTools(source, "inspect item", 5);
        expect(results.length).toBeGreaterThan(0);
        if (results.length > 1) {
          expect(JSON.stringify({ tools: results }).length).toBeLessThanOrEqual(PWRAGENT_TOOL_SEARCH_RANKED_BUDGET);
        }
        for (const result of results) {
          const index = Number(result.name.split("_").at(-1));
          expect(result.inputSchema).toEqual({ type: "object", description: "x".repeat(sizes[index]) });
        }
      },
    ), { numRuns: 32 });
  });

  it("excludes the next ranked definition when it would exceed the budget by one character", () => {
    fc.assert(fc.property(fc.integer({ min: 500, max: 2_500 }), (firstSize) => {
      const definitions = [firstSize, 0].map((size, index) => ({
        namespace: "pwragent",
        name: `inspect_item_${index}`,
        codeModeName: `pwragent__inspect_item_${index}`,
        description: "Inspect an item.",
        inputSchema: { type: "object", description: "x".repeat(size) },
      }), { numRuns: 32 });
      const secondSize = PWRAGENT_TOOL_SEARCH_RANKED_BUDGET + 1 - JSON.stringify({ tools: definitions }).length;
      const results = searchPwrAgentTools(syntheticCatalog([firstSize, secondSize]), "inspect item", 5);
      expect(results).toEqual([definitions[0]]);
    }), { numRuns: 32 });
  });

  it("preserves every explicitly requested definition despite context, count and size budgets", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 2_000, max: 5_000 }), { minLength: 3, maxLength: 8 }),
      (sizes) => {
        const names = sizes.map((_, index) => `inspect_item_${index}`);
        const results = searchPwrAgentTools(syntheticCatalog(sizes), `available models ${names.join(" ")}`, 1);
        expect(results.map((tool) => tool.name)).toEqual(names);
        expect(results.map((tool) => tool.inputSchema)).toEqual(sizes.map((size) => ({ type: "object", description: "x".repeat(size) })));
      },
    ), { numRuns: 32 });
  });
});
