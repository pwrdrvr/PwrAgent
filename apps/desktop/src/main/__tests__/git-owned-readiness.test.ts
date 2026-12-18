import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { runGitCommand, streamGitCommand } from "../app-server/git-executable";
import { collectProcessTreeIds, terminateOwnedProcessTree } from "../process-tree";
import { discoverGhHosts, ForgeHostRegistry } from "../pr-status/forge-host-registry";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { startWindowsJobReadyPoll, windowsJobCleanupVerified, wrapCommandInWindowsJob } from "../windows-job-wrapper";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
vi.mock("../git-runtime", () => ({
  gitCommandEnvironment: (env: NodeJS.ProcessEnv) => env,
  resolveRuntimeGitExecutable: async () => "fixture-git.exe",
}));
vi.mock("../bundled-git-lfs-advisory", () => ({ noteBundledGitCommand: vi.fn() }));
vi.mock("../process-tree", () => ({
  collectProcessTreeIds: vi.fn(() => []), isProcessIdAlive: vi.fn(() => false), terminateOwnedProcessTree: vi.fn(),
}));
vi.mock("../windows-job-launcher-path", () => ({
  windowsJobLauncherPath: vi.fn(() => "C:\\fixture\\pwragent-windows-job.exe"),
}));
vi.mock("../windows-job-wrapper", () => ({
  wrapCommandInWindowsJob: vi.fn(() => ({
    command: "fixture-job.exe", args: [], env: {}, cleanup: vi.fn(), requestStop: vi.fn(),
    readyFilePath: "fixture-ready", startupStartedAt: 0, startupStatusFilePath: "fixture-status",
  })),
  startWindowsJobReadyPoll: vi.fn(),
  formatWindowsJobStartupTimeout: () => "Windows Job startup timed out",
  windowsJobCleanupVerified: vi.fn(() => true),
}));

it.skipIf(process.platform === "win32")("bounds the pipe drain after the owned group has exited", async () => {
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    pid: 123, exitCode: null, signalCode: null,
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const groupExited = Promise.withResolvers<void>();
  vi.mocked(terminateOwnedProcessTree).mockReturnValueOnce(groupExited.promise);
  const controller = new AbortController();
  let outcome: unknown;
  const running = runGitCommand("/fixture/checkout", ["rev-parse", "HEAD"], { ownProcessTree: true, signal: controller.signal })
    .catch((error: unknown) => { outcome = error; });
  try {
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(500);
    expect(child.stdout.destroyed).toBe(false);
    groupExited.resolve();
    // A descriptor inherited outside the group suppresses the child's close event.
    await vi.advanceTimersByTimeAsync(500);
    expect({ outcome, stdoutClosed: child.stdout.destroyed, stderrClosed: child.stderr.destroyed }).toMatchObject({
      outcome: { message: expect.stringContaining("stdio") }, stdoutClosed: true, stderrClosed: true,
    });
  } finally {
    groupExited.resolve();
    child.emit("close", null, "SIGTERM");
    await running;
    vi.clearAllMocks();
    vi.useRealTimers();
  }
});

it("reports an unconfirmed Windows Job drain through forge discovery shutdown", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    pid: 123, exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel: vi.fn() });
  vi.mocked(windowsJobCleanupVerified).mockReturnValueOnce(false);
  const registry = new ForgeHostRegistry({
    discover: (_kind, signal) => discoverGhHosts({
      env: {}, signal,
      discover: async () => ({ selectedCommand: "fixture-gh.exe", candidates: [] }),
      runCli: () => runGitCommand("/fixture/checkout", ["auth", "status"], { ownProcessTree: true, signal }),
    }),
  });
  const discovery = registry.discover("github").catch((error: unknown) => error);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const closing = registry.close().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("close", null, "SIGKILL");
    const error = await discovery;
    expect(error).toMatchObject({ message: "The Windows Git Job exited without confirming cleanup." });
    expect(await closing).toBe(error);
  } finally {
    child.emit("close", null, "SIGKILL");
    await discovery;
    vi.clearAllMocks();
    vi.useRealTimers();
    Object.defineProperty(process, "platform", originalPlatform);
  }
});

