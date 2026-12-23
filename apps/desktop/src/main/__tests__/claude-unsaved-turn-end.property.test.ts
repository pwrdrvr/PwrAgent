import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { ClaudeBackend } from "../claude/claude-backend";
import { ClaudeSessionStore } from "../claude/claude-session-store";

/** Full: every write under a test folder fails, after a cut-off part of it lands. */
const disk = vi.hoisted(() => ({ full: false }));

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  const noSpace = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  return {
    ...real,
    appendFile: async (...args: Parameters<typeof real.appendFile>) => {
      if (!disk.full) return await real.appendFile(...args);
      const text = String(args[1]);
      await real.appendFile(args[0], text.slice(0, Math.floor(text.length / 2)), args[2]);
      throw noSpace();
    },
    writeFile: async (...args: Parameters<typeof real.writeFile>) => {
      if (disk.full) throw noSpace();
      return await real.writeFile(...args);
    },
  };
});

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  disk.full = false;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type TurnScript = {
  tool: "none" | "finished" | "running";
  /** The step before which the disk fills up. */
  fullBefore: "tool" | "end" | "never";
  end: "completed" | "failed" | "cancelled";
};

const TERMINAL = ["turn/completed", "turn/failed", "turn/cancelled"];

async function owner() {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-unsaved-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const events: AgentEvent[] = [];
  let script: TurnScript;
  let toolCount = 0;
  let ended = Promise.withResolvers<AgentEvent>();
  let atEnd = Promise.withResolvers<void>();

  function open(): ClaudeBackend {
    const backend = new ClaudeBackend({
      store: new ClaudeSessionStore(root),
      inspectInstallation: async () => ({ executable: "/fixture/claude", version: "2.1.330", authStatus: "signed-in" }),
      discoverModels: async () => [],
      getSessionInfo: async () => undefined,
      resolveEnv: async () => ({ PATH: "/fixture" }),
      request: async () => ({ decision: "accept" }),
      cancelRequest: async () => {},
      emit: async (event: AgentEvent) => {
        events.push(event);
        if (TERMINAL.includes(event.notification.method)) ended.resolve(event);
      },
      query: ({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: { abortController: AbortController } }) => {
        async function* stream(): AsyncGenerator<SDKMessage> {
          yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
          for await (const _prompt of prompt) {
            const id = `tool-${++toolCount}`;
            if (script.fullBefore === "tool") disk.full = true;
            if (script.tool !== "none") {
              yield { type: "assistant", parent_tool_use_id: null, message: {
                id: `call-${id}`, content: [{ type: "tool_use", id, name: "Bash", input: { command: "make" } }],
              } } as SDKMessage;
            }
            if (script.tool === "finished") {
              yield { type: "user", parent_tool_use_id: null, message: {
                role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
              } } as SDKMessage;
            }
            if (script.fullBefore === "end") disk.full = true;
            atEnd.resolve();
            if (script.end === "cancelled") {
              await new Promise<void>((resolve) => options.abortController.signal.addEventListener("abort", () => resolve()));
              return;
            }
            yield (script.end === "completed"
              ? { type: "result", subtype: "success", is_error: false, result: "Done" }
              : { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Contrived API error"] }
            ) as unknown as SDKMessage;
          }
        }
        return Object.assign(stream(), {
          close: () => {}, initializationResult: async () => ({ mcp_servers_applied: true }),
          setPermissionMode: async () => {}, interrupt: async () => { options.abortController.abort(); },
        }) as unknown as Query;
      },
    } as unknown as ConstructorParameters<typeof ClaudeBackend>[0]);
    cleanups.push(() => backend.close());
    return backend;
  }

  async function run(backend: ClaudeBackend, threadId: string, next: TurnScript): Promise<AgentEvent> {
    script = next;
    ended = Promise.withResolvers();
    atEnd = Promise.withResolvers();
    const { turnId } = await backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
    if (next.end === "cancelled") {
      await Promise.race([atEnd.promise, ended.promise]);
      await backend.interruptTurn({ threadId, turnId }).catch(() => undefined);
    }
    const event = await ended.promise;
    await vi.waitFor(() => { if (disk.full) expect(backend.liveSessionThreadIds()).toEqual([]); });
    return event;
  }
  return { root, events, open, run };
}

/** What a viewer needs to be false before it can drop "Thinking". */
function runningRows(replay: AppServerThreadReplay): string[] {
  return replay.entries.flatMap((entry) => [
    ...entry.turn?.status === "in_progress" ? [`${entry.id}: turn`] : [],
    ..."status" in entry && entry.status === "in_progress" ? [`${entry.id}: row`] : [],
    ...entry.type === "activity" ? entry.details.filter((detail) => detail.status === "in_progress").map((detail) => `${detail.id}: detail`) : [],
  ]);
}

function expectSettled(replay: AppServerThreadReplay, when: string): void {
  expect(replay.threadStatus, when).toBe("idle");
  expect(runningRows(replay), when).toEqual([]);
}

const turnScript: fc.Arbitrary<TurnScript> = fc.record({
  tool: fc.constantFrom("none", "finished", "running"),
  fullBefore: fc.constantFrom("tool", "end", "never"),
  end: fc.constantFrom("completed", "failed", "cancelled"),
});

describe("a Claude turn whose end cannot be saved", () => {
  it("reads as ended on its owner, with the reason, before and after a restart", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(turnScript, { minLength: 1, maxLength: 3 }), fc.boolean(),
      async (turns, spaceReturnsBeforeQuit) => {
        disk.full = false;
        const f = await owner();
        const backend = f.open();
        const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
        const reasons = new Map<string, string>();
        for (const [index, next] of turns.entries()) {
          disk.full = false;
          const event = await f.run(backend, threadId, next);
          const replay = await backend.readThread(threadId);
          expectSettled(replay, `after turn ${index}`);
          if (event.notification.method === "turn/failed") {
            const { turnId, turn } = event.notification.params as { turnId: string; turn: { error: { message: string } } };
            if (/disk/i.test(turn.error.message)) {
              reasons.set(turnId, turn.error.message);
              expect(turn.error.message).toContain("ENOSPC");
            }
          }
          for (const [turnId, message] of reasons) {
            expect(replay.entries.filter((entry) => entry.turn?.error).map((entry) => [entry.turn?.id, entry.turn?.error?.message]))
              .toContainEqual([turnId, message]);
          }
          if (disk.full) expect(event.notification.method, "a turn that could not be saved did not complete").not.toBe("turn/completed");
        }
        const before = await backend.readThread(threadId);
        if (spaceReturnsBeforeQuit) disk.full = false;
        await backend.close();
        const wasFull = disk.full;
        disk.full = false;
        const after = await f.open().readThread(threadId);
        expectSettled(after, "after a restart");
        // Once there is room again, nothing the operator saw is lost.
        if (!wasFull) expect(after.entries).toEqual(before.entries);
      },
    ), {
      numRuns: Number(process.env.MBT_RUNS ?? 12),
      examples: [
        // The shrunk counterexample: the owner read idle, with the turn still in progress.
        [[{ tool: "none", fullBefore: "tool", end: "completed" }], false],
        // 2026-12-23: the disk filled up while a command ran.
        [[{ tool: "running", fullBefore: "end", end: "failed" }], true],
      ],
    });
  }, 30_000);
});
