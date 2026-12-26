import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { decodeInboxReply, encodeInboxCall, inboxPageLimit, type InboxCall } from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { ConnectTodoPort } from "../federation/connect-actions";
import { ConnectInbox, type ConnectInboxPort } from "../federation/connect-inbox";

const index = { directories: [], threads: [{ id: "t", source: "codex", title: "Thread", linkedDirectories: [], inbox: { inInbox: false } }],
} as unknown as NavigationQueryIndex;
const card = (id: string, createdAt: number, extra: Partial<ThreadTodo> = {}) => ({ id, backend: "codex", threadId: "t", title: id,
  kind: "reminder", status: "open", createdAt, updatedAt: createdAt, ...extra }) as ThreadTodo;

function owner() {
  const todos: ThreadTodo[] = [];
  const port = { requests: vi.fn(() => ({ serverRequests: [], questions: [] })), todos: vi.fn(() => todos),
    dependencies: vi.fn(() => []), replied: new Map(), queued: () => [],
    entries: vi.fn(async () => []) } as unknown as ConnectInboxPort;
  const inventory = vi.fn(async () => index);
  const inbox = new ConnectInbox(port, {} as ConnectTodoPort, inventory);
  const caller = { receipts: "phone", allows: () => true, decides: () => true };
  const list = async (call: Omit<InboxCall & { tag: "list" }, "tag">) => {
    const reply = await inbox.call(encodeInboxCall({ tag: "list", ...call }), caller, new AbortController().signal);
    return { page: decodeInboxReply("list", reply), bytes: encodeCbor(reply).length };
  };
  return { todos, port, inventory, inbox, list };
}

type Step = { open: number } | { close: number } | { touch: number };
const step: fc.Arbitrary<Step> = fc.oneof(
  // Few distinct times, so many items open at the same one.
  fc.record({ open: fc.nat(3) }), fc.record({ close: fc.nat(20) }), fc.record({ touch: fc.nat(20) }),
);

async function pages(initial: number[], between: Step[][], limit: number, oldestFirst: boolean) {
  const { todos, list } = owner();
  let made = 0;
  const open = (time: number) => { todos.push(card("todo-" + (made++ * 7919 % 1000), time)); };
  initial.forEach(open);
  const always = new Map(todos.map(todo => [todo.id, todo]));
  const read: { key: string; openedAtMs: number }[] = [];
  let after: (InboxCall & { tag: "list" })["after"];
  for (let i = 0; i < 40; i++) {
    const { page } = await list({ limit, ...(oldestFirst && { oldestFirst: true as const }), ...(after && { after }) });
    read.push(...page.items);
    after = page.next;
    if (!after) break;
    for (const change of between[i] ?? []) {
      if ("open" in change) open(change.open);
      else if ("close" in change) {
        const [gone] = todos.splice(change.close % Math.max(1, todos.length), 1);
        if (gone) always.delete(gone.id);
      } else if (todos.length) {
        // The thread moved on, or the card was edited. It opened when it opened.
        const at = change.touch % todos.length;
        todos[at] = { ...todos[at]!, updatedAt: 9000 + i };
      }
    }
  }
  expect(after).toBeUndefined();
  const keys = read.map(({ key }) => key);
  expect(new Set(keys).size).toBe(keys.length);
  const sign = oldestFirst ? 1 : -1;
  for (let i = 1; i < read.length; i++) expect(sign * (read[i]!.openedAtMs - read[i - 1]!.openedAtMs)).toBeGreaterThanOrEqual(0);
  for (const id of always.keys()) expect(keys.some(key => key.endsWith(id))).toBe(true);
}

it("pages over every item that stays open once, in open order, while others open, close and change", () =>
  fc.assert(fc.asyncProperty(fc.array(fc.nat(3), { maxLength: 12 }), fc.array(fc.array(step, { maxLength: 3 }), { maxLength: 12 }),
    fc.integer({ min: 1, max: 4 }), fc.boolean(), pages), { numRuns: 60 }));

it("bounds a page and reads each source once, whatever waits", async () => {
  const sizes: number[] = [];
  for (const count of [64, 128, 256, 512]) {
    const { todos, list, port, inventory } = owner();
    for (let i = 0; i < count; i++) todos.push(card("todo-" + String(i).padStart(4, "0"), 1_000_000 + i, { action: { type: "start_thread", prompt: "x".repeat(20_000) } as ThreadTodo["action"] }));
    const { page, bytes } = await list({});
    expect([page.items.length, page.total]).toEqual([inboxPageLimit, count]);
    // One inventory, one queue, one wait and one card read. No transcript.
    expect([inventory, port.requests, port.dependencies, port.todos, port.entries].map(read => vi.mocked(read).mock.calls.length)).toEqual([1, 1, 1, 1, 0]);
    sizes.push(bytes);
  }
  // A list never carries a prompt, and more waiting items make no page larger.
  expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThan(16);
  expect(sizes[0]).toBeLessThan(8_000);
});
