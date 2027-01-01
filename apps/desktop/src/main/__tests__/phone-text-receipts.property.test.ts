import fc from "fast-check";
import { expect, it } from "vitest";
import { PhoneTextReceipts } from "../native-voice/phone-text-receipts";

const drain = () => new Promise<void>(resolve => setImmediate(resolve));

it("never dispatches from a check or repeats an admitted ID after a partial failure", async () => {
  const receipts = new PhoneTextReceipts(2);
  const sends: string[] = [];
  expect(receipts.check("missing")).toBe("missing");
  expect(receipts.submit("one", "URL", "A", async () => { sends.push("one"); throw new Error("part two failed"); })).toBe("pending");
  expect(receipts.submit("one", "URL", "A", async () => { sends.push("duplicate"); })).toBe("pending");
  expect(() => receipts.submit("two", "next", "A", async () => {})).toThrow("previous");
  await drain();
  expect(receipts.check("one")).toBe("uncertain");
  expect(receipts.submit("one", "URL", "A", async () => { sends.push("duplicate"); })).toBe("uncertain");
  expect(() => receipts.submit("one", "URL", "B", async () => {})).toThrow("different");
  receipts.submit("two", "next", "A", async () => { sends.push("two"); });
  await drain();
  expect(() => receipts.submit("three", "next", "A", async () => {})).toThrow("limit");
  expect(receipts.check("one")).toBe("uncertain");
  expect(sends).toEqual(["one", "two"]);
});

// The model records admission identities independently of the receipt states.
it("dispatches each identity at most once under generated checks, conflicts and failures", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.record({
    id: fc.integer({ min: 0, max: 8 }), action: fc.constantFrom("submit", "check", "conflict"), fails: fc.boolean(),
  }), { minLength: 1, maxLength: 30, size: "max" }), async commands => {
    const receipts = new PhoneTextReceipts(8), dispatched = new Map<number, number>();
    for (const command of commands) {
      const id = String(command.id), before = new Map(dispatched);
      if (command.action === "check") receipts.check(id);
      else {
        try {
          receipts.submit(id, command.action === "conflict" ? "different" : "text", "place", async () => {
            dispatched.set(command.id, (dispatched.get(command.id) ?? 0) + 1);
            if (command.fails) throw new Error("unconfirmed append");
          });
        } catch { /* A pre-dispatch conflict or a full map changes nothing. */ }
      }
      await drain();
      if (command.action === "check") expect(dispatched).toEqual(before);
      expect([...dispatched.values()].every(count => count === 1)).toBe(true);
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it.each([32, 64, 128])("bounds receipt and duplicate work at %i messages without eviction", async size => {
  const receipts = new PhoneTextReceipts();
  let calls = 0;
  for (let id = 0; id < size; id++) {
    receipts.submit(String(id), "x".repeat(8000), "A", async () => { calls++; });
    await drain();
  }
  for (let id = 0; id < size; id++) {
    expect(receipts.check(String(id))).toBe("accepted");
    expect(receipts.submit(String(id), "x".repeat(8000), "A", async () => { calls++; })).toBe("accepted");
  }
  expect(calls).toBe(size);
  if (size === 128) expect(() => receipts.submit("overflow", "x", "A", async () => { calls++; })).toThrow("limit");
});

it("keeps admission at most once when scheduled appends interleave with submits and checks", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    action: fc.constantFrom("submit", "check", "deliver"), id: fc.integer({ min: 0, max: 4 }), fails: fc.boolean(),
  }), { minLength: 4, maxLength: 24, size: "max" }), async (scheduler, commands) => {
    const receipts = new PhoneTextReceipts(4), calls = new Map<number, number>();
    for (const command of commands) {
      if (command.action === "submit") {
        try {
          receipts.submit(String(command.id), "text", "A", async () => {
            calls.set(command.id, (calls.get(command.id) ?? 0) + 1);
            await scheduler.schedule(Promise.resolve());
            if (command.fails) throw new Error("partially accepted");
          });
        } catch { /* A busy or full call admits nothing. */ }
      } else if (command.action === "check") {
        const before = new Map(calls);
        receipts.check(String(command.id));
        expect(calls).toEqual(before);
      } else if (scheduler.count()) await scheduler.waitOne();
      await Promise.resolve();
      expect([...calls.values()].every(count => count === 1)).toBe(true);
    }
    await scheduler.waitAll();
    await drain();
    expect([...calls.values()].every(count => count === 1)).toBe(true);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});
