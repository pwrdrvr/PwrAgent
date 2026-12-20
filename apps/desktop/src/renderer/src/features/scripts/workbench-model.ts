import type { ScriptCapabilities, ScriptData, ScriptScope } from "@pwragent/shared/scripts";
import type {
  ScriptDraft, ScriptPublication, ScriptSummary, ScriptWorkbenchRequest, ScriptWorkbenchResponse, WritableScope,
} from "@pwragent/shared/script-workbench";

export type Detail = Extract<ScriptWorkbenchResponse, { op: "get" }>;
export type ReadRequest = ScriptWorkbenchRequest & (
  | { op: "get" | "list" | "history" | "runs" | "access" | "sdk" | "connector" }
  | { op: "services"; request: { op: "list" } }
);
export type Fields = Omit<ScriptDraft, "inputSchema" | "capabilities" | "services"> & {
  scope: WritableScope; schema: string; grants: string; actions: string;
};
export const json = (data: unknown) => JSON.stringify(data, null, 2);
export const scopeNames = { agent: "Agent", profile: "Profile", repository: "Repository", builtin: "Built-in" };
export const canWrite = (scope: ScriptScope): scope is WritableScope => scope === "agent" || scope === "profile";

export function publication({ slug, scope, version, revision, sourceHash }: ScriptSummary): ScriptPublication {
  return { slug, scope, version, revision, sourceHash };
}

export function fields(detail?: Detail): Fields {
  const item = detail?.item;
  return {
    name: item?.name ?? "", slug: item?.slug ?? "", description: item?.description ?? "",
    scope: item?.scope === "profile" ? "profile" : "agent",
    source: detail?.source ?? "export default async function(ctx) {\n  return ctx.input\n}\n",
    schema: json(item?.inputSchema ?? {}), grants: json(item?.capabilities ?? {}),
    actions: item?.services ? json(item.services) : "", timeoutMs: item?.timeoutMs ?? 30_000,
  };
}

export function parseObject(text: string, field: string): ScriptData {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Keep the user's input local. */ }
  throw Error(field + " must be a JSON object.");
}

export function definition(form: Fields): ScriptDraft {
  const { scope: _scope, schema, grants, actions, ...draft } = form;
  const capabilities = parseObject(grants, "Permissions");
  if (capabilities.tools !== undefined && (!Array.isArray(capabilities.tools)
    || capabilities.tools.some(tool => typeof tool !== "string"))) throw Error("Use an array of tool names.");
  if (capabilities.connectorGrants !== undefined && (!Array.isArray(capabilities.connectorGrants)
    || capabilities.connectorGrants.some(g => !g || typeof g.connectionId !== "string"
      || typeof g.toolName !== "string" || typeof g.schemaRevision !== "string"))) throw Error("Check the connector grants.");
  return {
    ...draft, name: draft.name || draft.slug, inputSchema: parseObject(schema, "Input schema"),
    capabilities, ...(actions.trim() ? { services: parseObject(actions, "Services") as ScriptDraft["services"] } : {}),
  };
}

export function effects(c: ScriptCapabilities) {
  return [
    ...(c.tools ?? []), ...(c.kv ? ["Write key-value state"] : []), ...(c.scripts ? ["Run nested scripts"] : []),
    ...(c.decisions ? ["Invoke decisions · may incur charges"] : []),
    ...(c.agentPrompt ? ["Send model prompts · may incur charges"] : []),
    ...(c.connectorGrants ?? []).map(g => g.connectionId + " / " + g.toolName + " · " + g.schemaRevision),
  ];
}

// One contiguous replacement, bounded even for entirely different 128 KiB sources.
export function changes(from: string, to: string) {
  const a = from.split("\n");
  const b = to.split("\n");
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let end = 0;
  while (a.length - end > start && b.length - end > start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  return { line: start + 1, removed: a.slice(start, a.length - end), added: b.slice(start, b.length - end) };
}

export function filterScripts(items: ScriptSummary[], search: string) {
  const needle = search.trim().toLowerCase();
  return needle ? items.filter(item => [item.slug, item.name, item.description]
    .some(text => text.toLowerCase().includes(needle))) : items;
}

export const counterExample = {
  source: "export default function(ctx) {\n  const n = (ctx.input.object.state.n ?? 0) + 1\n  return { value: { n }, state: { n } }\n}",
  actions: json({
    objectVersion: 1, actions: [{
      name: "increment", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object", properties: { n: { type: "integer" } } }, expose: ["api"],
    }],
  }),
};
