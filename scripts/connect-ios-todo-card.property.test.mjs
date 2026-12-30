import { createHash } from "node:crypto";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadError, todoRevision, tuple } from "../packages/federation/relay/viewer";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { threadTodoBlockingItems } from "../packages/shared/src/contracts/thread-todos";
import { hideToast, toast } from "../apps/ios/toast";
import { renderTodoCard } from "../apps/ios/todo-card";
import { forgetOffers, offerUndo } from "../apps/ios/todo-undo";

// A to-do card is drawn again whenever any card or thread changes, on more than
// one screen, while its command and the computer's own changes are on the way.
// The model is the computer: it runs a request ID once, and only on the version
// of the card that the request names. Whatever the order of taps, redraws, lost
// answers and changes:
//   - nothing runs that was not confirmed on the version that ran,
//   - one confirmation runs at most once,
//   - a retry of an unanswered request carries the same ID, and
//   - when nothing is on its way, the card can be used or says that it is done.
// One page for the whole file. The app listens to its window once, when it first says something.
const dom = new JSDOM("", { pretendToBeVisual: true });
afterAll(() => dom.window.close());
beforeEach(() => {
  vi.useFakeTimers();
  // A native digest answers on the event loop, after any number of microtasks.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom.window.document.body.innerHTML = "<main></main><aside></aside>";
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  vi.stubGlobal("CSS", { escape: value => value });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
let cards = 0;

class Screen {
  id = "card-" + ++cards; version = 1; steps = [false]; open = true;
  pending = []; ids = new Set(); runs = []; confirmed = []; unanswered = new Map();
  host = { id: "studio" };
  // What this phone last read. It is not always what the computer has.
  seen = { version: 1, steps: [false], open: true };
  viewer = { scopes: 15, read: (_method, request) => new Promise((resolve, reject) => { this.pending.push({ request, resolve, reject }); }) };

  todo() {
    const { version, steps } = this.seen;
    return { host: this.host, id: this.id, backend: "codex", threadId: "t", title: "Merge", kind: "note", updatedAt: version, running: false,
      action: { type: "merge_pull_request", label: "Merge PR", mergeMethod: "squash", pullRequest: "7" },
      items: steps.map((checked, i) => ({ id: "s" + i, text: "Step " + i, checked, prerequisite: true })) };
  }
  draw(selector = "main, aside", snapshot) {
    for (const place of document.querySelectorAll(selector)) place.replaceChildren(...this.seen.open ? [renderTodoCard(snapshot ?? this.todo(), {
      hostLabel: "Studio", viewer: this.viewer, showThreadLink: false, here: () => true, onOpenThread() {}, onRefresh: () => { this.stale = true; },
    })] : []);
  }
  read() { this.seen = { version: this.version, steps: [...this.steps], open: this.open }; this.stale = false; this.draw(); }
  tap(place, part) {
    const node = document.querySelector(`${place} [data-part="${part}"]`);
    if (!node || node.disabled) return false;
    if (part === "primary") this.asked = this.seen.version;
    if (part === "confirm") {
      // The question on screen is about the card on screen.
      expect(this.asked).toBe(this.seen.version);
      this.confirmed.push(this.seen.version);
    }
    node.click();
    return true;
  }
  /** The computer takes the oldest request that is on its way, and its answer comes or is lost. */
  answer(lost) {
    const sent = this.pending.shift();
    if (!sent) return;
    this.stale = false;
    const { request } = sent, id = request.get(3), tag = request.get(1), [item, step] = request.get(7).get(1).split(":");
    const revision = Number(new DataView(request.get(7).get(2).buffer).getBigUint64(0));
    expect(item).toBe(this.id);
    const asks = JSON.stringify([tag, step, tag === "todo.check" && request.get(7).get(3), revision]);
    expect(this.unanswered.get(asks) ?? id).toBe(id);
    if (lost) this.unanswered.set(asks, id);
    else this.unanswered.delete(asks);
    let error;
    if (!this.ids.has(id)) {
      if (!this.open) error = new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND, "Closed", false);
      else if (revision !== this.version) error = new ReadError(WireErrorCode.ERR_CONFLICT, "Changed", false);
      else {
        this.ids.add(id);
        if (tag === "todo.check") { this.steps[Number(step.slice(1))] = request.get(7).get(3); this.version++; }
        else {
          if (tag === "todo.action") this.runs.push({ revision, ready: this.steps.every(Boolean) });
          this.open = false;
        }
      }
    }
    if (lost) sent.reject(new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED, undefined, true));
    else if (error) sent.reject(error);
    else {
      // The answer to a step names the version that the card then stands for.
      if (tag === "todo.check") Object.assign(this.seen, { version: this.version, steps: [...this.steps] });
      sent.resolve(tuple(id).set(9, tuple(todoRevision(this.version))));
    }
  }
  check() {
    expect(this.runs.length).toBeLessThanOrEqual(1);
    for (const { revision, ready } of this.runs) {
      expect(ready).toBe(true);
      expect(this.confirmed).toContain(revision);
    }
    // One command at a time, whichever screen it was tapped on.
    expect(this.pending.length).toBeLessThanOrEqual(1);
    if (this.pending.length || !this.seen.open) return;
    for (const card of document.querySelectorAll(".todo-card")) {
      expect(card.getAttribute("aria-busy")).toBe("false");
      expect(card.querySelector(".todo-step").getAttribute("aria-pressed")).toBe(String(this.seen.steps[0]));
      if (card.querySelector(".todo-confirm")) expect(this.asked).toBe(this.seen.version);
      if (!this.seen.steps[0]) expect(card.querySelector("button.primary:not(:disabled)")).toBeNull();
      expect(!!card.querySelector("button:not(:disabled)") || /Dismissed|Merge PR · Done/.test(card.textContent)).toBe(true);
    }
  }
}

