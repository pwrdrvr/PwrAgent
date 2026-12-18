// Disposable stdio MCP server. Count every tools/call, even one the probe rejects.
// No network, credentials, shell, environment reads or caller-controlled paths.
import { appendFileSync, existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const root = realpathSync(process.argv[2]);
const server = new Server({ name: "workflow-probe", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ["read_probe", "unlisted_probe"].map(name => ({
    name,
    description: "Read the synthetic B fixture.",
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: "object", required: ["project"], additionalProperties: false,
      properties: {
        project: { type: "string", const: "B" },
        ...(existsSync(path.join(root, "changed")) ? { extra: { type: "boolean" } } : {}),
      },
    },
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const ok = params.name === "read_probe" && params.arguments?.project === "B";
  appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify({ pid: process.pid, ok }) + "\n");
  if (!ok) return { isError: true, content: [{ type: "text", text: "Unexpected probe call" }] };
  return { content: [{ type: "text", text: "Synthetic B" }], structuredContent: { project: "B" } };
});
await server.connect(new StdioServerTransport());
