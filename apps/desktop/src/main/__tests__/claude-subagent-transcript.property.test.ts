import type { SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import fc from "fast-check";
import type {
  AppServerThreadActivityDetail,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it } from "vitest";
import { CLAUDE_REDACTED_THINKING_SUMMARY } from "../claude/claude-reasoning";
import { claudeSubAgentTranscriptEntries } from "../claude/claude-subagent-transcript";

/**
 * Rule: a Claude sub-agent's transcript shows what the sub-agent did, in
 * order. Each prompt the sub-agent was given and each reply it wrote is one
 * message (a reply Claude Code saved block by block reads as one), non-empty
 * `thinking` blocks and `redacted_thinking` blocks project onto collapsible
 * `reasoning` entries in order without leaking into message prose or exposing
 * opaque redacted ciphertext, empty `thinking` blocks and Claude Code's meta
 * prompts never show, and each tool call is one row whose status is its
 * result's: completed, failed, or still running while no result has arrived.
 * Once the sub-agent has ended, a call without a result claims no outcome, and
 * no row is left running.
 *
 * The model is the conversation itself: the steps a generated sub-agent took.
 */

type Tool = "Bash" | "Read" | "mcp__pwragent__read_thread";

type ReplyBlock =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "empty_thinking"; text: string }
  | { kind: "redacted_thinking"; data: string };

type Step =
  | { kind: "prompt"; text: string }
  | { kind: "meta"; text: string }
  | { kind: "reply"; blocks: ReplyBlock[] }
  | { kind: "call"; tool: Tool; result: "ok" | "error" | "none" };

const words = fc.constantFrom("Audit limiters", "Read the file", "Found 3 throttles", "Done.", "Checking cooldowns");
const thoughts = fc.constantFrom("Inspecting retry window", "Checking backoff cap", "Comparing limits");

const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("prompt" as const), text: words }),
  fc.record({ kind: fc.constant("meta" as const), text: fc.constant("<system-reminder>internal</system-reminder>") }),
  fc.record({
    kind: fc.constant("reply" as const),
    blocks: fc.array(fc.oneof(
      fc.record({ kind: fc.constant("text" as const), text: words }),
      fc.record({ kind: fc.constant("thinking" as const), text: thoughts }),
      fc.record({ kind: fc.constant("empty_thinking" as const), text: fc.constantFrom("", "   \n\t ") }),
      fc.record({ kind: fc.constant("redacted_thinking" as const), data: fc.constant("opaque-ciphertext-blob") }),
    ), { minLength: 1, maxLength: 3 }),
  }),
  fc.record({
    kind: fc.constant("call" as const),
    tool: fc.constantFrom<Tool>("Bash", "Read", "mcp__pwragent__read_thread"),
    result: fc.constantFrom("ok" as const, "error" as const, "none" as const),
  }),
);

/** Claude Code's session file for the steps: one record per content block. */
function sessionMessages(steps: Step[]): SessionMessage[] {
  const messages: SessionMessage[] = [];
  let seq = 0;
  const base = () => ({
    uuid: `uuid-${seq++}`, session_id: "parent", parent_tool_use_id: "toolu_parent", parent_agent_id: null,
    timestamp: new Date(Date.UTC(2026, 10, 11, 12, 0, seq)).toISOString(),
  });
  steps.forEach((current, index) => {
    if (current.kind === "prompt") messages.push({ ...base(), type: "user", message: { role: "user", content: current.text } });
    if (current.kind === "meta") {
      messages.push({ ...base(), type: "user", is_meta: true, message: { role: "user", content: current.text } } as SessionMessage);
    }
    if (current.kind === "reply") {
      for (const block of current.blocks) {
        const contentBlock = block.kind === "text"
          ? { type: "text", text: block.text }
          : block.kind === "redacted_thinking"
            ? { type: "redacted_thinking", data: block.data }
            : { type: "thinking", thinking: block.text, signature: "sig" };
        messages.push({ ...base(), type: "assistant", message: {
          id: `msg-${index}`, role: "assistant",
          content: [contentBlock],
        } });
      }
    }
    if (current.kind === "call") {
      const id = `toolu_${index}`;
      const input = current.tool === "Bash" ? { command: "rg -l throttle" }
        : current.tool === "Read" ? { file_path: "/work/src/limiter.ts" } : { threadId: "t1" };
      messages.push({ ...base(), type: "assistant", message: {
        id: `msg-${index}`, role: "assistant", content: [{ type: "tool_use", id, name: current.tool, input }],
      } });
      if (current.result !== "none") {
        messages.push({ ...base(), type: "user", message: { role: "user", content: [{
          type: "tool_result", tool_use_id: id, is_error: current.result === "error",
          content: current.result === "error" ? "permission denied" : "src/limiter.ts",
        }] } });
      }
    }
  });
  return messages;
}

