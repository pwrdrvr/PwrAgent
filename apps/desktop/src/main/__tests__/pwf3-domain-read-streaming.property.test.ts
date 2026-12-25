import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import * as fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import { decodeStreamedCbor, DOMAIN_READ_CHUNK_BYTES, encodeStreamedCbor, MAX_STREAMED_CBOR_BYTES } from "@pwragent/federation/pwf3/cbor";
import { Pwf3Codec, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { fields, Session } from "@pwragent/federation/pwf3-transport/session";
import { type CommandReceiptStore } from "@pwragent/owner-core/pwf3-command-receipts";
import { Pwf3Flag, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import type { ReadUsageActivityResponse, UsageActivityRow } from "@pwragent/shared/contracts/usage-activity";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { DomainCommandRpc, type DomainServer } from "../federation/pwf3-domain-command-rpc";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (bytes: Uint8Array) => sign(null, bytes, privateKey) };
}

function makeUsageLine(index: number): ThreadUsageLineRecord {
  const ts = 1_798_000_000_000 + index * 1000;
  return {
    usageLineId: `line-${index}-${"a".repeat(24)}`,
    backend: "codex",
    threadId: `thread-${index % 40}-${"b".repeat(20)}`,
    provider: "openai",
    currency: "USD",
    source: "live",
    scope: "turn",
    status: "finalized",
    priceStatus: "priced",
    createdAt: ts,
    startedAt: ts,
    completedAt: ts + 500,
    inputTokens: 120_000 + index,
    cachedInputTokens: 110_000 + index,
    uncachedInputTokens: 10_000,
    outputTokens: 1_500 + (index % 500),
    reasoningOutputTokens: 400,
    totalTokens: 121_500 + index,
    cachedInputCostMicros: 27_500,
    uncachedInputCostMicros: 25_000,
    outputCostMicros: 15_000,
    totalCostMicros: 67_500,
    model: "gpt-6.3-astra",
    modelLabel: "gpt-6.3-astra",
    accountKey: "acct_0123456789abcdef",
    pricingCatalogId: "pwragent-reference-2026-12",
    pricingCatalogVersion: "2026-12-20",
    pricingBasis: "request-components",
    pricingRateId: "openai/gpt-6.3-astra/standard",
    turnId: `turn-${index}-${"c".repeat(16)}`,
    usageTurnId: `uturn-${index}-${"d".repeat(16)}`,
    settingsConfidence: "exact",
    settingsSource: "event",
  };
}

function makeUsageActivityReport(rowCount: number, historyCount: number): ReadUsageActivityResponse {
  const rows: UsageActivityRow[] = Array.from({ length: rowCount }, (_, i) => ({
    line: makeUsageLine(i),
    title: `Federated usage activity thread ${i % 40}`,
    updatedAt: 1_798_000_000_000 + i * 1000,
    accountKey: "acct_0123456789abcdef",
  }));
  const limitHistory = Array.from({ length: historyCount }, (_, i) => ({
    observedAt: 1_798_000_000_000 + i * 60_000,
    provider: "openai",
    accountKey: "acct_0123456789abcdef",
    planType: "Plus",
    limits: [
      { name: "5-hour window", limitId: "primary", windowKey: "primary" as const, usedPercent: (i % 100) + 0.5, resetAt: 1_798_100_000_000, windowMinutes: 300 },
      { name: "Weekly limit", limitId: "secondary", windowKey: "secondary" as const, usedPercent: 42.25, resetAt: 1_798_500_000_000, windowMinutes: 10080 },
    ],
  }));
  return {
    rows,
    truncated: false,
    readAt: 1_798_170_000_000,
    rateLimits: [{ name: "5-hour window", limitId: "primary", windowKey: "primary", usedPercent: 18.5, remaining: 81.5, windowMinutes: 300 }],
    limitHistory,
    accountTokenUsage: [{
      provider: "openai",
      accountKey: "acct_0123456789abcdef",
      observedAt: 1_798_170_000_000,
      status: "available",
      dailyUsageBuckets: [{ startDate: "2026-12-24", tokens: 12_345_678 }],
    }],
  };
}

