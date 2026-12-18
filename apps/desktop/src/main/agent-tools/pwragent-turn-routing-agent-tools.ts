import { checkRouteScope, checkRoutingVersion } from "@pwragent/owner-core/turn-routing-engine";
import { API_KEY_ID_PATTERN, validateApiKeyName } from "@pwragent/shared/api-keys";
import { stockSelectors } from "@pwragent/shared/factory-prompts";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  factoryGroupSchema, factorySelectionSchema, parseFactorySelection, parseTurnRouteContext, parseTurnRoutingRule, routeActionFields, routeId, routeMatchFields, routeObject,
} from "@pwragent/shared/turn-routing";
import type { TurnRoutingService } from "../turn-routing";
import { checkAgentAccessRequest } from "./agent-access-ceiling";
import {
  agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition,
} from "./agent-tool-definition";

export type RoutingTools = {
  service: TurnRoutingService;
  access(context: AgentToolCallContext): Promise<ThreadExecutionMode | undefined>;
};

const string = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", additionalProperties: false, properties, required });
const fields = (keys: readonly string[]) => Object.fromEntries(keys.map((name) => [name, string]));
const rule = object({
  id: string, enabled: { type: "boolean" }, priority: { type: "integer" },
  match: object(fields(routeMatchFields)), group: factoryGroupSchema, set: object(fields(routeActionFields)),
}, ["id", "match", "set"]);
const byId = object({ id: string }, ["id"]);
const expectedVersion = { type: "integer", minimum: 0, description: "Version from get/list, or 0 to require a new rule." };
const operations = {
  routing_rule_list: [true, "List profile rules and versions plus stock selectors, prompt names and caller context for routing_rule_test. Use prompt_template_get to inspect a template.", object({})],
  routing_rule_get: [true, "Read one routing rule by id.", byId],
  routing_rule_upsert: [false, "Replace a profile rule. For fallbacks use group (ordered models) with set={} and match.selector. Use match.selector to group a named model plan and match.provenance for desktop, messaging, federation, automation or forge. Highest priority wins per field, ties by ascending id. Project matches may only lower effort. Use a vault id or unique name, never a key value.", object({ rule, expectedVersion }, ["rule"])],
  routing_rule_delete: [false, "Delete a profile routing rule by id.", object({ id: string, expectedVersion }, ["id"])],
  routing_rule_test: [true, "Dry run selection.model (concrete target, named profile or ordered group) and worker (worker agent slug, role or unassigned) without dispatch. Omit selection.model for defaults. Set context.backend, selector, role, callerKind, stepKind and provenance as at runtime. For script inference use script, prompt and workflow for those last three fields when run by a workflow. Omit model to test lightweight fallback. Inspect selection.modelSource, chosen, skipped and diagnostics.", object({
    selection: factorySelectionSchema, context: object(fields([...routeMatchFields, "apiKeyId", "authProfileId"]), ["backend"]), rule,
  }, ["context"])],
} as const;

function readRule(service: TurnRoutingService, value: unknown) {
  const input = routeObject(value, Object.keys(rule.properties));
  const set = routeObject(input.set, routeActionFields);
  if (typeof set.apiKeyId === "string" && !API_KEY_ID_PATTERN.test(set.apiKeyId)) {
    const name = set.apiKeyId.trim().toLowerCase();
    const keys = service.vault?.readApiKeyRecords().filter((record) => record.name.trim().toLowerCase() === name);
    if (keys?.length !== 1 || validateApiKeyName(set.apiKeyId, keys[0].provider, [])) {
      throw new Error("Unknown or ambiguous key.");
    }
    return parseTurnRoutingRule({ ...input, set: { ...set, apiKeyId: keys[0].id } });
  }
  return parseTurnRoutingRule(input);
}

export function buildTurnRoutingTools(tools: RoutingTools): AgentToolDefinition[] {
  return (Object.keys(operations) as (keyof typeof operations)[]).map((name) => {
    const [readOnlyHint, description, inputSchema] = operations[name];
    return {
      namespace: PWRAGENT_TOOL_NAMESPACE, name, inputSchema, description, deferLoading: true,
      annotations: { readOnlyHint },
      dispatch: async (args, context) => {
        try {
          const mode = await tools.access(context);
          if (!mode || (!readOnlyHint && checkAgentAccessRequest(mode, { executionMode: "full-access" }))) {
            return agentToolFailure({ code: "forbidden", message: "Routing access denied." });
          }
          routeObject(args, Object.keys(inputSchema.properties));
          const { service } = tools;
          const { storage } = service;
          switch (name) {
            case "routing_rule_list": return agentToolSuccess({ rules: storage.list(), stockSelectors });
            case "routing_rule_get": return agentToolSuccess({ rule: storage.get(routeId(args.id)) ?? null });
            case "routing_rule_delete": {
              const id = routeId(args.id);
              const version = checkRoutingVersion(storage.get(id)?.version, args.expectedVersion);
              return agentToolSuccess({ deleted: storage.delete(id, version) });
            }
            case "routing_rule_upsert": {
              const candidate = readRule(service, args.rule);
              if (!checkRouteScope(candidate)) {
                return agentToolFailure({ code: "forbidden", message: "Project rules can only lower effort." });
              }
              const version = checkRoutingVersion(storage.get(candidate.id)?.version, args.expectedVersion);
              return agentToolSuccess({ rule: storage.upsert(candidate, version) });
            }
            case "routing_rule_test": {
              const candidate = args.rule === undefined ? undefined : { ...readRule(service, args.rule), version: 0 };
              const selection = args.selection === undefined ? undefined : parseFactorySelection(args.selection);
              const context = parseTurnRouteContext(args.context);
              if (selection && (context.selector || context.apiKeyId || context.authProfileId)) throw Error();
              const preview = await service.preview(context, candidate, undefined, selection);
              // A no-op route can share the original object. Keep both values
              // independent for in-process callers that redact repeated refs.
              return agentToolSuccess(JSON.parse(JSON.stringify(preview)));
            }
          }
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("Routing rule changed.")) {
            return agentToolFailure({ code: "invalid_arguments", message: error.message });
          }
          return agentToolFailure({ code: "invalid_arguments", message: "Check routing fields, scope and vault reference." });
        }
      },
    };
  });
}
