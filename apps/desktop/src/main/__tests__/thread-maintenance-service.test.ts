import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { DEFAULT_THREAD_ARCHIVE_POLICY } from "@pwragent/shared/thread-archive-policy";
import {
  REBUILDABLE_OUTPUT_NAMES,
  type ThreadMaintenanceRun,
  type ThreadMaintenanceScanStep,
  type ThreadMaintenanceWorkspace,
} from "@pwragent/shared/thread-maintenance";
import { PEER_SUBTHREADS_UNREADABLE, peerSubthreadKey, type ThreadArchiveCandidate } from "../app-server/thread-archive-sweeper";
import {
  ThreadMaintenanceService,
  type ArchivedCheckoutAudit,
  type ArchivedCheckoutRemoval,
  type CheckoutHibernationReviewDeps,
  type ScanProgressSnapshot,
  type ThreadMaintenanceDeps,
} from "../app-server/thread-maintenance-service";
import { inspectMaintenanceWorkspace, rebuildableOutputFolder } from "../app-server/thread-maintenance-workspace";
import { planThreadMaintenanceApply, summarizeThreadMaintenanceScan, threadMaintenanceConfirmationQuestion } from "../agent-tools/thread-maintenance-tool-results";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pwragent-maintenance-"));
  tempDirs.push(root);
  return root;
}

async function gitRepo(root: string, name = "repo"): Promise<{ repo: string; git: (...args: string[]) => Promise<unknown> }> {
  const repo = path.join(root, name);
  await mkdir(repo);
  const git = async (...args: string[]) => await execFileAsync("git", ["-C", repo, ...args]);
  await git("init", "-b", "main");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test User");
  await writeFile(path.join(repo, "file.txt"), "committed\n");
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\ndist/\n.env.local\n");
  await git("add", ".");
  await git("-c", "commit.gpgsign=false", "commit", "-m", "initial");
  return { repo, git };
}

function candidate(id: string, options: { daysIdle?: number; cwd?: string; pinned?: boolean; parent?: string } = {}): ThreadArchiveCandidate {
  return {
    thread: {
      id, title: `Thread ${id}`, titleSource: "explicit", source: "codex", threadStatus: "notLoaded",
      updatedAt: NOW - (options.daysIdle ?? 30) * DAY,
      ...(options.pinned ? { isPinned: true } : {}),
      ...(options.parent ? { codexNativeSubAgent: { parentThreadId: options.parent } } : {}),
      linkedDirectories: options.cwd ? [{ id: options.cwd, label: "repo", path: "/projects/app", worktreePath: options.cwd, kind: "worktree" }] : [],
    } as ThreadArchiveCandidate["thread"],
  };
}

function harness(candidates: ThreadArchiveCandidate[], overrides: Partial<ThreadMaintenanceDeps> = {}) {
  let id = 0;
  const workspaces = new Map<string, ThreadMaintenanceWorkspace | { keep: string }>();
  const deps: ThreadMaintenanceDeps = {
    getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "count", keepPerProject: 1 }),
    snapshotLimitBytes: 100,
    listCandidates: vi.fn(async () => candidates),
    resolveProject: vi.fn(async () => "/projects/app"),
    refreshCandidate: vi.fn(async (item: ThreadArchiveCandidate) => item),
    isBusy: vi.fn(() => false),
    auditArchivedCheckouts: vi.fn(async () => ({ candidates: [], kept: {}, emptyFolders: 0 })),
    archiveFamily: vi.fn(async () => true),
    removeArchivedCheckouts: vi.fn(async () => ({ removed: [], kept: [], failed: [], emptyFoldersRemoved: 0, emptyFoldersFailed: [] })),
    isManagedCheckoutPath: () => true,
    trashItem: vi.fn(async () => {}),
    inspectWorkspace: vi.fn(async (cwd: string) => {
      const value = workspaces.get(cwd) ?? { kind: "clean" as const };
      return "keep" in value ? { keep: value.keep } : { workspace: value };
    }),
    now: () => NOW,
    newId: () => `id-${++id}`,
    ...overrides,
  };
  return { deps, workspaces, service: new ThreadMaintenanceService(deps) };
}

