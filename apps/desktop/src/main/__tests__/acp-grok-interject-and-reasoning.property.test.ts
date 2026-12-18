import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadReasoningEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AcpSessionReplayNormalizer,
  acpSessionReplayNormalizerOptions,
} from "../acp/acp-session-normalizer.js";
import { AcpRolloutStore } from "../acp/acp-rollout-store.js";

function isMessageEntry(entry: AppServerThreadEntry): entry is AppServerThreadMessageEntry {
  return entry.type === "message";
}

function isReasoningEntry(entry: AppServerThreadEntry): entry is AppServerThreadReasoningEntry {
  return entry.type === "reasoning";
}

const tempDirs: string[] = [];

function createTempRolloutStore(): { rootDir: string; store: AcpRolloutStore } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-grok-prop-"));
  tempDirs.push(rootDir);
  return { rootDir, store: new AcpRolloutStore(rootDir) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

type ChunkStep = {
  kind: "thought" | "message";
  text: string;
};

type ModelCallSpec = {
  steps: ChunkStep[];
};

const nonEmptyWordArb = fc
  .string({ minLength: 1, maxLength: 18 })
  .filter(
    (value) =>
      value.trim().length > 0
      // Avoid `<` so unrelated `<pwragent_agent_memory>` chunk-boundary prefix
      // buffering in `stripAgentMemoryChunk` is not conflated with Grok
      // `<user_query>` interjection unwrapping.
      && !value.includes("<")
      && !value.includes(">"),
  );

const modelCallArb: fc.Arbitrary<ModelCallSpec> = fc
  .record({
    steps: fc.array(
      fc.record({
        kind: fc.constantFrom("thought" as const, "message" as const),
        text: nonEmptyWordArb,
      }),
      { minLength: 1, maxLength: 8 },
    ),
  })
  .filter((call) => call.steps.some((step) => step.kind === "message"));

describe("ACP reasoning and multi-response boundary properties", () => {
  it("splits assistant bubbles at response boundaries without splitting on interleaved thoughts", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("acp:grok", "acp:qwen", "acp:antigravity", "acp:gemini"),
        fc.constantFrom("response_completed", "streamStartMs", "both"),
        fc.array(modelCallArb, { minLength: 1, maxLength: 4 }),
        (backendId, boundaryMode, calls) => {
          const normalizer = new AcpSessionReplayNormalizer(
            acpSessionReplayNormalizerOptions(backendId),
          );
          let clock = 10_000;
          normalizer.recordUserPrompt({
            sessionId: "session-1",
            prompt: "Analyze this",
            turnId: "turn-1",
            receivedAt: clock,
          });

          const expectedMessages: string[] = [];
          const expectedReasoningCounts: number[] = [];

          for (const [callIndex, call] of calls.entries()) {
            const streamStartMs = 100_000 + callIndex * 5_000;
            const useStreamMeta = boundaryMode === "streamStartMs" || boundaryMode === "both";
            let callMessageText = "";
            let callHasThought = false;
            let chunkId = 1;

            for (const step of call.steps) {
              clock += 25;
              if (step.kind === "thought") {
                callHasThought = true;
                normalizer.apply({
                  sessionId: "session-1",
                  receivedAt: clock,
                  update: {
                    sessionUpdate: "agent_thought_chunk",
                    content: { type: "text", text: step.text },
                    ...(useStreamMeta ? { _meta: { streamStartMs, chunkId: chunkId++ } } : {}),
                  },
                });
              } else {
                callMessageText += step.text;
                normalizer.apply({
                  sessionId: "session-1",
                  receivedAt: clock,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: step.text },
                    ...(useStreamMeta ? { _meta: { streamStartMs, chunkId: chunkId++ } } : {}),
                  },
                });
              }
            }

            if (callMessageText.trim().length > 0) {
              expectedMessages.push(callMessageText);
            }
            if (callHasThought) {
              expectedReasoningCounts.push(1);
            }

            if (boundaryMode === "response_completed" || boundaryMode === "both") {
              clock += 25;
              normalizer.apply({
                sessionId: "session-1",
                receivedAt: clock,
                update: {
                  sessionUpdate: "response_completed",
                  usage: { input_tokens: 100, output_tokens: 20 },
                },
              });
            }
          }

          clock += 25;
          const replay = normalizer.apply({
            sessionId: "session-1",
            receivedAt: clock,
            update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
          });

          const assistantMessages = replay.entries.filter(
            (entry): entry is AppServerThreadMessageEntry =>
              isMessageEntry(entry) && entry.role === "assistant",
          );
          const reasoningEntries = replay.entries.filter(isReasoningEntry);

          expect(assistantMessages.map((entry) => entry.text)).toEqual(expectedMessages);
          expect(
            replay.messages
              .filter((message) => message.role === "assistant")
              .map((message) => message.text),
          ).toEqual(expectedMessages);
          expect(reasoningEntries).toHaveLength(expectedReasoningCounts.length);
          for (const reasoning of reasoningEntries) {
            expect(reasoning.status).toBe("completed");
            expect(reasoning.content.join("").trim().length).toBeGreaterThan(0);
          }
        },
      ),
    );
  });

  it("unwraps Grok session/load interjections and keeps responses split across streamStartMs", () => {
    fc.assert(
      fc.property(
        nonEmptyWordArb,
        nonEmptyWordArb,
        nonEmptyWordArb,
        nonEmptyWordArb,
        fc.boolean(),
        (promptText, replyOne, interjectText, replyTwo, includeDisplayText) => {
          const cleanInterject = interjectText.trim();
          const normalizer = new AcpSessionReplayNormalizer(
            acpSessionReplayNormalizerOptions("acp:grok"),
          );
          const wrappedText =
            "The user sent a message while you were working:\n"
            + `<user_query>\n${cleanInterject}\n</user_query>\n`
            + "If the user is asking for a response, address the user first. After replying, complete any unfinished tasks from previous turns.";

          normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1000,
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: promptText },
              _meta: { isReplay: true, promptIndex: 0 },
            },
          });
          normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1100,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Thinking about first prompt." },
              _meta: { isReplay: true, streamStartMs: 5000, chunkId: 1 },
            },
          });
          normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1200,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: replyOne },
              _meta: { isReplay: true, streamStartMs: 5000, chunkId: 2 },
            },
          });
          normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1300,
            update: {
              sessionUpdate: "user_message_chunk",
              content: {
                type: "text",
                text: wrappedText,
                ...(includeDisplayText ? { _meta: { displayText: cleanInterject } } : {}),
              },
              _meta: { isReplay: true, modelId: "grok-4.7", interjection: true },
            },
          });
          normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1400,
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Thinking about interjection." },
              _meta: { isReplay: true, streamStartMs: 9000, chunkId: 1 },
            },
          });
          normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1500,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: replyTwo },
              _meta: { isReplay: true, streamStartMs: 9000, chunkId: 2 },
            },
          });
          const replay = normalizer.apply({
            sessionId: "session-1",
            receivedAt: 1600,
            update: {
              sessionUpdate: "turn_completed",
              stop_reason: "end_turn",
              _meta: { isReplay: true },
            },
          });

          const userMessages = replay.entries.filter(
            (entry): entry is AppServerThreadMessageEntry =>
              isMessageEntry(entry) && entry.role === "user",
          );
          const assistantMessages = replay.entries.filter(
            (entry): entry is AppServerThreadMessageEntry =>
              isMessageEntry(entry) && entry.role === "assistant",
          );
          const reasoningEntries = replay.entries.filter(isReasoningEntry);

          expect(userMessages.map((entry) => entry.text)).toEqual([promptText, cleanInterject]);
          expect(assistantMessages.map((entry) => entry.text)).toEqual([replyOne, replyTwo]);
          expect(reasoningEntries).toHaveLength(2);
          expect(reasoningEntries.every((entry) => entry.status === "completed")).toBe(true);
        },
      ),
    );
  });

  it("reproduces the live Grok interject-during-thought rollout and keeps rollout reload identical to live", () => {
    const { store } = createTempRolloutStore();
    const sessionId = "01a22788-fe91-7da0-b7f4-ebbbd8bd57ee";
    const updates: Array<{ receivedAt: number; update: Record<string, unknown> }> = [
      {
        receivedAt: 1795959620921,
        update: {
          kind: "pwragent_user_prompt",
          prompt: "What's in this image?",
          turnId: "turn-1",
        },
      },
      {
        receivedAt: 1795959623017,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "I need to examine the image to identify its contents." },
          _meta: { streamStartMs: 1795959622765, chunkId: 1 },
        },
      },
      {
        receivedAt: 1795959624351,
        update: {
          kind: "pwragent_steered_user_prompt",
          messageId: "user:turn-1:steer:1",
          prompt: "Does it have any spinners in it?",
          turnId: "turn-1",
          createdAt: 1795959624351,
        },
      },
      {
        receivedAt: 1795959625158,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "\n\nThe image shows a dark toast panel with two build tasks in progress." },
          _meta: { streamStartMs: 1795959622765, chunkId: 3 },
        },
      },
      {
        receivedAt: 1795959625607,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "A dark toast panel with two in-progress builds, including fragments like “hecks run with and”." },
          _meta: { streamStartMs: 1795959622765, chunkId: 14 },
        },
      },
      {
        receivedAt: 1795959628500,
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 15960, output_tokens: 488, reasoning_tokens: 380 },
          signature: "opaque-signature-that-should-not-bloat-rollout",
        },
      },
      {
        receivedAt: 1795959629004,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking whether the image contains any spinners." },
          _meta: { streamStartMs: 1795959628546, chunkId: 1 },
        },
      },
      {
        receivedAt: 1795959629347,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Yes. Each of the two build rows has a small orange circular spinner on the left." },
          _meta: { streamStartMs: 1795959628546, chunkId: 4 },
        },
      },
      {
        receivedAt: 1795959629400,
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 648, output_tokens: 302, reasoning_tokens: 269 },
          signature: "second-opaque-signature",
        },
      },
      {
        receivedAt: 1795959629442,
        update: {
          sessionUpdate: "turn_completed",
          stop_reason: "end_turn",
        },
      },
    ];

    const liveNormalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    for (const item of updates) {
      store.appendUpdate({
        backendId: "acp:grok",
        sessionId,
        receivedAt: item.receivedAt,
        update: item.update,
      });
      liveNormalizer.apply({
        sessionId,
        receivedAt: item.receivedAt,
        update: item.update,
      });
    }

    const liveReplay = liveNormalizer.replay();
    const diskReplay = store.readReplay({ backendId: "acp:grok", sessionId });

    const assistantTexts = (replay: typeof liveReplay) =>
      replay.entries
        .filter(
          (entry): entry is AppServerThreadMessageEntry =>
            isMessageEntry(entry) && entry.role === "assistant",
        )
        .map((entry) => entry.text);

    const expectedTexts = [
      "A dark toast panel with two in-progress builds, including fragments like “hecks run with and”.",
      "Yes. Each of the two build rows has a small orange circular spinner on the left.",
    ];
    expect(assistantTexts(liveReplay)).toEqual(expectedTexts);
    expect(assistantTexts(diskReplay)).toEqual(expectedTexts);

    // Persisted response_completed records must not retain large opaque signatures.
    const rawRecords = store.readUpdates({ backendId: "acp:grok", sessionId });
    const persistedResponseCompleted = rawRecords.filter(
      (record) => record.update.sessionUpdate === "response_completed",
    );
    expect(persistedResponseCompleted).toHaveLength(2);
    for (const record of persistedResponseCompleted) {
      expect(record.update.signature).toBeUndefined();
    }
  });

  it("preserves mid-response interleaved agent_thought_chunk without splitting the assistant bubble", () => {
    const normalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    normalizer.recordUserPrompt({
      sessionId: "session-1",
      prompt: "Linux packaging?",
      turnId: "turn-1",
      receivedAt: 1000,
    });
    normalizer.apply({
      sessionId: "session-1",
      receivedAt: 1100,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Checking packaging formats." },
        _meta: { streamStartMs: 5000, chunkId: 1 },
      },
    });
    normalizer.apply({
      sessionId: "session-1",
      receivedAt: 1200,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Whether it's Appimage or Snap" },
        _meta: { streamStartMs: 5000, chunkId: 2 },
      },
    });
    normalizer.apply({
      sessionId: "session-1",
      receivedAt: 1300,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Keep the phrasing concise." },
        _meta: { streamStartMs: 5000, chunkId: 3 },
      },
    });
    normalizer.apply({
      sessionId: "session-1",
      receivedAt: 1400,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: ", we'll look into it." },
        _meta: { streamStartMs: 5000, chunkId: 4 },
      },
    });
    const replay = normalizer.apply({
      sessionId: "session-1",
      receivedAt: 1500,
      update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
    });

    const assistantMessages = replay.entries.filter(
      (entry): entry is AppServerThreadMessageEntry =>
        isMessageEntry(entry) && entry.role === "assistant",
    );
    const reasoningEntries = replay.entries.filter(isReasoningEntry);
    expect(assistantMessages.map((entry) => entry.text)).toEqual([
      "Whether it's Appimage or Snap, we'll look into it.",
    ]);
    expect(reasoningEntries).toHaveLength(1);
    expect(reasoningEntries[0]?.content).toEqual([
      "Checking packaging formats.",
      "Keep the phrasing concise.",
    ]);
  });

  it("does not coalesce consecutive rollout chunks across distinct streamStartMs", () => {
    const { store } = createTempRolloutStore();
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId: "session-stream-split",
      receivedAt: 1000,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "First response." },
        _meta: { streamStartMs: 1000, chunkId: 1 },
      },
    });
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId: "session-stream-split",
      receivedAt: 2000,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Second response." },
        _meta: { streamStartMs: 2000, chunkId: 1 },
      },
    });

    const replay = store.readReplay({
      backendId: "acp:grok",
      sessionId: "session-stream-split",
    });
    const assistantMessages = replay.entries.filter(
      (entry): entry is AppServerThreadMessageEntry =>
        isMessageEntry(entry) && entry.role === "assistant",
    );
    expect(assistantMessages.map((entry) => entry.text)).toEqual([
      "First response.",
      "Second response.",
    ]);
  });

  it("matches recorded interject-during-thought.json wire sequence across live, rollout reload, and session/load replay", () => {
    const { store } = createTempRolloutStore();
    const sessionId = "01a227a1-e697-7861-8f2e-054196212466";
    const promptText =
      "Compare 4 distinct keel designs for ocean cruising sailboats (full, fin, wing, bilge) in a concise bullet list, noting one trade-off for each. Do not use any tools.";
    const interjectText =
      "Also in one short sentence: does a catamaran have a keel?";
    const answerOne =
      "- **Full keel:** Tracks steadily offshore and shields the rudder, at the cost of extra drag and weaker windward performance.";
    const answerTwo =
      "Most cruising catamarans have no ballast keel; they use daggerboards, centerboards, or shallow fixed keels, or rely on the hulls alone.";

    // 1. Live turn + rollout persistence
    const liveNormalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    const liveSequence: Array<{ receivedAt: number; update: Record<string, unknown> }> = [
      {
        receivedAt: 1795961251647,
        update: { kind: "pwragent_user_prompt", prompt: promptText, turnId: "turn-keels" },
      },
      {
        receivedAt: 1795961253900,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Preparing a concise " },
          _meta: { streamStartMs: 1795961253872, chunkId: 1 },
        },
      },
      {
        receivedAt: 1795961254100,
        update: {
          kind: "pwragent_steered_user_prompt",
          messageId: "user:turn-keels:steer:1",
          prompt: interjectText,
          turnId: "turn-keels",
          createdAt: 1795961254100,
        },
      },
      {
        receivedAt: 1795961256000,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "bullet comparison of full, fin, wing, and bilge keel designs." },
          _meta: { streamStartMs: 1795961253872, chunkId: 2 },
        },
      },
      {
        receivedAt: 1795961260000,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerOne },
          _meta: { streamStartMs: 1795961253872, chunkId: 24 },
        },
      },
      {
        receivedAt: 1795961263412,
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 15960, output_tokens: 488, reasoning_tokens: 380 },
          signature: "sig-call-1",
        },
      },
      {
        receivedAt: 1795961265700,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "I will answer the user's brief question about whether a catamaran has a keel." },
          _meta: { streamStartMs: 1795961265613, chunkId: 1 },
        },
      },
      {
        receivedAt: 1795961272500,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerTwo },
          _meta: { streamStartMs: 1795961265613, chunkId: 12 },
        },
      },
      {
        receivedAt: 1795961273066,
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 648, output_tokens: 302, reasoning_tokens: 269 },
          signature: "sig-call-2",
        },
      },
      {
        receivedAt: 1795961273122,
        update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
      },
    ];
    for (const item of liveSequence) {
      store.appendUpdate({
        backendId: "acp:grok",
        sessionId,
        receivedAt: item.receivedAt,
        update: item.update,
      });
      liveNormalizer.apply({
        sessionId,
        receivedAt: item.receivedAt,
        update: item.update,
      });
    }
    const liveReplay = liveNormalizer.replay();
    const rolloutReplay = store.readReplay({ backendId: "acp:grok", sessionId });

    // 2. session/load replay sequence (frames 245-251 of interject-during-thought.json)
    const loadNormalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    const loadFrames: Array<{ receivedAt: number; update: Record<string, unknown> }> = [
      {
        receivedAt: 1795961251647,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: promptText },
          _meta: { isReplay: true, agentTimestampMs: 1795961251647, modelId: "grok-4.7", promptIndex: 0 },
        },
      },
      {
        receivedAt: 1795961259000,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Preparing a concise bullet comparison of full, fin, wing, and bilge keel designs." },
          _meta: { isReplay: true, streamStartMs: 1795961253872, chunkId: 23, agentTimestampMs: 1795961259000 },
        },
      },
      {
        receivedAt: 1795961263393,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerOne },
          _meta: { isReplay: true, streamStartMs: 1795961253872, chunkId: 131, agentTimestampMs: 1795961263393 },
        },
      },
      {
        receivedAt: 1795961263412,
        update: {
          sessionUpdate: "user_message_chunk",
          content: {
            type: "text",
            text:
              "The user sent a message while you were working:\n"
              + `<user_query>\n${interjectText}\n</user_query>\n`
              + "If the user is asking for a response, address the user first. After replying, complete any unfinished tasks from previous turns.",
            _meta: { displayText: interjectText },
          },
          _meta: { isReplay: true, agentTimestampMs: 1795961263412, modelId: "grok-4.7", interjection: true },
        },
      },
      {
        receivedAt: 1795961272482,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "I will answer the user's brief question about whether a catamaran has a keel." },
          _meta: { isReplay: true, streamStartMs: 1795961265613, chunkId: 11, agentTimestampMs: 1795961272482 },
        },
      },
      {
        receivedAt: 1795961273059,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerTwo },
          _meta: { isReplay: true, streamStartMs: 1795961265613, chunkId: 44, agentTimestampMs: 1795961273059 },
        },
      },
      {
        receivedAt: 1795961273122,
        update: {
          sessionUpdate: "turn_completed",
          stop_reason: "end_turn",
          _meta: { isReplay: true, agentTimestampMs: 1795961273122 },
        },
      },
    ];
    for (const frame of loadFrames) {
      loadNormalizer.apply({
        sessionId,
        receivedAt: frame.receivedAt,
        update: frame.update,
      });
    }
    const loadReplay = loadNormalizer.replay();

    for (const replay of [liveReplay, rolloutReplay, loadReplay]) {
      expect(
        replay.messages
          .filter((message) => message.role === "user")
          .map((message) => message.text),
      ).toEqual([promptText, interjectText]);
      expect(
        replay.messages
          .filter((message) => message.role === "assistant")
          .map((message) => message.text),
      ).toEqual([answerOne, answerTwo]);
      const reasoningEntries = replay.entries.filter((entry) => entry.type === "reasoning");
      expect(reasoningEntries.length).toBeGreaterThanOrEqual(2);
      expect(reasoningEntries.every((entry) => entry.status === "completed")).toBe(true);
    }
  });

  it("matches recorded interject-during-message.json wire sequence across live, rollout reload, and session/load replay", () => {
    const { store } = createTempRolloutStore();
    const sessionId = "01a227a0-8c3f-79d2-9b1f-3e084810d694";
    const promptText =
      "Write a numbered list of 5 concise facts about Pacific ocean currents, one sentence each. Do not use any tools.";
    const interjectText =
      "Also in one short sentence: which current warms Western Europe?";
    const answerOnePart1 = "1. The North Pacific Gyre is a huge clockwise loop driven mainly";
    const answerOnePart2 =
      " by trade winds and mid-latitude westerlies.\n5. The Antarctic Circumpolar Current flows east around Antarctica.";
    const answerTwo =
      "The North Atlantic Drift, the northeastward extension of the Gulf Stream, carries warm water toward Western Europe and keeps its winters milder.";

    // 1. Live sequence (interject sent on 4th agent_message_chunk)
    const liveNormalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    const liveSequence: Array<{ receivedAt: number; update: Record<string, unknown> }> = [
      {
        receivedAt: 1795961162998,
        update: { kind: "pwragent_user_prompt", prompt: promptText, turnId: "turn-currents" },
      },
      {
        receivedAt: 1795961168378,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Preparing five concise facts about Pacific ocean currents." },
          _meta: { streamStartMs: 1795961164918, chunkId: 8 },
        },
      },
      {
        receivedAt: 1795961169000,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerOnePart1 },
          _meta: { streamStartMs: 1795961164918, chunkId: 22 },
        },
      },
      {
        receivedAt: 1795961169100,
        update: {
          kind: "pwragent_steered_user_prompt",
          messageId: "user:turn-currents:steer:1",
          prompt: interjectText,
          turnId: "turn-currents",
          createdAt: 1795961169100,
        },
      },
      {
        receivedAt: 1795961171338,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerOnePart2 },
          _meta: { streamStartMs: 1795961164918, chunkId: 134 },
        },
      },
      {
        receivedAt: 1795961171345,
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 1448, output_tokens: 300 },
          signature: "sig-currents-1",
        },
      },
      {
        receivedAt: 1795961173224,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "I need to identify which current warms Western Europe in one short sentence." },
          _meta: { streamStartMs: 1795961173009, chunkId: 4 },
        },
      },
      {
        receivedAt: 1795961175440,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answerTwo },
          _meta: { streamStartMs: 1795961173009, chunkId: 30 },
        },
      },
      {
        receivedAt: 1795961175500,
        update: {
          sessionUpdate: "response_completed",
          usage: { input_tokens: 18537, output_tokens: 120 },
          signature: "sig-currents-2",
        },
      },
      {
        receivedAt: 1795961175541,
        update: { sessionUpdate: "turn_completed", stop_reason: "end_turn" },
      },
    ];
    for (const item of liveSequence) {
      store.appendUpdate({
        backendId: "acp:grok",
        sessionId,
        receivedAt: item.receivedAt,
        update: item.update,
      });
      liveNormalizer.apply({
        sessionId,
        receivedAt: item.receivedAt,
        update: item.update,
      });
    }
    const liveReplay = liveNormalizer.replay();
    const rolloutReplay = store.readReplay({ backendId: "acp:grok", sessionId });

    // Live and rollout reload must agree and never concatenate answerOnePart2 + answerTwo.
    const liveAssistantTexts = liveReplay.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text);
    const rolloutAssistantTexts = rolloutReplay.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text);
    expect(liveAssistantTexts).toEqual([answerOnePart1, answerOnePart2, answerTwo]);
    expect(rolloutAssistantTexts).toEqual(liveAssistantTexts);

    // 2. session/load replay sequence (frames 231-237 of interject-during-message.json)
    const loadNormalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961162998,
      update: {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: promptText },
        _meta: { isReplay: true, agentTimestampMs: 1795961162998, modelId: "grok-4.7", promptIndex: 0 },
      },
    });
    loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961168378,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Preparing five concise facts about Pacific ocean currents." },
        _meta: { isReplay: true, streamStartMs: 1795961164918, chunkId: 8, agentTimestampMs: 1795961168378 },
      },
    });
    loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961171338,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${answerOnePart1}${answerOnePart2}` },
        _meta: { isReplay: true, streamStartMs: 1795961164918, chunkId: 134, agentTimestampMs: 1795961171338 },
      },
    });
    loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961171346,
      update: {
        sessionUpdate: "user_message_chunk",
        content: {
          type: "text",
          text:
            "The user sent a message while you were working:\n"
            + `<user_query>\n${interjectText}\n</user_query>\n`
            + "If the user is asking for a response, address the user first. After replying, complete any unfinished tasks from previous turns.",
          _meta: { displayText: interjectText },
        },
        _meta: { isReplay: true, agentTimestampMs: 1795961171346, modelId: "grok-4.7", interjection: true },
      },
    });
    loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961173224,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "I need to identify which current warms Western Europe in one short sentence." },
        _meta: { isReplay: true, streamStartMs: 1795961173009, chunkId: 4, agentTimestampMs: 1795961173224 },
      },
    });
    loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961175440,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: answerTwo },
        _meta: { isReplay: true, streamStartMs: 1795961173009, chunkId: 30, agentTimestampMs: 1795961175440 },
      },
    });
    const loadReplay = loadNormalizer.apply({
      sessionId,
      receivedAt: 1795961175541,
      update: {
        sessionUpdate: "turn_completed",
        stop_reason: "end_turn",
        _meta: { isReplay: true, agentTimestampMs: 1795961175541 },
      },
    });

    expect(
      loadReplay.messages
        .filter((message) => message.role === "user")
        .map((message) => message.text),
    ).toEqual([promptText, interjectText]);
    expect(
      loadReplay.messages
        .filter((message) => message.role === "assistant")
        .map((message) => message.text),
    ).toEqual([`${answerOnePart1}${answerOnePart2}`, answerTwo]);
    expect(loadReplay.entries.filter((entry) => entry.type === "reasoning")).toHaveLength(2);
  });

  // Pinned MBT counterexample (seed -1913556781 / 405418556): a leading
  // whitespace-only `agent_thought_chunk` followed by text used to be dropped
  // live but coalesced into the rollout line, causing live vs reload divergence.
  it("matches live and rollout replay when a leading whitespace-only thought chunk precedes thought text", () => {
    const { store } = createTempRolloutStore();
    const normalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    const sessionId = "grok-mbt-ws";
    const turnId = "turn-1";
    normalizer.recordUserPrompt({
      sessionId,
      turnId,
      prompt: "Check this",
      receivedAt: 1_000,
    });
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_000,
      update: {
        kind: "pwragent_user_prompt",
        turnId,
        prompt: "Check this",
      },
    });
    for (const [index, text] of ["   ", "Inspecting layout"].entries()) {
      const update = {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text },
        _meta: { streamStartMs: 1_000 },
      };
      normalizer.apply({ sessionId, receivedAt: 1_100 + index * 10, update });
      store.appendUpdate({
        backendId: "acp:grok",
        sessionId,
        receivedAt: 1_100 + index * 10,
        update,
      });
    }
    const live = normalizer.recordTurnFinished(turnId, 1_500, "completed");
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_500,
      update: { kind: "turn_finished", turnId, status: "completed" },
    });
    store.flushAll();

    const reloaded = store.readReplay({
      backendId: "acp:grok",
      sessionId,
    });
    expect(
      reloaded?.entries.filter(isReasoningEntry).map((entry) => entry.content),
    ).toEqual(live.entries.filter(isReasoningEntry).map((entry) => entry.content));
    expect(live.entries.filter(isReasoningEntry).map((entry) => entry.content)).toEqual([
      ["Inspecting layout"],
    ]);
  });

  // Pinned MBT counterexample (seed 2022284929): consecutive thought chunks
  // starting with Markdown headings (`**Step**\nDetail`) inserted `\n\n` live
  // via `appendAcpTranscriptChunk(..., "commentary")` while rollout coalescing
  // concatenated raw text, causing live vs reload divergence.
  it("preserves Markdown heading paragraph separation across live and coalesced rollout thought chunks", () => {
    const { store } = createTempRolloutStore();
    const normalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:grok"),
    );
    const sessionId = "grok-mbt-md";
    const turnId = "turn-1";
    normalizer.recordUserPrompt({
      sessionId,
      turnId,
      prompt: "Check steps",
      receivedAt: 1_000,
    });
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_000,
      update: {
        kind: "pwragent_user_prompt",
        turnId,
        prompt: "Check steps",
      },
    });
    for (const [index, text] of ["**Step 1**\nFirst detail", "**Step 2**\nSecond detail"].entries()) {
      const update = {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text },
        _meta: { streamStartMs: 1_000 },
      };
      normalizer.apply({ sessionId, receivedAt: 1_100 + index * 10, update });
      store.appendUpdate({
        backendId: "acp:grok",
        sessionId,
        receivedAt: 1_100 + index * 10,
        update,
      });
    }
    const live = normalizer.recordTurnFinished(turnId, 1_500, "completed");
    store.appendUpdate({
      backendId: "acp:grok",
      sessionId,
      receivedAt: 1_500,
      update: { kind: "turn_finished", turnId, status: "completed" },
    });
    store.flushAll();

    const reloaded = store.readReplay({
      backendId: "acp:grok",
      sessionId,
    });
    expect(
      reloaded?.entries.filter(isReasoningEntry).map((entry) => entry.content),
    ).toEqual(live.entries.filter(isReasoningEntry).map((entry) => entry.content));
    expect(live.entries.filter(isReasoningEntry).map((entry) => entry.content)).toEqual([
      ["**Step 1**\nFirst detail\n\n**Step 2**\nSecond detail"],
    ]);
  });
});
