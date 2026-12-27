import { AsyncLocalStorage } from "node:async_hooks";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, inject, it, onTestFinished, vi, type TestContext } from "vitest";
import { StackGit } from "@pwragent/owner-core/stacks/engine/git";
import type { GhStack, GhStackCatalog } from "@pwragent/shared/stacks/catalog";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as gitExecutable from "../app-server/git-executable";
import { OwnedCommandCleanupError } from "../owned-text-command";
import { isProcessIdAlive } from "../process-tree";
import { mergeForgePullRequest, setSharedGitLabPrFetcher } from "../pr-status/forge-thread-pull-request-merge";
import type { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import { stackPublishRemote } from "../stacks/forge-stack-publish";
import { assertGitLabStackMergeAllowed } from "../stacks/gitlab-stack-merge";
import { GitLabStackPublisher } from "../stacks/gitlab-stack-publish";
import { GhStackCatalogStore, stackGitRunner } from "../stacks/stack-engine-ports";
import { StackOperationsService } from "../stacks/stack-operations-service";
import * as stackReader from "../stacks/stack-reader";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

vi.mock("../native-relay-path", () => ({ nativeRelayPath: () => inject("nativeHelperFixtures").stackEngine!.relay }));

const publicationGit = new AsyncLocalStorage<{
  signal: AbortSignal;
  pending: Set<Promise<unknown>>;
  unverifiedDrains: Set<OwnedCommandCleanupError>;
}>();

vi.mock("../app-server/git-executable", async (importOriginal) => {
  const actual = await importOriginal<typeof gitExecutable>();
  const runGitCommand: typeof gitExecutable.runGitCommand = async (cwd, args, options, schedule) => {
    const scope = publicationGit.getStore();
    if (!scope) return await actual.runGitCommand(cwd, args, options, schedule);
    scope.signal.throwIfAborted();
    const signal = options?.signal ? AbortSignal.any([scope.signal, options.signal]) : scope.signal;
    const command = actual.runGitCommand(cwd, args, { ...options, signal, ownProcessTree: true }, schedule);
    scope.pending.add(command);
    try {
      return await command;
    } catch (error) {
      if (error instanceof OwnedCommandCleanupError) scope.unverifiedDrains.add(error);
      if (scope.signal.aborted && error instanceof Error && error.name === "AbortError" && error.cause === scope.signal.reason) {
        throw scope.signal.reason;
      }
      throw error;
    } finally {
      scope.pending.delete(command);
    }
  };
  return { ...actual, runGitCommand };
});

vi.mock("../windows-job-wrapper", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../windows-job-wrapper")>();
  const wrapCommandInWindowsJob: typeof actual.wrapCommandInWindowsJob = (options) => {
    const compiledLauncher = inject("nativeHelperFixtures").windowsGitJobLauncher;
    if (!compiledLauncher) throw new Error("The Windows Git fixture launcher is unavailable.");
    return actual.wrapCommandInWindowsJob({ ...options, compiledLauncher });
  };
  return { ...actual, wrapCommandInWindowsJob };
});

const repository = { provider: "gitlab", host: "gitlab.com", owner: "fixture/subgroup", repo: "stack" } as const;
const root = "projects/fixture%2Fsubgroup%2Fstack";
const actor = { backend: "codex", threadId: "upper-owner" } as const;
const sample = (iid: number, branch: string, base: string, head: string) => ({
  iid, state: "opened", source_branch: branch, target_branch: base, sha: head, project_id: 7, source_project_id: 7, target_project_id: 7,
});

const replayScenarios = [
  ["independent upper and unnumbered tail", false, "main"],
  ["advanced lower and upper targeting trunk", true, "main"],
  ["advanced lower and upper targeting lower", true, "lower"],
] as const;

type ReplaySeed = {
  dir: string;
  trunk: string;
  lower: string;
  original: string;
};

let replaySeedRoot: string | undefined;
let replaySeeds: Promise<{ independent: ReplaySeed; advanced: ReplaySeed }>;

