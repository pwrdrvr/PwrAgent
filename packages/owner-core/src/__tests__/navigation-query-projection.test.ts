import { describe, expect, it } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadSummary,
  ThreadOverlayState,
} from "@pwragent/shared/contracts/navigation";
import { buildNavigationSnapshot, materializeNavigationThreads } from "@pwragent/shared/navigation-state";
import { projectNavigationQuery } from "../navigation-query-projection";

function thread(
  id: string,
  patch: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `Thread ${id}`,
    titleSource: "derived",
    createdAt: Number(id.replace(/\D/g, "")) || 1,
    updatedAt: Number(id.replace(/\D/g, "")) || 1,
    linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
    inbox: { inInbox: false },
    ...patch,
  };
}

function snapshot(threads: NavigationThreadSummary[]): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: 1,
    unchanged: false,
    threads,
    inboxThreadKeys: threads
      .filter((candidate) => candidate.inbox.inInbox)
      .map((candidate) => `${candidate.source}:${candidate.id}`),
    directories: [{
      key: "directory:/repo",
      kind: "directory",
      label: "repo",
      path: "/repo",
      threadKeys: threads.map((candidate) => `${candidate.source}:${candidate.id}`),
      needsAttentionCount: threads.filter(
        (candidate) => candidate.threadStatus === "active" || candidate.inbox.inInbox,
      ).length,
    }],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
  };
}

function request(
  query: NavigationQueryRequest["query"],
): NavigationQueryRequest {
  return {
    protocol: 2,
    consumer: "main-sidebar",
    query,
  };
}

