import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import * as fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import * as cbor from "@pwragent/federation/pwf3/cbor";
import { type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import * as nativeRpc from "@pwragent/federation/pwf3-transport/native-rpc";
import { fields, Session } from "@pwragent/federation/pwf3-transport/session";
import { commandHash, type CommandReceiptStore, type StoredCommand } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type Dispatch, type DomainRead } from "@pwragent/shared/contracts/pwf3-registry";
import type { ReadUsageActivityResponse } from "@pwragent/shared/contracts/usage-activity";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { DomainCommandRpc, type DomainServer } from "../federation/pwf3-domain-command-rpc";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (bytes: Uint8Array) => sign(null, bytes, privateKey) };
}

function makeLine(index: number): ThreadUsageLineRecord {
  const ts = 1_798_000_000_000 + index * 1000;
  return {
    usageLineId: `dst-line-${index}-${"a".repeat(24)}`,
    backend: "codex",
    threadId: `dst-thread-${index % 25}-${"b".repeat(20)}`,
    provider: "openai",
    currency: "USD",
    source: "live",
    scope: "turn",
    status: "finalized",
    priceStatus: "priced",
    createdAt: ts,
    startedAt: ts,
    completedAt: ts + 250,
    inputTokens: 100_000 + index,
    cachedInputTokens: 90_000 + index,
    uncachedInputTokens: 10_000,
    outputTokens: 1_200,
    reasoningOutputTokens: 200,
    totalTokens: 101_200 + index,
    cachedInputCostMicros: 22_500,
    uncachedInputCostMicros: 25_000,
    outputCostMicros: 12_000,
    totalCostMicros: 59_500,
    model: "gpt-6.3-astra",
    accountKey: "acct_dst_0123456789",
    pricingCatalogId: "pwragent-reference",
    pricingRateId: "openai/gpt-6.3-astra/standard",
    turnId: `dst-turn-${index}-${"c".repeat(16)}`,
  };
}

function makeReport(rowCount: number): ReadUsageActivityResponse {
  return {
    rows: Array.from({ length: rowCount }, (_, i) => ({
      line: makeLine(i),
      title: `DST federated thread ${i % 25}`,
      updatedAt: 1_798_000_000_000 + i * 1000,
      accountKey: "acct_dst_0123456789",
    })),
    truncated: false,
    readAt: 1_798_170_000_000,
    rateLimits: [{ name: "5h", limitId: "primary", windowKey: "primary", usedPercent: 12.5, windowMinutes: 300 }],
  };
}

interface ScheduledLink {
  rpc: DomainCommandRpc;
  sending: Session;
  receiving: Session;
  frames: Pwf3Frame[];
  pauseDelivery: (paused: boolean) => void;
  narrowRemote: (scopes: bigint) => void;
  close: (code?: E) => void;
}

/**
 * Connect two real PWF3 Sessions over an in-memory link whose record writes
 * are scheduled by `fc.scheduler`, so fast-check deterministically explores
 * arbitrary interleavings of chunk writes, WINDOW_UPDATE credits, RPC_CANCEL,
 * GRANT_RENEW, concurrent reads, and mid-stream disconnects.
 */
