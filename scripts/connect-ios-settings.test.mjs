import { readFileSync } from "node:fs";
import fc from "fast-check";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { openViewer, ReadError, tuple } from "../packages/federation/relay/viewer";
import { WireErrorCode } from "../packages/shared/src/contracts/pwf3";
import { appFacts } from "../apps/ios/build";
import { explain, failure, missing, remote, signedIn, status } from "../apps/ios/connection-facts";
import { defaultPreferences, openingPicks, PreferenceStore, readPreferences, voiceApprovals } from "../apps/ios/preferences";
import { diagnostics, forgets } from "../apps/ios/settings";

vi.mock("../packages/federation/relay/viewer", async importOriginal => ({ ...await importOriginal(), openViewer: vi.fn() }));

let dom;
afterEach(teardown);
function teardown() {
  dom?.window.close();
  dom = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
  vi.restoreAllMocks();
}

const id = n => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const studio = { id: id(1), label: "Studio", hostname: "studio.example.com", team: "example.cloudflareaccess.com",
  key: "SecretKey".padEnd(43, "K"), device: "Phone123Hidden".padEnd(43, "P"), protocol: 3, provisioned: true };
const others = [["not-responding"], ["included", 7, 12], ["included", 3, 7], ["included"], ["needs-update"]]
  .map(([state, access, version], i) => [id(20 + i), ["Mini", "Laptop", "Outpost", "Attic", "Old Mac"][i], state, access, version]);

/**
 * The real page over a model of the iPhone and the network. `truth` is what is
 * really so: which computers hold a sign-in, and which have an open session.
 */
async function phone({ hosts = [studio], preferences, grants = new Map(hosts.map(host => [host.id, { since: 0 }])), scopes = 15, connect = 12, navigation = 5,
  dashboard = false, local = new Map(), place, kept = { threads: 0, bytes: 0 }, reloaded = false, fail, answer, statusFails = false } = {}) {
  dom = new JSDOM(readFileSync(new URL("../apps/ios/Web/index.html", import.meta.url), "utf8"), { pretendToBeVisual: true });
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("getComputedStyle", window.getComputedStyle.bind(window));
  window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
  window.HTMLDialogElement.prototype.close ??= function() { this.open = false; this.dispatchEvent(new window.Event("close")); };
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: new Date(2026, 11, 26, 14, 0) });
  const truth = { grants, sessions: new Map(), scopes, connect, navigation, fail, signIn: "ready", saved: preferences, kept, locked: false, calls: [], clipboard: undefined, local, answer, saving: true, account: undefined, browser: "ready", relay: "ready", carriers: new Map(), hosts: JSON.stringify(hosts) };
  const native = message => {
    const { action, slot, data } = message;
    truth.calls.push(message);
    switch (message.connect) {
      case "signIn":
        if (truth.browser !== "ready") throw new Error(truth.browser);
        truth.account = { signedIn: true, workspace: "Home", since: Date.now() };
        return JSON.stringify(truth.account);
      case "signOut":
        truth.account = undefined;
        for (const [slot, carrier] of [...truth.carriers]) if (carrier === "connect") truth.sessions.get(slot)?.drop();
        return JSON.stringify({ signedIn: false });
      case "status": return JSON.stringify(truth.account ?? { signedIn: false });
      case "relay":
        if (action === "next") return new Promise(resolve => { truth.say = resolve; });
        if (action !== "open") return "";
        if (!truth.account) throw new Error("access:connect-sign-in");
        if (truth.relay !== "ready") throw new Error(truth.relay);
        truth.carriers.set(slot, "connect");
        return truth.path ? "ready:direct" : "ready";
    }
    if (message.saved) {
      if (truth.locked) throw new Error("protected-data-unavailable");
      if (message.saved === "clear") truth.kept = { threads: 0, bytes: 24576 };
      if (message.saved === "read" && message.pairing === "app" && place) {
        return JSON.stringify({ rows: [], meta: JSON.stringify({ at: Date.now(), tab: "Attention", scope: "All", filter: "", project: "", scroll: 0, ...place }) });
      }
      return message.saved === "size" ? JSON.stringify(truth.kept) : "";
    }
    switch (action) {
      case "read": return slot === "hosts" ? truth.hosts : "";
      case "write": if (slot === "hosts") truth.hosts = data; return "";
      case "readLocal": return local.get(slot) ?? "";
      case "writeLocal": local.set(slot, data); return "";
      case "public": return hosts.find(host => host.id === slot).device.replaceAll("-", "+").replaceAll("_", "/");
      case "open":
        // Swift signs in first. The computer can still be out of reach after that.
        if (!grants.has(slot)) {
          if (message.interactive !== "yes") return "sign-in";
          if (truth.signIn !== "ready") throw new Error(truth.signIn);
          grants.set(slot, { since: Date.now() });
        }
        if (truth.fail) throw new Error(truth.fail);
        truth.carriers.set(slot, "cloudflare");
        return "ready";
      case "accessStatus":
        if (statusFails) throw new Error("storage-error");
        return JSON.stringify({ saved: grants.has(slot), ...(grants.get(slot)?.since && { since: grants.get(slot).since }) });
      case "signOut": grants.delete(slot); truth.sessions.get(slot)?.drop(); return "";
      case "forget": grants.delete(slot); local.delete(slot); truth.sessions.get(slot)?.drop(); return "";
      case "writePreferences": if (!truth.saving) throw new Error("storage-error"); truth.saved = data; return "";
      case "copy": truth.clipboard = data; return "";
      default: return "";
    }
  };
  window.webkit = { messageHandlers: { phone: { postMessage: async message => native(message) } } };
  window.phoneApp = { reloaded, version: "0.1.0", build: "7", system: "26.2", preferences };
  openViewer.mockImplementation(async (host, { socket }, signal, _changed, disconnected, reduced) => {
    const close = reason => {
      if (truth.sessions.get(host.id) !== session) return;
      truth.sessions.delete(host.id);
      if (!signal.aborted) disconnected(reason);
    };
    const session = { drop: close, reduce(next) { viewer.scopes = truth.scopes = next; reduced(next); } };
    truth.sessions.set(host.id, session);
    if (truth.path) socket.send(new Uint8Array(1));
    socket.addEventListener("close", () => close());
    signal.addEventListener("abort", () => { if (truth.sessions.get(host.id) === session) truth.sessions.delete(host.id); });
    const viewer = {
      navigation: truth.navigation, todos: 0, scopes: truth.scopes, connect: truth.connect, dashboard, actions: truth.connect >= 7, routing: true, images: true, launch: true,
      inbox: false, steer: true, checkLiveness() {}, closeDashboard() {}, focusThread() {}, followThread() {}, followText() {}, close: () => socket.close(),
      followDashboard: (_cursor, listener) => listener.ready(),
      async read(method, params) {
        const given = truth.answer?.(method, params);
        if (given) return given;
        if (!dashboard) return new Map([[6, []]]);
        return new Map([[2, new Uint8Array(32)], [3, tuple(1, 1)], [6, []], [10, tuple([tuple(id(9), "included"),
          ...others.map(([owner, name, state, access, version]) => tuple(owner, state, access, name, version))], 90, id(9), "Studio")]]);
      },
    };
    return viewer;
  });
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
  await import("../apps/ios/client");
  await tick();
  const $ = selector => document.querySelector(selector), $$ = selector => [...document.querySelectorAll(selector)];
  const row = label => $$("#detail-main .set-row").find(node => (node.querySelector(".set-label") ?? node).textContent === label);
  return {
    truth, tick, $, $$, row, detail: $("#detail-main"),
    value: label => row(label)?.querySelector(".set-value")?.textContent,
    note: label => row(label)?.querySelector(".set-note")?.textContent,
    async tap(label) { const node = row(label); if (!node) throw new Error("No row " + label + " in: " + $("#detail-main").textContent); node.click(); await tick(); },
    async set(label, value) {
      const input = row(label).querySelector("select, input");
      if (input.type === "checkbox") input.click();
      else { input.value = value; input.dispatchEvent(new window.Event("change")); }
      await tick();
    },
    async settings() { $("#settings").click(); await tick(); },
    async back() { $("#back").click(); await tick(400); },
    async open(name = "Studio") { if ($("#detail").hidden) { $("#settings").click(); await tick(); } await this.tap(name); },
    visible(shown) {
      Object.defineProperty(document, "hidden", { configurable: true, value: !shown });
      document.dispatchEvent(new window.Event("visibilitychange"));
    },
  };
}

