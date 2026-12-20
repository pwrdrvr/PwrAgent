import { Pwf3CollectionId as Id, WireErrorCode as E } from "./pwf3";
import {
  clientInit, collectionResponse, compactRow, CORE_NATIVE, describe, detail, dispatchHashInput,
  getPwf3Operation, history, historyWindow, PeerRole, reset, resourceRef, sessionRole,
  type Dispatch, type ResourceRef,
} from "./pwf3-registry";
import { encodeCanonical, type CanonicalCodec, type Schema } from "./pwf3-schema";

export function hex(bytes: Uint8Array) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function request(method: string, variant?: string | number) {
  return variant === undefined ? getPwf3Operation(method)!.requestSchema
    : getPwf3Operation(method, variant)!.requestSchema;
}

const thread = { threadId: "t", backend: "codex" };
const zero = new Uint8Array(32);
const token = new Uint8Array(16);
const init = {
  version: 3, ephemeral: zero, nonce: zero, offeredFeatures: CORE_NATIVE,
  offeredProfiles: new Map([[1, 1], [2, 2], [10, 1], [11, 1]]), requestedScopes: 64n,
};
const snapshot = { epoch: 7n, seq: 9n };
const delta = {
  kind: 4, collectionRev: zero, snapshot: { epoch: 7n, seq: 1n }, rangeRev: zero, baselineToken: token,
  ops: [[1, 0]], totalHint: 0xffffffff,
};
const metadata = { length: 0n, name: "notes.txt", mediaType: "text/plain", purpose: "threadFile" } as const;
const owner = "o";
// Lane 3 change streams, independent of the original RFC fixture set.
// Keep the integer-key layouts explicit for other implementations.
export const changeVectors = [
  { topic: "operator", scope: { owner }, event: { owner, kind: "questions", thread },
    wire: [[1, owner], [2, "questions"], [3, new Map([[1, "t"], [2, "codex"]])]] },
  { topic: "notifications", scope: { owner }, event: { owner, kind: "updated" },
    wire: [[1, owner], [2, "updated"]] },
  { topic: "factory", scope: { owner, projectKey: "p" }, event: { owner, projectKey: "p", kind: "prStates" },
    wire: [[1, owner], [2, "p"], [3, "prStates"]] },
  { topic: "checkout", scope: { owner, resourceId: "r" }, event: { owner, resourceId: "r", kind: "status" },
    wire: [[1, owner], [2, "r"], [3, "status"]] },
] as const;
// Additional Lane 2 layouts, separate from the immutable RFC examples.
export const workspacePageVectors = [
  { kind: "model-inventory", key: 8, fields: {
    modelGroups: [{ backend: "codex", model: "m", modelMigrationRevision: "r", threadCount: 2, fastThreadCount: 1 }],
  } },
  { kind: "directory-index", key: 9, fields: { rangeUnchanged: { start: 10, count: 20 }, nextCursor: "next" } },
  { kind: "directory-index", key: 5, fields: {
    metadata: { counts: { total: 4, active: 0, unread: 1, review: 0,
      threadStates: { waiting: 3, "active-local": 0 },
      threadGitStates: { uncommitted: 2, unpushed: 1, unknown: 1 } },
      coverage: { state: "complete" } },
  } },
] as const;

export const mediaSelectorVectors = [
  { selector: { turnId: "u", itemId: "image" }, wire: [[1, "u"], [2, "image"]] },
  { selector: { url: "u", kind: "image" }, wire: [[3, "u"], [4, "image"]] },
] as const;
export const filePushVector = {
  tag: "file.push", owner, requestId: "push", target: { owner }, createdAtMs: 1n, payloadHash: zero,
  typedInput: { ref: { ...metadata, owner, transferId: "f", purpose: "filePush", lifetime: 900n, digest: zero } },
} as const satisfies Dispatch;
const callerScope = "phone:device-k";
const git = getPwf3Operation("events.subscribe", "git")!;
const summary = {
  dirId: "d", path: "/d", gitFlags: 0, ahead: 0, behind: 0, branchCount: 1, commitCount: 2, gitRev: token,
};

