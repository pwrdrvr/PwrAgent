import fc from "fast-check";
import { expect, it } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { earlierHistoryPrompts, earlierHistoryWindows, fillEarlierHistory } from "../history-screen";
import type { VerifiedEntry, VerifiedWindow } from "../history";

const maxItems = 16;
const entry = (role: "user" | "assistant" | "tool", index: number): VerifiedEntry => role === "tool"
  ? { type: "deferred", id: String(index), turnId: "turn", kind: "activity", count: 1 }
  : { type: "message", id: String(index), turnId: "turn", role, text: "x", key: String(index), digest: "", bytes: 1, trailingBytes: 0 };
const ids = (items: readonly VerifiedEntry[]) => items.map(item => item.id);

it("returns one unbroken run of history and its own cursor through refusals and a spent clock", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.constantFrom("user" as const, "assistant" as const, "tool" as const, "tool" as const, "tool" as const),
      { minLength: 1, maxLength: 260, size: "max" }),
    fc.array(fc.integer({ min: 1, max: maxItems }), { minLength: 20, maxLength: 20 }),
    fc.integer({ min: 1, max: 200 }),
    fc.option(fc.record({ read: fc.nat(11), fatal: fc.boolean() }), { nil: undefined }),
    fc.integer({ min: 0, max: 16 }),
    async (roles, sizes, limit, failure, ticks) => {
      const source = roles.map(entry);
      let served = 0;
      // The cursor is the position of the first item already given.
      const window = (end: number): VerifiedWindow => {
        const start = Math.max(0, end - sizes[served++ % sizes.length]!);
        return { kind: "replace", membership: String(end), entries: source.slice(start, end), ...(start && { before: String(start) }) };
      };
      const first = window(source.length);
      let reads = 0, clock = 0;
      const failed = () => failure !== undefined && reads > failure.read;
      const work = fillEarlierHistory(first, "wide", limit, async before => {
        reads++;
        if (failed()) throw Object.assign(new Error("refused"), { code: failure!.fatal ? E.ERR_PEER_DISCONNECTED : E.ERR_CURSOR_EXPIRED });
        return window(Number(before));
      }, () => clock++ < ticks);
      if (failure?.fatal) {
        const outcome = await work.then(() => "page", () => "error");
        expect(outcome).toBe(failed() ? "error" : "page");
        if (outcome === "error") return;
      }
      const page = await work;
      expect(reads).toBeLessThan(earlierHistoryWindows);
      const start = source.length - page.entries.length;
      // Nothing skipped, repeated or reordered, and the next request resumes here.
      expect(ids(page.entries)).toEqual(ids(source.slice(start)));
      expect(page.before).toBe(start ? String(start) : undefined);
      expect(page.entries.length).toBeLessThanOrEqual(Math.max(limit, first.entries.length));
      // It stops short of a few prompts only for a reason the reader can outlast.
      const prompts = page.entries.filter(item => item.type === "message" && item.role === "user").length;
      if (prompts < earlierHistoryPrompts) {
        expect(!page.before || page.entries.length + maxItems > limit || failed() || clock > ticks
          || reads === earlierHistoryWindows - 1).toBe(true);
      }
    },
  ), { numRuns: 100 });
});
