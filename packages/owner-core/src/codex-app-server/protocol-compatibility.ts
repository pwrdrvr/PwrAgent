import type { DynamicToolSpec } from "@pwrdrvr/codex-app-server-protocol/v2";

const PERSIST_EXTENDED_HISTORY_REMOVED_VERSION = [0, 137, 0] as const;
const NAMESPACED_DYNAMIC_TOOLS_MIN_VERSION = [0, 141, 0] as const;
const ON_FAILURE_APPROVAL_REMOVED_VERSION = [0, 143, 0] as const;
const GENERATED_MODEL_LIST_MIN_VERSION = [0, 144, 0] as const;
const THREAD_SCOPED_MCP_STATUS_MIN_VERSION = [0, 144, 0] as const;
const THREAD_REVERT_MIN_VERSION = [0, 153, 0] as const;
const THREAD_FORK_LAST_TURN_MIN_VERSION = [0, 144, 0] as const;
const THREAD_FORK_BEFORE_TURN_MIN_VERSION = [0, 159, 2] as const;

export type CodexProtocolCompatibility = {
  supportsPersistentEffort: boolean;
  /** `turn/start` takes `cyberAccessProgram`. An older Codex ignores the field and runs without it. */
  supportsCyberAccessProgram: boolean;
  supportsAnswerModeration: boolean;
  supportsAutoReview: boolean;
  dynamicToolFormat: "flat" | "namespaced";
  includePersistExtendedHistory: boolean;
  supportsOnFailureApprovalPolicy: boolean;
  supportsThreadScopedMcpServerStatus: boolean;
  supportsThreadSkillExclusions: boolean;
  supportsThreadRevert: boolean;
  /** `thread/fork` takes `lastTurnId`, ending the fork at that turn. */
  supportsThreadForkLastTurn: boolean;
  /** `thread/fork` takes `beforeTurnId`, ending the fork before that turn. */
  supportsThreadForkBeforeTurn: boolean;
  supportsThreadGoals: boolean;
  supportsTurnAncestry: boolean;
  supportsDeferredCommandOutput: boolean;
};

type ModernDynamicToolFunction = Extract<
  DynamicToolSpec,
  { type: "function" }
>;

export type LegacyDynamicToolSpec = Omit<
  ModernDynamicToolFunction,
  "type"
> & {
  namespace?: string;
};

export type CompatibleDynamicToolSpec =
  | DynamicToolSpec
  | LegacyDynamicToolSpec;

export type GranularApprovalPolicy = {
  granular: {
    sandbox_approval: boolean;
    rules: boolean;
    skill_approval: boolean;
    request_permissions: boolean;
    mcp_elicitations: boolean;
  };
};

export type CompatibleApprovalPolicy =
  | "untrusted"
  | "on-failure"
  | "on-request"
  | "never"
  | GranularApprovalPolicy;

/**
 * These experimental App Server contracts changed independently between the
 * package's 0.135.0 and 0.144.0 snapshots:
 * - 0.137.0 removed the deprecated `persistExtendedHistory` thread parameter.
 * - 0.141.0 changed dynamic tools to function/namespace discriminated specs.
 * - 0.143.0 removed the `on-failure` approval policy.
 * - 0.144.0 made MCP status inventory thread-scoped.
 * - `thread/revert` arrived after 0.144.0; 0.153.0 is the oldest tested
 *   release that has it.
 * - `thread/fork` `lastTurnId` is in the 0.144.0 snapshot; `beforeTurnId`
 *   arrived after it, and 0.159.2 is the oldest snapshot that has it.
 *
 * Missing or unparseable versions stay on the legacy shape. That preserves
 * the contract PwrAgent used before this migration instead of assuming that
 * an unidentified local App Server understands newer experimental fields.
 */
export function resolveCodexProtocolCompatibility(
  serverVersion?: string,
): CodexProtocolCompatibility {
  const version = parseSemanticVersion(serverVersion);
  const isAtLeast = (minimum: readonly [number, number, number]): boolean =>
    version !== undefined && compareSemanticVersions(version, minimum) >= 0;

  return {
    supportsPersistentEffort: isAtLeast([0, 151, 0]),
    // Only a version known to predate the field is certain to drop it.
    supportsCyberAccessProgram: version === undefined || isAtLeast([0, 151, 0]),
    supportsAnswerModeration: isAtLeast([0, 174, 0]),
    // Conservative floor: the tested protocol supports live reviewer updates.
    supportsAutoReview: isAtLeast([0, 153, 0]),
    dynamicToolFormat: isAtLeast(NAMESPACED_DYNAMIC_TOOLS_MIN_VERSION)
      ? "namespaced"
      : "flat",
    includePersistExtendedHistory:
      !isAtLeast(PERSIST_EXTENDED_HISTORY_REMOVED_VERSION),
    supportsOnFailureApprovalPolicy:
      !isAtLeast(ON_FAILURE_APPROVAL_REMOVED_VERSION),
    supportsThreadScopedMcpServerStatus:
      isAtLeast(THREAD_SCOPED_MCP_STATUS_MIN_VERSION),
    supportsThreadRevert: isAtLeast(THREAD_REVERT_MIN_VERSION),
    supportsThreadForkLastTurn: isAtLeast(THREAD_FORK_LAST_TURN_MIN_VERSION),
    supportsThreadForkBeforeTurn: isAtLeast(THREAD_FORK_BEFORE_TURN_MIN_VERSION),
    supportsThreadSkillExclusions: isAtLeast([0, 164, 0]),
    supportsThreadGoals: isAtLeast([0, 164, 0]),
    supportsTurnAncestry: isAtLeast([0, 164, 0]),
    supportsDeferredCommandOutput: isAtLeast([0, 174, 0]),
  };
}

