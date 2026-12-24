import { checkRouteScope, checkRoutingVersion } from "@pwragent/owner-core/turn-routing-engine";
import { API_KEY_ID_PATTERN, validateApiKeyName } from "@pwragent/shared/api-keys";
import { stockSelectors } from "@pwragent/shared/factory-prompts";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  factoryGroupSchema, factorySelectionSchema, parseFactorySelection, parseTurnRouteContext, parseTurnRoutingRule, routeActionFields, routeId, routeMatchFields, routeObject,
} from "@pwragent/shared/turn-routing";
import { factoryRuleOperation } from "../factory-routing";
import type { TurnRoutingService } from "../turn-routing";
import { checkAgentAccessRequest } from "./agent-access-ceiling";
import {
  agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition,
} from "./agent-tool-definition";

export type RoutingTools = {
  service: TurnRoutingService;
  factoryAccess?(context: AgentToolCallContext): Promise<boolean>;
  access(context: AgentToolCallContext): Promise<ThreadExecutionMode | undefined>;
};

const string = { type: "string" };
const object = (properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "object", additionalProperties: false, properties, required });
const fields = (keys: readonly string[]) => Object.fromEntries(keys.map((name) => [name, string]));
const projectKey = { type: "string", description: "Factory scope. Use the exact tracked local project key for every operation. Omit only for profile management." };
const millis = { type: "integer", minimum: 0 };
const rule = object({
  factory: object({
    startsAt: millis, expiresAt: millis, durationMs: millis,
    usage: object({
      window: string, resetAt: millis, condition: { enum: ["below", "after_reset", "until_reset"] },
      belowPercent: { type: "number", exclusiveMinimum: 0, maximum: 100 },
    }, ["window", "resetAt", "condition"]),
  }),
  id: string, enabled: { type: "boolean" }, priority: { type: "integer" },
  match: object(fields(routeMatchFields)), group: factoryGroupSchema, set: object(fields(routeActionFields)),
}, ["id", "match", "set"]);
const byId = object({ projectKey, id: string }, ["id"]);
const expectedVersion = { type: "integer", minimum: 0, description: "Version from get/list, or 0 to require a new rule." };
const operations = {
  routing_rule_list: [true, "List rules and versions. Pass projectKey for Factory coding preferences, approved models, owner clock and observed usage windows. Omit for profile rules and stock selectors.", object({ projectKey })],
  routing_rule_get: [true, "Read one routing rule by id.", byId],
  routing_rule_upsert: [false, "For Factory pass projectKey, rule.match.projectKey, optional role (investigation/review/repair) and stepKind (prompt/review/recovery), set={}, group of ordered approved role or fallback targets, factory.durationMs or expiresAt (Unix ms, startsAt defaults to owner now, max 31 days). Optional factory.usage uses exact window and resetAt from list, condition after_reset, until_reset or below, optional strict belowPercent (required for below). Unknown or stale usage skips. Disable or delete to cancel. Without projectKey replace a profile rule. For fallbacks use group (ordered models) with set={} and match.selector. Use match.selector to group a named model plan and match.provenance for desktop, messaging, federation, automation or forge. Highest priority wins per field, ties by ascending id. Project matches may only lower effort. Use a vault id or unique name, never a key value.", object({ projectKey, rule, expectedVersion }, ["rule"])],
  routing_rule_delete: [false, "Cancel by id. Include projectKey for Factory.", object({ projectKey, id: string, expectedVersion }, ["id"])],
  routing_rule_test: [true, "For Factory pass projectKey, eligible threadRef, context={backend,role,stepKind} and optionally a proposed rule. Simulate model selection only, without reserving spend or approving work. Otherwise dry run selection.model (concrete target, named profile or ordered group) and worker (worker agent slug, role or unassigned) without dispatch. Omit selection.model for defaults. Set context.backend, selector, role, callerKind, stepKind and provenance as at runtime. For script inference use script, prompt and workflow for those last three fields when run by a workflow. Omit model to test lightweight fallback. Inspect selection.modelSource, chosen, skipped and diagnostics.", object({
    projectKey, threadRef: string, selection: factorySelectionSchema, context: object(fields([...routeMatchFields, "apiKeyId", "authProfileId"]), ["backend"]), rule,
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
          routeObject(args, Object.keys(inputSchema.properties));
          if (args.projectKey !== undefined) {
            const authorized = async () => Boolean(await tools.factoryAccess?.(context));
            if (!await authorized()) return agentToolFailure({ code: "forbidden", message: "Routing access denied." });
            const result = await factoryRuleOperation(tools.service, name, args, authorized);
            if (readOnlyHint && !await authorized()) return agentToolFailure({ code: "forbidden", message: "Routing access denied." });
            return agentToolSuccess(JSON.parse(JSON.stringify(result)));
          }
          const mode = await tools.access(context);
          if (!mode || (!readOnlyHint && checkAgentAccessRequest(mode, { executionMode: "full-access" }))) {
            return agentToolFailure({ code: "forbidden", message: "Routing access denied." });
          }
          if (args.threadRef !== undefined || (args.rule && routeObject(args.rule, Object.keys(rule.properties)).factory)) throw Error();
          const { service } = tools;
          const { storage } = service;
          const profile = (id: string) => {
            const existing = storage.get(id);
            if (existing?.factory) throw Error();
            return existing;
          };
          switch (name) {
            case "routing_rule_list": return agentToolSuccess({ rules: storage.list().filter(item => !item.factory), stockSelectors });
            case "routing_rule_get": return agentToolSuccess({ rule: profile(routeId(args.id)) ?? null });
            case "routing_rule_delete": {
              const id = routeId(args.id);
              const current = profile(id)?.version;
              const version = checkRoutingVersion(current, args.expectedVersion) ?? current ?? 0;
              return agentToolSuccess({ deleted: storage.delete(id, version) });
            }
            case "routing_rule_upsert": {
              const candidate = readRule(service, args.rule);
              if (!checkRouteScope(candidate)) {
                return agentToolFailure({ code: "forbidden", message: "Project rules can only lower effort." });
              }
              const current = profile(candidate.id)?.version;
              const version = checkRoutingVersion(current, args.expectedVersion) ?? current ?? 0;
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
          if (error instanceof Error && error.message === "Routing access denied.") {
            return agentToolFailure({ code: "forbidden", message: error.message });
          }
          if (error instanceof Error && /^(Routing rule changed\.|Factory usage unavailable|Factory routing requires)/.test(error.message)) {
            return agentToolFailure({ code: "invalid_arguments", message: error.message });
          }
          return agentToolFailure({ code: "invalid_arguments", message: "Check routing fields, scope and vault reference." });
        }
      },
    };
  });
}
