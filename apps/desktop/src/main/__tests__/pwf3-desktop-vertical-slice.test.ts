import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { body, requestMap, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import { describe, detail } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { describeThreadIpc, readCollectionIpc, readRemoteCollectionIpc } from "../app-server/pwf3-collection-ipc";
import { bindApplication } from "../federation/pwf3-application";
import type { OwnerNavigationRequest } from "../../shared/owner-request";
import { Pwf3DesktopNavigation } from "../federation/pwf3-desktop-navigation";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";

const index = vi.hoisted(() => vi.fn());
const queue = vi.hoisted(() => vi.fn());
vi.mock(import("../app-server/navigation-query-source"), async original => ({
  ...await original(), loadLocalNavigationQueryIndex: index,
}));
vi.mock("../app-server/pwf3-attention-order", () => ({ localAttentionOrder: () => ({ members: new Map() }) }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({ iterateQueuedTurnSummaries: queue }),
}));
afterEach(() => {
  resetPwf3Telemetry();
  vi.restoreAllMocks();
});

async function endpoint(local: string) {
  const originRoot = mkdtempSync(join(tmpdir(), "pwf3-desktop-"));
  const policy = new ProductionPolicy();
  const keys = generateKeyPairSync("ed25519");
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    }),
  }, local, originRoot, [], pin => pin)!;
  const grants = ["thread_navigation", "thread_detail"];
  const revoked = new Set<string>();
  const app = bindApplication(policy, carrier, {
    originRoot, full: () => true, capabilities: () => [...grants], directory: () => [],
    resourceCheckoutProtocol: () => undefined, connected() {}, disconnected() {},
    callbacks: () => ({ onEnvelope() {} }),
    routing: {
      local, next: (peer: string) => local === "client" ? "gateway" : peer,
      source: () => grants, revoked: (peer: string) => revoked.has(peer),
    },
  } as unknown as Parameters<typeof bindApplication>[2]);
  onTestFinished(() => {
    app.dispose();
    rmSync(originRoot, { recursive: true, force: true });
  });
  return { app, carrier, identity: await carrier.keys.loadOrCreate(), grants, revoked };
}

type Endpoint = Awaited<ReturnType<typeof endpoint>>;

async function connect(a: Endpoint, b: Endpoint) {
  const pin = ({ identity }: Endpoint) => ({ ...identity, name: identity.id, scopes: 3n });
  await a.carrier.pairing.enroll(pin(b));
  await b.carrier.pairing.enroll(pin(a));
  function port(remote: () => Session) {
    return {
      close() {}, pause() {}, resume() {},
      write(bytes: Buffer, done: () => void) {
        queueMicrotask(() => { remote().receive(bytes); done(); });
      },
    };
  }
  const ready = Promise.withResolvers<void>();
  const server: Session = new Session(port(() => client), { ...b.carrier, identity: b.identity });
  const client: Session = new Session(port(() => server), {
    ...a.carrier, identity: a.identity,
    ready(session) {
      a.carrier.adaptClient!(session, { onEnvelope() {} });
      ready.resolve();
    },
  }, pin(b));
  onTestFinished(() => { client.close(); server.close(); });
  await ready.promise;
  return { client, server };
}

const ref = { backend: "codex", threadId: "same" };
const list = { collection_id: Id.THREAD_LIST, scope_params: null, page_limit: 1 };
const summary = { collection_id: Id.THREAD_QUEUE, scope_params: tuple(tuple("same", "codex"), "summary") };

async function topology(routed: boolean) {
  const viewer = await endpoint("client");
  const owner = await endpoint("owner");
  const gateway = routed ? await endpoint("gateway") : undefined;
  if (gateway) await connect(gateway, owner);
  const link = await connect(viewer, gateway ?? owner);
  const reader = viewer.app.navigation("owner") ?? viewer.app.reader("owner")!;
  index.mockResolvedValue({
    directories: [],
    threads: ["claude", "codex"].map(source => ({
      source, id: "same", title: source, model: source + "-model", linkedDirectories: [], inbox: { inInbox: false },
    })),
  });
  queue.mockReturnValue([{ queueEntryId: "q", origin: "manual", displayText: "later", createdAt: 42, position: 0, paused: true }]);
  async function read(request: CollectionRead) {
    const result = await readRemoteCollectionIpc(encodeCbor(requestMap(request)),
      value => reader.read(value, 2000, link.client.signal));
    return result.ok ? decodeCollectionResponse(result.value) : result;
  }
  return { viewer, owner, gateway, reader, read, ...link };
}

