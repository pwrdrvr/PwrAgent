import { TranscriptWindow } from "../federation/pwf3-transcript-window";
import { entrySegments } from "../federation/pwf3-history-entry";
import { historySegments } from "../app-server/pwf3-history-projection";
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
  await client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  for (const listener of owner.listeners) void listener(start);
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

it.each([false, true])("shares one owner flush across local and renderer subscriptions (native %s)", async native => {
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
  if (native) {
    Object.assign(receiver, { application: graph.viewer.engine });
    receiver.router.registerConnection({ peerId: "owner", wireVersion: 3, capabilities: caps,
      sendEnvelope: first.transport.sendEnvelope });
  } else {
    sender.router.registerConnection({ peerId: "viewer", wireVersion: 1, capabilities: caps,
      sendEnvelope: envelope => receive(structuredClone(envelope)) });
    receiver.router.registerConnection({ peerId: "owner", wireVersion: 1, capabilities: caps,
      sendEnvelope: envelope => send(structuredClone(envelope)) });
  }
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
    expect(graph.legacy).not.toHaveBeenCalled();
  } finally {
    receiver.setRendererEventSubscriptions(1, "thread-view", []);
    sender.unsubscribeLocalBackendEvents();
    stop();
  }
});

it("delivers buffered local text to the windows subscribed at receipt", async () => {
  const { owner } = await network(false);
  const { AGENT_EVENT_CHANNEL } = await import("../../shared/ipc");
  const windows = await import("../shell/window-channels");
  const received: string[] = [];
  const handlers = new Map<string, () => void>();
  const window = {
    webContents: { isDestroyed: () => false },
    on: (name: string, fn: () => void) => handlers.set(name, fn),
  };
  const join = (enabled: boolean) => windows.registerWindowChannels(window as never,
    windows.WINDOW_KIND_FEDERATION_ACTIVITY, enabled ? [AGENT_EVENT_CHANNEL] : []);
  const registry = owner.desktop.registry;
  const stop = subscribeLocalTranscript(registry, event => {
    if (event.notification.method === "item/agentMessage/delta"
      && windows.subscribersForChannel(AGENT_EVENT_CHANNEL).includes(window.webContents as never)) {
      const { delta } = event.notification.params;
      if (typeof delta !== "string") throw new Error("Expected assistant text");
      received.push(delta);
    }
  }, windows.onLocalAgentMembershipChange);
  const emit = (delta: string) => { for (const listener of owner.listeners) void listener(text(delta)); };
  try {
    emit("before");
    join(true);
    emit("during");
    join(false);
    emit("after");
    join(true);
    emit("closing");
    handlers.get("close")!();
    handlers.get("closed")!();
    ownerCapabilities(registry).transcripts.stream.flush();
    expect(received).toEqual(["during", "closing"]);
  } finally {
    stop();
    windows._resetWindowChannelsForTests();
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

const message = (value: string) => ({
  id: "i", type: "message", text: value, role: "assistant", turn: { id: "active" },
});

it.each(["earlier", "earlierλ"])("preserves a pre-existing message when a refresh (%s) races a flush", async prefix => {
  const { client, owner } = await network(false);
  const read = () => client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  owner.entries.push(message("earlier"));
  expect(await read()).toMatchObject({ ok: true, value: { turns: [{ items: [{ content: "earlier" }] }] } });
  const gate = Promise.withResolvers<void>();
  owner.reads.set("t", gate.promise);
  const refresh = read();
  await drain();
  for (const listener of owner.listeners) void listener(text("λ"));
  ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
  owner.entries[owner.entries.length - 1] = message(prefix);
  gate.resolve();
  expect(await refresh).toMatchObject({ ok: true, value: { turns: [{ items: [{ content: "earlierλ" }] }] } });
});

// The same page and live run can come from different prior messages. The
// oracle uses the writer's ordered input, never an overlap with the page.
it.each([
  { flushed: false, prior: "earlierλ", batch: "λλ", sampled: "earlierλλ" },
  { flushed: true, prior: "earlierλ", batch: "λλ", sampled: "earlierλλ" },
  { flushed: true, prior: "earlier", batch: "λλ", sampled: "earlierλλ" },
  { flushed: false, prior: "earlier", batch: "λβ", sampled: "earlierλ" },
  { flushed: true, prior: "earlier", batch: "λβ", sampled: "earlierλ" },
  { flushed: false, prior: "earlier😀", batch: "😀😀", sampled: "earlier😀" },
  { flushed: true, prior: "earlier😀", batch: "😀λ", sampled: undefined },
])("recovers an unobserved start ($prior + $batch, page $sampled, flushed $flushed)", async ({ flushed, prior, batch, sampled }) => {
  const { client, owner } = await network(flushed);
  const gate = Promise.withResolvers<void>();
  owner.reads.set("t", gate.promise);
  const reads = vi.spyOn(owner.desktop.registry, "readThread");
  const installed = vi.fn(), changed = vi.fn(), failed = vi.fn();
  const sub = client.subscribeThread(thread, changed, failed, installed);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  const opening = sub.resume();
  await drain();
  for (const scalar of batch) emit(text(scalar));
  if (flushed) stream.flush();
  if (sampled !== undefined) owner.entries.push(message(sampled));
  gate.resolve();
  await opening;
  await drain();
  expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: E.ERR_CURSOR_EXPIRED }));
  expect(reads).toHaveBeenCalledOnce();
  expect(installed).not.toHaveBeenCalled();
  // An explicit second read can be just as stale as the first. A different
  // thread remains readable. Neither request drains the pending run.
  await sub.resume();
  expect(failed).toHaveBeenCalledTimes(2);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(stream.pendingText("codex", "t")?.delta).toBe(flushed ? undefined : batch);
  expect(await client.history.read({ thread: { ...thread, threadId: "other" }, limit: 1 }, 5000,
    new AbortController().signal)).toMatchObject({ ok: true });
  const final = prior + batch + "!";
  emit(text("!"));
  stream.flush();
  await drain();
  expect(installed).not.toHaveBeenCalled();
  expect(changed).not.toHaveBeenCalled();
  expect(reads).toHaveBeenCalledTimes(3);
  // A full completion is authoritative even if history still lags. Test
  // convergence both before and after the viewer resumes.
  const converge = () => {
    owner.entries.splice(1, owner.entries.length - 1, message(final));
  };
  if (flushed) converge();
  emit({ backend: "codex", notification: { method: "item/completed",
    params: { threadId: "t", turnId: "active", item: { id: "i", type: "agentMessage", text: final } } } });
  await sub.resume();
  await drain();
  expect(installed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    turns: [expect.objectContaining({ items: [expect.objectContaining({ content: final, offset: 0 })] })],
  }));
  converge();
  const next = (delta: string) => emit({ backend: "codex", notification: {
    method: "item/agentMessage/delta", params: { threadId: "t", turnId: "active", itemId: "j", delta },
  } });
  next("😀");
  stream.flush();
  next("λ");
  stream.flush();
  await drain();
  expect(changed.mock.calls).toMatchObject([[{ items: [{ content: "😀", offset: 0 }] }], [{ items: [{ content: "λ", offset: 4 }] }]]);
  expect(failed).toHaveBeenCalledTimes(2);
  expect(reads).toHaveBeenCalledTimes(4);
  sub.suspend();
});

