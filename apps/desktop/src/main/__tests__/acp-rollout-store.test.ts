import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as acpKit from "@pwrdrvr/agent-acp";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import { AcpSessionReplayNormalizer, loadAcpReplayKit } from "../acp/acp-session-normalizer";
import { mergeAcpSyntheticHistory } from "../acp/acp-workspace-history";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";

vi.mock(import("@pwrdrvr/agent-acp"), async (importOriginal) => {
  const kit = await importOriginal();
  return { ...kit, toolCallFromUpdate: vi.fn(kit.toolCallFromUpdate) };
});

describe("AcpRolloutStore", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-rollout-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("drops old passive normalizers under pressure and rebuilds on a workspace change", async () => {
    const store = new AcpRolloutStore(tempDir);
    const signal = new AbortController().signal;
    const read = async (sessionId: string, cwd = "/work") => {
      const source = await store.passiveSource({ sessionId, backendId: "acp:kimi", cwd }, signal);
      expect(source?.replay().messages[0]?.text).toBe(sessionId);
    };
    const apply = vi.spyOn(AcpSessionReplayNormalizer.prototype, "apply");
    try {
      for (const sessionId of ["a", "b", "c", "d", "e"]) {
        store.appendUpdate({ backendId: "acp:kimi", sessionId, receivedAt: 1,
          update: { kind: "pwragent_user_prompt", prompt: sessionId, turnId: "turn" } });
        await read(sessionId);
      }
      for (const sessionId of ["b", "c", "d", "e"]) await read(sessionId);
      expect(apply).toHaveBeenCalledTimes(5);
      await read("a");
      await read("a", "/different");
      expect(apply).toHaveBeenCalledTimes(7);
    } finally {
      apply.mockRestore();
    }
  });

  it("shares overlapping archive reads and reloads same-size replacements from another store", async () => {
    const store = new AcpRolloutStore(tempDir);
    const writer = new AcpRolloutStore(tempDir);
    const params = { backendId: "acp:antigravity" as const, sessionId: "archive", archivedAt: 1000 };
    const original = { ...store.readReplay(params), lastUserMessage: "one" };
    const replacement = { ...original, lastUserMessage: "two" };
    await writer.writeArchiveReplay({ ...params, replay: original });

    const readFile = vi.spyOn(fs.promises, "readFile");
    try {
      expect(await Promise.all([store.readArchiveReplay(params), store.readArchiveReplay(params)]))
        .toEqual([original, original]);
      expect(readFile).toHaveBeenCalledTimes(1);
      await writer.writeArchiveReplay({ ...params, replay: replacement });
      expect(await store.readArchiveReplay(params)).toEqual(replacement);
      expect(readFile).toHaveBeenCalledTimes(2);
      await writer.deleteArchiveReplay(params);
      expect(await store.readArchiveReplay(params)).toBeUndefined();
      expect(readFile).toHaveBeenCalledTimes(2);
      await writer.writeArchiveReplay({ ...params, replay: original });
      expect(await store.readArchiveReplay(params)).toEqual(original);
      expect(readFile).toHaveBeenCalledTimes(3);
    } finally {
      readFile.mockRestore();
    }
  });

  it("permanently removes only the selected PwrAgent transcript, including buffered updates", () => {
    const store = new AcpRolloutStore(tempDir);
    for (const sessionId of ["expired", "retained"]) {
      store.appendUpdate({ backendId: "acp:kimi", sessionId, receivedAt: 1000,
        update: { kind: "pwragent_user_prompt", prompt: sessionId, turnId: "turn" } });
    }
    store.deleteSession("acp:kimi", "expired");
    store.deleteSession("acp:kimi", "expired");
    store.flushAll();
    expect(fs.existsSync(path.join(tempDir, "acp_kimi", "expired"))).toBe(false);
    expect(store.readReplay({ backendId: "acp:kimi", sessionId: "retained" }).messages[0]?.text).toBe("retained");
  });

  it("restores Kimi ACP transcript history from append-only JSONL", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:kimi" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "hello",
        turnId: "turn-1",
      },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: {
        session_update: "agent_message_chunk",
        content: { type: "text", text: "Hi" },
      },
    });

    const replay = store.readReplay({ backendId, sessionId: "session-1" });

    expect(replay.messages).toEqual([
      expect.objectContaining({ role: "user", text: "hello" }),
      expect.objectContaining({ role: "assistant", text: "Hi" }),
    ]);
  });

  it("replays kit plans and command headings without losing persisted host events", async () => {
    const params = { backendId: "acp:gemini" as const, sessionId: "phase-b-fixture" };
    const store = new AcpRolloutStore(tempDir);
    const command = String.raw`bash -c 'printf %s '"\"a b\""`;
    const plan = {
      sessionUpdate: "plan",
      planId: "fixture-plan",
      explanation: "Verify the sample",
      markdown: "- [x] Print the sample",
      steps: [{ content: "Print the sample", status: "completed" }],
    };
    const updates = [
      { kind: "pwragent_user_prompt", turnId: "fixture-turn", prompt: "Check the sample" },
      plan,
      { sessionUpdate: "tool_call", toolCallId: "fixture-tool", kind: "execute", title: "Bash", command },
      { sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: "completed", output: "a b", exitCode: 0 },
      {
        kind: "pwragent_steered_user_prompt",
        turnId: "fixture-turn",
        messageId: "fixture-steer",
        prompt: "Also check the fixture",
      },
      { kind: "pwragent_turn_failed", turnId: "fixture-turn", error: "Sample failure" },
    ];
    updates.forEach((update, index) => {
      store.appendUpdate({ ...params, receivedAt: 1_000 + index, update });
    });
    store.flushAll();

    const applyKit = vi.spyOn(acpKit.AcpSessionNormalizer.prototype, "apply");
    const normalizeKitTool = vi.mocked(acpKit.toolCallFromUpdate);
    normalizeKitTool.mockClear();
    try {
      const reopened = new AcpRolloutStore(tempDir);
      const records = reopened.readUpdates(params);
      const replay = reopened.readReplay({ ...params, replayKit: await loadAcpReplayKit() });
      expect(applyKit).toHaveBeenCalledWith(plan, {
        threadId: params.sessionId,
        turnId: "fixture-turn",
      });
      expect(normalizeKitTool).toHaveBeenCalledWith({
        kind: "execute",
        title: "Bash",
        command,
      }, "tool_call", params.sessionId);
      expect(reopened.readUpdates(params)).toEqual(records);
      expect(replay.messages).toMatchObject([
        { id: "user:fixture-turn", role: "user", text: "Check the sample", createdAt: 1_000 },
        { id: "fixture-steer", role: "user", text: "Also check the fixture", createdAt: 1_004 },
      ]);
      expect(replay.entries).toMatchObject([
        { type: "message", id: "user:fixture-turn" },
        {
          type: "plan",
          id: "fixture-plan",
          explanation: "Verify the sample",
          markdown: "- [x] Print the sample",
          steps: [{ step: "Print the sample", status: "completed" }],
          createdAt: 1_001,
          turn: { id: "fixture-turn", status: "failed" },
        },
        {
          type: "activity",
          id: "fixture-tool",
          summary: 'printf %s "a b"',
          status: "completed",
          createdAt: 1_002,
          details: [{
            id: "fixture-tool:detail",
            label: 'printf %s "a b"',
            command: { rawCommand: command, displayCommand: command, output: "a b", exitCode: 0 },
          }],
        },
        { type: "message", id: "fixture-steer" },
        {
          type: "activity",
          id: "turn-failed:fixture-turn",
          status: "failed",
          createdAt: 1_005,
          details: [{ label: "Sample failure" }],
        },
      ]);
      expect(replay.threadStatus).toBe("idle");
    } finally {
      applyKit.mockRestore();
    }
  });

  it("names a restored edit's diff relative to the session's workspace", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;
    const cwd = "/Users/someone/.pwragent/worktrees/x/repo";
    const edited = `${cwd}/docs/a.md`;
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        kind: "edit",
        status: "completed",
        locations: [{ path: edited }],
        content: [{ type: "diff", path: edited, oldText: null, newText: "a\n" }],
      },
    });

    const header = (sessionCwd?: string) => {
      const replay = store.readReplay({ backendId, sessionId: "session-1", cwd: sessionCwd });
      const activity = replay.entries.find((entry) => entry.type === "activity");
      const detail = activity?.type === "activity" ? activity.details[0] : undefined;
      expect(detail?.path).toBe(edited);
      return detail?.fileDiff?.diff.split("\n")[0];
    };
    expect(header(cwd)).toBe("diff --git a/docs/a.md b/docs/a.md");
    expect(header()).toBe(`diff --git a${edited} b${edited}`);
  });

  it("stores ACP rollouts under readable backend directory names", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "hello",
        turnId: "turn-1",
      },
    });

    expect(
      fs.existsSync(path.join(tempDir, "acp_grok", "session-1", "rollout.jsonl")),
    ).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "acp_3Agrok"))).toBe(false);
  });

  it("recovers legacy encoded backend rollout history before writing", () => {
    const backendId = "acp:grok" as AcpBackendId;
    const legacyRolloutPath = path.join(
      tempDir,
      "acp_3Agrok",
      "session-1",
      "rollout.jsonl",
    );
    fs.mkdirSync(path.dirname(legacyRolloutPath), { recursive: true });
    fs.writeFileSync(
      legacyRolloutPath,
      `${JSON.stringify({
        type: "update",
        receivedAt: 1000,
        update: {
          kind: "pwragent_user_prompt",
          prompt: "from the old path",
          turnId: "turn-1",
        },
      })}\n`,
      "utf8",
    );

    const store = new AcpRolloutStore(tempDir);
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: {
        session_update: "agent_message_chunk",
        content: { type: "text", text: "from the new path" },
      },
    });
    const replay = store.readReplay({ backendId, sessionId: "session-1" });

    expect(fs.existsSync(path.join(tempDir, "acp_3Agrok"))).toBe(false);
    expect(
      fs.existsSync(path.join(tempDir, "acp_grok", "session-1", "rollout.jsonl")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tempDir, ".backend-path-layout-v2")),
    ).toBe(false);
    expect(replay.messages.map((message) => message.text)).toEqual([
      "from the old path",
      "from the new path",
    ]);
  });

  it("keeps colliding legacy backend names disjoint after migration", () => {
    const sessionId = "shared-session";
    const writeLegacyRollout = (
      backendDirectory: string,
      prompt: string,
    ): void => {
      const rolloutPath = path.join(
        tempDir,
        backendDirectory,
        sessionId,
        "rollout.jsonl",
      );
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
      fs.writeFileSync(
        rolloutPath,
        `${JSON.stringify({
          type: "update",
          receivedAt: 1000,
          update: {
            kind: "pwragent_user_prompt",
            prompt,
            turnId: "turn-1",
          },
        })}\n`,
        "utf8",
      );
    };
    writeLegacyRollout("acp_3Agrok", "grok history");
    writeLegacyRollout("acp_3A3Agrok", "3Agrok history");

    const store = new AcpRolloutStore(tempDir);

    expect(
      store
        .readReplay({
          backendId: "acp:grok" as AcpBackendId,
          sessionId,
        })
        .messages.map((message) => message.text),
    ).toEqual(["grok history"]);
    expect(
      store
        .readReplay({
          backendId: "acp:3Agrok" as AcpBackendId,
          sessionId,
        })
        .messages.map((message) => message.text),
    ).toEqual(["3Agrok history"]);
    expect(fs.existsSync(path.join(tempDir, "acp_grok"))).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "acp_3Agrok"))).toBe(false);
    expect(
      fs.existsSync(path.join(tempDir, "acp_3Agrok__current")),
    ).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "acp_3A3Agrok"))).toBe(false);
  });

  it("does not claim a legacy backend directory for a colliding current backend", () => {
    const sessionId = "shared-session";
    const legacyRolloutPath = path.join(
      tempDir,
      "acp_3Agrok",
      sessionId,
      "rollout.jsonl",
    );
    fs.mkdirSync(path.dirname(legacyRolloutPath), { recursive: true });
    fs.writeFileSync(
      legacyRolloutPath,
      `${JSON.stringify({
        type: "update",
        receivedAt: 1000,
        update: {
          kind: "pwragent_user_prompt",
          prompt: "grok history",
          turnId: "turn-1",
        },
      })}\n`,
      "utf8",
    );

    const store = new AcpRolloutStore(tempDir);
    const collidingBackendId = "acp:3Agrok" as AcpBackendId;

    expect(
      store.readReplay({
        backendId: collidingBackendId,
        sessionId,
      }).messages,
    ).toEqual([]);

    store.appendUpdate({
      backendId: collidingBackendId,
      sessionId,
      receivedAt: 1001,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "3Agrok history",
        turnId: "turn-1",
      },
    });

    expect(fs.existsSync(legacyRolloutPath)).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tempDir,
          "acp_3Agrok__current",
          sessionId,
          "rollout.jsonl",
        ),
      ),
    ).toBe(true);
    expect(
      store
        .readReplay({
          backendId: "acp:grok" as AcpBackendId,
          sessionId,
        })
        .messages.map((message) => message.text),
    ).toEqual(["grok history"]);
    expect(
      store
        .readReplay({ backendId: collidingBackendId, sessionId })
        .messages.map((message) => message.text),
    ).toEqual(["3Agrok history"]);
  });

  it("does not remigrate new backend directories on later startups", () => {
    const backendId = "acp:3Agrok" as AcpBackendId;
    const firstStore = new AcpRolloutStore(tempDir);
    firstStore.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "belongs to 3Agrok",
        turnId: "turn-1",
      },
    });

    const secondStore = new AcpRolloutStore(tempDir);

    expect(
      secondStore
        .readReplay({ backendId, sessionId: "session-1" })
        .messages.map((message) => message.text),
    ).toEqual(["belongs to 3Agrok"]);
    expect(
      fs.existsSync(path.join(tempDir, "acp_3Agrok__current")),
    ).toBe(true);
    expect(fs.existsSync(path.join(tempDir, "acp_grok"))).toBe(false);
  });

  it("keeps a canonical session when an old build recreates its legacy duplicate", () => {
    const sessionId = "session-1";
    const writeRollout = (backendDirectory: string, prompt: string): void => {
      const rolloutPath = path.join(
        tempDir,
        backendDirectory,
        sessionId,
        "rollout.jsonl",
      );
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
      fs.writeFileSync(
        rolloutPath,
        `${JSON.stringify({
          type: "update",
          receivedAt: 1000,
          update: {
            kind: "pwragent_user_prompt",
            prompt,
            turnId: "turn-1",
          },
        })}\n`,
        "utf8",
      );
    };
    writeRollout("acp_grok", "canonical history");
    writeRollout("acp_3Agrok", "legacy duplicate");

    const store = new AcpRolloutStore(tempDir);

    expect(
      store
        .readReplay({
          backendId: "acp:grok" as AcpBackendId,
          sessionId,
        })
        .messages.map((message) => message.text),
    ).toEqual(["canonical history"]);
    expect(
      fs.existsSync(path.join(tempDir, "acp_3Agrok", sessionId)),
    ).toBe(true);
  });

  it("recovers a legacy session created after the old migration marker", () => {
    const sessionId = "recreated-by-old-build";
    const unrelatedCurrentRollout = path.join(
      tempDir,
      "acp_grok",
      "already-migrated",
      "rollout.jsonl",
    );
    const legacyRollout = path.join(
      tempDir,
      "acp_3Agrok",
      sessionId,
      "rollout.jsonl",
    );
    fs.mkdirSync(path.dirname(unrelatedCurrentRollout), { recursive: true });
    fs.writeFileSync(unrelatedCurrentRollout, "", "utf8");
    fs.mkdirSync(path.dirname(legacyRollout), { recursive: true });
    fs.writeFileSync(
      legacyRollout,
      `${JSON.stringify({
        type: "update",
        receivedAt: 1000,
        update: {
          kind: "pwragent_user_prompt",
          prompt: "written after migration",
          turnId: "turn-1",
        },
      })}\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(tempDir, ".backend-path-layout-v2"),
      "2\n",
      "utf8",
    );

    const store = new AcpRolloutStore(tempDir);

    expect(
      store
        .readReplay({
          backendId: "acp:grok" as AcpBackendId,
          sessionId,
        })
        .messages.map((message) => message.text),
    ).toEqual(["written after migration"]);
    expect(
      fs.existsSync(
        path.join(tempDir, "acp_grok", sessionId, "rollout.jsonl"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tempDir, "acp_3Agrok", sessionId)),
    ).toBe(false);
  });

  it("hides Qwen thought chunks when restoring rollout replay", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:qwen" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "I should report this to the user." },
      },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Yes, it builds." },
      },
    });

    const replay = store.readReplay({ backendId, sessionId: "session-1" });

    expect(replay.messages).toEqual([
      expect.objectContaining({ role: "assistant", text: "Yes, it builds." }),
    ]);
  });

  it("does not persist model change notifications", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "model_changed",
        model_id: "grok-4.5",
        reasoning_effort: "low",
      },
    });

    expect(store.readUpdates({ backendId, sessionId: "session-1" })).toEqual([]);
  });

  it.each(["flush", "dream"])("does not persist Grok memory %s notifications", (lifecycle) => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;

    for (const update of [
      ...(lifecycle === "dream" ? [{ sessionUpdate: "memory_dream_queued" }] : []),
      { sessionUpdate: `memory_${lifecycle}_started` },
      {
        sessionUpdate: `memory_${lifecycle}_completed`,
        result: "written",
        path: "/fixture/.grok/memory/project/sessions/log.md",
      },
    ]) {
      store.appendUpdate({
        backendId,
        sessionId: "session-1",
        receivedAt: 1000,
        update,
      });
    }

    expect(store.readUpdates({ backendId, sessionId: "session-1" })).toEqual([]);
  });

  it.each(["flush", "dream"])("omits memory %s notifications already stored by older versions", (lifecycle) => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;
    const rolloutPath = path.join(tempDir, "acp_grok", "session-1", "rollout.jsonl");
    const updates = [
      { sessionUpdate: "agent_message_chunk", content: "Done." },
      { sessionUpdate: "turn_completed" },
      ...(lifecycle === "dream" ? [{ sessionUpdate: "memory_dream_queued" }] : []),
      { sessionUpdate: `memory_${lifecycle}_started` },
      { sessionUpdate: `memory_${lifecycle}_completed`, result: "written" },
    ];
    const contents = updates.map((update, index) => JSON.stringify({
      type: "update",
      receivedAt: 1000 + index,
      update,
    })).join("\n") + "\n";
    fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
    fs.writeFileSync(rolloutPath, contents);

    const replay = store.readReplay({ backendId, sessionId: "session-1" });

    expect(replay.entries).toEqual([
      expect.objectContaining({ type: "message", role: "assistant", text: "Done." }),
    ]);
    expect(replay.threadStatus).toBe("idle");
    expect(fs.readFileSync(rolloutPath, "utf8")).toBe(contents);
  });

  it("replays stored Grok retry_state updates as one retry row", () => {
    // Retries stay in the rollout so a reloaded thread still shows that the
    // turn waited on the model. They must replay as one row, not one
    // "Unknown ACP session update" row per attempt.
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;
    const updates: Record<string, unknown>[] = [
      { kind: "pwragent_user_prompt", prompt: "Research MCP tasks", turnId: "turn-1" },
      ...[1, 2, 3].map((attempt) => ({
        sessionUpdate: "retry_state",
        type: "retrying",
        attempt,
        max_retries: 15,
        reason: "API error (status 500 Internal Server Error)",
        error_type: "api",
      })),
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found it." } },
      { sessionUpdate: "turn_completed", stopReason: "end_turn" },
    ];
    updates.forEach((update, index) => {
      store.appendUpdate({
        backendId,
        sessionId: "session-1",
        receivedAt: 1000 + index,
        update,
      });
    });

    const replay = store.readReplay({ backendId, sessionId: "session-1" });

    expect(replay.entries).toEqual([
      expect.objectContaining({ type: "message", role: "user" }),
      expect.objectContaining({
        type: "activity",
        summary: "Retried model request 3 times",
        status: "completed",
        tone: "warning",
      }),
      expect.objectContaining({ type: "message", role: "assistant", text: "Found it." }),
    ]);
  });

  it("does not persist Grok background task snapshots", () => {
    // Each snapshot repeats every background command in full, and the tool
    // calls that launched and read them are already in the rollout.
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "background_tasks",
        tasks: [{ task_id: "call-1-10", command: "du -sh ~/Library", status: "running" }],
      },
    });

    expect(store.readUpdates({ backendId, sessionId: "session-1" })).toEqual([]);
  });

  it("does not persist context usage updates", () => {
    // Kimi Code 2.x sends one after every turn. It is session state for the
    // context indicator, and replay discards it.
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:kimi" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "usage_update",
        used: 20209,
        size: 262144,
      },
    });

    expect(store.readUpdates({ backendId, sessionId: "session-1" })).toEqual([]);
  });

  it("keeps Grok thoughts in the rollout but omits them from replay", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:grok" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "So the key logic is:\n```" },
      },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Tracing the image support flags." },
      },
    });

    expect(store.readUpdates({ backendId, sessionId: "session-1" })).toEqual([
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "So the key logic is:\n```" },
        }),
      }),
      expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Tracing the image support flags." },
        }),
      }),
    ]);
    expect(
      store.readReplay({ backendId, sessionId: "session-1" }).messages,
    ).toEqual([
      expect.objectContaining({
        role: "assistant",
        text: "Tracing the image support flags.",
      }),
    ]);
  });

  it("coalesces unchanged tool updates before writing rollout records", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:kimi" as AcpBackendId;

    for (let index = 0; index < 5; index += 1) {
      store.appendUpdate({
        backendId,
        sessionId: "session-1",
        receivedAt: 1000 + index,
        update: {
          session_update: "tool_call_update",
          tool_call_id: "turn-1:tool-1",
          title: "pnpm build",
          status: "in_progress",
        },
      });
    }

    expect(store.readUpdates({ backendId, sessionId: "session-1" })).toHaveLength(1);
  });

  it("coalesces adjacent streaming text chunks before writing rollout records", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:kimi" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "hello",
        turnId: "turn-1",
      },
    });
    for (const text of ["Kim", "i says", " hi"]) {
      store.appendUpdate({
        backendId,
        sessionId: "session-1",
        receivedAt: 1001,
        update: {
          session_update: "agent_message_chunk",
          content: { type: "text", text },
        },
      });
    }
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1002,
      update: {
        kind: "turn_finished",
        turnId: "turn-1",
      },
    });

    const records = store.readUpdates({ backendId, sessionId: "session-1" });

    expect(records.map((record) => record.update)).toEqual([
      expect.objectContaining({ kind: "pwragent_user_prompt" }),
      expect.objectContaining({
        session_update: "agent_message_chunk",
        content: { type: "text", text: "Kimi says hi" },
      }),
      expect.objectContaining({ kind: "turn_finished" }),
    ]);
  });

  it("does not persist Gemini's <session_context> boilerplate (no reload pollution)", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:gemini" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: { kind: "pwragent_user_prompt", prompt: "What is this project?", turnId: "turn-1" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: { kind: "agent_message_chunk", content: { type: "text", text: "It is PwrAgent." } },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1002,
      update: { kind: "turn_finished", turnId: "turn-1" },
    });
    // Simulate a reload: session/load replays the environment block as a
    // user_message_chunk. Without the guard this would be appended on every
    // reload, permanently polluting the rollout.
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 2000,
      update: {
        kind: "user_message_chunk",
        text: "<session_context>\nThis is the Gemini CLI.\n…\n</session_context>",
      },
    });

    const updates = store.readUpdates({ backendId, sessionId: "session-1" });
    expect(
      updates.some(
        (record) =>
          (record.update.kind ?? record.update.session_update) ===
          "user_message_chunk",
      ),
    ).toBe(false);

    const replay = store.readReplay({ backendId, sessionId: "session-1" });
    expect(
      replay.messages.some((message) => message.text.includes("session_context")),
    ).toBe(false);
    expect(replay.messages).toEqual([
      expect.objectContaining({ role: "user", text: "What is this project?" }),
      expect.objectContaining({ role: "assistant", text: "It is PwrAgent." }),
    ]);
  });

  it("does not persist ACP <system-reminder> boilerplate (no reload pollution)", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:kimi" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: {
        kind: "pwragent_user_prompt",
        prompt: "Run npm view pwrdrvr",
        turnId: "turn-1",
      },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: {
        session_update: "agent_message_chunk",
        content: { type: "text", text: "pwrdrvr exists on npm." },
      },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 2000,
      update: {
        session_update: "user_message_chunk",
        content: {
          type: "text",
          text: "<system-reminder> Auto permission mode is no longer active. Tool approvals and permission checks are back to the current mode. </system-reminder>",
        },
      },
    });

    const updates = store.readUpdates({ backendId, sessionId: "session-1" });
    expect(
      updates.some(
        (record) =>
          (record.update.kind ?? record.update.session_update) ===
          "user_message_chunk",
      ),
    ).toBe(false);

    const replay = store.readReplay({ backendId, sessionId: "session-1" });
    expect(replay.messages.map((message) => message.text)).toEqual([
      "Run npm view pwrdrvr",
      "pwrdrvr exists on npm.",
    ]);
    expect(
      replay.messages.some((message) => message.text.includes("system-reminder")),
    ).toBe(false);
  });

  it("flushes buffered thought chunks before a long final reply exceeds the chunk threshold", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:antigravity" as AcpBackendId;
    const thought = "T".repeat(1_200);
    const finalPart1 = "A".repeat(2_200);
    const finalPart2 = "B".repeat(500);

    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1000,
      update: { kind: "pwragent_user_prompt", prompt: "hello", turnId: "turn-1" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1001,
      update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: thought } },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1002,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: finalPart1 } },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1003,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: finalPart2 } },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-1",
      receivedAt: 1004,
      update: { kind: "turn_finished", turnId: "turn-1" },
    });

    const replay = store.readReplay({ backendId, sessionId: "session-1" });
    expect(
      replay.entries.map((entry) =>
        entry.type === "message"
          ? { role: entry.role, phase: entry.phase, text: entry.text }
          : entry.type === "reasoning"
            ? { type: "reasoning", status: entry.status, content: entry.content }
            : entry.type,
      ),
    ).toEqual([
      { role: "user", phase: undefined, text: "hello" },
      { type: "reasoning", status: "completed", content: [thought] },
      { role: "assistant", phase: "final", text: `${finalPart1}${finalPart2}` },
    ]);
  });

  it("does not drop a repeated tool_call after an intervening tool_call_update within the same turn", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:antigravity" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-same-turn",
      receivedAt: 1000,
      update: { kind: "pwragent_user_prompt", prompt: "turn 1", turnId: "turn-1" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-same-turn",
      receivedAt: 1001,
      update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read a.ts", kind: "execute", status: "completed" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-same-turn",
      receivedAt: 1002,
      update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "in_progress" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-same-turn",
      receivedAt: 1003,
      update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read a.ts", kind: "execute", status: "completed" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-same-turn",
      receivedAt: 1004,
      update: { kind: "turn_finished", turnId: "turn-1" },
    });

    const replay = store.readReplay({ backendId, sessionId: "session-same-turn" });
    const activities = replay.entries.filter((entry) => entry.type === "activity");
    expect(activities).toHaveLength(1);
    expect(activities[0]?.status).toBe("completed");
  });

  it("does not drop a repeated tool_call across a turn boundary without an intervening tool_call_update", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:antigravity" as AcpBackendId;

    store.appendUpdate({
      backendId,
      sessionId: "session-cross-turn",
      receivedAt: 1000,
      update: { kind: "pwragent_user_prompt", prompt: "turn 1", turnId: "turn-1" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-cross-turn",
      receivedAt: 1001,
      update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read a.ts", kind: "execute", status: "completed" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-cross-turn",
      receivedAt: 1002,
      update: { kind: "turn_finished", turnId: "turn-1" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-cross-turn",
      receivedAt: 2000,
      update: { kind: "pwragent_user_prompt", prompt: "turn 2", turnId: "turn-2" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-cross-turn",
      receivedAt: 2001,
      update: { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Read a.ts", kind: "execute", status: "completed" },
    });
    store.appendUpdate({
      backendId,
      sessionId: "session-cross-turn",
      receivedAt: 2002,
      update: { kind: "turn_finished", turnId: "turn-2" },
    });

    const toolCallUpdates = store
      .readUpdates({ backendId, sessionId: "session-cross-turn" })
      .filter((record) => record.update.sessionUpdate === "tool_call");
    expect(toolCallUpdates).toHaveLength(2);
  });

  it("keeps untimed synthetic workspace entries after timed provider entries", () => {
    const merged = mergeAcpSyntheticHistory(
      {
        entries: [{ type: "message", id: "prov-0", role: "user", text: "hello", createdAt: 1 }],
        messages: [{ id: "prov-0", role: "user", text: "hello", createdAt: 1 }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      },
      {
        entries: [{ type: "message", id: "synth-0", role: "assistant", text: "note" }],
        messages: [{ id: "synth-0", role: "assistant", text: "note" }],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      },
    );

    expect(merged.entries.map((entry) => entry.id)).toEqual(["prov-0", "synth-0"]);
    expect(merged.messages.map((message) => message.id)).toEqual(["prov-0", "synth-0"]);
  });

  it("caches parsed rollout records across repeated reads and invalidates on external edits", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:antigravity" as AcpBackendId;
    const sessionId = "cached-session";

    for (let index = 0; index < 12; index += 1) {
      store.appendUpdate({
        backendId,
        sessionId,
        receivedAt: 1_000 + index * 10,
        update: index % 2 === 0
          ? { sessionUpdate: "user_message_chunk", content: { type: "text", text: `Prompt ${index}` } }
          : { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${index}` } },
      });
    }
    store.flushAll();

    const freshStore = new AcpRolloutStore(tempDir);
    const readFileSpy = vi.spyOn(fs, "readFileSync");
    try {
      const first = freshStore.readReplay({ backendId, sessionId });
      const second = freshStore.readReplay({ backendId, sessionId });
      const third = freshStore.readReplay({ backendId, sessionId });
      expect(readFileSpy).toHaveBeenCalledTimes(1);
      expect(second.messages).toEqual(first.messages);
      expect(third.messages).toEqual(first.messages);

      const rolloutPath = path.join(tempDir, "acp_antigravity", sessionId, "rollout.jsonl");
      fs.appendFileSync(
        rolloutPath,
        `${JSON.stringify({
          type: "update",
          receivedAt: 5_000,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "External append" },
          },
        })}\n`,
        "utf8",
      );

      const updated = freshStore.readReplay({ backendId, sessionId });
      expect(readFileSpy).toHaveBeenCalledTimes(2);
      expect(updated.messages.at(-1)?.text).toContain("External append");
    } finally {
      readFileSpy.mockRestore();
    }
  });

  it("does not mask external same-inode appends when this store subsequently writes a record", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:antigravity" as AcpBackendId;
    const sessionId = "concurrent-session";

    store.appendUpdate({
      backendId,
      sessionId,
      receivedAt: 1_000,
      update: { kind: "pwragent_user_prompt", prompt: "Initial", turnId: "turn-1" },
    });
    store.flushAll();

    // Prime the stat-validated record cache.
    expect(store.readReplay({ backendId, sessionId }).messages.map((m) => m.text)).toEqual([
      "Initial",
    ]);

    // Another writer appends in place (same inode) while the cache is warm.
    const rolloutPath = path.join(tempDir, "acp_antigravity", sessionId, "rollout.jsonl");
    fs.appendFileSync(
      rolloutPath,
      `${JSON.stringify({
        type: "update",
        receivedAt: 2_000,
        update: { kind: "pwragent_user_prompt", prompt: "From other process", turnId: "turn-2" },
      })}\n`,
      "utf8",
    );

    // This store appends a third record; cache must invalidate rather than mask the external write.
    store.appendUpdate({
      backendId,
      sessionId,
      receivedAt: 3_000,
      update: { kind: "pwragent_user_prompt", prompt: "After external write", turnId: "turn-3" },
    });
    store.flushAll();

    expect(store.readReplay({ backendId, sessionId }).messages.map((m) => m.text)).toEqual([
      "Initial",
      "From other process",
      "After external write",
    ]);
  });

  it("recreates the session directory instead of throwing ENOENT if removed externally", () => {
    const store = new AcpRolloutStore(tempDir);
    const backendId = "acp:antigravity" as AcpBackendId;
    const sessionId = "externally-deleted";

    store.appendUpdate({
      backendId,
      sessionId,
      receivedAt: 1_000,
      update: { kind: "pwragent_user_prompt", prompt: "Before delete", turnId: "turn-1" },
    });
    store.flushAll();

    fs.rmSync(path.join(tempDir, "acp_antigravity", sessionId), { recursive: true, force: true });

    expect(() => {
      store.appendUpdate({
        backendId,
        sessionId,
        receivedAt: 2_000,
        update: { kind: "pwragent_user_prompt", prompt: "After delete", turnId: "turn-2" },
      });
      store.flushAll();
    }).not.toThrow();

    expect(store.readReplay({ backendId, sessionId }).messages.map((m) => m.text)).toEqual([
      "After delete",
    ]);
  });
});
