import { describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildTranscriptRenderItems } from "../transcript-render-items";

describe("buildTranscriptRenderItems", () => {
  it("keeps a partial answer visible while active and folds it before the final answer", () => {
    const turn = { id: "partial-turn", status: "in_progress" as const };
    const partial: AppServerThreadMessageEntry = {
      ...commentary("partial", "Initial result.", turn),
      phase: "partial",
    };
    expect(buildTranscriptRenderItems({ entries: [partial] }))
      .toEqual([{ type: "entry", entry: partial }]);

    const completed = completedTurn(turn.id, 5_000);
    const settledPartial = { ...partial, turn: completed };
    const answer = final("final", "Complete result.", completed);
    expect(buildTranscriptRenderItems({ entries: [settledPartial, answer] })).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: [settledPartial] }),
      { type: "entry", entry: answer },
    ]);
  });

  it("keeps partial answers and continued tool work in the same completed work group", () => {
    const turn = completedTurn("partial-tool-turn", 5_000);
    const partial: AppServerThreadMessageEntry = {
      ...commentary("partial", "Initial result.", turn),
      phase: "partial",
    };
    const tool: AppServerThreadActivityEntry = {
      type: "activity", id: "tool", summary: "Read a file", details: [], turn,
    };
    expect(buildTranscriptRenderItems({ entries: [partial, tool] })).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: [partial, tool] }),
    ]);
  });

  it("collapses completed commentary before a final answer", () => {
    const entries = [
      commentary("c1", "First scan."),
      commentary("c2", "Narrowing."),
      commentary("c3", "Found the answer."),
      final("f1", "Final answer."),
    ];

    const items = buildTranscriptRenderItems({ entries });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      type: "workPhaseGroup",
      entries: entries.slice(0, 3),
      label: "3 previous messages",
    });
    expect(items[1]).toMatchObject({ type: "entry", entry: entries[3] });
  });

  it("shows all active commentary messages without an elider", () => {
    const entries = [
      commentary("c1", "First scan."),
      commentary("c2", "Narrowing."),
      commentary("c3", "Still working."),
      commentary("c4", "Checking one more thing."),
      commentary("c5", "Almost done."),
    ];

    const items = buildTranscriptRenderItems({ entries, activeMessageId: "c5" });

    expect(items).toEqual([
      { type: "entry", entry: entries[0] },
      { type: "entry", entry: entries[1] },
      { type: "entry", entry: entries[2] },
      { type: "entry", entry: entries[3] },
      { type: "entry", entry: entries[4] },
    ]);
  });

  it("collapses completed work activity with commentary by turn", () => {
    const turn = completedTurn("turn-1", 524_447);
    const first = commentary("c1", "First scan.", turn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    const second = commentary("c2", "Second scan.", turn);
    const finalAnswer = final("f1", "Final answer.", turn);

    const items = buildTranscriptRenderItems({
      entries: [first, activity, second, finalAnswer],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:c1:complete",
        collapsible: true,
        entries: [first, activity, second],
        label: "Worked for 8m 44s",
      },
      { type: "entry", entry: finalAnswer },
    ]);
  });

  it("labels a dense collapsed work phase with its tool count only", () => {
    const turn = completedTurn("turn-1", 70_000);
    const activities: AppServerThreadActivityEntry[] = [
      "Read config.toml",
      "Read config.toml",
      "Searched messaging",
    ].map((summary, index) => ({
      type: "activity",
      id: `tool-${index}`,
      summary,
      details: [],
      turn,
    }));

    expect(buildTranscriptRenderItems({ entries: activities })).toEqual([
      expect.objectContaining({
        type: "workPhaseGroup",
        entries: activities,
        label: "Worked for 1m 10s · 3 tool updates",
      }),
    ]);
  });

  it.each([1, 2])("omits the startup feature warning from a heading with %i tool updates but retains its entry", (toolCount) => {
    const turn = completedTurn("turn-1", 82_000);
    const warning: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-warning-thread-1",
      tone: "warning",
      summary: "Warning: Under-development features enabled: default_mode_request_user_input. "
        + "Under-development features are incomplete and may behave unpredictably. "
        + "To suppress this warning, set `suppress_unstable_features_warning = true` in /Users/dev/.codex/config.toml.",
      details: [],
      turn,
    };
    const activities: AppServerThreadActivityEntry[] = Array.from({ length: toolCount }, (_, index) => ({
      type: "activity",
      id: `tool-${index}`,
      summary: "Read config.toml",
      details: [],
      turn,
    }));
    const entries = [warning, ...activities];

    expect(buildTranscriptRenderItems({ entries })).toEqual([
      expect.objectContaining({
        type: "workPhaseGroup",
        entries,
        label: toolCount === 1
          ? "Worked for 1m 22s"
          : "Worked for 1m 22s · 2 tool updates",
      }),
    ]);
  });

  it("counts other warnings and failed activities in the work heading", () => {
    const turn = completedTurn("turn-1", 82_000);
    const entries: AppServerThreadActivityEntry[] = [
      { type: "activity", id: "live-warning-thread-1", summary: "Warning: connection interrupted", details: [], turn },
      { type: "activity", id: "tool-1", summary: "Command failed", status: "failed", details: [], turn },
    ];

    expect(buildTranscriptRenderItems({ entries })).toEqual([
      expect.objectContaining({
        entries,
        label: "Worked for 1m 22s · 2 tool updates",
      }),
    ]);
  });

  it("keeps tool labels out of the heading however long they are", () => {
    const turn = completedTurn("turn-1", 70_000);
    const path = "/Users/dev/.pwragent/worktrees/ab12/PwrAgnt/apps/desktop/src/main/messaging/messaging-config.ts";
    const command = "cat > notes.md <<'EOF'\nfirst line\nsecond line\nEOF";
    const activities: AppServerThreadActivityEntry[] = [
      {
        type: "activity",
        id: "tool-0",
        summary: `Read \`${path}\``,
        details: [{ id: "detail-0", kind: "read", label: `Read \`${path}\``, path }],
        turn,
      },
      {
        type: "activity",
        id: "tool-1",
        summary: `Ran ${command}`,
        details: [{ id: "detail-1", kind: "command", label: command }],
        turn,
      },
    ];

    expect(buildTranscriptRenderItems({ entries: activities })).toEqual([
      expect.objectContaining({
        type: "workPhaseGroup",
        entries: activities,
        label: "Worked for 1m 10s · 2 tool updates",
      }),
    ]);
  });

  it("uses completed turn metadata when live entries have mixed turn status", () => {
    const inProgressTurn = {
      id: "turn-1",
      status: "in_progress" as const,
    };
    const completed = completedTurn("turn-1", 524_447);
    const first = commentary("c1", "First scan.", inProgressTurn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn: completed,
    };
    const finalAnswer = final("f1", "Final answer.", completed);

    const items = buildTranscriptRenderItems({
      entries: [first, activity, finalAnswer],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:c1:complete",
        collapsible: true,
        entries: [first, activity],
        label: "Worked for 8m 44s",
      },
      { type: "entry", entry: finalAnswer },
    ]);
  });

  it("anchors active work with an elapsed label at turn start without collapsing it", () => {
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const first = commentary("c1", "First scan.", turn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [first, activity],
      activeTurnId: "turn-1",
      now: 62_000,
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [first, activity],
        label: "Working for 1m 01s",
      },
    ]);
  });

  it("uses the active turn start fallback for live work labels", () => {
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
    };
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [activity],
      activeTurnId: "turn-1",
      activeTurnStartedAt: 1_000,
      now: 62_000,
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [activity],
        label: "Working for 1m 01s",
      },
    ]);
  });

  it("keeps completed work collapsed while another turn is active", () => {
    const completed = completedTurn("turn-1", 70_000);
    const active = {
      id: "turn-2",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const oldCommentary = commentary("c1", "Earlier scan.", completed);
    const oldActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn: completed,
    };
    const oldFinal = final("f1", "Earlier final.", completed);
    const activeActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-2",
      summary: "Searching Web",
      details: [],
      turn: active,
    };

    const items = buildTranscriptRenderItems({
      entries: [oldCommentary, oldActivity, oldFinal, activeActivity],
      activeTurnId: "turn-2",
      now: 62_000,
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:c1:complete",
        collapsible: true,
        entries: [oldCommentary, oldActivity],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: oldFinal },
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        id: "work:turn-2:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [activeActivity],
        label: "Working for 1m 01s",
      },
    ]);
  });

  it("folds a finished Claude turn's phase-less replies between tool calls into one work group", () => {
    // Claude's history carries no phase on any reply, so only the turn's
    // shape says which reply was the answer: the one no tool work follows.
    const turn = { id: "turn-1", status: "completed" as const, completedAt: 9_000 };
    const first = reply("m1", "Checking the harness.", turn);
    const firstTool = tool("tool-1", turn);
    const second = reply("m2", "Dark theme looks right. Running axe:", turn);
    const secondTool = tool("tool-2", turn);
    const third = reply("m3", "Committing with explicit paths:", turn);
    const thirdTool = tool("tool-3", turn);
    const answer = reply("m4", "Pushed. The PR is ready for review.", turn);

    const items = buildTranscriptRenderItems({
      entries: [first, firstTool, second, secondTool, third, thirdTool, answer],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:m1:complete",
        collapsible: true,
        entries: [first, firstTool, second, secondTool, third, thirdTool],
        label: "Previous work · 3 tool updates",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it("folds a finished ACP turn's final-tagged replies that more tool work follows", () => {
    // The ACP normalizer tags every agent message final, including the ones
    // an agent writes between tool calls.
    const turn = completedTurn("turn-1", 70_000);
    const first = reply("m1", "Reading the config.", turn, "final");
    const firstTool = tool("tool-1", turn);
    const second = reply("m2", "Found it. Editing:", turn, "final");
    const secondTool = tool("tool-2", turn);
    const answer = reply("m3", "Done.", turn, "final");

    expect(buildTranscriptRenderItems({
      entries: [first, firstTool, second, secondTool, answer],
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:m1:complete",
        collapsible: true,
        entries: [first, firstTool, second, secondTool],
        label: "Worked for 1m 10s · 2 tool updates",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it.each([
    { backend: "acp:opencode", phase: "final" },
    { backend: "acp:opencode", phase: undefined },
    { backend: "acp:antigravity", phase: "final" },
  ] as const)(
    "keeps the last $backend reply visible across trailing work (phase $phase)",
    ({ backend, phase }) => {
      const turn = completedTurn("turn-1", 233_448);
      const progress = reply("progress", "Checking.", turn, "final");
      const answer = reply("answer", "Checks passed.", turn, phase);
      const entries = [progress, tool("read", turn), answer];
      const visibleReplies = (rows: AppServerThreadEntry[]) =>
        buildTranscriptRenderItems({ backend, entries: rows })
          .flatMap(item => item.type === "entry" && item.entry.type === "message" ? [item.entry] : []);

      expect(visibleReplies(entries)).toEqual([answer]);
      expect(visibleReplies([...entries, tool("late", turn)])).toEqual([answer]);
    },
  );

  it.each(["stale turn", "partial", "blank tail"] as const)(
    "keeps the last readable OpenCode reply when replay has a %s",
    (shape) => {
      const turn = completedTurn("turn-1", 233_448);
      const answer = reply(
        "answer",
        "Checks passed.",
        shape === "stale turn" ? { id: "turn-1", status: "in_progress" } : turn,
        shape === "partial" ? "partial" : "final",
      );
      const entries = [
        tool("read", turn),
        answer,
        tool("late", turn),
        ...(shape === "blank tail" ? [reply("empty", "  ", turn, "final")] : []),
      ];

      expect(buildTranscriptRenderItems({ backend: "acp:opencode", entries }))
        .toContainEqual({ type: "entry", entry: answer });
    },
  );

  it("folds an ACP turn's mid-turn progress messages even when thoughts carry commentary phase", () => {
    // ACP normalizes thoughts as commentary and every agent_message_chunk as
    // final, so commentary thoughts must not exempt mid-turn progress updates.
    const turn = completedTurn("turn-1", 2_312_651);
    const thought = commentary("t1", "Checking test failures.", turn);
    const firstTool = tool("tool-1", turn);
    const progress = reply("m1", "Fixed the two TypeScript errors; running tests.", turn, "final");
    const secondTool = tool("tool-2", turn);
    const answer = reply("m2", "Opened PR #99.", turn, "final");

    expect(buildTranscriptRenderItems({
      entries: [thought, firstTool, progress, secondTool, answer],
      backend: "acp:antigravity",
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:t1:complete",
        collapsible: true,
        entries: [thought, firstTool, progress, secondTool],
        label: "Worked for 38m 32s · 2 tool updates",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it("groups stale OpenCode tools on both sides of the only completed row", () => {
    const turn = completedTurn("turn-1", 70_000);
    const stale = { id: "turn-1", status: "in_progress" as const };
    const before = tool("before", stale);
    const answer = reply("answer", "Checks passed.", turn, "final");
    const after = tool("after", stale);

    expect(buildTranscriptRenderItems({
      backend: "acp:opencode",
      entries: [before, answer, after],
    })).toMatchObject([
      { type: "workPhaseGroup", entries: [before], label: "Worked for 1m 10s" },
      { type: "entry", entry: answer },
      { type: "workPhaseGroup", entries: [after], label: "More work" },
    ]);
  });

  it.each(["final", "partial"] as const)("folds progress before a thought or failed tool and a %s answer", (phase) => {
    const turn = completedTurn("turn-1", 70_000);
    const progressBeforeThought = reply("m1", "Checking the result.", turn, "final");
    const thought = commentary("t1", "Reasoning about the next reply.", turn);
    const afterThought = reply("m2", "Final answer.", turn, phase);
    expect(buildTranscriptRenderItems({
      entries: [progressBeforeThought, thought, afterThought],
      backend: "acp:antigravity",
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "commentary:turn-1:m1:complete",
        collapsible: true,
        entries: [progressBeforeThought, thought],
        label: "2 previous messages",
      },
      { type: "entry", entry: afterThought },
    ]);

    const progressBeforeFailure = reply("m3", "Running the test suite.", turn, "final");
    const failedCommand: AppServerThreadActivityEntry = {
      ...tool("tool-fail", turn),
      status: "failed",
      details: [{ id: "call-fail", kind: "command", label: "pnpm test", status: "failed" }],
    };
    const afterFailure = reply("m4", "Tests failed on line 12.", turn, phase);
    expect(buildTranscriptRenderItems({
      entries: [progressBeforeFailure, failedCommand, afterFailure],
      backend: "acp:antigravity",
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:m3:complete",
        collapsible: true,
        entries: [progressBeforeFailure, failedCommand],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: afterFailure },
    ]);
  });

  it("folds mid-turn file edits into the completed work group before the final answer", () => {
    const turn = completedTurn("turn-1", 70_000);
    const read = tool("tool-1", turn);
    const edit: AppServerThreadActivityEntry = {
      type: "activity",
      id: "edit-1",
      summary: "Edited app.ts",
      status: "completed",
      details: [{
        id: "edit-detail-1",
        kind: "write",
        label: "Edited app.ts",
        path: "/work/app.ts",
        fileDiff: {
          kind: "update",
          additions: 2,
          removals: 1,
          diff: "",
          diffRef: {
            source: "thread",
            key: "thread:acp:antigravity:t:edit-1:edit-detail-1",
            threadId: "t",
            entryId: "edit-1",
            detailId: "edit-detail-1",
          },
        },
      }],
      turn,
    };
    const testRun = tool("tool-2", turn);
    const answer = final("f1", "All green.", turn);

    expect(buildTranscriptRenderItems({
      entries: [read, edit, testRun, answer],
      backend: "acp:antigravity",
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-1:complete",
        collapsible: true,
        entries: [read, edit, testRun],
        label: "Worked for 1m 10s · 3 tool updates",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it("keeps a Codex final answer in view when a tool call cancelled at turn end lands after it", () => {
    // Codex cancels a dynamic tool call that is still waiting when the turn
    // ends, and reports it after the answer. That call did no work after the
    // answer; folding the answer left the thread showing only the request.
    const turn = completedTurn("turn-1", 2_170_000);
    const firstNote = commentary("c1", "Tracing the read path.", turn);
    const firstTool = tool("tool-1", turn);
    const lastNote = commentary("c2", "The PR creation tool is still pending.", turn);
    const secondTool = tool("tool-2", turn);
    const answer = final("f1", "Fix pushed. PR creation is still pending.", turn);
    const cancelledTool: AppServerThreadActivityEntry = {
      ...tool("tool-3", turn),
      summary: "Used 1 tool",
      status: "failed",
    };
    const usage: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-turn-usage-turn-1",
      summary: "Turn usage: 1,000 tokens",
      details: [],
      turn,
    };

    expect(buildTranscriptRenderItems({
      entries: [firstNote, firstTool, lastNote, secondTool, answer, cancelledTool, usage],
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:c1:complete",
        collapsible: true,
        entries: [firstNote, firstTool, lastNote, secondTool],
        label: "Worked for 36m 10s · 2 tool updates",
      },
      { type: "entry", entry: answer },
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-3:complete",
        collapsible: true,
        entries: [cancelledTool],
        label: "More work",
      },
      { type: "entry", entry: usage },
    ]);
  });

  it("keeps an answer with no commentary in view when only a failed call follows it", () => {
    // A short Codex turn: a tool, the answer alone, then the call Codex
    // cancelled at turn end, which arrives as a row whose every call failed.
    // A row with one call that ran is still work after the reply.
    const turn = completedTurn("turn-1", 70_000);
    const firstTool = tool("tool-1", turn);
    const answer = final("f1", "Fix pushed. PR creation is still pending.", turn);
    const failedCall = { id: "call-2", kind: "command" as const, label: "create_pull_request", status: "failed" as const };
    const cancelledTool: AppServerThreadActivityEntry = { ...tool("tool-2", turn), status: "failed", details: [failedCall] };

    expect(buildTranscriptRenderItems({ entries: [firstTool, answer, cancelledTool] })).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: [firstTool] }),
      { type: "entry", entry: answer },
      expect.objectContaining({ type: "workPhaseGroup", entries: [cancelledTool], label: "More work" }),
    ]);
    const partlyRan: AppServerThreadActivityEntry = {
      ...cancelledTool,
      details: [failedCall, { ...failedCall, id: "call-3", status: "completed" }],
    };
    expect(buildTranscriptRenderItems({ entries: [firstTool, answer, partlyRan] })).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: [firstTool, answer, partlyRan] }),
    ]);
  });

  it("keeps a finished turn's closing replies in view when only non-work entries follow them", () => {
    const turn = completedTurn("turn-1", 70_000);
    const first = reply("m1", "Running the suite:", turn);
    const firstTool = tool("tool-1", turn);
    const answer = reply("m2", "All green.", turn);
    const postscript = reply("m3", "One caveat: the lab was offline.", turn);
    const usage: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-turn-usage-turn-1",
      summary: "Turn usage: 1,000 tokens",
      details: [],
      turn,
    };

    expect(buildTranscriptRenderItems({
      entries: [first, firstTool, answer, postscript, usage],
    })).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:m1:complete",
        collapsible: true,
        entries: [first, firstTool],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: answer },
      { type: "entry", entry: postscript },
      { type: "entry", entry: usage },
    ]);
  });

  it("keeps a reply the operator answered in view though the turn worked on after it", () => {
    const turn = completedTurn("turn-1", 70_000);
    const question = reply("m1", "Should I also update the docs?", turn);
    const operatorReply = steer("s1", "Yes, please.", turn);
    const docsTool = tool("tool-1", turn);
    const answer = reply("m2", "Docs updated.", turn);

    expect(buildTranscriptRenderItems({
      entries: [question, operatorReply, docsTool, answer],
    })).toEqual([
      { type: "entry", entry: question },
      { type: "entry", entry: operatorReply },
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-1:complete",
        collapsible: true,
        entries: [docsTool],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it("keeps a running Claude turn's replies visible inside one expanded active work group", () => {
    const turn = { id: "turn-1", status: "in_progress" as const, startedAt: 1_000 };
    const first = reply("m1", "Checking the harness.", turn);
    const firstTool = tool("tool-1", turn);
    const second = reply("m2", "Running axe:", turn);
    const secondTool = tool("tool-2", turn);

    expect(buildTranscriptRenderItems({
      entries: [first, firstTool, second, secondTool],
      activeTurnId: "turn-1",
      now: 5_000,
    })).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [first, firstTool, second, secondTool],
        label: "Working · 2 tool updates",
      },
    ]);
  });

  it("leaves legacy assistant messages alone", () => {
    const legacy: AppServerThreadMessageEntry = {
      type: "message",
      id: "legacy",
      role: "assistant",
      text: "Legacy assistant message.",
    };

    expect(buildTranscriptRenderItems({ entries: [legacy] })).toEqual([
      { type: "entry", entry: legacy },
    ]);
  });

  it("does not move later completed work above intervening transcript entries", () => {
    const turn = completedTurn("turn-1", 70_000);
    const first = commentary("c1", "First scan.", turn);
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    const steered = steer("s1", "Check the other file too.", turn);
    const secondActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-2",
      summary: "Read another file",
      details: [],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [first, firstActivity, steered, secondActivity],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:c1:complete",
        collapsible: true,
        entries: [first, firstActivity],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: steered },
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-2:complete",
        collapsible: true,
        entries: [secondActivity],
        label: "More work",
      },
    ]);
  });

  it("anchors the active elapsed group at turn start across interim commentary", () => {
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    const answer = commentary("c1", "Interim update.", turn);
    const secondActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-2",
      summary: "Read another file",
      details: [],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [firstActivity, answer, secondActivity],
      activeTurnId: "turn-1",
      now: 62_000,
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeLabelSuffix: " · 2 tool updates",
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [firstActivity, answer, secondActivity],
        label: "Working for 1m 01s · 2 tool updates",
      },
    ]);
  });

  it("keeps an active ACP turn's reads and interim replies in one expanded top-anchored group", () => {
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const readA: AppServerThreadActivityEntry = {
      type: "activity",
      id: "read-1",
      summary: "Read factory-ipc.ts",
      details: [{ id: "d1", kind: "read", label: "Read factory-ipc.ts", path: "/repo/factory-ipc.ts" }],
      turn,
    };
    const readB: AppServerThreadActivityEntry = {
      type: "activity",
      id: "read-2",
      summary: "Read FactoryWindow.tsx",
      details: [{ id: "d2", kind: "read", label: "Read FactoryWindow.tsx", path: "/repo/FactoryWindow.tsx" }],
      turn,
    };
    const interim = reply("m1", "Examining IPC definitions.", turn, "final");
    const readC: AppServerThreadActivityEntry = {
      type: "activity",
      id: "read-3",
      summary: "Read package.json",
      details: [{ id: "d3", kind: "read", label: "Read package.json", path: "/repo/packages/shared/package.json" }],
      turn,
    };
    const readD: AppServerThreadActivityEntry = {
      type: "activity",
      id: "read-4",
      summary: "Read package.json",
      details: [{ id: "d4", kind: "read", label: "Read package.json", path: "/repo/packages/owner-core/package.json" }],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [readA, readB, interim, readC, readD],
      backend: "acp:antigravity",
      activeTurnId: "turn-1",
      now: 120_000,
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeLabelSuffix: " · 4 tool updates",
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [readA, readB, interim, readC, readD],
        label: "Working for 1m 59s · 4 tool updates",
      },
    ]);
  });

  it("keeps the active work group when the turn's total follows it", () => {
    // A turn total always sits at the end of its own turn, including while
    // the turn is still streaming; the live work above it stays in one group.
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const first = commentary("c1", "First scan.", turn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    const usage: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-turn-usage-turn-1",
      summary: "Turn usage: 1,200 uncached in",
      status: "completed",
      details: [],
      createdAt: 30_000,
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [first, activity, usage],
      activeTurnId: "turn-1",
      now: 62_000,
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [first, activity],
        label: "Working for 1m 01s",
      },
      { type: "entry", entry: usage },
    ]);
  });

  it("keeps trailing active commentary inside the active group and leaves a streaming final reply below it", () => {
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    const interimCommentary = commentary("c1", "Interim update.", turn);
    const streamingFinal = final("f1", "Streaming final answer.", turn);

    expect(buildTranscriptRenderItems({
      entries: [activity, interimCommentary],
      activeTurnId: "turn-1",
      now: 62_000,
    })).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [activity, interimCommentary],
        label: "Working for 1m 01s",
      },
    ]);

    expect(buildTranscriptRenderItems({
      entries: [activity, interimCommentary, streamingFinal],
      activeTurnId: "turn-1",
      now: 62_000,
    })).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        id: "work:turn-1:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [activity, interimCommentary],
        label: "Working for 1m 01s",
      },
      { type: "entry", entry: streamingFinal },
    ]);
  });

  it("regression (PWR-275): matches live and replayed active turns with persisted file edits and commentary", () => {
    // Shrunk counterexample from the pre-fix live-vs-replay property:
    // [["fileEdit", "read"], "codex", 62_000] plus a 20m 12s revisit sequence.
    const startedAt = 1_000;
    const now = startedAt + (20 * 60 + 12) * 1_000;
    const turn = { id: "turn-revisit", status: "in_progress" as const, startedAt };
    const makeEntries = (editId: string, readId: string): AppServerThreadEntry[] => [
      { type: "message", id: "u-revisit", role: "user", text: "Fix the transcript.", turn },
      commentary("c-1", "Inspecting transcript grouping.", turn),
      {
        type: "activity",
        id: editId,
        summary: "Edited 1 file, +4, -2",
        status: "completed",
        details: [
          {
            id: "d-edit",
            kind: "write",
            label: "Update transcript-render-items.ts",
            path: "/repo/transcript-render-items.ts",
            fileDiff: { kind: "update", additions: 4, removals: 2, diff: "@@ -1 +1 @@\n-a\n+b\n" },
          },
        ],
        turn,
      },
      {
        type: "reasoning",
        id: "reason-1",
        status: "completed",
        durationMs: 1_500,
        summary: ["Checking settlement parity."],
        content: [],
        turn,
      },
      {
        type: "activity",
        id: readId,
        summary: "Read TranscriptList.tsx",
        status: "completed",
        details: [{ id: "d-read", kind: "read", label: "Read TranscriptList.tsx", path: "/repo/TranscriptList.tsx" }],
        turn,
      },
    ];

    const liveItems = buildTranscriptRenderItems({
      entries: makeEntries("live-tools-turn-revisit-1", "live-tools-turn-revisit-2"),
      backend: "codex",
      activeTurnId: turn.id,
      activeTurnStartedAt: startedAt,
      now,
    });
    const replayedItems = buildTranscriptRenderItems({
      entries: makeEntries("call_edit_1", "call_read_2"),
      backend: "codex",
      activeTurnId: turn.id,
      activeTurnStartedAt: startedAt,
      now,
    });

    for (const items of [liveItems, replayedItems]) {
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({ type: "entry", entry: { id: "u-revisit" } });
      expect(items[1]).toMatchObject({
        type: "workPhaseGroup",
        id: "work:turn-revisit:active",
        activeStartedAt: startedAt,
        activeLabelSuffix: " · 2 tool updates",
        collapsible: true,
        defaultExpanded: true,
        label: "Working for 20m 12s · 2 tool updates",
      });
      if (items[1]?.type === "workPhaseGroup") {
        expect(items[1].entries).toHaveLength(4);
      }
    }
  });

  it("resolves active turn startedAt from later entries when the user entry omits startedAt", () => {
    const startedAt = 10_000;
    const now = startedAt + 95_000;
    const userWithoutStart: AppServerThreadMessageEntry = {
      type: "message",
      id: "u-no-start",
      role: "user",
      text: "Run checks.",
      turn: { id: "turn-no-user-start", status: "in_progress" },
    };
    const turnWithStart = {
      id: "turn-no-user-start",
      status: "in_progress" as const,
      startedAt,
    };
    const readA = tool("call_read_a", turnWithStart);
    const readB = tool("call_read_b", turnWithStart);

    const items = buildTranscriptRenderItems({
      entries: [userWithoutStart, readA, readB],
      backend: "codex",
      activeTurnId: "turn-no-user-start",
      now,
    });

    expect(items).toEqual([
      { type: "entry", entry: userWithoutStart },
      {
        type: "workPhaseGroup",
        active: true,
        activeLabelSuffix: " · 2 tool updates",
        activeStartedAt: startedAt,
        id: "work:turn-no-user-start:active",
        collapsible: true,
        defaultExpanded: true,
        entries: [readA, readB],
        label: "Working for 1m 35s · 2 tool updates",
      },
    ]);
  });

  it("does not emit an orphaned More work label under the threshold after a mid-turn steer", () => {
    const startedAt = 10_000;
    const turn = {
      id: "turn-steered-under-60s",
      status: "in_progress" as const,
      startedAt,
    };
    const firstTool = tool("call_1", turn);
    const midSteer = steer("steer-1", "Also check the other path.", turn);
    const secondTool = tool("call_2", turn);
    const thirdTool = tool("call_3", turn);

    const underThreshold = buildTranscriptRenderItems({
      entries: [firstTool, midSteer, secondTool, thirdTool],
      backend: "codex",
      activeTurnId: turn.id,
      now: startedAt + 10_000,
    });

    expect(underThreshold).toEqual([
      { type: "entry", entry: firstTool },
      { type: "entry", entry: midSteer },
      {
        type: "workPhaseGroup",
        active: true,
        id: `work:${turn.id}:active:1`,
        collapsible: true,
        defaultExpanded: true,
        entries: [secondTool, thirdTool],
        label: "Working · 2 tool updates",
      },
    ]);

    // Crossing the 60s threshold promotes the first segment to "Working for ..."
    // and switches the second segment to "More work" while keeping its id stable.
    const pastThreshold = buildTranscriptRenderItems({
      entries: [firstTool, midSteer, secondTool, thirdTool],
      backend: "codex",
      activeTurnId: turn.id,
      now: startedAt + 75_000,
    });
    expect(pastThreshold).toEqual([
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: startedAt,
        id: `work:${turn.id}:active`,
        collapsible: true,
        defaultExpanded: true,
        entries: [firstTool],
        label: "Working for 1m 15s",
      },
      { type: "entry", entry: midSteer },
      {
        type: "workPhaseGroup",
        active: true,
        id: `work:${turn.id}:active:1`,
        collapsible: true,
        defaultExpanded: true,
        entries: [secondTool, thirdTool],
        label: "More work",
      },
    ]);
  });

  it("keeps the feature warning out of completed work between review cards", () => {
    const turn = completedTurn("turn-review", 82_000);
    const startedReview = review("review-start", "Review changes against origin/main", turn);
    const completedReview = review("review-complete", "Code review", turn);
    const warning: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-warning-thread-1",
      tone: "warning",
      summary: "Warning: Under-development features enabled: default_mode_request_user_input. "
        + "Under-development features are incomplete and may behave unpredictably. "
        + "To suppress this warning, set `suppress_unstable_features_warning = true` in /Users/dev/.codex/config.toml.",
      details: [],
      turn,
    };
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "review-tools",
      summary: "Explored 7 items · Used 5 tools",
      details: [],
      turn,
    };

    expect(buildTranscriptRenderItems({
      entries: [startedReview, warning, activity, completedReview],
    })).toEqual([
      { type: "entry", entry: startedReview },
      {
        type: "workPhaseGroup",
        id: "work:turn-review:live-warning-thread-1:complete",
        collapsible: true,
        entries: [warning, activity],
        label: "Reviewed for 1m 22s",
      },
      { type: "entry", entry: completedReview },
    ]);
  });

  it("does not repeat elapsed labels for review-bounded work in one turn", () => {
    const turn = completedTurn("turn-review", 74_000);
    const startedReview = review(
      "review-start",
      "Review changes against main",
      turn
    );
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    const completedReview = review(
      "review-complete",
      "Code review",
      turn
    );
    const secondActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-2",
      summary: "Read another file",
      details: [],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [startedReview, firstActivity, completedReview, secondActivity],
    });

    expect(items).toEqual([
      { type: "entry", entry: startedReview },
      {
        type: "workPhaseGroup",
        id: "work:turn-review:tool-1:complete",
        collapsible: true,
        entries: [firstActivity],
        label: "Reviewed for 1m 14s",
      },
      { type: "entry", entry: completedReview },
      {
        type: "workPhaseGroup",
        id: "work:turn-review:tool-2:complete",
        collapsible: true,
        entries: [secondActivity],
        label: "More work",
      },
    ]);
  });

  it("folds a running review's work between its cards into one collapsed group", () => {
    const turn = {
      id: "turn-review",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const startedReview = review("review-start", "Review changes against main", turn);
    const first = commentary("c1", "Reading the merge-base diff.", turn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Read one file",
      details: [],
      turn,
    };
    // Still streaming: no `commentary` phase yet.
    const streaming: AppServerThreadMessageEntry = {
      type: "message",
      id: "streaming",
      role: "assistant",
      text: "Tracing the retry path.",
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [startedReview, first, activity, streaming],
      activeTurnId: "turn-review",
      activeMessageId: "streaming",
      now: 5_000,
    });

    expect(items).toEqual([
      { type: "entry", entry: startedReview },
      {
        type: "workPhaseGroup",
        active: true,
        activeStartedAt: 1_000,
        activeVerb: "Reviewing",
        id: "work:turn-review:c1:complete",
        collapsible: true,
        entries: [first, activity, streaming],
        label: "Reviewing",
      },
    ]);
  });

  it("folds a running split-turn review as Reviewing whether outer or inner turn is active", () => {
    const outerTurn = {
      id: "turn-review-outer",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const innerTurn = {
      id: "turn-review-inner",
      rootTurnId: "turn-review-outer",
      status: "in_progress" as const,
    };
    const startedReview = review("review-start", "Review PR #5081", outerTurn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Explored 5 searches · Ran 39 commands",
      details: [],
      turn: innerTurn,
    };
    const commentaryEntry = commentary("c1", "Inspecting diff.", innerTurn);

    for (const activeTurnId of ["turn-review-outer", "turn-review-inner"]) {
      const items = buildTranscriptRenderItems({
        entries: [startedReview, activity, commentaryEntry],
        activeTurnId,
        now: 140_000,
      });

      expect(items, `activeTurnId=${activeTurnId}`).toEqual([
        { type: "entry", entry: startedReview },
        {
          type: "workPhaseGroup",
          active: true,
          activeStartedAt: 1_000,
          activeVerb: "Reviewing",
          id: "work:turn-review-inner:tool-1:complete",
          collapsible: true,
          entries: [activity, commentaryEntry],
          label: "Reviewing",
        },
      ]);
    }
  });

  it("labels a completed split-turn review work group as Reviewed and folds replies before the result card", () => {
    const outerDone = completedTurn("turn-review-outer", 90_000);
    const innerDone = {
      ...completedTurn("turn-review-inner", 90_000)!,
      rootTurnId: "turn-review-outer",
    };
    const startedReview = review("review-start", "Review PR #5081", outerDone);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Ran 39 commands",
      details: [],
      turn: innerDone,
    };
    const replyBetween: AppServerThreadMessageEntry = {
      type: "message",
      id: "m1",
      role: "assistant",
      text: "Summarizing findings.",
      turn: innerDone,
    };
    const resultReview = review("review-result", "Findings", outerDone);

    const items = buildTranscriptRenderItems({
      entries: [startedReview, activity, replyBetween, resultReview],
    });

    expect(items).toEqual([
      { type: "entry", entry: startedReview },
      {
        type: "workPhaseGroup",
        id: "work:turn-review-inner:tool-1:complete",
        collapsible: true,
        entries: [activity, replyBetween],
        label: "Reviewed for 1m 30s",
      },
      { type: "entry", entry: resultReview },
    ]);
  });

  it("keeps a review group's id when the review finishes, so an open group stays open", () => {
    const running = { id: "turn-review", status: "in_progress" as const, startedAt: 1_000 };
    const done = completedTurn("turn-review", 90_000);
    const entriesFor = (turn: AppServerThreadMessageEntry["turn"]) => [
      review("review-start", "Review changes against main", running),
      commentary("c1", "Reading the merge-base diff.", turn),
    ];

    const live = buildTranscriptRenderItems({
      entries: entriesFor(running),
      activeTurnId: "turn-review",
    });
    const finished = buildTranscriptRenderItems({
      entries: [
        ...entriesFor(done),
        review("review-result", "Code review", done),
      ],
    });

    const groupId = (items: ReturnType<typeof buildTranscriptRenderItems>) =>
      items.find((item) => item.type === "workPhaseGroup")?.id;
    expect(groupId(live)).toBe("commentary:turn-review:c1:complete");
    expect(groupId(finished)).toBe(groupId(live));
  });

  it("counts a review turn's phase-less replies as its folded messages", () => {
    const turn = completedTurn("turn-review", 20_000);
    const startedReview = review("review-start", "Review changes against main", turn);
    const reply: AppServerThreadMessageEntry = {
      type: "message",
      id: "reply",
      role: "assistant",
      text: "Checking the retry path.",
      turn,
    };
    const result = review("review-result", "Code review", turn);

    expect(buildTranscriptRenderItems({ entries: [startedReview, reply, result] })).toEqual([
      { type: "entry", entry: startedReview },
      {
        type: "workPhaseGroup",
        id: "commentary:turn-review:reply:complete",
        collapsible: true,
        entries: [reply],
        label: "1 previous message",
      },
      { type: "entry", entry: result },
    ]);
  });

  it("leaves a review's reply in view when no result card follows it", () => {
    const turn = completedTurn("turn-review", 20_000);
    const startedReview = review("review-start", "Review changes against main", turn);
    const reply = (id: string): AppServerThreadMessageEntry => ({
      type: "message",
      id,
      role: "assistant",
      text: "The retry path never persists its attempt count.",
      turn,
    });
    const result = review("review-result", "Code review", turn);

    // After the result card: the review's last word, not its working.
    const afterResult = reply("after-result");
    expect(buildTranscriptRenderItems({
      entries: [startedReview, result, afterResult],
    })).toEqual([
      { type: "entry", entry: startedReview },
      { type: "entry", entry: result },
      { type: "entry", entry: afterResult },
    ]);

    // A review that ended without a card: the reply is the only copy.
    const withoutResult = reply("without-result");
    expect(buildTranscriptRenderItems({
      entries: [startedReview, withoutResult],
    })).toEqual([
      { type: "entry", entry: startedReview },
      { type: "entry", entry: withoutResult },
    ]);
  });

  it("says a finished review reviewed, where an ordinary turn worked", () => {
    const labelFor = (withReview: boolean) => {
      const turn = completedTurn("turn-1", 229_000);
      const activity: AppServerThreadActivityEntry = {
        type: "activity",
        id: "tool-1",
        summary: "Read one file",
        details: [],
        turn,
      };
      const items = buildTranscriptRenderItems({
        entries: withReview
          ? [review("review-start", "Review changes against main", turn), activity]
          : [activity],
      });
      return items.find((item) => item.type === "workPhaseGroup")?.label;
    };

    expect(labelFor(true)).toBe("Reviewed for 3m 49s");
    expect(labelFor(false)).toBe("Worked for 3m 49s");
  });

  it("still streams an ordinary running turn's commentary", () => {
    const turn = { id: "turn-1", status: "in_progress" as const, startedAt: 1_000 };
    const first = commentary("c1", "First scan.", turn);

    expect(buildTranscriptRenderItems({
      entries: [first],
      activeTurnId: "turn-1",
      now: 5_000,
    })).toEqual([{ type: "entry", entry: first }]);
  });

  it("keeps duplicate entry ids from colliding when grouping completed work", () => {
    const turn = completedTurn("turn-1", 70_000);
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-warning-thread-1",
      summary: "Warning: first",
      details: [],
      turn,
    };
    const steered = steer("s1", "Keep going.", turn);
    const secondActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-warning-thread-1",
      summary: "Warning: second",
      details: [],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [firstActivity, steered, secondActivity],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:live-warning-thread-1:complete",
        collapsible: true,
        entries: [firstActivity],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: steered },
      {
        type: "workPhaseGroup",
        id: "work:turn-1:live-warning-thread-1:complete:1",
        collapsible: true,
        entries: [secondActivity],
        label: "More work",
      },
    ]);
  });

  it("keeps a post-answer file diff and final answer visible when a cancelled tool follows them", () => {
    const turn = completedTurn("turn-1", 70_000);
    const firstActivity = tool("tool-1", turn);
    const cancelledTool: AppServerThreadActivityEntry = {
      ...tool("tool-cancelled", turn),
      status: "failed",
      details: [{ id: "call-cancelled", kind: "command", label: "create_pull_request", status: "failed" }],
    };
    const makeDiff = (id: string): AppServerThreadActivityEntry => ({
      type: "activity",
      id,
      summary: "Edited 1 file, +2, -1",
      details: [{
        id: `${id}-detail`,
        kind: "write",
        label: "Update app.ts",
        path: "/work/app.ts",
        fileDiff: { kind: "update", additions: 2, removals: 1, diff: "+a\n-b" },
      }],
      turn,
    });

    // Claude (phase-less answer) and non-commentary Codex (final answer) with
    // either a post-answer file diff or a cumulative live-diff-* row.
    for (const [answer, backend, diffId] of [
      [reply("r1", "Done.", turn), "claude", "diff-1"],
      [final("f1", "Done.", turn), "codex", "diff-1"],
      [final("f2", "Done.", turn), "codex", "live-diff-turn-1"],
    ] as const) {
      const diff = makeDiff(diffId);
      expect(buildTranscriptRenderItems({
        entries: [firstActivity, answer, diff, cancelledTool],
        backend,
      })).toEqual([
        expect.objectContaining({ type: "workPhaseGroup", entries: [firstActivity] }),
        { type: "entry", entry: answer },
        { type: "entry", entry: diff },
        expect.objectContaining({ type: "workPhaseGroup", entries: [cancelledTool], label: "More work" }),
      ]);
    }
  });

  it("renders edited-file diffs as top-level activity instead of nested work", () => {
    const turn = completedTurn("turn-1", 70_000);
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Used 2 tools",
      details: [],
      turn,
    };
    const answer = final("f1", "Final answer.", turn);
    const diffActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "diff-1",
      summary: "Edited 2 files, +12, -3",
      details: [
        {
          id: "diff-detail-1",
          kind: "write",
          label: "Update TranscriptList.tsx",
          fileDiff: {
            kind: "update",
            additions: 12,
            removals: 3,
            diff: "diff --git a/TranscriptList.tsx b/TranscriptList.tsx",
          },
        },
      ],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [firstActivity, answer, diffActivity],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-1:complete",
        collapsible: true,
        entries: [firstActivity],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: answer },
      { type: "entry", entry: diffActivity },
    ]);
  });

  it("keeps empty non-omitted file diffs nested with ordinary work", () => {
    const turn = completedTurn("turn-1", 70_000);
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Used 2 tools",
      details: [],
      turn,
    };
    const steered = steer("s1", "Update the binary too.", turn);
    const emptyDiffActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "diff-empty",
      summary: "Edited 1 file, +0, -0",
      details: [
        {
          id: "diff-detail-empty",
          kind: "write",
          label: "Update binary.dat",
          fileDiff: {
            kind: "update",
            additions: 0,
            removals: 0,
            diff: "",
          },
        },
      ],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [firstActivity, steered, emptyDiffActivity],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-1:complete",
        collapsible: true,
        entries: [firstActivity],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: steered },
      {
        type: "workPhaseGroup",
        id: "work:turn-1:diff-empty:complete",
        collapsible: true,
        entries: [emptyDiffActivity],
        label: "More work",
      },
    ]);
  });

  it("renders omitted file diffs as top-level activity", () => {
    const turn = completedTurn("turn-1", 70_000);
    const firstActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Used 2 tools",
      details: [],
      turn,
    };
    const answer = final("f1", "Final answer.", turn);
    const omittedDiffActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "diff-omitted",
      summary: "Edited 1 file, +0, -3",
      details: [
        {
          id: "diff-detail-omitted",
          kind: "write",
          label: "Delete raw.capture.jsonl",
          fileDiff: {
            kind: "delete",
            additions: 0,
            removals: 3,
            diff: "",
            omittedReason: "Large file diff omitted from transcript view (518 KB).",
            originalLength: 530_180,
          },
        },
      ],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [firstActivity, answer, omittedDiffActivity],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-1:complete",
        collapsible: true,
        entries: [firstActivity],
        label: "Worked for 1m 10s",
      },
      { type: "entry", entry: answer },
      { type: "entry", entry: omittedDiffActivity },
    ]);
  });

  it("renders terminal turn failures as top-level activity instead of nested work", () => {
    const turn = failedTurn("turn-1");
    const toolActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Used one tool",
      details: [],
      turn,
    };
    const turnFailedActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "turn-failed:turn-1",
      summary: "Turn failed",
      status: "failed",
      tone: "warning",
      details: [
        {
          id: "turn-failed:turn-1:detail",
          kind: "read",
          label: "json-rpc error (500): quota exhausted",
          status: "failed",
        },
      ],
      turn,
    };

    const items = buildTranscriptRenderItems({
      entries: [toolActivity, turnFailedActivity],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "work:turn-1:tool-1:complete",
        collapsible: true,
        entries: [toolActivity],
        label: "Previous work",
      },
      { type: "entry", entry: turnFailedActivity },
    ]);
  });

  it("renders token usage as top-level activity without disrupting commentary collapse", () => {
    const turn = completedTurn("turn-1", 20_000);
    const usageActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "persisted-token-usage-turn-1",
      summary: "Latest request usage: 1.2k uncached in / 0 cached / 12 out",
      details: [],
      turn,
    };
    const update = commentary("c1", "Checking the result.", turn);
    const answer = final("f1", "Final answer.", turn);

    const items = buildTranscriptRenderItems({
      entries: [usageActivity, update, answer],
    });

    expect(items).toEqual([
      { type: "entry", entry: usageActivity },
      {
        type: "workPhaseGroup",
        id: "commentary:turn-1:c1:complete",
        collapsible: true,
        entries: [update],
        label: "1 previous message",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it("groups adjacent commentary on each side of a protocol hook without turn metadata", () => {
    const before = [commentary("a", "First draft."), commentary("b", "Checking.")];
    const after = [commentary("c", "Revising."), commentary("d", "Verified.")];
    const hook: AppServerThreadActivityEntry = {
      id: "revision", type: "activity", hookPrompt: true, summary: "Hook prompt", details: [],
    };
    expect(buildTranscriptRenderItems({ entries: [...before, hook, ...after] })).toMatchObject([
      { type: "workPhaseGroup", entries: before },
      { type: "entry", entry: hook },
      { type: "workPhaseGroup", entries: after },
    ]);
  });

  it("only collapses consecutive commentary in the fallback path", () => {
    const first = commentary("c1", "First scan.");
    const answer = final("f1", "Interim answer.");
    const second = commentary("c2", "Second scan.");

    const items = buildTranscriptRenderItems({ entries: [first, answer, second] });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "commentary:c1:c1:complete",
        collapsible: true,
        entries: [first],
        label: "1 previous message",
      },
      { type: "entry", entry: answer },
      {
        type: "workPhaseGroup",
        id: "commentary:c2:c2:complete",
        collapsible: true,
        entries: [second],
        label: "1 previous message",
      },
    ]);
  });

  it("does not collapse in-progress turn commentary when the active turn id is unknown", () => {
    // A viewer that hydrates mid-turn (e.g. the federation remote window) has
    // no session activeTurnId. The transcript must still keep the running
    // turn's commentary visible instead of eliding it as "previous messages".
    const turn = {
      id: "turn-1",
      status: "in_progress" as const,
      startedAt: 1_000,
    };
    const first = commentary("c1", "First update.", turn);
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "tool-1",
      summary: "Used 2 tools",
      details: [],
      turn,
    };
    const second = commentary("c2", "Second update.", turn);

    const items = buildTranscriptRenderItems({
      entries: [first, activity, second],
      now: 62_000,
    });

    expect(items).toEqual([
      { type: "entry", entry: first },
      { type: "entry", entry: activity },
      { type: "entry", entry: second },
    ]);
  });

  it("keeps collapsing legacy commentary while in-progress turn commentary stays visible", () => {
    const legacyFirst = commentary("c1", "Old note.");
    const legacySecond = commentary("c2", "Another old note.");
    const live = commentary("c3", "Live update.", {
      id: "turn-2",
      status: "in_progress",
    });

    const items = buildTranscriptRenderItems({
      entries: [legacyFirst, legacySecond, live],
    });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "commentary:c1:c2:complete",
        collapsible: true,
        entries: [legacyFirst, legacySecond],
        label: "2 previous messages",
      },
      { type: "entry", entry: live },
    ]);
  });

  it("still collapses commentary whose turn completed under mixed metadata in the fallback path", () => {
    // Same turn id seen as both in_progress (live entry) and completed
    // (hydrated entry): the turn is over, so the fallback may collapse it.
    const staleLive = commentary("c1", "Streamed note.", {
      id: "turn-3",
      status: "in_progress",
    });
    const answer = final("f1", "Final answer.", {
      id: "turn-3",
      completedAt: 2_000,
    });

    const items = buildTranscriptRenderItems({ entries: [staleLive, answer] });

    expect(items).toEqual([
      {
        type: "workPhaseGroup",
        id: "commentary:c1:c1:complete",
        collapsible: true,
        entries: [staleLive],
        label: "1 previous message",
      },
      { type: "entry", entry: answer },
    ]);
  });

  it("keeps a completed turn's commentary question out of its work group", () => {
    const turn = completedTurn("turn-1", 284_000);
    const first = commentary("c1", "Checking the lab.", turn);
    const lookup = tool("tool-1", turn);
    const asked = question("q1", "What is the path to the lab config?", turn, "commentary");
    const later = tool("tool-2", turn);
    const answer = final("f1", "Blocked on the lab config.", turn);

    const items = buildTranscriptRenderItems({
      entries: [first, lookup, asked, later, answer],
    });

    expect(items).toContainEqual({ type: "entry", entry: asked });
    expect(groupedEntries(items)).not.toContain(asked);
  });

  it("keeps an interim question that more work follows out of its work group", () => {
    const turn = completedTurn("turn-1", 70_000);
    const asked = question("q1", "Which runner should I use?", turn);
    const before = tool("tool-1", turn);
    const after = tool("tool-2", turn);
    const answer = final("f1", "Done.", turn);

    const items = buildTranscriptRenderItems({
      entries: [before, asked, after, answer],
    });

    expect(items).toContainEqual({ type: "entry", entry: asked });
    expect(groupedEntries(items)).not.toContain(asked);
  });

  it("keeps a question out of the live work group", () => {
    const turn = { id: "turn-1", status: "in_progress" as const, startedAt: 1_000 };
    const before = tool("tool-1", turn);
    const asked = question("q1", "Which runner should I use?", turn, "commentary");
    const after = tool("tool-2", turn);

    const items = buildTranscriptRenderItems({
      entries: [before, asked, after],
      activeTurnId: "turn-1",
      now: 1_000 + 5 * 60_000,
    });

    expect(items).toContainEqual({ type: "entry", entry: asked });
    expect(groupedEntries(items)).not.toContain(asked);
  });

  it("keeps a commentary question out of a turnless commentary group", () => {
    const first = commentary("c1", "First scan.");
    const asked = question("q1", "Which runner should I use?", undefined, "commentary");
    const answer = final("f1", "Final answer.");

    const items = buildTranscriptRenderItems({ entries: [first, asked, answer] });

    expect(items).toContainEqual({ type: "entry", entry: asked });
    expect(groupedEntries(items)).not.toContain(asked);
  });

  it("keeps the work of a turn stopped before it answered open", () => {
    for (const status of ["cancelled", "interrupted"] as const) {
      const turn = { id: `stopped-${status}`, status, durationMs: 430_000 };
      const entries = [
        tool("t1", turn),
        reply("r1", "Measuring the record first.", turn),
        tool("t2", turn),
        tool("t3", turn),
      ];

      const items = buildTranscriptRenderItems({ entries });

      expect(items).toEqual([
        expect.objectContaining({
          type: "workPhaseGroup",
          collapsible: true,
          defaultExpanded: true,
          entries,
          label: "Worked for 7m 10s · 3 tool updates",
        }),
      ]);
    }
  });

  it("keeps a stopped turn's work open above its usage row", () => {
    const turn = { id: "stopped-usage", status: "cancelled" as const, durationMs: 90_000 };
    const work = [tool("t1", turn), tool("t2", turn)];
    const usage: AppServerThreadActivityEntry = {
      type: "activity", id: "usage", summary: "Turn usage: 1,000 tokens", details: [], turn,
    };

    const items = buildTranscriptRenderItems({ entries: [...work, usage] });

    expect(items).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", defaultExpanded: true, entries: work }),
      { type: "entry", entry: usage },
    ]);
  });

  it("folds the work of a stopped turn that replied after it", () => {
    const turn = { id: "stopped-replied", status: "cancelled" as const, durationMs: 90_000 };
    const work = [tool("t1", turn), tool("t2", turn)];
    const answer = reply("r1", "Here is where I got to.", turn);

    const items = buildTranscriptRenderItems({ entries: [...work, answer] });

    expect(items).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: work }),
      { type: "entry", entry: answer },
    ]);
    expect(items[0]).not.toHaveProperty("defaultExpanded");
  });

  it("opens only the last work group of a stopped turn", () => {
    const turn = { id: "stopped-split", status: "cancelled" as const, durationMs: 90_000 };
    const asked = question("q1", "Which runner should I use?", turn);
    const before = [tool("t1", turn), tool("t2", turn)];
    const after = [tool("t3", turn), tool("t4", turn)];

    const items = buildTranscriptRenderItems({ entries: [...before, asked, ...after] });

    expect(items).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: before }),
      { type: "entry", entry: asked },
      expect.objectContaining({
        type: "workPhaseGroup",
        defaultExpanded: true,
        entries: after,
      }),
    ]);
    expect(items[0]).not.toHaveProperty("defaultExpanded");
  });

  it("folds the work of a completed turn that never replied", () => {
    const turn = completedTurn("completed-silent", 90_000);
    const work = [tool("t1", turn), tool("t2", turn)];

    const [group] = buildTranscriptRenderItems({ entries: work });

    expect(group).toMatchObject({ type: "workPhaseGroup", entries: work });
    expect(group).not.toHaveProperty("defaultExpanded");
  });

  it("treats rich Browser Use activities as completed-turn work in backward classification", () => {
    const turn = completedTurn("turn-browser-backward", 20_000);
    const browser: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-browser",
      summary: "Browsed example.com",
      status: "completed",
      turn,
      details: [
        {
          id: "call-1",
          kind: "command",
          label: "Inspect page",
          status: "completed",
          browserUse: { backend: "iab", browserId: "iab", url: "https://example.com/" },
        },
      ],
    };

    // Case 1: unphased assistant reply before a rich Browser Use card folds as an interim reply.
    const unphased = reply("r-interim", "Checking the page now.", turn);
    const answer = reply("r-final", "Verified the heading.", turn);
    const withInterim = buildTranscriptRenderItems({
      backend: "codex",
      entries: [unphased, browser, answer],
    });
    expect(withInterim).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: [unphased] }),
      expect.objectContaining({ type: "entry", entry: expect.objectContaining({ id: "activity-browser" }) }),
      { type: "entry", entry: answer },
    ]);

    // Case 2: a pre-browser live-diff-* activity is not misclassified as a trailing diff.
    const preDiff: AppServerThreadActivityEntry = {
      type: "activity",
      id: "live-diff-1",
      summary: "Edited app.tsx",
      status: "completed",
      turn,
      details: [
        {
          id: "diff-1",
          kind: "write",
          label: "Updated app.tsx",
          path: "src/app.tsx",
          status: "completed",
          fileDiff: { kind: "update", diff: "@@ -1 +1 @@\n-a\n+b\n", additions: 1, removals: 1 },
        },
      ],
    };
    const withPreDiff = buildTranscriptRenderItems({
      backend: "codex",
      entries: [preDiff, browser],
    });
    expect(withPreDiff).toEqual([
      expect.objectContaining({ type: "workPhaseGroup", entries: [preDiff] }),
      expect.objectContaining({ type: "entry", entry: expect.objectContaining({ id: "activity-browser" }) }),
    ]);
  });

  it("keeps standalone reasoning, denied Guardian reviews, and imageGeneration visible at top level while folding reasoning with tools into one work group", () => {
    const turn = completedTurn("turn-codex-prd02", 4_000);
    const reasoningEntry: AppServerThreadEntry = {
      type: "reasoning",
      id: "reason-standalone",
      status: "completed",
      durationMs: 2_000,
      summary: ["Checking icon dimensions."],
      content: [],
      turn,
    };
    const guardianEntry: AppServerThreadActivityEntry = {
      type: "activity",
      id: "guardian-denied-1",
      summary: "Auto review: Denied",
      tone: "warning",
      status: "failed",
      details: [
        {
          id: "rev-1",
          kind: "command",
          label: "Auto review: Denied",
          status: "failed",
          guardianReview: {
            reviewId: "rev-1",
            threadId: "thread-1",
            status: "denied",
            actionSummary: "npm publish",
          },
        },
      ],
      turn,
    };
    const imageEntry: AppServerThreadActivityEntry = {
      type: "activity",
      id: "image-gen-1",
      summary: "Generated image",
      status: "completed",
      details: [
        {
          id: "img-1",
          kind: "command",
          label: "Generated image",
          status: "completed",
          imageGeneration: {
            status: "completed",
            revisedPrompt: "Copper icon",
            transparentBackground: true,
          },
        },
      ],
      turn,
    };

    // Standalone reasoning + denied Guardian + imageGeneration: no empty work group.
    const standaloneItems = buildTranscriptRenderItems({
      backend: "codex",
      entries: [
        { type: "message", id: "u-1", role: "user", text: "Generate an icon", turn },
        reasoningEntry,
        guardianEntry,
        imageEntry,
        final("a-1", "Done.", turn),
      ],
    });
    expect(standaloneItems.map((item) => item.type)).toEqual([
      "entry",
      "entry",
      "entry",
      "entry",
      "entry",
    ]);

    // Reasoning paired with concrete tool work stays inside one unified work group.
    const withTools = buildTranscriptRenderItems({
      backend: "codex",
      entries: [
        { type: "message", id: "u-2", role: "user", text: "Inspect and edit", turn },
        reasoningEntry,
        tool("tool-1", turn),
        final("a-2", "Done.", turn),
      ],
    });
    expect(withTools).toEqual([
      expect.objectContaining({ type: "entry", entry: expect.objectContaining({ id: "u-2" }) }),
      expect.objectContaining({ type: "workPhaseGroup", entries: [reasoningEntry, expect.objectContaining({ id: "tool-1" })] }),
      expect.objectContaining({ type: "entry", entry: expect.objectContaining({ id: "a-2" }) }),
    ]);
  });
});

