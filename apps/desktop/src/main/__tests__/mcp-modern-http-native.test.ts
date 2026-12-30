import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it, vi } from "vitest";
import { McpDiscovery, mcpDiscoveryContext } from "../mcp-connections/mcp-discovery";
import { createRemoteMcpTransport, listUpstreamTools } from "../mcp-connections/mcp-modern-transport";

const clients: Client[] = [];
afterEach(async () => { for (const client of clients.splice(0)) await client.close(); });

function tool(name: string, route?: string) {
  return { name, inputSchema: { type: "object", properties: {
    note: { type: "string", ...(route ? { "x-mcp-header": route } : {}) },
  } } };
}

function reply(id: JSONRPCRequest["id"], result: unknown) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

async function nativeClient(answer: (request: JSONRPCRequest, headers: Headers) => Response | Promise<Response>) {
  const client = new Client({ name: "Fixture", version: "1" });
  clients.push(client);
  const transport = await createRemoteMcpTransport(new URL("https://fixture.invalid/mcp"), async (_url, init) => {
    const request = JSON.parse(String(init?.body)) as JSONRPCRequest;
    if (request.method === "server/discover") {
      return reply(request.id, { supportedVersions: ["2026-07-28"], capabilities: { tools: {}, resources: {}, prompts: {} } });
    }
    return await answer(request, new Headers(init?.headers));
  }, "Fixture", new AbortController().signal);
  await client.connect(transport);
  return client;
}

it.each(["older", "newer"])("exposes only the current HTTP catalog when the %s listing finishes first", async (first) => {
  const reads = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let count = 0;
  const headers: Headers[] = [];
  const client = await nativeClient(async ({ id, method }, sent) => {
    if (method === "tools/list") {
      const index = count++;
      await reads[index].promise;
      return reply(id, { tools: [tool("echo", index === 1 ? "New" : undefined)] });
    }
    headers.push(sent);
    return reply(id, { content: [] });
  });
  const older = listUpstreamTools(client).then(() => "listed", () => "superseded");
  const newer = listUpstreamTools(client);
  expect(count).toBe(2);
  if (first === "older") {
    reads[0].resolve();
    await older;
    reads[1].resolve();
  } else {
    reads[1].resolve();
    await newer;
    reads[0].resolve();
  }
  expect(await older).toBe("superseded");
  expect((await newer).tools).toMatchObject([tool("echo", "New")]);
  await client.callTool({ name: "echo", arguments: { note: "routed" } });
  expect(headers.map((item) => item.get("Mcp-Param-New"))).toEqual(["routed"]);
});

it("keeps the previous tail until a complete replacement, even after a failed or abandoned refresh", async () => {
  const pages = [
    { tools: [tool("head")], nextCursor: "opaque" },
    { tools: [tool("tail", "Keep")] },
    { tools: [tool("head", "First")], nextCursor: "opaque" },
    { tools: [{ name: "broken" }] },
    { tools: [tool("head", "Second")], nextCursor: "opaque" },
    { tools: [tool("head", "Last")], nextCursor: "opaque" },
    { tools: [tool("new-tail")] },
  ];
  const routes: (string | null)[][] = [];
  const client = await nativeClient(({ id, method }, headers) => {
    if (method === "tools/list") return reply(id, pages.shift());
    routes.push(["Keep", "First", "Second", "Last"].map((key) => headers.get("Mcp-Param-" + key)));
    return reply(id, { content: [] });
  });
  const next = () => listUpstreamTools(client, { cursor: "opaque" });
  const call = (name: string) => client.callTool({ name, arguments: { note: name } });
  await listUpstreamTools(client);
  await next();
  await listUpstreamTools(client);
  await call("tail");
  await call("head");
  await expect(next()).rejects.toThrow("Invalid MCP tool list");
  await call("tail");
  await listUpstreamTools(client);
  await call("tail");
  await call("head");
  await listUpstreamTools(client);
  await call("tail");
  await next();
  await expect(call("tail")).rejects.toThrow();
  await call("head");
  expect(routes).toEqual([
    ["tail", null, null, null], [null, "head", null, null],
    ["tail", null, null, null], ["tail", null, null, null], [null, null, "head", null],
    ["tail", null, null, null], [null, null, null, "head"],
  ]);
});

