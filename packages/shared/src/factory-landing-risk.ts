import { OPENAI_DECISIONS_MODEL } from "./openai-decisions";
import type { FactoryChangeSummary, FactoryEvidenceSnapshot } from "./factory-projection";

/**
 * Landing risk, after Warp's merge-risk rubric: five categories scored 1 (good)
 * to 3 (poor), weighted 1, 2, 2, 1.5 and 1 over a denominator of 7.5. Low is
 * below 1.5, high is 2.25 and up. A category nobody assessed scores 1 in the
 * lower bound and 3 in the upper, so an unknown can widen the range but can
 * never read as good.
 */
export const RISK_CATEGORIES = ["impact", "verification", "rollback", "alignment", "errorDetection"] as const;
export type RiskCategory = (typeof RISK_CATEGORIES)[number];
export type RiskPoints = 1 | 2 | 3;
export type RiskBand = "low" | "medium" | "high";

export interface FactoryRiskAssessment {
  status: "assessed" | "hold";
  headOid: string;
  baseOid: string;
  band?: RiskBand;
  reason: string;
  protectedPaths: string[];
  files: { path: string; previousPath?: string; additions: number; deletions: number }[];
  additions?: number;
  deletions?: number;
  diffSha256?: string;
  intent?: string;
  tests: string[];
  reviews: string[];
  provider?: string;
  model?: string;
  fallback?: string;
  routeReason?: string;
  reservedUsd?: number;
  spendUsd?: number;
  spendStatus?: "estimated" | "unavailable";
}

export interface FactoryRiskAutomation {
  models?: { decision?: string };
  spendUsd: number;
  jevMaxUsd?: number;
}

export type FactoryDecisionRoute = {
  provider: "jev" | "openai";
  model: string;
  maxUsd: number;
  reason: string;
  fallback?: string;
} | { hold: string };

/** Owner supplies only current, verified plan bounds. No coding model or implicit fallback. */
export function selectFactoryDecisionRoute(input: FactoryRiskAutomation & {
  jevModel?: string;
  openaiReady: boolean;
}): FactoryDecisionRoute {
  if (!Number.isFinite(input.spendUsd) || input.spendUsd <= 0) return { hold: "Decision spending is disabled." };
  const model = input.models?.decision;
  if (!model) return { hold: "Select an explicit decision model in Factory setup." };
  if (model === OPENAI_DECISIONS_MODEL) {
    if (!input.openaiReady) return { hold: "OpenAI Decisions is unavailable." };
    // Fixed Factory preset and at most 256 KiB JSON. Even one token per byte plus
    // 32 KiB overhead at the doubled cache-write rate fits below eight cents.
    const maxUsd = 0.08;
    if (maxUsd > input.spendUsd) return { hold: "Insufficient decision budget." };
    return { provider: "openai", model, maxUsd, reason: "Configured OpenAI Decisions model." };
  }
  if (!model.startsWith("jev-") || model !== input.jevModel) return { hold: "The selected Jev model is unavailable or changed." };
  const maxUsd = input.jevMaxUsd;
  if (maxUsd === undefined || !Number.isFinite(maxUsd) || maxUsd < 0 || maxUsd > input.spendUsd) {
    return { hold: "Confirm a Jev cost guarantee within the authorized budget." };
  }
  return { provider: "jev", model, maxUsd, reason: "Configured Jev model with an operator-confirmed cost bound." };
}

export const RISK_WEIGHTS: Record<RiskCategory, number> = {
  alignment: 1, impact: 2, verification: 2, rollback: 1.5, errorDetection: 1,
};
const DENOMINATOR = 7.5;

/** Bands compare the weighted sum, which is exact in binary; the 7.5 division is not. */
export function riskBand(weightedSum: number): RiskBand {
  if (weightedSum < 1.5 * DENOMINATOR) return "low";
  return weightedSum < 2.25 * DENOMINATOR ? "medium" : "high";
}

export type RiskRange = { low: number; high: number; bands: [RiskBand, RiskBand] };

export function riskRange(points: Partial<Record<RiskCategory, RiskPoints>>): RiskRange {
  let low = 0;
  let high = 0;
  for (const category of RISK_CATEGORIES) {
    low += RISK_WEIGHTS[category] * (points[category] ?? 1);
    high += RISK_WEIGHTS[category] * (points[category] ?? 3);
  }
  return { low: low / DENOMINATOR, high: high / DENOMINATOR, bands: [riskBand(low), riskBand(high)] };
}