describe("ThreadMaintenanceService.scan", () => {
  it("reads each restore timestamp and checkout output a bounded number of times per review", async () => {
    const size = 32;
    let activityReads = 0;
    let outputReads = 0;
    const rows = Array.from({ length: size }, (_, index) => {
      const cwd = path.resolve("/worktrees", String(index), "repo");
      const row = candidate(String(index), { daysIdle: (index * 7) % size, cwd });
      row.overlay = { worktreeSnapshots: [{ id: String(index), backend: "codex", threadId: String(index),
        worktreePath: cwd, repositoryPath: "/projects/app", snapshotRef: "refs/codex/snapshots/s",
        snapshotCommit: "c", createdAt: 1, state: "restored", ignoredFilesExcluded: true,
        get restoredAt() { activityReads += 1; return 1; },
      }] } as ThreadArchiveCandidate["overlay"];
      return row;
    });
    const owners = rows.map((row) => ({ path: row.thread.linkedDirectories[0]!.worktreePath!, threads: [], candidates: [row] }));
    const { service } = harness(rows, {
      auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0,
        inventory: { owners, providers: [], roots: [], paths: owners.map((owner) => owner.path) } }),
      buildOutputs: {
        scan: async ([cwd]) => ({ kept: [], items: [{ identity: "fixture", row: {
          get checkoutPath() { outputReads += 1; return cwd!; },
          kind: "cargo" as const, outputPath: path.join(cwd!, "target/debug"), manifestPath: path.join(cwd!, "Cargo.toml"),
        } }] }),
        remove: async () => ({}),
      },
    });
    const scan = await service.scan({ steps: ["threads", "checkouts"] });
    expect(scan.threads.projects[0]?.idle).toHaveLength(size - 1);
    expect(scan.checkouts.buildOutputs).toHaveLength(size);
    // Rank from one activity observation per thread. Owner attribution can
    // revisit it, but neither sorting nor unrelated checkouts should do so.
    expect(activityReads).toBeLessThanOrEqual(3 * size);
    expect(outputReads).toBeLessThanOrEqual(4 * size);
  });

  it("keeps the reviewed thread if another repository reuses its hibernated checkout before apply", async () => {
    const root = await tempRoot();
    const { git } = await gitRepo(root, "replacement");
    const original = path.join(root, "original");
    const cwd = path.join(root, "checkout");
    const item = candidate("owner", { cwd });
    item.thread.worktreeSnapshots = [{ id: "snapshot", threadId: "owner", backend: "codex",
      worktreePath: cwd, repositoryPath: original, snapshotRef: "refs/codex/snapshots/s",
      snapshotCommit: "c", createdAt: 1, state: "hibernated", ignoredFilesExcluded: true }];
    const { service, deps } = harness([item], { resolveProject: undefined, inspectWorkspace: undefined });
    const scan = await service.scan({ steps: ["threads"], projectKey: original, rules: { keepPerProject: 0 } });
    expect(scan.threads.projects[0]?.idle[0]?.threadId).toBe("owner");
    await git("worktree", "add", "--detach", cwd);
    const run = await service.apply({ scanId: scan.scanId, archive: [{ backend: "codex", threadId: "owner" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(deps.archiveFamily).not.toHaveBeenCalled();
    expect(run.problems).toMatchObject([{ kind: "kept", reason: "Repository changed since the scan" }]);
    expect(run.steps[0]).toMatchObject({ kept: 1, failed: 0 });
  });

  it("rechecks the repository of a retained checkout even when the active project stays the same", async () => {
    const root = await realpath(await tempRoot());
    const current = await gitRepo(root, "current");
    const replacement = await gitRepo(root, "replacement");
    const retained = path.join(root, "retained");
    await current.git("worktree", "add", "--detach", retained);
    const item = candidate("owner", { cwd: current.repo });
    item.overlay = { retainedWorktrees: [{ id: "old", kind: "worktree", label: "old", path: current.repo,
      worktreePath: retained }] } as ThreadArchiveCandidate["overlay"];
    const { service, deps } = harness([item], { resolveProject: undefined, inspectWorkspace: undefined });
    const scan = await service.scan({ steps: ["threads"], rules: { keepPerProject: 0 } });
    expect(scan.threads.projects[0]?.idle[0]?.worktreePath).toBe(retained);
    await current.git("worktree", "remove", retained);
    await replacement.git("worktree", "add", "--detach", retained);
    const run = await service.apply({ scanId: scan.scanId, archive: [{ backend: "codex", threadId: "owner" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(deps.archiveFamily).not.toHaveBeenCalled();
    expect(run.problems).toMatchObject([{ kind: "kept", reason: "Workspace changed since the scan" }]);
    expect(run.steps[0]).toMatchObject({ kept: 1, failed: 0 });
  });

  it("groups native snapshot and Git path spellings under one project quota", async () => {
    const root = await realpath(await tempRoot());
    const { repo } = await gitRepo(root);
    const live = candidate("live", { cwd: repo, daysIdle: 1 });
    const cwd = path.join(root, "gone");
    const gone = candidate("gone", { cwd });
    gone.thread.worktreeSnapshots = [{ id: "s", threadId: "gone", backend: "codex",
      worktreePath: cwd, repositoryPath: root + path.sep + path.sep + path.basename(repo),
      snapshotRef: "refs/codex/snapshots/s", snapshotCommit: "c", createdAt: 1,
      state: "hibernated", ignoredFilesExcluded: true }];
    const { service } = harness([gone, live], { resolveProject: undefined });
    const scan = await service.scan({ steps: ["threads"] });
    expect(scan.threads.projects).toMatchObject([{ key: repo, idle: [{ threadId: "gone" }] }]);
  });

  it("matches the nearest missing snapshot through a surviving alias without crossing a handoff or live root", async () => {
    const root = await realpath(await tempRoot());
    const alias = path.join(root, "alias");
    const base = path.join(root, "base");
    await mkdir(base);
    await symlink(base, alias, process.platform === "win32" ? "junction" : "dir");
    const checkout = path.join(base, "outer", "checkout");
    const repository = path.join(root, "repo");
    const cwd = path.join(alias, "outer", "checkout", "src");
    const item = candidate("owner", { cwd });
    item.thread.linkedDirectories = [];
    item.thread.projectKey = cwd;
    const snapshot = { id: "s", threadId: "owner", backend: "codex" as const, worktreePath: checkout,
      repositoryPath: repository, snapshotRef: "refs/codex/snapshots/s", snapshotCommit: "c", createdAt: 1,
      state: "hibernated" as const, ignoredFilesExcluded: true };
    item.thread.worktreeSnapshots = [
      { ...snapshot, id: "outer", worktreePath: path.dirname(checkout), repositoryPath: root }, snapshot,
    ];
    const { service } = harness([item], { resolveProject: undefined });
    const project = async () => (await service.scan({ steps: ["threads"] })).threads.projects[0]?.key;
    expect(await project()).toBe(repository);
    item.thread.linkedDirectories = [{ id: "pwragent-handoff:owner", kind: "worktree",
      path: root, label: "handoff", worktreePath: cwd }];
    expect(await project()).toBe(root);
    item.thread.linkedDirectories = [];
    await mkdir(checkout, { recursive: true });
    expect(await project()).toBe(cwd);
  });

  it.each(["swap", "both", "additional", "growth"] as const)("limits snapshot approval to the path and size shown at review (%s)", async (change) => {
    const current = path.resolve("/worktrees/new");
    const retained = path.resolve("/worktrees/old");
    const item = candidate("owner", { cwd: current });
    item.overlay = { retainedWorktrees: [{ id: "old", kind: "worktree", label: "old", path: "/projects/app",
      worktreePath: retained }] } as ThreadArchiveCandidate["overlay"];
    const { service, deps, workspaces } = harness([item]);
    const big = { kind: "overLimit" as const, files: 1, bytes: 1000, limitBytes: 100, largest: [] };
    const approved = change === "additional" ? current : retained;
    workspaces.set(approved, big);
    const scan = await service.scan({ steps: ["threads"], rules: { keepPerProject: 0 } });
    expect(scan.threads.projects[0]?.idle[0]?.worktreePath).toBe(approved);
    if (change === "swap") workspaces.set(retained, { kind: "clean" });
    if (change === "growth") workspaces.set(retained, { ...big, bytes: 1090 });
    else workspaces.set(change === "additional" ? retained : current, big);
    const run = await service.apply({ scanId: scan.scanId,
      archive: [{ backend: "codex", threadId: "owner", overLimit: "snapshotAll" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    if (change === "growth") {
      expect(vi.mocked(deps.archiveFamily).mock.calls[0]?.[1]).toEqual({
        preserveWorktrees: false, snapshotLimit: { worktreePath: retained, bytes: 1100 },
      });
    } else {
      expect(deps.archiveFamily).not.toHaveBeenCalled();
      expect(run.steps[0]).toMatchObject({ kept: 1, failed: 0 });
    }
  });

  it("gives missing checkouts one quota per repository across handoffs and provider order", async () => {
    const root = await tempRoot();
    const repository = path.join(root, "app");
    const other = path.join(root, "other");
    const rows = ["old", "recent", "separate"].map((id, index) => {
      const cwd = path.join(root, id);
      const row = candidate(id, { cwd, daysIdle: 30 - index });
      row.thread.projectKey = cwd;
      row.thread.linkedDirectories = [];
      const snapshot = { id, backend: "codex" as const, threadId: id, worktreePath: cwd,
        repositoryPath: index === 2 ? other : repository, snapshotRef: "refs/codex/snapshots/" + id,
        snapshotCommit: "c", createdAt: 1, state: "hibernated" as const, ignoredFilesExcluded: true };
      row.overlay = { worktreeSnapshots: [
        { ...snapshot, worktreePath: path.join(root, "previous"), repositoryPath: other, createdAt: 2 },
        snapshot,
      ] } as ThreadArchiveCandidate["overlay"];
      return row;
    });
    // Keeping the newest thread per repository should offer only the older of the two siblings.
    for (const order of [rows, [...rows].reverse()]) {
      const { service } = harness(order, { resolveProject: undefined });
      for (const projectKey of [undefined, repository]) {
        const review = await service.scan({ steps: ["threads"], projectKey });
        expect(review.threads.projects.flatMap((project) => project.idle.map((row) => [project.key, row.threadId])))
          .toEqual([[repository, "old"]]);
      }
    }
  });

  it("uses live Git evidence if another repository occupies the hibernated path", async () => {
    const root = await tempRoot();
    const { repo } = await gitRepo(root);
    const cwd = path.join(root, "reused");
    const row = candidate("moved", { cwd });
    row.thread.worktreeSnapshots = [{ id: "snapshot", backend: "codex", threadId: "moved",
      worktreePath: cwd, repositoryPath: path.join(root, "original"), snapshotRef: "refs/codex/snapshots/s",
      snapshotCommit: "c", createdAt: 1, state: "hibernated", ignoredFilesExcluded: true }];
    const { service } = harness([row], { resolveProject: undefined });
    const project = async () => (await service.scan({ steps: ["threads"] })).threads.projects[0]?.key;
    expect(await project()).toBe(path.join(root, "original"));
    await execFileAsync("git", ["-C", repo, "worktree", "add", "--detach", cwd]);
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
    expect(await project()).toBe(path.resolve(path.dirname(stdout.trim())));
  });

  it("shares a checkout inspection across archive rows but rechecks it before applying", async () => {
    const cwd = "/w/shared";
    const { service, deps, workspaces } = harness([candidate("a", { cwd }), candidate("b", { cwd })]);
    const scan = await service.scan({ steps: ["threads"], rules: { mode: "count", keepPerProject: 0 } });
    expect(scan.threads.projects[0]?.idle).toHaveLength(2);
    expect(deps.inspectWorkspace).toHaveBeenCalledTimes(1);
    workspaces.set(cwd, { keep: "Commits on no branch" });
    const run = await service.apply({ scanId: scan.scanId, archive: [{ backend: "codex", threadId: "a" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(deps.inspectWorkspace).toHaveBeenCalledTimes(2);
    expect(deps.archiveFamily).not.toHaveBeenCalled();
    expect(run.problems).toContainEqual(expect.objectContaining({ threadId: "a", reason: "Commits on no branch" }));
  });

  it("normalizes the retired ignored-file rule so older requests cannot restore the blocker", async () => {
    const { service } = harness([]);
    const scan = await service.scan({ rules: { rebuildableOutputIsClean: false } });
    expect(scan.rules.rebuildableOutputIsClean).toBe(true);
  });

  it("classifies output only in positively owned checkouts, regardless of unrelated inventory paths", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (unknownCount) => {
      const owner = candidate("owned", { cwd: "/fixture/owned" });
      const unknown = Array.from({ length: unknownCount }, (_, index) => `/other-profile/checkout-${index}`);
      const scans: string[] = [];
      const row = (checkout: string) => ({ kind: "cargo" as const, checkoutPath: checkout,
        outputPath: `${checkout}/target/debug`, manifestPath: `${checkout}/Cargo.toml`, space: { allocatedBytes: 4096 } });
      const audit = { candidates: [], kept: {}, emptyFolders: 0, unreferenced: unknown,
        inventory: { roots: [], paths: ["/fixture/owned", ...unknown], repositories: ["/unrelated-primary"], providers: [],
          owners: [{ path: "/fixture/owned", threads: [{ backend: "codex", threadId: "owned", title: owner.thread.title }], candidates: [owner] }] } };
      const { service, deps } = harness([owner], { auditArchivedCheckouts: async () => audit,
        buildOutputs: { scan: async (roots) => {
          scans.push(...roots);
          return { items: [...roots, "/unexpected-detector-result"].map((checkout) => ({ row: row(checkout), identity: "fixture" })), kept: [] };
        }, remove: async () => ({}) },
      });
      const scan = await service.scan({ steps: ["checkouts"] });
      expect(scans).toEqual(["/fixture/owned"]);
      expect(scan.checkouts.buildOutputs).toHaveLength(1);
      expect(scan.checkouts.buildOutputs![0]).toMatchObject({ checkoutPath: "/fixture/owned", threads: [{ backend: "codex", threadId: "owned" }] });
      expect(scan.checkouts.items.some((item) => item.kind === "unreferenced")).toBe(false);
      expect(deps.archiveFamily).not.toHaveBeenCalled();
    }), { numRuns: 8 });
  });

  it("classifies each shared checkout once, aggregates unique profiles and retains every identified owner", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.option(fc.nat({ max: 1_000_000 }), { nil: undefined }), { minLength: 1, maxLength: 6 }),
      fc.boolean(), async (sizes, incomplete) => {
        const checkout = path.resolve("/fixture/repo");
        const active = candidate("active", { cwd: checkout });
        const archived = candidate("archived", { cwd: checkout });
        const rows = sizes.map((bytes, index) => ({ row: { kind: "cargo" as const, checkoutPath: checkout,
          outputPath: path.join(checkout, "target", `profile-${index}`), manifestPath: path.join(checkout, "Cargo.toml"),
          ...(bytes !== undefined ? { space: { allocatedBytes: bytes } } : {}) }, identity: "fixture" }));
        const scanOutputs = vi.fn(async () => ({ items: [...rows, rows[0]!],
          kept: incomplete ? [{ path: path.join(checkout, "target", "busy"), reason: "Cargo build in progress" }] : [] }));
        const { service } = harness([active], {
          hibernation: { getPolicy: () => ({ enabled: true, idleDays: 7, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
            keepReason: () => ({ target: checkout, keep: "Watching a PR" }),
            inspect: async () => ({ files: 0, bytes: 0 }), hibernate: async () => true },
          auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0,
            inventory: { roots: [], paths: [checkout], providers: [],
              owners: [{ path: checkout, threads: [], candidates: [active, archived] }] } }),
          buildOutputs: { scan: scanOutputs, remove: async () => ({}) },
        });
        const scan = await service.scan({ steps: ["hibernate", "checkouts"] });
        expect(scanOutputs).toHaveBeenCalledTimes(1);
        expect(scan.checkouts.buildOutputs).toHaveLength(sizes.length);
        expect(scan.checkouts.buildOutputs!.every((row) => row.threads?.map((thread) => thread.threadId).join() === "active,archived")).toBe(true);
        const measured = sizes.filter((size) => size !== undefined);
        expect(scan.hibernate!.coverage!.keptCheckouts![0]!.rebuildableOutput).toEqual([{
          kind: "cargo", ...(measured.length ? { allocatedBytes: measured.reduce((sum, value) => sum + value, 0) } : {}),
          ...(incomplete || measured.length !== sizes.length ? { lowerBound: true } : {}),
        }]);
        expect(scan.hibernate!.items).toEqual([]);
      }), { numRuns: 30 });
  });

  it("matches fresh provider ownership before deleting an output", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("codex" as const, "claude" as const, "acp:grok" as const),
      fc.constantFrom("same", "descendant", "ancestor", "moved", "unreadable", "missing"), async (backend, state) => {
        const owner = candidate("owner", { cwd: "/fixture/repo" });
        owner.thread.source = backend;
        const row = { kind: "cargo" as const, checkoutPath: "/fixture/repo", outputPath: "/fixture/repo/target/debug",
          manifestPath: "/fixture/repo/Cargo.toml", space: { allocatedBytes: 1024 } };
        const remove = vi.fn(async () => ({ allocatedBytesRemoved: 1024 }));
        const { service } = harness([owner], {
          auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0,
            inventory: { roots: [], paths: [row.checkoutPath], providers: [],
              owners: [{ path: row.checkoutPath, threads: [], candidates: [owner] }] } }),
          refreshCandidate: async () => {
            if (state === "missing") throw new Error("Provider no longer has the thread");
            const cwd = state === "ancestor" ? "/fixture" : state === "moved" ? "/other/repo"
              : state === "descendant" ? "/fixture/repo/src" : row.checkoutPath;
            const refreshed = candidate("owner", { cwd });
            refreshed.thread.source = backend;
            if (state === "unreadable") refreshed.unreadable = true;
            return refreshed;
          },
          buildOutputs: { scan: async () => ({ items: [{ row, identity: "fixture" }], kept: [] }), remove },
        });
        const scan = await service.scan({ steps: ["checkouts"] });
        const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
          removeBuildOutputs: [{ outputPath: row.outputPath }] });
        const allowed = state === "same" || state === "descendant";
        expect(remove).toHaveBeenCalledTimes(allowed ? 1 : 0);
        expect(run.steps.find((item) => item.step === "checkouts")).toMatchObject({ done: allowed ? 1 : 0, kept: allowed ? 0 : 1, failed: 0 });
      }), { numRuns: 40 });
  });

  it("lets the event loop run while the hibernate step skips a long run of threads", async () => {
    const candidates = Array.from({ length: 1000 }, (_, index) => candidate(`t${index}`));
    let ticks = 0;
    let running = true;
    const tick = () => { ticks += 1; if (running) setImmediate(tick); };
    setImmediate(tick);
    const seen: number[] = [];
    const { service } = harness(candidates, {
      hibernation: {
        getPolicy: () => ({ enabled: true, idleDays: 7, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
        // Kept on thread state with no checkout: nothing else is awaited.
        keepReason: () => { seen.push(ticks); return { keep: "No worktree checkout" }; },
        inspect: async () => ({ files: 0, bytes: 0 }), hibernate: async () => true,
      },
    });
    try {
      const scan = await service.scan({ steps: ["hibernate"] });
      expect(scan.hibernate!.items).toEqual([]);
    } finally {
      running = false;
    }
    expect(seen).toHaveLength(1000);
    // Without a yield the whole step runs in one macrotask.
    expect(new Set(seen).size).toBeGreaterThanOrEqual(Math.floor(1000 / 64));
  });

  it("classifies a kept owned checkout during ordinary hibernation review without making it eligible", async () => {
    const checkout = path.resolve("/fixture/recent");
    const owner = candidate("recent", { cwd: checkout });
    const output = { kind: "cargo" as const, checkoutPath: checkout, outputPath: path.join(checkout, "target", "debug"),
      manifestPath: path.join(checkout, "Cargo.toml"), space: { allocatedBytes: 9000 } };
    const { service } = harness([owner], { measureAllocation: async () => ({ allocatedBytes: 10000 }),
      hibernation: {
        getPolicy: () => ({ enabled: true, idleDays: 7, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
        keepReason: () => ({ target: checkout, keep: "Recently active" }),
        inspect: async () => ({ files: 0, bytes: 0 }), hibernate: async () => true,
      },
      buildOutputs: { scan: async () => ({ items: [{ row: output, identity: "fixture" }], kept: [] }), remove: async () => ({}) },
    });
    const scan = await service.scan({ steps: ["hibernate"] });
    expect(scan.hibernate!.items).toEqual([]);
    expect(scan.hibernate!.coverage!.keptCheckouts![0]).toMatchObject({ reason: "Recently active",
      rebuildableOutput: [{ kind: "cargo", allocatedBytes: 9000 }] });
  });

  it("revalidates the thread association before clearing a reviewed build output", async () => {
    const owner = candidate("moved", { cwd: "/fixture/owned" });
    const row = { kind: "cargo" as const, checkoutPath: "/fixture/owned", outputPath: "/fixture/owned/target/debug",
      manifestPath: "/fixture/owned/Cargo.toml", space: { allocatedBytes: 4096 } };
    const remove = vi.fn(async () => ({ allocatedBytesRemoved: 4096 }));
    const audit = { candidates: [], kept: {}, emptyFolders: 0, inventory: { roots: [], paths: [row.checkoutPath], providers: [],
      owners: [{ path: row.checkoutPath, threads: [{ backend: "codex", threadId: owner.thread.id, title: owner.thread.title }], candidates: [owner] }] } };
    const { service } = harness([owner], { auditArchivedCheckouts: async () => audit,
      refreshCandidate: async () => candidate("moved", { cwd: "/fixture/new-checkout" }),
      buildOutputs: { scan: async () => ({ items: [{ row, identity: "fixture" }], kept: [] }), remove },
    });
    const scan = await service.scan({ steps: ["checkouts"] });
    const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
      removeBuildOutputs: [{ outputPath: row.outputPath }] });
    expect(remove).not.toHaveBeenCalled();
    expect(run.steps.find((item) => item.step === "checkouts")).toMatchObject({ done: 0, kept: 1 });
  });

  it("rechecks work activity rather than view acknowledgements between hibernation review and apply", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("view", "work", "restore"), async (change) => {
      const original = candidate("reviewed", { cwd: "/fixture/reviewed" });
      const refreshed = { ...original, thread: { ...original.thread },
        overlay: { backend: "codex" as const, threadId: "reviewed", extraLinkedDirectories: [],
          ...(change === "view" ? { lastSeenAt: NOW } : {}),
          ...(change === "restore" ? { archiveRestoredAt: NOW } : {}),
        } };
      if (change === "work") refreshed.thread.updatedAt = NOW;
      const hibernate = vi.fn(async () => true);
      const { service } = harness([original], { refreshCandidate: async () => refreshed,
        hibernation: {
          getPolicy: () => ({ enabled: true, idleDays: 1, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
          keepReason: () => ({ target: "/fixture/reviewed" }), inspect: async () => ({ files: 0, bytes: 0 }), hibernate,
        },
      });
      const scan = await service.scan({ steps: ["hibernate"] });
      const run = await service.apply({ scanId: scan.scanId, archive: [], hibernate: [{ backend: "codex", threadId: "reviewed" }],
        removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
      expect(run.steps.find((row) => row.step === "hibernate")).toMatchObject({ done: change === "view" ? 1 : 0, kept: change === "view" ? 0 : 1 });
      expect(hibernate).toHaveBeenCalledTimes(change === "view" ? 1 : 0);
    }), { numRuns: 15 });
  });

  it("preserves every kept path's real owners and watch links without offering it for hibernation", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.record({
      owners: fc.integer({ min: 1, max: 3 }),
      kept: fc.boolean(),
      measured: fc.boolean(),
    }), { minLength: 11, maxLength: 15 }), async (model) => {
      const rows = model.flatMap((entry, index) => Array.from({ length: entry.owners }, (_, owner) => {
        const backend = ["codex", "claude", "acp:grok"][owner]! as ThreadArchiveCandidate["thread"]["source"];
        const row = candidate(`thread-${index}`, { cwd: `/worktrees/${index}/project`, parent: owner ? "remote-parent" : undefined });
        row.thread.source = backend;
        row.thread.title = `Project ${index}, owner ${owner}`;
        row.overlay = { backend, threadId: row.thread.id, extraLinkedDirectories: [],
          gitBranch: `fix/project-${index}`, lastSeenAt: NOW - DAY,
          ...(owner ? { parentThreadId: "remote-parent", parentThreadInstanceId: "peer" } : {}),
        };
        return Object.assign(row, { activePrWatch: entry.kept, activePrWatches: [{
          watchId: `watch-${index}-${owner}`, backend, threadId: row.thread.id,
          prKey: `github.com/example/project/${index + 1}`, prUrl: `https://github.com/example/project/pull/${index + 1}`,
          prNumber: index + 1, prTitle: `Project ${index} fix`, headSha: "head", notifyOn: [], createdAt: NOW, failureHandledByAutoFix: false,
        }] });
      }));
      const { service, deps } = harness(rows, {
        measureAllocation: async (target) => model[Number(target.split("/")[2])]!.measured ? { allocatedBytes: 4096 } : undefined,
        hibernation: {
          getPolicy: () => ({ enabled: true, idleDays: 1, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
          keepReason: (row) => ({ target: row.thread.linkedDirectories[0]!.worktreePath,
            ...(row.activePrWatch ? { keep: "Watching a PR" } : {}) }),
          inspect: async () => ({ files: 0, bytes: 0 }), hibernate: async () => true,
        },
      });
      const scan = await service.scan({ steps: ["hibernate"] });
      const coverage = scan.hibernate!.coverage!;
      const kept = coverage.keptCheckouts ?? [];
      expect(kept.map((row) => row.path).sort()).toEqual(model.flatMap((entry, index) => entry.kept ? [`/worktrees/${index}/project`] : []).sort());
      for (const row of kept) {
        const index = Number(row.path.split("/")[2]);
        expect(row).toMatchObject({ reason: "Watching a PR", ...(model[index]!.measured ? { allocatedBytes: 4096 } : {}) });
        if (!model[index]!.measured) expect(row.allocatedBytes).toBeUndefined();
        expect(row.threads).toEqual(rows.filter((owner) => owner.thread.linkedDirectories[0]!.worktreePath === row.path).map((owner) => ({
          backend: owner.thread.source, threadId: owner.thread.id, title: owner.thread.title,
          branch: owner.overlay!.gitBranch, lastActivityAt: owner.thread.updatedAt,
          pullRequests: [{ url: owner.activePrWatches[0]!.prUrl, number: index + 1, title: `Project ${index} fix` }],
        })));
        expect(scan.hibernate!.items.some((item) => item.worktreePath === row.path)).toBe(false);
      }
      expect(coverage.largestKept).toEqual([...kept].sort((a, b) => (b.allocatedBytes ?? -1) - (a.allocatedBytes ?? -1)).slice(0, 10));
      expect(deps.archiveFamily).not.toHaveBeenCalled();
      expect(deps.removeArchivedCheckouts).not.toHaveBeenCalled();
    }), { numRuns: 20 });
  });

  it("keeps archived-audit owner context for all kept paths, including paths with no known owner", async () => {
    const owner = { backend: "claude", threadId: "owner", title: "Investigate widget layout", branch: "fix/widget", lastActivityAt: NOW };
    const paths = Array.from({ length: 12 }, (_, index) => `/worktrees/archived-${index}/project`);
    const audit = { candidates: [], kept: {}, emptyFolders: 0, inventory: { roots: ["/worktrees"], paths,
      providers: [{ backend: "claude", threads: 1 }],
      keptPaths: paths.map((target) => ({ path: target, reason: "Used by an active thread" })),
      owners: paths.map((target, index) => ({ path: target, threads: index === 0 ? [owner] : [],
        candidates: [candidate(`owner-${index}`, { cwd: target })] })),
    } };
    const { service } = harness([], { auditArchivedCheckouts: async () => audit, measureAllocation: async () => ({ allocatedBytes: 1024 }) });
    const scan = await service.scan({ steps: ["checkouts"] });
    expect(scan.checkouts.coverage!.keptCheckouts).toHaveLength(paths.length);
    expect(scan.checkouts.coverage!.keptCheckouts![0]).toMatchObject({ path: paths[0], threads: [owner] });
    expect(scan.checkouts.coverage!.keptCheckouts!.slice(1).every((row) => !row.threads?.length)).toBe(true);
    expect(scan.checkouts.items).toEqual([]);
  });

  it("allows the agent to plan only reviewed Cargo output and describes cache-only cleanup accurately", async () => {
    const scan = await harness([]).service.scan({ steps: ["checkouts"] });
    scan.checkouts.buildOutputs = [0, 1].map((index) => ({ kind: "cargo", checkoutPath: `/fixture/${index}`,
      outputPath: `/fixture/${index}/target/debug`, manifestPath: `/fixture/${index}/Cargo.toml` }));
    fc.assert(fc.property(fc.array(fc.nat({ max: 3 }), { minLength: 1, maxLength: 10 }), (selection) => {
      const plan = planThreadMaintenanceApply({ scanId: scan.scanId,
        removeBuildOutputs: selection.map((index) => ({ outputPath: `/fixture/${index}/target/debug` })) }, scan, { backend: "codex", threadId: "caller" });
      if (selection.some((index) => index >= 2)) expect(plan).toHaveProperty("error");
      else {
        expect(plan).not.toHaveProperty("error");
        if ("error" in plan) throw new Error(plan.error);
        expect(plan.request.removeBuildOutputs).toHaveLength(new Set(selection).size);
        const question = threadMaintenanceConfirmationQuestion(plan.summary);
        expect(question).toContain("Only compiled Cargo output");
        expect(question).not.toContain("recovery snapshots");
      }
    }));
  });

  it("offers build output independently of whole-checkout eligibility and retains reviewed targets", async () => {
    const row = { kind: "cargo" as const, checkoutPath: "/fixture/repo", outputPath: "/fixture/repo/target/debug",
      manifestPath: "/fixture/repo/Cargo.toml", space: { allocatedBytes: 32 * 2 ** 30 } };
    const remove = vi.fn(async () => ({ allocatedBytesRemoved: row.space.allocatedBytes }));
    const owner = candidate("recent", { daysIdle: 0, cwd: row.checkoutPath });
    const { service } = harness([owner], {
      auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0,
        inventory: { roots: [], paths: [row.checkoutPath], providers: [],
          owners: [{ path: row.checkoutPath, threads: [], candidates: [owner] }] } }),
      inspectWorkspace: async () => ({ keep: "Commits on no branch" }),
      buildOutputs: { scan: async () => ({ items: [{ row, identity: "fixture" }], kept: [] }), remove },
    });
    const scan = await service.scan({ steps: ["checkouts"] });
    expect(scan.checkouts.items).toEqual([]);
    expect(scan.checkouts.buildOutputs).toEqual([row]);
    const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [],
      removeEmptyFolders: false, removeBuildOutputs: [{ outputPath: row.outputPath }, { outputPath: row.outputPath }] });
    expect(remove).toHaveBeenCalledOnce();
    expect(run.steps.find((step) => step.step === "checkouts"))
      .toMatchObject({ done: 1, failed: 0, allocatedBytesRemoved: row.space.allocatedBytes });
  });

  it("matches the selected-profile model for duplicates, missing, busy and failed output", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("done", "missing", "busy", "error"), { maxLength: 8 }), fc.array(fc.nat({ max: 10 }), { maxLength: 14 }), async (states, selection) => {
      const rows = states.map((_, index) => ({ kind: "cargo" as const, checkoutPath: `/fixture/${index}`,
        outputPath: `/fixture/${index}/target/debug`, manifestPath: `/fixture/${index}/Cargo.toml`, space: { allocatedBytes: (index + 1) * 1024 } }));
      const called: string[] = [];
      const owners = rows.map((row, index) => candidate(String(index), { cwd: row.checkoutPath }));
      const { service } = harness(owners, {
        auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0,
          inventory: { roots: [], paths: rows.map((row) => row.checkoutPath), providers: [],
            owners: rows.map((row, index) => ({ path: row.checkoutPath, threads: [], candidates: [owners[index]!] })) } }),
        buildOutputs: {
        scan: async () => ({ items: rows.map((row) => ({ row, identity: "fixture" })), kept: [] }),
        remove: async ({ row }) => {
          called.push(row.outputPath);
          const index = rows.findIndex((item) => item.outputPath === row.outputPath);
          if (states[index] === "error") throw new Error("fixture error");
          if (states[index] === "missing") return { alreadyGone: true };
          if (states[index] === "busy") return { kept: "Cargo build in progress" };
          return { allocatedBytesRemoved: rows[index]!.space.allocatedBytes };
        },
      } });
      const scan = await service.scan({ steps: ["checkouts"] });
      const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
        removeBuildOutputs: selection.map((index) => ({ outputPath: `/fixture/${index}/target/debug` })) });
      const selected = [...new Set(selection)];
      const count = (state: string) => selected.filter((index) => states[index] === state).length;
      const step = run.steps.find((item) => item.step === "checkouts")!;
      expect(step).toMatchObject({ done: count("done"), kept: count("busy"), failed: count("error") + selected.filter((index) => index >= states.length).length });
      expect(step.allocatedBytesRemoved ?? 0).toBe(selected.filter((index) => states[index] === "done").reduce((total, index) => total + rows[index]!.space.allocatedBytes, 0));
      expect([...called].sort()).toEqual(selected.filter((index) => index < states.length).map((index) => rows[index]!.outputPath).sort());
      expect(run.items?.map((item) => item.path)).toEqual(selected.map((index) => `/fixture/${index}/target/debug`));
    }), { numRuns: 20 });
  });

  it("keeps measured allocation and coverage in bounded agent tool results", async () => {
    const scan = await harness([]).service.scan({ steps: ["checkouts"] });
    fc.assert(fc.property(fc.array(fc.nat({ max: 1_000_000 }), { maxLength: 140, size: "max" }), (sizes) => {
      scan.hibernate = { idleDays: 3, maxSnapshotMb: 100, removeRebuildableOutput: true, checked: sizes.length, kept: {},
        coverage: { roots: [], providers: [{ backend: "codex", threads: sizes.length }] },
        items: sizes.map((bytes, index) => ({ backend: "codex", threadId: String(index), title: "Fixture",
          worktreePath: `/fixture/${index}`, lastActivityAt: NOW, files: 0, bytes: 0, space: { allocatedBytes: bytes } })) };
      const summary = summarizeThreadMaintenanceScan(scan);
      expect(summary.hibernate?.coverage).toEqual(scan.hibernate.coverage);
      expect(summary.hibernate?.items.map((item) => item.space)).toEqual(scan.hibernate.items.slice(0, 100).map((item) => item.space));
      scan.checkouts.buildOutputs = sizes.map((bytes, index) => ({ kind: "cargo", checkoutPath: `/fixture/${index}`,
        outputPath: `/fixture/${index}/target/debug`, manifestPath: `/fixture/${index}/Cargo.toml`, space: { allocatedBytes: bytes } }));
      const complete = summarizeThreadMaintenanceScan(scan);
      expect(complete.checkouts.buildOutputCount).toBe(sizes.length);
      expect(complete.checkouts.buildOutputSpace?.allocatedBytes).toBe(sizes.reduce((sum, value) => sum + value, 0));
      expect(complete.checkouts.buildOutputs).toHaveLength(Math.min(100, sizes.length));
    }));
  });

  it("bounds kept-checkout context in agent results while the dialog retains the complete review", async () => {
    const scan = await harness([]).service.scan({ steps: ["checkouts"] });
    fc.assert(fc.property(fc.integer({ min: 101, max: 130 }), (count) => {
      const coverage = { roots: [], keptCheckouts: Array.from({ length: count }, (_, index) => ({
        path: `/fixture/${index}`, reason: "Watching a PR", allocatedBytes: count - index,
        threads: [{ backend: "codex", threadId: String(index), title: `Fixture ${index}` }],
      })) };
      scan.checkouts.coverage = coverage;
      scan.hibernate = { idleDays: 3, maxSnapshotMb: 100, removeRebuildableOutput: true,
        checked: count, items: [], kept: {}, coverage };
      const summary = summarizeThreadMaintenanceScan(scan);
      expect(summary.checkouts.coverage?.keptCheckouts).toEqual(coverage.keptCheckouts.slice(0, 100));
      expect(summary.hibernate?.coverage?.keptCheckouts).toEqual(coverage.keptCheckouts.slice(0, 100));
      expect(summary.checkouts.truncated).toBe(true);
      expect(summary.hibernate?.truncated).toBe(true);
      expect(scan.checkouts.coverage.keptCheckouts).toHaveLength(count);
    }), { numRuns: 10 });
  });

  it("never counts a confirmed missing checkout as space on disk", async () => {
    const measureAllocation = vi.fn(async () => ({ allocatedBytes: 1_000_000 }));
    const { service } = harness([candidate("gone", { cwd: "/gone/checkout" })], {
      isCheckoutOnDisk: async () => false,
      measureAllocation,
      hibernation: { getPolicy: () => ({ enabled: true, idleDays: 1, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
        keepReason: () => ({ target: "/gone/checkout" }), inspect: async () => ({ files: 0, bytes: 0 }), hibernate: async () => true },
    });
    const scan = await service.scan({ steps: ["hibernate"] });
    expect(scan.hibernate).toMatchObject({ checked: 0, items: [], kept: {}, coverage: { roots: [], excluded: [] } });
    expect(measureAllocation).not.toHaveBeenCalled();
  });

  // Model: the idle-checkout step counts and checks exactly the threads whose
  // checkout is on disk, however many other threads (archived or not) the
  // provider list holds. No worktree, a missing one or a hibernated one is
  // not eligible, so it is not reported at all. Archived checkouts are the
  // next step's own inventory, so a thread left out here is offered there.
  it("checks and counts only checkouts on disk, leaving archived checkouts to their own step", async () => {
    const kinds = ["noCheckout", "missing", "hibernated", "onDisk"] as const;
    await fc.assert(fc.asyncProperty(fc.array(fc.record({ kind: fc.constantFrom(...kinds), archived: fc.boolean() }), { maxLength: 30 }),
      async (specs) => {
        const rows = specs.map((spec, index) => {
          const row = candidate(String(index), spec.kind === "noCheckout" ? {} : { cwd: `/${spec.kind}/${index}` });
          if (spec.archived) row.thread.archivedAt = NOW - 10 * DAY;
          return row;
        });
        const kindOf = (target: string) => target.split("/")[1];
        const inspect = vi.fn(async (_target: string) => ({ files: 0, bytes: 0 }));
        const measureAllocation = vi.fn(async () => ({ allocatedBytes: 4096 }));
        const zombies = rows.filter((row) => row.thread.archivedAt !== undefined)
          .map((row) => ({ backend: "codex" as const, threadId: row.thread.id, worktreePath: `/zombie/${row.thread.id}` }));
        const { service } = harness(rows, {
          isCheckoutOnDisk: async (target) => kindOf(target) !== "missing",
          measureAllocation,
          auditArchivedCheckouts: async () => ({ candidates: zombies, kept: {}, emptyFolders: 0 }),
          hibernation: {
            getPolicy: () => ({ enabled: true, idleDays: 1, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
            keepReason: (row) => {
              const target = row.thread.linkedDirectories[0]?.worktreePath;
              return target && kindOf(target) === "hibernated" ? { target, keep: "Already hibernated" } : { target };
            },
            inspect,
            hibernate: async () => true,
          },
        });
        const progress: ScanProgressSnapshot[] = [];
        const scan = await service.scan({ steps: ["hibernate", "checkouts"] }, { onProgress: (next) => progress.push(next) });
        const onDisk = rows.filter((_, index) => specs[index]!.kind === "onDisk").map((row) => row.thread.linkedDirectories[0]!.worktreePath!);
        const checking = progress.filter((item) => item.step === "hibernate" && item.stage === "checking");
        expect(checking.every((item) => item.total === onDisk.length)).toBe(true);
        expect(checking.at(-1)?.processed).toBe(onDisk.length);
        expect(vi.mocked(inspect).mock.calls.map(([target]) => target).sort()).toEqual([...onDisk].sort());
        expect(scan.hibernate?.items.map((row) => row.worktreePath).sort()).toEqual([...onDisk].sort());
        expect(scan.hibernate).toMatchObject({ checked: onDisk.length, kept: {}, coverage: { excluded: [] } });
        expect(scan.hibernate).not.toHaveProperty("alreadyHibernated");
        expect(scan.checkouts.items.map((item) => item.worktreePath).sort()).toEqual(zombies.map((item) => item.worktreePath).sort());
      }), { numRuns: 25 });
  });

  it("publishes provider discovery while the archived audit is still pending", async () => {
    await fc.assert(fc.asyncProperty(fc.nat({ max: 5000 }), async (found) => {
      let release!: () => void;
      let listed!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { listed = resolve; });
      const updates: ScanProgressSnapshot[] = [];
      const { service } = harness([], { auditArchivedCheckouts: async (report) => {
        report?.({ detail: "Reading archived Codex page", found, root: "/arbitrary/checkouts" });
        listed();
        await pending;
        return { candidates: [], kept: {}, emptyFolders: 0 };
      } });
      const scan = service.scan({ steps: ["checkouts"] }, { onProgress: (update) => updates.push(update) });
      await started;
      expect(updates.at(-1)).toMatchObject({ stage: "listing", detail: "Reading archived Codex page", found, root: "/arbitrary/checkouts" });
      release();
      await scan;
    }));
  });

  it("accounts for independent child checkouts across providers and remote-parent links", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("codex", "claude", "acp:grok"), { minLength: 1, maxLength: 12 }), async (backends) => {
      const rows = backends.map((backend, index) => {
        const row = candidate(String(index), { cwd: `/outside/checkout-${index}`, parent: `parent-${index}` });
        row.thread.source = backend as typeof row.thread.source;
        row.overlay = { parentThreadId: `remote-${index}`, parentThreadInstanceId: "peer-machine" } as ThreadArchiveCandidate["overlay"];
        return row;
      });
      const { service } = harness(rows, {
        measureAllocation: async () => ({ allocatedBytes: 4096 }),
        hibernation: {
          getPolicy: () => ({ enabled: true, idleDays: 1, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" }),
          keepReason: (row) => ({ target: row.thread.linkedDirectories[0]?.worktreePath }),
          inspect: async () => ({ files: 0, bytes: 0 }),
          hibernate: async () => true,
        },
      });
      const scan = await service.scan({ steps: ["hibernate"] });
      expect(scan.hibernate?.items.map((row) => row.threadId).sort()).toEqual(rows.map((row) => row.thread.id).sort());
      expect(scan.hibernate?.coverage?.roots.reduce((sum, root) => sum + (root.allocatedBytes ?? 0), 0)).toBe(backends.length * 4096);
      expect(scan.hibernate?.items.every((row) => row.space?.allocatedBytes === 4096 && row.bytes === 0)).toBe(true);
    }));
  });

  it("keeps the newest per project, lists the rest as idle oldest first, and counts every keep reason", async () => {
    const { service, workspaces } = harness([
      candidate("newest", { daysIdle: 1, cwd: "/w/newest" }),
      candidate("old", { daysIdle: 40, cwd: "/w/old" }),
      candidate("older", { daysIdle: 60, cwd: "/w/older" }),
      candidate("pinned", { daysIdle: 90, cwd: "/w/pinned", pinned: true }),
      candidate("env", { daysIdle: 50, cwd: "/w/unretained" }),
    ]);
    workspaces.set("/w/unretained", { keep: "Commits on no branch" });
    workspaces.set("/w/old", { kind: "changes", files: 2, bytes: 40 });
    const scan = await service.scan();
    expect(scan.threads.checked).toBe(5);
    expect(scan.threads.projects).toHaveLength(1);
    const [project] = scan.threads.projects;
    expect(project!.idle.map((row) => row.threadId)).toEqual(["older", "old"]);
    expect(project!.idle[1]!.workspace).toEqual({ kind: "changes", files: 2, bytes: 40 });
    expect(project!.kept).toEqual({ "Pinned thread": 1, "Commits on no branch": 1, "Within the per-project limit": 1 });
    expect(scan.spaceSource).toBe("none");
  });

  it("archives sub-agent threads with their root and never lists them on their own", async () => {
    const { service } = harness([
      candidate("root", { daysIdle: 30, cwd: "/w/root" }),
      candidate("child", { daysIdle: 30, parent: "root" }),
    ], { getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 7 }) });
    const scan = await service.scan();
    expect(scan.threads.checked).toBe(1);
    expect(scan.threads.projects[0]!.idle).toEqual([expect.objectContaining({ threadId: "root", subThreads: 1 })]);
  });

  it("reports a thread whose lookups fail and still scans the rest", async () => {
    const { service } = harness([
      candidate("broken", { cwd: "/w/broken" }),
      candidate("fine", { cwd: "/w/fine" }),
    ], {
      getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 7 }),
      resolveProject: vi.fn(async (item: ThreadArchiveCandidate) => {
        if (item.thread.id === "broken") throw new Error("git worktree list failed");
        return "/projects/app";
      }),
    });
    const scan = await service.scan();
    expect(scan.threads.projects[0]!.idle.map((row) => row.threadId)).toEqual(["fine"]);
    expect(scan.failures).toEqual([{ step: "threads", message: "git worktree list failed", threadId: "broken" }]);
  });

  // The agent tool names a scan before it finishes and reads it back later.
  it("retains a scan under the scanId the caller chose", async () => {
    const { service } = harness([]);
    const scan = await service.scan({ scanId: "tool-scan" });
    expect(scan.scanId).toBe("tool-scan");
    expect(service.getScan("tool-scan")).toBe(scan);
    expect((await service.scan()).scanId).toBe("id-1");
  });

  it("still reports archived checkouts when threads cannot be listed", async () => {
    const root = await tempRoot();
    const { service } = harness([], {
      listCandidates: vi.fn(async () => { throw new Error("provider offline"); }),
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [{ backend: "codex", threadId: "a", worktreePath: path.join(root, "gone") }],
        kept: { "Used by an active thread": 2 }, emptyFolders: 3,
      })),
    });
    const scan = await service.scan();
    expect(scan.threads.skipped).toBe("Threads could not be listed");
    expect(scan.checkouts.items).toEqual([expect.objectContaining({ threadId: "a", kind: "removable" })]);
    expect(scan.checkouts.emptyFolders).toBe(3);
    expect(scan.failures).toEqual([{ step: "threads", message: "provider offline" }]);
  });

  it("lists a checkout whose repository is gone separately, as repositoryGone", async () => {
    const root = await tempRoot();
    const checkout = path.join(root, "worktrees", "abc123", "kiln");
    await mkdir(checkout, { recursive: true });
    const missing = path.join(root, "deleted-repo");
    await writeFile(path.join(checkout, ".git"), `gitdir: ${path.join(missing, ".git", "worktrees", "kiln")}\n`);
    const { service } = harness([], {
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [{ backend: "codex", threadId: "orphan", worktreePath: checkout }], kept: {}, emptyFolders: 0,
      })),
    });
    const scan = await service.scan();
    expect(scan.checkouts.items).toEqual([expect.objectContaining({
      kind: "repositoryGone", worktreePath: checkout, missingRepositoryPath: missing,
    })]);
  });
});

