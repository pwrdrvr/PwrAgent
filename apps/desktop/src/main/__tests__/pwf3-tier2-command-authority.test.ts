import { createHash } from "node:crypto";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { operatorQuestionItemKey } from "@pwragent/shared/contracts/operator-requests";
import { control } from "@pwragent/shared/contracts/pwf3-factory-v2";
import { commands } from "@pwragent/shared/contracts/pwf3-registry";
import { expect, it, onTestFinished, vi } from "vitest";
import { getReviewAutoFixArming, resetReviewAutoFixArmingForTests } from "../thread-reviews/review-auto-fix";
import * as todoRuntime from "../thread-todos/thread-todo-runtime";
import { sample } from "./helpers/pwf3-operation-sample";
import { network } from "./helpers/pwf3-desktop-network";
import { ownerFamilies, resourceId } from "./helpers/pwf3-owner-families";

type Client = Awaited<ReturnType<typeof network>>["client"];
type Command = Parameters<Client["dispatch"]>[0];

const own = { backend: "codex", threadId: "t" } as const;
const foreign = { backend: "codex", threadId: "foreign" } as const;
let nextId = 0;

// A paired device names the caller it acts for. These test peers are not
// devices, so a test that needs a delegated caller supplies that name here.
const delegated = vi.hoisted(() => ({ namespace: undefined as string | undefined }));
vi.mock("../federation/pwf3-thread-authority", async original => {
  const actual = await original<typeof import("../federation/pwf3-thread-authority")>();
  return { ...actual, deviceCallerNamespace: (actor: string) => delegated.namespace ?? actual.deviceCallerNamespace(actor) };
});

/** The receipt, or the error the caller was given. */
async function send(client: Client, body: object) {
  const scope = delegated.namespace && { callerScope: delegated.namespace };
  const request = { ...body, ...scope, requestId: "request-" + ++nextId, createdAtMs: BigInt(Date.now()) } as Command;
  return await client.dispatch(request).then(receipt => ({ receipt, code: undefined }),
    (error: { code?: number }) => ({ receipt: undefined, code: error.code }));
}

/** A viewer with every grant, on an owner that holds another origin's thread. */
async function routed() {
  const graph = await network(true);
  const { client, owner, viewer, gateway } = graph;
  const services = await ownerFamilies(graph);
  for (const node of [owner, viewer, gateway]) node!.caps.splice(0, node!.caps.length, ...FEDERATION_CAPABILITIES);
  owner.engine.origins.created(decideThreadAuthority({
    actor: "another-viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
  }), foreign.backend, foreign.threadId);
  return { ...graph, ...services, client };
}

/** A viewer whose first hop lost the operate grant and kept manage. */
async function narrowed() {
  const graph = await routed();
  graph.first.pin.scopes = graph.first.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
  graph.first.server.refresh();
  return graph;
}

// The two callers that RFC 9 holds to their own threads. A delegated caller
// keeps every grant, so nothing but the origin can refuse it.
const fencedCallers = {
  "a viewer without the operate grant": narrowed,
  "a delegated caller with every grant": async () => {
    const graph = await routed();
    onTestFinished(() => { delegated.namespace = undefined; });
    delegated.namespace = "agent:1";
    return graph;
  },
};

// RFC 9: without broader authority, a peer may change only the threads its
// own origin created. These are the only thread commands that may run on
// another origin's thread, each for its own reason.
const notFenced = [
  "files.record", // Adds to the owner's recent files and leaves the thread alone.
  "factory.continuation", // This form does nothing. The one that acts also needs the operate grant.
];

