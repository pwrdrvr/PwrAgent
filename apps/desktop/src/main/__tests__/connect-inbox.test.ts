import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { commandIdentity, prepareCommand } from "@pwragent/federation/pwf3-client/commands";
import type { OperatorDecision } from "@pwragent/federation/pwf3-client/operator";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { codexAsyncQuestionItemId, formatCodexAsyncQuestionReply } from "@pwragent/shared/codex-async-questions";
import type { AppServerPendingRequestNotification, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { decodeInboxReply, encodeInboxCall, type InboxCall, type InboxReply } from "@pwragent/shared/contracts/pwf3-registry";
import type { ThreadDependencyOperatorRequest } from "@pwragent/shared/contracts/thread-dependencies";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { ConnectTodoPort } from "../federation/connect-actions";
import { ConnectInbox, type ConnectInboxPort } from "../federation/connect-inbox";
import { answerInbox } from "../../../../../packages/federation/relay/viewer";
import { gatewayId, link, ownerIds, topology } from "./helpers/connect-topology";
import { checkPhoneAddress, connectPhone, pairingHost, phoneIdentity } from "./helpers/connect-phone";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

type Requests = ReturnType<ConnectInboxPort["requests"]>;
type Pending = Requests["serverRequests"][number];
type Question = Requests["questions"][number];

function approval(requestId: string, createdAt: number, params: Record<string, unknown> = {}): Pending {
  return { backend: "codex", createdAt, notification: {
    method: "item/commandExecution/requestApproval",
    params: { threadId: "same", turnId: "turn", requestId, command: "git push " + requestId, cwd: "/work/app", ...params },
  } as AppServerPendingRequestNotification };
}
const question = (messageId: string, createdAt: number): Question => ({ backend: "codex", threadId: "same", messageId, createdAt,
  questions: [{ title: "Which release?", options: ["Beta", "Stable"] }] });
const prompt = "Audit the importer. ".repeat(400);
const card = (id: string, createdAt: number, extra: Partial<ThreadTodo> = {}) => ({ id, backend: "codex", threadId: "same",
  title: "Audit the importer", kind: "handoff", status: "open", createdAt, updatedAt: createdAt + 5,
  action: { type: "start_thread", prompt, executionMode: "full-access" }, ...extra }) as ThreadTodo;

/** One computer's pending work. Only the services that would act on it are fakes. */
function desk(name: string) {
  const state = { serverRequests: [approval(name, 100)] as Pending[], questions: [question("ask-" + name, 300)], todos: [card("card-" + name, 200)],
    dependencies: [] as ThreadDependencyOperatorRequest[], cancelled: new Set<string>(), queue: [] as string[] };
  const respond = vi.fn<ConnectInboxPort["respond"]>(async ({ requestId }) => {
    // The registry gives a request to the first answer and then forgets it.
    if (!state.serverRequests.some(({ notification }) => notification.params.requestId === requestId)) {
      throw new Error("No pending server request matched");
    }
    state.serverRequests = state.serverRequests.filter(({ notification }) => notification.params.requestId !== requestId);
  });
  let sent = 0;
  const reply = vi.fn<ConnectInboxPort["reply"]>(async () => "reply-" + ++sent);
  const dismiss = vi.fn<ConnectInboxPort["dismiss"]>(({ messageId }) => {
    state.questions = state.questions.filter(entry => entry.messageId !== messageId);
  });
  const entries = vi.fn(async (): Promise<AppServerThreadEntry[]> => []);
  const inbox: ConnectInboxPort = {
    requests: () => ({ serverRequests: state.serverRequests, questions: state.questions }),
    dependencies: () => state.dependencies,
    replied: new Map(),
    todos: () => state.todos, todo: async todo => todo, entries, respond, reply, dismiss,
    replying: entry => !state.cancelled.has(entry), queued: () => state.queue,
  };
  return { state, inbox, respond, reply, dismiss, entries };
}

async function connected(version = 11, scopes = 15n, desktop = false) {
  const desks = new Map([gatewayId, ...ownerIds].map(id => [id, desk(id.at(-1)!)]));
  const t = await topology(gatewayId, ownerIds, id => ({ inbox: desks.get(id)!.inbox }), undefined, undefined, desktop);
  const [owner] = t.owners;
  t.gateway.grants.set(owner!.id, 7);
  owner!.grants.set(t.gateway.id, 7);
  const active = await link(t.gateway, owner!, version);
  const paired = pairingHost(t.gateway);
  const dial = (allowed = scopes, user = phoneIdentity()) => connectPhone(paired, t.reads, allowed, user, true, desktop ? undefined : 16);
  const phone = await dial();
  return { ...t, owner: owner!, desks, phone, paired, dial, link: active };
}
type Connected = Awaited<ReturnType<typeof connected>>;
type Viewer = Connected["phone"]["viewer"];
async function ask<K extends InboxCall["tag"]>(viewer: Viewer, owner: string, call: InboxCall & { tag: K }): Promise<InboxReply<K>> {
  const reply = await viewer.read("connect.inbox", encodeInboxCall(call) as Map<number, DetCbor>, owner === gatewayId ? undefined : owner);
  return decodeInboxReply(call.tag, reply) as InboxReply<K>;
}
const list = (viewer: Viewer, owner: string) => ask(viewer, owner, { tag: "list" });
const open = async (viewer: Viewer, owner: string, kind: string) => {
  const { items } = await list(viewer, owner);
  return ask(viewer, owner, { tag: "item", key: items.find(item => item.kind === kind)!.key });
};
const decide = (viewer: Viewer, owner: string, { item, digest }: InboxReply<"item">, choice: string,
  extra: Partial<InboxCall & { tag: "decide" }> = {}) =>
  ask(viewer, owner, { tag: "decide", requestId: randomUUID(), key: item.key, digest: Buffer.from(digest), choice, ...extra });

// The gateway serves its own inbox, and carries another computer's.
describe.each([["its own computer", gatewayId], ["another computer", ownerIds[0]]] as const)("the action inbox of %s", (_name, at) => {
  it("lists everything that waits, newest first, with its place", async () => {
    const { phone, desks } = await connected();
    const page = await list(phone.viewer, at);
    expect(page.items.map(({ kind, openedAtMs }) => [kind, openedAtMs])).toEqual([["question", 300], ["todo", 200], ["approval", 100]]);
    expect(page.items[2]).toMatchObject({ blocking: true, backend: "codex", threadId: "same", threadTitle: at, title: "Run git push " + at.at(-1) });
    expect([page.total, page.next, page.hidden, page.withheld]).toEqual([3, undefined, undefined, undefined]);
    expect((await ask(phone.viewer, at, { tag: "list", oldestFirst: true })).items.map(({ openedAtMs }) => openedAtMs)).toEqual([100, 200, 300]);
    // A thread this phone cannot open is counted and not described.
    desks.get(at)!.state.serverRequests.push(approval("elsewhere", 900, { threadId: "archived" }));
    const partial = await list(phone.viewer, at);
    expect(partial).toMatchObject({ total: 3, hidden: 1 });
    expect(JSON.stringify(partial)).not.toContain("elsewhere");
  });

  it("answers an approval once, with the response the desktop card sends", async () => {
    const { phone, desks } = await connected();
    const shown = await open(phone.viewer, at, "approval");
    expect(shown.request!.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "code", text: "git push " + at.at(-1) }),
      expect.objectContaining({ kind: "fact", label: "Folder", text: "/work/app" }),
    ]));
    const accept = shown.request!.choices.find(({ role }) => role === "primary")!;
    const requestId = randomUUID();
    expect(await decide(phone.viewer, at, shown, accept.id, { requestId })).toEqual({ outcome: "answered" });
    // A lost reply is asked for again. It answers nothing twice.
    expect(await decide(phone.viewer, at, shown, accept.id, { requestId })).toEqual({ outcome: "answered" });
    const { respond } = desks.get(at)!;
    expect(respond).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "same", requestId: at.at(-1), turnId: "turn",
      response: { decision: "accept" } });
    await expect(decide(phone.viewer, at, shown, accept.id)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND,
      message: "This was already answered, or its thread stopped waiting." });
    expect((await list(phone.viewer, at)).items.some(({ kind }) => kind === "approval")).toBe(false);
  });

  it("shows what a thread asks for because others wait on it, and offers no answer here", async () => {
    const { phone, desks } = await connected();
    const { state, respond, reply } = desks.get(at)!;
    const wait = (threadId: string, heldAt: number) =>
      ({ backend: "codex" as const, threadId, dependencyId: "wait-" + threadId, conditionIndex: 0, heldAt });
    const request = { backend: "codex" as const, threadId: "same", note: "Start the release review.\n\nOnly you can.", heldAt: 400, waits: [wait("one", 400)] };
    state.dependencies = [request];
    const page = await list(phone.viewer, at);
    expect(page.items[0]).toMatchObject({ kind: "dependency", label: "Waiting on you", title: "Start the release review.", openedAtMs: 400,
      detail: "blocks 1 thread" });
    expect(page.items[0]!.blocking).toBeUndefined();
    const shown = await open(phone.viewer, at, "dependency");
    expect(shown.request).toMatchObject({ choices: [], fields: [], sections: [
      { kind: "text", text: request.note }, { kind: "fact", label: "Blocks", text: "1 thread" }] });
    await expect(decide(phone.viewer, at, shown, "dismiss")).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
    // Another thread joins the wait. The open item is still that request.
    state.dependencies = [{ ...request, waits: [wait("one", 400), wait("two", 500)] }];
    expect((await ask(phone.viewer, at, { tag: "item", key: shown.item.key })).request!.sections[1]!.text).toBe("2 threads");
    expect((await list(phone.viewer, at)).items[0]!.openedAtMs).toBe(400);
    state.dependencies = [];
    await expect(ask(phone.viewer, at, { tag: "item", key: shown.item.key })).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    expect([respond.mock.calls, reply.mock.calls]).toEqual([[], []]);
  });

  it("refuses an answer to anything but what the person read", async () => {
    const { phone, desks } = await connected();
    const { state, respond } = desks.get(at)!;
    const shown = await open(phone.viewer, at, "approval");
    const [accept, decline] = ["primary", "decline"].map(role => shown.request!.choices.find(choice => choice.role === role)!.id);
    await expect(decide(phone.viewer, at, shown, "always")).rejects.toMatchObject({ code: E.ERR_INVALID_REQUEST });
    state.serverRequests = [approval(at.at(-1)!, 100, { command: "git push --force" })];
    await expect(decide(phone.viewer, at, shown, accept!)).rejects.toMatchObject({ code: E.ERR_CONFLICT,
      message: "This request changed. Review it again before you answer." });
    expect(respond).not.toHaveBeenCalled();
    // Nothing was answered, so reading it again is enough to decide.
    expect(await decide(phone.viewer, at, await open(phone.viewer, at, "approval"), decline!)).toEqual({ outcome: "answered" });
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it("gives a question to the first phone that answers it", async () => {
    const { phone, dial, desks } = await connected();
    const { state, reply, dismiss } = desks.get(at)!;
    const second = await dial();
    const [shown, other] = [await open(phone.viewer, at, "question"), await open(second.viewer, at, "question")];
    const [field] = shown.request!.fields;
    const answers = [{ id: field!.id, values: ["Stable"] }];
    expect(await decide(phone.viewer, at, shown, "submit", { answers })).toEqual({ outcome: "replied" });
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply.mock.calls[0]![0]).toMatchObject({ backend: "codex", threadId: "same", text: expect.stringContaining("Stable") });
    // It stays open until the thread reads the reply. Nobody can send another.
    await expect(decide(second.viewer, at, other, "submit", { answers })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(reply).toHaveBeenCalledTimes(1);
    const waiting = await open(second.viewer, at, "question");
    expect(waiting.item.answered).toBe(true);
    expect(waiting.request).toMatchObject({ fields: [], choices: [expect.objectContaining({ id: "dismiss" })] });
    expect(await decide(second.viewer, at, waiting, "dismiss")).toEqual({ outcome: "dismissed" });
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(state.questions).toEqual([]);
  });

  it("takes another answer once the first is cancelled in the queue", async () => {
    const { phone, desks } = await connected();
    const { state, reply } = desks.get(at)!;
    const shown = await open(phone.viewer, at, "question");
    const answers = [{ id: shown.request!.fields[0]!.id, values: ["Stable"] }];
    await decide(phone.viewer, at, shown, "submit", { answers });
    const sent = await list(phone.viewer, at);
    expect(sent.items[0]!.answered).toBe(true);
    state.cancelled.add("reply-1");
    const again = await open(phone.viewer, at, "question");
    expect(again.item.answered).toBeUndefined();
    // The list says it moved, so a phone reads it again.
    expect((await list(phone.viewer, at)).revision).not.toEqual(sent.revision);
    expect(await decide(phone.viewer, at, again, "submit", { answers })).toEqual({ outcome: "replied" });
    expect(reply).toHaveBeenCalledTimes(2);
    expect((await open(phone.viewer, at, "question")).item.answered).toBe(true);
  });

  it("counts an answer that a desktop sent, while it waits in the thread’s queue", async () => {
    const { phone, desks } = await connected();
    const { state, reply } = desks.get(at)!;
    const reads = async () => (await list(phone.viewer, at)).items[0]!.answered;
    const shown = await open(phone.viewer, at, "question");
    const answers = [{ id: shown.request!.fields[0]!.id, values: ["Stable"] }];
    const sent = (messageId: string) => formatCodexAsyncQuestionReply([{ questionItemId: codexAsyncQuestionItemId(messageId, 0), question: "Which release?", answer: "Beta" }])!;
    state.queue = ["Which release?", sent("another")];
    expect(await reads()).toBeUndefined();
    state.queue.push(sent("ask-" + at.at(-1)));
    expect(await reads()).toBe(true);
    await expect(decide(phone.viewer, at, shown, "submit", { answers })).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    expect(reply).not.toHaveBeenCalled();
    // It was taken out of the queue, so the question is open again.
    state.queue = [];
    expect(await decide(phone.viewer, at, shown, "submit", { answers })).toEqual({ outcome: "replied" });
  });

  it("gives an open to-do a new digest when the model it would start changes", async () => {
    const { phone, desks } = await connected();
    const { inbox } = desks.get(at)!;
    const read = async (model: string) => {
      inbox.todo = async todo => ({ ...todo, dispatchDefaults: { thread: { backend: "codex", model } } }) as ThreadTodo;
      return open(phone.viewer, at, "todo");
    };
    const [first, same, other] = [await read("one"), await read("one"), await read("two")];
    expect(first.todo!.sections).toContainEqual({ kind: "fact", label: "Model", text: "one" });
    expect(other.todo!.sections).toContainEqual({ kind: "fact", label: "Model", text: "two" });
    expect([Buffer.from(same.digest).equals(first.digest), Buffer.from(other.digest).equals(first.digest)]).toEqual([true, false]);
  });

  it.each([undefined, "dream-build-lint"])("shows the original provider and whole start prompt for an ordinary card with key %s", async key => {
    const { phone, desks } = await connected();
    const { state } = desks.get(at)!;
    state.todos[0] = { ...state.todos[0]!, key };
    const { todo, request } = await open(phone.viewer, at, "todo");
    expect(request).toBeUndefined();
    expect(todo!.prompt).toBe(prompt);
    expect(Buffer.from(todo!.promptHash!)).toEqual(createHash("sha256").update(prompt).digest());
    expect(todo!.todo.action?.label).toBe("Start thread");
    expect(todo!.sections).toContainEqual({ kind: "fact", label: "Provider", text: "codex" });
    expect(todo!.sections.some(section => section.kind === "fact" && section.label === "Workspace")).toBe(false);
  });

  it("lets a phone with read access look and not answer", async () => {
    const { dial, desks } = await connected();
    const reader = await dial(3n);
    const shown = await open(reader.viewer, at, "approval");
    await expect(decide(reader.viewer, at, shown, "decline")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(desks.get(at)!.respond).not.toHaveBeenCalled();
  });
});

it("tells the phone when a link may not answer requests, and hides nothing else", async () => {
  const { phone, owner, desks } = await connected();
  const shown = await open(phone.viewer, owner.id, "approval");
  owner.state.decides = false;
  const page = await list(phone.viewer, owner.id);
  expect(page).toMatchObject({ withheld: true, total: 2 });
  expect(page.items.map(({ kind }) => kind)).toEqual(["question", "todo"]);
  expect(JSON.stringify(page)).not.toContain("git push");
  // What the phone read before the change no longer answers anything.
  await expect(decide(phone.viewer, owner.id, shown, "decline")).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(desks.get(owner.id)!.respond).not.toHaveBeenCalled();
});

it("refuses an answer when the link loses that right while the owner checks the request", async () => {
  const { phone, owner, desks } = await connected();
  const { state, entries, respond } = desks.get(owner.id)!;
  // An edit that names no file is read together with its thread.
  state.serverRequests = [{ backend: "codex", createdAt: 100, notification: { method: "item/fileChange/requestApproval",
    params: { threadId: "same", turnId: "turn", requestId: "edit", itemId: "change" } } as AppServerPendingRequestNotification }];
  const shown = await open(phone.viewer, owner.id, "approval");
  entries.mockClear();
  entries.mockImplementationOnce(async () => { owner.state.decides = false; return []; });
  await expect(decide(phone.viewer, owner.id, shown, "accept")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(entries).toHaveBeenCalledTimes(1);
  expect(respond).not.toHaveBeenCalled();
});

it("refuses an answer when another request took its ID while the owner checks it", async () => {
  const { phone, owner, desks } = await connected();
  const { state, entries, respond } = desks.get(owner.id)!;
  const edit = (itemId: string): Pending => ({ backend: "codex", createdAt: 100, notification: { method: "item/fileChange/requestApproval",
    params: { threadId: "same", turnId: "turn", requestId: "1", itemId, reason: itemId } } as AppServerPendingRequestNotification });
  state.serverRequests = [edit("read")];
  const shown = await open(phone.viewer, owner.id, "approval");
  // A provider that starts again counts its requests from the start.
  entries.mockImplementationOnce(async () => { state.serverRequests = [edit("other")]; return []; });
  await expect(decide(phone.viewer, owner.id, shown, "accept")).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(respond).not.toHaveBeenCalled();
});

it("takes one answer to a question, whether a phone comes through a gateway or is paired with that computer", async () => {
  const { phone, owner, desks } = await connected();
  const { inbox, reply } = desks.get(owner.id)!;
  const shown = await open(phone.viewer, owner.id, "question");
  const answer = { requestId: randomUUID(), answers: [{ id: shown.request!.fields[0]!.id, values: ["Stable"] }] };
  await decide(phone.viewer, owner.id, shown, "submit", answer);
  // Its own phones reach the same services through a port of their own.
  const own = new ConnectInbox({ ...inbox }, {} as ConnectTodoPort, async () => owner.owner.index(new AbortController().signal));
  const call = own.call(encodeInboxCall({ tag: "decide", key: shown.item.key, digest: Buffer.from(shown.digest), choice: "submit", ...answer }),
    { receipts: "phone:other", allows: () => true, decides: () => true }, new AbortController().signal);
  await expect(call).rejects.toMatchObject({ code: E.ERR_CONFLICT, message: "An answer to this question was already sent." });
  expect(reply).toHaveBeenCalledTimes(1);
});

it("sends a form with more choices than the wire carries, so that it can be declined", async () => {
  const { phone, desks } = await connected();
  const { state, respond } = desks.get(gatewayId)!;
  state.serverRequests = [{ backend: "codex", createdAt: 100, notification: { method: "mcpServer/elicitation/request", params: { threadId: "same", turnId: "turn",
    requestId: "zone", serverName: "calendar", message: "Which time zone?", mode: "form", requestedSchema: { type: "object", required: ["zone"],
      properties: { zone: { type: "string", enum: Array.from({ length: 418 }, (_, index) => "Zone/" + index) } } } } } as unknown as AppServerPendingRequestNotification }];
  const shown = await open(phone.viewer, gatewayId, "mcp-input");
  expect(shown.request).toMatchObject({ fields: [], note: expect.stringContaining("too long to show in full") });
  expect(shown.request!.choices.map(({ effect }) => effect)).toEqual(["decline", "cancel"]);
  expect(await decide(phone.viewer, gatewayId, shown, "decline")).toEqual({ outcome: "answered" });
  expect(respond.mock.calls[0]![0].response).toMatchObject({ action: "decline" });
});

it("refuses to read a computer whose build predates the inbox, and keeps the session", async () => {
  const { phone, owner } = await connected(10);
  await expect(list(phone.viewer, owner.id)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect((await list(phone.viewer, gatewayId)).total).toBe(3);
  expect(phone.closed).not.toHaveBeenCalled();
});

it("names the computer that disconnected instead of an empty inbox", async () => {
  const { phone, owner, link: active } = await connected();
  active.close();
  await expect(list(phone.viewer, owner.id)).rejects.toMatchObject({ code: E.ERR_PEER_OFFLINE });
});

describe.each([false, true])("operator decisions on a verified phone (routed %s)", routed => {
  it("binds both owners before admission and records a changed request after admission", async () => {
    const { gateway, owner, phone, desks, paired, dial } = await connected(17, 15n, true);
    const remote = routed ? owner.id : undefined;
    const wire = remote ?? paired.id;
    const machine = routed ? owner : gateway;
    const { item, digest, request } = await open(phone.viewer, machine.id, "approval");
    const choice = request!.choices.find(c => c.role === "primary")!.id;
    const command = await prepareCommand<OperatorDecision>({
      tag: "operator.respond", owner: wire, requestId: randomUUID(), createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32),
      target: { owner: wire, thread: { backend: item.backend, threadId: item.threadId }, operatorAction: "decide", itemKind: "request" },
      typedInput: { kind: "decide", value: { key: item.key, digest, choice } },
    });
    await checkPhoneAddress(phone.viewer, remote, command, routed ? paired.id : gateway.id);
    const { state, respond } = desks.get(machine.id)!;
    expect(respond).not.toHaveBeenCalled();
    expect(machine.db!.raw.prepare("SELECT count(*) AS n FROM pwf3_command_events").get()).toMatchObject({ n: 0 });
    state.serverRequests = [approval(machine.id.at(-1)!, 100, { command: "changed" })];
    const client = phone.viewer.operations(remote);
    const receipt = await client.command(command);
    expect(receipt).toMatchObject({ ...commandIdentity(command), payloadHash: command.payloadHash,
      state: "completed", outcome: "failed", result: { kind: "decide", value: { refused: "changed" } } });
    expect(await client.receipt(commandIdentity(command))).toEqual(receipt);
    phone.close();
    const narrowed = await dial(7n, phone.user);
    await expect(narrowed.viewer.operations(remote).receipt(commandIdentity(command))).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(respond).not.toHaveBeenCalled();
  });

  it("refuses a legacy mutation when this route supports durable decisions", async () => {
    const { gateway, owner, phone, desks } = await connected(17, 15n, true);
    const at = routed ? owner.id : gateway.id;
    const shown = await open(phone.viewer, at, "approval");
    const choice = shown.request!.choices.find(c => c.role === "primary")!.id;
    await expect(decide(phone.viewer, at, shown, choice)).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
    expect(desks.get(at)!.respond).not.toHaveBeenCalled();
    expect((await list(phone.viewer, at)).items.some(item => item.kind === "approval")).toBe(true);
  });

  it("recovers a compact approval by receipt after replacing the phone link", async () => {
    const { gateway, owner, phone, desks, dial } = await connected(17, 15n, true);
    const remote = routed ? owner.id : undefined;
    const at = remote ?? gateway.id;
    const { item, digest, request } = await open(phone.viewer, at, "approval");
    const choice = request!.choices.find(c => c.role === "primary")!.id;
    const attempt = { id: randomUUID(), at: Date.now() };
    const run = (viewer: Viewer) => answerInbox(viewer, remote, 17, attempt, item, { key: item.key, digest, choice });
    const sent = vi.spyOn(phone.viewer, "read");
    expect(await run(phone.viewer)).toEqual({ outcome: "answered" });
    phone.close();
    const replacement = await dial(15n, phone.user);
    const checked = vi.spyOn(replacement.viewer, "read");
    expect(await run(replacement.viewer)).toEqual({ outcome: "answered" });
    expect(desks.get(at)!.respond).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", threadId: item.threadId, requestId: at.at(-1), turnId: "turn", response: { decision: "accept" },
    });
    const calls = (reader: typeof sent) => reader.mock.calls.map(([method, params]) => [method, params.get(1)]);
    expect(calls(sent)).toEqual([["command.dispatch", "operator.respond"]]);
    expect(calls(checked)).toEqual([["command.receipt", "operator.respond"]]);
  });
});