const place = fc.constantFrom("main", "aside");
const op = fc.oneof(
  { weight: 6, arbitrary: fc.record({ tap: fc.constantFrom("primary", "confirm", "confirm", "cancel", "step:s0", "step:s0", "dismiss"), place }) },
  { weight: 4, arbitrary: fc.record({ answer: fc.constantFrom("heard", "heard", "lost") }) },
  { weight: 2, arbitrary: fc.constant({ redraw: true }) },
  { weight: 2, arbitrary: fc.constant({ read: true }) },
  { weight: 1, arbitrary: fc.constant({ edit: true }) },
);

async function play(ops) {
  const screen = new Screen();
  screen.draw();
  for (const step of ops) {
    if (step.tap) screen.tap(step.place, step.tap);
    else if (step.answer) {
      const waited = screen.pending.length;
      screen.answer(step.answer === "lost");
      await settle();
      // Whatever came back, the card on screen can be out of date by now.
      if (waited) expect(screen.stale).toBe(true);
    } else if (step.redraw) screen.draw();
    else if (step.read) screen.read();
    else if (screen.open) screen.version++;
    await settle();
    screen.check();
  }
  // With a working link and a list that is read again, nothing stays unfinished.
  while (screen.pending.length) { screen.answer(false); await settle(); }
  screen.read();
  await settle();
  screen.check();
  if (!screen.open) {
    expect(document.querySelector(".todo-card")).toBeNull();
    return;
  }
  if (!screen.steps[0]) { screen.tap("main", "step:s0"); await settle(); screen.answer(false); await settle(); screen.read(); }
  if (!document.querySelector("main [data-part=confirm]")) expect(screen.tap("main", "primary")).toBe(true);
  expect(screen.tap("main", "confirm")).toBe(true);
  await settle();
  screen.answer(false);
  await settle();
  expect(screen.runs).toHaveLength(1);
}

const button = (place, part) => document.querySelector(`${place} [data-part="${part}"]`);

// Count the calls at the actual dispatch boundary, including ones the owner
// would refuse. Exercise the origin, question and answer on either screen.
it("blocks every path to a merge after an acknowledged uncheck, then recovers", async () => {
  const places = ["main", "aside"];
  for (const source of places) for (const ask of places) for (const go of places) for (const redraw of [false, true]) {
    const screen = new Screen();
    screen.steps = [true];
    screen.read();
    screen.tap(source, "step:s0");
    await settle();
    screen.draw();
    screen.answer(false);
    await settle();
    expect(threadTodoBlockingItems(screen.todo())).toHaveLength(1);
    screen.tap(ask, "primary");
    if (redraw) screen.draw();
    screen.tap(go, "confirm");
    await settle();
    expect(screen.pending).toHaveLength(0);
    for (const place of places) {
      expect(button(place, "step:s0").getAttribute("aria-pressed")).toBe("false");
      expect(button(place, "primary").disabled).toBe(true);
      expect(button(place, "dismiss").disabled).toBe(false);
    }
    // A stale command is refused. Reconcile and check again.
    screen.version++;
    for (let i = 0; i < 2; i++) {
      screen.tap(source, "step:s0");
      await settle();
      screen.answer(false);
      await settle();
      screen.read();
    }
    expect(screen.steps).toEqual([true]);
    screen.tap(ask, "primary");
    screen.tap(go, "confirm");
    await settle();
    expect(screen.pending).toHaveLength(1);
    screen.answer(false);
    await settle();
    screen.check();
    expect(screen.runs).toHaveLength(1);
  }
});

