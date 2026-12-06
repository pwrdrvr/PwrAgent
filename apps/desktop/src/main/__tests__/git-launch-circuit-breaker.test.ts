import { describe, expect, it, onTestFinished, vi } from "vitest";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import * as mainLog from "../log";
import {
  gitLaunchCircuitBreaker,
  GitLaunchCircuitOpenError,
} from "../git-info/git-launch-circuit-breaker";
import { runGitCommand, runGitCommandBinary, streamGitCommand } from "../app-server/git-executable";

describe("git-executable global launch circuit breaker integration", () => {
  it("disallows runGitCommand, runGitCommandBinary, and streamGitCommand without spawning OS processes and logs the caller stack", async () => {
    gitLaunchCircuitBreaker.reset();
    onTestFinished(() => {
      gitLaunchCircuitBreaker.reset();
    });

    const startGitSpy = vi.spyOn(gitSubprocessDiagnostics, "startGit");
    const loggedErrors: Array<{ message: string; payload: Record<string, unknown> }> = [];
    const loggerSpy = vi.spyOn(mainLog, "getMainLogger").mockReturnValue({
      info: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
      error: (message: string, payload?: Record<string, unknown>) => {
        loggedErrors.push({ message, payload: payload ?? {} });
      },
    } as unknown as ReturnType<typeof mainLog.getMainLogger>);
    onTestFinished(() => {
      startGitSpy.mockRestore();
      loggerSpy.mockRestore();
    });

    // Fill the global breaker window (0 OS spawns) and trip it through runGitCommand.
    for (let i = 0; i < 240; i++) {
      gitLaunchCircuitBreaker.admit({ cwd: "/repo/storm", args: ["rev-parse", "--git-dir"], purpose: "stack-checkout" });
    }

    async function runawayGitCaller() {
      return await runGitCommand("/repo/storm", ["status", "--porcelain"], { purpose: "directory-status" });
    }

    await expect(runawayGitCaller()).rejects.toBeInstanceOf(GitLaunchCircuitOpenError);

    expect(gitLaunchCircuitBreaker.status().open).toBe(true);
    expect(loggedErrors).toHaveLength(1);
    const payload = loggedErrors[0]!.payload;
    expect(payload.event).toBe("opened");
    expect(payload.windowLaunches).toBe(240);
    expect(payload.trigger).toMatchObject({
      purpose: "directory-status",
      command: "status",
      cwd: "/repo/storm",
      args: ["status", "--porcelain"],
    });
    expect(Array.isArray(payload.stack)).toBe(true);
    expect((payload.stack as string[]).some((frame) => frame.includes("runawayGitCaller"))).toBe(true);

    // Every shared Git launcher must reject immediately BEFORE starting a subprocess or diagnostic span.
    await expect(
      runGitCommandBinary("/repo/storm", ["cat-file", "blob", "HEAD:README.md"]),
    ).rejects.toBeInstanceOf(GitLaunchCircuitOpenError);

    await expect(
      streamGitCommand("/repo/storm", ["log", "-n", "1"], { timeout: 1_000, onStdout: () => false }),
    ).rejects.toBeInstanceOf(GitLaunchCircuitOpenError);

    expect(startGitSpy).not.toHaveBeenCalled();
  });
});
