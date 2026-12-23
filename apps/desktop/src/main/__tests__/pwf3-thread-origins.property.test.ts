import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, onTestFinished } from "vitest";
import { guardOrigins, guardMutation, stampOrigin, threadAuthority } from "../federation/pwf3-thread-authority";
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
import { LaunchpadCreationOperations } from "../app-server/launchpad-creation-operations";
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

it("keeps an enrolled device fenced to its existing key-bound origin across routes", () => {
  const actor = "device-C";
  for (const hop of [actor, "gateway"]) {
    const authority = threadAuthority(hop, Pwf3GrantScope.SCOPE_THREAD_OPERATE, {
      actor, fullThreadAccess: true, delegatedCaller: "phone:" + actor,
      inheritedOrigin: hop === actor ? undefined : actor,
    });
    expect(authority.creationOrigin).toBe(actor);
    expect(authority.allows(() => [actor])).toBe(true);
    expect(authority.allows(() => [undefined])).toBe(false);
    expect(authority.allows(() => ["gateway"])).toBe(false);
  }
});

it("separates delegated principals, inherited origins and direct administration across grant combinations", () => {
  for (const hop of ["actor", "relay"]) {
    for (const fullThreadAccess of [false, true]) {
      for (const operate of [false, true]) {
        for (const admin of [false, true]) {
          const grants = (operate ? Pwf3GrantScope.SCOPE_THREAD_OPERATE : 0n)
            | (admin ? Pwf3GrantScope.SCOPE_PEER_ADMIN : 0n);
          const unfenced = (admin && hop === "actor") || (operate && fullThreadAccess);
          const base = { actor: "actor", fullThreadAccess };
          const direct = threadAuthority(hop, grants, base);
          expect(direct.creationOrigin).toBe(unfenced ? undefined : "actor");
          const inherited = threadAuthority(hop, grants, { ...base, inheritedOrigin: "prior" });
          expect(inherited.creationOrigin).toBe("prior");
          expect(inherited.allows(() => ["prior"])).toBe(unfenced);
          const delegated = threadAuthority(hop, grants, { ...base, delegatedCaller: "one", inheritedOrigin: "actor" });
          const other = threadAuthority(hop, grants, { ...base, delegatedCaller: "two" });
          expect(delegated.allows(() => [delegated.creationOrigin])).toBe(true);
          for (const origin of [undefined, "actor", "relay", other.creationOrigin]) {
            expect(delegated.allows(() => [origin])).toBe(false);
          }
        }
      }
    }
  }
});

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

it("pins launchpad origin at admission across a role change before completion", async () => {
  const host = await createAppHost();
  const peer = await host.connectPeer("desktop", { role: "full", capabilities: [...FEDERATION_CAPABILITIES] });
  const complete = host.app.origins.launchpad(peer.bridge.authority(peer.id));
  host.roles.set(peer.id, "contained");
  complete.onThreadMaterialized({ backend: "codex", threadId: "child" });
  expect(host.app.origins.get("codex", "child")).toBeUndefined();
});