it("matches the owner's ordinary and prerequisite steps without blocking dismissal", () => {
  for (const type of [undefined, "merge_pull_request", "start_review", "start_thread", "send_message"]) {
    for (const prerequisite of [true, false]) {
      const screen = new Screen(), todo = screen.todo();
      todo.action = type && { type, promptHash: new Uint8Array(32) };
      todo.items[0].prerequisite = prerequisite;
      screen.todo = () => todo;
      screen.draw();
      const blocks = prerequisite || (type !== "start_thread" && type !== "send_message");
      expect(threadTodoBlockingItems(todo).length > 0).toBe(blocks);
      expect(button("main", "primary").disabled, type).toBe(blocks);
      expect(button("aside", "dismiss").disabled).toBe(false);
    }
  }
});

it("keeps the newer list choice over a delayed receipt and a stale redraw", async () => {
  const screen = new Screen();
  screen.draw();
  screen.tap("main", "step:s0");
  await settle();
  const stale = screen.todo();
  screen.answer(false); // v2 in transit
  screen.version++;
  screen.steps = [false];
  screen.read(); // v3 wins before the promise resumes
  await settle();
  screen.draw("main", stale);
  for (const place of ["main", "aside"]) {
    expect(button(place, "step:s0").getAttribute("aria-pressed")).toBe("false");
    expect(button(place, "primary").disabled).toBe(true);
  }
  screen.tap("main", "step:s0");
  await settle();
  screen.answer(false);
  await settle();
  expect(screen.version).toBe(4);
});

it("retires a question on either a new revision or a different action, even on the other screen", async () => {
  for (const change of [{ updatedAt: 2 }, { action: { type: "merge_pull_request", pullRequest: "8", mergeMethod: "merge" } }]) {
    const screen = new Screen();
    screen.steps = [true];
    screen.read();
    screen.tap("aside", "primary");
    const old = button("main", "confirm");
    screen.draw("aside", { ...screen.todo(), ...change });
    expect(document.querySelector(".todo-confirm")).toBeNull();
    old.click();
    await settle();
    expect(screen.pending).toHaveLength(0);
  }
});

it("rechecks the snapshot between confirmation and dispatch while hashing the command", async () => {
  const screen = new Screen();
  screen.steps = [true];
  screen.read();
  screen.tap("main", "primary");
  screen.tap("aside", "confirm");
  screen.version++;
  screen.steps = [false];
  screen.read();
  await settle();
  expect(screen.pending).toHaveLength(0);
  screen.check();
});

it("replays a lost step with the original envelope and counts just one owner change", async () => {
  const screen = new Screen();
  screen.draw();
  screen.tap("main", "step:s0");
  await settle();
  const first = screen.pending[0].request;
  screen.answer(true);
  await settle();
  vi.advanceTimersByTime(1000);
  screen.draw();
  screen.tap("aside", "step:s0");
  await settle();
  expect(screen.pending[0].request).toEqual(first);
  screen.answer(false);
  await settle();
  expect(screen.version).toBe(2);
  expect(screen.ids.size).toBe(1);
  for (const place of ["main", "aside"]) expect(button(place, "step:s0").getAttribute("aria-pressed")).toBe("true");
});

it("keeps the whole prompt usable when a list redraws its truncated copy", async () => {
  const screen = new Screen(), todo = screen.todo();
  todo.items = [];
  todo.action = { type: "start_thread", executionMode: "full-access", prompt: "Start…" };
  screen.draw("main", todo);
  screen.draw("aside", { ...todo, action: { ...todo.action, prompt: "Start a test", promptHash: new Uint8Array(32) } });
  screen.tap("aside", "primary");
  screen.draw("main", todo);
  expect(button("main", "confirm")).toBeNull();
  expect(button("main", "primary")).toBeNull();
  expect(screen.tap("aside", "confirm")).toBe(true);
  await settle();
  expect(screen.pending[0].request.get(7).get(3)).toBe("start_thread");
});

