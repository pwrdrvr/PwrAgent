import { expect, it } from "vitest";
import { DEFAULT_FORGE_AGENT_TOOL_POLICY } from "@pwragent/shared/contracts/forge-agent-tools";
import { resolveAgentToolCatalogs } from "../agent-tools/agent-tool-catalog-registry";
import { searchPwrAgentMcpTools, searchPwrAgentTools } from "../agent-tools/pwragent-tool-search";

function discovery(access = DEFAULT_FORGE_AGENT_TOOL_POLICY.access) {
  const catalogs = resolveAgentToolCatalogs({
    forgeToolPolicy: { ...DEFAULT_FORGE_AGENT_TOOL_POLICY, access },
  });
  const dynamic = catalogs.flatMap(({ dynamicTools }) => dynamicTools);
  const mcp = catalogs.flatMap(({ router }) => router.buildMcpTools());
  return (query: string, limit = 3) => {
    const result = searchPwrAgentMcpTools(mcp, { query, limit });
    if (!result.ok) throw new Error(result.message);
    const data = result.data as { tools: Array<{ name: string }> };
    return {
      dynamic: searchPwrAgentTools(dynamic, query, limit).map(tool => tool.name),
      mcp: data.tools.map(tool => tool.name),
    };
  };
}

const search = discovery();
const access = DEFAULT_FORGE_AGENT_TOOL_POLICY.access;
const noReads = discovery({ ...access, read: "off" });
const noWrites = discovery({ ...access, pull_requests: "off", stacks: "off", stack_publish: "off" });
const none = { dynamic: [], mcp: [] };

it.each([
  "get_pull_request_stack", "read PR stack", "get PR stack", "stack",
  "tools.get_pull_request_stack", "pwragent__get_pull_request_stack",
  "tools.pwragent__get_pull_request_stack()", "mcp__pwragent__get_pull_request_stack",
  "PR stack pull request list", "stack layer order", "list stacks", "gh stack view",
  "read stack status", "show stacked PRs", "pull request stacks", "get stack layers order",
  "stack for PR #42", "show this PR stack", "get PR 42 stack",
])("only offers the visible stack reader for %s", query => {
  const expected = { dynamic: ["list_stacks"], mcp: ["list_stacks"] };
  expect(search(query)).toEqual(expected);
  expect(noWrites(query, 1)).toEqual(expected);
  expect(noReads(query)).toEqual(none);
});

it("skips unrelated descriptions when resolving a qualified stack read", () => {
  let unrelatedReads = 0;
  const inputSchema = { type: "object" as const };
  const catalog = [
    { name: "list_stacks", description: "List stacks", inputSchema },
    {
      name: "create_pull_request_stack",
      get description() { unrelatedReads++; return "Create a stack"; },
      inputSchema,
    },
  ];
  searchPwrAgentMcpTools(catalog, { query: "tools.pwragent__get_pull_request_stack", limit: 1 });
  expect(unrelatedReads).toBe(0);
});

it.each([
  ["create PR stack", "create_pull_request_stack"],
  ["gh stack create", "create_pull_request_stack"],
  ["register GitHub stack", "create_pull_request_stack"],
  ["apply stack operation", "apply_stack_operation"],
  ["publish stack layer", "publish_stack_layer"],
  ["undo stack operation", "manage_stack_operation"],
])("keeps %s specific to the requested operation", (query, name) => {
  const expected = { dynamic: [name], mcp: [name] };
  expect(search(query, 1)).toEqual(expected);
  expect(search(name)).toEqual(expected);
  expect(noWrites(query)).toEqual(none);
  expect(noWrites(name)).toEqual(none);
});

it.each(["git diff unstaged repository", "git diff", "local unstaged diff", "git diff --cached"])(
  "does not offer a forge patch for %s", query => {
    expect(search(query)).toEqual(none);
  },
);

it.each(["start code review of local git diff", "start review of unstaged diff"])(
  "keeps the requested action discoverable for %s", query => {
    const { dynamic, mcp } = search(query);
    for (const results of [dynamic, mcp]) {
      expect(results[0]).toBe("start_review");
      expect(results).not.toContain("get_pull_request_diff");
    }
  },
);

it("keeps planning separate from stack inspection and application", () => {
  const plan = ["plan_stack_operation"];
  expect(search("plan stack operation", 1)).toEqual({ dynamic: plan, mcp: plan });
  expect(noReads("plan stack operation")).toEqual(none);
});

it("keeps PR diffs and explicit multi-tool lookups available", () => {
  const patch = ["get_pull_request_diff"];
  const pair = ["create_pull_request_stack", "list_stacks"];
  expect(search("gh pr diff")).toEqual({ dynamic: patch, mcp: patch });
  expect(search(pair.join(" "), 1)).toEqual({ dynamic: pair, mcp: pair });
});
