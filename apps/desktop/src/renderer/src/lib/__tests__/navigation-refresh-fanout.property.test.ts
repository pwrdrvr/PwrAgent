import { expect, it, vi } from "vitest";
import fc from "fast-check";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryPage, NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import { expandNavigationRemoteOwner } from "@pwragent/shared/navigation-remote-owner";
import { NavigationWindowQueries } from "../navigation-window-queries";

function page(request: NavigationQueryRequest, revision = "0"): NavigationQueryPage {
  const query = request.query;
  const parent = query.kind === "children" ? query.parent : { backend: "codex" as const, threadId: "root" };
  return { protocol: 2, queryKey: JSON.stringify(query), generation: revision, ownerEpoch: "owner", countsRevision: revision,
    coverage: { state: "complete" }, counts: { total: 1, active: 0, unread: 0, review: 0 }, complete: true,
    entries: [{ orderKey: "0", placement: { kind: "child", parent }, row: {
      id: `${parent.threadId}-child`, source: parent.backend, title: revision, titleSource: "explicit",
      ref: { ...parent, threadId: `${parent.threadId}-child` }, rowRevision: revision,
      linkedDirectories: [{ id: parent.threadId, kind: "local", label: parent.threadId, path: `/${parent.threadId}` }],
      inbox: { inInbox: false }, ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown",
    } }],
  };
}

const request = (index: number): NavigationQueryRequest => ({ protocol: 2, consumer: "main-sidebar",
  query: { kind: "children", parent: { backend: "codex", threadId: `parent-${index}` } } });
const event = (index: number, method = "thread/backgroundTasks/updated"): AgentEvent => ({ backend: "codex", notification: {
  method, params: method === "navigation/threadGitWorkingState/updated"
    ? { worktreePath: `/parent-${index}`, state: "clean" } : { threadId: `parent-${index}-child` },
} } as AgentEvent);

async function until(predicate: () => boolean, steps = 500) {
  // The owner and controller use promises only. Advance microtasks, never a
  // wall clock; an unexpected extra read fails with the unsatisfied invariant.
  for (let step = 0; step < steps && !predicate(); step++) await Promise.resolve();
  expect(predicate()).toBe(true);
}
const idle = (queries: NavigationWindowQueries) => [...queries.getSnapshot().resources.values()].every((resource) => !resource.loading);

async function assertRefreshBurst(duplicates: number, changesInFlight: boolean) {
  let revision = 0;
  const replies: Array<() => void> = [];
  const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["group-0", request(0)]]));
    await until(() => idle(queries));
    read.mockClear();
    read.mockImplementation((sent) => {
      const snapshot = page(sent, String(revision));
      return new Promise((resolve) => replies.push(() => resolve(snapshot)));
    });
    const first = queries.refresh();
    await until(() => replies.length === 1);
    const waiters = [first];
    for (let count = 0; count < duplicates; count++) {
      if (changesInFlight) {
        revision += 1;
        queries.invalidate(undefined, undefined, event(0));
      }
      waiters.push(queries.refresh());
    }
    let finished = false;
    void Promise.all(waiters).then(() => { finished = true; });
    const expectedReads = changesInFlight ? 2 : 1;
    for (let count = 0; count < expectedReads; count++) {
      await until(() => replies.length === 1);
      expect(finished).toBe(false);
      replies.shift()!();
    }
    await until(() => finished || read.mock.calls.length > expectedReads);
    expect(read).toHaveBeenCalledTimes(expectedReads);
    expect(finished).toBe(true);
    expect(queries.getSnapshot().resources.get("group-0")?.state.page?.countsRevision).toBe(String(revision));
  } finally {
    queries.dispose();
    replies.splice(0).forEach((resolve) => resolve());
  }
}

it("joins a second refresh to the in-flight read when the owner has not changed", async () => {
  await assertRefreshBurst(1, false);
});

it("shares at most one replacement among refresh callers when the owner changes in flight", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 64 }), fc.boolean(), assertRefreshBurst), {
    numRuns: 20, examples: [[4, false], [8, false], [16, false], [4, true], [8, true], [16, true]],
  });
});

it("keeps a completed page covered while another page holds the window refresh open", async () => {
  const gate = Promise.withResolvers<void>();
  const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const owners = [{ scope: "local" as const }];
  try {
    queries.setDemand(new Map([["slow", request(0)], ["fast", request(1)]]));
    await until(() => idle(queries));
    read.mockClear();
    read.mockImplementationOnce(async (sent) => { await gate.promise; return page(sent); });
    const first = queries.refresh(undefined, owners);
    await until(() => read.mock.calls.length === 2);
    // The slow page holds the batch open until its window ends.
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("fast")!.loading).toBe(false));
    const duplicate = queries.refresh(undefined, [{ scope: "local" }]);
    gate.resolve();
    await Promise.all([first, duplicate]);
    expect(read).toHaveBeenCalledTimes(2);
    await queries.refresh(undefined, owners);
    expect(read).toHaveBeenCalledTimes(4);
  } finally { gate.resolve(); queries.dispose(); }
});

it("refreshes a completed page invalidated during the rest of its window refresh", async () => {
  const gate = Promise.withResolvers<void>();
  const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["slow", request(0)], ["fast", request(1)]]));
    await until(() => idle(queries));
    read.mockClear();
    read.mockImplementationOnce(async (sent) => { await gate.promise; return page(sent); });
    const first = queries.refresh();
    await until(() => read.mock.calls.length === 2);
    // The slow page holds the batch open until its window ends.
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("fast")!.loading).toBe(false));
    read.mockImplementation(async (sent) => page(sent, "changed"));
    queries.invalidate("fast", undefined, event(1));
    const changed = queries.refresh();
    await vi.waitFor(() => expect(queries.getSnapshot().resources.get("fast")!.state.page?.countsRevision).toBe("changed"));
    gate.resolve();
    await Promise.all([first, changed]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(queries.getSnapshot().resources.get("slow")!.state.page?.countsRevision).toBe("0");
  } finally { gate.resolve(); queries.dispose(); }
});

it("shares completion across owner changes that each overtake a dispatched refresh", async () => {
  async function observe(changes: number) {
    const replies: Array<() => void> = [];
    let revision = 0;
    let settled = 0;
    const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    const liveChecks = vi.spyOn(queries as unknown as { isCurrent: (resource: unknown) => boolean }, "isCurrent");
    const waiters: Promise<void>[] = [];
    const refresh = () => waiters.push(queries.refresh(undefined, undefined, true).then(() => { settled++; }));
    try {
      queries.setDemand(new Map([["group-0", request(0)]]));
      await until(() => idle(queries));
      liveChecks.mockClear();
      read.mockClear();
      read.mockImplementation((sent) => {
        const snapshot = page(sent, String(revision));
        return new Promise((resolve) => replies.push(() => resolve(snapshot)));
      });
      queries.invalidate("group-0");
      refresh();
      for (let i = 0; i < changes; i++) {
        await until(() => replies.length === 1);
        revision++;
        queries.invalidate(undefined, undefined, event(0));
        refresh();
        expect(settled).toBe(0);
        replies.shift()!();
      }
      await until(() => replies.length === 1);
      expect(settled).toBe(0);
      replies.shift()!();
      await Promise.all(waiters);
      expect(settled).toBe(changes + 1);
      expect(read).toHaveBeenCalledTimes(changes + 1);
      expect(queries.getSnapshot().resources.get("group-0")?.state.page?.countsRevision).toBe(String(revision));
      return liveChecks.mock.calls.length;
    } finally { queries.dispose(); replies.splice(0).forEach((resolve) => resolve()); }
  }

  // Doubling separately dispatched replacements doubles lifecycle work, not
  // the number of callers independently following the entire read chain.
  const first = await observe(16);
  expect(await observe(32)).toBeLessThanOrEqual(2 * first);
});

