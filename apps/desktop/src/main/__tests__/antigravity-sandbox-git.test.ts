import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isInsideDirectory } from "../bundled-git";
import { stageAntigravitySandboxGitConfig } from "../acp/antigravity-sandbox-git-config";
import { resolveAntigravitySandboxGitDirectories } from "../acp/antigravity-sandbox-git-dirs";

function runTempGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
    encoding: "utf8",
  });
}

describe("Antigravity sandbox Git real-Git oracles", () => {
  // Oracle: real git evaluates the original $HOME + $XDG_CONFIG_HOME config
  // tree; running git with ONLY GIT_CONFIG_GLOBAL=<staged> and an empty fake
  // HOME must resolve the exact same keys across hasconfig, relative gitdir:./,
  // nested includes, missing includes, XDG precedence, and core.excludesfile.
  it.skipIf(process.platform === "win32")(
    "matches real git config output without reading the original $HOME or $XDG_CONFIG_HOME",
    async () => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-cfg-oracle-")));
      const home = path.join(root, "home");
      const emptyHome = path.join(root, "empty-home");
      const xdg = path.join(root, "xdg");
      const repoA = path.join(root, "repos", "repo-a");
      const repoB = path.join(home, "work", "repo-b");
      mkdirSync(path.join(xdg, "git"), { recursive: true });
      mkdirSync(emptyHome, { recursive: true });
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });

      writeFileSync(path.join(xdg, "git", "config"), "[user]\n\tname = XDG Name\n[core]\n\tquotePath = false\n");
      writeFileSync(path.join(home, ".my-excludes"), "*.tmp-ignored\n");
      writeFileSync(path.join(home, ".gitconfig-orga"), "[user]\n\temail = orga@example.com\n");
      writeFileSync(path.join(home, ".gitconfig-orgb"), "[include] path = .gitconfig-orgb-nested\n[user]\n\temail = orgb@example.com\n");
      writeFileSync(path.join(home, ".gitconfig-orgb-nested"), "[custom]\n\tnested = yes\n");
      writeFileSync(path.join(home, ".gitconfig-work"), "[user]\n\tsigningkey = WORKKEY123\n");
      writeFileSync(
        path.join(home, ".gitconfig"),
        [
          "[user]",
          "\tname = Home Name",
          "[core]",
          "\texcludesFile = ~/.my-excludes",
          "[include]",
          "\tpath = ~/.gitconfig-missing",
          '[includeIf "hasconfig:remote.*.url:git@github.com:org-a/**"]',
          "\tpath = ~/.gitconfig-orga",
          '[includeIf "hasconfig:remote.*.url:git@github.com:org-b/**"]',
          "\tpath = ~/.gitconfig-orgb",
          '[includeIf "gitdir:./work/"]',
          "\tpath = ~/.gitconfig-work",
          "",
        ].join("\n"),
      );

      const initEnv = { HOME: emptyHome, XDG_CONFIG_HOME: path.join(root, "empty-xdg") };
      runTempGit(repoA, ["init", "-b", "main"], initEnv);
      runTempGit(repoA, ["remote", "add", "origin", "git@github.com:org-a/demo.git"], initEnv);
      runTempGit(repoB, ["init", "-b", "main"], initEnv);
      runTempGit(repoB, ["remote", "add", "origin", "git@github.com:org-b/demo.git"], initEnv);

      try {
        const staged = await stageAntigravitySandboxGitConfig({ HOME: home, XDG_CONFIG_HOME: xdg });
        expect(staged).toBeDefined();
        try {
          const oracleEnv = { HOME: home, XDG_CONFIG_HOME: xdg };
          const stagedEnv = {
            HOME: emptyHome,
            XDG_CONFIG_HOME: path.join(root, "empty-xdg"),
            GIT_CONFIG_GLOBAL: staged!.configPath,
          };

          for (const [repo, keys] of [
            [repoA, ["user.name", "user.email", "core.quotePath"]],
            [repoB, ["user.name", "user.email", "user.signingkey", "custom.nested", "core.quotePath"]],
          ] as const) {
            for (const key of keys) {
              const expected = runTempGit(repo, ["config", "--get", key], oracleEnv).trim();
              const actual = runTempGit(repo, ["config", "--get", key], stagedEnv).trim();
              expect(actual).toBe(expected);
            }
            const excludesPath = runTempGit(repo, ["config", "--get", "core.excludesFile"], stagedEnv).trim();
            expect(isInsideDirectory(staged!.directory, excludesPath)).toBe(true);
            expect(readFileSync(excludesPath, "utf8")).toBe("*.tmp-ignored\n");
            expect(runTempGit(repo, ["status", "--short"], stagedEnv)).toBe("");
          }
        } finally {
          if (staged) rmSync(staged.directory, { recursive: true, force: true });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // Regression: an explicit GIT_CONFIG_GLOBAL already located inside tempRoot
  // still requires staging when it includes external $HOME configs, while a
  // self-contained temp config with no external references is left unstaged.
  it("stages an explicit temp-directory GIT_CONFIG_GLOBAL when it includes $HOME files", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-temp-global-")));
    const tempRoot = path.join(root, "tmp");
    const home = path.join(root, "home");
    const emptyHome = path.join(root, "empty-home");
    const repo = path.join(root, "repo");
    mkdirSync(tempRoot, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(repo, { recursive: true });

    writeFileSync(path.join(home, ".gitconfig-extra"), "[user]\n\temail = extra@example.com\n");
    const tempConfigWithInclude = path.join(tempRoot, "explicit-with-include.gitconfig");
    writeFileSync(
      tempConfigWithInclude,
      ["[user]", "\tname = Temp User", "[include]", "\tpath = ~/.gitconfig-extra", ""].join("\n"),
    );
    const plainTempConfig = path.join(tempRoot, "explicit-plain.gitconfig");
    writeFileSync(plainTempConfig, "[user]\n\tname = Plain Temp\n");

    runTempGit(repo, ["init", "-b", "main"], { HOME: emptyHome, XDG_CONFIG_HOME: path.join(root, "empty-xdg") });

    try {
      expect(
        await stageAntigravitySandboxGitConfig(
          { HOME: home, GIT_CONFIG_GLOBAL: plainTempConfig },
          { tempRoot },
        ),
      ).toBeUndefined();

      const staged = await stageAntigravitySandboxGitConfig(
        { HOME: home, GIT_CONFIG_GLOBAL: tempConfigWithInclude },
        { tempRoot },
      );
      expect(staged).toBeDefined();
      try {
        const email = runTempGit(repo, ["config", "--get", "user.email"], {
          HOME: emptyHome,
          XDG_CONFIG_HOME: path.join(root, "empty-xdg"),
          GIT_CONFIG_GLOBAL: staged!.configPath,
        }).trim();
        expect(email).toBe("extra@example.com");
      } finally {
        if (staged) rmSync(staged.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Oracle: a real `git worktree add` linked worktree exposes its shared .git
  // common directory outside the worktree folder, which Antigravity's sandbox
  // must mount for any Git command to run inside the worktree.
  it("resolves a real linked worktree's shared .git common directory and skips plain repos", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-gitdirs-")));
    const mainRepo = path.join(root, "main-repo");
    const worktree = path.join(root, "worktrees", "wt-1");
    const worktreeSubdir = path.join(worktree, "crates", "core");
    const plainSubdir = path.join(mainRepo, "packages", "app");
    const nonGit = path.join(root, "plain-folder");
    mkdirSync(mainRepo, { recursive: true });
    mkdirSync(plainSubdir, { recursive: true });
    mkdirSync(nonGit, { recursive: true });

    const gitEnv = {
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, "xdg"),
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
    runTempGit(mainRepo, ["init", "-b", "main"], gitEnv);
    writeFileSync(path.join(mainRepo, "README.md"), "hello\n");
    runTempGit(mainRepo, ["add", "README.md"], gitEnv);
    runTempGit(mainRepo, ["commit", "-m", "init"], gitEnv);
    runTempGit(mainRepo, ["worktree", "add", "-b", "feat", worktree], gitEnv);
    mkdirSync(worktreeSubdir, { recursive: true });

    const expectedCommon = realpathSync(path.join(mainRepo, ".git"));

    try {
      expect(await resolveAntigravitySandboxGitDirectories([mainRepo])).toEqual([]);
      expect(await resolveAntigravitySandboxGitDirectories([nonGit])).toEqual([]);
      expect(await resolveAntigravitySandboxGitDirectories([worktree])).toEqual([expectedCommon]);
      expect(await resolveAntigravitySandboxGitDirectories([worktreeSubdir])).toEqual([expectedCommon]);
      expect(await resolveAntigravitySandboxGitDirectories([plainSubdir])).toEqual([expectedCommon]);
      expect(await resolveAntigravitySandboxGitDirectories([worktree, mainRepo])).toEqual([]);
      expect(await resolveAntigravitySandboxGitDirectories([worktree, worktreeSubdir])).toEqual([expectedCommon]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Oracle: when ~/.gitconfig is a symlink to ~/dotfiles/gitconfig, real Git
  // resolves relative `[include] path = ./…` against the symlink directory (~)
  // but resolves `[includeIf "gitdir:./…"]` against the realpath directory
  // (~/dotfiles). Staged configs must match both behaviors.
  it.skipIf(process.platform === "win32")(
    "matches real Git for symlinked ~/.gitconfig relative includes and relative gitdir:./ conditions",
    async () => {
      const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-symlink-oracle-")));
      const home = path.join(root, "home");
      const dotfiles = path.join(root, "dotfiles");
      const emptyHome = path.join(root, "empty-home");
      const repoInHome = path.join(home, "work", "app");
      const repoInDotfiles = path.join(dotfiles, "work", "app");
      mkdirSync(repoInHome, { recursive: true });
      mkdirSync(repoInDotfiles, { recursive: true });
      mkdirSync(emptyHome, { recursive: true });

      writeFileSync(path.join(home, "rel.gitconfig"), "[custom]\n\tsource = from-home\n");
      writeFileSync(path.join(dotfiles, "rel.gitconfig"), "[custom]\n\tsource = from-dotfiles\n");
      writeFileSync(path.join(home, "work.gitconfig"), "[work]\n\tmatched = yes\n");
      writeFileSync(
        path.join(dotfiles, "gitconfig"),
        [
          "[include]",
          "\tpath = ./rel.gitconfig",
          '[includeIf "gitdir:./work/"]',
          "\tpath = ./work.gitconfig",
          "",
        ].join("\n"),
      );
      symlinkSync(path.join(dotfiles, "gitconfig"), path.join(home, ".gitconfig"));

      const initEnv = { HOME: emptyHome, XDG_CONFIG_HOME: path.join(root, "empty-xdg") };
      runTempGit(repoInHome, ["init", "-b", "main"], initEnv);
      runTempGit(repoInDotfiles, ["init", "-b", "main"], initEnv);

      const getKey = (cwd: string, key: string, env: NodeJS.ProcessEnv): string => {
        try {
          return runTempGit(cwd, ["config", "--get", key], env).trim();
        } catch {
          return "<unset>";
        }
      };

      try {
        const oracleEnv = { HOME: home, XDG_CONFIG_HOME: path.join(root, "empty-xdg") };
        const staged = await stageAntigravitySandboxGitConfig(oracleEnv);
        expect(staged).toBeDefined();
        try {
          const stagedEnv = {
            HOME: emptyHome,
            XDG_CONFIG_HOME: path.join(root, "empty-xdg"),
            GIT_CONFIG_GLOBAL: staged!.configPath,
          };
          for (const repo of [repoInHome, repoInDotfiles]) {
            for (const key of ["custom.source", "work.matched"]) {
              expect(getKey(repo, key, stagedEnv)).toBe(getKey(repo, key, oracleEnv));
            }
          }
        } finally {
          if (staged) rmSync(staged.directory, { recursive: true, force: true });
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
