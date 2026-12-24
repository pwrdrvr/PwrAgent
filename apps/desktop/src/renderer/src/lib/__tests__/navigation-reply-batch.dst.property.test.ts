import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryPage, NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import { NavigationWindowQueries } from "../navigation-window-queries";

// The real controller over an owner whose replies this model delays, fails or
// never sends. The owner's revision is the oracle for every shown page.
const WINDOW_MS = 100;
const COLLECTIONS = 5;
const PAGE_ROWS = 10;
const TOTAL_ROWS = 25;

type Reply = { delay: number; fails: boolean };
type Command =
  | { kind: "refresh"; replies: Reply[] }
  | { kind: "change"; collection: number }
  | { kind: "reveal"; collection: number }
  | { kind: "loadMore"; collection: number }
  | { kind: "resize"; count: number }
  | { kind: "hide" }
  | { kind: "wait"; ms: number };
type Scenario = { commands: Command[] };

const HUNG = 100_000;
const collection = fc.nat(COLLECTIONS - 1);
const reply = fc.record({ delay: fc.constantFrom(0, 1, 5, 40, 99, 100, 101, 250, HUNG), fails: fc.nat(6).map((value) => value === 0) });
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("refresh" as const), replies: fc.array(reply, { minLength: COLLECTIONS, maxLength: COLLECTIONS }) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("change" as const), collection }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reveal" as const), collection }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("loadMore" as const), collection }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("resize" as const), count: fc.integer({ min: 1, max: COLLECTIONS }) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "hide" as const }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(0, 1, 30, 60, 100, 300) }) },
);
const scenario = fc.record({ commands: fc.array(command, { minLength: 1, maxLength: 24, size: "max" }) });

const id = (index: number) => `children-${index}`;
const ref = (threadId: string) => ({ backend: "codex" as const, threadId });
const request = (index: number): NavigationQueryRequest => ({
  protocol: 2, consumer: "main-sidebar", pageSize: PAGE_ROWS, query: { kind: "children", parent: ref(id(index)) },
});
const demand = (count: number) => new Map(Array.from({ length: count }, (_, index) => [id(index), request(index)] as const));

