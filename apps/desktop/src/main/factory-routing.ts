import { checkRouteScope, checkRoutingVersion } from "@pwragent/owner-core/turn-routing-engine";
import {
  parseFactorySelection, parseTurnRouteContext, parseTurnRoutingRule, routeId, routeObject, type FactoryRoutingResult,
} from "@pwragent/shared/turn-routing";
import type { TurnRoutingService } from "./turn-routing";

// The settings editor manages named selectors only. Leave unrelated profile
// rules and credential routing to the existing full-access routing tools.
export async function factoryRouting(service: TurnRoutingService, request: unknown): Promise<FactoryRoutingResult> {
  const input = routeObject(request, ["action", "rule", "id", "context", "expectedVersion", "selection"]);
  const store = service.storage;
  const editableVersion = (id: string) => {
    const previous = store.get(id);
    if (previous && (!previous.match.selector || previous.set.apiKeyId || previous.set.authProfileId)) {
      throw new Error("This rule is managed outside the selector editor.");
    }
    // Protect the scope check against another owner replacing this selector
    // with a credential or non-selector rule before the write lock is held.
    return checkRoutingVersion(previous?.version, input.expectedVersion) ?? previous?.version ?? 0;
  };
  const candidate = () => {
    const rule = parseTurnRoutingRule(input.rule);
    if (!rule.match.selector || !checkRouteScope(rule) || rule.set.apiKeyId || rule.set.authProfileId) {
      throw new Error("Expected a named selector within the allowed routing scope.");
    }
    return rule;
  };
  let decision;
  let snapshot;
  switch (input.action) {
    case "list": break;
    case "delete": {
      const id = routeId(input.id);
      store.delete(id, editableVersion(id));
      break;
    }
    case "upsert": {
      const rule = candidate();
      store.upsert(rule, editableVersion(rule.id));
      break;
    }
    case "preview": {
      const proposed = input.rule === undefined ? undefined : { ...candidate(), version: 0 };
      if (proposed) editableVersion(proposed.id);
      snapshot = store.list();
      const selection = input.selection === undefined ? undefined : parseFactorySelection(input.selection);
      decision = await service.preview(parseTurnRouteContext(input.context), proposed, snapshot, selection);
      break;
    }
    default: throw new Error("Invalid selector action.");
  }
  const recent = input.action === "list" ? store.recentSelections?.() : undefined;
  return { ...(recent?.length ? { recent } : {}), rules: (snapshot ?? store.list()).filter(rule => rule.match.selector && !rule.set.apiKeyId && !rule.set.authProfileId), decision };
}
