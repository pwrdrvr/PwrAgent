export type OpenCodeRuntimeStatus =
  | { status: "unsupported" | "not-installed" }
  | { status: "installed"; runtime: { command: string; version: string } };

/** What OpenCode's npm release feed served when PwrAgent last asked. */
export type OpenCodeReleaseStatus = { latestVersion: string; checkedAt: number };

/**
 * Numeric comparison of two `MAJOR.MINOR.PATCH` OpenCode versions: negative
 * when `left` is older, positive when newer. The installer and every "update
 * available" decision share this one comparator.
 */
export function compareOpenCodeVersions(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = BigInt(leftParts[index] ?? "0") - BigInt(rightParts[index] ?? "0");
    if (difference !== 0n) return difference > 0n ? 1 : -1;
  }
  return 0;
}

export type OpenCodeSetupRequest =
  | { action: "read" | "install" | "install-guide" }
  /** Ask npm for the current OpenCode release. Without `force`, a recent
   *  check is reused. */
  | { action: "check-update"; force?: boolean };

export type OpenCodeSetupResult =
  | { ok: false; message: string }
  | {
      ok: true;
      runtime?: OpenCodeRuntimeStatus;
      /** Present after `check-update` on a platform PwrAgent can install on,
       *  unless update checks are turned off for this run. */
      release?: OpenCodeReleaseStatus;
    };
