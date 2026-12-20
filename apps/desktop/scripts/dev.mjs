#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const desktopRoot = resolve(__dirname, "..");
export const ELECTRON_DEV_ENV_KEYS = [
  "ELECTRON_EXEC_PATH",
  "ELECTRON_RENDERER_URL",
  "ELECTRON_RUN_AS_NODE",
  "NODE_PATH",
  "PNPM_SCRIPT_SRC_DIR"
];

const TERMINAL_SHUTDOWN_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"];
// Allow the Electron main process to complete its phased shutdown.
const DEV_GROUP_SHUTDOWN_GRACE_MS = 15_000;
const DEV_GROUP_FORCE_EXIT_MS = 1_000;
export const DEV_SETUP_SCRIPTS = [
  ["./scripts/build-mcp-ipc-relay.mjs", "--optional"],
  ["./scripts/build-mcp-stdio-relay.mjs", "--optional"],
  ["./scripts/build-speech-transcriber.mjs", "--optional"],
  ["./scripts/stage-ripgrep-bundle.mjs", "--platform", "current"],
  "./scripts/ensure-electron-runtime.mjs",
  ["../../scripts/linux-sandbox.mjs", "--warn"],
];

export function sanitizeDevEnv(input = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) env[key] = value;
  }

  const removed = [];
  for (const key of ELECTRON_DEV_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, key)) {
      delete env[key];
      removed.push(key);
    }
  }

  return { env, removed };
}

