import {
  existsSync,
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
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isInsideDirectory } from "../bundled-git";
import { stageAntigravitySandboxGitConfig } from "../acp/antigravity-sandbox-git-config";
import { resolveAntigravitySandboxGitDirectories } from "../acp/antigravity-sandbox-git-dirs";

describe.skipIf(process.platform === "win32")("Antigravity sandbox global Git config staging", () => {
  it("skips staging when ~/.gitconfig is a plain regular file with no includes", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-cfg-plain-"));
    const home = path.join(root, "home");
    const xdg = path.join(root, "xdg");
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Plain User\n\temail = plain@example.com\n");
    try {
      const staged = await stageAntigravitySandboxGitConfig({ HOME: home, XDG_CONFIG_HOME: xdg });
      expect(staged).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["/dev/null", ""])("skips staging when GIT_CONFIG_GLOBAL is %j", async (disabled) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-cfg-disabled-"));
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(path.join(home, ".gitconfig"), "[include]\n\tpath = ~/.gitconfig-extra\n");
    try {
      const staged = await stageAntigravitySandboxGitConfig({
        HOME: home,
        GIT_CONFIG_GLOBAL: disabled,
      });
      expect(staged).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stages symlinked ~/.gitconfig targets so Seatbelt does not block dotfiles outside $HOME", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-cfg-symlink-"));
    const home = path.join(root, "home");
    const dotfiles = path.join(root, "dotfiles");
    mkdirSync(home, { recursive: true });
    mkdirSync(dotfiles, { recursive: true });
    const target = path.join(dotfiles, "gitconfig");
    writeFileSync(target, "[user]\n\tname = Linked User\n");
    symlinkSync(target, path.join(home, ".gitconfig"));
    try {
      const staged = await stageAntigravitySandboxGitConfig({ HOME: home, XDG_CONFIG_HOME: path.join(root, "xdg") });
      expect(staged).toBeDefined();
      try {
        expect(readFileSync(staged!.configPath, "utf8")).toContain("Linked User");
        expect(isInsideDirectory(staged!.directory, staged!.configPath)).toBe(true);
      } finally {
        if (staged) rmSync(staged.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("handles include cycles without looping and ignores path-like alias continuations", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-cfg-cycle-"));
    const home = path.join(root, "home");
    mkdirSync(home, { recursive: true });
    writeFileSync(
      path.join(home, ".gitconfig"),
      [
        "[alias]",
        "\ttricky = !echo hello \\",
        "\tpath = ~/.never-an-include",
        "[include]",
        "\tpath = ~/.gitconfig-a",
        "",
      ].join("\n"),
    );
    writeFileSync(path.join(home, ".gitconfig-a"), "[include]\n\tpath = ~/.gitconfig-b\n[user]\n\tname = Cycle\n");
    writeFileSync(path.join(home, ".gitconfig-b"), "[include]\n\tpath = ~/.gitconfig-a\n");
    try {
      const staged = await stageAntigravitySandboxGitConfig({ HOME: home, XDG_CONFIG_HOME: path.join(root, "xdg") });
      expect(staged).toBeDefined();
      try {
        const text = readFileSync(staged!.configPath, "utf8");
        expect(text).toContain("path = ~/.never-an-include");
        expect(text).not.toContain("~/.gitconfig-a");
      } finally {
        if (staged) rmSync(staged.directory, { recursive: true, force: true });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Rule: every include path and external asset path rewritten into a staged
  // config graph must point inside staged.directory, never back into $HOME.
  it("keeps every staged include path self-contained inside its temp directory", async () => {
    const nameArbitrary = fc.stringMatching(/^[a-z0-9_-]{1,12}$/u);
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(nameArbitrary, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        async (names, includeMissing, useInlineHeader) => {
          const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-cfg-prop-"));
          const home = path.join(root, "home");
          mkdirSync(home, { recursive: true });
          const lines: string[] = ["[user]", "\tname = Prop"];
          for (const name of names) {
            const includeFile = path.join(home, `.gitconfig-${name}`);
            writeFileSync(includeFile, `[section-${name}]\n\tkey = ${name}\n`);
            if (useInlineHeader) {
              lines.push(`[includeIf "hasconfig:remote.*.url:https://example.com/${name}/**"] path = ~/.gitconfig-${name}`);
            } else {
              lines.push(`[includeIf "hasconfig:remote.*.url:https://example.com/${name}/**"]`);
              lines.push(`\tpath = ~/.gitconfig-${name}`);
            }
          }
          if (includeMissing) {
            lines.push("[include]");
            lines.push("\tpath = ~/.gitconfig-does-not-exist");
          }
          writeFileSync(path.join(home, ".gitconfig"), `${lines.join("\n")}\n`);

          let stagedDir: string | undefined;
          try {
            const staged = await stageAntigravitySandboxGitConfig({
              HOME: home,
              XDG_CONFIG_HOME: path.join(root, "xdg"),
            });
            expect(staged).toBeDefined();
            stagedDir = staged!.directory;
            const content = readFileSync(staged!.configPath, "utf8");
            expect(content).not.toContain(home);
            expect(content).not.toContain("~/.gitconfig-");
            const pathMatches = [...content.matchAll(/path\s*=\s*"([^"]+)"/gu)].map((m) => m[1]!);
            expect(pathMatches.length).toBe(names.length + (includeMissing ? 1 : 0));
            for (const target of pathMatches) {
              expect(isInsideDirectory(staged!.directory, target)).toBe(true);
            }
          } finally {
            if (stagedDir) rmSync(stagedDir, { recursive: true, force: true });
            rmSync(root, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  // Rule: an explicit GIT_CONFIG_GLOBAL inside tempRoot that references any
  // $HOME include must still be staged with every include rewritten inside
  // staged.directory (never returning undefined).
  it("always stages an explicit temp-directory GIT_CONFIG_GLOBAL that includes $HOME files", async () => {
    const nameArbitrary = fc.stringMatching(/^[a-z0-9_-]{1,10}$/u);
    await fc.assert(
      fc.asyncProperty(nameArbitrary, async (name) => {
        const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-temp-prop-")));
        const tempRoot = path.join(root, "tmp");
        const home = path.join(root, "home");
        mkdirSync(tempRoot, { recursive: true });
        mkdirSync(home, { recursive: true });
        writeFileSync(path.join(home, `.gitconfig-${name}`), `[section]\n\tkey = ${name}\n`);
        const explicitConfig = path.join(tempRoot, "global.gitconfig");
        writeFileSync(explicitConfig, `[include]\n\tpath = ~/.gitconfig-${name}\n`);
        let stagedDir: string | undefined;
        try {
          const staged = await stageAntigravitySandboxGitConfig(
            { HOME: home, GIT_CONFIG_GLOBAL: explicitConfig },
            { tempRoot },
          );
          expect(staged).toBeDefined();
          stagedDir = staged!.directory;
          const content = readFileSync(staged!.configPath, "utf8");
          expect(content).not.toContain("~/.gitconfig-");
          expect(content).not.toContain(home);
        } finally {
          if (stagedDir) rmSync(stagedDir, { recursive: true, force: true });
          rmSync(root, { recursive: true, force: true });
        }
      }),
      { numRuns: 10 },
    );
  });
});

describe("Antigravity sandbox external Git directory resolution", () => {
  // Security rule: an adversarial .git file pointing at a non-Git directory
  // (such as ~/.ssh) must never be added to Antigravity's sandbox roots.
  it("refuses a .git gitdir pointer to a directory that is not a valid Git directory", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-gitdirs-sec-")));
    const fakeSecretDir = path.join(root, "fake-ssh");
    const untrustedRepo = path.join(root, "untrusted");
    mkdirSync(fakeSecretDir, { recursive: true });
    mkdirSync(untrustedRepo, { recursive: true });
    writeFileSync(path.join(fakeSecretDir, "id_ed25519"), "not-a-git-repo\n");
    writeFileSync(path.join(untrustedRepo, ".git"), `gitdir: ${fakeSecretDir}\n`);
    try {
      expect(await resolveAntigravitySandboxGitDirectories([untrustedRepo])).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves a submodule's external .git/modules admin directory", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-gitdirs-sub-")));
    const moduleAdmin = path.join(root, "super", ".git", "modules", "sub");
    const submoduleWorktree = path.join(root, "super", "sub");
    mkdirSync(path.join(moduleAdmin, "objects"), { recursive: true });
    writeFileSync(path.join(moduleAdmin, "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(submoduleWorktree, { recursive: true });
    writeFileSync(path.join(submoduleWorktree, ".git"), "gitdir: ../.git/modules/sub\n");
    try {
      expect(await resolveAntigravitySandboxGitDirectories([submoduleWorktree])).toEqual([moduleAdmin]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Rule: whatever mix of valid linked worktrees, plain folders, missing paths,
  // and bogus .git pointers is supplied, every returned directory is outside
  // all input workspace roots, unique, and has valid Git metadata on disk.
  it("returns only unique, valid external Git directories outside all input roots", async () => {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-gitdirs-prop-")));
    try {
      const validCommonDirs = [0, 1].map((index) => {
        const common = path.join(root, `repo-${index}`, ".git");
        const admin = path.join(common, "worktrees", `wt-${index}`);
        const wt = path.join(root, `wt-${index}`);
        mkdirSync(path.join(common, "objects"), { recursive: true });
        writeFileSync(path.join(common, "HEAD"), "ref: refs/heads/main\n");
        mkdirSync(admin, { recursive: true });
        writeFileSync(path.join(admin, "HEAD"), "ref: refs/heads/feat\n");
        writeFileSync(path.join(admin, "commondir"), "../..\n");
        mkdirSync(wt, { recursive: true });
        writeFileSync(path.join(wt, ".git"), `gitdir: ${admin}\n`);
        return { common, wt, main: path.join(root, `repo-${index}`) };
      });
      const bogusTarget = path.join(root, "not-git");
      const bogusWt = path.join(root, "bogus-wt");
      mkdirSync(bogusTarget, { recursive: true });
      mkdirSync(bogusWt, { recursive: true });
      writeFileSync(path.join(bogusWt, ".git"), `gitdir: ${bogusTarget}\n`);

      const candidates = [
        validCommonDirs[0]!.wt,
        validCommonDirs[1]!.wt,
        validCommonDirs[0]!.main,
        bogusWt,
        path.join(root, "does-not-exist"),
      ];

      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(...candidates), { minLength: 1, maxLength: 6 }),
          async (roots) => {
            const result = await resolveAntigravitySandboxGitDirectories(roots);
            expect(new Set(result).size).toBe(result.length);
            for (const dir of result) {
              expect(existsSync(path.join(dir, "HEAD"))).toBe(true);
              expect(existsSync(path.join(dir, "objects"))).toBe(true);
              for (const inputRoot of roots) {
                expect(isInsideDirectory(inputRoot, dir)).toBe(false);
              }
            }
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
