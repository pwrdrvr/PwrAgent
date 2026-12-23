import fc from "fast-check";
import { expect, it } from "vitest";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { OpenRequests } from "../federation/pwf3-envelope";

const base = { protocolVersion: 1, sourceInstanceId: "viewer", targetInstanceId: "owner" };
const step = fc.oneof(
  fc.record({ op: fc.constant("request" as const), id: fc.nat(5), limit: fc.option(fc.integer({ min: 0, max: 90 }), { nil: undefined }),
    skew: fc.integer({ min: -1e9, max: 1e9 }) }),
  fc.record({ op: fc.constantFrom("response" as const, "error" as const), id: fc.nat(5) }),
  fc.record({ op: fc.constant("wait" as const), seconds: fc.integer({ min: 0, max: 40 }) }),
);

it("is active exactly while some request has neither a reply nor an expired limit, whatever the peer's clock", () => {
  fc.assert(fc.property(fc.array(step, { maxLength: 40 }), steps => {
    let now = 0;
    const open = new OpenRequests(() => now);
    const model = new Map<number, number>();
    for (const item of steps) {
      if (item.op === "wait") now += item.seconds * 1000;
      else if (item.op === "request") {
        const createdAt = now + item.skew;
        open.track({ ...base, kind: "request", id: "r" + item.id, method: "any", params: {}, createdAt,
          ...(item.limit !== undefined && { deadlineAt: createdAt + item.limit * 1000 }) });
        model.set(item.id, now + (item.limit ?? 60) * 1000);
      } else {
        open.track({ ...base, kind: item.op, id: "reply", createdAt: now, requestId: "r" + item.id,
          ...(item.op === "error" ? { error: { code: "internal", message: "" } } : { result: null }) } as FederationProtocolEnvelope);
        model.delete(item.id);
      }
      expect(open.active).toBe([...model.values()].some(expires => expires > now));
    }
  }), { numRuns: 100 });
});