export interface Vector {
  name: string;
  schema: Schema;
  expected: unknown;
}

// Synthetic, non-secret values. The caller supplies the same SHA-256 and
// deterministic codec used by its transport. No Node imports in shared.
export function vectors(codec: CanonicalCodec, sha256: (data: Uint8Array) => Uint8Array): Vector[] {
  const file = { ...metadata, digest: Uint8Array.from(sha256(new Uint8Array())) };
  const ref: ResourceRef = { ...file, transferId: "f", owner, lifetime: 900n };
  const out: Vector[] = [];
  function add(name: string, schema: Schema, expected: unknown) {
    out.push({ name, schema, expected });
  }
  add("ClientInit", clientInit, init);
  add("SESSION_ROLE.client", sessionRole, { role: PeerRole.client, receiveScopes: 0n });
  for (const backend of ["codex", "claude"]) {
    const anchor = { ...thread, backend };
    add("collection.read." + backend, request("collection.read", Id.THREAD_LIST), {
      collectionId: 1, scope: { kind: "exact", projection: "compact", selector: anchor }, anchor,
    });
  }
  add("collection.Delta", collectionResponse(compactRow), delta);
  add("collection.Delta.zero", collectionResponse(compactRow), { ...delta, totalHint: 0 });
  add("collection.RangeUnchanged", collectionResponse(compactRow), {
    kind: 2, collectionRev: zero, snapshot, rangeRev: zero, nextCursor: Uint8Array.of(9),
  });
  add("thread.describe", describe, { thread, viewOnly: true });
  add("thread.detail", detail, {
    thread, header: { threadId: "t", workspaceCount: 0, inline: [], manifest: new Map() }, snapshot,
  });
  add("thread.history", history, { thread, limit: 10, beforeTurnId: "z" });
  const item = { itemId: "i", role: "assistant", content: "a", origin: "codex", offset: 0 };
  add("thread.history.interiorGap", historyWindow, {
    turns: [{ turnId: "turn", items: [item, { ...item, offset: 10 }], gapAfterOffset: 1 }],
    gapCursor: new Uint8Array([3]), snapshot,
  });
  add("thread.history.gapRequest", history, { thread, limit: 1, gapCursor: new Uint8Array([3]) });
  const common = { owner, requestId: "r", createdAtMs: 1n, payloadHash: zero, callerScope };
  const examples: Dispatch[] = [
    { ...common, tag: "turn.start", target: thread, typedInput: { input: "Go", resources: [ref], queuePolicy: "queue" } },
    { ...common, tag: "turn.steer", target: thread, typedInput: { input: "Stop", expectedTurnId: "turn", fallback: "none" } },
    { ...common, tag: "git.squashMerge", target: { repository: "p/r", pr: 7 },
      typedInput: { expectedHead: "h", expectedBase: "b", strategy: "squash" } },
    { ...common, tag: "pty.open", target: { owner }, typedInput: { columns: 80, rows: 24 } },
  ];
  for (const example of examples) {
    const { tag, target } = example;
    const payloadHash = Uint8Array.from(sha256(codec.encodeCbor(dispatchHashInput(example))));
    add("command.dispatch." + tag, request("command.dispatch", tag), { ...example, payloadHash });
    if (tag === "turn.start") {
      add("command.receipt", request("command.receipt", tag), { tag, owner, requestId: "r", target, callerScope });
      add("command.receipt.uncertain", getPwf3Operation("command.receipt", tag)!.responseSchema, {
        requestId: "r", owner, payloadHash, state: "uncertain", acceptedAtMs: 2n, updatedAtMs: 3n,
        expiresAtMs: 604800002n, queueEntryId: "q", tag, target, snapshot,
      });
    }
  }
  add("resource.prepare", request("resource.prepare"), {
    direction: "upload", ...file, requestedLifetime: 900n, target: { kind: "thread", thread },
  });
  const project = { kind: "project", projectKey: "p" };
  add("resource.prepare.project", request("resource.prepare"), {
    direction: "download", purpose: "filePull", target: project, selector: { path: "notes.txt" },
  });
  add("search.content.project", request("search.content"), { scope: project, query: "q", limit: 1 });
  add("search.content.thread", request("search.content"), {
    scope: { kind: "thread", thread: { threadId: "project", backend: "p" } }, query: "q", limit: 1,
  });
  add("resource.commit", request("resource.commit"), { ref });
  add("ResourceRef", resourceRef, ref);
  const subscription = { subId: 1, topic: "git", scope: { dirId: "d" } };
  add("events.subscribe", git.requestSchema, { ...subscription, resume: snapshot });
  add("events.subscribe.resume", git.requestSchema, { ...subscription, resume: { epoch: 7n, seq: 10n } });
  add("events.subscribe.ack", git.responseSchema, { subId: 1, current: { epoch: 7n, seq: 10n } });
  add("events.subscribe.snapshot", getPwf3Operation("domain.read", "git.status")!.responseSchema, { typedState: summary, snapshot });
  add("events.subscribe.update", git.streamItemSchema!, { subId: 1, epoch: 7n, baseSeq: 9n, newSeq: 10n, events: [summary] });
  add("events.subscribe.gap", git.streamItemSchema!, { subId: 1, epoch: 7n, baseSeq: 11n, newSeq: 12n, events: [summary] });
  add("events.subscribe.reset", reset, { subId: 1, current: { epoch: 8n, seq: 10n }, reasonCode: E.ERR_CURSOR_EXPIRED });
  return out;
}

