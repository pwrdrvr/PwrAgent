import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import type { NavigationReconciliationDiagnostic } from "@pwragent/shared/navigation-reconciliation-diagnostics";
import { NavigationListingDiagnostics } from "../../renderer/src/lib/navigation-listing-diagnostics";
import { ListingDiagnostics } from "../diagnostics/listing-diagnostics";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount, SimulatedEnvelopeQueue } from "./helpers/dst-kit";

const ownerEvidence = { producer: "owner-reconcile", reason: "row-delta", provider: "all", localOnly: false,
  gap: true, proof: "none", proofKeys: 0 } as const;

function remoteNotice(reconciliationDiagnostic?: NavigationReconciliationDiagnostic): AgentEvent {
  return { backend: "codex", federationTarget: { scope: "remote", instanceId: "synthetic-peer" },
    notification: { method: "navigation/invalidated", params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD,
      ...(reconciliationDiagnostic ? { reconciliationDiagnostic } : {}) } } };
}

function diagnostic(event: AgentEvent): unknown {
  return event.notification.method === "navigation/invalidated" ? event.notification.params?.reconciliationDiagnostic : undefined;
}

it.each(["viewer-pins", "owner-local", "receiver-fallback"] as const)("does not attribute a remote notice to %s", (kind) => {
  const receiver = new ListingDiagnostics();
  receiver.setEnabled(true);
  const notice = "1111111111111111";
  const evidence = kind === "viewer-pins" ? { producer: "viewer-pins", reason: "pin-recovery" } as const
    : kind === "owner-local" ? { localOnly: true } : { producer: "unattributed", reason: "unknown" } as const;
  const event = remoteNotice({ ...ownerEvidence, ...evidence, notice });
  const received = diagnostic(receiver.receiveReconciliation(event));
  expect(received).toMatchObject({ producer: "unattributed", reason: "unknown", notice: expect.not.stringMatching(notice) });
  expect(receiver.snapshot().events.at(-1)?.reconciliation).toEqual(received);
  receiver.setEnabled(false);
  expect(diagnostic(receiver.receiveReconciliation(event))).toBeUndefined();
});

it("does not copy uninstrumented notices while recording is off", () => {
  const receiver = new ListingDiagnostics();
  const event = remoteNotice();
  const read = vi.fn(() => "synthetic-path");
  Object.defineProperty(event.notification.params, "directoryKey", { enumerable: true, get: read });
  expect(receiver.receiveReconciliation(event)).toBe(event);
  expect(read).not.toHaveBeenCalled();
});

it("keeps attribution and recording boundaries across delayed or replayed remote notices", async () => {
  const deliveries = fc.array(fc.record({ delivery: fc.constantFrom("take", "duplicate", "drop"), pick: fc.nat(31) }), { minLength: 3, maxLength: 12 });
  await fc.assert(fc.asyncProperty(fc.scheduler(), deliveries, async (scheduler, operations) => {
    const clock = createSimulatedClock();
    const owner = new ListingDiagnostics(clock.now);
    const receiver = new ListingDiagnostics(clock.now);
    const renderer = new NavigationListingDiagnostics();
    const transit = new SimulatedEnvelopeQueue<{ event: AgentEvent; notice?: string }>();
    owner.setEnabled(true);
    receiver.setEnabled(true);
    renderer.setEnabled(true);
    let mainEnabled = true;
    let rendererEnabled = true;
    const expectedMain: unknown[] = [];
    const expectedRenderer: unknown[] = [];
    const scheduled: Promise<void>[] = [];
    try {
      for (let index = 0; index < 12; index++) {
        const kind = index % 3;
        const published = kind !== 2 ? owner.publishReconciliation(kind === 0 ? ownerEvidence : {
          ...ownerEvidence, producer: "viewer-pins", reason: "pin-recovery", localOnly: true,
        }) : undefined;
        transit.enqueue({ event: remoteNotice(published), notice: kind === 0 ? published?.notice : undefined });
      }
      for (const { delivery, pick } of operations) {
        if (delivery === "drop") {
          transit.drop(pick);
          continue;
        }
        const envelope = delivery === "take" ? transit.take(pick) : transit.peek(pick);
        if (!envelope) continue;
        scheduled.push(scheduler.schedule(Promise.resolve(), "main receives notice").then(async () => {
          clock.advance(1);
          const record = diagnostic(receiver.receiveReconciliation(envelope.event));
          if (envelope.notice) expect(record).toMatchObject({ notice: envelope.notice, producer: "owner-reconcile" });
          else if (mainEnabled) expect(record).toMatchObject({ producer: "unattributed", reason: "unknown" });
          else expect(record).toBeUndefined();
          if (mainEnabled) expectedMain.push(record);
          await scheduler.schedule(Promise.resolve(), "renderer receives notice");
          renderer.record({ phase: "invalidate", view: 1, effect: 1, reconciliation: record });
          if (rendererEnabled) expectedRenderer.push(record);
        }));
      }
      scheduled.push(scheduler.schedule(Promise.resolve(), "restart main capture").then(() => {
        receiver.setEnabled(false);
        expectedMain.length = 0;
        mainEnabled = false;
      }).then(async () => {
        await scheduler.schedule(Promise.resolve(), "enable main capture");
        receiver.setEnabled(true);
        mainEnabled = true;
      }));
      scheduled.push(scheduler.schedule(Promise.resolve(), "restart renderer capture").then(() => {
        renderer.setEnabled(false);
        expectedRenderer.length = 0;
        rendererEnabled = false;
      }).then(async () => {
        await scheduler.schedule(Promise.resolve(), "enable renderer capture");
        renderer.setEnabled(true);
        rendererEnabled = true;
      }));
      let done = false;
      const complete = Promise.allSettled(scheduled).then((results) => { done = true; return results; });
      await drainSchedulerUntil(scheduler, () => done);
      for (const result of await complete) if (result.status === "rejected") throw result.reason;
      expect(receiver.snapshot().events.map(({ reconciliation }) => reconciliation)).toEqual(expectedMain);
      expect(renderer.snapshot().events.map(({ reconciliation }) => reconciliation)).toEqual(expectedRenderer);
    } finally { clock.restore(); }
  }), { numRuns: dstRunCount(5) });
});
