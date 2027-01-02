import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  AntigravityBrainTranscriptReader,
  analyzeAntigravityRolloutRecords,
  extractAntigravityUserInputParts,
  normalizeAntigravityBrainSteps,
  parseAntigravityBrainStepLine,
} from "../acp/antigravity-brain-transcript";
import { sameAcpVisibleHistory } from "../acp/acp-history-parity";
import type { AcpRolloutRecord } from "../acp/acp-rollout-store";
import {
  AcpSessionReplayNormalizer,
  acpSessionReplayNormalizerOptions,
  inferAcpReplayTurns,
  readAcpReplayPromptIdentity,
  type AcpReplayTurnOutcome,
} from "../acp/acp-session-normalizer";
import { mergeAcpSyntheticHistory } from "../acp/acp-workspace-history";

type GeneratedTool =
  | { kind: "run_command"; cmd: string; summary?: string; exitCode: number; output: string }
  | { kind: "read_file"; file: string; startLine: number; endLine: number; output: string }
  | { kind: "edit_file"; file: string; line: number; oldText: string; newText: string }
  | { kind: "write_file"; file: string; content: string };

type GeneratedTurn = {
  prompt: string;
  steer?: string;
  thinking?: string;
  tools: GeneratedTool[];
  answer: string;
  interleaveSystemMessage: boolean;
  includeCheckpoint: boolean;
  syntheticAfter?: string;
};

const safeTextArb = fc
  .stringMatching(/^[A-Za-z0-9 _.,:;!?-]{2,36}$/)
  .filter((s) => s.trim().length > 0 && !s.includes("[Local image:") && !s.includes("<"));

const generatedToolArb: fc.Arbitrary<GeneratedTool> = fc.oneof(
  fc.record({
    kind: fc.constant("run_command" as const),
    cmd: fc.stringMatching(/^echo [a-z0-9_-]{1,16}$/),
    summary: fc.option(fc.stringMatching(/^[A-Z][a-z ]{3,20}$/), { nil: undefined }),
    exitCode: fc.constantFrom(0, 1),
    output: safeTextArb,
  }),
  fc.record({
    kind: fc.constant("read_file" as const),
    file: fc.stringMatching(/^src\/[a-z]{2,10}\.ts$/),
    startLine: fc.integer({ min: 1, max: 50 }),
    endLine: fc.integer({ min: 51, max: 120 }),
    output: safeTextArb,
  }),
  fc.record({
    kind: fc.constant("edit_file" as const),
    file: fc.stringMatching(/^src\/[a-z]{2,10}\.ts$/),
    line: fc.integer({ min: 1, max: 500 }),
    oldText: fc.constant("const before = 1;\n"),
    newText: fc.constant("const after = 2;\n"),
  }),
  fc.record({
    kind: fc.constant("write_file" as const),
    file: fc.stringMatching(/^src\/new_[a-z]{2,8}\.ts$/),
    content: fc.constant("export const created = true;\n"),
  }),
);

const generatedTurnArb: fc.Arbitrary<GeneratedTurn> = fc.record({
  prompt: safeTextArb,
  steer: fc.option(safeTextArb, { nil: undefined }),
  thinking: fc.option(safeTextArb, { nil: undefined }),
  tools: fc.array(generatedToolArb, { minLength: 0, maxLength: 3 }),
  answer: safeTextArb,
  interleaveSystemMessage: fc.boolean(),
  includeCheckpoint: fc.boolean(),
  syntheticAfter: fc.option(safeTextArb, { nil: undefined }),
});