describe("sub-thread parents", () => {
  const child = (id: string, parent: string, options: { pinned?: boolean; daysIdle?: number } = {}): ThreadArchiveCandidate => ({
    ...candidate(id, { cwd: `/w/${id}`, ...options }),
    overlay: { parentThreadId: parent, parentThreadBackend: "codex" } as ThreadArchiveCandidate["overlay"],
  });
  const agePolicy = () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age" as const, inactivityDays: 7 });

  it("offers a parent whose remaining sub-threads would be 2 or fewer, and keeps one that would leave 3", async () => {
    const twoLeft = harness([
      candidate("parent", { cwd: "/w/parent" }),
      child("idle1", "parent"), child("idle2", "parent"),
      child("pinned1", "parent", { pinned: true }), child("pinned2", "parent", { pinned: true }),
    ], { getPolicy: agePolicy });
    const offered = await twoLeft.service.scan();
    expect(offered.threads.projects[0]!.idle.map((row) => row.threadId)).toEqual(expect.arrayContaining(["parent", "idle1", "idle2"]));

    const threeLeft = harness([
      candidate("parent", { cwd: "/w/parent" }),
      child("idle1", "parent"),
      child("pinned1", "parent", { pinned: true }), child("pinned2", "parent", { pinned: true }),
      child("pinned3", "parent", { pinned: true }),
    ], { getPolicy: agePolicy });
    const kept = await threeLeft.service.scan();
    const [project] = kept.threads.projects;
    expect(project!.idle.map((row) => row.threadId)).toEqual(["idle1"]);
    expect(project!.kept["Parent of 3+ sub-threads"]).toBe(1);
  });

  it("keeps a parent at run time when the operator archives it without enough of its sub-threads", async () => {
    const { service, deps } = harness([
      candidate("parent", { cwd: "/w/parent", daysIdle: 40 }),
      child("a", "parent"), child("b", "parent"), child("c", "parent"),
    ], { getPolicy: agePolicy });
    const scan = await service.scan();
    expect(scan.threads.projects[0]!.idle).toHaveLength(4);
    const onlyParent = await service.apply({ scanId: scan.scanId, archive: [{ backend: "codex", threadId: "parent" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(onlyParent.problems).toEqual([expect.objectContaining({ threadId: "parent", kind: "kept",
      reason: "Would leave 3 sub-threads without their parent" })]);
    expect(deps.archiveFamily).not.toHaveBeenCalled();

    const rescan = await service.scan();
    const withChild = await service.apply({ scanId: rescan.scanId,
      archive: [{ backend: "codex", threadId: "parent" }, { backend: "codex", threadId: "a" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(withChild.problems).toEqual([]);
    // The sub-thread is archived before its parent, so it keeps its place.
    expect(vi.mocked(deps.archiveFamily).mock.calls.map(([family]) => family[0]!.thread.id)).toEqual(["a", "parent"]);
  });

  it("counts a parent's sub-threads on peers at scan and at run time", async () => {
    const peerChildren = (count: number) => new Map([["codex:parent",
      Array.from({ length: count }, (_, index) => peerSubthreadKey("pwr_peer", "codex", `p${index}`))]]);
    const family = () => [candidate("parent", { cwd: "/w/parent", daysIdle: 40 }), child("a", "parent")];
    // One local and two peer sub-threads: archiving them all leaves the 2 peers.
    const offered = harness(family(), { getPolicy: agePolicy, listPeerSubthreads: vi.fn(async () => peerChildren(2)) });
    const scan = await offered.service.scan();
    expect(scan.threads.projects[0]!.idle.map((row) => row.threadId)).toEqual(expect.arrayContaining(["parent", "a"]));
    // A third peer sub-thread appears after the scan: the run keeps the parent.
    vi.mocked(offered.deps.listPeerSubthreads!).mockResolvedValue(peerChildren(3));
    const run = await offered.service.apply({ scanId: scan.scanId,
      archive: [{ backend: "codex", threadId: "parent" }, { backend: "codex", threadId: "a" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(run.problems).toEqual([expect.objectContaining({ threadId: "parent", kind: "kept",
      reason: "Would leave 3 sub-threads without their parent" })]);
    expect(vi.mocked(offered.deps.archiveFamily).mock.calls.map(([items]) => items[0]!.thread.id)).toEqual(["a"]);

    const kept = harness(family(), { getPolicy: agePolicy, listPeerSubthreads: vi.fn(async () => peerChildren(3)) });
    const keptScan = await kept.service.scan();
    expect(keptScan.threads.projects[0]!.idle.map((row) => row.threadId)).toEqual(["a"]);
    expect(keptScan.threads.projects[0]!.kept["Parent of 3+ sub-threads"]).toBe(1);
  });

  it("offers no threads when peer sub-threads cannot be read, and keeps a peer parent when the run cannot", async () => {
    const unreadable = harness([candidate("solo", { cwd: "/w/solo", daysIdle: 40 })], { getPolicy: agePolicy,
      listPeerSubthreads: vi.fn(async () => { throw new Error("db locked"); }) });
    const scan = await unreadable.service.scan();
    expect(scan.threads.skipped).toBe(PEER_SUBTHREADS_UNREADABLE);
    expect(scan.threads.projects).toEqual([]);

    const listPeerSubthreads = vi.fn(async () => new Map([["codex:parent", [peerSubthreadKey("pwr_peer", "codex", "p0")]]]));
    const { service, deps } = harness([candidate("parent", { cwd: "/w/parent", daysIdle: 40 }),
      candidate("other", { cwd: "/w/other", daysIdle: 40 })], { getPolicy: agePolicy, listPeerSubthreads });
    const ready = await service.scan();
    listPeerSubthreads.mockRejectedValue(new Error("db locked"));
    const run = await service.apply({ scanId: ready.scanId,
      archive: [{ backend: "codex", threadId: "parent" }, { backend: "codex", threadId: "other" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(run.problems).toEqual([expect.objectContaining({ threadId: "parent", kind: "kept", reason: PEER_SUBTHREADS_UNREADABLE })]);
    expect(vi.mocked(deps.archiveFamily).mock.calls.map(([items]) => items[0]!.thread.id)).toEqual(["other"]);
  });

  it("archives a nested family from the deepest sub-threads up", async () => {
    const { service, deps } = harness([
      candidate("top", { cwd: "/w/top", daysIdle: 40 }),
      child("mid", "top"), child("x", "mid"), child("y", "mid"), child("z", "mid"),
    ], { getPolicy: agePolicy });
    const scan = await service.scan();
    const run = await service.apply({ scanId: scan.scanId,
      archive: ["top", "mid", "x", "y", "z"].map((threadId) => ({ backend: "codex", threadId })),
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
    expect(run.problems).toEqual([]);
    expect(vi.mocked(deps.archiveFamily).mock.calls.map(([family]) => family[0]!.thread.id))
      .toEqual(["x", "y", "z", "mid", "top"]);
  });

  // Rule: an archive that keeps a worktree because someone else locked it
  // still archives the thread, and the run lists that worktree as kept with
  // Git's lock text under its thread, so the operator can unlock it there.
  it("lists each worktree an archive kept for its lock, under the archived thread", async () => {
    const lockedArb = fc.array(fc.array(fc.string({ maxLength: 12 }), { maxLength: 2 }), { minLength: 1, maxLength: 3 });
    await fc.assert(fc.asyncProperty(lockedArb, async (perThread) => {
      const ids = perThread.map((_, index) => `t${index}`);
      const kept = new Map(ids.map((id, index) => [id, perThread[index]!.map((lockReason, lockedIndex) => ({
        reason: "worktree-locked" as const, worktreePath: `/w/${id}/locked-${lockedIndex}`, lockReason,
      }))]));
      const { service } = harness(ids.map((id) => candidate(id, { cwd: `/w/${id}`, daysIdle: 40 })), {
        getPolicy: agePolicy,
        archiveFamily: vi.fn(async (family: ThreadArchiveCandidate[]) => ({ lockedWorktrees: kept.get(family[0]!.thread.id)! })),
      });
      const scan = await service.scan();
      const run = await service.apply({ scanId: scan.scanId, archive: ids.map((threadId) => ({ backend: "codex", threadId })),
        removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
      const items = run.items ?? [];
      expect(items.filter((item) => item.action === "archive").map((item) => item.status)).toEqual(ids.map(() => "done"));
      const lockedRows = items.filter((item) => item.step === "threads" && item.action === "removeCheckout");
      expect(lockedRows.map(({ threadId, path: worktreePath, status, lockReason }) => ({ threadId, worktreePath, status, lockReason })))
        .toEqual(ids.flatMap((id) => kept.get(id)!.map((lock) => ({
          threadId: id, worktreePath: lock.worktreePath, status: "kept", lockReason: lock.lockReason,
        }))));
      expect(new Set(items.map((item) => item.itemId)).size).toBe(items.length);
      expect(run.steps.find((step) => step.step === "threads")).toMatchObject({ done: ids.length, kept: 0, failed: 0 });
    }), { numRuns: 30 });
  });
});

describe("unattributed checkout requests", () => {
  it("never offers or removes an unattributed path, even when an older scan supplied it", async () => {
    await fc.assert(fc.asyncProperty(fc.uniqueArray(fc.integer({ min: 0, max: 100 }), { maxLength: 12 }), async (ids) => {
      const paths = ids.map((id) => `/unknown/${id}`);
      const removeUnreferencedCheckouts = vi.fn(async () => ({ removed: [], kept: [], failed: [] }));
      const { service, deps } = harness([], { removeUnreferencedCheckouts,
        auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0, unreferenced: paths }),
      });
      const scan = await service.scan({ steps: ["checkouts"] });
      expect(scan.checkouts.items).toEqual([]);
      expect(deps.inspectWorkspace).not.toHaveBeenCalled();
      const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [],
        removeUnreferenced: paths.map((worktreePath) => ({ worktreePath })), removeEmptyFolders: false });
      expect(removeUnreferencedCheckouts).not.toHaveBeenCalled();
      expect(run.steps.find((step) => step.step === "checkouts")).toMatchObject({ done: 0, kept: paths.length, failed: 0 });
    }), { numRuns: 20 });
  });
});

describe("ThreadMaintenanceService.apply", () => {
  it("stamps every published snapshot with a larger revision, across runs", async () => {
    const published: ThreadMaintenanceRun[] = [];
    const { service } = harness([candidate("a", { daysIdle: 30, cwd: "/w/a" })], {
      getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 7 }),
      onRun: (run: ThreadMaintenanceRun) => { published.push(run); },
    });
    for (let index = 0; index < 2; index++) {
      const scan = await service.scan();
      const { run, done } = service.start({ scanId: scan.scanId, archive: [{ backend: "codex", threadId: "a" }],
        removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false });
      const finished = await done;
      // The reply the dialog gets is older than the result it may already have.
      expect(run.revision).toBeLessThan(finished.revision);
      expect(service.getRun()).toEqual(finished);
    }
    const revisions = published.map((run) => run.revision);
    expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
    expect(new Set(revisions).size).toBe(revisions.length);
  });

  it("archives selections, keeps one with new activity, and keeps going after a failure", async () => {
    const items = [
      candidate("a", { daysIdle: 30, cwd: "/w/a" }),
      candidate("b", { daysIdle: 31, cwd: "/w/b" }),
      candidate("c", { daysIdle: 32, cwd: "/w/c" }),
    ];
    const archiveFamily = vi.fn(async (family: ThreadArchiveCandidate[]) => {
      if (family[0]!.thread.id === "b") throw new Error("Codex App Server did not answer");
      return true;
    });
    const { service, deps } = harness(items, {
      getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 7 }),
      archiveFamily,
    });
    const scan = await service.scan();
    vi.mocked(deps.refreshCandidate).mockImplementation(async (item) => item.thread.id === "c"
      ? { ...item, thread: { ...item.thread, updatedAt: NOW } }
      : item);
    const run = await service.apply({
      scanId: scan.scanId,
      archive: ["a", "b", "c"].map((threadId) => ({ backend: "codex", threadId })),
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
    });
    expect(run.running).toBe(false);
    expect(run.steps[0]).toEqual({ step: "threads", ran: true, done: 1, kept: 1, failed: 1 });
    expect(run.problems).toEqual([
      expect.objectContaining({ kind: "failed", threadId: "b", reason: "Archive failed", detail: "Codex App Server did not answer" }),
      expect.objectContaining({ kind: "kept", threadId: "c", reason: "New activity during the run" }),
    ]);
  });

  it("needs an explicit choice for changes over the limit and passes that choice through", async () => {
    const items = [candidate("big", { cwd: "/w/big" }), candidate("big2", { cwd: "/w/big2" }), candidate("big3", { cwd: "/w/big3" })];
    const { service, workspaces, deps } = harness(items, {
      getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 7 }),
    });
    for (const id of ["big", "big2", "big3"]) {
      workspaces.set(`/w/${id}`, { kind: "overLimit", files: 1, bytes: 1_000, limitBytes: 100, largest: [] });
    }
    const scan = await service.scan();
    const run = await service.apply({
      scanId: scan.scanId,
      archive: [
        { backend: "codex", threadId: "big" },
        { backend: "codex", threadId: "big2", overLimit: "keepCheckout" },
        { backend: "codex", threadId: "big3", overLimit: "snapshotAll" },
      ],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
    });
    expect(run.problems).toEqual([expect.objectContaining({ threadId: "big", reason: "Changes are over the snapshot limit" })]);
    expect(deps.archiveFamily).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.archiveFamily).mock.calls[0]![1]).toEqual({ preserveWorktrees: true });
    expect(vi.mocked(deps.archiveFamily).mock.calls[1]![1]).toEqual({
      preserveWorktrees: false, snapshotLimit: { worktreePath: "/w/big3", bytes: 1_100 },
    });
  });

  it("moves a reviewed orphan once for a duplicate selection and keeps unselected checkouts", async () => {
    const root = await tempRoot();
    const makeOrphan = async (name: string) => {
      const checkout = path.join(root, "worktrees", name, "kiln");
      await mkdir(checkout, { recursive: true });
      await writeFile(path.join(checkout, ".git"), `gitdir: ${path.join(root, `gone-${name}`, ".git", "worktrees", "kiln")}\n`);
      return checkout;
    };
    const selected = await makeOrphan("one");
    const unselected = await makeOrphan("two");
    const { service, deps } = harness([], {
      measureAllocation: async () => ({ allocatedBytes: 1234 }),
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [selected, unselected].map((worktreePath, index) => ({ backend: "codex", threadId: `t${index}`, worktreePath })),
        kept: {}, emptyFolders: 0,
      })),
    });
    const scan = await service.scan();
    expect(scan.checkouts.items.find((item) => item.worktreePath === selected)?.space?.allocatedBytes).toBe(1234);
    const readSelectedPath = vi.fn(() => selected);
    const selection = { get worktreePath() { return readSelectedPath(); } };
    const run = await service.apply({
      scanId: scan.scanId, archive: [], removeCheckouts: [],
      trashCheckouts: [selection, selection], removeEmptyFolders: false,
    });
    // Each selection is read for its progress row and dispatch, independently of inventory size.
    expect(readSelectedPath.mock.calls.length).toBeLessThanOrEqual(4);
    expect(deps.trashItem).toHaveBeenCalledWith(selected);
    expect(deps.trashItem).toHaveBeenCalledTimes(1);
    expect(run.steps.find((step) => step.step === "checkouts")).toEqual(expect.objectContaining({ step: "checkouts", done: 1 }));
    expect(run.steps.find((step) => step.step === "checkouts")?.allocatedBytesRemoved).toBeUndefined();
    expect(run.items).toEqual([
      expect.objectContaining({ action: "trashCheckout", status: "done", path: selected }),
      expect.objectContaining({ action: "trashCheckout", status: "kept", path: selected, reason: "Duplicate selection" }),
    ]);
    expect(run.items![0]!.allocatedBytesRemoved).toBeUndefined();
    expect(run.problems).toEqual([
      expect.objectContaining({ kind: "kept", path: selected, reason: "Duplicate selection" }),
      expect.objectContaining({ kind: "kept", path: unselected, reason: "Repository no longer exists" }),
    ]);
  });

  it.each(["replace directory", "change repository", "change registration"])("requires a new orphan review after %s", async (change) => {
    const root = await tempRoot();
    const checkout = path.join(root, "worktrees", "one", "project");
    const marker = path.join(checkout, ".git");
    const pointer = (name: string, registration = "project") => `gitdir: ${path.join(root, name, ".git", "worktrees", registration)}\n`;
    await mkdir(checkout, { recursive: true });
    await writeFile(marker, pointer("gone"));
    const { service, deps } = harness([], {
      auditArchivedCheckouts: async () => ({
        candidates: [{ backend: "codex", threadId: "one", worktreePath: checkout }], kept: {}, emptyFolders: 0,
      }),
    });
    const scan = await service.scan();
    expect(scan.checkouts.items[0]?.kind).toBe("repositoryGone");
    if (change === "replace directory") {
      await rename(checkout, path.join(root, "original"));
      await mkdir(checkout);
      await writeFile(marker, pointer("gone"));
    } else {
      await writeFile(marker, change === "change repository" ? pointer("also-gone") : pointer("gone", "other-registration"));
    }
    const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [],
      trashCheckouts: [{ worktreePath: checkout }], removeEmptyFolders: false });
    expect(deps.trashItem).not.toHaveBeenCalled();
    expect(run.items).toEqual([expect.objectContaining({ status: "kept", path: checkout })]);
  });

  it("reports checkouts a stop skipped as kept instead of dropping them", async () => {
    const root = await tempRoot();
    const removable = path.join(root, "worktrees", "r1", "app");
    const orphan = path.join(root, "worktrees", "o1", "app");
    await mkdir(removable, { recursive: true });
    await mkdir(orphan, { recursive: true });
    await writeFile(path.join(orphan, ".git"), `gitdir: ${path.join(root, "gone", ".git", "worktrees", "app")}\n`);
    let service!: ThreadMaintenanceService;
    const built = harness([candidate("a", { cwd: "/w/a" })], {
      getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 7 }),
      archiveFamily: vi.fn(async () => { service.stop(); return true; }),
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [removable, orphan].map((worktreePath, index) => ({ backend: "codex", threadId: `c${index}`, worktreePath })),
        kept: {}, emptyFolders: 0,
      })),
    });
    service = built.service;
    const scan = await service.scan();
    const run = await service.apply({
      scanId: scan.scanId, archive: [{ backend: "codex", threadId: "a" }],
      removeCheckouts: [{ backend: "codex", threadId: "c0", worktreePath: removable }],
      trashCheckouts: [{ worktreePath: orphan }], removeEmptyFolders: false,
    });
    expect(built.deps.removeArchivedCheckouts).not.toHaveBeenCalled();
    expect(built.deps.trashItem).not.toHaveBeenCalled();
    expect(run.steps.find((step) => step.step === "checkouts")).toEqual(expect.objectContaining({ step: "checkouts", kept: 2, done: 0 }));
    expect(run.problems.map((problem) => [problem.path, problem.reason])).toEqual([
      [removable, "Stopped before removing"],
      [orphan, "Stopped before removing"],
    ]);
  });

  it("refuses a second run and an unknown scan", async () => {
    const { service } = harness([]);
    expect(() => service.start({ scanId: "missing", archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false }))
      .toThrow("Scan again");
    const scan = await service.scan();
    let release!: () => void;
    const { service: blocked } = harness([], {
      removeArchivedCheckouts: vi.fn(() => new Promise<ArchivedCheckoutRemoval>((resolve) => {
        release = () => resolve({ removed: [], kept: [], failed: [], emptyFoldersRemoved: 1, emptyFoldersFailed: [] });
      })),
    });
    const blockedScan = await blocked.scan();
    const first = blocked.start({ scanId: blockedScan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: true });
    expect(() => blocked.start({ scanId: blockedScan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: true }))
      .toThrow("already running");
    release();
    await expect(first.done).resolves.toEqual(expect.objectContaining({ running: false }));
    expect(scan.scanId).toBeTruthy();
  });
});

