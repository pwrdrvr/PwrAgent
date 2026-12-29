import { ThreadTodoError } from "../thread-todos/thread-todo-service";
import { reviewedTodoOwner, dispatchReviewedTodoStart } from "../federation/pwf3-todo-start";
import { createPwf3ReceiptStore } from "../storage/desktop-pwf3-receipts";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import type { ThreadTodo, RunThreadTodoActionRequest } from "@pwragent/shared/contracts/thread-todos";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { body, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { commandHash, type CommandReceiptStore, type StoredCommand } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commands, dispatchHashInput, PeerRole, queries, type Dispatch, type Lookup } from "@pwragent/shared/contracts/pwf3-registry";
import {
  commandHandlers, DomainDispatcher, queryHandlers, type OwnerCommands, type OwnerQueries,
} from "../app-server/pwf3-domain-dispatch";
import { DomainCommandRpc, type DomainServer } from "../federation/pwf3-domain-command-rpc";

it("binds every registered Q and D to an explicit typed owner service", () => {
  const services = new Proxy({}, { get: (_, method) => (...args: unknown[]) => ({ method, args }) });
  const selector = {}, target = {}, typedInput = {}, context = {}, work = {};
  for (const [registry, handlers] of [[queries, queryHandlers], [commands, commandHandlers]] as const) {
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(registry).sort());
    for (const tag of Object.keys(registry)) {
      const handler = Reflect.get(handlers, tag);
      expect(handler, tag).toBeTypeOf("function");
      const request = { tag, selector, target, typedInput };
      const { method, args } = handler(services, request, context, work);
      expect(method, tag).toBe(tag.replace(/\.(.)/, (_, c: string) => c.toUpperCase()));
      const expected = registry === queries ? [selector, context] : [target, typedInput, context, work];
      expect(args, tag).toHaveLength(expected.length);
      expected.forEach((value, i) => expect(args[i], tag).toBe(value));
    }
  }
});

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (bytes: Uint8Array) => sign(null, bytes, privateKey) };
}

async function connect(from: string, server: DomainServer, scopes = 8191n, dual = false) {
  const a = identity(from);
  const b = identity(server.local);
  const ready = Promise.withResolvers<void>();
  const options = { features: 0x1a8n, profiles: new Map([[1, 1], [2, 2], [3, 1]]), scopes, now: Date.now };
  const methods: string[] = [];
  const paths: unknown[] = [];
  const keys: unknown[] = [];
  const port = (remote: () => Session) => ({
    pause() {}, resume() {}, close() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => { remote().receive(bytes); done(); });
    },
  });
  let drop = false;
  const receiving: Session = new Session(port(() => sending), {
    ...options, identity: b, pins: () => [a],
    role: dual ? PeerRole.dual : server.local === "owner" ? PeerRole.owner : PeerRole.gateway,
    async handle(frame, signal) {
      const envelope = body(frame.payload);
      methods.push(String(envelope.get(1)));
      paths.push(envelope.get(5));
      keys.push(envelope.get(4));
      await inbound.handle(frame, signal, server);
    },
  });
  const sending: Session = new Session(port(() => receiving), {
    ...options, identity: a, pins: () => [b], ready: () => ready.resolve(),
    role: dual ? PeerRole.dual : from === "viewer" ? PeerRole.client : PeerRole.gateway,
    async handle(frame, signal) {
      if (drop) {
        drop = false;
        rpc.close();
      } else await rpc.handle(frame, signal, { local: from, authenticate: () => undefined });
    },
  }, b);
  let id = 0;
  const rpc = new DomainCommandRpc(sending, () => ++id);
  const inbound = new DomainCommandRpc(receiving, () => ++id);
  onTestFinished(() => { rpc.close(); inbound.close(); sending.close(); receiving.close(); });
  await ready.promise;
  return {
    rpc, paths, methods, keys, dropNext() { drop = true; },
    cut(code: E) { sending.close(code); rpc.close(); },
    narrow(scopes: bigint) { a.scopes = scopes; receiving.refresh(); },
  };
}

