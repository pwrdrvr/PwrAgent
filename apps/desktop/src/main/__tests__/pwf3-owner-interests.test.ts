import { expect, it, vi } from "vitest";
import { eventFields, subscriptionReset } from "@pwragent/federation/pwf3-transport/subscriptions";
import { Pwf3FrameType, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { OWNER_INTEREST_VERSIONS, ownerEvent, type OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import * as navigation from "../app-server/navigation-query-source";
import { viewer, viewerRuntime } from "./helpers/pwf3-viewer-runtime";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

it.each([false, true])("reads a chat's approvals when a renderer already holds the exact subscription (gateway %s)", async routed => {
  const view = await viewer({ routed, caps: ["operator_requests", "pending_request_control"] });
  const { runtime, owner, events } = view;
  Object.assign(runtime, { todoQueueUnavailableInstance: () => undefined, remotePeerAdvertisesCapability: () => true });
  const listPending = vi.fn(() => [{ backend: "codex", createdAt: 1, notification: {
    method: "item/commandExecution/requestApproval", params: { threadId: "T", requestId: "p", command: "build" },
  } }]);
  Object.assign(owner.desktop.questions, { listPending });
  const follow = (id: string) => runtime.setEventSubscriptions(id, [{
    sourceInstanceId: "owner", eventClasses: ["navigation", "pending_requests"],
    threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "T" }] },
  }]);
  follow("renderer:1:thread-view");
  await flush();
  expect(events.some(e => e.notification.method === "thread/operatorRequests/changed")).toBe(true);
  listPending.mockClear(); // Exclude the operator feed's own initial read.
  for (let visit = 1; visit <= 2; visit++) {
    follow("messaging");
    await flush();
    expect(listPending).toHaveBeenCalledTimes(visit);
    expect(events.filter(e => e.notification.method === "item/commandExecution/requestApproval")).toHaveLength(visit);
    runtime.setEventSubscriptions("messaging", []);
  }
  runtime.setEventSubscriptions("renderer:1:thread-view", []);
  expect(view.legacy).not.toHaveBeenCalled();
});

// Product inventory, independent of both the codec and the runtime's topic loop.
const floors = {
  identity: 5, shutdown: 5, scheduled_actions: 5, agent_notifications: 5, setup_proposals: 5, todo_feed: 5,
  thread_dependencies: 9, thread_list: 17, directory_set: 17, sub_agent_activity: 17, star_map: 17,
} satisfies Record<OwnerEvent["interest"], number>;
const interests = Object.keys(floors).sort() as OwnerEvent["interest"][];
const demand = ["navigation", "scheduled_actions", "agent_notifications", "setup_proposals", "todo_feed", "directory_set", "star_map"] as const;

it("matches every registered owner interest to its desktop subscriber and first supported profile", () => {
  const schema = ownerEvent.describe();
  expect(schema.kind === "tagged" && schema.cases.map(([name]) => name).sort()).toEqual(interests);
  for (const topic of interests) expect(OWNER_INTEREST_VERSIONS[topic] ?? 5).toBe(floors[topic]);
  for (const threadsVersion of [4, 5, 8, 9, 16, 17]) {
    const opened: string[] = [];
    const session = new AbortController();
    const { runtime } = viewerRuntime(() => ({
      threadsVersion, sessionSignal: session.signal,
      watchOwner(topic: string) {
        opened.push(topic);
        return { suspend() {}, async resume() {} };
      },
    }), ["owner"], ["thread_navigation", "thread_detail", "event_subscriptions", "thread_dependencies_v1", "turn_control"]);
    Object.assign(runtime, { router: { getConnection: () => ({ wireVersion: 3, capabilities: ["shutdown_notice"] }) } });
    (runtime as unknown as { syncNativeControl(peer: string): void }).syncNativeControl("owner");
    runtime.setEventSubscriptions("all", [{ sourceInstanceId: "owner", eventClasses: [...demand] }]);
    expect(opened.sort(), String(threadsVersion)).toEqual(interests.filter(topic => floors[topic] <= threadsVersion));
    session.abort();
  }
});

