import { readFileSync } from "node:fs";
import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import { DesktopRemoteBackend } from "../federation/pwf3-desktop-engine";
import { expect, it, onTestFinished, vi } from "vitest";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { decodeNativeRequest, decodeNativeResponse, encodeNativeRequest, encodeNativeResponse } from "@pwragent/federation/pwf3-transport/native-rpc";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { commandHash } from "@pwragent/owner-core/pwf3-command-receipts";
import { PWF3_CORE_FEATURE_MASK, WireErrorCode as E, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { commands, queries, PeerRole, ProfileId, type Dispatch, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import type { Descriptor } from "@pwragent/shared/contracts/pwf3-schema";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import * as adapter from "../federation/pwf3-desktop-domain-adapter";
import { network } from "./helpers/pwf3-desktop-network";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// An independent minimum record for each registered shape. This matrix tests
// the actual dispatcher, codec, authorization and receipt store. The terminal
// owner ports record calls so no external service or workstation is mutated.
function sample(d: Descriptor, field = ""): unknown {
  switch (d.kind) {
    case "integer": return Math.max(d.min, 0);
    case "bigint": return BigInt(d.min) > 0n ? BigInt(d.min) : 0n;
    case "boolean": return false;
    case "bytes": return Buffer.alloc(d.min);
    case "enum": return d.values[0];
    case "text": return field === "backend" ? "codex" : field === "owner" ? "owner" : "a".repeat(Math.max(1, d.min));
    case "array": return Array.from({ length: d.min }, () => sample(d.item));
    case "map": return new Map();
    case "record": return Object.fromEntries(d.fields.filter(f => !f.optional).map(f => [f.name, sample(f.type, f.name)]));
    case "tagged": return sample(d.cases[0][1]);
    case "union": return sample(d.variants[0]);
    case "pair": return [sample(d.first), sample(d.second)];
    case "refine":
    case "recursive": return sample(d.type, field);
    case "ref": throw new Error(d.name);
  }
}

function value<T>(response: Pwf3IpcResult<T>) {
  if (!response.ok) throw new Error("native error " + response.error.code);
  return response.value;
}

function roundTrip(input: DetCbor) {
  return value(decodeCbor(encodeCbor(input)));
}

const caller = { authenticatedOrigin: "viewer", grants: 8191n, role: PeerRole.client };
function endpoint(receiveScopes = caller.grants) {
  return {
    profiles: new Map(Object.values(ProfileId).map(profile => [profile, 5])),
    features: PWF3_CORE_FEATURE_MASK, role: PeerRole.dual, peerRole: PeerRole.dual,
    peerReceiveScopes: caller.grants, receiveScopes,
  } as unknown as Session;
}

async function exchange(method: string, request: unknown, serve: (request: unknown) => Promise<unknown>) {
  const outbound = value(encodeNativeRequest(endpoint(), method, request));
  const params = roundTrip(outbound.params);
  const required = outbound.operation.requiredGrantScopes;
  expect(required).not.toBe(0n);
  for (let bit = 1n; bit <= required; bit <<= 1n) {
    if (!(bit & required)) continue;
    expect(decodeNativeRequest(endpoint(caller.grants & ~bit), "incoming", method, params))
      .toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  }
  const inbound = value(decodeNativeRequest(endpoint(), "incoming", method, params));
  const response = await serve(inbound.request);
  const wire = value(encodeNativeResponse(inbound, response));
  return value(decodeNativeResponse(outbound, roundTrip(wire)));
}

function port(tag: string) {
  return tag.replace(/\.([a-z])/g, (_, c: string) => c.toUpperCase());
}

it("round-trips every native query through its named read port", async () => {
  const db = openInMemoryStateDb();
  onTestFinished(() => db.close());
  const calls: unknown[] = [];
  const ports = Object.fromEntries(Object.entries(queries).map(([tag, q]) => [
    port(tag), async (selector: unknown) => {
      calls.push([tag, selector]);
      return sample(q.result.describe());
    },
  ])) as unknown as OwnerQueries;
  const owner = new DomainDispatcher("owner", new SqliteCommandReceiptStore(db), ports, {} as OwnerCommands);
  const signal = new AbortController().signal;
  for (const [tag, q] of Object.entries(queries)) {
    const selector = sample(q.selector.describe());
    try {
      const response = await exchange("domain.read", { tag, selector }, r => owner.read(r as DomainRead, caller, signal));
      expect(response).toEqual(sample(q.result.describe()));
      expect(calls.splice(0)).toEqual([[tag, selector]]);
    } catch (cause) {
      throw new Error(tag, { cause });
    }
  }
});

it("dispatches every command once, then retries and recovers the exact receipt from storage", async () => {
  const db = openInMemoryStateDb();
  onTestFinished(() => db.close());
  const calls: unknown[] = [];
  const ports = Object.fromEntries(Object.keys(commands).map(tag => [
    port(tag), async (target: unknown, input: unknown) => {
      calls.push([tag, target, input]);
      return { state: "completed", outcome: "completed" };
    },
  ])) as unknown as OwnerCommands;
  const open = () => new DomainDispatcher("owner", new SqliteCommandReceiptStore(db), {} as OwnerQueries, ports);
  for (const [tag, c] of Object.entries(commands)) {
    try {
      const target = sample(c.target.describe());
      const typedInput = sample(c.input.describe());
      const key = { tag, owner: "owner", requestId: tag, target };
      const command = { ...key, typedInput, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) } as Dispatch;
      command.payloadHash = await commandHash(command, encodeCbor);
      const dispatch = () => exchange("command.dispatch", command, r => open().dispatch(r as Dispatch, caller));
      const receipt = await dispatch();
      expect(receipt).toMatchObject({ ...key, state: "completed", outcome: "completed" });
      expect(await dispatch()).toEqual(receipt);
      expect(await exchange("command.receipt", key, async r => open().receipt(r as Dispatch, caller))).toEqual(receipt);
      expect(structuredClone(calls.splice(0))).toEqual(structuredClone([[tag, target, typedInput]]));
    } catch (cause) {
      throw new Error(tag, { cause });
    }
  }
});

const offers = [undefined, ...([1, 3] as const).flatMap(connect =>
  (["owner", "viewer"] as const).map(side => ({ side, connect })))];

it.each(offers.flatMap(published => [false, true].map(routed => ({ routed, published }))))(
  "transports every selector, command and receipt (routed=$routed, offer=$published)", async ({ routed, published }) => {
  const calls: unknown[] = [];
  const reads = Object.fromEntries(Object.entries(queries).map(([tag, q]) => [
    port(tag), async (selector: unknown) => {
      calls.push([tag, selector]);
      return sample(q.result.describe());
    },
  ])) as unknown as OwnerQueries;
  const writes = Object.fromEntries(Object.keys(commands).map(tag => [
    port(tag), async (target: unknown, input: unknown) => {
      calls.push([tag, target, input]);
      return { state: "completed", outcome: "completed" };
    },
  ])) as unknown as OwnerCommands;
  const install = vi.spyOn(adapter, "createDesktopDomainDispatcher").mockImplementation(
    options => new DomainDispatcher(options.owner, options.store, reads, writes),
  );
  onTestFinished(() => { install.mockRestore(); });
  const graph = await network(routed, false, undefined, undefined, undefined, true, false, published);
  if (published) {
    const leg = published.side === "owner" ? graph.last : graph.first;
    expect(leg.server.profiles?.get(ProfileId.CONNECT)).toBe(published.connect);
    expect(leg.client.profiles?.get(ProfileId.THREADS_CORE)).toBe(2);
  }
  for (const node of [graph.viewer, graph.gateway, graph.owner]) {
    if (!node) continue;
    node.caps.push(...FEDERATION_CAPABILITIES);
    Object.assign(node.permissions, { remoteShells: true, portForwarding: true, filePush: true });
  }
  const { domain } = graph.client;
  const requests: DomainRead[] = [];
  const writesToRecover: Dispatch[] = [];
  const signal = AbortSignal.timeout(30000);
  for (const [tag, q] of Object.entries(queries)) {
    const selector = sample(q.selector.describe());
    const response = await domain.read({ tag, selector } as DomainRead, 5000, signal);
    if (published && tag === "queue.lookup") {
      expect(response, tag).toMatchObject({ ok: false, error: { code: E.ERR_PROFILE_UNSUPPORTED } });
      expect(calls).toEqual([]);
      continue;
    }
    requests.push({ tag, selector } as DomainRead);
    expect(response, tag).toEqual({ ok: true, value: sample(q.result.describe()) });
    expect(calls.splice(0)).toEqual([[tag, selector]]);
  }
  for (const [tag, c] of Object.entries(commands)) {
    const target = sample(c.target.describe());
    const typedInput = sample(c.input.describe());
    const key = { tag, owner: "owner", requestId: tag, target };
    const command = { ...key, typedInput, createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32) } as Dispatch;
    command.payloadHash = await commandHash(command, encodeCbor);
    const receipt = await domain.dispatch(command, 5000, signal);
    if (routed && (tag === "admin.membership" || tag === "admin.peerPolicy")) {
      // Even with a recording owner, the session authenticates only its
      // direct peer. A relay may neither dispatch nor look up role changes.
      const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
      expect(receipt, tag).toMatchObject(denied);
      expect(await domain.receipt(key as Dispatch, 5000, signal), tag).toMatchObject(denied);
      expect(calls).toEqual([]);
      continue;
    }
    if (published && tag === "tcp.declareLink") {
      expect(receipt, tag).toMatchObject({ ok: false, error: { code: E.ERR_PROFILE_UNSUPPORTED } });
      expect(await domain.receipt(key as Dispatch, 5000, signal)).toMatchObject({
        ok: false, error: { code: E.ERR_PROFILE_UNSUPPORTED },
      });
      expect(calls).toEqual([]);
      continue;
    }
    writesToRecover.push(command);
    expect(receipt, tag).toMatchObject({ ok: true, value: { ...key, state: "completed", outcome: "completed" } });
    expect(await domain.dispatch(command, 5000, signal), tag).toEqual(receipt);
    expect(await domain.receipt(key as Dispatch, 5000, signal), tag).toEqual(receipt);
    expect(structuredClone(calls.splice(0))).toEqual(structuredClone([[tag, target, typedInput]]));
  }
  // The same authenticated caller may recover a committed outcome on a
  // new ingress, but neither a stale client nor a revoked peer may use it.
  const unavailable = async (client: typeof domain) => {
    for (const request of requests) expect((await client.read(request, 5000, signal)).ok, request.tag).toBe(false);
    for (const command of writesToRecover) {
      const { owner, tag, requestId, target } = command;
      expect((await client.receipt({ owner, tag, requestId, target } as Dispatch, 5000, signal)).ok, tag).toBe(false);
      expect((await client.dispatch(command, 5000, signal)).ok, tag).toBe(false);
    }
    expect(calls).toEqual([]);
  };
  graph.first.disconnect();
  await unavailable(domain);
  const replacement = await graph.reconnect();
  const restored = graph.viewer.engine.client("owner")!.domain;
  for (const request of requests) {
    expect((await restored.read(request, 5000, signal)).ok, request.tag).toBe(true);
    expect(calls.splice(0)).toEqual([[request.tag, request.selector]]);
  }
  for (const command of writesToRecover) {
    const { owner, tag, requestId, target } = command;
    const key = { owner, tag, requestId, target };
    expect(await restored.receipt(key as Dispatch, 5000, signal), tag)
      .toMatchObject({ ok: true, value: { ...key, outcome: "completed" } });
    expect((await restored.dispatch(command, 5000, signal)).ok, tag).toBe(true);
    expect(calls).toEqual([]);
  }
  replacement.revoke();
  expect(replacement.server.signal.aborted).toBe(true);
  replacement.client.close(E.ERR_PEER_REVOKED);
  await unavailable(restored);
  expect(graph.legacy).not.toHaveBeenCalled();
}, 35000);

