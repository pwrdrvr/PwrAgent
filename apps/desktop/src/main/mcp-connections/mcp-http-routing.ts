import type { JSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";

export class McpRoutingError extends Error {}

type HeaderField = { name: string; type: "string" | "boolean" | "integer" };
export type McpHeaderBinding = { key: string; parent?: number; field?: HeaderField };

type Path = { key: string; parent?: Path; index?: number };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const fieldName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const dataKeywords = new Set(["default", "examples", "enum", "const"]);
const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/**
 * Only properties reached entirely through literal property names have a
 * stable route. Check the other subschemas too, but never interpret examples,
 * property names or default values as annotations. Null rejects this tool.
 */
export function mcpHeaderBindings(inputSchema: unknown): McpHeaderBinding[] | null {
  const bindings: McpHeaderBinding[] = [];
  const seen = new Set<string>();
  // A path shared by many annotated properties is represented once, both
  // in the catalog budget and when extracting values from an invocation.
  function bind(path: Path, field: HeaderField): void {
    const suffix: Path[] = [];
    for (let step: Path | undefined = path; step && step.index === undefined; step = step.parent) suffix.push(step);
    for (let i = suffix.length - 1; i >= 0; i--) {
      const step = suffix[i];
      step.index = bindings.length;
      bindings.push({ key: step.key, parent: step.parent?.index, field: i === 0 ? field : undefined });
    }
  }

  const stack: { value: unknown; path?: Path; reachable: boolean }[] = [{ value: inputSchema, reachable: true }];
  while (stack.length) {
    const { value, path, reachable } = stack.pop()!;
    if (Array.isArray(value)) {
      for (const child of value) stack.push({ value: child, reachable: false });
      continue;
    }
    if (!object(value)) continue;
    if (Object.hasOwn(value, "x-mcp-header")) {
      const name = value["x-mcp-header"];
      const type = value.type;
      if (!reachable || !path || typeof name !== "string" || !fieldName.test(name)
        || seen.has(name.toLowerCase()) || (type !== "string" && type !== "integer" && type !== "boolean")) {
        return null;
      }
      seen.add(name.toLowerCase());
      bind(path, { name, type });
    }
    for (const [key, child] of Object.entries(value)) {
      if (dataKeywords.has(key) || !child || typeof child !== "object") continue;
      if (schemaMaps.has(key) && object(child)) {
        const literal = reachable && key === "properties";
        for (const [property, schema] of Object.entries(child)) {
          stack.push({ value: schema, path: literal ? { key: property, parent: path } : undefined, reachable: literal });
        }
      } else {
        stack.push({ value: child, reachable: false });
      }
    }
  }
  return bindings;
}

function fieldValue(value: string): string {
  if (value !== value.trim() || /[^\t\x20-\x7e]/.test(value)
    || (value.startsWith("=?base64?") && value.endsWith("?="))) {
    return "=?base64?" + Buffer.from(value, "utf8").toString("base64") + "?=";
  }
  return value;
}

/** Use the very same request and pinned schema as the body being dispatched. */
export function mcpRoutingHeaders(request: JSONRPCRequest, bindings: readonly McpHeaderBinding[] = []): Headers {
  const { method, params } = request;
  const headers = new Headers({
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Method": method,
  });
  if (method === "tools/call" || method === "prompts/get" || method === "resources/read") {
    const name = method === "resources/read" ? params?.uri : params?.name;
    if (typeof name !== "string") throw new McpRoutingError("Missing MCP request name or URI.");
    headers.set("Mcp-Name", fieldValue(name));
  }
  if (method !== "tools/call") return headers;
  const values: unknown[] = [];
  for (const { key, parent, field } of bindings) {
    const container = parent === undefined ? params?.arguments : values[parent];
    const value = object(container) && Object.hasOwn(container, key) ? container[key] : undefined;
    values.push(value);
    if (!field || value == null) continue;
    if (field.type === "integer" ? !Number.isSafeInteger(value) : typeof value !== field.type) {
      throw new McpRoutingError("Invalid value for a routed MCP tool argument. The tool was not called.");
    }
    headers.set("Mcp-Param-" + field.name, fieldValue(String(value)));
  }
  return headers;
}

/** The authenticated HTTP layer can add credentials but cannot override routing. */
export function isMcpRoutingHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "content-type" || lower === "accept" || lower === "last-event-id"
    || lower === "mcp-protocol-version" || lower === "mcp-session-id" || lower === "mcp-method"
    || lower === "mcp-name" || lower.startsWith("mcp-param-");
}