/**
 * The App Server's own version, read out of the `userAgent` it reports from
 * `initialize`. That string is shaped `<client name>/<server version> (<os>;
 * <arch>) …`, so the version follows the LAST slash of the leading token — a
 * client name may itself contain one, a version never does — and it is taken
 * *whole*, prerelease suffix included: `0.149.0-pwragent.2` is what
 * distinguishes a PwrAgent Codex build from OpenAI's 0.149.0 release, and
 * truncating it to a bare `x.y.z` would describe one as the other.
 *
 * The running server is the authority on its own version. Executable
 * discovery's `codex --version` answers a different question — what a fresh
 * launch would pick — and the two disagree while a managed runtime switch is
 * pending.
 */
export function codexVersionFromUserAgent(
  userAgent?: string,
): string | undefined {
  const token = userAgent?.trim().split(/\s+/, 1)[0];
  const version = token?.slice(token.lastIndexOf("/") + 1);
  return token?.includes("/") && version && /^\d+\.\d+\.\d+/.test(version)
    ? version
    : undefined;
}

/** The published review/start schema dropped detached delivery in 0.166.0-alpha.6. */
export function requiresInlineCodexReview(userAgent?: string): boolean {
  const release = codexVersionFromUserAgent(userAgent);
  const version = parseSemanticVersion(release);
  if (!release || !version) return false;
  const alpha = /^0\.166\.0-alpha\.(\d+)(?:$|[.+-])/u.exec(release);
  if (alpha) return Number(alpha[1]) >= 6;
  return compareSemanticVersions(version, [0, 166, 0]) >= 0;
}

/** 0.171.0 is the first release schema with indexed thread ID filters. */
export function supportsCodexThreadListIdFilter(userAgent?: string): boolean {
  const release = codexVersionFromUserAgent(userAgent);
  if (!release || !/^\d+\.\d+\.\d+(?:-pwragent\.\d+)?(?:\+[\w.-]+)?$/u.test(release)) return false;
  const version = parseSemanticVersion(release);
  return version !== undefined && compareSemanticVersions(version, [0, 171, 0]) >= 0;
}

export function usesGeneratedCodexModelListResponse(
  serverVersion?: string,
): boolean {
  const version = parseSemanticVersion(serverVersion);
  return Boolean(
    version
    && compareSemanticVersions(version, GENERATED_MODEL_LIST_MIN_VERSION) >= 0,
  );
}

export function serializeCompatibleDynamicTools(
  tools: DynamicToolSpec[],
  compatibility: CodexProtocolCompatibility,
): CompatibleDynamicToolSpec[] {
  if (compatibility.dynamicToolFormat === "namespaced") {
    return tools;
  }

  return tools.flatMap((spec): LegacyDynamicToolSpec[] => {
    if (spec.type === "namespace") {
      return spec.tools.map(({ type: _type, ...tool }) => ({
        namespace: spec.name,
        ...tool,
      }));
    }

    const { type: _type, ...tool } = spec;
    return [tool];
  });
}

export function isGranularApprovalPolicy(value: unknown): value is GranularApprovalPolicy {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const granular = (value as Record<string, unknown>).granular;
  if (!granular || typeof granular !== "object" || Array.isArray(granular)) {
    return false;
  }
  const record = granular as Record<string, unknown>;
  return (
    typeof record.sandbox_approval === "boolean"
    && typeof record.rules === "boolean"
    && typeof record.skill_approval === "boolean"
    && typeof record.request_permissions === "boolean"
    && typeof record.mcp_elicitations === "boolean"
  );
}

export function normalizeCompatibleApprovalPolicy(
  value: string | GranularApprovalPolicy | undefined,
  compatibility: CodexProtocolCompatibility,
): CompatibleApprovalPolicy | undefined {
  if (isGranularApprovalPolicy(value)) {
    return {
      granular: {
        sandbox_approval: value.granular.sandbox_approval,
        rules: value.granular.rules,
        skill_approval: value.granular.skill_approval,
        request_permissions: value.granular.request_permissions,
        mcp_elicitations: value.granular.mcp_elicitations,
      },
    };
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  if (normalized === "on-failure") {
    // New App Servers no longer accept on-failure. Preserve the old value for
    // old servers and choose the safer interactive policy for modern servers.
    return compatibility.supportsOnFailureApprovalPolicy
      ? normalized
      : "on-request";
  }
  if (
    normalized === "untrusted" ||
    normalized === "on-request" ||
    normalized === "never"
  ) {
    return normalized;
  }
  return undefined;
}

function parseSemanticVersion(
  value?: string,
): readonly [number, number, number] | undefined {
  const match = value?.match(/(?:^|[^\d])(\d+)\.(\d+)\.(\d+)(?:[^\d]|$)/);
  if (!match) {
    return undefined;
  }
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

function compareSemanticVersions(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < left.length; index += 1) {
    const difference = left[index] - right[index];
    if (difference !== 0) {
      return difference;
    }
  }
  return 0;
}
