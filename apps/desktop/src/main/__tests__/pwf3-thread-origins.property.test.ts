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
  const actorKindArb = fc.constantFrom<"omitted" | "direct" | "relayed">("omitted", "direct", "relayed");

  fc.assert(
    fc.property(
      scopeArb,
      scopeArb,
      fc.boolean(),
      authorityArb,
      actorKindArb,
      originKindArb,
      spoofArb,
      (receiveScopes, peerReceiveScopes, isClient, fullThreadAccess, actorKind, originKind, spoof) => {
        const peer = "peer_a";
        const actor = actorKind === "relayed" ? "relayed_peer" : actorKind === "direct" ? peer : undefined;
        const effectiveActor = actor ?? peer;
        const session = fakeSession(peer, receiveScopes, peerReceiveScopes, isClient);
        const authority = fullThreadAccess === undefined && actor === undefined
          ? undefined
          : { ...(fullThreadAccess !== undefined && { fullThreadAccess }), ...(actor !== undefined && { actor }) };
        const isDirectPeer = !actor || actor === peer;
        const expectedUnfenced = (isDirectPeer && Boolean(receiveScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN))
          || (fullThreadAccess === true && Boolean(receiveScopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE));

        const stamped = stampOrigin(session, { title: "t" }, authority);
        expect(stamped.link_origin).toBe(expectedUnfenced ? undefined : effectiveActor);
        expect(Reflect.set(stamped, "link_origin", "peer_b")).toBe(false);

        const threadOrigin = originKind === "local" ? undefined : originKind === "self" ? effectiveActor : "peer_b";
        const patch = spoof === "none" ? { threadId: "t1" } : { threadId: "t1", [spoof]: effectiveActor };
        const expectedAllowed = spoof === "none" && (expectedUnfenced || threadOrigin === effectiveActor);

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

  expect(peerA.serverSession.receiveScopes & Pwf3GrantScope.SCOPE_PEER_ADMIN).toBe(0n);
  expect(peerA.serverSession.receiveScopes & Pwf3GrantScope.SCOPE_THREAD_OPERATE).toBe(Pwf3GrantScope.SCOPE_THREAD_OPERATE);

  expect(() => peerA.bridge.guard({ link_origin: undefined }, { threadId: "local_thread" })).not.toThrow();
  const created = peerA.bridge.spawn({ threadId: "created_by_a" });
  expect(created.link_origin).toBeUndefined();
  expect(host.app.origins.get("codex", "created_by_a")).toBeUndefined();
  expect(() => peerB.bridge.guard({ link_origin: created.link_origin }, { threadId: "created_by_a" })).not.toThrow();

  for (const key of ["link_origin", "linkOriginId"]) {
    expect(() => peerA.bridge.guard({ link_origin: undefined }, { threadId: "local_thread", [key]: peerA.id })).toThrow();
  }
});

it("keeps contained, SAS-only guest, downgraded, and relayed restricted peers strictly origin-fenced", async () => {
  const host = await createAppHost();
  const fullPeer = await host.connectPeer("desktop_full", { role: "full", capabilities: [...FEDERATION_CAPABILITIES] });
  const contained = await host.connectPeer("contained_peer", { role: "contained", capabilities: [...FEDERATION_CAPABILITIES] });
  const guest = await host.connectPeer("sas_guest", {
    sasScopes: Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_TRANSCRIPT_READ
      | Pwf3GrantScope.SCOPE_THREAD_OPERATE | Pwf3GrantScope.SCOPE_THREAD_MANAGE,
  });

  const guestSpawn = guest.bridge.spawn({});
  expect(guestSpawn.link_origin).toBe("sas_guest");
  host.app.origins.stamp(guestSpawn.link_origin!, "codex", "guest_thread");
  expect(host.app.origins.get("codex", "guest_thread")).toBe("sas_guest");
  expect(new ThreadOrigins(join(host.root, "origins")).get("codex", "guest_thread")).toBe("sas_guest");

  expect(() => guest.bridge.guard({ link_origin: host.app.origins.get("codex", "guest_thread") }, { threadId: "guest_thread" })).not.toThrow();
  expect(() => guest.bridge.guard({ link_origin: undefined }, { threadId: "local_thread" }))
    .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
  expect(() => contained.bridge.guard({ link_origin: host.app.origins.get("codex", "guest_thread") }, { threadId: "guest_thread" }))
    .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));

  // Live role downgrade immediately fences a previously full peer.
  host.roles.set(fullPeer.id, "contained");
  expect(() => fullPeer.bridge.guard({ link_origin: undefined }, { threadId: "local_thread" }))
    .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
});