it("row-only bursts obey complete child membership even while metadata is stale or refreshing", async () => {
  // Specification: without a membership change, the owner's complete child
  // set remains the exclusion oracle throughout any ordering of row events.
  await fc.assert(fc.asyncProperty(
    fc.array(fc.record({ group: fc.integer({ min: 0, max: 7 }), git: fc.boolean() }), { minLength: 2, maxLength: 20 }),
    async (changes) => {
      const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
      const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
      queries.setDemand(new Map(Array.from({ length: 8 }, (_, i) => [`group-${i}`, request(i)])));
      try {
        await until(() => idle(queries));
        read.mockClear();
        for (const change of changes) queries.invalidate(undefined, undefined,
          event(change.group, change.git ? "navigation/threadGitWorkingState/updated" : "thread/backgroundTasks/updated"));
        await queries.refresh(undefined, undefined, true);
        const affected = [...new Set(changes.map((change) => change.group))].sort();
        const actual = read.mock.calls.map(([sent]) => sent.query.kind === "children" ? Number(sent.query.parent.threadId.slice(7)) : -1).sort();
        expect(actual).toEqual(affected);
      } finally { queries.dispose(); }
    },
  ), { numRuns: 25 });
});

it("an unrelated row event cannot fence an in-flight metadata-only child read", async () => {
  let finish!: (value: NavigationQueryPage) => void;
  const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["group-0", request(0)]]));
  try {
    await until(() => idle(queries));
    read.mockClear();
    read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    queries.invalidate(undefined, undefined, event(0));
    const refreshing = queries.refresh(undefined, undefined, true);
    await until(() => read.mock.calls.length === 1);
    queries.invalidate(undefined, undefined, event(1));
    finish(page(request(0), "fresh"));
    await refreshing;
    expect(read).toHaveBeenCalledTimes(1);
    expect(queries.getSnapshot().resources.get("group-0")?.state.page?.countsRevision).toBe("fresh");
  } finally { queries.dispose(); }
});

async function checkTurnStartFanout(params: { starts: number[]; trays: number; partial?: boolean; indexOmitsProject?: boolean }) {
  const { starts, trays, partial, indexOmitsProject } = params;
  const directoryKey = "directory:/project";
  const groupIds = Array.from({ length: trays }, (_, i) => `parent-${i}`);
  const identities = groupIds.flatMap((parent) => [parent, `${parent}-child`]);
  const descriptor = { key: directoryKey, kind: "directory" as const, label: "Project",
    counts: { total: identities.length, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0, unpinnedRootCount: trays, launchpadPresent: false };
  const active = new Set<number>();
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const response = page(sent);
    const selectionDirectory = { ...descriptor, counts: { ...descriptor.counts, active: active.size } };
    if (sent.query.kind === "directory-index") return { ...response, entries: [], directories: indexOmitsProject ? [] : [selectionDirectory] };
    if (sent.query.kind !== "children") throw new Error("Expected a child query.");
    response.entries[0]!.row.threadStatus = active.has(groupIds.indexOf(sent.query.parent.threadId)) ? "active" : "idle";
    return { ...response, selectionDirectory, metadataDependencies: { version: 1 as const, prKeys: [],
      threadKeys: identities.map((id) => JSON.stringify([null, "codex", id])) },
      ...(partial ? { complete: false, nextCursor: "next" } : {}) };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const tray = (i: number): NavigationQueryRequest => ({ ...request(i), inventory: "viewer",
    query: { kind: "children", directoryKey, parent: { backend: "codex", threadId: `parent-${i}` } } });
  try {
    queries.setDemand(new Map([
      ["directory-index", { ...request(0), inventory: "viewer", query: { kind: "directory-index" } }] as const,
      ...groupIds.map((_, i) => [`tray-${i}`, tray(i)] as const),
    ]));
    await until(() => idle(queries));
    read.mockClear();
    for (const index of starts) {
      active.add(index);
      queries.invalidate(undefined, undefined, { ...event(index, "turn/started"),
        navigationDirectoryScope: { version: 1, directoryKeys: [directoryKey] } });
    }
    await queries.refresh(undefined, undefined, true);
    const expected = groupIds.flatMap((_, index) => partial || indexOmitsProject || active.has(index) ? [tray(index).query] : []);
    expect(read.mock.calls.map(([sent]) => sent.query)).toEqual([{ kind: "directory-index" }, ...expected]);
    const resources = queries.getSnapshot().resources;
    if (!indexOmitsProject) expect(resources.get("directory-index")?.state.page?.directories?.[0]?.counts.active).toBe(active.size);
    for (const index of active) expect(resources.get(`tray-${index}`)?.state.page?.entries[0]?.row.threadStatus).toBe("active");
  } finally { queries.dispose(); }
}

it("refreshes the project descriptor once when an existing turn starts in a complete tray", () =>
  checkTurnStartFanout({ trays: 2, starts: [0] }));

it("scopes batched turn starts only when tray membership and the project descriptor are available", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 8 }), fc.array(fc.nat(20), { minLength: 1, maxLength: 8 }),
    fc.boolean(), fc.boolean(), (trays, starts, partial, indexOmitsProject) =>
      checkTurnStartFanout({ trays, starts: starts.map((i) => i % trays), partial, indexOmitsProject })), { numRuns: 12 });
});

it("queued demand consumes all events before dispatch without issuing a doomed page first", async () => {
  const finishes: Array<() => void> = [];
  const read = vi.fn((sent: NavigationQueryRequest) => new Promise<NavigationQueryPage>((resolve) => {
    finishes.push(() => resolve(page(sent)));
  }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map(Array.from({ length: 12 }, (_, i) => [`group-${i}`, request(i)])));
  try {
    await until(() => read.mock.calls.length === 4);
    queries.invalidate();
    const refreshed = queries.refresh(undefined, undefined, true);
    for (let wave = 0; wave < 20 && !idle(queries); wave++) {
      const completing = finishes.splice(0);
      completing.forEach((finish) => finish());
      for (let step = 0; step < 30; step++) await Promise.resolve();
    }
    await refreshed;
    expect(read).toHaveBeenCalledTimes(16); // four dispatched reads fenced, eight queued reads already fresh
  } finally { queries.dispose(); finishes.forEach((finish) => finish()); }
});

it("sizes each immutable transport page once and never serializes unrelated retained pages again", async () => {
  const encode = vi.spyOn(TextEncoder.prototype, "encode");
  const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map(Array.from({ length: 32 }, (_, i) => [`group-${i}`, request(i)])));
    await until(() => idle(queries));
    const pageSizes = () => encode.mock.calls.filter(([text]) => text?.startsWith('{"protocol":2,"queryKey":')).length;
    expect(pageSizes()).toBe(32);
    encode.mockClear();
    queries.invalidate("group-0");
    await queries.refresh(undefined, undefined, true);
    expect(pageSizes()).toBe(1);
  } finally { queries.dispose(); encode.mockRestore(); }
});