async function connectScheduled(
  scheduler: fc.Scheduler,
  clock: ReturnType<typeof createSimulatedClock>,
  from: string,
  server: DomainServer,
  options: {
    scopes?: bigint;
    zstd?: boolean;
    onViewerReplyFrame?: (frame: Pwf3Frame) => void;
  } = {},
): Promise<ScheduledLink> {
  const a = identity(from);
  const b = identity(server.local);
  const scopes = options.scopes ?? 8191n;
  const features = options.zstd === false ? 0x1a8n : 0x1a9n;
  const ready = Promise.withResolvers<void>();
  // Production sessions read performance.now(), which a wall-clock jump does not move.
  const sessionOpts = { features, profiles: new Map([[1, 1], [2, 5], [3, 1]]), scopes, now: clock.monotonic };
  const frames: Pwf3Frame[] = [];
  let paused = false;
  const heldWrites: Array<() => void> = [];

  const makePort = (remote: () => Session, label: string, pauseable = false) => {
    // WebSocket/TCP records arrive in FIFO order per direction; scheduling each
    // delivery lets fc.scheduler arbitrarily interleave directions, links, and faults.
    const fifo: Array<{ copy: Buffer; done: () => void }> = [];
    return {
      pause() {},
      resume() {},
      close() {},
      write(bytes: Buffer, done: () => void) {
        const entry = { copy: Buffer.from(bytes), done };
        const scheduleNext = () => {
          fifo.push(entry);
          void scheduler.schedule(Promise.resolve(), label).then(() => {
            const next = fifo.shift();
            if (!next) return;
            remote().receive(next.copy);
            next.done();
          });
        };
        if (pauseable && paused) heldWrites.push(scheduleNext);
        else scheduleNext();
      },
    };
  };

  const receiving: Session = new Session(makePort(() => sending, `${server.local}->${from}`, true), {
    ...sessionOpts,
    identity: b,
    pins: () => [a],
    role: server.local === "owner" ? PeerRole.owner : PeerRole.gateway,
    async handle(frame, signal) {
      await inbound.handle(frame, signal, server);
    },
  });

  const sending: Session = new Session(makePort(() => receiving, `${from}->${server.local}`), {
    ...sessionOpts,
    identity: a,
    pins: () => [b],
    ready: () => ready.resolve(),
    role: from === "viewer" ? PeerRole.client : PeerRole.gateway,
    async handle(frame, signal) {
      if (frame.lane === 2 && frame.frameType !== 1) {
        frames.push(frame);
        options.onViewerReplyFrame?.(frame);
      }
      await rpc.handle(frame, signal, { local: from, authenticate: () => undefined });
    },
  }, b);

  let id = 0;
  const rpc = new DomainCommandRpc(sending, () => ++id);
  const inbound = new DomainCommandRpc(receiving, () => ++id);
  const cleanup = () => {
    rpc.close();
    inbound.close();
    sending.close();
    receiving.close();
  };
  onTestFinished(cleanup);

  let handshakeDone = false;
  void ready.promise.then(() => { handshakeDone = true; });
  await drainSchedulerUntil(scheduler, () => handshakeDone, 200);

  return {
    rpc,
    sending,
    receiving,
    frames,
    pauseDelivery(next: boolean) {
      paused = next;
      if (!next) {
        for (const run of heldWrites.splice(0)) run();
      }
    },
    narrowRemote(nextScopes: bigint) {
      a.scopes = nextScopes;
      receiving.refresh();
    },
    close(code: E = E.ERR_PEER_DISCONNECTED) {
      sending.close(code);
      rpc.close();
    },
  };
}

function createOwnerServer(queries: Partial<OwnerQueries>) {
  const store: CommandReceiptStore = {
    transaction: run => run(),
    read: () => undefined,
    readLegacy: () => undefined,
    writeLegacy() { throw new Error("unused"); },
    snapshot: () => ({ epoch: 1n, seq: 1n }),
    advance: () => ({ epoch: 1n, seq: 2n }),
    write: () => undefined,
    pruneExpired: () => undefined,
  };
  const owner = new DomainDispatcher("owner", store, queries as OwnerQueries, {} as OwnerCommands);
  const policy = { grants: 8191n, role: PeerRole.client as PeerRole };
  const server: DomainServer = {
    local: "owner",
    owner,
    authenticate(session, hop) {
      if (session.peer === "viewer") return { ...policy, authenticatedOrigin: "viewer" };
      if (session.peer === "gateway") {
        if (hop?.path[0] !== "viewer") return;
        return { ...policy, authenticatedOrigin: "viewer" };
      }
    },
  };
  return { server, policy };
}

const route = { target: "owner", path: ["viewer"], effectiveScopeMask: 8191n };
const usageQuery = (id: number): DomainRead => ({
  tag: "usage.activity",
  selector: { thread: { backend: "codex", threadId: `owner-${id}` }, window: { from: 1, to: 1000 } },
});
const activeQuery: DomainRead = { tag: "turn.active", selector: { backend: "codex", threadId: "t" } };

type FaultKind = "none" | "cancel" | "revoke_policy" | "narrow_grant" | "disconnect" | "clock_jump";

const smallReport = makeReport(4);
const mediumReport = makeReport(600);
const largeReport = makeReport(1300);

