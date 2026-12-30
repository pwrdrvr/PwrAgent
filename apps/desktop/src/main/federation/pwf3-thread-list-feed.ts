import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { THREAD_LIST_MAX_CHANGES, threadListChange, type OwnerEvent, type ThreadListChange } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { NAVIGATION_EVENT_METHODS, navigationInvalidationForLocalEvent } from "./navigation-invalidation";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";

type Notice = Extract<AgentEvent["notification"], { method: "navigation/invalidated" }>;
type Marker = Extract<OwnerEvent, { interest: "thread_list" }>;

export const THREAD_LIST_WINDOW_MS = 250;
// In UTF-8, as the wire counts. A stream frame holds 64 KiB, and a Settle of
// the most threads it can name takes 39 KiB.
const MAX_MARKER_BYTES = 48 * 1024;
const PROVIDER_CATALOG_SOURCE = "backend/acpRuntimeCapabilities/updated";

/**
 * Changes to a provider's catalog. They leave every row as it is, so a viewer
 * reads that provider again and no thread list.
 */
function providerCatalogChange({ backend, notification }: AgentEvent): boolean {
  return notification.method === "backend/acpRuntimeCapabilities/updated"
    || (notification.method === "backend/providerStatus/updated" && backend === "acp:antigravity");
}

/**
 * The notice a legacy navigation subscriber gets for this event, as one wire
 * change. A field the wire cannot carry returns "unknown", never a notice
 * without it: a missing scope would hide a change.
 */
function projectThreadListChange(event: AgentEvent): ThreadListChange | "unknown" | undefined {
  if (providerCatalogChange(event)) return { backend: event.backend, sourceMethod: PROVIDER_CATALOG_SOURCE };
  const notice = event.notification.method === "navigation/invalidated" ? event : navigationInvalidationForLocalEvent(event);
  if (!notice) return undefined;
  const { reconciliationDiagnostic: _captureOnly, ...params } = (notice.notification as Notice).params;
  const change = omitUndefinedFields({
    backend: notice.backend, directoryKeys: notice.navigationDirectoryScope?.directoryKeys, ...params,
  }) as ThreadListChange;
  try {
    encodeValue(threadListChange, change);
    return change;
  } catch {
    return "unknown";
  }
}

/** The viewer's side of the projection. */
export function threadListNotice(owner: string, { backend, directoryKeys, ...params }: ThreadListChange): AgentEvent | undefined {
  if (!isAppServerBackendKind(backend)) return undefined;
  if (params.sourceMethod === PROVIDER_CATALOG_SOURCE) {
    return { backend, federationTarget: { scope: "remote", instanceId: owner }, notification: { method: PROVIDER_CATALOG_SOURCE, params: { backend } } };
  }
  return {
    backend,
    federationTarget: { scope: "remote", instanceId: owner },
    ...(directoryKeys ? { navigationDirectoryScope: { version: 1, directoryKeys } } : {}),
    notification: { method: "navigation/invalidated", params: params as Notice["params"] },
  };
}

/** Rows of this owner changed, without a list of which. */
export function threadListRefreshNotice(owner: string): AgentEvent {
  return {
    backend: "codex",
    federationTarget: { scope: "remote", instanceId: owner },
    notification: { method: "navigation/invalidated", params: { sourceMethod: "navigation/providerThreads/refreshed" } },
  };
}

/**
 * A refresh of everything replaces any row notice. It cannot replace a Settle,
 * which also ends the viewer's messaging bindings for the thread, or a change
 * to a provider's catalog.
 */
function outlivesRefresh({ settled, sourceMethod }: ThreadListChange): boolean {
  return settled === true || sourceMethod === PROVIDER_CATALOG_SOURCE;
}

/**
 * One marker per owner and window, however many threads changed. The first
 * change leaves at once and the rest of its window follows together. All
 * viewers share the marker, so a busy owner projects each event once.
 */
export class ThreadListFeed {
  private changes = new Map<string, ThreadListChange>();
  private bytes = 0;
  private partial = false;
  /** What must arrive and found no room. It starts the next marker. */
  private waiting: ThreadListChange[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly publish: (marker: Marker) => void, private readonly wanted: () => boolean,
    private readonly windowMs = THREAD_LIST_WINDOW_MS) {}

  static changes(event: AgentEvent): boolean {
    const { method } = event.notification;
    return method === "navigation/invalidated" || NAVIGATION_EVENT_METHODS.has(method) || providerCatalogChange(event);
  }

  push(event: AgentEvent): void {
    if (!ThreadListFeed.changes(event) || !this.wanted()) return;
    const change = projectThreadListChange(event);
    if (!change) return;
    if (change === "unknown") this.overflow();
    else this.add(change);
    if (this.timer === undefined) this.flush();
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.waiting = [];
    this.clear();
  }

  private add(change: ThreadListChange): void {
    if (this.partial && !outlivesRefresh(change)) return;
    const key = JSON.stringify(change);
    if (this.changes.has(key)) return;
    const bytes = Buffer.byteLength(key);
    if (this.changes.size >= THREAD_LIST_MAX_CHANGES || this.bytes + bytes > MAX_MARKER_BYTES) {
      if (this.partial) {
        if (bytes <= MAX_MARKER_BYTES) this.waiting.push(change);
        return;
      }
      this.overflow();
      return this.add(change);
    }
    this.changes.set(key, change);
    this.bytes += bytes;
  }

  private overflow(): void {
    const kept = [...this.changes.values()].filter(outlivesRefresh);
    this.clear();
    this.partial = true;
    for (const change of kept) this.add(change);
  }

  private clear(): void {
    this.changes = new Map();
    this.bytes = 0;
    this.partial = false;
  }

  private flush(): void {
    this.timer = undefined;
    if (!this.changes.size && !this.partial) return;
    const changes = [...this.changes.values()];
    const { partial } = this;
    const { waiting } = this;
    this.waiting = [];
    this.clear();
    for (const change of waiting) this.add(change);
    // Arm first: a change that publishing causes belongs to the next marker.
    this.timer = setTimeout(() => this.flush(), this.windowMs);
    this.timer.unref?.();
    this.publish({ interest: "thread_list", ...(changes.length && { changes }), ...(partial && { partial }) });
  }
}
