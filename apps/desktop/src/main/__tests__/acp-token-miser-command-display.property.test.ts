import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import {
  formatCommandLabel,
  unwrapAutomaticTokenMiserCommand,
} from "@pwragent/shared/command-action-labels";
import {
  acpLiveUpdateNotifications,
  AcpLiveToolUpdateResolver,
  acpToolUpdateNotifications,
} from "../acp/acp-live-notifications";
import {
  AcpSessionReplayNormalizer,
  loadAcpReplayKit,
  type AcpReplayKit,
} from "../acp/acp-session-normalizer";
import { toolInvocationFromNotification } from "../app-server/tool-invocation-accounting";
import { summarizeToolActivityFromBackendEvent } from "../messaging/core/messaging-tool-activity";
import { buildAutomaticCommandWrapper } from "../token-miser/automatic-command-reducer";
import { safeCommandTitle } from "../util/redact-command-text";

const WRAPPER_SENTINELS = ["__tm_w=0", "__tm_rc=$?", "pwragent-tm-", '(exit "$__tm_rc")'];

function containsWrapperLeak(value: string | undefined, originalCommand = ""): boolean {
  if (!value) {
    return false;
  }
  return WRAPPER_SENTINELS.some(
    (sentinel) => !originalCommand.includes(sentinel) && value.includes(sentinel),
  );
}

function wrapCommand(params: {
  command: string;
  shellMode: "subshell" | "brace";
  tmpDir: string;
  slotId: string;
  thresholdBytes?: number;
  maxWaitIterations?: number;
}): string {
  const base = `${params.tmpDir}/pwragent-tm-6314-${params.slotId}`;
  return buildAutomaticCommandWrapper({
    command: params.command,
    shellMode: params.shellMode,
    outPath: `${base}.out`,
    donePath: `${base}.done`,
    respPath: `${base}.resp`,
    readyPath: `${base}.ready`,
    ...(params.thresholdBytes !== undefined ? { thresholdBytes: params.thresholdBytes } : {}),
    ...(params.maxWaitIterations !== undefined ? { maxWaitIterations: params.maxWaitIterations } : {}),
  });
}

type ScenarioShape =
  | "opencode-direct-wrapped"
  | "opencode-unwrapped-then-wrapped"
  | "opencode-standalone-completed-title"
  | "antigravity-command-line"
  | "terminal-update";

type Scenario = {
  command: string;
  shellMode: "subshell" | "brace";
  tmpDir: string;
  shape: ScenarioShape;
  withDescription: boolean;
  useReplayKit: boolean;
};

let sharedReplayKit: AcpReplayKit | undefined;

beforeAll(async () => {
  sharedReplayKit = await loadAcpReplayKit();
});

function buildUpdateStream(scenario: Scenario): Array<{
  kind: "tool" | "terminal";
  update: Record<string, unknown>;
}> {
  const wrapped = wrapCommand({
    command: scenario.command,
    shellMode: scenario.shellMode,
    tmpDir: scenario.tmpDir,
    slotId: "076879cd-8cde-4d2f-9e62-bd7f69b4ec56",
  });
  const callId = "d5d6ab31-6b09-4987-97fa-1673601a413c";
  const cwd = "/Users/example/repo";
  const description = scenario.withDescription ? "Run project tests" : undefined;

  if (scenario.shape === "opencode-direct-wrapped") {
    return [
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          title: "bash",
          kind: "execute",
          status: "pending",
          locations: [{ path: cwd }],
          rawInput: { cwd },
        },
      },
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "in_progress",
          kind: "execute",
          title: wrapped,
          locations: [{ path: cwd }],
          rawInput: {
            command: wrapped,
            cwd,
            ...(description ? { description } : {}),
          },
        },
      },
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "completed",
          title: wrapped,
          content: [{ type: "content", content: { type: "text", text: "pass 2\nfail 0" } }],
          rawOutput: { exitCode: 0 },
        },
      },
    ];
  }

  if (scenario.shape === "opencode-unwrapped-then-wrapped") {
    return [
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          title: "bash",
          kind: "execute",
          status: "pending",
          rawInput: { cwd },
        },
      },
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "in_progress",
          kind: "execute",
          title: scenario.command,
          rawInput: {
            command: scenario.command,
            cwd,
            ...(description ? { description } : {}),
          },
        },
      },
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "in_progress",
          kind: "execute",
          title: wrapped,
          rawInput: {
            command: wrapped,
            cwd,
            ...(description ? { description } : {}),
          },
        },
      },
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "completed",
          title: wrapped,
          content: [{ type: "content", content: { type: "text", text: "pass 2\nfail 0" } }],
          rawOutput: { exitCode: 0 },
        },
      },
    ];
  }

  if (scenario.shape === "opencode-standalone-completed-title") {
    return [
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "completed",
          title: wrapped,
          content: [{ type: "content", content: { type: "text", text: "pass 2\nfail 0" } }],
          rawOutput: { exitCode: 0 },
        },
      },
    ];
  }

  if (scenario.shape === "antigravity-command-line") {
    return [
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: callId,
          status: "in_progress",
          kind: "execute",
          title: "run_command",
          rawInput: {
            CommandLine: wrapped,
            ...(description ? { toolSummary: description } : {}),
          },
        },
      },
      {
        kind: "tool",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: callId,
          status: "completed",
          kind: "execute",
          title: "run_command",
          rawInput: {
            CommandLine: wrapped,
            ...(description ? { toolSummary: description } : {}),
          },
          content: [{ type: "content", content: { type: "text", text: "ok" } }],
        },
      },
    ];
  }

  return [
    {
      kind: "terminal",
      update: {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        command: wrapped,
        cwd,
      },
    },
    {
      kind: "terminal",
      update: {
        sessionUpdate: "terminal_update",
        terminalId: "term-1",
        exitStatus: { exitCode: 0 },
      },
    },
  ];
}