async function checkConcurrentReads(
  scheduler: fc.Scheduler,
  routed: boolean,
  zstd: boolean,
  fault: FaultKind,
  triggerChunk: number,
  clockDelta: number,
): Promise<void> {
  const clock = createSimulatedClock();
  try {
    const { server, policy } = createOwnerServer({
      usageActivity: async (selector) => ({
        items: [],
        report: selector.thread.threadId.endsWith("-small") ? smallReport
          : selector.thread.threadId.endsWith("-large") ? largeReport : mediumReport,
      }),
      turnActive: async () => ({ turnId: "active-turn" }),
    });

    const abort = new AbortController();
    let seenChunks = 0;
    let faultFired = false;
    const ref: { first?: ScheduledLink } = {};
    const onViewerReplyFrame = (frame: Pwf3Frame) => {
      if (frame.frameType !== 5 || faultFired) return;
      seenChunks++;
      if (seenChunks < triggerChunk) return;
      faultFired = true;
      if (fault === "cancel") abort.abort();
      else if (fault === "revoke_policy") policy.grants = 0n;
      else if (fault === "narrow_grant") ref.first?.narrowRemote(0n);
      else if (fault === "disconnect") ref.first?.close(E.ERR_PEER_DISCONNECTED);
      else if (fault === "clock_jump") clock.jump(clockDelta);
    };

    const last = await connectScheduled(scheduler, clock, routed ? "gateway" : "viewer", server, {
      zstd,
      ...(routed ? {} : { onViewerReplyFrame }),
    });
    const first = routed
      ? await connectScheduled(scheduler, clock, "viewer", { ...server, local: "gateway", next: () => last.rpc }, {
          zstd,
          onViewerReplyFrame,
        })
      : last;
    ref.first = first;

    const hop = routed ? route : undefined;
    let settled = false;
    let bigRes: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;
    let smallRes: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;
    let activeRes: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;

    const runAll = async () => {
      const [b, s, a] = await Promise.all([
        first.rpc.read(
          { tag: "usage.activity", selector: { thread: { backend: "codex", threadId: "owner-large" }, window: { from: 1, to: 1000 } } },
          30_000,
          abort.signal,
          hop,
        ),
        first.rpc.read(
          { tag: "usage.activity", selector: { thread: { backend: "codex", threadId: "owner-small" }, window: { from: 1, to: 1000 } } },
          30_000,
          new AbortController().signal,
          hop,
        ),
        first.rpc.read(activeQuery, 30_000, new AbortController().signal, hop),
      ]);
      bigRes = b;
      smallRes = s;
      activeRes = a;
      settled = true;
    };

    const donePromise = runAll();
    await drainSchedulerUntil(scheduler, () => settled, 2500);
    await donePromise;

    // Universal invariant 1: every Lane 2 wire frame stays <= 256 KiB.
    for (const frame of [...first.frames, ...last.frames]) {
      expect(frame.payload.length).toBeLessThanOrEqual(256 * 1024);
    }

    // Universal invariant 2: without destructive faults (including clock jumps),
    // every concurrent read matches the owner oracle identically.
    if (fault === "none" || fault === "clock_jump") {
      expect(bigRes).toEqual({ ok: true, value: { items: [], report: largeReport } });
      expect(smallRes).toEqual({ ok: true, value: { items: [], report: smallReport } });
      expect(activeRes).toEqual({ ok: true, value: { turnId: "active-turn" } });
    } else {
      // Under a destructive fault, bigRes must either complete with the exact oracle
      // (if it finished before the fault landed) or fail cleanly with the expected wire error.
      if (bigRes!.ok) {
        expect(bigRes!.value).toEqual({ items: [], report: largeReport });
      } else if (fault === "cancel") {
        expect(bigRes!.error.code).toBe(E.ERR_CANCELLED);
      } else if (fault === "revoke_policy" || fault === "narrow_grant") {
        expect(bigRes!.error.code).toBe(E.ERR_SCOPE_DENIED);
      } else if (fault === "disconnect") {
        expect(bigRes!.error.code).toBe(E.ERR_PEER_DISCONNECTED);
      }
    }

    first.close();
    if (routed) last.close();
  } finally {
    clock.restore();
  }
}

