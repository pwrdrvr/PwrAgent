import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InboxReads } from "../apps/ios/inbox-reads";
import { PendingReplies } from "../apps/ios/pending-replies";
import { terminalPane } from "../apps/ios/terminal-pane";
import { ThreadStrip } from "../apps/ios/thread-strip";
import { todoRequest, todoState } from "../apps/ios/todo-actions";
import { TodoReads } from "../apps/ios/todo-reads";
import { encodeInboxReply } from "../packages/shared/src/contracts/pwf3-registry";

// What the phone holds is a copy. A read that was already on its way when
// something changed must not bring the old copy back, a clock that is set must
// not stop a read, and what one screen leaves behind must not add up.
let dom;
beforeEach(() => {
  vi.useFakeTimers();
  dom = new JSDOM("<main></main><aside></aside>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
});
afterEach(() => { dom.window.close(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const thread = { id: "t", backend: "codex", title: "Thread" };
const entry = (key, threadId = "t") => ({ key, kind: "approval", label: "Approval", title: key, openedAtMs: 1, backend: "codex", threadId });
const listed = (items, revision, rest) => encodeInboxReply("list", { items, total: items.length, revision: new Uint8Array(8).fill(revision), projects: [], ...rest });

// --- What a thread waits for, above its messages
class Asked {
  items = []; revision = 1; told = { count: 0, revision: "1" }; state = "live"; session = {}; healthy = true; reads = []; made = 0;
  stop = new AbortController();
  constructor() {
    this.strip = new ThreadStrip({ node: document.querySelector("aside"), thread, name: () => "Studio", signal: this.stop.signal, open() {},
      waiting: () => false, route: () => ({ id: "studio", host: {}, name: "Studio", writable: true, state: this.state, session: this.session, ...this.told,
        read: async () => {
          const { items, revision, healthy, session } = this;
          this.reads.push(Date.now());
          // The answer can have left before access ended or the inbox moved.
          await new Promise(resolve => setTimeout(resolve, 300));
          if (!healthy || session !== this.session) throw new Error("Connection lost");
          return listed(items, revision % 256);
        } }) });
  }
  tell() { this.told = { count: this.items.length, revision: String(this.revision) }; this.strip.changed(); }
  edit(items) { this.items = items; this.revision++; }
  shown() { return [...document.querySelectorAll("aside .thread-ask span")].map(node => node.textContent); }
  check() { if (this.state === "denied") expect(this.shown()).toEqual([]); }
}
const move = fc.oneof(
  { weight: 3, arbitrary: fc.record({ open: fc.constantFrom("t", "other") }) },
  { weight: 3, arbitrary: fc.constant({ answer: true }) },
  { weight: 4, arbitrary: fc.constant({ tell: true }) },
  { weight: 2, arbitrary: fc.record({ state: fc.constantFrom("live", "denied", "connecting") }) },
  { weight: 1, arbitrary: fc.record({ healthy: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ link: true }) },
  { weight: 5, arbitrary: fc.record({ wait: fc.constantFrom(1, 100, 299, 400, 1500) }) },
);
async function ask(moves) {
  const asked = new Asked();
  try {
    for (const step of moves) {
      if (step.open) asked.edit([...asked.items, entry("ask-" + ++asked.made, step.open)]);
      else if (step.answer) asked.edit(asked.items.slice(1));
      else if (step.tell) asked.tell();
      else if (step.state) { asked.state = step.state; asked.strip.changed(); }
      else if (step.healthy !== undefined) asked.healthy = step.healthy;
      else if (step.link) { asked.session = {}; asked.strip.changed(); }
      else await vi.advanceTimersByTimeAsync(step.wait);
      asked.check();
    }
    asked.tell();
    await vi.advanceTimersByTimeAsync(1500);
    // Nothing else changes. Only what was in the way goes.
    Object.assign(asked, { healthy: true, state: "live" });
    asked.strip.changed();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(asked.shown()).toEqual(asked.items.filter(({ threadId }) => threadId === "t").map(({ title }) => title));
  } finally { asked.stop.abort(); }
}
it.each([
  ["access ends during a read", [{ open: "t" }, { tell: true }, { state: "denied" }, { wait: 400 }]],
  ["access comes back and nothing else changed", [{ open: "t" }, { tell: true }, { wait: 400 }, { state: "denied" }, { state: "live" }]],
  ["the last request is answered during a read", [{ open: "t" }, { tell: true }, { wait: 100 }, { answer: true }, { tell: true }]],
])("shows what a thread waits for, and only that: %s", (_, moves) => ask(moves));
it("shows what a thread waits for, in any order of requests, answers, access and lost links", () =>
  fc.assert(fc.asyncProperty(fc.array(move, { maxLength: 24, size: "max" }), ask), { numRuns: Number(process.env.MBT_RUNS) || 40 }));

it("does not read a busy computer's inbox for each change in its other threads", async () => {
  const asked = new Asked();
  asked.edit([entry("ask")]);
  for (let i = 0; i < 200; i++) { asked.edit([...asked.items]); asked.tell(); await vi.advanceTimersByTimeAsync(100); }
  // Twenty seconds, at most one a second.
  expect(asked.reads.length).toBeLessThanOrEqual(21);
  await vi.advanceTimersByTimeAsync(2000);
  expect(asked.shown()).toEqual(["ask"]);
  asked.stop.abort();
});

// --- The inbox
it("does not list an answered item again from a read that was on its way", async () => {
  const stop = new AbortController(), seen = [];
  let items = [entry("one"), entry("two")], revision = 1;
  const reads = new InboxReads(() => { seen.push(reads.view().items.map(({ key }) => key)); }, stop.signal), session = {};
  const follow = () => reads.follow([{ id: "studio", host: {}, name: "Studio", writable: true, state: "live", session, revision: "0" + revision + "0".repeat(14),
    read: async () => { const now = items, at = revision; await new Promise(resolve => setTimeout(resolve, 300)); return listed(now, at); } }], true);
  follow();
  await vi.advanceTimersByTimeAsync(2000);
  reads.refresh();
  await vi.advanceTimersByTimeAsync(100);
  items = [items[1]];
  revision++;
  seen.length = 0;
  reads.answered("studio", "one");
  await vi.advanceTimersByTimeAsync(5000);
  expect(seen.filter(keys => keys.includes("one"))).toEqual([]);
  expect(reads.view().items.map(({ key }) => key)).toEqual(["two"]);
  stop.abort();
});

it("goes on reading when the iPhone's clock is set back", async () => {
  const stop = new AbortController(), asked = { todos: 0, inbox: 0 };
  let items = new Map([["a", {}]]), revision = 1;
  const todos = new TodoReads({ wanted: () => true, read: async () => { asked.todos++; return []; }, changed() {} }, stop.signal);
  const inbox = new InboxReads(() => {}, stop.signal), session = {};
  const follow = () => {
    todos.follow({ items, local: "a", owners: new Map() });
    inbox.follow([{ id: "a", host: {}, name: "A", writable: true, state: "live", session, revision: "0" + revision + "0".repeat(14),
      read: async () => { asked.inbox++; return listed([], revision); } }], true);
  };
  follow();
  await vi.advanceTimersByTimeAsync(100);
  vi.setSystemTime(Date.now() - 3_600_000);
  Object.assign(asked, { todos: 0, inbox: 0 });
  items = new Map([["a", {}]]);
  revision++;
  follow();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(asked.todos).toBeGreaterThan(0);
  expect(asked.inbox).toBeGreaterThan(0);
  stop.abort();
});

// --- Replies that are held
it("fails only the reply whose own write failed", async () => {
  const host = { id: "phone", device: "device" };
  let fails = false;
  const store = new PendingReplies(host, async action => {
    const failing = fails;
    fails = false;
    await new Promise(resolve => setTimeout(resolve, 10));
    if (failing && action === "write") throw new Error("Keychain");
    return "";
  });
  const reply = id => ({ id, created: 1, text: id, thread: { ...thread, id }, device: "device", host: "phone" });
  void store.read();
  await vi.advanceTimersByTimeAsync(20);
  fails = true;
  const settled = Promise.allSettled(["one", "two", "three"].map(id => store.change(reply(id), "hold")));
  await vi.advanceTimersByTimeAsync(100);
  expect((await settled).map(({ status }) => status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  expect([...store.items.values()].map(({ id }) => id)).toEqual(["two", "three"]);
});

// --- To-do cards
const card = i => ({ host: { id: "studio" }, id: "card-" + i, updatedAt: 1 });
function draw(count) {
  const states = Array.from({ length: count }, (_, i) => {
    const state = todoState(card(i)), node = document.createElement("section");
    state.views.add({ node, draw() {} });
    return [state, node];
  });
  document.querySelector("main").replaceChildren(...states.map(([, node]) => node));
  return states.map(([state]) => state);
}
it("keeps one state for each card of a long list, and none for cards that are gone", async () => {
  const first = draw(600);
  await Promise.resolve();
  first[3].busy = true;
  const request = todoRequest(first[3], "dismiss");
  let states;
  for (let i = 0; i < 50; i++) { states = draw(600); await Promise.resolve(); }
  // The same card, however often its list is drawn: a second tap finds the first.
  expect(states.every((state, i) => state === first[i])).toBe(true);
  expect(todoRequest(states[3], "dismiss")).toBe(request);
  // The card on screen, and the one that it took the place of.
  expect(Math.max(...states.map(({ views }) => views.size))).toBeLessThanOrEqual(2);
});

it("drops detached completed payloads but still blocks stale revisions after a sweep", async () => {
  const todo = { ...card("long"), updatedAt: 5, action: { type: "send_message", prompt: "a".repeat(20_000) } };
  const completed = todoState(todo);
  completed.settled = true;
  // Cross the sweep threshold even if the preceding long list is still cached.
  for (let i = 0; i < 1500; i++) todoState(card(i));
  await Promise.resolve();
  const stale = todoState({ ...card("long"), updatedAt: 4 });
  expect(stale.todo.action).toBeUndefined();
  expect(stale.settled).toBe(true);
  expect(todoState({ ...card("long"), updatedAt: 5 }).settled).toBe(true);
  expect(todoState({ ...card("long"), updatedAt: 6 }).settled).toBe(false);
});

it("dispatches only foreground keyboard input and discards late failures across terminal swaps", async () => {
  const root = document.querySelector("main");
  window.requestAnimationFrame = () => 1;
  window.cancelAnimationFrame = () => {};
  const event = fc.constantFrom("letter", "control", "delete", "composition", "arrow", "swap", "stale", "reject");
  await fc.assert(fc.asyncProperty(fc.array(event, { minLength: 1, maxLength: 24 }), async steps => {
    const written = [], errors = [], waiting = [], expected = [], expectedErrors = [];
    let generation = 0, ctrl = false;
    function attach() {
      const id = ++generation;
      ctrl = false;
      const pane = terminalPane(root, () => errors.push(id));
      pane.bind({
        input(bytes) {
          written.push([id, new TextDecoder().decode(bytes)]);
          const { promise, reject } = Promise.withResolvers();
          waiting.push({ id, reject });
          return promise;
        },
      });
      return { pane, input: root.querySelector("textarea") };
    }
    let selected = attach(), retired;
    const type = (field, inputType, composing = false) => {
      field.value = "c";
      field.dispatchEvent(new window.InputEvent("input", { inputType, isComposing: composing }));
    };
    for (const step of steps) {
      const field = selected.input;
      if (step === "swap") {
        retired = field;
        selected.pane.dispose();
        selected = attach();
      } else if (step === "stale") {
        if (retired) type(retired, "insertText");
      } else if (step === "composition") {
        type(field, "insertCompositionText", true);
      } else if (step === "control") {
        root.querySelector(".shell-ctrl").click();
        ctrl = !ctrl;
      } else if (step === "reject") {
        const next = waiting.shift();
        if (next?.id === generation) expectedErrors.push(generation);
        next?.reject(new Error("Dropped"));
        await Promise.resolve();
      } else {
        const bytes = step === "letter" ? ctrl ? "\x03" : "c" : step === "arrow" ? "\x1b[A" : "\x7f";
        expected.push([generation, bytes]);
        ctrl = false;
        if (step === "arrow") root.querySelector("[aria-label=ArrowUp]").click();
        else type(field, step === "letter" ? "insertText" : "deleteContentBackward");
      }
    }
    selected.pane.dispose();
    for (const next of waiting) next.reject(new Error("After disposal"));
    await Promise.resolve();
    expect([written, errors]).toEqual([expected, expectedErrors]);
    expect(root.childElementCount).toBe(0);
  }), { numRuns: Number(process.env.MBT_RUNS) || 20 });
});

it("retires a Git patch on a new snapshot, suspension or replacement even with the same revision", async () => {
  const { openGit } = await import("../apps/ios/git-view");
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; };
  const step = fc.constantFrom("diff", "publish", "change", "stale", "swap", "late", "hide", "restore");
  const $ = selector => document.querySelector(selector);
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 20 }), async steps => {
    const pending = [], snapshots = [];
    const panel = openGit(thread, "Studio", () => {});
    let expected, request, generation = 0;
    function connect() {
      expected = request = undefined;
      const id = ++generation;
      panel.connection({
        git: () => ({
          watch(_target, signal, listener) {
            snapshots.push({ id, signal, listener });
            return { close() {} };
          },
          diff() {
            const reply = Promise.withResolvers();
            pending.push({ id, reply });
            return reply.promise;
          },
        }),
      });
    }
    const snapshot = id => ({
      revision: new Uint8Array(16), branch: "b" + id, head: "a".repeat(40), pulls: [],
      staged: 1, unstaged: 0, untracked: 0, conflicts: 0,
    });
    connect();
    const trace = [];
    for (const action of ["publish", "diff", ...steps, "swap", "late"]) {
      const selected = snapshots.at(-1);
      if (action === "swap") connect();
      else if (action === "hide") {
        expected = request = undefined;
        panel.connection(undefined);
      } else if (action === "restore" && selected.signal.aborted) connect();
      else if (action === "change" || action === "publish") {
        if (action === "change") selected.listener.invalidated();
        else selected.listener.apply(snapshot(selected.id));
        expected = request = undefined;
      } else if (action === "stale") {
        const old = snapshots.find(row => row.signal.aborted);
        old?.listener.apply(snapshot(old.id));
        old?.listener.invalidated();
      } else if (action === "diff" && !$(".git-show").hidden) {
        const count = pending.length;
        $(".git-show").click();
        request = count === pending.length ? undefined : pending.at(-1);
        expected = undefined;
      } else if (action === "late") {
        const next = pending.shift();
        if (next) {
          const text = "body-" + next.id;
          next.reply.resolve({ patch: text });
          if (request === next) expected = text;
        }
      }
      await Promise.resolve();
      const branch = $(".git-branch")?.textContent;
      if (branch && (snapshots.at(-1).signal.aborted || branch !== "b" + generation)) trace.push("stale row");
      if ($(".git-patch")?.textContent !== expected) trace.push("wrong patch");
      if (snapshots.filter(row => !row.signal.aborted).length > 1) trace.push("duplicate");
    }
    panel.dismiss();
    for (const { reply } of pending) reply.resolve({ patch: "late reply" });
    await Promise.resolve();
    expect(trace).toEqual([]);
    expect(snapshots.every(row => row.signal.aborted)).toBe(true);
    expect($(".git-sheet")).toBeNull();
  }), { numRuns: Number(process.env.MBT_RUNS) || 16 });
});

it("keeps all diff text with a bounded number of styled runs and releases it on collapse", async () => {
  const { openGit } = await import("../apps/ios/git-view");
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; };
  const rendered = [];
  for (const lines of [1024, 2048, 4096]) {
    const patch = "+a\n-b\n".repeat(lines);
    const view = openGit(thread, "Studio", () => {});
    let reads = 0;
    view.connection({
      git: () => ({
        watch(_thread, _signal, listener) {
          listener.apply({
            head: "a".repeat(40), branch: "CaseSensitive", staged: 1, unstaged: 0, conflicts: 0,
            untracked: 0, partial: true, morePulls: true, pulls: [],
          });
          return { close() {} };
        },
        async diff() { reads++; return { patch, truncated: true }; },
      }),
    });
    const show = document.querySelector(".git-show");
    expect(reads).toBe(0);
    show.click();
    await Promise.resolve();
    const pre = document.querySelector(".git-patch");
    expect(pre.textContent).toBe(patch);
    rendered.push(pre.childNodes.length);
    expect(document.querySelector(".git-note").textContent).toContain("Partial");
    expect(document.querySelector(".git-diff").textContent).toContain("Partial");
    show.click();
    expect(document.querySelector(".git-diff").childNodes).toHaveLength(0);
    expect(reads).toBe(1);
    view.dismiss();
  }
  expect(rendered).toEqual([257, 257, 257]);
});
