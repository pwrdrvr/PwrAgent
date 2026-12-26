import path from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { DEFAULT_THREAD_ARCHIVE_POLICY } from "@pwragent/shared/thread-archive-policy";
import type { ThreadArchiveCandidate } from "../app-server/thread-archive-sweeper";
import { ThreadMaintenanceService } from "../app-server/thread-maintenance-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const repo = path.resolve("/project");
const current = path.resolve("/worktrees/hibernated/project");
const retained = path.resolve("/worktrees/retained/project");
const directory = (worktreePath: string, gitBranch: string) => ({
  id: worktreePath, label: "project", kind: "worktree" as const, path: repo, worktreePath, gitBranch,
});

function owner(id: string, updatedAt: number): ThreadArchiveCandidate {
  return {
    thread: { id, source: "codex", title: id, titleSource: "explicit", updatedAt, threadStatus: "notLoaded",
      linkedDirectories: [directory(current, "current")] },
    overlay: { backend: "codex", threadId: id, extraLinkedDirectories: [],
      retainedWorktrees: [directory(retained, "previous")] } as ThreadArchiveCandidate["overlay"],
  };
}

type Change = "none" | "unretained" | "overLimit" | "readError" | "handoff";

// The archive operation also handles retained checkouts. Review must see them
// even when the primary is gone. The run must reject newly unsafe work.
async function replay(change: Change, reverse: boolean, scheduler?: fc.Scheduler) {
  const clock = createSimulatedClock();
  const leaf = <T>(value: T, label: string) => scheduler
    ? scheduler.schedule(Promise.resolve(value), label) : Promise.resolve(value);
  const older = owner("old", clock.now() - 1000);
  const newer = owner("new", clock.now());
  newer.thread.linkedDirectories = [directory(path.resolve("/worktrees/new/project"), "main")];
  newer.overlay!.retainedWorktrees = [];
  const rows = reverse ? [newer, older] : [older, newer];
  const archived: string[] = [];
  let applying = false;
  let id = 0;
  const service = new ThreadMaintenanceService({
    now: clock.now, newId: () => String(++id),
    getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "count", keepPerProject: 1 }),
    snapshotLimitBytes: 100,
    listCandidates: () => leaf(rows, "list"),
    listPeerSubthreads: () => leaf(new Map(), "peers"),
    resolveProject: (candidate) => leaf(repo, "project " + candidate.thread.id),
    inspectWorkspace: async (cwd) => {
      await leaf(undefined, "inspect " + cwd);
      if (cwd === current) return { workspace: { kind: "missing" } };
      if (applying && cwd === retained) {
        if (change === "readError") throw new Error("unreadable");
        if (change === "unretained") return { keep: "Commits on no branch" };
        if (change === "overLimit") return { workspace: { kind: "overLimit", files: 1, bytes: 200, limitBytes: 100, largest: [] } };
      }
      return { workspace: { kind: "clean" } };
    },
    refreshCandidate: (candidate) => {
      const fresh = change === "handoff" ? owner(candidate.thread.id, candidate.thread.updatedAt!) : candidate;
      if (change === "handoff") fresh.thread.linkedDirectories = [directory(path.resolve("/another/project"), "other")];
      return leaf(fresh, "refresh");
    },
    isBusy: () => false,
    archiveFamily: async ([root]) => {
      await leaf(undefined, "archive");
      archived.push(root!.thread.id);
      return true;
    },
    auditArchivedCheckouts: async () => { throw new Error("unexpected audit"); },
    removeArchivedCheckouts: async () => { throw new Error("unexpected removal"); },
    isManagedCheckoutPath: () => true,
    trashItem: async () => { throw new Error("unexpected trash"); },
  });
  const run = async () => {
    const scans = await Promise.all([undefined, repo].map((projectKey) => service.scan({ steps: ["threads"], projectKey })));
    clock.advance(500);
    clock.jump(-800);
    applying = true;
    const result = await service.apply({ scanId: scans[0]!.scanId, archive: [{ backend: "codex", threadId: "old" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(archived).toEqual(change === "none" ? ["old"] : []);
    expect(result.steps[0]?.failed).toBe(change === "readError" ? 1 : 0);
    for (const scan of scans) {
      expect(scan.failures).toEqual([]);
      expect(scan.threads.projects).toMatchObject([{ key: repo, idle: [{ threadId: "old",
        worktreePath: retained, branch: "previous", workspace: { kind: "clean" } }] }]);
    }
  };
  try {
    let done = false;
    const pending = run().finally(() => { done = true; });
    if (scheduler) {
      void pending.catch(() => {});
      await drainSchedulerUntil(scheduler, () => done);
    }
    await pending;
  } finally {
    service.dispose();
    clock.restore();
  }
}

it.each(["none", "unretained", "overLimit", "readError", "handoff"] as const)(
  "reviews and rechecks the retained checkout after hibernation, change = %s", (change) => replay(change, false),
);

it("keeps project membership and archive decisions stable across overlapping scans", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(),
    fc.constantFrom<Change>("none", "unretained", "overLimit", "readError", "handoff"),
    (scheduler, reverse, change) => replay(change, reverse, scheduler)), { numRuns: dstRunCount(8) });
});
