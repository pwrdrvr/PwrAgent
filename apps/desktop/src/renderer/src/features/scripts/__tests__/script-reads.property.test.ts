import fc from "fast-check";
import { expect, it } from "vitest";
import { ScriptReads } from "../script-reads";

it("never admits a source after owner change, replacement, revocation or close", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { minLength: 2, maxLength: 12 }), fc.boolean(),
    async (scheduler, permissions, close) => {
      const reads = new ScriptReads();
      const visible: string[] = [];
      const responses = permissions.map((allowed, owner) => allowed ? "source " + owner : "denied");
      const pending = responses.map(value => reads.load(
        () => scheduler.schedule(Promise.resolve(value)), result => visible.push(result),
      ));
      if (close) reads.cancel();
      await scheduler.waitAll();
      await Promise.all(pending);
      expect(visible).toEqual(close ? [] : [responses.at(-1)]);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 30) });
});

it("drops the previous owner's late source after a refusal", async () => {
  const reads = new ScriptReads();
  const pending = Promise.withResolvers<string>();
  const seen: string[] = [];
  const first = reads.load(() => pending.promise, value => seen.push(value));
  await reads.load(async () => "denied", value => seen.push(value));
  pending.resolve("private");
  await first;
  expect(seen).toEqual(["denied"]);
});
