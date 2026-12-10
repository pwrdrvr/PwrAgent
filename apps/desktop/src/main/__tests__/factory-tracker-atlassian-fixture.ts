import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import type { FactoryAtlassianSessionProvider } from "../factory/factory-tracker-atlassian";

/**
 * An in-memory Atlassian Rovo MCP server for Factory tests. Payload shapes
 * follow what the hosted v2 server returns (`issues.nodes` + `pageInfo`,
 * per-product resource entries for one site, `{ transitions: [...] }`).
 */

export const ACME_SITE = "acme.atlassian.net";
export const ACME_CLOUD_ID = "0f1e2d3c-4b5a-4968-8778-695a4b3c2d1e";

export interface FakeJiraIssue {
  id: string;
  key: string;
  summary: string;
  description?: string;
  status: string;
  category: "new" | "indeterminate" | "done";
  resolution?: string;
  priority?: { id: string; name: string };
  labels?: string[];
  updated?: string;
  issuelinks?: unknown;
  parent?: unknown;
  remoteLinks?: string[];
}

export interface FakeJiraStatus {
  name: string;
  category: "new" | "indeterminate" | "done";
}

export interface FakeRovoOptions {
  connections?: McpConnectionStatus[];
  /** Tool names the server lists; defaults to every tool the adapter uses. */
  tools?: string[];
  issues?: FakeJiraIssue[];
  /** The workflow's statuses; every status is reachable from every other. */
  workflow?: FakeJiraStatus[];
  sites?: Array<{ id: string; url: string; name: string; scopes: string[] }>;
  pageSize?: number;
  projects?: Array<{ key: string; name: string }>;
  spaces?: Array<{ key: string; name: string }>;
  pages?: Record<string, { title: string; body: string }>;
  /** Replace every Jira search response, for pagination shapes the fake does not produce. */
  searchResponse?: (nodes: unknown[]) => unknown;
  /** Make a tool fail with this text. */
  failures?: Record<string, string>;
  /** Called before each tool call returns; may await to interleave. */
  beforeCall?: (name: string, args: Record<string, unknown>) => Promise<void> | void;
  /** Replace a tool's JSON response; return undefined to keep the fake's own. */
  respond?: (name: string, args: Record<string, unknown>) => unknown;
}

export const ROVO_TOOLS = [
  "searchJiraIssuesUsingJql",
  "getJiraIssue",
  "getTransitionsForJiraIssue",
  "transitionJiraIssue",
  "addCommentToJiraIssue",
  "editJiraIssue",
  "createIssueLink",
  "getAccessibleAtlassianResources",
  "getVisibleJiraProjects",
  "getConfluenceSpaces",
  "getConfluencePage",
  "getJiraIssueRemoteIssueLinks",
];

export const DEFAULT_WORKFLOW: FakeJiraStatus[] = [
  { name: "Backlog", category: "new" },
  { name: "To Do", category: "new" },
  { name: "In Progress", category: "indeterminate" },
  { name: "In Review", category: "indeterminate" },
  { name: "Done", category: "done" },
];

export function atlassianConnection(overrides: Partial<McpConnectionStatus> = {}): McpConnectionStatus {
  return {
    id: "atlassian",
    displayName: "Atlassian",
    serverUrl: "https://mcp.atlassian.com/v2/mcp",
    enabled: true,
    configured: true,
    state: "ready",
    authMode: "oauth",
    kind: "remote",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as McpConnectionStatus;
}

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value) }] };
}

function toNode(issue: FakeJiraIssue): Record<string, unknown> {
  return {
    id: issue.id,
    key: issue.key,
    webUrl: `https://${ACME_SITE}/browse/${issue.key}`,
    fields: {
      summary: issue.summary,
      ...(issue.description !== undefined ? { description: issue.description } : {}),
      status: { name: issue.status, statusCategory: { key: issue.category } },
      ...(issue.resolution ? { resolution: { name: issue.resolution } } : {}),
      ...(issue.priority ? { priority: issue.priority } : {}),
      labels: issue.labels ?? [],
      updated: issue.updated ?? "2026-11-02T10:00:00.000+0000",
      issuelinks: issue.issuelinks ?? [],
      ...(issue.parent ? { parent: issue.parent } : {}),
    },
  };
}

export interface FakeRovo {
  provider: FactoryAtlassianSessionProvider;
  issues: Map<string, FakeJiraIssue>;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  opened: number;
  closed: number;
}