describe("hibernate idle checkouts", () => {
  const off = { enabled: false, idleDays: 5, maxSnapshotMb: 25, removeRebuildableOutput: true, restoreOn: "send" as const };

  function hibernation(overrides: Partial<CheckoutHibernationReviewDeps> = {}): CheckoutHibernationReviewDeps {
    return {
      getPolicy: () => off,
      keepReason: vi.fn((item: ThreadArchiveCandidate) => {
        const target = item.thread.linkedDirectories[0]?.worktreePath;
        return target ? { target } : {};
      }),
      inspect: vi.fn(async (worktreePath: string) => worktreePath === "/w/rebasing"
        ? { keep: "Rebase in progress" }
        : { files: 2, bytes: 900, removedOutput: ["node_modules"] }),
      hibernate: vi.fn(async () => true),
      ...overrides,
    };
  }

  it("runs four hibernations, retains out-of-order history, and drains active work on Stop", async () => {
    const items = Array.from({ length: 9 }, (_, index) => candidate(String(index), { cwd: `/w/${index}` }));
    const gates = new Map<string, () => void>();
    const started: string[] = [];
    let holding = true;
    const { service } = harness(items, { hibernation: hibernation({ hibernate: async (item, _policy, stage) => {
      const id = item.thread.id;
      started.push(id);
      stage?.("removing");
      if (holding) await new Promise<void>((resolve) => gates.set(id, resolve));
      return true;
    } }) });
    const scan = await service.scan({ steps: ["hibernate"] });
    const run = service.start({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
      hibernate: items.map(({ thread }) => ({ backend: thread.source, threadId: thread.id })) });
    try {
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      expect(started).toEqual(["0", "1", "2", "3"]);
      const before = service.getRun()!;
      expect(before.items?.filter((item) => item.status === "running")).toHaveLength(4);
      gates.get("1")!();
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      expect(service.getRun()?.items?.find((item) => item.threadId === "1")).toMatchObject({ status: "done", path: "/w/1" });
      expect(before.items?.find((item) => item.threadId === "1")?.status).toBe("running");
      expect(started).toEqual(["0", "1", "2", "3", "4"]);
      service.stop();
    } finally {
      holding = false;
      for (const release of gates.values()) release();
      await run.done;
    }
    expect(started).toHaveLength(5);
    expect(service.getRun()?.items?.map((item) => item.status)).toEqual(["done", "done", "done", "done", "done", "kept", "kept", "kept", "kept"]);
    expect(service.getRun()?.items?.find((item) => item.threadId === "1")?.finishedOrder).toBe(1);
    expect(service.getRun()?.items?.map((item) => item.finishedOrder).sort((a, b) => a! - b!)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(service.getRun()?.steps.find((step) => step.step === "hibernate")).toMatchObject({ done: 5, kept: 4, failed: 0 });
  });

  it("coalesces live IPC snapshots while keeping reads current and publishing the final outcome immediately", async () => {
    vi.useFakeTimers();
    const published: ThreadMaintenanceRun[] = [];
    let report!: NonNullable<Parameters<CheckoutHibernationReviewDeps["hibernate"]>[2]>;
    let release!: () => void;
    const { service } = harness([candidate("a", { cwd: "/w/a" })], { onRun: (run) => published.push(run),
      hibernation: hibernation({ hibernate: async (_item, _policy, stage) => {
        report = stage!;
        await new Promise<void>((resolve) => { release = resolve; });
        return true;
      } }) });
    // Count item arrays prepared for publication while the IPC timer coalesces revisions.
    const publisher = service as unknown as { publish(snapshot: Pick<ThreadMaintenanceRun, "items">): void };
    const publications = vi.spyOn(publisher, "publish");
    try {
      const scan = await service.scan({ steps: ["hibernate"] });
      const run = service.start({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
        hibernate: [{ backend: "codex", threadId: "a" }] });
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      for (let index = 0; index < 30; index++) report(index % 2 ? "removing" : "checking");
      expect(service.getRun()?.items?.[0]?.stage).toBe("removing");
      expect(published).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(250);
      expect(published).toHaveLength(2);
      expect(published[1]?.items?.[0]?.stage).toBe("removing");
      release();
      await run.done;
      const itemArrays = publications.mock.calls.map(([snapshot]) => snapshot.items).filter(Boolean);
      expect(new Set(itemArrays).size).toBe(1);
      expect(published[1]?.items?.[0]).toMatchObject({ status: "running", stage: "removing" });
      expect(published.at(-1)?.running).toBe(false);
      expect(published.at(-1)?.items?.[0]?.status).toBe("done");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release?.();
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("partitions every requested hibernation into its actual outcome, with a retained directory and stage", async () => {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("done", "kept", "failed"), { minLength: 1, maxLength: 15 }), async (outcomes) => {
      const items = outcomes.map((_outcome, index) => candidate(String(index), { cwd: `/w/${index}` }));
      const { service } = harness(items, { hibernation: hibernation({ hibernate: async (item, _policy, stage) => {
        stage?.("snapshotting");
        stage?.("removing");
        const outcome = outcomes[Number(item.thread.id)];
        if (outcome === "failed") throw new Error("Fixture failure");
        return outcome === "done" ? true : "Fixture kept";
      } }) });
      const scan = await service.scan({ steps: ["hibernate"] });
      const result = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
        hibernate: items.map(({ thread }) => ({ backend: thread.source, threadId: thread.id })) });
      expect(result.items?.map((item) => ({ status: item.status, path: item.path })))
        .toEqual(outcomes.map((status, index) => ({ status, path: `/w/${index}` })));
      const counts = result.steps.find((step) => step.step === "hibernate")!;
      for (const status of ["done", "kept", "failed"] as const) expect(counts[status]).toBe(outcomes.filter((outcome) => outcome === status).length);
    }), { numRuns: 50 });
  });

  it("attributes each duplicate selection's outcome to its operation while another is active", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 4 }), fc.constantFrom("done", "kept", "failed"), async (count, outcome) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      let observeFailures!: () => void;
      const failuresObserved = new Promise<void>((resolve) => { observeFailures = resolve; });
      let failed = 0;
      const { service, deps } = harness([candidate("same", { cwd: "/w/same" })], {
        onError: () => { if (++failed === count - 1) observeFailures(); },
        hibernation: hibernation({ hibernate: async () => {
          await pending;
          if (outcome === "failed") throw new Error("Removal failed");
          return outcome === "done" ? true : "Fixture kept";
        } }),
      });
      const scan = await service.scan({ steps: ["hibernate"] });
      let refreshes = 0;
      vi.mocked(deps.refreshCandidate).mockImplementation(async (item) => {
        const operation = refreshes++;
        if (operation) throw new Error(`Metadata refresh ${operation} failed`);
        return item;
      });
      const run = service.start({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
        hibernate: Array.from({ length: count }, () => ({ backend: "codex", threadId: "same" })) });
      try {
        await failuresObserved;
        expect(service.getRun()?.items?.map((item) => item.status)).toEqual(["running", ...Array(count - 1).fill("failed")]);
        release();
        const result = await run.done;
        expect(result.items?.map((item) => ({ id: item.itemId, status: item.status, detail: item.detail })))
          .toEqual(Array.from({ length: count }, (_, index) => ({ id: `hibernate:${index}`, status: index ? "failed" : outcome,
            detail: index ? `Metadata refresh ${index} failed` : outcome === "failed" ? "Removal failed" : undefined })));
        expect(result.steps.find((step) => step.step === "hibernate")).toMatchObject({
          done: outcome === "done" ? 1 : 0, kept: outcome === "kept" ? 1 : 0, failed: count - 1 + (outcome === "failed" ? 1 : 0),
        });
      } finally {
        release();
        await run.done;
        service.dispose();
      }
    }), { numRuns: 30 });
  });

  it("marks threads the archive step offers, and uses hibernation's own rules even while it is off", async () => {
    const items = [
      candidate("newest", { daysIdle: 30, cwd: "/w/newest" }),
      candidate("idle", { daysIdle: 31, cwd: "/w/idle" }),
      candidate("pinned", { daysIdle: 40, cwd: "/w/rebasing", pinned: true }),
      candidate("no-checkout", { daysIdle: 50, pinned: true }),
    ];
    const deps = hibernation();
    const { service } = harness(items, { hibernation: deps });
    const scan = await service.scan();

    expect(scan.threads.projects.flatMap((project) => project.idle).map((row) => row.threadId)).toEqual(["idle"]);
    expect(scan.hibernate).toEqual({
      idleDays: 5, maxSnapshotMb: 25, removeRebuildableOutput: true, checked: 3, notIdleYet: 0,
      items: [
        // The archive row offers it too; the dialog hides it once that row is chosen.
        expect.objectContaining({ threadId: "idle", archiveKey: "codex:idle" }),
        expect.objectContaining({ threadId: "newest", worktreePath: "/w/newest", files: 2, bytes: 900, removedOutput: ["node_modules"] }),
      ],
      kept: { "Rebase in progress": 1 },
      coverage: expect.objectContaining({ providers: [{ backend: "codex", threads: 4 }] }),
    });
    expect(scan.hibernate?.items[1]).not.toHaveProperty("archiveKey");
    // The review runs the rules as if the setting were on.
    expect(vi.mocked(deps.keepReason).mock.calls.every(([, , policy]) => policy.enabled)).toBe(true);
  });

  it("counts a thread the rules keep and lists nothing from an owner without the step", async () => {
    const items = [candidate("newest", { daysIdle: 30, cwd: "/w/newest" })];
    const { service } = harness(items, { hibernation: hibernation({ keepReason: () => ({ target: "/w/newest", keep: "Kept awake" }) }) });
    expect((await service.scan()).hibernate).toEqual(expect.objectContaining({ items: [], kept: { "Kept awake": 1 }, checked: 1 }));
    const { service: older } = harness(items);
    const scan = await older.scan();
    expect(scan.hibernate).toBeUndefined();
    const run = await older.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
      hibernate: [{ backend: "codex", threadId: "newest" }] });
    expect(run.problems).toEqual([expect.objectContaining({ step: "hibernate", kind: "failed", reason: "Not in this scan" })]);
  });

  // Oracle: a hibernated checkout has nothing on disk, so it is not eligible
  // and goes unreported, whichever keep reason the rules reach first.
  it("ignores a hibernated checkout even when another reason keeps it", async () => {
    const hibernated = (id: string, keep: string) => {
      const item = candidate(id, { daysIdle: 30, cwd: `/w/${id}` });
      item.overlay = { worktreeSnapshots: [{ id: `s-${id}`, backend: "codex", threadId: id, worktreePath: `/w/${id}`,
        repositoryPath: "/projects/app", snapshotRef: `refs/pwragent/snapshots/${id}`, snapshotCommit: "c", createdAt: 1,
        state: "hibernated", ignoredFilesExcluded: true }] } as ThreadArchiveCandidate["overlay"];
      return { item, keep };
    };
    const rows = [hibernated("awake", "Kept awake"), hibernated("merge-held", "Merge hold"), hibernated("plain", "Already hibernated")];
    const keeps = new Map(rows.map(({ item, keep }) => [item.thread.id, keep]));
    const items = [...rows.map(({ item }) => item), candidate("on-disk", { daysIdle: 30, cwd: "/w/on-disk" })];
    const { service } = harness(items, { hibernation: hibernation({
      keepReason: (item: ThreadArchiveCandidate) => ({ target: `/w/${item.thread.id}`,
        ...(item.thread.id === "on-disk" ? { keep: "Kept awake" } : { keep: keeps.get(item.thread.id) }) }),
    }) });
    const scanned = (await service.scan({ steps: ["hibernate"] })).hibernate;
    expect(scanned).toEqual(expect.objectContaining({ checked: 1, notIdleYet: 0, kept: { "Kept awake": 1 }, items: [] }));
    expect(scanned).not.toHaveProperty("alreadyHibernated");
    expect(scanned?.coverage?.excluded).toEqual([{ reason: "Kept awake", count: 1 }]);
  });

  it("hibernates after archiving, re-checks each one, and keeps going after a failure", async () => {
    const items = [
      candidate("newest", { daysIdle: 30, cwd: "/w/newest" }),
      candidate("idle", { daysIdle: 31, cwd: "/w/idle" }),
      candidate("busy", { daysIdle: 40, cwd: "/w/busy", pinned: true }),
      candidate("touched", { daysIdle: 41, cwd: "/w/touched", pinned: true }),
      candidate("broken", { daysIdle: 42, cwd: "/w/broken", pinned: true }),
    ];
    const order: string[] = [];
    const deps = hibernation({
      hibernate: vi.fn(async (item: ThreadArchiveCandidate) => {
        order.push(`hibernate:${item.thread.id}`);
        if (item.thread.id === "busy") return "Busy";
        if (item.thread.id === "broken") throw new Error("worktree is locked");
        return true;
      }),
    });
    const { service, deps: serviceDeps } = harness(items, {
      hibernation: deps,
      archiveFamily: vi.fn(async (family: ThreadArchiveCandidate[]) => { order.push(`archive:${family[0]!.thread.id}`); return true; }),
    });
    const scan = await service.scan();
    // Longest idle first.
    expect(scan.hibernate?.items.map((item) => item.threadId)).toEqual(["broken", "touched", "busy", "idle", "newest"]);
    expect(scan.hibernate?.items.find((item) => item.threadId === "idle")?.archiveKey).toBe("codex:idle");
    vi.mocked(serviceDeps.refreshCandidate).mockImplementation(async (item) => item.thread.id === "touched"
      ? { ...item, thread: { ...item.thread, updatedAt: NOW } }
      : item);
    const run = await service.apply({
      scanId: scan.scanId,
      archive: [{ backend: "codex", threadId: "idle" }],
      removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
      hibernate: ["newest", "busy", "touched", "broken", "unknown", "idle"].map((threadId) => ({ backend: "codex", threadId })),
    });
    expect(order).toEqual(["archive:idle", "hibernate:newest", "hibernate:busy", "hibernate:broken"]);
    expect(vi.mocked(deps.hibernate).mock.calls.every(([, policy]) => policy.enabled && policy.idleDays === 5)).toBe(true);
    expect(run.steps.map((step) => step.step)).toEqual(["threads", "hibernate", "checkouts", "expired"]);
    expect(run.steps.find((step) => step.step === "hibernate")).toEqual({ step: "hibernate", ran: true, done: 1, kept: 3, failed: 2 });
    expect(run.problems.filter((problem) => problem.step === "hibernate")).toEqual([
      expect.objectContaining({ kind: "kept", threadId: "busy", reason: "Busy", path: "/w/busy" }),
      expect.objectContaining({ kind: "kept", threadId: "touched", reason: "New activity during the run" }),
      expect.objectContaining({ kind: "failed", threadId: "broken", reason: "Hibernation failed", detail: "worktree is locked" }),
      expect.objectContaining({ kind: "failed", threadId: "unknown", reason: "Not in this scan" }),
      // Archived just before, so it is not hibernated as well.
      expect.objectContaining({ kind: "kept", threadId: "idle", reason: "Archived in this run" }),
    ]);
  });

  it("runs under the settings it was reviewed with, and reuses the scan's projects", async () => {
    let settings = off;
    const deps = hibernation({ getPolicy: () => settings });
    const items = [candidate("newest", { daysIdle: 30, cwd: "/w/newest" })];
    const { service, deps: serviceDeps } = harness(items, { hibernation: deps });
    const scan = await service.scan({ projectKey: "/projects/app" });
    expect(scan.hibernate?.items).toHaveLength(1);
    // The archive step resolved the project; hibernation reuses it.
    expect(serviceDeps.resolveProject).toHaveBeenCalledTimes(1);
    settings = { ...off, maxSnapshotMb: 5, idleDays: 30 };
    await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
      hibernate: [{ backend: "codex", threadId: "newest" }] });
    expect(vi.mocked(deps.hibernate).mock.calls[0]![1]).toEqual({ ...off, enabled: true });
  });
});

