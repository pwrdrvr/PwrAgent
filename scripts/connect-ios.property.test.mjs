import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { openViewer, ReadError, tuple } from "../packages/federation/relay/viewer";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({
  ...await importOriginal(), openViewer: vi.fn(),
}));

const source = file => readFileSync(new URL("../apps/ios/" + file, import.meta.url), "utf8");
const computerId = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = computerId(1);
const officeId = computerId(2);
const phoneKey = "A".repeat(43);

let dom;
function teardown() {
  dom?.window.close();
  dom = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
}

afterEach(teardown);

function installWaapiAndStrictDialog(win) {
  const animations = [];
  win.HTMLDialogElement.prototype.showModal = function () {
    if (this.open) {
      throw new win.DOMException(
        "Failed to execute 'showModal' on 'HTMLDialogElement': The element already has an 'open' attribute, and therefore cannot be opened modally.",
        "InvalidStateError",
      );
    }
    this.open = true;
    this.__modal = true;
  };
  win.HTMLDialogElement.prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    this.__modal = false;
    this.dispatchEvent(new win.Event("close"));
  };
  win.HTMLElement.prototype.animate = function () {
    let resolve, reject;
    let settled = false;
    const finished = new Promise((res, rej) => { resolve = res; reject = rej; });
    finished.catch(() => {});
    const anim = {
      target: this,
      finished,
      cancel() {
        if (settled) return;
        settled = true;
        reject(new Error("AbortError"));
      },
      finish() {
        if (settled) return;
        settled = true;
        resolve(anim);
      },
    };
    animations.push(anim);
    return anim;
  };
  return {
    animations,
    finishNext() {
      const a = animations.shift();
      a?.finish();
      return !!a;
    },
    finishAll() {
      while (animations.length) animations.shift().finish();
    },
  };
}

async function mountPhone({ multiple = false, width = 6, page, waapi: enableWaapi = false, reviews = false, scheduleRead } = {}) {
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) =>
    Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(source("Web/index.html"), { pretendToBeVisual: true });
  Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 375 });
  Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 812 });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  const uncaught = [];
  dom.window.addEventListener("error", e => { uncaught.push(e.error ?? e.message); e.preventDefault(); });
  let waapi;
  if (enableWaapi) {
    waapi = installWaapiAndStrictDialog(dom.window);
  } else {
    dom.window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
    dom.window.HTMLDialogElement.prototype.close ??= function () {
      this.open = false;
      this.dispatchEvent(new dom.window.Event("close"));
    };
  }
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

  const host = {
    id: ownerId, hostname: "test.example.com", label: "Studio", key: "A".repeat(43),
    team: "team.cloudflareaccess.com", device: phoneKey, protocol: 3, provisioned: true,
  };
  const hosts = multiple ? [host, { ...host, label: "Office", key: "B".repeat(43), id: officeId }] : [host];
  const reads = [];
  const changes = new Map();
  const offlines = new Map();
  let opens = 0;

  dom.window.webkit = {
    messageHandlers: {
      phone: {
        postMessage: vi.fn(async ({ action, slot }) => {
          if (action === "read" && slot === "hosts") return JSON.stringify(hosts);
          if (action === "public") return phoneKey;
          if (action === "open") return "ready";
          return "";
        }),
      },
    },
  };

  openViewer.mockImplementation(async (_host, identity, signal, invalidate, offline) => {
    opens++;
    if (!changes.has(_host.id)) changes.set(_host.id, new Set());
    if (!offlines.has(_host.id)) offlines.set(_host.id, new Set());
    changes.get(_host.id).add(invalidate);
    offlines.get(_host.id).add(offline);
    signal.addEventListener("abort", () => {
      changes.get(_host.id)?.delete(invalidate);
      offlines.get(_host.id)?.delete(offline);
    }, { once: true });
    identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
    return {
      navigation: 4,
      followThread() {},
      close: () => identity.socket.close(),
      scopes: 7,
      read: async (method, args) => {
        if (scheduleRead) await scheduleRead(_host.id, method);
        const exact = method === "collection.read" && args.get(2).get(1) === "exact";
        const cursor = Number(args.get(3) ?? 0);
        if (exact && (args.get(2).get(2) === "compact" || args.get(2).get(2) === "summary")) {
          const key = args.get(2).get(3);
          const prKey = args.get(2).get(4);
          const row = tuple(key.get(1), undefined, undefined, "Thread " + key.get(1)).set(17, key.get(2));
          if (prKey) {
            const num = Number(prKey.get(4));
            row.set(21, [tuple("github.com", "org", "repo", num, "PR " + num, "passing", "open")]);
            const res = new Map([[6, [row]], [10, tuple(Date.now())]]);
            return page ? await page(res, "review:" + num, _host.id) : res;
          }
          return new Map([[6, [row]]]);
        }
        reads.push([_host.id, method, cursor]);
        if (method === "thread.history") {
          const rows = [tuple("0", "assistant", "Hello from thread", "message", 0)];
          return tuple([tuple("0", rows)], undefined, undefined, tuple(1, 0));
        }
        const rows = Array.from({ length: width }, (_, i) => {
          const id = String(cursor * width + i);
          const row = tuple(id, undefined, undefined, "Thread " + id);
          row.set(8, Date.now() - (cursor * width + i) * 60000);
          row.set(17, "codex");
          row.set(18, "recent");
          row.set(20, "Project-" + (i % 3));
          if (reviews && i < 5) {
            row.set(21, [tuple("github.com", "org", "repo", i + 1, "PR " + (i + 1), "passing", "open")]);
          }
          return row;
        });
        const result = new Map([[6, rows], [7, String(cursor + 1)]]);
        return page ? await page(result, cursor, _host.id) : result;
      },
    };
  });

  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  await import("../apps/ios/client");
  await tick();
  await tick();
  const main = document.getElementById("main");
  return {
    dom,
    waapi,
    uncaught,
    main,
    detail: document.getElementById("detail"),
    drawer: document.getElementById("drawer"),
    status: document.getElementById("status"),
    computersSheet: document.getElementById("computers-sheet"),
    tick,
    reads,
    invalidate: (id = ownerId) => { for (const fn of changes.get(id) ?? []) fn(); },
    drop: (id = ownerId, reason) => { for (const fn of offlines.get(id) ?? []) fn(reason); },
    opens: () => opens,
  };
}

function sendPointer(target, type, x, y, time) {
  const event = new dom.window.Event(type, { bubbles: true });
  Object.defineProperty(event, "timeStamp", { value: time });
  target.dispatchEvent(Object.assign(event, {
    clientX: x, clientY: y, isPrimary: true, pointerId: 1, button: 0,
  }));
}

function mockProjectHitTesting() {
  const list = document.getElementById("project-list");
  vi.spyOn(list, "getBoundingClientRect").mockImplementation(() => ({
    top: 48, bottom: 600, left: 0, right: 293, width: 293, height: 552,
  }));
  document.elementFromPoint = (_x, y) => {
    const rows = [...list.querySelectorAll("[data-project]")];
    const index = Math.floor((y - 48) / 48);
    return rows[index] ?? null;
  };
}

