import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ThreadGitRunner } from "../app-server/thread-git-actions";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { initializeDesktopBackendRegistry, disposeDesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ThreadInspectionTools } from "../app-server/thread-inspection-tools";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { setDesktopOverlayStoreForTests, resetDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import * as appState from "../state/app-state";
import { createFactoryLaunchPublisher } from "../factory-launch-publish";
import { pushFactoryLaunchHead, readFactoryLaunchRemote, refreshFactoryLaunchBase } from "../factory-launch-git";
import { checkpoint, origin, recordingForge, url } from "./helpers/factory-publish-fixture";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "factory-publish-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "work");
  const key = join(root, "signing");
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "gitconfig") };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_COUNT|CONFIG_PARAMETERS)$/.test(key)) {
      delete (env as NodeJS.ProcessEnv)[key];
    }
  }
  mkdirSync(cwd);
  const run = (...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key], { cwd, env });
  writeFileSync(join(root, "allowed"), `builder@example.test ${readFileSync(key + ".pub", "utf8")}`);
  run("init", "-b", "main");
  run("config", "user.email", "builder@example.test");
  run("config", "user.name", "Builder");
  run("config", "user.signingkey", key);
  run("config", "gpg.format", "ssh");
  run("config", "gpg.ssh.allowedSignersFile", join(root, "allowed"));
  run("config", "commit.gpgsign", "true");
  const bare = join(root, "delivery.git");
  run("init", "--bare", "-b", "main", bare);
  run("remote", "add", "origin", join(root, "unused"));
  run("remote", "add", "delivery", bare);
  function commit(file: string, content: string) {
    writeFileSync(join(cwd, file), content);
    run("add", "--", file);
    run("commit", "-m", "fix(tests): cover publication");
    return run("rev-parse", "HEAD").trim();
  }
  const baseOid = commit("topic.txt", "first\nsecond\nthird\nfourth\n");
  run("push", "delivery", "main");
  run("switch", "-c", "topic");
  const headOid = commit("topic.txt", "changed\nsecond\nthird\nfourth\n");
  const input = checkpoint(cwd, headOid, baseOid);
  const target = { ...input, origin, remote: "delivery" };
  const commands: string[][] = [];
  const git: ThreadGitRunner = async (path, args) => {
    expect(path).toBe(cwd);
    commands.push(args);
    const output = run(...args);
    // Present the disposable bare transport as the approved forge repository.
    if (args[0] === "remote" && args[1] === "get-url" && output.trim() === bare) return "https://github.com/test/demo.git";
    return output;
  };
  return { input, target, git, run, commit, cwd, commands, evidenceDir: join(root, "state", "factory-launch") };
}

