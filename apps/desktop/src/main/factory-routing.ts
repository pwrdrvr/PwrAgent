import { checkRouteScope } from "@pwragent/owner-core/turn-routing-engine";
import {
  parseTurnRouteContext, parseTurnRoutingRule, routeId, routeObject, type FactoryRoutingResult,
} from "@pwragent/shared/turn-routing";
import type { TurnRoutingService } from "./turn-routing";

// The settings editor manages named selectors only. Leave unrelated profile
// rules and credential routing to the existing full-access routing tools.
export async function factoryRouting(service: TurnRoutingService, request: unknown): Promise<FactoryRoutingResult> {
  const input = routeObject(request, ["action", "rule", "id", "context", "expectedVersion"]);
  const store = service.storage;
  const editable = (id: string) => {
    const previous = store.get(id);
    if (previous && (!previous.match.selector || previous.set.apiKeyId || previous.set.authProfileId)) {
      throw new Error("This rule is managed outside the selector editor.");
    }
  };
  const candidate = () => {
    const rule = parseTurnRoutingRule(input.rule);
    if (!rule.match.selector || !checkRouteScope(rule) || rule.set.apiKeyId || rule.set.authProfileId) {
      throw new Error("Expected a named selector within the allowed routing scope.");
    }
    editable(rule.id);
    return rule;
  };
  let decision;
  let snapshot;
  switch (input.action) {
    case "list": break;
    case "delete": {
      const id = routeId(input.id);
      editable(id);
      service.assertVersion(id, input.expectedVersion);
      store.delete(id);
      break;
    }
    case "upsert": {
      const rule = candidate();
      service.assertVersion(rule.id, input.expectedVersion);
      store.upsert(rule);
      break;
    }
    case "preview":
      snapshot = store.list();
      decision = await service.preview(parseTurnRouteContext(input.context),
        input.rule === undefined ? undefined : { ...candidate(), version: 0 }, snapshot);
      break;
    default: throw new Error("Invalid selector action.");
  }
  return { rules: (snapshot ?? store.list()).filter(rule => rule.match.selector && !rule.set.apiKeyId && !rule.set.authProfileId), decision };
}