// Fix 1 (P0): Going back from a thread must keep the dashboard mounted and live,
// without reconnecting or purging after 90s.
it("property (Fix 1): returning from a thread keeps the live dashboard mounted across arbitrary dwell times", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 91_000, max: 180_000 }),
    fc.integer({ min: 40, max: 500 }),
    async (dwellMs, scrollTop) => {
      teardown();
      let officeVersion = 0;
      const { main, tick, invalidate, opens } = await mountPhone({
        multiple: true,
        width: 3,
        page: (result, _cursor, id) => {
          result.delete(7);
          if (id === officeId) {
            for (const row of result.get(6)) row.set(4, "Office v" + officeVersion + " #" + row.get(1));
          }
          return result;
        },
      });
      main.scrollTop = scrollTop;
      const beforeRows = [...main.querySelectorAll(".thread")];
      expect(beforeRows.length).toBe(6);
      const studioRow = beforeRows.find(row => JSON.parse(row.dataset.key)[0] === ownerId);
      const opensBeforeThread = opens();

      studioRow.click();
      await tick();
      const opensInThread = opens();
      const detail = document.getElementById("detail");
      if (detail) {
        expect(detail.hidden).toBe(false);
        expect(document.getElementById("detail-main").querySelector("article")?.textContent).toContain("Hello from thread");
      }

      // Dwell past the 90s cache expiry window while a sibling computer updates.
      officeVersion = 1;
      invalidate(officeId);
      await tick(dwellMs);

      document.getElementById("back").click();
      await tick();

      // Returning must NOT reconnect dashboard owners or rebuild/blank the list.
      expect(opens()).toBe(opensInThread);
      expect(opensInThread).toBeLessThanOrEqual(opensBeforeThread + 1);
      expect(main.contains(studioRow)).toBe(true);
      expect(main.scrollTop).toBe(scrollTop);
      expect(main.textContent).not.toContain("Connecting…");
      expect(main.textContent).toContain("Office v1");
    },
  ), { numRuns: 5 });
});

// Fix 3 (P1): Live updates during an edge pull must not cancel the gesture and
// must keep the highlighted project by name even when rows shift.
it("property (Fix 3): live updates during an edge pull keep the gesture active and preserve the highlighted project by name", async () => {
  await fc.assert(fc.asyncProperty(
    fc.uniqueArray(fc.constantFrom("Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"), { minLength: 3, maxLength: 5 }),
    fc.integer({ min: 0, max: 4 }),
    fc.integer({ min: 1, max: 2 }),
    async (baseProjects, pickSeed, insertCount) => {
      teardown();
      const sorted = [...baseProjects].sort((a, b) => a.localeCompare(b));
      const targetIndex = pickSeed % sorted.length;
      const targetName = sorted[targetIndex];
      let projects = [...sorted];

      const { main, tick, invalidate } = await mountPhone({
        width: 1,
        page: result => {
          result.delete(7);
          result.set(6, projects.map((project, i) => {
            const row = tuple("t-" + i, undefined, undefined, "Thread " + project);
            row.set(8, Date.now() - i * 1000).set(17, "codex").set(18, "recent").set(20, project);
            return row;
          }));
          return result;
        },
      });
      mockProjectHitTesting();

      const drawer = document.getElementById("drawer");
      const targetY = 48 + targetIndex * 48 + 20;
      const startY = targetY - 24;

      // Pull past 0.9W (293 * 0.9 = 263.7) and slide vertically >= 12pt onto targetName.
      sendPointer(main, "pointerdown", 5, startY, 0);
      sendPointer(main, "pointermove", 280, startY, 120);
      sendPointer(main, "pointermove", 280, targetY, 200);
      expect(drawer.open).toBe(true);
      expect(document.querySelector("#project-list .highlight")?.dataset.project).toBe(targetName);

      // Live update prepends alphabetically earlier projects, shifting targetName's row down.
      const prepended = Array.from({ length: insertCount }, (_, i) => "AAA-" + i);
      projects = [...prepended, ...sorted];
      invalidate(ownerId);
      await tick(700);

      // Gesture must remain active and keep targetName highlighted (not the shifted project).
      expect(drawer.open).toBe(true);
      expect(document.querySelector("#project-list .highlight")?.dataset.project).toBe(targetName);

      sendPointer(main, "pointerup", 280, targetY, 240);
      expect(document.getElementById("clear-view").hidden).toBe(false);
      expect(document.getElementById("clear-view").textContent).toContain(targetName);
    },
  ), { numRuns: 8 });
});

// Fix 4 (P1): A leftward fling >= 0.5pt/ms cancels and closes the drawer even when
// net dx >= 0.4W and a project was highlighted.
it("property (Fix 4): a leftward fling cancels the drawer pull regardless of net rightward displacement", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 270, max: 310 }),
    fc.integer({ min: 220, max: 550 }),
    fc.integer({ min: 35, max: 80 }),
    fc.integer({ min: 20, max: 50 }),
    async (peakX, pullMs, flingDx, flingMs) => {
      fc.pre(flingDx / flingMs >= 0.6);
      fc.pre(peakX - flingDx - 5 >= 140); // Still well past 0.4W (~117pt) on release!
      teardown();
      const { main } = await mountPhone({ width: 4 });
      mockProjectHitTesting();

      const drawer = document.getElementById("drawer");
      const endX = peakX - flingDx;
      sendPointer(main, "pointerdown", 5, 100, 0);
      sendPointer(main, "pointermove", peakX, 100, pullMs);
      sendPointer(main, "pointermove", peakX, 125, pullMs + 40);
      expect(drawer.open).toBe(true);
      expect(document.querySelector("#project-list .highlight")).not.toBeNull();

      // Flick left quickly while still past 0.4W.
      sendPointer(main, "pointermove", endX, 125, pullMs + 40 + flingMs);
      expect(document.getElementById("project-title").textContent).toBe("Release to cancel");
      sendPointer(main, "pointerup", endX, 125, pullMs + 41 + flingMs);

      expect(drawer.open).toBe(false);
      expect(document.getElementById("clear-view").hidden).toBe(true);
    },
  ), { numRuns: 10 });
});

// Fix 5 (P1): Browsing a project, searching, and clearing filters must preserve
// and restore the exact unfiltered Threads scroll position.
it("property (Fix 5): browsing a project or searching and clearing restores the exact prior Threads scroll offset", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 50, max: 700 }),
    fc.integer({ min: 0, max: 300 }),
    fc.boolean(),
    fc.boolean(),
    async (initialScroll, filteredScroll, doProject, doSearch) => {
      fc.pre(doProject || doSearch);
      teardown();
      const { main } = await mountPhone({ width: 9 });
      main.scrollTop = initialScroll;

      if (doProject) {
        document.getElementById("projects").click();
        const choice = document.querySelector("#project-list button");
        choice.click();
        main.scrollTop = filteredScroll;
      }
      if (doSearch) {
        document.getElementById("search").click();
        const input = document.getElementById("query");
        input.value = "Thread";
        input.dispatchEvent(new dom.window.Event("input"));
        main.scrollTop = filteredScroll;
      }

      document.getElementById("clear-view").click();
      expect(main.scrollTop).toBe(initialScroll);
    },
  ), { numRuns: 10 });
});

// Fix 6 (P1): No manual paging/retry controls; automatic paging continues during
// filters; transient load failures retry automatically with backoff.
it("property (Fix 6): keeps recheck in Filters, pages automatically and retries transient failures with backoff", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("project", "search"),
    fc.integer({ min: 1, max: 3 }),
    async (mode, transientFailures) => {
      teardown();
      let page1Attempts = 0;
      const { main, tick, reads } = await mountPhone({
        width: 6,
        page: (result, cursor) => {
          if (cursor === 1) {
            page1Attempts++;
            if (page1Attempts <= transientFailures) {
              throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
            }
            result.delete(7);
          }
          return result;
        },
      });

      // Recovery stays automatic. A deliberate recheck belongs in the sheet.
      expect(document.querySelectorAll("#filter-sheet #recheck")).toHaveLength(1);
      expect(main.querySelector("#recheck")).toBeNull();
      expect([...document.querySelectorAll("button")].some(b =>
        /More threads|Check for updates/.test(b.textContent ?? ""))).toBe(false);

      if (mode === "project") {
        document.getElementById("projects").click();
        document.querySelector("#project-list button").click();
      } else {
        document.getElementById("search").click();
        const input = document.getElementById("query");
        input.value = "Thread";
        input.dispatchEvent(new dom.window.Event("input"));
      }

      // Scroll near the end while filtered: automatic paging must still run.
      Object.defineProperties(main, {
        clientHeight: { configurable: true, value: 500 },
        scrollHeight: { configurable: true, value: 1200 },
      });
      main.scrollTop = 700;
      main.dispatchEvent(new dom.window.Event("scroll"));
      await tick();
      expect(reads.some(([, method, cursor]) => method === "collection.read" && cursor === 1)).toBe(true);

      // Advance time through exponential backoff without any manual retry click.
      await tick(60_000);
      expect(page1Attempts).toBe(transientFailures + 1);
      expect(main.querySelector(".recovery button")).toBeNull();
    },
  ), { numRuns: 6 });
});