/** A linked worktree of a fresh repository, on its own branch. Archive
 * removes only linked worktrees, so that is what most cases inspect. */
describe("scan steps and progress", () => {
  const threadPaths = ["/w/a", "/w/b", "/w/c"];
  const checkoutPaths = ["/w/x"];
  const policy = { enabled: false, idleDays: 5, maxSnapshotMb: 25, removeRebuildableOutput: true, restoreOn: "send" as const };

  function setup() {
    const hibernation: CheckoutHibernationReviewDeps = {
      getPolicy: () => policy,
      keepReason: vi.fn((item: ThreadArchiveCandidate) => ({ target: item.thread.linkedDirectories[0]!.worktreePath! })),
      inspect: vi.fn(async () => ({ files: 0, bytes: 0 })),
      hibernate: vi.fn(async () => true),
    };
    return {
      hibernation,
      ...harness(threadPaths.map((cwd) => candidate(cwd.slice(3), { cwd })), {
        hibernation,
        auditArchivedCheckouts: vi.fn(async (): Promise<ArchivedCheckoutAudit> => ({
          candidates: [{ backend: "codex", threadId: "x", worktreePath: "/w/x" }],
          kept: {}, emptyFolders: 0, unreferenced: ["/w/u"],
        })),
      }),
    };
  }

  // Model: a scan reads exactly the steps it is asked for. A step it was not
  // asked for costs no Git inspection and comes back empty. Progress names
  // only those steps, in run order, and each step ends with every item
  // counted and nothing in flight.
  it("reads only the requested steps and reports each one through its last item", async () => {
    const all: ThreadMaintenanceScanStep[] = ["threads", "hibernate", "checkouts"];
    await fc.assert(fc.asyncProperty(fc.subarray(all, { minLength: 1 }), async (steps) => {
      const { service, deps, hibernation } = setup();
      const progress: ScanProgressSnapshot[] = [];
      const scan = await service.scan({ steps }, { onProgress: (next) => progress.push(next) });
      expect(scan.steps).toEqual(steps);

      const inspected = vi.mocked(deps.inspectWorkspace!).mock.calls.map(([cwd]) => cwd);
      expect(inspected.some((cwd) => threadPaths.includes(cwd))).toBe(steps.includes("threads"));
      expect(inspected.some((cwd) => checkoutPaths.includes(cwd))).toBe(steps.includes("checkouts"));
      expect(vi.mocked(hibernation.inspect).mock.calls.length > 0).toBe(steps.includes("hibernate"));
      expect(vi.mocked(deps.auditArchivedCheckouts).mock.calls).toHaveLength(steps.includes("checkouts") ? 1 : 0);
      if (!steps.includes("threads")) expect(scan.threads.projects).toEqual([]);
      if (!steps.includes("hibernate")) expect(scan.hibernate).toBeUndefined();
      if (!steps.includes("checkouts")) expect(scan.checkouts.items).toEqual([]);

      expect(progress.every((item) => item.steps.join() === steps.join())).toBe(true);
      expect([...new Set(progress.map((item) => item.step))]).toEqual(steps);
      for (const step of steps) {
        const checking = progress.filter((item) => item.step === step && item.stage === "checking");
        expect(checking.every((item) => item.processed <= item.total && item.inFlight.length <= 6)).toBe(true);
        const last = checking.at(-1)!;
        expect(last.processed).toBe(last.total);
        expect(last.inFlight).toEqual([]);
        expect(last.total).toBe(step === "checkouts" ? checkoutPaths.length : threadPaths.length);
      }
    }), { numRuns: 20 });
  });

  it("names what it is checking while it checks it", async () => {
    const { service } = setup();
    const progress: ScanProgressSnapshot[] = [];
    await service.scan({ steps: ["threads", "checkouts"] }, { onProgress: (next) => progress.push(next) });
    expect(progress[0]).toEqual({ steps: ["threads", "checkouts"], step: "threads", stage: "listing", processed: 0, total: 0, inFlight: [],
      laneCount: 6, lanes: [] });
    const named = new Set(progress.flatMap((item) => item.inFlight));
    expect(named).toEqual(new Set(["Thread a", "Thread b", "Thread c", "/w/x"]));
    // Each step's items say what they are doing in their own lanes, and each
    // step ends with every lane free.
    const said = (step: ThreadMaintenanceScanStep) =>
      new Set(progress.filter((item) => item.step === step).flatMap((item) => item.lanes ?? []).map((lane) => lane.detail));
    expect(said("threads")).toContain("Finding its project");
    expect(said("threads")).toContain("Reading Git status");
    expect(said("checkouts")).toContain("Reading Git status");
    for (const step of ["threads", "checkouts"] as const) {
      expect(progress.filter((item) => item.step === step && item.stage === "checking").at(-1)!.lanes).toEqual([]);
    }
  });

  // Model: every item in flight holds one lane from its start to its end; no
  // two items share a lane; and what an item reports reaches only its own
  // lane. Before lanes, the step's one detail line took whichever item spoke
  // last, so one thread's "Finding Cargo build profiles" sat beside the
  // titles of others.
  it("keeps each item's report in that item's own lane", async () => {
    const yieldTicks = async (ticks: number) => { for (let tick = 0; tick < ticks; tick++) await Promise.resolve(); };
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ folders: fc.nat({ max: 3 }), ticks: fc.nat({ max: 6 }), inspectTicks: fc.nat({ max: 6 }) }), { minLength: 1, maxLength: 14 }),
      async (specs) => {
        // Native paths: checkout owners are matched on resolved paths, so a
        // POSIX-only fixture path would match no owner on Windows.
        const targets = specs.map((_, index) => path.resolve(`/w/t${index}`));
        const targetOf = new Map(targets.map((target, index) => [`Thread t${index}`, target]));
        const specOf = new Map(targets.map((target, index) => [target, specs[index]!]));
        const { service } = harness(targets.map((cwd, index) => candidate(`t${index}`, { cwd })), {
          hibernation: {
            getPolicy: () => policy,
            keepReason: (row) => ({ target: row.thread.linkedDirectories[0]!.worktreePath! }),
            inspect: async (target) => { await yieldTicks(specOf.get(target)!.inspectTicks); return { files: 0, bytes: 0 }; },
            hibernate: async () => true,
          },
          buildOutputs: { scan: async (roots, _signal, report) => {
            const spec = specOf.get(roots[0]!)!;
            for (let folder = 0; folder < spec.folders; folder++) {
              report?.({ detail: "Finding Cargo build profiles", root: path.join(roots[0]!, `crate-${folder}`), found: 0 });
              await yieldTicks(spec.ticks);
            }
            return { items: [], kept: [] };
          }, remove: async () => ({}) },
        });
        const progress: ScanProgressSnapshot[] = [];
        await service.scan({ steps: ["hibernate"] }, { onProgress: (next) => progress.push(next) });
        const checking = progress.filter((item) => item.stage === "checking");
        const slotOf = new Map<string, number>();
        for (const snapshot of checking) {
          const lanes = snapshot.lanes!;
          expect(snapshot.laneCount).toBe(6);
          expect(lanes.map((lane) => lane.name).sort()).toEqual([...snapshot.inFlight].sort());
          expect(new Set(lanes.map((lane) => lane.slot)).size).toBe(lanes.length);
          expect(lanes.every((lane) => lane.slot >= 0 && lane.slot < 6)).toBe(true);
          for (const lane of lanes) {
            if (lane.root) expect(lane.root.startsWith(`${targetOf.get(lane.name)}${path.sep}`)).toBe(true);
            expect(slotOf.get(lane.name) ?? lane.slot).toBe(lane.slot);
            slotOf.set(lane.name, lane.slot);
          }
          // An item's words never stand in for the step's.
          expect(snapshot.detail).not.toBe("Finding Cargo build profiles");
        }
        expect(slotOf.size).toBe(targets.length);
        expect(checking.at(-1)!.lanes).toEqual([]);
        if (specs.some((spec) => spec.folders > 0)) {
          expect(checking.some((snapshot) => snapshot.lanes!.some((lane) => lane.detail === "Finding Cargo build profiles"))).toBe(true);
        }
      }), { numRuns: 40, examples: [[[{ folders: 2, ticks: 1, inspectTicks: 0 }, { folders: 1, ticks: 0, inspectTicks: 2 }]]] });
  });

  it("reads every step when none are named, as the agent tool asks", async () => {
    const { service, deps } = setup();
    const scan = await service.scan();
    expect(scan.steps).toBeUndefined();
    expect(scan.threads.checked).toBe(3);
    expect(scan.hibernate?.checked).toBe(3);
    expect(deps.auditArchivedCheckouts).toHaveBeenCalledOnce();
  });
});

