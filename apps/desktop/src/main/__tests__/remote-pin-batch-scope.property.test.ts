import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import {
  buildThreadIdentityKey,
  type FederationNavigationPageRequest,
  type NavigationQueryPage,
  type NavigationSnapshot,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { readFederationPinnedSnapshot } from "../federation/federation-collection-client";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { NavigationQueryStore } from "../app-server/navigation-query-store";

// The rule: a row notice that names one thread re-reads only the root batches
// holding that thread, and the mounted rows still converge on the owner's.
// Every other notice re-reads all of them. The owner's own NavigationQueryStore
// is the oracle for the rows.

const LINK_MS = 20;
const ROOTS = Array.from({ length: 103 }, (_, i) => `r${String(i).padStart(3, "0")}`);
// Roots sort into batches of 100: r000-r099, then r100-r102. r102 is nested
// under r001, so both batches hold it.
const BATCHES_OF: Record<string, readonly number[]> = {
  r000: [0], r001: [0], "child-a": [0], r100: [1], "child-b": [1], r102: [0, 1],
};
const THREADS = Object.keys(BATCHES_OF);
const SHARED_PATH = "/fixture/shared";

type Row = NavigationThreadSummary & Record<string, unknown>;

/** Virtual time, in timer order. Each step drains the promises it released. */
class Clock {
  now = Date.now();
  private sequence = 0;
  private timers = new Map<number, { at: number; run: () => void }>();
  readonly setTimeout = (run: () => void, ms: number) => {
    this.timers.set(++this.sequence, { at: this.now + ms, run });
    return this.sequence as unknown as ReturnType<typeof setTimeout>;
  };
  readonly clearTimeout = (id: ReturnType<typeof setTimeout>) => { this.timers.delete(id as unknown as number); };
  async advance(ms: number): Promise<void> {
    const until = this.now + ms;
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      const [next] = [...this.timers].filter(([, timer]) => timer.at <= until).sort(([a, x], [b, y]) => x.at - y.at || a - b);
      if (!next) break;
      this.timers.delete(next[0]);
      this.now = next[1].at;
      next[1].run();
    }
    this.now = until;
  }
}

function createLink() {
  const clock = new Clock();
  const row = (id: string, parentThreadId?: string): Row => ({
    id, title: id, source: "codex", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
    ...(parentThreadId ? { parentThreadId, parentThreadBackend: "codex" } : {}),
  } as unknown as Row);
  const rows = [...ROOTS.map((id) => row(id, id === "r102" ? "r001" : undefined)), row("child-a", "r000"), row("child-b", "r100")];
  const edit = (id: string, patch: Record<string, unknown>) => {
    const index = rows.findIndex((candidate) => candidate.id === id);
    rows[index] = { ...rows[index]!, ...patch };
  };
  // One worktree shared by a thread in each batch.
  for (const id of ["r000", "r100"]) edit(id, { projectKey: SHARED_PATH });
  const index = () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [...rows], inboxThreadKeys: [], directories: [],
    launchpadDefaults: { backend: "codex", executionMode: "default" } }) as NavigationSnapshot;
  let store = new NavigationQueryStore();
  let failures = 0;
  let subscribed = true;
  /** First pages read, by batch, and every page. */
  const heads = [0, 0];
  let pages = 0;
  const delay = () => new Promise<void>((resolve) => { clock.setTimeout(resolve, LINK_MS); });
  const getNavigationQueryPage = async (request: FederationNavigationPageRequest): Promise<NavigationQueryPage> => {
    const { roots } = request.query as { roots: { threadId: string }[] };
    pages++;
    if (!request.cursor) heads[roots[0]!.threadId === "r000" ? 0 : 1]!++;
    await delay();
    const failed = failures > 0;
    if (failed) failures--;
    // The owner answers from its rows on arrival; the reply travels back in order.
    const reply = failed ? undefined
      : JSON.parse(JSON.stringify(await store.readPage({ request, scopeKey: "viewer", loadIndex: async () => index() }))) as NavigationQueryPage;
    await delay();
    if (!reply) throw new Error("owner read failed");
    return reply;
  };
  const cache = new RemoteThreadSummaryCache({
    now: () => clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    peers: () => [{ target: { scope: "remote", instanceId: "owner" }, label: "Owner", capabilities: ["thread_navigation", "event_subscriptions"] }],
    peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => subscribed,
    fetchSnapshot: async () => { throw new Error("Full snapshot forbidden"); }, fetchArchivedThreads: async () => [],
    fetchPinnedSnapshot: (_target, keys, options, state) => readFederationPinnedSnapshot({ getNavigationQueryPage }, keys, options, state),
  });
  const pins = ROOTS.map((threadId) => ({ ref: buildFederatedThreadRef({ backend: "codex", instanceId: "owner", threadId }), addedAt: 1, instanceLabel: "Owner" }));
  const notify = (sourceMethod: string, params: Record<string, unknown> = {}) => {
    const event = { backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod, ...params } } } as unknown as AgentEvent;
    clock.setTimeout(() => cache.invalidate("owner", event), LINK_MS);
  };
  return {
    clock, cache, heads, edit, rows, row, notify,
    pages: () => pages,
    /** A viewer read of its pins, which retries after a failure. */
    view: () => cache.readPinnedThreads(pins),
    failNextRead: (armed = true) => { failures = armed ? 1 : 0; },
    setSubscribed: (value: boolean) => { subscribed = value; },
    restartOwner: () => { store = new NavigationQueryStore(); },
    reconnect: () => cache.invalidate("owner"),
    async mount() {
      cache.readPinnedThreads(pins);
      await clock.advance(5_000);
      heads.fill(0);
      pages = 0;
    },
    async expectOwnerRows() {
      const oracle = new NavigationQueryStore();
      const expected = new Map<string, NavigationThreadSummary>();
      for (let offset = 0; offset < ROOTS.length; offset += 100) {
        let cursor: string | undefined;
        do {
          const page: NavigationQueryPage = await oracle.readPage({ scopeKey: "oracle", loadIndex: async () => index(), request: {
            protocol: 2, consumer: "main-sidebar", inventory: "owner", pageSize: 100, ...(cursor ? { cursor } : {}),
            query: { kind: "group-members", roots: ROOTS.slice(offset, offset + 100).map((threadId) => ({ backend: "codex" as const, threadId })) },
          } });
          for (const { row: owned } of page.entries) expected.set(buildThreadIdentityKey(owned.source, owned.id), owned);
          cursor = page.nextCursor;
        } while (cursor);
      }
      expect(cache.cachedRemoteThreads()).toEqual(JSON.parse(JSON.stringify([...expected.values()])));
    },
  };
}
type Link = ReturnType<typeof createLink>;

