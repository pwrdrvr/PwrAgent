import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { openViewer, ReadError, tuple } from "../packages/federation/relay/viewer";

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
  vi.restoreAllMocks();
});

const computerId = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = computerId(1), officeId = computerId(2);
const phoneKey = "A".repeat(43);

async function phone({ readHosts = JSON.stringify, device = phoneKey, extra = [], label = "Owner", navigation = 3, offers = [], page, header, history, write, reply, pending, updated, width = 3, multiple = false, reviews = [], local = new Map(), failVault = false, followDashboard } = {}) {
  // Keep digest completion on the same microtask clock as the bridge mock.
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) =>
    Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer);
  dom = new JSDOM(source("Web/index.html"), { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", window.document);
  // jsdom has no modal top layer. Native focus and presentation are exercised on iOS.
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() {
    this.open = false;
    this.dispatchEvent(new window.Event("close"));
  };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const host = { id: ownerId, hostname: "test.example.com", label, key: "A".repeat(43), team: "team.cloudflareaccess.com", device, protocol: 3, provisioned: true };
  const opened = [], failures = new Map();
  const hosts = multiple ? [host, { ...host, label: "Office", key: "B".repeat(43), id: officeId }] : [host];
  hosts.push(...extra.map(entry => ({ ...host, ...entry })));
  const reads = [], calls = [];
  const changes = new Map();
  let active, downgrade;
  let opens = 0;
  window.webkit = { messageHandlers: { phone: { postMessage: vi.fn(async ({ action, slot, data }) => {
    if (action === "read" && slot === "hosts") return readHosts(hosts);
    if (action === "read" && pending) return JSON.stringify(pending);
    if (action === "readLocal") return local.get(slot) ?? "";
    if (action === "writeLocal" || action === "write") await write?.(action, data);
    if (action === "writeLocal") local.set(slot, data);
    if (action === "write" && data === "") pending = undefined;
    if (action === "public") return device;
    if (action === "open") { opened.push(slot); return "ready"; }
    if (action === "read" && failVault) {
      failVault = false;
      throw new Error("Locked during connect");
    }
    return "";
  }) } } };
  openViewer.mockImplementation(async (_host, identity, signal, invalidate, offline, grantReduced) => {
    opens++;
    failures.set(_host.id, offline);
    changes.set(_host.id, invalidate);
    downgrade = (scopes = 3) => {
      active.scopes = scopes;
      grantReduced(scopes, offline);
    };
    identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
    return active = { navigation, offers, dashboard: !!followDashboard, followDashboard, closeDashboard() {},
      openOwner: () => Object.assign(new window.EventTarget(), { close() {} }), close: () => identity.socket.close(), scopes: _host.id === officeId ? 3 : 7, read: async (method, args) => {
      const exact = method === "collection.read" && args.get(2).get(1) === "exact";
      const target = method === "command.dispatch" ? args.get(6) : method === "thread.history" ? args.get(1) : args;
      calls.push([_host.id, method, target.get(1), target.get(2)]);
      if (method === "command.dispatch") return reply?.(args.get(3)) ?? tuple(args.get(3), _host.id, args.get(5), "dispatched");
      const cursor = Number(args.get(3) ?? 0);
      if (exact && args.get(2).get(2) === "compact") {
        await header?.();
        const key = args.get(2).get(3);
        return new Map([[6, [tuple(key.get(1), undefined, undefined, "Thread " + key.get(1)).set(17, key.get(2))]]]);
      }
      reads.push([method, cursor]);
      const list = method === "collection.read";
      const rows = Array.from({ length: multiple ? 1 : width }, (_, i) => {
        const id = String((list ? cursor : -cursor) * (width - 1) + i);
        if (!list) return tuple(id, "assistant", id);
        const row = tuple(id, undefined, undefined, "Thread " + id);
        if (updated) row.set(8, updated);
        row.set(17, "codex");
        row.set(18, "review");
        row.set(21, reviews);
        return row;
      });
      const next = String(cursor + 1);
      if (!list) {
        const limit = args.get(2);
        await history?.(cursor, limit, rows);
        return tuple(rows.slice(0, limit).map(row => tuple(row.get(1), [row])), next, undefined, tuple(1, 0));
      }
      const result = new Map([[6, rows], [7, next]]);
      const response = page ? await page(result, cursor, _host.id, args.get(2).get(4)) : result;
      if (exact) return new Map(response).set(6, response.get(6).filter(row => row.get(1) === args.get(2).get(3).get(1)));
      return response;
    } };
  });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  await import("../apps/ios/client");
  await tick();
  const main = document.getElementById("main");
  await tick();
  return { main, tick, reads, calls, opened, downgrade: scopes => downgrade(scopes), disconnect: (id, error) => failures.get(id)(error), invalidate: (id = ownerId) => changes.get(id)(), opens: () => opens };
}

function visibility(hidden) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new window.Event("visibilitychange"));
}

const startupActions = () => window.webkit.messageHandlers.phone.postMessage.mock.calls
  .map(([{ action, slot }]) => action + "/" + slot);

it.each([
  ["protected-data-unavailable", [200]],
  ["storage-error", [200, 500, 1000]],
])("quietly recovers on an active phone after %s", async (reason, delays) => {
  const readHosts = vi.fn(JSON.stringify);
  for (let i = 0; i < delays.length; i++) readHosts.mockRejectedValueOnce(new Error(reason));
  const { main, tick, opened } = await phone({ readHosts });
  for (const [index, delay] of delays.entries()) {
    await tick(delay - 1);
    expect(startupActions()).toEqual(Array(index + 1).fill("read/hosts"));
    expect(document.getElementById("status").textContent).toBe("Opening your computers…");
    expect(main.childElementCount).toBe(0);
    await tick(1);
  }
  expect(opened).toEqual([ownerId]);
  expect(main.querySelector(".thread")).not.toBeNull();
  expect(readHosts).toHaveBeenCalledTimes(delays.length + 1);
});

it("interrupts the quiet delay on storage availability and cancels the outstanding timer", async () => {
  const readHosts = vi.fn(JSON.stringify).mockRejectedValueOnce(new Error("protected-data-unavailable"));
  const { main, tick, opened } = await phone({ readHosts });
  await tick(100);
  expect(main.childElementCount).toBe(0);
  window.storageAvailable();
  await tick();
  expect(opened).toEqual([ownerId]);
  await tick(5000);
  expect(readHosts).toHaveBeenCalledTimes(2);
  expect(opened).toEqual([ownerId]);
});

it("recovers a transient Keychain error on foreground without another user action", async () => {
  const readHosts = vi.fn(JSON.stringify).mockRejectedValueOnce(new Error("private details"));
  const { main, tick, opened } = await phone({ readHosts });
  expect(opened).toEqual([]);
  expect(document.body.textContent).not.toMatch(/Unlock|private details|Pair a computer/);
  visibility(true);
  await tick(60000);
  expect(startupActions()).toEqual(["read/hosts"]);
  visibility(false);
  await tick();
  expect(opened).toEqual([ownerId]);
  expect(main.querySelector(".thread")).not.toBeNull();
});

it.each([1, 2, 4])("reopens storage once after a lock despite %i simultaneous retry and wake callbacks", async count => {
  const gate = Promise.withResolvers();
  const readHosts = vi.fn().mockRejectedValue(new Error("protected-data-unavailable"));
  const saved = JSON.stringify({ device: phoneKey, watched: [], drafts: [[JSON.stringify([ownerId, "codex", "0"]), "Unsent"]] });
  const local = new Map([[ownerId, saved]]);
  const pending = { host: ownerId, device: phoneKey, id: "receipt", created: 1, text: "Pending",
    thread: { id: "1", backend: "codex", title: "Saved thread" } };
  const { main, tick, opened } = await phone({ readHosts, local, pending });
  expect(startupActions()).toEqual(["read/hosts"]);
  await tick(60000);
  expect(startupActions()).toEqual(Array(4).fill("read/hosts"));
  expect(document.body.textContent).not.toMatch(/unlock/i);
  expect(main.textContent).toContain("Waiting for device storage");
  const retry = main.querySelector("button");
  expect(retry?.textContent).toBe("Retry");
  visibility(true);
  expect(readHosts).toHaveBeenCalledTimes(4);
  readHosts.mockImplementationOnce(async hosts => { await gate.promise; return JSON.stringify(hosts); });
  visibility(false);
  for (let i = 0; i < count; i++) {
    retry.click();
    window.storageAvailable();
    visibility(false);
  }
  expect(startupActions()).toEqual(Array(5).fill("read/hosts"));
  gate.resolve();
  await tick();
  window.storageAvailable();
  retry.click();
  visibility(false);
  await tick();
  expect(readHosts).toHaveBeenCalledTimes(5);
  expect(opened).toEqual([ownerId]);
  expect(main.textContent).toContain("Check delivery");
  expect(local.get(ownerId)).toBe(saved);
  main.querySelector(".thread").click();
  await tick();
  expect(document.querySelector("textarea").value).toBe("Unsent");
  expect(startupActions().some(action => /^(write|forget)/.test(action))).toBe(false);
});

it("retains an unlock that races the first rejection and permits manual retry after another failure", async () => {
  const gate = Promise.withResolvers();
  const readHosts = vi.fn().mockReturnValueOnce(gate.promise).mockRejectedValue(new Error("private details"));
  const { main, tick, opened } = await phone({ readHosts });
  window.storageAvailable();
  window.storageAvailable();
  expect(readHosts).toHaveBeenCalledTimes(1);
  gate.reject(new Error("protected-data-unavailable"));
  await tick();
  expect(startupActions()).toEqual(["read/hosts", "read/hosts"]);
  expect(main.childElementCount).toBe(0);
  await tick(60000);
  expect(startupActions()).toEqual(Array(5).fill("read/hosts"));
  expect(document.body.textContent).not.toMatch(/Unlock|private details|Pair a computer/);
  expect(main.textContent).toContain("Couldn’t load your computers");
  readHosts.mockImplementation(JSON.stringify);
  const retry = main.querySelector("button");
  retry.click();
  retry.click();
  await tick();
  expect(readHosts).toHaveBeenCalledTimes(6);
  expect(opened).toEqual([ownerId]);
});

it.each([
  ["syntax", () => "{private details"],
  ["missing bridge result", () => undefined],
  ["null", () => "null"],
  ["wrong shape", () => "{}"],
  ["missing record", () => "[null]"],
  ["duplicate", ([host]) => JSON.stringify([host, host])],
  ["invalid identity", ([host]) => JSON.stringify([host, { ...host, id: officeId, device: "bad" }])],
  ["dangling route", ([host]) => JSON.stringify([{ ...host, via: officeId }])],
])("blocks pairing and writes until a complete reread after malformed storage (%s)", async (_, bad) => {
  const readHosts = vi.fn(() => "[]").mockImplementationOnce(bad);
  const { main, tick } = await phone({ readHosts });
  await tick(60000);
  expect(startupActions()).toEqual(["read/hosts"]);
  expect(document.body.textContent).not.toMatch(/Unlock|private details|Pair a computer/);
  expect(main.textContent).toContain("unexpected format");
  expect(main.querySelector("button")?.textContent).toBe("Retry");
  main.querySelector("button").click();
  await tick();
  expect(startupActions()).toEqual(["read/hosts", "read/hosts"]);
  expect(main.textContent).toContain("Pair a computer");
});

