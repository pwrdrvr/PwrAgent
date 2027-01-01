import { ThreadTurnQueueDispatchDeferred } from "@pwragent/owner-core/thread-turn-queue";
import { getOwnerHostServices } from "../owner-host";
import { describe, expect, it, vi } from "vitest";
import type { AcpJsonRpcTransport } from "../acp/acp-client";
import {
  AcpEphemeralPromptError,
  runAcpEphemeralPrompt,
} from "../acp/acp-ephemeral-prompt";

type Handler = (params: Record<string, unknown>, agent: ScriptedAgent) => unknown;

/**
 * An ACP agent scripted per method, shaped after Grok 1.0.44 captures:
 * `configOptions` for model and reasoning effort, `sessionCapabilities.close`,
 * and the model echoed on the prompt reply's `_meta`.
 */
class ScriptedAgent implements AcpJsonRpcTransport {
  readonly calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  readonly notified: Array<{ method: string; params?: Record<string, unknown> }> = [];
  private readonly listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private requestHandler?: (method: string, params: Record<string, unknown>) => unknown;

  constructor(private readonly handlers: Partial<Record<string, Handler>> = {}) {}

  async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.calls.push({ method, params });
    const handler = this.handlers[method] ?? DEFAULT_HANDLERS[method];
    return handler ? await handler(params ?? {}, this) : {};
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    this.notified.push({ method, params });
  }

  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onRequest(listener: (method: string, params: Record<string, unknown>) => unknown): () => void {
    this.requestHandler = listener;
    return () => { this.requestHandler = undefined; };
  }

  usage(update: Record<string, unknown>): void {
    for (const listener of this.listeners) listener("session/update", { sessionId: "grok-session", update });
  }

  say(text: string): void {
    for (const listener of this.listeners) {
      listener("session/update", {
        sessionId: "grok-session",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      });
    }
  }

  /** The client's answer to a request the agent makes, or its refusal. */
  async ask(method: string, params: Record<string, unknown>): Promise<unknown> {
    try {
      return await this.requestHandler?.(method, params);
    } catch (error) {
      return { refused: error instanceof Error ? error.message : String(error) };
    }
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }
}

const configOptions = (model: string, effort: string) => [
  { id: "model", category: "model", type: "select", currentValue: model,
    options: [{ value: "grok-4.7" }, { value: "grok-4.7-build-fast" }] },
  { id: "reasoning_effort", category: "thought_level", type: "select", currentValue: effort,
    options: [{ value: "high" }, { value: "low" }] },
];

const DEFAULT_HANDLERS: Record<string, Handler> = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, close: {} } } }),
  "session/new": () => ({
    sessionId: "grok-session",
    models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }, { modelId: "grok-4.7-build-fast" }] },
    configOptions: configOptions("grok-4.7", "high"),
  }),
  // Grok answers a write with the whole menu as it now stands.
  "session/set_config_option": (params) => ({
    configOptions: params.configId === "model"
      ? configOptions(String(params.value), "high")
      : configOptions("grok-4.7-build-fast", String(params.value)),
  }),
  "session/prompt": (_params, agent) => {
    agent.say('{"analysis":');
    agent.say('"Repeated rg output."}');
    return { stopReason: "end_turn", _meta: { modelId: "grok-4.7-build-fast" } };
  },
};

const request: Parameters<typeof runAcpEphemeralPrompt>[1] = {
  backend: "acp:grok",
  cwd: "/profile/state/acp-helper-workspace",
  prompt: "Analyze.",
  sessionMeta: { agentProfile: { tools: ["read_file"], disallowedTools: ["read_file"] } },
  model: "grok-4.7-build-fast",
  reasoningEffort: "low",
  timeoutMs: 5_000,
  maxOutputChars: 1_000,
  discardMethods: ["_x.ai/session/delete"],
};