async function replayDrawerSequence(steps) {
  teardown();
  const ui = await mountPhone({ width: 6, waapi: true });
  let t = 1000;
  let lastIntent = "closed";
  for (const step of steps) {
    if (step === "pull-cancel") {
      sendPointer(ui.main, "pointerdown", 8, 160, t);
      t += 200;
      sendPointer(ui.dom.window, "pointermove", 60, 160, t);
      t += 20;
      sendPointer(ui.dom.window, "pointerup", 60, 160, t);
      lastIntent = "closed";
    } else if (step === "pull-open") {
      sendPointer(ui.main, "pointerdown", 8, 160, t);
      t += 20;
      sendPointer(ui.dom.window, "pointermove", 220, 160, t);
      t += 20;
      sendPointer(ui.dom.window, "pointerup", 220, 160, t);
      lastIntent = "open";
    } else if (step === "tap-projects") {
      document.getElementById("projects").click();
      lastIntent = "open";
    } else if (step === "tap-close-drawer") {
      document.getElementById("close-drawer").click();
      lastIntent = "closed";
    } else if (step === "switch-tab") {
      const tabs = document.querySelectorAll("#tabs button");
      tabs[1].click();
      tabs[0].click();
      expect(ui.drawer.open).toBe(false);
      expect(ui.drawer.classList.contains("preview")).toBe(false);
      lastIntent = "closed";
    } else if (step === "finish-anim") {
      ui.waapi.finishNext();
    } else if (step === "finish-all") {
      ui.waapi.finishAll();
    }
    await ui.tick();
    expect(ui.uncaught).toEqual([]);
  }
  ui.waapi.finishAll();
  await ui.tick();
  expect(ui.uncaught).toEqual([]);
  expect(ui.drawer.classList.contains("preview")).toBe(false);
  expect(ui.drawer.open).toBe(lastIntent === "open");
}

// Pinned MBT counterexamples caught under real WAAPI + HTMLDialogElement.showModal semantics.
it("pinned MBT: tapping Projects during a cancelled drawer settle does not throw InvalidStateError", () =>
  replayDrawerSequence(["pull-cancel", "tap-projects"]));

it("pinned MBT: switching tabs during a cancelled drawer settle tears down preview state", () =>
  replayDrawerSequence(["pull-cancel", "switch-tab"]));

it("pinned MBT: reopening drawer mid-close animation is not closed by stale animation completion", () =>
  replayDrawerSequence(["tap-projects", "tap-close-drawer", "tap-projects", "finish-all"]));

it("MBT property: drawer gestures, modal toggles, tab switches, and WAAPI animations preserve invariants", async () => {
  const ops = fc.array(fc.constantFrom(
    "pull-cancel", "pull-open", "tap-projects", "tap-close-drawer", "switch-tab", "finish-anim", "finish-all",
  ), { minLength: 2, maxLength: 10, size: "max" });
  await fc.assert(fc.asyncProperty(ops, replayDrawerSequence), {
    numRuns: Number(process.env.MBT_RUNS ?? 10),
  });
});

// Pinned DST counterexamples for mid-pop WAAPI interleavings.
it("pinned DST: tapping coverage button or another thread mid-pop settles cleanly and restores focus", async () => {
  const ui = await mountPhone({ width: 6, waapi: true });
  const rows = ui.main.querySelectorAll("button.thread");
  rows[0].focus();
  rows[0].click();
  await ui.tick();
  ui.waapi.finishAll();
  await ui.tick();

  // Start pop animation without finishing it yet.
  document.getElementById("back").click();
  await ui.tick();

  // Tapping status mid-pop must flush the pop and open the Computers sheet immediately.
  ui.status.click();
  await ui.tick();
  expect(ui.computersSheet.open).toBe(true);
  ui.computersSheet.close();

  // Push again, start pop, then mid-pop tap row 1 and simulate browser blur on inert base.
  rows[0].focus();
  rows[0].click();
  await ui.tick();
  ui.waapi.finishAll();
  document.getElementById("back").click();
  await ui.tick();
  rows[1].focus();
  rows[1].click();
  rows[1].blur();
  await ui.tick();
  ui.waapi.finishAll();
  await ui.tick();
  expect(ui.detail.hidden).toBe(false);

  document.getElementById("back").click();
  await ui.tick();
  ui.waapi.finishAll();
  await ui.tick();
  expect(ui.detail.hidden).toBe(true);
  expect(document.activeElement).toBe(rows[1]);
});

// DST scheduler interleaving across real client.ts async read boundaries.
it("DST property: interleaved reads, transient errors, disconnects, search, and push/pop stay consistent", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.array(fc.constantFrom(
      "fail-next-page", "scroll-more", "search", "clear", "drop-office", "advance-2s", "open-and-back", "wait-one",
    ), { minLength: 4, maxLength: 14, size: "max" }),
    async (scheduler, actions) => {
      teardown();
      let failNext = false;
      const ui = await mountPhone({
        multiple: true,
        width: 4,
        waapi: true,
        scheduleRead: () => scheduler.schedule(Promise.resolve()),
        page: (result, cursor) => {
          if (failNext) {
            failNext = false;
            throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
          }
          if (cursor >= 2) result.delete(7);
          return result;
        },
      });
      await scheduler.waitAll();
      await ui.tick();
      for (const action of actions) {
        if (action === "fail-next-page") failNext = true;
        else if (action === "scroll-more") {
          Object.defineProperties(ui.main, {
            clientHeight: { configurable: true, value: 400 },
            scrollHeight: { configurable: true, value: 1200 },
          });
          ui.main.scrollTop = 0;
          ui.main.dispatchEvent(new ui.dom.window.Event("scroll"));
          ui.main.scrollTop = 800;
          ui.main.dispatchEvent(new ui.dom.window.Event("scroll"));
        } else if (action === "search") {
          const q = document.getElementById("query");
          q.value = "Thread 5";
          q.dispatchEvent(new ui.dom.window.Event("input"));
        } else if (action === "clear") {
          const clear = document.getElementById("clear-view");
          if (!clear.hidden) clear.click();
        } else if (action === "drop-office") {
          ui.drop(officeId);
        } else if (action === "advance-2s") {
          await ui.tick(2100);
        } else if (action === "open-and-back") {
          const btn = ui.main.querySelector("button.thread");
          if (btn && ui.detail.hidden) {
            btn.click();
            await ui.tick();
            document.getElementById("back").click();
            ui.waapi.finishAll();
          }
        } else if (action === "wait-one") {
          if (scheduler.count() > 0) await scheduler.waitOne();
        }
        await ui.tick();
        expect(ui.uncaught).toEqual([]);
      }
      failNext = false;
      for (let i = 0; i < 6; i++) {
        await ui.tick(5000);
        await scheduler.waitAll();
        await ui.tick();
      }
      ui.waapi.finishAll();
      await ui.tick();
      expect(ui.uncaught).toEqual([]);
      expect(ui.detail.hidden).toBe(true);
      const texts = [...ui.main.querySelectorAll("button")].map(b => b.textContent ?? "");
      expect(texts.some(t => /More threads|Check for updates/.test(t))).toBe(false);
    },
  ), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// Deterministic scaling regression: bounds layout reads to O(log N) and avoids