it.each([["x", 235_000], ["é", 240_000], ["😀", 245_000]] as const)(
  "admits exactly the pages allowed by the UTF-8 retained-byte oracle for %s at %i bytes",
  async (glyph, size) => {
    const title = glyph.repeat(Math.floor(size / Buffer.byteLength(glyph, "utf8")));
    const accepted: NavigationQueryPage[] = [];
    let bytes = 0;
    const read = async (sent: NavigationQueryRequest) => {
      const response = page(sent);
      response.entries[0]!.row.title = title;
      const exact = Buffer.byteLength(JSON.stringify(response), "utf8");
      if (bytes + exact <= 8 * 1024 * 1024) { accepted.push(response); bytes += exact; }
      return response;
    };
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    queries.setDemand(new Map(Array.from({ length: 38 }, (_, i) => [`group-${i}`, request(i)])));
    try {
      await until(() => idle(queries));
      const resources = [...queries.getSnapshot().resources.values()];
      expect(resources.flatMap((resource) => resource.state.page ? [resource.state.page] : [])).toEqual(accepted);
      expect(resources.filter((resource) => resource.state.error?.includes("retained-page budget"))).toHaveLength(38 - accepted.length);
    } finally { queries.dispose(); }
  },
);

it("retains visible viewer rows before owner proofs and refreshes every tray whose proof was evicted", async () => {
  const trays = 40;
  const bytesPerPage = Math.floor(8 * 1024 * 1024 / trays);
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const response = page(sent);
    const child = response.entries[0]!.row;
    child.title += "x".repeat(bytesPerPage - Buffer.byteLength(JSON.stringify(response)));
    response.viewerRowOwners = ["mounted-owner"];
    return response;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const demand = new Map(Array.from({ length: trays }, (_, i) => [`tray-${i}`, { ...request(i), inventory: "viewer" as const }]));
  const birth: AgentEvent = { backend: "codex", federationTarget: { scope: "remote", instanceId: "absent-owner" },
    notification: { method: "thread/started", params: { threadId: "new-child" } } };
  try {
    queries.setDemand(new Map([...demand].slice(0, -1)));
    await until(() => idle(queries));
    read.mockClear();
    queries.invalidate(undefined, undefined, birth);
    await queries.refresh(undefined, undefined, true);
    expect(read).not.toHaveBeenCalled();

    queries.setDemand(demand);
    await until(() => idle(queries));
    const resources = [...queries.getSnapshot().resources.values()];
    expect(resources.filter((resource) => resource.state.page?.entries.length === 1)).toHaveLength(trays);
    read.mockClear();
    queries.invalidate(undefined, undefined, birth);
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(trays);
  } finally { queries.dispose(); }
});

it("evicts directory Git proofs before mount proofs when visible pages fill the window", async () => {
  const trays = 40;
  const bytesPerPage = Math.floor(8 * 1024 * 1024 / trays);
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const response = { ...page(sent), viewerRowOwners: [] };
    response.entries[0]!.row.title += "x".repeat(bytesPerPage - Buffer.byteLength(JSON.stringify(response)));
    return { ...response, directoryGitProof: { version: 1 as const, directories: [] } };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const demand = new Map(Array.from({ length: trays }, (_, i) => [String(i), { ...request(i), inventory: "viewer" as const }]));
  try {
    queries.setDemand(demand);
    await until(() => idle(queries));
    expect([...queries.getSnapshot().resources.values()].filter((resource) => resource.state.page)).toHaveLength(trays);
    const notification = { method: "navigation/invalidated" as const, params: { sourceMethod: "navigation/directoryGitStatus/updated",
      directoryKey: "/directory", directoryGitRevisions: { version: 1 as const, repository: "a".repeat(43), descriptor: "b".repeat(43) } } };
    read.mockClear();
    queries.invalidate(undefined, undefined, { backend: "codex", federationTarget: { scope: "remote", instanceId: "absent" }, notification });
    await queries.refresh(undefined, undefined, true);
    expect(read).not.toHaveBeenCalled();
    queries.invalidate(undefined, undefined, { backend: "codex", notification });
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(trays);
  } finally { queries.dispose(); }
});

