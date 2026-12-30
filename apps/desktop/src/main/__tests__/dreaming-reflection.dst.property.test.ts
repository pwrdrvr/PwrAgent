import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it } from "vitest";
import { reflectProject, type ReflectionOutcome } from "@pwragent/owner-core/dreaming-reflection";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/example";
const now = 1_700_000_000_000;
const source = { file: "AGENTS.md", text: "# Project\n", headroom: 1024 };

function attempt(i: number, role: string, status = "failed"): ReflectionOutcome {
  return {
    role, roleId: role, backend: "codex", threadId: "worker-" + role, turnId: "turn-" + i, id: "private-turn-" + i, parent: "task-" + i,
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

it("does not call unrelated queued singleton jobs or parallel work retries", async () => {
  const retry = { ...attempt(4, "build", "completed"), parent: "task-1" };
  const parallel = { ...retry, id: "another", startedAt: sample[0]!.startedAt };
  const rows = [retry, ...sample, parallel, retry, ...sample];
  const proposals = await scan(rows);
  expect(proposals).toMatchObject([{ runs: 5, failures: 3, retries: 0, micros: 0, tokens: 0 }]);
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

it("agrees with a terminal turn census under replay, a fixed scan time and concurrent revocation", async () => {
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
  expect(await scan(rows)).toEqual([]);
  const iterations = rows.map((row, i) => ({ ...row, run: row.parent, node: "step", item: 0, iteration: i % 2 + 1 }));
  expect(await scan(iterations)).toEqual([]);
  const retried = rows.map((row, i) => ({
    ...row, run: i % 2 ? "new-" + row.parent : row.parent, task: row.id,
    retryTask: i % 2 ? rows[i - 1]!.id : null, node: "step", item: 0, iteration: 1,
  }));
  expect(await scan(retried.reverse())).toMatchObject([{ retries: 3, title: expect.stringContaining("rework") }]);
});

it("does not treat a collecting foreach revisiting an item as a retry", async () => {
  const first = sample.map((row, i) => ({
    ...row, run: "workflow", node: "step", item: i, iteration: 1,
  }));
  const second = first.map((row, i) => ({
    ...row, ...attempt(i + 5, row.role, "completed"), iteration: 2, item: i === 2 ? 9 : i,
  }));
  expect(await scan([...first, ...second])).toMatchObject([{ retries: 0 }]);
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

it("trims whole wrapped rules, never a matching prefix with different exceptions", async () => {
  const preview = (text: string) => reflectProject(projectKey, {
    now, isRegistered: () => true, outcomes: () => [],
    sources: async () => [{ ...source, text }], reread: async () => text,
  });
  const prefix = "Read the scoped checks first. ".repeat(10) + "\n";
  expect(await preview(prefix + "Only for A.\n\n" + prefix + "Only for B.\n")).toEqual([]);
  const wrapped = "Check evidence. ".repeat(8) + "\n" + "Keep context. ".repeat(8) + "\n";
  expect(await preview(wrapped + "\n" + wrapped)).toMatchObject([
    { afterBytes: Buffer.byteLength(wrapped + "\n"), plan: expect.stringContaining("4–5") },
  ]);
  expect(await preview("A".repeat(25000) + "\n\n" + wrapped + "\n" + wrapped))
    .toMatchObject([{ detail: expect.stringContaining("still exceeds") }]);
  expect(await preview("- " + prefix + "\n  - A\n\n- " + prefix + "\n  - B\n")).toEqual([]);
});

it("never proposes an existing clause, a shadowed target or a change over the chain budget", async () => {
  const [card] = await scan(sample);
  const delta = card!.afterBytes - card!.beforeBytes;
  for (const headroom of [undefined, delta - 1]) {
    expect(await reflectProject(projectKey, {
      now, isRegistered: () => true, outcomes: () => sample,
      sources: async () => [{ ...source, headroom }], reread: async () => source.text,
    })).toEqual([]);
  }
  const updated = source.text + "\n## Delegated work\n\n" + card!.plan.split("\n+ ").at(-1) + "\n";
  expect(Buffer.byteLength(updated)).toBe(card!.afterBytes);
  expect(await reflectProject(projectKey, {
    now, isRegistered: () => true, outcomes: () => sample,
    sources: async () => [{ ...source, text: updated }], reread: async () => updated,
  })).toEqual([]);
});

it("requires separate workers, never advises on delivery errors and cites only bounded, validated turns", async () => {
  expect(await scan(sample.map(row => ({ ...row, threadId: "shared" })))).toEqual([]);
  expect(await scan(sample.map(row => ({ ...row, status: "completed", delivery: "failed" })))).toEqual([]);
  const [card] = await scan(sample);
  expect(card!.citations).toEqual([
    { backend: "codex", threadId: "worker-build", turnId: "turn-3" },
    { backend: "codex", threadId: "worker-review", turnId: "turn-2" },
  ]);
  expect(card!.plan).toContain("## Delegated work");
  expect(await scan(sample.map(row => ({ ...row, threadId: "unsafe message" })))).toEqual([]);
});

it("offers the next ranked source after suppression and validates its snapshot", async () => {
  const text = "Retain the acceptance evidence. ".repeat(10) + "\n";
  const sources = ["a", "b", "c"].map(name => ({ file: ".agents/skills/" + name + "/SKILL.md", text: text.repeat(2) }));
  const ports = {
    now, isRegistered: () => true, outcomes: () => [], sources: async () => sources,
    reread: async () => text.repeat(2),
  };
  const [a, b] = await reflectProject(projectKey, ports);
  const suppressed = () => new Set([a!.key, b!.key]);
  expect(await reflectProject(projectKey, { ...ports, suppressed })).toMatchObject([{ file: sources[2]!.file }]);
});

it("prefers a shared repository template and does not claim that a personal override loaded it", async () => {
  const file = ".agents/prompts/guide.md";
  const templateVersion = createHash("sha256").update("Review the task.").digest("hex");
  const [card] = await reflectProject(projectKey, {
    now, isRegistered: () => true, outcomes: () => sample.map(row => ({ ...row, template: "guide", templateVersion })),
    sources: async () => [source, { file, text: "Review the task." }], reread: async () => "Review the task.",
  });
  expect(card).toMatchObject({ file, edit: "clause", plan: expect.stringContaining("confirming") });
});

it.each(["----------", "=========="])("preserves separate Setext scopes under %s", async underline => {
  const block = "Validate the release evidence. ".repeat(10) + "\n";
  const text = `Deployment\n${underline}\n\n${block}\nRollback\n${underline}\n\n${block}`;
  expect(await reflectProject(projectKey, {
    now, isRegistered: () => true, outcomes: () => [], sources: async () => [{ ...source, text }],
    reread: async () => text,
  })).toEqual([]);
});

it("does not blame a replacement version of the same template", async () => {
  const file = ".agents/prompts/guide.md";
  const text = "New rules.";
  expect(await reflectProject(projectKey, {
    now, isRegistered: () => true,
    outcomes: () => sample.map(row => ({ ...row, template: "guide", templateVersion: "a".repeat(64) })),
    sources: async () => [{ file, text }], reread: async () => text,
  })).toEqual([]);
});