async function createReplaySeeds() {
  replaySeedRoot = await realpath(await mkdtemp(join(tmpdir(), "pwragent-gitlab-stack-seed-")));
  const baseDir = join(replaySeedRoot, "base");
  await mkdir(baseDir);
  const baseWorkspace = join(baseDir, "workspace");
  const baseBare = join(baseDir, "remote.git");
  const initGit = new StackGit(stackGitRunner, baseDir);
  await initGit.output(["init", "--template=", "-b", "main", baseWorkspace]);
  await initGit.output(["init", "--template=", "--bare", baseBare]);
  const baseGit = new StackGit(stackGitRunner, baseWorkspace);
  await baseGit.output(["config", "user.email", "fixture@example.invalid"]);
  await baseGit.output(["config", "user.name", "Fixture"]);
  await baseGit.output(["config", "commit.gpgSign", "false"]);
  await baseGit.output(["config", "core.autocrlf", "false"]);
  const commitIn = async (git: StackGit, cwd: string, file: string, content = file) => {
    await writeFile(join(cwd, `${file}.txt`), `${content}\n`);
    await git.output(["add", `${file}.txt`]);
    await git.output(["commit", "-m", file]);
  };
  await commitIn(baseGit, baseWorkspace, "trunk");
  const trunk = (await baseGit.tip("main"))!;
  await baseGit.output(["switch", "-c", "lower"]);
  await commitIn(baseGit, baseWorkspace, "trunk", "lower first edit");
  await baseGit.output(["remote", "add", "origin", "https://gitlab.com/fixture/subgroup/stack.git"]);

  const buildVariant = async (name: string, lowerAdvanced: boolean): Promise<ReplaySeed> => {
    const dir = join(replaySeedRoot!, name);
    await cp(baseDir, dir, { recursive: true });
    const cwd = join(dir, "workspace");
    const bare = join(dir, "remote.git");
    const git = new StackGit(stackGitRunner, cwd);
    await git.output(["update-index", "-q", "--refresh"]);
    await git.output(["switch", "-c", "upper", lowerAdvanced ? "lower" : "main"]);
    await commitIn(git, cwd, "upper");
    const original = (await git.tip("upper"))!;
    if (lowerAdvanced) {
      await git.output(["switch", "lower"]);
      await commitIn(git, cwd, "trunk", "lower second edit");
      await git.output(["switch", "upper"]);
    }
    const lower = (await git.tip("lower"))!;
    await git.output(["push", bare, "main", "lower", "upper"]);
    return { dir, trunk, lower, original };
  };

  const independent = await buildVariant("independent", false);
  const advanced = await buildVariant("advanced", true);
  return { independent, advanced };
}

beforeAll(async () => {
  replaySeeds = createReplaySeeds();
  await replaySeeds;
});

afterAll(async () => {
  // The setup hook can time out before Git has finished writing the seeds.
  await replaySeeds?.catch(() => {});
  if (replaySeedRoot) await rm(replaySeedRoot, { recursive: true, force: true });
});

it.for(replayScenarios)("replays only the upper changes and can retry publication (%s)", ([, lowerAdvanced, initialBase], context) =>
  runPublicationFixture(context, own => replayPublication(lowerAdvanced, initialBase, own)));

type PublicationCleanup = (gitDrained: boolean) => Promise<void>;

function runPublicationFixture(
  { onTestFinished, signal }: Pick<TestContext, "onTestFinished" | "signal">,
  replay: (own: (cleanup: PublicationCleanup) => void) => Promise<void>,
): Promise<void> {
  let cleanup: PublicationCleanup | undefined;
  const teardown = new AbortController();
  const scope = {
    signal: AbortSignal.any([signal, teardown.signal]),
    pending: new Set<Promise<unknown>>(),
    unverifiedDrains: new Set<OwnedCommandCleanupError>(),
  };
  const running = publicationGit.run(scope, () => replay((close) => { cleanup = close; }));
  onTestFinished(async () => {
    // A detached command may still belong to this test after its body settles.
    // Keep the aborted scope attached to late continuations across tests.
    teardown.abort(new Error("Publication fixture finished"));
    const [body] = await Promise.allSettled([running]);
    await Promise.allSettled(scope.pending);
    // Command failures can settle before this hook starts. Retain shutdown
    // failures separately so the fixture survives an unverified process tree.
    const failures = new Set<unknown>(scope.unverifiedDrains);
    if (body.status === "rejected" && signal.aborted && body.reason !== signal.reason) {
      failures.add(body.reason);
    }
    vi.restoreAllMocks();
    try {
      await cleanup?.(scope.unverifiedDrains.size === 0);
    } catch (error) {
      failures.add(error);
    }
    if (failures.size === 1) throw failures.values().next().value;
    if (failures.size > 1) throw new AggregateError([...failures], "Publication fixture teardown failed");
  });
  return running;
}