async function linkedWorktree(root: string): Promise<{ repo: string; worktree: string; git: (...args: string[]) => Promise<unknown> }> {
  const { repo, git: repoGit } = await gitRepo(root);
  const worktree = path.join(root, "worktrees", "abc123", "repo");
  await mkdir(path.dirname(worktree), { recursive: true });
  await repoGit("worktree", "add", "-b", "feature", worktree);
  const git = async (...args: string[]) => await execFileAsync("git", ["-C", worktree, ...args]);
  return { repo, worktree, git };
}

describe("inspectMaintenanceWorkspace", () => {
  it("ignored files never change snapshot eligibility or saved-work size", async () => {
    const root = await tempRoot();
    const { repo, worktree } = await linkedWorktree(root);
    await writeFile(path.join(repo, ".git", "info", "exclude"), "scratch/\n");
    await writeFile(path.join(worktree, "file.txt"), "edited\n");
    await writeFile(path.join(worktree, "notes.txt"), "new work\n");
    const paths = [".env.local", "node_modules/dep/output.bin", "dist/bundle.js", "scratch/custom-output.bin"];
    await fc.assert(fc.asyncProperty(fc.subarray(paths, { minLength: 1 }), fc.integer({ min: 128, max: 100_000 }), fc.boolean(),
      async (ignored, bytes, legacyRule) => {
        for (const entry of [".env.local", "node_modules", "dist", "scratch"]) await rm(path.join(worktree, entry), { recursive: true, force: true });
        for (const file of ignored) {
          await mkdir(path.dirname(path.join(worktree, file)), { recursive: true });
          await writeFile(path.join(worktree, file), Buffer.alloc(bytes));
        }
        expect(await inspectMaintenanceWorkspace(worktree, { signal: new AbortController().signal,
          limitBytes: 64, rebuildableOutputIsClean: legacyRule })).toMatchObject({
          workspace: { kind: "changes", files: 2, bytes: Buffer.byteLength("edited\nnew work\n") },
        });
      }), { numRuns: 5, examples: [[paths, 128, false], [paths, 100_000, true]] });
  });

  const options = (rebuildableOutputIsClean: boolean) => ({ signal: new AbortController().signal, limitBytes: 64, rebuildableOutputIsClean });

  it("describes rebuildable output without treating any ignored files as a blocker", async () => {
    const root = await tempRoot();
    const { worktree } = await linkedWorktree(root);
    expect(await inspectMaintenanceWorkspace(worktree, options(true))).toEqual({ workspace: { kind: "clean" } });
    await mkdir(path.join(worktree, "node_modules", "left-pad"), { recursive: true });
    await writeFile(path.join(worktree, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    expect(await inspectMaintenanceWorkspace(worktree, options(true)))
      .toEqual({ workspace: { kind: "clean", rebuildableOutput: ["node_modules"] } });
    expect(await inspectMaintenanceWorkspace(worktree, options(false)))
      .toEqual({ workspace: { kind: "clean", rebuildableOutput: ["node_modules"] } });
    await writeFile(path.join(worktree, ".env.local"), "TOKEN=secret\n");
    expect(await inspectMaintenanceWorkspace(worktree, options(true)))
      .toEqual({ workspace: { kind: "clean", rebuildableOutput: ["node_modules"] } });
  });

  it("excludes ignored files inside a tracked folder without labelling that folder rebuildable", async () => {
    const root = await tempRoot();
    const { worktree, git } = await linkedWorktree(root);
    await mkdir(path.join(worktree, "src", "build"), { recursive: true });
    await writeFile(path.join(worktree, "src", "build", "config.ts"), "export {};\n");
    await git("add", ".");
    await git("-c", "commit.gpgsign=false", "commit", "-m", "tracked build folder");
    await writeFile(path.join(worktree, "src", "build", ".env.local"), "TOKEN=secret\n");
    expect(await inspectMaintenanceWorkspace(worktree, options(true))).toEqual({ workspace: { kind: "clean" } });
  });

  it("measures the files a snapshot would hold and flags changes over the limit", async () => {
    const root = await tempRoot();
    const { worktree } = await linkedWorktree(root);
    await writeFile(path.join(worktree, "notes.txt"), "small\n");
    expect(await inspectMaintenanceWorkspace(worktree, options(true)))
      .toEqual({ workspace: { kind: "changes", files: 1, bytes: 6 } });
    await writeFile(path.join(worktree, "fixture.bin"), "x".repeat(100));
    expect(await inspectMaintenanceWorkspace(worktree, options(true))).toEqual({ workspace: {
      kind: "overLimit", files: 2, bytes: 106, limitBytes: 64,
      largest: [{ path: "fixture.bin", bytes: 100 }, { path: "notes.txt", bytes: 6 }],
    } });
  });

  it("leaves a primary checkout in place whatever it holds", async () => {
    const root = await tempRoot();
    const { repo } = await gitRepo(root);
    await writeFile(path.join(repo, ".env.local"), "TOKEN=secret\n");
    await writeFile(path.join(repo, "notes.txt"), "work in progress\n");
    expect(await inspectMaintenanceWorkspace(repo, options(true))).toEqual({ workspace: { kind: "inPlace" } });
  });

  it("keeps commits that no branch holds and reports missing and non-Git folders", async () => {
    const root = await tempRoot();
    const { worktree, git } = await linkedWorktree(root);
    await git("checkout", "--detach");
    await writeFile(path.join(worktree, "file.txt"), "detached\n");
    await git("-c", "commit.gpgsign=false", "commit", "-am", "detached only");
    expect(await inspectMaintenanceWorkspace(worktree, options(true))).toEqual({ keep: "Commits on no branch" });
    expect(await inspectMaintenanceWorkspace(path.join(root, "nope"), options(true))).toEqual({ workspace: { kind: "missing" } });
    const scratch = path.join(root, "scratch");
    await mkdir(scratch);
    expect(await inspectMaintenanceWorkspace(scratch, options(true))).toEqual({ workspace: { kind: "notGit" } });
  });

  it("keeps a worktree on an unborn branch instead of failing", async (context) => {
    const root = await tempRoot();
    const { git: repoGit } = await gitRepo(root);
    const orphan = path.join(root, "worktrees", "def456", "repo");
    await mkdir(path.dirname(orphan), { recursive: true });
    try {
      await repoGit("worktree", "add", "--orphan", "-b", "empty", orphan);
    } catch {
      context.skip(); // git older than 2.42 has no --orphan worktrees
    }
    expect(await inspectMaintenanceWorkspace(orphan, options(true))).toEqual({ keep: "No commits yet" });
  });
});

describe("rebuildableOutputFolder", () => {
  it("names only an ignored folder whose own name is rebuildable", () => {
    expect(rebuildableOutputFolder("packages/web/node_modules/")).toBe("packages/web/node_modules");
    expect(rebuildableOutputFolder("target/")).toBe("target");
    expect(rebuildableOutputFolder("target")).toBeUndefined();
    expect(rebuildableOutputFolder("src/build/.env.local")).toBeUndefined();
    expect(rebuildableOutputFolder(".env.local")).toBeUndefined();
  });

  it("never treats an ignored file as rebuildable, whatever folders it sits in", () => {
    const segment = fc.oneof(fc.constantFrom(...REBUILDABLE_OUTPUT_NAMES), fc.stringMatching(/^[a-z.]{1,8}$/));
    fc.assert(fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), (segments) => {
      const file = segments.join("/");
      expect(rebuildableOutputFolder(file)).toBeUndefined();
      expect(rebuildableOutputFolder(`${file}/`) !== undefined).toBe(REBUILDABLE_OUTPUT_NAMES.has(segments.at(-1)!));
    }));
  });
});

