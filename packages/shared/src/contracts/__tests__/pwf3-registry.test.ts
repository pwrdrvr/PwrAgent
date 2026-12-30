/// <reference types="node" />

import { NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS, NAVIGATION_SIDEBAR_ENRICHMENT_MAX_ROWS } from "../../navigation-query-events";
import { THREAD_LIST_NOTICE_LIMITS } from "../pwf3-registry";
import { SETTLE_DIRECTORY_UNPINNED_MAX_THREADS } from "../thread-settle";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { TextDecoder } from "node:util";
import fc from "fast-check";
import { expect, it } from "vitest";
import { PWF3_CONNECT_DESKTOP_VERSION, PWF3_CONNECT_PHONE_VERSION, PWF3_CORE_FEATURE_MASK, Pwf3CoreFeature, WireErrorCode as E, type DetCbor } from "../pwf3";
import {
  array, bytes, decodeCanonical, decodeValue, encodeCanonical, encodeValue, integer, optional,
  recursive, SchemaError, serializeSchema, struct, text, u32, u64, type CanonicalCodec,
  type Infer,
} from "../pwf3-schema";
import {
  authorizePwf3Operation, checkNegotiation, collections, commands, compactRow, CORE_NATIVE,
  getPwf3Operation, history, latestHistoryWindow, PeerRole, ProfileId, pwf3Operations, queries, replayDecision,
  selectTranscript, sessionRole, validatePwf3Request, validatePwf3Response, validatePwf3StreamItem, wireError,
} from "../pwf3-registry";
import { goldenJson, hex, vectors } from "../pwf3-vectors";
import { sample } from "./pwf3-minimal-request";
import fixture from "../pwf3-golden-vectors.json";

// Independent fixture oracle. Keep shared a leaf even in tests. This decoder
// intentionally accepts overlong heads and duplicate keys so that the schema
// adapter must catch lossy normalization before returning a validated value.
function encodeCbor(value: DetCbor): Uint8Array {
  const out: number[] = [];
  function head(base: number, n: bigint) {
    if (n < 24n) return void out.push(base + Number(n));
    const index = [255n, 65535n, 0xffffffffn, 0xffffffffffffffffn].findIndex(max => n <= max);
    out.push(base + 24 + index);
    for (let i = (1 << index) - 1; i >= 0; i--) out.push(Number(n >> BigInt(i * 8) & 255n));
  }
  function write(v: DetCbor) {
    if (v === null || typeof v === "boolean") out.push(v === null ? 246 : v ? 245 : 244);
    else if (typeof v === "number" || typeof v === "bigint") {
      if (v < 0) head(32, -1n - BigInt(v));
      else head(0, BigInt(v));
    } else if (typeof v === "string" || v instanceof Uint8Array) {
      const data = typeof v === "string" ? Buffer.from(v) : v;
      head(typeof v === "string" ? 96 : 64, BigInt(data.length));
      for (const b of data) out.push(b);
    } else if ("size" in v) {
      head(160, BigInt(v.size));
      for (const [k, item] of [...v].sort(([a], [b]) => a - b)) {
        write(k);
        write(item);
      }
    } else {
      head(128, BigInt(v.length));
      v.forEach(write);
    }
  }
  write(value);
  return Uint8Array.from(out);
}

const codec: CanonicalCodec = {
  encodeCbor,
  decodeCbor(data) {
    let i = 0;
    function next() {
      if (i >= data.length) throw RangeError();
      return data[i++];
    }
    function read(): DetCbor {
      const first = next();
      if (first === 244 || first === 245) return first === 245;
      const low = first & 31;
      if (low > 27) throw RangeError();
      let n = BigInt(low);
      if (low >= 24) {
        n = 0n;
        for (let j = 0; j < 1 << (low - 24); j++) n = n * 256n + BigInt(next());
      }
      const major = first >> 5;
      if (major < 2) {
        const signed = major === 0 ? n : -1n - n;
        return Number.isSafeInteger(Number(signed)) ? Number(signed) : signed;
      }
      if (n > data.length - i) throw RangeError();
      if (major === 2 || major === 3) {
        const raw = data.slice(i, i += Number(n));
        return major === 2 ? raw : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
      }
      if (major === 4) return Array.from({ length: Number(n) }, read);
      if (major !== 5) throw RangeError();
      const map = new Map<number, DetCbor>();
      for (let j = 0; j < n; j++) map.set(Number(read()), read());
      return map;
    }
    return { ok: true, value: read() };
  },
};

const sha256 = (data: Uint8Array) => Uint8Array.from(createHash("sha256").update(data).digest());
const examples = vectors(codec, sha256);
const fromHex = (s: string) => Uint8Array.from(Buffer.from(s, "hex"));
const support = {
  coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map(Object.values(ProfileId).map(k =>
    [k, k === ProfileId.NAVIGATION ? 4 : k === ProfileId.CONNECT ? PWF3_CONNECT_PHONE_VERSION
      : k === ProfileId.WORKSPACE_GIT ? 4 : k === ProfileId.THREADS_CORE ? 11 : k === ProfileId.REALTIME_TCP || k === ProfileId.MESSAGING ? 3 : 2])),
};
const client = PeerRole.client;

it("pins application JSON and RFC bytes with the shared test codec", () => {
  expect(JSON.parse(goldenJson(codec, sha256))).toEqual(fixture);
  expect(examples.map(v => v.name)).toEqual(fixture.positive.map(v => v.name));
  for (const { name, schema, expected } of examples) {
    const encoded = fixture.positive.find(v => v.name === name)!.hex;
    expect(decodeCanonical(codec, schema, fromHex(encoded)), name).toEqual(expected);
    expect(hex(encodeCanonical(codec, schema, expected))).toBe(encoded);
  }
  const bytesFor = (name: string) => fixture.positive.find(v => v.name === name)!.hex;
  expect(bytesFor("SESSION_ROLE.client")).toBe("a201010200");
  expect(bytesFor("collection.Delta")).toBe("a70104025820" + "00".repeat(32)
    + "03a201070201045820" + "00".repeat(32) + "0550" + "00".repeat(16) + "0681820100081affffffff");
  expect(bytesFor("collection.read.codex")).toContain("05a20161740265636f646578");
  expect(bytesFor("collection.read.claude")).toContain("05a20161740266636c61756465");
  expect(bytesFor("command.receipt.uncertain")).toContain("0da201070209");
  expect(bytesFor("events.subscribe")).toContain("04a201070209");
  expect(bytesFor("events.subscribe.ack")).toBe("a2010102a20107020a");
  expect(bytesFor("events.subscribe.reset")).toBe("a3010102a20108020a03190401");
  for (const v of fixture.negative) {
    if ("method" in v && v.method) {
      const decoded = codec.decodeCbor(fromHex(v.hex));
      if (!decoded.ok) throw Error(v.name);
      const negotiated = {
        coreFeatureBits: BigInt(v.features!),
        profiles: new Map(v.profiles!.map(([profile, version]) => [profile, version])),
      };
      expect(authorizePwf3Operation(v.role === 3 ? PeerRole.gateway : client, negotiated,
        BigInt(v.grants!), v.method, decoded.value)).toBe(v.error);
    } else {
      const schema = examples.find(example => example.name === v.schema)!.schema;
      expect(() => decodeCanonical(codec, schema, fromHex(v.hex)), v.name).toThrow(SchemaError);
    }
  }
});