it("publishes a signed branch once, recovering lost push and create responses from the real remote and forge", async () => {
  const { input, git, run, commands, evidenceDir } = fixture();
  const { state, ports } = recordingForge(input, evidenceDir);
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("publish-");
  const db = StateDb.open(dbPath);
  const store = new SqliteOverlayStore(db);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  setDesktopOverlayStoreForTests(store);
  resetAppServerServiceForTests();
  initializeDesktopBackendRegistry(() => createDesktopBackendRegistry({
    codexClient: new CodexAppServerClient({ directoryResolver: async () => [] }),
    overlayStore: store, messagingStore: null, useMachineAcpDiscovery: false, useMachineClaudeDiscovery: false,
  }));
  vi.spyOn(ThreadInspectionTools.prototype, "readThreadInspectionSummaryForMutation").mockResolvedValue({
    threadId: input.threadId, backend: input.backend, title: "Controlled coding thread", linkedDirectories: [],
  });
  onTestFinished(async () => {
    await appServerService.close();
    await disposeDesktopBackendRegistry();
    resetDesktopOverlayStoreForTests();
    vi.restoreAllMocks();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  });
  ports.attach = appServerService.factoryLaunchPublicationPorts().attach;
  const losePush: ThreadGitRunner = async (...args) => {
    const result = await git(...args);
    if (args[1][0] === "push") throw new Error("push response lost");
    return result;
  };
  const advance = () => createFactoryLaunchPublisher({ ...ports, git: losePush }).advance(input);
  expect(await advance()).toMatchObject({ status: "running" });
  expect(run("ls-remote", "delivery", "refs/heads/topic").trim()).toBe(`${input.headOid}\trefs/heads/topic`);
  input.resume = true;
  state.afterPost = async () => { throw new Error("create response lost"); };
  expect(await advance()).toMatchObject({ status: "running" });
  const { writes, result } = await measureSqliteWrites(() => Promise.all([advance(), advance()]));
  expect(result.find((outcome) => outcome.status === "completed")).toMatchObject({ evidence: { headOid: input.headOid } });
  expect(result.some((outcome) => outcome.status === "blocked")).toBe(false);
  expect((await measureSqliteWrites(advance)).writes.commits).toBe(0);
  expect(writes.walSampleErrors).toBe(0);
  expectSqliteWriteBudget({
    scenario: "factory-launch-ready-pr",
    note: "Attach one confirmed ready PR after restart. Publisher receipts live outside SQLite.",
    writes,
  });
  expect(commands.filter(([op]) => op === "push")).toHaveLength(1);
  expect(state.posts).toEqual([expect.objectContaining({
    draft: false, base: "main", head: "topic", body: expect.stringContaining("pnpm test"),
  })]);
  expect(store.readThreadPullRequestUrls(input)).toEqual([url]);
  expect(state.publications).toEqual([expect.objectContaining({
    reviewedHeadOid: input.headOid, baseOid: input.baseOid, prNumber: 7, repository: "test/demo",
  })]);
});

it("refreshes the intended remote, invalidates a moved base, and only rewrites overlapping work with a signature", async () => {
  const { target, git, run, commit, commands } = fixture();
  run("switch", "main");
  const unrelated = commit("other.txt", "unrelated");
  run("push", "delivery", "main");
  run("switch", "topic");
  expect(await refreshFactoryLaunchBase(target, git)).toEqual({ headOid: target.headOid, baseOid: unrelated });
  target.baseOid = unrelated;
  expect(await refreshFactoryLaunchBase(target, git)).toEqual({ headOid: target.headOid, baseOid: unrelated });
  run("switch", "main");
  target.baseOid = commit("topic.txt", "first\nsecond\nthird\nchanged\n");
  run("push", "delivery", "main");
  run("switch", "topic");
  run("branch", "unrelated", "topic");
  await expect(refreshFactoryLaunchBase(target, git, async () => { run("switch", "unrelated"); }))
    .rejects.toThrow("worktree changed");
  expect(run("rev-parse", "unrelated").trim()).toBe(target.headOid);
  run("switch", "topic");
  const refreshed = await refreshFactoryLaunchBase(target, git);
  expect(refreshed.headOid).not.toBe(target.headOid);
  expect(run("log", "-1", "--format=%P %G?").trim()).toBe(`${target.baseOid} G`);
  expect(commands.filter((args) => args.includes("rebase"))).toHaveLength(1);
  expect(commands.some((args) => args.includes("push"))).toBe(false);
});

it("preserves edits and refuses a stale repair lease or a different push destination", async () => {
  const { target, git, run, cwd, commands } = fixture();
  writeFileSync(join(cwd, "untracked"), "mine");
  await expect(refreshFactoryLaunchBase(target, git)).rejects.toThrow("worktree changed");
  expect(readFileSync(join(cwd, "untracked"), "utf8")).toBe("mine");
  rmSync(join(cwd, "untracked"));
  run("push", "delivery", "main:topic");
  await expect(pushFactoryLaunchHead({ ...target, expectedRemoteOid: null }, git)).rejects.toThrow("lease");
  run("remote", "set-url", "--push", "delivery", join(cwd, "other"));
  await expect(readFactoryLaunchRemote(target, git)).rejects.toThrow("destination");
  expect(commands.some(([op]) => op === "push")).toBe(false);
});
