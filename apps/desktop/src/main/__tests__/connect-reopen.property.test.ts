import fc from "fast-check";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  ReadError, todoActionDispatch, todoReopenDispatch, todoResolveDispatch, tuple,
} from "../../../../../packages/federation/relay/viewer";
import { madeRevision } from "../../../../../apps/ios/todo-actions";
import { ConnectActions, type ConnectActionsPort } from "../federation/connect-actions";
import { memoryActionReceipts } from "./helpers/connect-receipts";
import { connectOwnerPort } from "../federation/connect-owner";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { connectPhone as phone } from "./helpers/connect-phone";
import { link, thread, topology } from "./helpers/connect-topology";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const running = vi.hoisted(() => ({ service: undefined as unknown }));
vi.mock("../thread-todos/thread-todo-runtime", () => ({ getThreadTodoService: () => running.service }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

// A phone takes back the dismissal of a to-do on the computer it is paired
// with, or on one behind it. The sessions, the owner's port, the to-do service
// and its table are the shipped ones. Only the thread inventory is made up.
const backend = "codex" as const;
const requestId = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");
const pullRequest = "https://github.com/acme/app/pull/7";
let todos: ThreadTodoService, merged = false;

beforeEach(() => {
  const db = openInMemoryStateDb();
  onTestFinished(() => { db.close(); });
  merged = false;
  // The clock stands still, so that only the version tells two changes apart.
  running.service = todos = new ThreadTodoService({ store: new ThreadTodoStore(db), now: () => 1000 });
  todos.setTerminalPullRequestLookup(() => merged ? "merged" : undefined);
});

const raise = (input: Partial<Parameters<ThreadTodoService["add"]>[0]["input"]> = {}) =>
  todos.add({ backend, threadId: thread.id, input: { title: "Check the totals", ...input } }).todo;

async function fleet(version = 16) {
  const { todos: port } = connectOwnerPort({ onEvent: () => () => {} } as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]);
  const { gateway, owners: [owner], reads } = await topology(undefined, undefined, () => ({ todos: port }));
  gateway.grants.set(owner!.id, 7);
  owner!.grants.set(gateway.id, 7);
  await link(gateway, owner!, version);
  return { gateway, reads, owner: owner!.id };
}

type Viewer = Awaited<ReturnType<typeof phone>>["viewer"];
/** The phone's calls to one computer, and what it hears. */
function caller(viewer: Viewer, gateway: string, remote?: string) {
  const send = async (params: Promise<Map<number, DetCbor>>) => {
    try {
      return { made: madeRevision(await viewer.read("command.dispatch", await params, remote)) };
    } catch (error) {
      if (!(error instanceof ReadError)) throw error;
      return { code: error.code, detail: error.detail };
    }
  };
  // Keep the original creation time on every redelivery. Card revisions
  // use the service's fixed test clock, admission uses the owner's clock.
  const owner = remote ?? gateway, createdAt = Date.now();
  return {
    dismiss: (n: number, { id, updatedAt }: Pick<ThreadTodo, "id" | "updatedAt">) => send(todoResolveDispatch(owner, thread, requestId(n), createdAt, id, updatedAt)),
    reopen: (n: number, id: string, made: number) => send(todoReopenDispatch(owner, thread, requestId(n), createdAt, id, made)),
    done: (n: number, { id, updatedAt }: ThreadTodo) => send(todoActionDispatch(owner, thread, requestId(n), createdAt, id, updatedAt, "done")),
  };
}
const places = [["the paired computer", false], ["a computer behind it", true]] as const;

it.each(places)("opens a dismissed card again on %s, once", async (_, behind) => {
  const { gateway, reads, owner } = await fleet();
  const { viewer } = await phone(gateway, reads, 15n);
  expect(viewer.reopen).toBe(true);
  const { dismiss, reopen } = caller(viewer, gateway.id, behind ? owner : undefined);
  const card = raise({ detail: "Before Friday", items: ["Read the diff"] });
  const { made } = await dismiss(1, card);
  expect(todos.get(card.id)).toMatchObject({ status: "dismissed", updatedAt: made });
  // The two commands share a tag. Undo must have its own request ID.
  expect((await reopen(1, card.id, made!)).code).toBe(E.ERR_CONFLICT);
  const back = await reopen(2, card.id, made!);
  expect(todos.get(card.id)).toEqual({ ...card, updatedAt: back.made });
  expect(back.made).toBeGreaterThan(made!);
  expect(await dismiss(1, card)).toEqual({ made });
  expect(todos.get(card.id).status).toBe("open");
  // Its answer was lost, and the desktop dismissed the card meanwhile.
  todos.resolve({ id: card.id, status: "dismissed" });
  expect(await reopen(2, card.id, made!)).toEqual(back);
  expect(todos.get(card.id).status).toBe("dismissed");
});

it("keeps separate dismissal and Undo receipts after 128 more actions and a cold restart", async () => {
  const { actionReceipts, counts } = memoryActionReceipts();
  const owner = "studio", created = Date.now();
  const caller = { owner, receipts: "phone", allows: () => true };
  const effects: string[] = [];
  const open = () => new ConnectActions({
    actionReceipts,
    index: async () => ({ threads: [{ id: thread.id, source: backend }] }),
    todos: {
      resolve: async ({ id, status }: { id: string; status: string }) => {
        effects.push(id + ":" + status);
        return { updatedAt: 10 + effects.length };
      },
    },
  } as unknown as ConnectActionsPort, () => {});
  const live = open();
  const dismiss = await todoResolveDispatch(owner, thread, requestId(1), created, "card", 10);
  const undo = await todoReopenDispatch(owner, thread, requestId(2), created, "card", 11);
  const send = async (handler: ConnectActions, request: typeof dismiss) =>
    madeRevision(await handler.command("todo.resolve", true, request, caller));
  expect(await send(live, dismiss)).toBe(11);
  expect(await send(live, undo)).toBe(12);
  expect(effects).toEqual(["card:dismissed", "card:open"]);
  for (let i = 0; i < 128; i++) {
    const other = await todoResolveDispatch(owner, thread, requestId(3 + i), created, "other-" + i, 10);
    expect(await send(live, other)).toBe(13 + i);
  }
  const cold = open();
  for (const handler of [live, cold]) {
    expect(await send(handler, undo)).toBe(12);
    expect(await send(handler, dismiss)).toBe(11);
    expect(effects).toHaveLength(130);
  }
  const lookup = (request: typeof dismiss, scope = caller) => cold.command("todo.resolve", false,
    tuple("todo.resolve", owner, request.get(3), request.get(6)), scope);
  await expect(lookup(undo, { ...caller, allows: () => false })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await expect(lookup(undo, { ...caller, receipts: "other" })).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(madeRevision(await lookup(dismiss))).toBe(11);
  expect(madeRevision(await lookup(undo))).toBe(12);
  expect(counts).toEqual({ reads: 3 * 130 + 4 + 3, writes: 2 * 130 });
});

it.each(places)("says why a dismissal on %s cannot be taken back", async (_, behind) => {
  const { gateway, reads, owner } = await fleet();
  const { dismiss, reopen, done } = caller((await phone(gateway, reads, 15n)).viewer, gateway.id, behind ? owner : undefined);
  const merge = raise({ action: { type: "merge_pull_request", pullRequest } });
  const { made } = await dismiss(1, merge);
  merged = true;
  expect(await reopen(2, merge.id, made!)).toEqual({ code: E.ERR_CONFLICT,
    detail: "This pull request is already merged and cannot be reopened as a merge to-do." });

  const plan = raise({ key: "plan" }), dropped = await dismiss(3, plan);
  raise({ key: "plan", title: "Another plan" });
  expect(await reopen(4, plan.id, dropped.made!)).toEqual({ code: E.ERR_CONFLICT,
    detail: "The thread raised a newer card with the same key. Resolve that one instead." });

  // Undo is for a dismissal. A card that was done stays done.
  const note = raise(), finished = await done(5, note);
  expect(await reopen(6, note.id, finished.made!)).toMatchObject({ code: E.ERR_CONFLICT, detail: "This to-do changed after you dismissed it." });
  expect(todos.get(note.id).status).toBe("done");
});

it("never sends it to a computer or through a gateway on CONNECT v15, and dismisses there as before", async () => {
  const { gateway, reads, owner } = await fleet(15);
  const current = await phone(gateway, reads, 15n);
  const card = raise(), remote = caller(current.viewer, gateway.id, owner);
  const { made } = await remote.dismiss(1, card);
  expect(gateway.connectBridge.ownerVersion(current.session, owner)).toBe(15);
  expect((await remote.reopen(2, card.id, made!)).code).toBeDefined();
  const { viewer } = await phone(gateway, reads, 15n, undefined, true, 15);
  expect(viewer.reopen).toBe(false);
  await expect(caller(viewer, gateway.id).reopen(3, card.id, made!)).resolves.toHaveProperty("code");
  await expect(caller(viewer, gateway.id, owner).reopen(4, card.id, made!)).rejects.toThrow("Invalid PWF3 value");
  expect(todos.get(card.id).status).toBe("dismissed");
});

it("takes nothing back for a phone that may only reply", async () => {
  const { gateway, reads } = await fleet();
  const card = raise(), made = todos.resolve({ id: card.id, status: "dismissed" }).updatedAt;
  const { viewer } = await phone(gateway, reads, 7n);
  expect((await caller(viewer, gateway.id).reopen(1, card.id, made)).code).toBe(E.ERR_SCOPE_DENIED);
  expect(todos.get(card.id).status).toBe("dismissed");
});

// The model: a dismissal can be taken back while nothing has happened to the
// card since, by anyone, and nothing else can. A request acts at most once.
type Op = { phone: "dismiss" | "undo" | "again" } | { desktop: "open" | "dismissed" | "done" | "check" } | { stale: number };
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ phone: fc.constantFrom("dismiss" as const, "undo" as const, "again" as const) }) },
  { weight: 4, arbitrary: fc.record({ desktop: fc.constantFrom("open" as const, "dismissed" as const, "done" as const, "check" as const) }) },
  { weight: 1, arbitrary: fc.record({ stale: fc.integer({ min: -2, max: 2 }) }) },
);

