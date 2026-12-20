import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ownerCapabilities, subscribeLocalTranscript } from "../app-server/owner-capabilities";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const start: AgentEvent = { backend: "codex", notification: {
  method: "turn/started", params: { threadId: "t", turn: { id: "active" } },
} };
function text(delta: string): AgentEvent {
  return { backend: "codex", notification: {
    method: "item/agentMessage/delta", params: { threadId: "t", turnId: "active", itemId: "i", delta },
  } };
}

const drain = () => new Promise<void>(resolve => setImmediate(resolve));

it.each([false, true])("installs a mid-window history cut then replays the prefix once through native (gateway %s)", async routed => {
  const { client, owner, legacy } = await network(routed);
  const changed = vi.fn();
  const installed = vi.fn();
  const failed = vi.fn();
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const { stream } = ownerCapabilities(owner.desktop.registry).transcripts;
  // Pin an existing projection. A provider page already includes dirty
  // bytes while the sender has not published them yet.
  await client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  emit(start);
  emit(text("λ"));
  owner.entries.push({ id: "i", type: "message", text: "λ", role: "assistant", turn: { id: "active" } });
  const subscription = client.subscribeThread(thread, changed, failed, installed);
  await subscription.resume();
  await drain();
  expect(installed.mock.calls[0][0].turns.flatMap((turn: { items: unknown[] }) => turn.items)).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
  emit(text("😀"));
  stream.flush();
  await drain();
  expect(changed.mock.calls).toMatchObject([[{ items: [{ content: "λ😀", offset: 0 }] }]]);
  subscription.suspend();
  await drain();
  emit(text("q"));
  stream.flush();
  await subscription.resume();
  await drain();
  expect(changed.mock.calls).toMatchObject([[{ items: [{ content: "λ😀", offset: 0 }] }], [{ items: [{ content: "q", offset: 6 }] }]]);
  expect(installed).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
  subscription.suspend();
  expect(legacy).not.toHaveBeenCalled();
});

it("captures committed text racing a paused provider page and rechecks access before delivery", async () => {
  const { client, owner } = await network(false);
  const gate = Promise.withResolvers<void>();
  owner.reads.set("t", gate.promise);
  const installed = vi.fn(), changed = vi.fn(), failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed, installed);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const opening = subscription.resume();
  await drain();
  const { stream } = ownerCapabilities(owner.desktop.registry).transcripts;
  emit(text("prefix"));
  stream.flush();
  gate.resolve();
  await opening;
  await drain();
  expect(failed).not.toHaveBeenCalled();
  expect(installed.mock.calls[0][0].turns).toMatchObject([{ turnId: "active", items: [{ content: "prefix" }] }]);
  emit(text("private"));
  owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
  stream.flush();
  await drain();
  expect(changed).not.toHaveBeenCalled();
  expect(failed).toHaveBeenCalledOnce();
  subscription.suspend();
});

function runtime(id: string) {
  const result = new DesktopFederationRuntime() as unknown as {
    router: FederationRouter;
    localInstanceId: string;
    subscribeLocalBackendEvents(registry: DesktopBackendRegistry): void;
    unsubscribeLocalBackendEvents(): void;
    applyEventSubscription(envelope: FederationProtocolEnvelope, peer: string): boolean;
    publishRemoteBackendEvent(envelope: FederationProtocolEnvelope, peer: string): boolean;
    setAgentEventPublisher: DesktopFederationRuntime["setAgentEventPublisher"];
    setRendererEventSubscriptions: DesktopFederationRuntime["setRendererEventSubscriptions"];
  };
  result.localInstanceId = id;
  result.router = new FederationRouter({ localInstanceId: id });
  return result;
}