it("mounts siblings together and redraws only this card once per busy transition", async () => {
  const screen = new Screen(), other = new Screen();
  const mount = s => renderTodoCard(s.todo(), { hostLabel: "Studio", viewer: s.viewer, here: () => true, onRefresh() {} });
  const siblings = Array.from({ length: 4 }, () => mount(screen)), unrelated = mount(other);
  document.querySelector("main").replaceChildren(...siblings, unrelated);
  await settle();
  const draws = [...siblings, unrelated].map(node => vi.spyOn(node, "replaceChildren"));
  screen.tap("main", "step:s0");
  await settle();
  expect(screen.pending).toHaveLength(1);
  screen.answer(false);
  await settle();
  expect(draws.map(draw => draw.mock.calls.length)).toEqual([2, 2, 2, 2, 0]);
});

it("does not reopen a completed command when running status arrives before its answer", async () => {
  const screen = new Screen();
  screen.steps = [true];
  screen.read();
  screen.tap("main", "primary");
  screen.tap("aside", "confirm");
  await settle();
  screen.draw("main", { ...screen.todo(), running: true });
  screen.answer(false);
  await settle();
  screen.draw();
  screen.tap("aside", "primary");
  screen.tap("main", "confirm");
  await settle();
  expect(screen.runs).toHaveLength(1);
  expect(screen.pending).toHaveLength(0);
});

it("applies an uncheck by step ID across a same-revision action change", async () => {
  const screen = new Screen();
  screen.steps = [true];
  screen.read();
  screen.tap("main", "step:s0");
  await settle();
  const changed = screen.todo();
  changed.action.mergeMethod = "rebase";
  screen.draw("aside", changed);
  screen.answer(false);
  await settle();
  screen.check();
  for (const place of ["main", "aside"]) expect(button(place, "primary").disabled).toBe(true);
  screen.tap("aside", "step:s0");
  await settle();
  screen.answer(false);
  await settle();
  screen.tap("main", "primary");
  screen.tap("aside", "confirm");
  await settle();
  expect(screen.pending[0].request.get(7).get(3)).toBe("merge_pull_request:rebase");
  screen.answer(false);
  await settle();
  expect(screen.runs).toEqual([{ revision: 3, ready: true }]);
});

it("recovers a lost send_message across the list preview and the full inbox prompt", async () => {
  const screen = new Screen(), prompt = "Task ".repeat(300);
  const send = async (place, text) => {
    screen.draw(place, { ...screen.todo(), items: [], action: { type: "send_message", prompt: text } });
    screen.tap(place, "primary");
    await settle();
    return screen.pending[0].request;
  };
  const first = await send("main", prompt.slice(0, 1000));
  screen.answer(true);
  await settle();
  vi.advanceTimersByTime(1000);
  const retry = await send("aside", prompt);
  expect(retry).toEqual(first);
  screen.answer(false);
  await settle();
  expect(screen.ids.size).toBe(1);
});

it("distinguishes different start inputs while ignoring label changes on retry", async () => {
  const screen = new Screen();
  const attempt = async (label, hash) => {
    const action = { type: "start_thread", label, promptHash: new Uint8Array(32).fill(hash) };
    screen.draw("main", { ...screen.todo(), items: [], action });
    screen.tap("main", "primary");
    expect(screen.pending).toHaveLength(0);
    screen.tap("main", "confirm");
    await settle();
    const sent = screen.pending.shift();
    sent.reject(new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED, undefined, true));
    await settle();
    return sent.request;
  };
  const first = await attempt("Start", 1);
  expect(await attempt("Start thread", 1)).toEqual(first);
  expect((await attempt("Start thread", 2)).get(3)).not.toBe(first.get(3));
});

it("uses the new pairing for thread links and navigation after a start", async () => {
  const screen = new Screen(), opened = [];
  for (const device of ["old", "new"]) {
    const card = renderTodoCard({ ...screen.todo(), items: [], host: { ...screen.host, device }, threadTitle: "Source",
      action: { type: "start_thread", promptHash: new Uint8Array(32) } }, {
      hostLabel: "Studio", viewer: screen.viewer, showThreadLink: true, here: () => true, onRefresh() {},
      onOpenThread(host, thread) { opened.push([host.device, thread.id]); },
    });
    document.querySelector("main").replaceChildren(card);
  }
  document.querySelector(".todo-thread-link").click();
  screen.tap("main", "primary");
  expect(screen.pending).toHaveLength(0);
  screen.tap("main", "confirm");
  await settle();
  const sent = screen.pending.shift();
  sent.resolve(tuple(sent.request.get(3)).set(9, tuple(todoRevision(2), tuple("codex", "started"))));
  await settle();
  expect(opened).toEqual([["new", "t"], ["new", "started"]]);
});

