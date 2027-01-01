// The iPhone's page against a computer, a network and iOS that do what they
// like to it. Only those three are models. The page, its timers and what it
// writes are the real client's.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { historyWorkingField, workingField } from "../packages/federation/src/pwf3-transport/connect-route";
import { openViewer, ReadError, tuple } from "../packages/federation/relay/viewer";
import { timeMarks } from "../apps/ios/times";
import { savedStore } from "./ios-saved-fixture.mjs";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({
  ...await importOriginal(), openViewer: vi.fn(),
}));

const runs = Number(process.env.MBT_RUNS ?? 5);
const html = readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8");
const hostId = "00000000-0000-4000-8000-000000000001", device = "A".repeat(43);
const answerable = 10, rowHeight = 100, viewHeight = 350;

let dom, world;
function endPage() {
  vi.clearAllTimers();
  world?.page && (world.page.dead = true);
  dom?.window.close();
  vi.resetModules();
  // What a mock was called with would keep every page of every history.
  vi.clearAllMocks();
}
afterEach(() => {
  endPage();
  world = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A computer with two threads. Every message says its place and its version. */
class Computer {
  threads = { a: { items: [], working: false }, b: { items: [], working: false } };
  made = 0;
  sessions = new Set();
  revoked = false;
  constructor() { for (const id of ["a", "b"]) for (let i = 0; i < 12; i++) this.add(id); }
  text(item) { return "m" + item.n + "v" + item.version + "x".repeat(item.grown); }
  add(id) {
    const item = { n: ++this.made, version: 0, grown: 0, role: this.made % 3 ? "assistant" : "user" };
    // It says when each was sent. Some have steps before them.
    item.at = 1_700_000_000_000 + item.n * 7 * 60_000;
    this.threads[id].items.push(item);
    this.threads[id].thought = undefined;
    this.tell(id, { kind: "item", turnId: "live", id: String(item.n), role: item.role, origin: "message", text: this.text(item), fresh: true });
  }
  grow(id) {
    const item = this.threads[id].items.at(-1);
    if (item?.role !== "assistant") return;
    item.grown++;
    this.tell(id, { kind: "item", turnId: "live", id: String(item.n), role: item.role, origin: "message", text: "x", fresh: false });
  }
  /** The model thinks. Whatever it does next ends that. */
  think(id) {
    const thread = this.threads[id], fresh = !thread.thought;
    thread.thought ??= { id: "thinking " + ++this.made, text: "" };
    thread.thought.text += "Hm";
    this.tell(id, { kind: "item", turnId: "live", id: thread.thought.id, role: "tool", origin: "thinking", text: "Hm", fresh });
  }
  turn(id, fresh) {
    this.threads[id].working = fresh;
    if (!fresh && this.threads[id].thought) {
      this.threads[id].thought = undefined;
      return this.tell(id);
    }
    this.tell(id, { kind: "turn", fresh });
  }
  edit(id, at) {
    const { items } = this.threads[id];
    if (items.length) items[at % items.length].version++;
    this.tell(id);
  }
  remove(id, at) {
    const { items } = this.threads[id];
    if (items.length) items.splice(at % items.length, 1);
    this.tell(id);
  }
  // One change reaches a page bound to it. Anything else says only "changed".
  tell(id, change) {
    for (const session of [...this.sessions]) session.changed(id, change);
  }
}

/** One authenticated connection. The computer remembers two places in one thread for it. */
class Session {
  live = true;
  feed = {};
  constructor(world, page, signal, invalidate, offline, grantReduced) {
    Object.assign(this, { world, page, invalidate, offline });
    signal.addEventListener("abort", () => this.end(), { once: true });
    this.viewer = { scopes: 7, navigation: 3, steer: true, activity: true, todos: 0, dashboard: false, closeDashboard() {},
      // A connection that died while iOS had the app stopped looks open until this asks.
      checkLiveness: () => setTimeout(() => { if (!this.live && !page.dead && !signal.aborted) offline(); }, 3000),
      close: () => this.end(), read: (method, args) => this.read(method, args),
      followThread: (page, apply) => {
        if (page.revision === this.revision(page.thread)) this.bound = { id: page.thread, apply };
        else queueMicrotask(() => this.live && invalidate());
      } };
  }
  end() {
    this.live = false;
    this.world.computer.sessions.delete(this);
  }
  drop(reason) {
    if (!this.live) return;
    this.end();
    this.offline(reason);
  }
  revision(id) { return JSON.stringify(this.world.computer.threads[id]); }
  changed(id, change) {
    if (this.bound?.id === id && change && this.bound.apply(change)) return;
    if (this.bound?.id === id) this.bound = undefined;
    this.invalidate();
  }
  async read(method, args) {
    const { world, page } = this;
    const answer = this.answer(method, args);
    await world.wait(page);
    if (!this.live) await new Promise(() => {});
    if (answer instanceof Error) throw answer;
    return answer;
  }
  answer(method, args) {
    const { computer } = this.world;
    if (method === "collection.read") {
      const wanted = args.get(2).get(1) === "exact" && args.get(2).get(3).get(1);
      return new Map([[6, Object.keys(computer.threads).filter(id => !wanted || id === wanted)
        .map(id => tuple(id, undefined, undefined, "Thread " + id).set(17, "codex").set(18, "recent"))]]);
    }
    expect(method).toBe("thread.history");
    const id = args.get(1).get(1), before = args.get(3), { items, working, thought } = computer.threads[id];
    if (before === undefined) this.bound = undefined;
    if (before !== undefined) {
      this.world.older++;
      if (this.world.refusing) return new ReadError(WireErrorCode.ERR_ITEM_TOO_LARGE);
    }
    const known = before === undefined || this.feed.id === id && (before === this.feed.head || before === this.feed.earlier);
    const end = before === undefined ? items.length : items.findIndex(({ n }) => String(n) === before);
    if (!known || end < 0) return new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
    const start = Math.max(0, end - answerable), next = start ? String(items[start].n) : undefined;
    this.feed = before === undefined ? { id, head: next, earlier: next && this.feed.id === id ? this.feed.earlier : undefined }
      : { id, earlier: next };
    const page = tuple(items.slice(start, end).map(item => tuple(String(item.n),
      [tuple(String(item.n), item.role, computer.text(item), "message", 0, undefined, BigInt(item.at), item.n % 5 ? undefined : tuple(item.n))]))
      .concat(thought && before === undefined ? [tuple(thought.id, [tuple(thought.id, "tool", thought.text, "thinking", 0)])] : []), next, undefined, tuple(1, 0));
    if (args.get(historyWorkingField)) page.set(workingField, working);
    return Object.assign(page, { thread: id, revision: this.revision(id) });
  }
}

function newWorld(delays = [1]) {
  let at = 0;
  const computer = new Computer(), store = savedStore(), local = new Map();
  return { computer, store, local, online: true, refusing: false, older: 0, measured: 0, page: undefined,
    /** An answer for a page that iOS ended never arrives. */
    wait: page => new Promise(done => setTimeout(() => { if (!page.dead) done(); }, delays[at++ % delays.length])) };
}

/** Start the app as iOS does: with its storage, and nothing else from before. */
async function openPage(hidden = false) {
  const page = world.page = { dead: false };
  dom = new JSDOM(html, { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() {
    this.open = false;
    this.dispatchEvent(new window.Event("close"));
  };
  layout(document.getElementById("detail-main"));
  const host = { id: hostId, hostname: "test.example.com", label: "Studio", key: "B".repeat(43), team: "team.cloudflareaccess.com",
    device, protocol: 3, provisioned: true };
  // Native code runs a call as it arrives. Only its answer can come late.
  window.webkit = { messageHandlers: { phone: { postMessage: async message => {
    const { action, slot, data, saved } = message;
    let answer = "";
    if (saved) answer = world.store.handle(message);
    else if (action === "read" && slot === "hosts") answer = JSON.stringify([host]);
    else if (action === "readLocal") answer = world.local.get(slot) ?? "";
    else if (action === "writeLocal") world.local.set(slot, data);
    else if (action === "public") answer = device;
    else if (action === "open") {
      await world.wait(page);
      if (!world.online) throw new Error("Offline");
      return "ready";
    }
    await new Promise(done => setTimeout(() => { if (!page.dead) done(); }, 0));
    return answer;
  } } } };
  openViewer.mockImplementation(async (_, identity, signal, invalidate, offline, grantReduced) => {
    await world.wait(page);
    signal.throwIfAborted();
    if (!world.online) throw new Error("Offline");
    if (world.computer.revoked) {
      identity.socket.removed = true;
      throw new Error("Removed");
    }
    const session = new Session(world, page, signal, invalidate, offline, grantReduced);
    world.computer.sessions.add(session);
    return session.viewer;
  });
  await import("../apps/ios/client");
}

/** Every message is as tall as the next, so a place in the thread has a number. */
function layout(pane) {
  let top = 0;
  const height = () => pane.children.length * rowHeight;
  Object.defineProperties(pane, {
    clientHeight: { get: () => viewHeight },
    scrollHeight: { get: height },
    scrollTop: { get: () => top = Math.max(0, Math.min(top, height() - viewHeight)), set: value => { top = value; void pane.scrollTop; } },
  });
  const plain = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function() {
    if (this.parentElement !== pane) return plain.call(this);
    world.measured++;
    const y = [...pane.children].indexOf(this) * rowHeight - pane.scrollTop;
    return { top: y, bottom: y + rowHeight, left: 0, right: 300, x: 0, y, width: 300, height: rowHeight };
  };
}

const pane = () => document.getElementById("detail-main");
/** What a message says, without the time that stands right after it. */
const said = node => node.textContent.slice(0, node.textContent.length - (node.querySelector("time")?.textContent.length ?? 0));
const articles = () => [...pane().querySelectorAll(":scope > article:not(.thinking)")].map(node => /m\d+v\d+x*/.exec(said(node))?.[0]);
const opened = () => !document.getElementById("detail").hidden && /^Thread ([ab])$/.exec(document.getElementById("detail-title").textContent)?.[1];
const thinking = () => !!pane().querySelector(":scope > .thinking");
const status = () => document.getElementById("detail-status").textContent;
/** The line above the composer. There is no list here, so only the thread itself can say that it works. */
const doing = () => { const line = document.getElementById("turn-state"); return line.hidden ? "" : line.querySelector("strong").textContent; };
const number = text => Number(/m(\d+)/.exec(text)[1]);
/** What the person is reading: the message at the top of the view, and how far in. */
const reading = () => {
  if (pane().scrollHeight - pane().scrollTop - viewHeight < 70) return "bottom";
  const node = [...pane().children].find(child => child.tagName === "ARTICLE" && child.getBoundingClientRect().bottom > 0);
  return node && /m\d+/.exec(node.textContent)[0] + "@" + node.getBoundingClientRect().top;
};
const seen = () => ({ thread: opened(), articles: articles(), reading: reading(), draft: document.querySelector("footer textarea").value, thought: thinking() });

const thread = fc.constantFrom("a", "b");
const step = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant("open"), thread }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("back") }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("scroll"), to: fc.nat(10) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("earlier", "pull") }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("type"), text: fc.constantFrom("one", "two", "") }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("add"), thread, count: fc.integer({ min: 1, max: 25 }) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("grow"), thread }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("think"), thread }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("turn"), thread, fresh: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("edit", "remove"), thread, at: fc.nat(60) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constantFrom("offline", "online", "drop") }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("away"), ms: fc.constantFrom(200, 4000, 6000, 200000), runs: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("kill"), ms: fc.constantFrom(0, 300, 8000), returned: fc.boolean() }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant("tick"), ms: fc.constantFrom(1, 20, 60, 500, 3000, 40000) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("revoke") }) },
);

