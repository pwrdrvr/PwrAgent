import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answerInbox, ReadError } from "../packages/federation/relay/viewer";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { encodeInboxReply } from "../packages/shared/src/contracts/pwf3-registry";
import { InboxReads } from "../apps/ios/inbox-reads";
import { InboxScreen } from "../apps/ios/inbox";

let dom;
beforeEach(() => {
  vi.useFakeTimers();
  dom = new JSDOM("<main id=list></main><main id=detail></main><p id=status></p>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
});
afterEach(() => { dom.window.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const bytes = (length, value) => { const out = new Uint8Array(length); new DataView(out.buffer).setUint32(0, value); return out; };
const version = digest => new DataView(Uint8Array.from(digest).buffer).getUint32(0);

class Phone {
  id = 1; open = true; state = "live"; session = {}; revision = "none"; pending = []; receipts = new Map(); effects = []; presses = []; said = []; made = 1;
  page; again; popped = 0; bg = false; field = false;
  stop = new AbortController();
  detail = document.getElementById("detail"); list = document.getElementById("list");
  constructor() {
    this.detail.replaceChildren(); this.list.replaceChildren();
    this.reads = new InboxReads(() => this.render(), this.stop.signal);
    this.screen = new InboxScreen({
      reads: this.reads, only: () => true, query: () => "", viewer: () => undefined, openThread() {},
      push: (_n, _p, again) => { this.page?.abort(); this.page = new AbortController(); this.again = again; this.detail.replaceChildren(); return this.page.signal; },
      pop: () => { this.page?.abort(); this.page = undefined; this.popped++; this.detail.replaceChildren(); },
      detail: this.detail, status: document.getElementById("status"), announce: text => this.said.push(text),
    });
  }
  render() { this.list.replaceChildren(...this.screen.render()); }
  now() { return String(this.open ? this.id : 0).padStart(2, "0").repeat(8); }
  item() { return { key: "k", kind: "approval", label: "Approval", title: "Item", openedAtMs: 5, backend: "codex", threadId: "t", blocking: true }; }
  answer(call) {
    const tag = call.get(1);
    if (tag === "list") return encodeInboxReply("list", { items: this.open ? [this.item()] : [], total: +this.open, projects: [], revision: Uint8Array.from(Buffer.from(this.now(), "hex")) });
    if (tag === "decide" && this.receipts.has(call.get(2))) return this.receipts.get(call.get(2));
    if (!this.open) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND, "gone", false);
    if (tag === "item") return encodeInboxReply("item", { item: this.item(), digest: bytes(32, this.id), request: { title: "Run", sections: [{ kind: "code", text: "version " + this.id }],
      fields: this.id % 3 === 0 ? [{ id: "f", label: "Why", kind: "text", required: true }] : [],
      choices: [{ id: "accept", label: "Approve", effect: "allow", role: "primary" }, { id: "decline", label: "Decline", effect: "decline", role: "decline" }] } });
    if (version(call.get(4)) !== this.id) throw new ReadError(WireErrorCode.ERR_CONFLICT, "changed", false);
    this.effects.push({ id: this.id, choice: call.get(5), fields: call.get(6) });
    this.open = false;
    this.closed = true;
    const reply = encodeInboxReply("decide", { outcome: "answered" });
    this.receipts.set(call.get(2), reply);
    return reply;
  }
  follow() {
    const { session } = this;
    this.reads.follow([{ id: "a", host: {}, name: "Mac", writable: true, state: this.state, session, revision: this.revision,
      ...(this.state === "live" && {
        decide(attempt, item, answer) {
          return answerInbox({ read: (_, params) => this.read(params) }, undefined, undefined, attempt, item, answer);
        },
        read: call => new Promise((resolve, reject) => {
          const entry = { resolve, reject, session, call };
          if (call.get(1) === "decide") entry.pressed = this.presses.at(-1);
          // The owner acts when the call arrives. Only its reply can be late.
          try { entry.reply = this.answer(call); } catch (error) { entry.error = error; }
          if (entry.pressed) expect(version(call.get(4))).toBe(entry.pressed);
          this.pending.push(entry);
        }),
      }),
    }], true);
    this.render();
  }
  shownVersion() { return Number(/version (\d+)/.exec(this.detail.textContent)?.[1] ?? 0); }
  button(text) { return [...this.detail.querySelectorAll("button")].find(node => node.textContent === text); }
  async run(op) {
    // A closed request does not come back under its key here. If one did and closed again before
    // anything was announced, the phone could not tell, and the owner would refuse the answer.
    if (op.type === "change" && this.open) this.id = ++this.made;
    if (op.type === "close") { this.open = false; this.closed = true; }
    if (op.type === "announce") { this.revision = this.now(); this.follow(); }
    if (op.type === "link") {
      if (op.state !== this.state) { this.session = {}; }
      this.state = op.state;
      if (op.state !== "live") for (const read of this.pending.splice(0)) read.reject(new Error("lost"));
      this.follow();
    }
    if (op.type === "open") this.list.querySelector(".inbox-row")?.click();
    if (op.type === "back" && this.page) { this.page.abort(); this.page = undefined; this.detail.replaceChildren(); }
    if (op.type === "away" && this.page) { const from = this.again(); this.page.abort(); this.detail.replaceChildren(); this.screen.open(from); }
    if (op.type === "type") { const input = this.detail.querySelector("textarea"); if (input) { input.value = "because"; input.dispatchEvent(new window.Event("input")); } }
    if (op.type === "press") { const node = this.button(op.choice); if (node && !node.disabled) { this.presses.push(this.shownVersion()); node.click(); } }
    if (op.type === "answer" && this.pending.length) {
      const [read] = this.pending.splice(op.index % this.pending.length, 1);
      if (op.lost) { this.lost = read.session; read.reject(new Error("lost")); } else if (read.error) read.reject(read.error); else read.resolve(read.reply);
    }
    await vi.advanceTimersByTimeAsync(op.type === "wait" ? op.ms : 0);
    if (this.detail.querySelector(".todo-error:not([hidden])")) expect(this.detail.textContent).not.toMatch(/undefined|null/);
  }
  async drain() {
    for (let i = 0; i < 30; i++) {
      for (const read of this.pending.splice(0)) if (read.error) read.reject(read.error); else read.resolve(read.reply);
      await vi.advanceTimersByTimeAsync(2000);
    }
  }
  async settle() {
    this.state = "live"; this.revision = this.now(); this.follow();
    await this.drain();
    if (!this.page) return;
    // A read that failed is tried again without a tap.
    expect(this.button("Try again")).toBeUndefined();
    expect(this.detail.querySelector(".todo-error:not([hidden])")?.textContent ?? "").not.toMatch(/Couldn’t load|offline/);
    // It closed while it was read. A later request under its key is another item in the list.
    if (this.detail.textContent.includes("Back to Inbox")) return expect(this.closed).toBe(true);
    expect(this.open).toBe(true);
    expect(this.shownVersion()).toBe(this.id);
    expect(this.detail.textContent).not.toContain("Loading…");
    await this.run({ type: "type" });
    const primary = this.button("Approve");
    expect(primary).toBeDefined();
    expect(primary.disabled).toBe(false);
    const { effects: { length } } = this;
    await this.run({ type: "press", choice: "Approve" });
    await this.drain();
    expect(this.effects.length).toBe(length + 1);
    expect(this.page).toBeUndefined();
    expect(this.list.querySelector(".inbox-row")).toBeNull();
  }
}
const simple = (...types) => types.map(type => ({ weight: 2, arbitrary: fc.constant({ type }) }));
const operation = fc.oneof(...simple("change", "close", "announce", "open", "back", "away", "type"),
  { weight: 2, arbitrary: fc.record({ type: fc.constant("link"), state: fc.constantFrom("live", "live", "offline", "connecting", "denied") }) },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("press"), choice: fc.constantFrom("Approve", "Decline") }) },
  { weight: 8, arbitrary: fc.record({ type: fc.constant("answer"), index: fc.nat(3), lost: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant("wait"), ms: fc.constantFrom(500, 1000, 31000) }) });
