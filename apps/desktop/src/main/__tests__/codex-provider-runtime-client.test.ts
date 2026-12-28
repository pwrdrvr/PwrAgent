import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type {
  AppServerNotification,
  AppServerPendingRequestNotification,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { CodexModelProviderSettings } from "@pwragent/shared/codex-model-providers";
import type { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { createProviderRuntimeClient } from "../codex-app-server/provider-runtime-client";
import type { NativeVoiceNotification } from "../codex-app-server/native-voice-protocol";

const bonsai: CodexModelProviderSettings = {
  id: "bonsai", name: "Bonsai", baseUrl: "http://127.0.0.1:18080/v1", models: ["Bonsai.gguf"], compatibility: "bonsai",
};

function fixture() {
  const notifications = new Set<(event: AppServerNotification) => void>();
  const requests = new Set<(event: AppServerPendingRequestNotification) => Promise<unknown>>();
  const exits = new Set<() => void>();
  const realtimeEvents = new Set<(event: NativeVoiceNotification) => void>();
  const realtimeDisconnects = new Set<() => void>();
  const providers = new Map<string, string>();
  const reported = new Map<string, string>();
  const raw = {
    generateTitle: vi.fn(async (params: { model?: string }) => ({ status: "ok", model: params.model ?? "gpt-6-luna" })),
    resolveHelperModelSelection: vi.fn(async (params: { model?: string }) => ({ model: params.model ?? "gpt-6-luna" })),
    generateStructuredObject: vi.fn(async (params: { model?: string }) => ({ status: params.model === "Bonsai.gguf" ? "ok" : "unavailable" })),
    startThread: vi.fn(async () => ({ threadId: "new-thread" })),
    forkThread: vi.fn(async () => ({ threadId: "forked-thread" })),
    startTurn: vi.fn(async () => ({ turnId: "turn" })),
    interruptTurn: vi.fn(async () => undefined),
    steerTurn: vi.fn(async () => ({ threadId: "new-thread", turnId: "turn" })),
    terminateBackgroundTerminal: vi.fn(async () => true),
    retireReviewThread: vi.fn(async () => true),
    startRealtime: vi.fn(async () => undefined),
    readThreadSummary: vi.fn(async () => ({ id: "persisted" })),
    readHistoryTail: vi.fn(async () => ({ kind: "page" })),
    readThread: vi.fn(async () => ({ entries: [] })),
    readThreadToolInvocation: vi.fn(async () => []),
    readTurnRoot: vi.fn(async () => "root-turn"),
    listThreads: vi.fn(async () => []),
    listMcpServers: vi.fn(async () => []),
    recoverInvalidPersistedResponseMessageIds: vi.fn(async () => ({})),
    modelProviderForThread: (id: string) => providers.get(id),
    reportedModelProviderForThread: (id: string) => reported.get(id),
    close: vi.fn(async () => undefined),
    resetAppServerRestarts: vi.fn(),
    getAppServerRestartStatus: vi.fn(() => ({ stopped: false })),
    onNotification: (listener: (event: AppServerNotification) => void) => {
      notifications.add(listener); return () => notifications.delete(listener);
    },
    onRequest: (listener: (event: AppServerPendingRequestNotification) => Promise<unknown>) => {
      requests.add(listener); return () => requests.delete(listener);
    },
    onAppServerUnexpectedExit: (listener: () => void) => {
      exits.add(listener); return () => exits.delete(listener);
    },
    onRealtimeEvent: (listener: (event: NativeVoiceNotification) => void) => {
      realtimeEvents.add(listener); return () => realtimeEvents.delete(listener);
    },
    onRealtimeDisconnect: (listener: () => void) => {
      realtimeDisconnects.add(listener); return () => realtimeDisconnects.delete(listener);
    },
  };
  return { raw, client: raw as unknown as CodexAppServerClient, providers, reported, notifications, requests, exits, realtimeEvents, realtimeDisconnects };
}

describe("provider-specific Codex runtimes", () => {
  it("keeps generated starts and subsequent turns on their owning provider, regardless of interleaving", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("openai", "flint", "mathos"), { minLength: 1, maxLength: 25, size: "max" }), async (sequence) => {
      const clients = { openai: fixture(), flint: fixture(), mathos: fixture() };
      for (const [id, value] of Object.entries(clients)) value.raw.startThread.mockImplementation(async () => ({ threadId: `${id}-thread` }));
      const providers = [
        { id: "flint", name: "Flint", baseUrl: "http://localhost:8080/v1", models: ["model"] },
        { id: "mathos", name: "MathOS", baseUrl: "https://mathos.example/v1", models: ["model"] },
      ];
      const client = createProviderRuntimeClient(clients.openai.client, {
        resolveProviders: () => providers,
        create: (provider) => clients[provider.id as "flint" | "mathos"].client,
      });
      for (const id of sequence) {
        const result = await client.startThread({ model: id === "openai" ? "gpt-5.5" : `@${id}/model` });
        expect(result.threadId).toBe(`${id}-thread`);
        await client.startTurn({ threadId: result.threadId, input: [] });
      }
      for (const [id, value] of Object.entries(clients)) {
        const count = sequence.filter((entry) => entry === id).length;
        expect(value.raw.startThread).toHaveBeenCalledTimes(count);
        expect(value.raw.startTurn).toHaveBeenCalledTimes(count);
      }
      await client.close();
    }), { numRuns: 30 });
  });
  function setup() {
    const primary = fixture();
    const local = fixture();
    const providers = [bonsai];
    const create = vi.fn(() => local.client);
    const client = createProviderRuntimeClient(primary.client, { resolveProviders: () => providers, create });
    return { primary, local, create, client, providers };
  }
  it("runs an exact qualified helper against only its selected runtime's native model catalog", async () => {
    const { client, primary, local } = setup();
    const call = (model: string) => client.generateStructuredObject({
      model, requireExactModel: true, helper: "token_miser_capture_codex", system: "", prompt: "", schema: {}, isMatch: () => true,
    });
    await expect(call("@bonsai/Bonsai.gguf")).resolves.toMatchObject({ status: "ok" });
    await expect(call("@removed/Bonsai.gguf")).resolves.toMatchObject({ status: "unavailable" });
    expect(local.raw.generateStructuredObject).toHaveBeenCalledTimes(1);
    expect(primary.raw.generateStructuredObject).not.toHaveBeenCalled();
    await client.close();
  });

  it("uses the saved title provider for both title generation and its model preview", async () => {
    const primary = fixture();
    const local = fixture();
    let savedModel: string | undefined;
    const client = createProviderRuntimeClient(primary.client, {
      resolveProviders: () => [bonsai],
      create: () => local.client,
      resolveTitleHelperModels: () => [savedModel],
    });
    const title = { backend: "codex" as const, threadId: "parent-openai-thread", prompt: "",
      schema: {}, schemaName: "thread_title", promptVersion: "v3", timeoutMs: 1000 };
    try {
      await expect(client.generateTitle(title)).resolves.toMatchObject({ model: "gpt-6-luna" });
      const { threadId } = await client.startThread({ model: "@bonsai/Bonsai.gguf" });
      await client.generateTitle({ ...title, threadId });
      expect(local.raw.generateTitle).toHaveBeenCalledWith({ ...title, threadId });
      savedModel = "@bonsai/Bonsai.gguf";
      await expect(client.generateTitle(title)).resolves.toMatchObject({ model: savedModel });
      await expect(client.resolveHelperModelSelection({ helper: "thread_titles" })).resolves.toMatchObject({ model: savedModel });
      expect(local.raw.generateTitle).toHaveBeenCalledWith({ ...title, model: "Bonsai.gguf" });
      expect(local.raw.resolveHelperModelSelection).toHaveBeenCalledWith({ helper: "thread_titles", model: "Bonsai.gguf" });
      expect(primary.raw.generateTitle).toHaveBeenCalledExactlyOnceWith(title);
    } finally { await client.close(); }
  });

  it.each([
    { verification: "removed", fallback: undefined, expected: "gpt-6-luna" },
    { verification: "unverified", fallback: "gpt-5.5", expected: "gpt-5.5" },
    { verification: "unverified", fallback: "@bonsai/Bonsai.gguf", expected: "@bonsai/Bonsai.gguf" },
  ])("uses $expected for both title entry points when the Portable choice is $verification", async ({ verification, fallback, expected }) => {
    const primary = fixture();
    const local = fixture();
    const saved = "@flint/fixture";
    const portable: CodexModelProviderSettings = {
      id: "flint", name: "Flint", baseUrl: "https://fixture.example/v1", toolDiscovery: "portable",
      modelMetadata: verification === "removed" ? [] : [{ id: "fixture", supportsPortableDiscovery: false }],
    };
    const create = vi.fn(() => local.client);
    if (fallback && !fallback.startsWith("@")) {
      // The primary client resolves plain Helper models against its own catalog.
      primary.raw.generateTitle.mockResolvedValue({ status: "ok", model: fallback });
      primary.raw.resolveHelperModelSelection.mockResolvedValue({ model: fallback });
    }
    const client = createProviderRuntimeClient(primary.client, {
      resolveProviders: () => [portable, bonsai],
      create,
      resolveTitleHelperModels: () => [saved, fallback],
    });
    try {
      const title = { backend: "codex" as const, threadId: "parent-openai-thread", prompt: "",
        schema: {}, schemaName: "thread_title", promptVersion: "v3", timeoutMs: 1000 };
      await expect(client.startThread({ model: saved })).rejects.toThrow("Test portable discovery");
      const [preview, generated] = await Promise.all([
        client.resolveHelperModelSelection({ helper: "thread_titles" }),
        client.generateTitle(title),
      ]);
      expect([preview.model, generated.model]).toEqual([expected, expected]);
      expect(create.mock.calls).toEqual(expected.startsWith("@") ? [[bonsai]] : []);
    } finally { await client.close(); }
  });

  it("routes verified portable models to their owner independently of native search and rejects unverified models", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), async (native, verified) => {
      const { primary, local, create, client, providers } = setup();
      const configured: CodexModelProviderSettings = { id: "flint", name: "Flint", baseUrl: "https://fixture.example/v1",
        toolDiscovery: "portable", modelMetadata: [{ id: "fixture", supportsSearchTool: native, supportsPortableDiscovery: verified }] };
      providers.push(configured);
      if (verified) {
        await client.startThread({ model: "@flint/fixture" });
        expect(create).toHaveBeenCalledWith(configured);
        expect(local.raw.startThread).toHaveBeenCalledOnce();
      } else await expect(client.startThread({ model: "@flint/fixture" })).rejects.toThrow("Test portable discovery");
      expect(primary.raw.startThread).not.toHaveBeenCalled();
      await expect(client.startThread({ model: "@flint/other" })).rejects.toThrow("Test portable discovery");
    }), { numRuns: 20 });
  });

  it("routes Bonsai starts and subsequent operations to one lazy client while OpenAI stays on the primary", async () => {
    const { primary, local, create, client } = setup();
    expect(create).not.toHaveBeenCalled();
    await client.startThread({ model: "gpt-5.5" });
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    Object.assign(primary.raw, { hasPendingFirstTurn: () => false });
    Object.assign(local.raw, { hasPendingFirstTurn: (id: string) => id === "new-thread" });
    expect(client.hasPendingFirstTurn("new-thread")).toBe(true);
    await client.startTurn({ threadId: "new-thread", input: [{ type: "text", text: "hello" }] });
    await client.interruptTurn({ threadId: "new-thread", turnId: "turn" });
    expect(primary.raw.startThread).toHaveBeenCalledWith({ model: "gpt-5.5" });
    expect(local.raw.startThread).toHaveBeenCalledWith({ model: "@bonsai/Bonsai.gguf" });
    expect(local.raw.startTurn).toHaveBeenCalledOnce();
    expect(local.raw.interruptTurn).toHaveBeenCalledOnce();
    expect(primary.raw.startTurn).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledExactlyOnceWith(bonsai);
  });

  it("keeps a configured provider's execution metadata off the primary runtime", async () => {
    const { primary, local, create, client, providers } = setup();
    const configured = { id: "mathos", name: "MathOS", baseUrl: "https://mathos.example/v1",
      modelMetadata: [{ id: "kimi", contextWindow: 262144, supportsSearchTool: true }] };
    providers.push(configured);
    await client.startThread({ model: "@mathos/kimi" });
    expect(create).toHaveBeenCalledWith(configured);
    expect(local.raw.startThread).toHaveBeenCalledWith({ model: "@mathos/kimi" });
    expect(primary.raw.startThread).not.toHaveBeenCalled();
  });

  it("isolates configured providers even before execution metadata has been saved", async () => {
    const { primary, local, create, client, providers } = setup();
    const configured = { id: "mathos", name: "MathOS", baseUrl: "https://mathos.example/v1", models: ["kimi"] };
    providers.push(configured);
    await client.startThread({ model: "@mathos/kimi" });
    expect(create).toHaveBeenCalledWith(configured);
    expect(local.raw.startThread).toHaveBeenCalledWith({ model: "@mathos/kimi" });
    expect(primary.raw.startThread).not.toHaveBeenCalled();
  });

  it("retires a review through its owning provider runtime", async () => {
    const { primary, local, client } = setup();
    primary.providers.set("review-child", "bonsai");
    const params = { threadId: "review-child", parentThreadId: "review-parent" };
    expect(await client.retireReviewThread(params)).toBe(true);
    expect(local.raw.retireReviewThread).toHaveBeenCalledExactlyOnceWith(params);
    expect(primary.raw.retireReviewThread).not.toHaveBeenCalled();
  });

  it("a passive tail uses existing runtimes without discovery, construction or adoption", async () => {
    const { client, primary, local, create } = setup();
    const read = () => client.readHistoryTail({
      backend: "codex", threadId: "persisted", items: 1, bytes: 64, signal: new AbortController().signal,
    });
    await read();
    expect(create).not.toHaveBeenCalled();
    expect(primary.raw.readThreadSummary).not.toHaveBeenCalled();
    expect(primary.raw.readHistoryTail).toHaveBeenCalledOnce();
    // Discovering an active provider later must change the source.
    primary.providers.set("persisted", "bonsai");
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    await read();
    expect(local.raw.readHistoryTail).toHaveBeenCalledOnce();
    expect(primary.raw.readThreadSummary).not.toHaveBeenCalled();
    await client.close();
  });

  it("inspects cold metadata once without a provider discovery read that wakes the runtime", async () => {
    const { primary, local, client } = setup();
    primary.providers.set("persisted", "bonsai");
    await client.readThreadSummary("persisted", { ifRunning: true });
    expect(primary.raw.readThreadSummary).toHaveBeenCalledExactlyOnceWith("persisted", { ifRunning: true });
    expect(local.raw.readThreadSummary).not.toHaveBeenCalled();
  });

  it("resolves persisted thread ownership through App Server before a turn, including plain model IDs", async () => {
    const { primary, local, client } = setup();
    primary.providers.set("persisted", "bonsai");
    await client.startTurn({ threadId: "persisted", model: "Bonsai.gguf", input: [{ type: "text", text: "hello" }] });
    expect(primary.raw.readThreadSummary).toHaveBeenCalledWith("persisted");
    expect(local.raw.startTurn).toHaveBeenCalledOnce();
    await expect(client.startTurn({ threadId: "persisted", model: "@another/model", input: [] })).rejects.toThrow("Hand it off");
  });

  it("forks a handed-off rollout without reading its source thread, which only the sending machine has", async () => {
    const { primary, local, client } = setup();
    // What Codex answers thread/read for an ID it never stored.
    primary.raw.readThreadSummary.mockRejectedValue(new Error("json-rpc error (-32600): thread not loaded: remote-source"));
    const params = { threadId: "remote-source", path: "/state/thread-handoffs/incoming-1/thread.jsonl", cwd: "/worktrees/a" };
    await expect(client.forkThread({ ...params, model: "gpt-5.5" })).resolves.toEqual({ threadId: "forked-thread" });
    expect(primary.raw.forkThread).toHaveBeenCalledExactlyOnceWith({ ...params, model: "gpt-5.5" });
    // A requested provider still picks the runtime.
    await client.forkThread({ ...params, model: "@bonsai/Bonsai.gguf" });
    expect(local.raw.forkThread).toHaveBeenCalledOnce();
    expect(primary.raw.readThreadSummary).not.toHaveBeenCalled();
    // A fork of a local thread still resolves its owner first.
    await expect(client.forkThread({ threadId: "remote-source", cwd: "/worktrees/a" })).rejects.toThrow("thread not loaded");
  });

  it("reports a runtime thread's provider, and any other thread's as Codex named it", async () => {
    const { primary, client } = setup();
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    primary.reported.set("ollama-thread", "ollama");
    expect(client.reportedModelProviderForThread("new-thread")).toBe("bonsai");
    expect(client.reportedModelProviderForThread("ollama-thread")).toBe("ollama");
    expect(client.reportedModelProviderForThread("unread-thread")).toBeUndefined();
  });

  it("keeps live operations on their owner after provider removal until the pool closes", async () => {
    const { primary, local, client, providers } = setup();
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    providers.splice(0);
    await client.interruptTurn({ threadId: "new-thread", turnId: "turn" });
    await client.steerTurn({ threadId: "new-thread", expectedTurnId: "turn", input: [] });
    await client.terminateBackgroundTerminal("new-thread", "process");
    expect(local.raw.interruptTurn).toHaveBeenCalledOnce();
    expect(local.raw.steerTurn).toHaveBeenCalledOnce();
    expect(local.raw.terminateBackgroundTerminal).toHaveBeenCalledWith("new-thread", "process");
    expect(primary.raw.interruptTurn).not.toHaveBeenCalled();
    expect(primary.raw.steerTurn).not.toHaveBeenCalled();
    expect(primary.raw.terminateBackgroundTerminal).not.toHaveBeenCalled();
    await client.close();
    expect(local.raw.close).toHaveBeenCalledOnce();
    await client.startThread({ model: "gpt-5.5" });
    expect(primary.raw.startThread).toHaveBeenCalledOnce();
  });

  it("routes scoped realtime events and disconnects to the voice session's runtime", async () => {
    const { primary, local, client } = setup();
    primary.providers.set("persisted", "bonsai");
    const localEvent = vi.fn();
    const localDisconnect = vi.fn();
    const primaryDisconnect = vi.fn();
    const stopEvent = client.onRealtimeEvent(localEvent, "persisted");
    const stopDisconnect = client.onRealtimeDisconnect(localDisconnect, "persisted");
    const stopPrimary = client.onRealtimeDisconnect(primaryDisconnect, "openai-thread");
    await client.startRealtime({ threadId: "persisted", outputModality: "audio", transport: { type: "webrtc", sdp: "offer" } });
    expect(local.raw.startRealtime).toHaveBeenCalledOnce();
    const event: NativeVoiceNotification = { method: "thread/realtime/sdp", params: { threadId: "persisted", sdp: "answer" } };
    for (const listener of local.realtimeEvents) listener(event);
    expect(localEvent).toHaveBeenCalledWith(event);
    for (const listener of local.realtimeDisconnects) listener();
    expect(localDisconnect).toHaveBeenCalledOnce();
    expect(primaryDisconnect).not.toHaveBeenCalled();
    for (const listener of primary.realtimeEvents) listener(event);
    expect(localEvent).toHaveBeenCalledOnce();
    for (const listener of primary.realtimeDisconnects) listener();
    expect(primaryDisconnect).toHaveBeenCalledOnce();
    expect(localDisconnect).toHaveBeenCalledOnce();
    stopEvent(); stopDisconnect(); stopPrimary();
    expect(local.realtimeEvents.size + primary.realtimeEvents.size).toBe(0);
    expect(local.realtimeDisconnects.size + primary.realtimeDisconnects.size).toBe(0);
    const lateListener = vi.fn();
    const stopLate = client.onRealtimeEvent(lateListener, "persisted");
    for (const listener of local.realtimeEvents) listener(event);
    expect(lateListener).toHaveBeenCalledWith(event);
    stopLate();
  });

  it("reads persisted history without needing a local inference server and uses the live owner once started", async () => {
    const { primary, local, create, client } = setup();
    primary.providers.set("persisted", "bonsai");
    await client.readThread({ threadId: "persisted" });
    expect(primary.raw.readThread).toHaveBeenCalledOnce();
    expect(create).not.toHaveBeenCalled();
    await client.startTurn({ threadId: "persisted", input: [] });
    await client.readThread({ threadId: "persisted" });
    expect(local.raw.readThread).toHaveBeenCalledOnce();
  });

  it("routes tool details and turn ancestry through history fallback, then their live owner", async () => {
    const { primary, local, create, client } = setup();
    primary.providers.set("persisted", "bonsai");
    const turn = { threadId: "persisted", turnId: "turn" };
    const invocation = { ...turn, itemId: "command" };
    await client.readThreadToolInvocation(invocation);
    await client.readTurnRoot(turn);
    expect(primary.raw.readThreadToolInvocation).toHaveBeenCalledWith(invocation);
    expect(primary.raw.readTurnRoot).toHaveBeenCalledWith(turn);
    expect(create).not.toHaveBeenCalled();
    await client.startTurn({ threadId: "persisted", input: [] });
    await client.readThreadToolInvocation(invocation);
    await client.readTurnRoot(turn);
    expect(local.raw.readThreadToolInvocation).toHaveBeenCalledExactlyOnceWith(invocation);
    expect(local.raw.readTurnRoot).toHaveBeenCalledExactlyOnceWith(turn);
    await client.readThreadToolInvocation({ ...invocation, threadId: "openai-thread" });
    await client.readTurnRoot({ ...turn, threadId: "openai-thread" });
    expect(primary.raw.readThreadToolInvocation).toHaveBeenLastCalledWith({ ...invocation, threadId: "openai-thread" });
    expect(primary.raw.readTurnRoot).toHaveBeenLastCalledWith({ ...turn, threadId: "openai-thread" });
    expect(local.raw.readThreadToolInvocation).toHaveBeenCalledOnce();
    expect(local.raw.readTurnRoot).toHaveBeenCalledOnce();
  });

  it("keeps a stopped Bonsai process out of the global OpenAI restart status", async () => {
    const { primary, local, client } = setup();
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    local.raw.getAppServerRestartStatus.mockReturnValue({ stopped: true });
    expect(client.getAppServerRestartStatus()).toEqual({ stopped: false });
    expect(primary.raw.getAppServerRestartStatus).toHaveBeenCalled();
    expect(local.raw.getAppServerRestartStatus).not.toHaveBeenCalled();
  });

  it("propagates events and keeps request IDs and unexpected exits scoped to their runtime", async () => {
    const { primary, local, client } = setup();
    primary.raw.startThread.mockResolvedValueOnce({ threadId: "openai-thread" });
    const notifications = vi.fn();
    const requests = vi.fn(async () => ({ approved: true }));
    const exits = vi.fn();
    client.onNotification(notifications);
    client.onRequest(requests);
    client.onAppServerUnexpectedExit(exits);
    await client.startThread({ model: "gpt-5.5" });
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    const event = { method: "turn/completed", params: { threadId: "new-thread", turn: { id: "turn", status: "completed" } } } as AppServerNotification;
    for (const listener of local.notifications) listener(event);
    expect(notifications).toHaveBeenCalledWith(event);
    for (const listener of local.requests) await listener({ method: "item/tool/call", params: { threadId: "new-thread", requestId: "1" } });
    expect(requests).toHaveBeenCalledWith(expect.objectContaining({ params: { threadId: "new-thread", requestId: "bonsai:1" } }));
    for (const listener of local.exits) listener();
    expect(exits).toHaveBeenLastCalledWith(new Set(["new-thread"]));
    for (const listener of primary.exits) listener();
    expect(exits).toHaveBeenLastCalledWith(new Set(["openai-thread"]));
  });

  it("moves every runtime to a new selection and applies it only when all moved", async () => {
    const { primary, local, client: proxy } = setup();
    const client = proxy as typeof proxy & {
      rolloverAppServer(params: { selection: number }): Promise<unknown>;
    };
    const rollover = (outcome: unknown) => vi.fn(async () => outcome);
    const primaryRollover = rollover({ kind: "promoted", generation: 2 });
    const localRollover = rollover({ kind: "failed", error: "provider bridge failed" });
    Object.assign(primary.raw, { rolloverAppServer: primaryRollover });
    Object.assign(local.raw, { rolloverAppServer: localRollover });
    // Without a runtime yet, only the primary takes part.
    expect(await client.rolloverAppServer({ selection: 1 })).toEqual({ kind: "promoted", generation: 2 });
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    expect(await client.rolloverAppServer({ selection: 2 })).toEqual({ kind: "failed", error: "provider bridge failed" });
    expect(primaryRollover).toHaveBeenLastCalledWith({ selection: 2 });
    expect(localRollover).toHaveBeenCalledWith({ selection: 2 });
  });

  it("limits an exit to the threads of the one generation that exited", async () => {
    const { primary, client } = setup();
    primary.raw.startThread
      .mockResolvedValueOnce({ threadId: "draining-thread" })
      .mockResolvedValueOnce({ threadId: "current-thread" });
    const exits = vi.fn();
    client.onAppServerUnexpectedExit(exits);
    await client.startThread({ model: "gpt-5.5" });
    await client.startThread({ model: "gpt-5.5" });
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    // A generation pool names the replaced process's threads; the current
    // process's turns, and another provider's, did not end with it.
    for (const listener of primary.exits) (listener as (threadIds?: ReadonlySet<string>) => void)(new Set(["draining-thread", "new-thread"]));
    expect(exits).toHaveBeenLastCalledWith(new Set(["draining-thread"]));
  });

  it("runs recovery on the owning client and closes every runtime even when one close fails", async () => {
    const { primary, local, create, client } = setup();
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    await client.recoverInvalidPersistedResponseMessageIds({ threadId: "new-thread", failureMessage: "fixture" });
    expect(local.raw.recoverInvalidPersistedResponseMessageIds).toHaveBeenCalledOnce();
    expect(primary.raw.recoverInvalidPersistedResponseMessageIds).not.toHaveBeenCalled();
    primary.raw.close.mockRejectedValueOnce(new Error("primary close failed"));
    await expect(client.close()).rejects.toThrow("primary close failed");
    expect(local.raw.close).toHaveBeenCalledOnce();
    await client.startThread({ model: "@bonsai/Bonsai.gguf" });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("does not revive a runtime when close races a persisted-ownership read", async () => {
    const { primary, create, client } = setup();
    let finish!: () => void;
    primary.providers.set("persisted", "bonsai");
    primary.raw.readThreadSummary.mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve({ id: "persisted" });
    }));
    const turn = client.startTurn({ threadId: "persisted", input: [] });
    const rejected = expect(turn).rejects.toThrow("closed during routing");
    await client.close();
    finish();
    await rejected;
    expect(create).not.toHaveBeenCalled();
  });
});

it("routes a private Director worker by model and recognizes its ID across the pool", async () => {
  const primary = fixture();
  const custom = fixture();
  const handle = { threadId: "private-director", stop: vi.fn(async () => {}) };
  const customStart = vi.fn(async () => handle);
  const primaryStart = vi.fn(async () => ({ threadId: "wrong-runtime" }));
  Object.assign(primary.raw, { startDirectorWorker: primaryStart, isDirectorWorker: () => false });
  Object.assign(custom.raw, { startDirectorWorker: customStart, isDirectorWorker: (id: string) => id === handle.threadId });
  const client = createProviderRuntimeClient(primary.client, { resolveProviders: () => [bonsai], create: () => custom.client });
  const worker = await client.startDirectorWorker({ model: "@bonsai/Bonsai.gguf" }, {
    notify: () => {}, request: async () => undefined, idle: () => {},
  });
  expect(worker).toBe(handle);
  expect(primaryStart).not.toHaveBeenCalled();
  expect(client.isDirectorWorker(handle.threadId)).toBe(true);
});