function wire(name: string): Map<number, DetCbor> {
  const example = examples.find(v => v.name === name)!;
  const result = encodeValue(example.schema, example.expected);
  if (!(result instanceof Map)) throw Error(name);
  return result;
}

it.each([15, 17])("gates the inspection marker independently of THREADS_CORE %i", version => {
  // Frozen wire requests, independent of the current encoder and schema.
  const profiles = new Map([[ProfileId.THREADS_CORE, version]]);
  const old = { profiles, coreFeatureBits: 0x7ffn };
  const current = { profiles, coreFeatureBits: 0xfffn };
  const check = (session: typeof old, hex: string, scopes = 3n) => {
    const decoded = codec.decodeCbor(fromHex(hex));
    if (!decoded.ok) throw Error("Invalid fixture");
    return authorizePwf3Operation(client, session, scopes, "thread.describe", decoded.value);
  };
  for (const request of ["a201a20161740265636f64657802f5", "a301a20161740265636f64657802f503a0"]) {
    expect(check(old, request, 1n)).toBeUndefined();
    expect(check(current, request, 1n)).toBeUndefined();
  }
  const marker = "a301a20161740265636f64657802f503a106f5";
  expect(check(old, "a301a20161740265636f64657802f503a107f5")).toBe(E.ERR_INVALID_REQUEST);
  expect(check(old, marker)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(check(current, marker)).toBeUndefined();
  expect(check(current, marker, 1n)).toBe(E.ERR_SCOPE_DENIED);
});

it.each([0xffffffffn, 0x100000000n])("rechecks receipt capacity after file.push route changes at %s bytes", length => {
  const ref = { purpose: "filePush", length, transferId: "transfer", owner: "owner", lifetime: 60000n,
    digest: Buffer.alloc(32), name: "file.bin", mediaType: "application/octet-stream" };
  const legacy = { ...support, coreFeatureBits: support.coreFeatureBits & ~Pwf3CoreFeature.CORE_BULK_WINDOW };
  for (const [method, request] of [
    ["resource.open", { ref, direction: "upload", streamId: 1, verifiedOffset: 1n, prefixDigest: Buffer.alloc(32) }],
    ["resource.status", { ref }],
    ["resource.commit", { ref }],
    ["command.dispatch", { tag: "file.push", owner: ref.owner, target: { owner: ref.owner }, typedInput: { ref },
      requestId: "request", createdAtMs: 1n, payloadHash: Buffer.alloc(32) }],
    ["resource.abort", { ref, release: true }],
  ] as const) {
    const params = encodeValue(getPwf3Operation(method)!.requestSchema, request);
    const expected = length > 0xffffffffn && method !== "resource.abort" ? E.ERR_PROFILE_UNSUPPORTED : undefined;
    expect.soft(authorizePwf3Operation(client, legacy, 512n, method, params), method).toBe(expected);
    expect(authorizePwf3Operation(client, support, 512n, method, params), method).toBeUndefined();
  }
});

it("round-trips large file.push results while handoff.import retains its u32 limit", () => {
  const schema = commands["file.push"].result;
  for (const sizeBytes of [0xffffffff, 2 ** 32, 2 ** 32 + 12345]) {
    const result = { path: "/Downloads/item.bin", sizeBytes, sha256: "0".repeat(64) };
    expect(decodeValue(schema, encodeValue(schema, result))).toEqual(result);
    const handoff = () => encodeValue(commands["handoff.import"].input, { handoffId: "transfer", file: result });
    if (sizeBytes <= 0xffffffff) expect(handoff).not.toThrow();
    else expect(handoff).toThrow();
  }
});

it("binds the dispatch to the same receipt, including the hash and the exact target", () => {
  const dispatch = wire("command.dispatch.turn.start");
  const receipt = wire("command.receipt.uncertain");
  const decoded = validatePwf3Request("command.dispatch", dispatch);
  if (decoded.tag !== "turn.start") throw Error(decoded.tag);
  expect(decoded.typedInput.queuePolicy).toBe("queue");
  const read = () => validatePwf3Response("command.dispatch", dispatch, receipt);
  expect(read().state).toBe("uncertain");
  expect(authorizePwf3Operation(client, support, 7n, "command.dispatch", dispatch)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(client, support, 519n, "command.dispatch", dispatch)).toBeUndefined();
  for (const [key, value] of [[1, "other"], [3, new Uint8Array(32)], [10, "failed"]] as const) {
    expect(() => validatePwf3Response("command.dispatch", dispatch, new Map(receipt).set(key, value))).toThrow(SchemaError);
  }
  receipt.set(12, new Map([[1, "t"], [2, "claude"]]));
  expect(read).toThrow(SchemaError);
});

it("round trips exact u64 values, UTF-8, arrays and optional bytes independent of insertion order", () => {
  const record = struct({ seq: u64, names: array(text(80), 8), token: optional(bytes(16)) });
  fc.assert(fc.property(
    fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }),
    fc.array(fc.string({ maxLength: 10 }), { maxLength: 8, size: "max" }),
    fc.option(fc.uint8Array({ maxLength: 16 }), { nil: undefined }),
    (seq, names, token) => {
      const value = token ? { token, names, seq } : { names, seq };
      const encoded = encodeCanonical(codec, record, value);
      const decoded = decodeCanonical(codec, record, encoded);
      expect(decoded).toEqual(value);
      expect(encodeCanonical(codec, record, decoded)).toEqual(encoded);
      expect(() => decodeCanonical(codec, record, encoded.subarray(0, encoded.length - 1))).toThrow(SchemaError);
    },
  ));
});

it("rejects duplicate, reversed, trailing and non-minimal fields even through a permissive decoder", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 4 }), role => {
    for (const input of [
      [163, 1, role, 1, role, 2, 0], [162, 2, 0, 1, role], [162, 1, role, 2, 0, 0],
      [162, 1, 24, role, 2, 0], [162, 1, role, 2, 0xff],
    ]) expect(() => decodeCanonical(codec, sessionRole, Uint8Array.from(input))).toThrow(SchemaError);
  }), { numRuns: 8 });
});

it("enforces numeric, text, size, recursion and projection boundaries", () => {
  for (const n of [-1, 2 ** 32, NaN, Infinity, 1.1]) expect(() => decodeValue(u32, n)).toThrow(SchemaError);
  expect(decodeValue(text(4), "🍏")).toBe("🍏");
  expect(() => decodeValue(text(3), "🍏")).toThrow(SchemaError);
  expect(() => decodeValue(text(3), "\ud800")).toThrow(SchemaError);
  expect(() => decodeValue(bytes(2), new Uint8Array(3))).toThrow(SchemaError);
  expect(() => decodeValue(array(u32, 1), [1, 2])).toThrow(SchemaError);
  expect(() => struct({ a: u32, b: u32 }, { a: 1, b: 1 })).toThrow();
  expect(() => decodeValue(struct({ a: u32 }), new Map([[1, 1], [2, 1]]))).toThrow(SchemaError);
  expect(decodeValue(struct({ a: u32 }, undefined, true), new Map([[1, 1], [2, 1]]))).toEqual({ a: 1 });
  type Node = { id: number; children: Node[] };
  const tree = recursive<Node>("tree", self => struct({ id: integer(1, 9), children: array(self, 3) }));
  const root = { id: 1, children: [{ id: 2, children: [] }] };
  expect(decodeValue(tree, encodeValue(tree, root))).toEqual(root);
  expect(serializeSchema(tree)).toContain('"ref"');
  const valid: Infer<typeof compactRow> = { threadId: "a", backend: "codex", title: "", providerKind: 1 };
  // @ts-expect-error The compact projection never includes counts.
  expect(() => encodeValue(compactRow, { ...valid, unreadCount: 0 })).toThrow(SchemaError);
  expect(() => encodeValue(history, {
    thread: { threadId: "t", backend: "x" }, limit: 1, gapCursor: new Uint8Array(), beforeTurnId: "b",
  })).toThrow(SchemaError);
});

