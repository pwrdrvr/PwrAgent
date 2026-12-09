import { execFile as execFileCallback, spawn } from "node:child_process";
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { noteBundledGitCommand } from "../bundled-git-lfs-advisory";
import { gitLaunchCircuitBreaker } from "../git-info/git-launch-circuit-breaker";
import { sidebarCheckoutLaunchBudget, type CheckoutPathClass, type SidebarCheckoutObservation, type StackCheckoutOperation } from "../git-info/sidebar-checkout-launch-budget";
import { gitCommandEnvironment, resolveRuntimeGitExecutable } from "../git-runtime";
import { bundledGitEnvironment, validateBundledGit } from "../bundled-git";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { startWindowsJobReadyPoll, windowsJobCleanupVerified, wrapCommandInWindowsJob } from "../windows-job-wrapper";
import { windowsJobLauncherPath } from "../windows-job-launcher-path";
import { terminateOwnedProcessTree } from "../process-tree";
import { runOwnedTextCommand } from "../owned-text-command";
import { gitSubprocessDiagnostics, type GitSubprocessPurpose, type StackCheckoutSource } from "../diagnostics/git-subprocess-diagnostics";

const execFile = promisify(execFileCallback);

const COMPILED_WINDOWS_JOB_PURPOSES = new Set<GitSubprocessPurpose>([
  "stack-checkout",
  "stack-status",
  "worktree-archive",
  "worktree-restore",
  "branch-probe",
]);

export async function resolveGitExecutable(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return await resolveRuntimeGitExecutable(env);
}

type GitOutput = { stdout: string; stderr: string };
type ScheduleGit = (launch: () => Promise<GitOutput>) => Promise<GitOutput>;
type GitCommandOptions = {
  env?: NodeJS.ProcessEnv;
  bundledOnly?: boolean;
  ownProcessTree?: boolean;
  timeout?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
  input?: string;
  /** Keeps stdin open for a prepared reference transaction on the same Git process. */
  preparedRefUpdate?: () => Promise<void>;
  /** Bind relative Git paths to the working directory chosen when the child starts. */
  useProcessCwd?: boolean;
  beforeSpawn?: (executable: string, env: NodeJS.ProcessEnv) => void | Promise<void>;
  purpose?: GitSubprocessPurpose;
  stackCheckoutSource?: StackCheckoutSource;
  stackCheckoutOperation?: StackCheckoutOperation;
  checkoutPathClass?: CheckoutPathClass;
  sidebarObservation?: SidebarCheckoutObservation;
  checkDemand?: () => void;
  checkoutWaitChanged?: (waiting: boolean) => void;
  metadataRead?: { signal?: AbortSignal; selected?: () => boolean; requeue?: boolean };
  onAdmitted?: () => void;
};

export const GIT_METADATA_CAPACITY_CHANGED = Symbol("Git metadata capacity changed");

export async function runGitCommand(
  cwd: string, args: string[], options: GitCommandOptions = {}, schedule?: ScheduleGit,
): Promise<GitOutput> {
  if (!options.metadataRead) gitLaunchCircuitBreaker.throwIfOpen({
    cwd,
    args,
    purpose: options.purpose,
    stackCheckoutSource: options.stackCheckoutSource,
  });
  const launch = async (started?: () => void) => {
    const run = () => launchGitCommand(cwd, args, options, started);
    if (options.metadataRead?.requeue) return await run();
    for (;;) {
      // Scheduled PR metadata waits in its own priority queue. A capacity
      // change during executable resolution returns its process slot first.
      if (options.metadataRead && !schedule) {
        const delay = gitLaunchCircuitBreaker.metadataReadDelayMs(options.metadataRead.selected?.());
        if (delay) {
          try {
            await sleep(delay, undefined, { signal: options.metadataRead.signal });
          } catch (error) {
            options.metadataRead.signal?.throwIfAborted();
            throw error;
          }
          continue;
        }
      }
      try {
        return await (schedule ? schedule(run) : run());
      } catch (error) {
        if (error !== GIT_METADATA_CAPACITY_CHANGED) throw error;
      }
    }
  };
  if (options.purpose === "stack-checkout" && options.stackCheckoutSource === "sidebar") {
    return await sidebarCheckoutLaunchBudget.run(
      options.stackCheckoutOperation ?? "discovery", options.signal, launch, options.sidebarObservation, options.checkoutWaitChanged,
      { cwd, pathClass: options.checkoutPathClass ?? "unclassified" },
    );
  }
  return await launch();
}

