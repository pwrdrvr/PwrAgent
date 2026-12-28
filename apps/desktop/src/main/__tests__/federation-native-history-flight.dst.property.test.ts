import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { FEDERATION_PROTOCOL_VERSION, type FederationNotificationEnvelope } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { FEDERATION_EVENT_STREAM_METHOD } from "../federation/federation-event-stream";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

// Native transcript reads and the compatibility event stream share one
// session. The owner's own transcript is the oracle for every recovery read.
const thread = { backend: "codex", threadId: "t" } as const;
const target = { scope: "remote", instanceId: "owner" } as const;
type Entry = { id: string; type: "message"; text: string; role: "assistant"; turn: { id: string } };
type Transcript = { replay: { entries: { text?: string }[] } };
const texts = (read: Transcript) => read.replay.entries.map(entry => entry.text);
const drain = () => new Promise<void>(resolve => setImmediate(resolve));

async function settle(done: () => boolean) {
  for (let step = 0; step < 100 && !done(); step++) await drain();
}

async function owner(routed: boolean) {
  const requests: number[] = [];
  // Only requests on the spied owner session can have their replies held.
  const holdable = new Set<number>();
  const spied = routed ? "gateway" : "viewer";
  const graph = await network(routed, false, undefined, (receiver, sender, frame) => {
    if (receiver !== "owner" || frame.lane !== 2 || frame.frameType !== 1
      || String(body(frame.payload).get(1)) !== "thread.history") return;
    requests.push(frame.streamId);
    if (sender === spied) holdable.add(frame.streamId);
  });
  const entries = graph.owner.entries as Entry[];
  const base = entries.slice();
  const registry = graph.owner.desktop.registry as unknown as { readThread(request: typeof thread): Promise<Transcript> };
  let provider: (() => Promise<void>) | undefined;
  vi.spyOn(registry, "readThread").mockImplementation(async ({ threadId }) => {
    const captured = entries.slice();
    await provider?.();
    return { ...thread, threadId, replay: { entries: captured, messages: [], pagination: { hasPreviousPage: false } } } as Transcript;
  });
  // Delay owner replies on the final wire, after the capture passed the
  // owner's cursor check. Frames of one reply keep their order.
  let reply: ((streamId: number) => Promise<void>) | undefined;
  const chains = new Map<number, Promise<void>>();
  const send = graph.last.server.send.bind(graph.last.server);
  vi.spyOn(graph.last.server, "send").mockImplementation((frame: Pwf3Frame, collection?: number) => {
    const delay = reply;
    if (!delay || frame.lane !== 2 || !holdable.has(frame.streamId)) return send(frame, collection);
    const chain = (chains.get(frame.streamId) ?? Promise.resolve())
      .then(() => delay(frame.streamId)).then(() => send(frame, collection));
    chains.set(frame.streamId, chain);
  });
  return {
    ...graph, requests,
    delayProvider(next?: () => Promise<void>) { provider = next; },
    delayReplies(next?: (streamId: number) => Promise<void>) { reply = next; },
    // A committed owner event moves the owner's journal cursor for the thread.
    change(text: string) {
      entries.push({ id: text, type: "message", text, role: "assistant", turn: { id: text } });
      const event = { backend: "codex", notification: { method: "turn/completed", params: { threadId: "t", turn: { id: text } } } };
      for (const listener of graph.owner.listeners) void listener(event as unknown as AgentEvent);
    },
    async transcript() {
      return texts(await registry.readThread(thread));
    },
    reset() {
      entries.splice(0, entries.length, ...base);
    },
  };
}

type Graph = Awaited<ReturnType<typeof owner>>;