describe("project-scoped checkout scan", () => {
  it("review regression: classifies and offers only the selected project's primary and linked checkouts", async () => {
    const root = await tempRoot();
    const projects = await Promise.all(["app", "app-other"].map(async (name) => {
      const { repo, git } = await gitRepo(root, name);
      const checkout = path.join(root, "worktrees", name);
      await git("worktree", "add", "-b", "linked", checkout);
      return { repo, checkout };
    }));
    const entries = projects.flatMap((project, index) => [project.repo, project.checkout].map((target, part) => ({
      path: target, project: index, candidate: candidate(`owner-${index}-${part}`, { cwd: target }),
    })));
    await fc.assert(fc.asyncProperty(fc.constantFrom(undefined, 0, 1), fc.shuffledSubarray(entries, { minLength: entries.length, maxLength: entries.length }),
      async (selected, inventory) => {
        const measured: string[] = [], classified: string[] = [];
        const removed: string[] = [];
        const { service } = harness(inventory.map((item) => item.candidate), {
          auditArchivedCheckouts: async () => ({ candidates: [], kept: {}, emptyFolders: 0,
            inventory: { roots: [], paths: inventory.map((item) => item.path), providers: [],
              owners: inventory.map((item) => ({ path: item.path, candidates: [item.candidate], threads: [] })) } }),
          measureAllocation: async (target) => { measured.push(target); return { allocatedBytes: 1024 }; },
          buildOutputs: {
            scan: async (roots) => {
              classified.push(...roots);
              return { items: roots.map((target) => ({ identity: "fixture", row: { kind: "cargo" as const,
                checkoutPath: target, outputPath: path.join(target, "target", "debug"), manifestPath: path.join(target, "Cargo.toml") } })), kept: [] };
            },
            remove: async ({ row }) => { removed.push(row.checkoutPath); return { allocatedBytesRemoved: 1024 }; },
          },
        });
        const scan = await service.scan({ steps: ["checkouts"], ...(selected !== undefined ? { projectKey: projects[selected]!.repo } : {}) });
        const expected = inventory.filter((item) => selected === undefined || item.project === selected).map((item) => item.path).sort();
        expect([...measured].sort()).toEqual(expected);
        expect([...classified].sort()).toEqual(expected);
        expect(scan.checkouts.buildOutputs!.map((row) => row.checkoutPath).sort()).toEqual(expected);
        const run = await service.apply({ scanId: scan.scanId, archive: [], removeCheckouts: [], trashCheckouts: [], removeEmptyFolders: false,
          removeBuildOutputs: scan.checkouts.buildOutputs!.map((row) => ({ outputPath: row.outputPath })) });
        expect([...removed].sort()).toEqual(expected);
        expect(run.steps.find((step) => step.step === "checkouts")).toMatchObject({ done: expected.length, kept: 0, failed: 0 });
      }), { numRuns: 12 });
  });

  it("keeps only checkouts whose own repository is the project, even when names overlap", async () => {
    const root = await tempRoot();
    const pointTo = async (checkout: string, repository: string) => {
      await mkdir(checkout, { recursive: true });
      await writeFile(path.join(checkout, ".git"), `gitdir: ${path.join(repository, ".git", "worktrees", path.basename(checkout))}\n`);
    };
    const app = path.join(root, "src", "app");
    const appWeb = path.join(root, "src", "app-web");
    await mkdir(path.join(app, ".git", "worktrees", "app"), { recursive: true });
    await mkdir(path.join(appWeb, ".git", "worktrees", "app-web"), { recursive: true });
    const ours = path.join(root, "worktrees", "a1", "app");
    const theirs = path.join(root, "worktrees", "b2", "app-web");
    await pointTo(ours, app);
    await pointTo(theirs, appWeb);
    const { service } = harness([], {
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [ours, theirs].map((worktreePath, index) => ({ backend: "codex", threadId: `t${index}`, worktreePath })),
        kept: {}, emptyFolders: 0,
      })),
    });
    const scan = await service.scan({ projectKey: app });
    expect(scan.checkouts.items.map((item) => item.worktreePath)).toEqual([ours]);
  });
});