function groupedEntries(items: ReturnType<typeof buildTranscriptRenderItems>): AppServerThreadEntry[] {
  return items.flatMap((item) => item.type === "workPhaseGroup" ? item.entries : []);
}

function question(
  id: string,
  title: string,
  turn?: AppServerThreadMessageEntry["turn"],
  phase?: AppServerThreadMessageEntry["phase"],
): AppServerThreadMessageEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    text: title,
    delivery: "async",
    questions: [{ title, options: null }],
    ...(phase ? { phase } : {}),
    ...(turn ? { turn } : {}),
  };
}

function commentary(
  id: string,
  text: string,
  turn?: AppServerThreadMessageEntry["turn"]
): AppServerThreadMessageEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    phase: "commentary",
    text,
    ...(turn ? { turn } : {}),
  };
}

function final(
  id: string,
  text: string,
  turn?: AppServerThreadMessageEntry["turn"]
): AppServerThreadEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    phase: "final",
    text,
    ...(turn ? { turn } : {}),
  };
}

function reply(
  id: string,
  text: string,
  turn: AppServerThreadMessageEntry["turn"],
  phase?: AppServerThreadMessageEntry["phase"],
): AppServerThreadMessageEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    text,
    turn,
    ...(phase ? { phase } : {}),
  };
}

function steer(
  id: string,
  text: string,
  turn: AppServerThreadMessageEntry["turn"],
): AppServerThreadMessageEntry {
  return {
    type: "message",
    id,
    role: "user",
    text,
    turn,
  };
}

function tool(
  id: string,
  turn: AppServerThreadMessageEntry["turn"],
): AppServerThreadActivityEntry {
  return {
    type: "activity",
    id,
    summary: "Bash",
    details: [],
    turn,
  };
}

function review(
  id: string,
  displayText: string,
  turn?: AppServerThreadMessageEntry["turn"]
): AppServerThreadEntry {
  return {
    type: "review",
    id,
    displayText,
    review: displayText,
    ...(turn ? { turn } : {}),
  };
}

function completedTurn(id: string, durationMs: number): AppServerThreadMessageEntry["turn"] {
  return {
    id,
    status: "completed",
    durationMs,
  };
}

function failedTurn(id: string): AppServerThreadMessageEntry["turn"] {
  return {
    id,
    status: "failed",
    completedAt: 2_000,
  };
}
