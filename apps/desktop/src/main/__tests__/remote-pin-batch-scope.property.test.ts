import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { FEDERATION_CAPABILITIES, buildFederatedThreadRef, type FederationThreadSelection } from "@pwragent/shared/contracts/federation";
import {
  buildThreadIdentityKey,
  type FederationNavigationPageRequest,
  type FederationNavigationPageResult,
  type NavigationQueryPage,
  type NavigationSnapshot,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { FEDERATION_BACKEND_METHOD_CAPABILITIES, FederationRemoteBackendClient } from "../federation/federation-backend-bridge";
import { readFederationPinnedSnapshot } from "../federation/federation-collection-client";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { eventMatchesThreadSelection } from "../federation/federation-runtime";
import { RemoteThreadSummaryCache } from "../federation/remote-thread-summary-cache";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { dstRunCount } from "./helpers/dst-kit";

// The rule: a row notice that names one thread or one worktree re-reads only the
// root batches holding a row it names, and the mounted rows still converge on the
// owner's.
// Every other notice re-reads all of them. The owner's own NavigationQueryStore
// is the oracle for the rows.

const LINK_MS = 20;
const ROOTS = Array.from({ length: 103 }, (_, i) => `r${String(i).padStart(3, "0")}`);
// Roots sort into batches of 100: r000-r099, then r100-r102. r102 is nested
// under r001, so both batches hold it.
const BATCHES_OF: Record<string, readonly number[]> = {
  r000: [0], r001: [0], "child-a": [0], r100: [1], "child-b": [1], r101: [1], r102: [0, 1],
};
const THREADS = Object.keys(BATCHES_OF);
// One worktree has a thread in each batch, the other only in the last.
const SHARED_PATH = "/fixture/shared";
const SOLO_PATH = "/fixture/solo";
const WORKTREE_OF: Record<string, string> = { r000: SHARED_PATH, r100: SHARED_PATH, r101: SOLO_PATH };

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

type LinkOptions = {
  /** Mount only roots, so a snapshot holds no unmounted descendant. */
  flat?: boolean;
  /** Read through the owner's RPC handler, with page deltas and range batches. */
  deltas?: boolean;
  /** Time between the owner reading its rows and sending the reply. */
  serviceMs?: number;
  /** Time between an owner edit and its notice. */
  noticeLagMs?: number;
};

function createLink({ flat = false, deltas = false, serviceMs = 0, noticeLagMs = 0 }: LinkOptions = {}) {
  const clock = new Clock();
  const row = (id: string, parentThreadId?: string): Row => ({
    id, title: id, source: "codex", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
    ...(parentThreadId ? { parentThreadId, parentThreadBackend: "codex" } : {}),
  } as unknown as Row);
  const rows = [...ROOTS.map((id) => row(id, id === "r102" ? "r001" : undefined)),
    ...(flat ? [] : [row("child-a", "r000"), row("child-b", "r100")])];
  const edit = (id: string, patch: Record<string, unknown>) => {
    const index = rows.findIndex((candidate) => candidate.id === id);
    rows[index] = { ...rows[index]!, ...patch };
  };
  for (const [id, projectKey] of Object.entries(WORKTREE_OF)) edit(id, { projectKey });
  const index = () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [...rows], inboxThreadKeys: [], directories: [],
    launchpadDefaults: { backend: "codex", executionMode: "default" } }) as NavigationSnapshot;
  let store = new NavigationQueryStore();
  let failures = 0;
  let subscribed = true;
  /** First pages read, by batch. */
  const heads = [0, 0];
  const delay = (ms = LINK_MS) => new Promise<void>((resolve) => { clock.setTimeout(resolve, ms); });
  const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
  registerNavigationBackendHandlers({ router, backend: {
    getNavigationQueryPage: (request) => store.readPage({ request, scopeKey: "viewer", loadIndex: async () => index() }),
  } });
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: (envelope) => {
    void router.routeEnvelope({ envelope: JSON.parse(JSON.stringify(envelope)), sourcePeerId: "viewer" });
  } });
  const connect = () => router.registerConnection({ peerId: "viewer", capabilities: [...FEDERATION_CAPABILITIES],
    sendEnvelope: (envelope) => rpc.receiveEnvelope(JSON.parse(JSON.stringify(envelope))) });
  connect();
  const remote = new FederationRemoteBackendClient(rpc);
  const ownerPage = async (request: FederationNavigationPageRequest): Promise<FederationNavigationPageResult> => deltas
    ? await remote.getNavigationQueryPage(request)
    : JSON.parse(JSON.stringify(await store.readPage({ request, scopeKey: "viewer", loadIndex: async () => index() })));
  const getNavigationQueryPage = async (request: FederationNavigationPageRequest): Promise<FederationNavigationPageResult> => {
    const { roots } = request.query as { roots: { threadId: string }[] };
    if (!request.cursor) heads[roots[0]!.threadId === "r000" ? 0 : 1]!++;
    await delay();
    const failed = failures > 0;
    if (failed) failures--;
    // The owner answers from its rows on arrival; the reply travels back in order.
    const reply = failed ? undefined : await ownerPage(request);
    if (serviceMs) await delay(serviceMs);
    await delay();
    if (!reply) throw new Error("owner read failed");
    return reply;
  };
  let selection: FederationThreadSelection = { kind: "all" };
  const cache = new RemoteThreadSummaryCache({
    now: () => clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    peers: () => [{ target: { scope: "remote", instanceId: "owner" }, label: "Owner", capabilities: ["thread_navigation", "event_subscriptions", "navigation_group_invalidations"] }],
    peerStatus: () => ({ status: "connected" }), hasNavigationSubscription: () => subscribed,
    fetchSnapshot: async () => { throw new Error("Full snapshot forbidden"); }, fetchArchivedThreads: async () => [],
    fetchPinnedSnapshot: (_target, keys, options, state) => readFederationPinnedSnapshot({ getNavigationQueryPage }, keys, options, state, deltas, deltas),
    // The subscription reaches the owner in order with reads and notices.
    onPeerInterestChanged: ([interest]) => {
      if (interest) clock.setTimeout(() => { selection = interest.threadSelection; }, LINK_MS);
    },
  });
  let mounted = [...ROOTS];
  let watched: string[] = [];
  const ref = (threadId: string) => buildFederatedThreadRef({ backend: "codex", instanceId: "owner", threadId });
  const view = () => cache.readPinnedThreads(mounted.map((threadId) => ({
    ref: ref(threadId), addedAt: 1, instanceLabel: "Owner", mountToken: `mount-${threadId}`,
  })));
  const notify = (sourceMethod: string, params: Record<string, unknown> = {}) => {
    const event = { backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod, ...params } } } as unknown as AgentEvent;
    const send = () => {
      if (eventMatchesThreadSelection(event, "navigation", selection)) clock.setTimeout(() => cache.invalidate("owner", event), LINK_MS);
    };
    if (noticeLagMs) clock.setTimeout(send, noticeLagMs);
    else send();
  };
  return {
    clock, cache, heads, edit, rows, row, notify,
    /** A viewer read of its pins, which retries after a failure. */
    view,
    has: (id: string) => rows.some((candidate) => candidate.id === id),
    mountRoots: (roots: string[]) => {
      mounted = [...roots].sort();
      view();
    },
    mountedRoots: () => mounted,
    /** Retires settled mounts as the pin store does: acknowledge the proof, then remove the pin. */
    retireSettled: () => {
      const { settled = [], acknowledgeArchiveDeletions } = view();
      acknowledgeArchiveDeletions?.(settled.map((settledRef) => ({ ref: settledRef, mountToken: `mount-${settledRef.threadId}` })));
      mounted = mounted.filter((id) => !settled.some(({ threadId }) => threadId === id));
      view();
      return settled.map(({ threadId }) => threadId);
    },
    watch: (threadIds: string[]) => {
      watched = threadIds;
      if (threadIds.length) cache.resolveWatchedThreads(threadIds.map(ref));
      else cache.forgetWatchedThreads("owner");
    },
    failNextRead: (armed = true) => { failures = armed ? 1 : 0; },
    setSubscribed: (value: boolean) => { subscribed = value; },
    restartOwner: () => {
      store = new NavigationQueryStore();
      connect();
    },
    reconnect: () => cache.invalidate("owner"),
    async mount() {
      view();
      await clock.advance(5_000);
      heads.fill(0);
    },
    async expectOwnerRows() {
      const oracle = new NavigationQueryStore();
      const expected = new Map<string, NavigationThreadSummary>();
      const roots = [...new Set([...mounted, ...watched])].sort();
      for (let offset = 0; offset < roots.length; offset += 100) {
        let cursor: string | undefined;
        do {
          const page: NavigationQueryPage = await oracle.readPage({ scopeKey: "oracle", loadIndex: async () => index(), request: {
            protocol: 2, consumer: "main-sidebar", inventory: "owner", pageSize: 100, ...(cursor ? { cursor } : {}),
            query: { kind: "group-members", roots: roots.slice(offset, offset + 100).map((threadId) => ({ backend: "codex" as const, threadId })) },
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
const editWorktree = (link: Link, worktreePath: string, named = false) => {
  const users = link.rows.filter(({ projectKey }) => projectKey === worktreePath).map(({ id }) => id);
  for (const id of users) link.edit(id, { gitWorkingState: { dirtyFiles: ++revision, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0 } });
  link.notify("navigation/threadGitWorkingState/updated", { worktreePath, ...(named && users.length ? { threadId: users[0] } : {}) });
};
/** Moves r101 between the two worktrees, so the shared one gains or loses a row. */
const switchWorktree = (link: Link) => {
  const held = link.rows.find(({ id }) => id === "r101")!.projectKey;
  link.edit("r101", { projectKey: held === SOLO_PATH ? SHARED_PATH : SOLO_PATH });
  link.notify("navigation/threadDirectories/updated", { threadId: "r101" });
};
const editPullRequest = (link: Link) => {
  for (const id of ["r001", "r100"]) link.edit(id, { title: `${id}-pr-${++revision}` });
  link.notify("pullRequest/status/updated");
};

// Gaps cross the link delay, a whole read and the one-second refresh window.
const gap = fc.constantFrom(0, 10, 25, 50, 90, 400, 1_100);
const rowOperation = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("rename" as const), threadId: fc.constantFrom(...THREADS) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("worktree" as const), path: fc.constantFrom(SHARED_PATH, SOLO_PATH), named: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("pullRequest" as const) }) },
);
const structuralOperation = fc.record({ kind: fc.constantFrom("child" as const, "move" as const, "switchWorktree" as const, "fail" as const, "restart" as const, "view" as const) });
// Unpin from either batch, or a root nested under another; put them all back; watch a thread.
const mountOperation = fc.oneof(
  fc.record({ kind: fc.constant("unpin" as const), threadId: fc.constantFrom("r050", "r101", "r102") }),
  fc.record({ kind: fc.constantFrom("repin" as const, "watch" as const, "unwatch" as const) }),
);
const linkOptions = fc.record({ flat: fc.boolean(), deltas: fc.boolean(), serviceMs: fc.constantFrom(0, 45), noticeLagMs: fc.constantFrom(0, 30) });
type Operation = (typeof rowOperation | typeof structuralOperation | typeof mountOperation) extends fc.Arbitrary<infer T> ? T : never;

function apply(link: Link, operation: Operation): void {
  switch (operation.kind) {
    // The flat fixture has no such child to rename.
    case "rename": return link.has(operation.threadId) ? rename(link, operation.threadId) : undefined;
    case "worktree": return editWorktree(link, operation.path, operation.named);
    case "pullRequest": return editPullRequest(link);
    case "child": {
      const id = `new-${++revision}`;
      link.rows.push(link.row(id, revision % 2 ? "r000" : "r100"));
      return link.notify("thread/started", { threadId: id });
    }
    case "move": {
      const threadId = link.has("child-a") ? "child-a" : "r102";
      link.edit(threadId, { parentThreadId: ++revision % 2 ? "r100" : "r000" });
      return link.notify("thread/parent/set", { threadId });
    }
    case "switchWorktree": return switchWorktree(link);
    case "fail": return link.failNextRead();
    case "restart":
      link.restartOwner();
      return link.reconnect();
    case "view": return void link.view();
    case "unpin": return link.mountRoots(link.mountedRoots().filter((id) => id !== operation.threadId));
    case "repin": return link.mountRoots([...ROOTS]);
    case "watch": return link.watch(["r102"]);
    case "unwatch": return link.watch([]);
  }
}

it("re-reads a batch at most once per notice that can change it, and keeps the owner's rows", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.tuple(rowOperation, gap), { minLength: 1, maxLength: 8 }), async (script) => {
    const link = createLink();
    try {
      await link.mount();
      const relevant = [0, 0];
      for (const [operation, wait] of script) {
        apply(link, operation);
        const batches = operation.kind === "rename" ? BATCHES_OF[operation.threadId]!
          : operation.kind === "worktree" && operation.path === SOLO_PATH ? BATCHES_OF.r101! : [0, 1];
        for (const batch of batches) relevant[batch]!++;
        await link.clock.advance(wait);
      }
      await link.clock.advance(5_000);
      await link.expectOwnerRows();
      expect(link.heads[0]).toBeLessThanOrEqual(relevant[0]!);
      expect(link.heads[1]).toBeLessThanOrEqual(relevant[1]!);
    } finally {
      link.cache.dispose();
    }
  }), { numRuns: dstRunCount(5) });
});