const states = ["Connecting", "Catching up", "Live", "Offline", "Sign in", "Identity changed", "Storage unavailable", "Access removed"];
const connection = fc.record({
  state: fc.constantFrom(...states),
  session: fc.option(fc.record({ since: fc.nat(), scopes: fc.constantFrom(3, 7, 15), connect: fc.integer({ min: 0, max: 14 }), navigation: fc.integer({ min: 2, max: 5 }),
    way: fc.constantFrom("cloudflare", "relay", "direct-lan", "direct-wan") }), { nil: undefined }),
  until: fc.option(fc.nat(), { nil: undefined }),
  signIn: fc.constantFrom(undefined, null, { saved: false }, { saved: true }, { saved: true, since: 5 }),
});

it("property: says Connected only with a session, and Signed in only with a saved sign-in that a session proves", () => {
  fc.assert(fc.property(connection, facts => {
    const { value, tone } = status(facts, "Studio"), access = signedIn(facts);
    const session = !!facts.session && ["Live", "Catching up"].includes(facts.state);
    expect(value === "Connected").toBe(session);
    expect(tone === "ok").toBe(session);
    if (access.value === "Signed in" || access.tone === "ok") {
      expect(facts.signIn?.saved && !!facts.session && facts.state !== "Sign in").toBe(true);
    }
    if (access.can === "sign-out") expect(facts.signIn?.saved).toBe(true);
    // Nobody is left without a way in, and nothing unread is stated.
    if (facts.state === "Sign in" || facts.signIn?.saved === false) expect(access.can).toBe("sign-in");
  }));
});

const step = fc.oneof(
  fc.record({ kind: fc.constantFrom("drop", "refuse", "narrow", "expire", "network", "restore", "hide", "reconnect", "sign out", "sign in", "cancel sign in", "root") }),
  fc.record({ kind: fc.constant("wait"), ms: fc.constantFrom(10, 700, 5000, 40000) }),
);
// Settings is on screen the whole time. Each event happens to the phone or the
// network, and the page may never claim more than what is then really so.
it("model: the screen never claims a connection or a sign-in that the phone does not have", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 14 }), async steps => {
    const page = await phone(), { truth, tick } = page, host = studio.id;
    await page.open();
    for (const { kind, ms } of [{ kind: "start" }, ...steps, { kind: "wait", ms: 40000 }]) {
      const session = truth.sessions.get(host);
      if (kind === "drop") session?.drop();
      if (kind === "refuse") session?.drop(new ReadError(WireErrorCode.ERR_PEER_REVOKED));
      if (kind === "narrow") session?.reduce(3);
      if (kind === "expire") { truth.grants.delete(host); session?.drop(); }
      if (kind === "network") { truth.fail = "access:no-internet"; session?.drop(); }
      if (kind === "restore") truth.fail = undefined;
      if (kind === "hide") { page.visible(false); await tick(6000); page.visible(true); }
      if (kind === "wait") await tick(ms);
      if (kind === "reconnect") (page.row("Reconnect") ?? page.row("Try now"))?.click();
      if (kind === "sign out") page.row("Sign out")?.click();
      if (kind === "sign in") { truth.signIn = "ready"; page.row("Sign in")?.click(); }
      if (kind === "cancel sign in") { truth.signIn = "access:cancelled"; page.row("Sign in")?.click(); }
      await tick();
      if (kind === "root") {
        await page.back();
        const note = page.row("Studio").querySelector(".set-note");
        expect(note.textContent.startsWith("Connected ·")).toBe(truth.sessions.has(host));
        expect(note.classList.contains("ok")).toBe(truth.sessions.has(host));
        await page.tap("Studio");
      }
      const text = page.$(".set-state").textContent, now = truth.sessions.has(host);
      expect([kind, text === "Connected"]).toEqual([kind, now]);
      if (page.value("Sign-in") === "Signed in") expect([now, truth.grants.has(host)]).toEqual([true, true]);
      if (page.value("Sign-in") === "Saved") expect(truth.grants.has(host)).toBe(true);
      if (page.value("Sign-in") === "Not signed in") expect([kind, truth.grants.has(host)]).toEqual([kind, false]);
      // The page offers what fits: a way in without a sign-in, and a way out with one.
      if (page.row("Sign out")) expect(truth.grants.has(host)).toBe(true);
      const send = page.value("Send replies and answer requests");
      expect(send).toBe(now ? (truth.scopes & 7) === 7 ? "Allowed" : "Not allowed" : undefined);
    }
    teardown();
  }), { numRuns: 5, examples: [
    [[{ kind: "sign out" }, { kind: "wait", ms: 700 }, { kind: "cancel sign in" }, { kind: "sign in" }]],
    [[{ kind: "expire" }, { kind: "wait", ms: 5000 }, { kind: "root" }, { kind: "sign in" }, { kind: "drop" }]],
    [[{ kind: "network" }, { kind: "reconnect" }, { kind: "restore" }, { kind: "reconnect" }, { kind: "narrow" }]],
    [[{ kind: "refuse" }, { kind: "wait", ms: 40000 }, { kind: "hide" }, { kind: "root" }]],
    [[{ kind: "expire" }, { kind: "wait", ms: 5000 }, { kind: "network" }, { kind: "sign in" }, { kind: "restore" }]],
  ] });
});

