import { access, realpath } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AcpAgentUpdateStatus } from "@pwragent/shared/contracts/backend";
import type { GrokExternalUpdatePlan } from "../../shared/grok-setup";
import {
  runCodexUpdateProcess,
  wrapWindowsShim,
  type CodexUpdateInvocation,
  type CodexUpdateProcessResult,
} from "../codex-user-update.js";
import { checkGrokCliUpdate, isPwrAgentOwnedGrokRuntime } from "./grok-cli-update.js";
import type { AcpInstalledAgentRecord } from "./acp-registry-types.js";

/** `grok update` finishes in seconds; a stuck download must not hold the lock. */
export const GROK_CLI_UPDATE_TIMEOUT_MS = 5 * 60_000;

/** The npm package `grok update` installs through for an npm-installed CLI. */
const GROK_NPM_PACKAGE = "@xai-official/grok";

/** The vendor Grok CLI PwrAgent launches, when it is not a PwrAgent build. */
export type ExternalGrokTarget = {
  record: AcpInstalledAgentRecord;
  command: string;
};

export function externalGrokTarget(
  record: AcpInstalledAgentRecord | undefined,
): ExternalGrokTarget | undefined {
  if (!record || record.registryId !== "grok" || record.installStatus !== "installed") {
    return undefined;
  }
  // PwrAgent's own builds update through the verified release feed.
  if (isPwrAgentOwnedGrokRuntime(record)) return undefined;
  const command = record.activeCommand ?? record.launchDescriptor?.command;
  return command ? { record, command } : undefined;
}

export type GrokCliUpdateInvocationPlan = GrokExternalUpdatePlan & {
  invocation?: CodexUpdateInvocation;
};

/**
 * How to update the vendor Grok CLI at `command`, whose real file is
 * `realCommand`. Grok's own `grok update` replaces the install it runs from,
 * so it is the command for every install it owns: the x.ai install script and
 * an npm global. A package manager that owns the file (a Homebrew cask, mise,
 * Nix) would be left holding a stale copy beside a second one, so those stay
 * with their manager and PwrAgent only names the command.
 */