it("expires each racing baseline instead of publishing an uncertain prefix", async () => {
  const { client, owner } = await network(true);
  owner.entries.push({ id: "i", type: "message", text: "partial", role: "assistant", turn: { id: "active" } });
  const read = owner.desktop.registry.readThread.bind(owner.desktop.registry);
  const reads = vi.spyOn(owner.desktop.registry, "readThread").mockImplementation(async request => {
    for (const listener of owner.listeners) void listener(text("λ"));
    return read(request);
  });
  const result = await client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  expect(result).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
  expect(reads).toHaveBeenCalledOnce();
  const retry = await client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  expect(retry).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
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

it("requires full completion of every unresolved item before accepting a lagging page", async () => {
  const { client, owner } = await network(false);
  const gate = Promise.withResolvers<void>();
  owner.reads.set("t", gate.promise);
  const read = () => client.history.read({ thread, limit: 1 }, 5000, new AbortController().signal);
  const opening = read();
  await drain();
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const complete = (id: string, text?: string) => emit({ backend: "codex", notification: {
    method: "item/completed", params: { threadId: "t", turnId: "active", item: { id, type: "agentMessage", text } },
  } });
  emit(text("λ"));
  emit({ backend: "codex", notification: {
    method: "item/agentMessage/delta", params: { threadId: "t", turnId: "active", itemId: "j", delta: "β" },
  } });
  gate.resolve();
  const expired = { ok: false, error: { code: E.ERR_CURSOR_EXPIRED } };
  expect(await opening).toMatchObject(expired);
  complete("j", "λβ");
  expect(await read()).toMatchObject(expired);
  complete("j", "λβ"); // Redelivery cannot drop the authoritative text.
  complete("i");
  expect(await read()).toMatchObject(expired);
  complete("i", "λλ");
  expect(await read()).toMatchObject({ ok: true, value: { turns: [{ items: [
    { itemId: "i", content: "λλ" }, { itemId: "j", content: "λβ" },
  ] }] } });
});

it("does not flush another reader's pending text to establish a new baseline", async () => {
  const { client, owner } = await network(false);
  const local = vi.fn();
  const off = subscribeLocalTranscript(owner.desktop.registry, local);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const installed = vi.fn(), changed = vi.fn(), failed = vi.fn();
  const sub = client.subscribeThread(thread, changed, failed, installed);
  try {
    emit(text("λλ"));
    owner.entries.push(message("earlierλλ"));
    await sub.resume();
    expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: E.ERR_CURSOR_EXPIRED }));
    expect(installed).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
    emit(text("!"));
    ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
    expect(local).toHaveBeenCalledExactlyOnceWith(text("λλ!"), true);
    owner.entries[1] = message("earlierλλλ!");
    emit({ backend: "codex", notification: { method: "turn/completed",
      params: { threadId: "t", turnId: "active", turn: { id: "active", status: "completed", output: [] } } } });
    await sub.resume();
    await drain();
    expect(installed.mock.calls).toMatchObject([[{ turns: [{ items: [{ content: "earlierλλλ!" }] }] }]]);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    sub.suspend();
    off();
  }
});

