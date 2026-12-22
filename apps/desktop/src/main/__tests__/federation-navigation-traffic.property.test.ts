import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type { FederationTelemetryNavigationCounts } from "@pwragent/shared/contracts/federation-tools";
import { FederationEnvelopeDiagnostics } from "../federation/federation-envelope-diagnostics";
import {
  navigationTrafficFrame,
  summarizeNavigationTraffic,
  type NavigationTrafficFrame,
} from "../federation/federation-navigation-traffic";
import { FederationTrafficHistory } from "../federation/federation-traffic-capture";

const METHOD = "backend.getNavigationQueryPage";
const NOW = 10_000;
const INSTANCES = ["node-m4", "node-m5", "node-m2"];
const alias = (id: string) => `peer-${INSTANCES.indexOf(id)}`;
const row = (threadId: string) => ({ row: { ref: { backend: "codex", threadId }, title: "private title" } });
type Params = Record<string, unknown>;
type Result = Record<string, unknown> | { error: string };

/** One process: a shared diagnostics correlator and the always-on history. */
class Process {
  readonly history = new FederationTrafficHistory();
  private readonly diagnostics = new FederationEnvelopeDiagnostics(() => NOW);
  constructor(readonly instanceId: string) {}
  frame(direction: "sent" | "received", peerId: string, envelope: FederationProtocolEnvelope, byteCount: number) {
    this.diagnostics.observe(envelope);
    this.history.record(direction, {
      byteCount, messageKind: "envelope", ...this.diagnostics.describe(envelope), peerId,
    }, NOW);
  }
  summary(peerId?: string) {
    return this.history.summarize(NOW + 1, {
      peerId, limit: 50, localInstanceId: this.instanceId, peerAlias: alias,
    }).navigation!;
  }
}

let nextId = 0;
function request(source: string, target: string, params: Params): FederationProtocolEnvelope {
  return { kind: "request", id: `private-request-${nextId++}`, sourceInstanceId: source, targetInstanceId: target,
    protocolVersion: 1, createdAt: NOW, method: METHOD, params };
}
function answer(to: FederationProtocolEnvelope, result: Result): FederationProtocolEnvelope {
  const base = { id: `private-reply-${nextId++}`, requestId: to.id, sourceInstanceId: to.targetInstanceId!,
    targetInstanceId: to.sourceInstanceId, protocolVersion: 1, createdAt: NOW };
  return "error" in result
    ? { ...base, kind: "error", error: { code: String(result.error), message: "private message" } }
    : { ...base, kind: "response", result };
}
/** A viewer's read of an owner: the request leaves, its answer arrives. */
function viewerRead(viewer: Process, owner: string, params: Params, result: Result, bytes = [100, 1_000]) {
  const sent = request(viewer.instanceId, owner, params);
  viewer.frame("sent", owner, sent, bytes[0]!);
  viewer.frame("received", owner, answer(sent, result), bytes[1]!);
}
function assertContentFree(value: unknown) {
  const json = JSON.stringify(value);
  for (const secret of ["node-m", "private", "codex"]) expect(json).not.toContain(secret);
  expect(json).not.toMatch(/[0-9a-f]{12}/);
}

const lens = { protocol: 2, consumer: "main-sidebar", readReason: "refresh", inventory: "owner",
  query: { kind: "lens", lens: "inbox", roots: "unpinned" }, pageSize: 10,
  diagnostic: { trigger: "turn/completed", cause: "turn" }, ownerPageBase: "private-token-1" };