async function replay(options: LinkOptions, script: ReadonlyArray<readonly [Operation, number]>): Promise<void> {
  const link = createLink(options);
  try {
    await link.mount();
    for (const [operation, wait] of script) {
      apply(link, operation);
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
}

it("keeps the owner's rows through mounts, membership changes, failed reads and owner restarts", async () => {
  await fc.assert(fc.asyncProperty(linkOptions,
    fc.array(fc.tuple(fc.oneof(rowOperation, structuralOperation, mountOperation), gap), { minLength: 2, maxLength: 12, size: "max" }),
    replay), { numRuns: dstRunCount(5) });
});

// Unpinning a root pruned its row even though its pinned parent still lists it.
it("keeps an unpinned child under its pinned parent", () => replay({ flat: true }, [[{ kind: "unpin", threadId: "r102" }, 0]]));

it("never publishes a mix of owner processes when the owner restarts between root batches", async () => {
  const link = createLink({ flat: true, deltas: true });
  try {
    link.edit("r102", { parentThreadId: undefined, parentThreadBackend: undefined });
    await link.mount();
    link.reconnect();
    // The first batch has returned, the second is still on its way to the owner.
    await link.clock.advance(2 * LINK_MS);
    expect(link.heads).toEqual([1, 1]);
    link.restartOwner();
    for (const id of ["r000", "r100"]) link.edit(id, { title: "new process" });
    await link.clock.advance(5_000);
    const rows = link.cache.cachedRemoteThreads().filter(row => row.id === "r000" || row.id === "r100");
    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.title === "new process")).toHaveLength(0);
    link.view();
    await link.clock.advance(5_000);
    await link.expectOwnerRows();
  } finally {
    link.cache.dispose();
  }
});