it("delivers each owner's projection from the desktop producer and stops on revocation", async () => {
  vi.spyOn(navigation, "getNavigationDirectorySetAnnouncer").mockReturnValue({ setWatched: vi.fn(), observe: vi.fn() } as never);
  const view = await viewer({ caps: ["shutdown_notice", "scheduled_actions", "agent_notifications", "thread_todos",
    "thread_todo_feed", "setup_proposals", "pending_request_control", "thread_dependencies_v1", "turn_control"] });
  const { runtime, owner, client, events } = view;
  owner.desktop.ownerState = topic => topic === "identity" ? { interest: topic, entries: [], assignments: [] }
    : topic === "shutdown" ? { interest: topic, sentAt: 1 } : { interest: "star_map" };
  const seen = new Set<string>();
  const ready = new Set<string>();
  const open = client.watchOwner.bind(client);
  vi.spyOn(client, "watchOwner").mockImplementation((topic, receive, fail, ack) =>
    open(topic, value => { seen.add(value.interest); receive(value); }, fail, () => { ready.add(topic); ack?.(); }));
  Object.assign(runtime, {
    router: { getConnection: () => ({ wireVersion: 3, capabilities: owner.caps }) },
    todoQueueUnavailableInstance: () => undefined,
  });
  const api = runtime as unknown as { syncNativeControl(peer: string): void; moveDirectorySetWatch(peer: string): void };
  const directory = vi.spyOn(api, "moveDirectorySetWatch");
  const shutdown = vi.spyOn(runtime.shutdown, "receiveNative").mockImplementation(() => undefined);
  api.syncNativeControl("owner");
  runtime.setEventSubscriptions("all", [{ sourceInstanceId: "owner", eventClasses: [...demand] }]);
  await flush();
  expect([...ready].sort()).toEqual(interests);
  expect([...seen].sort()).toEqual(interests);
  events.length = 0;
  seen.clear();
  directory.mockClear();
  shutdown.mockClear();
  const publisher = owner.engine.publisher;
  publisher.ownerChanged({ interest: "identity", entries: [], assignments: [] });
  publisher.ownerChanged({ interest: "shutdown", sentAt: 2 });
  publisher.ownerChanged({ interest: "todo_feed" });
  publisher.notificationsChanged(undefined);
  view.emit("setupProposals/updated");
  view.emit("thread/name/updated");
  view.emit("thread/dependencies/updated");
  view.emit("thread/scheduledAction/updated");
  view.emit("navigation/directorySet/changed", { threadId: undefined, reason: "changed" });
  view.emit("thread/subAgentActivity/updated", { activities: [{ monitorId: "m", activity: "running" }] });
  view.emit("starMap/intake/status", { requestId: "r", phase: "creating", threadId: undefined });
  await flush();
  expect([...seen].sort()).toEqual(interests);
  expect(directory).toHaveBeenCalledWith("owner");
  expect(shutdown).toHaveBeenCalledWith("owner", 2, undefined);
  expect(events.map(({ notification: n }) => n.method === "navigation/invalidated" ? n.params.sourceMethod : n.method))
    .toEqual(expect.arrayContaining(["thread/dependencies/updated", "thread/scheduledAction/updated", "thread/name/updated",
      "agentNotifications/updated", "setupProposals/updated", "federation/eventStream/changed", "thread/subAgentActivity/updated",
      "starMap/intake/status"]));
  owner.caps.splice(owner.caps.indexOf("event_subscriptions"), 1);
  seen.clear();
  publisher.ownerChanged({ interest: "todo_feed" });
  await flush();
  expect(seen.has("todo_feed")).toBe(false);
  expect(runtime.remotePeerSupportsTodoFeed({ scope: "remote", instanceId: "owner" })).toBe(false);
  expect(view.legacy).not.toHaveBeenCalled();
});

