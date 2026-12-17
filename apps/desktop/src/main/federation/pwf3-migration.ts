import { verify } from "node:crypto";
import type { Identity, Pin } from "@pwragent/federation/pwf3-crypto/index";
import { isFederationCapability, type FederationCapability } from "@pwragent/shared/contracts/federation";

export const migrationMethod = "federation.pwf3.prepareMigration";

function transcript(session: string, sender: string, recipient: string, key: string, scopes: string) {
  return Buffer.from(JSON.stringify([migrationMethod, 1, session, sender, recipient, key, scopes]));
}

export function migrationProof(identity: Identity, recipient: string, session: string, grant: bigint) {
  const key = Buffer.from(identity.key).toString("hex");
  const scopes = String(grant);
  const signature = identity.sign(transcript(session, identity.id, recipient, key, scopes));
  return { key, scopes, signature: Buffer.from(signature).toString("base64") };
}

export function verifyMigration(value: unknown, pin: Pin, pem: string, recipient: string, session: string) {
  const proof = value as Partial<ReturnType<typeof migrationProof>> | null;
  if (!proof || pin.revoked || proof.key !== Buffer.from(pin.key).toString("hex")
    || typeof proof.scopes !== "string" || !/^[1-9][0-9]{0,3}$/.test(proof.scopes)
    || typeof proof.signature !== "string" || proof.signature.length !== 88
    || !verify(null, transcript(session, pin.id, recipient, proof.key, proof.scopes),
      pem, Buffer.from(proof.signature, "base64"))) {
    throw new Error("Unexpected federation auth response (invalid PWF3 migration proof)");
  }
  const scopes = BigInt(proof.scopes) & pin.scopes;
  if (!(scopes & 1n)) throw new Error("Unexpected federation auth response (missing PWF3 navigation grant)");
  return { ...pin, scopes };
}

export type GatewayMigration = {
  sessionId: string;
  proof: unknown;
  capabilities: FederationCapability[];
  checkoutV2: boolean;
  securePairing: boolean;
};

export function restoreGatewayMigration(value: string, pin: Pin, pem: string, recipient: string) {
  try {
    const saved = JSON.parse(value) as Partial<GatewayMigration>;
    if (typeof saved.sessionId !== "string" || !Array.isArray(saved.capabilities)
      || typeof saved.checkoutV2 !== "boolean"
      || (saved.securePairing !== undefined && typeof saved.securePairing !== "boolean")) {
      throw new Error("Invalid migration state");
    }
    // The signed proof selects the carrier. The next handshake negotiates
    // grants with the gateway under its current receiver policy.
    verifyMigration(saved.proof, pin, pem, recipient, saved.sessionId);
    return {
      capabilities: saved.capabilities.filter(isFederationCapability),
      checkoutV2: saved.checkoutV2,
      securePairing: saved.securePairing,
    };
  } catch {
    throw new Error("Unexpected federation auth response (invalid saved PWF3 migration)");
  }
}