function replayAndCheck(scenario: Scenario): void {
  const sessionId = "ses_test_opencode_wrapper";
  const turnId = "turn-1";
  const backendId = scenario.shape === "antigravity-command-line" ? "acp:antigravity" : "acp:opencode";
  const stream = buildUpdateStream(scenario);

  const normalizer = new AcpSessionReplayNormalizer({
    ...(scenario.useReplayKit && sharedReplayKit ? { replayKit: sharedReplayKit } : {}),
  });
  const liveTracker = new AcpLiveToolUpdateResolver();
  const liveNotifications: ReturnType<typeof acpToolUpdateNotifications> = [];

  for (const [index, step] of stream.entries()) {
    normalizer.apply({
      sessionId,
      receivedAt: 1_000 + index,
      update: step.update,
    });
    if (step.kind === "tool") {
      const resolved = liveTracker.resolve({
        backendId,
        threadId: sessionId,
        turnId,
        update: step.update,
      });
      if (resolved) {
        liveNotifications.push(
          ...acpToolUpdateNotifications({
            backendId,
            threadId: sessionId,
            turnId,
            update: resolved,
          }),
        );
      }
    } else {
      const resolved = liveTracker.resolveTerminalUpdate({
        backendId,
        threadId: sessionId,
        turnId,
        update: step.update,
      });
      liveNotifications.push(
        ...acpLiveUpdateNotifications({
          threadId: sessionId,
          turnId,
          update: resolved,
        }),
      );
    }
  }

  const replay = normalizer.replay();
  const activity = replay.entries.find((entry) => entry.type === "activity");
  expect(activity?.type).toBe("activity");
  if (activity?.type !== "activity") {
    return;
  }
  const detail = activity.details[0];
  expect(detail).toBeDefined();

  const completedNotification = [...liveNotifications]
    .reverse()
    .find((notification) => notification.method === "item/completed");
  expect(completedNotification).toBeDefined();

  const liveCommands = liveNotifications.map((notification) => {
    const item = (notification.params as { item?: Record<string, unknown> }).item;
    return typeof item?.command === "string" ? item.command : undefined;
  });

  const invocation = completedNotification
    ? toolInvocationFromNotification({
        backend: backendId,
        notification: completedNotification,
        includeSmallTools: true,
        now: 2_000,
      })
    : undefined;
  const messagingActivity = completedNotification
    ? summarizeToolActivityFromBackendEvent({
        backend: backendId,
        notification: completedNotification,
      })
    : undefined;

  expect({
    replaySummaryLeaked: containsWrapperLeak(activity.summary, scenario.command),
    replayDetailLabelLeaked: containsWrapperLeak(detail?.label, scenario.command),
    replayDisplayCommand: detail?.command?.displayCommand,
    replayRawCommand: detail?.command?.rawCommand,
    liveCommandsLeaked: liveCommands.some((cmd) => containsWrapperLeak(cmd, scenario.command)),
    liveFinalCommand: liveCommands[liveCommands.length - 1],
    accountingCommandLeaked: containsWrapperLeak(invocation?.normalizedCommand, scenario.command),
    messagingTitleLeaked: containsWrapperLeak(messagingActivity?.title, scenario.command),
  }).toEqual({
    replaySummaryLeaked: false,
    replayDetailLabelLeaked: false,
    replayDisplayCommand: scenario.command,
    replayRawCommand: scenario.command,
    liveCommandsLeaked: false,
    liveFinalCommand: scenario.command,
    accountingCommandLeaked: false,
    messagingTitleLeaked: false,
  });
}