const tick = ms => vi.advanceTimersByTimeAsync(ms);
function visible(shown) {
  Object.defineProperty(document, "hidden", { configurable: true, value: !shown });
  document.dispatchEvent(new window.Event("visibilitychange"));
}

async function replay(steps, delays) {
  endPage();
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: 1_800_000_000_000 });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  world = newWorld(delays);
  const { computer, store } = world;
  await openPage();
  await tick(500);

  // One leg of an absence at a time, so nothing else can explain a difference.
  const unchanged = (before, name) => {
    const after = seen();
    expect(after.thread, name + " keeps the screen").toBe(before.thread);
    if (!before.thread) return;
    expect(after.articles.map(number), name + " keeps every message").toEqual(before.articles.map(number));
    // Thinking ends below the messages. Without it, the place can be the end.
    if (!before.thought || after.reading !== "bottom") expect(after.reading, name + " keeps the place").toBe(before.reading);
    expect(after.draft, name + " keeps the draft").toBe(before.draft);
    if (before.draft) {
      expect(document.querySelector("footer").hidden, name + " keeps the composer open").toBe(false);
      expect(document.querySelector("footer").classList.contains("read-only"), name + " keeps the composer editable").toBe(false);
    }
  };
  const check = name => {
    const id = opened();
    if (!id) return;
    const shown = articles();
    if (computer.revoked && ![...computer.sessions].length && !shown.length) return;
    expect(shown.every(Boolean)).toBe(true);
    const places = shown.map(number);
    expect(new Set(places).size, name + ": one row for each message").toBe(places.length);
    if (!pane().querySelector(":scope > .gap")) expect(places, name + ": in order").toEqual([...places].sort((a, b) => a - b));
    if (/Saved copy/.test(status())) expect(thinking(), name + ": a saved copy never thinks").toBe(false);
    // Only a connection can vouch for it, and only the computer can say it works.
    const live = /^Up to date/.test(status());
    if (live) expect(computer.sessions.size, name + ": " + status()).toBeGreaterThan(0);
    else expect(doing(), name + ": " + status()).toBe("");
    if (live && [...computer.sessions].some(session => session.bound?.id === id)) {
      expect(doing(), name + ": whether it works").toBe(computer.threads[id].working ? "Working" : "");
    }
  };

  for (const now of steps) {
    const name = JSON.stringify(now), id = opened();
    if (now.op === "open") {
      if (id) document.getElementById("back").click();
      await tick(1);
      [...document.querySelectorAll("#main .thread")].find(node => node.textContent.includes("Thread " + now.thread))?.click();
    } else if (now.op === "back") document.getElementById("back").click();
    else if (now.op === "scroll" && id) {
      pane().scrollTop = (pane().scrollHeight - viewHeight) * now.to / 10;
      pane().dispatchEvent(new window.Event("scroll"));
    } else if (now.op === "earlier") [...pane().querySelectorAll(":scope > .history-controls button, :scope > button")].find(node => !node.disabled && !node.hidden && node.getAttribute("aria-disabled") !== "true")?.click();
    else if (now.op === "pull" && id) {
      pane().scrollTop = 0;
      pane().dispatchEvent(new window.Event("scroll"));
      await tick(300);
      const node = pane().querySelector("article") ?? pane();
      for (const [kind, y] of [["touchstart", 180], ["touchmove", 300], ["touchend", 300]]) {
        const event = new window.Event(kind, { bubbles: true });
        const finger = { identifier: 0, clientX: 150, clientY: y };
        Object.defineProperty(event, "touches", { value: kind === "touchend" ? [] : [finger] });
        node.dispatchEvent(event);
      }
    }
    else if (now.op === "type" && id && !document.querySelector("footer").hidden) {
      const editor = document.querySelector("footer textarea");
      editor.value = now.text;
      editor.dispatchEvent(new window.Event("input"));
    } else if (now.op === "add") for (let i = 0; i < now.count; i++) computer.add(now.thread);
    else if (now.op === "grow") computer.grow(now.thread);
    else if (now.op === "think") computer.think(now.thread);
    else if (now.op === "turn") computer.turn(now.thread, now.fresh);
    else if (now.op === "edit" || now.op === "remove") computer[now.op](now.thread, now.at);
    else if (now.op === "online") world.online = true;
    else if (now.op === "offline" || now.op === "drop") {
      world.online = now.op === "drop" && world.online;
      const before = seen();
      for (const session of [...computer.sessions]) session.drop();
      unchanged(before, name);
    } else if (now.op === "away" || now.op === "kill") {
      const before = seen();
      visible(false);
      if (now.op === "away") {
        // iOS can let a hidden page run on, or stop it between two of its steps.
        if (now.runs) await tick(now.ms);
        else {
          await tick(0);
          vi.setSystemTime(Date.now() + now.ms);
          // The other end gave up. Nothing told the page.
          if (now.ms > 5000) for (const session of [...computer.sessions]) session.end();
        }
        // News that was on its way can still arrive. Nothing else goes.
        const last = seen(), left = computer.threads[before.thread]?.items.map(({ n }) => n);
        if (left && !computer.revoked) expect(last.articles.map(number))
          .toEqual(expect.arrayContaining(before.articles.map(number).filter(n => left.includes(n))));
        visible(true);
        unchanged(last, name);
      } else {
        await tick(now.ms);
        const last = seen();
        endPage();
        for (const session of [...computer.sessions]) session.end();
        const { online } = world;
        world.online = false;
        await openPage(now.returned);
        await tick(5);
        if (now.returned) visible(true);
        await tick(20);
        if (!computer.revoked) unchanged(last, name);
        world.online = online;
      }
    } else if (now.op === "revoke") {
      computer.revoked = true;
      for (const session of [...computer.sessions]) session.drop(new ReadError(WireErrorCode.ERR_PEER_REVOKED));
    } else if (now.op === "tick") await tick(now.ms);
    await tick(0);
    check(name);
  }

  world.online = true;
  await tick(90000);
  if (computer.revoked) {
    // Whatever was saved or on screen is gone, and nothing brings it back.
    expect(articles()).toEqual([]);
    expect([...store.copies.values()].filter(copy => copy.pairing !== "app")).toEqual([]);
    return;
  }
  for (const id of ["a", "b"]) {
    if (opened()) document.getElementById("back").click();
    await tick(1);
    [...document.querySelectorAll("#main .thread")].find(node => node.textContent.includes("Thread " + id)).click();
    await tick(2000);
    // Read on to the first message, as a person does.
    for (let i = 0; i < 80; i++) {
      const next = [...pane().querySelectorAll(":scope > .history-controls button, :scope > button, :scope > .gap button")].find(node => !node.disabled && !node.hidden && node.getAttribute("aria-disabled") !== "true");
      if (!next) break;
      next.click();
      await tick(500);
    }
    // One that was read long ago can have changed above the newest page. On a
    // new connection, or opened again, all that the person looks at is read again.
    if (id === "a") {
      for (const session of [...computer.sessions]) session.drop();
      computer.edit("a", 0);
    } else {
      document.getElementById("back").click();
      await tick(1);
      [...document.querySelectorAll("#main .thread")].find(node => node.textContent.includes("Thread " + id)).click();
    }
    await tick(8000);
    for (let i = 0; i < 80 && pane().scrollTop > 0; i++) {
      pane().scrollTop -= viewHeight;
      pane().dispatchEvent(new window.Event("scroll"));
      await tick(500);
    }
    const { items, working } = computer.threads[id];
    expect(articles()).toEqual(items.map(item => computer.text(item)));
    expect(pane().querySelector(":scope > .gap")).toBeNull();
    // The times and steps around them are the ones a phone without a copy draws.
    const nodes = [...pane().querySelectorAll(":scope > article:not(.thinking)")], marks = timeMarks(items);
    expect(nodes.map(node => [node.querySelector(".day")?.textContent, node.querySelector(".worked button")?.textContent, node.querySelector("time")?.textContent]))
      .toEqual(items.map(({ n }, i) => [marks[i].above, n % 5 ? undefined : n + " steps", marks[i].below]));
    expect(thinking()).toBe(!!computer.threads[id].thought);
    expect(status()).toBe("Up to date · Encrypted · Studio");
    expect(doing()).toBe(working ? "Working" : "");
    await tick(10000);
    const copy = [...store.copies.values()].find(({ key }) => key.includes('"' + id + '"'));
    expect([...copy.rows].sort((x, y) => x[1].at - y[1].at).map(([, { body }]) => JSON.parse(body).text))
      .toEqual(items.map(item => computer.text(item)));
  }
}

