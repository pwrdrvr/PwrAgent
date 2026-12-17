import { randomBytes, randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { PhonePairing } from "../federation/connect-pairing";

it("requires an unexpired QR and explicit approval of exactly the signed device for this owner", () => {
  let now = 100;
  const pairing = new PhonePairing(() => now);
  const owner = randomUUID();
  const key = randomBytes(32);
  for (const expired of [false, true]) {
    for (const another of [false, true]) {
      for (const replace of [false, true]) {
        const nonce = pairing.begin().nonce;
        const id = "pair-" + nonce;
        pairing.observe({ id: "device-" + nonce, key });
        expect(pairing.current?.candidate).toBeUndefined();
        pairing.observe({ id, key });
        const first = pairing.current!.candidate!;
        pairing.observe({ id, key: randomBytes(32) });
        expect(pairing.current!.candidate).toEqual(first);
        if (expired) now += 300_001;
        if (replace) pairing.begin();
        const approved = pairing.consume(another ? owner : nonce, first.key);
        expect(approved).toBe(expired || another || replace ? undefined : key.toString("base64url"));
        if (approved) expect(pairing.consume(nonce, first.key)).toBeUndefined();
      }
    }
  }
});
