import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { FederationRouter } from "@pwragent/federation/federation-router";
import {
  OUTPOST_SELF_UPDATE_METHOD,
  type TriggerOutpostUpdateResponse,
} from "@pwragent/shared/contracts/federation";
import {
  compareOutpostVersions,
  isStrictOutpostSemver,
  isValidOutpostUpdateTargetVersion,
} from "@pwragent/shared/outpost-model-proxy";

const execFileAsync = promisify(execFile);

export type OutpostInstallEnvironment = {
  installKind: "docker" | "npm" | "unknown";
  selfUpdateSupported: boolean;
  installPrefix?: string;
  globalInstall?: boolean;
};

export type NpmInstallTarget = {
  installPrefix: string;
  globalInstall: boolean;
  nodeModulesDir: string;
  binDir?: string;
};

export function resolveNpmInstallTargetFromPath(
  scriptPath: string | undefined,
  existsSync: (target: string) => boolean = fs.existsSync,
): NpmInstallTarget | undefined {
  if (!scriptPath) return undefined;
  const isPosixAbsolute = scriptPath.startsWith("/") && !scriptPath.startsWith("//");
  const isWin32Path = /^[A-Za-z]:[\\/]/u.test(scriptPath) || scriptPath.includes("\\");
  const pathApi = isPosixAbsolute ? path.posix : isWin32Path ? path.win32 : path;
  const suffix = `${pathApi.sep}node_modules${pathApi.sep}pwragent`;
  const normalized = pathApi.resolve(scriptPath);
  const markerIndex = normalized.lastIndexOf(suffix);
  if (markerIndex <= 0) return undefined;
  const afterMarker = normalized.slice(markerIndex + suffix.length);
  if (afterMarker.length > 0 && !afterMarker.startsWith(pathApi.sep)) return undefined;
  const parentDir = normalized.slice(0, markerIndex);
  const nodeModulesDir = pathApi.join(parentDir, "node_modules");
  // Standard POSIX `npm install --global --prefix <prefix>` places packages under `<prefix>/lib/node_modules`
  // with no `<prefix>/lib/package.json` and CLI shims under `<prefix>/bin`.
  if (
    pathApi.basename(parentDir) === "lib"
    && pathApi.dirname(parentDir) !== parentDir
    && !existsSync(pathApi.join(parentDir, "package.json"))
  ) {
    const globalPrefix = pathApi.dirname(parentDir);
    return {
      installPrefix: globalPrefix,
      globalInstall: true,
      nodeModulesDir,
      binDir: pathApi.join(globalPrefix, "bin"),
    };
  }
  return {
    installPrefix: parentDir,
    globalInstall: false,
    nodeModulesDir,
  };
}

export function resolveNpmInstallPrefixFromPath(scriptPath: string | undefined): string | undefined {
  return resolveNpmInstallTargetFromPath(scriptPath)?.installPrefix;
}

