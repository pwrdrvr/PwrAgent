// Benchmark-only stdio server for an immutable source snapshot.
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

if (!process.argv[2]) throw new Error("Pass the source snapshot directory.");
const root = await realpath(process.argv[2]);
const cli = fileURLToPath(new URL("../../../scripts/token-miser-benchmark/file-map.mjs", import.meta.url));
const run = promisify(execFile);
const server = new McpServer({ name: "file-navigation", version: "0.1.0" });

server.registerTool("file_outline", {
  description: "Map a JS/TS file to qualified symbol names and inclusive line ranges. Optionally filter by a name substring, then use Read for selected bodies.",
  inputSchema: {
    path: z.string(),
    query: z.string().optional(),
    offset: z.number().int().nonnegative().optional(),
  },
}, async (input) => {
  const file = await realpath(path.resolve(root, input.path));
  const relative = path.relative(root, file);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new Error("File is outside the snapshot.");
  }
  const args = [cli, file];
  if (input.query !== undefined) args.push("--query", input.query);
  if (input.offset !== undefined) args.push("--offset", String(input.offset));
  const { stdout } = await run(process.execPath, args, { timeout: 10000, maxBuffer: 8192 });
  return { content: [{ type: "text", text: stdout }] };
});

await server.connect(new StdioServerTransport());
