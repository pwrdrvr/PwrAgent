import type {
  AppServerReadThreadResponse,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  appendTranscriptHistoryPage,
  combineTranscriptEntries,
  combineTranscriptMessages,
  combineTranscriptResponse,
  createTranscriptHistoryIndex,
  createTranscriptReviewPresentation,
  isTranscriptAppend,
  prependTranscriptHistoryPage,
  segmentedTranscriptDisplay,
  reviseArchivedOutputFiles,
  type LoadedTranscriptHistory,
  type TranscriptHistoryPage,
} from "../segmented-transcript";
import { collectRewindableMessageIds } from "../../features/thread-detail/thread-rewind";

function message(id: string, text = id): AppServerThreadMessageEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    text,
  };
}

function response(
  entries: AppServerThreadEntry[],
  previousCursor?: string,
): AppServerReadThreadResponse {
  return {
    backend: "codex",
    fetchedAt: 1,
    threadId: "thread-1",
    replay: {
      entries,
      messages: entries.flatMap((entry) =>
        entry.type === "message"
          ? [{
              id: entry.id,
              role: entry.role,
              text: entry.text,
            }]
          : []
      ),
      pagination: {
        supportsPagination: true,
        hasPreviousPage: Boolean(previousCursor),
        ...(previousCursor ? { previousCursor } : {}),
      },
    },
  };
}

function historyPages(
  history: LoadedTranscriptHistory | undefined,
): TranscriptHistoryPage[] {
  const pages: TranscriptHistoryPage[] = [];
  let page = history?.oldestPage;
  while (page) {
    pages.push(page);
    page = page.newerPage;
  }
  return pages;
}