it("shows since when it is connected, the address, the team and what the phone may do", async () => {
  const page = await phone({ grants: new Map([[studio.id, { since: new Date(2026, 11, 24, 9, 5).getTime() }]]) });
  await page.tick(65000);
  await page.settings();
  expect(page.note("Studio")).toBe("Connected · Read and send");
  await page.tap("Studio");
  expect(page.$(".set-hero").textContent).toMatch(/^StudioConnectedOver Cloudflare since 2:00.PM\.$/);
  expect(page.value("Route")).toBe("Cloudflare");
  expect(page.value("Address")).toBe("studio.example.com");
  expect(page.value("Team")).toBe("example.cloudflareaccess.com");
  expect(page.value("Sign-in")).toBe("Signed in");
  expect(page.note("Sign-in")).toMatch(/^You signed in on this iPhone .*24.*9:05.AM\.$/);
  expect(page.detail.textContent).toContain("Cloudflare decides when you sign in again and does not tell this iPhone.");
  expect(page.value("Start threads and act on to-dos")).toBe("Allowed");
  expect(page.detail.textContent).toContain("open Settings → Federation → PwrAgent Connect on Studio. Choose Revoke Phone123, then pair again");
});

// What the page says has to follow the session, which can move without a new connection.
it("names the route in use, also when the session moves to a direct link", async () => {
  const page = await phone({ grants: new Map() });
  page.truth.account = { signedIn: true, workspace: "Home", since: 0 };
  page.truth.path = true;
  // Away long enough for the page to try every way again.
  page.visible(false);
  await page.tick(6000);
  page.visible(true);
  await page.tick(1000);
  await page.open();
  expect(page.value("Route")).toBe("Connect relay");
  expect(page.note("Route")).toBe("PwrDrvr Connect passes on data that it cannot read.");
  expect(page.$(".set-hero").textContent).toContain("Over the Connect relay since");
  for (const [path, note] of [["direct-lan", "Straight to Studio on the same network."], ["direct-wan", "Straight to Studio over the internet."]]) {
    page.truth.say("direct:" + path);
    await page.tick();
    expect(page.value("Route")).toBe("Direct QUIC");
    expect(page.note("Route")).toBe(note);
  }
});

it("says a grant is read only, and that an update is needed, on an older computer", async () => {
  const page = await phone({ scopes: 3, connect: 7, navigation: 5 });
  await page.settings();
  expect(page.note("Studio")).toBe("Connected · Read only");
  await page.tap("Studio");
  expect(page.value("Send replies and answer requests")).toBe("Not allowed");
  expect(page.value("Open localhost pages")).toBe("Not allowed");
  expect(page.row("Update PwrAgent on Studio for approvals and questions in Inbox.")).toBeTruthy();
});

it("signs in and out here, and keeps the pairing", async () => {
  const page = await phone({ grants: new Map() });
  await page.open();
  expect(page.$(".set-state").textContent).toBe("Sign-in required");
  expect(page.row("Try now")).toBeUndefined();
  // Closing the sign-in page is not a sign-in, and says so.
  page.truth.signIn = "access:cancelled";
  await page.tap("Sign in");
  expect(page.$(".set-state").textContent).toBe("Sign-in required");
  expect(page.detail.textContent).toContain("The sign-in was not finished.");
  page.truth.signIn = "ready";
  await page.tap("Sign in");
  expect(page.$(".set-state").textContent).toBe("Connected");
  expect(page.$("#detail-title").textContent).toBe("Studio");
  await page.tap("Sign out");
  await page.tick(700);
  expect(page.$(".set-state").textContent).toBe("Sign-in required");
  expect(page.value("Sign-in")).toBe("Not signed in");
  expect(JSON.parse(page.truth.hosts)).toHaveLength(1);
  expect(page.truth.calls.some(({ action }) => action === "forget")).toBe(false);
});

it("keeps a sign-in that worked when the computer is out of reach, and tries again", async () => {
  const page = await phone({ grants: new Map() });
  await page.open();
  page.truth.fail = "access:http-530";
  await page.tap("Sign in");
  expect(page.$(".set-state").textContent).toBe("Not connected");
  expect(page.value("Sign-in")).toBe("Saved");
  expect(page.detail.textContent).toContain("Cloudflare could not reach Studio (error 530).");
  page.truth.fail = undefined;
  await page.tick(40000);
  expect(page.$(".set-state").textContent).toBe("Connected");
});

it("takes a forgotten computer off the list when the person has already gone back", async () => {
  const page = await phone({ hosts: [studio, { ...studio, id: id(2), label: "Mini", hostname: "mini.example.com" }] });
  await page.open();
  await page.tap("Forget this computer…");
  page.row("Forget Studio").click();
  await page.back();
  await page.tick();
  expect(page.row("Mini")).toBeTruthy();
  expect(page.row("Studio")).toBeUndefined();
});

it("saves nothing more for a computer that is being forgotten", async () => {
  const page = await phone({ answer: (method, params) => method === "collection.read"
    ? new Map([[6, [tuple("1", undefined, undefined, "Thread 1").set(17, "codex")]]]) : method === "thread.history" ? tuple([], undefined, undefined, tuple(1, 0)) : undefined });
  await page.open();
  await page.tap("Forget this computer…");
  // The person goes back and writes in its thread before the Keychain has answered.
  const post = window.webkit.messageHandlers.phone.postMessage, gate = Promise.withResolvers();
  window.webkit.messageHandlers.phone.postMessage = async message => { if (message.action === "write") await gate.promise; return post(message); };
  page.row("Forget Studio").click();
  await page.back();
  await page.back();
  page.$("#main .thread").click();
  await page.tick(300);
  const editor = page.$("#composer textarea"), forget = () => page.truth.calls.findIndex(({ action }) => action === "forget");
  editor.value = "Written too late";
  editor.dispatchEvent(new window.Event("input"));
  gate.resolve();
  await page.tick(0);
  expect(forget()).toBeGreaterThan(0);
  editor.value = "Written later still";
  editor.dispatchEvent(new window.Event("input"));
  await page.tick(5000);
  expect(page.truth.calls.slice(forget() + 1).filter(({ action, slot }) => slot === studio.id && /^write/.test(action))).toEqual([]);
});