describe("navigation query projection", () => {
  it("answers input-request badges without reading deferred PR statuses", () => {
    let statusReads = 0;
    const attached = { provider: "github.com", org: "fixture", repo: "project", number: 1,
      url: "https://github.com/fixture/project/pull/1", get state(): "merged" { statusReads++; return "merged"; } };
    const index = { ...snapshot([thread("a", { prs: [attached] }), thread("b", { prs: [attached] })]),
      inputRequestThreadKeys: new Set(["codex:a"]) };
    const page = projectNavigationQuery({ index, request: request({ kind: "lens", lens: "inbox" }), deferPullRequests: true });
    expect(page.entries.filter(({ row }) => row.needsInput).map(({ row }) => row.id)).toEqual(["a"]);
    expect(statusReads).toBe(0);
  });

  it("carries the owner's context reading through a compact row and its revision", () => {
    const project = (totalTokens: number) => projectNavigationQuery({
      index: snapshot([thread("root", { contextWindow: { totalTokens, modelContextWindow: 1_000 } })]),
      request: request({ kind: "exact", identities: [{ backend: "codex", threadId: "root" }] }),
    }).entries[0]!.row;
    expect(project(250).contextWindow).toEqual({ totalTokens: 250, modelContextWindow: 1_000 });
    expect(project(250).rowRevision).not.toBe(project(500).rowRevision);
  });

  it("certifies raw PR keys only for locally owned viewer rows and never exposes them in owner pages", () => {
    const requestFor = (inventory: "owner" | "viewer", ownerInstanceId?: string) => ({ ...request({
      kind: "exact", identities: [{ backend: "codex", threadId: "root", ownerInstanceId }],
    }), inventory });
    const stored = thread("root", { prs: [{ provider: "github.com", org: "fixture", repo: "work", number: 3,
      state: "pending", url: "https://github.com/fixture/work/pull/3" }] });
    const project = (row: NavigationThreadSummary, inventory: "owner" | "viewer", ownerInstanceId?: string) =>
      projectNavigationQuery({ index: { ...snapshot([row]), coverage: { state: "complete" } },
        request: requestFor(inventory, ownerInstanceId), deferPullRequests: true }).metadataDependencies;

    expect(project(stored, "viewer")).toMatchObject({ prKeys: ["github.com/fixture/work#3"], prKeysComplete: true });
    expect(project(stored, "owner")).toMatchObject({ prKeys: [] });
    expect(project(stored, "owner")?.prKeysComplete).toBeUndefined();
    expect(project(thread("root"), "owner")).toMatchObject({ prKeys: [], prKeysComplete: true });
    const target = { scope: "remote", instanceId: "fixture-owner" } as const;
    const preview = thread("root", { federation: { instanceLabel: "Peer", ref: { backend: "codex", threadId: "root", target } } });
    expect(project(preview, "viewer", target.instanceId)?.prKeysComplete).toBeUndefined();
  });

  it("carries configured remote identities in the compact directory index", () => {
    const source = snapshot([]);
    source.directories[0]!.gitStatus = {
      originRepository: "github.com/fixture-fork/disktree",
      remoteRepositories: ["github.com/fixture-fork/disktree", "github.com/fixture-upstream/disktree"],
    };
    const page = projectNavigationQuery({ index: source, request: request({ kind: "directory-index" }) });

    expect(page.directories[0]).toMatchObject({
      repositoryKey: "github.com/fixture-fork/disktree",
      repositoryKeys: ["github.com/fixture-fork/disktree", "github.com/fixture-upstream/disktree"],
    });
  });

  it("names the providers that own threads in the directory index counts", () => {
    const codexOnly = projectNavigationQuery({
      index: snapshot([thread("one"), thread("two")]),
      request: request({ kind: "directory-index" }),
    });
    expect(codexOnly.counts.backends).toEqual(["codex"]);

    const mixed = projectNavigationQuery({
      index: snapshot([
        thread("one"),
        thread("two", { source: "claude" }),
        thread("three", { source: "acp:gemini" }),
      ]),
      request: request({ kind: "directory-index" }),
    });
    expect(mixed.counts.backends).toEqual(["acp:gemini", "claude", "codex"]);

    const empty = projectNavigationQuery({
      index: snapshot([]),
      request: request({ kind: "directory-index" }),
    });
    expect(empty.counts.backends).toEqual([]);
  });

  it("keeps the provider list off scoped counts", () => {
    const page = projectNavigationQuery({
      index: snapshot([thread("one"), thread("two", { source: "claude" })]),
      request: request({ kind: "lens", lens: "inbox" }),
    });
    expect(page.counts.backends).toBeUndefined();
  });

  it("names the providers of every owner thread on the whole-map star-map page", () => {
    const index = snapshot([thread("one"), thread("two", { source: "claude" })]);
    const map = projectNavigationQuery({
      index,
      request: request({ kind: "star-map", filters: { pr: "include" } }),
    });
    // Counted over every owner thread, not the filter's matches.
    expect(map.counts.backends).toEqual(["claude", "codex"]);

    const project = projectNavigationQuery({
      index,
      request: request({ kind: "star-map", projectKey: "directory:/repo", filters: {} }),
    });
    expect(project.counts.backends).toBeUndefined();
  });

  it("uses the owner's custom Workspaces group for Star Map geometry and cards", () => {
    const root = "/state/profiles/default/projects";
    const key = `workspace:${root}`;
    const threads = ["a1b2c3", "d4e5f6"].map((suffix) => {
      const path = `${root}/2026-11-22-${suffix}`;
      return thread(suffix, { linkedDirectories: [{ id: path, kind: "local", label: suffix, path }] });
    });
    const index = buildNavigationSnapshot({
      backend: "all", fetchedAt: 1, firstSnapshot: true, unchanged: false,
      threads, workspaceRoots: [root], overlayByThreadKey: {}, previousKnownThreadKeys: [],
    });
    const geometry = projectNavigationQuery({ index, request: request({ kind: "star-map-geometry" }) });
    expect(geometry.directories).toMatchObject([{ key, kind: "workspace", label: "Scratch", counts: { total: 2 } }]);
    const cards = projectNavigationQuery({ index, request: request({ kind: "star-map", projectKey: key, filters: {} }) });
    expect(cards.entries.map(({ row }) => row.id).sort()).toEqual(["a1b2c3", "d4e5f6"]);
  });

  it.each([
    ["PwrSuiteLab", "pws"], ["PwrAgent", "PA"], ["PwrSnap", "ps"], ["trading-system", "TS"],
  ])("finds owner threads and directory-index projects by initials: %s / %s", (name, text) => {
    const source = snapshot([thread("match", { linkedDirectories: [
      { id: "repo", kind: "local", label: "Project", path: `/repos/${name}` },
    ] }), thread("unrelated")]);
    source.directories = [{ ...source.directories[0]!, label: name, path: `/repos/${name}`, threadKeys: ["codex:match"] }];
    const threads = projectNavigationQuery({ index: source, request: request({ kind: "search", text }) });
    expect(threads.entries.map(({ row }) => row.id)).toEqual(["match"]);
    const projects = projectNavigationQuery({ index: source, request: request({ kind: "directory-index", filter: text }) });
    expect(projects.directories.map((directory) => directory.label)).toEqual([name]);
  });

  it("scopes owner search to @project mentions", () => {
    const busy = Array.from({ length: 10 }, (_, index) => thread(`busy-${index}`, { title: `MCP gateway ${index}`,
      updatedAt: 100 + index, linkedDirectories: [{ id: "busy", kind: "local", label: "media-services", path: "/repos/media-services" }] }));
    const quiet = thread("quiet", { title: "MCP config", updatedAt: 1,
      linkedDirectories: [{ id: "quiet", kind: "local", label: "pinecone-api", path: "/repos/pinecone-api" }] });
    const source = snapshot([...busy, quiet]);
    const page = (text: string) => projectNavigationQuery({ index: source, request: request({ kind: "search", text }) })
      .entries.map(({ row }) => row.id);
    expect(page("@pinecone-api mcp")).toEqual(["quiet"]);
    expect(page("in:@Pinecone")).toEqual(["quiet"]);
  });

  it("counts worker-only parents once and includes them in Attention without changing turn status", () => {
    const source = snapshot([
      thread("worker-only", { threadStatus: "idle", hasActiveSubAgent: true }),
      thread("both", { threadStatus: "active", hasActiveSubAgent: true }),
      thread("finished", { threadStatus: "idle", hasActiveSubAgent: false }),
    ]);
    const attention = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention" }) });
    expect(attention.counts.active).toBe(2);
    expect(attention.entries.map(({ row }) => row.id).sort()).toEqual(["both", "worker-only"]);
    expect(attention.entries.find(({ row }) => row.id === "worker-only")?.row).toMatchObject({
      threadStatus: "idle", hasActiveSubAgent: true,
    });
    const directories = projectNavigationQuery({ index: source, request: request({ kind: "directory-index" }) });
    expect(directories.directories[0]?.counts.active).toBe(2);
  });

  it("counts threads with background tasks as active without changing turn status", () => {
    const source = snapshot([
      thread("background", { threadStatus: "idle", hasBackgroundTasks: true }),
      thread("finished", { threadStatus: "idle", hasBackgroundTasks: false }),
    ]);
    const attention = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention" }) });
    expect(attention.counts.active).toBe(1);
    expect(attention.entries.map(({ row }) => row.id)).toEqual(["background"]);
    expect(attention.entries[0]?.row).toMatchObject({ threadStatus: "idle", hasBackgroundTasks: true });
  });

  // A Codex terminal never wakes the agent, so it marks the row without
  // making the thread active or holding it in Attention.
  it("projects a running agent command without counting the thread as active", () => {
    const source = snapshot([
      thread("dev-server", { threadStatus: "idle", hasAgentCommands: true }),
      thread("finished", { threadStatus: "idle" }),
    ]);
    const attention = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention" }) });
    expect(attention.counts.active).toBe(0);
    expect(attention.entries.map(({ row }) => row.id)).toEqual([]);
    const inbox = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "inbox" }) });
    expect(inbox.entries.find(({ row }) => row.id === "dev-server")?.row).toMatchObject({
      threadStatus: "idle", hasAgentCommands: true,
    });
    expect(inbox.entries.find(({ row }) => row.id === "finished")?.row).not.toHaveProperty("hasAgentCommands");
  });

  it("changes the row revision when the provider arms or clears a timer without touching recency", () => {
    const read = (waiting: boolean) => projectNavigationQuery({
      index: snapshot([thread("build", { source: "acp:antigravity",
        ...(waiting ? { scheduledReturn: { at: 960_000, recurring: false, waiting } } : {}),
      })]),
      request: request({ kind: "lens", lens: "inbox" }),
    }).entries[0]!.row;
    const active = read(true);
    const cleared = read(false);
    expect(active.scheduledReturn?.at).toBe(960_000);
    expect(cleared.scheduledReturn).toBeUndefined();
    expect(cleared.rowRevision).not.toBe(active.rowRevision);
    expect(cleared.updatedAt).toBe(active.updatedAt);
  });

  it("carries a row's CI watch marks and moves its revision when they change", () => {
    const mark = {
      prKey: "github.com/pwrdrvr/pwragent#3174", watchId: "watch-ci",
      notifyOn: ["success" as const, "failure" as const], createdAt: 10, runAttempt: 2,
    };
    const read = (patch: Partial<NavigationThreadSummary>) => projectNavigationQuery({
      index: snapshot([thread("watched", patch)]),
      request: request({ kind: "lens", lens: "inbox" }),
    }).entries[0]!.row;
    const unwatched = read({});
    const watched = read({ prCiWatches: [mark] });
    expect(unwatched).not.toHaveProperty("prCiWatches");
    expect(watched.prCiWatches).toEqual([mark]);
    expect(watched.rowRevision).not.toBe(unwatched.rowRevision);
    expect(read({ prCiWatches: [] })).not.toHaveProperty("prCiWatches");
  });

  it("carries a row's hibernation marks and moves its revision when they change", () => {
    const read = (patch: Partial<NavigationThreadSummary>) => projectNavigationQuery({
      index: snapshot([thread("hibernated", patch)]),
      request: request({ kind: "lens", lens: "inbox" }),
    }).entries[0]!.row;
    const awake = read({});
    const hibernated = read({ checkoutHibernated: true });
    const keptAwake = read({ keepCheckoutAwake: true });
    expect(awake).not.toHaveProperty("checkoutHibernated");
    expect(awake).not.toHaveProperty("keepCheckoutAwake");
    expect(hibernated.checkoutHibernated).toBe(true);
    expect(keptAwake.keepCheckoutAwake).toBe(true);
    expect(new Set([awake.rowRevision, hibernated.rowRevision, keptAwake.rowRevision]).size).toBe(3);
  });

  it.each(["active", "unread"])("shows an Attention child whose parent is outside the lens (%s)", (signal) => {
    const child = thread("child", {
      parentThreadId: "parent", parentThreadBackend: "codex",
      threadStatus: signal === "active" ? "active" : "idle",
      inbox: { inInbox: signal === "unread" },
    });
    const source = snapshot([thread("parent", { subthreadsCollapsed: true }), child]);
    const attention = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention" }) });

    expect(attention.entries.map(({ row }) => row.id)).toEqual(["child"]);
    expect(attention.entries[0]?.placement).toEqual({ kind: "root" });
    expect(attention.entries[0]?.row).toMatchObject({ parentThreadId: "parent", parentThreadBackend: "codex" });
    // A presentation root is not an unlink. The ordinary lenses still group it.
    const inbox = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "inbox" }) });
    expect(inbox.entries.find(({ row }) => row.id === "child")?.placement).toEqual({
      kind: "child", parent: { backend: "codex", threadId: "parent" },
    });
  });

  it("keeps Attention grouping only under a parent that matches the same filtered collection", () => {
    const source = snapshot([
      thread("parent", { title: "Parent", inbox: { inInbox: true } }),
      thread("child", { title: "Match child", parentThreadId: "parent", inbox: { inInbox: true } }),
    ]);
    const grouped = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention" }) });
    expect(grouped.entries.find(({ row }) => row.id === "child")?.placement).toEqual({
      kind: "child", parent: { backend: "codex", threadId: "parent" },
    });
    const filtered = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention", filter: "Match" }) });
    expect(filtered.entries.map(({ row, placement }) => [row.id, placement.kind])).toEqual([["child", "root"]]);
  });

  it("does not hide an Attention child under a different owner's matching parent ID", () => {
    const localParent = thread("parent", { inbox: { inInbox: true } });
    const child = thread("child", { parentThreadId: "parent", parentThreadBackend: "codex",
      parentThreadInstanceId: "peer", inbox: { inInbox: true } });
    const source = snapshot([localParent, child]);
    const attention = projectNavigationQuery({ index: source, request: request({ kind: "lens", lens: "attention" }) });
    expect(attention.entries.find(({ row }) => row.id === "child")?.placement).toEqual({ kind: "root" });
    expect(attention.entries.find(({ row }) => row.id === "child")?.row.parentThreadInstanceId).toBe("peer");
  });

  it.each(["checking", "degraded", "complete"] as const)("keeps counted Attention children visible during %s discovery", (state) => {
    const source = snapshot([
      thread("active-1", { threadStatus: "active" }),
      thread("active-2", { threadStatus: "active" }),
      thread("active-3", { threadStatus: "active" }),
      thread("parent", { threadStatus: "idle", subthreadsCollapsed: true }),
      thread("child", { parentThreadId: "parent", threadStatus: "active" }),
      thread("orphan", { parentThreadId: "undiscovered-parent", inbox: { inInbox: true } }),
    ]);
    const index = { ...source, coverage: { state } };
    const attention = projectNavigationQuery({ index, request: request({ kind: "lens", lens: "attention" }) });
    const population = projectNavigationQuery({ index, request: request({ kind: "directory-index" }) });

    expect(population.counts).toMatchObject({ active: 4, review: 1 });
    expect(attention.counts).toMatchObject({ active: 4, review: 1 });
    expect(attention.entries).toHaveLength(5);
    expect(attention.entries.every((entry) => entry.placement.kind === "root")).toBe(true);
    expect(attention.entries.find(({ row }) => row.id === "child")?.row.parentThreadId).toBe("parent");
    expect(attention.entries.find(({ row }) => row.id === "orphan")?.row.parentThreadId).toBe("undiscovered-parent");
  });

  it.each(["checking", "degraded", "complete"] as const)("regroups an Attention child when its parent qualifies during %s discovery", (state) => {
    const child = thread("child", { parentThreadId: "parent", threadStatus: "active", updatedAt: 2 });
    const query = request({ kind: "lens", lens: "attention" });
    const coverage = { state };
    const project = (threads: NavigationThreadSummary[]) => projectNavigationQuery({ index: { ...snapshot(threads), coverage }, request: query });

    expect(project([child]).entries[0]?.placement).toEqual({ kind: "root" });
    // A qualifying parent can sort after its child. Discovery coverage must
    // not change that grouping, and a later idle parent promotes it again.
    const grouped = project([child, thread("parent", { inbox: { inInbox: true } })]);
    expect(grouped.entries.map(({ row }) => row.id)).toEqual(["child", "parent"]);
    expect(grouped.entries[0]?.placement).toEqual({ kind: "child", parent: { backend: "codex", threadId: "parent" } });
    expect(project([child, thread("parent")]).entries[0]?.placement).toEqual({ kind: "root" });
  });

  it("cold_navigation_fetches_only_visible_membership", () => {
    const source = snapshot([
      thread("1", { pinnedRank: "1" }),
      thread("2"),
      thread("3", { parentThreadId: "2" }),
    ]);

    const index = projectNavigationQuery({
      request: request({ kind: "directory-index" }),
      index: source,
    });
    expect(index.entries).toEqual([]);
    expect(index.directories).toEqual([
      expect.objectContaining({
        counts: { total: 3, pinned: 1, active: 0, unread: 0, review: 0 },
        pinnedRootCount: 1,
        unpinnedRootCount: 1,
      }),
    ]);
    expect(JSON.stringify(index.directories)).not.toContain("threadKeys");

    const collapsed = projectNavigationQuery({
      request: request({
        kind: "directory",
        directoryKey: "directory:/repo",
      }),
      index: source,
    });
    expect(collapsed.entries.map((entry) => entry.row.id)).toEqual(["1", "2"]);

    const disclosed = projectNavigationQuery({
      request: request({
        kind: "directory",
        directoryKey: "directory:/repo",
        disclosedParentThreadKeys: ["codex:2"],
      }),
      index: source,
    });
    expect(disclosed.entries.map((entry) => entry.row.id)).toEqual(["1", "3", "2"]);
  });

  it("index_never_serializes_thread_detail_or_payload_fields", () => {
    const source = snapshot([
      thread("1", {
        agentChange: { enabled: false },
        agent: {
          name: "Agent",
          instructions: "PRIVATE INSTRUCTIONS",
          instructionLineCount: 1,
          instructionsTooLong: false,
          updatedAt: 1,
        },
        optimisticUserMessage: {
          text: "PRIVATE OPTIMISTIC TEXT",
          imageParts: [{ type: "image", url: "data:image/png;base64,PRIVATE_IMAGE" }],
        },
        queuedTurns: [{
          queueEntryId: "queued-1",
          origin: "manual",
          displayText: "PRIVATE QUEUED TEXT",
          createdAt: 1,
          position: 0,
        }],
        questionnaireActivityLog: [{
          id: "question-1",
          requestId: "request-1",
          threadId: "1",
          status: "submitted",
          questions: [],
          createdAt: 1,
          updatedAt: 1,
        }],
      }),
    ]);
    const page = projectNavigationQuery({
      request: request({ kind: "lens", lens: "recents" }),
      index: source,
    });
    const encoded = JSON.stringify(page);

    expect(page.entries[0]?.row).toEqual(expect.objectContaining({
      agent: expect.objectContaining({ name: "Agent" }),
      agentChange: { enabled: false },
      queueCount: 1,
      queueState: "ready",
    }));
    expect(encoded).not.toContain("PRIVATE INSTRUCTIONS");
    expect(encoded).not.toContain("PRIVATE OPTIMISTIC TEXT");
    expect(encoded).not.toContain("PRIVATE_IMAGE");
    expect(encoded).not.toContain("PRIVATE QUEUED TEXT");
    expect(encoded).not.toContain("questionnaireActivityLog");
    expect(encoded).not.toContain("queuedTurns");
  });

  it("child_parent_on_later_page_stays_grouped", () => {
    const source = snapshot([
      thread("1", { parentThreadId: "2", createdAt: 20, updatedAt: 20 }),
      thread("2", { createdAt: 10, updatedAt: 10 }),
    ]);
    const projected = projectNavigationQuery({
      request: request({ kind: "lens", lens: "recents" }),
      index: source,
    });

    expect(projected.entries[0]).toEqual(expect.objectContaining({
      placement: {
        kind: "child",
        parent: { backend: "codex", threadId: "2" },
      },
    }));
  });

  it("directory_counts_do_not_depend_on_loaded_pages", () => {
    const source = snapshot([
      thread("1", { threadStatus: "active", inbox: { inInbox: true } }),
      thread("2", { inbox: { inInbox: true } }),
      thread("3"),
    ]);
    const projected = projectNavigationQuery({
      request: request({ kind: "directory-index" }),
      index: source,
    });

    expect(projected.directories[0]?.counts).toEqual({
      total: 3,
      active: 1,
      unread: 2,
      review: 1,
    });
  });

  it.each(["checking", "degraded", "complete"] as const)("shows counted unread children in their own project during %s discovery", (state) => {
    const parent = thread("parent", { subthreadsCollapsed: true });
    const source = snapshot([
      parent,
      thread("local-unread", { inbox: { inInbox: true } }),
      thread("research", { source: "acp:grok", parentThreadId: parent.id, parentThreadBackend: "codex",
        inbox: { inInbox: true } }),
      thread("pinned-research", { source: "acp:grok", parentThreadId: parent.id, parentThreadBackend: "codex",
        pinnedRank: "1024", inbox: { inInbox: true } }),
    ]);
    source.directories[0]!.threadKeys = ["codex:local-unread", "acp:grok:research", "acp:grok:pinned-research"];
    source.directories.push({ ...source.directories[0]!, key: "workspace:/scratch", kind: "workspace",
      label: "Workspaces", path: "/scratch", threadKeys: ["codex:parent"] });
    const index = { ...source, coverage: { state } };
    const directoryIndex = projectNavigationQuery({ index, request: request({ kind: "directory-index" }) });
    expect(directoryIndex.directories[0]).toMatchObject({ counts: { unread: 3, review: 3 },
      pinnedRootCount: 1, unpinnedRootCount: 2 });

    for (const roots of ["all", "pinned", "unpinned"] as const) {
      const page = projectNavigationQuery({ index, request: request({ kind: "directory", directoryKey: "directory:/repo", roots }) });
      const expected = roots === "pinned" ? ["pinned-research"]
        : roots === "unpinned" ? ["local-unread", "research"] : ["local-unread", "pinned-research", "research"];
      expect(page.entries.map(({ row }) => row.id).sort()).toEqual(expected);
      expect(page.counts.review).toBe(3);
      expect(page.entries.every(({ placement }) => placement.kind === "root")).toBe(true);
      const child = page.entries.find(({ row }) => row.id === "research" || row.id === "pinned-research");
      expect(child?.row).toMatchObject({ parentThreadId: "parent", parentThreadBackend: "codex", inbox: { inInbox: true } });
    }

    // Other lenses and explicit child reads retain the actual group.
    const children = projectNavigationQuery({ index, request: request({ kind: "children", parent: { backend: "codex", threadId: "parent" } }) });
    expect(children.entries).toHaveLength(2);
    expect(children.entries.every(({ placement }) => placement.kind === "child")).toBe(true);
  });
});

