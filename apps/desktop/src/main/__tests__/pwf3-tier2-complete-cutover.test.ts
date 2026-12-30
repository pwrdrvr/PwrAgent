import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { commands, queries, PeerRole, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import type { ReadUsageActivityResponse } from "@pwragent/shared/contracts/usage-activity";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { createDesktopPlatformHandlers } from "../federation/pwf3-desktop-platform-handlers";
import type { FederationMessagingDestinationOperation as DestinationOperation } from "../federation/federation-messaging-tools";
import { requestNativeMessagingDestination, requestNativeOutpostHostPolicy, requestNativeOutpostModels, requestNativeOutpostUpdate } from "../federation/pwf3-desktop-remote-services";
import { buildDesktopPlatformServices } from "../federation/pwf3-desktop-owner-bindings";
import { prepareDesktopTurnInput } from "../federation/federation-turn-input-attachments";
import { FederationShutdown } from "../federation/federation-shutdown";
import { network } from "./helpers/pwf3-desktop-network";

it("checks registry size and production Outpost and to-do bindings", () => {
  expect(Object.keys(queries)).toHaveLength(88);
  expect(queries["git.review"]).toBeDefined();
  expect(Object.keys(commands)).toHaveLength(168);
  const noop = vi.fn(async () => ({})) as unknown as never;
  const ports = buildDesktopPlatformServices({
    owner: "owner",
    desktop: {
      registry: {} as never,
      backend: {} as never,
      reviews: {} as never,
      questions: {} as never,
      notices: noop,
      research: {} as never,
      overlay: {
        getThreadOverlayState: vi.fn(),
        readThreadToolAccounting: vi.fn(),
        readThreadPricing: vi.fn(),
      },
      navigation: {
        markLocalThreadSeen: vi.fn(),
        setLocalDirectoryPin: vi.fn(),
        setLocalThreadSnooze: vi.fn(),
        setLocalThreadSettled: vi.fn(),
      },
      admin: { readApplications: vi.fn(), getLoadStatus: vi.fn() },
      recents: { listModelSettingsRecents: vi.fn(), recordModelSettingsRecent: vi.fn() },
      messagingPlatforms: vi.fn(async () => []),
      handoff: () => undefined,
      launchpadAuthority: { launchpad: vi.fn() },
      factoryProjects: async () => ({ projects: [] }),
      projects: { handle: vi.fn(async () => ({ action: "listRoots" as const, roots: [] })) },
      checkoutCatalog: vi.fn(),
      reviewedStart: { get: vi.fn(), run: vi.fn() },
      readReview: vi.fn(),
      listThreadEnvironments: vi.fn(),
      turnViewers: {} as never,
      preview: {} as never,
      receiveAttachment: vi.fn(async () => true),
      outpostHost: {
        modelSync: vi.fn(async () => true),
        update: vi.fn(async () => true),
        shutdown: vi.fn(async () => true),
      },
    },
    services: {} as never,
    isThreadServices: (_s): _s is never => false,
    pty: {
      service: { resize: vi.fn(), ack: vi.fn(), close: vi.fn(), snapshot: vi.fn() },
      owns: () => true,
      *sessions() {},
      state: () => ({ typedState: { sessionId: "s", state: "attached" }, snapshot: { epoch: 1n, seq: 0n } }),
      open: vi.fn(),
      reattach: vi.fn(),
      detach: vi.fn(),
      rename: vi.fn(),
    },
    leaseTarget: { getStore: () => undefined } as never,
    input: vi.fn(async () => []),
    upload: vi.fn(async () => true),
  });
  const handlers = createDesktopPlatformHandlers(ports);
  // Every platform handler including the 3 outpost commands must be bound.
  expect(typeof handlers.writes.outpostModelSync).toBe("function");
  expect(typeof handlers.writes.outpostUpdate).toBe("function");
  expect(typeof handlers.writes.outpostShutdown).toBe("function");
  expect(typeof handlers.writes.todoReview).toBe("function");
  expect(typeof handlers.writes.todoAction).toBe("function");
  const caller = { authenticatedOrigin: "viewer", role: PeerRole.client, grants: 8191n, signal: AbortSignal.timeout(5000) };
  const work = { ...caller, key: "k", workId: "id" };
  const stream = { lease: "lease", port: 9000, streamId: 1, expiresAtMs: 200n };
  for (const unsupported of [
    () => ports.streams.open("s", stream, work), () => ports.streams.close("s", stream, work),
    () => ports.todos.acknowledge("feed", 2n, work), () => ports.git.diff("dir", "base", "head", caller),
    () => ports.host.probe(caller),
  ]) expect(unsupported).toThrow(expect.objectContaining({ code: E.ERR_PROFILE_UNSUPPORTED }));
});

it.each([false, true])("reconstructs rich transcripts (activity, plan, review, reasoning) and accounting natively without legacy fallback (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const thread = { backend: "codex" as const, threadId: "t" };
  owner.entries.splice(0, owner.entries.length,
    { type: "message", id: "m-user", role: "user", text: "Audit this", turn: { id: "turn-1" } },
    { type: "reasoning", id: "r-1", turn: { id: "turn-1" }, summary: ["Checking files"], content: ["Detailed thought"], preview: "Checking files" },
    { type: "activity", id: "a-1", turn: { id: "turn-1" }, summary: "Read 2 files", details: [{ id: "d-1", kind: "read", label: "index.ts", markdown: "export {}" }] },
    { type: "plan", id: "p-1", turn: { id: "turn-1" }, markdown: "1. Migrate tags\n2. Delete legacy", steps: [] },
    { type: "message", id: "m-asst", role: "assistant", text: "Done", turn: { id: "turn-1" } },
  );
  const accounting = { summaries: [{
    toolName: "test", category: "build-test" as const, invocationCount: 3, estimatedOutputTokens: 184,
    outputChars: 49, outputLines: 6, warningLines: 2, errorLines: 1, infoLines: 3, debugLines: 0,
    noisyInvocationCount: 1, lastObservedAt: 800,
  }], invocations: [], alerts: [] };
  owner.desktop.overlay.readThreadToolAccounting = async () => accounting;
  const result = await backend.readThread({ ...thread, includeAccounting: true });
  expect(legacy).not.toHaveBeenCalled();
  expect(result.replay.entries.map(e => e.type)).toEqual(["message", "reasoning", "activity", "plan", "message"]);
  expect(result.replay.messages.map(m => m.text)).toEqual(["Audit this", "Done"]);
  expect(result.toolAccounting).toEqual(accounting);
});