it("asks only for what is on the page when the list redraws, however many computers there are", async () => {
  const page = await phone(), behind = vi.fn(() => []), readSignIn = vi.fn(async () => ({ saved: true }));
  const computers = Array.from({ length: 32 }, (_, i) => ({ id: id(i), name: "Computer " + i, hostname: "c.example.com", team: "t", phone: "p", key: "k",
    connection: { state: "Live", session: { since: 0, way: "cloudflare", scopes: 15, connect: 12, navigation: 5 } } }));
  const { SettingsScreen } = await import("../apps/ios/settings"), { appFacts } = await import("../apps/ios/build"), { PreferenceStore } = await import("../apps/ios/preferences");
  const screen = new SettingsScreen({ computers: () => computers, others: behind, savedSize: async () => ({ threads: 0, bytes: 0 }), readSignIn, launchable: () => [], behind: () => "Threads", target: page.detail,
    account: async () => ({ signedIn: false }), push: () => new AbortController().signal, preferences: new PreferenceStore("{}", async () => {}), app: appFacts(undefined) });
  screen.show();
  await page.tick();
  for (let i = 0; i < 10; i++) screen.update();
  // The list of computers names none of those behind them.
  expect([behind.mock.calls.length, readSignIn.mock.calls.length]).toEqual([0, 32]);
  screen.show({ kind: "computer", id: id(5) });
  await page.tick();
  behind.mockClear();
  for (let i = 0; i < 10; i++) screen.update();
  expect(behind.mock.calls).toEqual(Array(10).fill([id(5)]));
  // A redraw is no reason to read the Keychain again.
  expect(readSignIn).toHaveBeenCalledTimes(32);
});

it("states nothing about a sign-in it cannot read", async () => {
  const page = await phone({ statusFails: true });
  await page.open();
  expect(page.value("Sign-in")).toBe("Unknown");
  expect(page.row("Sign in") ?? page.row("Sign out")).toBeUndefined();
});

it.each([
  ["access:no-internet", "This iPhone was offline. Check Wi-Fi or cellular data."],
  ["access:http-530", "Cloudflare could not reach Studio (error 530). Make sure Studio is awake"],
  ["access:timeout", "Studio did not answer in time."],
  ["Something Swift never says: wss://studio.example.com?token=abc", "The connection ended. PwrAgent tries again by itself."],
])("explains %s in plain words, with the time once it is over", async (fail, text) => {
  const page = await phone({ fail });
  await page.open();
  expect(page.$(".set-state").textContent).toBe("Not connected");
  expect(page.detail.textContent).toContain(text);
  expect(page.detail.textContent).not.toContain("token=");
  page.truth.fail = undefined;
  await page.tap("Try now");
  expect(page.$(".set-state").textContent).toBe("Connected");
  expect(page.value("Last problem")).toMatch(/2:00.PM/);
});

it("reconnects on request, and does not start a second attempt over a running one", async () => {
  const page = await phone();
  await page.open();
  await page.tick(60000);
  const before = openViewer.mock.calls.length;
  page.row("Reconnect").click();
  // The label says what is happening. A second tap does nothing.
  expect(page.row("Connecting…").getAttribute("aria-disabled")).toBe("true");
  page.row("Connecting…").click();
  await page.tick();
  expect(openViewer.mock.calls.length).toBe(before + 1);
  expect(page.$(".set-hero").textContent).toMatch(/since 2:01.PM/);
  expect(page.truth.sessions.size).toBe(1);
});

it("lists the computers behind the paired one, and what each needs", async () => {
  const page = await phone({ dashboard: true });
  await page.open();
  expect(page.value("Mini")).toBe("Not responding");
  expect([page.value("Laptop"), page.note("Laptop")]).toEqual(["Reachable", "Read and send."]);
  expect(page.note("Outpost")).toBe("Read only. Update PwrAgent on it for approvals and questions in Inbox.");
  expect([page.value("Attic"), page.note("Attic")]).toEqual(["Reachable", "Summary only."]);
  expect(page.value("Old Mac")).toBe("Update PwrAgent");
  // The last list says nothing about now once the way to them is gone.
  page.truth.fail = "access:http-530";
  page.truth.sessions.get(studio.id).drop();
  await page.tick();
  expect(["Mini", "Laptop", "Outpost", "Attic", "Old Mac"].map(page.value)).toEqual(Array(5).fill("Unknown"));
});

it("says what Forget deletes before it deletes it, and stays in Settings", async () => {
  const mini = { ...studio, id: id(2), label: "Mini", hostname: "mini.example.com" };
  const key = n => JSON.stringify([studio.id, "codex", n]);
  const local = new Map([[studio.id, JSON.stringify({ device: studio.device, watched: [key("1")], drafts: [[key("1"), "One"], [key("2"), "Two"]] })]]);
  const page = await phone({ hosts: [studio, mini], local });
  await page.open();
  await page.tap("Forget this computer…");
  expect(document.activeElement.textContent).toContain("• 2 unsent drafts, with any images.");
  expect(page.detail.textContent).toContain("• The star on 1 watched thread.");
  expect(page.detail.textContent).not.toContain("has not confirmed");
  expect(page.detail.textContent).toContain("• Threads and lists saved here from Studio and the computers behind it.");
  expect(page.truth.calls.some(({ action }) => action === "forget")).toBe(false);
  await page.tap("Keep Studio");
  expect(page.row("Forget Studio")).toBeUndefined();
  expect(document.activeElement).toBe(page.row("Forget this computer…"));
  await page.tap("Forget this computer…");
  await page.tap("Forget Studio");
  expect(JSON.parse(page.truth.hosts).map(({ label }) => label)).toEqual(["Mini"]);
  expect(page.$("#detail-title").textContent).toBe("Settings");
  expect(page.row("Studio")).toBeUndefined();
  expect(page.note("Mini")).toBe("Connected · Read and send");
});

it("does not blame an old problem for a connection that the app itself ended", async () => {
  const page = await phone({ fail: "access:http-530" });
  await page.open();
  expect(page.detail.textContent).toContain("error 530");
  page.truth.fail = undefined;
  await page.tap("Try now");
  expect(page.$(".set-state").textContent).toBe("Connected");
  page.visible(false);
  await page.tick(6000);
  expect(page.$(".set-state").textContent).toBe("Not connected");
  expect(page.detail.textContent).not.toContain("error 530");
});

it("says how much is saved here, and what it is again after a while", async () => {
  const page = await phone({ kept: { threads: 12, bytes: 3_440_000 } });
  await page.settings();
  expect(page.value("On this iPhone")).toBe("12 threads · 3.4 MB");
  page.truth.kept = { threads: 1, bytes: 90_100 };
  await page.tick(6000);
  await page.set("Text size", "large");
  expect(page.value("On this iPhone")).toBe("1 thread · 91 KB");
  // Drawing the page again soon does not ask again.
  const asked = () => page.truth.calls.filter(({ saved }) => saved === "size").length, before = asked();
  for (const size of ["small", "largest", "system"]) await page.set("Text size", size);
  expect(asked()).toBe(before);
});