async function connect(from: string, server: DomainServer, scopes = 8191n, onReplyFrame?: (frame: Pwf3Frame) => void) {
  const a = identity(from);
  const b = identity(server.local);
  const ready = Promise.withResolvers<void>();
  const options = { features: 0x1a9n, profiles: new Map([[1, 1], [2, 5], [3, 1]]), scopes, now: Date.now };
  const observedFrames: Pwf3Frame[] = [];
  const port = (remote: () => Session, inspect = false) => ({
    pause() {}, resume() {}, close() {},
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => {
        if (inspect) {
          // Records are encrypted on wire; frame inspection happens in handle below.
        }
        remote().receive(bytes);
        done();
      });
    },
  });
  const receiving: Session = new Session(port(() => sending), {
    ...options, identity: b, pins: () => [a],
    role: server.local === "owner" ? PeerRole.owner : PeerRole.gateway,
    async handle(frame, signal) {
      await inbound.handle(frame, signal, server);
    },
  });
  const sending: Session = new Session(port(() => receiving, true), {
    ...options, identity: a, pins: () => [b], ready: () => ready.resolve(),
    role: from === "viewer" ? PeerRole.client : PeerRole.gateway,
    async handle(frame, signal) {
      if (frame.lane === 2 && frame.frameType !== 1) {
        observedFrames.push(frame);
        onReplyFrame?.(frame);
      }
      await rpc.handle(frame, signal, { local: from, authenticate: () => undefined });
    },
  }, b);
  let id = 0;
  const rpc = new DomainCommandRpc(sending, () => ++id);
  const inbound = new DomainCommandRpc(receiving, () => ++id);
  onTestFinished(() => { rpc.close(); inbound.close(); sending.close(); receiving.close(); });
  await ready.promise;
  return {
    rpc,
    observedFrames,
    cut(code: E) { sending.close(code); rpc.close(); },
    narrow(nextScopes: bigint) { a.scopes = nextScopes; receiving.refresh(); },
  };
}

function createOwner(queries: Partial<OwnerQueries>) {
  const store: CommandReceiptStore = {
    transaction: run => run(), read: () => undefined, readLegacy: () => undefined,
    writeLegacy() { throw new Error("unused"); },
    snapshot: () => ({ epoch: 1n, seq: 1n }), advance: () => ({ epoch: 1n, seq: 2n }),
    write: () => undefined, pruneExpired: () => undefined,
  };
  const owner = new DomainDispatcher("owner", store, queries as OwnerQueries, {} as OwnerCommands);
  const policy = { grants: 8191n, role: PeerRole.client as PeerRole };
  const server: DomainServer = {
    local: "owner",
    owner,
    authenticate(session, hop) {
      if (session.peer === "viewer") return { ...policy, authenticatedOrigin: "viewer" };
      if (session.peer === "gateway" || session.peer === "second") {
        if (hop?.path[0] !== "viewer") return;
        return { ...policy, authenticatedOrigin: "viewer" };
      }
    },
  };
  return { server, policy };
}

const signal = new AbortController().signal;
const route = { target: "owner", path: ["viewer"], effectiveScopeMask: 8191n };

it("property: every domain.read response (below and above 256 KiB) matches the owner oracle while keeping every wire frame <= 256 KiB", async () => {
  const usageActivityQuery = (from: number, to: number): DomainRead => ({
    tag: "usage.activity",
    selector: { thread: { backend: "codex", threadId: "owner" }, window: { from, to, includeAccountTokenUsage: true } },
  });

  await fc.assert(
    fc.asyncProperty(
      fc.oneof(
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 520, max: 1100 }),
      ),
      fc.integer({ min: 0, max: 60 }),
      fc.boolean(),
      async (rowCount, historyCount, routed) => {
        const expected = makeUsageActivityReport(rowCount, historyCount);
        const { server } = createOwner({
          usageActivity: async () => ({ items: [], report: expected }),
        });
        const last = await connect(routed ? "gateway" : "viewer", server);
        const first = routed
          ? await connect("viewer", { ...server, local: "gateway", next: () => last.rpc })
          : last;
        const result = await first.rpc.read(usageActivityQuery(1, 10_000), 10_000, signal, routed ? route : undefined);
        expect(result).toEqual({ ok: true, value: { items: [], report: expected } });

        for (const frame of [...first.observedFrames, ...last.observedFrames]) {
          expect(frame.payload.length).toBeLessThanOrEqual(256 * 1024);
          // Also verify every received frame stays inside Pwf3Codec limits.
          const encoded = Pwf3Codec.encode({ ...frame, flags: frame.flags & ~Pwf3Flag.COMPRESSED_ZSTD });
          expect(encoded.ok).toBe(true);
        }
        const streamFrames = first.observedFrames.filter(f => f.frameType === 5);
        if (rowCount <= 12) {
          expect(streamFrames).toHaveLength(0);
        } else {
          expect(streamFrames.length).toBeGreaterThanOrEqual(2);
        }
      },
    ),
    { numRuns: 6 },
  );
});

