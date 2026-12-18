import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import type { Identity, Pwf3IdentityKeyStore as KeyStore } from "@pwragent/federation/pwf3-crypto/index";
import type { DesktopSecretStore } from "../settings/desktop-secret-store";

export class Pwf3IdentityKeyStore implements KeyStore {
  private loading?: Promise<Identity>;

  constructor(private readonly id: string, private readonly store: DesktopSecretStore) {}

  loadOrCreate() {
    this.loading ??= this.load().finally(() => { this.loading = undefined; });
    return this.loading;
  }

  static fromPem(id: string, pem: string): Identity {
    const secret = createPrivateKey(pem);
    if (secret.asymmetricKeyType !== "ed25519") throw new Error("Invalid federation identity");
    const key = createPublicKey(secret).export({ type: "spki", format: "der" }).subarray(-32);
    return { id, key, sign: message => sign(null, message, secret) };
  }

  private async load(): Promise<Identity> {
    const state = this.store.describe();
    if (!state.available || !state.encrypted || (state.backend !== "safeStorage" && state.backend !== "file-key")) {
      throw new Error("PWF3 requires OS secret storage");
    }
    const slot = "federationInstancePrivateKey";
    let pem = await this.store.getSecret(slot);
    if (!pem) {
      if (await this.store.hasSecret(slot) || this.store.getSecretAccessError?.(slot)) {
        throw new Error("Existing federation identity inaccessible");
      }
      const generated = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      await this.store.setSecret(slot, generated);
      pem = await this.store.getSecret(slot);
      if (pem !== generated) throw new Error("Federation identity persistence failed");
    }
    return Pwf3IdentityKeyStore.fromPem(this.id, pem);
  }
}