it("keeps ten-root demand separate from disclosed child pages and pin disclosure", () => {
  const threads = [thread("parent", { pinnedRank: "1024", subthreadOrder: ["child-0", "child-19"] }),
    ...Array.from({ length: 12 }, (_, index) => thread(`root-${index}`)),
    ...Array.from({ length: 20 }, (_, index) => thread(`child-${index}`, { parentThreadId: "parent" })),
  ];
  const index = snapshot(threads);
  const roots = projectNavigationQuery({ index, request: request({ kind: "directory", directoryKey: "directory:/repo", roots: "all" }) });
  expect(roots.entries).toHaveLength(13);
  expect(roots.entries.every((entry) => entry.placement.kind === "root")).toBe(true);
  expect(roots.counts.total).toBe(33);
  const pinned = projectNavigationQuery({ index, request: request({ kind: "directory", directoryKey: "directory:/repo", roots: "pinned" }) });
  expect(pinned.entries.map((entry) => entry.row.id)).toEqual(["parent"]);
  expect(pinned.counts.total).toBe(33);
  const children = projectNavigationQuery({ index, request: request({ kind: "children", parent: { backend: "codex", threadId: "parent" } }) });
  expect(children.entries).toHaveLength(20);
  expect(children.entries.slice(0, 2).map((entry) => entry.row.id)).toEqual(["child-0", "child-19"]);
  expect(children.entries.every((entry) => entry.placement.kind === "child")).toBe(true);
  expect(children.counts.total).toBe(20);
});

