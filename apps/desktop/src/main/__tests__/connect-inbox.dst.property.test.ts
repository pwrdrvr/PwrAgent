import { randomUUID } from "node:crypto";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { decodeInboxReply, encodeInboxCall, type InboxCall, type InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { ConnectTodoPort } from "../federation/connect-actions";
import { ConnectInbox, type ConnectInboxPort } from "../federation/connect-inbox";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const index = { directories: [], threads: [{ id: "t", source: "codex", title: "Thread", linkedDirectories: [], inbox: { inInbox: false } }],
} as unknown as NavigationQueryIndex;

type Requests = ReturnType<ConnectInboxPort["requests"]>;
type Shown = InboxReply<"item"> & { subject: string };
type Command =
  | { kind: "read"; phone: number; item: "edit" | "ask" }
  | { kind: "answer"; phone: number; route: number }
  | { kind: "retry"; phone: number; route: number }
  | { kind: "replace" | "resolve" | "close" | "cancel" | "take" }
  | { kind: "run"; steps: number };

const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("read" as const), phone: fc.nat(1), item: fc.constantFrom("edit" as const, "ask" as const) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("answer" as const), phone: fc.nat(1), route: fc.nat(1) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("retry" as const), phone: fc.nat(1), route: fc.nat(1) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("replace" as const, "resolve" as const, "close" as const, "cancel" as const, "take" as const) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 4 }) }) },
);

/**
 * One computer, reached by a phone paired with it and by one that a gateway
 * attests. Every wait the owner makes is a step of its own, so a request can
 * change, close or be answered elsewhere between any two of them.
 */
async function replay(s: fc.Scheduler, commands: readonly Command[]) {
  let edits = 0, asks = 0, sent = 0, pending = 0;
  const state = { edit: undefined as string | undefined, ask: undefined as string | undefined };
  const openEdit = () => { state.edit = "edit-" + edits++; };
  const openAsk = () => { state.ask = "ask-" + asks++; };
  openEdit();
  openAsk();
  const live = new Map<string, string>(), approved: string[] = [], replies: string[] = [];
  const step = <T>(name: string, value: () => T) => s.schedule(Promise.resolve(), name).then(value);
  const port = {
    requests: (): Requests => ({
      // The provider counts its request IDs again from the start, so another request can have the same one.
      serverRequests: state.edit ? [{ backend: "codex", createdAt: 1, notification: { method: "item/fileChange/requestApproval",
        params: { threadId: "t", turnId: "turn", requestId: "1", itemId: state.edit, reason: state.edit } } as AppServerPendingRequestNotification }] : [],
      questions: state.ask ? [{ backend: "codex", threadId: "t", messageId: state.ask, createdAt: 2, questions: [{ title: state.ask, options: null }] }] : [],
    }),
    replied: new Map(), queued: () => [], dependencies: () => [], todos: () => [], todo: async todo => todo,
    entries: () => step("entries", () => []),
    respond: () => {
      if (!state.edit) throw new Error("No pending server request matched");
      approved.push(state.edit);
      state.edit = undefined;
      return step("respond", () => undefined);
    },
    reply: ({ text }) => step("reply", () => {
      const entry = "entry-" + sent++, [ask] = /ask-\d+/.exec(text)!;
      replies.push(ask);
      live.set(entry, ask);
      return entry;
    }),
    replying: entry => live.has(entry),
    dismiss: () => { state.ask = undefined; },
  } satisfies ConnectInboxPort as ConnectInboxPort;
  // As in the app: one for the phones paired here, one for those of a gateway.
  const routes = [0, 1].map(() => new ConnectInbox(port, {} as ConnectTodoPort, () => step("index", () => index)));
  const phones = [0, 1].map(() => ({ shown: undefined as Shown | undefined, last: undefined as { call: InboxCall & { tag: "decide" }; subject: string } | undefined }));
  const told: { subject: string; outcome: string }[] = [];

  const ask = (phone: number, route: number, call: InboxCall) => routes[route]!.call(encodeInboxCall(call),
    { receipts: `phone:${phone}@${route}`, allows: () => true, decides: () => true }, new AbortController().signal);
  const settle = (work: Promise<unknown>) => { pending++; void work.catch(() => {}).finally(() => { pending--; }); };
  const decide = (phone: number, route: number, call: InboxCall & { tag: "decide" }, subject: string) => settle(ask(phone, route, call)
    .then(reply => { told.push({ subject, outcome: decodeInboxReply("decide", reply).outcome }); }));

  const check = () => {
    // Nothing was approved that no phone had on its screen when it said yes.
    expect(approved.filter(edit => !asked.has(edit))).toEqual([]);
    // One question has one answer on its way, whichever way the phones came.
    const waiting = [...live.values()];
    expect(waiting).toEqual([...new Set(waiting)]);
  };
  const asked = new Set<string>();
  for (const op of commands) {
    if (op.kind === "read") {
      const phone = phones[op.phone]!, key = op.item === "edit" ? "request:codex:t:1" : state.ask;
      if (!key) continue;
      settle((async () => {
        const { items } = decodeInboxReply("list", await ask(op.phone, 0, { tag: "list" }));
        const item = items.find(({ kind }) => (kind === "question") === (op.item === "ask"));
        if (!item) return;
        const reply = decodeInboxReply("item", await ask(op.phone, 0, { tag: "item", key: item.key }));
        const [subject] = /(edit|ask)-\d+/.exec(JSON.stringify([reply.request, reply.item.title]))!;
        phone.shown = { ...reply, subject };
      })());
    }
    if (op.kind === "answer") {
      const phone = phones[op.phone]!, { shown } = phone;
      const choice = shown?.request?.choices.find(({ effect }) => effect === "allow");
      if (!shown || !choice) continue;
      const call = { tag: "decide" as const, requestId: randomUUID(), key: shown.item.key, digest: Buffer.from(shown.digest), choice: choice.id,
        ...(shown.request!.fields.length && { answers: shown.request!.fields.map(({ id }) => ({ id, values: ["yes"] })) }) };
      phone.last = { call, subject: shown.subject };
      asked.add(shown.subject);
      decide(op.phone, op.route, call, shown.subject);
    }
    if (op.kind === "retry" && phones[op.phone]!.last) {
      const { call, subject } = phones[op.phone]!.last!;
      decide(op.phone, op.route, call, subject);
    }
    if (op.kind === "replace") openEdit();
    if (op.kind === "resolve") state.edit = undefined;
    if (op.kind === "close") { state.ask = undefined; live.clear(); openAsk(); }
    // The desktop drops the queued answer, or the thread takes it.
    if (op.kind === "cancel") live.clear();
    if (op.kind === "take" && state.ask && [...live.values()].includes(state.ask)) { state.ask = undefined; }
    if (op.kind === "run") for (let i = 0; i < op.steps && s.count(); i++) await s.waitOne();
    check();
  }
  await drainSchedulerUntil(s, () => pending === 0);
  check();
  // What a phone was told happened, happened.
  for (const { subject, outcome } of told) expect(outcome === "replied" ? replies : approved).toContain(subject);
}

it("answers each request once, and only as the phone read it, in any order of changes and routes", () =>
  fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(command, { maxLength: 24, size: "max" }), replay), { numRuns: dstRunCount(20) }));
