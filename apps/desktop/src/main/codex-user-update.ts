import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { parseCodexVersionCore } from "@pwragent/shared/codex-version";
import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  CODEX_RUNNABLE_UPDATE_INSTALLERS,
  deriveCodexUserUpdateOffer,
  type CodexUserUpdateOffer,
  type CodexUserUpdatePhase,
  type CodexUserUpdateRun,
  type CodexUserUpdateState,
  type CodexUpdateTarget,
} from "../shared/codex-user-update";
import { buildPwrAgentChildProcessEnv } from "./child-process-env.js";
import { fetchGitHubReleaseMetadata, ReleaseCheckDeferredError } from "./github-release-cache.js";
import {
  CODEX_STANDALONE_INSTALL_PS1_URL,
  CODEX_STANDALONE_INSTALL_SH_URL,
  classifyCodexInstaller,
  type CodexInstallerClassification,
} from "./settings/codex-version-advisory";

/** npm's `latest` dist-tag is the newest stock Codex release. */
export const CODEX_NPM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
/** One registry request per PwrAgent root per day, through the persisted release-check budget. */
export const CODEX_LATEST_CHECK_TTL_MS = 24 * 60 * 60_000;
/**
 * How often this process asks again. The persisted cache answers from disk
 * until its day is up, so this only bounds how stale a long-running window's
 * answer can be.
 */
export const CODEX_LATEST_RECHECK_INTERVAL_MS = 6 * 60 * 60_000;
/** How long a finished successful run is still reported to a window that asks. */
export const CODEX_SUCCESS_RESULT_TTL_MS = 60_000;
/** Homebrew can spend minutes updating its own taps before it upgrades. */
export const CODEX_UPDATE_TIMEOUT_MS = 15 * 60_000;
/** UTF-16 characters of installer output kept for a failure. */
const OUTPUT_TAIL_CHARS = 4 * 1024;
/** After the installer exits, how long to wait for its pipes to drain. */
const OUTPUT_DRAIN_GRACE_MS = 2_000;
/** After each timeout signal (SIGTERM, then SIGKILL), how long to wait for the installer to exit. */
const KILL_GRACE_MS = 5_000;

/**
 * Fetch the newest stock Codex version, or `undefined` when the shared
 * release-check budget says not now and has nothing cached.
 */
export async function fetchLatestCodexVersion(options: {
  fetch?: typeof fetch;
  directory?: string;
  now?: () => number;
} = {}): Promise<string | undefined> {
  let response: Response;
  try {
    response = await fetchGitHubReleaseMetadata(
      CODEX_NPM_LATEST_URL,
      { headers: { Accept: "application/json" } },
      {
        ttlMs: CODEX_LATEST_CHECK_TTL_MS,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.directory ? { directory: options.directory } : {}),
        ...(options.now ? { now: options.now } : {}),
      },
    );
  } catch (error) {
    if (error instanceof ReleaseCheckDeferredError) return undefined;
    throw error;
  }
  if (!response.ok) {
    throw new Error(`The npm registry answered ${response.status} for @openai/codex.`);
  }
  const body = JSON.parse(await response.text()) as { version?: unknown };
  if (typeof body.version !== "string") {
    throw new Error("The npm registry's @openai/codex entry has no version.");
  }
  const core = parseCodexVersionCore(body.version);
  // `latest` is a stable release; a prerelease there would not be one to offer.
  if (!core || body.version.trim() !== core.join(".")) {
    throw new Error(`The npm registry named an unexpected Codex version: ${body.version}`);
  }
  return body.version.trim();
}

/** A process to run, already resolved to an absolute tool. */
export type CodexUpdateInvocation = {
  file: string;
  args: string[];
  /** Variables to set (a string) or remove (`undefined`) on top of the spawn environment. */
  env: Record<string, string | undefined>;
  windowsVerbatimArguments?: boolean;
};

type ResolvedCodexUpdateInvocation = CodexUpdateInvocation & {
  processEnv: NodeJS.ProcessEnv;
};

type ToolLookup = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  isExecutable: (candidate: string) => Promise<boolean>;
  resolveOnPath: (
    command: string,
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ) => Promise<string | undefined>;
};

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? path.win32.join(...parts) : path.posix.join(...parts);
}

