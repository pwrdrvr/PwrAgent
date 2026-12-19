import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, onTestFinished } from "vitest";
import { guardMutation, stampOrigin } from "@pwragent/federation/pwf3-navigation/origin";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import {
  FEDERATION_CAPABILITIES,
  type FederationCapability,
  type FederationPeerRole,
  type FederationRequestEnvelope,
} from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy, trustedPeerPin } from "../federation/pwf3-production-policy";
import { ThreadOrigins } from "../federation/pwf3-thread-origins";
import { Pwf3NavigationBridge } from "../federation/pwf3-navigation-bridge";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { NavigationQueryPool } from "../app-server/navigation-query-pool";
import { createCollectionService } from "../app-server/pwf3-collection-service";

function keypair(id: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, pem, privateKeyPem, key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

function envelope(sourceInstanceId: string, method: string, params: Record<string, unknown>): FederationRequestEnvelope {
  return {
    id: `req-${method}`,
    protocolVersion: 1,
    kind: "request",
    sourceInstanceId,
    method,
    params,
    createdAt: Date.now(),
  };
}

function fakeSession(peer: string | undefined, receiveScopes: bigint, peerReceiveScopes = 0n, isClient = false): Session {
  return {
    peer,
    receiveScopes,
    peerReceiveScopes,
    scopes: isClient ? peerReceiveScopes : receiveScopes,
  } as unknown as Session;
}

it("matches the origin-fencing oracle across scopes, authority, direction, and spoofed params", () => {
  const scopeBits = [
    Pwf3GrantScope.SCOPE_NAV_READ,
    Pwf3GrantScope.SCOPE_TRANSCRIPT_READ,
    Pwf3GrantScope.SCOPE_THREAD_OPERATE,
    Pwf3GrantScope.SCOPE_THREAD_MANAGE,
    Pwf3GrantScope.SCOPE_PEER_ADMIN,
  ];
  const scopeArb = fc.integer({ min: 0, max: (1 << scopeBits.length) - 1 }).map(bits =>
    scopeBits.reduce((mask, scope, index) => (bits & (1 << index)) ? mask | scope : mask, 0n),
  );
  const originKindArb = fc.constantFrom<"local" | "self" | "other">("local", "self", "other");
  const spoofArb = fc.constantFrom<"none" | "link_origin" | "linkOriginId">("none", "link_origin", "linkOriginId");
  const authorityArb = fc.constantFrom<undefined | false | true>(undefined, false, true);

  fc.assert(
    fc.property(
      scopeArb,
      scopeArb,
      fc.boolean(),
      authorityArb,
      originKindArb,
      spoofArb,
      (receiveScopes, peerReceiveScopes, isClient, fullThreadAccess, originKind, spoof) => {
        const peer = "peer_a";
        const session = fakeSession(peer, receiveScopes, peerReceiveScopes, isClient);
        const authority = fullThreadAccess === undefined ? undefined : { fullThreadAccess };
        const expectedUnfenced = Boolean(receiveScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN)
          || (fullThreadAccess === true && Boolean(receiveScopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE));

        const stamped = stampOrigin(session, { title: "t" }, authority);
        expect(stamped.link_origin).toBe(expectedUnfenced ? undefined : peer);
        expect(Reflect.set(stamped, "link_origin", "peer_b")).toBe(false);

        const threadOrigin = originKind === "local" ? undefined : originKind === "self" ? peer : "peer_b";
        const patch = spoof === "none" ? { threadId: "t1" } : { threadId: "t1", [spoof]: peer };
        const expectedAllowed = spoof === "none" && (expectedUnfenced || threadOrigin === peer);

        if (expectedAllowed) {
          expect(() => guardMutation(session, { link_origin: threadOrigin }, patch, authority)).not.toThrow();
        } else {
          expect(() => guardMutation(session, { link_origin: threadOrigin }, patch, authority))
            .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
        }
      },
    ),
    { numRuns: 100 },
  );
});

it("regression counterexample: unfenced full desktop peer with SCOPE_THREAD_OPERATE operates on local thread without SCOPE_PEER_ADMIN", () => {
  const session = fakeSession("peer_a", Pwf3GrantScope.SCOPE_THREAD_OPERATE, 0n, false);
  const stamped = stampOrigin(session, { title: "t" }, { fullThreadAccess: true });
  expect(stamped.link_origin).toBeUndefined();
  expect(() => guardMutation(session, { link_origin: undefined }, { threadId: "local" }, { fullThreadAccess: true })).not.toThrow();
});

it("regression counterexample: initiator-side owner checks receiveScopes rather than remote peerReceiveScopes", () => {
  // Initiator granted 0n inbound to peer_a, while peer_a granted SCOPE_PEER_ADMIN outbound.
  const session = fakeSession("peer_a", 0n, Pwf3GrantScope.SCOPE_PEER_ADMIN, true);
  const stamped = stampOrigin(session, { title: "t" });
  expect(stamped.link_origin).toBe("peer_a");
  expect(() => guardMutation(session, { link_origin: undefined }, { threadId: "local" }))
    .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
});

async function createAppHost() {
  const root = mkdtempSync(join(tmpdir(), "pwf3-origins-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const ownerKeys = keypair("owner");
  const policy = new ProductionPolicy();
  const roles = new Map<string, FederationPeerRole>();
  const peerCaps = new Map<string, FederationCapability[] | undefined>();
  const revokedPeers = new Set<string>();
  const pins = new Map<string, ReturnType<typeof trustedPeerPin>>();
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "safeStorage" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: ownerKeys.privateKeyPem,
      publicKeyPem: ownerKeys.pem,
    }),
  }, "owner", join(root, "policy"), [], pin => pin, () => pins)!;
  const ownerIdentity = await carrier.keys.loadOrCreate();
  const app = bindApplication(policy, carrier, {
    originRoot: join(root, "origins"),
    routing: {
      local: "owner",
      revoked: peer => revokedPeers.has(peer),
      next: peer => peer,
      source: (id, via) => {
        if (revokedPeers.has(id) || revokedPeers.has(via)) return undefined;
        return peerCaps.get(id);
      },
    },
    full: peer => roles.get(peer) === "full",
    capabilities: peer => peerCaps.get(peer),
    directory: () => [],
    resourceCheckoutProtocol: () => undefined,
    todos: async () => [],
    dependencies: async () => [],
    commit: async () => {},
    connected() {},
    disconnected() {},
    callbacks: () => ({ onEnvelope() {} }),
    permissions: () => ({ remoteShells: false, portForwarding: false, filePush: false }),
    services: () => { throw new Error("unused"); },
    pty: () => undefined,
    output() {},
  });
  onTestFinished(() => app.dispose());

  async function connectPeer(
    id: string,
    options: { role?: FederationPeerRole; capabilities?: FederationCapability[]; sasScopes?: bigint },
  ) {
    const peerKeys = keypair(id);
    if (options.role !== undefined) roles.set(id, options.role);
    peerCaps.set(id, options.capabilities);
    const pin = options.sasScopes !== undefined
      ? { id, key: peerKeys.key, scopes: options.sasScopes }
      : trustedPeerPin(id, peerKeys.pem, options.role, options.capabilities ?? [], { remoteShells: false, filePush: false });
    pins.set(id, pin);

    function port(remote: () => Session) {
      return {
        pause() {},
        resume() {},
        close() {},
        write(bytes: Buffer, done: () => void) {
          queueMicrotask(() => {
            remote().receive(bytes);
            done();
          });
        },
      };
    }

    const ready = Promise.withResolvers<Session>();
    const server: Session = new Session(port(() => client), {
      ...carrier,
      identity: ownerIdentity,
      ready(session) {
        carrier.ready!(session);
        ready.resolve(session);
      },
    });
    const client: Session = new Session(port(() => server), {
      identity: peerKeys,
      pins: () => [{ id: "owner", key: ownerKeys.key, scopes: 8191n }],
      scopes: 8191n,
      receiveScopes: 8191n,
      features: carrier.features,
      profiles: carrier.profiles,
      now: () => performance.now(),
      async handle() {},
    }, { id: "owner", key: ownerKeys.key, scopes: 8191n });
    onTestFinished(() => {
      client.close();
      server.close();
    });
    const serverSession = await ready.promise;
    const bridge = app.navigation(id) ?? new Pwf3NavigationBridge(
      serverSession,
      {
        readPwf3: new NavigationQueryPool().readPwf3.bind(new NavigationQueryPool()),
        readCollection: (req, sources, p, cb) => createCollectionService().read(`federation:${p}`, req, sources, cb, p !== undefined),
      },
      new LiveCollections(),
      () => serverSession.allocateRpcId(),
    );
    onTestFinished(() => {
      if (!app.navigation(id)) bridge.dispose();
    });
    return { id, serverSession, client, bridge, pin };
  }

  return { root, app, roles, peerCaps, revokedPeers, connectPeer };
}

