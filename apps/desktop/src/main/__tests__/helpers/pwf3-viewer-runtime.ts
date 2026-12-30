import { onTestFinished, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import * as navigation from "../../app-server/navigation-query-source";
import { DesktopFederationRuntime } from "../../federation/federation-runtime";
import type { RemoteThreadSummaryCache } from "../../federation/remote-thread-summary-cache";
import { network } from "./pwf3-desktop-network";

export const SUMMARY_CONSUMER = "remote-thread-summary-cache";
const baseCaps: FederationCapability[] = ["event_subscriptions", "thread_navigation", "thread_detail"];
export const target = (instanceId = "owner") => ({ scope: "remote", instanceId }) as const;

/** The parts of a viewer's runtime that a real app state would supply. */
export function viewerRuntime(client: (peer: string) => unknown, peers = ["owner"], caps: FederationCapability[] = baseCaps) {
  const runtime = new DesktopFederationRuntime();
  vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue(peers.map(id => ({ target: target(id), label: id, capabilities: caps })));
  vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation((_target, cap) => caps.includes(cap));
  Object.assign(runtime, { application: { client }, ensureLocalInstanceId: () => "viewer" });
  const events: AgentEvent[] = [];
  runtime.onRemoteBackendEvent(event => { events.push(event); });
  const internals = runtime as unknown as {
    hasNavigationSubscription(id: string): boolean;
    remoteThreadSummaryCache?: RemoteThreadSummaryCache;
  };
  return {
    runtime, events, internals,
    claims: (id = "owner") => internals.hasNavigationSubscription(id),
    notices: () => events.flatMap(({ notification }) => notification.method === "navigation/invalidated" ? [notification.params] : []),
    follow: (threadIds?: string[], consumer = SUMMARY_CONSUMER, ids = peers) => runtime.setEventSubscriptions(consumer,
      ids.map(sourceInstanceId => ({ sourceInstanceId, eventClasses: ["navigation"], threadSelection: threadIds
        ? { kind: "threads", threads: threadIds.map(threadId => ({ backend: "codex", threadId })) } : { kind: "all" } }))),
  };
}

/** A viewer over a real encrypted link to one owner. */
export async function viewer({ routed = false, threadsVersion, caps = [] }:
  { routed?: boolean; threadsVersion?: number; caps?: FederationCapability[] } = {}) {
  const graph = await network(routed, false, undefined, undefined, threadsVersion);
  const { client, owner } = graph;
  owner.caps.push("event_subscriptions", ...caps);
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({ threads: [] } as never);
  onTestFinished(() => inventory.mockRestore());
  return {
    ...graph, ...viewerRuntime(peer => peer === "owner" ? client : undefined, undefined, [...baseCaps, ...caps]),
    // The path of a registry mutation, not a call into the publisher.
    emit(method: string, params: object = {}, backend = "codex") {
      const event = { backend, notification: { method, params: { threadId: "T", ...params } } } as AgentEvent;
      for (const listener of [...owner.listeners]) listener(event);
    },
  };
}