it.each([
  // Both screens replaced the checked row before the uncheck was acknowledged.
  ["an uncheck across redraws", [
    { tap: "step:s0", place: "main" }, { answer: "heard" }, { tap: "step:s0", place: "main" }, { redraw: true },
    { answer: "heard" }, { tap: "primary", place: "main" }, { redraw: true }, { tap: "confirm", place: "main" },
  ]],
  // The answer to a merge is lost, and the list redraws before the retry.
  ["a lost merge", [{ tap: "step:s0", place: "main" }, { answer: "heard" }, { read: true }, { tap: "primary", place: "main" }, { tap: "confirm", place: "main" },
    { redraw: true }, { answer: "lost" }, { redraw: true }, { tap: "primary", place: "main" }, { tap: "confirm", place: "main" }, { answer: "heard" }]],
  // The other screen shows the same card while a command is on its way.
  ["two screens", [{ tap: "dismiss", place: "main" }, { redraw: true }, { tap: "dismiss", place: "aside" }, { answer: "lost" }]],
  // The computer changes the card under an open question.
  ["a changed question", [{ tap: "step:s0", place: "main" }, { answer: "heard" }, { tap: "primary", place: "main" }, { edit: true }, { tap: "confirm", place: "main" }, { answer: "heard" }]],
])("keeps one state for a card: %s", (_name, ops) => play(ops));

it("runs what was confirmed, once, in any order of taps, redraws, lost answers and changes", () =>
  fc.assert(fc.asyncProperty(fc.array(op, { maxLength: 24, size: "max" }), play), { numRuns: Number(process.env.MBT_RUNS) || 60 }));

it("keeps a lost to-do request and its original creation time at expiry", async () => {
  const screen = new Screen();
  screen.todo = () => ({ ...Screen.prototype.todo.call(screen), action: { type: "start_review" }, items: [] });
  const send = async () => {
    screen.draw();
    expect(screen.tap("main", "primary")).toBe(true);
    await settle();
    return screen.pending.shift();
  };
  const first = await send();
  first.reject(new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED, undefined, true));
  await settle();
  vi.advanceTimersByTime(3_600_000);
  const retry = await send();
  expect(retry.request).toEqual(first.request);
  retry.reject(new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND, "Expired", false));
  await settle();
  expect((await send()).request).toEqual(first.request);
});

// --- Undo

// The offers share one line at the bottom of the screen. The model counts the
// time that each one could be used: on top, with nothing over it, and nobody
// holding it. Whatever else is said and in whatever order things happen:
//   - an offer goes only after that time, or because it was used,
//   - its button is about the card that its words name,
//   - every try of one Undo is the same request, and
//   - news never takes the place of an offer for good.
const undoMs = 6000, revealMs = 4000;
class Offers {
  sent = []; requests = new Map(); used = new Map(); back = new Set(); linked = true;
  offer(name, focus = false) {
    const card = { host: { id: "studio" }, id: name, backend: "codex", threadId: "t", title: name };
    this.used.set(name, 0);
    this.requests.delete(name);
    this.back.delete(name);
    offerUndo(card, 7, "Studio", { link: () => this.linked ? this.viewer : undefined, changed() {} }, focus);
  }
  viewer = { read: (_method, request) => new Promise((resolve, reject) => { this.sent.push({ request, resolve, reject }); }) };
  get line() { return document.querySelector("#toast"); }
  /** The card that the line on top is about. */
  get top() { return this.line?.querySelector("span").firstChild.textContent.match(/ · (card-\d)/)?.[1]; }
  get button() { return this.line?.querySelector("button"); }
  get waiting() { return Number(this.line?.querySelector("small")?.textContent.match(/^\d+/)?.[0] ?? 0); }
  async answer(how) {
    const next = this.sent.shift();
    if (!next) return;
    const name = next.request.get(7).get(1), id = next.request.get(3);
    expect(next.request.get(7).get(3)).toBe(true);
    expect(Number(new DataView(next.request.get(7).get(2).buffer).getBigUint64(0))).toBe(7);
    if (this.requests.has(name)) expect(next.request).toEqual(this.requests.get(name));
    this.requests.set(name, next.request);
    if (how === "yes") { this.back.add(name); next.resolve(tuple(id).set(9, tuple(todoRevision(8)))); }
    else next.reject(new ReadError(how === "lost" ? WireErrorCode.ERR_PEER_DISCONNECTED : WireErrorCode.ERR_CONFLICT, how === "no" ? "Merged" : undefined, false));
    await settle();
  }
}