async function waitForGitHelperPid(pidFile: string, signal: AbortSignal): Promise<number> {
  for (;;) {
    signal.throwIfAborted();
    const pid = await readFile(pidFile, { encoding: "utf8", signal }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    if (/^[1-9]\d*\n$/.test(pid)) return Number(pid);
    await delay(20, undefined, { signal });
  }
}

it("retains the fixture when a settled Git command could not verify shutdown", async (context) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pwragent-unverified-git-")));
  const failure = new OwnedCommandCleanupError("Fixture could not verify Git shutdown");
  let finish!: () => Promise<void>;
  try {
    await runPublicationFixture({
      signal: context.signal,
      onTestFinished: callback => { finish = async () => { await callback(context); }; },
    }, async own => {
      own(async gitDrained => {
        if (gitDrained) await rm(cwd, { recursive: true, force: true });
      });
      await Promise.allSettled([gitExecutable.runGitCommand(cwd, ["--version"], {
        beforeSpawn: () => { throw failure; },
      })]);
    });
    await expect(finish()).rejects.toBe(failure);
    await expect(realpath(cwd)).resolves.toBe(cwd);
  } finally {
    // The injected failure happened before spawn, so the oracle owns this path.
    await rm(cwd, { recursive: true, force: true });
  }
});

it("drains publication Git before removing a timed-out fixture and refuses late commands", async (context) => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pwragent-gitlab-deadline-")));
  const pidFile = join(cwd, "helper.pid");
  const script = join(cwd, "hold.cjs");
  const deadline = new AbortController();
  const timeout = new Error("Fixture test deadline");
  const quote = (value: string) => "'" + value.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
  let finish: (() => Promise<void>) | undefined;
  let finishing: Promise<void> | undefined;
  let lateCommand!: () => ReturnType<typeof gitExecutable.runGitCommand>;
  let pid = 0;
  let helperAliveAtCleanup: boolean | undefined;
  let workspaceSafeToRemove = true;
  let childOutcome: Promise<PromiseSettledResult<unknown>[]> | undefined;
  try {
    await writeFile(script, [
      // Keep the helper alive through graceful termination so teardown must join the tree.
      'process.on("SIGTERM", () => {});',
      'require("node:fs").writeFileSync(process.argv[2], String(process.pid) + "\\n");',
      "setInterval(() => {}, 1000);",
    ].join("\n"));
    const running = runPublicationFixture({
      signal: AbortSignal.any([context.signal, deadline.signal]),
      onTestFinished: callback => { finish = async () => { await callback(context); }; },
    }, async own => {
      own(async gitDrained => {
        workspaceSafeToRemove = gitDrained;
        helperAliveAtCleanup = isProcessIdAlive(pid);
        if (gitDrained) await rm(cwd, { recursive: true, force: true });
      });
      await gitExecutable.runGitCommand(cwd, ["init", "-q"]);
      const child = gitExecutable.runGitCommand(cwd, [
        "-c", `alias.held=!${quote(process.execPath)} ${quote(script)} ${quote(pidFile)}`, "held",
      ]);
      // The body can finish on a different branch of work while Git is live.
      childOutcome = Promise.allSettled([child]);
      lateCommand = AsyncLocalStorage.bind(() => gitExecutable.runGitCommand(cwd, ["rev-parse", "--git-dir"]));
    });
    await running;
    const ready = new AbortController();
    const pidRead = waitForGitHelperPid(pidFile, AbortSignal.any([context.signal, ready.signal]));
    try {
      pid = await Promise.race([pidRead, childOutcome!.then(([result]) => {
        throw new Error("Publication Git exited before its helper reported the PID", {
          cause: result?.status === "rejected" ? result.reason : undefined,
        });
      })]);
    } finally {
      ready.abort();
      await Promise.allSettled([pidRead]);
    }
    deadline.abort(timeout);
    await expect(lateCommand()).rejects.toBe(timeout);
    finishing = finish?.();
    await finishing;
    expect(helperAliveAtCleanup).toBe(false);
    expect(await childOutcome).toEqual([{ status: "rejected", reason: timeout }]);
    await expect(lateCommand()).rejects.toBe(timeout);
  } finally {
    // Rescue the fixture when running this oracle against the original hook.
    deadline.abort(timeout);
    if (isProcessIdAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* The abort may already have reaped it. */ }
    }
    try {
      await childOutcome;
      await (finishing ?? finish?.());
    } finally {
      if (workspaceSafeToRemove) await rm(cwd, { recursive: true, force: true });
    }
  }
});