function viewer(graph: Graph, routed: boolean) {
  const runtime = new DesktopFederationRuntime();
  Object.assign(runtime as object, {
    localInstanceId: "viewer", application: graph.viewer.engine,
    desiredEventStreams: new Map([["owner", { id: "owner-stream" }], ["other", { id: "other-stream" }]]),
    // A routed owner's stream arrives from the gateway that relays it.
    ...(routed && { gatewayInstanceId: "gateway", remotePeerRoutes: new Map([["owner", "gateway"]]) }),
  });
  runtime.hydrateThreadMessageOrigins = async value => value;
  const stream = runtime as unknown as { publishRemoteBackendEvent(envelope: FederationNotificationEnvelope, peer: string): boolean };
  function acknowledge(epoch: string, source = "owner") {
    stream.publishRemoteBackendEvent({
      id: "ack-" + epoch, kind: "notification", method: FEDERATION_EVENT_STREAM_METHOD,
      params: { subscriptionId: source + "-stream", epoch },
      protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: 1,
      sourceInstanceId: source, targetInstanceId: "viewer",
    }, routed && source === "owner" ? "gateway" : source);
  }
  // Each window or card resolves its own backend object.
  const read = (limit = 10) => runtime.remoteBackend(target).readThread({ ...thread, limit }) as Promise<Transcript>;
  // The window opened on an established stream.
  acknowledge("first");
  const recovery: Promise<Transcript>[] = [];
  runtime.onRemoteBackendEvent(event => {
    const { instanceId } = event.notification.params as { instanceId?: string };
    // Two windows recover the same transcript from one acknowledgement.
    if (event.notification.method === "federation/eventStream/changed" && instanceId === "owner") recovery.push(read(), read());
  });
  return { runtime, acknowledge, read, recovery };
}

function gates() {
  const held = new Map<number, PromiseWithResolvers<void>>();
  return {
    held,
    wait(streamId: number) {
      if (!held.has(streamId)) held.set(streamId, Promise.withResolvers<void>());
      return held.get(streamId)!.promise;
    },
    release(streamId?: number) {
      for (const [id, gate] of held) if (streamId === undefined || id === streamId) gate.resolve();
    },
  };
}

it.each([false, true])("starts a fresh native recovery read after a new stream epoch during a delayed owner reply (gateway %s)", async routed => {
  const graph = await owner(routed);
  const { acknowledge, read, recovery } = viewer(graph, routed);
  // The initial compatibility acknowledgement fences pending reads but
  // cannot retire a previous epoch or count as a native SUB_RESET.
  expect(snapshotPwf3Telemetry().history["viewer.reset"]).toBeUndefined();
  expect(snapshotPwf3Telemetry().history["viewer.legacyReset"]).toBeUndefined();
  const replies = gates();
  graph.delayReplies(replies.wait);
  const earlier = read();
  await settle(() => replies.held.size === 1);
  expect(replies.held.size).toBe(1);
  const [first] = replies.held.keys();
  // The owner verified and sent the old capture. Its stream then misses this.
  graph.change("fresh");
  acknowledge("second");
  // A duplicate acknowledgement leaves the recovery read shareable.
  acknowledge("second");
  expect(snapshotPwf3Telemetry().history["viewer.legacyReset"]).toBe(1);
  expect(snapshotPwf3Telemetry().history["viewer.reset"]).toBeUndefined();
  const later = read();
  await settle(() => graph.requests.length === 2);
  replies.release(first);
  // An acknowledged replacement epoch explicitly retires the old
  // capture, even when it wins the race with the recovery reply.
  await expect(earlier).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  // The earlier completion must not release the recovery read for sharing.
  const sharer = read();
  await drain();
  replies.release();
  const oracle = await graph.transcript();
  expect(oracle).toEqual(["needle", "fresh"]);
  expect((await Promise.all([...recovery, later, sharer])).map(texts)).toEqual(Array(4).fill(oracle));
  expect(graph.requests).toHaveLength(2);
});