const offerOp = fc.oneof(
  { weight: 5, arbitrary: fc.record({ offer: fc.constantFrom("card-1", "card-2", "card-3") }) },
  { weight: 6, arbitrary: fc.record({ wait: fc.integer({ min: 1, max: 8000 }) }) },
  { weight: 3, arbitrary: fc.record({ hold: fc.constantFrom("focus", "finger", "sheet", "away"), ms: fc.integer({ min: 1, max: 30_000 }) }) },
  { weight: 2, arbitrary: fc.constantFrom({ news: true }, { hide: true }) },
  { weight: 4, arbitrary: fc.constant({ press: true }) },
  { weight: 4, arbitrary: fc.record({ answer: fc.constantFrom("yes", "lost", "no") }) },
);

async function playOffers(ops) {
  document.body.innerHTML = "<div id=said role=status></div><button id=other></button><dialog></dialog>";
  // Nothing is left of the run before.
  const offers = new Offers();
  /** What can still be taken back, and has not been answered for: it is on the line, or waits under it. */
  const open = new Set();
  const pass = async ms => {
    // One step at a time, so that a line is counted only while it is on top.
    for (let left = ms; left > 0; left -= 50) {
      const { top, button } = offers;
      await vi.advanceTimersByTimeAsync(Math.min(50, left));
      await settle();
      if (top && button) offers.used.set(top, (offers.used.get(top) ?? 0) + Math.min(50, left));
      if (top && offers.top !== top && open.has(top) && button) {
        expect(offers.used.get(top)).toBeGreaterThanOrEqual(revealMs - 50);
        open.delete(top);
      }
    }
  };
  for (const step of ops) {
    if (step.offer) {
      offers.sent = offers.sent.filter(({ request }) => request.get(7).get(1) !== step.offer);
      offers.offer(step.offer);
      open.add(step.offer);
      expect(offers.top).toBe(step.offer);
      expect(offers.button.textContent).toBe("Undo");
    } else if (step.wait) await pass(step.wait);
    else if (step.hold) {
      const { line, top, button } = offers;
      if (step.hold === "focus") (button ?? line)?.focus();
      if (step.hold === "finger") line?.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
      if (step.hold === "sheet") document.querySelector("dialog").setAttribute("open", "");
      if (step.hold === "away") { Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new window.Event("visibilitychange")); }
      await settle();
      const kept = !!top;
      await vi.advanceTimersByTimeAsync(step.ms);
      if (kept && open.has(top)) {
        expect(offers.line).toBe(line);
        expect(line.classList.contains("held")).toBe(true);
      }
      if (step.hold === "focus") document.querySelector("#other").focus();
      if (step.hold === "finger") window.dispatchEvent(new window.Event("pointerup"));
      if (step.hold === "sheet") document.querySelector("dialog").removeAttribute("open");
      if (step.hold === "away") { Object.defineProperty(document, "hidden", { configurable: true, value: false }); document.dispatchEvent(new window.Event("visibilitychange")); }
      await settle();
      expect(offers.line?.classList.contains("held") ?? false).toBe(false);
    } else if (step.news) toast("Sent");
    else if (step.hide) hideToast();
    else if (step.press) {
      const { top, button } = offers;
      if (!top || !button) continue;
      const before = offers.sent.length;
      button.click();
      button.click();
      await settle();
      expect(offers.sent).toHaveLength(before + 1);
      expect(offers.sent.at(-1).request.get(7).get(1)).toBe(top);
    } else {
      const name = offers.sent[0]?.request.get(7).get(1);
      await offers.answer(step.answer);
      if (!name) continue;
      // Every answer is said on top, about its own card.
      expect(offers.top).toBe(name);
      expect(offers.line.textContent).toMatch(step.answer === "yes" ? /^Back in/ : step.answer === "no" ? /^Not undone.*Merged/ : /^Not undone.*won’t run twice/);
      expect(!!offers.button).toBe(step.answer === "lost");
      if (step.answer !== "lost") open.delete(name);
      offers.used.set(name, 0);
    }
    // News can be on top. Every offer that is left is under it, and counted.
    if (offers.line && !offers.top) expect(offers.waiting).toBeGreaterThanOrEqual(open.size);
    else if (open.size) expect(offers.waiting + 1).toBeGreaterThanOrEqual(open.size);
  }
  while (offers.sent.length) await offers.answer("yes");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(offers.line).toBeNull();
}