it("returns exact off-page directory counts without directory membership arrays", () => {
  const index = snapshot([thread("t1", { pinnedRank: "a", threadStatus: "active" }), thread("t2", { inbox: { inInbox: true } })]);
  index.directories = [
    ...Array.from({ length: 150 }, (_, number) => ({ key: `directory:/earlier-${number}`, kind: "directory" as const,
      label: `Earlier ${number}`, path: `/earlier-${number}`, threadKeys: [], needsAttentionCount: 0 })),
    ...index.directories,
  ];
  const exact = projectNavigationQuery({ index, request: request({ kind: "directory-index", keys: ["directory:/repo"] }) });
  expect(exact.directories).toHaveLength(1);
  expect(exact.directories[0]).toMatchObject({ key: "directory:/repo", counts: { total: 2, active: 1, unread: 1, review: 1 }, pinnedRootCount: 1, unpinnedRootCount: 1 });
  expect(exact.entries).toEqual([]);
  expect(exact.directories[0]).not.toHaveProperty("threadKeys");
});


it("counts viewer children separately from cached children on a mounted parent's owner", () => {
  const remote = (id: string) => ({ ref: { backend: "codex" as const, threadId: id,
    target: { scope: "remote" as const, instanceId: "peer" } }, instanceLabel: "Peer" });
  const index = snapshot([
    thread("parent", { federation: remote("parent") }),
    thread("local-child", { parentThreadId: "parent", parentThreadBackend: "codex", parentThreadInstanceId: "peer" }),
    thread("remote-child", { federation: remote("remote-child"), parentThreadId: "parent", parentThreadBackend: "codex" }),
  ]);
  const query = { kind: "exact" as const, identities: [{ backend: "codex" as const, threadId: "parent", ownerInstanceId: "peer" }] };
  const viewer = projectNavigationQuery({ index, request: { ...request(query), inventory: "viewer" } });
  expect(viewer.entries[0]?.row).toMatchObject({ ordinaryChildCount: 2, viewerChildCount: 1 });
  const owner = projectNavigationQuery({ index, request: request(query) });
  expect(owner.entries[0]?.row).not.toHaveProperty("viewerChildCount");
});

