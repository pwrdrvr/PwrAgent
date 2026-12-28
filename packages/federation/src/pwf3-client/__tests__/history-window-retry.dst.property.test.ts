import fc from "fast-check";
import { expect, it } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { WindowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import { requestHistoryWindow } from "../history";

const page: WindowReply = { kind: "replace", membership: "a".repeat(64), entries: [] };
const refused = (code: E) => Object.assign(new Error(), { code });
const busy = (hint = 0) => Object.assign(refused(E.ERR_OVERLOADED_BUSY), { retryable: true, retry_after_ms: hint });
const times = [250, 500, 1000];

it("shares the remaining retries across path changes and obeys even a long owner delay", async () => {
  const retries = { used: 0 };
  let now = 0;
  const sent: number[] = [];
  function attempt(refusals: number, hint: number, deadline = 30000) {
    const start = sent.length;
    return requestHistoryWindow({
      deadline, retries, signal: new AbortController().signal, current: () => true, stopped: refused,
      async read(budget, repeated) {
        expect(budget).toBe(deadline - now);
        expect(repeated).toBe(sent.length > start);
        sent.push(now);
        if (refusals-- > 0) throw busy(hint);
        return page;
      },
    }, { now: () => now, jitter: () => 0, pause: async ms => { now += ms; } });
  }

  await expect(attempt(2, 400)).resolves.toBe(page);
  await expect(attempt(2, 0)).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  expect(sent).toEqual([0, 400, 900, 900, 1900]);
  expect(retries.used).toBe(3);
  retries.used = 0;
  sent.length = 0;
  await expect(attempt(1, 8100, 10000)).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  expect(sent).toEqual([1900]);
  expect(retries.used).toBe(0);
});

it("does not retry an expired position, a denied page or a refusal marked final", async () => {
  for (const failure of [refused(E.ERR_CURSOR_EXPIRED), refused(E.ERR_SCOPE_DENIED),
    Object.assign(busy(), { retryable: false }), Object.assign(refused(E.ERR_CONFLICT), { retryable: true })]) {
    let attempts = 0;
    await expect(requestHistoryWindow({
      deadline: 10000, retries: { used: 0 }, signal: new AbortController().signal, current: () => true, stopped: refused,
      async read() { attempts++; throw failure; },
    }, { now: () => 0, jitter: () => 0, pause: async () => {} })).rejects.toBe(failure);
    expect(attempts).toBe(1);
  }
});

it("admits another window only while the selected page, access and time survive a scheduled pause", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 4 }),
    fc.constantFrom("leave", "expired", "cancel", "current"), fc.integer({ min: 0, max: 3000 }),
    fc.integer({ min: 1, max: 99 }), async (scheduler, refusals, change, hint, percent) => {
      let valid = true, now = 0, requests = 0, pauses = 0;
      const stop = new AbortController();
      const deadline = 30000;
      const calls: number[] = [];
      const result = requestHistoryWindow({
        deadline, retries: { used: 0 }, signal: stop.signal, current: () => valid, stopped: refused,
        async read(budget, repeated) {
          expect([valid, stop.signal.aborted, repeated]).toEqual([true, false, requests > 0]);
          expect(budget).toBe(deadline - now);
          expect(budget).toBeGreaterThan(0);
          calls.push(now);
          if (++requests <= refusals) throw busy(hint);
          return page;
        },
      }, {
        now: () => now, jitter: () => percent / 100,
        async pause(delay) {
          const floor = Math.max(hint, times[pauses++]!);
          expect(delay).toBeGreaterThan(floor);
          expect(delay).toBeLessThanOrEqual(Math.ceil(floor * 1.5));
          await scheduler.schedule(Promise.resolve(), "retry permitted");
          now += delay;
        },
      }).then(() => "page", (error: unknown) => {
        if (error instanceof Error && "code" in error) return error.code;
        throw error;
      });
      const changing = scheduler.schedule(Promise.resolve(), change).then(() => {
        if (change === "cancel") stop.abort();
        if (change === "leave") valid = false;
        if (change === "expired") now = deadline;
      });
      const [answer] = await scheduler.waitFor(Promise.all([result, changing]));
      expect(calls.length).toBeLessThanOrEqual(4);
      expect(pauses).toBe(Math.min(requests, 3, refusals));
      if (requests > refusals) expect(answer).toBe("page");
      else if (requests === 4) expect(answer).toBe(E.ERR_OVERLOADED_BUSY);
      else expect(answer).toBe(({ leave: E.ERR_CURSOR_EXPIRED, expired: E.ERR_DEADLINE_EXCEEDED,
        cancel: E.ERR_CANCELLED, current: "unexpected" })[change]);
      if (change === "current") expect(requests).toBe(Math.min(4, refusals + 1));
    }), { numRuns: Number(process.env.MBT_RUNS ?? 12) });
});