it.each([false, true])("keeps an earlier capture's conflict out of the native recovery read (gateway %s)", async routed => {
  const graph = await owner(routed);
  const { acknowledge, read, recovery } = viewer(graph, routed);
  const provider = Promise.withResolvers<void>();
  graph.delayProvider(() => provider.promise);
  const earlier = read();
  await settle(() => graph.requests.length === 1);
  // The owner changes while its provider page is still outstanding.
  graph.change("fresh");
  acknowledge("second");
  graph.delayProvider();
  await settle(() => graph.requests.length === 2);
  const oracle = await graph.transcript();
  // Recovery completes independently while the earlier capture is still held.
  expect((await Promise.all(recovery)).map(texts)).toEqual([oracle, oracle]);
  provider.resolve();
  // The owner's internal retry cannot reauthorize the retired reader.
  await expect(earlier).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(graph.requests).toHaveLength(2);
});

it("keeps sharing a pending native read when another owner's stream changes epoch", async () => {
  const graph = await owner(false);
  const { acknowledge, read } = viewer(graph, false);
  const replies = gates();
  graph.delayReplies(replies.wait);
  const earlier = read();
  await settle(() => replies.held.size === 1);
  expect(replies.held.size).toBe(1);
  acknowledge("unrelated", "other");
  const later = read();
  await drain();
  replies.release();
  expect((await Promise.all([earlier, later])).map(texts)).toEqual([["needle"], ["needle"]]);
  expect(graph.requests).toHaveLength(1);
});

it("stops sharing a pending native read when a gateway changes grants on the same route", async () => {
  const graph = await owner(true);
  const { runtime, read } = viewer(graph, true);
  const advertised = { id: "owner", label: "Owner", status: "connected", capabilities: ["thread_detail", "thread_navigation"] };
  const directory = new Map([["owner", advertised]]);
  Object.assign(runtime as object, {
    syntheticPeerDirectorySources: new Set(["gateway"]),
    remotePeerDirectoriesBySource: new Map([["gateway", directory]]),
    remotePeerDirectory: new Map([["owner", advertised]]),
  });
  const reconcile = () => (runtime as unknown as {
    reconcileRemotePeerDirectory(options: { disconnectReason: string }): void;
  }).reconcileRemotePeerDirectory({ disconnectReason: "refresh" });
  const replies = gates();
  graph.delayReplies(replies.wait);
  const earlier = read();
  await settle(() => replies.held.size === 1);
  expect(replies.held.size).toBe(1);
  reconcile();
  const unchanged = read();
  directory.set("owner", { ...advertised, capabilities: ["thread_detail"] });
  reconcile();
  graph.change("fresh");
  const narrowed = read();
  await settle(() => graph.requests.length === 2);
  replies.release();
  expect((await Promise.all([earlier, unchanged, narrowed])).map(texts))
    .toEqual([["needle"], ["needle"], await graph.transcript()]);
  expect(graph.requests).toHaveLength(2);
});

it("keeps a pending native read on a replaced route separate from reads on the replacement", async () => {
  const graph = await owner(true);
  const { read } = viewer(graph, true);
  const replies = gates();
  graph.delayReplies(replies.wait);
  const earlier = read();
  await settle(() => replies.held.size === 1);
  expect(replies.held.size).toBe(1);
  const replacement = await graph.alternate("relay");
  replacement.select();
  graph.change("fresh");
  const results = Promise.all([read(), read()]);
  await settle(() => graph.requests.length === 2);
  replies.release();
  // Once the route moves, the old route's reply is dropped, not shared. Its
  // reader asks again on the replacement and gets the owner's current text.
  const oracle = await graph.transcript();
  expect(texts(await earlier)).toEqual(oracle);
  expect((await results).map(texts)).toEqual([oracle, oracle]);
  expect(graph.requests).toHaveLength(3);
});

type Command = "read" | "page" | "change" | "epoch" | "duplicate" | "unrelated" | "refresh"
  | "provide" | "fail" | "deliver" | "hydrate";
