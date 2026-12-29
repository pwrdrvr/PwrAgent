import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  DreamingReader, dreamingRows, dreamingScope, dreamingCount, reviewEvidence, oldDreamingScan, reviewSummary, dreamingScanLabel, latestDreamingScan, groupSummary, readFactoryDreaming, recheckCard, worktreeBlock,
  type DreamingApi, type RankedProposal,
} from "../factory-dreaming";

const actor = { backend: "codex", threadId: "dreamer" } as const;
const project = { key: "a", label: "A", path: "/a" };
const projects = new Map([[project.key, project]]);
const card: ThreadTodo = {
  ...actor, id: "1", key: "dream-build-" + "1".repeat(64), kind: "handoff", status: "open", sourceProject: project,
  createdAt: 1, updatedAt: 2, title: "Fix", action: { type: "start_thread", workMode: "worktree", executionMode: "default", prompt: "Fix one script" },
};
const proposal: RankedProposal = {
  affectedRuns: 1, errors: 0, threads: 1, title: "Fix", key: "dream-build-" + "1".repeat(64), projectKey: "a", kind: "script", detail: "", plan: "",
  verification: [], status: "open", todoId: "1", failures: 1, retries: 2, lastAt: 1,
  source: "workflow", slug: "verify", runs: 4, micros: 0, tokens: 100,
};

