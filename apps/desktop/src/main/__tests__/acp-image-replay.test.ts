import fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpBackendAdapter, inputToAcpPrompt } from "../app-server/acp-backend-adapter";
import { pageNormalizedReplay } from "../app-server/thread-replay-pagination";
import { threadAssetRoot } from "../app-server/thread-assets";
import { ownThreadInputAttachments } from "../app-server/turn-input-attachment-files";
import { AcpAgentClient } from "../acp/acp-client";
import { sameAcpVisibleHistory } from "../acp/acp-history-parity";
import { ACP_CLIENT_TERMINAL_SNAPSHOT, AcpRolloutStore, type AcpRolloutRecord } from "../acp/acp-rollout-store";
import { verifyAntigravityRolloutReplay } from "../../../scripts/antigravity-rollout-replay";
import {
  AcpSessionReplayNormalizer,
  acpReplayPromptTextDigest,
  type AcpReplayPromptIdentity,
  type AcpReplayTurnOutcome,
} from "../acp/acp-session-normalizer";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

let testRoot: string;

beforeEach(async () => {
  testRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-image-replay-"));
  vi.stubEnv("PWRAGENT_HOME", testRoot);
  vi.stubEnv("PWRAGENT_PROFILE", "default");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(testRoot, { recursive: true, force: true });
});