async function replay(ops) {
  const phone = new Phone();
  phone.follow();
  await phone.run({ type: "answer", index: 0, lost: false });
  await phone.run({ type: "open" });
  try {
    for (const op of ops) await phone.run(op);
    await phone.settle();
  } finally {
    phone.stop.abort();
    phone.page?.abort();
    await vi.advanceTimersByTimeAsync(0);
  }
}
it("sends the answer that was read, and always ends on the current request or says it is gone", () =>
  fc.assert(fc.asyncProperty(fc.array(operation, { maxLength: 30, size: "max" }), replay), { numRuns: Number(process.env.MBT_RUNS ?? 8) }), 60_000);

const answer = (index, lost = false) => ({ type: "answer", index, lost }), link = state => ({ type: "link", state });
const [close, announce, away] = ["close", "announce", "away"].map(type => ({ type }));
it("reads an item again as soon as a new link is up", async () => {
  const phone = new Phone();
  phone.follow();
  for (const op of [answer(0), { type: "open" }, link("offline"), link("live")]) await phone.run(op);
  expect(phone.pending.some(({ call }) => call.get(1) === "item")).toBe(true);
  phone.stop.abort();
  phone.page.abort();
});
it("tries a failed read again while an old request is on screen", () => replay([answer(0), close, announce, answer(0, true)]));
it("clears the error once an unchanged request is read again", () => replay([answer(0), announce, link("offline"), link("live"), answer(0, true)]));
// A computer behind a gateway comes and goes on the gateway’s one session, and its inbox can be what it was.
it.each(["offline", "connecting"])("reads again when its computer comes back on the same session, after a try while it was %s", async state => {
  const phone = new Phone(), link = to => { phone.state = to; phone.follow(); };
  phone.revision = phone.now();
  phone.follow();
  for (const op of [answer(0), { type: "open" }, answer(0)]) await phone.run(op);
  phone.id = ++phone.made;
  await phone.run(announce);
  while (phone.pending.length) await phone.run({ ...answer(0, true) });
  link(state);
  await phone.run({ type: "wait", ms: 31000 });
  link("live");
  await phone.drain();
  expect(phone.shownVersion()).toBe(phone.id);
  expect(phone.detail.querySelector(".todo-error:not([hidden])")?.textContent ?? "").not.toMatch(/offline|Couldn’t load/);
  phone.stop.abort();
  phone.page.abort();
});
it("says again that its request ended once access that was withdrawn is back", () => replay([close, away, answer(3), link("denied")]));
it("writes nothing over the next screen from an item that was left", () => replay([announce, away, answer(3), link("denied")]));