const target = { threadId: "t", backend: "codex" };
const query = { tag: "turn.active", selector: target } as const;
const callerScope = "phone:device-key";
const lookup = { tag: "turn.queue", owner: "owner", requestId: "id", target, callerScope } satisfies Lookup;
const signal = new AbortController().signal;
const route = { target: "owner", path: ["viewer"], effectiveScopeMask: 7n };

function request() {
  // §8.6, explicit numeric keys independent of dispatchHashInput.
  const wire = tuple("turn.queue", "owner", undefined, undefined, undefined, tuple("t", "codex"), tuple("go"));
  const payloadHash = createHash("sha256").update(encodeCbor(wire)).digest();
  return { ...lookup, typedInput: { input: "go" }, payloadHash, createdAtMs: BigInt(Date.now()) } satisfies Dispatch;
}

function host() {
  let seq = 8n;
  const records = new Map<string, StoredCommand>();
  const store: CommandReceiptStore = {
    transaction: run => run(), read: key => records.get(key), readLegacy: () => undefined,
    writeLegacy() { throw new Error("No legacy receipts"); },
    snapshot: () => ({ epoch: 7n, seq }), advance: () => ({ epoch: 7n, seq: ++seq }),
    write: (key, value) => { records.set(key, value); }, pruneExpired: () => undefined,
  };
  const turnActive = vi.fn<OwnerQueries["turnActive"]>(async () => ({ turnId: "running" }));
  const turnQueue = vi.fn<OwnerCommands["turnQueue"]>(async (_target, _input, _context, work) => ({
    state: "dispatched", result: { queueEntryId: work.queueEntryId! },
  }));
  const owner = new DomainDispatcher("owner", store, { turnActive } as unknown as OwnerQueries,
    { turnQueue } as unknown as OwnerCommands);
  const policy = { grants: 8191n, role: PeerRole.client as PeerRole };
  const server: DomainServer = {
    local: "owner", owner,
    authenticate(session, hop) {
      if (session.peer === "viewer") return { ...policy, authenticatedOrigin: "viewer", callerNamespace: callerScope };
      // Only these pinned gateways have a live reverse route to this device.
      if (session.peer === "gateway" || session.peer === "second") {
        if (hop?.path[0] !== "viewer") return;
        return { ...policy, authenticatedOrigin: "viewer", callerNamespace: hop.delegatedCaller };
      }
    },
  };
  return { server, turnActive, turnQueue, policy, store };
}

it.each(["direct", "dual", "gateway"])("uses only native Lane 2 and preserves owner identity (%s)", async mode => {
  const routed = mode !== "direct";
  const { server, turnActive, turnQueue } = host();
  const last = await connect(routed ? "gateway" : "viewer", server, 8191n, mode === "dual");
  const first = routed ? await connect("viewer", { ...server, local: "gateway", next: () => last.rpc },
    8191n, mode === "dual") : last;
  const hop = routed ? route : undefined;
  expect(await first.rpc.read(query, 3000, signal, hop)).toEqual({ ok: true, value: { turnId: "running" } });
  const accepted = await first.rpc.dispatch(request(), 3000, signal, hop);
  expect(accepted).toMatchObject({ ok: true, value: {
    requestId: "id", state: "dispatched", snapshot: { epoch: 7n, seq: 11n },
  } });
  expect(await first.rpc.receipt(lookup, 3000, signal, hop)).toEqual(accepted);
  expect(turnActive).toHaveBeenCalledTimes(1);
  expect(turnActive.mock.calls[0]?.[1].route).toEqual(routed ? ["viewer", "gateway"] : ["viewer"]);
  expect(turnQueue).toHaveBeenCalledExactlyOnceWith(target, { input: "go" }, expect.objectContaining({
    authenticatedOrigin: "viewer", callerNamespace: callerScope, grants: routed ? 7n : 8191n,
  }), expect.objectContaining({ queueEntryId: expect.any(String) }));
  for (const link of [first, last]) {
    expect(link.methods).toEqual(["domain.read", "command.dispatch", "command.receipt"]);
    expect(link.keys).toEqual([undefined, lookup.requestId, undefined]);
  }
  expect(first.paths).toEqual(Array(3).fill(routed ? tuple("owner", ["viewer"], 7) : undefined));
  expect(last.paths).toEqual(Array(3).fill(routed ? tuple("owner", ["viewer", "gateway"], 7, callerScope) : undefined));
});