it.each(["direct", "routed-2-hops"] as const)("transfers large usage.activity (600 rows) and usage.pricing (600 lines) intact (%s)", async mode => {
  const report = makeUsageActivityReport(600, 120);
  const lines = Array.from({ length: 600 }, (_, i) => makeUsageLine(i));
  const pricing = {
    lines,
    summaries: [{
      backend: "codex", threadId: "t", provider: "openai", currency: "USD",
      totalCostMicros: 40_500_000, inputTokens: 72_000_000, outputTokens: 900_000,
      cachedInputTokens: 66_000_000, uncachedInputTokens: 6_000_000, reasoningOutputTokens: 240_000,
      totalTokens: 72_900_000, pricedUsageLineCount: 600, unpricedUsageLineCount: 0,
      updatedAt: 1_798_170_000_000, usageLineCount: 600,
    }],
  };
  const { server } = createOwner({
    usageActivity: async () => ({ items: [], report }),
    usagePricing: async () => ({ inputTokens: 72_000_000n, outputTokens: 900_000n, costMicros: 40_500_000n, pricing }),
  });
  const last = await connect(mode === "direct" ? "viewer" : "second", server);
  const middle = mode === "direct" ? undefined : await connect("gateway", { ...server, local: "second", next: () => last.rpc });
  const first = mode === "direct" ? last : await connect("viewer", { ...server, local: "gateway", next: () => middle!.rpc });
  const hop = mode === "direct" ? undefined : route;

  const activityRes = await first.rpc.read({
    tag: "usage.activity",
    selector: { thread: { backend: "codex", threadId: "owner" }, window: { from: 1, to: 1000, includeAccountTokenUsage: true } },
  }, 10_000, signal, hop);
  expect(activityRes).toEqual({ ok: true, value: { items: [], report } });

  const pricingRes = await first.rpc.read({
    tag: "usage.pricing",
    selector: { backend: "codex", threadId: "t", ledger: true },
  }, 10_000, signal, hop);
  expect(pricingRes).toEqual({
    ok: true,
    value: { inputTokens: 72_000_000n, outputTokens: 900_000n, costMicros: 40_500_000n, pricing },
  });
});

it("handles mid-stream cancellation, grant narrowing, disconnect, and concurrent small read interleaving", async () => {
  const bigReport = makeUsageActivityReport(1200, 100);
  const turnActive = vi.fn<OwnerQueries["turnActive"]>(async () => ({ turnId: "active-1" }));
  const { server, policy } = createOwner({
    usageActivity: async () => ({ items: [], report: bigReport }),
    turnActive,
  });

  // 1. Concurrent small read completes alongside a multi-chunk usage.activity stream.
  const concurrent = await connect("viewer", server);
  const [big, small] = await Promise.all([
    concurrent.rpc.read({
      tag: "usage.activity",
      selector: { thread: { backend: "codex", threadId: "owner" }, window: { from: 1, to: 1000 } },
    }, 10_000, signal),
    concurrent.rpc.read({ tag: "turn.active", selector: { backend: "codex", threadId: "t" } }, 3_000, signal),
  ]);
  expect(big).toEqual({ ok: true, value: { items: [], report: bigReport } });
  expect(small).toEqual({ ok: true, value: { turnId: "active-1" } });

  // 2. Mid-stream viewer abort cancels cleanly.
  const cancel = new AbortController();
  const abortLink = await connect("viewer", server, 8191n, frame => {
    if (frame.frameType === 5) cancel.abort();
  });
  const cancelled = await abortLink.rpc.read({
    tag: "usage.activity",
    selector: { thread: { backend: "codex", threadId: "owner" }, window: { from: 1, to: 1000 } },
  }, 10_000, cancel.signal);
  expect(cancelled).toMatchObject({ ok: false, error: { code: E.ERR_CANCELLED } });

  // 3. Mid-stream policy revocation stops streaming with ERR_SCOPE_DENIED.
  policy.grants = 8191n;
  const revokedLink = await connect("viewer", server, 8191n, frame => {
    if (frame.frameType === 5) policy.grants = 0n;
  });
  const revoked = await revokedLink.rpc.read({
    tag: "usage.activity",
    selector: { thread: { backend: "codex", threadId: "owner" }, window: { from: 1, to: 1000 } },
  }, 10_000, signal);
  expect(revoked).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });

  // 4. Mid-stream link disconnect fails cleanly with ERR_PEER_DISCONNECTED.
  policy.grants = 8191n;
  const dropLink = await connect("viewer", server, 8191n, frame => {
    if (frame.frameType === 5) dropLink.cut(E.ERR_PEER_DISCONNECTED);
  });
  const dropped = await dropLink.rpc.read({
    tag: "usage.activity",
    selector: { thread: { backend: "codex", threadId: "owner" }, window: { from: 1, to: 1000 } },
  }, 10_000, signal);
  expect(dropped).toMatchObject({ ok: false, error: { code: E.ERR_PEER_DISCONNECTED } });
});