it.each([2, 6])("draws 50 rows for each update, whatever %i computers sent", async count => {
  const row = vi.spyOn(InboxScreen.prototype, "row"), stop = new AbortController(), list = document.getElementById("list"), session = {};
  let draws = 0;
  const draw = () => { draws++; list.replaceChildren(...screen.render()); };
  const reads = new InboxReads(draw, stop.signal);
  const screen = new InboxScreen({ reads, only: () => true, query: () => "" });
  reads.follow(Array.from({ length: count }, (_, m) => ({ id: "m" + m, host: {}, name: "m" + m, writable: true, state: "live", session, revision: "00".repeat(8),
    read: async () => encodeInboxReply("list", { total: 50, revision: new Uint8Array(8), projects: [],
      items: Array.from({ length: 50 }, (_, i) => ({ key: m + "-" + i, kind: "todo", label: "To-do", title: "Item", openedAtMs: 1000 - i, backend: "codex", threadId: "t" })) }) })), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(draws).toBeLessThanOrEqual(count + 1);
  expect(row.mock.calls.length).toBeLessThanOrEqual(50 * draws);
  const shown = () => list.querySelectorAll(".inbox-row").length;
  expect(shown()).toBe(50);
  // The rest is loaded already. Showing it reads nothing, and it ends.
  for (let i = 2; i <= count + 1; i++) {
    screen.more();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toBe(Math.min(i, count) * 50);
  }
  expect([...list.querySelectorAll("button")].some(node => node.textContent === "Show more")).toBe(false);
  stop.abort();
});

it.each(["replace", "revoke", "supersede"])("drops a late detail reply when the inbox connection changes (%s)", async change => {
  const phone = new Phone();
  phone.follow();
  await phone.run(answer(0));
  await phone.run({ type: "open" });
  expect(phone.pending[0].call.get(1)).toBe("item");
  phone.id = 2;
  if (change === "replace") phone.session = {};
  if (change === "revoke") phone.state = "denied";
  if (change === "supersede") phone.revision = phone.now();
  phone.follow();
  await phone.run(answer(0));
  expect(phone.shownVersion()).toBe(0);
  expect(phone.button("Approve")).toBeUndefined();
  if (change === "revoke") expect(phone.detail.textContent).toContain("can’t read");
  phone.state = "live";
  phone.follow();
  await phone.drain();
  expect(phone.shownVersion()).toBe(2);
  phone.state = "denied";
  phone.follow();
  expect(phone.shownVersion()).toBe(0);
  phone.stop.abort();
  phone.page.abort();
});
