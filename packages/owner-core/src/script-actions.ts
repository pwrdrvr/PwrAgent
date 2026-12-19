import type { ScriptActionCall, ScriptServiceRequest, ScriptServices } from "@pwragent/shared/script-services";
import { parseOpenAIDecisionInputSchema, validateOpenAIDecisionInput } from "@pwragent/shared/openai-decisions";
import type { ScriptData } from "@pwragent/shared/scripts";
import { scriptPin, versionNumber } from "./script-selection";

function check(test: unknown): asserts test {
  if (!test) throw new Error("Invalid script service request or declaration");
}

function fields(value: unknown, allowed: string[]): asserts value is ScriptData {
  check(value && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).every(key => allowed.includes(key)));
}

function name(value: unknown): asserts value is string {
  check(typeof value === "string" && /^[a-z][a-z0-9_-]{0,62}$/.test(value));
}

function key(value: unknown): asserts value is string {
  check(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value));
}

function schema(value: unknown, input = false) {
  const parsed = parseOpenAIDecisionInputSchema(value);
  check(parsed.ok && (!input || parsed.value.type === "object"));
  return parsed.value;
}

export function scriptServices(value: unknown): ScriptServices {
  fields(value, ["actions", "objectVersion"]);
  check(Array.isArray(value.actions) && value.actions.length > 0 && value.actions.length <= 32
    && Buffer.byteLength(JSON.stringify(value)) <= 16_384);
  if (value.objectVersion !== undefined) versionNumber(value.objectVersion);
  const names = new Set<string>();
  for (const action of value.actions) {
    fields(action, ["name", "description", "inputSchema", "outputSchema", "expose"]);
    name(action.name);
    check(!names.has(action.name));
    names.add(action.name);
    check(action.description === undefined || (typeof action.description === "string" && action.description.length <= 512));
    check(action.expose === undefined || (Array.isArray(action.expose)
      && action.expose.every(item => ["mcp", "workflow", "api"].includes(item))
      && new Set(action.expose).size === action.expose.length));
    schema(action.inputSchema, true);
    schema(action.outputSchema);
  }
  return structuredClone(value) as ScriptServices;
}

export function scriptServiceRequest(value: unknown): ScriptServiceRequest {
  const common = ["slug", "scope", "revision", "op"];
  check(value && typeof value === "object");
  const request = value as ScriptData;
  switch (request.op) {
    case "list":
      fields(request, [...common, "after"]);
      if (request.after !== undefined) key(request.after);
      break;
    case "call":
    case "create":
      fields(request, [...common, "action", "key", ...(request.op === "call" ? ["args"] : [])]);
      name(request.action);
      if (request.key !== undefined) key(request.key);
      if (request.op === "call") check(request.args && typeof request.args === "object" && !Array.isArray(request.args));
      break;
    case "inspect":
    case "destroy":
      fields(request, [...common, "key"]);
      key(request.key);
      break;
    case "rotate":
    case "disable":
    case "delete":
      fields(request, [...common, "id"]);
      check(typeof request.id === "string" && /^[a-f0-9-]{36}$/.test(request.id));
      break;
    default: throw new Error("Unknown script service operation");
  }
  check(typeof request.slug === "string" && (request.scope === "agent" || request.scope === "profile")
    && scriptPin(request).revision);
  return structuredClone(request) as ScriptServiceRequest;
}

export type ScriptSurface = "owner" | "workflow" | "mcp" | "api";

export function declaredAction(services: ScriptServices | undefined, surface: ScriptSurface, call: Pick<ScriptActionCall, "action" | "key">) {
  const action = services?.actions.find(item => item.name === call.action);
  if (!action || (surface !== "owner" && !action.expose?.includes(surface))) throw new Error("Script action unavailable");
  if ((call.key !== undefined) !== (services?.objectVersion !== undefined)) throw new Error("Invalid object key");
  if (call.key !== undefined) key(call.key);
  return action;
}

export function validateAction(services: ScriptServices, surface: ScriptSurface, call: ScriptActionCall) {
  const action = declaredAction(services, surface, call);
  if (!validateOpenAIDecisionInput(schema(action.inputSchema, true), call.args).ok
    || Buffer.byteLength(JSON.stringify(call.args)) > 32_000) throw new Error("Invalid script action arguments");
  return action;
}

export type ScriptObjectState = { version: number; state: ScriptData };

/** Only the validated return envelope may advance state. Never persist a partial migration. */
export async function runAction(
  services: ScriptServices, action: ScriptServices["actions"][number], call: ScriptActionCall, prior: ScriptObjectState | undefined,
  execute: (input: ScriptData) => Promise<unknown>,
) {
  const version = services.objectVersion;
  let state = prior?.state ?? {};
  function readState(result: ScriptData): ScriptData {
    const next = result.state;
    check(next && typeof next === "object" && !Array.isArray(next)
      // The next QuickJS input wraps state two levels below the root.
      && validateOpenAIDecisionInput(undefined, { object: { state: next } }).ok
      && Buffer.byteLength(JSON.stringify(next)) <= 32_768);
    return next as ScriptData;
  }
  if (version && prior && prior.version !== version) {
    if (prior.version > version) throw new Error("Cannot downgrade a script object");
    const migrated = await execute({
      action: "$migrate", args: { version }, object: { key: call.key, version: prior.version, state },
    });
    fields(migrated, ["state"]);
    state = readState(migrated);
  }
  const result = await execute({
    action: call.action, args: call.args, ...(version ? { object: { key: call.key, version, state } } : {}),
  });
  fields(result, version ? ["state", "value"] : ["value"]);
  if (!validateOpenAIDecisionInput(schema(action.outputSchema), result.value).ok) throw new Error("Invalid script action result");
  return { value: result.value, next: version ? { version, state: readState(result) } : undefined };
}
