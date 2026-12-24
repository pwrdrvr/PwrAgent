import { TerminalHistoryStore } from "../terminal/terminal-history-store";
import { TerminalOutputReader } from "../terminal/terminal-output-reader";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import type { IPty } from "node-pty";
import type { IntegratedTerminalSessionSummary } from "../../shared/integrated-terminal";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IntegratedTerminalService,
  prependIntegratedTerminalRuntimePaths,
  prepareIntegratedTerminalShellEnvironment,
  resetBundledClaudeLookupForTests,
  resolveTerminalShell,
  spawnTerminalPty,
  writeZshIntegrationDirectory,
} from "../terminal/integrated-terminal-service";
import { PTY_RESIZE_INTERVAL_MS } from "../terminal/pty-resize";

const settingsServiceMock = vi.hoisted(() => ({
  resolveIntegratedTerminalWindowsShell: vi.fn(() => "auto"),
  resolveIntegratedTerminalCommands: vi.fn(() => [] as string[]),
  resolveTerminalSpawnEnvAsync: vi.fn(
    async (): Promise<NodeJS.ProcessEnv> => ({ SHELL: "/bin/sh" }),
  ),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => settingsServiceMock,
}));

const claudeLookupMock = vi.hoisted(() => ({
  resolveClaudeExecutable: vi.fn(
    async (_options?: {
      env?: NodeJS.ProcessEnv;
      includeInstallDirectories?: boolean;
    }): Promise<string | undefined> => undefined,
  ),
  resolveBundledClaudeExecutable: vi.fn(
    async (): Promise<string | undefined> => undefined,
  ),
}));

vi.mock("../claude/claude-executable", () => ({
  resolveClaudeExecutable: claudeLookupMock.resolveClaudeExecutable,
}));

vi.mock("../claude/claude-bundled-executable", () => ({
  resolveBundledClaudeExecutable: claudeLookupMock.resolveBundledClaudeExecutable,
}));

const temporaryRoots: string[] = [];

/** Fixture roots for the tests that need real files on disk. */
function createTemporaryRoot(prefix: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}

afterAll(() => {
  for (const root of temporaryRoots) {
    rmSync(root, { force: true, recursive: true });
  }
  temporaryRoots.length = 0;
});

beforeEach(() => {
  settingsServiceMock.resolveIntegratedTerminalWindowsShell.mockReturnValue("auto");
  settingsServiceMock.resolveIntegratedTerminalCommands.mockReturnValue([]);
  settingsServiceMock.resolveTerminalSpawnEnvAsync.mockResolvedValue({
    SHELL: "/bin/sh",
  });
  claudeLookupMock.resolveClaudeExecutable.mockResolvedValue(undefined);
  claudeLookupMock.resolveBundledClaudeExecutable.mockResolvedValue(undefined);
  resetBundledClaudeLookupForTests();
});