it("checks both the source and parent against the admitted caller", () => {
  const dir = mkdtempSync(join(tmpdir(), "pwf3-parent-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const origins = new ThreadOrigins(dir);
  const caller = threadAuthority("guest", Pwf3GrantScope.SCOPE_THREAD_OPERATE);
  origins.created(caller, "codex", "owned");
  for (const [source, parent] of [["owned", "local"], ["local", "owned"]]) {
    expect(() => origins.guardCreation(caller, "codex", { parentThreadId: parent }, source))
      .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
  }
  origins.guardCreation(caller, "codex", { parentThreadId: "owned" }, "owned");
  const hooks = origins.launchpad(caller);
  hooks.authorizeParent("codex", "owned");
  expect(() => hooks.authorizeParent("codex", "local")).toThrow();
});

it("MBT: stateful model of ThreadOrigins across creates, forks, mutations, role flips, and restarts", () => {
  type ActorId = "full_a" | "full_b" | "guest_a" | "guest_b";
  type Op =
    | { kind: "create"; actor: ActorId; threadId: string }
    | { kind: "fork"; actor: ActorId; sourceId: string; newId: string }
    | { kind: "mutate"; actor: ActorId; threadId: string; shape: "startTurn" | "durableTurn" | "collapsed" | "queueCancel" | "readList" }
    | { kind: "setRole"; actor: "full_a" | "full_b"; full: boolean }
    | { kind: "restart" };

  const actorArb = fc.constantFrom<ActorId>("full_a", "full_b", "guest_a", "guest_b");
  const threadArb = fc.constantFrom("local_0", "t1", "t2", "t3");
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant("create" as const), actor: actorArb, threadId: fc.constantFrom("t1", "t2", "t3") }),
    fc.record({ kind: fc.constant("fork" as const), actor: actorArb, sourceId: threadArb, newId: fc.constantFrom("t1", "t2", "t3") }),
    fc.record({
      kind: fc.constant("mutate" as const),
      actor: actorArb,
      threadId: threadArb,
      shape: fc.constantFrom("startTurn" as const, "durableTurn" as const, "collapsed" as const, "queueCancel" as const, "readList" as const),
    }),
    fc.record({ kind: fc.constant("setRole" as const), actor: fc.constantFrom("full_a" as const, "full_b" as const), full: fc.boolean() }),
    fc.constant({ kind: "restart" as const }),
  );

  fc.assert(
    fc.property(fc.array(opArb, { minLength: 5, maxLength: 20 }), ops => {
      const dir = mkdtempSync(join(tmpdir(), "pwf3-mbt-"));
      try {
        let origins = new ThreadOrigins(dir);
        // Independent oracle: maps threadId -> persisted link_origin (undefined if unowned/local/full-created).
        const modelOrigins = new Map<string, string | undefined>([["local_0", undefined]]);
        const fullState = new Map<ActorId, boolean>([
          ["full_a", true],
          ["full_b", true],
          ["guest_a", false],
          ["guest_b", false],
        ]);
        const scopes = Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_THREAD_OPERATE;
        const bridges = new Map<ActorId, Pwf3NavigationBridge>();
        const pool = {
          readPwf3: new NavigationQueryPool().readPwf3.bind(new NavigationQueryPool()),
          readCollection: (req: Parameters<ReturnType<typeof createCollectionService>["read"]>[1],
            sources: Parameters<ReturnType<typeof createCollectionService>["read"]>[2], p?: string, cb?: (b: Uint8Array) => void) =>
            createCollectionService().read(`federation:${p}`, req, sources, cb, p !== undefined),
        };
        for (const actor of ["full_a", "full_b", "guest_a", "guest_b"] as const) {
          const bridge = new Pwf3NavigationBridge(
            fakeSession(actor, scopes),
            pool,
            new LiveCollections(),
            () => 1,
            undefined,
            () => fullState.get(actor) === true,
          );
          bridges.set(actor, bridge);
        }

        const isUnfenced = (actor: ActorId) => fullState.get(actor) === true;

        for (const op of ops) {
          if (op.kind === "setRole") {
            fullState.set(op.actor, op.full);
            continue;
          }
          if (op.kind === "restart") {
            origins = new ThreadOrigins(dir);
            for (const [id, expected] of modelOrigins) {
              expect(origins.get("codex", id)).toBe(expected);
            }
            continue;
          }
          const bridge = bridges.get(op.actor)!;
          if (op.kind === "create") {
            if (modelOrigins.has(op.threadId)) continue;
            origins.created(bridge.authority(op.actor), "codex", op.threadId);
            const expectedOwner = isUnfenced(op.actor) ? undefined : op.actor;
            modelOrigins.set(op.threadId, expectedOwner);
            expect(origins.get("codex", op.threadId)).toBe(expectedOwner);
          } else if (op.kind === "fork") {
            const sourceOwner = modelOrigins.get(op.sourceId);
            const canFork = isUnfenced(op.actor) || sourceOwner === op.actor;
            if (!canFork) {
              expect(() => origins.guardCreation(bridge.authority(op.actor), "codex", {}, op.sourceId))
                .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));
            } else {
              origins.guardCreation(bridge.authority(op.actor), "codex", {}, op.sourceId)!;
              if (!modelOrigins.has(op.newId)) {
                origins.created(bridge.authority(op.actor), "codex", op.newId);
                const expectedOwner = isUnfenced(op.actor) ? undefined : op.actor;
                modelOrigins.set(op.newId, expectedOwner);
                expect(origins.get("codex", op.newId)).toBe(expectedOwner);
              }
            }
          } else {
            const targetOwner = modelOrigins.get(op.threadId);
            const expectedAllowed = op.shape === "readList"
              ? true
              : op.shape === "queueCancel"
                ? isUnfenced(op.actor)
                : isUnfenced(op.actor) || targetOwner === op.actor;
            const allowed = op.shape === "readList" || bridge.authority(op.actor).allows(() =>
              [op.shape === "queueCancel" ? undefined : origins.get("codex", op.threadId)]);
            expect(allowed).toBe(expectedAllowed);
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }),
    { numRuns: 25 },
  );
});

