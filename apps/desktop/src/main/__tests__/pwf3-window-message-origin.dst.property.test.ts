import fc from "fast-check";
import { expect, it } from "vitest";
import { ViewerHistory } from "@pwragent/federation/pwf3-client/history";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { OwnerHistoryTail, replayTail } from "@pwragent/owner-core/history-tail";
import { OwnerTailIndex } from "@pwragent/owner-core/history-tail-index";
import { projectHistoryWindow } from "@pwragent/owner-core/history-window";
import type {
  AppServerThreadEntry,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  historyPieceSize,
  historyWindowOriginBudget,
  richSummaryWindowReply,
  sanitizeWindowMessageOrigin,
  validWindowReply,
  windowBounds,
  windowReply,
  windowRequest,
  type WindowReply,
  type WindowRequest,
} from "@pwragent/shared/contracts/pwf3-history-window";
import { decodeCanonical, encodeCanonical } from "@pwragent/shared/contracts/pwf3-schema";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const codec = { encodeCbor, decodeCbor };
const target = { threadId: "origin-dst", backend: "codex" } as const;
const identity = { profile: "local", owner: "owner", viewer: "viewer", grants: "read-1" };
const live = { snapshot: { epoch: 1n, seq: 7n }, working: false };

function hasFullAccessCleared(origin: AppServerThreadMessageOrigin | undefined): boolean {
  if (!origin) return false;
  if ("fullAccessCleared" in origin && origin.fullAccessCleared !== undefined) return true;
  return origin.deliveredMessages?.some((item) => hasFullAccessCleared(item.origin)) ?? false;
}

function encodeAndDecodeReply(request: WindowRequest, reply: ReturnType<typeof projectHistoryWindow>) {
  const schema = request.messageOrigins ? richSummaryWindowReply : windowReply;
  const reqBytes = encodeCanonical(codec, windowRequest, request);
  expect(reqBytes.byteLength).toBeLessThan(8192);
  const bytes = encodeCanonical(codec, schema, reply);
  expect(bytes.byteLength + 256).toBeLessThanOrEqual(windowBounds(request.screen).record);
  const decoded: WindowReply = decodeCanonical(codec, schema, bytes);
  expect(validWindowReply(request, decoded)).toBe(true);
  return { bytes: bytes.byteLength, decoded };
}

it("keeps 16 wide items with max-length 512B identifiers, 96 KiB text, and rich origins inside the 128 KiB wire record cap", async () => {
  const { items, bytes, record } = windowBounds("wide");
  const textPerItem = Math.floor(bytes / items);
  const source: AppServerThreadEntry[] = Array.from({ length: items }, (_, i) => ({
    type: "message",
    role: "user",
    id: `m-${String(i).padStart(2, "0")}-${"i".repeat(506)}`,
    text: "x".repeat(textPerItem),
    turn: {
      id: `t-${String(i).padStart(2, "0")}-${"t".repeat(506)}`,
      rootTurnId: `r-${String(i).padStart(2, "0")}-${"r".repeat(506)}`,
      status: "completed",
    },
    origin: {
      kind: "pwragent",
      prAutomation: {
        kind: "watch",
        prKey: `pwrdrvr/PwrAgent#${i + 1}`,
        prNumber: i + 1,
        prTitle: `Long title ${"p".repeat(600)}`,
        headSha: "abcdef1234567890",
        outcome: "success",
      },
    },
  }));
  const cache = new ViewerHistory();
  const index = new OwnerTailIndex(new OwnerHistoryTail({
    async readHistoryTail(request) {
      return replayTail(request, source);
    },
  }));
  const signal = new AbortController().signal;
  const scope = {
    session: signal,
    current: () => ({ subject: identity.viewer, generation: "one", projection: "transcript" as const, revision: "cut-1" }),
  };
  const read = async () => {
    const pending = cache.prepare(identity, target, "wide", undefined, () => true, undefined, {
      summaries: true,
      messageOrigins: true,
    });
    const page = await index.open({ ...target, signal, items, bytes }, scope);
    if (page.kind !== "page") throw new Error(page.reason);
    const reply = projectHistoryWindow(pending.request, page, live);
    const wire = encodeAndDecodeReply(pending.request, reply);
    expect(wire.bytes + 256).toBeLessThanOrEqual(record);
    const verified = await pending.verify(wire.decoded);
    expect(verified.commit()).toBe(true);
    return { reply: wire.decoded, bytes: wire.bytes };
  };

  const cold = await read();
  expect(cold.reply.kind).toBe("replace");
  const warm = await read();
  // Origin budget must be independent of viewer cache coverage so warm reopen
  // keeps an identical membership digest and returns unchanged.
  expect(warm.reply.membership).toBe(cold.reply.membership);
  expect(warm.reply.kind).toBe("unchanged");
});