// RFC §8.9 at 57b75d928. Test data only. Never expose a legacy dispatch path.
type Disposition = ["domain.read", keyof typeof queries]
  | ["command.dispatch" | "command.receipt", keyof typeof commands]
  | ["collection.read", keyof typeof collections]
  | ["thread.describe" | "thread.history" | "resource.prepare" | "search.content" | "retired"];
const inventory: Record<string, Disposition> = {
  getNavigationQueryPage: ["collection.read", 1],
  getProjectPage: ["collection.read", 1],
  lookupArchivedThreads: ["collection.read", 1],
  searchNavigationThreads: ["collection.read", 1],
  searchFederatedThreads: ["collection.read", 1],
  resolveThread: ["collection.read", 1],
  searchThreadContent: ["search.content"],
  cancelThreadContentSearch: ["search.content"],
  getNavigationDescendantPage: ["retired"],
  getNavigationSnapshot: ["retired"],
  listThreads: ["retired"],
  listRemoteProjectRoots: ["domain.read", "directory.roots"],
  browseRemoteProjectFolders: ["domain.read", "directory.browse"],
  getNavigationLaunchpadConfig: ["domain.read", "directory.launchpad"],
  registerRemoteProjectFolder: ["command.dispatch", "directory.register"],
  removeNavigationDirectory: ["command.dispatch", "directory.remove"],
  archiveNavigationDirectory: ["command.dispatch", "directory.archive"],
  markNavigationDirectorySeen: ["command.dispatch", "directory.seen"],
  releaseNavigationAttentionView: ["command.dispatch", "attention.release"],
  cloneRemoteProjectRepository: ["command.dispatch", "git.clone"],
  cancelRemoteProjectClone: ["command.dispatch", "git.cancelClone"],
  getNavigationSelectedDetail: ["thread.describe"],
  getNavigationThreadLinkDetail: ["thread.describe"],
  readThread: ["thread.history"],
  readTurnAssistantReply: ["thread.history"],
  getNavigationQueueProjection: ["collection.read", 6],
  readQueuedTurn: ["collection.read", 6],
  resolveThreadAdmissionState: ["domain.read", "thread.admission"],
  listSkills: ["domain.read", "thread.skills"],
  listBackends: ["domain.read", "thread.backends"],
  listModelSettingsRecents: ["domain.read", "model.recents"],
  readUsageActivity: ["domain.read", "usage.activity"],
  readThreadFamilyPricing: ["domain.read", "usage.pricing"],
  analyzeUsageActivity: ["domain.read", "usage.analysis"],
  inspectTokenMiserOutput: ["domain.read", "output.inspect"],
  analyzeThreadToolHistory: ["domain.read", "tools.history"],
  readTranscriptAudio: ["resource.prepare"],
  readTranscriptImage: ["resource.prepare"],
  renderTranscriptPdfCover: ["resource.prepare"],
  readTranscriptPdf: ["resource.prepare"],
  markThreadSeen: ["command.dispatch", "thread.seen"],
  setThreadReaction: ["command.dispatch", "thread.reaction"],
  setThreadLock: ["command.dispatch", "thread.lock"],
  setThreadCheckoutHibernation: ["command.dispatch", "thread.hibernate"],
  setThreadPin: ["command.dispatch", "thread.pin"],
  setThreadSettledV1: ["command.dispatch", "thread.settle"],
  settleDirectoryUnpinnedV1: ["command.dispatch", "directory.settle"],
  setThreadSnoozeV1: ["command.dispatch", "thread.snooze"],
  undoThreadPlacementV1: ["command.dispatch", "thread.undoPlacement"],
  reorderThreadPins: ["command.dispatch", "thread.reorderPins"],
  setDirectoryPin: ["command.dispatch", "directory.pin"],
  reorderDirectoryPins: ["command.dispatch", "directory.reorderPins"],
  manageThreadMergeHolds: ["retired"],
  manageThreadDependencies: ["command.dispatch", "dependency.write"],
  mountRemoteChild: ["command.dispatch", "thread.mount"],
  setThreadParent: ["command.dispatch", "thread.parent"],
  mutateThreadParentV1: ["command.dispatch", "thread.parent"],
  updateSubthreadOrder: ["command.dispatch", "thread.order"],
  setSubthreadsCollapsed: ["command.dispatch", "thread.collapse"],
  readForge: ["domain.read", "git.forge"],
  readThreadPullRequestMergeV1: ["domain.read", "git.preflight"],
  listProjectHeldWakeups: ["domain.read", "git.heldWakes"],
  detachThreadPullRequest: ["command.dispatch", "git.detach"],
  setThreadPrAutoDispatch: ["command.dispatch", "git.autoDispatch"],
  cancelThreadPrAutoDispatch: ["command.dispatch", "git.cancelDispatch"],
  sendThreadPrAutoDispatchNow: ["command.dispatch", "git.dispatch"],
  manageThreadPrWatchesV1: ["command.dispatch", "git.watch"],
  setProjectForgeAutomation: ["command.dispatch", "git.automation"],
  resolveProjectHeldWakeups: ["command.dispatch", "git.resolveWake"],
  mergeThreadPullRequestV1: ["command.dispatch", "git.squashMerge"],
  archiveThread: ["command.dispatch", "thread.archive"],
  restoreThread: ["command.dispatch", "thread.restore"],
  undoArchiveThreadV1: ["command.dispatch", "thread.undoArchive"],
  startThread: ["command.dispatch", "thread.create"],
  forkThread: ["command.dispatch", "thread.fork"],
  renameThread: ["command.dispatch", "thread.rename"],
  startTurn: ["command.dispatch", "turn.start"],
  submitTurnRequest: ["command.dispatch", "turn.start"],
  submitSteerRequest: ["command.dispatch", "turn.steer"],
  steerTurn: ["command.dispatch", "turn.steer"],
  getTurnRequest: ["command.receipt", "turn.start"],
  getSteerRequest: ["command.receipt", "turn.steer"],
  replaceQueuedMessage: ["command.dispatch", "queue.edit"],
  cancelQueuedTurn: ["command.dispatch", "queue.cancel"],
  releaseQueuedTurn: ["command.dispatch", "queue.release"],
  moveQueuedTurn: ["command.dispatch", "queue.reorder"],
  setQueuedTurnPaused: ["command.dispatch", "queue.pause"],
  resolveActiveTurn: ["domain.read", "turn.active"],
  controlThreadTurnRecovery: ["command.dispatch", "turn.recover"],
  startReview: ["command.dispatch", "review.start"],
  startPullRequestReview: ["command.dispatch", "review.pr"],
  startExtendedReview: ["command.dispatch", "review.extended"],
  controlActiveTurn: ["command.dispatch", "turn.control"],
  interruptTurn: ["command.dispatch", "turn.interrupt"],
  stopSubAgent: ["command.dispatch", "agent.stop"],
  dismissFailedSubAgents: ["command.dispatch", "agent.dismissFailed"],
  startMessagingClaudeReview: ["command.dispatch", "review.messaging"],
  listScheduledThreadActions: ["collection.read", 10],
  createScheduledThreadAction: ["command.dispatch", "schedule.upsert"],
  createMessagingReviewTodo: ["command.dispatch", "schedule.upsert"],
  createScheduledPullRequestReview: ["command.dispatch", "schedule.upsert"],
  updateScheduledThreadAction: ["command.dispatch", "schedule.upsert"],
  updateScheduledPullRequestReview: ["command.dispatch", "schedule.upsert"],
  createScheduledExtendedReview: ["command.dispatch", "schedule.upsert"],
  updateScheduledExtendedReview: ["command.dispatch", "schedule.upsert"],
  cancelScheduledThreadAction: ["command.dispatch", "schedule.cancel"],
  sendScheduledThreadActionNow: ["command.dispatch", "schedule.run"],
  compactThread: ["command.dispatch", "thread.compact"],
  rewindThread: ["command.dispatch", "thread.rewind"],
  undoThreadRewind: ["command.dispatch", "thread.undoRewind"],
  previewThreadRewind: ["domain.read", "rewind.preview"],
  listMcpConnections: ["domain.read", "mcp.connections"],
  readThreadMcpConnections: ["domain.read", "mcp.threadConnections"],
  describeThreadMcpConnections: ["domain.read", "mcp.describe"],
  readMcpApp: ["domain.read", "mcp.app"],
  listThreadMcpServers: ["domain.read", "mcp.servers"],
  readAgentMemory: ["domain.read", "agent.memory"],
  setThreadMcpConnections: ["command.dispatch", "mcp.configure"],
  setThreadExecutionMode: ["command.dispatch", "execution.set"],
  queueThreadExecutionMode: ["command.dispatch", "execution.queue"],
  cancelThreadExecutionModeQueue: ["command.dispatch", "execution.cancel"],
  setAcpSessionRuntimeOption: ["command.dispatch", "runtime.option"],
  setThreadAgent: ["command.dispatch", "thread.agent"],
  writeAgentMemory: ["command.dispatch", "agent.writeMemory"],
  setThreadTokenMiser: ["command.dispatch", "thread.tokenMiser"],
  setThreadJobMonitorCreation: ["command.dispatch", "thread.jobMonitor"],
  setThreadModelSettings: ["command.dispatch", "thread.model"],
  recordModelSettingsRecent: ["command.dispatch", "model.record"],
  callMcpAppTool: ["command.dispatch", "mcp.call"],
  submitServerRequest: ["command.dispatch", "approval.decide"],
  approveGuardianDeniedAction: ["command.dispatch", "approval.guardian"],
  continueThreadEnvironmentStartup: ["command.dispatch", "environment.continue"],
  acknowledgeThreadEnvironmentFailure: ["command.dispatch", "environment.acknowledge"],
  runCodexEnvironmentAction: ["command.dispatch", "environment.run"],
  stopCodexEnvironmentAction: ["command.dispatch", "environment.stop"],
  setCodexThreadEnvironment: ["command.dispatch", "environment.set"],
  ensureDirectoryLaunchpad: ["command.dispatch", "launchpad.ensure"],
  attachDirectoryToThread: ["command.dispatch", "directory.attach"],
  detachDirectoryFromThread: ["command.dispatch", "directory.detach"],
  materializeDirectoryLaunchpad: ["command.dispatch", "launchpad.materialize"],
  manageLaunchpadCreation: ["command.dispatch", "launchpad.manage"],
  listRecentFileReferences: ["domain.read", "files.recent"],
  recordRecentFileReferences: ["command.dispatch", "files.record"],
  checkThreadBranchDrift: ["domain.read", "git.drift"],
  readThreadCommitPushPlan: ["domain.read", "git.plan"],
  refreshThreadPullRequests: ["domain.read", "git.pullRequests"],
  refreshDirectoryGitStatuses: ["domain.read", "git.status"],
  refreshThreadGitWorkingState: ["domain.read", "git.workingState"],
  listWorktreeUnpublishedCommits: ["domain.read", "git.commits"],
  getWorktreeUnpublishedCommitDiff: ["domain.read", "git.diff"],
  readThreadWorktreeLock: ["domain.read", "git.lock"],
  updateThreadExpectedBranch: ["command.dispatch", "git.expectedBranch"],
  retainThreadBranchDrift: ["command.dispatch", "git.retainDrift"],
  switchThreadBranch: ["command.dispatch", "git.switch"],
  draftThreadCommitMessage: ["command.dispatch", "git.draft"],
  commitAndPushThread: ["command.dispatch", "git.commitPush"],
  handoffThreadWorkspace: ["command.dispatch", "git.handoff"],
  handoffThreadWorkspaceToNewWorktree: ["command.dispatch", "git.newWorktree"],
  recreateThreadWorktree: ["command.dispatch", "git.recreate"],
  moveThreadToMainCheckout: ["command.dispatch", "git.moveMain"],
  removeLockedThreadWorktrees: ["command.dispatch", "git.remove"],
  listBackgroundTerminals: ["domain.read", "pty.list"],
  terminateBackgroundTerminal: ["command.dispatch", "pty.close"],
  supportsMessagingPdfTools: ["domain.read", "messaging.pdf"],
  readMessagingPlatformStatuses: ["domain.read", "messaging.platforms"],
  revokeThreadMessagingBindingV1: ["command.dispatch", "messaging.unbind"],
  applicationWorkspaceExists: ["domain.read", "admin.workspace"],
  readApplications: ["domain.read", "admin.applications"],
  readPwrSnapConnectionStatus: ["domain.read", "admin.capture"],
  getLoadStatus: ["domain.read", "admin.load"],
  reloadCodexMcpConfig: ["command.dispatch", "admin.reloadMcp"],
  openApplication: ["command.dispatch", "admin.launch"],
  trustCodexProject: ["command.dispatch", "admin.trust"],
  setCelestialIcon: ["command.dispatch", "admin.icon"],
  setFederationShortName: ["command.dispatch", "admin.name"],
  starMapIntake: ["command.dispatch", "admin.intake"],
  readFactoryPeerLocalItems: ["domain.read", "factory.items"],
  readFactoryPeerPrStates: ["domain.read", "factory.prStates"],
  listFactoryPeerProjects: ["domain.read", "factory.projects"],
  readFactoryPeerPolicies: ["domain.read", "factory.policies"],
  advanceFactoryLocalStep: ["command.dispatch", "factory.step"],
  openFactoryLocalPullRequest: ["command.dispatch", "factory.pr"],
  controlFactoryThreadContinuation: ["command.dispatch", "factory.continuation"],
  setFactoryPeerAutopilotMode: ["command.dispatch", "factory.autopilot"],
  syncFactoryRefineryAssignment: ["command.dispatch", "factory.refinery"],
  readFactoryPeerStatus: ["domain.read", "factory.policies"],
  dispatchFactoryPeerThread: ["command.dispatch", "factory.step"],
  configureFactoryPeer: ["command.dispatch", "factory.autopilot"],
};

