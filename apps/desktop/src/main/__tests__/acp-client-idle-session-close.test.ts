import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { buildPwrAgentCapabilityOrientation } from "../agent-tools/pwragent-capability-orientation";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpSessionStore } from "../storage/acp-session-store";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { StateDb } from "../state/state-db";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const IDLE_MS = 10 * 60_000;

// Grok advertises close under agentCapabilities.sessionCapabilities.
const GROK_INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    mcpCapabilities: { http: true },
    sessionCapabilities: { close: {}, list: {}, resume: {} },
  },
};

/**
 * Answers each prompt with one assistant chunk, and replays the session's
 * history during session/load, as Grok does.
 */
class GrokLikeTransport extends FakeAcpAgentTransport {
  closeGate?: Promise<void>;

  override async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (method === "session/close" && this.closeGate) {
      this.requests.push({ method, params });
      await this.closeGate;
      return {};
    }
    if (method === "session/load") {
      this.emitSessionUpdate(String(params?.sessionId), {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "earlier prompt" },
      });
    }
    if (method === "session/prompt") {
      this.emitSessionUpdate(String(params?.sessionId), {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "done" },
      });
    }
    return await super.request(method, params, timeoutMs);
  }

  methods(): string[] {
    return this.requests.map((request) => request.method);
  }
}

let stateDb: StateDb;
let store: AcpSessionStore;
let clock: number;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new AcpSessionStore(stateDb);
  clock = 1_000_000;
});

afterEach(() => {
  vi.useRealTimers();
  stateDb.close();
});

async function createClient(options: {
  transport?: GrokLikeTransport;
  onRequest?: ConstructorParameters<typeof AcpAgentClient>[0]["onRequest"];
  onPromptError?: ConstructorParameters<typeof AcpAgentClient>[0]["onPromptError"];
} = {}) {
  const transport = options.transport ?? new GrokLikeTransport({
    initialize: GROK_INITIALIZE,
    "session/new": { sessionId: "grok-session" },
  });
  const mcpServers = vi.fn(() => [{
    name: "pwragent",
    command: "node",
    args: ["bridge.js"],
    env: {},
  }]);
  const client = new AcpAgentClient({
    backendId: "acp:grok",
    store,
    transport,
    now: () => clock,
    mcpServers,
    ...(options.onRequest ? { onRequest: options.onRequest } : {}),
    ...(options.onPromptError ? { onPromptError: options.onPromptError } : {}),
  });
  await client.initialize();
  return { client, mcpServers, transport };
}

async function finishPrompt(client: AcpAgentClient, sessionId: string, prompt: string) {
  await client.startPrompt({ sessionId, prompt });
  await vi.waitFor(() => {
    expect(client.hasActiveTurns()).toBe(false);
  });
}

it.each([false, true] as const)("protects the managed review catalog through the prompt and then allows idle close [%#]", async (ledgerAvailable) => {
  const sessionId = `review-${ledgerAvailable}`;
  const transport = new GrokLikeTransport({
    initialize: GROK_INITIALIZE,
    "session/new": { sessionId },
  });
  const client = new AcpAgentClient({
    backendId: "acp:grok",
    store,
    transport,
    now: () => clock,
    mcpServers: () => ({
      servers: [],
      ...(ledgerAvailable ? { managedReviewLedgerAvailable: true as const } : {}),
    }),
  });
  try {
    await client.initialize();
    await client.startSession({ cwd: "/repo", executionMode: "default", managedReview: true });
    clock += IDLE_MS;
    expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual([]);
    await finishPrompt(client, sessionId, "Review the change");
    clock += IDLE_MS;
    expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual([sessionId]);
    expect(transport.methods().filter((method) => method === "session/close")).toHaveLength(1);
  } finally {
    await client.dispose();
  }
});

