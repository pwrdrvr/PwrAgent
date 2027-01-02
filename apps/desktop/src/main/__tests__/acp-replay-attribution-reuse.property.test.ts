import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type {
  AcpBackendId,
  AppServerThreadEntry,
  AppServerThreadMessage,
  AppServerThreadMessagePart,
  AppServerThreadReplay,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { pageThreadReplay } from "@pwragent/shared/thread-replay-paging";
import { AcpAgentClient } from "../acp/acp-client";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { AcpRolloutStore, retainAntigravityHistoryUpdate } from "../acp/acp-rollout-store";
import { AcpSessionReplayNormalizer, inferAcpReplayTurns } from "../acp/acp-session-normalizer";
import {
  ACP_WORKSPACE_HANDOFF_RECORD,
  acpWorkspaceHistory,
  mergeAcpSyntheticHistory,
  prependAcpWorkspaceHistory,
} from "../acp/acp-workspace-history";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import {
  AcpBackendAdapter,
  type AcpSessionMetadata,
  type AcpSessionStoreLike,
} from "../app-server/acp-backend-adapter";
import { exportThreadMessage } from "../app-server/thread-message-export";
import {
  acpReplayDiagnostics,
  withAcpReplayReadScope,
  type AcpReplayReadCaller,
} from "../diagnostics/acp-replay-diagnostics";
import { createMainProcessHotCpuTarget } from "../diagnostics/main-process-hot-cpu-target";
import {
  createAcpAgentStoreMock,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  createTestDesktopBackendRegistry,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { dstRunCount } from "./helpers/dst-kit";

const ANTIGRAVITY_BACKEND: AcpBackendId = "acp:antigravity";

function createAntigravityAgentRecord(): AcpInstalledAgentRecord {
  return {
    registryId: "antigravity",
    backendId: ANTIGRAVITY_BACKEND,
    name: "Antigravity",
    version: "1.6.49",
    distributionKind: "local",
    distributionSource: "antigravity-fake acp",
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-antigravity-cli",
    installedAt: 1000,
    updatedAt: 2000,
    launchDescriptor: {
      backendId: ANTIGRAVITY_BACKEND,
      registryId: "antigravity",
      distributionKind: "local",
      command: "antigravity-fake",
      args: ["acp"],
      env: {},
    },
    runtimeCapabilities: {
      schemaVersion: 1,
      status: "discovered",
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionHistoryReplay: true,
      },
    },
  };
}

function createMemorySessionStore(initial: AcpSessionMetadata[]): {
  sessions: Map<string, AcpSessionMetadata>;
  store: AcpSessionStoreLike & {
    upsertSession: (session: AcpSessionMetadata) => void;
    deleteSession: (backendId: AcpBackendId, sessionId: string) => void;
  };
} {
  const sessions = new Map<string, AcpSessionMetadata>(
    initial.map((session) => [`${session.backendId}:${session.sessionId}`, session]),
  );
  const store: AcpSessionStoreLike & {
    upsertSession: (session: AcpSessionMetadata) => void;
    deleteSession: (backendId: AcpBackendId, sessionId: string) => void;
  } = {
    getSession: (backendId, sessionId) => sessions.get(`${backendId}:${sessionId}`),
    listSessions: (backendId) =>
      [...sessions.values()].filter((session) => session.backendId === backendId),
    upsertSession: (session) => {
      sessions.set(`${session.backendId}:${session.sessionId}`, session);
    },
    deleteSession: (backendId, sessionId) => {
      sessions.delete(`${backendId}:${sessionId}`);
    },
  };
  return { sessions, store };
}

function createSyntheticAntigravityHarness(options: {
  sessionId?: string;
  backendId?: AcpBackendId;
  cwd?: string;
  executionMode?: ThreadExecutionMode;
  hasConversationHistory?: boolean;
  loadHandler?: (params: Record<string, unknown>, transport: FakeAcpAgentTransport) => Promise<unknown> | unknown;
  useRolloutStore?: boolean;
} = {}) {
  const backendId = options.backendId ?? ANTIGRAVITY_BACKEND;
  const sessionId = options.sessionId ?? "agy-session-1";
  const cwd = options.cwd ?? "/tmp/synthetic-workspace";
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-replay-"));
  onTestFinished(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  const rolloutStore = options.useRolloutStore === false ? undefined : new AcpRolloutStore(tempDir);
  const initialSession: AcpSessionMetadata = {
    sessionId,
    backendId,
    cwd,
    status: "idle",
    executionMode: options.executionMode ?? "default",
    title: "Synthetic Antigravity thread",
    titleSource: "explicit",
    createdAt: 1_000,
    updatedAt: 1_000,
    hasConversationHistory: options.hasConversationHistory ?? true,
  };
  const { sessions, store } = createMemorySessionStore([initialSession]);
  const transports: FakeAcpAgentTransport[] = [];
  const clients: AcpAgentClient[] = [];
  let loadCalls = 0;

  const agentRecord = createAntigravityAgentRecord();
  const registry = createTestDesktopBackendRegistry({
    acpAgentStore: createAcpAgentStoreMock([agentRecord]),
    acpRolloutStore: rolloutStore ?? null,
    acpSessionStore: store,
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore: createOverlayStoreMock({ executionMode: options.executionMode ?? "default" }),
    threadTitleGenerationService: null,
    createAcpClient: (agent) => {
      const transport = new FakeAcpAgentTransport({
        initialize: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionHistoryReplay: true,
            promptCapabilities: { image: true },
          },
        },
        "session/close": {},
      });
      const baseRequest = transport.request.bind(transport);
      transport.request = async (method, params, timeoutMs) => {
        if (method === "session/load") {
          loadCalls += 1;
          if (options.loadHandler) {
            return await options.loadHandler(params ?? {}, transport);
          }
          return {};
        }
        if (method === "_x.ai/rewind") {
          return { success: true, prompt_text: "rewound prompt" };
        }
        return await baseRequest(method, params, timeoutMs);
      };
      transports.push(transport);
      const client = new AcpAgentClient({
        backendId: agent.backendId,
        store,
        transport,
        rolloutStore,
      });
      clients.push(client);
      return client;
    },
  });
  const adapter = registry["acpBackend"] as AcpBackendAdapter;
  onTestFinished(async () => {
    await registry.close();
  });

  return {
    backendId,
    sessionId,
    tempDir,
    rolloutStore,
    sessions,
    store,
    adapter,
    registry,
    transports,
    clients,
    getLoadCalls: () => loadCalls,
    getSession: () => sessions.get(`${backendId}:${sessionId}`)!,
    setSession: (next: AcpSessionMetadata) => {
      adapter.upsertSession(next);
    },
  };
}

