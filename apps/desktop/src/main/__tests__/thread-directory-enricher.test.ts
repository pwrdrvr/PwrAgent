import type { ExecFileOptions } from "node:child_process";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The enricher resolves project/worktree/repo paths then forward-slashes the
// returned directory identifiers (toDirectoryId = path.resolve + slash flip).
// `expectedDir` mirrors that so the expected ids match on both POSIX and
// Windows (no-op on POSIX; on Windows `/Users/x` becomes `C:/Users/x`).
const expectedDir = (p: string): string => path.resolve(p).replace(/\\/g, "/");

describe("createThreadDirectoryEnricher", () => {
  const log = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doMock("../log", () => ({ getMainLogger: () => log }));
    // Exercise directory probing at the shared executor boundary. Executable
    // discovery is covered separately and must not consume these Git responses.
    vi.doMock("../app-server/git-executable", async () => {
      const { execFile } = await import("node:child_process");
      return {
        runGitCommand: (cwd: string, args: string[], options: ExecFileOptions) =>
          new Promise((resolve, reject) => {
            execFile("git", ["-C", cwd, ...args], options, (error, result) => {
              if (error) reject(error);
              else resolve(result);
            });
          }),
      };
    });
    // This suite isolates Git discovery and fallback behavior. The companion
    // enrichment-cache suite validates real filesystem invalidation.
    vi.doMock("../git-info/private/directory-observation", async (importOriginal) => ({
      ...await importOriginal<typeof import("../git-info/private/directory-observation")>(),
      createGitDirectoryObserver: () => async () => ({
        relationship: "fixture",
        head: "fixture-head",
        repository: true,
      }),
    }));
  });

  it("resolves the home repo, preserves the worktree path, and caches repeated lookups", async () => {
    const projectPath = "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/feature-one/apps";
    const dotGitPath = "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/feature-one/.git";
    // The enricher resolves currentPath (and joins ".git" onto the resolved
    // path) before calling access, so compare against the resolved forms to
    // match on Windows as well as POSIX.
    const accessMock = vi.fn(async (targetPath: string) => {
      if (
        targetPath === path.resolve(projectPath) ||
        targetPath === path.resolve(dotGitPath)
      ) {
        return undefined;
      }
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const readFileMock = vi.fn(async () =>
      "gitdir: /Users/fixture-user/pwrdrvr/PwrAgent/.git/worktrees/feature-one\n"
    );
    const execFileMock = vi.fn(
      (
        _file: string,
        args: string[],
        _options: unknown,
        callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
      ) => {
        if (args.includes("--show-toplevel")) {
          callback(null, {
            stdout: "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/feature-one\n",
            stderr: "",
          });
          return;
        }
        if (args.includes("worktree")) {
          callback(null, {
            stdout: [
              "worktree /Users/fixture-user/pwrdrvr/PwrAgent",
              "worktree /Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/feature-one",
            ].join("\n"),
            stderr: "",
          });
          return;
        }
        if (args.includes("--abbrev-ref")) {
          callback(null, {
            stdout: "feature-one\n",
            stderr: "",
          });
          return;
        }

        callback(new Error(`Unexpected git invocation: ${args.join(" ")}`));
      },
    );

    vi.doMock("node:fs/promises", () => ({
      access: accessMock,
      readFile: readFileMock,
    }));
    vi.doMock("node:child_process", () => ({
      execFile: execFileMock,
    }));

    const { createThreadDirectoryEnricher } = await import(
      "../app-server/thread-directory-enricher"
    );
    const enricher = createThreadDirectoryEnricher();

    const first = await enricher(projectPath);
    const second = await enricher(projectPath);

    expect(first).toEqual({
      linkedDirectories: [
        {
          id: expectedDir("/Users/fixture-user/pwrdrvr/PwrAgent"),
          path: expectedDir("/Users/fixture-user/pwrdrvr/PwrAgent"),
          worktreePath: expectedDir(
            "/Users/fixture-user/pwrdrvr/PwrAgent/.worktrees/feature-one",
          ),
          label: "PwrAgent",
          kind: "worktree",
        },
      ],
      observedGitBranch: "feature-one",
    });
    expect(second).toEqual(first);
    expect(accessMock).toHaveBeenCalledTimes(3);
    expect(readFileMock).toHaveBeenCalledTimes(1);
    // 3 directory-resolution calls (show-toplevel, worktree list,
    // abbrev-ref). Working-state probing moved off the enricher onto the
    // GitWorkingStateService. The cached second lookup adds none.
    expect(execFileMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["--show-toplevel", "gitfile does not point to a valid repository"],
    ["--porcelain", "worktree list failed"],
  ])("recovers the home repo quietly from a worktree .git file when %s fails", async (failedArg, message) => {
    const projectPath = "/Users/fixture-user/.codex/profiles/work/worktrees/mp75tdnu/PwrAgnt/apps/desktop";
    const worktreePath = "/Users/fixture-user/.codex/profiles/work/worktrees/mp75tdnu/PwrAgnt";
    const dotGitPath = `${worktreePath}/.git`;
    vi.doMock("node:fs/promises", () => ({
      access: vi.fn(async (targetPath: string) => {
        // Compare resolved forms so the mock matches the resolved paths the
        // enricher passes to access on Windows as well as POSIX.
        if (
          targetPath === path.resolve(projectPath) ||
          targetPath === path.resolve(dotGitPath)
        ) {
          return undefined;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
      readFile: vi.fn(async () =>
        "gitdir: /Users/fixture-user/pwrdrvr/PwrAgnt/.git/worktrees/PwrAgnt\n"
      ),
    }));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(
        (
          _file: string,
          args: string[],
          _options: unknown,
          callback: (error: Error | null, result?: { stdout: string; stderr: string }) => void,
        ) => {
          if (args.includes(failedArg)) {
            callback(new Error(message));
            return;
          }
          callback(null, {
            stdout: "/Users/fixture-user/.codex/profiles/work/worktrees/mp75tdnu/PwrAgnt\n",
            stderr: "",
          });
        },
      ),
    }));

    const { createThreadDirectoryEnricher } = await import(
      "../app-server/thread-directory-enricher"
    );
    const enricher = createThreadDirectoryEnricher();

    await expect(enricher(projectPath, "thread-list")).resolves.toEqual({
      linkedDirectories: [
        {
          id: expectedDir("/Users/fixture-user/pwrdrvr/PwrAgnt"),
          path: expectedDir("/Users/fixture-user/pwrdrvr/PwrAgnt"),
          worktreePath: expectedDir(worktreePath),
          label: "PwrAgnt",
          kind: "worktree",
        },
      ],
    });
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(
      "recovered worktree directory relationship from .git metadata",
      expect.objectContaining({ caller: "thread-list", error: message }),
    );
  });

  it.each([
    {
      failure: "cannot execute git",
      error: Object.assign(new Error("spawn git EACCES"), { code: "EACCES" }),
    },
    {
      failure: "git crashes",
      error: Object.assign(new Error("git terminated by SIGSEGV"), { signal: "SIGSEGV" }),
    },
    {
      failure: "git times out",
      error: Object.assign(new Error("git timed out"), { code: "ETIMEDOUT", killed: true }),
    },
  ])("preserves a managed worktree identity when $failure", async ({ error }) => {
    const projectPath = "/Users/example/.codex/worktrees/tree-zeta/catalog-service";
    const execFileMock = vi.fn(
      (
        _file: string,
        _args: string[],
        _options: unknown,
        callback: (error: Error | null) => void,
      ) => callback(error),
    );
    vi.doMock("node:fs/promises", () => ({
      access: vi.fn(async (targetPath: string) => {
        if (targetPath === path.resolve(projectPath)) {
          return undefined;
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
      readFile: vi.fn(),
    }));
    vi.doMock("node:child_process", () => ({
      execFile: execFileMock,
    }));

    const { createThreadDirectoryEnricher } = await import(
      "../app-server/thread-directory-enricher"
    );
    const enricher = createThreadDirectoryEnricher();

    await expect(enricher(projectPath)).resolves.toEqual({
      linkedDirectories: [
        {
          id: expectedDir(projectPath),
          path: expectedDir(projectPath),
          worktreePath: expectedDir(projectPath),
          label: "catalog-service",
          kind: "worktree",
        },
      ],
    });
    expect(execFileMock).toHaveBeenCalledWith(
      "git",
      expect.arrayContaining(["-C", path.resolve(projectPath)]),
      expect.objectContaining({ timeout: 2_000 }),
      expect.any(Function),
    );
    expect(log.warn).toHaveBeenCalledWith("managed worktree repository relationship unavailable", expect.anything());
  });

  it("keeps a normal directory usable when git is unavailable", async () => {
    const projectPath = "/Users/vitaliy/projects/not-a-repository";
    vi.doMock("node:fs/promises", () => ({
      access: vi.fn(async (targetPath: string) => {
        if (targetPath === path.resolve(projectPath)) {
          return undefined;
        }
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      }),
      readFile: vi.fn(),
    }));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(
        (
          _file: string,
          _args: string[],
          _options: unknown,
          callback: (error: Error | null) => void,
        ) => callback(Object.assign(new Error("spawn git EACCES"), { code: "EACCES" })),
      ),
    }));

    const { createThreadDirectoryEnricher } = await import(
      "../app-server/thread-directory-enricher"
    );

    await expect(createThreadDirectoryEnricher()(projectPath)).resolves.toEqual({
      linkedDirectories: [
        {
          id: expectedDir(projectPath),
          path: expectedDir(projectPath),
          label: "not-a-repository",
          kind: "local",
        },
      ],
    });
  });

  it("returns no linked directories when the anchored path no longer exists", async () => {
    vi.doMock("node:fs/promises", () => ({
      access: vi.fn(async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }),
      readFile: vi.fn(),
    }));
    vi.doMock("node:child_process", () => ({
      execFile: vi.fn(),
    }));

    const { createThreadDirectoryEnricher } = await import(
      "../app-server/thread-directory-enricher"
    );
    const enricher = createThreadDirectoryEnricher();

    await expect(
      enricher("/Users/fixture-user/.codex/worktrees/missing/PwrAgent"),
    ).resolves.toEqual({
      linkedDirectories: [],
    });
  });

  it("retries a missing directory after the negative cache expires", async () => {
    const projectPath = "/Users/fixture-user/.pwragent/profiles/default/projects";
    let directoryExists = false;
    vi.doMock("node:fs/promises", () => ({
      // The scratch projects root is created lazily by the first thread that
      // needs it, so the first probe legitimately misses.
      access: vi.fn(async () => {
        if (!directoryExists) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      }),
      readFile: vi.fn(async () => {
        throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
      }),
    }));
    vi.doMock("node:child_process", () => ({
      // Not a git repository, so the probe fails and the enricher falls back
      // to describing the directory itself.
      execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, done: (
        error: Error | null,
        result?: { stdout: string; stderr: string },
      ) => void) => {
        done(new Error("not a git repository"));
      }),
    }));

    const { createThreadDirectoryEnricher } = await import(
      "../app-server/thread-directory-enricher"
    );
    let now = 0;
    const enricher = createThreadDirectoryEnricher({ now: () => now });

    await expect(enricher(projectPath)).resolves.toEqual({
      linkedDirectories: [],
    });

    directoryExists = true;
    now = 5_000;

    // Failed discovery is retried after the short negative-cache window.
    await expect(enricher(projectPath)).resolves.toEqual({
      linkedDirectories: [
        {
          id: expectedDir(projectPath),
          path: expectedDir(projectPath),
          label: "projects",
          kind: "local",
        },
      ],
    });
  });
});
