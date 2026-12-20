import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FEDERATION_CAPABILITIES, type FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, Pwf3ProfileId, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { decodeWireError } from "@pwragent/federation/pwf3/codec";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { gatewayPin, nativeScopes, ProductionPolicy, trustedPeerPin } from "../federation/pwf3-production-policy";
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
    const replies: number[] = [];
    const client: Session = new Session(port(() => server), {
      ...config,
      async handle(frame) {
        const error = decodeWireError(frame.payload);
        if (error.ok) replies.push(error.value.code);
      },
      identity: viewer, pins: () => [{ ...identity, scopes: 65n }],
    }, { ...identity, scopes: 65n });
    const off = config.subscribePins(() => server.refresh());
    try {
      do {
        while (queue.length) queue.shift()!();
        await Promise.resolve();
      } while (queue.length);
      expect(client.features).toBe(0x1a9n);
      expect(client.peerRole).toBe(4);
      const expected = new Map<number, number>(Array.from({ length: 13 }, (_, i) => [i + 1, 1]));
      expected.set(Pwf3ProfileId.THREADS_CORE, 2);
      expected.set(Pwf3ProfileId.CONNECT, 3);
      expect(client.profiles).toEqual(expected);
      expect(server.peer).toBe("viewer");
      client.request(1, "thread.describe", 1000, tuple(tuple("t", "codex"), true), client.signal);
      do {
        while (queue.length) queue.shift()!();
        await new Promise(resolve => setImmediate(resolve));
      } while (queue.length);
      expect(replies).toEqual([WireErrorCode.ERR_PROFILE_UNSUPPORTED]);
      expect(close).not.toHaveBeenCalled();
      policy.changeGrant("viewer", 1n);
      do {
        while (queue.length) queue.shift()!();
        await Promise.resolve();
      } while (queue.length);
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

it("binds migration to both identities, the authenticated session and the narrower grant", async () => {
  const { migrationProof, verifyMigration } = await import("../federation/pwf3-migration");
  const keys = pair();
  const identity = Pwf3IdentityKeyStore.fromPem("client", keys.privateKeyPem);
  const pin = gatewayPin(identity.id, keys.publicKeyPem, 1n);
  expect(pin.scopes).toBe(1n);
  const proof = migrationProof(identity, "gateway", "live", 65n);
  const check = (value: unknown, session = "live", recipient = "gateway") =>
    verifyMigration(value, pin, keys.publicKeyPem, recipient, session);
  expect(check(proof)).toEqual(pin);
  expect(() => check(proof, "old")).toThrow();
  expect(() => check(proof, "live", "relay")).toThrow();
  expect(() => check({ ...proof, scopes: "1" })).toThrow();
  expect(() => check({ ...proof, key: "00".repeat(32) })).toThrow();
  expect(() => check({ ...proof, signature: "A".repeat(88) })).toThrow();
  expect(() => verifyMigration(proof, { ...pin, revoked: true }, keys.publicKeyPem, "gateway", "live")).toThrow();
});

const enabled = {
  remoteShells: true, portForwarding: true, filePush: true, filePull: true,
  peerAdmin: (viewer: string, target: string) => viewer === "operator" && target === "host",
};

it("requires each explicit capability and receiver permission independently", () => {
  const expected: Partial<Record<FederationCapability, bigint>> = {
    thread_navigation: 17n, thread_detail: 3n, turn_control: 4n, remote_project_management_v1: 8n,
    thread_git_actions_v1: 32n, remote_pty: 64n, service_forward_v2: 128n, file_pull: 256n,
    file_push: 512n, turn_input_blobs: 512n, messaging_files: 512n, factory_federation_v2: 1024n,
    messaging_route: 2048n, peer_roles_v1: 4096n,
  };
  expect(Object.values(Pwf3GrantScope)).toHaveLength(13);
  expect(nativeScopes("operator", "host", FEDERATION_CAPABILITIES, enabled)).toBe(8191n);
  for (const cap of FEDERATION_CAPABILITIES) {
    expect(nativeScopes("operator", "host", [cap], enabled), cap).toBe(expected[cap] ?? 0n);
  }
  for (let bits = 0; bits < 16; bits++) {
    const permissions = {
      remoteShells: !!(bits & 1), portForwarding: !!(bits & 2),
      filePull: !!(bits & 4), filePush: !!(bits & 8),
    };
    const caps = ["remote_pty", "service_forward_v2", "file_pull", "file_push", "peer_roles_v1"] as const;
    expect(nativeScopes("operator", "host", caps, permissions)).toBe(BigInt(bits) << 6n);
    expect(nativeScopes("operator", "host", ["turn_input_blobs"], permissions)).toBe(512n);
  }
});

it("binds administration to both identities and never infers it from a legacy role", () => {
  const { publicKeyPem } = pair();
  for (const [viewer, target] of [["guest", "host"], ["operator", "other"]]) {
    expect(nativeScopes(viewer, target, FEDERATION_CAPABILITIES, enabled) & 4096n).toBe(0n);
  }
  for (const role of [undefined, "contained", "full"] as const) {
    const pin = trustedPeerPin("operator", publicKeyPem, role, FEDERATION_CAPABILITIES, enabled);
    expect(pin.scopes).toBe(role === "full" ? 4095n : 1n);
  }
  expect(trustedPeerPin("empty", publicKeyPem, "full", [], enabled).scopes).toBe(0n);
});

it("advertises CORE_ZSTD by default and omits it when compressionEnabled is false", () => {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-policy-zstd-"));
  const policy = new ProductionPolicy();
  const keys = pair();
  const settings = {
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "safeStorage" as const }),
    getOrCreateFederationIdentityKeyPair: async () => keys,
  };
  try {
    const defaultConfig = policy.build(settings, "host", directory, [], pin => pin);
    const enabledConfig = policy.build(settings, "host", directory, [], pin => pin, undefined, { compressionEnabled: true });
    const disabledConfig = policy.build(settings, "host", directory, [], pin => pin, undefined, { compressionEnabled: false });
    expect(defaultConfig?.features).toBe(0x1a9n);
    expect(enabledConfig?.features).toBe(0x1a9n);
    expect(disabledConfig?.features).toBe(0x1a8n);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