it("gives no number for saved threads it cannot read", async () => {
  const page = await phone({ kept: { threads: 12, bytes: 3_440_000 } });
  page.truth.locked = true;
  await page.settings();
  expect(page.value("On this iPhone")).toBe("Unknown");
  expect(page.note("On this iPhone")).toBe("This iPhone could not read its saved threads.");
  page.truth.locked = false;
  await page.tick(6000);
  await page.set("Text size", "large");
  expect(page.value("On this iPhone")).toBe("12 threads · 3.4 MB");
  expect(page.note("On this iPhone")).toBe("");
});

it("deletes the saved threads only once the person has read what goes, and nothing else", async () => {
  const page = await phone({ kept: { threads: 12, bytes: 3_440_000 } });
  await page.settings();
  const cleared = () => page.truth.calls.filter(({ saved }) => saved === "clear").length;
  await page.tap("Delete saved threads…");
  expect(document.activeElement.textContent).toContain("for every computer");
  await page.tap("Keep saved threads");
  expect(cleared()).toBe(0);
  expect(document.activeElement).toBe(page.row("Delete saved threads…"));
  await page.tap("Delete saved threads…");
  await page.tap("Delete saved threads");
  expect(cleared()).toBe(1);
  expect(page.value("On this iPhone")).toBe("No threads · 25 KB");
  expect(page.$(".set-live").textContent).toBe("Saved threads deleted");
  expect(document.activeElement).toBe(page.row("Delete saved threads…"));
  expect(page.truth.calls.filter(({ action }) => ["forget", "signOut", "write"].includes(action))).toEqual([]);
  expect(page.note("Studio")).toBe("Connected · Read and send");
});

it("says so when the saved threads could not be deleted, and what is still there", async () => {
  const page = await phone({ kept: { threads: 12, bytes: 3_440_000 } });
  await page.settings();
  await page.tap("Delete saved threads…");
  page.truth.locked = true;
  await page.tap("Delete saved threads");
  expect(page.$("#detail-status").textContent).toBe("Couldn’t access device storage. Try again.");
  expect(page.$(".set-live").textContent).toBe("");
  expect(page.value("On this iPhone")).toBe("Unknown");
});

it("opens where the person left off, unless they chose a lens", async () => {
  // A page that iOS ended is not a new start, so it always comes back as it was.
  for (const [opens, shown, reloaded] of [["last", "Settings"], ["Inbox", ""], ["Inbox", "Settings", true]]) {
    const page = await phone({ reloaded, preferences: JSON.stringify({ opens }), place: { settings: { kind: "root" } } });
    expect(page.$("#detail").hidden ? "" : page.$("#detail-title").textContent).toBe(shown);
    expect(page.$("#title").textContent).toBe(shown ? "Attention" : "Inbox");
    teardown();
  }
});

it("has Settings before a computer is paired, and pairs from there", async () => {
  const page = await phone({ hosts: [] });
  const open = page.$$("#main button").find(node => node.textContent === "Settings");
  open.click();
  await page.tick();
  expect(page.value("PwrAgent Mobile")).toBe("0.1.0 (7)");
  expect(page.detail.textContent).not.toMatch(/Connected|Signed in/);
  await page.tap("Pair a computer");
  expect(page.$("#pairing").getAttribute("aria-label")).toBe("Pairing link");
  await page.back();
  expect(page.$("#detail-title").textContent).toBe("Settings");
  await page.back();
  expect(page.$("#main h1").textContent).toBe("Pair a computer");
});

it("returns to the page a person was on after the app was away", async () => {
  const page = await phone();
  await page.open();
  page.visible(false);
  await page.tick(60000);
  page.visible(true);
  await page.tick();
  expect(page.$("#detail-title").textContent).toBe("Studio");
  expect(page.$(".set-state").textContent).toBe("Connected");
  expect(page.$(".set-hero").textContent).toMatch(/since 2:01.PM/);
});

it("keeps the choice that has the focus, and an open menu, while the connection changes", async () => {
  const page = await phone();
  await page.settings();
  const select = page.row("Text size").querySelector("select");
  select.focus();
  const options = [...select.options];
  page.truth.sessions.get(studio.id).drop();
  await page.tick(2000);
  expect(document.activeElement).toBe(select);
  expect([...select.options]).toEqual(options);
});

it("applies each choice at once, saves it, and opens with it again", async () => {
  let page = await phone();
  await page.settings();
  await page.set("Open the app on", "Inbox");
  await page.set("Text size", "large");
  expect(document.documentElement.style.fontSize).not.toBe("");
  await page.set("Open web links in PwrAgent");
  await page.set("Return key sends");
  await page.set("While a thread works", "queue");
  const saved = page.truth.saved;
  expect(JSON.parse(saved)).toMatchObject({ opens: "Inbox", text: "large", links: "app", enter: "send", delivery: "queue" });
  teardown();
  page = await phone({ preferences: saved });
  expect(page.$("#title").textContent).toBe("Inbox");
  expect(document.documentElement.style.fontSize).not.toBe("");
  await page.settings();
  expect(page.row("Return key sends").querySelector("input").checked).toBe(true);
  await page.set("Text size", "system");
  expect(document.documentElement.style.fontSize).toBe("");
});

it("says so when a choice could not be saved", async () => {
  const page = await phone();
  page.truth.saving = false;
  await page.settings();
  await page.set("Open the app on", "Inbox");
  expect(page.$("#detail-status").textContent).toBe("Couldn’t access device storage. Try again.");
});

it("property: an update or a damaged value never changes what the person did choose", () => {
  const value = fc.oneof(fc.string({ maxLength: 8 }), fc.constantFrom("Inbox", "recent", "auto", "queue", "send", "large", "app", "tap", "full-access"), fc.nat(), fc.constant(null));
  fc.assert(fc.property(fc.dictionary(fc.constantFrom(...Object.keys(defaultPreferences), "computer", "later"), value), given => {
    const read = readPreferences(JSON.stringify(given));
    // Reading back what was written is the same choice.
    expect(readPreferences(JSON.stringify(read))).toEqual(read);
    for (const [key, chosen] of Object.entries(read)) expect([given[key], defaultPreferences[key]]).toContain(chosen);
    // Access is raised only in the sheet, whatever was saved.
    expect(openingPicks(read, ["default", "auto", "full-access"]).access).not.toBe("full-access");
  }));
  for (const nothing of [undefined, "", "{", "[]", "null", "7"]) expect(readPreferences(nothing)).toEqual(defaultPreferences);
});

