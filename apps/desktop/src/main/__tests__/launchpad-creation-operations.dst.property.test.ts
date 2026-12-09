import fc from "fast-check";
import { expect, it } from "vitest";
import { LaunchpadCreationOperations, LaunchpadCreationCancelledError } from "../app-server/launchpad-creation-operations";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const request = { operationId: "same-delivery", directoryKey: "repo" };
const receipt = { backend: "codex", threadId: "created", executionMode: "default", workMode: "local" } as const;
const retentionMs = 24 * 60 * 60 * 1000;

it("replays an accepted launch after a forward wall-clock correction", async () => {
  const clock = createSimulatedClock();
  const operations = new LaunchpadCreationOperations(() => 0);
  let launches = 0;
  const launch = async () => { launches++; return receipt; };
  try {
    await operations.run(request, "peer", async (operation) => {
      operation.commit();
      return launch();
    });
    clock.jump(retentionMs + 1);
    expect(operations.manage({ action: "cancel", operationId: request.operationId }, "peer").cancellationAccepted).toBe(false);
    await expect(operations.run(request, "peer", launch)).resolves.toEqual(receipt);
    expect(launches).toBe(1);
  } finally { clock.restore(); }
});

it("expires receipts and cancellation tombstones by elapsed time even after a backwards clock correction", async () => {
  const clock = createSimulatedClock();
  let elapsed = 0;
  const operations = new LaunchpadCreationOperations(() => elapsed);
  const read = (operationId: string) => operations.manage({ action: "read", operationId }, "peer").operation;
  try {
    await operations.run(request, "peer", async () => receipt);
    operations.manage({ action: "cancel", operationId: "overtaken" }, "peer");
    clock.jump(-retentionMs);
    elapsed = retentionMs;
    expect(read(request.operationId)?.result).toEqual(receipt);
    elapsed++;
    expect(read(request.operationId)).toBeUndefined();
    await expect(operations.run({ ...request, operationId: "overtaken" }, "peer", async () => receipt)).resolves.toEqual(receipt);
  } finally { clock.restore(); }
});

it("expires receipts in completion order and refreshed tombstones in cancellation order", async () => {
  let elapsed = 0;
  const operations = new LaunchpadCreationOperations(() => elapsed);
  const delay = Promise.withResolvers<typeof receipt>();
  const read = (operationId: string) => operations.manage({ action: "read", operationId }, "peer").operation;
  const cancel = (operationId: string) => operations.manage({ action: "cancel", operationId }, "peer");
  const slow = operations.run(request, "peer", () => delay.promise);
  cancel("refreshed-tombstone");
  elapsed++;
  await operations.run({ ...request, operationId: "fast" }, "peer", async () => receipt);
  cancel("older-tombstone");
  elapsed++;
  cancel("refreshed-tombstone");
  delay.resolve(receipt);
  await slow;

  elapsed += retentionMs;
  expect(read("fast")).toBeUndefined();
  expect(read(request.operationId)?.result).toEqual(receipt);
  await expect(operations.run({ ...request, operationId: "older-tombstone" }, "peer", async () => receipt)).resolves.toEqual(receipt);
  await expect(operations.run({ ...request, operationId: "refreshed-tombstone" }, "peer", async () => receipt))
    .rejects.toBeInstanceOf(LaunchpadCreationCancelledError);
});

it("preserves one owner outcome when duplicate deliveries, cancel and clock corrections interleave", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, moveClockForward) => {
    const clock = createSimulatedClock();
    const operations = new LaunchpadCreationOperations(() => 0);
    let firstDispatch = false;
    let cancelSawDispatch: boolean | undefined;
    let launches = 0;
    let done = false;
    try {
      const deliver = (label: string) => scheduler.schedule(Promise.resolve(), label).then(() =>
        operations.run(request, "peer", async (operation) => {
          await scheduler.schedule(Promise.resolve(), "provider ready");
          operation.commit();
          firstDispatch = true;
          launches++;
          return receipt;
        }));
      const cancel = scheduler.schedule(Promise.resolve(), "cancel arrives").then(() => {
        cancelSawDispatch = firstDispatch;
        return operations.manage({ action: "cancel", operationId: request.operationId }, "peer").cancellationAccepted;
      });
      const adjust = scheduler.schedule(Promise.resolve(), "clock correction").then(() => clock.jump((moveClockForward ? 1 : -1) * (retentionMs + 1)));
      const completed = Promise.allSettled([deliver("initial"), cancel, adjust, deliver("redelivery")]).then((results) => {
        done = true;
        return results;
      });
      await drainSchedulerUntil(scheduler, () => done);
      const [initial, cancelled, , replay] = await completed;
      expect(cancelled).toEqual({ status: "fulfilled", value: !cancelSawDispatch });
      if (cancelSawDispatch) {
        expect(initial).toEqual({ status: "fulfilled", value: receipt });
        expect(replay).toEqual(initial);
      } else {
        expect(initial).toMatchObject({ status: "rejected", reason: expect.any(LaunchpadCreationCancelledError) });
        expect(replay).toEqual(initial);
      }
      expect(launches).toBe(cancelSawDispatch ? 1 : 0);
    } finally { clock.restore(); }
  }), { numRuns: dstRunCount(10) });
});