const commands: Command[] = [
  "read", "page", "change", "epoch", "duplicate", "unrelated", "refresh",
  "provide", "fail", "deliver", "hydrate",
];

// Model: a read joins the newest pending read of its shape in the current
// generation, else it costs one owner request. A new epoch or a grant refresh
// starts a generation; a duplicate or another owner's epoch does not. Every
// read returns a prefix of the owner transcript at least as new as its
// generation's start. An epoch change retires all outstanding reads on
// the old stream. A grant refresh splits sharing even on the same session.
async function replay(graph: Graph, routed: boolean, steps: Command[]) {
  graph.reset();
  const before = graph.requests.length;
  const { runtime, acknowledge, read, recovery } = viewer(graph, routed);
  const hydrations: PromiseWithResolvers<void>[] = [];
  const providers: PromiseWithResolvers<void>[] = [];
  const replies: PromiseWithResolvers<void>[] = [];
  const held = (queue: PromiseWithResolvers<void>[]) => {
    const gate = Promise.withResolvers<void>();
    queue.push(gate);
    return gate;
  };
  runtime.hydrateThreadMessageOrigins = async value => {
    await held(hydrations).promise;
    return value;
  };
  graph.delayProvider(() => held(providers).promise);
  const replyGates = new Map<number, PromiseWithResolvers<void>>();
  graph.delayReplies(id => {
    if (!replyGates.has(id)) replyGates.set(id, held(replies));
    return replyGates.get(id)!.promise;
  });
  type Group = { generation: number; limit: number; settled: boolean; changed: boolean; faulted: boolean; retired?: boolean };
  type Read = { step: string; floor: number; group: Group; outcome?: (string | undefined)[] | number };
  const groups: Group[] = [];
  const reads: Read[] = [];
  let version = 0, generation = 0, floor = 0, epoch = "first";
  function issue(pending: Promise<Transcript>, step: string, limit = 10) {
    let group = groups.findLast(candidate => candidate.generation === generation && candidate.limit === limit && !candidate.settled);
    if (!group) groups.push(group = { generation, limit, settled: false, changed: false, faulted: false });
    const entry: Read = { step, floor, group };
    reads.push(entry);
    const joined = group;
    void pending.then(value => { entry.outcome = texts(value); }, (error: { code?: number }) => { entry.outcome = error.code ?? -1; })
      .finally(() => { joined.settled = true; });
  }
  try {
    for (const [index, command] of steps.entries()) {
      const step = index + ":" + command;
      const open = groups.filter(group => !group.settled);
      if (command === "read") issue(read(), step);
      else if (command === "page") issue(read(20), step, 20);
      else if (command === "change") {
        graph.change("c" + ++version);
        for (const group of open) group.changed = true;
      } else if (command === "epoch" || command === "refresh") {
        generation++;
        floor = version;
        const start = recovery.length;
        if (command === "epoch") {
          for (const group of open) group.retired = true;
          acknowledge(epoch = "e" + generation);
        } else graph.viewer.engine.refreshNative();
        for (const pending of recovery.slice(start)) issue(pending, step);
      } else if (command === "duplicate") acknowledge(epoch);
      else if (command === "unrelated") acknowledge("u" + index, "other");
      else if (command === "provide") providers.shift()?.resolve();
      else if (command === "fail") {
        const gate = providers.shift();
        if (gate) for (const group of open) group.faulted = true;
        gate?.reject(new Error("Provider failed"));
      } else if (command === "deliver") replies.shift()?.resolve();
      else hydrations.shift()?.resolve();
      for (let turn = 0; turn < 4; turn++) await drain();
    }
  } finally {
    for (let turn = 0; turn < 200 && reads.some(entry => entry.outcome === undefined); turn++) {
      for (const gate of [...providers.splice(0), ...replies.splice(0), ...hydrations.splice(0)]) gate.resolve();
      await drain();
    }
    graph.delayProvider();
    graph.delayReplies();
  }
  const oracle = await graph.transcript();
  const checked = reads.map(({ step, floor, group, outcome }) => typeof outcome === "number"
    ? { step, explained: group.faulted || (group.retired && outcome === E.ERR_CURSOR_EXPIRED)
      || ((outcome === E.ERR_CONFLICT || outcome === E.ERR_CURSOR_EXPIRED) && group.changed) }
    : { step, explained: !group.retired && !!outcome && outcome.length - 1 >= floor && JSON.stringify(outcome) === JSON.stringify(oracle.slice(0, outcome.length)) });
  expect(checked).toEqual(reads.map(({ step }) => ({ step, explained: true })));
  const changedGroups = groups.filter(group => group.changed).length;
  const outcomes = groups.map(group => new Set(reads.filter(entry => entry.group === group).map(entry => JSON.stringify(entry.outcome))).size);
  expect(outcomes).toEqual(groups.map(() => 1));
  expect(graph.requests.length - before).toBeGreaterThanOrEqual(groups.length);
  expect(graph.requests.length - before).toBeLessThanOrEqual(groups.length + changedGroups * 3);
}