it("lets voice ask whether it may approve", () => {
  expect(voiceApprovals()).toBe(true);
  const store = new PreferenceStore(undefined, async () => {});
  void store.set({ voiceApproval: "tap" });
  expect(voiceApprovals()).toBe(false);
});

it("copies facts that help and no secret", async () => {
  const draft = "My unsent plan";
  const local = new Map([[studio.id, JSON.stringify({ device: studio.device, watched: [], drafts: [[JSON.stringify([studio.id, "codex", "1"]), draft]] })]]);
  const page = await phone({ dashboard: true, local });
  await page.settings();
  await page.tap("Copy diagnostics");
  expect(page.row("Copied")).toBeTruthy();
  const { clipboard } = page.truth;
  for (const fact of ["PwrAgent Mobile 0.1.0 (7)", "iOS 26.2", "Status: Connected (Live)", "Read and send (15)", "CONNECT 12, NAVIGATION 5",
    "Address: studio.example.com", "Phone Phone123, computer key Secret", "Through it: Laptop (included, access 7, version 12)"]) expect(clipboard).toContain(fact);
  for (const secret of [studio.key, studio.device, studio.device.slice(0, 9), studio.key.slice(0, 7), draft]) expect(clipboard).not.toContain(secret);
});

it("names the build, or says that it cannot", () => {
  const app = { version: "0.1.0", build: "1", system: "26.2" };
  expect(appFacts(app, { commit: "28a2c95b08a2de2f", modified: false, configuration: "Release" })).toEqual(
    { version: "0.1.0 (1)", commit: "28a2c95b08", configuration: "Release", system: "26.2" });
  expect(appFacts(app, { commit: "28a2c95b08a2de2f", modified: true, configuration: "Debug" }).commit).toBe("28a2c95b08 with local changes");
  expect(appFacts(undefined)).toEqual({ version: "Unknown", commit: "Unknown", configuration: "", system: "" });
});

it("explains every reason without a dead end", () => {
  for (const reason of ["no-internet", "timeout", "no-address", "unreachable", "tls", "sign-in", "cancelled", "failed", "identity", "storage", "handshake",
    "http-404", "http-502", "ended", ...Object.keys(WireErrorCode).map(name => "wire-" + name)]) {
    const { what, todo } = explain(reason, "Studio");
    expect(what.endsWith(".") && todo.endsWith(".")).toBe(true);
    expect(what + todo).not.toMatch(/ERR_|undefined|wire-/);
  }
  expect(failure(new ReadError(WireErrorCode.ERR_PEER_REVOKED))).toBe("wire-ERR_PEER_REVOKED");
  expect(failure("access:http-530")).toBe("http-530");
  expect(failure("https://studio.example.com/?token=1")).toBe("ended");
});

it("blames the computer that is too old, and not the ones behind it", () => {
  const session = { since: 0, way: "cloudflare", scopes: 15, connect: 9, navigation: 5 };
  expect(missing(session)).toEqual(["choosing a model for a new thread", "approvals and questions in Inbox", "steering a running turn"]);
  // The gateway caps the version of every call, so this owner may be current.
  expect(remote({ state: "included", access: 7, version: 9 }, session, "Studio")).toEqual({ value: "Reachable", note: "Read and send.", tone: "ok" });
  expect(missing({ ...session, connect: 12 })).toEqual([]);
  // An update gives a read-only phone nothing that it may not do.
  expect(missing({ ...session, scopes: 3 })).toEqual(["approvals and questions in Inbox"]);
  expect(forgets("Studio", { drafts: 0, replies: 2, watched: 0 })).toContain("2 replies that Studio has not confirmed. They may still arrive there");
  expect(diagnostics(appFacts(undefined), [], () => undefined, 0)).toContain("No paired computers");
});

const model = (id, efforts = ["low", "high"]) => tuple(id, id.toUpperCase(), undefined, "low", efforts);
const targets = (access = ["default", "auto", "full-access"], opens = "full-access") => {
  const backend = (id, models) => tuple(id, id, undefined, tuple(models.map(id => model(id)), undefined, models[0], undefined, access, opens));
  return new Map([[6, [tuple("app", "App", "project")]], [10, tuple([backend("codex", ["sol", "terra"]), backend("claude", ["opus"])], "codex")]]);
};
const launch = (method, params) => method === "collection.read" && params.get(1) === 2 ? targets() : undefined;
const recent = JSON.stringify({ device: studio.device, watched: [], drafts: [], recents: [{ backend: "claude", model: "opus", effort: "high", at: 5 }] });
const mini = { ...studio, id: id(2), label: "Mini", hostname: "mini.example.com" };
const sheet = { computer: () => document.querySelector('#new-thread-sheet [aria-label="Computer"]')?.value,
  model: () => document.querySelector(".model-pill").textContent, access: () => document.querySelector('#new-thread-form [aria-label="Access"]').value };

it("opens a new thread as before until the person chooses otherwise", async () => {
  const page = await phone({ hosts: [studio, mini], answer: launch, local: new Map([[studio.id, recent]]) });
  page.$("#new-thread").click();
  await page.tick();
  expect([sheet.computer(), sheet.access()]).toEqual([studio.id, "full-access"]);
  expect(sheet.model()).toContain("SOL");
});

it("opens a new thread on the chosen computer, the last model used here and the chosen access", async () => {
  const page = await phone({ hosts: [studio, mini], answer: launch, local: new Map([[studio.id, recent]]) });
  await page.settings();
  await page.set("Start on", mini.id);
  await page.set("Model", "recent");
  await page.set("Access", "auto");
  await page.back();
  page.$("#new-thread").click();
  await page.tick();
  expect([sheet.computer(), sheet.access()]).toEqual([mini.id, "auto"]);
  expect(sheet.model()).toContain("OPUS");
  // A computer that is away is named, and does not stop a thread elsewhere.
  page.$("#close-new-thread").click();
  page.truth.fail = "access:timeout";
  page.truth.sessions.get(mini.id).drop();
  await page.tick();
  await page.settings();
  expect(page.row("Start on").querySelector(".set-value").textContent).toBe("Mini");
  expect(page.note("Start on")).toContain("Not reachable now.");
  await page.back();
  page.$("#new-thread").click();
  await page.tick();
  // Only Studio is left, so the title names just the project.
  expect(page.$("#new-thread-title").textContent).toContain("New thread in App");
  expect(page.$("#new-thread-form").textContent).not.toContain("Mini");
});

// Studio offers both providers and Mini only one, so a recent model is not offered everywhere.
const offers = { [studio.id]: { codex: ["sol", "terra"], claude: ["opus"] }, [mini.id]: { codex: ["sol", "terra"] } };
const sheetStep = fc.oneof(
  fc.record({ kind: fc.constantFrom("type", "reopen", "lock", "answer", "Default Access", "terra") }),
  fc.record({ kind: fc.constant("computer"), to: fc.constantFrom(studio.id, mini.id) }),
);
/**
 * What a new thread opens on, whatever order the computers answer in: the
 * last model used here where that computer has it, until the person picks
 * another. Then that one stays, and nothing else ever takes its place.
 */
