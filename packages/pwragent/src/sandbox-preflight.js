import { spawn } from "node:child_process";

// Exit status of the probe when it could read the protected file.
const PROTECTED_FILE_READABLE = 86;

// Use Codex's native sandbox entry point, without a model turn or access to
// Codex-owned files. It applies the Outpost's workspace-write permission
// profile and proves that profile denies the Outpost's own state: the probe
// must fail to read `protectedFile` (the owner lock, never a secret; its
// output is discarded).
//
// The first of the probe's exit, a spawn failure, the deadline or a
// cancellation decides the verdict. Nothing the probe leaves running can
// change it or delay it past the deadline.
export function checkCodexSandbox({ command, home, workspace, permissionOverrides, profile, protectedFile, timeout = 10000, signal, spawnProcess = spawn }) {
  const checkedAt = new Date().toISOString();
  if (!permissionOverrides?.length || !profile || !protectedFile) {
    return Promise.resolve({ status: "failed", checkedAt, error: "Codex sandbox preflight requires the Outpost permission profile." });
  }
  return new Promise((resolve) => {
    let child;
    let timer;
    let stderr = "";
    let exited;
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child?.stderr?.destroy();
      resolve({ checkedAt, ...result });
    };
    const fail = (reason) => settle({ status: "failed",
      error: `Codex sandbox preflight failed (${reason}): ${stderr.trim() || "sandbox command could not run"}` });
    // Best effort. A group with nothing left to signal is ESRCH, but macOS
    // reports EPERM while the group still exists, for example when it holds
    // only a zombie that its parent has not reaped.
    const killGroup = () => {
      if (!child?.pid) return;
      try { process.kill(-child.pid, "SIGKILL"); }
      catch { /* nothing left that this process can signal */ }
    };
    // Once the probe has exited, its group is already killed and its ID can
    // be reused, so it is never signaled again.
    const stop = (reason) => {
      if (settled) return;
      if (exited) { fail(exited); return; }
      killGroup();
      fail(reason);
    };
    const abort = () => stop("cancelled");
    try {
      child = spawnProcess(command, ["sandbox", ...permissionOverrides.flatMap(value => ["-c", value]),
        "-c", "approval_policy=\"never\"", "-P", profile, "--",
        "/bin/sh", "-c", `if cat -- "$1" >/dev/null 2>&1; then exit ${PROTECTED_FILE_READABLE}; fi`, "sh", protectedFile], {
        cwd: workspace, env: { ...process.env, CODEX_HOME: home },
        stdio: ["ignore", "ignore", "pipe"], detached: true,
      });
    } catch (error) {
      // Node throws for some launch errors, such as ENOEXEC, and emits others.
      fail(error.message);
      return;
    }
    child.on("error", error => fail(error.message));
    child.once("exit", (code, exitSignal) => {
      if (settled) return;
      exited = exitSignal ? `signal ${exitSignal}` : `exit ${code}`;
      killGroup();
      if (code === 0) settle({ status: "ready" });
      else if (code === PROTECTED_FILE_READABLE) settle({ status: "failed",
        error: "Codex sandbox preflight failed: sandboxed commands can read the Outpost's state directory. Use a Codex release that enforces permission-profile deny entries." });
      // Any other exit reports its diagnostics, so wait for the pipe to close.
      // A process outside the group can hold it open until the deadline.
    });
    child.once("close", () => { if (exited) fail(exited); });
    // Node creates no pipes when it runs out of file descriptors.
    child.stderr?.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(0, 4096); });
    // A blocked event loop runs this timer before it reports an exit that came
    // first. Let that exit through before calling the probe late.
    timer = setTimeout(() => { setImmediate(() => stop(`timed out after ${timeout} ms`)); }, timeout);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}