it("only treats the full tracked set with a local project as all projects", () => {
  const choices = [project, { ...project, key: "remote", remoteOnly: true as const }, { ...project, key: "b" }];
  fc.assert(fc.property(fc.shuffledSubarray(["a", "remote", "b", "missing"]), include => {
    const selected = dreamingScope(choices, include.length ? { include, exclude: [] } : undefined);
    const all = include.length === choices.length && !include.includes("missing");
    expect(selected).toEqual(!include.length || all ? "" : include.length === 1 && ["a", "b"].includes(include[0]!) ? include[0] : undefined);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
  const remote = choices.filter(p => p.key === "remote");
  expect(dreamingScope(remote)).toBeUndefined();
  expect(dreamingScope(remote, { include: ["remote"], exclude: [] })).toBeUndefined();
  expect(dreamingScope([project], { include: ["a"], exclude: [] })).toBe("a");
  expect(dreamingScope(choices, { include: [], exclude: ["a", "remote", "b"] })).toBeUndefined();
});

it("counts an open finding only once across native cards and rankings, in linear work", () => {
  for (const n of [64, 128, 256]) {
    let reads = 0;
    const cards = Array.from({ length: n }, (_, i) => ({
      ...card, get id() { reads++; return String(i); }, key: "dream-build-" + String(i).padStart(64, "0"),
    }));
    const proposals = cards.map(row => ({ ...proposal, key: row.key, todoId: row.id }));
    const count = dreamingCount([...cards, ...cards], [...proposals, ...proposals]);
    expect(count).toBe(n);
    expect(reads).toBeLessThanOrEqual(n * 8);
  }
});

it("chooses only the latest exact receipt and counts distinct reviews, even on a partial scan", () => {
  const open = [{ todoId: "1", actor, key: "a" }, { todoId: "2", actor, key: "a" }];
  const now = 200000000;
  const scan = { open, actor, sampled: true, at: now, projectKey: "p" };
  const receipts = [scan, { ...scan, at: 10, sampled: false }, { ...scan, projectKey: undefined, targetProjectKey: "p" }];
  fc.assert(fc.property(fc.shuffledSubarray(receipts, { minLength: 3 }), scans => {
    expect(latestDreamingScan({ scans }, "p")).toEqual(scan);
    expect(latestDreamingScan({ scans })).toBeUndefined();
    expect(latestDreamingScan({ scans }, undefined, "p")).toEqual(receipts[2]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
  expect(dreamingScanLabel(scan, now)).toBe("1+");
  expect(dreamingScanLabel({ ...scan, open: [] }, now)).toBe("Partial");
  expect(dreamingScanLabel({ ...scan, open: [] }, now, true)).toBe("Old");
  expect(dreamingScanLabel({ ...scan, open: [], sampled: false }, now + 8 * 86400000)).toBe("Old");
  expect(oldDreamingScan(now, now + 1, undefined, true)).toBe(true);
  expect(dreamingScanLabel({ ...scan, open: [], sampled: false }, now)).toBe("0");
  expect(dreamingScanLabel(scan, now + 2 * 86400000)).toBe("1+");
  expect(dreamingScanLabel(scan, now + 7 * 86400000 + 1)).toBe("1+ old");
  expect(dreamingScanLabel(scan, now + 2000, false, [{ id: "s", projectKey: "p", ...actor, status: "enabled",
    schedule: { kind: "interval", every: 24, unit: "hours" }, nextRunAt: now + 1000 }])).toBe("1+ old");
});

it("ages a scan for any Agent in scope without changing the scheduled owner", async () => {
  const scan = { actor, at: 1, projectKey: "a", open: [], sampled: false };
  for (const other of [{ ...actor, threadId: "second" }, { ...actor, backend: "claude" }]) {
    const missed = { ...other, id: "s", projectKey: "a", status: "enabled", nextRunAt: 2 };
    const read = async (schedules: object[], failed = false) => {
      const data = await readFactoryDreaming(fixture({
        dreaming: async () => ({ evaluations: [], scans: [scan],
          last: failed ? { actor: other, projectKey: "a", at: 2, status: "failed" } : undefined }),
        readDreamingSchedules: async () => ({ schedules, truncated: false }),
      }), false, "a");
      expect(data.schedule).toEqual(schedules[0]);
      return reviewSummary(data, 3).label;
    };
    expect(await read([], true)).toBe("Old");
    expect(await read([missed])).toBe("Old");
    expect(await read([{ ...missed, nextRunAt: 4 }, { ...missed, id: "own", ...actor }])).toBe("Old");
  }
});

it("reconciles a dismissed preview only with the exact reopened native repair", () => {
  const dismissed = { ...proposal, actor, status: "dismissed" as const };
  expect(dreamingRows([card], [dismissed])).toMatchObject([{ card, proposal: { status: "open" } }]);
  expect(dreamingCount([card], [dismissed])).toBe(1);
  for (const changed of [{ threadId: "other" }, { id: "other" }, { key: "other" }, { status: "dismissed" as const }]) {
    expect(dreamingCount([{ ...card, ...changed }], [dismissed])).toBe(0);
  }
});

it("keeps the newer session preview on refresh, reads bounded owners and never scans implicitly", async () => {
  const actions: string[] = [];
  let reads = 0;
  let at = 1;
  const saved = { actor, at, sampled: false, projectKey: "a", open: Array.from({ length: 200 }, (_, i) => ({
    todoId: String(i), actor: { ...actor, threadId: "agent" + i }, key: String(i),
  })) };
  const api = fixture({
    dreaming: async ({ action }: { action: string }) => {
      actions.push(action);
      return { evaluations: [], scans: [{ ...saved, at }], preview: action === "preview"
        ? { projectKey: "a", proposals: [proposal], sampled: false, candidates: [], estimatedUsd: 0 } : undefined };
    },
    listThreadTodos: async () => { reads++; return { todos: [] }; },
  });
  const reader = new DreamingReader();
  const read = (scan: boolean) => reader.load(api, scan, "a", () => {});
  const savedData = await read(false);
  expect(savedData.scan?.at).toBe(at);
  expect(reads).toBeLessThanOrEqual(8);
  expect(savedData.errors.join(" ")).toMatch(/partial/i);
  await read(true);
  expect((await read(false)).preview).toBeDefined();
  at = Date.now() + 1;
  expect((await read(false)).preview).toBeUndefined();
  expect(actions).toEqual(["status", "preview", "status", "status"]);
});

it("retains the last comparison as stale on a failed refresh without enabling run", async () => {
  const reader = new DreamingReader();
  let offline = false;
  const api = fixture({ dreaming: async () => {
    if (offline) throw new Error("offline");
    return { evaluations: [{ id: "adopted" }] };
  } });
  const read = () => reader.load(api, false, undefined, () => {});
  await read();
  offline = true;
  const stale = await read();
  expect(stale.result?.evaluations.map(row => row.id)).toEqual(["adopted"]);
  expect(stale.statusUnavailable).toBe(true);
});

function fixture(extra: object): DreamingApi {
  return {
    dreaming: async () => ({ evaluations: [] }),
    readAutomationSavings: async () => ({}),
    readDreamingSchedule: async () => ({ ...actor, id: "global" }),
    listThreadTodos: async () => ({ todos: [card] }),
    ...extra,
  } as unknown as DreamingApi;
}

it("a profile schedule is not a schedule for a project, even with only one returned row", async () => {
  const data = await readFactoryDreaming(fixture({}), false, "a");
  expect(data.schedule).toBeUndefined();
});

it("a truncated list cannot authorize creating a schedule for an unseen scope", async () => {
  const data = await readFactoryDreaming(fixture({
    readDreamingSchedules: async () => ({ schedules: [{ ...actor, id: "b", projectKey: "b" }], truncated: true }),
  }), false, "a");
  expect(data.scheduleKnown).toBe(false);
});

it("the selected scope agrees with the owner even when the list is reordered", async () => {
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray(["a", "b", "global", "target"]), async keys => {
    const schedules = keys.map(id => ({
      ...actor, id, ...(id === "target" ? { targetProjectKey: "a" } : id === "global" ? {} : { projectKey: id }),
    }));
    const api = fixture({ readDreamingSchedules: async () => ({ schedules, truncated: false }) });
    const data = await readFactoryDreaming(api, false, "a");
    expect(data.schedule?.id).toBe(keys.includes("a") ? "a" : undefined);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("only the last requested read may publish, even on a partial owner failure", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, fail) => {
    const reader = new DreamingReader();
    const observed: number[] = [];
    const requests = [1, 2, 3].map(n => {
      const sources = [{ ...actor, threadId: "checked-" + n, title: "Source thread 1" }];
      const api = fixture({
        readDreamingSchedule: () => scheduler.schedule(Promise.resolve(actor), "schedule " + n),
        dreaming: () => scheduler.schedule(Promise.resolve({ evaluations: [], nextAllowedAt: n,
          reviewSources: [{ todoId: card.id, key: card.key, actor, sources }] }), "status " + n),
        listThreadTodos: () => scheduler.schedule(Promise.resolve({ todos: [card] }), "cards " + n),
        readAutomationSavings: async () => {
          await scheduler.schedule(Promise.resolve(), "savings " + n);
          if (fail) throw new Error("Offline");
          return {};
        },
      });
      return reader.load(api, false, undefined, data => {
        expect(data.errors.length).toBe(fail ? 1 : 0);
        expect(reviewEvidence(data.result?.reviewSources)(data.cards[0])?.sources[0]?.threadId).toBe("checked-3");
        observed.push(data.result!.nextAllowedAt!);
      });
    });
    let done = false;
    const settled = Promise.all(requests).finally(() => { done = true; });
    for (let step = 0; !done && step < 40; step++) {
      if (scheduler.count()) await scheduler.waitOne();
      else await new Promise<void>(resolve => setImmediate(resolve));
    }
    expect(done).toBe(true);
    await settled;
    expect(observed).toEqual([3]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("a changed prompt, project or access cannot reuse a pending confirmation", async () => {
  const read = (row: ThreadTodo) => recheckCard(fixture({ listThreadTodos: async () => ({ todos: [row] }) }), card);
  await expect(read(card)).resolves.toEqual(card);
  for (const patch of [
    { targetProject: { ...project, key: "b" } },
    { action: { ...card.action, prompt: "Another task" } },
    { dispatchDefaults: { threadExecutionMode: "full-access" } },
    { threadId: "changed" }, { key: "changed" }, { status: "done" },
  ]) {
    await expect(read({ ...card, ...patch } as ThreadTodo)).rejects.toThrow("changed");
  }
});

it("only a confirmed local worktree card is eligible", () => {
  expect(worktreeBlock(card, projects)).toBeUndefined();
  for (const patch of [
    { action: { ...card.action, executionMode: undefined } },
    { sourceProject: undefined }, { key: "other" }, { federationTarget: { scope: "remote", instanceId: "x" } },
    { action: { ...card.action, workMode: "local" } }, { status: "dismissed" },
  ]) expect(worktreeBlock({ ...card, ...patch } as ThreadTodo, projects)).toBeTruthy();
});

it("joins ranked proposals and project summaries with one pass per input", () => {
  for (const n of [64, 128, 256]) {
    let visits = 0;
    const cards = Array.from({ length: n }, (_, i) => ({
      ...card, get id() { visits++; return String(i); }, key: "dream-build-" + String(i).padStart(64, "0"),
    }));
    const proposals = Array.from({ length: n }, (_, i) => ({
      ...proposal, todoId: String(i), key: "dream-build-" + String(i).padStart(64, "0"),
    })).reverse();
    const rows = dreamingRows(cards, proposals);
    expect(rows.map(r => r.card?.key)).toEqual(proposals.map(p => p.key));
    const members = cards.map(row => ({ get projectKey() { visits++; return row.key; } }));
    const summary = groupSummary({ name: "Tools", revision: 1, members }, projects);
    expect(summary.keys.size).toBe(n);
    if (process.env.MBT_RUNS) console.log({ n, visits });
    expect(visits).toBeLessThanOrEqual(3 * n);
  }
});

it("reads the last and selected Agents once each, independent of unrelated schedules", async () => {
  const seen: object[] = [];
  const other = { backend: "claude", threadId: "other" };
  const api = fixture({
    readDreamingSchedules: async () => ({
      schedules: [{ ...actor, projectKey: "a", id: "selected", status: "enabled" },
        ...Array.from({ length: 80 }, (_, i) => ({ ...actor, threadId: "x" + i, projectKey: "x" + i }))],
      truncated: false,
    }),
    dreaming: async () => ({
      last: { actor: other, at: 1, status: "completed" }, evaluations: [],
      preview: { projectKey: "a", candidates: [], proposals: [{ ...proposal, actor }], sampled: false, estimatedUsd: 0 },
    }),
    listThreadTodos: async (request: object) => {
      seen.push(request);
      return { todos: [card] };
    },
  });
  const data = await readFactoryDreaming(api, true, "a");
  expect(seen).toEqual([{ ...actor, status: "open" }, { ...other, status: "open" }]);
  expect(data.cards).toEqual([card]);
  expect(dreamingRows(data.cards, data.preview!.proposals!)[0]!.card).toEqual(card);
});

it("does not present a global result as evidence for a narrower request", async () => {
  const api = fixture({ dreaming: async () => ({
    evaluations: [], preview: { candidates: [], sampled: false, estimatedUsd: 0 },
  }) });
  const data = await readFactoryDreaming(api, true, "a");
  expect(data.preview).toBeUndefined();
  expect(data.errors.join(" ")).toContain("different scan scope");
});

it("does not attach a changed Agent's card to a matching to-do id and proposal key", () => {
  const redirected = { ...proposal, actor: { ...actor, threadId: "other" } };
  expect(dreamingRows([card], [redirected])).toEqual([{ proposal: redirected }]);
});

it("brings the Backlog card’s owner into view when neither the schedule nor last run references it", async () => {
  const seen: object[] = [];
  const api = fixture({
    readDreamingSchedule: async () => undefined,
    listThreadTodos: async (request: object) => {
      seen.push(request);
      return { todos: [card] };
    },
  });
  const data = await readFactoryDreaming(api, false, undefined, undefined, card);
  expect(seen).toEqual([{ ...actor, status: "open" }]);
  expect(data.cards).toEqual([card]);
});

it("only falls back to matching preview sources when an owner has no saved record", () => {
  const ref = { actor, key: proposal.key, todoId: card.id };
  const sources = [{ ...actor, threadId: "source", title: "Source thread 1" }];
  const ranked = { ...proposal, actor, sources };
  const near = [{ ...ref, todoId: "2" }, { ...ref, key: "other" },
    { ...ref, actor: { ...actor, backend: "claude" as const } }, { ...ref, actor: { ...actor, threadId: "other" } }];
  fc.assert(fc.property(fc.shuffledSubarray(near), fc.boolean(), (others, gone) => {
    const records = others.map(row => ({ ...row, sources: [{ ...sources[0]!, threadId: "wrong" }] }));
    const resolve = reviewEvidence(gone ? [...records, { ...ref, sources: [], unavailable: 1 }] : records);
    expect(resolve(card, ranked)?.sources).toEqual(gone ? [] : sources);
    for (const change of near) expect(resolve(card, { ...ranked, ...change })?.sources ?? []).toEqual([]);
    expect(resolve(card, { ...ranked, actor: undefined })?.sources ?? []).toEqual([]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 10) });
});

it("joins saved sources once per receipt regardless of card order", () => {
  for (const n of [64, 128, 256]) {
    let reads = 0;
    const records = Array.from({ length: n }, (_, i) => ({
      actor, key: proposal.key, get todoId() { reads++; return String(i); },
      sources: [{ ...actor, threadId: "source" + i, title: "Source thread 1" }],
    }));
    const resolve = reviewEvidence(records);
    for (let i = n - 1; i >= 0; i--) {
      expect(resolve({ ...card, id: String(i) })?.sources[0]?.threadId).toBe("source" + i);
    }
    expect(reads).toBeLessThanOrEqual(n * 2);
  }
});

it("checks every schedule in the exact scan scope, independent of owner and order", () => {
  const scopes = [{ projectKey: "a" }, { targetProjectKey: "a" }, {}];
  for (const scope of scopes) {
    const scan = { ...scope, actor, at: 50, open: [], sampled: false };
    const fresh = { ...scope, ...actor, id: "s", status: "enabled" as const,
      schedule: { kind: "interval" as const, every: 24, unit: "hours" as const }, nextRunAt: 120 };
    const other = { ...actor, id: "t", threadId: "other", status: fresh.status, schedule: fresh.schedule };
    const base = { truncated: false, scheduleKnown: true, cards: [], errors: [] };
    const preview = { ...scope, candidates: [], sampled: false, estimatedUsd: 0,
      coverage: { eligible: 1, read: 1, omitted: 0, failed: 0 } };
    for (const evidence of [{ scan }, { preview, scannedAt: scan.at }]) {
      const data = { ...base, ...evidence, schedule: fresh, schedules: [fresh] };
      for (const alternate of scopes) {
        const expected = alternate === scope ? "Old" : "0";
        for (const condition of [{ nextRunAt: 80 }, { lastRunAt: 80, lastRunStatus: "failed" as const },
          { lastRunAt: 80, lastRunStatus: "cancelled" as const }]) {
          const missed = { ...alternate, ...other, ...condition };
          for (const schedules of [[fresh, missed], [missed, fresh]]) {
            expect(reviewSummary({ ...data, schedules, schedule: schedules[0] }, 100).label).toBe(expected);
          }
          expect(reviewSummary({ ...data, schedules: [fresh, { ...missed, status: "paused" }] }, 100).label).toBe("0");
        }
        for (const status of ["cancelled", "failed"]) {
          const last = { ...alternate, actor: other, at: 81, status };
          expect(reviewSummary({ ...data, result: { evaluations: [], last } }, 100).label).toBe(expected);
        }
      }
    }
  }
});

it("keeps older reviews outside the latest count and distinguishes every empty state", () => {
  const now = 800000000;
  const snapshot = { schedules: [], scheduleKnown: true, truncated: false, cards: [card], errors: [] };
  const preview = { candidates: [], sampled: false, estimatedUsd: 0, projectKey: project.key };
  const coverage = { eligible: 4, read: 4, omitted: 0, failed: 0 };
  const valid = { ...snapshot, scannedAt: now, preview: { ...preview, coverage } };
  const failure = { status: "failed", actor, at: now + 1 };
  expect(reviewSummary(snapshot, now).label).toBe("–");
  expect(reviewSummary({ ...snapshot, preview }, now).label).toBe("–");
  expect(reviewSummary(valid, now).label).toBe("0");
  expect(reviewSummary({ ...valid, preview: { ...preview, coverage: { ...coverage, read: 3, failed: 1 } } }, now).label).toBe("Partial");
  expect(reviewSummary({ ...valid, result: { evaluations: [], last: failure } }, now + 2).label).toBe("0");
  expect(reviewSummary({ ...valid, result: { evaluations: [], last: { ...failure, projectKey: project.key } } }, now + 2).label).toBe("Old");
  expect(reviewSummary({ ...valid, statusUnavailable: true }, now).label).toBe("Old");
});

it("retains a saved correction across previews, without reviving old builders or closed cards", async () => {
  const reviewer = { ...actor, threadId: "reviewer" };
  const row = { actor: reviewer, key: "correction-" + "c".repeat(64), todoId: "rule" };
  const repair = { actor, key: proposal.key, todoId: card.id };
  const reader = new DreamingReader();
  let open = [row, repair];
  let at = 1;
  const api = fixture({
    dreaming: async ({ action }: { action: string }) => ({
      evaluations: [], scans: [{ at, actor, open, sampled: false, projectKey: "a" }],
      preview: action === "preview" ? { projectKey: "a", sampled: false, estimatedUsd: 0, candidates: [],
        coverage: { eligible: 1, read: 1, failed: 0, omitted: 0 } } : undefined,
    }),
    listThreadTodos: async ({ threadId }: { threadId: string }) => ({
      todos: threadId === reviewer.threadId
        ? [{ ...reviewer, id: row.todoId, key: row.key, title: "Correction", status: "open" }] : [card],
    }),
  });
  const read = (scan: boolean) => reader.load(api, scan, "a", () => {});
  expect(reviewSummary(await read(false), 1).label).toBe("2");
  const preview = await read(true);
  expect(preview.cards.map(item => item.id)).toContain(row.todoId);
  expect(reviewSummary(preview, Date.now()).label).toBe("1");
  expect(reviewSummary(await read(false), Date.now()).label).toBe("1");
  at = Date.now() + 1;
  open = [row];
  expect(reviewSummary(await read(false), at).label).toBe("1");
  open = [];
  expect(reviewSummary(await read(false), at).label).toBe("0");
});
