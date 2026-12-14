import type {
  NavigationQueryPage,
  NavigationRow,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { DesktopApi } from "../../../lib/desktop-api";
import { formatCompactTokens, readThreadInfoRow, threadInfoFacts, threadInfoRowFacts } from "../thread-info";
import { observeThreadLinkRows, readThreadLinkRow } from "../../../lib/thread-link-rows";

it("uses the same owner's archive identity as the viewer, even without an archive timestamp", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("codex" as const, "claude" as const),
    fc.uuid(), fc.option(fc.uuid(), { nil: undefined }), async (backend, threadId, instanceId) => {
      const target = { backend, threadId, instanceId };
      const owner = instanceId ? { scope: "remote" as const, instanceId } : undefined;
      const api = {
        getNavigationQueryPage: vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async () =>
          ({ entries: [], complete: true, coverage: { state: "complete" } }) as unknown as NavigationQueryPage),
        getNavigationSelectedDetail: vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => {
          expect(request.federationTarget).toEqual(owner);
          expect(request.ref).toMatchObject({ backend, threadId });
          expect(request.lookup).toBe("thread-link");
          return { protocol: 2, lookup: request.lookup, ref: { ...request.ref, ownerInstanceId: instanceId },
            revision: "archived", readiness: "ready", identity: "archived",
            thread: { id: threadId, source: backend, title: "Archived owner thread" } as NavigationThreadSummary };
        }),
      };
      expect(await readThreadLinkRow(api, target, undefined)).toBeUndefined();
      expect(api.getNavigationSelectedDetail).not.toHaveBeenCalled();
      const row = await readThreadInfoRow(api, target, undefined);
      expect(row && threadInfoFacts(row)).toMatchObject({ title: "Archived owner thread", archived: true });
      expect(await readThreadInfoRow(api, target, undefined)).toBe(row);
      expect(api.getNavigationSelectedDetail).toHaveBeenCalledTimes(1);
    }), { numRuns: 25 });
});

// The sidebar row's card is the oracle: a chip's card names the same project,
// in the same order, whichever folder the project key points at.
it("names the same project first on a chip's card as on the row's card", () => {
  fc.assert(fc.property(
    fc.uniqueArray(fc.record({
      label: fc.stringMatching(/^[A-Za-z][\w.-]{0,15}$/),
      path: fc.stringMatching(/^\/[a-z]{1,8}(\/[a-z]{1,8}){0,2}$/),
      kind: fc.constantFrom("local" as const, "worktree" as const),
    }), { selector: (folder) => folder.path, maxLength: 4 }),
    fc.nat(5),
    (folders, keyIndex) => {
      const linkedDirectories = folders.map((folder, index) => ({
        id: `d${index}`, label: folder.label, path: folder.path, kind: folder.kind,
        ...(folder.kind === "worktree" ? { worktreePath: `${folder.path}-wt` } : {}),
      }));
      const key = linkedDirectories[keyIndex];
      const thread = {
        id: "t", source: "codex", title: "T", linkedDirectories, inbox: { unread: false },
        ...(key ? { projectKey: key.worktreePath ?? key.path } : {}),
      } as unknown as NavigationThreadSummary;
      // Independent of the cards' shared helper: the key's folder, else the
      // first, then the rest in list order.
      const lead = key ?? linkedDirectories[0];
      const expected = lead
        ? [lead, ...linkedDirectories.filter((directory) => directory !== lead)]
          .map(({ label, kind }) => ({ label, kind }))
        : [];
      const chip = threadInfoFacts(thread).folders ?? [];
      const row = threadInfoRowFacts(thread, { backendLabel: "Codex", machine: { label: "M", local: true } }).folders;
      expect(chip.map(({ label, kind }) => ({ label, kind }))).toEqual(expected);
      expect(row.map(({ label, kind }) => ({ label, kind }))).toEqual(expected);
    },
  ), { numRuns: 50 });
});

it("names no project when the owner cut the project's folder from a row", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 16 }), fc.boolean(), (listed, keyListed) => {
    const linkedDirectories = Array.from({ length: listed }, (_, index) => ({
      id: `d${index}`, label: `folder-${index}`, path: `/repos/folder-${index}`, kind: "local" as const,
    }));
    const projectKey = keyListed ? linkedDirectories[listed - 1]!.path : "/repos/past-the-cap";
    const row = { id: "t", source: "codex", title: "T", ref: { backend: "codex", threadId: "t" },
      inbox: { unread: false }, projectKey, linkedDirectories, linkedDirectoriesTruncated: true } as unknown as NavigationRow;
    const folders = threadInfoFacts(row).folders;
    if (keyListed) expect(folders?.[0]?.label).toBe(`folder-${listed - 1}`);
    else expect(folders).toBeUndefined();
  }), { numRuns: 25 });
});

