import { stripVTControlCharacters } from "node:util";
import { findAcpPermissionModeConfigOption } from "@pwragent/shared/acp-permission-mode";
import type { BackendAcpRuntimeCapabilities } from "@pwragent/shared/contracts/backend";

export type AcpAgentCapabilities = {
  /** Grok's `_x.ai/rewind` extension: conversation only, no undo. */
  conversationRewind: boolean;
  liveWorkspaceHandoff: boolean;
  managedReview: boolean;
  steerTurn: boolean;
};

/** These runtimes can put the selected MCP schemas directly in every prompt. */
export function usesManagedAcpConnectionGateway(backend: string): boolean {
  return (
    backend === "acp:antigravity"
    || backend === "acp:gemini"
    || backend === "acp:kimi"
    || backend === "acp:opencode"
  );
}

const DEFAULT_ACP_AGENT_CAPABILITIES: AcpAgentCapabilities = {
  conversationRewind: false,
  liveWorkspaceHandoff: false,
  managedReview: false,
  steerTurn: false,
};

const ACP_AGENT_CAPABILITY_CATALOG: Record<string, AcpAgentCapabilities> = {
  antigravity: {
    conversationRewind: false,
    liveWorkspaceHandoff: false,
    managedReview: true,
    steerTurn: false,
  },
  gemini: {
    conversationRewind: false,
    liveWorkspaceHandoff: false,
    managedReview: false,
    steerTurn: false,
  },
  kimi: {
    conversationRewind: false,
    liveWorkspaceHandoff: false,
    managedReview: true,
    steerTurn: false,
  },
  grok: {
    conversationRewind: true,
    liveWorkspaceHandoff: false,
    managedReview: true,
    steerTurn: true,
  },
  qwen: {
    conversationRewind: false,
    liveWorkspaceHandoff: false,
    managedReview: false,
    steerTurn: false,
  },
  opencode: {
    conversationRewind: false,
    liveWorkspaceHandoff: false,
    managedReview: true,
    steerTurn: true,
  },
};

export function acpAgentCapabilitiesForRegistryId(
  registryId: string,
): AcpAgentCapabilities {
  return (
    ACP_AGENT_CAPABILITY_CATALOG[registryId] ?? DEFAULT_ACP_AGENT_CAPABILITIES
  );
}

const ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION = [1, 5, 0] as const;

/**
 * Antigravity (`agy acp`) 1.5.0+ steers a running turn via a concurrent
 * `session/prompt`; 1.4.x queues concurrent prompts instead.
 */
export function isAntigravitySteerableVersion(
  version: string | undefined,
): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!match) return false;
  const parsed = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  for (let index = 0; index < ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION.length; index += 1) {
    const diff = parsed[index]! - ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION[index]!;
    if (diff !== 0) return diff > 0;
  }
  return true;
}

/**
 * Minimum Official Grok Build CLI release required by PwrAgent so ACP
 * discovery does not fall back to planning-only `build`/`plan` mode catalogs.
 */
export const MINIMUM_GROK_CLI_VERSION = "1.0.70";

const GROK_CLI_MIN_VERSION = [1n, 0n, 70n] as const;
const SEMVER_NUMERIC_ID = /^(?:0|[1-9]\d*)$/;
const SEMVER_PRERELEASE_ALNUM_CHARS = /^[0-9A-Za-z-]+$/;
const SEMVER_PRERELEASE_HAS_NON_DIGIT = /[A-Za-z-]/;
const SEMVER_BUILD_ID = /^[0-9A-Za-z-]+$/;

function isValidSemverPrerelease(value: string): boolean {
  return value.split(".").every(
    (part) =>
      SEMVER_NUMERIC_ID.test(part)
      || (SEMVER_PRERELEASE_ALNUM_CHARS.test(part)
        && SEMVER_PRERELEASE_HAS_NON_DIGIT.test(part)),
  );
}

function isValidSemverBuildMetadata(value: string): boolean {
  return value.split(".").every((part) => SEMVER_BUILD_ID.test(part));
}

/**
 * Compare a Grok CLI version string against `MINIMUM_GROK_CLI_VERSION`.
 * Returns `undefined` when `version` is absent or cannot be parsed as a valid
 * SemVer `MAJOR.MINOR.PATCH` token (with optional leading `v`, strict SemVer
 * prerelease/build identifiers, or trailing probe metadata separated by
 * whitespace).
 *
 * Semver prerelease precedence applies: `1.0.70-alpha.1` is strictly below
 * `1.0.70` (`-1`), `1.0.71-alpha.1` is strictly above (`1`), and build metadata
 * (`1.0.70+build.1`) equals the floor (`0`).
 */