let revision = 0;
const rename = (link: Link, threadId: string) => {
  link.edit(threadId, { title: `${threadId}-${++revision}` });
  link.notify("thread/name/updated", { threadId });
};
const editWorktree = (link: Link, named: boolean) => {
  for (const id of ["r000", "r100"]) link.edit(id, { gitWorkingState: { dirtyFiles: ++revision, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0 } });
  link.notify("navigation/threadGitWorkingState/updated", { worktreePath: SHARED_PATH, ...(named ? { threadId: "r000" } : {}) });
};
const editPullRequest = (link: Link) => {
  for (const id of ["r001", "r100"]) link.edit(id, { title: `${id}-pr-${++revision}` });
  link.notify("pullRequest/status/updated");
};

// Gaps cross the link delay, a whole read and the one-second refresh window.
const gap = fc.constantFrom(0, 10, 25, 50, 90, 400, 1_100);
const rowOperation = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("rename" as const), threadId: fc.constantFrom(...THREADS) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("worktree" as const), named: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("pullRequest" as const) }) },
);
const structuralOperation = fc.record({ kind: fc.constantFrom("child" as const, "move" as const, "fail" as const, "restart" as const, "view" as const) });

it("re-reads a batch at most once per notice that can change it, and keeps the owner's rows", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(rowOperation, gap), { minLength: 1, maxLength: 8 }), async (script) => {
    const link = createLink();
    try {
      await link.mount();
      const relevant = [0, 0];
      for (const [operation, wait] of script) {
        if (operation.kind === "rename") rename(link, operation.threadId);
        else if (operation.kind === "worktree") editWorktree(link, operation.named);
        else editPullRequest(link);
        for (const batch of operation.kind === "rename" ? BATCHES_OF[operation.threadId]! : [0, 1]) relevant[batch]!++;
        await link.clock.advance(wait);
      }
      await link.clock.advance(5_000);
      await link.expectOwnerRows();
      expect(link.heads[0]).toBeLessThanOrEqual(relevant[0]!);
      expect(link.heads[1]).toBeLessThanOrEqual(relevant[1]!);
    } finally {
      link.cache.dispose();
    }
  }), { numRuns: 5 });
});