it.each([false, true])("shares one owner flush across local and renderer subscriptions (embedded %s)", async embedded => {
  const graph = await network(false);
  const { owner, first } = graph;
  const registry = owner.desktop.registry;
  const sender = runtime("owner"), receiver = runtime("viewer");
  const local = vi.fn(), remote = vi.fn();
  const stop = subscribeLocalTranscript(registry, local);
  sender.subscribeLocalBackendEvents(registry);
  const caps = ["event_subscriptions", "thread_navigation", "thread_detail", "navigation_snapshot_deltas"] as const;
  const send = (envelope: FederationProtocolEnvelope) => sender.applyEventSubscription(envelope, "viewer");
  const receive = (envelope: FederationProtocolEnvelope) => receiver.publishRemoteBackendEvent(envelope, "owner");
  const incoming = owner.connections.get("viewer")!;
  if (embedded) {
    first.transport.startReceiving();
    owner.receiveEnvelope.mockImplementation(send);
    graph.legacy.mockImplementation(receive as never);
  }
  sender.router.registerConnection({ peerId: "viewer", wireVersion: embedded ? 3 : 1, capabilities: caps,
    sendEnvelope: embedded ? incoming.sendEnvelope : envelope => receive(structuredClone(envelope)) });
  receiver.router.registerConnection({ peerId: "owner", wireVersion: embedded ? 3 : 1, capabilities: caps,
    sendEnvelope: embedded ? first.transport.sendEnvelope : envelope => send(structuredClone(envelope)) });
  receiver.setAgentEventPublisher(remote);
  try {
    receiver.setRendererEventSubscriptions(1, "thread-view", [{
      sourceInstanceId: "owner", eventClasses: ["transcript"], threadSelection: { kind: "threads", threads: [thread] },
    }]);
    await drain();
    expect(remote.mock.calls[0]?.[0].notification.method).toBe("federation/eventStream/changed");
    remote.mockClear();
    for (const event of [text("a"), text("λ")]) for (const listener of owner.listeners) void listener(event);
    expect(remote).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    ownerCapabilities(registry).transcripts.stream.flush();
    await drain();
    expect(local).toHaveBeenCalledExactlyOnceWith(text("aλ"), true);
    expect(remote).toHaveBeenCalledExactlyOnceWith({ ...text("aλ"), federationTarget: { scope: "remote", instanceId: "owner" } }, true);
  } finally {
    sender.unsubscribeLocalBackendEvents();
    stop();
  }
});

it("opens the live window without walking cold provider pages", async () => {
  const { client, owner } = await network(false);
  const reads = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async ({ before }) => {
    const id = Number(before ?? 64);
    return { ...thread, fetchedAt: 1, replay: {
      entries: [{ id: String(id), role: "assistant", type: "message", text: "a", turn: { id: String(id) } }],
      messages: [], pagination: { supportsPagination: true, hasPreviousPage: id > 1, previousCursor: String(id - 1) },
    } };
  });
  const response = await client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  expect(response).toMatchObject({ ok: true, value: { earlierTurnId: "64", turns: [{ turnId: "64" }] } });
  // This provider ignores the requested lookbehind and returns one entry.
  expect(reads.mock.calls.map(([request]) => request.before)).toEqual([undefined, "63"]);
});

it("retires a pending routed generation on a grant loss even after restoration", async () => {
  const { client, owner } = await network(true);
  const changed = vi.fn(), installed = vi.fn(), failed = vi.fn();
  const subscription = client.subscribeThread(thread, changed, failed, installed);
  await subscription.resume();
  await drain();
  const before = subscription.cursor!;
  for (const listener of owner.listeners) void listener(text("old"));
  owner.sourceCapabilities.set("viewer", []);
  owner.engine.refreshNative();
  owner.sourceCapabilities.delete("viewer");
  owner.engine.refreshNative();
  await drain();
  await subscription.resume();
  await drain();
  const { stream } = ownerCapabilities(owner.desktop.registry).transcripts;
  for (const listener of owner.listeners) void listener(text("fresh"));
  stream.flush();
  await drain();
  expect(subscription.cursor?.epoch).not.toBe(before.epoch);
  expect(installed).toHaveBeenCalledTimes(2);
  expect(changed.mock.calls).toMatchObject([[{ items: [{ content: "fresh", offset: 0 }] }]]);
  subscription.suspend();
});

it.each(["earlier", "earlierλ"])("preserves a pre-existing message when the first page (%s) races a flush", async prefix => {
  const { client, owner } = await network(false);
  const gate = Promise.withResolvers<void>();
  owner.reads.set("t", gate.promise);
  owner.entries.push({ id: "i", type: "message", text: prefix, role: "assistant", turn: { id: "active" } });
  const read = client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  await drain();
  for (const listener of owner.listeners) void listener(text("λ"));
  ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
  gate.resolve();
  expect(await read).toMatchObject({ ok: true, value: { turns: [{ items: [{ content: "earlierλ" }] }] } });
});