it("recovers a legacy handoff's omitted remote group owner from its recorded launcher", () => {
  const launcher = thread("launcher", { parentThreadId: "root", parentThreadBackend: "codex", parentThreadInstanceId: "peer" });
  const child = thread("handoff", { parentThreadId: "root", parentThreadBackend: "codex", handoffOrigin: {
    sourceBackend: "codex", sourceThreadId: "launcher", seedMode: "clean", groupingMode: "subthread", createdAt: 1,
    workspace: { mode: "none", git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "Fixture" } },
  } });
  const project = (threads: NavigationThreadSummary[]) => projectNavigationQuery({ index: snapshot(threads),
    request: request({ kind: "children", parent: { backend: "codex", threadId: "root", ownerInstanceId: "peer" } }),
  });
  expect(project([launcher, child]).entries.map((entry) => entry.row.id).sort()).toEqual(["handoff", "launcher"]);
  expect(project([launcher, child]).entries.find((entry) => entry.row.id === "handoff")?.row.parentThreadInstanceId).toBe("peer");
  expect(child.parentThreadInstanceId).toBeUndefined();
  // An actual local parent or an explicitly assigned owner is not a broken handoff.
  expect(project([launcher, child, thread("root")]).entries.map((entry) => entry.row.id)).toEqual(["launcher"]);
  expect(project([launcher, { ...child, parentThreadInstanceId: "other" }]).entries.map((entry) => entry.row.id)).toEqual(["launcher"]);
});