function buildPairedFixtures(turns: readonly GeneratedTurn[], cwd: string) {
  const baseAt = 1_798_500_000_250;
  const rolloutRecords: AcpRolloutRecord[] = [];
  const brainObjects: Record<string, unknown>[] = [];
  const acpFrames: Record<string, unknown>[] = [];
  let stepIndex = 0;
  let toolSeq = 0;

  for (const [turnIdx, turn] of turns.entries()) {
    const turnId = `prop-turn-${turnIdx}`;
    const turnAt = baseAt + turnIdx * 30_000;
    const promptText = `T${turnIdx}: ${turn.prompt}`;
    const steerText = turn.steer ? `T${turnIdx}-steer: ${turn.steer}` : undefined;

    rolloutRecords.push({
      type: "update",
      receivedAt: turnAt,
      update: {
        kind: "pwragent_user_prompt",
        turnId,
        prompt: promptText,
        pwragentAntigravityProviderHistory: true,
      },
    });
    brainObjects.push({
      step_index: stepIndex++,
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(Math.floor(turnAt / 1000) * 1000).toISOString(),
      content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    });
    acpFrames.push({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: promptText },
    });

    if (steerText) {
      rolloutRecords.push({
        type: "update",
        receivedAt: turnAt + 2_000,
        update: {
          kind: "pwragent_steered_user_prompt",
          turnId,
          messageId: `user:${turnId}:steer:1`,
          prompt: steerText,
          pwragentAntigravityProviderHistory: true,
        },
      });
      brainObjects.push({
        step_index: stepIndex++,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(turnAt + 2_000).toISOString(),
        content: `<USER_REQUEST>\n${steerText}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
      });
      acpFrames.push({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: steerText },
      });
    }

    if (turn.tools.length > 0) {
      const toolCalls = turn.tools.map((tool) => {
        switch (tool.kind) {
          case "run_command":
            return {
              name: "run_command",
              args: { CommandLine: tool.cmd, ...(tool.summary ? { toolSummary: tool.summary } : {}) },
            };
          case "read_file":
            return {
              name: "read_file",
              args: { Path: `${cwd}/${tool.file}`, StartLine: tool.startLine, EndLine: tool.endLine },
            };
          case "edit_file":
            return {
              name: "edit_file",
              args: { Path: `${cwd}/${tool.file}`, Target: tool.oldText, Replacement: tool.newText },
            };
          case "write_file":
            return {
              name: "write_file",
              args: { Path: `${cwd}/${tool.file}`, Content: tool.content, Overwrite: true },
            };
        }
      });
      brainObjects.push({
        step_index: stepIndex++,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(turnAt + 3_000).toISOString(),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
        tool_calls: toolCalls,
      });
      if (turn.thinking) {
        acpFrames.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: turn.thinking } });
      }
      const callIds: string[] = [];
      for (const [idx, tool] of turn.tools.entries()) {
        const callId = `acp-call-${toolSeq++}`;
        callIds.push(callId);
        const args = toolCalls[idx]!.args;
        if (tool.kind === "run_command") {
          acpFrames.push({
            sessionUpdate: "tool_call", toolCallId: callId, name: "run_command", kind: "execute",
            title: tool.cmd, rawInput: args, status: "in_progress",
          });
        } else if (tool.kind === "read_file") {
          acpFrames.push({
            sessionUpdate: "tool_call", toolCallId: callId, name: "read_file", kind: "read",
            title: `File ${cwd}/${tool.file}`, locations: [{ path: `${cwd}/${tool.file}` }],
            rawInput: args, status: "in_progress",
          });
        } else {
          acpFrames.push({
            sessionUpdate: "tool_call", toolCallId: callId, name: tool.kind, kind: "edit",
            title: `File ${cwd}/${tool.file}`, locations: [{ path: `${cwd}/${tool.file}` }],
            rawInput: args, status: "in_progress",
          });
        }
      }
      for (const [idx, tool] of turn.tools.entries()) {
        if (idx === 0 && turn.interleaveSystemMessage) {
          brainObjects.push({
            step_index: stepIndex++,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            created_at: new Date(turnAt + 3_500).toISOString(),
            content: "<SYSTEM_MESSAGE>interleaved notice</SYSTEM_MESSAGE>",
          });
        }
        const callId = callIds[idx]!;
        const args = toolCalls[idx]!.args;
        if (tool.kind === "run_command") {
          const outText = `Command exited with code ${tool.exitCode}.\n\nCommand output:\n${tool.output}`;
          brainObjects.push({
            step_index: stepIndex++,
            type: "GENERIC",
            status: "DONE",
            exit_code: tool.exitCode,
            created_at: new Date(turnAt + 4_000 + idx * 100).toISOString(),
            content: `Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\n${outText}`,
          });
          acpFrames.push({
            sessionUpdate: "tool_call_update", toolCallId: callId, name: "run_command", kind: "execute",
            title: tool.cmd, rawInput: args, status: tool.exitCode === 0 ? "completed" : "failed",
            exitCode: tool.exitCode,
            content: [{ type: "content", content: { type: "text", text: outText } }],
          });
        } else if (tool.kind === "read_file") {
          brainObjects.push({
            step_index: stepIndex++,
            type: "GENERIC",
            status: "DONE",
            created_at: new Date(turnAt + 4_000 + idx * 100).toISOString(),
            content: `Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\n${tool.output}`,
          });
          acpFrames.push({
            sessionUpdate: "tool_call_update", toolCallId: callId, name: "read_file", kind: "read",
            title: `File ${cwd}/${tool.file}`, locations: [{ path: `${cwd}/${tool.file}` }],
            rawInput: args, status: "completed",
            content: [{ type: "content", content: { type: "text", text: tool.output } }],
          });
        } else if (tool.kind === "edit_file") {
          brainObjects.push({
            step_index: stepIndex++,
            type: "GENERIC",
            status: "DONE",
            created_at: new Date(turnAt + 4_000 + idx * 100).toISOString(),
            content: `Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\nMade 1 replacement in ${cwd}/${tool.file} starting at line ${tool.line} (+1/-1 lines).`,
          });
          acpFrames.push({
            sessionUpdate: "tool_call_update", toolCallId: callId, name: "edit_file", kind: "edit",
            title: `File ${cwd}/${tool.file}`, locations: [{ path: `${cwd}/${tool.file}` }],
            rawInput: args, status: "completed",
            content: [{
              type: "diff",
              path: `${cwd}/${tool.file}`,
              oldText: tool.oldText,
              newText: tool.newText,
              _meta: { pwragentWindowStartLine: tool.line },
            }],
          });
        } else {
          brainObjects.push({
            step_index: stepIndex++,
            type: "GENERIC",
            status: "DONE",
            created_at: new Date(turnAt + 4_000 + idx * 100).toISOString(),
            content: "Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\nCreated file.",
          });
          acpFrames.push({
            sessionUpdate: "tool_call_update", toolCallId: callId, name: "write_file", kind: "edit",
            title: `File ${cwd}/${tool.file}`, locations: [{ path: `${cwd}/${tool.file}` }],
            rawInput: args, status: "completed",
            content: [{ type: "diff", path: `${cwd}/${tool.file}`, oldText: null, newText: tool.content }],
          });
        }
      }
      brainObjects.push({
        step_index: stepIndex++,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(turnAt + 6_000).toISOString(),
        content: turn.answer,
      });
      acpFrames.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.answer } });
    } else {
      brainObjects.push({
        step_index: stepIndex++,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(turnAt + 5_000).toISOString(),
        ...(turn.thinking ? { thinking: turn.thinking } : {}),
        content: turn.answer,
      });
      if (turn.thinking) {
        acpFrames.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: turn.thinking } });
      }
      acpFrames.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: turn.answer } });
    }

    rolloutRecords.push({
      type: "update",
      receivedAt: turnAt + 7_000,
      update: { kind: "turn_finished", turnId, pwragentHadAssistantOutput: true },
    });

    if (turn.includeCheckpoint) {
      brainObjects.push({
        step_index: stepIndex++,
        type: "CHECKPOINT",
        status: "DONE",
        created_at: new Date(turnAt + 8_000).toISOString(),
        content: "# Resuming from a compaction",
      });
    }

    if (turn.syntheticAfter) {
      rolloutRecords.push({
        type: "update",
        receivedAt: turnAt + 12_000,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: `synthetic:${turnIdx}`,
          content: { type: "text", text: turn.syntheticAfter },
          _meta: { pwragentSynthetic: true, source: "task-monitor" },
        },
      });
    }
  }

  return { rolloutRecords, brainObjects, acpFrames };
}

function mbtRunCount(defaultRuns: number): number {
  const parsed = Number.parseInt(process.env.MBT_RUNS ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : defaultRuns;
}

function assertPairedTurnsParity(turns: readonly GeneratedTurn[]): void {
  const cwd = "/repo/prop";
  const sessionId = "prop-session";
  const { rolloutRecords, brainObjects, acpFrames } = buildPairedFixtures(turns, cwd);
  const steps = brainObjects.map((obj, idx) => {
    const parsed = parseAntigravityBrainStepLine(JSON.stringify(obj), idx * 64);
    expect(parsed.recognized).toBe(true);
    return parsed.recognized ? parsed.step : (() => { throw new Error("unreachable"); })();
  });
  const overlay = analyzeAntigravityRolloutRecords(rolloutRecords);
  const brainReplay = normalizeAntigravityBrainSteps({
    sessionId,
    steps,
    overlay,
    cwd,
    threadStatus: "idle",
    includesStartOfFile: true,
    includesEndOfFile: true,
  }).replay;

  // Reference ACP session/load oracle
  const reloadAt = 1_799_000_000_000;
  const acpNorm = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", cwd));
  const prompts = rolloutRecords.flatMap((record) => {
    const identity = readAcpReplayPromptIdentity(record);
    return identity ? [identity] : [];
  });
  const outcomes = new Map<string, AcpReplayTurnOutcome>();
  for (const rec of rolloutRecords) {
    if (rec.update.kind === "turn_finished" && typeof rec.update.turnId === "string") {
      outcomes.set(rec.update.turnId, { status: "completed", completedAt: rec.receivedAt });
    }
  }
  acpNorm.beginProviderPromptReplay(prompts, true, outcomes);
  for (const update of acpFrames) {
    acpNorm.apply({ sessionId, receivedAt: reloadAt, update });
  }
  acpNorm.endProviderPromptReplay(undefined);
  const localNorm = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", cwd));
  for (const record of overlay.localUpdates) {
    localNorm.apply({ sessionId, receivedAt: record.receivedAt, update: record.update });
  }
  acpNorm.mergeLocalAntigravityHistory(localNorm.replay(), outcomes);
  const synNorm = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", cwd));
  for (const record of overlay.syntheticRecords) {
    synNorm.apply({ sessionId, receivedAt: record.receivedAt, update: record.update });
  }
  const acpReplay = inferAcpReplayTurns(
    mergeAcpSyntheticHistory({ ...acpNorm.replay(), threadStatus: "idle" }, synNorm.replay()),
  );

  const stripVolatileActivityDetailIds = (replay: typeof brainReplay) => ({
    ...replay,
    entries: replay.entries.map((entry) =>
      entry.type === "activity"
        ? {
            ...entry,
            details: entry.details.map((detail) => ({ ...detail, id: "<detail-id>" })),
          }
        : entry,
    ),
  });
  expect(
    sameAcpVisibleHistory(
      stripVolatileActivityDetailIds(acpReplay),
      stripVolatileActivityDetailIds(brainReplay),
    ),
  ).toBe(true);

  // Unique entry IDs and globally non-decreasing timestamps
  const seenIds = new Set<string>();
  let prevAt: number | undefined;
  for (const entry of brainReplay.entries) {
    expect(seenIds.has(entry.id)).toBe(false);
    seenIds.add(entry.id);
    if (typeof entry.createdAt === "number") {
      if (prevAt !== undefined) {
        expect(entry.createdAt).toBeGreaterThanOrEqual(prevAt);
      }
      prevAt = entry.createdAt;
    }
  }
}

async function assertBoundedPageWalk(
  root: string,
  turnCount: number,
  pageLimit: number,
  includeSynthetic: boolean,
): Promise<void> {
  const sessionId = `sess-${turnCount}-${pageLimit}-${includeSynthetic ? 1 : 0}`;
  const logsDir = path.join(root, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  const baseAt = 1_798_600_000_000;
  const rolloutRecords: AcpRolloutRecord[] = [];
  const lines: string[] = [];
  let stepIdx = 0;
  for (let t = 0; t < turnCount; t += 1) {
    const at = baseAt + t * 10_000;
    const turnId = `turn-${t}`;
    rolloutRecords.push(
      {
        type: "update",
        receivedAt: at,
        update: {
          kind: "pwragent_user_prompt",
          turnId,
          prompt: `Turn ${t} prompt`,
          pwragentAntigravityProviderHistory: true,
        },
      },
      {
        type: "update",
        receivedAt: at + 3_000,
        update: { kind: "turn_finished", turnId, pwragentHadAssistantOutput: true },
      },
    );
    lines.push(JSON.stringify({
      step_index: stepIdx++,
      type: "USER_INPUT",
      status: "DONE",
      created_at: new Date(at).toISOString(),
      content: `<USER_REQUEST>\nTurn ${t} prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
    }));
    lines.push(JSON.stringify({
      step_index: stepIdx++,
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: new Date(at + 1_000).toISOString(),
      content: `Turn ${t} answer`,
    }));
    if (includeSynthetic && t % 3 === 1) {
      rolloutRecords.push({
        type: "update",
        receivedAt: at + 5_000,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: `syn-${t}`,
          content: { type: "text", text: `Synthetic after ${t}` },
          _meta: { pwragentSynthetic: true, source: "task-monitor" },
        },
      });
    }
  }
  await fs.writeFile(path.join(logsDir, "transcript_full.jsonl"), lines.join("\n") + "\n", "utf8");

  const reader = new AntigravityBrainTranscriptReader();
  const full = await reader.readPage({
    sessionId,
    protocolSessionId: sessionId,
    rolloutRecords,
    overlayCut: "cut-0",
    threadStatus: "idle",
    homeDir: root,
  });
  expect(full).toBeDefined();

  const pagedReader = new AntigravityBrainTranscriptReader();
  const pages: AppServerThreadEntry[][] = [];
  let before: string | undefined;
  let iterations = 0;
  do {
    iterations += 1;
    const page = await pagedReader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords,
      overlayCut: "cut-0",
      threadStatus: "idle",
      homeDir: root,
      limit: pageLimit,
      before,
    });
    expect(page).toBeDefined();
    pages.unshift(page!.replay.entries);
    before = page!.replay.pagination.hasPreviousPage
      ? page!.replay.pagination.previousCursor
      : undefined;
  } while (before !== undefined && iterations <= turnCount + 2);

  expect(before).toBeUndefined();
  expect(pages.flat()).toEqual(full!.replay.entries);
}