// redundant DOM scans/rebuilds during live update bursts and offline toggles.
it("scaling: bounds preservePosition layout reads and avoids redundant DOM rebuilds on live updates", async () => {
  let seq = 0;
  const n = 120;
  const ui = await mountPhone({
    multiple: true,
    width: n,
    reviews: true,
    waapi: true,
    page: result => {
      const rows = result.get(6);
      rows[0].set(4, "Hot " + seq);
      result.delete(7);
      return result;
    },
  });

  let timeScans = 0;
  let rectCalls = 0;
  let projectRebuilds = 0;
  let computerSheetRebuilds = 0;

  const origQsa = ui.main.querySelectorAll.bind(ui.main);
  ui.main.querySelectorAll = sel => {
    if (sel === "time[data-updated]") timeScans++;
    return origQsa(sel);
  };
  const origRect = ui.dom.window.HTMLElement.prototype.getBoundingClientRect;
  ui.dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.dataset?.key) {
      rectCalls++;
      const idx = [...(this.parentElement?.children ?? [])].indexOf(this);
      return {
        top: idx * 50 - (ui.main.scrollTop || 0),
        bottom: (idx + 1) * 50 - (ui.main.scrollTop || 0),
        left: 0, right: 375, width: 375, height: 50,
      };
    }
    return origRect.call(this);
  };
  const projectList = document.getElementById("project-list");
  const origProjReplace = projectList.replaceChildren.bind(projectList);
  projectList.replaceChildren = (...args) => { projectRebuilds++; return origProjReplace(...args); };

  const computersList = document.getElementById("computers-list");
  const origCompReplace = computersList.replaceChildren.bind(computersList);
  computersList.replaceChildren = (...args) => { computerSheetRebuilds++; return origCompReplace(...args); };

  ui.main.scrollTop = Math.floor(n * 0.75) * 50;
  document.getElementById("projects").click();
  ui.waapi.finishAll();
  ui.computersSheet.open = true;

  for (let u = 0; u < 10; u++) {
    seq++;
    ui.invalidate(ownerId);
    await ui.tick(700);
  }
  const projectRebuildsDuringUpdates = projectRebuilds;

  ui.drawer.close();
  ui.computersSheet.open = false;
  document.querySelector("#tabs [data-tab=Reviews]").click();
  await ui.tick();
  const reviewBefore = [...ui.main.querySelectorAll(".review")];
  ui.drop(officeId);
  await ui.tick();
  const reviewAfter = [...ui.main.querySelectorAll(".review")];
  const reviewsRecreated = reviewBefore.filter((node, i) => reviewAfter[i] !== node).length;

  expect(timeScans).toBe(0);
  expect(projectRebuildsDuringUpdates).toBe(1);
  expect(computerSheetRebuilds).toBe(1);
  expect(reviewsRecreated).toBe(0);
  expect(rectCalls).toBeLessThan(120);
});

// Pinned review-fix regression (Finding #2): re-checking a review then visiting
// its linked thread must still clear reviewView so returning and opening other reviews work.
it("pinned review fix: re-checking a review then opening its thread keeps Reviews navigation alive", async () => {
  const ui = await mountPhone({ width: 4, reviews: true, waapi: true });
  document.querySelector("#tabs [data-tab=Reviews]").click();
  await ui.tick();

  // Open PR 1, tap "Check now" (increments selectionId with fresh === false), then open its thread.
  const reviewButtons = [...ui.main.querySelectorAll("button.review")];
  reviewButtons[0].click();
  await ui.tick();
  ui.waapi.finishAll();
  const detailMain = document.getElementById("detail-main");
  const checkNow = [...detailMain.querySelectorAll("button")].find(b => b.textContent === "Check now");
  expect(checkNow).toBeTruthy();
  checkNow.click();
  await ui.tick();
  const openThread = detailMain.querySelector("button.notice");
  expect(openThread).toBeTruthy();
  openThread.click();
  await ui.tick();
  ui.waapi.finishAll();
  expect(ui.detail.hidden).toBe(false);

  // Returning from the thread must reopen PR 1 visibly, and leaving lets the user open PR 2.
  document.getElementById("back").click();
  await ui.tick();
  ui.waapi.finishAll();
  await ui.tick();
  expect(ui.detail.hidden).toBe(false);
  expect(detailMain.textContent).toContain("PR 1");

  document.getElementById("back").click();
  await ui.tick();
  ui.waapi.finishAll();
  await ui.tick();
  expect(ui.detail.hidden).toBe(true);

  reviewButtons[1].click();
  await ui.tick();
  ui.waapi.finishAll();
  expect(ui.detail.hidden).toBe(false);
  expect(detailMain.textContent).toContain("PR 2");
});

// Pinned review-fix regression (Finding #4): tapping another review mid-pop from a
// review-linked thread must NOT fire the superseded pop's afterPop (reopenReview).
it("pinned review fix: pushing a new review mid-pop does not run superseded afterPop", async () => {
  const ui = await mountPhone({ width: 4, reviews: true, waapi: true });
  document.querySelector("#tabs [data-tab=Reviews]").click();
  await ui.tick();
  const reviewButtons = [...ui.main.querySelectorAll("button.review")];

  // Open PR 1 -> Open its linked thread -> Tap Back (starts pop animation with afterPop = reopenReview(PR 1)).
  reviewButtons[0].click();
  await ui.tick();
  ui.waapi.finishAll();
  const detailMain = document.getElementById("detail-main");
  detailMain.querySelector("button.notice").click();
  await ui.tick();
  ui.waapi.finishAll();

  document.getElementById("back").click();
  await ui.tick();
  // Mid-pop (animation NOT finished): tap PR 2 instead.
  reviewButtons[1].click();
  await ui.tick();
  ui.waapi.finishAll();
  await ui.tick();
  expect(ui.detail.hidden).toBe(false);
  expect(detailMain.textContent).toContain("PR 2");
  expect(detailMain.textContent).not.toContain("PR 1");
});

// Pinned review-fix regression (Finding #5): re-attaching a cached thread row after
// switching tabs or clearing a filter immediately refreshes its relative timestamp.
it("pinned review fix: re-attaching cached thread rows after tab switch refreshes relative ages", async () => {
  const ui = await mountPhone({ width: 2 });
  const row = ui.main.querySelector("button.thread");
  expect(row.querySelector("time[data-updated]").textContent).toBe("Now");

  // Switch away to Reviews so the cached thread row detaches from #main.
  document.querySelector("#tabs [data-tab=Reviews]").click();
  await ui.tick();
  expect(row.isConnected).toBe(false);

  // Advance clock by 5 minutes without hitting a 60s interval after return.
  vi.setSystemTime(Date.now() + 5 * 60_000);
  document.querySelector("#tabs [data-tab=Threads]").click();
  await ui.tick();
  expect(row.isConnected).toBe(true);
  expect(row.querySelector("time[data-updated]").textContent).toBe("5m");
});

// Card 1 property: rightward drawer swipe starts from ANY horizontal x on #main,
// locks touchmove scroll once horizontal drag engages, and snaps open to scrub on
// vertical movement after a short partial pull.
it("property (Card 1): drawer opens from anywhere on #main, prevents underlying touch scroll, and snaps open on partial-pull scrub", async () => {
  const ui = await mountPhone({ width: 3 });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const list = document.getElementById("project-list");
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 48, bottom: 600, left: 0, right: 304, width: 304, height: 552 });
  document.elementFromPoint = (_x, y) => y >= 48 && y < 120 ? list.querySelector("[data-project]") : null;

  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 40, max: 240 }),
    fc.integer({ min: 60, max: 110 }),
    fc.integer({ min: 16, max: 60 }),
    async (startX, pullDx, verticalDy) => {
      // Simulate touchstart + pointerdown in the middle of the screen (well past 20px edge).
      const touchStart = new ui.dom.window.Event("touchstart", { bubbles: true, cancelable: true });
      Object.defineProperty(touchStart, "touches", { value: [{ clientX: startX, clientY: 160 }] });
      ui.main.dispatchEvent(touchStart);

      sendPointer(ui.main, "pointerdown", startX, 160, 0);
      sendPointer(ui.dom.window, "pointermove", startX + pullDx, 160, 120);
      expect(ui.drawer.open).toBe(true);
      expect(ui.drawer.classList.contains("preview")).toBe(true);

      // Non-passive touchmove must cancel native scroll once horizontal drag locks.
      const touchMove = new ui.dom.window.Event("touchmove", { bubbles: true, cancelable: true });
      Object.defineProperty(touchMove, "touches", { value: [{ clientX: startX + pullDx, clientY: 160 + verticalDy }] });
      ui.main.dispatchEvent(touchMove);
      expect(touchMove.defaultPrevented).toBe(true);

      // Moving vertically while partially pulled out snaps the drawer fully open (translateX(0px)) and arms scrubbing.
      sendPointer(ui.dom.window, "pointermove", startX + pullDx, 160 + verticalDy, 180);
      expect(ui.drawer.style.transform).toBe("translateX(0px)");
      expect(document.getElementById("project-title").textContent).toMatch(/Release to browse|Slide up or down/);

      // Leftward fling cancels cleanly.
      sendPointer(ui.dom.window, "pointermove", startX + pullDx - 90, 160 + verticalDy, 210);
      sendPointer(ui.dom.window, "pointerup", startX + pullDx - 90, 160 + verticalDy, 212);
      await ui.tick();
      expect(ui.drawer.open).toBe(false);
    },
  ), { numRuns: 20 });
});

