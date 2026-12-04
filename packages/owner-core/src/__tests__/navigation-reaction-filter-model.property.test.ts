import fc from "fast-check";
import { expect, it } from "vitest";
import type {
  NavigationQuery,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationReactionFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  createNavigationQuerySnapshot,
  projectNavigationQuery,
  replaceNavigationQueryRows,
} from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

// The promise: every settled owner read of an emoji-filtered lens, and the
// Attention card's emoji counts, equal a fresh projection of the same
// threads, whatever edits came before. The incremental machinery under test
// is the snapshot index the live owner updates in place
// (`replaceNavigationQueryRows`), the store's retained generations, the
// retained Attention page, the Updated/Created `previousOrder` reuse, and the
// per-index facet cache. Pages are two rows long, as the sidebar's are short,
// so the store retains generations and pages through cursors.
//
// The oracle is written from the rule, not from the filter code: the
// unfiltered lens (a fresh projection over a plain copy of the threads, with
// none of those caches) filtered by the chips' rule by hand, and the card's
// counts tallied by hand over the unfiltered Attention lens (and the Updated
// and Created cards' shared counts over each unfiltered lens). A child row must
// be filed under a parent the lens also lists, or it never renders.

const EMOJI = ["👀", "🔥", "🧊"] as const;
// Enough threads that a filtered lens spans several two-row pages.
const THREADS = 10;
// A few fixed selections, so the same filtered query recurs across edits:
// a retained generation is reused only for the same query, which is where
// stale membership would show.
const filter: fc.Arbitrary<NavigationReactionFilter> = fc.constantFrom<NavigationReactionFilter>(
  { include: ["👀"] }, { exclude: ["👀"] }, { include: ["👀", "🔥"], exclude: ["🧊"] }, {},
);
const thread = fc.integer({ min: 0, max: THREADS - 1 });

type Command =
  | { kind: "react"; at: number; emoji: string; present: boolean }
  | { kind: "turn"; at: number; active: boolean }
  | { kind: "unread"; at: number; unread: boolean }
  | { kind: "pin"; at: number; pinned: boolean }
  | { kind: "settle"; at: number; settled: boolean }
  | { kind: "bump"; at: number }
  | { kind: "parent"; at: number; parent?: number }
  | { kind: "read"; lens: "attention" | "inbox" | "recents"; roots?: "pinned" | "unpinned"; filter: NavigationReactionFilter;
      scope?: "active" | "review" }
  | { kind: "readIndex" };

// Reactions and reads are weighted up: a stale reuse shows only when the
// same filtered query is read again with nothing but reaction edits between.
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("react" as const), at: thread, emoji: fc.constantFrom(...EMOJI), present: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("turn" as const), at: thread, active: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("unread" as const), at: thread, unread: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("pin" as const), at: thread, pinned: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("settle" as const), at: thread, settled: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("bump" as const), at: thread }) },
  // A sub-thread's parent is always a lower-numbered thread, so links never cycle.
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("parent" as const), at: fc.integer({ min: 1, max: THREADS - 1 }),
    parent: fc.option(fc.integer({ min: 0, max: THREADS - 2 }), { nil: undefined }) }, { requiredKeys: ["kind", "at"] }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("read" as const), lens: fc.constantFrom("attention" as const, "inbox" as const, "recents" as const),
    roots: fc.constantFrom(undefined, "pinned" as const, "unpinned" as const), filter,
    scope: fc.constantFrom(undefined, "active" as const, "review" as const) }, { requiredKeys: ["kind", "lens", "filter"] }) },
  { weight: 1, arbitrary: fc.constant({ kind: "readIndex" as const }) },
);

function initialThread(index: number): NavigationThreadSummary {
  return {
    id: `thread-${index}`, source: "codex", title: `Thread ${index}`, titleSource: "explicit",
    linkedDirectories: [], updatedAt: 100 + index, createdAt: 50 + index, threadStatus: "idle",
    inbox: { inInbox: index % 2 === 0, lastSeenAt: 0 },
    ...(index % 3 === 0 ? { reactions: ["👀"] } : index % 3 === 1 ? { reactions: ["🔥"] } : {}),
  };
}

const ids = (page: { entries: { row: { id: string } }[] }) => page.entries.map(({ row }) => row.id);

/** The chips' rule, from the raw reaction list. */
function admits(carried: readonly string[], selection: NavigationReactionFilter): boolean {
  const exclude = selection.exclude ?? [];
  const include = (selection.include ?? []).filter((emoji) => !exclude.includes(emoji));
  return !carried.some((emoji) => exclude.includes(emoji))
    && (include.length === 0 || include.some((emoji) => carried.includes(emoji)));
}