it("persists ThreadOrigins atomically across concurrent stamp and downgrade interleavings", async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), async s => {
      const dir = mkdtempSync(join(tmpdir(), "pwf3-dst-origins-"));
      try {
        const origins = new ThreadOrigins(dir);
        let peerFull = true;
        let scopes = Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_THREAD_OPERATE;
        const pool = {
          readPwf3: new NavigationQueryPool().readPwf3.bind(new NavigationQueryPool()),
          readCollection: (req: Parameters<ReturnType<typeof createCollectionService>["read"]>[1],
            sources: Parameters<ReturnType<typeof createCollectionService>["read"]>[2], p?: string, cb?: (b: Uint8Array) => void) =>
            createCollectionService().read(`federation:${p}`, req, sources, cb, p !== undefined),
        };
        const bridge = new Pwf3NavigationBridge(
          { peer: "peer_dst", get receiveScopes() { return scopes; }, peerReceiveScopes: 0n, get scopes() { return scopes; } } as unknown as Session,
          pool,
          new LiveCollections(),
          () => 1,
          undefined,
          () => peerFull,
        );
        const tasks = [
          s.schedule(Promise.resolve()).then(() => {
            const owner = bridge.spawn({}).link_origin;
            if (owner) origins.stamp(owner, "codex", "shared_child");
          }),
          s.schedule(Promise.resolve()).then(() => {
            peerFull = false;
            scopes = Pwf3GrantScope.SCOPE_NAV_READ;
          }),
        ];
        await s.waitAll();
        await Promise.all(tasks);

        expect(() => bridge.guard({ link_origin: undefined }, { threadId: "local_only" }))
          .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));

        const recovered = new ThreadOrigins(dir);
        expect(recovered.get("codex", "shared_child")).toBe(origins.get("codex", "shared_child"));
        expect([undefined, "peer_dst"]).toContain(recovered.get("codex", "shared_child"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
    { numRuns: 10 },
  );
});

it("Scaling audit: evaluates peer authority O(1) times per batch mutation across N = 10, 100, 400 threadIds", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwf3-scale-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const origins = new ThreadOrigins(dir);
  let policyChecks = 0;
  const pool = {
    readPwf3: new NavigationQueryPool().readPwf3.bind(new NavigationQueryPool()),
    readCollection: (req: Parameters<ReturnType<typeof createCollectionService>["read"]>[1],
      sources: Parameters<ReturnType<typeof createCollectionService>["read"]>[2], p?: string, cb?: (b: Uint8Array) => void) =>
      createCollectionService().read(`federation:${p}`, req, sources, cb, p !== undefined),
  };
  const fullBridge = new Pwf3NavigationBridge(
    fakeSession("desktop_full", Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_THREAD_OPERATE),
    pool,
    new LiveCollections(),
    () => 1,
    undefined,
    () => {
      policyChecks++;
      return true;
    },
  );
  const fencedBridge = new Pwf3NavigationBridge(
    fakeSession("guest", Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_THREAD_OPERATE),
    pool,
    new LiveCollections(),
    () => 1,
    undefined,
    () => {
      policyChecks++;
      return false;
    },
  );

  for (let i = 0; i < 400; i++) {
    origins.stamp("guest", "codex", `g-${i}`);
  }

  for (const n of [10, 100, 400]) {
    const ids = Array.from({ length: n }, (_, i) => `g-${i}`);
    policyChecks = 0;
    fullBridge.guardAll(() => ids.map(id => origins.get("codex", id)), { threadIds: ids });
    expect(policyChecks, `full peer policy checks at N=${n}`).toBe(1);

    policyChecks = 0;
    fencedBridge.guardAll(() => ids.map(id => origins.get("codex", id)), { threadIds: ids });
    expect(policyChecks, `fenced peer policy checks at N=${n}`).toBe(1);
  }
});