// Card 2 property: arbitrary and adversarial Markdown always renders safely
// without raw HTML injection, unsafe protocols, or unbounded DOM growth.
it("property (Card 2): GFM Markdown renderer is strictly XSS-safe, protocol-safe, and node-bounded", async () => {
  const { messageArticle } = await import("../apps/ios/transcript");
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const lineArb = fc.oneof(
      fc.constant("| Col A | Col B | Col C |"),
      fc.constant("|---|:---:|---:|"),
      fc.constant("| `a | b` | ~~old~~ | **123** |"),
      fc.constant("> quoted **line** with [x](javascript:alert(1))"),
      fc.constant("- [x] done item with <script>alert(1)</script>"),
      fc.constant("  - nested item [safe](https://example.com/ok)"),
      fc.constant("---"),
      fc.constant("```ts"),
      fc.constant("const x = '<img src=x onerror=alert(1)>';"),
      fc.constant("```"),
      fc.string({ maxLength: 60 }),
    );
    fc.assert(fc.property(fc.array(lineArb, { minLength: 1, maxLength: 40 }), lines => {
      const text = lines.join("\n");
      const article = messageArticle("assistant", "message", text, false, () => {});
      expect(article.querySelector("script, iframe, img, style, object, embed")).toBeNull();
      const allNodes = article.querySelectorAll("*");
      expect(allNodes.length).toBeLessThanOrEqual(1250);
      for (const node of allNodes) {
        for (const attr of node.attributes) {
          expect(attr.name.toLowerCase().startsWith("on")).toBe(false);
        }
        if (node.tagName === "A") {
          expect(node.getAttribute("href")?.startsWith("https://")).toBe(true);
        }
      }
    }), { numRuns: 60 });
  } finally {
    globalThis.document = prevDoc;
    vi.unstubAllGlobals();
  }
});

// Property: Codex async question replies never leak raw XML/JSON wrapper syntax
// and always preserve every question and answer safely without unsafe DOM/hrefs.
it("property: structured Codex async question replies render cleanly without leaking envelope markup", async () => {
  const { messageArticle } = await import("../apps/ios/transcript");
  const { formatCodexAsyncQuestionReply, codexAsyncQuestionItemId } = await import("../packages/shared/src/codex-async-questions");
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const nonBlank = fc.string({ minLength: 1, maxLength: 80 }).filter(s => s.trim().length > 0 && !s.includes("\r") && !s.includes("\n"));
    const qaArb = fc.array(
      fc.record({
        question: nonBlank,
        answer: nonBlank,
      }),
      { minLength: 1, maxLength: 6 },
    );
    fc.assert(fc.property(qaArb, fc.boolean(), (items, withIdePrefix) => {
      const formatted = formatCodexAsyncQuestionReply(items.map((item, idx) => ({
        questionItemId: codexAsyncQuestionItemId("call_test", idx),
        question: item.question,
        answer: item.answer,
      })));
      expect(formatted).toBeTruthy();
      const raw = withIdePrefix
        ? `# Context from my IDE setup:\nfoo\n## My request for Codex:\n${formatted}`
        : formatted;
      const article = messageArticle("user", "message", raw, false, () => {});
      expect(article.querySelector("script, iframe, img, style, object, embed")).toBeNull();
      expect(article.textContent).not.toContain("<send_user_message_question_reply>");
      expect(article.textContent).not.toContain("questionItemId");
      const renderedQuestions = [...article.querySelectorAll(".md-qa-q")].map(n => n.textContent);
      expect(renderedQuestions).toEqual(items.map(i => i.question));
      const renderedAnswers = [...article.querySelectorAll(".md-qa-a")].map(n => n.textContent?.trim());
      expect(renderedAnswers).toEqual(items.map(i => i.answer.trim()));
      for (const a of article.querySelectorAll("a")) {
        expect(a.getAttribute("href")?.startsWith("https://")).toBe(true);
      }
    }), { numRuns: 50 });
  } finally {
    globalThis.document = prevDoc;
    vi.unstubAllGlobals();
  }
});

// Scaling & node-budget regression: unmatched <details>/<handoff-summary> lines
// stay linear and multi-piece Linear pastes share the 1,200-node DOM budget.
it("scaling: unmatched fold tags and multi-piece Linear pastes stay linear and within the shared DOM budget", async () => {
  const { messageArticle } = await import("../apps/ios/transcript");
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const unclosedDetails = "<details>\n".repeat(400) + "<handoff-summary from=\"Codex\">\n".repeat(400);
    const foldArticle = messageArticle("assistant", "message", unclosedDetails, false, () => {});
    expect(foldArticle.querySelectorAll("*").length).toBeLessThanOrEqual(1250);

    const linearPieces = Array.from({ length: 40 }, (_, i) =>
      `- **item ${i}** with \`code\` and [ok](https://example.com/${i})\n<linear-image>{"attrs":{"src":"https://uploads.linear.app/a/${i}.png","alt":"img${i}"}}</linear-image>`,
    ).join("\n");
    const linear = `<issue identifier="PWR-999"><title>Dense</title><description>${linearPieces}</description></issue>`;
    const linearArticle = messageArticle("user", "message", linear, false, () => {});
    expect(linearArticle.querySelectorAll("*").length).toBeLessThanOrEqual(1350);
    expect(linearArticle.querySelector(".md-issue-id")?.textContent).toBe("PWR-999");

    // Finding #8: inline triple-backtick spans at line start must not open a fenced code block.
    const inlineTicks = "```foo``` on line one\n```a`b``` on line two\n\nFollowing paragraph stays visible.";
    const ticksArticle = messageArticle("assistant", "message", inlineTicks, false, () => {});
    expect(ticksArticle.querySelector("pre")).toBeNull();
    expect(ticksArticle.textContent).toContain("Following paragraph stays visible.");
    expect(ticksArticle.querySelectorAll("p").length).toBe(2);
  } finally {
    globalThis.document = prevDoc;
    vi.unstubAllGlobals();
  }
});

