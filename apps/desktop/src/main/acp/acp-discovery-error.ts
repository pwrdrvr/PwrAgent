import { antigravityPlanRefusal } from "../../shared/antigravity-plan.js";
import {
  compareGrokCliVersionToMinimum,
  MINIMUM_GROK_CLI_VERSION,
} from "./acp-agent-capabilities.js";

const GROK_INCOMPATIBLE_DISCOVERY_ERROR_RE =
  /^Grok CLI(?: v[^\r\n]+?)? (?:is older than the minimum supported version|did not report a supported version|advertised planning-only ACP modes without the permission_mode config option)\b/;

/**
 * Earlier builds rejected official Grok CLI 1.0.70+ when `session/new` omitted
 * `permission_mode` even when no planning-only modes were advertised.
 */
export const OBSOLETE_GROK_MISSING_PERMISSION_MODE_ERROR_RE =
  /^Grok CLI(?: v[^\r\n]+?)? did not advertise the ACP permission_mode config option\b/;

function formatGrokVersionLabel(version: string | undefined): string {
  const normalized = version?.replace(/[\r\n]+/g, " ").trim().replace(/^v/i, "");
  return normalized ? ` v${normalized}` : "";
}

export function formatGrokUnsupportedVersionError(
  version: string | undefined,
): string {
  const versionLabel = formatGrokVersionLabel(version);
  const comparison = compareGrokCliVersionToMinimum(version);
  if (comparison === -1 && versionLabel) {
    return `Grok CLI${versionLabel} is older than the minimum supported version ${MINIMUM_GROK_CLI_VERSION}. Update Grok CLI to ${MINIMUM_GROK_CLI_VERSION} or later, then click Check again in Setup.`;
  }
  return `Grok CLI${versionLabel} did not report a supported version. Update Grok CLI to ${MINIMUM_GROK_CLI_VERSION} or later, then click Check again in Setup.`;
}

export function formatGrokMissingPermissionModeError(
  version: string | undefined,
): string {
  const versionLabel = formatGrokVersionLabel(version);
  return `Grok CLI${versionLabel} advertised planning-only ACP modes without the permission_mode config option. Update Grok CLI to ${MINIMUM_GROK_CLI_VERSION} or later, then click Check again in Setup.`;
}

export function acpDiscoveryActionRequiredMessage(
  registryId: string,
  error: string | undefined,
): string | undefined {
  if (
    registryId === "antigravity"
    && /^(?:json-rpc error \(-32000\):\s*)?Authentication required\.?$/.test(error ?? "")
  ) {
    return "Antigravity requires sign-in. Run agy in your terminal and sign in, then click Check again in Setup.";
  }
  // Signed in, but the account has no plan Antigravity may use yet: none was
  // chosen, or the organization refused the chosen one. Only `agy login`
  // can choose a plan, so the next step is the same for each.
  if (registryId === "antigravity" && antigravityPlanRefusal(error)) {
    return "Antigravity needs a plan for this Google account. Open Antigravity in Settings, choose a plan under Plan, then click Check again in Setup.";
  }
  // Gemini CLI also uses the generic ACP auth error code, so match the
  // account-specific message, including errors cached by earlier versions.
  if (
    registryId === "gemini"
    && /(?:^|:\s*)This client is no longer supported for Gemini Code Assist for individuals\.(?:\s|$)/.test(error ?? "")
  ) {
    return "Google ended Gemini CLI access for consumer Google accounts. Set up Antigravity in AI Providers, or run /auth in Gemini CLI to switch to an eligible Code Assist Standard or Enterprise account or a paid Gemini API key. After switching, click Check again in Setup.";
  }
  if (
    registryId === "grok"
    && GROK_INCOMPATIBLE_DISCOVERY_ERROR_RE.test(error ?? "")
  ) {
    return error;
  }
  return undefined;
}
