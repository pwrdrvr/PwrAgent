import type { BackendAcpDistributionKind } from "@pwragent/shared/contracts/backend";
import type {
  AcpAllowlistDecision,
  AcpRegistryAgent,
  AcpRegistryDistribution,
} from "./acp-registry-types.js";

export type AcpAgentAllowlistRule = {
  id: string;
  registryId: string;
  versions?: string[];
  distributionKinds?: BackendAcpDistributionKind[];
  allowedPackageNames?: string[];
  allowedArchiveHosts?: string[];
  allowUnverifiedBinary?: boolean;
  allowGplFamilyLicense?: boolean;
};

const BANNED_ACP_REGISTRY_IDS = new Set(["codex-acp", "claude-acp"]);

/**
 * The `local-*` rules are **decorative for the local-discovery path**
 * (mirroring how Gemini and Kimi are surfaced today). Locally-discovered
 * agents are installed by the user out-of-band — `discoverLocalAcpAgents`
 * probes the binary, builds an `AcpInstalledAgentRecord` with
 * `distributionKind: "local"`, and surfaces it to the renderer without
 * routing through {@link AcpAgentAllowlist.evaluate}. The allowlist's
 * `distributionSourceAllowed` helper also rejects any kind outside
 * `npx | uvx | binary`, so even if a registry payload for one of these
 * agents arrived tomorrow with `distributionKinds: ["local"]`, it would
 * be denied at the source check.
 *
 * The rule is retained for:
 *   1. Symmetry with the Kimi/Gemini precedent (their installed-agent
 *      records carry `allowlistRuleId: "local-<id>-cli"`).
 *   2. Forward-compat for future registry distributions of these CLIs —
 *      at that point each rule expands with `distributionKinds:
 *      ["binary", "npx", ...]` plus archive-host / package-name
 *      pinning.
 */
export const DEFAULT_ACP_AGENT_ALLOWLIST: AcpAgentAllowlistRule[] = [
  {
    id: "local-grok-cli",
    registryId: "grok",
    distributionKinds: ["local"],
  },
  {
    id: "local-qwen-code-cli",
    registryId: "qwen",
    distributionKinds: ["local"],
  },
  {
    id: "local-opencode-cli",
    registryId: "opencode",
    distributionKinds: ["local"],
  },
  {
    id: "registry-opencode",
    registryId: "opencode",
    distributionKinds: ["binary", "npx"],
    allowedPackageNames: ["opencode-ai", "@opencode-ai/cli"],
    allowedArchiveHosts: ["github.com", "objects.githubusercontent.com"],
  },
  {
    id: "registry-cursor",
    registryId: "cursor",
    distributionKinds: ["binary", "npx"],
    allowedPackageNames: ["@cursor/acp", "cursor-agent"],
    allowedArchiveHosts: ["github.com", "downloads.cursor.com"],
  },
  {
    id: "registry-github-copilot-cli",
    registryId: "github-copilot-cli",
    distributionKinds: ["npx", "binary"],
    allowedPackageNames: ["@github/copilot", "@github/copilot-cli"],
    allowedArchiveHosts: ["github.com", "objects.githubusercontent.com"],
  },
  {
    id: "registry-kiro",
    registryId: "kiro",
    distributionKinds: ["binary", "npx"],
    allowedPackageNames: ["@kiro/cli", "kiro-cli"],
    allowedArchiveHosts: ["github.com", "desktop-release.q.us-east-1.amazonaws.com"],
  },
  {
    id: "registry-hermes",
    registryId: "hermes",
    distributionKinds: ["uvx", "binary"],
    allowedPackageNames: ["hermes-agent"],
    allowedArchiveHosts: ["github.com", "objects.githubusercontent.com"],
  },
];

export class AcpAgentAllowlist {
  constructor(private readonly rules: AcpAgentAllowlistRule[]) {}

  evaluate(agent: AcpRegistryAgent): AcpAllowlistDecision {
    if (isBannedAcpRegistryId(agent.id)) {
      return { allowed: false, reason: "banned" };
    }

    const matchingRules = this.rules.filter((rule) => rule.registryId === agent.id);
    if (matchingRules.length === 0) {
      return { allowed: false, reason: "not-allowlisted" };
    }

    for (const rule of matchingRules) {
      const denial = evaluateRule(rule, agent);
      if (!denial) {
        return {
          allowed: true,
          ruleId: rule.id,
          unverifiedBinaryAllowed: rule.allowUnverifiedBinary === true,
        };
      }
    }

    return { allowed: false, reason: "allowlist-rule-mismatch" };
  }

