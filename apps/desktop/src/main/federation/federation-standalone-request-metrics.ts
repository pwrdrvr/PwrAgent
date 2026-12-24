import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import type { FederationNavigationPageRequest, FederationNavigationPageResult } from "@pwragent/shared/contracts/navigation";
import type { FederationRouteResult } from "./federation-router";
import { safeNavigationDiagnosticTrigger } from "../../shared/navigation-diagnostic-cause";

// Only the standalone router has method strings and navigation page patches.
// Return bounded labels. No request body goes into the native session metrics.
export function standaloneRequestMetrics(request: FederationRequestEnvelope, result: FederationRouteResult) {
  const method = requestMethods.has(request.method) ? request.method : "other";
  const attributes = result.status !== "rejected" && method === "backend.getNavigationQueryPage"
    ? navigationSpanAttributes(request, result) : [];
  return { method, mode: requestMode(method, request, result), attributes };
}

const requestMethods = new Set(["operatorRequests.list", "operatorRequests.listPending", "operatorRequests.markSeen",
  "operatorRequests.reply", "resourceCheckouts.authority.v2", "backend.getNavigationQueryPage", "backend.readThread"]);

const navigationKinds = new Set(["directory-index", "directory", "lens", "children", "group-members", "exact",
  "search", "messaging-threads", "messaging-projects", "model-inventory", "star-map", "star-map-geometry"]);
const navigationReasons = new Set(["demand", "refresh", "continuation", "rebaseline", "pins"]);

function navigationSpanAttributes(request: FederationRequestEnvelope, result: FederationRouteResult) {
  const kvString = (key: string, value: string) => [key, value] as const;
  const input = request.params as FederationNavigationPageRequest | undefined;
  const kind = input?.query?.kind;
  const reason = input?.readReason;
  const trigger = safeNavigationDiagnosticTrigger(input?.diagnostic?.trigger)
    ?? (reason && navigationReasons.has(reason) ? reason : "other");
  const attrs = [kvString("navigation.query", kind && navigationKinds.has(kind) ? kind : "other"),
    kvString("navigation.trigger", trigger)];
  const page = result.status === "handled" ? result.response?.result as FederationNavigationPageResult | undefined : undefined;
  if (page) {
    attrs.push(kvString("navigation.reply", page.unchanged || page.rangeUnchanged ? "unchanged"
      : page.ownerPagePatch?.base !== undefined ? "delta" : "full"),
    kvString("navigation.metadata", page.ownerPagePatch?.metadataUnchanged ? "reused" : page.metadataDependencies ? "inline" : "none"),
    // At most NAVIGATION_RANGE_REVALIDATION_MAX_PAGES pages ride on one reply.
    kvString("navigation.range", String(page.ownerRangePages?.length ?? 0)));
  }
  return attrs;
}

function requestMode(method: string, request: FederationRequestEnvelope, result: FederationRouteResult): string {
  const input = request.params as Record<string, unknown> | undefined;
  const reply = result.status === "handled" ? result.response?.result as Record<string, unknown> | undefined : undefined;
  if (method === "operatorRequests.list" || method === "operatorRequests.listPending") {
    if (reply?.batch === "split") return "split";
    if (Array.isArray(input?.batchThreads) || Array.isArray(input?.additionalThreads)) return "batch";
    return input?.threadId ? "thread" : "full";
  }
  if (method === "resourceCheckouts.authority.v2" && input?.operation === "catalog") {
    if (reply?.unchanged === true) return "unchanged";
    return input.ifRevision ? "conditional" : "catalog";
  }
  return "other";
}