async function launchGitCommand(cwd: string, args: string[], options: GitCommandOptions, started?: () => void): Promise<GitOutput> {
  const sourceEnv = options.env ?? process.env;
  const env = options.bundledOnly ? {
    ...bundledGitEnvironment(buildPwrAgentChildProcessEnv(sourceEnv)),
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
  } : gitCommandEnvironment(sourceEnv, undefined, {
    worktreeAdd: args[0] === "worktree" && args[1] === "add",
  });
  options.signal?.throwIfAborted();
  const git = await (options.bundledOnly ? validateBundledGit() : resolveRuntimeGitExecutable(sourceEnv));
  options.metadataRead?.signal?.throwIfAborted();
  if (options.metadataRead && gitLaunchCircuitBreaker.metadataReadDelayMs(options.metadataRead.selected?.())) {
    throw GIT_METADATA_CAPACITY_CHANGED;
  }
  // Admission must survive the executable resolver's asynchronous boundary.
  const admission = options.beforeSpawn?.(git, env);
  if (admission) await admission;
  options.checkDemand?.();
  options.signal?.throwIfAborted();
  options.metadataRead?.signal?.throwIfAborted();
  if (options.metadataRead && gitLaunchCircuitBreaker.metadataReadDelayMs(options.metadataRead.selected?.())) {
    throw GIT_METADATA_CAPACITY_CHANGED;
  }
  gitLaunchCircuitBreaker.admit({
    cwd,
    args,
    purpose: options.purpose,
    stackCheckoutSource: options.stackCheckoutSource,
  });
  const gitArgs = options.useProcessCwd ? args : ["-C", cwd, ...args];
  const childCwd = options.useProcessCwd ? cwd : os.tmpdir();
  const windowsJobLaunch =
    process.platform === "win32" && options.ownProcessTree
      ? wrapCommandInWindowsJob({
          args: gitArgs,
          command: git,
          env,
          cwd: childCwd,
          keepDrainEvidenceOnStop: true,
          compiledLauncher: options.bundledOnly || (options.purpose && COMPILED_WINDOWS_JOB_PURPOSES.has(options.purpose))
            ? windowsJobLauncherPath() : undefined,
        })
      : undefined;
  const launch = windowsJobLaunch ?? {
    args: gitArgs,
    command: git,
    env,
  };

  const finishDiagnostic = gitSubprocessDiagnostics.startGit(cwd, args, options.purpose, options.stackCheckoutSource);
  let failed = true;
  try {
    options.onAdmitted?.();
    if (options.ownProcessTree) {
      const result = await runOwnedTextCommand({
        jobName: "Git",
        started,
        launch,
        cwd: childCwd,
        windowsJob: windowsJobLaunch,
        input: options.input,
        maxBuffer: options.maxBuffer ?? 1024 * 1024 * 10,
        signal: options.signal,
        timeout: options.timeout ?? 120_000,
      });
      failed = false;
      return result;
    }
    const execution = execFile(launch.command, launch.args, {
      encoding: "utf8",
      env: launch.env,
      cwd: childCwd,
      windowsHide: true,
      timeout: options.timeout ?? 120_000,
      maxBuffer: options.maxBuffer ?? 1024 * 1024 * 10,
      signal: options.signal,
    });
    started?.();
    // Git may exit before reading all revision exclusions. EPIPE is expected
    // then; other stdin failures must not become unhandled process errors.
    execution.child?.stdin?.on("error", () => undefined);
    let preparedRefUpdate: Promise<void> | undefined;
    const child = execution.child;
    if (options.preparedRefUpdate && child?.stdout && child.stdin) {
      const stdin = child.stdin;
      const prepare = options.preparedRefUpdate;
      let output = "";
      child.stdout.on("data", (chunk: string | Buffer) => {
        if (preparedRefUpdate) return;
        output += chunk.toString();
        if (!output.split(/\r?\n/).includes("prepare: ok")) return;
        preparedRefUpdate = Promise.resolve().then(prepare).then(
          () => { stdin.end("commit\n"); },
          (error: unknown) => { stdin.end("abort\n"); throw error; },
        );
        void preparedRefUpdate.catch(() => undefined);
      });
      stdin.write(options.input);
    } else {
      child?.stdin?.end(options.input);
    }
    // A prepared update may still be changing the checkout after Git exits.
    // The caller can only decide whether to roll it back once that callback settles.
    const { stdout, stderr } = await execution.finally(() => preparedRefUpdate?.catch(() => undefined));
    await preparedRefUpdate;
    failed = false;
    return {
      stdout,
      stderr: stderr ?? "",
    };
  } finally {
    finishDiagnostic(failed);
    windowsJobLaunch?.cleanup();
    // After the command: a checkout installs the Git LFS hooks it warns about.
    noteBundledGitCommand(cwd, args, options.env ?? process.env);
  }
}

/**
 * `runGitCommand` for a command whose stdout is bytes rather than text — a
 * blob read with `cat-file blob`. Decoding an image as utf8 replaces every
 * invalid sequence, so the text runner cannot be reused for this.
 */
