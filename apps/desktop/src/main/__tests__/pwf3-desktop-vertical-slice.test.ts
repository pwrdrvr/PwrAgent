import { expandNavigationRemoteOwner, navigationPageFits, navigationQueryPageBudgetBytes } from "@pwragent/shared/navigation-remote-owner";
import { NAVIGATION_QUERY_MAX_RESULT_BYTES } from "@pwragent/shared/contracts/navigation";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { getDesktopNavigationQueryStore } from "../app-server/navigation-query-store";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import { readDelta } from "@pwragent/federation/pwf3-navigation/directory";
import { tcpOpen } from "@pwragent/federation/pwf3-streams/realtime-io";
import type { FederationPeerSummary } from "@pwragent/shared/contracts/federation";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { ConnectReads } from "../federation/connect-reads";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFrame, openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import { body, requestMap, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeCollectionResponse } from "@pwragent/federation/pwf3/budget-encoder";
import { Pwf3PeerRole, Pwf3FrameType, Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead } from "@pwragent/shared/contracts/pwf3";
import { describe, detail, validatePwf3Request, validatePwf3Response } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { describeThreadIpc, readCollectionIpc, readRemoteCollectionIpc } from "../app-server/pwf3-collection-ipc";
import { bindApplication } from "../federation/pwf3-application";
import type { OwnerNavigationRequest } from "../../shared/owner-request";
// Collection owns the cold load of the runtime graph. Imported inside a test, it
// can outlast that test's timeout, and the late test then disturbs the next one.
import { disposeDesktopAppServerService, initializeDesktopAppServerService } from "../app-server/desktop-app-server-service";
import { disposeDesktopFederationRuntime, initializeDesktopFederationRuntime } from "../federation/federation-runtime";
import { ownerNavigationTransport } from "../shell/ipc/navigation-reads";
import { navigationBridgeReads } from "../../shared/navigation-ipc-result";
import { RemoteNavigationPageBaselines } from "../federation/remote-navigation-page-baselines";
import { Pwf3DesktopNavigation } from "../federation/pwf3-desktop-navigation";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";

const order = vi.hoisted(() => vi.fn(() => Promise.resolve({ members: new Map() })));
const index = vi.hoisted(() => vi.fn());
const stackLayers = vi.hoisted(() => vi.fn());
const config = vi.hoisted(() => vi.fn());
const linkLookup = vi.hoisted(() => vi.fn());
const canonical = vi.hoisted(() => vi.fn());
const hydrate = vi.hoisted(() => vi.fn());
const queuedMode = vi.hoisted(() => vi.fn());
const readQueued = vi.hoisted(() => vi.fn());
const queue = vi.hoisted(() => vi.fn());
vi.mock(import("../app-server/navigation-query-source"), async original => ({
  ...await original(), loadLocalNavigationQueryIndex: index, readNavigationStackLayers: stackLayers,
}));
vi.mock("../app-server/pwf3-attention-order", () => ({ localAttentionOrder: order }));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    readQueuedTurn: readQueued, iterateQueuedTurnSummaries: queue, getQueuedExecutionModeForThread: queuedMode,
    getCachedThreadSummary: () => undefined,
    resolveThread: async (key: typeof ref) => ((await index()) as NavigationQueryIndex).threads
      .find(row => row.id === key.threadId && row.source === key.backend),
    readNavigationThreadLink: linkLookup, getThreadInfo: () => undefined,
    hydrateThreadGitWorkingStates: hydrate, canonicalizeNavigationPullRequests: canonical,
    canonicalizeNavigationThreadPullRequests: async (threads: NavigationThreadSummary[]) => threads,
    mergeLiveTokenMiserSubAgents: () => [], listLiveTokenMiserSubAgents: () => [],
    readLiveSubAgentRevisionSource: () => [], readCheckoutHibernation: () => ({ restoring: false }),
    readSelectedWorkspaceGitStatus: async (path: string) =>
      ((await index()) as NavigationQueryIndex).directories.find(row => row.path === path)?.gitStatus,
  }),
}));
vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => ({
    projectNavigationThreadDetail: async ({ thread }: { thread: NavigationThreadSummary }) => ({
      ...thread, ...config(),
    }),
    readNavigationPullRequests: (refs: unknown[]) => refs.map(() => [attachment]),
    readEnvironmentActionRunsVersion: () => undefined,
    getThreadOverlayState: config, listActiveThreadSubAgents: async () => [], getThreadSubAgents: async () => [],
    readThreadSubAgentRevision: async () => ({ count: 0, revision: 1 }), listActiveThreadPrStatusWatches: async () => [],
  }),
}));
vi.mock("../messaging/messaging-bindings-snapshot", () => ({
  buildMessagingBindingsByThreadKey: async () => undefined,
}));
vi.mock("../app-server/codex-environment-config", () => ({
  listCodexEnvironmentOptions: async () => undefined,
}));
afterEach(() => {
  resetPwf3Telemetry();
  queuedMode.mockReset();
  vi.restoreAllMocks();
});

async function endpoint(local: string, socket?: PassThrough) {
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
  const hop = { grants };
  const connectBridge = new ConnectBridge();
  const app = bindApplication(policy, carrier, {
    connectBridge,
    permissions: () => ({ remoteShells: true, portForwarding: !!socket }),
    services: () => ({ openRaw: async () => ({ socket, check() {}, close: () => socket?.destroy() }) }),
    pty: () => ({ open: async () => ({ sessionId: "pty", cwd: "/", shell: "sh" }), detachRawOutput() {} }),
    originRoot, full: () => true, capabilities: () => [...hop.grants], directory: () => [],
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
  return { app, policy, carrier, connectBridge, identity: await carrier.keys.loadOrCreate(), grants, hop, revoked };
}

type Endpoint = Awaited<ReturnType<typeof endpoint>>;

function port(remote: () => Session) {
  return {
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => { remote().receive(bytes); done(); });
    },
  };
}

