import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import {
  compareOpenCodeVersions,
  type OpenCodeReleaseStatus,
  type OpenCodeRuntimeStatus,
} from "../../../../shared/opencode-setup";

/**
 * What the OpenCode Runtime row says in Settings.
 *
 * PwrAgent launches its managed `opencode` with
 * `OPENCODE_DISABLE_AUTOUPDATE=true` so OpenCode's built-in updater stays
 * quiet and PwrAgent handles updates from `opencode-ai` npm releases.
 * An update is offered when npm names a newer version than the managed
 * install, and never without a managed install (that state offers Install
 * instead).
 */
export type OpenCodeRuntimeView =
  | { kind: "loading" }
  | { kind: "unsupported" }
  | {
      kind: "not-installed";
      latestVersion?: string;
      checkedAt?: number;
      /** The OpenCode install discovery found outside PwrAgent's managed copy. */
      detectedVersion?: string;
    }
  | {
      kind: "installed";
      version: string;
      command: string;
      /** New threads launch this managed release. */
      inUse: boolean;
      /**
       * Why new threads do not run it: OpenCode is off, discovery has not
       * named an active command yet, or another install is active.
       */
      notInUseReason?: "disabled" | "unknown" | "other-install";
      latestVersion?: string;
      checkedAt?: number;
      updateAvailable: boolean;
    };

function sameCommandPath(left: string, right: string): boolean {
  if (left === right) return true;
  const looksWindows = /^[a-zA-Z]:[\\/]/.test(left) || /^[a-zA-Z]:[\\/]/.test(right)
    || left.includes("\\") || right.includes("\\");
  if (!looksWindows) return false;
  return left.replace(/\//g, "\\").toLowerCase() === right.replace(/\//g, "\\").toLowerCase();
}

export function opencodeRuntimeView(params: {
  runtime?: OpenCodeRuntimeStatus;
  release?: OpenCodeReleaseStatus;
  entry?: Partial<Pick<AcpAgentSettingsEntry, "activeCommand" | "enabled" | "installed" | "version">>;
}): OpenCodeRuntimeView {
  const { runtime, release, entry } = params;
  if (!runtime) return { kind: "loading" };
  if (runtime.status === "unsupported") return { kind: "unsupported" };
  const latest = release
    ? { latestVersion: release.latestVersion, checkedAt: release.checkedAt }
    : {};
  if (runtime.status !== "installed") {
    return {
      kind: "not-installed",
      ...latest,
      ...(entry?.installed && entry.version ? { detectedVersion: entry.version } : {}),
    };
  }
  const { command, version } = runtime.runtime;
  const notInUseReason = entry?.enabled === false
    ? "disabled" as const
    : !entry?.activeCommand
      ? "unknown" as const
      : sameCommandPath(entry.activeCommand, command) ? undefined : "other-install" as const;
  return {
    kind: "installed",
    version,
    command,
    inUse: notInUseReason === undefined,
    ...(notInUseReason ? { notInUseReason } : {}),
    ...latest,
    updateAvailable: release !== undefined
      && compareOpenCodeVersions(release.latestVersion, version) > 0,
  };
}