it("relays through two gateway-only peers without granting either endpoint privileges", async () => {
  const { server, turnQueue, turnActive } = host();
  const last = await connect("second", server);
  const middle = await connect("gateway", { ...server, local: "second", next: () => last.rpc });
  const first = await connect("viewer", { ...server, local: "gateway", next: () => middle.rpc });
  const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
  expect(await first.rpc.read(query, 3000, signal)).toMatchObject(denied);
  expect(await last.rpc.dispatch(request(), 3000, signal)).toMatchObject(denied);
  expect(await first.rpc.dispatch({ ...request(), callerScope: "other" }, 3000, signal, route)).toMatchObject(denied);
  expect(turnActive).not.toHaveBeenCalled();
  expect(turnQueue).not.toHaveBeenCalled();
  const result = await first.rpc.dispatch(request(), 3000, signal, route);
  expect(result).toMatchObject({ ok: true });
  expect(await first.rpc.receipt(lookup, 3000, signal, route)).toEqual(result);
  expect(last.paths[0]).toEqual(tuple("owner", ["viewer", "gateway", "second"], 7, callerScope));
  expect(middle.keys[0]).toBe(lookup.requestId);
  expect(last.keys[0]).toBe(lookup.requestId);
  expect(turnQueue).toHaveBeenCalledTimes(1);
});

it("recovers a lost dispatch reply by receipt over a new path without resubmitting", async () => {
  const { server, turnQueue } = host();
  const direct = await connect("viewer", server);
  direct.dropNext();
  expect(await direct.rpc.dispatch(request(), 3000, signal)).toMatchObject({
    ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true },
  });
  const last = await connect("gateway", server);
  const relay = await connect("viewer", { ...server, local: "gateway", next: () => last.rpc });
  expect(await relay.rpc.receipt(lookup, 3000, signal, route)).toMatchObject({ ok: true, value: { state: "dispatched" } });
  expect(turnQueue).toHaveBeenCalledTimes(1);
  expect([...direct.methods, ...relay.methods, ...last.methods]).toEqual(["command.dispatch", "command.receipt", "command.receipt"]);
});

it("rejects a transit attestation that disagrees with the authenticated reverse route", async () => {
  const { server, turnActive } = host();
  const last = await connect("gateway", {
    ...server,
    authenticate: () => ({
      authenticatedOrigin: "viewer", callerNamespace: "phone:device-other", role: PeerRole.client, grants: 7n,
    }),
  });
  const first = await connect("viewer", { ...server, local: "gateway", next: () => last.rpc });
  expect(await first.rpc.read(query, 3000, signal, route)).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
  expect(last.methods).toEqual(["domain.read"]);
  expect(turnActive).not.toHaveBeenCalled();
});

it("rejects spoofed origins, delegated callers, missing grants and disallowed roles", async () => {
  const { server, turnQueue, policy } = host();
  const { rpc } = await connect("viewer", server);
  const denied = { ok: false, error: { code: E.ERR_SCOPE_DENIED } };
  expect(await rpc.dispatch({ ...request(), callerScope: "phone:device-other" }, 3000, signal)).toMatchObject(denied);
  expect(await rpc.dispatch(request(), 3000, signal, { ...route, path: ["other", "viewer"] })).toMatchObject(denied);
  for (const role of Object.values(PeerRole)) {
    policy.role = role;
    for (let mask = 0; mask <= 7; mask++) {
      policy.grants = BigInt(mask);
      const result = await rpc.receipt(lookup, 3000, signal);
      const allowed = role !== PeerRole.gateway && mask === 7;
      expect(result).toMatchObject({ ok: false, error: { code: allowed ? E.ERR_RESOURCE_NOT_FOUND : E.ERR_SCOPE_DENIED } });
    }
  }
  expect(turnQueue).not.toHaveBeenCalled();
});

it("narrows grants on the outgoing hop and never serves the gateway inventory", async () => {
  const { server, turnActive, turnQueue } = host();
  const last = await connect("gateway", server, 3n);
  const first = await connect("viewer", { ...server, local: "gateway", next: () => last.rpc });
  expect(await first.rpc.dispatch(request(), 3000, signal, route)).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
  expect(await first.rpc.read(query, 3000, signal, route)).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
  expect(last.methods).toEqual([]);
  expect(turnQueue).not.toHaveBeenCalled();
  expect(turnActive).not.toHaveBeenCalled();
});