it.each([true, false])("preserves mounted and direct reads for a peer Git notice without a key (revisions=%s)", async (validRevisions) => {
  const federationTarget = { scope: "remote" as const, instanceId: "mounted-owner" };
  const read = vi.fn(async (sent: NavigationQueryRequest) => ({ ...page(sent), viewerRowOwners: [federationTarget.instanceId],
    directoryGitProof: { version: 1 as const, directories: [] } }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const mounted = { ...request(0), inventory: "viewer" as const };
  const direct = { ...request(1), federationTarget };
  const selected = { ...mounted, query: { kind: "exact", resolveFromOwners: true,
    identities: [{ backend: "codex", threadId: "selected", ownerInstanceId: federationTarget.instanceId }] } } satisfies NavigationQueryRequest;
  try {
    queries.setDemand(new Map<string, NavigationQueryRequest>([["mounted", mounted], ["direct", direct], ["selected", selected]]));
    await until(() => idle(queries));
    read.mockClear();
    // Federation strips an overlong identity, leaving its revision hashes.
    queries.invalidate(undefined, undefined, { backend: "codex", federationTarget, notification: { method: "navigation/invalidated",
      params: { sourceMethod: "navigation/directoryGitStatus/updated",
        ...(validRevisions ? { directoryGitRevisions: { version: 1, repository: "a".repeat(43), descriptor: "b".repeat(43) } } : {}) } } });
    await queries.refresh(undefined, undefined, true);
    expect(read.mock.calls.map(([sent]) => sent.query))
      .toEqual(validRevisions ? [direct.query, selected.query] : [mounted.query, direct.query, selected.query]);
  } finally { queries.dispose(); }
});

it("requires the entire reconciled Git delta before excluding a page", async () => {
  const revisions = { version: 1 as const, repository: "a".repeat(43), descriptor: "b".repeat(43) };
  const read = vi.fn(async (sent: NavigationQueryRequest) => ({ ...page(sent),
    directoryGitProof: { version: 1 as const, directories: [["second", "c".repeat(43)] as const] } }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const first = { key: "first", revisions };
  const second = { key: "second", revisions };
  const unrelated = { key: "other", revisions };
  try {
    queries.setDemand(new Map([["children", request(0)]]));
    await until(() => idle(queries));
    const check = async (directoryGitChanges: typeof first[], expected: number) => {
      read.mockClear();
      queries.invalidate(undefined, undefined, { backend: "codex", notification: { method: "navigation/invalidated",
        params: { sourceMethod: "navigation/liveIndex/reconciled", directoryGitBackend: "all", directoryGitChanges } } });
      await queries.refresh(undefined, undefined, true);
      expect(read).toHaveBeenCalledTimes(expected);
    };
    await check([first, unrelated], 0);
    await check([first, second], 1);
    await check([first, { key: "other", revisions: { ...revisions, descriptor: "" } }], 1);
    await check([first, first], 1);
    await check([], 1);
    await check(Array.from({ length: 101 }, (_, i) => ({ key: String(i), revisions })), 1);
    await check(Array.from({ length: 10 }, (_, i) => ({ key: String(i) + "界".repeat(600), revisions })), 1);
  } finally { queries.dispose(); }
});

it.each([257, 1_024])("uses settled directory Git proofs for a %i-character notice key", async (length) => {
  const read = vi.fn(async (sent: NavigationQueryRequest) => ({ ...page(sent),
    ...(sent.query.kind === "children" && sent.query.parent.threadId === "parent-0"
      ? { directoryGitProof: { version: 1 as const, directories: [] } } : {}) }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const prefix = "directory:/";
  const directoryKey = prefix + "x".repeat(length - prefix.length);
  try {
    queries.setDemand(new Map([["unrelated", request(0)], ["unproven", request(1)]]));
    await until(() => idle(queries));
    read.mockClear();
    queries.invalidate(undefined, undefined, { backend: "codex", notification: { method: "navigation/invalidated",
      params: { sourceMethod: "navigation/directoryGitStatus/updated", directoryKey,
        directoryGitRevisions: { version: 1, repository: "a".repeat(43), descriptor: "b".repeat(43) } } } });
    await queries.refresh(undefined, undefined, true);
    expect(read.mock.calls.map(([sent]) => sent.query)).toEqual([request(1).query]);
  } finally { queries.dispose(); }
});

it.each([
  ["covered", 1], ["unrelated", 1], ["old revision", 2], ["missing proof", 2], ["invalid proof", 2],
  ["membership change", 2], ["different notices", 2], ["long key", 2], ["federated", 1],
] as const)("settles directory Git notices against the in-flight owner proof (%s)", async (mode, expectedReads) => {
  const key = mode === "long key" ? `directory:/${"x".repeat(257)}` : "directory:/changed";
  const repository = "a".repeat(43);
  const descriptor = "b".repeat(43);
  const federationTarget = mode === "federated" ? { scope: "remote" as const, instanceId: "peer" } : undefined;
  const reply = Promise.withResolvers<void>();
  let revision = "initial";
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const response = page(sent, revision);
    if (revision !== "refresh") return response;
    await reply.promise;
    if (mode === "missing proof") return response;
    const directories = mode === "unrelated" || mode === "long key" ? [] : [[key, mode === "old revision" ? "c".repeat(43)
      : mode === "invalid proof" ? "invalid" : repository] as const];
    return { ...response, directoryGitProof: { version: 1 as const, directories } };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["children", { ...request(0), federationTarget }]]));
    await until(() => idle(queries));
    read.mockClear();
    revision = "refresh";
    const refresh = queries.refresh();
    await until(() => read.mock.calls.length === 1);
    const rawNotice: AgentEvent["notification"] = {
      method: "navigation/directoryGitStatus/updated", params: { directoryKey: key, fetchedAt: 1,
        gitStatus: { currentBranch: "new" }, directoryGitRevisions: { version: 1, repository, descriptor } },
    };
    const notification: AgentEvent["notification"] = federationTarget ? { method: "navigation/invalidated", params: {
      sourceMethod: rawNotice.method, directoryKey: key, directoryGitRevisions: rawNotice.params.directoryGitRevisions,
    } } : rawNotice;
    const invalidate = (notification: AgentEvent["notification"]) =>
      queries.invalidate(undefined, undefined, { backend: "codex", federationTarget, notification });
    invalidate(notification);
    invalidate(mode === "membership change" ? { method: "thread/parent/set", params: { threadId: "child", parentThreadId: "parent-0" } }
      : mode === "different notices" ? { ...rawNotice, params: { ...rawNotice.params, directoryKey: "directory:/other" } } : notification);
    const drain = queries.refresh(undefined, undefined, true);
    revision = "replacement";
    reply.resolve();
    await Promise.all([refresh, drain]);
    expect({ reads: read.mock.calls.length, revision: queries.getSnapshot().resources.get("children")?.state.page?.countsRevision })
      .toEqual({ reads: expectedReads, revision: expectedReads === 1 ? "refresh" : "replacement" });
  } finally { reply.resolve(); queries.dispose(); }
});

it("retains a newly arriving pin's row update during a deferred Git replacement", async () => {
  const metadata = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<void>();
  const pin = { backend: "codex" as const, threadId: "incoming", ownerInstanceId: "peer" };
  const key = "directory:/checkout";
  let title = "before";
  const read = vi.fn(async (sent: NavigationQueryRequest) => {
    const response = page(sent, title);
    if (title === "metadata") await metadata.promise;
    else if (title !== "before") {
      const entry = response.entries[0]!;
      response.entries.push({ ...entry, orderKey: "1", row: { ...entry.row, id: pin.threadId, ref: pin } });
      response.counts.total++;
      if (title === "arrived") await replacement.promise;
    }
    return response;
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["tray", { ...request(0), inventory: "viewer", query: { kind: "children", directoryKey: key,
      parent: { backend: "codex", threadId: "parent-0" } } }]]));
    await until(() => idle(queries));
    read.mockClear();
    title = "metadata";
    queries.invalidate(undefined, undefined, event(0));
    const refreshing = queries.refresh(undefined, undefined, true);
    await until(() => read.mock.calls.length === 1);
    queries.invalidate(undefined, undefined, { backend: "codex", notification: { method: "navigation/invalidated",
      params: { sourceMethod: "navigation/liveIndex/reconciled", directoryGitBackend: "all",
        directoryGitChanges: [{ key, revisions: { version: 1, repository: "a".repeat(43), descriptor: "b".repeat(43) } }] } } });
    const drain = queries.refresh(undefined, undefined, true);
    title = "arrived";
    metadata.resolve();
    await until(() => read.mock.calls.length === 2);
    // The owner has already captured the new membership, but its reply is still in transit.
    title = "renamed";
    queries.invalidate(undefined, undefined, { backend: "codex", notification: { method: "navigation/remoteThreadPins/changed",
      params: { instanceId: "peer", rowChanges: [pin] } } });
    replacement.resolve();
    await Promise.all([refreshing, drain, queries.refresh(undefined, undefined, true)]);
    const entries = queries.getSnapshot().resources.get("tray")?.state.page?.entries;
    expect(entries?.find(({ row }) => row.id === pin.threadId)?.row.title).toBe("renamed");
    expect(read).toHaveBeenCalledTimes(3);
  } finally { metadata.resolve(); replacement.resolve(); queries.dispose(); }
});

