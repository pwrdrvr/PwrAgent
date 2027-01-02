import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setGitCommandResolver } from "../git-command";
import {
  bundledGitConfigDirectory,
  bundledGitDirectory,
  bundledGitEnvironment,
  bundledGitExecutable,
} from "../bundled-git";
import { customGitEnvironment, gitRuntimeEnvironment } from "../git-runtime";
import { gitShellEnvironment } from "../git-shell-environment";
import { managedGitRoot } from "../managed-git-paths";
import { resolveGitExecutable, runGitCommand, streamGitCommand } from "../app-server/git-executable";
import { addManagedWorktree } from "../app-server/managed-worktree";

afterEach(() => {
  setGitCommandResolver(undefined);
  vi.unstubAllEnvs();
});

describe("explicit Git runtime selection", () => {
  it("caches an absolute executable instead of a PATH command", async () => {
    const env = { ...process.env };

    const first = await resolveGitExecutable(env);
    const second = await resolveGitExecutable(env);

    expect(path.isAbsolute(first)).toBe(true);
    expect(second).toBe(first);
    expect(path.basename(first).toLowerCase()).toMatch(/^git(?:\.exe)?$/);
  });

  it("uses the configured executable and lets the environment override it", async () => {
    setGitCommandResolver(() => process.execPath);
    expect(await resolveGitExecutable({})).toBe(process.execPath);
    expect(await resolveGitExecutable({ PWRAGENT_GIT_PATH: bundledGitExecutable() })).toBe(bundledGitExecutable());
    // Node also accepts -C; its version proves which executable actually ran.
    expect((await runGitCommand(os.tmpdir(), ["--version"], { env: {} })).stdout.trim()).toBe(process.version);
  });

  it("does not fall back for a missing configured executable on either execution path", async () => {
    setGitCommandResolver(() => path.join(os.tmpdir(), "missing-selected-git", "git"));
    await expect(runGitCommand(os.tmpdir(), ["--version"], { env: {} })).rejects.toMatchObject({ code: "ENOENT" });
    await expect(streamGitCommand(os.tmpdir(), ["--version"], { env: {}, timeout: 1000, onStdout: () => true })).rejects.toThrow();
  });

  it("removes bundled helpers from custom environments and restores them when cleared", async () => {
    const base = { ...process.env, PATH: path.dirname(process.execPath), PWRAGENT_GIT_PATH: undefined };
    const bundled = bundledGitEnvironment(base);
    const custom = customGitEnvironment(bundled, process.execPath);
    expect(custom.GIT_EXEC_PATH).toBeUndefined();
    expect(custom.LOCAL_GIT_DIRECTORY).toBeUndefined();
    expect(custom.GIT_TEMPLATE_DIR).toBeUndefined();
    expect(custom.PATH).not.toContain(bundledGitDirectory());
    expect(custom.PATH?.split(path.delimiter)[0]).toBe(path.dirname(process.execPath));
    setGitCommandResolver(() => process.execPath);
    expect(gitRuntimeEnvironment(bundled).GIT_EXEC_PATH).toBeUndefined();
    setGitCommandResolver(undefined);
    expect(gitRuntimeEnvironment(custom).GIT_EXEC_PATH).toContain(bundledGitDirectory());
    expect(await resolveGitExecutable(custom)).toBe(bundledGitExecutable());
  });

  it("drops the bundle's generated system config for a selected Git", () => {
    vi.stubEnv("PWRAGENT_HOME", path.join(os.tmpdir(), "pwragent-generated-config-home"));
    const generated = path.join(bundledGitConfigDirectory(), "gitconfig-0123456789abcdef");
    const custom = customGitEnvironment({ GIT_CONFIG_SYSTEM: generated }, process.execPath);
    expect(custom.GIT_CONFIG_SYSTEM).toBeUndefined();
    // An operator's own system config is theirs to keep.
    const own = path.join(os.tmpdir(), "operator-gitconfig");
    expect(customGitEnvironment({ GIT_CONFIG_SYSTEM: own }, process.execPath).GIT_CONFIG_SYSTEM)
      .toBe(own);
  });

  it("pairs an explicit bundled executable and isolates its helpers from a restored shell PATH", () => {
    const host = gitRuntimeEnvironment({ PWRAGENT_GIT_PATH: bundledGitExecutable() });
    expect(host.GIT_EXEC_PATH).toContain(bundledGitDirectory());
    const installed = path.join(os.tmpdir(), "other", "git");
    const captured = { PATH: [path.dirname(installed), host.PATH].join(path.delimiter) };
    const shell = gitShellEnvironment(captured, host);
    expect(Object.keys(shell)).toEqual(["PATH"]);
    expect(shell.PATH?.split(path.delimiter)[0]).toBe(path.dirname(installed));
    const custom = customGitEnvironment(shell, installed);
    expect(custom.PATH?.split(path.delimiter)[0]).toBe(path.dirname(installed));
    expect(custom.PATH).not.toContain(bundledGitConfigDirectory());
    expect(custom.PATH).not.toContain(bundledGitDirectory());
    expect(gitShellEnvironment(shell, custom).PATH).toBe(custom.PATH);
    expect(gitShellEnvironment({ GIT_EXEC_PATH: host.GIT_EXEC_PATH })).toEqual({});
  });

  it.skipIf(process.platform === "win32")("keeps native system config discovery when the explicit Git path names the bundle", () => {
    const selected = { PWRAGENT_GIT_PATH: bundledGitExecutable() };
    const operator = path.join(os.tmpdir(), "operator.gitconfig");
    const native = gitRuntimeEnvironment(selected);
    const configured = gitRuntimeEnvironment({ ...selected, GIT_CONFIG_SYSTEM: operator });
    expect(native.GIT_CONFIG_SYSTEM).toBeUndefined();
    expect(configured.GIT_CONFIG_SYSTEM).toBe(operator);
    for (const env of [native, configured]) {
      expect(env.GIT_EXEC_PATH).toBe(path.join(bundledGitDirectory(), "libexec", "git-core"));
      expect(env.GIT_TEMPLATE_DIR).toBe(path.join(bundledGitDirectory(), "share", "git-core", "templates"));
    }
  });

  it.skipIf(process.platform === "win32")("replaces a captured Git release in place, including its launcher", () => {
    const release = (version: string) => bundledGitEnvironment({ PATH: "/usr/bin:/bin" }, {
      root: path.join(managedGitRoot(), "versions", version, "payload"),
    });
    const previous = gitShellEnvironment(release("old"));
    const current = release("current");
    const captured = { PATH: `/user/bin:${previous.PATH}:/user/last` };
    const restored = gitShellEnvironment(captured, current);
    expect(restored.PATH).toBe(`/user/bin:${gitShellEnvironment(current).PATH}:/user/last`);
    expect(gitShellEnvironment(restored, current)).toEqual(restored);
    expect(gitShellEnvironment({ PATH: "/user/bin" }, current)).toEqual({ PATH: "/user/bin" });
  });

  it.skipIf(process.platform === "win32")("lets a command override Git defaults even with an operator config", async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "git-command-env-"));
    try {
      const config = path.join(cwd, "operator's config");
      const templates = path.join(cwd, "templates");
      await writeFile(config, "[fixture]\n  marker = operator\n");
      await mkdir(templates);
      await writeFile(path.join(templates, "marker"), "custom");
      const shell = gitShellEnvironment(bundledGitEnvironment({
        HOME: cwd, PATH: "/usr/bin:/bin", GIT_CONFIG_SYSTEM: config,
      }));
      const git = (env: NodeJS.ProcessEnv, ...args: string[]) =>
        execFileSync("git", args, { cwd, env: { ...shell, ...env }, encoding: "utf8" }).trim();
      expect(git({}, "config", "--system", "--includes", "--get", "fixture.marker")).toBe("operator");
      expect(git({ GIT_CONFIG_SYSTEM: "/dev/null" }, "config", "--system", "--list")).toBe("");
      expect(git({ GIT_EXEC_PATH: templates }, "--exec-path")).toBe(templates);
      git({ GIT_TEMPLATE_DIR: templates }, "init", "-q");
      expect(await readFile(path.join(cwd, ".git", "marker"), "utf8")).toBe("custom");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "bounds bundled worktree adds to four workers while letting Git config override it",
  async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-checkout-workers-")));
    try {
      vi.stubEnv("PWRAGENT_HOME", path.join(root, "pwragent"));
      const repo = path.join(root, "repo");
      const hooks = path.join(root, "hooks");
      await mkdir(repo);
      await mkdir(hooks);
      const systemConfig = path.join(root, "system");
      await writeFile(systemConfig, "");
      const env = {
        PATH: process.env.PATH,
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_CONFIG_GLOBAL: path.join(root, "global"),
      };
      const git = (args: string[]) => runGitCommand(repo, args, { env });
      await git(["init", "-q"]);
      await git(["config", "core.hooksPath", hooks]);
      await writeFile(path.join(hooks, "post-checkout"), [
        "#!/bin/sh",
        'git config --get checkout.workers > workers || test "$?" = 1',
        "",
      ].join("\n"), { mode: 0o755 });
      await writeFile(path.join(repo, "tracked"), "checkout contents\n");
      await git(["add", "tracked"]);
      await git(["-c", "user.name=PwrAgent Tests", "-c", "user.email=tests@example.invalid", "commit", "-qm", "seed"]);

      // Git's hook runs inside the new worktree and observes the settings the
      // checkout inherited. A normal command in the same repo sees no default.
      const getWorkers = ["config", "--get", "checkout.workers"];
      await expect(git(getWorkers)).rejects.toMatchObject({ code: 1 });
      const create = async (name: string, run = git) => {
        const worktreePath = path.join(root, name);
        await addManagedWorktree({
          repoRoot: repo, worktreePath, addArgs: ["--detach", worktreePath, "HEAD"], git: run,
        });
        expect(await readFile(path.join(worktreePath, "tracked"), "utf8")).toBe("checkout contents\n");
        return (await readFile(path.join(worktreePath, "workers"), "utf8")).trim();
      };

      expect(await create("with-default")).toBe("4");
      expect(await create("custom-git", (args) => runGitCommand(repo, args, {
        env: { ...env, PWRAGENT_GIT_PATH: bundledGitExecutable() },
      }))).toBe("");
      await git(["config", "checkout.workers", "8"]);
      expect(await create("with-repository-config")).toBe("8");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
