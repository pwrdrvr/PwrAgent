import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  NavigationAttentionScope,
  NavigationQuery,
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { NAVIGATION_DIRECTORY_STATE_KINDS } from "@pwragent/shared/navigation-thread-filter";
import { projectNavigationQuery } from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

// The rule: a Directories filter lists, in each project, exactly the threads
// outside Settled that match it, each as its own row, and lists a project only
// while it has one. The card's number for a state is the total of those rows.
// The oracle below reads the raw fields, not the projection's helpers.

const NOW = 1_000;
const EMOJI = ["🚀", "👀", "🦸"] as const;

type Spec = {
  directory: number;
  parent: number;
  pinned: boolean;
  settled: boolean;
  snoozed: boolean;
  turn: boolean;
  unread: boolean;
  question: boolean;
  failed: boolean;
  held: boolean;
  delivery: boolean;
  waiting: boolean;
  reactions: number[];
};

const spec = fc.record({
  directory: fc.integer({ min: 0, max: 2 }),
  parent: fc.integer({ min: -1, max: 20 }),
  pinned: fc.boolean(),
  settled: fc.boolean(),
  snoozed: fc.boolean(),
  turn: fc.boolean(),
  unread: fc.boolean(),
  question: fc.boolean(),
  failed: fc.boolean(),
  held: fc.boolean(),
  delivery: fc.boolean(),
  waiting: fc.boolean(),
  reactions: fc.uniqueArray(fc.integer({ min: 0, max: EMOJI.length - 1 }), { maxLength: 2 }),
});

const directoryKey = (index: number) => `directory:/repo-${index}`;

function thread(node: Spec, index: number, nodes: readonly Spec[]): NavigationThreadSummary {
  const parent = node.parent >= 0 && node.parent < index && nodes[node.parent]!.directory === node.directory
    ? node.parent : undefined;
  return {
    id: `t${index}`, source: "codex", title: `Thread ${index}`, titleSource: "derived",
    createdAt: index + 1, updatedAt: index + 1,
    linkedDirectories: [{ id: `repo-${node.directory}`, kind: "local", label: `repo-${node.directory}`, path: `/repo-${node.directory}` }],
    threadStatus: node.turn ? "active" : "idle",
    inbox: { inInbox: node.unread, lastSeenAt: 10 },
    ...(parent !== undefined ? { parentThreadId: `t${parent}` } : {}),
    ...(node.pinned ? { pinnedRank: String(1_000 + index) } : {}),
    ...(node.settled && !node.pinned ? { settledAt: 50 } : {}),
    ...(node.snoozed ? { snoozedUntil: NOW + 500, snoozedAt: 5 } : {}),
    ...(node.question ? { hasOpenQuestion: true } : {}),
    ...(node.failed ? { lastTurnFailedAt: 20 } : {}),
    ...(node.held ? { queueHeld: true as const } : {}),
    ...(node.delivery ? { dependencyReview: true as const } : {}),
    ...(node.waiting ? { dependencyWaiting: true as const } : {}),
    ...(node.reactions.length ? { reactions: node.reactions.map((at) => EMOJI[at]!) } : {}),
  };
}

/** Slow oracle from the raw fields. */
function matchesState(node: Spec, kind: NavigationAttentionScope): boolean {
  if (node.settled && !node.pinned) return false;
  const running = node.turn;
  // A snoozed thread shows only through a breakthrough: a question, a held
  // message, or a failure recorded at or after it was snoozed (all are, here).
  if (node.snoozed && !(node.question || node.held || node.delivery || node.failed)) return false;
  switch (kind) {
    case "active":
      return running;
    case "review":
      return !running && (node.snoozed || node.unread || node.held || node.delivery);
    case "question":
      return node.question;
    case "failed":
      return node.failed;
    case "held":
      return node.held;
    case "delivery":
      return node.delivery;
    case "waiting":
      return node.waiting;
    default:
      return false;
  }
}

function matchesFilter(node: Spec, filter: NavigationThreadFilter): boolean {
  if (node.settled && !node.pinned) return false;
  if (filter.state && !matchesState(node, filter.state)) return false;
  const carried = new Set(node.reactions.map((at) => EMOJI[at]));
  if (filter.reactions?.exclude?.some((emoji) => carried.has(emoji as (typeof EMOJI)[number]))) return false;
  const include = filter.reactions?.include ?? [];
  return include.length === 0 || include.some((emoji) => carried.has(emoji as (typeof EMOJI)[number]));
}

function snapshot(nodes: readonly Spec[]): NavigationSnapshot {
  const threads = nodes.map((node, index) => thread(node, index, nodes));
  return {
    backend: "all", fetchedAt: 1, unchanged: false, threads, inboxThreadKeys: [],
    directories: [0, 1, 2].map((at) => ({
      key: directoryKey(at), kind: "directory" as const, label: `repo-${at}`, path: `/repo-${at}`,
      threadKeys: threads.filter((_, index) => nodes[index]!.directory === at).map((row) => `codex:${row.id}`),
      needsAttentionCount: 0,
    })),
    launchpadDefaults: { backend: "codex", executionMode: "default" },
  };
}

