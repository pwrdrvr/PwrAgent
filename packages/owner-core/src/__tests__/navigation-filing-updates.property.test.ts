import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationQuerySnapshot, replaceNavigationQueryMember, replaceNavigationQueryRows } from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

function row(id: string): NavigationThreadSummary {
  return { id, title: id, titleSource: "explicit", source: "codex", updatedAt: 1,
    linkedDirectories: [], inbox: { inInbox: true } };
}

const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 100,
  attentionView: { id: "filing", promoteOnTurnEnd: true }, query: { kind: "lens", lens: "attention" } };

function directory(key: string, ids: string[]) {
  return { key, kind: "directory" as const, label: key, path: "/" + key,
    needsAttentionCount: 0, threadKeys: ids.map((id) => "codex:" + id) };
}

type Operation = "add" | "remove" | "file" | "restore";

async function replay(archivedProjectSize: number, operations: readonly Operation[], initiallyFiled = false) {
  const unrelated = Array.from({ length: archivedProjectSize }, (_, i) => ({ ...row("filed-" + i), settledAt: 1 }));
  let tick = 1;
  let index = createNavigationQuerySnapshot({ observedAt: tick, threads: [{ ...row("parent"), ...(initiallyFiled ? { settledAt: 1 } : {}) }, ...unrelated],
    directories: [directory("working", ["parent"]), directory("archive", unrelated.map((item) => item.id))] });
  const store = new NavigationQueryStore();
  const children: Array<{ id: string; settled: boolean }> = [];
  let filed = initiallyFiled;
  const check = async () => {
    const page = await store.readPage({ incremental: true, scopeKey: "owner", request, loadIndex: async () => index });
    const ids = [
      ...(filed ? [] : ["parent"]),
      ...children.filter((child) => !child.settled).map((child) => child.id),
    ].sort();
    expect({ ids: page.entries.map((item) => item.row.id).sort(), review: page.counts.review }).toEqual({ ids, review: ids.length });
  };
  await check();
  const keys = index.directories[1]!.threadKeys;
  const original = Array.prototype.map;
  let visits = 0;
  const spy = vi.spyOn(Array.prototype, "map").mockImplementation(function (this: unknown[], iteratee, receiver) {
    if (this === keys) visits += this.length;
    return original.call(this, iteratee, receiver);
  });
  try {
    for (const command of operations) {
      tick++;
      if (command === "file" || command === "restore") {
        filed = command === "file";
        const updates = new Map<number, NavigationThreadSummary>([
          [0, { ...row("parent"), ...(filed ? { settledAt: tick } : {}) }],
        ]);
        for (const [idx, child] of children.entries()) {
          child.settled = filed;
          updates.set(1 + archivedProjectSize + idx, {
            ...row(child.id),
            parentThreadId: "parent",
            ...(filed ? { settledAt: tick } : {}),
          });
        }
        index = replaceNavigationQueryRows(index, updates, new Set(), tick, new Map());
      } else {
        if (command === "remove" && !children.length) continue;
        const adding = command === "add";
        const entry = adding ? { id: "child-" + tick, settled: filed } : children.pop()!;
        if (adding) children.push(entry);
        const child = { ...row(entry.id), parentThreadId: "parent", ...(entry.settled ? { settledAt: tick } : {}) };
        index = replaceNavigationQueryMember(index, child, adding ? undefined : index.threads.length - 1,
          { position: 0, row: directory("working", ["parent", ...children.map((c) => c.id)]) }, new Set(), tick);
      }
      await check();
    }
  } finally {
    spy.mockRestore();
  }
  return visits;
}

it.each([false, true])("does not revisit an unrelated project on isolated child edits (parent filed: %s)", async (filed) => {
  expect(await replay(8, ["add", "add", "remove", "add"], filed)).toBe(0);
});

it("matches the unread tray model across membership edits, filing, and repeated observations", async () => {
  const operations = fc.array(fc.constantFrom<Operation>("add", "remove", "file", "restore"),
    { minLength: 6, maxLength: 22, size: "max" });
  await fc.assert(fc.asyncProperty(operations, async (commands) => {
    await replay(3, commands);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it.each([
  { childSettled: true, filed: true },
  { childSettled: false, filed: false },
])("tracks per-thread filing on insertion independently of a settled parent (childSettled: $childSettled)", async ({
  childSettled, filed,
}) => {
  const parent = { ...row("parent"), settledAt: 1 };
  const index = createNavigationQuerySnapshot({ observedAt: 1, threads: [parent], directories: [directory("working", ["parent"])] });
  const child = { ...row("child"), parentThreadId: parent.id, ...(childSettled ? { settledAt: 2 } : {}) };
  const next = replaceNavigationQueryMember(index, child, undefined, {
    position: 0, row: directory("working", ["parent", "child"]),
  }, new Set(), 2);
  const page = await new NavigationQueryStore().readPage({ incremental: true, scopeKey: "owner", request, loadIndex: async () => next });
  expect(page.entries.map((entry) => entry.row.id)).toEqual(filed ? [] : ["child"]);
  expect(page.counts.review).toBe(Number(!filed));
});