it("DST: preserves origin invariants under fc.scheduler interleavings of launchpad retries, role downgrades, and restarts", async () => {
  await fc.assert(
    fc.asyncProperty(fc.scheduler(), async s => {
      const dir = mkdtempSync(join(tmpdir(), "pwf3-dst-"));
      try {
        const origins = new ThreadOrigins(dir);
        let peerFull = true;
        let scopes = Pwf3GrantScope.SCOPE_NAV_READ | Pwf3GrantScope.SCOPE_THREAD_OPERATE;
        const dynamicSession = {
          peer: "peer_dst",
          get receiveScopes() { return scopes; },
          get scopes() { return scopes; },
        } as unknown as Session;
        const pool = {
          readPwf3: new NavigationQueryPool().readPwf3.bind(new NavigationQueryPool()),
          readCollection: (req: Parameters<ReturnType<typeof createCollectionService>["read"]>[1],
            sources: Parameters<ReturnType<typeof createCollectionService>["read"]>[2], p?: string, cb?: (b: Uint8Array) => void) =>
            createCollectionService().read(`federation:${p}`, req, sources, cb, p !== undefined),
        };
        const bridge = new Pwf3NavigationBridge(
          dynamicSession, pool, new LiveCollections(), () => 1, undefined, () => peerFull,
        );

        // The first delivery registers before the reply. Schedule the provider
        // result, retry admission and grant change independently.
        const operations = new LaunchpadCreationOperations();
        const request = { operationId: "repeat", directoryKey: "repo" };
        const child = { backend: "codex", threadId: "shared_child", executionMode: "default", workMode: "local" } as const;
        let creations = 0;
        const deliver = () => {
          const hooks = origins.launchpad(bridge.authority("peer_dst"));
          return operations.run(request, "peer_dst", async () => {
            creations++;
            await s.schedule(Promise.resolve(), "materialize");
            hooks.onThreadMaterialized(child);
            return child;
          });
        };
        const first = deliver();
        const retry = s.schedule(Promise.resolve(), "retry").then(deliver);
        const downgrade = s.schedule(Promise.resolve(), "downgrade").then(() => {
          peerFull = false;
          scopes = Pwf3GrantScope.SCOPE_NAV_READ;
        });
        await s.waitAll();
        expect(await Promise.all([first, retry, downgrade])).toEqual([child, child, undefined]);
        expect(creations).toBe(1);

        // After drain, peer is downgraded: it must NEVER mutate an unowned local thread.
        expect(() => guardOrigins(bridge.authority("peer_dst"), () => [origins.get("codex", "local_only")]))
          .toThrowError(expect.objectContaining({ code: E.ERR_LINK_ORIGIN_FENCED }));

        // Persisted state on disk must recover cleanly without partial/corrupt files and agree with in-memory state.
        const recovered = new ThreadOrigins(dir);
        expect(recovered.get("codex", "shared_child")).toBe(origins.get("codex", "shared_child"));
        expect(recovered.get("codex", "shared_child")).toBeUndefined();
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

  // Create 400 guest-owned threads so the fenced batch also exercises all N targets.
  for (let i = 0; i < 400; i++) {
    origins.created(fencedBridge.authority("guest"), "codex", `g-${i}`);
  }

  for (const n of [10, 100, 400]) {
    const threadIds = Array.from({ length: n }, (_, i) => `g-${i}`);
    for (const [bridge, peer] of [[fullBridge, "desktop_full"], [fencedBridge, "guest"]] as const) {
      policyChecks = 0;
      guardOrigins(bridge.authority(peer), () => threadIds.map(id => origins.get("codex", id)));
      expect(policyChecks, `peer policy checks at N=${n}`).toBe(1);
    }
  }
});
