import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { DesktopDirectoryGitStatus } from "../app-server/desktop-directory-git-status";
import { registerDirectoryFromDisk } from "../app-server/directory-registration-service";
import { GitDirectoryService, MissingProjectDirectoryError } from "../app-server/git-directory-service";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function register(folder: string, git: GitDirectoryService, statPath?: () => Promise<{ isDirectory: () => boolean }>) {
  const owner = new DesktopDirectoryGitStatus({
    getNavigationQueryPage: async () => { throw new Error("unexpected query"); },
    releaseNavigationPage: () => {},
    findDirectory: () => undefined,
    getOverlayStore: () => ({ readDirectoryGitStatusCache: async () => ({}), writeDirectoryGitStatusCacheEntry: async () => {} }),
    readDirectoryStatusEntries: (directories, request) => git.readDirectoryStatusEntries(directories, request),
    publishLocalEvent: async () => {},
    logDebug: () => {},
  });
  return registerDirectoryFromDisk({ path: folder }, {
    statPath,
    runGit: async () => { throw new Error("not a git repository"); },
    ensureDirectoryLaunchpad: async (request) => ({
      ...await owner.refreshLaunchpadDirectoryGitStatus(request),
      launchpad: { ...request, backend: "codex", executionMode: "default", workMode: "local", prompt: "", createdAt: 1, updatedAt: 1 },
      defaults: { backend: "codex", executionMode: "default" },
    }),
  });
}

it("registers a newly created folder even while the old missing result is warm", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "register-folder-"));
  const folder = path.join(parent, "riser");
  const git = new GitDirectoryService(60_000);
  try {
    expect(await git.readDirectoryStatus({ path: folder })).toMatchObject({ directoryMissing: true });
    await mkdir(folder);
    await expect(register(folder, git)).resolves.toMatchObject({ ok: true, gitStatus: null, gitStatusFetchedAt: expect.any(Number) });
    expect(await git.readDirectoryStatus({ path: folder })).toBeUndefined();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

async function replay(scheduler: fc.Scheduler, readers: number) {
  const folder = "/fixture/riser";
  let present = false;
  let probes = 0;
  const git = new GitDirectoryService({
    cacheTtlMs: 60_000,
    runGit: async (cwd) => {
      probes++;
      const exists = present;
      await scheduler.schedule(Promise.resolve(), "git root");
      if (!exists) throw new MissingProjectDirectoryError(cwd);
      throw new Error("not a git repository");
    },
  });
  // Start the old probe before the directory is created. It may still be pending
  // at any of the picker replies. All registrations validate the new folder.
  const old = git.readDirectoryStatus({ path: folder });
  await Promise.resolve();
  present = true;
  const picks = Promise.all(Array.from({ length: readers }, () => register(folder, git, () =>
    scheduler.schedule(Promise.resolve({ isDirectory: () => true }), "picker stat"))));
  let done = false;
  const results = Promise.all([old, picks]).finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  const [before, registrations] = await results;
  expect(before?.directoryMissing).toBe(true);
  for (const registration of registrations) expect(registration).toMatchObject({ ok: true, gitStatus: null });
  expect(probes).toBe(2);
}

it("shares one new probe when concurrent registrations join a pending miss", () =>
  replay(fc.schedulerFor([2, 3, 1, 4]), 2));

it("uses filesystem truth across picker and probe completion orders", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 6 }), replay), { numRuns: dstRunCount(10) });
});
