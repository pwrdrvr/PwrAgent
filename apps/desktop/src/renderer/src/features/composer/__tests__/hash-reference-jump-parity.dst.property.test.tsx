import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import type {
  FederationJumpSearchProgress,
  FederationJumpSearchRequest,
  FederationJumpSearchResponse,
  NavigationQueryRequest,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { createThreadJumpMatcher, threadJumpIdentityKey } from "@pwragent/shared/thread-jump-match";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { HashReferenceOption } from "../../../lib/hash-references";
import { resetHashReferencePreferencesForTests } from "../../../lib/hash-reference-preferences";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { useThreadJumpSearch } from "../../navigation/useThreadJumpSearch";
import { useComposerHashReferences } from "../useComposerAutocomplete";
import { resetComposerMentionSourcesCache, useComposerMentionSources } from "../useComposerMentionSources";
import { useComposerThreadSearch } from "../useComposerThreadSearch";

type WorldThread = { peer?: string; title: string; secret: boolean; updatedAt: number; loaded: boolean };
type Command =
  | { kind: "type"; query: string }
  | { kind: "wait"; ms: number }
  | { kind: "reply"; pick: number }
  | { kind: "progress"; pick: number }
  | { kind: "update"; thread: number };

const NOW = 1_700_000_000_000;
const SECRET = "ledger";
const QUERIES = ["audit", "audit f", "fix", SECRET, ""];

function row(world: WorldThread, index: number): NavigationThreadSummary {
  return {
    id: `t${index}`, source: "codex", title: world.title, titleSource: "explicit",
    updatedAt: world.updatedAt, createdAt: NOW - 1e9, linkedDirectories: [], inbox: { inInbox: false },
    ...(world.peer ? { federation: {
      instanceLabel: world.peer, peerStatus: "connected",
      ref: buildFederatedThreadRef({ backend: "codex", instanceId: world.peer, threadId: `t${index}` }),
    } } : {}),
  } as NavigationThreadSummary;
}
const keyOf = (thread: Parameters<typeof threadJumpIdentityKey>[0]) => threadJumpIdentityKey(thread);

/** One simulated machine: owner pages and peer searches answer from it, whenever the schedule says. */
function simulate(initial: WorldThread[]) {
  const world = initial.map((thread) => ({ ...thread }));
  let clock = NOW;
  let pending: Array<{ reply: () => void; progress?: () => void }> = [];
  // A secret is private instruction text: the owner matches on it, and its rows never carry it.
  const answers = (thread: WorldThread, index: number, query: string) => !query ? !thread.peer :
    createThreadJumpMatcher(query)(row(thread, index)) || (thread.secret && SECRET.includes(query));
  const search = (query: string, where: (thread: WorldThread) => boolean, limit: number) =>
    world.map((thread, index) => ({ thread, index }))
      .filter(({ thread, index }) => where(thread) && answers(thread, index, query))
      .map(({ thread, index }) => row(thread, index))
      .sort((a, b) => b.updatedAt! - a.updatedAt! || keyOf(a).localeCompare(keyOf(b)))
      .slice(0, limit);
  const api = {
    getNavigationQueryPage: (request: NavigationQueryRequest) => new Promise((resolve) => {
      const query = request.query;
      const rows = query.kind === "search" ? search(query.text, (thread) => !thread.peer, request.pageSize!)
        : world.map(row).filter((_, index) => !world[index]!.peer)
          .sort((a, b) => b.updatedAt! - a.updatedAt!).slice(0, request.pageSize!);
      pending.push({ reply: () => {
        const page = navigationQueryFixture({ ...request, query: { kind: "lens", lens: "inbox" } },
          { threads: rows }, { ownerLensOrder: true });
        resolve({ ...page, directories: [] });
      } });
    }),
    releaseNavigationQuery: async () => undefined,
    jumpSearchRemoteThreads: (
      request: FederationJumpSearchRequest, onProgress?: (progress: FederationJumpSearchProgress) => void,
    ) => new Promise<FederationJumpSearchResponse>((resolve) => {
      const results = search(request.query, (thread) => Boolean(thread.peer), request.limit ?? 8);
      pending.push({
        reply: () => resolve({ results } as FederationJumpSearchResponse),
        progress: () => onProgress?.({ results: results.slice(0, 1), completedPeerCount: 1, totalPeerCount: 2, complete: false } as FederationJumpSearchProgress),
      });
    }),
  } as unknown as DesktopApi;
  return {
    api, world, answers,
    loaded: () => world.flatMap((thread, index) => thread.loaded ? [row(thread, index)] : []),
    bump: (index: number) => { world[index]!.updatedAt = ++clock; },
    pendingCount: () => pending.length,
    reply: (pick: number) => { pending.splice(pick % pending.length, 1)[0]?.reply(); },
    progress: (pick: number) => { pending[pick % pending.length]?.progress?.(); },
  };
}

function useHashPicker(api: DesktopApi, query: string, loaded: readonly NavigationThreadSummary[]) {
  const navigation = useComposerMentionSources({ desktopApi: api });
  const peers = useComposerThreadSearch({
    query, viewerSearch: navigation.viewerSearch, search: api.jumpSearchRemoteThreads,
  });
  const { ensureLoaded } = navigation;
  return { navigation, peers, ensureLoaded, options: useComposerHashReferences({
    loadedThreads: loaded, localThreads: navigation.threads, localSettledQuery: navigation.settledQuery,
    query, remoteThreads: peers.results, remoteSettledQuery: peers.settledQuery,
  }).options };
}

const threadRows = (options: readonly HashReferenceOption[]) =>
  options.flatMap((option) => option.kind === "thread" ? [option] : []);

async function replay(
  initial: WorldThread[],
  commands: Command[],
  onCommit?: (hash: readonly HashReferenceOption[], jump: readonly NavigationThreadSummary[]) => void,
) {
  resetComposerMentionSourcesCache();
  const sim = simulate(initial);
  const commits: Array<{ query: string; options: HashReferenceOption[] }> = [];
  const view = renderHook(({ query, loaded }) => {
    const hash = useHashPicker(sim.api, query, loaded);
    const jump = useThreadJumpSearch({ query, threads: loaded, desktopApi: sim.api });
    commits.push({ query, options: hash.options });
    onCommit?.(hash.options, jump.results);
    return { hash, jump };
  }, { initialProps: { query: "audit", loaded: sim.loaded() } });
  const type = async (query: string) => {
    view.rerender({ query, loaded: sim.loaded() });
    await act(async () => { view.result.current.hash.ensureLoaded(query); });
  };
  let query = "audit";
  let moved = false;
  try {
    await type(query);
    for (const command of commands) {
      if (command.kind === "type") await type(query = command.query);
      else if (command.kind === "wait") await act(async () => { await vi.advanceTimersByTimeAsync(command.ms); });
      else if (command.kind === "update") {
        moved = true;
        sim.bump(command.thread % initial.length);
        view.rerender({ query, loaded: sim.loaded() });
      } else if (sim.pendingCount() > 0) {
        await act(async () => { sim[command.kind](command.pick); });
      }
    }
    for (let round = 0; round < 12; round += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      while (sim.pendingCount() > 0) await act(async () => { sim.reply(0); });
    }

    for (const commit of commits) {
      const rows = threadRows(commit.options);
      const keys = rows.map(({ thread }) => keyOf(thread));
      expect(new Set(keys).size, "a thread is listed once").toBe(keys.length);
      // The Enter key takes whatever a commit shows, so no commit may show another query's answer.
      const wrong = rows.filter(({ thread }) => {
        const index = Number(thread.id.slice(1));
        return !sim.answers(sim.world[index]!, index, commit.query);
      });
      expect({ query: commit.query, wrong: wrong.map(({ thread }) => thread.title) })
        .toEqual({ query: commit.query, wrong: [] });
      for (const remote of [false, true]) {
        const times = rows.filter((option) => option.remote === remote).map(({ thread }) => thread.updatedAt!);
        expect(times, "newest first").toEqual([...times].sort((a, b) => b - a));
      }
    }
    const { hash, jump } = view.result.current;
    const rows = threadRows(hash.options);
    // The same rows as ⌘K, section by section. A bare `#` lists this owner's
    // recent threads only, where an empty ⌘K also lists mounted peers'.
    // A thread that moved meanwhile may be newer on one surface: each keeps its
    // page's rows still until its next read, and they read at different moments.
    if (!query || moved) return;
    expect({
      top: rows.filter((option) => !option.remote).map(({ thread }) => keyOf(thread)),
      other: rows.filter((option) => option.remote).map(({ thread }) => keyOf(thread)),
    }).toEqual({ top: jump.results.map(keyOf), other: jump.remoteRows.map(keyOf) });
  } finally {
    view.unmount();
  }
}

const threadArb: fc.Arbitrary<WorldThread> = fc.record({
  peer: fc.constantFrom(undefined, undefined, "mini", "laptop"),
  title: fc.constantFrom("Audit", "Audit fixes", "Fix the audit", "Fix", "Notes"),
  secret: fc.constantFrom(false, false, true),
  updatedAt: fc.integer({ min: NOW - 1_000, max: NOW - 1 }),
  loaded: fc.boolean(),
});
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("type" as const), query: fc.constantFrom(...QUERIES) }),
  fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(50, 200, 400) }),
  fc.record({ kind: fc.constant("reply" as const), pick: fc.nat(7) }),
  fc.record({ kind: fc.constant("progress" as const), pick: fc.nat(7) }),
  fc.record({ kind: fc.constant("update" as const), thread: fc.nat(20) }),
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetHashReferencePreferencesForTests();
});
afterEach(() => vi.useRealTimers());