it("admits remote rows independently of optional proof volume and still refreshes off-page counts", async () => {
  // Each tray carries a complete dependency set for the same directory-wide
  // descriptor. Those optional bytes must yield to visible rows in the view.
  await fc.assert(fc.asyncProperty(fc.integer({ min: 150, max: 162 }), fc.boolean(), async (trays, reverse) => {
    const target = { scope: "remote" as const, instanceId: "remote" };
    const members = (group: number) => Array.from({ length: 500 }, (_, index) =>
      `00000000-0000-4000-800${group}-${String(index).padStart(12, "0")}`);
    const ownerMembers = [members(0), members(1)];
    const demand = new Map<string, NavigationQueryRequest>(Array.from({ length: trays * 2 }, (_, index) => {
      const group = index % 2;
      const query = { kind: "children" as const, directoryKey: `directory:${group}`,
        parent: { backend: "codex" as const, threadId: ownerMembers[group]![index >> 1]!, ownerInstanceId: target.instanceId } };
      return [`tray-${index}`, { ...request(index), inventory: "owner" as const, federationTarget: target, query }] as const;
    }));
    const ordered = new Map(reverse ? [...demand].reverse() : demand);
    let seen = false;
    let rowBytes = 0;
    let fullBytes = 0;
    const read = async (sent: NavigationQueryRequest) => {
      const response = page(sent);
      if (sent.query.kind !== "children" || !sent.query.directoryKey) {
        response.entries[0]!.row.title = "x".repeat(180_000);
        return expandNavigationRemoteOwner({ ...response, remoteOwner: { instanceId: target.instanceId, instanceLabel: "Owner" } });
      }
      const group = sent.query.directoryKey === "directory:0" ? 0 : 1;
      const childId = ownerMembers[group]![trays + Number(sent.query.parent.threadId.slice(-12))]!;
      const child = response.entries[0]!.row;
      child.id = childId;
      child.ref = { backend: "codex", threadId: childId };
      response.selectionDirectory = { key: sent.query.directoryKey, kind: "directory", label: `Project ${group}`,
        counts: { total: 500, active: 0, unread: seen && group === 0 ? 0 : 1, review: 0 },
        pinnedRootCount: 0, unpinnedRootCount: trays, launchpadPresent: false };
      rowBytes += Buffer.byteLength(JSON.stringify(response));
      response.metadataDependencies = { version: 1, prKeys: [], threadKeys: ownerMembers[group]!.map((id) =>
        JSON.stringify([null, "codex", id])), workingStatePaths: [`/${response.entries[0]!.row.id}`] };
      fullBytes += Buffer.byteLength(JSON.stringify(response));
      return expandNavigationRemoteOwner({ ...response, remoteOwner: { instanceId: target.instanceId, instanceLabel: "Owner" } });
    };
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    try {
      queries.setDemand(ordered);
      await until(() => idle(queries), 4_000);
      expect(rowBytes + 200_000).toBeLessThan(8 * 1024 * 1024);
      expect(fullBytes).toBeGreaterThan(8 * 1024 * 1024);
      const settled = queries.getSnapshot().resources;
      expect([...settled.values()].filter((resource) => resource.state.page)).toHaveLength(trays * 2);
      queries.setDemand(new Map([...ordered, ["large-row", { ...request(0), inventory: "owner", federationTarget: target }]]));
      await until(() => idle(queries));
      expect(queries.getSnapshot().resources.get("large-row")?.state.page?.entries).toHaveLength(1);
      for (const [id, resource] of settled) expect(queries.getSnapshot().resources.get(id)).toBe(resource);

      seen = true;
      queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target, notification: {
        method: "navigation/thread/seen", params: { threadId: ownerMembers[0]!.at(-1)!, seenUpdatedAt: 1 },
      } });
      await queries.refresh(undefined, [target], true);
      for (const [id, resource] of queries.getSnapshot().resources) {
        expect(resource.state.error).toBeUndefined();
        const directory = resource.state.page?.selectionDirectory;
        if (id !== "large-row") expect(directory?.counts.unread).toBe(directory?.key === "directory:0" ? 0 : 1);
      }
    } finally { queries.dispose(); }
  }), { numRuns: 5 });
});

it("matches the owner revision oracle across generated event, timer and response orderings", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    kind: fc.constantFrom("event", "response", "timer"), group: fc.integer({ min: 0, max: 7 }),
  }), { minLength: 1, maxLength: 40 }), async (operations) => {
    const revisions = Array.from({ length: 8 }, () => 0);
    const observations = new Set<string>();
    const replies: Array<() => void> = [];
    let gated = false;
    const read = async (sent: NavigationQueryRequest) => {
      const group = sent.query.kind === "children" ? Number(sent.query.parent.threadId.slice(7)) : -1;
      const observed = revisions[group]!;
      const snapshot = page(sent, String(observed));
      if (gated) {
        // Model budget: each resource observes a given owner generation at
        // most once, regardless of timer and completion interleavings.
        const key = `${group}:${observed}`;
        expect(observations.has(key)).toBe(false);
        observations.add(key);
        await new Promise<void>((resolve) => replies.push(resolve));
      }
      return snapshot;
    };
    const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
    queries.setDemand(new Map(Array.from({ length: 8 }, (_, i) => [`group-${i}`, request(i)])));
    const advance = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    const assertOwner = () => {
      for (const [id, resource] of queries.getSnapshot().resources) {
        if (resource.state.stale) continue;
        const group = Number(id.slice(6));
        expect(resource.state.page?.countsRevision).toBe(String(revisions[group]));
      }
    };
    try {
      await until(() => idle(queries));
      gated = true;
      for (const operation of operations) {
        if (operation.kind === "event") {
          revisions[operation.group]! += 1;
          queries.invalidate(undefined, undefined, event(operation.group));
          void queries.refresh(undefined, undefined, true);
        } else if (operation.kind === "response" && replies.length) {
          replies.splice(operation.group % replies.length, 1)[0]!();
        } else {
          void queries.refresh(undefined, undefined, true);
        }
        await advance();
        assertOwner();
      }
      for (let step = 0; step < 100 && !idle(queries); step++) {
        replies.splice(0).forEach((reply) => reply());
        await advance();
        assertOwner();
      }
      expect(idle(queries)).toBe(true);
      assertOwner();
      expect([...queries.getSnapshot().resources.values()].every((resource) => !resource.state.stale && !resource.state.error)).toBe(true);
    } finally { queries.dispose(); replies.splice(0).forEach((reply) => reply()); }
  }), { numRuns: 25 });
});

it("does not narrow discovery during an unscoped refresh, and Git paths cross backend boundaries only within their owner", async () => {
  let finish!: (value: NavigationQueryPage) => void;
  const read = vi.fn(async (sent: NavigationQueryRequest) => page(sent));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  queries.setDemand(new Map([["group-0", request(0)]]));
  try {
    await until(() => idle(queries));
    read.mockClear();
    queries.invalidate(undefined, undefined, { ...event(0, "navigation/threadGitWorkingState/updated"), backend: "claude" });
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockClear();
    read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const refreshing = queries.refresh();
    await until(() => read.mock.calls.length === 1);
    queries.invalidate(undefined, undefined, event(1));
    finish(page(request(0), "old"));
    await refreshing;
    expect(read).toHaveBeenCalledTimes(2);
    expect(queries.getSnapshot().resources.get("group-0")?.state.page?.countsRevision).toBe("0");
  } finally { queries.dispose(); }
});

it.each(["legacy notice", "failed read", "stream gap", "reopen"])("recovers a pending relationship refresh after a %s", async (scenario) => {
  const target = { scope: "remote", instanceId: "owner" } as const;
  const remoteRequest: NavigationQueryRequest = { ...request(0), inventory: "owner", federationTarget: target };
  const ownerPage = (revision: string) => expandNavigationRemoteOwner({ ...page(remoteRequest, revision),
    remoteOwner: { instanceId: target.instanceId, instanceLabel: "Owner" } });
  const read = vi.fn(async () => ownerPage("initial"));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  let finish: () => void = () => undefined;
  try {
    queries.setDemand(new Map([["group-0", remoteRequest]]));
    await until(() => idle(queries));
    read.mockClear();
    read.mockImplementation(async () => ownerPage("recovered"));
    read.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => scenario === "failed read" ? reject(new Error("owner request dropped")) : resolve(ownerPage("overtaken"));
    }));
    const notice = (sourceMethod: string, extra?: { worktreePath: string }): AgentEvent => ({ backend: "codex", federationTarget: target,
      notification: { method: "navigation/invalidated", params: { sourceMethod, ...extra } } });
    queries.invalidate(undefined, [target], notice("navigation/threadDirectories/updated"));
    const refreshing = queries.refresh(undefined, [target], true);
    await until(() => read.mock.calls.length === 1);
    queries.invalidate(undefined, [target], notice("navigation/threadGitWorkingState/updated",
      scenario === "legacy notice" ? undefined : { worktreePath: "/unrelated" }));
    if (scenario === "stream gap") queries.invalidate(undefined, [target], { backend: "codex", federationTarget: target,
      notification: { method: "federation/eventStream/changed", params: { instanceId: target.instanceId, epoch: "reconnected" } } });
    if (scenario === "reopen") {
      queries.setVisible(false);
      queries.setVisible(true);
    }
    finish();
    await refreshing;
    await until(() => idle(queries));
    expect(read).toHaveBeenCalledTimes(2);
    expect(queries.getSnapshot().resources.get("group-0")?.state).toMatchObject({ page: { countsRevision: "recovered" }, stale: false });
  } finally { finish(); queries.dispose(); }
});