async function replay(commands: Command[]): Promise<void> {
  let observedAt = 1;
  let index = createNavigationQuerySnapshot({ threads: Array.from({ length: THREADS }, (_, i) => initialThread(i)),
    directories: [], observedAt });
  let clock = 1_000;
  const store = new NavigationQueryStore();
  const request = (query: NavigationQuery): NavigationQueryRequest =>
    ({ protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 100, query });
  const carried = (id: string) => index.threads.find((row) => row.id === id)?.reactions ?? [];
  /** Every page of a live read, two rows at a time, following the cursor. */
  const readAll = async (query: NavigationQuery) => {
    const entries: NavigationQueryPage["entries"] = [];
    let page = await store.readPage({ incremental: true, scopeKey: "viewer", loadIndex: async () => index,
      request: { ...request(query), pageSize: 2 } });
    entries.push(...page.entries);
    for (let pages = 1; !page.complete && page.nextCursor && pages < 20; pages++) {
      page = await store.readPage({ incremental: true, scopeKey: "viewer", loadIndex: async () => index,
        request: { ...request(query), pageSize: 2, cursor: page.nextCursor } });
      entries.push(...page.entries);
    }
    return { entries, page };
  };
  const fresh = (query: NavigationQuery) => projectNavigationQuery({
    index: { threads: index.threads.slice(), directories: [], observedAt: index.observedAt }, request: request(query) });
  const edit = (at: number, change: (row: NavigationThreadSummary) => NavigationThreadSummary) => {
    const next = change(index.threads[at]!);
    observedAt += 1;
    index = replaceNavigationQueryRows(index, new Map([[at, next]]), new Set(), observedAt, new Map());
  };
  for (const [step, cmd] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    switch (cmd.kind) {
      case "react":
        edit(cmd.at, (row) => {
          const without = (row.reactions ?? []).filter((emoji) => emoji !== cmd.emoji);
          const reactions = cmd.present ? [...without, cmd.emoji] : without;
          return { ...row, reactions };
        });
        break;
      case "turn":
        edit(cmd.at, (row) => ({ ...row, threadStatus: cmd.active ? "active" : "idle" }));
        break;
      case "unread":
        edit(cmd.at, (row) => ({ ...row, inbox: { inInbox: cmd.unread, lastSeenAt: 0 } }));
        break;
      case "pin":
        edit(cmd.at, (row) => {
          const { pinnedRank: _drop, ...rest } = row;
          return cmd.pinned ? { ...rest, pinnedRank: `r${cmd.at}` } : rest;
        });
        break;
      case "settle":
        edit(cmd.at, (row) => {
          const { settledAt: _drop, ...rest } = row;
          return cmd.settled ? { ...rest, settledAt: 10 } : rest;
        });
        break;
      case "parent":
        if (cmd.parent !== undefined && cmd.parent >= cmd.at) break;
        edit(cmd.at, (row) => {
          const { parentThreadId: _id, parentThreadBackend: _backend, ...rest } = row;
          return cmd.parent === undefined ? rest
            : { ...rest, parentThreadId: `thread-${cmd.parent}`, parentThreadBackend: "codex" as const };
        });
        break;
      case "bump":
        clock += 1;
        edit(cmd.at, (row) => ({ ...row, updatedAt: clock }));
        break;
      case "read": {
        const query: NavigationQuery = { kind: "lens", lens: cmd.lens, reactions: cmd.filter,
          ...(cmd.lens !== "attention" && cmd.roots ? { roots: cmd.roots } : {}),
          ...(cmd.lens === "attention" && cmd.scope ? { attention: cmd.scope } : {}) };
        const { reactions: _filter, ...unfiltered } = query;
        const expected = ids(fresh(unfiltered)).filter((id) => admits(carried(id), cmd.filter));
        const live = await readAll(query);
        // Attention's retained page orders rows by its own inputs when no
        // view ranks them; there, membership is the promise.
        const order = (list: string[]) => cmd.lens === "attention" ? [...list].sort() : list;
        expect({ label, ids: order(ids(live)) }).toEqual({ label, ids: order(expected) });
        // A child filed under a parent the lens leaves out never renders.
        const listed = new Set(expected);
        const orphans = live.entries.filter(({ placement }) => placement.kind === "child"
          && !listed.has((placement as { parent: { threadId: string } }).parent.threadId)).map(({ row }) => row.id);
        expect({ label, orphans }).toEqual({ label, orphans: [] });
        break;
      }
      case "readIndex": {
        const live = await store.readPage({ incremental: true, scopeKey: "viewer",
          loadIndex: async () => index, request: request({ kind: "directory-index" }) });
        const tally = (query: NavigationQuery) => {
          const counts = new Map<string, number>();
          for (const id of ids(fresh(query))) {
            for (const emoji of carried(id)) counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
          }
          return counts;
        };
        const asMap = (facets: NavigationQueryPage["attentionReactionFacets"]) =>
          new Map(facets?.map((facet) => [facet.emoji, facet.count]));
        expect({ label, facets: asMap(live.attentionReactionFacets) })
          .toEqual({ label, facets: tally({ kind: "lens", lens: "attention" }) });
        // Updated and Created share one set of counts: both list every
        // thread, so each lens counted by hand must give the same answer.
        expect({ label, facets: asMap(live.lensReactionFacets) })
          .toEqual({ label, facets: tally({ kind: "lens", lens: "inbox" }) });
        expect({ label, facets: asMap(live.lensReactionFacets) })
          .toEqual({ label, facets: tally({ kind: "lens", lens: "recents" }) });
        break;
      }
    }
  }
}

it("agrees with a fresh projection across reaction, turn, read, pin and settle edits", async () => {
  await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 30, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// Shrunk counterexamples from runs against broken variants, kept as named
// replays of the same model.

// With `previousOrder` reused for a filtered Created list, the thread that
// just gained the excluded emoji stayed listed.
it("drops a thread from a filtered list once it gains the excluded emoji", () => replay([
  { kind: "read", lens: "recents", filter: { exclude: ["👀"] } },
  { kind: "react", at: 1, emoji: "👀", present: true },
  { kind: "read", lens: "recents", filter: { exclude: ["👀"] } },
]));

// With placement ignoring the emoji filter, a matching child stayed filed
// under the parent the filter left out, so it never rendered.
it("files no listed child under a parent the filter left out", () => replay([
  { kind: "parent", at: 3, parent: 1 },
  { kind: "read", lens: "recents", filter: { include: ["👀"] } },
]));

// With Updated's counts taken over every thread, Settled included, a thread
// settled away still counted on the Updated and Created cards.
it("leaves a settled thread out of the Updated and Created emoji counts", () => replay([
  { kind: "settle", at: 6, settled: true },
  { kind: "readIndex" },
]));