function seedWarmConversation(
  client: AcpAgentClient,
  transport: FakeAcpAgentTransport,
  sessionId: string,
  turnCount: number,
  options: {
    prefix?: string;
    includeAttachmentOnTurn?: number;
    longAssistantTextOnTurn?: number;
  } = {},
): void {
  const prefix = options.prefix ?? "turn";
  const normalizer = client["normalizerFor"](sessionId);
  for (let i = 0; i < turnCount; i += 1) {
    const turnId = `${prefix}-${i}`;
    const baseTs = Date.now();
    const parts: AppServerThreadMessagePart[] | undefined =
      options.includeAttachmentOnTurn === i
        ? [
            { type: "text", text: `Prompt ${i} with screenshot` },
            { type: "image", url: "data:image/png;base64,iVBORw0KGgo=", alt: "capture.png" },
          ]
        : undefined;
    normalizer.recordUserPrompt({
      sessionId,
      turnId,
      prompt: parts ? `Prompt ${i} with screenshot` : `Prompt ${i}`,
      parts,
      receivedAt: baseTs,
    });
    const assistantText = options.longAssistantTextOnTurn === i
      ? `Long reply ${i}: ${"A".repeat(20_000)} END-${i}`
      : `Assistant reply ${i}`;
    transport.emitSessionUpdate(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: assistantText },
    });
    normalizer.recordTurnFinished(turnId, Date.now(), "completed");
  }
}

function uncachedOracleProjection(
  client: AcpAgentClient,
  session: AcpSessionMetadata,
  rolloutStore: AcpRolloutStore | undefined,
): AppServerThreadReplay {
  const raw = client.readReplay(session.sessionId);
  const records = rolloutStore?.readOverlayCut({
    backendId: session.backendId,
    sessionId: session.sessionId,
  }).overlays ?? [];
  const workspaceId = session.backendId === ANTIGRAVITY_BACKEND && session.antigravityWorkspaceRebound
    ? (session.agentSessionId ?? session.sessionId)
    : undefined;
  const { previous } = acpWorkspaceHistory(records, workspaceId);
  const syntheticNormalizer = new AcpSessionReplayNormalizer({ cwd: session.cwd });
  for (const record of records) {
    const meta = record.update._meta as Record<string, unknown> | undefined;
    if (meta?.pwragentSynthetic !== true) continue;
    syntheticNormalizer.apply({
      sessionId: session.sessionId,
      receivedAt: record.receivedAt,
      update: record.update,
    });
  }
  const combined = mergeAcpSyntheticHistory(
    prependAcpWorkspaceHistory(previous, raw),
    syntheticNormalizer.replay(),
  );
  return inferAcpReplayTurns(combined);
}

beforeEach(() => {
  acpReplayDiagnostics.reset();
});