it("accounts for each backend name once, including four retired handlers", () => {
  const source = readFileSync(new URL("../../../../federation/src/federation-backend-methods.ts", import.meta.url), "utf8");
  const table = source.split("export const FEDERATION_BACKEND_METHODS = {")[1].split("} as const")[0];
  const names = Array.from(table.matchAll(/"backend\.([^"]+)"/g), m => m[1]);
  expect(new Set(names).size).toBe(names.length);
  expect(Object.keys(inventory).sort()).toEqual(names.sort());
  expect(Object.values(inventory).filter(([m]) => m === "retired")).toHaveLength(4);
  for (const [name, [method, tag]] of Object.entries(inventory)) {
    if (method !== "retired") {
      expect(tag === undefined ? getPwf3Operation(method) : getPwf3Operation(method, tag), name).toBeDefined();
    }
    expect(getPwf3Operation("backend." + name)).toBeUndefined();
  }
});

it("negotiates each MCP report extension without moving the earlier request floors", () => {
  const operation = getPwf3Operation("domain.read", "mcp.describe")!;
  const thread = { backend: "codex", threadId: "worker" };
  for (const version of [5, 13, 23]) {
    const wire = encodeValue(operation.requestSchema, {
      tag: "mcp.describe", selector: {
        thread, mcpDetails: true, ...(version >= 13 && { mcpAuthorizationFailures: true }),
        ...(version >= 23 && { mcpEventDiscovery: true }),
      },
    });
    expect(operation.resolve(wire)).toMatchObject({
      profileId: ProfileId.THREADS_CORE, profileVersion: version,
    });
  }
});