describe("segmented transcript history", () => {
  it("certifies a promoted tail but reconciles middle revisions, visibility changes and prepends", () => {
    const index = createTranscriptHistoryIndex();
    const retain = (history: LoadedTranscriptHistory | undefined, entries: AppServerThreadEntry[]) =>
      appendTranscriptHistoryPage({ history, index, page: response(entries), tailEntries: [] });
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(id => message(id));
    let history = retain(undefined, [a!, b!]);
    const before = combineTranscriptEntries(history, index, [c!]);
    history = retain(history, [c!]);
    const promoted = combineTranscriptEntries(history, index, [d!]);
    expect(isTranscriptAppend(before, promoted)).toBe(true);
    const revised = message("b", "corrected");
    history = retain(history, [revised, d!]);
    const after = combineTranscriptEntries(history, index, [e!]);
    expect(isTranscriptAppend(promoted, after)).toBe(false);
    expect([...promoted]).toEqual([a, b, c, d]);
    expect([...after]).toEqual([a, revised, c, d, e]);
    const overlay = combineTranscriptEntries(history, index, [message("b", "live"), e!, message("f")]);
    expect(isTranscriptAppend(after, overlay)).toBe(false);
    const hidden = combineTranscriptEntries(history, index, [e!, message("f"), message("g")], {
      excludedHistoryEntryIds: new Set(["b"]), historyEntryOverrides: new Map(),
    });
    expect(isTranscriptAppend(after, hidden)).toBe(false);
    const older = prependTranscriptHistoryPage({ history, index, page: response([message("older")]), tailEntries: [] });
    expect(isTranscriptAppend(after, combineTranscriptEntries(older, index, [e!]))).toBe(false);
  });

  it("checks every promoted warm row when several owner pages arrive between renders", () => {
    const index = createTranscriptHistoryIndex();
    let history: LoadedTranscriptHistory | undefined;
    const page = (...entries: AppServerThreadEntry[]) => {
      history = appendTranscriptHistoryPage({ history, index, page: response(entries), tailEntries: [] });
    };
    const [a, b, c, d, e] = ["a", "b", "c", "d", "e"].map(id => message(id));
    page(a!);
    const before = combineTranscriptEntries(history, index, [b!, c!, d!]);
    const stale = combineTranscriptEntries(history, index, [b!, message("c", "stale"), d!]);
    page(b!);
    page();
    page(c!);
    const after = combineTranscriptEntries(history, index, [d!, e!]);
    expect(isTranscriptAppend(before, after)).toBe(true);
    expect(isTranscriptAppend(stale, after)).toBe(false);
  });

  it("keeps rewind prompts and pending-turn lookups scoped to their captured pages", () => {
    const prompt = (id: string): AppServerThreadMessageEntry => ({
      ...message(id), role: "user", turn: { id: "turn" },
    });
    const index = createTranscriptHistoryIndex();
    let history = appendTranscriptHistoryPage({ history: undefined, index, page: response([prompt("first")]), tailEntries: [] });
    const view = segmentedTranscriptDisplay(combineTranscriptEntries(history, index, []))!;
    history = appendTranscriptHistoryPage({ history, index, page: response([prompt("newer")]), tailEntries: [] });
    prependTranscriptHistoryPage({ history, index, page: response([prompt("older")]), tailEntries: [] });
    expect({
      turn: [...view.entriesForTurn("turn")].map(entry => entry.id),
      first: ["older", "first", "newer"].map(id => view.isFirstPrompt(id, true)),
    }).toEqual({ turn: ["first"], first: [false, true, false] });
  });

  it("keeps captured page reads equal to the flat replay across later owner updates", () => {
    fc.assert(fc.property(fc.array(fc.record({
      direction: fc.constantFrom("prepend", "append", "revise", "empty"),
      turn: fc.integer({ min: 0, max: 2 }),
      user: fc.boolean(),
    }), { minLength: 3, maxLength: 18, size: "max" }), steps => {
      const index = createTranscriptHistoryIndex();
      let history: LoadedTranscriptHistory | undefined;
      let flat: AppServerThreadEntry[] = [];
      const snapshots = [];
      for (const [i, step] of steps.entries()) {
        const previous = flat.find(entry => entry.turn?.id === String(step.turn));
        const revise = step.direction === "revise" && previous;
        const entry: AppServerThreadMessageEntry = {
          ...message(revise ? previous.id : String(i), `snapshot ${i}`),
          turn: { id: String(step.turn) }, role: step.user ? "user" : "assistant",
        };
        // Keep the role of a revised message. Captured page indexes describe
        // replayed prompts, while later text revisions belong to the next view.
        if (revise && previous.type === "message") entry.role = previous.role;
        const page = response(step.direction === "empty" ? [] : [entry]);
        const prepend = step.direction === "prepend";
        history = (prepend ? prependTranscriptHistoryPage : appendTranscriptHistoryPage)({ history, index, page, tailEntries: [] });
        if (revise) flat = flat.map(old => old.id === entry.id ? entry : old);
        else if (step.direction !== "empty") flat = prepend ? [entry, ...flat] : [...flat, entry];
        const entries = combineTranscriptEntries(history, index, []);
        if (flat.length) snapshots.push({ entries, flat });
      }
      for (const { entries, flat } of snapshots) {
        const display = segmentedTranscriptDisplay(entries)!;
        expect([...entries]).toEqual(flat);
        const rewindable = collectRewindableMessageIds(flat, "codex");
        for (const entry of flat) {
          expect(display.isFirstPrompt(entry.id, false)).toBe(rewindable.has(entry.id));
        }
        for (const turn of ["0", "1", "2"]) {
          const actual = [...display.entriesForTurn(turn)].map(entry => entry.id).sort();
          expect(actual).toEqual(flat.filter(entry => entry.turn?.id === turn).map(entry => entry.id).sort());
        }
      }
    }), { numRuns: 5 });
  });

  it("finds the latest visible prompt and the first prompt per turn across page boundaries", () => {
    fc.assert(fc.property(
      fc.array(fc.oneof(fc.nat(7), fc.constant(undefined)), { minLength: 2, maxLength: 28 }),
      fc.boolean(),
      (turns, allowUnbound) => {
        const entries = turns.map((turn, position): AppServerThreadMessageEntry => ({
          id: String(position), type: "message", text: String(position), role: "user",
          ...(turn === undefined ? {} : { turn: { id: String(turn) } }),
        }));
        const index = createTranscriptHistoryIndex();
        const half = Math.floor(entries.length / 2);
        const history = prependTranscriptHistoryPage({
          history: undefined, index, page: response(entries.slice(0, half)), tailEntries: [],
        });
        const segments = segmentedTranscriptDisplay(combineTranscriptEntries(history, index, entries.slice(half)))!;
        const reference = collectRewindableMessageIds(entries, allowUnbound ? "claude" : "codex");
        expect(segments.hasRewindablePrompt(allowUnbound)).toBe(reference.size > 0);
        for (const row of entries) expect(segments.isFirstPrompt(row.id, allowUnbound)).toBe(reference.has(row.id));
        expect(segments.latestPrompt((row) => segments.isFirstPrompt(row.id, allowUnbound)))
          .toBe(entries.findLast((row) => reference.has(row.id)));
      },
    ));
  });

  it.each([false, true])("keeps a paged receipt in its original slot when the live update arrived first is %s", (liveFirst) => {
    const id = "correspondence:receipt";
    const receipt: AppServerThreadMessageEntry = {
      ...message(id, "Queued"), createdAt: 100,
      origin: { kind: "pwragent", systemReason: "thread-correspondence", correspondenceRevision: 2 },
      parts: [{ type: "text", text: "Queued" }, { type: "file", name: "fixture.txt" }],
    };
    const live: AppServerThreadMessageEntry = {
      ...message(id, "Started"), createdAt: 200,
      origin: { ...receipt.origin!, correspondenceRevision: 3 },
    };
    const index = createTranscriptHistoryIndex();
    const page = response([message("first"), receipt]);
    page.replay.messages = [message("first"), receipt];
    const history = prependTranscriptHistoryPage({
      history: undefined, index, page, tailEntries: liveFirst ? [message("later"), live] : [message("later")],
    });
    const entries = combineTranscriptEntries(history, index, [message("later"), live]);
    const messages = combineTranscriptMessages(history, index, [message("later"), live]);
    expect(entries.map((entry) => entry.id)).toEqual(["first", id, "later"]);
    expect(messages.map((entry) => entry.id)).toEqual(["first", id, "later"]);
    for (const row of [entries[1], messages[1]]) {
      expect(row).toMatchObject({ text: "Started", createdAt: 100,
        parts: [{ type: "text", text: "Started" }, { type: "file", name: "fixture.txt" }] });
    }
  });

  it("preserves retained slots and earlier views through successive warm revisions", () => {
    fc.assert(fc.property(fc.array(fc.string(), { minLength: 2, maxLength: 20 }), (revisions) => {
      const index = createTranscriptHistoryIndex();
      let history = prependTranscriptHistoryPage({
        history: undefined, index, page: response([message("older", "Original"), message("second")]), tailEntries: [],
      });
      const views = revisions.map((text, revision) => {
        history = appendTranscriptHistoryPage({
          history, index, page: response([message("older", text), message(`new-${revision}`)]), tailEntries: [],
        });
        return { entries: combineTranscriptEntries(history, index, []), messages: combineTranscriptMessages(history, index, []) };
      });
      views.forEach(({ entries, messages }, revision) => {
        const expected = ["older", "second", ...Array.from({ length: revision + 1 }, (_, row) => `new-${row}`)];
        expect(entries.map((entry) => entry.id)).toEqual(expected);
        expect(messages.map((entry) => entry.id)).toEqual(expected);
        expect(entries[0]).toMatchObject({ text: revisions[revision] });
        expect(messages[0]).toMatchObject({ text: revisions[revision] });
      });
    }));
  });

  it.each(["inline", "native"])("keeps suppressed %s prompts hidden when a refreshed tail overlaps history", (mode) => {
    const prompt: AppServerThreadMessageEntry = {
      type: "message", id: "internal", role: "user",
      text: mode === "inline"
        ? "<pwragent-inline-review-instructions>\nInspect this diff.\n</pwragent-inline-review-instructions>"
        : "Review the code changes against the base branch 'main'. Provide prioritized, actionable findings.",
      turn: { id: "review-turn", status: "completed" },
    };
    const review: AppServerThreadEntry = {
      type: "review", id: "review", review: "No findings.", turn: prompt.turn,
    };
    const authored: AppServerThreadMessageEntry = {
      ...prompt, id: "authored", text: "Please check the renderer too.",
    };
    const historyEntries = mode === "native" ? [review, prompt, authored] : [prompt, authored];
    const index = createTranscriptHistoryIndex();
    const history = prependTranscriptHistoryPage({
      history: undefined, index, page: response(historyEntries), tailEntries: [],
    });

    // Hidden in retained history, still hidden while the refreshed tail
    // overlaps it, and hidden again after that tail window moves forward.
    for (const tailEntries of [[], [prompt, authored], []]) {
      const presentation = createTranscriptReviewPresentation({
        history, index, tailEntries, tailMessages: response(tailEntries).replay.messages,
      });
      expect(combineTranscriptEntries(history, index, presentation.tailEntries, presentation)
        .map((entry) => entry.id)).toEqual(mode === "native" ? ["review", "authored"] : ["authored"]);
      expect(combineTranscriptMessages(history, index, presentation.tailMessages, presentation)
        .map((entry) => entry.id)).toEqual(["authored"]);
    }
  });

  it("keeps array behavior while the tail remains authoritative by exact id", () => {
    const index = createTranscriptHistoryIndex();
    const tail = [message("tail", "Authoritative tail")];
    const history = prependTranscriptHistoryPage({
      history: undefined,
      index,
      page: response([
        message("older", "Repeated"),
        message("repeat-distinct", "Repeated"),
        message("tail", "Stale overlap"),
      ]),
      tailEntries: tail,
    });
    const entries = combineTranscriptEntries(history, index, tail);

    expect(Array.isArray(entries)).toBe(true);
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.id)).toEqual([
      "older",
      "repeat-distinct",
      "tail",
    ]);
    const lastEntry = entries.at(-1);
    expect(lastEntry?.type === "message" && lastEntry.text).toBe(
      "Authoritative tail",
    );
    expect(entries.slice(-2).map((entry) => entry.id)).toEqual([
      "repeat-distinct",
      "tail",
    ]);

    const combinedResponse = combineTranscriptResponse({
      history,
      index,
      response: response(tail, "tail-cursor"),
    });
    expect(combinedResponse?.replay.messages.map((item) => item.id)).toEqual([
      "older",
      "repeat-distinct",
      "tail",
    ]);
    expect(combinedResponse?.replay.pagination.hasPreviousPage).toBe(false);
  });

  it("pins a linear history-storage work budget as pages accumulate", () => {
    const pageCount = 100;
    const entriesPerPage = 50;
    const index = createTranscriptHistoryIndex();
    let history: LoadedTranscriptHistory | undefined;
    let allocatedHistoryEntrySlots = 0;
    let copiedPriorEntrySlots = 0;

    for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
      const retainedPages = historyPages(history);
      const retainedArrays = new Set(retainedPages.map((page) => page.entries));
      history = prependTranscriptHistoryPage({
        history,
        index,
        page: response(
          Array.from({ length: entriesPerPage }, (_value, entryIndex) =>
            message(`page-${pageIndex}-entry-${entryIndex}`)
          ),
          pageIndex + 1 < pageCount ? `cursor-${pageIndex + 1}` : undefined,
        ),
        tailEntries: [],
      });

      const nextPages = historyPages(history);
      const nextArrays = new Set(nextPages.map((page) => page.entries));
      for (const retainedPage of retainedPages) {
        if (!nextArrays.has(retainedPage.entries)) {
          copiedPriorEntrySlots += retainedPage.entries.length;
        }
      }
      const newArrays = nextPages.filter(
        (page) => !retainedArrays.has(page.entries)
      );
      allocatedHistoryEntrySlots += newArrays.reduce(
        (total, page) => total + page.entries.length,
        0,
      );

      // Creating the public array view is O(1) in transcript entries. It must
      // not flatten the page chain merely to report its length.
      expect(combineTranscriptEntries(history, index, [])).toHaveLength(
        (pageIndex + 1) * entriesPerPage,
      );
    }

    const loadedEntries = pageCount * entriesPerPage;
    const legacyGrowingArrayEntryCopies =
      entriesPerPage * pageCount * (pageCount + 1) / 2;
    expect({
      allocatedHistoryEntrySlots,
      copiedPriorEntrySlots,
      loadedEntries,
    }).toEqual({
      allocatedHistoryEntrySlots: 5_000,
      copiedPriorEntrySlots: 0,
      loadedEntries: 5_000,
    });
    expect(legacyGrowingArrayEntryCopies).toBe(252_500);
  });

  it("keeps live-tail window work independent of loaded history entries", () => {
    const index = createTranscriptHistoryIndex();
    let history: LoadedTranscriptHistory | undefined;
    let retainedHistoryIdReads = 0;

    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const entries = Array.from(
        { length: 50 },
        (_value, entryIndex): AppServerThreadMessageEntry => {
          const id = `history-${pageIndex}-${entryIndex}`;
          return {
            type: "message",
            get id() {
              retainedHistoryIdReads += 1;
              return id;
            },
            role: "assistant",
            text: id,
          };
        },
      );
      history = prependTranscriptHistoryPage({
        history,
        index,
        page: response(entries, `cursor-${pageIndex}`),
        tailEntries: [],
      });
    }

    retainedHistoryIdReads = 0;
    let tail: AppServerThreadEntry[] = [];
    for (let liveIndex = 0; liveIndex < 100; liveIndex += 1) {
      tail = [...tail, message(`live-${liveIndex}`)];
      const entries = combineTranscriptEntries(history, index, tail);
      expect(entries).toHaveLength(1_000 + tail.length);
      expect(entries.slice(-1)[0]?.id).toBe(`live-${liveIndex}`);
    }

    expect(retainedHistoryIdReads).toBe(0);
  });

  it("places a retained completed plan beside its owning historical turn", () => {
    const index = createTranscriptHistoryIndex();
    const olderTurn = {
      id: "turn-older",
      status: "completed" as const,
      startedAt: 1_000,
      completedAt: 2_000,
    };
    const retainedPlan: AppServerThreadEntry = {
      type: "plan",
      id: "retained-plan",
      createdAt: 1_500,
      steps: [{ status: "completed", step: "Keep the plan with its turn" }],
      turn: olderTurn,
    };
    const history = prependTranscriptHistoryPage({
      history: undefined,
      index,
      page: response([{
        ...message("older-final"),
        createdAt: 2_000,
        turn: olderTurn,
      }]),
      tailEntries: [],
    });
    const tail: AppServerThreadEntry[] = [
      {
        ...message("newer-commentary"),
        createdAt: 3_100,
        turn: {
          id: "turn-newer",
          status: "in_progress",
          startedAt: 3_000,
        },
      },
      retainedPlan,
    ];

    const entries = combineTranscriptEntries(
      history,
      index,
      tail,
      undefined,
      [retainedPlan],
    );

    expect(entries.map((entry) => entry.id)).toEqual([
      "retained-plan",
      "older-final",
      "newer-commentary",
    ]);
  });

  it.each(["failed", "cancelled"] as const)(
    "places retained edits from a %s turn beside that historical turn",
    (status) => {
      const index = createTranscriptHistoryIndex();
      const olderTurn = {
        id: "turn-older",
        status,
        startedAt: 1_000,
        completedAt: 2_000,
      };
      const retainedEdit: AppServerThreadEntry = {
        type: "activity",
        id: `retained-${status}-edit`,
        createdAt: 1_500,
        details: [],
        status: "completed",
        summary: "Edited 1 file",
        turn: olderTurn,
      };
      const history = prependTranscriptHistoryPage({
        history: undefined,
        index,
        page: response([{
          ...message("older-terminal-message"),
          createdAt: 2_000,
          turn: olderTurn,
        }]),
        tailEntries: [],
      });
      const tail: AppServerThreadEntry[] = [
        {
          ...message("newer-commentary"),
          createdAt: 3_100,
          turn: {
            id: "turn-newer",
            status: "in_progress",
            startedAt: 3_000,
          },
        },
        retainedEdit,
      ];

      const entries = combineTranscriptEntries(
        history,
        index,
        tail,
        undefined,
        [retainedEdit],
      );

      expect(entries.map((entry) => entry.id)).toEqual([
        `retained-${status}-edit`,
        "older-terminal-message",
        "newer-commentary",
      ]);
    },
  );

  it("caches retained-entry placement across streamed tail updates", () => {
    const index = createTranscriptHistoryIndex();
    const olderTurn = {
      id: "turn-older",
      status: "completed" as const,
    };
    let owningTurnTimeReads = 0;
    let unrelatedTurnTimeReads = 0;
    const history = prependTranscriptHistoryPage({
      history: undefined,
      index,
      page: response([
        ...Array.from({ length: 100 }, (_value, entryIndex) => ({
          ...message(`unrelated-${entryIndex}`),
          get createdAt() {
            unrelatedTurnTimeReads += 1;
            return entryIndex;
          },
          turn: { id: `unrelated-turn-${entryIndex}`, status: "completed" as const },
        })),
        {
          ...message("older-final"),
          get createdAt() {
            owningTurnTimeReads += 1;
            return 2_000;
          },
          turn: olderTurn,
        },
      ]),
      tailEntries: [],
    });
    const retainedEdit: AppServerThreadEntry = {
      type: "activity",
      id: "retained-edit",
      createdAt: 1_500,
      details: [],
      status: "completed",
      summary: "Edited 1 file",
      turn: olderTurn,
    };

    expect(combineTranscriptEntries(
      history,
      index,
      [message("streaming-message"), retainedEdit],
      undefined,
      [retainedEdit],
    )).toHaveLength(103);
    expect(owningTurnTimeReads).toBe(1);
    expect(unrelatedTurnTimeReads).toBe(0);

    owningTurnTimeReads = 0;
    for (let updateIndex = 0; updateIndex < 100; updateIndex += 1) {
      expect(combineTranscriptEntries(
        history,
        index,
        [message("streaming-message", `update-${updateIndex}`), retainedEdit],
        undefined,
        [retainedEdit],
      )).toHaveLength(103);
    }
    expect(owningTurnTimeReads).toBe(0);
    expect(unrelatedTurnTimeReads).toBe(0);
  });

  it("pins linear work for reverse numeric-index searches", () => {
    const index = createTranscriptHistoryIndex();
    let history: LoadedTranscriptHistory | undefined;
    let retainedHistoryIdReads = 0;

    for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
      const entries = Array.from(
        { length: 50 },
        (_value, entryIndex): AppServerThreadMessageEntry => {
          const id = `history-${pageIndex}-${entryIndex}`;
          return {
            type: "message",
            get id() {
              retainedHistoryIdReads += 1;
              return id;
            },
            role: "assistant",
            text: id,
          };
        },
      );
      history = prependTranscriptHistoryPage({
        history,
        index,
        page: response(entries, `cursor-${pageIndex}`),
        tailEntries: [],
      });
    }

    retainedHistoryIdReads = 0;
    const entries = combineTranscriptEntries(history, index, []);
    let found = false;
    for (let entryIndex = entries.length - 1; entryIndex >= 0; entryIndex -= 1) {
      if (entries[entryIndex]?.id === "missing-entry") {
        found = true;
        break;
      }
    }

    expect(found).toBe(false);
    expect(retainedHistoryIdReads).toBe(2_000);
  });

  it("does not insert a retained tool before an untimed opening user prompt of its turn", () => {
    const index = createTranscriptHistoryIndex();
    const turn0 = { id: "turn-0", status: "completed" as const, startedAt: 10, completedAt: 15 };
    const turn1 = { id: "turn-1", status: "completed" as const, startedAt: 20, completedAt: 25 };
    const history = prependTranscriptHistoryPage({
      history: undefined,
      index,
      page: response([
        { type: "message", id: "p-0", role: "user", text: "prompt 0", turn: turn0 },
      ]),
      tailEntries: [
        { type: "message", id: "p-1", role: "user", text: "prompt 1", turn: turn1 },
      ],
    });
    const retainedTool: AppServerThreadEntry = {
      type: "activity",
      id: "live-tools-turn-0-0",
      createdAt: 10,
      details: [{ id: "d-0", kind: "command", label: "cmd", status: "completed" }],
      status: "completed",
      summary: "Ran cmd",
      turn: turn0,
    };

    const combined = Array.from(
      combineTranscriptEntries(
        history,
        index,
        [{ type: "message", id: "p-1", role: "user", text: "prompt 1", turn: turn1 }, retainedTool],
        undefined,
        [retainedTool],
      ),
    );

    expect(combined.map((entry) => entry.id)).toEqual([
      "p-0",
      "live-tools-turn-0-0",
      "p-1",
    ]);
  });

  it("keeps neighboring turns contiguous when one inserts after its last row and the next inserts before its first", () => {
    const index = createTranscriptHistoryIndex();
    const turn0 = { id: "turn-0", status: "completed" as const, startedAt: 10, completedAt: 15 };
    const turn1 = { id: "turn-1", status: "completed" as const, startedAt: 20, completedAt: 25 };
    const history = prependTranscriptHistoryPage({
      history: undefined,
      index,
      page: response([
        { type: "message", id: "p-0", role: "user", text: "prompt 0", turn: turn0 },
        { type: "message", id: "p-1", role: "assistant", phase: "final", text: "answer 1", turn: turn1 },
      ]),
      tailEntries: [],
    });
    const retainedTurn1Tool: AppServerThreadEntry = {
      type: "activity",
      id: "live-tools-turn-1-0",
      details: [{ id: "d-1", kind: "command", label: "cmd 1", status: "completed" }],
      status: "completed",
      summary: "Ran cmd 1",
      turn: turn1,
    };
    const retainedTurn0Tool: AppServerThreadEntry = {
      type: "activity",
      id: "live-tools-turn-0-1",
      details: [{ id: "d-0", kind: "command", label: "cmd 0", status: "completed" }],
      status: "completed",
      summary: "Ran cmd 0",
      turn: turn0,
    };

    const combined = Array.from(
      combineTranscriptEntries(
        history,
        index,
        [retainedTurn1Tool, retainedTurn0Tool],
        undefined,
        [retainedTurn1Tool, retainedTurn0Tool],
      ),
    );

    expect(combined.map((entry) => entry.id)).toEqual([
      "p-0",
      "live-tools-turn-0-1",
      "live-tools-turn-1-0",
      "p-1",
    ]);
  });
});

