import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { McpBrowserSignIn } from "../mcp-connections/mcp-browser-sign-in";

it("stops all waiters at the silent deadline and lets the existing browser finish", async () => {
  let now = 0;
  const deadline = new AbortController();
  const policy = new McpBrowserSignIn(() => now, () => deadline.signal);
  const browser = Promise.withResolvers<void>();
  const start = vi.fn(() => browser.promise);
  const waiters = Promise.allSettled([policy.recover(start), policy.recover(start)]);
  deadline.abort();
  expect((await waiters).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  now += 300_001;
  await expect(policy.recover(start)).rejects.toThrow("finish browser sign-in");
  expect(start).toHaveBeenCalledTimes(1);
  browser.resolve();
  await browser.promise;
  await Promise.resolve();
  await expect(policy.recover(start)).rejects.toThrow("operator");
  expect(start).toHaveBeenCalledTimes(1);
});

it("keeps a cancelled waiter from cancelling another thread’s sign-in", async () => {
  const policy = new McpBrowserSignIn();
  const browser = Promise.withResolvers<void>();
  const start = vi.fn(() => browser.promise);
  const controller = new AbortController();
  const first = policy.recover(start, controller.signal);
  const second = policy.recover(start);
  controller.abort();
  await expect(first).rejects.toThrow();
  browser.resolve();
  await expect(second).resolves.toBeUndefined();
  expect(start).toHaveBeenCalledOnce();
});

it.each([true, false])("opens after discovery only if a live selected waiter remains (peer=%s)", async (peer) => {
  const policy = new McpBrowserSignIn();
  const discovery = Promise.withResolvers<void>();
  const open = vi.fn();
  const first = new AbortController();
  const start = async (_window: AbortSignal, requireWaiter: () => Promise<void>) => {
    await discovery.promise;
    await requireWaiter();
    open();
  };
  const callers = Promise.allSettled([policy.recover(start, first.signal), policy.recover(start, undefined, async () => peer)]);
  first.abort();
  discovery.resolve();
  expect((await callers).map((result) => result.status)).toEqual(["rejected", peer ? "fulfilled" : "rejected"]);
  expect(open).toHaveBeenCalledTimes(peer ? 1 : 0);
});

it("opens one browser per eligible burst across failures and cooldown boundaries", async () => {
  const burst = fc.record({
    elapsed: fc.constantFrom(0, 1, 299_999, 300_000, 300_001),
    callers: fc.integer({ min: 1, max: 4 }),
    success: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(fc.array(burst, { minLength: 1, maxLength: 12, size: "max" }), async (steps) => {
    let now = 0;
    let nextEligible = 0;
    let opened = 0;
    let expected = 0;
    const policy = new McpBrowserSignIn(() => now, () => new AbortController().signal);
    for (const step of steps) {
      now += step.elapsed;
      const eligible = now >= nextEligible;
      if (eligible) {
        expected++;
        nextEligible = now + 300_000;
      }
      const results = await Promise.allSettled(Array.from({ length: step.callers }, () => policy.recover(async () => {
        opened++;
        if (!step.success) throw new Error("Consent denied");
      })));
      expect(opened).toBe(expected);
      expect(results.every((result) => result.status === (eligible && step.success ? "fulfilled" : "rejected"))).toBe(true);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});
