import fc from "fast-check";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { describe, expect, it } from "vitest";
import { identityMessage, type Device, type Join, type Session } from "../contract";
import { deviceId } from "../key";
import { phoneCapability, phoneGatewayTag, phoneOffer, vouchedPhone } from "../phone";
import { ConnectRendezvous } from "../rendezvous";

const scope = { origin: "https://connect.example.test", workspace: "0".repeat(32) };
/** The names that the Connect contract passes on. */
const capabilityName = /^[a-z][a-z0-9._-]{0,31}$/;

function pair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, key: publicKey.export({ format: "jwk" }).x! };
}
const [approved, other, stranger] = [pair(), pair(), pair()];
const [device, thief] = [pair().key, pair().key];

const signature = (signer: KeyObject, publicKey: string, connectKey: string, at = scope) =>
  sign(null, identityMessage({ ...at, product: "pwragent", deviceId: deviceId(connectKey), publicKey }), signer);

const peer = (publicKey: string, more: Partial<Device> = {}) => ({
  deviceId: deviceId(publicKey), publicKey, product: "pwragent", identity: null, ...more,
}) as Device;
const offer = (requested: string[], from = peer(device)) => ({ id: "s", role: "host", peer: from, requested }) as Session;
const good = phoneOffer(signature(approved.privateKey, approved.key, device));
const keys = [other.key, approved.key];

describe("an approved iPhone's offer", () => {
  it("fits the names the service carries, and names the approved key", () => {
    expect(good.every(name => capabilityName.test(name))).toBe(true);
    expect(good.length).toBeLessThanOrEqual(16);
    expect(phoneGatewayTag(Buffer.from(approved.key, "base64url"))).toMatch(capabilityName);
    expect(vouchedPhone(offer(good), keys, scope)).toBe(approved.key);
    expect(vouchedPhone(offer([...good].reverse()), keys, scope)).toBe(approved.key);
  });

  it("is refused unless an approved key signed for exactly this device, account and service", () => {
    const by = (signer: KeyObject, key = approved.key, at = scope) => phoneOffer(signature(signer, key, device, at));
    const refused: [string, Session, string[]][] = [
      ["a phone that is not approved", offer(by(stranger.privateKey, stranger.key)), keys],
      ["a stranger that names an approved key", offer(by(stranger.privateKey)), keys],
      ["a removed phone", offer(good), [other.key]],
      ["no phones", offer(good), []],
      ["another device of the account", offer(good, peer(thief)), keys],
      ["a device whose ID and key differ", offer(good, peer(thief, { deviceId: deviceId(device) })), keys],
      ["another account", offer(by(approved.privateKey, approved.key, { ...scope, workspace: "1".repeat(32) })), keys],
      ["another service", offer(by(approved.privateKey, approved.key, { ...scope, origin: "https://other.example.test" })), keys],
      ["another product", offer(good, peer(device, { product: "dormer" })), keys],
      ["the directory's own identity", offer([phoneCapability], peer(device, {
        identity: { publicKey: approved.key, signature: signature(approved.privateKey, approved.key, device).toString("base64url") },
      })), keys],
      ["Federation", offer(["federation"]), keys],
    ];
    for (const [who, session, list] of refused) expect(vouchedPhone(session, list, scope), who).toBeUndefined();
  });

  it("is refused after any change to what it asks for", () => {
    const text = fc.stringMatching(/^[a-z][a-z0-9._-]{0,31}$/);
    fc.assert(fc.property(fc.nat(good.length - 1), text, fc.constantFrom("replace", "add", "drop"), (at, name, how) => {
      fc.pre(!good.includes(name));
      const next = good.slice();
      next.splice(at, how === "add" ? 0 : 1, ...(how === "drop" ? [] : [name]));
      expect(vouchedPhone(offer(next), keys, scope)).toBeUndefined();
    }), { numRuns: 50 });
  });
});

describe("one offer, one route", () => {
  const link = { ended: new Promise<void>(() => {}), close() {} };
  // Every kind of offer against every kind of standing the device can have.
  const asks = { phone: good, federation: ["federation"], both: [...good, "federation"], neither: ["view"] };
  for (const [ask, requested] of Object.entries(asks)) {
    for (const trusted of [false, true]) for (const paired of [false, true]) for (const open of [false, true]) {
      it(`${ask}, ${trusted ? "a" : "no"} Federation peer, ${paired ? "an" : "no"} approved phone, phones ${open ? "on" : "off"}`, async () => {
        const seen: string[] = [];
        const rendezvous = new ConnectRendezvous({
          presence: { offer: async () => { throw new Error("unused"); } },
          trusted: () => trusted,
          answer: async () => { seen.push("federation"); return link; },
          phones: open ? {
            admit: session => vouchedPhone(session, paired ? keys : [], scope),
            answer: async key => { seen.push("phone " + key); return link; },
          } : undefined,
          api: {
            identityOf: () => "pin", localTime: at => at, devices: async () => [],
            accept: async (_id, granted) => { seen.push("grants " + granted.join()); return {} as Session; },
            decline: async () => { seen.push("declined"); }, end: async () => undefined,
            join: async () => ({ expiresAt: Date.now() + 1000 }) as Join,
          },
        });
        await rendezvous.offered(offer(requested));
        rendezvous.close();
        expect(seen).toEqual(ask === "federation" && trusted ? ["grants federation", "federation"]
          : ask === "phone" && paired && open ? ["grants phone", "phone " + approved.key] : ["declined"]);
      });
    }
  }
});