it.each([false, true])("checks a queued pairing link after recovery and keeps the result visible (expired %s)", async expired => {
  const gate = Promise.withResolvers();
  const readHosts = vi.fn(JSON.stringify).mockReturnValueOnce(gate.promise);
  const { main, tick, opened } = await phone({ readHosts });
  const link = "pwragent-mobile://pair?" + new URLSearchParams({ id: ownerId, key: "B".repeat(43),
    nonce: "N".repeat(32), access: "oauth", team: "team.cloudflareaccess.com",
    host: "test.example.com", expires: String(Date.now() + 60000) });
  const delivered = window.pairPhone(link).then(() => true, () => false);
  gate.reject(new Error("private details"));
  await tick();
  expect(startupActions()).toEqual(["read/hosts"]);
  visibility(true);
  if (expired) await tick(60001);
  visibility(false);
  expect(await delivered).toBe(true);
  await tick();
  if (expired) {
    expect(document.getElementById("status").textContent).toContain("Scan a new code");
    expect(main.querySelector("#pairing")?.value).toBe("");
  } else expect(main.textContent).toContain("The saved key");
  expect(startupActions()).toEqual(["read/hosts", "read/hosts"]);
  document.getElementById("back").click();
  await tick();
  expect(opened).toEqual([ownerId]);
  expect(main.querySelector(".thread")).not.toBeNull();
});

it.each([1, 2, 4])("uses one gateway socket for %i independently paired owners with colliding IDs", async count => {
  const extra = Array.from({ length: count }, (_, i) => ({
    id: computerId(3 + i), label: "Target " + i, key: String(i).repeat(43), via: ownerId, hostname: "", team: "",
  }));
  const { main, calls, opened } = await phone({ extra, offers: extra, width: 1 });
  expect(main.querySelectorAll(".thread")).toHaveLength(count + 1);
  expect(calls.map(([id]) => id).sort()).toEqual([ownerId, ...extra.map(host => host.id)]);
  expect(opened).toEqual([ownerId]);
});

it("reopens the selected thread through its paired backup after losing the direct path", async () => {
  const target = { id: computerId(3), key: "B".repeat(43), via: ownerId, label: "Target" };
  const { main, calls, opened, disconnect, tick } = await phone({ extra: [target], offers: [target], width: 1 });
  const row = Array.from(main.querySelectorAll(".thread")).find(node => JSON.parse(node.dataset.key)[0] === target.id);
  row.click();
  await tick();
  expect(opened.at(-1)).toBe(target.id);
  disconnect(target.id);
  await tick(2200);
  expect(opened.at(-1)).toBe(ownerId);
  expect(calls.filter(([, method]) => method === "thread.history").map(([id]) => id)).toEqual([target.id, target.id]);
});

it("returns to the direct dashboard path when its backup disappears", async () => {
  const target = { id: computerId(3), key: "B".repeat(43), via: ownerId, label: "Target" };
  const offers = [target];
  const { calls, opened, disconnect, tick } = await phone({ extra: [target], offers, width: 1 });
  disconnect(target.id);
  await tick();
  expect(opened.filter(id => id === target.id)).toHaveLength(1);
  expect(calls.filter(([id]) => id === target.id)).toHaveLength(2);
  offers.length = 0;
  disconnect(target.id);
  await tick(2100);
  expect(opened.filter(id => id === target.id)).toHaveLength(2);
  expect(calls.filter(([id]) => id === target.id)).toHaveLength(3);
});

it("never connects to a routed owner when the gateway withdraws its offer", async () => {
  const { calls, opened } = await phone({ extra: [{ id: computerId(3), via: ownerId, hostname: "", team: "" }] });
  expect(calls.map(([id]) => id)).toEqual([ownerId]);
  expect(opened).toEqual([ownerId]);
});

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
    expect(rows().map(node => history ? node.dataset.key : JSON.parse(node.dataset.key)[2])).toEqual(expected);
    expect(added).toBe(expected.length);
  }
  observer.disconnect();
});

it.each(["fits", "oversized", "denied"])("shrinks an oversized history page at most once (%s)", async outcome => {
  const attempts = [];
  const { main, tick } = await phone({ history(cursor, limit) {
    attempts.push([cursor, limit]);
    if (!cursor) return;
    if (outcome === "denied") throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
    if (limit > 1 || outcome === "oversized") throw new ReadError(WireErrorCode.ERR_ITEM_TOO_LARGE);
  } });
  main.querySelector(".thread").click();
  await tick();
  main.firstElementChild.click();
  await tick();
  expect(attempts).toEqual(outcome === "denied" ? [[0, 10], [1, 10]] : [[0, 10], [1, 10], [1, 1]]);
  expect(main.querySelectorAll("article")).toHaveLength(outcome === "fits" ? 4 : outcome === "denied" ? 0 : 3);
});

it.each(["header", "history"])("honors late %s denial after its sibling times out", async denied => {
  const gate = Promise.withResolvers();
  let refreshing = false;
  const read = part => {
    if (!refreshing) return;
    if (part === denied) return gate.promise;
    throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
  };
  const { main, tick } = await phone({ header: () => read("header"), history: () => read("history") });
  main.querySelector(".thread").click();
  await tick();
  refreshing = true;
  document.getElementById("refresh").click();
  await tick();
  expect(main.querySelector("article")).toBeTruthy();
  gate.reject(new ReadError(WireErrorCode.ERR_SCOPE_DENIED));
  await tick();
  expect(main.querySelector("article")).toBeNull();
  expect(document.getElementById("send").disabled).toBe(true);
  expect(document.getElementById("status").textContent).toContain("No access");
});

it.each([WireErrorCode.ERR_SCOPE_DENIED, WireErrorCode.ERR_PEER_REVOKED])(
  "allows only local receipt recovery and only for a denied thread (%i)", async code => {
    const pending = { host: ownerId, device: phoneKey, id: "receipt", created: 1, text: "local text",
      thread: { id: "0", backend: "codex", title: "Gone" } };
    const writes = [];
    let denied = true;
    const { main, tick, calls } = await phone({ pending, history() {
      if (denied) throw new ReadError(code);
    }, write: (action, data) => writes.push([action, data]) });
    main.querySelector(".thread").click();
    await tick();
    const receipt = document.getElementById("receipt");
    expect(main.querySelector("article")).toBeNull();
    expect(receipt.textContent).not.toContain("Check delivery");
    if (code === WireErrorCode.ERR_PEER_REVOKED) {
      expect(receipt.childElementCount).toBe(0);
      return;
    }
    const click = name => [...receipt.querySelectorAll("button")].find(b => b.textContent === name).click();
    expect(receipt.textContent).toContain("Resolve");
    click("Resolve");
    expect(receipt.querySelector("textarea").value).toBe(pending.text);
    click("Restore draft");
    await tick();
    expect(writes.at(-1)).toEqual(["write", ""]);
    expect(document.getElementById("send").disabled).toBe(true);
    denied = false;
    document.getElementById("back").click();
    await tick();
    main.querySelectorAll(".thread")[1].click();
    await tick();
    expect(document.getElementById("send").disabled).toBe(false);
    expect(calls.some(([, method]) => method.startsWith("command."))).toBe(false);
  });

it("clears a revoked transcript without a reconnect or a stale reply", async () => {
  const { main, tick, opens, calls } = await phone({ history(cursor) {
    if (cursor) throw new ReadError(WireErrorCode.ERR_PEER_REVOKED);
  } });
  main.querySelector(".thread").click();
  await tick();
  expect(main.querySelector("article")).toBeTruthy();
  main.firstElementChild.click();
  await tick(30000);
  expect(main.querySelector("article")).toBeNull();
  expect(document.getElementById("send").disabled).toBe(true);
  expect(document.getElementById("status").textContent).toContain("removed access");
  expect(opens()).toBe(2);
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
});

it("renders ordinary transcript structure without interpreting markup as executable content", async () => {
  const { main, tick } = await phone({ history(_cursor, _limit, rows) {
    rows[0] = tuple("0", "user", "Review handoff\n" + "Detail ".repeat(50), "automation");
    rows[1] = tuple("1", "user", "<script>alert(1)</script> [bad](javascript:alert) [local](file:///tmp/test)");
    rows[2].set(3, [
      "## Result", "1. **Passed**", "2. *Next* with `code`", "", "- [Docs](https://example.org/docs)",
      "![Chart](https://tracker.example/pixel)", "```html", "<img src=x> **literal**", "```",
    ].join("\n"));
  } });
  main.querySelector(".thread").click();
  await tick();
  expect(main.querySelector("article h2")?.textContent).toBe("Result");
  expect(main.querySelector("ol strong")?.textContent).toBe("Passed");
  expect(main.querySelector("ol em")?.textContent).toBe("Next");
  expect(main.querySelector("li code")?.textContent).toBe("code");
  expect(main.querySelector("pre code")?.textContent).toContain("<img src=x> **literal**");
  expect(main.querySelector("ul a")?.href).toBe("https://example.org/docs");
  expect(main.querySelectorAll("a")).toHaveLength(1);
  expect(main.querySelector("script,img,iframe,object")).toBeNull();
  expect(main.textContent).toContain("<script>alert(1)</script>");
  expect(main.textContent).toContain("Chart");
  expect(main.querySelector("details summary")?.textContent).toContain("Automation");
  expect(main.querySelector("details")?.open).toBe(false);
  expect(main.querySelector(".latest-answer small")?.textContent).toContain("Latest answer");
});

