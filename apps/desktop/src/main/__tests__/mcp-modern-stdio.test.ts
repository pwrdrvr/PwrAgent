import { setImmediate } from "node:timers/promises";
import Ajv2020 from "ajv/dist/2020.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, JSONRPCRequest, ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";
import { McpModernTransport } from "../mcp-connections/mcp-modern-transport";
import { mcpContextMethods } from "../mcp-connections/mcp-gateway-context";

const events = "io.modelcontextprotocol/events";
const skills = "io.modelcontextprotocol/skills";
const initialize = {
  jsonrpc: "2.0", id: 0, method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: { roots: {} }, clientInfo: { name: "host", version: "1" } },
} as const;
const poll = (id: number, args: unknown): JSONRPCRequest => ({
  jsonrpc: "2.0", method: "tools/call", id, params: { name: "pwragent_events_poll", arguments: args },
});

async function probe() {
  const sent: JSONRPCMessage[] = [];
  const received: JSONRPCMessage[] = [];
  const inner: Transport = {
    async start() {},
    async send(message) { sent.push(message); },
    async close() { this.onclose?.(); },
  };
  let expire!: () => void;
  const host = new McpModernTransport(inner, (timeout) => {
    expire = timeout;
    return () => {};
  });
  host.onmessage = (message) => received.push(message);
  await host.start();
  await host.send(initialize);
  expect(sent).toMatchObject([{ method: "server/discover" }]);
  const id = (sent[0] as JSONRPCRequest).id;
  expect(id).not.toBe(initialize.id);
  const reply = (message: JSONRPCMessage) => inner.onmessage!(message);
  const discover = (capabilities: Record<string, unknown>, supportedVersions = ["2026-07-28"]) =>
    reply({ jsonrpc: "2.0", id, result: { resultType: "complete", supportedVersions, capabilities } });
  return { host, sent, received, id, expire, reply, discover };
}