// The owner, rather than a viewer's possibly cold peer cache, is the oracle.
it("resolves an owner's thread independently of which window encounters it", async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), fc.stringMatching(/^[a-z]{1,20}$/), fc.option(fc.uuid(), { nil: undefined }),
    async (owner, title, viewer) => {
      const target = { backend: "codex" as const, threadId: "unmounted-thread", instanceId: owner };
      const row = { id: target.threadId, source: target.backend, title,
        ref: { backend: target.backend, threadId: target.threadId } } as NavigationRow;
      const api: Pick<DesktopApi, "getNavigationQueryPage"> = {
        getNavigationQueryPage: vi.fn(async (request) => ({
          complete: true, coverage: { state: "complete" },
          entries: request.federationTarget?.scope === "remote" && request.federationTarget.instanceId === owner
            ? [{ row }] : [],
        }) as NavigationQueryPage),
      };
      expect(await readThreadInfoRow(api, target, viewer ? { scope: "remote", instanceId: viewer } : undefined)).toBe(row);
    }), { numRuns: 25 });
});

it("shares one encounter read per owner and backend, including concurrent duplicate chips", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    owner: fc.integer({ min: 0, max: 3 }), backend: fc.constantFrom("codex" as const, "claude" as const),
  }), { minLength: 1, maxLength: 15 }), async (encounters) => {
    const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
      if (request.query.kind !== "exact") throw new Error("Expected exact identities");
      const ref = request.query.identities[0]!;
      const owner = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : "local";
      return { entries: [{ row: { ref, source: ref.backend, id: ref.threadId, title: `${owner}:${ref.backend}` } }] } as NavigationQueryPage;
    });
    const api = { getNavigationQueryPage: read };
    const targets = encounters.map(({ owner, backend }) => ({ backend, threadId: "colliding-id", instanceId: `peer-${owner}` }));
    const rows = await Promise.all(targets.map((target) => readThreadInfoRow(api, target, undefined)));
    expect(rows.map((row) => row?.title)).toEqual(targets.map((target) => `${target.instanceId}:${target.backend}`));
    await Promise.all(targets.map((target) => readThreadInfoRow(api, target, undefined)));
    expect(read).toHaveBeenCalledTimes(new Set(targets.map((target) => `${target.instanceId}:${target.backend}`)).size);
  }), { numRuns: 25 });
});

it("retries failed reads and then retains the successful owner row", async () => {
  const row = { ref: { backend: "codex", threadId: "t" }, source: "codex", id: "t", title: "Recovered" } as NavigationRow;
  const api = { getNavigationQueryPage: vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ entries: [], complete: true, coverage: { state: "complete" } } as unknown as NavigationQueryPage)
    .mockResolvedValue({ entries: [{ row }] } as NavigationQueryPage) };
  const target = { backend: "codex" as const, threadId: "t", instanceId: "peer" };
  await expect(readThreadInfoRow(api, target, undefined)).rejects.toThrow("offline");
  expect(await readThreadInfoRow(api, target, undefined)).toBe(row);
  expect(await readThreadInfoRow(api, target, undefined)).toBe(row);
  expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(3);
});

it("does not interpret incomplete owner coverage as a missing thread", async () => {
  const api = { getNavigationQueryPage: vi.fn(async () => ({
    entries: [], complete: true, coverage: { state: "checking" },
  }) as unknown as NavigationQueryPage) };
  await expect(readThreadInfoRow(api, { backend: "codex", threadId: "t" }, undefined)).rejects.toThrow();
});

it("refreshes mutable facts on demand after their freshness window", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 30_001, max: 100_000 }), async (elapsed) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const target = { backend: "codex" as const, threadId: "t" };
    let owner = { ref: target, id: "t", source: "codex", title: "Thread", threadStatus: "active",
      model: "old-model", executionMode: "full-access" } as NavigationRow;
    const api = { getNavigationQueryPage: vi.fn(async () => ({ entries: [{ row: owner }] }) as NavigationQueryPage) };
    try {
      expect(await readThreadInfoRow(api, target, undefined)).toBe(owner);
      owner = { ...owner, threadStatus: "idle", model: "new-model", executionMode: "default" };
      clock.mockReturnValue(1_000 + elapsed);
      expect(await readThreadInfoRow(api, target, undefined)).toBe(owner);
      expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  }), { numRuns: 25 });
});