function createModel(options: { replies?: Reply[] } = {}) {
  const revisions = Array.from({ length: COLLECTIONS }, () => 0);
  let replies = options.replies ?? [];
  let reads = 0;
  // When each reply reached the window, by collection and revision.
  const arrived: Array<{ collection: number; revision: number; at: number; read: number }> = [];
  const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    const index = Number((sent.query as { parent: { threadId: string } }).parent.threadId.slice(9));
    const revision = revisions[index]!;
    const order = ++reads;
    const { delay, fails } = replies[index] ?? { delay: 0, fails: false };
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (fails) throw new Error("owner unavailable");
    // A cursor continues only the revision that issued it.
    const [cursorRevision, start] = sent.cursor ? sent.cursor.split(":").map(Number) as [number, number] : [revision, 0];
    if (cursorRevision !== revision) throw new Error("[navigation_cursor_expired] Navigation cursor expired");
    arrived.push({ collection: index, revision, at: Date.now(), read: order });
    const end = Math.min(TOTAL_ROWS, start + (sent.pageSize ?? PAGE_ROWS));
    const rows = Array.from({ length: end - start }, (_, offset) => {
      const threadId = start + offset ? `child-${index}-${start + offset}` : `child-${index}`;
      return { id: threadId, source: "codex" as const, ref: ref(threadId), title: String(revision),
        titleSource: "explicit" as const, rowRevision: String(revision), linkedDirectories: [], inbox: { inInbox: false },
        ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" as const };
    });
    return { protocol: 2, queryKey: id(index), generation: String(revision), ownerEpoch: "owner", countsRevision: String(revision),
      counts: { total: TOTAL_ROWS, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
      rangeStart: start, complete: end === TOTAL_ROWS, nextCursor: end < TOTAL_ROWS ? `${revision}:${end}` : undefined,
      entries: rows.map((row, offset) => ({ row, placement: { kind: "root" as const }, orderKey: String(start + offset).padStart(2, "0") })) };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const shown = (index: number) => queries.getSnapshot().resources.get(id(index));
  const revisionShown = (index: number) => {
    const page = shown(index)?.state.page;
    return page && Number(page.countsRevision);
  };
  const change = (index: number) => {
    revisions[index]! += 1;
    queries.invalidate(undefined, undefined, { backend: "codex",
      notification: { method: "thread/name/updated", params: { threadId: `child-${index}`, name: "n" } } } as unknown as AgentEvent);
  };
  const rowsShown = (index: number) => shown(index)?.state.page?.entries.length;
  const cursorsSent = () => read.mock.calls.flatMap(([sent]) => sent.cursor ?? []);
  return { queries, read, arrived, revisions, shown, revisionShown, rowsShown, cursorsSent, change,
    setReplies: (next: Reply[]) => { replies = next; } };
}

async function replay({ commands }: Scenario) {
  vi.useFakeTimers();
  const model = createModel();
  const { queries, revisions, shown, revisionShown } = model;
  let count = COLLECTIONS;
  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  // A collection never goes back to an older owner revision while mounted.
  const latest = new Map<number, number>();
  const pages = new Map<number, NavigationQueryPage>();
  // The controller publishes from its own promises. Collect here, assert there.
  const violations: string[] = [];
  const unsubscribe = queries.subscribe(() => {
    for (let index = 0; index < COLLECTIONS; index++) {
      const revision = revisionShown(index);
      if (revision === undefined) { latest.delete(index); pages.delete(index); continue; }
      if (revision < (latest.get(index) ?? 0)) violations.push(`${id(index)} regressed to ${revision}`);
      latest.set(index, revision);
      // The window patches its rows as each event arrives. A page that lands
      // later must include every event so far, or it undoes those patches.
      const page = shown(index)!.state.page!;
      if (pages.has(index) && pages.get(index) !== page && !shown(index)!.restoredFromCache) {
        if (revision !== revisions[index]) violations.push(`${id(index)} landed at ${revision}, behind the event for ${revisions[index]}`);
      }
      pages.set(index, page);
    }
  });
  try {
    queries.setDemand(demand(count));
    await advance(0);
    for (const next of commands) {
      if (next.kind === "refresh") {
        model.setReplies(next.replies);
        void queries.refresh();
      } else if (next.kind === "change") {
        model.change(next.collection);
        void queries.refresh(undefined, undefined, true);
      } else if (next.kind === "reveal") {
        void queries.rebaseline(id(next.collection), { kind: "thread", ref: ref(`child-${next.collection}`) });
      } else if (next.kind === "loadMore") {
        void queries.loadMore(id(next.collection));
      } else if (next.kind === "resize") {
        count = next.count;
        queries.setDemand(demand(count));
      } else if (next.kind === "hide") {
        queries.setVisible(false);
        queries.setVisible(true);
      } else await advance(next.ms);
    }
    // The owner recovers: every hung reply lands and nothing fails.
    model.setReplies([]);
    await advance(HUNG + 1_000);
    const settled = queries.refresh();
    await advance(1_000);
    await settled;
    for (let index = 0; index < count; index++) {
      expect({ index, shown: revisionShown(index), loading: shown(index)?.loading, error: shown(index)?.state.error })
        .toEqual({ index, shown: revisions[index], loading: false, error: undefined });
    }
    expect(violations).toEqual([]);
    // An abandoned batch would leave its window timer armed.
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    unsubscribe();
    queries.dispose();
    vi.useRealTimers();
  }
}

it("converges on the owner and never shows an older revision, whatever order replies, failures and events take", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});

async function withSlowSibling(run: (model: ReturnType<typeof createModel>) => Promise<void>) {
  vi.useFakeTimers();
  const model = createModel();
  try {
    model.queries.setDemand(demand(COLLECTIONS));
    await vi.advanceTimersByTimeAsync(0);
    // The last collection's owner never answers, so it always holds the batch.
    model.setReplies(Array.from({ length: COLLECTIONS }, (_, index) => ({ delay: index === COLLECTIONS - 1 ? HUNG : 1, fails: false })));
    await run(model);
  } finally { model.queries.dispose(); vi.useRealTimers(); }
}

it("shows a steadily changing collection within one window while another owner hangs", () => withSlowSibling(async (model) => {
  void model.queries.refresh();
  let worst = 0;
  for (let step = 0; step < 40; step++) {
    model.change(0);
    void model.queries.refresh(undefined, undefined, true);
    await vi.advanceTimersByTimeAsync(60);
    worst = Math.max(worst, model.revisions[0]! - model.revisionShown(0)!);
  }
  // Changes land every 60 ms and a window is 100 ms, so two can be waiting.
  expect(worst).toBeLessThanOrEqual(2);
}));

it.each(["reveal", "loadMore"] as const)("does not make a %s wait for another owner's reply", (action) => withSlowSibling(async ({ queries, rowsShown, cursorsSent }) => {
  void queries.refresh();
  await vi.advanceTimersByTimeAsync(2);
  const startedAt = Date.now();
  let finishedAt: number | undefined;
  const missing = { kind: "thread" as const, ref: ref("off-page") };
  void (action === "reveal" ? queries.rebaseline(id(0), missing) : queries.loadMore(id(0))).then(() => { finishedAt = Date.now(); });
  await vi.advanceTimersByTimeAsync(WINDOW_MS * 3);
  expect(finishedAt! - startedAt).toBeLessThanOrEqual(10);
  if (action === "loadMore") {
    expect(cursorsSent()).toEqual([`0:${PAGE_ROWS}`]);
    expect(rowsShown(0)).toBeGreaterThan(PAGE_ROWS);
  }
}));

it.each(["reveal", "loadMore", "restart"] as const)("does not hold the replacement of a %s that an event overtook", (action) => withSlowSibling(async (model) => {
  const { queries, read, shown, revisionShown } = model;
  // Only the hung sibling is refreshing, so the action starts on an idle collection.
  void queries.refresh(id(COLLECTIONS - 1));
  await vi.advanceTimersByTimeAsync(2);
  expect(shown(0)!.loading).toBe(false);
  const readsBefore = read.mock.calls.length;
  if (action === "reveal") void queries.rebaseline(id(0), { kind: "thread", ref: ref("off-page") });
  else void queries[action](id(0));
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls.length).toBe(readsBefore + 1);
  model.change(0);
  void queries.refresh(undefined, undefined, true);
  await vi.advanceTimersByTimeAsync(10);
  expect({ revision: revisionShown(0), loading: shown(0)!.loading, loadingMore: Boolean(shown(0)!.loadingMore) })
    .toEqual({ revision: 1, loading: false, loadingMore: false });
}));

