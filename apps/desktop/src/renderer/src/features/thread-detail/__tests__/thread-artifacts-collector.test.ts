import { describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { collectThreadArtifacts } from "@pwragent/shared/thread-artifacts";
import {
  combineTranscriptEntries,
  createTranscriptHistoryIndex,
  prependTranscriptHistoryPage,
} from "../../../lib/segmented-transcript";
import { createThreadArtifactsCollector } from "../thread-artifacts-collector";

function artifactActivity(params: {
  id: string;
  turnId: string;
  createdAt: number;
  artifactId: string;
  url: string;
  title: string;
  change: "created" | "updated" | "read" | "deleted";
  version?: string;
}): AppServerThreadActivityEntry {
  return {
    id: params.id,
    type: "activity",
    summary: params.title,
    createdAt: params.createdAt,
    turn: { id: params.turnId, status: "completed", completedAt: params.createdAt },
    details: [],
    artifacts: [
      {
        id: params.artifactId,
        url: params.url,
        title: params.title,
        change: params.change,
        ...(params.version ? { version: params.version } : {}),
        touchedAt: params.createdAt,
      },
    ],
  };
}

describe("createThreadArtifactsCollector", () => {
  it("does not revisit settled segmented history pages on streaming updates and preserves identity", () => {
    const index = createTranscriptHistoryIndex();
    let historicalVisits = 0;
    const older: AppServerThreadEntry[] = Array.from({ length: 120 }, (_, row) => {
      if (row === 10) {
        return artifactActivity({
          id: "art-old",
          turnId: "old-turn-10",
          createdAt: 1_000,
          artifactId: "id-1",
          url: "https://claude.ai/artifact/abc",
          title: "Board",
          change: "created",
        });
      }
      return {
        id: `old-${row}`,
        get type() {
          historicalVisits += 1;
          return "message" as const;
        },
        role: "user",
        text: `Historical ${row}`,
        turn: { id: `old-turn-${row}`, status: "completed" },
      };
    });
    const history = prependTranscriptHistoryPage({
      history: undefined,
      index,
      tailEntries: [],
      page: {
        backend: "claude",
        threadId: "t-1",
        fetchedAt: 1,
        replay: {
          entries: older,
          messages: [],
          pagination: { supportsPagination: true, hasPreviousPage: false },
        },
      },
    });
    const prompt: AppServerThreadEntry = {
      id: "prompt",
      type: "message",
      role: "user",
      text: "Update it",
      turn: { id: "live" },
    };

    const collector = createThreadArtifactsCollector();
    const initial = collector.collect({
      entries: combineTranscriptEntries(history, index, [prompt]),
    });
    expect(initial).toHaveLength(1);
    expect(initial[0]?.title).toBe("Board");

    historicalVisits = 0;
    for (let chunk = 0; chunk < 5; chunk += 1) {
      const answer: AppServerThreadEntry = {
        id: "live-answer",
        type: "message",
        role: "assistant",
        text: `Streaming ${chunk}`,
      };
      const next = collector.collect({
        entries: combineTranscriptEntries(history, index, [prompt, answer]),
      });
      expect(next).toBe(initial);
    }
    expect(historicalVisits).toBe(0);

    const liveUpdate = artifactActivity({
      id: "art-live",
      turnId: "live",
      createdAt: 2_000,
      artifactId: "id-1",
      url: "https://claude.ai/artifact/abc",
      title: "Board",
      change: "updated",
      version: "v2",
    });
    const updated = collector.collect({
      entries: combineTranscriptEntries(history, index, [prompt]),
      livePendingEntry: liveUpdate,
    });
    expect(historicalVisits).toBe(0);
    expect(updated).toEqual(
      collectThreadArtifacts([...older, prompt, liveUpdate]),
    );
  });

  it("matches collectThreadArtifacts across plain-array growth and replacement", () => {
    const collector = createThreadArtifactsCollector();
    const baseEntries: AppServerThreadEntry[] = Array.from({ length: 80 }, (_, row) =>
      row === 5
        ? artifactActivity({
            id: "a-1",
            turnId: "t-5",
            createdAt: 1_000,
            artifactId: "id-a",
            url: "https://claude.ai/artifact/a",
            title: "Alpha",
            change: "created",
          })
        : {
            id: `m-${row}`,
            type: "message",
            role: "user",
            text: `msg ${row}`,
          },
    );

    const first = collector.collect({ entries: baseEntries });
    expect(first).toEqual(collectThreadArtifacts(baseEntries));

    const grown = [
      ...baseEntries,
      artifactActivity({
        id: "a-2",
        turnId: "t-81",
        createdAt: 2_000,
        artifactId: "id-b",
        url: "https://claude.ai/artifact/b",
        title: "Beta",
        change: "created",
      }),
    ];
    const second = collector.collect({ entries: grown });
    expect(second).toEqual(collectThreadArtifacts(grown));

    const replaced: AppServerThreadEntry[] = [
      artifactActivity({
        id: "a-3",
        turnId: "t-1",
        createdAt: 3_000,
        artifactId: "id-c",
        url: "https://claude.ai/artifact/c",
        title: "Gamma",
        change: "read",
      }),
    ];
    const third = collector.collect({ entries: replaced });
    expect(third).toEqual(collectThreadArtifacts(replaced));
  });
});