// MBT & DST regressions for To-do scope gating, blocked prereqs, idempotent retries,
// sheet scroll-vs-drag guard, and snapped drawer pull-back cancel.
it("MBT: to-do cards enforce scope 15, preserve blocked prerequisites after failures, and keep requestId on retryable errors", async () => {
  const { renderTodoCard: render } = await import("../apps/ios/todo-card");
  const { ReadError } = await import("../packages/federation/relay/viewer");
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  // Only a card on screen follows its to-do. Each one here is another to-do.
  let made = 0;
  const renderTodoCard = (todo, handlers) => {
    const card = render({ ...todo, id: "todo-" + ++made }, { here: () => true, ...handlers });
    document.body.append(card);
    return card;
  };
  vi.stubGlobal("CSS", { escape: value => value });
  vi.stubGlobal("window", dom.window);
  try {
    const baseTodo = {
      host: { id: "00000000-0000-4000-8000-000000000001", name: "Studio", key: "k", hostname: "h", device: "d" },
      id: "todo-1",
      backend: "codex",
      threadId: "t1",
      title: "Merge PR #42",
      kind: "pull_request",
      updatedAt: 5000,
      running: false,
      action: { type: "merge_pull_request", label: "Merge PR", mergeMethod: "squash" },
      items: [{ id: "req", text: "CI green", checked: false, prerequisite: true }],
    };

    // Scope 7 (without SCOPE_THREAD_MANAGE bit 8) must render read-only.
    const scope7Card = renderTodoCard(baseTodo, {
      hostLabel: "Studio",
      viewer: { scopes: 7, read: vi.fn() },
      showThreadLink: false,
      onOpenThread: () => {},
      onRefresh: () => {},
    });
    expect(scope7Card.querySelector("button.primary")).toBeNull();
    expect(scope7Card.textContent).toContain("This iPhone can read this, but not change it.");

    // Scope 15: primary stays disabled after a failed Dismiss when required prereq is unchecked.
    const failingViewer = {
      scopes: 15,
      read: vi.fn(async () => { throw new ReadError(500, "temporary failure", true); }),
    };
    const prereqCard = renderTodoCard(baseTodo, {
      hostLabel: "Studio",
      viewer: failingViewer,
      showThreadLink: false,
      onOpenThread: () => {},
      onRefresh: () => {},
    });
    const primary = () => prereqCard.querySelector("button.primary");
    expect(primary().disabled).toBe(true);
    prereqCard.querySelector("button.todo-dismiss").click();
    // Hashing the request takes as long as it takes. The buttons return when it failed.
    await vi.waitFor(() => {
      expect(failingViewer.read).toHaveBeenCalledOnce();
      expect(prereqCard.querySelector("button.todo-dismiss").disabled).toBe(false);
    });
    expect(primary().disabled).toBe(true);
    expect(prereqCard.textContent).toContain("Check the required steps first.");

    // Retryable failure preserves the same requestId across retries on confirmed primary action.
    const seenReqIds = [];
    const retryViewer = {
      scopes: 15,
      read: vi.fn(async (_method, req) => {
        seenReqIds.push(req.get(3));
        if (seenReqIds.length === 1) throw new ReadError(503, "network drop", true);
        return new Map([[9, new Map()]]);
      }),
    };
    const retryCard = renderTodoCard({ ...baseTodo, items: [] }, {
      hostLabel: "Studio",
      viewer: retryViewer,
      showThreadLink: false,
      onOpenThread: () => {},
      onRefresh: () => {},
    });
    retryCard.querySelector("button.primary").click();
    retryCard.querySelector(".todo-confirm button.primary").click();
    await vi.waitFor(() => {
      expect(seenReqIds).toHaveLength(1);
      expect(retryCard.querySelector("button.primary").disabled).toBe(false);
    });
    retryCard.querySelector("button.primary").click();
    retryCard.querySelector(".todo-confirm button.primary").click();
    await vi.waitFor(() => expect(seenReqIds).toHaveLength(2));
    expect(seenReqIds[0]).toBe(seenReqIds[1]);

    // Finding #2: truncated start_thread card (promptHash omitted) hides Start button and directs to desktop.
    const truncatedStartCard = renderTodoCard({
      ...baseTodo,
      items: [],
      action: { type: "start_thread", label: "Start thread", prompt: "Long prompt…", executionMode: "full-access" },
    }, {
      hostLabel: "Studio",
      viewer: { scopes: 15, read: vi.fn() },
      showThreadLink: false,
      onOpenThread: () => {},
      onRefresh: () => {},
    });
    expect(truncatedStartCard.querySelector("button.primary")).toBeNull();
    expect(truncatedStartCard.textContent).toContain("Open on a computer to read the whole prompt");
    expect(truncatedStartCard.querySelector("button.todo-dismiss")).not.toBeNull();
  } finally {
    globalThis.document = prevDoc;
    vi.unstubAllGlobals();
  }
});

it("MBT: sheet swipe-down ignores gestures that start by scrolling upward and snapped drawer un-snaps on slow pull-back", async () => {
  const ui = await mountPhone({ width: 3 });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
  const sheet = document.getElementById("filter-sheet");
  vi.spyOn(sheet, "getBoundingClientRect").mockReturnValue({ top: 200, bottom: 844, left: 0, right: 390, width: 390, height: 644 });
  sheet.showModal();
  sendPointer(sheet, "pointerdown", 180, 300, 10);
  sendPointer(ui.dom.window, "pointermove", 180, 280, 20);
  sendPointer(ui.dom.window, "pointermove", 180, 420, 40);
  sendPointer(ui.dom.window, "pointerup", 180, 420, 50);
  expect(sheet.open).toBe(true);
  sheet.close();

  // Verify snapped drawer cleanly un-snaps when slowly pulled back left near start.
  sendPointer(ui.main, "pointerdown", 100, 160, 100);
  sendPointer(ui.dom.window, "pointermove", 160, 160, 120);
  sendPointer(ui.dom.window, "pointermove", 160, 180, 140);
  expect(ui.drawer.style.transform).toBe("translateX(0px)");
  // Slowly pull back to dx = 10 (< 24) without fast velocity; should un-snap and cancel on release.
  sendPointer(ui.dom.window, "pointermove", 110, 180, 340);
  sendPointer(ui.dom.window, "pointerup", 110, 180, 350);
  await ui.tick();
  expect(ui.drawer.open).toBe(false);
});

// The computers are the truth here: each has threads, some are paired with
// the phone, and each paired one lists the others it can reach. Whatever the
// pairings show, the phone lists every reachable thread once.
it("property: any set of pairings shows each thread once, by the best route", async () => {
  const { belongs, combine, pairedWith, through } = await import("../apps/ios/combined");
  const threads = ["a", "b", "c"];
  const scenario = fc.array(fc.record({
    computer: fc.nat(3),
    state: fc.constantFrom("Live", "Offline", "Connecting"),
    // An older build has no window, so it cannot name itself or others.
    named: fc.boolean(),
    // A paired computer that is away can still have its last list, or not.
    listed: fc.boolean(),
    others: fc.array(fc.record({
      computer: fc.nat(3), access: fc.constantFrom(undefined, 3, 7), version: fc.constantFrom(5, 7),
      shown: fc.subarray(threads),
    }), { maxLength: 4 }),
  }), { minLength: 1, maxLength: 4 });
  fc.assert(fc.property(scenario, pairings => {
    // A phone pairs with one computer once.
    const unique = pairings.filter((pairing, i) => pairings.findIndex(other => other.computer === pairing.computer) === i);
    const owner = n => "computer-" + n;
    // Two computers never create a provider thread at one moment.
    const item = (host, n, id, remote) => ({ host, id, backend: "codex", created: n * 10 + threads.indexOf(id) + 1,
      updated: n * 10 + threads.indexOf(id), reviews: [], ...(remote && { remote: owner(n) }) });
    const views = unique.map((pairing, index) => {
      const host = { id: "pairing-" + index };
      const rows = pairing.listed ? threads.map(id => item(host, pairing.computer, id)) : [];
      const owners = new Map();
      if (pairing.named) {
        for (const other of pairing.others) {
          if (other.computer === pairing.computer || owners.has(owner(other.computer))) continue;
          owners.set(owner(other.computer), { state: "included", access: other.access, version: other.access && other.version });
          for (const id of other.shown) rows.push(item(host, other.computer, id, true));
        }
      }
      return { host, state: pairing.state, items: new Map(rows.map((row, i) => [String(i), row])),
        ...(pairing.named && { window: { local: owner(pairing.computer), owners } }) };
    });
    const truth = (view, row) => row.remote ?? owner(unique[views.findIndex(({ host }) => host === row.host)].computer);
    const shown = combine(views);
    // What an unreachable gateway last said about another computer counts only
    // while nothing live can speak for that computer.
    const spoken = new Set(views.filter(view => view.state === "Live" && view.window)
      .flatMap(({ window }) => [window.local, ...window.owners.keys()]));
    const listed = new Set(views.flatMap(view => [...view.items.values()]
      .filter(row => !row.remote || view.state === "Live" || !spoken.has(row.remote)).map(row => truth(view, row) + row.id)));
    expect(shown.map(row => truth(undefined, row) + row.id).sort()).toEqual([...listed].sort());
    for (const row of shown) {
      if (!row.remote) continue;
      // The computer's own pairing always wins while it has the thread.
      const direct = unique.findIndex(({ computer }) => owner(computer) === row.remote);
      expect(direct >= 0 && unique[direct].listed).toBe(false);
      // Otherwise no other pairing that lists it can do more.
      const power = view => {
        const { access = 0, version = 0 } = view.window.owners.get(row.remote);
        return [view.state === "Live", access, version].map(Number);
      };
      const mine = power(views.find(({ host }) => host === row.host));
      for (const view of views) {
        if (![...view.items.values()].some(other => other.remote === row.remote && other.id === row.id)) continue;
        const theirs = power(view);
        const first = theirs.findIndex((value, i) => value !== mine[i]);
        expect(first < 0 || theirs[first] < mine[first]).toBe(true);
      }
    }
    // Filters by computer split the list and lose nothing.
    if (views.length > 1) {
      const filters = new Set(shown.map(row => row.remote ? pairedWith(views, row.remote)?.host.id ?? row.remote : row.host.id));
      const filtered = [...filters].flatMap(filter => shown.filter(row => belongs(views, row, filter)));
      expect(filtered.map(row => shown.indexOf(row)).sort((a, b) => a - b)).toEqual(shown.map((_, i) => i));
    }
    // Every other computer is asked through one pairing, never a second time
    // when its own pairing is live.
    for (const [id, { view }] of through(views)) {
      expect(view.window.owners.has(id)).toBe(true);
      expect(pairedWith(views, id)?.state).not.toBe("Live");
    }
  }), { numRuns: 100 });
});