it("excludes cross-project row events from a partial scoped tray even without childRowDependencies", async () => {
  const directoryKey = "directory:/project-a";
  const otherKey = "directory:/project-b";
  const trayRequest: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 10,
    query: { kind: "children", directoryKey, parent: { backend: "codex", threadId: "parent-0" } } };
  const read = vi.fn(async (sent: NavigationQueryRequest) => ({ ...page(sent), complete: false, nextCursor: "next" }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["tray", trayRequest]]));
    await until(() => idle(queries));
    read.mockClear();
    queries.invalidate(undefined, undefined, { backend: "codex",
      navigationDirectoryScope: { version: 1, directoryKeys: [otherKey] },
      notification: { method: "thread/status/changed", params: { threadId: "other-thread" } } } as AgentEvent);
    await queries.refresh(undefined, undefined, true);
    expect(read).not.toHaveBeenCalled();
  } finally { queries.dispose(); }
});

it("tracks loadingMore only for explicit loadMore/restart calls and never for background refreshes", async () => {
  const replies: Array<(value: NavigationQueryPage) => void> = [];
  const trayRequest: NavigationQueryRequest = { ...request(0), pageSize: 1 };
  const partialPage = (revision: string, complete = false): NavigationQueryPage => ({
    ...page(trayRequest, revision), complete, ...(complete ? {} : { nextCursor: `cursor-${revision}` }),
  });
  const read = vi.fn((_sent: NavigationQueryRequest) => new Promise<NavigationQueryPage>((resolve) => replies.push(resolve)));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["tray", trayRequest]]));
    await until(() => replies.length === 1);
    expect(queries.getSnapshot().resources.get("tray")?.loading).toBe(true);
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBeFalsy();
    replies.shift()!(partialPage("0"));
    await until(() => idle(queries));

    // Background refresh sets loading, never loadingMore.
    queries.invalidate("tray");
    const bgRefresh = queries.refresh(undefined, undefined, true);
    await until(() => replies.length === 1);
    expect(queries.getSnapshot().resources.get("tray")?.loading).toBe(true);
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBeFalsy();

    // Clicking Load more while a background refresh is in flight immediately
    // sets loadingMore and deduplicates a second click.
    const firstClick = queries.loadMore("tray");
    const secondClick = queries.loadMore("tray");
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBe(true);
    replies.shift()!(partialPage("1"));
    await until(() => replies.length === 1);
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBe(true);
    replies.shift()!({ ...partialPage("1", true), entries: [{ ...page(trayRequest, "1").entries[0]!, orderKey: "1",
      row: { ...page(trayRequest, "1").entries[0]!.row, id: "parent-0-child-2",
        ref: { backend: "codex", threadId: "parent-0-child-2" } } }] });
    await Promise.all([bgRefresh, firstClick, secondClick]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(queries.getSnapshot().resources.get("tray")?.loading).toBe(false);
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBeFalsy();

    // Restart also marks loadingMore while in flight.
    const restarting = queries.restart("tray");
    await until(() => replies.length === 1);
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBe(true);
    replies.shift()!(partialPage("2"));
    await restarting;
    expect(queries.getSnapshot().resources.get("tray")?.loadingMore).toBeFalsy();
  } finally { queries.dispose(); replies.splice(0).forEach((resolve) => resolve(partialPage("end", true))); }
});

it("scopes activeExplicitPaging across lens switches, visibility toggles, and loadMore vs restart", async () => {
  const replies: Array<{ sent: NavigationQueryRequest; resolve: (value: NavigationQueryPage) => void }> = [];
  const makePage = (sent: NavigationQueryRequest, revision: string, complete = false): NavigationQueryPage => ({
    ...page(sent, revision), complete, ...(complete ? {} : { nextCursor: `cursor-${revision}` }),
  });
  const read = vi.fn((sent: NavigationQueryRequest) => new Promise<NavigationQueryPage>((resolve) => replies.push({ sent, resolve })));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const lensInbox: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 1, query: { kind: "lens", lens: "inbox" } };
  const lensRecents: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 1, query: { kind: "lens", lens: "recents" } };
  try {
    // 1. Reused ID ("lens") across a lens switch while loadMore is in flight.
    queries.setDemand(new Map([["lens", lensInbox]]));
    await until(() => replies.length === 1);
    replies.shift()!.resolve(makePage(lensInbox, "inbox-0"));
    await until(() => idle(queries));
    const oldLoadMore = queries.loadMore("lens");
    await until(() => replies.length === 1);
    const oldReply = replies.shift()!;

    // Switch lens before the old loadMore IPC settles.
    queries.setDemand(new Map([["lens", lensRecents]]));
    await until(() => replies.length === 1);
    replies.shift()!.resolve(makePage(lensRecents, "recents-0"));
    await until(() => idle(queries));
    const newLoadMore = queries.loadMore("lens");
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    await until(() => replies.length === 1);
    // Settling the superseded inbox IPC must not clear loadingMore on recents.
    oldReply.resolve(makePage(lensInbox, "inbox-1", true));
    await oldLoadMore;
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    replies.shift()!.resolve({ ...makePage(lensRecents, "recents-0", true),
      entries: [{ ...page(lensRecents, "recents-0").entries[0]!, orderKey: "1",
        row: { ...page(lensRecents, "recents-0").entries[0]!.row, id: "recents-2", ref: { backend: "codex", threadId: "recents-2" } } }] });
    await newLoadMore;
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBeFalsy();

    // 2. Visibility hide/show cancels an in-flight loadMore without blocking or clearing a new one.
    const lensAttention: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 1, query: { kind: "lens", lens: "attention" } };
    queries.setDemand(new Map([["lens", lensAttention]]));
    await until(() => replies.length === 1);
    replies.shift()!.resolve(makePage(lensAttention, "vis-0"));
    await until(() => idle(queries));
    const hiddenLoadMore = queries.loadMore("lens");
    await until(() => replies.length === 1);
    const hiddenReply = replies.shift()!;
    queries.setVisible(false);
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBeFalsy();
    queries.setVisible(true);
    await until(() => replies.length === 1);
    const visRead = replies.shift()!;
    const revivedLoadMore = queries.loadMore("lens");
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    // Settling the pre-hide loadMore IPC must not clear loadingMore on the revived resource.
    hiddenReply.resolve(makePage(lensAttention, "vis-0", true));
    await hiddenLoadMore;
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    // Complete the visibility read with 101 rows + nextCursor so revivedLoadMore dispatches next.
    visRead.resolve({ ...makePage(lensAttention, "vis-1", false),
      entries: Array.from({ length: 101 }, (_, i) => ({
        ...page(lensAttention, "vis-1").entries[0]!, orderKey: String(i),
        row: { ...page(lensAttention, "vis-1").entries[0]!.row, id: `vis-row-${i}`,
          ref: { backend: "codex", threadId: `vis-row-${i}` } },
      })) });
    await until(() => replies.length === 1);
    const revivedReply = replies.shift()!;

    // 3. Calling restart while loadMore is in flight runs restart instead of skipping it.
    const restartAfterLoadMore = queries.restart("lens");
    revivedReply.resolve({ ...makePage(lensAttention, "vis-1", true),
      entries: [{ ...page(lensAttention, "vis-1").entries[0]!, orderKey: "101",
        row: { ...page(lensAttention, "vis-1").entries[0]!.row, id: "vis-row-101", ref: { backend: "codex", threadId: "vis-row-101" } } }] });
    await until(() => replies.length === 1);
    const restartReply = replies.shift()!;
    expect(restartReply.sent.cursor).toBeUndefined();
    expect(restartReply.sent.readReason).toBe("rebaseline");
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    restartReply.resolve(makePage(lensAttention, "vis-restarted", false));
    await Promise.all([revivedLoadMore, restartAfterLoadMore]);
    expect(queries.getSnapshot().resources.get("lens")?.state.page?.countsRevision).toBe("vis-restarted");
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBeFalsy();
  } finally {
    queries.dispose();
    replies.splice(0).forEach(({ sent, resolve }) => resolve(makePage(sent, "end", true)));
  }
});