async function replayPublication(lowerAdvanced: boolean, initialBase: "main" | "lower", own: (cleanup: PublicationCleanup) => void) {
  const seed = (await replaySeeds)[lowerAdvanced ? "advanced" : "independent"];
  const parentDir = await realpath(await mkdtemp(join(tmpdir(), "pwragent-gitlab-stack-")));
  const cwd = join(parentDir, "workspace");
  const bare = join(parentDir, "remote.git");
  const db = openInMemoryStateDb();
  own(async gitDrained => {
    resetDesktopOverlayStoreForTests();
    db.close();
    if (gitDrained) await rm(parentDir, { recursive: true, force: true });
  });
  setDesktopOverlayStoreForTests(new SqliteOverlayStore(db));
  await cp(seed.dir, parentDir, { recursive: true });
  const git = new StackGit(stackGitRunner, cwd);
  const remote = new StackGit(stackGitRunner, bare);
  // Copying .git/index gives working files new inodes/mtimes; refresh the stat cache once.
  await git.output(["update-index", "-q", "--refresh"]);
  const commit = async (file: string, content = file) => {
    await writeFile(join(cwd, `${file}.txt`), `${content}\n`);
    await git.output(["add", `${file}.txt`]);
    await git.output(["commit", "-m", file]);
  };
  const { trunk, lower, original } = seed;

  let rejected = false;
  let lowerIntegration: string | undefined;
  let upperBase: string = initialBase;
  const retargets: string[] = [];
  const leases: string[][] = [];
  const run = stackGitRunner.run;
  vi.spyOn(stackGitRunner, "run").mockImplementation(async (dir, args, options) => {
    const remotePosition = args.indexOf("--") + 1;
    if (!["ls-remote", "fetch", "push"].includes(args[0]!) || remotePosition === 0 || args[remotePosition] !== "origin") {
      return await run(dir, args, options);
    }
    if (args[0] === "push") {
      leases.push(args.filter((arg) => arg.startsWith("--force-with-lease=")));
      if (!rejected) {
        rejected = true;
        return { stdout: "", stderr: "Fixture rejected the first push", exitCode: 1 };
      }
    }
    const localArgs = [...args];
    localArgs[remotePosition] = bare;
    return await run(dir, localArgs, options);
  });
  const api: Pick<GitLabPrFetcher, "readApi" | "writeApi"> = {
    async readApi<T>(host: string, path: string): Promise<T> {
      expect(host).toBe(repository.host);
      switch (path) {
        case root: return { id: 7, default_branch: "main" } as T;
        case `${root}/merge_requests/1`: return {
          ...sample(1, "lower", "main", (await remote.tip("lower"))!),
          ...(lowerIntegration && { state: "merged", squash_commit_sha: lowerIntegration }),
        } as T;
        case `${root}/merge_requests/2`: return sample(2, "upper", upperBase, (await remote.tip("upper"))!) as T;
        default: throw new Error(`Unexpected GitLab read ${path}`);
      }
    },
    async writeApi<T>(host: string, path: string, method: string, body: unknown): Promise<T> {
      expect([host, path, method]).toEqual([repository.host, `${root}/merge_requests/2`, "PUT"]);
      upperBase = (body as { target_branch: string }).target_branch;
      retargets.push(upperBase);
      return await api.readApi<T>(host, path);
    },
  };
  const complete = vi.fn();
  const registry = {
    listThreads: async () => [{ source: actor.backend, id: actor.threadId, title: "Upper thread", linkedDirectories: [{ path: cwd }] }],
    isIncompleteThreadList: () => false,
    withStackWorktreeMutation: (_dir: string, work: () => unknown) => work(),
    holdStackThread: () => () => undefined,
    stackThreadActive: () => false,
    hasStackNotice: () => false,
    readStackPaths: () => [],
    publishStackNotice: vi.fn(),
    publishStackCompletion: complete,
  } as unknown as DesktopBackendRegistry;
  const publisher = new GitLabStackPublisher(repository, api);
  const service = new StackOperationsService();
  const request = { repository, actor, number: 2, automated: false, directories: [cwd], expectedHead: original };
  const linkRequest = async () => {
    const link = { ...await publisher.readLink(await publisher.read(2), 1), parentNumber: 1 };
    await service.verifyPublishHead(request, "upper", original, link);
    return { ...request, link, readGate: async () => undefined, readTarget: publisher.target(link) };
  };
  const commonDir = join(cwd, ".git");
  const store = new GhStackCatalogStore();
  if (!lowerAdvanced) {
    const stack = { trunk: { branch: "main", head: trunk }, branches: [{ branch: "lower", head: lower, base: trunk }] };
    const catalog: GhStackCatalog = { schemaVersion: 1, repository: "gitlab.com:fixture/subgroup/stack", stacks: [stack] };
    const wrong = { ...stack, branches: [{ ...stack.branches[0]!, pullRequest: { number: 9 } }] };
    await store.writeIfUnchanged(commonDir, { ...catalog, stacks: [wrong] }, "");
    await expect(service.publish(await linkRequest(), registry)).rejects.toMatchObject({ code: "ambiguous_layer" });
    await store.writeIfUnchanged(commonDir, { ...catalog, stacks: [stack] }, (await store.read(commonDir)).sha256);
  }
  await expect(service.publish(await linkRequest(), registry)).rejects.toThrow("Fixture rejected the first push");
  const replayed = (await git.tip("upper"))!;
  expect(replayed).not.toBe(original);
  expect(await remote.tip("upper")).toBe(original);
  expect(await git.tip("lower")).toBe(lower);
  await expect(service.publish(await linkRequest(), registry)).resolves.toEqual({ head: replayed, pushed: true, base: "lower" });
  expect(retargets).toEqual(initialBase === "lower" ? [] : ["lower"]);
  expect(leases).toEqual(Array.from({ length: 2 }, () => [`--force-with-lease=refs/heads/upper:${original}`]));
  expect((await remote.output(["log", "--format=%s", "lower..upper"])).trim()).toBe("upper");

  if (initialBase === "lower") {
    await git.output(["switch", "lower"]);
    await commit("bottom-repair");
    const repaired = (await git.tip("lower"))!;
    const layer = { branch: "lower", parent: "main", health: "needs_push", role: "layer" } as const;
    const stack = { key: "fixture", name: "lower", repository: "gitlab.com:fixture/subgroup/stack", inferred: false, trunk: "main", layers: [] };
    await expect(service.publish({ ...request, number: 1, expectedHead: lower, readGate: async () => ({ layer, stack }),
      readTarget: publisher.target() }, registry)).resolves.toEqual({ head: repaired, pushed: true, base: "main" });
    expect(await remote.tip("lower")).toBe(repaired);
    expect(leases.at(-1)).toEqual([`--force-with-lease=refs/heads/lower:${lower}`]);
  }

  await git.output(["switch", "main"]);
  await git.output(["merge", "--squash", "lower"]);
  await git.output(["commit", "-m", "Squash lower MR"]);
  lowerIntegration = (await git.tip("main"))!;
  await git.output(["push", bare, "main"]);
  await git.output(["switch", "upper"]);
  const layer = { branch: "upper", parent: "lower", health: "parent_merged", role: "layer" } as const;
  const stack = { key: "fixture", name: "lower", repository: "gitlab.com:fixture/subgroup/stack", inferred: false, trunk: "main", layers: [] };
  const result = await service.publish({ ...request, expectedHead: replayed,
    readGate: async () => ({ layer, stack: { ...stack, layers: [{ branch: "lower", parent: "main", health: "in_sync",
      role: "layer", pullRequest: { number: 1 } }, layer] } }), readTarget: publisher.target() }, registry);
  expect(result).toEqual({ head: await remote.tip("upper"), pushed: true, base: "main" });
  expect(retargets).toEqual(initialBase === "lower" ? ["main"] : ["lower", "main"]);
  expect(leases.at(-1)).toEqual([`--force-with-lease=refs/heads/upper:${replayed}`]);
  expect((await remote.output(["log", "--format=%s", "main..upper"])).trim()).toBe("upper");
  await expect(new GhStackCatalogStore().read(join(cwd, ".git"))).resolves.toMatchObject({ catalog: { stacks: [{ branches: [
    { branch: "lower", pullRequest: { number: 1, merged: true } },
    { branch: "upper", base: lowerIntegration, pullRequest: { number: 2 } },
  ] }] } });
  expect(complete).toHaveBeenCalledTimes(2);
}