describe("integrated terminal runtime PATH", () => {
  it("puts selected Codex and Grok runtime directories first without duplicates", () => {
    expect(
      prependIntegratedTerminalRuntimePaths(
        {
          PATH: "/opt/homebrew/bin:/managed/codex/bin:/usr/bin",
        },
        [
          "/managed/codex/bin/codex",
          "/managed/grok/bin/grok",
          "/managed/codex/bin/codex",
          "codex",
        ],
        "darwin",
      ),
    ).toMatchObject({
      PATH: "/managed/codex/bin:/managed/grok/bin:/opt/homebrew/bin:/usr/bin",
      PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX:
        "/managed/codex/bin:/managed/grok/bin",
    });
  });

  it("wires the zsh startup integration without changing other shells", async () => {
    const zshEnv = await prepareIntegratedTerminalShellEnvironment({
      env: {
        HOME: "/Users/alice",
        PATH: "/managed/codex/bin:/usr/bin",
        PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX:
          "/managed/codex/bin",
      },
      platform: "darwin",
      resolveZshIntegrationDirectory: async () => "/pwragent/zsh-integration",
      shell: "/bin/zsh",
    });
    expect(zshEnv).toMatchObject({
      ZDOTDIR: "/pwragent/zsh-integration",
      PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR: "/Users/alice",
      PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET: "1",
      PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR:
        "/pwragent/zsh-integration",
    });

    const bashEnv = await prepareIntegratedTerminalShellEnvironment({
      env: {
        PATH: "/managed/codex/bin:/usr/bin",
        PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX:
          "/managed/codex/bin",
      },
      platform: "darwin",
      resolveZshIntegrationDirectory: async () => "/unused",
      shell: "/bin/bash",
    });
    expect(bashEnv).not.toHaveProperty("ZDOTDIR");
  });

  it.skipIf(process.platform !== "darwin")(
    "reasserts the selected runtime after zsh login files rewrite PATH",
    async () => {
      const root = createTemporaryRoot("pwragent-zsh-path-");
      const integrationDir = path.join(root, "integration");
      const originalZdotdir = path.join(root, "original");
      const managedBin = path.join(root, "managed");
      const otherBin = path.join(root, "other");
      mkdirSync(originalZdotdir, { recursive: true });
      mkdirSync(managedBin, { recursive: true });
      mkdirSync(otherBin, { recursive: true });
      const managedCodex = path.join(managedBin, "codex");
      const otherCodex = path.join(otherBin, "codex");
      writeFileSync(managedCodex, "#!/bin/sh\nexit 0\n");
      writeFileSync(otherCodex, "#!/bin/sh\nexit 0\n");
      chmodSync(managedCodex, 0o700);
      chmodSync(otherCodex, 0o700);
      writeFileSync(
        path.join(originalZdotdir, ".zprofile"),
        [
          "typeset PWRAGENT_TEST_TOP_LEVEL=preserved",
          `export PATH="${otherBin}:$PATH"`,
          "",
        ].join("\n"),
      );
      await writeZshIntegrationDirectory(integrationDir);

      expect(existsSync("/bin/zsh")).toBe(true);
      const resolved = execFileSync(
        "/bin/zsh",
        [
          "-lic",
          "print -r -- \"$(command -v codex)|${PWRAGENT_TEST_TOP_LEVEL:-missing}\"",
        ],
        {
          encoding: "utf8",
          env: {
            HOME: root,
            PATH: "/usr/bin:/bin",
            PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR: originalZdotdir,
            PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR: integrationDir,
            PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: managedBin,
            ZDOTDIR: integrationDir,
          },
        },
      ).trim();

      expect(resolved).toBe(`${managedCodex}|preserved`);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "preserves a ZDOTDIR selected by the user zsh startup files",
    async () => {
      const root = createTemporaryRoot("pwragent-zsh-zdotdir-");
      const integrationDir = path.join(root, "integration");
      const originalZdotdir = path.join(root, "original");
      const selectedZdotdir = path.join(root, "selected");
      mkdirSync(originalZdotdir, { recursive: true });
      mkdirSync(selectedZdotdir, { recursive: true });
      writeFileSync(
        path.join(originalZdotdir, ".zshenv"),
        `ZDOTDIR="${selectedZdotdir}"\n`,
      );
      writeFileSync(
        path.join(selectedZdotdir, ".zprofile"),
        "typeset PWRAGENT_SELECTED_ZDOTDIR_PROFILE=loaded\n",
      );
      await writeZshIntegrationDirectory(integrationDir);

      const resolved = execFileSync(
        "/bin/zsh",
        [
          "-lic",
          "print -r -- \"$ZDOTDIR|${PWRAGENT_SELECTED_ZDOTDIR_PROFILE:-missing}\"",
        ],
        {
          encoding: "utf8",
          env: {
            HOME: root,
            PATH: "/usr/bin:/bin",
            PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR: integrationDir,
            PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR: originalZdotdir,
            PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET: "1",
            PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: "/managed/bin",
            ZDOTDIR: integrationDir,
          },
        },
      ).trim();

      expect(resolved).toBe(`${selectedZdotdir}|loaded`);
    },
  );

  it.skipIf(process.platform !== "darwin")(
    "restores ZDOTDIR for a zsh that reads only .zshenv",
    async () => {
      const root = createTemporaryRoot("pwragent-zsh-child-");
      const integrationDir = path.join(root, "integration");
      const originalZdotdir = path.join(root, "original");
      mkdirSync(originalZdotdir, { recursive: true });
      await writeZshIntegrationDirectory(integrationDir);

      // A non-interactive, non-login zsh reads .zshenv and nothing else. Left
      // unrestored it hands PwrAgent's ZDOTDIR to every one of its children.
      const resolved = execFileSync(
        "/bin/zsh",
        ["-c", 'print -r -- "${ZDOTDIR-unset}|${PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX-unset}"'],
        {
          encoding: "utf8",
          env: {
            HOME: root,
            PATH: "/usr/bin:/bin",
            PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR: integrationDir,
            PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR: originalZdotdir,
            PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET: "1",
            PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: "/managed/bin",
            ZDOTDIR: integrationDir,
          },
        },
      ).trim();

      expect(resolved).toBe("unset|unset");
    },
  );

  it("drops runtime path state inherited from a parent PwrAgent terminal", () => {
    // PwrAgent launched from a PwrAgent terminal inherits these through
    // process.env, and the wrapper reapplies whatever prefix it finds.
    const env = prependIntegratedTerminalRuntimePaths(
      {
        PATH: "/usr/bin",
        // Windows preserves the casing a variable was set with, and this is a
        // plain object, so the delete has to be case-insensitive.
        Pwragent_Integrated_Terminal_Runtime_Path_Prefix: "/stale/mixed",
        PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: "/stale/bin",
        PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR: "/stale/integration",
        PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR: "/stale/home",
        PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET: "1",
      },
      [],
      "darwin",
    );

    expect(env).not.toHaveProperty(
      "PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX",
    );
    expect(env).not.toHaveProperty(
      "Pwragent_Integrated_Terminal_Runtime_Path_Prefix",
    );
    expect(env).not.toHaveProperty(
      "PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR",
    );
    expect(env).not.toHaveProperty(
      "PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR",
    );
    expect(env).not.toHaveProperty(
      "PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET",
    );
    expect(env.PATH).toBe("/usr/bin");
  });

  it("pins the runtime directory on a Windows terminal", () => {
    const env = prependIntegratedTerminalRuntimePaths(
      { Path: "C:\\Windows" },
      ["C:\\managed\\codex\\codex.exe"],
      "win32",
    );

    expect(env.Path).toBe("C:\\managed\\codex;C:\\Windows");
    // Read by the PowerShell command the Windows shell resolution appends.
    expect(env.PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX).toBe(
      "C:\\managed\\codex",
    );
  });

  it("leaves no ZDOTDIR state behind when the integration directory fails", async () => {
    const env = await prepareIntegratedTerminalShellEnvironment({
      env: {
        HOME: "/Users/alice",
        PATH: "/managed/codex/bin:/usr/bin",
        PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: "/managed/codex/bin",
      },
      platform: "darwin",
      resolveZshIntegrationDirectory: async () => {
        throw new Error("ENOSPC");
      },
      shell: "/bin/zsh",
    });

    expect(env).not.toHaveProperty("ZDOTDIR");
    expect(env).not.toHaveProperty(
      "PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR",
    );
    expect(env).not.toHaveProperty(
      "PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET",
    );
  });
});

describe("resolveTerminalShell", () => {
  it("uses the login shell on POSIX", () => {
    expect(
      resolveTerminalShell({
        env: { SHELL: "/bin/bash" },
        platform: "darwin",
      }),
    ).toEqual({ file: "/bin/bash", args: ["-l"] });
  });

  it("falls back to a portable shell on Linux when SHELL is unset", () => {
    const shell = resolveTerminalShell({
      env: {},
      platform: "linux",
    });

    expect(shell.args).toEqual(["-l"]);
    expect(shell.file).not.toBe("/bin/zsh");
    expect(["/bin/bash", "/bin/sh"]).toContain(shell.file);
  });

  it("prefers PowerShell Core for the automatic Windows profile", () => {
    const binDir = mkdtempSync(
      path.join(os.tmpdir(), "pwragent-terminal-shell-"),
    );
    writeFileSync(path.join(binDir, "pwsh.exe"), "");
    writeFileSync(path.join(binDir, "powershell.exe"), "");

    expect(
      resolveTerminalShell({
        env: { PATH: binDir, ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        windowsShell: "auto",
      }),
    ).toEqual({ file: "pwsh.exe", args: ["-NoLogo"] });
  });

  it("falls back through Windows PowerShell to cmd for the automatic Windows profile", () => {
    const binDir = mkdtempSync(
      path.join(os.tmpdir(), "pwragent-terminal-shell-"),
    );
    writeFileSync(path.join(binDir, "powershell.exe"), "");

    expect(
      resolveTerminalShell({
        env: { PATH: binDir, ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        windowsShell: "auto",
      }),
    ).toEqual({ file: "powershell.exe", args: ["-NoLogo"] });

    expect(
      resolveTerminalShell({
        env: { PATH: "", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        windowsShell: "auto",
      }),
    ).toEqual({ file: "C:\\Windows\\System32\\cmd.exe", args: [] });
  });

  it("reasserts the runtime path after the PowerShell profile", () => {
    const env = {
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX:
        "C:\\managed\\codex;C:\\managed\\grok",
    };

    for (const windowsShell of ["pwsh", "powershell"] as const) {
      const shell = resolveTerminalShell({
        env,
        platform: "win32",
        windowsShell,
      });
      // PwrAgent passes -NoLogo and never -NoProfile, so $PROFILE runs and can
      // prepend to $env:Path the way .zprofile does. -Command runs after it.
      expect(shell.args.slice(0, 3)).toEqual(["-NoLogo", "-NoExit", "-Command"]);
      expect(shell.args).toHaveLength(4);
      expect(shell.args[3]).toContain(
        "PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX",
      );
      expect(shell.args[3]).toContain("$env:Path = $p + ';' + $c");
      expect(shell.args[3]).toContain("Remove-Item Env:");
      // node-pty wraps an argument containing spaces in double quotes and
      // backslash-escapes any inside it. Carrying none keeps the command the
      // shell receives byte-identical to the one generated here.
      expect(shell.args[3]).not.toContain('"');
    }
  });

  it("does not let a pinned directory decide which PowerShell to launch", () => {
    // `commandExistsOnPath` stats the filesystem, so the bundled pwsh has to
    // really be there: a fixture path that does not exist would make this pass
    // whether or not discovery skips the pinned directory.
    const bundle = createTemporaryRoot("pwragent-pinned-shell-");
    writeFileSync(path.join(bundle, "pwsh.exe"), "");

    const shell = resolveTerminalShell({
      env: {
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        Path: `${bundle};C:\\Windows\\System32`,
        PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: bundle,
      },
      platform: "win32",
      windowsShell: "auto",
    });

    // A `pwsh.exe` shipped inside a Codex or Grok release must not become the
    // shell PwrAgent launches; discovery falls through to ComSpec instead.
    expect(shell.file).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("does not add a reassertion to cmd, which cannot cheaply test PATH", () => {
    expect(
      resolveTerminalShell({
        env: {
          ComSpec: "C:\\Windows\\System32\\cmd.exe",
          PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: "C:\\managed\\codex",
        },
        platform: "win32",
        windowsShell: "cmd",
      }),
    ).toEqual({ file: "C:\\Windows\\System32\\cmd.exe", args: [] });
  });

  it("honors explicit Windows shell preferences", () => {
    expect(
      resolveTerminalShell({
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        windowsShell: "pwsh",
      }),
    ).toEqual({ file: "pwsh.exe", args: ["-NoLogo"] });

    expect(
      resolveTerminalShell({
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        windowsShell: "powershell",
      }),
    ).toEqual({ file: "powershell.exe", args: ["-NoLogo"] });

    expect(
      resolveTerminalShell({
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
        platform: "win32",
        windowsShell: "cmd",
      }),
    ).toEqual({ file: "C:\\Windows\\System32\\cmd.exe", args: [] });
  });

  it.each(["deleted", "present", "unspecified"] as const)(
    "announces a home-directory fallback only for an unavailable workspace (%s)",
    async (workspace) => {
      const directory = createTemporaryRoot("terminal-workspace-");
      if (workspace === "deleted") rmSync(directory, { recursive: true });
      const cwd = workspace === "unspecified" ? undefined : directory;
      const spawn = vi.fn(() => fakePty());
      const service = new IntegratedTerminalService({ loadNodePty: async () => ({ spawn }) });
      const session = await service.createOrAttach(
        { threadKey: "codex:workspace", cwd, cols: 100, rows: 24 },
        fakeWebContents(),
      );

      const expectedCwd = workspace === "present" ? directory : os.homedir();
      expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ cwd: expectedCwd }));
      expect(session).toMatchObject({ cwd: expectedCwd, status: "running" });
      expect(session.snapshot?.data.includes("Workspace unavailable. Shell opened in your home directory.")).toBe(workspace === "deleted");
    },
  );

  it.each([
    ["codex:thread-a", { PWRAGENT_BACKEND: "codex", PWRAGENT_THREAD_ID: "thread-a" }],
    ["acp:gemini:session-1", { PWRAGENT_BACKEND: "acp:gemini", PWRAGENT_THREAD_ID: "session-1" }],
  ])("names the thread %s in its shell's environment, so a server started there is found", async (threadKey, env) => {
    const spawn = vi.fn((..._args: Parameters<typeof import("node-pty").spawn>) => fakePty());
    const service = new IntegratedTerminalService({ loadNodePty: async () => ({ spawn }) });
    await service.createOrAttach({ threadKey, cwd: os.tmpdir(), cols: 80, rows: 24 }, fakeWebContents());
    expect(spawn.mock.calls[0]![2].env).toMatchObject(env);
  });

  it("reports native node-pty load failures without creating a session", async () => {
    const service = new IntegratedTerminalService({
      loadNodePty: async () => {
        throw new Error("native module unavailable");
      },
    });

    await expect(
      service.createOrAttach(
        {
          threadKey: "codex:thread-a",
          cwd: os.tmpdir(),
          cols: 80,
          rows: 24,
        },
        fakeWebContents(),
      ),
    ).rejects.toThrow("Terminal failed to start: native module unavailable");
  });

  it("reports pty spawn failures without keeping a dead session", async () => {
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: () => {
          throw new Error("spawn ENOENT");
        },
      }),
    });

    await expect(
      service.createOrAttach(
        {
          threadKey: "codex:thread-a",
          cwd: os.tmpdir(),
          cols: 80,
          rows: 24,
        },
        fakeWebContents(),
      ),
    ).rejects.toThrow("Terminal failed to start: spawn ENOENT");

    await expect(
      service.createOrAttach(
        {
          threadKey: "codex:thread-a",
          cwd: os.tmpdir(),
          cols: 80,
          rows: 24,
        },
        fakeWebContents(),
      ),
    ).rejects.toThrow("Terminal failed to start: spawn ENOENT");
  });

  it("deduplicates normalized PTY sizes across viewers without suppressing a viewer's return size", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn }),
    });
    const request = { threadKey: "codex:resize", cwd: os.tmpdir(), cols: 80, rows: 24 };
    const first = await service.createOrAttach(request, fakeWebContents());
    const second = await service.createOrAttach(request, fakeWebContents());
    expect(second.sessionId).toBe(first.sessionId);
    vi.useFakeTimers();
    try {
      const resize = (sessionId: string, cols: number, rows: number) => {
        service.resize({ sessionId, cols, rows });
        // Clear the pacing window after each one, so this test measures
        // deduplication rather than coalescing.
        vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS);
      };
      resize(first.sessionId, 80, 24);
      resize(first.sessionId, 80, 24);
      resize(second.sessionId, 100, 30);
      resize(second.sessionId, 100, 30);
      resize(first.sessionId, 80, 24);
      resize(first.sessionId, 0, 0);
      resize(second.sessionId, 1, 1);
      // No leading [80, 24]: the session is seeded with the spawn size, so the
      // viewers' opening fits are already deduplicated.
      expect(vi.mocked(pty.resize).mock.calls).toEqual([[100, 30], [80, 24], [2, 2]]);
    } finally {
      vi.useRealTimers();
    }
    vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 0 });
    await service.dispose();
  });

  it("collapses a viewer's resize burst into one PTY resize per interval", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn }),
    });
    const session = await service.createOrAttach(
      { threadKey: "codex:resize-burst", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents(),
    );
    vi.useFakeTimers();
    try {
      // What a window drag delivers. The renderer already coalesces to one
      // frame, but a cell is ~8px wide, so nearly every frame carries a
      // genuinely different size and survives deduplication.
      for (let cols = 100; cols < 140; cols += 1) {
        service.resize({ sessionId: session.sessionId, cols, rows: 30 });
      }
      // Leading edge only: the other 39 were superseded, not queued.
      expect(vi.mocked(pty.resize).mock.calls).toEqual([[100, 30]]);
      vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS);
      // And the shell ends up at the size the drag finished on.
      expect(vi.mocked(pty.resize).mock.calls).toEqual([[100, 30], [139, 30]]);
    } finally {
      vi.useRealTimers();
    }
    vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 0 });
    await service.dispose();
  });

  it("drops a queued resize when the terminal exits", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn }),
    });
    const session = await service.createOrAttach(
      { threadKey: "codex:resize-exit", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents(),
    );
    vi.useFakeTimers();
    try {
      service.resize({ sessionId: session.sessionId, cols: 100, rows: 30 });
      service.resize({ sessionId: session.sessionId, cols: 120, rows: 40 });
      // node-pty rejects a resize on an exited PTY, and nothing is left to
      // catch a throw from the timer.
      vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 0 });
      vi.advanceTimersByTime(PTY_RESIZE_INTERVAL_MS * 4);
      expect(vi.mocked(pty.resize).mock.calls).toEqual([[100, 30]]);
    } finally {
      vi.useRealTimers();
    }
    await service.dispose();
  });

  it("does not resize a PTY to the size it was spawned at", async () => {
    const pty = fakePty();
    const spawn = vi.fn(
      (_file: string, _args: string[], _options: { cols: number; rows: number }) => pty,
    );
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: spawn as unknown as typeof import("node-pty").spawn }),
    });
    // Out of range on both axes, so the seed only matches back when it runs
    // through the same clamps `resize` uses.
    const session = await service.createOrAttach(
      { threadKey: "codex:resize-seed", cwd: os.tmpdir(), cols: 4000, rows: 1 },
      fakeWebContents(),
    );
    // The seed is only worth anything if it is what the PTY actually got.
    expect(spawn.mock.calls[0]![2]).toMatchObject({ cols: 500, rows: 2 });
    // The renderer's first `fitAddon.fit()` after attach proposes the grid the
    // shell is already running at — in either form.
    service.resize({ sessionId: session.sessionId, cols: 4000, rows: 1 });
    service.resize({ sessionId: session.sessionId, cols: 500, rows: 2 });
    expect(pty.resize).not.toHaveBeenCalled();
    service.resize({ sessionId: session.sessionId, cols: 100, rows: 30 });
    expect(vi.mocked(pty.resize).mock.calls).toEqual([[100, 30]]);
    vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 0 });
    await service.dispose();
  });

  it("does not remember a rejected PTY resize as applied", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn }),
    });
    const session = await service.createOrAttach({ threadKey: "codex:resize", cwd: os.tmpdir(), cols: 80, rows: 24 }, fakeWebContents());
    const request = { sessionId: session.sessionId, cols: 100, rows: 30 };
    vi.mocked(pty.resize).mockImplementationOnce(() => { throw new Error("Resize failed"); });
    expect(() => service.resize(request)).toThrow("Resize failed");
    service.resize(request);
    service.resize(request);
    expect(pty.resize).toHaveBeenCalledTimes(2);
    vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 0 });
    await service.dispose();
  });

  it("does not add duplicate destroyed listeners when reattaching the same webContents", async () => {
    const pty = fakePty();
    const spawn = vi.fn(() => pty);
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: spawn as unknown as typeof import("node-pty").spawn,
      }),
    });
    const webContents = fakeWebContents();

    const first = await service.createOrAttach(
      {
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      webContents,
    );
    const second = await service.createOrAttach(
      {
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      webContents,
    );

    expect(second.sessionId).toBe(first.sessionId);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(webContents.once).toHaveBeenCalledTimes(1);
  });

  it("does not pass PwrAgent's renderer URL to an integrated terminal", async () => {
    const pty = fakePty();
    let spawnOptions: { env?: NodeJS.ProcessEnv } | undefined;
    const spawn = vi.fn((...args: unknown[]) => {
      spawnOptions = args[2] as { env?: NodeJS.ProcessEnv } | undefined;
      return pty;
    });
    settingsServiceMock.resolveTerminalSpawnEnvAsync.mockResolvedValue({
      ELECTRON_RENDERER_URL: "http://localhost:5175",
      KEEP_TERMINAL_ENV: "yes",
      PATH: "/opt/homebrew/bin:/usr/bin",
      SHELL: "/bin/sh",
    });
    settingsServiceMock.resolveIntegratedTerminalCommands.mockReturnValue([
      "/managed/codex/bin/codex",
      "/managed/grok/bin/grok",
    ]);
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: spawn as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    await service.createOrAttach(
      {
        threadKey: "codex:thread-renderer-env",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(spawnOptions?.env).not.toHaveProperty("ELECTRON_RENDERER_URL");
    expect(spawnOptions?.env).toMatchObject({
      KEEP_TERMINAL_ENV: "yes",
      PATH:
        "/managed/codex/bin:/managed/grok/bin:/opt/homebrew/bin:/usr/bin",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
    });
  });

  it("puts the bundled Claude CLI on PATH when the terminal has no claude", async () => {
    const pty = fakePty();
    let spawnOptions: { env?: NodeJS.ProcessEnv } | undefined;
    const spawn = vi.fn((...args: unknown[]) => {
      spawnOptions = args[2] as { env?: NodeJS.ProcessEnv } | undefined;
      return pty;
    });
    settingsServiceMock.resolveTerminalSpawnEnvAsync.mockResolvedValue({
      PATH: "/usr/bin",
      SHELL: "/bin/sh",
    });
    settingsServiceMock.resolveIntegratedTerminalCommands.mockReturnValue([
      "/managed/codex/bin/codex",
    ]);
    claudeLookupMock.resolveBundledClaudeExecutable.mockResolvedValue(
      "/Applications/PwrAgent.app/sdk-darwin-arm64/claude",
    );
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: spawn as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    await service.createOrAttach(
      {
        threadKey: "claude:thread-bundled-cli",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    // The search covers only the terminal's own PATH, before any prefix: an
    // install directory missing from PATH is not a claude the shell can run.
    expect(claudeLookupMock.resolveClaudeExecutable).toHaveBeenCalledWith(
      expect.objectContaining({
        env: expect.objectContaining({ PATH: "/usr/bin" }),
        includeInstallDirectories: false,
      }),
    );
    expect(spawnOptions?.env?.PATH).toBe(
      "/managed/codex/bin:/Applications/PwrAgent.app/sdk-darwin-arm64:/usr/bin",
    );
  });

  it("leaves an installed Claude CLI in charge of the terminal's claude", async () => {
    const pty = fakePty();
    let spawnOptions: { env?: NodeJS.ProcessEnv } | undefined;
    const spawn = vi.fn((...args: unknown[]) => {
      spawnOptions = args[2] as { env?: NodeJS.ProcessEnv } | undefined;
      return pty;
    });
    settingsServiceMock.resolveTerminalSpawnEnvAsync.mockResolvedValue({
      PATH: "/Users/alice/.local/bin:/usr/bin",
      SHELL: "/bin/sh",
    });
    claudeLookupMock.resolveClaudeExecutable.mockResolvedValue(
      "/Users/alice/.local/share/claude/versions/2.1.300",
    );
    claudeLookupMock.resolveBundledClaudeExecutable.mockResolvedValue(
      "/Applications/PwrAgent.app/sdk-darwin-arm64/claude",
    );
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: spawn as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    await service.createOrAttach(
      {
        threadKey: "claude:thread-installed-cli",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(spawnOptions?.env?.PATH).toBe("/Users/alice/.local/bin:/usr/bin");
    expect(claudeLookupMock.resolveBundledClaudeExecutable).not.toHaveBeenCalled();
  });

  it("wires the zsh startup integration through the real spawn path", async () => {
    const pty = fakePty();
    let spawnOptions: { env?: NodeJS.ProcessEnv } | undefined;
    const spawn = vi.fn((...args: unknown[]) => {
      spawnOptions = args[2] as { env?: NodeJS.ProcessEnv } | undefined;
      return pty;
    });
    // Every other test of this feature calls the helpers directly, so the one
    // function that actually spawns the PTY had no coverage of the ZDOTDIR
    // half — a `/bin/sh` login shell leaves at the `basename !== "zsh"` guard.
    settingsServiceMock.resolveTerminalSpawnEnvAsync.mockResolvedValue({
      HOME: "/Users/alice",
      PATH: "/usr/bin",
      SHELL: "/bin/zsh",
    });
    settingsServiceMock.resolveIntegratedTerminalCommands.mockReturnValue([
      "/managed/codex/bin/codex",
    ]);
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: spawn as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    await service.createOrAttach(
      {
        threadKey: "codex:thread-zsh-env",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(spawnOptions?.env).toMatchObject({
      PATH: "/managed/codex/bin:/usr/bin",
      PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX: "/managed/codex/bin",
      PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR: "/Users/alice",
      PWRAGENT_INTEGRATED_TERMINAL_ORIGINAL_ZDOTDIR_UNSET: "1",
    });
    expect(spawnOptions?.env?.ZDOTDIR).toBe(
      spawnOptions?.env?.PWRAGENT_INTEGRATED_TERMINAL_INTEGRATION_ZDOTDIR,
    );
    expect(spawnOptions?.env?.ZDOTDIR).toContain("shell-integration");
  });

  it("carries the PowerShell reassertion through the real spawn path", async () => {
    const pty = fakePty();
    let spawnArgs: string[] | undefined;
    const spawn = vi.fn((...args: unknown[]) => {
      spawnArgs = args[1] as string[];
      return pty;
    });
    // `resolveTerminalShell` only sees the prefix because the PATH prepend runs
    // first in `spawnTerminalPty`. Nothing enforces that order, and every other
    // test hands the resolver a hand-built env, so a swap of those two
    // statements would drop the Windows reassertion with the suite still green.
    settingsServiceMock.resolveIntegratedTerminalWindowsShell.mockReturnValue(
      "pwsh",
    );
    settingsServiceMock.resolveTerminalSpawnEnvAsync.mockResolvedValue({
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      Path: "C:\\Windows\\System32",
    });
    settingsServiceMock.resolveIntegratedTerminalCommands.mockReturnValue([
      "C:\\managed\\codex\\codex.exe",
    ]);
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: spawn as unknown as typeof import("node-pty").spawn,
      }),
      platform: "win32",
    });

    await service.createOrAttach(
      {
        threadKey: "codex:thread-windows-pin",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(spawnArgs?.slice(0, 3)).toEqual(["-NoLogo", "-NoExit", "-Command"]);
    expect(spawnArgs?.[3]).toContain(
      "PWRAGENT_INTEGRATED_TERMINAL_RUNTIME_PATH_PREFIX",
    );
  });

  it("reports terminal sessions with a foreground command for quit confirmation", async () => {
    const pty = fakePty({ process: "sleep" });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    const response = await service.createOrAttach(
      {
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 1,
      sessionIds: [response.sessionId],
      threads: [
        { sessionId: response.sessionId, threadKey: "codex:thread-a" },
      ],
    });
  });

  it("does not report a terminal sitting idle at its shell prompt", async () => {
    const pty = fakePty({ process: "-sh" });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    await service.createOrAttach(
      {
        threadKey: "codex:thread-idle",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 0,
      sessionIds: [],
      threads: [],
    });
  });

  it("reports a Linux foreground pipeline when node-pty falls back to the shell name", async () => {
    const pty = fakePty({ pid: 321, process: "sh" });
    const serviceOptions = {
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "linux" as const,
      readLinuxProcessStat: () => "321 (sh) S 1 321 321 34816 654",
    };
    const service = new IntegratedTerminalService(serviceOptions);

    const response = await service.createOrAttach(
      {
        threadKey: "codex:thread-linux-pipeline",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 1,
      sessionIds: [response.sessionId],
      threads: [
        { sessionId: response.sessionId, threadKey: "codex:thread-linux-pipeline" },
      ],
    });
  });

  it("does not report a Linux terminal whose shell owns the foreground process group", async () => {
    const pty = fakePty({ pid: 321, process: "sh" });
    const serviceOptions = {
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "linux" as const,
      readLinuxProcessStat: () => "321 (sh) S 1 321 321 34816 321",
    };
    const service = new IntegratedTerminalService(serviceOptions);

    await service.createOrAttach(
      {
        threadKey: "codex:thread-linux-idle",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 0,
      sessionIds: [],
      threads: [],
    });
  });

  it("conservatively reports a Linux terminal when process-group lookup fails", async () => {
    const pty = fakePty({ pid: 321, process: "sh" });
    const serviceOptions = {
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "linux" as const,
      readLinuxProcessStat: () => {
        throw new Error("proc unavailable");
      },
    };
    const service = new IntegratedTerminalService(serviceOptions);

    const response = await service.createOrAttach(
      {
        threadKey: "codex:thread-linux-lookup-failed",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 1,
      sessionIds: [response.sessionId],
      threads: [
        { sessionId: response.sessionId, threadKey: "codex:thread-linux-lookup-failed" },
      ],
    });
  });

  it("conservatively reports terminals when foreground detection is unsupported", async () => {
    const pty = fakePty({ process: "powershell.exe" });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "win32",
    });

    const response = await service.createOrAttach(
      {
        threadKey: "codex:thread-windows",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 1,
      sessionIds: [response.sessionId],
      threads: [
        { sessionId: response.sessionId, threadKey: "codex:thread-windows" },
      ],
    });
  });

  it("conservatively reports terminals when foreground detection fails", async () => {
    const pty = fakePty();
    Object.defineProperty(pty, "process", {
      get: () => {
        throw new Error("foreground lookup failed");
      },
    });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      platform: "darwin",
    });

    const response = await service.createOrAttach(
      {
        threadKey: "codex:thread-lookup-failed",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    expect(service.getQuitSnapshot()).toEqual({
      count: 1,
      sessionIds: [response.sessionId],
      threads: [
        { sessionId: response.sessionId, threadKey: "codex:thread-lookup-failed" },
      ],
    });
  });

  // The renderer has no terminal state of its own — it rebuilds from this list
  // on every mount. If the list stops being published, terminals go invisible
  // while their PTYs keep running.
  it("publishes the session list whenever it changes", async () => {
    const pty = fakePty();
    const onSessionsChanged = vi.fn();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
      now: () => 1_000,
      onSessionsChanged,
    });

    expect(service.listSessions()).toEqual([]);

    const response = await service.createOrAttach(
      { threadKey: "codex:thread-a", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents(),
    );

    // Windows ignores SHELL entirely and resolves PowerShell/cmd, so derive the
    // expectation rather than hardcoding the POSIX shell.
    const expectedShell = resolveTerminalShell({
      env: { SHELL: "/bin/sh" },
      platform: process.platform,
      windowsShell: "auto",
    }).file;

    expect(service.listSessions()).toEqual([
      {
        sessionId: response.sessionId,
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        shell: expectedShell,
        pid: pty.pid,
        panelHidden: false,
        createdAt: 1_000,
        status: "running",
      },
    ]);
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);

    // Collapsing the panel is a preference, not a teardown: the PTY lives on
    // and the flag is what lets the UI flag it as "running but hidden".
    service.setPanelHidden({ sessionId: response.sessionId, hidden: true });

    expect(onSessionsChanged).toHaveBeenCalledTimes(2);
    expect(service.listSessions()[0]?.panelHidden).toBe(true);
    expect(pty.kill).not.toHaveBeenCalled();

    // Re-attaching must NOT un-hide. The renderer mounts a pane — and so
    // attaches — for every live session, collapsed ones included, so an attach
    // is not evidence the user wants to see it. Un-hiding here re-opened every
    // collapsed terminal on any remount.
    await service.createOrAttach(
      { threadKey: "codex:thread-a", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents(),
    );

    expect(service.listSessions()[0]?.panelHidden).toBe(true);
    expect(onSessionsChanged).toHaveBeenCalledTimes(2);

    // Showing a panel is an explicit act.
    expect(service.revealSession(response.sessionId)).toEqual({
      threadKey: "codex:thread-a",
    });
    expect(service.listSessions()[0]?.panelHidden).toBe(false);
  });

  // The point of the identity refactor. A thread key groups terminals; it no
  // longer names one, and every operation below has to land on exactly the
  // shell it addressed.
  describe("several terminals on one thread", () => {
    /** Two live terminals on `codex:thread-a`, oldest first. */
    async function openTwoOnOneThread(
      options: { ptyProcess?: string } = {},
    ) {
      // `sleep` rather than the shell: a shell sitting at its own prompt is
      // filtered out of the quit snapshot, and one of the tests below needs
      // both terminals to be work in progress.
      const ptys = [
        fakePty({ process: options.ptyProcess ?? "sh" }),
        fakePty({ process: options.ptyProcess ?? "sh" }),
      ];
      let spawned = 0;
      const service = new IntegratedTerminalService({
        loadNodePty: async () => ({
          spawn: vi.fn(() => ptys[spawned++]!) as unknown as typeof import("node-pty").spawn,
        }),
        platform: "darwin",
      });
      const first = await service.createOrAttach(
        { threadKey: "codex:thread-a", cwd: os.tmpdir(), cols: 80, rows: 24 },
        fakeWebContents(),
      );
      // A request naming an id main does not know spawns UNDER that id, which
      // is how a caller gets a second shell on a thread that already has one.
      const second = await service.createOrAttach(
        {
          sessionId: "terminal-2",
          threadKey: "codex:thread-a",
          cwd: os.tmpdir(),
          cols: 80,
          rows: 24,
        },
        fakeWebContents(),
      );
      expect(second.sessionId).toBe("terminal-2");
      expect(service.listSessions()).toHaveLength(2);
      return { first, ptys, second, service };
    }

    it("spawns a second shell for a thread that already has one", async () => {
      const { first, second, service } = await openTwoOnOneThread();

      expect(first.sessionId).not.toBe(second.sessionId);
      expect(
        service.listSessions().map((session) => session.threadKey),
      ).toEqual(["codex:thread-a", "codex:thread-a"]);
    });

    // A request with no id still means "this thread's terminal", which is what
    // keeps the Star Map window and the thread view on one shell.
    it("attaches an id-less request to the thread's oldest terminal", async () => {
      const { first, service } = await openTwoOnOneThread();

      const reattached = await service.createOrAttach(
        { threadKey: "codex:thread-a", cwd: os.tmpdir(), cols: 80, rows: 24 },
        fakeWebContents(),
      );

      expect(reattached.sessionId).toBe(first.sessionId);
      expect(service.listSessions()).toHaveLength(2);
    });

    it("collapses one terminal's panel and leaves its sibling showing", async () => {
      const { first, second, service } = await openTwoOnOneThread();

      service.setPanelHidden({ sessionId: second.sessionId, hidden: true });

      const hiddenBySession = new Map(
        service
          .listSessions()
          .map((session) => [session.sessionId, session.panelHidden]),
      );
      expect(hiddenBySession.get(first.sessionId)).toBe(false);
      expect(hiddenBySession.get(second.sessionId)).toBe(true);
    });

    it("closes one terminal and leaves the rest of the thread running", async () => {
      const { ptys, second, service } = await openTwoOnOneThread();

      service.close({ sessionId: second.sessionId });

      expect(ptys[0]?.kill).not.toHaveBeenCalled();
      expect(ptys[1]?.kill).toHaveBeenCalledTimes(1);
    });

    // The thread view's close button says "put this thread's terminal away",
    // and a pane whose create has not resolved has no id to name.
    it("closes every terminal the thread owns when the request names the thread", async () => {
      const { ptys, service } = await openTwoOnOneThread();

      service.close({ threadKey: "codex:thread-a" });

      expect(ptys[0]?.kill).toHaveBeenCalledTimes(1);
      expect(ptys[1]?.kill).toHaveBeenCalledTimes(1);
    });

    // Two shells holding up the quit are two rows. Keyed by thread they
    // collapsed into one, and the dialog under-reported what it was about to
    // kill.
    it("reports each of a thread's terminals as its own quit blocker", async () => {
      const { first, second, service } = await openTwoOnOneThread({
        ptyProcess: "sleep",
      });

      const snapshot = service.getQuitSnapshot();

      expect(snapshot.count).toBe(2);
      expect(
        [...snapshot.threads].map((thread) => thread.sessionId).sort(),
      ).toEqual([first.sessionId, second.sessionId].sort());
      expect(
        snapshot.threads.every(
          (thread) => thread.threadKey === "codex:thread-a",
        ),
      ).toBe(true);
    });

    // The one operation an operator triggers by hand from the quit dialog,
    // and the only one whose scoping was not pinned anywhere.
    it("reveals the terminal it names and leaves its sibling collapsed", async () => {
      const { first, second, service } = await openTwoOnOneThread();
      service.setPanelHidden({ sessionId: first.sessionId, hidden: true });
      service.setPanelHidden({ sessionId: second.sessionId, hidden: true });

      expect(service.revealSession(second.sessionId)).toEqual({
        threadKey: "codex:thread-a",
      });

      const hiddenBySession = new Map(
        service
          .listSessions()
          .map((session) => [session.sessionId, session.panelHidden]),
      );
      expect(hiddenBySession.get(second.sessionId)).toBe(false);
      expect(hiddenBySession.get(first.sessionId)).toBe(true);
    });

    // An id names one shell. A request whose id has already exited means
    // "that one is gone" — widening to the thread would take the operator's
    // other terminals down with a close they never issued.
    it("closes nothing when the named terminal is already gone", async () => {
      const { ptys, service } = await openTwoOnOneThread();

      service.close({
        sessionId: "terminal-that-exited",
        threadKey: "codex:thread-a",
      });

      expect(ptys[0]?.kill).not.toHaveBeenCalled();
      expect(ptys[1]?.kill).not.toHaveBeenCalled();
      expect(service.listSessions()).toHaveLength(2);
    });

    it("refuses to attach a terminal that belongs to a different thread", async () => {
      const { second, service } = await openTwoOnOneThread();

      // A pane holding a stale id must not be handed another thread's shell:
      // it would show one thread's output and send its keystrokes there.
      await expect(
        service.createOrAttach(
          {
            sessionId: second.sessionId,
            threadKey: "codex:thread-b",
            cwd: os.tmpdir(),
            cols: 80,
            rows: 24,
          },
          fakeWebContents(),
        ),
      ).rejects.toThrow(/different thread/);
    });
  });

  // Two of a thread's terminals spawning at once, and a close for one of
  // them. Keyed by thread the queued close could not tell them apart and
  // killed both — a shell the user never dismissed, dying because a sibling
  // was dismissed while both were still starting.
  it("honors a close for the terminal still spawning and spares its sibling", async () => {
    // Distinct pids so the assertion can correlate a pty back to the terminal
    // it was spawned for, rather than assuming which spawn won the race.
    const ptys = [fakePty({ pid: 101 }), fakePty({ pid: 102 })];
    let spawned = 0;
    let releaseSpawn: () => void = () => undefined;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => {
        await spawnGate;
        return {
          spawn: vi.fn(() => ptys[spawned++]!) as unknown as typeof import("node-pty").spawn,
        };
      },
    });

    const survivor = service.createOrAttach(
      {
        sessionId: "terminal-1",
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );
    const dismissed = service.createOrAttach(
      {
        sessionId: "terminal-2",
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    service.close({ sessionId: "terminal-2" });
    releaseSpawn();
    await Promise.all([survivor, dismissed]);

    const sessionIdByPid = new Map(
      service.listSessions().map((session) => [session.pid, session.sessionId]),
    );
    const killedIds = ptys
      .filter((pty) => vi.mocked(pty.kill).mock.calls.length > 0)
      .map((pty) => sessionIdByPid.get(pty.pid));
    expect(killedIds).toEqual(["terminal-2"]);
  });

  it("refuses to reveal a terminal that is no longer live", async () => {
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => fakePty()) as unknown as typeof import("node-pty").spawn,
      }),
    });

    // The quit dialog can sit open long after its snapshot was taken, so a
    // listed shell may already have exited. Revealing anyway made the renderer
    // open a panel for a session-less thread, which spawned a brand-new shell.
    expect(service.revealSession("terminal-gone")).toBeUndefined();
    expect(service.listSessions()).toEqual([]);
  });

  it("honors a close that arrives while the shell is still spawning", async () => {
    const pty = fakePty();
    let releaseSpawn: () => void = () => undefined;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => {
        // Stand in for the real cost of spawning: login-shell env capture plus
        // the native node-pty load. A close landing in this window used to find
        // nothing to kill and was silently dropped.
        await spawnGate;
        return {
          spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
        };
      },
    });

    const creating = service.createOrAttach(
      { threadKey: "codex:thread-a", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents(),
    );

    service.close({ threadKey: "codex:thread-a" });
    releaseSpawn();
    await creating;

    expect(pty.kill).toHaveBeenCalledTimes(1);
  });

  it("does not let a dropped close shoot down a later terminal", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
    });

    // Nothing is spawning, so this close has nothing to queue against.
    service.close({ threadKey: "codex:thread-a" });

    await service.createOrAttach(
      { threadKey: "codex:thread-a", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents(),
    );

    expect(pty.kill).not.toHaveBeenCalled();
    expect(service.listSessions()).toHaveLength(1);
  });

  it("collects shells opened through an alias and blocks new alias shells during removal", async () => {
    const root = createTemporaryRoot("pwragent-terminal-alias-");
    const worktree = path.join(root, "worktree");
    const alias = path.join(root, "alias");
    mkdirSync(worktree);
    symlinkSync(worktree, alias, process.platform === "win32" ? "junction" : "dir");
    const pty = fakePty();
    pty.destroy.mockImplementation(() => {
      for (const [listener] of vi.mocked(pty.onExit).mock.calls) listener({ exitCode: 0 });
    });
    const service = new IntegratedTerminalService({ loadNodePty: async () => ({ spawn: vi.fn(() => pty) }) });
    await service.createOrAttach({ threadKey: "codex:alias", cwd: alias, cols: 80, rows: 24 }, fakeWebContents());
    try {
      await service.withWorktreeClosed(worktree, async () => {
        await expect(service.createOrAttach({ threadKey: "codex:new", cwd: alias, cols: 80, rows: 24 }, fakeWebContents()))
          .rejects.toThrow("worktree");
        expect(pty.destroy).toHaveBeenCalledOnce();
      });
    } finally {
      await service.dispose();
    }
  });

  it("waits for worktree shells to exit and blocks new shells until removal completes", async () => {
    const worktree = createTemporaryRoot("pwragent-terminal-worktree-");
    const child = path.join(worktree, "nested");
    mkdirSync(child);
    const sibling = createTemporaryRoot("pwragent-terminal-sibling-");
    const exitListeners: Array<(event: { exitCode: number }) => void> = [];
    const lockedPty = fakePty({ onExit: vi.fn((listener) => {
      exitListeners.push(listener);
      return { dispose: vi.fn() };
    }) });
    const siblingExits: Array<(event: { exitCode: number }) => void> = [];
    const siblingPty = fakePty({ onExit: vi.fn((listener) => {
      siblingExits.push(listener);
      return { dispose: vi.fn() };
    }) });
    siblingPty.destroy.mockImplementation(() => {
      for (const listener of siblingExits) listener({ exitCode: 0 });
    });
    const spawn = vi.fn().mockReturnValueOnce(lockedPty).mockReturnValueOnce(siblingPty);
    const service = new IntegratedTerminalService({ loadNodePty: async () => ({ spawn }) });
    await service.createOrAttach({ threadKey: "codex:owner", cwd: child, cols: 80, rows: 24 }, fakeWebContents());
    await service.createOrAttach({ threadKey: "codex:sibling", cwd: sibling, cols: 80, rows: 24 }, fakeWebContents());
    let finishRemoval!: () => void;
    const remove = vi.fn(() => new Promise<void>((resolve) => { finishRemoval = resolve; }));

    const removing = service.withWorktreeClosed(worktree, remove);
    await vi.waitFor(() => expect((lockedPty as TestPty).destroy).toHaveBeenCalledOnce());
    expect(remove).not.toHaveBeenCalled();
    expect((siblingPty as TestPty).destroy).not.toHaveBeenCalled();
    await expect(service.createOrAttach({ threadKey: "codex:new", cwd: child, cols: 80, rows: 24 }, fakeWebContents()))
      .rejects.toThrow("worktree");
    exitListeners[1]?.({ exitCode: 0 });
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    await expect(service.createOrAttach({ threadKey: "codex:new", cwd: child, cols: 80, rows: 24 }, fakeWebContents()))
      .rejects.toThrow("worktree");
    finishRemoval();
    await removing;
    await service.dispose();
  });

  it.each([false, true])("does not wait for a terminal being created outside the removed worktree (default cwd: %s)", async (defaultCwd) => {
    const worktree = createTemporaryRoot("pwragent-terminal-removing-");
    const sibling = createTemporaryRoot("pwragent-terminal-starting-");
    let finishLoading!: (value: Pick<typeof import("node-pty"), "spawn">) => void;
    const loading = new Promise<Pick<typeof import("node-pty"), "spawn">>((resolve) => { finishLoading = resolve; });
    const loadNodePty = vi.fn(() => loading);
    const service = new IntegratedTerminalService({ loadNodePty });
    const creating = service.createOrAttach({ threadKey: "codex:sibling", cwd: defaultCwd ? undefined : sibling, cols: 80, rows: 24 }, fakeWebContents());
    await vi.waitFor(() => expect(loadNodePty).toHaveBeenCalledOnce());
    const remove = vi.fn(async () => 42);
    const removing = service.withWorktreeClosed(worktree, remove);
    try {
      await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
      await expect(removing).resolves.toBe(42);
    } finally {
      // A failed assertion must still settle the outstanding creation.
      finishLoading({ spawn: vi.fn(() => { throw new Error("fixture closed"); }) });
      await expect(creating).rejects.toThrow("fixture closed");
      await removing;
    }
  });

  it("keeps worktree shells when ownership changes during removal preparation", async () => {
    const worktree = createTemporaryRoot("pwragent-terminal-admission-");
    const exits: Array<(event: { exitCode: number }) => void> = [];
    const pty = fakePty({ onExit: vi.fn((listener) => {
      exits.push(listener);
      return { dispose: vi.fn() };
    }) });
    pty.destroy.mockImplementation(() => {
      for (const listener of exits) listener({ exitCode: 0 });
    });
    const service = new IntegratedTerminalService({ loadNodePty: async () => ({ spawn: vi.fn(() => pty) }) });
    await service.createOrAttach({ threadKey: "codex:owner", cwd: worktree, cols: 80, rows: 24 }, fakeWebContents());
    let current = true;
    const remove = vi.fn(async () => 42);
    const removing = service.withWorktreeClosed(worktree, remove, () => {
      if (!current) throw new Error("ownership changed");
    });
    current = false;
    try {
      await expect(removing).rejects.toThrow("ownership changed");
      expect(remove).not.toHaveBeenCalled();
      expect(pty.destroy).not.toHaveBeenCalled();
      expect(service.listSessions()).toHaveLength(1);
    } finally {
      await service.dispose();
    }
  });

  it("closes the pty master and awaits shell exit during shutdown", async () => {
    const disposable = { dispose: vi.fn() };
    const shutdownExitDisposable = { dispose: vi.fn() };
    const exitListeners: Array<(event: { exitCode: number }) => void> = [];
    const pty = fakePty({
      onData: vi.fn(() => disposable),
      onExit: vi.fn((listener) => {
        exitListeners.push(listener);
        return exitListeners.length === 1
          ? disposable
          : shutdownExitDisposable;
      }),
    });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({
        spawn: vi.fn(() => pty) as unknown as typeof import("node-pty").spawn,
      }),
    });

    await service.createOrAttach(
      {
        threadKey: "codex:thread-a",
        cwd: os.tmpdir(),
        cols: 80,
        rows: 24,
      },
      fakeWebContents(),
    );

    const disposing = service.dispose();
    let disposed = false;
    void disposing.then(() => {
      disposed = true;
    });
    await Promise.resolve();

    expect(disposable.dispose).toHaveBeenCalledTimes(2);
    expect((pty as TestPty).destroy).toHaveBeenCalledTimes(1);
    expect(pty.kill).not.toHaveBeenCalled();
    expect(disposed).toBe(false);
    expect(service.getQuitSnapshot()).toEqual({
      count: 0,
      sessionIds: [],
      threads: [],
    });

    exitListeners[1]?.({ exitCode: 0 });
    await disposing;

    expect(disposed).toBe(true);
    expect(shutdownExitDisposable.dispose).toHaveBeenCalledTimes(1);
  });
});

