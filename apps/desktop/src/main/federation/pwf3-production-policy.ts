import type { FederationCapability, FederationPeerRole, FederationReceiverPermissions } from "@pwragent/shared/contracts/federation";
import { PWF3_CONNECT_DESKTOP_VERSION, PWF3_GIT_WORKSPACE_VERSION, PWF3_LINK_REFUSAL_VERSION, PWF3_SCHEDULED_RETURN_VERSION, Pwf3CoreFeature, Pwf3GrantScope, Pwf3PeerRole, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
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
const ceiling = Object.values(Pwf3GrantScope).reduce<bigint>((mask, scope) => mask | scope, 0n);

type Permissions = FederationReceiverPermissions & {
  // No legacy receiver setting delegates membership or host administration.
  peerAdmin?: (viewer: string, target: string) => boolean;
};

const grants = {
  SCOPE_NAV_READ: caps => caps.has("thread_navigation") || caps.has("thread_detail"),
  SCOPE_TRANSCRIPT_READ: caps => caps.has("thread_detail"),
  SCOPE_THREAD_OPERATE: caps => caps.has("turn_control"),
  SCOPE_THREAD_MANAGE: caps => caps.has("remote_project_management_v1"),
  SCOPE_GIT_READ: caps => caps.has("thread_navigation"),
  SCOPE_GIT_WRITE: caps => caps.has("thread_git_actions_v1"),
  SCOPE_PTY_OPERATE: (caps, p) => p.remoteShells === true && caps.has("remote_pty"),
  SCOPE_TCP_FORWARD: (caps, p) => p.portForwarding === true && caps.has("service_forward_v2"),
  SCOPE_BLOB_READ: (caps, p) => p.filePull === true && caps.has("file_pull"),
  // ResourceRpc additionally checks the exact purpose at every hop. Inbox
  // and messaging transfers cannot be redeemed as arbitrary file pushes.
  SCOPE_BLOB_WRITE: (caps, p) => caps.has("turn_input_blobs") || caps.has("messaging_files")
    || (p.filePush === true && caps.has("file_push")),
  SCOPE_FACTORY_OPERATE: caps => caps.has("factory_federation_v2"),
  SCOPE_MESSAGING_MANAGE: caps => caps.has("messaging_route"),
  SCOPE_PEER_ADMIN: (caps, p, viewer, target) => caps.has("peer_roles_v1") && p.peerAdmin?.(viewer, target) === true,
} satisfies Record<keyof typeof Pwf3GrantScope, (caps: ReadonlySet<FederationCapability>,
  permissions: Permissions, viewer: string, target: string) => boolean>;

export function nativeScopes(viewer: string, target: string, capabilities: readonly FederationCapability[],
  permissions: Permissions = { remoteShells: false, filePush: false }): bigint {
  if (!viewer || !target || viewer === target) return 0n;
  return capabilityMask(viewer, target, capabilities, permissions);
}

function capabilityMask(viewer: string, target: string, capabilities: readonly FederationCapability[], permissions: Permissions) {
  const caps = new Set(capabilities);
  let mask = 0n;
  for (const name of Object.keys(grants) as (keyof typeof grants)[]) {
    if (grants[name](caps, permissions, viewer, target)) mask |= Pwf3GrantScope[name];
  }
  return mask;
}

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

// The configured gateway pin doubles as the migration offer. Preserve its
// existing duplex transport limits. In particular, expanding the native
// ceiling must not grant new authority to an already configured gateway.
export const gatewayOffer = Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ
  | Pwf3GrantScope.SCOPE_GIT_READ | Pwf3GrantScope.SCOPE_PTY_OPERATE | Pwf3GrantScope.SCOPE_TCP_FORWARD
  | Pwf3GrantScope.SCOPE_BLOB_READ | Pwf3GrantScope.SCOPE_BLOB_WRITE;

export function gatewayPin(id: string, pem: string, scopes: bigint = gatewayOffer): Pin {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected Ed25519 gateway");
  return { id, key: key.export({ type: "spki", format: "der" }).subarray(-32), scopes: scopes & ceiling };
}

export function trustedPeerPin(id: string, pem: string, role: FederationPeerRole | undefined,
  capabilities: readonly FederationCapability[], permissions: FederationReceiverPermissions, threadManage = false,
  peerAdmin = false): Pin {
  const pin = gatewayPin(id, pem);
  // A legacy trust record has no explicit native administration grant.
  const scopes = role === "full"
    ? capabilityMask(id, "", capabilities, {
      ...permissions,
      peerAdmin: peerAdmin ? () => true : undefined,
    }) | (threadManage ? Pwf3GrantScope.SCOPE_THREAD_MANAGE : 0n)
    : Pwf3GrantScope.SCOPE_NAV_READ;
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

  attachStreams(deliver: Parameters<typeof realtimeBridge>[0],
    forward?: Parameters<typeof realtimeBridge>[1]) {
    if (this.handlers.has(4) || this.handlers.has(5)) throw new Error("Streams already attached");
    const blobs = new BlobBridge();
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
    restrict: (pin: Pin) => Pin, trustedPeers?: () => Map<string, Pin | undefined>,
    options?: { compressionEnabled?: boolean }) {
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
      features: 168n | Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_COLLECTION_DELTA
        | (options?.compressionEnabled !== false ? Pwf3CoreFeature.CORE_ZSTD : 0n),
      profiles: new Map(Object.values(Pwf3ProfileId).map(profile => [
        profile, profile === Pwf3ProfileId.CONNECT ? PWF3_CONNECT_DESKTOP_VERSION : profile === Pwf3ProfileId.THREADS_CORE ? PWF3_SCHEDULED_RETURN_VERSION
          : profile === Pwf3ProfileId.WORKSPACE_GIT ? PWF3_GIT_WORKSPACE_VERSION
          : profile === Pwf3ProfileId.MESSAGING ? 3 : profile === Pwf3ProfileId.NAVIGATION ? 2
          : profile === Pwf3ProfileId.REALTIME_TCP ? PWF3_LINK_REFUSAL_VERSION : 1,
      ])),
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