function run(command, args, env) {
  const result = spawnSync(command, args, {
    cwd: desktopRoot,
    env,
    stdio: "inherit"
  });
  if (result.error !== undefined) {
    console.error(`[dev] failed to run ${command}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

export function runDevSetup(node, env, runCommand = run, platform = process.platform) {
  // electron-vite clears out/main when it builds the main process for dev.
  const scripts = platform === "win32"
    ? [["./scripts/build-windows-job-launcher.mjs", ".local/windows-job-launcher"], ...DEV_SETUP_SCRIPTS]
    : DEV_SETUP_SCRIPTS;
  for (const script of scripts) {
    const args = Array.isArray(script) ? script : [script];
    const status = runCommand(node, args, env);
    if (status !== 0) return status;
  }
  return 0;
}

function exitCodeForSignal(signal) {
  if (signal === "SIGHUP") return 129;
  return signal === "SIGINT" ? 130 : 143;
}

function signalGroup(pid, signal, killProcess) {
  try {
    killProcess(-pid, signal);
    return true;
  } catch (error) {
    // macOS can report EPERM while the group's last process is being reaped.
    if (error?.code !== "ESRCH" && error?.code !== "EPERM") throw error;
    return false;
  }
}

function signalChild(child, signal, platform, killProcess) {
  if (platform !== "win32" && signalGroup(child.pid, signal, killProcess)) return;
  child.kill(signal);
}

function hasLiveGroupMembers(pid, platform, killProcess, spawnSnapshot) {
  try {
    killProcess(-pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return false;
    if (error?.code !== "EPERM") throw error;
  }
  // kill(0) can find an unreaped zombie, which has already released its resources.
  const groupId = String(pid);
  // Node's detached POSIX child starts a session whose ID is also its PGID.
  const selection = platform === "darwin" ? ["-g", groupId]
    : platform === "linux" ? ["-s", groupId]
    : ["-ax"];
  const snapshot = spawnSnapshot("/bin/ps", [...selection, "-o", "pgid=,stat="], {
    encoding: "utf8",
    timeout: 500,
  });
  // The last member can disappear between the signal probe and the snapshot.
  if (selection.length === 2 && snapshot.status === 1 && !snapshot.stdout && !snapshot.stderr) return false;
  if (snapshot.status !== 0) return true;
  return snapshot.stdout.split("\n").some(row => {
    const [group, state] = row.trim().split(/\s+/);
    return group === groupId && Boolean(state) && !state.startsWith("Z");
  });
}

async function waitForGroupExit(hasLiveMembers, timeoutMs, interrupted = () => false) {
  const deadline = performance.now() + timeoutMs;
  let delay = 50;
  while (hasLiveMembers()) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || interrupted()) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(remaining, delay)));
    delay = Math.min(delay * 2, 250);
  }
  return true;
}

async function retireDevGroup(pid, shutdown, killProcess, hasLiveMembers, graceMs) {
  // The Vite process can exit before a child that inherited its group.
  if (!shutdown.forced) {
    if (shutdown.signal === null) signalGroup(pid, "SIGTERM", killProcess);
    if (await waitForGroupExit(hasLiveMembers, graceMs, () => shutdown.forced)) return true;
    if (!shutdown.forced) {
      shutdown.forced = true;
      signalGroup(pid, "SIGKILL", killProcess);
    }
  }
  return waitForGroupExit(hasLiveMembers, DEV_GROUP_FORCE_EXIT_MS);
}

export async function runLongLived(command, args, env, options = {}) {
  const platform = options.platform ?? process.platform;
  const spawnImpl = options.spawn ?? spawn;
  const processTarget = options.process ?? process;
  const killProcess = options.killProcess ?? process.kill;
  const child = spawnImpl(command, args, {
    cwd: desktopRoot,
    detached: platform !== "win32",
    env,
    stdio: "inherit"
  });

  const shutdown = { signal: null, forced: false };
  const { promise: shutdownRequested, resolve: beginShutdown } = Promise.withResolvers();
  const signalHandlers = new Map();
  if (child.pid !== undefined) {
    for (const signal of TERMINAL_SHUTDOWN_SIGNALS) {
      const handler = () => {
        if (shutdown.forced) return;
        if (shutdown.signal !== null) {
          shutdown.forced = true;
          signalChild(child, "SIGKILL", platform, killProcess);
          return;
        }

        shutdown.signal = signal;
        signalChild(child, signal, platform, killProcess);
        beginShutdown();
      };
      signalHandlers.set(signal, handler);
      processTarget.on(signal, handler);
    }
  }

  let leaderSettled = false;
  const closed = new Promise((resolve) => {
    child.on("error", (error) => {
      console.error(`[dev] failed to run ${command}: ${error.message}`);
      resolve(1);
    });

    child.on("close", (status, signal) => {
      if (typeof status === "number") {
        resolve(status);
        return;
      }
      if (shutdown.forced) {
        resolve(signal === "SIGKILL" ? 137 : exitCodeForSignal(shutdown.signal));
        return;
      }
      if (shutdown.signal !== null) {
        resolve(0);
        return;
      }
      if (signal === "SIGHUP" || signal === "SIGINT" || signal === "SIGTERM") {
        resolve(exitCodeForSignal(signal));
        return;
      }
      resolve(1);
    });
  }).then(status => {
    leaderSettled = true;
    return status;
  });
  try {
    if (platform !== "win32" && child.pid !== undefined) {
      // Electron-Vite waits for Electron to exit. Start the deadline on the
      // terminal request even if the launcher is still waiting on its child.
      await Promise.race([closed, shutdownRequested]);
      const graceMs = options.shutdownGraceMs ?? DEV_GROUP_SHUTDOWN_GRACE_MS;
      const spawnSnapshot = options.spawnSync ?? spawnSync;
      const hasLiveMembers = () => !leaderSettled
        || hasLiveGroupMembers(child.pid, platform, killProcess, spawnSnapshot);
      const retired = await retireDevGroup(child.pid, shutdown, killProcess, hasLiveMembers, graceMs);
      if (!retired) {
        console.error(`[dev] could not confirm process group ${child.pid} exited after SIGKILL`);
        if (leaderSettled) return (await closed) || 1;
        child.unref();
        return 1;
      }
    }
    return await closed;
  } finally {
    for (const [signal, handler] of signalHandlers) {
      processTarget.off(signal, handler);
    }
  }
}

export async function main(argv = process.argv.slice(2), inputEnv = process.env) {
  const { env, removed } = sanitizeDevEnv(inputEnv);
  if (removed.length > 0) {
    console.warn(`[dev] scrubbed inherited launch env: ${removed.join(", ")}`);
  }

  const node = process.execPath;
  const setupStatus = runDevSetup(node, env);
  if (setupStatus !== 0) return setupStatus;

  // Run electron-vite's JS entry directly so the long-running child can be
  // supervised without relying on a platform-specific node_modules/.bin shim.
  const electronViteJs = resolve(
    desktopRoot,
    "node_modules/electron-vite/bin/electron-vite.js"
  );
  if (!existsSync(electronViteJs)) {
    console.error("[dev] electron-vite is missing; run `pnpm install`.");
    return 1;
  }

  return runLongLived(node, [electronViteJs, "dev", ...argv], env);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  process.exitCode = await main();
}
