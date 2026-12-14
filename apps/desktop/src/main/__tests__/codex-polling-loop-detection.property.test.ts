import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  AppServerNotification,
  ThreadToolInvocationRecord,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildPwrAgentCapabilityOrientation,
  CREATE_JOB_MONITOR,
  HANDOFF_TASK,
} from "../agent-tools/pwragent-capability-orientation";
import { TOKEN_MISER_CODE_MODE_TOOL_DESCRIPTION_GUIDANCE } from "../app-server/codex-thread-config";
import {
  MonitorJobHeuristicDetector,
  MonitorJobSuggestionDetector,
  TIGHT_POLLING_SUGGESTION,
  type MonitorJobObservation,
  type MonitorJobSuggestionKind,
} from "../app-server/monitor-job-suggestion";
import {
  detectNoisyPolling,
  extractPollingYieldTimeMs,
  isEmptyPollingOutput,
  mergeLargeToolOutputIncident,
  normalizeCodeModePollingCommand,
  pollingMetadataFromNotification,
  toolInvocationFromNotification,
} from "../app-server/tool-invocation-accounting";

function codexWaitFunctionCallOutputNotification(params: {
  id: string;
  cellId: string;
  body?: string;
  asContentArray?: boolean;
  turnId?: string;
}): AppServerNotification {
  const text = params.body === undefined
    ? `Script running with cell ID ${params.cellId}\nOutput:\n(empty)`
    : `Script running with cell ID ${params.cellId}\nOutput:\n${params.body}`;
  return {
    method: "item/completed",
    params: {
      threadId: "thread-1",
      turnId: params.turnId ?? "turn-1",
      item: {
        id: params.id,
        type: "functionCallOutput",
        name: "wait",
        namespace: null,
        output: params.asContentArray
          ? [{ type: "input_text", text }]
          : text,
      },
    },
  } as unknown as AppServerNotification;
}

function codexTerminalInteractionNotification(params: {
  itemId: string;
  processId: string;
  stdin: string;
  turnId?: string;
}): AppServerNotification {
  return {
    method: "item/commandExecution/terminalInteraction",
    params: {
      threadId: "thread-1",
      turnId: params.turnId ?? "turn-1",
      itemId: params.itemId,
      processId: params.processId,
      stdin: params.stdin,
    },
  } as unknown as AppServerNotification;
}

