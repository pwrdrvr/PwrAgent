import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { createTranscriptIntent, createTranscriptReadCache } from "../transcript-prefetch";

afterEach(() => vi.useRealTimers());

it("cancels a sweep at 79 ms and drops queued chunks on blur while expansion joins the in-flight read", async () => {
  vi.useFakeTimers();
  const transport = {};
  const cache = createTranscriptReadCache<string>();
  const dispatched: string[] = [];
  const completions: (() => void)[] = [];
  function read(key: string) {
    return () => cache.read(transport, key, () => {
      dispatched.push(key);
      return new Promise<string>(resolve => completions.push(() => resolve(key)));
    });
  }
  const reads = ["a", "b", "c", "d", "e"].map(read);
  for (const load of reads) {
    const hover = createTranscriptIntent([load]);
    hover.onPointerEnter();
    await vi.advanceTimersByTimeAsync(79);
    hover.onPointerLeave();
  }
  expect(dispatched).toEqual([]);
  const focus = createTranscriptIntent(reads);
  focus.onFocus();
  await vi.advanceTimersByTimeAsync(80);
  expect(dispatched).toEqual(["a", "b", "c"]);
  focus.onBlur();
  const expanded = read("a")();
  for (const finish of completions) finish();
  expect(await expanded).toBe("a");
  expect(await read("a")()).toBe("a");
  await vi.runAllTimersAsync();
  expect(dispatched).toEqual(["a", "b", "c"]);
});

it("matches an intent clock across pointer, focus, expansion and cached reads", async () => {
  vi.useFakeTimers();
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom("enter", "focus", "leave", "blur", "expand", "79ms", "1ms", "80ms"), { maxLength: 25 }),
    async actions => {
      const fetch = vi.fn(async () => "body");
      const cache = createTranscriptReadCache<string>();
      const load = () => cache.read(fetch, "ref", fetch);
      const intent = createTranscriptIntent([load]);
      let now = 0;
      let due: number | undefined;
      let expected = false;
      for (const action of actions) {
        if (action === "enter" || action === "focus") {
          due ??= now + 80;
          if (action === "enter") intent.onPointerEnter();
          else intent.onFocus();
        } else if (action === "leave" || action === "blur") {
          due = undefined;
          if (action === "leave") intent.onPointerLeave();
          else intent.onBlur();
        } else if (action === "expand") {
          expected = true;
          await load();
        } else {
          const elapsed = Number.parseInt(action, 10);
          now += elapsed;
          await vi.advanceTimersByTimeAsync(elapsed);
          if (due !== undefined && now >= due) expected = true;
        }
        expect(fetch).toHaveBeenCalledTimes(expected ? 1 : 0);
      }
      intent.onBlur();
    },
  ), { numRuns: 5 });
});