it.each([false, true])("reads a lost answer from the owner after both hosts restart (routed %s)", async routed => {
  const desks = new Map([gatewayId, ownerIds[0]].map(id => [id, desk(id.at(-1)!)]));
  async function network(saved?: Parameters<typeof topology>[6]) {
    const graph = await topology(gatewayId, [ownerIds[0]], id => ({ inbox: desks.get(id)!.inbox }), undefined, undefined, true, saved);
    const { gateway, owners: [owner] } = graph;
    gateway.grants.set(owner!.id, 7);
    owner!.grants.set(gateway.id, 7);
    return { ...graph, owner: owner!, hop: await link(gateway, owner!, 17) };
  }
  const first = await network();
  const remote = routed ? first.owner.id : undefined;
  const id = remote ?? gatewayId;
  const held = Promise.withResolvers<void>();
  let withhold = false;
  const host = pairingHost(first.gateway);
  const phone = await connectPhone(host, first.reads, 15n, phoneIdentity(), true, undefined, {
    deliver(direction, bytes, receive) {
      if (withhold && direction === "down") held.resolve();
      else queueMicrotask(() => receive(bytes));
    },
  });
  const { item, digest, request } = await open(phone.viewer, id, "approval");
  const choice = request!.choices.find(c => c.role === "primary")!.id;
  const attempt = { id: randomUUID(), at: Date.now() };
  const run = (viewer: Viewer, input = attempt) => answerInbox(viewer, remote, 17, input, item, { key: item.key, digest, choice });
  const { respond } = desks.get(id)!;
  const write = respond.getMockImplementation()!;
  respond.mockImplementationOnce(async value => {
    await write(value);
    withhold = true;
  });
  const pending = run(phone.viewer).then(() => "delivered", () => "lost");
  await held.promise;
  phone.close();
  expect(await pending).toBe("lost");
  expect(respond).toHaveBeenCalledOnce();
  first.hop.close();
  first.reads.dispose();
  const machines = [first.gateway, first.owner];
  for (const node of machines) await node.stop();
  const second = await network(new Map(machines.map(node => [node.id, node.profile])));
  const rotated = pairingHost(second.gateway);
  expect(rotated.identity.key).not.toEqual(host.identity.key);
  const same = await connectPhone(rotated, second.reads, 15n, phone.user);
  const different = await connectPhone(rotated, second.reads, 15n);
  await expect(run(different.viewer)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  const checked = vi.spyOn(same.viewer, "read");
  const noWrites = await measureSqliteWrites(async () => {
    expect(await run(same.viewer)).toEqual({ outcome: "answered" });
    // A retry reconstructed by the sender also deduplicates at the owner.
    expect(await run(same.viewer, { id: attempt.id, at: attempt.at })).toEqual({ outcome: "answered" });
  });
  expect(noWrites.writes.commits).toBe(0);
  expect(checked.mock.calls.map(([method]) => method)).toEqual(["command.receipt", "command.dispatch"]);
  expect(respond).toHaveBeenCalledOnce();
});

it.each([false, true])("does not execute an approval under a question grant (routed %s)", async routed => {
  const { gateway, owner, phone, desks } = await connected(17, 15n, true);
  const remote = routed ? owner.id : undefined;
  const id = remote ?? gateway.id;
  const { item, request, digest } = await open(phone.viewer, id, "approval");
  const choice = request!.choices.find(c => c.role === "primary")!.id;
  const target = { ...item, kind: "question" as const };
  if (routed) owner.state.decides = false;
  await expect(answerInbox(phone.viewer, remote, 17, { id: randomUUID(), at: Date.now() },
    target, { key: item.key, digest, choice })).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
  expect(desks.get(id)!.respond).not.toHaveBeenCalled();
  if (routed) {
    const question = await open(phone.viewer, id, "question");
    const answers = [{ id: question.request!.fields[0]!.id, values: ["Stable"] }];
    expect(await answerInbox(phone.viewer, remote, 17, { id: randomUUID(), at: Date.now() }, question.item, {
      key: question.item.key, digest: question.digest, choice: "submit", answers,
    })).toEqual({ outcome: "replied" });
    expect(desks.get(id)!.reply).toHaveBeenCalledOnce();
  }
});

it.each(["grant", "request", "gateway", "direct"] as const)("rechecks %s access or content at the last await before answering an edit", async change => {
  const { phone, owner, gateway, desks } = await connected(17, 15n, true);
  const machine = change === "direct" ? gateway : owner;
  const { state, entries, respond } = desks.get(machine.id)!;
  const edit = (itemId: string): Pending => ({ backend: "codex", createdAt: 100, notification: { method: "item/fileChange/requestApproval",
    params: { threadId: "same", turnId: "turn", requestId: "1", itemId, reason: itemId } } as AppServerPendingRequestNotification });
  state.serverRequests = [edit("read")];
  const { item, digest, request } = await open(phone.viewer, machine.id, "approval");
  entries.mockImplementationOnce(async () => {
    if (change === "grant") owner.state.decides = false;
    if (change === "request") state.serverRequests = [edit("different")];
    if (change === "gateway" || change === "direct") {
      phone.pin.scopes = 3n;
      phone.session.refresh();
    }
    return [];
  });
  await expect(answerInbox(phone.viewer, change === "direct" ? undefined : owner.id, 17, { id: randomUUID(), at: Date.now() }, item, {
    key: item.key, digest, choice: request!.choices.find(c => c.role === "primary")!.id,
  })).rejects.toMatchObject({ code: change === "request" ? E.ERR_CONFLICT : E.ERR_SCOPE_DENIED });
  // Wait past the owner's writer, even when the relay has already refused the reply.
  const terminal = machine.db!.raw.prepare(`
    SELECT receipt_json FROM pwf3_command_events WHERE json_extract(receipt_json, '$.tag') = 'operator.respond'
      AND json_extract(receipt_json, '$.state') IN ('completed', 'uncertain')
  `);
  await vi.waitFor(() => expect(terminal.all()).toHaveLength(1));
  expect(respond).not.toHaveBeenCalled();
});

it("keeps answer content out of the durable command log and writes nothing for receipt reads", async () => {
  const { phone, owner, desks } = await connected(17, 15n, true);
  const { state, reply } = desks.get(owner.id)!;
  const secret = "selected-private-value-124691";
  state.questions = [{ ...question("a", 123), questions: [{ title: "Private question", options: [secret, "no"] }] }];
  const { item, digest, request } = await open(phone.viewer, owner.id, "question");
  const identity = { id: randomUUID(), at: Date.now() };
  const run = () => answerInbox(phone.viewer, owner.id, 17, identity, item, {
    key: item.key, digest, choice: "submit", answers: [{ id: request!.fields[0]!.id, values: [secret] }],
  });
  const fresh = await measureSqliteWrites(run);
  expect(reply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining(secret) }));
  const events = owner.db!.raw.prepare("SELECT receipt_json FROM pwf3_command_events").all();
  expect(events).toHaveLength(3);
  expect(JSON.stringify(events)).not.toContain(secret);
  expect(JSON.stringify(events)).not.toContain("Private question");
  expect((await measureSqliteWrites(run)).writes.commits).toBe(0);
  expectSqliteWriteBudget({ scenario: "connect-operator-decision", note: "First routed phone answer on the owner", writes: fresh.writes });
});