it("checks direct admission for every registered variant, missing profile, grant and client responder", () => {
  expect(new Set(Object.values(ProfileId)).size).toBe(13);
  const keys = new Set<string>();
  for (const op of pwf3Operations) {
    const key = op.method + "/" + op.variant;
    expect(keys.has(key), key).toBe(false);
    keys.add(key);
    const wire = sample(op.requestSchema.describe());
    if (!(wire instanceof Map)) throw Error(key);
    const resolved = op.resolve(wire);
    const responder = resolved.allowedResponderRoles[0];
    const grant = resolved.requiredGrantScopes;
    const gatewayRead = op.method === "connect.placement" || op.method === "connect.phoneGrant";
    const authorize = (profiles: ReadonlyMap<number, number>, mask: bigint, to: PeerRole) =>
      authorizePwf3Operation(op.method === "connect.admitStart" ? PeerRole.owner : gatewayRead ? PeerRole.gateway : client,
        { ...support, profiles, authenticatedConnectIngress: op.variant === "dashboard" || op.requiresConnectIngress },
        mask, op.method, wire, to);
    const desktopOnly = gatewayRead || op.method === "connect.admitStart" || op.method === "connect.checkStart";
    const offered = desktopOnly ? new Map(support.profiles).set(ProfileId.CONNECT, PWF3_CONNECT_DESKTOP_VERSION) : support.profiles;
    if (gatewayRead) {
      expect(authorizePwf3Operation(client, { ...support, profiles: offered, authenticatedConnectIngress: true },
        grant, op.method, wire, responder)).toBe(E.ERR_SCOPE_DENIED);
    }
    if (desktopOnly) {
      const below = new Map(offered).set(ProfileId.CONNECT, resolved.profileVersion - 1);
      expect(authorize(below, grant, responder), key).toBe(E.ERR_PROFILE_UNSUPPORTED);
      expect(authorizePwf3Operation(client, { ...support, authenticatedConnectIngress: true }, grant, op.method, wire, responder),
        key).toBe(resolved.allowedCallerRoles.includes(client) ? E.ERR_PROFILE_UNSUPPORTED : E.ERR_SCOPE_DENIED);
    }
    if (op.method === "connect.checkStart") {
      // Only a gateway's routed owner leg can carry this operation. The
      // transport revision witnesses check its positive and grant cases.
      expect(authorize(offered, grant, responder), key).toBe(E.ERR_PROFILE_UNSUPPORTED);
      expect(authorizePwf3Operation(client, { ...support, profiles: offered }, grant, op.method, wire, responder))
        .toBe(E.ERR_SCOPE_DENIED);
    } else {
      expect(authorize(offered, grant, responder), key).toBeUndefined();
      expect(authorize(offered, 0n, responder), key).toBe(E.ERR_SCOPE_DENIED);
    }
    expect(authorize(offered, grant, client), key).toBe(E.ERR_SCOPE_DENIED);
    const missing = new Map(support.profiles);
    missing.delete(resolved.profileId);
    expect(authorize(missing, grant, responder), key).toBe(E.ERR_PROFILE_UNSUPPORTED);
    if (op.method === "connect.voice") {
      const older = new Map(support.profiles).set(ProfileId.CONNECT, resolved.profileVersion - 1);
      expect(authorize(older, grant, responder), key).toBe(E.ERR_PROFILE_UNSUPPORTED);
      expect(authorizePwf3Operation(client, support, grant, op.method, wire, responder), key).toBe(E.ERR_SCOPE_DENIED);
    }
    for (const [id, version] of resolved.additionalProfiles) {
      const narrow = new Map(support.profiles);
      narrow.set(id, version - 1);
      expect(authorize(narrow, grant, responder), key).toBe(E.ERR_PROFILE_UNSUPPORTED);
    }
    const roundTrip = encodeValue(op.requestSchema, validatePwf3Request(op.method, wire));
    expect(hex(encodeCbor(roundTrip)), key).toBe(hex(encodeCbor(wire)));
    if (op.variant !== undefined) {
      const field = op.method === "events.subscribe" || op.method === "thread.subscribe" ? 2 : 1;
      expect(wire.get(field), key).toBe(op.variant);
      const unknown = new Map(wire).set(field, typeof op.variant === "string" ? "unregistered" : 65535);
      expect(authorizePwf3Operation(client, support, grant, op.method, unknown, responder), key).toBe(E.ERR_INVALID_REQUEST);
    }
    wire.set(999, 0);
    expect(authorize(offered, grant, responder), key).toBe(E.ERR_INVALID_REQUEST);
  }
  for (const code of Object.values(E)) {
    const retryable = [260, 516, 769, 770, 772, 1025, 1030, 1281, 1282, 1283].includes(code);
    const error = { code, retryable };
    expect(decodeValue(wireError, encodeValue(wireError, error))).toEqual(error);
  }
});