// Companion to the shared method-to-operation table. Keep inherited calls
// explicit so extending the old client cannot silently inherit an RPC.
it("accounts for RFC 8.9, subsequent backend additions and consolidated desktop entry points", () => {
  const rfc = readFileSync(new URL("../../../../../docs/rfc/pwragent-federation-protocol-v3.md", import.meta.url), "utf8")
    .split("### 8.9 Complete backend disposition")[1].split("**Outside the 183.")[0];
  const names = Object.keys(FEDERATION_BACKEND_METHODS);
  const documented = new Set(Array.from(rfc.matchAll(/`(\w+)`/g), match => match[1]));
  expect(names.filter(name => documented.has(name))).toHaveLength(183);
  expect(names.filter(name => !documented.has(name)).sort()).toEqual([
    "configureFactoryPeer", "createMessagingReviewTodo", "dispatchFactoryPeerThread", "readFactoryPeerStatus",
  ]);
  const retired = new Set(["getNavigationDescendantPage", "getNavigationSnapshot", "listThreads", "manageThreadMergeHolds"]);
  const combined: Record<string, string[]> = {
    removeNavigationDirectory: ["archiveNavigationDirectory"],
    remoteProject: ["browseRemoteProjectFolders", "cancelRemoteProjectClone", "cloneRemoteProjectRepository",
      "listRemoteProjectRoots", "registerRemoteProjectFolder"],
    createScheduledThreadAction: ["createMessagingReviewTodo", "createScheduledExtendedReview", "createScheduledPullRequestReview"],
    updateScheduledThreadAction: ["updateScheduledExtendedReview", "updateScheduledPullRequestReview"],
    getNavigationSelectedDetail: ["getNavigationThreadLinkDetail"],
    handoffThreadWorkspace: ["handoffThreadWorkspaceToNewWorktree"],
    accessAgentMemory: ["readAgentMemory", "writeAgentMemory"],
    startReview: ["startExtendedReview", "startMessagingClaudeReview", "startPullRequestReview"],
    restoreThread: ["undoArchiveThreadV1"],
  };
  const inherited = new Set(["getNavigationSelectedDetail", "getNavigationQueueProjection", "getTurnRequest",
    "renameThread", "startTurn", "submitTurnRequest"]);
  const prototype = DesktopRemoteBackend.prototype;
  for (const name of names) {
    if (retired.has(name)) continue;
    const method = Object.keys(combined).find(key => combined[key].includes(name)) ?? name;
    expect(typeof Reflect.get(prototype, method), name).toBe("function");
    if (!inherited.has(method)) expect(Object.hasOwn(prototype, method), name).toBe(true);
  }
});
