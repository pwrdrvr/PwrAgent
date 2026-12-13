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
  isValidOutpostUpdateTargetVersion,
} from "@pwragent/shared/outpost-model-proxy";

const execFileAsync = promisify(execFile);

export type OutpostInstallEnvironment = {
  installKind: "docker" | "npm" | "unknown";
  selfUpdateSupported: boolean;
  installPrefix?: string;
};

const NODE_MODULES_PWRAGENT_SUFFIX = `${path.sep}node_modules${path.sep}pwragent`;

export function resolveNpmInstallPrefixFromPath(scriptPath: string | undefined): string | undefined {
  if (!scriptPath) return undefined;
  const normalized = path.resolve(scriptPath);
  const markerIndex = normalized.lastIndexOf(NODE_MODULES_PWRAGENT_SUFFIX);
  if (markerIndex <= 0) return undefined;
  const afterMarker = normalized.slice(markerIndex + NODE_MODULES_PWRAGENT_SUFFIX.length);
  if (afterMarker.length > 0 && !afterMarker.startsWith(path.sep)) return undefined;
  return normalized.slice(0, markerIndex);
}

export function detectOutpostInstallEnvironment(options?: {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  existsSync?: (target: string) => boolean;
  isWritable?: (target: string) => boolean;
}): OutpostInstallEnvironment {
  const env = options?.env ?? process.env;
  const argv = options?.argv ?? process.argv;
  const exists = options?.existsSync ?? fs.existsSync;
  const isWritable = options?.isWritable ?? ((target: string) => {
    try {
      fs.accessSync(target, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  });

  const entryPath = argv[1];
  const isDocker = exists("/.dockerenv")
    || Boolean(env.container)
    || Boolean(entryPath && entryPath.startsWith("/opt/outpost-tools/"));
  if (isDocker) {
    return { installKind: "docker", selfUpdateSupported: false };
  }

  const installPrefix = resolveNpmInstallPrefixFromPath(entryPath);
  if (!installPrefix) {
    return { installKind: "unknown", selfUpdateSupported: false };
  }

  if (env.PWRAGENT_OUTPOST_SELF_UPDATE === "off") {
    return { installKind: "npm", selfUpdateSupported: false, installPrefix };
  }

  const nodeModulesDir = path.join(installPrefix, "node_modules");
  const writable = isWritable(installPrefix) && isWritable(nodeModulesDir);
  return {
    installKind: "npm",
    selfUpdateSupported: writable,
    installPrefix,
  };
}

async function defaultRunNpmInstall(installPrefix: string, targetVersion: string): Promise<void> {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  await execFileAsync(
    npmBin,
    ["install", "--prefix", installPrefix, "--omit=dev", "--no-fund", `pwragent@${targetVersion}`],
    {
      timeout: 120_000,
      maxBuffer: 1024 * 1024,
    },
  );
}

export function registerOutpostSelfUpdate(
  router: FederationRouter,
  options: {
    pinnedGatewayOnOutpost: () => string | undefined;
    currentVersion: () => string | undefined;
    detectEnvironment?: () => OutpostInstallEnvironment;
    runNpmInstall?: (installPrefix: string, targetVersion: string) => Promise<void>;
    requestRestart: () => void;
    restartDelayMs?: number;
  },
): void {
  let updating = false;

  router.registerHandler(OUTPOST_SELF_UPDATE_METHOD, async (envelope, source): Promise<TriggerOutpostUpdateResponse> => {
    const gateway = options.pinnedGatewayOnOutpost();
    if (!gateway || source !== gateway || envelope.sourceInstanceId !== gateway) {
      throw new Error("Only this Outpost's enrolled gateway can update this Outpost.");
    }

    const params = envelope.params && typeof envelope.params === "object"
      ? envelope.params as { targetVersion?: unknown }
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
          : "This Outpost installation is not writable for automatic npm self-update.",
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
      await (options.runNpmInstall ?? defaultRunNpmInstall)(environment.installPrefix, targetVersion);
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
  });
}