describe("terminal history lifecycle", () => {
  it("removes archived worktree terminal checkpoints before deletion and after restart", async () => {
    const root = createTemporaryRoot("terminal-history-archive-");
    const worktree = path.join(root, "worktree");
    mkdirSync(worktree);
    const historyStore = new TerminalHistoryStore(path.join(root, "history"));
    const save = vi.spyOn(historyStore, "save");
    const pty = fakePty();
    pty.destroy.mockImplementation(() => {
      for (const [listener] of vi.mocked(pty.onExit).mock.calls) listener({ exitCode: 0 });
    });
    const service = new IntegratedTerminalService({ historyStore, loadNodePty: async () => ({ spawn: vi.fn(() => pty) }) });
    const request = { sessionId: "archived", threadKey: "codex:archived", cwd: worktree, cols: 80, rows: 24 };
    await service.createOrAttach(request, fakeWebContents());
    service.rename(request.sessionId, "Build");
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    await save.mock.results[0]!.value;
    expect(await historyStore.load()).toHaveLength(1);
    try {
      await service.withWorktreeClosed(worktree, async () => {
        expect(await historyStore.load()).toEqual([]);
      });
      const restarted = new IntegratedTerminalService({ historyStore, loadNodePty: async () => { throw new Error("must not spawn"); } });
      await expect(restarted.createOrAttach({ ...request, attachOnly: true }, fakeWebContents())).rejects.toThrow("no longer available");
      await restarted.dispose();
    } finally {
      await service.dispose();
    }
  });

  it("restores an exited tab without spawning or accepting input and keeps sibling history isolated", async () => {
    const root = createTemporaryRoot("terminal-history-service-");
    const historyStore = new TerminalHistoryStore(path.join(root, "history"));
    let releaseSave: () => void = () => undefined;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    let checkpointReached: () => void = () => undefined;
    const checkpointStarted = new Promise<void>((resolve) => { checkpointReached = resolve; });
    let publishExit: () => void = () => undefined;
    const exitPublished = new Promise<void>((resolve) => { publishExit = resolve; });
    let exitAnnounced = false;
    const save = historyStore.save.bind(historyStore);
    vi.spyOn(historyStore, "save").mockImplementation(async (record) => {
      if (record.summary.status === "exited") checkpointReached();
      await saveGate;
      await save(record);
    });
    const pty = fakePty();
    const spawn = vi.fn(() => pty);
    const service = new IntegratedTerminalService({ historyStore,
      onSessionsChanged: (sessions) => {
        if (sessions.some((session) => session.sessionId === "saved-one" && session.status === "exited")) {
          exitAnnounced = true;
          publishExit();
        }
      },
      loadNodePty: async () => ({ spawn: spawn as unknown as typeof import("node-pty").spawn }),
    });
    const request = { sessionId: "saved-one", threadKey: "codex:one", cwd: os.tmpdir(), cols: 80, rows: 24 };
    await service.createOrAttach(request, fakeWebContents());
    vi.mocked(pty.onData).mock.calls[0]![0]("retained output\r\n");
    service.rename("saved-one", "Build");
    vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 7 });
    await checkpointStarted;
    try {
      // In-memory archival precedes persistence. The exit's list publication
      // follows the save; do not race it with filesystem polling.
      expect(service.listSessions()[0]?.status).toBe("exited");
      expect(await historyStore.load()).toEqual([]);
      expect(exitAnnounced).toBe(false);
    } finally {
      releaseSave();
      await exitPublished;
    }
    const restored = await service.createOrAttach({ ...request, attachOnly: true }, fakeWebContents());
    expect(restored.snapshot?.data).toContain("retained output");
    service.write({ sessionId: "saved-one", data: "do not run" });
    expect(pty.write).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await historyStore.load()).toHaveLength(1);
    const restarted = new IntegratedTerminalService({ historyStore, loadNodePty: async () => { throw new Error("must not spawn"); } });
    expect(await restarted.createOrAttach({ ...request, attachOnly: true }, fakeWebContents())).toMatchObject({ status: "restored", sessionId: "saved-one" });
    await expect(restarted.createOrAttach({ ...request, threadKey: "codex:other" }, fakeWebContents())).rejects.toThrow("mismatch");
    const removed = vi.spyOn(historyStore, "remove");
    restarted.close({ sessionId: "saved-one" });
    expect(removed).toHaveBeenCalledWith("saved-one");
    await removed.mock.results[0]!.value;
    expect(await historyStore.load()).toEqual([]);
  });

  it("never broadcasts a list without a terminal that just exited", async () => {
    const root = createTemporaryRoot("terminal-history-exit-");
    const historyStore = new TerminalHistoryStore(path.join(root, "history"));
    const pty = fakePty();
    const broadcasts: IntegratedTerminalSessionSummary[][] = [];
    const service = new IntegratedTerminalService({ historyStore,
      loadNodePty: async () => ({ spawn: (() => pty) as unknown as typeof import("node-pty").spawn }),
      onSessionsChanged: (sessions) => broadcasts.push(sessions),
    });
    await service.createOrAttach({ sessionId: "only", threadKey: "codex:one", cwd: os.tmpdir(), cols: 80, rows: 24 },
      fakeWebContents());
    const before = broadcasts.length;
    vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 2 });
    await vi.waitFor(() => expect(service.listSessions()[0]?.status).toBe("exited"));
    await vi.waitFor(() => expect(broadcasts.length).toBeGreaterThan(before));
    for (const sessions of broadcasts.slice(before)) {
      expect(sessions.map((session) => session.sessionId)).toEqual(["only"]);
    }
    expect(broadcasts.at(-1)![0]).toMatchObject({ status: "exited", exitCode: 2 });
  });

  it("resumes saved history as a new shell under the same id, in the saved directory", async () => {
    const root = createTemporaryRoot("terminal-history-resume-");
    const historyStore = new TerminalHistoryStore(path.join(root, "history"));
    const launchDir = createTemporaryRoot("terminal-history-launch-");
    const first = fakePty();
    let checkpointFinished!: () => void;
    const exited = new Promise<void>((resolve) => { checkpointFinished = resolve; });
    const service = new IntegratedTerminalService({ historyStore,
      loadNodePty: async () => ({ spawn: (() => first) as unknown as typeof import("node-pty").spawn }),
      // Natural exit publishes the archived session after its checkpoint
      // settles. Wait for that owner boundary before opening the history file.
      onSessionsChanged: (sessions) => {
        if (sessions.some((session) => session.sessionId === "saved-one" && session.status === "exited")) checkpointFinished();
      },
    });
    const request = { sessionId: "saved-one", threadKey: "codex:one", cwd: launchDir, cols: 80, rows: 24 };
    await service.createOrAttach(request, fakeWebContents());
    vi.mocked(first.onData).mock.calls[0]![0]("retained output\r\n");
    service.rename("saved-one", "Build");
    vi.mocked(first.onExit).mock.calls[0]![0]({ exitCode: 0 });
    await exited;
    expect(await historyStore.load()).toHaveLength(1);

    const second = fakePty();
    const spawn = vi.fn((_file: string, _args: string[], _options: { cwd?: string }) => second);
    const restarted = new IntegratedTerminalService({ historyStore,
      loadNodePty: async () => ({ spawn: spawn as unknown as typeof import("node-pty").spawn }),
    });
    // Showing saved history without asking to resume still starts nothing.
    expect(await restarted.createOrAttach({ ...request, cwd: os.tmpdir(), attachOnly: true }, fakeWebContents()))
      .toMatchObject({ status: "restored" });
    expect(spawn).not.toHaveBeenCalled();

    const resumed = await restarted.createOrAttach(
      { ...request, cwd: os.tmpdir(), attachOnly: true, resume: true }, fakeWebContents());
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]![2].cwd).toBe(launchDir);
    expect(resumed).toMatchObject({ sessionId: "saved-one", status: "running" });
    expect(resumed.snapshot?.data).toContain("retained output");
    expect(resumed.snapshot?.data).toContain("restored history");
    const sessions = restarted.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ sessionId: "saved-one", name: "Build", status: "running" });
    restarted.write({ sessionId: "saved-one", data: "echo live\r" });
    expect(second.write).toHaveBeenCalledWith("echo live\r");
    restarted.close({ sessionId: "saved-one" });
  });

  it("deduplicates concurrent attaches by terminal ID and rejects cross-thread reuse", async () => {
    const pty = fakePty();
    const spawn = vi.fn(() => pty);
    const service = new IntegratedTerminalService({ loadNodePty: async () => ({ spawn: spawn as unknown as typeof import("node-pty").spawn }) });
    const request = { sessionId: "one", threadKey: "codex:one", cols: 80, rows: 24 };
    const [first, second] = await Promise.all([service.createOrAttach(request, fakeWebContents()), service.createOrAttach(request, fakeWebContents())]);
    expect(first.sessionId).toBe(second.sessionId);
    expect(spawn).toHaveBeenCalledTimes(1);
    await expect(service.createOrAttach({ ...request, threadKey: "codex:two" }, fakeWebContents())).rejects.toThrow("different thread");
    expect(service.outputForThread("codex:two", "one")).toBeUndefined();
    service.close({ sessionId: "one" });
  });
});