// A gateway and three computers behind it. A read takes time, can fail, and shows
// the cards that computer had when it answered.
const todoStep = fc.oneof(
  fc.record({ kind: fc.constant("row"), id: fc.nat(3) }),
  fc.record({ kind: fc.constant("act"), id: fc.nat(3) }),
  fc.record({ kind: fc.constant("look") }),
  fc.record({ kind: fc.constant("route"), id: fc.nat(3), wanted: fc.boolean() }),
  fc.record({ kind: fc.constant("health"), id: fc.nat(3), healthy: fc.boolean() }),
  fc.record({ kind: fc.constant("wait"), ms: fc.constantFrom(1, 50, 400, 3000, 6000, 40000) }),
);
async function replayTodos(steps, delay) {
  const { TodoReads } = await import("../apps/ios/todo-reads");
  vi.useFakeTimers();
  const lifetime = new AbortController();
  try {
    const ids = ["a", "b", "c", "d"];
    const truth = new Map(ids.map(id => [id, 0]));
    // What the phone was told about, by a changed row, an action or a look.
    const wanted = new Set(ids), broken = new Set();
    const reads = [];
    const asked = new Set();
    let reading = 0, painted = 0;
    // The gateway itself is "a". Its own rows name no other computer.
    const row = id => id === "a" ? {} : { remote: id };
    let items = new Map(ids.map(id => [id, row(id)]));
    const todos = new TodoReads({
      wanted: id => wanted.has(id),
      async read(id) {
        expect(++reading).toBe(1);
        const last = reads.findLast(read => read.id === id);
        // Only an action on this computer can ask again without a pause.
        if (last && !asked.delete(id)) expect(Date.now() - last.at).toBeGreaterThanOrEqual(5000);
        reads.push({ id, at: Date.now() });
        await new Promise(resolve => setTimeout(resolve, delay / 2));
        const seen = truth.get(id);
        await new Promise(resolve => setTimeout(resolve, delay / 2));
        reading--;
        if (broken.has(id)) throw new Error("Away");
        return [{ seen }];
      },
      changed: () => { painted++; follow(); },
    }, lifetime.signal);
    const follow = () => todos.follow({ items, local: "a", owners: new Map(ids.slice(1).map(id => [id, {}])) });
    follow();
    for (const step of steps) {
      const id = ids[step.id];
      if (step.kind === "row") {
        truth.set(id, truth.get(id) + 1);
        items = new Map(items).set(id, row(id));
        follow();
      } else if (step.kind === "act") {
        truth.set(id, truth.get(id) + 1);
        asked.add(id);
        todos.refresh(id);
      } else if (step.kind === "look") {
        truth.forEach((value, key) => truth.set(key, value + 1));
        todos.refresh();
      } else if (step.kind === "route") {
        if (step.wanted) wanted.add(id);
        else wanted.delete(id);
        follow();
      } else if (step.kind === "health") {
        if (step.healthy) broken.delete(id);
        else broken.add(id);
      } else await vi.advanceTimersByTimeAsync(step.ms);
      // A computer that another pairing serves never shows here as well.
      expect([...todos.cards.keys()].filter(key => !wanted.has(key))).toEqual([]);
    }
    broken.clear();
    await vi.advanceTimersByTimeAsync(120000);
    expect(Object.fromEntries([...todos.cards].map(([key, [card]]) => [key, card.seen])))
      .toEqual(Object.fromEntries([...truth].filter(([key]) => wanted.has(key))));
    // Quiet computers are left alone.
    const count = reads.length;
    await vi.advanceTimersByTimeAsync(600000);
    expect(reads).toHaveLength(count);
    expect(painted).toBeLessThanOrEqual(reads.length + steps.length);
  } finally {
    lifetime.abort();
    vi.useRealTimers();
  }
}

it("DST: to-dos from other computers settle on what each one has, in any order of changes and failures", async () => {
  await fc.assert(fc.asyncProperty(fc.array(todoStep, { maxLength: 24, size: "max" }), fc.constantFrom(2, 300, 7000), replayTodos),
    { numRuns: Number(process.env.MBT_RUNS ?? 40) });
});

const labelNavStep = fc.oneof(
  fc.record({
    kind: fc.constant("reorder"),
    bump: fc.integer({ min: 0, max: 3 }),
    peerAName: fc.constantFrom(
      undefined,
      "pwr_10000001-aaaa-4bbb-8ccc-000000000001",
      "Workstation A",
      "Workstation A / dev",
      "Studio Mini",
    ),
    peerBProject: fc.constantFrom("", "directory:/Users/dev/work/beacon", "proj:deadbeef", "beacon", "cobalt"),
  }),
  fc.record({ kind: fc.constant("tap"), index: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("tapDuringReorder"), index: fc.integer({ min: 0, max: 3 }), bump: fc.integer({ min: 0, max: 3 }) }),
  fc.record({ kind: fc.constant("retargetTap"), pressIndex: fc.integer({ min: 0, max: 3 }), clickIndex: fc.integer({ min: 0, max: 3 }) }),
);