it("reloads exactly when a verified session's advertised Job Monitor preference changes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async (preferences) => {
    let desired = true;
    let listed: boolean | undefined;
    let promptCatalog: boolean | undefined;
    const transport = new GrokLikeTransport({ initialize: GROK_INITIALIZE, "session/new": { sessionId: "verified" } });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/new" || method === "session/load") listed = desired;
      if (method === "session/prompt") promptCatalog = listed;
      return await request(method, params, timeoutMs);
    };
    const client = new AcpAgentClient({
      backendId: "acp:grok", store, transport,
      readJobMonitorCreationPreference: async () => desired,
      mcpServers: () => ({
        servers: [{ type: "http", name: "pwragent", url: "http://127.0.0.1/mcp", headers: [] }],
        readListedJobMonitorCreation: () => listed,
      }),
    });
    try {
      await client.initialize();
      await client.startSession({ cwd: "/repo", executionMode: "default" });
      let previous = true;
      for (const enabled of preferences) {
        const requestCount = transport.requests.length;
        desired = enabled;
        await finishPrompt(client, "verified", "next prompt");
        expect(transport.methods().slice(requestCount)).toEqual(
          enabled === previous ? ["session/prompt"] : ["session/close", "session/load", "session/prompt"],
        );
        expect(promptCatalog).toBe(enabled);
        previous = enabled;
      }
    } finally {
      await client.dispose();
    }
  }), { numRuns: 8, examples: [[[false, true, true, false]]] });
});

it("reuses conditional system guidance after idle close but delivers newly enabled outlines", async () => {
  const tools = new Set(["handoff_task", "create_monitor_delegation", "read_tool_guide"]);
  const transport = new GrokLikeTransport({
    initialize: {
      protocolVersion: 1,
      agentCapabilities: {
        ...GROK_INITIALIZE.agentCapabilities,
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    },
    "session/new": { sessionId: "agy" },
  });
  const client = new AcpAgentClient({
    backendId: "acp:antigravity", store, transport, now: () => clock,
    mcpServers: () => ({
      servers: [],
      readCapabilityOrientation: async () => buildPwrAgentCapabilityOrientation(name => tools.has(name), "acp"),
    }),
  });
  const reopen = async () => {
    clock += IDLE_MS + 1;
    expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual(["agy"]);
    await finishPrompt(client, "agy", "next");
    return JSON.stringify(transport.requests.findLast(r => r.method === "session/prompt")?.params);
  };
  try {
    await client.initialize();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    await finishPrompt(client, "agy", "first");
    expect(JSON.stringify(transport.requests.find(r => r.method === "session/new"))).toContain("create_monitor_delegation");
    tools.delete("create_monitor_delegation");
    expect(await reopen()).not.toContain("PwrAgent capabilities.");
    tools.add("file_outline");
    expect(await reopen()).toContain("file_outline");
  } finally {
    await client.dispose();
  }
});

it("keeps an Antigravity thread grant across a reload only while the session's MCP server names are unchanged", async () => {
  const serverSets = [["pwragent", "tracker"], ["tracker", "pwragent"], ["pwragent", "tracker", "tracker_list"], ["pwragent", "other"]];
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...serverSets), { minLength: 1, maxLength: 4 }), async (reloads) => {
    let names = serverSets[0]!;
    let choice: "accept_for_session" | "accept" = "accept_for_session";
    const asked: string[] = [];
    const transport = new GrokLikeTransport({ initialize: GROK_INITIALIZE, "session/new": { sessionId: "agy" } });
    const client = new AcpAgentClient({
      backendId: "acp:antigravity", store, transport, now: () => clock,
      mcpServers: () => ({ servers: names.map((name) => ({ type: "http" as const, name, url: `http://127.0.0.1/${name}`, headers: [] })) }),
      onRequest: (request) => {
        asked.push(String(request.params.acpMcpToolName));
        const options = request.params.acpPermissionOptions as Array<{ optionId: string; kind: string }>;
        const option = options.find((entry) => entry.kind === (choice === "accept" ? "allow_once" : "allow_always"))!;
        return { decision: option.optionId };
      },
    });
    const callTool = async (id: number) => await transport.emitRequest("session/request_permission", {
      sessionId: "agy",
      toolCall: { toolCallId: `call-${id}`, kind: "other", name: "mcp_tracker_list_issues", status: "pending" },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    }, id);
    try {
      await client.initialize();
      await client.startSession({ cwd: "/repo", executionMode: "default" });
      await callTool(1);
      expect(asked).toHaveLength(1);
      choice = "accept";
      // Model: the grant holds while every reload keeps the same server names.
      let granted = true;
      for (const [index, next] of reloads.entries()) {
        clock += IDLE_MS + 1;
        expect(await client.closeIdleSessions({ idleMs: IDLE_MS })).toEqual(["agy"]);
        granted &&= [...next].sort().join() === [...names].sort().join();
        names = next;
        await finishPrompt(client, "agy", `prompt ${index}`);
        const before = asked.length;
        expect(await callTool(index + 2)).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
        expect(asked.length - before).toBe(granted ? 0 : 1);
      }
    } finally {
      await client.dispose();
    }
  }), { numRuns: 8, examples: [[[serverSets[1]!, serverSets[3]!, serverSets[0]!]]] });
});