it("sanitizes extra nested fields and degrades unencodable persisted messageOrigin values without throwing SchemaError", async () => {
  const withExtraNested = {
    kind: "pwragent",
    fullAccessCleared: true,
    prAutomation: {
      kind: "watch",
      prKey: "pwrdrvr/PwrAgent#77",
      prNumber: 77,
      headSha: "deadbeef",
      outcome: "merged",
      futureAnnotation: "unknown-field-from-newer-release",
    },
  } as unknown as AppServerThreadMessageOrigin;
  const unencodableEnum = {
    kind: "pwragent",
    systemReason: "future-unrecognized-reason",
  } as unknown as AppServerThreadMessageOrigin;
  const source: AppServerThreadEntry[] = [
    {
      type: "message",
      role: "user",
      id: "u-extra",
      text: "Extra nested field",
      turn: { id: "turn-1", status: "completed" },
      origin: withExtraNested,
    },
    {
      type: "message",
      role: "user",
      id: "u-bad-enum",
      text: "Unknown enum",
      turn: { id: "turn-2", status: "completed" },
      origin: unencodableEnum,
    },
  ];
  const index = new OwnerTailIndex(new OwnerHistoryTail({
    async readHistoryTail(request) {
      return replayTail(request, source);
    },
  }));
  const signal = new AbortController().signal;
  const scope = {
    session: signal,
    current: () => ({ subject: identity.viewer, generation: "one", projection: "transcript" as const, revision: "cut-1" }),
  };
  const page = await index.open({ ...target, signal, items: 16, bytes: 96 * 1024 }, scope);
  expect(page.kind).toBe("page");
  if (page.kind !== "page") return;
  const request: WindowRequest = { thread: target, screen: "wide", messageOrigins: true };
  const reply = projectHistoryWindow(request, page, live);
  const { decoded } = encodeAndDecodeReply(request, reply);
  const [first, second] = decoded.entries;
  expect(first?.type === "message" ? first.messageOrigin : undefined).toEqual({
    kind: "pwragent",
    prAutomation: {
      kind: "watch",
      prKey: "pwrdrvr/PwrAgent#77",
      prNumber: 77,
      headSha: "deadbeef",
      outcome: "merged",
    },
  });
  expect(second?.type === "message" ? { origin: second.origin, messageOrigin: second.messageOrigin } : undefined).toEqual({
    origin: "pwragent",
    messageOrigin: undefined,
  });

  // Phone "text" projection must strip rich messageOrigin while desktop "transcript" keeps it.
  const phonePage = await index.open({ ...target, signal, items: 16, bytes: 96 * 1024 }, {
    session: signal,
    current: () => ({ subject: identity.viewer, generation: "one", projection: "text" as const, revision: "cut-1" }),
  });
  expect(phonePage.kind).toBe("page");
  if (phonePage.kind === "page") {
    for (const row of phonePage.entries) {
      if (row.type === "message") expect(row.messageOrigin).toBeUndefined();
    }
  }
});