it.each([undefined, "199680"])("keeps a local handoff reachable when its remote group is not mounted (pin %s)", (pinnedRank) => {
  const launcher = thread("launcher", { parentThreadId: "remote-root", parentThreadBackend: "codex", parentThreadInstanceId: "peer" });
  const child = thread("handoff", { pinnedRank, parentThreadId: "remote-root", parentThreadBackend: "codex", handoffOrigin: {
    sourceBackend: "codex", sourceThreadId: "launcher", seedMode: "clean", groupingMode: "subthread", createdAt: 1,
    workspace: { mode: "none", git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "Fixture" } },
  } });
  const source = snapshot([launcher, child]);
  const project = (query: NavigationQueryRequest["query"]) => projectNavigationQuery({ index: source, request: request(query) });
  const roots = project({ kind: "directory", directoryKey: "directory:/repo", roots: pinnedRank ? "pinned" : "unpinned" });
  expect(roots.entries.find((entry) => entry.row.id === child.id)).toMatchObject({
    placement: { kind: "root" },
    row: { parentThreadId: "remote-root", parentThreadInstanceId: "peer" },
  });
  const descriptors = project({ kind: "directory-index" });
  expect(descriptors.directories?.[0]).toMatchObject({ pinnedRootCount: pinnedRank ? 1 : 0, unpinnedRootCount: pinnedRank ? 1 : 2 });
  const exact = project({ kind: "exact", identities: [{ backend: "codex", threadId: child.id }], includeAncestry: true });
  expect(exact.entries).toHaveLength(1);
  expect(exact.entries[0]?.placement).toEqual({ kind: "root" });
  expect(exact.selectionDirectory?.key).toBe("directory:/repo");
  const checking = projectNavigationQuery({ index: { ...source, coverage: { state: "checking" } },
    request: request({ kind: "exact", identities: [{ backend: "codex", threadId: child.id }], includeAncestry: true }) });
  expect(checking.entries[0]?.placement.kind).toBe("child");
  // Placement is a presentation decision; the remote grouping remains intact.
  expect(project({ kind: "children", parent: { backend: "codex", threadId: "remote-root", ownerInstanceId: "peer" } }).entries
    .map((entry) => entry.row.id).sort()).toEqual(["handoff", "launcher"]);
  // A same-ID thread on a different peer cannot supply this group's parent.
  const remoteRoot = thread("remote-root", { federation: {
    ref: { backend: "codex", threadId: "remote-root", target: { scope: "remote", instanceId: "other-peer" } }, instanceLabel: "Other peer",
  } });
  source.threads.push(remoteRoot);
  expect(project({ kind: "exact", identities: [{ backend: "codex", threadId: child.id }], includeAncestry: true }).entries[0]?.placement)
    .toEqual({ kind: "root" });
  // Restoring the mount restores exact ancestry. It must not hide local
  // directory members until that directory also contains the mounted parent.
  remoteRoot.federation!.ref.target = { scope: "remote", instanceId: "peer" };
  const mounted = project({ kind: "exact", identities: [{ backend: "codex", threadId: child.id }], includeAncestry: true });
  expect(mounted.entries.map((entry) => entry.row.id)).toEqual(["remote-root", "handoff"]);
  expect(mounted.entries[1]?.placement).toEqual({ kind: "child", parent: { backend: "codex", threadId: "remote-root", ownerInstanceId: "peer" } });
  const directoryRoots = project({ kind: "directory", directoryKey: "directory:/repo" });
  expect(directoryRoots.entries.map(({ row }) => row.id).sort()).toEqual(["handoff", "launcher"]);
  expect(directoryRoots.entries.every(({ placement }) => placement.kind === "root")).toBe(true);
  source.directories[0]!.threadKeys.push("remote:peer:codex:remote-root");
  expect(project({ kind: "directory", directoryKey: "directory:/repo" }).entries.map(({ row }) => row.id)).toEqual(["remote-root"]);
  expect(child.parentThreadInstanceId).toBeUndefined();
});