function jobMonitorRefreshFixture(
  initialize: unknown = GROK_INITIALIZE,
  backendId: "acp:grok" | "acp:antigravity" = "acp:grok",
) {
  let desired = true;
  let listed: boolean | undefined;
  const transport = new GrokLikeTransport({ initialize, "session/new": { sessionId: "verified" } });
  const onPromptError = vi.fn();
  const client = new AcpAgentClient({
    backendId, store, transport, onPromptError,
    initialRuntimeCapabilities: {
      schemaVersion: 1, status: "discovered", source: "initialize",
      agentCapabilities: { loadSession: true, mcp: { http: true }, session: { close: true } },
    },
    readJobMonitorCreationPreference: async () => desired,
    mcpServers: () => ({
      servers: [{ type: "http", name: "pwragent", url: "http://127.0.0.1/mcp", headers: [] }],
      readListedJobMonitorCreation: () => listed,
    }),
  });
  return {
    client, transport, onPromptError,
    toggleOff: () => { desired = false; },
    listCurrentCatalog: () => { listed = desired; },
  };
}

it.each([
  {
    backend: "acp:grok",
    running: { sessionUpdate: "background_tasks", tasks: [{ task_id: "one", status: "running" }] },
    ended: { sessionUpdate: "background_tasks", tasks: [] },
  },
  {
    backend: "acp:antigravity",
    running: { sessionUpdate: "tool_call", toolCallId: "one", name: "run_command", status: "in_progress" },
    ended: { sessionUpdate: "tool_call_update", toolCallId: "one", status: "completed" },
  },
  {
    backend: "acp:antigravity",
    running: {
      sessionUpdate: "tool_call", toolCallId: "one", name: "schedule", title: "Run schedule",
      kind: "other", status: "in_progress", rawInput: { DurationSeconds: 960, Prompt: "Check the build" },
    },
    ended: { sessionUpdate: "tool_call_update", toolCallId: "one", status: "completed" },
  },
] as const)("keeps native background work open across idle sweeps and requested refresh on $backend", async ({ backend, running, ended }) => {
  const { client, transport, onPromptError, toggleOff, listCurrentCatalog } = jobMonitorRefreshFixture(GROK_INITIALIZE, backend);
  const request = transport.request.bind(transport);
  transport.request = async (method, params, timeoutMs) => {
    if (method === "session/load") listCurrentCatalog();
    return await request(method, params, timeoutMs);
  };
  await client.initialize();
  await client.startSession({ cwd: "/repo", executionMode: "default" });
  transport.emitSessionUpdate("verified", running);
  await expect(client.closeIdleSessions({ idleMs: 0 })).resolves.toEqual([]);
  toggleOff();
  await expect(client.startPrompt({ sessionId: "verified", prompt: "wait for work" })).rejects.toThrow("background work");
  expect(onPromptError).not.toHaveBeenCalled();
  expect(transport.methods()).toEqual(["initialize", "session/new"]);
  transport.emitSessionUpdate("verified", ended);
  await finishPrompt(client, "verified", "retry after work");
  expect(transport.methods().slice(-3)).toEqual(["session/close", "session/load", "session/prompt"]);
});

