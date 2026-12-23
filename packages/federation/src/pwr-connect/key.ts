import {
  createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject,
} from "node:crypto";
import { identityMessage, type Device, type Identity } from "./contract";
import { ConnectError } from "./errors";

const nameLimit = 64;

const sha256 = (text: string) => createHash("sha256").update(text).digest("base64url");
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** The RFC 7638 thumbprint of an Ed25519 public key. */
export function deviceId(publicKey: string) {
  return sha256(JSON.stringify({ crv: "Ed25519", kty: "OKP", x: publicKey }));
}

function rawPublicKey(key: KeyObject) {
  const { x } = key.export({ format: "jwk" });
  if (key.asymmetricKeyType !== "ed25519" || !x) throw new ConnectError("identity");
  return x;
}

/** This install's Connect key. It is separate from the Federation identity. */
export class DeviceKey {
  readonly publicKey: string;
  readonly id: string;

  private constructor(private readonly key: KeyObject) {
    this.publicKey = rawPublicKey(key);
    this.id = deviceId(this.publicKey);
  }

  static generate() {
    return new DeviceKey(generateKeyPairSync("ed25519").privateKey);
  }

  static fromPem(pem: string) {
    return new DeviceKey(createPrivateKey(pem));
  }

  toPem() {
    return this.key.export({ type: "pkcs8", format: "pem" }).toString();
  }

  /** An RFC 9449 proof. `htu` is the origin and path, without a query. */
  proof(input: { htm: string; htu: string; iat: number; jti: string; token?: string }) {
    const header = { typ: "dpop+jwt", alg: "EdDSA", jwk: { kty: "OKP", crv: "Ed25519", x: this.publicKey } };
    const claims = {
      htm: input.htm, htu: input.htu, iat: input.iat, jti: input.jti,
      ...(input.token === undefined ? {} : { ath: sha256(input.token) }),
    };
    const signed = encode(header) + "." + encode(claims);
    return signed + "." + sign(null, Buffer.from(signed), this.key).toString("base64url");
  }
}

export interface IdentityScope {
  origin: string;
  workspace: string;
}

/** Lets the Federation identity vouch for this install's Connect key. */
export function vouch(identityPrivateKeyPem: string, device: string, scope: IdentityScope): Identity {
  const key = createPrivateKey(identityPrivateKeyPem);
  const publicKey = rawPublicKey(key);
  const message = identityMessage({ ...scope, product: "pwragent", deviceId: device, publicKey });
  return { publicKey, signature: sign(null, message, key).toString("base64url") };
}

/**
 * The Federation identity behind a directory entry. The service is not trusted
 * to have checked it, so both the device ID and the signature are checked here.
 */
export function identityOf(device: Device, scope: IdentityScope): string | undefined {
  const { identity } = device;
  if (device.product !== "pwragent" || !identity || deviceId(device.publicKey) !== device.deviceId) return undefined;
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: identity.publicKey }, format: "jwk" });
    // Node also accepts other spellings of the same bytes. Only one may match a pin.
    if (rawPublicKey(key) !== identity.publicKey) return undefined;
    const message = identityMessage({
      ...scope, product: "pwragent", deviceId: device.deviceId, publicKey: identity.publicKey,
    });
    return verify(null, message, key, Buffer.from(identity.signature, "base64url")) ? identity.publicKey : undefined;
  } catch {
    return undefined;
  }
}

/** The base64url form that `identityOf` returns, for a pinned PEM key. */
export function identityKeyOf(publicKeyPem: string) {
  return rawPublicKey(createPublicKey(publicKeyPem));
}

/** A computer's own name in the form the service accepts. Never empty. */
export function deviceName(name: string) {
  let kept = "";
  // `for...of` walks code points, so a surrogate pair is never cut in half.
  for (const character of name.replace(/\p{C}/gu, "").trim()) {
    if (kept.length + character.length > nameLimit) break;
    kept += character;
  }
  return kept.trimEnd() || "Computer";
}
