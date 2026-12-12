import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient } from "../acp/acp-client";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";

const warning = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";

type Chunk = { id: string; text: string; thought?: boolean };

async function replay(chunks: Chunk[], cancelled = false) {
  const response = Promise.withResolvers<unknown>();
  const terminal = Promise.withResolvers<{ outcome: string; output?: unknown }>();
  const transport = new FakeAcpAgentTransport({ "session/prompt": response.promise });
  let metadata: AcpSessionMetadata | undefined;
  const client = new AcpAgentClient({
    backendId: "acp:antigravity",
    transport,
    store: {
      getSession: () => metadata,
      listSessions: () => metadata ? [metadata] : [],
      upsertSession: row => { metadata = row; },
    },
    onSessionUpdate: ({ update }) => {
      if (update.kind === "turn_finished") {
        terminal.resolve({
          outcome: update.stopReason === "cancelled" ? "cancelled" : "completed",
          output: update.outputText,
        });
      }
    },
    onPromptError: ({ error }) => terminal.resolve({ outcome: error instanceof Error ? error.message : String(error) }),
  });
  try {
    await client.initialize();
    const { sessionId } = await client.startSession({ cwd: "/repo", executionMode: "default" });
    await client.startPrompt({ sessionId, turnId: "turn", prompt: "Inspect changes" });
    for (const { id, text, thought } of chunks) {
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
        messageId: id, content: { type: "text", text },
      });
    }
    response.resolve({ stopReason: cancelled ? "cancelled" : "end_turn" });
    return await terminal.promise;
  } finally {
    await client.dispose();
  }
}

type Scenario = { before: string; after: string; split: number; same: boolean; cancelled: boolean };

async function checkBoundary({ before, after, split, same, cancelled }: Scenario) {
  const id = same ? "partial" : "error";
  const chunks = [
    { id: "partial", text: "Working" + before },
    { id, text: after + warning.slice(0, split) },
    { id, text: warning.slice(split) },
  ];
  // A new message starts a line regardless of padding. A chunk alone does not.
  const startsLine = !same || (before + after).includes("\n");
  const expected = cancelled ? "cancelled" : startsLine ? warning : "completed";
  expect((await replay(chunks, cancelled)).outcome).toBe(expected);
}

it("recognizes an error after a message ending in a space", () =>
  checkBoundary({ before: " ", after: "", split: 1, same: false, cancelled: false }));

it("recognizes a padded warning at the start of a new message", () =>
  checkBoundary({ before: "", after: " ", split: 1, same: false, cancelled: false }));

it("keeps literal deltas and inserts paragraph breaks only between unpadded messages", async () => {
  expect(await replay([
    { id: "a", text: "First" }, { id: "a", text: "." },
    { id: "b", text: "Second " }, { id: "c", text: "part" }, { id: "d", text: " three" },
  ])).toEqual({ outcome: "completed", output: "First.\n\nSecond part three" });
});

it("classifies the final message independently of padding and chunk boundaries", async () => {
  const padding = fc.constantFrom("", " ", "\t", "\n", "\r\n");
  await fc.assert(fc.asyncProperty(fc.record({
    before: padding, after: padding,
    split: fc.integer({ min: 1, max: warning.length - 1 }),
    same: fc.boolean(), cancelled: fc.boolean(),
  }), checkBoundary), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

async function countPrefixWork(spaces: number, count: number, thought: boolean) {
  const prefix = " ".repeat(spaces) + "first";
  const chunks = [{ id: "initial", text: prefix }, ...Array.from({ length: count }, (_, index) => ({
    id: String(index), text: "x", thought,
  }))];
  let scanned = 0;
  const trim = String.prototype.trim;
  const spy = vi.spyOn(String.prototype, "trim").mockImplementation(function (this: string) {
    if (this.startsWith(prefix)) scanned += spaces;
    return trim.call(this);
  });
  try {
    expect((await replay(chunks)).outcome).toBe("completed");
    return scanned;
  } finally {
    spy.mockRestore();
  }
}

it.each([false, true])("bounds scans of prior assistant text across updates (thought=%s)", async (thought) => {
  // Trimming this prefix requires visiting each leading space. Later deltas
  // must not pay that cost again, even when each starts a different message.
  expect(await countPrefixWork(128, 32, thought)).toBeLessThanOrEqual(8 * 128);
});
