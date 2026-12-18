import childProcess from "node:child_process";
import { Socket } from "node:net";
import { app } from "electron";
import { getMainLogger } from "../log";
import { restoreStartupEnvironmentForRelaunch } from "./startup-environment";

// Electron's Linux relauncher sets NoNewPrivs on its successor
// (electron/electron#41463), which prevents pkexec from acquiring setuid
// privileges. Spawn from the main process and wait for EOF on its stdin pipe
// so the successor does not start while the old instance is still exiting.
const WAIT_AND_EXEC = 'IFS= read -r ignored; exec "$@" </dev/null';

export function relaunchDesktop(args?: string[]): void {
  // The successor, from either path below, inherits this environment.
  restoreStartupEnvironmentForRelaunch();
  if (process.platform === "linux") {
    // Match Electron's no-argument relaunch, including a portable launcher symlink.
    const launcher = args === undefined && process.argv0 ? process.argv0 : process.execPath;
    const successor = childProcess.spawn("/bin/sh", [
      "-c", WAIT_AND_EXEC, "pwragent-relaunch", launcher, ...(args ?? process.argv.slice(1)),
    ], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    successor.on("error", (error) => {
      getMainLogger("relaunch").warn("failed to spawn Linux desktop successor", { message: error.message });
    });
    if (successor.pid !== undefined) {
      if (successor.stdin instanceof Socket) successor.stdin.unref();
      successor.unref();
      return;
    }
  }
  if (args) app.relaunch({ args });
  else app.relaunch();
}