it("DST: interleaved direct and routed chunked reads obey oracle, frame bounds, and fault semantics under arbitrary scheduling", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.boolean(),
      fc.boolean(),
      fc.constantFrom<FaultKind>("none", "cancel", "revoke_policy", "narrow_grant", "disconnect", "clock_jump"),
      fc.integer({ min: 1, max: 3 }),
      fc.integer({ min: -60_000, max: 60_000 }),
      checkConcurrentReads,
    ),
    { numRuns: dstRunCount(6) },
  );
});

it("a wall-clock jump does not spend the deadline of a read queued at the gateway", async () => {
  // Shrunk from seed 1707856275, path "4:4:5". Delivery is in order, except that
  // task 15, a gateway->owner write, lands after task 21. The next forwarded read
  // waits behind that write when the clock jumps 29,998 ms of its 30,000 ms budget.
  const late = 15;
  const order = Array.from({ length: 1000 }, (_, index) => index + 1).filter(task => task !== late);
  order.splice(order.indexOf(21) + 1, 0, late);
  await checkConcurrentReads(fc.schedulerFor(order), true, true, "clock_jump", 2, 29_998);
});

it.each([
  { routed: false, wallDelta: 60_000 },
  { routed: false, wallDelta: -60_000 },
  { routed: true, wallDelta: 60_000 },
  { routed: true, wallDelta: -60_000 },
])("a wall-clock jump during admission does not expire a command (routed $routed, $wallDelta ms)", async ({ routed, wallDelta }) => {
  const clock = createSimulatedClock();
  onTestFinished(() => clock.restore());
  const scheduler = fc.sample(fc.scheduler(), 1)[0]!;
  const rows = new Map<string, StoredCommand>();
  const store: CommandReceiptStore = {
    transaction: run => run(),
    read: key => rows.get(key),
    readLegacy: () => undefined,
    writeLegacy() { throw new Error("unused"); },
    snapshot: () => ({ epoch: 1n, seq: 1n }),
    advance: () => ({ epoch: 1n, seq: 2n }),
    write: (key, row) => { rows.set(key, row); },
    pruneExpired: () => undefined,
  };
  const threadRename = vi.fn(async () => ({ state: "completed" as const, outcome: "completed" as const }));
  const owner = new DomainDispatcher("owner", store, {} as OwnerQueries, { threadRename } as unknown as OwnerCommands);
  const dispatch = owner.dispatch.bind(owner);
  owner.dispatch = (request, context) => {
    // Dispatch yields to hash the payload, then checks the caller's deadline.
    const pending = dispatch(request, context);
    clock.jump(wallDelta);
    return pending;
  };
  const server: DomainServer = { ...createOwnerServer({}).server, owner };
  const last = await connectScheduled(scheduler, clock, routed ? "gateway" : "viewer", server);
  const first = routed
    ? await connectScheduled(scheduler, clock, "viewer", { ...server, local: "gateway", next: () => last.rpc })
    : last;

  const command: Dispatch = {
    tag: "thread.rename", owner: "owner", requestId: "rename-1", target: { backend: "codex", threadId: "t" },
    createdAtMs: BigInt(clock.now()), typedInput: { title: "New" }, payloadHash: new Uint8Array(32),
  };
  command.payloadHash = await commandHash(command, cbor.encodeCbor);
  let done = false;
  const reply = first.rpc.dispatch(command, 30_000, new AbortController().signal, routed ? route : undefined)
    .finally(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done, 500);
  expect(await reply).toMatchObject({ ok: true, value: { state: "completed", outcome: "completed" } });
  expect(threadRename).toHaveBeenCalledOnce();
});

