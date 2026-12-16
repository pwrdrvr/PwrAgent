import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";

function pair() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

it.each(["safeStorage", "file-key"] as const)("requires encrypted %s storage, persists approved pins and tears down a revoked session", async backend => {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-policy-"));
  const policy = new ProductionPolicy();
  const keys = pair();
  let available = false;
  const build = () => policy.build({
    readSecretStorageState: () => ({ available, encrypted: true, backend }),
    getOrCreateFederationIdentityKeyPair: async () => keys,
  }, "host", directory, [], pin => pin);
  try {
    expect(build()).toBeUndefined();
    available = true;
    const config = build()!;
    const viewer = Pwf3IdentityKeyStore.fromPem("viewer", pair().privateKeyPem);
    await config.pairing.enroll({ ...viewer, name: "viewer", scopes: 65n });
    expect(build()!.pins()[0]).toMatchObject({ id: "viewer", scopes: 65n });
    await expect(config.pairing.enroll({ ...viewer, name: "viewer", scopes: 1n })).rejects.toThrow();
    const identity = await config.keys.loadOrCreate();
    const close = vi.fn();
    const queue: (() => void)[] = [];
    function port(remote: () => Session) {
      return { close, pause() {}, resume() {}, write(bytes: Buffer, done: () => void) {
        queue.push(() => { remote().receive(bytes); done(); });
      } };
    }
    const server: Session = new Session(port(() => client), { ...config, identity });
    const client: Session = new Session(port(() => server), { ...config, identity: viewer }, { ...identity, scopes: 65n });
    const off = config.subscribePins(() => server.refresh());
    try {
      while (queue.length) queue.shift()!();
      expect(server.peer).toBe("viewer");
      policy.changeGrant("viewer", 1n);
      while (queue.length) queue.shift()!();
      expect(client.scopes).toBe(1n);
      expect(() => policy.changeGrant("viewer", 65n)).toThrow();
      policy.changeGrant("viewer");
      expect(config.pins()).toEqual([]);
      expect(close).toHaveBeenCalledWith(WireErrorCode.ERR_PEER_REVOKED);
    } finally {
      off();
      server.close();
      client.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