describe("recentTraffic60s.navigation", () => {
  it("accounts every physical read by query, trigger, page and reply shape", () => {
    const viewer = new Process("node-m5");
    // Three reads of the same page from the same base: the second repeats a
    // read whose new rows were discarded, the third one that changed nothing.
    viewerRead(viewer, "node-m4", lens, { ownerPagePatch: { token: "private-token-2", base: "private-token-1" },
      entries: [row("private-a"), row("private-b")], complete: true }, [120, 900]);
    viewerRead(viewer, "node-m4", lens, { ownerPagePatch: { token: "private-token-2", base: "private-token-1" },
      entries: [], complete: true }, [120, 200]);
    viewerRead(viewer, "node-m4", lens, { unchanged: true, entries: [], complete: true }, [120, 80]);
    viewerRead(viewer, "node-m4", { ...lens, cursor: "private-cursor", ownerPageBase: undefined },
      { entries: [row("private-c"), row("private-d"), row("private-e")], complete: true }, [130, 1_500]);
    viewerRead(viewer, "node-m4", { protocol: 2, consumer: "main-sidebar", readReason: "demand",
      query: { kind: "directory-index" } }, { error: "timeout" }, [90, 60]);

    const navigation = viewer.summary();
    expect(navigation).toMatchObject({ requests: 5, requestWireBytes: 580, replies: 5, replyWireBytes: 2_740,
      rows: 5, full: 1, delta: 1, emptyDelta: 1, unchanged: 1, rangeUnchanged: 0, errors: 1,
      duplicateRefreshes: 1, staleRetries: 1, truncated: false });
    expect(navigation.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ peer: "peer-0", role: "outbound", route: "local", query: "lens",
        trigger: "turn/completed", page: "first", requests: 3, delta: 1, emptyDelta: 1, unchanged: 1, rows: 2,
        duplicateRefreshes: 1, staleRetries: 1 }),
      expect.objectContaining({ query: "lens", trigger: "turn/completed", page: "continuation", requests: 1,
        full: 1, rows: 3 }),
      expect.objectContaining({ query: "directory-index", trigger: "demand", requests: 1, errors: 1 }),
    ]));
    assertContentFree(navigation);
  });

  it("attributes served and relayed reads to the hop that carried them", () => {
    const owner = new Process("node-m4");
    const served = request("node-m5", "node-m4", lens);
    owner.frame("received", "node-m5", served, 120);
    owner.frame("sent", "node-m5", answer(served, { unchanged: true, entries: [] }), 70);
    // The gateway forwards a viewer's read of another owner.
    const relayed = request("node-m5", "node-m2", { ...lens, query: { kind: "exact", identities: [] } });
    owner.frame("received", "node-m5", relayed, 110);
    owner.frame("sent", "node-m2", relayed, 110);
    const reply = answer(relayed, { entries: [row("private-a")], complete: true });
    owner.frame("received", "node-m2", reply, 400);
    owner.frame("sent", "node-m5", reply, 400);

    const navigation = owner.summary();
    expect(navigation.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ peer: "peer-1", role: "inbound", route: "local", query: "lens", requests: 1,
        unchanged: 1, replyWireBytes: 70 }),
      expect.objectContaining({ peer: "peer-1", role: "inbound", route: "relay", query: "exact", requests: 1,
        full: 1, rows: 1 }),
      expect.objectContaining({ peer: "peer-2", role: "outbound", route: "relay", query: "exact", requests: 1,
        full: 1, rows: 1 }),
    ]));
    expect(navigation.requests).toBe(3);
    expect(owner.summary("node-m2")).toMatchObject({ requests: 1, groups: [expect.objectContaining({ peer: "peer-2" })] });
    assertContentFree(navigation);
  });

  it("is absent for callers without an alias and for windows without navigation", () => {
    const viewer = new Process("node-m5");
    viewerRead(viewer, "node-m4", lens, { unchanged: true, entries: [] });
    expect(viewer.history.summarize(NOW + 1)).not.toHaveProperty("navigation");
    const quiet = new FederationTrafficHistory();
    quiet.record("sent", { peerId: "node-m4", method: "backend.event", envelopeKind: "notification" }, NOW);
    expect(quiet.summarize(NOW + 1, { peerAlias: alias })).not.toHaveProperty("navigation");
  });

  it("bounds groups and keeps every read in the totals", () => {
    const frames = Array.from({ length: 600 }, (_, index) => navigationTrafficFrame("sent", {
      method: METHOD, envelopeKind: "request", requestId: `r${index}`, peerId: `p${index}`,
      navigationQuery: "lens", navigationReadReason: "refresh",
    }, 10)!);
    const summary = summarizeNavigationTraffic(frames, { peerAlias: (id) => id, limit: 10_000 })!;
    expect(summary.requests).toBe(600);
    expect(summary.groups.length).toBeLessThanOrEqual(257);
    expect(summary.groups.reduce((total, group) => total + group.requests, 0)).toBe(600);
    expect(summary.groups).toContainEqual(expect.objectContaining({ peer: "other", query: "other", requests: 344 }));
  });
});