/** The answer to every command that takes another origin's thread. */
async function sweep({ client, owner }: Awaited<ReturnType<typeof narrowed>>) {
  // Without this port the owner answers unsupported, which hides the refusal.
  const unbind = vi.fn();
  Object.assign(owner.desktop.backend, { revokeThreadMessagingBindingV1: unbind });
  const outcomes: Record<string, number | undefined> = {};
  for (const [tag, schema] of Object.entries(commands)) {
    try {
      schema.target.parse(foreign, "encode", []);
    } catch {
      continue;
    }
    // The owner refuses an unknown access level before it looks at the origin.
    const level = (tag === "execution.set" || tag === "execution.queue") && { mode: "default" };
    const typedInput = { ...sample(schema.input.describe()) as object, ...level };
    outcomes[tag] = (await send(client, { tag, target: foreign, typedInput })).code;
  }
  expect(unbind).not.toHaveBeenCalled();
  return outcomes;
}

it.each(Object.entries(fencedCallers))("refuses %s every command that changes another origin's thread", async (_, connect) => {
  const graph = await connect();
  const outcomes = await sweep(graph);
  const refusals: (number | undefined)[] = [E.ERR_LINK_ORIGIN_FENCED, E.ERR_SCOPE_DENIED];
  const others = Object.keys(outcomes).filter(tag => !refusals.includes(outcomes[tag]));
  expect(others.sort()).toEqual([...notFenced].sort());
  expect(await send(graph.client, { tag: "factory.continuation", target: foreign,
    typedInput: { factoryAction: { ...sample(control.describe()) as object, ...foreign } } })).toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("refuses by origin what the manage grant alone would admit", async () => {
  const outcomes = await sweep(await narrowed());
  for (const tag of ["schedule.upsert", "schedule.cancel", "schedule.run", "execution.set", "execution.queue", "execution.cancel",
    "runtime.option", "thread.jobMonitor", "dependency.write", "thread.pin", "thread.reaction", "thread.settle", "thread.snooze", "thread.seen"]) {
    expect(outcomes, tag).toMatchObject({ [tag]: E.ERR_LINK_ORIGIN_FENCED });
  }
});

it.each(Object.entries(fencedCallers))("refuses %s a command that changes every thread in a project", async (_, connect) => {
  const { client } = await connect();
  for (const body of projectWide()) expect(await send(client, body), body.tag).toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
});

it("leaves project-wide commands to a viewer with full access", async () => {
  const { client } = await routed();
  for (const body of projectWide()) expect((await send(client, body)).receipt, body.tag).toBeDefined();
});

// Each does to a whole project what the fence refuses for one thread in it.
function projectWide() {
  return (["directory.archive", "directory.settle", "directory.seen", "thread.reorderPins"] as const).map(tag => ({
    tag, target: sample(commands[tag].target.describe()), typedInput: sample(commands[tag].input.describe()),
  }));
}

// The owner grants reviewed starts to each peer by name (RFC 8.6), so a peer
// that holds one needs neither the operate grant nor the card's origin.
it("runs a reviewed start for a viewer that holds only the manage grants", async () => {
  const { client, cards } = await narrowed();
  const start = vi.fn(async () => ({ summary: "Started." }));
  cards.setRunners({ startThread: start } as unknown as Parameters<typeof cards.setRunners>[0]);
  const { id, updatedAt } = cards.add({ ...foreign, input: { title: "Start", action } }).todo;
  const target = { kind: "thread", thread: foreign };
  const body = { itemId: id, revision: at(updatedAt), actionId: "start_thread" };
  expect(await send(client, { tag: "todo.action", target, typedInput: body })).toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
  const promptHash = createHash("sha256").update(action.prompt).digest();
  const { receipt, code } = await send(client, { tag: "todo.action", target, typedInput: {
    ...body, start: { model: "gpt", program: "daybreakBlue", promptHash, executionMode: "inherit" } } });
  expect({ outcome: receipt?.outcome, code }).toEqual({ outcome: "completed", code: undefined });
  expect(start).toHaveBeenCalledTimes(1);
});

it("never treats a marked Connect start as an ordinary desktop card approval", async () => {
  const { client, cards } = await narrowed();
  const start = vi.fn(async () => ({ summary: "Started." }));
  cards.setRunners({ startThread: start } as unknown as Parameters<typeof cards.setRunners>[0]);
  const { id, updatedAt } = cards.add({ ...foreign, input: { title: "Start", action } }).todo;
  const promptHash = createHash("sha256").update(action.prompt).digest();
  const { receipt } = await send(client, { tag: "todo.action", target: { kind: "thread", thread: foreign }, typedInput: {
    itemId: id, revision: at(updatedAt), actionId: "start_thread",
    start: { model: "gpt", program: "daybreakBlue", promptHash, executionMode: "inherit" },
    voiceStart: { gateway: "gateway", device: "device-" + "a".repeat(43), source: "viewer",
      destination: "owner", token: "unused", operation: "other" },
  } });
  expect(start).not.toHaveBeenCalled();
  expect(receipt?.outcome).not.toBe("completed");
});

it("creates no schedule, wait or card change on another origin's thread", async () => {
  const { client, families, actions, waits, cards, card } = await narrowed();
  for (const name of ["schedule", "dependency"]) {
    expect(await send(client, { ...families[name]!.body("one"), target: foreign }), name).toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
  }
  const theirs = card("foreign", "Theirs");
  expect(await send(client, { tag: "todo.resolve", target: { kind: "thread", thread: foreign },
    typedInput: { itemId: theirs.id, revision: at(theirs.updatedAt) } })).toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
  expect(actions.list(foreign)).toEqual([]);
  expect(waits.active()).toEqual([]);
  expect(cards.get(theirs.id)).toEqual(theirs);
});

it("lets a viewer without the operate grant change only a thread its own origin created", async () => {
  const { client, owner, families, waits } = await narrowed();
  owner.engine.origins.created(decideThreadAuthority({
    actor: "viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
  }), own.backend, "mine");
  const { receipt } = await send(client, { ...families.dependency!.body("one"), target: { ...own, threadId: "mine" } });
  expect(receipt).toMatchObject({ outcome: "completed" });
  expect(waits.active().map(wait => wait.threadId)).toEqual(["mine"]);
});

it("todo.change by ID reaches only cards and reviews on a thread the viewer's origin created", async () => {
  const { client, owner, cards, card, reviews } = await narrowed();
  owner.engine.origins.created(decideThreadAuthority({
    actor: "viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
  }), own.backend, "mine");
  const [mine, second, theirs] = [card("mine", "Mine"), card("mine", "Second"), card("foreign", "Theirs")];
  const review = (threadId: string) => reviews.record({ ...own, threadId }, { sourceKey: threadId, title: "Review", items: [] });
  const [myReview, theirReview] = [review("mine"), review("foreign")];
  const change = (kind: string, value: object) => send(client, { tag: "todo.change", target: { owner: "owner" }, typedInput: { kind, value } });
  const status = "dismissed";
  for (const [kind, value] of [
    ["resolveTodo", { id: theirs.id, status }], ["resolveTodo", { id: "missing", status }],
    ["resolveTodo", { id: "review:" + theirReview.id, status }], ["updateReview", { id: theirReview.id, status }],
    ["resolveTodosBatch", { items: [{ id: mine.id, status }, { id: theirs.id, status }] }],
    ["setAccess", { id: theirs.id, executionMode: "auto" }], ["runAction", { id: theirs.id }],
  ] as const) expect(await change(kind, value), kind).toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect([mine, theirs].map(({ id }) => cards.get(id))).toEqual([mine, theirs]);
  expect(reviews.get(theirReview.id)).toEqual(theirReview);
  expect((await change("resolveTodo", { id: mine.id, status })).receipt).toMatchObject({ outcome: "completed" });
  expect((await change("resolveTodosBatch", { items: [{ id: second.id, status }] })).receipt).toMatchObject({ outcome: "completed" });
  expect((await change("updateReview", { id: myReview.id, status })).receipt).toMatchObject({ outcome: "completed" });
  expect([mine, second].map(({ id }) => cards.get(id).status)).toEqual([status, status]);
  expect(reviews.get(myReview.id)!.status).toBe(status);
});

// A list stops at 500 reviews, newest first, so it can neither prove nor deny
// who owns an older one. Reading it for each ID also made a batch quadratic.
it("finds the thread of a review by its ID, beyond what a list shows", async () => {
  const { client, db, owner, reviews } = await narrowed();
  owner.engine.origins.created(decideThreadAuthority({
    actor: "viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
  }), own.backend, "mine");
  const record = (threadId: string, sourceKey: string) =>
    reviews.record({ ...own, threadId }, { sourceKey, title: "Review", items: [], createdAt: 1 });
  const [first, second, third] = ["first", "second", "third"].map(key => record("mine", key));
  db.raw.transaction(() => {
    for (let index = 0; index < 500; index++) {
      reviews.record({ ...own, threadId: "other" }, { sourceKey: String(index), title: "Newer", items: [] });
    }
  })();
  const listed = new Set(reviews.list({ status: "all" }).map(({ id }) => id));
  expect([first, second, third].map(review => listed.has(review!.id))).toEqual([false, false, false]);
  const lists = vi.spyOn(owner.desktop.reviews, "listReviews");
  const change = async (kind: string, value: object) =>
    (await send(client, { tag: "todo.change", target: { owner: "owner" }, typedInput: { kind, value } })).receipt;
  expect(await change("updateReview", { id: first!.id, status: "dismissed" })).toMatchObject({ outcome: "completed" });
  const items = [second, third].map(review => ({ id: "review:" + review!.id, status: "dismissed" }));
  expect(await change("resolveTodosBatch", { items })).toMatchObject({ outcome: "completed" });
  expect([first, second, third].map(review => reviews.get(review!.id)!.status)).toEqual(["dismissed", "dismissed", "dismissed"]);
  expect(lists).not.toHaveBeenCalled();
});

// RFC 8.6: a to-do write carries its target, item ID and revision. The owner
// must refuse one whose card is on another thread or whose revision is stale.
function at(updatedAt: number) {
  const revision = Buffer.alloc(16);
  revision.writeBigUInt64BE(BigInt(updatedAt), 8);
  return revision;
}

type Families = Awaited<ReturnType<typeof ownerFamilies>>;
type Card = ReturnType<Families["card"]>;

const compact: Record<string, { input(card: Card): object; applied: object }> = {
  "todo.write": { input: card => ({ itemId: card.id, title: card.title, status: "dismissed" }), applied: { status: "dismissed" } },
  "todo.resolve": { input: card => ({ itemId: card.id }), applied: { status: "done" } },
  "todo.check": { input: card => ({ itemId: card.id + ":" + card.items![0]!.id, checked: true }), applied: { items: [{ checked: true }] } },
  "todo.access": { input: () => ({ peerId: "viewer", enabled: true }), applied: { action: { executionMode: "auto" } } },
  "todo.action": { input: () => ({ actionId: "merge_pull_request" }), applied: { status: "done", result: "Merged." } },
};
const action = { type: "start_thread", prompt: "Go" } as const;

async function todoGraph() {
  const graph = await network(false);
  const services = await ownerFamilies(graph);
  const add = (tag: string, title = "Card") => services.cards.add({ ...own, input: { title, items: tag === "todo.check" ? ["Step"] : [],
    action: tag === "todo.action" ? { type: "merge_pull_request", pullRequest: "https://github.com/a/b/pull/1" } : action } }).todo;
  const change = async (tag: string, body: object, thread: object = own) =>
    (await send(graph.client, { tag, target: { kind: "thread", thread }, typedInput: body })).receipt;
  return { ...graph, ...services, add, change };
}

for (const [tag, { input, applied }] of Object.entries(compact)) {
  it(tag + " changes only the card, thread and revision it names", async () => {
    const { cards, add, change } = await todoGraph();
    const card = add(tag);
    const body = { itemId: card.id, ...input(card) };
    const refused = { state: "completed", outcome: "failed" };
    expect(await change(tag, { ...body, revision: at(card.updatedAt) }, { ...own, threadId: "other" })).toMatchObject(refused);
    expect(await change(tag, { ...body, revision: at(card.updatedAt - 1) })).toMatchObject(refused);
    expect(await change(tag, { ...body, itemId: "missing", revision: at(card.updatedAt) })).toMatchObject(refused);
    expect(cards.get(card.id)).toEqual(card);
    expect(await change(tag, { ...body, revision: at(card.updatedAt) })).toMatchObject({ state: "completed", outcome: "completed" });
    expect(cards.get(card.id)).toMatchObject(applied);
  });
}

it("todo.project refuses a card that was edited while the owner read its projects", async () => {
  const { cards, add, change } = await todoGraph();
  const project = { key: "directory:/src/aster", label: "Aster", path: "/src/aster" };
  let whileListing = () => {};
  const setProject = todoRuntime.setThreadTodoProject;
  vi.spyOn(todoRuntime, "setThreadTodoProject").mockImplementation(params => setProject(params, {
    todos: cards, listProjects: async () => { whileListing(); return [project]; },
  }));
  const card = add("todo.project");
  const pick = (updatedAt: number) => change("todo.project", { itemId: card.id, revision: at(updatedAt), projectKey: project.key });
  whileListing = () => { cards.update({ id: card.id, title: "Edited" }); };
  expect(await pick(card.updatedAt)).toMatchObject({ state: "completed", outcome: "failed" });
  const edited = cards.get(card.id);
  expect(edited).toMatchObject({ title: "Edited" });
  expect(edited.targetProject).toBeUndefined();
  whileListing = () => {};
  expect(await pick(edited.updatedAt)).toMatchObject({ state: "completed", outcome: "completed" });
  expect(cards.get(card.id).targetProject).toMatchObject({ key: project.key });
});

it("refuses the revision before an edit made in the same millisecond", async () => {
  const { cards, card, reviews, review, change } = await todoGraph();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  onTestFinished(() => now.mockRestore());
  const seen = card("t", "Seen");
  cards.update({ id: seen.id, title: "Edited" });
  now.mockRestore();
  expect(await change("todo.resolve", { itemId: seen.id, revision: at(seen.updatedAt) })).toMatchObject({ outcome: "failed" });
  expect(cards.get(seen.id)).toMatchObject({ title: "Edited", status: "open" });
  expect(reviews.get(review.id)).toEqual(review);
});

// Another instance can share this profile, so a card can change after the
// owner checks its revision and before it writes.
for (const [tag, { input }] of Object.entries(compact)) {
  it(tag + " refuses a card that another instance edits after the check", async () => {
    const { owner, cards, add, change } = await todoGraph();
    const card = add(tag);
    vi.spyOn(owner.desktop.reviewedStart, "get").mockImplementationOnce(id => {
      const checked = cards.get(id);
      cards.update({ id, title: "Edited" });
      return checked;
    });
    const receipt = await change(tag, { itemId: card.id, ...input(card), revision: at(card.updatedAt) });
    expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
    expect(cards.get(card.id)).toEqual({ ...card, title: "Edited", updatedAt: expect.any(Number) });
  });
}

it("todo.batch settles nothing when another instance edits one card after the check", async () => {
  const { owner, cards, card, change } = await todoGraph();
  const all = [card("t", "One"), card("t", "Two")];
  const get = vi.spyOn(owner.desktop.reviewedStart, "get");
  get.mockImplementation(id => {
    const checked = cards.get(id);
    if (id === all[1]!.id) cards.update({ id, title: "Edited" });
    return checked;
  });
  const items = all.map(({ id, updatedAt }) => ({ itemId: id, revision: at(updatedAt) }));
  expect(await change("todo.batch", { items })).toMatchObject({ state: "completed", outcome: "failed" });
  expect(all.map(({ id }) => cards.get(id))).toMatchObject([{ title: "One", status: "open" }, { title: "Edited", status: "open" }]);
});

it("todo.review refuses a review that another instance changes after the check", async () => {
  const { client, owner, reviews, review, change } = await todoGraph();
  // The owner copies its ports on the first request, so replace this one first.
  vi.spyOn(owner.desktop, "readReview").mockImplementationOnce(id => {
    const checked = reviews.get(id);
    reviews.update({ id, itemId: review.items[0]!.id, status: "addressed", note: "Fixed." }, "agent");
    return checked;
  });
  const { items } = await client.read({ tag: "todo.review", selector: { kind: "thread", thread: own } });
  const { revision } = items.find(item => item.reviewId === review.id)!;
  expect(await change("todo.review", { reviewId: review.id, thread: own, revision, status: "dismissed" }))
    .toMatchObject({ state: "completed", outcome: "failed" });
  expect(reviews.get(review.id)).toMatchObject({ status: "handled", items: [{ status: "addressed" }] });
});

it("todo.write applies the status it names, and refuses a title or status the owner cannot apply", async () => {
  const { cards, card, change } = await todoGraph();
  const { id, title, updatedAt } = card("t", "Before");
  const write = (next: object) => change("todo.write", { itemId: id, revision: at(updatedAt), title, status: "open", ...next });
  expect(await write({})).toMatchObject({ outcome: "completed" });
  expect(await write({ title: "After" })).toMatchObject({ outcome: "failed" });
  expect(await write({ status: "archived" })).toMatchObject({ outcome: "failed" });
  expect(cards.get(id)).toMatchObject({ title, status: "open", updatedAt });
  expect(await write({ status: "done" })).toMatchObject({ outcome: "completed" });
  expect(cards.get(id).status).toBe("done");
});

it("todo.batch settles no card unless every item is current", async () => {
  const { cards, card, change } = await todoGraph();
  const [first, second, theirs] = [card("t", "One"), card("t", "Two"), card("other", "Theirs")];
  const item = ({ id, updatedAt }: Card, age = 0) => ({ itemId: id, revision: at(updatedAt - age) });
  expect(await change("todo.batch", { items: [item(first), item(second, 1)] })).toMatchObject({ outcome: "failed" });
  expect(await change("todo.batch", { items: [item(first), item(theirs)] })).toMatchObject({ outcome: "failed" });
  expect([first, second, theirs].map(({ id }) => cards.get(id).status)).toEqual(["open", "open", "open"]);
  expect(await change("todo.batch", { items: [item(first), item(second)] })).toMatchObject({ outcome: "completed" });
  expect([first, second, theirs].map(({ id }) => cards.get(id).status)).toEqual(["done", "done", "open"]);
});

it("todo.batch refuses atomically when a card is blocked and reports uncertain if a partial settlement ever occurs", async () => {
  const { owner, cards, card, change } = await todoGraph();
  const plain = card("t", "Plain");
  const blocked = cards.add({ ...own, input: { title: "Blocked", items: ["Step"] } }).todo;
  const items = [plain, blocked].map(({ id, updatedAt }) => ({ itemId: id, revision: at(updatedAt) }));
  expect(await change("todo.batch", { items: items.slice(1) })).toMatchObject({ outcome: "failed" });
  expect(await change("todo.batch", { items })).toMatchObject({ state: "completed", outcome: "failed" });
  expect([plain, blocked].map(({ id }) => cards.get(id).status)).toEqual(["open", "open"]);
  // Defensive boundary check: if an owner port ever settles only part of a batch, report uncertain.
  vi.spyOn(owner.desktop.reviews, "resolveTodosBatch").mockReturnValueOnce({
    todos: [plain],
    failed: [{ id: blocked.id, error: "Blocked" }],
  });
  expect(await change("todo.batch", { items })).toMatchObject({ state: "uncertain" });
});

it("todo.access and todo.action refuse what the compact form cannot authorize", async () => {
  const { cards, add, change } = await todoGraph();
  const card = add("todo.access");
  const body = { itemId: card.id, revision: at(card.updatedAt) };
  // The card has one access setting, which is not this other peer's.
  expect(await change("todo.access", { ...body, peerId: "gateway", enabled: true })).toMatchObject({ outcome: "failed" });
  // A start needs the prompt and access the operator reviewed.
  expect(await change("todo.action", { ...body, actionId: "start_thread" })).toMatchObject({ outcome: "failed" });
  expect(await change("todo.action", { ...body, actionId: "merge_pull_request" })).toMatchObject({ outcome: "failed" });
  expect(cards.get(card.id)).toEqual(card);
});

it("todo.review changes only the thread, revision and status it names", async () => {
  const { client, reviews, review, change } = await todoGraph();
  const { items } = await client.read({ tag: "todo.review", selector: { kind: "thread", thread: own } });
  const { revision } = items.find(item => item.reviewId === review.id)!;
  const body = { reviewId: review.id, thread: own, revision, status: "dismissed" };
  const other = { ...own, threadId: "other" };
  for (const [name, next, thread] of [
    ["stale", { revision: Buffer.alloc(16) }, own], ["other thread", { thread: other }, other],
    ["mismatched thread", {}, other], ["unknown status", { status: "archived" }, own],
  ] as const) expect(await change("todo.review", { ...body, ...next }, thread), name).toMatchObject({ state: "completed", outcome: "failed" });
  expect(reviews.get(review.id)).toEqual(review);
  expect(await change("todo.review", body)).toMatchObject({ outcome: "completed" });
  expect(reviews.get(review.id)!.status).toBe("dismissed");
});

it("todo.disarm stops Auto-fix only for the review and revision it names", async () => {
  const { client, change } = await todoGraph();
  onTestFinished(resetReviewAutoFixArmingForTests);
  getReviewAutoFixArming().starting(own, "auto-fix").accepted("review-turn");
  const read = () => client.read({ tag: "todo.autoFix", selector: own });
  const armed = await read();
  expect(armed.enabled).toBe(true);
  const body = { itemId: "review-turn", revision: armed.revision };
  expect(await change("todo.disarm", { ...body, revision: Buffer.alloc(16) })).toMatchObject({ outcome: "failed" });
  expect(await change("todo.disarm", { ...body, itemId: "another-turn" })).toMatchObject({ outcome: "failed" });
  expect(await read()).toEqual(armed);
  expect(await change("todo.disarm", body)).toMatchObject({ outcome: "completed" });
  expect((await read()).enabled).toBe(false);
});

it("notifications.dismiss clears only a notice on the thread it names", async () => {
  const graph = await network(false);
  const { center } = await ownerFamilies(graph);
  const unread = () => center.snapshot().unread.map(item => item.id).sort();
  const dismiss = async (target: object, requestId: string) =>
    (await send(graph.client, { tag: "notifications.dismiss", target, typedInput: { requestId } })).receipt;
  expect(await dismiss(foreign, "n1")).toMatchObject({ state: "completed", outcome: "failed" });
  expect(await dismiss(own, "missing")).toMatchObject({ state: "completed", outcome: "failed" });
  expect(unread()).toEqual(["n1", "n2"]);
  expect(await dismiss(own, "n1")).toMatchObject({ state: "completed", outcome: "completed" });
  expect(unread()).toEqual(["n2"]);
});

it("notifications.manage cancels only a scheduled notice on its thread, and refuses an enable", async () => {
  const graph = await network(false);
  const { notices, schedule } = await ownerFamilies(graph);
  const waiting = await schedule.createAgentNotification({ ...own, scheduledFor: 5000,
    notification: { title: "Later", body: "Soon.", urgency: "normal" } });
  notices.push(waiting);
  const manage = async (target: object, enabled: boolean) =>
    (await send(graph.client, { tag: "notifications.manage", target, typedInput: { requestId: waiting.id, enabled } })).receipt;
  expect(await manage(own, true)).toMatchObject({ state: "completed", outcome: "failed" });
  expect(await manage(foreign, false)).toMatchObject({ state: "completed", outcome: "failed" });
  expect(schedule.get(waiting.id)?.status).toBe("scheduled");
  expect(await manage(own, false)).toMatchObject({ state: "completed", outcome: "completed" });
  expect(schedule.get(waiting.id)?.status).not.toBe("scheduled");
});

it("notifications.manage reports failed, not uncertain, for a notice that can no longer be cancelled", async () => {
  const graph = await network(false);
  const { notices, schedule } = await ownerFamilies(graph);
  const { id } = await schedule.createAgentNotification({ ...own, scheduledFor: 5000,
    notification: { title: "Later", body: "Soon.", urgency: "normal" } });
  graph.db.raw.prepare("UPDATE scheduled_thread_actions SET status = 'failed' WHERE action_id = ?").run(id);
  notices.push(schedule.get(id)!);
  const { receipt } = await send(graph.client, { tag: "notifications.manage", target: own, typedInput: { requestId: id, enabled: false } });
  expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
});

it("operator.reply and notifications.seen act only on an item open on the thread they name", async () => {
  const graph = await network(false);
  const { questions, submitted } = await ownerFamilies(graph);
  for (const node of [graph.owner, graph.viewer]) node.caps.push("operator_requests", "pending_request_control");
  const attempt = async (tag: string, target: object, requestId: string) =>
    (await send(graph.client, { tag, target, typedInput: { requestId, ...(tag === "operator.reply" && { text: "Staging" }) } })).receipt;
  for (const tag of ["operator.reply", "notifications.seen"]) {
    expect(await attempt(tag, foreign, "question"), tag).toMatchObject({ state: "completed", outcome: "failed" });
    expect(await attempt(tag, own, "missing"), tag).toMatchObject({ state: "completed", outcome: "failed" });
  }
  expect(submitted).toEqual([]);
  expect(questions.list(own).seenKeys).toEqual([]);
  expect(await attempt("notifications.seen", own, "question")).toMatchObject({ outcome: "completed" });
  // The key the owner's own windows read, not the ID the viewer listed.
  expect(questions.list(own).seenKeys).toEqual([operatorQuestionItemKey("codex", "t", "question")]);
  expect(await attempt("operator.reply", own, "question")).toMatchObject({ outcome: "completed" });
  expect(submitted).toEqual([{ ...own, input: [{ type: "text", text: "Staging" }] }]);
});

// The authority acts only on a versioned operation, which the compact form
// never carries. Admitting one would leave an uncertain receipt behind it.
it("refuses a compact checkout command before it can leave a receipt", async () => {
  const graph = await network(false);
  const { families, allocations } = await ownerFamilies(graph);
  await send(graph.client, families.checkout!.body("one"));
  const [held] = allocations();
  const target = { authority: "owner", holder: "viewer", allocationId: held!.allocationId,
    generation: BigInt(held!.generation), expiry: 0n };
  const receipts = () => graph.db.raw.prepare("SELECT count(*) AS n FROM pwf3_command_events").get();
  const before = receipts();
  for (const [tag, at, typedInput] of [
    ["checkout.request", { owner: "owner" }, { resourceId, holder: "viewer", units: 1, durationMs: 10000n }],
    ["checkout.extend", target, { expiry: 20000n }],
    ["checkout.release", target, {}],
    ["checkout.cancel", { owner: "owner" }, { requestId: "queued" }],
    ["checkout.delegate", target, { delegate: "gateway" }],
  ] as const) expect(await send(graph.client, { tag, target: at, typedInput }), tag).toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(receipts()).toEqual(before);
  expect(allocations()).toEqual([held]);
});

// These name a run without its thread, and the desktop has nothing that finds
// the thread for them. Admitting one would leave an uncertain receipt.
it("refuses a compact research command before it can leave a receipt", async () => {
  const graph = await network(false);
  await ownerFamilies(graph);
  for (const node of [graph.owner, graph.viewer]) node.caps.splice(0, node.caps.length, ...FEDERATION_CAPABILITIES);
  const receipts = () => graph.db.raw.prepare("SELECT count(*) AS n FROM pwf3_command_events").get();
  const before = receipts();
  for (const tag of ["research.withdraw", "research.harnessReconcile"] as const) {
    const { target, input } = commands[tag];
    expect(await send(graph.client, { tag, target: sample(target.describe()), typedInput: sample(input.describe()) }), tag)
      .toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  }
  expect(receipts()).toEqual(before);
});