it("keeps a settled child under its pinned parent once its own pin retires", async () => {
  const link = createLink({ flat: true });
  try {
    await link.mount();
    link.edit("r102", { settledAt: 5 });
    link.notify("thread/settled/updated", { threadId: "r102", settled: true });
    await link.clock.advance(3_000);
    expect(link.retireSettled()).toEqual(["r102"]);
    await link.clock.advance(5_000);
    await link.expectOwnerRows();
  } finally {
    link.cache.dispose();
  }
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
  ["a worktree both batches use", (link: Link) => editWorktree(link, SHARED_PATH), [1, 1]],
  ["a worktree both batches use, beside a thread id", (link: Link) => editWorktree(link, SHARED_PATH, true), [1, 1]],
  ["a worktree only the last batch uses", (link: Link) => editWorktree(link, SOLO_PATH), [0, 1]],
  ["a worktree no mounted row uses", (link: Link) => editWorktree(link, "/fixture/elsewhere"), [0, 0]],
  ["a worktree notice that fences another batch's read", async (link: Link) => {
    rename(link, "child-a");
    await link.clock.advance(30);
    editWorktree(link, SOLO_PATH);
  }, [1, 1]],
  ["a worktree notice while membership is uncertain", async (link: Link) => {
    switchWorktree(link);
    await link.clock.advance(30);
    editWorktree(link, SOLO_PATH);
  }, [2, 2]],
  ["a worktree notice while a mounted root is missing", async (link: Link) => {
    link.rows.splice(link.rows.findIndex(({ id }) => id === "r050"), 1);
    link.notify("thread/archived", { threadId: "r050" });
    await link.clock.advance(5_000);
    editWorktree(link, SOLO_PATH);
  }, [2, 2]],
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

const SCOPED_NOTICES = [
  ["row", (link: Link) => rename(link, "child-a")],
  ["worktree", (link: Link) => editWorktree(link, SOLO_PATH)],
] as const;

it.each(SCOPED_NOTICES)("proves no batch current without a subscription, on a %s notice", async (_name, edit) => {
  expect(await measure((link) => {
    link.setSubscribed(false);
    edit(link);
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