it("keeps the screen through every absence, and ends equal to the computer", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 6, maxLength: 24, size: "max" }),
    fc.array(fc.constantFrom(1, 5, 40, 300), { minLength: 1, maxLength: 6 }), replay), { numRuns: runs });
}, 5000 + runs * 2000);

const read = [{ op: "open", thread: "a" }, { op: "tick", ms: 500 }, { op: "scroll", to: 0 }, { op: "earlier" }, { op: "tick", ms: 500 },
  { op: "scroll", to: 5 }, { op: "type", text: "one" }];
it.each([
  ["a lost connection", [{ op: "offline" }, { op: "tick", ms: 40000 }]],
  ["a short absence", [{ op: "away", ms: 200, runs: true }]],
  ["a long absence", [{ op: "away", ms: 200000, runs: true }]],
  ["a suspended page", [{ op: "away", ms: 200000, runs: false }]],
  ["iOS ending the app", [{ op: "kill", ms: 300, returned: false }]],
  ["iOS ending the page while it is hidden", [{ op: "kill", ms: 8000, returned: true }]],
])("keeps the thread, the place and the draft through %s", (_, steps) =>
  replay([...read, ...steps, { op: "add", thread: "a", count: 30 }, { op: "tick", ms: 3000 }], [5]));

it.each(["offline", "away", "kill"])("ends the thinking, and nothing else, when the connection goes: %s", op =>
  replay([...read, { op: "scroll", to: 10 }, { op: "turn", thread: "a", fresh: true }, { op: "think", thread: "a" }, { op: "tick", ms: 6000 },
    { op, ms: 8000, runs: true, returned: true }, { op: "tick", ms: 40000 }, { op: "online" }, { op: "think", thread: "a" }], [5]));