it("rejects tampered chunk digests, mismatched manifests, out-of-order chunks, and oversize streamed CBOR", async () => {
  // Streamed CBOR codec enforces its ceiling and round-trips canonical bytes > 256 KiB.
  const large = new Map<number, Uint8Array>([[1, Buffer.alloc(300 * 1024, 7)]]);
  const encoded = encodeStreamedCbor(large);
  expect(encoded.length).toBeGreaterThan(256 * 1024);
  expect(decodeStreamedCbor(encoded)).toEqual({ ok: true, value: large });
  expect(decodeStreamedCbor(encoded, 256 * 1024)).toMatchObject({ ok: false, error: { code: E.ERR_ITEM_TOO_LARGE } });
  expect(() => encodeStreamedCbor(large, 256 * 1024)).toThrow();

  // Direct handler-level adversarial checks on DomainCommandRpc.reply.
  const { server } = createOwner({
    turnActive: async () => ({ turnId: "ok" }),
  });
  const link = await connect("viewer", server);
  const query: DomainRead = { tag: "turn.active", selector: { backend: "codex", threadId: "t" } };
  const validPayload = encodeStreamedCbor(new Map([[1, "ok"]]));
  const goodDigest = createHash("sha256").update(validPayload).digest();
  const badDigest = Buffer.from(goodDigest);
  badDigest[0] ^= 0xff;

  // Tampered digest on terminal manifest fails with ERR_INVALID_REQUEST.
  const fakeSession = {
    peer: "owner",
    localId: "viewer",
    peerRole: PeerRole.owner,
    role: PeerRole.client,
    profiles: new Map([[1, 1], [2, 5]]),
    features: 0x1a9n,
    receiveScopes: 8191n,
    peerReceiveScopes: 8191n,
    signal: new AbortController().signal,
    request: vi.fn(),
  } as unknown as Session;
  const client = new DomainCommandRpc(fakeSession, () => 1);
  const readPromise = client.read(query, 5_000, signal);
  await client.handle({ lane: 2, streamId: 1, flags: 0, frameType: 5, payload: fields(0, validPayload) }, signal, server);
  await client.handle({ lane: 2, streamId: 1, flags: 0, frameType: 2, payload: fields(1, validPayload.length, badDigest) }, signal, server);
  expect(await readPromise).toMatchObject({ ok: false, error: { code: E.ERR_INVALID_REQUEST } });

  // Manifest RPC_OK without preceding chunks fails with ERR_INVALID_REQUEST.
  const client2 = new DomainCommandRpc(fakeSession, () => 2);
  const readPromise2 = client2.read(query, 5_000, signal);
  await client2.handle({ lane: 2, streamId: 2, flags: 0, frameType: 2, payload: fields(1, validPayload.length, goodDigest) }, signal, server);
  expect(await readPromise2).toMatchObject({ ok: false, error: { code: E.ERR_PROTOCOL_VIOLATION } });

  // Out-of-order chunk seq fails with ERR_INVALID_REQUEST and aborts the request.
  const client3 = new DomainCommandRpc(fakeSession, () => 3);
  const readPromise3 = client3.read(query, 5_000, signal);
  await client3.handle({ lane: 2, streamId: 3, flags: 0, frameType: 5, payload: fields(1, validPayload) }, signal, server);
  expect(await readPromise3).toMatchObject({ ok: false, error: { code: E.ERR_INVALID_REQUEST } });

  // Chunk exceeding DOMAIN_READ_CHUNK_BYTES fails with ERR_INVALID_REQUEST.
  const client4 = new DomainCommandRpc(fakeSession, () => 4);
  const readPromise4 = client4.read(query, 5_000, signal);
  await client4.handle({ lane: 2, streamId: 4, flags: 0, frameType: 5, payload: fields(0, new Uint8Array(DOMAIN_READ_CHUNK_BYTES + 1)) }, signal, server);
  expect(await readPromise4).toMatchObject({ ok: false, error: { code: E.ERR_INVALID_REQUEST } });

  // Sanity: link stays usable and MAX_STREAMED_CBOR_BYTES is 32 MiB.
  expect(MAX_STREAMED_CBOR_BYTES).toBe(32 * 1024 * 1024);
  expect(await link.rpc.read(query, 3_000, signal)).toEqual({ ok: true, value: { turnId: "ok" } });
});
