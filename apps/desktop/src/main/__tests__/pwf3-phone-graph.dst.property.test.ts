import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { readHistory, transcriptItems, turnDispatch, tuple } from "../../../../../packages/federation/relay/viewer";
import { thread } from "./helpers/connect-topology";
import { phoneGraph, requestId } from "./helpers/phone-graph";
import { dstRunCount } from "./helpers/dst-kit";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const operation = fc.oneof(
  fc.constant({ kind: "read" as const }),
  fc.constant({ kind: "send" as const }),
  fc.constant({ kind: "replay" as const }),
  fc.record({ kind: fc.constant("grant" as const), allowed: fc.boolean() }),
);

it("shipping phone agrees with an independent owner oracle across scheduled admissions, grants and replay", async () => {
  // Owner adapters and their isolated storage are created once, outside the
  // generated sweep. Every invocation (including shrinks) gets a fresh oracle,
  // effect log, receipt namespace, phone transport and scheduler. This models
  // ordering, not elapsed-time deadlines: no fake timers or generated time jumps.
  const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)));
  expect(vi.isFakeTimers()).toBe(false);
  g.phone.close();
  await g.drained();
  const owner = g.owners[0]!;
  let cases = 0;
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(operation, { minLength: 3, maxLength: 8, size: "max" }),
    async (scheduler, operations) => {
      cases++;
      const expected = new Set<string>();
      owner.submitted.length = 0;
      owner.receipts.clear();
      g.reads.clear();
      let next = 100;
      g.scheduleWith(scheduler);
      owner.grants.set(g.gateway.id, 7);
      g.refresh();
      const phone = await g.dial();
      let allowed = true;
      let last: { id: string; params: ReturnType<typeof tuple>; text: string } | undefined;
      try {
        for (const op of operations) {
          if (op.kind === "grant") {
            allowed = op.allowed;
            owner.grants.set(g.gateway.id, allowed ? 7 : 3);
            g.refresh();
          } else if (op.kind === "read") {
            owner.state.text = "oracle " + next;
            const page = await g.settle(readHistory(phone.viewer, { ...thread, remote: owner.id }));
            expect(transcriptItems(page.get(1)).map(row => row.get(3))).toEqual([owner.state.text]);
          } else {
            // Replays only refer to requests that this case actually submitted.
            if (op.kind === "replay" && !last) continue;
            if (op.kind === "send") {
              const id = requestId(++next), text = "effect " + next;
              last = { id, text, params: await turnDispatch(owner.id, tuple(thread.id, thread.backend), id, 1, text) };
            }
            // Concurrent same-ID requests cross real gateway/owner awaits.
            // The scheduler may finish either admission or answer first.
            const result = Promise.allSettled([
              phone.viewer.read("command.dispatch", last!.params, owner.id),
              phone.viewer.read("command.dispatch", last!.params, owner.id),
            ]);
            const outcomes = await g.settle(result);
            if (!allowed) {
              expect(outcomes).toEqual([
                { status: "rejected", reason: expect.objectContaining({ code: E.ERR_SCOPE_DENIED }) },
                { status: "rejected", reason: expect.objectContaining({ code: E.ERR_SCOPE_DENIED }) },
              ]);
            } else {
              expect(outcomes.every(outcome => outcome.status === "fulfilled")).toBe(true);
              const [receipt, repeated] = outcomes.map(outcome => outcome.status === "fulfilled" ? outcome.value : undefined);
              expect(repeated).toEqual(receipt);
              expected.add(last!.text);
              expect(await g.settle(phone.viewer.read("command.receipt",
                tuple("turn.start", owner.id, last!.id, tuple(thread.id, thread.backend)), owner.id))).toEqual(receipt);
            }
          }
          expect(owner.submitted).toEqual([...expected]);
          expect(g.owners[1]!.submitted).toEqual([]);
          expect(g.reads.get(g.owners[1]!.id) ?? 0).toBe(0);
        }
      } finally {
        phone.close();
        // Flush real Promise continuations before giving the next case its scheduler.
        await g.drained();
        await g.until(() => g.links.every(hop => hop.client.idle && hop.server.idle));
      }
      expect(g.listeners(phone)).toEqual([0, 0, 0, 0]);
    }), {
    numRuns: dstRunCount(3),
    examples: [
      [fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)), [
        { kind: "grant", allowed: false }, { kind: "send" }, { kind: "grant", allowed: true },
      ]],
      [fc.schedulerFor(Array.from({ length: 1000 }, (_, n) => n + 1)), [
        { kind: "send" }, { kind: "replay" }, { kind: "read" },
      ]],
    ],
  });
  expect(cases).toBe(dstRunCount(3));
  if (process.env.MBT_RUNS) process.stdout.write("PWR1047_ORACLE_CASES=" + cases + "\n");
}, 60000);
