// A stdio MCP server that answers the Linear tools Factory reads, for E2E only.
//
// Seeded as a local command connection named "Linear" by
// `seedFakeLinearMcp` in factory-board.ts. It serves one team, AST, with more
// active projects than the Factory project picker's search threshold, plus one
// completed project that Factory must drop. Projects page 20 at a time so the
// cursor path runs too.
//
// `--log <file>` appends one line per launch and request, so a test that
// never sees Linear data can tell whether PwrAgent started the server at all.
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");

const logIndex = process.argv.indexOf("--log");
const logFile = logIndex === -1 ? undefined : process.argv[logIndex + 1];
function log(entry) {
  if (!logFile) return;
  try {
    appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...entry })}\n`);
  } catch {
    // A diagnostic log never fails the server.
  }
}
log({ event: "start", cwd: process.cwd() });
process.on("exit", (code) => log({ event: "exit", code }));

const PAGE_SIZE = 20;
const TEAM = { id: "team-ast", key: "AST", name: "Aster Engineering" };
const PROJECT_NAMES = [
  "Archive Tools", "Billing", "Cartography", "Dormer", "Echo", "Fjord", "Garnet", "Harbor", "Iris", "Juniper",
  "Kestrel", "Lumen", "Mesa", "Nimbus", "Onyx", "Pylon", "Quill", "Rgit", "Sable", "Tern", "Umber",
  "Vesper", "Willow", "Xenon", "Yarrow", "Zephyr", "Alder", "Basalt", "Cobalt", "Delta", "Ember",
];
const PROJECTS = [
  // Matches the seeded repository's folder name, so Factory offers it.
  { id: "project-aster", name: "Aster", identifier: "AST-APP", status: { type: "started" } },
  ...PROJECT_NAMES.map((name, index) => ({
    id: `project-${index}`,
    name,
    identifier: `AST-${index}`,
    status: { type: index % 3 === 0 ? "planned" : "started" },
  })),
  { id: "project-retired", name: "Retired Portal", identifier: "AST-OLD", status: { type: "completed" } },
];

const objectSchema = { type: "object", additionalProperties: true };
const TOOLS = ["list_teams", "list_projects", "list_issues", "list_issue_statuses"].map((name) => ({
  name,
  description: `E2E fake Linear ${name}.`,
  inputSchema: objectSchema,
}));

function page(items, args) {
  const start = Number.parseInt(typeof args?.cursor === "string" ? args.cursor : "0", 10) || 0;
  const end = start + PAGE_SIZE;
  return {
    nodes: items.slice(start, end),
    hasNextPage: end < items.length,
    ...(end < items.length ? { cursor: String(end) } : {}),
  };
}

function callTool(name, args) {
  switch (name) {
    case "list_teams":
      return { teams: [TEAM], hasNextPage: false };
    case "list_projects": {
      const team = typeof args?.team === "string" ? args.team.toLowerCase() : "";
      const projects = team === "ast" || team === TEAM.id || team === TEAM.name.toLowerCase() ? PROJECTS : [];
      const { nodes, ...rest } = page(projects, args);
      return { projects: nodes, ...rest };
    }
    case "list_issues":
      return { issues: [], hasNextPage: false };
    case "list_issue_statuses":
      return {
        statuses: [
          { id: "status-backlog", name: "Backlog", type: "backlog" },
          { id: "status-todo", name: "Todo", type: "unstarted" },
          { id: "status-progress", name: "In Progress", type: "started" },
          { id: "status-done", name: "Done", type: "completed" },
        ],
      };
    default:
      return undefined;
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  log({ event: "message", method: request.method, id: request.id, tool: request.params?.name });
  if (request.id === undefined) return;

  const response = { jsonrpc: "2.0", id: request.id };
  if (request.method === "initialize") {
    response.result = {
      protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-linear-e2e", version: "1" },
    };
  } else if (request.method === "ping") {
    response.result = {};
  } else if (request.method === "tools/list") {
    response.result = { tools: TOOLS };
  } else if (request.method === "tools/call") {
    const payload = callTool(request.params?.name, request.params?.arguments);
    response.result = payload === undefined
      ? { isError: true, content: [{ type: "text", text: `Unknown tool ${request.params?.name}.` }] }
      : { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
  } else {
    response.error = { code: -32601, message: `Unsupported method ${request.method}.` };
  }
  process.stdout.write(`${JSON.stringify(response)}\n`);
});