it("saves older messages that arrive as the app is put away", () =>
  replay([{ op: "open", thread: "a" }, { op: "tick", ms: 500 }, { op: "earlier" }, { op: "kill", ms: 300, returned: false }], [1]));

it("deletes what it saved when the computer removed this iPhone while it was away", () =>
  replay([...read, { op: "kill", ms: 300, returned: false }, { op: "offline" }, { op: "revoke" }, { op: "online" }], [5]));

it("does not repeat a failed read of older messages by itself", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  world = newWorld([5]);
  for (let i = 0; i < 40; i++) world.computer.add("a");
  await openPage();
  await tick(500);
  const older = () => [...pane().querySelectorAll(":scope > .history-controls button, :scope > button")].find(node => !node.disabled && !node.hidden && node.getAttribute("aria-disabled") !== "true");
  [...document.querySelectorAll("#main .thread")].find(node => node.textContent.includes("Thread a")).click();
  await tick(500);
  while (older()) {
    older().click();
    await tick(500);
  }
  pane().scrollTop = 0;
  pane().dispatchEvent(new window.Event("scroll"));
  for (const session of [...world.computer.sessions]) session.drop();
  Object.assign(world, { refusing: true, older: 0 });
  await tick(60000);
  expect(status()).toContain("Message too large");
  // One read for each page size, and then it waits.
  expect(world.older).toBeLessThanOrEqual(2);
  expect(articles()).toHaveLength(52);
  world.refusing = false;
  document.getElementById("refresh").click();
  await tick(5000);
  expect(status()).toBe("Up to date · Encrypted · Studio");
});

