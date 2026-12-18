import fc from "fast-check";
import type { NavigationDirectoryGitStatus, NavigationQueryPage } from "@pwragent/shared/contracts/navigation";
import { expect, it, vi } from "vitest";
import { DesktopDirectoryGitStatus } from "../app-server/desktop-directory-git-status";
import type { DirectoryGitStatusCacheEntry } from "../storage/desktop-overlay-store";

const directory = { key: "directory:/fixture", path: "/fixture", latestUpdatedAt: 1 };
const available = { currentBranch: "topic", syncState: "in-sync" } satisfies NavigationDirectoryGitStatus;
const unavailable = { currentBranch: "topic", syncState: "status-unavailable" } satisfies NavigationDirectoryGitStatus;

function makeFixture(readCache: () => Promise<Record<string, DirectoryGitStatusCacheEntry>>) {
  let result: NavigationDirectoryGitStatus = available;
  const writes: DirectoryGitStatusCacheEntry[] = [];
  const update = vi.fn(async (entry: DirectoryGitStatusCacheEntry) => { writes.push(entry); });
  const read = vi.fn(async function* (directories: Array<{ key: string }>) {
    for (const { key } of directories) yield { directoryKey: key, gitStatus: result };
  });
  const status = new DesktopDirectoryGitStatus({
    publishLocalEvent: async () => {},
    getNavigationQueryPage: async () => ({ directories: [directory], complete: true }) as NavigationQueryPage,
    releaseNavigationPage: () => {},
    findDirectory: () => directory,
    getOverlayStore: () => ({ readDirectoryGitStatusCache: readCache, writeDirectoryGitStatusCacheEntry: update }),
    readDirectoryStatusEntries: read,
    logDebug: () => {},
  });
  return {
    status, read, writes,
    setResult(value: NavigationDirectoryGitStatus) { result = value; },
    refresh: () => status.refreshDirectoryGitStatusesForKeys({ directoryKeys: [directory.key], force: false }),
  };
}

const yieldToRefresh = () => new Promise<void>((resolve) => setImmediate(resolve));

it("joins the persisted directory status read before deciding to start Git", async () => {
  const disk = Promise.withResolvers<Record<string, DirectoryGitStatusCacheEntry>>();
  const readCache = vi.fn(() => disk.promise);
  const fixture = makeFixture(readCache);
  const start = fixture.status.loadDirectoryGitStatusCache();
  const refresh = fixture.refresh();
  await yieldToRefresh();
  const startsBeforeDisk = fixture.read.mock.calls.length;
  disk.resolve({
    [directory.key]: { directoryKey: directory.key, directoryPath: directory.path, directoryUpdatedAt: directory.latestUpdatedAt,
      fetchedAt: Date.now(), gitStatus: available },
  });
  await start;
  expect(await refresh).toEqual({ scheduledCount: 0 });
  expect(startsBeforeDisk).toBe(0);
  expect(readCache).toHaveBeenCalledOnce();
});

it("keeps status sampled while the persisted cache was still loading", async () => {
  const disk = Promise.withResolvers<Record<string, DirectoryGitStatusCacheEntry>>();
  const fixture = makeFixture(() => disk.promise);
  const start = fixture.status.loadDirectoryGitStatusCache();
  await fixture.status.writeDirectoryGitStatusEntry({ directory, directoryKey: directory.key, fetchedAt: 200, gitStatus: available });
  disk.resolve({
    [directory.key]: { directoryKey: directory.key, fetchedAt: 100, gitStatus: unavailable },
  });
  await start;
  expect(fixture.status.applyCachedStatus({
    ...directory, kind: "directory", label: "fixture", threadKeys: [], needsAttentionCount: 0,
  }).gitStatus).toEqual(available);
});

it("fences a pending disk load when its directory cache is cleared", async () => {
  const disk = Promise.withResolvers<Record<string, DirectoryGitStatusCacheEntry>>();
  const readCache = vi.fn(async () => ({})).mockImplementationOnce(() => disk.promise);
  const fixture = makeFixture(readCache);
  const oldLoad = fixture.status.loadDirectoryGitStatusCache();
  await yieldToRefresh();
  fixture.status.clear();
  await fixture.status.loadDirectoryGitStatusCache();
  disk.resolve({ [directory.key]: { directoryKey: directory.key, fetchedAt: 100, gitStatus: unavailable } });
  await oldLoad;
  expect(readCache).toHaveBeenCalledTimes(2);
  expect(fixture.status.applyCachedStatus({
    ...directory, kind: "directory", label: "fixture", threadKeys: [], needsAttentionCount: 0,
  }).gitStatus).toBeUndefined();
});

it("selects four eligible startup directories when an explicit refresh is already in flight", async () => {
  const fixture = makeFixture(async () => ({}));
  const others = Array.from({ length: 4 }, (_, index) =>
    ({ key: `directory:/fixture-${index}`, path: `/fixture-${index}`, latestUpdatedAt: 0 }));
  expect(fixture.status.startDirectoryGitStatusRefresh({
    automatic: false, directories: [directory], requestKey: "explicit",
  })).toBe(1);
  expect(fixture.status.startDirectoryGitStatusRefresh({
    automatic: true, directories: [directory, ...others], requestKey: "startup",
  })).toBe(4);
  await yieldToRefresh();
});

type Step = { advance: number; fail: boolean };

async function replay(steps: Step[]) {
  let now = 1_000;
  using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const fixture = makeFixture(async () => ({}));
  let last: { at: number; failed: boolean } | undefined;
  let expectedStarts = 0;
  for (const { advance, fail } of steps) {
    now += advance;
    fixture.setResult(fail ? unavailable : available);
    const expected = !last || now - last.at >= (last.failed ? 3_000 : 300_000);
    if (expected) {
      last = { at: now, failed: fail };
      expectedStarts++;
    }
    const scheduled = await fixture.refresh();
    await yieldToRefresh();
    expect(scheduled.scheduledCount).toBe(Number(expected));
    expect(fixture.read).toHaveBeenCalledTimes(expectedStarts);
    expect(fixture.writes).toHaveLength(expectedStarts);
    expect(fixture.writes.at(-1)?.gitStatus).toEqual(last?.failed ? unavailable : available);
  }
}

it("retries a failed status on demand after its backoff and keeps a successful result fresh", async () => {
  await replay([{ advance: 0, fail: true }, { advance: 2_999, fail: false },
    { advance: 1, fail: false }, { advance: 3_000, fail: true }]);
});

it("matches the admission and persistence model across success, failure and retry boundaries", async () => {
  const step = fc.record({
    advance: fc.constantFrom(0, 1, 2_999, 3_000, 60_000, 299_999, 300_000),
    fail: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 4, maxLength: 18, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_DIRECTORY_GIT_RUNS ?? 10) });
});