it.each([true, false])("nests a handoff from a local creator whose parent is on a peer (peer root mounted: %s)", (mounted) => {
  // A peer's thread handed off to a local Claude thread, which the operator
  // pinned. That thread then handed off a grouped sub-thread. The created
  // thread must stay with its creator, never fall out as an unpinned root
  // under a collapsed Unpinned section.
  const overlays: Record<string, ThreadOverlayState> = {
    "claude:creator": { backend: "claude", threadId: "creator", executionMode: "auto", extraLinkedDirectories: [],
      pinnedRank: "-79872", parentThreadId: "peer-root", parentThreadBackend: "codex", parentThreadInstanceId: "peer" },
    "claude:handoff": { backend: "claude", threadId: "handoff", executionMode: "auto", extraLinkedDirectories: [],
      parentThreadId: "creator", parentThreadBackend: "claude" },
  };
  const provider = (id: string): AppServerThreadSummary => ({ source: "claude", id, title: id, titleSource: "derived",
    createdAt: 1, updatedAt: 1, linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }] });
  const local = materializeNavigationThreads({ firstSnapshot: false, previousKnownThreadKeys: [], overlayByThreadKey: overlays,
    threads: [provider("creator"), provider("handoff"), provider("other")] });
  const peerRoot = thread("peer-root", { pinnedRank: "-80896", federation: {
    ref: { backend: "codex", threadId: "peer-root", target: { scope: "remote", instanceId: "peer" } }, instanceLabel: "Peer",
  } });
  const source = snapshot(local);
  if (mounted) {
    source.threads.push(peerRoot);
    source.directories[0]!.threadKeys.push("remote:peer:codex:peer-root");
  }
  const project = (query: NavigationQueryRequest["query"]) => projectNavigationQuery({ index: source,
    request: { ...request(query), inventory: "viewer" } });
  const unpinned = project({ kind: "directory", directoryKey: "directory:/repo", roots: "unpinned" });
  expect(unpinned.entries.map(({ row }) => row.id)).toEqual(["other"]);
  expect(project({ kind: "directory-index" }).directories?.[0]).toMatchObject({ unpinnedRootCount: 1 });
  expect(project({ kind: "children", parent: { backend: "claude", threadId: "creator" } }).entries)
    .toEqual([expect.objectContaining({
      row: expect.objectContaining({ id: "handoff" }),
      placement: { kind: "child", parent: { backend: "claude", threadId: "creator" } },
    })]);
});

