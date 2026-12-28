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

async function replay(initial: WorldThread[], commands: Command[]) {
  resetComposerMentionSourcesCache();
  const sim = simulate(initial);
  const commits: Array<{ query: string; options: HashReferenceOption[] }> = [];
  const view = renderHook(({ query, loaded }) => {
    const hash = useHashPicker(sim.api, query, loaded);
    const jump = useThreadJumpSearch({ query, threads: loaded, desktopApi: sim.api });
    commits.push({ query, options: hash.options });
    return { hash, jump };
  }, { initialProps: { query: "audit", loaded: sim.loaded() } });
  const type = async (query: string) => {
    view.rerender({ query, loaded: sim.loaded() });
    await act(async () => { view.result.current.hash.ensureLoaded(query); });
  };
  let query = "audit";
  try {
    await type(query);
    for (const command of commands) {
      if (command.kind === "type") await type(query = command.query);
      else if (command.kind === "wait") await act(async () => { await vi.advanceTimersByTimeAsync(command.ms); });
      else if (command.kind === "update") {
        // Only a row the window holds is live. The two surfaces read their pages
        // at different moments, so an unheld thread's change may reach one only.
        const index = command.thread % initial.length;
        if (!initial[index]!.loaded) continue;
        sim.bump(index);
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
    // A row the window holds live never shows an older age than the sidebar beside it.
    const live = new Map(sim.loaded().map((thread) => [keyOf(thread), thread.updatedAt!]));
    for (const { thread } of rows) {
      const updatedAt = live.get(keyOf(thread));
      if (updatedAt !== undefined) expect({ id: thread.id, updatedAt: thread.updatedAt }).toEqual({ id: thread.id, updatedAt });
    }
    // The same rows as ⌘K, section by section. A bare `#` lists this owner's
    // recent threads only, where an empty ⌘K also lists mounted peers'.
    if (!query) return;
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
  ["shows the live age of a thread that moved after its page was read",
    [thread({ loaded: true }), thread({ updatedAt: NOW - 5 })], [...settle, { kind: "update", thread: 0 }]],
  ["shows the live age of a peer's thread that only its owner could match",
    [thread({ peer: "mini", title: "Notes", secret: true, loaded: true })],
    [{ kind: "type", query: SECRET }, ...settle, { kind: "update", thread: 0 }]],
  ["never lists a cancelled search's progress as an earlier query's answer",
    [thread({ peer: "mini" }), thread({ peer: "mini", title: "Fix" })],
    [...settle, { kind: "type", query: "fix" }, ...partial, { kind: "type", query: "audit" }]],
  ["drops peers' rows in the same commit that clears a query still being answered",
    [thread({ peer: "mini" })], [...partial, { kind: "type", query: "" }]],
  ["keeps a peer's thread that the cap cut from this machine's section",
    [...Array.from({ length: 8 }, (_, index) => thread({ loaded: true, updatedAt: NOW - 1 - index })),
      thread({ peer: "mini", loaded: true, updatedAt: NOW - 100 })], settle],
])("%s", (_name, world, commands) => replay(world, commands));

it("lists what ⌘K lists, in ⌘K's order, under any reply order", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(threadArb, { minLength: 1, maxLength: 16, size: "max" }),
    fc.array(commandArb, { maxLength: 14, size: "max" }),
    replay,
    // Raise locally to search; 1,500 runs take about two seconds.
  ), { numRuns: 5 });
});