describe("local terminal owner read lifecycle", () => {
  function readerFor(service: IntegratedTerminalService) {
    return new TerminalOutputReader({
      ownerInstanceId: () => "owner",
      list: (ctx) => service.listForOwnerThread(`${ctx.backend}:${ctx.threadId}`),
      replay: (ctx, id) => service.outputForThread(`${ctx.backend}:${ctx.threadId}`, id),
      snapshot: (ctx, id) => service.snapshotForThread(`${ctx.backend}:${ctx.threadId}`, id),
    });
  }
  const context = { backend: "codex" as const, threadId: "one" };
  const address = { ownerInstanceId: "owner", terminalId: "one" };
  const request = { sessionId: "one", threadKey: "codex:one", cwd: os.tmpdir(), cols: 80, rows: 24 };

  it("keeps final and cached output readable while a natural exit checkpoint is pending", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: (() => pty) as unknown as typeof import("node-pty").spawn }),
    });
    let releaseCheckpoint!: () => void;
    const checkpointGate = new Promise<void>((resolve) => { releaseCheckpoint = resolve; });
    try {
      await service.createOrAttach(request, fakeWebContents());
      vi.mocked(pty.onData).mock.calls[0]![0]("retained screen");
      const reader = readerFor(service);
      const page = await reader.read(context, { ...address, format: "plain", maxChars: 3 });
      if (!("snapshotId" in page)) throw new Error("Expected a plain screen snapshot");
      expect(page.hasMore).toBe(true);
      const replay = service.outputForThread("codex:one", "one")!;
      const snapshot = replay.snapshot.bind(replay);
      vi.spyOn(replay, "snapshot").mockImplementationOnce(async () => {
        const result = await snapshot();
        await checkpointGate;
        return result;
      });
      vi.mocked(pty.onData).mock.calls[0]![0]("\r\nfinal output");
      vi.mocked(pty.onExit).mock.calls[0]![0]({ exitCode: 0 });
      expect(service.outputForThread("codex:one", "one")).toBeUndefined();

      const reads = Promise.allSettled([
        reader.list(context),
        reader.read(context, { ...address, format: "plain" }),
        reader.read(context, { ...address, format: "plain", cursor: page.nextCursor! }),
        service.snapshotForThread("codex:one", "one"),
      ]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      releaseCheckpoint();
      const results = await reads;
      expect(results).toMatchObject([
        { status: "fulfilled", value: { terminals: [{ terminalId: "one", status: "exited" }] } },
        { status: "fulfilled", value: { data: expect.stringContaining("final output"), status: "exited", screenSource: "restored_screen" } },
        { status: "fulfilled", value: { data: "ained screen", snapshotId: page.snapshotId } },
        { status: "fulfilled", value: { data: expect.stringContaining("final output") } },
      ]);
      expect(await service.listForOwnerThread("codex:other")).toEqual([]);
      expect(await service.snapshotForThread("codex:other", "one")).toBeUndefined();
      expect(pty.write).not.toHaveBeenCalled();
    } finally {
      releaseCheckpoint();
      await service.dispose();
    }
  });

  it("rejects old raw cursors before and after a resumed shell reaches their sequence", async () => {
    const first = fakePty();
    const second = fakePty();
    const spawn = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    let exited!: () => void;
    const exitPublished = new Promise<void>((resolve) => { exited = resolve; });
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: spawn as unknown as typeof import("node-pty").spawn }),
      onSessionsChanged: (sessions) => {
        if (sessions.some((session) => session.status === "exited")) exited();
      },
    });
    try {
      await service.createOrAttach(request, fakeWebContents());
      const reader = readerFor(service);
      for (let i = 0; i < 3; i++) vi.mocked(first.onData).mock.calls[0]![0]("old output\r\n");
      const before = (await reader.list(context)).terminals[0]!;
      const oldCursors = [
        before.availableRange!.startCursor,
        before.availableRange!.endCursor,
        (await reader.read(context, { ...address, format: "raw" })).nextCursor!,
      ];
      vi.mocked(first.onExit).mock.calls[0]![0]({ exitCode: 0 });
      await exitPublished;
      await service.createOrAttach({ ...request, resume: true }, fakeWebContents());
      expect((await reader.list(context)).terminals[0]).toMatchObject({ terminalId: before.terminalId, createdAt: before.createdAt });
      for (const cursor of oldCursors) {
        await expect(reader.read(context, { ...address, format: "raw", cursor })).rejects.toThrow("cursor");
      }
      for (let i = 0; i < 4; i++) vi.mocked(second.onData).mock.calls[0]![0](`new output ${i}\r\n`);
      for (const cursor of oldCursors) {
        await expect(reader.read(context, { ...address, format: "raw", cursor })).rejects.toThrow("cursor");
      }
      const fresh = (await reader.list(context)).terminals[0]!.availableRange!.startCursor;
      const output = await reader.read(context, { ...address, format: "raw", cursor: fresh });
      expect(output).toMatchObject({
        gap: false,
        frames: expect.arrayContaining([{ seq: 2, timestamp: expect.any(Number), data: "new output 0\r\n" }]),
      });
      expect(await reader.read(context, { ...address, format: "raw", cursor: output.nextCursor! }))
        .toMatchObject({ frames: [], gap: false });
    } finally {
      service.close({ sessionId: "one" });
      vi.mocked(second.onExit).mock.calls[0]?.[0]({ exitCode: 0 });
      await service.dispose();
    }
  });

  it("revokes fresh and cached reads while a closed local PTY delays exit", async () => {
    const pty = fakePty();
    const service = new IntegratedTerminalService({
      loadNodePty: async () => ({ spawn: (() => pty) as unknown as typeof import("node-pty").spawn }),
    });
    try {
      await service.createOrAttach(request, fakeWebContents());
      vi.mocked(pty.onData).mock.calls[0]![0]("retained screen");
      const reader = readerFor(service);
      const page = await reader.read(context, { ...address, format: "plain", maxChars: 3 });
      expect(page.hasMore).toBe(true);
      service.close({ sessionId: "one" });
      expect(pty.kill).toHaveBeenCalled();
      expect((await reader.list(context)).terminals).toEqual([]);
      expect(service.outputForThread("codex:one", "one")).toBeUndefined();
      expect(await service.snapshotForThread("codex:one", "one")).toBeUndefined();
      for (const format of ["raw", "plain"] as const) {
        await expect(reader.read(context, { ...address, format })).rejects.toThrow("scope");
      }
      await expect(reader.read(context, { ...address, format: "plain", cursor: page.nextCursor! })).rejects.toThrow("scope");
      expect(pty.write).not.toHaveBeenCalled();
    } finally {
      vi.mocked(pty.onExit).mock.calls[0]?.[0]({ exitCode: 0 });
      await service.dispose();
    }
  });
});