export function detectOutpostInstallEnvironment(options?: {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  existsSync?: (target: string) => boolean;
  realpathSync?: (target: string) => string;
  isWritable?: (target: string) => boolean;
}): OutpostInstallEnvironment {
  const env = options?.env ?? process.env;
  const argv = options?.argv ?? process.argv;
  const exists = options?.existsSync ?? fs.existsSync;
  const realpath = options?.realpathSync ?? fs.realpathSync;
  const isWritable = options?.isWritable ?? ((target: string) => {
    try {
      fs.accessSync(target, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });

  const entryPath = argv[1];
  let resolvedEntryPath = entryPath;
  if (entryPath) {
    try {
      resolvedEntryPath = realpath(entryPath);
    } catch {
      resolvedEntryPath = entryPath;
    }
  }
  const isDocker = exists("/.dockerenv")
    || Boolean(env.container)
    || Boolean(entryPath && entryPath.startsWith("/opt/outpost-tools/"))
    || Boolean(resolvedEntryPath && resolvedEntryPath.startsWith("/opt/outpost-tools/"));
  if (isDocker) {
    return { installKind: "docker", selfUpdateSupported: false };
  }

  const target = resolveNpmInstallTargetFromPath(resolvedEntryPath, exists);
  if (!target) {
    return { installKind: "unknown", selfUpdateSupported: false };
  }

  // An update ends by exiting for a restart, so offer it only when something
  // will start the process again: a systemd service (which sets INVOCATION_ID)
  // or an operator who says their supervisor does. A hand-run Outpost would
  // otherwise install, exit and stay down.
  const supervised = env.PWRAGENT_OUTPOST_SELF_UPDATE === "on" || Boolean(env.INVOCATION_ID);
  if (env.PWRAGENT_OUTPOST_SELF_UPDATE === "off" || !supervised) {
    return {
      installKind: "npm",
      selfUpdateSupported: false,
      installPrefix: target.installPrefix,
      globalInstall: target.globalInstall,
    };
  }

  const writable = target.globalInstall
    ? isWritable(target.nodeModulesDir) && (!target.binDir || !exists(target.binDir) || isWritable(target.binDir))
    : isWritable(target.installPrefix) && isWritable(target.nodeModulesDir);
  return {
    installKind: "npm",
    selfUpdateSupported: writable,
    installPrefix: target.installPrefix,
    globalInstall: target.globalInstall,
  };
}

async function defaultRunNpmInstall(
  installPrefix: string,
  targetVersion: string,
  globalInstall = false,
): Promise<void> {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = globalInstall
    ? ["install", "--global", "--prefix", installPrefix, "--no-fund", `pwragent@${targetVersion}`]
    : ["install", "--prefix", installPrefix, "--omit=dev", "--no-fund", `pwragent@${targetVersion}`];
  await execFileAsync(
    npmBin,
    args,
    {
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  );
}

const VALID_OUTPOST_UPDATE_STATUSES = new Set<TriggerOutpostUpdateResponse["status"]>([
  "updated",
  "up_to_date",
  "unsupported",
  "failed",
]);

/**
 * Validate and sanitize an Outpost self-update RPC reply from a contained peer.
 * Derives user-facing text strictly on the host from validated status/versions so
 * a compromised or malfunctioning Outpost cannot crash the renderer or spoof UI text.
 */
/**
 * Host-owned copy for an update request that ended without a reply. An error
 * envelope from the Outpost carries its `code` and the Outpost's own text, so,
 * like a reply's message, that text is never shown; a local timeout or send
 * failure is described by what happened here.
 */
export function describeTriggerOutpostUpdateFailure(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
    return "The Outpost refused the update request. Check that it is enrolled on this host and try again.";
  }
  if (error instanceof Error && /timed out/iu.test(error.message)) {
    return "The Outpost didn't answer in time. It may still be installing; check its version once it reconnects.";
  }
  return "Could not reach the Outpost to start the update. Try again once it reconnects.";
}

export function normalizeTriggerOutpostUpdateReply(
  reply: unknown,
  fallback: { currentVersion?: string; targetVersion: string },
): TriggerOutpostUpdateResponse {
  const safeFallbackCurrent = fallback.currentVersion && isStrictOutpostSemver(fallback.currentVersion)
    ? fallback.currentVersion.trim()
    : undefined;
  const safeTarget = isValidOutpostUpdateTargetVersion(fallback.targetVersion)
    ? fallback.targetVersion.trim()
    : "latest";

  if (!reply || typeof reply !== "object" || Array.isArray(reply)) {
    return {
      status: "failed",
      ...(safeFallbackCurrent ? { currentVersion: safeFallbackCurrent } : {}),
      targetVersion: safeTarget,
      message: "Outpost returned an unexpected update response.",
    };
  }

  const raw = reply as Record<string, unknown>;
  const status = typeof raw.status === "string"
    && VALID_OUTPOST_UPDATE_STATUSES.has(raw.status as TriggerOutpostUpdateResponse["status"])
    ? raw.status as TriggerOutpostUpdateResponse["status"]
    : undefined;
  if (!status) {
    return {
      status: "failed",
      ...(safeFallbackCurrent ? { currentVersion: safeFallbackCurrent } : {}),
      targetVersion: safeTarget,
      message: "Outpost returned an unexpected update response.",
    };
  }

  const currentVersion = isStrictOutpostSemver(raw.currentVersion)
    ? raw.currentVersion.trim()
    : safeFallbackCurrent;
  const targetVersion = isValidOutpostUpdateTargetVersion(raw.targetVersion)
    ? raw.targetVersion.trim()
    : safeTarget;
  const restarting = status === "updated" && raw.restarting === true;

  let message: string;
  switch (status) {
    case "updated":
      message = restarting
        ? `Installed pwragent@${targetVersion}. Outpost is restarting now.`
        : `Installed pwragent@${targetVersion}.`;
      break;
    case "up_to_date":
      message = currentVersion
        ? `Outpost is already running v${currentVersion}.`
        : `Outpost is already running pwragent@${targetVersion}.`;
      break;
    case "unsupported":
      message = "This Outpost installation cannot self-update automatically; upgrade it on its host.";
      break;
    case "failed":
      message = `Outpost could not install pwragent@${targetVersion}. Check network access and npm permissions on the Outpost host.`;
      break;
  }

  return {
    status,
    ...(currentVersion ? { currentVersion } : {}),
    targetVersion,
    ...(restarting ? { restarting: true } : {}),
    message,
  };
}

export function registerOutpostSelfUpdate(
  router: FederationRouter,
  options: {
    pinnedGatewayOnOutpost: () => string | undefined;
    currentVersion: () => string | undefined;
    detectEnvironment?: () => OutpostInstallEnvironment;
    runNpmInstall?: (installPrefix: string, targetVersion: string, globalInstall?: boolean) => Promise<void>;
    requestRestart: () => void;
    restartDelayMs?: number;
  },
) {
  let updating = false;
  let restarting = false;

  async function update(origin: string, source: string | undefined, input: unknown): Promise<TriggerOutpostUpdateResponse> {
    const gateway = options.pinnedGatewayOnOutpost();
    if (!gateway || source !== gateway || origin !== gateway) {
      throw new Error("Only this Outpost's enrolled gateway can update this Outpost.");
    }

    const params = input && typeof input === "object"
      ? input as { targetVersion?: unknown }
      : {};
    const rawTarget = params.targetVersion === undefined ? "latest" : params.targetVersion;
    if (!isValidOutpostUpdateTargetVersion(rawTarget)) {
      return {
        status: "failed",
        currentVersion: options.currentVersion(),
        message: "Target version must be a valid semver string or 'latest'.",
      };
    }
    const targetVersion = rawTarget.trim();
    const currentVersion = options.currentVersion();
    if (
      targetVersion !== "latest"
      && currentVersion
      && compareOutpostVersions(currentVersion, targetVersion) === 0
    ) {
      return {
        status: "up_to_date",
        currentVersion,
        targetVersion,
        message: `Outpost is already running v${currentVersion}.`,
      };
    }

    const environment = (options.detectEnvironment ?? detectOutpostInstallEnvironment)();
    if (!environment.selfUpdateSupported || !environment.installPrefix) {
      return {
        status: "unsupported",
        currentVersion,
        targetVersion,
        message: environment.installKind === "docker"
          ? "Containerized Outposts cannot self-update in place; rebuild or pull the container image on the Docker host."
          : "This Outpost can't update itself: it needs a writable npm prefix and a service manager that restarts it.",
      };
    }

    if (restarting) {
      return {
        status: "failed",
        currentVersion,
        targetVersion,
        message: "Outpost is already restarting to apply an update.",
      };
    }

    if (updating) {
      return {
        status: "failed",
        currentVersion,
        targetVersion,
        message: "An Outpost update is already in progress.",
      };
    }

    updating = true;
    try {
      await (options.runNpmInstall ?? defaultRunNpmInstall)(
        environment.installPrefix,
        targetVersion,
        environment.globalInstall ?? false,
      );
      restarting = true;
      const delayMs = options.restartDelayMs ?? 500;
      const timer = setTimeout(() => {
        options.requestRestart();
      }, delayMs);
      timer.unref?.();
      return {
        status: "updated",
        currentVersion,
        targetVersion,
        restarting: true,
        message: `Installed pwragent@${targetVersion}. Outpost is restarting now.`,
      };
    } catch {
      return {
        status: "failed",
        currentVersion,
        targetVersion,
        message: `Could not install pwragent@${targetVersion}. Check network access and npm permissions on the Outpost host.`,
      };
    } finally {
      updating = false;
    }
  }
  router.registerHandler(OUTPOST_SELF_UPDATE_METHOD, (envelope, source) =>
    update(envelope.sourceInstanceId, source, envelope.params));
  return update;
}