function dirnameFor(platform: NodeJS.Platform, entry: string): string {
  return platform === "win32" ? path.win32.dirname(entry) : path.posix.dirname(entry);
}

/**
 * The first candidate that is an executable file, then the name on PATH. On
 * Windows the `.exe` and `.cmd` names are looked up first: PATH lookup tries
 * the bare name before PATHEXT, and Node's folder holds an extensionless `npm`
 * shell script beside `npm.cmd` that Windows cannot run.
 */
async function findTool(
  lookup: ToolLookup,
  candidates: string[],
  name: string,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await lookup.isExecutable(candidate)) return candidate;
  }
  const names = lookup.platform === "win32" && !/\.[a-z]+$/iu.test(name)
    ? [`${name}.exe`, `${name}.cmd`]
    : [name];
  for (const candidate of names) {
    const onPath = await lookup.resolveOnPath(candidate, lookup.env, lookup.platform);
    if (onPath && await lookup.isExecutable(onPath)) return onPath;
  }
  return undefined;
}

/**
 * Windows will not spawn a `.cmd` shim without a shell. The arguments here
 * are fixed words and a tool path, which cannot contain a quote, so quoting
 * the path is the only escaping it needs.
 */
export function wrapWindowsShim(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Pick<CodexUpdateInvocation, "file" | "args" | "windowsVerbatimArguments"> {
  if (!/\.(?:cmd|bat)$/iu.test(file)) return { file, args };
  const comSpec = Object.entries(env)
    .find(([key]) => key.toLowerCase() === "comspec")?.[1] || "cmd.exe";
  const line = [`"${file}"`, ...args].join(" ");
  return { file: comSpec, args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/**
 * How to run this installer's update, or `undefined` when PwrAgent cannot run
 * it here. Every argument comes from the classification's own command; the
 * only thing looked up is where that command's tool lives, starting beside
 * the install so the update lands on the Codex PwrAgent launches.
 */
export async function resolveCodexUpdateInvocation(
  params: ToolLookup & {
    classification: CodexInstallerClassification;
    /** The Codex command PwrAgent launches. */
    command: string;
  },
): Promise<CodexUpdateInvocation | undefined> {
  const { classification, platform } = params;
  const { upgradeCommand, installRoot } = classification;
  if (!upgradeCommand) return undefined;
  const words = upgradeCommand.split(" ");
  const win = platform === "win32";
  const exe = (name: string): string[] => (win ? [`${name}.exe`, `${name}.cmd`] : [name]);
  const at = (...parts: string[]): string[] =>
    exe(joinFor(platform, ...parts));
  const packageManager = async (
    candidates: string[],
    name: string,
    env: Record<string, string | undefined>,
  ): Promise<CodexUpdateInvocation | undefined> => {
    const tool = await findTool(params, candidates, name);
    if (!tool) return undefined;
    return { ...wrapWindowsShim(tool, words.slice(1), params.env), env };
  };
  switch (classification.installer) {
    case "homebrew": {
      // A brew from another prefix would check and upgrade a different install.
      if (!installRoot) return undefined;
      const file = joinFor(platform, installRoot, "bin", "brew");
      if (!await params.isExecutable(file)) return undefined;
      return {
        file,
        args: ["upgrade", words.includes("--cask") ? "--cask" : "--formula", "codex"],
        env: { HOMEBREW_NO_ENV_HINTS: "1", HOMEBREW_NO_COLOR: "1", NONINTERACTIVE: "1" },
      };
    }
    case "npm":
      // An npm from another Node would install into its own prefix and leave
      // this Codex where it is; the prefix pins the one PwrAgent launches.
      return await packageManager(
        installRoot ? (win ? at(installRoot, "npm") : at(installRoot, "bin", "npm")) : [],
        "npm",
        installRoot ? { npm_config_prefix: installRoot } : {},
      );
    case "pnpm":
      return await packageManager(
        installRoot ? at(installRoot, "pnpm") : [],
        "pnpm",
        installRoot ? { PNPM_HOME: installRoot } : {},
      );
    case "bun":
      return await packageManager(
        installRoot ? at(installRoot, "bin", "bun") : [],
        "bun",
        installRoot ? { BUN_INSTALL: installRoot } : {},
      );
    case "standalone":
      return await standaloneInvocation(params);
    default:
      return undefined;
  }
}

async function standaloneInvocation(
  params: ToolLookup & { classification: CodexInstallerClassification; command: string },
): Promise<CodexUpdateInvocation | undefined> {
  const { platform, classification } = params;
  // The installer finds the install through CODEX_HOME. PwrAgent's spawn
  // environment can carry an auth profile's home instead, so name the one
  // this Codex lives in, or clear it for the installer's default.
  const env: Record<string, string | undefined> = {
    CODEX_NON_INTERACTIVE: "1",
    CODEX_HOME: classification.installRoot,
  };
  const commandDirectory = /[\\/]/u.test(params.command)
    ? dirnameFor(platform, params.command)
    : undefined;
  const commandIsLink = commandDirectory !== undefined
    && !/[\\/]packages[\\/]standalone[\\/]/u.test(params.command);
  if (platform === "win32") {
    if (commandIsLink) env.CODEX_INSTALL_DIR = commandDirectory;
    const systemRoot = Object.entries(params.env)
      .find(([key]) => key.toLowerCase() === "systemroot")?.[1];
    const powershell = await findTool(
      params,
      systemRoot
        ? [path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]
        : [],
      "powershell.exe",
    );
    if (!powershell) return undefined;
    return {
      file: powershell,
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `irm ${CODEX_STANDALONE_INSTALL_PS1_URL} | iex`,
      ],
      env,
    };
  }
  // The visible `codex` link is where the installer keeps it.
  if (commandIsLink) env.CODEX_INSTALL_DIR = commandDirectory;
  const shell = await findTool(params, ["/bin/sh"], "sh");
  const curl = await findTool(params, ["/usr/bin/curl"], "curl");
  if (!shell || !curl) return undefined;
  // Downloaded first so a failed download fails the run. Piped straight into
  // `sh`, it would hand the shell an empty script that exits 0.
  return {
    file: shell,
    args: [
      "-c",
      'script="$("$0" -fsSL "$1")" || exit $?; printf \'%s\\n\' "$script" | /bin/sh',
      curl,
      CODEX_STANDALONE_INSTALL_SH_URL,
    ],
    env,
  };
}

export type CodexUpdateProcessResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  outputTail: string;
  timedOut: boolean;
};

export type SpawnCodexUpdate = (
  file: string,
  args: string[],
  options: SpawnOptions,
) => ChildProcess;

/** Keep the last `limit` characters of everything the installer printed. */
export function appendOutputTail(tail: string, chunk: string, limit = OUTPUT_TAIL_CHARS): string {
  const next = tail + chunk;
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/**
 * Signal an installer and everything it started. The POSIX installer runs in
 * its own process group (`detached`), so the piped `sh`, curl, and git go with
 * it; on Windows `taskkill /T` walks the tree, since killing the process only
 * ends cmd.exe or PowerShell.
 */
export function signalCodexUpdateTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform,
): void {
  if (child.pid !== undefined) {
    try {
      if (platform === "win32") {
        spawnProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        }).once("error", () => child.kill(signal));
      } else {
        process.kill(-child.pid, signal);
      }
      return;
    } catch {
      // The group is gone, or taskkill could not start; signal the process.
    }
  }
  child.kill(signal);
}