it("enforces RFC vector 11 and rechecks grants, features and profile versions", () => {
  const selected = { coreFeatureBits: 0x1a8n, profiles: new Map([[1, 1], [10, 1], [11, 1]]) };
  const old = { ...selected, coreFeatureBits: 0xa8n };
  expect(checkNegotiation(old, selected, 64n, 64n)).toBe(E.ERR_UNSUPPORTED_VERSION);
  expect(checkNegotiation(selected, old, 64n, 64n)).toBe(E.ERR_UNSUPPORTED_VERSION);
  expect(checkNegotiation(selected, selected, 64n, 128n)).toBe(E.ERR_PROTOCOL_VIOLATION);
  const params = new Map([[1, 0x40000001]]);
  expect(authorizePwf3Operation(client, selected, 64n, "relay.pty", params)).toBeUndefined();
  expect(authorizePwf3Operation(client, selected, 64n, "relay.tcp", params)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(client, { ...selected, profiles: new Map([[1, 1]]) },
    64n, "relay.pty", params)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  const prepare = examples.find(e => e.name === "resource.prepare")!;
  const upload = encodeValue(prepare.schema, prepare.expected);
  expect(authorizePwf3Operation(client, { ...selected, profiles: new Map([[2, 1]]) },
    512n, "resource.prepare", upload)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorizePwf3Operation(client, support, 512n, "resource.prepare", upload)).toBeUndefined();
});

it("gates Delta and refuses full fields in a compact page", () => {
  const request = wire("collection.read.codex");
  const delta = wire("collection.Delta.zero");
  expect(() => validatePwf3Response("collection.read", request, delta)).toThrow(SchemaError);
  expect(validatePwf3Response("collection.read", request, delta, CORE_NATIVE | 4n)).toMatchObject({ totalHint: 0 });
  delta.set(1, 3);
  delta.set(6, [new Map<number, DetCbor>([[1, "t"], [4, "a"], [6, 1], [10, 1], [17, "codex"]])]);
  expect(() => validatePwf3Response("collection.read", request, delta)).toThrow(SchemaError);
});

it("applies only contiguous replay after the snapshot, without advancing on duplicate or gap", () => {
  fc.assert(fc.property(fc.nat(100), fc.nat(100), fc.integer({ min: 1, max: 100 }), (seq, base, length) => {
    const batch = { epoch: 7n, baseSeq: BigInt(base), newSeq: BigInt(base + length) };
    const expected = base + length <= seq ? "duplicate" : base === seq ? "apply" : "reset";
    expect(replayDecision({ epoch: 7n, seq: BigInt(seq) }, batch)).toBe(expected);
    expect(replayDecision({ epoch: 8n, seq: BigInt(seq) }, batch)).toBe("reset");
    expect(replayDecision(undefined, batch)).toBe("snapshot");
  }));
});

it("rejects a malformed batch as a whole and never accepts a scalar cursor", () => {
  const request = wire("events.subscribe");
  const batch = wire("events.subscribe.update");
  const parse = () => validatePwf3StreamItem("events.subscribe", request, batch, CORE_NATIVE);
  expect(parse()).toMatchObject({ epoch: 7n });
  const events = batch.get(4);
  if (!Array.isArray(events)) throw Error();
  batch.set(3, 11);
  for (const invalid of [new Map([[1, "unknown"]]), new Map([[1, "d"], [2, "bad"]])]) {
    batch.set(4, [...events, invalid]);
    expect(parse).toThrow(SchemaError);
  }
  batch.set(4, events);
  batch.delete(6);
  expect(parse).toThrow(SchemaError);
  request.set(4, 9);
  expect(() => validatePwf3Request("events.subscribe", request)).toThrow(SchemaError);
});

it("keeps explicit interest scoped to owner and exact backend at the LRU cap", () => {
  const policy = {
    maxLiveTranscripts: 1 as const, watchedWorkspaces: new Set<string>(), attachedTerminals: new Set<string>(),
    liveTranscriptsLru: [],
  };
  const first = selectTranscript(policy, "a", { threadId: "t", backend: "codex" });
  const next = selectTranscript(first.policy, "a", { threadId: "t", backend: "claude" });
  expect(next.evicted).toEqual(first.policy.liveTranscriptsLru);
  const sub = examples.find(e => e.name === "events.subscribe")!;
  const req = encodeValue(sub.schema, sub.expected);
  const gate = () => authorizePwf3Operation(client, support, 17n, "events.subscribe", req, PeerRole.owner, policy);
  expect(gate()).toBe(E.ERR_SCOPE_DENIED);
  policy.watchedWorkspaces.add("d");
  expect(gate()).toBeUndefined();
});

it.each(["upload", "download", "search"])("round trips otherwise colliding %s targets", kind => {
  const schema = getPwf3Operation(kind === "search" ? "search.content" : "resource.prepare")!.requestSchema;
  const targets = [
    { kind: "project", projectKey: "p" },
    { kind: "thread", thread: { threadId: "project", backend: "p" } },
    ...(kind === "search" ? [] : [{ kind: "owner", owner: "p" }]),
  ];
  const encodings = new Set<string>();
  for (const target of targets) {
    const value = kind === "search" ? { scope: target, query: "q", limit: 1 }
      : kind === "download" ? { direction: kind, target, purpose: "filePull", selector: { path: "a" } }
        : { direction: kind, target, purpose: "filePush", name: "a", mediaType: "text/plain",
          length: 1n, digest: new Uint8Array(32), requestedLifetime: 10n };
    const encoded = encodeCanonical(codec, schema, value);
    expect(decodeCanonical(codec, schema, encoded)).toEqual(value);
    encodings.add(hex(encoded));
  }
  expect(encodings.size).toBe(targets.length);
});

it("keeps RangeUnchanged keys 5 and 6 reserved, including when a cursor is present", () => {
  const schema = getPwf3Operation("collection.read", 1)!.responseSchema;
  const value = {
    kind: 2, collectionRev: new Uint8Array(32), snapshot: { epoch: 7n, seq: 1n },
    rangeRev: new Uint8Array(32), nextCursor: Uint8Array.of(9),
  };
  const expected = "a50102025820" + "00".repeat(32) + "03a201070201045820" + "00".repeat(32) + "074109";
  expect(hex(encodeCanonical(codec, schema, value))).toBe(expected);
  expect(decodeCanonical(codec, schema, fromHex(expected))).toEqual(value);
  for (const key of ["05", "06"]) {
    expect(() => decodeCanonical(codec, schema, fromHex(expected.slice(0, -6) + key + "4109"))).toThrow(SchemaError);
  }
});

it.each([1, 2])("rejects reuse without matching request evidence for collection variant %i", kind => {
  const request = wire("collection.read.codex");
  const revision = new Uint8Array(32);
  const response = new Map<number, DetCbor>([
    [1, kind], [2, revision], [3, new Map([[1, 7], [2, 1]])],
  ]);
  if (kind === 2) response.set(4, revision);
  const read = () => validatePwf3Response("collection.read", request, response, CORE_NATIVE | 4n);
  expect(read).toThrow(SchemaError);
  const evidence = (rev: Uint8Array) => kind === 1 ? rev : new Map([[1, new Uint8Array(16)], [2, rev]]);
  request.set(kind === 1 ? 6 : 7, evidence(new Uint8Array(32).fill(1)));
  expect(read).toThrow(SchemaError);
  request.set(kind === 1 ? 6 : 7, evidence(revision.slice()));
  expect(read()).toMatchObject({ kind });
});

it.each(["command.dispatch", "command.receipt"])("requires management mask 8 for fork via %s (§8.6)", method => {
  const request = sample(getPwf3Operation(method, "thread.fork")!.requestSchema.describe());
  expect(authorizePwf3Operation(client, support, 4n, method, request)).toBe(E.ERR_SCOPE_DENIED);
  expect(authorizePwf3Operation(client, support, 8n, method, request)).toBeUndefined();
});

it("requires current transcript interest for the authenticated owner and exact thread", () => {
  const policy = {
    maxLiveTranscripts: 1 as const, liveTranscriptsLru: [],
    watchedWorkspaces: new Set<string>(), attachedTerminals: new Set<string>(),
  };
  const scope = { backend: "codex", threadId: "t" };
  const request = encodeValue(getPwf3Operation("thread.subscribe")!.requestSchema, {
    topic: "thread", scope, subId: 1, resume: { epoch: 7n, seq: 1n },
  });
  const gate = (interest: Parameters<typeof selectTranscript>[0], owner?: string) =>
    authorizePwf3Operation(client, support, 3n, "thread.subscribe", request, PeerRole.owner, interest, owner);
  const live = selectTranscript(policy, "a", scope).policy;
  expect(gate(live, "a")).toBeUndefined();
  expect(gate(live)).toBe(E.ERR_SCOPE_DENIED);
  expect(gate(live, "b")).toBe(E.ERR_SCOPE_DENIED);
  expect(gate(policy, "a")).toBe(E.ERR_SCOPE_DENIED);
  for (const change of [{ backend: "claude" }, { threadId: "other" }]) {
    const after = selectTranscript(live, "a", { ...scope, ...change }).policy;
    expect(gate(after, "a")).toBe(E.ERR_SCOPE_DENIED);
  }
});

it("rejects a foreign detail header under a matching outer ThreadKey", () => {
  const response = wire("thread.detail");
  const header = response.get(2);
  if (!(header instanceof Map)) throw Error();
  header.set(1, "other");
  expect(() => validatePwf3Response("thread.describe", wire("thread.describe"), response)).toThrow(SchemaError);
});

it.each(["git", "terminal", "research"])("rejects the whole %s batch if only the last event is foreign", topic => {
  const op = getPwf3Operation("events.subscribe", topic)!;
  const request = sample(op.requestSchema.describe());
  const batch = sample(op.streamItemSchema!.describe());
  if (!(batch instanceof Map)) throw Error();
  const events = batch.get(4);
  if (!Array.isArray(events) || !(events[0] instanceof Map)) throw Error();
  const event = events[0];
  batch.set(3, 2);
  batch.set(4, [event, event]);
  const parse = () => validatePwf3StreamItem("events.subscribe", request, batch, CORE_NATIVE);
  expect(parse).not.toThrow();
  batch.set(4, [event, new Map(event).set(topic === "research" ? 2 : 1, "foreign")]);
  expect(parse).toThrow(SchemaError);
});

function openRequest(streamId: number, length = 0n) {
  const ref = wire("ResourceRef").set(3, length);
  return new Map<number, DetCbor>([[1, ref], [2, "upload"], [3, streamId], [4, 0]]);
}

it.each(["pty.resize", "tcp.open", "resource.open", "resource.reply"])("uses nonzero 31-bit stream IDs for %s", kind => {
  function parse(streamId: number) {
    if (kind === "resource.open") return validatePwf3Request(kind, openRequest(streamId));
    if (kind === "resource.reply") {
      return validatePwf3Response("resource.open", openRequest(1), new Map([[1, 0], [2, streamId]]));
    }
    const op = getPwf3Operation("command.dispatch", kind)!;
    const dispatch = sample(op.requestSchema.describe());
    if (!(dispatch instanceof Map)) throw Error();
    const input = dispatch.get(7);
    if (!(input instanceof Map)) throw Error();
    input.set(2, streamId);
    return validatePwf3Request("command.dispatch", dispatch);
  }
  for (const id of [1, 0x7fffffff]) expect(() => parse(id)).not.toThrow();
  for (const id of [0, 0x80000000, 0xffffffff]) expect(() => parse(id)).toThrow(SchemaError);
});

it("never accepts an offset beyond the length of the requested resource", () => {
  for (const length of [0n, 1n, 2n ** 53n]) {
    const read = (offset: bigint) => validatePwf3Response("resource.open", openRequest(1, length),
      new Map<number, DetCbor>([[1, offset], [2, 1]]));
    expect(read(length)).toMatchObject({ acceptedOffset: length });
    expect(() => read(length + 1n)).toThrow(SchemaError);
  }
});

it("refuses the Full Access marker below THREADS_CORE v6", () => {
  const base = { owner: "owner", requestId: "r", createdAtMs: 1n, payloadHash: new Uint8Array(32) };
  const target = { backend: "codex", threadId: "t" };
  const operation = getPwf3Operation("command.dispatch", "handoff.send")!;
  for (const [version, marker, expected] of [
    [5, {}, undefined], [5, { fullAccess: true }, E.ERR_PROFILE_UNSUPPORTED], [6, { fullAccess: true }, undefined],
  ] as const) {
    const request = encodeValue(operation.requestSchema, { ...base, tag: "handoff.send", target, typedInput: {
      targetInstanceId: "viewer", operation: "copy", continuation: { executionMode: "auto", ...marker },
    } });
    expect(authorizePwf3Operation(PeerRole.client, { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, version]]) },
      8191n, "command.dispatch", request)).toBe(expected);
  }
});