it.each([
  { flushed: false, prefix: "earlierλ", batch: "λβ", final: "earlierλβ" },
  { flushed: true, prefix: "earlierλ", batch: "λβ", final: "earlierλβ" },
  { flushed: true, prefix: "earlierλλ", batch: "λλ", final: "earlierλλλ" },
])("joins across partial provider overlap ($prefix, $batch, flushed $flushed)", async ({ flushed, prefix, batch, final }) => {
  const { client, owner } = await network(false);
  const read = owner.desktop.registry.readThread.bind(owner.desktop.registry);
  const gate = Promise.withResolvers<void>();
  const page = (value: string) => ({ id: "i", type: "message", text: value, role: "assistant", turn: { id: "active" } });
  owner.entries.push(page(prefix));
  const reads = vi.spyOn(owner.desktop.registry, "readThread").mockImplementationOnce(async request => {
    await gate.promise;
    const partial = structuredClone(await read(request));
    owner.entries[owner.entries.length - 1] = page(final);
    return partial;
  });
  const installed = vi.fn(), changed = vi.fn(), failed = vi.fn();
  const sub = client.subscribeThread(thread, changed, failed, installed);
  const opening = sub.resume();
  await drain();
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  for (const listener of owner.listeners) void listener(text(batch));
  if (flushed) stream.flush();
  gate.resolve();
  await opening;
  await drain();
  for (const listener of owner.listeners) void listener(text("!"));
  stream.flush();
  await drain();
  sub.suspend();
  expect(failed).not.toHaveBeenCalled();
  let result = installed.mock.calls[0]![0].turns.at(-1).items[0].content;
  for (const [turn] of changed.mock.calls) for (const item of turn.items) {
    expect(item.offset).toBe(Buffer.byteLength(result));
    result += item.content;
  }
  expect(result).toBe(final + "!");
  expect(reads).toHaveBeenCalledTimes(2);
});

it("expires a second racing baseline instead of publishing an uncertain prefix", async () => {
  const { client, owner } = await network(true);
  owner.entries.push({ id: "i", type: "message", text: "partial", role: "assistant", turn: { id: "active" } });
  const read = owner.desktop.registry.readThread.bind(owner.desktop.registry);
  const reads = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async request => {
    for (const listener of owner.listeners) void listener(text("λ"));
    return read(request);
  });
  const result = await client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  expect(result).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
  expect(reads).toHaveBeenCalledTimes(2);
});

it("uses the provider's corrected message after item completion", async () => {
  const { client, owner } = await network(false);
  const read = () => client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  await read();
  for (const listener of owner.listeners) void listener(text("draft"));
  owner.entries.push({ id: "i", type: "message", text: "final", role: "assistant", turn: { id: "active" } });
  for (const listener of owner.listeners) void listener({ backend: "codex", notification: {
    method: "item/completed", params: { threadId: "t", turnId: "active", item: { id: "i", type: "agentMessage", text: "final" } },
  } });
  expect(await read()).toMatchObject({ ok: true, value: { turns: [{ items: [{ content: "final" }] }] } });
});

it("flushes a final partial window before completion and cancels the timer on detach", async () => {
  const { owner } = await network(false);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const done: AgentEvent = { backend: "codex", notification: { method: "turn/completed",
    params: { threadId: "t", turnId: "active", turn: { id: "active", status: "completed", output: [] } } } };
  vi.useFakeTimers();
  const seen = vi.fn();
  const off = subscribeLocalTranscript(owner.desktop.registry, seen);
  try {
    emit(text("a".repeat(32767)));
    emit(text("b"));
    expect(seen).toHaveBeenCalledExactlyOnceWith(text("a".repeat(32767) + "b"), true);
    seen.mockClear();
    emit(text("λ"));
    vi.advanceTimersByTime(17);
    expect(seen).not.toHaveBeenCalled();
    emit(done);
    expect(seen.mock.calls).toEqual([[text("λ"), true], [done, false]]);
    emit(text("cancelled"));
    off();
    vi.advanceTimersByTime(1000);
    expect(seen).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    off();
    vi.useRealTimers();
  }
});