it.each([false, true])("reads the owner through native IPC (gateway %s)", async routed => {
  const { read, reader, client: session } = await topology(routed);
  const local = new LiveCollections({ index, queue, peers: () => [], todos: async () => [], dependencies: async () => [] });
  const requestBytes = encodeCbor(encodeValue(describe, { thread: ref, viewOnly: true }));
  const localDetail = await describeThreadIpc(requestBytes, async request =>
    ({ ok: true, value: await local.describe(request, session.signal) }));
  const remoteDetail = await describeThreadIpc(requestBytes, request => reader.describe(request, 2000, session.signal));
  if (!localDetail.ok || !remoteDetail.ok) throw new Error("Expected detail bytes");
  const expected = decodeValue(detail, body(localDetail.value));
  const actual = decodeValue(detail, body(remoteDetail.value));
  // Replay epochs and baseline tokens belong to independent owner sessions.
  expect(actual.thread).toEqual(expected.thread);
  expect(actual.header).toEqual(expected.header);
  for (const request of [list, summary, { ...list, scope_params: tuple("lens", "full", tuple("inbox")) }]) {
    const ipc = await readCollectionIpc(local, getDesktopNavigationQueryPool(), encodeCbor(requestMap(request)));
    if (!ipc.ok) throw new Error("Expected local page bytes");
    const owner = decodeCollectionResponse(ipc.value);
    const remote = await read(request);
    if (!owner.ok || owner.value.kind !== "Page" || !remote.ok || remote.value.kind !== "Page") throw new Error("Expected page");
    expect(remote.value.items).toEqual(owner.value.items);
    expect(remote.value.total_hint).toBe(owner.value.total_hint);
    expect(remote.value.collection_rev).toEqual(owner.value.collection_rev);
    expect(!!remote.value.next_cursor).toBe(!!owner.value.next_cursor);
  }
  const first = await read(list);
  expect(first).toMatchObject({ ok: true, value: { kind: "Page", total_hint: 2 } });
  if (!first.ok || first.value.kind !== "Page") throw new Error("Expected page");
  const { next_cursor, collection_rev } = first.value;
  expect(next_cursor).toBeDefined();
  expect(await read({ ...list, cursor: next_cursor })).toMatchObject({ ok: true, value: { total_hint: 2 } });
  expect(await read({ ...list, known_rev: collection_rev })).toMatchObject({ ok: true, value: { kind: "Unchanged" } });
  expect(await read(summary)).toMatchObject({ ok: true, value: { kind: "Page", total_hint: 1 } });
  expect(await reader.describe({ thread: ref, viewOnly: true }, 2000, AbortSignal.timeout(2000))).toMatchObject({
    ok: true, value: { thread: ref, header: { threadId: ref.threadId, model: "codex-model" } },
  });
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const page = await client.page({ protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } });
  expect(page.entries.map(entry => entry.row.title).sort()).toEqual(["claude", "codex"]);
  const request = { protocol: 2, ref: { backend: "codex", threadId: "same" } } as const;
  const selected = await client.selected(request);
  expect(selected.thread).toMatchObject({ title: "codex", model: "codex-model" });
  expect(await client.selected({ ...request, knownRevision: selected.revision })).toMatchObject({ unchanged: true });
  const projected = await client.queue(request);
  expect(projected.entries).toEqual(queue.mock.results.at(-1)?.value);
  expect(projected.revision).toBe(Buffer.from(actual.header.manifest.get(Id.THREAD_QUEUE)!.rev).toString("base64url"));
  expect(await client.queue({ ...request, knownRevision: projected.revision })).toMatchObject({ unchanged: true });
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it("publishes directory changes only on Control", async () => {
  const { owner, server } = await topology(false);
  const control = vi.spyOn(server, "sendPeerDirDelta");
  const lane3 = vi.spyOn(owner.app.navigation("client")!.events, "publishCollection");
  owner.app.update("client", [{ id: "next", label: "Next", status: "connected", role: "client", capabilities: [] }]);
  await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(1));
  expect(lane3).not.toHaveBeenCalled();
});