async function openSheet(given) {
  const page = await phone({ hosts: [studio, mini], local: new Map([[studio.id, recent]]), preferences: JSON.stringify({ model: "recent", access: "auto" }) });
  const waiting = [];
  openViewer.mockImplementation((before => async (host, ...rest) => {
    const viewer = await before(host, ...rest), read = viewer.read;
    viewer.read = async (method, params) => {
      if (method !== "collection.read" || params.get(1) !== 2) return read(method, params);
      await new Promise(done => { waiting.push(done); });
      const backend = ([id, models]) => tuple(id, id, undefined, tuple(models.map(id => model(id)), undefined, models[0], undefined, ["default", "auto", "full-access"], "full-access"));
      return new Map([[6, [tuple("app", "App", "project")]], [10, tuple(Object.entries(offers[host.id]).map(backend), "codex")]]);
    };
    return viewer;
  })(openViewer.getMockImplementation()));
  // Connect again, so that the computers answer through the reads above.
  page.visible(false);
  await page.tick(6000);
  page.visible(true);
  await page.tick(3000);
  const answer = async () => { for (const done of waiting.splice(0)) done(); await page.tick(); };
  const open = async () => { if (!page.$("#new-thread-sheet").open) { page.$("#new-thread").click(); await page.tick(); } };
  // Access belongs to a provider, and choosing it settles on the one that is shown.
  let chosen, access = {}, text = false;
  const fresh = () => { if (!text) { chosen = undefined; access = {}; } };
  const provider = () => sheet.model().includes("OPUS") ? "claude" : "codex";
  await open();
  for (const [index, { kind, to }] of [...given, { kind: "answer" }].entries()) {
    const field = page.$("#new-thread-form textarea");
    if (kind === "answer") await answer();
    if (kind === "type") { field.value = "Text " + index; field.dispatchEvent(new window.Event("input")); text = true; }
    if (kind === "reopen") {
      page.$("#close-new-thread").click();
      await page.tick();
      // An unused sheet starts afresh.
      fresh();
      await open();
    }
    if (kind === "lock") {
      page.visible(false);
      await page.tick(6000);
      page.visible(true);
      await page.tick(3000);
      // A locked iPhone keeps the sheet as it was.
      if (!page.$("#new-thread-sheet").open) fresh();
      await open();
    }
    if (kind === "computer") {
      const select = page.$('#new-thread-sheet [aria-label="Computer"]');
      if (select) {
        select.value = to;
        select.dispatchEvent(new window.Event("change"));
        await page.tick();
      }
    }
    const select = page.$('#new-thread-form [aria-label="Access"]');
    if (kind === "Default Access" && select?.closest("[hidden]") === null && !page.$(".model-pill").disabled) {
      select.value = "default";
      select.dispatchEvent(new window.Event("change"));
      chosen ??= sheet.model().match(/OPUS|SOL|TERRA/)?.[0];
      access[provider()] = "default";
      await page.tick();
    }
    if (kind === "terra" && !page.$(".model-pill").disabled) {
      page.$(".model-pill").click();
      await page.tick();
      page.$('.model-tabs [data-tab="codex"]')?.click();
      [...page.$$(".model-row")].find(row => row.dataset.model === JSON.stringify(["codex", "terra"]))?.click();
      page.$(".model-sheet[open]")?.close();
      chosen = "TERRA";
      await page.tick();
    }
    if (kind !== "answer") continue;
    // With one computer to start on, the title does not ask. With a lost one, the person has to choose first.
    const at = sheet.computer() ?? studio.id;
    if (!at) continue;
    const pill = page.$(".model-pill"), wanted = chosen ?? (offers[at].claude ? "OPUS" : "SOL");
    if (wanted === "OPUS" && !offers[at].claude) expect([index, pill.classList.contains("lost")]).toEqual([index, true]);
    else {
      expect([index, at, pill.textContent]).toEqual([index, at, expect.stringContaining(wanted)]);
      expect([index, sheet.access()]).toEqual([index, access[provider()] ?? "auto"]);
    }
  }
}
it("keeps the last used model on a sheet that is closed with text and opened again", () => openSheet([{ kind: "answer" }, { kind: "type" }, { kind: "reopen" }]));
it("keeps the access a person picked while the iPhone is locked", () => openSheet([{ kind: "answer" }, { kind: "Default Access" }, { kind: "lock" }, { kind: "computer", to: studio.id }]));
it("property: a new thread opens on the last used model where it is offered, until another is picked", async () => {
  await fc.assert(fc.asyncProperty(fc.array(sheetStep, { minLength: 1, maxLength: 12, size: "max" }), async given => {
    try { await openSheet(given); } finally { teardown(); vi.resetModules(); }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 3), ...(process.env.MBT_SEED && { seed: Number(process.env.MBT_SEED) }) });
}, process.env.MBT_RUNS ? 300_000 : undefined);

it("forgets the default computer with the computer", async () => {
  const page = await phone({ hosts: [studio, mini], preferences: JSON.stringify({ computer: { id: mini.id, name: "Mini" } }) });
  await page.open("Mini");
  await page.tap("Forget this computer…");
  await page.tap("Forget Mini");
  expect(JSON.parse(page.truth.saved)).not.toHaveProperty("computer");
  expect(page.row("Start on").querySelector(".set-value").textContent).toBe("First available");
});

it.each([["line", false], ["send", true]])("Return in a message: %s", async (enter, sends) => {
  const page = await phone({ preferences: JSON.stringify({ enter }), answer: (method, params) => method === "collection.read"
    ? new Map([[6, [tuple("1", undefined, undefined, "Thread 1").set(17, "codex")]]]) : method === "thread.history" ? tuple([], undefined, undefined, tuple(1, 0)) : undefined });
  page.$("#main .thread").click();
  await page.tick(500);
  const editor = page.$("#composer textarea"), click = vi.spyOn(page.$("#send"), "click");
  expect(editor.enterKeyHint).toBe(sends ? "send" : "enter");
  const press = init => { const event = new window.KeyboardEvent("keydown", { key: "Enter", cancelable: true, ...init }); editor.dispatchEvent(event); return event.defaultPrevented; };
  expect(press({ shiftKey: true })).toBe(false);
  expect(press({ isComposing: true })).toBe(false);
  // WebKit has ended the composition by the time it says which key ended it.
  expect(press({ keyCode: 229 })).toBe(false);
  expect(click).not.toHaveBeenCalled();
  expect(press({})).toBe(sends);
  expect(click).toHaveBeenCalledTimes(sends ? 1 : 0);
});