describe("Codex empty and short-lived wait/write_stdin polling detection properties", () => {
  it("observes Codex v2 functionCallOutput wait items as polling on the extracted cell ID", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[a-zA-Z0-9_-]{1,16}$/),
      fc.boolean(),
      (cellId, asContentArray) => {
        const notification = codexWaitFunctionCallOutputNotification({
          id: `wait-${cellId}`,
          cellId,
          asContentArray,
        });
        const record = toolInvocationFromNotification({
          backend: "codex",
          notification,
          now: 1_800_000_000_000,
          includeSmallTools: true,
        });
        const meta = pollingMetadataFromNotification({ notification });
        expect(record).toMatchObject({
          category: "polling",
          toolName: "wait",
          normalizedCommand: `wait cell ${cellId}`,
          sessionId: cellId,
        });
        expect(meta?.emptyPollOutput).toBe(true);
      },
    ));
  });

  it("observes empty terminalInteraction events as distinct write_stdin polls and ignores non-empty stdin", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/),
      fc.string({ minLength: 1, maxLength: 16 }),
      (processId, nonEmptyStdin) => {
        const first = codexTerminalInteractionNotification({
          itemId: "cmd-1",
          processId,
          stdin: "",
        });
        const second = codexTerminalInteractionNotification({
          itemId: "cmd-1",
          processId,
          stdin: "",
        });
        const firstRecord = toolInvocationFromNotification({
          backend: "codex",
          notification: first,
          now: 1_800_000_000_000,
          includeSmallTools: true,
        });
        const sameFirstRecord = toolInvocationFromNotification({
          backend: "codex",
          notification: first,
          now: 1_800_000_000_000,
          includeSmallTools: true,
        });
        const secondRecord = toolInvocationFromNotification({
          backend: "codex",
          notification: second,
          now: 1_800_000_001_000,
          includeSmallTools: true,
        });
        const writeRecord = toolInvocationFromNotification({
          backend: "codex",
          notification: codexTerminalInteractionNotification({
            itemId: "cmd-1",
            processId,
            stdin: nonEmptyStdin,
          }),
          now: 1_800_000_002_000,
          includeSmallTools: true,
        });

        expect(firstRecord).toMatchObject({
          category: "polling",
          toolName: "write_stdin",
          normalizedCommand: `poll session ${processId}`,
          processId,
          sessionId: processId,
        });
        expect(sameFirstRecord?.invocationId).toBe(firstRecord?.invocationId);
        expect(secondRecord?.invocationId).not.toBe(firstRecord?.invocationId);
        expect(writeRecord?.category).not.toBe("polling");
      },
    ));
  });

  it("classifies empty running cell/session banners as empty and real output or exit banners as non-empty", () => {
    fc.assert(fc.property(
      fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}$/),
      fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 _.-]{2,32}$/),
      (id, meaningfulLine) => {
        fc.pre(meaningfulLine.trim().toLowerCase() !== "(empty)");
        expect(isEmptyPollingOutput("")).toBe(true);
        expect(isEmptyPollingOutput(`Script running with cell ID ${id}\nOutput:\n(empty)`)).toBe(true);
        expect(isEmptyPollingOutput(`Script running with cell ID ${id}\nOutput:\n   `)).toBe(true);
        expect(isEmptyPollingOutput(`Chunk ID: c1\nWall time: 1.000s\nProcess running with session ID ${id}\nOutput:\n`)).toBe(true);
        expect(isEmptyPollingOutput(`Script running with cell ID ${id}\nOutput:\n${meaningfulLine}`)).toBe(false);
        expect(isEmptyPollingOutput(`Process running with session ID ${id}\nOutput:\n${meaningfulLine}`)).toBe(false);
        expect(isEmptyPollingOutput(`Process exited with code 0\nOutput:\n`)).toBe(false);
      },
    ));
  });

  it("extracts yield_time_ms from direct calls and JS exec wrappers around write_stdin and wait", () => {
    fc.assert(fc.property(
      fc.constantFrom(1, 100, 1_000, 5_000, 60_000, 300_000),
      fc.integer({ min: 1, max: 99_999 }),
      (yieldMs, id) => {
        expect(extractPollingYieldTimeMs({
          toolName: "wait",
          args: { cell_id: String(id), yield_time_ms: yieldMs },
        })).toBe(yieldMs);
        const jsScript = `const r = await tools.write_stdin({ session_id: ${id}, chars: "", yield_time_ms: ${yieldMs} }); text(r.output);`;
        expect(normalizeCodeModePollingCommand(jsScript)).toEqual({
          category: "polling",
          normalizedCommand: `poll session ${id}`,
        });
        expect(extractPollingYieldTimeMs({
          toolName: "exec",
          args: { input: jsScript },
        })).toBe(yieldMs);
      },
    ));
  });

  it("triggers on consecutive short-lived empty wait/write_stdin loops before 30 seconds elapse", () => {
    fc.assert(fc.property(
      fc.constantFrom("wait" as const, "write_stdin" as const),
      fc.constantFrom(1, 100, 1_000, 5_000),
      fc.integer({ min: 3, max: 7 }),
      (toolName, intervalMs, count) => {
        const detector = new MonitorJobSuggestionDetector();
        let triggeredAt = -1;
        for (let i = 0; i < count; i += 1) {
          const triggered = detector.observe({
            backend: "codex",
            threadId: "thread-1",
            turnId: "turn-1",
            invocationId: `poll-${i}`,
            toolName,
            category: "polling",
            normalizedCommand: toolName === "wait" ? "wait cell 42" : "poll session 27324",
            observedAt: 1_000_000 + i * intervalMs,
            outputChars: 0,
          });
          if (triggered) {
            expect(triggeredAt).toBe(-1);
            triggeredAt = i;
          }
        }
        // Three consecutive empty polls at <=5s intervals must trigger by the 3rd call (index 2).
        expect(triggeredAt).toBeGreaterThanOrEqual(0);
        expect(triggeredAt).toBeLessThanOrEqual(2);
      },
    ));
  });

  it("matches the full-history tight-and-sustained polling oracle across arbitrary event streams", () => {
    type Step =
      | {
          kind: "poll";
          toolName: "wait" | "write_stdin";
          target: "a" | "b";
          empty: boolean;
          yieldTimeMs: number | undefined;
          gapMs: number;
          duplicateOfPrevious: boolean;
        }
      | {
          kind: "work";
          gapMs: number;
        };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      {
        weight: 4,
        arbitrary: fc.record({
          kind: fc.constant("poll" as const),
          toolName: fc.constantFrom("wait" as const, "write_stdin" as const),
          target: fc.constantFrom("a" as const, "b" as const),
          empty: fc.boolean(),
          yieldTimeMs: fc.constantFrom(1, 100, 1_000, 5_000, 60_000, undefined),
          gapMs: fc.constantFrom(10, 1_000, 5_000, 15_000, 16_000, 30_000),
          duplicateOfPrevious: fc.boolean(),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("work" as const),
          gapMs: fc.constantFrom(100, 5_000),
        }),
      },
    );

    fc.assert(fc.property(
      fc.array(stepArb, { minLength: 1, maxLength: 30, size: "max" }),
      (steps) => {
        const detector = new MonitorJobSuggestionDetector();
        let now = 1_000_000;
        let suggested = false;
        let lastInvocationId: string | undefined;
        const seen = new Set<string>();
        const checksByKey = new Map<string, number[]>();
        const emptyStreakByKey = new Map<string, { count: number; tiny: number; lastAt: number }>();

        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index]!;
          now += step.gapMs;
          if (step.kind === "work") {
            const obs: MonitorJobObservation = {
              backend: "codex",
              threadId: "thread-1",
              turnId: "turn-1",
              invocationId: `work-${index}`,
              toolName: "commandExecution",
              category: "file-io",
              normalizedCommand: "cat README.md",
              observedAt: now,
              outputChars: 200,
            };
            const actual = detector.observeWithReason(obs);
            if (!suggested) {
              emptyStreakByKey.clear();
            }
            expect(actual).toBeUndefined();
            continue;
          }

          const invocationId =
            step.duplicateOfPrevious && lastInvocationId
              ? lastInvocationId
              : `poll-${index}`;
          lastInvocationId = invocationId;
          const normalizedCommand =
            step.toolName === "wait"
              ? `wait cell ${step.target}`
              : `poll session ${step.target}`;
          const obs: MonitorJobObservation = {
            backend: "codex",
            threadId: "thread-1",
            turnId: "turn-1",
            invocationId,
            toolName: step.toolName,
            category: "polling",
            normalizedCommand,
            observedAt: now,
            outputChars: step.empty ? 48 : 200,
            emptyPollOutput: step.empty,
            ...(step.yieldTimeMs !== undefined ? { yieldTimeMs: step.yieldTimeMs } : {}),
          };

          let expected: MonitorJobSuggestionKind | undefined;
          if (!suggested && !seen.has(invocationId)) {
            seen.add(invocationId);
            const key = `turn-1:${normalizedCommand}`;
            const largeYield = step.yieldTimeMs !== undefined && step.yieldTimeMs > 5_000;
            const tinyYield = step.yieldTimeMs !== undefined && step.yieldTimeMs <= 1_000;
            if (!step.empty || largeYield) {
              emptyStreakByKey.delete(key);
            } else {
              const prev = emptyStreakByKey.get(key);
              const continues = prev !== undefined && now - prev.lastAt >= 0 && now - prev.lastAt <= 15_000;
              const next = continues
                ? { count: prev.count + 1, tiny: tinyYield ? prev.tiny + 1 : 0, lastAt: now }
                : { count: 1, tiny: tinyYield ? 1 : 0, lastAt: now };
              emptyStreakByKey.set(key, next);
              if (next.tiny >= 2 || next.count >= 3) {
                expected = "tight-poll";
                suggested = true;
              }
            }
            if (!expected) {
              const history = (checksByKey.get(key) ?? []).filter((time) => now - time <= 10 * 60_000);
              history.push(now);
              checksByKey.set(key, history);
              if (history.length >= 3 && now - history[0]! >= 30_000) {
                expected = "sustained-poll";
                suggested = true;
              }
            }
          }

          expect(detector.observeWithReason(obs)).toBe(expected);
        }
      },
    ));
  });

  it("flags 5+ short-interval empty wait/write_stdin polls in detectNoisyPolling", () => {
    fc.assert(fc.property(
      fc.constantFrom("wait" as const, "write_stdin" as const),
      fc.integer({ min: 100, max: 14_000 }),
      (toolName, intervalMs) => {
        const records: ThreadToolInvocationRecord[] = Array.from({ length: 5 }, (_, index) => ({
          backend: "codex",
          category: "polling",
          debugLines: 0,
          errorLines: 0,
          estimatedOutputTokens: 0,
          infoLines: 0,
          invocationId: `short-poll-${index}`,
          itemId: `short-poll-${index}`,
          noisy: false,
          normalizedCommand: toolName === "wait" ? "wait cell 42" : "poll session 27324",
          observedAt: 1_800_000_000_000 + index * intervalMs,
          outputChars: 0,
          outputLines: 0,
          outputTruncated: false,
          sessionId: toolName === "wait" ? "42" : "27324",
          status: "completed",
          threadId: "thread-1",
          toolName,
          turnId: "turn-1",
          updatedAt: 1_800_000_000_000 + index * intervalMs,
          warningLines: 0,
        }));
        const detection = detectNoisyPolling({
          current: records[4]!,
          now: records[4]!.observedAt,
          recent: records.slice(0, 4),
        });
        expect(detection?.alert.kind).toBe("noisy-polling");
        expect(detection?.invocationIds).toHaveLength(5);
      },
    ));
  });

  it("flags tight empty wait loop with yield_time_ms=1000 on the 2nd consecutive call", () => {
    const detector = new MonitorJobSuggestionDetector();
    const first = detector.observeWithReason({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      invocationId: "wait-1",
      toolName: "wait",
      category: "polling",
      normalizedCommand: "wait cell 42",
      observedAt: 1_000_000,
      outputChars: 48,
      emptyPollOutput: true,
      yieldTimeMs: 1_000,
    });
    const second = detector.observeWithReason({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      invocationId: "wait-2",
      toolName: "wait",
      category: "polling",
      normalizedCommand: "wait cell 42",
      observedAt: 1_001_000,
      outputChars: 48,
      emptyPollOutput: true,
      yieldTimeMs: 1_000,
    });
    expect(first).toBeUndefined();
    expect(second).toBe("tight-poll");
  });

  it("routes tight empty ambiguous Code Mode exec loops with polling hints to the heuristic detector", () => {
    const detector = new MonitorJobHeuristicDetector();
    let evidence;
    for (let index = 0; index < 3; index += 1) {
      evidence = detector.observeInvocation({
        invocation: {
          backend: "codex",
          category: "unknown",
          debugLines: 0,
          errorLines: 0,
          estimatedOutputTokens: 0,
          infoLines: 0,
          invocationId: `exec-${index}`,
          itemId: `exec-${index}`,
          noisy: false,
          normalizedCommand: "exec",
          observedAt: 1_000_000 + index * 2_000,
          outputChars: 0,
          outputLines: 0,
          outputTruncated: false,
          status: "completed",
          threadId: "thread-1",
          toolName: "exec",
          turnId: "turn-1",
          updatedAt: 1_000_000 + index * 2_000,
          warningLines: 0,
        },
        inputPreview: "await tools.exec_command({ cmd: 'echo check' }); await tools.write_stdin({ session_id: 9, yield_time_ms: 1000 });",
        emptyPollOutput: true,
        yieldTimeMs: 1_000,
      });
    }
    expect(evidence?.invocations).toHaveLength(3);
  });

  it("delivers Codex wait/write_stdin yield guidance on Codex orientation and Code Mode tool descriptions only", () => {
    const has = (name: string) => name === HANDOFF_TASK || name === CREATE_JOB_MONITOR;
    const codexOrientation = buildPwrAgentCapabilityOrientation(has, "codex");
    const codexDirectOrientation = buildPwrAgentCapabilityOrientation(has, "codexDirect");
    const claudeOrientation = buildPwrAgentCapabilityOrientation(has, "claude");
    const acpOrientation = buildPwrAgentCapabilityOrientation(has, "acp");

    expect(codexOrientation).toContain("yield_time_ms");
    expect(codexOrientation).toContain("60000-300000ms");
    expect(codexDirectOrientation).toContain("yield_time_ms");
    expect(claudeOrientation).not.toContain("write_stdin");
    expect(acpOrientation).not.toContain("write_stdin");
    expect(TOKEN_MISER_CODE_MODE_TOOL_DESCRIPTION_GUIDANCE).toContain("yield_time_ms");
    expect(TIGHT_POLLING_SUGGESTION).toContain("60000-300000 ms");
  });

  it("handles JSON-quoted keys, numeric separators, and non-empty quoted chars in Code Mode exec scripts", () => {
    const quotedPoll = 'const r = await tools.write_stdin({ "session_id": 27324, "chars": "", "yield_time_ms": 1_000 }); text(r.output);';
    expect(normalizeCodeModePollingCommand(quotedPoll)).toEqual({
      category: "polling",
      normalizedCommand: "poll session 27324",
    });
    expect(extractPollingYieldTimeMs({
      toolName: "exec",
      args: { input: quotedPoll },
    })).toBe(1_000);

    // Pinned MBT counterexample: quoted `"chars": "q"` is a stdin write, never a read-only poll.
    const quotedWrite = 'const r = await tools.write_stdin({ session_id: 27324, "chars": "q", "yield_time_ms": 1000 }); text(r.output);';
    expect(normalizeCodeModePollingCommand(quotedWrite)).toBeUndefined();
  });

  it("does not lose an empty-poll streak when an empty unknown exec item/completed arrives before observeCodexCodeModeOutput", () => {
    const detector = new MonitorJobSuggestionDetector();
    // Call 0 arrives from observeCodexCodeModeOutput with full script + yield_time_ms=1000.
    expect(detector.observeWithReason({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      invocationId: "tool:codex:thread-1:turn-1:call-0",
      toolName: "exec",
      category: "polling",
      normalizedCommand: "poll session 27324",
      observedAt: 1_000_000,
      outputChars: 0,
      emptyPollOutput: true,
      yieldTimeMs: 1_000,
    })).toBeUndefined();

    // Call 1's bare item/completed (functionCallOutput without script args) races ahead of HTTP reducer observation.
    expect(detector.observeWithReason({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      invocationId: "tool:codex:thread-1:turn-1:call-1",
      toolName: "exec",
      category: "unknown",
      normalizedCommand: "exec",
      observedAt: 1_001_000,
      outputChars: 0,
      emptyPollOutput: true,
    })).toBeUndefined();

    // Call 1's observeCodexCodeModeOutput arrives 5ms later with full script args and must still trigger tight-poll!
    expect(detector.observeWithReason({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-1",
      invocationId: "tool:codex:thread-1:turn-1:call-1",
      toolName: "exec",
      category: "polling",
      normalizedCommand: "poll session 27324",
      observedAt: 1_001_005,
      outputChars: 0,
      emptyPollOutput: true,
      yieldTimeMs: 1_000,
    })).toBe("tight-poll");
  });

  it("keeps noisy-polling alert invocationIds bounded and counts exact without double-counting across 400 rapid polls", () => {
    let aggregate: ReturnType<typeof mergeLargeToolOutputIncident>["aggregate"] | undefined;
    let totalReturnedIds = 0;
    let expectedTotalChars = 0;
    const recent: Array<ThreadToolInvocationRecord & { emptyPollOutput?: boolean; yieldTimeMs?: number }> = [];
    for (let i = 0; i < 400; i += 1) {
      const outputChars = 48 + (i % 7);
      expectedTotalChars += outputChars;
      const record: ThreadToolInvocationRecord & { emptyPollOutput?: boolean; yieldTimeMs?: number } = {
        backend: "codex",
        category: "polling",
        debugLines: 0,
        emptyPollOutput: true,
        errorLines: 0,
        estimatedOutputTokens: 0,
        infoLines: 0,
        invocationId: `wait-${i}`,
        itemId: `wait-${i}`,
        noisy: false,
        normalizedCommand: "wait cell 42",
        observedAt: 1_800_000_000_000 + i * 500,
        outputChars,
        outputLines: 0,
        outputTruncated: false,
        sessionId: "42",
        status: "completed",
        threadId: "thread-1",
        toolName: "wait",
        turnId: "turn-1",
        updatedAt: 1_800_000_000_000 + i * 500,
        warningLines: 0,
        yieldTimeMs: 500,
      };
      const detection = detectNoisyPolling({
        current: record,
        now: record.observedAt,
        recent,
      });
      recent.push(record);
      if (detection) {
        const merged = mergeLargeToolOutputIncident({
          current: aggregate,
          detection,
        });
        aggregate = merged.aggregate;
        totalReturnedIds += merged.aggregate.alert.invocationIds?.length ?? 0;
      }
    }
    expect(aggregate?.alert.invocationCount).toBe(400);
    expect(aggregate?.alert.totalOutputChars).toBe(expectedTotalChars);
    expect(aggregate?.alert.worstOutputChars).toBe(54);
    // Bounded retained IDs prevent O(n^2) case-map growth and IPC payload blowup.
    expect(aggregate?.alert.invocationIds?.length ?? 0).toBeLessThanOrEqual(64);
    expect(totalReturnedIds).toBeLessThanOrEqual(400 * 64);
  });
});
