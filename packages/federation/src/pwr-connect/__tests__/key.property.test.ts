import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Device } from "../contract";
import { identityMessage } from "../contract";
import { DeviceKey, deviceId, deviceName, identityKeyOf, identityOf, vouch } from "../key";

interface Vectors {
  origin: string;
  workspace: string;
  keys: Record<"viewer" | "host" | "identity", { seed: string; publicKey: string; deviceId: string }>;
  dpop: Record<"token" | "api", {
    accessToken?: string; claims: { htm: string; htu: string; iat: number; jti: string }; jwt: string;
  }>;
  identity: { input: Parameters<typeof identityMessage>[0]; messageUtf8: string; signature: string };
}
const vectors = JSON.parse(
  readFileSync(new URL("../../../test-vectors/pwr-connect-v1.json", import.meta.url), "utf8"),
) as Vectors;

const pkcs8 = (seed: string) => {
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed, "base64url")]);
  return `-----BEGIN PRIVATE KEY-----\n${der.toString("base64")}\n-----END PRIVATE KEY-----\n`;
};

describe("Connect keys", () => {
  it("matches the published vectors", () => {
    for (const { seed, publicKey, deviceId: id } of Object.values(vectors.keys)) {
      const key = DeviceKey.fromPem(pkcs8(seed));
      expect([key.publicKey, key.id, deviceId(publicKey)]).toEqual([publicKey, id, id]);
      expect(DeviceKey.fromPem(key.toPem()).id).toBe(id);
    }
    const key = DeviceKey.fromPem(pkcs8(vectors.keys.viewer.seed));
    for (const { claims: { htm, htu, iat, jti }, accessToken, jwt } of Object.values(vectors.dpop)) {
      expect(key.proof({ htm, htu, iat, jti, token: accessToken })).toBe(jwt);
    }
    const { input, messageUtf8, signature } = vectors.identity;
    expect(Buffer.from(identityMessage(input)).toString()).toBe(messageUtf8);
    expect(signature).toHaveLength(86);
  });

  it("accepts an identity only for the exact device, workspace and service it signed", () => {
    const signer = generateKeyPairSync("ed25519");
    const privatePem = signer.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const pinned = identityKeyOf(signer.publicKey.export({ type: "spki", format: "pem" }).toString());
    const key = DeviceKey.generate();
    const other = DeviceKey.generate();
    const scope = { origin: vectors.origin, workspace: vectors.workspace };
    const identity = vouch(privatePem, key.id, scope);
    const device = { product: "pwragent", deviceId: key.id, publicKey: key.publicKey, identity } as Device;
    expect(identityOf(device, scope)).toBe(pinned);
    const forged: [Partial<Device>, Partial<typeof scope>][] = [
      [{ deviceId: other.id }, {}],
      [{ publicKey: other.publicKey }, {}],
      [{ deviceId: other.id, publicKey: other.publicKey }, {}],
      [{ product: "dormer" }, {}],
      [{ identity: null }, {}],
      [{ identity: { ...identity, publicKey: other.publicKey } }, {}],
      [{ identity: { ...identity, publicKey: identity.publicKey + "=" } }, {}],
      [{ identity: { ...identity, signature: "" } }, {}],
      [{}, { origin: "https://other.example.com" }],
      [{}, { workspace: "f".repeat(32) }],
    ];
    for (const [change, elsewhere] of forged) {
      expect(identityOf({ ...device, ...change }, { ...scope, ...elsewhere })).toBeUndefined();
    }
  });

  it("turns any computer name into one the service accepts", () => {
    fc.assert(fc.property(fc.string({ unit: "binary", maxLength: 90 }), name => {
      const sent = deviceName(name);
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.length).toBeLessThanOrEqual(64);
      expect(sent).toBe(sent.trim());
      expect(sent).not.toMatch(/\p{C}/u);
      expect(deviceName(sent)).toBe(sent);
    }), { examples: [["x".repeat(63) + "😀"], ["\u200b \ufeff"], ["a \u200b"], [" Lap\u001btop\n"]] });
    for (const name of ["Studio Mac", "Kim’s MacBook", "書斎"]) expect(deviceName(name)).toBe(name);
  });
});