it("requires THREADS_CORE v15 for a PwrAgent launch and rejects competing origins", () => {
  const operation = getPwf3Operation("command.dispatch", "launchpad.materialize")!;
  function authorize(version: number, typedInput: object) {
    const request = encodeValue(operation.requestSchema, {
      owner: "owner", requestId: "r", createdAtMs: 1n, payloadHash: new Uint8Array(32),
      tag: "launchpad.materialize", target: { dirId: "dir" }, typedInput,
    });
    return authorizePwf3Operation(PeerRole.client, { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, version]]) },
      8191n, "command.dispatch", request);
  }
  expect(authorize(14, {})).toBeUndefined();
  expect(authorize(14, { pwragentOrigin: true })).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(15, { pwragentOrigin: true })).toBeUndefined();
  expect(authorize(15, { pwragentOrigin: true, messageOrigin: { kind: "agent" } })).toBe(E.ERR_INVALID_REQUEST);
});

it("answers an earlier-turn revision only for a latest desktop page on THREADS_CORE v16", () => {
  const operation = getPwf3Operation("thread.history")!;
  const thread = { backend: "claude", threadId: "t" };
  const encode = (fields: object) => encodeValue(operation.requestSchema, { thread, limit: 1, ...fields });
  const authorize = (version: number, fields: object) => authorizePwf3Operation(PeerRole.client,
    { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, version]]) }, 8191n, "thread.history", encode(fields));
  const asked = { desktop: true, earlierRevision: true };
  expect(authorize(15, { desktop: true })).toBeUndefined();
  expect(authorize(15, asked)).toBe(E.ERR_PROFILE_UNSUPPORTED);
  expect(authorize(16, asked)).toBeUndefined();
  for (const fields of [{ earlierRevision: true }, { ...asked, working: true }, { ...asked, beforeTurnId: "a" }, { ...asked, gapCursor: new Uint8Array(24) }]) {
    expect(() => encode(fields)).toThrow();
  }
  const snapshot = { epoch: 1n, seq: 4n };
  const answer = encodeValue(latestHistoryWindow, { turns: [], snapshot, earlierRevision: { epoch: 1n, seq: 2n } });
  expect(validatePwf3Response("thread.history", encode(asked), answer)).toMatchObject({ earlierRevision: { epoch: 1n, seq: 2n } });
  expect(() => validatePwf3Response("thread.history", encode({ desktop: true }), answer)).toThrow();
});