async function attachmentRequest() {
  const withFile: Dispatch = {
    ...request(), typedInput: { input: "go", resources: [{
      transferId: "ref", digest: new Uint8Array(32), length: 1n, name: "a", mediaType: "text/plain",
      owner: "owner", lifetime: 100n, purpose: "turnInput",
    }] },
  };
  withFile.payloadHash = await commandHash(withFile, encodeCbor);
  return withFile;
}

it.each([
  ["the link closes for a protocol violation", "link", E.ERR_PROTOCOL_VIOLATION],
  ["the link closes for flow control", "link", E.ERR_FLOW_CONTROL_EXCEEDED],
  ["the link closes for a denied frame", "link", E.ERR_SCOPE_DENIED],
  ["the owner withdraws the grant on the link", "grant", 0n],
  ["the owner revokes the viewer", "owner", 0n],
  ["the gateway narrows the viewer", "gateway", 0n],
] as const)("never answers a command that ran with a refusal when %s", async (_name, where, value) => {
  const owner = host();
  const gateway = host();
  const last = await connect("gateway", owner.server);
  const first = await connect("viewer", { ...gateway.server, local: "gateway", next: () => last.rpc });
  const run = owner.turnQueue.getMockImplementation()!;
  owner.turnQueue.mockImplementation(async (...args) => {
    if (where === "link") first.cut(value);
    else if (where === "grant") first.narrow(value);
    else (where === "owner" ? owner : gateway).policy.grants = value;
    return run(...args);
  });
  const result = await first.rpc.dispatch(request(), 3000, signal, route);
  expect(owner.turnQueue).toHaveBeenCalledTimes(1);
  // Both codes tell the viewer that the outcome is unknown.
  expect(result).toMatchObject({ ok: false, error: { code: where === "link" || where === "grant" ? E.ERR_PEER_DISCONNECTED : E.ERR_INTERNAL } });
});

it("requires the original attachment grant even though Lookup omits the refs", async () => {
  const { server, policy } = host();
  const { rpc } = await connect("viewer", server);
  const withFile = await attachmentRequest();
  expect(await rpc.dispatch(withFile, 3000, signal)).toMatchObject({ ok: true });
  policy.grants = 7n;
  expect(await rpc.receipt(lookup, 3000, signal)).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
});

it("withholds a routed receipt if origin policy narrows before the reply", async () => {
  const gateway = host();
  const owner = host();
  const last = await connect("gateway", owner.server);
  const first = await connect("viewer", { ...gateway.server, local: "gateway", next: () => last.rpc });
  const hop = { ...route, effectiveScopeMask: 519n };
  expect(await first.rpc.dispatch(await attachmentRequest(), 3000, signal, hop)).toMatchObject({ ok: true });
  const receipt = owner.server.owner!.receipt.bind(owner.server.owner);
  owner.server.owner!.receipt = (request, context) => {
    const result = receipt(request, context);
    gateway.policy.grants = 7n;
    return result;
  };
  expect(await first.rpc.receipt(lookup, 3000, signal, hop)).toMatchObject({ error: { code: E.ERR_SCOPE_DENIED } });
});