const upperSha = "a".repeat(40);
const lowerSha = "b".repeat(40);
const tracked: GhStack = { trunk: { branch: "main" }, branches: [
  { branch: "lower", pullRequest: { number: 1 } }, { branch: "upper", pullRequest: { number: 2 } },
] };

it("blocks an operator merge when the upper MR is tracked in a secondary checkout", async () => {
  const catalog: GhStackCatalog = { schemaVersion: 1, repository: "gitlab.com:fixture/subgroup/stack", stacks: [tracked] };
  const primary = "/fixture/primary";
  const secondary = "/fixture/secondary";
  const catalogs = vi.spyOn(stackReader, "readLiveStackCatalogs").mockImplementation(async (dirs) =>
    dirs.includes(secondary) ? [{ status: "ok", catalog }] : []);
  const mergeMergeRequest = vi.fn(async (params: { stackCatalogs?: Parameters<typeof assertGitLabStackMergeAllowed>[3] }) => {
    await assertGitLabStackMergeAllowed(repository, 2, sample(2, "upper", "main", upperSha), params.stackCatalogs ?? [],
      async (route) => route.includes("?") ? [] : sample(1, "lower", "main", lowerSha));
    return { summary: "Merged" };
  });
  const thread = { backend: actor.backend, threadId: actor.threadId };
  const readDirectories = vi.fn(async () => [primary, secondary]);
  setSharedGitLabPrFetcher(() => ({ mergeMergeRequest }) as unknown as GitLabPrFetcher, readDirectories);
  onTestFinished(() => {
    setSharedGitLabPrFetcher(undefined);
    catalogs.mockRestore();
  });
  await expect(mergeForgePullRequest({ cwd: primary, thread, method: "merge", checkStackOrder: true,
    pullRequest: "https://gitlab.com/fixture/subgroup/stack/-/merge_requests/2" })).rejects.toMatchObject({ code: "stack_parent_open" });
  expect(readDirectories).toHaveBeenCalledWith(thread);
});