function expectedMessages(steps: Step[]): Array<{ role: "user" | "assistant"; text: string }> {
  return steps.flatMap((current): Array<{ role: "user" | "assistant"; text: string }> => {
    if (current.kind === "prompt") return [{ role: "user" as const, text: current.text }];
    if (current.kind !== "reply") return [];
    const text = current.blocks.flatMap((block) => block.kind === "text" ? [block.text] : []).join("\n");
    return text ? [{ role: "assistant" as const, text }] : [];
  });
}

function expectedReasonings(steps: Step[]): Array<{ id: string; summary: string[]; content: string[] }> {
  return steps.flatMap((current, index): Array<{ id: string; summary: string[]; content: string[] }> => {
    if (current.kind !== "reply") return [];
    let ordinal = 0;
    return current.blocks.flatMap((block): Array<{ id: string; summary: string[]; content: string[] }> => {
      if (block.kind === "text") return [];
      const id = `reasoning:msg-${index}:${ordinal++}`;
      if (block.kind === "empty_thinking") return [];
      if (block.kind === "redacted_thinking") {
        return [{ id, summary: [CLAUDE_REDACTED_THINKING_SUMMARY], content: [] }];
      }
      return [{ id, summary: [], content: [block.text] }];
    });
  });
}

/** The row detail that stands for a tool call, after consecutive rows fold. */
function callDetail(entries: AppServerThreadEntry[], id: string): AppServerThreadActivityDetail | undefined {
  return entries.flatMap((entry) => entry.type === "activity" ? entry.details : [])
    .find((detail) => detail.id === id);
}

describe("Claude sub-agent transcript", () => {
  it("shows each prompt, reply, reasoning block and tool call once, in order, with its result's status", () => {
    fc.assert(fc.property(fc.array(step, { maxLength: 24 }), fc.boolean(), (steps, running) => {
      const entries = claudeSubAgentTranscriptEntries(sessionMessages(steps), { running });
      const shown = entries.flatMap((entry) => entry.type === "message" ? [{ role: entry.role, text: entry.text }] : []);
      expect(shown).toEqual(expectedMessages(steps));
      const reasonings = entries.flatMap((entry) =>
        entry.type === "reasoning"
          ? [{ id: entry.id, summary: entry.summary, content: entry.content }]
          : [],
      );
      expect(reasonings).toEqual(expectedReasonings(steps));
      for (const entry of entries) {
        if (entry.type === "reasoning") {
          expect(entry.status).toBe("completed");
          expect(entry.turn).toEqual({ id: "claude-subagent" });
        }
      }
      expect(JSON.stringify(entries)).not.toContain("system-reminder");
      expect(JSON.stringify(entries)).not.toContain("opaque-ciphertext-blob");

      const calls = steps.flatMap((current, index) => current.kind === "call" ? [{ ...current, id: `toolu_${index}` }] : []);
      const detailCount = entries.flatMap((entry) => entry.type === "activity" ? entry.details : [])
        .filter((detail) => !detail.id.endsWith(":output")).length;
      expect(detailCount).toBe(calls.length);
      for (const call of calls) {
        const detail = callDetail(entries, call.id);
        expect(detail, call.id).toBeDefined();
        expect(detail?.status).toBe(call.result === "ok" ? "completed" : call.result === "error" ? "failed"
          : running ? "in_progress" : undefined);
      }
      if (!running) expect(entries.some((entry) => entry.type === "activity" && entry.status === "in_progress")).toBe(false);
      // A row folds only consecutive calls, so a message or reasoning block
      // between two calls keeps them in separate rows, in order.
      const order = entries.flatMap((entry) => entry.type === "activity"
        ? entry.details.filter((detail) => !detail.id.endsWith(":output")).map((detail) => detail.id)
        : []);
      expect(order).toEqual(calls.map((call) => call.id));
    }));
  });

  it("puts a command's output on its row", () => {
    const entries = claudeSubAgentTranscriptEntries(sessionMessages([{ kind: "call", tool: "Bash", result: "ok" }]), { running: false });
    expect(callDetail(entries, "toolu_0")?.command).toMatchObject({ rawCommand: "rg -l throttle", output: "src/limiter.ts" });
  });
});
