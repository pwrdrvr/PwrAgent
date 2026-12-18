export type OpenCodeRuntimeStatus =
  | { status: "unsupported" | "not-installed" }
  | { status: "installed"; runtime: { command: string; version: string } };

/** What OpenCode's npm release feed served when PwrAgent last asked. */
export type OpenCodeReleaseStatus = { latestVersion: string; checkedAt: number };

function parseVersionSegment(segment: string | undefined): bigint {
  if (!segment) return 0n;
  const digits = /^\d+/.exec(segment)?.[0];
  return digits ? BigInt(digits) : 0n;
}

/**
 * Numeric comparison of two `MAJOR.MINOR.PATCH` OpenCode versions: negative
 * when `left` is older, positive when newer. The installer and every "update
 * available" decision share this one comparator.
 */
export function compareOpenCodeVersions(left: string, right: string): number {
  const normalizedLeft = left.trim().replace(/^v/i, "");
  const normalizedRight = right.trim().replace(/^v/i, "");
  const leftParts = normalizedLeft ? normalizedLeft.split(".") : [];
  const rightParts = normalizedRight ? normalizedRight.split(".") : [];
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const difference = parseVersionSegment(leftParts[index]) - parseVersionSegment(rightParts[index]);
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
