import { createHash, randomBytes } from "node:crypto";
import type { Peer } from "@pwragent/federation/pwf3-crypto/index";

interface PendingPhone {
  nonce: string;
  expires: number;
  candidate?: { key: string; code: string };
}

// A QR pins this computer. It is not a credential. The owner must also
// approve the matching signed phone identity before any RPC is admitted.
export class PhonePairing {
  private pending?: PendingPhone;
  constructor(private readonly now: () => number = Date.now) {}

  get current() {
    if (this.pending && this.pending.expires <= this.now()) this.cancel();
    return this.pending;
  }

  cancel() { this.pending = undefined; }

  begin() {
    return this.pending = { nonce: randomBytes(24).toString("base64url"), expires: this.now() + 300000 };
  }

  observe = (peer: Peer, ownerKey?: string) => {
    const pending = this.current;
    if (!pending || pending.candidate || peer.id !== "pair-" + pending.nonce || peer.key.length !== 32) return;
    const key = Buffer.from(peer.key).toString("base64url");
    const code = createHash("sha256").update("PwrAgent pairing v3/" + pending.nonce + "/" + key + (ownerKey ? "/" + ownerKey : ""))
      .digest("hex").slice(0, 8).toUpperCase();
    pending.candidate = { key, code };
  };

  consume(nonce: string, key: string) {
    const current = this.current;
    if (!current?.candidate || current.nonce !== nonce || current.candidate.key !== key) return;
    this.cancel();
    return key;
  }
}
