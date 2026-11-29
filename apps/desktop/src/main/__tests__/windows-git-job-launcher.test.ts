import * as childProcess from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { runGitCommand, streamGitCommand } from "../app-server/git-executable";
import { GitWorkingStateService } from "../app-server/git-working-state-service";
import { readCurrentGitBranch } from "../app-server/linked-directory-identity";
import { WorktreeArchiveService } from "../app-server/worktree-archive-service";
import { PR_METADATA_PRIORITY, runPrMetadataGit } from "../pr-status/pr-metadata-process";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { readWindowsJobStartupTelemetry, windowsJobCleanupVerified, wrapCommandInWindowsJob } from "../windows-job-wrapper";
import { isolateProcessGitEnvironment } from "./helpers/isolated-git";

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

describe.skipIf(process.platform !== "win32")("compiled Windows Git Job launcher", () => {
  let launcher: string;
  let sandbox: string;
  let git: string;
  let gitEnv: NodeJS.ProcessEnv;
  let root: string;

  function runFixtureGit(...args: string[]): string {
    return childProcess.execFileSync(git, ["-C", root, ...args], { env: gitEnv, encoding: "utf8", windowsHide: true });
  }

  beforeAll(async () => {
    const prepared = inject("nativeHelperFixtures").windowsGitJobLauncher;
    if (!prepared || !existsSync(prepared)) throw new Error("The compiled Windows Job launcher fixture was not prepared");
    launcher = prepared;
    expect(windowsJobLauncherPath()).toBe(launcher);
    sandbox = await mkdtemp(path.join(os.tmpdir(), "pwragent Windows Git job "));
    git = childProcess.execFileSync("where.exe", ["git.exe"], { encoding: "utf8", windowsHide: true }).split(/\r?\n/)[0]!;
    // A signing-enabled global config would break the fixture's first commit.
    const operatorConfig = path.join(sandbox, "operator-gitconfig");
    const missingSigner = JSON.stringify(path.join(sandbox, "missing-fixture-signer.exe"));
    await writeFile(operatorConfig, `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${missingSigner}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", operatorConfig);
    const restoreGitEnv = isolateProcessGitEnvironment(sandbox);
    try {
      gitEnv = { ...process.env };
    } finally {
      restoreGitEnv();
      vi.unstubAllEnvs();
    }
    root = path.join(sandbox, "fixture clone");
    childProcess.execFileSync(git, ["init", "-b", "main", root], { cwd: sandbox, env: gitEnv, windowsHide: true });
    runFixtureGit("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "base");
    await writeFile(path.join(sandbox, "hold-checkout.cjs"), `
      require('node:fs').writeFileSync(process.env.FIXTURE_PID, String(process.pid));
      setTimeout(() => process.exit(98), 20_000);
    `);
    await writeFile(path.join(sandbox, "git-handoff.cjs"), `
      const child = require('node:child_process').spawn(process.execPath, [require.resolve('./hold-checkout.cjs')], {
        // Skip the driver's own libuv Job so its exit leaves the worker in the PwrAgent Job.
        cwd: process.env.FIXTURE_WORKTREE, detached: true, stdio: 'ignore', windowsHide: true,
      });
      child.once('spawn', () => child.unref());
    `);
    await writeFile(path.join(sandbox, "stream-handoff.cjs"), `
      const fs = require('node:fs');
      const child = require('node:child_process').spawn(process.execPath, [require.resolve('./hold-checkout.cjs')], {
        cwd: process.env.FIXTURE_WORKTREE, detached: true, stdio: 'ignore', windowsHide: true,
      });
      child.once('spawn', () => {
        const wait = () => {
          if (!fs.existsSync(process.env.FIXTURE_PID)) return setTimeout(wait, 10);
          child.unref();
          process.stdout.write('stream-ready\\n', () => process.exit(0));
        };
        wait();
      });
    `);
  }, 30_000);

  afterAll(async () => {
    if (sandbox) await rm(sandbox, { force: true, recursive: true, maxRetries: 2 });
  });

  it("matches direct Git for each stack command and honors the selected executable and Git environment", async () => {
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    try {
      const env = {
        ...gitEnv, PWRAGENT_GIT_PATH: git, GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "fixture.marker", GIT_CONFIG_VALUE_0: 'a quote " and a backslash \\',
      };
      const commands = [
        ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
        ["worktree", "list", "--porcelain", "-z"],
        ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)", "refs/heads/", "refs/remotes/"],
        ["config", "--get", "fixture.marker"],
        ["-c", 'fixture.argv=  ü "quoted" \\', "config", "--get", "fixture.argv"],
      ];
      for (const args of commands) {
        const expected = childProcess.execFileSync(git, ["-C", root, ...args], { env, encoding: "utf8" });
        const result = await runGitCommand(root, args, { env, ownProcessTree: true, purpose: "stack-status" });
        expect(result.stdout).toBe(expected);
      }
      expect(spawn.mock.calls.map(([command]) => command)).toEqual(commands.map(() => launcher));
    } finally {
      spawn.mockClear();
    }
  }, 30_000);

  it("confirms cleanup without executing a Git target when stopped before startup", async () => {
    const wrapper = wrapCommandInWindowsJob({
      command: process.execPath,
      args: ["-e", "process.exit(42)"],
      env: process.env,
      cwd: sandbox,
      compiledLauncher: launcher,
      keepDrainEvidenceOnStop: true,
    });
    try {
      wrapper.requestStop!();
      const child = childProcess.spawn(wrapper.command, wrapper.args, { env: wrapper.env, windowsHide: true, stdio: "ignore" });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      expect(code).toBe(1);
      expect(existsSync(wrapper.readyFilePath)).toBe(false);
      const phases = readWindowsJobStartupTelemetry(wrapper).phases.map(({ phase }) => phase);
      expect(phases).toContain("target-assigned");
      expect(phases).not.toContain("target-resumed");
      expect(windowsJobCleanupVerified(wrapper)).toBe(true);
    } finally {
      wrapper.cleanup();
    }
  }, 30_000);

  it.each(["abort", "timeout"])("drains a launcher handoff before a worktree can be removed after %s", async (stop) => {
    const checkout = path.join(sandbox, `checkout ${stop}`);
    const pidFile = path.join(sandbox, `${stop}.pid`);
    runFixtureGit("worktree", "add", "--detach", checkout);
    const controller = new AbortController();
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    const read = runPrMetadataGit(checkout, [path.join(sandbox, "git-handoff.cjs")], {
      timeout: stop === "timeout" ? 5_000 : 30_000,
      env: { ...gitEnv, PWRAGENT_GIT_PATH: process.execPath, FIXTURE_WORKTREE: checkout, FIXTURE_PID: pidFile },
      ownProcessTree: true, signal: controller.signal, purpose: "stack-checkout",
    }, { signal: controller.signal, priority: () => PR_METADATA_PRIORITY.selected });
    void read.catch(() => undefined);
    try {
      const pid = await Promise.race([
        vi.waitFor(async () => {
          const recorded = Number(await readFile(pidFile, "utf8"));
          expect(recorded).toBeGreaterThan(0);
          return recorded;
        }, { timeout: 10_000 }),
        read.then(({ stderr }) => { throw new Error(`The fixture exited before its descendant acquired the checkout: ${stderr}`); }),
      ]);
      const launch = spawn.mock.calls.find(([command]) => command === launcher);
      const startupStatusFilePath = (launch?.[2] as childProcess.SpawnOptions | undefined)?.env?.PWRAGENT_JOB_WRAPPER_STARTUP_STATUS_FILE;
      expect(startupStatusFilePath).toBeTruthy();
      await vi.waitFor(() => {
        const phases = readWindowsJobStartupTelemetry({ startupStatusFilePath: startupStatusFilePath! }).phases;
        expect(phases.map(({ phase }) => phase)).toContain("target-exited");
      });
      expect(() => process.kill(pid, 0)).not.toThrow();
      if (stop === "abort") {
        controller.abort();
        await expect(read).rejects.toMatchObject({ name: "AbortError" });
      } else {
        await expect(read).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
      }
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      runFixtureGit("worktree", "remove", checkout);
      expect(existsSync(checkout)).toBe(false);
    } finally {
      controller.abort();
      await read.catch(() => undefined);
      spawn.mockClear();
    }
  }, 30_000);

  it("archives and restores a dirty linked worktree through the compiled launcher without PowerShell", async () => {
    const worktree = path.join(sandbox, "archive restore worktree");
    const branch = "feature/compiled-archive";
    runFixtureGit("worktree", "add", "-b", branch, worktree);
    await writeFile(path.join(worktree, "tracked.txt"), "base\n");
    childProcess.execFileSync(git, ["-C", worktree, "add", "--", "tracked.txt"], { env: gitEnv, windowsHide: true });
    childProcess.execFileSync(git, [
      "-C", worktree, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "commit", "-m", "branch base",
    ], { env: gitEnv, windowsHide: true });
    const headBefore = childProcess.execFileSync(git, ["-C", worktree, "rev-parse", "HEAD"], {
      env: gitEnv, encoding: "utf8", windowsHide: true,
    }).trim();
    await writeFile(path.join(worktree, "tracked.txt"), "dirty tracked edit ü\n");
    await writeFile(path.join(worktree, "untracked.txt"), "dirty untracked file\n");

    const archiveService = new WorktreeArchiveService({ gitEnv: { ...gitEnv, PWRAGENT_GIT_PATH: git } });
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    try {
      const snapshot = await archiveService.archive({
        backend: "codex",
        threadId: "compiled-archive-parity",
        repositoryPath: root,
        worktreePath: worktree,
      });
      expect(existsSync(worktree)).toBe(false);
      expect(snapshot.sourceBranch).toBe(branch);
      expect(snapshot.sourceHead).toBe(headBefore);
      expect(snapshot.snapshotCommit).not.toBe(headBefore);

      const restored = await archiveService.restore({
        backend: "codex",
        threadId: "compiled-archive-parity",
        repositoryPath: root,
        worktreePath: worktree,
        snapshotRef: snapshot.snapshotRef,
        snapshotCommit: snapshot.snapshotCommit,
        snapshot,
        restoreSourceCheckout: true,
      });
      expect(restored.state).toBe("restored");
      expect(restored.detachedFrom).toBeUndefined();
      expect(restored.sourceBranch).toBe(branch);
      expect(existsSync(worktree)).toBe(true);
      expect(await readFile(path.join(worktree, "tracked.txt"), "utf8")).toBe("dirty tracked edit ü\n");
      expect(await readFile(path.join(worktree, "untracked.txt"), "utf8")).toBe("dirty untracked file\n");
      expect(childProcess.execFileSync(git, ["-C", worktree, "rev-parse", "HEAD"], {
        env: gitEnv, encoding: "utf8", windowsHide: true,
      }).trim()).toBe(headBefore);
      expect(childProcess.execFileSync(git, ["-C", worktree, "symbolic-ref", "--short", "HEAD"], {
        env: gitEnv, encoding: "utf8", windowsHide: true,
      }).trim()).toBe(branch);
      expect(childProcess.execFileSync(git, ["-C", worktree, "diff", "--cached", "--name-only"], {
        env: gitEnv, encoding: "utf8", windowsHide: true,
      }).trim()).toBe("");

      // 1 worktree remove + 1 worktree add + 2 read-tree calls = 4 owned spawns.
      expect(spawn.mock.calls.map(([command]) => command)).toEqual([launcher, launcher, launcher, launcher]);
      expect(spawn.mock.calls.some(([command]) => /powershell/i.test(String(command)))).toBe(false);
      for (const [, args] of spawn.mock.calls) {
        expect(args).toEqual(expect.arrayContaining(["-C"]));
      }
    } finally {
      spawn.mockClear();
    }
  }, 30_000);

  it("routes readCurrentGitBranch fallback through the compiled launcher without PowerShell", async () => {
    const branchWorktree = path.join(sandbox, "branch probe worktree");
    const detachedWorktree = path.join(sandbox, "detached probe worktree");
    runFixtureGit("worktree", "add", "-b", "feature/compiled-branch-probe", branchWorktree);
    runFixtureGit("worktree", "add", "--detach", detachedWorktree);
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    // Setting PWRAGENT_GIT_PATH forces probeCurrentGitBranch to defer to owned Git.
    vi.stubEnv("PWRAGENT_GIT_PATH", git);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    if (gitEnv.GIT_CONFIG_GLOBAL) vi.stubEnv("GIT_CONFIG_GLOBAL", gitEnv.GIT_CONFIG_GLOBAL);
    try {
      const expectedBranch = childProcess.execFileSync(git, ["-C", branchWorktree, "rev-parse", "--abbrev-ref", "HEAD"], {
        env: gitEnv, encoding: "utf8", windowsHide: true,
      }).trim();
      const expectedDetached = childProcess.execFileSync(git, ["-C", detachedWorktree, "rev-parse", "--abbrev-ref", "HEAD"], {
        env: gitEnv, encoding: "utf8", windowsHide: true,
      }).trim();
      expect(await readCurrentGitBranch(branchWorktree)).toBe(expectedBranch);
      expect(await readCurrentGitBranch(detachedWorktree)).toBe(expectedDetached);
      await expect(readCurrentGitBranch(branchWorktree, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
      expect(spawn.mock.calls.map(([command]) => command)).toEqual([launcher, launcher]);
    } finally {
      vi.unstubAllEnvs();
      spawn.mockClear();
      runFixtureGit("worktree", "remove", "--force", branchWorktree);
      runFixtureGit("worktree", "remove", "--force", detachedWorktree);
    }
  }, 30_000);

  it.each([
    ["worktree-archive", "abort"],
    ["worktree-archive", "timeout"],
    ["worktree-restore", "abort"],
    ["worktree-restore", "timeout"],
    ["branch-probe", "abort"],
    ["branch-probe", "timeout"],
  ] as const)("drains a %s launcher handoff with verified cleanup after %s", async (purpose, stop) => {
    const checkout = path.join(sandbox, `checkout ${purpose} ${stop}`);
    const pidFile = path.join(sandbox, `${purpose}-${stop}.pid`);
    runFixtureGit("worktree", "add", "--detach", checkout);
    const controller = new AbortController();
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    const running = runGitCommand(checkout, [path.join(sandbox, "git-handoff.cjs")], {
      timeout: stop === "timeout" ? 5_000 : 30_000,
      env: { ...gitEnv, PWRAGENT_GIT_PATH: process.execPath, FIXTURE_WORKTREE: checkout, FIXTURE_PID: pidFile },
      ownProcessTree: true,
      signal: controller.signal,
      purpose,
    });
    void running.catch(() => undefined);
    try {
      const pid = await Promise.race([
        vi.waitFor(async () => {
          const recorded = Number(await readFile(pidFile, "utf8"));
          expect(recorded).toBeGreaterThan(0);
          return recorded;
        }, { timeout: 10_000 }),
        running.then(({ stderr }) => { throw new Error(`The fixture exited before its descendant acquired the checkout: ${stderr}`); }),
      ]);
      const launch = spawn.mock.calls.find(([command]) => command === launcher);
      expect(launch).toBeDefined();
      expect(spawn.mock.calls.every(([command]) => command === launcher)).toBe(true);
      const startupStatusFilePath = (launch?.[2] as childProcess.SpawnOptions | undefined)?.env?.PWRAGENT_JOB_WRAPPER_STARTUP_STATUS_FILE;
      expect(startupStatusFilePath).toBeTruthy();
      await vi.waitFor(() => {
        const phases = readWindowsJobStartupTelemetry({ startupStatusFilePath: startupStatusFilePath! }).phases;
        expect(phases.map(({ phase }) => phase)).toEqual(expect.arrayContaining(["native-job-started", "ready", "target-exited"]));
      });
      expect(() => process.kill(pid, 0)).not.toThrow();
      if (stop === "abort") {
        controller.abort();
        await expect(running).rejects.toMatchObject({ name: "AbortError" });
      } else {
        await expect(running).rejects.toMatchObject({ killed: true, signal: "SIGTERM" });
      }
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      runFixtureGit("worktree", "remove", checkout);
      expect(existsSync(checkout)).toBe(false);
    } finally {
      controller.abort();
      await running.catch(() => undefined);
      spawn.mockClear();
    }
  }, 30_000);

  it("streams untracked files and early-stops through the compiled launcher without PowerShell", async () => {
    const untrackedDir = path.join(root, "untracked dir");
    await mkdir(untrackedDir, { recursive: true });
    const names = Array.from({ length: 20 }, (_, index) => `file-${String(index).padStart(2, "0")}-ü.txt`);
    await Promise.all(names.map((name) => writeFile(path.join(untrackedDir, name), "untracked\n")));
    const env = { ...gitEnv, PWRAGENT_GIT_PATH: git };
    const args = ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z", "--", "untracked dir"];
    const expected = childProcess.execFileSync(git, ["-C", root, ...args], { env, encoding: "utf8", windowsHide: true });
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    try {
      let fullOutput = "";
      const full = await streamGitCommand(root, args, {
        env,
        timeout: 10_000,
        purpose: "working-state",
        onStdout: (chunk) => {
          fullOutput += chunk;
          return true;
        },
      });
      expect(full).toEqual({ stopped: false });
      expect(fullOutput).toBe(expected);

      let earlyChunks = 0;
      const stopped = await streamGitCommand(root, args, {
        env,
        timeout: 10_000,
        purpose: "working-state",
        onStdout: () => {
          earlyChunks += 1;
          return false;
        },
      });
      expect(stopped).toEqual({ stopped: true });
      expect(earlyChunks).toBe(1);

      const service = new GitWorkingStateService({ gitEnv: env });
      const listed = await service.listOtherChanges(root, { maxFiles: 3 });
      expect(listed.truncated).toBe(true);
      expect(listed.changes).toHaveLength(3);
      expect(spawn.mock.calls.map(([command]) => command)).toEqual([launcher, launcher, launcher]);
    } finally {
      spawn.mockClear();
      await rm(untrackedDir, { force: true, recursive: true });
    }
  }, 30_000);

  it.each(["early-stop", "timeout"] as const)("drains a streamGitCommand launcher handoff with verified cleanup after %s", async (stop) => {
    const checkout = path.join(sandbox, `checkout stream ${stop}`);
    const pidFile = path.join(sandbox, `stream-${stop}.pid`);
    runFixtureGit("worktree", "add", "--detach", checkout);
    const spawn = vi.mocked(childProcess.spawn);
    spawn.mockClear();
    let seenReady = false;
    const streaming = streamGitCommand(checkout, [path.join(sandbox, "stream-handoff.cjs")], {
      timeout: stop === "timeout" ? 1_500 : 30_000,
      env: { ...gitEnv, PWRAGENT_GIT_PATH: process.execPath, FIXTURE_WORKTREE: checkout, FIXTURE_PID: pidFile },
      purpose: "working-state",
      onStdout: (chunk) => {
        if (chunk.includes("stream-ready")) seenReady = true;
        return stop === "early-stop" ? false : true;
      },
    });
    void streaming.catch(() => undefined);
    try {
      const pid = await Promise.race([
        vi.waitFor(async () => {
          const recorded = Number(await readFile(pidFile, "utf8"));
          expect(recorded).toBeGreaterThan(0);
          return recorded;
        }, { timeout: 10_000 }),
        streaming.then(async (result) => {
          if (stop === "early-stop" && existsSync(pidFile)) return Number(await readFile(pidFile, "utf8"));
          throw new Error(`The stream fixture settled before its descendant recorded its PID: ${JSON.stringify(result)}`);
        }),
      ]);
      const launch = spawn.mock.calls.find(([command]) => command === launcher);
      expect(launch).toBeDefined();
      expect(spawn.mock.calls.every(([command]) => command === launcher)).toBe(true);
      if (stop === "timeout") {
        const startupStatusFilePath = (launch?.[2] as childProcess.SpawnOptions | undefined)?.env?.PWRAGENT_JOB_WRAPPER_STARTUP_STATUS_FILE;
        expect(startupStatusFilePath).toBeTruthy();
        await vi.waitFor(() => {
          const phases = readWindowsJobStartupTelemetry({ startupStatusFilePath: startupStatusFilePath! }).phases;
          expect(phases.map(({ phase }) => phase)).toEqual(expect.arrayContaining(["native-job-started", "ready", "target-exited"]));
        });
        expect(() => process.kill(pid, 0)).not.toThrow();
      }
      await expect(streaming).resolves.toEqual({ stopped: true });
      expect(seenReady).toBe(true);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      runFixtureGit("worktree", "remove", checkout);
      expect(existsSync(checkout)).toBe(false);
    } finally {
      await streaming.catch(() => undefined);
      spawn.mockClear();
    }
  }, 30_000);
});
