import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import {
  AcpBoundedUtf8Buffer,
  AcpClientTerminalHost,
  type AcpClientTerminalChildProcess,
} from "../acp/acp-client-terminals";
import {
  enrichAcpToolUpdateWithTerminalSnapshots,
  extractAcpToolCallTerminalIds,
  MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES,
} from "../acp/acp-session-normalizer";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

type FakeChild = AcpClientTerminalChildProcess & {
  stdout: PassThrough;
  stderr: PassThrough;
  emit: EventEmitter["emit"];
  finish: (code?: number | null, signal?: NodeJS.Signals | null) => void;
};

function createFakeChild(): FakeChild {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: 99_999_998,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    stderr,
    kill(signal?: NodeJS.Signals): boolean {
      child.signalCode = signal ?? "SIGTERM";
      stdout.end();
      stderr.end();
      emitter.emit("close");
      return true;
    },
    finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
      child.exitCode = code;
      child.signalCode = signal;
      stdout.end();
      stderr.end();
      emitter.emit("close");
    },
  });
  return child;
}

describe("ACP embedded terminal ToolCallContent::Terminal inline transcript retention", () => {
  let tempDir: string;
  let workspaceDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-embedded-term-"));
    workspaceDir = path.join(tempDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("persists settled output when Antigravity first binds an already released terminal", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const rolloutStore = new AcpRolloutStore(path.join(tempDir, "rollouts"));
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentInfo: { name: "antigravity", version: "1.5.19" }, agentCapabilities: { loadSession: true } },
    });
    const liveRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        transport.emitSessionUpdate(String(params?.sessionId), {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running command" },
        });
        return { stopReason: "end_turn" };
      }
      return await liveRequest(method, params, timeoutMs);
    };
    const child = createFakeChild();
    const client = new AcpAgentClient({
      backendId: "acp:antigravity", store, transport, rolloutStore,
      clientTerminalHost: new AcpClientTerminalHost({ spawn: () => child }),
      onRequest: async () => ({ decision: "accept" }),
    });
    try {
      await client.initialize();
      const metadata = await client.startSession({ cwd: workspaceDir, executionMode: "default" });
      const sessionId = metadata.sessionId;
      await client.prompt({ sessionId, prompt: "Run printf" });
      const { terminalId } = await transport.emitRequest("terminal/create", {
        sessionId, command: "printf", args: ["late output"], cwd: workspaceDir,
      }) as { terminalId: string };
      child.stdout.write("late output");
      child.finish();
      await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId });
      await transport.emitRequest("terminal/release", { sessionId, terminalId });
      const tool = { toolCallId: "late-tool", kind: "execute", title: "Run printf", status: "completed",
        content: [{ type: "terminal", terminalId }] };
      transport.emitSessionUpdate(sessionId, { ...tool, sessionUpdate: "tool_call" });
      transport.emitSessionUpdate(sessionId, { ...tool, sessionUpdate: "tool_call_update" });
      const snapshots = rolloutStore.readUpdates(metadata).filter(({ clientTerminalSnapshot }) => clientTerminalSnapshot);
      expect(snapshots.map(({ update }) => update.output)).toEqual(["late output"]);

      const coldTransport = new FakeAcpAgentTransport({
        initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
      });
      const request = coldTransport.request.bind(coldTransport);
      coldTransport.request = async (method, params, timeoutMs) => {
        if (method !== "session/load") return await request(method, params, timeoutMs);
        coldTransport.emitSessionUpdate(sessionId, {
          sessionUpdate: "user_message_chunk", content: { type: "text", text: "Run printf" },
        });
        coldTransport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Running command" },
        });
        coldTransport.emitSessionUpdate(sessionId, { ...tool, sessionUpdate: "tool_call" });
        return {};
      };
      const cold = new AcpAgentClient({ backendId: metadata.backendId, store, transport: coldTransport, rolloutStore });
      try {
        await cold.initialize();
        const replay = await cold.loadSession(store.getSession(metadata.backendId, sessionId)!);
        const activities = replay.entries.filter((entry) => entry.type === "activity");
        expect(activities.flatMap(({ details }) => details).map(({ command }) => command?.output)).toEqual(["late output"]);
      } finally {
        await cold.dispose();
      }
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("extracts terminal IDs from ToolCallContent::Terminal blocks and enriches updates with bounded output", () => {
    const ids = extractAcpToolCallTerminalIds({
      content: [
        { type: "terminal", terminalId: "term-1" },
        { type: "content", content: { type: "text", text: "ignored" } },
        { type: "terminal", terminalId: "term-2" },
      ],
    });
    expect(ids).toEqual(["term-1", "term-2"]);

    const enriched = enrichAcpToolUpdateWithTerminalSnapshots(
      {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title: "Run tests",
        kind: "execute",
        status: "in_progress",
        content: [{ type: "terminal", terminalId: "term-1" }],
      },
      (id) =>
        id === "term-1"
          ? {
              terminalId: "term-1",
              command: "pnpm",
              args: ["test"],
              displayCommand: "pnpm test",
              cwd: workspaceDir,
              output: "PASS src/app.test.ts\n",
              truncated: true,
              exitStatus: { exitCode: 0, signal: null },
              released: true,
            }
          : undefined,
    );

    expect(enriched.command).toBe("pnpm test");
    expect(enriched.cwd).toBe(workspaceDir);
    expect(enriched.exitCode).toBe(0);
    expect(String(enriched.output ?? "")).toContain("PASS src/app.test.ts");
    expect(String(enriched.output ?? "")).toContain("[output truncated]");
  });

  it("retains bounded terminal output across terminal/release in AcpClientTerminalHost while rejecting post-release RPC reads", async () => {
    const children: FakeChild[] = [];
    const changes: Array<{ kind: string; terminalId: string }> = [];
    const host = new AcpClientTerminalHost({
      spawn: () => {
        const child = createFakeChild();
        children.push(child);
        return child;
      },
      onTerminalChange: (event) => {
        changes.push({ kind: event.kind, terminalId: event.terminalId });
      },
    });

    try {
      const created = await host.createTerminal({
        sessionId: "sess-a",
        command: "npm",
        args: ["run", "lint"],
        cwd: workspaceDir,
        outputByteLimit: 64,
        workspaceRoots: [workspaceDir],
        executionMode: "full-access",
      });
      expect(created.outcome).toBe("allowed");
      if (created.outcome !== "allowed") {
        throw new Error(`Expected allowed terminal create, got ${created.outcome}`);
      }
      const { terminalId } = created;
      const child = children[0]!;
      child.stdout.write("line-1-output\n");
      child.stdout.write("line-2-final-summary-output-exceeding-64-bytes-for-truncation-check\n");
      child.finish(0, null);
      await host.waitForExit({ sessionId: "sess-a", terminalId });

      // Cross-session retained read must return undefined.
      expect(host.readRetainedTerminal("sess-other", terminalId)).toBeUndefined();

      // Release the terminal via ACP protocol.
      await host.releaseTerminal({ sessionId: "sess-a", terminalId });

      // Protocol terminal/output must reject after terminal/release.
      expect(() => host.readOutput({ sessionId: "sess-a", terminalId })).toThrow(/already released/i);

      // Retained bounded snapshot still survives terminal/release for inline transcript rendering.
      const retained = host.readRetainedTerminal("sess-a", terminalId);
      expect(retained).toBeDefined();
      expect(retained?.released).toBe(true);
      expect(retained?.exitStatus?.exitCode).toBe(0);
      expect(retained?.truncated).toBe(true);
      expect(retained?.displayCommand).toBe("npm run lint");
      expect(retained?.output).toContain("truncation-check");
      expect(Buffer.byteLength(retained!.output, "utf8")).toBeLessThanOrEqual(64);
      expect(changes.some((c) => c.kind === "exit")).toBe(true);
      expect(changes.some((c) => c.kind === "release")).toBe(true);

      // Disposing the session clears retained snapshots too.
      await host.disposeSession("sess-a");
      expect(host.readRetainedTerminal("sess-a", terminalId)).toBeUndefined();
    } finally {
      await host.disposeAll();
    }
  });

  it("enriches live ACP ToolCallContent::Terminal transcript items and preserves output after terminal/release", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const children: FakeChild[] = [];
    const terminalHost = new AcpClientTerminalHost({
      spawn: () => {
        const child = createFakeChild();
        children.push(child);
        return child;
      },
    });
    const sessionUpdates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
    const client = new AcpAgentClient({
      backendId: "acp:embedded-term",
      store,
      transport,
      clientTerminalHost: terminalHost,
      processExecutionMode: "full-access",
      onSessionUpdate: (event) => {
        sessionUpdates.push({
          sessionId: event.sessionId,
          update: event.update as unknown as Record<string, unknown>,
        });
      },
    });

    try {
      await client.initialize();
      const started = await client.startSession({
        cwd: workspaceDir,
        executionMode: "full-access",
      });
      const sessionId = started.sessionId;

      // Agent calls client RPC terminal/create.
      const created = (await transport.emitRequest("terminal/create", {
        sessionId,
        command: "pytest",
        args: ["-q"],
        cwd: workspaceDir,
        outputByteLimit: 4096,
      })) as { terminalId: string };
      expect(created.terminalId).toBeTruthy();

      // Agent emits ToolCallContent::Terminal referencing the created terminal.
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-term-1",
        title: "Run pytest",
        kind: "execute",
        status: "in_progress",
        content: [{ type: "terminal", terminalId: created.terminalId }],
      });

      // Child emits output and exits.
      const child = children[0]!;
      child.stdout.write("5 passed in 0.42s\n");
      child.finish(0, null);
      await transport.emitRequest("terminal/wait_for_exit", {
        sessionId,
        terminalId: created.terminalId,
      });

      // Agent releases the terminal.
      await transport.emitRequest("terminal/release", {
        sessionId,
        terminalId: created.terminalId,
      });

      // Even a late tool_call_update referencing the released terminalId still resolves retained bounded output.
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-term-1",
        status: "completed",
        content: [{ type: "terminal", terminalId: created.terminalId }],
      });

      // Wait for queued session notifications to flush.
      await new Promise((resolve) => setTimeout(resolve, 25));

      const read = client.readReplay(sessionId);
      const activities = read.entries.filter((entry) => entry.type === "activity");
      const commandDetail = activities
        .flatMap((entry) => entry.details)
        .find((detail) => detail.kind === "command" && detail.command?.displayCommand?.includes("pytest"));
      expect(commandDetail).toBeDefined();
      expect(commandDetail?.command?.displayCommand).toBe("pytest -q");
      expect(commandDetail?.command?.cwd).toBe(realpathSync(workspaceDir));
      expect(commandDetail?.command?.exitCode).toBe(0);
      expect(commandDetail?.command?.output).toContain("5 passed in 0.42s");

      // Also verify live updates carried the enriched output.
      const toolUpdates = sessionUpdates.filter(
        (ev) => ev.sessionId === sessionId && ev.update.toolCallId === "tc-term-1",
      );
      expect(toolUpdates.length).toBeGreaterThan(0);
      expect(
        toolUpdates.some((ev) => String(ev.update.output ?? "").includes("5 passed in 0.42s")),
      ).toBe(true);
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("preserves sibling outputs and non-zero failure exitCode for multi-terminal ToolCallContent::Terminal updates", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const children: FakeChild[] = [];
    const terminalHost = new AcpClientTerminalHost({
      spawn: () => {
        const child = createFakeChild();
        children.push(child);
        return child;
      },
    });
    const client = new AcpAgentClient({
      backendId: "acp:embedded-multi",
      store,
      transport,
      clientTerminalHost: terminalHost,
      processExecutionMode: "full-access",
    });

    try {
      await client.initialize();
      const started = await client.startSession({ cwd: workspaceDir, executionMode: "full-access" });
      const sessionId = started.sessionId;
      const t1 = (await transport.emitRequest("terminal/create", {
        sessionId, command: "cmd1", cwd: workspaceDir,
      })) as { terminalId: string };
      const t2 = (await transport.emitRequest("terminal/create", {
        sessionId, command: "cmd2", cwd: workspaceDir,
      })) as { terminalId: string };

      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-multi-1",
        title: "Run two commands",
        kind: "execute",
        status: "in_progress",
        content: [
          { type: "terminal", terminalId: t1.terminalId },
          { type: "terminal", terminalId: t2.terminalId },
        ],
      });

      children[0]!.stdout.write("OUTPUT_FROM_T1\n");
      children[0]!.finish(1, null);
      await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId: t1.terminalId });

      children[1]!.stdout.write("OUTPUT_FROM_T2\n");
      children[1]!.finish(0, null);
      await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId: t2.terminalId });
      await new Promise((resolve) => setTimeout(resolve, 25));

      const read = client.readReplay(sessionId);
      const commandDetail = read.entries
        .filter((entry) => entry.type === "activity")
        .flatMap((entry) => entry.details)
        .find((detail) => detail.kind === "command");
      expect(commandDetail?.command?.output).toContain("OUTPUT_FROM_T1");
      expect(commandDetail?.command?.output).toContain("OUTPUT_FROM_T2");
      expect(commandDetail?.command?.exitCode).toBe(1);
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("persists rollout updates only on exit/release boundaries (deduplicated) and reads bounded UTF-8 tails without full-buffer decode", async () => {
    // Verify AcpBoundedUtf8Buffer.readTailText keeps trailing bytes UTF-8 safe and bounded.
    const rolling = new AcpBoundedUtf8Buffer(2 * 1024 * 1024);
    for (let i = 0; i < 64; i += 1) {
      rolling.append(`chunk-${i}-🚀-${"A".repeat(4096)}\n`);
    }
    const tail = rolling.readTailText(1024);
    expect(tail.truncated).toBe(true);
    expect(Buffer.byteLength(tail.output, "utf8")).toBeLessThanOrEqual(1024);
    expect(tail.output.startsWith("\uFFFD")).toBe(false);
    expect(tail.output).toContain("AAAAAA");

    // Verify live throttled output ticks stream to normalizer without persisting O(ticks * output) rollout updates.
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const children: FakeChild[] = [];
    const terminalHost = new AcpClientTerminalHost({
      spawn: () => {
        const child = createFakeChild();
        children.push(child);
        return child;
      },
    });
    const rolloutUpdates: Array<Record<string, unknown>> = [];
    const client = new AcpAgentClient({
      backendId: "acp:embedded-rollout-bound",
      store,
      rolloutStore: {
        appendUpdate: (entry: { update: Record<string, unknown> }) => {
          rolloutUpdates.push(entry.update);
        },
        readSession: () => [],
        deleteSession: () => undefined,
      } as never,
      transport,
      clientTerminalHost: terminalHost,
      processExecutionMode: "full-access",
    });

    try {
      await client.initialize();
      const started = await client.startSession({ cwd: workspaceDir, executionMode: "full-access" });
      const sessionId = started.sessionId;
      const created = (await transport.emitRequest("terminal/create", {
        sessionId, command: "build", cwd: workspaceDir, outputByteLimit: 256 * 1024,
      })) as { terminalId: string };

      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-stream-bound",
        title: "Build",
        kind: "execute",
        status: "in_progress",
        content: [{ type: "terminal", terminalId: created.terminalId }],
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const beforeTicks = rolloutUpdates.length;

      const child = children[0]!;
      for (let t = 0; t < 3; t += 1) {
        child.stdout.write(`tick-${t}: ${"B".repeat(2048)}\n`);
        await new Promise((resolve) => setTimeout(resolve, 140));
      }

      // Live normalizer reflects streaming output, while rollout received 0 intermediate snapshot writes.
      const midRead = client.readReplay(sessionId);
      const midDetail = midRead.entries
        .filter((e) => e.type === "activity")
        .flatMap((e) => e.details)
        .find((d) => d.kind === "command");
      expect(midDetail?.command?.output).toContain("tick-2:");
      expect(rolloutUpdates.length - beforeTicks).toBe(0);

      // Exit + immediate release with no extra output writes at most 1 deduplicated boundary snapshot.
      child.finish(0, null);
      await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId: created.terminalId });
      await transport.emitRequest("terminal/release", { sessionId, terminalId: created.terminalId });
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(rolloutUpdates.length - beforeTicks).toBe(1);
    } finally {
      await client.dispose();
      db.close();
    }
  });

  it("preserves [output truncated] and signal notes within the 256 KiB budget without splitting surrogate pairs", () => {
    const fullBudgetOutput = `${"🚀".repeat(2000)}${"Z".repeat(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES - 4000)}`;
    const truncatedSingle = enrichAcpToolUpdateWithTerminalSnapshots(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-cap-1",
        content: [{ type: "terminal", terminalId: "term-cap-1" }],
      },
      () => ({
        terminalId: "term-cap-1",
        command: "dump",
        args: [],
        displayCommand: "dump",
        cwd: "/repo",
        output: fullBudgetOutput,
        truncated: true,
        exitStatus: { exitCode: null, signal: "SIGTERM" },
        released: true,
        updatedAt: 1,
      }),
    );
    const singleOutput = String(truncatedSingle.output ?? "");
    expect(singleOutput.startsWith("[output truncated]\n")).toBe(true);
    expect(singleOutput.endsWith("[terminated by SIGTERM]")).toBe(true);
    expect(Buffer.byteLength(singleOutput)).toBeLessThanOrEqual(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES);

    // Oversized output with truncated=false must also be marked truncated within budget.
    const oversizedUntruncated = enrichAcpToolUpdateWithTerminalSnapshots(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-cap-2",
        content: [{ type: "terminal", terminalId: "term-cap-2" }],
      },
      () => ({
        terminalId: "term-cap-2",
        command: "dump",
        args: [],
        displayCommand: "dump",
        cwd: "/repo",
        output: `${"A".repeat(100)}😀${"B".repeat(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES)}`,
        truncated: false,
        exitStatus: { exitCode: 0, signal: null },
        released: true,
        updatedAt: 2,
      }),
    );
    const oversizedOutput = String(oversizedUntruncated.output ?? "");
    expect(oversizedOutput.startsWith("[output truncated]\n")).toBe(true);
    expect(Buffer.byteLength(oversizedOutput)).toBeLessThanOrEqual(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES);
    expect(/^\[output truncated\]\n[\uDC00-\uDFFF]/.test(oversizedOutput)).toBe(false);
  });

  it("caps combined multibyte sibling output by UTF-8 bytes", () => {
    const combinedMulti = enrichAcpToolUpdateWithTerminalSnapshots(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-cap-multi",
        content: [
          { type: "terminal", terminalId: "t-a" },
          { type: "terminal", terminalId: "t-b" },
        ],
      },
      (id) => ({
        terminalId: id,
        command: id,
        args: [],
        displayCommand: id,
        cwd: "/repo",
        output: id === "t-a"
          ? "A".repeat(200 * 1024)
          : `${"界".repeat(66_000)}last terminal`,
        truncated: false,
        exitStatus: { exitCode: 0, signal: null },
        released: true,
        updatedAt: 3,
      }),
    );
    const combinedStr = String(combinedMulti.output ?? "");
    expect(combinedStr.startsWith("[output truncated]\n")).toBe(true);
    expect(combinedStr.endsWith("last terminal")).toBe(true);
    expect(Buffer.byteLength(combinedStr)).toBeLessThanOrEqual(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES);
    expect(combinedStr).not.toContain("\uFFFD");
  });

  it("preserves sibling terminal outputs and exitCode across incremental multi-terminal tool_call_update events", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const children: FakeChild[] = [];
    const terminalHost = new AcpClientTerminalHost({
      spawn: () => {
        const child = createFakeChild();
        children.push(child);
        return child;
      },
    });
    const client = new AcpAgentClient({
      backendId: "acp:embedded-incremental-multi",
      store,
      transport,
      clientTerminalHost: terminalHost,
      processExecutionMode: "full-access",
    });

    try {
      await client.initialize();
      const started = await client.startSession({ cwd: workspaceDir, executionMode: "full-access" });
      const sessionId = started.sessionId;
      const t1 = (await transport.emitRequest("terminal/create", {
        sessionId, command: "step1", cwd: workspaceDir,
      })) as { terminalId: string };
      const t2 = (await transport.emitRequest("terminal/create", {
        sessionId, command: "step2", cwd: workspaceDir,
      })) as { terminalId: string };

      // Initial tool_call references only t1.
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-inc-multi",
        title: "Two-step command",
        kind: "execute",
        status: "in_progress",
        content: [{ type: "terminal", terminalId: t1.terminalId }],
      });

      children[0]!.stdout.write("STEP1_FAILURE\n");
      children[0]!.finish(2, null);
      await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId: t1.terminalId });

      // Incremental tool_call_update attaches only t2 for the same toolCallId.
      children[1]!.stdout.write("STEP2_CLEANUP\n");
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-inc-multi",
        status: "in_progress",
        content: [{ type: "terminal", terminalId: t2.terminalId }],
      });
      await new Promise((resolve) => setTimeout(resolve, 25));

      const midRead = client.readReplay(sessionId);
      const midDetail = midRead.entries
        .filter((entry) => entry.type === "activity")
        .flatMap((entry) => entry.details)
        .find((detail) => detail.kind === "command");
      expect(midDetail?.command?.output).toContain("STEP1_FAILURE");
      expect(midDetail?.command?.output).toContain("STEP2_CLEANUP");
      expect(midDetail?.command?.exitCode).toBe(2);

      // Subsequent t2 exit broadcast must still keep t1 output and failing exitCode 2.
      children[1]!.finish(0, null);
      await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId: t2.terminalId });
      await new Promise((resolve) => setTimeout(resolve, 25));

      const finalRead = client.readReplay(sessionId);
      const finalDetail = finalRead.entries
        .filter((entry) => entry.type === "activity")
        .flatMap((entry) => entry.details)
        .find((detail) => detail.kind === "command");
      expect(finalDetail?.command?.output).toContain("STEP1_FAILURE");
      expect(finalDetail?.command?.output).toContain("STEP2_CLEANUP");
      expect(finalDetail?.command?.exitCode).toBe(2);
    } finally {
      await client.dispose();
      db.close();
    }
  });
});