it.each([false, true])("starts the owned Git execution timeout at readiness (expires: %s)", async (expires) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const cancel = vi.fn();
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel });
  try {
    const result = runGitCommand("/fixture/checkout", ["rev-parse", "HEAD"], { timeout: 3_000, ownProcessTree: true })
      .then((value) => ({ value }), (error: unknown) => ({ error }));
    await vi.advanceTimersByTimeAsync(4_000);
    const readiness = vi.mocked(startWindowsJobReadyPoll).mock.calls[0]?.[0];
    readiness?.onReady({ phases: [] });
    await vi.advanceTimersByTimeAsync(expires ? 3_000 : 2_999);
    child.stdout.write("fixture-head");
    child.emit("close", 0, null);
    if (expires) {
      expect(await result).toMatchObject({ error: { killed: true, code: null } });
    } else {
      expect(await result).toEqual({ value: { stdout: "fixture-head", stderr: "" } });
    }
    expect(readiness).toBeDefined();
    expect(cancel).toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});

it("cancels owned Windows Git through Job drain without taking a process snapshot", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    pid: 123, signalCode: null, exitCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel: vi.fn() });
  const controller = new AbortController();
  let settled = false;
  try {
    const result = runGitCommand("/fixture/checkout", ["rev-parse", "HEAD"], { ownProcessTree: true, signal: controller.signal })
      .catch((error: unknown) => error).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5);
    const launch = vi.mocked(wrapCommandInWindowsJob).mock.results[0]?.value as ReturnType<typeof wrapCommandInWindowsJob>;
    expect(wrapCommandInWindowsJob).toHaveBeenCalledWith(expect.objectContaining({ keepDrainEvidenceOnStop: true }));
    expect(launch.requestStop).toHaveBeenCalledOnce();
    expect(collectProcessTreeIds).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    child.emit("close", 1, null);
    expect(await result).toMatchObject({ name: "AbortError", code: "ABORT_ERR" });
    expect(windowsJobCleanupVerified).toHaveBeenCalledWith(launch);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});

it.each([
  ["stack-checkout", true],
  ["stack-status", true],
  ["worktree-archive", true],
  ["worktree-restore", true],
  ["branch-probe", true],
  ["working-state", false],
  [undefined, false],
] as const)("routes owned Windows Git purpose %s to compiled launcher=%s with drain evidence", async (purpose, usesCompiled) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel: vi.fn() });
  vi.mocked(windowsJobLauncherPath).mockReturnValue("C:\\fixture\\pwragent-windows-job.exe");
  try {
    const running = runGitCommand("/fixture/checkout", ["rev-parse", "--abbrev-ref", "HEAD"], {
      ownProcessTree: true,
      purpose,
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    expect(wrapCommandInWindowsJob).toHaveBeenCalledWith(expect.objectContaining({
      keepDrainEvidenceOnStop: true,
      compiledLauncher: usesCompiled ? "C:\\fixture\\pwragent-windows-job.exe" : undefined,
    }));
    child.emit("close", 0, null);
    await expect(running).resolves.toEqual({ stdout: "", stderr: "" });
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});

it.each([
  ["worktree-archive", ["worktree", "remove", "--force", "/fixture/wt"]],
  ["branch-probe", ["rev-parse", "--abbrev-ref", "HEAD"]],
] as const)("falls back to PowerShell when the compiled launcher is unavailable for %s", async (purpose, args) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel: vi.fn() });
  vi.mocked(windowsJobLauncherPath).mockReturnValue(undefined);
  try {
    const running = runGitCommand("/fixture/checkout", [...args], {
      ownProcessTree: true,
      purpose,
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    expect(wrapCommandInWindowsJob).toHaveBeenCalledWith(expect.objectContaining({
      keepDrainEvidenceOnStop: true,
      compiledLauncher: undefined,
    }));
    child.emit("close", 0, null);
    await expect(running).resolves.toEqual({ stdout: "", stderr: "" });
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});

it.each([
  "C:\\fixture\\pwragent-windows-job.exe",
  undefined,
])("routes streamGitCommand with compiledLauncher=%s and drain evidence", async (launcher) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel: vi.fn() });
  vi.mocked(windowsJobLauncherPath).mockReturnValue(launcher);
  try {
    const running = streamGitCommand("/fixture/checkout", ["ls-files", "--others", "-z"], {
      timeout: 3_000,
      purpose: "working-state",
      onStdout: () => true,
    });
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
    expect(wrapCommandInWindowsJob).toHaveBeenCalledWith(expect.objectContaining({
      keepDrainEvidenceOnStop: true,
      compiledLauncher: launcher,
    }));
    child.emit("close", 0, null);
    await expect(running).resolves.toEqual({ stopped: false });
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});