describe("antigravity brain transcript properties", () => {
  // Pinned counterexample: trailing whitespace in tool output must not be trimmed.
  it("preserves trailing whitespace in tool output parity", () => {
    assertPairedTurnsParity([
      {
        prompt: ".,",
        tools: [{ kind: "read_file", file: "src/aa.ts", startLine: 1, endLine: 51, output: "! " }],
        answer: ";.",
        interleaveSystemMessage: false,
        includeCheckpoint: false,
      },
    ]);
  });

  // Pinned counterexample: trailing whitespace in steered user prompts must not be trimmed.
  it("preserves trailing whitespace in steered prompt parity", () => {
    assertPairedTurnsParity([
      {
        prompt: "_.",
        steer: "? ",
        tools: [],
        answer: "!,",
        interleaveSystemMessage: false,
        includeCheckpoint: false,
      },
    ]);
  });

  // Pinned counterexample: turnless synthetic overlay after a turn must not drop entries during bounded pagination.
  it("preserves full turn entries when paging with a turnless synthetic overlay", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-brain-page-pinned-"));
    try {
      await assertBoundedPageWalk(root, 2, 1, true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("preserves exact visible history parity with ACP session/load, monotonic timestamps, and unique entry IDs", () => {
    fc.assert(
      fc.property(
        fc.array(generatedTurnArb, { minLength: 1, maxLength: 6, size: "max" }),
        (turns) => {
          assertPairedTurnsParity(turns);
        },
      ),
      { numRuns: mbtRunCount(25) },
    );
  });

  it("extractAntigravityUserInputParts preserves user text and splits inline image annotations", () => {
    fc.assert(
      fc.property(
        safeTextArb,
        fc.array(fc.stringMatching(/^[a-z0-9_-]{1,12}\.png$/), { minLength: 0, maxLength: 4 }),
        (userText, images) => {
          const suffix = images.map((name) => `[Local image: ${name}]`).join("");
          const wrapped = `<USER_REQUEST>\n${userText}${suffix}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;
          const extracted = extractAntigravityUserInputParts(wrapped);
          expect(extracted.primaryText).toBe(userText);
          expect(extracted.annotations).toEqual(images.map((name) => `[Local image: ${name}]`));
        },
      ),
      { numRuns: mbtRunCount(50) },
    );
  });

  it("bounded page walking reproduces the exact full transcript across turn counts and page sizes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-brain-page-prop-"));
    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 1, max: 14 }),
          fc.integer({ min: 1, max: 6 }),
          fc.boolean(),
          async (turnCount, pageLimit, includeSynthetic) => {
            await assertBoundedPageWalk(root, turnCount, pageLimit, includeSynthetic);
          },
        ),
        { numRuns: mbtRunCount(5) },
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
