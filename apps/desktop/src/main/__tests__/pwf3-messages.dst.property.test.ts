import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import fc from "fast-check";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { deliverCommand, prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import { messageCommand, messageDecision } from "@pwragent/federation/pwf3-client/messages";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CoreFeature as F, Pwf3PeerRole as Role, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { authorizePwf3Operation, turnCommand, type Receipt, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const target = { threadId: "same", backend: "codex" };
const key = { owner: "A", target, requestId: "r", createdAtMs: 8n };
const join = messageCommand(key, { input: "hello" }, { kind: "join" });
const resource = (n: number): ResourceRef => ({
  transferId: "asset-" + n, owner: "A", lifetime: 45n, length: 1n, digest: new Uint8Array(32).fill(n),
  name: "img.png", mediaType: "image/png", purpose: "turnInput",
});

it("requires native join support or a genuine paired ingress plus every resource grant", () => {
  for (const ingress of [false, true]) for (const supports of [false, true]) for (const version of [11, 12]) {
    const support = { coreFeatureBits: F.CORE_NATIVE | (supports ? F.CORE_JOIN_RUNNING : 0n),
      profiles: new Map([[2, 2], [13, version]]), authenticatedConnectIngress: ingress };
    for (const attached of [false, true]) {
      const wire = encodeValue(turnCommand.dispatch, { ...join, typedInput: {
        ...join.typedInput, ...(attached && { resources: [resource(1)] }),
      } });
      for (let flags = 0; flags < 16; flags++) {
        const grants = BigInt((flags & 7) | (flags & 8 ? 512 : 0));
        const allowed = (flags & 7) === 7 && (ingress ? version === 12 && !attached : supports && (!attached || flags === 15));
        const result = authorizePwf3Operation(ingress ? Role.client : Role.dual, support, grants, "command.dispatch", wire);
        expect(result === undefined, JSON.stringify([ingress, supports, version, attached, flags])).toBe(allowed);
      }
    }
  }
});

it("never presents a missing, refused, unconfirmed or only reserved turn as sent", () => {
  const base = { ...key, tag: "turn.start", acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 3n,
    snapshot: { epoch: 1n, seq: 1n }, payloadHash: new Uint8Array(32) } as const;
  for (const state of ["accepted", "dispatching", "dispatched", "completed", "uncertain"] as const) {
    for (const hasId of [false, true]) for (const queued of [false, true]) {
      const details = { ...base, state, ...(hasId && { result: { turnId: "active" } }), ...(queued && { queueEntryId: "q" }) };
      if (state === "completed") {
        for (const outcome of ["completed", "failed", "cancelled"] as const) {
          expect(messageDecision({ ...details, outcome }).kind).toBe(outcome);
        }
      } else {
        expect(messageDecision(details).kind).toBe(state === "dispatched" && hasId ? "sent"
          : state === "accepted" && queued ? "queued" : "unknown");
      }
    }
  }
});

it("binds a populated fallback to the first target through a lost answer, rewind and route cut", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), fc.boolean(), async (s, expire, corrupt, changed) => {
    const body = { input: "original" };
    const mutable = { ...key, target: { ...target } };
    const followUp = { displayText: "later", text: ["second"], fastMode: false, reasoningEffort: "high" };
    const input = messageCommand(mutable, body, { kind: "steer", expectedTurnId: "first", fallback: "queue", followUp, delivery: "next" });
    body.input = "new";
    mutable.target.threadId = "another";
    followUp.text[0] = "third";
    const pending = prepareCommand(input);
    input.typedInput.followUp!.fastMode = true;
    const request = await pending;
    const step = (name: string) => s.schedule(Promise.resolve(), name);
    let sends = 0, reads = 0, generation = 1, ended = false, done = false;
    const events = [step("replace").then(() => { if (changed) generation++; }), step("rewind").then(() => { ended = true; })];
    let observed = false;
    const run = deliverCommand(request, {
      async dispatch(command) {
        sends++;
        expect(command).toMatchObject({ ...key, tag: "turn.steer", typedInput: { input: "original", expectedTurnId: "first",
          delivery: "next", fallback: "queue", followUp: { text: ["second"], fastMode: false, reasoningEffort: "high" } } });
        await step("accepted, answer lost");
        return { ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true } };
      },
      async receipt(lookup) {
        reads++;
        const route = generation;
        await step("read");
        expect(lookup).toEqual({ tag: "turn.steer", owner: "A", requestId: "r", target });
        if (expire || route !== generation) return { ok: false, error: { code: E.ERR_RESOURCE_NOT_FOUND, retryable: false } };
        const value: Receipt = { ...lookup, tag: "turn.steer", target, state: "dispatched", queueEntryId: "q",
          acceptedAtMs: 9n, updatedAtMs: 11n, expiresAtMs: 555n, result: { turnId: "first" },
          snapshot: { epoch: 1n, seq: 1n }, payloadHash: corrupt ? new Uint8Array(32) : request.payloadHash };
        observed = !corrupt;
        return { ok: true, value };
      },
    }, { kind: "deadline", long: false, signal: new AbortController().signal, remaining: () => 500, pause: () => step("backoff") });
    const finished = Promise.all([run, ...events]).finally(() => { done = true; });
    void finished.catch(() => {});
    await drainSchedulerUntil(s, () => done);
    await finished;
    const answer = await run;
    expect(answer.ok).toBe(observed);
    if (!answer.ok) expect(answer.uncertain).toBe(true);
    expect([sends, reads, ended]).toEqual([1, 1, true]);
  }), { numRuns: dstRunCount(8) });
});