type Reply = "full" | "delta" | "emptyDelta" | "unchanged" | "rangeUnchanged" | "errors";
const REPLY_FIELDS: Record<Reply, Record<string, string>> = {
  full: { navigationReply: "full", navigationRows: "2" },
  delta: { navigationReply: "delta", navigationRows: "1" },
  emptyDelta: { navigationReply: "delta", navigationRows: "0" },
  unchanged: { navigationReply: "unchanged", navigationRows: "0" },
  rangeUnchanged: { navigationReply: "range-unchanged", navigationRows: "0" },
  errors: {},
};
const step = fc.oneof(
  fc.record({ kind: fc.constant("request" as const), peer: fc.integer({ min: 0, max: 1 }),
    question: fc.integer({ min: 0, max: 2 }), continuation: fc.boolean() }),
  fc.record({ kind: fc.constant("reply" as const), pick: fc.nat(),
    reply: fc.constantFrom<Reply>("full", "delta", "emptyDelta", "unchanged", "rangeUnchanged", "errors") }),
);

describe("navigation read classification", () => {
  it("counts each read once and names a repeat by the answer it repeated", () => {
    fc.assert(fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
      const frames: NavigationTrafficFrame[] = [];
      const pending: { peer: string; id: string; question: string }[] = [];
      // Oracle: the last thing known about each peer's question when it is asked again.
      const known = new Map<string, Reply | "pending">();
      const expected: FederationTelemetryNavigationCounts = { requests: 0, requestWireBytes: 0, replies: 0,
        replyWireBytes: 0, rows: 0, full: 0, delta: 0, emptyDelta: 0, unchanged: 0, rangeUnchanged: 0, errors: 0,
        duplicateRefreshes: 0, staleRetries: 0 };
      for (const [index, item] of steps.entries()) {
        if (item.kind === "request") {
          const peer = `secret-peer-${item.peer}`;
          const id = `secret-request-${index}`;
          const fields = { method: METHOD, envelopeKind: "request", requestId: id, peerId: peer,
            navigationQuery: "lens", navigationReadFingerprint: `secret-question-${item.question}-${item.continuation}`,
            navigationCursor: String(item.continuation) };
          frames.push(navigationTrafficFrame("sent", fields, 10)!);
          const question = `${peer}:${item.question}:${item.continuation}`;
          const previous = known.get(question);
          if (previous === "full" || previous === "delta") expected.staleRetries += 1;
          else if (previous !== undefined && previous !== "errors") expected.duplicateRefreshes += 1;
          known.set(question, "pending");
          pending.push({ peer, id, question });
          expected.requests += 1;
          expected.requestWireBytes += 10;
          continue;
        }
        if (!pending.length) continue;
        const [answered] = pending.splice(item.pick % pending.length, 1);
        const fields = { method: METHOD, envelopeKind: item.reply === "errors" ? "error" : "response",
          requestId: answered!.id, peerId: answered!.peer, navigationReadFingerprint: "secret-q",
          ...REPLY_FIELDS[item.reply] };
        frames.push(navigationTrafficFrame("received", fields, 100)!);
        known.set(answered!.question, item.reply);
        expected.replies += 1;
        expected.replyWireBytes += 100;
        expected[item.reply] += 1;
        expected.rows += Number(REPLY_FIELDS[item.reply].navigationRows ?? 0);
      }
      const summary = summarizeNavigationTraffic(frames, { peerAlias: (id) => id.replace("secret-", ""), limit: 50 });
      if (!expected.requests) {
        expect(summary).toBeUndefined();
        return;
      }
      const { groups, truncated, ...totals } = summary!;
      expect(totals).toEqual(expected);
      expect(truncated).toBe(false);
      const summed = { ...expected };
      for (const key of Object.keys(summed) as (keyof typeof summed)[]) summed[key] = 0;
      for (const group of groups) for (const key of Object.keys(summed) as (keyof typeof summed)[]) summed[key] += group[key];
      expect(summed).toEqual(expected);
      expect(JSON.stringify(summary)).not.toContain("secret-");
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });
});

// Real envelopes through the transport's diagnostics: a repeat is the same
// read the viewer sent before, including its page size, anchor and range.
type Read = { query: number; consumer: number; cursor: number; base: number; pageSize: number; anchor: number;
  range: number; reply: Reply };
const readArb = fc.record({ query: fc.nat(1), consumer: fc.nat(1), cursor: fc.nat(1), base: fc.nat(2),
  pageSize: fc.nat(1), anchor: fc.nat(1), range: fc.nat(1),
  reply: fc.constantFrom<Reply>("full", "delta", "emptyDelta", "unchanged", "rangeUnchanged", "errors") });
const readParams = (read: Read): Params => ({ protocol: 2, inventory: "owner", readReason: "refresh",
  consumer: ["main-sidebar", "star-map"][read.consumer],
  query: read.query ? { kind: "exact", identities: [{ backend: "codex", threadId: "private-a" }] } : { kind: "directory-index" },
  pageSize: [10, 100][read.pageSize],
  ...(read.cursor ? { cursor: "private-cursor" } : {}),
  ...(read.base ? { completeBaselineRevision: `private-revision-${read.base}`, ownerPageBase: `private-token-${read.base}` } : {}),
  ...(read.anchor ? { anchor: { kind: "thread", ref: { backend: "codex", threadId: "private-anchor" } } } : {}),
  ...(read.range ? { retainedRange: { start: 0, end: 20 } } : {}) });
const readResult = (reply: Reply): Result => reply === "errors" ? { error: "timeout" }
  : reply === "unchanged" ? { unchanged: true, entries: [] }
    : reply === "rangeUnchanged" ? { rangeUnchanged: true, entries: [] }
      : reply === "full" ? { entries: [row("private-a")], complete: true }
        : { ownerPagePatch: { token: "private-next", base: "private-token-1" },
          entries: reply === "delta" ? [row("private-a")] : [], complete: true };

describe("navigation read classification through real envelopes", () => {
  // Shrunk counterexample: a rebuild that keeps the loaded range asks for a
  // different page than the first read, and is not a retry of it.
  it("does not count a retained-range rebuild as a stale retry", () => {
    const viewer = new Process("node-m5");
    const first: Read = { query: 1, consumer: 0, cursor: 1, base: 2, pageSize: 0, anchor: 0, range: 0, reply: "full" };
    for (const read of [first, { ...first, range: 1 }, { ...first, pageSize: 1 }, { ...first, anchor: 1 }]) {
      viewerRead(viewer, "node-m4", readParams(read), readResult(read.reply));
    }
    expect(viewer.summary()).toMatchObject({ requests: 4, staleRetries: 0, duplicateRefreshes: 0 });
    viewerRead(viewer, "node-m4", readParams(first), readResult("unchanged"));
    expect(viewer.summary()).toMatchObject({ requests: 5, staleRetries: 1 });
  });

  it("names a repeat only when the viewer sent the same read", () => {
    fc.assert(fc.property(fc.array(readArb, { minLength: 1, maxLength: 12 }), (reads) => {
      const viewer = new Process("node-m5");
      const known = new Map<string, Reply>();
      let duplicateRefreshes = 0;
      let staleRetries = 0;
      for (const read of reads) {
        const { reply, ...sent } = read;
        const key = JSON.stringify(sent);
        const previous = known.get(key);
        if (previous === "full" || previous === "delta") staleRetries++;
        else if (previous !== undefined && previous !== "errors") duplicateRefreshes++;
        known.set(key, reply);
        viewerRead(viewer, "node-m4", readParams(read), readResult(reply));
      }
      const summary = viewer.summary();
      expect({ requests: summary.requests, duplicateRefreshes: summary.duplicateRefreshes,
        staleRetries: summary.staleRetries }).toEqual({ requests: reads.length, duplicateRefreshes, staleRetries });
      assertContentFree(summary);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
  });
});