/** Open thread a with this many messages, all of them read. */
async function openLong(count) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  world = newWorld([5]);
  for (let i = 12; i < count; i++) world.computer.add("a");
  await openPage();
  await tick(500);
  [...document.querySelectorAll("#main .thread")].find(node => node.textContent.includes("Thread a")).click();
  await tick(500);
  for (let next; next = [...pane().querySelectorAll(":scope > .history-controls button, :scope > button")].find(node => !node.disabled && !node.hidden && node.getAttribute("aria-disabled") !== "true");) {
    next.click();
    await tick(100);
  }
  expect(articles()).toHaveLength(count);
}
const scrollTo = top => {
  pane().scrollTop = top;
  pane().dispatchEvent(new window.Event("scroll"));
};

it("measures a few messages, not each, while text streams and while the person scrolls", async () => {
  await openLong(60);
  const { computer } = world;
  while (computer.threads.a.items.at(-1).role !== "assistant") computer.add("a");
  await tick(6000);
  scrollTo(pane().scrollHeight / 2);
  await tick(6000);
  world.measured = 0;
  for (let i = 0; i < 40; i++) computer.grow("a");
  // It was every message for every piece.
  expect(world.measured).toBe(0);
  scrollTo(pane().scrollHeight);
  // The rows above the newest page are a saved copy again, and scrolling to one reads it again.
  for (const session of [...computer.sessions]) session.drop();
  await tick(3000);
  world.measured = 0;
  for (let i = 0; i < 20; i++) scrollTo(pane().scrollHeight - viewHeight - 100 - i);
  expect(world.measured).toBeLessThanOrEqual(20 * 9);
});