describe("ACP ephemeral prompt", () => {
  it.each(["error", "silent", "quote", "replay", "quota", "other step", "stopped", "other provider"] as const)(
    "only rejects an Antigravity executor notice for its own completed helper step (%s)",
    async (kind) => {
      const warning = "⚠ agent executor error: expected pending tool step at index 625, got status CORTEX_STEP_STATUS_CANCELED";
      const text = kind === "quote" ? "Example:\n" + warning : warning;
      const quota = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 30s.";
      const armed = Promise.withResolvers<() => void>();
      const agent = new ScriptedAgent({
        "session/prompt": (_, output) => {
          for (const part of [text.slice(0, 18), text.slice(18)]) {
            output.usage({
              sessionUpdate: "agent_message_chunk", message_id: kind === "other step" ? "step-628" : "step-626",
              ...(kind === "replay" ? { _meta: { isReplay: true } } : {}),
              content: { type: "text", text: part },
            });
          }
          output.usage({ sessionUpdate: "agent_message_chunk", messageId: "step-627", content: { type: "text", text: "\n" } });
          if (kind === "quota") output.say(quota);
          if (kind === "silent") return new Promise(() => {});
          return { stopReason: kind === "stopped" ? "cancelled" : "end_turn" };
        },
      });
      const result = runAcpEphemeralPrompt(agent, {
        ...request, backend: kind === "other provider" ? "acp:grok" : "acp:antigravity",
      }, expire => {
        armed.resolve(expire);
        return () => {};
      });
      if (kind === "silent") (await armed.promise)();
      if (kind === "error" || kind === "silent") {
        await expect(result).rejects.toMatchObject({ message: warning, sessionMessage: "Antigravity reported an executor error." });
        expect(agent.notified.filter(item => item.method === "session/cancel")).toHaveLength(kind === "silent" ? 1 : 0);
      } else if (kind === "quota") {
        expect((await result).text.endsWith(quota)).toBe(true);
      } else if (kind === "stopped") {
        await expect(result).rejects.toMatchObject({ failure: "stopped" });
      } else {
        await expect(result).resolves.toMatchObject({ text });
      }
    },
  );

  it("reports the owner version for an ephemeral session", async () => {
    const version = "93.7.1-beta.4+ephemeral";
    using _packaged = vi.spyOn(getOwnerHostServices().application, "isPackaged", "get").mockReturnValue(true);
    using _host = vi.spyOn(getOwnerHostServices().application, "getVersion").mockReturnValue(version);
    const agent = new ScriptedAgent();
    await runAcpEphemeralPrompt(agent, request);
    expect(agent.calls[0]).toMatchObject({
      method: "initialize",
      params: { protocolVersion: 1, clientInfo: { name: "pwragent", title: "PwrAgent", version } },
    });
  });

  it("selects the model and effort, answers, and closes and deletes the session", async () => {
    const agent = new ScriptedAgent();

    const result = await runAcpEphemeralPrompt(agent, request);

    expect(result).toEqual({ text: '{"analysis":"Repeated rg output."}', model: "grok-4.7-build-fast", refusedRequests: 0 });
    expect(agent.methods()).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
      "session/close",
      "_x.ai/session/delete",
    ]);
    expect(agent.calls[1]?.params).toEqual({
      cwd: "/profile/state/acp-helper-workspace",
      mcpServers: [],
      _meta: request.sessionMeta,
    });
    expect(agent.calls[2]?.params).toEqual({ sessionId: "grok-session", configId: "model", value: "grok-4.7-build-fast" });
    expect(agent.calls[3]?.params).toEqual({ sessionId: "grok-session", configId: "reasoning_effort", value: "low" });
    expect(agent.calls.slice(5).map((call) => call.params)).toEqual([{ sessionId: "grok-session" }, { sessionId: "grok-session" }]);
  });

  it("uses the final turn usage once after a model-call usage event", async () => {
    const agent = new ScriptedAgent({ "session/prompt": (_params, session) => {
      session.usage({ sessionUpdate: "response_completed", usage: { input_tokens: 3, output_tokens: 1 } });
      session.usage({ sessionUpdate: "turn_completed", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
      return { stopReason: "end_turn" };
    } });
    expect(await runAcpEphemeralPrompt(agent, request)).toMatchObject({ tokenUsage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } });
  });

  it("never sends a prompt when its dispatch permission has been withdrawn during setup", async () => {
    const agent = new ScriptedAgent();
    await expect(runAcpEphemeralPrompt(agent, { ...request, allowPrompt: () => false })).rejects.toThrow();
    expect(agent.methods()).not.toContain("session/prompt");
  });

  it.each(["before", "after"])("preserves quota evidence only before submission (%s)", async phase => {
    const hold = new ThreadTurnQueueDispatchDeferred(60_000);
    const agent = new ScriptedAgent({ "session/prompt": () => { throw hold; } });
    const result = runAcpEphemeralPrompt(agent, { ...request, allowPrompt: () => {
      if (phase === "before") throw hold;
      return true;
    } });
    if (phase === "before") await expect(result).rejects.toBe(hold);
    else await expect(result).rejects.toMatchObject({ failure: "protocol" });
    expect(agent.methods().includes("session/prompt")).toBe(phase === "after");
  });

  it("refuses every permission and client request the agent makes", async () => {
    const answers: unknown[] = [];
    const agent = new ScriptedAgent({
      "session/prompt": async (_params, scripted) => {
        answers.push(await scripted.ask("session/request_permission", {
          sessionId: "grok-session",
          toolCall: { toolCallId: "call-1", title: "pwrgit__pwrgit_repository_roots" },
          options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }],
        }));
        answers.push(await scripted.ask("fs/read_text_file", { sessionId: "grok-session", path: "/etc/hosts" }));
        scripted.say('{"analysis":"Answered without tools."}');
        return { stopReason: "end_turn" };
      },
    });

    const result = await runAcpEphemeralPrompt(agent, request);

    expect(answers).toEqual([
      { outcome: { outcome: "cancelled" } },
      { refused: "fs/read_text_file is not available to this session" },
    ]);
    expect(result).toMatchObject({ text: '{"analysis":"Answered without tools."}', refusedRequests: 2 });
  });

  it("cancels only the isolated helper when the capture ends and discards the session", async () => {
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const agent = new ScriptedAgent({ "session/prompt": () => {
      started.resolve();
      return new Promise(() => undefined);
    } });
    const run = runAcpEphemeralPrompt(agent, { ...request, signal: controller.signal });
    await started.promise;
    controller.abort();
    await expect(run).rejects.toMatchObject({ failure: "stopped" });
    expect(agent.notified).toEqual([{ method: "session/cancel", params: { sessionId: "grok-session" } }]);
    expect(agent.methods().slice(-2)).toEqual(["session/close", "_x.ai/session/delete"]);
  });

  it("cancels a turn that outlives the budget, and still discards the session", async () => {
    const agent = new ScriptedAgent({ "session/prompt": () => new Promise(() => undefined) });

    const run = runAcpEphemeralPrompt(agent, { ...request, timeoutMs: 30 });

    await expect(run).rejects.toMatchObject({ failure: "timeout", message: "No answer within 1 s." });
    await expect(run).rejects.toBeInstanceOf(AcpEphemeralPromptError);
    expect(agent.notified).toEqual([{ method: "session/cancel", params: { sessionId: "grok-session" } }]);
    expect(agent.methods().slice(-2)).toEqual(["session/close", "_x.ai/session/delete"]);
  });

  it("discards a session the agent creates after the budget has passed", async () => {
    let created: (value: unknown) => void = () => undefined;
    const agent = new ScriptedAgent({
      "session/new": () => new Promise((resolve) => { created = resolve; }),
    });

    const run = runAcpEphemeralPrompt(agent, { ...request, timeoutMs: 30 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    created({ sessionId: "grok-session", configOptions: configOptions("grok-4.7", "high") });

    await expect(run).rejects.toMatchObject({ failure: "timeout" });
    expect(agent.methods()).not.toContain("session/prompt");
    expect(agent.methods().slice(-2)).toEqual(["session/close", "_x.ai/session/delete"]);
  });

  it("cancels an answer that passes the output bound", async () => {
    const agent = new ScriptedAgent({
      "session/prompt": (_params, scripted) => {
        scripted.say("x".repeat(600));
        scripted.say("x".repeat(600));
        return new Promise(() => undefined);
      },
    });

    await expect(runAcpEphemeralPrompt(agent, request)).rejects.toMatchObject({ failure: "output_limit" });
    expect(agent.notified.map((call) => call.method)).toEqual(["session/cancel"]);
  });

  it("never substitutes a model the agent does not offer", async () => {
    const agent = new ScriptedAgent();

    await expect(runAcpEphemeralPrompt(agent, { ...request, model: "grok-9" }))
      .rejects.toMatchObject({ failure: "model_unavailable", message: "The agent does not offer the model grok-9." });
    expect(agent.methods()).not.toContain("session/prompt");
    expect(agent.methods().slice(-2)).toEqual(["session/close", "_x.ai/session/delete"]);
  });

  it("fails a turn the agent stops for any reason but the end of its answer", async () => {
    const agent = new ScriptedAgent({ "session/prompt": () => ({ stopReason: "refusal" }) });

    await expect(runAcpEphemeralPrompt(agent, request))
      .rejects.toMatchObject({ failure: "stopped", message: "The agent stopped the turn (refusal)." });
  });

  it("skips session/close for an agent that does not advertise it", async () => {
    const agent = new ScriptedAgent({ initialize: () => ({ protocolVersion: 1 }) });

    await runAcpEphemeralPrompt(agent, { ...request, discardMethods: [] });

    expect(agent.methods()).not.toContain("session/close");
  });
});