it("preserves the named owner's cached viewer facts when the owner cannot be reached", async () => {
  await fc.assert(fc.asyncProperty(fc.uuid(), fc.stringMatching(/^[a-z]{1,20}$/), async (owner, title) => {
    const target = { backend: "codex" as const, threadId: "t", instanceId: owner };
    const row = { ref: { backend: "codex", threadId: "t", ownerInstanceId: owner }, id: "t", source: "codex", title,
      model: "cached-model", executionMode: "default", federation: {
        ref: { backend: "codex", threadId: "t", target: { scope: "remote", instanceId: owner } },
        instanceLabel: "Offline peer", peerStatus: "disconnected",
      } } as NavigationRow;
    const api = { getNavigationQueryPage: vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
      if (request.federationTarget) throw new Error("Peer unavailable");
      expect(request.inventory).toBe("viewer");
      expect(request.query).toMatchObject({ kind: "exact", resolveFromOwners: true,
        identities: [{ backend: target.backend, threadId: target.threadId, ownerInstanceId: owner }] });
      return { entries: [{ row }] } as NavigationQueryPage;
    }) };
    expect(await readThreadInfoRow(api, target, undefined)).toBe(row);
    expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(2);
  }), { numRuns: 25 });
});

it("uses the latest navigation observation even when an earlier encounter finishes last", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.record({
    title: fc.stringMatching(/^[a-z]{1,20}$/),
    threadStatus: fc.constantFrom("active" as const, "idle" as const),
    model: fc.stringMatching(/^[a-z]{1,12}$/),
    executionMode: fc.constantFrom("full-access" as const, "default" as const),
  }), { minLength: 1, maxLength: 5 }), async (pending, observations) => {
    const target = { backend: "codex" as const, threadId: "t" };
    const row = { id: "t", source: "codex", ref: target, title: "Old title" } as NavigationRow;
    let finish!: (page: NavigationQueryPage) => void;
    const api = { getNavigationQueryPage: vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(() =>
      pending ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ entries: [{ row }] } as NavigationQueryPage)) };
    const encountered = readThreadInfoRow(api, target, undefined);
    if (!pending) await encountered;
    const snapshots = observations.map((facts) => ({ ...row, ...facts }));
    for (const snapshot of snapshots) observeThreadLinkRows(api, [snapshot], undefined);
    if (pending) finish({ entries: [{ row }] } as NavigationQueryPage);
    if (pending) expect(await encountered).toBe(snapshots.at(-1));
    expect(await readThreadInfoRow(api, target, undefined)).toBe(snapshots.at(-1));
    expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(1);
  }), { numRuns: 25 });
});

it.each([false, true])("opens a card ahead of pending chip hydration (passive settles first: %s)", async (passiveFirst) => {
  const target = { backend: "codex" as const, threadId: "t" };
  const stale = { id: "t", source: "codex", ref: target, title: "Earlier title" } as NavigationRow;
  const current = { ...stale, title: "Opened card title" };
  const response = (row: NavigationRow) => ({ entries: [{ row }] }) as NavigationQueryPage;
  let finishPassive!: (page: NavigationQueryPage) => void;
  let finishDemand!: (page: NavigationQueryPage) => void;
  const api = { getNavigationQueryPage: vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>((request) =>
    new Promise((resolve) => {
      if (request.readReason === "demand") finishDemand = resolve;
      else finishPassive = resolve;
    })) };
  const passive = readThreadLinkRow(api, target, undefined);
  const card = readThreadInfoRow(api, target, undefined);
  const secondCard = readThreadInfoRow(api, target, undefined);
  expect(api.getNavigationQueryPage.mock.calls.map(([request]) => [request.consumer, request.readReason]))
    .toEqual([["exact-link", undefined], ["exact-link", "demand"]]);
  if (passiveFirst) finishPassive(response(stale));
  finishDemand(response(current));
  await expect(card).resolves.toBe(current);
  await expect(secondCard).resolves.toBe(current);
  if (!passiveFirst) finishPassive(response(stale));
  await expect(passive).resolves.toBe(current);
  await expect(readThreadLinkRow(api, target, undefined)).resolves.toBe(current);
  expect(api.getNavigationQueryPage).toHaveBeenCalledTimes(2);
});

// Rule: a compact count never reads as a thousand of its own unit ("1000k").
it("rounds a count up into the next unit instead of writing 1000k", () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 5_000_000 }), (value) => {
    expect(formatCompactTokens(value)).toMatch(/^(\d{1,3}|\d{1,3}k|\d+(\.\d)?M)$/);
  }), { examples: [[999_600]] });
});
