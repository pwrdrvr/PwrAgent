import fc from "fast-check";
import { expect, it, onTestFinished } from "vitest";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { ensureThreadSubAgentSchema, THREAD_SUB_AGENTS_MOVED_META_KEY } from "../state/thread-sub-agents";
import { ensureThreadUsageActivitySchema, THREAD_USAGE_ACTIVITIES_MOVED_META_KEY } from "../state/thread-usage-activities";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const first = { backend: "codex", threadId: "first" } as const;
const second = { backend: "codex", threadId: "second" } as const;
const prKey = "github.com/org/repo#42";

async function election() {
  const db = openInMemoryStateDb();
  onTestFinished(() => db.close());
  const store = new SqliteOverlayStore(db);
  for (const [index, thread] of [first, second].entries()) {
    await store.setThreadPrAutoDispatchEnabled({ ...thread, enabled: true });
    await store.syncThreadPrAutoDispatchCandidates({ ...thread, prKeys: [prKey], now: index + 1 });
  }
  return { db, store };
}

// A profile upgraded before its background sweep has visited the oldest candidate.
// Listing is an inspection. Only an ordinary overlay read should move a legacy array.
it.each(["selected", "all"] as const)("reads %s Auto-fix candidates without migrating a thread inside a cursor", async scope => {
  const { db } = await election();
  const cards = scope === "selected";
  const field = cards ? "subAgents" : "immutableUsageActivities";
  db.raw.prepare("DELETE FROM meta WHERE key = ?").run(cards ? THREAD_SUB_AGENTS_MOVED_META_KEY : THREAD_USAGE_ACTIVITIES_MOVED_META_KEY);
  db.raw.exec(cards ? "DROP TRIGGER thread_sub_agents_capture_update" : "DROP TRIGGER thread_usage_activities_capture_update");
  db.raw.prepare("UPDATE threads SET payload = json_set(payload, ?, json('[]')) WHERE thread_id = ?")
    .run("$." + field, "codex:first");
  if (cards) ensureThreadSubAgentSchema(db.raw);
  else ensureThreadUsageActivitySchema(db.raw);
  const store = new SqliteOverlayStore(db);
  const legacy = () => db.raw.prepare("SELECT json_type(payload, ?) FROM threads WHERE thread_id = ?")
    .pluck().get("$." + field, "codex:first");
  expect(legacy()).toBe("array");
  const candidates = await store.listPrAutoDispatchCandidates(scope === "selected" ? second : undefined);
  expect(candidates.map(candidate => candidate.threadId)).toEqual(["first", "second"]);
  expect(legacy()).toBe("array");
  await store.getThreadOverlayState(first);
  expect(legacy()).toBeNull();
});

type Change = "detach" | "rejoin" | "keep";

// Checkout verification can finish on either side of a membership change.
// A successful check only covers the candidacy that started it.
async function replay(store: SqliteOverlayStore, scheduler: fc.Scheduler, change: Change) {
  await store.syncThreadPrAutoDispatchCandidates({ ...first, prKeys: [], now: 0 });
  await store.syncThreadPrAutoDispatchCandidates({ ...first, prKeys: [prKey], now: 1 });
  const events: string[] = [];
  const winner = store.getPrAutoDispatchCandidateWinner({
    prKey,
    accepts: candidate => {
      if (candidate.threadId !== first.threadId) return true;
      return scheduler.schedule(Promise.resolve(), "checkout").then(() => {
        events.push("checkout");
        return true;
      });
    },
  });
  const edit = scheduler.schedule(Promise.resolve(), "membership").then(async () => {
    events.push("membership");
    if (change === "keep") return;
    await store.syncThreadPrAutoDispatchCandidates({ ...first, prKeys: [], now: 3 });
    if (change === "rejoin") await store.syncThreadPrAutoDispatchCandidates({ ...first, prKeys: [prKey], now: 4 });
  });
  await scheduler.waitAll();
  const [result] = await Promise.all([winner, edit]);
  expect(events).toHaveLength(2);
  const replaced = change !== "keep" && events[0] === "membership";
  expect(result).toEqual({ ...(replaced ? second : first), prKey, eligibleSince: replaced ? 2 : 1 });
}

it.each(["detach", "rejoin"] as const)("passes over a stale checkout after %s during validation", async change => {
  const { store } = await election();
  await replay(store, fc.schedulerFor([2, 1]), change);
});

it("checks each thread once even when a rejected candidate keeps rejoining", async () => {
  const { store } = await election();
  const checked: string[] = [];
  const winner = await store.getPrAutoDispatchCandidateWinner({
    prKey,
    accepts: async candidate => {
      expect(checked).not.toContain(candidate.threadId);
      checked.push(candidate.threadId);
      await store.syncThreadPrAutoDispatchCandidates({ ...candidate, prKeys: [], now: 3 });
      await store.syncThreadPrAutoDispatchCandidates({ ...candidate, prKeys: [prKey], now: 4 });
      return false;
    },
  });
  expect(checked).toEqual([first.threadId, second.threadId]);
  expect(winner).toBeUndefined();
});

it.each([false, true])("checks a later candidate at its new position after rejoining before checkout (third owner: %s)", async withThird => {
  const { store } = await election();
  const third = { backend: "codex", threadId: "third" } as const;
  if (withThird) {
    await store.setThreadPrAutoDispatchEnabled({ ...third, enabled: true });
    await store.syncThreadPrAutoDispatchCandidates({ ...third, prKeys: [prKey], now: 3 });
  }
  const scheduler = fc.schedulerFor([2, 1]);
  const checked: string[] = [];
  const winner = store.getPrAutoDispatchCandidateWinner({
    prKey,
    accepts: candidate => {
      checked.push(candidate.threadId);
      return candidate.threadId === first.threadId
        ? scheduler.schedule(Promise.resolve(false), "first checkout rejected")
        : true;
    },
  });
  const edit = scheduler.schedule(Promise.resolve(), "second rejoins").then(async () => {
    await store.syncThreadPrAutoDispatchCandidates({ ...second, prKeys: [], now: 4 });
    await store.syncThreadPrAutoDispatchCandidates({ ...second, prKeys: [prKey], now: 5 });
  });
  await scheduler.waitAll();
  const [result] = await Promise.all([winner, edit]);
  const expected = withThird ? third : second;
  expect(result).toEqual({ ...expected, prKey, eligibleSince: withThird ? 3 : 5 });
  expect(checked).toEqual([first.threadId, expected.threadId]);
});

it("only awards a verified candidacy that survives through checkout", async () => {
  const { store } = await election();
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("detach", "rejoin", "keep"),
    (scheduler, change) => replay(store, scheduler, change)), { numRuns: 5 });
});