async function connect(a: Endpoint, b: Endpoint, scopes = 3n, forward = scopes, enroll = true) {
  const pin = ({ identity }: Endpoint) => ({ ...identity, name: identity.id, scopes });
  if (enroll) {
    await a.carrier.pairing.enroll(pin(b));
    await b.carrier.pairing.enroll(pin(a));
  }
  const ready = Promise.withResolvers<void>();
  const server: Session = new Session(port(() => client), { ...b.carrier, identity: b.identity });
  const client: Session = new Session(port(() => server), {
    ...a.carrier, identity: a.identity, scopes: forward,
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

async function topology(routed: boolean, firstScopes = 3n, lastScopes = firstScopes) {
  config.mockReset();
  linkLookup.mockReset();
  hydrate.mockReset().mockImplementation(async rows => rows);
  canonical.mockReset().mockImplementation(async rows => rows);
  const viewer = await endpoint("client");
  const owner = await endpoint("owner");
  const gateway = routed ? await endpoint("gateway") : undefined;
  if (gateway) await connect(gateway, owner, lastScopes);
  const link = await connect(viewer, gateway ?? owner, firstScopes);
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
  const publish = vi.spyOn(LiveCollections.prototype, "publish");
  const invalidate = vi.spyOn(getDesktopNavigationQueryPool(), "invalidateExactOwner");
  const frames = vi.spyOn(Session.prototype, "send");
  const projected = await client.queue(request);
  expect(await client.queue(request)).toEqual(projected);
  expect(projected.entries).toEqual(queue.mock.results.at(-1)?.value);
  const inspected = { queueEntryId: "q", contentHash: "authoritative", input: [
    { type: "text", text: "original, untruncated" }, { type: "skill", name: "check", path: "skills/check" },
  ], messageOrigin: { kind: "agent", sourceThread: { backend: "claude", threadId: "sender" } } };
  readQueued.mockResolvedValue(inspected);
  expect(await client.queueEntry({ ...request.ref, queueEntryId: "q", forEdit: true })).toEqual(inspected);
  expect(readQueued).toHaveBeenCalledWith({ ...request.ref, queueEntryId: "q", forEdit: true }, true);
  expect(projected.revision).toBe(Buffer.from(actual.header.manifest.get(Id.THREAD_QUEUE)!.rev).toString("base64url"));
  expect(await client.queue({ ...request, knownRevision: projected.revision })).toMatchObject({ unchanged: true });
  expect(frames.mock.calls.some(([frame]) => frame.lane === 3)).toBe(false);
  expect(publish).not.toHaveBeenCalled();
  expect(invalidate).not.toHaveBeenCalled();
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

async function desktopWindow(routed: boolean) {
  const { viewer } = await topology(routed);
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
  return { desktop, target, runtime, viewer };
}

it("keeps legacy baseline repair on its original engine until the next viewer read", async () => {
  const { desktop, target, runtime, viewer } = await desktopWindow(false);
  const request = { ...inboxRequest, federationTarget: target };
  const frames = vi.spyOn(Session.prototype, "request");
  const legacy = vi.fn(async ({ params }: { params: { ownerPageBase?: string } }) => {
    expect(params.ownerPageBase).toBe("");
    if (legacy.mock.calls.length === 1) {
      // Native becomes available while the viewer is repairing an unprovable acknowledgment.
      Object.assign(runtime, { application: viewer.app });
      return { unchanged: true };
    }
    return getDesktopNavigationQueryStore().readPage({ request: inboxRequest, scopeKey: "legacy",
      loadIndex: async () => ({ directories: [], threads: [] }) });
  });
  Object.assign(runtime, {
    application: undefined, rpcFor: () => ({ request: legacy }),
    assertRemoteNavigationQueryProtocol: () => {}, remoteTargetSupportsCapability: () => true,
  });
  const repaired = await desktop.getNavigationQueryPage(request, "repair");
  expect(legacy).toHaveBeenCalledTimes(2);
  expect(repaired.entries).toHaveLength(0);
  expect(frames).not.toHaveBeenCalled();
  const next = await desktop.getNavigationQueryPage(request, "repair");
  expect(next.entries).toHaveLength(2);
  expect(frames.mock.calls.map(call => call[1])).toEqual(["collection.read"]);
  expect(legacy).toHaveBeenCalledTimes(2);
});

// Count the same boundary as the JSON range snapshot, before compression,
// framing and encryption. A Keep, or an unchanged page, carries no row.
it("revalidates an expanded native Inbox in one THREAD_LIST read per edit", async () => {
  const { desktop, target, runtime } = await desktopWindow(false);
  Object.assign(runtime, { remoteTargetSupportsCapability: () => true });
  const requests = vi.spyOn(Session.prototype, "request");
  const frames = vi.spyOn(Session.prototype, "send");
  async function walk(threads: NavigationQueryIndex["threads"]) {
    index.mockResolvedValue({ threads, directories: [] });
    index.mockClear();
    requests.mockClear();
    frames.mockClear();
    const entries = [];
    let cursor: string | undefined;
    do {
      const page = await desktop.getNavigationQueryPage({
        ...inboxRequest, federationTarget: target, pageSize: 50, ...(cursor && { cursor, readReason: "continuation" }),
      }, "native-inbox");
      entries.push(...page.entries.map(({ row }) => [row.id, row.title]));
      cursor = page.nextCursor;
    } while (cursor && entries.length <= threads.length);
    expect(entries).toEqual(threads.map(row => [row.id, row.title]));
    const traffic = { rpcs: 0, requestBytes: 0, bytes: 0, rows: 0 };
    for (const [id, method, , params] of requests.mock.calls) {
      expect(method).toBe("collection.read");
      expect(params).toBeInstanceOf(Map);
      if (!(params instanceof Map) || params.get(1) !== Id.THREAD_LIST) throw new Error("Expected THREAD_LIST");
      traffic.rpcs++;
      traffic.requestBytes += encodeCbor(params).length;
      const reply = frames.mock.calls.find(([f]) => f.streamId === id && f.lane === 2 && f.frameType === 2)![0];
      const bytes = reply.payload.subarray(2);
      traffic.bytes += bytes.length;
      const head = body(bytes);
      const tail = head.get(11) ?? [];
      if (!Array.isArray(tail)) throw new Error("Invalid range");
      for (const page of [head, ...tail]) {
        if (!(page instanceof Map)) throw new Error("Invalid page");
        const rows = page.get(6) ?? [];
        if (!Array.isArray(rows)) throw new Error("Invalid rows");
        traffic.rows += page.get(1) === 4 ? rows.filter(op => Array.isArray(op) && op[0] === 2).length : rows.length;
      }
    }
    return traffic;
  }
  const threads: NavigationQueryIndex["threads"] = Array.from({ length: 400 }, (_, i) => ({
    id: String(i), source: "codex", title: `Thread ${i}`, titleSource: "explicit",
    linkedDirectories: [], updatedAt: 400 - i, createdAt: 1, inbox: { inInbox: true },
  }));
  const cold = await walk(threads);
  const edited = await walk(threads.map((row, i) => i === 133 ? { ...row, title: "changed at the owner" } : row));
  if (process.env.MBT_RUNS) console.info("Native lens evidence", { cold, edited });
  expect(cold).toMatchObject({ rpcs: 8, rows: 400 });
  expect(edited).toMatchObject({ rpcs: 1, rows: 1 });
  expect(edited.bytes).toBeLessThan(4000);
  expect(index).toHaveBeenCalledTimes(1);

  // A previously full last page shrinks, then disappears. The old tail
  // cannot survive in either the response or the next revalidation.
  expect(await walk(threads.slice(0, 399))).toMatchObject({ rpcs: 1 });
  expect(await walk(threads.slice(0, 350))).toMatchObject({ rpcs: 1, rows: 0 });
  expect(await walk(threads.slice(0, 350))).toMatchObject({ rpcs: 1, rows: 0 });
  expect(await walk([])).toMatchObject({ rpcs: 1, rows: 0 });
});

async function retainedInbox(count: number, pageSize?: number) {
  const { desktop, target, runtime } = await desktopWindow(false);
  Object.assign(runtime, { remoteTargetSupportsCapability: () => true });
  const threads = Array.from({ length: count }, (_, i) => ({
    id: String(i), source: "codex", title: `Thread ${i}`, titleSource: "explicit",
    linkedDirectories: [], updatedAt: count - i, createdAt: 1, inbox: { inInbox: true },
  }));
  const publish = () => index.mockResolvedValue({ threads: [...threads], directories: [] });
  publish();
  const requests = vi.spyOn(Session.prototype, "request");
  const read = (cursor?: string, anchor?: string) => desktop.getNavigationQueryPage({
    ...inboxRequest, federationTarget: target, pageSize, cursor,
    ...(anchor && { anchor: { kind: "thread" as const, ref: { backend: "codex" as const, threadId: anchor } } }),
  }, "audit-inbox");
  async function walk() {
    requests.mockClear();
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor);
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor && pages.length <= count);
    expect(pages.flatMap(page => page.entries.map(({ row }) => [row.id, row.title])))
      .toEqual(threads.map(row => [row.id, row.title]));
    return { calls: requests.mock.calls.length, charges: pages.map(navigationQueryPageBudgetBytes) };
  }
  return {
    read, walk,
    rename(i: number) {
      threads[i] = { ...threads[i], title: "edited" };
      publish();
    },
  };
}

it("batches retained native pages when the viewer uses the default limit", async () => {
  const inbox = await retainedInbox(150);
  expect((await inbox.walk()).calls).toBe(3);
  inbox.rename(51);
  expect((await inbox.walk()).calls).toBe(1);
  expect((await inbox.walk()).calls).toBe(1);
});

it("keeps the Inbox chain when an anchored walk reaches the same native cursor", async () => {
  const inbox = await retainedInbox(8, 2);
  await inbox.walk();
  const anchor = await inbox.read(undefined, "2");
  expect(anchor.entries[0].row.id).toBe("2");
  const continuation = await inbox.read(anchor.nextCursor);
  expect(continuation.rangeStart).toBe(4);
  inbox.rename(1);
  const frames = vi.spyOn(Session.prototype, "send");
  expect((await inbox.walk()).calls).toBe(1);
  const reply = frames.mock.calls.find(([frame]) => frame.lane === 2 && frame.frameType === 2)![0];
  const tail = body(reply.payload.subarray(2)).get(11);
  if (!Array.isArray(tail)) throw new Error("Missing retained continuations");
  // The anchor must not evict any of the three unchanged windows.
  expect(tail.map(page => page.get(1))).toEqual([2, 2, 2]);
});

it("does not undercharge an unchanged native window after an edit outside it", async () => {
  const inbox = await retainedInbox(6, 2);
  const cold = await inbox.read();
  inbox.rename(5);
  const edited = await inbox.read();
  expect(edited.entries).toEqual(cold.entries);
  expect(navigationQueryPageBudgetBytes(edited)).toBeGreaterThanOrEqual(navigationQueryPageBudgetBytes(cold));
});

it("charges retained native rows like a fresh read after an edit to a different window", async () => {
  const inbox = await retainedInbox(6, 2);
  const cold = await inbox.walk();
  inbox.rename(2);
  const edited = await inbox.walk();
  expect(edited.charges[0]).toBe(cold.charges[0]);
  expect(edited.charges[2]).toBe(cold.charges[2]);
});

it.each([false, true])("walks only authorized native cursors, even with stale range proofs (gateway %s)", async routed => {
  const { owner, reader, client } = await topology(routed);
  const request = { ...list, scope_params: tuple("lens", "full", tuple("inbox")) };
  const read = (params: CollectionRead) => reader.read(params, 2000, client.signal);
  const head = await read(request);
  if (!head.ok || head.value.kind !== "Page" || !head.value.next_cursor) throw new Error("Missing head");
  const next = await read({ ...request, cursor: head.value.next_cursor });
  if (!next.ok || next.value.kind !== "Page") throw new Error("Missing continuation");
  const range = { ...request, known_baseline: head.value, known_range: [{ ...next.value, page_limit: 1 }] };
  const warm = await read(range);
  expect(warm).toMatchObject({ ok: true, value: { kind: "RangeUnchanged", range_pages: [{ kind: "RangeUnchanged" }] } });
  // Even a genuine proof for a different offset cannot choose the page or
  // suppress its rows. Wrong proofs fall back to the current full window.
  expect(await read({ ...range, known_range: [{ ...head.value, page_limit: 1 }] })).toMatchObject({
    ok: true, value: { range_pages: [{ kind: "Page", items: next.value.items }] },
  });
  const changed = { directories: [], threads: [
    { id: "insert", source: "codex", title: "new", updatedAt: 10, inbox: { inInbox: true }, linkedDirectories: [] },
    { id: "same", source: "codex", title: "codex", updatedAt: 5, inbox: { inInbox: true }, linkedDirectories: [] },
  ] };
  index.mockResolvedValue(changed);
  const fresh = await read(range);
  if (!fresh.ok) throw new Error(JSON.stringify(fresh.error));
  expect(fresh).toMatchObject({ ok: true, value: { kind: "Page", range_pages: [{ kind: "Page" }] } });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  index.mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return changed;
  });
  const pending = read(range);
  await started.promise;
  owner.grants.splice(0, 1);
  resume.resolve();
  expect(await pending).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
});

it("stops before a range overflows the frame and follows the remaining owner cursor", async () => {
  const { reader } = await topology(false);
  const cache = new RemoteNavigationPageBaselines();
  const requests = vi.spyOn(Session.prototype, "request");
  async function walk(title: string) {
    requests.mockClear();
    const threads = Array.from({ length: 300 }, (_, i) => ({
      id: String(i), source: "codex", title: title.repeat(900), model: "m".repeat(400),
      updatedAt: 300 - i, linkedDirectories: [], inbox: { inInbox: true },
    }));
    index.mockResolvedValue({ directories: [], threads });
    const seen = [];
    let cursor: string | undefined;
    do {
      const page = await cache.read({
        ...inboxRequest, federationTarget: { scope: "remote", instanceId: "owner" }, pageSize: 100, cursor,
      }, request => new Pwf3DesktopNavigation(reader, "owner").page(request), true, true);
      seen.push(...page.entries.map(({ row }) => [row.id, row.title]));
      cursor = page.nextCursor;
    } while (cursor && seen.length < threads.length);
    expect(seen).toEqual(threads.map(row => [row.id, row.title]));
    return requests.mock.calls.length;
  }
  expect(await walk("a")).toBe(3);
  // No pair of these full replacements fits the 256 KiB RPC budget.
  expect(await walk("b")).toBe(3);
  expect(await walk("b")).toBe(1);
});