export function compareGrokCliVersionToMinimum(
  version: string | undefined,
): -1 | 0 | 1 | undefined {
  const trimmed = version?.trim();
  if (!trimmed) return undefined;
  const token = trimmed.split(/\s/, 1)[0] ?? "";
  const match =
    /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([^+]+))?(?:\+(.+))?$/.exec(
      token,
    );
  if (!match) return undefined;
  const prerelease = match[4];
  const buildMetadata = match[5];
  if (prerelease !== undefined && !isValidSemverPrerelease(prerelease)) {
    return undefined;
  }
  if (buildMetadata !== undefined && !isValidSemverBuildMetadata(buildMetadata)) {
    return undefined;
  }
  const parsed = [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)] as const;
  for (let index = 0; index < GROK_CLI_MIN_VERSION.length; index += 1) {
    const diff = parsed[index]! - GROK_CLI_MIN_VERSION[index]!;
    if (diff !== 0n) return diff > 0n ? 1 : -1;
  }
  return prerelease !== undefined ? -1 : 0;
}

const GROK_VERSION_LINE_PREFIX_RE =
  /^(?:(?:xai|spacexai)\s+)?(?:grok(?:-cli|-build)?(?:\.exe)?)(?:\s+(?:build|cli)){0,2}(?:(?:\s*,\s*|\s+)version)?(?:\s*:)?\s+/i;

const VERSION_LIKE_LEADING_TOKEN_RE = /^[vV]?\d+\.\d+/;

/**
 * Extract the complete version token from raw `grok --version` output without
 * lossy substring extraction. Strips ANSI/VT escape sequences and optional
 * leading Grok product/version prefixes, skips leading warning lines that do
 * not carry a version token, and returns the first whitespace-delimited token
 * so strict SemVer validation rejects malformed tokens like `1.0.70foo` or
 * `1.0.70.1` while preserving whitespace-separated probe metadata support.
 */
export function extractRawGrokCliVersionToken(
  output: string | undefined,
): string | undefined {
  if (output === undefined) return undefined;
  const lines = stripVTControlCharacters(output)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;

  let firstLineToken: string | undefined;
  for (const line of lines) {
    const stripped = line.replace(GROK_VERSION_LINE_PREFIX_RE, "");
    const token = stripped.split(/\s/, 1)[0]?.trim() ?? "";
    if (!token) continue;
    firstLineToken ??= token;
    if (
      compareGrokCliVersionToMinimum(token) !== undefined
      || VERSION_LIKE_LEADING_TOKEN_RE.test(token)
    ) {
      return token;
    }
  }
  return firstLineToken;
}

/**
 * Whether a Grok CLI version meets `MINIMUM_GROK_CLI_VERSION` (`1.0.70+`).
 */
export function isSupportedGrokCliVersion(
  version: string | undefined,
): boolean {
  const comparison = compareGrokCliVersionToMinimum(version);
  return comparison !== undefined && comparison >= 0;
}

/**
 * Whether discovered Grok runtime capabilities advertise a usable ACP
 * `permission_mode` selector (category `"mode"` with at least two distinct
 * non-empty choices).
 */
export function hasGrokPermissionModeConfigOption(
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  const option = findAcpPermissionModeConfigOption(runtimeCapabilities);
  if (!option) return false;
  const distinctValues = new Set(
    option.values
      .map((entry) => entry.value.trim())
      .filter((value) => value.length > 0),
  );
  return distinctValues.size >= 2;
}

/**
 * Whether discovered Grok runtime capabilities advertise an unsupported mode
 * catalog — such as planning-only ACP `modes` (`build`/`plan`), a
 * non-`permission_mode` `"mode"` config option, or a degenerate
 * `permission_mode` config option with fewer than two distinct non-empty
 * choices.
 *
 * Official SpaceXAI Grok Build (`1.0.70+`, e.g. `1.0.122`) omits ACP `modes`
 * and `permission_mode` and uses PwrAgent's 3-slot CLI launch flags
 * (`--permission-mode default|auto`, `--always-approve`). That shape is
 * supported; any advertised mode selector without a usable `permission_mode`
 * is rejected so PwrAgent never falls back to a planning-only catalog.
 */
export function hasUnsupportedGrokModeCatalog(
  runtimeCapabilities: BackendAcpRuntimeCapabilities | undefined,
): boolean {
  if (!runtimeCapabilities || hasGrokPermissionModeConfigOption(runtimeCapabilities)) {
    return false;
  }
  const hasModeConfigOption =
    runtimeCapabilities.configOptions?.some(
      (option) => option.category === "mode",
    ) === true;
  const hasSessionModes =
    (runtimeCapabilities.modes?.availableModes.length ?? 0) > 0;
  return hasModeConfigOption || hasSessionModes;
}
