import { expect, it } from "vitest";
import {
  acpDiscoveryActionRequiredMessage,
  formatGrokMissingPermissionModeError,
  formatGrokUnsupportedVersionError,
} from "../acp/acp-discovery-error";

it("holds Antigravity unavailable with a plan step when its session refuses the plan", () => {
  for (const error of [
    "json-rpc error (-32000): billing plan selection is required; run 'agy login' or launch interactively to select a plan",
    "json-rpc error (-32603): Personal plans are not allowed for this Google Account. Contact your administrator or choose another plan.",
    'json-rpc error (-32000): GCP project "my-gcp-project" is not permitted by administrator policy (required: "acme-gemini-enterprise")',
  ]) {
    expect(acpDiscoveryActionRequiredMessage("antigravity", error)).toMatch(/^Antigravity needs a plan for this Google account\./u);
    // Another agent's identical text is not Antigravity's plan.
    expect(acpDiscoveryActionRequiredMessage("gemini", error)).toBeUndefined();
  }
  expect(acpDiscoveryActionRequiredMessage("antigravity", "json-rpc error (-32000): Authentication required."))
    .toMatch(/requires sign-in/u);
  expect(acpDiscoveryActionRequiredMessage("antigravity", "Request timed out")).toBeUndefined();
});

it("treats Grok below-floor and missing-permission_mode discovery errors as action required for Grok only", () => {
  const belowFloor = formatGrokUnsupportedVersionError("1.0.69");
  const malformed = formatGrokUnsupportedVersionError("1.0.99foo");
  const missingVersion = formatGrokUnsupportedVersionError(undefined);
  const missingPermissionMode = formatGrokMissingPermissionModeError("1.0.70");

  expect(belowFloor).toContain("is older than the minimum supported version 1.0.70");
  expect(malformed).toContain("Grok CLI v1.0.99foo did not report a supported version");
  expect(malformed).not.toContain("is older than");
  expect(missingVersion).toContain("Grok CLI did not report a supported version");

  for (const error of [belowFloor, malformed, missingVersion, missingPermissionMode]) {
    expect(acpDiscoveryActionRequiredMessage("grok", error)).toBe(error);
    expect(acpDiscoveryActionRequiredMessage("antigravity", error)).toBeUndefined();
    expect(acpDiscoveryActionRequiredMessage("kimi", error)).toBeUndefined();
  }
  expect(acpDiscoveryActionRequiredMessage("grok", "Request timed out")).toBeUndefined();
});