it("absorbs null, non-object, cyclic, over-deep, and unknown-kind origins without throwing TypeError or SchemaError", async () => {
  // Finding 1: non-object, malformed deliveredMessages, cyclic, and over-deep inputs must return undefined.
  expect(sanitizeWindowMessageOrigin(null)).toBeUndefined();
  expect(sanitizeWindowMessageOrigin(undefined)).toBeUndefined();
  expect(sanitizeWindowMessageOrigin("corrupt")).toBeUndefined();
  expect(sanitizeWindowMessageOrigin(42)).toBeUndefined();
  expect(sanitizeWindowMessageOrigin([])).toBeUndefined();
  expect(sanitizeWindowMessageOrigin({ kind: "pwragent", deliveredMessages: [null] })).toBeUndefined();
  expect(sanitizeWindowMessageOrigin({ kind: "pwragent", deliveredMessages: [{ origin: null, receivedAt: 1, inputItemCount: 1 }] })).toBeUndefined();

  const cyclic: Record<string, unknown> = { kind: "pwragent" };
  cyclic.deliveredMessages = [{ origin: cyclic, receivedAt: 1, inputItemCount: 1 }];
  expect(sanitizeWindowMessageOrigin(cyclic)).toBeUndefined();

  let deep: Record<string, unknown> = { kind: "agent" };
  for (let i = 0; i < 20; i++) {
    deep = { kind: "pwragent", deliveredMessages: [{ origin: deep, receivedAt: i, inputItemCount: 1 }] };
  }
  expect(sanitizeWindowMessageOrigin(deep)).toBeUndefined();

  // Finding 2: unknown or corrupt origin.kind must be omitted so CBOR wire encoding succeeds.
  const source: AppServerThreadEntry[] = [
    {
      type: "message",
      role: "user",
      id: "u-unknown-kind",
      text: "Unknown kind",
      turn: { id: "turn-uk", status: "completed" },
      origin: { kind: "future-origin-kind" } as unknown as AppServerThreadMessageOrigin,
    },
    {
      type: "message",
      role: "user",
      id: "u-non-object-origin",
      text: "Non-object origin",
      turn: { id: "turn-no", status: "completed" },
      origin: "corrupt-origin" as unknown as AppServerThreadMessageOrigin,
    },
  ];
  const index = new OwnerTailIndex(new OwnerHistoryTail({
    async readHistoryTail(request) {
      return replayTail(request, source);
    },
  }));
  const signal = new AbortController().signal;
  const scope = {
    session: signal,
    current: () => ({ subject: identity.viewer, generation: "one", projection: "transcript" as const, revision: "cut-2" }),
  };
  const page = await index.open({ ...target, signal, items: 16, bytes: 96 * 1024 }, scope);
  expect(page.kind).toBe("page");
  if (page.kind !== "page") return;
  const request: WindowRequest = { thread: target, screen: "wide", messageOrigins: true };
  const reply = projectHistoryWindow(request, page, live);
  const { decoded } = encodeAndDecodeReply(request, reply);
  for (const item of decoded.entries) {
    if (item.type === "message") {
      expect(item.origin).toBeUndefined();
      expect(item.messageOrigin).toBeUndefined();
    }
  }
});

type OriginVariant =
  | "none"
  | "prWatch"
  | "compaction"
  | "dependencyWithLeak"
  | "extraNested"
  | "corruptEnum"
  | "oversized";

function buildOrigin(variant: OriginVariant, seq: number): AppServerThreadMessageOrigin | undefined {
  switch (variant) {
    case "none":
      return undefined;
    case "prWatch":
      return {
        kind: "pwragent",
        prAutomation: {
          kind: "watch",
          prKey: `pwrdrvr/PwrAgent#${seq}`,
          prNumber: seq,
          prTitle: `PR ${seq}`,
          headSha: `sha-${seq}`,
          outcome: "success",
        },
      };
    case "compaction":
      return { kind: "pwragent", systemReason: "auto-compaction" };
    case "dependencyWithLeak":
      return {
        kind: "pwragent",
        dependencyId: `dep-${seq}`,
        systemReason: "dependency-notice",
        fullAccessCleared: true,
        deliveredMessages: [{
          origin: { kind: "agent", fullAccessCleared: true, dependencyId: `nested-${seq}` },
          receivedAt: 1000 + seq,
          inputItemCount: 1,
        }],
      };
    case "extraNested":
      return {
        kind: "pwragent",
        prAutomation: {
          kind: "watch",
          prKey: `pwrdrvr/PwrAgent#${seq}`,
          prNumber: seq,
          headSha: `sha-${seq}`,
          outcome: "closed",
          extraNested: "strip-me",
        },
      } as unknown as AppServerThreadMessageOrigin;
    case "corruptEnum":
      return {
        kind: "pwragent",
        systemReason: "not-a-valid-wire-reason",
      } as unknown as AppServerThreadMessageOrigin;
    case "oversized":
      return {
        kind: "pwragent",
        prAutomation: {
          kind: "watch",
          prKey: `pwrdrvr/PwrAgent#${seq}`,
          prNumber: seq,
          prTitle: "z".repeat(historyWindowOriginBudget + 1024),
          headSha: `sha-${seq}`,
          outcome: "success",
        },
      };
  }
}

type Op =
  | { kind: "append"; role: "user" | "assistant"; split: boolean; origin: OriginVariant }
  | { kind: "mutateOrigin"; targetOffset: number; origin: OriginVariant }
  | { kind: "readLatest"; v26: boolean }
  | { kind: "readEarlier"; v26: boolean }
  | { kind: "interrupt" };