it.each([false, true])("starts the streamed Windows Git timeout at readiness (expires: %s)", async (expires) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    pid: 456, signalCode: null, exitCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const cancel = vi.fn();
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel });
  vi.mocked(windowsJobLauncherPath).mockReturnValue("C:\\fixture\\pwragent-windows-job.exe");
  vi.mocked(windowsJobCleanupVerified).mockReturnValue(true);
  try {
    const running = streamGitCommand("/fixture/checkout", ["ls-files", "--others", "-z"], {
      timeout: 3_000,
      onStdout: () => true,
    });
    await vi.advanceTimersByTimeAsync(4_000);
    const launch = vi.mocked(wrapCommandInWindowsJob).mock.results[0]?.value as ReturnType<typeof wrapCommandInWindowsJob>;
    expect(launch.requestStop).not.toHaveBeenCalled();
    const readiness = vi.mocked(startWindowsJobReadyPoll).mock.calls[0]?.[0];
    readiness?.onReady({ phases: [] });
    await vi.advanceTimersByTimeAsync(expires ? 3_000 : 2_999);
    if (expires) {
      expect(launch.requestStop).toHaveBeenCalledOnce();
    } else {
      expect(launch.requestStop).not.toHaveBeenCalled();
    }
    child.emit("close", expires ? 1 : 0, null);
    await expect(running).resolves.toEqual({ stopped: expires });
    expect(readiness).toBeDefined();
    expect(cancel).toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});

it.each([
  ["early-stop", true],
  ["early-stop", false],
  ["consumer-error", true],
  ["consumer-error", false],
] as const)("stops streamed Windows Git cooperatively on %s and enforces cleanup verification (verified: %s)", async (trigger, verified) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "win32" });
  vi.useFakeTimers();
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    pid: 789, signalCode: null, exitCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ChildProcess);
  const cancel = vi.fn();
  vi.mocked(startWindowsJobReadyPoll).mockReturnValue({ cancel });
  vi.mocked(windowsJobLauncherPath).mockReturnValue("C:\\fixture\\pwragent-windows-job.exe");
  vi.mocked(windowsJobCleanupVerified).mockReturnValue(verified);
  const consumerFailure = new Error("consumer aborted stream");
  let settled = false;
  try {
    const running = streamGitCommand("/fixture/checkout", ["ls-files", "--others", "-z"], {
      timeout: 10_000,
      onStdout: () => {
        if (trigger === "consumer-error") throw consumerFailure;
        return false;
      },
    }).then((value) => ({ value }), (error: unknown) => ({ error })).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(5);
    child.stdout.write("file-a\0");
    await vi.advanceTimersByTimeAsync(5);
    const launch = vi.mocked(wrapCommandInWindowsJob).mock.results[0]?.value as ReturnType<typeof wrapCommandInWindowsJob>;
    expect(launch.requestStop).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalled();
    expect(collectProcessTreeIds).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    child.emit("close", 1, null);
    const outcome = await running;
    expect(windowsJobCleanupVerified).toHaveBeenCalledWith(launch);
    if (!verified) {
      expect(outcome).toMatchObject({
        error: expect.objectContaining({
          message: "The Windows Git Job exited without confirming cleanup.",
          ...(trigger === "consumer-error" ? { cause: consumerFailure } : {}),
        }),
      });
    } else if (trigger === "consumer-error") {
      expect(outcome).toEqual({ error: consumerFailure });
    } else {
      expect(outcome).toEqual({ value: { stopped: true } });
    }
    await vi.advanceTimersByTimeAsync(3_001);
    expect(child.kill).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    Object.defineProperty(process, "platform", originalPlatform);
    vi.clearAllMocks();
  }
});