export function createFakeRovo(options: FakeRovoOptions = {}): FakeRovo {
  const issues = new Map((options.issues ?? []).map((issue) => [issue.key, { ...issue }]));
  const workflow = options.workflow ?? DEFAULT_WORKFLOW;
  const pageSize = options.pageSize ?? 100;
  const state: FakeRovo = {
    provider: undefined as unknown as FactoryAtlassianSessionProvider,
    issues,
    calls: [],
    opened: 0,
    closed: 0,
  };
  const find = (idOrKey: unknown) => [...issues.values()].find((issue) => issue.id === idOrKey || issue.key === idOrKey);

  async function handle(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    state.calls.push({ name, args });
    await options.beforeCall?.(name, args);
    const failure = options.failures?.[name];
    if (failure) return { isError: true, content: [{ type: "text", text: failure }] };
    const override = options.respond?.(name, args);
    if (override !== undefined) return json(override);
    switch (name) {
      case "getAccessibleAtlassianResources":
        return json(options.sites ?? [
          { id: ACME_CLOUD_ID, url: `https://${ACME_SITE}`, name: "acme", scopes: ["read:confluence-content.all"] },
          { id: ACME_CLOUD_ID, url: `https://${ACME_SITE}`, name: "acme", scopes: ["read:jira-work"] },
        ]);
      case "searchJiraIssuesUsingJql": {
        const all = [...issues.values()];
        const start = typeof args.nextPageToken === "string" ? Number(args.nextPageToken) : 0;
        const page = all.slice(start, start + pageSize);
        const next = start + pageSize < all.length ? String(start + pageSize) : undefined;
        if (options.searchResponse) return json(options.searchResponse(page.map(toNode)));
        return json({
          issues: {
            totalCount: all.length,
            nodes: page.map(toNode),
            pageInfo: { hasNextPage: next !== undefined, ...(next ? { endCursor: next } : {}) },
          },
        });
      }
      case "getJiraIssue": {
        const issue = find(args.issueIdOrKey);
        if (!issue) return { isError: true, content: [{ type: "text", text: "Issue does not exist" }] };
        return json(toNode(issue));
      }
      case "getTransitionsForJiraIssue": {
        const issue = find(args.issueIdOrKey);
        if (!issue) return { isError: true, content: [{ type: "text", text: "Issue does not exist" }] };
        return json({
          transitions: workflow
            .map((status, index) => ({ status, index }))
            .filter(({ status }) => status.name !== issue.status)
            .map(({ status, index }) => ({
              id: String(11 + index * 10),
              name: `Move to ${status.name}`,
              to: { name: status.name, statusCategory: { key: status.category } },
            })),
        });
      }
      case "transitionJiraIssue": {
        const issue = find(args.issueIdOrKey);
        const id = (args.transition as { id?: string } | undefined)?.id;
        const index = workflow.findIndex((_, i) => String(11 + i * 10) === id);
        if (!issue || index < 0) return { isError: true, content: [{ type: "text", text: "Bad transition" }] };
        issue.status = workflow[index]!.name;
        issue.category = workflow[index]!.category;
        return json({ success: true });
      }
      case "editJiraIssue": {
        const issue = find(args.issueIdOrKey);
        const labels = (args.fields as { labels?: string[] } | undefined)?.labels;
        if (!issue) return { isError: true, content: [{ type: "text", text: "Issue does not exist" }] };
        if (labels) issue.labels = [...labels];
        return json({ success: true });
      }
      case "addCommentToJiraIssue":
      case "createIssueLink":
        return json({ success: true });
      case "getVisibleJiraProjects":
        return json({ values: options.projects ?? [{ key: "ACME", name: "Acme Web" }], isLast: true });
      case "getConfluenceSpaces":
        return json({ results: options.spaces ?? [{ key: "PRD", name: "Product" }] });
      case "getConfluencePage": {
        const page = options.pages?.[String(args.pageId)];
        if (!page) return { isError: true, content: [{ type: "text", text: "Page not found" }] };
        return json({ id: args.pageId, title: page.title, body: page.body });
      }
      case "getJiraIssueRemoteIssueLinks": {
        const issue = find(args.issueIdOrKey);
        return json((issue?.remoteLinks ?? []).map((url) => ({ object: { url, title: "link" } })));
      }
      default:
        return { isError: true, content: [{ type: "text", text: `Unknown tool ${name}` }] };
    }
  }

  state.provider = {
    listConnections: async () => options.connections ?? [atlassianConnection()],
    openSession: async ({ signal }) => {
      if (signal.aborted) throw new Error("aborted");
      state.opened += 1;
      return {
        listToolNames: async () => options.tools ?? ROVO_TOOLS,
        callTool: async (name: string, args: Record<string, unknown>) => await handle(name, args),
        close: () => {
          state.closed += 1;
        },
      } as unknown as Awaited<ReturnType<FactoryAtlassianSessionProvider["openSession"]>>;
    },
  };
  return state;
}

export function jiraIssue(overrides: Partial<FakeJiraIssue> & { key: string }): FakeJiraIssue {
  const number = overrides.key.split("-")[1] ?? "1";
  return {
    id: String(10_000 + Number(number)),
    summary: `Acme task ${overrides.key}`,
    status: "To Do",
    category: "new",
    ...overrides,
  };
}

export function blockedByLink(key: string, status: FakeJiraStatus, id = String(10_000 + Number(key.split("-")[1]))) {
  return {
    type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
    inwardIssue: { id, key, fields: { status: { name: status.name, statusCategory: { key: status.category } } } },
  };
}

export function blocksLink(key: string, status: FakeJiraStatus, id = String(10_000 + Number(key.split("-")[1]))) {
  return {
    type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
    outwardIssue: { id, key, fields: { status: { name: status.name, statusCategory: { key: status.category } } } },
  };
}