it("carries the reviewed Daybreak choice over native dispatch and replays the same started thread", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const tmp = createTempStateDb("reviewed-start");
  const db = StateDb.open(tmp.dbPath);
  onTestFinished(() => { db.close(); removeTempStateDbDir(tmp.tempDir); vi.unstubAllEnvs(); });
  const card: ThreadTodo = { id: "c", threadId: "t", backend: "claude", title: "Run", kind: "handoff",
    status: "open", action: { type: "start_thread", prompt: "Go" }, createdAt: 1, updatedAt: 2 };
  const startedThread = { backend: "codex" as const, threadId: "child", instanceId: "destination" };
  const run = vi.fn(async (_request: RunThreadTodoActionRequest) => ({ todo: {
    ...card, updatedAt: 3, status: "done" as const, startedThread, result: "Started thread",
  } }));
  const server: DomainServer = { local: "owner",
    owner: reviewedTodoOwner("owner", () => createPwf3ReceiptStore(db), () => card, run),
    authenticate: () => ({ authenticatedOrigin: "viewer", grants: 8n, role: PeerRole.client }),
  };
  const link = await connect("viewer", server, 8n);
  const { rpc, methods } = link;
  const request: RunThreadTodoActionRequest = {
    id: card.id, reviewedCard: card, cyberAccessProgram: "daybreakRed", seenPrompt: "Go", seenExecutionMode: "inherit",
    modelSettings: { backend: "codex", model: "sol", reasoningEffort: "high" }, startOnInstanceId: "destination",
  };
  const dispatch = vi.spyOn(rpc, "dispatch");
  const client = { dispatch: rpc.dispatch.bind(rpc), receipt: rpc.receipt.bind(rpc) };
  link.dropNext();
  const { result, writes } = await measureSqliteWrites(() => dispatchReviewedTodoStart("owner", client, request));
  expect(result).toMatchObject({ status: "done", startedThread });
  expect(await dispatchReviewedTodoStart("owner", client, request)).toEqual(result);
  expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    modelSettings: request.modelSettings, cyberAccessProgram: "daybreakRed", startOnInstanceId: "destination",
  }), card.updatedAt);
  expect(methods).toEqual(["command.dispatch", "command.receipt", "command.dispatch"]);
  const command = dispatch.mock.calls[0]![0];
  const revision = Buffer.alloc(16);
  revision[15] = 2;
  const start = tuple("sol", "daybreakRed", createHash("sha256").update("Go").digest(), "inherit", undefined, "destination", "high");
  const hashInput = tuple("todo.action", "owner", undefined, undefined, undefined,
    tuple("thread", tuple("t", "claude")), tuple("c", revision, "start_thread", start));
  expect(encodeCbor(dispatchHashInput(command))).toEqual(encodeCbor(hashInput));
  const stale = { ...request, reviewedCard: { ...card, updatedAt: 1 } };
  await expect(dispatchReviewedTodoStart("owner", client, stale)).rejects.toThrow("declined");
  expect(run).toHaveBeenCalledTimes(1);
  const denied = await connect("viewer", server, 1n);
  await expect(dispatchReviewedTodoStart("owner", denied.rpc, request)).rejects.toThrow("has not granted");
  expect(denied.methods).toEqual([]);
  expectSqliteWriteBudget({ scenario: "native-reviewed-daybreak-start", writes,
    note: "Durable acceptance, dispatch and terminal receipt for one reviewed to-do start." });
});

function reviewedStart(run: Parameters<typeof reviewedTodoOwner>[3], prompt = "Start") {
  const card: ThreadTodo = { id: "card", threadId: "parent", backend: "codex", title: "Start",
    kind: "handoff", status: "open", action: { type: "start_thread", prompt }, createdAt: 1, updatedAt: 2 };
  const { store } = host();
  const request: RunThreadTodoActionRequest = { id: card.id, reviewedCard: card, seenPrompt: prompt,
    seenExecutionMode: "inherit", modelSettings: { backend: "codex", model: "sol" }, cyberAccessProgram: "daybreakBlue" };
  const link = connect("viewer", { local: "owner", owner: reviewedTodoOwner("owner", () => store, () => card, run),
    authenticate: () => ({ authenticatedOrigin: "viewer", grants: 8n, role: PeerRole.client }) }, 8n);
  return { card, request, link };
}

it("sends a full-length multibyte prompt only after matching the owner's copy", async () => {
  const prompt = "界".repeat(20000);
  const run = vi.fn<Parameters<typeof reviewedTodoOwner>[3]>(async () => ({ todo: {
    ...fixture.card, status: "done", startedThread: { backend: "codex", threadId: "child" },
  } }));
  const fixture = reviewedStart(run, prompt);
  const { rpc } = await fixture.link;
  await expect(dispatchReviewedTodoStart("owner", rpc, { ...fixture.request, seenPrompt: "改" + prompt.slice(1) }))
    .rejects.toThrow("proposal changed");
  expect(run).not.toHaveBeenCalled();
  await expect(dispatchReviewedTodoStart("owner", rpc, fixture.request)).resolves.toHaveProperty("startedThread.threadId", "child");
  expect(run.mock.calls[0]?.[0].seenPrompt).toBe(prompt);
});

