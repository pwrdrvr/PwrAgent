import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import {
  AntigravityBrainTranscriptReader,
  analyzeAntigravityRolloutRecords,
  extractAntigravityUserInputParts,
  normalizeAntigravityBrainSteps,
  parseAntigravityBrainStepLine,
  resolveDefaultAntigravityBrainHomeDir,
} from "../acp/antigravity-brain-transcript";
import { sameAcpVisibleHistory } from "../acp/acp-history-parity";
import { AcpRolloutStore, type AcpRolloutRecord } from "../acp/acp-rollout-store";
import {
  AcpSessionReplayNormalizer,
  acpReplayPromptTextDigest,
  acpSessionReplayNormalizerOptions,
  inferAcpReplayTurns,
  readAcpReplayPromptIdentity,
  type AcpReplayTurnOutcome,
} from "../acp/acp-session-normalizer";
import {
  ACP_SYNTHETIC_ARCHIVE_POSITIONS,
  ACP_WORKSPACE_HANDOFF_RECORD,
  ACP_WORKSPACE_HISTORY_URI,
} from "../acp/acp-workspace-history";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { AcpBackendAdapter } from "../app-server/acp-backend-adapter";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
} from "./helpers/backend-registry-fixture";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function writeBrainTranscript(
  homeDir: string,
  protocolSessionId: string,
  lines: ReadonlyArray<Record<string, unknown> | string>,
): Promise<string> {
  const logsDir = path.join(
    homeDir,
    ".gemini",
    "antigravity-cli",
    "brain",
    protocolSessionId,
    ".system_generated",
    "logs",
  );
  await fs.mkdir(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "transcript_full.jsonl");
  const content = lines
    .map((line) => (typeof line === "string" ? line : JSON.stringify(line)))
    .join("\n") + "\n";
  await fs.writeFile(filePath, content, "utf8");
  return filePath;
}

function makeAntigravityAgent(overrides?: {
  args?: string[];
  env?: Record<string, string>;
  version?: string;
}) {
  const base = createKimiAgentRecord("acp:antigravity", {
    schemaVersion: 1,
    status: "discovered",
    source: "initialize",
    discoveredAt: 1,
    agentCapabilities: { loadSession: true },
  });
  return {
    ...base,
    registryId: "antigravity",
    name: "Antigravity",
    version: overrides?.version ?? "1.6.5",
    launchDescriptor: {
      ...base.launchDescriptor!,
      registryId: "antigravity",
      command: "agy",
      args: overrides?.args ?? ["acp", "--process-per-session"],
      env: overrides?.env ?? {},
    },
  };
}

function makeSession(overrides: Partial<AcpSessionMetadata> & { sessionId: string }): AcpSessionMetadata {
  return {
    backendId: "acp:antigravity",
    title: "Antigravity Thread",
    cwd: "/repo/worktree",
    executionMode: "default",
    status: "idle",
    createdAt: 1_798_000_000_000,
    updatedAt: 1_798_000_060_000,
    hasConversationHistory: true,
    ...overrides,
  };
}

function buildUserRequestEnvelope(text: string): string {
  return `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T10:00:00-05:00.\n</ADDITIONAL_METADATA>`;
}