describe("ACP replay attribution, passive routing, and revision-keyed reuse", () => {
  it("correlates renderer, Connect/PWF3, federation, and internal callers with content-free bounded records", async () => {
    const h = createSyntheticAntigravityHarness();
    const client = await h.adapter.getClient(h.backendId);
    seedWarmConversation(client as AcpAgentClient, h.transports[0]!, h.sessionId, 6);
    acpReplayDiagnostics.reset();

    const target = { backend: h.backendId, threadId: h.sessionId };
    const signal = new AbortController().signal;

    // 1. Renderer transcript read (first full read -> projection miss, populates cache)
    await withAcpReplayReadScope(
      { caller: "renderer", resource: "transcript", readReason: "thread-view" },
      () => h.registry.readThread({
        ...target,
        display: { resource: "transcript", deferReasoningBodies: true },
        limit: 4,
        readReason: "thread-view",
      }),
      { overrideCaller: true },
    );

    // 2. PWF3 bounded window (passive tail -> hits already-projected revision cache with 0 visits)
    const pwf3Tail = await withAcpReplayReadScope(
      { caller: "pwf3-window", resource: "window" },
      () => h.registry.readHistoryTail({ ...target, items: 4, bytes: 4096, signal }),
      { overrideCaller: true },
    );
    expect(pwf3Tail.kind).toBe("page");

    // 3. Connect bounded window (passive tail)
    const connectTail = await withAcpReplayReadScope(
      { caller: "connect-window", resource: "window" },
      () => h.registry.readHistoryTail({ ...target, items: 4, bytes: 4096, signal }),
      { overrideCaller: true },
    );
    expect(connectTail.kind).toBe("page");

    // 4. Connect full/fallback history read (full read -> cache hit!)
    await withAcpReplayReadScope(
      { caller: "connect-history", resource: "history", connectMessages: true },
      () => h.registry.readThread({
        ...target,
        connectMessages: true,
        limit: 10,
        viewOnly: true,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );

    // 5. PWF3 history fallback read with before cursor (full read -> cache hit!)
    await withAcpReplayReadScope(
      { caller: "pwf3-history", resource: "history" },
      () => h.registry.readThread({
        ...target,
        limit: 2,
        before: "user:turn-4",
        viewOnly: true,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );

    // 6. Legacy federation peer read
    await withAcpReplayReadScope(
      { caller: "federation-peer", resource: "data" },
      () => h.registry.readThread({ ...target, limit: 4, includeAccounting: false }),
      { overrideCaller: true },
    );

    // 7. Internal dreaming read (direct adapter readReplay with allowProviderWake: false)
    await h.registry.readDreamingEntries(target);

    // 8. Internal direct read without outer scope
    await h.registry.readThread({ ...target, limit: 2, includeAccounting: false });

    const hotCpuDiag = createMainProcessHotCpuTarget().readDiagnostics!();
    const snapshot = (await hotCpuDiag) as { acpReplay: ReturnType<typeof acpReplayDiagnostics.snapshot> };
    const events = snapshot.acpReplay.events;
    expect(events).toHaveLength(8);

    // All 8 events correlate to the exact same opaque salted sessionTag, never raw sessionId or text.
    const serialized = JSON.stringify(snapshot.acpReplay);
    expect(serialized).not.toContain(h.sessionId);
    expect(serialized).not.toContain("Prompt 0");
    expect(serialized).not.toContain("Assistant reply");
    expect(new Set(events.map((event) => event.sessionTag)).size).toBe(1);

    const callers: AcpReplayReadCaller[] = events.map((event) => event.caller);
    expect(callers).toEqual([
      "renderer",
      "pwf3-window",
      "connect-window",
      "connect-history",
      "pwf3-history",
      "federation-peer",
      "internal-dreaming",
      "internal-direct",
    ]);

    // Verify per-event contracts, revisions, overlay cut, and projection metrics.
    expect(events[0]).toMatchObject({
      caller: "renderer",
      resource: "transcript",
      readReason: "thread-view",
      route: "full-read",
      hasLimit: true,
      limit: 4,
      hasBefore: false,
      hasAt: false,
      allowProviderWake: true,
      wakeDisposition: "warm-memory",
      projectionMode: "full-infer",
      projectionReused: false,
      projectionVisits: 12,
      entries: 12,
      messages: 12,
    });
    expect(events[0]!.ownerId).toBeGreaterThan(0);
    expect(events[0]!.normalizerRevision).toBeGreaterThan(0);
    expect(events[0]!.overlayCut.length).toBeGreaterThan(0);

    expect(events[1]).toMatchObject({
      caller: "pwf3-window",
      resource: "window",
      route: "passive-tail",
      windowItems: 4,
      windowBytes: 4096,
      allowProviderWake: false,
      wakeDisposition: "warm-memory",
      projectionMode: "cache-hit",
      projectionReused: true,
      projectionVisits: 0,
      passiveOutcome: "page",
    });

    expect(events[3]).toMatchObject({
      caller: "connect-history",
      resource: "history",
      connectMessages: true,
      viewOnly: true,
      includeAccounting: false,
      projectionMode: "cache-hit",
      projectionReused: true,
      projectionVisits: 0,
    });

    expect(events[4]).toMatchObject({
      caller: "pwf3-history",
      resource: "history",
      hasBefore: true,
      projectionMode: "cache-hit",
      projectionReused: true,
      projectionVisits: 0,
    });

    expect(events[6]).toMatchObject({
      caller: "internal-dreaming",
      allowProviderWake: false,
      projectionMode: "cache-hit",
      projectionReused: true,
      projectionVisits: 0,
    });

    expect(snapshot.acpReplay.totals.cacheMisses).toBe(1);
    expect(snapshot.acpReplay.totals.cacheHits).toBe(7);
  });

  it("enforces ring buffer bounds on correlation diagnostics without unbounded retention", () => {
    for (let i = 0; i < 600; i += 1) {
      acpReplayDiagnostics.record({
        backend: ANTIGRAVITY_BACKEND,
        sessionId: `session-${i}`,
        route: "full-read",
        allowProviderWake: true,
        wakeDisposition: "warm-memory",
        source: "memory",
        overlayCut: "none|o0|p0",
        overlayCount: 0,
        projectionMode: "cache-hit",
        projectionReused: true,
        projectionElapsedMs: 0.1,
        projectionVisits: 0,
        entries: 10,
        messages: 10,
      });
    }
    const snap = acpReplayDiagnostics.snapshot();
    expect(snap.recorded).toBe(600);
    expect(snap.events.length).toBe(snap.capacity);
    expect(snap.overwritten).toBe(600 - snap.capacity);
  });

  it("preserves #6060 cold Antigravity passive-tail refusal and wake-enabled assistant recovery", async () => {
    const h = createSyntheticAntigravityHarness({
      hasConversationHistory: true,
      loadHandler: async (_params, transport) => {
        transport.emitSessionUpdate(h.sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Cold question" },
          timestamp: 1000,
        });
        transport.emitSessionUpdate(h.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Cold provider assistant answer" },
          timestamp: 1010,
        });
        return {};
      },
    });
    // Persist Antigravity sparse rollout (user prompt + turn_finished marker, assistant stripped).
    const retainedPrompt = retainAntigravityHistoryUpdate({
      kind: "pwragent_user_prompt",
      turnId: "cold-turn-1",
      prompt: "Cold question",
    })!;
    const retainedDone = retainAntigravityHistoryUpdate({
      kind: "turn_finished",
      turnId: "cold-turn-1",
      outputText: "Cold provider assistant answer",
    })!;
    h.rolloutStore!.appendUpdate({ backendId: h.backendId, sessionId: h.sessionId, receivedAt: 1000, update: retainedPrompt });
    h.rolloutStore!.appendUpdate({ backendId: h.backendId, sessionId: h.sessionId, receivedAt: 1010, update: retainedDone });
    acpReplayDiagnostics.reset();

    // 1. Passive bounded window on cold Antigravity must refuse with unsupported (never leak assistant-less rollout).
    const passive = await withAcpReplayReadScope(
      { caller: "pwf3-window", resource: "window" },
      () => h.registry.readHistoryTail({
        backend: h.backendId,
        threadId: h.sessionId,
        items: 8,
        bytes: 4096,
        signal: new AbortController().signal,
      }),
      { overrideCaller: true },
    );
    expect(passive).toEqual({ kind: "unavailable", reason: "unsupported" });
    expect(h.getLoadCalls()).toBe(0);

    // 2. PWF3 history fallback wakes provider and recovers full assistant reply.
    const fallback = await withAcpReplayReadScope(
      { caller: "pwf3-history", resource: "history" },
      () => h.registry.readThread({
        backend: h.backendId,
        threadId: h.sessionId,
        limit: 8,
        viewOnly: true,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );
    expect(h.getLoadCalls()).toBe(1);
    expect(fallback.replay.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Cold question"],
      ["assistant", "Cold provider assistant answer"],
    ]);

    // 3. Now warm: passive bounded window succeeds and reuses the projected warm replay!
    const warmPassive = await withAcpReplayReadScope(
      { caller: "pwf3-window", resource: "window" },
      () => h.registry.readHistoryTail({
        backend: h.backendId,
        threadId: h.sessionId,
        items: 8,
        bytes: 4096,
        signal: new AbortController().signal,
      }),
      { overrideCaller: true },
    );
    expect(warmPassive.kind).toBe("page");
    if (warmPassive.kind === "page") {
      expect(warmPassive.entries.map((entry) => entry.type === "message" ? [entry.role, entry.text] : entry.kind)).toEqual([
        ["user", "Cold question"],
        ["assistant", "Cold provider assistant answer"],
      ]);
    }

    const events = acpReplayDiagnostics.snapshot().events;
    expect(events.map((e) => [e.caller, e.wakeDisposition, e.passiveOutcome ?? e.projectionMode])).toEqual([
      ["pwf3-window", "passive-rollout-refused", "unavailable-unsupported"],
      ["pwf3-history", "provider-load", "full-infer"],
      ["pwf3-window", "warm-memory", "page"],
    ]);
  });

  it("invalidates revision-keyed reuse on same-cardinality stream edits, tool updates, and cancelDelivered", async () => {
    const h = createSyntheticAntigravityHarness();
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    const transport = h.transports[0]!;
    const normalizer = client["normalizerFor"](h.sessionId);

    normalizer.recordUserPrompt({
      sessionId: h.sessionId,
      turnId: "t-stream",
      prompt: "Run checks",
      receivedAt: 1000,
    });
    transport.emitSessionUpdate(h.sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "pnpm test",
      status: "in_progress",
      timestamp: 1010,
    });
    transport.emitSessionUpdate(h.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hello" },
      timestamp: 1020,
    });
    acpReplayDiagnostics.reset();

    const first = await h.adapter.readReplay(h.backendId, h.sessionId);
    const second = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(second).toBe(first);
    expect(first.entries).toHaveLength(3);
    expect(first.messages).toHaveLength(2);

    // Same-cardinality stream edit 1: append chunk to existing open assistant message.
    transport.emitSessionUpdate(h.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " world!" },
      timestamp: 1030,
    });
    const afterTextEdit = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterTextEdit.entries).toHaveLength(3);
    expect(afterTextEdit.messages).toHaveLength(2);
    expect(afterTextEdit.lastAssistantMessage).toBe("Hello world!");

    // Same-cardinality stream edit 2: update existing tool activity status in place.
    transport.emitSessionUpdate(h.sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-1",
      status: "completed",
      rawOutput: "all green",
      timestamp: 1040,
    });
    const afterToolEdit = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterToolEdit.entries).toHaveLength(3);
    expect(afterToolEdit.messages).toHaveLength(2);
    const toolEntry = afterToolEdit.entries.find((e) => e.type === "activity");
    expect(toolEntry?.type === "activity" && toolEntry.status).toBe("completed");

    // Same-cardinality edit 3: cancelDelivered flips threadStatus from active -> idle without mutating normalizer.
    client["activeTurns"].set(h.sessionId, {
      turnId: "t-stream",
      protocolSessionId: h.sessionId,
      startedAt: 1000,
      cancelDelivered: true,
    } as never);
    const afterCancel = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterCancel.entries).toHaveLength(3);
    expect(afterCancel.threadStatus).toBe("idle");

    const events = acpReplayDiagnostics.snapshot().events;
    expect(events.map((e) => [e.projectionMode, e.projectionReused])).toEqual([
      ["full-infer", false],
      ["cache-hit", true],
      ["full-infer", false],
      ["full-infer", false],
      ["full-infer", false],
    ]);
  });

  it("invalidates revision-keyed reuse on same-cardinality rewind, workspace handoff, and synthetic overlays", async () => {
    const h = createSyntheticAntigravityHarness();
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    const transport = h.transports[0]!;
    seedWarmConversation(client, transport, h.sessionId, 2, { prefix: "orig" });
    acpReplayDiagnostics.reset();

    const beforeRewind = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(beforeRewind.entries).toHaveLength(4);
    expect(beforeRewind.messages.map((m) => m.text)).toEqual([
      "Prompt 0", "Assistant reply 0", "Prompt 1", "Assistant reply 1",
    ]);

    // Rewind to prompt index 1 and replace turn 1 with same cardinality (still 4 entries, 4 messages!).
    const normalizer = client["normalizerFor"](h.sessionId);
    normalizer.rewindToPromptIndex(1);
    normalizer.recordUserPrompt({
      sessionId: h.sessionId,
      turnId: "rewound-1",
      prompt: "Replacement prompt 1",
      receivedAt: 20_000,
    });
    transport.emitSessionUpdate(h.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Replacement reply 1" },
      timestamp: 20_010,
    });
    normalizer.recordTurnFinished("rewound-1", 20_020, "completed");

    const afterRewind = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterRewind.entries).toHaveLength(4);
    expect(afterRewind.messages).toHaveLength(4);
    expect(afterRewind.messages.map((m) => m.text)).toEqual([
      "Prompt 0", "Assistant reply 0", "Replacement prompt 1", "Replacement reply 1",
    ]);

    // Workspace handoff: append ACP_WORKSPACE_HANDOFF_RECORD + mark antigravityWorkspaceRebound.
    const priorReplay: AppServerThreadReplay = {
      entries: [{
        type: "message",
        id: "prior-msg-0",
        role: "user",
        text: "Earlier workspace prompt",
        createdAt: 500,
        turn: { id: "prior-turn-0", status: "completed" },
      }],
      messages: [{
        id: "prior-msg-0",
        role: "user",
        text: "Earlier workspace prompt",
        createdAt: 500,
      }],
      pagination: { supportsPagination: false, hasPreviousPage: false },
      threadStatus: "idle",
    };
    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: h.sessionId,
      receivedAt: 21_000,
      update: {
        kind: ACP_WORKSPACE_HANDOFF_RECORD,
        agentSessionId: "rebound-agent-session-2",
        previousAgentSessionId: h.sessionId,
        replay: priorReplay,
      },
    });
    h.setSession({
      ...h.getSession(),
      cwd: "/tmp/synthetic-workspace-2",
      agentSessionId: "rebound-agent-session-2",
      antigravityWorkspaceRebound: true,
    });

    const afterHandoff = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterHandoff.entries[0]).toMatchObject({ id: "prior-msg-0", text: "Earlier workspace prompt" });
    expect(afterHandoff.entries).toHaveLength(5);

    // Repeating read after handoff hits the cache!
    const afterHandoffRepeat = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterHandoffRepeat).toBe(afterHandoff);

    // Appending a synthetic overlay invalidates the overlay cut even with unchanged normalizer revision.
    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: h.sessionId,
      receivedAt: 22_000,
      update: {
        kind: "agent_message_chunk",
        content: { type: "text", text: "Synthetic local note" },
        _meta: { pwragentSynthetic: true },
      },
    });
    const afterSynthetic = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(afterSynthetic.entries.some((e) => e.type === "message" && e.text === "Synthetic local note")).toBe(true);

    const events = acpReplayDiagnostics.snapshot().events;
    expect(events.map((e) => [e.projectionMode, e.projectionReused])).toEqual([
      ["full-infer", false],
      ["full-infer", false],
      ["overlay-merge", false],
      ["cache-hit", true],
      ["overlay-merge", false],
    ]);
  });

  it("isolates in-flight session/load from passive reads and warms cache only after load settles", async () => {
    const loadGate = Promise.withResolvers<void>();
    const loadStarted = Promise.withResolvers<void>();
    const h = createSyntheticAntigravityHarness({
      hasConversationHistory: true,
      loadHandler: async (_params, transport) => {
        loadStarted.resolve();
        // Emit partial first message while load is still in flight.
        transport.emitSessionUpdate(h.sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "In-flight prompt" },
          timestamp: 1000,
        });
        await loadGate.promise;
        transport.emitSessionUpdate(h.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Completed load assistant reply" },
          timestamp: 1010,
        });
        return {};
      },
    });
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: h.sessionId,
      receivedAt: 1000,
      update: retainAntigravityHistoryUpdate({
        kind: "pwragent_user_prompt",
        turnId: "inflight-turn",
        prompt: "In-flight prompt",
      })!,
    });
    acpReplayDiagnostics.reset();

    // Start loadSession in flight.
    const loadPromise = client.loadSession(h.getSession());
    await loadStarted.promise;
    expect(client.isSessionLoading(h.sessionId)).toBe(true);
    expect(client.readReplayRevision(h.sessionId).loading).toBe(true);

    // Passive full read during in-flight load must fall back to rollout and NEVER expose partial normalizer or populate cache.
    const passiveDuringLoad = await withAcpReplayReadScope(
      { caller: "internal-search", resource: "replay" },
      () => h.adapter.readReplay(h.backendId, h.sessionId, { allowProviderWake: false }),
      { overrideCaller: true },
    );
    expect(passiveDuringLoad.messages.some((m) => m.text === "Completed load assistant reply")).toBe(false);

    // Passive bounded tail during in-flight Antigravity load must refuse with unsupported.
    const passiveTailDuringLoad = await withAcpReplayReadScope(
      { caller: "pwf3-window", resource: "window" },
      () => h.registry.readHistoryTail({
        backend: h.backendId,
        threadId: h.sessionId,
        items: 8,
        bytes: 4096,
        signal: new AbortController().signal,
      }),
      { overrideCaller: true },
    );
    expect(passiveTailDuringLoad).toEqual({ kind: "unavailable", reason: "unsupported" });

    // Wake-enabled read waits for the in-flight load to settle.
    const waitEntered = Promise.withResolvers<void>();
    const originalWait = client.waitForSessionLoad.bind(client);
    client.waitForSessionLoad = async (id: string) => {
      waitEntered.resolve();
      return await originalWait(id);
    };
    const waitingRead = withAcpReplayReadScope(
      { caller: "renderer", resource: "transcript" },
      () => h.adapter.readReplay(h.backendId, h.sessionId, { allowProviderWake: true }),
      { overrideCaller: true },
    );
    await waitEntered.promise;
    loadGate.resolve();
    await loadPromise;
    const loadedReplay = await waitingRead;
    expect(loadedReplay.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "In-flight prompt"],
      ["assistant", "Completed load assistant reply"],
    ]);

    // Subsequent warm read hits the cache with the complete loaded replay.
    const warmAfterLoad = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(warmAfterLoad).toBe(loadedReplay);

    const events = acpReplayDiagnostics.snapshot().events;
    expect(events.map((e) => [e.caller, e.wakeDisposition, e.projectionMode, e.projectionReused])).toEqual([
      ["internal-search", "passive-loading-rollout", "rollout", false],
      ["pwf3-window", "passive-rollout-refused", "rollout", false],
      ["renderer", "provider-load-waited", "full-infer", false],
      ["internal-direct", "warm-memory", "cache-hit", true],
    ]);
  });

  it("enforces permissions, visibility, and ownership boundaries and fails closed for unversioned clients", async () => {
    const h = createSyntheticAntigravityHarness({ executionMode: "default" });
    const defaultClient = (await h.adapter.getClient(h.backendId, "default")) as AcpAgentClient;
    seedWarmConversation(defaultClient, h.transports[0]!, h.sessionId, 2, { prefix: "def" });
    acpReplayDiagnostics.reset();

    const defaultReplay = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(defaultReplay.lastAssistantMessage).toBe("Assistant reply 1");

    // 1. Visibility revoked (hidden: true) -> passive tail denied immediately!
    h.setSession({ ...h.getSession(), hidden: true });
    const deniedTail = await h.registry.readHistoryTail({
      backend: h.backendId,
      threadId: h.sessionId,
      items: 4,
      bytes: 4096,
      signal: new AbortController().signal,
    });
    expect(deniedTail).toEqual({ kind: "unavailable", reason: "denied" });

    // Restore visibility, switch executionMode to full-access (different slot/owner client).
    const fullClient = (await h.adapter.getClient(h.backendId, "full-access")) as AcpAgentClient;
    seedWarmConversation(fullClient, h.transports[1]!, h.sessionId, 2, { prefix: "full" });
    h.adapter["setMultiSlotSessionOwner"](h.backendId, h.sessionId, h.adapter["acpClients"].get("antigravity-full-access"));
    h.setSession({
      ...h.getSession(),
      hidden: false,
      executionMode: "full-access",
      antigravityFullAccessConfirmed: true,
    });
    const fullReplay = await h.adapter.readReplay(h.backendId, h.sessionId);
    expect(fullReplay).not.toBe(defaultReplay);
    expect(fullReplay.entries[0]?.turn?.id).toBe("full-0");

    // 2. Unversioned mock client (no readReplayRevision) MUST fail closed and never serve stale projections.
    const { registry, acpClient } = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY_BACKEND,
      sessions: [{
        sessionId: "unversioned",
        backendId: ANTIGRAVITY_BACKEND,
        status: "idle",
        executionMode: "default",
        title: "Unversioned",
        titleSource: "explicit",
        createdAt: 1,
        updatedAt: 1,
        hasConversationHistory: true,
      }],
    });
    onTestFinished(() => registry.close());
    await registry["acpBackend"].getClient(ANTIGRAVITY_BACKEND);
    const sharedEntries: AppServerThreadEntry[] = [{
      type: "message",
      id: "m-0",
      role: "user",
      text: "v1",
      createdAt: 10,
      turn: { id: "t-0", status: "completed" },
    }];
    const sharedMessages: AppServerThreadMessage[] = [{
      id: "m-0",
      role: "user",
      text: "v1",
      createdAt: 10,
    }];
    acpClient.readReplay.mockReturnValue({
      entries: sharedEntries,
      messages: sharedMessages,
      threadStatus: "idle",
      pagination: { supportsPagination: false, hasPreviousPage: false },
    });
    const r1 = await registry.readThread({ backend: ANTIGRAVITY_BACKEND, threadId: "unversioned", includeAccounting: false });
    const r1Text = r1.replay.messages[0]?.text;
    // Mutate the exact same array in place without bumping any revision!
    sharedEntries[0] = { ...sharedEntries[0]!, text: "v2" } as AppServerThreadEntry;
    sharedMessages[0] = { ...sharedMessages[0]!, text: "v2" };
    const r2 = await registry.readThread({ backend: ANTIGRAVITY_BACKEND, threadId: "unversioned", includeAccounting: false });
    expect(r1Text).toBe("v1");
    expect(r2.replay.messages[0]?.text).toBe("v2");
  });

  it("preserves attachments, pagination cursors, and exact untruncated export across warm cache hits", async () => {
    const h = createSyntheticAntigravityHarness();
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    seedWarmConversation(client, h.transports[0]!, h.sessionId, 6, {
      includeAttachmentOnTurn: 5,
      longAssistantTextOnTurn: 4,
    });
    acpReplayDiagnostics.reset();

    // 1. Paging: walk newest -> older pages with limit=2, verifying attachment preservation and cache reuse.
    const page1 = await withAcpReplayReadScope(
      { caller: "renderer", resource: "transcript" },
      () => h.registry.readThread({
        backend: h.backendId,
        threadId: h.sessionId,
        limit: 2,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );
    expect(page1.replay.pagination.hasPreviousPage).toBe(true);
    expect(page1.replay.pagination.previousCursor).toBe("user:turn-4");
    const turn5User = page1.replay.messages.find((m) => m.id === "user:turn-5");
    expect(turn5User?.parts).toEqual([
      { type: "text", text: "Prompt 5 with screenshot" },
      { type: "image", url: "data:image/png;base64,iVBORw0KGgo=", alt: "capture.png" },
    ]);

    const page2 = await withAcpReplayReadScope(
      { caller: "renderer", resource: "transcript" },
      () => h.registry.readThread({
        backend: h.backendId,
        threadId: h.sessionId,
        limit: 2,
        before: page1.replay.pagination.previousCursor,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );
    expect(page2.replay.entries.map((e) => e.turn?.id)).toEqual(["turn-2", "turn-2", "turn-3", "turn-3"]);
    expect(page2.replay.pagination.hasPreviousPage).toBe(true);

    // 2. Export: exact untruncated >16 KiB assistant message text exported via exportThreadMessage.
    const fullForExport = await withAcpReplayReadScope(
      { caller: "internal-export", resource: "data" },
      () => h.registry.readThread({
        backend: h.backendId,
        threadId: h.sessionId,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );
    const longMsg = fullForExport.replay.messages.find((m) => m.role === "assistant" && m.text.includes("END-4"));
    expect(longMsg?.text.length).toBeGreaterThan(20_000);
    const exportedPath = path.join(h.tempDir, "exported-reply.md");
    const exportResult = await exportThreadMessage(
      {
        operation: "export_thread_message",
        args: {
          backend: h.backendId,
          threadId: h.sessionId,
          messageId: longMsg!.id,
          path: "exported-reply.md",
        },
        context: { backend: h.backendId, threadId: h.sessionId, callId: "test-export-1" },
      },
      fullForExport.replay.messages,
      {
        resolveThreadWorkspaceCwd: async () => h.tempDir,
        localFilePrivateStorageRoots: [],
      },
    );
    expect(exportResult.ok).toBe(true);
    expect(fs.readFileSync(exportedPath, "utf8")).toBe(longMsg!.text);

    // Confirm page1 populated cache and page2 + export reused it with 0 projection visits.
    const events = acpReplayDiagnostics.snapshot().events;
    expect(events.map((e) => [e.caller, e.hasBefore, e.projectionMode, e.projectionReused, e.projectionVisits])).toEqual([
      ["renderer", false, "full-infer", false, 12],
      ["renderer", true, "cache-hit", true, 0],
      ["internal-export", false, "cache-hit", true, 0],
    ]);
  });

  it("matches an uncached projection oracle across random edit, rewind, overlay, permission, and read sequences", async () => {
    type Op =
      | { kind: "readFull" }
      | { kind: "readPaged"; limit: number }
      | { kind: "readPassiveTail" }
      | { kind: "streamEdit"; text: string }
      | { kind: "appendTurn"; prompt: string; reply: string }
      | { kind: "appendSynthetic"; text: string }
      | { kind: "rewindAndReplace"; prompt: string; reply: string }
      | { kind: "toggleHidden" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.constant({ kind: "readFull" as const }),
      fc.integer({ min: 1, max: 3 }).map((limit) => ({ kind: "readPaged" as const, limit })),
      fc.constant({ kind: "readPassiveTail" as const }),
      fc.string({ minLength: 1, maxLength: 12 }).map((text) => ({ kind: "streamEdit" as const, text })),
      fc.record({
        kind: fc.constant("appendTurn" as const),
        prompt: fc.string({ minLength: 1, maxLength: 12 }),
        reply: fc.string({ minLength: 1, maxLength: 12 }),
      }),
      fc.string({ minLength: 1, maxLength: 12 }).map((text) => ({ kind: "appendSynthetic" as const, text })),
      fc.record({
        kind: fc.constant("rewindAndReplace" as const),
        prompt: fc.string({ minLength: 1, maxLength: 12 }),
        reply: fc.string({ minLength: 1, maxLength: 12 }),
      }),
      fc.constant({ kind: "toggleHidden" as const }),
    );

    const h = createSyntheticAntigravityHarness();
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    const transport = h.transports[0]!;
    let turnSeq = 0;
    let clock = 50_000;

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 6, maxLength: 18 }), async (ops) => {
        // Reset normalizer and rollout for each generated command sequence.
        client["deleteNormalizer"](h.sessionId);
        h.rolloutStore!.deleteSession(h.backendId, h.sessionId);
        h.setSession({
          ...h.getSession(),
          hidden: false,
          executionMode: "default",
        });
        const normalizer = client["normalizerFor"](h.sessionId);
        normalizer.recordUserPrompt({
          sessionId: h.sessionId,
          turnId: `seed-${++turnSeq}`,
          prompt: "seed prompt",
          receivedAt: (clock += 10),
        });
        transport.emitSessionUpdate(h.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "seed reply" },
          timestamp: (clock += 10),
        });
        let openTurnId: string | undefined = `seed-${turnSeq}`;
        let canReuseFull = false;

        for (const op of ops) {
          if (op.kind === "readFull") {
            acpReplayDiagnostics.reset();
            const actual = await h.adapter.readReplay(h.backendId, h.sessionId);
            const expected = uncachedOracleProjection(client, h.getSession(), h.rolloutStore);
            expect(actual).toEqual(expected);
            const [event] = acpReplayDiagnostics.snapshot().events;
            if (canReuseFull) {
              expect(event?.projectionReused).toBe(true);
              expect(event?.projectionVisits).toBe(0);
            }
            canReuseFull = true;
          } else if (op.kind === "readPaged") {
            const actual = await h.adapter.readReplay(h.backendId, h.sessionId);
            const expected = uncachedOracleProjection(client, h.getSession(), h.rolloutStore);
            expect(pageThreadReplay(actual, { limit: op.limit })).toEqual(
              pageThreadReplay(expected, { limit: op.limit }),
            );
            canReuseFull = true;
          } else if (op.kind === "readPassiveTail") {
            const tail = await h.registry.readHistoryTail({
              backend: h.backendId,
              threadId: h.sessionId,
              items: 4,
              bytes: 4096,
              signal: new AbortController().signal,
            });
            if (h.getSession().hidden) {
              expect(tail).toEqual({ kind: "unavailable", reason: "denied" });
            } else {
              expect(tail.kind).toBe("page");
            }
          } else if (op.kind === "streamEdit") {
            if (!openTurnId) {
              openTurnId = `open-${++turnSeq}`;
              client["normalizerFor"](h.sessionId).recordUserPrompt({
                sessionId: h.sessionId,
                turnId: openTurnId,
                prompt: "open",
                receivedAt: (clock += 10),
              });
            }
            transport.emitSessionUpdate(h.sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: op.text },
              timestamp: (clock += 10),
            });
            canReuseFull = false;
          } else if (op.kind === "appendTurn") {
            if (openTurnId) {
              client["normalizerFor"](h.sessionId).recordTurnFinished(openTurnId, (clock += 10), "completed");
            }
            const nextId = `turn-${++turnSeq}`;
            client["normalizerFor"](h.sessionId).recordUserPrompt({
              sessionId: h.sessionId,
              turnId: nextId,
              prompt: op.prompt,
              receivedAt: (clock += 10),
            });
            transport.emitSessionUpdate(h.sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: op.reply },
              timestamp: (clock += 10),
            });
            client["normalizerFor"](h.sessionId).recordTurnFinished(nextId, (clock += 10), "completed");
            openTurnId = undefined;
            canReuseFull = false;
          } else if (op.kind === "appendSynthetic") {
            h.rolloutStore!.appendUpdate({
              backendId: h.backendId,
              sessionId: h.sessionId,
              receivedAt: (clock += 10),
              update: {
                kind: "agent_message_chunk",
                content: { type: "text", text: op.text },
                _meta: { pwragentSynthetic: true },
              },
            });
            canReuseFull = false;
          } else if (op.kind === "rewindAndReplace") {
            client["normalizerFor"](h.sessionId).rewindToPromptIndex(0, { missingTarget: "clear" });
            const nextId = `rewound-${++turnSeq}`;
            client["normalizerFor"](h.sessionId).recordUserPrompt({
              sessionId: h.sessionId,
              turnId: nextId,
              prompt: op.prompt,
              receivedAt: (clock += 10),
            });
            transport.emitSessionUpdate(h.sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: op.reply },
              timestamp: (clock += 10),
            });
            client["normalizerFor"](h.sessionId).recordTurnFinished(nextId, (clock += 10), "completed");
            openTurnId = undefined;
            canReuseFull = false;
          } else if (op.kind === "toggleHidden") {
            const current = h.getSession();
            h.setSession({ ...current, hidden: !current.hidden });
            canReuseFull = false;
          }
        }
      }),
      { numRuns: dstRunCount(10) },
    );
  });

  it("bounds projection visits across 1,024 / 2,048 / 4,096 warm entries for 4 overlapping full reads vs passive tail reads", async () => {
    const h = createSyntheticAntigravityHarness({ useRolloutStore: false });
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    const transport = h.transports[0]!;
    const target = { backend: h.backendId, threadId: h.sessionId };
    const signal = new AbortController().signal;

    for (const totalEntries of [1024, 2048, 4096]) {
      client["deleteNormalizer"](h.sessionId);
      seedWarmConversation(client, transport, h.sessionId, totalEntries / 2, { prefix: `scale-${totalEntries}` });

      // 1. Passive bounded tail before any full read: skips unselected monotone prefix (<= 8 visits per read).
      acpReplayDiagnostics.reset();
      for (let i = 0; i < 4; i += 1) {
        const tail = await withAcpReplayReadScope(
          { caller: "pwf3-window", resource: "window" },
          () => h.registry.readHistoryTail({ ...target, items: 8, bytes: 4096, signal }),
          { overrideCaller: true },
        );
        expect(tail.kind).toBe("page");
      }
      const passiveEvents = acpReplayDiagnostics.snapshot().events;
      expect(passiveEvents).toHaveLength(4);
      expect(passiveEvents.reduce((sum, e) => sum + e.projectionVisits, 0)).toBe(32);
      expect(passiveEvents.every((e) => e.projectionMode === "passive-tail-fast")).toBe(true);

      // 2. Four warm full reads of the exact same revision: 1st projects N entries, 2nd–4th reuse with 0 visits!
      acpReplayDiagnostics.reset();
      const pages = [];
      for (let i = 0; i < 4; i += 1) {
        pages.push(await withAcpReplayReadScope(
          { caller: i === 0 ? "renderer" : "internal-direct", resource: "transcript" },
          () => h.registry.readThread({ ...target, limit: 8, includeAccounting: false }),
          { overrideCaller: true },
        ));
      }
      for (const page of pages) {
        expect(page.replay.entries.length).toBe(16);
      }
      const fullEvents = acpReplayDiagnostics.snapshot().events;
      expect(fullEvents).toHaveLength(4);
      expect(fullEvents[0]).toMatchObject({
        projectionMode: "full-infer",
        projectionReused: false,
        projectionVisits: totalEntries,
      });
      for (const reused of fullEvents.slice(1)) {
        expect(reused).toMatchObject({
          projectionMode: "cache-hit",
          projectionReused: true,
          projectionVisits: 0,
        });
      }
      expect(fullEvents.reduce((sum, e) => sum + e.projectionVisits, 0)).toBe(totalEntries);
      expect(h.getLoadCalls()).toBe(0);
    }
  });

  it("keeps rollout overlay snapshots immutable, archived overlay metrics consistent, and first-read sessionGeneration aligned", async () => {
    const h = createSyntheticAntigravityHarness({ hasConversationHistory: false });
    const client = (await h.adapter.getClient(h.backendId)) as AcpAgentClient;
    const signal = new AbortController().signal;

    // 1. First read before normalizer materialization logs the post-readReplay sessionGeneration
    // matching the subsequent cache-hit event (PR #6092 review finding #4).
    client["deleteNormalizer"](h.sessionId);
    acpReplayDiagnostics.reset();
    await h.adapter.readReplay(h.backendId, h.sessionId);
    await h.adapter.readReplay(h.backendId, h.sessionId);
    const genEvents = acpReplayDiagnostics.snapshot().events;
    expect(genEvents).toHaveLength(2);
    expect(genEvents[0]?.sessionGeneration).toBeGreaterThan(0);
    expect(genEvents[1]?.sessionGeneration).toBe(genEvents[0]?.sessionGeneration);
    expect(genEvents[1]?.projectionReused).toBe(true);

    // 2. passiveSource() and readOverlayCut() return frozen snapshots not mutated by later appendUpdate
    // (PR #6092 review finding #1).
    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: h.sessionId,
      receivedAt: 1000,
      update: retainAntigravityHistoryUpdate({
        kind: "pwragent_user_prompt",
        turnId: "snap-1",
        prompt: "Non-overlay rollout prompt",
      })!,
    });
    const cutBefore = h.rolloutStore!.readOverlayCut({ backendId: h.backendId, sessionId: h.sessionId });
    const passiveBefore = await h.rolloutStore!.passiveSource(
      { backendId: h.backendId, sessionId: h.sessionId, cwd: h.getSession().cwd },
      signal,
    );
    expect(cutBefore.overlays).toHaveLength(0);
    expect(passiveBefore?.overlays).toHaveLength(0);

    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: h.sessionId,
      receivedAt: 1010,
      update: {
        kind: "agent_message_chunk",
        content: { type: "text", text: "Late synthetic overlay" },
        _meta: { pwragentSynthetic: true },
      },
    });
    // Previously returned snapshots remain detached and unchanged!
    expect(cutBefore.overlays).toHaveLength(0);
    expect(passiveBefore?.overlays).toHaveLength(0);
    const cutAfter = h.rolloutStore!.readOverlayCut({ backendId: h.backendId, sessionId: h.sessionId });
    expect(cutAfter.overlays).toHaveLength(1);
    expect(cutAfter.cut).not.toBe(cutBefore.cut);

    // 3. Archived Antigravity full-read and passive-tail agree on overlayCount/projectionMode
    // when non-overlay rollout records exist (PR #6092 review finding #3).
    const archivedAt = 5_000;
    const archivedId = "agy-archived-1";
    const archivedSession: AcpSessionMetadata = {
      ...h.getSession(),
      sessionId: archivedId,
      archivedAt,
      hasConversationHistory: true,
    };
    h.setSession(archivedSession);
    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: archivedId,
      receivedAt: 2000,
      update: retainAntigravityHistoryUpdate({
        kind: "pwragent_user_prompt",
        turnId: "arch-1",
        prompt: "Archived prompt",
      })!,
    });
    await h.rolloutStore!.writeArchiveReplay({
      backendId: h.backendId,
      sessionId: archivedId,
      archivedAt,
      replay: {
        entries: [{
          type: "message",
          id: "user:arch-1",
          role: "user",
          text: "Archived prompt",
          createdAt: 2000,
          turn: { id: "arch-1", status: "completed" },
        }],
        messages: [{
          id: "user:arch-1",
          role: "user",
          text: "Archived prompt",
          createdAt: 2000,
        }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      },
    });

    acpReplayDiagnostics.reset();
    await h.adapter.readReplay(h.backendId, archivedId);
    const archivedTail = await h.registry.readHistoryTail({
      backend: h.backendId,
      threadId: archivedId,
      items: 4,
      bytes: 4096,
      signal,
    });
    expect(archivedTail.kind).toBe("page");
    const archEvents = acpReplayDiagnostics.snapshot().events;
    expect(archEvents).toHaveLength(2);
    expect(archEvents[0]).toMatchObject({
      route: "full-read",
      wakeDisposition: "archive-snapshot",
      overlayCount: 0,
      projectionMode: "none",
      projectionVisits: 0,
    });
    expect(archEvents[1]).toMatchObject({
      route: "passive-tail",
      wakeDisposition: "archive-snapshot",
      overlayCount: 0,
      projectionMode: "none",
      projectionVisits: 0,
    });

    // Appending a synthetic overlay switches both archived full-read and passive-tail to archive-merge.
    h.rolloutStore!.appendUpdate({
      backendId: h.backendId,
      sessionId: archivedId,
      receivedAt: 6000,
      update: {
        kind: "agent_message_chunk",
        content: { type: "text", text: "Post-archive note" },
        _meta: { pwragentSynthetic: true },
      },
    });
    acpReplayDiagnostics.reset();
    await h.adapter.readReplay(h.backendId, archivedId);
    await h.registry.readHistoryTail({
      backend: h.backendId,
      threadId: archivedId,
      items: 4,
      bytes: 4096,
      signal,
    });
    const archMergedEvents = acpReplayDiagnostics.snapshot().events;
    expect(archMergedEvents[0]).toMatchObject({
      route: "full-read",
      overlayCount: 1,
      projectionMode: "archive-merge",
    });
    expect(archMergedEvents[1]).toMatchObject({
      route: "passive-tail",
      overlayCount: 1,
      projectionMode: "archive-merge",
    });

    // 4. Outer readReason is preserved when inner readThread omits readReason (PR #6092 review finding #2).
    acpReplayDiagnostics.reset();
    await withAcpReplayReadScope(
      { caller: "connect-history", resource: "history", readReason: "thread-view" },
      () => h.registry.readThread({
        backend: h.backendId,
        threadId: h.sessionId,
        includeAccounting: false,
      }),
      { overrideCaller: true },
    );
    const scopeEvents = acpReplayDiagnostics.snapshot().events;
    expect(scopeEvents[0]).toMatchObject({
      caller: "connect-history",
      resource: "history",
      readReason: "thread-view",
    });
  });
});
