import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, inject, it, onTestFinished, vi } from "vitest";
import { StackGit } from "@pwragent/owner-core/stacks/engine/git";
import type { GhStack } from "@pwragent/shared/stacks/catalog";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import { assertGitLabStackMergeAllowed } from "../stacks/gitlab-stack-merge";
import { GitLabStackPublisher } from "../stacks/gitlab-stack-publish";
import { GhStackCatalogStore, stackGitRunner } from "../stacks/stack-engine-ports";
import { StackOperationsService } from "../stacks/stack-operations-service";
import { resetDesktopOverlayStoreForTests, setDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

vi.mock("../native-relay-path", () => ({ nativeRelayPath: () => inject("nativeHelperFixtures").stackEngine!.relay }));

const repository = { provider: "gitlab", host: "gitlab.com", owner: "fixture/subgroup", repo: "stack" } as const;
const root = "projects/fixture%2Fsubgroup%2Fstack";
const actor = { backend: "codex", threadId: "upper-owner" } as const;
const sample = (iid: number, branch: string, base: string, head: string) => ({
  iid, state: "opened", source_branch: branch, target_branch: base, sha: head, project_id: 7, source_project_id: 7, target_project_id: 7,
});

it("retries a GitLab link after a rejected leased push and advances it after a squash merge", async () => {
  const parentDir = await realpath(await mkdtemp(join(tmpdir(), "pwragent-gitlab-stack-")));
  const cwd = join(parentDir, "workspace");
  const bare = join(parentDir, "remote.git");
  const db = openInMemoryStateDb();
  setDesktopOverlayStoreForTests(new SqliteOverlayStore(db));
  onTestFinished(async () => {
    vi.restoreAllMocks();
    resetDesktopOverlayStoreForTests();
    db.close();
    await rm(parentDir, { recursive: true, force: true });
  });
  const fixture = new StackGit(stackGitRunner, parentDir);
  await fixture.output(["init", "-b", "main", cwd]);
  await fixture.output(["init", "--bare", bare]);
  const git = new StackGit(stackGitRunner, cwd);
  const remote = new StackGit(stackGitRunner, bare);
  await git.output(["config", "user.email", "fixture@example.invalid"]);
  await git.output(["config", "user.name", "Fixture"]);
  await git.output(["config", "commit.gpgSign", "false"]);
  const commit = async (file: string) => {
    await writeFile(join(cwd, `${file}.txt`), `${file}\n`);
    await git.output(["add", `${file}.txt`]);
    await git.output(["commit", "-m", file]);
  };
  await commit("trunk");
  await git.output(["switch", "-c", "lower"]);
  await commit("lower");
  await git.output(["switch", "-c", "upper", "main"]);
  await commit("upper");
  const original = (await git.tip("upper"))!;
  const lower = (await git.tip("lower"))!;
  await git.output(["push", bare, "main", "lower", "upper"]);
  await git.output(["remote", "add", "origin", "https://gitlab.com/fixture/subgroup/stack.git"]);

  let rejected = false;
  let lowerIntegration: string | undefined;
  let upperBase = "main";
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
          ...sample(1, "lower", "main", lower),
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
  await expect(service.publish(await linkRequest(), registry)).rejects.toThrow("Fixture rejected the first push");
  const replayed = (await git.tip("upper"))!;
  expect(replayed).not.toBe(original);
  expect(await remote.tip("upper")).toBe(original);
  expect(await git.tip("lower")).toBe(lower);
  await expect(service.publish(await linkRequest(), registry)).resolves.toEqual({ head: replayed, pushed: true, base: "lower" });
  expect(retargets).toEqual(["lower"]);
  expect(leases).toEqual(Array.from({ length: 2 }, () => [`--force-with-lease=refs/heads/upper:${original}`]));
  expect((await remote.output(["log", "--format=%s", "lower..upper"])).trim()).toBe("upper");

  await git.output(["switch", "main"]);
  await git.output(["merge", "--squash", "lower"]);
  await git.output(["commit", "-m", "Squash lower MR"]);
  lowerIntegration = (await git.tip("main"))!;
  await git.output(["push", bare, "main"]);
  await git.output(["switch", "upper"]);
  const layer = { branch: "upper", parent: "lower", health: "parent_merged", role: "layer" } as const;
  const stack = { key: "fixture", name: "lower", repository: "gitlab.com:fixture/subgroup/stack", inferred: false, trunk: "main", layers: [] };
  const result = await service.publish({ ...request, expectedHead: replayed,
    readGate: async () => ({ layer, stack }), readTarget: publisher.target() }, registry);
  expect(result).toEqual({ head: await remote.tip("upper"), pushed: true, base: "main" });
  expect(retargets).toEqual(["lower", "main"]);
  expect(leases.at(-1)).toEqual([`--force-with-lease=refs/heads/upper:${replayed}`]);
  expect((await remote.output(["log", "--format=%s", "main..upper"])).trim()).toBe("upper");
  await expect(new GhStackCatalogStore().read(join(cwd, ".git"))).resolves.toMatchObject({ catalog: { stacks: [{ branches: [
    { branch: "lower", pullRequest: { number: 1, merged: true } },
    { branch: "upper", base: lowerIntegration, pullRequest: { number: 2 } },
  ] }] } });
  expect(complete).toHaveBeenCalledTimes(2);
});

const upperSha = "a".repeat(40);
const lowerSha = "b".repeat(40);
const tracked: GhStack = { trunk: { branch: "main" }, branches: [
  { branch: "lower", pullRequest: { number: 1 } }, { branch: "upper", pullRequest: { number: 2 } },
] };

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
  const catalog = { schemaVersion: 1, repository: "gitlab.com:fixture/subgroup/stack", stacks: [tracked] } as const;
  const check = assertGitLabStackMergeAllowed(repository, 2, sample(2, "upper", "main", upperSha), [{ ...catalog, stacks: [tracked] }],
    async (path) => {
      expect(path).toBe("/merge_requests/1");
      return { ...sample(1, "lower", "main", lowerSha), state };
    });
  if (state === "merged") await expect(check).resolves.toBeUndefined();
  else await expect(check).rejects.toMatchObject({ code: "stack_parent_open" });
});