export async function runGitCommandBinary(
  cwd: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    maxBuffer?: number;
  } = {},
): Promise<Buffer> {
  gitLaunchCircuitBreaker.throwIfOpen({ cwd, args });
  const env = gitCommandEnvironment(options.env ?? process.env);
  const git = await resolveGitExecutable(options.env ?? process.env);
  gitLaunchCircuitBreaker.admit({ cwd, args });
  const finishDiagnostic = gitSubprocessDiagnostics.startGit(cwd, args);
  let failed = true;
  try {
    const { stdout } = await execFile(git, ["-C", cwd, ...args], {
      encoding: "buffer",
      env,
      cwd: os.tmpdir(),
      windowsHide: true,
      timeout: options.timeout ?? 120_000,
      maxBuffer: options.maxBuffer ?? 1024 * 1024 * 10,
    });
    failed = false;
    return stdout;
  } finally {
    finishDiagnostic(failed);
    noteBundledGitCommand(cwd, args, options.env ?? process.env);
  }
}

/** Bounded metadata streams retain only what their consumer accepts. Returning
 * false stops the owned process tree, and completion waits for cleanup. */
export async function streamGitCommand(
  cwd: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    timeout: number;
    onStdout: (chunk: string) => boolean;
    purpose?: GitSubprocessPurpose;
  },
): Promise<{ stopped: boolean }> {
  gitLaunchCircuitBreaker.throwIfOpen({ cwd, args, purpose: options.purpose });
  const env = gitCommandEnvironment(options.env ?? process.env);
  const command = await resolveGitExecutable(options.env ?? process.env);
  gitLaunchCircuitBreaker.admit({ cwd, args, purpose: options.purpose });
  const gitArgs = ["-C", cwd, ...args];
  const job = process.platform === "win32"
    ? wrapCommandInWindowsJob({
        command,
        args: gitArgs,
        env,
        cwd: os.tmpdir(),
        keepDrainEvidenceOnStop: true,
        compiledLauncher: windowsJobLauncherPath(),
      })
    : undefined;
  const finishDiagnostic = gitSubprocessDiagnostics.startGit(cwd, args, options.purpose);
  let failed = true;
  try {
    const result = await new Promise<{ stopped: boolean }>((resolve, reject) => {
      const child = spawn(job?.command ?? command, job?.args ?? gitArgs, {
        env: job?.env ?? env,
        cwd: os.tmpdir(),
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stopped = false;
      let consumerError: unknown;
      let termination: Promise<void> | undefined;
      let timer: NodeJS.Timeout | undefined;
      let forceStop: NodeJS.Timeout | undefined;
      let readyPoll: ReturnType<typeof startWindowsJobReadyPoll> | undefined;
      const cancelDeadline = () => {
        clearTimeout(timer);
        readyPoll?.cancel();
      };
      const stop = () => {
        if (stopped) return;
        stopped = true;
        cancelDeadline();
        if (!job) {
          // POSIX uses the dedicated process group.
          termination = terminateOwnedProcessTree(child, { gracefulTimeoutMs: 250, forceTimeoutMs: 1_000 });
          termination.catch(() => undefined);
        } else if (child.pid && child.exitCode === null && child.signalCode === null) {
          // The Job wrapper can stop and drain its descendants without a process
          // snapshot. An unresponsive wrapper is still fenced by KILL_ON_JOB_CLOSE.
          try {
            if (!job.requestStop) throw new Error("Windows Git Job has no stop channel.");
            job.requestStop();
            forceStop = setTimeout(() => child.kill("SIGKILL"), 3_000);
          } catch {
            child.kill("SIGKILL");
          }
        }
      };
      // The metadata budget begins when Git is running. Launcher startup has
      // its own progress-aware deadline rather than consuming it.
      if (job) {
        readyPoll = startWindowsJobReadyPoll({
          launch: job,
          onReady: () => { timer = setTimeout(stop, options.timeout); },
          onTimeout: stop,
        });
      } else {
        timer = setTimeout(stop, options.timeout);
      }
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stopped) return;
        try {
          if (!options.onStdout(chunk)) stop();
        } catch (error) {
          consumerError = error;
          stop();
        }
      });
      // Always drain stderr, including after truncation, to avoid pipe blockage.
      child.stderr.resume();
      const finish = () => {
        cancelDeadline();
        clearTimeout(forceStop);
      };
      child.once("error", (error) => {
        if (child.pid !== undefined) {
          consumerError ??= error;
          stop();
          return;
        }
        finish();
        reject(error);
      });
      child.once("close", (code) => {
        finish();
        void (async () => {
          await termination;
          if (stopped && job && child.pid && !windowsJobCleanupVerified(job)) {
            throw new Error(
              "The Windows Git Job exited without confirming cleanup.",
              consumerError ? { cause: consumerError } : undefined,
            );
          }
          if (consumerError) throw consumerError;
          if (!stopped && code !== 0) throw new Error(`git exited with code ${code}`);
          resolve({ stopped });
        })().catch(reject);
      });
    });
    failed = false;
    return result;
  } finally {
    finishDiagnostic(failed);
    job?.cleanup();
    noteBundledGitCommand(cwd, args, options.env ?? process.env);
  }
}
