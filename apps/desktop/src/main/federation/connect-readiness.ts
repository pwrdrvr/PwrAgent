import type {
  AccessTeamDomainReadFailure, CloudflareFederationGate, ConnectGatewayReadiness, ConnectVerificationField, PhoneRoute,
} from "@pwragent/shared/contracts/federation-cloudflare";

/** The saved setup fields Connect reads, by shape, so this module stays free of the setup service. */
export type ConnectGatewaySetup = {
  gate?: CloudflareFederationGate;
  dnsId?: string;
  applicationId?: string;
  applicationAud?: string;
  teamDomain?: string;
  verifier: { clientId?: string; clientSecret?: string; revoked?: boolean };
};

/**
 * The Access values a sign-in gateway lacks for phones. Setups saved before
 * PwrAgent recorded them, or whose token could not read the team domain, run
 * the tunnel and computer federation without them.
 */
export function missingAccessVerification(setup: Pick<ConnectGatewaySetup, "applicationAud" | "teamDomain">): ConnectVerificationField[] {
  const missing: ConnectVerificationField[] = [];
  if (!setup.applicationAud) missing.push("audience");
  if (!setup.teamDomain) missing.push("team-domain");
  return missing;
}

/**
 * What stops a saved setup from serving phones, checked from the most to the
 * least disruptive repair, or undefined when the saved setup is complete.
 * The account API token is not consulted: a running gateway never needs it.
 */
export function connectGatewayReadiness(setup: ConnectGatewaySetup | undefined): ConnectGatewayReadiness | undefined {
  if (!setup) return { kind: "no-gateway" };
  // Setups written before service tokens existed carry no gate and are mTLS.
  const gate = setup.gate === "service-token" || setup.gate === "oauth" ? setup.gate : "mtls";
  if (gate !== "oauth") return { kind: "not-sign-in", gate };
  if (!setup.applicationId || !setup.dnsId) return { kind: "unpublished" };
  if (!setup.verifier.clientId || !setup.verifier.clientSecret || setup.verifier.revoked) {
    return { kind: "validator", revoked: !!setup.verifier.revoked };
  }
  const missing = missingAccessVerification(setup);
  return missing.length ? { kind: "verification-metadata", missing } : undefined;
}

const fieldNames: Record<ConnectVerificationField, string> = {
  audience: "Access application audience",
  "team-domain": "Access team domain",
};

const gateNames: Record<CloudflareFederationGate, string> = {
  "service-token": "service tokens",
  mtls: "client certificates",
  oauth: "sign-in",
};

/** Operator-facing explanation; it names saved fields and check labels, never their values. */
export function connectReadinessDetail(readiness: ConnectGatewayReadiness): string {
  switch (readiness.kind) {
    case "no-gateway":
      return "This computer has no Cloudflare Access gateway. Choose Set up PwrAgent Connect, then Pair iPhone.";
    case "not-sign-in":
      return `This gateway admits clients with ${gateNames[readiness.gate]}. iPhone pairing needs a gateway that uses Sign in with an identity. Computers already connected through this gateway are not affected.`;
    case "unpublished":
      return "The sign-in gateway was not finished. Choose Resume setup, then Pair iPhone.";
    case "validator":
      return (readiness.revoked
        ? "This gateway’s validator service token was revoked"
        : "This gateway’s validator service token is missing from saved settings")
        + ", so PwrAgent cannot confirm that Cloudflare protects the iPhone route. Its secret cannot be recovered."
        + " Replacing it means removing and recreating the endpoint under Cloudflare Access; computers that use this gateway then need to pair again.";
    case "validator-expired":
      return "The Cloudflare service token this gateway checks itself with has expired, so PwrAgent cannot confirm that Cloudflare protects the iPhone route. "
        + "Choose Renew and reconnect to sign in through your browser if needed and extend that token. "
        + "Paired iPhones and computers stay paired. If someone already refreshed it in Cloudflare, choose Retry Connect.";
    case "verification-metadata":
      return `The saved gateway is missing the ${readiness.missing.map(field => fieldNames[field]).join(" and ")}. `
        + "The tunnel and computer federation keep working. "
        + "Choose Repair and pair iPhone to sign in through your browser if needed and read these values. Nothing in Cloudflare changes and nothing is re-paired.";
    case "access-changed":
      return "The Access application changed. Unlink your phones and pair again.";
    case "legacy-link":
      return "This older link has no edge authentication. Unlink it and pair again through Cloudflare Access.";
    case "gateway-unavailable":
      return "The Federation gateway is not accepting Cloudflare traffic on the tunnel’s port right now. Check that Cloudflare Access is enabled for this gateway and Federation is running, then try again.";
    case "edge-unavailable":
      return "Cloudflare could not be reached to confirm the iPhone route. This is usually temporary; try again shortly.";
    case "access-checks":
      return `Cloudflare Access did not confirm edge protection for the iPhone route (${readiness.failed.join("; ")}). `
        + "Run Validate Endpoint Security under Cloudflare Access for details, fix the Access policy, then try again.";
    case "sign-in-discovery":
      return "Cloudflare did not answer sign-in discovery for this gateway. If this continues, run Audit Cloudflare settings to check Managed OAuth sign-in.";
  }
}

