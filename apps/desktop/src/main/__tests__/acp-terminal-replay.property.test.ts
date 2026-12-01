import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import fc from "fast-check";
import { expect, it } from "vitest";
import { AcpAgentClient, type AcpAgentClientOptions } from "../acp/acp-client";
import { AcpClientTerminalHost } from "../acp/acp-client-terminals";
import { AcpRolloutStore, type AcpRolloutRecord } from "../acp/acp-rollout-store";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const backendId = "acp:terminal-replay";
const sessionId = "terminal-replay";
const identity = { backendId, sessionId } as const;
const timestamp = 1_800_000_000_000;
const workspace = process.cwd();

type Scenario = {
  chunks: number;
  exitCode: number;
  inlineOnReplay: boolean;
  continuesAfterExit: boolean;
};

type SessionStore = AcpAgentClientOptions["store"];
type RolloutStore = NonNullable<AcpAgentClientOptions["rolloutStore"]>;

function memorySessionStore(): SessionStore {
  let session: ReturnType<SessionStore["getSession"]>;
  return {
    getSession: () => session,
    listSessions: () => session ? [session] : [],
    upsertSession: (value) => { session = value; },
  };
}

function memoryRolloutStore(): RolloutStore {
  const records: AcpRolloutRecord[] = [];
  return {
    appendUpdate: ({ backendId: _backendId, sessionId: _sessionId, ...record }) => {
      records.push({ type: "update", ...record });
    },
    readUpdates: () => [...records],
  };
}

function commandRows(replay: ReturnType<AcpAgentClient["readReplay"]>) {
  return replay.entries.flatMap((entry) => entry.type === "activity"
    ? entry.details.flatMap(({ command }) => command ? [{
        id: entry.id,
        status: entry.status,
        output: command.output,
        exitCode: command.exitCode,
      }] : [])
    : []);
}

