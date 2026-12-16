// Compatibility for 1.6.x peers and Electron wrappers that dropped custom fields.
import { offlinePeerFailure } from "./federation-error";
import type { NavigationPageErrorKind } from "./navigation-query-state";

export function legacyOffline(message: string | undefined): boolean {
  return Boolean(message && (offlinePeerFailure(message)
    || /Federation peer \S+ is not connected\./.test(message)
    || message.includes("Target federation peer is not connected.")
    || message.includes("FEDERATION_PEER_UNAVAILABLE")));
}

export function legacyBusy(message: string): boolean {
  return message.includes("[navigation_busy]");
}

export function legacyCursor(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && error.code === "navigation_cursor_expired") return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("navigation_cursor_expired") || message.includes("Navigation cursor expired");
}

export function legacyContinuation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("Navigation continuation does not match its loaded generation.")
    || message.includes("Navigation continuation did not advance.")
    || message.includes("Navigation range refresh did not advance.")) {
    return true;
  }
  const invalidRequest = (typeof error === "object" && error !== null && "code" in error && error.code === "navigation_invalid_request")
    || message.includes("navigation_invalid_request");
  return invalidRequest && (message.includes("Navigation cursor") || message.includes("Navigation generation"));
}

export function legacyAnchor(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error && error.code === "navigation_anchor_missing") return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("navigation_anchor_missing");
}

const RETAINED_BUDGET_PATTERN = /\bretained(?:-(?:page|memory))? budget\b/i;
const VIEWER_UPGRADE_PATTERN =
  /Upgrade (?:this instance|the viewer|this viewer|this window|the requesting PwrAgent instance)\b|This instance does not support [^\r\n]*\. Upgrade it\b/;
const OWNER_UPGRADE_CODE_PATTERN =
  /FederationNavigationUpgradeRequiredError:|\[navigation_upgrade_required\]|\bnavigation_upgrade_required:|does not support bounded navigation reads\. Upgrade that peer\b/;
const OWNER_UPGRADE_PATTERN =
  /Upgrade (?:the owning instance|that peer|the peer PwrAgent instance|the owner PwrAgent instance|the thread owner|that owner|the ancestor owner|this PwrAgent peer|the PwrAgent gateway|that instance|this owner)\b/;
const ITEM_TOO_LARGE_PATTERN =
  /\[navigation_item_too_large\]|\bnavigation_item_too_large:|exceeds the bounded response size\b/;

export function legacyPageKind(error: string | Error | undefined): NavigationPageErrorKind | undefined {
  // Legacy IPC and 1.6.x peers can supply text alone.
  if (!error) return undefined;
  const message = typeof error === "string" ? error : error.message;
  const code = typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
  if (!message && !code) return undefined;
  if (code === "FEDERATION_PEER_UNAVAILABLE" || offlinePeerFailure(message)) return undefined;
  if (code === "navigation_upgrade_required" || OWNER_UPGRADE_CODE_PATTERN.test(message)) return "owner-upgrade";
  if (legacyOffline(message)) return undefined;
  if (RETAINED_BUDGET_PATTERN.test(message)) return "page-budget";
  if (VIEWER_UPGRADE_PATTERN.test(message)) return "viewer-upgrade";
  if (OWNER_UPGRADE_PATTERN.test(message)) return "owner-upgrade";
  if (code === "navigation_item_too_large" || ITEM_TOO_LARGE_PATTERN.test(message)) return "item-too-large";
  return "read-failed";
}
