import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { OperatorWait } from "@pwragent/shared/operator-waits";
import { EMPTY_INBOX_FLEET, type InboxFleetSnapshot } from "../inbox-fleet";
import { arrangeInboxEntries, inboxEntries, inboxProjectGroups, mergeInboxFleet, type PanelItem } from "../inbox-list";

const target = (owner: string) => owner ? { federationTarget: { scope: "remote" as const, instanceId: owner } } : {};
const wait = (owner: string, id: string, kind: OperatorWait["kind"] = "question"): OperatorWait => ({
  key: `${owner}:${id}`, kind, backend: "codex", threadId: "t", threadKey: `${owner}:t`, title: id, createdAt: 1, ...target(owner),
});
const card = (owner: string, id: string, extra: Partial<ThreadTodo> = {}): ThreadTodo => ({
  id: `${owner}:${id}`, backend: "codex", threadId: "t", title: id, kind: "reminder", status: "open", createdAt: 1, updatedAt: 1,
  ...target(owner), ...extra,
});
const snapshot = (owners: InboxFleetSnapshot["owners"]): InboxFleetSnapshot => ({ ...EMPTY_INBOX_FLEET, owners });

const owned = fc.record({ owner: fc.constantFrom("", "mini", "studio"), id: fc.nat(3), copy: fc.constantFrom("window", "owner", "both") });

const owners = fc.subarray(["mini", "studio"]);
it("shows each item once: what each queue that a computer answered holds, and the window's copy of the others", () =>
  fc.assert(fc.property(fc.uniqueArray(owned, { selector: ({ owner, id }) => `${owner}${id}` }), owners, owners, (items, waits, todos) => {
    const here = (kind: "window" | "owner") => items.filter(({ copy }) => copy === kind || copy === "both");
    const merged = mergeInboxFleet(
      { waits: here("window").map(({ owner, id }) => wait(owner, `${id}`)), todos: here("window").map(({ owner, id }) => card(owner, `${id}`)) },
      // One queue can fail while the other answers.
      snapshot(new Map([...new Set([...waits, ...todos])].map((name) => [name, {
        ...(waits.includes(name) && { waits: here("owner").filter(({ owner }) => owner === name).map(({ owner, id }) => wait(owner, `${id}`)) }),
        ...(todos.includes(name) && { todos: here("owner").filter(({ owner }) => owner === name).map(({ owner, id }) => card(owner, `${id}`)) }),
      }]))),
      { threadKey: "another thread", staleIds: new Set() },
    );
    const expected = (answered: readonly string[]) => items.filter(({ owner, copy }) => copy === "both" || copy === (answered.includes(owner) ? "owner" : "window"))
      .map(({ owner, id }) => `${owner}:${id}`).sort();
    expect(merged.waits.map(({ key }) => key).sort()).toEqual(expected(waits));
    expect(merged.todos.map(({ id }) => id).sort()).toEqual(expected(todos));
  }), { numRuns: 100 }));

it("keeps requests that only this window derives, the open thread's own cards, and filed stale cards out", () => {
  const blocked = wait("mini", "blocked", "dependency");
  const fresh = card("mini", "mine", { title: "As the thread shows it" });
  const merged = mergeInboxFleet({ waits: [blocked], todos: [fresh] }, snapshot(new Map([["mini", {
    waits: [], todos: [card("mini", "mine"), card("mini", "old", { threadId: "u" }), card("mini", "new", { threadId: "u" })],
  }]])), { threadKey: "remote:mini:codex:t", staleIds: new Set(["mini:old"]) });
  expect(merged.waits).toEqual([blocked]);
  expect(merged.todos.map(({ id, title }) => [id, title])).toEqual([["mini:mine", "As the thread shows it"], ["mini:new", "new"]]);
});

const repository = fc.constantFrom("github.com/acme/app", "github.com/other/app", undefined);
const placed = fc.record({ owner: fc.constantFrom("", "mini"), folder: fc.constantFrom("one", "two", undefined), repository, at: fc.nat(4) });

it("orders by open time in both directions and filters by repository, never by folder name", () =>
  fc.assert(fc.property(fc.array(placed, { maxLength: 12 }), fc.nat(5), (rows, pick) => {
    // One folder on one computer has one repository.
    const repositories = new Map<string, string | undefined>();
    for (const { owner, folder, repository: name } of rows) if (!repositories.has(`${owner}/${folder}`)) repositories.set(`${owner}/${folder}`, name);
    const items = rows.map((row, index): PanelItem => {
      const todo = card(row.owner, `${index}`, { createdAt: row.at, updatedAt: 99 - index, ...(row.folder ? { sourceProject: {
        key: row.folder, label: "app", path: `/${row.folder}`, repositoryKey: repositories.get(`${row.owner}/${row.folder}`) } } : {}) });
      return { type: "todo", key: todo.id, todo };
    });
    const entries = inboxEntries(items, () => undefined);
    const groups = inboxProjectGroups(entries, (owner) => owner || "This Mac");
    // Oracle: what makes two items one project, written without the grouping code.
    const identity = ({ owner, folder }: (typeof rows)[number]) => !folder ? "none"
      : repositories.get(`${owner}/${folder}`) ?? `${owner}/${folder}`;
    expect(groups.map(({ count }) => count).reduce((sum, count) => sum + count, 0)).toBe(rows.length);
    expect(groups).toHaveLength(new Set(rows.map(identity)).size);
    const newest = arrangeInboxEntries(entries, { arrangement: "newest", groups });
    const oldest = arrangeInboxEntries(entries, { arrangement: "oldest", groups });
    const times = (list: typeof entries) => list.map(({ openedAt }) => openedAt);
    expect(times(newest)).toEqual(rows.map(({ at }) => at).sort((a, b) => b - a));
    expect(times(oldest)).toEqual(rows.map(({ at }) => at).sort((a, b) => a - b));
    // Equal times keep one order, whatever order the computers answered in.
    expect(arrangeInboxEntries([...entries].reverse(), { arrangement: "newest", groups }).map(({ key }) => key)).toEqual(newest.map(({ key }) => key));
    const row = rows[pick % Math.max(1, rows.length)];
    if (!row) return;
    const entry = entries[rows.indexOf(row)]!;
    const group = groups.find(({ members }) => members.some(({ owner, key }) => owner === entry.owner && key === (entry.project?.key ?? "none")))!;
    expect(arrangeInboxEntries(entries, { arrangement: "newest", groups, project: group }).map(({ key }) => key).sort())
      .toEqual(rows.flatMap((other, index) => identity(other) === identity(row) ? [items[index]!.key] : []).sort());
  }), { numRuns: 100 }));