it("property: live reorders, renames, opaque metadata, and retargeted taps never leak raw IDs or open the wrong thread", async () => {
  const localId = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const peerBId = "pwr_10000002-aaaa-4bbb-8ccc-000000000002";
  const rawLeak = /pwr_[a-f0-9-]{8,}|000001|000002|directory:|proj:|\/Users\//i;

  await fc.assert(fc.asyncProperty(fc.array(labelNavStep, { minLength: 1, maxLength: 8, size: "max" }), async steps => {
    try {
      let peerAName = peerAId;
      let peerBProject = "directory:/Users/dev/work/beacon";
      const specs = [
        { owner: localId, id: "t-same", title: "Release checklist", project: "cobalt", updated: 40 },
        { owner: peerAId, id: "t-same", title: "Investigate telemetry spike", project: "atlas", updated: 30 },
        { owner: localId, id: "t-below", title: "Pin onboarding proposal", project: "cobalt", updated: 20 },
        { owner: peerBId, id: "t-peer-b", title: "Profile worker pool", project: peerBProject, updated: 10 },
      ];
      let rev = 0;
      let seq = 0;
      let clock = 100;
      const buildMeta = () => tuple([
        tuple(localId, "included"),
        tuple(peerAId, "included", 7, peerAName, 7),
        tuple(peerBId, "included", 7, undefined, 7),
      ], 90, localId, "Studio Mini");
      const sortedRows = () => [...specs]
        .sort((a, b) => b.updated - a.updated || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map(s => {
          const inner = tuple(s.id, undefined, undefined, s.title, undefined, 1, undefined, s.updated)
            .set(17, "codex").set(18, "running").set(19, false);
          const proj = s.owner === peerBId ? peerBProject : s.project;
          if (proj) inner.set(20, proj);
          return tuple(s.owner, inner);
        });
      let listener;
      const routed = [];
      const page = () => tuple(3, new Uint8Array(32).fill(rev), tuple(9, seq), undefined, undefined, sortedRows()).set(10, buildMeta());
      vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) =>
        Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
      dom = new JSDOM(source("Web/index.html"), { pretendToBeVisual: true });
      vi.stubGlobal("window", dom.window);
      vi.stubGlobal("document", dom.window.document);
      dom.window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
      dom.window.HTMLDialogElement.prototype.close ??= function () { this.open = false; this.dispatchEvent(new dom.window.Event("close")); };
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const host = { id: ownerId, hostname: "mini.example.com", label: "Studio Mini", key: "A".repeat(43), team: "team.cloudflareaccess.com", device: phoneKey, protocol: 3, provisioned: true };
      dom.window.webkit = { messageHandlers: { phone: { postMessage: vi.fn(async ({ action, slot }) => {
        if (action === "read" && slot === "hosts") return JSON.stringify([host]);
        if (action === "public") return phoneKey;
        if (action === "open") return "ready";
        return "";
      }) } } };
      openViewer.mockImplementation(async (_host, identity, signal, _inv, offline) => {
        identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
        return {
          navigation: 5, todos: 0, scopes: 7, routing: true, actions: true, dashboard: true,
          checkLiveness() {}, close: () => identity.socket.close(), followThread() {}, followText() {}, closeDashboard() {},
          focusThread() {},
          followDashboard(_cursor, l) { listener = l; l.ready(); },
          async read(method, params, owner) {
            if (method === "collection.read" && !owner && params.get(2).get(1) === "gateway") return page();
            if (method === "collection.read" && params.get(2).get(1) === "exact") {
              const key = params.get(2).get(3);
              const match = specs.find(s => s.owner === localId && s.id === key.get(1));
              return new Map([[6, [tuple(key.get(1), undefined, undefined, match?.title ?? "Thread").set(17, key.get(2))]]]);
            }
            if (method === "thread.history") {
              routed.push({ owner: owner ?? localId, threadId: params.get(1).get(1) });
              return tuple([tuple("m1", [tuple("m1", "assistant", "From " + (owner ?? localId), "message", 0)])], undefined, undefined, tuple(1, 0));
            }
            return new Map([[6, []]]);
          },
        };
      });
      await import("../apps/ios/client");
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      const main = document.getElementById("main");
      const detail = document.getElementById("detail");
      const detailStatus = document.getElementById("detail-status");
      const pushBatch = () => {
        rev++;
        const rows = sortedRows();
        const order = rows.map(r => tuple(r.get(1), "codex", r.get(2).get(1)));
        const change = tuple(new Uint8Array(32).fill(rev), order, rows, buildMeta());
        listener.batch(tuple(1, seq, ++seq, [change], undefined, 9));
      };
      const assertNoLeaks = () => {
        expect(main.textContent ?? "").not.toMatch(rawLeak);
        expect(detailStatus.textContent ?? "").not.toMatch(rawLeak);
      };
      assertNoLeaks();
      for (const step of steps) {
        const buttons = [...main.querySelectorAll("button.thread")];
        if (!buttons.length) continue;
        if (step.kind === "reorder") {
          specs[step.bump % specs.length].updated = ++clock;
          peerAName = step.peerAName;
          peerBProject = step.peerBProject;
          pushBatch();
          await vi.advanceTimersByTimeAsync(0);
        } else if (step.kind === "tap") {
          const btn = buttons[step.index % buttons.length];
          const [ , , expectedId, expectedRemote ] = JSON.parse(btn.dataset.key);
          const expectedOwner = expectedRemote ?? localId;
          routed.length = 0;
          btn.click();
          await vi.advanceTimersByTimeAsync(0);
          expect(routed).toEqual([{ owner: expectedOwner, threadId: expectedId }]);
          assertNoLeaks();
          document.getElementById("back").click();
          await vi.advanceTimersByTimeAsync(0);
        } else if (step.kind === "tapDuringReorder") {
          const btn = buttons[step.index % buttons.length];
          const [ , , expectedId, expectedRemote ] = JSON.parse(btn.dataset.key);
          const expectedOwner = expectedRemote ?? localId;
          routed.length = 0;
          btn.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
          specs[step.bump % specs.length].updated = ++clock;
          pushBatch();
          btn.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
          btn.click();
          await vi.advanceTimersByTimeAsync(0);
          expect(routed).toEqual([{ owner: expectedOwner, threadId: expectedId }]);
          assertNoLeaks();
          document.getElementById("back").click();
          await vi.advanceTimersByTimeAsync(0);
        } else if (step.kind === "retargetTap") {
          const pressBtn = buttons[step.pressIndex % buttons.length];
          const clickBtn = buttons[step.clickIndex % buttons.length];
          if (pressBtn === clickBtn) continue;
          routed.length = 0;
          pressBtn.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
          pressBtn.dispatchEvent(new dom.window.Event("pointerup", { bubbles: true }));
          clickBtn.click();
          await vi.advanceTimersByTimeAsync(0);
          expect(detail.hidden).toBe(true);
          expect(routed).toEqual([]);
        }
        assertNoLeaks();
      }
    } finally {
      teardown();
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 6) });
});

// A thread link shows its title and leads to its thread wherever Markdown
// allows a link. Emphasis once put its content into the page as plain text,
// and a title with brackets was not read as a link at all.
it("shows any thread link as its title, inside any emphasis or block", async () => {
  dom?.window.close();
  dom = new JSDOM("");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", window.document);
  const { messageArticle } = await import("../apps/ios/transcript");
  const { buildThreadMarkdownLink, parseThreadUrl } = await import("../packages/shared/src/contracts/thread-link");
  const { buildThreadCorrespondenceHeading } = await import("../packages/shared/src/contracts/thread-system-messages");
  const wraps = [
    ["", link => "See " + link + "."], ["*", link => "**" + link + "**"], ["*", link => "*to " + link + "*"],
    ["*", link => "***" + link + "***"], ["_", link => "__to " + link + "__"], ["_", link => "_" + link + "_"],
    ["~", link => "~~" + link + "~~"], ["*_", link => "**to _" + link + "_**"], ["", link => "- " + link],
    ["", link => "## " + link], ["", link => "> " + link], ["", link => buildThreadCorrespondenceHeading(link, "started") + "\n\nBody"],
  ];
  const title = fc.string({ unit: fc.constantFrom(..."ab [](*_~`)\\.!"), minLength: 1, maxLength: 16 })
    .map(text => text.trim().replace(/\s+/g, " ")).filter(Boolean);
  fc.assert(fc.property(title, fc.constantFrom(...wraps), fc.uuid(), fc.boolean(), (text, [delimiters, wrap], threadId, message) => {
    // Emphasis ends at its own delimiter, also inside a title.
    const name = [...text].filter(char => !delimiters.includes(char)).join("").trim() || "a";
    const ref = { threadId, backend: "codex", messageId: message ? "user:" + threadId : undefined };
    const article = messageArticle("assistant", "pwragent", wrap(buildThreadMarkdownLink({ ...ref, title: name })), false, () => {});
    const chips = [...article.querySelectorAll("button.thread-ref")];
    expect(chips.map(chip => chip.textContent)).toEqual([name.replace(/\s+/g, " ")]);
    expect(parseThreadUrl(chips[0].dataset.thread)).toMatchObject({ threadId, backend: "codex" });
    expect(article.textContent).not.toContain("pwragent://");
    expect(article.querySelector("a")).toBeNull();
  }), { numRuns: 100, examples: [["Rust async scheduler without work stealing", wraps[11], "01a2b338-deaf-7c03-8619-a27bc5b96349", true],
    ["a [b] * c", wraps[11], "01a2b338-deaf-7c03-8619-a27bc5b96349", false]] });
});