export type SensitiveKind = "auth" | "payments" | "secrets" | "personal data" | "migration" | "dependencies" | "infrastructure";

// First match wins. A manifest or lockfile is a dependency change wherever it lives, so
// `packages/schema/package.json` must not read as a migration or `packages/auth/package.json` as auth.
const SENSITIVE: [SensitiveKind, RegExp][] = [
  ["dependencies", /(^|\/)(package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|bun\.lock[^/]*|Cargo\.(toml|lock)|go\.(mod|sum)|requirements[^/]*\.txt|Pipfile(\.lock)?|poetry\.lock|Gemfile(\.lock)?)$/],
  ["migration", /(^|\/)(migrations?|schema)(\/|\.[a-z]+$)|(^|\/)[^/]*migration[^/]*$/i],
  ["auth", /(^|[/._-])(auth|authn|authz|oauth|permissions?|rbac|acl|credentials?|login)([/._-]|$)/i],
  ["payments", /(^|[/._-])(payments?|billing|stripe|invoices?|checkout)([/._-]|$)/i],
  ["secrets", /(^|[/._-])(secrets?|keychain|keystore)([/._-]|$)|(^|\/)\.env(\.|$)|\.(pem|p12|pfx|key)$/i],
  ["personal data", /(^|[/._-])(pii|privacy|gdpr)([/._-]|$)/i],
  ["infrastructure", /(^|\/)(\.github\/|infra\/|deploy\/|helm\/|k8s\/|terraform\/)|(^|\/)Dockerfile[^/]*$|(^|\/)docker-compose[^/]*$|\.tf$/i],
];

/** Tests, fixtures and documentation change no shipped behavior, whatever their names say. */
const NOT_SHIPPED = /(^|\/)(__tests__|__mocks__|__fixtures__|tests?|e2e|fixtures|docs?)\/|\.(test|spec|stories)\.[a-z]+$|\.mdx?$/i;

export function sensitiveKind(path: string): SensitiveKind | undefined {
  if (NOT_SHIPPED.test(path)) return undefined;
  return SENSITIVE.find(([, pattern]) => pattern.test(path))?.[0];
}

const VISIBLE_UI = /\.(tsx|jsx|css|scss|less|html|vue|svelte)$/i;

function changesUi(path: string): boolean {
  return VISIBLE_UI.test(path) && !NOT_SHIPPED.test(path);
}

export type RiskFinding = { category: RiskCategory; points?: RiskPoints; verdict: string; reason: string };
export type LandingRisk = {
  findings: RiskFinding[];
  sensitive: { path: string; kind: SensitiveKind }[];
  range: RiskRange;
};

const VERDICTS: Record<RiskCategory, [string, string, string]> = {
  impact: ["small", "medium", "large"],
  verification: ["good", "decent", "poor"],
  rollback: ["low", "medium", "high"],
  alignment: ["good", "decent", "poor"],
  errorDetection: ["good", "decent", "poor"],
};

export function riskVerdict(category: RiskCategory, points?: RiskPoints): string {
  return points ? VERDICTS[category][points - 1] : "not assessed";
}

export interface LandingRiskJevOverrides {
  alignment?: { points: RiskPoints; reason?: string };
  errorDetection?: { points: RiskPoints; reason?: string };
}

/**
 * Computes Warp's merge-risk rubric from the diff, checks, and optional Jev
 * assessments for alignment and error detection.
 */
