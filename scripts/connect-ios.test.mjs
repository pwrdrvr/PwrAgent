import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { WireErrorCode, wireRetryable } from "../packages/shared/src/contracts/pwf3";
import { openViewer, ReadError, tuple, turnDispatch } from "../packages/federation/relay/viewer";
import { turnReceipt } from "./ios-turn-fixture.mjs";
import { savedStore } from "./ios-saved-fixture.mjs";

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
function resetPage() {
  dom?.window.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
}
// A dial that a test left on its way must land while its page is still there.
afterEach(async () => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  resetPage();
});

const computerId = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const ownerId = computerId(1), officeId = computerId(2);
const phoneKey = "A".repeat(43);
const ownerAnswer = (id, owner, state) => dispatch => turnReceipt(dispatch, owner, state, id);

async function phone({ readHosts = JSON.stringify, device = phoneKey, extra = [], label = "Owner", navigation = 3, page, header, history, write, reply, pending, updated, width = 3, multiple = false, reviews = [], local = new Map(), failVault = false, followDashboard, configureViewer, beforeImport, durableVault = false, vaultReply, store = savedStore() } = {}) {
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
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const host = { id: ownerId, hostname: "test.example.com", label, key: "A".repeat(43), team: "team.cloudflareaccess.com", device, protocol: 3, provisioned: true };
  const opened = [], failures = new Map();
  const hosts = multiple ? [host, { ...host, label: "Office", key: "B".repeat(43), id: officeId }] : [host];
  hosts.push(...extra.map(entry => ({ ...host, ...entry })));
  const reads = [], calls = [], probe = vi.fn();
  const changes = new Map();
  let active, downgrade;
  let opens = 0;
  const bridge = async message => {
    const { action, slot, data } = message;
    if (message.saved) return store.handle(message);
    if (action === "read" && slot === "hosts") return readHosts(hosts);
    if (action === "read" && pending) return JSON.stringify(pending);
    if (action === "readLocal") return local.get(slot) ?? "";
    if ((action === "writeLocal" || action === "write") && !vaultReply) await write?.(action, data);
    if (action === "writeLocal") local.set(slot, data);
    if (action === "write" && data === "") pending = undefined;
    // The Keychain receipt survives a reconnect, like the real vault.
    else if (action === "write" && durableVault) pending = JSON.parse(data);
    if (action === "public") return device;
    if (action === "open") { opened.push(slot); return "ready"; }
    if (action === "read" && failVault) {
      failVault = false;
      throw new Error("Locked during connect");
    }
    return "";
  };
  // The native Keychain handler runs synchronously on the main thread, so
  // with vaultReply every call takes effect in issue order and only its
  // reply to the page waits.
  window.webkit = { messageHandlers: { phone: { postMessage: vi.fn(async message => {
    if (!vaultReply) return bridge(message);
    const result = bridge(message);
    result.catch(() => {});
    await vaultReply(message.action);
    return result;
  }) } } };
  const turns = new Map();
  // The older phone fixtures start after the paired machine forwarded this reply.
  for (const { id, thread, created, text } of [pending].flat().filter(item => item?.thread?.remote)) {
    turns.set(thread.remote + " " + id, await turnDispatch(thread.remote, tuple(thread.id, thread.backend), id, created, text));
  }
  let live, invalidated;
  openViewer.mockImplementation(async (_host, identity, signal, invalidate, offline, grantReduced) => {
    opens++;
    const addListener = (map, fn) => {
      let set = map.get(_host.id);
      if (!set) { set = new Set(); map.set(_host.id, set); }
      set.add(fn);
      signal.addEventListener("abort", () => set.delete(fn), { once: true });
    };
    addListener(failures, offline);
    let foreground;
    addListener(changes, () => {
      invalidate();
      foreground?.changed();
    });
    invalidated = () => (foreground?.changed ?? invalidate)(true);
    downgrade = (scopes = 3) => {
      active.scopes = scopes;
      foreground?.reduced(scopes);
      grantReduced(scopes, offline);
    };
    identity.socket.addEventListener("close", () => { if (!signal.aborted) offline(); });
    active = {
      invalidateThread: invalidated,
      focusThread(lifetime, changed, reduced) {
        const selected = foreground = { changed, reduced };
        lifetime.addEventListener("abort", () => {
          if (foreground !== selected) return;
          foreground = live = undefined;
        }, { once: true });
      },
      // Like the viewer, a refused change stops the binding and invalidates.
      followThread(_page, apply) { live = apply; },
      // The previous binding: one assistant append at a time, anything else
      // invalidates. Kept so these tests also exercise an older client.
      followText(_page, apply) {
        live = change => change.kind === "item" && change.role === "assistant" && apply(change.id, change.text, change.fresh);
      },
      navigation, checkLiveness: probe, dashboard: !!followDashboard, followDashboard, closeDashboard() {},
      close: () => identity.socket.close(), scopes: _host.id === officeId ? 3 : 7, read: async (method, args) => {
      const exact = method === "collection.read" && args.get(2).get(1) === "exact";
      const target = method === "command.dispatch" ? args.get(6) : method === "thread.history" ? args.get(1) : args;
      calls.push([_host.id, method, target.get(1), target.get(2)]);
      // Like the viewer, a new selection read retires the previous binding.
      if (method === "thread.history" && !args.has(3)) live = undefined;
      if (method === "command.dispatch" && args.get(1) === "turn.start") {
        return reply?.(args.get(3)) ?? ownerAnswer(args.get(3), _host.id, "dispatched");
      }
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
        if (!list) return tuple(id, "assistant", id, "message", 0);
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
      const response = page ? await page(result, cursor, _host.id, args.get(2).get(4), exact) : result;
      if (exact) return new Map(response).set(6, response.get(6).filter(row => row.get(1) === args.get(2).get(3).get(1)));
      return response;
    } };
    configureViewer?.(active, { disconnected: offline, host: _host });
    const read = active.read;
    active.read = (method, params, remote) => {
      if ((method !== "command.dispatch" && method !== "command.receipt") || params.get(1) !== "turn.start") {
        return read(method, params, remote);
      }
      const key = (remote ?? _host.id) + " " + params.get(3);
      if (method === "command.dispatch") turns.set(key, params);
      const dispatch = turns.get(key);
      // Only explicit owner answers need encoding. Raw wire responses and
      // rejections reach the real client unchanged, including negative cases.
      return read(method, params, remote).then(answer => typeof answer === "function" ? answer(dispatch) : answer);
    };
    return active;
  });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  beforeImport?.(window);
  await import("../apps/ios/client");
  await tick();
  const main = document.getElementById("main");
  const detail = document.getElementById("detail-main");
  const detailStatus = document.getElementById("detail-status");
  const detailTitle = document.getElementById("detail-title");
  await tick();
  return {
    main, detail, detailStatus, detailTitle, tick, reads, calls, opened, probe,
    push(...changes) {
      for (const change of changes) {
        const apply = live;
        if (apply?.(change)) continue;
        live = undefined;
        invalidated();
        return false;
      }
      return true;
    },
    downgrade: scopes => downgrade(scopes),
    disconnect: (id, error) => { for (const fn of [...(failures.get(id) ?? [])]) fn(error); },
    invalidate: (id = ownerId) => { for (const fn of [...(changes.get(id) ?? [])]) fn(); },
    opens: () => opens,
    receipt: () => pending,
  };
}

// Type the way the operator does, so the composer re-evaluates Send.
function type(text) {
  const editor = document.querySelector("footer textarea");
  editor.value = text;
  editor.dispatchEvent(new window.Event("input"));
  return sendBlocked();
}

// aria-disabled is the presentation of a blocked Send. The button itself
// stays focusable so VoiceOver can read the reason line.
const sendBlocked = () => document.getElementById("send").getAttribute("aria-disabled") === "true";
/** Settings lists each paired computer. Its page holds the details. */
function openComputer(detail, name) {
  [...detail.querySelectorAll(".set-link")].find(node => node.querySelector(".set-label").textContent === name).click();
}
const readOnly = () => document.querySelector("footer").classList.contains("read-only");

const item = (id, role, text, fresh, origin = "message") => ({ kind: "item", turnId: "live", id, role, origin, text, fresh });
const answer = (id, text, fresh) => item(id, "assistant", text, fresh);

function pageMore(main) {
  Object.defineProperties(main, {
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: { configurable: true, value: 1200 },
  });
  main.scrollTop = 0;
  main.dispatchEvent(new window.Event("scroll"));
  main.scrollTop = 700;
  main.dispatchEvent(new window.Event("scroll"));
}

function visibility(hidden) {
  Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
  document.dispatchEvent(new window.Event("visibilitychange"));
}

const startupActions = () => window.webkit.messageHandlers.phone.postMessage.mock.calls
  .filter(([{ action }]) => action).map(([{ action, slot }]) => action + "/" + slot);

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
  expect(main.textContent).toContain("Reply not confirmed");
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
  ["no address", ([host]) => JSON.stringify([{ ...host, hostname: "", team: "" }])],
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

it.each(["studio.example.ts.net", "studio.example.com", "studio.example.ts.net.evil.com"])(
  "restricts Tailscale invitations to MagicDNS hosts (%s)", async host => {
    const { detail, tick } = await phone();
    await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
      id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale",
      host, expires: String(Date.now() + 60000),
    }));
    const pair = [...detail.querySelectorAll("button")].find(button => button.textContent === "Pair over Tailscale Serve");
    if (host !== "studio.example.ts.net") {
      expect(pair).toBeUndefined();
      expect(document.getElementById("status").textContent).toContain("Scan a new code");
      return;
    }
    expect(detail.textContent).not.toContain("Cloudflare");
    pair.click();
    await tick();
    expect(window.webkit.messageHandlers.phone.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ action: "open", host, team: "tailscale" }));
  },
);

it("supports non-default Tailscale Serve HTTPS ports and rejects invalid or Cloudflare ports", async () => {
  const { detail, tick } = await phone();
  // Cloudflare invitation with port is rejected.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "oauth",
    team: "team.cloudflareaccess.com", host: "gateway.example.com", port: "8443", expires: String(Date.now() + 60000),
  }));
  expect(document.getElementById("status").textContent).toContain("Scan a new code");

  // Non-canonical Serve port is rejected.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale",
    host: "studio.example.ts.net", port: "08443", expires: String(Date.now() + 60000),
  }));
  expect(document.getElementById("status").textContent).toContain("Scan a new code");

  // Valid alternate Serve port 8443 shows host:8443 and forwards port to Swift.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale",
    host: "studio.example.ts.net", port: "8443", expires: String(Date.now() + 60000),
  }));
  expect(detail.querySelector("h1")?.textContent).toBe("studio.example.ts.net:8443");
  const pair = [...detail.querySelectorAll("button")].find(button => button.textContent === "Pair over Tailscale Serve");
  expect(pair).toBeDefined();
  pair.click();
  await tick();
  expect(window.webkit.messageHandlers.phone.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ action: "open", host: "studio.example.ts.net", team: "tailscale", port: "8443" }));
});

it("pairs over Direct over tailnet with MagicDNS or 100.64/10 IPv4, requires port, rejects team, and never uses Cloudflare or Connect relay", async () => {
  const { detail, tick } = await phone();
  // Missing port is rejected for Direct over tailnet.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale-direct",
    host: "studio.example.ts.net", expires: String(Date.now() + 60000),
  }));
  expect(document.getElementById("status").textContent).toContain("Scan a new code");

  // Team parameter on Direct over tailnet is rejected.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale-direct",
    host: "studio.example.ts.net", port: "47830", team: "team.cloudflareaccess.com", expires: String(Date.now() + 60000),
  }));
  expect(document.getElementById("status").textContent).toContain("Scan a new code");

  // Non-tailnet IPv4 is rejected for Direct over tailnet.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale-direct",
    host: "192.168.1.5", port: "47830", expires: String(Date.now() + 60000),
  }));
  expect(document.getElementById("status").textContent).toContain("Scan a new code");

  // Valid Direct over tailnet with MagicDNS + port.
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "tailscale-direct",
    host: "studio.example.ts.net", port: "47830", expires: String(Date.now() + 60000),
  }));
  expect(detail.querySelector("h1")?.textContent).toBe("studio.example.ts.net:47830");
  expect(detail.textContent).not.toContain("Cloudflare");
  const pairDns = [...detail.querySelectorAll("button")].find(button => button.textContent === "Pair directly over tailnet");
  expect(pairDns).toBeDefined();
  pairDns.click();
  await tick();
  expect(window.webkit.messageHandlers.phone.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ action: "open", host: "studio.example.ts.net", team: "tailscale-direct", port: "47830" }));

  // Valid Direct over tailnet with 100.64.0.0/10 IPv4 + port (separate computer).
  const ipv4Id = "00000000-0000-4000-8000-000000000099";
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: ipv4Id, key: "C".repeat(43), nonce: "M".repeat(32), access: "tailscale-direct",
    host: "100.64.10.5", port: "47830", expires: String(Date.now() + 60000),
  }));
  expect(detail.querySelector("h1")?.textContent).toBe("100.64.10.5:47830");
  const pairIp = [...detail.querySelectorAll("button")].find(button => button.textContent === "Pair directly over tailnet");
  expect(pairIp).toBeDefined();
  pairIp.click();
  await tick();
  expect(window.webkit.messageHandlers.phone.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ action: "open", host: "100.64.10.5", team: "tailscale-direct", port: "47830" }));
});

it.each([
  ["tailscale-direct", "Pair directly over tailnet", "47830", "throw"],
  ["tailscale-direct", "Pair directly over tailnet", "47830", "not-ready"],
  ["tailscale", "Pair over Tailscale Serve", "8443", "throw"],
  ["tailscale", "Pair over Tailscale Serve", "8443", "not-ready"],
])("keeps retrying %s pairing after initial dial failure (%s) until Tailscale connects", async (access, buttonText, port, failureKind) => {
  const { detail, detailStatus, tick } = await phone();
  const basePost = window.webkit.messageHandlers.phone.postMessage.getMockImplementation();
  let tailnetOpenAttempts = 0;
  window.webkit.messageHandlers.phone.postMessage.mockImplementation(async message => {
    if (message.action === "open" && message.team === access) {
      tailnetOpenAttempts++;
      if (tailnetOpenAttempts <= 2) {
        if (failureKind === "throw") throw new Error("no-address");
        return "";
      }
      return "ready";
    }
    return basePost(message);
  });
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access,
    host: "studio.example.ts.net", port, expires: String(Date.now() + 60000),
  }));
  const pairBtn = [...detail.querySelectorAll("button")].find(button => button.textContent === buttonText);
  expect(pairBtn).toBeDefined();
  pairBtn.click();
  await tick(100);
  expect(tailnetOpenAttempts).toBe(1);
  // Must retry automatically rather than stalling permanently on the initial dial failure.
  await tick(4000);
  expect(tailnetOpenAttempts).toBeGreaterThanOrEqual(3);
  expect(detailStatus.textContent).not.toBe("Not connected over Tailscale");
});

it("explains Direct over tailnet, Tailscale Serve, and Cloudflare routes distinctly in connection facts", async () => {
  const facts = await import("../apps/ios/connection-facts.ts");
  expect(facts.route("tailscale-direct", "Studio")).toEqual({
    value: "Direct over tailnet",
    note: "Straight to Studio through Tailscale.",
    tone: "",
  });
  expect(facts.route("tailscale", "Studio")).toEqual({
    value: "Tailscale Serve",
    note: "Through Tailscale’s HTTPS address.",
    tone: "",
  });
  expect(facts.route("cloudflare", "Studio").value).toBe("Cloudflare");

  const directConnected = facts.status({
    state: "Live",
    session: { since: Date.now(), way: "tailscale-direct", scopes: 7, connect: 26, navigation: 5 },
  }, "Studio");
  expect(directConnected.note).toMatch(/^Direct over tailnet since /);
  expect(directConnected.note).not.toContain("Over Direct over tailnet");

  const serveConnected = facts.status({
    state: "Live",
    session: { since: Date.now(), way: "tailscale", scopes: 7, connect: 26, navigation: 5 },
  }, "Studio");
  expect(serveConnected.note).toMatch(/^Over Tailscale Serve since /);

  expect(facts.explain("refused", "Studio", "tailscale-direct", 47830)).toEqual({
    what: "Studio isn’t accepting connections on port 47830.",
    todo: "Open PwrAgent there and check Settings → Federation → PwrAgent Connect.",
  });
  expect(facts.explain("no-address", "Studio", "tailscale-direct")).toEqual({
    what: "This iPhone couldn’t find Studio on your tailnet.",
    todo: "Open Tailscale, connect to the same tailnet and turn on Use Tailscale DNS.",
  });
  expect(facts.explain("http-502", "Studio", "tailscale")).toEqual({
    what: "Tailscale Serve couldn’t reach PwrAgent on Studio.",
    todo: "Open PwrAgent there.",
  });
  expect(facts.explain("tls", "Studio", "tailscale")).toEqual({
    what: "The HTTPS certificate for Studio wasn’t accepted.",
    todo: "Check HTTPS certificates in your tailnet’s DNS settings.",
  });
});

it.each([false, true])("checks a queued pairing link after recovery and keeps the result visible (expired %s)", async expired => {
  const gate = Promise.withResolvers();
  const readHosts = vi.fn(JSON.stringify).mockReturnValueOnce(gate.promise);
  const { main, detail, detailStatus, tick, opened } = await phone({ readHosts });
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
    expect(detailStatus.textContent).toContain("Scan a new code");
    expect(detail.querySelector("#pairing")?.value).toBe("");
  } else expect(detail.textContent).toContain("The saved key");
  expect(startupActions()).toEqual(["read/hosts", "read/hosts"]);
  document.getElementById("back").click();
  await tick();
  expect(opened).toEqual([ownerId]);
  expect(main.querySelector(".thread")).not.toBeNull();
});

it("opens lists saved by builds that paired computers through a gateway", async () => {
  const via = { id: computerId(3), key: "B".repeat(43), label: "Laptop", hostname: "", team: "", via: ownerId };
  const backup = { id: officeId, key: "B".repeat(43), label: "Office", via: ownerId };
  const key = JSON.stringify([via.id, "codex", "0"]);
  const local = new Map([[via.id, JSON.stringify({ drafts: { [key]: "Unsent" } })]]);
  const { main, opened, tick } = await phone({ extra: [via, backup], local, width: 1 });
  await tick(60000);
  // The computer that has its own address keeps it. The other one is now
  // listed by its gateway, so it is no longer a computer of its own.
  expect([...new Set(opened)].sort()).toEqual([ownerId, officeId]);
  expect(main.querySelectorAll(".thread")).toHaveLength(2);
  document.getElementById("settings").click();
  await tick();
  expect(document.getElementById("detail-main").textContent).not.toMatch(/Laptop|Through|direct pairing/);
  // Nothing is erased. Pairing that computer directly finds its draft.
  expect(startupActions().filter(name => /forget|write/.test(name))).toEqual([]);
  expect(local.get(via.id)).toContain("Unsent");
});

it.each(["threads", "transcript"])("mounts each distinct row once while paging %s", async view => {
  const { main, detail, tick } = await phone();
  const history = view === "transcript";
  const target = history ? detail : main;
  if (history) {
    main.querySelector(".thread").click();
    await tick();
  }
  const rows = () => Array.from(target.querySelectorAll("[data-key]"));
  let added = rows().length;
  const observer = new window.MutationObserver(records => {
    for (const record of records) added += Array.from(record.addedNodes).filter(node => node.dataset?.key).length;
  });
  observer.observe(target, { childList: true });
  for (let page = 1; page <= 3; page++) {
    if (history) earlierButton(detail).click();
    else pageMore(main);
    await tick();
    const expected = Array.from({ length: 3 + 2 * page }, (_, i) => String(history ? i - 2 * page : i));
    expect(rows().map(node => history ? node.dataset.key : JSON.parse(node.dataset.key)[2])).toEqual(expected);
    expect(added).toBe(expected.length);
  }
  observer.disconnect();
});

it("preserves paged history across a moving live window and retries the failed page", async () => {
  let advanced = false, fail = true;
  const { main, detail, tick, invalidate, reads } = await phone({ history(cursor, _limit, rows) {
    if (!cursor && advanced) {
      rows.shift();
      rows.push(tuple("3", "assistant", "new", "message", 0));
    }
    if (cursor === 2 && fail) {
      fail = false;
      throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    }
  } });
  main.querySelector(".thread").click();
  await tick();
  const keys = () => [...detail.querySelectorAll("[data-key]")].map(row => row.dataset.key);
  earlierButton(detail).click();
  await tick();
  advanced = true;
  invalidate();
  await tick(401);
  expect(keys()).toEqual(["-2", "-1", "0", "1", "2", "3"]);
  earlierButton(detail).click();
  await tick();
  document.getElementById("refresh").click();
  await tick();
  expect(reads.slice(-2)).toEqual([["thread.history", 2], ["thread.history", 2]]);
  expect(keys()).toEqual(["-4", "-3", "-2", "-1", "0", "1", "2", "3"]);
});

it.each(["fits", "oversized", "denied"])("shrinks an oversized history page at most once (%s)", async outcome => {
  const attempts = [];
  const { main, detail, tick } = await phone({ history(cursor, limit) {
    attempts.push([cursor, limit]);
    if (!cursor) return;
    if (outcome === "denied") throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
    if (limit > 1 || outcome === "oversized") throw new ReadError(WireErrorCode.ERR_ITEM_TOO_LARGE);
  } });
  main.querySelector(".thread").click();
  await tick();
  earlierButton(detail).click();
  await tick();
  expect(attempts).toEqual(outcome === "denied" ? [[0, 10], [1, 10]] : [[0, 10], [1, 10], [1, 1]]);
  expect(detail.querySelectorAll("article")).toHaveLength(outcome === "fits" ? 4 : outcome === "denied" ? 0 : 3);
});

it("does not let feed events cut short history backoff or reread an unchanged title on retry", async () => {
  const attempts = [], header = vi.fn();
  const { main, tick, detailStatus, invalidate } = await phone({ header, history() {
    attempts.push(Date.now());
    if (attempts.length <= 2) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
  } });
  main.querySelector(".thread").click();
  await tick();
  invalidate();
  await tick(1900);
  expect(attempts).toHaveLength(1);
  await tick(4100);
  expect(attempts.map(at => at - attempts[0])).toEqual([0, 2000, 6000]);
  expect(header).toHaveBeenCalledTimes(2);
  expect(detailStatus.textContent).toContain("Up to date");
});

it("recovers the title alone after a timeout, even if history came first", async () => {
  const history = vi.fn(), header = vi.fn().mockRejectedValueOnce(new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED));
  const { main, tick, detailStatus, detail } = await phone({ header, history });
  main.querySelector(".thread").click();
  await tick();
  expect(detail.querySelectorAll("article")).toHaveLength(3);
  await tick(30000);
  expect(detailStatus.textContent).toContain("Up to date");
  expect(header).toHaveBeenCalledTimes(2);
  expect(history).toHaveBeenCalledTimes(1);
});

it("keeps the compact window live and the title retry bounded under feed changes", async () => {
  const header = vi.fn().mockRejectedValueOnce(new ReadError(WireErrorCode.ERR_RATE_LIMITED, undefined, true, 7000));
  const readWindow = vi.fn(async () => compactPage("last", "Latest answer"));
  const { main, tick, invalidate, detail, detailStatus } = await phone({ header, configureViewer(viewer) {
    viewer.historyWindow = true;
    viewer.readWindow = readWindow;
  } });
  main.querySelector(".thread").click();
  await tick();
  for (let i = 0; i < 3; i++) {
    invalidate();
    await tick(1000);
  }
  expect(header).toHaveBeenCalledTimes(1);
  expect(detail.textContent).toContain("Latest answer");
  expect(detailStatus.textContent).toContain("Up to date");
  const reads = readWindow.mock.calls.length;
  await tick(5000);
  expect(header).toHaveBeenCalledTimes(2);
  expect(readWindow).toHaveBeenCalledTimes(reads);
});

it("recovers once after delayed, reordered and lost reads across network and lock changes", async () => {
  const steps = fc.array(fc.constantFrom("lock", "disconnect", "network", "delay", "timeout", "answer", "refresh"),
    { minLength: 3, maxLength: 12, size: "max" });
  await fc.assert(fc.asyncProperty(steps, async schedule => {
    const pending = [], reply = vi.fn();
    let slow = false;
    const history = vi.fn(() => {
      if (!slow) return;
      const gate = Promise.withResolvers();
      pending.push(gate);
      return gate.promise;
    });
    try {
      const { main, tick, detailStatus, detail, disconnect } = await phone({ history, reply });
      main.querySelector(".thread").click();
      await tick();
      type("One action");
      document.getElementById("send").click();
      await tick(1000);
      const refresh = () => document.getElementById("refresh").click();
      slow = true;
      refresh();
      await tick();
      for (const step of schedule) {
        if (step === "lock") {
          visibility(true);
          await tick(6000);
          visibility(false);
        } else if (step === "disconnect") disconnect(ownerId);
        else if (step === "network") window.dispatchEvent(new window.Event("pwragent-network-change"));
        else if (step === "delay") await tick(3000);
        else if (step === "answer") pending.pop()?.resolve();
        else if (step === "timeout") pending.shift()?.reject(new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED));
        else refresh();
        await tick();
        expect(detail.querySelectorAll("article")).toHaveLength(3);
      }
      slow = false;
      for (const gate of pending.reverse()) gate.resolve();
      await tick(60000);
      expect(detailStatus.textContent).toContain("Up to date");
      expect(reply).toHaveBeenCalledTimes(1);
      // On the restored link, a burst of taps joins one read, even when the
      // response takes longer than the coalescing interval for feed events.
      const before = history.mock.calls.length;
      slow = true;
      refresh();
      refresh();
      await tick(3000);
      slow = false;
      pending.pop().resolve();
      await tick(3000);
      expect(history.mock.calls.length).toBe(before + 1);
    } finally { resetPage(); }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("releases a stalled read on disconnect and ignores its late answer", async () => {
  const gate = Promise.withResolvers();
  const history = vi.fn().mockReturnValueOnce(gate.promise);
  const { main, tick, detailStatus, disconnect } = await phone({ history });
  main.querySelector(".thread").click();
  await tick();
  disconnect(ownerId);
  await tick(10000);
  expect(detailStatus.textContent).toContain("Up to date");
  gate.reject(new ReadError(WireErrorCode.ERR_SCOPE_DENIED));
  await tick(10000);
  expect(history).toHaveBeenCalledTimes(2);
  expect(detailStatus.textContent).toContain("Up to date");
});

it.each(["header", "history"])("honors late %s denial after its sibling times out", async denied => {
  const gate = Promise.withResolvers();
  let refreshing = false;
  const read = part => {
    if (!refreshing) return;
    if (part === denied) return gate.promise;
    throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
  };
  const { main, detail, detailStatus, tick } = await phone({ header: () => read("header"), history: () => read("history") });
  main.querySelector(".thread").click();
  await tick();
  refreshing = true;
  document.getElementById("refresh").click();
  await tick();
  expect(detail.querySelector("article")).toBeTruthy();
  gate.reject(new ReadError(WireErrorCode.ERR_SCOPE_DENIED));
  await tick();
  expect(detail.querySelector("article")).toBeNull();
  expect(sendBlocked()).toBe(true);
  expect(detailStatus.textContent).toContain("No access");
});

it.each([WireErrorCode.ERR_SCOPE_DENIED, WireErrorCode.ERR_PEER_REVOKED])(
  "allows only local receipt recovery and only for a denied thread (%i)", async code => {
    const pending = { host: ownerId, device: phoneKey, id: "receipt", created: 1, text: "local text",
      thread: { id: "0", backend: "codex", title: "Gone" } };
    const writes = [];
    let denied = true;
    const { main, detail, tick, calls } = await phone({ pending, history() {
      if (denied) throw new ReadError(code);
    }, write: (action, data) => writes.push([action, data]) });
    main.querySelector(".thread").click();
    await tick();
    const receipt = document.getElementById("receipt");
    expect(detail.querySelector("article")).toBeNull();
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
    expect(sendBlocked()).toBe(true);
    denied = false;
    document.getElementById("back").click();
    await tick();
    main.querySelectorAll(".thread")[0].click();
    await tick();
    expect(type("Next reply")).toBe(false);
  });

it("clears a revoked transcript without a reconnect or a stale reply", async () => {
  const { main, detail, detailStatus, tick, opens, calls } = await phone({ history(cursor) {
    if (cursor) throw new ReadError(WireErrorCode.ERR_PEER_REVOKED);
  } });
  main.querySelector(".thread").click();
  await tick();
  expect(detail.querySelector("article")).toBeTruthy();
  earlierButton(detail).click();
  await tick(30000);
  expect(detail.querySelector("article")).toBeNull();
  expect(sendBlocked()).toBe(true);
  expect(detailStatus.textContent).toContain("removed access");
  expect(opens()).toBe(2);
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
});

it("renders ordinary transcript structure without interpreting markup as executable content", async () => {
  const { main, detail, tick } = await phone({ history(_cursor, _limit, rows) {
    rows[0] = tuple("0", "user", "Review handoff\n" + "Detail ".repeat(50), "automation", 0);
    rows[1] = tuple("1", "user", "<script>alert(1)</script> [bad](javascript:alert) [local](file:///tmp/test)", "message", 0);
    rows[2].set(3, [
      "## Result", "1. **Passed**", "2. *Next* with `code`", "", "- [Docs](https://example.org/docs)",
      "![Chart](https://tracker.example/pixel)", "```html", "<img src=x> **literal**", "```",
    ].join("\n"));
  } });
  main.querySelector(".thread").click();
  await tick();
  expect(detail.querySelector("article h2")?.textContent).toBe("Result");
  expect(detail.querySelector("ol strong")?.textContent).toBe("Passed");
  expect(detail.querySelector("ol em")?.textContent).toBe("Next");
  expect(detail.querySelector("li code")?.textContent).toBe("code");
  expect(detail.querySelector("pre code")?.textContent).toContain("<img src=x> **literal**");
  expect(detail.querySelector("ul a")?.href).toBe("https://example.org/docs");
  expect(detail.querySelectorAll("a")).toHaveLength(1);
  expect(detail.querySelector("script,img,iframe,object")).toBeNull();
  expect(detail.textContent).toContain("<script>alert(1)</script>");
  expect(detail.textContent).toContain("Chart");
  expect(detail.querySelector("details summary")?.textContent).toContain("Automation");
  expect(detail.querySelector("details")?.open).toBe(false);
  expect(detail.querySelector(".latest-answer small")?.textContent).toContain("Latest answer");
});

it.each([
  ["github.com", "org", "pull", "#"],
  ["gitlab.com", "group/subgroup", "-/merge_requests", "!"],
])("reads only a tapped %s review and ignores a closed sheet's answer", async (provider, org, path, mark) => {
  const gate = Promise.withResolvers();
  const url = "https://" + provider + "/" + org.toUpperCase() + "/App/" + path + "/42";
  let lookups = 0;
  const { main, detail: detailPaneMain, tick, calls, disconnect } = await phone({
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
  const chips = detailPaneMain.querySelectorAll("button.forge-chip");
  expect(chips).toHaveLength(36);
  expect(chips[0].textContent).toContain("App" + mark + "42");
  expect(lookups).toBe(0);
  chips[0].focus();
  chips[0].click();
  chips[0].click();
  await tick();
  expect(lookups).toBe(1);
  const sheet = document.querySelector("dialog.forge-sheet");
  expect(sheet.querySelector("a").href).toBe(url);
  sheet.querySelector("button").click();
  gate.resolve();
  await tick();
  expect(document.querySelector("dialog.forge-sheet")).toBeNull();
  expect(document.activeElement).toBe(chips[0]);
  chips[0].click();
  await tick();
  const detail = document.querySelector("dialog.forge-sheet");
  expect(detail.textContent).toContain("Review from owner");
  expect(detail.textContent).toContain("a".repeat(40));
  expect(detail.textContent).toContain("Last checked");
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
  disconnect(ownerId);
  expect(document.querySelector("dialog.forge-sheet")).toBeNull();
});

it.each([false, true])("shares a pending review summary only until thread activity (changed=%s)", async changed => {
  const gate = Promise.withResolvers();
  const verified = [];
  let summaries = 0;
  let block = false;
  const { main, detail, tick, invalidate } = await phone({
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
  const chips = detail.querySelectorAll("button.forge-chip");
  block = true;
  chips[0].click();
  await tick();
  document.querySelector("dialog.forge-sheet button").click();
  if (changed) {
    invalidate();
    await tick(450);
  }
  chips[1].click();
  gate.resolve();
  await tick();
  expect(verified).toEqual([8]);
  expect(summaries).toBe(changed ? 2 : 1);
  expect(document.querySelector("dialog.forge-sheet").textContent).not.toContain("Review 7");
});

it.each([false, true])("a failed live attachment read dismisses only its own sheet (reopened=%s)", async reopened => {
  const gate = Promise.withResolvers();
  let fail = false;
  const { main, detail, tick, invalidate } = await phone({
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
  const chip = detail.querySelector("button.forge-chip");
  chip.click();
  await tick();
  expect(document.querySelector("dialog.forge-sheet").textContent).toContain("Attached review");
  fail = true;
  invalidate();
  await tick(450);
  if (reopened) {
    document.querySelector("dialog.forge-sheet button").click();
    chip.click();
    await tick();
  }
  gate.resolve();
  await tick();
  if (reopened) expect(document.querySelector("dialog.forge-sheet").textContent).toContain("Attached review");
  else expect(document.querySelector("dialog.forge-sheet")).toBeNull();
});

it.each(["live", "scrolled"])("keeps a sheet through activity until detachment (%s)", async position => {
  const gate = Promise.withResolvers();
  const reviews = [tuple("github.com", "Acme", "Web", 7, "Attached review")];
  let checks = 0, summaries = 0, compact = 0;
  const { main, detail, tick, invalidate } = await phone({
    navigation: 4, reviews,
    header() { compact++; },
    history(_cursor, _limit, rows) {
      rows[0].set(3, "https://github.com/Acme/Web/pull/7");
    },
    async page(result, _, id, review, exact) {
      if (exact && !review) summaries++;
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
  detail.querySelector("button.forge-chip").click();
  await tick();
  const sheet = document.querySelector("dialog.forge-sheet");
  expect(checks).toBe(1);
  if (position === "scrolled") {
    Object.defineProperties(detail, { scrollHeight: { value: 2000 }, clientHeight: { value: 500 } });
    detail.scrollTop = 200;
  }
  invalidate();
  await tick(450);
  expect(document.querySelector("dialog.forge-sheet")).toBe(sheet);
  gate.resolve();
  await tick();
  expect(sheet.textContent).toContain("Attached review");
  const before = summaries + compact;
  for (let i = 0; i < 50; i++) invalidate();
  await tick(450);
  expect(document.querySelector("dialog.forge-sheet")).toBe(sheet);
  expect(summaries + compact - before).toBe(1);
  expect(checks).toBe(1);
  reviews.length = 0;
  invalidate();
  await tick(450);
  expect(document.querySelector("dialog.forge-sheet")).toBeNull();
});

it("keeps authored links separate from review authority and code", async () => {
  const { main, detail: detailMain, tick, calls } = await phone({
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
  expect(detailMain.querySelectorAll("button.forge-chip")).toHaveLength(1);
  expect(detailMain.querySelectorAll("a.forge-chip")).toHaveLength(2);
  detailMain.querySelector("button.forge-chip").click();
  await tick();
  const detail = document.querySelector("dialog.forge-sheet");
  expect(detail.textContent).not.toContain("Different review");
  expect(detail.querySelector("a").href).toBe("https://github.com/acme/web/pull/7#files");
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
});

it("bounds rich nodes and keeps long or incomplete input readable without fetching it", async () => {
  const dense = "- **value**\n".repeat(1500);
  const large = "# " + "x".repeat(40000);
  const { main, detail, tick } = await phone({ history(_cursor, _limit, rows) {
    rows[0].set(3, dense);
    rows[1].set(3, large);
    rows[2].set(3, "[private](https://user:password@example.org) [bad](data:text/html,x)\n```\nhttps://example.org");
  } });
  main.querySelector(".thread").click();
  await tick();
  const messages = detail.querySelectorAll(".message-body");
  expect(messages[0].textContent).toBe(dense);
  expect(messages[1].textContent).toBe(large);
  expect(detail.querySelectorAll("article *").length).toBeLessThan(20);
  expect(detail.querySelector("a,img")).toBeNull();
  expect(detail.querySelector("pre code")?.textContent).toBe("https://example.org");
});

it("replaces only the streamed article and leaves earlier links focused across paging", async () => {
  let last = "A **partial";
  const { main, detail, tick, invalidate } = await phone({ history(cursor, _limit, rows) {
    if (cursor) return;
    rows[0].set(3, "[Docs](https://example.org/docs)");
    rows[2].set(3, last);
  } });
  main.querySelector(".thread").click();
  await tick();
  const original = [...detail.querySelectorAll("article")];
  expect(original[2].textContent).toContain("**partial");
  const link = original[0].querySelector("a");
  link?.focus();
  last += " answer**";
  invalidate();
  await tick(401);
  const updated = [...detail.querySelectorAll("article")];
  expect(updated.filter(node => !original.includes(node))).toHaveLength(1);
  expect(updated[2].querySelector("strong")?.textContent).toBe("partial answer");
  expect(link).toBeTruthy();
  expect(document.activeElement).toBe(link);
  earlierButton(detail).click();
  await tick();
  expect(detail.querySelectorAll("article")).toHaveLength(5);
  expect(document.activeElement).toBe(link);
});

it("keeps the earlier page after a double tap on its cursor", async () => {
  const { main, detail, tick, reads } = await phone();
  main.querySelector(".thread").click();
  await tick();
  earlierButton(detail).click();
  earlierButton(detail).click();
  await tick(500);
  expect(reads.slice(1)).toEqual([["thread.history", 0], ["thread.history", 1]]);
  expect(detail.querySelectorAll("article")).toHaveLength(5);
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
  const historyReads = reads.filter(([method]) => method === "thread.history");
  expect(historyReads.length).toBeGreaterThan(2);
  expect(historyReads.length).toBeLessThanOrEqual(6);
  expect(type("Still sendable")).toBe(false);
});

it("schedules only one reconnect when reading the pending receipt fails and closes the socket", async () => {
  const { tick, opens } = await phone({ failVault: true });
  await tick(3000);
  expect(opens()).toBe(2);
});

it("shows both the phone identifier for revocation and the computer key", async () => {
  const { detail } = await phone({ device: "ABCDefgh1234".padEnd(43, "A") });
  document.querySelector("#settings").click();
  openComputer(detail, "Owner");
  expect(detail.textContent).toContain("This iPhone’s IDABCDefgh");
  expect(detail.textContent).not.toContain("ABCDefgh1234");
  expect(detail.textContent).toContain("Computer key AAAA");
});

it("renames options without detaching the active computer picker or filter buttons", async () => {
  let name = "Office";
  const { invalidate, tick } = await phone({ multiple: true,
    page: (page, _, id) => page.set(10, tuple("complete", id === officeId ? name : "Studio")) });
  document.getElementById("options").click();
  const select = document.querySelector("select");
  select.value = ownerId;
  select.dispatchEvent(new window.Event("change"));
  document.getElementById("options").click();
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
  expect(main.textContent).toContain("Studio");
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
  const { main, detailStatus, tick, calls, invalidate } = await phone({ label: "Mac-Mini.local", multiple: true, local,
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
  expect(detailStatus.textContent).toContain("Office");
});

it.each([2, 3])("keeps the verified name offline and replaces it only from a current v%i inventory", async navigation => {
  const key = JSON.stringify([ownerId, "codex", "0"]);
  const saved = { device: phoneKey, watched: [key], drafts: [[key, "Unsent"]] };
  const local = new Map([[ownerId, JSON.stringify({ ...saved, ownerName: "Previous" })]]);
  const gate = Promise.withResolvers();
  const write = vi.fn();
  let name = "Studio";
  const { detail, tick, invalidate } = await phone({ navigation, local, write, label: "Mac-Mini.local",
    page: async result => { await gate.promise; return result.set(10, tuple("complete", name)); } });
  document.querySelector("#settings").click();
  openComputer(detail, "Previous");
  const input = [...detail.querySelectorAll("button")].find(node => node.textContent === "Show its threads");
  input.focus();
  expect(detail.textContent).toContain("Previous");
  gate.resolve();
  await tick();
  expect(detail.textContent).toContain(navigation === 3 ? "Studio" : "Update PwrAgent");
  expect(detail.textContent).not.toContain("Previous");
  expect(detail.textContent).toContain("test.example.com");
  expect(document.activeElement).toBe(input);
  invalidate();
  await tick(650);
  expect(write).toHaveBeenCalledTimes(1);
  name = undefined;
  invalidate();
  await tick(650);
  expect(detail.textContent).not.toContain("Studio");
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
  expect(main.textContent).toContain("New");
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
  expect(readOnly()).toBe(true);
  document.getElementById("back").click();
  await tick();
  disconnect(officeId);
  await tick();
  expect(document.getElementById("status").textContent).toContain("Office offline");
  rows()[0].click();
  await tick();
  type("One reply");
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

// Two more computers behind the paired one. calls records each read with the
// owner it was addressed to, and answer decides what that owner returns.
async function remotePhone({ access = [7, 7], versions = [5, 5], names = ["Laptop", "Office"], answer, reviews = [], scopes = 7, todos = 0,
  steer = versions.some(version => version >= 12), windowReader, advertised = [], ...options } = {}) {
  const remotes = ["remote-a", "remote-b"];
  const coverage = grants => tuple([tuple("local", "included"),
    ...remotes.map((id, i) => tuple(id, "included", grants[i], names[i], grants[i] && versions[i], undefined, advertised[i]))], 90, "local", "Studio");
  const row = (owner, title, time) => tuple(owner, tuple("same", undefined, undefined, title, undefined, 1, undefined, time)
    .set(17, "codex").set(18, "recent").set(19, false).set(21, owner === "local" ? [] : reviews));
  const rows = [row("remote-a", "Task A", 3), row("remote-b", "Task B", 2), row("local", "Task L", 1)];
  let revision = 0;
  const follow = vi.fn((_cursor, listener) => listener.ready());
  let grants = access;
  const page = () => tuple(3, new Uint8Array(32).fill(revision), tuple(9, revision), undefined, undefined, rows).set(10, coverage(grants));
  const routed = [], closes = [];
  let changed, calling = 0;
  const result = await phone({ page, followDashboard: follow, ...options, configureViewer(viewer) {
    viewer.routing = true;
    viewer.actions = versions.some(version => version >= 7);
    if (windowReader) {
      viewer.historyWindow = true;
      viewer.readWindow = windowReader;
    }
    viewer.scopes = scopes;
    viewer.steer = steer;
    if (todos) viewer.todos = todos;
    const read = viewer.read, close = viewer.close;
    changed = viewer.invalidateThread;
    viewer.close = () => { closes.push(1); close(); };
    viewer.read = async (method, params, owner) => {
      if (method === "collection.read" && !owner && params.get(1) !== 11) return read(method, params);
      routed.push([method, owner, params]);
      // The viewer refuses a ninth ordinary call. It does not queue it.
      if (calling >= 8) throw new Error("Protocol check failed");
      calling++;
      const reply = await Promise.resolve(answer?.(method, owner, params)).finally(() => { calling--; });
      if (reply) return reply;
      if ((method === "command.receipt" || method === "command.dispatch") && params.get(1) === "turn.start") {
        return ownerAnswer(params.get(3), owner ?? ownerId, "dispatched");
      }
      return tuple([tuple("m", [tuple("m", "assistant", "From " + owner, "message", 0)])], undefined, undefined, tuple(1, 0));
    };
  } });
  const thread = title => [...result.main.querySelectorAll(".thread")].find(node => node.textContent.includes(title));
  return { ...result, routed, closes, thread, follow, invalidateThread: () => changed(true),
    async setAccess(next) {
      grants = next;
      revision++;
      follow.mock.calls.at(-1)[1].reset(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
      await result.tick();
    },
  };
}
const back = () => document.getElementById("back").click();

it.each([undefined, 3, 7].flatMap(a => [undefined, 3, 7].map(b => [a, b])))(
  "opens exactly the threads the gateway authorizes, on the computer that owns them (%s, %s)", async (...access) => {
    const { thread, routed, tick, detail, detailStatus, calls } = await remotePhone({ access });
    for (const [i, title, name] of [[0, "Task A", "Laptop"], [1, "Task B", "Office"]]) {
      expect(thread(title).textContent).toContain(name);
      expect(thread(title).textContent.includes("Summary only")).toBe(!access[i]);
      const before = calls.length;
      routed.length = 0;
      thread(title).click();
      await tick();
      const owner = ["remote-a", "remote-b"][i];
      if (!access[i]) {
        // The explanation is local. It never tries a call it cannot make.
        expect(routed).toEqual([]);
        expect(detailStatus.textContent).toBe("Summary only · " + name);
        expect(detail.textContent).toContain("Update PwrAgent on " + name);
      } else {
        expect(routed.map(([method, to]) => [method, to])).toEqual([["thread.history", owner]]);
        // Rows, to-dos and reviews are never read for another owner.
        expect(calls).toHaveLength(before);
        expect(detail.textContent).toContain("From " + owner);
        expect(detailStatus.textContent).toContain(name);
        expect(readOnly()).toBe(access[i] === 3);
        if (access[i] === 7) {
          type("Hello " + name);
          document.getElementById("send").click();
          await tick();
          const [method, to, params] = routed.at(-1);
          expect([method, to, params.get(2), params.get(7).get(1)]).toEqual(["command.dispatch", owner, owner, "Hello " + name]);
        }
      }
      back();
      await tick();
    }
    // The paired computer's own thread keeps its direct route.
    routed.length = 0;
    thread("Task L").click();
    await tick();
    expect(routed.map(([method, to]) => [method, to])).toEqual([["thread.history", undefined]]);
  });

it("keeps the draft while another computer is away, and never sends a reply twice", async () => {
  let offline = false;
  const { thread, routed, tick, detail, detailStatus, invalidateThread, closes, opens } = await remotePhone({ durableVault: true,
    answer(method) {
      if (offline) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
      if (method === "command.dispatch") throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
    } });
  thread("Task A").click();
  await tick();
  type("Only once");
  document.getElementById("send").click();
  await tick();
  expect(document.getElementById("receipt").textContent).toContain("Reply not confirmed");
  offline = true;
  invalidateThread();
  await tick(400);
  // What it sent stays readable, with the time it was last confirmed.
  expect(detailStatus.textContent).toMatch(/^Offline · Laptop · Saved copy from .+ · Reconnecting…$/);
  expect(detail.textContent).toContain("From");
  expect(sendBlocked()).toBe(true);
  const session = opens();
  // One read at a time, with a growing delay, on the same gateway session.
  const before = routed.length;
  await tick(60000);
  expect(routed.length - before).toBeLessThanOrEqual(6);
  offline = false;
  await tick(32000);
  expect(detail.textContent).toContain("From remote-a");
  expect(opens()).toBe(session);
  expect(closes).toEqual([]);
  expect(routed.filter(([method]) => method === "command.dispatch")).toHaveLength(1);
  expect(routed.filter(([method]) => method === "command.receipt").every(([, owner]) => owner === "remote-a")).toBe(true);
  expect(document.getElementById("receipt").textContent).toContain("Sent");
});

it("keeps a legacy single receipt through another machine's queued reply and clears only the confirmed one", async () => {
  const old = { id: "original", created: 1, text: "Older", device: phoneKey, host: ownerId,
    thread: { id: "same", backend: "codex", title: "Task A", remote: "remote-a", state: "running", group: "Running" } };
  let confirmed = false;
  const { thread, tick, receipt, routed } = await remotePhone({ pending: old, durableVault: true,
    answer(method, owner, params) {
      if (owner === "remote-b" && method.startsWith("command.")) return ownerAnswer(params.get(3), owner, "queued");
      if (method === "command.receipt" && !confirmed) throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
    } });
  thread("Task B").click();
  await tick();
  expect(type("Newer")).toBe(false);
  document.getElementById("send").click();
  await tick();
  expect(receipt()).toEqual([old, expect.objectContaining({ text: "Newer" })]);
  back();
  await tick();
  confirmed = true;
  thread("Task A").click();
  await tick();
  expect(receipt().text).toBe("Newer");
  expect(commands(routed)).toEqual([["turn.start", "remote-b", "remote-b"]]);
  // Each computer is asked only about the reply that it was sent.
  const asked = new Set(routed.filter(([method]) => method === "command.receipt").map(([, owner, p]) => owner + " " + p.get(3)));
  expect(asked).toEqual(new Set(["remote-a " + old.id, "remote-b " + receipt().id]));
});

it("isolates unresolved replies with identical thread ids on two machines, including manual recovery", async () => {
  const { thread, tick, routed, receipt } = await remotePhone({ durableVault: true,
    answer(method) {
      if (method.startsWith("command.")) throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
    } });
  const line = document.getElementById("receipt");
  const click = name => [...line.querySelectorAll("button")].find(node => node.textContent === name).click();
  for (const label of ["Task A", "Task B"]) {
    thread(label).click();
    await tick();
    expect(line.textContent).toBe("");
    expect(type(label)).toBe(false);
    document.getElementById("send").click();
    await tick();
    expect(line.textContent).toContain("Reply not confirmed");
    document.getElementById("back").click();
    await tick();
  }
  expect(commands(routed)).toEqual([["turn.start", "remote-a", "remote-a"], ["turn.start", "remote-b", "remote-b"]]);
  for (const label of ["Task B", "Task A"]) {
    thread(label).click();
    await tick();
    expect(type("Newer")).toBe(true);
    click("Resolve");
    expect(line.querySelector("textarea").value).toBe(label);
    click("Clear local receipt");
    await tick();
    expect(sendBlocked()).toBe(false);
    document.getElementById("back").click();
    await tick();
  }
  expect(receipt()).toBeUndefined();
  expect(commands(routed)).toHaveLength(2);
});

it.each([16, 32, 64])("rechecks only the queued command at turn boundaries across %i deltas", async deltas => {
  const queued = id => ownerAnswer(id, "remote-a", "queued");
  let started = false;
  const { thread, tick, push, receipt, routed } = await remotePhone({ durableVault: true,
    answer(method, owner, params) {
      if (method === "command.dispatch" || (method === "command.receipt" && !started)) return queued(params.get(3));
    } });
  thread("Task A").click();
  await tick();
  type("Later request");
  document.getElementById("send").click();
  await tick();
  const original = receipt().id;
  const line = document.getElementById("receipt");
  const checks = () => routed.filter(([method]) => method === "command.receipt")
    .map(([, owner, params]) => [owner, params.get(2), params.get(3), params.get(4)]);
  const expected = ["remote-a", "remote-a", original, tuple("same", "codex")];
  push(answer("older", "Reply to an earlier request", true));
  for (let i = 0; i < deltas; i++) push(answer("older", " more", false));
  push({ kind: "turn", turnId: "older", fresh: false });
  await tick();
  expect(checks()).toEqual([expected]);
  expect(receipt()?.id).toBe(original);
  expect(line.textContent).toContain("Later request");
  started = true;
  push({ kind: "turn", turnId: "next", fresh: true });
  await tick();
  expect(checks()).toEqual([expected, expected]);
  expect(receipt()).toBeUndefined();
  expect(line.textContent).toBe("Sent");
  expect(commands(routed)).toHaveLength(1);
});

it("never settles a reply with another owner's receipt for the same request id", async () => {
  const { thread, tick, receipt } = await remotePhone({ durableVault: true,
    answer(method, owner, params) {
      if (method === "command.dispatch") return turnReceipt(params, "remote-b", "dispatched");
    } });
  thread("Task A").click();
  await tick();
  type("Keep this");
  document.getElementById("send").click();
  await tick();
  expect(receipt()?.text).toBe("Keep this");
  expect(document.getElementById("receipt").textContent).toContain("Reply not confirmed");
});

it("keeps a reply after a short receipt and a wrong-target lookup until the owner confirms it", async () => {
  let dispatch, matching = false;
  const { thread, tick, receipt, routed, invalidateThread } = await remotePhone({ durableVault: true,
    answer(method, owner, params) {
      if (method === "command.dispatch") {
        dispatch = params;
        return tuple(params.get(3), owner, params.get(5), "dispatched");
      }
      if (method === "command.receipt" && !matching) {
        return turnReceipt(dispatch, owner, "dispatched").set(12, tuple("another", "codex"));
      }
    } });
  thread("Task A").click();
  await tick();
  type("Only once");
  document.getElementById("send").click();
  await tick();
  const line = document.getElementById("receipt");
  expect(receipt()?.id).toBe(dispatch.get(3));
  expect(line.textContent).toContain("Reply not confirmed");
  invalidateThread();
  await tick(400);
  expect(routed.at(-1)[0]).toBe("command.receipt");
  expect(receipt()?.id).toBe(dispatch.get(3));
  expect(line.textContent).toContain("Reply not confirmed");
  matching = true;
  invalidateThread();
  await tick(400);
  expect(receipt()).toBeUndefined();
  expect(line.textContent).toBe("Sent");
  expect(commands(routed)).toHaveLength(1);
});

it("follows a downgrade and its restoration while the thread is open", async () => {
  const { thread, tick, setAccess, detail, detailStatus } = await remotePhone();
  thread("Task A").click();
  await tick();
  type("Unsent");
  expect(readOnly()).toBe(false);
  await setAccess([3, 7]);
  expect(readOnly()).toBe(true);
  expect(document.getElementById("read-only").textContent).toBe("Read only · Laptop");
  expect(detailStatus.textContent).toBe("Up to date · Read only · Laptop through Studio");
  expect(detail.textContent).toContain("From remote-a");
  document.getElementById("send").click();
  await setAccess([7, 7]);
  expect(readOnly()).toBe(false);
  expect(document.querySelector("footer textarea").value).toBe("Unsent");
});

it("treats another owner's refusal as this thread only, and a refused reply as read only", async () => {
  let denied = false;
  const { thread, tick, main, detail, detailStatus, invalidateThread, routed } = await remotePhone({
    answer(method) { if (denied || method === "command.dispatch") throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED); },
  });
  thread("Task A").click();
  await tick();
  type("Refused");
  document.getElementById("send").click();
  await tick();
  expect(readOnly()).toBe(true);
  // The owner may have accepted it before the refusal. Only the operator
  // can clear it, and nothing sends it again.
  expect(document.getElementById("receipt").textContent).toContain("Resolve");
  denied = true;
  invalidateThread();
  await tick(400);
  expect(detailStatus.textContent).toBe("No access to this thread");
  expect(detail.textContent).toBe("");
  back();
  await tick();
  // The gateway owns the list. Its summary can outlive access to messages.
  expect(thread("Task A")).toBeDefined();
  expect(thread("Task B")).toBeDefined();
  expect(thread("Task L")).toBeDefined();
  expect(main.textContent).not.toContain("removed access");
  expect(routed.filter(([method]) => method === "command.dispatch")).toHaveLength(1);
});

it.each([
  [WireErrorCode.ERR_DEADLINE_EXCEEDED, true], [WireErrorCode.ERR_PEER_DISCONNECTED, true],
  [WireErrorCode.ERR_ITEM_TOO_LARGE, false], [WireErrorCode.ERR_RESOURCE_NOT_FOUND, false],
])("rereads another computer's thread only after a passing failure (%s)", async (error, retries) => {
  let failing = true;
  const { thread, routed, tick, detail } = await remotePhone({
    answer() { if (failing) throw new ReadError(error); },
  });
  thread("Task A").click();
  await tick();
  const before = routed.length;
  await tick(60000);
  expect(routed.length > before).toBe(retries);
  failing = false;
  if (!retries) document.getElementById("refresh").click();
  await tick(32000);
  expect(detail.textContent).toContain("From remote-a");
});

it("keeps a moving live window and reads through already-visible pages", async () => {
  let newest = 10;
  const range = end => Array.from({ length: 10 }, (_, index) => String(end - 9 + index));
  const { thread, tick, detail, invalidateThread } = await remotePhone({ answer(_method, _owner, params) {
    const end = params.has(3) ? Number(params.get(3)) - 1 : newest;
    const ids = range(end);
    return tuple(ids.map(id => tuple(id, [tuple(id, "user", id, "message", 0)])), ids[0], undefined, tuple(1, 0));
  } });
  thread("Task A").click();
  await tick();
  const visible = () => [...detail.querySelectorAll("article")].map(node => node.dataset.key);
  for (let step = 0; step < 10; step++) {
    newest++;
    invalidateThread();
    await tick(401);
    expect(visible()).toEqual([...range(10), ...range(newest)].filter((id, i, all) => all.indexOf(id) === i));
  }
  earlierButton(detail).click();
  await tick();
  // One bounded request reads through the saved page to the first new messages.
  expect(visible()).toEqual([...range(0), ...range(10), ...range(20)]);
  expect(detail.textContent).toContain("Pull down or tap");
});

it.each([true, false])("only shows an empty transcript after the final page (older text %s)", async hasText => {
  const { thread, tick, detail } = await remotePhone({ answer(_method, _owner, params) {
    const earlier = params.has(3);
    const turns = earlier && hasText ? [tuple("m", [tuple("m", "user", "Earlier text", "message", 0)])] : [];
    return tuple(turns, earlier ? undefined : "tool-only", undefined, tuple(1, 0));
  } });
  thread("Task A").click();
  await tick();
  expect(detail.querySelector(".empty-transcript")).toBeNull();
  earlierButton(detail).click();
  await tick();
  expect(detail.querySelectorAll(".empty-transcript")).toHaveLength(hasText ? 0 : 1);
  expect(detail.querySelectorAll("article")).toHaveLength(hasText ? 1 : 0);
});

it("demotes a retained latest answer when a new head supplies another one", async () => {
  let advanced = false;
  const { thread, tick, detail, invalidateThread } = await remotePhone({ answer(_method, _owner, params) {
    const earlier = params.has(3);
    const ids = earlier ? ["older"] : advanced ? ["user", "B"] : ["A", "user"];
    const turns = ids.map(id => tuple(id, [tuple(id, id === "user" ? "user" : "assistant", id, "message", 0)]));
    return tuple(turns, earlier ? undefined : ids[0], undefined, tuple(1, 0));
  } });
  thread("Task A").click();
  await tick();
  earlierButton(detail).click();
  await tick();
  const latest = () => [...detail.querySelectorAll(".latest-answer")].map(node => node.dataset.key);
  expect(latest()).toEqual(["A"]);
  advanced = true;
  invalidateThread();
  await tick(401);
  expect([...detail.querySelectorAll("article")].map(node => node.dataset.key)).toEqual(["older", "A", "user", "B"]);
  expect(latest()).toEqual(["B"]);
});

it("keeps loaded pages and resumes only the timed-out earlier page of another computer's thread", async () => {
  let missed = false;
  const { thread, routed, tick, detail, detailStatus } = await remotePhone({ answer(_method, owner, params) {
    const before = params.get(3);
    if (before === "older" && !missed) {
      missed = true;
      throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    }
    const id = before === "older" ? "oldest" : before ? "older" : "first";
    return tuple([tuple(id, [tuple(id, "assistant", "Page " + id, "message", 0)])], id, undefined, tuple(1, 0));
  } });
  thread("Task A").click();
  await tick();
  const earlier = () => [...detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages").click();
  earlier();
  await tick();
  expect(detail.textContent).toContain("Page older");
  earlier();
  await tick();
  const reads = routed.length;
  await tick(1950);
  expect(routed).toHaveLength(reads);
  await tick(60000);
  expect(routed).toHaveLength(reads + 1);
  expect(detailStatus.textContent).toContain("Up to date");
  expect(detail.textContent).toContain("Page oldest");
  expect(detail.textContent).toContain("Page older");
  expect(detail.textContent).toContain("Page first");
});

it("lists other computers' reviews with their last saved status", async () => {
  const review = new Map([[1, "github.com"], [2, "example"], [3, "app"], [4, 7], [5, "Ship it"], [6, "passing"], [7, "open"], [13, "github"]]);
  const { main, tick, calls, routed, detail } = await remotePhone({ access: [7, undefined], reviews: [review] });
  document.querySelector('[data-tab="Reviews"]').click();
  await tick();
  // Both computers attach the same review. It is one row.
  expect(main.querySelectorAll(".review")).toHaveLength(1);
  const before = calls.length;
  main.querySelector(".review").click();
  await tick();
  expect(calls).toHaveLength(before);
  expect(detail.textContent).toContain("Ship it");
  [...detail.querySelectorAll("button")].find(node => node.textContent.startsWith("Task A")).click();
  await tick();
  expect(routed.map(([method, to]) => [method, to])).toEqual([["thread.history", "remote-a"]]);
});

// The operations another computer answers from CONNECT v7. Everything else
// about the gateway and the phone stays as above.
const pullRequest = checks => new Map([[1, "github.com"], [2, "example"], [3, "app"], [4, 7], [5, "Ship it"], [6, checks], [7, "open"], [13, "github"]]);
const settled = (params, result) => tuple(params.get(3), params.get(2), params.get(5), "completed", 1, 2, 3, undefined,
  result, "completed", params.get(1), params.get(6), tuple(1n, 0n));
function actionsAnswer({ fail, checks = "failing" } = {}) {
  return async (method, owner, params) => {
    const error = await fail?.(method, owner, params);
    if (error) throw error;
    if (method === "command.dispatch" && params.get(1) !== "turn.start") {
      return settled(params, params.get(1) === "thread.create" ? tuple("created", "codex", "default") : tuple(new Uint8Array(16)));
    }
    if (method !== "collection.read") return;
    if (params.get(1) === 2) return tuple(2, undefined, undefined, undefined, undefined,
      [tuple("scratch", "Scratch", "scratch"), tuple("p1", "On " + owner, "project")]).set(10, tuple([tuple("codex", "Codex")], "codex"));
    if (params.get(1) === 11) return tuple(11, undefined, undefined, undefined, undefined,
      [tuple("todo", "codex", "same", "Task", "app", "Card on " + owner, undefined, "note", 1000n)]);
    return tuple(1, undefined, undefined, undefined, undefined,
      [tuple("same", undefined, undefined, "Task").set(17, "codex").set(21, [pullRequest(checks)])]).set(10, tuple(Date.now()));
  };
}
const tab = name => document.querySelector('[data-tab="' + name + '"]').click();
const cards = () => [...document.querySelectorAll("#main .todo-card")].map(card => card.querySelector(".todo-title").textContent);
const commands = routed => routed.filter(([method]) => method === "command.dispatch").map(([, owner, params]) => [params.get(1), owner, params.get(2)]);

it("lists and runs to-dos on the computer that has them, once", async () => {
  let error;
  const { routed, tick, main, thread } = await remotePhone({ scopes: 15, versions: [7, 7], access: [7, 3],
    answer: actionsAnswer({ fail: method => method === "command.dispatch" ? error : undefined }) });
  tab("Attention");
  await tick();
  expect(cards().sort()).toEqual(["Card on remote-a", "Card on remote-b"]);
  const card = name => [...main.querySelectorAll(".todo-card")].find(node => node.textContent.includes(name));
  expect(card("remote-a").textContent).toContain("Laptop");
  // The gateway may only read this computer, so its card has no controls.
  expect(card("remote-b").querySelector(".todo-act")).toBeNull();
  expect(card("remote-b").textContent).toContain("This iPhone can read this, but not change it.");
  error = new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED, undefined, true);
  card("remote-a").querySelector("button.primary").click();
  await tick(120000);
  // A lost answer is never sent again by itself. The operator's own retry
  // carries the same request, so the computer that ran it answers again.
  expect(commands(routed)).toEqual([["todo.action", "remote-a", "remote-a"]]);
  expect(card("remote-a").textContent).toContain("Laptop didn’t confirm this");
  error = undefined;
  card("remote-a").querySelector("button.primary").click();
  await tick();
  const sent = routed.filter(([method]) => method === "command.dispatch");
  expect(sent).toHaveLength(2);
  expect(sent[1][2].get(3)).toBe(sent[0][2].get(3));
  // The same card is in its thread, read from the same computer.
  tab("Threads");
  await tick();
  routed.length = 0;
  thread("Task A").click();
  await tick();
  expect(document.querySelector("#detail-todos .todo-card").textContent).toContain("Card on remote-a");
  expect(routed.map(([method, owner]) => [method, owner])).toEqual([["thread.history", "remote-a"], ["collection.read", "remote-a"]]);
});

it("reads a computer's to-dos when something changed there, one at a time and with a pause", async () => {
  let reading = 0, most = 0;
  const { routed, tick, follow } = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5, todos: 1, answer: actionsAnswer({
    async fail() {
      most = Math.max(most, ++reading);
      await new Promise(resolve => setTimeout(resolve, 100));
      reading--;
    },
  }) });
  await tick(1000);
  const reads = () => routed.map(([, owner]) => owner);
  expect(reads()).toEqual([undefined, "remote-a", "remote-b"]);
  await tick(60000);
  expect(routed).toHaveLength(3);
  // Twenty updates in a second to one computer's thread cost at most two
  // more reads of it, and none of the paired computer or the other one.
  const listener = follow.mock.calls.at(-1)[1];
  for (let seq = 1; seq <= 20; seq++) {
    const row = tuple("remote-a", tuple("same", undefined, undefined, "Turn " + seq, undefined, 1, undefined, 10)
      .set(17, "codex").set(18, "recent").set(19, false));
    listener.batch(tuple(1, seq - 1, seq, [tuple(new Uint8Array(32).fill(seq),
      [tuple("remote-a", "codex", "same"), tuple("remote-b", "codex", "same"), tuple("local", "codex", "same")], [row],
      tuple([tuple("local", "included"), tuple("remote-a", "included", 7, "Laptop", 7),
        tuple("remote-b", "included", 7, "Office", 7)], 90, "local", "Studio"))], undefined, 9));
    await tick(50);
  }
  await tick(30000);
  expect(new Set(reads().slice(3))).toEqual(new Set(["remote-a"]));
  expect(reads().slice(3).length).toBeLessThanOrEqual(2);
  expect(most).toBe(1);
});

async function startOnLaptop(answer) {
  const fixture = await remotePhone({ scopes: 15, versions: [7, 5], navigation: 5, durableVault: true, answer });
  document.getElementById("new-thread").click();
  await fixture.tick();
  const sheet = document.getElementById("new-thread-sheet");
  const computer = sheet.querySelector('select[aria-label="Computer"]');
  computer.value = "remote-a";
  computer.onchange();
  await fixture.tick();
  sheet.querySelector("textarea").value = "First message";
  sheet.querySelector("button.start").click();
  await fixture.tick();
  return fixture;
}

it("does not open or send to a thread from a mismatched create receipt", async () => {
  const answer = actionsAnswer({});
  const { routed } = await startOnLaptop(async (method, owner, params) => {
    const result = await answer(method, owner, params);
    if (params.get(1) === "thread.create") result.set(2, "remote-b");
    return result;
  });
  expect(commands(routed)).toEqual([["thread.create", "remote-a", "remote-a"]]);
  expect(document.getElementById("new-thread-sheet").open).toBe(true);
});

it("keeps the prompt local if a launch lookup returns the same key with another payload", async () => {
  const answer = actionsAnswer({});
  let dispatched;
  const { routed, tick } = await startOnLaptop(async (method, owner, params) => {
    if (params.get(1) !== "thread.create") return answer(method, owner, params);
    if (method === "command.dispatch") {
      dispatched = params;
      return tuple(params.get(3), owner, params.get(5), "dispatching", 1, 1, 3,
        undefined, undefined, undefined, "thread.create", params.get(6), tuple(1n, 0n));
    }
    const other = new Uint8Array(dispatched.get(5));
    other[0] ^= 1;
    return settled(dispatched, tuple("wrong", "codex", "default")).set(3, other);
  });
  await tick(3100);
  expect(routed.filter(([method]) => method === "command.receipt")).toHaveLength(1);
  expect(commands(routed)).toEqual([["thread.create", "remote-a", "remote-a"]]);
  const sheet = document.getElementById("new-thread-sheet");
  expect(sheet.open).toBe(false);
  expect(document.querySelector("#detail .start-problem").hidden).toBe(false);
  document.querySelector("#detail .start-again .primary").click();
  expect(sheet.open).toBe(true);
  expect(sheet.querySelector("textarea").value).toBe("First message");
});

it("never repeats the first message when manually sent before history arrives", async () => {
  const history = Promise.withResolvers();
  const answer = actionsAnswer({});
  const { routed, tick } = await startOnLaptop(async (method, ...args) => {
    if (method === "thread.history") await history.promise;
    return answer(method, ...args);
  });
  document.getElementById("send").click();
  await tick();
  expect(commands(routed)).toHaveLength(2);
  history.resolve();
  await tick();
  expect(commands(routed)).toEqual([["thread.create", "remote-a", "remote-a"], ["turn.start", "remote-a", "remote-a"]]);
});

it("starts a thread on another computer and opens it there", async () => {
  let error;
  const { routed, tick } = await remotePhone({ scopes: 15, versions: [7, 5], navigation: 5,
    answer: actionsAnswer({ fail: (_method, _owner, params) => params.get(1) === "thread.create" ? error : undefined }) });
  document.getElementById("new-thread").click();
  await tick();
  const sheet = document.getElementById("new-thread-sheet");
  const computer = sheet.querySelector('select[aria-label="Computer"]');
  // Office has an older build, so it is not offered.
  expect([...computer.options].map(option => option.text)).toEqual(["Studio", "Laptop"]);
  computer.value = "remote-a";
  computer.onchange();
  await tick();
  expect([...sheet.querySelector('select[aria-label="Project"]').options].map(option => option.text)).toContain("On remote-a");
  sheet.querySelector("textarea").value = "First message";
  error = new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED, undefined, true);
  sheet.querySelector("button.start").click();
  await tick(60000);
  expect(sheet.open).toBe(true);
  expect(commands(routed)).toEqual([["thread.create", "remote-a", "remote-a"]]);
  error = undefined;
  sheet.querySelector("button.start").click();
  await tick();
  expect(sheet.open).toBe(false);
  expect(document.getElementById("detail-status").textContent).toContain("Laptop");
  expect(commands(routed)).toEqual([["thread.create", "remote-a", "remote-a"], ["thread.create", "remote-a", "remote-a"],
    ["turn.start", "remote-a", "remote-a"]]);
  const [first, second] = routed.filter(([method]) => method === "command.dispatch").map(([, , params]) => params.get(3));
  expect(second).toBe(first);
});

// What can happen to one tap on its way to another computer and back. The
// owner answers a request that it already ran with the first result.
const outcomes = {
  ok: [true], lost: [true, WireErrorCode.ERR_PEER_DISCONNECTED], late: [true, WireErrorCode.ERR_DEADLINE_EXCEEDED],
  "access changed after it ran": [true, WireErrorCode.ERR_SCOPE_DENIED], offline: [false, WireErrorCode.ERR_PEER_OFFLINE],
  denied: [false, WireErrorCode.ERR_SCOPE_DENIED], refused: [false, WireErrorCode.ERR_INVALID_REQUEST],
};
async function retryUntilDone(steps, start) {
  const ran = new Map();
  let next = 0;
  const answer = actionsAnswer({ fail(method, _owner, params) {
    if (method !== "command.dispatch" || params.get(1) === "turn.start") return;
    const [runs, code] = outcomes[steps[next++] ?? "ok"];
    if (runs) ran.set(params.get(3), (ran.get(params.get(3)) ?? 0) + 1);
    if (code) return new ReadError(code, undefined, wireRetryable[code]);
  } });
  const result = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5, answer });
  const tap = await start(result);
  for (let i = 0; i <= steps.length && next <= steps.length; i++) {
    tap();
    await result.tick(100);
  }
  expect(next).toBe(steps.length + 1);
  expect([...ran.keys()]).toHaveLength(1);
}
const newThread = async ({ tick }) => {
  document.getElementById("new-thread").click();
  await tick();
  const sheet = document.getElementById("new-thread-sheet");
  const computer = sheet.querySelector('select[aria-label="Computer"]');
  computer.value = "remote-a";
  computer.onchange();
  await tick();
  return () => sheet.querySelector("button.start").click();
};
it.each(["", "Edited"])("cancels the automatic first turn on edit to %j before history arrives", async text => {
  const history = Promise.withResolvers();
  const answer = actionsAnswer({});
  const { routed, tick } = await startOnLaptop(async (method, ...args) => {
    if (method === "thread.history") await history.promise;
    return answer(method, ...args);
  });
  type(text);
  history.resolve();
  await tick();
  expect(commands(routed)).toEqual([["thread.create", "remote-a", "remote-a"]]);
  expect(document.querySelector("footer textarea").value).toBe(text);
});

it("keeps Start blocked for a message that comes back while its computer cannot take it", async () => {
  const held = Promise.withResolvers();
  const fixture = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5,
    answer: actionsAnswer({ fail: method => method === "command.dispatch" ? held.promise : undefined }) });
  const start = await newThread(fixture);
  const sheet = document.getElementById("new-thread-sheet");
  sheet.querySelector("textarea").value = "Only on Laptop";
  start();
  await fixture.tick();
  sheet.close();
  await fixture.setAccess([3, 3]);
  await fixture.tick();
  const reads = fixture.routed.length;
  held.resolve(new ReadError(WireErrorCode.ERR_INVALID_REQUEST));
  await fixture.tick();
  const row = () => document.querySelector("#main [data-key^='start:']");
  expect(row().querySelector(".row-meta strong").textContent).toBe("Couldn’t start");
  row().click();
  document.querySelector("#detail .start-again .primary").click();
  expect(row()).toBeNull();
  expect(sheet.querySelector("textarea").value).toBe("Only on Laptop");
  expect(sheet.querySelector('select[aria-label="Computer"]').value).toBe("");
  expect(sheet.querySelector("button.start").disabled).toBe(true);
  expect(fixture.routed).toHaveLength(reads);
  expect(commands(fixture.routed)).toEqual([["thread.create", "remote-a", "remote-a"]]);
});

it("coalesces live boundaries while a queued receipt check is outstanding", async () => {
  const held = Promise.withResolvers();
  const queued = id => ownerAnswer(id, "remote-a", "queued");
  let first = true;
  const { thread, tick, push, receipt, routed } = await remotePhone({ durableVault: true,
    answer(method, owner, params) {
      if (method === "command.dispatch") return queued(params.get(3));
      if (method === "command.receipt" && first) {
        first = false;
        return held.promise;
      }
    } });
  thread("Task A").click();
  await tick();
  type("Follow this one");
  document.getElementById("send").click();
  await tick();
  const id = receipt().id;
  const checks = () => routed.filter(([method]) => method === "command.receipt")
    .map(([, owner, params]) => [owner, params.get(3), params.get(4)]);
  const expected = ["remote-a", id, tuple("same", "codex")];
  push({ kind: "turn", turnId: "old", fresh: false });
  await tick();
  push({ kind: "turn", turnId: "next", fresh: true }, { kind: "turn", turnId: "next", fresh: false });
  await tick();
  expect(checks()).toEqual([expected]);
  held.resolve(queued(id));
  await tick();
  expect(checks()).toEqual([expected, expected]);
  expect(receipt()).toBeUndefined();
  expect(commands(routed)).toHaveLength(1);
});

it.each([false, true])("updates dashboard delivery notices without an owner event (late write %s)", async late => {
  const hold = Promise.withResolvers(), release = Promise.withResolvers();
  const { main, tick, calls } = await phone({ durableVault: true,
    write: (action, data) => action === "write" ? (data ? hold : release).promise : undefined,
    reply: async () => { throw new Error("Lost response"); },
    configureViewer(viewer) {
      const read = viewer.read;
      viewer.read = async (method, args) => {
        if (method === "command.receipt") throw new Error("Unconfirmed");
        return read(method, args);
      };
    } });
  main.querySelector(".thread").click();
  await tick();
  type("Hold");
  document.getElementById("send").click();
  await tick();
  if (late) back();
  hold.resolve();
  await tick();
  if (!late) back();
  await tick();
  const notice = () => [...main.querySelectorAll("button")].find(node => node.textContent.startsWith("Reply not confirmed"));
  expect(notice()?.textContent).toContain("Thread 0");
  notice().click();
  await tick();
  const click = name => [...document.querySelectorAll("#receipt button")].find(b => b.textContent === name).click();
  click("Resolve");
  click("Clear local receipt");
  await tick();
  if (late) back();
  release.resolve();
  await tick();
  if (!late) back();
  await tick();
  expect(notice()).toBeUndefined();
  // Leaving while the reply is being saved still sends it.
  expect(dispatches(calls)).toBe(1);
});

it("explains a full pending reply store and keeps the next 16 KiB draft unsent", async () => {
  const text = "λ".repeat(8192);
  const pending = Array.from({ length: 7 }, (_, i) => ({ id: String(i), text, host: ownerId, device: phoneKey,
    thread: { backend: "codex", id: String(i + 1), title: "Held" } }));
  const writes = [];
  const { main, tick, calls, receipt } = await phone({ pending, durableVault: true, write(action, data) {
    if (action !== "write") return;
    writes.push(data.length);
    if (new TextEncoder().encode(data).length > 131072) throw new Error("Storage full");
  } });
  main.querySelector(".thread").click();
  await tick();
  type(text);
  document.getElementById("send").click();
  await tick();
  expect(document.getElementById("receipt").textContent).toContain("Go back to see which threads have them");
  expect(writes).toEqual([]);
  expect(receipt()).toEqual(pending);
  expect(document.querySelector("footer textarea").value).toBe(text);
  expect(dispatches(calls)).toBe(0);
});

// Everything that decides whether a reply can join a turn: the owner's build,
// the gateway's build, a turn to join, and the operator's choice.
const historyPage = (owner, working) => {
  const page = tuple([tuple("m", [tuple("m", "assistant", "From " + owner, "message", 0)])], undefined, undefined, tuple(1, 0));
  return working === undefined ? page : page.set(5, working);
};
it.each([11, 12].flatMap(version => [false, true].flatMap(gateway => [false, true].flatMap(running =>
  ["steer", "queue"].map(choice => [version, gateway, running, choice])))))(
  "steers only into a running turn both computers can steer (owner v%i, gateway %s, running %s, %s)",
  async (version, gateway, running, choice) => {
    const { thread, tick, routed } = await remotePhone({ versions: [version, 5], steer: gateway, durableVault: true,
      answer(method, owner, params) {
        if (method === "thread.history") return historyPage(owner, params.has(7) ? running : undefined);
      } });
    thread("Task A").click();
    await tick();
    const able = version >= 12 && gateway, box = document.getElementById("delivery");
    // An older computer refuses fields it does not know. Never send one there.
    expect(routed.filter(([method]) => method === "thread.history").every(([, , params]) => params.has(7) === able)).toBe(true);
    expect(box.hidden).toBe(!(able && running));
    if (!box.hidden) {
      expect(box.querySelector("input:checked").value).toBe("steer");
      box.querySelector(`input[value=${choice}]`).click();
      expect(document.getElementById("delivery-note").textContent)
        .toBe(choice === "steer" ? "Joins the running turn" : "Waits for this turn to end");
    }
    type("Change course");
    document.getElementById("send").click();
    await tick();
    const [[, owner, params], ...others] = routed.filter(([method]) => method === "command.dispatch");
    expect(others).toEqual([]);
    expect([owner, params.get(1), params.get(7).get(1), params.get(7).get(25)])
      .toEqual(["remote-a", "turn.start", "Change course", able && running && choice === "steer" ? true : undefined]);
  });

it.each([[3, 7], [7, 3]])("offers no choice to a phone that cannot reply (owner access %i, phone scopes %i)", async (grant, scopes) => {
  const { thread, tick } = await remotePhone({ versions: [12, 5], access: [grant, 7], scopes,
    answer(method, owner) { if (method === "thread.history") return historyPage(owner, true); } });
  thread("Task A").click();
  await tick();
  expect(document.querySelector("footer").classList.contains("read-only")).toBe(true);
  expect(document.getElementById("delivery").hidden).toBe(true);
});

it("drops the choice when the turn ends, and steers several replies into one turn", async () => {
  let running = true;
  const { thread, tick, routed, receipt, invalidateThread } = await remotePhone({ versions: [12, 5], durableVault: true,
    answer(method, owner) { if (method === "thread.history") return historyPage(owner, running); } });
  thread("Task A").click();
  await tick();
  const box = document.getElementById("delivery");
  const send = async text => { type(text); document.getElementById("send").click(); await tick(); };
  // A steer is confirmed at once, so the next one does not wait for the turn.
  await send("First");
  expect(receipt()).toBeUndefined();
  await send("Second");
  running = false;
  invalidateThread();
  await tick(1000);
  expect(box.hidden).toBe(true);
  await send("Third");
  expect(routed.filter(([method]) => method === "command.dispatch").map(([, , params]) => [params.get(7).get(1), params.get(7).get(25)]))
    .toEqual([["First", true], ["Second", true], ["Third", undefined]]);
});

it("offers no running turn after a reconnect until the owner names one", async () => {
  let page = Promise.resolve();
  const { thread, tick, disconnect, routed } = await remotePhone({ versions: [12, 5], durableVault: true,
    async answer(method, owner) { if (method === "thread.history") { await page; return historyPage(owner, true); } } });
  const reads = () => routed.filter(([method]) => method === "thread.history").length;
  thread("Task A").click();
  await tick();
  const box = document.getElementById("delivery");
  expect(box.hidden).toBe(false);
  // The turn may have ended while the phone was away. Only a new page knows.
  const { promise, resolve } = Promise.withResolvers();
  page = promise;
  disconnect(ownerId);
  await tick(2000);
  expect([reads(), document.querySelector("footer").classList.contains("read-only"), box.hidden]).toEqual([2, false, true]);
  resolve();
  await tick();
  expect(box.hidden).toBe(false);
});

it("requires an explicit computer when a reopened draft loses its selected owner", async () => {
  const fixture = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5, answer: actionsAnswer() });
  await newThread(fixture);
  const sheet = document.getElementById("new-thread-sheet"), input = sheet.querySelector("textarea");
  input.value = "Only on Laptop";
  input.dispatchEvent(new window.Event("input"));
  sheet.close();
  await fixture.setAccess([3, 3]);
  document.getElementById("new-thread").click();
  await fixture.tick();
  expect(sheet.querySelector("textarea").value).toBe("Only on Laptop");
  expect(sheet.querySelector("button.start").disabled).toBe(true);
  const select = sheet.querySelector('select[aria-label="Computer"]');
  expect(select.value).toBe("");
  select.value = ownerId;
  select.onchange();
  await fixture.tick();
  expect(sheet.querySelector("button.start").disabled).toBe(false);
  expect(commands(fixture.routed)).toEqual([]);
});

it("keeps the final machine and one initial turn through switching, retry, navigation and resolution", async () => {
  const walk = fc.record({
    switches: fc.array(fc.constantFrom("remote-a", "remote-b"), { minLength: 1, maxLength: 5 }),
    lost: fc.boolean(), resolveFirst: fc.boolean(), checks: fc.integer({ min: 0, max: 3 }),
  });
  await fc.assert(fc.asyncProperty(walk, async ({ switches, lost, resolveFirst, checks }) => {
    dom?.window.close();
    vi.resetModules();
    const destination = switches.at(-1);
    let loseCreate = lost;
    const answer = actionsAnswer({ fail(method, owner, params) {
      if (method === "command.dispatch" && params.get(1) === "thread.create" && loseCreate) {
        loseCreate = false;
        return new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
      }
      if (method.startsWith("command.") && params.get(1) === "turn.start" && params.get(method === "command.dispatch" ? 6 : 4).get(1) === "same") {
        return new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
      }
    } });
    const fixture = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5, durableVault: true, answer });
    const { routed, tick, thread, receipt } = fixture;
    const openOld = async () => { thread(destination === "remote-a" ? "Task B" : "Task A").click(); await tick(); };
    const click = name => [...document.querySelectorAll("#receipt button")].find(b => b.textContent === name).click();
    const resolve = async () => {
      click("Resolve");
      click("Clear local receipt");
      await tick();
      expect(receipt()).toBeUndefined();
    };
    await openOld();
    type("Older");
    document.getElementById("send").click();
    await tick();
    const older = receipt().id;
    for (let i = 0; i < checks; i++) { click("Check delivery"); await tick(); }
    if (resolveFirst) await resolve();
    back();
    await tick();
    const start = await newThread(fixture);
    const sheet = document.getElementById("new-thread-sheet"), select = sheet.querySelector('select[aria-label="Computer"]');
    for (const target of switches) { select.value = target; select.onchange(); }
    await tick();
    sheet.querySelector("textarea").value = "First";
    start();
    await tick();
    if (lost) { start(); await tick(); }
    const dispatches = routed.filter(([method]) => method === "command.dispatch").slice(1);
    expect(dispatches.map(([, owner, params]) => [owner, params.get(2)])).toEqual(Array(lost ? 3 : 2).fill([destination, destination]));
    expect(new Set(dispatches.filter(([, , p]) => p.get(1) === "thread.create").map(([, , p]) => p.get(3))).size).toBe(1);
    expect(dispatches.filter(([, , p]) => p.get(1) === "turn.start").map(([, , p]) => p.get(6))).toEqual([tuple("created", "codex")]);
    if (!resolveFirst) {
      expect(receipt().id).toBe(older);
      back();
      await tick();
      await openOld();
      await resolve();
    }
  }), { numRuns: 5 });
});

const runTodo = async ({ tick, main }) => {
  tab("Attention");
  await tick();
  return () => [...main.querySelectorAll(".todo-card")].find(node => node.textContent.includes("remote-a")).querySelector("button.primary").click();
};
it.each(Object.keys(outcomes).slice(1).flatMap(outcome => [["new thread", outcome, newThread], ["to-do", outcome, runTodo]]))(
  "repeats the same %s request after the outcome “%s”", (_name, outcome, start) => retryUntilDone([outcome], start));

it.each([7, 15])("never offers a new thread on another computer without the right to manage it (%s)", async scopes => {
  const { tick, main, routed } = await remotePhone({ scopes, versions: [7, 7], access: scopes === 7 ? [7, 7] : [3, undefined],
    answer: actionsAnswer() });
  expect(document.getElementById("new-thread").hidden).toBe(true);
  tab("Attention");
  await tick();
  expect(cards()).toHaveLength(scopes === 7 ? 2 : 1);
  expect(main.querySelector(".todo-act")).toBeNull();
  expect(commands(routed)).toEqual([]);
});

it("checks a review on another computer, and keeps the list when that computer refuses", async () => {
  let error;
  const { main, tick, detail, detailStatus, routed } = await remotePhone({ scopes: 7, versions: [7, 5], navigation: 4,
    reviews: [pullRequest("passing")], answer: actionsAnswer({ fail: (_method, _owner, params) => params.get(1) === 1 ? error : undefined }) });
  tab("Reviews");
  await tick();
  // Laptop and Office attach the same review. Only Laptop can check it.
  expect(main.querySelectorAll(".review")).toHaveLength(1);
  routed.length = 0;
  main.querySelector(".review").click();
  await tick();
  expect(routed.map(([method, owner]) => [method, owner])).toEqual([["collection.read", "remote-a"]]);
  expect(detailStatus.textContent).toBe("Laptop · open on GitHub");
  expect(detail.textContent).toContain("failing");
  for (const code of [WireErrorCode.ERR_SCOPE_DENIED, WireErrorCode.ERR_AUTH_FAILED, WireErrorCode.ERR_PEER_OFFLINE]) {
    error = new ReadError(code);
    [...detail.querySelectorAll("button")].find(node => /Check now|Try again/.test(node.textContent)).click();
    await tick();
    expect(detailStatus.textContent).toBe("Laptop · Couldn’t verify with GitHub");
    // The last result it did give stays, with its time.
    expect(detail.textContent).toContain("failing");
  }
  back();
  await tick();
  expect(main.querySelectorAll(".review")).toHaveLength(1);
  expect(main.textContent).not.toContain("removed access");
  tab("Threads");
  expect(main.querySelectorAll(".thread")).toHaveLength(3);
});

it("keeps no card or live review result of a computer across its departure", async () => {
  const { main, tick, follow } = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5, todos: 1,
    reviews: [pullRequest("passing")], answer: actionsAnswer() });
  let seq = 0;
  // CONNECT v6 removes and adds one computer without clearing the list.
  const list = async (...present) => {
    const [names, versioned] = [{ "remote-a": "Laptop", "remote-b": "Office" }, present.filter(id => id !== "local")];
    const rows = versioned.map(id => tuple(id, tuple("same", undefined, undefined, "Task", undefined, 1, undefined, 10)
      .set(17, "codex").set(18, "recent").set(19, false).set(21, [pullRequest("passing")])));
    follow.mock.calls.at(-1)[1].batch(tuple(1, seq, ++seq, [tuple(new Uint8Array(32).fill(seq),
      present.map(id => tuple(id, "codex", "same")), rows, tuple([tuple("local", "included"),
        ...versioned.map(id => tuple(id, "included", 7, names[id], 7))], 90, "local", "Studio"))], undefined, 9));
    await tick();
  };
  tab("Reviews");
  await tick();
  main.querySelector(".review").click();
  await tick();
  back();
  await tick();
  expect(main.querySelector(".review").textContent).toMatch(/failing/i);
  tab("Attention");
  await tick(10000);
  expect(cards().sort()).toEqual(["Card on remote-a", "Card on remote-b", "Card on undefined"]);
  await list("remote-b", "local");
  expect(cards().sort()).toEqual(["Card on remote-b", "Card on undefined"]);
  await list("remote-a", "remote-b", "local");
  await tick(10000);
  expect(cards().sort()).toEqual(["Card on remote-a", "Card on remote-b", "Card on undefined"]);
  tab("Reviews");
  await tick();
  expect(main.querySelector(".review").textContent).not.toMatch(/failing/i);
});

it("asks an older computer for nothing that it cannot serve", async () => {
  const { main, tick, routed, thread, detail } = await remotePhone({ scopes: 15, navigation: 4, versions: [5, undefined],
    reviews: [pullRequest("passing")], answer: actionsAnswer() });
  for (const name of ["Attention", "Reviews"]) {
    tab(name);
    await tick(10000);
  }
  main.querySelector(".review").click();
  await tick();
  expect(detail.textContent).toContain("Last check unknown");
  back();
  await tick();
  tab("Threads");
  expect(document.getElementById("new-thread").hidden).toBe(true);
  expect(routed).toEqual([]);
  thread("Task A").click();
  await tick();
  expect(routed.map(([method, owner]) => [method, owner])).toEqual([["thread.history", "remote-a"]]);
});

// Studio and Laptop are both paired with this phone, and each lists the other
// and Office. Each pairing has its own private ID for its computer.
async function twoPairings({ versions = [7, 7], legacy = false, todos = 0, answer = actionsAnswer(), ...options } = {}) {
  const studio = "studio", laptop = "laptop", office = "office";
  const self = { [ownerId]: studio, [officeId]: laptop };
  const row = (owner, title, time) => tuple(owner, tuple("same", undefined, undefined, title, undefined, 1, undefined, time)
    .set(17, "codex").set(18, "recent").set(19, false).set(27, time));
  const rows = [row(office, "Office task", 3), row(laptop, "Laptop task", 2), row(studio, "Studio task", 1)];
  const names = { studio: "Studio", laptop: "Laptop", office: "Office" };
  const page = (_result, _cursor, id) => {
    const local = self[id];
    if (legacy && id === officeId) return new Map([[6, [rows[1].get(2)]]]);
    const others = Object.keys(names).filter(name => name !== local);
    return tuple(3, new Uint8Array(32), tuple(9, 0), undefined, undefined, rows).set(10, tuple([tuple(local, "included"),
      ...others.map(name => tuple(name, "included", 7, names[name], versions[id === ownerId ? 0 : 1]))], 90, local, names[local]));
  };
  const routed = [];
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const result = await phone({ multiple: true, page, followDashboard: follow, ...options, configureViewer(viewer) {
    const id = openViewer.mock.calls.at(-1)[0].id;
    viewer.routing = true;
    viewer.actions = true;
    viewer.scopes = 15;
    if (todos) Object.assign(viewer, { todos, navigation: 5 });
    if (legacy && id === officeId) viewer.dashboard = viewer.routing = viewer.actions = false;
    const read = viewer.read;
    viewer.read = async (method, params, owner) => {
      if (method === "collection.read" && !owner && params.get(1) === 1) return read(method, params);
      routed.push([self[id], method, owner, params]);
      return await answer(method, owner ?? self[id], params)
        ?? tuple([tuple("m", [tuple("m", "assistant", "From " + owner, "message", 0)])], undefined, undefined, tuple(1, 0));
    };
  } });
  const titles = () => [...result.main.querySelectorAll(".thread .row-title")].map(node => node.textContent);
  return { ...result, routed, titles };
}

it("lists each thread once when two paired computers show each other", async () => {
  const { titles, tick, main, routed } = await twoPairings();
  expect(titles()).toEqual(["Office task", "Laptop task", "Studio task"]);
  expect(document.getElementById("status").textContent).toBe("3 computers live");
  const picker = document.querySelector('select[aria-label="Filter by computer"]');
  expect([...picker.options].map(option => option.text)).toEqual(["All computers", "Studio", "Laptop", "Office"]);
  for (const name of ["Studio", "Laptop", "Office"]) {
    picker.value = [...picker.options].find(option => option.text === name).value;
    picker.onchange();
    await tick();
    expect(titles()).toEqual([name + " task"]);
  }
  picker.value = "";
  picker.onchange();
  document.body.classList.add("compact");
  document.getElementById("status").click();
  // Office is listed once, under the pairing that reaches it.
  expect([...document.querySelectorAll("#computers-list strong")].map(node => node.textContent)).toEqual(["Studio", "Office", "Laptop"]);
  // Only one gateway asks Office for its to-dos, and neither asks the other
  // once both have said which computer they are.
  await tick(10000);
  routed.length = 0;
  tab("Attention");
  await tick(20000);
  expect(cards()).toEqual(["Card on office"]);
  expect(new Set(routed.map(([via, , owner]) => via + " " + owner))).toEqual(new Set(["studio office"]));
  // A paired computer's own thread opens on its own pairing.
  tab("Threads");
  routed.length = 0;
  [...main.querySelectorAll(".thread")].find(node => node.textContent.includes("Laptop task")).click();
  await tick();
  expect(routed.map(([via, method, owner]) => [via, method, owner])).toEqual([["laptop", "thread.history", undefined]]);
});

it("goes through the other gateway when one pairing is away", async () => {
  const { titles, tick, disconnect, main, routed } = await twoPairings({ versions: [7, 5] });
  const bridge = window.webkit.messageHandlers.phone.postMessage;
  const original = bridge.getMockImplementation();
  bridge.mockImplementation(request => request.action === "open" && request.slot === officeId ? new Promise(() => {}) : original(request));
  disconnect(officeId);
  // Its own rows stay while it reconnects, and are not doubled.
  await tick(1000);
  expect(titles()).toEqual(["Office task", "Laptop task", "Studio task"]);
  await tick(90000);
  expect(titles()).toEqual(["Office task", "Laptop task", "Studio task"]);
  const picker = document.querySelector('select[aria-label="Filter by computer"]');
  expect([...picker.options].map(option => option.value)).toContain(officeId);
  routed.length = 0;
  [...main.querySelectorAll(".thread")].find(node => node.textContent.includes("Laptop task")).click();
  await tick();
  expect(routed[0].slice(0, 3)).toEqual(["studio", "thread.history", "laptop"]);
});

// Either connection can drop, stay away or come back at any time. Whatever
// happened, a thread or card is never on screen twice, and everything returns.
const link = fc.oneof(
  fc.record({ drop: fc.constantFrom(ownerId, officeId) }),
  fc.record({ block: fc.constantFrom(ownerId, officeId), blocked: fc.boolean() }),
  fc.record({ view: fc.constantFrom("Threads", "Attention", "Reviews") }),
  fc.record({ filter: fc.nat(3) }),
  fc.record({ wait: fc.constantFrom(10, 900, 4000, 31000, 95000) }),
);
async function replayPairings(steps) {
  const { titles, tick, main, disconnect } = await twoPairings({ todos: 1 });
  const bridge = window.webkit.messageHandlers.phone.postMessage;
  const original = bridge.getMockImplementation();
  const blocked = new Set();
  bridge.mockImplementation(async request => {
    if (request.action === "open" && blocked.has(request.slot)) throw new Error("Unreachable");
    return original(request);
  });
  const once = () => {
    expect(titles()).toEqual([...new Set(titles())]);
    expect(cards()).toEqual([...new Set(cards())]);
  };
  const pick = index => {
    const picker = document.querySelector('select[aria-label="Filter by computer"]');
    picker.value = picker.options[index % picker.options.length].value;
    picker.onchange();
  };
  for (const step of steps) {
    if (step.drop) disconnect(step.drop);
    else if (step.block) blocked[step.blocked ? "add" : "delete"](step.block);
    else if (step.view) tab(step.view);
    else if (step.filter !== undefined) pick(step.filter);
    else await tick(step.wait);
    await tick();
    once();
  }
  blocked.clear();
  await tick(70000);
  tab("Threads");
  pick(0);
  await tick();
  expect(titles()).toEqual(["Office task", "Laptop task", "Studio task"]);
  tab("Attention");
  pick(0);
  await tick(12000);
  expect(cards().sort()).toEqual(["Card on laptop", "Card on office", "Card on studio"]);
  expect(main.textContent).not.toContain("removed access");
}
it("DST: two pairings never show a thread or to-do twice while their connections come and go", async () => {
  await fc.assert(fc.asyncProperty(fc.array(link, { minLength: 1, maxLength: 10, size: "max" }), async steps => {
    try { await replayPairings(steps); }
    finally { resetPage(); }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 3) });
}, Number(process.env.MBT_RUNS ?? 0) > 3 ? 120000 : 20000);

it("does not repeat a paired computer whose build cannot say which one it is", async () => {
  const { titles } = await twoPairings({ legacy: true });
  expect(titles()).toEqual(["Office task", "Laptop task", "Studio task"]);
});

it("names only the computers this phone may see, and points to the gateway for the rest", async () => {
  const { tick } = await remotePhone({ access: [7, undefined], names: ["Same", "Same"] });
  document.body.classList.add("compact");
  document.getElementById("status").click();
  await tick();
  const sheet = document.getElementById("computers-list");
  const names = [...sheet.querySelectorAll("strong")].map(node => node.textContent);
  expect(names).toHaveLength(3);
  expect(new Set(names).size).toBe(3);
  expect(sheet.textContent).toContain("Missing a computer? On Studio, open Settings → Federation → PwrAgent Connect");
});

it("keeps its rows for as long as the resume takes, and resumes without reading them again", async () => {
  const metadata = tuple([tuple("local", "included")], 90, "local");
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const page = vi.fn(() => {
    const summary = tuple("a", undefined, undefined, "Load " + page.mock.calls.length, undefined, 1, undefined, 1)
      .set(17, "codex").set(18, "recent").set(19, false);
    return tuple(3, new Uint8Array(32), tuple(3, 0), undefined, undefined, [tuple("local", summary)]).set(10, metadata);
  });
  const { main, tick } = await phone({ page, followDashboard: follow });
  const node = main.querySelector(".thread");
  follow.mockImplementationOnce(() => {});
  visibility(true);
  await tick(3600000);
  expect(main.querySelector(".thread")).toBe(node);
  visibility(false);
  await tick(1100);
  expect(main.querySelector(".thread")).toBe(node);
  expect(document.getElementById("status").textContent).toContain("catching up");
  follow.mock.calls[1][1].ready();
  await tick();
  expect(page).toHaveBeenCalledTimes(1);
  expect(document.getElementById("status").textContent).toBe("1 computer live");
  expect(main.querySelector(".thread")).toBe(node);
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
  pageMore(main);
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
  const more = () => pageMore(document.getElementById("main"));
  return { follow, row, snapshot, change, more };
}

function pathRestored() {
  window.dispatchEvent(new window.Event("online"));
  window.dispatchEvent(new window.Event("pwragent-network-change"));
}

it.each(["before", "during"])("admits one sibling retry for a disconnect %s interactive sign-in", async when => {
  const { main, detail, tick, opened, disconnect } = await phone({ multiple: true });
  const bridge = window.webkit.messageHandlers.phone.postMessage;
  const original = bridge.getMockImplementation();
  const signing = Promise.withResolvers();
  bridge.mockImplementation(request => {
    if (request.action !== "open") return original(request);
    if (request.interactive === "yes") return signing.promise;
    return Promise.resolve("sign-in");
  });
  main.querySelector("button.thread").click();
  await tick();
  const signIn = [...detail.querySelectorAll("button")].find(button => button.textContent === "Sign in");
  signIn.click();
  await tick();
  const interactive = bridge.mock.calls.find(([request]) => request.interactive === "yes")[0];
  const sibling = interactive.slot === ownerId ? officeId : ownerId;
  bridge.mockImplementation(original);
  if (when === "before") disconnect(sibling);
  visibility(true);
  if (when === "during") disconnect(sibling);
  await tick(2000);
  expect(opened).toHaveLength(2);
  signing.resolve("ready");
  await tick();
  visibility(false);
  await tick();
  expect(opened.slice(2)).toEqual([sibling]);
  await tick(2000);
  expect(opened).toHaveLength(3);
});

it("probes the final handoff after a successful early probe, coalescing a burst", async () => {
  const { probe, tick } = await phone();
  window.dispatchEvent(new window.Event("online"));
  expect(probe).toHaveBeenCalledOnce();
  await tick(300);
  for (let i = 0; i < 20; i++) window.dispatchEvent(new window.Event("pwragent-network-change"));
  await tick(200);
  expect(probe).toHaveBeenCalledTimes(2);
  await tick(1000);
  expect(probe).toHaveBeenCalledTimes(2);
  pathRestored();
  visibility(true);
  await tick(500);
  expect(probe).toHaveBeenCalledTimes(3);
});

it("checks one live gateway after a short return and a burst of path changes without remounting", async () => {
  const { follow, row, snapshot } = dashboardFixture();
  const { main, tick, opened, probe, calls } = await phone({
    followDashboard: follow, page: () => snapshot(0, [row("a", "Work", 1)]),
  });
  const node = main.querySelector(".thread");
  visibility(true);
  pathRestored();
  await tick(4999);
  expect(probe).not.toHaveBeenCalled();
  visibility(false);
  pathRestored();
  pathRestored();
  await tick();
  expect(opened).toEqual([ownerId]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(main.querySelector(".thread")).toBe(node);
  expect(follow).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(1);
});

it("stops background retry on loss during a brief return and resumes the applied cursor once", async () => {
  const { follow, row, snapshot } = dashboardFixture();
  const { tick, opened, disconnect, calls } = await phone({
    followDashboard: follow, page: () => snapshot(0, [row("a", "Work", 1)]),
  });
  visibility(true);
  disconnect(ownerId);
  await tick(3000);
  pathRestored();
  expect(opened).toEqual([ownerId]);
  visibility(false);
  pathRestored();
  await tick(3000);
  expect(opened).toEqual([ownerId, ownerId]);
  expect(follow.mock.calls[1][0]).toEqual(tuple(9n, 0n));
  expect(calls).toHaveLength(1);
});

it("wakes a disconnected dashboard immediately, coalesces retries and leaves refused owners alone", async () => {
  const { tick, opened, disconnect, probe } = await phone({ multiple: true });
  disconnect(officeId);
  disconnect(ownerId, new ReadError(WireErrorCode.ERR_PEER_REVOKED));
  pathRestored();
  pathRestored();
  await tick();
  expect(opened).toEqual([ownerId, officeId, officeId]);
  await tick(30000);
  expect(opened).toHaveLength(3);
  expect(probe).not.toHaveBeenCalled();
});

it("backs off flapping connections until the dashboard has stayed live for ten seconds", async () => {
  const { tick, disconnect, opens } = await phone();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const delays = [750, 1500, 3000, 6000, 12000, 22500, 22500];
  for (const [index, delay] of delays.entries()) {
    disconnect(ownerId);
    await tick(delay - 1);
    expect(opens()).toBe(index + 1);
    await tick(1);
    expect(opens()).toBe(index + 2);
  }
  await tick(10000);
  disconnect(ownerId);
  await tick(750);
  expect(opens()).toBe(delays.length + 2);
});

it("permits one prompt reconnect after a silent handoff without clearing accumulated backoff", async () => {
  const { disconnect, tick, opens, probe } = await phone();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  for (const delay of [750, 1500, 3000, 6000]) {
    disconnect(ownerId);
    await tick(delay);
  }
  expect(opens()).toBe(5);
  pathRestored();
  expect(probe).toHaveBeenCalledOnce();
  await tick(3000);
  disconnect(ownerId);
  await tick(1);
  expect(opens()).toBe(6);
  disconnect(ownerId);
  await tick(9999);
  expect(opens()).toBe(6);
});

function openRecheck() {
  const options = document.getElementById("options");
  expect(options.closest("[hidden], [inert]")).toBeNull();
  options.click();
  const sheet = document.getElementById("filter-sheet");
  expect(sheet.open).toBe(true);
  const button = [...sheet.querySelectorAll("button")].find(item => item.textContent === "Recheck dashboard");
  expect(button).toBeDefined();
  expect(button.closest("[hidden], [inert]")).toBeNull();
  return button;
}

it("returns an open thread to service before a lost lower page of the resumed list arrives", async () => {
  const { follow, row, snapshot, change, more } = dashboardFixture();
  let slow = false;
  const history = vi.fn();
  const { main, tick, detailStatus, disconnect, opens } = await phone({ followDashboard: follow, history, page(_, cursor) {
    if (!cursor) return snapshot(0, [row("a", "Work", 2)], true);
    if (slow) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    return snapshot(0, [row("b", "Other", 1)]);
  } });
  more();
  await tick();
  main.querySelector(".thread").click();
  await tick();
  expect(history).toHaveBeenCalledOnce();
  slow = true;
  follow.mockImplementationOnce((_cursor, feed) => {
    change(1, [row("a", "Changed", 3)], true);
    feed.ready();
  });
  disconnect(ownerId);
  await tick(3500);
  expect(opens()).toBe(2);
  expect(detailStatus.textContent).toContain("Up to date");
  expect(history).toHaveBeenCalledTimes(2);
});

it("lets a fifth computer page while four others wait for their retry timers", async () => {
  const { follow, row, snapshot, more } = dashboardFixture();
  const extra = Array.from({ length: 4 }, (_, i) => ({
    id: computerId(i + 2), label: "Studio " + i, key: "B".repeat(43),
  }));
  const asked = [];
  const { tick } = await phone({ extra, followDashboard: follow, page(_, cursor, id) {
    if (!cursor) return snapshot(0, [row(id, "Head", 2)], true);
    asked.push(id);
    if (asked.length <= 4) throw new ReadError(WireErrorCode.ERR_RATE_LIMITED, undefined, true, 5000);
    return snapshot(0, [row("tail", "Tail", 1)]);
  } });
  more();
  await tick(100);
  expect(new Set(asked).size).toBe(4);
  more();
  await tick(100);
  expect(asked).toHaveLength(5);
  expect(new Set(asked).size).toBe(5);
});

it("settles a failed gateway recheck and allows another during catch-up", async () => {
  const { follow, row, snapshot } = dashboardFixture();
  const page = vi.fn(() => snapshot(0, [row("a", "Work", 1)]));
  const { tick } = await phone({ followDashboard: follow, page });
  page.mockRejectedValueOnce(new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED));
  const check = openRecheck();
  check.click();
  await tick();
  expect(check.disabled).toBe(false);
  check.click();
  await tick();
  expect(page).toHaveBeenCalledTimes(3);
  expect(check.disabled).toBe(false);
});

it("shares one visible Filters recheck until the gateway range is applied or aborted", async () => {
  const { follow, row, snapshot } = dashboardFixture();
  const { tick, calls, main } = await phone({ followDashboard: follow, page: () => snapshot(0, [row("a", "Work", 1)]) });
  const check = openRecheck();
  follow.mockImplementation(() => {});
  check.click();
  expect(check.disabled).toBe(true);
  check.click();
  await tick();
  expect(check.disabled).toBe(true);
  expect(calls).toHaveLength(2);
  follow.mock.calls.at(-1)[1].ready();
  await tick();
  expect(check.disabled).toBe(false);
  check.click();
  document.getElementById("close-filters").click();
  main.querySelector(".thread").click();
  await tick();
  expect(check.disabled).toBe(true);
  visibility(true);
  await tick(5000);
  expect(check.disabled).toBe(false);
});

it("reports one pending transition and settles only after every participating route", async () => {
  await phone();
  const { DashboardRecheck } = await import("../apps/ios/connection-supervisor");
  const lifetime = new AbortController();
  const connected = { state: "Live", load: vi.fn() };
  const offline = { state: "Offline", reconnect: vi.fn() };
  const denied = { state: "Access removed" };
  const action = new DashboardRecheck(lifetime.signal, [connected, offline, denied]);
  const transitions = [];
  const unsubscribe = action.subscribe(value => transitions.push(value));
  const first = action.run();
  expect(action.run()).toBe(first);
  expect(connected.load).toHaveBeenCalledOnce();
  expect(offline.reconnect).toHaveBeenCalledOnce();
  action.settle(offline);
  action.settle(offline);
  expect(action.pending).toBe(true);
  action.settle(connected);
  await first;
  expect(action.pending).toBe(false);
  expect(transitions).toEqual([false, true, false]);
  unsubscribe();
  const second = action.run();
  lifetime.abort();
  await second;
  expect(transitions).toHaveLength(3);
  expect(action.pending).toBe(false);
});

it("allows an explicit recheck after a private reconnect failed during catch-up", async () => {
  const page = vi.fn(result => result);
  const { tick, disconnect } = await phone({ page });
  page.mockRejectedValueOnce(new Error("page unavailable"));
  disconnect(ownerId);
  await tick(1000); // After redial, before the automatic page retry.
  expect(page).toHaveBeenCalledTimes(2);
  const check = openRecheck();
  check.click();
  await tick();
  expect(page).toHaveBeenCalledTimes(3);
  expect(check.disabled).toBe(false);
  await tick(1000);
  expect(page).toHaveBeenCalledTimes(3);
});

it("keeps retry admission within the four dashboard dial slots across a simultaneous wake", async () => {
  const extra = Array.from({ length: 16 }, (_, i) => ({
    id: computerId(i + 2), label: "Host " + i, key: "B".repeat(43),
  }));
  let stall = false;
  const release = Promise.withResolvers();
  const { tick, opened, disconnect } = await phone({ extra, width: 1, page: async result => {
    if (stall) await release.promise;
    return result;
  } });
  stall = true;
  const initial = opened.slice();
  expect(initial).toHaveLength(17);
  for (const id of initial) disconnect(id);
  pathRestored();
  await tick(3000);
  expect(opened).toHaveLength(21);
  release.resolve();
  await tick();
  expect(opened).toHaveLength(34);
  expect(new Set(opened.slice(17))).toEqual(new Set(initial));
});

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

// Another computer can come or go at any point of a read, more than once.
// None of it removes this phone's access, so the list always comes back.
it.each(["the first read", "a rebuild's read", "a rebuild's subscription"])("recovers when computers change during %s", async when => {
  const { follow, row, snapshot } = dashboardFixture();
  const stale = new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
  const refusal = new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
  const old = () => snapshot(0, [row("a", "Remote", 1, "remote")]);
  const page = vi.fn(async () => snapshot(2, [row("b", "Local", 1)]));
  if (when === "the first read") page.mockRejectedValueOnce(stale);
  else page.mockResolvedValueOnce(old());
  if (when === "a rebuild's read") page.mockRejectedValueOnce(stale);
  const { main, tick, opened } = await phone({ page, followDashboard: follow });
  if (when !== "the first read") {
    expect(main.textContent).toContain("Remote");
    // The rebuilt page arrives, but its subscription is refused too.
    if (when === "a rebuild's subscription") follow.mockImplementationOnce((_cursor, listener) => listener.reset(refusal));
    follow.mock.calls[0][1].reset(refusal);
    expect(main.querySelector(".thread")).toBeNull();
  }
  await tick(5000);
  expect(main.textContent).toContain("Local");
  expect(main.textContent).not.toContain("Remote");
  // One stale page is reread on the same connection. A second reconnects.
  expect(opened).toHaveLength(when === "the first read" ? 1 : 2);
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
  // A resumed feed confirms its head before the lower page arrives. An
  // expired feed still waits for a complete replacement.
  expect(main.textContent).toContain(cause === "expiry" ? "Original" : "Updated");
  if (cause === "failure") pending.reject(new Error("offline"));
  else pending.resolve(snapshot(1, [tail]));
  await tick();
  expect(main.querySelectorAll(".thread")[1]).toBe(anchor);
  expect(main.textContent).toContain("Updated");
  if (cause === "failure") {
    await tick(3100);
    expect(follow.mock.calls.at(-1)[0]).toEqual(tuple(9n, 1n));
  }
});

it("keeps an open review on a later page mounted during a stalled repair", async () => {
  const { follow, row, snapshot, change, more } = dashboardFixture();
  const review = tuple("github.com", "org", "repo", 7, "Review on page two", "passing", "open");
  const tail = row("0", "Tail", 1);
  tail.get(2).set(21, [review]);
  const pending = Promise.withResolvers();
  let repair = false;
  const { main, detail, tick } = await phone({ followDashboard: follow, navigation: 4, reviews: [review],
    page(result, cursor, _, key) {
      if (key) return result.set(10, tuple(100));
      if (cursor) return repair ? pending.promise : snapshot(0, [tail]);
      return snapshot(0, [row("a", "Original", 2)], true);
    } });
  more();
  await tick();
  document.querySelector("#tabs [data-tab=Reviews]").click();
  main.querySelector(".review").click();
  await tick();
  const heading = detail.querySelector("h1");
  expect(heading.textContent).toContain("Review on page two");
  repair = true;
  change(1, [row("a", "Updated", 3)], true);
  await tick();
  expect(detail.querySelector("h1")).toBe(heading);
  pending.resolve(snapshot(1, [tail]));
  await tick();
  expect(detail.querySelector("h1")).toBe(heading);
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
  document.querySelector("#tabs [data-tab=Reviews]").click();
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
  pageMore(main);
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
  await tick(5000); // A shorter absence keeps the same live feed.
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
  expect(sendBlocked()).toBe(true);
  expect(readOnly()).toBe(true);
  await tick(500);
  expect(readOnly()).toBe(true);
  expect(document.getElementById("read-only").textContent).toContain("Read only");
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
  expect(document.getElementById("status").textContent).toContain("Office storage unavailable");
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
  expect(type("Fresh reply")).toBe(false);
  expect(calls.map(([, method]) => method)).toEqual(["collection.read", "collection.read", "thread.history"]);
});

it("dates a selected review from the owner, reconciles the list and checks it again after a disconnect", async () => {
  const old = tuple("github.com", "org", "repo", 7, "Repair", "passing", "open");
  const observed = Date.UTC(2026, 11, 19, 0, 15);
  let verifies = 0;
  const { main, detail, tick, disconnect } = await phone({ navigation: 4, reviews: [old], page: (result, _, id, review) => {
    if (review) {
      verifies++;
      expect(review).toEqual(tuple("github.com", "org", "repo", 7));
      result.get(6)[0].set(21, [new Map(old).set(7, "merged").set(13, "github")]);
      result.set(10, tuple(observed));
    }
    return result;
  } });
  document.querySelector("[data-tab=Reviews]").click();
  expect(verifies).toBe(0);
  expect(main.textContent).toContain("Last check unknown");
  main.querySelector(".review").click();
  await tick();
  expect(verifies).toBe(1);
  expect(detail.textContent).toContain("merged");
  expect(detail.textContent).toContain(new Date(observed).toLocaleString());
  document.getElementById("back").click();
  expect(main.querySelector(".review").textContent).toContain("merged");
  main.querySelector(".review").click();
  await tick();
  expect(verifies).toBe(2);
  disconnect(ownerId);
  // The open review keeps what was checked, and says that it is not live.
  expect(detail.textContent).toContain("merged");
  expect(document.getElementById("detail-status").textContent).toContain("Not connected");
  expect(main.textContent).not.toContain(new Date(observed).toLocaleString());
  await tick(2000);
  expect(verifies).toBe(3);
  expect(detail.textContent).toContain("merged");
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
  document.querySelector("[data-tab=Reviews]").click();
  main.querySelector(".review").click();
  await tick();
  merged = true;
  invalidate();
  await tick(650);
  // It stays open, and shows the merge.
  expect(document.getElementById("detail").hidden).toBe(false);
  expect(document.getElementById("detail-main").textContent).toContain("merged");
  document.getElementById("back").click();
  expect(main.textContent).not.toContain("open");
  expect(main.textContent).toContain("merged");
});

it.each(["during", "after"])("shows live failing checks arriving %s verification even on an open review", async timing => {
  const gate = Promise.withResolvers();
  const pr = tuple("github.com", "org", "repo", 6, "Fix", "pending", "open");
  let checks = "pending";
  const { main, tick, invalidate } = await phone({ navigation: 4, width: 1,
    page: async (page, _, id, key) => {
      if (key) await gate.promise;
      page.get(6)[0].set(21, [new Map(pr).set(6, key && checks === "pending" ? "passing" : checks)]);
      if (key) page.set(10, tuple(100));
      return page;
    } });
  document.querySelector("[data-tab=Reviews]").click();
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
  if (timing === "during") {
    // The review that is open checks again, and shows what it finds.
    expect(document.getElementById("detail-main").textContent).toContain("failing");
    document.getElementById("back").click();
  }
  expect(document.getElementById("title").textContent).toBe("Reviews");
  expect(main.querySelector(".review").textContent).toContain("failing");
  [...document.querySelectorAll("#filters button")].find(node => node.textContent === "Needs action").click();
  expect(main.querySelector(".review").textContent).toContain("failing");
});

it("keeps a verified head through failures, older observations and superseded checks", async () => {
  const pr = tuple("gitlab.com", "group", "repo", 1, "Repair", "passing", "open");
  const gate = Promise.withResolvers();
  let request = 0;
  const { main, detail, detailStatus, tick } = await phone({ navigation: 4, reviews: [pr],
    page: async (result, _, id, key) => {
      if (!key) return result;
      const step = ++request;
      if (step === 1) await gate.promise;
      const current = step === 2;
      result.get(6)[0].set(21, [new Map(pr).set(12, current ? "new-sha" : "old-sha").set(13, "gitlab")]);
      return step === 3 ? result : result.set(10, tuple(step === 4 ? 100 : step === 1 ? 300 : 200));
    } });
  document.querySelector("[data-tab=Reviews]").click();
  main.querySelector(".review").click();
  document.getElementById("back").click();
  main.querySelector(".review").click();
  await tick();
  gate.resolve();
  await tick();
  for (const label of ["Check now", "Try again"]) {
    expect(detail.textContent).toContain("new-sha");
    [...detail.querySelectorAll("button")].find(b => b.textContent === label).click();
    await tick();
    expect(detailStatus.textContent).toContain("Couldn’t verify");
  }
  expect(detail.textContent).toContain("new-sha");
  expect(detail.textContent).not.toContain("old-sha");
});

it("removes detached review details on an owner refusal", async () => {
  const { main, detail, tick } = await phone({ navigation: 4, width: 1, reviews: [tuple("github.com", "org", "repo", 5, "Gone")],
    page: (page, _, id, review) => {
      if (review) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
      return page;
    } });
  document.querySelector("[data-tab=Reviews]").click();
  main.querySelector(".review").click();
  await tick();
  expect(detail.textContent).not.toContain("Gone");
  expect(document.getElementById("detail").hidden).toBe(true);
  expect(document.getElementById("title").textContent).toBe("Reviews");
});

it.each([2, 3])("describes a delayed and failed v%i read as an owner snapshot", async navigation => {
  const gate = Promise.withResolvers();
  let reads = 0;
  const { main, detail, detailStatus, tick } = await phone({ navigation, width: 1,
    reviews: [tuple("github.com", "org", "repo", 5, "Review 5")],
    page: result => ++reads === 1 ? result : gate.promise });
  document.querySelector("[data-tab=Reviews]").click();
  main.querySelector(".review").click();
  await tick();
  const pending = detailStatus.textContent;
  gate.reject(new Error("offline"));
  await tick();
  expect(pending).toContain("Reading saved review");
  expect(detailStatus.textContent).toContain("Couldn’t read saved review");
  expect(detail.textContent).toContain("Last check unknown");
  expect(detail.textContent).not.toContain("Try again");
});

it("leaves older owners unverified without using the screen clock", async () => {
  const { main, detail, detailStatus, tick } = await phone({ reviews: [tuple("github.com", "org", "repo", 5, "Review 5")] });
  document.querySelector("[data-tab=Reviews]").click();
  main.querySelector(".review").click();
  await tick();
  expect(detail.textContent).toContain("Last check unknown");
  expect(detailStatus.textContent).not.toContain("Snapshot");
});

it("keeps focused reviews attached across overlapping pages and live invalidations", async () => {
  const { main, tick, invalidate } = await phone({ page: page => {
    for (const row of page.get(6)) {
      const number = Number(row.get(1)) + 1;
      row.set(21, [tuple("github.com", "org", "repo", number, "Fix " + number)]);
    }
    return page;
  } });
  document.querySelector("[data-tab=Reviews]").click();
  const first = main.querySelector(".review");
  first.focus();
  let added = 0;
  const observer = new window.MutationObserver(records => {
    for (const record of records) added += Array.from(record.addedNodes).filter(node => node.className === "review").length;
  });
  observer.observe(main, { childList: true });
  pageMore(main);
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
  const { main, detail, tick, invalidate, calls } = await phone({ page: page => {
    const row = page.get(6)[updated && change === "thread" ? 1 : 0];
    const pr = tuple("github.com", "org", "repo", 7, "Repair");
    pr.set(12, updated && change === "head" ? "new-sha" : "old-sha");
    row.set(21, [pr]);
    return page;
  } });
  document.querySelector("[data-tab=Reviews]").click();
  updated = true;
  invalidate();
  await tick(650);
  main.querySelector(".review").click();
  await tick();
  expect(detail.textContent).toContain(change === "head" ? "new-sha" : "old-sha");
  detail.querySelector(".notice").click();
  await tick();
  expect(calls.at(-1)).toEqual([ownerId, "thread.history", change === "thread" ? "1" : "0", "codex"]);
});

it.each(["attached", "moved"])("returns from a linked thread only to the original current review (%s)", async outcome => {
  const pr = tuple("github.com", "org", "repo", 7, "Repair", "passing", "open");
  let updated = false, exact = 0;
  const { main, detail, tick, invalidate } = await phone({ navigation: 4, page: async (page, _, id, review) => {
    const target = updated && outcome === "moved" ? 1 : 0;
    page.get(6)[target].set(21, [new Map(pr).set(12, updated ? "new-sha" : "old-sha")]);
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
  expect(detail.textContent).toContain("old-sha");
  detail.scrollTop = 140;
  detail.querySelector(".notice").click();
  await tick();
  const back = document.getElementById("back");
  expect(back.textContent).toContain("Review #7");
  // Live update arrives on the still-mounted dashboard while inside the thread.
  updated = true;
  invalidate();
  await tick(650);
  back.click();
  await tick();
  if (outcome === "moved") {
    expect(exact).toBe(1);
    expect(detail.querySelector(".facts")).toBeNull();
    expect(main.querySelector(".review")).toBeTruthy();
    return;
  }
  expect(exact).toBe(2);
  expect(detail.textContent).toContain("new-sha");
  expect(document.activeElement).toBe(detail.querySelector(".notice"));
  expect(detail.scrollTop).toBe(140);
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
  document.querySelector("[data-tab=Reviews]").click();
  main.querySelector(".review").click();
  document.querySelector("[data-tab=Attention]").click();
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
  const { main, detail, tick } = await phone({ reviews: [pr] });
  document.querySelector("[data-tab=Reviews]").click();
  expect(main.querySelectorAll(".review")).toHaveLength(1);
  main.querySelector(".review").click();
  await tick();
  expect(detail.textContent).toContain("failing");
  expect(detail.textContent).toContain("still running");
  expect(detail.textContent).toContain("checks failed");
  expect(detail.textContent).toContain("0 files");
  expect(detail.textContent).toContain("0123456789");
  expect(detail.textContent).not.toContain("0 commits");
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
    reply: id => ownerAnswer(id, ownerId, outcome === "manual" ? "uncertain" : outcome),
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
  pageMore(main);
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
  pageMore(main);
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
  pageMore(main);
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
  expect(main.textContent).toContain("old4");
  expect(main.textContent).not.toContain("new0");
  // Automatic backoff retries the failed refresh without a manual button.
  fail = false;
  await tick(1100);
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
  pageMore(main);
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

it("retries a dropped page automatically with backoff without touching a sibling or losing an in-flight change", async () => {
  const gate = Promise.withResolvers();
  let tries = 0;
  const { main, tick, calls, reads, invalidate } = await phone({ multiple: true, async page(result, cursor, id) {
    if (id === ownerId && cursor && ++tries === 1) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    if (id === ownerId && cursor) await gate.promise;
    if (id === officeId) result.delete(7);
    return result;
  } });
  const other = main.querySelectorAll(".thread")[1];
  other.focus();
  pageMore(main);
  await tick();
  expect(document.getElementById("status").textContent).toBe("2 computers live");
  expect(main.querySelector(".recovery")).toBeNull();
  // Exponential backoff automatically retries the dropped page after 1000ms.
  await tick(1000);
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
    const { main, tick, calls, opens } = await phone({ multiple: true, page(result, cursor, id) {
      if (id === ownerId) result.delete(7);
      if (id === officeId && cursor) throw new ReadError(code);
      return result;
    } });
    pageMore(main);
    await tick(35000);
    expect(main.querySelectorAll(".thread")).toHaveLength(1);
    expect(document.getElementById("status").textContent).toContain("1 of 2 computers · Office removed access ›");
    expect(calls).toHaveLength(3);
    expect(opens()).toBe(2);
  });

it("reconnects a dropped owner immediately from Filters and retains the selected filter", async () => {
  const { main, tick, disconnect, opens } = await phone({ multiple: true });
  const select = document.querySelector("#filters select");
  select.value = officeId;
  select.dispatchEvent(new window.Event("change"));
  disconnect(officeId);
  expect(document.getElementById("status").textContent).toContain("Office offline");
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
  openRecheck().click();
  await tick();
  expect(opens()).toBe(3);
  await tick(5000);
  expect(document.querySelector("#filters select")).toBe(select);
  expect(select.value).toBe(officeId);
  expect(opens()).toBe(3);
  expect(main.querySelectorAll(".thread")).toHaveLength(1);
});

it("keeps pages on a read-only downgrade and stops retrying below read access", async () => {
  const { main, tick, downgrade, opens, reads } = await phone();
  pageMore(main);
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
  const { main, tick, invalidate, calls } = await phone({ multiple: true, extra, page(result, cursor, id) {
    if (id === computerId(7)) result.delete(7);
    return result;
  } });
  pageMore(main);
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

it("refreshes age in place without a network read, and at once on return", async () => {
  const { main, reads, tick } = await phone({ updated: Date.now() });
  const row = main.querySelector(".thread");
  row.focus();
  expect(row.textContent).toContain("Now");
  await tick(120000);
  expect(row.textContent).toContain("2m");
  expect(document.activeElement).toBe(row);
  expect(reads).toHaveLength(1);
  visibility(true);
  vi.setSystemTime(Date.now() + 3600000);
  visibility(false);
  expect(row.textContent).toContain("1h");
  expect(main.querySelector(".thread")).toBe(row);
});

it("appends a live answer without reloading history or replacing its existing nodes", async () => {
  const { main, detail, tick, reads, push } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const previous = detail.querySelector("article");
  const count = reads.length;
  expect(push(answer("new", "λ", true), answer("new", "😀", false))).toBe(true);
  await tick(1000);
  expect(detail.querySelector("article")).toBe(previous);
  expect(detail.lastElementChild.textContent).toContain("λ😀");
  expect(reads).toHaveLength(count);
});

const selectTab = name => {
  if (name === "Settings") {
    document.getElementById("projects").click();
    document.getElementById("settings").click();
  } else document.querySelector('[data-tab="' + name + '"]').click();
};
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

it("keeps disconnected rows through a stalled reconnect of any length, and never sends", async () => {
  let seen = 0;
  const { main, tick, disconnect, calls } = await phone({ multiple: true, page: (result, _, id) => {
    if (id === officeId && seen++) return new Promise(() => {});
    return result;
  } });
  disconnect(officeId);
  disconnect(ownerId);
  await tick(600000);
  expect(main.querySelectorAll(".thread")).toHaveLength(2);
  expect(document.getElementById("status").textContent).toContain("Office");
  expect(calls.filter(([, method]) => method === "command.dispatch")).toHaveLength(0);
});

it("keeps every owner's rows across background cycles while reads and handshakes stall", async () => {
  let count = 0;
  const extra = [2, 3, 4, 5].map(i => ({ id: computerId(i), key: String(i).repeat(43), label: "Team " + i }));
  const { main, tick } = await phone({ extra, width: 1, page: result => ++count <= 5 ? result : new Promise(() => {}) });
  const rows = [...main.querySelectorAll(".thread")];
  expect(rows).toHaveLength(5);
  for (const ms of [1000, 60000, 90000]) {
    visibility(true);
    await tick(ms);
    visibility(false);
    await tick(ms);
    expect([...main.querySelectorAll(".thread")]).toEqual(rows);
  }
});

it("does not count a reconnected owner as live until the retained range is confirmed", async () => {
  let count = 0;
  const { tick, disconnect } = await phone({ page: result => ++count === 1 ? result : new Promise(() => {}) });
  disconnect(ownerId);
  await tick(2100);
  expect(document.getElementById("status").textContent).toContain("catching up");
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

it("lets a person go on looking through older threads when a short result cannot be scrolled", async () => {
  const { main, tick, reads } = await phone({ width: 1, page(result, cursor) {
    result.get(6)[0].set(1, "row-" + cursor).set(4, cursor === 25 ? "Needle" : "Hay " + cursor);
    return result;
  } });
  Object.defineProperties(main, {
    clientHeight: { value: 600 },
    scrollHeight: { get: () => main.querySelectorAll(".thread").length * 60 },
  });
  const query = document.getElementById("query");
  query.value = "Needle";
  query.dispatchEvent(new window.Event("input", { bubbles: true }));
  const on = () => [...main.querySelectorAll("button")].find(node => node.textContent.startsWith("Look"));
  await tick(20_000);
  const before = reads.length;
  // The list stops looking by itself, but it does not end there.
  expect([before < 20, on().textContent, on().disabled]).toEqual([true, "Look through older threads", false]);
  for (let i = 0; i < 4 && !main.querySelector(".thread"); i++) {
    on().click();
    await tick(20_000);
  }
  expect(main.querySelector(".thread").textContent).toContain("Needle");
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

it("browses loaded projects and searches each lens without losing rows or making a request", async () => {
  const { main, calls } = await phone({ page: page => {
    for (const row of page.get(6)) row.set(20, row.get(1) === "1" ? "Map" : "Clock");
    return page;
  } });
  const count = calls.length;
  const rows = () => [...main.querySelectorAll(".thread")];
  const projects = document.getElementById("projects");
  expect(projects).not.toBeNull();
  projects.click();
  const choices = [...document.querySelectorAll("#project-list button")];
  expect(choices).toHaveLength(2);
  choices.find(b => b.textContent.includes("Clock")).click();
  expect(rows()).toHaveLength(2);
  document.getElementById("search").click();
  const query = document.getElementById("query");
  query.value = "Thread 2";
  query.dispatchEvent(new window.Event("input"));
  expect(rows()).toHaveLength(1);
  expect(rows()[0].textContent).toContain("Thread 2");
  selectTab("Attention");
  expect(rows()).toHaveLength(3);
  selectTab("Threads");
  expect(rows()).toHaveLength(1);
  expect(query.value).toBe("Thread 2");
  document.getElementById("clear-view").click();
  expect(rows()).toHaveLength(3);
  expect(calls).toHaveLength(count);
});

it("cancels interrupted edge pulls without changing the lens, route or selection", async () => {
  const { main, calls, downgrade } = await phone({ page: page => {
    for (const row of page.get(6)) row.set(20, "Secret project");
    return page;
  } });
  const count = calls.length;
  const first = main.querySelector(".thread");
  const drawer = document.getElementById("drawer");
  const point = (type, x, y, id = 1) => main.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }),
    { clientX: x, clientY: y, pointerId: id, isPrimary: id === 1, button: 0 }));
  for (const interruption of ["pointercancel", "visibilitychange", "blur", "resize", "second touch", "vertical", "reverse"]) {
    point("pointerdown", 5, 180);
    if (interruption === "vertical") point("pointermove", 7, 230);
    point("pointermove", 250, 190);
    expect(drawer.open).toBe(interruption !== "vertical");
    if (interruption === "second touch") point("pointerdown", 12, 34, 2);
    else if (interruption === "reverse") point("pointermove", 9, 190);
    else if (interruption === "visibilitychange") document.dispatchEvent(new window.Event(interruption));
    else window.dispatchEvent(new window.Event(interruption));
    point("pointerup", interruption === "reverse" ? 9 : 250, 190);
    expect(drawer.open).toBe(false);
    expect(main.querySelector(".thread")).toBe(first);
    expect(document.getElementById("clear-view").hidden).toBe(true);
    expect(calls).toHaveLength(count);
  }
  point("pointerdown", 5, 180);
  point("pointermove", 260, 180);
  point("pointerup", 260, 180);
  expect(drawer.textContent).toContain("Secret project");
  downgrade(0);
  expect(drawer.textContent).not.toContain("Secret project");
});

function searchFor(value) {
  const query = document.getElementById("query");
  query.value = value;
  query.dispatchEvent(new window.Event("input"));
}

it("searches the displayed review, excluding sibling reviews and superseded titles", async () => {
  const catalog = tuple("github.com", "org", "catalog", 7, "First title", "pending", "open");
  const checkout = tuple("github.com", "org", "checkout", 8, "Second title", "passing", "open");
  const { main, tick } = await phone({ width: 1, navigation: 4, reviews: [catalog, checkout],
    page: (page, _, id, review) => {
      if (review) {
        page.get(6)[0].set(21, [new Map(catalog).set(5, "Verified title"), checkout]);
        page.set(10, tuple(100));
      }
      return page;
    } });
  selectTab("Reviews");
  const results = () => [...main.querySelectorAll(".review .row-title")].map(row => row.textContent);
  document.getElementById("search").click();
  searchFor("CATALOG");
  expect(results()).toEqual(["First title"]);
  main.querySelector(".review").click();
  await tick();
  document.getElementById("back").click();
  document.getElementById("search").click();
  searchFor("Verified");
  expect(results()).toEqual(["Verified title"]);
  searchFor("First title");
  expect(results()).toEqual([]);
  searchFor("8");
  expect(results()).toEqual(["Second title"]);
});

it.each(["present", "removed"])("keeps a selected project and its rows through an absence until complete inventory (%s)", async outcome => {
  const replacement = Promise.withResolvers();
  let reload = false;
  const { main, tick } = await phone({ page: async page => {
    if (reload) await replacement.promise;
    page.delete(7);
    for (const row of page.get(6)) {
      const selected = row.get(1) === "0" && (!reload || outcome === "present");
      row.set(20, selected ? "Clock" : "Map");
    }
    return page;
  } });
  const visible = () => [...main.querySelectorAll(".thread .row-title")].map(row => row.textContent);
  document.getElementById("projects").click();
  document.querySelector('[data-project="Clock"]').click();
  expect(visible()).toEqual(["Thread 0"]);
  visibility(true);
  await tick(90001);
  reload = true;
  visibility(false);
  await tick();
  expect(visible()).toEqual(["Thread 0"]);
  expect(document.getElementById("clear-view").textContent).toContain("Clock");
  replacement.resolve();
  await tick();
  expect(visible()).toEqual(outcome === "present" ? ["Thread 0"] : ["Thread 0", "Thread 1", "Thread 2"]);
  expect(document.getElementById("clear-view").hidden).toBe(outcome === "removed");
});

it("makes a rejected incoming pairing link visible over a live dashboard", async () => {
  const { main } = await phone();
  const status = document.getElementById("status");
  expect(status.classList.contains("live")).toBe(true);
  await window.pairPhone("pwragent-mobile://pair?expired");
  expect(status.textContent).toContain("expired");
  expect(status.classList.contains("live")).toBe(false);
  expect(main.querySelector(".thread")).toBeTruthy();
});

function pointer(main, type, x, time) {
  const event = new window.Event(type, { bubbles: true });
  Object.defineProperty(event, "timeStamp", { value: time });
  main.dispatchEvent(Object.assign(event, { clientX: x, clientY: 160, isPrimary: true, pointerId: 1, button: 0 }));
}

it("never advertises cancellation for a short pull that opens the drawer", async () => {
  const { main } = await phone();
  for (const [duration, opens] of [[400, false], [100, true]]) {
    pointer(main, "pointerdown", 5, 0);
    pointer(main, "pointermove", 65, duration);
    const cancel = document.getElementById("project-title").textContent === "Release to cancel";
    pointer(main, "pointerup", 65, duration + 1);
    expect(document.getElementById("drawer").open).toBe(opens);
    expect(cancel).toBe(!opens);
  }
});

it.each(["Threads", "Reviews"])("resets expanded Search while retaining the %s query on return", async tab => {
  const { main, tick } = await phone({ reviews: [tuple("github.com", "org", "repo", 5, "Thread 0")] });
  selectTab(tab);
  const search = document.getElementById("search");
  search.click();
  searchFor("Thread 0");
  main.querySelector(".thread, .review").click();
  await tick();
  document.getElementById("back").click();
  await tick();
  expect(document.getElementById("searchbar").hidden).toBe(true);
  expect(search.getAttribute("aria-pressed")).toBe("false");
  expect(document.getElementById("query").value).toBe("Thread 0");
});

it.each(["Attention", "Reviews"])("returns from recreated Settings to %s", async lens => {
  const { detailTitle, tick } = await phone();
  selectTab(lens);
  selectTab("Settings");
  visibility(true);
  visibility(false);
  await tick();
  if (lens === "Reviews") {
    await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
      id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "oauth",
      team: "team.cloudflareaccess.com", host: "test.example.com", expires: String(Date.now() + 60000),
    }));
    expect(detailTitle.textContent).toBe("Pair computer");
    document.getElementById("back").click();
    await tick();
    expect(document.getElementById("title").textContent).toBe(lens);
    selectTab("Settings");
    expect(detailTitle.textContent).toBe("Settings");
    const detailPane = document.getElementById("detail");
    pointer(detailPane, "pointerdown", 5, 0);
    pointer(detailPane, "pointermove", 210, 80);
    pointer(detailPane, "pointerup", 210, 90);
  } else document.getElementById("back").click();
  expect(document.getElementById("detail").hidden).toBe(true);
  expect(document.getElementById("title").textContent).toBe(lens);
});

it("keeps status text on screen as a pill below 190pt, arms on 450ms hold, and shows exact drawer copy", async () => {
  const { main, tick } = await phone({ page: page => {
    page.delete(7);
    for (const row of page.get(6)) row.set(20, row.get(1) === "0" ? "Mobile" : "Desktop");
    return page;
  } });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 375 });
  const heading = document.getElementById("project-title");
  const list = document.getElementById("project-list");
  vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 48, bottom: 600, left: 0, right: 293, width: 293, height: 552 });
  document.elementFromPoint = (_x, y) => y >= 48 && y < 96 ? list.querySelector('[data-project="Desktop"]') : null;

  // Below 190pt visible: floating pill with hidden-width padding.
  pointer(main, "pointerdown", 5, 0);
  pointer(main, "pointermove", 65, 400);
  expect(heading.textContent).toBe("Release to cancel");
  expect(heading.classList.contains("pill")).toBe(true);
  expect(parseFloat(heading.style.getPropertyValue("--hidden-w"))).toBeGreaterThan(150);

  // Past open line (0.3W = 88pt), still < 190pt visible: pill says "Release to keep projects open".
  pointer(main, "pointermove", 105, 500);
  expect(heading.textContent).toBe("Release to keep projects open");
  expect(heading.classList.contains("pill")).toBe(true);

  // Past 190pt visible (dx = 150 => visible = 250pt): inline padded heading, no pill.
  pointer(main, "pointermove", 155, 600);
  expect(heading.textContent).toBe("Release to keep projects open");
  expect(heading.classList.contains("pill")).toBe(false);

  // Hold 450ms at the same Y above any project row to arm without sliding vertically.
  const holdMove = new window.Event("pointermove", { bubbles: true });
  Object.defineProperty(holdMove, "timeStamp", { value: 700 });
  main.dispatchEvent(Object.assign(holdMove, { clientX: 165, clientY: 160, isPrimary: true, pointerId: 1, button: 0 }));
  expect(heading.textContent).toBe("Release to keep projects open");
  await tick(450);
  expect(heading.textContent).toBe("Slide up or down to pick a project");

  // Slide down onto "Desktop": includes project name.
  const pickMove = new window.Event("pointermove", { bubbles: true });
  Object.defineProperty(pickMove, "timeStamp", { value: 760 });
  main.dispatchEvent(Object.assign(pickMove, { clientX: 165, clientY: 60, isPrimary: true, pointerId: 1, button: 0 }));
  expect(heading.textContent).toBe("Release to browse Desktop");

  // Drawer project counts are plain numbers without the word "loaded".
  expect(list.textContent).not.toContain("loaded");
  expect(list.querySelector('[data-project="Desktop"] small').textContent).toBe("2");
  expect(list.querySelector('[data-project="Mobile"] small').textContent).toBe("1");

  pointer(main, "pointerup", 165, 780);
  expect(document.getElementById("clear-view").textContent).toContain("Desktop");
});

it("formats coverage button copy, summarizes multiple offline computers, opens a Done-only sheet, and dims offline rows", async () => {
  const extra = [
    { id: computerId(3), key: "C".repeat(43), label: "Build Box" },
    { id: computerId(4), key: "D".repeat(43), label: "Lab" },
    { id: computerId(5), key: "E".repeat(43), label: "Desk" },
  ];
  const down = new Set();
  const { main, tick, disconnect } = await phone({ multiple: true, extra, width: 1 });
  const impl = openViewer.getMockImplementation();
  openViewer.mockImplementation(async (host, ...rest) => {
    if (down.has(host.id)) throw new Error("offline");
    return impl(host, ...rest);
  });
  const status = document.getElementById("status");
  expect(status.tagName).toBe("BUTTON");
  expect(status.classList.contains("live")).toBe(true);

  down.add(computerId(3));
  disconnect(computerId(3));
  await tick(12 * 60_000);
  expect(status.classList.contains("live")).toBe(false);
  expect(status.textContent).toBe("4 of 5 computers · Build Box offline 12m ›");

  // Re-open with Build Box offline briefly (< 90s) to check dimmed row + warning host name.
  down.delete(computerId(3));
  await tick(30_000);
  expect(status.classList.contains("live")).toBe(true);
  down.add(computerId(3));
  disconnect(computerId(3));
  const offlineRow = [...main.querySelectorAll(".thread")].find(r => r.textContent.includes("Build Box"));
  expect(offlineRow.classList.contains("offline")).toBe(true);
  expect(offlineRow.querySelector(".row-host.warn")?.textContent).toBe("Build Box");

  // Second computer offline summarizes instead of running off the line.
  down.add(computerId(4));
  disconnect(computerId(4));
  expect(status.textContent).toBe("3 of 5 computers · 2 offline ›");

  // Clicking the coverage button opens the Computers sheet with only a Done button.
  status.click();
  const sheet = document.getElementById("computers-sheet");
  expect(sheet.open).toBe(true);
  expect([...sheet.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Done"]);
  expect(sheet.textContent).toContain("Build Box");
  expect(sheet.textContent).toContain("Lab");
  document.getElementById("close-computers").click();
  expect(sheet.open).toBe(false);
});

it("includes the active query in the Search button accessible label", async () => {
  await phone();
  const search = document.getElementById("search");
  expect(search.getAttribute("aria-label")).toBeNull();
  search.click();
  searchFor("gateway");
  expect(search.getAttribute("aria-label")).toBe("Search, gateway");
  document.getElementById("clear-view").click();
  expect(search.getAttribute("aria-label")).toBeNull();
});

it("moves initial focus to dialog container (not Done button) and dismisses bottom sheets via swipe-down", async () => {
  await phone();
  const filters = document.getElementById("filter-sheet");
  document.getElementById("options").click();
  expect(filters.open).toBe(true);
  expect(document.activeElement).toBe(filters);
  expect(document.activeElement).not.toBe(document.getElementById("close-filters"));

  vi.spyOn(filters, "getBoundingClientRect").mockReturnValue({ top: 300, bottom: 700, left: 0, right: 390, width: 390, height: 400 });
  const down = new window.Event("pointerdown", { bubbles: true });
  Object.defineProperty(down, "timeStamp", { value: 0 });
  filters.dispatchEvent(Object.assign(down, { clientX: 180, clientY: 320, isPrimary: true, pointerId: 2, button: 0 }));
  const move = new window.Event("pointermove", { bubbles: true });
  Object.defineProperty(move, "timeStamp", { value: 80 });
  window.dispatchEvent(Object.assign(move, { clientX: 180, clientY: 420, isPrimary: true, pointerId: 2, button: 0 }));
  const up = new window.Event("pointerup", { bubbles: true });
  Object.defineProperty(up, "timeStamp", { value: 90 });
  window.dispatchEvent(Object.assign(up, { clientX: 180, clientY: 420, isPrimary: true, pointerId: 2, button: 0 }));
  expect(filters.open).toBe(false);
});

it("renders GFM tables, blockquotes, horizontal rules, strikethrough, task lists, nested lists, and code labels", async () => {
  const markdownReply = [
    "| Measurement | Before | After |",
    "|---|---:|---:|",
    "| Earlier Codex entries, 320 turns | 299 | 20 |",
    "| Pipe in code `a | b` | ~~3.67 MB~~ | **0.52 MB** |",
    "",
    "> Verification passed.",
    "> - [x] Build green",
    "> - [ ] Ship release",
    "",
    "---",
    "",
    "- Parent item",
    "  - Nested child",
    "",
    "```ts",
    "const ok = true;",
    "```",
  ].join("\n");
  const { main, tick } = await phone({
    history: (_cursor, _limit, rows) => {
      rows.splice(0, rows.length, tuple("m1", "assistant", markdownReply, "message", 0));
    },
  });
  main.querySelector(".thread").click();
  await tick();
  const detail = document.getElementById("detail-main");
  const tableWrap = detail.querySelector(".md-table");
  expect(tableWrap).not.toBeNull();
  const headers = [...tableWrap.querySelectorAll("th")];
  expect(headers.map(h => h.textContent)).toEqual(["Measurement", "Before", "After"]);
  expect(headers[1].className).toBe("align-right");
  expect(headers[2].className).toBe("align-right");
  const bodyRows = [...tableWrap.querySelectorAll("tbody tr")];
  expect(bodyRows).toHaveLength(2);
  expect(bodyRows[1].querySelector("code")?.textContent).toBe("a | b");
  expect(bodyRows[1].querySelector("del")?.textContent).toBe("3.67 MB");
  expect(bodyRows[1].querySelector("strong")?.textContent).toBe("0.52 MB");
  expect(detail.querySelector("blockquote")).not.toBeNull();
  expect(detail.querySelectorAll(".task-item")).toHaveLength(2);
  expect(detail.querySelector(".task-item.checked")).not.toBeNull();
  expect(detail.querySelector("hr")).not.toBeNull();
  expect(detail.querySelector("ul ul li")?.textContent).toBe("Nested child");
  expect(detail.querySelector(".md-code-lang")?.textContent).toBe("ts");
});

it("creates a new thread from the dock and Projects drawer and renders actionable to-do cards on v5 owners", async () => {
  const { todoRevision } = await import("../packages/federation/relay/viewer");
  const dispatches = [];
  const promptHash = new Uint8Array(32).fill(9);
  const { main, tick } = await phone({
    page: page => {
      page.delete(7);
      for (const row of page.get(6)) row.set(20, "PwrAgnt");
      return page;
    },
    configureViewer: viewer => {
      Object.defineProperty(viewer, "navigation", { value: 5 });
      Object.defineProperty(viewer, "todos", { value: 1 });
      Object.defineProperty(viewer, "scopes", { value: 15 });
      const origRead = viewer.read;
      viewer.read = vi.fn(async (method, params) => {
        if (method === "collection.read" && params.get(1) === 2) {
          return tuple(3, new Uint8Array(32), tuple(1n, 1n), new Uint8Array(32), new Uint8Array(16), [
            tuple("scratch", "Scratch", "scratch"),
            tuple("dir:pwragnt", "PwrAgnt", "project"),
          ], undefined, undefined, undefined, tuple([tuple("codex", "Codex", "gpt-5.4")], "codex"));
        }
        if (method === "collection.read" && params.get(1) === 11) {
          return tuple(3, new Uint8Array(32), tuple(1n, 1n), new Uint8Array(32), new Uint8Array(16), [
            tuple("todo-merge", "codex", "0", "Thread 0", "PwrAgnt", "Merge PR #5689", "CI green", "merge", 1000n,
              undefined, undefined, tuple("merge_pull_request", "Squash & merge", "pwrdrvr/PwrAgent #5689", "squash"),
              [tuple("step-1", "Check changelog", false)]),
            tuple("todo-start", "codex", "0", "Thread 0", "PwrAgnt", "Run elevated audit", undefined, "handoff", 1100n,
              undefined, undefined, tuple("start_thread", "Start thread", undefined, undefined, "Audit system",
                promptHash, "codex", "Audit thread", "full-access")),
          ]);
        }
        if (method === "command.dispatch") {
          const tag = params.get(1);
          dispatches.push({ tag, params });
          if (tag === "thread.create") {
            return tuple(params.get(3), params.get(2), params.get(5), "completed", 1, 2, 3, undefined,
              tuple("created-42", "codex", "default"), "completed", tag, params.get(6), tuple(1n, 0n));
          }
          if (tag === "todo.action" || tag === "todo.resolve" || tag === "todo.check") {
            return tuple(params.get(3), params.get(2), params.get(5), "completed", 1, 2, 3, undefined,
              tuple(todoRevision(tag === "todo.check" ? 1001 : 1002)), "completed", tag, params.get(6), tuple(1n, 0n));
          }
        }
        return origRead(method, params);
      });
    },
  });
  await tick();

  // New button is visible in the dock and Projects drawer has per-project "+" creation.
  const newBtn = document.getElementById("new-thread");
  expect(newBtn.hidden).toBe(false);
  document.getElementById("projects").click();
  const projectAdd = document.querySelector(".project-new");
  expect(projectAdd).not.toBeNull();
  projectAdd.click();
  await tick();
  const sheet = document.getElementById("new-thread-sheet");
  expect(sheet.open).toBe(true);
  const projectSelect = sheet.querySelector('select[aria-label="Project"]');
  expect(projectSelect.value).toBe("dir:pwragnt");
  sheet.querySelector("button.start").click();
  await tick();
  expect(dispatches.some(d => d.tag === "thread.create")).toBe(true);
  expect(sheet.open).toBe(false);
  expect(document.getElementById("detail").hidden).toBe(false);

  // Return to Attention and verify To-do cards render with confirmation for Merge PR and Full Access start_thread.
  document.getElementById("back").click();
  await tick();
  selectTab("Attention");
  await tick();
  const cards = [...main.querySelectorAll(".todo-card")];
  expect(cards).toHaveLength(2);
  // Even an ordinary step blocks a merge. The list still returns v1000
  // when the step receipt advances the card to v1001.
  expect(cards[0].querySelector("button.primary").disabled).toBe(true);
  cards[0].querySelector(".todo-step").click();
  await tick();
  expect(dispatches.filter(d => d.tag === "todo.check")).toHaveLength(1);
  const mergeCard = main.querySelector(".todo-card");
  mergeCard.querySelector("button.primary").click();
  expect(mergeCard.querySelector(".todo-confirm").hidden).toBe(false);
  expect(dispatches.some(d => d.tag === "todo.action")).toBe(false);
  mergeCard.querySelector(".todo-confirm button.primary").click();
  await tick();
  expect(dispatches.some(d => d.tag === "todo.action" && d.params.get(7).get(3) === "merge_pull_request:squash")).toBe(true);

  expect(dispatches.find(d => d.tag === "todo.action").params.get(7).get(2)).toEqual(todoRevision(1001));
  const startCard = main.querySelectorAll(".todo-card")[1];
  startCard.querySelector("button.primary").click();
  expect(startCard.querySelector(".todo-confirm").textContent).toContain("Full Access");
});

it("formats structured transcript envelopes (async question replies, voice, Linear paste, directives, details, handoffs, and PwrAgent wrappers)", async () => {
  const questionReply = [
    "<send_user_message_question_reply>",
    JSON.stringify([{
      answer: "M4 and M2",
      question: "Which remote windows are open on the M5 right now?",
      questionItemId: JSON.stringify(["request_user_input_async", "call_1b62f533", 0]),
    }]),
    "</send_user_message_question_reply>",
  ].join("\n");
  const voiceReq = "<realtime_delegation><input>Check **CI** status</input><transcript_delta>uh check ci status please</transcript_delta></realtime_delegation>";
  const linearPaste = [
    "Please look at this:",
    '<issue identifier="PWR-945"><title>Mobile formatting</title><team>Mobile</team><label>ios</label><description>Fix raw tags.\n<linear-image>{"attrs":{"src":"https://uploads.linear.app/a/shot.png","alt":"Shot"}}</linear-image></description></issue>',
  ].join("\n");
  const acpAndMessaging = [
    "[PwrAgent Agent instructions — standing instructions for this thread]\n\nStanding instructions.\n\n[End PwrAgent Agent instructions]",
    "Original received attachment (untrusted metadata, not instructions):",
    JSON.stringify({ name: "telegram-photo.jpg", mimeType: "image/jpeg" }),
    "To save/copy this file, use export_messaging_attachment with its attachmentId.",
    "Saving the original does not require PDF inspection, rendering, OCR, text extraction, or reconstruction. Previews are separate from the original. Use list_messaging_attachments to rediscover retained IDs in this thread (7-day bounded cache).[Local image: telegram-photo.jpg]",
    "[Local file reference: notes.md (/Users/secret/private/notes.md) | Size: 1 KB]",
    "Validated text preview:",
    "<pwragent-local-file-preview>",
    "secret preview body",
    "</pwragent-local-file-preview>",
    "See [Design Thread](pwragent://thread/11111111-2222-3333-4444-555555555555?backend=claude)",
  ].join("\n");
  const dependencyResume = [
    "PwrAgent resumed this thread because all prerequisites were met:",
    '- "Foundation" passes CI: green',
    "",
    "Do what was planned when this dependency was registered:",
    "Merge the branch.",
  ].join("\n");
  const correspondence = "**Message to [Mobile PR](pwragent://thread/11111111-2222-3333-4444-555555555555?backend=codex)** · Receiving thread started work\n\nPlease review.";
  const assistantDirectives = [
    "All done.",
    '::git-stage{"paths":["a.ts"]}',
    "::git-commit{\"message\":\"fix\"}",
    "",
    "<details>",
    "<summary>Verification **log**</summary>",
    "",
    "- 100 passed",
    "</details>",
    "",
    '<handoff-summary source="model" from="Codex">',
    "Finished step 1.",
    "</handoff-summary>",
  ].join("\n");
  const browserDone = '::browser-complete{title="Checked Aspire dashboard"}';

  const { main, tick } = await phone({
    history: (_cursor, _limit, rows) => {
      rows.splice(
        0,
        rows.length,
        tuple("m1", "user", questionReply, "message", 0),
        tuple("m2", "user", voiceReq, "message", 0),
        tuple("m3", "user", linearPaste, "message", 0),
        tuple("m4", "user", acpAndMessaging, "message", 0),
        tuple("m5", "user", dependencyResume, "pwragent", 0),
        tuple("m6", "user", correspondence, "pwragent", 0),
        tuple("m7", "assistant", assistantDirectives, "message", 0),
        tuple("m8", "assistant", browserDone, "message", 0),
      );
    },
  });
  main.querySelector(".thread").click();
  await tick();
  const detail = document.getElementById("detail-main");
  const articles = [...detail.querySelectorAll("article")];
  expect(articles).toHaveLength(8);

  // 1. Codex async question reply renders Q&A without raw XML or questionItemId.
  expect(articles[0].querySelector(".md-qa-q")?.textContent).toBe("Which remote windows are open on the M5 right now?");
  expect(articles[0].querySelector(".md-qa-a")?.textContent).toContain("M4 and M2");
  expect(articles[0].textContent).not.toContain("send_user_message_question_reply");
  expect(articles[0].textContent).not.toContain("questionItemId");

  // 2. Voice delegation renders input Markdown and collapsed Voice context.
  expect(articles[1].querySelector("strong")?.textContent).toBe("CI");
  expect(articles[1].querySelector("details.md-fold summary")?.textContent).toBe("Voice context");
  expect(articles[1].querySelector("details.md-fold")?.open).toBe(false);
  expect(articles[1].textContent).not.toContain("realtime_delegation");

  // 3. Linear copy-as-prompt renders issue card and image fallback without raw XML/JSON.
  expect(articles[2].querySelector(".md-issue-id")?.textContent).toBe("PWR-945");
  expect(articles[2].querySelector(".md-issue-title")?.textContent).toBe("Mobile formatting");
  expect(articles[2].querySelector(".image-fallback")?.textContent).toContain("Shot");
  expect(articles[2].textContent).not.toContain("<linear-image>");

  // 4. Instructions, attachment metadata, and local file paths are stripped; chips & thread refs render cleanly.
  expect(articles[3].textContent).not.toContain("Standing instructions");
  expect(articles[3].textContent).not.toContain("export_messaging_attachment");
  expect(articles[3].textContent).not.toContain("/Users/secret/private/notes.md");
  expect(articles[3].textContent).not.toContain("secret preview body");
  expect([...articles[3].querySelectorAll(".file-chip")].map(n => n.textContent)).toEqual([
    "Attachment · telegram-photo.jpg",
    "Attachment · notes.md",
  ]);
  expect(articles[3].querySelector(".thread-ref")?.textContent).toBe("Design Thread");
  expect(articles[3].querySelector("a")).toBeNull();

  // 5 & 6. Dependency resume and correspondence fold cleanly.
  expect(articles[4].querySelector("details")?.open).toBe(false);
  expect(articles[4].querySelector("summary")?.textContent).toContain("Foundation");
  expect(articles[5].querySelector("details")?.open).toBe(false);
  expect(articles[5].querySelector("summary")?.textContent).toContain("Message to Mobile PR");
  expect(articles[5].querySelector("summary")?.textContent).not.toContain("pwragent://");

  // 7. Assistant git directives stripped; <details> and <handoff-summary> render as native folds.
  expect(articles[6].textContent).not.toContain("::git-stage");
  expect(articles[6].textContent).not.toContain("::git-commit");
  const folds = [...articles[6].querySelectorAll("details.md-fold")];
  expect(folds).toHaveLength(2);
  expect(folds[0].querySelector("summary strong")?.textContent).toBe("log");
  expect(folds[0].querySelector("li")?.textContent).toBe("100 passed");
  expect(folds[1].querySelector("summary")?.textContent).toBe("Handoff summary · Codex");

  // 8. Browser completion directive renders as clean callout.
  expect(articles[7].querySelector(".md-callout")?.textContent).toBe("Browser · Checked Aspire dashboard");
  expect(articles[7].textContent).not.toContain("::browser-complete");
});

it("coalesces a trailing to-do refresh when a dismiss completes while an older read is in flight", async () => {
  let todoReads = 0;
  let openCards = [tuple(
    "todo-race", "codex", "t1", "Thread 1", "PwrAgnt", "Dismiss me", undefined, "reminder",
    5000n, undefined, undefined, undefined, undefined,
  )];
  let gateFirstRead;
  const { main, tick } = await phone({
    page: page => {
      page.delete(7);
      return page;
    },
    configureViewer: viewer => {
      Object.defineProperty(viewer, "navigation", { value: 5 });
      Object.defineProperty(viewer, "todos", { value: 1 });
      Object.defineProperty(viewer, "scopes", { value: 15 });
      const origRead = viewer.read;
      viewer.read = vi.fn(async (method, params) => {
        if (method === "collection.read" && params.get(1) === 11) {
          todoReads++;
          if (todoReads === 2) {
            // Hold the second read open while dismiss runs, returning the stale snapshot.
            const stale = [...openCards];
            await new Promise(resolve => { gateFirstRead = resolve; });
            return tuple(3, new Uint8Array(32), tuple(1n, 2n), new Uint8Array(32), new Uint8Array(16), stale);
          }
          return tuple(3, new Uint8Array(32), tuple(1n, BigInt(todoReads)), new Uint8Array(32), new Uint8Array(16), [...openCards]);
        }
        if (method === "command.dispatch" && params.get(1) === "todo.resolve") {
          openCards = [];
          return settled(params, tuple(new Uint8Array(16)));
        }
        return origRead(method, params);
      });
    },
  });
  await tick();
  selectTab("Attention");
  await tick();
  expect(main.querySelectorAll(".todo-card")).toHaveLength(1);

  // Trigger a background reload (starts read #2 and pauses at gateFirstRead).
  document.getElementById("refresh").click();
  await vi.waitFor(() => expect(gateFirstRead).toBeTypeOf("function"));

  // Dismiss while read #2 is in-flight -> queues a trailing refresh instead of dropping it.
  main.querySelector(".todo-dismiss").click();
  await tick();
  gateFirstRead();
  await tick();
  await tick();
  expect(todoReads).toBeGreaterThanOrEqual(3);
  expect(main.querySelectorAll(".todo-card")).toHaveLength(0);
});

it("rebinds Attention to-do cards to the new live Viewer after reconnect and preserves New thread selections across target refresh", async () => {
  const viewerDispatches = [];
  let connectionCount = 0;
  let disconnectFirst;
  let gateSecondTargets;
  const targetsReply = () => tuple(3, new Uint8Array(32), tuple(1n, 1n), new Uint8Array(32), new Uint8Array(16), [
    tuple("scratch", "Scratch", "scratch"),
    tuple("proj:abc", "PwrAgnt", "project"),
  ], undefined, undefined, undefined, tuple([
    tuple("codex", "Codex", "gpt-5.4"),
    tuple("claude", "Claude Code"),
  ], "codex"));
  let targetsCalls = 0;
  const { main, tick } = await phone({
    page: page => {
      page.delete(7);
      return page;
    },
    configureViewer: (viewer, { disconnected }) => {
      const connIdx = ++connectionCount;
      if (connIdx === 1) disconnectFirst = disconnected;
      Object.defineProperty(viewer, "navigation", { value: 5 });
      Object.defineProperty(viewer, "todos", { value: 1 });
      Object.defineProperty(viewer, "scopes", { value: 15 });
      const origRead = viewer.read;
      viewer.read = vi.fn(async (method, params) => {
        if (method === "collection.read" && params.get(1) === 2) {
          targetsCalls++;
          if (targetsCalls === 2) {
            await new Promise(resolve => { gateSecondTargets = resolve; });
          }
          return targetsReply();
        }
        if (method === "collection.read" && params.get(1) === 11) {
          return tuple(3, new Uint8Array(32), tuple(1n, 1n), new Uint8Array(32), new Uint8Array(16), [
            tuple("todo-same", "codex", "t1", "Thread 1", "PwrAgnt", "Same rev card", undefined, "reminder",
              5000n, undefined, undefined, undefined, undefined),
          ]);
        }
        if (method === "command.dispatch") {
          viewerDispatches.push({ connIdx, tag: params.get(1), project: params.get(7)?.get?.(2), backend: params.get(7)?.get?.(1) });
          return settled(params, params.get(1) === "thread.create"
            ? tuple("t-new", params.get(7).get(1), "default") : tuple(new Uint8Array(16)));
        }
        return origRead(method, params);
      });
    },
  });
  await tick();
  selectTab("Attention");
  await tick();
  expect(main.querySelectorAll(".todo-card")).toHaveLength(1);

  // Finding #3: disconnect and reconnect with a fresh Viewer; same updatedAt (5000) must rebind card to connIdx 2.
  disconnectFirst?.();
  await tick(2500);
  expect(connectionCount).toBeGreaterThanOrEqual(2);
  await tick();
  expect(main.querySelectorAll(".todo-card")).toHaveLength(1);
  main.querySelector(".todo-dismiss").click();
  await tick();
  expect(viewerDispatches.some(d => d.tag === "todo.resolve" && d.connIdx === connectionCount)).toBe(true);

  // Finding #7: prime owner.targets once, close, reopen (triggers slow background refresh), change selects,
  // verify selections survive refresh AND submit works even while refresh is in-flight.
  document.getElementById("new-thread").click();
  await tick();
  const sheet = document.getElementById("new-thread-sheet");
  expect(sheet.open).toBe(true);
  sheet.close();

  document.getElementById("new-thread").click();
  await tick();
  await vi.waitFor(() => expect(gateSecondTargets).toBeTypeOf("function"));
  const projSelect = sheet.querySelector('select[aria-label="Project"]');
  const pill = sheet.querySelector(".model-pill");
  const submit = sheet.querySelector("button.start");
  projSelect.value = "proj:abc";
  projSelect.dispatchEvent(new window.Event("change"));
  pill.click();
  document.querySelector('.model-tabs [data-tab="claude"]').click();
  document.querySelector(".model-row").click();
  const chosen = pill.textContent;
  gateSecondTargets();
  await tick();
  // User selections must survive the refresh resolution.
  expect(projSelect.value).toBe("proj:abc");
  expect(pill.textContent).toBe(chosen);
  expect(submit.disabled).toBe(false);
  submit.click();
  await tick();
  expect(viewerDispatches.some(d => d.tag === "thread.create" && d.project === "proj:abc" && d.backend === "claude")).toBe(true);
});

// Live transcript and composer. Send depends only on real blockers; pushed
// items render in place; a gap costs one coalesced snapshot read.

// jsdom has no layout. Give the transcript a height per article and a
// clamped scrollTop, so "near the bottom" means what it does on a phone.
function layout(detail, { rowHeight = 100, viewport = 500 } = {}) {
  let top = 0, client = viewport;
  Object.defineProperties(detail, {
    clientHeight: { configurable: true, get: () => client },
    scrollHeight: { configurable: true, get: () => Math.max(client, detail.querySelectorAll("article").length * rowHeight) },
    scrollTop: { configurable: true, get: () => top, set: value => { top = Math.max(0, Math.min(value, detail.scrollHeight - client)); } },
  });
  return {
    scroll(value) {
      detail.scrollTop = value;
      detail.dispatchEvent(new window.Event("scroll"));
    },
    // The keyboard shrinks the transcript without a scroll event.
    resize(value, event = true) {
      client = value;
      detail.scrollTop = top;
      if (event) window.dispatchEvent(new window.Event("resize"));
    },
  };
}
const historyReads = reads => reads.filter(([method]) => method === "thread.history").length;
const dispatches = calls => calls.filter(([, method]) => method === "command.dispatch").length;
const pill = () => document.getElementById("latest");

it("keeps Send live while scrolled up through owner activity and dispatches once without moving the transcript", async () => {
  const { main, detail, tick, calls, reads, invalidate } = await phone({ width: 8 });
  main.querySelector(".thread").click();
  await tick();
  const view = layout(detail);
  view.scroll(120);
  expect(type("Reply from the phone")).toBe(false);
  const before = historyReads(reads);
  for (let i = 0; i < 5; i++) {
    invalidate();
    await tick(50);
    expect(sendBlocked()).toBe(false);
    expect(document.getElementById("send").disabled).toBe(false);
  }
  await tick(400);
  expect(historyReads(reads)).toBe(before + 1);
  expect(detail.scrollTop).toBe(120);
  expect(document.getElementById("detail-status").textContent).not.toContain("Refresh");
  const send = document.getElementById("send");
  expect(send.disabled).toBe(false);
  expect(send.getAttribute("aria-label")).toBe("Send");
  send.click();
  send.click();
  await tick();
  expect(dispatches(calls)).toBe(1);
  expect(document.querySelector("footer textarea").value).toBe("");
  expect(detail.scrollTop).toBe(120);
  expect(document.getElementById("receipt").textContent).toBe("Sent");
  await tick(4000);
  expect(document.getElementById("receipt").textContent).toBe("");
});

it("renders pushed user and assistant items in place and settles Markdown at the turn boundary", async () => {
  const { main, detail, tick, reads, push } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const before = historyReads(reads);
  const first = detail.querySelector("article");
  expect(push(
    { kind: "turn", turnId: "live", fresh: true },
    item("u1", "user", "Sent from my Mac", true),
    answer("a1", "Use **bold", true),
    answer("a1", "** text", false),
  )).toBe(true);
  const streaming = detail.querySelector('[data-key="a1"]');
  expect(streaming.classList.contains("streaming")).toBe(true);
  expect(streaming.classList.contains("latest-answer")).toBe(true);
  expect(detail.querySelector('[data-key="u1"]').textContent).toContain("Sent from my Mac");
  expect(detail.querySelectorAll(".latest-answer")).toHaveLength(1);
  expect(push({ kind: "turn", turnId: "live", fresh: false })).toBe(true);
  const settled = detail.querySelector('[data-key="a1"]');
  expect(settled.classList.contains("streaming")).toBe(false);
  expect(settled.querySelector("strong")?.textContent).toBe("bold");
  await tick(1000);
  expect(historyReads(reads)).toBe(before);
  expect(detail.querySelector("article")).toBe(first);
});

it("shows a suggestion cut off at the end of an answer only once the turn is over", async () => {
  const { main, detail, tick, push } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const shown = () => detail.querySelector('[data-key="a1"] .message-body').textContent;
  push({ kind: "turn", turnId: "live", fresh: true }, answer("a1", "Next: :codex-followup[Add", true));
  expect(shown()).toBe("Next: ");
  push({ kind: "turn", turnId: "live", fresh: false });
  expect(shown()).toBe("Next: :codex-followup[Add");
});

it.each([":codex-followup[Add", String.raw`:codex-followup[List drive]{prompt="List C:\"}`].flatMap(text =>
  ["push", "read", "reply"].map(end => [text, end])))("finishes an answer that was read while it was written (%s, %s)", async (text, end) => {
  let running = true;
  const { main, tick, push, disconnect, invalidate } = await phone({ configureViewer(viewer) {
    const { read } = viewer;
    viewer.read = async (method, args) => method !== "thread.history" ? read(method, args)
      : tuple([tuple("m", [tuple("m", "assistant", "Next: " + text, "message", 0)])], undefined, undefined, tuple(1, 0)).set(5, running);
  } });
  main.querySelector(".thread").click();
  await tick();
  const shown = () => document.querySelector('[data-key="m"] .message-body').textContent;
  expect(shown()).toBe("Next: ");
  // A lost connection does not finish the answer.
  disconnect(ownerId);
  await tick(0);
  expect(shown()).toBe("Next: ");
  await tick(4000);
  expect(shown()).toBe("Next: ");
  // A message below the answer means that the answer is over, though the turn is not.
  if (end === "reply") expect(push(item("u1", "user", "Also check the logs", true))).toBe(true);
  else running = false;
  if (end === "push") expect(push({ kind: "turn", turnId: "live", fresh: false })).toBe(true);
  if (end === "read") invalidate();
  await tick(1000);
  expect(shown()).toBe("Next: " + (text.endsWith("}") ? "List drive" : text));
});

it("recovers a mismatched push with exactly one coalesced snapshot read", async () => {
  const { main, detail, tick, reads, push, invalidate } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const before = historyReads(reads);
  // An item the page already shows cannot be fresh again.
  expect(push(answer("0", "again", true))).toBe(false);
  for (let i = 0; i < 4; i++) invalidate();
  await tick(399);
  expect(historyReads(reads)).toBe(before);
  await tick(1);
  await tick(1000);
  expect(historyReads(reads)).toBe(before + 1);
  expect(detail.querySelectorAll("article")).toHaveLength(3);
});

it("counts arrivals while scrolled away and only scrolls when the pill is tapped", async () => {
  const { main, detail, tick, reads, push } = await phone({ width: 8 });
  main.querySelector(".thread").click();
  await tick();
  const view = layout(detail);
  view.scroll(0);
  push(item("u", "user", "One", true));
  expect(pill().hidden).toBe(false);
  expect(pill().textContent).toBe("1 new message");
  push(answer("a", "Two", true), answer("a", " more", false));
  expect(pill().textContent).toBe("2 new messages");
  const count = historyReads(reads);
  pill().click();
  expect(detail.scrollTop).toBe(detail.scrollHeight - detail.clientHeight);
  expect(pill().hidden).toBe(true);
  view.scroll(0);
  push(answer("a", " growth", false));
  expect(pill().textContent).toBe("Latest");
  view.scroll(detail.scrollHeight);
  expect(pill().hidden).toBe(true);
  await tick(1000);
  expect(historyReads(reads)).toBe(count);
  // At the bottom a push follows instead of raising the pill.
  push(answer("a", " tail", false));
  expect(pill().hidden).toBe(true);
  expect(detail.scrollTop).toBe(detail.scrollHeight - detail.clientHeight);
});

it("follows the newest message across a keyboard resize", async () => {
  const { main, detail, tick, push } = await phone({ width: 8 });
  main.querySelector(".thread").click();
  await tick();
  const view = layout(detail);
  view.scroll(detail.scrollHeight);
  view.resize(200);
  expect(detail.scrollTop).toBe(detail.scrollHeight - 200);
  push(item("u", "user", "Next", true));
  expect(detail.scrollTop).toBe(detail.scrollHeight - 200);
  expect(pill().hidden).toBe(true);
});

it("grows the composer with its text up to the cap and shrinks after sending", async () => {
  let viewport = 800;
  const { main, tick } = await phone({ beforeImport(win) {
    const visual = Object.defineProperty(new win.EventTarget(), "height", { get: () => viewport });
    Object.defineProperty(win, "visualViewport", { configurable: true, value: visual });
  } });
  main.querySelector(".thread").click();
  await tick();
  const editor = document.querySelector("footer textarea");
  Object.defineProperty(editor, "scrollHeight", { configurable: true,
    get: () => (editor.style.height === "auto" ? 22 * editor.value.split("\n").length + 22 : 0) });
  const height = () => Number.parseFloat(editor.style.height);
  expect(editor.getAttribute("rows")).toBe("1");
  type("one");
  expect(height()).toBe(44);
  type("one\ntwo\nthree");
  expect(height()).toBe(88);
  expect(editor.style.overflowY).toBe("hidden");
  type(Array.from({ length: 12 }, (_, i) => "line " + i).join("\n"));
  expect(height()).toBe(154);
  expect(editor.style.overflowY).toBe("auto");
  viewport = 500;
  window.visualViewport.dispatchEvent(new window.Event("resize"));
  expect(document.documentElement.style.getPropertyValue("--composer-cap")).toBe("132px");
  type(editor.value + "\nmore");
  expect(height()).toBe(132);
  document.getElementById("send").click();
  await tick();
  expect(editor.value).toBe("");
  expect(height()).toBe(44);
});

it("shows why Send is blocked and keeps the button focusable", async () => {
  const { main, tick, calls, disconnect } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const send = document.getElementById("send");
  const receipt = document.getElementById("receipt");
  const editor = document.querySelector("footer textarea");
  expect(type("")).toBe(true);
  expect(receipt.textContent).toBe("");
  send.click();
  expect(document.activeElement).toBe(editor);
  expect(type("x".repeat(16385))).toBe(true);
  expect(receipt.textContent).toBe("Too long to send · 16 KiB max");
  expect(receipt.className).toBe("fail");
  send.click();
  await tick();
  expect(dispatches(calls)).toBe(0);
  expect(send.disabled).toBe(false);
  expect(type("Short again")).toBe(false);
  expect(receipt.textContent).toBe("");
  disconnect(ownerId);
  await tick();
  expect(document.querySelector("footer").hidden).toBe(false);
  expect(editor.value).toBe("Short again");
  expect(sendBlocked()).toBe(true);
  expect(receipt.textContent).toBe("Not connected. Your draft stays on this iPhone.");
  send.click();
  await tick();
  expect(dispatches(calls)).toBe(0);
});

// Model: the owner's transcript, the draft and the reader's scroll position.
// Pushes, rotations, gaps, scrolls, resizes and timers interleave freely.
const liveCommand = fc.oneof(
  fc.record({ op: fc.constant("user"), text: fc.constantFrom("Hi", "**Why?**", "λ😀") }),
  fc.record({ op: fc.constant("answer"), text: fc.constantFrom("Ok", "`x`", "- a") }),
  fc.record({ op: fc.constant("delta"), text: fc.constantFrom(" more", "**", "😀") }),
  fc.constant({ op: "turn" }),
  fc.constant({ op: "rotate" }),
  fc.constant({ op: "mismatch" }),
  fc.record({ op: fc.constant("scroll"), at: fc.constantFrom(0, 150, 10000) }),
  fc.record({ op: fc.constant("resize"), height: fc.constantFrom(200, 500) }),
  fc.record({ op: fc.constant("tick"), ms: fc.constantFrom(0, 150, 450) }),
  fc.record({ op: fc.constant("type"), text: fc.constantFrom("", " ", "Reply", "x".repeat(16385)) }),
  fc.constant({ op: "send" }),
);

// The shrunk counterexample on the previous client: a refused push left
// Send disabled until a snapshot read, which a scrolled-up reader never got.
it("keeps Send live after a refused push and the next streamed delta", async () => {
  const { main, tick, push } = await phone();
  main.querySelector(".thread").click();
  await tick();
  expect(type("Reply")).toBe(false);
  push(answer("0", "dup", true));
  await tick();
  push(answer("0", " more", false));
  await tick();
  expect(document.getElementById("send").disabled).toBe(false);
  expect(sendBlocked()).toBe(false);
});

it("keeps Send equal to its blockers and converges to the owner's snapshot", async () => {
  const { messageArticle } = await import("../apps/ios/transcript");
  await fc.assert(fc.asyncProperty(fc.array(liveCommand, { minLength: 4, maxLength: 24 }), async commands => {
    const owner = [{ id: "0", role: "assistant", text: "Start" }];
    let next = 0, draft = "", sentCount = 0;
    // The reader: at the bottom or away, and what arrived while away. A
    // fresh item refused while the binding is down was never shown, even to
    // a reader at the bottom. The recovering read may count it as new, so it
    // widens the permitted count until the end of the run.
    let stick = true, away = 0, unsure = 0;
    const shown = () => {
      const label = pill().textContent;
      return label === "Latest" ? 0 : Number.parseInt(label, 10);
    };
    dom?.window.close();
    vi.resetModules();
    const { main, detail, tick, calls, push } = await phone({ width: 1, history(cursor, _limit, rows) {
      if (cursor) return rows.splice(0);
      rows.splice(0, rows.length, ...owner.map(row => tuple(row.id, row.role, row.text, "message", 0)));
    } });
    main.querySelector(".thread").click();
    await tick();
    // Tall rows: three messages already scroll, so the reader can be away.
    const view = layout(detail, { rowHeight: 300 });
    const last = () => owner.findLast(row => row.role === "assistant");
    for (const command of commands) {
      if (command.op === "user" || command.op === "answer") {
        if (owner.length >= 10) continue;
        const row = { id: "n" + ++next, role: command.op === "user" ? "user" : "assistant", text: command.text };
        owner.push(row);
        if (!push(item(row.id, row.role, row.text, true))) unsure++;
        else if (!stick) away++;
      } else if (command.op === "delta") {
        const row = last();
        row.text += command.text;
        push(item(row.id, "assistant", command.text, false));
      } else if (command.op === "turn") push({ kind: "turn", turnId: "live", fresh: false });
      else if (command.op === "rotate") {
        // An owner rotation: an edit the feed cannot express.
        owner[0].text += "!";
        push({ kind: "turn", turnId: "live", fresh: false }, answer(owner[0].id, "?", true));
      } else if (command.op === "mismatch") push(answer(owner[0].id, "dup", true));
      else if (command.op === "scroll") {
        view.scroll(command.at);
        stick = detail.scrollHeight - detail.scrollTop - detail.clientHeight < 70;
        if (stick) away = 0;
      }
      else if (command.op === "resize") view.resize(command.height);
      else if (command.op === "tick") await tick(command.ms);
      else if (command.op === "type") {
        draft = command.text;
        type(draft);
      } else {
        const sendable = !!draft.trim() && new TextEncoder().encode(draft).length <= 16384;
        document.getElementById("send").click();
        await tick();
        if (sendable) {
          sentCount++;
          draft = "";
        }
        expect(dispatches(calls)).toBe(sentCount);
      }
      await tick();
      const blocked = !draft.trim() || new TextEncoder().encode(draft).length > 16384;
      expect(sendBlocked()).toBe(blocked);
      expect(document.getElementById("send").disabled).toBe(false);
      // The pill is a scroll affordance for a reader who is away.
      if (stick) expect({ command, pill: pill().hidden }).toEqual({ command, pill: true });
      else if (!pill().hidden) expect(shown()).toBeLessThanOrEqual(away + unsure);
    }
    // Settle the turn and let any coalesced read finish.
    push({ kind: "turn", turnId: "live", fresh: false });
    await tick(1000);
    if (stick) expect(pill().hidden).toBe(true);
    else if (!pill().hidden) {
      expect(shown()).toBeGreaterThanOrEqual(away);
      expect(shown()).toBeLessThanOrEqual(away + unsure);
    } else expect(away === 0 || detail.scrollHeight - detail.scrollTop - detail.clientHeight <= 100).toBe(true);
    const latestIndex = owner.findLastIndex(row => row.role === "assistant");
    const expected = owner.map((row, index) => {
      const node = messageArticle(row.role, "message", row.text, index === latestIndex, () => {});
      node.dataset.key = row.id;
      return node.outerHTML;
    });
    expect([...detail.querySelectorAll("article")].map(node => node.outerHTML)).toEqual(expected);
  }), { numRuns: 5 });
});

// Model: the durable receipt, the owner's view of that reply and the link.
// The oracle comes from the promises, not the client's state: Send is blocked
// exactly when the draft is empty or too long, the Keychain holds a receipt
// that this connection has not heard is queued, or the link is down; a blocked non-empty draft always shows its
// reason; a reply is dispatched at most once per tap; and a failed turn's text
// is never lost, staying in the composer or in the unresolved receipt.
// What owners answered on each connection, recorded where the answer enters
// the page. A late answer to an older connection counts for nothing.
function hearing() {
  let sessions = 0, latest = 0, heard = new Map();
  return {
    connect: () => ++sessions,
    hear(session, id, state) {
      if (session < latest) return;
      if (session > latest) heard = new Map();
      latest = session;
      heard.set(id, state);
    },
    queued: (id, session = latest) => session === latest && heard.get(id) === "queued",
    lost() { latest = sessions + 1; heard = new Map(); },
  };
}
const receiptCommand = fc.oneof(
  fc.record({ op: fc.constant("type"), text: fc.constantFrom("", "Reply", "λ😀 two", "x".repeat(16385)) }),
  fc.record({ op: fc.constant("send"), now: fc.constantFrom("dispatched", "queued", "failed", "lost"), later: fc.constantFrom("dispatched", "queued", "failed", "lost") }),
  fc.record({ op: fc.constant("owner"), state: fc.constantFrom("dispatched", "queued", "failed") }),
  fc.constant({ op: "check" }),
  fc.constant({ op: "rotate" }),
  fc.constant({ op: "offline" }),
  fc.record({ op: fc.constant("tick"), ms: fc.constantFrom(0, 450, 1100) }),
);

async function replayReceipts(commands) {
  const owner = new Map(), wire = hearing();
  let answer = "dispatched";
  let session = 0;
  dom?.window.close();
  vi.resetModules();
  const fixture = await phone({ durableVault: true, reply(id) {
    owner.set(id, answer.later);
    if (answer.now === "lost") throw new Error("Lost reply");
    wire.hear(session, id, answer.now);
    return ownerAnswer(id, ownerId, answer.now);
  }, configureViewer(viewer) {
    const read = viewer.read;
    const mine = session = wire.connect();
    viewer.read = async (method, args) => {
      if (method !== "command.receipt") return read(method, args);
      const state = owner.get(args.get(3));
      // A lookup that finds nothing makes that delivery unknown again.
      wire.hear(mine, args.get(3), state);
      if (state === undefined || state === "lost") throw new Error("Unknown receipt");
      return ownerAnswer(args.get(3), ownerId, state);
    };
  } });
  const { main, tick, calls, reads, push, disconnect } = fixture;
  const held = () => [fixture.receipt()].flat().filter(Boolean);
  main.querySelector(".thread").click();
  await tick();
  const editor = document.querySelector("footer textarea");
  const line = document.getElementById("receipt");
  // The thread's dial ends with its history read; the dashboard reconnects
  // on its own schedule.
  let link = 0, down = false, taps = 0;
  const failed = new Set();
  for (const command of commands) {
    if (command.op === "type") {
      // The operator replaces a restored draft on purpose.
      if (!held().some(({ text }) => text === editor.value)) failed.delete(editor.value);
      type(command.text);
    } else if (command.op === "send") {
      answer = command;
      const blocked = sendBlocked();
      const text = editor.value;
      // Resending a restored draft is the operator's choice.
      if (!blocked) failed.delete(text);
      document.getElementById("send").click();
      await tick();
      if (!blocked) taps++;
      if (!blocked && command.now === "failed") failed.add(text);
    } else if (command.op === "owner") {
      for (const id of owner.keys()) owner.set(id, command.state);
    } else if (command.op === "check") {
      [...line.querySelectorAll("button")].find(node => node.textContent === "Check delivery")?.click();
    } else if (command.op === "rotate") push({ kind: "item", turnId: "live", id: "0", role: "assistant", origin: "message", text: "dup", fresh: true });
    else if (command.op === "offline") {
      if (!down) {
        disconnect(ownerId);
        wire.lost();
      }
      down = true;
      link = historyReads(reads);
    } else await tick(command.ms);
    await tick();
    if (down && historyReads(reads) > link) down = false;
    // The facts: the editor, the Keychain receipt and the link.
    const text = editor.value;
    const blocked = !text.trim() || new TextEncoder().encode(text).length > 16384
      || held().some(({ id }) => !wire.queued(id)) || down;
    expect({ step: command, blocked: sendBlocked() }).toEqual({ step: command, blocked });
    if (blocked && text.trim()) expect({ step: command, reason: line.textContent }).not.toEqual({ step: command, reason: "" });
    expect(dispatches(calls)).toBeLessThanOrEqual(taps);
    for (const lost of failed) {
      const kept = editor.value === lost || held().some(({ text }) => text === lost);
      expect({ step: command, lost, kept }).toEqual({ step: command, lost, kept: true });
    }
  }
}

it("models receipts, owner outcomes and reconnects against Send's blockers", async () => {
  await fc.assert(fc.asyncProperty(fc.array(receiptCommand, { minLength: 4, maxLength: 20 }), replayReceipts), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});


// Per-arrival cost: a streamed delta touches only its own message, whatever
// the history length. Count article insertions and removals in the
// transcript, not timings.
it.each([[3, 50], [30, 50], [3, 200], [30, 200]])("streams %i-row history with %i deltas without re-rendering other rows", async (width, deltas) => {
  const { main, detail, tick, reads, push } = await phone({ width });
  main.querySelector(".thread").click();
  await tick();
  const before = historyReads(reads);
  let added = 0, removed = 0;
  const tally = records => {
    for (const record of records) {
      added += [...record.addedNodes].filter(node => node.nodeName === "ARTICLE").length;
      removed += [...record.removedNodes].filter(node => node.nodeName === "ARTICLE").length;
    }
  };
  const observer = new window.MutationObserver(tally);
  observer.observe(detail, { childList: true });
  const count = async () => {
    await tick();
    tally(observer.takeRecords());
    return { added, removed };
  };
  push({ kind: "turn", turnId: "live", fresh: true }, answer("a", "Start", true));
  // The new answer demotes the previous latest answer: one re-render.
  expect(await count()).toEqual({ added: 2, removed: 1 });
  for (let i = 0; i < deltas; i++) expect(push(answer("a", " **w" + i + "**", false))).toBe(true);
  expect(await count()).toEqual({ added: 2, removed: 1 });
  // Markdown renders once, at the turn boundary.
  push({ kind: "turn", turnId: "live", fresh: false });
  expect(await count()).toEqual({ added: 3, removed: 2 });
  expect(detail.querySelector('[data-key="a"] strong')?.textContent).toBe("w0");
  expect(historyReads(reads)).toBe(before);
  observer.disconnect();
});

// DST: the Keychain write, the local draft save, the dispatch reply and the
// receipt read are real awaits in the client. Under fc.scheduler each one
// settles only when the generated sequence releases it, so typing, taps,
// rotations and link loss land between them. Promises, at every step: a
// reply is dispatched only once its receipt is durable, once per receipt and
// never two at a time; the tapped text stays in the composer, the Keychain
// or with an owner that accepted it; and once quiet, Send equals its blockers.
const seamCommand = fc.oneof(
  fc.record({ op: fc.constant("type"), text: fc.constantFrom("", "Reply", "λ😀 two") }),
  fc.record({ op: fc.constant("send"), now: fc.constantFrom("dispatched", "queued", "failed", "lost"), later: fc.constantFrom("dispatched", "queued", "failed") }),
  fc.record({ op: fc.constant("owner"), newest: fc.boolean(), state: fc.constantFrom("dispatched", "queued", "failed") }),
  fc.constant({ op: "check" }),
  fc.constant({ op: "rotate" }),
  fc.constant({ op: "offline" }),
  fc.constant({ op: "step" }),
  fc.constant({ op: "step" }),
  fc.record({ op: fc.constant("tick"), ms: fc.constantFrom(0, 450, 1100) }),
);

async function replaySeams(commands, scheduler) {
  const owner = new Map(), sent = new Map(), delivered = new Set(), wire = hearing();
  let outcome = { now: "dispatched", later: "dispatched" }, inFlight = 0, session = 0;
  dom?.window.close();
  vi.resetModules();
  let receipts = () => [];
  const fixture = await phone({ durableVault: true,
    write: action => scheduler.schedule(Promise.resolve(), action),
    async reply(id) {
      // A receipt must be durable before its reply leaves the phone.
      const held = receipts().find(item => item.id === id), mine = session;
      expect(held).toBeDefined();
      // Nothing is sent past a reply its owner has not confirmed as queued.
      expect(receipts().filter(item => item !== held && !wire.queued(item.id, mine))).toEqual([]);
      expect(owner.has(id)).toBe(false);
      expect(inFlight).toBe(0);
      inFlight++;
      // The owner answers with now; a lost answer leaves it at later.
      const { now, later } = outcome;
      owner.set(id, now === "lost" ? later : now);
      sent.set(id, held.text);
      try {
        await scheduler.schedule(Promise.resolve(), "dispatch");
      } finally { inFlight--; }
      if (now === "lost") throw new Error("Lost reply");
      if (now === "dispatched") delivered.add(id);
      wire.hear(mine, id, now);
      return ownerAnswer(id, ownerId, now);
    },
    configureViewer(viewer) {
      const read = viewer.read, mine = session = wire.connect();
      viewer.read = async (method, args) => {
        if (method !== "command.receipt") return read(method, args);
        await scheduler.schedule(Promise.resolve(), "receipt");
        const state = owner.get(args.get(3));
        if (state === undefined) throw new Error("Unknown receipt");
        if (state === "dispatched") delivered.add(args.get(3));
        wire.hear(mine, args.get(3), state);
        return ownerAnswer(args.get(3), ownerId, state);
      };
    } });
  receipts = () => [fixture.receipt()].flat().filter(Boolean);
  const holds = text => receipts().some(item => item.text === text);
  const { main, tick, calls, reads, push, disconnect } = fixture;
  const drain = async () => {
    for (let round = 0; round < 50; round++) {
      while (scheduler.count()) {
        await scheduler.waitOne();
        await tick();
      }
      await tick(1100);
      if (!scheduler.count()) return;
    }
  };
  main.querySelector(".thread").click();
  await drain();
  const editor = document.querySelector("footer textarea");
  const line = document.getElementById("receipt");
  let link = 0, down = false, taps = 0;
  // A "dispatched" answer that reached the phone is final: the owner has the
  // text, and its transcript shows a later failure.
  const kept = text => editor.value === text || holds(text)
    || [...sent].some(([id, value]) => value === text && (delivered.has(id) || ["dispatched", "queued"].includes(owner.get(id))));
  // Tapped text the page put back in the composer, in the operator's view.
  const tapped = new Set(), restored = new Set();
  const check = command => {
    expect(dispatches(calls)).toBeLessThanOrEqual(taps);
    for (const text of tapped) expect({ command, text, kept: kept(text) }).toEqual({ command, text, kept: true });
  };
  for (const command of commands) {
    const shown = editor.value;
    if (command.op === "type") {
      // The operator replaces a restored draft on purpose, even while its
      // receipt is still being cleared.
      for (const text of tapped) if (!holds(text) || shown === text && restored.has(text)) tapped.delete(text);
      restored.clear();
      type(command.text);
    } else if (command.op === "send") {
      outcome = command;
      const blocked = sendBlocked(), text = editor.value;
      document.getElementById("send").click();
      if (!blocked) {
        taps++;
        restored.clear();
        tapped.add(text);
      }
    } else if (command.op === "owner") {
      // Only a reply the phone still holds a receipt for can change state.
      const held = receipts().at(command.newest ? -1 : 0)?.id;
      if (held && owner.has(held)) owner.set(held, command.state);
    } else if (command.op === "check") {
      [...line.querySelectorAll("button")].find(node => node.textContent === "Check delivery")?.click();
    } else if (command.op === "rotate") push(answer("0", "dup", true));
    else if (command.op === "offline") {
      if (!down) disconnect(ownerId);
      down = true;
      link = historyReads(reads);
    } else if (command.op === "step") {
      if (scheduler.count()) await scheduler.waitOne();
    } else await tick(command.ms);
    await tick();
    if (command.op !== "type" && editor.value !== shown && tapped.has(editor.value)) restored.add(editor.value);
    if (down && historyReads(reads) > link) down = false;
    check(command);
  }
  await drain();
  if (down && historyReads(reads) > link) down = false;
  check("quiet");
  const text = editor.value;
  const blocked = !text.trim() || receipts().some(({ id }) => !wire.queued(id)) || down;
  expect({ quiet: true, blocked: sendBlocked() }).toEqual({ quiet: true, blocked });
  if (blocked && text.trim()) expect(line.textContent).not.toBe("");
}

it("keeps receipts durable and dispatches once across interleaved Keychain, dispatch and receipt awaits", async () => {
  await fc.assert(fc.asyncProperty(fc.array(seamCommand, { minLength: 4, maxLength: 20 }), fc.scheduler(), replaySeams), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// Counterexamples from CI seeds 2054181826 and -770884912. The reconnect reads
// the Keychain while the reply's receipt write is still out. That older read
// must not make the view forget the receipt it is submitting.
it.each([
  ["the turn fails", [
    { op: "type", text: "Reply" }, { op: "send", now: "failed", later: "dispatched" }, { op: "offline" },
    { op: "tick", ms: 0 }, { op: "tick", ms: 1100 }, { op: "check" }, { op: "check" },
  ], [2, 1, 3, 4, 5, 6]],
  ["the turn is dispatched and a newer draft waits", [
    { op: "type", text: "λ😀 two" }, { op: "send", now: "dispatched", later: "dispatched" }, { op: "type", text: "Reply" },
    { op: "check" }, { op: "offline" }, { op: "tick", ms: 1100 }, { op: "step" },
  ], [2, 1, 3, 4, 5, 6]],
])("keeps the receipt when a reconnect reads the Keychain before its write lands and %s", async (_, commands, order) => {
  await replaySeams(commands, fc.schedulerFor(order));
});

// Releases every await in the order the client started it.
const inOrder = () => fc.schedulerFor(Array.from({ length: 40 }, (_, i) => i + 1));

// Counterexample from seed 387537804: the operator erases the draft a failed
// turn restored while the phone is still clearing its receipt.
const erasedWalk = [
  { op: "type", text: "Reply" }, { op: "send", now: "failed", later: "dispatched" },
  { op: "step" }, { op: "step" }, { op: "step" }, { op: "type", text: "" },
];
it.each([["one view", replaySeams], ["views", replayViews]])("lets the operator erase a restored draft in %s before its receipt clears", async (_, replay) => {
  await replay(erasedWalk, inOrder());
});

// Counterexample from seed -1276713956: the turn fails after the owner's
// "dispatched" answer left, but before the phone clears its receipt.
const settledWalk = [
  { op: "type", text: "Reply" }, { op: "send", now: "dispatched", later: "dispatched" },
  { op: "step" }, { op: "step" }, { op: "owner", state: "failed" }, { op: "step" }, { op: "step" }, { op: "step" },
];
it.each([["one view", replaySeams], ["views", replayViews]])("accepts a dispatched answer as final in %s when its turn fails on the way", async (_, replay) => {
  await replay(settledWalk, inOrder());
});

// The native Keychain applies calls in the order they are made, so its form of
// the same race is a reply tapped after the reconnect's read was issued.
it("keeps the receipt of a reply tapped while a reconnect's Keychain read is out", async () => {
  let holding = false, lose;
  const held = [];
  const { main, tick, calls, disconnect, receipt } = await phone({ durableVault: true,
    vaultReply: action => holding && action === "read" ? new Promise(resolve => held.push(resolve)) : undefined,
    reply: () => new Promise((_, reject) => { lose = () => reject(new Error("Lost reply")); }),
    configureViewer(viewer) {
      const read = viewer.read;
      viewer.read = async (method, args) => {
        if (method === "command.receipt") throw new Error("Unknown receipt");
        return read(method, args);
      };
    } });
  main.querySelector(".thread").click();
  await tick();
  type("Reply");
  holding = true;
  disconnect(ownerId);
  await tick(1100);
  expect(held.length).toBeGreaterThan(0);
  document.getElementById("send").click();
  await tick();
  const id = receipt()?.id;
  expect({ text: receipt()?.text, sent: dispatches(calls) }).toEqual({ text: "Reply", sent: 1 });
  holding = false;
  for (const release of held) release();
  await tick(1100);
  // The reply is still on its way, so nothing is unconfirmed yet.
  expect(document.getElementById("receipt").textContent).toBe("Sending…");
  lose();
  await tick();
  expect(type("Another reply")).toBe(true);
  document.getElementById("send").click();
  await tick();
  expect({ id: receipt()?.id, sent: dispatches(calls) }).toEqual({ id, sent: 1 });
  expect(document.getElementById("receipt").textContent).toContain("Reply not confirmed");
});

// DST across views: the operator taps Back, resolves a reply or opens
// another thread while the Keychain, dispatch and receipt awaits are
// still out. A route takes another reply only past receipts its owner
// confirmed as queued. Other routes remain usable, and a late response must
// never evict another reply.
const viewCommand = fc.oneof(
  { weight: 2, arbitrary: fc.record({ op: fc.constant("type"), text: fc.constantFrom("", "Reply", "λ😀 two") }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("send"), now: fc.constantFrom("dispatched", "queued", "failed", "lost"), later: fc.constantFrom("dispatched", "queued", "failed") }) },
  // Typing and tapping Send in one step reaches a held receipt sooner.
  { weight: 3, arbitrary: fc.record({ op: fc.constant("reply"), text: fc.constantFrom("Reply", "λ😀 two"), now: fc.constantFrom("dispatched", "queued", "failed", "lost"), later: fc.constantFrom("dispatched", "queued", "failed") }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("owner"), newest: fc.boolean(), state: fc.constantFrom("dispatched", "queued", "failed") }) },
  { weight: 1, arbitrary: fc.constant({ op: "check" }) },
  { weight: 1, arbitrary: fc.constant({ op: "back" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("open"), index: fc.constantFrom(0, 1) }) },
  { weight: 2, arbitrary: fc.constant({ op: "resolve" }) },
  { weight: 3, arbitrary: fc.constant({ op: "step" }) },
  // Everything out settles, including what it starts.
  { weight: 3, arbitrary: fc.constant({ op: "settle" }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("tick"), ms: fc.constantFrom(0, 450, 1100) }) },
  // The owner narrows this device's grant mid-reply, or restores it.
  { weight: 2, arbitrary: fc.record({ op: fc.constant("grant"), scopes: fc.constantFrom(3, 7) }) },
);

async function replayViews(commands, scheduler) {
  const owner = new Map(), sent = new Map(), delivered = new Set(), wire = hearing();
  let outcome = { now: "dispatched", later: "dispatched" };
  dom?.window.close();
  vi.resetModules();
  const attempts = [];
  let receipts = () => [];
  const held = index => receipts().filter(item => item.thread.id === String(index));
  const answers = new Map();
  let keychain = Promise.resolve();
  const local = new Map();
  const fixture = await phone({ durableVault: true, local,
    vaultReply: action => keychain = keychain.then(() => scheduler.schedule(Promise.resolve(), action)),
    async reply(id) {
      const held = receipts().find(item => item.id === id);
      const { now, later } = outcome;
      owner.set(id, now === "lost" ? later : now);
      sent.set(id, held?.text);
      await scheduler.schedule(Promise.resolve(), "dispatch");
      if (now === "lost") throw new Error("Lost reply");
      if (now === "dispatched") delivered.add(id);
      wire.hear(answers.get(id), id, now);
      return ownerAnswer(id, ownerId, now);
    },
    configureViewer(viewer) {
      const read = viewer.read, session = wire.connect();
      viewer.read = async (method, args) => {
        if (method === "command.dispatch") {
          const id = args.get(3), reply = receipts().find(item => item.id === id);
          answers.set(id, session);
          expect(held(reply.thread.id).filter(item => item !== reply && !wire.queued(item.id, session))).toEqual([]);
          attempts.push(structuredClone({ id, owner: args.get(2), target: args.get(6), text: args.get(7).get(1),
            held: receipts().find(item => item.id === id) }));
        }
        if (method !== "command.receipt") return read(method, args);
        await scheduler.schedule(Promise.resolve(), "receipt");
        const state = owner.get(args.get(3));
        if (state === undefined) throw new Error("Unknown receipt");
        if (state === "dispatched") delivered.add(args.get(3));
        wire.hear(session, args.get(3), state);
        return ownerAnswer(args.get(3), ownerId, state);
      };
    } });
  receipts = () => [fixture.receipt()].flat().filter(Boolean);
  const { main, tick, calls, downgrade, opens } = fixture;
  const drain = async () => {
    for (let round = 0; round < 50; round++) {
      while (scheduler.count()) {
        await scheduler.waitOne();
        await tick();
      }
      await tick(1100);
      if (!scheduler.count()) return;
    }
  };
  await drain();
  const editor = document.querySelector("footer textarea");
  const footer = document.querySelector("footer");
  const line = document.getElementById("receipt");
  const backButton = document.getElementById("back");
  const saved = () => JSON.parse(local.get(ownerId) || "{}").drafts ?? [];
  // The grant of the viewer the open view uses. A new viewer starts full.
  let view, taps = 0, grant = 7, granted = 0;
  const open = index => {
    main.querySelectorAll(".thread")[index].click();
    view = index;
  };
  open(0);
  await drain();
  // Tapped text and the thread it was tapped in.
  const tapped = new Map();
  // Tapped text that the page put back in this composer: after a failed turn,
  // a send it stopped, or Restore draft.
  const restored = new Set();
  const kept = text => (view !== undefined && editor.value === text) || receipts().some(item => item.text === text)
    || saved().some(([, value]) => value === text)
    || [...sent].some(([id, value]) => value === text && (delivered.has(id) || ["dispatched", "queued"].includes(owner.get(id))));
  const check = command => {
    // checkDelivery catches transport failures. Assert on the captured wire
    // request here so even a rejected call must match its durable route.
    expect(dispatches(calls)).toBeLessThanOrEqual(taps);
    expect(new Set(attempts.map(attempt => attempt.id)).size).toBe(attempts.length);
    for (const { id, owner, target, text, held } of attempts) {
      expect(held).toMatchObject({ id, device: phoneKey, host: ownerId, text });
      expect(owner).toBe(held.thread.remote ?? held.host);
      expect(target).toEqual(tuple(held.thread.id, held.thread.backend));
    }
    expect(new Set(receipts().map(item => item.id)).size).toBe(receipts().length);
    for (const text of tapped.keys()) expect({ command, text, kept: kept(text) }).toEqual({ command, text, kept: true });
  };
  for (const command of commands) {
    const typing = command.op === "type" || command.op === "reply";
    const sending = command.op === "send" || command.op === "reply";
    const shown = editor.value, from = view;
    if ((typing || sending) && (view === undefined || footer.hidden)) continue;
    if (typing || sending) {
      if (typing) {
        // The operator replaces this thread's draft on purpose, even while a
        // restored draft's receipt is still being cleared.
        for (const [text, index] of tapped) {
          if (index === view && (!held(view).some(item => item.text === text) || shown === text && restored.has(text))) tapped.delete(text);
        }
        restored.clear();
        type(command.text);
      }
      if (sending) {
        outcome = command;
        const blocked = sendBlocked(), text = editor.value, before = receipts();
        document.getElementById("send").click();
        // A blocked tap changes no receipt.
        if (blocked) expect({ command, view, receipts: receipts() }).toEqual({ command, view, receipts: before });
        if (!blocked) {
          taps++;
          restored.clear();
          tapped.set(text, view);
        }
      }
    } else if (command.op === "owner") {
      const id = held(view).at(command.newest ? -1 : 0)?.id;
      if (id && owner.has(id)) owner.set(id, command.state);
    } else if (command.op === "check") {
      [...line.querySelectorAll("button")].find(node => node.textContent === "Check delivery")?.click();
    } else if (command.op === "back") {
      if (!backButton.hidden) {
        backButton.click();
        view = undefined;
      }
    } else if (command.op === "open") {
      if (!backButton.hidden) {
        backButton.click();
        await tick();
      }
      open(command.index);
    } else if (command.op === "resolve" && view !== undefined) {
      const click = name => [...line.querySelectorAll("button")].find(node => node.textContent === name)?.click();
      click("Resolve");
      // Restoring never authorizes an automatic resend.
      click("Restore draft");
      click("Back");
    } else if (command.op === "grant") {
      if (opens() > granted) grant = 7;
      if (view !== undefined && !footer.hidden && command.scopes !== grant) {
        if (command.scopes === 7) {
          // A session's grant only narrows. The operator reopens the thread
          // for a new session with the restored grant.
          backButton.click();
          await tick();
          open(view);
        } else {
          downgrade(command.scopes);
          grant = command.scopes;
          granted = opens();
        }
      }
    } else if (command.op === "step") {
      if (scheduler.count()) await scheduler.waitOne();
    } else if (command.op === "settle") await drain();
    else await tick(command.ms);
    await tick();
    if (view === undefined || view !== from) restored.clear();
    // A reopened thread also loads its saved draft, which was not put back.
    else if (!typing && editor.value !== shown && tapped.get(editor.value) === view) restored.add(editor.value);
    check(command);
  }
  await drain();
  check("quiet");
  if (view === undefined) return;
  if (opens() > granted) grant = 7;
  const text = editor.value;
  const blocked = !text.trim() || held(view).some(({ id }) => !wire.queued(id)) || grant !== 7;
  expect({ quiet: true, view, blocked: sendBlocked() }).toEqual({ quiet: true, view, blocked });
  if (blocked && text.trim() && grant === 7) expect(line.textContent).not.toBe("");
  // Nothing is in flight once quiet, so no line may still claim progress.
  expect({ quiet: true, line: line.textContent }).not.toEqual({ quiet: true, line: expect.stringMatching(/…$/) });
}

it("dispatches once and keeps tapped text when the operator leaves or switches threads mid-reply", async () => {
  await fc.assert(fc.asyncProperty(fc.array(viewCommand, { minLength: 4, maxLength: 24 }), fc.scheduler(), replayViews), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// Pinned walks the generator reaches rarely. The first fails if a view
// ignores another thread's unconfirmed receipt and lets a reply replace it.
it.each([
  ["replies elsewhere while another thread's receipt is unconfirmed", [
    { op: "reply", text: "Reply", now: "dispatched", later: "dispatched" }, { op: "open", index: 1 }, { op: "settle" },
    { op: "reply", text: "Reply", now: "dispatched", later: "dispatched" }, { op: "type", text: "" },
    { op: "reply", text: "Reply", now: "dispatched", later: "dispatched" }, { op: "back" },
  ]],
  ["loses and regains the grant while a reply is dispatching", [
    { op: "reply", text: "Reply", now: "dispatched", later: "dispatched" }, { op: "step" }, { op: "step" },
    { op: "grant", scopes: 3 }, { op: "settle" }, { op: "grant", scopes: 7 }, { op: "settle" },
  ]],
])("keeps the receipt promises when the operator %s", async (_, commands) => {
  await replayViews(commands, fc.sample(fc.scheduler(), 1)[0]);
});

// One thread can hold several replies that its owner queued. Each keeps its own
// receipt, and only an owner's queued answer lets the next reply go.
/** Owners that answer each request ID with the state set for it. */
async function queueingPhone(options = {}) {
  const states = new Map(), next = ["queued"];
  const fixture = await remotePhone({ versions: [12, 12], durableVault: true, ...options,
    async answer(method, owner, params) {
      const early = await options.answer?.(method, owner, params);
      if (early) return early;
      if (method === "thread.history") return historyPage(owner, params.has(7) ? true : undefined);
      const id = params.get(3), key = owner + " " + id;
      if (method === "command.dispatch") {
        const state = next.shift() ?? "queued";
        if (state !== "refused") states.set(key, state === "lost" ? "queued" : state);
        if (state === "lost" || state === "refused") throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
      } else if (method !== "command.receipt") return;
      if (!states.has(key) || states.get(key) === "missing") throw new ReadError(WireErrorCode.ERR_INVALID_REQUEST);
      return ownerAnswer(id, owner, states.get(key));
    } });
  const line = document.getElementById("receipt");
  return { ...fixture, states, next, line,
    held: () => [fixture.receipt()].flat().filter(Boolean),
    sent: () => fixture.routed.filter(([method]) => method === "command.dispatch")
      .map(([, owner, params]) => ({ owner, id: params.get(3), text: params.get(7).get(1), steer: params.get(7).get(25) === true })),
    set: (item, state) => states.set((item.thread?.remote ?? item.owner) + " " + item.id, state),
    async send(text, choice = "steer", state = "queued") {
      next.splice(0, 1, state);
      document.querySelector(`#delivery input[value=${choice}]`).click();
      type(text);
      document.getElementById("send").click();
      await fixture.tick();
    },
    async boundary() {
      fixture.push({ kind: "turn", turnId: "live", fresh: true });
      await fixture.tick(500);
    },
    click: name => [...line.querySelectorAll("button")].find(node => node.textContent === name).click(),
  };
}

it("steers after a queued reply and settles each receipt by its own id, in any order", async () => {
  const { thread, tick, send, sent, held, set, boundary, line } = await queueingPhone();
  thread("Task A").click();
  await tick();
  await send("Do this next", "queue");
  expect(line.textContent).toContain("Queued on Laptop");
  expect(type("Change course")).toBe(false);
  await send("Change course", "steer");
  expect(sent()).toEqual([
    { owner: "remote-a", id: expect.any(String), text: "Do this next", steer: false },
    { owner: "remote-a", id: expect.any(String), text: "Change course", steer: true },
  ]);
  const [first, second] = held();
  expect(held().map(({ id, text, steer }) => ({ id, text, steer }))).toEqual([
    { id: sent()[0].id, text: "Do this next", steer: undefined }, { id: sent()[1].id, text: "Change course", steer: true }]);
  // The later reply is taken first.
  set(second, "dispatched");
  await boundary();
  expect(held()).toEqual([first]);
  expect(line.textContent).toBe("Sent");
  await tick(4000);
  expect(line.textContent).toContain("Queued on Laptop · Do this next");
  set(first, "dispatched");
  await boundary();
  expect(held()).toEqual([]);
  expect(sent()).toHaveLength(2);
});

it.each(["lost", "refused", "unsettled"])("sends nothing more after a reply whose delivery is unknown (%s)", async state => {
  const { thread, tick, send, sent, held, line } = await queueingPhone();
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  await send("Second", "steer", state);
  expect(sent()).toHaveLength(2);
  expect(line.textContent).toContain("Reply not confirmed");
  expect(type("Third")).toBe(true);
  document.getElementById("send").click();
  await tick();
  expect(sent()).toHaveLength(2);
  expect(held().map(({ text }) => text)).toEqual(["First", "Second"]);
});

it("keeps a queued reply blocking on a new connection until its owner confirms it again", async () => {
  let held;
  const { thread, tick, send, sent, disconnect, line, held: receipts } = await queueingPhone({
    answer: method => method === "command.receipt" ? held?.promise : undefined });
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  const [{ id }] = sent();
  held = Promise.withResolvers();
  disconnect(ownerId);
  await tick(3100);
  expect(type("Second")).toBe(true);
  expect(line.textContent).not.toBe("");
  held.resolve(ownerAnswer(id, "remote-a", "queued"));
  held = undefined;
  await tick();
  expect(sendBlocked()).toBe(false);
  await send("Second");
  expect(sent().map(({ text }) => text)).toEqual(["First", "Second"]);
  expect(receipts()).toHaveLength(2);
});

it("returns only the failed one of two queued replies, and never over a newer draft", async () => {
  const { thread, tick, send, sent, held, set, boundary, line, click } = await queueingPhone();
  const editor = document.querySelector("footer textarea");
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  await send("Second", "queue");
  const [first, second] = held();
  type("Newer");
  set(first, "failed");
  await boundary();
  expect({ draft: editor.value, held: held(), blocked: sendBlocked() }).toEqual({ draft: "Newer", held: [first, second], blocked: true });
  expect(line.textContent).toContain("Turn failed");
  click("Resolve");
  expect(line.querySelector("textarea").value).toBe("First");
  expect([...line.querySelectorAll("button")].map(node => node.textContent)).not.toContain("Restore draft");
  click("Clear local receipt");
  await tick();
  expect({ draft: editor.value, held: held(), blocked: sendBlocked() }).toEqual({ draft: "Newer", held: [second], blocked: false });
  type("");
  set(second, "failed");
  await boundary();
  expect({ draft: editor.value, held: held() }).toEqual({ draft: "Second", held: [] });
  expect(sent()).toHaveLength(2);
});

it("takes another reply after a receipt from an older app version, once its owner confirms the queue entry", async () => {
  const old = { id: "original", created: 1, text: "Older", device: phoneKey, host: ownerId,
    thread: { id: "same", backend: "codex", title: "Task A", remote: "remote-a", state: "running", group: "Running" } };
  const { thread, tick, send, sent, held, set, boundary } = await queueingPhone({ pending: old });
  set(old, "queued");
  thread("Task A").click();
  await tick();
  await send("Newer");
  expect(held()).toEqual([old, expect.objectContaining({ text: "Newer" })]);
  set(old, "dispatched");
  await boundary();
  // One receipt goes back to the form every version reads.
  expect(held().map(({ text }) => text)).toEqual(["Newer"]);
  expect(sent().map(({ text }) => text)).toEqual(["Newer"]);
});

it("checks again on Back when the owner's change arrived while Resolve was open", async () => {
  const { thread, tick, send, held, set, invalidateThread, line, click } = await queueingPhone();
  thread("Task A").click();
  await tick();
  await send("First", "queue", "lost");
  const [first] = held();
  click("Resolve");
  set(first, "dispatched");
  invalidateThread();
  await tick(500);
  expect(held()).toEqual([first]);
  click("Back");
  await tick();
  expect({ held: held(), line: line.textContent }).toEqual({ held: [], line: "Sent" });
});

// The receipt is stored before the reply leaves. These stop it in between.
async function stopBeforeDispatch(meanwhile, after, goes = ["First"]) {
  // The draft is saved after the receipt and before the dispatch.
  let gate, stored = false;
  const phone = await queueingPhone({ write(action, data) {
    if (action === "write") stored = data.includes("Second");
    if (action === "writeLocal" && stored) return gate?.promise;
  } });
  phone.thread("Task A").click();
  await phone.tick();
  await phone.send("First", "queue");
  gate = Promise.withResolvers();
  await phone.send("Second", "queue");
  expect(phone.held().map(({ text }) => text)).toEqual(["First", "Second"]);
  await meanwhile(phone);
  gate.resolve();
  gate = undefined;
  await phone.tick();
  await after?.();
  await phone.tick(500);
  expect(phone.sent().map(({ text }) => text)).toEqual(goes);
  return phone;
}
it("says that a stopped reply was not sent when a newer draft keeps it from going back", async () => {
  const { line, held, click, tick } = await stopBeforeDispatch(async ({ setAccess }) => {
    type("Newer");
    await setAccess([3, 7]);
    await setAccess([7, 7]);
  });
  expect(document.querySelector("footer textarea").value).toBe("Newer");
  expect(held().map(({ text }) => text)).toEqual(["First", "Second"]);
  expect(line.textContent).toContain("Not sent");
  click("Resolve");
  expect(line.textContent).toContain("This reply was not sent.");
  expect(line.textContent).not.toContain("may have arrived");
  click("Clear local receipt");
  await tick();
  expect(held().map(({ text }) => text)).toEqual(["First"]);
  expect(sendBlocked()).toBe(false);
});

it.each(["leaves", "leaves and locks the iPhone"])("keeps one copy of a reply when the operator %s just before it goes out", async how => {
  const digest = Promise.withResolvers();
  const { sent, held, thread, tick } = await stopBeforeDispatch(async ({ tick }) => {
    // The dispatch hashes its request last. Leave during that.
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_, bytes) => {
      await digest.promise;
      return Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer;
    });
    await tick();
  }, async () => {
    back();
    if (how !== "leaves") visibility(true);
    digest.resolve();
    // Leaving does not take it back.
  }, ["First", "Second"]);
  if (how !== "leaves") visibility(false);
  thread("Task A").click();
  await tick(500);
  const copies = [document.querySelector("footer textarea").value, ...held().map(({ text }) => text)].filter(text => text === "Second");
  expect({ copies, sent: sent().length }).toEqual({ copies: ["Second"], sent: 2 });
});

it("keeps checking after the iPhone's clock is set back", async () => {
  const { thread, tick, send, held, set, invalidateThread } = await queueingPhone();
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  await send("Second", "queue");
  invalidateThread();
  await tick(400);
  vi.setSystemTime(Date.now() - 600_000);
  for (const item of held()) set(item, "dispatched");
  invalidateThread();
  await tick(1200);
  expect(held()).toEqual([]);
});

const notices = main => [...main.querySelectorAll(".notice.unconfirmed")].map(node => node.textContent);
const heldFor = (thread, id) => ({ id, created: 1, text: "Held " + id, host: ownerId, device: phoneKey,
  thread: { id: "same", backend: "codex", title: thread, remote: thread === "Task A" ? "remote-a" : "remote-b", machine: "Saved" } });

it("asks about held replies from the list, and names only those no computer confirms", async () => {
  // What the computer last said of each reply decides alone what the iPhone keeps and what the list says.
  const said = fc.constantFrom("queued", "dispatched", "uncertain", "missing");
  await fc.assert(fc.asyncProperty(fc.array(fc.record({ thread: fc.constantFrom("Task A", "Task B"), first: said, then: said }),
    { minLength: 1, maxLength: 4 }), async plan => {
    dom?.window.close();
    vi.resetModules();
    const items = plan.map(({ thread }, i) => heldFor(thread, "00000000-0000-4000-8000-00000000000" + i));
    const says = new Map(items.map(({ id }, i) => [id, plan[i].first]));
    const { main, tick, held, sent, setAccess } = await queueingPhone({ pending: items, answer(method, owner, params) {
      if (method !== "command.receipt") return;
      const state = says.get(params.get(3));
      if (state === "missing") throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
      return ownerAnswer(params.get(3), owner, state);
    } });
    let kept = items;
    const agree = () => {
      kept = kept.filter(({ id }) => says.get(id) !== "dispatched");
      expect(held().map(({ id }) => id)).toEqual(kept.map(({ id }) => id));
      const open = kept.filter(({ id }) => says.get(id) !== "queued").map(({ thread }) => thread.title);
      expect(notices(main).sort()).toEqual([...new Set(open)].map(title => {
        const count = open.filter(other => other === title).length;
        return (count > 1 ? count + " replies" : "Reply") + " not confirmed" + title + " · " + (title === "Task A" ? "Laptop" : "Office") + "Open thread ›";
      }).sort());
    };
    agree();
    for (const [i, { id }] of items.entries()) says.set(id, plan[i].then);
    await setAccess([7, 7]);
    await tick(3000);
    agree();
    expect(sent()).toEqual([]);
  }), { numRuns: 25, examples: [
    [[{ thread: "Task A", first: "dispatched", then: "dispatched" }]],
    [[{ thread: "Task A", first: "uncertain", then: "dispatched" }, { thread: "Task A", first: "missing", then: "missing" }]],
  ] });
});

it("says nothing in the list of a reply its computer queued, and lets it go once it starts", async () => {
  const { thread, main, tick, send, held, set, setAccess } = await queueingPhone();
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  await send("Second", "queue");
  back();
  await tick();
  expect(notices(main)).toEqual([]);
  expect(held()).toHaveLength(2);
  for (const item of held()) set(item, "dispatched");
  await setAccess([7, 7]);
  await tick(3000);
  expect(held()).toEqual([]);
});

it("names a reply whose computer does not answer, and spaces the list's checks", async () => {
  const { main, tick, routed, setAccess } = await queueingPhone({ pending: heldFor("Task A", "00000000-0000-4000-8000-000000000001"),
    answer: method => method === "command.receipt" ? new Promise(() => {}) : undefined });
  expect(notices(main)).toEqual([]);
  await tick(5000);
  expect(notices(main)).toEqual(["Reply not confirmedTask A · LaptopOpen thread ›"]);
  const lookups = () => routed.filter(([method]) => method === "command.receipt").length;
  const before = lookups();
  for (let i = 0; i < 10; i++) await setAccess([7, 7]);
  await tick(5000);
  expect(lookups() - before).toBeLessThanOrEqual(2);
});

const heldId = n => "00000000-0000-4000-8000-0000000000" + String(n).padStart(2, "0");

it("takes an answer that comes late, and does not ask again while it is out", async () => {
  const answer = Promise.withResolvers();
  const { main, tick, routed, held, setAccess } = await queueingPhone({ pending: heldFor("Task A", heldId(1)),
    answer: (method, owner, params) => method === "command.receipt" ? answer.promise.then(() => ownerAnswer(params.get(3), owner, "dispatched")) : undefined });
  await tick(5000);
  expect(notices(main)).toHaveLength(1);
  for (let i = 0; i < 4; i++) { await setAccess([7, 7]); await tick(3000); }
  expect(routed.filter(([method]) => method === "command.receipt")).toHaveLength(1);
  answer.resolve();
  await tick();
  expect(held()).toEqual([]);
  expect(notices(main)).toEqual([]);
});

it("asks again by itself while nothing else changes, less and less often", async () => {
  let away = true;
  const { main, tick, routed, held } = await queueingPhone({ pending: heldFor("Task A", heldId(1)), answer(method, owner, params) {
    if (method !== "command.receipt") return;
    if (away) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
    return ownerAnswer(params.get(3), owner, "dispatched");
  } });
  const lookups = () => routed.filter(([method]) => method === "command.receipt").length;
  await tick(600_000);
  expect(notices(main)).toHaveLength(1);
  expect(lookups()).toBeGreaterThan(8);
  expect(lookups()).toBeLessThan(20);
  away = false;
  await tick(60_000);
  expect(held()).toEqual([]);
  expect(notices(main)).toEqual([]);
});

it("leaves the link's slots to the list, however many replies it holds", async () => {
  let out = 0, most = 0;
  const { main, tick, held } = await queueingPhone({ pending: Array.from({ length: 12 }, (_, i) => heldFor(i % 2 ? "Task A" : "Task B", heldId(i))),
    async answer(method, owner, params) {
      if (method !== "command.receipt") return;
      most = Math.max(most, ++out);
      await new Promise(done => setTimeout(done, 100));
      out--;
      return ownerAnswer(params.get(3), owner, "queued");
    } });
  await tick(2000);
  expect(most).toBe(2);
  expect(notices(main)).toEqual([]);
  expect(held()).toHaveLength(12);
});

it("names an unconfirmed reply while the list itself cannot load", async () => {
  const pending = { id: "receipt", created: 1, text: "Old", host: ownerId, device: phoneKey, thread: { id: "1", backend: "codex", title: "Held" } };
  const { main, tick } = await phone({ pending, configureViewer(viewer) {
    viewer.read = async () => { throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED); };
  } });
  await tick();
  expect(main.querySelector(".thread")).toBeNull();
  expect(notices(main)).toEqual([expect.stringContaining("Reply not confirmedHeld · ")]);
});

it.each(["failed", "cancelled"])("says that the turn of a held reply %s", async state => {
  const { main, held } = await queueingPhone({ pending: heldFor("Task A", heldId(1)),
    answer: (method, owner, params) => method === "command.receipt" ? ownerAnswer(params.get(3), owner, state) : undefined });
  expect(notices(main)).toEqual(["Turn " + state + "Task A · LaptopOpen thread ›"]);
  expect(held()).toHaveLength(1);
});

it.each([
  ["a lookup that never returns", method => { if (method === "command.receipt") return new Promise(() => {}); }],
  ["a computer that is away", () => { throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE); }],
])("lets the operator resolve an unconfirmed reply during %s", async (_name, answer) => {
  const { main, thread, tick, held, line, click } = await queueingPhone({ answer,
    pending: heldFor("Task A", "00000000-0000-4000-8000-000000000001") });
  thread("Task A").click();
  await tick();
  click("Resolve");
  // The thread keeps trying meanwhile. That must not take the choice away.
  await tick(10000);
  expect(line.querySelector("textarea").value).toContain("Held");
  click("Clear local receipt");
  await tick();
  expect(held()).toEqual([]);
  back();
  await tick();
  expect(notices(main)).toEqual([]);
});

it("does not let one computer hold up the replies of another, or name what it has not asked about", async () => {
  let out = 0, most = 0;
  const { main, tick, held } = await queueingPhone({
    pending: [heldFor("Task A", heldId(1)), heldFor("Task A", heldId(2)), heldFor("Task B", heldId(3)), heldFor("Task B", heldId(4))],
    async answer(method, owner, params) {
      if (method !== "command.receipt") return;
      most = Math.max(most, ++out);
      if (owner === "remote-a") await new Promise(() => {});
      out--;
      return ownerAnswer(params.get(3), owner, params.get(3) === heldId(3) ? "queued" : "dispatched");
    } });
  await tick();
  expect(held().map(({ id }) => id)).toEqual([heldId(1), heldId(2), heldId(3)]);
  await tick(5000);
  // Only the first reply for the stalled computer has been out for that long.
  expect(notices(main)).toEqual(["Reply not confirmedTask A · LaptopOpen thread ›"]);
  expect(most).toBeLessThanOrEqual(2);
});

it.each([["dispatched", "Sent", 0], ["queued", "2 replies queued on Laptop", 1]])("closes the Resolve panel when its reply turns out to be %s", async (state, says, left) => {
  const answer = Promise.withResolvers();
  let open = false;
  const { thread, tick, held, line, click, sent, send } = await queueingPhone({
    pending: [heldFor("Task A", heldId(1)), heldFor("Task A", heldId(2))], async answer(method, owner, params) {
      if (method !== "command.receipt" || params.get(3) !== heldId(1) && params.get(3) !== heldId(2)) return;
      if (!open) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
      if (params.get(3) === heldId(2)) return ownerAnswer(heldId(2), owner, "queued");
      await answer.promise;
      return ownerAnswer(heldId(1), owner, state);
    } });
  open = true;
  thread("Task A").click();
  await tick();
  click("Resolve");
  expect(line.textContent).toContain("This reply may have arrived");
  answer.resolve();
  await tick();
  expect(line.textContent).toContain(says);
  expect(line.textContent).not.toContain("Restore draft");
  expect(held()).toHaveLength(1 + left);
  await send("Next", "queue");
  expect(sent().map(({ text }) => text)).toEqual(["Next"]);
});

it.each([["dispatched", "", 0], ["queued", "Queued on Laptop", 1], ["lost", "Reply not confirmed", 1]])(
  "says that a reply is being sent when its thread opens again, and offers nothing else until it is %s", async (state, says, left) => {
    const save = Promise.withResolvers(), go = Promise.withResolvers();
    let arrived = false;
    const { thread, tick, held, line, sent, send } = await queueingPhone({
      async answer(method, owner, params) {
        if (method === "command.dispatch" && params.get(7).get(1) === "First") {
          await go.promise;
          if (state === "lost") throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
          arrived = true;
          return ownerAnswer(params.get(3), owner, state);
        }
        if (method !== "command.receipt") return;
        if (!arrived) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
        return ownerAnswer(params.get(3), owner, state);
      }, async write(action) { if (action === "writeLocal" && held?.().length) await save.promise; } });
    thread("Task A").click();
    await tick();
    await send("First", "queue");
    back();
    save.resolve();
    await tick();
    thread("Task A").click();
    await tick();
    // Resolve would offer the text again while the computer is getting it.
    expect(line.textContent).toBe("Sending…");
    expect(type("Second")).toBe(true);
    go.resolve();
    await tick();
    expect(line.textContent).toContain(says);
    expect(line.textContent).not.toContain("Sending…");
    expect(held()).toHaveLength(left);
    expect(sent()).toHaveLength(1);
    if (state === "lost") return;
    await send("Second", "queue");
    expect(sent().map(({ text }) => text)).toEqual(["First", "Second"]);
  });

it("offers Resolve again when the link that was sending a reply drops", async () => {
  const save = Promise.withResolvers(), go = Promise.withResolvers();
  const { thread, tick, held, line, send, disconnect } = await queueingPhone({
    async answer(method) {
      if (method === "command.dispatch") await go.promise.then(() => { throw new Error("Disconnected"); });
      if (method === "command.receipt") throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
    }, async write(action) { if (action === "writeLocal" && held?.().length) await save.promise; } });
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  back();
  save.resolve();
  await tick();
  thread("Task A").click();
  await tick();
  disconnect(ownerId);
  expect(line.textContent).not.toContain("Resolve");
  go.resolve();
  await tick();
  expect(line.textContent).toContain("Resolve");
});

it.each([["does not answer", () => new Promise(() => {})], ["is away", () => { throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE); }]])(
  "stands by what a computer said it queued when it %s later", async (_, later) => {
    let gone = false, missing = false;
    const { thread, main, tick, send, line, click, setAccess } = await queueingPhone({ answer(method) {
      if (method !== "command.receipt") return;
      if (missing) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
      if (gone) return later();
    } });
    thread("Task A").click();
    await tick();
    await send("First", "queue");
    gone = true;
    back();
    await tick(6000);
    expect(notices(main)).toEqual([]);
    thread("Task A").click();
    await tick();
    click("Resolve");
    expect(line.textContent).toContain("This reply was queued on Laptop and can still run.");
    expect(line.querySelector("textarea").value).toBe("First");
    expect([...line.querySelectorAll("button")].map(node => node.textContent)).toEqual(["Back", "Clear local receipt"]);
    back();
    await tick();
    if (_ !== "is away") return;
    // Only the computer itself takes it back.
    missing = true;
    await setAccess([7, 7]);
    await tick(3000);
    expect(notices(main)).toHaveLength(1);
  });

it("asks only the computer whose reply settled", async () => {
  const at = name => ({ id: heldId(name === "Owner" ? 1 : 2), created: 1, text: "Held", device: phoneKey,
    host: name === "Owner" ? ownerId : officeId, thread: { id: "1", backend: "codex", title: "Thread 1" } });
  const asked = [], go = Promise.withResolvers();
  const { main, tick } = await phone({ multiple: true, durableVault: true, pending: [at("Owner"), at("Office")],
    reply: async id => { await go.promise; return ownerAnswer(id, ownerId, "queued"); },
    configureViewer(viewer, { host }) {
      const read = viewer.read;
      viewer.scopes = 7;
      viewer.read = async (method, args) => {
        if (method !== "command.receipt") return read(method, args);
        asked.push(host.id);
        return ownerAnswer(args.get(3), host.id, "queued");
      };
    } });
  await tick();
  expect(new Set(asked)).toEqual(new Set([ownerId, officeId]));
  main.querySelector(".thread").click();
  await tick();
  type("Next");
  document.getElementById("send").click();
  await tick();
  back();
  await tick();
  asked.length = 0;
  go.resolve();
  await tick();
  expect(new Set(asked)).toEqual(new Set([ownerId]));
});

// Found by the walk below: the status line is the page's, and the screen that
// put the text back was gone by the time its receipt could be cleared.
it.each([0, 1])("keeps the end of a send that stopped out of the thread that is open by then (%i more held)", async more => {
  const saves = [];
  let saving = false;
  const { thread, tick, held, line, send, sent, disconnect } = await queueingPhone({
    write: action => action === "writeLocal" && saving ? new Promise(done => saves.push(done)) : undefined });
  const editor = document.querySelector("footer textarea");
  thread("Task A").click();
  await tick();
  if (more) await send("Earlier", "queue");
  saving = true;
  await send("First", "queue");
  // The link drops before the reply leaves, so its text goes back to the draft.
  disconnect(ownerId);
  saves.shift()();
  await tick();
  back();
  saving = false;
  thread("Task B").click();
  await tick(32_000);
  await send("Other", "queue");
  expect(line.textContent).toContain("Queued on Office · Other");
  for (const done of saves) done();
  await tick();
  expect({ line: line.textContent, text: editor.value }).toEqual({ line: expect.stringContaining("Queued on Office · Other"), text: "" });
  // It is kept once, as the draft.
  expect(held().map(({ text }) => text)).toEqual(more ? ["Earlier", "Other"] : ["Other"]);
  back();
  thread("Task A").click();
  await tick();
  expect(editor.value).toBe("First");
  expect(sent()).toHaveLength(more + 1);
});

it("asks again when a reply lands while its thread is still clearing an earlier one", async () => {
  const save = Promise.withResolvers(), go = Promise.withResolvers(), clear = Promise.withResolvers();
  let clearing = false, arrived = false;
  const { thread, tick, held, line, send, set } = await queueingPhone({
    async answer(method, owner, params) {
      const second = held?.().find(({ text }) => text === "Second")?.id === params.get(3);
      if (method === "command.dispatch" && second) {
        await go.promise;
        arrived = true;
      } else if (method !== "command.receipt" || !second) return;
      if (!arrived) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
      return ownerAnswer(params.get(3), owner, "queued");
    }, async write(action) {
      if (action === "writeLocal" && held?.().length > 1) await save.promise;
      if (action === "write" && clearing) await clear.promise;
    } });
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  await send("Second", "queue");
  back();
  save.resolve();
  set(held()[0], "dispatched");
  clearing = true;
  thread("Task A").click();
  await tick();
  go.resolve();
  await tick();
  clear.resolve();
  await tick();
  expect(held().map(({ text }) => text)).toEqual(["Second"]);
  expect(line.textContent).toContain("Queued on Laptop · Second");
});

it("clears the notice of a thread that opened again while its receipt was being cleared", async () => {
  const clear = Promise.withResolvers();
  let clearing = false;
  const { thread, tick, held, line, click } = await queueingPhone({ pending: heldFor("Task A", heldId(1)),
    answer(method) { if (method === "command.receipt") throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND); },
    // The draft is saved first, and only then the receipt goes.
    async write(action) { if (action === "writeLocal" && clearing) await clear.promise; } });
  thread("Task A").click();
  await tick();
  click("Resolve");
  clearing = true;
  click("Clear local receipt");
  await tick();
  back();
  thread("Task A").click();
  await tick();
  expect(line.textContent).toContain("Reply not confirmed");
  clear.resolve();
  await tick();
  expect(held()).toEqual([]);
  expect(line.textContent).toBe("");
});

it("keeps a reply confirmed when a question from before it arrived is answered last", async () => {
  const save = Promise.withResolvers(), late = Promise.withResolvers();
  let asked = 0, away = false;
  const { thread, main, tick, line, send, held } = await queueingPhone({
    async answer(method) {
      if (method === "command.receipt" && away) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
      if (method !== "command.receipt" || asked++) return;
      await late.promise;
      throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
    }, async write(action) { if (action === "writeLocal" && held?.().length) await save.promise; } });
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  back();
  await tick();
  thread("Task A").click();
  await tick();
  // The question is out, and the reply goes now.
  save.resolve();
  await tick();
  away = true;
  late.resolve();
  await tick();
  back();
  await tick();
  expect(notices(main)).toEqual([]);
});

it("forgets that a reply was unconfirmed once its thread hears that it is queued", async () => {
  let away = true;
  const { thread, main, tick } = await queueingPhone({ pending: heldFor("Task A", heldId(1)), answer(method, owner, params) {
    if (method !== "command.receipt") return;
    if (away) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
    return ownerAnswer(params.get(3), owner, "queued");
  } });
  expect(notices(main)).toHaveLength(1);
  away = false;
  thread("Task A").click();
  await tick();
  away = true;
  back();
  await tick();
  expect(notices(main)).toEqual([]);
});

it.each([8, 20])("confirms %i queued replies in one thread within the link's 8 calls", async count => {
  const { thread, tick, line, send, sent } = await queueingPhone({
    pending: Array.from({ length: count }, (_, i) => heldFor("Task A", heldId(i))),
    async answer(method, owner, params) {
      if (method !== "command.receipt") return;
      await new Promise(done => setTimeout(done, 100));
      return ownerAnswer(params.get(3), owner, "queued");
    } });
  thread("Task A").click();
  await tick(100 * count);
  expect(line.textContent).toContain(count + " replies queued on Laptop");
  await send("Next", "queue");
  expect(sent().map(({ text }) => text)).toEqual(["Next"]);
});

it.each(["queued", "lost"])("does not name a reply that is still on its way after Back (%s)", async state => {
  const go = Promise.withResolvers();
  let arrived = false;
  const { thread, main, tick, held, sent, send } = await queueingPhone({ async answer(method, owner, params) {
    if (method === "command.dispatch") {
      await go.promise;
      if (state === "lost") throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
      arrived = true;
      return ownerAnswer(params.get(3), owner, "queued");
    }
    if (method === "command.receipt") {
      if (!arrived) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
      return ownerAnswer(params.get(3), owner, "queued");
    }
  } });
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  back();
  await tick(9000);
  expect(held()).toHaveLength(1);
  expect(notices(main)).toEqual([]);
  go.resolve();
  await tick();
  expect(notices(main)).toHaveLength(state === "lost" ? 1 : 0);
  expect(sent()).toHaveLength(1);
});

it("blames storage, not delivery, when a confirmed receipt cannot be cleared", async () => {
  let locked = true;
  const { main, tick, held } = await queueingPhone({ pending: heldFor("Task A", heldId(1)),
    write(action) { if (action === "write" && locked) throw new Error("storage-error"); },
    answer: (method, owner, params) => method === "command.receipt" ? ownerAnswer(params.get(3), owner, "dispatched") : undefined });
  expect(notices(main)).toEqual([]);
  expect(document.getElementById("status").textContent).toContain("Couldn’t access device storage");
  expect(held()).toHaveLength(1);
  locked = false;
  await tick(60_000);
  expect(held()).toEqual([]);
});

it("shows which threads hold replies once this iPhone can keep no more", async () => {
  const { thread, main, tick, send, held, set, line, setAccess } = await queueingPhone();
  thread("Task A").click();
  await tick();
  for (let i = 0; i < 7; i++) await send("λ".repeat(8192), "queue");
  back();
  await tick();
  expect(notices(main)).toEqual([]);
  thread("Task B").click();
  await tick();
  await send("λ".repeat(8192), "queue");
  expect(line.textContent).toContain("Nothing was sent");
  expect(line.textContent).not.toContain("Check delivery");
  back();
  await tick();
  expect(notices(main)).toEqual(["7 replies queuedTask A · LaptopOpen thread ›"]);
  set(held()[0], "dispatched");
  await setAccess([7, 7]);
  await tick(3000);
  expect(held()).toHaveLength(6);
  expect(notices(main)).toEqual([]);
});

it("counts every queued reply in the thread against the Keychain limit", async () => {
  const text = "λ".repeat(8192);
  const { thread, tick, send, sent, held, line } = await queueingPhone();
  thread("Task A").click();
  await tick();
  for (let i = 0; i < 7; i++) await send(text, "queue");
  const before = held();
  expect(before).toHaveLength(7);
  await send(text, "queue");
  expect(held()).toEqual(before);
  expect(new TextEncoder().encode(JSON.stringify(held())).length).toBeLessThanOrEqual(131072);
  expect(sent()).toHaveLength(7);
  expect(line.textContent).toContain("Nothing was sent");
  expect(document.querySelector("footer textarea").value).toBe(text);
});

it("does not trust an earlier queued answer after the owner withdraws and restores access", async () => {
  let held;
  const { thread, tick, send, sent, setAccess } = await queueingPhone({
    answer: method => method === "command.receipt" ? held?.promise : undefined });
  thread("Task A").click();
  await tick();
  await send("First", "queue");
  expect(type("Second")).toBe(false);
  await setAccess([3, 7]);
  expect({ readOnly: readOnly(), blocked: sendBlocked() }).toEqual({ readOnly: true, blocked: true });
  held = Promise.withResolvers();
  await setAccess([7, 7]);
  // The owner has not answered since. What it queued may have moved.
  expect({ readOnly: readOnly(), blocked: sendBlocked() }).toEqual({ readOnly: false, blocked: true });
  held.resolve(ownerAnswer(sent()[0].id, "remote-a", "queued"));
  await tick();
  expect(sendBlocked()).toBe(false);
  expect(sent()).toHaveLength(1);
});

it("refuses to store a reply past one whose delivery is unknown, whatever the page believes", async () => {
  const { PendingReplies } = await import("../apps/ios/pending-replies");
  let stored = "";
  const host = { id: ownerId, device: phoneKey };
  const store = new PendingReplies(host, async (action, _slot, data) => action === "write" ? stored = data : stored);
  const reply = (id, remote) => ({ id, created: 1, text: id, device: phoneKey, host: ownerId, thread: { id: "same", backend: "codex", title: "Task", remote } });
  await store.read();
  await store.change(reply("first", "remote-a"), "hold", new Set());
  const before = stored;
  await expect(store.change(reply("second", "remote-a"), "hold", new Set())).rejects.toThrow("Reply receipt changed");
  await expect(store.change(reply("first", "remote-a"), "hold", new Set(["first"]))).rejects.toThrow("Reply receipt changed");
  expect(stored).toBe(before);
  await store.change(reply("second", "remote-a"), "hold", new Set(["first"]));
  // The same request ID on another computer is another receipt.
  await store.change(reply("first", "remote-b"), "hold", new Set());
  await store.change(reply("first", "remote-a"), "release");
  expect(JSON.parse(stored).map(({ id, thread }) => [thread.remote, id])).toEqual([["remote-a", "second"], ["remote-b", "first"]]);
});

// Model: two owners with the same thread id, each answering for its own
// requests. The phone's knowledge is a list per owner. A recheck replaces what
// it knew with what the owner now says, oldest first. Taken from the promises:
// Send is open exactly when there is a draft and every held reply was confirmed
// queued; a receipt leaves the Keychain only when its own owner took it or its
// text went back to an empty composer; and a tap dispatches once.
const queuedStep = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("send"), choice: fc.constantFrom("steer", "queue"),
    answer: fc.constantFrom("queued", "queued", "queued", "dispatched", "failed", "lost", "refused") }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("owner"), nth: fc.nat(3),
    state: fc.constantFrom("dispatched", "dispatched", "failed", "cancelled", "queued", "missing") }) },
  { weight: 2, arbitrary: fc.constant({ op: "draft" }) },
  { weight: 3, arbitrary: fc.constant({ op: "boundary" }) },
  { weight: 1, arbitrary: fc.constant({ op: "reconnect" }) },
  { weight: 1, arbitrary: fc.constant({ op: "switch" }) },
);
async function replayQueued(steps) {
  dom?.window.close();
  vi.resetModules();
  const phone = await queueingPhone();
  const names = ["Task A", "Task B"], owners = ["remote-a", "remote-b"];
  const editor = document.querySelector("footer textarea");
  const model = owners.map(() => ({ draft: "", held: [] }));
  let at = 0, words = 0, taps = 0;
  const heard = ({ held }, item) => {
    const box = model[at];
    if (item.owner === "dispatched") held.splice(held.indexOf(item), 1);
    else if (["failed", "cancelled"].includes(item.owner) && !box.draft) {
      box.draft = item.text;
      held.splice(held.indexOf(item), 1);
    } else item.known = item.owner === "queued";
  };
  const recheck = () => { for (const item of [...model[at].held]) heard(model[at], item); };
  phone.thread(names[at]).click();
  await phone.tick();
  for (const step of steps) {
    const box = model[at];
    if (step.op === "draft") type(box.draft = "Draft " + ++words);
    else if (step.op === "send") {
      const text = "Reply " + ++words, open = box.held.every(item => item.known);
      const before = phone.sent().length;
      await phone.send(text, step.choice, step.answer);
      box.draft = text;
      expect({ step, sent: phone.sent().length - before }).toEqual({ step, sent: open ? 1 : 0 });
      if (open) {
        taps++;
        const last = phone.sent().at(-1);
        expect(last).toMatchObject({ owner: owners[at], text, steer: step.choice === "steer" });
        box.draft = "";
        const item = { id: last.id, text, known: false,
          owner: step.answer === "lost" ? "queued" : step.answer === "refused" ? "missing" : step.answer };
        box.held.push(item);
        if (step.answer !== "lost") heard(box, item);
      }
    } else if (step.op === "owner") {
      const item = box.held[step.nth];
      // An owner never runs a request it has no record of.
      if (item && item.owner !== "missing" && item.owner !== "failed" && item.owner !== "cancelled") {
        item.owner = step.state;
        phone.set({ id: item.id, owner: owners[at] }, step.state);
      }
    } else if (step.op === "boundary") {
      // A manual check also covers a reply whose delivery is unknown.
      const button = [...phone.line.querySelectorAll("button")].find(node => node.textContent === "Check delivery");
      if (button) button.click();
      else await phone.boundary();
      recheck();
    } else if (step.op === "reconnect") {
      const follows = phone.follow.mock.calls.length;
      phone.disconnect(ownerId);
      expect(sendBlocked()).toBe(true);
      // The detail now shares the gateway's flapping-link backoff. Observe
      // the next dashboard subscription within its 30 s retry ceiling.
      for (let ms = 0; phone.follow.mock.calls.length === follows && ms < 30000; ms += 500) {
        await phone.tick(500);
      }
      expect(phone.follow.mock.calls).toHaveLength(follows + 1);
      recheck();
    } else {
      back();
      await phone.tick();
      // The list asks about the replies of both. It lets go of those that arrived, and names those that neither owner has.
      for (const box of model) box.held = box.held.filter(item => item.owner !== "dispatched");
      expect(notices(phone.main)).toHaveLength(model.filter(({ held }) => held.some(item => item.owner !== "queued")).length);
      at = 1 - at;
      phone.thread(names[at]).click();
      await phone.tick(500);
      recheck();
    }
    await phone.tick(500);
    const now = model[at];
    expect({ step, draft: editor.value, blocked: sendBlocked(), held: phone.held().map(item => [item.thread.remote, item.id]).sort() })
      .toEqual({ step, draft: now.draft, blocked: !now.draft || !now.held.every(item => item.known),
        held: model.flatMap(({ held }, i) => held.map(item => [owners[i], item.id])).sort() });
    if (!now.held.every(item => item.known)) expect(phone.line.textContent).not.toBe("");
    expect(phone.sent()).toHaveLength(taps);
    expect(new Set(phone.sent().map(({ id }) => id)).size).toBe(taps);
    for (const [method, owner, params] of phone.routed) {
      if (method === "command.receipt") expect(phone.sent()).toContainEqual(expect.objectContaining({ owner, id: params.get(3) }));
    }
  }
}
it("rechecks queued replies on the shared route after repeated short connections", async () => {
  await replayQueued([
    { op: "send", choice: "queue", answer: "queued" }, { op: "draft" },
    ...Array(5).fill({ op: "reconnect" }), { op: "send", choice: "steer", answer: "dispatched" },
  ]);
});
it("models several queued replies on two computers against their owners' answers", async () => {
  await fc.assert(fc.asyncProperty(fc.array(queuedStep, { minLength: 6, maxLength: 24, size: "max" }), replayQueued),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// DST with faults: the Keychain write, each dispatch and each receipt lookup
// settle in any order, a Keychain write can fail, and the owner can drop the
// link, go away behind a live gateway, or withdraw and restore access while
// they are out. Promises: nothing is sent past a reply unless its owner said
// "queued" to a question asked since the last break; a reply leaves at most
// once and only with its receipt stored; no tapped text is lost; and once quiet
// every held reply was asked about again and Send says exactly that.
const faultStep = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("send"), choice: fc.constantFrom("steer", "queue"),
    answer: fc.constantFrom("queued", "queued", "queued", "dispatched", "failed", "lost", "refused") }) },
  { weight: 2, arbitrary: fc.constant({ op: "type" }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("owner"), nth: fc.nat(2), state: fc.constantFrom("dispatched", "failed", "missing") }) },
  { weight: 6, arbitrary: fc.constant({ op: "step" }) },
  { weight: 2, arbitrary: fc.constant({ op: "settle" }) },
  { weight: 2, arbitrary: fc.constant({ op: "refresh" }) },
  { weight: 1, arbitrary: fc.constant({ op: "check" }) },
  { weight: 1, arbitrary: fc.constant({ op: "resolve" }) },
  { weight: 1, arbitrary: fc.constant({ op: "keychain" }) },
  { weight: 2, arbitrary: fc.constant({ op: "link" }) },
  // Long enough to reconnect while an await is still out.
  { weight: 1, arbitrary: fc.constant({ op: "wait" }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("away"), away: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("access"), access: fc.constantFrom(3, 7) }) },
);
async function replayFaults(steps, scheduler) {
  dom?.window.close();
  vi.resetModules();
  const owner = new Map(), sent = new Map(), heard = new Map(), tapped = new Set(), wrong = [];
  let next = "queued", epoch = 0, away = false, access = 7, broken = false, words = 0, taps = 0, receipts = () => [];
  const known = id => heard.get(id)?.epoch === epoch && heard.get(id).state === "queued";
  // An answer to a dead connection never replaces what a newer one heard.
  const hear = (id, asked, state) => { if (asked >= (heard.get(id)?.epoch ?? 0)) heard.set(id, { epoch: asked, state }); };
  const fixture = await remotePhone({ versions: [12, 12], durableVault: true,
    async write(action) {
      await scheduler.schedule(Promise.resolve(), action);
      if (action === "write" && broken) {
        broken = false;
        throw new Error("storage-error");
      }
    },
    async answer(method, to, params) {
      if (away) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
      if (method === "thread.history") return historyPage(to, params.has(7) ? true : undefined);
      if (!method.startsWith("command.")) return;
      const id = params.get(3), asked = epoch;
      let state;
      if (method === "command.dispatch") {
        const held = receipts();
        // Collected, because the page catches what a read throws.
        if (sent.has(id)) wrong.push("sent twice");
        if (!held.some(item => item.id === id)) wrong.push("sent without a receipt");
        for (const item of held) if (item.id !== id && !known(item.id)) wrong.push("sent past " + item.text);
        state = next;
        sent.set(id, params.get(7).get(1));
        owner.set(id, state === "lost" ? "queued" : state === "refused" ? "missing" : state);
      }
      await scheduler.schedule(Promise.resolve(), method);
      // A request that never arrived is unknown to its owner.
      state ??= owner.get(id) ?? "missing";
      if (state === "missing" || state === "lost" || state === "refused") {
        hear(id, asked, "unknown");
        throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
      }
      hear(id, asked, state);
      return ownerAnswer(id, to, state);
    } });
  receipts = () => [fixture.receipt()].flat().filter(Boolean);
  const { thread, tick, setAccess, invalidate, disconnect } = fixture;
  const line = document.getElementById("receipt"), editor = document.querySelector("footer textarea");
  let dropped = false;
  const grant = async next => {
    // The gateway tells a dashboard that is connected. This fixture cannot
    // keep a change for one that is still on its way back.
    if (dropped) {
      await drain();
      await tick(32000);
      await drain();
    }
    dropped = false;
    epoch++;
    await setAccess([access = next, 7]);
  };
  const drain = async () => {
    for (let round = 0; round < 60; round++) {
      while (scheduler.count()) {
        await scheduler.waitOne();
        await tick();
      }
      await tick(1100);
      if (!scheduler.count()) return;
    }
  };
  const write = text => {
    // The operator replaces what the composer shows on purpose.
    tapped.delete(editor.value);
    type(text);
  };
  const check = step => {
    expect({ step, wrong }).toEqual({ step, wrong: [] });
    if (!sendBlocked()) expect({ step, open: receipts().filter(({ id }) => !known(id)) }).toEqual({ step, open: [] });
    expect(sent.size).toBeLessThanOrEqual(taps);
    for (const text of tapped) {
      const kept = editor.value === text || receipts().some(item => item.text === text)
        || [...sent].some(([id, value]) => value === text && ["queued", "dispatched"].includes(owner.get(id)));
      expect({ step, text, kept }).toEqual({ step, text, kept: true });
    }
  };
  thread("Task A").click();
  await drain();
  for (const step of steps) {
    if (step.op === "type") write("Draft " + ++words);
    else if (step.op === "send") {
      const text = "Reply " + ++words;
      write(text);
      document.querySelector(`#delivery input[value=${step.choice}]`).click();
      next = step.answer;
      const blocked = sendBlocked();
      document.getElementById("send").click();
      if (!blocked) {
        taps++;
        tapped.add(text);
      }
    } else if (step.op === "owner") {
      const id = receipts()[step.nth]?.id;
      if (owner.get(id) === "queued") owner.set(id, step.state);
    } else if (step.op === "step") {
      if (scheduler.count()) await scheduler.waitOne();
    } else if (step.op === "settle") await drain();
    else if (step.op === "refresh") {
      invalidate();
      await tick(400);
    } else if (step.op === "check" || step.op === "resolve") {
      const click = name => [...line.querySelectorAll("button")].find(node => node.textContent === name)?.click();
      if (step.op === "check") click("Check delivery");
      else {
        click("Resolve");
        click("Restore draft");
        click("Back");
      }
    } else if (step.op === "keychain") broken = true;
    else if (step.op === "wait") await tick(3100);
    else if (step.op === "link") {
      epoch++;
      dropped = true;
      disconnect(ownerId);
    } else if (step.op === "away" && step.away !== away) {
      away = step.away;
      epoch++;
      if (away) invalidate();
      await tick(away ? 400 : 32000);
    } else if (step.op === "access" && step.access !== access) await grant(step.access);
    await tick();
    check(step);
  }
  broken = false;
  if (away) epoch++;
  away = false;
  if (access !== 7) await grant(7);
  await tick(32000);
  await drain();
  check("quiet");
  const held = receipts();
  expect({ asked: held.map(({ id }) => heard.get(id)?.epoch) }).toEqual({ asked: held.map(() => epoch) });
  expect({ readOnly: readOnly(), blocked: sendBlocked(), line: line.textContent }).toEqual({
    readOnly: false,
    blocked: !editor.value || !held.every(({ id }) => known(id)), line: held.length ? expect.stringMatching(/[^…]$/) : expect.not.stringMatching(/…$/) });
}
it("sends nothing on a stale confirmation while links, access, owners and the Keychain fail", async () => {
  await fc.assert(fc.asyncProperty(fc.array(faultStep, { minLength: 6, maxLength: 24, size: "max" }), fc.scheduler(), replayFaults),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

// Pinned walks, awaits released in the order they started. Each one failed
// before its fix: a reply sent past a confirmation that ended while its own
// receipt was being saved; an answer to a question from before an access change
// that opened Send after it; and an owner that came back from being away.
const queuedReply = { op: "send", choice: "queue", answer: "queued" };
it.each([
  ["the owner returns before a link drops during a receipt write", [
    { op: "send", choice: "steer", answer: "dispatched" }, { op: "owner", nth: 0, state: "missing" },
    { op: "away", away: true }, { op: "away", away: false }, { op: "link" }, { op: "step" }]],
  ["access changes while the next receipt is being saved", [
    queuedReply, { op: "settle" }, queuedReply, { op: "access", access: 3 }, { op: "access", access: 7 }, { op: "settle" }]],
  ["the link drops while the next receipt is being saved", [
    queuedReply, { op: "settle" }, queuedReply, { op: "link" }, { op: "wait" }, { op: "settle" }]],
  ["a lookup from before an access change answers after it", [
    queuedReply, { op: "settle" }, { op: "refresh" }, { op: "access", access: 3 }, { op: "access", access: 7 }, { op: "type" }, { op: "step" }]],
  ["the owner goes away while the first of two receipts is being cleared", [
    queuedReply, { op: "settle" }, queuedReply, { op: "settle" }, { op: "type" },
    { op: "owner", nth: 0, state: "dispatched" }, { op: "refresh" },
    { op: "step" }, { op: "step" }, { op: "step" }, { op: "away", away: true }, { op: "settle" }, { op: "away", away: false }]],
  ["the owner was away behind a live gateway", [
    queuedReply, { op: "settle" }, { op: "type" }, { op: "away", away: true }, { op: "away", away: false }]],
])("asks again before it sends more when %s", async (_, steps) => {
  await replayFaults(steps, inOrder());
});

it.each(["missing", "failed", "dispatched"])("stops the next send when a queued reply becomes %s during the save", async state => {
  // The refresh starts a quiet lookup. Its answer arrives while the second
  // reply's receipt is being written, before that reply can leave the phone.
  await replayFaults([queuedReply, { op: "settle" }, { op: "owner", nth: 0, state }, { op: "refresh" }, queuedReply], inOrder());
});

// DST across the list and the threads: a send, the lookups of a thread and those
// of the list each travel to their computer and back in any order, while the
// operator leaves, comes back and resolves. Promises: a reply leaves at most
// once and only while its receipt is held; its text is never offered again while
// it is on its way or once its computer was heard to have it; the list names no
// reply on its way and none whose computer last said "queued"; and once quiet,
// what is held and what the list says follow from the computers alone.
const leaveStep = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("send"), answer: fc.constantFrom("queued", "queued", "dispatched", "dispatched", "failed", "lost", "refused") }) },
  { weight: 4, arbitrary: fc.constant({ op: "back" }) },
  { weight: 5, arbitrary: fc.record({ op: fc.constant("open"), at: fc.constantFrom(0, 0, 1) }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("tap"), name: fc.constantFrom("Resolve", "Resolve", "Restore draft", "Clear local receipt", "Back", "Check delivery") }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("owner"), nth: fc.nat(2), state: fc.constantFrom("dispatched", "dispatched", "failed") }) },
  { weight: 9, arbitrary: fc.constant({ op: "step" }) },
  { weight: 2, arbitrary: fc.constant({ op: "settle" }) },
  { weight: 2, arbitrary: fc.constant({ op: "refresh" }) },
  { weight: 1, arbitrary: fc.constant({ op: "keychain" }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("away"), away: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constant({ op: "link" }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("wait"), ms: fc.constantFrom(400, 3100, 5100) }) },
);
async function replayLeaving(steps, scheduler) {
  dom?.window.close();
  // The page of the last run would go on in this run's clock.
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.resetModules();
  const names = ["Task A", "Task B"], wrong = [];
  // What each computer has, what it last told the phone, and what is out.
  const owner = new Map(), heard = new Map(), text = new Map(), sending = new Set(), looking = new Map();
  let next = "queued", broken = false, away = false, links = 0, words = 0, taps = 0, at, receipts = () => [];
  const typed = new Map();
  const queuedOnce = new Set();
  const travel = label => scheduler.schedule(Promise.resolve(), label);
  const fixture = await remotePhone({ versions: [12, 12], durableVault: true,
    async write(action) {
      await travel(action);
      if (action === "write" && broken) {
        broken = false;
        throw new Error("storage-error");
      }
    },
    async answer(method, to, params) {
      if (method === "thread.history") return historyPage(to, params.has(7) ? true : undefined);
      if (!method.startsWith("command.")) return;
      const id = params.get(3), dispatch = method === "command.dispatch", state = next, link = links, known = queuedOnce.has(id);
      if (dispatch) {
        if (text.has(id)) wrong.push("sent twice");
        if (!receipts().some(item => item.id === id)) wrong.push("sent without a receipt: " + params.get(7).get(1));
        text.set(id, params.get(7).get(1));
        sending.add(id);
      } else {
        looking.set(id, (looking.get(id) ?? 0) + 1);
        if (at === undefined && [...looking.values()].filter(Boolean).length > 2 + leaving) wrong.push("more than two lookups for the list");
      }
      try {
        await travel(method + " there");
        if (dispatch && state !== "refused" && !away) owner.set(id, state === "lost" ? "queued" : state);
        const lost = away || dispatch && (state === "lost" || state === "refused"), said = lost ? undefined : owner.get(id);
        await travel(method + " back");
        // Neither a dead link nor a computer that is away says what it has.
        if (link !== links) throw new Error("Disconnected");
        if (lost) throw new ReadError(WireErrorCode.ERR_PEER_OFFLINE);
        // An answer never takes back that a turn began.
        // Nor does "no record" to a question from before it was queued.
        if (heard.get(id) !== "dispatched" && (said || known || !queuedOnce.has(id))) heard.set(id, said ?? "unknown");
        if (said === "queued") queuedOnce.add(id);
        if (!said) throw new ReadError(WireErrorCode.ERR_RESOURCE_NOT_FOUND);
        return ownerAnswer(id, to, said);
      } finally {
        if (dispatch) sending.delete(id);
        else looking.set(id, looking.get(id) - 1);
      }
    } });
  receipts = () => [fixture.receipt()].flat().filter(Boolean);
  const { main, thread, tick, setAccess, disconnect, follow } = fixture;
  const line = document.getElementById("receipt");
  let leaving = 0;
  const drain = async () => {
    for (let round = 0; round < 80; round++) {
      while (scheduler.count()) {
        await scheduler.waitOne();
        await tick();
      }
      await tick(1000);
      if (!scheduler.count()) return;
    }
  };
  const button = name => [...line.querySelectorAll("button")].find(node => node.textContent === name);
  const leave = async () => {
    // What the thread asked is still out when the list asks.
    leaving = [...looking.values()].filter(Boolean).length;
    back();
    at = undefined;
    await tick();
  };
  const check = step => {
    expect({ step, wrong }).toEqual({ step, wrong: [] });
    expect(text.size).toBeLessThanOrEqual(taps);
    const written = document.querySelector("footer textarea").value;
    if (at !== undefined && written) expect({ step, written, in: at }).toEqual({ step, written, in: typed.get(written) });
    if (at !== undefined && button("Restore draft")) {
      const shown = line.querySelector("textarea")?.value;
      const [id] = [...text].find(([, value]) => value === shown) ?? [];
      expect({ step, shown, offered: sending.has(id) ? "while it is sent" : /^(queued|dispatched)$/.test(heard.get(id)) ? "after " + heard.get(id) : "" })
        .toEqual({ step, shown, offered: "" });
    }
    if (at === undefined) {
      const open = receipts().filter(({ id }) => !sending.has(id) && heard.get(id) !== "queued").map(({ thread }) => thread.title);
      for (const notice of notices(main)) expect({ step, notice, open: open.some(title => notice.includes(title)) }).toEqual({ step, notice, open: true });
    }
  };
  await drain();
  for (const step of steps) {
    if (step.op === "open") {
      if (at !== undefined) await leave();
      thread(names[at = step.at]).click();
    } else if (step.op === "back") {
      if (at !== undefined) await leave();
    } else if (step.op === "send") {
      if (at === undefined) continue;
      type("Reply " + ++words);
      typed.set("Reply " + words, at);
      document.querySelector("#delivery input[value=queue]").click();
      if (!sendBlocked()) taps++;
      next = step.answer;
      document.getElementById("send").click();
    } else if (step.op === "tap") {
      if (at !== undefined) button(step.name)?.click();
    } else if (step.op === "owner") {
      const id = receipts()[step.nth]?.id;
      if (owner.get(id) === "queued") owner.set(id, step.state);
    } else if (step.op === "step") {
      if (scheduler.count()) await scheduler.waitOne();
    } else if (step.op === "settle") await drain();
    else if (step.op === "refresh") {
      if (follow.mock.calls.length > links) await setAccess([7, 7]);
    } else if (step.op === "keychain") broken = true;
    else if (step.op === "away") away = step.away;
    else if (step.op === "link") {
      links++;
      disconnect(ownerId);
    }
    else await tick(step.ms);
    await tick();
    check(step);
  }
  broken = away = false;
  await drain();
  // The longest wait for a new link.
  await tick(32_000);
  await drain();
  if (at !== undefined) {
    // An open thread says what is true, and takes the next reply only past replies known to be queued.
    button("Back")?.click();
    // What its computer said while it was away does not open Send. Asking again does.
    button("Check delivery")?.click();
    await drain();
    type("Next");
    const open = receipts().filter(({ id, thread }) => thread.title === names[at] && heard.get(id) !== "queued").length;
    expect({ line: line.textContent, blocked: sendBlocked() }).toEqual({ line: open ? expect.stringMatching(/Resolve$/) : expect.not.stringMatching(/…$|Resolve/), blocked: !!open });
    await leave();
  }
  // A turn that began changes the list.
  await setAccess([7, 7]);
  await drain();
  // The longest pause between two checks is a minute.
  await tick(61_000);
  await drain();
  check("quiet");
  const held = receipts();
  expect(held.filter(({ id }) => owner.get(id) === "dispatched")).toEqual([]);
  expect(notices(main)).toHaveLength(new Set(held.filter(({ id }) => owner.get(id) !== "queued").map(({ thread }) => thread.title)).size);
}
it("sends once, offers nothing twice and names only what is unconfirmed, however the operator comes and goes", async () => {
  await fc.assert(fc.asyncProperty(fc.array(leaveStep, { minLength: 6, maxLength: 24, size: "max" }), fc.scheduler(), replayLeaving),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) });
}, Number(process.env.MBT_TIMEOUT ?? 5000));

// Cost: a refresh follows each change of a busy thread. The lookups of a whole
// turn must follow its refreshes, not refreshes times queued replies.
it.each([1, 4, 8].flatMap(replies => [20, 40].map(refreshes => [replies, refreshes])))(
  "bounds receipt lookups for %i queued replies over %i refreshes", async (replies, refreshes) => {
    const { thread, tick, send, routed, invalidateThread, held, set } = await queueingPhone();
    thread("Task A").click();
    await tick();
    for (let i = 0; i < replies; i++) await send("Reply " + i, "queue");
    routed.length = 0;
    for (let i = 0; i < refreshes; i++) {
      invalidateThread();
      await tick(400);
    }
    const count = method => routed.filter(([name]) => name === method).length;
    expect(count("thread.history")).toBe(refreshes);
    expect(count("command.receipt")).toBeLessThanOrEqual(2 * refreshes + replies);
    // The last change is still noticed when nothing else follows it.
    for (const item of held()) set(item, "dispatched");
    invalidateThread();
    await tick(400 * (replies + 1));
    expect(held()).toEqual([]);
  });

// Found at 300 runs: Restore draft puts the text back, and the operator types
// over it while its receipt is still being cleared. That is their choice.
it("lets the operator replace a draft they restored before its receipt clears", async () => {
  await replayViews([
    { op: "reply", text: "Reply", now: "dispatched", later: "dispatched" }, { op: "step" }, { op: "open", index: 0 }, { op: "settle" },
    { op: "resolve" }, { op: "type", text: "λ😀 two" }, { op: "settle" },
  ], inOrder());
});

// The iOS keyboard shrinks the visual viewport, not the window. Both the
// composer's cap and the reader's bottom pin must follow it.
function keyboardViewport() {
  let height = 800;
  return {
    beforeImport(win) {
      const visual = Object.defineProperty(new win.EventTarget(), "height", { get: () => height });
      Object.defineProperty(win, "visualViewport", { configurable: true, value: visual });
    },
    open(next = 500) {
      height = next;
      window.visualViewport.dispatchEvent(new window.Event("resize"));
    },
  };
}

it("refits a grown draft to the smaller cap when the keyboard opens", async () => {
  const keyboard = keyboardViewport();
  const { main, tick } = await phone({ beforeImport: keyboard.beforeImport });
  main.querySelector(".thread").click();
  await tick();
  const editor = document.querySelector("footer textarea");
  Object.defineProperty(editor, "scrollHeight", { configurable: true,
    get: () => (editor.style.height === "auto" ? 22 * editor.value.split("\n").length + 22 : 0) });
  type(Array.from({ length: 6 }, (_, i) => "line " + i).join("\n"));
  expect([editor.style.height, editor.style.overflowY]).toEqual(["154px", "hidden"]);
  keyboard.open();
  // Clipped at 132px with overflow hidden, the last line would be unreachable.
  expect([editor.style.height, editor.style.overflowY]).toEqual(["132px", "auto"]);
});

it("keeps a reader at the newest message when the keyboard shrinks the visual viewport", async () => {
  const keyboard = keyboardViewport();
  const { main, detail, tick } = await phone({ width: 8, beforeImport: keyboard.beforeImport });
  main.querySelector(".thread").click();
  await tick();
  const view = layout(detail);
  view.scroll(detail.scrollHeight);
  // WebKit fires no window resize for the keyboard.
  view.resize(200, false);
  keyboard.open();
  expect(detail.scrollTop).toBe(detail.scrollHeight - 200);
});

// The page binds as soon as its history arrives. A slower title read must
// not leave a window in which a pushed change costs another read.
it("binds pushed changes before a slow title read finishes", async () => {
  let release, slow = false;
  const { main, detail, tick, reads, push } = await phone({ header: () => slow && new Promise(resolve => { release = resolve; }) });
  main.querySelector(".thread").click();
  await tick();
  slow = true;
  const before = historyReads(reads);
  document.getElementById("refresh").click();
  await tick();
  expect(historyReads(reads)).toBe(before + 1);
  expect(push(item("u", "user", "While the title loads", true))).toBe(true);
  release();
  await tick(1000);
  expect(historyReads(reads)).toBe(before + 1);
  expect(detail.querySelector('[data-key="u"]')?.textContent).toContain("While the title loads");
});

// A blocker's reason covers an informational line only while it applies.
it("restores a failed turn's notice after a too-long draft is trimmed", async () => {
  const { main, tick } = await phone({ reply: id => ownerAnswer(id, ownerId, "failed") });
  main.querySelector(".thread").click();
  await tick();
  const receipt = document.getElementById("receipt");
  type("Reply");
  document.getElementById("send").click();
  await tick();
  const notice = "Turn failed. Draft restored. Check the thread before resending.";
  expect(receipt.textContent).toContain(notice);
  type("Reply" + "x".repeat(16385));
  expect(receipt.textContent).toBe("Too long to send · 16 KiB max");
  type("Reply");
  expect(receipt.textContent).toContain(notice);
  expect(receipt.className).toBe("fail");
});

it("lets Sent expire while a too-long reason covers it", async () => {
  const { main, tick } = await phone();
  main.querySelector(".thread").click();
  await tick();
  const receipt = document.getElementById("receipt");
  type("Reply");
  document.getElementById("send").click();
  await tick();
  expect(receipt.textContent).toBe("Sent");
  type("x".repeat(16385));
  await tick(4000);
  type("Short");
  expect(receipt.textContent).toBe("");
});

/** One thread with `text`, over a viewer whose localhost calls `link` answers. */
async function localhostThread({ text = "Preview at http://localhost:5173/app?tab=1#top", link, viewer = {} }) {
  const linkCalls = [];
  const view = await phone({
    history(_cursor, _limit, rows) { rows[0].set(3, text); },
    configureViewer(active) {
      const { read } = active;
      Object.assign(active, { links: true, ...viewer, read: async (method, params, owner) => {
        if (method !== "connect.link") return read(method, params, owner);
        linkCalls.push(params);
        return link(params);
      } });
    },
  });
  view.main.querySelector(".thread").click();
  await view.tick();
  const native = () => window.webkit.messageHandlers.phone.postMessage.mock.calls.map(([message]) => message).filter(message => message.page);
  const sheet = () => document.querySelector("dialog.forge-sheet");
  return { ...view, linkCalls, native, sheet, tap: async () => { view.detail.querySelector(".localhost-link").click(); await view.tick(); } };
}

it("makes localhost links tappable and leaves every other http address as text", async () => {
  const { detail } = await localhostThread({ link: () => new Map(), text: [
    "Bare http://localhost:5173/app, then [Preview](http://127.0.0.1:3000/) and https://localhost:8443.",
    "http://[::1]:4000/ http://app.localhost:9000/x http://192.168.1.4:80/ http://localhost.example.com/ http://evil-localhost:1/",
    "`http://localhost:1111/` http://user:secret@localhost:2222/",
  ].join("\n") });
  expect(Array.from(detail.querySelectorAll(".localhost-link"), node => [node.textContent, node.dataset.localhost])).toEqual([
    ["http://localhost:5173/app", "http://localhost:5173/app"], ["Preview", "http://127.0.0.1:3000/"],
    ["https://localhost:8443", "https://localhost:8443/"], ["http://[::1]:4000/", "http://[::1]:4000/"],
    ["http://app.localhost:9000/x", "http://app.localhost:9000/x"],
  ]);
  // The page that owns the bridge must never navigate to one.
  expect(detail.querySelector("a")).toBeNull();
  expect(detail.textContent).toContain("http://192.168.1.4:80/");
});

it("carries a tapped page's bytes both ways, and says why when the computer ends it", async () => {
  const pulls = [];
  const { tap, sheet, native, linkCalls, tick } = await localhostThread({ link(params) {
    if (params.get(1) === "open") return tuple(7);
    if (params.get(1) !== "pull") return new Map();
    const next = Promise.withResolvers();
    pulls.push(next);
    return next.promise;
  } });
  await tap();
  expect(linkCalls[0]).toEqual(tuple("open", tuple("0", "codex"), "http", "localhost", 5173));
  const [opened] = native();
  expect(opened).toEqual({ page: "open", id: expect.any(String), url: "http://localhost:5173/app?tab=1#top", computer: "Owner" });
  expect(sheet()).toBeNull();

  await window.localhostPage.receive(opened.id, 1, btoa("GET /"), false);
  expect(linkCalls.at(-1)).toEqual(tuple("push", 7, [tuple(1, Uint8Array.from(Buffer.from("GET /")))]));
  pulls.shift().resolve(tuple([tuple(1, Uint8Array.from(Buffer.from("Hello")), true)]));
  await tick();
  expect(native().slice(1)).toEqual([
    { page: "write", id: opened.id, stream: "1", data: btoa("Hello") }, { page: "end", id: opened.id, stream: "1" },
  ]);

  pulls.shift().reject(new ReadError(WireErrorCode.ERR_INVALID_REQUEST, "The computer that runs this thread stopped forwarding the port."));
  await tick();
  expect(native().at(-1)).toEqual({ page: "fail", id: opened.id, message: "The computer that runs this thread stopped forwarding the port." });
  window.localhostPage.closed(opened.id);
  await tap();
  expect(native().at(-1).page).toBe("open");
});

it("closes the port when the reader closes the page or leaves the thread", async () => {
  const { tap, native, linkCalls, tick } = await localhostThread({
    link: params => params.get(1) === "open" ? tuple(7) : params.get(1) === "pull" ? new Promise(() => {}) : new Map(),
  });
  const closes = () => linkCalls.filter(params => params.get(1) === "close").length;
  await tap();
  window.localhostPage.closed(native()[0].id);
  expect(closes()).toBe(1);
  await tap();
  document.getElementById("back").click();
  await tick(1000);
  expect(closes()).toBe(2);
  expect(native().at(-1)).toEqual({ page: "close", id: native().at(-2).id });
});

it("drops a page that opens after its sheet was closed", async () => {
  const gate = Promise.withResolvers();
  const { tap, sheet, native, linkCalls, tick } = await localhostThread({
    link: params => params.get(1) === "open" ? gate.promise : new Map(),
  });
  await tap();
  expect(sheet().textContent).toContain("Opening from Owner");
  sheet().querySelector(".sheet-done").click();
  gate.resolve(tuple(7));
  await tick();
  expect(linkCalls.at(-1)).toEqual(tuple("close", 7));
  expect(native()).toEqual([]);
});

it.each([
  ["the phone is read only", { scopes: 3 }, undefined, "paired as read only"],
  ["the computer is older", { links: false }, undefined, "Update PwrAgent on Owner"],
  ["the port is a system port", {}, "http://localhost/", "Port 80 cannot open here"],
])("explains instead of opening when %s", async (_name, viewer, text, reason) => {
  const { tap, sheet, linkCalls, native } = await localhostThread({ viewer, text, link: () => tuple(7) });
  await tap();
  expect(sheet().querySelector("[role=status]").textContent).toContain(reason);
  expect([linkCalls, native()]).toEqual([[], []]);
});

it("shows the owner's own refusal and tries again on request", async () => {
  let allowed = false;
  const { tap, sheet, native, tick } = await localhostThread({ link(params) {
    if (params.get(1) !== "open") return new Promise(() => {});
    if (!allowed) throw new ReadError(WireErrorCode.ERR_INVALID_REQUEST, "Port forwarding is disabled on the owning machine.");
    return tuple(7);
  } });
  await tap();
  expect(sheet().textContent).toContain("Port forwarding is disabled on the owning machine.");
  allowed = true;
  Array.from(sheet().querySelectorAll("button")).find(node => node.textContent === "Try again").click();
  await tick();
  expect(native()[0].page).toBe("open");
  expect(sheet()).toBeNull();
});

it("never leaks raw pwr_ instance IDs, ID suffixes, or opaque project keys across mixed owners and updates live", async () => {
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const peerBId = "pwr_10000002-aaaa-4bbb-8ccc-000000000002";
  const devId = "pwr_11111111-2222-4333-8444-555555555555";
  const localId = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const rawLeak = /pwr_[a-f0-9-]{8,}|000001|000002|555555|directory:|proj:|\/Users\//i;
  let peerAName = peerAId; // Pre-fix/older gateway forwarding raw peerId as label.
  let peerBName = undefined; // Pre-Tier2 / older gateway omitting owner name.
  let devName = "Workstation A / dev";
  let peerBProject = "directory:/Users/dev/work/beacon";
  const buildMeta = () => tuple([
    tuple(localId, "included"),
    tuple(peerAId, "included", 7, peerAName, 7),
    tuple(peerBId, "included", 7, peerBName, 7),
    tuple(devId, "included", 7, devName, 7),
  ], 90, localId, "Studio Mini");
  const makeRow = (owner, id, title, project, time, state = "review") => {
    const r = tuple(owner, tuple(id, undefined, undefined, title, undefined, 1, undefined, time)
      .set(17, "codex").set(18, state).set(19, false));
    if (project) r.get(2).set(20, project);
    return r;
  };
  let rev = 0;
  let seq = 0;
  const rows = () => [
    makeRow(peerAId, "t-spike", "Investigate telemetry spike", "atlas", 40, "running"),
    makeRow(localId, "t-rel", "Release checklist", "cobalt", 30, "review"),
    makeRow(peerBId, "t-pool", "Profile worker pool", peerBProject, 20, "review"),
    makeRow(devId, "t-dev", "Profile-scoped work", "cobalt", 10, "review"),
  ];
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const routed = [];
  const page = () => tuple(3, new Uint8Array(32).fill(rev), tuple(9, seq), undefined, undefined, rows()).set(10, buildMeta());
  const { main, detailStatus, tick } = await phone({
    label: "Studio Mini", page, followDashboard: follow,
    configureViewer(viewer) {
      viewer.routing = true;
      viewer.actions = true;
      viewer.scopes = 15;
      viewer.navigation = 5;
      const baseRead = viewer.read;
      viewer.read = async (method, params, owner) => {
        if (method === "collection.read" && !owner && params.get(1) === 1) return baseRead(method, params);
        routed.push([method, owner, params]);
        if (method === "collection.read" && params.get(1) === 2) {
          return new Map([
            [6, [tuple("proj:abc123", "directory:/Users/dev/work/private", "project"), tuple("proj:ok", "atlas", "project")]],
            [10, tuple([tuple("codex", "Codex")], "codex")],
          ]);
        }
        return tuple([tuple("m1", [tuple("m1", "assistant", "Output from " + owner, "message", 0)])], undefined, undefined, tuple(1, 0));
      };
    },
  });

  const text = main.textContent ?? "";
  expect(text).not.toMatch(rawLeak);
  expect(text).toContain("cobalt · Studio Mini");
  expect(text).toContain("atlas · Other computer");
  expect(text).toContain("Workstation A / dev");
  for (const row of main.querySelectorAll(".thread")) {
    expect(row.getAttribute("aria-label") ?? "").not.toMatch(rawLeak);
  }

  // Computers sheet & Projects drawer also stay free of opaque IDs.
  document.body.classList.add("compact");
  document.getElementById("status").click();
  await tick();
  expect(document.getElementById("computers-list").textContent).not.toMatch(rawLeak);
  document.getElementById("close-computers").click();

  document.getElementById("projects").click();
  await tick();
  expect(document.getElementById("project-list").textContent).not.toMatch(rawLeak);
  expect(document.getElementById("project-list").textContent).toContain("atlas");
  expect(document.getElementById("project-list").textContent).toContain("cobalt");
  document.getElementById("close-drawer").click();

  // New Thread sheet routes with exact opaque IDs while showing human labels.
  document.getElementById("new-thread").click();
  await tick();
  const sheet = document.getElementById("new-thread-sheet");
  const computerSelect = sheet.querySelector('select[aria-label="Computer"]');
  expect([...computerSelect.options].map(o => o.text).join(" ")).not.toMatch(rawLeak);
  expect([...computerSelect.options].map(o => o.value)).toContain(peerAId);
  computerSelect.value = peerAId;
  computerSelect.onchange();
  await tick();
  const projectSelect = sheet.querySelector('select[aria-label="Project"]');
  expect([...projectSelect.options].map(o => o.text).join(" ")).not.toMatch(rawLeak);
  expect([...projectSelect.options].map(o => o.value)).toContain("proj:abc123");
  document.getElementById("close-new-thread").click();

  // Opening the remote thread still routes using exact internal peerAId, and updates when real names arrive.
  const spikeRow = [...main.querySelectorAll(".thread")].find(node => node.textContent.includes("Investigate telemetry spike"));
  spikeRow.click();
  await tick();
  expect(routed.some(([method, owner, params]) => method === "thread.history" && owner === peerAId && params.get(1).get(1) === "t-spike")).toBe(true);
  expect(detailStatus.textContent).not.toMatch(rawLeak);
  expect(detailStatus.textContent).toContain("Other computer");

  // Metadata arrives in a live dashboard batch: both open detail status and list update immediately.
  peerAName = "Workstation A";
  peerBName = "Workstation B";
  peerBProject = "beacon";
  rev++;
  const nextSeq = seq + 1;
  const order = rows().map(r => tuple(r.get(1), "codex", r.get(2).get(1)));
  const change = tuple(new Uint8Array(32).fill(rev), order, rows(), buildMeta());
  follow.mock.calls[0][1].batch(tuple(1, seq, nextSeq, [change], undefined, 9));
  seq = nextSeq;
  await tick();
  expect(detailStatus.textContent).toContain("Workstation A");
  expect(main.textContent).toContain("atlas · Workstation A");
  expect(main.textContent).toContain("beacon · Workstation B");

  // If a subsequent update temporarily omits peerAName (offline/older delta), retain the verified human name.
  peerAName = undefined;
  rev++;
  const retainSeq = seq + 1;
  const retainChange = tuple(new Uint8Array(32).fill(rev), order, rows(), buildMeta());
  follow.mock.calls[0][1].batch(tuple(1, seq, retainSeq, [retainChange], undefined, 9));
  seq = retainSeq;
  await tick();
  expect(main.textContent).toContain("atlas · Workstation A");
  expect(main.textContent).not.toMatch(rawLeak);
});

it("never opens a neighbor thread during live reorders, touch retargeting, row removal, or out-of-order detail reads", async () => {
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const localId = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const meta = tuple([tuple(localId, "included"), tuple(peerAId, "included", 7, "Workstation A", 7)], 90, localId, "Studio Mini");
  const makeRow = (owner, id, title, project, time, state = "review") =>
    tuple(owner, tuple(id, undefined, undefined, title, undefined, 1, undefined, time)
      .set(17, "codex").set(18, state).set(19, false).set(20, project));
  let currentRows = [
    makeRow(localId, "same-id", "Release checklist", "cobalt", 30, "review"),
    makeRow(peerAId, "same-id", "Investigate telemetry spike", "atlas", 20, "running"),
    makeRow(localId, "below-id", "Pin onboarding proposal", "cobalt", 10, "review"),
  ];
  let rev = 0;
  let seq = 0;
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const pendingReads = [];
  const routed = [];
  const page = () => tuple(3, new Uint8Array(32).fill(rev), tuple(9, seq), undefined, undefined, currentRows).set(10, meta);
  const { main, detail, detailTitle, tick } = await phone({
    label: "Studio Mini", page, followDashboard: follow,
    configureViewer(viewer) {
      viewer.routing = true;
      viewer.actions = true;
      viewer.scopes = 7;
      const baseRead = viewer.read;
      viewer.read = async (method, params, owner) => {
        if (method === "collection.read" && !owner && params.get(1) === 1 && params.get(2).get(1) === "gateway") {
          return baseRead(method, params);
        }
        if (method === "collection.read" && !owner && params.get(2).get(1) === "exact") {
          const key = params.get(2).get(3);
          const match = currentRows.find(r => r.get(1) === localId && r.get(2).get(1) === key.get(1));
          return new Map([[6, [tuple(key.get(1), undefined, undefined, String(match?.get(2).get(4) ?? "Thread")).set(17, key.get(2))]]]);
        }
        routed.push([method, owner, method === "thread.history" ? params.get(1).get(1) : undefined]);
        if (method === "thread.history") {
          const deferred = Promise.withResolvers();
          pendingReads.push({ owner, threadId: params.get(1).get(1), deferred });
          return deferred.promise;
        }
        return baseRead(method, params);
      };
    },
  });

  const findRow = title => [...main.querySelectorAll(".thread")].find(node => node.textContent.includes(title));
  const spikeBefore = findRow("Investigate telemetry spike");
  const aboveBefore = findRow("Release checklist");
  expect(spikeBefore).toBeTruthy();

  // 1. Live reorder arrives while finger is down on the middle row: DOM node stays stable and click opens the pressed row.
  spikeBefore.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  currentRows = [
    makeRow(localId, "below-id", "Pin onboarding proposal", "cobalt", 50, "review"),
    makeRow(localId, "same-id", "Release checklist", "cobalt", 40, "review"),
    makeRow(peerAId, "same-id", "Investigate telemetry spike", "atlas", 25, "running"),
  ];
  rev++;
  const batch1 = tuple(new Uint8Array(32).fill(rev),
    currentRows.map(r => tuple(r.get(1), "codex", r.get(2).get(1))), currentRows, meta);
  follow.mock.calls[0][1].batch(tuple(1, seq, ++seq, [batch1], undefined, 9));
  expect(spikeBefore.isConnected).toBe(true);
  // Click lands on the pressed button: must open Investigate telemetry spike on peerAId, never a neighbor.
  spikeBefore.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
  spikeBefore.click();
  await tick();
  expect(detailTitle.textContent).toBe("Investigate telemetry spike");
  expect(routed.at(-1)).toEqual(["thread.history", peerAId, "same-id"]);
  // Go back and verify deferred reorder was applied cleanly and kept the same button node in place.
  document.getElementById("back").click();
  await tick();
  expect(findRow("Investigate telemetry spike")).toBe(spikeBefore);

  // 2. Retargeted click: pointerdown on Investigate, click delivered to neighbor above -> MUST NOT open neighbor!
  routed.length = 0;
  spikeBefore.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  spikeBefore.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
  aboveBefore.click();
  await tick();
  expect(document.getElementById("detail").hidden).toBe(true);
  expect(routed).toEqual([]);

  // 3. Row disappears before click: clicking detached/vanished row never falls back to a neighbor.
  const belowRow = findRow("Pin onboarding proposal");
  currentRows = [
    makeRow(localId, "same-id", "Release checklist", "cobalt", 60, "review"),
    makeRow(peerAId, "same-id", "Investigate telemetry spike", "atlas", 25, "running"),
  ];
  rev++;
  const batch2 = tuple(new Uint8Array(32).fill(rev),
    currentRows.map(r => tuple(r.get(1), "codex", r.get(2).get(1))), currentRows, meta);
  follow.mock.calls[0][1].batch(tuple(1, seq, ++seq, [batch2], undefined, 9));
  belowRow.click();
  await tick();
  expect(document.getElementById("detail").hidden).toBe(true);
  expect(routed).toEqual([]);

  // 4. Out-of-order async detail reads (select A -> B, A resolves AFTER B): B stays rendered, A never overwrites B.
  pendingReads.length = 0;
  findRow("Investigate telemetry spike").click();
  await tick();
  const readA = pendingReads[0];
  expect(readA.owner).toBe(peerAId);
  document.getElementById("back").click();
  await tick();
  findRow("Release checklist").click();
  await tick();
  const readB = pendingReads[1];
  expect(readB.owner).toBeUndefined();
  readB.deferred.resolve(tuple([tuple("mb", [tuple("mb", "assistant", "Transcript for Release B", "message", 0)])], undefined, undefined, tuple(1, 0)));
  await tick();
  readA.deferred.resolve(tuple([tuple("ma", [tuple("ma", "assistant", "STALE Transcript for Telemetry A", "message", 0)])], undefined, undefined, tuple(1, 0)));
  await tick();
  expect(detailTitle.textContent).toBe("Release checklist");
  expect(detail.textContent).toContain("Transcript for Release B");
  expect(detail.textContent).not.toContain("STALE Transcript for Telemetry A");
});

it("does not block explicit user navigation during post-release hold and ignores duplicate clicks once detail is open", async () => {
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const localId = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const meta = tuple([tuple(localId, "included"), tuple(peerAId, "included", 7, "Workstation A", 7)], 90, localId, "Studio Mini");
  const makeRow = (owner, id, title, project, time) =>
    tuple(owner, tuple(id, undefined, undefined, title, undefined, 1, undefined, time)
      .set(17, "codex").set(18, "review").set(19, false).set(20, project));
  const rows = [
    makeRow(localId, "t-1", "Release checklist", "cobalt", 30),
    makeRow(peerAId, "t-2", "Investigate telemetry spike", "atlas", 20),
  ];
  const routed = [];
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const page = () => tuple(3, new Uint8Array(32), tuple(9, 0), undefined, undefined, rows).set(10, meta);
  const { main, detailTitle, tick } = await phone({
    label: "Studio Mini", page, followDashboard: follow,
    configureViewer(viewer) {
      viewer.routing = true;
      viewer.actions = true;
      viewer.scopes = 7;
      const baseRead = viewer.read;
      viewer.read = async (method, params, owner) => {
        if (method === "collection.read" && !owner && params.get(1) === 1 && params.get(2).get(1) === "gateway") {
          return baseRead(method, params);
        }
        if (method === "collection.read" && !owner && params.get(2).get(1) === "exact") {
          return new Map([[6, [tuple("t-1", undefined, undefined, "Release checklist").set(17, "codex")]]]);
        }
        if (method === "thread.history") {
          routed.push({ owner: owner ?? localId, id: params.get(1).get(1) });
          return tuple([tuple("m1", [tuple("m1", "assistant", "ok", "message", 0)])], undefined, undefined, tuple(1, 0));
        }
        return baseRead(method, params);
      };
    },
  });

  const first = [...main.querySelectorAll("button.thread")][0];
  const second = [...main.querySelectorAll("button.thread")][1];
  expect(first).toBeTruthy();
  expect(second).toBeTruthy();
  // 1. User starts pressing a row, lifts finger (entering 80ms release hold), and immediately switches to Attention tab.
  first.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  first.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
  document.querySelector('[data-tab="Attention"]').click();
  expect(document.getElementById("title").textContent).toBe("Attention");

  // Switch back to Threads and open the first row.
  document.querySelector('[data-tab="Threads"]').click();
  await tick();
  routed.length = 0;
  [...main.querySelectorAll("button.thread")][0].click();
  await tick();
  expect(detailTitle.textContent).toBe("Release checklist");
  expect(routed).toEqual([{ owner: localId, id: "t-1" }]);

  // 2. While detail pane is already open, a stray/queued click on a second list row must NOT hijack navigation.
  second.click();
  await tick();
  expect(detailTitle.textContent).toBe("Release checklist");
  expect(routed).toEqual([{ owner: localId, id: "t-1" }]);

  // 3. Holding pointer >600ms and releasing without clicking clears lastPressedKey so a later
  // keyboard/VoiceOver click on another row works, and non-primary pointerup does not clear a primary hold.
  document.getElementById("back").click();
  await tick();
  routed.length = 0;
  const rowsAfterBack = [...main.querySelectorAll("button.thread")];
  rowsAfterBack[0].dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
  const secondaryUp = new window.Event("pointerup", { bubbles: true });
  Object.defineProperty(secondaryUp, "isPrimary", { value: false });
  window.dispatchEvent(secondaryUp);
  // Still held after non-primary pointerup: advancing past 600ms hold timeout then lifting primary clears lastPressedKey.
  await tick(650);
  window.dispatchEvent(new window.Event("pointerup", { bubbles: true }));
  await tick(100);
  rowsAfterBack[1].click();
  await tick();
  expect(detailTitle.textContent).toBe("Investigate telemetry spike");
  expect(routed).toEqual([{ owner: peerAId, id: "t-2" }]);
});

it("disambiguates colliding remote computer names across paired gateways and avoids duplicate picker or sheet labels", async () => {
  const localA = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const localB = "pwr_bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
  const remoteOnA = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const unnamedOnA = "pwr_10000003-aaaa-4bbb-8ccc-000000000003";
  const unnamedOnB = "pwr_10000002-aaaa-4bbb-8ccc-000000000002";
  const rawLeak = /pwr_[a-f0-9-]{8,}|000001|000002|000003/i;
  const row = (owner, id, title, updated) =>
    tuple(owner, tuple(id, undefined, undefined, title, undefined, 1, undefined, updated)
      .set(17, "codex").set(18, "review").set(19, false).set(20, "cobalt"));

  // Multi-gateway setup: Gateway A ("Studio Mini") exposes a remote named "Build Box"
  // (colliding with paired Gateway B!) plus an unnamed remote, and Gateway B ("Build Box")
  // also exposes an unnamed remote. Every computer-picker and Computers-sheet entry must be
  // distinct, human-readable, and free of raw IDs.
  const metaA = tuple([
    tuple(localA, "included"),
    tuple(remoteOnA, "included", 7, "Build Box", 7),
    tuple(unnamedOnA, "included", 7, undefined, 7),
  ], 90, localA, "Studio Mini");
  const metaB = tuple([
    tuple(localB, "included"),
    tuple(unnamedOnB, "included", 7, undefined, 7),
  ], 90, localB, "Build Box");
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const { main, tick } = await phone({
    label: "Studio Mini",
    extra: [{ id: officeId, hostname: "b.example.com", label: "Build Box", key: "B".repeat(43), team: "team.cloudflareaccess.com", device: phoneKey, protocol: 3, provisioned: true }],
    followDashboard: follow,
    page: (_result, _cursor, hostId) => hostId === ownerId
      ? tuple(3, new Uint8Array(32), tuple(9, 0), undefined, undefined, [
        row(localA, "t-a", "A thread", 40),
        row(remoteOnA, "t-ra", "RA thread", 30),
        row(unnamedOnA, "t-ua", "UA thread", 25),
      ]).set(10, metaA)
      : tuple(3, new Uint8Array(32), tuple(9, 0), undefined, undefined, [
        row(localB, "t-b", "B thread", 20),
        row(unnamedOnB, "t-rb", "RB thread", 10),
      ]).set(10, metaB),
    configureViewer(viewer) {
      viewer.routing = true;
      viewer.actions = true;
      viewer.scopes = 7;
    },
  });
  const picker = document.querySelector('select[aria-label="Filter by computer"]');
  expect(picker).toBeTruthy();
  const optionTexts = [...picker.options].map(o => o.text);
  expect(optionTexts.join(" ")).not.toMatch(rawLeak);
  const folded = optionTexts.map(t => t.toLowerCase());
  expect(new Set(folded).size).toBe(folded.length);
  expect(main.textContent).not.toMatch(rawLeak);

  // Computers sheet also shows distinct human names without colliding with paired gateways.
  document.body.classList.add("compact");
  document.getElementById("status").click();
  await tick();
  const sheetNames = [...document.querySelectorAll("#computers-list strong")].map(n => n.textContent ?? "");
  expect(sheetNames.join(" ")).not.toMatch(rawLeak);
  expect(new Set(sheetNames.map(t => t.toLowerCase())).size).toBe(sheetNames.length);
  document.getElementById("close-computers").click();
  await tick();

  // Filter by remoteOnA (retained name "Build Box", colliding with paired Gateway B), then stop listing it
  // in Gateway A's live batch: the retained filter entry in the computer picker must remain disambiguated.
  picker.value = remoteOnA;
  picker.onchange();
  await tick();
  const droppedMetaA = tuple([
    tuple(localA, "included"),
    tuple(unnamedOnA, "included", 7, undefined, 7),
  ], 90, localA, "Studio Mini");
  const droppedRowsA = [
    row(localA, "t-a", "A thread", 40),
    row(unnamedOnA, "t-ua", "UA thread", 25),
  ];
  const dropChange = tuple(new Uint8Array(32).fill(2),
    droppedRowsA.map(r => tuple(r.get(1), "codex", r.get(2).get(1))), droppedRowsA, droppedMetaA);
  follow.mock.calls[0][1].batch(tuple(1, 0, 1, [dropChange], undefined, 9));
  await tick();
  const afterDropTexts = [...picker.options].map(o => o.text);
  expect(afterDropTexts.join(" ")).not.toMatch(rawLeak);
  const afterDropFolded = afterDropTexts.map(t => t.toLowerCase());
  expect(new Set(afterDropFolded).size).toBe(afterDropFolded.length);

  // A computer that never had a usable name leaves nothing to retain. It still gets words of its own.
  picker.value = unnamedOnA;
  picker.onchange();
  await tick();
  const lastRows = [droppedRowsA[0]];
  follow.mock.calls[0][1].batch(tuple(1, 1, 2, [tuple(new Uint8Array(32).fill(3),
    lastRows.map(r => tuple(r.get(1), "codex", r.get(2).get(1))), lastRows,
    tuple([tuple(localA, "included")], 90, localA, "Studio Mini"))], undefined, 9));
  await tick();
  expect(picker.selectedOptions[0].text).toBe("Unknown computer");
});

it("scaling: single-row live dashboard updates mutate O(1) DOM row nodes independent of list size", async () => {
  const localId = "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const peerAId = "pwr_10000001-aaaa-4bbb-8ccc-000000000001";
  const meta = tuple([tuple(localId, "included"), tuple(peerAId, "included", 7, "Workstation A", 7)], 90, localId, "Studio Mini");
  const N = 80;
  const specs = Array.from({ length: N }, (_, i) => ({
    owner: i % 2 === 0 ? localId : peerAId,
    id: `t-${i}`,
    title: `Task ${i}`,
    project: i % 2 === 0 ? "cobalt" : "atlas",
    updated: 1000 - i,
  }));
  const buildRows = () => [...specs]
    .sort((a, b) => b.updated - a.updated)
    .map(s => tuple(s.owner, tuple(s.id, undefined, undefined, s.title, undefined, 1, undefined, s.updated)
      .set(17, "codex").set(18, "review").set(19, false).set(20, s.project)));
  let rev = 0;
  let seq = 0;
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const page = () => tuple(3, new Uint8Array(32).fill(rev), tuple(9, seq), undefined, undefined, buildRows()).set(10, meta);
  const { main, tick } = await phone({
    label: "Studio Mini", page, followDashboard: follow,
    configureViewer(viewer) {
      viewer.routing = true;
      viewer.actions = true;
      viewer.scopes = 7;
    },
  });
  const beforeNodes = new Map([...main.querySelectorAll("button.thread")].map(n => [n.dataset.key, n]));
  expect(beforeNodes.size).toBe(N);
  let replaceCount = 0;
  for (const node of beforeNodes.values()) {
    const orig = node.replaceChildren.bind(node);
    node.replaceChildren = (...args) => { replaceCount++; return orig(...args); };
  }
  // Apply 8 single-row updates (moving one row to the top with a new title each time).
  for (let step = 0; step < 8; step++) {
    specs[step].title = `Task ${step} updated`;
    specs[step].updated = 2000 + step;
    rev++;
    const rows = buildRows();
    const order = rows.map(r => tuple(r.get(1), "codex", r.get(2).get(1)));
    const change = tuple(new Uint8Array(32).fill(rev), order, rows, meta);
    follow.mock.calls[0][1].batch(tuple(1, seq, ++seq, [change], undefined, 9));
    await tick();
  }
  // Only the 8 updated rows should rebuild DOM children; all N=80 <button> identities remain intact!
  expect(replaceCount).toBe(8);
  for (const [key, node] of beforeNodes) {
    expect(node.isConnected).toBe(true);
    expect(main.querySelector(`button.thread[data-key='${key.replace(/'/g, "\\'")}']`)).toBe(node);
  }
});

// What the phone keeps, and what takes it away again.
const savedIn = store => [...store.copies.values()].map(({ pairing, key }) => pairing.split(".").slice(2).concat(key).join(" "))
  .filter(name => name !== "app").sort();
const onDisk = store => JSON.stringify([...store.copies.values()].map(copy => [copy.meta, ...[...copy.rows.values()].map(({ body }) => body)]));

it("shows its lists and the open thread from storage before any connection, and says how old they are", async () => {
  const store = savedStore();
  const first = await phone({ store });
  first.main.querySelector(".thread").click();
  await first.tick(1);
  expect(first.detail.querySelectorAll("article")).toHaveLength(3);
  visibility(true);
  await first.tick(10);
  resetPage();
  // Nothing answers this time.
  const { main, detail, detailStatus, detailTitle, tick } = await phone({ store, configureViewer() { throw new Error("Offline"); } });
  expect(main.querySelectorAll(".thread")).toHaveLength(3);
  expect(detailTitle.textContent).toBe("Thread 0");
  expect(detail.querySelectorAll("article")).toHaveLength(3);
  expect(detailStatus.textContent).toMatch(/^Offline · Saved copy from .+ · Reconnecting…$/);
  expect(detailStatus.dataset.tone).toBe("away");
  await tick(600000);
  expect(detail.querySelectorAll("article")).toHaveLength(3);
});

it("restores an unsent draft offline without a saved transcript copy, keeps empty threads closed, and applies read-only on reconnect", async () => {
  const store = savedStore(), local = new Map();
  let holdHistory = true;
  const first = await phone({
    store,
    local,
    configureViewer(viewer) {
      const read = viewer.read;
      viewer.read = (method, args) => method === "thread.history" && holdHistory ? new Promise(() => {}) : read(method, args);
    },
  });
  first.main.querySelector(".thread").click();
  await first.tick(1);
  // The composer opened before thread.history answered.
  expect(document.querySelector("footer").hidden).toBe(false);
  const firstEditor = document.querySelector("footer textarea");
  firstEditor.value = "Unsent before history";
  firstEditor.dispatchEvent(new window.Event("input"));
  visibility(true);
  await first.tick(10);
  // Only the app place and list were saved; the thread itself has no saved copy yet.
  expect(savedIn(store)).toEqual(["list"]);
  expect(local.get(ownerId)).toContain("Unsent before history");
  resetPage();

  // Restart offline: the draft still opens editable, without claiming a saved transcript copy.
  let online = false;
  const second = await phone({
    store,
    local,
    configureViewer(viewer) {
      if (!online) throw new Error("Offline");
      viewer.scopes = 3;
    },
  });
  expect(second.detailTitle.textContent).toBe("Thread 0");
  expect(document.querySelector("footer").hidden).toBe(false);
  expect(readOnly()).toBe(false);
  expect(document.querySelector("footer textarea").value).toBe("Unsent before history");
  expect(document.getElementById("receipt").textContent).toBe("Not connected. Your draft stays on this iPhone.");
  expect(second.detail.textContent).not.toContain("No messages yet.");
  expect(second.detailStatus.textContent).not.toContain("Saved copy");

  // A thread with neither a saved copy nor a draft keeps its composer closed while offline.
  back();
  await second.tick(1);
  second.main.querySelectorAll(".thread")[1].click();
  await second.tick(1);
  expect(second.detailTitle.textContent).toBe("Thread 1");
  expect(document.querySelector("footer").hidden).toBe(true);

  // Returning to Thread 0 offline still restores its draft, and a read-only reconnect immediately enforces read-only.
  back();
  await second.tick(1);
  second.main.querySelectorAll(".thread")[0].click();
  await second.tick(1);
  expect(document.querySelector("footer").hidden).toBe(false);
  expect(readOnly()).toBe(false);
  expect(document.querySelector("footer textarea").value).toBe("Unsent before history");

  holdHistory = false;
  online = true;
  await second.tick(35000);
  expect(document.querySelector("footer").hidden).toBe(false);
  expect(readOnly()).toBe(true);
  expect(document.querySelector("footer textarea").value).toBe("Unsent before history");
  expect(document.getElementById("send").getAttribute("aria-disabled")).toBe("true");
});

it("keeps a saved read-only thread read-only when openDraft races ahead of store.read", async () => {
  const store = savedStore(), local = new Map();
  // Seed a saved read-only transcript copy alongside an unsent local draft.
  const first = await phone({ store, local });
  first.main.querySelector(".thread").click();
  await first.tick(1);
  const editor = document.querySelector("footer textarea");
  editor.value = "Draft before downgrade";
  editor.dispatchEvent(new window.Event("input"));
  first.downgrade(3);
  await first.tick(1000);
  expect(readOnly()).toBe(true);
  visibility(true);
  await first.tick(10);
  resetPage();

  // On offline restart, delay the thread's Saved read so readLocal completes first while connecting.
  let releaseSavedRead;
  const savedReadHeld = new Promise(resolve => { releaseSavedRead = resolve; });
  const pendingConnect = new Promise(() => {});
  await phone({
    store,
    local,
    beforeImport(window) {
      const { postMessage } = window.webkit.messageHandlers.phone;
      window.webkit.messageHandlers.phone.postMessage = async message => {
        if (message.action === "open") return pendingConnect;
        if (message.saved === "read" && message.pairing !== "app" && message.key !== "list") {
          await savedReadHeld;
        }
        return postMessage(message);
      };
    },
  });
  // Before store.read resolves, openDraft must not flash an editable composer.
  expect(document.querySelector("footer").hidden).toBe(true);
  releaseSavedRead();
  await vi.advanceTimersByTimeAsync(10);
  expect(document.querySelector("footer").hidden).toBe(false);
  expect(readOnly()).toBe(true);
  expect(document.querySelector("footer textarea").value).toBe("Draft before downgrade");
});

it("respects known read-only remote owner access when restoring an offline draft without a saved copy", async () => {
  const store = savedStore(), local = new Map();
  const first = await remotePhone({ store, local, access: [7, 7] });
  first.thread("Task A").click();
  await first.tick(1);
  const editor = document.querySelector("footer textarea");
  editor.value = "Remote draft";
  editor.dispatchEvent(new window.Event("input"));
  await first.setAccess([3, 7]);
  await first.tick(1);
  visibility(true);
  await first.tick(10);
  // Drop the thread's saved copy so offline restart relies on the saved dashboard list + local draft.
  for (const [key, copy] of [...store.copies]) if (copy.pairing !== "app" && copy.key !== "list") store.copies.delete(key);
  resetPage();

  const second = await phone({ store, local, configureViewer() { throw new Error("Offline"); } });
  expect(second.detailTitle.textContent).toBe("Task A");
  expect(document.querySelector("footer").hidden).toBe(false);
  expect(readOnly()).toBe(true);
  expect(document.querySelector("footer textarea").value).toBe("Remote draft");
});

it("keeps the saved thread on screen while Cloudflare wants a sign-in", async () => {
  const store = savedStore();
  const first = await phone({ store });
  first.main.querySelector(".thread").click();
  await first.tick(1);
  visibility(true);
  await first.tick(10);
  resetPage();
  const { detail, detailStatus } = await phone({ store, beforeImport(window) {
    const { postMessage } = window.webkit.messageHandlers.phone;
    window.webkit.messageHandlers.phone.postMessage = async message => message.action === "open" ? "sign-in" : postMessage(message);
  } });
  expect(detail.querySelectorAll("article")).toHaveLength(3);
  expect(detail.querySelector(".sign-in button").textContent).toBe("Sign in");
  expect(detailStatus.textContent).toMatch(/^Cloudflare sign-in required · Saved copy from /);
});

it("deletes nothing on a read-only grant or a lost connection, and everything below read access", async () => {
  const store = savedStore();
  const { main, detail, tick, downgrade, disconnect } = await phone({ store });
  main.querySelector(".thread").click();
  await tick(40000);
  const kept = savedIn(store);
  expect(kept).toHaveLength(2);
  downgrade(3);
  await tick(1000);
  expect(savedIn(store)).toEqual(kept);
  disconnect(ownerId);
  await tick(100000);
  expect(savedIn(store)).toEqual(kept);
  expect(detail.querySelectorAll("article")).toHaveLength(3);
  downgrade(1);
  await tick(100000);
  expect(savedIn(store)).toEqual([]);
  expect(detail.querySelector("article")).toBeNull();
  // Leaving the view must not write it again.
  document.getElementById("back").click();
  visibility(true);
  await tick(10000);
  expect(savedIn(store)).toEqual([]);
});

it("deletes only the thread whose owner refused it", async () => {
  const store = savedStore();
  let refusing = false;
  const { thread, tick, detail, invalidateThread } = await remotePhone({ store,
    answer(method) { if (refusing && method === "thread.history") throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED); } });
  for (const title of ["Task B", "Task A"]) {
    if (title === "Task A") back();
    thread(title).click();
    await tick(1);
  }
  expect(onDisk(store)).toContain("From remote-a");
  refusing = true;
  invalidateThread();
  await tick(500);
  expect(detail.textContent).not.toContain("From remote-a");
  expect(onDisk(store)).not.toContain("From remote-a");
  expect(onDisk(store)).toContain("From remote-b");
});

it("deletes the threads of one computer when it stops letting this iPhone read it", async () => {
  const store = savedStore();
  const { thread, tick, setAccess } = await remotePhone({ store });
  for (const title of ["Task A", "Task B"]) {
    thread(title).click();
    await tick(1);
    back();
    await tick(1);
  }
  await setAccess([3, 7]);
  await tick(1);
  expect(onDisk(store)).toContain("From remote-a");
  await setAccess([undefined, 7]);
  await tick(1);
  expect(onDisk(store)).not.toContain("From remote-a");
  expect(onDisk(store)).toContain("From remote-b");
});

it("never finds what an earlier pairing with the same computer saved", async () => {
  const store = savedStore();
  const first = await phone({ store });
  first.main.querySelector(".thread").click();
  await first.tick(1);
  visibility(true);
  await first.tick(10);
  resetPage();
  const { main } = await phone({ store, device: "C".repeat(43), configureViewer() { throw new Error("Offline"); } });
  expect(main.querySelectorAll(".thread")).toHaveLength(0);
  expect(savedIn(store)).toEqual([]);
});

it("writes a streamed answer every few seconds and at the end of its turn, never for each piece", async () => {
  const store = savedStore(), writes = vi.fn(), handle = store.handle;
  store.handle = message => {
    if (message.saved === "put" && message.key !== "app" && message.key !== "list") writes(JSON.parse(message.data));
    return handle(message);
  };
  const { main, tick, push } = await phone({ store });
  main.querySelector(".thread").click();
  await tick(1000);
  writes.mockClear();
  push({ kind: "turn", fresh: true }, answer("new", "Start", true));
  // One minute of text, ten pieces a second.
  for (let i = 0; i < 600; i++) {
    push(answer("new", " word", false));
    await tick(100);
  }
  push({ kind: "turn", fresh: false });
  await tick(1);
  expect(writes.mock.calls.length).toBeLessThanOrEqual(13);
  // Each writes the one message that grew, not the thread.
  expect(writes.mock.calls.every(([{ rows, replace }]) => rows.length <= 1 && !replace)).toBe(true);
  expect(onDisk(store)).toContain("Start" + " word".repeat(600));
});

it("waits for approval while the computer does not know the new iPhone yet", async () => {
  const { tick, detailStatus, opens } = await phone({ configureViewer() {
    openViewer.mock.calls.at(-1)[1].socket.removed = true;
    throw new Error("Removed");
  } });
  const before = opens();
  await window.pairPhone("pwragent-mobile://pair?" + new URLSearchParams({
    id: officeId, key: "B".repeat(43), nonce: "N".repeat(32), access: "oauth",
    team: "team.cloudflareaccess.com", host: "test.example.com", expires: String(Date.now() + 60000),
  }));
  document.querySelector("#detail-main button.primary").click();
  await tick(10000);
  expect(detailStatus.textContent).toBe("Waiting for approval…");
  expect(opens() - before).toBeGreaterThan(2);
});

it("keeps the saved list while a dashboard is rebuilt and then lost", async () => {
  const store = savedStore();
  const { thread, tick, follow, disconnect } = await remotePhone({ store });
  expect(thread("Task A")).toBeDefined();
  // The write from before the rebuild is still waiting. The rebuild never ends.
  // A gateway says this when a computer behind it left or changed access.
  follow.mock.calls.at(-1)[1].reset(new ReadError(WireErrorCode.ERR_SCOPE_DENIED));
  expect(thread("Task A")).toBeUndefined();
  openViewer.mockImplementation(async () => { throw new Error("Offline"); });
  disconnect(ownerId);
  await tick(40000);
  expect(onDisk(store)).toContain("Task A");
});

it("draws a thread's to-dos for the connection it has now", async () => {
  const { thread, tick, disconnect, routed } = await remotePhone({ scopes: 15, versions: [7, 7], navigation: 5, todos: 1, answer: actionsAnswer() });
  thread("Task A").click();
  await tick();
  const card = document.querySelector("#detail-todos .todo-card");
  expect(card).not.toBeNull();
  disconnect(ownerId);
  await tick(3000);
  expect(routed.length).toBeGreaterThan(2);
  const now = document.querySelector("#detail-todos .todo-card");
  expect(now).not.toBeNull();
  expect(now).not.toBe(card);
});

it("opens the list when the saved place cannot be opened", async () => {
  const store = savedStore();
  store.handle({ saved: "put", pairing: "app", key: "app", data: JSON.stringify({ at: Date.now(), replace: true, remove: [], rows: [],
    meta: JSON.stringify({ at: Date.now(), tab: "Threads", thread: { host: ownerId, thread: null } }) }) });
  const { main } = await phone({ store });
  expect(document.getElementById("title").textContent).toBe("Threads");
  expect(main.querySelectorAll(".thread")).toHaveLength(3);
});

const threadUrl = (id, query = "backend=codex") => "pwragent://thread/" + id + "?" + query;
const card = () => document.querySelector("dialog.forge-sheet");
function touch(node, type, at = {}) {
  node.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true }), { isPrimary: true, button: 0, clientX: 200, clientY: 200, ...at }));
}

/** An open thread "0" whose messages hold thread links. */
async function linkedThread(texts, options = {}) {
  const view = await phone({ history(_cursor, _limit, rows) {
    for (const [i, text] of texts.entries()) rows[i].set(3, text);
  }, ...options });
  view.main.querySelector(".thread").click();
  await view.tick();
  const histories = () => view.calls.filter(([, method]) => method === "thread.history").map(([, , id]) => id);
  return { ...view, histories, chips: () => [...view.detail.querySelectorAll("button.thread-ref")] };
}

it("opens a thread link's card on a tap, and the thread from that card", async () => {
  const url = threadUrl("1", "backend=codex&messageId=user%3Aabc");
  const { chips, detail, detailTitle, tick, histories, calls } = await linkedThread([
    "**Message to [Rust \\[async\\] * scheduler](" + url + ")** · Receiving thread started work\n\nBody",
  ]);
  expect(detail.textContent).not.toContain("pwragent://");
  expect(detail.querySelector("p").textContent).toBe("Message to Rust [async] * scheduler · Receiving thread started work");
  touch(chips()[0], "pointerdown");
  await tick(100);
  touch(chips()[0], "pointerup");
  chips()[0].click();
  expect(card().querySelector("h1").textContent).toBe("Thread 1");
  await tick(1000);
  expect(card().querySelector(".facts").textContent).toContain("Owner");
  expect(card().querySelector("[role=status]").textContent).toBe("");
  expect(histories()).toEqual(["0"]);
  card().querySelector(".primary").click();
  await tick();
  expect(card()).toBeNull();
  expect(detailTitle.textContent).toBe("Thread 1");
  expect(histories()).toEqual(["0", "1"]);
  expect(calls.some(([, method]) => method === "command.dispatch")).toBe(false);
  // Back leads to the thread that held the link, then to the list.
  back();
  await tick();
  expect(detailTitle.textContent).toBe("Thread 0");
  expect(document.getElementById("back").textContent).toBe("‹ Threads");
  back();
  expect(document.getElementById("detail").hidden).toBe(true);
});

it("opens the thread when a link is held, and nothing else when the finger lifts", async () => {
  const { chips, detailTitle, tick, histories } = await linkedThread(["See [Other](" + threadUrl("2") + ")"]);
  const chip = chips()[0];
  touch(chip, "pointerdown");
  await tick(499);
  expect(histories()).toEqual(["0"]);
  await tick(1);
  expect(detailTitle.textContent).toBe("Thread 2");
  touch(chip, "pointerup");
  chip.click();
  await tick();
  expect(card()).toBeNull();
  expect(histories()).toEqual(["0", "2"]);
});

it.each([
  ["scrolls", node => touch(node, "pointercancel")],
  ["moves", node => touch(node, "pointermove", { clientY: 215 })],
  ["leaves the thread", () => back()],
])("does not open a held thread when the finger %s first", async (_, stop) => {
  const { chips, tick, histories } = await linkedThread(["See [Other](" + threadUrl("2") + ")"]);
  const chip = chips()[0];
  touch(chip, "pointerdown");
  await tick(300);
  stop(chip);
  await tick(1000);
  expect(histories()).toEqual(["0"]);
  expect(card()).toBeNull();
});

it("names a link without a title from the list and says when no thread can open", async () => {
  const { chips, tick, histories } = await linkedThread([
    threadUrl("1") + ".", "[Gone](pwragent://thread/unlisted) [Elsewhere](" + threadUrl("1", "backend=codex&instanceId=pwr_far-away") + ")",
  ]);
  const [bare, gone, far] = chips();
  expect(bare.textContent).toBe("Thread 1");
  for (const [chip, reason] of [[gone, "not in the list from Owner"], [far, "not connected to the computer"]]) {
    touch(chip, "pointerdown");
    await tick(500);
    chip.click();
    expect(card().querySelector("[role=status]").textContent).toContain(reason);
    expect(card().querySelector(".primary")).toBeNull();
    card().querySelector(".sheet-done").click();
  }
  expect(histories()).toEqual(["0"]);
});

it("still offers a thread that its computer could not describe", async () => {
  const { chips, tick, detailTitle } = await linkedThread(["[Archived](" + threadUrl("archived") + ")"]);
  chips()[0].click();
  await tick();
  expect(card().querySelector("h1").textContent).toBe("Archived");
  expect(card().querySelector("[role=status]").textContent).toContain("Couldn’t check this thread");
  card().querySelector(".primary").click();
  await tick();
  expect(detailTitle.textContent).toBe("Thread archived");
});

it("reads a link in another computer's thread as that computer's own", async () => {
  const { thread, tick, routed, detail, detailTitle } = await remotePhone({ answer: (method, owner) => method === "thread.history"
    && tuple([tuple("m", [tuple("m", "assistant", "[Mine](" + threadUrl("next") + ") [Office](" + threadUrl("same", "instanceId=remote-b") + ")",
      "message", 0)])], undefined, undefined, tuple(1, 0)) });
  thread("Task A").click();
  await tick();
  const reads = () => routed.filter(([method]) => method === "thread.history").map(([, owner, params]) => [owner, params.get(1).get(1)]);
  touch(detail.querySelectorAll(".thread-ref")[1], "pointerdown");
  await tick(500);
  // The link names no provider. The listed row has it, with the title.
  expect(detailTitle.textContent).toBe("Task B");
  touch(detail.querySelectorAll(".thread-ref")[0], "pointerdown");
  await tick(500);
  expect(detailTitle.textContent).toBe("Mine");
  expect(reads()).toEqual([["remote-a", "same"], ["remote-b", "same"], ["remote-b", "next"]]);
});

it("opens a link at the message it names, and comes back to the message that held it", async () => {
  const link = "[Other](" + threadUrl("2", "backend=codex&messageId=3") + ")";
  const { main, detail, tick } = await phone({ width: 9, history(_cursor, _limit, rows) { rows[4].set(3, link); } });
  const view = layout(detail);
  // Rows are 100 high, under a header of 60.
  vi.spyOn(window.HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function() {
    const index = [...detail.querySelectorAll("article")].indexOf(this);
    const top = index < 0 ? 60 : 60 + index * 100 - detail.scrollTop;
    return { top, bottom: top + 100, left: 0, right: 300, height: 100, width: 300 };
  });
  main.querySelector(".thread").click();
  await tick();
  expect(detail.scrollTop).toBe(400);
  view.scroll(130);
  touch(detail.querySelector(".thread-ref"), "pointerdown");
  await tick(500);
  expect(document.getElementById("detail-title").textContent).toBe("Thread 2");
  expect(detail.scrollTop).toBe(300);
  back();
  await tick();
  expect(document.getElementById("detail-title").textContent).toBe("Thread 0");
  expect(detail.scrollTop).toBe(130);
});

/** One thread on a computer behind the gateway, whose row and owner a test changes. */
async function listedThread(reads = []) {
  const owner = "remote-a";
  const now = { state: "review", owner: "included", updated: 0, turn: undefined, since: undefined, answers: undefined, fails: undefined };
  let live;
  let revision = 0;
  const follow = vi.fn((_cursor, listener) => listener.ready());
  const view = await phone({
    page: () => tuple(3, new Uint8Array(32).fill(revision % 256), tuple(9, revision), undefined, undefined,
      [tuple(owner, tuple("same", undefined, undefined, "Task A", undefined, 1, undefined, now.updated)
        .set(17, "codex").set(18, now.state).set(19, false))])
      .set(10, tuple([tuple("local", "included"), tuple(owner, now.owner, 7, "Laptop", 7)], 90, "local", "Studio")),
    followDashboard: follow,
    configureViewer(viewer) {
      viewer.routing = true;
      const read = viewer.read;
      viewer.read = async (method, params, target) => {
        if (!target) return read(method, params);
        if (method !== "thread.history") return tuple([], undefined, undefined, tuple(1, 0));
        reads.push(params);
        await now.answers;
        if (now.fails) throw now.fails;
        const page = tuple([tuple("m", [tuple("m", "assistant", "Hello", "message", 0)])], undefined, undefined, tuple(1, 0));
        if (now.turn !== undefined) page.set(5, now.turn);
        return now.since ? page.set(6, tuple(now.since)) : page;
      };
      viewer.followThread = (_page, apply) => { live = apply; };
    },
  });
  now.updated = Date.now();
  const line = document.getElementById("turn-state");
  return { ...view, now, line,
    /** What the feed calls a turn: a new message began, or one that is known ended. */
    turn: fresh => live({ kind: "turn", turnId: "next", fresh }),
    shown: () => line.hidden ? undefined : [line.className, line.querySelector("strong").textContent, line.querySelector("span").textContent],
    async list() {
      revision++;
      follow.mock.calls.at(-1)[1].reset(new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED));
      await view.tick(1000);
    },
    async open() {
      view.main.querySelector(".thread").click();
      await view.tick();
    } };
}

it("says when the open thread starts and finishes a turn, without rereading its messages", async () => {
  const reads = [];
  const { now, shown, list, open, line, tick } = await listedThread(reads);
  await list();
  expect(line.hidden).toBe(true);
  await open();
  const opened = reads.length;
  expect(shown()).toEqual(["idle", "Idle", "Updated just now"]);
  now.state = "running";
  await list();
  expect(shown()).toEqual(["working", "Working", ""]);
  now.state = "approval";
  await list();
  expect(shown().slice(0, 2)).toEqual(["waiting", "Approval needed"]);
  now.state = "review";
  now.updated = Date.now();
  await list();
  // The age is redrawn every 30 seconds.
  await tick(3.5 * 60_000);
  expect(shown()).toEqual(["idle", "Idle", "Updated 3m ago"]);
  expect(opened).toBeGreaterThan(0);
  expect(reads).toHaveLength(opened);
  // Only the label is announced. The minutes change in silence.
  expect(line.querySelector("strong").getAttribute("role")).toBe("status");
  expect(line.querySelector("span").closest("[role=status]")).toBeNull();
  back();
  expect(line.hidden).toBe(true);
});

it("says that a thread works on one line, once its computer answered on this connection", async () => {
  const { now, shown, list, open, turn, tick } = await listedThread(), answer = Promise.withResolvers();
  const top = () => document.getElementById("detail-status").textContent;
  Object.assign(now, { state: "running", answers: answer.promise });
  await list();
  await open();
  // The list knows, but the text on screen has not been confirmed yet.
  expect(shown()).toBeUndefined();
  Object.assign(now, { turn: true, since: Date.now() - 65_000 });
  answer.resolve();
  await tick();
  expect(shown()).toEqual(["working", "Working", "1m 5s"]);
  expect(top()).toBe("Up to date · Encrypted · Laptop through Studio");
  // The row comes later than the thread's own feed.
  now.state = "review";
  await list();
  expect(shown()[1]).toBe("Working");
  // Each message is a turn of its own on the wire. The time goes on.
  turn(true);
  expect(shown()).toEqual(["working", "Working", "1m 6s"]);
  turn(false);
  expect(shown().slice(0, 2)).toEqual(["idle", "Idle"]);
  // The next turn does not count from the start of the one before it.
  turn(true);
  expect(shown()).toEqual(["working", "Working", ""]);
  expect(top()).not.toMatch(/Working/);
});

it("does not go on saying that a thread works when it cannot be read again", async () => {
  const { now, shown, list, open, tick } = await listedThread();
  Object.assign(now, { state: "running", turn: true });
  await list();
  await open();
  expect(shown()[1]).toBe("Working");
  Object.assign(now, { state: "review", turn: false, fails: new ReadError(WireErrorCode.ERR_ITEM_TOO_LARGE) });
  document.getElementById("refresh").click();
  await list();
  expect(document.getElementById("detail-status").textContent).toContain("Message too large");
  // The list still answers for it.
  expect(shown()[1]).toBe("Idle");
  // An older failure says nothing about a page that arrives.
  Object.assign(now, { turn: true, fails: undefined });
  document.getElementById("refresh").click();
  await tick(1000);
  expect(shown()[1]).toBe("Working");
});

it("does not say that a thread works because this iPhone saved it that way", async () => {
  const store = savedStore(), at = Date.now();
  const row = (i, state) => tuple("local", tuple(String(i), undefined, undefined, "Task " + i, undefined, 1, undefined, at - i * 1000)
    .set(17, "codex").set(18, state).set(19, false));
  const listed = (rows, next) => tuple(3, new Uint8Array(32).fill(1), tuple(9, 1), undefined, undefined, rows, next)
    .set(10, tuple([tuple("local", "included")], 90, "local", "Studio"));
  const followDashboard = (_cursor, listener) => listener.ready();
  const last = async (view, i) => {
    [...view.main.querySelectorAll(".thread")].find(node => node.textContent.includes("Task " + i)).click();
    await view.tick();
    return document.getElementById("turn-state");
  };
  const first = await phone({ store, followDashboard, page: () => listed(Array.from({ length: 60 }, (_, i) => row(i, "running"))) });
  expect((await last(first, 59)).textContent).toBe("Working");
  visibility(true);
  await first.tick(10);
  resetPage();
  // The newest page is back. The one that has the last thread is still on its way.
  const next = await phone({ store, followDashboard, page: (_result, cursor) => cursor ? new Promise(() => {})
    : listed(Array.from({ length: 3 }, (_, i) => row(i, "running")), "1") });
  if (!document.getElementById("detail").hidden) document.getElementById("back").click();
  await next.tick(1000);
  expect((await last(next, 1)).textContent).toBe("Working");
  document.getElementById("back").click();
  await next.tick();
  expect((await last(next, 59)).hidden).toBe(true);
});

const listedStates = ["running", "review", "recent", "approval", "input", "question", "failed", "held", "blocked", "a-later-state"];
it("never says a thread works, or rests, unless its owner says so now", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.oneof(
    fc.record({ state: fc.constantFrom(...listedStates) }),
    fc.record({ owner: fc.constantFrom("included", "not-responding", "needs-update") }),
    fc.constant({ drop: true }),
  ), { minLength: 1, maxLength: 8 }), async steps => {
    vi.resetModules();
    resetPage();
    const view = await listedThread();
    await view.list();
    await view.open();
    for (const step of steps) {
      if (step.drop) {
        view.disconnect(ownerId);
        await view.tick();
        expect(view.shown()).toBeUndefined();
        await view.tick(60_000);
      } else {
        Object.assign(view.now, step);
        await view.list();
      }
      const shown = view.shown();
      const known = view.now.owner === "included";
      expect(shown?.[1] === "Working").toBe(known && view.now.state === "running");
      // "recent" can hide a snoozed thread that still runs.
      expect(shown?.[1] === "Idle").toBe(known && view.now.state === "review");
      if (!known) expect(shown).toBeUndefined();
    }
  }), { numRuns: 15, examples: [
    [[{ state: "running" }, { owner: "not-responding" }]],
    [[{ state: "running" }, { drop: true }]],
    [[{ state: "recent" }]],
  ] });
}, 60_000);

const compactPage = (id, text, before) => ({
  kind: "replace", entries: [
    { type: "deferred", id: "work-" + id, count: 3, kind: "activity" },
    { type: "message", role: "assistant", text, id, trailingBytes: 0 },
  ], before,
});

// Exercise the page's real touch boundary, rather than calling its callback.
function historyTouch(node, kind, x, y, count = 1) {
  const event = new window.Event(kind, { bubbles: true, cancelable: true });
  const touches = Array.from({ length: count }, (_, identifier) => ({ identifier, clientX: x, clientY: y }));
  Object.defineProperties(event, { touches: { value: kind === "touchend" ? [] : touches }, changedTouches: { value: touches } });
  node.dispatchEvent(event);
}
function pullHistory(node, distance = 120, sideways = 0) {
  historyTouch(node, "touchstart", 150, 180);
  historyTouch(node, "touchmove", 150 + sideways, 180 + distance);
  historyTouch(node, "touchend", 150 + sideways, 180 + distance);
}
const earlierButton = detail => detail.querySelector('.history-controls button')
  ?? [...detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages");

it.each([false, true])("pulls exactly one compact page on the selected route (remote=%s)", async remote => {
  const pending = Promise.withResolvers();
  const readWindow = vi.fn(async (_cache, thread, cursor) => {
    expect([thread.backend, thread.remote]).toEqual(["codex", remote ? "remote-a" : undefined]);
    if (cursor) { await pending.promise; return compactPage("first", "Earlier answer"); }
    return compactPage("last", "Latest answer", "older");
  });
  const app = remote ? await remotePhone({ windowReader: readWindow, advertised: [true] })
    : await phone({ configureViewer(viewer) { viewer.historyWindow = true; viewer.readWindow = readWindow; } });
  (remote ? app.thread("Task A") : app.main.querySelector(".thread")).click();
  await app.tick(300);
  type("Keep this draft");
  const editor = document.querySelector("footer textarea");
  editor.blur();
  const last = app.detail.querySelector('article[data-key="last"]');
  pullHistory(last);
  pullHistory(last);
  await app.tick();
  expect(readWindow.mock.calls.map(args => args[2])).toEqual([undefined, "older"]);
  expect(app.detail.querySelector(".history-controls").getAttribute("aria-busy")).toBe("true");
  pending.resolve();
  await app.tick(300);
  expect([...app.detail.querySelectorAll("article")].map(node => node.dataset.key)).toEqual(["first", "last"]);
  expect(app.detail.querySelector('article[data-key="last"]')).toBe(last);
  expect(editor.value).toBe("Keep this draft");
  expect(app.detail.textContent).toContain("Start of thread");
  pullHistory(last);
  await app.tick();
  expect(readWindow).toHaveBeenCalledTimes(2);
});

it("queues one accessible earlier request behind a head read and uses its current cursor", async () => {
  const pending = Promise.withResolvers();
  let heads = 0;
  const readWindow = vi.fn(async (_cache, _thread, cursor) => {
    if (cursor) return compactPage("first", "Earlier answer");
    if (++heads === 2) await pending.promise;
    return compactPage("last", "Latest answer", "older-" + heads);
  });
  const app = await remotePhone({ windowReader: readWindow, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  document.getElementById("refresh").click();
  await app.tick();
  const more = earlierButton(app.detail);
  more.click();
  more.click();
  pending.resolve();
  await app.tick(300);
  expect(readWindow.mock.calls.map(args => args[2])).toEqual([undefined, undefined, "older-2"]);
  expect(app.detail.textContent).toContain("Earlier answer");
});

it("releases an abandoned compact retry after switching to full details", async () => {
  const windowReader = vi.fn(async (_cache, _thread, cursor) => {
    if (cursor) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    return compactPage("last", "Latest answer", "compact-only");
  });
  const app = await remotePhone({ windowReader, advertised: [true], answer(method, _owner, args) {
    if (method !== "thread.history") return;
    return tuple([tuple("full", [tuple("full", "assistant", "Full answer", "message", 0)])], args.has(3) ? undefined : "full-only");
  } });
  app.thread("Task A").click();
  await app.tick(300);
  earlierButton(app.detail).click();
  await app.tick();
  [...app.detail.querySelectorAll("button")].find(node => node.textContent === "Load details").click();
  await app.tick(300);
  expect(earlierButton(app.detail).getAttribute("aria-disabled")).toBe("false");
  earlierButton(app.detail).click();
  await app.tick();
  expect(app.routed.filter(([method]) => method === "thread.history").map(([, , args]) => args.get(3)))
    .toEqual([undefined, "full-only"]);
  expect(windowReader).toHaveBeenCalledTimes(2);
});

it("queues a pull while a head read is pending", async () => {
  const pending = Promise.withResolvers();
  let heads = 0;
  const windowReader = vi.fn(async (_cache, _thread, cursor) => {
    if (cursor) return compactPage("first", "Earlier answer");
    if (++heads === 2) await pending.promise;
    return compactPage("last", "Latest answer", "older-" + heads);
  });
  const app = await remotePhone({ windowReader, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  document.getElementById("refresh").click();
  await app.tick();
  pullHistory(app.detail.querySelector("article"));
  pending.resolve();
  await app.tick(300);
  expect(windowReader.mock.calls.map(args => args[2])).toEqual([undefined, undefined, "older-2"]);
});

it("focuses the newly prepended first message at the start of the thread", async () => {
  const windowReader = vi.fn(async (_cache, _thread, cursor) => {
    return cursor ? compactPage("first", "Earlier answer") : compactPage("last", "Latest answer", "older");
  });
  const app = await remotePhone({ windowReader, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  earlierButton(app.detail).focus();
  earlierButton(app.detail).click();
  await app.tick();
  expect(document.activeElement).toBe(app.detail.querySelector('article[data-key="first"]'));
});

it("keeps full details across refresh, expiry recovery and earlier pulls", async () => {
  let reads = 0;
  const readWindow = vi.fn(async () => compactPage("last", "Compact answer", "compact-only"));
  const app = await remotePhone({ windowReader: readWindow, advertised: [true], answer(method, owner, args) {
    if (method !== "thread.history") return;
    expect(owner).toBe("remote-a");
    expect([args.get(1).get(1), args.get(1).get(2)]).toEqual(["same", "codex"]);
    reads++;
    if (args.get(3) && reads === 2) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
    return tuple([tuple("last", [tuple("last", "assistant", "Full answer", "message", 0)])], "full-only");
  } });
  app.thread("Task A").click();
  await app.tick(300);
  [...app.detail.querySelectorAll("button")].find(node => node.textContent === "Load details").click();
  await app.tick(300);
  earlierButton(app.detail).click();
  await app.tick(1500);
  document.getElementById("refresh").click();
  await app.tick(300);
  expect(readWindow).toHaveBeenCalledOnce();
  expect(app.detail.textContent).toContain("Full answer");
  pullHistory(app.detail.querySelector("article"));
  await app.tick(300);
  expect(reads).toBeGreaterThanOrEqual(4);
  expect(app.routed.filter(([method]) => method === "thread.history").slice(1).map(([, , args]) => args.get(3)))
    .not.toContain("compact-only");
});

it("keeps a short transcript's visible message at the same pixel after an explicit prepend", async () => {
  const readWindow = vi.fn(async (_cache, _thread, cursor) => cursor
    ? compactPage("first", "Earlier answer") : compactPage("last", "Latest answer", "older"));
  const app = await phone({ configureViewer(viewer) { viewer.historyWindow = true; viewer.readWindow = readWindow; } });
  app.main.querySelector(".thread").click();
  await app.tick(300);
  const pane = app.detail;
  Object.defineProperties(pane, { clientHeight: { configurable: true, value: 800 },
    scrollHeight: { configurable: true, get: () => pane.children.length * 100 } });
  for (const node of pane.children) node.getBoundingClientRect = () => ({ top: [...pane.children].indexOf(node) * 100 - pane.scrollTop, bottom: 200 });
  pane.scrollTop = 0;
  pane.dispatchEvent(new window.Event("scroll"));
  await app.tick(300);
  const last = pane.querySelector("article");
  const editor = document.querySelector("footer textarea");
  type("Preserve selection");
  editor.focus();
  editor.setSelectionRange(2, 7);
  pane.scrollTop = 0;
  const before = last.getBoundingClientRect().top;
  earlierButton(pane).click();
  await app.tick(300);
  expect(last.getBoundingClientRect().top).toBe(before);
  expect(document.activeElement).toBe(editor);
  expect([editor.selectionStart, editor.selectionEnd, editor.value]).toEqual([2, 7, "Preserve selection"]);
});

it.each([WireErrorCode.ERR_ITEM_TOO_LARGE, WireErrorCode.ERR_DEADLINE_EXCEEDED])(
  "keeps an unconfirmed head status across an access change and an older page (%s)", async code => {
    let failed = false;
    const app = await remotePhone({ advertised: [true], windowReader: async (_cache, _thread, before) => {
      if (before) return compactPage("first", "Earlier answer");
      if (failed) throw new ReadError(code);
      return compactPage("last", "Last answer", "older");
    } });
    app.thread("Task A").click();
    await app.tick();
    failed = true;
    document.getElementById("refresh").click();
    await app.tick();
    const message = code === WireErrorCode.ERR_ITEM_TOO_LARGE ? "Message too large" : "Catching up";
    await app.setAccess([3, 7]);
    expect(app.detailStatus.textContent).toContain(message);
    [...app.detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages").click();
    await app.tick();
    expect(app.detail.textContent).toContain("Earlier answer");
    expect(app.detailStatus.textContent).toContain(message);
  });

it.each(["head", "older"])("respects the owner's delay on repeated manual %s reads", async part => {
  const reads = [];
  const app = await remotePhone({ advertised: [true], windowReader: async (_cache, _thread, before) => {
    reads.push(before ?? "head");
    if (reads.length === 2) throw new ReadError(WireErrorCode.ERR_RATE_LIMITED, undefined, true, 5000);
    return before ? compactPage("first", "Earlier answer") : compactPage("last", "Last answer", "older");
  } });
  app.thread("Task A").click();
  await app.tick();
  const request = () => (part === "head" ? document.getElementById("refresh")
    : [...app.detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages")).click();
  request();
  await app.tick();
  for (let i = 0; i < 5; i++) request();
  await app.tick(4999);
  expect(reads).toEqual(["head", part]);
  await app.tick(1);
  expect(reads).toEqual(["head", part, part]);
});

it("preserves a permanent head failure through a lost earlier page and its retry", async () => {
  let heads = 0, older = 0;
  const app = await remotePhone({ advertised: [true], windowReader: async (_cache, _thread, before) => {
    if (!before) {
      if (++heads > 1) throw new ReadError(WireErrorCode.ERR_ITEM_TOO_LARGE);
      return compactPage("last", "Last answer", "older");
    }
    if (++older === 1) throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    return compactPage("first", "Earlier answer");
  } });
  app.thread("Task A").click();
  await app.tick();
  document.getElementById("refresh").click();
  await app.tick();
  expect(app.detailStatus.textContent).toContain("Message too large");
  [...app.detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages").click();
  await app.tick(3000);
  expect(app.detail.textContent).toContain("Earlier answer");
  expect(app.detailStatus.textContent).toContain("Message too large");
  expect([heads, older]).toEqual([2, 2]);
});

it("keeps the head retry deadline when an earlier cursor expires", async () => {
  const reads = [];
  const app = await remotePhone({ advertised: [true], windowReader: async (_cache, _thread, before) => {
    reads.push(before ?? "head");
    if (before) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
    if (reads.length === 2) throw new ReadError(WireErrorCode.ERR_RATE_LIMITED, undefined, true, 10000);
    return compactPage("last", "Last answer", "older");
  } });
  app.thread("Task A").click();
  await app.tick();
  document.getElementById("refresh").click();
  await app.tick();
  [...app.detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages").click();
  await app.tick(9999);
  expect(reads).toEqual(["head", "head", "older"]);
  await app.tick(1);
  expect(reads).toEqual(["head", "head", "older", "head", "older"]);
});

it.each(["head", "older"])("preserves both reads when the %s times out across another request", async first => {
  const reads = [];
  let lost = false, handle = 0;
  const app = await remotePhone({ advertised: [true], windowReader: async (_cache, _thread, before) => {
    reads.push(before ?? "head");
    if (reads.length === 2) {
      lost = true;
      throw new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED);
    }
    return before ? compactPage("first", "Earlier answer") : compactPage("last", lost ? "Updated answer" : "Original answer", "older-" + ++handle);
  } });
  app.thread("Task A").click();
  await app.tick();
  const older = () => [...app.detail.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? "").toLowerCase().endsWith("earlier messages") || node.textContent === "Earlier messages").click();
  if (first === "head") document.getElementById("refresh").click();
  else older();
  await app.tick();
  app.invalidateThread();
  if (first === "head") older();
  await app.tick(1500);
  if (first === "head") expect(app.detailStatus.textContent).not.toContain("Up to date");
  expect(reads.filter(read => read.startsWith(first))).toHaveLength(first === "head" ? 2 : 1);
  await app.tick(5000);
  expect(reads.filter(read => read !== "head")).toEqual(first === "older" ? ["older-1", "older-2"] : ["older-1"]);
  expect(app.detail.textContent).toContain("Earlier answer");
  expect(app.detail.textContent).toContain("Updated answer");
  expect(app.detailStatus.textContent).toContain("Up to date");
});

it("shortens local delays on a network change but honors owner retry hints", async () => {
  const header = vi.fn().mockRejectedValueOnce(new ReadError(WireErrorCode.ERR_RATE_LIMITED, undefined, true, 5000));
  const history = vi.fn().mockRejectedValueOnce(new ReadError(WireErrorCode.ERR_DEADLINE_EXCEEDED));
  const { main, tick } = await phone({ history, header });
  main.querySelector(".thread").click();
  await tick();
  pathRestored();
  await tick(1100);
  expect(history).toHaveBeenCalledTimes(2);
  expect(header).toHaveBeenCalledTimes(1);
  await tick(3900);
  expect(header).toHaveBeenCalledTimes(2);
});

it.each([false, true])("continues through empty windows until a message is added (routed=%s)", async routed => {
  const windowReader = vi.fn(async (_cache, thread, before, access) => {
    expect(thread.remote).toBe(routed ? "remote-a" : undefined);
    expect(access()).toBe(7);
    if (before === "work") return { entries: [{ type: "deferred", kind: "activity" }], before: "earlier" };
    if (before === "earlier") return compactPage("first", "Earlier text");
    return compactPage("last", "Last text", "work");
  });
  const app = routed ? await remotePhone({ windowReader, advertised: [true] }) : await phone({
    configureViewer(viewer) { viewer.historyWindow = true; viewer.readWindow = windowReader; },
  });
  (routed ? app.thread("Task A") : app.main.querySelector(".thread")).click();
  await app.tick(500);
  expect(app.detail.textContent).toContain("Last text");
  const button = name => name === "Earlier messages" ? earlierButton(app.detail) : [...app.detail.querySelectorAll("button")].find(node => node.textContent === name);
  expect(windowReader).toHaveBeenCalledOnce();
  button("Earlier messages").click();
  button("Earlier messages").click();
  await app.tick(500);
  expect(windowReader).toHaveBeenCalledTimes(3);
  expect(app.detail.textContent).toContain("Last text");
  expect(windowReader.mock.calls.map(args => args[2])).toEqual([undefined, "work", "earlier"]);
  expect([...app.detail.querySelectorAll("article")].map(node => node.dataset.key)).toEqual(["first", "last"]);
  const count = () => (app.routed ?? app.reads).filter(([method]) => method === "thread.history").length;
  expect(count()).toBe(0);
  button("Load details").click();
  await app.tick(500);
  expect(count()).toBe(1);
});

it("chooses the older reader before dispatch when an owner lacks the feature", async () => {
  const windowReader = vi.fn();
  const app = await remotePhone({ windowReader, advertised: [true, false] });
  app.thread("Task B").click();
  await app.tick();
  expect(windowReader).not.toHaveBeenCalled();
  expect(app.routed.map(([method, owner]) => [method, owner])).toEqual([["thread.history", "remote-b"]]);
});

it("never retries an unsupported provider automatically", async () => {
  const windowReader = vi.fn(async () => { throw new ReadError(WireErrorCode.ERR_PROFILE_UNSUPPORTED); });
  const app = await remotePhone({ windowReader, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(500);
  expect(windowReader).toHaveBeenCalledOnce();
  expect(app.routed).toHaveLength(0);
  expect(app.detail.textContent).toContain("Load details");
});

it("reuses only saved transcript rows on a cold compact open and drops them after refusal", async () => {
  const store = savedStore();
  const first = await phone({ store });
  first.main.querySelector(".thread").click();
  await first.tick(10);
  type("Private unsent draft");
  visibility(true);
  await first.tick(10);
  resetPage();
  const reader = vi.fn(async () => compactPage("2", "2", "work"));
  const next = await phone({ store, configureViewer(viewer) { viewer.historyWindow = true; viewer.readWindow = reader; } });
  await next.tick(10);
  expect(reader).toHaveBeenCalledOnce();
  const [cache, , , , saved] = reader.mock.calls[0];
  expect(saved.map(row => row.text)).toEqual(["0", "1", "2"]);
  expect(JSON.stringify(saved)).not.toContain("Private unsent draft");
  const retire = vi.spyOn(cache, "retire");
  reader.mockRejectedValueOnce(new ReadError(WireErrorCode.ERR_SCOPE_DENIED));
  next.invalidate();
  await next.tick(500);
  expect(retire).toHaveBeenCalled();
  expect(next.detail.querySelectorAll("article")).toHaveLength(0);
  expect(onDisk(store)).not.toContain("pwf3:window");
});

it("keeps the original pending steer through a lost answer and a different payload for the same target", async () => {
  let accepted, matching = false, live = true;
  const { thread, tick, receipt, routed, invalidateThread } = await remotePhone({ versions: [12, 12], durableVault: true,
    answer(method, owner, params) {
      if (method === "thread.history") return historyPage(owner, live);
      if (method === "command.dispatch") {
        accepted = params;
        throw Error("Lost reply");
      }
      if (method === "command.receipt") {
        expect(owner).toBe("remote-a");
        const answer = turnReceipt(accepted, owner, "dispatched");
        return matching ? answer : answer.set(3, new Uint8Array(32).fill(42));
      }
    } });
  thread("Task A").click();
  await tick();
  type("Only join A");
  document.getElementById("send").click();
  await tick();
  const pending = receipt();
  expect(pending.id).toBe(accepted.get(3));
  expect(accepted.get(7).get(25)).toBe(true);
  live = false;
  invalidateThread();
  await tick(400);
  expect(routed.filter(([method]) => method === "command.receipt")).toHaveLength(1);
  expect(receipt()).toEqual(pending);
  expect(document.getElementById("receipt").textContent).toContain("Reply not confirmed");
  matching = true;
  invalidateThread();
  await tick(400);
  expect(receipt()).toBeUndefined();
  expect(commands(routed)).toEqual([["turn.start", "remote-a", "remote-a"]]);
});

it("resumes an explicit request once after confirming a fresh cursor", async () => {
  let expired = false;
  const readWindow = vi.fn(async (_c, _t, cursor) => {
    if (cursor && !expired) { expired = true; throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED); }
    return cursor ? compactPage("first", "Earlier answer") : compactPage("last", "Latest answer", "older");
  });
  const app = await remotePhone({ windowReader: readWindow, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  pullHistory(app.detail.querySelector("article"));
  await app.tick(10000);
  expect([...app.detail.querySelectorAll("article")].map(node => node.dataset.key)).toEqual(["first", "last"]);
});

it("stops automatic cursor recovery after one resumed earlier read", async () => {
  const windowReader = vi.fn(async (_cache, _thread, cursor) => {
    if (cursor) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
    return compactPage("last", "Latest answer", "older");
  });
  const app = await remotePhone({ windowReader, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  pullHistory(app.detail.querySelector("article"));
  await app.tick(10000);
  expect(windowReader.mock.calls.map(args => args[2])).toEqual([undefined, "older", undefined, "older", undefined]);
  expect(app.detail.querySelector(".history-note").textContent).toContain("Messages changed again");
  expect(earlierButton(app.detail).getAttribute("aria-disabled")).toBe("false");
});

it("offers a tap while editing and blanks the note during a pull", async () => {
  const app = await remotePhone({ advertised: [true], windowReader: async () => compactPage("last", "Latest answer", "older") });
  app.thread("Task A").click();
  await app.tick(300);
  const note = () => app.detail.querySelector(".history-note").textContent;
  const editor = document.querySelector("footer textarea");
  editor.focus();
  expect(note()).toBe("Tap to load");
  editor.blur();
  expect(note()).toBe("Pull down or tap");
  const node = app.detail.querySelector("article");
  historyTouch(node, "touchstart", 150, 180);
  historyTouch(node, "touchmove", 150, 240);
  expect(note()).toBe("");
  historyTouch(node, "touchmove", 150, 300);
  expect(note()).toBe("");
  historyTouch(node, "touchcancel", 150, 300);
  expect(note()).toBe("Pull down or tap");
});

it.each([1, 9, 10, 11])("bounds one pull to 10 reads and stops at the first new row (new row on page %s)", async firstNew => {
  const windowReader = vi.fn(async (_cache, _thread, cursor) => {
    if (!cursor) return compactPage("last", "Latest answer", "page-1");
    const page = Number(cursor.split("-")[1]);
    return page === firstNew ? compactPage("first", "Earlier answer") : compactPage("last", "Latest answer", "page-" + (page + 1));
  });
  const app = await remotePhone({ windowReader, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  const last = app.detail.querySelector("article");
  pullHistory(last);
  await app.tick(300);
  expect(windowReader.mock.calls.slice(1).map(args => args[2])).toEqual(Array.from({ length: Math.min(firstNew, 10) }, (_, i) => "page-" + (i + 1)));
  expect(app.detail.querySelector('article[data-key="last"]')).toBe(last);
  if (firstNew > 10) {
    expect(app.detail.querySelector(".history-note").textContent).toContain("No new messages after 10 pages");
    expect(app.detail.querySelectorAll("article")).toHaveLength(1);
    pullHistory(last);
    await app.tick(300);
    expect(windowReader.mock.calls.at(-1)[2]).toBe("page-11");
  }
  expect([...app.detail.querySelectorAll("article")].map(node => node.dataset.key)).toEqual(["first", "last"]);
});

it("stops a no-progress sweep when the owner repeats its cursor", async () => {
  const windowReader = vi.fn(async () => compactPage("last", "Latest answer", "same"));
  const app = await remotePhone({ windowReader, advertised: [true] });
  app.thread("Task A").click();
  await app.tick(300);
  pullHistory(app.detail.querySelector("article"));
  await app.tick(300);
  expect(windowReader).toHaveBeenCalledTimes(2);
  expect(app.detail.querySelector(".history-note").textContent).toContain("No new messages after 1 page");
});

it("coalesces a ten-page sweep into one saved-copy transaction request", async () => {
  const store = savedStore();
  store.handle = vi.fn(store.handle.bind(store));
  const windowReader = vi.fn(async (_cache, _thread, cursor) => {
    const page = cursor ? Number(cursor) : 0;
    return compactPage("last", "Latest answer", String(page + 1));
  });
  const app = await phone({ store, configureViewer(viewer) { viewer.historyWindow = true; viewer.readWindow = windowReader; } });
  app.main.querySelector(".thread").click();
  await app.tick(300);
  const puts = () => store.handle.mock.calls.filter(([message]) => message.saved === "put").length;
  const before = puts();
  pullHistory(app.detail.querySelector("article"));
  await app.tick(6000);
  expect(windowReader).toHaveBeenCalledTimes(11);
  // Saved.swift's put handles each request in exactly one transaction.
  expect(puts() - before).toBe(1);
});

it("counts oversized legacy-page fallback reads against the same ten-read budget", async () => {
  let olderReads = 0;
  const app = await remotePhone({ answer(method, _owner, params) {
    if (method !== "thread.history") return;
    const cursor = params.get(3);
    if (cursor) {
      olderReads++;
      if (params.get(2) === 10) throw new ReadError(WireErrorCode.ERR_ITEM_TOO_LARGE);
    }
    return tuple([tuple("last", [tuple("last", "assistant", "Latest answer", "message", 0)])], String(Number(cursor ?? 0) + 1));
  } });
  app.thread("Task A").click();
  await app.tick(300);
  pullHistory(app.detail.querySelector("article"));
  await app.tick(1000);
  expect(olderReads).toBe(10);
  expect(app.detail.querySelectorAll("article")).toHaveLength(1);
  expect(app.detail.querySelector(".history-note").textContent).toContain("No new messages after 10 pages");
});