describe("antigravity brain transcript hydration", () => {
  it("extracts <USER_REQUEST>, literal closing tags, workspace history, and inline image annotations", () => {
    const wrapped = [
      "<USER_REQUEST>",
      "Please check </USER_REQUEST> inside prose.",
      "```md",
      "[Local image: inside-fence.png]",
      "```",
      "Look at these:[Local image: a.png][Local image: b.png]",
      `Content of ${ACP_WORKSPACE_HISTORY_URI}:`,
      "[{\"role\":\"user\",\"text\":\"old\"}]",
      "</USER_REQUEST>",
      "<ADDITIONAL_METADATA>",
      "The current local time is: 2026-12-01T10:00:00-05:00.",
      "</ADDITIONAL_METADATA>",
      "<USER_SETTINGS_CHANGE>",
      "Model changed",
      "</USER_SETTINGS_CHANGE>",
    ].join("\n");

    const extracted = extractAntigravityUserInputParts(wrapped);
    expect(extracted.primaryText).toBe(
      "Please check </USER_REQUEST> inside prose.\n```md\n[Local image: inside-fence.png]\n```\nLook at these:",
    );
    expect(extracted.annotations).toEqual([
      "[Local image: a.png]",
      "[Local image: b.png]",
    ]);
  });

  it("rejects non-default --app_data_dir, --gemini-dir, and custom storage env vars", () => {
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp", "--app_data_dir", "custom"], env: {} },
      homeDir: "/Users/test",
    })).toBeUndefined();
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp", "--app_data_dir=custom"], env: {} },
      homeDir: "/Users/test",
    })).toBeUndefined();
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp", "--gemini-dir", "/tmp/alt"], env: {} },
      homeDir: "/Users/test",
    })).toBeUndefined();
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp"], env: { GEMINI_HOME: "/tmp/alt" } },
      homeDir: "/Users/test",
    })).toBeUndefined();
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp"], env: { HOME: "/tmp/other-home" } },
      homeDir: "/Users/test",
    })).toBeUndefined();
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp", "--process-per-session"], env: {} },
      homeDir: "/Users/test",
    })).toBe("/Users/test");
    // Inherited env vars pointing at the exact default storage dir must still
    // use brain hydration (e.g. dev/PwrAgent launched inside an Antigravity shell).
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp", "--process-per-session"], env: {} },
      processEnv: {
        HOME: "/Users/test",
        ANTIGRAVITY_APP_DATA_DIR: "/Users/test/.gemini/antigravity-cli",
        GEMINI_HOME: "/Users/test/.gemini",
      },
    })).toBe("/Users/test");
    expect(resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor: { args: ["acp", "--process-per-session"], env: {} },
      processEnv: {
        HOME: "/Users/test",
        ANTIGRAVITY_APP_DATA_DIR: "/tmp/custom-agy-data",
      },
    })).toBeUndefined();
  });

  it("matches ACP session/load replay across prompts, attachments, thinking, tools, diffs, subagents, schedules, and overlays", () => {
    const sessionId = "parity-session-1";
    const cwd = "/repo/worktree";
    const t0 = 1_798_100_000_750;
    const t1 = 1_798_100_030_400;
    const imageUrl = "pwragent-image://file/file%3A%2F%2F%2Ftmp%2Fassets%2Fshot.png";

    const rolloutRecords: AcpRolloutRecord[] = [
      {
        type: "update",
        receivedAt: t0,
        update: {
          kind: "pwragent_user_prompt",
          turnId: "turn-1",
          prompt: "Inspect and fix the bug",
          parts: [
            { type: "text", text: "Inspect and fix the bug" },
            { type: "image", alt: "shot.png", url: imageUrl },
          ],
          pwragentAntigravityProviderHistory: true,
        },
      },
      {
        type: "update",
        receivedAt: t0 + 8_000,
        update: {
          kind: "turn_finished",
          turnId: "turn-1",
          pwragentHadAssistantOutput: true,
        },
      },
      {
        type: "update",
        receivedAt: t1,
        update: {
          kind: "pwragent_user_prompt",
          turnId: "turn-2",
          prompt: "Run tests and spawn helper",
          pwragentAntigravityProviderHistory: true,
        },
      },
      {
        type: "update",
        receivedAt: t1 + 2_000,
        update: {
          kind: "pwragent_steered_user_prompt",
          turnId: "turn-2",
          messageId: "user:turn-2:steer:1",
          prompt: "Also schedule a check-in",
          pwragentAntigravityProviderHistory: true,
        },
      },
      {
        type: "update",
        receivedAt: t1 + 15_000,
        update: {
          kind: "turn_finished",
          turnId: "turn-2",
          pwragentHadAssistantOutput: true,
        },
      },
      {
        type: "update",
        receivedAt: t1 + 20_000,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "monitor-done-1",
          content: { type: "text", text: "Job Monitor finished cleanly." },
          _meta: { pwragentSynthetic: true, source: "task-monitor" },
        },
      },
    ];

    // 1. Build brain transcript steps
    const rawBrainLines: Record<string, unknown>[] = [
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(Math.floor(t0 / 1000) * 1000).toISOString(),
        content: buildUserRequestEnvelope("Inspect and fix the bug[Local image: shot.png]"),
        media: [{ mime_type: "image/png", uri: "/tmp/brain/parity-session-1/.user_uploaded/uploaded_1.png" }],
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(t0 + 1_000).toISOString(),
        thinking: "Let me read the file and apply the fix.",
        tool_calls: [
          { name: "read_file", args: { Path: `${cwd}/src/app.ts`, StartLine: 10, EndLine: 20 } },
          { name: "edit_file", args: { Path: `${cwd}/src/app.ts`, Target: "const x = 1;\n", Replacement: "const x = 2;\n" } },
          { name: "write_file", args: { Path: `${cwd}/src/new.ts`, Content: "export const ok = true;\n", Overwrite: true } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t0 + 2_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:01-05:00\nCompleted At: 2026-12-01T10:00:02-05:00\nShowing lines 10-20 of 50\nconst x = 1;",
      },
      // Interleaved SYSTEM_MESSAGE must not disrupt tool pairing!
      {
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(t0 + 2_500).toISOString(),
        content: "<SYSTEM_MESSAGE>background notification</SYSTEM_MESSAGE>",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t0 + 3_000).toISOString(),
        content: `Created At: 2026-12-01T10:00:02-05:00\nCompleted At: 2026-12-01T10:00:03-05:00\nMade 1 replacement in ${cwd}/src/app.ts starting at line 12 (+1/-1 lines).`,
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t0 + 4_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:03-05:00\nCompleted At: 2026-12-01T10:00:04-05:00\nCreated file.",
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(t0 + 6_000).toISOString(),
        content: "Fixed `src/app.ts` and created `src/new.ts`.",
      },
      // Compaction checkpoint & transient retry error ignored on replay
      {
        step_index: 7,
        source: "SYSTEM",
        type: "CHECKPOINT",
        status: "DONE",
        created_at: new Date(t0 + 9_000).toISOString(),
        content: "# Resuming from a compaction",
      },
      {
        step_index: 8,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "DONE",
        created_at: new Date(t0 + 9_500).toISOString(),
        error: "API error (attempt 1): timeout",
      },
      {
        step_index: 9,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(Math.floor(t1 / 1000) * 1000).toISOString(),
        content: buildUserRequestEnvelope("Run tests and spawn helper"),
      },
      {
        step_index: 10,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(t1 + 2_000).toISOString(),
        content: buildUserRequestEnvelope("Also schedule a check-in"),
      },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(t1 + 3_000).toISOString(),
        tool_calls: [
          { name: "run_command", args: { CommandLine: "pnpm test", toolSummary: "Unit test run", WaitMsBeforeAsync: 5000 } },
          { name: "invoke_subagent", args: { Role: "Audit Helper", TypeName: "research", Prompt: "Check edge cases" } },
          { name: "schedule", args: { DurationSeconds: 120, Prompt: "Check CI" } },
          { name: "mcp_pwragent_call_pwragent_tool", args: { toolName: "list_ci_runs", arguments: { limit: 5 }, toolSummary: "List CI runs" } },
          { name: "call_mcp_tool", args: { ServerName: "pwragent", ToolName: "get_pull_request", Arguments: { number: 42 } } },
        ],
      },
      {
        step_index: 12,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t1 + 5_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:34-05:00\nCompleted At: 2026-12-01T10:00:35-05:00\nCommand exited with code 0.\n\nCommand output:\nAll passed",
      },
      {
        step_index: 13,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t1 + 6_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:35-05:00\nCompleted At: 2026-12-01T10:00:36-05:00\nCreated the following subagent: {\"conversationId\":\"11111111-1111-4111-8111-111111111111\"}",
      },
      {
        step_index: 14,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t1 + 7_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:36-05:00\nCompleted At: 2026-12-01T10:00:37-05:00\nScheduled.",
      },
      {
        step_index: 15,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t1 + 8_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:37-05:00\nCompleted At: 2026-12-01T10:00:38-05:00\n{\"runs\":[]}",
      },
      {
        step_index: 16,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: new Date(t1 + 9_000).toISOString(),
        content: "Created At: 2026-12-01T10:00:38-05:00\nCompleted At: 2026-12-01T10:00:39-05:00\n{\"pr\":42}",
      },
      {
        step_index: 17,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(t1 + 12_000).toISOString(),
        content: "Tests passed, helper launched, check-in scheduled.",
      },
    ];

    const parsedSteps = rawBrainLines.map((line, index) => {
      const parsed = parseAntigravityBrainStepLine(JSON.stringify(line), index * 100);
      expect(parsed.recognized).toBe(true);
      return parsed.recognized ? parsed.step : (() => { throw new Error("unreachable"); })();
    });

    const overlay = analyzeAntigravityRolloutRecords(rolloutRecords);
    const brainReplay = normalizeAntigravityBrainSteps({
      sessionId,
      steps: parsedSteps,
      overlay,
      cwd,
      threadStatus: "idle",
      canonicalConversationDir: "/tmp/brain/parity-session-1",
      includesStartOfFile: true,
      includesEndOfFile: true,
    }).replay;

    // 2. Build equivalent ACP `session/load` replay through `AcpSessionReplayNormalizer`
    const reloadAt = t1 + 120_000;
    const acpNormalizer = new AcpSessionReplayNormalizer(
      acpSessionReplayNormalizerOptions("acp:antigravity", cwd),
    );
    const prompts = rolloutRecords.flatMap((record) => {
      const identity = readAcpReplayPromptIdentity(record);
      return identity ? [identity] : [];
    });
    const outcomes = new Map<string, AcpReplayTurnOutcome>([
      ["turn-1", { status: "completed", completedAt: t0 + 8_000 }],
      ["turn-2", { status: "completed", completedAt: t1 + 15_000 }],
    ]);
    acpNormalizer.beginProviderPromptReplay(prompts, true, outcomes);
    const acpFrames: Record<string, unknown>[] = [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Inspect and fix the bug" } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "[Local image: shot.png]" } },
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me read the file and apply the fix." } },
      {
        sessionUpdate: "tool_call", toolCallId: "c1", name: "read_file", kind: "read",
        title: `File ${cwd}/src/app.ts`, locations: [{ path: `${cwd}/src/app.ts` }],
        rawInput: { Path: `${cwd}/src/app.ts`, StartLine: 10, EndLine: 20 }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c1", name: "read_file", kind: "read",
        title: `File ${cwd}/src/app.ts`, locations: [{ path: `${cwd}/src/app.ts` }],
        rawInput: { Path: `${cwd}/src/app.ts`, StartLine: 10, EndLine: 20 }, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Showing lines 10-20 of 50\nconst x = 1;" } }],
      },
      {
        sessionUpdate: "tool_call", toolCallId: "c2", name: "edit_file", kind: "edit",
        title: `File ${cwd}/src/app.ts`, locations: [{ path: `${cwd}/src/app.ts` }],
        rawInput: { Path: `${cwd}/src/app.ts`, Target: "const x = 1;\n", Replacement: "const x = 2;\n" }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c2", name: "edit_file", kind: "edit",
        title: `File ${cwd}/src/app.ts`, locations: [{ path: `${cwd}/src/app.ts` }],
        rawInput: { Path: `${cwd}/src/app.ts`, Target: "const x = 1;\n", Replacement: "const x = 2;\n" }, status: "completed",
        content: [{ type: "diff", path: `${cwd}/src/app.ts`, oldText: "const x = 1;\n", newText: "const x = 2;\n", _meta: { pwragentWindowStartLine: 12 } }],
      },
      {
        sessionUpdate: "tool_call", toolCallId: "c3", name: "write_file", kind: "edit",
        title: `File ${cwd}/src/new.ts`, locations: [{ path: `${cwd}/src/new.ts` }],
        rawInput: { Path: `${cwd}/src/new.ts`, Content: "export const ok = true;\n", Overwrite: true }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c3", name: "write_file", kind: "edit",
        title: `File ${cwd}/src/new.ts`, locations: [{ path: `${cwd}/src/new.ts` }],
        rawInput: { Path: `${cwd}/src/new.ts`, Content: "export const ok = true;\n", Overwrite: true }, status: "completed",
        content: [{ type: "diff", path: `${cwd}/src/new.ts`, oldText: null, newText: "export const ok = true;\n" }],
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed `src/app.ts` and created `src/new.ts`." } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Run tests and spawn helper" } },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Also schedule a check-in" } },
      {
        sessionUpdate: "tool_call", toolCallId: "c4", name: "run_command", kind: "execute",
        title: "pnpm test", rawInput: { CommandLine: "pnpm test", toolSummary: "Unit test run", WaitMsBeforeAsync: 5000 }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c4", name: "run_command", kind: "execute",
        title: "pnpm test", rawInput: { CommandLine: "pnpm test", toolSummary: "Unit test run", WaitMsBeforeAsync: 5000 }, status: "completed",
        exitCode: 0,
        content: [{ type: "content", content: { type: "text", text: "Command exited with code 0.\n\nCommand output:\nAll passed" } }],
      },
      {
        sessionUpdate: "tool_call", toolCallId: "c5", name: "invoke_subagent", kind: "other",
        title: "Run invoke_subagent", rawInput: { Role: "Audit Helper", TypeName: "research", Prompt: "Check edge cases" }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c5", name: "invoke_subagent", kind: "other",
        title: "Run invoke_subagent", rawInput: { Role: "Audit Helper", TypeName: "research", Prompt: "Check edge cases" }, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Created the following subagent: {\"conversationId\":\"11111111-1111-4111-8111-111111111111\"}" } }],
      },
      {
        sessionUpdate: "tool_call", toolCallId: "c6", name: "schedule", kind: "other",
        title: "Run schedule", rawInput: { DurationSeconds: 120, Prompt: "Check CI" }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c6", name: "schedule", kind: "other",
        title: "Run schedule", rawInput: { DurationSeconds: 120, Prompt: "Check CI" }, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Scheduled." } }],
      },
      {
        sessionUpdate: "tool_call", toolCallId: "c7", name: "mcp_pwragent_call_pwragent_tool", kind: "other",
        title: "Run mcp_pwragent_call_pwragent_tool",
        rawInput: { toolName: "list_ci_runs", arguments: { limit: 5 }, toolSummary: "List CI runs" }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c7", name: "mcp_pwragent_call_pwragent_tool", kind: "other",
        title: "Run mcp_pwragent_call_pwragent_tool",
        rawInput: { toolName: "list_ci_runs", arguments: { limit: 5 }, toolSummary: "List CI runs" }, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "{\"runs\":[]}" } }],
      },
      {
        sessionUpdate: "tool_call", toolCallId: "c8", name: "call_mcp_tool", kind: "execute",
        title: "MCP Tool get_pull_request",
        rawInput: { ServerName: "pwragent", ToolName: "get_pull_request", Arguments: { number: 42 } }, status: "in_progress",
      },
      {
        sessionUpdate: "tool_call_update", toolCallId: "c8", name: "call_mcp_tool", kind: "execute",
        title: "MCP Tool get_pull_request",
        rawInput: { ServerName: "pwragent", ToolName: "get_pull_request", Arguments: { number: 42 } }, status: "completed",
        content: [{ type: "content", content: { type: "text", text: "{\"pr\":42}" } }],
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Tests passed, helper launched, check-in scheduled." } },
    ];
    for (const update of acpFrames) {
      acpNormalizer.apply({ sessionId, receivedAt: reloadAt, update });
    }
    acpNormalizer.endProviderPromptReplay(undefined);
    const localNorm = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", cwd));
    for (const record of overlay.localUpdates) {
      localNorm.apply({ sessionId, receivedAt: record.receivedAt, update: record.update });
    }
    acpNormalizer.mergeLocalAntigravityHistory(localNorm.replay(), outcomes);
    const syntheticNorm = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", cwd));
    for (const record of overlay.syntheticRecords) {
      syntheticNorm.apply({ sessionId, receivedAt: record.receivedAt, update: record.update });
    }
    const acpReplay = inferAcpReplayTurns({
      ...acpNormalizer.replay(),
      entries: [...acpNormalizer.replay().entries, ...syntheticNorm.replay().entries],
      messages: [...acpNormalizer.replay().messages, ...syntheticNorm.replay().messages],
      threadStatus: "idle",
    });

    const stripVolatileActivityDetailIds = (replay: AppServerThreadReplay): AppServerThreadReplay => ({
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

    // Verify exact durable prompt timestamp, zero duplicate image parts, diff line number, and labels
    const firstUser = brainReplay.entries.find((e) => e.type === "message" && e.role === "user");
    expect(firstUser).toMatchObject({
      id: "user:turn-1",
      createdAt: t0,
      parts: [
        { type: "text", text: "Inspect and fix the bug" },
        { type: "image", alt: "shot.png", url: imageUrl },
      ],
    });
    const editEntry = brainReplay.entries.find((e) => e.type === "activity" && e.summary === "Edited app.ts");
    expect(editEntry?.type === "activity" && editEntry.details[0]?.fileDiff?.diff).toContain("@@ -12,1 +12,1 @@");
    const writeEntry = brainReplay.entries.find((e) => e.type === "activity" && e.summary === "Wrote new.ts");
    expect(writeEntry?.type === "activity" && writeEntry.details[0]?.fileDiff?.diff).toContain("export const ok = true;");
    expect(brainReplay.entries.some((e) => e.type === "activity" && e.summary === "Sub-agent: Audit Helper")).toBe(true);
    expect(brainReplay.entries.some((e) => e.type === "activity" && e.summary === "Scheduled check-in · 2 min")).toBe(true);
    expect(brainReplay.entries.some((e) => e.type === "activity" && e.summary === "list_ci_runs: List CI runs")).toBe(true);
    expect(brainReplay.entries.some((e) => e.type === "activity" && e.summary === "MCP Tool get_pull_request")).toBe(true);
    expect(brainReplay.entries.some((e) => e.type === "message" && e.id === "monitor-done-1")).toBe(true);
  });

  it("handles .user_uploaded fallback media inside brain dir while rejecting outside paths and symlinks", async () => {
    const root = await makeTempDir("agy-media-");
    const convDir = path.join(root, "brain", "conv-media");
    const uploadedDir = path.join(convDir, ".user_uploaded");
    await fs.mkdir(uploadedDir, { recursive: true });
    const insidePath = path.join(uploadedDir, "photo.png");
    const outsidePath = path.join(root, "secret.png");
    const escapeLink = path.join(uploadedDir, "escape.png");
    await fs.writeFile(insidePath, "png-bytes", "utf8");
    await fs.writeFile(outsidePath, "secret-bytes", "utf8");
    await fs.symlink(outsidePath, escapeLink);
    const canonicalConvDir = await fs.realpath(convDir);
    const canonicalInsidePath = await fs.realpath(insidePath);

    const step = parseAntigravityBrainStepLine(JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-12-01T10:00:00Z",
      content: buildUserRequestEnvelope("See attached"),
      media: [
        { mime_type: "image/png", uri: insidePath },
        { mime_type: "image/png", uri: escapeLink },
        { mime_type: "image/png", uri: outsidePath },
      ],
    }), 0);
    expect(step.recognized).toBe(true);
    const { replay } = normalizeAntigravityBrainSteps({
      sessionId: "conv-media",
      steps: step.recognized ? [step.step] : [],
      overlay: analyzeAntigravityRolloutRecords([]),
      threadStatus: "idle",
      canonicalConversationDir: canonicalConvDir,
      includesStartOfFile: true,
      includesEndOfFile: true,
    });
    const user = replay.entries[0];
    expect(user?.type).toBe("message");
    if (user?.type === "message") {
      const images = (user.parts ?? []).filter((p) => p.type === "image");
      expect(images).toEqual([{
        type: "image",
        url: `pwragent-image://file/${encodeURIComponent(pathToFileURL(canonicalInsidePath).href)}`,
      }]);
    }
  });

  it("hydrates cold stripped, legacy pre-#4894, and workspace-handoff threads with zero agy acp spawns, then wakes lazily on startTurn", async () => {
    const root = await makeTempDir("agy-cold-open-");
    const homeDir = path.join(root, "home");
    const rolloutStore = new AcpRolloutStore(path.join(root, "rollouts"));
    const sessionStore = createAcpSessionStoreMock([]);
    const agentStore = createAcpAgentStoreMock([makeAntigravityAgent()]);

    // 1. Post-#4894 stripped thread
    const strippedId = "11111111-1111-4111-8111-111111111111";
    const t0 = 1_798_200_000_250;
    sessionStore.upsertSession(makeSession({ sessionId: strippedId }));
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: strippedId,
      receivedAt: t0,
      update: {
        kind: "pwragent_user_prompt",
        turnId: "turn-stripped-1",
        prompt: "Hello stripped",
        pwragentAntigravityProviderHistory: true,
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: strippedId,
      receivedAt: t0 + 3_000,
      update: { kind: "turn_finished", turnId: "turn-stripped-1", pwragentHadAssistantOutput: true },
    });
    await writeBrainTranscript(homeDir, strippedId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(t0).toISOString(), content: buildUserRequestEnvelope("Hello stripped") },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(t0 + 1_000).toISOString(), content: "Hi from brain transcript!" },
    ]);

    // 2. Old pre-#4894 thread (full local rollout, no brain file)
    const legacyId = "22222222-2222-4222-8222-222222222222";
    sessionStore.upsertSession(makeSession({ sessionId: legacyId }));
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: legacyId,
      receivedAt: t0,
      update: { kind: "pwragent_user_prompt", turnId: "turn-legacy-1", prompt: "Hello legacy" },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: legacyId,
      receivedAt: t0 + 1_000,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi from legacy rollout!" } },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: legacyId,
      receivedAt: t0 + 2_000,
      update: { kind: "turn_finished", turnId: "turn-legacy-1" },
    });

    // 3. Workspace-handoff thread (rebound to new agentSessionId with prior snapshot)
    const handoffId = "33333333-3333-4333-8333-333333333333";
    const destAgentId = "44444444-4444-4444-8444-444444444444";
    sessionStore.upsertSession(makeSession({
      sessionId: handoffId,
      agentSessionId: destAgentId,
      antigravityWorkspaceRebound: true,
    }));
    const priorReplay: AppServerThreadReplay = {
      entries: [
        { type: "message", id: "user:prior-1", role: "user", text: "Prior prompt", createdAt: t0 - 50_000, turn: { id: "prior-1", status: "completed" } },
        { type: "message", id: "assistant:prior-1:0", role: "assistant", phase: "final", text: "Prior answer", createdAt: t0 - 45_000, turn: { id: "prior-1", status: "completed" } },
      ],
      messages: [
        { id: "user:prior-1", role: "user", text: "Prior prompt", createdAt: t0 - 50_000 },
        { id: "assistant:prior-1:0", role: "assistant", text: "Prior answer", createdAt: t0 - 45_000 },
      ],
      lastUserMessage: "Prior prompt",
      lastAssistantMessage: "Prior answer",
      pagination: { supportsPagination: false, hasPreviousPage: false },
      threadStatus: "idle",
    };
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: handoffId,
      receivedAt: t0 - 10_000,
      update: {
        kind: ACP_WORKSPACE_HANDOFF_RECORD,
        agentSessionId: destAgentId,
        previousAgentSessionId: handoffId,
        replay: priorReplay,
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: handoffId,
      receivedAt: t0,
      update: {
        kind: "pwragent_user_prompt",
        turnId: "turn-dest-1",
        prompt: "Continue in new worktree",
        pwragentAntigravityProviderHistory: true,
      },
    });
    rolloutStore.appendUpdate({
      backendId: "acp:antigravity",
      sessionId: handoffId,
      receivedAt: t0 + 2_000,
      update: { kind: "turn_finished", turnId: "turn-dest-1", pwragentHadAssistantOutput: true },
    });
    await writeBrainTranscript(homeDir, destAgentId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(t0).toISOString(), content: buildUserRequestEnvelope("Continue in new worktree") },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(t0 + 1_000).toISOString(), content: "Continuing in destination!" },
    ]);

    const spawnSpy = vi.fn();
    const promptSpy = vi.fn();
    const adapter = new AcpBackendAdapter({
      emit: async () => {},
      handleServerRequest: async () => undefined,
      acpAgentStore: agentStore,
      acpSessionStore: sessionStore,
      acpRolloutStore: rolloutStore,
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      antigravityBrainHomeDir: homeDir,
      createAcpTransport: () => {
        spawnSpy();
        return new class extends FakeAcpAgentTransport {
          override async request(method: string, data?: Record<string, unknown>): Promise<unknown> {
            if (method === "initialize") {
              return {
                protocolVersion: 1,
                agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
                agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
              };
            }
            if (method === "session/load") {
              return {};
            }
            if (method === "session/prompt") {
              promptSpy(data);
              this.emitSessionUpdate(String(data?.sessionId), {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Live reply after wake!" },
              });
              return { stopReason: "end_turn" };
            }
            return await super.request(method, data);
          }
        }();
      },
    });

    try {
      // Cold opens across all three thread ages must NOT spawn agy acp!
      const strippedReplay = await adapter.readReplay("acp:antigravity", strippedId, { allowProviderWake: true, limit: 10 });
      expect(strippedReplay.messages.map((m) => m.text)).toEqual(["Hello stripped", "Hi from brain transcript!"]);

      const legacyReplay = await adapter.readReplay("acp:antigravity", legacyId, { allowProviderWake: true });
      expect(legacyReplay.messages.map((m) => m.text)).toEqual(["Hello legacy", "Hi from legacy rollout!"]);

      const handoffReplay = await adapter.readReplay("acp:antigravity", handoffId, { allowProviderWake: true });
      expect(handoffReplay.messages.map((m) => m.text)).toEqual([
        "Prior prompt",
        "Prior answer",
        "Continue in new worktree",
        "Continuing in destination!",
      ]);

      // Passive tail read also hydrates from brain transcript without waking agy acp!
      const tailResult = await adapter.readHistoryTail("acp:antigravity", {
        backend: "acp:antigravity",
        threadId: strippedId,
        items: 16,
        bytes: 64 * 1024,
        signal: new AbortController().signal,
      });
      expect(tailResult.kind).toBe("page");
      if (tailResult.kind === "page") {
        expect(tailResult.entries.map((row) => (row.type === "message" ? row.text : row.summary))).toEqual([
          "Hello stripped",
          "Hi from brain transcript!",
        ]);
      }

      // Zero spawns across all cold reads!
      expect(spawnSpy).not.toHaveBeenCalled();

      // Sending a prompt lazily wakes agy acp!
      {
        using lease = await adapter.acquireClientForSession("acp:antigravity", strippedId);
        await lease.client.startPrompt({
          sessionId: strippedId,
          prompt: "Now wake up",
        });
      }
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      expect(promptSpy).toHaveBeenCalledTimes(1);
    } finally {
      await adapter.close();
    }
  });

  it("falls back cleanly to session/load on missing file, non-default --app_data_dir, unsupported format, and symlink escape", async () => {
    const scenarios = ["missing", "non-default-flag", "unsupported-format", "symlink-escape"] as const;
    for (const scenario of scenarios) {
      const root = await makeTempDir(`agy-fallback-${scenario}-`);
      const homeDir = path.join(root, "home");
      const rolloutStore = new AcpRolloutStore(path.join(root, "rollouts"));
      const sessionId = "55555555-5555-4555-8555-555555555555";
      const sessionStore = createAcpSessionStoreMock([makeSession({ sessionId })]);
      const agentStore = createAcpAgentStoreMock([
        makeAntigravityAgent(
          scenario === "non-default-flag"
            ? { args: ["acp", "--app_data_dir", "custom-dir"] }
            : undefined,
        ),
      ]);
      const t0 = 1_798_300_000_000;
      rolloutStore.appendUpdate({
        backendId: "acp:antigravity",
        sessionId,
        receivedAt: t0,
        update: {
          kind: "pwragent_user_prompt",
          turnId: "turn-fb-1",
          prompt: "Fallback prompt",
          pwragentAntigravityProviderHistory: true,
        },
      });
      rolloutStore.appendUpdate({
        backendId: "acp:antigravity",
        sessionId,
        receivedAt: t0 + 1_000,
        update: { kind: "turn_finished", turnId: "turn-fb-1", pwragentHadAssistantOutput: true },
      });

      if (scenario === "non-default-flag") {
        await writeBrainTranscript(homeDir, sessionId, [
          { step_index: 0, type: "USER_INPUT", created_at: new Date(t0).toISOString(), content: buildUserRequestEnvelope("Fallback prompt") },
          { step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date(t0 + 500).toISOString(), content: "Wrong dir brain reply" },
        ]);
      } else if (scenario === "unsupported-format") {
        await writeBrainTranscript(homeDir, sessionId, [
          { schema_v99: true, unknown_kind: "FUTURE_EVENT" },
        ]);
      } else if (scenario === "symlink-escape") {
        const outsideFile = path.join(root, "outside.jsonl");
        await fs.writeFile(outsideFile, JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: new Date(t0).toISOString(),
          content: buildUserRequestEnvelope("Fallback prompt"),
        }) + "\n", "utf8");
        const logsDir = path.join(homeDir, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
        await fs.mkdir(logsDir, { recursive: true });
        await fs.symlink(outsideFile, path.join(logsDir, "transcript_full.jsonl"));
      }

      let loadCalls = 0;
      const adapter = new AcpBackendAdapter({
        emit: async () => {},
        handleServerRequest: async () => undefined,
        acpAgentStore: agentStore,
        acpSessionStore: sessionStore,
        acpRolloutStore: rolloutStore,
        captureStores: [],
        discoverLocalAcpAgents: async () => [],
        antigravityBrainHomeDir: homeDir,
        createAcpTransport: () => new class extends FakeAcpAgentTransport {
          override async request(method: string, data?: Record<string, unknown>): Promise<unknown> {
            if (method === "initialize") {
              return {
                protocolVersion: 1,
                agentInfo: { name: "Antigravity ACP Server", version: "1.6.5" },
                agentCapabilities: { loadSession: true },
              };
            }
            if (method === "session/load") {
              loadCalls += 1;
              const sid = String(data?.sessionId);
              this.emitSessionUpdate(sid, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Fallback prompt" } });
              this.emitSessionUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Loaded via session/load (${scenario})` } });
              return {};
            }
            return await super.request(method, data);
          }
        }(),
      });

      try {
        const replay = await adapter.readReplay("acp:antigravity", sessionId, { allowProviderWake: true });
        expect(loadCalls, scenario).toBe(1);
        expect(replay.lastAssistantMessage, scenario).toBe(`Loaded via session/load (${scenario})`);
      } finally {
        await adapter.close();
      }
    }
  });

  it("reverse-scans only the tail on multi-MB transcripts and paginates all the way back to Turn 0 with exact parity", async () => {
    const root = await makeTempDir("agy-large-tail-");
    const homeDir = path.join(root, "home");
    const sessionId = "66666666-6666-4666-8666-666666666666";
    const totalTurns = 40;
    const baseAt = 1_798_400_000_000;
    const rolloutRecords: AcpRolloutRecord[] = [];
    const brainLines: Record<string, unknown>[] = [];
    const bigPayload = "X".repeat(64 * 1024); // ~2.6 MB across early turns

    let stepIndex = 0;
    for (let turn = 0; turn < totalTurns; turn += 1) {
      const turnAt = baseAt + turn * 10_000;
      const turnId = `turn-${turn}`;
      const promptText = `Prompt number ${turn}`;
      rolloutRecords.push(
        {
          type: "update",
          receivedAt: turnAt,
          update: {
            kind: "pwragent_user_prompt",
            turnId,
            prompt: promptText,
            pwragentAntigravityProviderHistory: true,
          },
        },
        {
          type: "update",
          receivedAt: turnAt + 5_000,
          update: { kind: "turn_finished", turnId, pwragentHadAssistantOutput: true },
        },
      );
      brainLines.push({
        step_index: stepIndex++,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(turnAt).toISOString(),
        content: buildUserRequestEnvelope(promptText),
      });
      if (turn < 32) {
        brainLines.push(
          {
            step_index: stepIndex++,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: new Date(turnAt + 1_000).toISOString(),
            tool_calls: [{ name: "run_command", args: { CommandLine: `echo turn-${turn}`, toolSummary: `Cmd ${turn}` } }],
          },
          {
            step_index: stepIndex++,
            type: "GENERIC",
            status: "DONE",
            created_at: new Date(turnAt + 2_000).toISOString(),
            content: `Command exited with code 0.\n\nCommand output:\n${bigPayload}`,
          },
        );
      }
      brainLines.push({
        step_index: stepIndex++,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(turnAt + 3_000).toISOString(),
        content: `Answer number ${turn}`,
      });
    }

    await writeBrainTranscript(homeDir, sessionId, brainLines);
    const reader = new AntigravityBrainTranscriptReader();

    // 1. Initial bounded open (limit: 5) must NOT read the multi-MB prefix!
    const page1 = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords,
      overlayCut: "cut-1",
      threadStatus: "idle",
      homeDir,
      limit: 5,
    });
    expect(page1).toBeDefined();
    expect(page1!.stats.fileSizeBytes).toBeGreaterThan(2 * 1024 * 1024);
    expect(page1!.stats.bytesRead).toBeLessThan(page1!.stats.fileSizeBytes / 3);
    expect(page1!.stats.sliced).toBe(true);
    expect(page1!.replay.pagination.hasPreviousPage).toBe(true);
    expect(page1!.replay.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "Prompt number 35",
      "Prompt number 36",
      "Prompt number 37",
      "Prompt number 38",
      "Prompt number 39",
    ]);

    // 2. Repeated read of page 1 hits the in-memory cache with 0 bytes read!
    const page1Cached = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords,
      overlayCut: "cut-1",
      threadStatus: "idle",
      homeDir,
      limit: 5,
    });
    expect(page1Cached?.stats.cacheHit).toBe(true);
    expect(page1Cached?.stats.bytesRead).toBe(0);

    // 3. Scroll all the way back page by page (limit: 5) and verify exact equality to full read!
    const collectedPages = [page1!.replay.entries];
    let cursor = page1!.replay.pagination.previousCursor;
    let guard = 0;
    while (cursor && guard < 20) {
      guard += 1;
      const older = await reader.readPage({
        sessionId,
        protocolSessionId: sessionId,
        rolloutRecords,
        overlayCut: "cut-1",
        threadStatus: "idle",
        homeDir,
        limit: 5,
        before: cursor,
      });
      expect(older).toBeDefined();
      collectedPages.unshift(older!.replay.entries);
      cursor = older!.replay.pagination.hasPreviousPage ? older!.replay.pagination.previousCursor : undefined;
    }
    expect(cursor).toBeUndefined();

    const stitchedEntries = collectedPages.flat();
    const full = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords,
      overlayCut: "cut-1",
      threadStatus: "idle",
      homeDir,
    });
    expect(full).toBeDefined();
    expect(stitchedEntries).toEqual(full!.replay.entries);

    // 4. Passive tail read also reads only the tail window
    const freshReader = new AntigravityBrainTranscriptReader();
    const tail = await freshReader.readHistoryTail({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords,
      overlayCut: "cut-1",
      threadStatus: "idle",
      homeDir,
      request: {
        backend: "acp:antigravity",
        threadId: sessionId,
        items: 8,
        bytes: 64 * 1024,
        signal: new AbortController().signal,
      },
    });
    expect(tail?.result.kind).toBe("page");
    expect(tail!.stats.bytesRead).toBeLessThan(tail!.stats.fileSizeBytes / 3);
  });

  it("keeps initial cold-open read bytes flat across 10x transcript growth and handles multi-chunk lines", async () => {
    const buildSession = async (prefixTurns: number, includeGiantTailLine: boolean) => {
      const root = await makeTempDir(`agy-scale-${prefixTurns}-`);
      const homeDir = path.join(root, "home");
      const sessionId = `77777777-7777-4777-8777-${String(prefixTurns).padStart(12, "0")}`;
      const rolloutRecords: AcpRolloutRecord[] = [];
      const brainLines: Record<string, unknown>[] = [];
      const padding = "x".repeat(48 * 1024);
      const baseAt = 1_798_300_000_000;
      let stepIndex = 0;

      const totalTurns = prefixTurns + 6;
      for (let turn = 0; turn < totalTurns; turn += 1) {
        const turnAt = baseAt + turn * 20_000;
        const promptText = `Turn ${turn} prompt`;
        const turnId = `turn-${turn}`;
        rolloutRecords.push(
          {
            type: "update",
            receivedAt: turnAt,
            update: { kind: "pwragent_antigravity_prompt_identity", turnId, textDigest: acpReplayPromptTextDigest(promptText) },
          },
          {
            type: "update",
            receivedAt: turnAt + 5_000,
            update: { kind: "turn_finished", turnId, pwragentHadAssistantOutput: true },
          },
        );
        brainLines.push({
          step_index: stepIndex++,
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(turnAt).toISOString(),
          content: buildUserRequestEnvelope(promptText),
        });
        if (turn < prefixTurns) {
          brainLines.push(
            {
              step_index: stepIndex++,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: new Date(turnAt + 1_000).toISOString(),
              tool_calls: [{ name: "run_command", args: { CommandLine: `echo ${turn}` } }],
            },
            {
              step_index: stepIndex++,
              type: "GENERIC",
              status: "DONE",
              created_at: new Date(turnAt + 2_000).toISOString(),
              content: `Command exited with code 0.\n\nCommand output:\n${padding}`,
            },
          );
        } else if (includeGiantTailLine && turn === totalTurns - 2) {
          // Single JSONL line > 600 KiB spanning multiple 256 KiB reverse-scan chunks
          brainLines.push(
            {
              step_index: stepIndex++,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              created_at: new Date(turnAt + 1_000).toISOString(),
              tool_calls: [{ name: "run_command", args: { CommandLine: "echo giant" } }],
            },
            {
              step_index: stepIndex++,
              type: "GENERIC",
              status: "DONE",
              created_at: new Date(turnAt + 2_000).toISOString(),
              content: `Command exited with code 0.\n\nCommand output:\n${"G".repeat(600 * 1024)}`,
            },
          );
        }
        brainLines.push({
          step_index: stepIndex++,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date(turnAt + 3_000).toISOString(),
          content: `Turn ${turn} answer`,
        });
      }

      await writeBrainTranscript(homeDir, sessionId, brainLines);
      const reader = new AntigravityBrainTranscriptReader();
      return reader.readPage({
        sessionId,
        protocolSessionId: sessionId,
        rolloutRecords,
        overlayCut: `cut-${prefixTurns}`,
        threadStatus: "idle",
        homeDir,
        limit: 4,
      });
    };

    const small = await buildSession(10, false);
    const large = await buildSession(100, false);
    expect(small).toBeDefined();
    expect(large).toBeDefined();
    // File grows ~10x, yet cold-open tail bytes read and steps parsed remain flat!
    expect(large!.stats.fileSizeBytes).toBeGreaterThan(small!.stats.fileSizeBytes * 8);
    expect(large!.stats.stepsParsed).toBe(small!.stats.stepsParsed);
    expect(large!.stats.bytesRead).toBeLessThanOrEqual(small!.stats.bytesRead + 256 * 1024);

    // Multi-chunk single line (>600 KiB) parses cleanly during reverse scan and forward slice read
    const withGiantLine = await buildSession(10, true);
    expect(withGiantLine).toBeDefined();
    expect(withGiantLine!.replay.messages.filter((m) => m.role === "user").map((m) => m.text)).toEqual([
      "Turn 12 prompt",
      "Turn 13 prompt",
      "Turn 14 prompt",
      "Turn 15 prompt",
    ]);
  });

  it("walks multi-page readHistoryTail without duplicating synthetics/failed turns, survives cache eviction, and rejects invalid page tokens", async () => {
    const root = await makeTempDir("agy-tail-walk-");
    const homeDir = path.join(root, "home");
    const sessionId = "88888888-8888-4888-8888-888888888881";
    const baseAt = 1_798_400_000_000;
    const rolloutRecords: AcpRolloutRecord[] = [];
    const brainLines: Record<string, unknown>[] = [];
    let stepIndex = 0;

    for (let turn = 0; turn < 12; turn += 1) {
      const at = baseAt + turn * 20_000;
      const turnId = `turn-${turn}`;
      const prompt = `Tail prompt ${turn}`;
      rolloutRecords.push(
        {
          type: "update",
          receivedAt: at,
          update: {
            kind: "pwragent_user_prompt",
            turnId,
            prompt,
            pwragentAntigravityProviderHistory: true,
          },
        },
        {
          type: "update",
          receivedAt: at + 3_000,
          update: { kind: "turn_finished", turnId, pwragentHadAssistantOutput: true },
        },
      );
      brainLines.push(
        {
          step_index: stepIndex++,
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(at).toISOString(),
          content: buildUserRequestEnvelope(prompt),
        },
        {
          step_index: stepIndex++,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: new Date(at + 1_000).toISOString(),
          content: `Tail answer ${turn}`,
        },
      );
      if (turn === 3 || turn === 9) {
        // Local-only failed turn + timed synthetic overlay
        rolloutRecords.push(
          {
            type: "update",
            receivedAt: at + 6_000,
            update: {
              kind: "pwragent_user_prompt",
              turnId: `failed-${turn}`,
              prompt: `Failed prompt after ${turn}`,
              pwragentAntigravityProviderHistory: true,
            },
          },
          {
            type: "update",
            receivedAt: at + 7_000,
            update: { kind: "pwragent_turn_failed", turnId: `failed-${turn}`, message: "provider error" },
          },
          {
            type: "update",
            receivedAt: at + 9_000,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `syn-tail-${turn}`,
              content: { type: "text", text: `Synthetic notice after ${turn}` },
              _meta: { pwragentSynthetic: true, source: "task-monitor" },
            },
          },
        );
      }
    }
    await writeBrainTranscript(homeDir, sessionId, brainLines);

    const reader = new AntigravityBrainTranscriptReader();
    const full = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords,
      overlayCut: "cut-tail",
      threadStatus: "idle",
      homeDir,
    });
    expect(full).toBeDefined();

    // Reject arbitrary non-brain and stale-inode page tokens cleanly
    for (const badPage of ["", "rollout:123", "brain:999999999:0:-", "brain:invalid"]) {
      const rejected = await reader.readHistoryTail({
        sessionId,
        protocolSessionId: sessionId,
        rolloutRecords,
        overlayCut: "cut-tail",
        threadStatus: "idle",
        homeDir,
        request: {
          backend: "acp:antigravity",
          threadId: sessionId,
          items: 4,
          bytes: 64 * 1024,
          before: { page: badPage },
          signal: new AbortController().signal,
        },
      });
      expect(rejected?.result).toEqual({ kind: "unavailable", reason: "changed" });
    }

    // Walk every page using a fresh reader on every second page to force cache eviction
    const collectedIds: string[] = [];
    let before: { index?: number; page?: string; boundary?: string } | undefined;
    let steps = 0;
    while (steps < 30) {
      steps += 1;
      const activeReader = steps % 2 === 0 ? new AntigravityBrainTranscriptReader() : reader;
      const page = await activeReader.readHistoryTail({
        sessionId,
        protocolSessionId: sessionId,
        rolloutRecords,
        overlayCut: "cut-tail",
        threadStatus: "idle",
        homeDir,
        request: {
          backend: "acp:antigravity",
          threadId: sessionId,
          items: 5,
          bytes: 64 * 1024,
          ...(before ? { before } : {}),
          signal: new AbortController().signal,
        },
      });
      expect(page?.result.kind).toBe("page");
      if (!page || page.result.kind !== "page") break;
      collectedIds.unshift(...page.result.entries.map((entry) => entry.id));
      before = page.result.before;
      if (!before) break;
    }

    expect(before).toBeUndefined();
    // Exact 1-to-1 match with full replay — zero duplicated synthetics or failed turns!
    expect(collectedIds).toEqual(full!.replay.entries.map((entry) => entry.id));
  });

  it("preserves timed and archive-anchored synthetics across bounded previousWorkspace pagination and ignores empty previousWorkspace", async () => {
    const root = await makeTempDir("agy-handoff-page-");
    const homeDir = path.join(root, "home");
    const sessionId = "88888888-8888-4888-8888-888888888882";
    const destAgentId = "88888888-8888-4888-8888-888888888883";
    const baseAt = 1_798_450_000_000;

    const rolloutRecords: AcpRolloutRecord[] = [
      {
        type: "update",
        receivedAt: baseAt,
        update: {
          kind: ACP_WORKSPACE_HANDOFF_RECORD,
          agentSessionId: destAgentId,
          replay: {
            entries: [
              { type: "message", id: "prev-u1", role: "user", text: "Prior prompt 1", createdAt: baseAt },
              { type: "message", id: "prev-a1", role: "assistant", text: "Prior answer 1", createdAt: baseAt + 1_000 },
            ],
            messages: [
              { id: "prev-u1", role: "user", text: "Prior prompt 1", createdAt: baseAt },
              { id: "prev-a1", role: "assistant", text: "Prior answer 1", createdAt: baseAt + 1_000 },
            ],
            pagination: { supportsPagination: false, hasPreviousPage: false },
            threadStatus: "idle",
          },
        },
      },
      // Archive-anchored synthetic attached to prev-a1
      {
        type: "update",
        receivedAt: baseAt + 2_000,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "syn-prev-anchored",
          content: { type: "text", text: "Anchored to prior workspace" },
          _meta: { pwragentSynthetic: true, source: "task-monitor" },
        },
      },
      {
        type: "update",
        receivedAt: baseAt + 2_001,
        update: {
          kind: ACP_SYNTHETIC_ARCHIVE_POSITIONS,
          positions: { "syn-prev-anchored": "message:prev-a1" },
        },
      },
      // Timed synthetic before the handoff
      {
        type: "update",
        receivedAt: baseAt + 3_000,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "syn-prev-timed",
          content: { type: "text", text: "Timed before handoff" },
          _meta: { pwragentSynthetic: true, source: "task-monitor" },
        },
      },
      // Post-handoff turn 1
      {
        type: "update",
        receivedAt: baseAt + 10_000,
        update: {
          kind: "pwragent_user_prompt",
          turnId: "dest-1",
          prompt: "Dest prompt 1",
          pwragentAntigravityProviderHistory: true,
        },
      },
      {
        type: "update",
        receivedAt: baseAt + 12_000,
        update: { kind: "turn_finished", turnId: "dest-1", pwragentHadAssistantOutput: true },
      },
      // Timed synthetic after the handoff
      {
        type: "update",
        receivedAt: baseAt + 15_000,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "syn-dest-timed",
          content: { type: "text", text: "Timed after handoff" },
          _meta: { pwragentSynthetic: true, source: "task-monitor" },
        },
      },
    ];
    await writeBrainTranscript(homeDir, destAgentId, [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(baseAt + 10_000).toISOString(),
        content: buildUserRequestEnvelope("Dest prompt 1"),
      },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseAt + 11_000).toISOString(),
        content: "Dest answer 1",
      },
    ]);

    const reader = new AntigravityBrainTranscriptReader();
    const full = await reader.readPage({
      sessionId,
      protocolSessionId: destAgentId,
      rolloutRecords,
      overlayCut: "cut-handoff",
      workspaceAgentSessionId: destAgentId,
      threadStatus: "idle",
      homeDir,
    });
    expect(full).toBeDefined();

    const pagedReader = new AntigravityBrainTranscriptReader();
    const page1 = await pagedReader.readPage({
      sessionId,
      protocolSessionId: destAgentId,
      rolloutRecords,
      overlayCut: "cut-handoff",
      workspaceAgentSessionId: destAgentId,
      threadStatus: "idle",
      homeDir,
      limit: 1,
    });
    expect(page1?.replay.pagination.hasPreviousPage).toBe(true);
    const page2 = await pagedReader.readPage({
      sessionId,
      protocolSessionId: destAgentId,
      rolloutRecords,
      overlayCut: "cut-handoff",
      workspaceAgentSessionId: destAgentId,
      threadStatus: "idle",
      homeDir,
      limit: 5,
      before: page1!.replay.pagination.previousCursor,
    });
    expect(page2?.replay.pagination.hasPreviousPage).toBe(false);
    expect([...page2!.replay.entries, ...page1!.replay.entries]).toEqual(full!.replay.entries);

    // Empty previousWorkspace must NOT advertise hasPreviousPage: true
    const emptyPrevRollout: AcpRolloutRecord[] = [
      {
        type: "update",
        receivedAt: baseAt,
        update: {
          kind: ACP_WORKSPACE_HANDOFF_RECORD,
          agentSessionId: destAgentId,
          replay: {
            entries: [],
            messages: [],
            pagination: { supportsPagination: false, hasPreviousPage: false },
            threadStatus: "idle",
          },
        },
      },
      rolloutRecords[4]!,
      rolloutRecords[5]!,
    ];
    const emptyPrevPage = await new AntigravityBrainTranscriptReader().readPage({
      sessionId,
      protocolSessionId: destAgentId,
      rolloutRecords: emptyPrevRollout,
      overlayCut: "cut-empty-prev",
      workspaceAgentSessionId: destAgentId,
      threadStatus: "idle",
      homeDir,
      limit: 2,
    });
    expect(emptyPrevPage?.replay.pagination.hasPreviousPage).toBe(false);
  });

  it("handles threadStatus transitions on cached fullReplay, limit 0 with cached before, client terminal snapshots, prompt alignment misses, missing turnOutcomes, concurrent reader abort isolation, and skipped USER_INPUT backfill", async () => {
    const root = await makeTempDir("agy-review-fixes-");
    const homeDir = path.join(root, "home");
    const sessionId = "88888888-8888-4888-8888-888888888884";
    const baseAt = 1_798_500_000_000;

    // 1. threadStatus active -> idle transition on cached fullReplay settles dangling tools
    const danglingRollout: AcpRolloutRecord[] = [
      {
        type: "update",
        receivedAt: baseAt,
        update: { kind: "pwragent_user_prompt", turnId: "t-1", prompt: "Run build", pwragentAntigravityProviderHistory: true },
      },
      // Client terminal snapshot with ACP runtime toolCallId that differs from synthesized brain ID
      {
        type: "update",
        receivedAt: baseAt + 1_500,
        clientTerminalSnapshot: true,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "acp-runtime-call-999",
          kind: "execute",
          command: "pnpm build",
          cwd: "/repo/app",
          output: "Build succeeded from client terminal",
          exitCode: 0,
          status: "completed",
        },
      },
      // Local-only second prompt with NO turn_finished / pwragent_turn_failed outcome yet
      {
        type: "update",
        receivedAt: baseAt + 5_000,
        update: { kind: "pwragent_user_prompt", turnId: "t-2-local", prompt: "Interrupted local prompt", pwragentAntigravityProviderHistory: true },
      },
    ];
    await writeBrainTranscript(homeDir, sessionId, [
      // Skipped/empty USER_INPUT step before real prompt must not break backfill
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(baseAt - 1_000).toISOString(),
        content: buildUserRequestEnvelope(""),
      },
      {
        step_index: 1,
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(baseAt).toISOString(),
        content: buildUserRequestEnvelope("Run build"),
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(baseAt + 1_000).toISOString(),
        tool_calls: [{ name: "run_command", args: { CommandLine: "pnpm build" } }],
      },
    ]);

    const reader = new AntigravityBrainTranscriptReader();
    const activeFull = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords: danglingRollout,
      overlayCut: "cut-status",
      threadStatus: "active",
      homeDir,
    });
    expect(activeFull?.replay.threadStatus).toBe("active");
    const activeTool = activeFull!.replay.entries.find((e) => e.type === "activity");
    expect(activeTool?.type === "activity" && activeTool.status).toBe("in_progress");

    // Transitioning to "idle" without changing file or overlayCut must recompute and settle the dangling tool!
    const idleFull = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords: danglingRollout,
      overlayCut: "cut-status",
      threadStatus: "idle",
      homeDir,
    });
    expect(idleFull?.replay.threadStatus).toBe("idle");
    const idleTool = idleFull!.replay.entries.find((e) => e.type === "activity");
    expect(idleTool?.type === "activity" && idleTool.status).toBe("completed");
    // Client terminal snapshot matched the synthesized brain run_command activity!
    expect(idleTool?.type === "activity" && idleTool.details[0]?.command?.output).toBe(
      "Build succeeded from client terminal",
    );
    // Local-only prompt merged even with turnOutcomes.size === 0!
    expect(idleFull!.replay.messages.some((m) => m.text === "Interrupted local prompt")).toBe(true);

    // 2. limit: 0 with a cached before cursor must return an empty page (preserving followingTurn)
    const zeroLimitPage = await reader.readPage({
      sessionId,
      protocolSessionId: sessionId,
      rolloutRecords: danglingRollout,
      overlayCut: "cut-status",
      threadStatus: "idle",
      homeDir,
      limit: 0,
      before: "user:t-1",
    });
    expect(zeroLimitPage?.replay.entries).toEqual([]);
    expect(zeroLimitPage?.replay.pagination.hasPreviousPage).toBe(false);
    expect(zeroLimitPage?.followingTurn?.id).toBe("t-1");

    // 3. alignSliceStartPromptIndex miss on an external CLI turn must NOT leak Turn 0's failed turn into the slice
    const externalSessionId = "88888888-8888-4888-8888-888888888885";
    const externalRollout: AcpRolloutRecord[] = [
      {
        type: "update",
        receivedAt: baseAt,
        update: { kind: "pwragent_user_prompt", turnId: "old-fail", prompt: "Early failed prompt", pwragentAntigravityProviderHistory: true },
      },
      {
        type: "update",
        receivedAt: baseAt + 1_000,
        update: { kind: "pwragent_turn_failed", turnId: "old-fail", message: "boom" },
      },
    ];
    await writeBrainTranscript(homeDir, externalSessionId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(baseAt + 5_000).toISOString(), content: buildUserRequestEnvelope("CLI turn 1") },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(baseAt + 6_000).toISOString(), content: "CLI answer 1" },
      { step_index: 2, type: "USER_INPUT", status: "DONE", created_at: new Date(baseAt + 500_000).toISOString(), content: buildUserRequestEnvelope("CLI turn 2") },
      { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(baseAt + 501_000).toISOString(), content: "CLI answer 2" },
    ]);
    const slicedExternal = await new AntigravityBrainTranscriptReader().readPage({
      sessionId: externalSessionId,
      protocolSessionId: externalSessionId,
      rolloutRecords: externalRollout,
      overlayCut: "cut-ext",
      threadStatus: "idle",
      homeDir,
      limit: 1,
    });
    expect(slicedExternal?.replay.messages.map((m) => m.text)).toEqual(["CLI turn 2", "CLI answer 2"]);

    // 4. Shared inFlightPages: aborting the first caller must NOT abort a concurrent non-aborted caller
    const sharedReader = new AntigravityBrainTranscriptReader();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = sharedReader.readPage({
      sessionId: externalSessionId,
      protocolSessionId: externalSessionId,
      rolloutRecords: externalRollout,
      overlayCut: "cut-shared",
      threadStatus: "idle",
      homeDir,
      limit: 2,
      signal: ac1.signal,
    });
    const p2 = sharedReader.readPage({
      sessionId: externalSessionId,
      protocolSessionId: externalSessionId,
      rolloutRecords: externalRollout,
      overlayCut: "cut-shared",
      threadStatus: "idle",
      homeDir,
      limit: 2,
      signal: ac2.signal,
    });
    ac1.abort(new Error("caller-1-cancelled"));
    await expect(p1).rejects.toThrow("caller-1-cancelled");
    const res2 = await p2;
    expect(res2?.replay.messages.map((m) => m.text)).toContain("CLI answer 2");
  });
});