it("withdraws the live claim during an in-stream reset until the new base and ACK arrive", async () => {
  const { follow, claims, first } = await viewer();
  follow();
  await flush();
  expect(claims()).toBe(true);

  // Hold the real snapshot replies, leaving the link and its control lane up.
  const session = first.server;
  const send = session.send.bind(session);
  const replies: Array<() => void> = [];
  const acks: Array<() => void> = [];
  const hold = vi.spyOn(session, "send").mockImplementation((...args) => {
    if (args[0].lane === 2) replies.push(() => send(...args));
    else send(...args);
  });
  const sendStream = session.sendStream.bind(session);
  const holdAcks = vi.spyOn(session, "sendStream").mockImplementation((frame, consumed) => {
    if (frame.lane !== 3 || frame.frameType !== Pwf3FrameType.EventStream.SUB_ACK) return sendStream(frame, consumed);
    return new Promise<void>(resolve => acks.push(() => resolve(sendStream(frame, consumed))));
  });
  const { published } = (session as unknown as {
    subscriptions: { published: Map<number, { routed: boolean }> };
  }).subscriptions;
  for (const [id, feed] of [...published]) {
    session.send(subscriptionReset(id, WireErrorCode.ERR_CURSOR_EXPIRED), undefined, feed.routed);
  }
  await flush();
  expect(replies.length).toBeGreaterThan(0);
  expect(claims()).toBe(false);
  for (const release of replies) release();
  await flush();
  hold.mockRestore();
  holdAcks.mockRestore();
  expect(acks).toHaveLength(replies.length);
  expect(claims(), "the replacement base cannot reuse the old ACK").toBe(false);
  for (const release of acks) release();
  await flush();
  expect(claims()).toBe(true);
});

it.each([
  ["offline", WireErrorCode.ERR_PEER_OFFLINE],
  ["cursor expiry", WireErrorCode.ERR_CURSOR_EXPIRED],
] as const)("backs off repeated operator %s until SUB_ACK", async (_label, reason) => {
  const { runtime, first, owner } = await viewer({ caps: ["operator_requests", "pending_request_control"] });
  const reads = vi.fn(async () => []);
  Object.assign(runtime, { requestOperatorQuestionOperation: reads });
  Object.assign(owner.desktop.questions, { listPending: () => [] });
  const session = first.server;
  const send = session.send.bind(session);
  let opens = 0;
  let liveId = 0;
  // Refuse the first two opens after the real operator.state replies.
  // Let later ones through, so the test can also check recovery after ACK.
  const stream = session.sendStream.bind(session);
  const intercept = vi.spyOn(session, "sendStream").mockImplementation(async (frame, consumed) => {
    if (frame.lane === 3 && frame.frameType === Pwf3FrameType.EventStream.SUB_ACK) {
      liveId = Number(eventFields(frame).get(1));
      if (++opens <= 2) return send(subscriptionReset(liveId, reason));
    }
    await stream(frame, consumed);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    runtime.setEventSubscriptions("chat", [{
      sourceInstanceId: "owner", eventClasses: ["pending_requests"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "T" }] },
    }]);
    await flush();
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      await flush();
    };
    if (reason === WireErrorCode.ERR_PEER_OFFLINE) {
      expect(opens).toBe(1);
      await advance(500);
    }
    // One immediate retry for cursor expiry, none for an offline owner.
    expect(opens).toBe(2);
    expect(reads).toHaveBeenCalledTimes(2);
    await advance(reason === WireErrorCode.ERR_PEER_OFFLINE ? 999 : 499);
    expect(opens).toBe(2);
    await advance(1);
    expect(opens).toBe(3);

    // Each successful ACK earns the first retry again.
    for (const expected of [4, 5]) {
      send(subscriptionReset(liveId, reason));
      await flush();
      if (reason === WireErrorCode.ERR_PEER_OFFLINE) await advance(500);
      expect(opens).toBe(expected);
    }
  } finally {
    runtime.setEventSubscriptions("chat", []);
    intercept.mockRestore();
    vi.useRealTimers();
  }
});