  evaluateDistribution(
    agent: AcpRegistryAgent,
    distribution: AcpRegistryDistribution,
  ): AcpAllowlistDecision {
    if (isBannedAcpRegistryId(agent.id)) {
      return { allowed: false, reason: "banned" };
    }

    const matchingRules = this.rules.filter((rule) => rule.registryId === agent.id);
    if (matchingRules.length === 0) {
      return { allowed: false, reason: "not-allowlisted" };
    }

    for (const rule of matchingRules) {
      const denial = evaluateDistributionRule(rule, agent, distribution);
      if (!denial) {
        return {
          allowed: true,
          ruleId: rule.id,
          unverifiedBinaryAllowed: rule.allowUnverifiedBinary === true,
        };
      }
    }

    return { allowed: false, reason: "allowlist-rule-mismatch" };
  }
}

export const defaultAcpAgentAllowlist = new AcpAgentAllowlist(
  DEFAULT_ACP_AGENT_ALLOWLIST,
);

export function isBannedAcpRegistryId(registryId: string): boolean {
  // Codex and Claude have first-class backends. Their ACP adapters must not
  // appear as duplicates, including records persisted by older builds.
  return BANNED_ACP_REGISTRY_IDS.has(registryId);
}

function evaluateRule(
  rule: AcpAgentAllowlistRule,
  agent: AcpRegistryAgent,
): string | undefined {
  if (rule.versions && (!agent.version || !rule.versions.includes(agent.version))) {
    return "version-not-allowed";
  }

  if (isGplFamilyLicense(agent.license) && !rule.allowGplFamilyLicense) {
    return "license-not-allowed";
  }

  let distributionDeniedBySource = false;
  for (const distribution of agent.distributions) {
    const denial = evaluateDistributionRule(rule, agent, distribution, {
      skipAgentChecks: true,
    });
    if (!denial) {
      return undefined;
    }
    if (denial === "distribution-source-not-allowed") {
      distributionDeniedBySource = true;
    }
  }

  return distributionDeniedBySource
    ? "distribution-source-not-allowed"
    : "distribution-not-allowed";
}

function evaluateDistributionRule(
  rule: AcpAgentAllowlistRule,
  agent: AcpRegistryAgent,
  distribution: AcpRegistryDistribution,
  options: { skipAgentChecks?: boolean } = {},
): string | undefined {
  if (
    !options.skipAgentChecks &&
    rule.versions &&
    (!agent.version || !rule.versions.includes(agent.version))
  ) {
    return "version-not-allowed";
  }

  if (
    !options.skipAgentChecks &&
    isGplFamilyLicense(agent.license) &&
    !rule.allowGplFamilyLicense
  ) {
    return "license-not-allowed";
  }

  if (!distributionAllowedByKind(rule, distribution)) {
    return "distribution-not-allowed";
  }

  if (!distributionSourceAllowed(rule, distribution)) {
    return "distribution-source-not-allowed";
  }

  return undefined;
}

function distributionAllowedByKind(
  rule: AcpAgentAllowlistRule,
  distribution: AcpRegistryDistribution,
): boolean {
  return (
    !rule.distributionKinds ||
    rule.distributionKinds.includes(distribution.kind)
  );
}

function distributionSourceAllowed(
  rule: AcpAgentAllowlistRule,
  distribution: AcpRegistryDistribution,
): boolean {
  if (distribution.kind === "npx" || distribution.kind === "uvx") {
    return (
      !rule.allowedPackageNames
      || rule.allowedPackageNames.some((allowed) =>
        matchesAllowedPackageName(distribution.packageName, allowed),
      )
    );
  }

  if (distribution.kind !== "binary") {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(distribution.archiveUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }

  if (!rule.allowedArchiveHosts) {
    return true;
  }

  return rule.allowedArchiveHosts.includes(parsed.host);
}

/**
 * Match either an exact package specifier (`@scope/pkg@1.2.3`) or a versionless
 * package name (`@scope/pkg` matching `@scope/pkg` or `@scope/pkg@1.2.3` /
 * `pkg==1.2.3`).
 */
function matchesAllowedPackageName(packageName: string, allowed: string): boolean {
  if (packageName === allowed) {
    return true;
  }
  const hasExplicitVersion =
    allowed.includes("==")
    || (allowed.startsWith("@")
      ? allowed.indexOf("@", 1) !== -1
      : allowed.includes("@"));
  if (hasExplicitVersion) {
    return false;
  }
  return packageName.startsWith(`${allowed}@`) || packageName.startsWith(`${allowed}==`);
}

function isGplFamilyLicense(license: string | undefined): boolean {
  return /\b(?:GPL|AGPL|LGPL)(?:v\d|\b)/i.test(license ?? "");
}