it.each([false, true])("dispatches window reads through the desktop runtime (gateway %s)", async routed => {
  const { viewer } = await topology(routed);
  const { initializeDesktopFederationRuntime, disposeDesktopFederationRuntime } = await import("../federation/federation-runtime");
  const { initializeDesktopAppServerService, disposeDesktopAppServerService } = await import("../app-server/desktop-app-server-service");
  const { ownerNavigationTransport } = await import("../shell/ipc/navigation-reads");
  const { navigationBridgeReads } = await import("../../shared/navigation-ipc-result");
  const runtime = initializeDesktopFederationRuntime();
  Object.assign(runtime, {
    localInstanceId: "client", application: viewer.app,
    store: () => ({ listPeers: () => [], getPeer: () => undefined }),
  });
  initializeDesktopAppServerService();
  onTestFinished(async () => {
    disposeDesktopAppServerService();
    await disposeDesktopFederationRuntime();
  });
  const desktop = navigationBridgeReads(async <T>(request: OwnerNavigationRequest, consumer?: string) => ({
    ok: true, value: await ownerNavigationTransport.request(request, consumer!) as T,
  }));
  const target = { scope: "remote", instanceId: "owner" } as const;
  const request = { protocol: 2, federationTarget: target, ref: { ...ref, backend: "codex", ownerInstanceId: "owner" } } as const;
  resetPwf3Telemetry();
  const page = await desktop.getNavigationQueryPage({ protocol: 2, federationTarget: target, consumer: "main-sidebar",
    query: { kind: "lens", lens: "inbox" } }, "sidebar");
  expect(page.entries).toHaveLength(2);
  const detail = await desktop.getNavigationSelectedDetail({ ...request, includeWorkspaceConfiguration: true }, "detail");
  expect(detail).toMatchObject({ ref: request.ref, thread: { title: "codex", model: "codex-model" } });
  expect(await desktop.getNavigationQueueProjection(request, "queue")).toMatchObject({
    ref: request.ref, entries: [{ queueEntryId: "q", position: 0, paused: true }],
  });
  const emissions = snapshotPwf3Telemetry().emissions;
  expect(emissions["federation.envelope"] ?? 0).toBe(0);
  expect(emissions["navigation.read"]).toBe(routed ? 2 : 1);
  expect(emissions[routed ? "relay.collection.read" : "collection.read"]).toBe(routed ? 6 : 3);
});

it.each([false, true])("rejects unknown identities, revoked grants and mismatched cursors (gateway %s)", async routed => {
  const { read, reader, gateway, owner, client } = await topology(routed);
  const request = { thread: ref, viewOnly: false };
  const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
  expect(await reader.describe({ ...request, thread: { ...ref, backend: "missing" } }, 500, client.signal)).toMatchObject(denied);
  expect(await read({ ...summary, scope_params: tuple(tuple("same", "codex"), "anything") }))
    .toMatchObject({ ok: false, error: { code: E.ERR_INVALID_REQUEST } });
  expect(await reader.describe(request, 0, client.signal)).toMatchObject({ ok: false, error: { code: E.ERR_DEADLINE_EXCEEDED } });
  expect(await reader.describe(request, 500, AbortSignal.abort())).toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });

  const first = await read(list);
  if (!first.ok || first.value.kind !== "Page") throw new Error("Expected list page");
  const cursor = first.value.next_cursor;
  expect(await read({ ...list, cursor, known_rev: first.value.collection_rev,
    scope_params: tuple("lens", "full", tuple("inbox")) })).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });

  const guard = gateway ?? owner;
  guard.grants.splice(1);
  expect(await reader.describe(request, 500, client.signal)).toMatchObject(denied);
  expect(await read(summary)).toMatchObject(denied);
  guard.grants.length = 0;
  expect(await read(list)).toMatchObject(denied);
  guard.revoked.add("client");
  expect(await reader.describe(request, 500, client.signal)).toMatchObject({ ok: false, error: { code: E.ERR_PEER_REVOKED } });
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it("rejects a relay loop and withholds an in-flight reply after origin revocation", async () => {
  const { reader, gateway, viewer, client } = await topology(true);
  const request = { thread: ref, viewOnly: true };
  expect(await viewer.app.navigation("gateway")!.describe(request, 1000, client.signal,
    { target: "owner", path: ["gateway", "client"] })).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  index.mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return { directories: [], threads: [{ id: "same", source: "codex", linkedDirectories: [] }] };
  });
  const pending = reader.describe(request, 2000, client.signal);
  await started.promise;
  gateway!.revoked.add("client");
  resume.resolve();
  expect(await pending).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
});

it("indexes a routed viewer once per observation across increasing numbers of descriptions", async () => {
  const { reader, client } = await topology(true);
  for (const size of [8, 16, 32]) {
    let visits = 0;
    const threads = Array.from({ length: size }, (_, i) => ({
      source: "codex", get id() { visits++; return String(i); }, linkedDirectories: [],
    }));
    index.mockResolvedValue({ threads, directories: [] });
    for (let i = 0; i < size; i++) {
      const thread = { backend: "codex", threadId: String((i * 3) % size) };
      const result = await reader.describe({ thread, viewOnly: true }, 2000, client.signal);
      expect(result).toMatchObject({ ok: true, value: { thread } });
    }
    expect(visits).toBeLessThanOrEqual(4 * size);
  }
});
