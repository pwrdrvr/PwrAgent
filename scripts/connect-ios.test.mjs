import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { openViewer, tuple } from "../packages/federation/relay/viewer";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({
  ...await importOriginal(), openViewer: vi.fn(),
}));

const source = file => readFileSync(new URL("../apps/ios/" + file, import.meta.url), "utf8");

it("loads the PwrDrvr device defaults before optional local overrides in Debug and Release", () => {
  const project = source("PwrAgent.xcodeproj/project.pbxproj");
  expect(project).not.toMatch(/\b(?:DEVELOPMENT_TEAM|PRODUCT_BUNDLE_IDENTIFIER|DevelopmentTeam)\s*=/);
  expect(project.match(/baseConfigurationReference = .*Signing\.xcconfig/g)).toHaveLength(2);
  const [defaults, simulator] = source("Signing.xcconfig").split('#include? "Signing.local.xcconfig"');
  expect(defaults).toContain("DEVELOPMENT_TEAM = T44CNHC4UH");
  expect(defaults).toContain("PRODUCT_BUNDLE_IDENTIFIER = com.pwrdrvr.pwragent.mobile");
  expect(simulator).toContain("PRODUCT_BUNDLE_IDENTIFIER[sdk=iphonesimulator*] = org.example.PwrAgent.Simulator");
  expect(simulator).toMatch(/^DEVELOPMENT_TEAM\[sdk=iphonesimulator\*\] =\s*$/m);
  expect(source(".gitignore").split(/\r?\n/)).toContain("Signing.local.xcconfig");
});

// Run the bundled page's entry point. Only the native bridge and the
// authenticated transport are fakes. Each cursor overlaps the next by one.
let dom;
afterEach(() => {
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
});

async function phone({ width = 3, failVault = false } = {}) {
  dom = new JSDOM(source("Web/index.html"));
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", window.document);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const host = { id: "owner", hostname: "test.example.com", label: "Owner", team: "team", device: "AA" };
  const reads = [];
  let changed;
  let opens = 0;
  window.webkit = { messageHandlers: { phone: { postMessage: async ({ action, slot }) => {
    if (action === "read" && slot === "hosts") return JSON.stringify([host]);
    if (action === "public") return "AA==";
    if (action === "open") return "ready";
    if (action === "read" && failVault) {
      failVault = false;
      throw new Error("Locked during connect");
    }
    return "";
  } } } };
  openViewer.mockImplementation(async (_host, identity, signal, invalidate, offline) => {
    opens++;
    changed = invalidate;
    identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
    return { read: async (method, args) => {
      const cursor = Number(args.get(3) ?? 0);
      reads.push([method, cursor]);
      const list = method === "navigation.read";
      const rows = Array.from({ length: width }, (_, i) => {
        const id = String((list ? cursor : -cursor) * (width - 1) + i);
        if (!list) return tuple(id, "assistant", id);
        const row = tuple(id, undefined, undefined, "Thread " + id);
        row.set(17, "codex");
        return row;
      });
      const next = String(cursor + 1);
      return list ? new Map([[6, rows], [7, next]]) : tuple(rows, next, true);
    } };
  });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  await import("../apps/ios/client");
  await tick();
  const main = document.getElementById("main");
  main.querySelector(".row button").click();
  await tick();
  return { main, tick, reads, invalidate: () => changed(), opens: () => opens };
}

it.each(["threads", "transcript"])("mounts each distinct row once while paging %s", async view => {
  const { main, tick } = await phone();
  const history = view === "transcript";
  if (history) {
    main.querySelector(".thread").click();
    await tick();
  }
  const rows = () => Array.from(main.querySelectorAll("[data-key]"));
  let added = rows().length;
  const observer = new window.MutationObserver(records => {
    for (const record of records) added += Array.from(record.addedNodes).filter(node => node.dataset?.key).length;
  });
  observer.observe(main, { childList: true });
  for (let page = 1; page <= 3; page++) {
    (history ? main.firstElementChild : main.lastElementChild).click();
    await tick();
    const expected = Array.from({ length: 3 + 2 * page }, (_, i) => String(history ? i - 2 * page : i));
    expect(rows().map(node => history ? node.dataset.key : JSON.parse(node.dataset.key)[0])).toEqual(expected);
    expect(added).toBe(expected.length);
  }
  observer.disconnect();
});

it("keeps the earlier page after a double tap on its cursor", async () => {
  const { main, tick, reads } = await phone();
  main.querySelector(".thread").click();
  await tick();
  main.firstElementChild.click();
  main.firstElementChild.click();
  await tick(500);
  expect(reads.slice(1)).toEqual([["thread.readPage", 0], ["thread.readPage", 1]]);
  expect(main.querySelectorAll("article")).toHaveLength(5);
});

it("does not replay the list's pending refresh on a newly opened thread", async () => {
  const { main, tick, reads, invalidate } = await phone();
  invalidate();
  main.querySelector(".thread").click();
  await tick(600);
  expect(reads).toEqual([["navigation.read", 0], ["thread.readPage", 0]]);
});

it("refreshes an active transcript during a steady stream of invalidations", async () => {
  const { main, tick, reads, invalidate } = await phone();
  main.querySelector(".thread").click();
  await tick();
  for (let i = 0; i < 8; i++) {
    invalidate();
    await tick(300);
  }
  expect(reads.length).toBeGreaterThan(2);
  expect(reads.length).toBeLessThanOrEqual(6);
  expect(document.getElementById("send").disabled).toBe(false);
});

it("schedules only one reconnect when reading the pending receipt fails and closes the socket", async () => {
  const { tick, opens } = await phone({ failVault: true });
  await tick(3000);
  expect(opens()).toBe(2);
});