function fakeWebContents(): WebContents & {
  once: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
} {
  return {
    isDestroyed: () => false,
    once: vi.fn(),
    send: vi.fn(),
  } as unknown as WebContents & {
    once: ReturnType<typeof vi.fn>;
    send: ReturnType<typeof vi.fn>;
  };
}

type TestPty = IPty & {
  destroy: ReturnType<typeof vi.fn>;
};

// node-pty drops unread output 200 ms after the process exits. Nothing here
// ever resumes the terminal, as with a viewer slower than that.
it.skipIf(process.platform === "win32")("reads a paused terminal's last output once its process exits", async () => {
  const { spawn } = await import("node-pty");
  const { pty } = await spawnTerminalPty({
    cols: 80, rows: 24,
    loadNodePty: async () => ({
      spawn: (_file, _args, options) => spawn("/bin/sh", ["-c", "exec head -c 100000 /dev/zero"], options),
    }),
  });
  let printed = 0;
  const exited = new Promise(resolve => pty.onExit(resolve));
  pty.onData(data => {
    printed += data.length;
    if (printed >= 99_000) pty.pause();
  });
  await exited;
  expect(printed).toBe(100_000);
});

function fakePty(overrides: Partial<IPty> = {}): TestPty {
  return {
    pid: 123,
    cols: 80,
    rows: 24,
    process: "sh",
    handleFlowControl: false,
    clear: vi.fn(),
    destroy: vi.fn(),
    kill: vi.fn(),
    onData: vi.fn(() => ({ dispose: vi.fn() })),
    onExit: vi.fn(() => ({ dispose: vi.fn() })),
    pause: vi.fn(),
    resume: vi.fn(),
    resize: vi.fn(),
    write: vi.fn(),
    ...overrides,
  } as TestPty;
}