async function replayTerminalTurns(
  scenarios: Scenario[],
  store: SessionStore,
  rolloutStore: RolloutStore,
  coldRolloutStore = rolloutStore,
) {
  const providerHistory: Record<string, unknown>[] = [{
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text: "Original provider prompt" },
  }, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Original provider response" },
  }];
  const expectedLive: ReturnType<typeof commandRows> = [];
  const expectedCold: ReturnType<typeof commandRows> = [];
  let runPrompt: () => Promise<void>;
  const makeChild = () => Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    kill: () => true,
  });
  let child: ReturnType<typeof makeChild>;

  function connect(rollouts = rolloutStore) {
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    const request = transport.request.bind(transport);
    transport.request = async (method, params) => {
      const result = await request(method, params);
      if (method === "session/load") {
        providerHistory.forEach((update, index) => {
          transport.emitSessionUpdate(sessionId, update, {
            agentTimestampMs: timestamp + index,
            isReplay: true,
          });
        });
      } else if (method === "session/prompt") {
        await runPrompt();
      }
      return result;
    };
    const client = new AcpAgentClient({
      backendId,
      store,
      rolloutStore: rollouts,
      transport,
      clientTerminalHost: new AcpClientTerminalHost({ spawn: () => {
        child = makeChild();
        return child;
      } }),
      processExecutionMode: "full-access",
      now: () => timestamp + 1_000,
    });
    return { client, transport };
  }

  store.upsertSession({
    backendId, sessionId, title: "Terminal replay", cwd: workspace,
    createdAt: timestamp, updatedAt: timestamp, executionMode: "full-access",
    status: "idle", hasConversationHistory: true,
  });
  const readMetadata = () => store.getSession(backendId, sessionId)!;
  const readRollout = () => rolloutStore.readUpdates({ backendId, sessionId });
  const { client, transport } = connect();
  try {
    await client.initialize();
    await client.loadSession(readMetadata());
    expect(client.didSessionLoadReplayHistory(sessionId)).toBe(true);
    for (const [index, scenario] of scenarios.entries()) {
      const toolCallId = `call-${index}`;
      const marker = `client-stdout-${index}`;
      const prompt = `Run probe ${index}`;
      const status = scenario.continuesAfterExit ? "in_progress"
        : scenario.exitCode === 0 ? "completed" : "failed";
      const toolCall = { sessionUpdate: "tool_call", toolCallId, kind: "execute", title: "Run probe", status: "in_progress" };
      const completion = { sessionUpdate: "tool_call_update", toolCallId, status };
      const reply = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Provider reply ${index}` } };
      const durableCount = readRollout().length;
      runPrompt = async () => {
        const { terminalId } = await transport.emitRequest("terminal/create", {
          sessionId, command: "probe", cwd: workspace, outputByteLimit: 64,
        }) as { terminalId: string };
        const terminalRef = { type: "terminal", terminalId };
        transport.emitSessionUpdate(sessionId, { ...toolCall, content: [terminalRef] });
        for (let chunk = 0; chunk < scenario.chunks; chunk++) {
          child.stdout.write("🚀".repeat(40));
        }
        child.stdout.write(marker);
        expect(readRollout()).toHaveLength(durableCount);

        child.exitCode = scenario.exitCode;
        child.stdout.end();
        child.stderr.end();
        child.emit("close");
        await transport.emitRequest("terminal/wait_for_exit", { sessionId, terminalId });
        await transport.emitRequest("terminal/release", { sessionId, terminalId });
        transport.emitSessionUpdate(sessionId, { ...completion, content: [terminalRef] });
        transport.emitSessionUpdate(sessionId, reply);
        providerHistory.push(
          { sessionUpdate: "user_message_chunk", content: { type: "text", text: prompt } },
          { ...toolCall, content: [terminalRef] },
          { ...completion, content: scenario.inlineOnReplay
            ? [{ type: "content", content: { type: "text", text: `provider-stdout-${index}` } }]
            : [terminalRef] },
          reply,
        );
      };

      await client.prompt({ sessionId, prompt });
      const tail = "🚀".repeat(Math.floor((64 - Buffer.byteLength(marker)) / 4)) + marker;
      const row: ReturnType<typeof commandRows>[number] = {
        id: toolCallId, status, output: `[output truncated]\n${tail}`, exitCode: scenario.exitCode,
      };
      expectedLive.push(row);
      expectedCold.push({
        ...row,
        output: scenario.inlineOnReplay ? `provider-stdout-${index}` : row.output,
      });
      expect(commandRows(client.readReplay(sessionId))).toEqual(expectedLive);
    }
  } finally {
    await client.dispose();
  }

  const { client: cold, transport: coldTransport } = connect(coldRolloutStore);
  const persisted = readRollout();
  try {
    await cold.initialize();
    const reopened = await cold.loadSession(readMetadata());
    // Every replayed command occupies its original row and supplies the output
    // once, using the client snapshot when the provider supplies only a reference.
    expect(commandRows(reopened)).toEqual(expectedCold);
    expect(commandRows(await cold.loadSession(readMetadata()))).toEqual(expectedCold);
    expect(reopened.entries.flatMap((entry) => {
      if (entry.type === "message") return [entry.text];
      if (entry.type === "activity") return [entry.id];
      return [];
    })).toEqual([
      "Original provider prompt",
      "Original provider response",
      ...scenarios.flatMap((_, index) => [`Run probe ${index}`, `call-${index}`, `Provider reply ${index}`]),
    ]);
    expect(coldTransport.requests.filter(({ method }) => method === "session/load")).toHaveLength(1);
    expect(persisted).toHaveLength(scenarios.length);
    expect(persisted.every(({ clientTerminalSnapshot }) => clientTerminalSnapshot === true)).toBe(true);
    expect(persisted.map(({ update }) => update.output)).toEqual(expectedLive.map(({ output }) => output));
    expect(readRollout()).toEqual(persisted);
  } finally {
    await cold.dispose();
  }
}

it("restores the bounded terminal tail after timestamped replay and keeps SQLite metadata-only", async () => {
  const db = openInMemoryStateDb();
  const rolloutDir = mkdtempSync(path.join(os.tmpdir(), "acp-terminal-replay-"));
  try {
    await replayTerminalTurns(
      [{ chunks: 1, exitCode: 0, inlineOnReplay: false, continuesAfterExit: false }],
      new AcpSessionStore(db),
      new AcpRolloutStore(rolloutDir),
      new AcpRolloutStore(rolloutDir),
    );
    const row = db.raw.prepare("SELECT payload FROM acp_sessions WHERE backend_id = ? AND session_id = ?")
      .get(backendId, sessionId) as { payload: string };
    expect(row.payload).not.toMatch(/client-stdout|Original provider response|Provider reply|tool_call/);
  } finally {
    db.close();
    rmSync(rolloutDir, { recursive: true, force: true });
  }
});

it("replays the terminal exit after an earlier output update in the local fallback", async () => {
  const tool = { toolCallId: "call-0", command: "probe", kind: "execute" };
  const records: AcpRolloutRecord[] = [{
    type: "update",
    receivedAt: timestamp,
    update: { ...tool, sessionUpdate: "tool_call", output: "partial", status: "in_progress" },
  }, {
    type: "update",
    receivedAt: timestamp + 1,
    update: { ...tool, sessionUpdate: "tool_call_update", output: "full output", status: "completed", exitCode: 0 },
    clientTerminalSnapshot: true,
  }];
  const store = memorySessionStore();
  const metadata = {
    backendId, sessionId, title: "Terminal fallback", cwd: workspace, createdAt: timestamp,
    updatedAt: timestamp + 1, executionMode: "default", status: "idle",
  } as const;
  const client = new AcpAgentClient({
    backendId,
    store,
    rolloutStore: { appendUpdate: () => undefined, readUpdates: () => records },
    transport: new FakeAcpAgentTransport(),
  });
  try {
    await client.initialize();
    expect(commandRows(await client.loadSession(metadata))).toEqual([
      { id: "call-0", output: "full output", status: "completed", exitCode: 0 },
    ]);
  } finally {
    await client.dispose();
  }
});

it("keeps a terminal-only rollout from qualifying as fallback history", () => {
  const rolloutDir = mkdtempSync(path.join(os.tmpdir(), "acp-terminal-only-"));
  const rollout = new AcpRolloutStore(rolloutDir);
  const tool = { toolCallId: "call-0", command: "probe", kind: "execute" };
  const snapshot = {
    ...identity, receivedAt: timestamp,
    update: { ...tool, sessionUpdate: "tool_call_update", output: "terminal output", status: "completed" },
    clientTerminalSnapshot: true,
  } as const;
  try {
    rollout.appendUpdate(snapshot);
    // The adapter requires a genuine fallback entry to suppress a load error.
    expect(rollout.readReplay(identity).entries).toEqual([]);
    rollout.appendUpdate({
      ...identity, receivedAt: timestamp + 1,
      update: { ...tool, sessionUpdate: "tool_call", status: "in_progress" },
    });
    rollout.appendUpdate({ ...snapshot, receivedAt: timestamp + 2 });
    expect(commandRows(rollout.readReplay(identity))).toEqual([
      { id: "call-0", output: "terminal output", status: "completed", exitCode: undefined },
    ]);
  } finally {
    rmSync(rolloutDir, { recursive: true, force: true });
  }
});

it("retains a repeated in-progress update after the terminal snapshot changes tool status", () => {
  const rolloutDir = mkdtempSync(path.join(os.tmpdir(), "acp-terminal-fingerprint-"));
  const rollout = new AcpRolloutStore(rolloutDir);
  const live = new AcpSessionReplayNormalizer();
  const progress = {
    sessionUpdate: "tool_call_update", toolCallId: "call-0", kind: "execute",
    command: "probe", status: "in_progress",
  };
  const otherTool = { ...progress, toolCallId: "call-1" };
  const updates = [
    { update: { ...progress, sessionUpdate: "tool_call" } },
    { update: progress },
    { update: otherTool },
    {
      update: { ...progress, output: "terminal output", status: "completed", exitCode: 0 },
      clientTerminalSnapshot: true as const,
    },
    { update: progress },
    { update: otherTool },
  ];
  try {
    for (const [index, update] of updates.entries()) {
      const record = { ...identity, receivedAt: timestamp + index, ...update };
      live.apply(record);
      rollout.appendUpdate(record);
    }
    expect(commandRows(live.replay())).toEqual([
      { id: "call-0", output: "terminal output", status: "in_progress", exitCode: 0 },
      { id: "call-1", output: undefined, status: "in_progress", exitCode: undefined },
    ]);
    expect(commandRows(rollout.readReplay(identity))).toEqual(commandRows(live.replay()));
    // The snapshot only invalidates deduplication for its own tool.
    expect(rollout.readUpdates(identity).filter(({ update }) => update.toolCallId === "call-1")).toHaveLength(1);
  } finally {
    rmSync(rolloutDir, { recursive: true, force: true });
  }
});

it("keeps the provider tool in progress when its child terminal has exited", async () => {
  await replayTerminalTurns(
    [{ chunks: 1, exitCode: 0, inlineOnReplay: true, continuesAfterExit: true }],
    memorySessionStore(),
    memoryRolloutStore(),
  );
});

it("overlays each tool's client snapshot only where replay lacks output", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({
      chunks: fc.integer({ min: 1, max: 4 }),
      exitCode: fc.constantFrom(0, 7),
      inlineOnReplay: fc.boolean(),
      continuesAfterExit: fc.boolean(),
    }), { minLength: 1, maxLength: 4 }),
    (scenarios) => replayTerminalTurns(scenarios, memorySessionStore(), memoryRolloutStore()),
  ), { numRuns: 5 });
});
