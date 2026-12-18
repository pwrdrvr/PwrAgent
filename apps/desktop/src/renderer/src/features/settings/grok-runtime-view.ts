import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import {
  compareGrokVersions,
  type GrokReleaseStatus,
  type GrokRuntimeStatus,
} from "../../../../shared/grok-setup";

/**
 * What the Grok Build Runtime row says, and what the startup notice keys on.
 *
 * PwrAgent launches its managed `grok` with `GROK_INSTALLER=pwragent` so
 * Grok's built-in updater stays quiet and PwrAgent handles updates from
 * SpaceXAI's `@xai-official/grok` npm releases. An update is offered when npm
 * names a newer version than the managed install, and never without a managed
 * install (that state offers Install instead).
 */
export type GrokRuntimeView =
  | { kind: "loading" }
  | { kind: "unsupported" }
  | {
      kind: "not-installed";
      latestVersion?: string;
      checkedAt?: number;
      /** The Grok Build discovery found outside PwrAgent's managed copy. */
      detectedVersion?: string;
    }
  | {
      kind: "installed";
      version: string;
      command: string;
      /** New threads launch this managed release. */
      inUse: boolean;
      /**
       * Why new threads do not run it: Grok Build is off, discovery has not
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

export function grokRuntimeView(params: {
  runtime?: GrokRuntimeStatus;
  release?: GrokReleaseStatus;
  entry?: Partial<Pick<AcpAgentSettingsEntry, "activeCommand" | "enabled" | "installed" | "version">>;
}): GrokRuntimeView {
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
      && compareGrokVersions(release.latestVersion, version) > 0,
  };
}

/**
 * The version a startup notice should offer, if any: only for a managed
 * install that new threads actually use, so an operator who picked their own
 * `grok` is not asked to update a copy they do not run.
 */
export function grokUpdateNoticeVersion(
  view: GrokRuntimeView,
  dismissedVersion?: string,
): string | undefined {
  if (
    view.kind !== "installed"
    || !view.inUse
    || !view.updateAvailable
    || !view.latestVersion
    || view.latestVersion === dismissedVersion
  ) {
    return undefined;
  }
  return view.latestVersion;
}