it("routes repeated file deliveries without reading unrelated archived calls again", () => {
  let reads = 0;
  const size = 64;
  const deliveries = 8;
  const entries: AppServerThreadEntry[] = Array.from({ length: size }, (_, i) => ({
    type: "activity", id: `row-${i}`, turn: { id: "old" }, summary: "Call",
    details: [{ get id() { if (i < size - 1) reads++; return `detail-${i}`; }, kind: "command", label: "Call", status: "completed" }],
  }));
  const index = createTranscriptHistoryIndex();
  let history = prependTranscriptHistoryPage({ history: undefined, index, tailEntries: [], page: response(entries) });
  const detail = { id: `detail-${size - 1}`, kind: "command" as const, label: "Call", status: "completed" as const,
    outputFiles: [{ kind: "resource" as const, server: "reports", name: "Report", uri: "reports:1" }] };
  history = reviseArchivedOutputFiles(history, index, "old", detail)!;
  // A repeated result can supply its lifecycle after the file is already visible.
  const timed = { ...detail, startedAtMs: 100, completedAtMs: 130 };
  history = reviseArchivedOutputFiles(history, index, "old", timed)!;
  expect(combineTranscriptEntries(history, index, []).at(-1)).toMatchObject({
    startedAtMs: 100, completedAtMs: 130, details: [timed],
  });
  reads = 0;
  for (let i = 0; i < deliveries; i++) {
    expect(reviseArchivedOutputFiles(history, index, "old", detail)).toBe(history);
  }
  expect(reads).toBe(0);
  expect(combineTranscriptEntries(history, index, []).at(-1)).toMatchObject({ details: [detail] });
});