export async function runCodexUpdateProcess(
  invocation: CodexUpdateInvocation,
  options: {
    env: NodeJS.ProcessEnv;
    spawn?: SpawnCodexUpdate;
    timeoutMs?: number;
    platform?: NodeJS.Platform;
    stdoutOnly?: boolean;
  },
): Promise<CodexUpdateProcessResult> {
  const platform = options.platform ?? process.platform;
  const env = buildPwrAgentChildProcessEnv(options.env, { NO_COLOR: "1" });
  for (const [key, value] of Object.entries(invocation.env)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const spawn = options.spawn ?? spawnProcess;
  return await new Promise((resolve) => {
    let outputTail = "";
    let timedOut = false;
    let settled = false;
    let killed = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: Omit<CodexUpdateProcessResult, "outputTail" | "timedOut">): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      // Update can be pressed again once this settles: nothing from a
      // timed-out run may still be installing then.
      if (timedOut && !killed) {
        killed = true;
        signalCodexUpdateTree(child, "SIGKILL", platform);
      }
      // A grandchild (the piped installer, curl, git) can hold the pipes
      // open after the process PwrAgent started has gone.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ ...result, outputTail, timedOut });
    };
    let child: ChildProcess;
    try {
      child = spawn(invocation.file, invocation.args, {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        // Its own process group, so a timeout can stop everything it starts.
        ...(platform === "win32" ? {} : { detached: true }),
        ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (error) {
      outputTail = error instanceof Error ? error.message : String(error);
      resolve({ exitCode: null, signal: null, outputTail, timedOut: false });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      signalCodexUpdateTree(child, "SIGTERM", platform);
      drainTimer = setTimeout(() => {
        killed = true;
        signalCodexUpdateTree(child, "SIGKILL", platform);
        // A process that survives SIGKILL is stuck in the kernel; end the run
        // anyway so Update can be retried.
        drainTimer = setTimeout(() => finish({ exitCode: null, signal: "SIGKILL" }), KILL_GRACE_MS);
      }, KILL_GRACE_MS);
    }, options.timeoutMs ?? CODEX_UPDATE_TIMEOUT_MS);
    const collect = (text: string): void => {
      outputTail = appendOutputTail(outputTail, text);
    };
    child.stdout?.setEncoding("utf8").on("data", collect);
    if (options.stdoutOnly) child.stderr?.resume();
    else child.stderr?.setEncoding("utf8").on("data", collect);
    child.once("error", (error) => {
      outputTail = appendOutputTail(outputTail, `${error.message}\n`);
      finish({ exitCode: null, signal: null });
    });
    child.once("exit", (exitCode, signal) => {
      // An installer that exits on its own did not time out, even if the
      // drain below runs past the deadline; its process group is gone.
      if (!timedOut) clearTimeout(timer);
      // 'close' also waits for every holder of the pipes; give the output a
      // moment to drain, then settle on the exit status regardless.
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = setTimeout(() => finish({ exitCode, signal }), OUTPUT_DRAIN_GRACE_MS);
    });
    child.once("close", (exitCode, signal) => finish({ exitCode, signal }));
  });
}

function readHomebrewAvailableVersion(output: string, cask: boolean): string | undefined {
  const body = JSON.parse(output) as { casks?: unknown; formulae?: unknown } | null;
  const packages = cask ? body?.casks : body?.formulae;
  if (!Array.isArray(packages)) return undefined;
  const entry = packages[0] as { current_version?: unknown; name?: unknown; pinned?: unknown } | null | undefined;
  if (!entry || entry.pinned || typeof entry.current_version !== "string"
      || typeof entry.name !== "string" || entry.name.split("/").at(-1) !== "codex") {
    return undefined;
  }
  // Homebrew can append a packaging revision or cask version components.
  return /^(\d+\.\d+\.\d+)(?:$|[_,])/u.exec(entry.current_version)?.[1];
}

function sameUpdateTarget(a: CodexUpdateTarget | undefined, b: CodexUpdateTarget): boolean {
  return a?.command === b.command
    && a.version === b.version
    && a.managedByPwrAgent === b.managedByPwrAgent
    && Boolean(a.openAiInstalledByPwrAgent) === Boolean(b.openAiInstalledByPwrAgent);
}

function sameUpdateTool(a: CodexUpdateInvocation | undefined, b: CodexUpdateInvocation): boolean {
  return a?.file === b.file
    && a.args.length === b.args.length
    && a.args.every((arg, index) => arg === b.args[index])
    && Object.keys(a.env).length === Object.keys(b.env).length
    && Object.entries(a.env).every(([key, value]) => Object.hasOwn(b.env, key) && b.env[key] === value);
}

const CODEX_UPDATE_CHANGED = "Codex changed while the update was starting. Check the offer and try again.";

export type CodexUserUpdateServiceOptions = {
  readTarget: () => Promise<CodexUpdateTarget | undefined>;
  resolvePath: (command: string) => Promise<string | undefined>;
  resolveEnv: () => Promise<NodeJS.ProcessEnv>;
  fetchLatestVersion: () => Promise<string | undefined>;
  /** Re-probe the updated command. A changed selection returns undefined. Probe failures reject. */
  refreshTargetVersion: (command: string) => Promise<string | undefined>;
  /** Start a new Codex app server; running turns finish on the old one. */
  restartCodex: () => Promise<void>;
  isExecutable: ToolLookup["isExecutable"];
  resolveOnPath: ToolLookup["resolveOnPath"];
  /** E2E and screenshot runs must not depend on what is published. */
  checksDisabled?: boolean;
  platform?: NodeJS.Platform;
  now?: () => number;
  spawn?: SpawnCodexUpdate;
  timeoutMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
};

/**
 * Keeps a stock Codex current: finds out whether a newer release exists,
 * and runs the installer's own update when PwrAgent recognizes it. One update
 * runs at a time per process. Its state lives in memory; a restart forgets a
 * finished run and asks the budgeted cache again.
 */
export class CodexUserUpdateService {
  private latestVersion?: string;
  private lastLatestAttemptAt?: number;
  private latestCheck?: Promise<void>;
  private homebrewCheck?: {
    key: string;
    checkedAt: number;
    version: Promise<string | undefined>;
  };
  private offer?: CodexUserUpdateOffer;
  private offerId?: string;
  /** The Codex the offer describes. */
  private offerTarget?: CodexUpdateTarget;
  private offerInvocation?: ResolvedCodexUpdateInvocation;
  /** Recomputes started, and the newest whose answer is the offer. */
  private offerAsks = 0;
  private offerAnswered = 0;
  private run?: CodexUserUpdateRun;
  private runCount = 0;
  private starting?: Promise<CodexUserUpdateState>;
  private recheckTimer?: ReturnType<typeof setTimeout>;
  private recheckAt?: number;
  private selectedInstallerIsHomebrew = false;
  private disposed = false;
  private readonly listeners = new Set<(state: CodexUserUpdateState) => void>();

  constructor(private readonly options: CodexUserUpdateServiceOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  snapshot(): CodexUserUpdateState {
    return {
      ...(this.offer ? { offer: this.offer } : {}),
      ...(this.offerId ? { offerId: this.offerId } : {}),
      ...(this.run ? { run: this.run } : {}),
    };
  }

  subscribe(listener: (state: CodexUserUpdateState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(): void {
    const state = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // A broken window must not stop an update.
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = undefined;
    this.listeners.clear();
  }

  /**
   * The current offer, recomputed from what PwrAgent launches now. Asks the
   * budgeted cache for the latest release when this process has not asked
   * for a while; the answer arrives as a published state.
   */
  async readState(): Promise<CodexUserUpdateState> {
    if (this.options.checksDisabled || this.disposed) return {};
    // A window opened later should not announce an update as if it just
    // happened. A failure or "nothing newer" stays: it still needs the operator.
    let changed = false;
    if (
      this.run?.phase === "succeeded"
      && this.now() - this.run.updatedAt > CODEX_SUCCESS_RESULT_TTL_MS
    ) {
      this.run = undefined;
      changed = true;
    }
    // One window's read must not leave the others showing an old offer.
    if (await this.recomputeOffer({ checkNpm: true }) || changed) this.publish();
    if (!this.latestCheck) this.scheduleRecheck();
    return this.snapshot();
  }

  /** Starts an npm check unless one is running or one ran recently. */
  private ensureLatestCheck(): void {
    const now = this.now();
    if (this.latestCheck) return;
    if (
      this.lastLatestAttemptAt !== undefined
      && now - this.lastLatestAttemptAt < CODEX_LATEST_RECHECK_INTERVAL_MS
    ) {
      return;
    }
    this.lastLatestAttemptAt = now;
    this.latestCheck = (async () => {
      try {
        const latest = await this.options.fetchLatestVersion();
        if (latest) this.latestVersion = latest;
        else this.lastLatestAttemptAt = undefined;
      } catch (error) {
        this.options.log?.("Codex latest release check failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        this.latestCheck = undefined;
      }
      if (await this.recomputeOffer()) this.publish();
      this.scheduleRecheck();
    })();
  }

  private scheduleRecheck(): void {
    if (this.disposed) return;
    // A deferred check (no cached answer yet) asks again sooner.
    const delay = this.lastLatestAttemptAt === undefined && !this.selectedInstallerIsHomebrew
      ? 15 * 60_000
      : CODEX_LATEST_RECHECK_INTERVAL_MS;
    const recheckAt = this.now() + delay;
    if (this.recheckTimer) {
      if (recheckAt >= (this.recheckAt ?? recheckAt)) return;
      clearTimeout(this.recheckTimer);
    }
    this.recheckAt = recheckAt;
    this.recheckTimer = setTimeout(() => {
      this.recheckTimer = undefined;
      if (this.disposed) return;
      void this.recomputeOffer({ checkNpm: true }).then((changed) => {
        if (changed) this.publish();
        if (!this.latestCheck) this.scheduleRecheck();
      });
    }, delay);
    this.recheckTimer.unref?.();
  }

  private async classifyTarget(target: CodexUpdateTarget): Promise<CodexInstallerClassification> {
    return classifyCodexInstaller({
      command: target.command,
      managedByPwrAgent: target.managedByPwrAgent,
      ...(target.openAiInstalledByPwrAgent ? { openAiInstalledByPwrAgent: true } : {}),
      platform: this.platform,
      ...(target.managedByPwrAgent ? {} : { resolvedPath: await this.options.resolvePath(target.command) }),
      ...(target.source ? { source: target.source } : {}),
    });
  }

  private async resolveInvocation(
    target: CodexUpdateTarget,
    classification: CodexInstallerClassification,
  ): Promise<ResolvedCodexUpdateInvocation | undefined> {
    if (!classification.upgradeCommand) return undefined;
    const processEnv = await this.options.resolveEnv();
    const invocation = await resolveCodexUpdateInvocation({
      classification,
      command: target.command,
      platform: this.platform,
      env: processEnv,
      isExecutable: this.options.isExecutable,
      resolveOnPath: this.options.resolveOnPath,
    });
    return invocation && { ...invocation, processEnv };
  }

  private readHomebrewVersion(
    target: CodexUpdateTarget,
    invocation: ResolvedCodexUpdateInvocation,
    refresh: boolean,
  ): Promise<string | undefined> {
    const cask = invocation.args.includes("--cask");
    const key = JSON.stringify([invocation.file, cask, target.command, target.version]);
    const now = this.now();
    const cached = this.homebrewCheck;
    if (!refresh && cached?.key === key && now - cached.checkedAt < CODEX_LATEST_RECHECK_INTERVAL_MS) {
      return cached.version;
    }
    const version = this.probeHomebrewVersion(invocation, cask).catch(() => undefined);
    this.homebrewCheck = { key, checkedAt: now, version };
    return version;
  }

  private async probeHomebrewVersion(
    invocation: ResolvedCodexUpdateInvocation,
    cask: boolean,
  ): Promise<string | undefined> {
    const result = await runCodexUpdateProcess({
      ...invocation,
      args: ["outdated", "--json=v2", cask ? "--cask" : "--formula", "codex"],
      env: {
        ...invocation.env,
        // Let brew refresh its API metadata without updating brew itself or its taps.
        HOMEBREW_NO_AUTO_UPDATE: "1",
        HOMEBREW_FORCE_API_AUTO_UPDATE: "1",
        HOMEBREW_NO_ANALYTICS: "1",
      },
    }, {
      env: invocation.processEnv,
      ...(this.options.spawn ? { spawn: this.options.spawn } : {}),
      platform: this.platform,
      timeoutMs: 15_000,
      stdoutOnly: true,
    });
    // With a named package, brew can exit 1 to signal that it found an update.
    if (result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1)) return undefined;
    return readHomebrewAvailableVersion(result.outputTail, cask);
  }

  /** Returns whether the offer changed. */
  private async recomputeOffer(options: { checkNpm?: boolean; refreshHomebrew?: boolean } = {}): Promise<boolean> {
    // Recomputes overlap (window reads, the background check, Update). One
    // that asked about Codex before another must not land after it and
    // restore the offer for a Codex that has since changed.
    this.offerAsks += 1;
    const ask = this.offerAsks;
    const target = await this.options.readTarget().catch(() => undefined);
    let next: CodexUserUpdateOffer | undefined;
    let invocation: ResolvedCodexUpdateInvocation | undefined;
    let checkingHomebrew = false;
    if (target) {
      const classification = await this.classifyTarget(target);
      checkingHomebrew = classification.installer === "homebrew";
      let latest = this.latestVersion;
      if (checkingHomebrew) {
        invocation = await this.resolveInvocation(target, classification).catch(() => undefined);
        latest = invocation
          ? await this.readHomebrewVersion(target, invocation, options.refreshHomebrew === true)
          : undefined;
      } else if (options.checkNpm) {
        this.ensureLatestCheck();
      }
      next = deriveCodexUserUpdateOffer({
        installedVersion: target.version,
        latestVersion: latest,
        installer: classification.installer,
        ...(classification.upgradeCommand ? { upgradeCommand: classification.upgradeCommand } : {}),
        runnable: invocation !== undefined,
      });
      if (next && !invocation && classification.upgradeCommand) {
        invocation = await this.resolveInvocation(target, classification).catch(() => undefined);
        next.canRunUpdate = invocation !== undefined && CODEX_RUNNABLE_UPDATE_INSTALLERS.has(next.installer);
      }
    }
    const sameInstall = target && invocation
      && sameUpdateTarget(this.offerTarget, target)
      && sameUpdateTool(this.offerInvocation, invocation);
    // Compare with the offer as it is now, not as it was before the awaits:
    // another window's read may have changed it meanwhile, and only a change
    // reported here reaches the windows that did not ask.
    const changed = JSON.stringify(next ?? null) !== JSON.stringify(this.offer ?? null);
    if (ask < this.offerAnswered) {
      // A later window read may have used the cache before this click's
      // probe started. Its offer cannot substitute for the probe's answer.
      if (options.refreshHomebrew && checkingHomebrew && (!next?.canRunUpdate || !sameInstall || changed)) {
        throw new Error(CODEX_UPDATE_CHANGED);
      }
      return false;
    }
    this.offerAnswered = ask;
    this.selectedInstallerIsHomebrew = checkingHomebrew;
    this.offerTarget = target;
    this.offerInvocation = invocation;
    const offerId = next?.canRunUpdate
      ? (!changed && sameInstall ? this.offerId : randomUUID())
      : undefined;
    const changedId = this.offerId !== offerId;
    this.offer = next;
    this.offerId = offerId;
    return changed || changedId;
  }

  private setRun(phase: CodexUserUpdatePhase, patch: Partial<CodexUserUpdateRun> = {}): void {
    if (!this.run) return;
    // Only a step that was running can be the one that failed.
    const failedPhase = phase === "failed" && CODEX_USER_UPDATE_ACTIVE_PHASES.has(this.run.phase)
      ? { failedPhase: this.run.phase }
      : {};
    this.run = { ...this.run, ...patch, ...failedPhase, phase, updatedAt: this.now() };
    this.publish();
  }

  /**
   * Run the update for the Codex PwrAgent launches. Resolves once the run has
   * started; progress and the outcome arrive as published states. Refuses
   * when nothing runnable is offered, rather than run anything else.
   */
  async startUpdate(offerId?: string): Promise<CodexUserUpdateState> {
    if (this.options.checksDisabled || this.disposed) {
      throw new Error("Codex updates are not available in this window.");
    }
    if (this.run && CODEX_USER_UPDATE_ACTIVE_PHASES.has(this.run.phase)) {
      return this.snapshot();
    }
    if (offerId !== undefined && offerId !== this.offerId) {
      throw new Error(CODEX_UPDATE_CHANGED);
    }
    // Two windows can press Update together; the second joins the first
    // rather than starting another installer while this one resolves its tool.
    this.starting ??= this.beginUpdate(offerId).finally(() => {
      this.starting = undefined;
    });
    return await this.starting;
  }

  private async beginUpdate(offerId: string | undefined): Promise<CodexUserUpdateState> {
    const requestedTarget = this.offer?.canRunUpdate ? this.offerTarget : undefined;
    const requestedInvocation = requestedTarget ? this.offerInvocation : undefined;
    // Codex may have changed since the last read, say updated outside
    // PwrAgent. Every window learns the new offer, even when that refuses
    // this run; otherwise they keep offering an update that is gone.
    if (await this.recomputeOffer({ refreshHomebrew: true })) this.publish();
    const offer = this.offer;
    // Run the Codex this offer describes, not whatever a second read returns.
    const target = this.offerTarget;
    const invocation = this.offerInvocation;
    if (!offer?.canRunUpdate || !target || !invocation) {
      throw new Error("PwrAgent cannot run an update for this Codex. Update it the way it was installed.");
    }
    if (
      this.disposed
      || (requestedTarget && (
        !sameUpdateTarget(requestedTarget, target)
        || !sameUpdateTool(requestedInvocation, invocation)
      ))
      || (offer.installer === "homebrew" && !await this.homebrewTargetIsCurrent(target, invocation))
      || (offerId !== undefined && offerId !== this.offerId)
    ) {
      throw new Error(CODEX_UPDATE_CHANGED);
    }
    const startedAt = this.now();
    this.runCount += 1;
    this.run = {
      id: this.runCount,
      phase: "updating",
      installer: offer.installer,
      fromVersion: offer.installedVersion,
      targetVersion: offer.latestVersion,
      ...(offer.upgradeCommand ? { upgradeCommand: offer.upgradeCommand } : {}),
      startedAt,
      updatedAt: startedAt,
    };
    this.publish();
    void this.executeRun(invocation, offer, target.command).catch((error) => {
      this.setRun("failed", { error: error instanceof Error ? error.message : String(error) });
    });
    return this.snapshot();
  }

  private async homebrewTargetIsCurrent(
    target: CodexUpdateTarget,
    invocation: CodexUpdateInvocation,
  ): Promise<boolean> {
    // Settings can change during a slow brew subprocess without another
    // window having read update state yet.
    const current = await this.options.readTarget().catch(() => undefined);
    if (!sameUpdateTarget(current, target)) return false;
    const classification = await this.classifyTarget(target);
    const tool = await this.resolveInvocation(target, classification).catch(() => undefined);
    return !this.disposed
      && sameUpdateTool(tool, invocation)
      && this.offer?.canRunUpdate === true
      && sameUpdateTarget(this.offerTarget, target)
      && sameUpdateTool(this.offerInvocation, invocation);
  }

  private async executeRun(
    invocation: ResolvedCodexUpdateInvocation,
    offer: CodexUserUpdateOffer,
    command: string,
  ): Promise<void> {
    const result = await runCodexUpdateProcess(invocation, {
      env: invocation.processEnv,
      ...(this.options.spawn ? { spawn: this.options.spawn } : {}),
      ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
      platform: this.platform,
    });
    if (result.exitCode !== 0) {
      this.options.log?.("Codex update failed", {
        installer: offer.installer,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
      });
      this.setRun("failed", {
        error: result.timedOut
          ? "The update took too long and was stopped."
          : result.exitCode === null
            ? `The update could not run${result.signal ? ` (${result.signal})` : ""}.`
            : `The update exited with code ${result.exitCode}.`,
        outputTail: result.outputTail,
      });
      return;
    }
    this.setRun("verifying");
    let version: string | undefined;
    try {
      version = await this.options.refreshTargetVersion(command);
    } catch (error) {
      this.setRun("failed", {
        error: error instanceof Error ? error.message : String(error),
        outputTail: result.outputTail,
      });
      if (await this.recomputeOffer()) this.publish();
      return;
    }
    const after = await this.options.readTarget();
    // Settings may have explicitly selected another Codex during the update.
    // Only the updated command moving forward counts.
    const sameCodex = after?.command === command;
    const toVersion = sameCodex ? parseCodexVersionCore(version)?.join(".") : undefined;
    const moved = toVersion !== undefined
      && toVersion !== offer.installedVersion
      && deriveCodexUserUpdateOffer({
        installedVersion: offer.installedVersion,
        latestVersion: toVersion,
        installer: offer.installer,
        runnable: false,
      }) !== undefined;
    if (!moved) {
      this.setRun("unchanged", {
        ...(toVersion ? { toVersion } : {}),
        outputTail: result.outputTail,
      });
      await this.recomputeOffer();
      this.publish();
      return;
    }
    this.setRun("restarting", { toVersion });
    await this.options.restartCodex();
    await this.recomputeOffer();
    this.setRun("succeeded", { toVersion });
  }
}
