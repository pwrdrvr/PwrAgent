import { setImmediate } from "node:timers/promises";
import { NativeSubscriptionServer } from "@pwragent/federation/pwf3-transport/native-subscriptions-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import fc from "fast-check";
import { expect, it } from "vitest";
import { createDesktopEventPublisher } from "../federation/pwf3-desktop-event-publisher";

function fixture() {
  const server = new NativeSubscriptionServer({
    localId: "owner", authorize: (_, path) => ({ caller: path[0], grants: 8191n }),
  });
  const publisher = createDesktopEventPublisher({ owner: "owner", server, authorized: () => true });
  const link = new AbortController();
  function read(resourceId: string, signal: AbortSignal, load: () => Promise<string>) {
    return publisher.capture("a", { topic: "checkout", scope: { owner: "owner", resourceId } },
      link.signal, signal, load);
  }
  return { publisher, link, read };
}

// The owner port can ignore cancellation. The request must still settle,
// without detaching an overlapping read of the same change log.
async function replay(scheduler: fc.Scheduler) {
  const { publisher, link, read } = fixture();
  const request = new AbortController();
  const pending = Promise.withResolvers<string>();
  const sibling = Promise.withResolvers<string>();
  const reason = new Error("cancelled");
  let observed: string | number = "pending";
  const result = read("cpu", request.signal, () => pending.promise).then(
    r => { observed = r.typedState; },
    error => { observed = error === reason ? "cancelled" : error.code; },
  );
  const second = read("cpu", link.signal, () => sibling.promise).catch(error => error.code);
  let expected: string | number = "pending";
  let changed = false;
  const steps = [
    scheduler.schedule(Promise.resolve(), "abort").then(() => {
      if (expected === "pending") expected = "cancelled";
      request.abort(reason);
    }),
    scheduler.schedule(Promise.resolve(), "read").then(() => {
      if (expected === "pending") expected = changed ? E.ERR_CURSOR_EXPIRED : "first";
      pending.resolve("first");
    }),
    scheduler.schedule(Promise.resolve(), "change").then(() => {
      changed = true;
      publisher.checkoutChanged("a", "cpu", "status");
    }),
  ];
  try {
    while (scheduler.count()) {
      await scheduler.waitOne();
      await setImmediate();
      expect(observed).toEqual(expected);
    }
    await Promise.all([...steps, result]);
    sibling.resolve("second");
    expect(await second).toEqual(E.ERR_CURSOR_EXPIRED);
    await expect(read("cpu", link.signal, async () => "fresh")).resolves.toMatchObject({ typedState: "fresh" });
  } finally {
    pending.resolve("late");
    sibling.resolve("late");
    publisher.dispose();
  }
}

it("settles cancellation before a delayed owner reply, preserving the sibling read", () =>
  replay(fc.schedulerFor([1, 3, 2])));

it("matches the snapshot model across owner completion, change and cancellation", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("releases all 32 cancelled snapshot pins before the owner finishes", async () => {
  const { publisher, link, read } = fixture();
  const pending = Promise.withResolvers<string>();
  const requests = new AbortController();
  const reads = Array.from({ length: 32 }, (_, i) =>
    read(String(i), requests.signal, () => pending.promise).catch(error => error));
  const fresh = () => read("fresh", link.signal, async () => "state");
  try {
    await expect(fresh()).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
    requests.abort();
    await setImmediate();
    await expect(fresh()).resolves.toMatchObject({ typedState: "state" });
  } finally {
    pending.resolve("late");
    await Promise.all(reads);
    publisher.dispose();
  }
});

it("rejects an outstanding snapshot when its publisher is disposed", async () => {
  const { publisher, link, read } = fixture();
  const pending = Promise.withResolvers<string>();
  const result = read("cpu", link.signal, () => pending.promise).catch(error => error.code);
  publisher.dispose();
  try {
    expect(await Promise.race([result, setImmediate("pending")])).toEqual(E.ERR_CURSOR_EXPIRED);
  } finally {
    pending.resolve("late");
    await result;
  }
});