it.each(["close", "load", "list"] as const)("withholds the prompt when catalog %s fails and retries from the same session", async (failure) => {
  const { client, transport, onPromptError, toggleOff, listCurrentCatalog } = jobMonitorRefreshFixture();
  const request = transport.request.bind(transport);
  let fail = false;
  transport.request = async (method, params, timeoutMs) => {
    if (fail && method === `session/${failure}`) throw new Error("fixture failure");
    if (method === "session/load" && (!fail || failure !== "list")) listCurrentCatalog();
    return await request(method, params, timeoutMs);
  };
  await client.initialize();
  await client.startSession({ cwd: "/repo", executionMode: "default" });
  await finishPrompt(client, "verified", "existing turn");
  const requestCount = transport.requests.length;
  toggleOff();
  fail = true;
  await expect(client.startPrompt({ sessionId: "verified", prompt: "blocked turn" })).rejects.toThrow();
  expect(onPromptError).not.toHaveBeenCalled();
  expect(transport.methods().slice(requestCount)).not.toContain("session/prompt");
  fail = false;
  await finishPrompt(client, "verified", "retry");
  expect(transport.requests.at(-1)).toMatchObject({
    method: "session/prompt", params: { sessionId: "verified" },
  });
  expect(client.readReplay("verified").messages.filter(message => message.text === "existing turn")).toHaveLength(1);
});

it.each([
  { loadSession: true, mcpCapabilities: { http: true } },
  { sessionCapabilities: { close: {} }, mcpCapabilities: { http: true } },
  { loadSession: true, sessionCapabilities: { close: {} } },
])("requires fresh close, load and HTTP advertisements over cached capabilities (%j)", async (agentCapabilities) => {
  const { client, transport, toggleOff } = jobMonitorRefreshFixture({ protocolVersion: 1, agentCapabilities });
  await client.initialize();
  await client.startSession({ cwd: "/repo", executionMode: "default" });
  expect(client.supportsJobMonitorControl("verified")).toBe(false);
  toggleOff();
  await finishPrompt(client, "verified", "ordinary turn");
  expect(transport.methods()).toEqual(["initialize", "session/new", "session/prompt"]);
});

it("cancels a send waiting for catalog refresh without cancelling the provider session", async () => {
  const { client, transport, toggleOff, listCurrentCatalog } = jobMonitorRefreshFixture();
  let finishClose!: () => void;
  transport.closeGate = new Promise<void>(resolve => { finishClose = resolve; });
  const request = transport.request.bind(transport);
  transport.request = async (method, params, timeoutMs) => {
    if (method === "session/load") listCurrentCatalog();
    return await request(method, params, timeoutMs);
  };
  await client.initialize();
  await client.startSession({ cwd: "/repo", executionMode: "default" });
  toggleOff();
  const cancelled = expect(client.startPrompt({ sessionId: "verified", prompt: "cancel this send" }))
    .rejects.toThrow("cancelled before it was sent");
  await vi.waitFor(() => expect(transport.methods()).toContain("session/close"));
  await client.cancelSession("verified");
  await cancelled;
  await vi.waitFor(() => expect(client.hasActiveTurns()).toBe(false));
  finishClose();
  await vi.waitFor(() => expect(transport.methods()).toContain("session/load"));
  expect(transport.methods()).not.toContain("session/prompt");
  expect(transport.notifications).toEqual([]);
  await finishPrompt(client, "verified", "subsequent send");
  expect(transport.methods().filter(method => method === "session/prompt")).toHaveLength(1);
});

