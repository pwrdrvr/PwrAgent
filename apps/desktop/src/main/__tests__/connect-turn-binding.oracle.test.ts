import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { expect, it, vi } from "vitest";
import type { DurableTurnReceipt, SubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import { Pwf3CollectionId as Id, WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { commands, connectCallVersion, describePwf3Operation, getPwf3Operation, pwf3Operations, queries, validatePwf3Request, type Operation } from "@pwragent/shared/contracts/pwf3-registry";
import { createThreadDispatch, fields, lookupTurn, prepareTurn, ReadError, tuple, turnDispatch } from "../../../../../packages/federation/relay/viewer";
import { isConnectAction } from "../federation/connect-actions";
import { supportsApplicationMethod } from "../federation/pwf3-native-application";
import { resourceMethods } from "../federation/pwf3-resource-rpc";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

// Independent of the registry. A new tag has to be handled by the named
// consumer before it can join its family's direct or delegated phone path.
const phoneConsumers = new Map<string, "direct" | "direct and delegated" | "delegated">([
  // ConnectLinks opens and operates a socket on the paired gateway.
  ["connect.link/open", "direct"],
  ["connect.link/pull", "direct"],
  ["connect.link/push", "direct"],
  ["connect.link/close", "direct"],
  // ConnectVoice handles the call and its playback controls at the paired gateway.
  ["connect.voice/status", "direct"],
  ["connect.voice/start", "direct"],
  ["connect.voice/startLaunch", "direct"],
  ["connect.voice/listenLaunch", "direct"],
  ["connect.voice/decideLaunch", "direct"],
  ["connect.voice/startPlayback", "direct"],
  ["connect.voice/pull", "direct"],
  ["connect.voice/listen", "direct"],
  ["connect.voice/push", "direct"],
  ["connect.voice/resume", "direct"],
  ["connect.voice/end", "direct"],
  ["connect.voice/text", "direct"],
  ["connect.voice/textStatus", "direct"],
  ["connect.voice/openStatus", "direct"],
  // ConnectCatalog binds both reads to the verified gateway session.
  ["connect.computers/scan", "direct"],
  ["connect.computers/threads", "direct"],
  // ConnectDashboard aggregates the owner's summaries on the gateway.
  ["events.subscribe/dashboard", "direct"],
  // ConnectImages and ConnectInbox also serve a delegated phone.
  ["connect.image/check", "direct and delegated"],
  ["connect.image/put", "direct and delegated"],
  ["connect.image/get", "direct and delegated"],
  ["connect.image/file", "direct and delegated"],
  ["connect.inbox/list", "direct and delegated"],
  ["connect.inbox/item", "direct and delegated"],
  ["connect.inbox/decide", "direct and delegated"],
  ["connect.settings/undefined", "direct and delegated"],
  // Only the paired gateway probes a destination on the phone's behalf.
  ["connect.checkStart/undefined", "delegated"],
]);

// ConnectOperations validates the selector, admission and paired principal
// before forwarding these to the shared owner services. A tag identifies
// the consumer. Only the supported request shapes may reach it.
const serviceQueries = new Set(["git.workingState", "git.diff", "git.preflight", "git.review", "pty.list", "pty.state", "pty.snapshot"]);
const serviceCommands = new Set(["git.merge", "operator.respond", "pty.open", "pty.reattach", "pty.detach", "pty.close", "thread.model", "execution.set"]);

// Classify the consumer boundary, not the permissions or services installed on
// a particular machine. Desktop platform handler tests partition the domain
// ports (including Outpost-only ports) and tier2-dispatch exercises each tag.
function consumers({ method, variant, phoneRoute, requiresConnectIngress }: Operation) {
  const command = method === "command.dispatch" || method === "command.receipt";
  if (command && !Object.hasOwn(commands, String(variant))) throw Error("unbound command");
  if (method === "domain.read" && !Object.hasOwn(queries, String(variant))) throw Error("unbound query");
  const grant = method === "connect.phoneGrant" && variant === undefined;
  const callback = method === "connect.admitStart" && variant === undefined;
  const placement = method === "connect.placement" && variant === undefined;
  const native = grant || callback || placement || supportsApplicationMethod(method) || resourceMethods.includes(method)
    || method === "thread.describe" || method === "collection.read" || method === "directory"
    || method === "relay.pty" || method === "relay.tcp";
  const key = method + "/" + variant;
  const phone = phoneConsumers.get(key);
  const ingress = phone !== undefined;
  if (!native && !ingress) throw Error("no consumer for " + key);
  if (ingress !== !!requiresConnectIngress) throw Error("wrong phone ingress");
  const delegated = command ? variant === "turn.start" || isConnectAction(variant) || serviceCommands.has(String(variant))
    : method === "domain.read" ? serviceQueries.has(String(variant))
    : method === "events.subscribe" ? variant === "git" || variant === "terminal"
    : method === "collection.read" ? variant === Id.PROJECT_DIRS || variant === Id.THREAD_LIST || variant === Id.THREAD_TODOS
    : ["resource.prepare", "resource.open", "resource.status", "resource.commit", "resource.abort"].includes(method)
      || grant || placement || method === "relay.pty" || phone === "direct and delegated" || phone === "delegated" || method === "thread.history" || method === "thread.window";
  if (delegated !== !!phoneRoute) throw Error("wrong delegated RPC consumer for " + method + "/" + variant);
  return {
    localOwner: ingress ? "verified Connect ingress" : "native owner or transport service",
    remoteDesktop: ingress ? "requires a phone pin" : "native peer protocol",
    delegatedPhone: delegated ? "ConnectDelegation" : "outside delegated unary RPCs",
    headless: ingress ? "requires a paired gateway" : "shares owner ports where installed",
    agent: "tools call owner services without a PWF3 client",
  };
}

it("requires a consumer decision for every registered variant", () => {
  const ingress = pwf3Operations.filter(op => op.requiresConnectIngress);
  expect(ingress.map(op => op.method + "/" + op.variant).sort()).toEqual([...phoneConsumers.keys()].sort());
  for (const op of pwf3Operations) consumers(op);
  expect(() => consumers({ ...pwf3Operations[0]!, method: "future.read" })).toThrow("no consumer");
});

it.each(["scan", "threads"])("keeps computer %s on direct verified ingress", variant => {
  const op = getPwf3Operation("connect.computers", variant)!;
  expect(consumers(op).delegatedPhone).toBe("outside delegated unary RPCs");
  expect(() => consumers({ ...op, requiresConnectIngress: false })).toThrow("wrong phone ingress");
  const grant = getPwf3Operation("connect.phoneGrant")!.variants[0]!;
  expect(() => consumers({ ...op, phoneRoute: grant.phoneRoute })).toThrow("wrong delegated RPC consumer");
});

it("accepts only the delegated grant probe and denies direct phone ingress", () => {
  const grant = pwf3Operations.find(op => op.method === "connect.phoneGrant" && op.variant === undefined)!;
  expect(consumers(grant).delegatedPhone).toBe("ConnectDelegation");
  expect(() => consumers({ ...grant, requiresConnectIngress: true })).toThrow("wrong phone ingress");
  expect(() => consumers({ ...grant, phoneRoute: undefined })).toThrow("wrong delegated RPC consumer");
  expect(() => consumers({ ...grant, variant: "future" })).toThrow("no consumer");
});

it("hands placement only to ConnectDelegation on an attested desktop route", () => {
  const placement = pwf3Operations.find(op => op.method === "connect.placement" && op.variant === undefined)!;
  expect(placement.requiresConnectOwner).toBe(true);
  expect(consumers(placement).delegatedPhone).toBe("ConnectDelegation");
  expect(() => consumers({ ...placement, requiresConnectIngress: true })).toThrow("wrong phone ingress");
  expect(() => consumers({ ...placement, phoneRoute: undefined })).toThrow("wrong delegated RPC consumer");
  expect(() => consumers({ ...placement, variant: "future" })).toThrow("no consumer");
});

it("detects both a lost viewer command and an accidental new phone route", () => {
  const known = getPwf3Operation("command.receipt", "git.merge")!;
  const desktop = getPwf3Operation("command.receipt", "git.squashMerge")!;
  expect(() => consumers({ ...known, phoneRoute: undefined })).toThrow("wrong delegated RPC consumer");
  expect(() => consumers({ ...desktop, phoneRoute: known.phoneRoute })).toThrow("wrong delegated RPC consumer");
});

it("delegates attached review reads and keeps general forge reads on desktop", () => {
  const review = getPwf3Operation("domain.read", "git.review")!;
  const forge = getPwf3Operation("domain.read", "git.forge")!;
  expect(consumers(review).delegatedPhone).toBe("ConnectDelegation");
  expect(consumers(forge).delegatedPhone).toBe("outside delegated unary RPCs");
  expect(() => consumers({ ...review, phoneRoute: undefined })).toThrow("wrong delegated RPC consumer for domain.read/git.review");
  expect(() => consumers({ ...forge, phoneRoute: review.phoneRoute })).toThrow("wrong delegated RPC consumer for domain.read/git.forge");
});

it.each([
  ["connect.image", "put"], ["connect.link", "open"], ["connect.inbox", "decide"], ["connect.voice", "status"],
  ["connect.computers", "scan"], ["connect.computers", "threads"],
] as const)("requires a consumer for a new tag within %s", (method, tag) => {
  const known = getPwf3Operation(method, tag)!;
  expect(() => consumers(known)).not.toThrow();
  expect(() => consumers({ ...known, variant: "future" })).toThrow("no consumer for " + method + "/future");
});

it("separates the delegated destination check from the owner-only admission callback", () => {
  const check = getPwf3Operation("connect.checkStart")!.variants[0]!;
  const admit = getPwf3Operation("connect.admitStart")!.variants[0]!;
  expect(consumers(check).delegatedPhone).toBe("ConnectDelegation");
  expect(consumers(admit).delegatedPhone).toBe("outside delegated unary RPCs");
  expect(() => consumers({ ...admit, phoneRoute: check.phoneRoute })).toThrow("wrong delegated RPC consumer");
  expect(() => consumers({ ...check, phoneRoute: undefined })).toThrow("wrong delegated RPC consumer");
  for (const op of [admit, check]) {
    expect(() => consumers({ ...op, variant: "future" })).toThrow("no consumer");
    expect(() => consumers({ ...op, requiresConnectIngress: !op.requiresConnectIngress })).toThrow("wrong phone ingress");
  }
});

it("translates direct and delegated replies and recovers each terminal result through the typed lookup", async () => {
  const delivered: SubmitDurableTurnRequest[] = [];
  const outcomes = ["completed", "failed", "cancelled"] as const;
  const t = await topology(gatewayId, [ownerIds[0]], owner => {
    const saved = new Map<string, DurableTurnReceipt>();
    return { replies: {
      ownerId: () => owner,
      async submit(_scope, submission, digest) {
        delivered.push(submission);
        const { clientRequest: { id, payloadHash } } = submission;
        const outcome = outcomes[saved.size]!;
        const receipt: DurableTurnReceipt = {
          version: 1, ownerInstanceId: owner, backend: "codex", threadId: thread.id, id, payloadHash,
          nativePayloadHash: digest, state: "completed", outcome, queueEntryId: "hidden",
          acceptedAt: 17, updatedAt: 38, expiresAt: 9999,
          ...(outcome === "completed" && { result: { backend: "codex", threadId: thread.id, turnId: "turn-47" } }),
        };
        saved.set(id, receipt);
        return receipt;
      },
      get: async (_scope, { id }) => saved.get(id) ?? null,
    } };
  });
  const remote = t.owners[0]!;
  t.gateway.grants.set(remote.id, 7);
  remote.grants.set(t.gateway.id, 7);
  let hop = await link(t.gateway, remote, 11);
  const phone = await connectPhone(t.gateway, t.reads, 15n);
  const target = { threadId: thread.id, backend: thread.backend };
  const requestId = (i: number) => "10000000-0000-4000-8000-" + String(i).padStart(12, "0");
  try {
    const blocked = await prepareTurn({ owner: remote.id, target, requestId: requestId(99), created: 501, text: "steer", steer: true });
    await expect(blocked(phone.viewer, remote.id)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
    expect(delivered).toHaveLength(0);
    hop.close();
    hop = await link(t.gateway, remote, 12);
    for (const owner of [gatewayId, remote.id]) {
      const via = owner === gatewayId ? undefined : owner;
      for (const [i, outcome] of outcomes.entries()) {
        const identity = { target, owner, requestId: requestId(i) };
        const text = "Δ reply " + i, steer = i === 0;
        const send = await prepareTurn({ ...identity, created: 502 + i, text, steer });
        const receipt = await send(phone.viewer, via);
        expect(delivered.at(-1)?.request).toEqual({
          ...target, input: [{ type: "text", text }], ...(steer && { delivery: "steer" }),
        });
        expect(delivered.at(-1)?.clientRequest).toMatchObject({ createdAt: 502 + i, id: identity.requestId });
        expect(receipt).toMatchObject({ ...identity, state: "completed", outcome, tag: "turn.start",
          acceptedAtMs: 17n, updatedAtMs: 38n, expiresAtMs: 9999n });
        expect(receipt.result).toEqual(steer ? { turnId: "turn-47" } : undefined);
        expect(receipt.queueEntryId).toBeUndefined();
        expect(await lookupTurn(identity, send.payloadHash)(phone.viewer, via)).toEqual(receipt);
      }
      await expect(lookupTurn({ target, owner, requestId: requestId(97) }, new Uint8Array(32))(phone.viewer, via)).rejects.toBeInstanceOf(ReadError);
    }
    expect(delivered).toHaveLength(6);
  } finally {
    phone.close();
    hop.close();
  }
});

it("pins the revision 1 phone turn bytes, conditional gates and older receipt floor", async () => {
  const image = { type: "image/png", digest: Uint8Array.from({ length: 32 }, (_, i) => i) };
  const key = tuple("thread", "codex");
  const operation = getPwf3Operation("command.dispatch", "turn.start")!;
  for (const [images, steer, version] of [[[], false, 5], [[image], false, 9], [[], true, 12], [[image], true, 12]] as const) {
    const request = await turnDispatch("owner", key, "req", 123, "Δ", images, steer);
    expect(connectCallVersion("command.dispatch", request)).toBe(version);
    const { admission } = describePwf3Operation(operation.resolve(request));
    expect(admission).toMatchObject({
      from: version === 5 ? [1, 2, 4] : [1], to: [2, 4], grants: "7",
      connectIngress: version !== 5, additional: version === 5 ? [] : [[13, version]],
    });
    if (images.length && steer) expect(Buffer.from(encodeCbor(request)).toString("hex")).toBe(
      "a7016a7475726e2e737461727402656f776e6572036372657104187b05582061f8fb734fdeb2f25e02255150a1f0e630"
        + "bae77f1b9659b9e73cd409bb91828d06a201667468726561640265636f64657807a40162ce94036571756575651781a2"
        + "015820000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f0269696d6167652f706e671819"
        + "f5",
    );
  }
  expect(connectCallVersion("command.receipt", tuple("turn.start", "owner", "req", key))).toBe(5);
});

it("preserves every phone launch setting including explicit false and the environment", async () => {
  const launch = await createThreadDispatch("owner", "req", 456, "codex", "/project", "model-7", "Title", {
    access: "full-access", effort: "high", speed: "ultrafast", workspace: "worktree", environment: "env-4",
  });
  expect(fields(launch.get(7))).toEqual(new Map<number, unknown>([
    [1, "codex"], [2, "/project"], [3, "model-7"], [4, "Title"], [5, "full-access"], [6, "ultrafast"],
    [7, "high"], [8, false], [14, "worktree"], [22, tuple("env-4", undefined, "local")],
  ]));
  expect(validatePwf3Request("command.dispatch", launch)).toMatchObject({ typedInput: {
    backend: "codex", projectKey: "/project", model: "model-7", title: "Title", executionMode: "full-access",
    serviceTier: "ultrafast", reasoningEffort: "high", fastMode: false, workMode: "worktree",
  } });
  expect(connectCallVersion("command.dispatch", launch)).toBe(10);
  expect(connectCallVersion("command.dispatch", await createThreadDispatch("owner", "req", 456, "codex"))).toBe(7);
});

it.each([false, true])("follows a join by digest after a new selection, lost answer and replacement, routed %s", async routed => {
  const graph = await topology();
  const { gateway, owners: [first, other], reads } = graph;
  const owner = routed ? first! : gateway;
  const remote = routed ? owner.id : undefined;
  const connect = async (peer: typeof gateway) => {
    gateway.grants.set(peer.id, 7);
    peer.grants.set(gateway.id, 7);
    const connection = await link(gateway, peer, 12);
    graph.refresh();
    return connection;
  };
  let original = await connect(first!);
  const sibling = await connect(other!);
  let phone = await connectPhone(gateway, reads, 15n);
  const old = phone;
  const requestId = "10000000-0000-4000-8000-000000000001";
  const target = { threadId: thread.id, backend: thread.backend };
  const identity = { owner: owner.id, target, requestId };
  const decision = vi.spyOn(owner.owner.replies!, "submit");
  try {
    const send = await prepareTurn({ ...identity, created: Date.now(), text: "original", steer: true });
    // Drop only the final response to the viewer. The owner has run.
    await expect(send({ async read(method, params, via) {
      const reply = await old.viewer.read(method, params, via);
      expect(reply.get(4)).toBe("dispatched");
      throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
    } }, remote)).rejects.toMatchObject({ code: WireErrorCode.ERR_PEER_DISCONNECTED });
    expect(decision).toHaveBeenCalledOnce();
    expect(decision.mock.calls[0]![1].request.delivery).toBe("steer");
    const hash = send.payloadHash.slice();
    // No receipt at an unrelated owner with the same conversation ID.
    await expect(lookupTurn({ ...identity, owner: other!.id }, hash)(phone.viewer, other!.id))
      .rejects.toMatchObject({ code: WireErrorCode.ERR_RESOURCE_NOT_FOUND });
    if (routed) {
      original.close();
      original = await connect(first!);
      expect(phone.session.signal.aborted).toBe(false);
    } else {
      phone.close();
      phone = await connectPhone(gateway, reads, 15n, old.user);
    }
    const check = lookupTurn(identity, hash);
    hash.fill(0);
    const proof = await check(phone.viewer, remote);
    expect(proof).toMatchObject({ ...identity, payloadHash: send.payloadHash, result: { turnId: "turn" } });
    expect(decision).toHaveBeenCalledOnce();
    expect(other!.submitted).toEqual([]);
    expect(owner.submitted).toEqual(["original"]);
  } finally {
    phone.close();
    original.close();
    sibling.close();
  }
});
