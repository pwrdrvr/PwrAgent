import {
  ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
  isValidAntigravityApiBillingAttestation,
} from "@pwragent/shared/antigravity-billing";

/**
 * Main-process config-write guard mirroring `requireMessagingSafetyAcknowledgment`.
 * Refuses to persist Antigravity's automated-invocation restriction as disabled
 * (`automationRestrictionDisabled = true` or `mode = "allow"`) without a valid,
 * current-version API-rate billing attestation.
 */
export function requireAntigravityApiBillingAttestation(
  attestation: unknown,
): void {
  if (
    !isValidAntigravityApiBillingAttestation(
      attestation,
      ANTIGRAVITY_API_BILLING_ATTESTATION_POLICY_VERSION,
    )
  ) {
    throw new Error(
      "Confirm API-rate billing in Settings → Antigravity before disabling Antigravity's automated invocation restriction.",
    );
  }
}