it("holds an ordinary refresh again after an explicit action has settled", () => withSlowSibling(async (model) => {
  await Promise.all([model.queries.loadMore(id(0)), vi.advanceTimersByTimeAsync(10)]);
  model.revisions[0] = 1;
  void model.queries.refresh();
  await vi.advanceTimersByTimeAsync(20);
  expect(model.revisionShown(0)).toBe(0);
  await vi.advanceTimersByTimeAsync(WINDOW_MS);
  expect(model.revisionShown(0)).toBe(1);
}));

it.each([5, 48])("publishes a lost peer's %i failed collections together", async (count) => {
  vi.useFakeTimers();
  let lost = false;
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    if (lost) {
      await new Promise((resolve) => setTimeout(resolve, 1 + read.mock.calls.length % 7));
      throw new Error("peer disconnected");
    }
    return { protocol: 2, queryKey: JSON.stringify(sent.query), generation: "1", ownerEpoch: "owner", countsRevision: "1",
      counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" }, complete: true, entries: [] } satisfies NavigationQueryPage;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const published = vi.fn();
  try {
    queries.setDemand(new Map(Array.from({ length: count }, (_, index) => [id(index), request(index)] as const)));
    await vi.advanceTimersByTimeAsync(0);
    lost = true;
    queries.subscribe(published);
    const startedAt = Date.now();
    const refresh = queries.refresh();
    let finishedAt = 0;
    void refresh.then(() => { finishedAt = Date.now(); });
    await vi.advanceTimersByTimeAsync(1_000);
    expect([...queries.getSnapshot().resources.values()].every((resource) => resource.state.error && !resource.loading)).toBe(true);
    // Loading, the last batch, and one publish per window.
    expect(published.mock.calls.length).toBeLessThanOrEqual(2 + Math.floor((finishedAt - startedAt) / WINDOW_MS));
  } finally { queries.dispose(); vi.useRealTimers(); }
});

it("discards a held reply that an event has overtaken", () => replay({ commands: [
  { kind: "refresh", replies: [0, 1, 2, 3, 4].map((index) => ({ delay: index === 4 ? HUNG : 1, fails: false })) },
  { kind: "wait", ms: 30 },
  { kind: "change", collection: 0 },
  { kind: "wait", ms: 300 },
] }));

it.each(["first page", "loadMore"] as const)("publishes a %s together with the replies that arrived before it", (later) => withSlowSibling(async (model) => {
  const { queries, revisionShown, revisions, rowsShown, cursorsSent, shown } = model;
  // Collection 0 has a newer reply waiting. A thread it gained may have come
  // from the collection that answers next, so neither may appear alone.
  // Collection 1 stays idle, so Load more has no held refresh to release.
  revisions[0] = 7;
  void queries.refresh(id(0));
  void queries.refresh(id(COLLECTIONS - 1));
  await vi.advanceTimersByTimeAsync(2);
  expect({ shown: revisionShown(0), idle: !shown(1)!.loading }).toEqual({ shown: 0, idle: true });
  const later1 = later === "first page" ? "added" : id(1);
  let seenAlone = false;
  const before = shown(1)!.state.page;
  queries.subscribe(() => {
    const page = queries.getSnapshot().resources.get(later1)?.state.page;
    if (page && page !== before && revisionShown(0) !== 7) seenAlone = true;
  });
  if (later === "first page") queries.setDemand(new Map([...demand(COLLECTIONS), ["added", request(1)]]));
  else void queries.loadMore(id(1));
  await vi.advanceTimersByTimeAsync(2);
  expect(queries.getSnapshot().resources.get(later1)?.state.page).toBeDefined();
  expect({ seenAlone, shown: revisionShown(0) }).toEqual({ seenAlone: false, shown: 7 });
  if (later === "loadMore") {
    expect(cursorsSent()).toEqual([`0:${PAGE_ROWS}`]);
    expect(rowsShown(1)).toBeGreaterThan(PAGE_ROWS);
  }
}));

it("publishes a burst of events by its duration, not by the collections each event overtakes", async () => {
  // Every event overtakes the reads still in flight for the one before it.
  const publishes = async (count: number) => {
    vi.useFakeTimers();
    let slow = false;
    const read = vi.fn(async (sent: NavigationQueryRequest) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 2 + read.mock.calls.length * 7 % 11));
      return { protocol: 2, queryKey: JSON.stringify(sent.query), generation: String(read.mock.calls.length), ownerEpoch: "owner",
        countsRevision: "1", counts: { total: 0, active: 0, unread: 0, review: 0 }, coverage: { state: "complete" },
        complete: true, entries: [] } satisfies NavigationQueryPage;
    });
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    try {
      queries.setDemand(new Map(Array.from({ length: count }, (_, index) => [id(index), request(index)] as const)));
      await vi.advanceTimersByTimeAsync(0);
      slow = true;
      const published = vi.fn();
      queries.subscribe(published);
      for (let event = 0; event < 5; event++) {
        queries.invalidate(undefined, undefined, { backend: "codex",
          notification: { method: "navigation/liveIndex/reconciled", params: {} } } as unknown as AgentEvent);
        void queries.refresh(undefined, undefined, true);
        await vi.advanceTimersByTimeAsync(20);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect([...queries.getSnapshot().resources.values()].every((resource) => !resource.loading)).toBe(true);
      return published.mock.calls.length;
    } finally { queries.dispose(); vi.useRealTimers(); }
  };
  // Each event publishes its invalidation, its loading state and a batch. The
  // rest follow the 100 ms window.
  expect(Math.max(await publishes(12), await publishes(48), await publishes(96))).toBeLessThanOrEqual(18);
});