/** Shown beside the status, never in place of a setup failure. */
export const connectCompatibilityDetail = "A paired iPhone signed in through Cloudflare but closed before the Connect session role exchange this computer requires."
  + " That usually means its PwrAgent build does not match this one. Install matching PwrAgent builds on this computer and the iPhone; the gateway and pairing need no changes.";

export function connectCompatibilityDetailFor(route?: PhoneRoute): string {
  if (route === "tailscale-serve") {
    return "A paired iPhone reached this computer over Tailscale Serve but closed before the Connect session role exchange this computer requires."
      + " That usually means its PwrAgent build does not match this one. Install matching PwrAgent builds on this computer and the iPhone; the gateway and pairing need no changes.";
  }
  if (route === "tailscale-direct") {
    return "A paired iPhone reached this computer over Direct over tailnet but closed before the Connect session role exchange this computer requires."
      + " That usually means its PwrAgent build does not match this one. Install matching PwrAgent builds on this computer and the iPhone; the gateway and pairing need no changes.";
  }
  return connectCompatibilityDetail;
}

/** The repair for a team-domain read the last audit could not complete; it names no value. */
export const teamDomainReadRepair: Record<AccessTeamDomainReadFailure, string> = {
  refused: "Cloudflare refused to read the Access organization. Sign in with Cloudflare to grant that read,"
    + " or add Access: Organizations, Identity Providers, and Groups Read to the account token, then audit again.",
  "no-organization": "This Cloudflare account has no Zero Trust organization, so it has no Access team domain. Create one in Cloudflare Zero Trust, then audit again.",
  unavailable: "Cloudflare did not return the Access organization. This is usually temporary; audit again.",
};

/**
 * What an audit did for iPhone pairing on a sign-in gateway. Silent when
 * nothing was missing: the checks list already reports the audit.
 */
export function phoneVerificationMessage(
  before: readonly ConnectVerificationField[],
  after: { missing: readonly ConnectVerificationField[]; teamDomainRead?: AccessTeamDomainReadFailure } | undefined,
): string | undefined {
  if (!after) return undefined;
  const names = (fields: readonly ConnectVerificationField[]) => fields.map(field => fieldNames[field]).join(" and ");
  if (after.missing.length) {
    return `Cloudflare did not return the ${names(after.missing)}, so iPhone pairing stays unavailable. The gateway and computer federation are unaffected. `
      + (after.teamDomainRead ? teamDomainReadRepair[after.teamDomainRead]
        : "Run the audit again; if this repeats, check that the token can read Access applications.");
  }
  return before.length
    ? `Saved the ${names(before)} from Cloudflare.`
    : undefined;
}
