import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpAgentClient } from "../acp/acp-client";
import {
  AcpClientTerminalHost,
  type AcpClientTerminalChildProcess,
} from "../acp/acp-client-terminals";
import {
  enrichAcpToolUpdateWithTerminalSnapshots,
  extractAcpToolCallTerminalIds,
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
});