describe("ACP image storage and session/load replay integration", () => {
  it("keeps archive parity after serializing completed tool details", () => {
    const normalizer = new AcpSessionReplayNormalizer();
    for (const [sessionUpdate, status] of [["tool_call", "in_progress"], ["tool_call_update", "completed"]]) {
      normalizer.apply({
        sessionId: "archive",
        receivedAt: 1_795_600_000_020,
        update: { sessionUpdate, status, kind: "execute", title: "Build", toolCallId: "build", command: "pnpm build" },
      });
    }
    const replay = normalizer.replay();
    expect(sameAcpVisibleHistory(JSON.parse(JSON.stringify(replay)), replay)).toBe(true);
  });

  it("stops checking tool payloads after the first visible archive mismatch", () => {
    const normalizer = new AcpSessionReplayNormalizer();
    normalizer.recordUserPrompt({ sessionId: "archive", turnId: "turn", prompt: "Original", receivedAt: 1000 });
    normalizer.apply({
      sessionId: "archive", receivedAt: 1001,
      update: { sessionUpdate: "tool_call", kind: "execute", title: "Build", toolCallId: "build", command: "pnpm build" },
    });
    const replay = normalizer.replay();
    const candidate = structuredClone(replay);
    const prompt = candidate.entries[0];
    if (prompt?.type !== "message") throw new Error("Expected archive prompt");
    prompt.text = "Different";
    const tool = candidate.entries[1];
    if (tool?.type !== "activity" || !tool.details?.[0]) throw new Error("Expected archive tool detail");
    const detail = tool.details[0];
    const label = detail.label;
    const readPayload = vi.fn(() => label);
    Object.defineProperty(detail, "label", { get: readPayload });

    expect(sameAcpVisibleHistory(replay, candidate)).toBe(false);
    expect(readPayload).not.toHaveBeenCalled();
  });

  it.each(["parts", "outcome", "split", "three blocks", "omitted", "image only", "retry", "mixed rollout"] as const)("keeps durable prompt history when replay echoes %s", async (variant) => {
    const sessionId = "durable-prompt";
    const started = 1_795_600_000_000;
    const blocks = variant === "three blocks" ? ["First", "Second", "Third"] : ["First", "Second"];
    const parts = [{ type: "text" as const, text: blocks.join("\n") }];
    const records: AcpRolloutRecord[] = [];
    const save = (receivedAt: number, update: Record<string, unknown>) =>
      records.push({ type: "update", receivedAt, update });
    if (variant === "omitted") {
      save(started - 200, { kind: "pwragent_user_prompt", turnId: "rejected", prompt: "Rejected before replay" });
      save(started - 100, { kind: "pwragent_turn_failed", turnId: "rejected", error: "Rejected" });
    }
    if (variant === "image only") {
      save(started - 200, {
        kind: "pwragent_user_prompt", turnId: "image", prompt: "", pwragentAntigravityProviderHistory: true,
        parts: [{ type: "image", url: "file:///saved.png", alt: "saved.png" }],
      });
      save(started - 100, { kind: "turn_finished", turnId: "image", stopReason: "cancelled" });
    }
    if (variant === "retry") {
      for (const [turnId, at] of [["rejected", started - 400], ["retry", started - 200]] as const) {
        save(at, { kind: "pwragent_user_prompt", turnId, prompt: "Retry me", pwragentAntigravityProviderHistory: true });
        save(at + 100, turnId === "rejected"
          ? { kind: "pwragent_turn_failed", turnId, error: "Rejected" } : { kind: "turn_finished", turnId });
      }
    }
    const legacyTool = {
      sessionUpdate: "tool_call", toolCallId: "legacy", kind: "execute", title: "Legacy tool",
    };
    if (variant === "mixed rollout") save(started - 100, legacyTool);
    save(started, {
      kind: "pwragent_user_prompt", turnId: "recorded", pwragentAntigravityProviderHistory: true,
      prompt: parts[0]!.text, parts,
    });
    save(started + 300, {
      kind: "turn_finished", turnId: "recorded", ...(variant === "outcome" ? { stopReason: "cancelled" } : {}),
    });
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method !== "session/load") return await request(method, params, timeoutMs);
      if (variant === "image only" || variant === "retry") {
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: variant === "image only" ? "Attached image filename: saved.png" : "Retry me" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Earlier reply" },
        });
      }
      for (const text of variant === "split" || variant === "three blocks" ? blocks : [parts[0]!.text]) {
        transport.emitSessionUpdate(sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text } });
      }
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reply" },
      });
      return {};
    };
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const metadata = {
      backendId: "acp:antigravity" as const, sessionId, cwd: testRoot, title: "Prompt replay",
      executionMode: "default" as const, status: "idle" as const, createdAt: started,
      updatedAt: started + 300, hasConversationHistory: true as const,
    };
    store.upsertSession(metadata);
    const client = new AcpAgentClient({
      backendId: metadata.backendId, store, transport,
      rolloutStore: { appendUpdate() {}, readUpdates: () => records },
    });
    const apply = vi.spyOn(AcpSessionReplayNormalizer.prototype, "apply");
    try {
      await client.initialize();
      const replay = await client.loadSession(metadata);
      if (variant !== "mixed rollout") {
        const retainedUpdates = new Set(records.map(({ update }) => update));
        expect(apply.mock.calls.filter(([{ update }]) => retainedUpdates.has(update))).toHaveLength(records.length);
      }
      const user = replay.messages.find(({ text }) => text === parts[0]!.text);
      const reply = replay.entries.find((entry) => entry.type === "message" && entry.role === "assistant" && entry.text === "Reply");
      switch (variant) {
        case "mixed rollout":
          expect(replay.entries.filter(({ type }) => type === "activity")).toEqual([]);
          expect(reply?.turn?.id).toBe("recorded");
          break;
        case "parts": expect(user?.parts).toEqual(parts); break;
        case "outcome":
          expect(reply?.turn).toMatchObject({
            id: "recorded", status: "interrupted", startedAt: started, completedAt: started + 300, durationMs: 300,
          });
          break;
        case "three blocks":
        case "split":
          expect(reply?.turn?.id).toBe("recorded");
          expect(user?.id).toBe("user:recorded");
          break;
        case "image only":
          expect(replay.messages.filter(({ role, text }) => role === "user" && !text))
            .toMatchObject([{ id: "user:image", createdAt: started - 200 }]);
          expect(replay.entries.find((entry) => entry.type === "message" && entry.text === "Earlier reply")?.turn)
            .toMatchObject({ id: "image", status: "interrupted" });
          expect(reply?.turn?.id).toBe("recorded");
          break;
        case "retry":
          expect(replay.entries.find(({ id }) => id === "user:rejected")?.turn?.status).toBe("failed");
          expect(user?.createdAt).toBe(started);
          expect(reply?.turn?.id).toBe("recorded");
          break;
        case "omitted":
          expect(replay.messages.map(({ text }) => text)).toEqual(["Rejected before replay", "First\nSecond", "Reply"]);
          expect(reply?.turn?.id).toBe("recorded");
          expect(user?.createdAt).toBe(started);
          break;
      }
    } finally {
      apply.mockRestore();
      await client.dispose();
      db.close();
    }
  });

  it.each([
    ["1.5.18", false, true], ["1.5.19", true, true], ["1.5.20", true, true],
    ["1.6.0-beta.1", true, true], ["1.6.0", true, false],
  ] as const)("uses the Antigravity replay retention policy for %s", async (version, sparse, loadSession) => {
    const stateDb = openInMemoryStateDb();
    const store = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "retention"));
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity", version },
        agentCapabilities: { loadSession },
      },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt" || method === "session/load") {
        if (method === "session/load") {
          transport.emitSessionUpdate("session-1", {
            sessionUpdate: "user_message_chunk", content: { type: "text", text: "Local prompt" },
          });
        } else {
          transport.emitSessionUpdate("session-1", { sessionUpdate: "future_provider_file_snapshot", body: "large file data" });
        }
        transport.emitSessionUpdate("session-1", {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Provider reply" },
        });
        return method === "session/prompt" ? { stopReason: "end_turn" } : {};
      }
      return await request(method, params, timeoutMs);
    };
    const makeClient = () => new AcpAgentClient({ backendId: "acp:antigravity", transport, store, rolloutStore });
    const first = makeClient();
    try {
      await first.initialize();
      const session = await first.startSession({ cwd: testRoot, executionMode: "default" });
      await first.prompt({ sessionId: session.sessionId, prompt: "Local prompt" });
      const updates = rolloutStore.readUpdates(session);
      expect(updates.some(({ update }) => update.sessionUpdate === "agent_message_chunk")).toBe(!sparse);
      expect(updates.some(({ update }) => update.sessionUpdate === "future_provider_file_snapshot")).toBe(!sparse);
      expect(updates.some(({ update }) => update.kind === "pwragent_user_prompt")).toBe(true);
      await first.dispose();
      const cold = makeClient();
      try {
        await cold.initialize();
        const replay = await cold.loadSession(store.getSession("acp:antigravity", session.sessionId)!);
        expect(replay.messages.map(({ text }) => text)).toEqual(["Local prompt", "Provider reply"]);
        if (version === "1.5.20") {
          const makeAdapter = () => new AcpBackendAdapter({
            acpRolloutStore: rolloutStore, acpSessionStore: store,
            captureStores: [], discoverLocalAcpAgents: async () => [],
            emit: async () => {}, handleServerRequest: async () => ({}),
          });
          const adapter = makeAdapter();
          const archivedAt = 1_795_601_000_000;
          const metadata = store.getSession("acp:antigravity", session.sessionId)!;
          const read = vi.spyOn(adapter, "readReplay").mockResolvedValue({
            ...replay, entries: replay.entries.filter((entry) => entry.type !== "message" || entry.role !== "assistant"),
          });
          try {
            await expect(adapter.saveAntigravityArchiveReplay(metadata, archivedAt)).rejects.toThrow("history is incomplete");
            read.mockResolvedValue(replay);
            await expect(adapter.saveAntigravityArchiveReplay(metadata, archivedAt)).resolves.toBe(true);
          } finally {
            await adapter.close();
          }
          store.upsertSession({ ...metadata, archivedAt });
          const restarted = makeAdapter();
          const readFileSpy = vi.spyOn(fs.promises, "readFile");
          try {
            const openArchive = () => restarted.readReplay("acp:antigravity", session.sessionId);
            const archived = await openArchive();
            const page = pageNormalizedReplay(archived, { limit: 1 });
            const reopened = await openArchive();
            expect(page.messages.map(({ text }) => text)).toEqual(["Local prompt", "Provider reply"]);
            expect(reopened.entries).toBe(archived.entries);
            restarted.persistSyntheticAssistantMessage({
              backend: "acp:antigravity", sessionId: session.sessionId, messageId: "late-monitor",
              source: "pwragent_task_monitor", receivedAt: archivedAt + 1, text: "Monitor finished",
            });
            const updated = await openArchive();
            expect(updated.messages.map(({ text }) => text)).toEqual(["Local prompt", "Provider reply", "Monitor finished"]);
            expect(readFileSpy.mock.calls.filter(([file]) => path.basename(String(file)) === `archive-${archivedAt}.json`))
              .toHaveLength(1);
          } finally {
            readFileSpy.mockRestore();
            await restarted.close();
          }
        }
      } finally {
        await cold.dispose();
      }
    } finally {
      await first.dispose();
      stateDb.close();
    }
  });

  it.each(["same", "changed", "missing", "reordered synthetic", "client terminal"] as const)("removes a legacy body only when cold replay is equivalent (%s)", async (variant) => {
    const sessionId = "legacy-cutover";
    const started = 1_795_600_000_000;
    const records: AcpRolloutRecord[] = [
      { type: "update", receivedAt: started, update: { kind: "pwragent_user_prompt", turnId: "turn-1", prompt: "Local prompt" } },
      { type: "update", receivedAt: started + 100, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Original reply" } } },
      { type: "update", receivedAt: started + 200, update: { kind: "turn_finished", turnId: "turn-1" } },
    ];
    const tool = {
      sessionUpdate: "tool_call", toolCallId: "terminal", kind: "execute", title: "Run printf",
      command: "printf 'client output'", status: "completed",
    };
    const snapshot: AcpRolloutRecord = {
      type: "update", receivedAt: started + 80, clientTerminalSnapshot: true,
      update: { ...tool, sessionUpdate: "tool_call_update", output: "client output", exitCode: 0 },
    };
    if (variant === "client terminal") {
      records.splice(1, 0, { type: "update", receivedAt: started + 50, update: tool }, snapshot);
    }
    if (variant === "reordered synthetic") {
      records.splice(1, 0, { type: "update", receivedAt: started + 50, update: {
        sessionUpdate: "agent_message_chunk", messageId: "monitor-result",
        content: { type: "text", text: "Monitor completed" }, _meta: { pwragentSynthetic: true },
      } });
    }
    const makeTransport = () => {
      const transport = new FakeAcpAgentTransport({
        initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
      const request = transport.request.bind(transport);
      transport.request = async (method, params, timeoutMs) => {
        if (method === "session/load") {
          transport.emitSessionUpdate(sessionId, {
            sessionUpdate: "user_message_chunk", content: { type: "text", text: "Local prompt" },
          });
          if (variant === "client terminal") transport.emitSessionUpdate(sessionId, tool);
          if (variant !== "missing") {
            transport.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: variant === "changed" ? "Changed reply" : "Original reply" },
            });
          }
          return {};
        }
        return await request(method, params, timeoutMs);
      };
      return transport;
    };
    const candidate = await verifyAntigravityRolloutReplay(records, {
      backendId: "acp:antigravity", sessionId, cwd: testRoot, title: "Legacy",
      executionMode: "default", status: "idle", createdAt: started, updatedAt: started + 200,
    }, makeTransport);
    expect(candidate?.map(({ update, clientTerminalSnapshot }) => clientTerminalSnapshot ? "terminal snapshot" : update.kind)).toEqual(
      variant === "client terminal" ? ["pwragent_user_prompt", "terminal snapshot", "turn_finished"]
        : variant === "same" ? ["pwragent_user_prompt", "turn_finished"] : undefined,
    );
    if (variant === "client terminal") expect(candidate?.[1]).toEqual(snapshot);
  });

  it("stores ACP pasted PNG images as thread-owned local files instead of base64 in replay parts", async () => {
    const owner = { backend: "acp:antigravity" as const, threadId: "thread-no-b64" };
    const pngBytes = Buffer.concat([PNG_HEADER, Buffer.from("fake-png-payload")]);
    const dataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;

    const owned = await ownThreadInputAttachments([
      { type: "text", text: "Check this screenshot" },
      { type: "image", name: "PwrSnap-electron-high.png", url: dataUrl },
    ], owner);

    expect(owned[1]).toMatchObject({
      type: "localImage",
      name: "PwrSnap-electron-high.png",
    });

    const payload = await inputToAcpPrompt(owned, { owner, privateStorageRoots: [] });
    expect(payload).toBeDefined();
    const imageParts = payload!.parts.filter((part) => part.type === "image");
    expect(imageParts).toHaveLength(1);
    const imageUrl = imageParts[0]!.url;
    expect(imageUrl.startsWith("pwragent-image://file/")).toBe(true);
    expect(imageUrl).not.toContain("data:");
    const assetPath = fileURLToPath(decodeURIComponent(imageUrl.slice("pwragent-image://file/".length)));
    expect(assetPath.startsWith(threadAssetRoot(owner))).toBe(true);
    await expect(readFile(assetPath)).resolves.toEqual(pngBytes);

    // Wire prompt still carries ACP-spec base64 ImageContent for the provider.
    expect(payload!.promptContent).toContainEqual({
      type: "image",
      mimeType: "image/png",
      data: pngBytes.toString("base64"),
    });
  });

  it("reproduces the split Attached image filename bubble and missing image from b50135af on session/load", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts"));
    const sessionId = "b50135af-c444-4f9e-a282-84879974c664";
    const promptText =
      "Ok, so it's 2 submodules correctly configured (and hopefully cloned?) and 2 unconfigured?";
    const imageUrl = "pwragent-image://file/%2Ftmp%2FPwrSnap-electron-high.png";

    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_619_460_772,
      update: {
        kind: "pwragent_user_prompt",
        prompt: promptText,
        parts: [
          { type: "text", text: promptText },
          { type: "image", alt: "PwrSnap-electron-high.png", url: imageUrl },
        ],
        turnId: `pending:${sessionId}:1795619460771`,
        waitingForAgent: true,
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "T3Code Submodule Warnings Analysis",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_619_460_772,
      updatedAt: 1_795_619_500_916,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        const reloadTs = 1_795_655_160_000;
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: promptText },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Attached image filename: PwrSnap-electron-high.png" },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "No — t3code has 0 configured submodules." },
          timestamp: reloadTs + 1000,
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
    });

    try {
      await client.initialize();
      const replay = await client.loadSession(sessionStore.getSession("acp:antigravity", sessionId)!);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]?.text).toBe(promptText);
      expect(userMessages[0]?.parts).toEqual([
        { type: "text", text: promptText },
        { type: "image", alt: "PwrSnap-electron-high.png", url: imageUrl },
      ]);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it.each(["acp:antigravity", "acp:grok"] as const)(
    "retains lightweight image attachment refs across restart after verified %s provider replay",
    async (backendId) => {
      const stateDb = openInMemoryStateDb();
      const sessionStore = new AcpSessionStore(stateDb);
      const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-post-verify"));
      const sessionId = `session-${backendId.replace(":", "-")}`;
      const imageUrl = "pwragent-image://file/%2Ftmp%2Fafter-verify.png";

      sessionStore.upsertSession({
        backendId,
        sessionId,
        title: "Post-verify image session",
        cwd: testRoot,
        executionMode: "default",
        status: "idle",
        hasConversationHistory: true,
        createdAt: 1_795_600_000_000,
        updatedAt: 1_795_600_000_000,
      });

      const replayedPrompts: Array<{ text: string; filename?: string; ts: number }> = [
        { text: "Earlier turn", ts: 1_795_600_000_000 },
      ];

      const makeTransport = () => {
        const transport = new FakeAcpAgentTransport({
          initialize: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
          },
        });
        const baseRequest = transport.request.bind(transport);
        transport.request = async (method, params, timeoutMs) => {
          if (method === "session/load") {
            for (const item of replayedPrompts) {
              transport.emitSessionUpdate(sessionId, {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: item.text },
                timestamp: item.ts,
              });
              if (item.filename) {
                transport.emitSessionUpdate(sessionId, {
                  sessionUpdate: "user_message_chunk",
                  content: { type: "text", text: `[Local image: ${item.filename}]` },
                  timestamp: item.ts,
                });
              }
              transport.emitSessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: `Answer to ${item.text}` },
                timestamp: item.ts + 1000,
              });
            }
            return {};
          }
          if (method === "session/prompt") {
            replayedPrompts.push({
              text: "Follow-up with image",
              filename: "after-verify.png",
              ts: 1_795_600_100_000,
            });
            transport.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Answer to Follow-up with image" },
              timestamp: 1_795_600_101_000,
            });
            return { stopReason: "end_turn" };
          }
          return await baseRequest(method, params, timeoutMs);
        };
        return transport;
      };

      const client1 = new AcpAgentClient({
        backendId,
        store: sessionStore,
        rolloutStore,
        transport: makeTransport(),
      });
      try {
        await client1.initialize();
        await client1.loadSession(sessionStore.getSession(backendId, sessionId)!);
        await client1.prompt({
          sessionId,
          prompt: "Follow-up with image",
          promptContent: [
            { type: "text", text: "Follow-up with image" },
            { type: "text", text: "[Local image: after-verify.png]" },
            { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
          ],
          parts: [
            { type: "text", text: "Follow-up with image" },
            { type: "image", alt: "after-verify.png", url: imageUrl },
          ],
        });
      } finally {
        await client1.dispose();
      }

      // Ensure no raw prompt text or base64 was persisted after verified replay.
      const savedRecords = rolloutStore.readUpdates({ backendId, sessionId });
      expect(savedRecords.length).toBeGreaterThan(0);
      expect(JSON.stringify(savedRecords)).not.toContain("Follow-up with image");
      expect(JSON.stringify(savedRecords)).not.toContain("data:image");

      const client2 = new AcpAgentClient({
        backendId,
        store: sessionStore,
        rolloutStore,
        transport: makeTransport(),
      });
      try {
        await client2.initialize();
        const replay = await client2.loadSession(sessionStore.getSession(backendId, sessionId)!);
        const userMessages = replay.messages.filter((m) => m.role === "user");
        expect(userMessages.map((m) => m.text)).toEqual(["Earlier turn", "Follow-up with image"]);
        expect(userMessages[1]?.parts).toEqual([
          { type: "text", text: "Follow-up with image" },
          { type: "image", alt: "after-verify.png", url: imageUrl },
        ]);
      } finally {
        await client2.dispose();
        stateDb.close();
      }
    },
  );

  it("does not duplicate user prompts or mutate fallbackNormalizer on incomplete non-Antigravity session/load", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-incomplete-grok"));
    const backendId = "acp:grok" as const;
    const sessionId = "grok-incomplete-image";
    const imageUrl = "pwragent-image://file/%2Ftmp%2Finterrupted.png";

    // Incomplete rollout: user sent a prompt with an image, turn never finished (threadStatus = "active").
    rolloutStore.appendUpdate({
      backendId,
      sessionId,
      receivedAt: 1_795_600_000_000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "Inspect this interrupted turn",
        parts: [
          { type: "text", text: "Inspect this interrupted turn" },
          { type: "image", alt: "interrupted.png", url: imageUrl },
        ],
        turnId: "turn-interrupted",
        waitingForAgent: true,
      },
    });
    sessionStore.upsertSession({
      backendId,
      sessionId,
      title: "Interrupted Grok session",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_600_000_000,
      updatedAt: 1_795_600_000_000,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        // Provider replays without timestamps (reload-time receivedAt differs from local receivedAt).
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Inspect this interrupted turn" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Attached image filename: interrupted.png" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Recovered response" },
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId,
      store: sessionStore,
      rolloutStore,
      transport,
    });
    try {
      await client.initialize();
      const replay = await client.loadSession(sessionStore.getSession(backendId, sessionId)!);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]?.text).toBe("Inspect this interrupted turn");
      expect(userMessages[0]?.parts).toEqual([
        { type: "text", text: "Inspect this interrupted turn" },
        { type: "image", alt: "interrupted.png", url: imageUrl },
      ]);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("preserves steered and initial images when a cold client loads via ensureSession (3d87f59a regression)", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-ensure-session"));
    const sessionId = "3d87f59a-6176-44e1-8768-f9c7f8bbaee4";
    const initialText = "It looks like Antigravity gave us a rate limit reset?";
    const steerText = "By the way I confirmed they did reset the usage limits about 6 hours ago.";
    const initialImageUrl = "pwragent-image://file/%2Ftmp%2FPwrSnap-pwragent-high.png";
    const steerImageUrl = "pwragent-image://file/%2Ftmp%2Fimage.png";

    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_700_641_340,
      update: {
        kind: "pwragent_user_prompt",
        prompt: initialText,
        parts: [
          { type: "text", text: initialText },
          { type: "image", alt: "PwrSnap-pwragent-high.png", url: initialImageUrl },
        ],
        turnId: `pending:${sessionId}:1795700641339`,
        waitingForAgent: true,
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_701_852_855,
      update: {
        kind: "pwragent_steered_user_prompt",
        messageId: `user:pending:${sessionId}:1795700641339:steer:queued-turn-1`,
        prompt: steerText,
        parts: [
          { type: "text", text: steerText },
          { type: "image", alt: "image.png", url: steerImageUrl },
        ],
        turnId: `pending:${sessionId}:1795700641339`,
        createdAt: 1_795_701_852_855,
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_702_203_263,
      update: {
        kind: "turn_finished",
        turnId: `pending:${sessionId}:1795700641339`,
        outputText: "All tests passed.",
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "Fixing Antigravity Rate Limit Issues",
      cwd: testRoot,
      executionMode: "full-access",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_700_641_340,
      updatedAt: 1_795_702_203_263,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        // Antigravity replays tool calls with historical timestamps, user chunks without timestamps
        // (receiving reload-time receivedAt = 9:28 AM) and omits image binary blocks.
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: initialText },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Attached image filename: PwrSnap-pwragent-high.png" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "tool-1",
          title: "Edited usage-limits-mbt-discovery.test.ts",
          status: "completed",
          timestamp: 1_795_701_840_000,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: steerText },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Attached image filename: image.png" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All tests passed." },
          timestamp: 1_795_702_203_263,
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
      now: () => 1_795_703_298_419,
    });
    try {
      await client.initialize();
      const session = sessionStore.getSession("acp:antigravity", sessionId)!;
      // Simulates prepareSessionEnvironment / startAcpTurnLocked on a cold client.
      await client.ensureSession(session);
      const memoryReplay = client.readReplay(sessionId);
      const loadedReplay = await client.loadSession(session);

      for (const replay of [memoryReplay, loadedReplay]) {
        const userMessages = replay.messages.filter((m) => m.role === "user");
        expect(userMessages.map((m) => m.text)).toEqual([initialText, steerText]);
        expect(userMessages[0]?.parts).toEqual([
          { type: "text", text: initialText },
          { type: "image", alt: "PwrSnap-pwragent-high.png", url: initialImageUrl },
        ]);
        expect(userMessages[1]?.parts).toEqual([
          { type: "text", text: steerText },
          { type: "image", alt: "image.png", url: steerImageUrl },
        ]);
      }
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("persists Grok steered image attachment metadata so reload restores the steered image", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-grok-steer"));
    const sessionId = "grok-steer-image-session";
    const steerImageUrl = "pwragent-image://file/%2Ftmp%2Fgrok-steer.png";
    const history: Array<{ text: string; annotation?: string; reply: string; ts: number }> = [];
    let holdPrompt: ((value: unknown) => void) | undefined;

    const makeTransport = () => {
      const transport = new FakeAcpAgentTransport({
        initialize: {
          protocolVersion: 1,
          agentInfo: { name: "grok", version: "1.0.92" },
          agentCapabilities: { loadSession: true },
        },
      });
      const baseRequest = transport.request.bind(transport);
      transport.request = async (method, params, timeoutMs) => {
        if (method === "session/new") return { sessionId };
        if (method === "session/prompt") {
          history.push({ text: "Initial task", reply: "Working...", ts: 1_795_700_000_000 });
          transport.emitSessionUpdate(sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Working..." },
            timestamp: 1_795_700_000_500,
          });
          return await new Promise((resolve) => {
            holdPrompt = resolve;
          });
        }
        if (method === "_x.ai/interject") {
          history.push({
            text: "Use this layout",
            annotation: "[Local image: grok-steer.png]",
            reply: "Updated layout.",
            ts: 1_795_700_010_000,
          });
          setTimeout(() => {
            transport.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Updated layout." },
              timestamp: 1_795_700_011_000,
            });
            holdPrompt?.({ stopReason: "end_turn" });
            holdPrompt = undefined;
          }, 0);
          return { status: "queued" };
        }
        if (method === "session/load") {
          for (const turn of history) {
            transport.emitSessionUpdate(sessionId, {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: turn.text },
              timestamp: turn.ts,
            });
            if (turn.annotation) {
              transport.emitSessionUpdate(sessionId, {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: turn.annotation },
                timestamp: turn.ts,
              });
            }
            transport.emitSessionUpdate(sessionId, {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: turn.reply },
              timestamp: turn.ts + 500,
            });
          }
          return {};
        }
        return await baseRequest(method, params, timeoutMs);
      };
      return transport;
    };

    const turnDone = Promise.withResolvers<void>();
    const client1 = new AcpAgentClient({
      backendId: "acp:grok",
      supportsTurnSteering: true,
      store: sessionStore,
      rolloutStore,
      transport: makeTransport(),
      onSessionUpdate: (event) => {
        if (event.update.kind === "turn_finished") {
          turnDone.resolve();
        }
      },
    });
    try {
      await client1.initialize();
      await client1.startSession({
        sessionId,
        cwd: testRoot,
        title: "Grok steer image",
        executionMode: "default",
      });
      await client1.startPrompt({
        sessionId,
        prompt: "Initial task",
        promptContent: [{ type: "text", text: "Initial task" }],
        parts: [{ type: "text", text: "Initial task" }],
      });
      await client1.steerSession({
        sessionId,
        text: "Use this layout",
        prompt: "Use this layout",
        parts: [
          { type: "text", text: "Use this layout" },
          { type: "image", alt: "grok-steer.png", url: steerImageUrl },
        ],
        content: [
          { type: "text", text: "Use this layout" },
          { type: "text", text: "[Local image: grok-steer.png]" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        interjectionId: "steer-img-1",
      });
      await turnDone.promise;
    } finally {
      await client1.dispose();
    }

    const client2 = new AcpAgentClient({
      backendId: "acp:grok",
      store: sessionStore,
      rolloutStore,
      transport: makeTransport(),
    });
    try {
      await client2.initialize();
      const replay = await client2.loadSession(sessionStore.getSession("acp:grok", sessionId)!);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages.map((m) => m.text)).toEqual(["Initial task", "Use this layout"]);
      expect(userMessages[1]?.parts).toEqual([
        { type: "text", text: "Use this layout" },
        { type: "image", alt: "grok-steer.png", url: steerImageUrl },
      ]);
    } finally {
      await client2.dispose();
      stateDb.close();
    }
  });

  it.each(["load", "resume"] as const)("keeps post-verified image turns and times across a cold %s", async (open) => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-post-verified-untimed"));
    const sessionId = "post-verified-untimed";
    const imageUrl = "pwragent-image://file/%2Ftmp%2Fturn2.png";
    const secondPrompt = open === "resume" ? "Second\nturn" : "Second turn";

    // Turn 1 recorded before verified replay (complete idle rollout).
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_000_000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "First turn",
        parts: [{ type: "text", text: "First turn" }],
        turnId: "turn-1",
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_001_000,
      update: {
        kind: "turn_finished",
        turnId: "turn-1",
        outputText: "First reply",
      },
    });
    // Turn 2 recorded after verified replay (identity + attachment metadata only).
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_100_000,
      update: {
        kind: "pwragent_antigravity_prompt_identity",
        turnId: "turn-2",
        textDigest: acpReplayPromptTextDigest(secondPrompt),
        attachmentParts: [{ type: "image", alt: "turn2.png", url: imageUrl }],
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_100_100,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "client-terminal",
        kind: "execute",
        title: "Show terminal",
        command: "printf replay",
        output: "Retained terminal output",
        exitCode: 0,
        [ACP_CLIENT_TERMINAL_SNAPSHOT]: true,
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "Post-verified untimed",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_600_000_000,
      updatedAt: 1_795_600_100_000,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        sessionCapabilities: { resume: {} },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        // Provider replays both turns WITHOUT timestamps.
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First turn" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First reply" },
        });
        for (const text of secondPrompt.split("\n")) {
          transport.emitSessionUpdate(sessionId, {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
          });
        }
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "[Local image: turn2.png]" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "tool_call",
          toolCallId: "client-terminal",
          kind: "execute",
          title: "Show terminal",
          status: "completed",
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Second reply" },
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
    });
    try {
      await client.initialize();
      const metadata = sessionStore.getSession("acp:antigravity", sessionId)!;
      if (open === "resume") {
        await client.resumeSession(metadata);
      } else {
        await client.loadSession(metadata);
      }
      const replay = client.readReplay(sessionId);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages.map((m) => m.text)).toEqual(["First turn", secondPrompt]);
      expect(userMessages.map((m) => m.createdAt)).toEqual([1_795_600_000_000, 1_795_600_100_000]);
      expect(userMessages[1]?.parts).toEqual([
        { type: "text", text: secondPrompt },
        { type: "image", alt: "turn2.png", url: imageUrl },
      ]);
      expect(replay.messages.filter(({ role }) => role === "assistant").map(({ text }) => text)).toEqual(["First reply", "Second reply"]);
      expect(JSON.stringify(replay.entries)).toContain("Retained terminal output");
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("does not duplicate earlier turns on an incomplete multi-turn Grok rollout with images", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-incomplete-multi-grok"));
    const sessionId = "grok-incomplete-multi";
    const img1 = "pwragent-image://file/%2Ftmp%2Ffirst.png";
    const img2 = "pwragent-image://file/%2Ftmp%2Fsecond.png";

    rolloutStore.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_795_600_000_000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "First",
        parts: [{ type: "text", text: "First" }, { type: "image", alt: "first.png", url: img1 }],
        turnId: "turn-1",
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_795_600_001_000,
      update: {
        kind: "turn_finished",
        turnId: "turn-1",
        outputText: "Reply 1",
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_795_600_010_000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "Second",
        parts: [{ type: "text", text: "Second" }, { type: "image", alt: "second.png", url: img2 }],
        turnId: "turn-2",
        waitingForAgent: true,
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:grok",
      sessionId,
      title: "Multi-turn interrupted Grok",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_600_000_000,
      updatedAt: 1_795_600_010_000,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "[Local image: first.png]" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply 1" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Second" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "[Local image: second.png]" },
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply 2" },
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:grok",
      store: sessionStore,
      rolloutStore,
      transport,
    });
    try {
      await client.initialize();
      const replay = await client.loadSession(sessionStore.getSession("acp:grok", sessionId)!);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages.map((m) => m.text)).toEqual(["First", "Second"]);
      expect(userMessages[0]?.parts).toEqual([
        { type: "text", text: "First" },
        { type: "image", alt: "first.png", url: img1 },
      ]);
      expect(userMessages[1]?.parts).toEqual([
        { type: "text", text: "Second" },
        { type: "image", alt: "second.png", url: img2 },
      ]);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("does not skip an earlier multi-block attachment prompt when its first chunk matches a later prompt", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-multiblock-prefix"));
    const sessionId = "multiblock-prefix";
    const multiImgUrl = "pwragent-image://file/%2Ftmp%2Fmulti.png";
    const unnamedImgUrl = "pwragent-image://file/%2Ftmp%2Funnamed.png";

    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_000_000,
      update: {
        kind: "pwragent_antigravity_prompt_identity",
        turnId: "turn-0",
        textDigest: acpReplayPromptTextDigest("First\nSecond"),
        attachmentParts: [{ type: "image", alt: "multi.png", url: multiImgUrl }],
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_010_000,
      update: {
        kind: "pwragent_antigravity_prompt_identity",
        turnId: "turn-1",
        textDigest: acpReplayPromptTextDigest("First"),
        attachmentParts: [{ type: "image", url: unnamedImgUrl }],
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "Multi-block prefix collision",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_600_000_000,
      updatedAt: 1_795_600_010_000,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        const reloadTs = 1_795_700_000_000;
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First" },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Second" },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Attached image filename: multi.png" },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply 0" },
          timestamp: reloadTs + 100,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "First" },
          timestamp: reloadTs + 200,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reply 1" },
          timestamp: reloadTs + 300,
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
    });
    try {
      await client.initialize();
      const replay = await client.loadSession(sessionStore.getSession("acp:antigravity", sessionId)!);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages.map((m) => m.text)).toEqual(["First\nSecond", "First"]);
      expect(userMessages[0]?.parts).toEqual([
        { type: "text", text: "First\nSecond" },
        { type: "image", alt: "multi.png", url: multiImgUrl },
      ]);
      expect(userMessages[1]?.parts).toEqual([
        { type: "text", text: "First" },
        { type: "image", url: unnamedImgUrl },
      ]);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("keeps consecutive image-only turns with distinct filenames as separate user messages", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-distinct-image-only"));
    const sessionId = "distinct-image-only";
    const imgA = "pwragent-image://file/%2Ftmp%2Fa.png";
    const imgB = "pwragent-image://file/%2Ftmp%2Fb.png";

    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_000_000,
      update: {
        kind: "pwragent_antigravity_prompt_identity",
        turnId: "turn-0",
        textDigest: acpReplayPromptTextDigest(""),
        attachmentParts: [{ type: "image", alt: "a.png", url: imgA }],
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: 1_795_600_005_000,
      update: {
        kind: "pwragent_antigravity_prompt_identity",
        turnId: "turn-0",
        messageId: "steer-1",
        textDigest: acpReplayPromptTextDigest(""),
        attachmentParts: [{ type: "image", alt: "b.png", url: imgB }],
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "Distinct image-only turns",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: 1_795_600_000_000,
      updatedAt: 1_795_600_005_000,
    });

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/load") {
        const reloadTs = 1_795_700_000_000;
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "[Local image: a.png]" },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "[Local image: b.png]" },
          timestamp: reloadTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Saw both images." },
          timestamp: reloadTs + 100,
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
    });
    try {
      await client.initialize();
      const replay = await client.loadSession(sessionStore.getSession("acp:antigravity", sessionId)!);
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages).toHaveLength(2);
      expect(userMessages[0]?.parts).toEqual([{ type: "image", alt: "a.png", url: imgA }]);
      expect(userMessages[1]?.parts).toEqual([{ type: "image", alt: "b.png", url: imgB }]);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("still returns Grok steer acceptance if persisting rollout attachments fails", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-grok-steer-write-err"));
    const sessionId = "grok-steer-write-err";
    const steerImageUrl = "pwragent-image://file/%2Ftmp%2Fgrok-steer-err.png";

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: "grok", version: "1.0.92" },
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    let holdPrompt: ((value: unknown) => void) | undefined;
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/new") return { sessionId };
      if (method === "session/prompt") {
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working..." },
          timestamp: 1_795_700_000_500,
        });
        return await new Promise((resolve) => {
          holdPrompt = resolve;
        });
      }
      if (method === "_x.ai/interject") {
        return { status: "queued" };
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const turnDone = Promise.withResolvers<void>();
    const client = new AcpAgentClient({
      backendId: "acp:grok",
      supportsTurnSteering: true,
      store: sessionStore,
      rolloutStore,
      transport,
      onSessionUpdate: (event) => {
        if (event.update.kind === "turn_finished") {
          turnDone.resolve();
        }
      },
    });
    try {
      await client.initialize();
      await client.startSession({
        sessionId,
        cwd: testRoot,
        title: "Grok steer write failure",
        executionMode: "default",
      });
      await client.startPrompt({
        sessionId,
        prompt: "Initial task",
        promptContent: [{ type: "text", text: "Initial task" }],
        parts: [{ type: "text", text: "Initial task" }],
      });
      const appendSpy = vi.spyOn(rolloutStore, "appendUpdate").mockImplementationOnce(() => {
        throw new Error("disk full");
      });
      await expect(client.steerSession({
        sessionId,
        text: "Use this layout",
        prompt: "Use this layout",
        parts: [
          { type: "text", text: "Use this layout" },
          { type: "image", alt: "grok-steer-err.png", url: steerImageUrl },
        ],
        content: [
          { type: "text", text: "Use this layout" },
          { type: "text", text: "[Local image: grok-steer-err.png]" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        interjectionId: "steer-img-err",
      })).resolves.toEqual({ delivery: "currentTurn" });
      expect(appendSpy).toHaveBeenCalledTimes(1);
      holdPrompt?.({ stopReason: "end_turn" });
      await turnDone.promise;
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("replays full history when loadSession races with a suppressed idle-session reopen", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const rolloutStore = new AcpRolloutStore(path.join(testRoot, "rollouts-idle-race"));
    const sessionId = "idle-reopen-race";
    const imageUrl = "pwragent-image://file/%2Ftmp%2Frace.png";
    let now = 1_795_600_000_000;

    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: now,
      update: {
        kind: "pwragent_antigravity_prompt_identity",
        turnId: "turn-1",
        textDigest: acpReplayPromptTextDigest("Describe this"),
        attachmentParts: [{ type: "image", alt: "race.png", url: imageUrl }],
      },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "Idle reopen race",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: now,
      updatedAt: now,
    });

    const firstLoadStarted = Promise.withResolvers<void>();
    const releaseFirstLoad = Promise.withResolvers<void>();
    let loadCalls = 0;

    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          session: { close: true },
        },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/close") return {};
      if (method === "session/load") {
        loadCalls += 1;
        const callNumber = loadCalls;
        if (callNumber === 2) {
          firstLoadStarted.resolve();
          await releaseFirstLoad.promise;
        }
        const replayTs = 1_795_700_000_000;
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Describe this" },
          timestamp: replayTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Attached image filename: race.png" },
          timestamp: replayTs,
        });
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "It is a chart." },
          timestamp: replayTs + 500,
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
      now: () => now,
    });
    try {
      await client.initialize();
      const metadata = sessionStore.getSession("acp:antigravity", sessionId)!;
      // Prime the session as loaded, then idle-close it and drop its in-memory normalizer.
      await client.ensureSession(metadata, { suppressTranscriptReplay: true });
      now += 600_000;
      await expect(client.closeIdleSessions({ idleMs: 60_000 })).resolves.toEqual([sessionId]);

      // Start a suppressed reopen (as reloadBeforeRequest does), then race loadSession against it.
      const suppressedReopen = client.ensureSession(metadata, { suppressTranscriptReplay: true });
      await firstLoadStarted.promise;
      const loadPromise = client.loadSession(metadata);
      releaseFirstLoad.resolve();

      await suppressedReopen;
      const replay = await loadPromise;
      const userMessages = replay.messages.filter((m) => m.role === "user");
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0]?.text).toBe("Describe this");
      expect(userMessages[0]?.parts).toEqual([
        { type: "text", text: "Describe this" },
        { type: "image", alt: "race.png", url: imageUrl },
      ]);
      expect(loadCalls).toBe(3);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("does not reload an idle-closed session deleted while its local history is read", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const store = new AcpRolloutStore(path.join(testRoot, "rollouts-idle-delete"));
    const sessionId = "idle-reopen-delete";
    let now = 1_795_600_000_000;
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: now,
      update: { kind: "pwragent_user_prompt", prompt: "Describe this", turnId: "turn-1" },
    });
    sessionStore.upsertSession({
      backendId: "acp:grok",
      sessionId,
      title: "Idle reopen delete",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: now,
      updatedAt: now,
    });
    // Grok deletes through its own RPC; the idle-closed reopen is shared.
    // Hold the cold open inside its rollout read, where the event loop runs.
    let holdRead: PromiseWithResolvers<void> | undefined;
    const readStarted = Promise.withResolvers<void>();
    const rolloutStore = {
      appendUpdate: store.appendUpdate.bind(store),
      readUpdates: store.readUpdates.bind(store),
      readUpdatesAsync: async (params: Parameters<AcpRolloutStore["readUpdatesAsync"]>[0]) => {
        if (holdRead) {
          readStarted.resolve();
          await holdRead.promise;
        }
        return await store.readUpdatesAsync(params);
      },
    };
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, session: { close: true } },
      },
    });
    const methods: string[] = [];
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      methods.push(method);
      if (method === "session/close" || method === "session/load" || method.endsWith("delete")) return {};
      return await baseRequest(method, params, timeoutMs);
    };
    const client = new AcpAgentClient({
      backendId: "acp:grok",
      store: sessionStore,
      rolloutStore,
      transport,
      now: () => now,
    });
    try {
      await client.initialize();
      const metadata = sessionStore.getSession("acp:grok", sessionId)!;
      await client.ensureSession(metadata, { suppressTranscriptReplay: true });
      now += 600_000;
      await expect(client.closeIdleSessions({ idleMs: 60_000 })).resolves.toEqual([sessionId]);

      holdRead = Promise.withResolvers<void>();
      const loading = client.loadSession(metadata);
      await readStarted.promise;
      await expect(client.deleteSession(sessionId)).resolves.toBe(true);
      methods.length = 0;
      holdRead.resolve();
      await loading;

      expect(methods).not.toContain("session/load");
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("replays an idle-closed session once when two opens overlap its local history read", async () => {
    const stateDb = openInMemoryStateDb();
    const sessionStore = new AcpSessionStore(stateDb);
    const store = new AcpRolloutStore(path.join(testRoot, "rollouts-idle-overlap"));
    const sessionId = "idle-reopen-overlap";
    let now = 1_795_600_000_000;
    store.appendUpdate({
      backendId: "acp:antigravity",
      sessionId,
      receivedAt: now,
      update: { kind: "pwragent_user_prompt", prompt: "Describe this", turnId: "turn-1" },
    });
    sessionStore.upsertSession({
      backendId: "acp:antigravity",
      sessionId,
      title: "Idle reopen overlap",
      cwd: testRoot,
      executionMode: "default",
      status: "idle",
      hasConversationHistory: true,
      createdAt: now,
      updatedAt: now,
    });
    let holdRead: PromiseWithResolvers<void> | undefined;
    const rolloutStore = {
      appendUpdate: store.appendUpdate.bind(store),
      readUpdates: store.readUpdates.bind(store),
      readUpdatesAsync: async (params: Parameters<AcpRolloutStore["readUpdatesAsync"]>[0]) => {
        await holdRead?.promise;
        return await store.readUpdatesAsync(params);
      },
    };
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true, session: { close: true } } },
    });
    let loadCalls = 0;
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/close") return {};
      if (method === "session/load") {
        loadCalls += 1;
        const replayTs = 1_795_700_000_000;
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Describe this" },
          timestamp: replayTs,
        });
        await Promise.resolve();
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "It is a chart." },
          timestamp: replayTs + 500,
        });
        return {};
      }
      return await baseRequest(method, params, timeoutMs);
    };
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store: sessionStore,
      rolloutStore,
      transport,
      now: () => now,
    });
    try {
      await client.initialize();
      const metadata = sessionStore.getSession("acp:antigravity", sessionId)!;
      await client.ensureSession(metadata, { suppressTranscriptReplay: true });
      now += 600_000;
      await expect(client.closeIdleSessions({ idleMs: 60_000 })).resolves.toEqual([sessionId]);
      loadCalls = 0;

      holdRead = Promise.withResolvers<void>();
      const first = client.loadSession(metadata);
      const second = client.loadSession(metadata);
      await new Promise((resolve) => setTimeout(resolve, 0));
      holdRead.resolve();

      for (const replay of await Promise.all([first, second])) {
        expect(replay.messages.map((message) => [message.role, message.text])).toEqual([
          ["user", "Describe this"],
          ["assistant", "It is a chart."],
        ]);
      }
      expect(loadCalls).toBe(1);
    } finally {
      await client.dispose();
      stateDb.close();
    }
  });

  it("recovers local timestamps when Antigravity replays a steer ahead of its root prompt (27a0dd74 regression)", async () => {
    const sessionId = "swapped-steer-replay";
    const t0 = 1_797_041_043_000;
    const t1 = 1_797_041_364_000;
    const t1Steer = 1_797_041_440_519;
    const t2 = 1_797_041_557_000;
    const t3 = 1_798_521_491_000;
    const reloadAt = 1_798_554_033_000;
    const records: AcpRolloutRecord[] = [
      { type: "update", receivedAt: t0, update: { kind: "pwragent_user_prompt", turnId: "turn-250", prompt: "Before swap", pwragentAntigravityProviderHistory: true } },
      { type: "update", receivedAt: t0 + 1_000, update: { kind: "turn_finished", turnId: "turn-250" } },
      { type: "update", receivedAt: t1, update: { kind: "pwragent_user_prompt", turnId: "turn-251", prompt: "Full screen viewer bug", pwragentAntigravityProviderHistory: true } },
      { type: "update", receivedAt: t1Steer, update: { kind: "pwragent_steered_user_prompt", turnId: "turn-251", messageId: "user:turn-251:steer:1", prompt: "PwrAgent resumed PWR-541", pwragentAntigravityProviderHistory: true } },
      { type: "update", receivedAt: t1Steer + 2, update: { kind: "turn_finished", turnId: "turn-251" } },
      { type: "update", receivedAt: t2, update: { kind: "pwragent_user_prompt", turnId: "turn-253", prompt: "PwrAgent resumed PWR-544", pwragentAntigravityProviderHistory: true } },
      { type: "update", receivedAt: t2 + 2_000, update: { kind: "turn_finished", turnId: "turn-253" } },
      { type: "update", receivedAt: t3, update: { kind: "pwragent_user_prompt", turnId: "turn-944", prompt: "Hand this off to Fable", pwragentAntigravityProviderHistory: true } },
      { type: "update", receivedAt: t3 + 5_000, update: { kind: "turn_finished", turnId: "turn-944" } },
    ];
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method !== "session/load") return await request(method, params, timeoutMs);
      for (const [sessionUpdate, text] of [
        ["user_message_chunk", "Before swap"],
        ["agent_message_chunk", "Reply 250"],
        // Antigravity replayed the steer before its parent prompt on a 400 turn.
        ["user_message_chunk", "PwrAgent resumed PWR-541"],
        ["user_message_chunk", "Full screen viewer bug"],
        ["agent_message_chunk", "INVALID_ARGUMENT (code 400)"],
        ["user_message_chunk", "PwrAgent resumed PWR-544"],
        ["agent_message_chunk", "Reply 253"],
        ["user_message_chunk", "Hand this off to Fable"],
        ["agent_message_chunk", "Handed off PWR-1132"],
      ] as const) {
        transport.emitSessionUpdate(sessionId, { sessionUpdate, content: { type: "text", text } });
      }
      return {};
    };
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const metadata = {
      backendId: "acp:antigravity" as const,
      sessionId,
      cwd: testRoot,
      title: "Swapped steer",
      executionMode: "default" as const,
      status: "idle" as const,
      createdAt: t0,
      updatedAt: t3 + 5_000,
      hasConversationHistory: true as const,
    };
    store.upsertSession(metadata);
    const client = new AcpAgentClient({
      backendId: metadata.backendId,
      store,
      transport,
      now: () => reloadAt,
      rolloutStore: { appendUpdate() {}, readUpdates: () => records },
    });
    try {
      await client.initialize();
      const replay = await client.loadSession(metadata);
      // No message should fall back to the reload wall-clock time.
      for (const message of replay.messages) {
        expect(message.createdAt).toBeLessThan(reloadAt);
      }
      // No duplicate user messages should be merged in from local history.
      expect(replay.messages.filter((m) => m.role === "user").map((m) => m.id)).toEqual([
        "user:turn-250",
        "user:turn-251:steer:1",
        "user:turn-251",
        "user:turn-253",
        "user:turn-944",
      ]);
      const reply251 = replay.entries.find((e) => e.type === "message" && e.text === "INVALID_ARGUMENT (code 400)");
      const reply253 = replay.entries.find((e) => e.type === "message" && e.text === "Reply 253");
      const reply944 = replay.entries.find((e) => e.type === "message" && e.text === "Handed off PWR-1132");
      expect(reply251).toMatchObject({ createdAt: t1, turn: { id: "turn-251", completedAt: t1Steer + 2 } });
      expect(reply253).toMatchObject({ createdAt: t2, turn: { id: "turn-253", completedAt: t2 + 2_000 } });
      expect(reply944).toMatchObject({ createdAt: t3, turn: { id: "turn-944", completedAt: t3 + 5_000 } });
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("resynchronizes untimestamped replay across omitted non-failed prompts and large gaps without jumping on unrecorded duplicates", () => {
    const baseAt = 1_795_600_000_000;
    const reloadAt = 1_798_554_033_000;
    const prompts = Array.from({ length: 20 }, (_, index) => ({
      turnId: `turn-${index}`,
      receivedAt: baseAt + index * 60_000,
      textDigest: acpReplayPromptTextDigest(index === 19 ? "Continue" : `Prompt ${index}`),
    }));
    const outcomes = new Map<string, AcpReplayTurnOutcome>(
      prompts.map((p) => [p.turnId, { status: "completed", completedAt: p.receivedAt + 5_000 }]),
    );
    const normalizer = new AcpSessionReplayNormalizer({ antigravity: true });
    normalizer.beginProviderPromptReplay(prompts, true, outcomes);
    let clock = reloadAt;
    const emit = (sessionUpdate: string, text: string) => normalizer.apply({
      sessionId: "gap-resync",
      receivedAt: clock++,
      update: { sessionUpdate, content: { type: "text", text } },
    });

    // Turn 0 matches, then an unrecorded duplicate "Continue" (which only
    // exists far away at turn 19) must not skip turns 1..18.
    emit("user_message_chunk", "Prompt 0");
    emit("agent_message_chunk", "Reply 0");
    emit("user_message_chunk", "Continue");
    emit("agent_message_chunk", "Unrecorded reply");
    // Turn 1 is omitted (short gap <= 4): turn 2 resyncs immediately.
    emit("user_message_chunk", "Prompt 2");
    emit("agent_message_chunk", "Reply 2");
    // Turns 3..14 are omitted (12-prompt gap > local window): turn 15 + turn 16
    // confirm distant resync and clamp turn 15 below turn 16's timestamp.
    for (const index of [15, 16, 17, 18, 19]) {
      emit("user_message_chunk", index === 19 ? "Continue" : `Prompt ${index}`);
      emit("agent_message_chunk", `Reply ${index}`);
    }
    normalizer.endProviderPromptReplay(undefined);

    const replies = normalizer.replay().entries.filter(
      (entry) => entry.type === "message" && entry.role === "assistant" && entry.text !== "Unrecorded reply",
    );
    for (const reply of replies) {
      expect(reply.createdAt).toBeLessThan(reloadAt);
    }
    expect(replies.find((e) => e.type === "message" && e.text === "Reply 2")).toMatchObject({
      createdAt: prompts[2]!.receivedAt,
      turn: { id: "turn-2" },
    });
    expect(replies.find((e) => e.type === "message" && e.text === "Reply 15")?.createdAt).toBeLessThanOrEqual(
      prompts[16]!.receivedAt,
    );
    for (const index of [16, 17, 18, 19]) {
      expect(replies.find((e) => e.type === "message" && e.text === `Reply ${index}`)).toMatchObject({
        createdAt: prompts[index]!.receivedAt,
        turn: { id: `turn-${index}` },
      });
    }
  });

  it("bounds untimestamped digest bucket scans to the local resync window when many prompts share a digest", () => {
    const count = 400;
    const baseAt = 1_795_600_000_000;
    const reloadAt = 1_798_554_033_000;
    const sharedDigest = acpReplayPromptTextDigest("Continue");
    let counting = false;
    let eligibilityChecks = 0;
    const prompts: AcpReplayPromptIdentity[] = [];
    for (let index = 0; index < count; index += 1) {
      const turnId = `turn-${index}`;
      prompts.push({
        turnId,
        receivedAt: baseAt + index * 2_000,
        textDigest: acpReplayPromptTextDigest(`Prompt ${index}`),
      });
      const steerMessageId = `user:${turnId}:steer:1`;
      const steer: AcpReplayPromptIdentity = {
        turnId,
        receivedAt: baseAt + index * 2_000 + 500,
        textDigest: sharedDigest,
      };
      Object.defineProperty(steer, "steerMessageId", {
        enumerable: true,
        get: () => {
          if (counting) eligibilityChecks += 1;
          return steerMessageId;
        },
      });
      prompts.push(steer);
    }
    const normalizer = new AcpSessionReplayNormalizer({ antigravity: true });
    normalizer.beginProviderPromptReplay(prompts, true);
    counting = true;
    let clock = reloadAt;
    // Emit 20 swapped steer/prompt turns sharing the exact same steer digest.
    // An unbounded scan of the 400-entry digest bucket would inspect ~8,000
    // entries; bounding scans to boundary/localLimit inspects O(1) per prompt.
    for (let i = 0; i < 20; i += 1) {
      normalizer.apply({
        sessionId: "bounded-scan",
        receivedAt: clock++,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Continue" } },
      });
      normalizer.apply({
        sessionId: "bounded-scan",
        receivedAt: clock++,
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: `Prompt ${i}` } },
      });
      normalizer.apply({
        sessionId: "bounded-scan",
        receivedAt: clock++,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${i}` } },
      });
    }
    normalizer.endProviderPromptReplay(undefined);
    expect(eligibilityChecks).toBeLessThan(20 * 15);
  });

  it("keeps single ambiguous failed/retry echoes unbound and still resynchronizes when boundary+1 is omitted", () => {
    const baseAt = 1_795_600_000_000;
    const reloadAt = 1_798_554_033_000;
    // Case A: split ambiguous prompt ("Retry\nDetails") echoed once must stay
    // unbound instead of falsely binding to the completed retry on first echo,
    // and a later prompt after an omitted boundary+1 turn must still resync.
    const prompts: AcpReplayPromptIdentity[] = [
      { turnId: "failed-0", receivedAt: baseAt, textDigest: acpReplayPromptTextDigest("Retry\nDetails") },
      { turnId: "retry-1", receivedAt: baseAt + 1_000, textDigest: acpReplayPromptTextDigest("Retry\nDetails") },
      { turnId: "omitted-2", receivedAt: baseAt + 2_000, textDigest: acpReplayPromptTextDigest("Omitted after retry") },
      { turnId: "after-3", receivedAt: baseAt + 3_000, textDigest: acpReplayPromptTextDigest("Recovered after omission") },
    ];
    const outcomes = new Map<string, AcpReplayTurnOutcome>([
      ["failed-0", { status: "failed", completedAt: baseAt + 500 }],
      ["retry-1", { status: "completed", completedAt: baseAt + 1_500 }],
      ["omitted-2", { status: "completed", completedAt: baseAt + 2_500 }],
      ["after-3", { status: "completed", completedAt: baseAt + 3_500 }],
    ]);
    const normalizer = new AcpSessionReplayNormalizer({ antigravity: true });
    normalizer.beginProviderPromptReplay(prompts, true, outcomes);
    let clock = reloadAt;
    const emit = (sessionUpdate: string, text: string) => normalizer.apply({
      sessionId: "ambiguous-resync",
      receivedAt: clock++,
      update: { sessionUpdate, content: { type: "text", text } },
    });

    // Single split echo of the ambiguous prompt.
    emit("user_message_chunk", "Retry");
    emit("user_message_chunk", "Details");
    emit("agent_message_chunk", "Ambiguous reply");
    // Prompt at boundary+1 ("Omitted after retry") is missing; boundary+2 arrives.
    emit("user_message_chunk", "Recovered after omission");
    emit("agent_message_chunk", "Recovered reply");
    normalizer.endProviderPromptReplay(undefined);

    const replay = normalizer.replay();
    const ambiguousUser = replay.messages.find((m) => m.role === "user" && m.text.includes("Retry"));
    expect(ambiguousUser?.id).not.toBe("user:retry-1");
    expect(ambiguousUser?.id).not.toBe("user:failed-0");
    const recoveredReply = replay.entries.find((e) => e.type === "message" && e.text === "Recovered reply");
    expect(recoveredReply).toMatchObject({
      createdAt: baseAt + 3_000,
      turn: { id: "after-3" },
    });

    // Case B: single-block ambiguous prompt immediately followed by another
    // user_message_chunk must not bind the first echo on flush, while still
    // binding the following prompt cleanly.
    const promptsB: AcpReplayPromptIdentity[] = [
      { turnId: "failed-b0", receivedAt: baseAt, textDigest: acpReplayPromptTextDigest("Retry me") },
      { turnId: "retry-b1", receivedAt: baseAt + 1_000, textDigest: acpReplayPromptTextDigest("Retry me") },
      { turnId: "after-b2", receivedAt: baseAt + 2_000, textDigest: acpReplayPromptTextDigest("Follow up") },
    ];
    const outcomesB = new Map<string, AcpReplayTurnOutcome>([
      ["failed-b0", { status: "failed", completedAt: baseAt + 500 }],
      ["retry-b1", { status: "completed", completedAt: baseAt + 1_500 }],
      ["after-b2", { status: "completed", completedAt: baseAt + 2_500 }],
    ]);
    const normalizerB = new AcpSessionReplayNormalizer({ antigravity: true });
    normalizerB.beginProviderPromptReplay(promptsB, true, outcomesB);
    normalizerB.apply({
      sessionId: "ambiguous-consecutive",
      receivedAt: clock++,
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Retry me" } },
    });
    normalizerB.apply({
      sessionId: "ambiguous-consecutive",
      receivedAt: clock++,
      update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Follow up" } },
    });
    normalizerB.apply({
      sessionId: "ambiguous-consecutive",
      receivedAt: clock++,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Follow up reply" } },
    });
    normalizerB.endProviderPromptReplay(undefined);
    const replayB = normalizerB.replay();
    const ambiguousUserB = replayB.messages.find((m) => m.role === "user" && m.text === "Retry me");
    expect(ambiguousUserB?.id).not.toBe("user:retry-b1");
    expect(replayB.entries.find((e) => e.type === "message" && e.text === "Follow up reply")).toMatchObject({
      createdAt: baseAt + 2_000,
      turn: { id: "after-b2" },
    });
  });

  it("keeps an unmatched root prompt eligible when distant resync confirms on its reordered steer", () => {
    const baseAt = 1_795_600_000_000;
    const reloadAt = 1_798_554_033_000;
    const prompts: AcpReplayPromptIdentity[] = [];
    const outcomes = new Map<string, AcpReplayTurnOutcome>();
    for (let index = 0; index <= 16; index += 1) {
      const turnId = `turn-${index}`;
      const promptAt = baseAt + index * 10_000;
      prompts.push({
        turnId,
        receivedAt: promptAt,
        textDigest: acpReplayPromptTextDigest(`Prompt ${index}`),
      });
      if (index === 16) {
        prompts.push({
          turnId,
          steerMessageId: `user:${turnId}:steer:1`,
          receivedAt: promptAt + 2_000,
          textDigest: acpReplayPromptTextDigest("Steer 16"),
        });
      }
      outcomes.set(turnId, { status: "completed", completedAt: promptAt + 5_000 });
    }
    const normalizer = new AcpSessionReplayNormalizer({ antigravity: true });
    normalizer.beginProviderPromptReplay(prompts, true, outcomes);
    let clock = reloadAt;
    const emit = (sessionUpdate: string, text: string) => normalizer.apply({
      sessionId: "distant-reordered-steer",
      receivedAt: clock++,
      update: { sessionUpdate, content: { type: "text", text } },
    });

    // Turn 0 matches, turns 1..14 are omitted (> local skip window), turn 15
    // sets pendingResyncDigest, and turn 16 replays its steer (index 17) ahead
    // of its root prompt (index 16).
    emit("user_message_chunk", "Prompt 0");
    emit("agent_message_chunk", "Reply 0");
    emit("user_message_chunk", "Prompt 15");
    emit("agent_message_chunk", "Reply 15");
    emit("user_message_chunk", "Steer 16");
    emit("user_message_chunk", "Prompt 16");
    emit("agent_message_chunk", "Reply 16");
    normalizer.endProviderPromptReplay(undefined);

    const replay = normalizer.replay();
    const user16 = replay.messages.find((m) => m.id === "user:turn-16");
    const steer16 = replay.messages.find((m) => m.id === "user:turn-16:steer:1");
    const reply16 = replay.entries.find((e) => e.type === "message" && e.text === "Reply 16");
    expect(steer16).toBeDefined();
    expect(user16).toMatchObject({ id: "user:turn-16", createdAt: baseAt + 16 * 10_000 });
    expect(reply16).toMatchObject({
      createdAt: baseAt + 16 * 10_000,
      turn: { id: "turn-16" },
    });
    for (const message of replay.messages) {
      expect(message.createdAt).toBeLessThan(reloadAt);
    }
  });
});