describe("ACP automatic Token Miser command display and accounting", () => {
  it("unwraps OpenCode direct-wrapped bash updates across replay, live, accounting, and messaging", () => {
    // Pinned live failure from OpenCode rollout ses_d8586b57bffe2zTeOUs4NyT7Rx (L88-L91):
    // tool.execute.before rewrote args.command before the first in_progress update arrived.
    replayAndCheck({
      command: "cd /Users/example/repo/.local/tm-probe && node --test noisy.test.mjs 2>&1 | tail -12",
      shellMode: "subshell",
      tmpDir: "/var/folders/07/183kkj1d7l59l67s4tq0dmyr0000gn/T",
      shape: "opencode-direct-wrapped",
      withDescription: false,
      useReplayKit: true,
    });
  });

  it("unwraps OpenCode unwrapped-then-wrapped bash updates in live accounting and messaging", () => {
    // Pinned live failure from OpenCode rollout ses_d8586b57bffe2zTeOUs4NyT7Rx (L97-L101):
    // L98 carried the unwrapped command, then L99-L101 overwrote live state with the wrapper.
    replayAndCheck({
      command: "cd /Users/example/repo/.local/tm-probe && node --test noisy.test.mjs",
      shellMode: "subshell",
      tmpDir: "/var/folders/07/183kkj1d7l59l67s4tq0dmyr0000gn/T",
      shape: "opencode-unwrapped-then-wrapped",
      withDescription: false,
      useReplayKit: true,
    });
  });

  it("unwraps standalone completed OpenCode updates carrying only a wrapped title", () => {
    // Pinned case for L91/L101 completed shape (no rawInput, no kind, wrapped title only).
    replayAndCheck({
      command: "node --test noisy.test.mjs",
      shellMode: "subshell",
      tmpDir: "/tmp",
      shape: "opencode-standalone-completed-title",
      withDescription: false,
      useReplayKit: true,
    });
  });

  it("unwraps Antigravity CommandLine updates and ACP terminal_update commands", () => {
    replayAndCheck({
      command: "pnpm test packages/shared/src/__tests__/helper-models.test.ts",
      shellMode: "subshell",
      tmpDir: "/tmp/o'brien",
      shape: "antigravity-command-line",
      withDescription: true,
      useReplayKit: true,
    });
    replayAndCheck({
      command: "git status --short",
      shellMode: "brace",
      tmpDir: "/tmp",
      shape: "terminal-update",
      withDescription: false,
      useReplayKit: false,
    });
  });

  it("never leaks automatic Token Miser wrappers across generated ACP shapes and commands", () => {
    const commandArb = fc.oneof(
      fc.constantFrom(
        "node --test noisy.test.mjs",
        "cd /Users/example/repo && node --test noisy.test.mjs 2>&1 | tail -12",
        "printf '%s\\n' \"hello\" && echo done",
        "echo 'line 1'\necho 'line 2'",
        "echo '__tm_rc=$?)'",
        "printf 'before\\n)\\n__tm_rc=$?\\nafter\\n} >| end\\n'",
      ),
      fc.string({ minLength: 1, maxLength: 60 }).map((s) => `echo ${JSON.stringify(s.replace(/\0/g, ""))}`),
    );
    const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
      command: commandArb,
      shellMode: fc.constantFrom("subshell" as const, "brace" as const),
      tmpDir: fc.constantFrom("/tmp", "/var/folders/07/abc/T", "/tmp/o'brien"),
      shape: fc.constantFrom(
        "opencode-direct-wrapped" as const,
        "opencode-unwrapped-then-wrapped" as const,
        "opencode-standalone-completed-title" as const,
        "antigravity-command-line" as const,
        "terminal-update" as const,
      ),
      withDescription: fc.boolean(),
      useReplayKit: fc.boolean(),
    });

    fc.assert(
      fc.property(scenarioArb, (scenario) => {
        replayAndCheck(scenario);
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 25) },
    );
  });

  it("round-trips buildAutomaticCommandWrapper through unwrapAutomaticTokenMiserCommand", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 120 }).filter((s) => s.trim().length > 0 && !s.includes("\0") && !s.includes("\r")),
        fc.constantFrom("subshell" as const, "brace" as const),
        fc.constantFrom("/tmp", "/var/folders/07/abc/T", "/tmp/o'brien"),
        fc.integer({ min: 1, max: 100_000 }),
        fc.integer({ min: 1, max: 10_000 }),
        (rawCmd, shellMode, tmpDir, thresholdBytes, maxWaitIterations) => {
          const command = rawCmd.trim();
          const wrapped = wrapCommand({
            command,
            shellMode,
            tmpDir,
            slotId: "roundtrip-1",
            thresholdBytes,
            maxWaitIterations,
          });
          expect(unwrapAutomaticTokenMiserCommand(wrapped)).toBe(command);
          expect(containsWrapperLeak(formatCommandLabel(wrapped), command)).toBe(false);
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 40) },
    );
  });

  it("directly unwraps still-wrapped commands in toolInvocationFromNotification and safeCommandTitle", () => {
    const originalCommand = "node --test noisy.test.mjs";
    for (const shellMode of ["subshell", "brace"] as const) {
      const wrapped = wrapCommand({
        command: originalCommand,
        shellMode,
        tmpDir: "/tmp",
        slotId: `direct-${shellMode}`,
        thresholdBytes: 5_000,
        maxWaitIterations: 1_440,
      });
      const stillWrappedNotification = {
        method: "item/completed" as const,
        params: {
          threadId: "ses_direct_wrapped",
          turnId: "turn-1",
          item: {
            id: `cmd-${shellMode}`,
            type: "commandExecution",
            command: wrapped,
            status: "completed",
            exitCode: 0,
            aggregatedOutput: "ok",
          },
        },
      };

      const invocation = toolInvocationFromNotification({
        backend: "acp:opencode",
        notification: stillWrappedNotification,
        includeSmallTools: true,
        now: 2_000,
      });
      const redactedTitle = safeCommandTitle(wrapped);
      const messagingActivity = summarizeToolActivityFromBackendEvent({
        backend: "acp:opencode",
        notification: stillWrappedNotification,
      });

      expect(invocation?.normalizedCommand).toBe(originalCommand);
      expect(containsWrapperLeak(invocation?.normalizedCommand, originalCommand)).toBe(false);
      expect(redactedTitle).toBe(originalCommand);
      expect(containsWrapperLeak(redactedTitle, originalCommand)).toBe(false);
      expect(messagingActivity?.title).toBe(originalCommand);
      expect(containsWrapperLeak(messagingActivity?.title, originalCommand)).toBe(false);
    }
  });

  it("unwraps wrapped commands and fallback titles in x.ai vendor task replay updates", () => {
    const originalCommand = "node --test noisy.test.mjs";
    const wrapped = wrapCommand({
      command: originalCommand,
      shellMode: "subshell",
      tmpDir: "/tmp",
      slotId: "vendor-task-1",
      thresholdBytes: 5_000,
      maxWaitIterations: 1_440,
    });

    const normalizer = new AcpSessionReplayNormalizer();
    normalizer.apply({
      sessionId: "ses_vendor_task",
      receivedAt: 1_000,
      update: {
        sessionUpdate: "x.ai/task_started",
        task_snapshot: {
          task_id: "task-1",
          command: wrapped,
          cwd: "/repo",
        },
      },
    });
    normalizer.apply({
      sessionId: "ses_vendor_task",
      receivedAt: 1_100,
      update: {
        sessionUpdate: "x.ai/task_completed",
        task_snapshot: {
          task_id: "task-1",
          command: wrapped,
          cwd: "/repo",
          exit_code: 0,
          output: "all tests passed",
        },
      },
    });
    normalizer.apply({
      sessionId: "ses_vendor_task",
      receivedAt: 1_200,
      update: {
        sessionUpdate: "x.ai/task_completed",
        task_snapshot: {
          task_id: "task-2",
          title: `Run ${wrapped}`,
          command: wrapped,
          cwd: "/repo",
          exit_code: 0,
        },
      },
    });

    const activities = normalizer
      .replay()
      .entries.filter((entry) => entry.type === "activity");
    expect(activities).toHaveLength(2);
    expect(activities[0]).toMatchObject({
      summary: originalCommand,
      status: "completed",
      details: [
        {
          label: originalCommand,
          command: { displayCommand: originalCommand },
        },
      ],
    });
    expect(containsWrapperLeak(activities[0]?.summary, originalCommand)).toBe(false);
    expect(activities[1]).toMatchObject({
      summary: `Run ${originalCommand}`,
      status: "completed",
      details: [
        {
          label: originalCommand,
          command: { displayCommand: originalCommand },
        },
      ],
    });
    expect(containsWrapperLeak(activities[1]?.summary, originalCommand)).toBe(false);
  });
});