it("resolves archived file completions after the owner regroups calls and an older page arrives", () => {
  const group = (id: string, ...callIds: string[]): AppServerThreadActivityEntry => ({
    id, type: "activity", turn: { id: "turn" }, summary: "Reports", status: "in_progress",
    details: callIds.map((id) => ({ id, kind: "command", label: id, status: "in_progress" })),
  });
  const index = createTranscriptHistoryIndex();
  let history = prependTranscriptHistoryPage({ index, history: undefined, tailEntries: [], page: response([group("row", "a", "b")]) });
  const finish = (id: string) => reviseArchivedOutputFiles(history, index, "turn", {
    id, kind: "command", label: id, status: "completed", outputFiles: [{ kind: "resource", server: "reports", name: id, uri: `reports:${id}` }],
  });
  history = finish("a")!;
  const first = combineTranscriptEntries(history, index, []);
  history = appendTranscriptHistoryPage({ index, history, tailEntries: [], page: response([group("row", "b", "c")]) });
  expect(finish("a")).toBeUndefined();
  history = finish("c")!;
  history = prependTranscriptHistoryPage({ index, history, tailEntries: [], page: response([group("prior", "d")]) });
  history = finish("d")!;
  expect([...combineTranscriptEntries(history, index, [])]).toMatchObject([
    { id: "prior", details: [{ id: "d", outputFiles: [{ name: "d" }] }] },
    { id: "row", status: "in_progress", details: [{ id: "b", status: "in_progress" }, { id: "c", outputFiles: [{ name: "c" }] }] },
  ]);
  expect([...first]).toMatchObject([{ id: "row", details: [{ id: "a", outputFiles: [{ name: "a" }] }, { id: "b", status: "in_progress" }] }]);
});