it.each([[4, 1], [8, 1], [16, 1], [4, 2], [4, 4], [8, 2], [16, 4]])(
  "visits only %i new messages with %i attachments apiece, independent of old receipts", async (sends, count) => {
    let writes = 0, reads = 0, encoded = 0;
    const records = new Map<string, Receipt>();
    for (const old of [0, 1024]) {
      records.clear();
      for (let i = 0; i < old; i++) records.set("old-" + i, { ...key, tag: "turn.start", state: "accepted", queueEntryId: "q",
        payloadHash: new Uint8Array(32), acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 9n, snapshot: { epoch: 1n, seq: 1n } });
      writes = reads = encoded = 0;
      for (let index = 0; index < sends; index++) {
        const refs = Array.from({ length: count }, (_, n) => resource(n));
        const call = await prepareCommand(messageCommand({ ...key, requestId: "r" + index },
          { input: "hello", resources: refs }, { kind: "join" }));
        const attached = refs.map(r => tuple(r.transferId, r.digest, r.length, r.name, r.mediaType, r.owner, r.lifetime, r.purpose));
        const bytes = encodeCbor(tuple("turn.start", "A", undefined, undefined, undefined, tuple("same", "codex"),
          tuple("hello", attached, "queue").set(25, true)));
        const digest = createHash("sha256").update(bytes).digest();
        expect(Buffer.from(call.payloadHash)).toEqual(digest);
        const result = await deliverCommand(call, {
          async dispatch(request) {
            writes++;
            encoded += encodeCbor(encodeValue(turnCommand.dispatch, call)).length;
            records.set(request.requestId, { ...key, requestId: request.requestId, tag: "turn.start", state: "dispatched",
              payloadHash: digest, result: { turnId: "first" }, acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 9n, snapshot: { epoch: 1n, seq: 1n } });
            return { ok: false, error: { code: E.ERR_PEER_DISCONNECTED, retryable: true } };
          },
          async receipt(request) {
            reads++;
            return { ok: true, value: records.get(request.requestId)! };
          },
        }, { kind: "deadline", long: false, signal: new AbortController().signal, remaining: () => 500, pause: async () => {} });
        expect(result.ok).toBe(true);
      }
      expect([writes, reads]).toEqual([sends, sends]);
      expect(encoded).toBeLessThanOrEqual(sends * (128 + count * 95));
    }
  });
