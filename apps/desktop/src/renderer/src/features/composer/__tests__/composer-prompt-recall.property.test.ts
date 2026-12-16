import type {
  AppServerReadThreadResponse,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  createTranscriptHistoryIndex,
  prependTranscriptHistoryPage,
  type LoadedTranscriptHistory,
} from "../../../lib/segmented-transcript";
import { buildComposerPromptRecall } from "../composer-prompt-recall";

function page(entries: AppServerThreadMessageEntry[]): AppServerReadThreadResponse {
  return {
    backend: "codex", threadId: "thread", fetchedAt: 1,
    replay: { entries, messages: [], pagination: { supportsPagination: true, hasPreviousPage: true } },
  };
}

function row(id: string, text: string, role: AppServerThreadMessageEntry["role"] = "user"): AppServerThreadMessageEntry {
  return { type: "message", id, text, role };
}

const scope = "thread:codex:thread";
const operation = fc.record({
  kind: fc.constantFrom("prepend", "append", "tail", "hide", "revise"),
  prompt: fc.boolean(),
  slot: fc.nat(10),
  value: fc.constantFrom("repeat", "other", "new prompt", "", "  repeat "),
});

describe("recall from segmented transcripts", () => {
  it("agrees with a flat transcript model across pagination, replacement and visibility changes", () => {
    fc.assert(fc.property(fc.array(operation, { minLength: 5, maxLength: 22 }), fc.integer({ min: 1, max: 5 }),
      (operations, limit) => {
        const index = createTranscriptHistoryIndex();
        let history: LoadedTranscriptHistory | undefined;
        const archived: AppServerThreadMessageEntry[] = [];
        let tail: AppServerThreadMessageEntry[] = [];
        const hidden = new Set<string>();
        const revised = new Map<string, AppServerThreadMessageEntry>();
        for (const [step, op] of operations.entries()) {
          const entry = row(`row-${step}`, op.value, op.prompt ? "user" : "assistant");
          const target = archived[op.slot % archived.length];
          if (op.kind === "prepend" || op.kind === "append") {
            const params = { history, index, page: page([entry]), tailEntries: tail };
            if (op.kind === "prepend") {
              history = prependTranscriptHistoryPage(params);
              archived.unshift(entry);
            } else {
              history = appendTranscriptHistoryPage(params);
              archived.push(entry);
            }
          } else if (op.kind === "tail") {
            tail = [row(`optimistic-${step}`, "pending"), entry];
          } else if (target && op.kind === "hide") {
            hidden.add(target.id);
          } else if (target) {
            revised.set(target.id, { ...target, text: op.value });
          }
          const flat = [
            ...archived.filter((item) => !hidden.has(item.id)).map((item) => revised.get(item.id) ?? item),
            ...tail,
          ].reverse();
          const expected = [...new Set(flat
            .filter((item) => item.role === "user" && !item.id.startsWith("optimistic-"))
            .map((item) => item.text.trim()).filter(Boolean))].slice(0, limit);
          const view = combineTranscriptEntries(history, index, tail, {
            excludedHistoryEntryIds: new Set(hidden),
            historyEntryOverrides: new Map(revised),
          });
          expect(buildComposerPromptRecall([], view, scope, false, limit).map((item) => item.draft.trim()))
            .toEqual(expected);
        }
      },
    ), { numRuns: Number(process.env.MBT_RUNS ?? 12) });
  });

  it("reads the latest prompts without materializing archived assistant rows", () => {
    const index = createTranscriptHistoryIndex();
    let history: LoadedTranscriptHistory | undefined;
    let assistantRowVisits = 0;
    for (let segment = 0; segment < 4; segment += 1) {
      const entries = Array.from({ length: 32 }, () => row("unused", "Assistant answer", "assistant"));
      entries.forEach((entry, position) => {
        Object.defineProperty(entry, "id", { get() { assistantRowVisits += 1; return `a-${segment}-${position}`; } });
      });
      entries.unshift(row(`p-${segment}`, `Prompt ${segment}`));
      history = appendTranscriptHistoryPage({ history, index, page: page(entries), tailEntries: [] });
    }
    const view = combineTranscriptEntries(history, index, []);
    assistantRowVisits = 0;
    expect(buildComposerPromptRecall([], view, scope, false, 2).map((item) => item.draft))
      .toEqual(["Prompt 3", "Prompt 2"]);
    expect(assistantRowVisits).toBe(0);
  });
});