describe("AcpAgentClient idle session close", () => {
  it("releases a targeted idle session after an unrelated session starts", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    const siblingStarted = Promise.withResolvers<void>();
    const finishSiblingStart = Promise.withResolvers<void>();
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
      if (method !== "session/new") return await request(method, params, timeoutMs);
      siblingStarted.resolve();
      await finishSiblingStart.promise;
      return { sessionId: "sibling" };
    });
    const sibling = client.startSession({ cwd: "/sibling", executionMode: "default" });
    await siblingStarted.promise;
    const release = client.closeIdleSessions({ idleMs: 0, sessionId: "grok-session" });
    try {
      expect(transport.methods()).not.toContain("session/close");
    } finally {
      finishSiblingStart.resolve();
      await sibling;
    }
    await expect(release).resolves.toEqual(["grok-session"]);
    expect(transport.requests.filter(({ method }) => method === "session/close").map(({ params }) => params?.sessionId))
      .toEqual(["grok-session"]);
  });

  it("closes a session idle past the grace period, once", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });

    clock += IDLE_MS - 1;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);

    clock += 1;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([
      "grok-session",
    ]);
    expect(transport.requests.filter((request) => request.method === "session/close"))
      .toEqual([{
        method: "session/close",
        params: { sessionId: "grok-session" },
        timeoutMs: 20_000,
      }]);
    // The session still routes here; only the agent-side session closed.
    expect(client.ownsSession("grok-session")).toBe(true);

    clock += IDLE_MS;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
    expect(transport.methods().filter((method) => method === "session/close")).toHaveLength(1);
  });

  it("starts the idle clock when a turn ends", async () => {
    const { client } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;
    await finishPrompt(client, "grok-session", "hello");

    clock += IDLE_MS - 1;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
  });

  it("keeps a session with a running turn open", async () => {
    let releasePrompt!: () => void;
    const transport = new GrokLikeTransport({
      initialize: GROK_INITIALIZE,
      "session/new": { sessionId: "grok-session" },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
      }
      return await request(method, params, timeoutMs);
    };
    const { client } = await createClient({ transport });
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    client.startPrompt({ sessionId: "grok-session", prompt: "long task" });

    clock += IDLE_MS * 3;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
    expect(transport.methods()).not.toContain("session/close");

    await vi.waitFor(() => expect(releasePrompt).toBeTypeOf("function"));
    releasePrompt();
    await vi.waitFor(() => expect(client.hasActiveTurns()).toBe(false));
  });

  it("keeps a session waiting on a permission request open", async () => {
    let answer!: (value: unknown) => void;
    const { client, transport } = await createClient({
      onRequest: async () => await new Promise((resolve) => {
        answer = resolve;
      }),
    });
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    const permission = transport.emitRequest("session/request_permission", {
      sessionId: "grok-session",
      toolCall: { toolCallId: "tool-1", title: "Run tests", kind: "execute" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    }, 7);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));

    clock += IDLE_MS * 3;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);

    answer({ decision: "accept" });
    await permission;
    // Answering the request is activity; the clock restarts from there.
    clock += IDLE_MS - 1;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
    clock += 1;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([
      "grok-session",
    ]);
  });

  it("keeps a session the owner reports busy, such as one with queued input", async () => {
    const { client } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;

    const isSessionBusy = vi.fn((sessionId: string) => sessionId === "grok-session");
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS, isSessionBusy }))
      .resolves.toEqual([]);
    expect(isSessionBusy).toHaveBeenCalledWith("grok-session");
  });

  it("keeps helper sessions that session/load cannot rebuild", async () => {
    const { client } = await createClient();
    await client.startSession({
      cwd: "/repo",
      executionMode: "default",
      hidden: true,
      mcpServers: "none",
      sessionMeta: { agentProfile: { name: "helper" } },
    });
    clock += IDLE_MS;

    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
  });

  it("closes nothing when the agent cannot both close and reload a session", async () => {
    for (const agentCapabilities of [
      { loadSession: true },
      { loadSession: false, sessionCapabilities: { close: {} } },
    ]) {
      const transport = new GrokLikeTransport({
        initialize: { protocolVersion: 1, agentCapabilities },
        "session/new": { sessionId: "grok-session" },
      });
      const { client } = await createClient({ transport });
      await client.startSession({ cwd: "/repo", executionMode: "default" });
      clock += IDLE_MS;

      await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
      expect(transport.methods()).not.toContain("session/close");
    }
  });

  it("reloads a closed session with session/load before the next prompt", async () => {
    const { client, mcpServers, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    await finishPrompt(client, "grok-session", "first prompt");
    const entriesBeforeClose = client.readReplay("grok-session").entries.length;
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });
    mcpServers.mockClear();

    // The registry's turn path: ensureSession, then startPrompt.
    await client.ensureSession(store.getSession("acp:grok", "grok-session")!);
    await finishPrompt(client, "grok-session", "second prompt");

    expect(transport.methods().slice(-3)).toEqual([
      "session/close",
      "session/load",
      "session/prompt",
    ]);
    const load = transport.requests.find((request) => request.method === "session/load");
    expect(load?.params).toMatchObject({
      sessionId: "grok-session",
      cwd: "/repo",
      mcpServers: [{ name: "pwragent", command: "node", args: ["bridge.js"] }],
    });
    expect(mcpServers).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "grok-session",
    }));
    // The replay session/load sent did not repeat the transcript in memory.
    const replay = client.readReplay("grok-session");
    expect(replay.entries.length).toBeGreaterThan(entriesBeforeClose);
    expect(replay.entries.filter((entry) =>
      entry.type === "message" && entry.role === "user" && entry.text === "earlier prompt"))
      .toHaveLength(0);

    // Loaded again, so it can idle out again.
    clock += IDLE_MS;
    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([
      "grok-session",
    ]);
  });

  it("reloads a closed session when a prompt arrives without ensureSession", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });

    await finishPrompt(client, "grok-session", "queued prompt");

    expect(transport.methods().slice(-2)).toEqual(["session/load", "session/prompt"]);
  });

  it("ignores turn ends that session/load replays while a prompt reloads", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    let releasePrompt: (() => void) | undefined;
    const transport = new GrokLikeTransport({
      initialize: GROK_INITIALIZE,
      "session/new": { sessionId: "grok-session" },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      sent.push(method);
      if (method === "session/load") {
        transport.emitSessionUpdate(String(params?.sessionId), {
          sessionUpdate: "turn_finished",
          text: "earlier answer",
        });
      }
      if (method === "session/prompt") {
        await new Promise<void>((resolve) => {
          releasePrompt = resolve;
        });
      }
      return await request(method, params, timeoutMs);
    };
    const onPromptError = vi.fn();
    const { client } = await createClient({ transport, onPromptError });
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });

    client.startPrompt({ sessionId: "grok-session", prompt: "a long task" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.slice(-2)).toEqual(["session/load", "session/prompt"]);

    // Past the 5 s grace a live turn end would start.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onPromptError).not.toHaveBeenCalled();
    expect(client.hasActiveTurns()).toBe(true);
    expect(transport.notifications.map((notification) => notification.method))
      .not.toContain("session/cancel");

    releasePrompt?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.hasActiveTurns()).toBe(false);
    expect(onPromptError).not.toHaveBeenCalled();
  });

  it("reloads a closed session before other session requests", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });

    await client.setRuntimeOption({
      sessionId: "grok-session",
      source: "configOption",
      optionId: "permission_mode",
      value: "default",
    });

    expect(transport.methods().slice(-2)).toEqual([
      "session/load",
      "session/set_config_option",
    ]);
  });

  it("serves an open thread's transcript from memory without reloading", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    await finishPrompt(client, "grok-session", "first prompt");
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });

    const replay = await client.loadSession(store.getSession("acp:grok", "grok-session")!);

    expect(replay.lastAssistantMessage).toBe("done");
    expect(transport.methods()).not.toContain("session/load");
  });

  it("waits for a close in flight before reloading the session", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;
    let releaseClose!: () => void;
    transport.closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const sweep = client.closeIdleSessions({ idleMs: IDLE_MS });
    await vi.waitFor(() => expect(transport.methods()).toContain("session/close"));

    const ensure = client.ensureSession(store.getSession("acp:grok", "grok-session")!);
    await Promise.resolve();
    expect(transport.methods()).not.toContain("session/load");

    releaseClose();
    await expect(sweep).resolves.toEqual(["grok-session"]);
    await ensure;
    expect(transport.methods().slice(-2)).toEqual(["session/close", "session/load"]);
  });

  it("keeps a session loaded when its close fails", async () => {
    const transport = new GrokLikeTransport({
      initialize: GROK_INITIALIZE,
      "session/new": { sessionId: "grok-session" },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/close") throw new Error("agent busy");
      return await request(method, params, timeoutMs);
    };
    const { client } = await createClient({ transport });
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;

    await expect(client.closeIdleSessions({ idleMs: IDLE_MS })).resolves.toEqual([]);
    await finishPrompt(client, "grok-session", "still loaded");

    expect(transport.methods()).not.toContain("session/load");
  });

  it("does not close an idle-closed session again when its worktree is archived", async () => {
    const { client, transport } = await createClient();
    await client.startSession({ cwd: "/repo", executionMode: "default" });
    clock += IDLE_MS;
    await client.closeIdleSessions({ idleMs: IDLE_MS });

    await expect(client.closeSessionForArchive("grok-session")).resolves.toBe(true);

    expect(transport.methods().filter((method) => method === "session/close")).toHaveLength(1);
    expect(client.ownsSession("grok-session")).toBe(false);
  });
});