it("allows role: full PWF3 peers on local and cross-full-peer threads without granting SCOPE_PEER_ADMIN", async () => {
  const host = await createAppHost();
  const peerA = await host.connectPeer("desktop_a", { role: "full", capabilities: [...FEDERATION_CAPABILITIES] });
  const peerB = await host.connectPeer("desktop_b", { role: "full", capabilities: [...FEDERATION_CAPABILITIES] });

  // Neither full peer receives host-admin SCOPE_PEER_ADMIN.
  expect(peerA.serverSession.receiveScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(0n);
  expect(peerA.serverSession.receiveScopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE).toBe(Pwf3GrantScope.SCOPE_THREAD_OPERATE);

  const localMethods: Array<[string, Record<string, unknown>]> = [
    ["backend.startTurn", { backend: "codex", threadId: "local_thread", input: [{ type: "text", text: "hi" }] }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "list" }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "active" }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "create" }],
    ["backend.retainThreadBranchDrift", { backend: "codex", threadId: "local_thread" }],
    ["backend.updateThreadExpectedBranch", { backend: "codex", threadId: "local_thread", expectedBranch: "main" }],
    ["backend.readThreadPullRequestMergeV1", { backend: "codex", threadId: "local_thread" }],
  ];
  for (const [method, params] of localMethods) {
    expect(() => host.app.origins.authorize(peerA.bridge, envelope(peerA.id, method, params), "turn_control"), method)
      .not.toThrow();
  }

  // A thread created by full peer A is not stamped with a fencing link_origin,
  // so full peer B can operate on it without origin mismatch.
  const complete = host.app.origins.authorize(
    peerA.bridge,
    envelope(peerA.id, "backend.startThread", { backend: "codex" }),
    "turn_control",
  )!;
  complete({ backend: "codex", threadId: "created_by_a" });
  expect(host.app.origins.get("codex", "created_by_a")).toBeUndefined();
  expect(() => host.app.origins.authorize(
    peerB.bridge,
    envelope(peerB.id, "backend.startTurn", { backend: "codex", threadId: "created_by_a" }),
    "turn_control",
  )).not.toThrow();

  // Passing link_origin or linkOriginId is always rejected, even for full peers.
  for (const key of ["link_origin", "linkOriginId"]) {
    expect(() => host.app.origins.authorize(
      peerA.bridge,
      envelope(peerA.id, "backend.startTurn", { backend: "codex", threadId: "local_thread", [key]: peerA.id }),
      "turn_control",
    )).toThrow();
    expect(() => host.app.origins.authorize(
      peerA.bridge,
      envelope(peerA.id, "backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "list", [key]: peerA.id }),
      "turn_control",
    )).toThrow();
  }
});