it("requires REALTIME_TCP v4 and the TCP grant for opted-in link refusals", () => {
  const thread = { backend: "codex", threadId: "t" };
  const lookup = { owner: "owner", requestId: "r", tag: "tcp.declareLink", target: { ...thread, refusalReason: true } };
  const receipt = getPwf3Operation("command.receipt", lookup.tag)!;
  const payloadHash = new Uint8Array(32);
  const dispatch = encodeValue(getPwf3Operation("command.dispatch", lookup.tag)!.requestSchema, {
    ...lookup, createdAtMs: 1n, payloadHash, typedInput: { protocol: "http", host: "localhost", port: 4500 },
  });
  const subscription = encodeValue(getPwf3Operation("events.subscribe", "command")!.requestSchema, {
    subId: 1, topic: "command", scope: lookup, resume: { epoch: 1n, seq: 1n },
  });
  for (const [method, wire] of [
    ["command.dispatch", dispatch], ["command.receipt", encodeValue(receipt.requestSchema, lookup)], ["events.subscribe", subscription],
  ] as const) {
    const authorize = (version: number, grants: bigint, threads = 5) => authorizePwf3Operation(PeerRole.dual, {
      coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, threads], [11, version]]),
    }, grants, method, wire);
    expect(authorize(3, 128n)).toBe(E.ERR_PROFILE_UNSUPPORTED);
    expect(authorize(4, 128n, 4)).toBe(E.ERR_PROFILE_UNSUPPORTED);
    expect(authorize(4, 7n)).toBe(E.ERR_SCOPE_DENIED);
    expect(authorize(4, 128n)).toBeUndefined();
  }
  const failure = {
    ...lookup, payloadHash, acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 10n, snapshot: { epoch: 1n, seq: 2n },
    state: "completed", outcome: "failed", result: { refusalReason: "port_unmentioned" },
  };
  expect(decodeValue(receipt.responseSchema, encodeValue(receipt.responseSchema, failure))).toEqual(failure);
  for (const invalid of [
    { ...failure, target: thread }, { ...failure, outcome: "completed" }, { ...failure, outcome: "cancelled" },
    { ...failure, result: { refusalReason: "owner exception" } },
  ]) expect(() => encodeValue(receipt.responseSchema, invalid)).toThrow(SchemaError);
});

it("gates queued contact refusal reasons on THREADS_CORE v10 and messaging scope", () => {
  const base = { owner: "owner", requestId: "r", createdAtMs: 1n, payloadHash: new Uint8Array(32) };
  const target = { backend: "codex", threadId: "t", refusalReason: true as const };
  const dispatchOp = getPwf3Operation("command.dispatch", "turn.start")!;
  const receiptOp = getPwf3Operation("command.receipt", "turn.start")!;
  const subOp = getPwf3Operation("events.subscribe", "command")!;
  const dispatch = encodeValue(dispatchOp.requestSchema, {
    ...base, tag: "turn.start", target,
    typedInput: { input: "Continue", queuePolicy: "queue", messagingOrigin: {} },
  });
  const lookup = encodeValue(receiptOp.requestSchema, {
    tag: "turn.start", owner: "owner", requestId: "r", target,
  });
  const sub = encodeValue(subOp.requestSchema, {
    subId: 1, topic: "command", scope: { tag: "turn.start", owner: "owner", requestId: "r", target },
    resume: { epoch: 1n, seq: 1n },
  });

  for (const [method, wire] of [["command.dispatch", dispatch], ["command.receipt", lookup], ["events.subscribe", sub]] as const) {
    expect(authorizePwf3Operation(PeerRole.client, { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, 9]]) },
      8191n, method, wire)).toBe(E.ERR_PROFILE_UNSUPPORTED);
    expect(authorizePwf3Operation(PeerRole.client, { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, 10]]) },
      7n, method, wire)).toBe(E.ERR_SCOPE_DENIED);
    expect(authorizePwf3Operation(PeerRole.client, { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, 10]]) },
      2055n, method, wire)).toBeUndefined();
  }

  // target.refusalReason requires messagingOrigin on dispatch.
  const withoutOrigin = encodeValue(dispatchOp.requestSchema, {
    ...base, tag: "turn.start", target, typedInput: { input: "Continue", queuePolicy: "queue" },
  });
  expect(() => dispatchOp.resolve(withoutOrigin)).toThrow(SchemaError);

  // Receipt decodes both a started turnId and a cancelled refusalReason.
  const cancelled = encodeValue(receiptOp.responseSchema, {
    requestId: "r", owner: "owner", payloadHash: new Uint8Array(32), state: "completed", outcome: "cancelled",
    acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 10n, queueEntryId: "q1",
    result: { refusalReason: "This thread now has Full Access, so your message was not sent." },
    tag: "turn.start", target, snapshot: { epoch: 1n, seq: 2n },
  });
  expect(validatePwf3Response("command.receipt", lookup, cancelled)).toMatchObject({
    outcome: "cancelled",
    result: { refusalReason: "This thread now has Full Access, so your message was not sent." },
  });

  // Receipt rejects refusalReason unless target.refusalReason was opted in and outcome is cancelled.
  const withoutOptInLookup = encodeValue(receiptOp.requestSchema, {
    tag: "turn.start", owner: "owner", requestId: "r", target: { backend: "codex", threadId: "t" },
  });
  const baseReceipt = {
    requestId: "r", owner: "owner", payloadHash: new Uint8Array(32),
    acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 10n, queueEntryId: "q1",
    result: { refusalReason: "Denied" }, tag: "turn.start" as const, snapshot: { epoch: 1n, seq: 2n },
  };
  for (const invalid of [
    { ...baseReceipt, state: "completed" as const, outcome: "cancelled" as const, target: { backend: "codex", threadId: "t" } },
    { ...baseReceipt, state: "completed" as const, outcome: "failed" as const, target },
    { ...baseReceipt, state: "completed" as const, outcome: "completed" as const, target },
    { ...baseReceipt, state: "dispatched" as const, target },
  ]) {
    expect(() => encodeValue(receiptOp.responseSchema, invalid)).toThrow(SchemaError);
  }
  const wireWithoutOptIn = encodeValue(receiptOp.responseSchema, {
    ...baseReceipt, state: "completed", outcome: "cancelled", target,
  });
  // Mutate wire target to drop refusalReason (key 5) and verify decode rejects it.
  const targetMap = (wireWithoutOptIn as Map<number, unknown>).get(12) as Map<number, unknown>;
  targetMap.delete(5);
  expect(() => validatePwf3Response("command.receipt", withoutOptInLookup, wireWithoutOptIn)).toThrow(SchemaError);
});

it("refuses each later owner watch below its THREADS_CORE version while preserving v5 interests", () => {
  const watchRead = getPwf3Operation("domain.read", "owner.watch")!;
  const watchSub = getPwf3Operation("events.subscribe", "owner")!;
  for (const [version, interest, expected] of [
    [5, "scheduled_actions", undefined],
    [8, "thread_dependencies", E.ERR_PROFILE_UNSUPPORTED],
    [9, "thread_dependencies", undefined],
    [16, "thread_list", E.ERR_PROFILE_UNSUPPORTED],
    [17, "thread_list", undefined],
    ...(["directory_set", "sub_agent_activity", "star_map"] as const).flatMap(interest => [
      [16, interest, E.ERR_PROFILE_UNSUPPORTED], [17, interest, undefined],
    ] as const),
  ] as const) {
    const negotiated = { coreFeatureBits: PWF3_CORE_FEATURE_MASK, profiles: new Map([[2, version]]) };
    const readReq = encodeValue(watchRead.requestSchema, { tag: "owner.watch", selector: { owner: "owner", interest } });
    expect(authorizePwf3Operation(PeerRole.client, negotiated, 8191n, "domain.read", readReq)).toBe(expected);
    const subReq = encodeValue(watchSub.requestSchema, {
      subId: 1, topic: "owner", scope: { owner: "owner", interest }, resume: { epoch: 1n, seq: 0n },
    });
    expect(authorizePwf3Operation(PeerRole.client, negotiated, 8191n, "events.subscribe", subReq)).toBe(expected);
  }
});

it("bounds a thread-list notice as its producers do", () => {
  expect(THREAD_LIST_NOTICE_LIMITS).toEqual({
    directoryKeys: NAVIGATION_DIRECTORY_SCOPE_MAX_KEYS, rows: NAVIGATION_SIDEBAR_ENRICHMENT_MAX_ROWS, threadIds: SETTLE_DIRECTORY_UNPINNED_MAX_THREADS,
  });
});
