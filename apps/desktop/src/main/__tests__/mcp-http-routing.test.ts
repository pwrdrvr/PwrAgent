import { expect, it, vi } from "vitest";
import type { JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { createRemoteHeadersFetch } from "../mcp-connections/mcp-http-headers";
import { mcpHeaderBindings, mcpRoutingHeaders } from "../mcp-connections/mcp-http-routing";
import { createMcpSafeFetch } from "../mcp-connections/mcp-safe-fetch";

function route(value: unknown = "Region", type = "string") {
  return { type, "x-mcp-header": value };
}
function schema(properties: Record<string, unknown>) {
  return { type: "object", properties };
}
function request(method: string, name: string, args: Record<string, unknown> = {}): JSONRPCRequest {
  return { jsonrpc: "2.0", id: 4, method, params: { name, uri: "data://" + name, arguments: args } };
}

it("allows only unique HTTP tokens on primitive schemas reached through properties", () => {
  for (const name of ["", "bad\r", "a\nb", "a b", "x:", "quote\"", "☁", 1, true, null]) {
    expect(mcpHeaderBindings(schema({ region: route(name) }))).toBeNull();
  }
  for (const type of ["number", "object", "array", "null"]) {
    expect(mcpHeaderBindings(schema({ region: route("Region", type) }))).toBeNull();
  }
  for (const key of ["anyOf", "allOf", "oneOf", "prefixItems"]) {
    expect(mcpHeaderBindings({ [key]: [schema({ region: route() })] })).toBeNull();
  }
  for (const key of ["items", "not", "if", "then", "else", "additionalProperties"]) {
    expect(mcpHeaderBindings({ [key]: schema({ region: route() }) })).toBeNull();
  }
  for (const key of ["$defs", "patternProperties", "dependentSchemas"]) {
    expect(mcpHeaderBindings({ [key]: { key: route() } })).toBeNull();
  }
  expect(mcpHeaderBindings(route())).toBeNull();
  expect(mcpHeaderBindings(schema({ prop: route(), other: schema({ prop: route("region") }) }))).toBeNull();
  expect(mcpHeaderBindings(schema({ "x-mcp-header": { type: "string" }, choice: { enum: [route()] } }))).toEqual([]);
});

it("mirrors only exact own property paths, including false, zero and empty strings", () => {
  const bindings = mcpHeaderBindings(schema({ child: schema({ "a.b": route() }) }))!;
  const cases: [Record<string, unknown>, string | null][] = [
    [{ child: { "a.b": "eu" } }, "eu"], [{ child: { "a.b": "" } }, ""],
    [{ child: { "a.b": null } }, null], [{ child: { a: { b: "no" } } }, null],
    [{ child: Object.create({ "a.b": "no" }) }, null], [{ "a.b": "no" }, null],
  ];
  for (const [args, value] of cases) {
    expect(mcpRoutingHeaders(request("tools/call", "tool", args), bindings).get("Mcp-Param-Region")).toBe(value);
  }
  for (const [type, values] of [["integer", [0, 42, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]], ["boolean", [true, false]]] as const) {
    const rules = mcpHeaderBindings(schema({ item: route("Count", type) }))!;
    for (const item of values) {
      expect(mcpRoutingHeaders(request("tools/call", "tool", { item }), rules).get("Mcp-Param-Count")).toBe(String(item));
    }
    for (const item of ["1", {}, [], 1.2, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => mcpRoutingHeaders(request("tools/call", "tool", { item }), rules)).toThrow(/argument/);
    }
  }
});

it("uses the same unambiguous UTF-8 encoding for Mcp-Name and Mcp-Param values", () => {
  const bindings = mcpHeaderBindings(schema({ item: route() }))!;
  for (const item of ["snow 雪", " leading", "trailing\t", "\na\rb", "\x00", "\x7f", "=?base64?YQ==?="]) {
    const encoded = "=?base64?" + Buffer.from(item).toString("base64") + "?=";
    const headers = mcpRoutingHeaders(request("tools/call", item, { item }), bindings);
    expect(headers.get("Mcp-Param-Region")).toBe(encoded);
    expect(headers.get("Mcp-Name")).toBe(encoded);
    expect(mcpRoutingHeaders(request("prompts/get", item)).get("Mcp-Name")).toBe(encoded);
  }
  for (const plain of ["x", "a b", "x\ty", "=?BASE64?YQ==?=", "=?base64?incomplete", "~!"]) {
    expect(mcpRoutingHeaders(request("tools/call", plain)).get("Mcp-Name")).toBe(plain);
  }
  expect(mcpRoutingHeaders(request("resources/read", "item")).get("Mcp-Name")).toBe("data://item");
  for (const method of ["tools/list", "resources/list", "skills/get", "server/discover", "events/poll"]) {
    const headers = mcpRoutingHeaders(request(method, "name", { item: "unused" }), bindings);
    expect(headers.has("Mcp-Name") || headers.has("Mcp-Param-Region")).toBe(false);
  }
});

it("keeps computed routes and authentication paired on same-origin POST redirects", async () => {
  const seen: Headers[] = [];
  const origin = "https://fixture.invalid";
  const hop = createRemoteHeadersFetch(async (_url, init) => {
    seen.push(new Headers(init?.headers));
    return seen.length === 1 ? new Response(null, { status: 307, headers: { location: "/next" } }) : new Response(null);
  }, origin, async () => ({
    Authorization: "Bearer configured", "MCP-NAME": "other", "Mcp-Method": "tools/list",
    "Mcp-Param-region": "other", "Mcp-Param-Extra": "unexpected", Accept: "text/plain", "Content-Type": "text/plain",
  }));
  const headers = mcpRoutingHeaders(request("tools/call", "fixture", { id: "eu" }), mcpHeaderBindings(schema({ id: route() }))!);
  headers.set("Authorization", "Bearer oauth");
  headers.set("Mcp-Protocol-Version", "2026-07-28");
  await createMcpSafeFetch({ fetchFn: hop })(origin + "/first", { method: "POST", headers, body: "{}" });
  expect(seen).toHaveLength(2);
  for (const sent of seen) expect([...sent.entries()]).toEqual([...headers.entries()]);
});

it.each([301, 302, 303])("does not turn a routed MCP POST into a GET at a %s redirect", async (status) => {
  const fetchFn = vi.fn(async () => new Response(null, { status, headers: { location: "/next" } }));
  const headers = mcpRoutingHeaders(request("tools/call", "fixture", { id: "eu" }), mcpHeaderBindings(schema({ id: route() }))!);
  headers.set("Mcp-Protocol-Version", "2026-07-28");
  await expect(createMcpSafeFetch({ fetchFn })("https://fixture.invalid/mcp", { method: "POST", headers, body: "{}" }))
    .rejects.toThrow(/redirect/);
  expect(fetchFn).toHaveBeenCalledOnce();
});

it("does not discard a deep unrouted schema or expand a shared prefix for every route", () => {
  let nested: unknown = { type: "string" };
  for (let i = 0; i < 150; i++) nested = schema({ child: nested });
  expect(mcpHeaderBindings(nested)).toEqual([]);
  const long = "slot".repeat(5_000);
  const routed = schema({ [long]: schema(Object.fromEntries(Array.from({ length: 200 }, (_, i) => [i, route("Slot" + i)]))) });
  // The serialized catalog is small but repeating the prefix in a flat
  // route table would exceed the entire metadata limit for the client.
  const bindings = mcpHeaderBindings(routed)!;
  expect(JSON.stringify(bindings).length).toBeLessThan(50_000);
  const args = { [long]: { 0: "west", 199: "east" } };
  const headers = mcpRoutingHeaders(request("tools/call", "routed", args), bindings);
  expect(headers.get("Mcp-Param-Slot0")).toBe("west");
  expect(headers.get("Mcp-Param-Slot199")).toBe("east");
});