describe("Lens split by root pin", () => {
  const kept = String(-(2 ** 40));
  const source = () => snapshot([
    thread("t1", { pinnedRank: "2048" }),
    thread("t2"),
    thread("t3", { pinnedRank: kept }),
    thread("t4"),
    // Every pin across projects: one with no linked directory, and a peer's
    // thread this viewer pinned (its local rank arrives as `pinnedRank`).
    thread("t5", { pinnedRank: "1024", linkedDirectories: [] }),
    thread("t6", { pinnedRank: "512", federation: {
      ref: { backend: "codex", threadId: "t6", target: { scope: "remote", instanceId: "peer" } }, instanceLabel: "Peer",
    } }),
    // Children follow their roots, newest first, never by their own pin.
    thread("t7", { parentThreadId: "t1" }),
    thread("t8", { parentThreadId: "t2", pinnedRank: "1" }),
    thread("t9", { parentThreadId: "t1", threadStatus: "active" }),
  ]);
  const lens = (roots?: "pinned" | "unpinned", filter?: string) => projectNavigationQuery({
    index: source(),
    request: request({ kind: "lens", lens: "recents", ...(roots ? { roots } : {}), ...(filter ? { filter } : {}) }),
  });

  it("puts every pinned root and its subtree in the pinned bucket, in the global pin order", () => {
    const pinned = lens("pinned");
    expect(pinned.entries.map(({ row }) => row.id)).toEqual(["t3", "t6", "t5", "t1", "t9", "t7"]);
    expect(pinned.entries.filter(({ placement }) => placement.kind === "root").map(({ row }) => row.id))
      .toEqual(["t3", "t6", "t5", "t1"]);
  });

  it("keeps the unpinned bucket in creation order, holding no pinned root", () => {
    expect(lens("unpinned").entries.map(({ row }) => row.id)).toEqual(["t8", "t4", "t2"]);
  });

  it("acknowledges the split with a root count and scopes counts to the bucket", () => {
    const pinned = lens("pinned");
    expect(pinned.collectionSize).toBe(4);
    expect(pinned.counts).toMatchObject({ total: 6, pinned: 4, active: 1 });
    expect(lens("unpinned").collectionSize).toBe(2);
    // An unsplit lens is unchanged: no acknowledgment, whole-owner counts.
    const unsplit = lens();
    expect(unsplit.collectionSize).toBeUndefined();
    expect(unsplit.counts.total).toBe(9);
    expect(unsplit.entries.map(({ row }) => row.id)).toEqual(["t9", "t8", "t7", "t6", "t5", "t4", "t3", "t2", "t1"]);
  });

  it("splits Updated the same way, keeping its list in last-update order", () => {
    // t2 was created early but touched last; Updated lists it first.
    const updated = (roots: "pinned" | "unpinned") => projectNavigationQuery({
      index: snapshot([
        thread("t1", { pinnedRank: "2048", updatedAt: 90 }),
        thread("t2", { updatedAt: 80 }),
        thread("t3", { pinnedRank: kept }),
        thread("t4", { updatedAt: 5 }),
      ]),
      request: request({ kind: "lens", lens: "inbox", roots }),
    });
    // Pins keep their rank, however recently they changed.
    expect(updated("pinned").entries.map(({ row }) => row.id)).toEqual(["t3", "t1"]);
    expect(updated("pinned").collectionSize).toBe(2);
    expect(updated("unpinned").entries.map(({ row }) => row.id)).toEqual(["t2", "t4"]);
  });

  it("applies the lens filter to both buckets", () => {
    expect(lens("pinned", "thread t5").entries.map(({ row }) => row.id)).toEqual(["t5"]);
    expect(lens("pinned", "thread t5").collectionSize).toBe(1);
    expect(lens("unpinned", "thread t5").entries).toEqual([]);
    expect(lens("pinned", "thread t4").entries).toEqual([]);
    expect(lens("pinned", "thread t4").collectionSize).toBe(0);
  });

  it("does not count or filter a landed merged PR as unpushed in Star Map projection", () => {
    const headSha = "66edff9d60c12e26d95e67ac71b9136fa5ce6865";
    const landedThread = thread("t-landed", {
      gitBranch: "feat/squashed",
      prs: [{
        provider: "github.com",
        org: "pwrdrvr",
        repo: "dormer",
        number: 114,
        headRefName: "feat/squashed",
        baseRefName: "main",
        headSha,
        commitShas: [headSha],
        state: "passing",
        checkState: "passing",
        lifecycleState: "merged",
        url: "https://github.com/pwrdrvr/dormer/pull/114",
      }],
      gitWorkingState: {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 4,
        headCommit: headSha,
        baseBranch: "main",
        baseAheadCommitCount: 4,
      },
    });
    const unpushedThread = thread("t-unpushed", {
      gitBranch: "feat/wip",
      gitWorkingState: {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 2,
        headCommit: "b".repeat(40),
        baseBranch: "main",
        baseAheadCommitCount: 2,
      },
    });
    const page = projectNavigationQuery({
      index: snapshot([landedThread, unpushedThread]),
      request: request({
        kind: "star-map",
        filters: { unpushed: "include" },
      }),
    });
    expect(page.entries.map(({ row }) => row.id)).toEqual(["t-unpushed"]);
    expect(page.facets?.matches.unpushed).toBe(1);
  });
});
