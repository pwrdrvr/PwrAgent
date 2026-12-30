import { createHash } from "node:crypto";
import type { Device, Session } from "./contract";
import { deviceId, identityOf, type IdentityScope } from "./key";

// An iPhone reaches its gateway through the same service as two computers, but
// it is approved in PwrAgent Connect, not in Federation. An iPhone keeps one key
// for each computer it is paired with, and the service binds one identity to a
// device for good. So the approved key vouches in each offer instead of in the
// directory. Capability names carry it: 32 characters each, up to 16 of them.

/** Asks for the iPhone route. An offer names this or `federation`, never both. */
export const phoneCapability = "phone";
const chunk = 26;
const signatureBytes = 64;
const chunks = Math.ceil(signatureBytes * 2 / chunk);

/**
 * How a computer says in the directory which phone gateway it is. This is a
 * hint and proves nothing. The phone checks its pinned key in the handshake.
 */
export function phoneGatewayTag(gatewayKey: Uint8Array) {
  return "phone." + createHash("sha256").update("pwragent-phone-gateway-v1\n").update(gatewayKey).digest("hex").slice(0, chunk);
}

/** What an iPhone asks for: the route, and its approved key's signature over its Connect device. */
export function phoneOffer(signature: Uint8Array) {
  const text = Buffer.from(signature).toString("hex");
  return [phoneCapability, ...Array.from({ length: chunks }, (_, index) => `v${index}.` + text.slice(index * chunk, (index + 1) * chunk))];
}

function offeredSignature(requested: readonly string[]) {
  if (requested.length !== chunks + 1) return;
  const parts = new Map(requested.map(name => [name.slice(0, 3), name.slice(3)]));
  const text = Array.from({ length: chunks }, (_, index) => parts.get(`v${index}.`) ?? "").join("");
  return new RegExp(`^[0-9a-f]{${signatureBytes * 2}}$`).test(text) ? Buffer.from(text, "hex").toString("base64url") : undefined;
}

/**
 * The approved iPhone key that vouches for the device behind an offer, if any.
 * The service says who the device is, so only keys on this computer's own list
 * are tried. The handshake must still prove the same key.
 */
export function vouchedPhone(session: Pick<Session, "peer" | "requested">, approved: Iterable<string>, scope: IdentityScope): string | undefined {
  const { peer, requested } = session;
  const signature = requested.includes(phoneCapability) ? offeredSignature(requested) : undefined;
  if (!signature || deviceId(peer.publicKey) !== peer.deviceId) return;
  for (const publicKey of approved) {
    const claimed: Device = { ...peer, identity: { publicKey, signature } };
    if (identityOf(claimed, scope) === publicKey) return publicKey;
  }
}
