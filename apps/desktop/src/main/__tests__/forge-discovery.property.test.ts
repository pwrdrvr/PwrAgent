import fc from "fast-check";
import { expect, it } from "vitest";
import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";
import { AgentToolMcpServer } from "../agent-tools/agent-tool-mcp-server";
import { DEFAULT_FORGE_AGENT_TOOL_POLICY } from "@pwragent/shared/contracts/forge-agent-tools";
import { resolveAgentToolCatalogs, resolveParentMcpLookup } from "../agent-tools/agent-tool-catalog-registry";
import { searchPwrAgentMcpTools, searchPwrAgentTools } from "../agent-tools/pwragent-tool-search";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function probe(size: number, query: string, enabled: boolean) {
  let reads = 0;
  const names = Array.from({ length: size }, (_, i) => `other_${i}`);
  names.push("merge_factory_pr", "create_pull_request_stack");
  if (enabled) names.push("create_pull_request", "merge_pull_request");
  const catalog: DynamicToolSpec[] = [{
    type: "namespace", name: "pwragent", description: "Fixture",
    tools: names.map(name => ({
      type: "function" as const, name, inputSchema: { type: "object" },
      get description() { reads++; return "Fixture"; },
    })),
  }];
  const result = searchPwrAgentTools(catalog, query).map(tool => tool.name);
  return { reads, result };
}

it("does not suggest stack creation when ordinary PR creation is hidden", () => {
  expect(probe(1, "gh pr create", false).result).toEqual([]);
});

it("does not suggest a Factory merge when the PR merge tool is hidden", () => {
  expect(probe(1, "gh pr merge", false).result).toEqual([]);
});

it("does not load stack schemas or score unrelated descriptions for exact PR creation", () => {
  expect(probe(240, "create_pull_request", true)).toEqual({ reads: 1, result: ["create_pull_request"] });
});

it("preserves ordered exact names copied from guidance with sentence punctuation", () => {
  const query = "tools.pwragent__merge_pull_request, create_pull_request.";
  expect(probe(2, query, true).result).toEqual(["merge_pull_request", "create_pull_request"]);
});

it("keeps explicit forge requests scoped to available operations as the catalog changes", () => {
  fc.assert(fc.property(
    fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
    fc.constantFrom("create", "merge"),
    fc.constantFrom("gh pr ", "glab mr ", "", "tools.pwragent__"),
    (states, action, prefix) => {
      const name = `${action}_pull_request`;
      const query = prefix + (prefix.endsWith(" ") ? action : name);
      for (const enabled of states) {
        expect(probe(4, query, enabled).result).toEqual(enabled ? [name] : []);
      }
    },
  ), { numRuns: dstRunCount(10) });
});

it("keeps disabled PR writes out of both discovery routes without losing stack reads", () => {
  const policy = DEFAULT_FORGE_AGENT_TOOL_POLICY;
  const catalogs = resolveAgentToolCatalogs({
    forgeToolPolicy: { ...policy, access: { ...policy.access, pull_requests: "off", approve_merge: "off" } },
  });
  const mcp = catalogs.flatMap(({ router }) => router.buildMcpTools());
  const dynamic = catalogs.flatMap(({ dynamicTools }) => dynamicTools);
  for (const query of ["merge_pull_request", "gh pr create", "glab mr merge"]) {
    expect.soft(searchPwrAgentTools(dynamic, query).map(tool => tool.name)).toEqual([]);
    const result = searchPwrAgentMcpTools(mcp, { query });
    if (!result.ok) throw new Error(result.message);
    const data = result.data as { tools: Array<{ name: string }>; noMatchReason?: string };
    expect.soft(data.tools.map(tool => tool.name)).toEqual([]);
    expect.soft(data.noMatchReason).toBeDefined();
  }
  expect(searchPwrAgentTools(dynamic, "list stacks")[0]?.name).toBe("list_stacks");
});

// A read completed before release can report the live catalog. Once a
// lookup resumes after release it must not supply guidance for that session.
async function race(scheduler: fc.Scheduler) {
  let released = false;
  let closedDuringLookup = false;
  const server = new AgentToolMcpServer({
    resolveCallContext: () => undefined,
    resolveCatalogs: async () => {
      await scheduler.schedule(Promise.resolve(), "catalog");
      closedDuringLookup = released;
      return resolveParentMcpLookup("orientation", undefined).filter(({ id }) => id === "forge");
    },
    isToolAdvertised: async name => {
      await scheduler.schedule(Promise.resolve(), name);
      closedDuringLookup ||= released;
      return true;
    },
  });
  try {
    const session = await server.registerClient({ backend: "claude", threadId: "test", sessionRegistration: true });
    const read = session.readCapabilityOrientation!();
    const close = scheduler.schedule(Promise.resolve(), "release").then(() => {
      released = true;
      session.releaseSessionRegistration!();
    });
    let done = false;
    const both = Promise.all([read, close]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [hint] = await both;
    if (closedDuringLookup) expect(hint).toBeUndefined();
    else expect(hint).toContain("get_pull_request");
  } finally {
    await server.close();
  }
}

it("discards forge guidance when the session closes during catalog resolution", () =>
  race(fc.schedulerFor([2, 1, 3, 4, 5])));

it("fences orientation across session release and visibility checks", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), race), { numRuns: dstRunCount(5) });
});