it("carries childRowDependencies across cursor continuations of the same generation when omitted by the owner", async () => {
  const directoryKey = "directory:/project";
  const parent = { backend: "codex" as const, threadId: "parent-0" };
  const trayRequest: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 10,
    query: { kind: "children", directoryKey, parent } };
  const rowFor = (index: number) => ({
    ...page(trayRequest, "gen-1").entries[0]!,
    orderKey: String(index),
    row: { ...page(trayRequest, "gen-1").entries[0]!.row, id: `child-${index}`,
      ref: { backend: "codex" as const, threadId: `child-${index}` },
      linkedDirectories: [{ id: `wt-${index}`, kind: "local" as const, label: "P", path: "/project", worktreePath: `/wt/${index}` }] },
  });
  const totalChildren = 120;
  const childRowDependencies = {
    version: 1 as const,
    threadKeys: Array.from({ length: totalChildren }, (_, i) => JSON.stringify([null, "codex", `child-${i}`])),
    prKeys: [],
    prKeysComplete: true as const,
    workingStatePaths: Array.from({ length: totalChildren }, (_, i) => `/wt/${i}`),
  };
  let call = 0;
  const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    if (sent.query.kind === "directory-index") {
      return { ...page(sent, "idx-1"), entries: [], directories: [{ key: directoryKey, kind: "directory", label: "P",
        counts: { total: 200, active: 0, unread: 0, review: 0 }, pinnedRootCount: 0, unpinnedRootCount: 1, launchpadPresent: false }] };
    }
    call += 1;
    if (!sent.cursor) {
      return { ...page(sent, "gen-1"), complete: false, nextCursor: "c1",
        entries: Array.from({ length: 10 }, (_, i) => rowFor(i)), childRowDependencies };
    }
    // Two continuation replies (50 rows each) satisfy the 100-row Load more block while
    // omitting childRowDependencies (e.g., byte budget or retained eviction) and staying partial.
    if (sent.cursor === "c1") {
      return { ...page(sent, "gen-1"), complete: false, nextCursor: "c2",
        entries: Array.from({ length: 50 }, (_, i) => rowFor(10 + i)) };
    }
    return { ...page(sent, "gen-1"), complete: false, nextCursor: "c3",
      entries: Array.from({ length: 50 }, (_, i) => rowFor(60 + i)) };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([
      ["directory-index", { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "directory-index" } }],
      ["tray", trayRequest],
    ]));
    await until(() => idle(queries));
    await queries.loadMore("tray");
    expect(call).toBe(3);
    expect(queries.getSnapshot().resources.get("tray")?.state.page?.entries).toHaveLength(110);
    expect(queries.getSnapshot().resources.get("tray")?.state.page?.complete).toBe(false);
    read.mockClear();
    // Unrelated same-project sibling event must still be excluded after multi-page continuation.
    queries.invalidate(undefined, undefined, { backend: "codex",
      navigationDirectoryScope: { version: 1, directoryKeys: [directoryKey] },
      notification: { method: "thread/status/changed", params: { threadId: "unrelated-sibling" } } } as AgentEvent);
    await queries.refresh(undefined, undefined, true);
    expect(read.mock.calls.filter(([sent]) => sent.query.kind === "children")).toHaveLength(0);
    // An off-page child (child-115) must still trigger a refresh.
    queries.invalidate(undefined, undefined, { backend: "codex",
      navigationDirectoryScope: { version: 1, directoryKeys: [directoryKey] },
      notification: { method: "thread/status/changed", params: { threadId: "child-115" } } } as AgentEvent);
    await queries.refresh(undefined, undefined, true);
    expect(read.mock.calls.filter(([sent]) => sent.query.kind === "children").length).toBeGreaterThan(0);
  } finally { queries.dispose(); }
});

it("refreshes a partial unscoped children tray on parent events when only inline metadataDependencies is present", async () => {
  const parent = { backend: "codex" as const, threadId: "parent-0" };
  const trayRequest: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 1,
    query: { kind: "children", parent } };
  const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => ({
    ...page(sent, "0"),
    complete: false,
    nextCursor: "next",
    // Unscoped children metadataDependencies contains only selectedThreads (children), not parent.
    metadataDependencies: { version: 1, prKeys: [], threadKeys: [JSON.stringify([null, "codex", "parent-0-child"])] },
  }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["tray", trayRequest]]));
    await until(() => idle(queries));
    read.mockClear();
    // Unrelated thread is excluded.
    queries.invalidate(undefined, undefined, { backend: "codex",
      notification: { method: "thread/status/changed", params: { threadId: "unrelated" } } } as AgentEvent);
    await queries.refresh(undefined, undefined, true);
    expect(read).not.toHaveBeenCalled();

    // Parent row-only event must still refresh the tray.
    queries.invalidate(undefined, undefined, { backend: "codex",
      notification: { method: "thread/status/changed", params: { threadId: "parent-0" } } } as AgentEvent);
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(1);

    // Parent remoteThreadPins rowChange must also refresh the tray.
    read.mockClear();
    queries.invalidate(undefined, undefined, { backend: "codex",
      notification: { method: "navigation/remoteThreadPins/changed",
        params: { instanceId: "peer", rowChanges: [{ backend: "codex", threadId: "parent-0" }] } } } as unknown as AgentEvent);
    await queries.refresh(undefined, undefined, true);
    expect(read).toHaveBeenCalledTimes(1);
  } finally { queries.dispose(); }
});

