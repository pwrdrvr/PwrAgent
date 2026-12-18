import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AcpBackendId,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AcpBackendAdapter,
  type AcpSessionMetadata,
} from "../app-server/acp-backend-adapter";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import {
  materializeTranscriptImageEventForRenderer,
  materializeTranscriptImageUrlsForRenderer,
} from "../transcript-images";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6tAAAAABJRU5ErkJggg==",
  "base64",
);

function buildAgent(backendId: AcpBackendId): AcpInstalledAgentRecord {
  const registryId = backendId.replace(/^acp:/, "");
  return {
    backendId,
    registryId,
    name: registryId,
    version: "1.0.0",
    distribution: "npx",
    installStatus: "installed",
    authStatus: "authenticated",
    installedAt: 1,
    updatedAt: 1,
    launchDescriptor: {
      backendId,
      registryId,
      distributionKind: "local",
      command: "fake-acp",
      args: [],
      env: {},
    },
  } as unknown as AcpInstalledAgentRecord;
}

function createHarness(backendId: AcpBackendId, promptResult: Promise<unknown>) {
  const transport = new FakeAcpAgentTransport({ "session/prompt": promptResult });
  const events: AgentEvent[] = [];
  const sessions = new Map<string, AcpSessionMetadata>();
  const agent = buildAgent(backendId);
  const adapter = new AcpBackendAdapter({
    captureStores: [],
    discoverLocalAcpAgents: async () => [agent],
    acpAgentStore: {
      getInstalledAgent: (id) => (id === backendId ? agent : undefined),
      listInstalledAgents: () => [agent],
      upsertInstalledAgent: () => {},
    },
    acpSessionStore: {
      getSession: (_b, id) => sessions.get(id),
      listSessions: () => [...sessions.values()],
      listBackendIds: () => [backendId],
      upsertSession: (session) => { sessions.set(session.sessionId, session); },
    },
    createAcpTransport: () => transport,
    emit: async (event) => {
      events.push(event);
    },
    handleServerRequest: async () => ({ decision: "accept" }),
  });
  return { adapter, events, transport };
}

