import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  antigravitySubAgentTranscriptEntries,
  extractAntigravitySubAgentLaunches,
  matchAntigravitySubAgentLaunch,
  parseAntigravityTranscriptJsonl,
  readAntigravitySubAgentTranscript,
  type AntigravityTranscriptStep,
} from "../acp/antigravity-subagent-brain-transcript";

const tempDirs: string[] = [];

async function makeTempBrain(): Promise<{ homeDir: string; brainRoot: string }> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-agy-sa-"));
  tempDirs.push(homeDir);
  const brainRoot = path.join(homeDir, ".gemini", "antigravity-cli", "brain");
  await mkdir(brainRoot, { recursive: true });
  return { homeDir, brainRoot };
}

async function writeTranscript(
  brainRoot: string,
  conversationId: string,
  records: unknown[],
  filename = "transcript_full.jsonl",
): Promise<string> {
  const logsDir = path.join(brainRoot, conversationId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const filePath = path.join(logsDir, filename);
  await writeFile(filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  return filePath;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PARENT_UUID = "106e7dd1-e8ec-45f0-b617-e662ec33c86d";
const CHILD_UUID = "a2b71373-9b8d-4043-ad6f-2e8b597eab72";
const OTHER_CHILD_UUID = "b3c82484-ac9e-5154-be70-3f9c608fbc83";

describe("Antigravity sub-agent transcript parsing", () => {
  it("pairs parallel invoke_subagent calls positionally with their Created subagent results", () => {
    const launchStepArb = fc.array(
      fc.oneof(
        fc.record({
          kind: fc.constant("read_file" as const),
          status: fc.constantFrom("DONE", "ERROR"),
        }),
        fc.record({
          kind: fc.constant("invoke_subagent" as const),
          status: fc.constantFrom("DONE", "ERROR"),
          role: fc.constantFrom("Auditor A", "Auditor B", "Marker Reader"),
          typeName: fc.constantFrom("research", "self"),
          prompt: fc.constantFrom("Read alpha.txt", "Read beta.txt", "Inspect tests"),
        }),
      ),
      { minLength: 1, maxLength: 8 },
    );

    fc.assert(
      fc.property(launchStepArb, (calls) => {
        const uuids = calls.map((_, index) =>
          `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        );
        const steps: AntigravityTranscriptStep[] = [
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2027-01-01T08:54:36Z",
            tool_calls: calls.map((call) =>
              call.kind === "invoke_subagent"
                ? {
                    name: "invoke_subagent",
                    args: {
                      Role: call.role,
                      TypeName: call.typeName,
                      Prompt: call.prompt,
                    },
                  }
                : { name: "read_file", args: { Path: "/tmp/file.txt" } },
            ),
          },
          ...calls.map((call, index): AntigravityTranscriptStep => ({
            step_index: index + 2,
            source: "MODEL",
            type: "GENERIC",
            status: call.status,
            content: call.kind === "invoke_subagent" && call.status === "DONE"
              ? `Created At: 2027-01-01T01:54:40-07:00\nCompleted At: 2027-01-01T01:54:42-07:00\nCreated the following subagent:\n${JSON.stringify({ conversationId: uuids[index] })}`
              : call.status === "ERROR" ? "Error: denied" : "Showing lines 1-1 of 1",
          })),
        ];

        const launches = extractAntigravitySubAgentLaunches(steps);
        const expected = calls.flatMap((call, index) =>
          call.kind === "invoke_subagent" && call.status === "DONE"
            ? [{ conversationId: uuids[index], role: call.role, typeName: call.typeName, prompt: call.prompt }]
            : [],
        );
        expect(launches.map(({ conversationId, role, typeName, prompt }) => ({
          conversationId,
          role,
          typeName,
          prompt,
        }))).toEqual(expected);
      }),
      { numRuns: 50 },
    );
  });

  it("matches truncated task prompts and breaks identical-metadata ties by timestamp", () => {
    const longPrompt = "Inspect every module in the repository carefully. ".repeat(12).trim();
    const truncatedTask = `${longPrompt.slice(0, 359)}…`;
    const launches = [
      {
        conversationId: CHILD_UUID,
        role: "Auditor",
        typeName: "research",
        prompt: longPrompt,
        stepIndex: 1,
        createdAt: 1_000_000,
      },
      {
        conversationId: OTHER_CHILD_UUID,
        role: "Auditor",
        typeName: "research",
        prompt: longPrompt,
        stepIndex: 5,
        createdAt: 2_000_000,
      },
    ];
    expect(matchAntigravitySubAgentLaunch({
      launches,
      subAgentId: "call_1",
      card: {
        agentName: "Auditor",
        agentRole: "research",
        task: truncatedTask,
        createdAt: 2_000_050,
      },
    })?.conversationId).toBe(OTHER_CHILD_UUID);
    expect(matchAntigravitySubAgentLaunch({
      launches,
      subAgentId: CHILD_UUID,
    })?.conversationId).toBe(CHILD_UUID);
  });

  it("converts thinking, messages, tool calls, and unsettled rows deterministically", () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2027-01-01T08:54:42Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T08:54:42Z sender=${PARENT_UUID} priority=MESSAGE_PRIORITY_HIGH content=Read marker.txt verbatim.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T08:54:42Z",
        thinking: "Checking the target marker file.",
        tool_calls: [{ name: "read_file", args: { Path: "/tmp/marker.txt" } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "Created At: 2027-01-01T01:54:45-07:00\nCompleted At: 2027-01-01T01:54:45-07:00\nShowing lines 1-1 of 1\nMARKER-ALPHA-7429",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T08:54:45Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "false", toolSummary: "Check status" } },
          { name: "send_message", args: { Message: "MARKER-ALPHA-7429", Recipient: PARENT_UUID } },
        ],
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        exit_code: 1,
        error: "exit status 1",
        content: "failed",
      },
    ];

    const runningEntries = antigravitySubAgentTranscriptEntries(steps, { running: true });
    expect(runningEntries.map((entry) => entry.type)).toEqual([
      "message",
      "reasoning",
      "activity",
      "activity",
      "activity",
    ]);
    expect(runningEntries[0]).toMatchObject({ role: "user", text: "Read marker.txt verbatim." });
    expect(runningEntries[1]).toMatchObject({ type: "reasoning", content: ["Checking the target marker file."] });
    expect(runningEntries[2]).toMatchObject({
      type: "activity",
      summary: "Read marker.txt",
      status: "completed",
      details: [
        expect.objectContaining({ kind: "read", path: "/tmp/marker.txt", status: "completed" }),
        expect.objectContaining({ markdown: "Showing lines 1-1 of 1\nMARKER-ALPHA-7429" }),
      ],
    });
    expect(runningEntries[3]).toMatchObject({
      type: "activity",
      summary: "Check status",
      status: "failed",
      details: [expect.objectContaining({ kind: "command", command: expect.objectContaining({ exitCode: 1 }) })],
    });
    // Still running: unsettled send_message remains in_progress.
    expect(runningEntries[4]).toMatchObject({ type: "activity", summary: "Send message to parent", status: "in_progress" });

    // Once ended, unsettled calls claim no outcome and are not left running.
    const endedEntries = antigravitySubAgentTranscriptEntries(steps, { running: false });
    expect(endedEntries[4]).toMatchObject({ type: "activity", summary: "Send message to parent", status: "completed" });
    expect(endedEntries[4]?.type === "activity" && endedEntries[4].details[0]?.status).toBeUndefined();
  });

  it("skips blank and mid-write malformed trailing JSONL lines", () => {
    const parsed = parseAntigravityTranscriptJsonl(
      `\n{"step_index":0,"type":"USER_INPUT","content":"hi"}\n{"step_index":1,"type":"PLANNER`,
    );
    expect(parsed).toEqual([{ step_index: 0, type: "USER_INPUT", content: "hi" }]);
  });
});

describe("readAntigravitySubAgentTranscript", () => {
  it("resolves and reads a child transcript from the parent's invoke_subagent record", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T08:54:36Z",
        tool_calls: [{
          name: "invoke_subagent",
          args: { Role: "Marker Reader", TypeName: "research", Prompt: "Read marker.txt", Model: "flash" },
        }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: CHILD_UUID })}`,
      },
    ]);
    await writeTranscript(brainRoot, CHILD_UUID, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T08:54:42Z sender=${PARENT_UUID} priority=MESSAGE_PRIORITY_HIGH content=Read marker.txt\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Sent marker text to caller.",
      },
    ]);

    const replay = await readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: "call_2673690622120774470",
      card: {
        task: "Read marker.txt",
        displayTitle: "Marker Reader",
        agentName: "Marker Reader",
        agentRole: "research",
        createdAt: Date.parse("2027-01-01T08:54:36Z"),
      },
      running: false,
      homeDir,
    });

    expect(replay.threadStatus).toBe("idle");
    expect(replay.pagination).toEqual({ supportsPagination: false, hasPreviousPage: false });
    expect(replay.lastUserMessage).toBe("Read marker.txt");
    expect(replay.lastAssistantMessage).toBe("Sent marker text to caller.");
  });

  it("refuses to read a child conversation that neither belongs to nor was launched by the parent", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, []);
    await writeTranscript(brainRoot, OTHER_CHILD_UUID, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T08:54:42Z sender=99999999-9999-4999-8999-999999999999 priority=MESSAGE_PRIORITY_HIGH content=Secret\n</SYSTEM_MESSAGE>",
      },
    ]);

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: OTHER_CHILD_UUID,
      running: false,
      homeDir,
    })).rejects.toThrow("Antigravity has no saved conversation for this sub-agent.");
  });

  it("rejects symlink escapes outside the brain directory", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    const outsideDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-agy-outside-"));
    tempDirs.push(outsideDir);
    const outsideLogs = path.join(outsideDir, ".system_generated", "logs");
    await mkdir(outsideLogs, { recursive: true });
    await writeFile(
      path.join(outsideLogs, "transcript_full.jsonl"),
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "secret" }) + "\n",
      "utf8",
    );
    await symlink(outsideDir, path.join(brainRoot, CHILD_UUID));

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: CHILD_UUID,
      running: false,
      homeDir,
    })).rejects.toThrow("Antigravity has no saved conversation for this sub-agent.");
  });
});
