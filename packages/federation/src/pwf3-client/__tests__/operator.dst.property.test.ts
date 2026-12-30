import fc from "fast-check";
import { expect, it } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { commandSchemas, type InboxWireItem, type Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { bindDecision, decideOperator, type DecisionAttempt, type OperatorDecision } from "../operator";

const owner = "owner";
const target = { owner, operatorAction: "decide", thread: { backend: "codex", threadId: "thread" }, itemKind: "request" } as const;
const snapshot = { epoch: 1n, seq: 2n };
const completed = {
  owner, target, requestId: "request", tag: "operator.respond", payloadHash: new Uint8Array(32),
  state: "completed", outcome: "completed", acceptedAtMs: 1n, updatedAtMs: 2n, expiresAtMs: 3n, snapshot,
  result: { kind: "decide", value: { outcome: "answered" } },
} as const;

it("binds the wire result to the decision target and terminal outcome", () => {
  const encode = (receipt: Extract<Receipt, { tag: "operator.respond" }>) => encodeValue(commandSchemas("operator.respond").receipt, receipt);
  expect(() => encode(completed)).not.toThrow();
  expect(() => encode({ ...completed, result: { kind: "markSeen", value: {} } })).toThrow();
  expect(() => encode({ ...completed, target: { owner, operatorAction: "dismiss" } })).toThrow();
  expect(() => encode({ ...completed, outcome: "failed" })).toThrow();
  expect(() => encode({ ...completed, result: { kind: "decide", value: { refused: "denied" } } })).toThrow();
});

const item: InboxWireItem = {
  key: "approval", backend: "codex", threadId: "thread", kind: "approval", title: "Approve", openedAtMs: 1, label: "Approval",
};
const answer = { key: item.key, digest: new Uint8Array(32), choice: "allow" };
const refuse = (code: E) => Object.assign(new Error(), { code });

it("never resubmits an unanswered check across link loss, a wrong receipt or a change of identity", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("lost", "otherPhone", "otherRoute", "old", "wrong", "pending", "ok"),
    { minLength: 1, maxLength: 18 }), async steps => {
    const attempt: DecisionAttempt = { id: completed.requestId, at: 1 };
    const calls: string[] = [];
    const expected: string[] = [];
    let first: OperatorDecision | undefined;
    for (const step of ["lost", ...steps, "ok"]) {
      const matches = !["otherPhone", "otherRoute", "old"].includes(step);
      expect(bindDecision(attempt, step === "otherPhone" ? "new" : "phone", step === "otherRoute" ? undefined : owner, step !== "old")).toBe(matches);
      if (!matches) continue;
      expected.push(expected.length ? "receipt" : "submit");
      const result = decideOperator({
        peer: owner,
        async command(request) {
          calls.push("submit");
          first = request;
          throw new Error("reply lost after owner action");
        },
        async receipt(key): Promise<Receipt> {
          calls.push("receipt");
          if (step === "lost") throw new Error("disconnected");
          if (key.requestId !== first?.requestId) throw new Error("wrong identity");
          const known = { ...completed, payloadHash: first.payloadHash };
          if (step === "wrong") return { ...known, requestId: "other" };
          if (step === "pending") return { ...known, state: "dispatching", outcome: undefined, result: undefined };
          return known;
        },
      }, attempt, item, answer, refuse);
      if (step === "ok") expect(await result).toEqual({ outcome: "answered" });
      else if (step === "wrong") await expect(result).rejects.toMatchObject({ code: E.ERR_PROTOCOL_VIOLATION });
      else await expect(result).rejects.toThrow();
      expect(calls).toEqual(expected);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});
