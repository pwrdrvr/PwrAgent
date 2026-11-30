import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AcpSessionMetadata } from "../app-server/acp-backend-adapter";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpBackendAdapter } from "../app-server/acp-backend-adapter";
import { createAcpAgentStoreMock, createAcpSessionStoreMock } from "./helpers/backend-registry-fixture";

/**
 * Promise: opening an ACP thread costs one provider `session/load`, however
 * many reads and session ensures overlap it, and every read shows the
 * provider's transcript exactly once.
 *
 * The renderer issues overlapping reads when a thread opens (the transcript
 * page and its detail readers), and a prompt can ensure the session while a
 * read is loading it. Only Antigravity and Grok serialize reads per session
 * in the adapter, so for every other ACP agent the client alone decides
 * whether a second caller starts a second load. Two loads replay the
 * transcript twice into one normalizer and double the assistant's text.
 */

type Turn = { user: string; assistant: string[] };
type Operation =
  | { kind: "reads"; count: number }
  | { kind: "readAndEnsure" };
type Scenario = {
  backendId: "acp:gemini" | "acp:antigravity";
  transcript: Turn[];
  /** Event-loop yields the fake provider takes between replayed updates. */
  yieldsPerUpdate: number;
  operations: Operation[];
};

const word = fc.stringMatching(/^[a-z]{1,8}$/u);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  backendId: fc.constantFrom("acp:gemini" as const, "acp:antigravity" as const),
  transcript: fc.array(
    fc.record({ user: word, assistant: fc.array(word, { minLength: 1, maxLength: 3 }) }),
    { minLength: 1, maxLength: 3 },
  ),
  yieldsPerUpdate: fc.integer({ min: 0, max: 2 }),
  operations: fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant("reads" as const), count: fc.integer({ min: 1, max: 3 }) }),
      fc.constant({ kind: "readAndEnsure" as const }),
    ),
    { minLength: 1, maxLength: 3 },
  ),
});

const sessionId = "session-concurrent-load";

function installedAgent(backendId: Scenario["backendId"]) {
  const registryId = backendId === "acp:antigravity" ? "antigravity" : "gemini";
  const command = backendId === "acp:antigravity" ? "agy" : "gemini";
  return {
    backendId,
    registryId,
    name: registryId,
    distributionKind: "local" as const,
    distributionSource: command,
    installStatus: "installed" as const,
    authStatus: "not-required" as const,
    verificationStatus: "not-applicable" as const,
    allowlistRuleId: `local-${registryId}-cli`,
    installedAt: 1000,
    updatedAt: 1000,
    launchDescriptor: {
      backendId,
      registryId,
      distributionKind: "local" as const,
      command,
      args: ["--acp"],
      env: {},
    },
  };
}

async function yieldTimes(count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function replay({ backendId, transcript, yieldsPerUpdate, operations }: Scenario): Promise<void> {
  const session: AcpSessionMetadata = {
    backendId,
    sessionId,
    title: "Concurrent load",
    cwd: "/repo",
    executionMode: "default",
    status: "idle",
    hasConversationHistory: true,
    createdAt: 1000,
    updatedAt: 1000,
  };
  const transport = new FakeAcpAgentTransport({
    initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
  });
  let sessionLoads = 0;
  const baseRequest = transport.request.bind(transport);
  transport.request = async (method, params, timeoutMs) => {
    if (method !== "session/load") return await baseRequest(method, params, timeoutMs);
    sessionLoads += 1;
    let timestamp = 1_800_000_000_000;
    for (const turn of transcript) {
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: turn.user },
        timestamp: timestamp++,
      });
      await yieldTimes(yieldsPerUpdate);
      for (const chunk of turn.assistant) {
        transport.emitSessionUpdate(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
          timestamp: timestamp++,
        });
        await yieldTimes(yieldsPerUpdate);
      }
    }
    return {};
  };
  const adapter = new AcpBackendAdapter({
    discoverLocalAcpAgents: async () => [],
    acpAgentStore: createAcpAgentStoreMock([installedAgent(backendId)]),
    acpSessionStore: createAcpSessionStoreMock([session]),
    captureStores: [],
    createAcpTransport: () => transport,
    emit: async () => undefined,
    handleServerRequest: async () => ({ decision: "accept" }),
  });
  const expected = transcript.flatMap((turn) => [
    `user:${turn.user}`,
    `assistant:${turn.assistant.join("")}`,
  ]);
  const shape = (messages: Array<{ role: string; text: string }>) =>
    messages.map((message) => `${message.role}:${message.text}`);

  try {
    for (const [step, operation] of operations.entries()) {
      const reads = operation.kind === "reads" ? operation.count : 1;
      const pending: Array<Promise<string[] | undefined>> = Array.from(
        { length: reads },
        async () => shape((await adapter.readReplay(backendId, sessionId)).messages),
      );
      if (operation.kind === "readAndEnsure") {
        pending.push((async () => {
          const client = await adapter.getClientForSession(backendId, sessionId);
          await client.ensureSession(adapter.getSession(backendId, sessionId)!);
          return undefined;
        })());
      }
      const results = (await Promise.all(pending)).filter((result) => result !== undefined);
      expect({ step, operation, results, sessionLoads }).toEqual({
        step,
        operation,
        results: results.map(() => expected),
        sessionLoads: 1,
      });
    }
  } finally {
    await adapter.close();
  }
}

describe("ACP session load under overlapping reads", () => {
  // Shrunk counterexample: two reads of a Gemini thread opened together sent
  // two session/loads and returned "hellohello" for the assistant reply.
  it("loads a cold session once for two overlapping reads", async () => {
    await replay({
      backendId: "acp:gemini",
      transcript: [{ user: "hi", assistant: ["hello"] }],
      yieldsPerUpdate: 0,
      operations: [{ kind: "reads", count: 2 }],
    });
  });

  // Shrunk counterexample: a prompt's ensureSession while a read was loading
  // the session started its own load and duplicated the replay.
  it("loads a cold session once when ensureSession overlaps a read", async () => {
    await replay({
      backendId: "acp:gemini",
      transcript: [{ user: "hi", assistant: ["hello"] }],
      yieldsPerUpdate: 1,
      operations: [{ kind: "readAndEnsure" }],
    });
  });

  // Shrunk counterexample: Antigravity serializes reads, but not a prompt's
  // ensureSession. A read that arrived mid-load returned the replay so far
  // from memory, missing the last reply's final chunk.
  it("waits for an Antigravity load in flight before reading its transcript", async () => {
    await replay({
      backendId: "acp:antigravity",
      transcript: [
        { user: "a", assistant: ["a"] },
        { user: "a", assistant: ["a", "a"] },
        { user: "a", assistant: ["a", "a", "a"] },
      ],
      yieldsPerUpdate: 0,
      operations: [{ kind: "readAndEnsure" }],
    });
  });

  it("keeps one load and an exact transcript across generated overlaps", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 10),
    });
  });
});