it("reaches the computers through Connect once the person signs in there, with Cloudflare Access signed out", async () => {
  const page = await phone({ grants: new Map() });
  await page.settings();
  expect(page.note("Studio")).toBe("Sign-in required");
  expect(page.value("Sign-in")).toBe("Not signed in");
  await page.tap("Sign in to PwrDrvr Connect");
  await page.tick(100);
  expect(page.value("Sign-in")).toBe("Signed in");
  expect(page.note("Sign-in")).toMatch(/^Workspace Home, since /);
  expect(page.note("Studio")).toBe("Connected · Read and send");
  expect(page.truth.carriers.get(studio.id)).toBe("connect");
  // Nothing asked Cloudflare to sign in, and the page never saw more than that it worked.
  expect(page.truth.calls.filter(({ interactive }) => interactive === "yes")).toEqual([]);
  await page.tap("Sign out of PwrDrvr Connect");
  await page.tick(5000);
  expect(page.value("Sign-in")).toBe("Not signed in");
  expect(page.note("Studio")).toBe("Sign-in required");
});

it("says why signing in to Connect did not work, and lets the person try again", async () => {
  const page = await phone({ grants: new Map() });
  page.truth.browser = "access:cancelled";
  await page.settings();
  await page.tap("Sign in to PwrDrvr Connect");
  expect(page.detail.textContent).toContain("The sign-in was not finished.");
  page.truth.browser = "ready";
  await page.tap("Sign in to PwrDrvr Connect");
  await page.tick(100);
  expect(page.detail.textContent).not.toContain("The sign-in was not finished.");
  expect(page.value("Sign-in")).toBe("Signed in");
});

it("still offers the Cloudflare sign-in where the computer lets no iPhone in through Connect", async () => {
  const page = await phone({ grants: new Map() });
  page.truth.account = { signedIn: true, workspace: "Home", since: 0 };
  page.truth.relay = "access:connect-unlisted";
  await page.settings();
  await page.tap("Sign out of PwrDrvr Connect");
  await page.tap("Sign in to PwrDrvr Connect");
  await page.tick(60000);
  expect(page.note("Studio")).toBe("Sign-in required");
  // It asked once for this sign-in, and not again and again.
  expect(page.truth.calls.filter(({ connect, action }) => connect === "relay" && action === "open").length).toBeLessThanOrEqual(3);
});

it("keeps Start calls on separate from Start on through a reload, sign-out and Forget", async () => {
  const hosts = [studio, { ...studio, id: id(2), hostname: "mini.example.com" }];
  let page = await phone({ hosts });
  await page.settings();
  const select = page.row("Start calls on").querySelector("select");
  expect(select.value).toBe("");
  expect([...select.options].map(option => option.text)).toEqual(["Automatic", ...hosts.map(host =>
    page.$$(".set-link .set-label")[hosts.indexOf(host)].textContent)]);
  expect(select.options[1].text).not.toBe(select.options[2].text);
  expect(document.getElementById(select.getAttribute("aria-describedby")).textContent).toBeTruthy();
  await page.set("Start calls on", studio.id);
  const saved = page.truth.saved, name = select.options[1].text;
  expect(JSON.parse(saved).computer).toBeUndefined();
  expect(JSON.parse(saved).voiceComputer).toEqual({ id: studio.id, name });
  teardown();
  page = await phone({ hosts, preferences: saved });
  await page.settings();
  expect(page.value("Start calls on")).toBe(name);
  await page.tap(name);
  await page.tap("Sign out");
  await page.tick(700);
  expect(JSON.parse(page.truth.saved).voiceComputer.id).toBe(studio.id);
  await page.tap("Forget this computer…");
  expect(page.detail.textContent).toMatch(/calls.*Automatic/i);
  await page.tap("Forget " + name);
  await page.tick(500);
  expect(JSON.parse(page.truth.saved).voiceComputer).toBeUndefined();
  expect(page.row("Start calls on")).toBeUndefined();
});

it("hides the voice choice for a single pairing and ignores malformed call preferences", async () => {
  for (const voiceComputer of [{ id: "", name: "Bad" }, { id: 1 }, { id: studio.id }, { id: "x".repeat(129), name: "Bad" }]) {
    expect(readPreferences(JSON.stringify({ voiceComputer })).voiceComputer).toBeUndefined();
  }
  const page = await phone({ dashboard: true });
  await page.settings();
  expect(page.row("Start calls on")).toBeUndefined();
});

it("shows Direct over tailnet route, host:port address, diagnostics without Team, and Tailscale Forget copy", async () => {
  const directHost = {
    ...studio,
    hostname: "studio.example.ts.net",
    port: 47830,
    team: "tailscale-direct",
  };
  const page = await phone({ hosts: [directHost] });
  await page.open();
  expect(page.$(".set-hero").textContent).toContain("Direct over tailnet since ");
  expect(page.$(".set-hero").textContent).not.toContain("Over Direct over tailnet");
  expect(page.value("Route")).toBe("Direct over tailnet");
  expect(page.note("Route")).toBe("Straight to Studio through Tailscale.");
  expect(page.value("Address")).toBe("studio.example.ts.net:47830");
  expect(page.value("Team")).toBeUndefined();
  expect(page.detail.textContent).toContain("Keep Tailscale connected on this iPhone and Studio. Cloudflare and PwrDrvr Connect aren’t used.");
  expect(page.detail.textContent).not.toContain("Cloudflare Access");
  // Never calls readSignIn for a tailnet computer.
  expect(page.truth.calls.some(({ action }) => action === "read-sign-in")).toBe(false);
  await page.tap("Forget this computer…");
  expect(page.detail.textContent).toContain("Tailscale isn’t changed");
  expect(page.detail.textContent).not.toContain("Cloudflare Access sign-in");
});

it("shows Tailscale Serve with an alternate HTTPS port and keeps Cloudflare computers working alongside it", async () => {
  const serveHost = {
    ...studio,
    id: id(2),
    label: "Serve Mac",
    hostname: "serve.example.ts.net",
    port: 8443,
    team: "tailscale",
  };
  const page = await phone({ hosts: [studio, serveHost] });
  await page.settings();
  await page.tap("Serve Mac");
  expect(page.$(".set-hero").textContent).toContain("Over Tailscale Serve since ");
  expect(page.value("Route")).toBe("Tailscale Serve");
  expect(page.value("Address")).toBe("serve.example.ts.net:8443");
  expect(page.value("Team")).toBeUndefined();
  await page.back();
  await page.tap("Studio");
  expect(page.value("Route")).toBe("Cloudflare");
  expect(page.value("Team")).toBe("example.cloudflareaccess.com");
});
