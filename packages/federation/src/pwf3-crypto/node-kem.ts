import * as crypto from "node:crypto";
import { check, fixed } from "./errors";
import type { HybridKem } from "./sigma-i";

// FIPS 203 ML-KEM-768 SubjectPublicKeyInfo, OID 2.16.840.1.101.3.4.4.2.
// Only the 1184-byte public key travels on the wire.
const prefix = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");

const nativeKem: HybridKem = {
  generate() {
    let pair: crypto.KeyPairKeyObjectResult | undefined = crypto.generateKeyPairSync("ml-kem-768");
    const der = pair.publicKey.export({ format: "der", type: "spki" });
    check(der.subarray(0, prefix.length).equals(prefix));
    return {
      publicKey: fixed(der.subarray(prefix.length), 1184),
      decapsulate(ciphertext) {
        check(pair);
        return crypto.decapsulate(pair.privateKey, fixed(ciphertext, 1088));
      },
      destroy() {
        // Never export private bytes. Release the native KeyObject reference.
        pair = undefined;
      },
    };
  },
  encapsulate(key) {
    const publicKey = crypto.createPublicKey({
      format: "der", type: "spki", key: Buffer.concat([prefix, fixed(key, 1184)]),
    });
    const { ciphertext, sharedKey } = crypto.encapsulate(publicKey);
    // Ownership of both native shared secret buffers passes to schedule().
    return { ciphertext, secret: sharedKey };
  },
};

let supported: boolean | undefined;
export function createNodeHybridKem(): HybridKem | undefined {
  if (supported === undefined) {
    try {
      if (typeof crypto.encapsulate !== "function" || typeof crypto.decapsulate !== "function") return undefined;
      nativeKem.generate().destroy();
      supported = true;
    } catch {
      supported = false;
    }
  }
  return supported ? nativeKem : undefined;
}