// Shrunk from main, where a read after the acknowledgement joined the earlier one.
it.each([false, true])("model counterexample: read, epoch, read (gateway %s)", async routed => {
  await replay(await owner(routed), routed, ["read", "epoch", "read"]);
});

it("keeps sharing a pending page after another limit finishes at the same cut", async () => {
  await replay(await owner(false), false, ["read", "page", "provide", "deliver", "hydrate", "page"]);
});

it.each([false, true])("model: native reads share only within a generation (gateway %s)", async routed => {
  const graph = await owner(routed);
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...commands), { minLength: 1, maxLength: 16 }),
    steps => replay(graph, routed, steps)), { numRuns: dstRunCount(5) });
});

// The fixture opens real sessions and a StateDb, so build it once per route
// and keep the run count at the property budget's ceiling for such fixtures.
it.each([false, true])("isolates native recovery reads across provider, reply and hydration schedules (gateway %s)", async routed => {
  const graph = await owner(routed);
  await fc.assert(fc.asyncProperty(fc.scheduler(), async scheduler => {
    graph.reset();
    const before = graph.requests.length;
    const { runtime, acknowledge, read, recovery } = viewer(graph, routed);
    runtime.hydrateThreadMessageOrigins = value => scheduler.schedule(Promise.resolve(value), "origin hydration");
    graph.delayProvider(() => scheduler.schedule(Promise.resolve(), "owner provider"));
    graph.delayReplies(id => scheduler.schedule(Promise.resolve(), "owner reply " + id));
    let retired = false;
    const earlier = read().then(value => ({ retired, value: texts(value) }), (error: { code?: number }) => ({ retired, value: error.code }));
    let done = false;
    const outcome = scheduler.schedule(Promise.resolve(), "owner change and acknowledgement").then(() => {
      graph.change("fresh");
      retired = true;
      acknowledge("second");
      acknowledge("second");
      return Promise.all([earlier, Promise.all([...recovery, read()].map(next => next.then(texts, (error: { code?: number }) => error.code)))]);
    }).finally(() => { done = true; });
    try {
      await drainSchedulerUntil(scheduler, () => done);
    } finally {
      graph.delayProvider();
      graph.delayReplies();
    }
    const [old, recovered] = await outcome;
    const oracle = await graph.transcript();
    // The original page may finish before retirement. After retirement
    // it must fail closed, even if its provider recaptured the new rows.
    if (old.retired) expect([E.ERR_CURSOR_EXPIRED, E.ERR_CONFLICT]).toContain(old.value);
    else expect(old.value).toEqual(["needle"]);
    expect(recovered).toEqual([oracle, oracle, oracle]);
    expect(graph.requests.length - before).toBe(2);
  }), { numRuns: dstRunCount(5) });
});