it.each([
  ["github.com", "org", "pull", "#"],
  ["gitlab.com", "group/subgroup", "-/merge_requests", "!"],
])("reads only a tapped %s review and ignores a closed sheet's answer", async (provider, org, path, mark) => {
  const gate = Promise.withResolvers();
  const url = "https://" + provider + "/" + org.toUpperCase() + "/App/" + path + "/42";
  let lookups = 0;
  const { main, tick, calls, disconnect } = await phone({
    navigation: 4,
    reviews: [tuple(provider, org, "app", 42, "Saved")],
    history(_cursor, _limit, rows) {
      for (const row of rows) row.set(3, ("[Change](" + url + ") ").repeat(12));
    },
    page: async (result, _, id, review) => {
      if (!review) return result;
      lookups++;
      expect(review).toEqual(tuple(provider, org, "app", 42));
      if (lookups === 1) await gate.promise;
      result.get(6)[0].set(21, [tuple(provider, org, "app", 42, "Review from owner", "passing", "open")
        .set(12, "a".repeat(40)).set(13, mark === "!" ? "gitlab" : "github")]);
      return result.set(10, tuple(123456));
    },
  });
  main.querySelector(".thread").click();
  await tick();
  const chips = main.querySelectorAll("button.forge-chip");
  expect(chips).toHaveLength(36);
  expect(chips[0].textContent).toContain("App" + mark + "42");
  expect(lookups).toBe(0);
  chips[0].focus();
  chips[0].click();
  chips[0].click();
  await tick();
  expect(lookups).toBe(1);
  const sheet = document.querySelector("dialog");
  expect(sheet.querySelector("a").href).toBe(url);
  sheet.querySelector("button").click();
  gate.resolve();
  await tick();
  expect(document.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(chips[0]);
  chips[0].click();
  await tick();
  const detail = document.querySelector("dialog");
  expect(detail.textContent).toContain("Review from owner");
  expect(detail.textContent).toContain("a".repeat(40));
  expect(detail.textContent).toContain("Last checked");
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
  disconnect(ownerId);
  expect(document.querySelector("dialog")).toBeNull();
});

it.each([false, true])("shares a pending review summary only until thread activity (changed=%s)", async changed => {
  const gate = Promise.withResolvers();
  const verified = [];
  let summaries = 0;
  let block = false;
  const { main, tick, invalidate } = await phone({
    navigation: 4,
    reviews: [7, 8].map(number => tuple("github.com", "Acme", "Web", number, "Review " + number)),
    history(_cursor, _limit, rows) {
      rows[0].set(3, "https://github.com/Acme/Web/pull/7 https://github.com/Acme/Web/pull/8");
    },
    async page(result, _, id, review) {
      if (review) verified.push(review.get(4));
      else if (block && ++summaries === 1) {
        if (changed) result.get(6)[0].set(21, [tuple("github.com", "Acme", "Web", 7, "Review 7")]);
        await gate.promise;
      }
      return result;
    },
  });
  main.querySelector(".thread").click();
  await tick();
  const chips = main.querySelectorAll("button.forge-chip");
  block = true;
  chips[0].click();
  await tick();
  document.querySelector("dialog button").click();
  if (changed) {
    invalidate();
    await tick(450);
  }
  chips[1].click();
  gate.resolve();
  await tick();
  expect(verified).toEqual([8]);
  expect(summaries).toBe(changed ? 2 : 1);
  expect(document.querySelector("dialog").textContent).not.toContain("Review 7");
});

it.each([false, true])("a failed live attachment read dismisses only its own sheet (reopened=%s)", async reopened => {
  const gate = Promise.withResolvers();
  let fail = false;
  const { main, tick, invalidate } = await phone({
    navigation: 4, reviews: [tuple("github.com", "Acme", "Web", 7, "Attached review")],
    history(_cursor, _limit, rows) {
      rows[0].set(3, "https://github.com/Acme/Web/pull/7");
    },
    async page(result, _, id, review) {
      if (fail && !review) {
        fail = false;
        await gate.promise;
        throw new Error("Temporary failure");
      }
      return result;
    },
  });
  main.querySelector(".thread").click();
  await tick();
  const chip = main.querySelector("button.forge-chip");
  chip.click();
  await tick();
  expect(document.querySelector("dialog").textContent).toContain("Attached review");
  fail = true;
  invalidate();
  await tick(450);
  if (reopened) {
    document.querySelector("dialog button").click();
    chip.click();
    await tick();
  }
  gate.resolve();
  await tick();
  if (reopened) expect(document.querySelector("dialog").textContent).toContain("Attached review");
  else expect(document.querySelector("dialog")).toBeNull();
});

it.each(["live", "scrolled"])("keeps a sheet through activity until detachment (%s)", async position => {
  const gate = Promise.withResolvers();
  const reviews = [tuple("github.com", "Acme", "Web", 7, "Attached review")];
  let checks = 0, summaries = 0, compact = 0;
  const { main, tick, invalidate } = await phone({
    navigation: 4, reviews,
    header() { compact++; },
    history(_cursor, _limit, rows) {
      rows[0].set(3, "https://github.com/Acme/Web/pull/7");
    },
    async page(result, _, id, review) {
      if (!review) summaries++;
      if (review) {
        checks++;
        await gate.promise;
        result.set(10, tuple(123456));
      }
      return result;
    },
  });
  main.querySelector(".thread").click();
  await tick();
  main.querySelector("button.forge-chip").click();
  await tick();
  const sheet = document.querySelector("dialog");
  expect(checks).toBe(1);
  if (position === "scrolled") {
    Object.defineProperties(main, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
    main.scrollTop = 200;
  }
  invalidate();
  await tick(450);
  expect(document.querySelector("dialog")).toBe(sheet);
  gate.resolve();
  await tick();
  expect(sheet.textContent).toContain("Attached review");
  const before = summaries + compact;
  for (let i = 0; i < 50; i++) invalidate();
  await tick(450);
  expect(document.querySelector("dialog")).toBe(sheet);
  expect(summaries + compact - before).toBe(1);
  expect(checks).toBe(1);
  reviews.length = 0;
  invalidate();
  await tick(450);
  expect(document.querySelector("dialog")).toBeNull();
});

it("keeps authored links separate from review authority and code", async () => {
  const { main, tick, calls } = await phone({
    navigation: 4,
    history(_cursor, _limit, rows) {
      rows[0].set(3, "https://github.com/acme/web/pull/7#files");
      rows[1].set(3, "`https://github.com/acme/web/pull/9` https://github.com.invalid/acme/web/pull/8");
      rows[2].set(3, "https://github.com/acme/web/issues/4 https://gitlab.com/acme/web/-/issues/3");
    },
    reviews: [tuple("github.com", "other", "web", 7, "Different review")],
  });
  main.querySelector(".thread").click();
  await tick();
  expect(main.querySelectorAll("button.forge-chip")).toHaveLength(1);
  expect(main.querySelectorAll("a.forge-chip")).toHaveLength(2);
  main.querySelector("button.forge-chip").click();
  await tick();
  const detail = document.querySelector("dialog");
  expect(detail.textContent).not.toContain("Different review");
  expect(detail.querySelector("a").href).toBe("https://github.com/acme/web/pull/7#files");
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
});

it("bounds rich nodes and keeps long or incomplete input readable without fetching it", async () => {
  const dense = "- **value**\n".repeat(1500);
  const large = "# " + "x".repeat(40000);
  const { main, tick } = await phone({ history(_cursor, _limit, rows) {
    rows[0].set(3, dense);
    rows[1].set(3, large);
    rows[2].set(3, "[private](https://user:password@example.org) [bad](data:text/html,x)\n```\nhttps://example.org");
  } });
  main.querySelector(".thread").click();
  await tick();
  const messages = main.querySelectorAll(".message-body");
  expect(messages[0].textContent).toBe(dense);
  expect(messages[1].textContent).toBe(large);
  expect(main.querySelectorAll("article *").length).toBeLessThan(20);
  expect(main.querySelector("a,img")).toBeNull();
  expect(main.querySelector("pre code")?.textContent).toBe("https://example.org");
});

it("replaces only the streamed article and leaves earlier links focused across paging", async () => {
  let last = "A **partial";
  const { main, tick, invalidate } = await phone({ history(cursor, _limit, rows) {
    if (cursor) return;
    rows[0].set(3, "[Docs](https://example.org/docs)");
    rows[2].set(3, last);
  } });
  main.querySelector(".thread").click();
  await tick();
  const original = [...main.querySelectorAll("article")];
  expect(original[2].textContent).toContain("**partial");
  const link = original[0].querySelector("a");
  link?.focus();
  last += " answer**";
  invalidate();
  await tick(401);
  const updated = [...main.querySelectorAll("article")];
  expect(updated.filter(node => !original.includes(node))).toHaveLength(1);
  expect(updated[2].querySelector("strong")?.textContent).toBe("partial answer");
  expect(link).toBeTruthy();
  expect(document.activeElement).toBe(link);
  main.firstElementChild.click();
  await tick();
  expect(main.querySelectorAll("article")).toHaveLength(5);
  expect(document.activeElement).toBe(link);
});

it("keeps the earlier page after a double tap on its cursor", async () => {
  const { main, tick, reads } = await phone();
  main.querySelector(".thread").click();
  await tick();
  main.firstElementChild.click();
  main.firstElementChild.click();
  await tick(500);
  expect(reads.slice(1)).toEqual([["thread.history", 0], ["thread.history", 1]]);
  expect(main.querySelectorAll("article")).toHaveLength(5);
});

it("does not replay the list's pending refresh on a newly opened thread", async () => {
  const { main, tick, reads, invalidate } = await phone();
  invalidate();
  main.querySelector(".thread").click();
  await tick(600);
  expect(reads).toEqual([["collection.read", 0], ["thread.history", 0]]);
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

it("shows both the phone identifier for revocation and the computer key", async () => {
  const { main } = await phone({ device: "ABCDefgh1234".padEnd(43, "A") });
  document.querySelector("#tabs button:last-child").click();
  expect(main.textContent).toContain("Phone ABCDefgh");
  expect(main.textContent).not.toContain("ABCDefgh1234");
  expect(main.textContent).toContain("Key AAAA");
});

it("renames options without detaching the active computer picker or filter buttons", async () => {
  let name = "Office";
  const { invalidate, tick } = await phone({ multiple: true,
    page: (page, _, id) => page.set(10, tuple("complete", id === officeId ? name : "Studio")) });
  const select = document.querySelector("select");
  select.value = ownerId;
  select.dispatchEvent(new window.Event("change"));
  const picker = document.querySelector("select");
  const filter = document.querySelector("#filters button");
  for (const control of [picker, filter]) {
    control.focus();
    name += "!";
    invalidate(officeId);
    await tick(650);
    expect(document.activeElement).toBe(control);
    expect(picker.value).toBe(ownerId);
    expect(picker.options[2].text).toBe(name);
  }
});

it("preserves a full UTF-8 draft slot when a cached owner name would overflow it", async () => {
  const key = JSON.stringify([ownerId, "codex", "0"]);
  const saved = { device: phoneKey, watched: [key], drafts: [[key, "📱"]] };
  saved.drafts[0][1] += "a".repeat(131072 - Buffer.byteLength(JSON.stringify(saved)));
  const local = new Map([[ownerId, JSON.stringify(saved)]]);
  const { main } = await phone({ local, page: result => result.set(10, tuple("complete", "Studio")) });
  expect(main.textContent).toContain("More threads · Studio");
  expect(Buffer.byteLength(local.get(ownerId))).toBe(131072);
  expect(JSON.parse(local.get(ownerId))).toEqual(saved);
});

it.each([false, true])("keeps generated labels distinct with case-folded key collision %s", async collide => {
  const extra = [{ id: computerId(4), key: "c".repeat(43), label: "Mac · AAAAAA" }];
  if (collide) extra.push({ id: computerId(5), key: "b".repeat(43), label: "Mac" });
  const { invalidate, tick } = await phone({ label: "Mac", multiple: true, extra,
    page: (result, _, id) => result.set(10, tuple("complete", id === officeId ? "Mac" : undefined)) });
  const options = () => [...document.querySelectorAll("select option")].slice(1);
  const labels = options().map(option => option.text.toLowerCase());
  expect(new Set(labels).size).toBe(2 + extra.length);
  expect(options().map(option => option.value)).toEqual([ownerId, officeId, ...extra.map(item => item.id)]);
  invalidate();
  await tick(650);
  expect(options().map(option => option.text.toLowerCase())).toEqual(labels);
});

it("upgrades a saved hostname, disambiguates renames and keeps the original route", async () => {
  let name = "studio";
  const local = new Map();
  const { main, tick, calls, invalidate } = await phone({ label: "Mac-Mini.local", multiple: true, local,
    page: (page, _, id) => page.set(10, tuple("complete", id === ownerId ? "Studio" : name)) });
  const labels = () => Array.from(document.querySelectorAll("select option"), option => option.textContent);
  expect(main.textContent).not.toContain(".local");
  expect(labels().slice(1)).toEqual([expect.stringMatching(/^Studio · /), expect.stringMatching(/^studio · /)]);
  expect(labels()[1].split(" · ")[1]).not.toBe(labels()[2].split(" · ")[1]);
  name = "Office";
  invalidate(officeId);
  await tick(650);
  expect(labels().slice(1)).toEqual(["Studio", "Office"]);
  expect(JSON.parse(local.get(officeId)).ownerName).toBe("Office");
  main.querySelectorAll(".thread")[1].click();
  await tick();
  expect(calls.at(-1)).toEqual([officeId, "thread.history", "0", "codex"]);
  expect(document.getElementById("status").textContent).toContain("Office");
});

it.each([2, 3])("keeps the verified name offline and replaces it only from a current v%i inventory", async navigation => {
  const key = JSON.stringify([ownerId, "codex", "0"]);
  const saved = { device: phoneKey, watched: [key], drafts: [[key, "Unsent"]] };
  const local = new Map([[ownerId, JSON.stringify({ ...saved, ownerName: "Previous" })]]);
  const gate = Promise.withResolvers();
  const write = vi.fn();
  let name = "Studio";
  const { main, tick, invalidate } = await phone({ navigation, local, write, label: "Mac-Mini.local",
    page: async result => { await gate.promise; return result.set(10, tuple("complete", name)); } });
  document.querySelector("#tabs button:last-child").click();
  const input = document.getElementById("pairing");
  input.focus();
  expect(main.textContent).toContain("Previous");
  gate.resolve();
  await tick();
  expect(main.textContent).toContain(navigation === 3 ? "Studio" : "Update PwrAgent");
  expect(main.textContent).not.toContain("Previous");
  expect(main.textContent).toContain("test.example.com");
  expect(document.activeElement).toBe(input);
  invalidate();
  await tick(650);
  expect(write).toHaveBeenCalledTimes(1);
  name = undefined;
  invalidate();
  await tick(650);
  expect(main.textContent).not.toContain("Studio");
  expect(JSON.parse(local.get(ownerId))).toEqual(saved);
  expect(write.mock.calls.every(([action]) => action === "writeLocal")).toBe(true);
});

it("ignores a superseded connection's delayed owner name after reconnect", async () => {
  const gate = Promise.withResolvers();
  let first = true;
  const local = new Map();
  const { main, tick, disconnect } = await phone({ local, page: result => {
    if (first) { first = false; return gate.promise; }
    return result.set(10, tuple("complete", "New"));
  } });
  disconnect(ownerId);
  await tick(2000);
  gate.resolve(new Map([[6, []], [10, tuple("complete", "Old")]]));
  await tick();
  expect(JSON.parse(local.get(ownerId)).ownerName).toBe("New");
  expect(main.textContent).toContain("More threads · New");
  expect(main.textContent).not.toContain("Old");
});

it("keeps colliding routes distinct and scopes writes and failures to their owner", async () => {
  const { main, tick, calls, disconnect } = await phone({ multiple: true });
  const rows = () => [...main.querySelectorAll(".thread")];
  expect(rows()).toHaveLength(2);
  expect(rows().map(row => row.textContent)).toEqual([
    expect.stringContaining("Owner"), expect.stringContaining("Office"),
  ]);
  rows()[1].click();
  await tick();
  expect(calls.at(-1)).toEqual([officeId, "thread.history", "0", "codex"]);
  expect(document.querySelector("footer").hidden).toBe(true);
  document.getElementById("back").click();
  await tick();
  disconnect(officeId);
  await tick();
  expect(document.getElementById("status").textContent).toContain("Offline");
  rows()[0].click();
  await tick();
  const editor = document.querySelector("footer textarea");
  editor.value = "One reply";
  document.getElementById("send").click();
  document.getElementById("send").click();
  await tick();
  expect(calls.filter(call => call[1] === "command.dispatch")).toEqual([[ownerId, "command.dispatch", "0", "codex"]]);
});

it("reconciles one disconnected owner without refreshing its live sibling", async () => {
  const { main, tick, calls, disconnect } = await phone({ multiple: true });
  disconnect(officeId);
  expect(main.querySelectorAll(".thread")).toHaveLength(2);
  await tick(2100);
  expect(main.querySelectorAll(".thread")).toHaveLength(2);
  expect(calls.map(([id]) => id)).toEqual([ownerId, officeId, officeId]);
  await tick(60000);
  expect(calls).toHaveLength(3);
});

it("isolates remote summaries and resumes only the applied dashboard membership", async () => {
  const meta = tuple([tuple("local", "included"), tuple("remote", "catching-up")], 90, "local", "Studio");
  const row = (owner, title, time) => tuple(owner, tuple("same", undefined, undefined, title, undefined, 1, undefined, time)
    .set(17, "codex").set(18, "recent").set(19, false));
  const rows = [row("remote", "Remote task", 2), row("local", "Local task", 1)];
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const page = vi.fn(() => tuple(3, new Uint8Array(32), tuple(9, 0), undefined, undefined, rows).set(10, meta));
  const { main, calls, opened, tick, disconnect, downgrade } = await phone({ page, followDashboard: follow });
  expect(follow).toHaveBeenCalledOnce();
  expect(calls[0][3]).toEqual(tuple("gateway", "summary"));
  const [remote, local] = main.querySelectorAll(".thread");
  expect(remote.textContent).toContain("Remote task");
  expect(local.textContent).toContain("Local task");
  remote.click();
  await tick();
  expect(calls).toHaveLength(1);
  const order = ["local", "remote"].map(owner => tuple(owner, "codex", "same"));
  const change = tuple(new Uint8Array(32).fill(1), order, [row("local", "Renamed", 3)], meta);
  follow.mock.calls[0][1].batch(tuple(1, 0, 1, [change], undefined, 9));
  expect(main.querySelector(".thread").textContent).toContain("Renamed");
  expect(main.querySelectorAll(".thread")[1]).toBe(remote);
  disconnect(ownerId);
  await tick(3100);
  expect(opened).toEqual([ownerId, ownerId]);
  expect(follow.mock.calls[1][0]).toEqual(tuple(9n, 1n));
  expect(page).toHaveBeenCalledOnce();
  downgrade(1);
  expect(main.querySelectorAll(".thread")).toHaveLength(0);
});

it("rechecks a window whose grace ended while waiting for the resume ACK", async () => {
  const metadata = tuple([tuple("local", "included")], 90, "local");
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const page = vi.fn(() => {
    const summary = tuple("a", undefined, undefined, "Load " + page.mock.calls.length, undefined, 1, undefined, 1)
      .set(17, "codex").set(18, "recent").set(19, false);
    return tuple(3, new Uint8Array(32), tuple(3, 0), undefined, undefined, [tuple("local", summary)]).set(10, metadata);
  });
  const { main, tick } = await phone({ page, followDashboard: follow });
  expect(main.textContent).toContain("Load 1");
  follow.mockImplementationOnce(() => {});
  visibility(true);
  await tick(89000);
  visibility(false);
  await tick(1100);
  expect(main.querySelector(".thread")).toBeNull();
  follow.mock.calls[1][1].ready();
  await tick();
  expect(page).toHaveBeenCalledTimes(2);
  expect(main.textContent).toContain("Load 2");
});

it("stages a replay until its target and drops a late page superseded by an update", async () => {
  const meta = tuple([tuple("local", "included")], 90, "local");
  const row = (id, time) => tuple("local", tuple(id, undefined, undefined, id, undefined, 1, undefined, time)
    .set(17, "codex").set(18, "recent").set(19, false));
  const batch = (seq, name) => tuple(1, seq - 1, seq, [tuple(new Uint8Array(32).fill(seq),
    [tuple("local", "codex", name)], [row(name, seq)], meta, Uint8Array.of(1))], undefined, 9);
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const late = Promise.withResolvers();
  const page = vi.fn((_, cursor) => cursor ? late.promise : tuple(3, new Uint8Array(32), tuple(9, 0),
    undefined, undefined, [row("Original", 1)], Uint8Array.of(1)).set(10, meta));
  const { main, tick, disconnect } = await phone({ page, followDashboard: follow });
  follow.mockImplementationOnce(() => {});
  disconnect(ownerId);
  await tick(3100);
  const feed = follow.mock.calls[1][1];
  feed.batch(batch(1, "Intermediate"));
  expect(main.textContent).toContain("Original");
  feed.batch(batch(2, "Latest"));
  feed.ready();
  expect(main.textContent).toContain("Latest");
  Array.from(main.querySelectorAll("button")).find(b => b.textContent.includes("More threads")).click();
  await tick();
  expect(page).toHaveBeenCalledTimes(2);
  feed.batch(batch(3, "Newest"));
  late.resolve(tuple(3, new Uint8Array(32).fill(2), tuple(9, 2), undefined, undefined, [row("Stale", 1)]).set(10, meta));
  await tick();
  expect(main.textContent).toContain("Newest");
  expect(main.textContent).not.toContain("Stale");
});

function dashboardFixture() {
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const meta = tuple([tuple("local", "included"), tuple("remote", "included")], 90, "local");
  const row = (id, title, time, owner = "local") => tuple(owner, tuple(id, undefined, undefined, title, undefined, 1, undefined, time)
    .set(17, "codex").set(18, "recent").set(19, false));
  const revision = seq => new Uint8Array(32).fill(seq);
  const next = Uint8Array.of(1);
  const snapshot = (seq, rows, more = false) => tuple(3, revision(seq), tuple(9, seq),
    undefined, undefined, rows, more ? next : undefined).set(10, meta);
  function change(seq, rows, more = false) {
    const order = rows.map(item => tuple(item.get(1), "codex", item.get(2).get(1)));
    const update = tuple(revision(seq), order, rows, meta, more ? next : undefined);
    follow.mock.calls.at(-1)[1].batch(tuple(1, seq - 1, seq, [update], undefined, 9));
  }
  const more = () => Array.from(document.querySelectorAll("#main button")).find(b => b.textContent.includes("More threads")).click();
  return { follow, row, snapshot, change, more };
}

it.each([true, false])("purges a refused view before rechecking gateway access once (allowed=%s)", async allowed => {
  const { follow, row, snapshot } = dashboardFixture();
  const replacement = Promise.withResolvers();
  const page = vi.fn(() => replacement.promise).mockReturnValueOnce(snapshot(0, [row("a", "Remote", 1, "remote")]));
  const { main, tick, opened } = await phone({ page, followDashboard: follow });
  const refusal = new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
  expect(main.textContent).toContain("Remote");
  follow.mock.calls[0][1].reset(refusal);
  expect(main.querySelector(".thread")).toBeNull();
  await tick();
  expect(page).toHaveBeenCalledTimes(2);
  if (allowed) replacement.resolve(snapshot(1, [row("b", "Local", 1)]).set(10, tuple([tuple("local", "included")], 90, "local")));
  else replacement.reject(refusal);
  await tick(31000);
  expect(opened).toEqual([ownerId]);
  expect(page).toHaveBeenCalledTimes(2);
  expect(main.textContent.includes("Local")).toBe(allowed);
  expect(main.textContent).not.toContain("Remote");
  expect(follow).toHaveBeenCalledTimes(allowed ? 2 : 1);
});

it.each([true, false])("purges once if contributor loss races a page denial (reset first=%s)", async resetFirst => {
  const { follow, row, snapshot, more } = dashboardFixture();
  const late = Promise.withResolvers();
  const page = vi.fn(() => snapshot(1, [row("b", "Replacement", 1)]))
    .mockReturnValueOnce(snapshot(0, [row("a", "Old", 2, "remote")], true))
    .mockReturnValueOnce(late.promise);
  const { main, tick } = await phone({ page, followDashboard: follow });
  const feed = follow.mock.calls[0][1];
  more();
  await tick();
  const refusal = new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
  if (resetFirst) feed.reset(refusal);
  expect(page).toHaveBeenCalledTimes(2);
  late.reject(refusal);
  await tick();
  if (!resetFirst) feed.reset(refusal);
  await tick();
  expect(page).toHaveBeenCalledTimes(3);
  expect(main.textContent).toContain("Replacement");
  expect(main.textContent).not.toContain("Old");
});

it.each(["update", "resume", "expiry", "failure"])("keeps a complete applied range while repairing after %s", async cause => {
  const { follow, row, snapshot, change, more } = dashboardFixture();
  const old = row("a", "Original", 3), fresh = row("a", "Updated", 4), tail = row("b", "Anchor", 1);
  const pending = Promise.withResolvers();
  let repair = false;
  const page = vi.fn((_, cursor) => cursor ? (repair ? pending.promise : snapshot(0, [tail]))
    : repair ? snapshot(1, [fresh], true) : snapshot(0, [old], true));
  const { main, tick, disconnect } = await phone({ page, followDashboard: follow });
  more();
  await tick();
  repair = true;
  if (cause === "resume") {
    follow.mockImplementationOnce(() => {});
    disconnect(ownerId);
    await tick(3100);
  }
  const anchor = main.querySelectorAll(".thread")[1];
  expect(anchor.textContent).toContain("Anchor");
  if (cause === "expiry") follow.mock.calls[0][1].reset(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
  else change(1, [fresh], true);
  if (cause === "resume") follow.mock.calls[1][1].ready();
  await tick();
  expect(main.querySelectorAll(".thread")[1]).toBe(anchor);
  expect(main.textContent).toContain("Original");
  if (cause === "failure") pending.reject(new Error("offline"));
  else pending.resolve(snapshot(1, [tail]));
  await tick();
  expect(main.querySelectorAll(".thread")[1]).toBe(anchor);
  expect(main.textContent).toContain(cause === "failure" ? "Original" : "Updated");
  if (cause === "failure") {
    await tick(3100);
    expect(follow.mock.calls.at(-1)[0]).toEqual(tuple(9n, 0n));
  }
});

it("keeps an open review on a later page mounted during a stalled repair", async () => {
  const { follow, row, snapshot, change, more } = dashboardFixture();
  const review = tuple("github.com", "org", "repo", 7, "Review on page two", "passing", "open");
  const tail = row("0", "Tail", 1);
  tail.get(2).set(21, [review]);
  const pending = Promise.withResolvers();
  let repair = false;
  const { main, tick } = await phone({ followDashboard: follow, navigation: 4, reviews: [review],
    page(result, cursor, _, key) {
      if (key) return result.set(10, tuple(100));
      if (cursor) return repair ? pending.promise : snapshot(0, [tail]);
      return snapshot(0, [row("a", "Original", 2)], true);
    } });
  more();
  await tick();
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  const detail = main.querySelector("h1");
  expect(detail.textContent).toContain("Review on page two");
  repair = true;
  change(1, [row("a", "Updated", 3)], true);
  await tick();
  expect(main.querySelector("h1")).toBe(detail);
  pending.resolve(snapshot(1, [tail]));
  await tick();
  expect(main.querySelector("h1")).toBe(detail);
});

it("keeps a verified review across unrelated revisions until the local baseline changes", async () => {
  const { follow, row, snapshot, change } = dashboardFixture();
  const pr = tuple("github.com", "org", "repo", 7, "Repair", "passing", "open");
  const local = row("0", "Local", 3);
  local.get(2).set(21, [pr]);
  const { main, tick } = await phone({ navigation: 4, followDashboard: follow, page(result, _, id, review) {
    if (!review) return snapshot(0, [local]);
    result.get(6)[0].set(21, [new Map(pr).set(7, "merged")]);
    return result.set(10, tuple(100));
  } });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  document.getElementById("back").click();
  expect(main.textContent).toContain("merged");
  const remote = row("0", "Remote", 1, "remote");
  remote.get(2).set(21, [new Map(pr).set(6, "failing")]);
  change(1, [local, remote]);
  expect(main.textContent).toContain("merged");
  document.getElementById("refresh").click();
  await tick();
  expect(main.textContent).toContain("merged");
  const newer = row("0", "Local", 4);
  newer.get(2).set(21, [new Map(pr).set(6, "failing")]);
  change(1, [newer]);
  expect(main.textContent).not.toContain("merged");
  expect(main.textContent).toContain("Last check unknown");
});

it("coalesces manual refreshes behind a pending continuation and restores the resulting depth", async () => {
  const { follow, row, snapshot, more } = dashboardFixture();
  const pending = Promise.withResolvers();
  const log = [];
  let active = 0, peak = 0;
  const { main, tick } = await phone({ followDashboard: follow, async page(_, cursor) {
    log.push(cursor);
    peak = Math.max(peak, ++active);
    if (log.length === 2) await pending.promise;
    active--;
    return cursor ? snapshot(0, [row("b", "Tail", 1)]) : snapshot(0, [row("a", "Head", 2)], true);
  } });
  more();
  for (let i = 0; i < 5; i++) document.getElementById("refresh").click();
  await tick();
  expect(log).toEqual([0, 1]);
  pending.resolve();
  await tick();
  expect(log).toEqual([0, 1, 0, 1]);
  expect(peak).toBe(1);
  expect(main.textContent).toContain("Tail");
});

it("bounds repair when a continuation keeps expiring after the replacement head", async () => {
  const meta = tuple([tuple("local", "included")], 90, "local");
  const head = tuple("local", tuple("first", undefined, undefined, "First", undefined, 1, undefined, 2)
    .set(17, "codex").set(18, "recent").set(19, false));
  const tail = tuple("local", tuple("next", undefined, undefined, "Next", undefined, 1, undefined, 1)
    .set(17, "codex").set(18, "recent").set(19, false));
  const follow = vi.fn((_cursor, listener) => listener.ready());
  let expired = 0, initial = true;
  const page = vi.fn((_, cursor) => {
    if (cursor && !initial) {
      // Cap the counterexample itself even if recovery recurses.
      if (++expired > 2) throw new Error("Unbounded repair");
      throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
    }
    return tuple(3, new Uint8Array(32), tuple(3, 0), undefined, undefined, cursor ? [tail] : [head],
      cursor ? undefined : Uint8Array.of(1)).set(10, meta);
  });
  const { main, tick } = await phone({ page, followDashboard: follow });
  Array.from(main.querySelectorAll("button")).find(b => b.textContent.includes("More threads")).click();
  await tick();
  expect(main.textContent).toContain("Next");
  initial = false;
  follow.mock.calls[0][1].reset(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
  await tick();
  expect(expired).toBe(1);
  expect(page).toHaveBeenCalledTimes(4);
});

it("ignores a detached dashboard callback and purges late refusals on the current feed", async () => {
  const metadata = tuple([tuple("local", "included")], 90, "local");
  const summary = tuple("a", undefined, undefined, "First", undefined, 1, undefined, 1)
    .set(17, "codex").set(18, "recent").set(19, false);
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const page = vi.fn(() => tuple(3, new Uint8Array(32), tuple(3, 0), undefined, undefined,
    [tuple("local", summary)]).set(10, metadata));
  const { main, tick } = await phone({ page, followDashboard: follow });
  expect(follow).toHaveBeenCalledOnce();
  visibility(true);
  visibility(false);
  await tick();
  expect(follow).toHaveBeenCalledTimes(2);
  expect(page).toHaveBeenCalledOnce();
  const reset = new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
  follow.mock.calls[0][1].reset(reset);
  expect(main.textContent).toContain("First");
  follow.mock.calls[1][1].reset(reset);
  expect(main.querySelectorAll(".thread")).toHaveLength(0);
});

it("clears the owner's dashboard rows immediately on loss of read access", async () => {
  const { main, downgrade } = await phone();
  expect(main.querySelector(".thread")).toBeTruthy();
  downgrade(1);
  expect(main.querySelector(".thread")).toBeNull();
});

it("immediately disables reply on a directional grant downgrade even with an older permissive page", async () => {
  const { main, calls, tick, downgrade } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const editor = document.querySelector("footer textarea");
  editor.value = "Do not dispatch";
  downgrade();
  const send = document.getElementById("send");
  expect(send.disabled).toBe(true);
  await tick(500);
  expect(document.querySelector("footer").hidden).toBe(true);
  send.click();
  expect(calls.every(([, method]) => method !== "command.dispatch")).toBe(true);
});

it("keeps local watches and drafts on the right owner after reload", async () => {
  const local = new Map();
  const first = await phone({ multiple: true, local });
  first.main.querySelector(".thread").click();
  await first.tick();
  document.getElementById("watch").click();
  const editor = document.querySelector("footer textarea");
  editor.value = "Keep on phone";
  editor.dispatchEvent(new window.Event("input"));
  document.getElementById("back").click();
  await first.tick();
  expect([...local.keys()]).toEqual([ownerId]);
  expect(first.calls.every(([, method]) => method !== "command.dispatch")).toBe(true);
  dom.window.close();
  vi.resetModules();
  const second = await phone({ multiple: true, local });
  selectTab("Attention");
  const watched = [...document.querySelectorAll("#filters button")].find(b => b.textContent === "Watched");
  watched.click();
  expect(second.main.querySelectorAll(".thread")).toHaveLength(1);
  expect(second.main.textContent).toContain("Owner");
  second.main.querySelector(".thread").click();
  await second.tick();
  expect(document.querySelector("footer textarea").value).toBe("Keep on phone");
});

it("isolates an unreadable owner vault and restores its watches on retry", async () => {
  const local = new Map();
  const get = vi.spyOn(local, "get").mockImplementation(slot => {
    if (slot === officeId) throw new Error("Locked");
  });
  const { main, calls, tick } = await phone({ multiple: true, local });
  expect(calls.map(([id]) => id)).toEqual([ownerId]);
  expect(document.getElementById("status").textContent).toContain("Office · Storage unavailable");
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
  get.mockRestore();
  local.set(officeId, JSON.stringify({ device: phoneKey, watched: [JSON.stringify([officeId, "codex", "0"])], drafts: [] }));
  await tick(2100);
  expect(calls.map(([id]) => id)).toEqual([ownerId, officeId]);
  selectTab("Attention");
  selectLens("Watched");
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
  expect(main.textContent).toContain("Office");
});

it("never offers a previous device's receipt for recovery after re-pairing", async () => {
  const pending = { host: ownerId, device: "previous", id: "old", text: "Private",
    thread: { id: "0", backend: "codex", title: "Old thread" } };
  const { main, tick, calls } = await phone({ pending });
  main.querySelector(".thread").click();
  await tick();
  expect(document.getElementById("receipt").textContent).toBe("");
  expect(document.getElementById("send").disabled).toBe(false);
  expect(calls.map(([, method]) => method)).toEqual(["collection.read", "collection.read", "thread.history"]);
});

it("dates a selected review from the owner, reconciles the list and drops it on disconnect", async () => {
  const old = tuple("github.com", "org", "repo", 7, "Repair", "passing", "open");
  const observed = Date.UTC(2026, 11, 19, 0, 15);
  let verifies = 0;
  const { main, tick, disconnect } = await phone({ navigation: 4, reviews: [old], page: (result, _, id, review) => {
    if (review) {
      verifies++;
      expect(review).toEqual(tuple("github.com", "org", "repo", 7));
      result.get(6)[0].set(21, [new Map(old).set(7, "merged").set(13, "github")]);
      result.set(10, tuple(observed));
    }
    return result;
  } });
  document.querySelector("#tabs button:nth-child(3)").click();
  expect(verifies).toBe(0);
  expect(main.textContent).toContain("Last check unknown");
  main.querySelector(".review").click();
  await tick();
  expect(verifies).toBe(1);
  expect(main.textContent).toContain("merged");
  expect(main.textContent).toContain(new Date(observed).toLocaleString());
  document.getElementById("back").click();
  expect(main.querySelector(".review").textContent).toContain("merged");
  main.querySelector(".review").click();
  await tick();
  disconnect(ownerId);
  expect(main.querySelector("h1")).toBeNull();
  expect(main.textContent).not.toContain(new Date(observed).toLocaleString());
});

it("does not mask a subsequent merge with a checked open observation", async () => {
  const pr = tuple("github.com", "org", "repo", 6, "Fix", "passing", "open");
  let merged = false;
  const { main, tick, invalidate } = await phone({ navigation: 4, width: 1,
    page: (page, _, id, key) => {
      page.get(6)[0].set(21, [new Map(pr).set(7, merged ? "merged" : "open")]);
      if (key) page.set(10, tuple(100));
      return page;
    } });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  merged = true;
  invalidate();
  await tick(650);
  expect(main.textContent).not.toContain("open");
  expect(main.textContent).toContain("merged");
  expect(main.textContent).toContain("Last check unknown");
});

it.each(["during", "after"])("shows live failing checks arriving %s verification even on an open review", async timing => {
  const gate = Promise.withResolvers();
  const pr = tuple("github.com", "org", "repo", 6, "Fix", "pending", "open");
  let checks = "pending";
  const { main, tick, invalidate } = await phone({ navigation: 4, width: 1,
    page: async (page, _, id, key) => {
      if (key) await gate.promise;
      page.get(6)[0].set(21, [new Map(pr).set(6, key ? "passing" : checks)]);
      if (key) page.set(10, tuple(100));
      return page;
    } });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  if (timing === "after") {
    gate.resolve();
    await tick();
    document.getElementById("back").click();
    // A repeated, older inventory is not a new status observation.
    invalidate();
    await tick(650);
    expect(main.querySelector(".review").textContent).toContain("passing");
  }
  checks = "failing";
  invalidate();
  await tick(650);
  gate.resolve();
  await tick();
  expect(document.getElementById("title").textContent).toBe("Reviews");
  expect(main.querySelector(".review").textContent).toContain("failing");
  expect(main.querySelector(".review").textContent).toContain("Last check unknown");
  [...document.querySelectorAll("#filters button")].find(node => node.textContent === "Needs action").click();
  expect(main.querySelector(".review").textContent).toContain("failing");
});

it("keeps a verified head through failures, older observations and superseded checks", async () => {
  const pr = tuple("gitlab.com", "group", "repo", 1, "Repair", "passing", "open");
  const gate = Promise.withResolvers();
  let request = 0;
  const { main, tick } = await phone({ navigation: 4, reviews: [pr],
    page: async (result, _, id, key) => {
      if (!key) return result;
      const step = ++request;
      if (step === 1) await gate.promise;
      const current = step === 2;
      result.get(6)[0].set(21, [new Map(pr).set(12, current ? "new-sha" : "old-sha").set(13, "gitlab")]);
      return step === 3 ? result : result.set(10, tuple(step === 4 ? 100 : step === 1 ? 300 : 200));
    } });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  document.getElementById("back").click();
  main.querySelector(".review").click();
  await tick();
  gate.resolve();
  await tick();
  for (const label of ["Check now", "Try again"]) {
    expect(main.textContent).toContain("new-sha");
    [...main.querySelectorAll("button")].find(b => b.textContent === label).click();
    await tick();
    expect(document.getElementById("status").textContent).toContain("Couldn’t verify");
  }
  expect(main.textContent).toContain("new-sha");
  expect(main.textContent).not.toContain("old-sha");
});

it("removes detached review details on an owner refusal", async () => {
  const { main, tick } = await phone({ navigation: 4, width: 1, reviews: [tuple("github.com", "org", "repo", 5, "Gone")],
    page: (page, _, id, review) => {
      if (review) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
      return page;
    } });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  expect(main.textContent).not.toContain("Gone");
  expect(document.getElementById("title").textContent).toBe("Reviews");
});

it.each([2, 3])("describes a delayed and failed v%i read as an owner snapshot", async navigation => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const { main, tick } = await phone({ navigation, width: 1,
    reviews: [tuple("github.com", "org", "repo", 5, "Review 5")],
    page: result => ++reads === 1 ? result : gate.promise });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  const status = document.getElementById("status");
  const pending = status.textContent;
  gate.reject(new Error("offline"));
  await tick();
  expect(pending).toContain("Reading saved review");
  expect(status.textContent).toContain("Couldn’t read saved review");
  expect(main.textContent).toContain("Last check unknown");
  expect(main.textContent).not.toContain("Try again");
});

it("leaves older owners unverified without using the screen clock", async () => {
  const { main, tick } = await phone({ reviews: [tuple("github.com", "org", "repo", 5, "Review 5")] });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  await tick();
  expect(main.textContent).toContain("Last check unknown");
  expect(document.getElementById("status").textContent).not.toContain("Snapshot");
});

it("keeps focused reviews attached across overlapping pages and live invalidations", async () => {
  const { main, tick, invalidate } = await phone({ page: page => {
    for (const row of page.get(6)) {
      const number = Number(row.get(1)) + 1;
      row.set(21, [tuple("github.com", "org", "repo", number, "Fix " + number)]);
    }
    return page;
  } });
  document.querySelector("#tabs button:nth-child(3)").click();
  const first = main.querySelector(".review");
  first.focus();
  let added = 0;
  const observer = new window.MutationObserver(records => {
    for (const record of records) added += Array.from(record.addedNodes).filter(node => node.className === "review").length;
  });
  observer.observe(main, { childList: true });
  main.lastElementChild.click();
  await tick();
  invalidate();
  await tick(650);
  observer.disconnect();
  expect(main.querySelectorAll(".review")).toHaveLength(5);
  expect(added).toBe(2);
  expect(document.activeElement).toBe(first);
});

it.each(["head", "thread"])("opens the current review after only its %s changes", async change => {
  let updated = false;
  const { main, tick, invalidate, calls } = await phone({ page: page => {
    const row = page.get(6)[updated && change === "thread" ? 1 : 0];
    const pr = tuple("github.com", "org", "repo", 7, "Repair");
    pr.set(12, updated && change === "head" ? "new-sha" : "old-sha");
    row.set(21, [pr]);
    return page;
  } });
  document.querySelector("#tabs button:nth-child(3)").click();
  updated = true;
  invalidate();
  await tick(650);
  main.querySelector(".review").click();
  await tick();
  expect(main.textContent).toContain(change === "head" ? "new-sha" : "old-sha");
  main.querySelector(".notice").click();
  await tick();
  expect(calls.at(-1)).toEqual([ownerId, "thread.history", change === "thread" ? "1" : "0", "codex"]);
});

it.each(["attached", "moved", "navigate", "gateway"])("returns from a linked thread only to the original current review (%s)", async outcome => {
  const pr = tuple("github.com", "org", "repo", 7, "Repair", "passing", "open");
  const inventory = Promise.withResolvers();
  let returning = false, exact = 0;
  const routed = outcome === "gateway" ? [{ id: computerId(3), key: "B".repeat(43), via: ownerId, hostname: "", team: "" }] : [];
  const { main, tick } = await phone({ navigation: 4, extra: routed, offers: routed, page: async (page, _, id, review) => {
    if (id !== (routed[0]?.id ?? ownerId)) return page;
    if (returning && !review) await inventory.promise;
    const target = returning && outcome === "moved" ? 1 : 0;
    page.get(6)[target].set(21, [new Map(pr).set(12, returning ? "new-sha" : "old-sha")]);
    if (review) {
      exact++;
      page.set(10, tuple(100 + exact));
    }
    return page;
  } });
  selectTab("Reviews");
  main.scrollTop = 60;
  main.querySelector(".review").focus();
  main.querySelector(".review").click();
  await tick();
  expect(main.textContent).toContain("old-sha");
  main.scrollTop = 140;
  main.querySelector(".notice").click();
  await tick();
  const back = document.getElementById("back");
  expect(back.textContent).toContain("Review #7");
  returning = true;
  const gateway = Promise.withResolvers();
  if (routed.length) {
    const open = openViewer.getMockImplementation();
    openViewer.mockImplementationOnce(async (...args) => {
      await gateway.promise;
      return open(...args);
    });
  }
  back.click();
  await tick();
  if (routed.length) {
    expect(exact).toBe(1);
    gateway.resolve();
    await tick();
  }
  expect(main.querySelector(".facts")).toBeNull();
  if (outcome === "navigate") selectTab("Threads");
  inventory.resolve();
  await tick();
  if (outcome === "moved" || outcome === "navigate") {
    expect(exact).toBe(1);
    expect(main.querySelector(".facts")).toBeNull();
    expect(main.querySelector(outcome === "navigate" ? ".thread" : ".review")).toBeTruthy();
    return;
  }
  expect(exact).toBe(2);
  expect(main.textContent).toContain("new-sha");
  expect(document.activeElement).toBe(main.querySelector(".notice"));
  expect(main.scrollTop).toBe(140);
  back.click();
  expect(main.scrollTop).toBe(60);
  expect(document.activeElement).toBe(main.querySelector(".review"));
});

it("discards review details when the operator leaves the list during the exact read", async () => {
  const gate = Promise.withResolvers();
  let requests = 0;
  const { main, tick } = await phone({ reviews: [tuple("github.com", "org", "repo", 5, "Review 5")],
    page: async result => {
      if (++requests === 2) await gate.promise;
      return result;
    } });
  document.querySelector("#tabs button:nth-child(3)").click();
  main.querySelector(".review").click();
  document.querySelector("#tabs button").click();
  gate.resolve();
  await tick();
  expect(requests).toBe(2);
  expect(main.querySelector(".thread")).toBeTruthy();
  expect(document.getElementById("title").textContent).toBe("Attention");
});

it("keeps queue, checks in progress, revision and known zero changes separate", async () => {
  const pr = tuple("github.com", "group", "repo", 7, "Repair", "failing", "open",
    "ready_for_review", "main", "fix", "mergeable", "0123456789", "github", true,
    "merge_queue", "removed", "checks_failed", 0);
  const { main, tick } = await phone({ reviews: [pr] });
  document.querySelector("#tabs button:nth-child(3)").click();
  expect(main.querySelectorAll(".review")).toHaveLength(1);
  main.querySelector(".review").click();
  await tick();
  expect(main.textContent).toContain("failing");
  expect(main.textContent).toContain("still running");
  expect(main.textContent).toContain("checks failed");
  expect(main.textContent).toContain("0 files");
  expect(main.textContent).toContain("0123456789");
  expect(main.textContent).not.toContain("0 commits");
});

it.each(["dispatched", "failed", "manual"])("persists draft before dropping the %s receipt", async outcome => {
  const local = new Map();
  const gate = Promise.withResolvers();
  const atClear = [];
  const stored = () => JSON.parse(local.get(ownerId)).drafts.map(([, value]) => value);
  let sending = false;
  const { main, tick } = await phone({
    local,
    write: (action, data) => {
      if (action === "write" && !data) atClear.push(stored());
      if (action === "writeLocal" && sending) {
        const deleting = JSON.parse(data).drafts.length === 0;
        if (deleting === (outcome === "dispatched")) return gate.promise;
      }
    },
    reply: id => outcome === "failed" ? tuple(id, ownerId, undefined, "completed", undefined, undefined, undefined, undefined, undefined, "failed")
      : tuple(id, ownerId, undefined, outcome === "manual" ? "uncertain" : outcome),
  });
  main.querySelector(".thread").click();
  await tick();
  const editor = document.querySelector("footer textarea");
  editor.value = "Test";
  editor.dispatchEvent(new window.Event("input"));
  await tick(400);
  expect(stored()).toEqual(["Test"]);
  sending = true;
  document.getElementById("send").click();
  await tick();
  if (outcome === "manual") {
    const click = name => [...document.querySelectorAll("#receipt button")].find(b => b.textContent === name).click();
    await tick(400);
    expect(stored()).toEqual([]);
    click("Resolve");
    click("Restore draft");
    await tick();
  }
  expect(atClear).toEqual([]);
  gate.resolve();
  await tick();
  expect(atClear).toEqual([outcome === "dispatched" ? [] : ["Test"]]);
});

it.each(["expired", "success", "revoked"])("coalesces refresh taps during pagination (%s)", async outcome => {
  const gate = Promise.withResolvers();
  const { main, tick, reads, opens } = await phone({ page: async (result, cursor) => {
    if (cursor) await gate.promise;
    return result;
  } });
  main.lastElementChild.click();
  await tick();
  document.getElementById("refresh").click();
  document.getElementById("refresh").click();
  expect(reads).toHaveLength(2);
  if (outcome === "success") gate.resolve();
  else gate.reject(new ReadError(outcome === "expired" ? WireErrorCode.ERR_CURSOR_EXPIRED : WireErrorCode.ERR_PEER_REVOKED));
  await tick(1300);
  const expected = outcome === "revoked" ? [0, 1] : outcome === "expired" ? [0, 1, 0] : [0, 1, 0, 1];
  expect(reads.map(([, cursor]) => cursor)).toEqual(expected);
  expect(opens()).toBe(1);
  expect(main.querySelector(".recovery")).toBeNull();
});

it("keeps Needs you live when a scheduled invalidation overlaps an expired page", async () => {
  const gate = Promise.withResolvers();
  const { main, invalidate, tick, reads } = await phone({ page: (result, cursor) => cursor ? gate.promise : result });
  selectTab("Attention");
  const chip = [...document.querySelectorAll("#filters button")].find(node => node.textContent === "Needs you");
  chip.click();
  invalidate();
  main.lastElementChild.click();
  await tick(650);
  gate.reject(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
  await tick(650);
  expect(document.getElementById("status").textContent).toBe("1 computer live");
  expect(main.textContent).toContain("Owner’s list changed");
  expect(main.textContent).not.toContain("Waiting");
  expect(reads).toHaveLength(2);
  main.querySelector(".recovery button").click();
  await tick();
  expect(reads.map(([, cursor]) => cursor)).toEqual([0, 1, 0]);
  expect(document.querySelector("#filters [aria-pressed=true]").textContent).toBe("Needs you");
});

it("keeps the browsed range through changes and swaps only a complete refresh", async () => {
  let revision = "old", fail = false;
  const { main, tick, invalidate, reads, opens } = await phone({ page(result, cursor) {
    if (fail && cursor) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    for (const row of result.get(6)) row.set(4, revision + row.get(1));
    return result;
  } });
  main.lastElementChild.click();
  await tick();
  const last = [...main.querySelectorAll(".thread")].at(-1);
  last.focus();
  const commits = vi.spyOn(main, "insertBefore");
  for (let i = 0; i < 40; i++) {
    invalidate();
    await tick(50);
  }
  await tick(650);
  expect(main.querySelectorAll(".thread")).toHaveLength(5);
  expect(document.activeElement).toBe(last);
  expect(document.getElementById("status").textContent).toBe("1 computer live");
  expect(main.textContent).toContain("Owner has new activity");
  expect(reads).toHaveLength(2);
  expect(commits.mock.calls.length).toBeLessThanOrEqual(3);
  revision = "new";
  fail = true;
  main.querySelector(".recovery button").click();
  await tick();
  expect(main.textContent).toContain("Couldn’t refresh Owner");
  expect(main.textContent).toContain("old4");
  expect(main.textContent).not.toContain("new0");
  fail = false;
  document.getElementById("refresh").click();
  await tick();
  expect(reads.map(([, cursor]) => cursor)).toEqual([0, 1, 0, 1, 0, 1]);
  expect(main.textContent).toContain("new4");
  expect(main.querySelector(".recovery")).toBeNull();
  expect(opens()).toBe(1);
});

it("anchors the first visible thread below the recovery panel during a paged refresh", async () => {
  let inserted = false;
  const { main, tick, invalidate } = await phone({ page(result, cursor) {
    if (inserted && !cursor) result.get(6).unshift(new Map(result.get(6)[0]).set(1, "new"));
    return result;
  } });
  main.lastElementChild.click();
  await tick();
  // jsdom supplies no layout. Give each thread a fixed height and model
  // the sticky panel's occupied space separately from the scroll offset.
  const layout = window.HTMLElement.prototype;
  vi.spyOn(layout, "getBoundingClientRect").mockImplementation(function () {
    const banner = main.querySelector(".recovery") ? 60 : 0;
    if (this.classList.contains("recovery")) return { top: 0, bottom: banner };
    const index = [...main.querySelectorAll(".thread")].indexOf(this);
    return { top: index === -1 ? 0 : banner + 80 * index - main.scrollTop };
  });
  main.scrollTop = 150;
  const anchor = main.querySelectorAll(".thread")[2];
  anchor.focus();
  invalidate();
  await tick(650);
  expect(anchor.getBoundingClientRect().top).toBe(70);
  inserted = true;
  main.querySelector(".recovery button").click();
  await tick();
  expect(anchor.getBoundingClientRect().top).toBe(10);
  expect(document.activeElement).toBe(anchor);
});

it("retries a dropped page at its cursor without touching a sibling or losing an in-flight change", async () => {
  const gate = Promise.withResolvers();
  let tries = 0;
  const { main, tick, calls, reads, invalidate } = await phone({ multiple: true, async page(result, cursor) {
    if (cursor && ++tries === 1) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    if (cursor) await gate.promise;
    return result;
  } });
  const other = main.querySelectorAll(".thread")[1];
  other.focus();
  [...main.querySelectorAll("button")].find(b => b.textContent === "More threads · Owner").click();
  await tick();
  expect(document.getElementById("status").textContent).toBe("2 computers live");
  expect(main.textContent).toContain("Couldn’t load more from Owner");
  const retry = main.querySelector(".recovery button");
  retry.click();
  retry.click();
  invalidate();
  gate.resolve();
  await tick(1300);
  expect(main.textContent).toContain("Owner has new activity");
  expect(reads.map(([, cursor]) => cursor)).toEqual([0, 0, 1, 1]);
  main.querySelector(".recovery button").click();
  await tick();
  expect(calls.filter(([id]) => id === officeId)).toHaveLength(1);
  expect(document.activeElement).toBe(other);
  expect(main.querySelector(".recovery")).toBeNull();
});

it.each([WireErrorCode.ERR_SCOPE_DENIED, WireErrorCode.ERR_AUTH_FAILED, WireErrorCode.ERR_PEER_REVOKED])(
  "clears only the denied inventory on read refusal %i without retry", async code => {
    const { main, tick, calls, opens } = await phone({ multiple: true, page(result, cursor) {
      if (cursor) throw new ReadError(code);
      return result;
    } });
    main.lastElementChild.click();
    await tick(35000);
    expect(main.querySelectorAll(".thread")).toHaveLength(1);
    expect(document.getElementById("status").textContent).toContain("1 computer live · Office removed access");
    expect(calls).toHaveLength(3);
    expect(opens()).toBe(2);
  });

it("reconnects a dropped owner once on header refresh and retains the selected filter", async () => {
  const { main, tick, disconnect, opens } = await phone({ multiple: true });
  const select = document.querySelector("#filters select");
  select.value = officeId;
  select.dispatchEvent(new window.Event("change"));
  disconnect(officeId);
  expect(document.getElementById("status").textContent).toContain("Office · Offline");
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
  document.getElementById("refresh").click();
  await tick(5000);
  expect(document.querySelector("#filters select")).toBe(select);
  expect(select.value).toBe(officeId);
  expect(opens()).toBe(3);
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
});

it("keeps pages on a read-only downgrade and stops retrying below read access", async () => {
  const { main, tick, downgrade, opens, reads } = await phone();
  main.lastElementChild.click();
  await tick();
  downgrade(3);
  await tick(650);
  expect(main.querySelectorAll(".thread")).toHaveLength(5);
  expect(main.querySelector(".recovery")).toBeNull();
  expect(reads).toHaveLength(2);
  downgrade(1);
  await tick(35000);
  expect(main.querySelector(".thread")).toBeNull();
  expect(opens()).toBe(1);
});

it("coalesces three affected owners into one recovery and leaves a fourth live", async () => {
  const extra = [{ id: computerId(6), key: "C".repeat(43), label: "Lab" }, { id: computerId(7), key: "D".repeat(43), label: "Desk" }];
  const { main, tick, invalidate, calls } = await phone({ multiple: true, extra });
  for (const button of [...main.querySelectorAll("button")].filter(b => b.textContent.startsWith("More threads")).slice(0, 3)) button.click();
  await tick();
  for (const id of [ownerId, officeId, computerId(6)]) invalidate(id);
  await tick(650);
  expect(main.querySelectorAll(".recovery button")).toHaveLength(1);
  expect(main.textContent).toContain("3 computers have new activity");
  main.querySelector(".recovery button").click();
  await tick();
  expect(calls.filter(([id]) => id === computerId(7))).toHaveLength(1);
  expect(calls).toHaveLength(13);
  expect(main.querySelector(".recovery")).toBeNull();
});

it("distinguishes empty incomplete inventory from a completed empty inventory", async () => {
  let state = "degraded";
  const { main, tick, invalidate } = await phone({ width: 0, page: result => result.set(10, tuple(state)) });
  expect(main.textContent).toContain("unavailable");
  expect(main.textContent).not.toContain("No matches");
  state = "checking";
  invalidate();
  await tick(650);
  expect(main.textContent).toContain("updating");
  state = "complete";
  invalidate();
  await tick(650);
  expect(main.textContent).toContain("Nothing here in the loaded threads");
});

it("refreshes age in place without a network read and stops the clock on exit", async () => {
  const { main, reads, tick } = await phone({ updated: Date.now() });
  const row = main.querySelector(".thread");
  row.focus();
  expect(row.textContent).toContain("Now");
  await tick(120000);
  expect(row.textContent).toContain("2m");
  expect(document.activeElement).toBe(row);
  expect(reads).toHaveLength(1);
  row.click();
  await tick(120000);
  expect(row.textContent).toContain("2m");
});

const selectTab = name => [...document.querySelectorAll("#tabs button")].find(b => b.textContent === name).click();
const selectLens = name => [...document.querySelectorAll("#filters button")].find(b => b.textContent === name).click();

it("starts with all 45 Recent and 5 Attention rows, then appends only once near the end", async () => {
  const { main, reads, tick } = await phone({ width: 50, page: (page, cursor) => {
    for (const row of page.get(6)) {
      const i = Number(row.get(1));
      row.set(18, i < 5 ? "review" : "recent").set(8, 100 + i).set(27, 200 - i);
    }
    if (cursor) page.delete(7);
    return page;
  } });
  const rows = () => main.querySelectorAll(".thread");
  expect(document.getElementById("title").textContent).toBe("Threads");
  expect(rows()).toHaveLength(50);
  expect(rows()[0].textContent).toContain("Thread 49");
  selectTab("Attention");
  expect(rows()).toHaveLength(5);
  selectTab("Threads");
  Object.defineProperties(main, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
  main.scrollTop = 1450;
  for (let i = 0; i < 4; i++) main.dispatchEvent(new window.Event("scroll"));
  await tick(100);
  expect(reads).toEqual([["collection.read", 0], ["collection.read", 1]]);
  expect(rows()).toHaveLength(99);
});

it("keeps a warm lens through empty lenses, settings, thread return and foreground while reads stall", async () => {
  const gate = Promise.withResolvers();
  let first = true;
  const { main, tick } = await phone({ page: page => {
    if (!first) return gate.promise;
    first = false;
    return page;
  } });
  selectLens("Projects");
  const row = () => main.querySelectorAll(".thread")[1];
  const key = row().dataset.key;
  row().focus();
  main.scrollTop = 315;
  const restored = () => {
    expect(row()?.dataset.key).toBe(key);
    expect(main.scrollTop).toBe(315);
    expect(document.activeElement).toBe(row());
    expect(document.querySelector("#filters [aria-pressed=true]").textContent).toBe("Projects");
  };
  selectLens("Drafts");
  expect(main.querySelector(".thread")).toBeNull();
  selectLens("Projects");
  restored();
  selectTab("Settings");
  selectTab("Threads");
  restored();
  row().click();
  await tick();
  document.getElementById("back").click();
  restored();
  visibility(true);
  visibility(false);
  await tick();
  restored();
});

it("keeps stale rows during transport loss but purges on a thread session grant loss", async () => {
  let reads = 0;
  const { main, tick, disconnect, downgrade } = await phone({ page: page =>
    ++reads === 1 ? page : new Promise(() => {}) });
  disconnect(ownerId);
  expect(main.querySelectorAll(".thread")).toHaveLength(3);
  main.querySelector(".thread").click();
  await tick();
  downgrade(1);
  document.getElementById("back").click();
  await tick();
  expect(main.querySelector(".thread")).toBeNull();
});

it("expires disconnected rows during a stalled reconnect and fences expiry after successful refresh", async () => {
  let seen = 0;
  const { main, tick, disconnect, calls } = await phone({ multiple: true, page: (result, _, id) => {
    if (id === officeId && seen++) return new Promise(() => {});
    return result;
  } });
  disconnect(officeId);
  disconnect(ownerId);
  await tick(89999);
  expect(main.querySelectorAll(".thread")).toHaveLength(2);
  await tick(1);
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
  expect(JSON.parse(main.querySelector(".thread").dataset.key)[0]).toBe(ownerId);
  expect(calls.filter(([, method]) => method === "command.dispatch")).toHaveLength(0);
});

it("does not renew the disconnected range lifetime on repeated background cycles", async () => {
  let loads = 0;
  const { main, tick } = await phone({ page: page => ++loads === 1 ? page : new Promise(() => {}) });
  visibility(true);
  await tick(60000);
  visibility(false);
  await tick();
  expect(main.querySelectorAll(".thread")).toHaveLength(3);
  visibility(true);
  await tick(30001);
  visibility(false);
  await tick();
  expect(main.querySelectorAll(".thread")).toHaveLength(0);
});

it("expires the fifth retained owner even while the first four handshakes stall", async () => {
  let count = 0;
  const extra = [2, 3, 4, 5].map(i => ({ id: computerId(i), key: String(i).repeat(43), label: "Team " + i }));
  const { main, tick } = await phone({ extra, width: 1, page: result => ++count <= 5 ? result : new Promise(() => {}) });
  expect(main.querySelectorAll(".thread")).toHaveLength(5);
  visibility(true);
  visibility(false);
  await tick(90000);
  expect(main.querySelectorAll(".thread")).toHaveLength(0);
});

it("does not count a reconnected owner as live until the retained range is confirmed", async () => {
  let count = 0;
  const { tick, disconnect } = await phone({ page: result => ++count === 1 ? result : new Promise(() => {}) });
  disconnect(ownerId);
  await tick(2100);
  expect(document.getElementById("status").textContent).toContain("Catching up");
});

it.each([WireErrorCode.ERR_SCOPE_DENIED, WireErrorCode.ERR_AUTH_FAILED, WireErrorCode.ERR_PEER_REVOKED])(
  "purges a late refusal (%i) instead of retaining it as offline data", async code => {
    const { main, tick, disconnect, opens } = await phone({ multiple: true });
    disconnect(officeId, new ReadError(code));
    expect(main.querySelectorAll(".thread")).toHaveLength(1);
    expect(main.textContent).not.toContain("Office");
    await tick(5000);
    expect(opens()).toBe(2);
  });

it("bounds automatic paging to one wave when an append pushes the anchor down", async () => {
  const { main, tick, reads } = await phone({ multiple: true, page(result, cursor, id) {
    const item = result.get(6)[0];
    item.set(1, id + "-" + cursor).set(8, id === officeId ? 0 : 100 - cursor);
    if (id === officeId) result.delete(7);
    return result;
  } });
  Object.defineProperties(main, {
    clientHeight: { value: 150 },
    scrollHeight: { get: () => main.querySelectorAll(".thread").length * 200 },
  });
  vi.spyOn(window.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const index = [...main.querySelectorAll(".thread")].indexOf(this);
    return { top: index === -1 ? 0 : index * 200 - main.scrollTop };
  });
  const scroll = async top => {
    main.scrollTop = top;
    main.dispatchEvent(new window.Event("scroll"));
    await tick();
  };
  await scroll(190);
  expect(main.scrollTop).toBe(390);
  await scroll(main.scrollTop);
  expect(reads.map(([, cursor]) => cursor)).toEqual([0, 0, 1]);
  await scroll(0);
  await scroll(main.scrollHeight - 210);
  expect(reads.map(([, cursor]) => cursor)).toEqual([0, 0, 1, 2]);
});

it.each([false, true])("restores only after expired rows return unless the operator scrolls (interrupted=%s)", async interrupted => {
  const gate = Promise.withResolvers();
  let first = true;
  const { main, tick } = await phone({ page: async result => {
    if (!first) await gate.promise;
    first = false;
    return result;
  } });
  let offset = 0;
  Object.defineProperties(main, {
    clientHeight: { value: 100 },
    scrollHeight: { get: () => main.querySelector(".thread") ? 800 : 150 },
    scrollTop: { get: () => offset, set: value => { offset = Math.min(value, main.scrollHeight - main.clientHeight); } },
  });
  main.scrollTop = 460;
  visibility(true);
  await tick(91000);
  visibility(false);
  await tick();
  if (interrupted) {
    main.scrollTop = 20;
    main.dispatchEvent(new window.Event("scroll"));
  }
  gate.resolve();
  await tick();
  expect(main.scrollTop).toBe(interrupted ? 20 : 460);
});