it("scaling probe: oversized domain.read encodes full payload once (O(1) encodes) and chunks linearly across n, 2n, 4n (direct and routed)", async () => {
  const clock = createSimulatedClock();
  onTestFinished(() => clock.restore());

  for (const routed of [false, true]) {
    const counts: Array<{
      n: number; streamFrames: number; maxFrameBytes: number;
      cborThrows: number; streamedEncodes: number; nativeEncodes: number;
    }> = [];
    for (const n of [700, 1400, 2800]) {
      const report = makeReport(n);
      const { server } = createOwnerServer({
        usageActivity: async () => ({ items: [], report }),
      });
      const scheduler = fc.sample(fc.scheduler(), 1)[0]!;
      const last = await connectScheduled(scheduler, clock, routed ? "gateway" : "viewer", server, { zstd: false });
      const first = routed
        ? await connectScheduled(scheduler, clock, "viewer", { ...server, local: "gateway", next: () => last.rpc }, { zstd: false })
        : last;

      let cborThrows = 0;
      const origEncode = cbor.encodeCbor;
      const encodeCborSpy = vi.spyOn(cbor, "encodeCbor").mockImplementation((value) => {
        try {
          return origEncode(value);
        } catch (error) {
          if (error instanceof cbor.CborSizeError) cborThrows++;
          throw error;
        }
      });
      const streamedEncodeSpy = vi.spyOn(cbor, "encodeStreamedCbor");
      const encodeNativeSpy = vi.spyOn(nativeRpc, "encodeNativeResponse");

      let done = false;
      let res: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;
      const p = first.rpc.read(usageQuery(n), 30_000, new AbortController().signal, routed ? route : undefined).then(r => {
        res = r;
        done = true;
      });
      await drainSchedulerUntil(scheduler, () => done, 4000);
      await p;
      const streamedEncodes = streamedEncodeSpy.mock.calls.length;
      const nativeEncodes = encodeNativeSpy.mock.calls.length;
      encodeCborSpy.mockRestore();
      streamedEncodeSpy.mockRestore();
      encodeNativeSpy.mockRestore();

      expect(res).toEqual({ ok: true, value: { items: [], report } });
      const streamFrames = first.frames.filter(f => f.frameType === 5);
      const maxFrameBytes = Math.max(...first.frames.map(f => f.payload.length));
      counts.push({ n, streamFrames: streamFrames.length, maxFrameBytes, cborThrows, streamedEncodes, nativeEncodes });
      first.close();
      if (routed) last.close();
    }

    // Strictly <= 256 KiB per frame, O(1) full-payload encodes (1 on owner, 0 on
    // gateway hops via relayed wire-byte passthrough), ZERO wasted 256 KiB throws,
    // and linear chunk growth from n -> 2n -> 4n.
    for (const row of counts) {
      expect(row.maxFrameBytes).toBeLessThanOrEqual(256 * 1024);
      expect(row.streamFrames).toBeGreaterThanOrEqual(2);
      expect(row.cborThrows).toBe(0);
      expect(row.streamedEncodes).toBe(1);
      expect(row.nativeEncodes).toBe(1);
    }
    const [c1, c2, c4] = counts;
    expect(c2.streamFrames).toBeLessThanOrEqual(c1.streamFrames * 2 + 1);
    expect(c4.streamFrames).toBeLessThanOrEqual(c2.streamFrames * 2 + 1);
  }
});

it("exact 256 KiB and 240 KiB chunk boundaries round-trip without off-by-one failures", async () => {
  const clock = createSimulatedClock();
  onTestFinished(() => clock.restore());
  const scheduler = fc.sample(fc.scheduler(), 1)[0]!;
  let currentText = "";
  const { server } = createOwnerServer({
    usageAnalysis: async () => ({
      inputTokens: 1n,
      outputTokens: 2n,
      costMicros: 3n,
      report: {
        analysis: currentText,
        model: "gpt-6.3-astra",
        entries: 1,
        characters: currentText.length,
        hasEarlierHistory: false,
        truncated: false,
      },
    }),
  });
  const link = await connectScheduled(scheduler, clock, "viewer", server, { zstd: false });

  // Probe exact payload sizes crossing both the 240 KiB chunk size and 256 KiB single-frame limit.
  const query: DomainRead = {
    tag: "usage.analysis",
    selector: { backend: "codex", threadId: "t", options: { model: "gpt-6.3-astra", entryLimit: 10, characterLimit: 300_000 } },
  };
  for (const len of [240 * 1024 - 50, 240 * 1024, 262_144 - 90, 262_144 - 80, 262_144 - 70, 262_144 - 60, 262_144 - 50, 262_144]) {
    currentText = "x".repeat(len);
    let done = false;
    let res: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;
    const p = link.rpc.read(query, 30_000, new AbortController().signal).then(r => {
      res = r;
      done = true;
    });
    await drainSchedulerUntil(scheduler, () => done, 1000);
    await p;
    expect(res).toMatchObject({ ok: true, value: { report: { analysis: currentText } } });
  }
  for (const frame of link.frames) {
    expect(frame.payload.length).toBeLessThanOrEqual(256 * 1024);
  }
  link.close();
});