it("does not restore a retired header when a native caller abandons a partial refresh", async () => {
  const pages = [
    { tools: [tool("echo", "Retired")] },
    { tools: [tool("echo")], nextCursor: "opaque" },
    { tools: [tool("other")], nextCursor: "opaque" },
  ];
  const routes: (string | null)[] = [];
  const client = await nativeClient(({ id, method }, headers) => {
    if (method === "tools/list") return reply(id, pages.shift());
    routes.push(headers.get("Mcp-Param-Retired"));
    return reply(id, { content: [] });
  });
  await listUpstreamTools(client);
  await listUpstreamTools(client);
  const call = () => client.callTool({ name: "echo", arguments: { note: "body only" } });
  await call();
  await listUpstreamTools(client);
  await expect(call()).rejects.toThrow(/List this server/);
  expect(routes).toEqual([null]);
});

it("never posts a stale bridge cursor into a newer listing with the same opaque cursor", async () => {
  const cursors: unknown[] = [];
  const client = await nativeClient(({ id, params }) => {
    cursors.push(params?.cursor);
    return reply(id, params?.cursor === undefined ? { tools: [], nextCursor: "" } : { tools: [tool("tail")] });
  });
  const list = async (parentDiscoveryId: string, cursor?: string) => {
    const read = new McpDiscovery("fixture", Date.now() + 5_000, undefined, { operation: "tools/list", parentDiscoveryId });
    try {
      return await mcpDiscoveryContext.run(read, () => listUpstreamTools(client, { cursor }));
    } finally {
      read.close();
    }
  };
  await list("older");
  await list("newer");
  await expect(list("older", "")).rejects.toThrow(/catalog changed/);
  expect((await list("newer", "")).tools).toMatchObject([{ name: "tail" }]);
  expect(cursors).toEqual([undefined, undefined, ""]);
});

it("does not let a native list, prompt or resource token report progress to a simultaneous tool", async () => {
  const pending = Promise.withResolvers<Response>();
  const progress = vi.fn();
  const meta: unknown[] = [];
  let active: JSONRPCRequest | undefined;
  const client = await nativeClient((request) => {
    const { id, method, params } = request;
    if (method === "tools/call") {
      active = request;
      return pending.promise;
    }
    const result = method === "tools/list" ? { tools: [tool("echo")] }
      : method === "prompts/get" ? { messages: [] } : { contents: [] };
    if (!active) return reply(id, result);
    meta.push(params?._meta);
    const notification = { jsonrpc: "2.0", method: "notifications/progress", params: {
      progressToken: String(active.id), progress: 1, message: "another request",
    } };
    return new Response([notification, { jsonrpc: "2.0", id, result }].map((entry) =>
      "data: " + JSON.stringify(entry) + "\n\n").join(""), { headers: { "content-type": "text/event-stream" } });
  });
  await listUpstreamTools(client);
  const call = client.callTool({ name: "echo" }, undefined, { onprogress: progress });
  if (!active) throw new Error("Expected an in-flight tool.");
  const _meta = { progressToken: String(active.id), "example.com/scope": "keep" };
  await client.readResource({ uri: "data://sample", _meta });
  await client.getPrompt({ name: "sample", _meta });
  await listUpstreamTools(client, { _meta });
  pending.resolve(reply(active.id, { content: [] }));
  await call;
  expect(progress).not.toHaveBeenCalled();
  expect(meta).toHaveLength(3);
  for (const value of meta) {
    expect(value).not.toHaveProperty("progressToken");
    expect(value).toMatchObject({ "example.com/scope": "keep" });
  }
});
