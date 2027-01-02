import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  AntigravitySeparateThreadError,
  antigravitySubAgentTranscriptEntries,
  extractAntigravitySubAgentLaunches,
  extractAntigravitySubAgentLaunchesFromJsonl,
  matchAntigravitySubAgentLaunch,
  parseAntigravityTranscriptJsonl,
  readAntigravitySubAgentTranscript,
  type AntigravitySubAgentLaunch,
  type AntigravityTranscriptStep,
} from "../acp/antigravity-subagent-brain-transcript";
import { truncateSubAgentText } from "../app-server/codex-native-subagents";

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
const THIRD_CHILD_UUID = "c4d93595-bd0f-6265-cf81-40ad7190cd94";

describe("Antigravity sub-agent transcript parsing", () => {
  it("pairs parallel invoke_subagent calls positionally and ignores non-DONE or spoofed outputs", () => {
    const launchStepArb = fc.array(
      fc.oneof(
        fc.record({
          kind: fc.constant("read_file" as const),
          status: fc.constantFrom("DONE", "ERROR", "RUNNING"),
          spoofSubagent: fc.boolean(),
        }),
        fc.record({
          kind: fc.constant("invoke_subagent" as const),
          status: fc.constantFrom("DONE", "ERROR", "RUNNING", "CANCELLED"),
          role: fc.constantFrom("Auditor A", "Auditor B", "Marker Reader"),
          typeName: fc.constantFrom("research", "self"),
          prompt: fc.constantFrom("Read alpha.txt", "Read beta.txt", "Inspect tests"),
          nestedMeta: fc.boolean(),
        }),
      ),
      { minLength: 1, maxLength: 8, size: "max" },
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
          ...calls.map((call, index): AntigravityTranscriptStep => {
            if (call.kind === "invoke_subagent") {
              const payload = call.nestedMeta
                ? { meta: { nested: true }, conversationId: uuids[index] }
                : { conversationId: uuids[index] };
              return {
                step_index: index + 2,
                source: "MODEL",
                type: "GENERIC",
                status: call.status,
                content: call.status === "DONE" || call.status === "RUNNING"
                  ? `Created At: 2027-01-01T01:54:40-07:00\nCompleted At: 2027-01-01T01:54:42-07:00\nCreated the following subagent:\n${JSON.stringify(payload)}`
                  : "Error: denied",
              };
            }
            return {
              step_index: index + 2,
              source: "MODEL",
              type: "GENERIC",
              status: call.status,
              content: call.spoofSubagent
                ? `Showing lines 1-2 of 2\nCreated the following subagent:\n${JSON.stringify({ conversationId: uuids[index] })}`
                : "Showing lines 1-1 of 1",
            };
          }),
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

  it("fast JSONL launch scanner matches full parse while skipping non-subagent lines", () => {
    const turnArb = fc.oneof(
      fc.record({ kind: fc.constant("ordinary" as const), payloadSize: fc.integer({ min: 10, max: 200 }) }),
      fc.record({
        kind: fc.constant("subagent" as const),
        role: fc.constantFrom("Alpha", "Beta"),
        prompt: fc.constantFrom("Check auth", "Check billing"),
        ok: fc.boolean(),
      }),
    );

    fc.assert(
      fc.property(fc.array(turnArb, { minLength: 1, maxLength: 16, size: "max" }), (turns) => {
        const lines: string[] = [];
        let stepIndex = 0;
        let subCount = 0;
        for (const turn of turns) {
          if (turn.kind === "ordinary") {
            lines.push(JSON.stringify({
              step_index: stepIndex++,
              type: "PLANNER_RESPONSE",
              tool_calls: [{ name: "read_file", args: { Path: "/repo/file.ts" } }],
            }));
            lines.push(JSON.stringify({
              step_index: stepIndex++,
              type: "GENERIC",
              status: "DONE",
              content: "x".repeat(turn.payloadSize),
            }));
          } else {
            subCount += 1;
            const uuid = `00000000-0000-4000-8000-${String(subCount).padStart(12, "0")}`;
            lines.push(JSON.stringify({
              step_index: stepIndex++,
              type: "PLANNER_RESPONSE",
              created_at: "2027-01-01T08:54:36Z",
              tool_calls: [{ name: "invoke_subagent", args: { Role: turn.role, TypeName: "research", Prompt: turn.prompt } }],
            }));
            lines.push(JSON.stringify({
              step_index: stepIndex++,
              type: "GENERIC",
              status: turn.ok ? "DONE" : "ERROR",
              content: turn.ok
                ? `Created the following subagent:\n${JSON.stringify({ conversationId: uuid })}`
                : "Error: failed",
            }));
          }
        }
        const jsonl = lines.join("\n") + "\n";
        const stats = { linesParsed: 0 };
        const fast = extractAntigravitySubAgentLaunchesFromJsonl(jsonl, stats);
        const full = extractAntigravitySubAgentLaunches(parseAntigravityTranscriptJsonl(jsonl));
        expect(fast).toEqual(full);
        expect(stats.linesParsed).toBeLessThanOrEqual(subCount * 2);
      }),
      { numRuns: 40 },
    );
  });

  it("never misbinds contradicting metadata, ambiguous ties, or missing known UUIDs", () => {
    const launchArb = fc.record({
      conversationId: fc.constantFrom(CHILD_UUID, OTHER_CHILD_UUID, THIRD_CHILD_UUID),
      role: fc.constantFrom("Auditor A", "Auditor B", undefined),
      typeName: fc.constantFrom("research", "self", undefined),
      prompt: fc.constantFrom("Audit auth module", "Audit billing module", undefined),
      stepIndex: fc.integer({ min: 1, max: 20 }),
      createdAt: fc.constantFrom(1_000_000, 1_005_000, 2_000_000),
    });

    fc.assert(
      fc.property(
        fc.array(launchArb, { minLength: 1, maxLength: 6, size: "max" }),
        fc.record({
          subAgentId: fc.constantFrom("call_1", CHILD_UUID, OTHER_CHILD_UUID, THIRD_CHILD_UUID),
          agentName: fc.constantFrom("Auditor A", "Auditor B", "Unmatched Role", undefined),
          agentRole: fc.constantFrom("research", undefined),
          task: fc.constantFrom("Audit auth module", "Audit billing module", "Unmatched task", undefined),
          createdAt: fc.constantFrom(1_000_010, 1_005_010, 2_000_010, undefined),
        }),
        (launches, query) => {
          const matched = matchAntigravitySubAgentLaunch({
            launches,
            subAgentId: query.subAgentId,
            card: {
              agentName: query.agentName,
              agentRole: query.agentRole,
              task: query.task,
              createdAt: query.createdAt,
            },
          });
          if (!matched) return;
          if (/^[0-9a-f-]{36}$/i.test(query.subAgentId)) {
            // Known UUID must never resolve to a different sibling UUID.
            expect(matched.conversationId.toLowerCase()).toBe(query.subAgentId.toLowerCase());
            return;
          }
          if (query.agentName && matched.role) {
            expect(matched.role).toBe(query.agentName);
          }
          if (query.agentRole && matched.typeName) {
            expect(matched.typeName).toBe(query.agentRole);
          }
          if (query.task && matched.prompt) {
            expect(matched.prompt).toBe(query.task);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  it("matches truncateSubAgentText ('...') and Unicode ('…') prompts and breaks distinct timestamp ties", () => {
    const longPrompt = "Inspect every module in the repository carefully. ".repeat(12).trim();
    const asciiTruncatedTask = truncateSubAgentText(longPrompt, 360);
    expect(asciiTruncatedTask.endsWith("...")).toBe(true);
    const unicodeTruncatedTask = `${longPrompt.slice(0, 359)}…`;
    const launches: AntigravitySubAgentLaunch[] = [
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
        task: asciiTruncatedTask,
        createdAt: 2_000_050,
      },
    })?.conversationId).toBe(OTHER_CHILD_UUID);
    expect(matchAntigravitySubAgentLaunch({
      launches,
      subAgentId: "call_1",
      card: {
        agentName: "Auditor",
        agentRole: "research",
        task: unicodeTruncatedTask,
        createdAt: 1_000_050,
      },
    })?.conversationId).toBe(CHILD_UUID);
    expect(matchAntigravitySubAgentLaunch({
      launches,
      subAgentId: CHILD_UUID,
    })?.conversationId).toBe(CHILD_UUID);
  });

  it("rejects ambiguous parallel launches, contradicting siblings, and missing known UUID fallback", () => {
    const parallelLaunches: AntigravitySubAgentLaunch[] = [
      {
        conversationId: CHILD_UUID,
        role: "Auditor",
        typeName: "research",
        prompt: "Audit repo",
        stepIndex: 1,
        createdAt: 1_000_000,
      },
      {
        conversationId: OTHER_CHILD_UUID,
        role: "Auditor",
        typeName: "research",
        prompt: "Audit repo",
        stepIndex: 1,
        createdAt: 1_000_000,
      },
    ];
    // Identical parallel launches at the same timestamp must not guess.
    expect(matchAntigravitySubAgentLaunch({
      launches: parallelLaunches,
      subAgentId: "call_2",
      card: { agentName: "Auditor", agentRole: "research", task: "Audit repo", createdAt: 1_000_010 },
    })).toBeUndefined();

    // Known UUID missing from parent launches must never fall through to a sibling.
    expect(matchAntigravitySubAgentLaunch({
      launches: [parallelLaunches[0]!],
      subAgentId: THIRD_CHILD_UUID,
      card: { agentName: "Auditor", agentRole: "research", task: "Audit repo", createdAt: 1_000_010 },
    })).toBeUndefined();

    // Contradicting role/prompt with matching agentRole or nearby timestamp must never match.
    expect(matchAntigravitySubAgentLaunch({
      launches: [parallelLaunches[0]!],
      subAgentId: "call_3",
      card: { agentName: "Other Worker", agentRole: "research", task: "Different task", createdAt: 1_000_010 },
    })).toBeUndefined();
  });

  it("converts thinking, messages, RUNNING/CANCELLED/ERROR tools, and interleaved task notifications", () => {
    const steps: AntigravityTranscriptStep[] = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2027-01-01T08:54:42Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T08:54:42Z sender=${PARENT_UUID} priority=MESSAGE_PRIORITY_HIGH content=Read marker.txt verbatim (note literal </SYSTEM_MESSAGE> inside prompt).\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T08:54:42Z",
        thinking: "Checking the target marker file.",
        tool_calls: [
          { name: "read_file", args: { Path: "/tmp/marker.txt" } },
          { name: "run_command", args: { CommandLine: "sleep 10", toolSummary: "Long check" } },
        ],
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
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-01T08:54:46Z sender=${CHILD_UUID}/task-26 priority=MESSAGE_PRIORITY_HIGH content=Task finished.\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        content: "Running in background",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2027-01-01T08:54:47Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "false", toolSummary: "Check status" } },
          { name: "run_command", args: { CommandLine: "echo cancel", toolSummary: "Cancelled check" } },
          { name: "send_message", args: { Message: "MARKER-ALPHA-7429", Recipient: PARENT_UUID } },
        ],
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        exit_code: 1,
        error: "exit status 1",
        content: "failed",
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "GENERIC",
        status: "CANCELLED",
        content: "cancelled",
      },
    ];

    const runningEntries = antigravitySubAgentTranscriptEntries(steps, { running: true });
    expect(runningEntries.map((entry) => entry.type)).toEqual([
      "message",
      "reasoning",
      "activity",
      "activity",
      "activity",
      "activity",
      "activity",
      "activity",
    ]);
    // Literal </SYSTEM_MESSAGE> inside prompt must not truncate content.
    expect(runningEntries[0]).toMatchObject({
      role: "user",
      text: "Read marker.txt verbatim (note literal </SYSTEM_MESSAGE> inside prompt).",
    });
    expect(runningEntries[1]).toMatchObject({ type: "reasoning", content: ["Checking the target marker file."] });
    expect(runningEntries[2]).toMatchObject({
      type: "activity",
      summary: "Read marker.txt",
      status: "completed",
    });
    // Interleaved background task SYSTEM_MESSAGE did not clear pendingTools:
    // the second tool call still paired with its GENERIC RUNNING result and stayed in_progress.
    expect(runningEntries[3]).toMatchObject({
      type: "activity",
      summary: "Long check",
      status: "in_progress",
    });
    // Background task notification renders as an activity, not a user message.
    expect(runningEntries[4]).toMatchObject({
      type: "activity",
      summary: "Background task result",
      status: "completed",
    });
    expect(runningEntries[5]).toMatchObject({
      type: "activity",
      summary: "Check status",
      status: "failed",
      details: [expect.objectContaining({ kind: "command", command: expect.objectContaining({ exitCode: 1 }) })],
    });
    expect(runningEntries[6]).toMatchObject({
      type: "activity",
      summary: "Cancelled check",
      status: "cancelled",
    });
    // Still running: unsettled send_message remains in_progress.
    expect(runningEntries[7]).toMatchObject({ type: "activity", summary: "Send message to parent", status: "in_progress" });

    // Once ended, unsettled/RUNNING calls are no longer left in_progress.
    const endedEntries = antigravitySubAgentTranscriptEntries(steps, { running: false });
    expect(endedEntries[3]).toMatchObject({ type: "activity", summary: "Long check", status: "completed" });
    expect(endedEntries[7]).toMatchObject({ type: "activity", summary: "Send message to parent", status: "completed" });
    expect(endedEntries[7]?.type === "activity" && endedEntries[7].details[0]?.status).toBeUndefined();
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

  it("reads a known child UUID via case-insensitive sender check even when parent launches only list a sibling", async () => {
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
          args: { Role: "Auditor", TypeName: "research", Prompt: "Audit repo" },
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
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT_UUID} content=Wrong sibling\n</SYSTEM_MESSAGE>`,
      },
    ]);
    await writeTranscript(brainRoot, OTHER_CHILD_UUID, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT_UUID.toUpperCase()} content=Right child\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Right child answer.",
      },
    ]);

    const replay = await readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: OTHER_CHILD_UUID,
      card: { agentName: "Auditor", agentRole: "research", task: "Audit repo", createdAt: Date.parse("2027-01-01T08:54:36Z") },
      running: false,
      homeDir,
    });

    expect(replay.lastUserMessage).toBe("Right child");
    expect(replay.lastAssistantMessage).toBe("Right child answer.");
  });

  it("throws AntigravitySeparateThreadError when the resolved child is already registered", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "Reader", Prompt: "Read" } }],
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
      { step_index: 0, type: "USER_INPUT", content: "Secret" },
    ]);

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: "call_1",
      card: { agentName: "Reader", task: "Read" },
      running: false,
      homeDir,
      isRegisteredConversation: (id) => id === CHILD_UUID,
    })).rejects.toBeInstanceOf(AntigravitySeparateThreadError);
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

  it("does not authorize a conversation whose first SYSTEM_MESSAGE is a task notification", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, []);
    await writeTranscript(brainRoot, OTHER_CHILD_UUID, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT_UUID}/task-1 content=Background task\n</SYSTEM_MESSAGE>`,
      },
    ]);

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: OTHER_CHILD_UUID,
      running: false,
      homeDir,
    })).rejects.toThrow("Antigravity has no saved conversation for this sub-agent.");
  });

  it("ignores sender= tokens inside message body text for both authorization and task classification", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, []);
    // Body mentions sender=<PARENT_UUID>, but header has no sender= attribute.
    await writeTranscript(brainRoot, OTHER_CHILD_UUID, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] priority=MESSAGE_PRIORITY_HIGH content=Quoted log: sender=${PARENT_UUID}\n</SYSTEM_MESSAGE>`,
      },
    ]);

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: OTHER_CHILD_UUID,
      running: false,
      homeDir,
    })).rejects.toThrow("Antigravity has no saved conversation for this sub-agent.");

    // Header has legitimate parent sender, while body mentions a task sender: must stay role="user".
    const entries = antigravitySubAgentTranscriptEntries([
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT_UUID} content=Investigate sender=${CHILD_UUID}/task-42 failure.\n</SYSTEM_MESSAGE>`,
      },
    ], { running: false });
    expect(entries).toEqual([
      expect.objectContaining({
        type: "message",
        role: "user",
        text: `Investigate sender=${CHILD_UUID}/task-42 failure.`,
      }),
    ]);
  });

  it("rejects empty or unrecognized brain transcripts and falls through from invalid transcript_full.jsonl to transcript.jsonl", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "invoke_subagent", args: { Role: "Reader", Prompt: "Check" } }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: `Created the following subagent:\n${JSON.stringify({ conversationId: CHILD_UUID })}`,
      },
    ]);
    // Write a non-empty but malformed/unrecognized transcript_full.jsonl.
    const logsDir = path.join(brainRoot, CHILD_UUID, ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await writeFile(path.join(logsDir, "transcript_full.jsonl"), "   \n{\"step_index\":0,\"type\":\"UNKNOWN\"}\n", "utf8");

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: "call_1",
      card: { agentName: "Reader", task: "Check" },
      running: false,
      homeDir,
    })).rejects.toThrow("Antigravity has no saved conversation for this sub-agent.");

    // Adding a valid transcript.jsonl lets the reader fall through cleanly.
    await writeTranscript(brainRoot, CHILD_UUID, [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Recovered from transcript.jsonl" },
    ], "transcript.jsonl");

    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: "call_1",
      card: { agentName: "Reader", task: "Check" },
      running: false,
      homeDir,
    })).resolves.toMatchObject({ lastAssistantMessage: "Recovered from transcript.jsonl" });
  });

  it("rechecks separate-thread registration after async child file reads", async () => {
    const { homeDir, brainRoot } = await makeTempBrain();
    await writeTranscript(brainRoot, PARENT_UUID, []);
    await writeTranscript(brainRoot, CHILD_UUID, [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${PARENT_UUID} content=Hello\n</SYSTEM_MESSAGE>`,
      },
    ]);

    let calls = 0;
    await expect(readAntigravitySubAgentTranscript({
      parentIds: [PARENT_UUID],
      subAgentId: CHILD_UUID,
      running: false,
      homeDir,
      isRegisteredConversation: () => {
        calls += 1;
        return calls >= 2;
      },
    })).rejects.toBeInstanceOf(AntigravitySeparateThreadError);
    expect(calls).toBeGreaterThanOrEqual(2);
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