it("keeps contained, SAS-only guest, downgraded, and relayed restricted peers strictly origin-fenced", async () => {
  const host = await createAppHost();
  const fullPeer = await host.connectPeer("desktop_full", { role: "full", capabilities: [...FEDERATION_CAPABILITIES] });
  const contained = await host.connectPeer("contained_peer", { role: "contained", capabilities: [...FEDERATION_CAPABILITIES] });
  const guest = await host.connectPeer("sas_guest", {
    // SAS-only peer has SCOPE_THREAD_OPERATE | SCOPE_THREAD_MANAGE (15n) but no desktop role/capabilities.
    sasScopes: Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ
      | Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_THREAD_MANAGE,
  });

  // Guest creates a thread: owner stamps link_origin = "sas_guest" and persists it.
  const complete = host.app.origins.authorize(
    guest.bridge,
    envelope(guest.id, "backend.startThread", { backend: "codex" }),
    "turn_control",
  )!;
  complete({ backend: "codex", threadId: "guest_thread" });
  expect(host.app.origins.get("codex", "guest_thread")).toBe("sas_guest");
  expect(new ThreadOrigins(join(host.root, "origins")).get("codex", "guest_thread")).toBe("sas_guest");

  // Guest can mutate its own thread, and full desktop peers can operate on it too.
  expect(() => host.app.origins.authorize(
    guest.bridge,
    envelope(guest.id, "backend.startTurn", { backend: "codex", threadId: "guest_thread" }),
    "turn_control",
  )).not.toThrow();
  expect(() => host.app.origins.authorize(
    fullPeer.bridge,
    envelope(fullPeer.id, "backend.startTurn", { backend: "codex", threadId: "guest_thread" }),
    "turn_control",
  )).not.toThrow();

  // Contained and guest peers are rejected with ERR_LINK_ORIGIN_FENCED on local threads and other peers' threads.
  const fencedMutations: Array<[string, Record<string, unknown>]> = [
    ["backend.startTurn", { backend: "codex", threadId: "local_thread" }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "create" }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "check_notices" }],
    ["backend.retainThreadBranchDrift", { backend: "codex", threadId: "local_thread" }],
    ["backend.updateThreadExpectedBranch", { backend: "codex", threadId: "local_thread", expectedBranch: "main" }],
    ["backend.startTurn", { backend: "codex", threadId: "other_peer_thread" }],
  ];
  for (const peer of [contained, guest]) {
    for (const [method, params] of fencedMutations) {
      expect(() => host.app.origins.authorize(peer.bridge, envelope(peer.id, method, params), "turn_control"), `${peer.id}:${method}`)
        .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
    }
    // Contained peer cannot mutate guest's thread either.
    if (peer === contained) {
      expect(() => host.app.origins.authorize(
        contained.bridge,
        envelope(contained.id, "backend.startTurn", { backend: "codex", threadId: "guest_thread" }),
        "turn_control",
      )).toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
    }
    // Passing link_origin or linkOriginId is always rejected.
    expect(() => host.app.origins.authorize(
      peer.bridge,
      envelope(peer.id, "backend.startTurn", { backend: "codex", threadId: "guest_thread", link_origin: peer.id }),
      "turn_control",
    )).toThrow();
    expect(() => host.app.origins.authorize(
      peer.bridge,
      envelope(peer.id, "backend.startTurn", { backend: "codex", threadId: "guest_thread", linkOriginId: peer.id }),
      "turn_control",
    )).toThrow();
  }

  // Read-only methods under turn_control are never blocked as origin-fenced mutations.
  for (const [method, params] of [
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "list" }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "active" }],
    ["backend.manageThreadDependencies", { backend: "codex", threadId: "local_thread", action: "read_turn" }],
    ["backend.readThreadPullRequestMergeV1", { backend: "codex", threadId: "local_thread" }],
    ["backend.manageThreadPrWatchesV1", { backend: "codex", threadId: "local_thread", action: "history" }],
  ] as const) {
    expect(() => host.app.origins.authorize(guest.bridge, envelope(guest.id, method, { ...params }), "turn_control"), method)
      .not.toThrow();
  }

  // A relayed request originating from a contained peer cannot borrow the full relay's unfenced authority.
  expect(() => host.app.origins.authorize(
    fullPeer.bridge,
    envelope(contained.id, "backend.startTurn", { backend: "codex", threadId: "local_thread" }),
    "turn_control",
  )).toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));

  // Downgrading a full peer to contained immediately re-enables origin fencing.
  host.roles.set(fullPeer.id, "contained");
  expect(() => host.app.origins.authorize(
    fullPeer.bridge,
    envelope(fullPeer.id, "backend.startTurn", { backend: "codex", threadId: "local_thread" }),
    "turn_control",
  )).toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
});
