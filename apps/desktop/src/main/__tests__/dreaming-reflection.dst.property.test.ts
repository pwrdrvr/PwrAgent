import fc from "fast-check";
import { expect, it } from "vitest";
import { reflectProject, type ReflectionOutcome } from "@pwragent/owner-core/dreaming-reflection";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/example";
const now = 1_700_000_000_000;
const source = { file: "AGENTS.md", text: "# Project\n", headroom: 1024 };

function attempt(i: number, role: string, status = "failed"): ReflectionOutcome {
  return {
    role, roleId: role, id: "private-turn-" + i, parent: "task-" + i,
    startedAt: now - 100 + i * 2, finishedAt: now - 99 + i * 2, status, failure: "context",
  };
}

const sample = [attempt(1, "build"), attempt(2, "review"), attempt(3, "build")];

function scan(rows: ReflectionOutcome[], registered = () => true, read = async () => source.text) {
  return reflectProject(projectKey, {
    now, isRegistered: registered, outcomes: () => rows,
    sources: async () => [source], reread: read,
  });
}

it("counts only serial retries of the same failed handoff, never parallel work or replay", async () => {
  const retry = { ...attempt(4, "build", "completed"), parent: "task-1" };
  const parallel = { ...retry, id: "another", startedAt: sample[0]!.startedAt };
  const rows = [retry, ...sample, parallel, retry, ...sample];
  const proposals = await scan(rows);
  expect(proposals).toMatchObject([{ runs: 5, failures: 3, retries: 1, micros: 0, tokens: 0 }]);
  expect(JSON.stringify(proposals)).not.toContain("private-turn");
  expect(await scan(rows.reverse())).toEqual(proposals);
});

it("rejects stale previews and revoked enrollment after a read", async () => {
  expect(await scan(sample, () => true, async () => "changed")).toEqual([]);
  let enabled = true;
  expect(await scan(sample, () => enabled, async () => {
    enabled = false;
    return source.text;
  })).toEqual([]);
});

it("agrees with a terminal turn census under replay, clock jumps and concurrent revocation", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.record({
    role: fc.constantFrom("build", "review", "qa"),
    status: fc.constantFrom("failed", "completed", "running", "interrupted"),
    replay: fc.boolean(), expired: fc.boolean(),
  }), { maxLength: 25, size: "max" }), fc.boolean(), async (scheduler, events, revoke) => {
    const clock = createSimulatedClock(now);
    try {
      const expected = events.filter(e => !e.expired && e.status === "failed");
      const qualifies = expected.length >= 3 && new Set(expected.map(e => e.role)).size >= 2;
      const rows = events.flatMap((e, i) => {
        const row = attempt(i, e.role, e.status);
        if (e.expired) row.startedAt -= 8 * 86_400_000;
        return e.replay ? [row, row] : [row];
      }).reverse();
      let active = true;
      let done = false;
      let eligibleAtLastRead = true;
      const change = scheduler.schedule(Promise.resolve(), "registration").then(() => {
        clock.jump(-5000);
        active = !revoke;
      });
      const pending = reflectProject(projectKey, {
        now: clock.now(), isRegistered: () => active, outcomes: () => rows,
        sources: () => scheduler.schedule(Promise.resolve([source]), "source"),
        reread: async () => {
          await scheduler.schedule(Promise.resolve(), "verify");
          eligibleAtLastRead = active;
          return source.text;
        },
      }).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done && !scheduler.count());
      await change;
      const proposals = await pending;
      if (!qualifies || !eligibleAtLastRead) expect(proposals).toEqual([]);
      else if (!revoke || proposals.length) expect(proposals.map(p => p.failures)).toEqual([expected.length]);
    } finally {
      clock.restore();
    }
  }), { numRuns: dstRunCount(20) });
});

it("requires independent tasks and multiple role identities with the same actionable signal", async () => {
  for (const failure of ["provider", "rateLimit", "timeout", "blocked", null]) {
    expect(await scan(sample.map(row => ({ ...row, failure })))).toEqual([]);
  }
  expect(await scan(sample.map(row => ({ ...row, parent: "one" })))).toEqual([]);
  expect(await scan(sample.map(row => ({ ...row, roleId: "one" })))).toEqual([]);
  expect(await scan(sample.map(row => ({ ...row, dispatch: "uncertain" })))).toEqual([]);
  expect(await scan(sample.map(row => ({ ...row, status: "timeout", failure: null })))).toMatchObject([
    { failures: 3, title: expect.stringContaining("deadline") },
  ]);
});

it("finds recurring rework across roles without inferring a cause from an unclassified failure", async () => {
  const rows = sample.flatMap((row, i) => [
    { ...row, failure: null },
    { ...attempt(i + 6, row.role, "completed"), failure: null, parent: row.parent },
  ]);
  expect(await scan(rows)).toMatchObject([{ retries: 3, title: expect.stringContaining("rework") }]);
});

it("distinguishes workflow item retries from parallel items and intentional loops", async () => {
  const first = sample.map((row, i) => ({
    ...row, run: "workflow", node: "step", item: i, iteration: 1,
  }));
  const second = first.map((row, i) => ({
    ...row, ...attempt(i + 5, row.role, "completed"), iteration: 2, item: i === 2 ? 9 : i,
  }));
  expect(await scan([...first, ...second])).toMatchObject([{ retries: 2 }]);
});

it("proposes a byte-exact trim without copying prompt material, only on stable sources", async () => {
  const block = "PRIVATE rule 雪 ".repeat(20).trim() + "\r\n";
  const text = "# Instructions\r\n" + block + "\r\n" + block;
  const preview = async (body: string) => reflectProject(projectKey, {
    now, isRegistered: () => true, outcomes: () => [],
    sources: async () => [{ ...source, text: body }], reread: async () => body,
  });
  const cards = await preview(text);
  expect(cards).toMatchObject([{ beforeBytes: Buffer.byteLength(text),
    afterBytes: Buffer.byteLength(text) - Buffer.byteLength(block), runs: 0 }]);
  expect(JSON.stringify(cards)).not.toContain("PRIVATE");
  for (const body of ["~~~\n" + text + "~~~\n", "---\n" + text + "---\n", text.replaceAll("PRIVATE", "{{value}}")]) {
    expect(await preview(body)).toEqual([]);
  }
});