it("returns the owner failure and accepts a corrected pre-launch choice on the same revision", async () => {
  const run = vi.fn<Parameters<typeof reviewedTodoOwner>[3]>()
    .mockRejectedValueOnce(new ThreadTodoError("invalid_arguments", "Choose a top-level thread."))
    .mockImplementationOnce(async () => ({ todo: { ...fixture.card, error: "Project miami is unavailable." } }));
  const fixture = reviewedStart(run);
  const { rpc } = await fixture.link;
  await expect(dispatchReviewedTodoStart("owner", rpc, fixture.request)).rejects.toThrow("Choose a top-level thread.");
  const corrected = { ...fixture.request, placement: "top_level" as const };
  await expect(dispatchReviewedTodoStart("owner", rpc, corrected)).rejects.toThrow("Project miami is unavailable.");
  await expect(dispatchReviewedTodoStart("owner", rpc, corrected)).rejects.toThrow("Project miami is unavailable.");
  expect(run).toHaveBeenCalledTimes(2);
});

it("shows a failed runner's reason at the viewer", async () => {
  const run = vi.fn<Parameters<typeof reviewedTodoOwner>[3]>(async () => ({
    todo: { ...fixture.card, error: "Environment nightly is unavailable." },
  }));
  const fixture = reviewedStart(run);
  const { rpc } = await fixture.link;
  await expect(dispatchReviewedTodoStart("owner", rpc, fixture.request)).rejects.toThrow("Environment nightly is unavailable.");
});

it("refuses a changed selection when the original launch is uncertain", async () => {
  const run = vi.fn<Parameters<typeof reviewedTodoOwner>[3]>().mockRejectedValue(new Error("Lost owner result"));
  const fixture = reviewedStart(run);
  const { rpc } = await fixture.link;
  await expect(dispatchReviewedTodoStart("owner", rpc, fixture.request)).rejects.toThrow("unconfirmed");
  await expect(dispatchReviewedTodoStart("owner", rpc, { ...fixture.request, placement: "top_level" }))
    .rejects.toThrow("Another selection");
  expect(run).toHaveBeenCalledOnce();
});

it("follows a still-dispatching receipt after a deadline and returns one started thread", async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const run = vi.fn<Parameters<typeof reviewedTodoOwner>[3]>(async () => {
    entered.resolve();
    await finish.promise;
    return { todo: { ...fixture.card, status: "done", startedThread: { backend: "codex", threadId: "child" } } };
  });
  const fixture = reviewedStart(run);
  const { rpc, methods } = await fixture.link;
  const client: Pick<DomainCommandRpc, "dispatch" | "receipt"> = {
    async dispatch(...args) {
      void rpc.dispatch(...args);
      await entered.promise;
      return { ok: false, error: { code: E.ERR_DEADLINE_EXCEEDED, retryable: true } };
    },
    async receipt(...args) {
      const result = await rpc.receipt(...args);
      finish.resolve();
      return result;
    },
  };
  expect(await dispatchReviewedTodoStart("owner", client, fixture.request)).toHaveProperty("startedThread.threadId", "child");
  expect(methods).toEqual(["command.dispatch", "command.receipt", "command.receipt"]);
  expect(run).toHaveBeenCalledOnce();
});

it("stops following a pending receipt when the viewer cancels", async () => {
  const controller = new AbortController();
  const fixture = reviewedStart(vi.fn());
  await fixture.link;
  const receipt = vi.fn(async () => {
    controller.abort();
    return { ok: false, error: { code: E.ERR_PEER_OFFLINE, retryable: true } } as const;
  });
  const dispatch = vi.fn(async () => ({ ok: false, error: { code: E.ERR_DEADLINE_EXCEEDED, retryable: true } } as const));
  await expect(dispatchReviewedTodoStart("owner", { dispatch, receipt }, fixture.request, controller.signal)).rejects.toThrow();
  expect(dispatch).toHaveBeenCalledOnce();
  expect(receipt).toHaveBeenCalledOnce();
});
