import fc from "fast-check";
import { expect, it } from "vitest";
import { clusterCorrections, correctionReport, correctionSignals, correctionRule, sensitive } from "../dreaming-corrections";
import { studyWindow } from "../dreaming-study";

const now = studyWindow * 2;
const signal = (threadId: string) => ({
  backend: "codex", threadId, project: "local", id: "one", at: now,
  rule: { policy: "require" as const, action: "use", subject: "pnpm instead of npm" }, kind: "redirect" as const,
});

it("requires two threads, counts distinct evidence monotonically and suppresses any prior outcome", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 32, size: "max" }), ids => {
    const rows = ids.map(id => signal(String(id)));
    const count = new Set(ids).size;
    const groups = clusterCorrections(rows, now);
    expect(groups.length).toBe(Number(count >= 2));
    if (count < 2) return;
    const first = groups[0]!;
    expect(first.runs).toBe(count);
    expect(clusterCorrections([...rows].reverse(), now)).toEqual(groups);
    expect(clusterCorrections([...rows, signal("more")], now)[0]).toMatchObject({ key: first.key, runs: count + 1 });
    expect(clusterCorrections(rows, now, () => new Set([first.key]))).toEqual([]);
  }));
});

it("joins only registered evidence, independent of replay order and duplicates", () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 12 }), { maxLength: 24 }), ids => {
    const rows = ids.map(id => ({ ...signal("t" + id), project: "p" + id, repo: true }));
    const enrolled = new Set(ids.filter(id => id % 2 === 0).map(id => "p" + id));
    const forward = correctionReport(rows, now, enrolled, () => []);
    expect(correctionReport([...rows, ...rows].reverse(), now, enrolled, () => [])).toEqual(forward);
    if (enrolled.size < 2) expect(forward.corrections).toEqual([]);
    else expect(forward.corrections).toMatchObject([{ repo: false, projectCount: enrolled.size, runs: enrolled.size,
      projectRuns: Array(Math.min(enrolled.size, 6)).fill(1) }]);
  }));
});

it("counts distinct inputs per shared project without publishing project names", () => {
  const rows = ["a", "b", "c"].map(thread => ({ ...signal(thread), project: thread === "a" ? "private-A" : "private-B" }));
  const enrolled = new Set(rows.map(r => r.project));
  for (const input of [rows, [...rows, ...rows].reverse()]) {
    const { corrections } = correctionReport(input, now, enrolled, () => []);
    expect(corrections).toMatchObject([{ runs: 3, projectCount: 2, projectRuns: [2, 1] }]);
    expect(JSON.stringify(corrections)).not.toContain("private-");
  }
});

it("counts only corrections in the headline and reports declined findings separately", () => {
  const rows = [signal("a"), signal("b"), { ...signal("c"), kind: "declined" as const }];
  const report = correctionReport(rows, now, new Set(), keys => [
    { key: keys[0]!, status: "adopted", at: now - 1, todoId: "parent" },
  ]);
  expect(report.recurrences[0]?.summary).toMatch(/^2 corrections in 7 days .*1 declined finding after adoption$/);
});

it("rejects stale, future, cross-project and same-thread evidence", () => {
  const a = signal("a");
  const b = signal("b");
  expect(clusterCorrections([a, { ...b, at: now - studyWindow }], now)).toHaveLength(1);
  for (const second of [{ ...b, at: now - studyWindow - 1 }, { ...b, at: now + 1 },
    { ...b, project: "other" }, { ...a, id: "another" }]) {
    expect(clusterCorrections([a, second], now)).toEqual([]);
  }
});

it("rejects secrets anywhere in the correction, even beyond the excerpt", () => {
  fc.assert(fc.property(fc.string(), tail => {
    for (const prefix of ["sk-", "ghp_", "xoxb-", "Bearer ", "password=", "AKIA", "ASIA9", "-----BEGIN PRIVATE KEY-----",
      "apikey", "api-key", "http:", "https:", "a".repeat(32)]) {
      const text = "No, use pnpm instead of npm. " + prefix + tail;
      expect(sensitive(text)).toBe(true);
      expect(correctionRule(text)).toBeUndefined();
    }
  }));
  expect(sensitive("a".repeat(31))).toBe(false);
});

it("counts one correction when a command is retried, never agent prompts or initial requests", () => {
  const user = { type: "message" as const, id: "user", role: "user" as const, text: "No, use pnpm instead of npm.", createdAt: now };
  const command = { id: "cmd", type: "activity" as const, summary: "tool", createdAt: now,
    details: [{ kind: "command" as const, id: "d", label: "test", command: { displayCommand: "pnpm test" } }] };
  const reply = { ...user, role: "assistant" as const, id: "reply" };
  const rows = correctionSignals({ backend: "codex", threadId: "a", project: "repo" },
    [user, command, reply, user, command, reply, { ...user, id: "auto", origin: { kind: "automation" } }], [], now);
  expect(rows).toMatchObject([{ rule: { policy: "require" as const, action: "use", subject: "pnpm instead of npm" }, kind: "rerun" }]);
});

it("uses declined rationales, never the rejected instruction itself", () => {
  const item = { id: "item", title: "Use npm", status: "declined" as const, updatedAt: now, createdAt: now };
  expect(correctionSignals(signal("t"), [], [
    item, { ...item, resolution: { note: "Use pnpm instead of npm", actor: "user", at: now } },
  ], now)).toMatchObject([{ rule: { policy: "require" as const, action: "use", subject: "pnpm instead of npm" }, kind: "declined" }]);
});

