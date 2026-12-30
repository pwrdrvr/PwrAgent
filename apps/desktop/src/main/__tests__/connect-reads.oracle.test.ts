import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { generateFederationIdentityKeyPair } from "@pwragent/federation/federation-identity";
import { allowedPins, startConnectHost } from "@pwragent/federation/pwf3-transport/connect-host";
import { dial } from "@pwragent/federation/pwf3-transport/client-dialer";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { fields } from "@pwragent/federation/pwf3-transport/session";
import { body, record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { Pwf3PeerRole, Pwf3CollectionId as Id, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot } from "@pwragent/owner-core/navigation-query-projection";
import { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import { durableFederationCallerScope, type DurableTurnReceipt, type SubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import type { AppServerReadThreadRequest, AppServerThreadMessageOriginKind } from "@pwragent/shared/contracts/normalized-app-server";
import { ConnectReads } from "../federation/connect-reads";
import { Pwf3IdentityKeyStore } from "../federation/pwf3-identity-key-store";
import { StateDb } from "../state/state-db";
import { SqliteDurableTurnRequestStore } from "../storage/durable-turn-request-store";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const owner = Pwf3IdentityKeyStore.fromPem(randomUUID(), generateFederationIdentityKeyPair().privateKeyPem);
const pin = { ...owner, scopes: 8191n };
const device = Pwf3IdentityKeyStore.fromPem("viewer", generateFederationIdentityKeyPair().privateKeyPem);
const key = Buffer.from(device.key).toString("base64url");
const viewer = { ...device, id: "device-" + key };
const local = {
  source: "codex", id: "a", title: "Local", updatedAt: 17, inbox: { inInbox: true },
  checkoutProject: { key: "/private/checkout", label: "Project" },
  prs: [{ provider: "gitlab.example.org", org: "group", repo: "repo", number: 42,
    url: "https://gitlab.example.org/group/repo/-/merge_requests/42",
    state: "passing", checksAllSkipped: true, changedFiles: 0, headSha: "abc", linkedDirectoryPaths: ["/private/checkout"] }],
} as NavigationThreadSummary;
const inventory = tuple(Id.THREAD_LIST, tuple("lens", "summary", tuple("inventory")), undefined, 50);
const target = tuple("a", "codex");
function dispatchParams(thread: string, backend: string, id: string, created: number, text: string) {
  const key = tuple(thread, backend), input = tuple(text, undefined, "queue");
  const hash = createHash("sha256").update(encodeCbor(tuple("turn.start", owner.id,
    undefined, undefined, undefined, key, input))).digest();
  return tuple("turn.start", owner.id, id, created, hash, key, input);
}
const lookup = (id: string) => tuple("turn.start", owner.id, id, target);
const foreign: NavigationThreadSummary = {
  ...local, id: "b", linkedDirectories: [],
  federation: { ref: { backend: "codex", threadId: "b", target: { scope: "remote", instanceId: "other" } }, instanceLabel: "Peer" },
};
const empty = { replay: { entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } } };

async function fixture(read: ConstructorParameters<typeof ConnectReads>[0]["read"],
  delivery?: ConstructorParameters<typeof ConnectReads>[0]["replies"], send = false, navigation = 2,
  verify?: ConstructorParameters<typeof ConnectReads>[0]["verify"],
  canonicalReview: ConstructorParameters<typeof ConnectReads>[0]["canonicalReview"] = async pr => pr) {
  const lifetime = new AbortController();
  let index = createNavigationQuerySnapshot({
    directories: [], threads: [{ ...local, linkedDirectories: [] }, foreign],
  });
  let granted = true;
  let name = "Studio";
  const handler = new ConnectReads({ verify, canonicalReview, ownerName: () => name, index: async () => index, read, replies: delivery });
  let refresh = () => {};
  const port = await startConnectHost({
    identity: owner, origin: "https://connect.example", signal: lifetime.signal,
    grants: async () => granted ? [{ key, until: Date.now() + 120000 }] : [],
    local: delivery || verify ? {
      pins: () => granted ? [{ ...viewer, scopes: send ? 7n : 3n }] : [],
      pairing: () => false, observe: () => {},
      subscribe: callback => { refresh = callback; return () => {}; },
    } : undefined,
    refreshMs: 100, handle: handler.handle, closed: handler.closed,
  });
  const replies = new Map<number, (reply: Pwf3Frame) => void>();
  let next = 0;
  const dialOptions = {
    identity: viewer, endpoint: "ws://127.0.0.1:" + port, securePairing: false,
    pin, pins: () => [pin], subscribePins: () => () => {}, now: () => performance.now(),
    role: Pwf3PeerRole.client, features: 0x120n, profiles: new Map([[1, navigation], [2, 1]]), scopes: 8191n,
    handle: async (frame: Pwf3Frame) => { replies.get(frame.streamId)?.(frame); },
  };
  const peer = await dial(dialOptions, lifetime.signal);
  if (!peer) throw new Error("PWF3 required");
  return {
    rename: (value: string) => { name = value; },
    close: () => lifetime.abort(),
    revoke: () => { granted = false; refresh(); },
    remove: () => { index = { directories: [], threads: [] }; },
    replace: (value: Omit<typeof index, "directories">) => {
      index = { directories: [], ...value };
      handler.invalidate();
    },
    nextEvent: () => new Promise<Pwf3Frame>(resolve => { replies.set(0, resolve); }),
    invalidate: (keys: string[]) => handler.invalidate(new Set(keys)),
    peer,
    call(method: string, params: DetCbor, deadline = 2000) {
      return new Promise<Pwf3Frame>(resolve => {
        const id = ++next;
        replies.set(id, resolve);
        peer.session.request(id, method, deadline, params, lifetime.signal);
      });
    },
  };
}

function code(reply: Pwf3Frame) {
  expect(reply.frameType).toBe(3);
  const result = decodeWireError(reply.payload);
  if (!result.ok) throw new Error("Invalid error");
  return result.value.code;
}

it("grants only local ownership and read scopes even to a native viewer requesting all scopes", async () => {
  const read = vi.fn(async () => empty);
  const f = await fixture(read);
  try {
    expect(f.peer.session.scopes).toBe(3n);
    const rows = record(body((await f.call("collection.read", inventory)).payload).get(1)).get(6);
    expect(rows).toHaveLength(1);
    if (!Array.isArray(rows)) throw new Error("Missing dashboard");
    const row = record(rows[0]);
    expect(row.get(18)).toBe("review");
    expect(row.get(19)).toBe(true);
    expect(row.get(20)).toBe("Project");
    expect(row.get(21)).toEqual([tuple("gitlab.example.org", "group", "repo", 42, undefined,
      "skipped", "open", undefined, undefined, undefined, undefined, undefined, "gitlab")]);
    expect(encodeCbor(row).length).toBeLessThanOrEqual(250);
    const exact = (key: DetCbor) => f.call("collection.read", tuple(Id.THREAD_LIST, tuple("exact", "summary", key)));
    const selected = record(body((await exact(target)).payload).get(1)).get(6);
    if (!Array.isArray(selected)) throw new Error("Missing selection");
    expect(record(selected[0]).get(21)).toEqual([tuple("gitlab.example.org", "group", "repo", 42, undefined,
      "skipped", "open", undefined, undefined, undefined, undefined, "abc", "gitlab", undefined,
      undefined, undefined, undefined, 0)]);
    expect(code(await exact(tuple("a", "claude")))).toBe(E.ERR_SCOPE_DENIED);
    expect(code(await f.call("collection.read", tuple(Id.PROJECT_DIRS, tuple("roots"))))).toBe(E.ERR_SCOPE_DENIED);
    for (const method of [
      "thread.interrupt", "thread.send", "thread.reply", "thread.receipt", "pty.open", "workspace.transfer", "navigation.unknown",
      "federation.envelope", "backend.readThread",
    ]) {
      expect(code(await f.call(method, tuple("a", "codex")))).toBe(E.ERR_SCOPE_DENIED);
    }
    for (const id of ["a", "b", "c"]) {
      for (const backend of ["codex", "claude"]) {
        const result = await f.call("thread.history", tuple(tuple(id, backend), 10));
        if (id === local.id && backend === local.source) expect(result.frameType).toBe(2);
        else expect(code(result)).toBe(E.ERR_SCOPE_DENIED);
      }
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith({
      threadId: "a", backend: "codex", before: undefined, limit: 10, viewOnly: true, includeTurns: true,
      includeAccounting: false, countsAsActivity: false, preserveAutomaticArchive: true,
    });
  } finally { f.close(); }
});

it("refreshes only the open backend and thread, then resumes all list updates on return", async () => {
  const f = await fixture(async () => empty);
  try {
    const page = record(body((await f.call("thread.history", tuple(target, 10))).payload).get(1));
    const subscribed = f.nextEvent();
    f.peer.session.send({ lane: 3, streamId: 0, frameType: 2, flags: 0, payload: fields(1, "thread", target, page.get(4)!) });
    expect((await subscribed).frameType).toBe(3);
    const update = f.nextEvent();
    f.invalidate([]);
    f.invalidate([JSON.stringify(["claude", "a"]), JSON.stringify(["codex", "b"])]);
    f.invalidate([JSON.stringify(["codex", "a"])]);
    expect(body((await update).payload).get(3)).toBe(E.ERR_CURSOR_EXPIRED);
    const list = record(body((await f.call("collection.read", inventory)).payload).get(1));
    // Invalidate after the read, before opening the subscription.
    f.invalidate([]);
    const reset = f.nextEvent();
    f.peer.session.send({ lane: 3, streamId: 0, frameType: 2, flags: 0,
      payload: fields(2, "collection", inventory, list.get(3)!) });
    expect(body((await reset).payload).get(3)).toBe(E.ERR_CURSOR_EXPIRED);
  } finally { f.close(); }
});

it("projects only message origin kinds in history and reads the title through exact compact selection", async () => {
  const kinds: AppServerThreadMessageOriginKind[] = ["automation", "agent", "sub-agent", "messaging", "pwragent"];
  const messages = kinds.map(kind => ({ id: kind, role: "user" as const, text: "Instruction",
    origin: { kind, dependencyId: "owner-private" } }));
  const f = await fixture(async () => ({ replay: { ...empty.replay, messages } }));
  try {
    const page = record(body((await f.call("thread.history", tuple(target, 10))).payload).get(1));
    expect(page.get(1)).toEqual(kinds.map(kind => tuple(kind, [tuple(kind, "user", "Instruction", kind, 0)])));
    expect(page.has(5) || page.has(6)).toBe(false);
    const header = await f.call("collection.read", tuple(Id.THREAD_LIST, tuple("exact", "compact", target)));
    const rows = record(body(header.payload).get(1)).get(6);
    expect(rows).toEqual([tuple("a", undefined, undefined, "Local", undefined, 1, undefined, 17).set(17, "codex")]);
  } finally { f.close(); }
});

it("recovers a pre-cutover receipt and deduplicates the same reply after reconnect", async () => {
  const { dbPath, tempDir } = createTempStateDb("connect-upgrade-");
  const db = StateDb.open(dbPath);
  const dispatch = vi.fn(async () => ({ backend: "codex" as const, threadId: "a", turnId: "turn" }));
  const ledger = () => new DurableTurnRequestService({
    storage: new SqliteDurableTurnRequestStore(db), ownerInstanceId: owner.id, authorize: async () => {}, dispatch,
  });
  const id = randomUUID(), createdAt = Date.now();
  const submission: SubmitDurableTurnRequest = {
    clientRequest: { version: 1, id, createdAt, payloadHash: "" },
    request: { backend: "codex", threadId: "a", input: [{ type: "text", text: "Hello" }] },
  };
  submission.clientRequest.payloadHash = createHash("sha256")
    .update(canonicalDurableTurnRequest(owner.id, submission)).digest("hex");
  try {
    // Freeze the old persisted identity independently of the current route.
    const prior = JSON.stringify(["federation", owner.id, "phone:device-" + key]);
    expect((await ledger().submit(prior, submission)).state).toBe("dispatched");
    const current = ledger();
    const f = await fixture(async () => empty, {
      ownerId: () => owner.id,
      submit: (scope, value, digest) => current.submit(durableFederationCallerScope(owner.id, scope), value, digest),
      get: (scope, lookup) => current.get(durableFederationCallerScope(owner.id, scope), lookup),
    }, true);
    try {
      const receipt = await f.call("command.receipt", lookup(id));
      const retry = await f.call("command.dispatch", dispatchParams("a", "codex", id, createdAt, "Hello"));
      expect({
        receipt: record(body(receipt.payload).get(1)).get(4),
        retry: record(body(retry.payload).get(1)).get(4),
        dispatches: dispatch.mock.calls.length,
      }).toEqual({ receipt: "dispatched", retry: "dispatched", dispatches: 1 });
      expect(record(body(receipt.payload).get(1)).get(3)).toEqual(Buffer.from(submission.clientRequest.payloadHash, "hex"));
    } finally { f.close(); }
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("retains the native payload digest on lookup through a fresh service", async () => {
  const { dbPath, tempDir } = createTempStateDb("connect-hash-");
  const db = StateDb.open(dbPath);
  const ledger = () => new DurableTurnRequestService({
    storage: new SqliteDurableTurnRequestStore(db), ownerInstanceId: owner.id, authorize: async () => {},
    dispatch: async () => ({ backend: "codex" as const, threadId: "a", turnId: "turn" }),
  });
  const f = await fixture(async () => empty, {
    ownerId: () => owner.id,
    submit: (scope, value, digest) => ledger().submit(durableFederationCallerScope(owner.id, scope), value, digest),
    get: (scope, value) => ledger().get(durableFederationCallerScope(owner.id, scope), value),
  }, true);
  try {
    const id = randomUUID();
    const params = dispatchParams("a", "codex", id, Date.now(), "Preserve the command");
    const sent = await f.call("command.dispatch", params);
    await f.call("collection.read", inventory);
    f.invalidate([]);
    const recovered = await f.call("command.receipt", lookup(id));
    expect(record(body(recovered.payload).get(1)).get(13)).toEqual(record(body(sent.payload).get(1)).get(13));
    for (const frame of [sent, recovered]) {
      expect(record(body(frame.payload).get(1)).get(3)).toEqual(params.get(5));
    }
  } finally {
    f.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("returns the capture cursor for cached history after the feed rotates", async () => {
  const messages = Array.from({ length: 3 }, (_, i) => ({ id: "m" + i, role: "user" as const, text: String(i) }));
  const read = vi.fn(async () => ({ replay: { ...empty.replay, messages } }));
  const f = await fixture(read);
  try {
    const page = async (before?: string) => {
      const reply = await f.call("thread.history", tuple(target, 1, before));
      expect(reply.frameType).toBe(2);
      return record(body(reply.payload).get(1));
    };
    const first = await page();
    f.invalidate([JSON.stringify(["codex", "a"])]);
    const second = await page("m2");
    const third = await page("m1");
    const fresh = await page();
    expect(read).toHaveBeenCalledTimes(2);
    expect(fresh.get(4)).not.toEqual(first.get(4));
    expect(second.get(4)).toEqual(first.get(4));
    expect(third.get(4)).toEqual(first.get(4));
  } finally { f.close(); }
});

it("walks stable older rows through overlapping head refreshes and a provider boundary", async () => {
  const messages = Array.from({ length: 35 }, (_, i) => ({ id: "m" + i, role: "assistant" as const, text: String(i) }));
  const reads: Array<string | undefined> = [];
  const f = await fixture(async request => {
    reads.push(request.before);
    return { replay: { ...empty.replay,
      messages: request.before ? [{ id: "start", role: "user" as const, text: "start" }] : [...messages],
      pagination: { supportsPagination: true, hasPreviousPage: !request.before, previousCursor: request.before ? undefined : "opaque" },
    } };
  });
  try {
    const fetch = async (before?: string) => {
      const reply = await f.call("thread.history", tuple(target, 10, before));
      expect(reply.frameType).toBe(2);
      const page = record(body(reply.payload).get(1));
      const rows = page.get(1);
      if (!Array.isArray(rows)) throw new Error("missing history");
      return { ids: rows.map(row => record(row).get(1)), next: page.get(2) as string | undefined };
    };
    const expected = ["start", ...messages.map(row => row.id)];
    let { ids, next } = await fetch();
    for (let page = 0; page < 4; page++) {
      expect(next).toBe(ids[0]);
      const earlier = await fetch(next);
      ids.unshift(...earlier.ids);
      next = earlier.next;
      messages.push({ id: "live" + page, role: "assistant", text: "update" });
      expect((await fetch()).ids).toEqual(messages.slice(-10).map(message => message.id));
    }
    expect(next).toBeUndefined();
    expect(ids).toEqual(expected);
    expect(reads.filter(Boolean)).toEqual(["opaque"]);
    expect(reads).toHaveLength(6);
  } finally { f.close(); }
});

it("round trips long provider continuations through a bounded thread history anchor", async () => {
  const previousCursor = "a".repeat(1024);
  const read = vi.fn(async (request: AppServerReadThreadRequest) => request.before ? empty : {
    replay: { ...empty.replay, messages: [{ id: "first", role: "user" as const, text: "visible" }],
      pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor } },
  });
  const f = await fixture(read);
  try {
    const page = await f.call("thread.history", tuple(target, 10));
    expect(page.frameType).toBe(2);
    const anchor = record(body(page.payload).get(1)).get(2);
    expect(anchor).toBe("first");
    expect(code(await f.call("thread.history", tuple(target, 10, "unissued")))).toBe(E.ERR_CURSOR_EXPIRED);
    expect((await f.call("thread.history", tuple(target, 10, anchor))).frameType).toBe(2);
    expect(read.mock.calls[1][0].before).toBe(previousCursor);
    await f.call("collection.read", inventory);
    expect(code(await f.call("thread.history", tuple(target, 10, anchor)))).toBe(E.ERR_CURSOR_EXPIRED);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

it("keeps an oversized UTF-8 title from disabling inventory and history", async () => {
  const f = await fixture(async () => empty);
  try {
    const title = "a".repeat(1023) + "📱";
    f.replace({ threads: [{ ...local, title }] });
    const list = await f.call("collection.read", inventory);
    const history = await f.call("thread.history", tuple(target, 10));
    expect([list.frameType, history.frameType]).toEqual([2, 2]);
    const rows = record(body(list.payload).get(1)).get(6);
    if (!Array.isArray(rows)) throw new Error("Missing inventory");
    expect(record(rows[0]).get(4)).toBe(title.slice(0, 1023));
  } finally { f.close(); }
});

it("projects a confirmed queue entry only after the owner's queue result, on submit and lookup", async () => {
  const id = randomUUID();
  const base = { version: 1, id, payloadHash: "ab".repeat(32), ownerInstanceId: owner.id, backend: "codex",
    threadId: "a", queueEntryId: id, acceptedAt: 1, updatedAt: 1, expiresAt: 2 } as const;
  let receipt: DurableTurnReceipt = { ...base, state: "accepted" };
  const f = await fixture(async () => empty, { ownerId: () => owner.id,
    submit: async () => receipt, get: async () => receipt }, true);
  try {
    for (const [state, queued] of [["accepted", false], ["dispatching", false], ["accepted", true],
      ["dispatched", false], ["uncertain", false]] as const) {
      receipt = { ...base, state, result: queued
        ? { backend: "codex", threadId: "a", turnId: "", queueStatus: "queued" } : undefined };
      for (const method of ["command.dispatch", "command.receipt"]) {
        const params = method === "command.dispatch" ? dispatchParams("a", "codex", id, Date.now(), "Hello") : lookup(id);
        const result = record(body((await f.call(method, params)).payload).get(1));
        expect([result.get(1), result.get(4), result.get(8)]).toEqual([id, state, queued ? id : undefined]);
      }
    }
  } finally { f.close(); }
});

it.each([false, true])("only permits exact text turns from a locally approved sender (send=%s)", async send => {
  const id = randomUUID(), createdAt = Date.now();
  type Submit = NonNullable<ConstructorParameters<typeof ConnectReads>[0]["replies"]>["submit"];
  const admitted: boolean[] = [];
  const submit = vi.fn<Submit>(async (_scope, _input, _digest, current) => {
    admitted.push(current());
    throw new Error("fixture refuses dispatch");
  });
  const get = vi.fn(async () => null);
  const f = await fixture(async () => empty, { ownerId: () => owner.id, submit, get }, send);
  try {
    for (const localThread of ["a", "b"]) {
      for (const backend of ["codex", "other"]) {
        for (const text of ["Hello", "", "x".repeat(16385)]) {
          const before = submit.mock.calls.length;
          const response = await f.call("command.dispatch", dispatchParams(localThread, backend, id, createdAt, text));
          const allowed = send && localThread === "a" && backend === "codex" && text === "Hello";
          expect(submit.mock.calls.length - before).toBe(Number(allowed));
          if (!send) expect(code(response)).toBe(E.ERR_SCOPE_DENIED);
        }
      }
    }
    for (const [field, value] of [[2, "other"], [5, new Uint8Array(32)], [8, "other"]] as const) {
      await f.call("command.dispatch", dispatchParams("a", "codex", id, createdAt, "Hello").set(field, value));
    }
    expect(submit).toHaveBeenCalledTimes(Number(send));
    expect(admitted).toEqual(send ? [true] : []);
    if (send) expect(submit).toHaveBeenCalledWith("phone:device-" + key, {
      clientRequest: { id, createdAt, version: 1, payloadHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      request: { backend: "codex", threadId: "a", input: [{ type: "text", text: "Hello" }] },
    }, expect.stringMatching(/^[0-9a-f]{64}$/), expect.any(Function));
    await f.call("command.receipt", lookup(id));
    expect(get).toHaveBeenCalledTimes(Number(send));
    for (const method of ["thread.interrupt", "pty.open", "workspace.transfer", "federation.envelope"]) {
      expect(code(await f.call(method, tuple("a", "codex")))).toBe(E.ERR_SCOPE_DENIED);
    }
    f.revoke();
    await f.peer.closed;
    if (send) expect(submit.mock.calls[0]![3]()).toBe(false);
  } finally { f.close(); }
});

it.each(["deadline", "ownership", "revocation"])("fences an in-flight read across %s", async mode => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await fixture(async () => {
    started.resolve();
    await release.promise;
    return empty;
  });
  try {
    const reply = f.call("thread.history", tuple(target, 10), mode === "deadline" ? 150 : 2000);
    await started.promise;
    if (mode === "deadline") expect(code(await reply)).toBe(E.ERR_DEADLINE_EXCEEDED);
    if (mode === "ownership") {
      f.remove();
      release.resolve();
      expect(code(await reply)).toBe(E.ERR_SCOPE_DENIED);
    }
    if (mode === "revocation") {
      f.revoke();
      await f.peer.closed;
      expect(code(await reply)).toBe(E.ERR_PEER_DISCONNECTED);
      await expect(f.call("thread.history", tuple(target, 10))).rejects.toBeDefined();
    }
  } finally {
    release.resolve();
    f.close();
  }
});

it("never admits a stale, malformed or unbounded grant", () => {
  const now = Date.now();
  for (const until of [now - 1, now, NaN, Infinity, now + 180001]) {
    expect(allowedPins([{ key, until }], now)).toEqual([]);
  }
  expect(allowedPins([{ key: "other", until: now + 1 }], now)).toEqual([]);
  expect(allowedPins([{ key, until: now + 1 }], now)).toEqual([
    { id: viewer.id, key: device.key, scopes: 3n },
  ]);
  expect(() => allowedPins(Array(65).fill({ key, until: now + 1 }), now)).toThrow();
});

it("refills a giant message by bounded batches instead of rereading the provider per tap", async () => {
  const text = "a".repeat(15999) + "📱".repeat(300000) + "end";
  const read = vi.fn(async () => ({
    replay: { ...empty.replay, messages: [{ id: "m", role: "assistant" as const, text }] },
  }));
  const f = await fixture(read);
  try {
    let anchor;
    const parts: string[] = [];
    do {
      const reply = await f.call("thread.history", tuple(target, 10, anchor));
      expect(reply.frameType).toBe(2);
      expect(reply.payload.length).toBeLessThan(65536);
      const page = record(body(reply.payload).get(1));
      const turns = page.get(1);
      if (!Array.isArray(turns)) throw new Error("missing history");
      const segments = record(turns[0]).get(2);
      if (!Array.isArray(segments)) throw new Error("missing message");
      parts.unshift(segments.map(item => record(item).get(3)).join(""));
      anchor = page.get(2);
      expect(parts.length).toBeLessThan(50);
    } while (anchor);
    expect(parts.join("") === text).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

it("serves a bounded suffix of an oversized transcript and keeps the session", async () => {
  const f = await fixture(async request => request.limit === 1 ? empty : {
    replay: { ...empty.replay, messages: [{ id: "m", role: "user", text: "x".repeat(262145) }] },
  });
  try {
    const first = await f.call("thread.history", tuple(target, 10));
    expect(first.frameType).toBe(2);
    expect(first.payload.length).toBeLessThan(65536);
    expect(record(body(first.payload).get(1)).get(2)).toBeTruthy();
    expect((await f.call("thread.history", tuple(target, 1))).frameType).toBe(2);
  } finally { f.close(); }
});

it("keeps the entire local inventory readable at UTF-16 presentation boundaries", async () => {
  const f = await fixture(async () => empty);
  try {
    for (const offset of [1, 2]) {
      const input = (limit: number) => "a".repeat(limit - offset) + "📱!";
      const expected = (limit: number) => "a".repeat(limit - offset) + (offset === 2 ? "📱" : "");
      const other = { ...local, id: "other", summary: input(160), model: input(120),
        checkoutProject: { key: "key", label: input(100) },
        prs: [{ ...local.prs![0]!, title: input(160) }] };
      f.replace({ threads: [local, other] });
      const page = await f.call("collection.read", inventory);
      expect(page.frameType).toBe(2);
      const rows = record(body(page.payload).get(1)).get(6);
      if (!Array.isArray(rows)) throw new Error("Missing inventory");
      const row = record(rows[1]);
      const reviews = row.get(21);
      if (!Array.isArray(reviews)) throw new Error("Missing reviews");
      expect([row.get(20), row.get(23), row.get(26), record(reviews[0]).get(5)])
        .toEqual([expected(100), expected(160), undefined, expected(160)]);
      expect((await f.call("thread.history", tuple(target, 10))).frameType).toBe(2);
    }
  } finally { f.close(); }
});

it("checks just the selected attached MR and binds its observation to the exact read", async () => {
  const pr = local.prs![0]!;
  const verify = vi.fn(async () => ({ pr: { ...pr, lifecycleState: "merged" as const }, fetchedAt: 123456789 }));
  const f = await fixture(async () => empty, undefined, false, 4, verify);
  const request = (number: number) => tuple(Id.THREAD_LIST,
    tuple("exact", "summary", target, tuple(pr.provider, pr.org, pr.repo, number)), undefined, 1);
  try {
    await f.call("collection.read", inventory);
    expect(verify).not.toHaveBeenCalled();
    const result = await f.call("collection.read", request(42));
    expect(result.frameType).toBe(2);
    const page = record(body(result.payload).get(1));
    expect(page.get(10)).toEqual(tuple(123456789));
    expect(page.get(6)).toMatchObject([expect.any(Map)]);
    const rows = page.get(6);
    if (!Array.isArray(rows)) throw Error("no rows");
    const links = record(rows[0]).get(21);
    if (!Array.isArray(links)) throw Error("no reviews");
    expect(record(links[0]).get(7)).toBe("merged");
    expect(code(await f.call("collection.read", request(43)))).toBe(E.ERR_SCOPE_DENIED);
    expect(verify).toHaveBeenCalledTimes(1);
  } finally { f.close(); }
});

it.each(["merge", "push", "failure"])("never dates a stale provider result after a registry %s on an unchanged overlay", async event => {
  const initial = { ...local.prs![0]!, headSha: "before", checksAllSkipped: undefined };
  let status = initial;
  const verify = vi.fn(async () => {
    status = event === "merge" ? { ...initial, lifecycleState: "merged" }
      : event === "push" ? { ...initial, headSha: "after" } : { ...initial, checkState: "failing" };
    return { pr: initial, fetchedAt: 123 };
  });
  const canonical = vi.fn(async () => status);
  const f = await fixture(async () => empty, undefined, false, 4, verify, canonical);
  const request = tuple(Id.THREAD_LIST,
    tuple("exact", "summary", target, tuple(initial.provider, initial.org, initial.repo, initial.number)), undefined, 1);
  try {
    await f.call("collection.read", inventory);
    expect(canonical).not.toHaveBeenCalled();
    const page = record(body((await f.call("collection.read", request)).payload).get(1));
    expect(page.has(10)).toBe(false);
    const rows = page.get(6);
    if (!Array.isArray(rows)) throw Error("no rows");
    const links = record(rows[0]).get(21);
    if (!Array.isArray(links)) throw Error("no reviews");
    const link = record(links[0]);
    expect(link.get(7)).toBe(event === "merge" ? "merged" : "open");
    expect(link.get(12)).toBe(status.headSha);
    expect(link.get(6)).toBe(event === "failure" ? "failing" : "passing");
    expect(verify).toHaveBeenCalledWith(expect.anything(), initial, expect.anything());
    expect(canonical).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

it("shares overlapping lookups but rechecks attachment before releasing either response", async () => {
  const pr = local.prs![0]!;
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const verify = vi.fn(async () => {
    started.resolve();
    await gate.promise;
    return { pr, fetchedAt: 123 };
  });
  const f = await fixture(async () => empty, undefined, false, 4, verify);
  const request = tuple(Id.THREAD_LIST,
    tuple("exact", "summary", target, tuple(pr.provider, pr.org, pr.repo, pr.number)), undefined, 1);
  try {
    const first = f.call("collection.read", request);
    await started.promise;
    const second = f.call("collection.read", request);
    // A later reply on the same session witnesses admission of both requests.
    await f.call("collection.read", inventory);
    f.remove();
    gate.resolve();
    expect([code(await first), code(await second)]).toEqual([E.ERR_SCOPE_DENIED, E.ERR_SCOPE_DENIED]);
    expect(verify).toHaveBeenCalledTimes(1);
  } finally { gate.resolve(); f.close(); }
});

it.each([2, 3])("binds owner renames to the negotiated inventory without rescanning rows (v%i)", async navigation => {
  const f = await fixture(async () => empty, undefined, false, navigation);
  try {
    let reads = 0;
    const page = async () => record(body((await f.call("collection.read", inventory)).payload).get(1));
    for (const count of [16, 32, 64]) {
      f.replace({ threads: Array.from({ length: count }, (_, i) =>
        ({ ...local, id: String(i), get title() { reads++; return "Work"; } })) });
      reads = 0;
      const versions = new Set<string>();
      for (const name of ["Studio", "Home", "Studio"]) {
        f.rename(name);
        const result = await page();
        expect(result.get(10)).toEqual(navigation === 3 ? tuple("complete", name) : tuple("complete"));
        versions.add(String(result.get(2)));
      }
      expect(versions.size).toBe(navigation === 3 ? 2 : 1);
      expect(reads).toBe(count);
    }
    f.replace({ threads: [] });
    expect((await page()).get(10)).toEqual(navigation === 3 ? tuple("complete", "Studio") : tuple("complete"));
  } finally { f.close(); }
});

it("publishes coverage changes on empty pages and binds them to the revision", async () => {
  const f = await fixture(async () => empty);
  try {
    const versions = new Set<string>();
    for (const state of ["checking", "degraded", "complete"] as const) {
      f.replace({ threads: [foreign], coverage: { state } });
      const page = record(body((await f.call("collection.read", inventory)).payload).get(1));
      expect(page.get(6)).toEqual([]);
      expect(page.get(10)).toEqual(tuple(state));
      versions.add(String(page.get(2)));
    }
    expect(versions.size).toBe(3);
  } finally { f.close(); }
});

it("reads a transcript and its compact header without projecting unrelated dashboard rows", async () => {
  const f = await fixture(async () => empty);
  try {
    let titles = 0;
    const other = { ...local, id: "other", get title() { titles++; return "Unrelated"; } };
    for (const version of [1, 2]) {
      f.replace({ threads: [other, { ...local, updatedAt: version }] });
      const header = await f.call("collection.read", tuple(Id.THREAD_LIST, tuple("exact", "compact", target)));
      const history = await f.call("thread.history", tuple(target, 10));
      expect([header.frameType, history.frameType]).toEqual([2, 2]);
    }
    expect(titles).toBe(0);
    await f.call("collection.read", inventory);
    await f.call("collection.read", inventory);
    expect(titles).toBe(1);
  } finally { f.close(); }
});

it("replaces unpaired surrogates in dashboard text without losing the inventory", async () => {
  const f = await fixture(async () => empty);
  try {
    const broken = "a\ud800📱\udc00";
    f.replace({ threads: [local, { ...local, id: "other", summary: broken,
      checkoutProject: { key: "key", label: broken }, prs: [{ ...local.prs![0]!, title: broken }] }] });
    const page = await f.call("collection.read", inventory);
    expect(page.frameType).toBe(2);
    const rows = record(body(page.payload).get(1)).get(6);
    if (!Array.isArray(rows)) throw new Error("Missing inventory");
    const row = record(rows[1]);
    const reviews = row.get(21);
    if (!Array.isArray(reviews)) throw new Error("Missing reviews");
    expect([row.get(20), row.get(23), record(reviews[0]).get(5)]).toEqual(Array(3).fill("a\uFFFD📱\uFFFD"));
  } finally { f.close(); }
});

it("pages through a large provider window before advancing to its next turn", async () => {
  const f = await fixture(async request => {
    const large = request.before && request.limit !== 1;
    const messages = Array.from({ length: large ? 2 : 1 }, (_, i) => ({
      id: request.before ? "older-" + i : "latest", role: "user" as const, text: large ? "x".repeat(135000) : "ok",
    }));
    return { replay: { ...empty.replay, messages,
      pagination: { supportsPagination: true, hasPreviousPage: true, previousCursor: request.before ? "end" : "previous" } } };
  });
  try {
    const page = await f.call("thread.history", tuple(target, 10));
    const anchor = record(body(page.payload).get(1)).get(2);
    expect(anchor).toBe("latest");
    let next = anchor;
    for (let part = 0; part < 18; part++) {
      const reply = await f.call("thread.history", tuple(target, 10, next));
      expect(reply.frameType).toBe(2);
      expect(reply.payload.length).toBeLessThan(65536);
      next = record(body(reply.payload).get(1)).get(2);
    }
    expect(next).toBe("older-0");
    expect(code(await f.call("thread.history", tuple(target, 1, anchor)))).toBe(E.ERR_CURSOR_EXPIRED);
  } finally { f.close(); }
});

it("ranks every local row by activity before paging without importing a federated copy", async () => {
  const f = await fixture(async () => empty);
  try {
    const threads = Array.from({ length: 55 }, (_, i) => ({
      ...local, id: "t" + i, updatedAt: i + 1, inbox: { ...local.inbox, inInbox: i < 5 },
      linkedDirectories: [],
    }));
    f.replace({ threads: [{ ...foreign, updatedAt: 90 }, ...threads] });
    const page = record(body((await f.call("collection.read", inventory)).payload).get(1));
    const rows = page.get(6);
    if (!Array.isArray(rows)) throw new Error("Missing inventory");
    expect(rows.map(row => record(row).get(1))).toEqual(threads.slice(5).reverse().map(t => t.id));
    expect(page.has(7)).toBe(true);
  } finally {
    f.close();
  }
});