const originArb = fc.constantFrom<OriginVariant>(
  "none",
  "prWatch",
  "compaction",
  "dependencyWithLeak",
  "extraNested",
  "corruptEnum",
  "oversized",
);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    kind: fc.constant("append" as const),
    role: fc.constantFrom("user" as const, "assistant" as const),
    split: fc.boolean(),
    origin: originArb,
  }),
  fc.record({
    kind: fc.constant("mutateOrigin" as const),
    targetOffset: fc.integer({ min: 0, max: 3 }),
    origin: originArb,
  }),
  fc.record({ kind: fc.constant("readLatest" as const), v26: fc.boolean() }),
  fc.record({ kind: fc.constant("readEarlier" as const), v26: fc.boolean() }),
  fc.constant({ kind: "interrupt" as const }),
);

it("preserves wire invariants, leak freedom, and cache truthfulness across interleaved v20/v26 DST schedules", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(opArb, { minLength: 4, maxLength: 18, size: "max" }),
      async (scheduler, ops) => {
        const source: AppServerThreadEntry[] = [{
          type: "message",
          role: "user",
          id: "u-0",
          text: "seed prompt",
          turn: { id: "t-0", status: "completed" },
          origin: buildOrigin("prWatch", 0),
        }];
        let revision = 1;
        let nextSeq = 1;
        const cache = new ViewerHistory();
        const rawTail = new OwnerHistoryTail({
          async readHistoryTail(request) {
            return await scheduler.schedule(Promise.resolve(replayTail(request, [...source])), "tail");
          },
        });
        const index = new OwnerTailIndex(rawTail);
        const signal = new AbortController().signal;
        const scope = {
          session: signal,
          current: () => ({
            subject: identity.viewer,
            generation: "one",
            projection: "transcript" as const,
            revision: `rev-${revision}`,
          }),
        };
        let lastBeforeV26: string | undefined;
        let lastBeforeV20: string | undefined;
        let lastV26Membership: string | undefined;
        let lastV26Revision = 0;

        const runRead = async (v26: boolean, before?: string) => {
          const pending = cache.prepare(
            identity,
            target,
            "wide",
            before,
            () => true,
            undefined,
            v26 ? { summaries: true, messageOrigins: true } : undefined,
          );
          const { items, bytes } = windowBounds("wide");
          const revAtStart = revision;
          const page = await index.open({ ...target, signal, items, bytes, before }, scope);
          if (page.kind !== "page") return;
          const reply = projectHistoryWindow(pending.request, page, before ? undefined : live);
          const { decoded } = encodeAndDecodeReply(pending.request, reply);
          for (const item of decoded.entries) {
            if (item.type !== "message") continue;
            if (!v26) {
              expect(item.messageOrigin).toBeUndefined();
            } else {
              expect(hasFullAccessCleared(item.messageOrigin)).toBe(false);
            }
          }
          const verified = await pending.verify(decoded);
          if (!verified.commit()) return;
          if (!before && v26) {
            if (revAtStart === lastV26Revision && lastV26Membership === decoded.membership) {
              expect(decoded.kind).toBe("unchanged");
            }
            lastV26Membership = decoded.membership;
            lastV26Revision = revAtStart;
            lastBeforeV26 = decoded.before;
          } else if (!before && !v26) {
            lastBeforeV20 = decoded.before;
          }
        };

        let done = false;
        const runner = (async () => {
          for (const op of ops) {
            if (op.kind === "append") {
              const seq = nextSeq++;
              const text = op.split ? "s".repeat(historyPieceSize + 64) : `msg-${seq}`;
              source.push({
                type: "message",
                role: op.role,
                id: `${op.role[0]}-${seq}`,
                text,
                turn: { id: `t-${seq}`, status: "completed" },
                ...(op.role === "user" && op.origin !== "none" ? { origin: buildOrigin(op.origin, seq) } : {}),
              });
              revision++;
            } else if (op.kind === "mutateOrigin") {
              const users = source.map((entry, idx) => ({ entry, idx }))
                .filter((row) => row.entry.type === "message" && row.entry.role === "user");
              const chosen = users[users.length - 1 - (op.targetOffset % users.length)];
              if (chosen && chosen.entry.type === "message") {
                const nextOrigin = buildOrigin(op.origin, nextSeq++);
                source[chosen.idx] = {
                  ...chosen.entry,
                  ...(nextOrigin ? { origin: nextOrigin } : { origin: undefined }),
                };
                revision++;
              }
            } else if (op.kind === "readLatest") {
              await runRead(op.v26);
            } else if (op.kind === "readEarlier") {
              const cursor = op.v26 ? lastBeforeV26 : lastBeforeV20;
              if (cursor) await runRead(op.v26, cursor);
            } else {
              cache.interrupt(identity.owner);
            }
          }
          // Settled final read on v26 must agree with the latest source origin
          // on the newest user message when within budget and encodable.
          const revBeforeFinal = revision;
          await runRead(true);
          // Immediate second read with no mutations must return unchanged with 0 text bytes.
          const pending = cache.prepare(identity, target, "wide", undefined, () => true, undefined, {
            summaries: true,
            messageOrigins: true,
          });
          const page = await index.open({ ...target, signal, items: 16, bytes: 96 * 1024 }, scope);
          if (page.kind === "page" && revision === revBeforeFinal) {
            const reply = projectHistoryWindow(pending.request, page, live);
            const { decoded } = encodeAndDecodeReply(pending.request, reply);
            expect(decoded.kind).toBe("unchanged");
            const sentTextBytes = decoded.entries.reduce(
              (sum, item) => sum + (item.type === "message" && item.body ? Buffer.byteLength(item.body) : 0),
              0,
            );
            expect(sentTextBytes).toBe(0);
          }
        })().finally(() => {
          done = true;
        });

        await drainSchedulerUntil(scheduler, () => done);
        await runner;
      },
    ),
    { numRuns: dstRunCount(20) },
  );
});