it("keeps loadingMore active across an overtaken loadMore replacement read and executes loadMore -> restart -> loadMore in order", async () => {
  const pending: Array<{ sent: NavigationQueryRequest; resolve: (p: NavigationQueryPage) => void }> = [];
  const req: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 1, query: { kind: "lens", lens: "inbox" } };
  const makePage = (revision: string, complete = false, rowId = `row-${revision}`): NavigationQueryPage => ({
    ...page(req, revision), complete, ...(complete ? {} : { nextCursor: `cursor-${revision}` }),
    entries: [{ ...page(req, revision).entries[0]!, orderKey: rowId,
      row: { ...page(req, revision).entries[0]!.row, id: rowId, ref: { backend: "codex", threadId: rowId } } }],
  });
  const read = vi.fn((sent: NavigationQueryRequest) => new Promise<NavigationQueryPage>((resolve) => {
    pending.push({ sent, resolve });
  }));
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map([["lens", req]]));
    await until(() => pending.length === 1);
    pending.shift()!.resolve(makePage("r0", false));
    await until(() => idle(queries));

    // 1. Invalidation overtakes an in-flight loadMore; replacement read must keep loadingMore true.
    const overtaken = queries.loadMore("lens");
    await until(() => pending.length === 1);
    const firstLm = pending.shift()!;
    queries.invalidate("lens");
    firstLm.resolve(makePage("r0", false, "row-stale"));
    await until(() => pending.length === 1);
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    pending.shift()!.resolve({ ...makePage("r1", false, "row-fresh"),
      entries: Array.from({ length: 101 }, (_, i) => ({
        ...page(req, "r1").entries[0]!, orderKey: String(i),
        row: { ...page(req, "r1").entries[0]!.row, id: `row-fresh-${i}`, ref: { backend: "codex", threadId: `row-fresh-${i}` } },
      })) });
    await overtaken;
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBeFalsy();

    // 2. loadMore -> restart -> loadMore executes all three in FIFO order without dropping restart.
    const p1 = queries.loadMore("lens");
    await until(() => pending.length === 1);
    const r1 = pending.shift()!;
    const p2 = queries.restart("lens");
    const p3 = queries.loadMore("lens");
    r1.resolve(makePage("r1", true, "row-child-2"));
    await until(() => pending.length === 1);
    const r2 = pending.shift()!;
    expect(r2.sent.readReason).toBe("rebaseline");
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    r2.resolve(makePage("r2", false, "row-restarted"));
    await until(() => pending.length === 1);
    const r3 = pending.shift()!;
    expect(r3.sent.cursor).toBeDefined();
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBe(true);
    r3.resolve(makePage("r2", true, "row-restarted-2"));
    await Promise.all([p1, p2, p3]);
    expect(queries.getSnapshot().resources.get("lens")?.loadingMore).toBeFalsy();
  } finally {
    queries.dispose();
    pending.splice(0).forEach((item) => item.resolve(makePage("end", true)));
  }
});

it("indexes childRowDependencies for O(1) lookup across partial trays without linear array scans", async () => {
  const directoryKey = "directory:/big";
  const trays = 8;
  const childrenPerTray = 32;
  const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    if (sent.query.kind === "directory-index") {
      return { ...page(sent, "0"), entries: [], directories: [{ key: directoryKey, kind: "directory", label: "Big",
        counts: { total: trays * (childrenPerTray + 1), active: 0, unread: 0, review: 0 },
        pinnedRootCount: 0, unpinnedRootCount: trays, launchpadPresent: false }] };
    }
    if (sent.query.kind !== "children") throw new Error("Expected children query.");
    const parentId = sent.query.parent.threadId;
    return {
      ...page(sent, "0"),
      complete: false,
      nextCursor: "next",
      childRowDependencies: {
        version: 1,
        threadKeys: Array.from({ length: childrenPerTray }, (_, c) => JSON.stringify([null, "codex", `${parentId}-child-${c}`])),
        prKeys: [],
        prKeysComplete: true,
        workingStatePaths: Array.from({ length: childrenPerTray }, (_, c) => `/wt/${parentId}/${c}`),
      },
    };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  try {
    queries.setDemand(new Map<string, NavigationQueryRequest>([
      ["directory-index", { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "directory-index" } }],
      ...Array.from({ length: trays }, (_, t): [string, NavigationQueryRequest] => [
        `tray-${t}`,
        { protocol: 2, consumer: "main-sidebar", inventory: "viewer", pageSize: 10,
          query: { kind: "children", directoryKey, parent: { backend: "codex", threadId: `parent-${t}` } } },
      ]),
    ]));
    await until(() => idle(queries));
    read.mockClear();
    let linearVisits = 0;
    const origIncludes = Array.prototype.includes;
    const spy = vi.spyOn(Array.prototype, "includes").mockImplementation(function (this: readonly unknown[], value: unknown, from?: number) {
      if (this.length >= childrenPerTray) linearVisits += this.length;
      return origIncludes.call(this, value, from);
    });
    try {
      for (let e = 0; e < 20; e++) {
        queries.invalidate(undefined, undefined, { backend: "codex",
          navigationDirectoryScope: { version: 1, directoryKeys: [directoryKey] },
          notification: { method: "thread/status/changed", params: { threadId: `unrelated-${e}` } } } as AgentEvent);
        queries.invalidate(undefined, undefined, { backend: "codex",
          navigationDirectoryScope: { version: 1, directoryKeys: [directoryKey] },
          notification: { method: "navigation/threadGitWorkingState/updated",
            params: { worktreePath: `/wt/unrelated/${e}`, gitWorkingState: null, fetchedAt: 1 } } } as AgentEvent);
      }
    } finally { spy.mockRestore(); }
    await queries.refresh(undefined, undefined, true);
    expect(read.mock.calls.filter(([sent]) => sent.query.kind === "children")).toHaveLength(0);
    expect(linearVisits).toBe(0);
  } finally { queries.dispose(); }
});

it("indexes complete child trays once across a burst of unrelated mounted row changes", async () => {
  const trays = 4;
  const children = 16;
  let rowVisits = 0;
  let revision = "0";
  const read = vi.fn(async (sent: NavigationQueryRequest): Promise<NavigationQueryPage> => {
    const result = page(sent, revision);
    const entry = result.entries[0]!;
    return { ...result, counts: { total: children, active: 0, unread: 0, review: 0 }, entries: Array.from({ length: children }, (_, index) => {
      const id = `${entry.row.id}-${index}`;
      return { ...entry, orderKey: String(index).padStart(2, "0"), row: { ...entry.row, id, title: index === 0 ? revision : "0", ref: {
        ownerInstanceId: "peer", backend: "codex", get threadId() { rowVisits++; return id; },
      } } };
    }) };
  });
  const queries = new NavigationWindowQueries({ getNavigationQueryPage: read });
  const publishChangedRows = (ids: string[]) => queries.invalidate(undefined, [{ scope: "local" }], {
    backend: "codex", notification: { method: "navigation/remoteThreadPins/changed", params: { instanceId: "peer",
      rowChanges: ids.map((threadId) => ({ backend: "codex", ownerInstanceId: "peer", threadId })),
    } },
  });
  try {
    queries.setDemand(new Map(Array.from({ length: trays }, (_, i) => [`tray-${i}`, { ...request(i), inventory: "viewer" }])));
    await until(() => idle(queries));
    const before = queries.getSnapshot();
    read.mockClear();
    rowVisits = 0;
    for (let batch = 0; batch < 4; batch++) {
      publishChangedRows(Array.from({ length: 8 }, (_, row) => `unrelated-${batch}-${row}`));
    }
    await queries.refresh(undefined, undefined, true);
    expect(queries.getSnapshot()).toBe(before);
    expect(read).not.toHaveBeenCalled();
    expect(rowVisits).toBeLessThanOrEqual(trays * children);

    revision = "1";
    publishChangedRows(["parent-0-child-0"]);
    await queries.refresh(undefined, undefined, true);
    expect(read.mock.calls.map(([sent]) => sent.query)).toEqual([request(0).query]);
    expect(queries.getSnapshot().resources.get("tray-0")?.state.page?.entries[0]?.row.title).toBe("1");
  } finally { queries.dispose(); }
});
