import fc from "fast-check";
import { expect, it } from "vitest";
import { groupVisits, linkedRun, originLinks, readRunPage, type ReceiptStep } from "../receipt-links";

function dstRunCount(defaultRuns: number) {
  const count = Math.trunc(Number(process.env.MBT_RUNS));
  return Number.isFinite(count) && count > 0 ? count : defaultRuns;
}

it("reveals a PR run only when the owner returned one exact head match", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("a", "b", undefined), { maxLength: 100 }), heads => {
    const rows = heads.map((headSha, index) => ({
      headSha, id: String(index), actor: { backend: "codex" as const, threadId: "agent" },
      slug: "review", version: 1, status: index === 0 ? "running" : "failed",
    }));
    const pos = heads.indexOf("a");
    expect(linkedRun(rows, "A")?.id).toBe(pos >= 0 && heads.lastIndexOf("a") === pos ? String(pos) : undefined);
  }), { numRuns: dstRunCount(25) });
});

it("keeps every attempt once and separates cyclic visits and nested graphs", () => {
  fc.assert(fc.property(fc.array(fc.record({
    slug: fc.constantFrom("outer", "inner"), version: fc.integer({ min: 1, max: 2 }),
    node: fc.constantFrom("a", "b"), iteration: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
  }), { minLength: 1, maxLength: 100 }), input => {
    const steps = input.map((row, index) => ({ ...row, seq: index + 1, started: 1, status: "failed", micros: 0 }));
    const groups = groupVisits(steps);
    expect(groups.flat().map(step => step.seq).sort((a, b) => a - b)).toEqual(steps.map(step => step.seq));
    for (const group of groups) {
      const first = group[0]!;
      expect(group).toEqual(first.iteration ? steps.filter(step => step.node === first.node && step.version === first.version
        && step.slug === first.slug && step.iteration === first.iteration) : [first]);
    }
  }), { numRuns: dstRunCount(15) });
});

it("groups one bounded page in one pass, even when every visit is to the same node", () => {
  let reads = 0;
  const steps: ReceiptStep[] = Array.from({ length: 100 }, (_, i) => ({
    get node() { reads++; return "review"; }, iteration: i + 1, version: 1, slug: "loop",
    seq: i + 1, micros: 0, started: 1, status: "failed",
  }));
  expect(groupVisits(steps)).toHaveLength(100);
  expect(reads).toBe(100);
});

it("fences late pages and late pinned definitions and rejects identity substitutions", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), fc.boolean(),
    async (scheduler, advance, wrongRun, wrongVersion) => {
      let current = 1;
      const reads: number[] = [];
      const published: number[] = [];
      const start = (number: number) => readRunPage(String(number), "loop", scheduler.schedule(Promise.resolve({
        runs: [{ id: number === 2 && wrongRun ? "1" : String(number), version: number, slug: "loop" }],
      }), "receipt " + number), version => {
        reads.push(version);
        return scheduler.schedule(Promise.resolve({ slug: "loop", version: version === 2 && wrongVersion ? 1 : version }), "graph " + version);
      }, () => current === number).then(page => {
        if (page) published.push(page.graph.version);
      }, () => { published.push(-number); });
      const first = start(1);
      if (advance) await scheduler.waitOne();
      current = 2;
      const second = start(2);
      await scheduler.waitAll();
      await Promise.all([first, second]);
      expect(published).toEqual([wrongRun || wrongVersion ? -2 : 2]);
      expect(reads).toEqual([...(advance ? [1] : []), ...(wrongRun ? [] : [2])]);
    }), { numRuns: dstRunCount(20) });
});

it("only builds canonical PR and immutable commit URLs", () => {
  const run = { id: "r", version: 1, count: 1, node: "n", slug: "s", micros: 0, status: "failed", headSha: "a".repeat(40) };
  expect(originLinks({ ...run, prKey: "gitlab.com/group/sub/repo#3" })).toEqual({
    pr: "https://gitlab.com/group/sub/repo/-/merge_requests/3",
    head: "https://gitlab.com/group/sub/repo/-/commit/" + run.headSha,
  });
  const mr = { ...run, forgeProvider: "gitlab" as const, prKey: "git.example.com/team/repo#3" };
  expect(originLinks({ ...mr, forgeHost: "git.example.com:8443" })).toEqual({
    pr: "https://git.example.com:8443/team/repo/-/merge_requests/3",
    head: "https://git.example.com:8443/team/repo/-/commit/" + run.headSha,
  });
  for (const forgeHost of [undefined, "git.example.com:0", "git.example.com:90000", "other", "git.example.com@evil.com"]) {
    expect(originLinks({ ...mr, forgeHost })).toBeUndefined();
  }
  expect(originLinks({ ...run, prKey: "github.com/org/repo#1", headSha: "../main" })?.head).toBeUndefined();
  expect(originLinks({ ...run, prKey: "github.com/../other#1" })).toBeUndefined();
});