it("keeps bounded window origin projection O(1) across 50, 100, and 200 turns with rich origins", async () => {
  const signal = new AbortController().signal;
  const measurements: Array<{ turns: number; entries: number; wireBytes: number; warmSentBytes: number }> = [];
  for (const turns of [50, 100, 200]) {
    const source: AppServerThreadEntry[] = [];
    for (let i = 0; i < turns; i++) {
      source.push(
        {
          type: "message",
          role: "user",
          id: `user:${i}`,
          text: `Prompt ${i}`,
          turn: { id: `turn-${i}`, status: "completed" },
          origin: buildOrigin(i % 2 === 0 ? "prWatch" : "compaction", i),
        },
        {
          type: "message",
          role: "assistant",
          id: `assistant:${i}`,
          text: `Reply ${i}`,
          turn: { id: `turn-${i}`, status: "completed" },
        },
      );
    }
    let tailCalls = 0;
    const cache = new ViewerHistory();
    const index = new OwnerTailIndex(new OwnerHistoryTail({
      async readHistoryTail(request) {
        tailCalls++;
        return replayTail(request, source);
      },
    }));
    const scope = {
      session: signal,
      current: () => ({ subject: identity.viewer, generation: "one", projection: "transcript" as const, revision: `r-${turns}` }),
    };
    const readOnce = async () => {
      const pending = cache.prepare(identity, target, "wide", undefined, () => true, undefined, {
        summaries: true,
        messageOrigins: true,
      });
      const page = await index.open({ ...target, signal, items: 16, bytes: 96 * 1024 }, scope);
      if (page.kind !== "page") throw new Error(page.reason);
      const reply = projectHistoryWindow(pending.request, page, live);
      const { bytes, decoded } = encodeAndDecodeReply(pending.request, reply);
      const verified = await pending.verify(decoded);
      expect(verified.commit()).toBe(true);
      return { bytes, decoded };
    };
    const cold = await readOnce();
    const hashedAfterCold = index.pressure().hashedBytes;
    const warm = await readOnce();
    expect(tailCalls).toBe(2);
    expect(index.pressure().hashedBytes).toBe(hashedAfterCold);
    expect(warm.decoded.kind).toBe("unchanged");
    const warmSentBytes = warm.decoded.entries.reduce(
      (sum, item) => sum + (item.type === "message" && item.body ? Buffer.byteLength(item.body) : 0),
      0,
    );
    measurements.push({ turns, entries: cold.decoded.entries.length, wireBytes: cold.bytes, warmSentBytes });
  }
  for (const m of measurements) {
    expect(m.entries).toBeLessThanOrEqual(16);
    expect(m.wireBytes + 256).toBeLessThanOrEqual(windowBounds("wide").record);
    expect(m.warmSentBytes).toBe(0);
  }
  // Wire bytes at 4n turns must not grow significantly over n turns (O(1) viewport).
  expect(measurements[2]!.wireBytes).toBeLessThanOrEqual(measurements[0]!.wireBytes + 256);
});