it.each([[17, 16], [16, 17]])("adapts a decision with phone CONNECT %i and owner CONNECT %i", async (local, remote) => {
  const { gateway, owner, phone, desks, reads } = await connected(remote, 15n, true);
  const viewer = local === 17 ? phone.viewer : (await connectPhone(gateway, reads, 15n, phoneIdentity(), true, local)).viewer;
  const { item, request, digest } = await open(viewer, owner.id, "approval");
  const sent = vi.spyOn(viewer, "read");
  const choice = request!.choices.find(c => c.role === "primary")!.id;
  expect(await answerInbox(viewer, owner.id, Math.min(local, remote), { id: randomUUID(), at: Date.now() },
    item, { key: item.key, digest, choice })).toEqual({ outcome: "answered" });
  expect(sent.mock.calls.map(([method]) => method)).toEqual(["connect.inbox"]);
  expect(desks.get(owner.id)!.respond).toHaveBeenCalledOnce();
});

it.each([[4, 4], [8, 4], [16, 4], [4, 8], [4, 16], [8, 8], [16, 16]])(
  "reads each thread queue once for %i questions and %i messages", async (count, queued) => {
    const { phone, desks, owner } = await connected(17, 15n, true);
    const { state, inbox } = desks.get(owner.id)!;
    state.questions = Array.from({ length: count }, (_, i) => question("question-" + i, 300 + i));
    state.queue = Array.from({ length: queued }, (_, i) => formatCodexAsyncQuestionReply([{
      questionItemId: codexAsyncQuestionItemId("question-" + (2 * i), 0), question: "Which release?", answer: "Beta",
    }])!);
    let inspected = 0;
    const scan = vi.spyOn(inbox, "queued").mockImplementation(function*() {
      for (const text of state.queue) { inspected++; yield text; }
    });
    const result = await list(phone.viewer, owner.id);
    expect(result.items.filter(item => item.kind === "question" && item.answered).map(item => item.openedAtMs))
      .toEqual(Array.from({ length: Math.min(queued, count / 2) }, (_, i) => 300 + i * 2).reverse());
    expect({ scans: scan.mock.calls.length, inspected }).toEqual({ scans: 1, inspected: queued });
    state.queue.length = 0;
    expect((await list(phone.viewer, owner.id)).items.some(item => item.answered)).toBe(false);
  },
);