it("keeps the owner's rows through membership changes, failed reads and owner restarts", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(fc.oneof(rowOperation, structuralOperation), gap), { minLength: 2, maxLength: 10 }), async (script) => {
    const link = createLink();
    try {
      await link.mount();
      for (const [operation, wait] of script) {
        if (operation.kind === "rename") rename(link, operation.threadId);
        else if (operation.kind === "worktree") editWorktree(link, operation.named);
        else if (operation.kind === "pullRequest") editPullRequest(link);
        else if (operation.kind === "child") {
          const id = `new-${++revision}`;
          link.rows.push(link.row(id, revision % 2 ? "r000" : "r100"));
          link.notify("thread/started", { threadId: id });
        } else if (operation.kind === "move") {
          link.edit("child-a", { parentThreadId: ++revision % 2 ? "r100" : "r000" });
          link.notify("thread/parent/set", { threadId: "child-a" });
        } else if (operation.kind === "fail") link.failNextRead();
        else if (operation.kind === "restart") {
          link.restartOwner();
          link.reconnect();
        } else link.view();
        await link.clock.advance(wait);
      }
      await link.clock.advance(5_000);
      // Only the viewer's next read of its pins retries a failed one. Disarm a
      // failure no read has met yet, or it would consume that retry.
      link.failNextRead(false);
      link.view();
      await link.clock.advance(5_000);
      await link.expectOwnerRows();
    } finally {
      link.cache.dispose();
    }
  }), { numRuns: 5 });
});

/** Runs one settled scenario and returns the first pages it read, by batch. */
async function measure(run: (link: Link) => void | Promise<void>): Promise<number[]> {
  const link = createLink();
  try {
    await link.mount();
    await run(link);
    await link.clock.advance(5_000);
    await link.expectOwnerRows();
    return link.heads;
  } finally {
    link.cache.dispose();
  }
}

it.each([
  ["a row notice in the first batch", (link: Link) => rename(link, "child-a"), [1, 0]],
  ["a row notice in the last batch", (link: Link) => rename(link, "child-b"), [0, 1]],
  ["a thread both batches hold", (link: Link) => rename(link, "r102"), [1, 1]],
  ["a shared worktree, without a thread id", (link: Link) => editWorktree(link, false), [1, 1]],
  ["a shared worktree that also names a thread", (link: Link) => editWorktree(link, true), [1, 1]],
  ["a pull request, without a thread id", (link: Link) => editPullRequest(link), [1, 1]],
  ["a membership change", (link: Link) => {
    link.edit("child-a", { parentThreadId: "r100" });
    link.notify("thread/parent/set", { threadId: "child-a" });
  }, [1, 1]],
  ["a row notice while membership is uncertain", async (link: Link) => {
    link.edit("child-a", { parentThreadId: "r100" });
    link.notify("thread/parent/set", { threadId: "child-a" });
    // Lands during the membership read, which it fences.
    await link.clock.advance(30);
    rename(link, "child-b");
  }, [2, 2]],
  ["a row notice that fences another batch's read", async (link: Link) => {
    rename(link, "child-b");
    await link.clock.advance(30);
    rename(link, "child-a");
  }, [1, 1]],
  ["a row notice while a mounted root is missing", async (link: Link) => {
    link.rows.splice(link.rows.findIndex(({ id }) => id === "r050"), 1);
    link.notify("thread/archived", { threadId: "r050" });
    await link.clock.advance(5_000);
    rename(link, "child-a");
  }, [2, 2]],
  ["a reconnect", (link: Link) => link.reconnect(), [1, 1]],
  ["a global invalidation", (link: Link) => link.cache.invalidate(), [1, 1]],
] as const)("budgets batch reads for %s", async (_name, run, expected) => {
  expect(await measure(run)).toEqual(expected);
});

it("proves no batch current without a subscription", async () => {
  expect(await measure((link) => {
    link.setSubscribed(false);
    rename(link, "child-a");
  })).toEqual([1, 1]);
});

it("reads every batch after a failed read", async () => {
  expect(await measure(async (link) => {
    link.failNextRead();
    rename(link, "child-a");
    await link.clock.advance(2_000);
    // An edit whose notice the failed connection lost.
    link.edit("child-b", { title: "unannounced" });
    link.view();
  })).toEqual([2, 1]);
});

it("reads a current batch when the owner process changed without a notice", async () => {
  expect(await measure((link) => {
    link.restartOwner();
    link.edit("child-b", { title: "changed across the restart" });
    rename(link, "child-a");
  })).toEqual([1, 1]);
});