it.each(places)("takes back exactly the dismissal it names on %s, whatever happens in between", async (_, behind) => {
  const { gateway, reads, owner } = await fleet();
  const { viewer } = await phone(gateway, reads, 15n);
  const { dismiss, reopen } = caller(viewer, gateway.id, behind ? owner : undefined);
  let sent = 0;
  await fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 14, size: "max" }), async ops => {
    const { id, items } = raise({ items: ["One"] });
    // What this phone was told that its last dismissal made, and its last Undo.
    let made: number | undefined, undone: { n: number; made: number; answer: unknown } | undefined;
    for (const step of ops) {
      const before = todos.get(id);
      if ("desktop" in step) {
        if (step.desktop === "check") {
          if (before.status === "open") todos.setItemsChecked({ id, check: [items![0]!.id], uncheck: [] });
        } else todos.resolve({ id, status: step.desktop, allowOpenItems: true });
        continue;
      }
      if ("phone" in step && step.phone === "again") {
        // The answer was lost. The same request finds out, and does nothing.
        if (undone) expect(await reopen(undone.n, id, undone.made)).toEqual(undone.answer);
        expect(todos.get(id)).toEqual(before);
        continue;
      }
      if ("phone" in step && step.phone === "dismiss") {
        const answer = await dismiss(++sent, before);
        if (before.status === "open") made = answer.made;
        expect(todos.get(id).status).toBe(before.status === "open" ? "dismissed" : before.status);
        continue;
      }
      if (made === undefined) continue;
      const names = made + ("stale" in step ? step.stale : 0), n = ++sent;
      const answer = await reopen(n, id, names), after = todos.get(id);
      if (before.status === "dismissed" && before.updatedAt === names) {
        expect(after).toMatchObject({ status: "open", updatedAt: answer.made });
        undone = { n, made: names, answer };
      } else {
        expect(answer).toMatchObject({ code: E.ERR_CONFLICT, detail: expect.stringMatching(/already open|changed after/) });
        expect(after).toEqual(before);
      }
    }
    todos.resolve({ id, status: "done", allowOpenItems: true });
  }), { numRuns: 5, examples: [
    [[{ phone: "dismiss" }, { desktop: "open" }, { desktop: "dismissed" }, { phone: "undo" }]],
    [[{ phone: "dismiss" }, { phone: "undo" }, { desktop: "dismissed" }, { phone: "again" }, { phone: "undo" }]],
    [[{ phone: "dismiss" }, { desktop: "open" }, { desktop: "done" }, { phone: "undo" }]],
  ] });
}, 20_000);