it("revocation mid-stream discards queued chunks via abortReply before sending ERR_SCOPE_DENIED", async () => {
  const clock = createSimulatedClock();
  onTestFinished(() => clock.restore());
  const scheduler = fc.sample(fc.scheduler(), 1)[0]!;
  const report = makeReport(2000); // ~5+ chunks
  const { server, policy } = createOwnerServer({
    usageActivity: async () => ({ items: [], report }),
  });

  // Revoke policy at chunk 1's recheck (authCall 4 = after chunk 0 has been enqueued).
  let authCalls = 0;
  const origAuth = server.authenticate.bind(server);
  server.authenticate = (session, hop, call) => {
    authCalls++;
    if (authCalls === 4) policy.grants = 0n;
    return origAuth(session, hop, call);
  };

  const link = await connectScheduled(scheduler, clock, "viewer", server, { zstd: false });
  const abortSpy = vi.spyOn(link.receiving, "abortReply");

  let done = false;
  let res: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;
  const p = link.rpc.read(usageQuery(1), 30_000, new AbortController().signal).then(r => {
    res = r;
    done = true;
  });

  await drainSchedulerUntil(scheduler, () => done, 2000);
  await p;

  expect(res).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(abortSpy).toHaveBeenCalledWith(1, E.ERR_SCOPE_DENIED);
  // Only chunk 0 was written before revocation; chunks 1..N never left the owner.
  expect(link.frames.filter(f => f.frameType === 5)).toHaveLength(1);
  link.close();
});

it("Session.sendStream wakes immediately when an in-flight RPC write is aborted via abortReply", async () => {
  const clock = createSimulatedClock();
  onTestFinished(() => clock.restore());
  const scheduler = fc.sample(fc.scheduler(), 1)[0]!;
  let settledBeforeAbort = false;
  let settledBeforeUnpause = false;
  let streamSendError: unknown;
  const holder: { link?: ScheduledLink } = {};
  const { server } = createOwnerServer({
    usageActivity: async () => {
      const activeLink = holder.link!;
      // Hold outbound writes so sendStream pops from mux and blocks in-flight on port.write.
      activeLink.pauseDelivery(true);
      let settled = false;
      const sendPromise = activeLink.receiving.sendStream({
        lane: 2, streamId: 1, flags: 0, frameType: 5, payload: fields(0, Uint8Array.of(1, 2, 3)),
      }).then(
        () => { settled = true; },
        (error: unknown) => { settled = true; streamSendError = error; },
      );
      await Promise.resolve();
      await Promise.resolve();
      settledBeforeAbort = settled;

      // Abort the running RPC while outbound delivery is still paused.
      // Only sendStream's rpc.task.signal lifetime listener can wake sendPromise before unpausing.
      activeLink.receiving.abortReply(1, E.ERR_SCOPE_DENIED);
      await sendPromise;
      settledBeforeUnpause = settled;

      activeLink.pauseDelivery(false);
      return { items: [], report: makeReport(1) };
    },
  });
  const link = await connectScheduled(scheduler, clock, "viewer", server, { zstd: false });
  holder.link = link;
  let done = false;
  let res: Awaited<ReturnType<DomainCommandRpc["read"]>> | undefined;
  const p = link.rpc.read(usageQuery(1), 5_000, new AbortController().signal).then(r => {
    res = r;
    done = true;
  });
  await drainSchedulerUntil(scheduler, () => done, 500);
  await p;
  expect(settledBeforeAbort).toBe(false);
  expect(settledBeforeUnpause).toBe(true);
  expect(streamSendError).toBeInstanceOf(Error);
  expect((streamSendError as Error).message).toContain("PWF3 stream interrupted");
  expect(res).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  link.close();
});
