import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { FEDERATION_CAPABILITIES, type FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3CoreFeature, Pwf3GrantScope, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { authorizeNative } from "@pwragent/federation/pwf3-transport/native-rpc";
import { decodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeWireError } from "@pwragent/federation/pwf3/codec";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { phoneOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { openViewer } from "../../../../../packages/federation/relay/viewer";
import { bindApplication } from "../federation/pwf3-application";
import { gatewayPin, nativeScopes, ProductionPolicy, trustedPeerPin } from "../federation/pwf3-production-policy";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { phoneIdentity } from "./helpers/connect-phone";

function pair() {
  const keys = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

it.each([
  ["safeStorage", "current"], ["file-key", "current"],
  ["file-key", "current uncompressed"], ["file-key", "current bare carrier"],
  ["file-key", "v1.6.32 client"], ["file-key", "v1.6.32 server"],
  ["file-key", "v1.6.33 client"], ["file-key", "v1.6.33 server"],
] as const)("negotiates %s with %s and tears down a revoked session", async (backend, scenario) => {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-policy-"));
  const policy = new ProductionPolicy();
  const keys = pair();
  const current = scenario.startsWith("current");
  const uncompressed = scenario === "current uncompressed";
  const bare = scenario === "current bare carrier";
  let app: ReturnType<typeof bindApplication> | undefined;
  let available = false;
  const build = () => policy.build({
    readSecretStorageState: () => ({ available, encrypted: true, backend }),
    getOrCreateFederationIdentityKeyPair: async () => keys,
  }, "host", directory, [], pin => pin, undefined, uncompressed ? { compressionEnabled: false } : undefined);
  try {
    expect(build()).toBeUndefined();
    available = true;
    const config = build()!;
    const viewer = Pwf3IdentityKeyStore.fromPem("viewer", pair().privateKeyPem);
    const scopes = current ? 65n : 67n;
    await config.pairing.enroll({ ...viewer, name: "viewer", scopes });
    expect(build()!.pins()[0]).toMatchObject({ id: "viewer", scopes });
    await expect(config.pairing.enroll({ ...viewer, name: "viewer", scopes: 1n })).rejects.toThrow();
    const identity = await config.keys.loadOrCreate();
    if (!bare) {
      app = bindApplication(policy, config, {
        originRoot: join(directory, "origins"), capabilities: () => undefined, callbacks: () => ({}), directory: () => [],
      } as unknown as Parameters<typeof bindApplication>[2]);
      expect(config.features).toBe(uncompressed ? 0x2decn : 0x2dedn);
    }
    const close = vi.fn();
    const queue: (() => void)[] = [];
    function port(remote: () => Session) {
      return { close, pause() {}, resume() {}, write(bytes: Buffer, done: () => void) {
        queue.push(() => { remote().receive(bytes); done(); });
      } };
    }
    // Historical desktop offers. Connect v3 shipped in v1.6.33 and
    // negotiates independently of history and directory metadata.
    const published = {
      profiles: new Map(Array.from({ length: 13 }, (_, i) => [
        i + 1, i === 1 ? 2 : i === 12 && scenario.startsWith("v1.6.33") ? 3 : 1,
      ] as const)),
      features: 0x1e8n, // bound desktop, compression disabled
    };
    const server: Session = new Session(port(() => client), {
      ...config, identity, ...(scenario.endsWith("server") && published),
    });
    const replies: number[] = [];
    const client: Session = new Session(port(() => server), {
      ...config, ...(scenario.endsWith("client") && published),
      async handle(frame) {
        const error = decodeWireError(frame.payload);
        if (error.ok) replies.push(error.value.code);
      },
      identity: viewer, pins: () => [{ ...identity, scopes }],
    }, { ...identity, scopes });
    const off = config.subscribePins(() => server.refresh());
    try {
      do {
        while (queue.length) queue.shift()!();
        await Promise.resolve();
      } while (queue.length);
      const common = new Map(Array.from({ length: 13 }, (_, i) => [
        i + 1, i === 1 ? (current ? 26 : 2) : (i === 0 || i === 7) && current ? 2
          : i === 10 && current ? 4 : i === 4 && current ? 4 : i === 6 && current ? 3 : i === 12 ? (current ? 28 : scenario.startsWith("v1.6.33") ? 3 : 1) : 1,
      ] as const));
      for (const session of [client, server]) {
        expect(session.features).toBe(!current ? 0x1e8n : bare ? 0x1adn : uncompressed ? 0x2decn : 0x2dedn);
        expect(session.profiles).toEqual(common);
      }
      expect(client.peerRole).toBe(4);
      const key = tuple("t", "codex");
      for (const [session, direction] of [[client, "outgoing"], [server, "incoming"]] as const) {
        expect(authorizeNative(session, direction, "thread.describe", tuple(key, true))).toBeUndefined();
        // Mixed pairs have transcript access. Current pairs exercise scope narrowing.
        expect(authorizeNative(session, direction, "thread.history", tuple(key, 1)))
          .toBe(current ? WireErrorCode.ERR_SCOPE_DENIED : undefined);
        expect(authorizeNative(session, direction, "thread.history", tuple(key, 1, undefined, undefined, true)))
          .toBe(current ? WireErrorCode.ERR_SCOPE_DENIED : WireErrorCode.ERR_PROFILE_UNSUPPORTED);
      }
      expect(server.peer).toBe("viewer");
      if (bare) {
        client.request(1, "thread.describe", 1000, tuple(tuple("t", "codex"), true), client.signal);
        do {
          while (queue.length) queue.shift()!();
          await new Promise(resolve => setImmediate(resolve));
        } while (queue.length);
        expect(replies).toEqual([WireErrorCode.ERR_PROFILE_UNSUPPORTED]);
      }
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
    app?.dispose();
    rmSync(directory, { recursive: true, force: true });
  }
});

// Other implementations read these numbers from the RFC. A version bump that
// misses the document leaves it describing a build that nobody ships.
it("makes the desktop and verified phone offers listed in RFC 6.1", async () => {
  const rfc = readFileSync(new URL("../../../../../docs/rfc/pwragent-federation-protocol-v3.md", import.meta.url), "utf8");
  const assigned = Array.from(rfc.matchAll(/^\| `(\d+)` \| `(CORE_[A-Z0-9_]+)` \|/gm),
    ([, bit, name]) => [name, 1n << BigInt(bit)]);
  expect(assigned).toEqual(Object.entries(Pwf3CoreFeature));
  expect(rfc).toContain("| `" + assigned.length + "..63` | Reserved |");
  const listed = Object.fromEntries(Array.from(
    rfc.matchAll(/^\| (Current desktop|Verified phone) \| `(0x[\da-f]+)` \| `\{([\d:,]+)\}` \| (\d+) \|$/gm),
    ([, name, features, profiles, scopes]) => [name, {
      features: BigInt(features), scopes: BigInt(scopes),
      profiles: new Map(profiles.split(",").map(entry => entry.split(":").map(Number) as [number, number])),
    }]));
  const offer = ({ features, profiles, scopes }: { features?: bigint; profiles?: ReadonlyMap<number, number>; scopes: bigint }) =>
    ({ features, scopes, profiles: new Map(profiles) });

  const directory = mkdtempSync(join(tmpdir(), "pwf3-offers-"));
  const policy = new ProductionPolicy();
  const keys = pair();
  const abort = new AbortController();
  const config = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => keys,
  }, "host", directory, [], pin => pin)!;
  const app = bindApplication(policy, config, {
    originRoot: join(directory, "origins"), capabilities: () => undefined, callbacks: () => ({}), directory: () => [],
    historySearch: () => { throw new Error("An offer cannot read history"); },
    routing: { local: "host" }, connectThreads: { threads: {}, onChanged: () => () => {} },
  } as unknown as Parameters<typeof bindApplication>[2]);
  try {
    expect(offer(config)).toEqual(listed["Current desktop"]);
    expect(config.receiveScopes).toBe(listed["Current desktop"].scopes);

    const identity = Pwf3IdentityKeyStore.fromPem(randomUUID(), keys.privateKeyPem);
    const ingress = (verified: boolean, services = true) => phoneOptions({
      identity, origin: "null", signal: abort.signal, dashboard: true, historyWindow: true, services, handle: async () => {},
      local: { pins: () => [], pairing: () => false, observe() {}, subscribe: () => () => {} },
    }, () => [], verified);
    expect(offer(ingress(true))).toEqual(listed["Verified phone"]);
    // A verified dashboard can negotiate history without the services opt-in.
    expect(offer(ingress(true, false))).toEqual({
      profiles: new Map([[1, 5], [2, 1], [3, 1], [13, 29]]), features: 0x1120n, scopes: 15n,
    });
    // Verified ingress is required for delegated reads and negotiated windows.
    const unverified = new Map(listed["Verified phone"].profiles);
    unverified.set(2, 1);
    unverified.delete(5);
    unverified.delete(10);
    unverified.delete(13);
    expect(offer(ingress(false))).toEqual({ profiles: unverified, features: 0x120n, scopes: 15n });

    const sent = Promise.withResolvers<Uint8Array>();
    const phone = phoneIdentity();
    const opening = openViewer({
      id: identity.id, label: "Gateway", key: Buffer.from(identity.key).toString("base64url"),
      hostname: "gateway.example.com", protocol: 3, provisioned: true,
    }, {
      key: phone.key, sign: async () => new Uint8Array(64),
      socket: Object.assign(new EventTarget(), {
        protocol: "pwragent-fed.v3", bufferedAmount: 0, close() {}, send: sent.resolve,
      }),
    }, abort.signal, () => {}, () => {});
    const init = decodeCbor(await Promise.race([sent.promise, opening.then(() => { throw new Error("No ClientInit"); })]));
    abort.abort();
    await expect(opening).rejects.toThrow();
    if (!init.ok || !(init.value instanceof Map)) throw new Error("Invalid ClientInit");
    expect(offer({
      features: BigInt(init.value.get(4) as number), profiles: init.value.get(5) as Map<number, number>,
      scopes: BigInt(init.value.get(6) as number),
    })).toEqual(listed["Verified phone"]);
  } finally {
    abort.abort();
    app.dispose();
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
    expect(defaultConfig?.features).toBe(0x1adn);
    expect(enabledConfig?.features).toBe(0x1adn);
    expect(disabledConfig?.features).toBe(0x1acn);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("refuses memory secret storage by default and only allows it when explicitly opted in for unpackaged E2E", () => {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-policy-memory-"));
  const policy = new ProductionPolicy();
  const keys = pair();
  const memorySettings = {
    readSecretStorageState: () => ({ available: true, encrypted: false, backend: "memory" as const }),
    getOrCreateFederationIdentityKeyPair: async () => keys,
  };
  const unavailableSettings = {
    readSecretStorageState: () => ({ available: false, encrypted: false, backend: "unavailable" as const }),
    getOrCreateFederationIdentityKeyPair: async () => keys,
  };
  try {
    expect(policy.build(memorySettings, "host", directory, [], pin => pin)).toBeUndefined();
    expect(policy.build(memorySettings, "host", directory, [], pin => pin, undefined, {
      allowUnpackagedE2eMemorySecretStorage: false,
    })).toBeUndefined();
    expect(policy.build(unavailableSettings, "host", directory, [], pin => pin, undefined, {
      allowUnpackagedE2eMemorySecretStorage: true,
    })).toBeUndefined();
    expect(policy.build(memorySettings, "host", directory, [], pin => pin, undefined, {
      allowUnpackagedE2eMemorySecretStorage: true,
    })).toBeDefined();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