it("reads ten pages into a gap by itself, however much news arrives, and more only when asked", async () => {
  await openLong(12);
  const { computer } = world;
  world.online = false;
  for (const session of [...computer.sessions]) session.drop();
  for (let i = 0; i < 160; i++) computer.add("a");
  Object.assign(world, { online: true, older: 0 });
  await tick(35000);
  expect(world.older).toBe(10);
  for (let i = 0; i < 3; i++) {
    computer.edit("a", computer.threads.a.items.length - 1);
    await tick(1000);
  }
  expect(world.older).toBe(10);
  pane().querySelector(".gap button").click();
  await tick(2000);
  expect(pane().querySelector(".gap")).toBeNull();
  expect(articles()).toHaveLength(172);
});

it.each([["at the end", undefined], ["further up", 60]])("draws a long saved thread first where the person was, %s", async (_, place) => {
  await openLong(120);
  if (place !== undefined) scrollTo(place * rowHeight + 30);
  await tick(3000);
  const last = seen();
  const firstVisible = world.computer.threads.a.items.findIndex(item => "m" + item.n === last.reading?.split("@")[0]);
  visible(false);
  await tick(10);
  endPage();
  for (const session of [...world.computer.sessions]) session.end();
  world.online = false;
  const steps = [];
  await openPage();
  new window.MutationObserver(() => {
    const count = articles().length;
    if (count && count !== steps.at(-1)?.count) steps.push({ count, reading: reading() });
  }).observe(pane(), { childList: true });
  await tick(200);
  // From the first step on, the person sees what they left.
  expect(steps[0].count).toBeLessThanOrEqual(place === undefined ? 30 : 120 - firstVisible + 10);
  expect(steps.length).toBeGreaterThan(1);
  expect(steps.every(step => step.reading === last.reading)).toBe(true);
  expect(seen()).toEqual(last);
});

it("keeps a draft typed before the first history read finishes across a kill", () =>
  replay([{ op: "away", ms: 200000, runs: false }, { op: "open", thread: "a" }, { op: "tick", ms: 60 }, { op: "type", text: "one" },
    { op: "kill", ms: 0, returned: false }, { op: "scroll", to: 0 }, { op: "grow", thread: "a" }, { op: "add", thread: "a", count: 1 },
    { op: "turn", thread: "a", fresh: false }, { op: "turn", thread: "a", fresh: false }, { op: "think", thread: "a" }], [1, 40]));