it.each([false, true])("keeps retained media bytes, preview flags, versions and owner scope (gateway %s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const dataBase64 = Buffer.from([1, 230, 255, 103]).toString("base64");
  const image = { mimeType: "image/png", dataBase64, preview: true as const };
  const cover = { dataUrl: "data:image/png;base64," + dataBase64, pageCount: 4, width: 8, height: 6 };
  const audio = "data:audio/mpeg;base64," + dataBase64;
  const pdf = { dataBase64, offset: 3, bytesRead: 4, totalBytes: 20, fileVersion: "revision" };
  const read = vi.fn(async () => pdf);
  Object.assign(owner.desktop.backend, {
    readTranscriptImage: async () => image, renderTranscriptPdfCover: async () => cover,
    readTranscriptAudio: async () => audio, readTranscriptPdf: read,
  });
  const path = "/retained/a.pdf";
  const request = { path, offset: 3, maxBytes: 4 };
  expect(await backend.readTranscriptPdf(request)).toEqual(pdf);
  expect(read).toHaveBeenCalledWith(request);
  expect(await backend.renderTranscriptPdfCover({ path })).toEqual(cover);
  expect(await backend.readTranscriptImage({ url: "pwragent-image://file/one", preview: true })).toEqual(image);
  expect(await backend.readTranscriptAudio({ path: "/retained/audio.mp3" })).toEqual(audio);
  owner.permissions.filePull = false;
  await expect(backend.readTranscriptPdf(request)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(read).toHaveBeenCalledOnce();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("enforces explicit admin grants for admin.* and outpost.* operations (gateway %s)", async routed => {
  const deniedNet = await network(routed, false, undefined, undefined, undefined, false);
  await expect(deniedNet.backend.readDesktop({ tag: "admin.load", selector: {} }))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(deniedNet.legacy).not.toHaveBeenCalled();

  const adminNet = await network(routed, false, undefined, undefined, undefined, true);
  const facts = {
    effectiveRole: "contained", federationRole: "full", executionModes: ["auto"],
    agentNetworkByMode: { default: false, auto: true }, approvals: "ask", codexOpenAiProviderEnabled: false,
  } as const;
  const load = vi.fn(async () => ({ enabled: true, version: 1, facts: { ...facts, executionModes: [...facts.executionModes] } }));
  adminNet.owner.desktop.adminHost = { hostPolicy: load };
  expect(await requestNativeOutpostHostPolicy(adminNet.client)).toEqual({ policy: facts });
  expect(load).toHaveBeenCalledOnce();
  await expect(adminNet.backend.readDesktop({ tag: "admin.load", selector: {} }))
    .resolves.toEqual({ busy: 2, capacity: 8 });
  const now = BigInt(Date.now());
  const scheduled = adminNet.client.command({
    owner: "owner", tag: "outpost.shutdown", target: { owner: "owner" },
    requestId: "shut-1", createdAtMs: now, payloadHash: new Uint8Array(32),
    typedInput: { drainMs: 1000 },
  });
  if (routed) await expect(scheduled).rejects.toThrow();
  else await expect(scheduled).resolves.toMatchObject({ outcome: "completed" });
  expect(adminNet.legacy).not.toHaveBeenCalled();
});

it("recovers multi-file attachment batches after a lost commit reply and rebinds earlier refs on reconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pwf3-batch-recover-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const f1 = join(dir, "one.txt");
  const f2 = join(dir, "two.txt");
  writeFileSync(f1, "first attachment payload");
  writeFileSync(f2, "second attachment payload");

  const prepared = await prepareDesktopTurnInput([
    { type: "text", text: "Check both files" },
    { type: "file", name: "one.txt", mimeType: "text/plain", data: Buffer.from("first attachment payload").toString("base64"), sizeBytes: 24 },
    { type: "file", name: "two.txt", mimeType: "text/plain", data: Buffer.from("second attachment payload").toString("base64"), sizeBytes: 25 },
  ], [dir], AbortSignal.timeout(10000));
  expect(prepared.fingerprints).toHaveLength(2);

  let sessionGen = 1;
  const committedOnOwner = new Map<string, { ref: ResourceRef; sessionGen: number }>();
  const statusCalls: string[] = [];
  let reconnected = 0;

  const rpc = {
    async prepare(owner: string, req: { purpose: ResourceRef["purpose"]; digest: Uint8Array; length: bigint; name: string; mediaType: string }) {
      const ref: ResourceRef = {
        owner,
        transferId: `tx-${req.name}`,
        purpose: req.purpose,
        digest: req.digest,
        length: req.length,
        name: req.name,
        mediaType: req.mediaType,
        lifetime: BigInt(Date.now() + 600_000),
      };
      return { ref };
    },
    async upload() {},
    async commit(ref: ResourceRef) {
      committedOnOwner.set(ref.transferId, { ref, sessionGen });
      // Simulate lost commit reply on the second attachment after owner persisted commit.
      if (ref.transferId === "tx-two.txt") {
        throw Object.assign(new Error("Connection dropped"), { code: E.ERR_PEER_DISCONNECTED });
      }
      return ref;
    },
    async status(ref: ResourceRef) {
      statusCalls.push(ref.transferId);
      const entry = committedOnOwner.get(ref.transferId);
      if (!entry) throw Object.assign(new Error("Not found"), { code: E.ERR_RESOURCE_NOT_FOUND });
      // Owner rebinds committed upload to the live session when queried after reconnect.
      entry.sessionGen = sessionGen;
      return { state: "committed" as const, verifiedOffset: ref.length, expiresAt: ref.lifetime };
    },
    async releaseUpload() {},
  };

  const refs = await prepared.upload(
    rpc as unknown as Parameters<typeof prepared.upload>[0],
    "owner",
    { backend: "codex", threadId: "t1" },
    {
      reconnect: async () => {
        reconnected++;
        sessionGen = 2;
      },
    },
  );
  expect(reconnected).toBe(1);
  expect(refs.map(r => r.transferId)).toEqual(["tx-one.txt", "tx-two.txt"]);
  // Both the lost-reply attachment AND the earlier committed attachment in the batch must be rebound to sessionGen 2.
  expect(statusCalls).toContain("tx-two.txt");
  expect(statusCalls).toContain("tx-one.txt");
  expect(committedOnOwner.get("tx-one.txt")?.sessionGen).toBe(2);
  expect(committedOnOwner.get("tx-two.txt")?.sessionGen).toBe(2);
});

it.each([false, true])("asks the retained owner for discovery, authorization and delivery (routed=%s)", async routed => {
  const { client, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("messaging_destinations");
  const context = {
    backend: "codex" as const, threadId: "t", turnId: "turn", requestingInstanceId: "spoof", containedPeer: true,
    causalMessagingSource: { ownerId: "provider", requestId: "event", instanceId: "owner" },
  };
  const resolve = vi.fn(async (source: string, operation: DestinationOperation) => {
    expect(source).toBe("viewer");
    const current = operation.kind === "request" ? operation.request.context : operation.context;
    expect(current).toEqual({ backend: "codex", threadId: "t", turnId: "turn", causalMessagingSource: context.causalMessagingSource });
    if (operation.kind === "discover") return { allowed: false, visibleTools: ["send_private_response"] };
    if (operation.kind === "authorize") {
      expect(operation.check.arguments).toEqual({ executionMode: "full-access", includeRemote: true, pinned: true });
      return { allowed: false, permission: "thread.execution.full_access" };
    }
    expect(operation.request.args).toEqual({ text: "hello", awaitReply: true });
    return { ok: true, data: { channel: "slack", deliveredAt: 10, recipient: { platformUserId: "actor" }, outcome: "delivered" } } as const;
  });
  Object.assign(owner.desktop, { messagingDestinations: { resolve } });
  const discover = () => requestNativeMessagingDestination(client, {
    kind: "discover", context, tools: [{ tool: "send_private_response", category: "messaging_context" }],
  });
  expect(await discover()).toEqual({ allowed: false, visibleTools: ["send_private_response"] });
  expect(await requestNativeMessagingDestination(client, {
    kind: "authorize", context, check: { tool: "mutate_thread", category: "thread_inspection", threadId: "t", backend: "codex",
      arguments: { executionMode: "full-access", pinned: false, targets: [{ instanceId: "elsewhere" }] } },
  })).toEqual({ allowed: false, permission: "thread.execution.full_access" });
  expect(await requestNativeMessagingDestination(client, {
    kind: "request", request: { context, operation: "send_private_response", args: { text: "hello", awaitReply: true } },
  })).toMatchObject({ ok: true, data: { outcome: "delivered", recipient: { platformUserId: "actor" } } });
  owner.caps.splice(owner.caps.indexOf("messaging_destinations"), 1);
  await expect(discover()).rejects.toThrow();
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves direct-only Outpost operations and structured replies (routed=%s)", async routed => {
  const { owner, client, legacy } = await network(routed, false, undefined, undefined, undefined, true);
  const providers = [{ id: "local", name: "Local", port: 4321, placeholder: "local", models: ["m"], discoverModels: false }];
  const conflicts = { conflicts: ["local"], reason: "manual provider" };
  const result = { status: "up_to_date", currentVersion: "1.6.33", message: "Already installed" } as const;
  const modelSync = vi.fn(async () => conflicts);
  const update = vi.fn(async () => result);
  Object.assign(owner.desktop, { outpostHost: { modelSync, update } });
  if (routed) {
    await expect(requestNativeOutpostModels(client, providers)).rejects.toThrow();
    await expect(requestNativeOutpostUpdate(client, "1.6.33")).rejects.toThrow();
    expect(modelSync).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } else {
    expect(await requestNativeOutpostModels(client, providers)).toEqual(conflicts);
    expect(await requestNativeOutpostModels(client, [])).toEqual(conflicts);
    expect(modelSync).toHaveBeenCalledWith(expect.objectContaining({ providers }), "viewer");
    expect(modelSync).toHaveBeenLastCalledWith(expect.objectContaining({ providers: [] }), "viewer");
    expect(await requestNativeOutpostUpdate(client, "1.6.33")).toEqual(result);
    expect(update).toHaveBeenCalledWith({ version: "1.6.33", details: true }, "viewer");
  }
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves placement guards, owner results and omitted read watermarks (routed=%s)", async routed => {
  const { backend, owner, viewer, gateway, legacy } = await network(routed);
  for (const node of [owner, viewer, gateway]) node?.caps.push("thread_settle_snooze");
  const thread = { backend: "codex" as const, threadId: "t" };
  const refusal = { ...thread, refusal: "running", archivedAt: 0, cleanup: [] };
  const archiveThread = vi.fn(async () => refusal);
  const restoreThread = vi.fn(async () => ({ ...thread, restoredAt: 63 }));
  const reorderThreadPins = vi.fn(async () => ({ pinnedRanks: { "codex:t": "a", "claude:t": "b" } }));
  const markLocalThreadSeen = vi.fn(async () => ({ ...thread, seenAt: 30, seenUpdatedAt: 27 }));
  const setLocalThreadSettled = vi.fn(async () => ({ ...thread, refusal: "running" }));
  Object.assign(owner.desktop.backend, { archiveThread, restoreThread, reorderThreadPins });
  Object.assign(owner.desktop, { navigation: { markLocalThreadSeen, setLocalThreadSettled } });
  expect(await backend.markThreadSeen({ ...thread, seenAt: 25 })).toEqual({ ...thread, seenAt: 30, seenUpdatedAt: 27 });
  expect(markLocalThreadSeen).toHaveBeenCalledWith({ ...thread, seenAt: 25 });
  await backend.markThreadSeen({ ...thread, seenUpdatedAt: 0 });
  expect(markLocalThreadSeen).toHaveBeenLastCalledWith({ ...thread, seenUpdatedAt: 0 });
  expect(await backend.archiveThread({ ...thread, acceptsRefusal: true, expectedParent: null, captureViewerMount: true })).toEqual(refusal);
  expect(archiveThread).toHaveBeenCalledWith({ ...thread, acceptsRefusal: true, expectedParent: null });
  expect(await backend.restoreThread({ ...thread, expectedArchivedAt: 62 })).toEqual({ ...thread, restoredAt: 63 });
  expect(restoreThread).toHaveBeenCalledWith({ ...thread, expectedArchivedAt: 62 });
  expect(await backend.setThreadSettledV1({ ...thread, settled: true, seenUpdatedAt: 44 })).toEqual({ ...thread, refusal: "running" });
  expect(setLocalThreadSettled).toHaveBeenCalledWith({ ...thread, settled: true, seenUpdatedAt: 44 });
  const move = { key: "claude:t", anchorKey: "codex:t", placement: "after" as const };
  expect(await backend.reorderThreadPins({ move })).toEqual({ pinnedRanks: { "codex:t": "a", "claude:t": "b" } });
  expect(reorderThreadPins).toHaveBeenCalledWith({ move });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("retains owner usage windows, analysis and output ranges (routed=%s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const thread = { backend: "codex" as const, threadId: "t" };
  const accountTokenUsage = [{ provider: "openai", observedAt: 40, status: "unavailable" as const }];
  const report: ReadUsageActivityResponse = {
    rows: [], truncated: false, readAt: 40, rateLimits: [{ name: "window", usedPercent: 13.75, remaining: 3.5 }],
    limitObservation: { observedAt: 30, limits: [{ name: "week", usedPercent: 6.25, unlimited: false }] },
  };
  const analysis = { model: "test", analysis: "fixture", entries: 3, characters: 33, hasEarlierHistory: true,
    truncated: true, scope: "turn", pagesRead: 2, modelBackend: "acp:grok" };
  const readUsageActivity = vi.fn(async () => ({ ...report, accountTokenUsage }));
  const analyzeUsageActivity = vi.fn(async () => analysis);
  const inspectTokenMiserOutput = vi.fn(async ({ source }: { source: string }) => source === "summary"
    ? { available: true, offset: 4, totalCharacters: 100009, nextOffset: 90004, text: "λ".repeat(90000) }
    : { available: false });
  Object.assign(owner.desktop.backend, { readUsageActivity, analyzeUsageActivity });
  Object.assign(owner.desktop.registry, { inspectTokenMiserOutput });
  expect(await backend.readUsageActivity({ from: 1, to: 41 })).toEqual(report);
  expect(await backend.readUsageActivity({ from: 2, to: 30, includeAccountTokenUsage: true })).toEqual({ ...report, accountTokenUsage });
  expect(readUsageActivity).toHaveBeenLastCalledWith({ from: 2, to: 30, includeAccountTokenUsage: true });

  // Oversized usage activity (> 256 KiB CBOR) streams over Lane 2 without ERR_ITEM_TOO_LARGE.
  const largeReport = {
    ...report,
    rows: Array.from({ length: 500 }, (_, i) => ({
      line: {
        usageLineId: `line-${i}-${"x".repeat(24)}`, backend: "codex", threadId: `thread-${i % 20}-${"y".repeat(20)}`,
        provider: "openai", currency: "USD", source: "live" as const, scope: "turn" as const, status: "finalized" as const,
        priceStatus: "priced" as const, createdAt: 10 + i, inputTokens: 1000, cachedInputTokens: 900,
        uncachedInputTokens: 100, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050,
        cachedInputCostMicros: 100, uncachedInputCostMicros: 50, outputCostMicros: 25, totalCostMicros: 175,
        model: "gpt-6.3-astra", pricingCatalogId: "pwragent-reference", pricingRateId: "openai/gpt-6.3-astra/standard",
      },
      title: `Large federated usage thread ${i % 20}`,
      updatedAt: 10 + i,
    })),
  };
  readUsageActivity.mockResolvedValueOnce({ ...largeReport, accountTokenUsage });
  expect(await backend.readUsageActivity({ from: 1, to: 41 })).toEqual(largeReport);
  const request = { ...thread, model: "test", turnId: "turn", entryLimit: 12, characterLimit: 35, modelBackend: "acp:grok" as const };
  expect(await backend.analyzeUsageActivity(request)).toEqual(analysis);
  expect(analyzeUsageActivity).toHaveBeenCalledWith(request);
  expect(await backend.inspectTokenMiserOutput({ ...thread, objectId: "o", source: "summary", offset: 4 })).toEqual({
    available: true, text: "λ".repeat(16384), offset: 4, nextOffset: 16388, totalCharacters: 100009,
  });
  expect(await backend.inspectTokenMiserOutput({ ...thread, objectId: "o", source: "original" })).toEqual({ available: false });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("keeps review targets typed and returns the owner's recovery and compact results (routed=%s)", async routed => {
  const { owner, backend, legacy } = await network(routed);
  const thread = { backend: "codex" as const, threadId: "t" };
  const started = { ...thread, reviewThreadId: "review", turnId: "owner-turn" };
  const startReview = vi.fn(async () => started);
  const compactThread = vi.fn(async () => ({ ...thread, turnId: "compact", itemId: "item" }));
  const controlThreadTurnRecovery = vi.fn(async () => ({ status: null, dispatched: false }));
  Object.assign(owner.desktop.backend, { startReview, compactThread, controlThreadTurnRecovery });
  Object.assign(owner.desktop.registry, {
    listBackends: async () => ({ backends: [{ kind: "codex", capabilities: { reviewRunMode: true, reviewPullRequestSet: true } }] }),
  });
  const url = "https://github.com/example/repo/pull/7";
  for (const target of [
    { type: "commit", sha: "abc", title: null } as const, { type: "uncommittedChanges" } as const,
    { type: "baseBranch", branch: "main" } as const, { type: "pullRequest", url } as const,
    { type: "pullRequests" as const, pullRequests: [{ url }, { url: url + "1" }] },
    { type: "custom", instructions: "Look for regressions" } as const,
    { type: "branch", branch: "topic" } as const, { type: "path", path: "packages" } as const,
  ]) {
    const request = { ...thread, target, runMode: "pwragent-sub-agent" as const, fastMode: false, delivery: "inline" as const };
    expect(await backend.startReview(request)).toEqual(started);
    expect(startReview).toHaveBeenLastCalledWith(request);
  }
  const messagingSource = { ownerId: "inbox", requestId: "contact", instanceId: "viewer" };
  await expect(backend.startReview({ ...thread, target: { type: "uncommittedChanges" }, messagingSource })).rejects.toThrow();
  // Released owners cannot read a next step, so it is refused rather than dropped.
  await expect(backend.startReview({ ...thread, target: { type: "uncommittedChanges" }, continuation: "Make a PR" }))
    .rejects.toThrow("only be set on the machine that owns the thread");
  expect(startReview).toHaveBeenCalledTimes(8);
  for (const action of ["arm", "cancel", "disarm", "retry-now"] as const) {
    expect(await backend.controlThreadTurnRecovery({ ...thread, action })).toEqual({ status: null, dispatched: false });
    expect(controlThreadTurnRecovery).toHaveBeenLastCalledWith({ ...thread, action });
  }
  expect(await backend.compactThread(thread)).toEqual({ ...thread, turnId: "compact", itemId: "item" });
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves the admin target, reset and intake decisions (gateway %s)", async routed => {
  const { backend, owner, legacy } = await network(routed, false, undefined, undefined, undefined, true);
  const icon = { instanceId: "viewer", icon: null };
  const name = { instanceId: "viewer", shortLabel: "build" };
  const launch = { kind: "editor", applicationId: "vscode", targetPath: "/repo/a", targetLine: 7, targetColumn: 1 } as const;
  const trust = { projectPath: "/repo", configPath: "/config" };
  const intake = { requestId: "ask", request: "fix", directoryKey: "p", input: "details" };
  const response = { requestId: "ask", status: "needs_disambiguation", candidateSource: "resolver",
    candidates: [{ directoryKey: "p", label: "Project", reason: "matches" }] };
  const bindings = {
    openApplication: vi.fn(async () => ({ opened: true })),
    trustCodexProject: vi.fn(async () => ({ ...trust, trusted: true })),
    setCelestialIcon: vi.fn(async () => ({ assignments: [{ instanceId: "viewer", icon: "moon", source: "auto", updatedAt: 12 }] })),
    setFederationShortName: vi.fn(async () => ({ entries: [{ ...name, basis: "runner", source: "override", updatedAt: 18 }] })),
    starMapIntake: vi.fn(async (_request: import("@pwragent/shared/contracts/star-map").StarMapIntakeRequest) => response),
  };
  Object.assign(owner.desktop.backend, bindings);
  expect(await backend.openApplication(launch)).toEqual({ opened: true });
  expect(bindings.openApplication).toHaveBeenCalledWith(launch);
  expect(await backend.trustCodexProject(trust)).toEqual({ ...trust, trusted: true });
  expect(bindings.trustCodexProject).toHaveBeenCalledWith(trust);
  expect(await backend.setCelestialIcon(icon)).toMatchObject({ assignments: [{ icon: "moon" }] });
  expect(bindings.setCelestialIcon).toHaveBeenCalledWith(icon);
  expect(await backend.setFederationShortName(name)).toMatchObject({ entries: [name] });
  expect(bindings.setFederationShortName).toHaveBeenCalledWith(name);
  expect(await backend.starMapIntake(intake)).toEqual(response);
  expect(bindings.starMapIntake).toHaveBeenCalledWith(intake, "federation");
  const dir = mkdtempSync(join(tmpdir(), "intake-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "details.txt");
  const bytes = Buffer.from("owner-only staged intake");
  writeFileSync(path, bytes);
  expect(await backend.starMapIntake({ ...intake, attachments: [{ type: "localFile", path }] })).toEqual(response);
  const received = vi.mocked(bindings.starMapIntake).mock.calls.at(-1)?.[0];
  expect(received?.attachments).toHaveLength(1);
  const staged = received!.attachments![0];
  expect(staged.path).not.toBe(path);
  expect(readFileSync(staged.path)).toEqual(bytes);
  expect(legacy).not.toHaveBeenCalled();
});

it("cancels a native Outpost drain across reconnect and recovers the admitted receipt without quitting twice", async () => {
  const { owner, viewer, first, reconnect, client, legacy } = await network(false, false, undefined, undefined, undefined, true);
  const quit = vi.fn();
  const drain = new FederationShutdown({
    instanceId: () => "owner", connections: () => [], label: peer => peer, changed: vi.fn(),
  });
  const shutdown = vi.fn(async (input: { drainMs: number }, peer: string, current: () => boolean) =>
    drain.scheduleDrain(input.drainMs, () => peer === "viewer" && current(), quit));
  Object.assign(owner.desktop.outpostHost!, { shutdown });
  const request = { owner: "owner", tag: "outpost.shutdown", target: { owner: "owner" }, requestId: "native-drain",
    createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: { drainMs: 500 } } as const;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const receipt = await client.command(request);
    expect(receipt.outcome).toBe("completed");
    expect(drain.phase).toBe("draining");
    first.disconnect();
    const replacement = await reconnect();
    vi.advanceTimersByTime(500);
    expect(drain.phase).toBe("running");
    expect(quit).not.toHaveBeenCalled();
    const fresh = viewer.engine.client("owner")!;
    expect(await fresh.command(request)).toEqual(receipt);
    expect(shutdown).toHaveBeenCalledOnce();
    await fresh.command({ ...request, requestId: "revoked" });
    replacement.revoke();
    vi.advanceTimersByTime(500);
    expect(quit).not.toHaveBeenCalled();
    expect(drain.phase).toBe("running");
    await reconnect();
    await viewer.engine.client("owner")!.command({ ...request, requestId: "final" });
    vi.advanceTimersByTime(500);
    expect(quit).toHaveBeenCalledOnce();
    expect(legacy).not.toHaveBeenCalled();
  } finally {
    drain.cancel();
    vi.useRealTimers();
  }
});
