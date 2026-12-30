import fc from "fast-check";
import { expect, it } from "vitest";
import { mergeReceipts } from "../apps/ios/merge-receipts";
import { reviewAccess } from "../apps/ios/review-actions";
import { gitOperations } from "../packages/federation/src/pwf3-client/git";
import { drainSchedulerUntil, dstRunCount } from "../apps/desktop/src/main/__tests__/helpers/dst-kit";

const identity = (owner, url, requestId) => ({
  tag: "git.merge", owner, requestId, target: { url, gitThread: { backend: "codex", threadId: "same" } },
  payloadHash: new Uint8Array(32).fill(1),
});

// A late dismissal can only retire its own request. Every newly opened
// screen sees the same reservation, including while Keychain writes yield.
it("serializes competing screens against one receipt per owner and canonical URL", async () => {
  const operation = fc.tuple(fc.constantFrom("reserve", "clear", "read", "list"), fc.constantFrom("a", "b"),
    fc.constantFrom("pr", "mr"), fc.constantFrom("one", "two", "three"));
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(operation, { minLength: 3, maxLength: 24, size: "max" }),
    async (scheduler, steps) => {
      let raw = "", reads = 0, writes = 0, expectedWrites = 0;
      const vault = async (action, data) => {
        await scheduler.schedule(Promise.resolve(), action);
        if (action === "readMerges") { reads++; return raw; }
        writes++;
        raw = data;
      };
      const model = new Map();
      const results = steps.map(([kind, owner, url, requestId]) => scheduler.schedule(Promise.resolve(), kind).then(async () => {
        const key = owner + url;
        const store = mergeReceipts("paired", vault);
        const lookup = identity(owner, url, requestId);
        const held = model.get(key);
        if (kind === "reserve") {
          if (held) return expect(store.reserve(lookup)).rejects.toThrow();
          model.set(key, lookup);
          expectedWrites++;
          await store.reserve(lookup);
        } else if (kind === "clear") {
          if (held?.requestId === requestId) {
            model.delete(key);
            expectedWrites++;
          }
          await store.clear(lookup);
        } else if (kind === "list") {
          const snapshot = [...model.values()];
          expect(await store.list()).toEqual(snapshot);
        } else expect(await store.pending(owner, url)).toEqual(held);
      }));
      let done = false;
      const all = Promise.allSettled(results).then(outcomes => { done = true; return outcomes; });
      await drainSchedulerUntil(scheduler, () => done);
      for (const item of await all) if (item.status === "rejected") throw item.reason;
      expect([reads, writes]).toEqual([steps.length, expectedWrites]);
      expect(JSON.parse(raw || "[]")).toEqual([...model.values()].map(row => ({ ...row, payloadHash: [...row.payloadHash] })));
    }), { numRuns: dstRunCount(8) });
});

it("uses both current grants and both negotiated legs for routed review controls", () => {
  for (const services of [0, 16, 48]) for (const routed of [0, 16, 48]) for (const access of [3, 7]) {
    for (const gitVersion of [undefined, 3, 4]) for (const connect of [undefined, 20, 21, 25]) for (const version of [undefined, 20, 21]) {
      const viewer = { gitVersion, connect, scopes: 7, services };
      const owner = { access, state: "included", services: routed, version };
      const eligible = gitVersion === 4 && connect >= 21;
      expect(reviewAccess(viewer, {})).toBe(eligible ? services : 0);
      expect(reviewAccess(viewer, { remote: "node" }, owner)).toBe(
        eligible && access === 7 && version === 21 ? Math.min(services, routed) : 0);
    }
  }
});

it("never treats another receipt as evidence of this merge", async () => {
  const request = identity("owner", "pr", "request");
  const store = mergeReceipts("same-pairing", async (action, data) => {
    if (action === "readMerges") return JSON.stringify([{ ...request, payloadHash: [...request.payloadHash] }]);
    throw Error("A stale dismissal tried to modify the Keychain: " + data);
  });
  let writes = 0;
  for (const mismatch of [
    { tag: "git.squashMerge" }, { owner: "other" }, { requestId: "other" }, { payloadHash: new Uint8Array(32) },
    { target: { ...request.target, url: "other" } },
    { target: { url: "pr", gitThread: { backend: "claude", threadId: "same" } } },
    { target: { url: "pr", gitThread: { backend: "codex", threadId: "other" } } },
  ]) {
    const git = gitOperations({ peer: "owner", command() { writes++; }, receipt: async () => ({ ...request, ...mismatch }) },
      code => Error(String(code)));
    await expect(git.lookup(request)).rejects.toThrow();
    if (!mismatch.tag) await store.clear({ ...request, ...mismatch });
  }
  expect(writes).toBe(0);
});
