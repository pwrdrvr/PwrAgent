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
    await until(() => read.mock.calls.length === 2 && !queries.getSnapshot().resources.get("fast")!.loading);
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
    await until(() => read.mock.calls.length === 2 && !queries.getSnapshot().resources.get("fast")!.loading);
    read.mockImplementation(async (sent) => page(sent, "changed"));
    queries.invalidate("fast", undefined, event(1));
    const changed = queries.refresh();
    await until(() => queries.getSnapshot().resources.get("fast")!.state.page?.countsRevision === "changed");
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
