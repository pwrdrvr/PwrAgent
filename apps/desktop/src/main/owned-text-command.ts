import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { terminateOwnedProcessTree } from "./process-tree";
import { formatWindowsJobStartupTimeout, startWindowsJobReadyPoll, windowsJobCleanupVerified, type WindowsJobWrappedCommand } from "./windows-job-wrapper";

const STOPPED_PROCESS_PIPE_DRAIN_MS = 250;

export class OwnedCommandCleanupError extends Error {}

/**
 * Run a text command as an owned process tree: a POSIX process group, or a Windows Job.
 * A timeout, an output overflow, or an abort stops the tree. Completion
 * joins the subprocess and stdio close. Failures keep execFile's error shape.
 */
export async function runOwnedTextCommand(params: {
  jobName: string;
  started?: () => void;
  launch: { command: string; args: string[]; env: NodeJS.ProcessEnv };
  cwd?: string;
  windowsJob?: WindowsJobWrappedCommand;
  input?: string;
  maxBuffer: number;
  signal?: AbortSignal;
  timeout: number;
}): Promise<{ stdout: string; stderr: string }> {
  const { launch, signal, windowsJob } = params;
  signal?.throwIfAborted();
  const cmd = [launch.command, ...launch.args].join(" ");
  const child = spawn(launch.command, launch.args, {
    env: launch.env,
    cwd: params.cwd,
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"],
  });
  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    let termination: Promise<void> | undefined;
    let timer: NodeJS.Timeout | undefined;
    let forceStop: NodeJS.Timeout | undefined;
    let pipeDrain: NodeJS.Timeout | undefined;
    let closed = false;
    let readyPoll: ReturnType<typeof startWindowsJobReadyPoll> | undefined;
    const cancelDeadline = () => {
      clearTimeout(timer);
      readyPoll?.cancel();
    };
    const stop = (reason: Error) => {
      if (failure) return;
      cancelDeadline();
      failure = reason;
      if (!windowsJob) {
        termination = terminateOwnedProcessTree(child, { gracefulTimeoutMs: 250, forceTimeoutMs: 1_000 })
          .catch((error: unknown) => {
            throw new OwnedCommandCleanupError(`The ${params.jobName} process group did not terminate cleanly.`, { cause: error });
          });
        const boundPipeDrain = (treeFailure?: OwnedCommandCleanupError) => {
          if (closed) return;
          // A helper outside the group can still hold an inherited descriptor.
          // Retire our streams even if that helper never closes its end.
          pipeDrain = setTimeout(() => {
            finish();
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            reject(treeFailure ?? new OwnedCommandCleanupError(
              `The ${params.jobName} process group exited without draining its stdio.`, { cause: reason },
            ));
          }, STOPPED_PROCESS_PIPE_DRAIN_MS);
        };
        void termination.then(() => boundPipeDrain(), boundPipeDrain);
      } else if (child.pid && child.exitCode === null && child.signalCode === null) {
        // The Job wrapper can stop and drain its descendants without a process
        // snapshot. An unresponsive wrapper is still fenced by KILL_ON_JOB_CLOSE.
        try {
          if (!windowsJob.requestStop) throw new Error(`Windows ${params.jobName} Job has no stop channel.`);
          windowsJob.requestStop();
          forceStop = setTimeout(() => child.kill("SIGKILL"), 3_000);
        } catch {
          child.kill("SIGKILL");
        }
      }
    };
    const onAbort = () => stop(Object.assign(
      new Error("The operation was aborted", { cause: signal?.reason }),
      { name: "AbortError", code: "ABORT_ERR" },
    ));
    const timedOut = (message: string) => stop(Object.assign(new Error(message), {
      killed: true, code: null, signal: "SIGTERM", cmd,
    }));
    // A Job owns its reservation through wrapper startup. Its ready marker
    // survives a target that exits between polls.
    let started = params.started;
    const targetStarted = () => {
      started?.();
      started = undefined;
    };
    const startCommandTimeout = () => {
      timer = setTimeout(() => timedOut(`Command failed: ${cmd}`), params.timeout);
    };
    // Job startup has its own progress-aware deadline. Start the command's
    // timeout only once the Job has launched its target.
    if (windowsJob) {
      readyPoll = startWindowsJobReadyPoll({
        launch: windowsJob,
        onReady: () => {
          targetStarted();
          startCommandTimeout();
        },
        onTimeout: (timeout) => timedOut(formatWindowsJobStartupTimeout(timeout)),
      });
    } else {
      child.once("spawn", targetStarted);
      startCommandTimeout();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    const collect = (stream: "stdout" | "stderr", chunk: string) => {
      const text = (stream === "stdout" ? stdout : stderr) + chunk;
      const kept = text.length > params.maxBuffer ? text.slice(0, params.maxBuffer) : text;
      if (stream === "stdout") stdout = kept;
      else stderr = kept;
      if (kept !== text) {
        stop(Object.assign(
          new RangeError(`${stream} maxBuffer length exceeded`),
          { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", cmd },
        ));
      }
    };
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => collect("stdout", chunk));
    child.stderr.on("data", (chunk: string) => collect("stderr", chunk));
    // The child may exit before reading all revision exclusions. EPIPE is expected
    // then; other stdin failures must not become unhandled process errors.
    child.stdin.on("error", () => undefined);
    child.stdin.end(params.input);
    const finish = () => {
      cancelDeadline();
      clearTimeout(forceStop);
      clearTimeout(pipeDrain);
      signal?.removeEventListener("abort", onAbort);
    };
    child.once("error", (error) => {
      if (child.pid !== undefined) return void stop(error);
      // The process never started, so there is no tree to wait for.
      finish();
      reject(error);
    });
    child.once("close", (code, exitSignal) => {
      closed = true;
      // A wrapper killed between ResumeThread and writing the marker leaves
      // no reliable start time. Charge at close unless it confirmed cleanup
      // without readiness (e.g. it fenced the still-suspended target).
      if (started && windowsJob && child.pid
        && (existsSync(windowsJob.readyFilePath) || !windowsJobCleanupVerified(windowsJob))) targetStarted();
      finish();
      void (async () => {
        await termination;
        if (failure && windowsJob && child.pid && !windowsJobCleanupVerified(windowsJob)) {
          throw new OwnedCommandCleanupError(`The Windows ${params.jobName} Job exited without confirming cleanup.`, { cause: failure });
        }
        if (failure) throw Object.assign(failure, { stdout, stderr });
        if (code !== 0) {
          throw Object.assign(new Error(`Command failed: ${cmd}\n${stderr}`), {
            code, killed: false, signal: exitSignal, cmd, stdout, stderr,
          });
        }
        return { stdout, stderr };
      })().then(resolve, reject);
    });
  });
}