export function goldenJson(codec: CanonicalCodec, sha256: (data: Uint8Array) => Uint8Array) {
  const positive = vectors(codec, sha256).map(({ name, schema, expected }) => ({
    name, hex: hex(encodeCanonical(codec, schema, expected)), expected,
  }));
  const find = (name: string) => positive.find(v => v.name === name)!.hex;
  const negative = [
    { name: "missingNative", schema: "ClientInit",
      hex: find("ClientInit").replace("04190100", "0418a8"), error: E.ERR_UNSUPPORTED_VERSION },
    { name: "unknownKey", schema: "SESSION_ROLE.client", hex: "a3010102000300", error: E.ERR_INVALID_REQUEST },
    { name: "duplicateKey", schema: "SESSION_ROLE.client", hex: "a3010101010200", error: E.ERR_PROTOCOL_VIOLATION },
    { name: "unsupportedScope", schema: "collection.read.codex",
      hex: find("collection.read.codex").replace("656578616374", "65626f677573"), error: E.ERR_INVALID_REQUEST },
    { name: "scalarCursor", schema: "events.subscribe.ack", hex: "a20101020a", error: E.ERR_INVALID_REQUEST },
    { name: "overflow", schema: "collection.Delta",
      hex: find("collection.Delta").slice(0, -10) + "1b0000000100000000", error: E.ERR_INVALID_REQUEST },
    { name: "clientReceive", schema: "SESSION_ROLE.client", hex: "a201010201", error: E.ERR_SCOPE_DENIED },
    ...[["forbiddenDirection", PeerRole.gateway, 1], ["missingGrant", PeerRole.client, 0]].map(
      ([name, role, grants]) => ({
        name, method: "thread.describe", role, grants, profiles: [[2, 1]], features: 256,
        hex: find("thread.describe"), error: E.ERR_SCOPE_DENIED,
      }),
    ),
  ];
  // Tagged JSON avoids rounding u64 and distinguishes text, bytes and integer maps in Swift.
  return JSON.stringify({ positive, negative }, (_, value) => {
    if (typeof value === "bigint") return { uint64: value.toString() };
    if (value instanceof Uint8Array) return { bytes: hex(value) };
    if (value instanceof Map) return { map: [...value] };
    return value;
  }, 2) + "\n";
}