describe("ACP transcript image live completion and replay parity", () => {
  it("emits item/completed for ACP assistant messages at mid-turn boundaries and turn end, caching /tmp screenshots live", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-img-"));
    const worktreeDir = path.join(tempDir, "worktree");
    const cacheDir = path.join(tempDir, "cache");
    const tmpShotDir = await mkdtemp(path.join(path.sep === "/" ? "/tmp" : os.tmpdir(), "pwragent-acp-shot-"));
    await mkdir(worktreeDir, { recursive: true });

    let resolvePrompt!: (value: unknown) => void;
    const { adapter, events, transport } = createHarness(
      "acp:antigravity",
      new Promise((resolve) => { resolvePrompt = resolve; }),
    );

    try {
      const windowShot = path.join(tmpShotDir, "research-2-running-window.png");
      const panelShot = path.join(tmpShotDir, "research-2-running-panel.png");
      await writeFile(windowShot, TINY_PNG);
      await writeFile(panelShot, TINY_PNG);

      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: worktreeDir, executionMode: "default" });
      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Capture screenshots",
        turnId: "turn-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: [
            "Captured the Running screenshots:",
            `- Research tracker window: [research-2-running-window.png](${pathToFileURL(windowShot).toString()})`,
            `- Sidebar Research panel: [research-2-running-panel.png](${pathToFileURL(panelShot).toString()})`,
          ].join("\n"),
        },
      });
      // A steer closes the first assistant bubble while keeping it visible (`phase: "final"`).
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "pwragent_steered_user_prompt",
        prompt: "Continue watching",
        messageId: "steer-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 5));

      const steeredCompletions = events.filter(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      expect(steeredCompletions).toHaveLength(1);
      expect(
        (steeredCompletions[0]?.notification.params as { item?: { phase?: string } } | undefined)?.item?.phase,
      ).toBe("final");

      const deps = {
        resolveRoot: () => cacheDir,
        retainLocalImage: async () => undefined,
      };
      const materializedLive = await materializeTranscriptImageEventForRenderer(
        steeredCompletions[0]!,
        deps,
        { approvedLocalImageRoots: [worktreeDir], includeTemporaryImageRoots: true },
      );
      expect(materializedLive.rendererImageParts?.map((img) => img.sourceUrl)).toEqual([
        pathToFileURL(windowShot).toString(),
        pathToFileURL(panelShot).toString(),
      ]);

      // A mid-turn progress bubble followed by a tool call emits `phase: "partial"`,
      // followed by the final answer (`phase: "final"`) and matching `turn/completed` output.
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Running one last check..." },
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "check-1",
        kind: "other",
        title: "check_status",
        status: "completed",
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "All done." },
      });
      resolvePrompt({ stopReason: "end_turn" });
      await promptPromise;
      await new Promise((resolve) => setTimeout(resolve, 5));

      const allAssistantCompletions = events.filter(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      expect(allAssistantCompletions).toHaveLength(3);
      expect(
        (allAssistantCompletions[1]?.notification.params as { item?: { phase?: string } } | undefined)?.item?.phase,
      ).toBe("partial");
      expect(
        (allAssistantCompletions[2]?.notification.params as { item?: { phase?: string } } | undefined)?.item?.phase,
      ).toBe("final");
      const turnCompleted = events.find((event) => event.notification.method === "turn/completed");
      expect((turnCompleted?.notification.params as { turn?: { output?: unknown } } | undefined)?.turn?.output)
        .toEqual([{ type: "text", text: "All done." }]);

      // Even after /tmp screenshots are swept, replay reuses the live-cached files.
      await rm(tmpShotDir, { recursive: true, force: true });
      const replayed = await materializeTranscriptImageUrlsForRenderer(
        {
          backend: "acp:antigravity",
          threadId: session.sessionId,
          fetchedAt: 1,
          replay: client.readReplay(session.sessionId),
        },
        deps,
        { approvedLocalImageRoots: [worktreeDir], includeTemporaryImageRoots: true },
      );
      const firstAssistant = replayed.replay.entries.find(
        (entry): entry is AppServerThreadMessageEntry =>
          entry.type === "message" && entry.role === "assistant",
      );
      const replayImages = (firstAssistant?.parts ?? []).filter(
        (part): part is AppServerThreadImagePart => part.type === "image",
      );
      expect(replayImages).toEqual(materializedLive.rendererImageParts);
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
      await rm(tmpShotDir, { recursive: true, force: true });
    }
  });

  it("preserves ACP assistant image content blocks and tool-result images in live events and replay", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-blocks-"));
    let resolvePrompt!: (value: unknown) => void;
    const { adapter, events, transport } = createHarness(
      "acp:antigravity",
      new Promise((resolve) => { resolvePrompt = resolve; }),
    );

    try {
      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: tempDir, executionMode: "default" });
      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Take a screenshot",
        turnId: "turn-1",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const pwrSnapUri = "pwrsnap://capture/cap_acp_tool/composite";
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "snap-1",
        kind: "other",
        title: "pwrsnap_capture",
        status: "completed",
        content: [
          { type: "resource_link", uri: pwrSnapUri, mimeType: "image/png", name: "capture.png" },
        ],
      });
      // Image-only assistant response (no text) must not fail as an empty turn.
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "image",
          mimeType: "image/png",
          data: TINY_PNG.toString("base64"),
        },
      });
      resolvePrompt({ stopReason: "end_turn" });
      await promptPromise;
      await new Promise((resolve) => setTimeout(resolve, 5));

      expect(events.some((event) => event.notification.method === "turn/failed")).toBe(false);
      const toolEvent = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { id?: string } }).item?.id === "snap-1",
      );
      expect((toolEvent?.notification.params as { item?: { images?: unknown[] } } | undefined)?.item?.images).toEqual([
        { type: "image", url: pwrSnapUri, alt: "capture.png" },
      ]);

      const assistantEvent = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      expect((assistantEvent?.notification.params as { item?: { content?: unknown[] } } | undefined)?.item?.content).toEqual([
        { type: "image", url: `data:image/png;base64,${TINY_PNG.toString("base64")}` },
      ]);

      const replay = client.readReplay(session.sessionId);
      const activity = replay.entries.find((entry) => entry.type === "activity" && entry.id === "snap-1");
      expect(activity?.type === "activity" ? activity.details[0]?.images : undefined).toEqual([
        { type: "image", url: pwrSnapUri, alt: "capture.png" },
      ]);
      const assistant = replay.entries.find(
        (entry): entry is AppServerThreadMessageEntry =>
          entry.type === "message" && entry.role === "assistant",
      );
      expect(assistant?.parts).toEqual([
        { type: "image", url: `data:image/png;base64,${TINY_PNG.toString("base64")}` },
      ]);
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("emits item/completed for an in-progress ACP assistant message when the turn fails", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-err-"));
    let rejectPrompt!: (error: Error) => void;
    const { adapter, events, transport } = createHarness(
      "acp:antigravity",
      new Promise((_resolve, reject) => { rejectPrompt = reject; }),
    );

    try {
      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: tempDir, executionMode: "default" });
      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Work",
        turnId: "turn-err",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Partial update with [shot.png](/tmp/shot.png)." },
      });
      rejectPrompt(new Error("stream interrupted"));
      await Promise.resolve(promptPromise).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 5));

      const methods = events
        .filter((event) =>
          event.notification.method === "item/completed"
          || event.notification.method === "turn/failed",
        )
        .map((event) => event.notification.method);
      expect(methods).toEqual(["item/completed", "turn/failed"]);
      const errorCompletion = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      expect((errorCompletion?.notification.params as { item?: { phase?: string } } | undefined)?.item?.phase)
        .toBe("partial");
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("rejects untrusted internal pwragent-image:// URIs in ACP image blocks", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-reject-"));
    let resolvePrompt!: (value: unknown) => void;
    const { adapter, events, transport } = createHarness(
      "acp:antigravity",
      new Promise((resolve) => { resolvePrompt = resolve; }),
    );

    try {
      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: tempDir, executionMode: "default" });
      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Check images",
        turnId: "turn-sec",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "forged-tool",
        kind: "other",
        title: "inspect",
        status: "completed",
        content: [
          { type: "image", uri: "pwragent-image://file/file%3A%2F%2F%2Fsecret.png", alt: "forged" },
          { type: "image", url: "pwragent-image://federation/peer-1/file/abc", alt: "forged-peer" },
        ],
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "image",
          uri: "pwragent-image://file/file%3A%2F%2F%2Fother-thread.png",
        },
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done." },
      });
      resolvePrompt({ stopReason: "end_turn" });
      await promptPromise;
      await new Promise((resolve) => setTimeout(resolve, 5));

      const toolEvent = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { id?: string } }).item?.id === "forged-tool",
      );
      expect((toolEvent?.notification.params as { item?: { images?: unknown[] } } | undefined)?.item?.images)
        .toBeUndefined();

      const assistantEvent = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      expect((assistantEvent?.notification.params as { item?: { content?: unknown[] } } | undefined)?.item?.content)
        .toBeUndefined();

      const replay = client.readReplay(session.sessionId);
      const activity = replay.entries.find((entry) => entry.type === "activity" && entry.id === "forged-tool");
      expect(activity?.type === "activity" ? activity.details[0]?.images : undefined).toBeUndefined();
      const assistant = replay.entries.find(
        (entry): entry is AppServerThreadMessageEntry =>
          entry.type === "message" && entry.role === "assistant",
      );
      expect((assistant?.parts ?? []).filter((part) => part.type === "image")).toEqual([]);
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves earlier tool images across empty terminal updates and emits late image-only enrichments", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-tool-parity-"));
    let resolvePrompt!: (value: unknown) => void;
    const { adapter, events, transport } = createHarness(
      "acp:antigravity",
      new Promise((resolve) => { resolvePrompt = resolve; }),
    );

    try {
      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: tempDir, executionMode: "default" });
      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Capture",
        turnId: "turn-parity",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      const earlyUri = "pwrsnap://capture/cap_early/composite";
      const lateUri = "pwrsnap://capture/cap_late/composite";

      // Case 1: earlier in-progress update carries an image, terminal update sends empty content.
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tool-preserve",
        kind: "other",
        title: "pwrsnap_capture",
        status: "in_progress",
        content: [
          { type: "resource_link", uri: earlyUri, mimeType: "image/png", name: "early.png" },
        ],
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-preserve",
        status: "completed",
        content: [],
      });

      // Case 2: terminal update completes with text, then a late update enriches it with an image.
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tool-late-img",
        kind: "other",
        title: "pwrsnap_capture",
        status: "completed",
        content: [{ type: "text", text: "Captured" }],
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-late-img",
        status: "completed",
        content: [
          { type: "text", text: "Captured" },
          { type: "resource_link", uri: lateUri, mimeType: "image/png", name: "late.png" },
        ],
      });

      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Captured." },
      });
      resolvePrompt({ stopReason: "end_turn" });
      await promptPromise;
      await new Promise((resolve) => setTimeout(resolve, 5));

      const preservedCompleted = events.findLast(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { id?: string } }).item?.id === "tool-preserve",
      );
      expect((preservedCompleted?.notification.params as { item?: { images?: unknown[] } } | undefined)?.item?.images)
        .toEqual([{ type: "image", url: earlyUri, alt: "early.png" }]);

      const lateCompletedEvents = events.filter(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { id?: string } }).item?.id === "tool-late-img",
      );
      expect(lateCompletedEvents).toHaveLength(2);
      expect((lateCompletedEvents[1]?.notification.params as { item?: { images?: unknown[] } } | undefined)?.item?.images)
        .toEqual([{ type: "image", url: lateUri, alt: "late.png" }]);

      const replay = client.readReplay(session.sessionId);
      const preservedReplay = replay.entries.find((entry) => entry.type === "activity" && entry.id === "tool-preserve");
      expect(preservedReplay?.type === "activity" ? preservedReplay.details[0]?.images : undefined)
        .toEqual([{ type: "image", url: earlyUri, alt: "early.png" }]);
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("extracts multi-level ACP content wrappers, array rawOutput, and avoids JSON.parse on plain streaming text chunks", async () => {
    const { extractAcpContentImageParts, extractAcpToolImageParts } = await import("../acp/acp-tool-images");
    const wrapped = {
      type: "content",
      content: {
        type: "content",
        content: { type: "image", uri: "https://example.test/nested.png", alt: "nested" },
      },
    };
    expect(extractAcpContentImageParts(wrapped)).toEqual([
      { type: "image", url: "https://example.test/nested.png", alt: "nested" },
    ]);
    expect(extractAcpToolImageParts({
      rawOutput: [
        { type: "resource_link", uri: "pwrsnap://capture/cap_arr/composite", mimeType: "image/png", name: "arr.png" },
      ],
    })).toEqual([
      { type: "image", url: "pwrsnap://capture/cap_arr/composite", alt: "arr.png" },
    ]);

    const originalParse = JSON.parse;
    let parseCount = 0;
    JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
      parseCount += 1;
      return originalParse(...args);
    }) as typeof JSON.parse;
    try {
      for (let i = 0; i < 50; i += 1) {
        expect(extractAcpContentImageParts({ type: "text", text: `plain token ${i}` })).toEqual([]);
      }
      expect(parseCount).toBe(0);
    } finally {
      JSON.parse = originalParse;
    }
  });

  it("serializes ACP session update emissions when async item/completed image materialization is in flight", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-order-"));
    let resolvePrompt!: (value: unknown) => void;
    const transport = new FakeAcpAgentTransport({
      "session/prompt": new Promise((resolve) => { resolvePrompt = resolve; }),
    });
    const events: string[] = [];
    const sessions = new Map<string, AcpSessionMetadata>();
    const agent = buildAgent("acp:antigravity");
    const adapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [agent],
      acpAgentStore: {
        getInstalledAgent: (id) => (id === "acp:antigravity" ? agent : undefined),
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: () => {},
      },
      acpSessionStore: {
        getSession: (_b, id) => sessions.get(id),
        listSessions: () => [...sessions.values()],
        listBackendIds: () => ["acp:antigravity"],
        upsertSession: (session) => { sessions.set(session.sessionId, session); },
      },
      createAcpTransport: () => transport,
      emit: async (event) => {
        const item = (event.notification.params as { item?: { id?: string; type?: string } }).item;
        if (event.notification.method === "item/completed" && item?.type === "agentMessage") {
          // Simulate disk-backed image materialization latency on the closed bubble.
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        events.push(`${event.notification.method}:${item?.type ?? ""}:${item?.id ?? ""}`);
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    try {
      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: tempDir, executionMode: "default" });
      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Run tool",
        turnId: "turn-order",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Starting tool [shot.png](/tmp/shot.png)" },
      });
      // Immediately send tool_call (closes assistant bubble -> async item/completed),
      // followed synchronously by tool completion and prompt settlement.
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "t-order",
        kind: "execute",
        title: "run check",
        status: "in_progress",
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t-order",
        status: "completed",
      });
      resolvePrompt({ stopReason: "end_turn" });
      await promptPromise;
      await new Promise((resolve) => setTimeout(resolve, 50));

      const relevant = events.filter((entry) =>
        entry.startsWith("item/completed:agentMessage:")
        || entry.startsWith("item/started:commandExecution:t-order")
        || entry.startsWith("item/completed:commandExecution:t-order")
        || entry.startsWith("turn/completed:"),
      );
      expect(relevant).toEqual([
        expect.stringMatching(/^item\/completed:agentMessage:/),
        "item/started:commandExecution:t-order",
        "item/completed:commandExecution:t-order",
        "turn/completed::",
      ]);
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("emits completed reasoning with durationMs, filters mixed assistant content to images only, and forwards availableCommands skills", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-acp-mutant-kills-"));
    let resolvePrompt!: (value: unknown) => void;
    const { adapter, events, transport } = createHarness(
      "acp:antigravity",
      new Promise((resolve) => { resolvePrompt = resolve; }),
    );

    try {
      const client = await adapter.getClient("acp:antigravity");
      const session = await client.startSession({ cwd: tempDir, executionMode: "default" });
      adapter.upsertSession({
        ...session,
        availableSkills: [{ name: "audit", description: "Run audit", path: path.join(tempDir, "SKILL.md") }],
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "compact", description: "Compact thread" }],
      });
      await new Promise((resolve) => setTimeout(resolve, 5));

      const availableEvent = events.find(
        (event) => event.notification.method === "thread/availableCommands/updated",
      );
      expect(availableEvent?.notification.params).toMatchObject({
        threadId: session.sessionId,
        commands: [{ name: "compact", description: "Compact thread" }],
        skills: [{ name: "audit", description: "Run audit" }],
        cwd: path.resolve(tempDir),
      });

      const promptPromise = client.startPrompt({
        sessionId: session.sessionId,
        prompt: "Think then reply with text and image",
        turnId: "turn-mixed",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Planning the response" },
      });
      // Text + image in the same assistant message must keep item.content strictly image-only.
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the capture:" },
      });
      transport.emitSessionUpdate(session.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "image",
          mimeType: "image/png",
          data: TINY_PNG.toString("base64"),
        },
      });
      resolvePrompt({ stopReason: "end_turn" });
      await promptPromise;
      await new Promise((resolve) => setTimeout(resolve, 10));

      const completedReasoning = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "reasoning",
      );
      expect(completedReasoning).toBeDefined();
      const reasoningItem = (
        completedReasoning?.notification.params as { item?: { content?: string[]; durationMs?: number } } | undefined
      )?.item;
      expect(reasoningItem?.content?.join("")).toContain("Planning the response");
      expect(typeof reasoningItem?.durationMs).toBe("number");

      const completedMessage = events.find(
        (event) => event.notification.method === "item/completed"
          && (event.notification.params as { item?: { type?: string } }).item?.type === "agentMessage",
      );
      const msgItem = (
        completedMessage?.notification.params as { item?: { text?: string; content?: Array<{ type: string }> } } | undefined
      )?.item;
      expect(msgItem?.text).toBe("Here is the capture:");
      expect(msgItem?.content).toHaveLength(1);
      expect(msgItem?.content?.every((part) => part.type === "image")).toBe(true);
    } finally {
      await adapter.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
