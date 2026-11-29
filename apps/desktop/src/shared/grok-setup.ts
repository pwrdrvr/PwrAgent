export type GrokRuntimeStatus =
  | { status: "unsupported" | "not-installed" }
  | { status: "installed"; runtime: { command: string; version: string } };

/** What SpaceXAI's npm release feed served when PwrAgent last asked. */
export type GrokReleaseStatus = { latestVersion: string; checkedAt: number };

/**
 * Numeric comparison of two `MAJOR.MINOR.PATCH` Grok versions: negative when
 * `left` is older, positive when newer. The installer and every "update
 * available" decision share this one comparator.
 */
export function compareGrokVersions(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = BigInt(leftParts[index] ?? "0") - BigInt(rightParts[index] ?? "0");
    if (difference !== 0n) return difference > 0n ? 1 : -1;
  }
  return 0;
}

export type GrokSetupRequest =
  | { action: "read" | "install" | "install-guide" }
  /** Ask npm for the current SpaceXAI Grok release. Without `force`, a recent
   *  check is reused. */
  | { action: "check-update"; force?: boolean };

export type GrokSetupResult =
  | { ok: false; message: string }
  | {
      ok: true;
      runtime?: GrokRuntimeStatus;
      /** Present after `check-update` on a platform PwrAgent can install on,
       *  unless update checks are turned off for this run. */
      release?: GrokReleaseStatus;
    };
