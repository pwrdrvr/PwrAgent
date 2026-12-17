import type { FederationCapability, FederationPeerRole, FederationReceiverPermissions } from "@pwragent/shared/contracts/federation";
import { Pwf3CoreFeature, Pwf3GrantScope, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { createHash, createPublicKey, randomUUID } from "node:crypto";
import { renameSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Enrollment, Pin } from "@pwragent/federation/pwf3-crypto/index";
import type { PairingPolicy } from "@pwragent/federation/pwf3-transport/pairing-http";
import type { Options } from "@pwragent/federation/pwf3-transport/session";
import type { DesktopSettingsService } from "../settings/desktop-settings-service";
import { realtimeBridge } from "./pwf3-realtime-bridge";
import { BlobBridge } from "./pwf3-blob-bridge";
import type { CarrierConfig } from "./pwf3-carrier-host";
import { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";

const applicationLanes = [2, 3, 4, 5];
const ceiling = 1n | 2n | 16n | 64n | 128n | Pwf3GrantScope.SCOPE_BLOB_READ | 512n;
type Settings = Pick<DesktopSettingsService, "readSecretStorageState" | "getOrCreateFederationIdentityKeyPair">;
type Handler = Options["handle"];

export function pairingAuthorities(bound: string, advertised: readonly string[]) {
  const hosts = new Set<string>();
  for (const endpoint of [bound, ...advertised]) {
    try {
      const url = new URL(endpoint);
      if (!["ws:", "wss:", "http:", "https:"].includes(url.protocol)
        || ["0.0.0.0", "[::]"].includes(url.hostname) || url.port === "0") continue;
      hosts.add(url.host);
    } catch {
      // Unparseable addresses cannot authorize a Host header.
    }
  }
  return [...hosts];
}

export function gatewayPin(id: string, pem: string): Pin {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 gateway");
  return { id, key: key.export({ type: "spki", format: "der" }).subarray(-32), scopes: ceiling };
}

export function trustedPeerPin(id: string, pem: string, role: FederationPeerRole | undefined,
  capabilities: readonly FederationCapability[], permissions: FederationReceiverPermissions): Pin {
  const pin = gatewayPin(id, pem);
  let scopes = 1n;
  if (role === "full") {
    if (capabilities.includes("thread_detail")) scopes |= 2n;
    if (capabilities.includes("thread_navigation")) scopes |= 16n;
    if (permissions.remoteShells && capabilities.includes("remote_pty")) scopes |= 64n;
    if (permissions.portForwarding && capabilities.includes("service_forward_v2")) scopes |= 128n;
    if (permissions.filePull && capabilities.includes("file_pull")) scopes |= Pwf3GrantScope.SCOPE_BLOB_READ;
    if (capabilities.includes("turn_input_blobs") || (permissions.filePush && capabilities.includes("file_push"))) scopes |= 512n;
  }
  return { ...pin, scopes };
}

// Keep v3 grants separate from legacy capabilities. A successful SAS approval
// must never implicitly enroll a full-access legacy peer.
export class ProductionPolicy {
  private readonly handlers = new Map<number, Handler>();
  private readonly listeners = new Set<() => void>();
  approval?: Pick<PairingPolicy, "approve" | "consumeCode">;

  get gatewayReady() {
    return !!this.approval && applicationLanes.every(lane => this.handlers.has(lane));
  }

  assertApplicationLanesAvailable() {
    if (applicationLanes.some(lane => this.handlers.has(lane))) throw new Error("Lane already registered");
  }

  attachStreams(deliver: Parameters<typeof realtimeBridge>[0], open: ConstructorParameters<typeof BlobBridge>[0],
    forward?: Parameters<typeof realtimeBridge>[1]) {
    if (this.handlers.has(4) || this.handlers.has(5)) throw new Error("Streams already attached");
    const blobs = new BlobBridge(open);
    const removeIo = this.registerPwf3LaneHandler(4, realtimeBridge(deliver, forward));
    const removeBlob = this.registerPwf3LaneHandler(5, blobs.handle);
    return { blobs, dispose() { removeIo(); removeBlob(); } };
  }

  registerPwf3LaneHandler(lane: number, handler: Handler) {
    if (this.handlers.has(lane)) throw new Error("Lane already registered");
    this.handlers.set(lane, handler);
    return () => {
      if (this.handlers.get(lane) === handler) this.handlers.delete(lane);
    };
  }

  setPwf3RpcDelegate(handler: Handler) {
    return this.registerPwf3LaneHandler(2, handler);
  }

  private updateGrant?: (peer: string, scopes: bigint | undefined) => void;

  changeGrant(peer: string, scopes?: bigint) {
    if (!this.updateGrant) throw new Error("PWF3 policy unavailable");
    this.updateGrant(peer, scopes);
    this.refresh();
  }

  // A synchronous refresh may visit many sessions. Share the disk and role
  // reads only during that traversal, keyed by the exact policy build.
  private snapshots?: Map<() => Pin[], Pin[]>;

  refresh() {
    const outer = this.snapshots;
    this.snapshots = new Map();
    try {
      for (const refresh of this.listeners) refresh();
    } finally {
      // A nested grant change invalidates the outer traversal's earlier view.
      outer?.clear();
      this.snapshots = outer;
    }
  }

  build(settings: Settings, id: string, directory: string, hosts: string[],
    restrict: (pin: Pin) => Pin, trustedPeers?: () => Map<string, Pin | undefined>) {
    const state = settings.readSecretStorageState?.();
    if (!state?.available || !state.encrypted || (state.backend !== "safeStorage" && state.backend !== "file-key")) return;
    const root = join(directory, createHash("sha256").update(id).digest("hex"));
    const path = (peer: string) => join(root, createHash("sha256").update(peer).digest("hex") + ".pin");
    const readPins = (): Pin[] => {
      try {
        return readdirSync(root).filter(name => name.endsWith(".pin")).map(name => {
          const file = join(root, name);
          const value = JSON.parse(readFileSync(file, "utf8")) as { id: string; key: string; scopes: string };
          const key = Buffer.from(value.key, "hex");
          if (file !== path(value.id) || key.length !== 32) throw new Error("Invalid federation pin");
          return restrict({ id: value.id, key, scopes: BigInt(value.scopes) & ceiling });
        });
      } catch {
        return [];
      }
    };
    const pins = () => {
      const cached = this.snapshots?.get(readPins);
      if (cached) return cached;
      const trusted = trustedPeers?.();
      const current = readPins().filter(pin => !trusted?.has(pin.id));
      for (const pin of trusted?.values() ?? []) {
        if (pin) current.push(pin);
      }
      this.snapshots?.set(readPins, current);
      return current;
    };
    const enroll = async (peer: Enrollment) => {
      if (trustedPeers?.().has(peer.id) || peer.id === id || peer.key.length !== 32 || (peer.scopes & ~ceiling)) throw new Error("Invalid enrollment");
      mkdirSync(root, { recursive: true, mode: 0o700 });
      const tmp = join(root, randomUUID());
      writeFileSync(tmp, JSON.stringify({
        id: peer.id, key: Buffer.from(peer.key).toString("hex"), scopes: String(peer.scopes),
      }), { flag: "wx", mode: 0o600 });
      try {
        linkSync(tmp, path(peer.id));
      } finally {
        unlinkSync(tmp);
      }
      this.refresh();
    };
    this.updateGrant = (peer, scopes) => {
      const file = path(peer);
      if (scopes === undefined) {
        unlinkSync(file);
        return;
      }
      const value = JSON.parse(readFileSync(file, "utf8")) as { id: string; key: string; scopes: string };
      if (peer !== value.id || scopes < 0n || (scopes & ~BigInt(value.scopes))) throw new Error("Invalid grant");
      const tmp = join(root, randomUUID());
      writeFileSync(tmp, JSON.stringify({ ...value, scopes: String(scopes) }), { flag: "wx", mode: 0o600 });
      renameSync(tmp, file);
    };
    const config: CarrierConfig = {
      keys: {
        async loadOrCreate() {
          const pair = await settings.getOrCreateFederationIdentityKeyPair();
          return Pwf3IdentityKeyStore.fromPem(id, pair.privateKeyPem);
        },
      },
      features: 168n | Pwf3CoreFeature.CORE_NATIVE,
      profiles: new Map(Object.values(Pwf3ProfileId).map(profile => [profile, profile === Pwf3ProfileId.THREADS_CORE ? 2 : 1])),
      supportsNative: method => method === "relay.pty" || method === "relay.tcp",
      role: Pwf3PeerRole.dual, receiveScopes: ceiling, scopes: ceiling,
      now: () => performance.now(),
      pins,
      subscribePins: listener => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
      },
      pairing: {
        hosts, ceiling, name: id, enroll,
        consumeCode: () => {
          if (!this.approval) throw new Error("Pairing disabled");
          return this.approval.consumeCode();
        },
        approve: (...args) => this.approval?.approve(...args) ?? Promise.resolve(false),
      },
      handle: async (frame, signal, session) => {
        const handler = this.handlers.get(frame.lane === 1 && frame.frameType === 8 ? 3 : frame.lane);
        if (!handler) throw new Error("Unsupported federation lane");
        signal.throwIfAborted();
        await handler(frame, signal, session);
      },
    };
    return config;
  }
}