export function landingRisk(
  change: FactoryChangeSummary,
  evidence?: Pick<FactoryEvidenceSnapshot, "revisionState" | "ci">,
  rollupPassed = false,
  jevOverrides?: LandingRiskJevOverrides,
): LandingRisk {
  const paths = new Set(change.files.flatMap((file) => file.previousPath ? [file.previousPath, file.path] : [file.path]));
  const sensitive = [...paths].flatMap((path) => {
    const kind = sensitiveKind(path);
    return kind ? [{ path, kind }] : [];
  });
  const changedFiles = typeof change.changedFiles === "number" && Number.isFinite(change.changedFiles)
    ? change.changedFiles
    : change.files.length;
  const additions = typeof change.additions === "number" && Number.isFinite(change.additions)
    ? change.additions
    : change.files.reduce((sum, file) => sum + (typeof file.additions === "number" && Number.isFinite(file.additions) ? file.additions : 0), 0);
  const deletions = typeof change.deletions === "number" && Number.isFinite(change.deletions)
    ? change.deletions
    : change.files.reduce((sum, file) => sum + (typeof file.deletions === "number" && Number.isFinite(file.deletions) ? file.deletions : 0), 0);
  const lines = additions + deletions;
  const size = `${changedFiles} ${changedFiles === 1 ? "file" : "files"}, ${lines} ${lines === 1 ? "line" : "lines"}`;

  let impact: RiskPoints = 1;
  let impactReason = `${size}.`;
  if (sensitive.length) {
    impact = 3;
    impactReason = `${size}. ${sensitive.length} sensitive ${sensitive.length === 1 ? "path" : "paths"}.`;
  } else if (change.truncated) {
    impact = 3;
    impactReason = `${size}. GitHub listed more files than Factory read.`;
  } else if (lines >= 400 || changedFiles >= 20) {
    impact = 3;
  } else if (lines >= 80 || changedFiles >= 6) {
    impact = 2;
  }

  const kinds = new Set(sensitive.map((entry) => entry.kind));
  let rollback: RiskPoints | undefined = 1;
  let rollbackReason = "No migrations, dependencies or infrastructure.";
  if (kinds.has("migration")) {
    rollback = 3;
    rollbackReason = "Adds or changes a migration or schema.";
  } else if (kinds.has("dependencies") || kinds.has("infrastructure")) {
    rollback = 2;
    rollbackReason = kinds.has("dependencies") ? "Changes dependencies." : "Changes CI or infrastructure.";
  } else if (change.truncated) {
    rollback = undefined;
    rollbackReason = "Not every changed file was read.";
  }

  const ui = [...paths].some(changesUi);
  let verification: RiskPoints | undefined;
  let verificationReason = "Read evidence to assess checks at the current head.";
  if (evidence) {
    if (evidence.revisionState !== "current") {
      verification = 3;
      verificationReason = evidence.revisionState === "absent" ? "GitHub did not confirm this head and base."
        : "Checks refer to an earlier revision.";
    } else if (evidence.ci === "failed" || evidence.ci === "conflict" || evidence.ci === "absent") {
      verification = 3;
      verificationReason = evidence.ci === "failed" ? "A check failed at this head."
        : evidence.ci === "conflict" ? "Check results conflict." : "No checks reported at this head.";
    } else if (ui && !change.visualProof) {
      verification = 3;
      verificationReason = "Changes UI without a screenshot or recording in the PR.";
    } else if (evidence.ci === "inconclusive" && rollupPassed) {
      verification = 1;
      verificationReason = ui ? "GitHub's checks passed at this head. The PR shows the UI change."
        : "GitHub's checks passed at this head. No required checks are selected.";
    } else if (evidence.ci === "pending" || evidence.ci === "inconclusive") {
      verification = 2;
      verificationReason = evidence.ci === "pending" ? "Checks are still running." : "Check results are inconclusive.";
    } else {
      verification = 1;
      verificationReason = ui ? "Checks passed. The PR shows the UI change." : "Checks passed at this head.";
    }
  }

  const points: Partial<Record<RiskCategory, RiskPoints>> = {
    impact,
    rollback,
    verification,
    ...(jevOverrides?.alignment ? { alignment: jevOverrides.alignment.points } : {}),
    ...(jevOverrides?.errorDetection ? { errorDetection: jevOverrides.errorDetection.points } : {}),
  };
  const reasons: Record<RiskCategory, string> = {
    impact: impactReason,
    verification: verificationReason,
    rollback: rollbackReason,
    alignment: jevOverrides?.alignment?.reason ?? "Needs a review of the change against its issue.",
    errorDetection: jevOverrides?.errorDetection?.reason ?? "Needs a review of how failures would be reported.",
  };
  return {
    findings: RISK_CATEGORIES.map((category) => ({
      category, points: points[category], verdict: riskVerdict(category, points[category]), reason: reasons[category],
    })),
    sensitive,
    range: riskRange(points),
  };
}

export const RISK_LABELS: Record<RiskCategory, string> = {
  impact: "Impact", verification: "Verification", rollback: "Rollback", alignment: "Alignment", errorDetection: "Error detection",
};
