import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { HookEvent, HookInput, Options, Query, SDKMessage, SDKUserMessage, SessionMessage, query } from "@anthropic-ai/claude-agent-sdk";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { factoryModelPlan } from "../factory/factory-project-setup";
import { selectFactoryCoding } from "../factory-selection";
import {
  CLAUDE_FORK_SOURCE_GONE_MESSAGE, CLAUDE_SESSION_GONE_MESSAGE, CLAUDE_SESSION_GONE_REWIND_MESSAGE,
  CLAUDE_SESSION_STILL_PRESENT_MESSAGE, ClaudeBackend, ClaudeTurnActiveError,
  type ClaudeBackendOptions,
} from "../claude/claude-backend";
import type { WebContents } from "electron";
import { subscribeToAgentEventFrames, subscribeToDecodedAgentEvents } from "@pwragent/shared/agent-event-subscription";
import type { PlanStreamFrame } from "@pwragent/shared/plan-step-stream";
import { FederationAccountingStream } from "../federation/federation-event-stream";
import { deliverRendererAgentEvent, forgetRendererAgentEvents, startRendererPlanStream } from "../shell/renderer-agent-event-delivery";
import { ClaudeSessionReaderError } from "../claude/claude-session-reader";
import { CLAUDE_REDACTED_THINKING_SUMMARY } from "../claude/claude-reasoning";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import * as claudeExecutable from "../claude/claude-executable";
import * as claudeModels from "../claude/claude-models";
import * as claudeSdk from "../claude/claude-sdk";
import { CLAUDE_SELF_STARTED_TURN_HELD_REASON } from "../claude/claude-self-started-turns";
import {
  CLAUDE_FORGE_TOOLS, CLAUDE_MCP_GATEWAY_TOOL, CLAUDE_SELF_GOVERNED_PWRAGENT_TOOLS,
  CLAUDE_TOKEN_MISER_RETRIEVAL_TOOLS, claudeAllowedTools, createClaudePermissionHandler, claudePermissionMode,
  threadExecutionModeForClaudePermission,
} from "../claude/claude-permissions";
import { createClaudeElicitationHandler } from "../claude/claude-elicitation";
import { buildForgeToolDefinitions } from "../agent-tools/pwragent-forge-pr-agent-tools";
import { FORGE_PR_WRITE_OPERATIONS } from "../pr-status/forge-pr-tool-contract";
import { buildLiveToolDetails, getNotificationItem } from "../../renderer/src/features/thread-detail/live-transcript-activity";
import { completedThreadReview, reportedThreadReviewOutcomes } from "../thread-reviews/thread-review-events";
import { reviewEntryFailure } from "../../shared/review-output";
import { readThreadCompactionBoundary } from "../app-server/thread-usage-math";

const roots: string[] = [];
const backends: ClaudeBackend[] = [];
const releaseBeforeBackendClose: Array<() => void> = [];
// Session reads and titles compare the launch environment's Claude config
// directory with this process's; the runner's own must not decide them.
beforeEach(() => {
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // A timed-out test may still be suspended before its own finally block.
  for (const release of releaseBeforeBackendClose.splice(0)) release();
  // A backend queues usage-limit writes into the temp root without the test
  // awaiting them, and a session can still be reporting its last turn.
  // close() joins both, so every backend finishes closing, even when another
  // close fails, before any root is removed.
  const closed = await Promise.allSettled(backends.splice(0).map((backend) => backend.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  const failed = closed.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
});

/** Run the query's hooks for one event, as the CLI would. */
async function runHooks(options: Options, event: HookEvent, input: Record<string, unknown>): Promise<void> {
  for (const matcher of options.hooks?.[event] ?? []) {
    if (matcher.matcher && !new RegExp(`^(${matcher.matcher})$`).test(String(input.tool_name))) continue;
    for (const hook of matcher.hooks) {
      await hook({ hook_event_name: event, ...input } as unknown as HookInput, undefined, { signal: new AbortController().signal });
    }
  }
}

const TASK_NOTIFICATION = "<task-notification>\n<task-id>task-1</task-id>\n<status>completed</status>\n<summary>Build passed</summary>\n</task-notification>";
const EXPIRED_LOGIN = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

/** Run the query's UserPromptSubmit hooks, as the CLI does before a prompt, and return their answers. */
async function runPromptSubmit(options: Options, input: { prompt: string; source?: string }): Promise<unknown[]> {
  const outputs: unknown[] = [];
  for (const matcher of options.hooks?.UserPromptSubmit ?? []) {
    for (const hook of matcher.hooks) {
      outputs.push(await hook({ hook_event_name: "UserPromptSubmit", session_id: "s", transcript_path: "", cwd: "", ...input } as unknown as HookInput,
        undefined, { signal: new AbortController().signal }));
    }
  }
  return outputs;
}

/** Claude's ScheduleWakeup call, and the PostToolUse hook that records it. */
async function* scheduleLoopWakeup(options: Options, prompt: string): AsyncGenerator<SDKMessage> {
  const input = { delaySeconds: 600, reason: "The deploy takes ten minutes.", prompt };
  yield { type: "assistant", parent_tool_use_id: null, message: {
    id: "schedule", content: [{ type: "tool_use", id: "tool-wake", name: "ScheduleWakeup", input }],
  } } as SDKMessage;
  await runHooks(options, "PostToolUse", {
    tool_name: "ScheduleWakeup", tool_use_id: "tool-wake", tool_input: input,
    tool_response: { scheduledFor: 4_000_000_000_000, clampedDelaySeconds: 600, wasClamped: false },
  });
}

async function fixture(messages?: (options: Options, prompt: AsyncIterable<SDKUserMessage>) => AsyncGenerator<SDKMessage>, controls: Partial<Query> & {
  generateSessionTitle?: (description: string, options?: { persist?: boolean }) => Promise<string | null>;
} = {}, onEvent?: (event: AgentEvent) => void) {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-"));
  roots.push(root);
  const store = new ClaudeSessionStore(root);
  const events: AgentEvent[] = [];
  const turnCompletions = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  let latestTurnId: string | undefined;
  const queries: Options[] = [];
  /** Each batch of sub-agent cards the backend asked to save. */
  const subAgentRecords: Array<{ threadId: string; subAgents: Array<{ monitorId: string; status: string; task: string; agentName?: string; lastMessage?: string }> }> = [];
  const close = vi.fn();
  const run = vi.fn((args: Parameters<typeof query>[0]) => {
    const options = args.options!;
    queries.push(options);
    async function* normal(): AsyncGenerator<SDKMessage> {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "answer" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", delta: { type: "text_delta", text: "Hello" },
      } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "answer", content: [{ type: "text", text: "Hello world" }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Hello world" } as SDKMessage;
    }
    return Object.assign(messages ? messages(options, args.prompt as AsyncIterable<SDKUserMessage>) : normal(), {
      close, initializationResult: vi.fn().mockResolvedValue({ mcp_servers_applied: true }),
      setPermissionMode: vi.fn().mockResolvedValue(undefined), ...controls,
    }) as unknown as Query;
  });
  const backendOptions = {
    store,
    query: run,
    getSessionInfo: vi.fn().mockResolvedValue(undefined),
    discoverModels: vi.fn().mockResolvedValue([]),
    inspectInstallation: vi.fn(async (_options?: Parameters<typeof import("../claude/claude-executable").inspectClaudeInstallation>[0]) => ({
      executable: "/fixture/claude", version: "2.1.330", authStatus: "signed-in" as const,
    })),
    emit: async (event: AgentEvent) => {
      events.push(event);
      const method = event.notification.method;
      if (method === "turn/started") {
        const { turn } = event.notification.params as { turn: { id: string } };
        latestTurnId = turn.id;
        turnCompletions.set(turn.id, Promise.withResolvers<void>());
      } else if (["turn/completed", "turn/failed", "turn/cancelled"].includes(method)) {
        const { turn } = event.notification.params as { turn: { id: string } };
        turnCompletions.get(turn.id)?.resolve();
      }
      onEvent?.(event);
    },
    request: async () => ({ decision: "accept" }),
    cancelRequest: async () => {},
    resolveEnv: async (): Promise<NodeJS.ProcessEnv> => ({ PATH: "/fixture", ANTHROPIC_API_KEY: "must-not-reach-child", CLAUDE_CODE_OAUTH_TOKEN: "must-not-reach-child" }),
    recordSubAgents: async (params: { threadId: string; subAgents: unknown[] }) => {
      subAgentRecords.push(structuredClone(params) as (typeof subAgentRecords)[number]);
    },
  };
  /** Every backend over this root goes through here, so cleanup can close it. */
  function openBackend(options: ClaudeBackendOptions = backendOptions) {
    const opened = new ClaudeBackend(options);
    backends.push(opened);
    return opened;
  }
  const backend = openBackend();
  async function waitForTurn() {
    // Join the current turn's persisted terminal event. The test timeout
    // bounds a stuck turn; a separate polling deadline races filesystem I/O
    // on Windows and an older terminal event can release a later turn early.
    const completion = latestTurnId && turnCompletions.get(latestTurnId);
    if (!completion) throw new Error("No Claude turn has started in this fixture.");
    await completion.promise;
  }
  return { backend, backendOptions, openBackend, store, events, queries, run, close, waitForTurn, root, subAgentRecords };
}

describe("Claude SDK backend", () => {
  describe("shipped SDK event sequences", () => {
    const previous = "00000000-0000-4000-8000-000000000001";
    const conversation = "00000000-0000-4000-8000-000000000002";
    const confirmed = "00000000-0000-4000-8000-000000000003";
    const success = { type: "result", subtype: "success", is_error: false, result: "Ready" } as SDKMessage;

    // Bundled 0.3.331 /clear capture: reset.session_id, new_conversation_id
    // and the following init.session_id were three different UUIDs.
    it.each([false, true])("resumes safely after reset with later init = %s", async (laterInit) => {
      const f = await fixture(async function* () {
        yield { type: "system", subtype: "init", session_id: previous } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "before-reset",
          content: [{ type: "text", text: "Earlier answer" }] } } as SDKMessage;
        yield { type: "conversation_reset", uuid: conversation, new_conversation_id: conversation, session_id: previous };
        if (laterInit) yield { type: "system", subtype: "init", session_id: confirmed } as SDKMessage;
        yield success;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/clear" }] });
      await f.waitForTurn();
      const entries = await f.store.entries(threadId);
      expect(entries).toContainEqual(expect.objectContaining({ text: "Earlier answer" }));
      expect.soft(entries).toContainEqual(expect.objectContaining({ type: "activity", summary: expect.stringMatching(/reset|clear/i) }));
      expect.soft((await f.store.read(threadId)).sdkSessionId).toBe(laterInit ? confirmed : undefined);
      // A cold reader still finds the sub-agent under the discarded session.
      const reopened = f.openBackend({ ...f.backendOptions, getSubagentMessages: async (id) =>
        id === previous ? [{ type: "assistant", uuid: "child", session_id: id, parent_tool_use_id: "call",
          parent_agent_id: null, message: { role: "assistant", content: [{ type: "text", text: "Earlier report" }] } }] : [],
      });
      expect((await reopened.readSubAgentTranscript(threadId, "agent")).lastAssistantMessage).toBe("Earlier report");
      await reopened.startTurn({ threadId, input: [{ type: "text", text: "Next" }] });
      await f.waitForTurn();
      expect(f.queries[1].resume).toBe(laterInit ? confirmed : undefined);
      if (!laterInit) {
        expect(f.queries[1].sessionId).toBeTruthy();
        expect([threadId, previous, conversation]).not.toContain(f.queries[1].sessionId);
      }
    });

    it.each([false, true])("reports transcript loss at EOF when saving the warning fails = %s", async (rejectNotice) => {
      // Exercise the shipped SDK's stdin/stdout handling. Only the CLI process
      // is simulated: it flushes the warning once the SDK closes its input.
      const sdk = await import("@anthropic-ai/claude-agent-sdk");
      const f = await fixture();
      if (rejectNotice) {
        const append = f.store.append.bind(f.store);
        vi.spyOn(f.store, "append").mockImplementation(async (id, entries, end) => {
          if (entries.some((row) => row.id === `notice:${conversation}`)) throw new Error("EDQUOT");
          await append(id, entries, end);
        });
      }
      const backend = f.openBackend({ ...f.backendOptions, query: ({ prompt, options }) => sdk.query({
        prompt, options: { ...options, spawnClaudeCodeProcess: () => {
          const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null as number | null,
            killed: false, kill: () => true,
          });
          const send = (message: object) => child.stdout.write(JSON.stringify({
            uuid: conversation, session_id: confirmed, ...message,
          }) + "\n");
          createInterface({ input: child.stdin }).on("line", (line: string) => {
            const message = JSON.parse(line) as { type: string; request_id?: string };
            if (message.type === "control_request") send({ type: "control_response", response: {
              subtype: "success", request_id: message.request_id, response: { mcp_servers_applied: true },
            } });
            if (message.type === "user") send(success);
          });
          child.stdin.once("end", () => {
            send({ type: "system", subtype: "session_writes_lost",
              lost: ["transcript", "global_config"], error_code: "EDQUOT", transcript_session_ids: [previous] });
            child.stdout.end();
            child.exitCode = 0;
            child.emit("exit", 0, null);
          });
          return child;
        } },
      }) });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Run" }] });
      await f.waitForTurn();
      const warnings = f.events.flatMap(({ notification }) => notification.method === "warning" ? [notification.params.message] : []).join(" ");
      for (const detail of ["EDQUOT", "transcript", "config", previous]) expect(warnings).toContain(detail);
      expect(f.events.filter((e) => e.notification.method.startsWith("turn/") && e.notification.method !== "turn/started")
        .map((e) => e.notification.method)).toEqual(["turn/completed"]);
    });

    it("explains compaction and plugin load failures while the turn continues", async () => {
      const f = await fixture(async function* () {
        yield { type: "system", subtype: "init", session_id: previous, uuid: previous, plugin_errors: [
          { plugin: "inline[0]", type: "path-not-found", message: "Path not found: missing-plugin" },
        ] } as unknown as SDKMessage;
        yield { type: "system", subtype: "status", status: null, compact_result: "failed",
          compact_error: "Too little context to compact", uuid: confirmed, session_id: previous };
        yield success;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/compact" }] });
      await f.waitForTurn();
      const explanations = f.events.flatMap(({ notification }) => notification.method === "warning" ? [notification.params.message] : []).join(" ");
      expect.soft(explanations).toContain("inline[0]");
      expect.soft(explanations).toContain("missing-plugin");
      expect(explanations).toContain("Too little context to compact");
      expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
    });

    it.each([false, true])("settles each task row from its own run when A's first notification is delayed = %s", async (delayed) => {
      const f = await fixture(async function* () {
        for (const run of ["A", "B"]) {
          const start = { type: "system", subtype: "task_started", task_id: "same", run_id: run,
            tool_use_id: `call-${run}`, description: run, is_backgrounded: true } as SDKMessage;
          if (delayed && run === "A") yield start;
          yield { type: "assistant", parent_tool_use_id: null, message: { id: run, content: [
            { type: "tool_use", id: `call-${run}`, name: "Bash", input: { command: "sleep 1" } },
          ] } } as SDKMessage;
          if (!delayed || run !== "A") yield start;
          yield { type: "user", message: { content: [
            { type: "tool_result", tool_use_id: `call-${run}`, content: "Running" },
          ] }, tool_use_result: { backgroundTaskId: "same" } } as SDKMessage;
          if (run === "A" && delayed) {
            // The old row also has to survive its desktop turn.
            yield success;
            yield { type: "system", subtype: "init", session_id: confirmed } as SDKMessage;
            continue;
          }
          if (run === "B") {
            for (const tool_use_id of [undefined, "call-B"]) {
              yield { type: "system", subtype: "task_notification", task_id: "same", tool_use_id,
                run_id: "A", status: "failed", summary: "Mismatched receipt" } as SDKMessage;
            }
            yield { type: "system", subtype: "task_notification", task_id: "same", tool_use_id: "call-A",
              run_id: "A", status: "completed", summary: "finished A" } as SDKMessage;
          }
          yield { type: "system", subtype: "task_notification", task_id: "same", run_id: run,
            status: "completed", summary: `finished ${run}` } as SDKMessage;
        }
        yield success;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Run twice" }] });
      await f.waitForTurn();
      if (delayed) await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
      const entries = await f.store.entries(threadId);
      for (const run of ["A", "B"]) {
        const row = entries.find((entry) => entry.id === `call-${run}`);
        expect(row).toMatchObject({ status: "completed" });
        expect(JSON.stringify(row)).toContain(`finished ${run}`);
      }
    });

    it.each(["completed", "failed", "stopped"] as const)("keeps the %s task outcome when its launch receipt arrives late", async (status) => {
      const f = await fixture(async function* () {
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "launch", content: [
          { type: "tool_use", id: "call", name: "Bash", input: { command: "pwd" } },
        ] } } as SDKMessage;
        yield { type: "system", subtype: "task_started", task_id: "task", tool_use_id: "call",
          description: "command", is_backgrounded: true } as SDKMessage;
        yield { type: "system", subtype: "task_notification", task_id: "task", tool_use_id: "call",
          status, summary: "Terminal report" } as SDKMessage;
        yield { type: "user", message: { content: [
          { type: "tool_result", tool_use_id: "call", content: "Background launch" },
        ] }, ...(status === "stopped" ? {} : { tool_use_result: { backgroundTaskId: "task" } }) } as SDKMessage;
        yield success;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Run" }] });
      await f.waitForTurn();
      const row = (await f.store.entries(threadId)).find((entry) => entry.id === "call");
      expect(row).toMatchObject({ status: status === "stopped" ? "cancelled" : status });
      expect(JSON.stringify(row)).toContain("Terminal report");
      expect(f.events.filter(({ notification }) => notification.method === "item/completed"
        && getNotificationItem(notification.params)?.id === "call")).toHaveLength(1);
    });

    it("publishes task progress without walking settled session history", async () => {
      let visits = 0;
      const history = 16;
      const burst = 8;
      const f = await fixture(async function* () {
        for (let i = 0; i <= history; i++) {
          yield { type: "system", subtype: "task_started", task_id: String(i), description: "Agent",
            task_type: "local_agent", is_backgrounded: false } as SDKMessage;
          if (i < history) yield { type: "system", subtype: "task_notification", task_id: String(i),
            status: "completed", summary: "Done" } as SDKMessage;
        }
        // Count work inside the real publisher, after warming both the task
        // history and its saved cards. Only one agent's activity changes.
        const sessions = (f.backend as unknown as { sessions: Map<string, { tasks: { tasks: Map<string, unknown> } }> }).sessions;
        const tracker = [...sessions.values()][0].tasks;
        const tasks = tracker.tasks;
        const values = tasks.values.bind(tasks);
        tasks.values = function* (): MapIterator<unknown> {
          for (const task of values()) {
            visits += 1;
            yield task;
          }
        };
        for (let n = 0; n < burst; n++) {
          yield { type: "system", subtype: "task_progress", task_id: String(history),
            description: `Reading file ${n}`, usage: { tool_uses: n, total_tokens: 1, duration_ms: 1 } } as SDKMessage;
        }
        tasks.values = values;
        yield success;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Run agents" }] });
      await f.waitForTurn();
      expect(f.events.filter(({ notification }) => notification.method === "thread/subAgentActivity/updated")).toHaveLength(burst + 1);
      expect(visits).toBe(0);
    });

    it("marks an unfinished detached call failed when its process exits", async () => {
      const exit = Promise.withResolvers<void>();
      const f = await fixture(async function* () {
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "launch", content: [
          { type: "tool_use", id: "unfinished", name: "WebFetch", input: { url: "https://example.org" } },
        ] } } as SDKMessage;
        yield { type: "user", tool_use_result: { detachedToolCall: true }, message: { content: [
          { type: "tool_result", tool_use_id: "unfinished", content: "Still running" },
        ] } } as SDKMessage;
        yield success;
        await exit.promise;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Fetch" }] });
      try {
        await f.waitForTurn();
        expect.soft(() => f.backend.assertWorkspaceMovable(threadId)).toThrow("background tasks");
        expect((await f.backend.previewRewind(threadId, { messageId: `user:${turnId}`, turnId })).unavailableReason)
          .toContain("background tasks");
      } finally {
        exit.resolve();
      }
      await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
      const entries = await f.store.entries(threadId);
      expect(entries.find((row) => row.id === "unfinished")).toMatchObject({
        status: "failed", details: [{ status: "failed" }], turn: { id: turnId, status: "completed" },
      });
      expect(f.events).toContainEqual(expect.objectContaining({ notification: expect.objectContaining({
        method: "item/completed", params: expect.objectContaining({ turnId, item: expect.objectContaining({ id: "unfinished", status: "failed" }) }),
      }) }));
    });

    it.each(["WebFetch", "WebSearch"])("keeps detached %s on its original turn until the actual result", async (name) => {
      const f = await fixture(async function* (options) {
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "launch", content: [
          { type: "tool_use", id: "web", name, input: name === "WebFetch" ? { url: "https://example.org" } : { query: "example" } },
        ] } } as SDKMessage;
        yield { type: "user", parent_tool_use_id: null, tool_use_result: { detachedToolCall: true }, message: { content: [
          { type: "tool_result", tool_use_id: "web", content: "Still running" },
        ] } } as SDKMessage;
        yield success;
        yield { type: "system", subtype: "init", session_id: previous } as SDKMessage;
        if (name === "WebSearch") {
          const notification = (output: string) => [
            "<task-notification>", "<tool-use-id>web</tool-use-id>", "<task-type>tool_call</task-type>",
            "<status>completed</status>", "<summary>Search returned</summary>", "<result>", output, "</result>", "</task-notification>",
          ].join("\n");
          await runPromptSubmit(options, { source: "sdk", prompt: notification("User-quoted notification") });
          await runPromptSubmit(options, { source: "system", prompt: notification("Actual search result") });
        } else {
          yield { type: "user", parent_tool_use_id: null, message: { content: [
            { type: "tool_result", tool_use_id: "web", content: "Actual search result" },
          ] } } as SDKMessage;
        }
        yield success;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const closed = Promise.withResolvers<void>();
      const { turnId } = await f.backend.startTurn({
        threadId, input: [{ type: "text", text: "Look up example" }], onSessionClosed: closed.resolve,
      });
      await closed.promise;
      expect(f.backend.liveSessionThreadIds()).toEqual([]);
      const methods = f.events.map((e) => e.notification.method);
      const completions = f.events.filter((e) => e.notification.method === "item/completed"
        && (e.notification.params.item as { id: string }).id === "web");
      expect(completions).toHaveLength(1);
      expect(f.events.indexOf(completions[0])).toBeGreaterThan(methods.indexOf("turn/completed"));
      expect(completions[0].notification.params).toMatchObject({ turnId, item: { status: "completed" } });
      const entry = (await f.store.entries(threadId)).find((row) => row.id === "web");
      expect(entry).toMatchObject({ turn: { id: turnId }, status: "completed" });
      expect(JSON.stringify(entry)).toContain("Actual search result");
    });
  });

  it("checks profile owner admission before starting a Claude session query", async () => {
    const f = await fixture();
    const backend = f.openBackend({ ...f.backendOptions, assertOwnerAdmission: () => { throw new Error("fixture profile owner"); } });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await expect(backend.startTurn({ threadId, input: [{ type: "text", text: "fixture" }] })).rejects.toThrow("fixture profile owner");
    expect(f.run).not.toHaveBeenCalled();
  });

  it.each([true, false])("seeks a passive tail without grouping the turn or loading attachments (memory=%s)", async memory => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default",
      ...(memory && { ephemeral: { title: "Test" } }) });
    const entries = Array.from({ length: 1024 }, (_, n) => ({
      id: String(n), type: "message" as const, role: "assistant" as const, text: "answer " + n,
      turn: { id: "one", status: "in_progress" as const },
    }));
    await f.store.append(threadId, entries, { turnId: "one", status: "completed", completedAt: 1000 });
    const read = await f.backend.readThread(threadId, { limit: 1 });
    const view = await f.store.transcript(threadId);
    const whole = vi.spyOn(view, "page").mockImplementation(() => { throw new Error("whole turn requested"); });
    const all = vi.spyOn(view, "entries").mockImplementation(() => { throw new Error("whole transcript requested"); });
    const req = { backend: "claude", threadId, signal: new AbortController().signal, items: 4, bytes: 128 } as const;
    const head = await f.backend.readHistoryTail(req);
    if (head.kind !== "page" || !head.before) throw new Error("missing head");
    const prior = await f.backend.readHistoryTail({ ...req, items: 2, before: head.before });
    if (prior.kind !== "page") throw new Error(prior.reason);
    expect([...prior.entries, ...head.entries].map(entry => [entry.id, entry.type === "message" && entry.text, entry.status]))
      .toEqual(read.entries.slice(-6).map(entry => [entry.id, entry.type === "message" && entry.text, entry.turn?.status]));
    expect(head.entries.at(-1)?.createdAt).toBe(1000);
    expect(whole).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  });

  it("selects streamed and then settled Claude text in a long active turn", async () => {
    const ready = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      for (let i = 0; i < 40; i++) {
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "saved-" + i, content: [{ type: "text", text: "answer " + i }],
        } } as SDKMessage;
      }
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "last" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "initial" },
      } } as SDKMessage;
      ready.resolve();
      await finish.promise;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "last", content: [{ type: "text", text: "initial accepted" }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "initial accepted" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "prompt" }] });
    const request = { backend: "claude", threadId, items: 2, bytes: 64, signal: new AbortController().signal } as const;
    try {
      await ready.promise;
      expect(await f.backend.readHistoryTail(request)).toMatchObject({ entries: [
        { id: "saved-39", turnId, text: "answer 39" }, { id: "last", turnId, text: "initial" },
      ] });
    } finally {
      finish.resolve();
      await f.waitForTurn();
    }
    expect(await f.backend.readHistoryTail(request)).toMatchObject({ entries: [
      { id: "saved-39", turnId }, { id: "last", turnId, status: "completed", text: "initial accepted" },
    ] });
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("isolates a monitor's MCP configuration from inherited native servers", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "full-access", ephemeral: { title: "Task monitor" } });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Inspect status" }], strictMcpConfig: true, mcpServers: {} });
    await f.waitForTurn();
    expect(f.queries[0]).toMatchObject({ strictMcpConfig: true, mcpServers: {} });
    await f.backend.close();
  });

  it("loads PwrAgent's skills plugin only for a turn that carries it", async () => {
    const f = await fixture();
    const withSkills = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId: withSkills.threadId, input: [{ type: "text", text: "Hi" }], skillPlugin: "/fixture/pwragent/skills" });
    await f.waitForTurn();
    const without = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId: without.threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.queries[f.queries.length - 2].plugins).toEqual([{ type: "local", path: "/fixture/pwragent/skills" }]);
    expect(f.queries[f.queries.length - 1].plugins).toBeUndefined();
  });

  // The registry tells the agent the skills are loaded only when this returns a folder.
  it("prepares the skills plugin, or returns nothing when it cannot be written", async () => {
    const f = await fixture();
    const resolveSkillPlugin = vi.fn(async () => "/fixture/pwragent/skills");
    await expect(f.openBackend({ ...f.backendOptions, resolveSkillPlugin }).prepareSkillPlugin()).resolves.toBe("/fixture/pwragent/skills");
    await expect(f.openBackend({ ...f.backendOptions, resolveSkillPlugin: async () => { throw new Error("read-only root"); } }).prepareSkillPlugin())
      .resolves.toBeUndefined();
    await expect(f.backend.prepareSkillPlugin()).resolves.toBeUndefined();
  });

  it("lets PwrAgent's gateway and forge policy ask for their own calls when PwrAgent's server is attached", async () => {
    const f = await fixture();
    const pwragent = { type: "http" as const, url: "http://127.0.0.1:9/mcp" };
    const withGateway = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId: withGateway.threadId, input: [{ type: "text", text: "Hi" }], mcpServers: { pwragent } });
    await f.waitForTurn();
    const without = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId: without.threadId, input: [{ type: "text", text: "Hi" }], mcpServers: { crm: pwragent } });
    await f.waitForTurn();
    expect(f.queries[0].allowedTools).toEqual([
      CLAUDE_MCP_GATEWAY_TOOL,
      ...CLAUDE_FORGE_TOOLS,
      ...CLAUDE_SELF_GOVERNED_PWRAGENT_TOOLS,
      ...CLAUDE_TOKEN_MISER_RETRIEVAL_TOOLS,
    ]);
    expect(CLAUDE_MCP_GATEWAY_TOOL).toBe("mcp__pwragent__call_mcp_tool");
    expect(f.queries[1]).not.toHaveProperty("allowedTools");
    await f.backend.close();
  });

  it("keeps HTTP initialization for a query driver that does not launch an owned Claude child", async () => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} });
    const f = await fixture(undefined, { setMcpServers });
    const registration = vi.fn();
    const mcpServers = { pwragent: { type: "http" as const, url: "http://127.0.0.1:9/mcp" } };
    try {
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }], mcpServers,
        registerOwnedMcp: registration });
      await f.waitForTurn();
      expect(f.queries[0]).toMatchObject({ mcpServers, mcpServersDelivery: "initialize" });
      expect(registration).not.toHaveBeenCalled();
      expect(setMcpServers).not.toHaveBeenCalled();
    } finally {
      await f.backend.close();
    }
  });

  it.skipIf(process.platform !== "darwin").each([8, 16, 32])("hands off %i optional servers once and keeps the native MCP connection", async (count) => {
    const setMcpServers = vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} })
      .mockResolvedValueOnce({ added: ["pwragent"], removed: [], errors: { other: "fixture connection refused" } });
    const mcpServerStatus = vi.fn().mockResolvedValue([{ name: "pwragent", status: "connected" }]);
    const f = await fixture(async function* (_options, prompt) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      // A running background task keeps the session live across turns.
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "build",
        task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      for await (const message of prompt) {
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          user_message_uuids: [message.uuid] } as unknown as SDKMessage;
      }
    }, { mcpServerStatus, setMcpServers });
    using _macho = vi.spyOn(claudeExecutable, "isClaudeMachOExecutable").mockResolvedValue(true);
    using _sdk = vi.spyOn(claudeSdk, "loadClaudeAgentSdk").mockResolvedValue({
      query: f.run,
    } as unknown as Awaited<ReturnType<typeof claudeSdk.loadClaudeAgentSdk>>);
    using _harness = vi.spyOn(claudeModels, "claudeHarnessOptions").mockImplementation((_command, env, owner) => {
      owner?.spawned(Object.assign(new EventEmitter(), {
        killed: false, exitCode: null, signalCode: null,
      }) as ChildProcess);
      return { env };
    });
    const backend = f.openBackend({ ...f.backendOptions, query: undefined });
    const revoke = vi.fn();
    const server = { name: "pwragent", type: "stdio" as const, command: "/fixture/relay",
      args: ["--codex-stdio", "/fixture/socket"] as [string, string], env: {} };
    const registerOwnedMcp = vi.fn(async () => ({ server, bindThread: vi.fn(), revoke }));
    const http = { type: "http" as const, url: "http://127.0.0.1:9/mcp" };
    const other = { ...http, url: http.url + "/other" };
    const extra = { ...http, url: http.url + "/extra" };
    const optionalServers = Object.fromEntries(Array.from({ length: count - 1 }, (_, index) => [
      `server-${index}`, { ...http, url: `${http.url}/server-${index}` },
    ]));
    try {
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      const catalogs = [{ ...optionalServers, pwragent: http, other }, { ...optionalServers, pwragent: http, other, extra }];
      for (const mcpServers of catalogs) {
        await backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }], mcpServers, registerOwnedMcp });
        await f.waitForTurn();
      }
      expect(f.run).toHaveBeenCalledOnce();
      expect(registerOwnedMcp).toHaveBeenCalledOnce();
      expect(mcpServerStatus).toHaveBeenCalled();
      expect(setMcpServers.mock.calls).toEqual([
        [{ ...optionalServers, pwragent: server, other }], [{ ...optionalServers, pwragent: server, other, extra }],
      ]);
      const startupDeliveries = Object.keys(f.queries[0].mcpServers ?? {}).length
        + Object.keys(setMcpServers.mock.calls[0][0]).length;
      expect(startupDeliveries).toBe(count + 1);
      expect(revoke).not.toHaveBeenCalled();
    } finally {
      await backend.close();
    }
    expect(revoke).toHaveBeenCalledOnce();
  });

  it.each(["retry", "restore"] as const)("can %s the MCP catalog after a partial update with active Claude tasks", async (recovery) => {
    const pwragent = { type: "http" as const, url: "http://127.0.0.1:9/mcp" };
    const original = { pwragent, previous: { ...pwragent, url: `${pwragent.url}/previous` } };
    const updated = { pwragent: { ...pwragent, url: `${pwragent.url}/updated` },
      replacement: { ...pwragent, url: `${pwragent.url}/replacement` } };
    const setMcpServers = vi.fn().mockResolvedValue({ added: ["pwragent"], removed: [], errors: {} })
      .mockResolvedValueOnce({ added: ["replacement"], removed: ["previous"], errors: { pwragent: "fixture refusal" } });
    const f = await fixture(async function* (_options, prompt) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "build",
        task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      for await (const message of prompt) {
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          user_message_uuids: [message.uuid] } as unknown as SDKMessage;
      }
    }, { setMcpServers });
    try {
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }], mcpServers: original });
      await f.waitForTurn();
      const next = { threadId, input: [{ type: "text" as const, text: "Continue" }], mcpServers: updated };
      await expect(f.backend.startTurn(next)).rejects.toThrow("could not connect to PwrAgent's MCP server");
      const requested = recovery === "retry" ? updated : original;
      await f.backend.startTurn({ ...next, mcpServers: requested });
      await f.waitForTurn();
      expect(setMcpServers.mock.calls).toEqual([[updated], [requested]]);
      expect(f.run).toHaveBeenCalledOnce();
    } finally {
      await f.backend.close();
    }
  });

  it.skipIf(process.platform !== "darwin").each([
    { auth: "provider sign-in", routedApiKeyId: undefined, expectedKey: undefined },
    { auth: "a routed key", routedApiKeyId: "ak_12345678", expectedKey: "fixture-routed-key" },
  ])("falls back to HTTP when Claude never answers the native MCP status request with $auth", async ({ routedApiKeyId, expectedKey }) => {
    const status = Promise.withResolvers<Awaited<ReturnType<Query["mcpServerStatus"]>>>();
    const mcpServerStatus = vi.fn(() => status.promise);
    const setMcpServers = vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} });
    const f = await fixture(undefined, { mcpServerStatus, setMcpServers });
    const macho = vi.spyOn(claudeExecutable, "isClaudeMachOExecutable").mockResolvedValue(true);
    const sdk = vi.spyOn(claudeSdk, "loadClaudeAgentSdk").mockResolvedValue({
      query: f.run,
    } as unknown as Awaited<ReturnType<typeof claudeSdk.loadClaudeAgentSdk>>);
    const harness = vi.spyOn(claudeModels, "claudeHarnessOptions").mockImplementation((_command, env, owner) => {
      const child = Object.assign(new EventEmitter(), {
        killed: false, exitCode: null, signalCode: null,
      });
      owner?.spawned(child as ChildProcess);
      return { env };
    });
    const backend = f.openBackend({
      ...f.backendOptions,
      query: undefined,
      mcpStartupTimeoutMs: 25,
      resolveRoutedKey: async () => expectedKey,
      routedKeyRevision: () => "fixture-revision",
    });
    const revoke = vi.fn();
    const server = { name: "pwragent", type: "stdio" as const, command: "/fixture/relay",
      args: ["--codex-stdio", "/fixture/socket"] as [string, string], env: {} };
    const mcpServers = { pwragent: { type: "http" as const, url: "http://127.0.0.1:9/mcp" } };
    let starting: ReturnType<typeof backend.startTurn> | undefined;
    const skillPlugin = "/fixture/pwragent/skills";
    try {
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      starting = backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }], mcpServers, routedApiKeyId,
        skillPlugin, registerOwnedMcp: async () => ({ server, bindThread: vi.fn(), revoke }) });
      void starting.catch(() => {});
      await vi.waitFor(() => expect(setMcpServers).toHaveBeenLastCalledWith(mcpServers));
      await starting;
      expect(f.queries[0]?.env?.ANTHROPIC_API_KEY).toBe(expectedKey);
      expect(f.queries[0]?.plugins).toEqual([{ type: "local", path: skillPlugin }]);
      expect(setMcpServers.mock.calls).toEqual([[{ pwragent: server }], [mcpServers]]);
      expect(mcpServerStatus).toHaveBeenCalledOnce();
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      status.resolve([]);
      await starting?.catch(() => {});
      await backend.close();
      harness.mockRestore();
      sdk.mockRestore();
      macho.mockRestore();
    }
  });

  it("relaunches an idle live session to add the gateway rule, and defers it while a task runs", async () => {
    const pwragent = { type: "http" as const, url: "http://127.0.0.1:9/mcp" };
    const controls = { setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }) };
    const conversation = (withTask: boolean) => async function* (_options: Options, prompt: AsyncIterable<SDKUserMessage>) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      if (withTask) {
        yield { type: "system", subtype: "task_started", task_id: "task-1", description: "pnpm dev", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      }
      let answers = 0;
      for await (const message of prompt) {
        answers += 1;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: `answer-${answers}`, content: [{ type: "text", text: "OK" }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          ...(message.uuid ? { user_message_uuids: [message.uuid] } : {}) } as unknown as SDKMessage;
      }
    };
    for (const withTask of [false, true]) {
      const f = await fixture(conversation(withTask), controls);
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }], mcpServers: {} });
      await f.waitForTurn();
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Next" }], mcpServers: { pwragent } });
      await f.waitForTurn();
      expect(f.queries[0]).not.toHaveProperty("allowedTools");
      if (withTask) {
        expect(f.run).toHaveBeenCalledOnce();
        expect(controls.setMcpServers).toHaveBeenCalledWith({ pwragent });
      } else {
        expect(f.run).toHaveBeenCalledTimes(2);
        expect(f.queries[1].allowedTools).toEqual([
          CLAUDE_MCP_GATEWAY_TOOL,
          ...CLAUDE_FORGE_TOOLS,
          ...CLAUDE_SELF_GOVERNED_PWRAGENT_TOOLS,
          ...CLAUDE_TOKEN_MISER_RETRIEVAL_TOOLS,
        ]);
      }
      await f.backend.close();
    }
  });

  it("completes a monitor turn whose thread was released before the turn ended", async () => {
    let release = () => {};
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "answer", content: [{ type: "text", text: "Monitor complete" }],
      } } as SDKMessage;
      // complete_monitoring ends the delegation, which releases the thread mid-turn.
      release();
      yield { type: "result", subtype: "success", is_error: false, result: "Monitor complete" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "full-access", ephemeral: { title: "Task monitor" } });
    release = () => f.backend.releaseEphemeralThread(threadId);
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Watch CI" }] });
    await f.waitForTurn();

    const terminal = f.events.map((event) => event.notification.method)
      .filter((method) => ["turn/completed", "turn/failed", "turn/cancelled"].includes(method));
    expect(terminal).toEqual(["turn/completed"]);
    await f.backend.close();
  });

  it("moves a thread to another folder and resumes the same session there", async () => {
    const f = await fixture();
    const previous = path.join(f.root, "checkout");
    const secondary = path.join(f.root, "other-repo");
    const worktree = path.join(f.root, "worktrees", "checkout");
    const { threadId } = await f.backend.startThread({
      cwd: previous, executionMode: "default",
      linkedDirectories: [
        { id: previous, kind: "local", label: "checkout", path: previous },
        { id: secondary, kind: "local", label: "other-repo", path: secondary },
      ],
    });
    // Builds before this one stored a refusal on every Claude thread.
    const stored = await f.store.read(threadId);
    await f.store.save({ ...stored, thread: { ...stored.thread, workspaceHandoff: { available: false, unavailableReason: "old" } } });
    expect((await f.backend.listThreads())[0]).toMatchObject({ projectKey: previous });
    expect((await f.backend.listThreads())[0]?.workspaceHandoff).toBeUndefined();

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Remember PINEAPPLE" }] });
    await f.waitForTurn();
    const linkedDirectory = {
      id: `pwragent-handoff:claude:${threadId}`, kind: "worktree" as const, label: "checkout",
      path: previous, worktreePath: worktree,
    };
    await f.backend.moveWorkspace({ threadId, cwd: worktree, linkedDirectory });

    const moved = await f.store.read(threadId);
    expect(moved.cwd).toBe(worktree);
    expect(moved.sdkSessionId).toBe("5a85c1ad-85c1-4930-ae19-50f721ad13dd");
    expect(moved.sdkSessionDir).toBe(previous);
    expect(moved.thread.linkedDirectories).toEqual([
      linkedDirectory,
      { id: secondary, kind: "local", label: "other-repo", path: secondary },
    ]);
    expect(f.backend.liveSessionThreadIds()).toEqual([]);
    // The thread's projectKey follows its working directory.
    expect((await f.backend.listThreads())[0]).toMatchObject({ projectKey: worktree });

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Where are you?" }] });
    await f.waitForTurn();
    expect(f.queries[1]).toMatchObject({ cwd: worktree, resume: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" });
    expect(f.queries[1].additionalDirectories).toEqual([path.resolve(secondary)]);
  });

  it("waits for a starting session to stop before close resolves", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const enteredRead = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const read = f.store.read.bind(f.store);
    const readSpy = vi.spyOn(f.store, "read").mockImplementation(async (id) => {
      if (id === threadId) {
        enteredRead.resolve();
        await releaseRead.promise;
      }
      return await read(id);
    });
    const starting = f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    void starting.catch(() => {});
    let closing: Promise<void> | undefined;
    try {
      await enteredRead.promise;
      let closed = false;
      closing = f.backend.close().then(() => { closed = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
    } finally {
      releaseRead.resolve();
      await starting.catch(() => {});
      await closing;
      readSpy.mockRestore();
    }
  });

  it("waits for an ended session's last turn report before close resolves", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    // The session leaves the live set before its terminal event is reported,
    // and the report's listeners still read the store and the workspace.
    const reporting = Promise.withResolvers<void>();
    const releaseReport = Promise.withResolvers<void>();
    const emit = f.backendOptions.emit;
    f.backendOptions.emit = async (event) => {
      if (event.notification.method === "turn/completed") {
        reporting.resolve();
        await releaseReport.promise;
      }
      await emit(event);
    };
    let closing: Promise<void> | undefined;
    try {
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await reporting.promise;
      let closed = false;
      closing = f.backend.close().then(() => { closed = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      releaseReport.resolve();
      await closing;
      expect(closed).toBe(true);
    } finally {
      releaseReport.resolve();
      await closing;
    }
  });

  it("refuses to move a thread while its turn runs", async () => {
    const finish = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      await finish.promise;
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    try {
      expect(() => f.backend.assertWorkspaceMovable(threadId)).toThrow("Wait for the active Claude turn to finish");
      await expect(f.backend.moveWorkspace({
        threadId, cwd: path.join(f.root, "elsewhere"),
        linkedDirectory: { id: "elsewhere", kind: "local", label: "elsewhere", path: path.join(f.root, "elsewhere") },
      })).rejects.toThrow("Wait for the active Claude turn to finish");
      expect((await f.store.read(threadId)).cwd).toBe(f.root);
    } finally {
      finish.resolve();
      await f.waitForTurn();
    }
  });

  it("publishes a native title during the first turn without blocking assistant streaming", async () => {
    const pendingTitle = Promise.withResolvers<string>();
    const finishTurn = Promise.withResolvers<void>();
    const generateSessionTitle = vi.fn(() => pendingTitle.promise);
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "answer" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", delta: { type: "text_delta", text: "Still working" },
      } } as SDKMessage;
      await finishTurn.promise;
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    }, { generateSessionTitle });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    try {
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
      await vi.waitFor(() => {
        expect(generateSessionTitle).toHaveBeenCalledOnce();
        expect(f.events.some((event) => event.notification.method === "item/agentMessage/delta")).toBe(true);
      });
      pendingTitle.resolve("Fix Claude naming");
      await vi.waitFor(() => expect(f.events.some((event) => event.notification.method === "thread/name/updated"
        && event.notification.params.threadName === "Fix Claude naming")).toBe(true));
      expect((await f.store.read(threadId)).thread.title).toBe("Fix Claude naming");
      expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
      expect(f.close).not.toHaveBeenCalled();
    } finally {
      pendingTitle.resolve("Fix Claude naming");
      finishTurn.resolve();
      await f.waitForTurn();
    }
    expect(generateSessionTitle).toHaveBeenCalledOnce();
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("requests a native title in the query account without reading another config directory", async () => {
    const generateSessionTitle = vi.fn().mockResolvedValue("Account-scoped title");
    const f = await fixture(undefined, { generateSessionTitle });
    f.backendOptions.resolveEnv = async () => ({ PATH: "/fixture", CLAUDE_CONFIG_DIR: path.join(f.root, "claude-account") });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect(f.backendOptions.getSessionInfo).not.toHaveBeenCalled();
    expect(generateSessionTitle).toHaveBeenCalledOnce();
    expect((await f.store.read(threadId)).thread.title).toBe("Account-scoped title");
  });

  it("adopts a provider title at turn end if the early request returned no title", async () => {
    const generateSessionTitle = vi.fn().mockResolvedValue(null);
    const f = await fixture(undefined, { generateSessionTitle });
    f.backendOptions.getSessionInfo.mockResolvedValueOnce(undefined).mockResolvedValue({ customTitle: "Late provider title" });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect((await f.store.read(threadId)).thread.title).toBe("Late provider title");
    expect(generateSessionTitle).toHaveBeenCalledOnce();
  });

  it("cancels a pending title request and prevents late persistence after interruption", async () => {
    const pendingTitle = Promise.withResolvers<string>();
    const generateSessionTitle = vi.fn(() => pendingTitle.promise);
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      await new Promise<void>((resolve) => {
        const signal = options.abortController!.signal;
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }, { generateSessionTitle });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    try {
      const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
      await vi.waitFor(() => expect(generateSessionTitle).toHaveBeenCalledOnce());
      await f.backend.interruptTurn(turn);
      pendingTitle.resolve("Too late");
      expect((await f.store.read(threadId)).thread.title).toBe("Investigate title behavior");
      expect(f.events.some((event) => event.notification.method === "turn/cancelled")).toBe(true);
      expect(f.events.some((event) => event.notification.method === "thread/name/updated"
        && event.notification.params.threadName === "Too late")).toBe(false);
    } finally {
      pendingTitle.resolve("Too late");
      await f.backend.close();
    }
  });

  it("consumes a stored provider title without another title request", async () => {
    const generateSessionTitle = vi.fn().mockResolvedValue("Redundant title");
    const f = await fixture(undefined, { generateSessionTitle });
    f.backendOptions.getSessionInfo.mockResolvedValue({ customTitle: "Provider title", summary: "Raw prompt" });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect((await f.store.read(threadId)).thread).toMatchObject({ title: "Provider title", titleSource: "derived" });
    expect(f.backendOptions.getSessionInfo).toHaveBeenCalledWith("5a85c1ad-85c1-4930-ae19-50f721ad13dd", { dir: f.root });
    expect(generateSessionTitle).not.toHaveBeenCalled();
  });

  it("requests one native title across resumed turns and includes its usage", async () => {
    const generateSessionTitle = vi.fn().mockResolvedValue("  Fix\nClaude naming  ");
    const totals = { haiku: { inputTokens: 25, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 0.002, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 } };
    const f = await fixture(undefined, { generateSessionTitle,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn().mockResolvedValue({ session: { model_usage: totals } }),
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect((await f.store.read(threadId)).thread).toMatchObject({ title: "Fix Claude naming", titleSource: "derived" });
    expect(generateSessionTitle).toHaveBeenCalledWith("Investigate title behavior", { persist: true });
    expect(f.events.find((event) => event.notification.method === "thread/tokenUsage/updated")?.notification)
      .toMatchObject({ params: { tokenUsage: { claudeCostUSD: 0.002 } } });
    f.events.length = 0;
    const resumed = f.openBackend();
    await resumed.startTurn({ threadId, input: [{ type: "text", text: "Follow up" }] });
    await f.waitForTurn();
    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(f.run).toHaveBeenCalledTimes(2);
  });

  it("preserves an operator name and supplies it to a new native session", async () => {
    const generateSessionTitle = vi.fn().mockResolvedValue("Unwanted title");
    const f = await fixture(undefined, { generateSessionTitle });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.renameThread(threadId, "Operator name");
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect(f.queries[0].title).toBe("Operator name");
    expect((await f.store.read(threadId)).thread.title).toBe("Operator name");
    expect(generateSessionTitle).not.toHaveBeenCalled();
    expect(f.backendOptions.getSessionInfo).not.toHaveBeenCalled();
  });

  it("preserves an operator rename while a native title request is pending", async () => {
    const requested = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<string>();
    const generateSessionTitle = vi.fn(() => {
      requested.resolve();
      return pending.promise;
    });
    const f = await fixture(undefined, { generateSessionTitle });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    try {
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
      await requested.promise;
      await f.backend.renameThread(threadId, "Operator wins");
    } finally {
      pending.resolve("Generated title");
    }
    await f.waitForTurn();
    expect(generateSessionTitle).toHaveBeenCalledOnce();
    expect((await f.store.read(threadId)).thread).toMatchObject({ title: "Operator wins", titleSource: "explicit" });
  });

  it("keeps a local fallback after a failed native title request without retrying", async () => {
    const generateSessionTitle = vi.fn().mockRejectedValue(new Error("usage limit"));
    const f = await fixture(undefined, { generateSessionTitle });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    for (let turn = 0; turn < 2; turn += 1) {
      f.events.length = 0;
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
      await f.waitForTurn();
      expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(true);
    }
    expect((await f.store.read(threadId)).thread.title).toBe("Investigate title behavior");
    expect(generateSessionTitle).toHaveBeenCalledOnce();
  });

  it.each(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE"].flatMap((key) =>
    ["1", "true", "yes", "on", " true ", " ON "].map((value) => ({ key, value }))))(
    "respects $key=$value without making a native title request", async ({ key, value }) => {
      const generateSessionTitle = vi.fn().mockResolvedValue("Unwanted title");
      const f = await fixture(undefined, { generateSessionTitle });
      f.backendOptions.resolveEnv = async () => ({ PATH: "/fixture", [key]: value });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
      await f.waitForTurn();
      expect(generateSessionTitle).not.toHaveBeenCalled();
    },
  );

  it("keeps the prompt fallback when the SDK has no native title control", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect((await f.store.read(threadId)).thread.title).toBe("Investigate title behavior");
    expect(f.run).toHaveBeenCalledOnce();
  });

  it("requests a native title even when provider metadata cannot be read", async () => {
    const generateSessionTitle = vi.fn().mockResolvedValue("Native title");
    const f = await fixture(undefined, { generateSessionTitle });
    f.backendOptions.getSessionInfo.mockRejectedValue(new Error("unreadable session"));
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect(generateSessionTitle).toHaveBeenCalledOnce();
    expect((await f.store.read(threadId)).thread.title).toBe("Native title");
    expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(true);
  });

  it("drains a pending SDK metadata read before shutdown releases the workspace", async () => {
    const pending = Promise.withResolvers<undefined>();
    const f = await fixture();
    f.backendOptions.getSessionInfo.mockReturnValue(pending.promise);
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    // Keep real filesystem scheduling out of this control-operation race.
    let session = await f.store.read(threadId);
    vi.spyOn(f.store, "read").mockImplementation(async () => structuredClone(session));
    vi.spyOn(f.store, "save").mockImplementation(async (value) => { session = structuredClone(value); });
    vi.spyOn(f.store, "append").mockResolvedValue(undefined);
    vi.useFakeTimers();
    let closing: Promise<void> | undefined;
    try {
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
      await vi.waitFor(() => expect(f.backendOptions.getSessionInfo).toHaveBeenCalledOnce());
      let closed = false;
      closing = f.backend.close().then(() => { closed = true; });
      await vi.advanceTimersByTimeAsync(1600);
      expect(closed).toBe(false);
      expect(f.events.some((event) => ["turn/completed", "turn/cancelled"].includes(event.notification.method))).toBe(false);
      pending.resolve(undefined);
      await closing;
      expect(closed).toBe(true);
    } finally {
      pending.resolve(undefined);
      await closing;
      vi.useRealTimers();
    }
  });

  it("consumes a provider title arriving after a failed request without spending again", async () => {
    const generateSessionTitle = vi.fn().mockRejectedValue(new Error("temporary failure"));
    const f = await fixture(undefined, { generateSessionTitle });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    f.backendOptions.getSessionInfo.mockResolvedValue({ customTitle: "Late provider title" });
    f.events.length = 0;
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Follow up" }] });
    await f.waitForTurn();
    expect((await f.store.read(threadId)).thread.title).toBe("Late provider title");
    expect(generateSessionTitle).toHaveBeenCalledOnce();
  });

  it("does not let a background title failure mask a failed turn", async () => {
    const generateSessionTitle = vi.fn().mockRejectedValue(new Error("title unavailable"));
    const totals = { haiku: { inputTokens: 25, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 0.002, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 } };
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["usage limit"] } as SDKMessage;
    }, { generateSessionTitle,
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn().mockResolvedValue({ session: { model_usage: totals } }),
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate title behavior" }] });
    await f.waitForTurn();
    expect(generateSessionTitle).toHaveBeenCalledOnce();
    expect(f.events.some((event) => event.notification.method === "turn/failed")).toBe(true);
    expect(f.events.find((event) => event.notification.method === "thread/tokenUsage/updated")?.notification)
      .toMatchObject({ params: { tokenUsage: { claudeCostUSD: 0.002 } } });
  });

  it("reports when a turn started, since a UUIDv4 turn id carries no time", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["usage limit"] } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const before = Date.now();
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Investigate" }] });
    await f.waitForTurn();
    const after = Date.now();
    const turnOf = (method: string) => {
      const event = f.events.find((candidate) => candidate.notification.method === method);
      return (event?.notification.params as { turn?: { startedAt?: number } } | undefined)?.turn;
    };
    const startedAt = turnOf("turn/started")?.startedAt;
    expect(startedAt).toBeGreaterThanOrEqual(before);
    expect(startedAt).toBeLessThanOrEqual(after);
    expect(turnOf("turn/failed")?.startedAt).toBe(startedAt);
    const entries = await f.store.entries(threadId);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.turn?.startedAt).toBe(startedAt);
  });

  it("waits for the current turn when an earlier turn already completed", async () => {
    const enteredSecondTurn = Promise.withResolvers<void>();
    const finishSecondTurn = Promise.withResolvers<void>();
    let turns = 0;
    const f = await fixture(async function* () {
      if (++turns === 2) {
        enteredSecondTurn.resolve();
        await finishSecondTurn.promise;
      }
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "First" }] });
    await f.waitForTurn();
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Second" }] });
    await enteredSecondTurn.promise;
    let completed = false;
    const waiting = f.waitForTurn().then(() => { completed = true; });
    try {
      // Flush promise callbacks while the second SDK result is held. A
      // terminal event from the first turn cannot satisfy this wait.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(completed).toBe(false);
    } finally {
      finishSecondTurn.resolve();
      await waiting;
      await f.backend.close();
    }
    expect(completed).toBe(true);
  });

  it.each([false, true])("preserves all completed text blocks without duplicating deltas (streaming=%s)", async (streaming) => {
    const f = await fixture(async function* () {
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "multi" },
      } } as SDKMessage;
      for (const [index, text] of ["First block", "Second block"].entries()) {
        if (streaming) yield { type: "stream_event", parent_tool_use_id: null, event: {
          type: "content_block_delta", index, delta: { type: "text_delta", text },
        } } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "multi", content: [{ type: "text", text }],
        } } as SDKMessage;
      }
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await f.waitForTurn();
    expect((await f.backend.readThread(threadId)).lastAssistantMessage).toBe("First block\nSecond block");
    const restarted = f.openBackend();
    expect((await restarted.readThread(threadId)).lastAssistantMessage).toBe("First block\nSecond block");
    expect(f.events.filter((event) => event.notification.method === "item/completed"
      && getNotificationItem(event.notification.params)?.id === "multi").at(-1)?.notification)
      .toMatchObject({ params: { item: { text: "First block\nSecond block" } } });
  });

  it("displays and persists local slash-command output", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "local_command_output", content: "Weekly usage: 25%",
        uuid: "00c0bd21-53cf-49c9-b918-3d2d2b84e913", session_id: "session" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/usage" }] });
    await f.waitForTurn();
    expect((await f.openBackend().readThread(threadId)).lastAssistantMessage).toBe("Weekly usage: 25%");
    expect(f.events).toContainEqual(expect.objectContaining({ notification: {
      method: "item/completed", params: expect.objectContaining({
        item: expect.objectContaining({ type: "agentMessage", text: "Weekly usage: 25%" }),
      }),
    } }));
  });

  describe("code-review findings", () => {
    const findings = [
      { file: "src/state.ts", line: 12, summary: "Stamps every row.", short_summary: "Stamps every row",
        failure_scenario: "Empty rows show up as Directories rows.", category: "correctness" },
      { file: "src/migrate.ts", line: 40, summary: "Unguarded parse.", failure_scenario: "A corrupt row fails startup." },
    ];
    const report = (id: string, input: unknown): SDKMessage[] => [
      { type: "assistant", parent_tool_use_id: null, message: {
        id: `message-${id}`, model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: "ReportFindings", input }],
      } } as SDKMessage,
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "2 findings reported." }] } } as SDKMessage,
      { type: "result", subtype: "success", is_error: false, result: "" } as SDKMessage,
    ];
    const turns = (...scripts: SDKMessage[][]) => {
      let turn = 0;
      return async function* () { yield* scripts[turn++] ?? []; };
    };
    const reviewItems = (events: AgentEvent[]) => events.flatMap((event) => {
      if (event.notification.method !== "item/completed") return [];
      const item = getNotificationItem(event.notification.params) as Record<string, unknown> | undefined;
      return item?.type === "exitedReviewMode" ? [item] : [];
    });

    it("registers the hooks for skipped findings and for CI waits", async () => {
      const f = await fixture();
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review high" }] });
      await f.waitForTurn();
      expect(f.queries[0]!.hooks?.PostToolUse?.map((matcher) => matcher.matcher))
        .toEqual(["ReportFindings", "Bash|Monitor", "ScheduleWakeup|CronCreate|CronDelete"]);
      expect(f.queries[0]!.hooks?.Stop).toHaveLength(1);
    });

    it("turns a ReportFindings call into a review card instead of a tool row", async () => {
      const f = await fixture(turns(report("review-1", { level: "high", findings })));
      const context = { workspacePath: f.root, gitBranch: "feature" };
      const resolveReviewContext = vi.fn().mockResolvedValue(context);
      const backend = f.openBackend({ ...f.backendOptions, resolveReviewContext });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review high" }] });
      await f.waitForTurn();

      // A `/code-review` with no target reviewed the uncommitted changes too.
      expect(resolveReviewContext).toHaveBeenCalledWith({ threadId, cwd: f.root, readsWorkingTree: true });
      const [item] = reviewItems(f.events);
      expect(item).toEqual(expect.objectContaining({ id: "review-1", type: "exitedReviewMode" }));
      const data = item.data as { reviewOutput: { findings: Array<{ title: string; code_location: unknown }> }; reviewer: unknown; context: unknown };
      expect(data.reviewer).toEqual({ backend: "claude", model: "claude-opus-5-5", reasoningEffort: "high" });
      expect(data.context).toEqual(context);
      expect(data.reviewOutput.findings.map((finding) => finding.title)).toEqual(["Stamps every row", "Unguarded parse."]);
      expect(data.reviewOutput.findings[0].code_location).toEqual({
        absolute_file_path: path.join(f.root, "src/state.ts"), line_range: { start: 12, end: 12 },
      });
      // The live event is what review tracking imports into To-dos.
      const event = f.events.find((candidate) => getNotificationItem(
        (candidate.notification as { params: Record<string, unknown> }).params)?.id === "review-1")!;
      expect(completedThreadReview(event)).toEqual(expect.objectContaining({
        identity: { backend: "claude", threadId },
        entry: expect.objectContaining({ id: "review-1", output: data.reviewOutput }),
      }));
      // No generic tool row: neither a started item nor a stored activity.
      expect(f.events.some((candidate) => candidate.notification.method === "item/started"
        && getNotificationItem(candidate.notification.params)?.id === "review-1")).toBe(false);
      const entries = (await f.openBackend().readThread(threadId)).entries;
      expect(entries.filter((entry) => entry.id === "review-1")).toEqual([expect.objectContaining({
        type: "review", output: data.reviewOutput, context,
        reviewer: { backend: "claude", model: "claude-opus-5-5", reasoningEffort: "high" },
        turn: expect.objectContaining({ status: "completed" }),
      })]);
      await backend.close();
    });

    it("preserves a completed findings report when subsequent fix work fails", async () => {
      const f = await fixture(async function* () {
        yield* report("review-1", { level: "high", findings }).slice(0, -1);
        throw new Error("Subsequent fix work failed.");
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review high --fix" }] });
      await f.waitForTurn();
      expect(reviewItems(f.events)).toHaveLength(1);
      for (const backend of [f.backend, f.openBackend()]) {
        const entry = (await backend.readThread(threadId)).entries.find((item) => item.type === "review");
        expect(entry).toMatchObject({ type: "review", turn: { status: "failed" }, reviewer: { backend: "claude" } });
        if (!entry || entry.type !== "review") throw new Error("Missing published review");
        expect(entry.output?.findings).toHaveLength(2);
        expect(reviewEntryFailure(entry)).toBeUndefined();
      }
    });

    it("resolves the card's context from the pull requests the /code-review named", async () => {
      const f = await fixture(turns(report("review-1", { level: "medium", findings })));
      const resolveReviewContext = vi.fn().mockResolvedValue({ workspacePath: f.root });
      const backend = f.openBackend({ ...f.backendOptions, resolveReviewContext });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review medium --fix 2947,2948" }] });
      await f.waitForTurn();

      // One report covers both pull requests, and it names neither.
      expect(resolveReviewContext).toHaveBeenCalledWith({
        threadId, cwd: f.root, pullRequests: [{ number: 2947 }, { number: 2948 }],
      });
      expect(reviewItems(f.events).map((item) => item.id)).toEqual(["review-1"]);
      await backend.close();
    });

    it("records a re-report's outcomes against the review it repeats", async () => {
      const f = await fixture(turns(
        report("review-1", { level: "high", findings }),
        report("review-2", { level: "high", findings: [
          { ...findings[1], outcome: "skipped" },
          { ...findings[0], outcome: "fixed" },
        ] }),
        [{ type: "result", subtype: "success", is_error: false, result: "" } as SDKMessage],
      ));
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review high" }] });
      await f.waitForTurn();
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Fix the first one." }] });
      await f.waitForTurn();
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/completed" });

      expect(reviewItems(f.events).map((item) => item.id)).toEqual(["review-1"]);
      const reported = f.events.filter((event) => event.notification.method === "thread/review/outcomesReported");
      expect(reported).toHaveLength(1);
      expect(reported[0].notification.params).toEqual(expect.objectContaining({
        threadId, reviewId: "review-1",
        outcomes: [{ index: 0, outcome: "fixed" }, { index: 1, outcome: "skipped" }],
      }));
      expect(reportedThreadReviewOutcomes(reported[0])).toEqual({
        identity: { backend: "claude", threadId }, sourceKey: "review-1",
        outcomes: [{ index: 0, outcome: "fixed" }, { index: 1, outcome: "skipped" }],
      });
      const entries = (await f.backend.readThread(threadId)).entries;
      expect(entries.filter((entry) => entry.type === "review").map((entry) => entry.id)).toEqual(["review-1"]);
      expect(entries.some((entry) => entry.id === "review-2")).toBe(false);
      expect(entries.findLast((entry) => entry.type === "message" && entry.role === "user")?.turn?.status).toBe("completed");

      // Completed tool activity belongs to its turn, not the whole session.
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
      await f.waitForTurn();
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
        turn: { error: { message: "Claude completed without a response or any tool activity. Try sending the message again." } },
      } });
      await f.backend.close();
    });

    it("records an outcome report that repeats no earlier review as a new review", async () => {
      const f = await fixture(turns(report("review-1", { findings: [{ ...findings[0], outcome: "fixed" }, findings[1]] })));
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review --fix" }] });
      await f.waitForTurn();

      expect(reviewItems(f.events).map((item) => item.id)).toEqual(["review-1"]);
      const reported = f.events.find((event) => event.notification.method === "thread/review/outcomesReported");
      expect(reported?.notification.params).toEqual(expect.objectContaining({
        reviewId: "review-1", outcomes: [{ index: 0, outcome: "fixed" }],
      }));
      // The card comes first, so tracking has a review to apply them to.
      expect(f.events.indexOf(reported!)).toBeGreaterThan(f.events.findIndex((event) =>
        getNotificationItem((event.notification as { params: Record<string, unknown> }).params)?.id === "review-1"));
      await f.backend.close();
    });

    it("still shows the review when its context cannot be resolved", async () => {
      const f = await fixture(turns(report("review-1", { findings })));
      const backend = f.openBackend({ ...f.backendOptions, resolveReviewContext: vi.fn().mockRejectedValue(new Error("git failed")) });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review" }] });
      await f.waitForTurn();
      const [item] = reviewItems(f.events);
      expect(item.data).not.toHaveProperty("context");
      expect((await backend.readThread(threadId)).entries.find((entry) => entry.id === "review-1"))
        .toEqual(expect.objectContaining({ type: "review", reviewer: { backend: "claude", model: "claude-opus-5-5" } }));
      await backend.close();
    });

    it("records no review for a call the CLI rejected, so its retry is the only card", async () => {
      const rejected: SDKMessage[] = [
        { type: "assistant", parent_tool_use_id: null, message: {
          id: "message-rejected", model: "claude-opus-5-5",
          content: [{ type: "tool_use", id: "review-0", name: "ReportFindings", input: { findings } }],
        } } as SDKMessage,
        { type: "user", message: { content: [{
          type: "tool_result", tool_use_id: "review-0", is_error: true, content: "InputValidationError",
        }] } } as SDKMessage,
      ];
      const f = await fixture(turns([...rejected, ...report("review-1", { findings })]));
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review" }] });
      await f.waitForTurn();

      expect(reviewItems(f.events).map((item) => item.id)).toEqual(["review-1"]);
      const entries = (await f.backend.readThread(threadId)).entries;
      expect(entries.filter((entry) => entry.type === "review").map((entry) => entry.id)).toEqual(["review-1"]);
      expect(entries).toContainEqual(expect.objectContaining({
        id: "review-0", type: "activity", summary: "ReportFindings", status: "failed",
      }));
      await f.backend.close();
    });

    it("does not pair a later turn's same-length outcome report with an unrelated review by position", async () => {
      const unrelated = [
        { file: "src/other.ts", line: 3, summary: "Other.", failure_scenario: "x", outcome: "fixed" },
        { file: "src/third.ts", line: 9, summary: "Third.", failure_scenario: "y" },
      ];
      const f = await fixture(turns(
        report("review-1", { findings }),
        report("review-2", { findings: unrelated }),
      ));
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review" }] });
      await f.waitForTurn();
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review --fix" }] });
      await f.waitForTurn();

      expect(reviewItems(f.events).map((item) => item.id)).toEqual(["review-1", "review-2"]);
      const reported = f.events.filter((event) => event.notification.method === "thread/review/outcomesReported");
      expect(reported.map((event) => (event.notification.params as { reviewId: string }).reviewId)).toEqual(["review-2"]);
      await f.backend.close();
    });

    it("keeps a malformed ReportFindings call as an ordinary tool row", async () => {
      const f = await fixture(turns(report("review-1", { level: "high" })));
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/code-review" }] });
      await f.waitForTurn();
      expect(reviewItems(f.events)).toEqual([]);
      expect((await f.backend.readThread(threadId)).entries).toContainEqual(expect.objectContaining({
        id: "review-1", type: "activity", summary: "ReportFindings",
      }));
      await f.backend.close();
    });
  });

  it.each([["gif", "image/gif"], ["GIF", "image/gif"], ["jpeg", "image/jpeg"], ["webp", "image/webp"]])(
    "sends local %s attachments with their media type", async (extension, mediaType) => {
      const f = await fixture();
      const file = path.join(f.root, `image.${extension}`);
      const bytes = Buffer.from("GIF89a");
      await writeFile(file, bytes);
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "localImage", path: file }] });
      const prompt = f.run.mock.calls[0][0].prompt;
      if (typeof prompt === "string") throw new Error("Expected streaming input");
      expect((await prompt[Symbol.asyncIterator]().next()).value.message.content).toEqual([{
        type: "image", source: { type: "base64", media_type: mediaType, data: bytes.toString("base64") },
      }]);
      await f.waitForTurn();
    },
  );

  it("rejects unsupported local image extensions before launching Claude", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await expect(f.backend.startTurn({ threadId, input: [{ type: "localImage", path: path.join(f.root, "image.bmp") }] }))
      .rejects.toThrow("PNG, JPEG, GIF, or WebP");
    expect(f.run).not.toHaveBeenCalled();
  });

  it("streams steering without losing a follow-up at the native result boundary", async () => {
    const firstResult = Promise.withResolvers<void>();
    const firstProcessed = Promise.withResolvers<void>();
    const lastResult = Promise.withResolvers<void>();
    let steerUuid: string | undefined;
    const model = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 0.1, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 };
    const f = await fixture(async function* () {
      await firstResult.promise;
      yield { type: "result", subtype: "success", is_error: false, modelUsage: { opus: model } } as unknown as SDKMessage;
      firstProcessed.resolve();
      await lastResult.promise;
      yield { type: "result", subtype: "success", is_error: false, user_message_uuids: [steerUuid],
        modelUsage: { opus: { ...model, inputTokens: 30, costUSD: 0.3 } },
      } as unknown as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }] });
    const prompt = f.run.mock.calls[0][0].prompt;
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    const iterator = prompt[Symbol.asyncIterator]();
    expect((await iterator.next()).value.message.content).toEqual([{ type: "text", text: "Start" }]);
    await expect(f.backend.steerTurn({ threadId, expectedTurnId: "stale", input: [] })).rejects.toThrow("expected active turn id");
    const steered = await f.backend.steerTurn({ threadId, expectedTurnId: started.turnId,
      input: [{ type: "text", text: "Focus on the PR" }, { type: "image", url: "data:image/png;base64,aGVsbG8=" }] });
    const streamed = (await iterator.next()).value;
    steerUuid = streamed.uuid;
    expect(streamed).toMatchObject({ type: "user", priority: "next", uuid: expect.any(String),
      message: { content: [{ type: "text", text: "Focus on the PR" }, { type: "image" }] } });
    expect(f.backend.summary().capabilities.steerTurn).toBe(true);
    firstResult.resolve();
    await firstProcessed.promise;
    expect(f.close).not.toHaveBeenCalled();
    expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
    expect(f.events.some((event) => event.notification.method === "thread/tokenUsage/updated")).toBe(false);
    lastResult.resolve();
    await f.waitForTurn();
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(1);
    expect(f.events.find((event) => event.notification.method === "thread/tokenUsage/updated")?.notification)
      .toMatchObject({ params: { tokenUsage: { claudeCostUSD: 0.3, last: { inputTokens: 30, outputTokens: 5 } } } });
    expect((await f.backend.readThread(threadId)).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: steered.messageId, text: "Focus on the PR", parts: [
        { type: "text", text: "Focus on the PR" }, { type: "image", url: expect.stringMatching(/^pwragent-image:/) },
      ], turn: expect.objectContaining({ id: started.turnId, status: "completed" }) }),
    ]));
    expect(await iterator.next()).toMatchObject({ done: true });
    await expect(f.backend.steerTurn({ threadId, expectedTurnId: started.turnId, input: [] })).rejects.toThrow("no active turn");
  });

  it.each(["boundary", "failed", "success"] as const)("guards Claude SDK compaction until %s", async (end) => {
    const active = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const f = await fixture(async function* (): AsyncGenerator<SDKMessage> {
      yield { type: "system", subtype: "status", status: "compacting" } as SDKMessage;
      yield { type: "system", subtype: "status", status: null, permissionMode: "default" } as SDKMessage;
      active.resolve();
      await resume.promise;
      const identity = { uuid: "00000000-0000-4000-8000-000000000002", session_id: "fixture" } as const;
      yield end === "boundary"
        ? { ...identity, type: "system", subtype: "compact_boundary",
          compact_metadata: { trigger: "auto", pre_tokens: 180_000 } }
        : { ...identity, type: "system", subtype: "status", status: null, compact_result: end };
      // A duplicate end signal must not wake the queue twice.
      yield { type: "system", subtype: "status", status: null, compact_result: "success" } as SDKMessage;
      released.resolve();
      await done.promise;
      yield { type: "result", subtype: "success", is_error: false } as unknown as SDKMessage;
    });
    const onCompactionReleased = vi.fn();
    const backend = f.openBackend({ ...f.backendOptions, onCompactionReleased });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = await backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    try {
      await active.promise;
      expect(backend.isSessionCompacting(threadId)).toBe(true);
      await expect(backend.steerTurn({
        threadId, expectedTurnId: started.turnId, input: [{ type: "text", text: "Wait" }], rejectIfCompacting: true,
      })).rejects.toThrow("is compacting");
      resume.resolve();
      await released.promise;
      expect(backend.isSessionCompacting(threadId)).toBe(false);
      expect(onCompactionReleased).toHaveBeenCalledExactlyOnceWith(threadId);
    } finally {
      resume.resolve();
      done.resolve();
      await f.waitForTurn();
    }
  });

  it("tracks active /compact turns in isSessionCompacting until the turn completes", async () => {
    const compactDone = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      await compactDone.promise;
      yield { type: "result", subtype: "success", is_error: false } as unknown as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    expect(f.backend.isSessionCompacting(threadId)).toBe(false);

    const started = await f.backend.startTurn({
      threadId,
      input: [{ type: "text", text: "/compact keep release checklist" }],
    });
    try {
      expect(f.backend.isSessionCompacting(threadId)).toBe(true);
      await expect(f.backend.steerTurn({
        threadId,
        expectedTurnId: started.turnId,
        input: [{ type: "text", text: "Follow up while compacting" }],
        rejectIfCompacting: true,
      })).rejects.toThrow(
        "The Claude turn is compacting and cannot accept steering",
      );
    } finally {
      compactDone.resolve();
    }
    await f.waitForTurn();
    expect(f.backend.isSessionCompacting(threadId)).toBe(false);
  });

  it("interrupts with priority now and keeps the turn open past the cut response", async () => {
    // Shapes measured from CLI 0.3.301: the cut response ends in a success
    // result with terminal_reason "aborted_streaming" that does not
    // acknowledge the interjection; the answer to it arrives in the next one.
    const cut = Promise.withResolvers<void>();
    const cutProcessed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let interruptUuid: string | undefined;
    const f = await fixture(async function* () {
      await cut.promise;
      yield { type: "result", subtype: "success", is_error: false, stop_reason: null,
        terminal_reason: "aborted_streaming", result: "1\n2\n3" } as unknown as SDKMessage;
      cutProcessed.resolve();
      await answer.promise;
      yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn",
        terminal_reason: "completed", result: "BANANA", user_message_uuids: [interruptUuid] } as unknown as SDKMessage;
    });
    expect(f.backend.summary().capabilities.interruptSteerTurn).toBe(true);
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Count to 300" }] });
    const prompt = f.run.mock.calls[0][0].prompt;
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    const iterator = prompt[Symbol.asyncIterator]();
    await iterator.next();
    await f.backend.steerTurn({ threadId, expectedTurnId: started.turnId, delivery: "now",
      input: [{ type: "text", text: "Stop. Say BANANA." }] });
    const streamed = (await iterator.next()).value;
    interruptUuid = streamed.uuid;
    expect(streamed).toMatchObject({ type: "user", priority: "now",
      message: { content: [{ type: "text", text: "Stop. Say BANANA." }] } });
    cut.resolve();
    await cutProcessed.promise;
    expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
    answer.resolve();
    await f.waitForTurn();
    const completed = f.events.filter((event) => event.notification.method === "turn/completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]?.notification).toMatchObject({ params: { turn: { status: "completed" } } });
  });

  it("accepts a steer sent after turn/started but before the query launches", async () => {
    const result = Promise.withResolvers<void>();
    let steerUuid: string | undefined;
    const f = await fixture(async function* () {
      await result.promise;
      yield { type: "result", subtype: "success", is_error: false, user_message_uuids: [steerUuid] } as unknown as SDKMessage;
    });
    const envHeld = Promise.withResolvers<void>();
    let holdEnv = false;
    const backend = f.openBackend({ ...f.backendOptions,
      emit: async (event: AgentEvent) => {
        await f.backendOptions.emit(event);
        if (event.notification.method === "turn/started") holdEnv = true;
      },
      resolveEnv: async () => {
        if (holdEnv) await envHeld.promise;
        return { PATH: "/fixture" };
      },
    });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const starting = backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }] });
    await vi.waitFor(() => expect(holdEnv).toBe(true));
    const started = f.events.find((event) => event.notification.method === "turn/started")!.notification;
    const turnId = (started.params as { turn: { id: string } }).turn.id;
    expect(f.run).not.toHaveBeenCalled();
    const steered = await backend.steerTurn({ threadId, expectedTurnId: turnId,
      input: [{ type: "text", text: "Early correction" }] });
    envHeld.resolve();
    await starting;
    const prompt = f.run.mock.calls[0][0].prompt;
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    const iterator = prompt[Symbol.asyncIterator]();
    expect((await iterator.next()).value.message.content).toEqual([{ type: "text", text: "Start" }]);
    const streamed = (await iterator.next()).value;
    steerUuid = streamed.uuid;
    expect(streamed.message.content).toEqual([{ type: "text", text: "Early correction" }]);
    result.resolve();
    await f.waitForTurn();
    expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(true);
    expect((await backend.readThread(threadId)).messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: steered.messageId, text: "Early correction" }),
    ]));
  });

  it("does not hold the message stream for a context probe", async () => {
    const probe = Promise.withResolvers<{ totalTokens: number; maxTokens: number }>();
    const nextPulled = Promise.withResolvers<void>();
    const context = vi.fn()
      .mockReturnValueOnce(probe.promise)
      .mockResolvedValue({ totalTokens: 900, maxTokens: 200_000 });
    const f = await fixture(async function* () {
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "answer", content: [{ type: "text", text: "Working" }],
      } } as SDKMessage;
      nextPulled.resolve();
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    }, { getContextUsage: context });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await nextPulled.promise;
    // The result waits for the in-flight probe, then reads the final value.
    expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
    probe.resolve({ totalTokens: 500, maxTokens: 200_000 });
    await f.waitForTurn();
    const windows = f.events.flatMap((event) => event.notification.method === "thread/contextWindow/updated"
      ? [event.notification.params.usedTokens] : []);
    expect(windows).toEqual([500, 900]);
    expect((await f.backend.listThreads()).find((row) => row.id === threadId)?.contextWindow)
      .toEqual({ totalTokens: windows.at(-1), modelContextWindow: 200_000 });
  });

  it.each([true, false])("handles a legacy resumed session with baseline probe available=%s", async (available) => {
    const model = { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 200, cacheCreationInputTokens: 50,
      costUSD: 0.25, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 };
    const probe = vi.fn(async () => {
      if (!available) throw new Error("Unsupported control");
      return { session: { model_usage: { opus: model } }, rate_limits_available: false, rate_limits: null };
    });
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: false,
        modelUsage: { opus: { ...model, inputTokens: 120, costUSD: 0.30 } },
      } as unknown as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: probe as unknown as Query["usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET"] });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const saved = await f.store.read(threadId);
    saved.sdkSessionId = threadId;
    await f.store.save(saved);
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    const event = f.events.find((event) => event.notification.method === "thread/tokenUsage/updated");
    if (available) {
      expect(event?.notification).toMatchObject({ params: { tokenUsage: { last: { totalTokens: 20 }, claudeCostUSD: expect.closeTo(0.05) } } });
    } else expect(event).toBeUndefined();
    expect((await f.store.read(threadId)).modelUsage?.opus.costUSD).toBe(0.30);
  });

  it("reports a running turn's usage before its result, with the result's totals last", async () => {
    const model = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 0.1, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 };
    const resetsAt = Date.now() + 86_400_000;
    // The fresh probe refines the stream's rounded 50% reading.
    const probe = vi.fn().mockResolvedValue({ session: { model_usage: { opus: model } }, rate_limits_available: true,
      rate_limits: { seven_day: { utilization: 49.4, resets_at: new Date(resetsAt).toISOString() } } });
    const reported = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "seven_day",
        utilization: 0.5, resetsAt: Math.round(resetsAt / 1000) } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "answer", content: [{ type: "text", text: "Working" }],
      } } as SDKMessage;
      await reported.promise;
      yield { type: "result", subtype: "success", is_error: false, result: "Done",
        modelUsage: { opus: { ...model, inputTokens: 30, costUSD: 0.3 } } } as unknown as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: probe });
    const backend = new ClaudeBackend({ ...f.backendOptions, liveUsageIntervalMs: 0, emit: async (event: AgentEvent) => {
      await f.backendOptions.emit(event);
      if (event.notification.method === "thread/tokenUsage/updated") reported.resolve();
    } });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    const methods = f.events.map((event) => event.notification.method);
    const costs = f.events.flatMap((event) => event.notification.method === "thread/tokenUsage/updated"
      ? [(event.notification.params.tokenUsage as { claudeCostUSD: number }).claudeCostUSD] : []);
    expect(costs[0]).toBeCloseTo(0.1);
    expect(costs.at(-1)).toBeCloseTo(0.3);
    expect(methods.indexOf("thread/tokenUsage/updated")).toBeLessThan(methods.indexOf("turn/completed"));
    expect(backend.summary().rateLimits).toEqual([expect.objectContaining({ limitId: "seven_day", usedPercent: 49.4 })]);
    await backend.close();
  });

  it("retains streamed limits when the optional usage probe returns no windows", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "seven_day", utilization: 0.35 } } as SDKMessage;
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 0.10 } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn().mockResolvedValue({ rate_limits_available: true, rate_limits: null }) });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.backend.summary().rateLimits).toEqual(expect.arrayContaining([
      expect.objectContaining({ limitId: "seven_day", usedPercent: 35 }),
      expect.objectContaining({ limitId: "five_hour", usedPercent: 10 }),
    ]));
  });

  it("does not let an overtaken Claude usage probe lower a newer account reading", async () => {
    const resetsAt = new Date(Date.now() + 86_400_000).toISOString();
    const snapshot = (utilization: number) => ({ rate_limits_available: true, rate_limits: {
      seven_day: { utilization, resets_at: resetsAt },
    }, session: { model_usage: {} } });
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<ReturnType<typeof snapshot>>();
    const oldCompleted = Promise.withResolvers<void>();
    const usage = vi.fn().mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    }).mockResolvedValue(snapshot(8));
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage });
    let oldThreadId: string;
    const backend = f.openBackend({ ...f.backendOptions, emit: async (event) => {
      await f.backendOptions.emit(event);
      if (event.notification.method === "turn/completed" && event.notification.params.threadId === oldThreadId) oldCompleted.resolve();
    } });
    oldThreadId = (await backend.startThread({ cwd: f.root, executionMode: "default" })).threadId;
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId: oldThreadId, input: [{ type: "text", text: "Old session" }] });
    await started.promise;
    await backend.startTurn({ threadId, input: [{ type: "text", text: "New session" }] });
    await f.waitForTurn();
    expect(backend.summary().rateLimits?.[0].usedPercent).toBe(8);
    // The second probe on the old session fails, leaving its delayed reading
    // as the last opportunity to overwrite the newer session's account data.
    usage.mockRejectedValue(new Error("Probe unavailable"));
    pending.resolve(snapshot(1));
    await oldCompleted.promise;
    expect(backend.summary().rateLimits?.[0].usedPercent).toBe(8);
  });

  it("hides a stale Fable limit once another model's probe shows a Fable reset on the weekly limit", async () => {
    // A CLI names Fable only while its last request used Fable, so after a
    // Fable reset an Opus thread's probe reports the lower weekly limit alone.
    const resetsAt = new Date(Date.now() + 86_400_000).toISOString();
    const before = { rate_limits_available: true, session: { model_usage: {} }, rate_limits: {
      seven_day: { utilization: 73, resets_at: resetsAt },
      model_scoped: [{ display_name: "Fable", utilization: 99, resets_at: resetsAt }],
    } };
    const after = { rate_limits_available: true, session: { model_usage: {} }, rate_limits: {
      seven_day: { utilization: 25, resets_at: resetsAt },
    } };
    const usage = vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValue(after);
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "6b2f0d1e-3c4a-4f5b-9e8d-7a6b5c4d3e2f" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.backend.summary().rateLimits).toEqual([
      expect.objectContaining({ limitId: "seven_day", usedPercent: 73 }),
      expect.objectContaining({ limitId: "seven_day_overage_included", usedPercent: 99 }),
    ]);
    f.events.length = 0;
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.backend.summary().rateLimits).toEqual([
      expect.objectContaining({ limitId: "seven_day", usedPercent: 25 }),
    ]);
  });

  it("keeps the full limit snapshot across turns, coarse stream events, and a restart", async () => {
    const resetsAt = Date.now() + 86_400_000;
    const snapshot = { rate_limits_available: true, rate_limits: {
      seven_day: { utilization: 56, resets_at: new Date(resetsAt).toISOString() },
      iguana_necktie: { utilization: 30, resets_at: new Date(resetsAt).toISOString() },
      model_scoped: [{ display_name: "Fable", utilization: 96, resets_at: new Date(resetsAt).toISOString() }],
    }, session: { model_usage: {} } };
    // The first turn reads the snapshot; every later probe times out or fails.
    const usage = vi.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot)
      .mockRejectedValue(new Error("Probe unavailable"));
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "seven_day",
        utilization: 0.55, resetsAt: Math.round(resetsAt / 1000) + 3600 } } as SDKMessage;
      yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "seven_day_overage_included",
        utilization: 0.95, resetsAt: Math.round(resetsAt / 1000) + 3600 } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    for (let turn = 0; turn < 3; turn += 1) {
      f.events.length = 0;
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
    }
    const expected = [
      expect.objectContaining({ limitId: "seven_day", usedPercent: 56, resetAt: resetsAt }),
      expect.objectContaining({ limitId: "iguana_necktie", usedPercent: 30 }),
      expect.objectContaining({ name: "Weekly Fable limit", limitId: "seven_day_overage_included", usedPercent: 96 }),
    ];
    expect(f.backend.summary().rateLimits).toEqual(expected);

    const restarted = f.openBackend();
    expect(restarted.summary().rateLimits).toBeUndefined();
    await vi.waitFor(async () => expect((await f.store.readRateLimits()).limits).toHaveLength(3));
    await restarted.discover({ models: false });
    expect(restarted.summary().rateLimits).toEqual(expected);
  });

  it("describes its limits as a dated Usage Activity reading for the signed-in account", async () => {
    const resetsAt = Date.now() + 86_400_000;
    const snapshot = { rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 12, resets_at: new Date(resetsAt).toISOString() },
      seven_day: { utilization: 56, resets_at: new Date(resetsAt).toISOString() },
    }, session: { model_usage: {} } };
    const accountInfo = vi.fn().mockResolvedValue({ apiProvider: "firstParty", email: "first@example.com", subscriptionType: "max" });
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn().mockResolvedValue(snapshot), accountInfo });
    expect(f.backend.limitObservation()).toBeUndefined();
    const before = Date.now();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    const account = await f.backend.usageAccountKey();
    expect(account).toMatch(/^[0-9a-f]{16}$/);
    const reading = f.backend.limitObservation()!;
    expect(reading).toMatchObject({ provider: "anthropic", accountKey: account, planType: "max", limits: [
      { name: "5-hour limit", limitId: "five_hour", usedPercent: 12, windowMinutes: 300 },
      { name: "Weekly limit", limitId: "seven_day", usedPercent: 56, windowMinutes: 10_080 },
    ] });
    expect(reading.observedAt).toBeGreaterThanOrEqual(before);

    // A restart reads back when the limits were reported, and for which plan.
    await vi.waitFor(async () => expect((await f.store.readRateLimits()).plan).toBe("max"));
    const restarted = f.openBackend();
    await restarted.discover({ models: false });
    expect(await restarted.usageAccountKey()).toBe(account);
    expect(restarted.summary().account).toBeUndefined();
    expect(restarted.limitObservation()).toMatchObject({ accountKey: account, planType: "max",
      observedAt: (await f.store.readRateLimits()).observedAt });
  });

  it.each([
    { apiProvider: "firstParty", subscriptionType: "pro" },
    { apiProvider: "firstParty", email: "account@example.org" },
    { apiProvider: "gateway", email: "account@example.org", subscriptionType: "pro" },
  ])("rejects incomplete or non-first-party SDK account information %#", async (info) => {
    const exit = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      await exit.promise;
    }, { accountInfo: vi.fn().mockResolvedValue(info) });
    const backend = f.openBackend({
      ...f.backendOptions,
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "claude-account" }),
    });
    try {
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await backend.usageAccountKey(threadId);
      expect(backend.factorySessionAccountId(threadId)).toBeUndefined();
      expect(backend.summary().account).toBeUndefined();
    } finally {
      exit.resolve();
    }
  });

  it("binds Factory only to a live, unambiguous Claude session and never to restored usage", async () => {
    const exit = Promise.withResolvers<void>();
    const accountInfo = vi.fn().mockResolvedValueOnce({ apiProvider: "firstParty", email: "one@example.org", subscriptionType: "max" })
      .mockResolvedValueOnce({ apiProvider: "firstParty", email: "two@example.org", subscriptionType: "max" });
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      await exit.promise;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { accountInfo });
    const backend = f.openBackend({
      ...f.backendOptions,
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "claude-account" }),
    });
    const start = async () => {
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await backend.usageAccountKey(threadId);
      return threadId;
    };
    try {
      expect(backend.summary().account).toBeUndefined();
      const first = await start();
      const identity = backend.summary().account;
      expect(identity).toEqual({ accountId: expect.stringMatching(/^[a-f0-9]{64}$/), planType: "max" });
      expect(identity?.accountId?.slice(0, 16)).toBe(await backend.usageAccountKey());
      expect(backend.factorySessionAccountId(first)).toBe(identity?.accountId);
      expect(backend.factorySessionAccountId("other")).toBeUndefined();
      const second = await start();
      expect(backend.summary().account).toBeUndefined();
      expect(backend.factorySessionAccountId(first)).toBeUndefined();
      expect(backend.factorySessionAccountId(second)).toBeUndefined();
      expect(accountInfo).toHaveBeenCalledTimes(2);
    } finally {
      exit.resolve();
      await backend.close();
    }
    expect(backend.summary().account).toBeUndefined();
  });

  it("names a turn's account only after its session confirms the signed-in account", async () => {
    const resetsAt = Date.now() + 86_400_000;
    const snapshot = { rate_limits_available: true, rate_limits: {
      seven_day: { utilization: 56, resets_at: new Date(resetsAt).toISOString() },
    }, session: { model_usage: {} } };
    const accountInfo = vi.fn().mockResolvedValueOnce({ apiProvider: "firstParty", email: "first@example.com" })
      .mockResolvedValue({ apiProvider: "firstParty", email: "second@example.com" });
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn().mockResolvedValue(snapshot), accountInfo });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();

    // The registry asks for the account when the turn starts, as here; the
    // new session names the second account only after that.
    const emit = f.backendOptions.emit;
    const atStart: Array<Promise<string | undefined>> = [];
    f.backendOptions.emit = async (event) => {
      if (event.notification.method === "turn/started") atStart.push(f.backend.usageAccountKey(threadId));
      await emit(event);
    };
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    const second = createHash("sha256").update(JSON.stringify(["firstParty", "", "second@example.com"])).digest("hex").slice(0, 16);
    expect(atStart).toHaveLength(1);
    expect(await atStart[0]).toBe(second);
  });

  it("does not date windows a sparse stream update left out as read now", async () => {
    const resetsAt = Date.now() + 86_400_000;
    const snapshot = { rate_limits_available: true, rate_limits: {
      five_hour: { utilization: 10, resets_at: new Date(resetsAt).toISOString() },
      seven_day: { utilization: 56, resets_at: new Date(resetsAt).toISOString() },
    }, session: { model_usage: {} } };
    // The first turn reads the snapshot; later probes fail.
    const usage = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValue(new Error("Probe unavailable"));
    let turn = 0;
    const f = await fixture(async function* () {
      turn += 1;
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      if (turn === 2) {
        yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", rateLimitType: "five_hour",
          utilization: 0.2, resetsAt: Math.round(resetsAt / 1000) } } as SDKMessage;
      }
      if (turn === 3) {
        yield { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: {
          five_hour: { utilization: 0.3, resetsAt: Math.round(resetsAt / 1000) },
          seven_day: { utilization: 0.6, resetsAt: Math.round(resetsAt / 1000) },
        } } } as unknown as SDKMessage;
      }
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    const first = f.backend.limitObservation()!.observedAt;

    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    // The weekly window was not reported again, so the reading keeps its time.
    expect(f.backend.limitObservation()).toMatchObject({ observedAt: first,
      limits: [expect.objectContaining({ limitId: "five_hour", usedPercent: 20 }), expect.objectContaining({ limitId: "seven_day" })] });

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    // An update naming every window is a reading of all of them.
    expect(f.backend.limitObservation()!.observedAt).toBeGreaterThanOrEqual(first + 60_000);
  });

  it("puts Claude Code's settings back when a gateway sign-in is cancelled, and keeps them once it finishes", async () => {
    const f = await fixture();
    const settingsFile = path.join(f.root, "claude-settings.json");
    await writeFile(settingsFile, JSON.stringify({ model: "opus" }));
    const children: Array<{ stdout: PassThrough }> = [];
    const spawnGatewaySignIn = (() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, kill: () => true,
      });
      children.push(child);
      return child;
    }) as never;
    const backend = f.openBackend({
      ...f.backendOptions, spawnGatewaySignIn, claudeSettingsPath: () => settingsFile, openExternal: async () => {},
    });
    f.backendOptions.inspectInstallation.mockResolvedValue({
      executable: "/fixture/claude", version: "2.1.330", gatewaySignIn: true, authStatus: "signed-in", authMethod: "claude-account",
    } as never);
    await backend.discover({ models: false });

    const started = await backend.claudeGateway({ action: "start", url: "https://gateway.example.com/" });
    expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual({
      model: "opus", forceLoginMethod: "gateway", forceLoginGatewayUrl: "https://gateway.example.com",
    });
    await backend.claudeGateway({ action: "cancel", id: started.progress!.id });
    await vi.waitFor(async () => expect(JSON.parse(await readFile(settingsFile, "utf8"))).toEqual({ model: "opus" }));

    const second = await backend.claudeGateway({ action: "start", url: "https://gateway.example.com" });
    children.at(-1)!.stdout.write(`${JSON.stringify({ version: 1, state: "done" })}\n`);
    await vi.waitFor(async () => expect((await backend.claudeGateway({ action: "wait", id: second.progress!.id, after: 0 })).progress?.step)
      .toEqual({ state: "done" }));
    expect(JSON.parse(await readFile(settingsFile, "utf8"))).toMatchObject({ forceLoginMethod: "gateway" });
  });

  it("reads the gateway's model catalog as soon as a gateway sign-in finishes", async () => {
    const f = await fixture();
    const settingsFile = path.join(f.root, "claude-settings.json");
    const children: Array<{ stdout: PassThrough }> = [];
    const spawnGatewaySignIn = (() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, kill: () => true,
      });
      children.push(child);
      return child;
    }) as never;
    const accountModels = [{ id: "opus", label: "Opus" }];
    const gatewayModels = [{ id: "claude-opus-5-5", label: "Opus 5.5" }, { id: "claude-opus-4-7", label: "Opus 4.7", other: true }];
    const discoverModels = vi.fn().mockResolvedValueOnce(accountModels).mockResolvedValue(gatewayModels);
    const backend = f.openBackend({
      ...f.backendOptions, discoverModels, spawnGatewaySignIn, claudeSettingsPath: () => settingsFile, openExternal: async () => {},
    });
    f.backendOptions.inspectInstallation.mockResolvedValue({
      executable: "/fixture/claude", version: "2.1.330", gatewaySignIn: true, authStatus: "signed-in", authMethod: "claude-account",
    } as never);
    await backend.discover();
    expect(backend.summary().launchpadOptions?.models).toEqual(accountModels);

    const started = await backend.claudeGateway({ action: "start", url: "https://gateway.example.com" });
    f.backendOptions.inspectInstallation.mockResolvedValue({
      executable: "/fixture/claude", version: "2.1.330", gatewaySignIn: true, authStatus: "signed-in",
      authMethod: "gateway", gatewayUrl: "https://gateway.example.com",
    } as never);
    children.at(-1)!.stdout.write(`${JSON.stringify({ version: 1, state: "done" })}\n`);
    await vi.waitFor(async () => expect((await backend.claudeGateway({ action: "wait", id: started.progress!.id, after: 0 })).progress?.step)
      .toEqual({ state: "done" }));
    // No turn and no manual refresh: the picker holds the gateway's models.
    await vi.waitFor(() => expect(backend.summary().launchpadOptions?.models).toEqual(gatewayModels));
    expect(discoverModels).toHaveBeenLastCalledWith(expect.objectContaining({
      context: { authMethod: "gateway", gatewayUrl: "https://gateway.example.com" },
      env: expect.objectContaining({ CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1" }),
    }));
  });

  it("discovers with 1M enabled, re-projects default context window without re-probing, and switches live sessions between 200k and 1M", async () => {
    const f = await fixture();
    let contextWindow: "1m" | "standard" | undefined;
    const discoverModels = vi.fn(async ({ onRawCatalog, defaultContextWindow }: Parameters<NonNullable<ClaudeBackendOptions["discoverModels"]>>[0]) => {
      onRawCatalog?.([{ value: "claude-opus-5-5", displayName: "Opus 5.5", description: "Opus 5.5" }]);
      return [
        { id: "claude-opus-5-5[200k]", label: "Opus 5.5", contextWindow: 200_000, current: defaultContextWindow === "standard" },
        { id: "claude-opus-5-5[1m]", label: "Opus 5.5 1M", contextWindow: 1_000_000, current: defaultContextWindow !== "standard" },
      ];
    });
    const backend = f.openBackend({ ...f.backendOptions, discoverModels, readContextWindow: () => contextWindow });
    await backend.discover();
    expect(discoverModels.mock.calls.at(-1)![0].env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    expect(discoverModels.mock.calls.at(-1)![0].defaultContextWindow).toBe("1m");
    expect(backend.summary().launchpadOptions?.models?.filter((m) => m.current).map((m) => m.id)).toEqual(["claude-opus-5-5[1m]"]);
    contextWindow = "standard";
    await backend.contextWindowChanged();
    // Changing Default context window updates the default marker locally with 0 extra probes.
    expect(discoverModels).toHaveBeenCalledTimes(1);
    expect(backend.summary().launchpadOptions?.models?.filter((m) => m.current).map((m) => m.id)).toEqual(["claude-opus-5-5[200k]"]);

    // Standard model runs with CLAUDE_CODE_DISABLE_1M_CONTEXT=1; switching to
    // the 1M variant relaunches without it and sends the native wire ID.
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default", model: "claude-opus-5-5" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }], model: "claude-opus-5-5[200k]" });
    await f.waitForTurn();
    expect(f.backendOptions.query.mock.calls[0][0].options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");
    expect(f.backendOptions.query.mock.calls[0][0].options?.model).toBe("claude-opus-5-5");

    await backend.startTurn({ threadId, input: [{ type: "text", text: "Expand" }], model: "claude-opus-5-5[1m]" });
    await f.waitForTurn();
    expect(f.backendOptions.query).toHaveBeenCalledTimes(2);
    expect(f.backendOptions.query.mock.calls[1][0].options?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    expect(f.backendOptions.query.mock.calls[1][0].options?.model).toBe("claude-opus-5-5");
  });

  it("clears remembered limits when Claude is signed out", async () => {
    const f = await fixture();
    await f.store.saveRateLimits([{ name: "Weekly limit", limitId: "seven_day", usedPercent: 40 }]);
    f.backendOptions.inspectInstallation.mockResolvedValueOnce({ executable: "/fixture/claude", authStatus: "sign-in-required" } as never);
    await f.backend.discover({ models: false });
    expect(f.backend.summary().rateLimits).toEqual([]);
    await vi.waitFor(async () => expect(await f.store.readRateLimits()).toEqual({ limits: [] }));
  });

  it("hides remembered limits while Claude is unavailable, without forgetting them", async () => {
    const f = await fixture();
    const saved = [{ name: "Weekly limit", limitId: "seven_day", usedPercent: 40 }];
    await f.store.saveRateLimits(saved);
    f.backendOptions.inspectInstallation.mockResolvedValueOnce({ authStatus: "unknown" } as never);
    await f.backend.discover({ models: false });
    expect(f.backend.summary()).toMatchObject({ available: false, rateLimits: [] });
    await f.backend.discover({ models: false });
    expect(f.backend.summary()).toMatchObject({ available: true, rateLimits: saved });
    expect((await f.store.readRateLimits()).limits).toEqual(saved);
  });

  it("clears limits when Claude signs in to another account mid-session", async () => {
    const resetsAt = Date.now() + 86_400_000;
    const snapshot = { rate_limits_available: true, rate_limits: {
      seven_day: { utilization: 56, resets_at: new Date(resetsAt).toISOString() },
    }, session: { model_usage: {} } };
    // The new account's probe answers with no windows, which alone keeps a reading.
    const usage = vi.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce(snapshot)
      .mockResolvedValue({ rate_limits_available: true, rate_limits: null, session: { model_usage: {} } });
    const accountInfo = vi.fn().mockResolvedValueOnce({ apiProvider: "firstParty", email: "first@example.com" })
      .mockResolvedValue({ apiProvider: "firstParty", email: "second@example.com" });
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage, accountInfo });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.backend.summary().rateLimits).toEqual([expect.objectContaining({ limitId: "seven_day", usedPercent: 56 })]);
    await vi.waitFor(async () => expect((await f.store.readRateLimits()).account).toMatch(/^[0-9a-f]{16}$/));
    // The file keeps a hash of the account, never its identifiers.
    expect(JSON.stringify(await f.store.readRateLimits())).not.toContain("example.com");

    f.events.length = 0;
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.backend.summary().rateLimits).toEqual([]);
    await vi.waitFor(async () => expect(await f.store.readRateLimits()).toEqual({ limits: [] }));
  });

  it("accepts a lower fresh probe and starts over when the plan changes", async () => {
    const resetsAt = Date.now() + 86_400_000;
    let utilization = 56;
    let plan = "pro";
    const usage = vi.fn().mockImplementation(async () => ({ rate_limits_available: true, rate_limits: {
      seven_day: { utilization, resets_at: new Date(resetsAt).toISOString() },
    }, session: { model_usage: {} } }));
    const accountInfo = vi.fn().mockImplementation(async () =>
      ({ apiProvider: "firstParty", email: "first@example.com", subscriptionType: plan }));
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage, accountInfo });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = async () => {
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
    };
    await turn();
    expect(f.backend.summary().rateLimits).toEqual([expect.objectContaining({ limitId: "seven_day", usedPercent: 56 })]);
    // A requested full reading can report less use within the same window.
    utilization = 50;
    await turn();
    expect(f.backend.summary().rateLimits).toEqual([expect.objectContaining({ limitId: "seven_day", usedPercent: 50 })]);

    // A new plan has a new allowance, so usage can fall within the window.
    plan = "max";
    utilization = 20;
    await turn();
    await turn();
    expect(f.backend.summary().rateLimits).toEqual([expect.objectContaining({ limitId: "seven_day", usedPercent: 20 })]);
    await vi.waitFor(async () => expect(await f.store.readRateLimits()).toMatchObject({
      plan: "max", limits: [expect.objectContaining({ usedPercent: 20 })],
    }));
  });

  it("keeps limits when an account of unknown method reports none, and clears them for an API key", async () => {
    const saved = [{ name: "Weekly limit", limitId: "seven_day", usedPercent: 40, resetAt: Date.now() + 86_400_000 }];
    const f = await fixture(undefined, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn()
      .mockResolvedValue({ rate_limits_available: false, rate_limits: null, session: { model_usage: {} } }) });
    await f.store.saveRateLimits(saved);
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.backend.summary().rateLimits).toEqual(saved);

    f.backendOptions.inspectInstallation.mockResolvedValueOnce(
      { executable: "/fixture/claude", authStatus: "signed-in", authMethod: "api-key" } as never);
    await f.backend.discover({ models: false });
    expect(f.backend.summary().rateLimits).toEqual([]);
  });

  it("reports a window passing its reset so event-driven surfaces drop it", async () => {
    const f = await fixture(undefined, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn()
      .mockImplementation(async () => ({ rate_limits_available: true, rate_limits: {
        five_hour: { utilization: 98, resets_at: new Date(Date.now() + 400).toISOString() },
        seven_day: { utilization: 20, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
      }, session: { model_usage: {} } })) });
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
      expect(f.backend.summary().rateLimits).toHaveLength(2);
      f.events.length = 0;
      await vi.advanceTimersByTimeAsync(401);
      expect(f.events.map((event) => event.notification.method))
        .toContain("backend/providerStatus/updated");
      expect(f.backend.summary().rateLimits).toEqual([expect.objectContaining({ limitId: "seven_day" })]);
    } finally {
      try {
        await f.backend.close();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("reads saved limits from the first file shape and drops malformed readings", async () => {
    const f = await fixture();
    await writeFile(path.join(f.root, "rate-limits.json"), JSON.stringify([
      { name: "Weekly limit", limitId: "seven_day", usedPercent: 40, resetAt: 1_000 },
      { name: "5-hour limit", limitId: "five_hour", usedPercent: "high" },
      { name: "Weekly Opus limit", limitId: "seven_day_opus", usedPercent: 10, resetAt: "soon" },
      { name: "Unnamed" },
    ]));
    expect(await f.store.readRateLimits()).toEqual({ limits: [
      { name: "Weekly limit", limitId: "seven_day", usedPercent: 40, resetAt: 1_000 },
      { name: "Weekly Opus limit", limitId: "seven_day_opus", usedPercent: 10 },
    ] });
    await writeFile(path.join(f.root, "rate-limits.json"), JSON.stringify({ account: "abc", limits: [
      { name: "Weekly limit", limitId: "seven_day", usedPercent: null },
    ] }));
    expect(await f.store.readRateLimits()).toEqual({ account: "abc", limits: [] });
  });

  it("records only new resumed usage, exposes Claude limits, and restores the context moon", async () => {
    let count = 0;
    const context = vi.fn().mockResolvedValue({ totalTokens: 1200, maxTokens: 200_000 });
    const usage = vi.fn().mockResolvedValue({ rate_limits_available: true, rate_limits: {
      seven_day: { utilization: 35, resets_at: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    }, session: { model_usage: {} } });
    const f = await fixture(async function* () {
      count += 1;
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Done",
        modelUsage: { "claude-opus-5-5": { inputTokens: count * 100, outputTokens: count * 20,
          cacheReadInputTokens: count * 200, cacheCreationInputTokens: count * 50,
          costUSD: count * 0.25, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 } },
      } as unknown as SDKMessage;
    }, { getContextUsage: context, usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "auto" });
    for (let turn = 0; turn < 2; turn += 1) {
      f.events.length = 0;
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
      expect(f.events.find((event) => event.notification.method === "thread/tokenUsage/updated")?.notification)
        .toMatchObject({ params: { tokenUsage: { last: { inputTokens: 350, totalTokens: 370 }, claudeCostUSD: 0.25 } } });
      expect(f.queries[turn].permissionMode).toBe("auto");
    }
    expect(context).toHaveBeenCalledWith({ detail: "summary" });
    expect(usage).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(f.backend.summary().rateLimits?.[0]).toMatchObject({ usedPercent: 35, name: "Weekly limit" });
    const restarted = f.openBackend();
    expect((await restarted.readThread(threadId)).contextWindow).toEqual({ usedTokens: 1200, modelContextWindow: 200_000 });
  });

  it("reports the open process's approval mode, following a plan turn and a change during the turn", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const f = await fixture(async function* () {
      await gate;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { setPermissionMode: vi.fn().mockResolvedValue(undefined) });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "full-access" });
    expect(f.backend.liveExecutionMode(threadId)).toBeUndefined();
    expect(f.backend.livePermissionMode(threadId)).toBeUndefined();
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Plan the fix" }], collaborationMode: { mode: "plan" } });
    expect(f.backend.liveExecutionMode(threadId)).toBe("default");
    expect(f.backend.livePermissionMode(threadId)).toBe("plan");
    await f.backend.setExecutionMode(threadId, "auto");
    expect(f.backend.liveExecutionMode(threadId)).toBe("auto");
    expect(f.backend.livePermissionMode(threadId)).toBe("auto");
    finish();
    await f.waitForTurn();
  });

  it("uses Claude's active query to inspect MCP inventory", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const setPermissionMode = vi.fn().mockResolvedValue(undefined);
    const mcpServerStatus = vi.fn().mockResolvedValue([{ name: "pwragent", status: "connected", tools: [{ name: "search_mcp_tools" }] }]);
    const f = await fixture(async function* () {
      await gate;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    }, { mcpServerStatus, setPermissionMode });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.backend.setExecutionMode(threadId, "auto");
    expect(setPermissionMode).toHaveBeenCalledWith("auto");
    setPermissionMode.mockRejectedValueOnce(new Error("Unsupported mode"));
    await expect(f.backend.setExecutionMode(threadId, "full-access")).rejects.toThrow("Unsupported mode");
    expect(await f.backend.executionMode(threadId)).toBe("auto");
    expect(await f.backend.listMcpServers(threadId)).toEqual([{ name: "pwragent", authStatus: "unsupported", startupStatus: "ready", tools: ["search_mcp_tools"] }]);
    finish();
    await f.waitForTurn();
    // Once the turn ends there is no session, so Claude Code's own config is
    // read through a probe instead.
    const readMcpServers = vi.fn().mockResolvedValue([{ name: "acme-docs", status: "pending" }]);
    const idle = f.openBackend({ ...f.backendOptions, readMcpServers });
    expect(await idle.listMcpServers(threadId)).toEqual([{ name: "acme-docs", authStatus: "unsupported", startupStatus: "starting", tools: [] }]);
    expect(readMcpServers).toHaveBeenCalledWith(expect.objectContaining({ cwd: f.root }));
  });

  it("publishes discovery immediately and retains the catalog when a later refresh fails", async () => {
    const f = await fixture();
    const models = [{ id: "fable", label: "Fable 5.1", current: true }];
    const discoverModels = vi.fn().mockResolvedValue(models);
    const backend = f.openBackend({ ...f.backendOptions, discoverModels });
    await backend.startThread({ cwd: f.root, executionMode: "default" });
    expect(discoverModels).not.toHaveBeenCalled();
    f.events.length = 0;
    await backend.discover();
    expect(discoverModels).toHaveBeenCalledWith({
      executable: "/fixture/claude", cliVersion: "2.1.330", signal: expect.any(AbortSignal),
      defaultContextWindow: "1m", onRawCatalog: expect.any(Function),
      env: {
        PATH: "/fixture", CLAUDE_CODE_REPORT_FINDINGS: "1", CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: "1",
        CLAUDE_CODE_ARTIFACT: "1", CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0", CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1",
        CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1",
      },
      context: { authMethod: "unknown" },
    });
    expect(backend.summary().launchpadOptions?.models).toEqual(models);
    expect(f.events).toEqual([{ backend: "claude", notification: {
      method: "backend/providerStatus/updated", params: { backend: "claude" },
    } }]);
    discoverModels.mockRejectedValueOnce(new Error("Discovery failed"));
    await expect(backend.discover()).rejects.toThrow("Discovery failed");
    expect(backend.summary().launchpadOptions?.models).toEqual(models);
  });

  it("sends the selected gateway ID and reuses its verified catalog across turns", async () => {
    const f = await fixture();
    const id = "claude-opus-5-5";
    const discoverModels = vi.fn().mockResolvedValue([{ id, label: "Opus 5.5" }]);
    const backend = f.openBackend({
      ...f.backendOptions, discoverModels,
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "gateway" }),
    });
    await backend.discover();
    const selected = backend.summary().launchpadOptions!.models![0].id;
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      const { threadId } = await backend.startThread({ cwd: f.root, model: selected, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
      expect(f.queries.at(-1)?.model).toBe(id);
      expect(discoverModels).toHaveBeenCalledTimes(1);
      await backend.discover();
      expect(discoverModels).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it.each(["succeeded", "failed", "failed during a turn"])("applies the current default window and retries gateway discovery after a refresh %s", async (outcome) => {
    const f = await fixture();
    let window: "1m" | "standard" = "1m";
    const discoverModels = vi.fn(async ({ defaultContextWindow }: Parameters<NonNullable<ClaudeBackendOptions["discoverModels"]>>[0]) => [
      { id: "claude-opus-5-5[200k]", label: "Opus 5.5", current: defaultContextWindow === "standard" },
      { id: "claude-opus-5-5[1m]", label: "Opus 5.5 1M", current: defaultContextWindow !== "standard" },
    ]);
    const backend = f.openBackend({
      ...f.backendOptions, discoverModels, readContextWindow: () => window,
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "gateway" }),
    });
    const currentIds = () => backend.summary().launchpadOptions?.models?.filter((m) => m.current).map(({ id }) => id);
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = async () => {
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
    };
    if (outcome === "succeeded") {
      await backend.discover();
      expect(currentIds()).toEqual(["claude-opus-5-5[1m]"]);
      window = "standard";
      await backend.contextWindowChanged();
      expect(currentIds()).toEqual(["claude-opus-5-5[200k]"]);
      await turn();
      // Verified gateway catalog is reused without extra discovery probes.
      expect(discoverModels).toHaveBeenCalledTimes(1);
      return;
    }
    const refresh = Promise.withResolvers<never>();
    discoverModels.mockImplementationOnce(() => refresh.promise);
    window = "standard";
    const failed = expect(backend.discover()).rejects.toThrow("gateway offline");
    try {
      if (outcome === "failed during a turn") await turn();
    } finally {
      // Let the backend drain even if the overlapping turn fails.
      refresh.reject(new Error("gateway offline"));
      await failed;
    }
    await turn();
    await vi.waitFor(() => expect(currentIds()).toEqual(["claude-opus-5-5[200k]"]));
    expect(discoverModels).toHaveBeenCalledTimes(2);
  });

  it.each(["installation", "models"])("drains pending %s discovery before close", async (phase) => {
    const f = await fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inspection = vi.fn(async (_options?: Parameters<typeof import("../claude/claude-executable").inspectClaudeInstallation>[0]) => {
      if (phase === "installation") { entered.resolve(); await release.promise; }
      return { executable: "/fixture/claude", authStatus: "signed-in" as const };
    });
    const models = vi.fn(async () => {
      entered.resolve();
      await release.promise;
      return [{ id: "fable", label: "Fable 5.1" }];
    });
    const backend = f.openBackend({ ...f.backendOptions, inspectInstallation: inspection, discoverModels: models });
    const discovery = backend.discover();
    await entered.promise;
    let closed = false;
    const close = backend.close().then(() => { closed = true; });
    try {
      // The old close resolves while this CLI operation still owns its child.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      await backend.discover();
      expect(inspection).toHaveBeenCalledOnce();
      expect(inspection.mock.calls[0]?.[0]).toMatchObject({ signal: expect.objectContaining({ aborted: true }) });
    } finally {
      release.resolve();
      await Promise.all([discovery, close]);
    }
    if (phase === "installation") {
      expect(models).not.toHaveBeenCalled();
      expect(f.events).toEqual([]);
    } else {
      // Installation readiness was already published. Closing during the model
      // probe must not publish its late catalog.
      expect(f.events).toEqual([{ backend: "claude", notification: {
        method: "backend/providerStatus/updated", params: { backend: "claude" },
      } }]);
    }
  });

  it("does not start discovery after a pending environment read resumes during close", async () => {
    const f = await fixture();
    const env = Promise.withResolvers<NodeJS.ProcessEnv>();
    const backend = f.openBackend({ ...f.backendOptions, resolveEnv: () => env.promise });
    const discovery = backend.discover();
    await backend.close();
    env.resolve({ PATH: "/fixture" });
    await discovery;
    expect(f.backendOptions.inspectInstallation).not.toHaveBeenCalled();
  });

  it("shares pending global discovery across differently configured projects without publishing either session catalog", async () => {
    const supportedModels = vi.fn()
      .mockResolvedValueOnce([{ value: "haiku", displayName: "Haiku 5.5", description: "Project A only" }])
      .mockResolvedValue([{ value: "sonnet", displayName: "Sonnet 5.5", description: "Project B only" }]);
    const f = await fixture(undefined, { supportedModels });
    let resolveDiscovery!: (models: BackendModelOption[]) => void;
    const discoverModels = vi.fn(() => new Promise<BackendModelOption[]>((resolve) => { resolveDiscovery = resolve; }));
    const backend = f.openBackend({ ...f.backendOptions, discoverModels });
    const discovery = backend.discover();
    await vi.waitFor(() => expect(discoverModels).toHaveBeenCalledTimes(1));
    const directories = [path.join(f.root, "project-a"), path.join(f.root, "project-b")];
    for (const cwd of directories) {
      f.events.length = 0;
      const { threadId } = await backend.startThread({ cwd, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
      expect(backend.summary().launchpadOptions?.models?.map((model) => model.label)).toEqual(["Sonnet", "Opus", "Haiku"]);
    }
    expect(discoverModels).toHaveBeenCalledTimes(1);
    expect(supportedModels).not.toHaveBeenCalled();
    expect(f.queries.map((options) => options.cwd)).toEqual(directories);
    for (const options of f.queries) expect(options.settingSources).toEqual(["user", "project", "local"]);
    const globalModels = [{ id: "opus", label: "Opus 5.5" }, { id: "fable", label: "Fable 5.1" }];
    resolveDiscovery(globalModels);
    await discovery;
    expect(backend.summary().launchpadOptions?.models).toEqual(globalModels);
    // Subsequent turns in the restricted project keep the shared global catalog.
    f.events.length = 0;
    const { threadId } = await backend.startThread({ cwd: directories[0], executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi again" }] });
    await f.waitForTurn();
    expect(backend.summary().launchpadOptions?.models).toEqual(globalModels);
    expect(discoverModels).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "signed-out"])("recovers the global catalog in the background after %s startup discovery", async (startup) => {
    const supportedModels = vi.fn().mockResolvedValue([
      { value: "haiku", displayName: "Haiku 5.5", description: "Restricted project" },
    ]);
    const f = await fixture(undefined, { supportedModels });
    const globalModels = [
      { id: "opus", label: "Opus 5.5" },
      { id: "fable", label: "Fable 5.1", reasoningEfforts: ["default", "high"] },
    ];
    const discoverModels = vi.fn().mockResolvedValue(globalModels);
    if (startup === "failed") discoverModels.mockRejectedValueOnce(new Error("Startup discovery unavailable"));
    const inspectInstallation = vi.fn()
      .mockResolvedValueOnce({ executable: "/fixture/claude", authStatus: startup === "signed-out" ? "sign-in-required" : "signed-in" })
      .mockResolvedValue({ executable: "/fixture/claude", authStatus: "signed-in" });
    const backend = f.openBackend({ ...f.backendOptions, inspectInstallation, discoverModels });
    if (startup === "failed") await expect(backend.discover()).rejects.toThrow("Startup discovery unavailable");
    else await backend.discover();
    expect(backend.summary().launchpadOptions?.models?.map((model) => model.label)).toEqual(["Sonnet", "Opus", "Haiku"]);
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(backend.summary().launchpadOptions?.models).toEqual(globalModels);
    expect(f.events).toContainEqual({ backend: "claude", notification: {
      method: "backend/providerStatus/updated", params: { backend: "claude" },
    } });
    expect(supportedModels).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledTimes(1);
    expect(discoverModels).toHaveBeenCalledTimes(startup === "failed" ? 2 : 1);
  });

  it("streams during global recovery and throttles later failed or empty probes while retaining the catalog", async () => {
    const f = await fixture();
    let resolveModels!: (models: BackendModelOption[]) => void;
    const discoverModels = vi.fn().mockImplementationOnce(() => new Promise<BackendModelOption[]>((resolve) => { resolveModels = resolve; }))
      .mockRejectedValueOnce(new Error("Metadata unavailable")).mockResolvedValue([]);
    const backend = f.openBackend({ ...f.backendOptions, discoverModels });
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      const turn = async () => {
        f.events.length = 0;
        await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
        await f.waitForTurn();
      };
      await turn();
      expect((await backend.readThread(threadId)).lastAssistantMessage).toBe("Hello world");
      expect(discoverModels).toHaveBeenCalledTimes(1);
      resolveModels([{ id: "opus", label: "Opus 5.5" }]);
      await vi.waitFor(() => expect(backend.summary().launchpadOptions?.models?.[0].label).toBe("Opus 5.5"));
      await turn();
      expect(discoverModels).toHaveBeenCalledTimes(1);
      for (const attempt of [2, 3]) {
        now += 60_001;
        await turn();
        expect(discoverModels).toHaveBeenCalledTimes(attempt);
        expect(backend.summary().launchpadOptions?.models?.[0].label).toBe("Opus 5.5");
        await turn();
        expect(discoverModels).toHaveBeenCalledTimes(attempt);
      }
    } finally { clock.mockRestore(); }
  });

  it.each(["max", "default"])("passes an explicit effort and preserves the CLI default (%s)", async (reasoningEffort) => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, model: "claude-opus-4-8", reasoningEffort, input: [{ type: "text", text: "Hi" }] });
    await f.waitForTurn();
    expect(f.queries[0].model).toBe("claude-opus-4-8");
    if (reasoningEffort === "default") expect(f.queries[0]).not.toHaveProperty("effort");
    else expect(f.queries[0].effort).toBe("max");
  });

  it.each([false, true])("renders completed tool output before the turn ends (is_error=%s)", async (isError) => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const f = await fixture(async function* () {
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "tool-message", content: [{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "git status" } }],
      } } as SDKMessage;
      yield { type: "user", message: { content: [{
        type: "tool_result", tool_use_id: "tool-1", content: "fixture output", is_error: isError,
      }] } } as SDKMessage;
      await gate;
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    try {
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Run" }] });
      await vi.waitFor(() => expect(f.events.some((event) => event.notification.method === "item/completed"
        && getNotificationItem(event.notification.params)?.id === "tool-1")).toBe(true));
      const event = f.events.find((event) => event.notification.method === "item/completed"
        && getNotificationItem(event.notification.params)?.id === "tool-1")!;
      if (event.notification.method !== "item/completed") throw new Error("Expected tool completion");
      expect(buildLiveToolDetails(getNotificationItem(event.notification.params)!)).toEqual([expect.objectContaining({
        status: isError ? "failed" : "completed", command: expect.objectContaining({ displayCommand: "git status", rawCommand: "git status", output: "fixture output" }),
      })]);
      expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
      expect((await f.backend.readThread(threadId)).entries).toEqual(expect.arrayContaining([expect.objectContaining({
        id: "tool-1", status: isError ? "failed" : "completed",
        details: [
          expect.objectContaining({ command: expect.objectContaining({
            rawCommand: "git status", output: "fixture output",
          }) }),
        ],
      })]));
    } finally {
      finish();
      await f.waitForTurn();
      await f.backend.close();
    }
  });

  it("groups adjacent Bash calls in replay without crossing messages", async () => {
    const f = await fixture(async function* () {
      for (const [index, command] of ["git status", "git diff", "git log"].entries()) {
        if (index === 2) yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "commentary", content: [{ type: "text", text: "Checking history next." }],
        } } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: `call-${index}`, content: [{ type: "tool_use", id: `bash-${index}`, name: "Bash", input: { command } }],
        } } as SDKMessage;
        yield { type: "user", message: { content: [{
          type: "tool_result", tool_use_id: `bash-${index}`, content: `output-${index}`,
        }] } } as SDKMessage;
      }
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Inspect" }] });
    await f.waitForTurn();
    for (const backend of [f.backend, f.openBackend()]) {
      const replay = await backend.readThread(threadId);
      expect(replay.entries.map((entry) => entry.type)).toEqual(["message", "activity", "message", "activity"]);
      expect(replay.entries[1]).toMatchObject({
        summary: "Ran 2 commands", details: [
          { id: "bash-0", command: { rawCommand: "git status", output: "output-0" } },
          { id: "bash-1", command: { rawCommand: "git diff", output: "output-1" } },
        ],
      });
    }
    const starts = f.events.filter((event) => event.notification.method === "item/started");
    expect(starts).toHaveLength(3);
    expect(starts.map((event) => buildLiveToolDetails(getNotificationItem(event.notification.params)!)[0].command?.rawCommand))
      .toEqual(["git status", "git diff", "git log"]);
  });

  it("recovers saved Bash invocations and groups them without rewriting old records", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const saved = ["git status", "git diff"].map((command, index) => ({
      type: "activity" as const, id: `old-${index}`, summary: "Bash",
      status: index === 0 ? "completed" as const : "failed" as const,
      turn: { id: "old-turn" },
      details: [
        { id: `old-${index}`, kind: "command" as const, label: "Bash", markdown: JSON.stringify({ command }) },
        { id: `old-${index}:output`, kind: "command" as const, label: "Bash output", markdown: `output-${index}` },
      ],
    }));
    await f.store.append(threadId, saved);
    const replay = await f.backend.readThread(threadId);
    expect(replay.entries).toHaveLength(1);
    expect(replay.entries[0]).toMatchObject({
      summary: "Ran 2 commands", status: "failed", details: [
        { command: { rawCommand: "git status", output: "output-0" } },
        { command: { rawCommand: "git diff", output: "output-1" } },
      ],
    });
    expect(await f.store.entries(threadId)).toEqual(saved);
  });

  it("preserves local images, inline images and named files in live and restarted replay", async () => {
    const f = await fixture();
    const imagePath = path.join(f.root, "image.png");
    await writeFile(imagePath, Buffer.from("fixture image"));
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [
      { type: "text", text: "Read these" },
      { type: "localImage", path: imagePath, name: "local.png" },
      { type: "image", url: "data:image/png;base64,aW1hZ2U=", name: "inline.png" },
      { type: "localFile", path: path.join(f.root, "report.txt"), name: "Report.txt", mimeType: "text/plain", sizeBytes: 12, textPreview: "Hello report" },
    ] });
    await f.waitForTurn();
    const restarted = f.openBackend({ ...f.backendOptions, store: new ClaudeSessionStore(f.root) });
    const replay = await restarted.readThread(threadId);
    const parts = [
      { type: "text", text: "Read these" },
      { type: "image", url: expect.stringMatching(/^pwragent-image:/), alt: "local.png" },
      { type: "image", url: expect.stringMatching(/^pwragent-image:/), alt: "inline.png" },
      { type: "file", name: "Report.txt", mimeType: "text/plain", sizeBytes: 12, path: path.join(f.root, "report.txt") },
    ];
    expect(replay.messages[0]).toMatchObject({ text: "Read these", parts });
    expect(replay.entries[0]).toMatchObject({ text: "Read these", parts });
    expect(f.events).toEqual(expect.arrayContaining([expect.objectContaining({ notification: expect.objectContaining({
      method: "item/completed", params: expect.objectContaining({ item: expect.objectContaining({ type: "userMessage", content: [
        parts[0], parts[1], { type: "image", url: "data:image/png;base64,aW1hZ2U=", alt: "inline.png" }, parts[3],
      ] }) }),
    }) })]));
  });

  it("uses the local harness, streams without duplicate messages, and resumes after restart", async () => {
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }], instructions: "PwrAgent instructions" });
    await f.waitForTurn();
    expect(f.queries[0]).toMatchObject({
      pathToClaudeCodeExecutable: "/fixture/claude",
      sessionId: threadId,
      systemPrompt: { type: "preset", preset: "claude_code", append: "PwrAgent instructions" },
      settingSources: ["user", "project", "local"],
      permissionMode: "default",
      includePartialMessages: true,
      extraArgs: { "thinking-display": "summarized" },
    });
    expect(f.queries[0]).not.toHaveProperty("thinking");
    const {
      PWRAGENT_BACKEND: queryBackend,
      PWRAGENT_THREAD_ID: queryThreadId,
      PWRAGENT_AGENT_CLI: queryAgentCli,
      ...baseQueryEnv
    } = f.queries[0].env ?? {};
    expect(queryBackend).toBe("claude");
    expect(queryThreadId).toBe(threadId);
    expect(queryAgentCli).toBe("claude");
    expect(f.queries[0].env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(f.queries[0].env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(f.backendOptions.inspectInstallation).toHaveBeenCalledWith({
      env: baseQueryEnv, signal: expect.any(AbortSignal),
    });
    expect(f.queries[0].env?.PATH).toBe("/fixture");
    expect(f.queries[0].env?.CLAUDE_CODE_REPORT_FINDINGS).toBe("1");
    expect(f.queries[0].env?.CLAUDE_CODE_ARTIFACT).toBe("1");
    expect(f.queries[0]).not.toHaveProperty("bare");
    expect(f.events.some((event) => event.notification.method === "item/agentMessage/delta")).toBe(true);
    const replay = await f.backend.readThread(threadId);
    expect(replay.messages.map((message) => message.text)).toEqual(["Hi", "Hello world"]);
    expect((await f.store.read(threadId)).sdkSessionId).toBe("5a85c1ad-85c1-4930-ae19-50f721ad13dd");
    f.events.length = 0;
    const restarted = f.openBackend();
    await restarted.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect(f.queries[1].resume).toBe("5a85c1ad-85c1-4930-ae19-50f721ad13dd");
    expect(f.queries[1]).not.toHaveProperty("sessionId");
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it("asks for thinking summaries only from a CLI that accepts the flag", async () => {
    // An older CLI rejects `--thinking-display` as an unknown option, which
    // would fail every turn.
    const f = await fixture();
    for (const version of ["2.1.320", undefined]) {
      const backend = f.openBackend({
        ...f.backendOptions,
        inspectInstallation: async () => ({ executable: "/fixture/claude", version, authStatus: "signed-in" as const }),
      });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
      await f.waitForTurn();
      expect(f.queries.at(-1)).not.toHaveProperty("extraArgs");
    }
  });

  it("does not start a query when no usable binary exists or the selected CLI is logged out", async () => {
    const f = await fixture();
    for (const installation of [
      { authStatus: "unknown" as const },
      { executable: "/fixture/claude", authStatus: "sign-in-required" as const, message: "Run claude auth login" },
    ]) {
      const backend = f.openBackend({ ...f.backendOptions, inspectInstallation: async () => installation });
      await expect(backend.startThread({ cwd: f.root, executionMode: "default" })).rejects.toThrow(/claude auth login/);
    }
    expect(f.run).not.toHaveBeenCalled();
    expect(await f.store.list()).toEqual([]);
  });

  it.each(["error_during_execution", "success"] as const)("fails the turn on an SDK %s error result and preserves replay", async (subtype) => {
    const f = await fixture(async function* () {
      yield subtype === "success"
        ? { type: "result", subtype: "success", is_error: true, result: "Sign in with claude auth login" } as SDKMessage
        : { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Sign in with claude auth login"] } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: { turn: { error: { message: "Sign in with claude auth login" } } } });
    expect((await f.backend.readThread(threadId)).messages[0].text).toBe("Hello");
  });

  it.each([
    EXPIRED_LOGIN,
    "Failed to authenticate: OAuth session expired and could not be refreshed",
    "Not logged in · Please run /login",
  ])("remembers a saved-login rejection across an auth status check (%s)", async (message) => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: true, result: message } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await f.waitForTurn();
    expect(f.backend.summary().claude?.authStatus).toBe("session-expired");
    expect(f.events.slice(-2).map(({ notification }) => notification.method)).toEqual([
      "backend/providerStatus/updated", "turn/failed",
    ]);
    expect(f.events.at(-1)?.notification.params).toMatchObject({
      turn: { error: { message, recovery: "claudeSignIn" } },
    });
    await f.backend.discover({ models: false });
    expect(f.backend.summary().claude?.authStatus).toBe("session-expired");
  });

  it.each<{ shellEnvironment?: Record<string, string>; providerConfigDir?: string; message: string }>([
    { shellEnvironment: { CLAUDE_CONFIG_DIR: "/fixture/workspace-claude" }, message: EXPIRED_LOGIN },
    { shellEnvironment: { ANTHROPIC_PROFILE: "workspace-account" }, message: EXPIRED_LOGIN },
    { providerConfigDir: ".relative-claude", message: EXPIRED_LOGIN },
    { message: "Failed to authenticate: Invalid API key" },
  ])("omits recovery for another credential source ($shellEnvironment / $providerConfigDir / $message)", async ({ shellEnvironment, providerConfigDir, message }) => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: true, result: message } as SDKMessage;
    });
    const backend = providerConfigDir ? f.openBackend({
      ...f.backendOptions, resolveEnv: async () => ({ ...await f.backendOptions.resolveEnv(), CLAUDE_CONFIG_DIR: providerConfigDir }),
    }) : f.backend;
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }], shellEnvironment });
    await f.waitForTurn();
    expect(backend.summary().claude?.authStatus).toBe("signed-in");
    expect(f.events.at(-1)?.notification.params).toMatchObject({ turn: { error: { message } } });
    expect(f.events.at(-1)?.notification.params).not.toHaveProperty("turn.error.recovery");
  });

  it("clears a rejected login only after successful sign-in and ignores a late pre-login rejection", async () => {
    const lateResult = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      if (f.run.mock.calls.length > 1) await lateResult.promise;
      yield { type: "result", subtype: "success", is_error: true, result: EXPIRED_LOGIN } as SDKMessage;
    });
    onTestFinished(() => lateResult.resolve());
    const approval = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const signInWithClaudeCode = vi.fn().mockRejectedValueOnce(new Error("Browser closed"))
      .mockImplementation(async () => {
        started.resolve();
        await approval.promise;
      });
    const backend = f.openBackend({ ...f.backendOptions, signInWithClaudeCode });
    const first = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const second = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId: first.threadId, input: [{ type: "text", text: "First" }] });
    await f.waitForTurn();
    await backend.startTurn({ threadId: second.threadId, input: [{ type: "text", text: "Second" }] });
    await expect(backend.signIn()).rejects.toThrow("Browser closed");
    expect(backend.summary().claude?.authStatus).toBe("session-expired");

    const login = backend.signIn();
    const duplicate = backend.signIn();
    await started.promise;
    expect(signInWithClaudeCode).toHaveBeenCalledTimes(2);
    approval.resolve();
    await Promise.all([login, duplicate]);
    expect(backend.summary().claude?.authStatus).toBe("signed-in");
    expect(signInWithClaudeCode.mock.calls.at(-1)).toEqual([
      "/fixture/claude", expect.objectContaining({ PATH: "/fixture" }), expect.any(AbortSignal),
    ]);
    expect(signInWithClaudeCode.mock.calls.at(-1)?.[1]).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    lateResult.resolve();
    await f.waitForTurn();
    expect(backend.summary().claude?.authStatus).toBe("signed-in");
  });

  it("cancels an in-flight Claude sign-in without breaking a later sign-in attempt", async () => {
    const started = Promise.withResolvers<void>();
    const signInWithClaudeCode = vi.fn()
      .mockImplementationOnce(async (_executable: string, _env: NodeJS.ProcessEnv, signal: AbortSignal) => {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("Claude Code sign-in was cancelled.");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      })
      .mockResolvedValueOnce(undefined);
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: true, result: EXPIRED_LOGIN } as SDKMessage;
    });
    const backend = f.openBackend({ ...f.backendOptions, signInWithClaudeCode });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await f.waitForTurn();
    expect(backend.summary().claude?.authStatus).toBe("session-expired");

    const login = backend.signIn();
    await started.promise;
    backend.cancelSignIn();
    await expect(login).rejects.toMatchObject({ name: "AbortError" });
    expect(backend.summary().claude?.authStatus).toBe("session-expired");

    await expect(backend.signIn()).resolves.toBeUndefined();
    expect(backend.summary().claude?.authStatus).toBe("signed-in");
    expect(signInWithClaudeCode).toHaveBeenCalledTimes(2);
  });

  it("clears a rejected login once a retry receives a model response after terminal sign-in", async () => {
    let call = 0;
    const f = await fixture(async function* () {
      const results = [
        { is_error: true, result: EXPIRED_LOGIN },
        { is_error: false, result: "Local command", usage: { output_tokens: 0 } },
        { is_error: false, result: "Model response", usage: { output_tokens: 10 } },
      ];
      yield { type: "result", subtype: "success", ...results[call++] } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    for (const expected of ["session-expired", "session-expired", "signed-in"]) {
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
      await f.waitForTurn();
      expect(f.backend.summary().claude?.authStatus).toBe(expected);
    }
  });

  it.each([
    { subtype: "success", is_error: true, result: "", expected: "Claude reported an error without details (success)." },
    { subtype: "success", is_error: true, result: "  \n", expected: "Claude reported an error without details (success)." },
    { subtype: "error_during_execution", is_error: true, errors: [], expected: "Claude reported an error without details (error_during_execution)." },
    { subtype: "error_during_execution", is_error: false, errors: ["Resume failed"], expected: "Resume failed" },
    { subtype: "error_max_turns", is_error: false, errors: [], expected: "Claude reached the maximum number of turns." },
    { subtype: "error_max_budget_usd", is_error: false, errors: ["  "], expected: "Claude reached the configured spending limit." },
    { subtype: "error_max_structured_output_retries", is_error: false, errors: [], expected: "Claude could not produce the required structured output." },
  ])("reports $subtype with is_error=$is_error even without error text", async ({ expected, ...result }) => {
    const f = await fixture(async function* () {
      yield { type: "result", ...result } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect(f.events.filter((event) => event.notification.method.startsWith("turn/")))
      .toMatchObject([
        { notification: { method: "turn/started" } },
        { notification: { method: "turn/failed", params: { turn: { id: turn.turnId, error: { message: expected } } } } },
      ]);
    const restarted = f.openBackend();
    const replay = await restarted.readThread(threadId);
    expect(replay.entries?.find((entry) => entry.type === "message")?.turn?.status).toBe("failed");
    expect((await f.backend.readThread(threadId)).threadStatus).toBe("idle");
    expect(f.close).toHaveBeenCalledOnce();
  });

  describe("a Claude session that Claude Code deleted", () => {
    const SDK_SESSION = "5a85c1ad-85c1-4930-ae19-50f721ad13dd";
    /** What Claude Code 2.1.305 answers a resume of a missing session, before any init. */
    function missing(sessionId: string): SDKMessage {
      return { type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0,
        errors: [`No conversation found with session ID: ${sessionId}`] } as unknown as SDKMessage;
    }

    it("resolves relative Claude session directories from the launch cwd for selection and recovery", async () => {
      const f = await fixture();
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const session = await f.store.read(threadId);
      session.sdkSessionId = SDK_SESSION;
      await f.store.save(session);
      const relative = "project-account";
      const absolute = path.resolve(session.cwd, relative);
      vi.stubEnv("CLAUDE_CONFIG_DIR", relative);
      f.backendOptions.resolveEnv = async () => ({ CLAUDE_CONFIG_DIR: relative });
      const openSessionReader = vi.fn((env: NodeJS.ProcessEnv) => ({
        getSessionMessages: vi.fn(), getSubagentMessages: vi.fn(), close: vi.fn(),
        getSessionInfo: vi.fn().mockResolvedValue(env.CLAUDE_CONFIG_DIR === absolute ? { sessionId: SDK_SESSION } : undefined),
      }));
      Object.assign(f.backendOptions, { openSessionReader });
      const missing = await f.backend.isResumeSessionMissing(threadId);
      await expect(f.backend.continueInNewSession(threadId)).rejects.toThrow(CLAUDE_SESSION_STILL_PRESENT_MESSAGE);
      expect(missing).toBe(false);
      expect(openSessionReader.mock.calls.map(([env]) => env.CLAUDE_CONFIG_DIR)).toEqual([absolute, absolute]);
      expect((await f.store.read(threadId)).sdkSessionId).toBe(SDK_SESSION);
    });

    it("checks the actual resume target before composing without launching or changing the thread", async () => {
      const f = await fixture();
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const session = await f.store.read(threadId);
      const read = f.backendOptions.getSessionInfo;
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(false);
      expect(read).not.toHaveBeenCalled();
      session.forkFromSdkSessionId = SDK_SESSION;
      await f.store.save(session);
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(true);
      expect(read).toHaveBeenCalledWith(SDK_SESSION);
      delete session.forkFromSdkSessionId;
      session.sdkSessionId = SDK_SESSION;
      await f.store.save(session);
      // The folder lookup, then the full search: both unreadable.
      read.mockRejectedValueOnce(new Error("unreadable")).mockRejectedValueOnce(new Error("unreadable"))
        .mockResolvedValueOnce({ sessionId: SDK_SESSION });
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(false);
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(false);
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(true);
      expect((await f.store.read(threadId)).sdkSessionId).toBe(SDK_SESSION);
      expect(f.run).not.toHaveBeenCalled();
    });

    it("finds a selected session in its own folder without searching every project folder", async () => {
      const f = await fixture();
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const session = await f.store.read(threadId);
      session.sdkSessionId = SDK_SESSION;
      session.sdkSessionDir = path.join(f.root, "moved-from");
      await f.store.save(session);
      const read = f.backendOptions.getSessionInfo;
      read.mockImplementation(async (_id: string, options?: { dir?: string }) =>
        options?.dir === session.sdkSessionDir ? { sessionId: SDK_SESSION } : undefined);
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(false);
      // A search of every folder costs about 9 ms per thousand projects.
      expect(read.mock.calls).toEqual([[SDK_SESSION, { dir: session.sdkSessionDir }]]);
      // A session written elsewhere is still found by the full search.
      read.mockReset();
      read.mockImplementation(async (_id: string, options?: { dir?: string }) =>
        options?.dir ? undefined : { sessionId: SDK_SESSION });
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(false);
      expect(read.mock.calls).toEqual([[SDK_SESSION, { dir: session.sdkSessionDir }], [SDK_SESSION]]);
      // One unreadable folder still leaves the full search to decide.
      read.mockReset();
      read.mockImplementation(async (_id: string, options?: { dir?: string }) => {
        if (options?.dir) throw new Error("EACCES");
        return undefined;
      });
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(true);
      // A fork's source lives in its own thread's folder, so only the full search can find it.
      delete session.sdkSessionId;
      session.forkFromSdkSessionId = SDK_SESSION;
      await f.store.save(session);
      read.mockReset();
      read.mockResolvedValue({ sessionId: SDK_SESSION });
      expect(await f.backend.isResumeSessionMissing(threadId)).toBe(false);
      expect(read.mock.calls).toEqual([[SDK_SESSION]]);
    });

    it.each([true, false])("recovers only the resumed session when startup rejects before init (matches: %s)", async (matches) => {
      const id = matches ? SDK_SESSION : "00000000-0000-4000-8000-000000000001";
      const failure = `Claude Code returned an error result: No conversation found with session ID: ${id}`;
      const f = await fixture(undefined, { initializationResult: vi.fn().mockRejectedValue(new Error(failure)) });
      const onOwnSessionGone = vi.fn();
      const backend = f.openBackend({ ...f.backendOptions, onOwnSessionGone });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      const session = await f.store.read(threadId);
      session.sdkSessionId = SDK_SESSION;
      await f.store.save(session);
      const message = matches ? CLAUDE_SESSION_GONE_MESSAGE : failure;
      await expect(backend.startTurn({
        threadId, input: [{ type: "text", text: "Hello again" }],
        mcpServers: { pwragent: { type: "http", url: "http://127.0.0.1:9/mcp" } },
      })).rejects.toThrow(message);
      expect(f.events.at(-1)?.notification).toMatchObject({
        method: "turn/failed", params: { turn: { error: { message, ...(matches ? { recovery: "claudeSessionGone" } : {}) } } },
      });
      expect(onOwnSessionGone.mock.calls).toEqual(matches ? [[{ threadId, sdkSessionId: SDK_SESSION, source: "resume" }]] : []);
    });

    it("says Claude no longer has the conversation, on every send, and keeps the thread's own copy", async () => {
      const f = await fixture(async function* (options, prompt) {
        await prompt[Symbol.asyncIterator]().next();
        if (options.resume) {
          yield missing(options.resume);
          return;
        }
        yield { type: "system", subtype: "init", session_id: SDK_SESSION } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "answer", content: [{ type: "text", text: "Hello world" }],
        } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Hello world" } as SDKMessage;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
      await f.waitForTurn();

      for (const text of ["Hello again", "Still there?"]) {
        await f.backend.startTurn({ threadId, input: [{ type: "text", text }] });
        await f.waitForTurn();
        expect(f.events.at(-1)?.notification).toMatchObject({
          method: "turn/failed", params: { turn: { error: { message: CLAUDE_SESSION_GONE_MESSAGE } } },
        });
      }
      expect(f.queries.slice(1).map((options) => options.resume)).toEqual([SDK_SESSION, SDK_SESSION]);
      // The thread still names the session, so nothing is lost if it returns.
      expect((await f.store.read(threadId)).sdkSessionId).toBe(SDK_SESSION);
      expect((await f.backend.readThread(threadId)).messages.map((message) => message.text))
        .toEqual(["Hello", "Hello world", "Hello again", "Still there?"]);
    });

    it("continues in a new session primed with the thread's own messages, only once Claude lacks the old one", async () => {
      const prompts: SDKUserMessage["message"]["content"][] = [];
      const f = await fixture(async function* (options, prompt) {
        const first = await prompt[Symbol.asyncIterator]().next();
        prompts.push((first.value as SDKUserMessage).message.content);
        if (options.resume === SDK_SESSION) {
          yield missing(SDK_SESSION);
          return;
        }
        const id = options.resume ?? (prompts.length === 1 ? SDK_SESSION : options.sessionId!);
        yield { type: "system", subtype: "init", session_id: id } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: `answer-${prompts.length}`, content: [{ type: "text", text: "Hello world" }],
        } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Hello world" } as SDKMessage;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
      await f.waitForTurn();
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello again" }] });
      await f.waitForTurn();
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: { turn: { error: {
        message: CLAUDE_SESSION_GONE_MESSAGE, recovery: "claudeSessionGone",
      } } } });

      // While Claude still has the session, nothing is dropped.
      vi.mocked(f.backendOptions.getSessionInfo!).mockResolvedValueOnce({ sessionId: SDK_SESSION } as never);
      await expect(f.backend.continueInNewSession(threadId)).rejects.toThrow(CLAUDE_SESSION_STILL_PRESENT_MESSAGE);
      expect((await f.store.read(threadId)).sdkSessionId).toBe(SDK_SESSION);

      await f.backend.continueInNewSession(threadId);
      const restarted = await f.store.read(threadId);
      expect(restarted).toMatchObject({ primerPending: true, sessionRestarts: [{ previousSdkSessionId: SDK_SESSION }] });
      expect(restarted.sdkSessionId).toBeUndefined();

      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Back again" }] });
      await f.waitForTurn();
      const fresh = f.queries.at(-1)!;
      expect(fresh.resume).toBeUndefined();
      expect(fresh.sessionId).not.toBe(SDK_SESSION);
      expect(fresh.sessionId).not.toBe(threadId);
      const primed = prompts.at(-1) as Array<{ type: string; text?: string }>;
      expect(primed[0]!.text).toContain("Operator: Hello");
      expect(primed[0]!.text).toContain("Claude: Hello world");
      expect(primed[0]!.text).not.toContain("Back again");
      expect(primed.at(-1)).toEqual({ type: "text", text: "Back again" });
      expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
      const continued = await f.store.read(threadId);
      expect(continued.primerPending).toBeUndefined();
      expect(continued.sdkSessionId).toBe(fresh.sessionId);

      // Later turns resume the new session, with no primer.
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "And again" }] });
      await f.waitForTurn();
      expect(f.queries.at(-1)!.resume).toBe(fresh.sessionId);
      expect(prompts.at(-1)).toEqual([{ type: "text", text: "And again" }]);
      // The thread's own copy keeps every message.
      expect((await f.backend.readThread(threadId)).messages.filter((message) => message.role === "user").map((message) => message.text))
        .toEqual(["Hello", "Hello again", "Back again", "And again"]);
    });

    it("says a fork's source conversation is gone", async () => {
      const f = await fixture(async function* (options, prompt) {
        await prompt[Symbol.asyncIterator]().next();
        yield missing(options.resume!);
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const stored = await f.store.read(threadId);
      await f.store.save({ ...stored, forkFromSdkSessionId: SDK_SESSION });

      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue the fork" }] });
      await f.waitForTurn();
      expect(f.queries[0]).toMatchObject({ resume: SDK_SESSION, forkSession: true });
      expect(f.events.at(-1)?.notification).toMatchObject({
        method: "turn/failed", params: { turn: { error: { message: CLAUDE_FORK_SOURCE_GONE_MESSAGE } } },
      });
    });

    it("keeps Claude's own message when the error names another session or nothing was resumed", async () => {
      const other = "0d5b9b4e-1f1c-4a52-9b8a-3c0a3f3b2f11";
      const f = await fixture(async function* (_options, prompt) {
        await prompt[Symbol.asyncIterator]().next();
        yield missing(other);
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Fresh session" }] });
      await f.waitForTurn();
      expect(f.events.at(-1)?.notification).toMatchObject({
        method: "turn/failed", params: { turn: { error: { message: `No conversation found with session ID: ${other}` } } },
      });

      const stored = await f.store.read(threadId);
      await f.store.save({ ...stored, sdkSessionId: SDK_SESSION });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Resumed session" }] });
      await f.waitForTurn();
      expect(f.queries.at(-1)?.resume).toBe(SDK_SESSION);
      expect(f.events.at(-1)?.notification).toMatchObject({
        method: "turn/failed", params: { turn: { error: { message: `No conversation found with session ID: ${other}` } } },
      });
    });
  });

  it("fails a silent empty success instead of presenting an unanswered send as complete", async () => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "What happened?" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Claude completed without a response or any tool activity. Try sending the message again." } },
    } });
  });

  it.each(["refusal", "max_tokens"])("fails a success result stopped by %s and permits a later send", async (stopReason) => {
    let attempts = 0;
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false,
        stop_reason: attempts++ === 0 ? stopReason : "end_turn", result: "Response" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: stopReason === "refusal" ? "Response"
        : "Claude reached the output token limit before completing the response. Send another message to continue." } },
    } });
    expect((await f.backend.readThread(threadId)).threadStatus).toBe("idle");
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Try this revised request" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it("provides a reason for an empty refusal result", async () => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: false, stop_reason: "refusal", result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Claude declined the request. Review the request before continuing." } },
    } });
  });

  it("allows a slash command to complete without assistant output", async () => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: false, num_turns: 0, result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/clear" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it("allows tool activity to complete with an empty final answer", async () => {
    const f = await fixture(async function* () {
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "tool-only", content: [{ type: "tool_use", id: "read-only", name: "Read", input: { file_path: "fixture.txt" } }],
      } } as SDKMessage;
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-only", content: "fixture" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Read the file" }] });
    await f.waitForTurn();
    expect(f.events.map(({ notification }) => notification)).toContainEqual(expect.objectContaining({
      method: "item/completed", params: expect.objectContaining({
        item: expect.objectContaining({ id: "read-only", status: "completed", commandAction: "read",
          arguments: { file_path: "fixture.txt" } }),
      }),
    }));
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it.each(["empty result", "stream exit"])("preserves the parent API error through a later %s", async (ending) => {
    const f = await fixture(async function* () {
      yield { type: "assistant", parent_tool_use_id: null, error: "authentication_failed", message: {
        id: "auth-error", content: [{ type: "text", text: "Sign in again" }],
      } } as SDKMessage;
      if (ending === "empty result") yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [] } as unknown as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Sign in again" } },
    } });
  });

  it.each([null, "subagent-tool"])("handles assistant errors only for the parent turn (parent=%s)", async (parent) => {
    const f = await fixture(async function* () {
      yield { type: "assistant", parent_tool_use_id: parent, error: "rate_limit", message: {
        id: "api-error", content: [{ type: "text", text: "Usage limit reached" }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject(parent
      ? { method: "turn/completed" }
      : { method: "turn/failed", params: { turn: { error: { message: "Usage limit reached" } } } });
  });

  it("reports empty thrown errors and retains bounded CLI stderr for diagnosis", async () => {
    const f = await fixture(async function* (options) {
      options.stderr?.("x".repeat(8_192));
      options.stderr?.("\nfixture transport failed");
      yield* [];
      throw new Error("");
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    const event = f.events.at(-1)?.notification;
    expect(event).toMatchObject({ method: "turn/failed", params: { turn: { error: { message: expect.stringContaining("fixture transport failed") } } } });
    const params = event?.params as { turn: { error: { message: string } } };
    expect(params.turn.error.message.length).toBeLessThanOrEqual(4_096);
  });

  it("aborts a running query and rejects a stale interrupt", async () => {
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: options.sessionId } as SDKMessage;
      await new Promise<void>((resolve) => {
        options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
        if (options.abortController!.signal.aborted) resolve();
      });
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await expect(f.backend.interruptTurn({ threadId, turnId: "stale" })).rejects.toThrow("changed");
    const prompt = f.run.mock.calls[0][0].prompt;
    if (typeof prompt === "string") throw new Error("Expected streaming input");
    const input = prompt[Symbol.asyncIterator]();
    await input.next();
    await f.backend.steerTurn({ threadId, expectedTurnId: turn.turnId, input: [{ type: "text", text: "Correction" }] });
    await f.backend.interruptTurn(turn);
    expect(await input.next()).toMatchObject({ done: true });
    expect(f.events.at(-1)?.notification.method).toBe("turn/cancelled");
    expect((await f.backend.readThread(threadId)).threadStatus).toBe("idle");
  });

  it("fails rather than reporting success when the CLI exits before answering a steer", async () => {
    const finish = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      await finish.promise;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }] });
    await f.backend.steerTurn({ threadId, expectedTurnId: turn.turnId, input: [{ type: "text", text: "Correction" }] });
    finish.resolve();
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Claude exited before completing the turn." } },
    } });
  });

  it("labels live prompt and steer items with the sender PwrAgent gave", async () => {
    // The registry saves the origin only after startTurn returns, which is
    // after these items are emitted. The live item must carry it, or an open
    // transcript shows a PwrAgent wake as the operator's message.
    const finish = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      await finish.promise;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    });
    const watch: AppServerThreadMessageOrigin = { kind: "pwragent", prAutomation: {
      kind: "watch", prKey: "github.com/acme/widgets#42", prNumber: 42, headSha: "abc123", outcome: "merged",
    } };
    const suggestion: AppServerThreadMessageOrigin = { kind: "pwragent", systemReason: "monitor-job-suggestion" };
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "PR merged" }], messageOrigin: watch });
    const steered = await f.backend.steerTurn({ threadId, expectedTurnId: turn.turnId,
      input: [{ type: "text", text: "Consider a monitor" }], messageOrigin: suggestion });
    finish.resolve();
    await f.waitForTurn();
    const userItems = f.events.flatMap((event) => event.notification.method === "item/completed"
      && (event.notification.params as { item: { type: string } }).item.type === "userMessage"
      ? [(event.notification.params as { item: { id: string; origin?: unknown } }).item] : []);
    expect(userItems).toEqual([
      expect.objectContaining({ id: `user:${turn.turnId}`, origin: watch }),
      expect.objectContaining({ id: steered.messageId, origin: suggestion }),
    ]);
  });

  it("leaves the operator's own prompt without an origin", async () => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await f.waitForTurn();
    const item = f.events.flatMap((event) => event.notification.method === "item/completed"
      && (event.notification.params as { item: { type: string } }).item.type === "userMessage"
      ? [(event.notification.params as { item: Record<string, unknown> }).item] : [])[0];
    expect(item).toBeDefined();
    expect(item).not.toHaveProperty("origin");
  });

  it.each(["hook first", "turn first"] as const)("names the turn that scheduled each turn Claude starts by itself: %s", async (order) => {
    const cron = { id: "cron-1", schedule: "*/5 * * * *", recurring: true, prompt: "check CI" };
    const loop = { id: "loop-1", schedule: "5 14 3 11 *", recurring: false, prompt: "/loop check the deploy" };
    const init = { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
    const result = { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    const fires: [prompt: string, source: string][] = [
      [cron.prompt, "schedule_wakeup"], ["The expanded /loop text", "loop_wakeup"],
      [TASK_NOTIFICATION, "system"], [TASK_NOTIFICATION.replace("task-1", "task-2"), "system"],
      // Command output inside a notification can add turns, never replace the one it came from.
      [TASK_NOTIFICATION.replace("Build passed", "<task-id>task-2</task-id>"), "system"],
      [TASK_NOTIFICATION.replace("task-1", "unknown").replace("Build passed", "<task-id>task-2</task-id>"), "system"],
    ];
    const f = await fixture(async function* (options, prompt) {
      const requests = prompt[Symbol.asyncIterator]();
      const task = (id: string) => ({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `tool-${id}`,
        description: id, is_backgrounded: true }) as SDKMessage;
      await requests.next();
      yield init;
      await runHooks(options, "PostToolUse", {
        tool_name: "CronCreate", tool_use_id: "create", tool_input: { cron: cron.schedule, prompt: cron.prompt },
        tool_response: { id: cron.id, recurring: true },
      });
      yield* scheduleLoopWakeup(options, loop.prompt);
      yield task("task-1");
      await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [cron, loop] });
      yield result;
      const next = await requests.next();
      yield init;
      yield task("task-2");
      await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [cron, loop] });
      yield { ...result, user_message_uuids: [next.value!.uuid] } as SDKMessage;
      for (const [text, source] of fires) {
        if (order === "hook first") await runPromptSubmit(options, { prompt: text, source });
        yield init;
        if (order === "turn first") await runPromptSubmit(options, { prompt: text, source });
        yield { type: "assistant", parent_tool_use_id: null, message: { id: text, content: [{ type: "text", text: "Checked." }] } } as SDKMessage;
        yield result;
      }
    });
    const named = new Map<string, string[] | undefined>();
    const backend = f.openBackend({ ...f.backendOptions, onFollowUpTurnStarted: ({ turnId, scheduledBy }) => { named.set(turnId, scheduledBy); } });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const first = await backend.startTurn({ threadId, input: [{ type: "text", text: "Watch CI" }] });
    await f.waitForTurn();
    const second = await backend.startTurn({ threadId, input: [{ type: "text", text: "Build it" }] });
    await vi.waitFor(() => expect(named.size).toBe(fires.length));
    expect([...named.values()]).toEqual([
      [first.turnId], [first.turnId], [first.turnId], [second.turnId], [first.turnId, second.turnId], undefined,
    ]);
  });

  it("keeps the process open for Claude's own /loop wake-up, and carries the turn it starts", async () => {
    const fire = Promise.withResolvers<void>();
    const firedTurnDone = Promise.withResolvers<void>();
    const loop = { id: "a1b2c3d4", schedule: "5 14 3 11 *", recurring: false, prompt: "/loop check the deploy" };
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield* scheduleLoopWakeup(options, loop.prompt);
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "waiting", content: [{ type: "text", text: "I'll check again in ten minutes." }],
      } } as SDKMessage;
      await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [loop] });
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      await fire.promise;
      // The wake-up fires inside Claude's process and starts a native turn.
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "checked", content: [{ type: "text", text: "The deploy is healthy." }],
      } } as SDKMessage;
      await firedTurnDone.promise;
      await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [] });
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "/loop check the deploy" }] });
    await f.waitForTurn();
    // Without the process the wake-up would never fire.
    expect(f.close).not.toHaveBeenCalled();
    expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);
    expect(f.backend.listSessionWakes(threadId)).toEqual([{
      id: "a1b2c3d4", origin: "loop_wakeup", schedule: "5 14 3 11 *", recurring: false, prompt: "/loop check the deploy",
      reason: "The deploy takes ten minutes.", nextFireAt: 4_000_000_000_000, createdAt: expect.any(Number),
    }]);
    const wakeUpdates = () => f.events.filter((event) => event.notification.method === "thread/sessionWakes/updated")
      .map((event) => (event.notification.params as { wakes: Array<{ id: string }> }).wakes.map((wake) => wake.id));
    expect(wakeUpdates().at(-1)).toEqual(["a1b2c3d4"]);
    // It runs no task, so the thread reads idle and has no working marker.
    expect(f.backend.backgroundTaskThreadIds()).toEqual([]);
    expect((await f.backend.readThread(threadId)).threadStatus).toBe("idle");

    fire.resolve();
    await vi.waitFor(() => expect(f.events.filter((event) => event.notification.method === "turn/started")).toHaveLength(2));
    firedTurnDone.resolve();
    await f.waitForTurn();
    await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
    expect(f.close).toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.backend.listSessionWakes(threadId)).toEqual([]);
    expect(wakeUpdates().at(-1)).toEqual([]);
  });

  it("archives a thread whose process stays open only for Claude's own wakes, and ends them", async () => {
    const fired = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const idle = Promise.withResolvers<void>();
    const f = await fixture(async function* (options, prompt) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      await runHooks(options, "PostToolUse", {
        tool_name: "CronCreate", tool_use_id: "tool-cron", tool_input: { cron: "*/5 * * * *", prompt: "Check CI" },
        tool_response: { id: "e5f6a7b8", humanSchedule: "Every 5 minutes", recurring: true, nextFireAt: 4_000_000_000_000 },
      });
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "scheduled", content: [{ type: "text", text: "I'll check CI every five minutes." }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "scheduled" } as SDKMessage;
      await fired.promise;
      // The cron fires: Claude runs before its init opens a desktop turn.
      yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
      // The pump asks for the next message only once it has handled this one.
      running.resolve();
      await finished.promise;
      yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
      idle.resolve();
      // Claude keeps reading its input until the session closes.
      for await (const _message of prompt) { /* drain */ }
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Check CI every five minutes" }] });
    await f.waitForTurn();
    expect(f.backend.listSessionWakes(threadId)).toEqual([expect.objectContaining({
      id: "e5f6a7b8", origin: "cron", humanSchedule: "Every 5 minutes", recurring: true,
    })]);
    expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);
    // Restoring a thread never ends Claude's wakes.
    await expect(f.backend.setArchived(threadId, false)).rejects.toThrow("Stop Claude's background tasks before archiving.");
    fired.resolve();
    await running.promise;
    await expect(f.backend.setArchived(threadId, true)).rejects.toThrow("Interrupt the active Claude turn before archiving.");
    expect(f.close).not.toHaveBeenCalled();
    finished.resolve();
    await idle.promise;

    await f.backend.setArchived(threadId, true);
    expect(f.close).toHaveBeenCalled();
    expect(f.backend.liveSessionThreadIds()).toEqual([]);
    expect((await f.store.read(threadId)).thread.archivedAt).toEqual(expect.any(Number));
    expect(f.events.filter((event) => event.notification.method === "thread/sessionWakes/updated").at(-1)?.notification.params)
      .toEqual({ threadId, wakes: [] });
  });

  it("skips a stale expectedSdkSessionId archive without closing an idle live session or rejecting a running live session", async () => {
    const fired = Promise.withResolvers<void>();
    const running = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const idle = Promise.withResolvers<void>();
    const currentSessionId = "5a85c1ad-85c1-4930-ae19-50f721ad13dd";
    const staleSessionId = "11111111-2222-4333-8444-555555555555";
    const f = await fixture(async function* (options, prompt) {
      yield { type: "system", subtype: "init", session_id: currentSessionId } as SDKMessage;
      await runHooks(options, "PostToolUse", {
        tool_name: "CronCreate", tool_use_id: "tool-cron", tool_input: { cron: "*/5 * * * *", prompt: "Check CI" },
        tool_response: { id: "e5f6a7b8", humanSchedule: "Every 5 minutes", recurring: true, nextFireAt: 4_000_000_000_000 },
      });
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "scheduled", content: [{ type: "text", text: "I'll check CI every five minutes." }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "scheduled" } as SDKMessage;
      await fired.promise;
      yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
      running.resolve();
      await finished.promise;
      yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
      idle.resolve();
      for await (const _message of prompt) { /* drain */ }
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Check CI every five minutes" }] });
    await f.waitForTurn();
    expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);

    // While the replacement live session is idle with pending wakes, a stale
    // orphan archive returns false without closing the session or dropping wakes.
    await expect(
      f.backend.setArchived(threadId, true, { expectedSdkSessionId: staleSessionId }),
    ).resolves.toBe(false);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);
    expect(f.backend.listSessionWakes(threadId)).toHaveLength(1);
    expect((await f.store.read(threadId)).thread.archivedAt).toBeUndefined();

    // While the replacement live session is running, a stale orphan archive
    // also returns false rather than throwing a busy error.
    fired.resolve();
    await running.promise;
    await expect(
      f.backend.setArchived(threadId, true, { expectedSdkSessionId: staleSessionId }),
    ).resolves.toBe(false);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);

    finished.resolve();
    await idle.promise;
    await f.backend.setArchived(threadId, true, { expectedSdkSessionId: currentSessionId });
    expect(f.close).toHaveBeenCalled();
    expect((await f.store.read(threadId)).thread.archivedAt).toEqual(expect.any(Number));
  });

  it("ends the turn at its result while a background command keeps the session open, then carries Claude's follow-up", async () => {
    const commandDone = Promise.withResolvers<void>();
    const followUpDone = Promise.withResolvers<void>();
    const stopTask = vi.fn().mockResolvedValue(undefined);
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "launch", content: [{ type: "tool_use", id: "tool-bash", name: "Bash", input: { command: "pnpm dev", run_in_background: true } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tool-bash",
        description: "Run the dev server", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [
        { task_id: "task-1", task_type: "local_bash", description: "Run the dev server" },
      ] } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "task-1" },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-bash", content: "Command running in background with ID: task-1" }] } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "waiting", content: [{ type: "text", text: "The dev server is starting. I'll check on it when it reports back." }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      await commandDone.promise;
      yield { type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "tool-bash",
        status: "completed", output_file: "", summary: "Server exited" } as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [] } as unknown as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "resumed", content: [{ type: "text", text: "The dev server exited cleanly." }],
      } } as SDKMessage;
      await followUpDone.promise;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    }, { stopTask });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start the dev server" }] });
    await f.waitForTurn();
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(1);
    // The task outlives its turn, and so does the process that runs it.
    expect(f.close).not.toHaveBeenCalled();
    expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);
    // Navigation marks the thread as working while the task runs.
    expect(f.backend.backgroundTaskThreadIds()).toEqual([threadId]);
    expect(f.backend.listBackgroundTasks(threadId).terminals).toEqual([{
      itemId: "tool-bash", processId: "task-1", command: "pnpm dev", cwd: f.root,
      background: true, startedAt: expect.any(Number),
    }]);
    const between = await f.backend.readThread(threadId);
    expect(between.threadStatus).toBe("idle");
    expect((await f.backend.listThreads()).find((thread) => thread.id === threadId)?.threadStatus).toBe("idle");
    // The placeholder result does not complete the command's row.
    expect(between.entries.find((entry) => entry.id === "tool-bash")).toMatchObject({ status: "in_progress" });
    expect(f.events.some((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { id?: string }).id === "tool-bash")).toBe(false);
    await expect(f.backend.steerTurn({ threadId, expectedTurnId: started.turnId, input: [{ type: "text", text: "Late" }] }))
      .rejects.toThrow("no active turn");
    await expect(f.backend.setArchived(threadId, true)).rejects.toThrow("Stop Claude's background tasks before archiving.");
    await f.backend.stopBackgroundTask(threadId, "task-1");
    expect(stopTask).toHaveBeenCalledWith("task-1");

    commandDone.resolve();
    await vi.waitFor(() => expect(f.events.filter((event) => event.notification.method === "turn/started")).toHaveLength(2));
    const followUpId = (f.events.filter((event) => event.notification.method === "turn/started").at(-1)!
      .notification.params as { turn: { id: string } }).turn.id;
    expect(followUpId).not.toBe(started.turnId);
    expect((await f.backend.readThread(threadId)).threadStatus).toBe("active");
    await expect(f.backend.startTurn({ threadId, input: [{ type: "text", text: "Queued" }] }))
      .rejects.toBeInstanceOf(ClaudeTurnActiveError);
    // The row settles in the turn that ran the command.
    expect(f.events.find((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { id?: string }).id === "tool-bash")?.notification.params)
      .toMatchObject({ turnId: started.turnId, item: { status: "completed", aggregatedOutput: expect.stringContaining("Server exited") } });
    followUpDone.resolve();
    await f.waitForTurn();
    expect(f.close).toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.backend.liveSessionThreadIds()).toEqual([]);
    expect(f.backend.backgroundTaskThreadIds()).toEqual([]);
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(2);
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/completed", params: { turnId: followUpId } });
    expect(f.events.filter((event) => event.notification.method === "thread/backgroundTasks/updated").at(-1)?.notification.params)
      .toMatchObject({ tasks: [] });
    expect(f.backend.listBackgroundTasks(threadId).terminals).toEqual([]);
    const replay = await f.backend.readThread(threadId);
    expect(replay.threadStatus).toBe("idle");
    expect(replay.lastAssistantMessage).toBe("The dev server exited cleanly.");
    expect(replay.entries.find((entry) => entry.id === "tool-bash")).toMatchObject({
      status: "completed", turn: { id: started.turnId, status: "completed" },
    });
    expect(replay.entries.find((entry) => entry.id === "resumed")).toMatchObject({ turn: { id: followUpId, status: "completed" } });
  });

  describe("a turn Claude starts on its own while the thread is locked", () => {
    /** A finished background command, then the prompt Claude submits to answer it. */
    async function lockedFixture(hold: NonNullable<ClaudeBackendOptions["holdSelfStartedTurn"]>, after: "dropped" | "answered") {
      const commandDone = Promise.withResolvers<void>();
      const outputs: unknown[] = [];
      const f = await fixture(async function* (options) {
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "launch", content: [{ type: "tool_use", id: "tool-bash", name: "Bash", input: { command: "pnpm build", run_in_background: true } }],
        } } as SDKMessage;
        yield { type: "system", subtype: "background_tasks_changed", tasks: [
          { task_id: "task-1", task_type: "local_bash", description: "Build" },
        ] } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
        await commandDone.promise;
        yield { type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "tool-bash",
          status: "completed", output_file: "", summary: "Build passed" } as SDKMessage;
        yield { type: "system", subtype: "background_tasks_changed", tasks: [] } as unknown as SDKMessage;
        outputs.push(...await runPromptSubmit(options, { prompt: TASK_NOTIFICATION, source: "system" }));
        if (after === "dropped") {
          // Claude Code drops a blocked prompt without running the model, but
          // still reports a native turn around its banner.
          yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
          yield { type: "system", subtype: "informational", level: "warning",
            content: "UserPromptSubmit operation blocked by hook: held" } as unknown as SDKMessage;
          yield { type: "result", subtype: "success", is_error: false, result: "UserPromptSubmit operation blocked by hook: held" } as SDKMessage;
        } else {
          yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
          yield { type: "assistant", parent_tool_use_id: null, message: {
            id: "answered", content: [{ type: "text", text: "The build passed." }],
          } } as SDKMessage;
          yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
        }
      });
      const backend = f.openBackend({ ...f.backendOptions, holdSelfStartedTurn: hold });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Build in the background" }] });
      await f.waitForTurn();
      return { ...f, backend, threadId, outputs, finishCommand: () => commandDone.resolve() };
    }
    const turnsStarted = (events: AgentEvent[]) => events.filter((event) => event.notification.method === "turn/started");

    it("holds Claude's answer to a finished task, and opens no turn for the dropped prompt", async () => {
      const hold = vi.fn(async () => true);
      const f = await lockedFixture(hold, "dropped");
      expect(turnsStarted(f.events)).toHaveLength(1);
      f.finishCommand();
      // The process ends: no task runs and the dropped prompt had its result.
      await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
      expect(hold).toHaveBeenCalledExactlyOnceWith({ threadId: f.threadId, prompt: TASK_NOTIFICATION, source: "task_notification" });
      expect(f.outputs).toEqual([{
        decision: "block",
        reason: CLAUDE_SELF_STARTED_TURN_HELD_REASON,
        hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true },
      }]);
      expect(turnsStarted(f.events)).toHaveLength(1);
      expect(f.close).toHaveBeenCalled();
    });

    it("lets Claude answer when no lock holds the thread", async () => {
      const hold = vi.fn(async () => false);
      const f = await lockedFixture(hold, "answered");
      f.finishCommand();
      await vi.waitFor(() => expect(turnsStarted(f.events)).toHaveLength(2));
      await f.waitForTurn();
      expect(hold).toHaveBeenCalledOnce();
      expect(f.outputs).toEqual([{}]);
      expect((await f.backend.readThread(f.threadId)).lastAssistantMessage).toBe("The build passed.");
    });

    it("lets the turn run when holding it fails, so the prompt is not lost", async () => {
      const hold = vi.fn(async () => { throw new Error("queue closed"); });
      const f = await lockedFixture(hold, "answered");
      f.finishCommand();
      await vi.waitFor(() => expect(turnsStarted(f.events)).toHaveLength(2));
      await f.waitForTurn();
      expect(f.outputs).toEqual([{}]);
    });

    it("never holds the operator's prompt or one that joins an open desktop turn", async () => {
      const hold = vi.fn(async () => true);
      const outputs: unknown[] = [];
      const f = await fixture(async function* (options) {
        // The operator's own message, then a task notification Claude folds
        // into the running turn: both were admitted with the desktop turn.
        outputs.push(...await runPromptSubmit(options, { prompt: "Build it", source: "sdk" }));
        outputs.push(...await runPromptSubmit(options, { prompt: TASK_NOTIFICATION, source: "system" }));
        outputs.push(...await runPromptSubmit(options, { prompt: TASK_NOTIFICATION }));
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
      });
      const backend = f.openBackend({ ...f.backendOptions, holdSelfStartedTurn: hold });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Build it" }] });
      await f.waitForTurn();
      expect(hold).not.toHaveBeenCalled();
      expect(outputs).toEqual([{}, {}, {}]);
    });

    it("opens a turn for a later fire once a desktop turn has run, though Claude sent no result for a held one", async () => {
      let locked = true;
      const hold = vi.fn(async () => locked);
      const fire = Promise.withResolvers<void>();
      const f = await fixture(async function* (options, prompt) {
        const inputs = prompt[Symbol.asyncIterator]();
        await inputs.next();
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        await runHooks(options, "PostToolUse", {
          tool_name: "CronCreate", tool_use_id: "tool-cron", tool_input: { cron: "*/5 * * * *", prompt: "/review-ci" },
          tool_response: { id: "cron-1", recurring: true, nextFireAt: 4_000_000_000_000 },
        });
        yield { type: "result", subtype: "success", is_error: false, result: "scheduled" } as SDKMessage;
        // A fire the lock holds; this CLI reports nothing more for it.
        await runPromptSubmit(options, { prompt: "/review-ci", source: "schedule_wakeup" });
        const next = await inputs.next();
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "next", content: [{ type: "text", text: "OK" }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          user_message_uuids: [next.value!.uuid] } as unknown as SDKMessage;
        await fire.promise;
        // Unlocked, the cron's slash command runs and reports only its output.
        await runPromptSubmit(options, { prompt: "/review-ci", source: "schedule_wakeup" });
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "system", subtype: "local_command_output", content: "CI is green." } as unknown as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "CI is green." } as SDKMessage;
      });
      const backend = f.openBackend({ ...f.backendOptions, holdSelfStartedTurn: hold });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Check CI every five minutes" }] });
      await f.waitForTurn();
      await vi.waitFor(() => expect(hold).toHaveBeenCalledOnce());
      locked = false;
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Next" }] });
      await f.waitForTurn();
      fire.resolve();
      await vi.waitFor(() => expect(turnsStarted(f.events)).toHaveLength(3));
      await f.waitForTurn();
      expect(hold).toHaveBeenCalledTimes(2);
    });

    it("holds a fired /loop wake-up, which then leaves the session's wakes", async () => {
      const fire = Promise.withResolvers<void>();
      const hold = vi.fn(async () => true);
      const outputs: unknown[] = [];
      const loop = { id: "a1b2c3d4", schedule: "5 14 3 11 *", recurring: false, prompt: "/loop check the deploy" };
      const f = await fixture(async function* (options) {
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        await runHooks(options, "PostToolUse", {
          tool_name: "ScheduleWakeup", tool_use_id: "tool-wake",
          tool_input: { delaySeconds: 600, reason: "The deploy takes ten minutes.", prompt: loop.prompt },
          tool_response: { scheduledFor: 4_000_000_000_000, clampedDelaySeconds: 600, wasClamped: false },
        });
        await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [loop] });
        yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
        await fire.promise;
        // The CLI dropped the one-shot as it fired; no Stop hook follows a held fire.
        outputs.push(...await runPromptSubmit(options, { prompt: loop.prompt, source: "loop_wakeup" }));
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "UserPromptSubmit operation blocked by hook: held" } as SDKMessage;
      });
      const backend = f.openBackend({ ...f.backendOptions, holdSelfStartedTurn: hold });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "/loop check the deploy" }] });
      await f.waitForTurn();
      expect(backend.listSessionWakes(threadId)).toHaveLength(1);
      fire.resolve();
      await vi.waitFor(() => expect(backend.liveSessionThreadIds()).toEqual([]));
      const schedulingTurnId = (turnsStarted(f.events)[0]!.notification.params as { turn: { id: string } }).turn.id;
      expect(hold).toHaveBeenCalledExactlyOnceWith({
        threadId, prompt: loop.prompt, source: "loop_wakeup", scheduledBy: [schedulingTurnId],
      });
      expect(outputs).toEqual([expect.objectContaining({ decision: "block" })]);
      expect(turnsStarted(f.events)).toHaveLength(1);
      expect(backend.listSessionWakes(threadId)).toEqual([]);
      expect(f.events.filter((event) => event.notification.method === "thread/sessionWakes/updated").at(-1)?.notification.params)
        .toEqual({ threadId, wakes: [] });
    });
  });

  it("follows Claude Code 2.1.301's captured background-command sequence to its follow-up turn", async () => {
    // Recorded from the bundled CLI with session state events enabled.
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "launch", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "sleep 4; echo probe-finished", run_in_background: true } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [
        { task_id: "bh1fh5c3h", run_id: "run-1", task_type: "local_bash", description: "Sleep 4 seconds then echo probe-finished" },
      ] } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "bh1fh5c3h", run_id: "run-1", tool_use_id: "toolu_1",
        description: "Sleep 4 seconds then echo probe-finished", is_backgrounded: true } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bh1fh5c3h" },
        message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "Command running in background with ID: bh1fh5c3h" }] } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "waiting", content: [{ type: "text", text: "WAITING" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "WAITING" } as SDKMessage;
      yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
      yield { type: "system", subtype: "task_updated", task_id: "bh1fh5c3h", run_id: "run-1", patch: { status: "completed", end_time: 1 } } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "bh1fh5c3h", run_id: "run-1", tool_use_id: "toolu_1",
        status: "completed", output_file: "", summary: "Background command completed" } as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [] } as unknown as SDKMessage;
      yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "done", content: [{ type: "text", text: "DONE" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "DONE" } as SDKMessage;
      yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Probe" }] });
    await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
    await f.waitForTurn();
    const methods = f.events.map((event) => event.notification.method)
      .filter((method) => ["turn/started", "turn/completed", "item/completed"].includes(method));
    // The first turn ends at idle, before the command does; the follow-up is a turn of its own.
    expect(methods.indexOf("turn/completed")).toBeLessThan(f.events.findIndex((event) =>
      event.notification.method === "item/completed" && (event.notification.params.item as { id?: string }).id === "toolu_1"
      && (event.notification.params.item as { status?: string }).status === "completed"));
    expect(f.events.filter((event) => event.notification.method === "turn/started")).toHaveLength(2);
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(2);
    expect((await f.backend.readThread(threadId)).lastAssistantMessage).toBe("DONE");
    expect(f.events.find((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { id?: string }).id === "toolu_1"
      && (event.notification.params.item as { status?: string }).status !== "in_progress")?.notification.params)
      .toMatchObject({ turnId: started.turnId, item: { status: "completed" } });
  });

  it("keeps a background monitor the live set names running past its native result", async () => {
    const monitorDone = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [
        { task_id: "monitor-1", task_type: "monitor_mcp", description: "Watch the deploy" },
      ] } as SDKMessage;
      // Monitors carry no is_backgrounded flag.
      yield { type: "system", subtype: "task_started", task_id: "monitor-1", description: "Watch the deploy", task_type: "monitor_mcp" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "watching", content: [{ type: "text", text: "Watching." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "watching" } as SDKMessage;
      await monitorDone.promise;
      yield { type: "system", subtype: "task_notification", task_id: "monitor-1", status: "completed", output_file: "", summary: "Deployed" } as SDKMessage;
      yield { type: "system", subtype: "background_tasks_changed", tasks: [] } as unknown as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "done", content: [{ type: "text", text: "Deployed." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Watch" }] });
    await f.waitForTurn();
    expect(f.backend.listBackgroundTasks(threadId).terminals).toMatchObject([{ processId: "monitor-1", kind: "task" }]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.close).not.toHaveBeenCalled();
    monitorDone.resolve();
    await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
    await f.waitForTurn();
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(2);
    expect((await f.backend.readThread(threadId)).lastAssistantMessage).toBe("Deployed.");
  });

  it("sends a new message into the live session and bills each turn its own share of the totals", async () => {
    const model = { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 2, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0 };
    let second: SDKUserMessage | undefined;
    const f = await fixture(async function* (options, prompt) {
      const input = prompt[Symbol.asyncIterator]();
      await input.next();
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "launch", content: [{ type: "tool_use", id: "tool-bash", name: "Bash", input: { command: "pnpm dev", run_in_background: true } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tool-bash",
        description: "pnpm dev", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { backgroundTaskId: "task-1" },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-bash", content: "Command running in background with ID: task-1" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "running", modelUsage: { opus: model } } as unknown as SDKMessage;
      second = (await input.next()).value as SDKUserMessage;
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "status", content: [{ type: "text", text: "Still serving." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Still serving.", user_message_uuids: [second.uuid],
        modelUsage: { opus: { ...model, inputTokens: 250, costUSD: 5 } } } as unknown as SDKMessage;
      await new Promise<void>((resolve) => {
        options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const first = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start the dev server" }] });
    await f.waitForTurn();
    const onSessionClosed = vi.fn();
    // A wake PwrAgent sends into the live session keeps its sender too.
    const wake: AppServerThreadMessageOrigin = { kind: "pwragent", systemReason: "monitor-job-suggestion" };
    const next = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Is it still up?" }], onSessionClosed,
      messageOrigin: wake });
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledOnce();
    const userItems = f.events.flatMap((event) => event.notification.method === "item/completed"
      && (event.notification.params as { item: { type: string } }).item.type === "userMessage"
      ? [(event.notification.params as { item: Record<string, unknown> }).item] : []);
    const firstItem = userItems.find((item) => item.id === `user:${first.turnId}`);
    expect(firstItem).toBeDefined();
    expect(firstItem).not.toHaveProperty("origin");
    expect(userItems.find((item) => item.id === `user:${next.turnId}`)).toEqual(expect.objectContaining({ origin: wake }));
    expect(second).toMatchObject({ type: "user", priority: "next", message: { content: [{ type: "text", text: "Is it still up?" }] } });
    expect(f.events.filter((event) => event.notification.method === "thread/tokenUsage/updated").map((event) => event.notification.params))
      .toMatchObject([
        { turnId: first.turnId, tokenUsage: { claudeCostUSD: 2, last: { inputTokens: 100 } } },
        { turnId: next.turnId, tokenUsage: { claudeCostUSD: 3, last: { inputTokens: 150 } } },
      ]);
    expect((await f.backend.readThread(threadId)).entries.flatMap((entry) =>
      entry.type === "message" ? [[entry.text, entry.turn?.id]] : [])).toEqual([
      ["Start the dev server", first.turnId], ["Is it still up?", next.turnId], ["Still serving.", next.turnId],
    ]);
    // The session holds the turn's MCP grants until it closes.
    expect(onSessionClosed).not.toHaveBeenCalled();
    await f.backend.close();
    expect(onSessionClosed).toHaveBeenCalledOnce();
    expect(f.backend.liveSessionThreadIds()).toEqual([]);
    // The command died with the process, after the turn that ran it ended.
    expect(f.events.findLast((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { id?: string }).id === "tool-bash")?.notification.params)
      .toMatchObject({ turnId: first.turnId, item: { status: "cancelled" } });
    expect((await f.store.read(threadId)).modelUsage?.opus.costUSD).toBe(5);
  });

  it("sends pinned Factory turns only on the verified live Claude session", async () => {
    let answers = 0;
    let revision = "one";
    const controls = {
      accountInfo: vi.fn().mockResolvedValue({ apiProvider: "firstParty", email: "worker@example.org", subscriptionType: "pro" }),
      setModel: vi.fn().mockResolvedValue(undefined),
      applyFlagSettings: vi.fn().mockResolvedValue(undefined),
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    };
    const f = await fixture(async function* (_options, prompt) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "pnpm dev", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      for await (const message of prompt) {
        answers += 1;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: `answer-${answers}`, content: [{ type: "text", text: "OK" }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          ...(message.uuid ? { user_message_uuids: [message.uuid] } : {}) } as unknown as SDKMessage;
      }
    }, controls);
    const backend = f.openBackend({
      ...f.backendOptions, providerEnvRevision: () => revision,
      inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "claude-account" }),
    });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const input = [{ type: "text" as const, text: "Start" }];
    await backend.startTurn({ threadId, input, model: "opus" });
    await f.waitForTurn();
    const factoryAccountId = backend.factorySessionAccountId(threadId, "sonnet")!;
    expect(factoryAccountId).toBeTruthy();
    const factorySubmitting = vi.fn();
    const pinned = { threadId, input, model: "sonnet", reasoningEffort: "high", factoryAccountId, factorySubmitting };
    expect(backend.factorySessionAccountId(threadId, "sonnet[200k]")).toBeUndefined();
    await expect(backend.startTurn({ ...pinned, model: "sonnet[200k]" })).rejects.toThrow(/Factory/);
    await expect(backend.startTurn({ ...pinned, factoryAccountId: "wrong" })).rejects.toThrow(/Factory/);
    expect(factorySubmitting).not.toHaveBeenCalled();
    await backend.startTurn(pinned);
    expect(factorySubmitting).toHaveBeenCalledOnce();
    await f.waitForTurn();
    expect(controls.setModel).toHaveBeenCalledWith("sonnet");
    expect(controls.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "high" });
    controls.setModel.mockRejectedValueOnce(new Error("Unsupported model"));
    await expect(backend.startTurn({ ...pinned, model: "opus" })).rejects.toThrow(/Unsupported model/);
    // A session replaced during an awaited live update may have the same account.
    const sessions = backend["sessions"];
    const admitted = sessions.get(threadId)!;
    controls.setModel.mockImplementationOnce(async () => { sessions.set(threadId, { ...admitted }); });
    try {
      await expect(backend.startTurn({ ...pinned, model: "opus" })).rejects.toThrow(/Factory/);
    } finally {
      sessions.set(threadId, admitted);
    }
    controls.setModel.mockImplementationOnce(async () => { revision = "two"; });
    await expect(backend.startTurn(pinned)).rejects.toThrow(/Factory/);
    expect(backend.factorySessionAccountId(threadId)).toBeUndefined();
    expect(answers).toBe(2);
    await expect(backend.startTurn({ ...pinned, threadId: "no-session" })).rejects.toThrow(/Factory/);
    expect(factorySubmitting).toHaveBeenCalledOnce();
    expect(f.run).toHaveBeenCalledOnce();
  });

  describe("Factory authority after an ordinary completed turn", () => {
    const verified = () => ({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: vi.fn().mockResolvedValue({
        rate_limits_available: true, rate_limits: {
          seven_day: { utilization: 25, resets_at: new Date(Date.now() + 86_400_000).toISOString() },
          extra_usage: { is_enabled: false },
        },
      }),
      accountInfo: vi.fn().mockResolvedValue({ apiProvider: "firstParty", email: "worker@example.org", subscriptionType: "pro" }),
      setModel: vi.fn().mockResolvedValue(undefined),
      applyFlagSettings: vi.fn().mockResolvedValue(undefined),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    });
    const input = [{ type: "text" as const, text: "Start" }];
    /** Answers each prompt. `wake` has Claude schedule its own wake-up in the first turn. */
    async function factoryFixture({ wake, providerEnvRevision }: { wake: boolean; providerEnvRevision?: () => string }) {
      const answers: string[] = [];
      const controls = verified();
      const f = await fixture(async function* (options, prompt) {
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        for await (const message of prompt) {
          if (wake && !answers.length) yield* scheduleLoopWakeup(options, "/loop check the deploy");
          answers.push("OK");
          yield { type: "assistant", parent_tool_use_id: null, message: {
            id: `answer-${answers.length}`, content: [{ type: "text", text: "OK" }],
          } } as SDKMessage;
          yield { type: "result", subtype: "success", is_error: false, result: "OK",
            ...(message.uuid ? { user_message_uuids: [message.uuid] } : {}) } as unknown as SDKMessage;
        }
      }, controls);
      const backend = f.openBackend({
        ...f.backendOptions,
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in", authMethod: "claude-account" }),
        ...(providerEnvRevision ? { providerEnvRevision } : {}),
      });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input, model: "opus" });
      await f.waitForTurn();
      return { ...f, backend, threadId, controls, answers };
    }

    it("loses the verified identity with the session when Claude scheduled no wake, and opens nothing to recover it", async () => {
      // The same sign-in on a retained session gives the genuine account to replay below.
      const retained = await factoryFixture({ wake: true });
      const factoryAccountId = retained.backend.factorySessionAccountId(retained.threadId, "opus");
      expect(factoryAccountId).toMatch(/^[a-f0-9]{64}$/);
      const f = await factoryFixture({ wake: false });
      await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
      expect(f.close).toHaveBeenCalled();
      expect(f.backend.listSessionWakes(f.threadId)).toEqual([]);
      expect(f.backend.factorySessionAccountId(f.threadId)).toBeUndefined();
      expect(f.backend.factorySessionAccountId(f.threadId, "opus")).toBeUndefined();
      const factorySubmitting = vi.fn();
      // Even the right account cannot vouch for a session that has closed.
      await expect(f.backend.startTurn({
        threadId: f.threadId, input, model: "opus", factoryAccountId, factorySubmitting,
      })).rejects.toThrow(/Factory/);
      expect(factorySubmitting).not.toHaveBeenCalled();
      expect(f.run).toHaveBeenCalledOnce();
      expect(f.answers).toHaveLength(1);
      expect((await f.backend.readThread(f.threadId)).threadStatus).toBe("idle");
    });

    it("keeps the verified identity on an idle session held open only by a wake Claude scheduled", async () => {
      const f = await factoryFixture({ wake: true });
      expect(f.backend.liveSessionThreadIds()).toEqual([f.threadId]);
      expect(f.backend.backgroundTaskThreadIds()).toEqual([]);
      expect((await f.backend.readThread(f.threadId)).threadStatus).toBe("idle");
      const claude = { ...f.backend.summary(), claudeExtraUsage: f.backend.factoryClaudeExtraUsage() };
      const codex = {
        ...claude, kind: "codex" as const, claude: undefined, rateLimits: [{ name: "Weekly", usedPercent: 40 }],
        account: { type: "chatgpt" as const, accountId: "reviewer", planType: "pro", requiresOpenaiAuth: true },
        launchpadOptions: { models: [{ id: "gpt-5.5", label: "Review" }] },
        capabilities: { ...claude.capabilities, reviewRunner: true },
      };
      const models = { decision: "jev-latest", investigation: "opus", review: "gpt-5.5", repair: "opus" };
      const decision = { model: models.decision, accountRevision: "a".repeat(64) };
      expect(factoryModelPlan({ ...models, review: "opus" }, [claude], decision).holds)
        .toContainEqual(expect.stringMatching(/independent review/i));
      const plan = factoryModelPlan(models, [claude, codex], decision);
      expect(plan.subscriptionCoding).toMatchObject({ eligible: true });
      const selection = await selectFactoryCoding({
        backend: "claude", threadId: f.threadId, threadRef: "pwragent://thread/" + f.threadId + "?backend=claude",
        projectKey: "directory:" + f.root, role: "investigation", stepKind: "prompt", planDigest: plan.digest,
        unlimitedCoding: true,
        automation: { models, excludedThreadRefs: [], paused: false, mode: "live", spendUsd: 5, repairAuthority: "ask" },
      }, {
        listBackends: async () => ({ backends: [claude, codex], fetchedAt: 0 }),
        factoryReviewerSupported: kind => kind === "codex", factoryUsageWindows: () => [], codexThreadProvider: () => undefined,
        factoryClaudeAccount: (id, model) => f.backend.factorySessionAccountId(id, model),
        factoryClaudeExtraUsage: () => f.backend.factoryClaudeExtraUsage(),
      }, () => []);
      expect(selection.effective).toMatchObject({ model: "opus", backend: "claude" });
      const factoryAccountId = selection.effective!.factoryAccountId!;
      expect(factoryAccountId).toMatch(/^[a-f0-9]{64}$/);
      const factorySubmitting = vi.fn();
      await f.backend.startTurn({ threadId: f.threadId, input, model: "opus", factoryAccountId, factorySubmitting });
      await f.waitForTurn();
      expect(factorySubmitting).toHaveBeenCalledOnce();
      expect(f.answers).toHaveLength(2);
      // The same process ran both turns, and Factory added no wake of its own.
      expect(f.run).toHaveBeenCalledOnce();
      expect(f.backend.listSessionWakes(f.threadId)).toHaveLength(1);
    });

    it("sends nothing when the retained session closes after selection or during its final update", async () => {
      for (const lost of ["selection", "update"] as const) {
        const f = await factoryFixture({ wake: true });
        const factoryAccountId = f.backend.factorySessionAccountId(f.threadId, "opus")!;
        const sessions = f.backend["sessions"];
        if (lost === "selection") await f.backend.setArchived(f.threadId, true);
        else f.controls.setModel.mockImplementationOnce(async () => { sessions.delete(f.threadId); });
        const live = sessions.get(f.threadId);
        const factorySubmitting = vi.fn();
        try {
          await expect(f.backend.startTurn({
            threadId: f.threadId, input, model: "sonnet", factoryAccountId, factorySubmitting,
          })).rejects.toThrow();
        } finally {
          if (live) sessions.set(f.threadId, live);
        }
        expect(factorySubmitting).not.toHaveBeenCalled();
        expect(f.answers).toHaveLength(1);
        expect(f.run).toHaveBeenCalledOnce();
      }
    });

    type Loss = "closed" | "dropped" | "replaced" | "environment" | "signed-in-again" | "other-account";
    const losses: Loss[] = ["closed", "dropped", "replaced", "environment", "signed-in-again", "other-account"];
    /** Sends one Factory turn. The identity is lost as the send resumes from its `at`th await, counted from zero. */
    async function sendLosing(loss?: Loss, at = -1) {
      let revision = "one";
      const f = await factoryFixture({ wake: true, providerEnvRevision: () => revision });
      const { backend, threadId } = f;
      const sessions = backend["sessions"];
      const live = sessions.get(threadId)!;
      const factoryAccountId = backend.factorySessionAccountId(threadId, "sonnet")!;
      const lose: Record<Loss, () => void> = {
        closed: () => void backend["closeSession"](live),
        dropped: () => void sessions.delete(threadId),
        // The same account in another process never confirmed this selection.
        replaced: () => void sessions.set(threadId, { ...live }),
        environment: () => { revision = "two"; },
        "signed-in-again": () => { backend["launchEpoch"] += 1; },
        "other-account": () => void sessions.set("other", { ...live, providerAccount: { accountId: "b".repeat(64), planType: "pro" } }),
      };
      const seams: string[] = [];
      const factorySubmitting = vi.fn();
      const seam = <T extends object>(target: T, name: keyof T & string) => {
        type Step = (...args: unknown[]) => Promise<unknown>;
        const spy = vi.spyOn(target as Record<string, Step>, name);
        // A control is already a mock, and spying on it returns that mock.
        const original = spy.getMockImplementation() ?? (Object.getPrototypeOf(target) as Record<string, Step>)[name]!;
        spy.mockImplementation(async (...args) => {
          const result = await original.apply(target, args);
          if (!factorySubmitting.mock.calls.length && seams.push(name) - 1 === at && loss) lose[loss]();
          return result;
        });
      };
      for (const name of ["setModel", "applyFlagSettings", "setMcpServers"] as const) seam(f.controls, name);
      for (const name of ["read", "save", "append"] as const) seam(f.store, name);
      seam(backend as unknown as { emit(): Promise<void> }, "emit");
      const outcome = await backend.startTurn({
        threadId, input, model: "sonnet", reasoningEffort: "high", factoryAccountId, factorySubmitting,
      }).then(() => "sent", () => "refused");
      if (outcome === "sent") await f.waitForTurn();
      const result = {
        outcome, submitted: factorySubmitting.mock.calls.length, prompts: f.answers.length - 1, processes: f.run.mock.calls.length,
      };
      sessions.delete("other");
      if (loss === "dropped" || loss === "replaced") sessions.set(threadId, live);
      return { seams, result };
    }

    // The last awaits are inside the opening turn, after every earlier identity check has passed.
    // MBT_RUNS widens this to every await in the send.
    it("submits nothing when the identity is lost at an await before submission", async () => {
      const clean = await sendLosing();
      expect(clean.result).toEqual({ outcome: "sent", submitted: 1, prompts: 1, processes: 1 });
      expect(clean.seams).toEqual(expect.arrayContaining(["setModel", "applyFlagSettings", "read", "append", "emit"]));
      const last = clean.seams.length - 1;
      for (let at = process.env.MBT_RUNS ? 0 : last; at <= last; at++) {
        for (const loss of losses) {
          const { seams, result } = await sendLosing(loss, at);
          expect(seams.length).toBeGreaterThan(at);
          expect({ loss, at, seam: seams[at], ...result })
            .toEqual({ loss, at, seam: clean.seams[at], outcome: "refused", submitted: 0, prompts: 0, processes: 1 });
        }
      }
    });
  });

  it("applies a later turn's settings to the live session without stopping its tasks", async () => {
    let answers = 0;
    const controls = {
      setModel: vi.fn().mockResolvedValue(undefined),
      applyFlagSettings: vi.fn().mockResolvedValue(undefined),
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    };
    const f = await fixture(async function* (_options, prompt) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "pnpm dev", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      for await (const message of prompt) {
        answers += 1;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: `answer-${answers}`, content: [{ type: "text", text: "OK" }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          ...(message.uuid ? { user_message_uuids: [message.uuid] } : {}) } as unknown as SDKMessage;
      }
    }, controls);
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }], model: "opus" });
    await f.waitForTurn();
    const mcpServers = { crm: { type: "http" as const, url: "http://127.0.0.1:9/mcp" } };
    const settings = { model: "sonnet", reasoningEffort: "high", executionMode: "auto" as const, mcpServers };
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Next" }], ...settings });
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledOnce();
    expect(controls.setModel).toHaveBeenCalledWith("sonnet");
    expect(controls.applyFlagSettings).toHaveBeenCalledWith({ effortLevel: "high" });
    expect(controls.setPermissionMode).toHaveBeenCalledWith("auto");
    expect(controls.setMcpServers).toHaveBeenCalledWith(mcpServers);
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Again" }], ...settings });
    await f.waitForTurn();
    expect(controls.setModel).toHaveBeenCalledOnce();
    // Only a new process takes new instructions; the running task keeps this one.
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Be brief" }], ...settings, instructions: "Be brief." });
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledOnce();
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(4);
    // A change Claude rejects fails the message rather than the task.
    controls.setPermissionMode.mockRejectedValueOnce(new Error("Unsupported mode"));
    await expect(f.backend.startTurn({ threadId, input: [{ type: "text", text: "Full access" }], ...settings,
      executionMode: "full-access" })).rejects.toThrow("Claude could not apply this message's settings while its background tasks run: Unsupported mode");
    expect(f.close).not.toHaveBeenCalled();
    expect(f.backend.listBackgroundTasks(threadId).terminals).toHaveLength(1);
    await f.backend.close();
  });

  it.each(["system", "loop_wakeup", "schedule_wakeup"])("reconnects the Job Monitor catalog for submitted and native prompts (%s)", async (source) => {
    let listed = true;
    let requested = true;
    let reloadWorks = true;
    const nativeWake = Promise.withResolvers<void>();
    const wakeCompleted = Promise.withResolvers<void>();
    const snapshots: boolean[] = [];
    const reconnectMcpServer = vi.fn(async () => { if (reloadWorks) listed = requested; });
    const mcpServerStatus = vi.fn(async (): Promise<Awaited<ReturnType<Query["mcpServerStatus"]>>> => [{
      name: "pwragent", status: "connected", tools: [
        { name: "cancel_monitor_delegation" }, ...(listed ? [{ name: "create_monitor_delegation" }] : []),
      ],
    }]);
    const f = await fixture(async function* (options, prompt) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "Fixture job", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      for await (const message of prompt) {
        snapshots.push(listed);
        yield { type: "result", subtype: "success", is_error: false, result: "OK",
          user_message_uuids: [message.uuid] } as unknown as SDKMessage;
        if (snapshots.length === 2) {
          await Promise.race([nativeWake.promise, new Promise<void>((resolve) => {
            options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
          })]);
          if (options.abortController!.signal.aborted) return;
          // Claude can announce a follow-up before requesting the prompt hook.
          yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
          await runPromptSubmit(options, { prompt: "Fixture native wake", source });
          snapshots.push(listed);
          yield { type: "result", subtype: "success", is_error: false, result: "OK" } as SDKMessage;
          wakeCompleted.resolve();
        }
      }
    }, { reconnectMcpServer, mcpServerStatus, setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }) });
    const backend = f.openBackend({ ...f.backendOptions, readJobMonitorCreationPreference: async () => requested });
    try {
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      const mcpServers = { pwragent: { type: "http" as const, url: "http://127.0.0.1:9/mcp" } };
      const turn = () => backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }],
        mcpServers, jobMonitorCreationEnabled: requested });
      await turn();
      await f.waitForTurn();

      requested = false;
      reloadWorks = false;
      await expect(turn()).rejects.toThrow("could not confirm the Job Monitors tool catalog");
      expect(snapshots).toEqual([true]);
      expect(f.close).not.toHaveBeenCalled();
      expect(backend.listBackgroundTasks(threadId).terminals).toHaveLength(1);

      reloadWorks = true;
      await turn();
      await f.waitForTurn();
      requested = true;
      nativeWake.resolve();
      await wakeCompleted.promise;
      await turn();
      await f.waitForTurn();
      expect(snapshots).toEqual([true, false, true, true]);
      expect(reconnectMcpServer.mock.calls).toEqual([["pwragent"], ["pwragent"], ["pwragent"]]);
      expect(f.run).toHaveBeenCalledOnce();
      expect(f.close).not.toHaveBeenCalled();
    } finally {
      await backend.close();
    }
  });

  it("releases the first prompt when the optional Job Monitor status probe never answers", async () => {
    const status = Promise.withResolvers<Awaited<ReturnType<Query["mcpServerStatus"]>>>();
    const f = await fixture(undefined, { mcpServerStatus: () => status.promise,
      setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }) });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    let accepted = false;
    const starting = f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }],
      mcpServers: { pwragent: { type: "http", url: "http://127.0.0.1:9/mcp" } }, jobMonitorCreationEnabled: true })
      .then(() => { accepted = true; });
    try {
      await vi.waitFor(() => expect(accepted).toBe(true), { timeout: 3_000 });
      await f.waitForTurn();
    } finally {
      status.resolve([]);
      await starting;
      await f.backend.close();
    }
  });

  it("relaunches for new instructions once no task would stop with the process", async () => {
    const firstGrants = vi.fn();
    const secondGrants = vi.fn();
    let releasedAtRelaunch: number | undefined;
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      if (options.resume) {
        releasedAtRelaunch = firstGrants.mock.calls.length;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "brief", content: [{ type: "text", text: "Brief." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Brief." } as SDKMessage;
        return;
      }
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "sleep", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "waiting", content: [{ type: "text", text: "Waiting." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", output_file: "", summary: "done" } as SDKMessage;
      // The session now waits for a follow-up, with no task left to lose.
      await new Promise<void>((resolve) => {
        options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const backend = f.openBackend({ ...f.backendOptions, taskFollowUpGraceMs: 60_000 });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Sleep" }], onSessionClosed: firstGrants });
    await f.waitForTurn();
    await vi.waitFor(() => expect(backend.listBackgroundTasks(threadId).terminals).toEqual([]));
    expect(backend.liveSessionThreadIds()).toEqual([threadId]);
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Be brief" }], instructions: "Be brief.",
      onSessionClosed: secondGrants });
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(f.queries[1]).toMatchObject({ resume: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", systemPrompt: { append: "Be brief." } });
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
    // The relaunching turn registered the same thread grants again, so the
    // old session must not revoke them out from under the new one.
    expect(releasedAtRelaunch).toBe(0);
    // Both grants go when the relaunched session closes.
    await vi.waitFor(() => expect(secondGrants).toHaveBeenCalledOnce());
    expect(firstGrants).toHaveBeenCalledOnce();
  });

  it("relaunches with a newly set environment once no task would stop with the process", async () => {
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      if (options.resume) {
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "built", content: [{ type: "text", text: "Built." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Built." } as SDKMessage;
        return;
      }
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "sleep", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "waiting", content: [{ type: "text", text: "Waiting." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", output_file: "", summary: "done" } as SDKMessage;
      await new Promise<void>((resolve) => {
        options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const backend = f.openBackend({ ...f.backendOptions, taskFollowUpGraceMs: 60_000 });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Sleep" }] });
    await f.waitForTurn();
    await vi.waitFor(() => expect(backend.listBackgroundTasks(threadId).terminals).toEqual([]));
    expect(f.queries[0]!.env?.NVM_DIR).not.toBe("/fixture/nvm");

    // The operator picked an environment; only a new process takes its PATH.
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Build" }],
      shellEnvironment: { PATH: "/fixture/node/bin:/usr/bin", NVM_DIR: "/fixture/nvm" } });
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(f.queries[1]).toMatchObject({
      resume: "5a85c1ad-85c1-4930-ae19-50f721ad13dd",
      env: expect.objectContaining({ PATH: "/fixture/node/bin:/usr/bin", NVM_DIR: "/fixture/nvm" }),
    });
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it.skipIf(process.platform === "win32")(
    "stages a host-managed CLAUDE_ENV_FILE for hydrated turns and cleans it up when the session closes",
    async () => {
      let observedEnvFilePath: string | undefined;
      let observedEnvFileContents: string | undefined;
      const f = await fixture(async function* (options) {
        observedEnvFilePath = options.env?.CLAUDE_ENV_FILE;
        if (observedEnvFilePath) {
          observedEnvFileContents = await readFile(observedEnvFilePath, "utf8");
        }
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "ok", content: [{ type: "text", text: "Done." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Done." } as SDKMessage;
      });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({
        threadId,
        input: [{ type: "text", text: "Run tests" }],
        shellEnvironment: { PATH: "/fixture/node/bin:/usr/bin", NVM_DIR: "/fixture/nvm" },
      });
      await f.waitForTurn();
      expect(observedEnvFilePath).toBeTruthy();
      expect(observedEnvFileContents).toContain("unfunction");
      expect(observedEnvFileContents).toContain("export PATH='/fixture/node/bin:/usr/bin'");
      expect(observedEnvFileContents).toContain("export NVM_DIR='/fixture/nvm'");

      await f.backend.close();
      await expect(readFile(observedEnvFilePath!, "utf8")).rejects.toThrow();
    },
  );

  it.skipIf(process.platform === "win32")(
    "filters blocked keys from both Claude SDK env and CLAUDE_ENV_FILE, and omits CLAUDE_ENV_FILE when only blocked keys exist",
    async () => {
      const observedEnvs: Array<Record<string, string | undefined>> = [];
      const observedEnvFiles: Array<string | undefined> = [];
      const f = await fixture(async function* (options) {
        observedEnvs.push({ ...options.env });
        observedEnvFiles.push(
          options.env?.CLAUDE_ENV_FILE
            ? await readFile(options.env.CLAUDE_ENV_FILE, "utf8")
            : undefined,
        );
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "ok", content: [{ type: "text", text: "Done." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Done." } as SDKMessage;
      });
      const first = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({
        threadId: first.threadId,
        input: [{ type: "text", text: "Run tests" }],
        shellEnvironment: {
          PATH: "/fixture/node/bin:/usr/bin",
          NVM_DIR: "/fixture/nvm",
          NODE_ENV: "development",
          NODE_OPTIONS: "--require=/tmp/evil.js",
          npm_lifecycle_event: "dev",
          DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
          ANTHROPIC_API_KEY: "api-secret",
          ANTHROPIC_AUTH_TOKEN: "auth-secret",
          ELECTRON_RENDERER_URL: "http://localhost:5175",
        },
      });
      await f.waitForTurn();
      expect(observedEnvs[0]?.PATH).toBe("/fixture/node/bin:/usr/bin");
      expect(observedEnvs[0]?.NVM_DIR).toBe("/fixture/nvm");
      expect(observedEnvFiles[0]).toContain("export PATH='/fixture/node/bin:/usr/bin'");
      expect(observedEnvFiles[0]).toContain("export NVM_DIR='/fixture/nvm'");
      for (const blocked of [
        "NODE_ENV",
        "NODE_OPTIONS",
        "npm_lifecycle_event",
        "DYLD_INSERT_LIBRARIES",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ELECTRON_RENDERER_URL",
      ]) {
        expect(observedEnvs[0]?.[blocked]).toBeUndefined();
        expect(observedEnvFiles[0]).not.toContain(`export ${blocked}=`);
      }

      const second = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({
        threadId: second.threadId,
        input: [{ type: "text", text: "Blocked only" }],
        shellEnvironment: {
          NODE_ENV: "development",
          NODE_OPTIONS: "--require=/tmp/evil.js",
          CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
        },
      });
      await f.waitForTurn();
      expect(observedEnvs[1]?.CLAUDE_ENV_FILE).toBeUndefined();
      expect(observedEnvFiles[1]).toBeUndefined();
      expect(observedEnvs[1]?.NODE_OPTIONS).toBeUndefined();
    },
  );

  it("runs a Plan turn in Claude's plan mode and shows its proposal as a plan card", async () => {
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      if (options.permissionMode === "plan") {
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "propose", content: [
          { type: "tool_use", id: "exit-plan", name: "ExitPlanMode", input: { plan: "## Plan\n1. Fix the lock\n2. Add a test" } },
        ] } } as SDKMessage;
        yield { type: "user", parent_tool_use_id: null, message: { content: [
          { type: "tool_result", tool_use_id: "exit-plan", content: "The operator has your plan.", is_error: true },
        ] } } as SDKMessage;
      }
      yield { type: "assistant", parent_tool_use_id: null, message: { id: `reply-${options.permissionMode}`, content: [{ type: "text", text: "Ready." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Ready." } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Plan the fix" }], collaborationMode: { mode: "plan" } });
    await f.waitForTurn();
    expect(f.queries[0].permissionMode).toBe("plan");
    expect(f.events.find((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { type?: string }).type === "plan")?.notification.params)
      .toMatchObject({ threadId, item: { id: "exit-plan", type: "plan", text: "## Plan\n1. Fix the lock\n2. Add a test" } });
    const entries = (await f.backend.readThread(threadId)).entries;
    expect(entries.filter((entry) => entry.type === "activity")).toEqual([]);
    expect(entries.find((entry) => entry.type === "plan")).toMatchObject({ id: "exit-plan", markdown: "## Plan\n1. Fix the lock\n2. Add a test" });
    // Plan applies to its own turn only.
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Implement it" }] });
    await f.waitForTurn();
    expect(f.queries[1].permissionMode).toBe("default");
  });

  it("gives Claude every directory linked to the thread except its working directory", async () => {
    const f = await fixture();
    const other = path.join(f.root, "other");
    const worktree = path.join(f.root, "wt");
    const attached = path.join(f.root, "attached");
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default", linkedDirectories: [
      { id: f.root, kind: "local", label: "root", path: f.root },
      { id: other, kind: "worktree", label: "other", path: other, worktreePath: worktree },
    ] });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }], attachedDirectories: [
      { id: attached, kind: "local", label: "attached", path: attached },
      { id: f.root, kind: "local", label: "root", path: f.root },
    ] });
    await f.waitForTurn();
    expect(f.queries[0].additionalDirectories).toEqual([attached, worktree].sort());
  });

  it("relaunches to give Claude a newly attached directory once no task would stop", async () => {
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      if (options.resume) {
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "seen", content: [{ type: "text", text: "Seen." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Seen." } as SDKMessage;
        return;
      }
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "sleep", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", output_file: "", summary: "done" } as SDKMessage;
      await new Promise<void>((resolve) => {
        options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });
    const backend = f.openBackend({ ...f.backendOptions, taskFollowUpGraceMs: 60_000 });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Sleep" }] });
    await f.waitForTurn();
    await vi.waitFor(() => expect(backend.listBackgroundTasks(threadId).terminals).toEqual([]));
    const attached = path.join(f.root, "attached");
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Look there" }],
      attachedDirectories: [{ id: attached, kind: "local", label: "attached", path: attached }] });
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(f.queries[0].additionalDirectories).toBeUndefined();
    expect(f.queries[1]).toMatchObject({ resume: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", additionalDirectories: [attached] });
  });

  describe("a setting only a new process takes, while Claude's own wake is pending", () => {
    const pwragent = { type: "http" as const, url: "http://127.0.0.1:9/mcp" };
    const settings: Array<{
      name: string;
      base?: Partial<Parameters<ClaudeBackend["startTurn"]>[0]>;
      change: (root: string) => Partial<Parameters<ClaudeBackend["startTurn"]>[0]>;
      applied: (root: string) => Partial<Options>;
    }> = [{
      name: "instructions",
      change: () => ({ instructions: "Be brief." }),
      applied: () => ({ systemPrompt: { type: "preset", preset: "claude_code", append: "Be brief." } }),
    }, {
      name: "an attached directory",
      change: (root) => ({ attachedDirectories: [{ id: path.join(root, "attached"), kind: "local", label: "attached", path: path.join(root, "attached") }] }),
      applied: (root) => ({ additionalDirectories: [path.join(root, "attached")] }),
    }, {
      name: "an environment",
      change: () => ({ shellEnvironment: { PATH: "/fixture/node/bin:/usr/bin", NVM_DIR: "/fixture/nvm" } }),
      applied: () => ({ env: expect.objectContaining({ PATH: "/fixture/node/bin:/usr/bin", NVM_DIR: "/fixture/nvm" }) }),
    }, {
      name: "tool rules",
      base: { mcpServers: {} },
      change: () => ({ mcpServers: { pwragent } }),
      applied: () => ({
        allowedTools: [
          CLAUDE_MCP_GATEWAY_TOOL,
          ...CLAUDE_FORGE_TOOLS,
          ...CLAUDE_SELF_GOVERNED_PWRAGENT_TOOLS,
          ...CLAUDE_TOKEN_MISER_RETRIEVAL_TOOLS,
        ],
      }),
    }];

    it.each(settings)("defers $name and keeps the process for the wake, then relaunches with it", async (setting) => {
      const loop = { id: "a1b2c3d4", schedule: "5 14 3 11 *", recurring: false, prompt: "/loop check the deploy" };
      const ended = Promise.withResolvers<void>();
      let second: SDKUserMessage | undefined;
      const f = await fixture(async function* (options, prompt) {
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
        if (options.resume) {
          yield { type: "assistant", parent_tool_use_id: null, message: { id: "relaunched", content: [{ type: "text", text: "Done." }] } } as SDKMessage;
          yield { type: "result", subtype: "success", is_error: false, result: "Done." } as SDKMessage;
          return;
        }
        const input = prompt[Symbol.asyncIterator]();
        await input.next();
        yield* scheduleLoopWakeup(options, loop.prompt);
        await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [loop] });
        yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
        const next = await input.next();
        // A relaunch closes this process's input instead.
        if (next.done) return;
        second = next.value as SDKUserMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "stopping", content: [{ type: "text", text: "Stopping the loop." }] } } as SDKMessage;
        await ended.promise;
        // Claude ended its loop, so nothing holds the process any more.
        await runHooks(options, "Stop", { stop_hook_active: false, session_crons: [] });
        yield { type: "result", subtype: "success", is_error: false, result: "stopped",
          user_message_uuids: [second.uuid] } as unknown as SDKMessage;
        await new Promise<void>((resolve) => {
          options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }, { setMcpServers: vi.fn().mockResolvedValue({ added: [], removed: [], errors: {} }) });
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: loop.prompt }], ...setting.base });
      await f.waitForTurn();
      expect(f.backend.listSessionWakes(threadId)).toHaveLength(1);
      expect(f.backend.backgroundTaskThreadIds()).toEqual([]);

      // A relaunch now would end the wake, so the live process takes the turn.
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Stop checking" }],
        ...setting.base, ...setting.change(f.root) });
      expect(f.run).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(second).toBeDefined());
      expect(f.close).not.toHaveBeenCalled();
      expect(f.backend.liveSessionThreadIds()).toEqual([threadId]);
      expect(f.backend.listSessionWakes(threadId)).toEqual([expect.objectContaining({ id: "a1b2c3d4", origin: "loop_wakeup" })]);

      ended.resolve();
      await f.waitForTurn();
      await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
      expect(f.close).toHaveBeenCalled();
      expect(f.backend.listSessionWakes(threadId)).toEqual([]);

      // With nothing held, the next turn's new process takes the setting.
      await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Again" }], ...setting.base, ...setting.change(f.root) });
      await f.waitForTurn();
      expect(f.run).toHaveBeenCalledTimes(2);
      expect(f.queries[0]).not.toMatchObject(setting.applied(f.root));
      expect(f.queries[1]).toMatchObject({ resume: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", ...setting.applied(f.root) });
      expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
    });
  });

  it("refuses to fork a thread while its turn is running", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      await gate;
      yield { type: "result", subtype: "success", is_error: false } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hi" }] });
    await expect(f.backend.forkThread({ sourceThreadId: threadId, cwd: f.root, executionMode: "default" }))
      .rejects.toThrow("finish before forking");
    finish();
    await f.waitForTurn();
    await expect(f.backend.forkThread({ sourceThreadId: threadId, cwd: f.root, executionMode: "default" })).resolves.toBeDefined();
  });

  it("forks a thread: copies its history and continues its session in a new one", async () => {
    let call = 0;
    const usage = vi.fn().mockResolvedValue({ session: { model_usage: { opus: {
      inputTokens: 40, outputTokens: 10, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      costUSD: 0.4, contextWindow: 200_000, maxOutputTokens: 32_000, webSearchRequests: 0,
    } } } });
    const f = await fixture(async function* () {
      call += 1;
      const sessionId = call === 1 ? "5a85c1ad-85c1-4930-ae19-50f721ad13dd" : "f0f0f0f0-0000-4000-8000-000000000002";
      yield { type: "system", subtype: "init", session_id: sessionId } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: `reply-${call}`, content: [{ type: "text", text: `Reply ${call}` }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: `Reply ${call}` } as SDKMessage;
    }, { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage } as Partial<Query>);
    const { threadId: sourceId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId: sourceId, input: [{ type: "text", text: "Remember PINEAPPLE" }] });
    await f.waitForTurn();
    await expect(f.backend.forkThread({ sourceThreadId: (await f.backend.startThread({ cwd: f.root, executionMode: "default" })).threadId,
      cwd: f.root, executionMode: "default" })).rejects.toThrow("no conversation to fork");

    const forkCwd = path.join(f.root, "fork-worktree");
    const { threadId } = await f.backend.forkThread({ sourceThreadId: sourceId, cwd: forkCwd, executionMode: "auto" });
    const fork = await f.backend.readThread(threadId);
    expect(fork.lastUserMessage).toBe("Remember PINEAPPLE");
    expect(fork.lastAssistantMessage).toBe("Reply 1");
    expect((await f.store.read(threadId)).thread).toMatchObject({ title: expect.stringContaining("(fork)"), executionMode: "auto" });
    // A fork of a fork that has not sent anything continues the same source.
    const { threadId: nestedId } = await f.backend.forkThread({ sourceThreadId: threadId, cwd: forkCwd, executionMode: "default" });
    expect((await f.store.read(nestedId)).forkFromSdkSessionId).toBe("5a85c1ad-85c1-4930-ae19-50f721ad13dd");
    expect((await f.backend.readThread(nestedId)).lastAssistantMessage).toBe("Reply 1");

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "What did I ask?" }] });
    await f.waitForTurn();
    expect(f.queries[1]).toMatchObject({ cwd: forkCwd, resume: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", forkSession: true });
    expect(f.queries[1].sessionId).toBeUndefined();
    // The fork reads its starting totals, so the copied history is not billed again.
    expect(usage).toHaveBeenCalled();
    const saved = await f.store.read(threadId);
    expect(saved.sdkSessionId).toBe("f0f0f0f0-0000-4000-8000-000000000002");
    expect(saved.forkFromSdkSessionId).toBeUndefined();
    // The source keeps its own session.
    expect((await f.store.read(sourceId)).sdkSessionId).toBe("5a85c1ad-85c1-4930-ae19-50f721ad13dd");

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Again" }] });
    await f.waitForTurn();
    expect(f.queries[2]).toMatchObject({ resume: "f0f0f0f0-0000-4000-8000-000000000002" });
    expect(f.queries[2].forkSession).toBeUndefined();
  });

  describe("stopping a turn while a background task runs", () => {
    const capabilities = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1"];
    async function stoppable(params: { capabilities?: string[]; answer?: boolean; interruptGraceMs?: number } = {}) {
      const interrupted = Promise.withResolvers<void>();
      const interrupt = vi.fn(async () => {
        interrupted.resolve();
        return { still_queued: [], cancelled: [] };
      });
      const f = await fixture(async function* (options) {
        // The SDK ends its stream when the query is aborted.
        const aborted = new Promise<void>((resolve) => {
          options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd",
          ...(params.capabilities ? { capabilities: params.capabilities } : {}) } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "launch", content: [{ type: "tool_use", id: "tool-bash", name: "Bash", input: { command: "pnpm dev", run_in_background: true } }],
        } } as SDKMessage;
        yield { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "tool-bash",
          description: "pnpm dev", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
        yield { type: "user", parent_tool_use_id: null, tool_use_result: { backgroundTaskId: "task-1" },
          message: { content: [{ type: "tool_result", tool_use_id: "tool-bash", content: "Command running in background with ID: task-1" }] } } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "reading", content: [{ type: "text", text: "Reading the logs." }] } } as SDKMessage;
        await Promise.race([interrupted.promise, aborted]);
        if (options.abortController!.signal.aborted) return;
        if (params.answer !== false) {
          yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Request interrupted by user"] } as unknown as SDKMessage;
        }
        await aborted;
      }, { interrupt });
      const backend = f.openBackend({ ...f.backendOptions, interruptGraceMs: params.interruptGraceMs ?? 5_000 });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      const turn = await backend.startTurn({ threadId, input: [{ type: "text", text: "Start the dev server" }] });
      await vi.waitFor(() => expect(backend.listBackgroundTasks(threadId).terminals).toHaveLength(1));
      await vi.waitFor(() => expect((backend.readThread(threadId)).then((replay) => replay.lastAssistantMessage))
        .resolves.toBe("Reading the logs."));
      return { ...f, backend, threadId, turn, interrupt };
    }

    it("interrupts Claude and keeps the process for the task", async () => {
      const f = await stoppable({ capabilities });
      await f.backend.interruptTurn(f.turn);
      expect(f.interrupt).toHaveBeenCalledWith({ cancelQueued: true });
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/cancelled", params: { turnId: f.turn.turnId } });
      expect(f.close).not.toHaveBeenCalled();
      expect(f.backend.liveSessionThreadIds()).toEqual([f.threadId]);
      expect(f.backend.listBackgroundTasks(f.threadId).terminals).toMatchObject([{ processId: "task-1" }]);
      const replay = await f.backend.readThread(f.threadId);
      expect(replay.threadStatus).toBe("idle");
      expect(replay.entries.find((entry) => entry.id === "tool-bash")).toMatchObject({ status: "in_progress" });
      await f.backend.close();
      expect(f.events.findLast((event) => event.notification.method === "item/completed"
        && (event.notification.params.item as { id?: string }).id === "tool-bash")?.notification.params)
        .toMatchObject({ item: { status: "cancelled" } });
    });

    it("ends the turn itself when Claude does not answer the interrupt", async () => {
      const f = await stoppable({ capabilities, answer: false, interruptGraceMs: 20 });
      await f.backend.interruptTurn(f.turn);
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/cancelled", params: { turnId: f.turn.turnId } });
      expect(f.close).not.toHaveBeenCalled();
      expect(f.backend.liveSessionThreadIds()).toEqual([f.threadId]);
      await f.backend.close();
    });

    it("ends the query at shutdown even when the CLI could keep its tasks", async () => {
      const f = await stoppable({ capabilities });
      await f.backend.interruptTurn(f.turn, { keepTasks: false });
      expect(f.interrupt).not.toHaveBeenCalled();
      expect(f.close).toHaveBeenCalled();
      expect(f.events.at(-1)?.notification.method).toBe("turn/cancelled");
      expect(f.backend.liveSessionThreadIds()).toEqual([]);
    });

    it("ends the turn at once when the interrupt dropped a prompt Claude had not started", async () => {
      let queued: SDKUserMessage | undefined;
      const interrupt = vi.fn(async () => ({ still_queued: [], cancelled: [queued!.uuid!] }));
      const f = await fixture(async function* (options, prompt) {
        const input = prompt[Symbol.asyncIterator]();
        await input.next();
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", capabilities } as SDKMessage;
        yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
        yield { type: "system", subtype: "task_started", task_id: "task-1", description: "pnpm dev", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "serving", content: [{ type: "text", text: "Serving." }] } } as SDKMessage;
        yield { type: "result", subtype: "success", is_error: false, result: "Serving." } as SDKMessage;
        yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
        queued = (await input.next()).value as SDKUserMessage;
        await new Promise<void>((resolve) => {
          options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }, { interrupt });
      const backend = f.openBackend({ ...f.backendOptions, interruptGraceMs: 60_000 });
      const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
      await backend.startTurn({ threadId, input: [{ type: "text", text: "Start the dev server" }] });
      await f.waitForTurn();
      const next = await backend.startTurn({ threadId, input: [{ type: "text", text: "Never mind" }] });
      await vi.waitFor(() => expect(queued).toBeDefined());
      await backend.interruptTurn(next);
      expect(interrupt).toHaveBeenCalledWith({ cancelQueued: true });
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/cancelled", params: { turnId: next.turnId } });
      expect(f.close).not.toHaveBeenCalled();
      expect(backend.listBackgroundTasks(threadId).terminals).toHaveLength(1);
      await backend.close();
    });

    it("ends the query when the CLI cannot drop queued messages", async () => {
      const f = await stoppable();
      await f.backend.interruptTurn(f.turn);
      expect(f.interrupt).not.toHaveBeenCalled();
      expect(f.close).toHaveBeenCalled();
      expect(f.events.at(-1)?.notification.method).toBe("turn/cancelled");
      expect(f.backend.liveSessionThreadIds()).toEqual([]);
      // The session closed the running row in memory after its last save; the
      // turn's end must save that change, or a restart shows it running.
      const lines = (await readFile(path.join(f.root, `${f.threadId}.jsonl`), "utf8")).trim().split("\n")
        .map((line) => JSON.parse(line) as { id?: string; type?: string; status?: string });
      const rows = lines.filter((line) => line.id === "tool-bash");
      expect(rows.at(-1)).toMatchObject({ status: "cancelled" });
      expect(lines.indexOf(rows.at(-1)!)).toBeLessThan(lines.findIndex((line) => line.type === "pwragent_turn_end"));
      expect((await f.store.entries(f.threadId)).find((entry) => entry.id === "tool-bash")).toMatchObject({
        status: "cancelled", turn: { id: f.turn.turnId, status: "cancelled" },
      });
    });
  });

  describe("stopping a turn while Claude's own wake is pending", () => {
    const capabilities = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1"];
    async function stoppable(params: { wake?: "loop" | "cron" }) {
      const assistantCompleted = Promise.withResolvers<AgentEvent["notification"]>();
      const writingWakeTool = Promise.withResolvers<void>();
      const releaseWakeToolWrite = Promise.withResolvers<void>();
      const interrupted = Promise.withResolvers<void>();
      const interrupt = vi.fn(async () => {
        interrupted.resolve();
        return { still_queued: [], cancelled: [] };
      });
      const prompt = "/loop check the deploy";
      const f = await fixture(async function* (options) {
        const aborted = new Promise<void>((resolve) => {
          options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", capabilities } as SDKMessage;
        if (params.wake === "loop") yield* scheduleLoopWakeup(options, prompt);
        if (params.wake === "cron") {
          await runHooks(options, "PostToolUse", {
            tool_name: "CronCreate", tool_use_id: "tool-cron", tool_input: { cron: "*/5 * * * *", prompt: "Check CI" },
            tool_response: { id: "e5f6a7b8", humanSchedule: "Every 5 minutes", recurring: true, nextFireAt: 4_000_000_000_000 },
          });
        }
        yield { type: "assistant", parent_tool_use_id: null, message: { id: "reading", content: [{ type: "text", text: "Reading the logs." }] } } as SDKMessage;
        await Promise.race([interrupted.promise, aborted]);
        if (options.abortController!.signal.aborted) return;
        yield { type: "result", subtype: "error_during_execution", is_error: true, errors: ["Request interrupted by user"] } as unknown as SDKMessage;
        await aborted;
      }, { interrupt }, ({ notification }) => {
        if (notification.method === "item/completed" && (notification.params.item as { id?: string }).id === "reading") {
          assistantCompleted.resolve(notification);
        }
      });
      if (params.wake === "loop") {
        releaseBeforeBackendClose.push(releaseWakeToolWrite.resolve);
        const append = f.store.append.bind(f.store);
        vi.spyOn(f.store, "append").mockImplementation(async (...args) => {
          if (args[1].some((entry) => entry.id === "tool-wake")) {
            writingWakeTool.resolve();
            await releaseWakeToolWrite.promise;
          }
          await append(...args);
        });
      }
      const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
      const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: prompt }] });
      const readThread = vi.spyOn(f.backend, "readThread");
      // The completion notification follows the persisted assistant entry.
      // Join it before reading replay, even when an earlier write stalls.
      const ready = assistantCompleted.promise;
      if (params.wake === "loop") {
        try {
          await writingWakeTool.promise;
          expect(readThread).not.toHaveBeenCalled();
          expect((await f.backend.readThread(threadId)).lastAssistantMessage).toBeUndefined();
        } finally {
          releaseWakeToolWrite.resolve();
        }
      }
      expect(await ready).toMatchObject({ params: {
        threadId, turnId: turn.turnId, item: { id: "reading", type: "agentMessage", text: "Reading the logs." },
      } });
      expect((await f.backend.readThread(threadId)).lastAssistantMessage).toBe("Reading the logs.");
      return { ...f, threadId, turn, interrupt };
    }

    it.each([
      { wake: "loop" as const, held: { origin: "loop_wakeup", prompt: "/loop check the deploy", nextFireAt: 4_000_000_000_000 } },
      { wake: "cron" as const, held: { id: "e5f6a7b8", origin: "cron", recurring: true, prompt: "Check CI" } },
    ])("interrupts Claude and keeps the process for a $wake wake", async ({ wake, held }) => {
      const f = await stoppable({ wake });
      // No task holds the process; only the wake does.
      expect(f.backend.backgroundTaskThreadIds()).toEqual([]);
      expect(f.backend.listSessionWakes(f.threadId)).toHaveLength(1);
      await f.backend.interruptTurn(f.turn);
      expect(f.interrupt).toHaveBeenCalledWith({ cancelQueued: true });
      expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/cancelled", params: { turnId: f.turn.turnId } });
      // Ending the process would end the wake with it.
      expect(f.close).not.toHaveBeenCalled();
      expect(f.backend.liveSessionThreadIds()).toEqual([f.threadId]);
      expect(f.backend.listSessionWakes(f.threadId)).toEqual([expect.objectContaining(held)]);
      await f.backend.close();
    });

    it("ends the query when neither a wake nor a task would stop with it", async () => {
      const f = await stoppable({});
      expect(f.backend.listSessionWakes(f.threadId)).toEqual([]);
      await f.backend.interruptTurn(f.turn);
      expect(f.interrupt).not.toHaveBeenCalled();
      expect(f.close).toHaveBeenCalled();
      expect(f.events.at(-1)?.notification.method).toBe("turn/cancelled");
      expect(f.backend.liveSessionThreadIds()).toEqual([]);
    });
  });

  it("closes a background launch row that no task event ever settled", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "launch", content: [{ type: "tool_use", id: "tool-bg", name: "Bash", input: { command: "sleep 60", run_in_background: true } }],
      } } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "bg-1" },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-bg", content: "Command running in background with ID: bg-1" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "started" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }] });
    await f.waitForTurn();
    const row = (await f.backend.readThread(threadId)).entries.find((entry) => entry.type === "activity");
    expect(row).toMatchObject({ status: "failed" });
  });

  it("settles a completed background sub-agent's tool row with its summary", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "spawn", content: [{ type: "tool_use", id: "tool-agent", name: "Agent", input: { description: "Audit the SDK" } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-agent", description: "Audit the SDK",
        task_type: "local_agent", subagent_type: "Explore", is_backgrounded: true } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { status: "async_launched", agentId: "agent-1" },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-agent", content: "Async agent launched." }] } } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "tool-agent",
        status: "completed", output_file: "", summary: "Audit done" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Audit" }] });
    await f.waitForTurn();
    await vi.waitFor(async () => expect((await f.backend.readThread(threadId)).entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "tool-agent", status: "completed", details: [expect.objectContaining({
        label: "Agent", status: "completed",
        command: expect.objectContaining({ rawCommand: "Agent", source: "tool", output: "Async agent launched.\n\nAudit done" }),
      })] }),
    ])));
  });

  it("reports a background sub-agent as a Sub-agents card, not an Actions row", async () => {
    const agentDone = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "spawn", content: [{ type: "tool_use", id: "tool-agent", name: "Agent", input: { description: "Audit the SDK", prompt: "..." } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-agent", description: "Audit the SDK",
        task_type: "local_agent", subagent_type: "Explore", is_backgrounded: true } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { status: "async_launched", agentId: "agent-1", description: "Audit the SDK", prompt: "..." },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-agent", content: "Async agent launched." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      // The sub-agent's own messages never open a turn.
      yield { type: "assistant", parent_tool_use_id: "tool-agent", message: {
        id: "sub", content: [{ type: "text", text: "Reading the SDK." }],
      } } as SDKMessage;
      // A progress frame's description is what the worker is doing now.
      yield { type: "system", subtype: "task_progress", task_id: "agent-1", tool_use_id: "tool-agent", description: "Searching for query(",
        usage: { total_tokens: 10, tool_uses: 3, duration_ms: 5 }, last_tool_name: "Grep" } as SDKMessage;
      await agentDone.promise;
      yield { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "tool-agent",
        status: "stopped", output_file: "", summary: "Stopped" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "noted" } as SDKMessage;
    });
    // A failed assertion must not leave the session parked, or cleanup hangs.
    onTestFinished(() => agentDone.resolve());
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Audit" }] });
    await f.waitForTurn();
    // The Actions panel lists commands. A sub-agent is a card in the
    // Sub-agents panel, and it still keeps the thread working.
    await vi.waitFor(() => expect(f.subAgentRecords.flatMap((record) => record.subAgents)).toEqual([
      { monitorId: "claude-native:agent-1", taskId: "agent-1", task: "Audit the SDK", status: "running",
        agentName: "Explore", startedAt: expect.any(Number) },
    ]));
    expect(f.backend.listBackgroundTasks(threadId).terminals).toEqual([]);
    // Claude takes another turn when it ends, so Waiting For still lists it.
    await vi.waitFor(() => expect(f.backend.listWaitingTasks(threadId)).toEqual([{
      itemId: "tool-agent", processId: "agent-1", command: "Audit the SDK", cwd: f.root,
      kind: "agent", agentType: "Explore", progress: "3 tool uses · last Grep",
      background: true, startedAt: expect.any(Number),
    }]));
    expect(f.backend.backgroundTaskThreadIds()).toEqual([threadId]);
    expect(f.backend.activeTaskCount(threadId)).toBe(1);
    // That line is published live and never recorded: the card keeps its task.
    const activityEvents = () => f.events
      .filter((event) => event.notification.method === "thread/subAgentActivity/updated")
      .map((event) => event.notification.params as { threadId: string; activities: unknown[] });
    await vi.waitFor(() => expect(activityEvents().at(-1)).toEqual({
      threadId, activities: [{ monitorId: "claude-native:agent-1", activity: "Searching for query(" }],
    }));
    expect(f.subAgentRecords.flatMap((record) => record.subAgents)).toHaveLength(1);
    expect(f.subAgentRecords.every((record) => record.threadId === threadId)).toBe(true);
    expect(f.events.filter((event) => event.notification.method === "thread/backgroundTasks/updated")
      .flatMap((event) => (event.notification.params as { tasks: unknown[] }).tasks)).toEqual([]);
    expect(f.events.filter((event) => event.notification.method === "turn/started")).toHaveLength(1);
    agentDone.resolve();
    await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
    expect(f.subAgentRecords.flatMap((record) => record.subAgents).at(-1)).toMatchObject({
      monitorId: "claude-native:agent-1", status: "cancelled", lastMessage: "Stopped",
    });
    // An ended sub-agent is doing nothing now.
    expect(activityEvents().at(-1)).toEqual({ threadId, activities: [], cleared: ["claude-native:agent-1"] });
    expect(f.backend.backgroundTaskThreadIds()).toEqual([]);
    expect(f.backend.listWaitingTasks(threadId)).toEqual([]);
    expect(f.events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(1);
    expect(f.events.find((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { id?: string }).id === "tool-agent")?.notification.params)
      .toMatchObject({ turnId: started.turnId, item: { status: "cancelled" } });
  });

  it("sends only the line of the sub-agent that moved on, however many run", async () => {
    const agentsDone = Promise.withResolvers<void>();
    const progress = (taskId: string, description: string) => ({ type: "system", subtype: "task_progress", task_id: taskId,
      tool_use_id: `tool-${taskId}`, description, usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 }, last_tool_name: "Bash" }) as SDKMessage;
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13de" } as SDKMessage;
      for (const taskId of ["agent-1", "agent-2", "agent-3"]) {
        yield { type: "system", subtype: "task_started", task_id: taskId, tool_use_id: `tool-${taskId}`, description: `Audit ${taskId}`,
          task_type: "local_agent", subagent_type: "general-purpose", is_backgrounded: true } as SDKMessage;
        yield progress(taskId, `Reading ${taskId}.ts`);
      }
      yield progress("agent-2", "Running ls src");
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      await agentsDone.promise;
    });
    onTestFinished(() => agentsDone.resolve());
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Audit" }] });
    await f.waitForTurn();
    const activityEvents = () => f.events
      .filter((event) => event.notification.method === "thread/subAgentActivity/updated")
      .map((event) => event.notification.params);
    // One event per line change, each naming that one line.
    await vi.waitFor(() => expect(activityEvents()).toEqual([
      { threadId, activities: [{ monitorId: "claude-native:agent-1", activity: "Reading agent-1.ts" }] },
      { threadId, activities: [{ monitorId: "claude-native:agent-2", activity: "Reading agent-2.ts" }] },
      { threadId, activities: [{ monitorId: "claude-native:agent-3", activity: "Reading agent-3.ts" }] },
      { threadId, activities: [{ monitorId: "claude-native:agent-2", activity: "Running ls src" }] },
    ]));
    agentsDone.resolve();
    await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
    expect(activityEvents().at(-1)).toEqual({ threadId, activities: [],
      cleared: ["claude-native:agent-1", "claude-native:agent-2", "claude-native:agent-3"] });
  });

  it("keeps a sub-agent's card and task rows when its activity line cannot be published", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13df" } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-agent-1", description: "Audit agent-1",
        task_type: "local_agent", subagent_type: "general-purpose", is_backgrounded: true } as SDKMessage;
      yield { type: "system", subtype: "task_progress", task_id: "agent-1", tool_use_id: "tool-agent-1", description: "Reading a.ts",
        usage: { total_tokens: 1, tool_uses: 1, duration_ms: 1 }, last_tool_name: "Read" } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "tool-agent-1",
        status: "completed", output_file: "", summary: "Audit done" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    });
    // The line is live only; losing it must not cost what is recorded or listed.
    const backend = f.openBackend({ ...f.backendOptions, emit: async (event) => {
      if (event.notification.method === "thread/subAgentActivity/updated") throw new Error("renderer gone");
      await f.backendOptions.emit(event);
    } });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Audit" }] });
    await vi.waitFor(() => expect(backend.liveSessionThreadIds()).toEqual([]));
    expect(f.subAgentRecords.flatMap((record) => record.subAgents).at(-1)).toMatchObject({
      monitorId: "claude-native:agent-1", status: "success",
    });
    expect(f.events.filter((event) => event.notification.method === "turn/completed")
      .map((event) => (event.notification.params as { turn?: { status?: string } }).turn?.status)).toEqual(["completed"]);
  });

  it("retries a sub-agent card whose write failed", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "spawn", content: [{ type: "tool_use", id: "tool-agent", name: "Agent", input: { description: "Audit the SDK" } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-agent", description: "Audit the SDK",
        task_type: "local_agent", subagent_type: "Explore", is_backgrounded: true } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { status: "async_launched", agentId: "agent-1" },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-agent", content: "Async agent launched." }] } } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "tool-agent",
        status: "completed", output_file: "", summary: "Audit done" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    });
    const saved: string[] = [];
    let attempts = 0;
    const backend = f.openBackend({
      ...f.backendOptions,
      recordSubAgents: async ({ subAgents }) => {
        attempts += 1;
        // The first write fails, as a busy or closing database would.
        if (attempts === 1) throw new Error("database is locked");
        saved.push(...subAgents.map((card) => card.status));
      },
    });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Audit" }] });
    await f.waitForTurn();
    await vi.waitFor(() => expect(backend.liveSessionThreadIds()).toEqual([]));
    // The running card failed once, was written on the next event, then ended.
    expect(saved).toEqual(["running", "success"]);
  });

  it("preserves a sub-agent's settled card when its process closes after a live-set removal", async () => {
    const f = await fixture(async function* () {
      const snapshot = { type: "system", subtype: "background_tasks_changed", session_id: "session" } as const;
      yield { ...snapshot, uuid: "00000000-0000-4000-8000-000000000001", tasks: [
        { task_id: "agent", description: "Check", task_type: "local_agent" },
      ] };
      yield { ...snapshot, uuid: "00000000-0000-4000-8000-000000000002", tasks: [] };
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Check" }] });
    await f.waitForTurn();
    expect(f.subAgentRecords.flatMap(({ subAgents }) => subAgents.map((card) => card.status)))
      .toEqual(["running", "success"]);
  });

  it("ends a running sub-agent's card when Claude's process ends without settling it", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "spawn", content: [{ type: "tool_use", id: "tool-agent", name: "Agent", input: { description: "Audit the SDK" } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-agent", description: "Audit the SDK",
        task_type: "local_agent", subagent_type: "general-purpose", is_backgrounded: true } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { status: "async_launched", agentId: "agent-1" },
        message: { content: [{ type: "tool_result", tool_use_id: "tool-agent", content: "Async agent launched." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Audit" }] });
    await f.waitForTurn();
    await vi.waitFor(() => expect(f.backend.liveSessionThreadIds()).toEqual([]));
    // A card left running would say "working" forever.
    expect(f.subAgentRecords.flatMap((record) => record.subAgents).map((card) => card.status))
      .toEqual(["running", "failure"]);
  });

  it("does not wait on a foreground task that sends no notification", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "run", content: [{ type: "tool_use", id: "tool-fg", name: "Bash", input: { command: "ls" } }],
      } } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "fg-1", tool_use_id: "tool-fg", description: "ls",
        task_type: "local_bash", is_backgrounded: false } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "tool-fg", content: "README.md" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "List" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
    expect(f.events.find((event) => event.notification.method === "item/completed"
      && (event.notification.params.item as { id?: string }).id === "tool-fg")?.notification.params)
      .toMatchObject({ item: { status: "completed" } });
  });

  it("ends the turn at Claude's idle state once it reports one", async () => {
    const idle = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
      await idle.promise;
      yield { type: "system", subtype: "session_state_changed", state: "idle" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Hello" }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
    idle.resolve();
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it("drains the pending read when the task follow-up grace expires", async () => {
    const closed = Promise.withResolvers<void>();
    const f = await fixture(async function* (_options, prompt) {
      const input = prompt[Symbol.asyncIterator]();
      await input.next();
      yield { type: "system", subtype: "task_started", task_id: "one", description: "Run", is_backgrounded: true } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Started" } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "one", status: "completed", summary: "Done" } as SDKMessage;
      await input.next(); // CLI waits for stdin EOF while PwrAgent awaits its next output.
      yield { type: "system", subtype: "session_writes_lost", uuid: "00000000-0000-4000-8000-000000000001",
        session_id: "one", error_code: "ENOSPC", lost: ["transcript"], transcript_session_ids: ["one"] };
    });
    const backend = f.openBackend({ ...f.backendOptions, taskFollowUpGraceMs: 1 });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Run" }], onSessionClosed: closed.resolve });
    await closed.promise;
    expect(f.events.flatMap(({ notification }) => notification.method === "warning" ? [notification.params.message] : []))
      .toContainEqual(expect.stringContaining("ENOSPC"));
    expect(f.events.filter(({ notification }) => notification.method === "turn/completed")).toHaveLength(1);
  });

  it("closes the session when Claude runs no follow-up for a settled task", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "system", subtype: "task_started", task_id: "task-1", description: "sleep", task_type: "local_bash", is_backgrounded: true } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "waiting", content: [{ type: "text", text: "Sleeping." }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as SDKMessage;
      yield { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed", output_file: "", summary: "done" } as SDKMessage;
      // The CLI stays connected; nothing else arrives.
      await new Promise<void>(() => {});
    });
    const backend = f.openBackend({ ...f.backendOptions, taskFollowUpGraceMs: 50, exitNoticeDrainMs: 10 });
    const { threadId } = await backend.startThread({ cwd: f.root, executionMode: "default" });
    const started = Date.now();
    await backend.startTurn({ threadId, input: [{ type: "text", text: "Sleep" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
    await vi.waitFor(() => expect(backend.liveSessionThreadIds()).toEqual([]));
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.events.filter((event) => event.notification.method === "turn/started")).toHaveLength(1);
  });

  it("reports Claude's error when a turn fails before acknowledging a steer", async () => {
    const finish = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      await finish.promise;
      yield { type: "result", subtype: "error_during_execution", is_error: true,
        errors: ["Claude API request failed"] } as unknown as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }] });
    await f.backend.steerTurn({ threadId, expectedTurnId: turn.turnId, input: [{ type: "text", text: "Correction" }] });
    finish.resolve();
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Claude API request failed" } },
    } });
  });

  it("fails a turn whose error result has no text", async () => {
    const f = await fixture(async function* () {
      yield { type: "result", subtype: "error_during_execution", is_error: true, errors: [] } as unknown as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Claude reported an error without details (error_during_execution)." } },
    } });
  });
});

describe("Claude permission bridge", () => {
  it("maps the existing execution modes onto SDK modes", () => {
    expect(["default", "auto", "full-access"].map((mode) => claudePermissionMode(mode as "default" | "auto" | "full-access")))
      .toEqual(["default", "auto", "bypassPermissions"]);
  });

  it("pre-allows only the gateway's invocation tool and the forge tools, and only on PwrAgent's own server", () => {
    const server = { type: "http" as const, url: "http://127.0.0.1:9/mcp" };
    const allowed = claudeAllowedTools({ pwragent: server, crm: server });
    expect(allowed).toEqual([
      "mcp__pwragent__call_mcp_tool",
      ...CLAUDE_FORGE_TOOLS,
      ...CLAUDE_SELF_GOVERNED_PWRAGENT_TOOLS,
      ...CLAUDE_TOKEN_MISER_RETRIEVAL_TOOLS,
    ]);
    expect(allowed).toEqual(expect.arrayContaining([
      "mcp__pwragent__get_forge_status",
      "mcp__pwragent__get_pull_request",
      "mcp__pwragent__create_pull_request",
      "mcp__pwragent__submit_pull_request_review",
      "mcp__pwragent__merge_pull_request",
    ]));
    // Tools the forge policy does not govern keep Claude's own card.
    for (const tool of ["search_mcp_tools", "mutate_thread", "send_message_to_thread", "watch_thread_pull_request"]) {
      expect(allowed).not.toContain(`mcp__pwragent__${tool}`);
    }
    // A connection server is named pwragent_<name>_<hash>, never pwragent itself.
    expect(claudeAllowedTools({ pwragent_crm: server })).toEqual([]);
    expect(claudeAllowedTools({})).toEqual([]);
    expect(claudeAllowedTools(undefined)).toEqual([]);
  });

  // The policy gate owns every tool in the forge family, so a new forge tool
  // must not ship with Claude asking before the gate does.
  it("pre-allows exactly the forge family that PwrAgent's server advertises", () => {
    const forge = buildForgeToolDefinitions({}).map((definition) => `mcp__${definition.namespace}__${definition.name}`);
    expect(new Set(forge).size).toBe(forge.length);
    expect([...CLAUDE_FORGE_TOOLS].sort()).toEqual(forge.sort());
  });

  it("counts only bypass permissions and Auto as relaxed approval modes", () => {
    expect((["bypassPermissions", "auto", "default", "acceptEdits", "plan", "dontAsk"] as const)
      .map((mode) => threadExecutionModeForClaudePermission(mode)))
      .toEqual(["full-access", "auto", "default", "default", "default", "default"]);
  });

  it.each([
    ["accept", "allow"], ["approve", "allow"], ["decline", "deny"], ["cancel", "deny"], ["unexpected", "deny"],
  ])("maps %s to %s without persisting permission rules", async (decision, behavior) => {
    const request = vi.fn().mockResolvedValue({ decision });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });
    const result = await handler("Bash", { command: "git status" }, { signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      method: "item/commandExecution/requestApproval",
      params: expect.objectContaining({ command: "git status", threadId: "thread", turnId: "turn" }),
    }), expect.any(AbortSignal));
    expect(result?.behavior).toBe(behavior);
    expect(result).not.toHaveProperty("updatedPermissions");
  });

  it("asks Claude Code's own artifact question and keeps its fields out of the card", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "accept" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });
    // Captured from Claude Code 2.1.303's publish permission request.
    const input = {
      file_path: "/repo/settings.html", title: "Settings screen",
      __artifactPlanConsentAsk: false, __artifactPublishSourcePin: { path: "/repo/settings.html", sha256: "511a" },
    };
    const question = "Claude wants to publish \"/repo/settings.html\", uploading it to claude.ai (Anthropic's servers) "
      + "to host as the page \"Settings screen\". It stays private to you until you share it.";
    const result = await handler("Artifact", input, {
      signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request",
      decisionReason: question, description: "publish \"Settings screen\" as an artifact",
    } as Parameters<typeof handler>[2]);
    const params = request.mock.calls[0]?.[0].params as Record<string, unknown>;
    expect(params).toMatchObject({
      toolName: "Artifact", prompt: question, reason: question,
      arguments: { file_path: "/repo/settings.html", title: "Settings screen" },
    });
    expect(params).not.toHaveProperty("command");
    expect(JSON.stringify(params.arguments)).not.toContain("__artifact");
    // The CLI gets its own fields back.
    expect(result).toEqual({ behavior: "allow", updatedInput: input });
  });

  it("shows an artifact request's input when Claude Code gives no question", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "decline" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });
    await handler("ArtifactData", { action: "set", url: "https://claude.ai/artifact/x", __artifactPublishTarget: null }, {
      signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request",
    });
    const params = request.mock.calls[0]?.[0].params as Record<string, unknown>;
    expect(params.command).toBe("ArtifactData: {\"action\":\"set\",\"url\":\"https://claude.ai/artifact/x\"}");
    expect(params).not.toHaveProperty("prompt");
  });

  it("shows another tool's `__` arguments, which the call sends", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "decline" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });
    const input = { query: "x", __meta: { scope: "all" } };
    await handler("mcp__crm__search", input, { signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
    expect(request.mock.calls[0]?.[0].params).toMatchObject({
      arguments: input,
      acpMcpToolName: "crm / search",
      acpMcpToolDetail: JSON.stringify(input, null, 2),
    });
  });

  it("falls back to the CLI's short description of an artifact request", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "decline" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });
    await handler("Artifact", { action: "delete", url: "https://claude.ai/artifact/x" }, {
      signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request",
      description: "Permanently delete \"Settings screen\"?",
    } as Parameters<typeof handler>[2]);
    expect(request.mock.calls[0]?.[0].params).toMatchObject({ prompt: "Permanently delete \"Settings screen\"?" });
  });

  it("answers a request to leave plan mode without an approval card", async () => {
    const request = vi.fn();
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => true, request, cancelRequest: async () => {} });
    const result = await handler("ExitPlanMode", { plan: "1. Do it" }, { signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
    expect(request).not.toHaveBeenCalled();
    expect(result).toMatchObject({ behavior: "deny", message: expect.stringContaining("end your turn") });
  });

  // Claude's plan mode still calls canUseTool for an allowed forge write.
  // Accepting its card led to the forge policy's card for the same call.
  it.each([
    "create_pull_request", "add_issue_comment", "rerun_failed_ci_jobs", "merge_pull_request",
  ])("refuses the forge write %s in a plan turn without a card", async (operation) => {
    const request = vi.fn();
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => true, request, cancelRequest: async () => {} });
    const result = await handler(`mcp__pwragent__${operation}`, { title: "Fix" }, { signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
    expect(request).not.toHaveBeenCalled();
    expect(result).toEqual({
      behavior: "deny",
      message: `This is a plan turn, which is read-only, so PwrAgent did not run ${operation}. `
        + "Put this step in your plan. The operator will reply when the plan should be implemented.",
    });
  });

  it("leaves forge reads, other tools and turns that are not plan turns to their usual path", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "accept" });
    const signal = () => ({ signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
    const planHandler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => true, request, cancelRequest: async () => {} });
    // A forge read reaches the handler only if plan mode stops treating it as read-only.
    await expect(planHandler("mcp__pwragent__get_pull_request", { number: 1 }, signal())).resolves.toMatchObject({ behavior: "allow" });
    await expect(planHandler("mcp__pwragent__mutate_thread", { title: "x" }, signal())).resolves.toMatchObject({ behavior: "allow" });
    // A connection server's tool of the same name is not a forge tool.
    await expect(planHandler("mcp__pwragent_crm__create_pull_request", {}, signal())).resolves.toMatchObject({ behavior: "allow" });
    const defaultHandler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => false, request, cancelRequest: async () => {} });
    await expect(defaultHandler("mcp__pwragent__create_pull_request", { title: "Fix" }, signal())).resolves.toMatchObject({ behavior: "allow" });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("refuses every forge write and no forge read in a plan turn", async () => {
    const handler = createClaudePermissionHandler({
      threadId: "thread", turnId: () => "turn", planTurn: () => true, cancelRequest: async () => {},
      request: async () => ({ decision: "accept" }),
    });
    const refused: string[] = [];
    for (const tool of CLAUDE_FORGE_TOOLS) {
      const result = await handler(tool, {}, { signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
      if (result?.behavior === "deny") refused.push(tool.slice("mcp__pwragent__".length));
    }
    expect(refused.sort()).toEqual([...FORGE_PR_WRITE_OPERATIONS].sort());
  });

  it("passes a plan turn's gateway call to the gateway without a card", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "decline" });
    const input = { connectionId: "one", toolName: "lookup", schemaRevision: "r1", arguments: { id: "fixture" } };
    const context = () => ({
      signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request",
      mcpServer: { name: "pwragent", source: "sdk" },
    });
    const planHandler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => true, request, cancelRequest: async () => {} });
    await expect(planHandler(CLAUDE_MCP_GATEWAY_TOOL, input, context())).resolves.toEqual({ behavior: "allow", updatedInput: input });
    expect(request).not.toHaveBeenCalled();
    // Outside a plan turn, an operator's own ask rule still gets its card.
    const defaultHandler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => false, request, cancelRequest: async () => {} });
    await expect(defaultHandler(CLAUDE_MCP_GATEWAY_TOOL, input, context())).resolves.toMatchObject({ behavior: "deny" });
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps an explicit gateway ask rule's card in a plan turn", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "decline" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => true, request, cancelRequest: async () => {} });
    const result = await handler(CLAUDE_MCP_GATEWAY_TOOL, {}, {
      signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request",
      mcpServer: { name: "pwragent", source: "sdk" },
      matchedAskRule: { source: "user", toolName: CLAUDE_MCP_GATEWAY_TOOL },
    });
    expect(request).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ behavior: "deny" });
  });

  it.each([
    { name: "pwragent", source: "project" },
    { name: "pwragent", source: "user" },
    { name: "pwragent_crm", source: "sdk" },
    undefined,
  ])("keeps a plan turn's card for an unverified gateway origin %j", async (mcpServer) => {
    const request = vi.fn().mockResolvedValue({ decision: "decline" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => true, request, cancelRequest: async () => {} });
    const result = await handler(CLAUDE_MCP_GATEWAY_TOOL, {}, {
      signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request", mcpServer,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ behavior: "deny" });
  });

  it("asks the operator before Claude leaves a plan mode it entered on its own", async () => {
    const request = vi.fn().mockResolvedValue({ decision: "accept" });
    const handler = createClaudePermissionHandler({ threadId: "thread", turnId: () => "turn", planTurn: () => false, request, cancelRequest: async () => {} });
    const result = await handler("ExitPlanMode", { plan: "1. Do it" }, { signal: new AbortController().signal, toolUseID: "tool", requestId: "sdk-request" });
    expect(request).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ behavior: "allow" });
  });

  it("settles and removes a pending approval on cancellation", async () => {
    const controller = new AbortController();
    const cancelRequest = vi.fn().mockResolvedValue(undefined);
    const handler = createClaudePermissionHandler({
      threadId: "thread", turnId: () => "turn", cancelRequest,
      request: async () => await new Promise(() => {}),
    });
    const result = handler("Write", { file_path: "/fixture/file" }, { signal: controller.signal, toolUseID: "tool", requestId: "sdk-request" });
    controller.abort();
    await expect(result).resolves.toMatchObject({ behavior: "deny", interrupt: true });
    expect(cancelRequest).toHaveBeenCalledOnce();
  });

  it("returns questionnaire answers in the SDK tool input", async () => {
    const handler = createClaudePermissionHandler({
      threadId: "thread", turnId: () => "turn", cancelRequest: async () => {},
      request: async () => ({ answers: { "0": { answers: ["Blue"] } } }),
    });
    await expect(handler("AskUserQuestion", { questions: [{ question: "Color?", header: "Color", options: [{ label: "Blue", description: "Blue" }] }] },
      { signal: new AbortController().signal, toolUseID: "question", requestId: "sdk-request" }))
      .resolves.toMatchObject({ behavior: "allow", updatedInput: { answers: { "Color?": "Blue" } } });
  });

  it("asks a multi-select AskUserQuestion as one and returns every choice", async () => {
    const request = vi.fn(async (_request: unknown) => ({ answers: { "0": { answers: ["Blue", "Green"] } } }));
    const handler = createClaudePermissionHandler({
      threadId: "thread", turnId: () => "turn", cancelRequest: async () => {}, request,
    });
    await expect(handler("AskUserQuestion", { questions: [{
      question: "Colors?", header: "Colors", multiSelect: true,
      options: [{ label: "Blue", description: "", preview: "x".repeat(5000) }, { label: "Green", description: "" }],
    }] }, { signal: new AbortController().signal, toolUseID: "question", requestId: "sdk-request" }))
      .resolves.toMatchObject({ behavior: "allow", updatedInput: { answers: { "Colors?": "Blue, Green" } } });
    expect(request.mock.lastCall![0]).toMatchObject({
      method: "item/tool/requestUserInput",
      params: { questions: [{ id: "0", question: "Colors?", multiSelect: true, options: [
        { label: "Blue", preview: "x".repeat(4095) + "…" }, { label: "Green" },
      ] }] },
    });
  });
});

describe("Claude MCP elicitation bridge", () => {
  const signal = () => ({ signal: new AbortController().signal, requestId: "sdk-request" });

  it("shows a turn's MCP elicitation on the operator's card instead of declining it", async () => {
    const f = await fixture();
    const request = vi.fn().mockResolvedValue({ action: "accept", content: { region: "us-east-1" }, _meta: null });
    f.backendOptions.request = request;
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Deploy" }] });
    await f.waitForTurn();

    const onElicitation = f.queries[0]?.onElicitation;
    expect(onElicitation).toBeTypeOf("function");
    await expect(onElicitation!({
      serverName: "deploy", message: "Which region?", mode: "form",
      requestedSchema: { type: "object", properties: { region: { type: "string" } }, required: ["region"] },
    }, signal())).resolves.toEqual({ action: "accept", content: { region: "us-east-1" } });
    expect(request).toHaveBeenCalledWith({
      method: "mcpServer/elicitation/request",
      params: {
        threadId, turnId, requestId: expect.any(String), serverName: "deploy", mode: "form",
        message: "Which region?", _meta: null,
        requestedSchema: { type: "object", properties: { region: { type: "string" } }, required: ["region"] },
      },
    }, expect.any(AbortSignal));
  });

  it("sends a 2026-07-28 URL request without an elicitationId and accepts it without content", async () => {
    const request = vi.fn().mockResolvedValue({ action: "accept", content: {}, _meta: null });
    const handler = createClaudeElicitationHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });

    await expect(handler({
      serverName: "billing", message: "Confirm the refund.", mode: "url",
      url: "https://pay.example.com/refunds/4417", displayName: "Billing",
    }, signal())).resolves.toEqual({ action: "accept" });
    expect(request.mock.calls[0]?.[0]).toEqual({
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread", turnId: "turn", requestId: expect.any(String), serverName: "billing", mode: "url",
        message: "Confirm the refund.", url: "https://pay.example.com/refunds/4417",
        _meta: { connector_name: "Billing" },
      },
    });
  });

  it("treats a schema-less form as a confirmation", async () => {
    const request = vi.fn().mockResolvedValue({ action: "accept", content: {}, _meta: null });
    const handler = createClaudeElicitationHandler({ threadId: "thread", turnId: () => "turn", request, cancelRequest: async () => {} });

    await expect(handler({ serverName: "crm", message: "Close the ticket?" }, signal()))
      .resolves.toEqual({ action: "accept", content: {} });
    expect(request.mock.calls[0]?.[0].params).toMatchObject({
      mode: "form", requestedSchema: { type: "object", properties: {} },
    });
  });

  it.each([
    [{ action: "decline", content: null, _meta: null }, { action: "decline" }],
    [{ action: "cancel", content: null, _meta: null }, { action: "cancel" }],
    // The registry settles a withdrawn request with a generic cancel.
    [{ decision: "cancel" }, { action: "cancel" }],
    [undefined, { action: "cancel" }],
  ])("returns %o as %o with no content", async (response, expected) => {
    const handler = createClaudeElicitationHandler({
      threadId: "thread", turnId: () => "turn", cancelRequest: async () => {},
      request: vi.fn().mockResolvedValue(response),
    });

    await expect(handler({ serverName: "crm", message: "Continue?", mode: "form",
      requestedSchema: { type: "object", properties: {} } }, signal())).resolves.toEqual(expected);
  });

  it("withdraws the card and dismisses the request when the turn stops", async () => {
    const controller = new AbortController();
    const cancelRequest = vi.fn().mockResolvedValue(undefined);
    const handler = createClaudeElicitationHandler({
      threadId: "thread", turnId: () => "turn", cancelRequest,
      request: async () => await new Promise(() => {}),
    });
    const result = handler({ serverName: "crm", message: "Continue?" }, { signal: controller.signal, requestId: "sdk-request" });
    controller.abort();

    await expect(result).resolves.toEqual({ action: "cancel" });
    expect(cancelRequest).toHaveBeenCalledOnce();
  });
});

describe("Claude transcript fidelity", () => {
  const init = { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
  const result = { type: "result", subtype: "success", is_error: false, result: "done" } as SDKMessage;
  const call = (id: string, name: string, input: Record<string, unknown>) => ({
    type: "assistant", parent_tool_use_id: null, message: { id: `message-${id}`, content: [{ type: "tool_use", id, name, input }] },
  }) as SDKMessage;
  const answer = (id: string, content: string, toolUseResult?: unknown) => ({
    type: "user", parent_tool_use_id: null, tool_use_result: toolUseResult,
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  }) as SDKMessage;

  it("shows a successful edit as a diff, live and in the replay", async () => {
    let cwd = "";
    const f = await fixture(async function* () {
      yield init;
      yield call("edit-1", "Edit", { file_path: path.join(cwd, "src", "app.ts"), old_string: "a", new_string: "b" });
      yield answer("edit-1", "The file has been updated.", {
        filePath: path.join(cwd, "src", "app.ts"), oldString: "a", newString: "b", originalFile: "a\n",
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }],
        userModified: false, replaceAll: false,
      });
      yield result;
    });
    cwd = f.root;
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Edit" }] });
    await f.waitForTurn();
    const diffEvent = f.events.find((event) => event.notification.method === "turn/diff/updated");
    expect(diffEvent?.notification.params).toMatchObject({
      threadId, diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-a\n+b",
    });
    const row = (await f.backend.readThread(threadId)).entries.find((entry) => entry.type === "activity");
    expect(row).toMatchObject({ summary: "Edited app.ts", status: "completed", details: [{
      kind: "write", label: "Edited app.ts", path: path.join(f.root, "src", "app.ts"),
      fileDiff: { kind: "update", additions: 1, removals: 1, diff: expect.stringContaining("+b") },
    }] });
  });

  it("draws a tool result's images on its row instead of their base64, live and in the replay", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    let cwd = "";
    const f = await fixture(async function* () {
      yield init;
      // Read answers a PNG with one image block and no text; this one also
      // omits media_type, as the transcript that reported the bug did.
      yield call("read-1", "Read", { file_path: path.join(cwd, "shot.png") });
      yield { type: "user", parent_tool_use_id: null, message: { content: [
        { type: "tool_result", tool_use_id: "read-1", content: [{ type: "image", source: { type: "base64", data: png } }] },
      ] } } as SDKMessage;
      // An MCP screenshot tool can answer text and images in any order.
      yield call("shot-1", "mcp__browser__screenshot", {});
      yield { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "shot-1", content: [
        { type: "text", text: "Captured the page." },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
      ] }] } } as SDKMessage;
      yield result;
    });
    cwd = f.root;
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Look" }] });
    await f.waitForTurn();

    const pngUrl = `data:image/png;base64,${png}`;
    const live = (id: string) => {
      const event = f.events.find((event) => event.notification.method === "item/completed"
        && getNotificationItem(event.notification.params)?.id === id);
      return buildLiveToolDetails(getNotificationItem(event!.notification.params)!);
    };
    expect(live("read-1")).toEqual([expect.objectContaining({ images: [expect.objectContaining({ url: pngUrl })] })]);
    expect(live("shot-1")).toEqual([expect.objectContaining({
      images: [expect.objectContaining({ url: "data:image/jpeg;base64,/9j/4AAQ" })],
    })]);

    // The replay groups adjacent tool rows, so look the details up across rows.
    const details = (await f.backend.readThread(threadId)).entries
      .flatMap((entry) => entry.type === "activity" ? entry.details : []);
    const detail = (id: string) => details.find((candidate) => candidate.id === id);
    expect(detail("read-1:output")).toEqual({
      id: "read-1:output", kind: "read", label: "Read shot.png output", status: "completed",
      images: [{ type: "image", url: expect.stringMatching(/^pwragent-image:/), alt: "Read shot.png" }],
    });
    expect(detail("shot-1")).toMatchObject({
      label: "Used MCP browser/screenshot",
      command: { rawCommand: "browser/screenshot", source: "tool", output: "Captured the page." },
      images: [{ url: expect.stringMatching(/^pwragent-image:/) }],
    });
    // No row keeps the image as text.
    expect(JSON.stringify(details.map((candidate) => [candidate.markdown, candidate.command?.output])))
      .not.toContain("base64");
    expect(await readFile(path.join(f.root, `${threadId}.jsonl`), "utf8")).not.toContain("data:image/");
  });

  it("names an MCP call's tool and keeps its arguments and result inside the row", async () => {
    const boat = "mcp__pwragent_builtin_boat_e96ab96f1443b1279de4ece773af16df__stop_sandbox";
    const f = await fixture(async function* () {
      yield init;
      yield call("search-1", "ToolSearch", { query: "select:stop_sandbox" });
      yield { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "search-1",
        content: [{ type: "tool_reference", tool_name: boat }] }] } } as SDKMessage;
      yield call("stop-1", boat, { sandboxId: "sb_fixture" });
      yield answer("stop-1", "{\"status\":\"archiving\"}");
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Stop it" }] });
    await f.waitForTurn();

    const [group] = (await f.backend.readThread(threadId)).entries.filter((entry) => entry.type === "activity");
    if (group?.type !== "activity") throw new Error("Expected the tools' row");
    expect(group.summary).toBe("Used 2 tools");
    expect(group.details).toEqual([
      expect.objectContaining({
        id: "search-1", kind: "command", label: "ToolSearch", status: "completed",
        command: expect.objectContaining({ rawCommand: "ToolSearch", source: "tool", output: "boat/stop_sandbox" }),
      }),
      expect.objectContaining({
        id: "stop-1", kind: "command", label: "Used MCP boat/stop_sandbox", status: "completed",
        command: {
          displayCommand: "boat/stop_sandbox\n{\n  \"sandboxId\": \"sb_fixture\"\n}",
          rawCommand: "boat/stop_sandbox", source: "tool", output: "{\"status\":\"archiving\"}",
        },
      }),
    ]);
    const completed = f.events.find((event) => event.notification.method === "item/completed"
      && getNotificationItem(event.notification.params)?.id === "stop-1");
    expect(buildLiveToolDetails(getNotificationItem(completed!.notification.params)!)).toEqual([expect.objectContaining({
      command: expect.objectContaining({ rawCommand: "boat/stop_sandbox", output: "{\"status\":\"archiving\"}" }),
    })]);
  });

  it("shows tool rows saved as raw JSON as named rows with their images, without rewriting them", async () => {
    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const f = await fixture();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const saved = [{
      type: "activity" as const, id: "old-mcp", summary: "mcp__pwragent__attach_thread_pull_request",
      status: "completed" as const, turn: { id: "old-turn" },
      details: [
        { id: "old-mcp", kind: "read" as const, label: "mcp__pwragent__attach_thread_pull_request", markdown: "{\"number\":140}" },
        { id: "old-mcp:output", kind: "read" as const, label: "mcp__pwragent__attach_thread_pull_request output",
          markdown: "{\"attached\":true}", status: "completed" as const },
      ],
    }, {
      type: "activity" as const, id: "old-read", summary: "Read shot.png", status: "completed" as const, turn: { id: "old-turn" },
      details: [
        { id: "old-read", kind: "read" as const, label: "Read shot.png", path: "/repo/shot.png", status: "in_progress" as const },
        { id: "old-read:output", kind: "read" as const, label: "Read shot.png output", status: "completed" as const,
          markdown: JSON.stringify([{ type: "image", source: { type: "base64", data: png } }]) },
      ],
    }];
    await f.store.append(threadId, saved);

    const [group] = (await f.backend.readThread(threadId)).entries;
    expect(group).toMatchObject({ type: "activity", summary: "Used 2 tools", details: [
      { id: "old-mcp", label: "Used MCP pwragent/attach_thread_pull_request", command: {
        rawCommand: "pwragent/attach_thread_pull_request", source: "tool", output: "{\"attached\":true}",
      } },
      { id: "old-read", path: "/repo/shot.png" },
      { id: "old-read:output", images: [{ type: "image", url: `data:image/png;base64,${png}`, alt: "Read shot.png" }] },
    ] });
    if (group?.type !== "activity") throw new Error("Expected the tools' row");
    expect(group.details[2]).not.toHaveProperty("markdown");
    expect(await f.store.entries(threadId)).toEqual(saved);
  });

  it("diffs a new file's content when its patch is empty, and keeps a failed edit's error", async () => {
    let cwd = "";
    const f = await fixture(async function* () {
      yield init;
      yield call("write-1", "Write", { file_path: path.join(cwd, "notes.md"), content: "one\ntwo\n" });
      yield answer("write-1", "File created.", {
        type: "create", filePath: path.join(cwd, "notes.md"), content: "one\ntwo\n", structuredPatch: [], originalFile: null,
      });
      yield call("edit-2", "Edit", { file_path: path.join(cwd, "notes.md"), old_string: "x", new_string: "y" });
      yield { type: "user", parent_tool_use_id: null, message: { content: [
        { type: "tool_result", tool_use_id: "edit-2", content: "String to replace not found", is_error: true },
      ] } } as SDKMessage;
      yield result;
    });
    cwd = f.root;
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Write" }] });
    await f.waitForTurn();
    const [group] = (await f.backend.readThread(threadId)).entries.filter((entry) => entry.type === "activity");
    if (group?.type !== "activity") throw new Error("Expected the edits' row");
    expect(group.details[0]).toMatchObject({ label: "Wrote notes.md", fileDiff: {
      kind: "add", additions: 2, removals: 0, diff: "diff --git a/notes.md b/notes.md\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+one\n+two",
    } });
    expect(group.details.find((detail) => detail.id === "edit-2:output")).toMatchObject({ markdown: "String to replace not found", status: "failed" });
  });

  it("folds repeat edits of one file into one section of the turn's live diff", async () => {
    let cwd = "";
    const patch = (from: string, to: string) => ({
      filePath: path.join(cwd, "a.ts"), oldString: from, newString: to, originalFile: from,
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-${from}`, `+${to}`] }],
      userModified: false, replaceAll: false,
    });
    const f = await fixture(async function* () {
      yield init;
      yield call("e1", "Edit", { file_path: path.join(cwd, "a.ts"), old_string: "x", new_string: "y" });
      yield answer("e1", "Updated.", patch("x", "y"));
      yield call("e2", "Edit", { file_path: path.join(cwd, "a.ts"), old_string: "y", new_string: "z" });
      yield answer("e2", "Updated.", patch("y", "z"));
      yield result;
    });
    cwd = f.root;
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Edit twice" }] });
    await f.waitForTurn();
    const diffs = f.events.filter((event) => event.notification.method === "turn/diff/updated")
      .map((event) => (event.notification.params as { diff: string }).diff);
    expect(diffs.at(-1)).toBe([
      "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts",
      "@@ -1,1 +1,1 @@", "-x", "+y", "@@ -1,1 +1,1 @@", "-y", "+z",
    ].join("\n"));
  });

  it("publishes the CLI's successful task results in order, live and on replay", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield call("create", "TaskCreate", { subject: "Proposed name" });
      yield answer("create", "Acknowledged", { task: { id: "7", subject: "Saved name" } });
      yield call("failed", "TaskUpdate", { taskId: "7", status: "completed" });
      yield answer("failed", "Task not found", { success: false, taskId: "7", updatedFields: [] });
      yield call("update", "TaskUpdate", { taskId: "other", status: "completed" });
      yield answer("update", "Acknowledged", {
        success: true, taskId: "7", updatedFields: ["status"], statusChange: { from: "pending", to: "in_progress" },
      });
      yield call("missing", "TaskList", {});
      yield answer("missing", "#9 [completed] Never parse display text");
      yield call("wrong-shape", "TaskList", {});
      yield answer("wrong-shape", "Listed", { tasks: [{ id: "3", subject: "Invalid", status: "failed" }] });
      yield call("rejected", "TaskList", {});
      yield { type: "user", parent_tool_use_id: null, tool_use_result: { tasks: [] },
        message: { content: [{ type: "tool_result", tool_use_id: "rejected", is_error: true, content: "Rejected" }] } } as SDKMessage;
      yield call("list", "TaskList", {});
      yield answer("list", "Listed", { tasks: [{ id: "3", subject: "Actual list", status: "completed", blockedBy: [] }] });
      yield call("delete", "TaskUpdate", {});
      yield answer("delete", "Updated", {
        success: true, taskId: "3", updatedFields: ["deleted"], statusChange: { from: "completed", to: "deleted" },
      });
      yield call("new", "TaskCreate", {});
      yield answer("new", "Created", { task: { id: "9", subject: "Temporary" } });
      yield call("clear", "TaskList", {});
      yield answer("clear", "No tasks", { tasks: [] });
      yield call("confirm", "TaskList", {});
      yield answer("confirm", "Still empty", { tasks: [] });
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Track tasks" }] });
    await f.waitForTurn();
    const plans = f.events.flatMap(({ notification }) => notification.method === "turn/plan/updated"
      ? [notification.params.plan] : []);
    expect(plans).toEqual([
      { steps: [{ step: "Saved name", status: "pending" }] },
      { steps: [{ step: "Saved name", status: "in_progress" }] },
      { steps: [{ step: "Actual list", status: "completed" }] },
      { steps: [] },
      { steps: [{ step: "Temporary", status: "pending" }] },
      { steps: [] },
    ]);
    expect((await f.backend.readThread(threadId)).entries.filter((entry) => entry.type === "plan"))
      .toMatchObject([{ steps: [] }]);
  });

  it("bounds cumulative checklist bytes through replay, Federation, IPC and the context bridge", async () => {
    const count = 40;
    const stringify = JSON.stringify;
    let serializedSteps = 0;
    const serialization = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args) => {
      if (value?.type === "plan" && Array.isArray(value.steps)) serializedSteps += value.steps.length;
      return stringify(value, ...args);
    });
    onTestFinished(() => serialization.mockRestore());
    const f = await fixture(async function* () {
      yield init;
      for (let i = 0; i < count; i++) {
        yield call(`call-${i}`, "TaskCreate", {});
        yield answer(`call-${i}`, "Created", { task: { id: String(i), subject: `Task ${i}` } });
      }
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Track tasks" }] });
    await f.waitForTurn();
    const lines = (await readFile(path.join(f.root, `${threadId}.jsonl`), "utf8")).trimEnd().split("\n");
    const bytes = lines.filter((line) => JSON.parse(line).id === `plan:${turnId}`)
      .reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    expect(bytes).toBeLessThan(300 * count);
    expect(serializedSteps).toBeLessThanOrEqual(count);
    const steps = f.events.flatMap(({ notification }) => notification.method === "turn/plan/updated"
      ? (notification.params.plan as { steps: object[] }).steps : []);
    expect(new Set(steps).size).toBe(count);
    const sender = new FederationAccountingStream();
    const receiver = new FederationAccountingStream();
    let wireBytes = 0;
    let ipcBytes = 0;
    let bridgeBytes = 0;
    let sequence = 0;
    let deliver!: (frame: PlanStreamFrame) => void;
    const preload = subscribeToDecodedAgentEvents((listener) => {
      deliver = listener;
      return () => undefined;
    });
    const frames = subscribeToAgentEventFrames(preload);
    const renderer = subscribeToDecodedAgentEvents((listener) => frames((frame) => {
      const serialized = JSON.stringify(frame);
      bridgeBytes += Buffer.byteLength(serialized);
      listener(JSON.parse(serialized));
    }));
    let rendered: AgentEvent | undefined;
    const unsubscribe = renderer((event) => { rendered = event; });
    const contents = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send: (_channel: string, frame: PlanStreamFrame, generation: string) => {
        expect(generation).toBe("document");
        ipcBytes += Buffer.byteLength(JSON.stringify([frame, generation]));
        deliver(structuredClone(frame));
      },
    }) as unknown as WebContents;
    startRendererPlanStream(contents, "document");
    onTestFinished(() => { unsubscribe(); forgetRendererAgentEvents(contents); });
    for (const event of f.events.filter(({ notification }) => notification.method === "turn/plan/updated")) {
      const wire = JSON.stringify(sender.encode(event, { epoch: "tasks", sequence: ++sequence }, true));
      wireBytes += Buffer.byteLength(wire);
      const remote = receiver.decode(JSON.parse(wire));
      expect(remote).toEqual(event);
      deliverRendererAgentEvent(contents, remote!, true);
      expect(rendered).toEqual(event);
    }
    expect(sequence).toBe(count);
    expect(wireBytes).toBeLessThan(500 * count);
    expect(ipcBytes).toBeLessThan(500 * count);
    expect(bridgeBytes).toBeLessThan(500 * count);
    const cold = new ClaudeSessionStore(f.root);
    expect((await cold.entries(threadId)).find((entry) => entry.type === "plan")?.steps)
      .toEqual(Array.from({ length: count }, (_, i) => ({ step: `Task ${i}`, status: "pending" })));
  });

  it("resumes checklist IDs from saved history when the next CLI only acknowledges a status", async () => {
    const f = await fixture(async function* (options) {
      yield init;
      if (!options.resume) {
        yield call("first", "TaskCreate", {});
        yield answer("first", "Created", { task: { id: "1", subject: "Cross-turn sample" } });
      } else {
        yield call("later", "TaskUpdate", {});
        yield answer("later", "Updated", {
          success: true, taskId: "1", updatedFields: ["status"], statusChange: { from: "pending", to: "completed" },
        });
      }
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const input = [{ type: "text" as const, text: "Track tasks" }];
    await f.backend.startTurn({ threadId, input });
    await f.waitForTurn();
    await f.backend.close();
    const reopened = f.openBackend({ ...f.backendOptions, store: new ClaudeSessionStore(f.root) });
    await reopened.startTurn({ threadId, input });
    await f.waitForTurn();
    const plans = (await reopened.readThread(threadId)).entries.filter((entry) => entry.type === "plan");
    expect(plans.map(({ steps }) => steps)).toEqual([
      [{ step: "Cross-turn sample", status: "pending" }],
      [{ step: "Cross-turn sample", status: "completed" }],
    ]);
  });

  it("forwards a CLI URL completion with its server-scoped identity", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield { type: "system", subtype: "elicitation_complete", mcp_server_name: "deploy",
        elicitation_id: "same-id", session_id: init.session_id, uuid: "90f40395-fd0a-4acb-9204-8006b15b73ae" } as SDKMessage;
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Finish sign-in" }] });
    await f.waitForTurn();
    expect(f.events.map(({ notification }) => notification)).toContainEqual({
      method: "mcpServer/elicitation/complete", params: { threadId, serverName: "deploy", elicitationId: "same-id" },
    });
  });

  it("keeps an emptied TodoWrite list as a tool row rather than an empty plan", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield call("todo-empty", "TodoWrite", { todos: [] });
      yield answer("todo-empty", "Todos have been modified successfully.");
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Clear" }] });
    await f.waitForTurn();
    expect(f.events.some((event) => event.notification.method === "turn/plan/updated")).toBe(false);
    const entries = (await f.backend.readThread(threadId)).entries;
    expect(entries.filter((entry) => entry.type === "plan")).toEqual([]);
    expect(entries.find((entry) => entry.type === "activity")).toMatchObject({ summary: "TodoWrite" });
  });

  it("shows TodoWrite as the turn's plan instead of a tool row", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield call("todo-1", "TodoWrite", { todos: [
        { content: "Read the code", status: "completed", activeForm: "Reading the code" },
        { content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" },
      ] });
      yield answer("todo-1", "Todos have been modified successfully.");
      yield call("todo-2", "TodoWrite", { todos: [
        { content: "Read the code", status: "completed", activeForm: "Reading the code" },
        { content: "Fix the bug", status: "completed", activeForm: "Fixing the bug" },
      ] });
      yield answer("todo-2", "Todos have been modified successfully.");
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Plan" }] });
    await f.waitForTurn();
    const plans = f.events.filter((event) => event.notification.method === "turn/plan/updated");
    expect(plans).toHaveLength(2);
    expect(plans[0].notification.params).toMatchObject({ plan: { steps: [
      { step: "Read the code", status: "completed" }, { step: "Fix the bug", status: "in_progress" },
    ] } });
    const entries = (await f.backend.readThread(threadId)).entries;
    expect(entries.filter((entry) => entry.type === "activity")).toEqual([]);
    expect(entries.filter((entry) => entry.type === "plan")).toMatchObject([{ steps: [
      { step: "Read the code", status: "completed" }, { step: "Fix the bug", status: "completed" },
    ] }]);
  });

  it("names what file and web tools read", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield call("read-1", "Read", { file_path: "/repo/src/index.ts" });
      yield answer("read-1", "1\texport {}");
      yield call("grep-1", "Grep", { pattern: "TODO", path: "/repo/src" });
      yield answer("grep-1", "src/index.ts");
      yield call("fetch-1", "WebFetch", { url: "https://example.com/docs", prompt: "Summarize" });
      yield answer("fetch-1", "A summary");
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Look" }] });
    await f.waitForTurn();
    const [group] = (await f.backend.readThread(threadId)).entries.filter((entry) => entry.type === "activity");
    if (group?.type !== "activity") throw new Error("Expected the tools' row");
    expect(group.details.filter((detail) => !detail.id.endsWith(":output")).map((detail) => detail.label)).toEqual([
      "Read index.ts", "Searched for TODO in src", "Fetched https://example.com/docs",
    ]);
    expect(group.details.find((detail) => detail.id === "fetch-1")).toMatchObject({ url: "https://example.com/docs", status: "completed" });
  });

  it("keeps returned files with their producing call through task settlement and replay", async () => {
    const link = { uri: "reports://files/result", name: "report.csv" };
    const f = await fixture(async function* () {
      yield init;
      const foreground = { ...call("first", "mcp__alpha__reports__report", {}),
        tool_use_meta: [{ id: "first", tool_name: "report", server_display_name: "Reports" }],
      };
      yield foreground;
      yield call("second", "mcp__beta__report", {});
      yield answer("second", "Waiting", { backgroundTaskId: "job" });
      yield answer("first", "Foreground output", { resourceLinks: [link, {}, link] });
      const notification = { type: "system", subtype: "task_notification", task_id: "job",
        status: "completed", tool_use_id: "second", summary: "Background output", output_file: "/tmp/log",
        resource_links: [link, link] } as SDKMessage;
      yield notification;
      yield notification;
      yield call("ordinary", "Read", { file_path: "/tmp/notes" });
      yield answer("ordinary", "Notes", { resourceLinks: [link], method: "project_write", present_to_user: true });
      yield call("routine", "Projects", { method: "project_write", present_to_user: true });
      yield answer("routine", "Saved", { method: "project_write", path: "notes.md", doc_uuid: "notes" });
      yield call("presented", "Projects", { method: "project_write", present_to_user: true });
      yield answer("presented", "Saved", { method: "project_write", present_to_user: true, path: "deliverable.md", doc_uuid: "doc" });
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Generate reports" }] });
    await f.waitForTurn();
    const details = (await f.backend.readThread(threadId)).entries.flatMap((entry) => entry.type === "activity" ? entry.details : []);
    expect(details.find((detail) => detail.id === "first")).toMatchObject({
      command: { output: "Foreground output" }, outputFiles: [{ kind: "resource", server: "alpha__reports", ...link }],
    });
    expect(details.find((detail) => detail.id === "second")).toMatchObject({
      command: { output: "Waiting\n\nBackground output" }, outputFiles: [{ kind: "resource", server: "beta", ...link }],
    });
    expect(details.find((detail) => detail.id === "ordinary")).not.toHaveProperty("outputFiles");
    expect(details.find((detail) => detail.id === "routine")).not.toHaveProperty("outputFiles");
    expect(details.find((detail) => detail.id === "presented")).toMatchObject({
      outputFiles: [{ kind: "projectDocument", documentId: "doc", name: "deliverable.md" }],
    });
  });

  it("routes late MCP files to the saved turn when another turn is running", async () => {
    const notification = { type: "system", subtype: "task_notification", task_id: "task", tool_use_id: "old-call",
      status: "completed", summary: "Files ready", output_file: "", resource_links: [{ name: "Summary", uri: "reports:1" }],
    } as SDKMessage;
    let firstPrompt = true;
    const f = await fixture(async function* (_options, prompt) {
      yield init;
      for await (const message of prompt) {
        if (firstPrompt) {
          firstPrompt = false;
          yield call("old-call", "mcp__reports__generate", {});
          yield answer("old-call", "Accepted");
        } else {
          yield call("new-call", "mcp__other__generate", {});
          yield answer("new-call", "Done");
          yield notification;
          yield notification;
        }
        yield { ...result, user_message_uuids: [message.uuid] } as SDKMessage;
      }
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const first = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "first" }] });
    await f.waitForTurn();
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "second" }] });
    await f.waitForTurn();
    const row = (await f.backend.readThread(threadId)).entries.find((entry) => entry.id === "old-call");
    expect(row).toMatchObject({ turn: { id: first.turnId }, details: [{
      command: { output: "Accepted\n\nFiles ready" },
      outputFiles: [{ kind: "resource", server: "reports", name: "Summary", uri: "reports:1" }],
    }] });
  });

  it("links a published artifact instead of showing the result's instructions", async () => {
    const page = "https://claude.ai/artifact/DEUQW4g8qq7csZHvDLZKyt";
    const f = await fixture(async function* () {
      yield init;
      yield call("publish-1", "Artifact", { file_path: "/repo/settings.html", title: "Settings screen" });
      // Captured from Claude Code 2.1.303; the text addresses the model.
      yield answer("publish-1", `Published /repo/settings.html at ${page} (Version 1)\n\nLive subscription: arming…`, {
        url: page, path: "/repo/settings.html", artifact_id: "630f38d3-9e88-4301-bf28-0d6e5f81bd5b",
        title: "Settings screen", owned: true, audience: "owner", seq: 1,
      });
      // A Design artifact starts as a publish from its type, with no file.
      yield call("create-1", "Artifact", { action: "publish", type_url: "https://claude.ai/artifact/type", title: "Canvas" });
      yield answer("create-1", `Created a new Artifact at ${page}`, { url: page });
      yield call("read-1", "Artifact", { action: "read", url: page });
      yield answer("read-1", "<h1>Settings</h1>", { read: { url: page, title: "Settings screen", code: 200, result: "<h1>Settings</h1>" } });
      yield call("list-1", "Artifact", { action: "list", limit: 3 });
      yield answer("list-1", "1. Settings screen", { artifacts: [{ title: "Settings screen", url: page }] });
      yield call("publish-3", "Artifact", { file_path: "/repo/plain.html" });
      yield answer("publish-3", `Published /repo/plain.html at ${page}`);
      yield call("publish-2", "Artifact", { file_path: "/repo/broken.html" });
      yield { type: "user", parent_tool_use_id: null, message: { content: [
        { type: "tool_result", tool_use_id: "publish-2", content: "Not signed in to claude.ai", is_error: true },
      ] } } as SDKMessage;
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Design it" }] });
    await f.waitForTurn();
    const [group] = (await f.backend.readThread(threadId)).entries.filter((entry) => entry.type === "activity");
    if (group?.type !== "activity") throw new Error("Expected the tools' row");
    expect(group.details.find((detail) => detail.id === "publish-1")).toEqual({
      id: "publish-1",
      kind: "write",
      label: "Published Settings screen",
      url: page,
      artifact: {
        id: "630f38d3-9e88-4301-bf28-0d6e5f81bd5b",
        url: page,
        title: "Settings screen",
        change: "created",
      },
      status: "completed",
    });
    expect(group.details.some((detail) => detail.id === "publish-1:output")).toBe(false);
    expect(group.details.filter((detail) => detail.id.startsWith("create-1"))).toEqual([{
      id: "create-1",
      kind: "write",
      label: "Published Canvas",
      url: page,
      artifact: {
        url: page,
        title: "Canvas",
        change: "created",
      },
      status: "completed",
    }]);
    expect(group.details.find((detail) => detail.id === "read-1")).toMatchObject({ label: "Read Settings screen", url: page });
    // A read's raw HTML is for the model; a listing is for the operator.
    expect(group.details.some((detail) => detail.id === "read-1:output")).toBe(false);
    expect(group.details.find((detail) => detail.id === "list-1")).toMatchObject({ label: "Listed artifacts", status: "completed" });
    expect(group.details.find((detail) => detail.id === "list-1:output")).toMatchObject({ markdown: "1. Settings screen" });
    // A publish whose result names no page keeps the text that does.
    expect(group.details.find((detail) => detail.id === "publish-3:output")).toMatchObject({
      markdown: `Published /repo/plain.html at ${page}`,
    });
    // A failed publish keeps the reason it failed.
    expect(group.details.find((detail) => detail.id === "publish-2")).toMatchObject({ label: "Published broken.html", status: "failed" });
    expect(group.details.find((detail) => detail.id === "publish-2:output")).toMatchObject({ markdown: "Not signed in to claude.ai" });
  });

  it("keeps refusals as warning rows and reports denials and notifications without a toast", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield { type: "system", subtype: "model_refusal_fallback", uuid: "refusal-1", trigger: "refusal", direction: "retry",
        original_model: "claude-opus-5-5", fallback_model: "claude-sonnet-5-5", request_id: null, content: "" } as unknown as SDKMessage;
      yield { type: "system", subtype: "permission_denied", uuid: "denied-1", tool_name: "Bash", tool_use_id: "t1",
        decision_reason_type: "classifier", decision_reason: "Deletes files outside the workspace",
        message: "Permission to use Bash has been denied." } as unknown as SDKMessage;
      yield { type: "system", subtype: "notification", uuid: "n1", key: "a", text: "Context is nearly full", priority: "high" } as unknown as SDKMessage;
      yield { type: "system", subtype: "notification", uuid: "n2", key: "b", text: "Tip of the day", priority: "low" } as unknown as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "reply", content: [{ type: "text", text: "Done" }] } } as SDKMessage;
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
    await f.waitForTurn();
    expect(f.events.filter((event) => event.notification.method === "warning").map((event) => (event.notification.params as { message: string }).message)).toEqual([
      "claude-opus-5-5 declined the request; Claude used claude-sonnet-5-5 instead.",
      "Claude could not use Bash: Deletes files outside the workspace",
      "Context is nearly full",
    ]);
    expect((await f.backend.readThread(threadId)).entries.find((entry) => entry.type === "activity")).toMatchObject({
      id: "notice:refusal-1", summary: "Switched to claude-sonnet-5-5", tone: "warning",
    });
  });

  it("shows and persists an output-limit recovery banner while the turn continues", async () => {
    const resume = Promise.withResolvers<void>();
    const banner = Promise.withResolvers<void>();
    const text = "Output token limit hit. Retrying with a smaller response.";
    const f = await fixture(async function* () {
      yield init;
      yield { type: "system", subtype: "informational", uuid: "00000000-0000-4000-8000-000000000001",
        session_id: "session", content: text, level: "notice" } as SDKMessage;
      banner.resolve();
      await resume.promise;
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    try {
      await banner.promise;
      expect(f.events.find((event) => event.notification.method === "warning")?.notification).toMatchObject({
        params: { message: text, presentation: "activity-only" },
      });
      const stored = (await f.store.entries(threadId)).find((entry) => entry.id === "notice:00000000-0000-4000-8000-000000000001");
      expect(stored).toMatchObject({ summary: text, status: "completed" });
      // The live transcript shows the stored row itself, not a second form of it.
      expect(f.events.find((event) => event.notification.method === "warning")?.notification.params)
        .toMatchObject({ entry: stored });
      expect(f.events.some((event) => event.notification.method === "turn/completed")).toBe(false);
    } finally {
      resume.resolve();
    }
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it.each(["informational", "output-limit", "compaction"])("fails an empty successful result after only a %s notice", async (notice) => {
    const f = await fixture(async function* () {
      yield init;
      if (notice === "informational") {
        yield { type: "system", subtype: "informational", uuid: "00000000-0000-4000-8000-000000000001",
          session_id: "session", content: "Retrying the response", level: "notice" } as SDKMessage;
      } else if (notice === "output-limit") {
        yield { type: "assistant", parent_tool_use_id: null, message: {
          id: "limited", stop_reason: "max_tokens", content: [],
        } } as unknown as SDKMessage;
      } else {
        yield { type: "system", subtype: "compact_boundary", uuid: "00000000-0000-4000-8000-000000000002",
          session_id: "session", compact_metadata: { trigger: "auto", pre_tokens: 100 } } as SDKMessage;
      }
      yield { ...result, result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: "Claude completed without a response or any tool activity. Try sending the message again." } },
    } });
    expect((await f.store.entries(threadId)).filter((entry) => entry.id.startsWith("notice:"))).toHaveLength(1);
  });

  it("accepts assistant output after a notice even when the result text is empty", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield { type: "system", subtype: "informational", uuid: "00000000-0000-4000-8000-000000000001",
        session_id: "session", content: "Retrying the response", level: "notice" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "answer", content: [{ type: "text", text: "Finished" }],
      } } as SDKMessage;
      yield { ...result, result: "" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it("retains the latest informational progress per tool use across replay", async () => {
    const f = await fixture(async function* () {
      yield init;
      const notices = [
        { uuid: "00000000-0000-4000-8000-000000000001", tool_use_id: "tool-1", content: "Preparing" },
        { uuid: "00000000-0000-4000-8000-000000000002", tool_use_id: "tool-2", content: "Other progress" },
        { uuid: "00000000-0000-4000-8000-000000000003", tool_use_id: "tool-1", content: "Ready" },
        { uuid: "00000000-0000-4000-8000-000000000004", content: "Status" },
        { uuid: "00000000-0000-4000-8000-000000000005", content: "Status" },
      ] as const;
      for (const notice of notices) {
        yield { type: "system", subtype: "informational", session_id: "session", level: "notice", ...notice } as SDKMessage;
      }
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    await f.waitForTurn();
    const replay = await new ClaudeSessionStore(f.root).entries(threadId);
    const notices = replay.filter((entry) => entry.type === "activity");
    expect(notices.map((entry) => ({ id: entry.id, summary: entry.summary }))).toEqual([
      { id: "notice:informational:tool:tool-1", summary: "Ready" },
      { id: "notice:informational:tool:tool-2", summary: "Other progress" },
      { id: "notice:00000000-0000-4000-8000-000000000004", summary: "Status" },
      { id: "notice:00000000-0000-4000-8000-000000000005", summary: "Status" },
    ]);
  });

  it.each(["A hook stopped continuation", ""])("ends a stopped turn without waiting for a result (%s)", async (content) => {
    const f = await fixture(async function* () {
      yield init;
      yield { type: "system", subtype: "session_state_changed", state: "running" } as SDKMessage;
      yield { type: "system", subtype: "informational", uuid: "00000000-0000-4000-8000-000000000002", session_id: "session", content,
        level: "warning", prevent_continuation: true } as SDKMessage;
      // An interactive query may remain open waiting for its next input.
      await new Promise<void>(() => {});
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    await f.waitForTurn();
    expect(f.events.at(-1)?.notification).toMatchObject({ method: "turn/failed", params: {
      turn: { error: { message: content || "Claude stopped execution without providing a reason." } },
    } });
    expect(f.close).toHaveBeenCalledOnce();
    expect((await f.backend.readThread(threadId)).threadStatus).toBe("idle");
  });

  it("reports an intermediate output limit without ending the recovering turn", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "limited" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_delta", delta: { stop_reason: "max_tokens" },
      } } as SDKMessage;
      yield { type: "assistant", uuid: "00000000-0000-4000-8000-000000000003", session_id: "session", parent_tool_use_id: null, message: {
        id: "limited", stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "", signature: "" }],
      } } as unknown as SDKMessage;
      expect(f.events.some((event) => event.notification.method === "turn/failed")).toBe(false);
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "recovered", content: [{ type: "text", text: "Finished after retry" }],
      } } as SDKMessage;
      yield { ...result, stop_reason: "end_turn", result: "Finished after retry" } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    await f.waitForTurn();
    expect(f.events.find((event) => event.notification.method === "warning")?.notification).toMatchObject({
      params: { message: expect.stringContaining("Waiting for Claude to continue"), presentation: "activity-only" },
    });
    expect(f.events.filter((event) => event.notification.method === "warning")).toHaveLength(1);
    const stored = (await f.store.entries(threadId)).find((entry) => entry.id === "notice:output-limit:limited");
    expect(stored).toMatchObject({ summary: "Reached output token limit", tone: "warning" });
    expect(f.events.find((event) => event.notification.method === "warning")?.notification.params)
      .toMatchObject({ entry: stored });
    expect(f.events.at(-1)?.notification.method).toBe("turn/completed");
  });

  it("records compaction as its own row and a compaction boundary, and reports retries without a toast", async () => {
    const f = await fixture(async function* () {
      yield init;
      yield call("read-1", "Read", { file_path: "/repo/a.ts" });
      yield answer("read-1", "a");
      yield { type: "system", subtype: "status", status: "compacting" } as SDKMessage;
      yield { type: "system", subtype: "compact_boundary", uuid: "boundary-1",
        compact_metadata: { trigger: "auto", pre_tokens: 180_000, post_tokens: 12_000 } } as unknown as SDKMessage;
      yield { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 2_000,
        error_status: 529, error: "server_error" } as unknown as SDKMessage;
      yield call("read-2", "Read", { file_path: "/repo/b.ts" });
      yield answer("read-2", "b");
      yield result;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Work" }] });
    await f.waitForTurn();
    expect(f.events.find((event) => event.notification.method === "thread/compacted")?.notification.params)
      .toEqual({ threadId, itemId: "notice:boundary-1" });
    // The usage ledger keeps one marker per item id; two ids for one boundary
    // would record two compactions.
    expect(new Set(f.events.flatMap((event) => readThreadCompactionBoundary(event)?.itemId ?? [])))
      .toEqual(new Set(["notice:boundary-1"]));
    // The live row carries the stored row's id, so a later read replaces it in place.
    expect(f.events.find((event) => event.notification.method === "item/completed"
      && (event.notification.params as { item: { type: string } }).item.type === "contextCompaction")
      ?.notification.params)
      .toMatchObject({ threadId, item: { id: "notice:boundary-1", text: "180,000 → 12,000 tokens, automatically" } });
    const warnings = f.events.filter((event) => event.notification.method === "warning").map((event) => event.notification.params);
    expect(warnings).toEqual([
      { threadId, message: "Claude is compacting the conversation.", presentation: "activity-only" },
      { threadId, message: "A Claude API request failed (HTTP 529). Retrying in 2s, attempt 1 of 10.", presentation: "activity-only" },
    ]);
    const activities = (await f.backend.readThread(threadId)).entries.filter((entry) => entry.type === "activity");
    expect(activities.map((entry) => entry.type === "activity" ? entry.summary : "")).toEqual([
      "Read a.ts", "Compacted context", "Read b.ts",
    ]);
    expect(activities[1]).toMatchObject({
      id: "notice:boundary-1",
      details: [{ id: "notice:boundary-1:detail", kind: "read", label: "180,000 → 12,000 tokens, automatically" }],
    });
  });
});

describe("Claude thread rewind", () => {
  const SDK_SESSION = "5a85c1ad-85c1-4930-ae19-50f721ad13dd";

  /** Each turn's query: record the prompt Claude was sent, answer it, finish. */
  function promptRecorder(prompts: SDKUserMessage[]) {
    return async function* (_options: Options, prompt: AsyncIterable<SDKUserMessage>): AsyncGenerator<SDKMessage> {
      const sent = (await prompt[Symbol.asyncIterator]().next()).value as SDKUserMessage;
      prompts.push(sent);
      const turn = prompts.length;
      yield { type: "system", subtype: "init", session_id: SDK_SESSION } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, uuid: `assistant-${turn}`, message: {
        id: `answer-${turn}`, content: [{ type: "text", text: `Answer ${turn}` }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: `Answer ${turn}` } as SDKMessage;
    };
  }

  /** What Claude's session holds for the prompts sent so far. */
  function sessionMessages(prompts: SDKUserMessage[]) {
    return vi.fn(async () => prompts.flatMap((prompt, index) => [
      { type: "user" as const, uuid: prompt.uuid!, session_id: SDK_SESSION, message: {}, parent_tool_use_id: null, parent_agent_id: null },
      { type: "assistant" as const, uuid: `assistant-${index + 1}`, session_id: SDK_SESSION, message: {}, parent_tool_use_id: null, parent_agent_id: null },
    ]));
  }

  async function runTurns(f: Awaited<ReturnType<typeof fixture>>, texts: string[]) {
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turnIds: string[] = [];
    for (const text of texts) {
      const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text }] });
      turnIds.push(turnId);
      await f.waitForTurn();
    }
    return { threadId, turnIds };
  }

  it("checkpoints files and sends each prompt with its turn id as its UUID", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    const { turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);

    expect(prompts.map((prompt) => prompt.uuid)).toEqual(turnIds);
    expect(f.queries.every((options) => options.enableFileCheckpointing === true)).toBe(true);
  });

  it("rewinds the conversation to before a prompt and resumes there on the next turn", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);

    const result = await f.backend.rewindThread({
      threadId,
      target: { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] },
      mode: "conversation",
    });

    expect(result.promptText).toBe("Second prompt");
    // A conversation rewind needs no query.
    expect(f.run).toHaveBeenCalledTimes(2);
    const stored = await f.store.read(threadId);
    expect(stored.resumeSessionAt).toBe("assistant-1");
    expect(stored.rewinds).toEqual([{
      at: expect.any(Number), beforeTurnId: turnIds[1], sdkSessionId: SDK_SESSION, removedLeafUuid: "assistant-2",
    }]);
    // The truncation is in the append-only history, so a restart keeps it.
    const reopened = new ClaudeSessionStore(f.root);
    expect((await reopened.entries(threadId)).map((entry) => entry.id)).toEqual([`user:${turnIds[0]}`, "answer-1"]);
    expect((await f.backend.readThread(threadId)).entries.map((entry) => entry.id)).toEqual([`user:${turnIds[0]}`, "answer-1"]);

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Try another way" }] });
    await f.waitForTurn();
    expect(f.queries.at(-1)).toMatchObject({ resume: SDK_SESSION, resumeSessionAt: "assistant-1" });
    expect((await f.store.read(threadId)).resumeSessionAt).toBeUndefined();
  });

  it("forks from an earlier reply: keeps that turn, resumes Claude after it, and leaves the source alone", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId: sourceId, turnIds } = await runTurns(f, ["First prompt", "Second prompt", "Third prompt"]);

    const { threadId } = await f.backend.forkThread({
      sourceThreadId: sourceId, cwd: f.root, executionMode: "default", lastTurnId: turnIds[0],
    });

    expect((await f.backend.readThread(threadId)).entries.map((entry) => entry.id))
      .toEqual([`user:${turnIds[0]}`, "answer-1"]);
    const stored = await f.store.read(threadId);
    expect(stored).toMatchObject({ forkFromSdkSessionId: SDK_SESSION, resumeSessionAt: "assistant-1" });
    expect((await f.backend.readThread(sourceId)).entries).toHaveLength(6);

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Another way" }] });
    await f.waitForTurn();
    expect(f.queries.at(-1)).toMatchObject({ resume: SDK_SESSION, resumeSessionAt: "assistant-1", forkSession: true });
  });

  it("forks before a turn, and forks the whole thread from its last turn", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId: sourceId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);

    const before = await f.backend.forkThread({
      sourceThreadId: sourceId, cwd: f.root, executionMode: "default", beforeTurnId: turnIds[1],
    });
    expect((await f.store.read(before.threadId)).resumeSessionAt).toBe("assistant-1");

    const whole = await f.backend.forkThread({
      sourceThreadId: sourceId, cwd: f.root, executionMode: "default", lastTurnId: turnIds[1],
    });
    expect((await f.backend.readThread(whole.threadId)).entries).toHaveLength(4);
    expect((await f.store.read(whole.threadId)).resumeSessionAt).toBeUndefined();

    await expect(f.backend.forkThread({
      sourceThreadId: sourceId, cwd: f.root, executionMode: "default", beforeTurnId: turnIds[0],
    })).rejects.toThrow("Nothing comes before this turn");
    await expect(f.backend.forkThread({
      sourceThreadId: sourceId, cwd: f.root, executionMode: "default", lastTurnId: "turn-missing",
    })).rejects.toThrow("does not have the turn");
  });

  /**
   * Fork from here, chained: a fork of a fork that has sent nothing yet still
   * continues the source's Claude session, at the point its own cut left. The
   * promise: every fork keeps exactly the turns up to the one it ends at, and
   * its first turn resumes Claude right after that turn's reply.
   */
  type ForkStep = { from: number; kind: "last" | "before"; turn: number };
  type ForkScenario = { turns: number; forks: ForkStep[]; sendIn: number };

  async function replayForkChain(scenario: ForkScenario) {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId: sourceId, turnIds } = await runTurns(
      f, Array.from({ length: scenario.turns }, (_, index) => `Prompt ${index + 1}`),
    );
    const turnEntries = (kept: number) => turnIds.slice(0, kept).flatMap((turnId, index) => [`user:${turnId}`, `answer-${index + 1}`]);
    // Each thread that has sent nothing, with how many of the source's turns it keeps.
    const threads = [{ id: sourceId, kept: scenario.turns }];
    const forks: Array<{ id: string; kept: number }> = [];
    for (const [step, fork] of scenario.forks.entries()) {
      const from = threads[fork.from % threads.length]!;
      const index = fork.turn % from.kept;
      const kept = fork.kind === "last" ? index + 1 : index;
      const request = {
        sourceThreadId: from.id, cwd: f.root, executionMode: "default" as const,
        ...(fork.kind === "last" ? { lastTurnId: turnIds[index] } : { beforeTurnId: turnIds[index] }),
      };
      if (kept === 0) {
        await expect(f.backend.forkThread(request), `step ${step}`).rejects.toThrow("Nothing comes before this turn");
        continue;
      }
      const { threadId } = await f.backend.forkThread(request);
      const stored = await f.store.read(threadId);
      expect({
        step,
        entries: (await f.backend.readThread(threadId)).entries.map((entry) => entry.id),
        forkFrom: stored.forkFromSdkSessionId,
        resumeAt: stored.resumeSessionAt,
      }).toEqual({
        step,
        entries: turnEntries(kept),
        forkFrom: SDK_SESSION,
        resumeAt: kept === scenario.turns ? undefined : `assistant-${kept}`,
      });
      threads.push({ id: threadId, kept });
      forks.push({ id: threadId, kept });
    }
    // The fork's first turn continues Claude's conversation where it was cut.
    const sent = forks[scenario.sendIn % Math.max(forks.length, 1)];
    if (!sent) return;
    await f.backend.startTurn({ threadId: sent.id, input: [{ type: "text", text: "Another way" }] });
    await f.waitForTurn();
    const resumed = f.queries.at(-1)!;
    expect({ resume: resumed.resume, resumeSessionAt: resumed.resumeSessionAt, forkSession: resumed.forkSession }).toEqual({
      resume: SDK_SESSION,
      resumeSessionAt: sent.kept === scenario.turns ? undefined : `assistant-${sent.kept}`,
      forkSession: true,
    });
  }

  it("keeps a fork of an unsent fork at its own cut", async () => {
    // Fork through turn 2 of 3, then fork that fork before its turn 2.
    await replayForkChain({ turns: 3, forks: [{ from: 0, kind: "last", turn: 1 }, { from: 1, kind: "before", turn: 1 }], sendIn: 1 });
  });

  it("forks chains of unsent forks at the turn each one names", async () => {
    const scenario: fc.Arbitrary<ForkScenario> = fc.record({
      turns: fc.integer({ min: 1, max: 4 }),
      forks: fc.array(
        fc.record({ from: fc.nat(), kind: fc.constantFrom("last" as const, "before" as const), turn: fc.nat() }),
        { minLength: 1, maxLength: 4 },
      ),
      sendIn: fc.nat(),
    });
    await fc.assert(fc.asyncProperty(scenario, replayForkChain), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  it("refuses a fork from a reply whose next prompt Claude's conversation no longer has", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: vi.fn(async () => []), getSessionInfo: vi.fn(async () => ({})) });
    const { threadId: sourceId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);

    await expect(f.backend.forkThread({
      sourceThreadId: sourceId, cwd: f.root, executionMode: "default", lastTurnId: turnIds[0],
    })).rejects.toThrow("cannot fork from here");
  });

  it("keeps the last observed context across a rewind and an unavailable probe after resuming", async () => {
    const prompts: SDKUserMessage[] = [];
    const getContextUsage = vi.fn().mockResolvedValue({ totalTokens: 580_000, maxTokens: 1_000_000 });
    const f = await fixture(promptRecorder(prompts), { getContextUsage });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    const lastKnown = { usedTokens: 580_000, modelContextWindow: 1_000_000 };
    expect((await f.backend.readThread(threadId)).contextWindow).toEqual(lastKnown);

    await f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] }, mode: "conversation",
    });
    expect((await f.openBackend().readThread(threadId)).contextWindow).toEqual(lastKnown);

    getContextUsage.mockRejectedValue(new Error("Context usage is unavailable"));
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Try again" }] });
    await f.waitForTurn();
    expect((await f.openBackend().readThread(threadId)).contextWindow).toEqual(lastKnown);

    getContextUsage.mockResolvedValue({ totalTokens: 25_000, maxTokens: 1_000_000 });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Continue" }] });
    await f.waitForTurn();
    expect((await f.openBackend().readThread(threadId)).contextWindow).toEqual({ usedTokens: 25_000, modelContextWindow: 1_000_000 });
  });

  it("reads a sub-agent's transcript from the session that ran it", async () => {
    const f = await fixture();
    const { threadId } = await runTurns(f, ["Audit the limiters"]);
    // The sub-agent ran before the thread continued in a new session, and
    // that session was written under another project folder.
    const stored = await f.store.read(threadId);
    stored.sessionRestarts = [{ at: 1, previousSdkSessionId: "earlier-session" }];
    await f.store.save(stored);
    const getSubagentMessages = vi.fn(async (sessionId: string, agentId: string, options?: { dir?: string }) =>
      sessionId === "earlier-session" && agentId === "agent-1" && !options?.dir
        ? [
          { type: "user", uuid: "u1", session_id: sessionId, parent_tool_use_id: "toolu_p", parent_agent_id: null,
            message: { role: "user", content: "Audit PR-status limiters" } },
          { type: "assistant", uuid: "a1", session_id: sessionId, parent_tool_use_id: "toolu_p", parent_agent_id: null,
            message: { id: "msg-1", role: "assistant", content: [{ type: "text", text: "Found two." }] } },
        ] as SessionMessage[]
        : []);
    Object.assign(f.backendOptions, { getSubagentMessages });

    const replay = await f.backend.readSubAgentTranscript(threadId, "agent-1");

    expect(replay.messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "Audit PR-status limiters"], ["assistant", "Found two."],
    ]);
    expect(replay.threadStatus).toBe("idle");
    // The current session first, in its own folder and then anywhere.
    expect(getSubagentMessages.mock.calls.map(([sessionId, , options]) => [sessionId, options?.dir !== undefined])).toEqual([
      [SDK_SESSION, true], [SDK_SESSION, false], ["earlier-session", true], ["earlier-session", false],
    ]);
    // A running transcript is read again every few seconds; the next read goes
    // straight to where it was found.
    getSubagentMessages.mockClear();
    await f.backend.readSubAgentTranscript(threadId, "agent-1");
    expect(getSubagentMessages.mock.calls.map(([sessionId, , options]) => [sessionId, options?.dir !== undefined]))
      .toEqual([["earlier-session", false]]);
    await expect(f.backend.readSubAgentTranscript(threadId, "agent-2"))
      .rejects.toThrow("Claude Code has no saved conversation for this sub-agent.");
  });

  it("records where a second rewind's branch ends before any turn resumed", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt", "Third prompt"]);

    await f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[2]}`, turnId: turnIds[2] }, mode: "conversation",
    });
    await f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] }, mode: "conversation",
    });

    const stored = await f.store.read(threadId);
    expect(stored.resumeSessionAt).toBe("assistant-1");
    // The first rewind had already cut the conversation after "assistant-2".
    expect(stored.rewinds?.map((rewind) => rewind.removedLeafUuid)).toEqual(["assistant-3", "assistant-2"]);
  });

  it("starts a new session after rewinding the first prompt", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);

    await f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] }, mode: "conversation",
    });
    expect((await f.store.read(threadId)).sdkSessionId).toBeUndefined();
    expect((await f.backend.readThread(threadId)).entries).toEqual([]);

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start over" }] });
    await f.waitForTurn();
    const next = f.queries.at(-1)!;
    expect(next.resume).toBeUndefined();
    // The thread id named the first session, which still holds the old turns.
    expect(next.sessionId).toEqual(expect.any(String));
    expect(next.sessionId).not.toBe(threadId);
  });

  it("previews and restores files through a checkpointing control query", async () => {
    const prompts: SDKUserMessage[] = [];
    const rewindFiles = vi.fn(async (_id: string, options?: { dryRun?: boolean }) => options?.dryRun
      ? { canRewind: true, filesChanged: ["src/queue/lock.ts", "src/queue/lock.test.ts"], insertions: 59, deletions: 6 }
      : { canRewind: true, filesChanged: ["src/queue/lock.ts", "src/queue/lock.test.ts"] });
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    const target = { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] };

    await expect(f.backend.previewRewind(threadId, target)).resolves.toEqual({
      files: { paths: ["src/queue/lock.ts", "src/queue/lock.test.ts"], insertions: 59, deletions: 6 },
    });
    expect(rewindFiles).toHaveBeenLastCalledWith(turnIds[1], { dryRun: true });
    // A control query: Claude's session, with checkpoints, and no prompt.
    expect(f.queries[2]).toMatchObject({ resume: SDK_SESSION, enableFileCheckpointing: true, cwd: f.root });
    expect(prompts).toHaveLength(2);

    const result = await f.backend.rewindThread({ threadId, target, mode: "conversation-and-files" });
    expect(rewindFiles).toHaveBeenLastCalledWith(turnIds[1]);
    expect(result.restoredFileCount).toBe(2);
    expect((await f.store.read(threadId)).rewinds?.[0]?.restoredFiles).toEqual(["src/queue/lock.ts", "src/queue/lock.test.ts"]);
    expect(f.close).toHaveBeenCalledTimes(4);
  });

  it("leaves the conversation alone when Claude cannot restore the files", async () => {
    const prompts: SDKUserMessage[] = [];
    const rewindFiles = vi.fn(async () => ({ canRewind: false, error: "No file checkpoint for this message." }));
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    const target = { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] };

    await expect(f.backend.previewRewind(threadId, target)).resolves.toEqual({
      filesUnavailableReason: "No file checkpoint for this message.",
    });
    await expect(f.backend.rewindThread({ threadId, target, mode: "conversation-and-files" }))
      .rejects.toThrow("No file checkpoint for this message.");
    const stored = await f.store.read(threadId);
    expect(stored.resumeSessionAt).toBeUndefined();
    expect(stored.rewinds).toBeUndefined();
    expect((await f.backend.readThread(threadId)).entries).toHaveLength(4);
  });

  it("refuses a prompt Claude's conversation lacks, and refuses while a turn runs", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    // A prompt sent before PwrAgent supplied UUIDs, or one compacted away.
    Object.assign(f.backendOptions, { getSessionMessages: vi.fn(async () => []) });
    // The session itself still exists.
    f.backendOptions.getSessionInfo.mockResolvedValue({ sessionId: SDK_SESSION });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);
    const target = { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] };

    expect((await f.backend.previewRewind(threadId, target)).unavailableReason)
      .toContain("does not have this prompt");
    await expect(f.backend.rewindThread({ threadId, target, mode: "conversation" }))
      .rejects.toThrow("does not have this prompt");

    const answered = Promise.withResolvers<void>();
    const busy = await fixture(async function* (_options, prompt) {
      await prompt[Symbol.asyncIterator]().next();
      yield { type: "system", subtype: "init", session_id: SDK_SESSION } as SDKMessage;
      await answered.promise;
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });
    const thread = await busy.backend.startThread({ cwd: busy.root, executionMode: "default" });
    const { turnId } = await busy.backend.startTurn({ threadId: thread.threadId, input: [{ type: "text", text: "Work" }] });
    try {
      await expect(busy.backend.rewindThread({
        threadId: thread.threadId, target: { messageId: `user:${turnId}`, turnId }, mode: "conversation",
      })).rejects.toThrow("Wait for the active Claude turn");
    } finally {
      answered.resolve();
      await busy.waitForTurn();
    }
  });

  it("reads the conversation in a session reader started with Claude's environment", async () => {
    const prompts: SDKUserMessage[] = [];
    const rewindFiles = vi.fn(async () => ({ canRewind: true, filesChanged: ["src/a.ts"], insertions: 1, deletions: 0 }));
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    const account = path.join(f.root, "claude-account");
    // The operator's shell picks a second Claude account; PwrAgent's own
    // process has none, so its own session reads see another store.
    f.backendOptions.resolveEnv = async () => ({ PATH: "/fixture", CLAUDE_CONFIG_DIR: account, ANTHROPIC_API_KEY: "must-not-reach-child" });
    const recorded = sessionMessages(prompts);
    const inProcess = vi.fn(async (_sessionId: string, _options?: { dir?: string }): ReturnType<typeof recorded> => []);
    const openReader = () => ({ getSessionMessages: vi.fn(async () => await recorded()), getSessionInfo: vi.fn(), close: vi.fn() });
    const readers: ReturnType<typeof openReader>[] = [];
    const openSessionReader = vi.fn((_env: NodeJS.ProcessEnv) => {
      const reader = openReader();
      readers.push(reader);
      return reader;
    });
    Object.assign(f.backendOptions, { getSessionMessages: inProcess, openSessionReader });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    const target = { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] };

    expect(await f.backend.previewRewind(threadId, target))
      .toEqual({ files: { paths: ["src/a.ts"], insertions: 1, deletions: 0 } });
    await f.backend.rewindThread({ threadId, target, mode: "conversation" });

    expect((await f.store.read(threadId)).resumeSessionAt).toBe("assistant-1");
    // The reader runs with the environment Claude launches with.
    expect(openSessionReader).toHaveBeenCalledTimes(2);
    for (const [env] of openSessionReader.mock.calls) {
      expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: account });
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    }
    expect(readers[0]!.getSessionMessages).toHaveBeenCalledWith(SDK_SESSION, { dir: f.root });
    expect(readers.map((reader) => reader.close.mock.calls.length)).toEqual([1, 1]);
    expect(inProcess).not.toHaveBeenCalled();

    // The same directory, spelled with a trailing separator, reads here.
    vi.stubEnv("CLAUDE_CONFIG_DIR", `${account}${path.sep}`);
    inProcess.mockImplementation(async () => await recorded());
    expect(await f.backend.previewRewind(threadId, { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] }))
      .toMatchObject({ files: expect.any(Object) });
    expect(openSessionReader).toHaveBeenCalledTimes(2);
    expect(inProcess).toHaveBeenCalledWith(SDK_SESSION, { dir: f.root });
  });

  it("leaves the thread as it was when the session reader fails", async () => {
    const prompts: SDKUserMessage[] = [];
    const rewindFiles = vi.fn();
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    f.backendOptions.resolveEnv = async () => ({ PATH: "/fixture", CLAUDE_CONFIG_DIR: path.join(f.root, "claude-account") });
    const failure = "Claude's conversation could not be read: the reader stopped.";
    const close = vi.fn();
    Object.assign(f.backendOptions, {
      openSessionReader: () => ({ getSessionMessages: vi.fn(async () => { throw new Error(failure); }), getSessionInfo: vi.fn(), close }),
    });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);
    const target = { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] };

    expect(await f.backend.previewRewind(threadId, target)).toEqual({ unavailableReason: failure });
    await expect(f.backend.rewindThread({ threadId, target, mode: "conversation-and-files" })).rejects.toThrow(failure);
    expect(close).toHaveBeenCalledTimes(2);
    expect(rewindFiles).not.toHaveBeenCalled();
    expect(f.run).toHaveBeenCalledOnce();
    expect((await f.store.read(threadId)).rewinds).toBeUndefined();
  });

  it("reads in this process exactly when its account directory is Claude's", async () => {
    // Every pairing of this process's CLAUDE_CONFIG_DIR with the one Claude
    // launches with. The default is ~/.claude whether unset or spelled out.
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    const recorded = sessionMessages(prompts);
    const inProcess = vi.fn(async () => await recorded());
    const opened: NodeJS.ProcessEnv[] = [];
    const openSessionReader = vi.fn((env: NodeJS.ProcessEnv) => {
      opened.push(env);
      return { getSessionMessages: vi.fn(async () => await recorded()), getSessionInfo: vi.fn(), close: vi.fn() };
    });
    Object.assign(f.backendOptions, { getSessionMessages: inProcess, openSessionReader });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);
    const target = { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] };
    const defaultDir = path.join(os.homedir(), ".claude");
    const account = path.join(f.root, "claude-account");
    const dirs = {
      unset: undefined,
      default: defaultDir,
      defaultSlash: `${defaultDir}${path.sep}`,
      account,
      accountSlash: `${account}${path.sep}`,
      other: path.join(f.root, "other-account"),
    };
    const store = (dir: string | undefined) => (dir === undefined ? defaultDir : dir.replace(/[\\/]+$/, ""));
    for (const own of Object.values(dirs)) {
      for (const launch of Object.values(dirs)) {
        vi.stubEnv("CLAUDE_CONFIG_DIR", own);
        f.backendOptions.resolveEnv = async () => ({ PATH: "/fixture", ...(launch === undefined ? {} : { CLAUDE_CONFIG_DIR: launch }) });
        inProcess.mockClear();
        openSessionReader.mockClear();
        opened.length = 0;
        await f.backend.previewRewind(threadId, target);
        const here = store(own) === store(launch);
        expect({ own, launch, here: inProcess.mock.calls.length > 0, child: opened.length > 0 })
          .toEqual({ own, launch, here, child: !here });
        for (const env of opened) expect(env.CLAUDE_CONFIG_DIR).toBe(launch);
      }
    }
  });

  it("names a failed session reader rather than a missing prompt", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    f.backendOptions.resolveEnv = async () => ({ PATH: "/fixture", CLAUDE_CONFIG_DIR: path.join(f.root, "claude-account") });
    const failure = "Claude's conversation could not be read in time.";
    Object.assign(f.backendOptions, {
      openSessionReader: () => ({
        getSessionMessages: vi.fn(async () => []),
        getSessionInfo: vi.fn(async () => { throw new ClaudeSessionReaderError(failure); }),
        close: vi.fn(),
      }),
    });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);

    expect(await f.backend.previewRewind(threadId, { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] }))
      .toEqual({ unavailableReason: failure });
  });

  it("says Claude no longer has the conversation when Claude Code deleted its session", async () => {
    const prompts: SDKUserMessage[] = [];
    const rewindFiles = vi.fn();
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    // A deleted session reads as empty, in its folder and in every other.
    const getSessionMessages = vi.fn(async () => []);
    Object.assign(f.backendOptions, { getSessionMessages });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);
    const target = { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] };

    expect(await f.backend.previewRewind(threadId, target))
      .toEqual({ unavailableReason: CLAUDE_SESSION_GONE_REWIND_MESSAGE });
    for (const mode of ["conversation", "conversation-and-files"] as const) {
      await expect(f.backend.rewindThread({ threadId, target, mode })).rejects.toThrow(CLAUDE_SESSION_GONE_REWIND_MESSAGE);
    }
    // Claude was asked whether the session exists anywhere, not in one folder.
    expect(f.backendOptions.getSessionInfo).toHaveBeenCalledWith(SDK_SESSION);
    expect(getSessionMessages).toHaveBeenCalledWith(SDK_SESSION);
    // No control query started, and the thread is as it was.
    expect(f.run).toHaveBeenCalledOnce();
    expect(rewindFiles).not.toHaveBeenCalled();
    const stored = await f.store.read(threadId);
    expect(stored).toMatchObject({ sdkSessionId: SDK_SESSION });
    expect(stored.rewinds).toBeUndefined();
  });

  it("starts a turn only after a file preview's control query closes", async () => {
    const prompts: SDKUserMessage[] = [];
    const answer = Promise.withResolvers<{ canRewind: boolean; filesChanged: string[] }>();
    const rewindFiles = vi.fn(async () => await answer.promise);
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);

    const preview = f.backend.previewRewind(threadId, { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] });
    await vi.waitFor(() => expect(rewindFiles).toHaveBeenCalledOnce());
    const started = f.backend.startTurn({ threadId, input: [{ type: "text", text: "Meanwhile" }] });
    // Long enough for an unheld turn to reach query(); a held one waits forever.
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Only the turn and the control query so far: no second process on the session.
    expect(f.run).toHaveBeenCalledTimes(2);

    answer.resolve({ canRewind: true, filesChanged: [] });
    await preview;
    await started;
    await f.waitForTurn();
    expect(f.run).toHaveBeenCalledTimes(3);
    expect(f.close.mock.invocationCallOrder[1]).toBeLessThan(f.run.mock.invocationCallOrder[2]!);
  });

  it("gives up on a file dry run Claude does not answer", async () => {
    const prompts: SDKUserMessage[] = [];
    const rewindFiles = vi.fn(() => new Promise<never>(() => {}));
    const f = await fixture(promptRecorder(prompts), { rewindFiles });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts), rewindPreviewTimeoutMs: 20 });
    const { threadId, turnIds } = await runTurns(f, ["First prompt"]);

    await expect(f.backend.previewRewind(threadId, { messageId: `user:${turnIds[0]}`, turnId: turnIds[0] }))
      .resolves.toEqual({ filesUnavailableReason: "Claude did not answer which files it can restore." });
    // The control query's process does not outlive the check.
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it("undoes a rewind until the next turn starts, resuming on the kept branch", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    const rewindId = "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e11";

    const result = await f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] }, mode: "conversation", rewindId,
    });
    expect(result.undoable).toBe(true);
    expect((await f.backend.readThread(threadId)).entries).toHaveLength(2);

    await f.backend.undoRewind({ threadId, rewindId });
    const stored = await f.store.read(threadId);
    expect(stored.sdkSessionId).toBe(SDK_SESSION);
    // The next turn continues where the removed branch ended.
    expect(stored.resumeSessionAt).toBe("assistant-2");
    expect(stored.rewinds?.[0]?.undoneAt).toEqual(expect.any(Number));
    const reopened = new ClaudeSessionStore(f.root);
    expect((await reopened.entries(threadId)).map((entry) => entry.id))
      .toEqual([`user:${turnIds[0]}`, "answer-1", `user:${turnIds[1]}`, "answer-2"]);
    await expect(f.backend.undoRewind({ threadId, rewindId })).rejects.toThrow("can no longer be undone");

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Third prompt" }] });
    await f.waitForTurn();
    expect(f.queries.at(-1)).toMatchObject({ resume: SDK_SESSION, resumeSessionAt: "assistant-2" });
  });

  it("refuses to undo a rewind once a turn has continued the rewound conversation", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    const rewindId = "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e12";
    await f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] }, mode: "conversation", rewindId,
    });

    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Another way" }] });
    await f.waitForTurn();
    await expect(f.backend.undoRewind({ threadId, rewindId }))
      .rejects.toThrow("Claude has continued the conversation since");
    expect((await f.backend.readThread(threadId)).entries.map((entry) => entry.type === "message" ? entry.text : entry.id))
      .toEqual(["First prompt", "Answer 1", "Another way", "Answer 3"]);
  });

  it("keeps what a file rewind overwrote and puts it back on undo", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts), {
      rewindFiles: vi.fn(async (_id: string, options?: { dryRun?: boolean }) => {
        if (!options?.dryRun) {
          // Claude restores the files to before the prompt.
          await writeFile(path.join(f.root, "lock.ts"), "before");
          await rm(path.join(f.root, "lock.test.ts"));
        }
        return { canRewind: true, filesChanged: ["lock.ts", "lock.test.ts"] };
      }),
    });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    await writeFile(path.join(f.root, "lock.ts"), "edited");
    await writeFile(path.join(f.root, "lock.test.ts"), "created");
    const target = { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] };

    const first = await f.backend.rewindThread({
      threadId, target, mode: "conversation-and-files", rewindId: "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e13",
    });
    expect(first).toMatchObject({ restoredFileCount: 2, undoable: true });
    await f.backend.undoRewind({ threadId, rewindId: "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e13" });
    expect(await readFile(path.join(f.root, "lock.ts"), "utf8")).toBe("edited");
    expect(await readFile(path.join(f.root, "lock.test.ts"), "utf8")).toBe("created");

    // A file changed after the rewind is the operator's; undo leaves it be.
    await f.backend.rewindThread({
      threadId, target, mode: "conversation-and-files", rewindId: "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e14",
    });
    await writeFile(path.join(f.root, "lock.ts"), "operator's own edit");
    await expect(f.backend.undoRewind({ threadId, rewindId: "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e14" }))
      .rejects.toThrow("lock.ts changed after the rewind");
    expect(await readFile(path.join(f.root, "lock.ts"), "utf8")).toBe("operator's own edit");
    expect((await f.backend.readThread(threadId)).entries).toHaveLength(2);
  });

  it("drops a file rewind's copies when Claude fails it, and explains copies that are gone", async () => {
    const prompts: SDKUserMessage[] = [];
    let fail = true;
    const f = await fixture(promptRecorder(prompts), {
      rewindFiles: vi.fn(async (_id: string, options?: { dryRun?: boolean }) => {
        if (!options?.dryRun && fail) throw new Error("Claude exited");
        return { canRewind: true, filesChanged: ["lock.ts"] };
      }),
    });
    Object.assign(f.backendOptions, { getSessionMessages: sessionMessages(prompts) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);
    await writeFile(path.join(f.root, "lock.ts"), "edited");
    const target = { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] };
    const rewindId = "0b7f1c52-6a52-4c5e-9f0e-3b0f2f0c9e15";

    await expect(f.backend.rewindThread({ threadId, target, mode: "conversation-and-files", rewindId }))
      .rejects.toThrow("Claude exited");
    await expect(readFile(path.join(f.store.rewindBackupDirectory(threadId, rewindId), "manifest.json")))
      .rejects.toMatchObject({ code: "ENOENT" });

    fail = false;
    await f.backend.rewindThread({ threadId, target, mode: "conversation-and-files", rewindId });
    await rm(f.store.rewindBackupDirectory(threadId, rewindId), { recursive: true, force: true });
    await expect(f.backend.undoRewind({ threadId, rewindId }))
      .rejects.toThrow("no longer has the files this rewind replaced");
  });

  it("holds a message sent during a rewind for the queue", async () => {
    const prompts: SDKUserMessage[] = [];
    const f = await fixture(promptRecorder(prompts));
    const reading = Promise.withResolvers<void>();
    const messages = sessionMessages(prompts);
    Object.assign(f.backendOptions, { getSessionMessages: vi.fn(async (...args: Parameters<typeof messages>) => {
      await reading.promise;
      return await messages(...args);
    }) });
    const { threadId, turnIds } = await runTurns(f, ["First prompt", "Second prompt"]);

    const rewind = f.backend.rewindThread({
      threadId, target: { messageId: `user:${turnIds[1]}`, turnId: turnIds[1] }, mode: "conversation",
    });
    // The rewind claims the thread before its first await.
    await expect(f.backend.startTurn({ threadId, input: [{ type: "text", text: "Too soon" }] }))
      .rejects.toBeInstanceOf(ClaudeTurnActiveError);
    reading.resolve();
    await rewind;
  });
});

describe("Claude history turn ends", () => {
  type HistoryLine = { type?: string; id?: string; turnId?: string; status?: string; text?: string };
  async function historyLines(root: string, threadId: string): Promise<HistoryLine[]> {
    return (await readFile(path.join(root, `${threadId}.jsonl`), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as HistoryLine);
  }
  function linesPerEntry(lines: HistoryLine[]): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const line of lines) if (line.type !== "pwragent_turn_end" && line.id) counts[line.id] = (counts[line.id] ?? 0) + 1;
    return counts;
  }
  async function* toolTurn(options: Options): AsyncGenerator<SDKMessage> {
    yield { type: "system", subtype: "init", session_id: options.sessionId } as SDKMessage;
    for (const [index, command] of ["ls", "git status", "pnpm test"].entries()) {
      const id = `tool-${index}`;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: `call-${index}`, content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
      } } as SDKMessage;
      yield { type: "user", parent_tool_use_id: null, message: {
        content: [{ type: "tool_result", tool_use_id: id, content: `${command} output\n`.repeat(20) }],
      } } as SDKMessage;
    }
    yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "answer" } } } as SDKMessage;
    yield { type: "stream_event", parent_tool_use_id: null, event: {
      type: "content_block_delta", delta: { type: "text_delta", text: "All three ran." },
    } } as SDKMessage;
    yield { type: "assistant", parent_tool_use_id: null, message: { id: "answer", content: [{ type: "text", text: "All three ran." }] } } as SDKMessage;
    yield { type: "result", subtype: "success", is_error: false, result: "All three ran." } as SDKMessage;
  }

  it("ends a completed turn with one record instead of saving its entries again", async () => {
    const f = await fixture(toolTurn);
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "full-access" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Run the checks" }] });
    await f.waitForTurn();

    const lines = await historyLines(f.root, threadId);
    // A tool row is saved when it starts and when its output arrives; nothing is saved twice for its status.
    expect(linesPerEntry(lines)).toEqual({ [`user:${turnId}`]: 1, "tool-0": 2, "tool-1": 2, "tool-2": 2, answer: 1 });
    expect(lines.at(-1)).toMatchObject({ type: "pwragent_turn_end", turnId, status: "completed" });
    expect(lines.filter((line) => line.type === "pwragent_turn_end")).toHaveLength(1);
    const entries = await f.store.entries(threadId);
    expect(entries).toHaveLength(5);
    for (const entry of entries) {
      expect(entry.turn).toEqual({ id: turnId, status: "completed", startedAt: expect.any(Number), completedAt: expect.any(Number) });
    }
  });

  it("keeps a partly streamed answer when the turn is cancelled", async () => {
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: options.sessionId } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "partial" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", delta: { type: "text_delta", text: "Half an ans" },
      } } as SDKMessage;
      await new Promise<void>((resolve) => {
        options.abortController!.signal.addEventListener("abort", () => resolve(), { once: true });
        if (options.abortController!.signal.aborted) resolve();
      });
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Explain" }] });
    await vi.waitFor(() => expect(f.events.some((event) => event.notification.method === "item/agentMessage/delta")).toBe(true));
    await f.backend.interruptTurn(turn);
    await f.waitForTurn();

    const lines = await historyLines(f.root, threadId);
    expect(linesPerEntry(lines)).toEqual({ [`user:${turn.turnId}`]: 1, partial: 1 });
    expect(lines.at(-1)).toMatchObject({ type: "pwragent_turn_end", turnId: turn.turnId, status: "cancelled" });
    expect((await f.store.entries(threadId)).find((entry) => entry.id === "partial")).toMatchObject({
      type: "message", text: "Half an ans", turn: { id: turn.turnId, status: "cancelled" },
    });
  });

  it("records a failed turn's status", async () => {
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: options.sessionId } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: { id: "said", content: [{ type: "text", text: "Starting." }] } } as SDKMessage;
    });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] });
    await f.waitForTurn();

    expect(f.events.at(-1)?.notification.method).toBe("turn/failed");
    const lines = await historyLines(f.root, threadId);
    expect(linesPerEntry(lines)).toEqual({ [`user:${turnId}`]: 1, said: 1 });
    expect(lines.at(-1)).toMatchObject({ type: "pwragent_turn_end", turnId, status: "failed" });
    expect((await f.store.entries(threadId)).map((entry) => entry.turn?.status)).toEqual(["failed", "failed"]);
  });

  it("records a turn that failed before Claude started", async () => {
    const f = await fixture();
    f.run.mockImplementationOnce(() => { throw new Error("spawn failed"); });
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await expect(f.backend.startTurn({ threadId, input: [{ type: "text", text: "Go" }] })).rejects.toThrow("spawn failed");

    const lines = await historyLines(f.root, threadId);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ type: "pwragent_turn_end", status: "failed" });
    expect((await f.store.entries(threadId))[0]).toMatchObject({
      role: "user", text: "Go", turn: { id: lines[1].turnId, status: "failed" },
    });
  });

  it("forks a thread with each entry's final turn status", async () => {
    const f = await fixture(toolTurn);
    const { threadId: sourceId } = await f.backend.startThread({ cwd: f.root, executionMode: "full-access" });
    const { turnId } = await f.backend.startTurn({ threadId: sourceId, input: [{ type: "text", text: "Run the checks" }] });
    await f.waitForTurn();

    const { threadId } = await f.backend.forkThread({ sourceThreadId: sourceId, cwd: f.root, executionMode: "default" });
    const forked = await f.store.entries(threadId);
    expect(forked.map((entry) => entry.id)).toEqual((await f.store.entries(sourceId)).map((entry) => entry.id));
    for (const entry of forked) expect(entry.turn).toMatchObject({ id: turnId, status: "completed" });
    // The fork's copy is self-contained: each entry carries the stamp.
    expect((await historyLines(f.root, threadId)).every((line) => line.type !== "pwragent_turn_end")).toBe(true);
  });

  it("prioritizes explicit API authMethod over stale planLimits and rejects expired/unauthenticated sessions in promptCacheTier", async () => {
    const f = await fixture();
    const internals = f.backend as unknown as {
      installation: { authStatus: string; authMethod?: string };
      authObservation: { expired: boolean };
      planLimits: { snapshot: (provider: string) => { plan?: string } | undefined };
    };
    const snapshotSpy = vi.spyOn(internals.planLimits, "snapshot");

    // Explicit API/gateway/external authMethod must return "api" even when stale planLimits exist.
    snapshotSpy.mockReturnValue({ plan: "pro" });
    internals.authObservation.expired = false;
    for (const authMethod of ["api-key", "gateway", "external"] as const) {
      internals.installation = { authStatus: "signed-in", authMethod };
      expect(f.backend.promptCacheTier()).toBe("api");
    }

    // Explicit claude-account returns "subscription".
    snapshotSpy.mockReturnValue(undefined);
    internals.installation = { authStatus: "signed-in", authMethod: "claude-account" };
    expect(f.backend.promptCacheTier()).toBe("subscription");

    // Sign-in-required or expired session must return undefined even with planLimits/authMethod present.
    snapshotSpy.mockReturnValue({ plan: "pro" });
    internals.installation = { authStatus: "sign-in-required", authMethod: "claude-account" };
    expect(f.backend.promptCacheTier()).toBeUndefined();

    internals.installation = { authStatus: "signed-in", authMethod: "claude-account" };
    internals.authObservation.expired = true;
    expect(f.backend.promptCacheTier()).toBeUndefined();

    // Absent authMethod falls back to planLimits only while signed in and not expired.
    internals.authObservation.expired = false;
    internals.installation = { authStatus: "signed-in" };
    expect(f.backend.promptCacheTier()).toBe("subscription");

    snapshotSpy.mockReturnValue(undefined);
    expect(f.backend.promptCacheTier()).toBeUndefined();
  });

  it("streams and replays Claude thinking and redacted_thinking blocks without duplicating persisted rows", async () => {
    const midTurnGate = Promise.withResolvers<void>();
    const thinkingStarted = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "msg_reason_1" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Step 1: " },
      } } as SDKMessage;
      thinkingStarted.resolve();
      await midTurnGate.promise;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "check files." },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "opaque-sig" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_stop", index: 0,
      } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_reason_1", content: [{ type: "thinking", thinking: "Step 1: check files.", signature: "opaque-sig" }],
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "EoMBCkYsecret==" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_stop", index: 1,
      } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_reason_1", content: [{ type: "redacted_thinking", data: "EoMBCkYsecret==" }],
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 2, content_block: { type: "text", text: "" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Final answer." },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_stop", index: 2,
      } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_reason_1", content: [{ type: "text", text: "Final answer." }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Final answer." } as SDKMessage;
    });
    releaseBeforeBackendClose.push(() => midTurnGate.resolve());

    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Think first" }] });

    await thinkingStarted.promise;
    const midTurnReplay = await f.backend.readThread(threadId);
    expect(midTurnReplay.entries.find((entry) => entry.type === "reasoning")).toMatchObject({
      type: "reasoning",
      id: "reasoning:msg_reason_1:0",
      status: "in_progress",
      summary: [],
      content: ["Step 1: "],
      turn: { id: turnId, status: "in_progress" },
    });

    midTurnGate.resolve();
    await f.waitForTurn();

    const reasoningEvents = f.events
      .map((event) => event.notification)
      .filter((notification) =>
        notification.method === "item/reasoning/textDelta"
        || ((notification.method === "item/started" || notification.method === "item/completed")
          && (notification.params.item as { type?: unknown } | undefined)?.type === "reasoning"),
      );
    expect(reasoningEvents).toEqual([
      {
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: { id: "reasoning:msg_reason_1:0", type: "reasoning", summary: [], content: [] },
        },
      },
      {
        method: "item/reasoning/textDelta",
        params: { threadId, turnId, itemId: "reasoning:msg_reason_1:0", contentIndex: 0, delta: "Step 1: " },
      },
      {
        method: "item/reasoning/textDelta",
        params: { threadId, turnId, itemId: "reasoning:msg_reason_1:0", contentIndex: 0, delta: "check files." },
      },
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          threadId,
          turnId,
          item: expect.objectContaining({
            id: "reasoning:msg_reason_1:0",
            type: "reasoning",
            summary: [],
            content: ["Step 1: check files."],
          }),
        }),
      }),
      {
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            id: "reasoning:msg_reason_1:1",
            type: "reasoning",
            summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
            content: [],
          },
        },
      },
      expect.objectContaining({
        method: "item/completed",
        params: expect.objectContaining({
          threadId,
          turnId,
          item: expect.objectContaining({
            id: "reasoning:msg_reason_1:1",
            type: "reasoning",
            summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
            content: [],
          }),
        }),
      }),
    ]);

    const replay = await f.backend.readThread(threadId);
    expect(replay.entries.map((entry) => [entry.type, entry.id])).toEqual([
      ["message", `user:${turnId}`],
      ["reasoning", "reasoning:msg_reason_1:0"],
      ["reasoning", "reasoning:msg_reason_1:1"],
      ["message", "msg_reason_1"],
    ]);
    expect(replay.entries[1]).toMatchObject({
      type: "reasoning",
      id: "reasoning:msg_reason_1:0",
      status: "completed",
      summary: [],
      content: ["Step 1: check files."],
      turn: { id: turnId, status: "completed" },
    });
    expect(replay.entries[2]).toMatchObject({
      type: "reasoning",
      id: "reasoning:msg_reason_1:1",
      status: "completed",
      summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
      content: [],
      turn: { id: turnId, status: "completed" },
    });
    expect(JSON.stringify(f.events)).not.toContain("EoMBCkYsecret==");
    expect(JSON.stringify(replay)).not.toContain("EoMBCkYsecret==");

    // Assistant confirmation after content_block_stop must not write duplicate history lines.
    const lines = await historyLines(f.root, threadId);
    expect(lines.filter((line) => line.type === "reasoning").map((line) => line.id)).toEqual([
      "reasoning:msg_reason_1:0",
      "reasoning:msg_reason_1:1",
    ]);
  });

  it("settles active streaming thinking on turn cancellation and drops empty thinking blocks", async () => {
    const started = Promise.withResolvers<void>();
    const f = await fixture(async function* (options) {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "msg_cancel" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Partial reasoning" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" },
      } } as SDKMessage;
      started.resolve();
      await new Promise<void>((resolve) => {
        options.abortController?.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Cancel me" }] });
    const { turnId } = turn;
    await started.promise;
    await f.backend.interruptTurn(turn);
    await f.waitForTurn();

    const replay = await f.backend.readThread(threadId);
    const reasonings = replay.entries.filter((entry) => entry.type === "reasoning");
    expect(reasonings).toHaveLength(1);
    expect(reasonings[0]).toMatchObject({
      type: "reasoning",
      id: "reasoning:msg_cancel:0",
      status: "completed",
      summary: [],
      content: ["Partial reasoning"],
      turn: { id: turnId, status: "cancelled" },
    });

    const completedIndices = f.events
      .map((event, index) => ({ method: event.notification.method, item: (event.notification.params as { item?: { type?: string; id?: string } }).item, index }))
      .filter((entry) => entry.method === "item/completed" && entry.item?.type === "reasoning");
    const cancelIndex = f.events.findIndex((event) => event.notification.method === "turn/cancelled");
    expect(completedIndices.map((entry) => entry.item?.id)).toEqual([
      "reasoning:msg_cancel:0",
      "reasoning:msg_cancel:1",
    ]);
    expect(completedIndices.every((entry) => entry.index < cancelIndex)).toBe(true);
  });

  it("does not count a lone thinking block as an answered response when result text is empty", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_only_thinking", content: [{ type: "thinking", thinking: "Thinking without replying.", signature: "sig" }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "" } as SDKMessage;
    });

    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Answer me" }] });
    await f.waitForTurn();

    expect(f.events.at(-1)?.notification).toMatchObject({
      method: "turn/failed",
      params: {
        turn: { error: { message: "Claude completed without a response or any tool activity. Try sending the message again." } },
      },
    });
    const replay = await f.backend.readThread(threadId);
    expect(replay.entries.filter((entry) => entry.type === "reasoning")).toEqual([
      expect.objectContaining({
        id: "reasoning:msg_only_thinking:0",
        status: "completed",
        content: ["Thinking without replying."],
      }),
    ]);
  });

  it("preserves live/replay order when streamed text precedes or follows truncated thinking blocks", async () => {
    // Shrunk MBT counterexamples #2, #3, and #4:
    // - msg_0: text_delta precedes a thinking block completed before combined assistant frame
    // - msg_1: truncated thinking precedes streamed text_delta, settled when msg_2 starts
    // - msg_2: truncated text_delta followed by empty thinking and final assistant text
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      // msg_0: streamed text before thinking (combined assistant frame arrives after both)
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_0" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Preface." } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "Mid-message thought." } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 1 } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_0",
        content: [
          { type: "text", text: "Preface." },
          { type: "thinking", thinking: "Mid-message thought.", signature: "sig" },
        ],
      } } as SDKMessage;

      // msg_1: truncated thinking followed by streamed text, no stops or assistant frame
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_1" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Truncated thought." } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Truncated text." } } } as SDKMessage;

      // msg_2: empty thinking followed by final assistant message
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_2" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_final", content: [{ type: "text", text: "Done." }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Done." } as SDKMessage;
    });

    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const { turnId } = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Order test" }] });
    await f.waitForTurn();

    const expectedOrder = [
      ["message", `user:${turnId}`],
      ["message", "msg_0"],
      ["reasoning", "reasoning:msg_0:0"],
      ["reasoning", "reasoning:msg_1:0"],
      ["message", "msg_1"],
      ["message", "msg_final"],
    ];
    const warmReplay = await f.backend.readThread(threadId);
    const coldEntries = await new ClaudeSessionStore(f.root).entries(threadId);
    expect(warmReplay.entries.map((entry) => [entry.type, entry.id])).toEqual(expectedOrder);
    expect(coldEntries.map((entry) => [entry.type, entry.id])).toEqual(expectedOrder);
  });

  it("keeps active non-empty thinking ahead of a mid-thinking steerTurn in live, warm, and cold replay while leaving empty thinking unpersisted", async () => {
    const thinkingActive = Promise.withResolvers<void>();
    const afterSteer = Promise.withResolvers<void>();
    const f = await fixture(async function* (_options, prompt) {
      const input = prompt[Symbol.asyncIterator]();
      await input.next();
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "msg_steer" },
      } } as SDKMessage;
      // Block 0: non-empty thinking streaming when the steer arrives.
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Pre-steer thought. " },
      } } as SDKMessage;
      // Block 1: empty omitted thinking active at the same time must NOT be flushed to disk.
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "" },
      } } as SDKMessage;
      thinkingActive.resolve();
      await afterSteer.promise;
      const steered = await input.next();
      const steerUuid = !steered.done ? steered.value.uuid : undefined;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Finished." },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_stop", index: 0,
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_stop", index: 1,
      } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_steer",
        content: [
          { type: "thinking", thinking: "Pre-steer thought. Finished.", signature: "sig" },
          { type: "thinking", thinking: "", signature: "sig2" },
          { type: "text", text: "Handled steer." },
        ],
      } } as SDKMessage;
      yield {
        type: "result", subtype: "success", is_error: false, result: "Handled steer.",
        ...(steerUuid ? { user_message_uuids: [steerUuid] } : {}),
      } as SDKMessage;
    });
    releaseBeforeBackendClose.push(() => afterSteer.resolve());

    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Start work" }] });
    await thinkingActive.promise;

    await f.backend.steerTurn({
      threadId,
      expectedTurnId: turn.turnId,
      input: [{ type: "text", text: "Pivot now" }],
    });
    const midTurn = await f.backend.readThread(threadId);
    const steerEntry = midTurn.entries.find(
      (entry) => entry.type === "message" && entry.role === "user" && entry.text === "Pivot now",
    );
    expect(steerEntry).toBeDefined();
    // Even mid-turn, the pre-steer reasoning stays ahead of the steer user message.
    expect(midTurn.entries.map((entry) => entry.id)).toEqual([
      `user:${turn.turnId}`,
      "reasoning:msg_steer:0",
      steerEntry!.id,
      "reasoning:msg_steer:1",
    ]);

    afterSteer.resolve();
    await f.waitForTurn();

    const expectedOrder = [
      ["message", `user:${turn.turnId}`],
      ["reasoning", "reasoning:msg_steer:0"],
      ["message", steerEntry!.id],
      ["message", "msg_steer"],
    ];
    const warmReplay = await f.backend.readThread(threadId);
    const coldEntries = await new ClaudeSessionStore(f.root).entries(threadId);
    expect(warmReplay.entries.map((entry) => [entry.type, entry.id])).toEqual(expectedOrder);
    expect(coldEntries.map((entry) => [entry.type, entry.id])).toEqual(expectedOrder);
    expect(coldEntries[1]).toMatchObject({
      type: "reasoning",
      id: "reasoning:msg_steer:0",
      status: "completed",
      content: ["Pre-steer thought. Finished."],
      turn: { id: turn.turnId, status: "completed" },
    });
  });

  it("stamps and persists createdAt on streamed, completed, and local-command assistant messages", async () => {
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield {
        type: "system", subtype: "local_command_output", uuid: "11111111-2222-4333-8444-555555555555",
        session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd", content: "Cleared context.",
      } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "message_start", message: { id: "msg_timed" },
      } } as SDKMessage;
      yield { type: "stream_event", parent_tool_use_id: null, event: {
        type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " },
      } } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_timed", content: [{ type: "text", text: "Hello world" }],
      } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "Hello world" } as SDKMessage;
    });

    const before = Date.now();
    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Say hello" }] });
    await f.waitForTurn();
    const after = Date.now();

    const coldEntries = await new ClaudeSessionStore(f.root).entries(threadId);
    const localOut = coldEntries.find((entry) => entry.type === "message" && entry.id === "11111111-2222-4333-8444-555555555555");
    const answer = coldEntries.find((entry) => entry.type === "message" && entry.id === "msg_timed");
    expect(localOut?.type === "message" && typeof localOut.createdAt === "number").toBe(true);
    expect(answer?.type === "message" && typeof answer.createdAt === "number").toBe(true);
    if (localOut?.type === "message" && answer?.type === "message") {
      expect(localOut.createdAt).toBeGreaterThanOrEqual(before);
      expect(localOut.createdAt).toBeLessThanOrEqual(after);
      expect(answer.createdAt).toBeGreaterThanOrEqual(before);
      expect(answer.createdAt).toBeLessThanOrEqual(after);
    }

    const deltaEvent = f.events.find((event) => event.notification.method === "item/agentMessage/delta");
    expect(deltaEvent?.notification.method === "item/agentMessage/delta"
      && deltaEvent.notification.params.startedAtMs).toBe(answer?.type === "message" ? answer.createdAt : undefined);

    const completedItems = f.events
      .filter((event) => event.notification.method === "item/completed")
      .map((event) => (event.notification.params as { item?: Record<string, unknown> }).item);
    expect(completedItems.find((item) => item?.id === "11111111-2222-4333-8444-555555555555")?.startedAtMs)
      .toBe(localOut?.type === "message" ? localOut.createdAt : undefined);
    expect(completedItems.find((item) => item?.id === "msg_timed")?.startedAtMs)
      .toBe(answer?.type === "message" ? answer.createdAt : undefined);
  });

  it("keeps in_progress turn metadata on interim assistant messages so mid-turn reads and crash recovery stay accurate", async () => {
    const release = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    const f = await fixture(async function* () {
      yield { type: "system", subtype: "init", session_id: "5a85c1ad-85c1-4930-ae19-50f721ad13dd" } as SDKMessage;
      yield { type: "assistant", parent_tool_use_id: null, message: {
        id: "msg_interim", content: [{ type: "text", text: "Checking files..." }],
      } } as SDKMessage;
      saved.resolve();
      await release.promise;
      yield { type: "result", subtype: "success", is_error: false, result: "Done" } as SDKMessage;
    });

    const { threadId } = await f.backend.startThread({ cwd: f.root, executionMode: "default" });
    const turn = await f.backend.startTurn({ threadId, input: [{ type: "text", text: "Check" }] });
    try {
      await saved.promise;
      await vi.waitFor(async () => {
        const midTurn = await f.backend.readThread(threadId);
        expect(midTurn.entries.some((entry) => entry.id === "msg_interim")).toBe(true);
      });

      const midTurn = await f.backend.readThread(threadId);
      expect(midTurn.entries.find((entry) => entry.id === "msg_interim")).toMatchObject({
        type: "message",
        role: "assistant",
        turn: { id: turn.turnId, status: "in_progress" },
      });

      const coldBeforeEnd = await new ClaudeSessionStore(f.root).entries(threadId);
      expect(coldBeforeEnd.find((entry) => entry.id === "msg_interim")).toMatchObject({
        turn: { id: turn.turnId, status: "in_progress" },
      });
    } finally {
      release.resolve();
    }
    await f.waitForTurn();
  });
});
