import fc from "fast-check";
import { WireErrorCode as E, wireRetryable, type WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NativeEventSubscriptionManager } from "../federation/pwf3-desktop-remote-services";
import { dstRunCount } from "./helpers/dst-kit";

// Rule: a thread the viewer still shows keeps a live stream. A refusal the
// wire marks retryable is asked again on the same link, less often each time.
// A lasting refusal, a lost link or a closed thread is not.
const selection = (ids: string[]) => ({
  eventClasses: new Set(["transcript"]),
  threadSelection: { kind: "threads" as const, threads: ids.map(threadId => ({ backend: "codex" as const, threadId })) },
});
type Refusal = WireErrorCode | undefined;

function setup(answers: Refusal[], thrown = false) {
  const link = new AbortController();
  const at: number[] = [];
  const hooks = { onStreamReady: vi.fn(), onStreamCleared: vi.fn(), onEvent: vi.fn() };
  const manager = new NativeEventSubscriptionManager(hooks);
  const suspend = vi.fn();
  const client = {
    sessionSignal: link.signal,
    subscribeThread: (_thread: unknown, _changed: unknown, failed: (error: unknown) => void, install?: () => void, ready?: () => void) => ({
      suspend,
      async resume() {
        const code = answers[Math.min(at.length, answers.length - 1)];
        at.push(Date.now());
        if (code === undefined) {
          install?.();
          ready?.();
        } else failed(thrown ? Object.assign(new Error("refused"), { code }) : code);
      },
    }),
  };
  return { manager, client, link, hooks, at };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it.each([false, true])("restores a thread's stream after the owner was briefly busy (error object %s)", async thrown => {
  const { manager, client, hooks, at } = setup([E.ERR_CONFLICT, E.ERR_OVERLOADED_BUSY, undefined], thrown);
  manager.sync("owner", client, selection(["t"]));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(at).toHaveLength(3);
  expect(hooks.onStreamReady).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(at).toHaveLength(3);
  manager.clearAll();
});

it("asks a refusing owner at most 15 times in five minutes", async () => {
  const { manager, client, at } = setup([E.ERR_CONFLICT]);
  manager.sync("owner", client, selection(["t"]));
  await vi.advanceTimersByTimeAsync(300_000);
  expect(at.length).toBeGreaterThanOrEqual(8);
  expect(at.length).toBeLessThanOrEqual(15);
  manager.clearAll();
  expect(vi.getTimerCount()).toBe(0);
});

const codes = Object.values(E);
it("model: only a retryable refusal of a thread still shown on a live link is asked again", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom(...codes), fc.constantFrom("stay", "close", "clear", "unlink"), async (code, then) => {
      const { manager, client, link, at } = setup([code, undefined]);
      manager.sync("owner", client, selection(["t"]));
      await vi.advanceTimersByTimeAsync(0);
      if (then === "close") manager.sync("owner", client, selection(["other"]));
      else if (then === "clear") manager.clear("owner");
      else if (then === "unlink") link.abort();
      const before = at.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(at.length - before).toBe(then === "stay" && wireRetryable[code] ? 1 : 0);
      manager.clearAll();
      expect(vi.getTimerCount()).toBe(0);
    }), { numRuns: dstRunCount(40) });
});
