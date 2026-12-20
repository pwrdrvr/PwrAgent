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

async function mountPhone({ multiple = false, width = 6, page } = {}) {
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) =>
    Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(source("Web/index.html"), { pretendToBeVisual: true });
  Object.defineProperty(dom.window, "innerWidth", { configurable: true, value: 375 });
  Object.defineProperty(dom.window, "innerHeight", { configurable: true, value: 812 });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.window.document);
  dom.window.HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  dom.window.HTMLDialogElement.prototype.close ??= function () {
    this.open = false;
    this.dispatchEvent(new dom.window.Event("close"));
  };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });

  const host = {
    id: ownerId, hostname: "test.example.com", label: "Studio", key: "A".repeat(43),
    team: "team.cloudflareaccess.com", device: phoneKey, protocol: 3, provisioned: true,
  };
  const hosts = multiple ? [host, { ...host, label: "Office", key: "B".repeat(43), id: officeId }] : [host];
  const reads = [];
  const changes = new Map();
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
    changes.set(_host.id, invalidate);
    identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
    return {
      navigation: 4,
      offers: [],
      openOwner: () => Object.assign(new dom.window.EventTarget(), { close() {} }),
      close: () => identity.socket.close(),
      scopes: 7,
      read: async (method, args) => {
        const exact = method === "collection.read" && args.get(2).get(1) === "exact";
        const cursor = Number(args.get(3) ?? 0);
        if (exact && args.get(2).get(2) === "compact") {
          const key = args.get(2).get(3);
          return new Map([[6, [tuple(key.get(1), undefined, undefined, "Thread " + key.get(1)).set(17, key.get(2))]]]);
        }
        reads.push([_host.id, method, cursor]);
        if (method === "thread.history") {
          const rows = [tuple("0", "assistant", "Hello from thread")];
          return tuple([tuple("0", rows)], undefined, undefined, tuple(1, 0));
        }
        const rows = Array.from({ length: width }, (_, i) => {
          const id = String(cursor * width + i);
          const row = tuple(id, undefined, undefined, "Thread " + id);
          row.set(8, Date.now() - (cursor * width + i) * 60000);
          row.set(17, "codex");
          row.set(18, "recent");
          row.set(20, "Project-" + (i % 3));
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
    main,
    tick,
    reads,
    invalidate: (id = ownerId) => changes.get(id)?.(),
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
        expect(document.getElementById("detail-main").querySelector("article")).not.toBeNull();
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
it("property (Fix 6): removes manual paging/recheck controls, pages automatically during filters, and retries transient failures with backoff", async () => {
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

      // No manual paging or manual recheck buttons anywhere.
      expect(document.getElementById("recheck")).toBeNull();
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