describe("opt-in MCP discovery", () => {
  it.each([-32601, -32602, -32001, 123, "silent"])("falls back exactly once for legacy response %s", async (code) => {
    const { host, sent, received, id, expire, reply, discover } = await probe();
    if (typeof code === "number") reply({ jsonrpc: "2.0", id, error: { code, message: "Initialize first" } });
    expire();
    expect(host.eventDiscovery).toBe(code === "silent" ? "timed_out" : "legacy");
    discover({ extensions: { [events]: {} } });
    expect(received).toEqual([]);
    const legacy = { jsonrpc: "2.0", id: 0, result: { capabilities: { tools: { listChanged: true } } } } as const;
    reply(legacy);
    const initialized = { jsonrpc: "2.0", method: "notifications/initialized" } as const;
    await host.send(initialized);
    const notification = { jsonrpc: "2.0", method: "notifications/tools/list_changed" } as const;
    reply(notification);
    expect(host.eventDiscovery).toBe(code === "silent" ? "late" : "legacy");
    expect(host.usesModernProtocol).toBe(false);
    expect(sent.slice(1)).toEqual([initialize, initialized]);
    expect(received).toEqual([legacy, notification]);
  });

  it.each([-32020, -32021, -32022, "incompatible"])("never downgrades modern response %s", async (code) => {
    const { sent, received, id, expire, reply, discover } = await probe();
    if (typeof code === "number") reply({ jsonrpc: "2.0", id, error: { code, message: "Bad version" } });
    else discover({}, ["future"]);
    expire();
    expect(sent).toHaveLength(1);
    expect(received).toMatchObject([{ id: 0, error: { code: expect.any(Number) } }]);
  });

  it("ignores a queued timeout and a late discovery reply after close", async () => {
    const { host, sent, received, expire, discover } = await probe();
    await host.close();
    expire();
    discover({});
    expect(sent).toHaveLength(1);
    expect(received).toEqual([]);
  });

  it.each([undefined, false, true])("normalizes optional Skills directoryRead %s and never infers Events", async (directoryRead) => {
    const { sent, received, discover, host, reply, expire } = await probe();
    discover({ tools: {}, resources: {}, extensions: { [skills]: { directoryRead } } });
    expire();
    const initialization = received[0]!;
    if (!("result" in initialization)) throw new Error("Expected an initialization result.");
    const capabilities = initialization.result.capabilities as ServerCapabilities;
    expect(mcpContextMethods(capabilities)).toContain("skills/get");
    expect(mcpContextMethods(capabilities).includes("resources/directory/read")).toBe(directoryRead === true);
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    reply({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    expect(received[1]).toMatchObject({ result: { tools: [] } });
    expect(sent).toHaveLength(2);
  });

  it.each(["later", ""])("lists event tools only after cursor %j, suppressing unsupported subscriptions and unsolicited messages", async (cursor) => {
    const { host, sent, received, discover, reply } = await probe();
    discover({ tools: { listChanged: true }, resources: { subscribe: true }, extensions: { [events]: {} } });
    reply({ jsonrpc: "2.0", method: "notifications/events/event", params: { data: "unrequested" } });
    reply({ jsonrpc: "2.0", method: "roots/list", id: 1 });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    reply({ jsonrpc: "2.0", id: 1, result: { tools: [], nextCursor: cursor } });
    await host.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor } });
    reply({ jsonrpc: "2.0", id: 2, result: { tools: [] } });
    expect(received).toMatchObject([
      { id: 0, result: { capabilities: { tools: {}, resources: {} } } },
      { id: 1, result: { tools: [], nextCursor: cursor } },
      { id: 2, result: { tools: [{ name: "pwragent_events_list" }, { name: "pwragent_events_poll" }] } },
    ]);
    expect(received[0]).not.toHaveProperty("result.capabilities.resources.subscribe");
    expect(sent).toHaveLength(3);
  });

  it("validates each call against its own catalog even if a refresh finishes out of order", async () => {
    const { host, received, discover, reply } = await probe();
    discover({ tools: {} });
    const list = (id: number) => host.send({ jsonrpc: "2.0", id, method: "tools/list" });
    const call = (id: number) => host.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "read" } });
    const catalog = (id: number, type: string) => reply({ jsonrpc: "2.0", id, result: {
      tools: [{ name: "read", inputSchema: { type: "object" }, outputSchema: { type } }],
    } });
    await list(1);
    catalog(1, "integer");
    await call(2);
    await list(3);
    await list(4);
    catalog(4, "string");
    catalog(3, "integer");
    await call(5);
    reply({ jsonrpc: "2.0", id: 5, result: { structuredContent: 7 } });
    reply({ jsonrpc: "2.0", id: 2, result: { structuredContent: 7 } });
    await vi.waitFor(() => expect(received).toHaveLength(6));
    // The first call remains valid. The current schema requires a string.
    expect(received).toContainEqual(expect.objectContaining({ id: 2, result: { structuredContent: { value: 7 } } }));
    expect(received).toContainEqual(expect.objectContaining({ id: 5, error: expect.objectContaining({ code: -32602 }) }));
  });

  it("compiles a large output schema once for concurrent and repeated calls, then replaces it on refresh", async () => {
    const { host, received, discover, reply } = await probe();
    discover({ tools: {} });
    const compile = vi.spyOn(Ajv2020.prototype, "compile");
    const description = "x".repeat(68_000);
    const compilations = () => compile.mock.calls.filter(([schema]) => typeof schema === "object" && schema.description === description);
    const list = async (id: number, type: string) => {
      await host.send({ jsonrpc: "2.0", id, method: "tools/list" });
      reply({ jsonrpc: "2.0", id, result: { tools: [
        { name: "read", inputSchema: { type: "object" }, outputSchema: { type, description } },
      ] } });
    };
    const call = async (id: number) => {
      await host.send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "read" } });
      reply({ jsonrpc: "2.0", id, result: { structuredContent: 7 } });
    };
    try {
      await list(1, "integer");
      await Promise.all([call(2), call(3)]);
      await call(4);
      await vi.waitFor(() => expect(received).toHaveLength(5));
      expect(compilations()).toHaveLength(1);
      expect(received.slice(2).every((message) => "result" in message)).toBe(true);
      await list(5, "string");
      await call(6);
      await vi.waitFor(() => expect(received.at(-1)).toMatchObject({ id: 6, error: { code: -32602 } }));
      expect(compilations()).toHaveLength(2);
    } finally {
      compile.mockRestore();
    }
  });

  it.each(["cancel", "close"])("prevents dispatch on %s while preparing a validator", async (action) => {
    const { host, sent, received, discover, reply } = await probe();
    discover({ tools: {} });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    reply({ jsonrpc: "2.0", id: 1, result: { tools: [
      { name: "write", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
    ] } });
    const writing = host.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "write" } });
    if (action === "close") await host.close();
    else await host.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    await writing;
    expect(sent).toMatchObject([{ method: "server/discover" }, { method: "tools/list" }]);
    expect(received).toHaveLength(2);
  });

  it.each(["cancel", "close"])("retires validation in flight on %s", async (action) => {
    const { host, received, discover, reply } = await probe();
    discover({ tools: {} });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    reply({ jsonrpc: "2.0", id: 1, result: {
      tools: [{ name: "read", inputSchema: { type: "object" }, outputSchema: { type: "integer" } }],
    } });
    await host.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read" } });
    reply({ jsonrpc: "2.0", id: 2, result: { structuredContent: 7 } });
    if (action === "close") await host.close();
    else await host.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } });
    await setImmediate();
    expect(received).toHaveLength(2);
  });

  it("supports Events-only servers and rejects malformed calls before writing", async () => {
    const { host, sent, received, discover } = await probe();
    discover({ extensions: { [events]: {} } });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(received[1]).toMatchObject({ result: { tools: [{ name: "pwragent_events_list" }, { name: "pwragent_events_poll" }] } });
    for (const [args, field] of [
      [{ maxEvents: 101 }, "maxEvents"], [{ cursor: 1 }, "cursor"], [{ filter: {} }, "filter"], [{ _meta: {} }, "_meta"],
      [{ maxAgeMs: -1 }, "maxAgeMs"], [{ arguments: [] }, "arguments"], [{ name: "" }, "name"],
    ] as const) {
      const id = received.length;
      await host.send(poll(id, { name: "event", ...args }));
      expect(received[id]).toMatchObject({ id, error: { code: -32602, message: expect.stringContaining(field) } });
    }
    expect(sent).toHaveLength(1);
  });

  it.each([
    { cursor: 3 },
    { nextPollMs: -1 },
    { resultType: "input_required" },
    { events: [{ name: "another", eventId: "a", timestamp: "2026-12-01T00:00:00Z", data: {} }] },
    { events: [{ name: "wanted", eventId: "a", timestamp: "2026-12-01T00:00:00Z", data: { value: "x".repeat(262144) } }] },
  ])("rejects malformed or oversized event batch %# without advancing or polling again", async (patch) => {
    const { host, sent, received, discover, reply } = await probe();
    discover({ extensions: { [events]: {} } });
    await host.send(poll(1, { name: "wanted", cursor: "prior" }));
    reply({ jsonrpc: "2.0", id: 1, result: { events: [], cursor: "next", hasMore: true, nextPollMs: 0, truncated: false, ...patch } });
    expect(received[1]).toMatchObject({ id: 1, error: { code: -32603 } });
    expect(sent).toHaveLength(2);
  });

  it("suggests a smaller batch only for a poll, because a list has no batch size", async () => {
    const { host, received, discover, reply } = await probe();
    discover({ extensions: { [events]: {} } });
    const big = "x".repeat(262144);
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pwragent_events_list" } });
    reply({ jsonrpc: "2.0", id: 1, result: { events: [{
      name: "wanted", description: big, delivery: ["poll"], inputSchema: { type: "object" }, payloadSchema: {},
    }] } });
    await host.send(poll(2, { name: "wanted" }));
    reply({ jsonrpc: "2.0", id: 2, result: {
      events: [{ name: "wanted", eventId: "a", timestamp: "2026-12-01T00:00:00Z", data: { big } }],
      cursor: null, hasMore: false, nextPollMs: 0, truncated: false,
    } });
    expect(received[1]).toMatchObject({ id: 1, error: { message: expect.not.stringContaining("smaller") } });
    expect(received[2]).toMatchObject({ id: 2, error: { message: expect.stringContaining("smaller maxEvents") } });
  });

  it("returns a missing poll cursor as null in both result representations", async () => {
    const { host, received, discover, reply } = await probe();
    discover({ extensions: { [events]: {} } });
    await host.send(poll(1, { name: "wanted" }));
    const batch = { events: [], hasMore: false, nextPollMs: 100, truncated: false };
    reply({ jsonrpc: "2.0", id: 1, result: batch });
    const expected = { ...batch, cursor: null };
    expect(received[1]).toMatchObject({ id: 1, result: {
      structuredContent: expected, content: [{ type: "text", text: JSON.stringify(expected) }],
    } });
  });

  it.each([undefined, -1, 0, 150])("normalizes modern catalog freshness %s without Events", async (ttlMs) => {
    const { host, received, discover, reply } = await probe();
    discover({ tools: {} });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    reply({ jsonrpc: "2.0", id: 1, result: { tools: [], ttlMs } });
    expect(received[1]).toMatchObject({ result: { ttlMs: Math.max(0, ttlMs ?? 0) } });
  });

  it("forwards SDK progress tokens independently of validated list and poll arguments", async () => {
    const { host, sent, discover } = await probe();
    discover({ extensions: { [events]: {} } });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "pwragent_events_list", _meta: { progressToken: 0 },
    } });
    await host.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "pwragent_events_poll", arguments: { name: "wanted" }, _meta: { progressToken: "read" },
    } });
    expect(sent.slice(1)).toMatchObject([
      { method: "events/list", params: { _meta: { progressToken: 0 } } },
      { method: "events/poll", params: { name: "wanted", _meta: { progressToken: "read" } } },
    ]);
  });

  it("retires a queued Events reply if the caller cancels during progress delivery", async () => {
    const { host, received, discover, reply } = await probe();
    discover({ extensions: { [events]: {} } });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "pwragent_events_list", _meta: { progressToken: 1 },
    } });
    reply({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 1, progress: 1 } });
    reply({ jsonrpc: "2.0", id: 1, result: { events: [] } });
    await host.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
    expect(received.slice(1)).toMatchObject([{ method: "notifications/progress" }]);
  });

  it.each([false, 0, null, "text", [1], { field: 1 }].map((value) => ({ value })))("preserves unschematized JSON tool value $value", async ({ value }) => {
    const { host, received, discover, reply } = await probe();
    discover({ tools: {} });
    await host.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read" } });
    reply({ jsonrpc: "2.0", id: 1, result: { structuredContent: value } });
    const expected = value && typeof value === "object" && !Array.isArray(value) ? value : { value };
    expect(received[1]).toEqual({ jsonrpc: "2.0", id: 1, result: { structuredContent: expected } });
  });

  it.each([4, 8, 16])("correlates %i reversed polls with one request per read even with more pages", async (size) => {
    const { host, sent, received, discover, reply } = await probe();
    discover({ extensions: { [events]: {} } });
    for (let id = 1; id <= size; id++) {
      await host.send(poll(id, { name: String(id), arguments: { filter: id }, maxAgeMs: 0, maxEvents: 100 }));
    }
    for (let id = size; id >= 1; id--) {
      const batch = {
        events: [{ eventId: "a", name: String(id), data: { id }, timestamp: "2026-12-01T00:00:00Z" }],
        cursor: String(id), hasMore: true, nextPollMs: 0, truncated: false,
      };
      reply({ jsonrpc: "2.0", id, result: batch });
      expect(received.at(-1)).toMatchObject({ id, result: { structuredContent: batch } });
      expect(sent[id]).toMatchObject({ id, method: "events/poll", params: { cursor: null, arguments: { filter: id }, maxAgeMs: 0 } });
    }
    expect(sent).toHaveLength(size + 1);
    expect(received).toHaveLength(size + 1);
  });
});
