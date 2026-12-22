import { expect, it } from "vitest";
import type { CloudflareFederationGate } from "@pwragent/shared/contracts/federation-cloudflare";
import {
  connectGatewayReadiness, connectReadinessDetail, missingAccessVerification, phoneVerificationMessage,
  type ConnectGatewaySetup,
} from "../federation/connect-readiness";

const flags = ["dnsId", "applicationId", "applicationAud", "teamDomain", "clientId", "clientSecret", "revoked"] as const;
const gates = [undefined, "mtls", "service-token", "oauth"] as const;

function* setups(): Generator<{ setup: ConnectGatewaySetup; has: Record<(typeof flags)[number], boolean> }> {
  for (const gate of gates) {
    for (let mask = 0; mask < 1 << flags.length; mask++) {
      const has = Object.fromEntries(flags.map((flag, bit) => [flag, !!(mask & 1 << bit)])) as Record<(typeof flags)[number], boolean>;
      yield {
        has: { ...has },
        setup: {
          gate: gate as CloudflareFederationGate | undefined,
          dnsId: has.dnsId ? "dns" : undefined,
          applicationId: has.applicationId ? "app" : undefined,
          applicationAud: has.applicationAud ? "aud" : undefined,
          teamDomain: has.teamDomain ? "team.cloudflareaccess.com" : undefined,
          verifier: {
            clientId: has.clientId ? "fixture" : undefined,
            clientSecret: has.clientSecret ? "private" : undefined,
            revoked: has.revoked || undefined,
          },
        },
      };
    }
  }
}

it("serves phones exactly when every saved Access value is present, and names the one repair that unblocks it", () => {
  for (const { setup, has } of setups()) {
    const readiness = connectGatewayReadiness(setup);
    const signIn = setup.gate === "oauth";
    const published = has.dnsId && has.applicationId;
    const validator = has.clientId && has.clientSecret && !has.revoked;
    const verified = has.applicationAud && has.teamDomain;
    // Oracle: the saved setup is phone-ready iff all of these hold; the account API token never matters.
    expect(readiness === undefined, JSON.stringify(setup)).toBe(signIn && published && validator && verified);
    if (!signIn) expect(readiness).toEqual({ kind: "not-sign-in", gate: setup.gate ?? "mtls" });
    else if (!published) expect(readiness?.kind).toBe("unpublished");
    else if (!validator) expect(readiness).toEqual({ kind: "validator", revoked: has.revoked });
    // Only a gateway that an audit alone can finish is sent to the audit.
    else if (!verified) expect(readiness).toEqual({ kind: "verification-metadata", missing: missingAccessVerification(setup) });
    if (readiness) {
      const detail = connectReadinessDetail(readiness);
      expect(detail).not.toMatch(/private|fixture|team\.cloudflareaccess|\baud\b|version|build/i);
    }
  }
  expect(connectGatewayReadiness(undefined)).toEqual({ kind: "no-gateway" });
});

it("tells an older sign-in gateway what still works and how to refresh it without new setup", () => {
  const detail = connectReadinessDetail({ kind: "verification-metadata", missing: ["audience", "team-domain"] });
  expect(detail).toContain("Access application audience and Access team domain");
  expect(detail).toContain("computer federation keep working");
  expect(detail).toContain("Choose Repair and pair iPhone");
  expect(detail).toContain("Nothing in Cloudflare changes");
  expect(detail).toContain("nothing is re-paired");
  expect(detail).not.toMatch(/from scratch|set up browser sign-in/i);
});

it("tells a gateway with an expired validator token how to renew it without re-pairing", () => {
  const detail = connectReadinessDetail({ kind: "validator-expired" });
  expect(detail).toContain("has expired");
  expect(detail).toContain("Choose Renew and reconnect");
  expect(detail).toContain("stay paired");
  expect(detail).not.toMatch(/Access policy|recreat|unlink/i);
});

it("reports what an audit did for iPhone pairing, staying quiet when nothing was missing", () => {
  const both = ["audience", "team-domain"] as const;
  expect(phoneVerificationMessage(both, undefined)).toBeUndefined();
  expect(phoneVerificationMessage([], { missing: [] })).toBeUndefined();
  expect(phoneVerificationMessage(both, { missing: [] })).toBe(
    "Saved the Access application audience and Access team domain from Cloudflare.");
  expect(phoneVerificationMessage(both, { missing: ["team-domain"] })).toMatch(/^Cloudflare did not return the Access team domain, so/);
  expect(phoneVerificationMessage([], { missing: ["audience"] })).toContain("iPhone pairing stays unavailable");
  // A refusal names the permission; only an outage is worth simply retrying.
  expect(phoneVerificationMessage(both, { missing: ["team-domain"], teamDomainRead: "refused" }))
    .toContain("Access: Organizations, Identity Providers, and Groups Read");
  expect(phoneVerificationMessage(both, { missing: ["team-domain"], teamDomainRead: "refused" })).not.toMatch(/run the audit again; if this repeats/i);
  expect(phoneVerificationMessage(both, { missing: ["team-domain"], teamDomainRead: "unavailable" })).toContain("usually temporary");
});
