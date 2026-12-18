import { describe, expect, it } from "vitest";
import type { AppServerThreadActivityEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { extractThreadReplayFromReadResult } from "../codex-app-server/client";

describe("Codex contextCompaction replay projection", () => {
  it("projects contextCompaction items without status as completed compaction activity entries", () => {
    const replay = extractThreadReplayFromReadResult({
      thread: {
        id: "codex-thread-1",
        status: { type: "idle" },
        turns: [
          {
            id: "turn-1",
            status: "completed",
            startedAt: 1_700_000_020_000,
            items: [
              {
                id: "u-1",
                type: "userMessage",
                content: [{ type: "text", text: "Compact and continue" }],
              },
              {
                id: "c-1",
                type: "contextCompaction",
              },
              {
                id: "a-1",
                type: "agentMessage",
                text: "Compaction complete.",
              },
            ],
          },
        ],
      },
    });

    expect(replay.entries.map((entry) => entry.type)).toEqual([
      "message",
      "activity",
      "message",
    ]);
    const compaction = replay.entries[1] as AppServerThreadActivityEntry;
    expect(compaction).toEqual({
      type: "activity",
      id: "context-compaction-c-1",
      summary: "Compacted context",
      status: "completed",
      details: [
        {
          id: "context-compaction-c-1:detail",
          kind: "read",
          label: "Older context was summarized",
          status: "completed",
        },
      ],
      turn: {
        id: "turn-1",
        status: "completed",
        startedAt: 1_700_000_020_000,
      },
    });
    expect(compaction.createdAt).toBeUndefined();
    expect(replay.messages.map((message) => ({ role: message.role, text: message.text }))).toEqual([
      { role: "user", text: "Compact and continue" },
      { role: "assistant", text: "Compaction complete." },
    ]);
  });

  it("maps status variants, warning tone, detail text, and item timestamps", () => {
    const replay = extractThreadReplayFromReadResult({
      thread: {
        id: "codex-thread-2",
        turns: [
          {
            id: "turn-1",
            status: "in_progress",
            items: [
              {
                id: "cmp-running",
                type: "contextCompaction",
                status: "inProgress",
                createdAt: 1_700_000_021_000,
              },
              {
                id: "cmp-failed",
                type: "ContextCompaction",
                status: "failed",
                error: { message: "Summary request timed out" },
                createdAt: 1_700_000_022_000,
              },
              {
                id: "cmp-cancelled",
                type: "context_compaction",
                status: "interrupted",
              },
              {
                type: "response_item",
                id: "outer-cmp",
                createdAt: 1_700_000_023_000,
                payload: {
                  type: "contextCompaction",
                  status: "completed",
                  summary: "Summarized 120,000 tokens",
                },
              },
            ],
          },
        ],
      },
    });

    const activities = replay.entries.filter(
      (entry): entry is AppServerThreadActivityEntry => entry.type === "activity",
    );
    expect(activities).toEqual([
      {
        type: "activity",
        id: "context-compaction-cmp-running",
        summary: "Compacting context",
        createdAt: 1_700_000_021_000,
        status: "in_progress",
        details: [
          {
            id: "context-compaction-cmp-running:detail",
            kind: "read",
            label: "Summarizing conversation history",
            status: "in_progress",
          },
        ],
        turn: { id: "turn-1", status: "in_progress" },
      },
      {
        type: "activity",
        id: "context-compaction-cmp-failed",
        summary: "Context compaction failed",
        createdAt: 1_700_000_022_000,
        status: "failed",
        tone: "warning",
        details: [
          {
            id: "context-compaction-cmp-failed:detail",
            kind: "read",
            label: "Summary request timed out",
            status: "failed",
          },
        ],
        turn: { id: "turn-1", status: "in_progress" },
      },
      {
        type: "activity",
        id: "context-compaction-cmp-cancelled",
        summary: "Context compaction stopped",
        status: "cancelled",
        details: [
          {
            id: "context-compaction-cmp-cancelled:detail",
            kind: "read",
            label: "Context compaction stopped",
            status: "cancelled",
          },
        ],
        turn: { id: "turn-1", status: "in_progress" },
      },
      {
        type: "activity",
        id: "context-compaction-outer-cmp",
        summary: "Compacted context",
        createdAt: 1_700_000_023_000,
        status: "completed",
        details: [
          {
            id: "context-compaction-outer-cmp:detail",
            kind: "read",
            label: "Summarized 120,000 tokens",
            status: "completed",
          },
        ],
        turn: { id: "turn-1", status: "in_progress" },
      },
    ]);
  });

  it("flushes surrounding tool activity groups and assigns unique fallback ids", () => {
    const replay = extractThreadReplayFromReadResult({
      thread: {
        id: "codex-thread-3",
        turns: [
          {
            id: "turn-1",
            status: "completed",
            items: [
              { id: "cmd-1", type: "commandExecution", command: "ls", status: "completed" },
              { type: "contextCompaction", status: "completed" },
              { type: "contextCompaction", status: "completed" },
              { id: "cmd-2", type: "commandExecution", command: "pwd", status: "completed" },
            ],
          },
        ],
      },
    });

    const activities = replay.entries.filter(
      (entry): entry is AppServerThreadActivityEntry => entry.type === "activity",
    );
    expect(activities.map((entry) => entry.summary)).toEqual([
      "Ran 1 command",
      "Compacted context",
      "Compacted context",
      "Ran 1 command",
    ]);
    expect(new Set(activities.map((entry) => entry.id)).size).toBe(4);
  });
});