it("rechecks a bottom layer against trunk without reading or updating a parent MR", async () => {
  let base = "main";
  const readApi = vi.fn(async (_host: string, path: string) => {
    expect(path).toBe(`${root}/merge_requests/1`);
    return sample(1, "lower", base, lowerSha);
  });
  const writeApi = vi.fn();
  const publisher = new GitLabStackPublisher(repository, { readApi: readApi as GitLabPrFetcher["readApi"], writeApi });
  const target = await publisher.target()(tracked, 0, 1, undefined, lowerSha);
  await expect(target.retarget()).resolves.toBeUndefined();
  base = "unrelated";
  await expect(target.retarget()).rejects.toMatchObject({ code: "stale_plan" });
  await expect(publisher.target()(tracked, 0, 1, undefined, lowerSha)).rejects.toMatchObject({ code: "stale_plan" });
  expect(writeApi).not.toHaveBeenCalled();
});

it("verifies both effective SSH destinations for a GitLab subgroup", async () => {
  let push = "ssh://git@push-alias/fixture/subgroup/stack.git";
  const git = new StackGit({ run: async (_cwd, args) => ({
    stdout: args.length === 1 ? "origin\n" : args.includes("--push") ? push : "git@fetch-alias:fixture/subgroup/stack.git",
    stderr: "", exitCode: 0,
  }) }, "/fixture");
  const resolve = vi.fn(async (host: string) => host.endsWith("-alias") ? "gitlab.com" : host);
  await expect(stackPublishRemote(git, repository, resolve)).resolves.toBe("origin");
  expect(resolve.mock.calls).toEqual([["fetch-alias"], ["push-alias"]]);
  for (const wrong of ["git@other.example:fixture/subgroup/stack.git", "git@push-alias:fixture/other/stack.git",
    "git@push-alias:fixture/subgroup/stack.git\ngit@other.example:fixture/subgroup/stack.git"]) {
    push = wrong;
    await expect(stackPublishRemote(git, repository, resolve)).rejects.toMatchObject({ code: "ambiguous_repository" });
  }
});