it("rejects ambiguous directives even when a later clause supplies a correction cue", () => {
  for (const text of ["Deploy to production? Never do that.", "Run lint. Never run lint.", "Never run lint?"]) {
    expect(correctionRule(text)).toBeUndefined();
    expect(correctionRule(text, true)).toBeUndefined();
  }
});

it("requires a human resolution for a declined review", () => {
  for (const actor of ["user", "agent", "system"] as const) {
    const rows = correctionSignals(signal("t"), [], [{ id: "i", title: "Title", status: "declined",
      updatedAt: now, createdAt: now, resolution: { actor, at: now, note: "Use pnpm instead of npm" } }], now);
    expect(rows.length).toBe(Number(actor === "user"));
  }
});

it("permits UUIDs as citations but never as free-form evidence", () => {
  fc.assert(fc.property(fc.uuid(), fc.uuid(), (a, b) => {
    expect(clusterCorrections([signal(a), signal(b)], now).length).toBe(Number(a !== b));
    expect(correctionRule("Never use " + a)).toBeUndefined();
  }));
});

it("keeps a negative instruction distinct and canonicalizes equivalent redirects", () => {
  const a = correctionRule("No, use pnpm, not npm.");
  expect(a).toEqual({ policy: "require", action: "use", subject: "pnpm instead of npm" });
  expect(correctionRule("Actually, use pnpm rather than npm.")).toEqual(a);
  expect(correctionRule("Don't use pnpm.")).toEqual({ policy: "forbid", action: "use", subject: "pnpm" });
});

it("uses one generation per adoption, independent of source order, changing counts and duplicate deliveries", () => {
  const key = clusterCorrections([signal("a"), signal("b")], now)[0]!.key;
  const outcome = { key, at: now - 5, todoId: "adopted", status: "adopted" };
  const reads = [
    { project: "local", times: [now - 10, now] },
    { project: "local", times: [now - 9, now - 8] },
    { project: "outside", times: [now - 20, now] },
  ];
  const samples = (ids: number[], history = outcome) => correctionReport([
    { ...signal("a"), at: now - 5, id: "old" },
    ...ids.map(id => ({ ...signal("a"), id: String(id) })),
  ], now, new Set(), () => [history], reads).recurrences;
  const generation = samples([0])[0]!.key;
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 16 }), { minLength: 1, maxLength: 48 }), ids => {
    const matches = samples(ids);
    expect(matches).toEqual(samples([...ids, ...ids].reverse()));
    expect(matches).toMatchObject([{ key: generation, runs: new Set(ids).size }]);
    expect(matches[0]!.summary).toContain("Before 1 correction / 2 threads read");
    expect(matches[0]!.summary).toContain(" / 1 thread read");
    expect(matches[0]!.citations).toEqual([{ backend: "codex", threadId: "a" }]);
  }), { numRuns: 20 });
  expect(samples([1], { ...outcome, status: "dismissed" })).toEqual([]);
  expect(samples([1], { ...outcome, status: "drafted" })).toEqual([]);
  expect(samples([1], { ...outcome, at: now })).toEqual([]);
  expect(samples([1], { ...outcome, todoId: "second" })[0]?.key).not.toBe(generation);
});

it("keeps a shared adoption in one scope and separates declined findings from thread reads", () => {
  const projects = new Set(["/private/library", "/private/app"]);
  const rows = [...projects].map((project, i) => ({ ...signal("t" + i), project }));
  const root = correctionReport(rows, now, projects, () => []).corrections[0]!;
  const history = { key: root.key, status: "adopted", at: now - studyWindow - 1, todoId: "first" };
  const result = correctionReport([...rows, { ...rows[0]!, id: "r", kind: "declined" }], now, projects, () => [history],
    [...projects, "elsewhere"].map(project => ({ project, times: [now, now] })));
  expect(result.corrections).toEqual([]);
  expect(result.recurrences).toHaveLength(1);
  const [repeat] = result.recurrences;
  expect(repeat?.summary).toContain("baseline unavailable");
  expect(repeat?.summary).toContain("After 2 corrections / 2 threads read");
  expect(repeat?.summary).toContain("2 projects");
  expect(repeat?.summary).toContain("A 2, B 1");
  expect(JSON.stringify(result)).not.toContain("private");
});

it("excludes locally settled and suppressed projects from shared reads even without current signals", () => {
  const projects = new Set(["app", "lib", "quiet", "newer"]);
  const rows = [...projects].map(project => ({ ...signal(project), project }));
  const root = correctionReport(rows, now, projects, () => []).corrections[0]!;
  const outcomes = [{ key: root.key, status: "adopted", at: now - 5, todoId: "shared" },
    ...rows.slice(2).map(row => ({
      key: clusterCorrections([row, { ...row, threadId: "other" }], now)[0]!.key,
      status: row.project === "quiet" ? "dismissed" : "adopted", at: now - 2, todoId: row.project,
    }))];
  const result = correctionReport(rows.slice(0, 2), now, projects, keys => outcomes.filter(o => keys.includes(o.key)),
    [...projects].map(project => ({ project, times: [now, now] })));
  expect(result.recurrences[0]?.summary).toContain("After 2 corrections / 2 threads read");
});