function read(index: NavigationSnapshot, query: NavigationQuery) {
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 100, query };
  return projectNavigationQuery({ index: { ...index, evaluatedAt: NOW }, request });
}

const filters: fc.Arbitrary<NavigationThreadFilter> = fc.record({
  state: fc.option(fc.constantFrom(...NAVIGATION_DIRECTORY_STATE_KINDS), { nil: undefined }),
  include: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 2 }),
  exclude: fc.uniqueArray(fc.constantFrom(...EMOJI), { maxLength: 1 }),
}).filter((value) => value.state !== undefined || value.include.length > 0 || value.exclude.length > 0)
  .map(({ state, include, exclude }) => ({
    ...(state ? { state } : {}),
    ...(include.length || exclude.length ? { reactions: {
      ...(include.length ? { include } : {}),
      ...(exclude.length ? { exclude: exclude.filter((emoji) => !include.includes(emoji)) } : {}),
    } } : {}),
  }));

function check(nodes: Spec[], filter: NavigationThreadFilter): void {
  const index = snapshot(nodes);
  const listed = read(index, { kind: "directory-index", threadFilter: filter }).directories;
  for (const at of [0, 1, 2]) {
    const expected = nodes.flatMap((node, id) => node.directory === at && matchesFilter(node, filter) ? [`t${id}`] : []);
    const row = listed.find((directory) => directory.key === directoryKey(at));
    // A project is listed exactly while it has a match, with that many.
    expect(row?.threadFilterMatchCount, directoryKey(at)).toBe(expected.length ? expected.length : undefined);
    const pinned = read(index, { kind: "directory", directoryKey: directoryKey(at), roots: "pinned", threadFilter: filter }).entries;
    const unpinned = read(index, { kind: "directory", directoryKey: directoryKey(at), roots: "unpinned", threadFilter: filter }).entries;
    const drawn = [...pinned, ...unpinned];
    expect(drawn.map((entry) => entry.row.id).sort(), directoryKey(at)).toEqual([...expected].sort());
    // Each match is its own row with no tray, on its own pin's side.
    for (const entry of drawn) {
      expect(entry.placement.kind).toBe("root");
      expect(entry.row.ordinaryChildCount).toBe(0);
    }
    for (const entry of pinned) expect(entry.row.pinnedRank).toBeDefined();
    for (const entry of unpinned) expect(entry.row.pinnedRank).toBeUndefined();
  }
}

describe("Directories thread filter", () => {
  it("lists exactly each project's matching threads, and only projects with one", () => {
    fc.assert(fc.property(fc.array(spec, { maxLength: 24 }), filters, check), { numRuns: 100 });
  });

  it("counts each card state as the rows its filter lists", () => {
    fc.assert(fc.property(fc.array(spec, { maxLength: 24 }), (nodes) => {
      const index = snapshot(nodes);
      const states = read(index, { kind: "directory-index" }).counts.threadStates ?? {};
      for (const kind of NAVIGATION_DIRECTORY_STATE_KINDS) {
        const expected = nodes.filter((node) => matchesState(node, kind)).length;
        expect(states[kind] ?? 0, kind).toBe(expected);
        const rows = read(index, { kind: "directory-index", threadFilter: { state: kind } }).directories
          .reduce((total, directory) => total + (directory.threadFilterMatchCount ?? 0), 0);
        expect(rows, kind).toBe(expected);
      }
    }), { numRuns: 100 });
  });

  it("finds a read, quiet Held thread that Attention alone would have hidden before", () => {
    const quiet: Spec = { directory: 1, parent: -1, pinned: false, settled: false, snoozed: false, turn: false,
      unread: false, question: false, failed: false, held: true, delivery: false, waiting: true, reactions: [] };
    check([quiet, { ...quiet, held: false, waiting: false }], { state: "held" });
    check([quiet], { state: "waiting" });
  });

  it("rejects a malformed filter from a peer", async () => {
    const store = new NavigationQueryStore();
    const readPage = (query: NavigationQuery) => store.readPage({ scopeKey: "viewer", loadIndex: async () => snapshot([]),
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query } });
    await expect(readPage({ kind: "directory-index", threadFilter: { state: "active-remote" } }))
      .rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ kind: "directory", directoryKey: directoryKey(0), threadFilter: { reactions: { include: [3 as unknown as string] } } }))
      .rejects.toMatchObject({ code: "navigation_invalid_request" });
    await expect(readPage({ kind: "directory-index", threadFilter: { state: "held" } })).resolves.toBeDefined();
  });
});