it.each(["merged", "opened", "fork", "wrong target", "ambiguous"])(
  "requires unique, same-project branch and target evidence for an unnumbered lower layer (%s)", async (evidence) => {
    const stack = { ...tracked, branches: [{ branch: "lower" }, tracked.branches[1]!] };
    const catalog: GhStackCatalog = { schemaVersion: 1, repository: "gitlab.com:fixture/subgroup/stack", stacks: [stack] };
    const row = { ...sample(1, "lower", "main", lowerSha), state: evidence === "opened" ? "opened" : "merged",
      ...(evidence === "fork" && { source_project_id: 8 }), ...(evidence === "wrong target" && { target_branch: "other" }) };
    const check = assertGitLabStackMergeAllowed(repository, 2, sample(2, "upper", "main", upperSha), [catalog], async (path) => {
      if (path.startsWith("/merge_requests?")) {
        expect(new URLSearchParams(path.split("?")[1]).get("source_branch")).toBe("lower");
        return evidence === "ambiguous" ? [row, { ...row, iid: 3 }] : [row];
      }
      expect(path).toBe("/merge_requests/1");
      return row;
    });
    if (evidence === "merged") await expect(check).resolves.toBeUndefined();
    else await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
  });

it("accepts matching source and target project IDs when GitLab omits project_id", async () => {
  const api = {
    async readApi<T>() { return { ...sample(2, "upper", "main", upperSha), project_id: undefined } as T; },
    writeApi: vi.fn(),
  };
  await expect(new GitLabStackPublisher(repository, api).read(2)).resolves.toMatchObject({ number: 2, project: 7 });
});

it.each([
  ["child head", 2, { sha: "c".repeat(40) }], ["child target", 2, { target_branch: "unrelated" }],
  ["parent head", 1, { sha: "d".repeat(40) }], ["parent target", 1, { target_branch: "unrelated" }],
  ["child fork", 2, { source_project_id: 8 }], ["parent fork", 1, { source_project_id: 8 }],
  ["child identity", 2, { iid: 4 }], ["child project", 2, { project_id: 8 }],
] as const)("refuses to retarget after the %s changes", async (_label, changed, fields) => {
  let changedNow = false;
  const writeApi = vi.fn();
  const api = {
    async readApi<T>(_host: string, path: string): Promise<T> {
      const row = path.endsWith("/1") ? sample(1, "lower", "main", lowerSha) : sample(2, "upper", "main", upperSha);
      return { ...row, ...(row.iid === changed && changedNow ? fields : {}) } as T;
    },
    writeApi,
  };
  const publisher = new GitLabStackPublisher(repository, api);
  const target = await publisher.target({ childBranch: "upper", childBase: "main", parentBranch: "lower", parentBase: "main",
    parentHead: lowerSha, trunk: "main" })(tracked, 1, 2, undefined, upperSha);
  changedNow = true;
  await expect(target.retarget()).rejects.toThrow();
  expect(writeApi).not.toHaveBeenCalled();
});

it.each(["opened", "merged"])("requires the tracked lower MR to merge even after the upper targets trunk (%s)", async (state) => {
  const catalog: GhStackCatalog = { schemaVersion: 1, repository: "gitlab.com:fixture/subgroup/stack", stacks: [tracked] };
  const check = assertGitLabStackMergeAllowed(repository, 2, sample(2, "upper", "main", upperSha), [catalog],
    async (path) => {
      expect(path).toBe("/merge_requests/1");
      return { ...sample(1, "lower", "main", lowerSha), state };
    });
  if (state === "merged") await expect(check).resolves.toBeUndefined();
  else await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
});