const thread = (overrides: Partial<WorldThread> = {}): WorldThread =>
  ({ title: "Audit", secret: false, updatedAt: NOW - 10, loaded: false, ...overrides });
const settle: Command[] = [{ kind: "wait", ms: 200 }, ...Array.from({ length: 6 }, () => ({ kind: "reply" as const, pick: 0 }))];
const partial: Command[] = [{ kind: "wait", ms: 200 }, ...Array.from({ length: 6 }, (_, pick) => ({ kind: "progress" as const, pick }))];

it.each<[string, WorldThread[], Command[]]>([
  ["ranks a peer's thread the window already holds with this machine's, before any search answers",
    [thread(), thread({ peer: "mini", loaded: true, updatedAt: NOW - 1 })], []],
  ["never lists a cancelled search's progress as an earlier query's answer",
    [thread({ peer: "mini" }), thread({ peer: "mini", title: "Fix" })],
    [...settle, { kind: "type", query: "fix" }, ...partial, { kind: "type", query: "audit" }]],
  ["drops peers' rows in the same commit that clears a query still being answered",
    [thread({ peer: "mini" })], [...partial, { kind: "type", query: "" }]],
  ["keeps a peer's thread that the cap cut from this machine's section",
    [...Array.from({ length: 8 }, (_, index) => thread({ loaded: true, updatedAt: NOW - 1 - index })),
      thread({ peer: "mini", loaded: true, updatedAt: NOW - 100 })], settle],
])("%s", (_name, world, commands) => replay(world, commands));

it("holds a page's rows still while its threads keep running", async () => {
  // `updatedAt` moves with every streamed item. Following it would trade rows
  // under the pointer, and under an untouched ⌘K highlight that Enter opens.
  const world = [thread({ loaded: true, updatedAt: NOW - 1 }), thread({ loaded: true, updatedAt: NOW - 2 })];
  const orders = new Set<string>();
  await replay(world, [...settle, { kind: "update", thread: 1 }, { kind: "update", thread: 0 }], (hash, jump) => {
    orders.add(JSON.stringify([threadRows(hash).map((row) => row.thread.id), jump.map((row) => row.id)]));
  });
  expect([...orders]).toEqual([JSON.stringify([["t0", "t1"], ["t0", "t1"]])]);
});

it("lists what ⌘K lists, in ⌘K's order, under any reply order", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(threadArb, { minLength: 1, maxLength: 16, size: "max" }),
    fc.array(commandArb, { maxLength: 14, size: "max" }),
    (world, commands) => replay(world, commands),
    // Raise locally to search. About 500 runs fit the default timeout.
  ), { numRuns: 5 });
});