it("keeps pending provider parts out of the rich desktop cut, including repeated suffixes", async () => {
  const { owner, backend } = await network(true);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  const stream = ownerCapabilities(owner.desktop.registry).transcripts.stream;
  await backend.readThread(thread);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  emit(start);
  emit(text("λ"));
  owner.entries.push({ id: "i", type: "message", text: "λ", role: "assistant", turn: { id: "active" },
    parts: [{ type: "text", text: "λ" }] });
  const read = async () => (await backend.readThread(thread)).replay.entries.filter(entry => entry.id === "i");
  try {
    expect(await read()).toEqual([]);
    stream.flush();
    emit(text("λ"));
    owner.entries[1] = { ...message("λλ"), parts: [{ type: "text", text: "λλ" }] };
    expect(await read()).toMatchObject([{ text: "λ", parts: [{ type: "text", text: "λ" }] }]);
    stream.flush();
    expect(await read()).toMatchObject([{ text: "λλ", parts: [{ type: "text", text: "λλ" }] }]);
  } finally {
    stream.flush();
    vi.useRealTimers();
  }
});

it("pages before a committed live turn while its provider page still lags", async () => {
  const { owner, backend } = await network(false);
  const emit = (event: AgentEvent) => { for (const listener of owner.listeners) void listener(event); };
  await backend.readThread(thread);
  emit(start);
  emit(text("λ"));
  ownerCapabilities(owner.desktop.registry).transcripts.stream.flush();
  const latest = await backend.readThread({ ...thread, limit: 1 });
  expect(latest.replay.entries).toMatchObject([{ id: "i", text: "λ" }]);
  const before = latest.replay.pagination.previousCursor;
  expect(before).toBeTruthy();
  const earlier = await backend.readThread({ ...thread, before, limit: 1 });
  expect(earlier.replay.entries).toMatchObject([{ id: "msg" }]);
  expect(earlier.replay.pagination.hasPreviousPage).toBe(false);
  owner.entries.push({ id: "other", type: "message", role: "user", text: "?", turn: { id: "unknown" } });
  await expect(backend.readThread({ ...thread, before, limit: 1 })).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
});

it.each(["λ", ""])("keeps image slots relative to committed bytes for '%s'", committed => {
  const window = new TranscriptWindow();
  window.clear(true);
  if (committed) window.append("i", committed);
  const provider = committed ? committed + "β" : "";
  const items = historySegments([
    ...entrySegments({ ...message(provider), type: "message", role: "assistant", parts: [{ type: "image", url: "file:///image.png" }] }),
    { itemId: "i", origin: "message", role: "assistant", offset: 0, content: provider },
    { itemId: "i", origin: "message", role: "assistant", offset: Buffer.byteLength(provider) + 1, content: {
      transferId: "image", purpose: "transcriptMedia", mediaType: "image/png", owner: "owner",
      length: 1n, lifetime: 100n, digest: new Uint8Array(32), name: "image",
    } },
  ]);
  const snapshot = { epoch: 1n, seq: 1n };
  const cut = window.capture({
    snapshot, snapshotId: "test", length: 1, indexOf: () => 0, at: () => ({ turnId: "active", items }),
  }, snapshot, "active", committed ? { itemId: "i" } : undefined);
  expect(cut.at(0).items).toMatchObject([
    { origin: "desktop" }, { content: committed }, { offset: Buffer.byteLength(committed) + 1 },
  ]);
});