it.each([
  ["a second dismissal", [{ offer: "card-1" }, { wait: 5900 }, { offer: "card-2" }, { wait: 6000 }, { wait: 3000 }, { press: true }, { answer: "yes" }]],
  ["news over an offer", [{ offer: "card-1" }, { news: true }, { wait: 5000 }, { press: true }, { answer: "yes" }]],
  ["a lost Undo retried later", [{ offer: "card-1" }, { press: true }, { answer: "lost" }, { wait: 2000 }, { press: true }, { answer: "yes" }]],
  ["a lost answer under another offer", [{ offer: "card-1" }, { press: true }, { offer: "card-2" }, { answer: "lost" }, { press: true }, { answer: "no" }, { wait: 8000 }]],
  ["the same card twice", [{ offer: "card-1" }, { wait: 5000 }, { offer: "card-1" }, { wait: 5000 }, { press: true }, { answer: "yes" }]],
])("keeps each Undo until it could be used: %s", (_name, ops) => playOffers(ops));

it("keeps each Undo until it could be used, in any order of dismissals, news, holds and answers", () =>
  fc.assert(fc.asyncProperty(fc.array(offerOp, { maxLength: 16, size: "max" }), playOffers), { numRuns: Number(process.env.MBT_RUNS) || 40 }), 20_000);

it("gives VoiceOver the Undo when it was on Dismiss, and leaves a finger's focus alone", async () => {
  document.body.innerHTML = "<div id=said role=status></div><button id=other>Other</button>";
  const offers = new Offers();
  offers.offer("card-1", true);
  expect(document.activeElement).toBe(offers.button);
  // It stays while VoiceOver is on it, and through the answer.
  await vi.advanceTimersByTimeAsync(60_000);
  offers.button.click();
  await settle();
  expect(document.activeElement).toBe(offers.line);
  await offers.answer("yes");
  expect(document.activeElement).toBe(offers.line);
  document.querySelector("#other").focus();
  await settle();
  // The browser moves the focus on mousedown, unless it is told not to.
  offers.offer("card-3");
  for (const part of [offers.line, offers.button]) {
    expect(part.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false);
  }
  // Someone who went on to something else is not called back.
  offers.offer("card-2", true);
  expect(document.activeElement.id).toBe("other");
  await vi.advanceTimersByTimeAsync(undoMs * 2);
  expect(offers.line).toBeNull();
});

it("gives a covered line the time it still had, and at least enough to be seen", () =>
  fc.assert(fc.asyncProperty(fc.integer({ min: 100, max: 9900 }), async read => {
    document.body.innerHTML = "<div id=said role=status></div>";
    const offers = new Offers();
    offers.offer("card-1");
    offers.button.click();
    await settle();
    await offers.answer("no");
    await vi.advanceTimersByTimeAsync(read);
    offers.offer("card-2");
    await vi.advanceTimersByTimeAsync(undoMs);
    expect(offers.top).toBe("card-1");
    await vi.advanceTimersByTimeAsync(Math.max(10_000 - read, revealMs) - 50);
    expect(offers.top).toBe("card-1");
    await vi.advanceTimersByTimeAsync(100);
    expect(offers.line).toBeNull();
  }), { numRuns: 40 }));

it("takes away every offer of a computer that was removed, and no other", async () => {
  document.body.innerHTML = "<div id=said role=status></div>";
  const offers = new Offers();
  offers.offer("card-1");
  offers.offer("card-2");
  offers.button.click();
  await settle();
  forgetOffers("mini");
  expect([offers.top, offers.waiting]).toEqual(["card-2", 1]);
  forgetOffers("studio");
  expect(offers.line).toBeNull();
  // The answer comes too late to say anything.
  await offers.answer("lost");
  expect(offers.line).toBeNull();
});