it.each(["Git grant narrows", "direct route takes over"])("retires a native range when the %s", async change => {
  const routed = change === "direct route takes over";
  const { viewer, owner, client, server } = await topology(routed, 19n);
  const link = { id: "directory", label: "Repo", kind: "local", path: "/repo" };
  index.mockResolvedValue({
    directories: [],
    threads: ["first", "second"].map((id, i) => ({
      source: "codex", id, title: id, titleSource: "explicit", createdAt: 1, updatedAt: 2 - i, inbox: { inInbox: true },
      linkedDirectories: [link],
    })),
  });
  const cache = new RemoteNavigationPageBaselines();
  const read = (cursor?: string, pages = cache) => pages.read({
    ...inboxRequest, federationTarget: { scope: "remote", instanceId: "owner" }, pageSize: 1, cursor,
  }, request => {
    const selected = viewer.app.navigation("owner") ?? viewer.app.reader("owner")!;
    return new Pwf3DesktopNavigation(selected, "owner").page(request);
  }, true, true);
  const head = await read();
  expect((await read(head.nextCursor)).entries[0].row.linkedDirectories).toEqual([link]);
  const requests = vi.spyOn(Session.prototype, "request");
  const refreshed = await read();
  expect(refreshed.nextCursor).toBeDefined();
  const params = requests.mock.calls[0][3];
  expect(params instanceof Map && params.has(9)).toBe(true);

  if (routed) {
    await connect(viewer, owner, 3n);
    expect(viewer.app.navigation("owner")).toBeDefined();
  } else {
    owner.policy.changeGrant("client", 3n);
    server.refresh();
    await new Promise(resolve => setImmediate(resolve));
    expect(client.peerReceiveScopes).toBe(3n);
  }
  expect(client.signal.aborted).toBe(false);
  // A fresh read rejects the previous projection's cursor. A retained
  // continuation must do the same, then a new walk must reflect redaction.
  const fresh = new RemoteNavigationPageBaselines();
  await expect(read(refreshed.nextCursor, fresh)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  await expect(read(refreshed.nextCursor)).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  const expected = await read((await read(undefined, fresh)).nextCursor, fresh);
  expect(expected.entries[0].row.linkedDirectories).toEqual([]);
  expect((await read((await read()).nextCursor)).entries).toEqual(expected.entries);
});

it("retires a batched native continuation when its authenticated link closes", async () => {
  const { reader, client } = await topology(false);
  const cache = new RemoteNavigationPageBaselines();
  const read = (cursor?: string) => cache.read({
    ...inboxRequest, federationTarget: { scope: "remote", instanceId: "owner" }, pageSize: 1, cursor,
  }, request => new Pwf3DesktopNavigation(reader, "owner").page(request), true, true);
  const head = await read();
  await read(head.nextCursor);
  const refreshed = await read();
  expect(refreshed.nextCursor).toBeDefined();
  client.close();
  await expect(read(refreshed.nextCursor)).rejects.toThrow();
});

it.each([false, true])("keeps a codec-admitted sidebar page across window IPC and viewer expansion (deltas %s)", async deltas => {
  const { desktop, target, runtime } = await desktopWindow(true);
  Object.assign(runtime, { remoteTargetSupportsCapability: () => deltas });
  const threads = Array.from({ length: 100 }, (_, i) => ({
    id: String(i).padStart(390, "x"), source: "codex", title: '"'.repeat(1000), model: "m".repeat(400), serviceTier: "s".repeat(180),
    linkedDirectories: [], inbox: { inInbox: true },
  }));
  index.mockClear().mockResolvedValue({ directories: [], threads });
  const frames = vi.spyOn(Session.prototype, "send");
  const page = await desktop.getNavigationQueryPage({ ...inboxRequest, federationTarget: target, pageSize: 100 }, "large");
  const replies = frames.mock.calls.map(([frame]) => frame).filter(frame => frame.lane === 2 && frame.frameType === 2);
  expect(replies[0].payload.length).toBeGreaterThan(240 * 1024);
  expect(index).toHaveBeenCalledTimes(1);
  expect(replies).toHaveLength(2);
  const { remoteOwner, ...rows } = page;
  expect(Buffer.byteLength(JSON.stringify(rows))).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  const expanded = expandNavigationRemoteOwner(structuredClone(page));
  expect(expanded.entries.at(-1)?.row.ref.ownerInstanceId).toBe(remoteOwner?.instanceId);
  expect(navigationQueryPageBudgetBytes(expanded)).toBe(replies[0].payload.length - 2);
  expect(navigationPageFits(expanded, navigationQueryPageBudgetBytes(expanded))).toBe(true);
  expect(page.entries).toHaveLength(100);
  const refreshed = await desktop.getNavigationQueryPage({ ...inboxRequest, federationTarget: target, pageSize: 100 }, "large");
  expect(index).toHaveBeenCalledTimes(2);
  expect(navigationQueryPageBudgetBytes(refreshed)).toBe(navigationQueryPageBudgetBytes(page));
  expect(refreshed.entries).toHaveLength(100);
  if (deltas) {
    index.mockResolvedValue({ directories: [], threads: [{ ...threads[0], title: "x".repeat(1000) }, ...threads.slice(1)] });
    const edit = await desktop.getNavigationQueryPage({ ...inboxRequest, federationTarget: target, pageSize: 100 }, "large");
    expect(index).toHaveBeenCalledTimes(3);
    expect(edit.entries.find(entry => entry.row.id === threads[0].id)?.row.title).toBe("x".repeat(1000));
    expect(navigationQueryPageBudgetBytes(edit)).toBe(navigationQueryPageBudgetBytes(page));
  }
});

it.each([false, true])("dispatches window reads through the desktop runtime (gateway %s)", async routed => {
  const { desktop, target } = await desktopWindow(routed);
  const request = { protocol: 2, federationTarget: target, ref: { ...ref, backend: "codex", ownerInstanceId: "owner" } } as const;
  resetPwf3Telemetry();
  const calls = vi.spyOn(Session.prototype, "request");
  const frames = vi.spyOn(Session.prototype, "send");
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
  const hops = routed ? 2 : 1;
  expect(calls.mock.calls.map(call => call[1])).toEqual(
    ["collection.read", "thread.describe", "collection.read"].flatMap(method => Array(hops).fill(method)),
  );
  const replies = frames.mock.calls.map(([frame]) => frame).filter(frame => frame.lane === 2 && frame.frameType === 2);
  expect(replies).toHaveLength(3 * hops);
  calls.mock.calls.forEach(([, method, , params, , route], i) => {
    expect(route?.path).toEqual(!routed ? undefined : i % 2 ? ["client", "gateway"] : ["client"]);
    validatePwf3Request(method, params);
    validatePwf3Response(method, params, body(replies[i].payload).get(1)!, 0x100n);
  });
  expect(emissions["navigation.read"] ?? 0).toBe(0);
  expect(emissions["collection.read"]).toBe(2 * hops);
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

it.each([false, true])("preserves owner fields across partial pages and revisions (gateway %s)", async routed => {
  const { reader } = await topology(routed);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const thread = {
    source: "codex", id: "same", title: "Pinned", titleSource: "explicit", pinnedRank: "a", linkedDirectories: [],
    inbox: { inInbox: true, reason: "updated-since-seen", lastSeenAt: 4 }, createdAt: 3, updatedAt: 7,
    threadStatus: "active", model: "sample", executionMode: "auto", fastMode: true, reasoningEffort: "high",
  } as const;
  const observation = { directories: [], threads: [
    { ...thread, linkedDirectories: [] },
    { ...thread, linkedDirectories: [], id: "child", title: "Child", pinnedRank: undefined, parentThreadId: "same" },
    { ...thread, linkedDirectories: [], id: "second", title: "Other", pinnedRank: undefined, threadStatus: "idle" as const },
  ] };
  index.mockResolvedValue(observation);
  const request = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" }, pageSize: 1 } as const;
  const expected = projectNavigationQuery({ index: observation, request });
  const first = await client.page(request);
  const entries = [...first.entries];
  let cursor = first.nextCursor;
  expect(cursor).toBeDefined();
  while (cursor && entries.length <= expected.entries.length) {
    const next = await client.page({ ...request, cursor });
    expect(next.counts).toEqual(expected.counts);
    entries.push(...next.entries);
    cursor = next.nextCursor;
  }
  expect(entries).toEqual(expected.entries);
  expect(await client.page({ ...request, completeBaselineRevision: first.countsRevision }))
    .toMatchObject({ unchanged: true, counts: expected.counts, entries: [] });
  const selected = { protocol: 2, ref: { threadId: "same", backend: "codex" } } as const;
  const localDetail = await new NavigationDetailService().readSelectedDetail(selected);
  expect((await client.selected(selected)).thread).toEqual(localDetail.thread);
  const entry = { queueEntryId: "q", origin: "manual", model: "sample", title: "T", displayText: "queued",
    manualReleaseRequired: true, holdReason: "held", pauseRevision: 8, paused: false, createdAt: 5, position: 1 };
  queue.mockReturnValue([entry]);
  queuedMode.mockReturnValue({ mode: "auto", nativeMode: "plan" });
  const initial = await client.queue(selected);
  const localQueue = new NavigationDetailService().readQueueProjection(selected);
  expect(initial).toEqual({ ...localQueue, revision: initial.revision });
  expect(initial).toMatchObject({ entries: [entry], queuedExecutionMode: "auto", queuedNativeMode: "plan" });
  queue.mockReturnValue([{ ...entry, pauseRevision: 9 }]);
  const changed = await client.queue({ ...selected, knownRevision: initial.revision });
  expect(changed.entries).toEqual([{ ...entry, pauseRevision: 9 }]);
  expect(changed.revision).not.toBe(initial.revision);
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it.each([
  { routed: false, first: 19n, last: 19n, visible: true },
  { routed: true, first: 19n, last: 19n, visible: true },
  { routed: true, first: 3n, last: 19n, visible: false },
  { routed: true, first: 19n, last: 3n, visible: false },
])("intersects Git visibility at every hop ($first, $last, gateway $routed)", async ({ routed, first, last, visible }) => {
  const { reader, client } = await topology(routed, first, last);
  const link = { id: "directory", label: "Repo", kind: "local", path: "/repo" };
  const gitStatus = { currentBranch: "feature", originRepository: "forge/org/repo", ahead: 1, behind: 2 };
  index.mockResolvedValue({
    directories: [{ key: link.id, path: link.path, label: link.label, gitStatus }],
    threads: [{ source: "codex", id: "same", title: "A", titleSource: "explicit",
      linkedDirectories: [link], projectKey: link.path, inbox: { inInbox: false } }],
  });
  const selected = await new Pwf3DesktopNavigation(reader, "owner").selected({
    protocol: 2, ref: { backend: "codex", threadId: "same" }, includeWorkspaceConfiguration: true,
  });
  expect(selected.thread?.linkedDirectories).toEqual(visible ? [link] : []);
  expect(selected.workspaceDirectories).toEqual(visible ? [{ key: link.id, label: link.label, path: link.path, gitStatus }] : []);
  if (!visible) expect(selected.thread?.projectKey).toBeUndefined();
  if (routed) {
    const result = await reader.describe({ thread: ref, viewOnly: true }, 1000, client.signal);
    expect(result).toMatchObject({ ok: true, value: { header: { inline: visible ? [expect.anything()] : [] } } });
  }
  index.mockResolvedValue({ directories: [], threads: [{
    source: "codex", id: "same", title: "A", linkedDirectories: [link], inbox: { inInbox: true },
  }] });
  const page = await new Pwf3DesktopNavigation(reader, "owner").page(inboxRequest);
  expect(page.entries[0].row.linkedDirectories).toEqual(visible ? [link] : []);
});

it.each([false, true])("binds unchanged proofs to the composite queue key and lens (gateway %s)", async routed => {
  const { read, viewer, client } = await topology(routed);
  const initial = await read(summary);
  if (!initial.ok) throw new Error("Expected a queue revision");
  const alternate = { ...summary, scope_params: tuple(tuple("same", "claude"), "summary") };
  expect(await read({ ...alternate, known_rev: initial.value.collection_rev })).toMatchObject({
    ok: true, value: { kind: "Page" },
  });
  const lens = await read({ ...list, scope_params: tuple("lens", "full", tuple("inbox")) });
  if (!lens.ok) throw new Error("Expected a lens revision");
  expect(await read({ ...list, scope_params: tuple("lens", "full", tuple("recents")), known_rev: lens.value.collection_rev }))
    .toMatchObject({ ok: true, value: { kind: "Page" } });
  if (routed) {
    const bridge = viewer.app.navigation("gateway")!;
    const route = { path: ["client"], target: "owner", effectiveScopeMask: 0n };
    const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
    expect(await bridge.describe({ thread: ref, viewOnly: true }, 500, client.signal, route)).toMatchObject(denied);
    expect(await bridge.read(summary, 500, client.signal, route)).toMatchObject(denied);
  }
});

it.each([false, true])("honors a reverse-only owner grant on native reads (gateway %s)", async routed => {
  const viewer = await endpoint("client");
  const owner = await endpoint("owner");
  const gateway = routed ? await endpoint("gateway") : undefined;
  // The owner dialed out. Only the initiator accepts requests on this link.
  const { server, client } = await connect(owner, gateway ?? viewer, 3n, 0n);
  expect(server.receiveScopes).toBe(0n);
  expect(server.peerReceiveScopes).toBe(3n);
  if (gateway) await connect(viewer, gateway);
  index.mockResolvedValue({ directories: [], threads: [{
    id: "same", source: "codex", title: "Reverse", linkedDirectories: [], inbox: { inInbox: false },
  }] });
  queue.mockReturnValue([]);
  const reader = viewer.app.navigation("owner") ?? viewer.app.reader("owner")!;
  const request = { thread: ref, viewOnly: true };
  const deniedDirection = owner.app.navigation(routed ? "gateway" : "client")!;
  expect(await deniedDirection.describe(request, 500, client.signal)).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(await reader.describe(request, 1000, server.signal)).toMatchObject({ ok: true, value: { thread: ref } });
  expect(await reader.read(summary, 1000, server.signal)).toMatchObject({ ok: true, value: { kind: "Page", items: [] } });
  const exact = { ...list, scope_params: tuple("exact", "full", tuple(ref.threadId, ref.backend)) };
  expect(await reader.read(exact, 1000, server.signal)).toMatchObject({ ok: true, value: { kind: "Page", total_hint: 1 } });
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it("checks a withdrawn gateway grant before opening the routed sidebar inventory", async () => {
  const { owner, read } = await topology(true);
  owner.hop.grants = ["thread_detail"];
  index.mockClear();
  const page = await read({ ...list, scope_params: tuple("lens", "full", tuple("inbox")) });
  expect.soft(page).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(index).not.toHaveBeenCalled();
});

it.each([false, true])("withholds a sidebar page when navigation is withdrawn during ranking (gateway %s)", async routed => {
  const { owner, read } = await topology(routed);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  order.mockImplementationOnce(async () => {
    started.resolve();
    await resume.promise;
    return { members: new Map() };
  });
  const pending = read({ ...list, scope_params: tuple("lens", "full", tuple("inbox")) });
  await started.promise;
  owner.grants.splice(0, 1);
  resume.resolve();
  expect(await pending).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it.each([false, true])("hashes the actual viewer row after projection and Git redaction (gateway %s)", async routed => {
  const { read } = await topology(routed);
  index.mockResolvedValue({ directories: [], threads: [{
    id: "same", source: "codex", title: "Visible", inbox: { inInbox: false }, linkedDirectories: [],
    primaryGitRepository: "private/repository",
  }] });
  for (const scope_params of [null, tuple("lens", "full", tuple("inbox")), tuple("exact", "full", tuple("same", "codex"))]) {
    const page = await read({ ...list, scope_params });
    if (!page.ok || page.value.kind !== "Page") throw new Error("Expected a list page");
    const row = page.value.items[0];
    if (!(row instanceof Map)) throw new Error("Expected a thread row");
    expect(row.has(9)).toBe(false);
    const digest = row.get(16);
    row.delete(16);
    expect(digest).toEqual(new Uint8Array(createHash("sha256").update(encodeCbor(row)).digest().subarray(0, 16)));
  }
});

it.each([17, 65])("prioritizes the primary workspace in a bounded header with %i links", async size => {
  const { reader, client } = await topology(true, 19n);
  const linkedDirectories = Array.from({ length: size }, (_, i) => ({
    id: String(i), path: "/repo/" + i, kind: "local", label: String(i),
  }));
  const primary = linkedDirectories[size - 1];
  index.mockResolvedValue({
    directories: linkedDirectories.map(link => ({ ...link, key: link.id, gitStatus: { currentBranch: "main" } })),
    threads: [{ id: "same", source: "codex", title: "Large", inbox: { inInbox: false },
      projectKey: primary.path, linkedDirectories }],
  });
  const result = await reader.describe({ thread: ref, viewOnly: true }, 1000, client.signal);
  expect(result).toMatchObject({ ok: true, value: { header: { workspaceCount: size } } });
  if (!result.ok) throw new Error("Expected a description");
  expect(result.value.header.inline.length).toBeLessThanOrEqual(16);
  expect(result.value.header.inline[0]?.dirId).toBe(primary.id);
  const detail = await new Pwf3DesktopNavigation(reader, "owner").selected({
    protocol: 2, ref: { ...ref, backend: "codex" }, includeWorkspaceConfiguration: true, workspaceDirectoryScope: "primary",
  });
  expect(detail.workspaceDirectories?.[0]).toMatchObject({ path: primary.path, gitStatus: { currentBranch: "main" } });
  expect(detail.workspaceDirectoriesIncomplete).toBe(true);
});

it("expires a retained queue cursor when a newer description observes a replacement", async () => {
  const { read, reader, client } = await topology(true);
  const entry = { origin: "manual", displayText: "queued", createdAt: 1 };
  queue.mockReturnValue([0, 1].map(position => ({ ...entry, position, queueEntryId: String(position) })));
  const page = await read({ ...summary, page_limit: 1 });
  if (!page.ok || page.value.kind !== "Page" || !page.value.next_cursor) throw new Error("Expected queue cursor");
  queue.mockReturnValue([]);
  const result = await reader.describe({ thread: ref, viewOnly: true }, 1000, client.signal);
  if (!result.ok) throw new Error("Expected a description");
  expect(result.value.header.manifest.get(Id.THREAD_QUEUE)?.count).toBe(0);
  expect(await read({ ...summary, cursor: page.value.next_cursor })).toMatchObject({
    ok: false, error: { code: E.ERR_CURSOR_EXPIRED },
  });
});

const selectedRequest = { protocol: 2, ref: { backend: "codex", threadId: "same" } } as const;
const inboxRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } } as const;
const attachment = { provider: "github", number: 7, org: "o", repo: "r", url: "https://example.org/7", state: "pending" };

it.each([false, true])("reads authoritative configuration, probes and separate history through describe (gateway %s)", async routed => {
  const { reader } = await topology(routed, 19n);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const workspaceMissing = { worktreePath: "/lost", repositoryPath: "/repo", repositoryAvailable: true };
  const runtime = { executionTarget: "local", environmentName: "Test", setupStatus: "completed" };
  const permissionTransitionLog = Array.from({ length: 101 }, (_, i) => ({
    id: String(i), occurredAt: i, status: "applied", fromExecutionMode: "default", toExecutionMode: "auto",
  }));
  config.mockReturnValue({ workspaceMissing, codexEnvironmentRuntime: runtime, permissionTransitionLog, prs: [attachment] });
  const request = { ...selectedRequest, includeWorkspaceConfiguration: true, probeWorkingStates: true };
  const first = await client.selected(request);
  expect(hydrate).toHaveBeenCalledWith(expect.anything(), { probeMissing: true });
  expect(first.thread).toMatchObject({ workspaceMissing, codexEnvironmentRuntime: runtime });
  const history = { name: "permissionTransitionLog" } as const;
  expect(first.collections).toContainEqual(expect.objectContaining({ ...history, count: 101 }));
  expect(await client.selected({ ...request, knownRevision: first.revision })).toMatchObject({
    unchanged: true, collections: first.collections,
  });
  const rows = [];
  let cursor: string | undefined;
  do {
    const response = await client.selected({ ...selectedRequest, collection: { ...history, cursor } });
    rows.push(...response.collectionPage!.values.permissionTransitionLog!);
    cursor = response.collectionPage!.nextCursor;
  } while (cursor && rows.length <= 101);
  expect(rows).toEqual(permissionTransitionLog);
  const prs = await client.selected({ ...selectedRequest, collection: { name: "prs" } });
  expect(prs.collectionPage?.values.prs).toEqual([attachment]);
  config.mockReturnValue({ workspaceHibernated: { worktreePath: "/lost", repositoryPath: "/repo", hibernatedAt: 10 } });
  const changed = await client.selected({ ...request, knownRevision: first.revision });
  expect(changed.thread?.workspaceHibernated?.hibernatedAt).toBe(10);
  expect(changed.revision).not.toBe(first.revision);
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it.each([false, true])("resolves archived and unknown links through read-only owner lookup (gateway %s)", async routed => {
  const { reader } = await topology(routed);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const request = { ...selectedRequest, ref: { ...selectedRequest.ref, threadId: "outside" }, lookup: "thread-link" } as const;
  linkLookup.mockResolvedValueOnce({ archived: true, thread: {
    id: "outside", source: "codex", title: "Archived", titleSource: "derived",
  } }).mockResolvedValueOnce(undefined);
  expect(await client.selected(request)).toMatchObject({ identity: "archived", thread: { title: "Archived" } });
  expect(await client.selected(request)).toMatchObject({ identity: "unresolved", readiness: "ready" });
  expect(hydrate).not.toHaveBeenCalled();
});

it("projects only display metadata from a production Agent and accepts system errors", async () => {
  const { reader, client } = await topology(false);
  const metadata = { name: "Builder", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 3 };
  const observation = await index() as NavigationQueryIndex;
  Object.assign(observation.threads[1], { agent: { ...metadata, instructions: "private", createdAt: 2 } });
  const response = await reader.describe({ thread: ref, viewOnly: true }, 1000, client.signal);
  if (!response.ok) throw new Error("Agent metadata rejected");
  expect(response.value.header.selected?.agent).toEqual(metadata);
  observation.threads[1].threadStatus = "systemError";
  const desktop = new Pwf3DesktopNavigation(reader, "owner");
  expect((await desktop.page(inboxRequest)).entries).toHaveLength(2);
  expect((await desktop.selected(selectedRequest)).thread).toMatchObject({ threadStatus: "systemError", agent: metadata });
});

it("preserves the complete queue chip and manifest for long Markdown links", async () => {
  const { reader, client } = await topology(false);
  const displayText = "[log](https://example.org/" + "界".repeat(1800) + ")";
  queue.mockReturnValue([{ queueEntryId: "q", displayText, origin: "manual", createdAt: 1, position: 0 }]);
  expect((await new Pwf3DesktopNavigation(reader, "owner").queue(selectedRequest)).entries[0].displayText).toBe(displayText);
  expect(await reader.describe({ thread: ref, viewOnly: true }, 1000, client.signal)).toMatchObject({ ok: true });
});

it.each([false, true])("resolves live PR statuses despite a stable owner index (gateway %s)", async routed => {
  const { reader } = await topology(routed, 19n);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const observation = await index() as NavigationQueryIndex;
  Object.assign(observation.threads[1], { prs: [attachment] });
  order.mockClear();
  const page = await client.page(inboxRequest);
  canonical.mockResolvedValue([{ ...attachment, state: "passing" }]);
  const current = await client.page({ ...inboxRequest, completeBaselineRevision: page.countsRevision });
  expect(current.entries.find(entry => entry.row.source === "codex")?.row.prs?.[0].state).toBe("passing");
  expect(current.countsRevision).not.toBe(page.countsRevision);
  expect(order).toHaveBeenCalledOnce();
});

it("asks for backend-specific inventory before projecting membership and counts", async () => {
  const { reader } = await topology(true);
  const observation = await index() as NavigationQueryIndex;
  index.mockImplementation(async ({ backend }) => backend ? {
    ...observation, threads: observation.threads.filter(row => row.source === backend),
  } : observation);
  const page = await new Pwf3DesktopNavigation(reader, "owner").page({ ...inboxRequest, backend: "codex" });
  expect(page.entries.map(entry => entry.row.source)).toEqual(["codex"]);
  expect(page.counts.total).toBe(1);
});

it.each([false, true])("uses the authenticated caller's independent Attention views (gateway %s)", async routed => {
  const { reader } = await topology(routed);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const store = vi.spyOn(getDesktopNavigationQueryStore(), "readPage");
  const threads = ["one", "two"].map(id => ({ id, title: id, titleSource: "derived", source: "codex",
    threadStatus: "idle", linkedDirectories: [], inbox: { inInbox: true }, updatedAt: 1 }));
  index.mockResolvedValue({ threads, directories: [] });
  const views = [false, true].map(promoteOnTurnEnd => ({ id: `window-${routed}-${promoteOnTurnEnd}`, promoteOnTurnEnd }));
  order.mockClear();
  const read = (attentionView: typeof views[number]) =>
    client.page({ ...inboxRequest, query: { kind: "lens", lens: "attention" }, attentionView });
  for (const attentionView of views) {
    await read(attentionView);
    expect(store).toHaveBeenCalledWith(expect.objectContaining({
      scopeKey: "federation:client", request: expect.objectContaining({ attentionView }),
    }));
  }
  expect(order).not.toHaveBeenCalled();
  const event = (threadId: string, method: string) => getDesktopNavigationQueryStore().observeAttentionEvent({
    backend: "codex", notification: { method, params: { threadId, turnId: "turn-" + threadId } },
  } as AgentEvent);
  event("one", "turn/started");
  event("two", "turn/started");
  event("one", "turn/completed");
  index.mockResolvedValue({ threads: [{ ...threads[0], updatedAt: 10 }, { ...threads[1], threadStatus: "active" }], directories: [] });
  expect((await read(views[0])).entries.map(entry => entry.row.id)).toEqual(["two", "one"]);
  expect((await read(views[1])).entries.map(entry => entry.row.id)).toEqual(["one", "two"]);
});

it.each([false, true])("rejects expired history cursors and scope changes before releasing detail (gateway %s)", async routed => {
  const { reader, owner } = await topology(routed, 19n);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const collection = { name: "subthreadOrder" } as const;
  config.mockReturnValue({ subthreadOrder: Array.from({ length: 101 }, (_, i) => String(i)) });
  const first = await client.selected({ ...selectedRequest, collection });
  const cursor = first.collectionPage?.nextCursor;
  expect(cursor).toBeDefined();
  config.mockReturnValue({ subthreadOrder: ["changed"] });
  await expect(client.selected({ ...selectedRequest, collection: { ...collection, cursor } }))
    .rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  hydrate.mockImplementationOnce(async rows => {
    pending.resolve();
    await release.promise;
    return rows;
  });
  const result = client.selected(selectedRequest);
  await pending.promise;
  owner.grants.splice(1);
  release.resolve();
  await expect(result).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("requires Git access at both hops for workspace actions and attachment pages", async () => {
  const { reader } = await topology(true, 3n, 19n);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const denied = { code: E.ERR_SCOPE_DENIED };
  await expect(client.selected({ ...selectedRequest, probeWorkingStates: true })).rejects.toMatchObject(denied);
  await expect(client.selected({ ...selectedRequest, collection: { name: "prs" } })).rejects.toMatchObject(denied);
  expect(hydrate).not.toHaveBeenCalled();
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
});

it.each([true, false])("isolates late reverse PTY data only for a previously bound stream (bound=%s)", async bound => {
  const viewer = await endpoint("viewer");
  const owner = await endpoint("owner");
  const { client, server } = await connect(owner, viewer, 65n);
  if (bound) await owner.app.openRaw("viewer", { backend: "codex", threadId: "t", cols: 80, rows: 24, pwf3StreamId: 2 });
  // Queue bytes before the client observes grant loss, deliver them afterwards.
  server.send({ lane: 4, frameType: 1, flags: 0, streamId: 2, payload: Buffer.of(1) });
  owner.policy.changeGrant("viewer", 1n);
  client.refresh();
  await new Promise(resolve => setImmediate(resolve));
  if (!bound) expect(client.closeCode).toBe(E.ERR_SCOPE_DENIED);
  else {
    expect(client.closeCode).toBeUndefined();
    expect(client.streamSignal(64n, 1).aborted).toBe(false);
    expect(client.streamSignal(64n, 2).aborted).toBe(true);
  }
});

it("resumes a direct native directory read at the publisher epoch", async () => {
  const viewer = await endpoint("viewer");
  const owner = await endpoint("owner");
  const { client, server } = await connect(viewer, owner);
  const read = (resume_epoch?: bigint) => viewer.app.navigation("owner")!.read({
    collection_id: Id.PEER_DIRECTORY, scope_params: tuple("visible"), page_limit: 10,
    resume_epoch, resume_seq: resume_epoch === undefined ? undefined : 0n,
  }, 5000, client.signal);
  const first = await read();
  expect(first).toMatchObject({ ok: true, value: { kind: "Page", resume_seq: 0n, resume_epoch: expect.any(BigInt) } });
  if (!first.ok || first.value.kind !== "Page") throw new Error("Missing snapshot");
  const epoch = first.value.resume_epoch!;
  expect(await read(epoch)).toMatchObject({ ok: true, value: { resume_epoch: epoch } });
  expect(await read(epoch + 1n)).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
  const delta = vi.spyOn(server, "sendPeerDirDelta");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    owner.app.update("viewer", [{ id: "peer", label: "Peer", status: "connected" } as FederationPeerSummary]);
    vi.advanceTimersByTime(100);
    expect(readDelta(delta.mock.calls[0][0])).toMatchObject({ epoch, baseSeq: 0n, newSeq: 1n });
  } finally {
    vi.useRealTimers();
  }
});

it.each([3, 4, 5])("drops late TCP bytes and close but rejects a fresh open (frame %i)", async frameType => {
  const socket = new PassThrough();
  const owner = await endpoint("owner", socket);
  const viewer = await endpoint("viewer");
  const { client, server } = await connect(owner, viewer, 129n);
  const open = tcpOpen(2, "lease", 80);
  server.send(open);
  await new Promise(resolve => setImmediate(resolve));
  expect(socket.destroyed).toBe(false);
  server.send(frameType === 3 ? open : { ...open, frameType, payload: frameType === 4 ? Buffer.of(1) : Buffer.alloc(0) });
  owner.policy.changeGrant("viewer", 1n);
  client.refresh();
  expect(socket.destroyed).toBe(true);
  await new Promise(resolve => setImmediate(resolve));
  expect(client.closeCode).toBe(frameType === 3 ? E.ERR_SCOPE_DENIED : undefined);
});

it("relays and returns an admitted Page over IPC without encoding the response again", async () => {
  const { reader, client } = await topology(true);
  const wire = await import("@pwragent/federation/pwf3-navigation/wire");
  const cbor = await import("@pwragent/federation/pwf3/cbor");
  const map = vi.spyOn(wire, "responseMap");
  const encode = vi.spyOn(cbor, "encodeCbor");
  const pages = () => encode.mock.calls.filter(([value]) => {
    if (!(value instanceof Map)) return false;
    const page = value.get(1) instanceof Map ? value.get(1) : value;
    return page.get(1) === 3 && Array.isArray(page.get(6));
  });
  const bytes = encodeCbor(requestMap(list));
  const result = await reader.read(list, 2000, client.signal);
  if (!result.ok || result.value.kind !== "Page") throw new Error("Expected a routed Page");
  expect(map).not.toHaveBeenCalled();
  expect(pages()).toHaveLength(0);
  const admitted = await readRemoteCollectionIpc(bytes, async () => result);
  expect(admitted.ok).toBe(true);
  expect(map).not.toHaveBeenCalled();
  expect(pages()).toHaveLength(0);
  // A detached response has no association with the admitted byte buffer.
  const fallback = await readRemoteCollectionIpc(bytes, async () => ({ ok: true, value: { ...result.value } }));
  expect(fallback).toEqual(admitted);
  expect(map).toHaveBeenCalledOnce();
  expect(pages()).toHaveLength(1);
});

it("charges scoped sidebar backing and reuses encoded rows for a warm page", async () => {
  const { read } = await topology(true);
  const { retainedPwf3ProjectionBytes } = await import("../app-server/pwf3-collection-service");
  const cbor = await import("@pwragent/federation/pwf3/cbor");
  const encode = vi.spyOn(cbor, "encodePageRow");
  const before = retainedPwf3ProjectionBytes();
  const request = { ...list, scope_params: tuple("lens", "full", tuple("inbox")) };
  const first = await read(request);
  expect(first.ok).toBe(true);
  expect.soft(retainedPwf3ProjectionBytes()).toBeGreaterThan(before);
  encode.mockClear();
  expect(await read(request)).toEqual(first);
  expect(encode).not.toHaveBeenCalled();
});

it("shares one ranked inventory across exact sidebar lookups", async () => {
  const { read } = await topology(true);
  order.mockClear();
  for (const backend of ["codex", "claude"]) {
    const scope_params = tuple("exact", "full", tuple("same", backend));
    const page = await read({ ...list, scope_params });
    if (!page.ok || page.value.kind !== "Page") throw new Error("Expected an exact match");
    expect(page.value.items).toMatchObject([expect.any(Map)]);
    const item = page.value.items[0];
    expect(item instanceof Map && item.get(17)).toBe(backend);
  }
  expect(order).toHaveBeenCalledOnce();
});

it("delivers one admitted selected description through both IPC surfaces and the viewer", async () => {
  const { desktop, target, viewer } = await desktopWindow(true);
  const schema = await import("@pwragent/shared/contracts/pwf3-schema");
  const encode = vi.spyOn(schema, "encodeValue");
  const title = '"'.repeat(248 * 1024);
  config.mockReturnValue({ title });
  const frames = vi.spyOn(Session.prototype, "send");
  const reads = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail");
  function expectOneOwnerEncode() {
    const descriptions = encode.mock.invocationCallOrder.filter((_, i) => encode.mock.calls[i][0] === detail);
    const hops = frames.mock.invocationCallOrder.filter((_, i) => {
      const [frame] = frames.mock.calls[i];
      return frame.lane === 2 && frame.frameType === 2;
    });
    // One encode before the owner sends. The relay and IPC reuse its bytes.
    expect(hops).toHaveLength(2);
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]).toBeLessThan(hops[0]);
  }
  const request = { ...selectedRequest, federationTarget: target };
  const results = await Promise.all(["a", "b"].map(token => desktop.getNavigationSelectedDetail(request, token)));
  const replies = frames.mock.calls.map(([frame]) => frame).filter(frame => frame.lane === 2 && frame.frameType === 2);
  expect(reads).toHaveBeenCalledOnce();
  expect(replies).toHaveLength(2);
  expectOneOwnerEncode();
  expect(frames.mock.calls.some(([frame]) => frame.lane === 3)).toBe(false);
  const bytes = replies[0].payload.subarray(2);
  expect(bytes.length).toBeGreaterThan(247 * 1024);
  expect(bytes.length).toBeLessThanOrEqual(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  expect(Buffer.from(replies[1].payload.subarray(2)).equals(bytes)).toBe(true);
  const { navigationSelectedDetailBudgetBytes } = await import("@pwragent/shared/navigation-remote-owner");
  const result = structuredClone(results[0]);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  expect(navigationSelectedDetailBudgetBytes(result)).toBe(bytes.length);
  expect(result.thread?.title).toBe(title);
  expect(result.ref.ownerInstanceId).toBe("owner");
  const { applyNavigationSelectedDetail, selectNavigationIdentity } = await import("../../renderer/src/lib/navigation-query-state");
  const state = selectNavigationIdentity(undefined, { ...selectedRequest.ref, ownerInstanceId: "owner" });
  const applied = applyNavigationSelectedDetail({ state, sequence: state.pendingSequence, detail: result });
  expect(applied.detail?.thread?.federation?.ref.target).toEqual(target);
  expect(navigationSelectedDetailBudgetBytes(applied.detail!)).toBe(bytes.length);
  const reader = viewer.app.reader("owner")!;
  encode.mockClear();
  frames.mockClear();
  const ipc = await describeThreadIpc(encodeCbor(encodeValue(describe, {
    thread: ref, viewOnly: false, selection: {},
  })), request => reader.describe(request, 2000, AbortSignal.timeout(2000)));
  if (!ipc.ok) throw new Error("Expected admitted detail");
  expect(reads).toHaveBeenCalledTimes(2);
  expectOneOwnerEncode();
  const last = frames.mock.calls.map(([frame]) => frame).filter(frame => frame.lane === 2 && frame.frameType === 2).at(-1)!;
  expect(Buffer.from(ipc.value).equals(last.payload.subarray(2))).toBe(true);
  expect(decodeValue(detail, body(ipc.value)).header.selection?.configuration?.title).toBe(title);
});

it.each([false, true])("resolves a missing active identity once, returning only archived link facts (gateway %s)", async routed => {
  const { reader } = await topology(routed);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const request = { ...selectedRequest, ref: { ...selectedRequest.ref, threadId: "outside" } };
  const thread = { id: "outside", source: "codex", title: "Archived" };
  linkLookup.mockResolvedValueOnce({ archived: true, thread }).mockResolvedValueOnce({ archived: false, thread });
  const calls = vi.spyOn(Session.prototype, "request");
  expect(await client.selected(request)).toMatchObject({ identity: "archived", thread: { title: "Archived" } });
  await expect(client.selected(request)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(linkLookup).toHaveBeenCalledTimes(2);
  expect(calls).toHaveBeenCalledTimes(routed ? 4 : 2);
  expect(hydrate).not.toHaveBeenCalled();
});

it("denies a routed selection before work if the receiving hop lacks detail", async () => {
  const { reader, owner } = await topology(true);
  owner.hop.grants = ["thread_navigation"];
  const reads = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail");
  await expect(new Pwf3DesktopNavigation(reader, "owner").selected(selectedRequest)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(reads).not.toHaveBeenCalled();
});

it.each(["link lost", "link replaced", "access withdrawn"] as const)("tells a lost link apart from lost access during a routed list read (%s)", async event => {
  const { reader, client, viewer, gateway } = await topology(true);
  // Hold the reply on the wire, so the event always lands mid-read.
  const receive = client.receive.bind(client);
  const held: Buffer[] = [];
  const wire = vi.spyOn(client, "receive").mockImplementation(bytes => { held.push(bytes); });
  const pending = reader.read(list, 2000, AbortSignal.timeout(2000));
  await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
  if (event === "link lost") client.close();
  else if (event === "link replaced") await connect(viewer, gateway!, 3n, 3n, false);
  else viewer.revoked.add("owner");
  wire.mockRestore();
  for (const bytes of held) receive(bytes);
  // Only a withdrawn grant is a refusal. A dropped or swapped carrier, such as
  // a move to QUIC, is retryable and must not read as "Couldn't load threads".
  expect(await pending).toMatchObject({ ok: false, error: event === "access withdrawn"
    ? { code: E.ERR_SCOPE_DENIED, retryable: false } : { code: E.ERR_PEER_DISCONNECTED, retryable: true } });
});

it.each([false, true])("shares native detail work until the last reader leaves (gateway %s)", async routed => {
  const { reader, owner } = await topology(routed);
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const reads = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail").mockImplementation(async (request, options) => {
    started.resolve();
    await release.promise;
    options?.signal?.throwIfAborted();
    return { protocol: 2, ref: request.ref, identity: "unresolved", revision: "r", readiness: "ready" };
  });
  const request = { thread: ref, viewOnly: true, selection: {} };
  const first = new AbortController();
  const second = new AbortController();
  const pending = reader.describe(request, 2000, first.signal);
  const survivor = reader.describe(request, 2000, second.signal);
  await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  first.abort();
  expect(await pending).toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  expect(await survivor).toMatchObject({ ok: true });
  expect(reads).toHaveBeenCalledOnce();
  expect(getDesktopNavigationQueryPool().getBudgetUsage().activeReads).toBe(0);
  expect(snapshotPwf3Telemetry().emissions["federation.envelope"] ?? 0).toBe(0);
  owner.hop.grants = ["thread_navigation"];
  expect(await reader.describe(request, 2000, second.signal)).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(reads).toHaveBeenCalledOnce();
});

it("fences pooled native detail across an exact thread invalidation", async () => {
  const { reader } = await topology(false);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const reads = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail").mockImplementation(async request => {
    const revision = reads.mock.calls.length === 1 ? "before" : "after";
    started.resolve();
    await resume.promise;
    return { protocol: 2, ref: request.ref, revision, identity: "unresolved", readiness: "ready" };
  });
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const link = { ...selectedRequest, lookup: "thread-link" } as const;
  const first = client.selected(link);
  await started.promise;
  getDesktopNavigationQueryPool().invalidateExactOwner(undefined, link.ref, "detail");
  const next = client.selected(link);
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  expect((await first).revision).toMatch(/before$/);
  expect((await next).revision).toMatch(/after$/);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("pages escaped environment output without inline duplication or rejecting a codec-sized record", async () => {
  const { reader } = await topology(true, 19n);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const run = { runId: "run", actionId: "dev", actionName: "Dev", command: "dev", startedAt: 1,
    status: "exited", output: '"'.repeat(140 * 1024) };
  config.mockReturnValue({ codexEnvironmentRuntime: { executionTarget: "local", actionRuns: [run] } });
  const initial = await client.selected(selectedRequest);
  expect(initial.thread?.codexEnvironmentRuntime?.actionRuns?.[0].output).toBeUndefined();
  expect(initial.collections).toContainEqual(expect.objectContaining({ name: "environmentActionRuns", count: 1 }));
  const page = await client.selected({ ...selectedRequest, collection: { name: "environmentActionRuns" } });
  expect(page.collectionPage?.values.environmentActionRuns).toEqual([run]);
});

it("reads stack layers once with the admitted owner signal", async () => {
  const { reader } = await topology(true, 19n);
  const layer = { stackKey: "stack", position: 1,
    layer: { branch: "feature", parent: "main", health: "in_sync", role: "layer" } };
  stackLayers.mockResolvedValueOnce({ revision: "stack-rev", count: 1, page: () => [layer] });
  const result = await new Pwf3DesktopNavigation(reader, "owner").selected({
    ...selectedRequest, collection: { name: "stackLayers" },
  });
  expect(stackLayers).toHaveBeenCalledExactlyOnceWith(ref, expect.any(AbortSignal));
  expect(result.collectionPage?.values.stackLayers).toEqual([layer]);
});

function queueRows(count: number, displayText = "later") {
  return Array.from({ length: count }, (_, position) => ({
    queueEntryId: String(position), createdAt: 42, origin: "manual" as const, position, displayText,
  }));
}

it("delivers an admitted queue page through routed IPC and the complete FIFO viewer", async () => {
  const { desktop, target } = await desktopWindow(true);
  const { readCompleteNavigationQueue } = await import("../../renderer/src/lib/navigation-queue-projection");
  const entries = queueRows(100, '"'.repeat(2000) + "界".repeat(40)).map(row => ({ ...row, holdReason: "x".repeat(370) }));
  queue.mockClear().mockReturnValue(entries);
  const frames = vi.spyOn(Session.prototype, "send");
  const stringify = vi.spyOn(JSON, "stringify");
  const result = await readCompleteNavigationQueue({
    owner: { ...selectedRequest.ref, target }, isCancelled: () => false,
    read: async request => structuredClone(await desktop.getNavigationQueueProjection(request, "fifo")),
  });
  const passes = stringify.mock.calls.filter(([value]) => value?.entries?.[0]?.queueEntryId === "0");
  stringify.mockRestore();
  expect(passes).toHaveLength(0);
  const replies = frames.mock.calls.map(([frame]) => frame).filter(frame => frame.lane === 2 && frame.frameType === 2);
  expect(replies).toHaveLength(2);
  const bytes = replies[0].payload.subarray(2);
  expect(bytes.length).toBeGreaterThan(240 * 1024);
  expect(Buffer.from(replies[1].payload.subarray(2)).equals(bytes)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeGreaterThan(NAVIGATION_QUERY_MAX_RESULT_BYTES);
  expect(result).toMatchObject({ codecBytes: bytes.length, entries });
  expect(queue).toHaveBeenCalledOnce();
});

it("requires queue detail at the receiving hop before accessing owner rows", async () => {
  const { read, owner } = await topology(true);
  queue.mockClear();
  owner.hop.grants = ["thread_navigation"];
  await expect(read(summary)).resolves.toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(queue).not.toHaveBeenCalled();
});

it("shares matching native queue reads across independent requests without pooling revisions", async () => {
  const { read } = await topology(false);
  queue.mockClear().mockReturnValue(queueRows(201));
  const publish = vi.spyOn(LiveCollections.prototype, "publish");
  const query = { ...summary, page_limit: 100 };
  const pages = await Promise.all([read(query), read(query), read({ ...query, known_rev: Buffer.alloc(32) })]);
  expect(pages.every(p => p.ok && p.value.kind === "Page")).toBe(true);
  expect(queue).toHaveBeenCalledTimes(2);
  expect(publish).not.toHaveBeenCalled();
});

it("visits each row once for eight independent routed queue sweeps", async () => {
  const { reader } = await topology(true);
  const clients = Array.from({ length: 8 }, () => new Pwf3DesktopNavigation(reader, "owner"));
  const entries = queueRows(205);
  let visits = 0;
  queue.mockClear().mockImplementation(function* () {
    for (const entry of entries) {
      visits++;
      yield entry;
    }
  });
  index.mockClear();
  const codec = await import("@pwragent/federation/pwf3/cbor");
  const encode = vi.spyOn(codec, "encodePageRow");
  const publish = vi.spyOn(LiveCollections.prototype, "publish");
  await Promise.all(clients.map(async client => {
    const first = await client.queue(selectedRequest);
    const next = await client.queue({ ...selectedRequest, cursor: first.nextCursor });
    const last = await client.queue({ ...selectedRequest, cursor: next.nextCursor });
    expect([...first.entries, ...next.entries, ...last.entries]).toEqual(entries);
  }));
  expect(queue).toHaveBeenCalledOnce();
  expect(encode).toHaveBeenCalledTimes(entries.length);
  expect(visits).toBe(entries.length);
  expect(index).toHaveBeenCalledTimes(3);
  expect(publish).not.toHaveBeenCalled();
});

it("pages a queue exceeding the frame limit without losing an entry or restarting", async () => {
  const { desktop, target } = await desktopWindow(false);
  const { readCompleteNavigationQueue } = await import("../../renderer/src/lib/navigation-queue-projection");
  const entries = queueRows(100, "界".repeat(1024));
  queue.mockClear().mockReturnValue(entries);
  const frames = vi.spyOn(Session.prototype, "send");
  const sizes: number[] = [];
  const result = await readCompleteNavigationQueue({
    owner: { ...selectedRequest.ref, target }, isCancelled: () => false,
    read: async request => {
      const page = structuredClone(await desktop.getNavigationQueueProjection(request, "paged"));
      sizes.push(page.codecBytes!);
      return page;
    },
  });
  const replies = frames.mock.calls.map(([frame]) => frame).filter(frame => frame.lane === 2 && frame.frameType === 2);
  expect(sizes).toHaveLength(2);
  expect(sizes).toEqual(replies.map(frame => frame.payload.length - 2));
  expect(sizes[0]).toBeGreaterThan(248 * 1024);
  expect(sizes[0]).toBeLessThan(256 * 1024);
  expect(result.entries).toEqual(entries);
  expect(queue).toHaveBeenCalledOnce();
});

it("fences native FIFO reads on grant withdrawal during the inventory await", async () => {
  const { reader, owner } = await topology(true);
  const current = await index();
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<typeof current>();
  index.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
  queue.mockClear();
  const read = new Pwf3DesktopNavigation(reader, "owner").queue(selectedRequest);
  await started.promise;
  owner.hop.grants = ["thread_navigation"];
  pending.resolve(current);
  await expect(read).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(queue).not.toHaveBeenCalled();
});

it("does not renew a stale FIFO when an earlier description finishes after a queue change", async () => {
  const snapshot = { directories: [], threads: [
    { id: "same", source: "codex", title: "same", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: true } },
  ] } as NavigationQueryIndex;
  const delayed = Promise.withResolvers<NavigationQueryIndex>();
  const load = vi.fn(async () => snapshot).mockReturnValueOnce(delayed.promise);
  let generation = Symbol();
  const rows = vi.fn(() => queueRows(3));
  const owner = new LiveCollections({
    index: load, peers: () => [], todos: async () => [], dependencies: async () => [],
    queue: rows, queueGeneration: () => generation,
  });
  const read = async (cursor?: Uint8Array) => {
    const bytes = encodeCbor(requestMap({ ...summary, page_limit: 1, cursor }));
    const result = await readCollectionIpc(owner, getDesktopNavigationQueryPool(), bytes);
    return result.ok ? decodeCollectionResponse(result.value) : result;
  };
  const description = owner.describe({ thread: ref, viewOnly: true }, new AbortController().signal);
  expect(load).toHaveBeenCalledOnce();
  const page = await read();
  if (!page.ok || page.value.kind !== "Page" || !page.value.next_cursor) throw new Error("Missing cursor");
  generation = Symbol();
  rows.mockReturnValue([]);
  delayed.resolve(snapshot);
  expect((await description).header.manifest.get(Id.THREAD_QUEUE)?.count).toBe(0);
  expect(await read(page.value.next_cursor)).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
  expect(rows).toHaveBeenCalledTimes(2);
});

it("pools local queue byte IPC and expires an earlier session's cursor on the same FIFO", async () => {
  const snapshot = { directories: [], threads: [
    { id: "same", source: "codex", title: "same", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: true } },
  ] } as NavigationQueryIndex;
  const load = vi.fn(() => queueRows(3));
  const session = () => new LiveCollections({
    index: async () => snapshot, peers: () => [], todos: async () => [], dependencies: async () => [], queue: load,
  });
  const read = async (owner: LiveCollections, cursor?: Uint8Array) => {
    const bytes = encodeCbor(requestMap({ ...summary, page_limit: 1, cursor }));
    const result = await readCollectionIpc(owner, getDesktopNavigationQueryPool(), bytes);
    return result.ok ? decodeCollectionResponse(result.value) : result;
  };
  const first = session();
  const next = session();
  const [page, same] = await Promise.all([read(first), read(first), read(next)]);
  expect(page).toEqual(same);
  if (!page.ok || page.value.kind !== "Page" || !page.value.next_cursor) throw new Error("Missing cursor");
  expect(await read(first, page.value.next_cursor)).toMatchObject({ ok: true });
  expect(await read(next, page.value.next_cursor)).toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
  expect(load).toHaveBeenCalledTimes(2);
});

async function phoneIngress(gateway: Endpoint, verifiedConnectIngress: boolean, existing?: Endpoint) {
  const device = existing ?? await endpoint("phone");
  const identity = { ...device.identity, id: "device-" + Buffer.from(device.identity.key).toString("base64url") };
  const pin = { ...gateway.identity, scopes: 3n };
  const ready = Promise.withResolvers<Session>();
  const common = {
    now: () => performance.now(), profiles: new Map([[1, 3], [13, 2]]),
    features: 0x120n, scopes: 3n, handle: async () => {},
  };
  const server: Session = new Session(port(() => client), {
    ...common, identity: gateway.identity, role: Pwf3PeerRole.owner, verifiedConnectIngress,
    ready: ready.resolve, pins: () => [{ ...identity, scopes: 3n }],
  });
  const client: Session = new Session(port(() => server), {
    ...common, identity, role: Pwf3PeerRole.client, pins: () => [pin],
  }, pin);
  onTestFinished(() => { client.close(); server.close(); });
  return ready.promise;
}

it("keeps the phone principal on direct encrypted owner reads and refuses desktop impersonation", async () => {
  const gateway = await endpoint("gateway");
  const owner = await endpoint("owner");
  gateway.grants.push("gateway_relay");
  owner.grants.push("gateway_relay");
  const { client } = await connect(gateway, owner);
  const reader = gateway.app.navigation("owner")!;
  const phone = await phoneIngress(gateway, true);
  const privatePhone = await phoneIngress(gateway, false);
  const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
  index.mockClear().mockResolvedValue({ directories: [], threads: [
    { id: "same", source: "codex", title: "Owner", linkedDirectories: [] },
    { id: "next", source: "codex", title: "Earlier", linkedDirectories: [] },
  ] });
  const forged = { ...list, scope_params: tuple("connect-owner", "summary", "owner", Buffer.alloc(32)) };
  expect(await reader.read(forged, 2000, client.signal)).toMatchObject(denied);
  expect(await reader.readConnect(privatePhone, 1, undefined, client.signal)).toMatchObject(denied);
  expect(index).not.toHaveBeenCalled();
  const result = await reader.readConnect(phone, 1, undefined, client.signal);
  if (!result.ok || result.value.kind !== "Page") throw new Error("Missing owner page");
  expect(result.value.items).toHaveLength(1);
  expect(result.value.next_cursor).toBeDefined();
  const other = await phoneIngress(gateway, true);
  expect(await reader.readConnect(other, 1, result.value.next_cursor, client.signal))
    .toMatchObject({ ok: false, error: { code: E.ERR_CURSOR_EXPIRED } });
  expect(await reader.readConnect(phone, 1, result.value.next_cursor, client.signal)).toMatchObject({ ok: true });
  owner.grants.pop();
  expect(await reader.readConnect(phone, 1, undefined, client.signal)).toMatchObject(denied);
  owner.grants.push("gateway_relay");
  gateway.revoked.add("owner");
  index.mockClear();
  expect(await reader.readConnect(phone, 1, undefined, client.signal)).toMatchObject(denied);
  expect(index).not.toHaveBeenCalled();
});

it("keeps full owner pages on v2 links even when the gateway has a revision", async () => {
  const gateway = await endpoint("gateway");
  const owner = await endpoint("owner");
  gateway.grants.push("gateway_relay");
  owner.grants.push("gateway_relay");
  owner.carrier.profiles = new Map(owner.carrier.profiles).set(13, 2);
  const { client } = await connect(gateway, owner);
  expect(client.profiles?.get(13)).toBe(2);
  const phone = await phoneIngress(gateway, true);
  index.mockResolvedValue({ directories: [], threads: [] });
  const reader = gateway.app.navigation("owner")!;
  const page = await reader.readConnect(phone, 50, undefined, client.signal);
  if (!page.ok) throw new Error("Missing owner snapshot");
  const result = await reader.readConnect(phone, 50, undefined, client.signal, page.value.collection_rev);
  expect(result).toMatchObject({ ok: true, value: { kind: "Page" } });
});

it.each([1, 5, 20])("merges summaries for one verified phone across %i encrypted participants", async count => {
  const gateway = await endpoint("gateway");
  gateway.grants.push("gateway_relay");
  const pinReads = vi.spyOn(gateway.carrier, "pins");
  const remoteReplies: Uint8Array[] = [];
  const ids = ["gateway"];
  for (let i = 1; i < count; i++) {
    const id = "owner-" + i;
    const owner = await endpoint(id);
    owner.grants.push("gateway_relay");
    const { server } = await connect(gateway, owner);
    const send = server.send.bind(server);
    vi.spyOn(server, "send").mockImplementation(frame => {
      if (frame.lane === 2 && frame.frameType === 2) remoteReplies.push(frame.payload);
      return send(frame);
    });
    ids.push(id);
  }
  const denied = await endpoint("denied");
  await connect(gateway, denied);
  const device = await endpoint("phone");
  const phone = await phoneIngress(gateway, true, device);
  gateway.connectBridge.phone(phone);
  const sends = vi.spyOn(phone, "send");
  const snapshot = { directories: [], threads: Array.from({ length: 51 }, (_, i) => ({
    id: String(i), source: "codex" as const, title: "Thread", titleSource: "explicit" as const,
    inbox: { inInbox: false as const }, linkedDirectories: [], updatedAt: i,
  })) };
  index.mockClear().mockResolvedValue(snapshot);
  const local = vi.fn(async () => snapshot);
  const reads = new ConnectReads({
    canonicalReview: async () => undefined, index: local, read: async () => ({}),
    gateway: { local: () => "gateway", owners: active => gateway.connectBridge.summaryOwners(active) },
  });
  let streamId = 0;
  async function request(cursor?: Uint8Array) {
    const params = tuple(Id.THREAD_LIST, tuple("gateway", "summary"), cursor, 50);
    const payload = encodeCbor(tuple("collection.read", 5000, params));
    await reads.handle({ lane: 2, streamId: ++streamId, frameType: 1, flags: 0, payload }, phone.signal, phone);
    const reply = sends.mock.calls.at(-1)![0];
    expect(reply.frameType).toBe(2);
    validatePwf3Response("collection.read", params, body(reply.payload).get(1)!, 0x120n, 3);
    const decoded = decodeCollectionResponse(reply.payload.subarray(2));
    if (!decoded.ok || decoded.value.kind !== "Page") throw new Error("Missing aggregate");
    return decoded.value;
  }
  pinReads.mockClear();
  const head = await request();
  const headBytes = remoteReplies.reduce((total, reply) => total + reply.length, 0);
  expect(index).toHaveBeenCalledTimes(count - 1);
  expect(local).toHaveBeenCalledOnce();
  expect(head.metadata).toEqual(tuple(ids.sort().map(id => tuple(id, "included")), 90));
  expect(head.items).toHaveLength(50);
  expect(head.next_cursor).toBeDefined();
  const tail = await request(head.next_cursor);
  const ordered = snapshot.threads.toReversed().flatMap(t => ids.map(id => [id, t.id]));
  expect([...head.items, ...tail.items].map(row => {
    if (!(row instanceof Map)) throw new Error("Expected qualified row");
    const item = row.get(2);
    return [row.get(1), item instanceof Map && item.get(1)];
  })).toEqual(ordered.slice(0, 100));
  expect(tail.collection_rev).toEqual(head.collection_rev);
  expect(pinReads).not.toHaveBeenCalled();
  const bytes = sends.mock.calls.map(([frame]) => frame.payload.byteLength);
  expect(bytes).toHaveLength(2);
  expect(Math.max(...bytes)).toBeLessThan(8192);
  if (process.env.MBT_RUNS) console.info("Connect page evidence", { count, bytes, reads: index.mock.calls.length + local.mock.calls.length });
  phone.close();
  reads.closed(phone);
  const resumed = await phoneIngress(gateway, true, device);
  gateway.connectBridge.phone(resumed);
  // Even the one-contributor fixture has an enrolled remote candidate.
  // It refuses at the owner before loading its index, so this is not the
  // local-only fast path covered by the dashboard resume state tests.
  expect(gateway.connectBridge.summaryOwners(resumed)?.has("denied")).toBe(true);
  // Measure the phone payload at the handler boundary. Owner RPCs use
  // the real encrypted sessions. Phone framing and transport are excluded.
  const writes = vi.spyOn(resumed, "sendStream").mockResolvedValue(undefined);
  const { SUB_OPEN, SUB_ACK } = Pwf3FrameType.EventStream;
  const open = eventFrame(SUB_OPEN, openParams({
    subId: 1, topic: "dashboard", scope: { kind: "gateway", projection: "summary" },
    resume: { epoch: head.resume_epoch!, seq: head.resume_seq },
  }));
  index.mockClear();
  local.mockClear();
  remoteReplies.length = 0;
  await reads.handle(open, resumed.signal, resumed);
  expect(writes.mock.calls.map(([frame]) => frame.frameType)).toEqual([SUB_ACK]);
  expect(index).toHaveBeenCalledTimes(count - 1);
  expect(local).toHaveBeenCalledOnce();
  const ack = writes.mock.calls[0]![0].payload.byteLength;
  const resumeBytes = remoteReplies.reduce((total, reply) => total + reply.length, 0);
  if (process.env.MBT_RUNS) console.info("Connect owner evidence", { count, headBytes, resumeBytes });
  expect(remoteReplies).toHaveLength(count - 1);
  for (const reply of remoteReplies) {
    expect(decodeCollectionResponse(reply.subarray(2))).toMatchObject({ ok: true, value: { kind: "Unchanged" } });
    expect(reply.byteLength).toBeLessThanOrEqual(128);
  }
  // One id and one pair of u64s. Neither owner count nor page size
  // should affect the acknowledgement budget.
  expect(ack).toBeLessThanOrEqual(32);
  if (process.env.MBT_RUNS) console.info("Connect resume evidence", { count, open: open.payload.byteLength, ack,
    reads: index.mock.calls.length + local.mock.calls.length });
  resumed.close();
  reads.closed(resumed);
  reads.dispose();
});

it("reports partial coverage when an encrypted owner read outlives the gateway deadline", async () => {
  const gateway = await endpoint("gateway");
  const owner = await endpoint("owner");
  gateway.grants.push("gateway_relay");
  owner.grants.push("gateway_relay");
  await connect(gateway, owner);
  const phone = await phoneIngress(gateway, true);
  gateway.connectBridge.phone(phone);
  const sends = vi.spyOn(phone, "send");
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<NavigationQueryIndex>();
  index.mockImplementationOnce(() => {
    started.resolve();
    return delayed.promise;
  });
  const reads = new ConnectReads({
    canonicalReview: async () => undefined, index: async () => ({ directories: [], threads: [] }),
    read: async () => ({}), gateway: { local: () => "gateway", owners: active => gateway.connectBridge.summaryOwners(active) },
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const params = tuple(Id.THREAD_LIST, tuple("gateway", "summary"), undefined, 50);
    const payload = encodeCbor(tuple("collection.read", 10000, params));
    const request = reads.handle({ lane: 2, streamId: 1, frameType: 1, flags: 0, payload }, phone.signal, phone);
    await started.promise;
    await vi.advanceTimersByTimeAsync(4500);
    await request;
    const reply = sends.mock.calls.at(-1)![0];
    expect(reply.frameType).toBe(2);
    expect(decodeCollectionResponse(reply.payload.subarray(2))).toMatchObject({
      ok: true, value: { items: [], metadata: tuple([tuple("gateway", "catching-up")], 90) },
    });
  } finally {
    delayed.resolve({ directories: [], threads: [] });
    reads.closed(phone);
    vi.useRealTimers();
  }
});

it.each([false, true])("checks the decoded queue file bound and rejects malformed base64 (gateway %s)", async routed => {
  const { reader } = await topology(routed);
  const client = new Pwf3DesktopNavigation(reader, "owner");
  const read = (data: string) => {
    readQueued.mockResolvedValue({ queueEntryId: "q", contentHash: "owner", input: [
      { type: "file", name: "queue.bin", mimeType: "application/octet-stream", data },
    ] });
    return client.queueEntry({ backend: "codex", threadId: "same", queueEntryId: "q", forEdit: true });
  };
  const exact = Buffer.alloc(32768, 0xa5).toString("base64");
  const over = Buffer.alloc(32769, 0xa5).toString("base64");
  expect(over.length).toBe(exact.length);
  expect((await read(exact)).input).toMatchObject([{ data: exact }]);
  await expect(read(over)).rejects.toThrow();
  await expect(read("AA!!")).rejects.toThrow();
});
