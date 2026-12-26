import { expect, it, onTestFinished, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import * as navigation from "../app-server/navigation-query-source";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "T" } as const;

/** A viewer's runtime over a real encrypted link to one owner. */
async function viewer(routed: boolean, caps: string[]) {
  const { client, owner } = await network(routed);
  owner.caps.push("event_subscriptions", "operator_requests", "pending_request_control");
  const inventory = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({ threads: [] } as never);
  onTestFinished(() => inventory.mockRestore());
  const runtime = new DesktopFederationRuntime();
  vi.spyOn(runtime, "connectedPeerTargets").mockReturnValue([]);
  vi.spyOn(runtime, "remoteTargetSupportsCapability").mockImplementation((_target, cap) => caps.includes(cap));
  Object.assign(runtime, {
    application: { client: (peer: string) => peer === "owner" ? client : undefined }, ensureLocalInstanceId: () => "viewer",
  });
  const events: AgentEvent[] = [];
  runtime.onRemoteBackendEvent(event => { events.push(event); });
  const follow = (eventClasses: ("navigation" | "todo_feed")[]) => runtime.setEventSubscriptions("connect-dashboard",
    eventClasses.length ? [{ sourceInstanceId: "owner", eventClasses, threadSelection: { kind: "all" } }] : []);
  const changes = () => events.filter(({ notification }) => notification.method === "thread/operatorRequests/changed")
    .map(({ federationTarget, notification }) => ({ from: federationTarget, ...notification.params }));
  return { owner, follow, changes };
}
const all = ["event_subscriptions", "thread_navigation", "thread_detail", "operator_requests", "pending_request_control"];
const from = { scope: "remote", instanceId: "owner" };

it.each([false, true])("tells navigation subscribers when a thread starts or stops waiting (gateway %s)", async routed => {
  const { owner, follow, changes } = await viewer(routed, all);
  follow(["navigation", "todo_feed"]);
  // Whatever changed before the feed opened has to be read once.
  await vi.waitFor(() => expect(changes()).toEqual([{ from, reason: "requests" }]));
  await vi.waitFor(() => {
    owner.engine.publisher.operatorChanged(undefined, "requests", thread);
    expect(changes()).toContainEqual({ from, reason: "requests", ...thread });
  });
  follow([]);
  await new Promise(resolve => setTimeout(resolve, 20));
  const seen = changes().length;
  owner.engine.publisher.operatorChanged(undefined, "requests", thread);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(changes()).toHaveLength(seen);
});

it.each(["operator_requests", "pending_request_control", "thread_detail"])("never opens the feed without %s", async missing => {
  const { owner, follow, changes } = await viewer(false, all.filter(cap => cap !== missing));
  follow(["navigation"]);
  await new Promise(resolve => setTimeout(resolve, 30));
  owner.engine.publisher.operatorChanged(undefined, "requests", thread);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(changes()).toEqual([]);
});