describe("archived checkouts over the snapshot limit", () => {
  // Rule: an archived checkout over the snapshot limit is offered for a
  // decision, and removed only when the operator approved snapshotting all
  // of it. The approval is capped 10% above the size the review showed, the
  // same cap an over-limit archive gets. The agent tool requires the choice.
  it("removes an over-limit archived checkout only with snapshotAll, capped 10% above the reviewed size", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 101, max: 10_000_000 }), async (snapshotAll, bytes) => {
      const root = await tempRoot();
      const worktreePath = path.join(root, "worktrees", "big", "app");
      await mkdir(worktreePath, { recursive: true });
      const built = harness([], {
        auditArchivedCheckouts: vi.fn(async () => ({
          candidates: [{ backend: "codex", threadId: "old", title: "Old work", worktreePath }], kept: {}, emptyFolders: 0,
        })),
      });
      built.workspaces.set(worktreePath, { kind: "overLimit", files: 1, bytes, limitBytes: 100, largest: [] });
      const scan = await built.service.scan();

      expect(scan.checkouts.items).toEqual([expect.objectContaining({ worktreePath, kind: "removable",
        workspace: expect.objectContaining({ kind: "overLimit", bytes }) })]);
      expect(planThreadMaintenanceApply({ scanId: scan.scanId, removeCheckouts: [{ backend: "codex", threadId: "old", worktreePath }] }, scan,
        { backend: "codex", threadId: "agent" })).toEqual({ error: expect.stringContaining("over the snapshot limit") });

      const run = await built.service.apply({ scanId: scan.scanId, archive: [], trashCheckouts: [], removeEmptyFolders: false,
        removeCheckouts: [{ backend: "codex", threadId: "old", worktreePath, ...(snapshotAll ? { snapshotAll: true } : {}) }] });

      if (snapshotAll) {
        expect(built.deps.removeArchivedCheckouts).toHaveBeenCalledWith(expect.objectContaining({
          worktreePaths: [worktreePath], snapshotLimits: [{ worktreePath, bytes: Math.ceil(bytes * 11 / 10) }],
        }), expect.anything());
      } else {
        expect(built.deps.removeArchivedCheckouts).not.toHaveBeenCalled();
        expect(run.problems).toEqual([expect.objectContaining({ path: worktreePath, kind: "kept", reason: "Changes are over the snapshot limit" })]);
      }
    }), { numRuns: 12 });
  });
});

describe("archived checkouts removal can actually remove", () => {
  // Rule: the scan offers an archived checkout only when removal can act on
  // it. Removal snapshots through Git, so a folder with no Git checkout left
  // (a stranded folder), a primary checkout, or a folder already gone is
  // never offered. It is kept quietly with its reason, never run to fail.
  const workspaces: ThreadMaintenanceWorkspace[] = [
    { kind: "clean" },
    { kind: "changes", files: 1, bytes: 10 },
    { kind: "overLimit", files: 1, bytes: 500, limitBytes: 100, largest: [] },
    { kind: "notGit" },
    { kind: "inPlace" },
    { kind: "missing" },
  ];
  const removable = new Set(["clean", "changes", "overLimit"]);
  const reasons: Record<string, string> = { notGit: "Not a Git checkout", inPlace: "Main checkout", missing: "Checkout missing" };

  it.each(workspaces)("offers a checkout only when removal can snapshot its workspace (kind=$kind)", async (workspace) => {
    const worktreePath = "/w/archived/app";
    const built = harness([], {
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [{ backend: "codex", threadId: "old", worktreePath }], kept: {}, emptyFolders: 0,
      })),
    });
    built.workspaces.set(worktreePath, workspace);
    const scan = await built.service.scan();
    if (removable.has(workspace.kind)) {
      expect(scan.checkouts.items).toEqual([expect.objectContaining({ worktreePath, kind: "removable" })]);
    } else {
      expect(scan.checkouts.items).toEqual([]);
      expect(scan.checkouts.kept).toEqual({ [reasons[workspace.kind]!]: 1 });
      expect(scan.failures).toEqual([]);
    }
  });

  it("does not offer a stranded folder left with only ignored files and no .git", async () => {
    const root = await tempRoot();
    const worktreePath = path.join(root, "worktrees", "mw9nml7x", "app");
    await mkdir(path.join(worktreePath, "apps", "desktop", ".local"), { recursive: true });
    await writeFile(path.join(worktreePath, "apps", "desktop", ".local", "metrics.jsonl"), "{}\n");
    const built = harness([], {
      inspectWorkspace: undefined,
      auditArchivedCheckouts: vi.fn(async () => ({
        candidates: [{ backend: "codex", threadId: "old", worktreePath }], kept: {}, emptyFolders: 0,
      })),
    });
    const scan = await built.service.scan();
    expect(scan.checkouts.items).toEqual([]);
    expect(scan.checkouts.kept).toEqual({ "Not a Git checkout": 1 });
    // The review still names the folder, so the operator can find it.
    expect(scan.checkouts.coverage?.keptCheckouts).toEqual([expect.objectContaining({ path: worktreePath, reason: "Not a Git checkout" })]);
  });

  // Rule: once the removal step starts, every selected checkout it is
  // working on is in progress, never waiting. Removal first re-audits every
  // archived checkout's ownership, which can take a minute, before it
  // reports any single checkout.
  it("shows selected checkouts in progress while removal re-checks ownership", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (count) => {
      const paths = Array.from({ length: count }, (_, index) => `/w/archived/${index}/app`);
      let during: ThreadMaintenanceRun | undefined;
      let service!: ThreadMaintenanceService;
      const built = harness([], {
        auditArchivedCheckouts: vi.fn(async () => ({
          candidates: paths.map((worktreePath, index) => ({ backend: "codex", threadId: `t${index}`, worktreePath })),
          kept: {}, emptyFolders: 0,
        })),
        removeArchivedCheckouts: vi.fn(async (selection: { worktreePaths: string[] }) => {
          during = service.getRun();
          return { removed: selection.worktreePaths.map((worktreePath) => ({ worktreePath })), kept: [], failed: [],
            emptyFoldersRemoved: 0, emptyFoldersFailed: [] };
        }),
      });
      service = built.service;
      const scan = await service.scan();
      const run = await service.apply({ scanId: scan.scanId, archive: [], trashCheckouts: [], removeEmptyFolders: false,
        removeCheckouts: paths.map((worktreePath, index) => ({ backend: "codex", threadId: `t${index}`, worktreePath })) });
      const removing = during?.items?.filter((item) => item.action === "removeCheckout") ?? [];
      expect(removing).toHaveLength(count);
      expect(removing.every((item) => item.status === "running" && item.startedAt !== undefined)).toBe(true);
      expect(run.items?.every((item) => item.status === "done")).toBe(true);
    }), { numRuns: 8 });
  });

  it("offers settled threads first as archive candidates in both count and age modes", async () => {
    const unsettledOld = candidate("unsettled-old", { daysIdle: 60 });
    const unsettledNew = candidate("unsettled-new", { daysIdle: 35 });
    const settledOlder: ThreadArchiveCandidate = {
      ...candidate("settled-older", { daysIdle: 20 }),
      overlay: { backend: "codex", threadId: "settled-older", extraLinkedDirectories: [], settledAt: NOW - 15 * DAY },
    };
    const settledNewer: ThreadArchiveCandidate = {
      ...candidate("settled-newer", { daysIdle: 10 }),
      overlay: { backend: "codex", threadId: "settled-newer", extraLinkedDirectories: [], settledAt: NOW - 3 * DAY },
    };
    // Sub-thread settled together with settledOlder keeps the same settledAt priority.
    const settledTrayChild: ThreadArchiveCandidate = {
      ...candidate("settled-tray-child", { daysIdle: 18 }),
      overlay: {
        backend: "codex",
        threadId: "settled-tray-child",
        extraLinkedDirectories: [],
        parentThreadId: "settled-older",
        parentThreadBackend: "codex",
        settledAt: NOW - 15 * DAY,
      },
    };

    // Count mode with keepPerProject = 2: keeps the two unsettled threads and
    // offers the settled threads first (oldest settled first).
    const countHarness = harness(
      [unsettledOld, unsettledNew, settledOlder, settledNewer, settledTrayChild],
      { getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "count", keepPerProject: 2 }) },
    );
    const countScan = await countHarness.service.scan({ steps: ["threads"] });
    expect(countScan.threads.projects[0]?.idle.map((row) => row.threadId)).toEqual([
      "settled-older",
      "settled-tray-child",
      "settled-newer",
    ]);
    expect(countScan.threads.projects[0]?.idle[0]?.settledAt).toBe(NOW - 15 * DAY);
    expect(countScan.threads.projects[0]?.idle[1]?.settledAt).toBe(NOW - 15 * DAY);
    expect(countScan.threads.projects[0]?.kept["Within the per-project limit"]).toBe(2);

    // Age mode (5 days): all candidates are eligible; settled threads appear
    // before older unsettled threads.
    const ageHarness = harness(
      [unsettledOld, unsettledNew, settledOlder, settledNewer],
      { getPolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age", inactivityDays: 5 }) },
    );
    const ageScan = await ageHarness.service.scan({ steps: ["threads"] });
    expect(ageScan.threads.projects[0]?.idle.map((row) => row.threadId)).toEqual([
      "settled-older",
      "settled-newer",
      "unsettled-old",
      "unsettled-new",
    ]);
  });
});