export async function planGrokCliUpdate(params: {
  command: string;
  realCommand: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  pathExists: (candidate: string) => Promise<boolean>;
}): Promise<GrokCliUpdateInvocationPlan> {
  const paths = params.platform === "win32" ? path.win32 : path.posix;
  // A bare name would run whichever Grok PATH finds first, past every
  // ownership check below.
  if (!paths.isAbsolute(params.command)) return { canRunUpdate: false };
  const normalized = [params.command, params.realCommand]
    .map((candidate) => candidate.replaceAll("\\", "/"));
  if (normalized.some((candidate) => candidate.includes("/nix/store/"))) {
    return { canRunUpdate: false, manager: "nix" };
  }
  // A mise shim is a link to the mise binary, which picks the tool; only the
  // launched path shows it.
  if (normalized.some((candidate) => /\/mise\/(?:installs|shims)\//u.test(candidate))) {
    // A backend install (`npm:@xai-official/grok`) lives under a mangled
    // directory that is not the tool's name; only a plain one can be named.
    const tool = normalized
      .map((candidate) => /\/mise\/installs\/([a-z0-9_.]+)\//u.exec(candidate)?.[1])
      .find((candidate) => candidate !== undefined);
    return { canRunUpdate: false, manager: "mise", upgradeCommand: tool ? `mise upgrade ${tool}` : "mise upgrade" };
  }
  const real = normalized[1] ?? "";
  const cask = /\/Caskroom\/([^/]+)\//u.exec(real)?.[1];
  if (cask) {
    return { canRunUpdate: false, manager: "homebrew", upgradeCommand: `brew upgrade --cask ${cask}` };
  }
  // A formula keg owns its files, except an npm global inside the `node`
  // keg, which npm (and so `grok update`) still owns.
  const formula = /\/Cellar\/([^/]+)\//u.exec(real)?.[1];
  if (formula && !real.includes("/node_modules/")) {
    return { canRunUpdate: false, manager: "homebrew", upgradeCommand: `brew upgrade ${formula}` };
  }
  // Scoop launches through a shim executable (not a link) that names its app.
  const scoopApp = /\/scoop\/apps\/([^/]+)\//iu.exec(real)?.[1]
    ?? (/\/scoop\/shims\//iu.test(normalized[0] ?? "")
      ? paths.basename(params.command).replace(/\.(?:exe|cmd|ps1)$/iu, "")
      : undefined);
  if (scoopApp) {
    return { canRunUpdate: false, manager: "scoop", upgradeCommand: `scoop update ${scoopApp}` };
  }

  // `grok update` installs under `$GROK_HOME`. A script install's
  // `<home>/bin/grok` links into `<home>/downloads` (on Windows it is a copy
  // beside it), and only the install script creates `downloads`; pin that
  // home so an inherited GROK_HOME cannot send the update elsewhere.
  const name = paths.basename(params.realCommand).toLowerCase();
  // Some other launcher (a version manager's shim, a wrapper) owns a file not
  // named for Grok, and `grok update` would install beside it.
  if (!name.startsWith("grok")) return { canRunUpdate: false };
  const installDir = paths.dirname(params.realCommand);
  const installDirName = paths.basename(installDir).toLowerCase();
  const home = paths.dirname(installDir);
  const scriptInstall = (installDirName === "downloads" && name.startsWith("grok-"))
    || (installDirName === "bin"
      && (/^grok-\d/u.test(name)
        || ((name === "grok" || name === "grok.exe")
          && await params.pathExists(paths.join(home, "downloads")))));
  const installedVersion = installDirName === "downloads"
    ? /^grok-(\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?)-(?:macos|linux|windows)-(?:aarch64|x86_64)(?:\.exe)?$/iu.exec(paths.basename(params.realCommand))?.[1]
    : undefined;
  return {
    canRunUpdate: true,
    ...(installedVersion ? { installedVersion } : {}),
    upgradeCommand: "grok update",
    invocation: {
      ...wrapWindowsShim(params.command, ["update"], params.env),
      env: {
        ...(scriptInstall ? { GROK_HOME: home } : {}),
        // npm 12 blocks the postinstall that moves the new binary in, yet
        // exits 0; allow it for Grok's package only.
        npm_config_allow_scripts: GROK_NPM_PACKAGE,
        // Inherited from an npx-launched parent, it outranks Grok's own record
        // of how it was installed and steers a script install to npm.
        npm_config_user_agent: undefined,
      },
    },
  };
}

export type GrokCliUserUpdateResult =
  | { ok: true; version: string; update: AcpAgentUpdateStatus }
  | { ok: false; message: string };

/**
 * Run `grok update` for the vendor CLI, then confirm with Grok's own check
 * that the install moved. The caller re-runs discovery and stores the status.
 */
export async function runGrokCliUserUpdate(params: {
  target: ExternalGrokTarget;
  plan: GrokCliUpdateInvocationPlan;
  env: NodeJS.ProcessEnv;
  run?: (
    invocation: CodexUpdateInvocation,
    env: NodeJS.ProcessEnv,
  ) => Promise<CodexUpdateProcessResult>;
  check?: typeof checkGrokCliUpdate;
}): Promise<GrokCliUserUpdateResult> {
  const { target, plan } = params;
  if (!plan.canRunUpdate || !plan.invocation) {
    return {
      ok: false,
      message: plan.upgradeCommand
        ? `PwrAgent does not update this Grok install. Run ${plan.upgradeCommand} instead.`
        : "PwrAgent does not update this Grok install. Update it with the tool that installed it.",
    };
  }
  const run = params.run ?? (async (invocation, env) =>
    await runCodexUpdateProcess(invocation, { env, timeoutMs: GROK_CLI_UPDATE_TIMEOUT_MS }));
  const result = await run(plan.invocation, params.env);
  if (result.timedOut || result.exitCode !== 0) {
    const lastLine = lastOutputLine(result.outputTail);
    const status = result.timedOut
      ? "timed out"
      : result.exitCode === null
        ? `stopped (${result.signal ?? "no exit code"})`
        : `exited with code ${result.exitCode}`;
    return {
      ok: false,
      message: `grok update ${status}.${lastLine ? ` ${lastLine}` : ""}`,
    };
  }
  // The version the offer was made against: the check's own reading when
  // there is one, since discovery may not have recorded a version.
  // A status recorded for another command describes another binary.
  const before = (target.record.updateCommand === target.command
    ? target.record.update?.currentVersion
    : undefined) ?? target.record.version;
  const check = params.check ?? checkGrokCliUpdate;
  const update = await check(target.command, {
    installedVersion: target.record.version,
  });
  if (update.status === "failed") {
    return {
      ok: false,
      message: `grok update finished, but Grok's version check failed: ${update.error ?? "unknown error"}`,
    };
  }
  // Still behind counts only when the version went up: a lower one means a
  // different Grok answered, not that this one updated.
  if (
    update.status === "available"
    && (before === undefined || !isNewerGrokVersion(update.currentVersion, before))
  ) {
    return {
      ok: false,
      message: `grok update finished, but Grok is still ${update.currentVersion}.`,
    };
  }
  return { ok: true, version: update.currentVersion, update };
}

/**
 * Whether `after` is a later Grok release than `before`. Alpha-channel
 * versions carry a prerelease tag (`1.0.97-alpha.2`), which the numeric
 * `compareGrokVersions` cannot parse; a release outranks its own prereleases.
 * A version this cannot read counts as newer only when it differs.
 */
export function isNewerGrokVersion(after: string, before: string): boolean {
  const parse = (version: string) => /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/u.exec(version.trim());
  const a = parse(after);
  const b = parse(before);
  if (!a || !b) return after !== before;
  for (const index of [1, 2, 3]) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference > 0;
  }
  const [aPre, bPre] = [a[4], b[4]];
  if (aPre === undefined || bPre === undefined) return aPre === undefined && bPre !== undefined;
  return aPre.localeCompare(bPre, "en", { numeric: true }) > 0;
}

function lastOutputLine(output: string): string | undefined {
  // Strip terminal escapes a CLI may print even with NO_COLOR.
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n|\r/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const last = lines.at(-1);
  return last && last.length > 240 ? `${last.slice(0, 239)}…` : last;
}

/** {@link planGrokCliUpdate} against this machine's filesystem. */
export async function planGrokCliUpdateOnDisk(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<GrokCliUpdateInvocationPlan> {
  return await planGrokCliUpdate({
    command,
    realCommand: await realpath(command).catch(() => command),
    platform,
    env,
    pathExists: async (candidate) => await access(candidate).then(() => true, () => false),
  });
}
